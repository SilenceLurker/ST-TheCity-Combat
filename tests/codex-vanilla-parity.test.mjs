import test from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_LIMITS, BLOCK_CATALOG_BY_OP, ACTOR_TARGETS, createDefaultBlock, validateBlockList,
    validateCodexAsset } from '../codex/block-schema.js';
import { evaluateSafeExpression, executeBlockList } from '../codex/block-executor.js';
import { evaluateAssetPowerBudget } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { runDieHookBlocks } from '../engine/lor-mechanics.js';
import { SeededRandom } from '../engine/random.js';
import { serializeAssetToWorldInfoEntry, parseWorldInfoEntryToAsset } from '../codex/worldinfo-adapter.js';

const clone = value => JSON.parse(JSON.stringify(value));
const preset = id => validateCodexAsset(BUILTIN_CODEX_PRESETS.find(asset => asset.id === id));
const run = (blocks, self = {}, target = {}, extra = {}) => executeBlockList(blocks, { mode: 'skill', self, target, ...extra });
const actor = (name, extra = {}) => ({ id: name, name, hp: 100, maxHp: 100, attackLevel: 1,
    defenseLevel: 1, attackPower: 0, defensePower: 0, statuses: [], ...extra });
const die = (value, extra = {}) => ({ category: 'offense', dieType: 'slash', min: value, max: value, ...extra });
const maximumRng = () => ({ int: (_min, max) => max });
const action = (attackerSkill, extra = {}) => resolveLorAction({ round: 1, attacker: actor('A'),
    defender: actor('B'), attackerSkill, rng: maximumRng(), ...extra });

test('old assets and blocks receive compatible defaults and new hooks survive worldbook round trips', () => {
    const lor = validateCodexAsset({ kind: 'skill_lor', id: 'old', name: 'old', dice: [die(3)] });
    assert.deepEqual(lor.keywords, []);
    assert.equal(lor.costModifierExpr, '');
    assert.deepEqual(lor.onDiscard, []);
    assert.deepEqual(lor.onOneSided, []);
    assert.equal(lor.dice[0].immuneToPower, false);
    assert.equal(validateBlockList([{ op: 'destroyTargetNextDie' }])[0].count, '1');
    const lc = validateCodexAsset({ kind: 'skill_lc', id: 'old.lc', name: 'old LC' });
    assert.deepEqual(lc.keywords, []);
    assert.deepEqual(lc.onBeforeAttack, []);
    for (const id of ['lor.page.charge_release', 'lor.page.discard_cycle', 'lc.skill.tremor_growth']) {
        const asset = preset(id);
        assert.deepEqual(parseWorldInfoEntryToAsset(serializeAssetToWorldInfoEntry(asset)), asset);
    }
    assert.throws(() => validateCodexAsset({ ...lor, keywords: ['unknown'] }));
    assert.throws(() => validateCodexAsset({ ...lor, dice: [die(3, { immuneToPower: 'true' })] }));
});

test('every new primitive has validated defaults and every actor primitive accepts all target scopes', () => {
    const operations = ['consumeStatus', 'scaleStatus', 'triggerStatusNow', 'discardCards', 'modifyDieBounds',
        'modifyAllDicePower', 'modifyRemainingDicePower', 'addCounterDie', 'modifyBasePower', 'modifyCoinPower',
        'modifyClashPower', 'modifyDamagePct', 'reuseCoin'];
    for (const op of operations) assert.deepEqual(validateBlockList([createDefaultBlock(op)])[0], createDefaultBlock(op));
    for (const op of ['dealHpDamage', 'dealStaggerDamage', 'healHp', 'healStagger', 'modifySp', 'modifyResource',
        'addShield', 'drawCards', 'applyStatus', 'consumeStatus', 'scaleStatus', 'triggerStatusNow', 'discardCards']) {
        assert.deepEqual(BLOCK_CATALOG_BY_OP[op].fields.find(field => field.key === 'who').options, ACTOR_TARGETS);
        for (const who of ACTOR_TARGETS) assert.equal(validateBlockList([{ op, who }])[0].who, who);
    }
});

test('status and statusCount accept quoted or bare actor selectors and nested numeric expressions', () => {
    const env = { self: { statuses: { 充能: { stacks: 7 } } },
        target: { statuses: { 流血: { stacks: 12 }, 震颤: { stacks: 3, count: 2 } } } };
    assert.equal(evaluateSafeExpression("status(self, '充能') >= 5", env), 1);
    assert.equal(evaluateSafeExpression('status("self", "充能")', env), 7);
    assert.equal(evaluateSafeExpression("min(3, floor(status(target, '流血') / 3))", env), 3);
    assert.equal(evaluateSafeExpression("statusCount(target, '震颤') > 0", env), 1);
    assert.equal(evaluateSafeExpression("status(target, '不存在')", env), 0);
    assert.equal(evaluateSafeExpression("statusCount(self, '充能')", env), 0);
    assert.equal(evaluateSafeExpression("status(self, 'x.y()')", env), 0); // A status name remains inert data.
});

test('new context attributes have safe defaults and booleans are exposed as numbers', () => {
    const result = run([{ op: 'modifyPower', amount: 'self.handCount + self.deckCount + self.discardCount + self.emotionLevel + self.isSingleton + target.staggered + event.damage + event.staggerDamage + event.rolled' }]);
    assert.equal(result.state.modifiers.powerDelta, 0);
    assert.equal(evaluateSafeExpression('self.isSingleton + target.staggered', { self: { isSingleton: true }, target: { staggered: true } }), 2);
});

test('strings, forbidden properties, inherited functions and script injection fail closed', () => {
    for (const expression of ["'流血'", "'1' + 2", "min(3, '4')", "status(self, '__proto__')",
        "status(self, 'constructor')", "status(target, 'prototype')", "status(self['statuses'], '流血')",
        'self.__proto__.x', 'self.missing.constructor', 'self.constructor', 'constructor(1)', 'toString(1)',
        "status(self, '充能'); globalThis.pwned = 1", "status(self, '\\u005f_proto__')", 'unknown(1)']) {
        assert.throws(() => evaluateSafeExpression(expression, { self: {}, target: {} }), expression);
    }
    const inherited = Object.create({ hp: 99 });
    assert.equal(evaluateSafeExpression('self.hp', { self: inherited }), 0);
    let getterExecuted = false;
    const unsafe = Object.defineProperty({}, 'statuses', { get() { getterExecuted = true; return {}; } });
    assert.throws(() => evaluateSafeExpression("status(self, '流血')", { self: unsafe }), /accessor/);
    assert.equal(getterExecuted, false);
    assert.throws(() => run([{ op: 'applyStatus', statusId: '__proto__' }]));
});

test('singleton page condition boosts all dice and draws only for singleton decks', () => {
    const page = preset('lor.page.singleton_support');
    const singleton = action(page, { attacker: actor('A', { isSingleton: true }) });
    const ordinary = action(page, { attacker: actor('A', { isSingleton: false }) });
    assert.deepEqual(singleton.clashes.map(clash => clash.attackTotal), [8, 7]);
    assert.deepEqual(ordinary.clashes.map(clash => clash.attackTotal), [6, 5]);
    assert.equal(singleton.attacker.cardsDrawn, 1);
    assert.equal(ordinary.attacker.cardsDrawn ?? 0, 0);
});

test('charge consumes exactly five stacks and grants die bounds plus percent damage', () => {
    const page = preset('lor.page.charge_release');
    const charged = run(page.dice[0].hooks.onRoll, { statuses: { 充能: { stacks: 7, count: 0 } } });
    assert.equal(charged.state.self.statuses.充能.stacks, 2);
    assert.equal(charged.state.event.lastConsumed, 5);
    assert.equal(charged.state.modifiers.maxDelta, 6);
    assert.equal(charged.state.modifiers.damagePctDelta, 30);
    const exhausted = run(page.dice[0].hooks.onRoll, { statuses: { 充能: { stacks: 5, count: 0 } } });
    assert.equal(Object.hasOwn(exhausted.state.self.statuses, '充能'), false);
    const low = run(page.dice[0].hooks.onRoll, { statuses: { 充能: { stacks: 4 } } });
    assert.equal(low.state.modifiers.maxDelta, 0);
    const result = action(page, { attacker: actor('A', { statuses: { 充能: { stacks: 5, count: 0 } } }) });
    assert.equal(result.clashes[0].attackRoll, 14);
    assert.equal(result.damage.toDefender, 18);
    assert.equal(evaluateSafeExpression(page.costModifierExpr, { self: { statuses: { 充能: { stacks: 10 } } } }), -2);
});

test('discard requests update counts and a known discarded page can resolve its onDiscard hook', () => {
    const page = preset('lor.page.discard_cycle');
    const used = run(page.onUse, { handCount: 3, resource: 2, maxResource: 6 });
    assert.equal(used.state.self.handCount, 2);
    assert.equal(used.state.self.cardsDiscarded, 1);
    assert.equal(used.state.self.discardCount, 1);
    assert.deepEqual(used.state.discardRequests, [{ who: 'self', actorName: '自身', amount: 1, strategy: 'lowest_cost', destination: 'discard' }]);
    const discarded = run(page.onDiscard, used.state.self);
    assert.equal(discarded.state.self.resource, 3);
    assert.equal(discarded.state.self.handCount, 3);
    assert.equal(discarded.state.self.cardsDrawn, 1);
    const limited = run([{ op: 'discardCards', who: 'self', amount: '99', strategy: 'random' }], { handCount: 2 });
    assert.equal(limited.state.self.handCount, 0);
    assert.equal(limited.state.discardRequests[0].amount, 2);
    assert.equal(limited.state.discardRequests[0].strategy, 'random');
});

test('group support visits allies in order, shares self identity and heals the lowest living HP ally', () => {
    const self = { id: 'self', name: '自己', hp: 30, maxHp: 50 };
    const low = { id: 'low', name: '低血', hp: 5, maxHp: 50 };
    const dead = { id: 'dead', name: '退场', hp: 0, maxHp: 50 };
    const before = clone([self, low, dead]);
    const result = run(preset('lor.page.team_support').onUse, self, {}, { allies: [self, low, dead] });
    assert.equal(result.state.allies[0], result.state.self);
    assert.deepEqual(result.trace.filter(entry => entry.op === 'applyStatus').map(entry => entry.actorName), ['自己', '低血']);
    for (const ally of result.state.allies.filter(ally => ally.hp > 0)) assert.deepEqual(ally.nextSceneStatuses.强壮, { stacks: 2, count: 0 });
    assert.equal(result.state.allies[2].nextSceneStatuses.强壮, undefined);
    assert.equal(result.state.allies[1].hp, 10);
    assert.equal(result.state.allies[2].hp, 0);
    assert.deepEqual([self, low, dead], before);
});

test('group enemy damage includes target exactly once and group fallback works in effect mode', () => {
    const target = { id: 'T', name: '当前目标', hp: 20, maxHp: 20 };
    const result = run([{ op: 'dealHpDamage', who: 'all_enemies', amount: '3' }], {}, target,
        { enemies: [{ ...target }, { id: 'E', name: '敌人', hp: 15 }] });
    assert.equal(result.state.enemies.length, 2);
    assert.equal(result.state.enemies[0], result.state.target);
    assert.equal(result.state.target.hp, 17);
    assert.equal(result.state.enemies[1].hp, 12);
    const fallback = executeBlockList([{ op: 'healHp', who: 'all_allies', amount: '4' }], {
        mode: 'effect', self: { stacks: 3 }, target: { hp: 10, maxHp: 20 },
    });
    assert.equal(fallback.state.target.hp, 14);
    assert.equal(fallback.state.self.stacks, 3);
    const noLiving = run([{ op: 'healHp', who: 'lowest_hp_ally', amount: '4' }], { hp: 0 });
    assert.equal(noLiving.trace.length, 0);
});

test('status scaling and consumption support both stacks and LC count with clamping and cleanup', () => {
    const doubled = run([{ op: 'scaleStatus', who: 'target', statusId: '流血' }], {},
        { statuses: { 流血: { stacks: 5, count: 3 } } });
    assert.deepEqual(doubled.state.target.statuses.流血, { stacks: 10, count: 3 });
    const consumed = run([{ op: 'consumeStatus', who: 'target', statusId: '流血', amount: '99', consumeCount: 'count' }], {}, doubled.state.target);
    assert.equal(consumed.state.event.lastConsumed, 3);
    assert.equal(Object.hasOwn(consumed.state.target.statuses, '流血'), false);
    for (const [round, expected] of [['ceil', 3], ['floor', 2], ['round', 3]]) {
        const result = run([{ op: 'scaleStatus', who: 'self', statusId: '烧伤', mul: 1, div: 2, round }],
            { statuses: { 烧伤: { stacks: 5, count: 0 } } });
        assert.equal(result.state.self.statuses.烧伤.stacks, expected);
    }
    assert.throws(() => run([{ op: 'scaleStatus', div: 0 }]), /denominator/);
    assert.equal(run([{ op: 'consumeStatus', statusId: 'missing' }]).state.event.lastConsumed, 0);
});

test('triggerStatusNow executes burn round-end logic and records undefined tremor bursts declaratively', () => {
    const burn = preset('lor.status.burn');
    const target = { name: '目标', hp: 100, maxHp: 100, statuses: { 烧伤: { stacks: 6, count: 0 } } };
    const result = run([{ op: 'triggerStatusNow', who: 'target', statusId: '烧伤', times: '2' }], {}, target,
        { statusDefinitions: { 烧伤: burn } });
    assert.equal(result.state.target.hp, 90);
    assert.equal(result.state.target.statuses.烧伤.stacks, 2);
    assert.equal(result.state.triggeredStatuses[0].times, 2);
    assert.equal(result.trace.filter(entry => entry.op === 'dealHpDamage').length, 2);
    assert.equal(target.hp, 100);
    const tremor = run([{ op: 'triggerStatusNow', who: 'target', statusId: '震颤', times: '999' }], {}, target);
    assert.equal(tremor.state.triggeredStatuses[0].times, BLOCK_LIMITS.maxLoopIterations);
    assert.equal(tremor.state.target.hp, 100);
});

test('recursive status definitions and large groups share the global hard execution budget', () => {
    const recurse = { kind: 'effect', id: 'loop', name: 'loop', execute: [
        { op: 'triggerStatusNow', who: 'target', statusId: 'loop' },
    ] };
    assert.throws(() => run(recurse.execute, {}, { statuses: { loop: { stacks: 1 } } },
        { statusDefinitions: { loop: recurse } }), /step limit/);
    const allies = Array.from({ length: BLOCK_LIMITS.maxTotalSteps + 1 }, (_, index) => ({ id: `ally${index}` }));
    const capped = run([{ op: 'addShield', who: 'all_allies' }], {}, {}, { allies });
    assert.equal(capped.trace.length, 5); // Phase 2C caps squad-wide effects before dispatch.
    assert.throws(() => run([{ op: 'repeat', times: '16', body: [
        { op: 'repeat', times: '16', body: [{ op: 'addShield', who: 'all_allies' }] },
    ] }], {}, {}, { allies }), /step limit/);
});

test('power immune dice ignore all power sources while explicit bounds still change', () => {
    const result = action({ onUse: [
        { op: 'modifyAllDicePower', amount: '4' }, { op: 'modifyNextDiePower', amount: '5' },
        { op: 'modifyRemainingDicePower', amount: '3' },
    ], dice: [die(4, { immuneToPower: true, hooks: { onRoll: [
        { op: 'modifyPower', amount: '9' }, { op: 'modifyDieBounds', minDelta: '0', maxDelta: '2' },
    ] } }), die(1)] });
    assert.deepEqual(result.clashes.map(clash => clash.attackTotal), [6, 8]);
    const negative = action({ dice: [die(4, { immuneToPower: true, hooks: { onRoll: [{ op: 'modifyPower', amount: '-99' }] } })] },
        { attacker: actor('A', { attackPower: 9, attackLevel: 10 }) });
    assert.equal(negative.clashes[0].attackTotal, 4);
});

test('remaining power applies after the current die and bounds clamp to valid integer ranges', () => {
    const result = action({ dice: [die(2, { hooks: { onRoll: [{ op: 'modifyRemainingDicePower', amount: '3' }] } }), die(1), die(1)] });
    assert.deepEqual(result.clashes.map(clash => clash.attackTotal), [2, 4, 4]);
    const clamped = action({ dice: [die(5, { hooks: { onRoll: [{ op: 'modifyDieBounds', minDelta: '-10', maxDelta: '-10' }] } })] });
    assert.equal(clamped.clashes[0].attackRoll, 0);
    assert.equal(clamped.damage.toDefender, 0);
});

test('destroy count two removes two consecutive opposing dice without consuming RNG for them', () => {
    const rng = new SeededRandom('destroy-two');
    const result = action({ dice: [die(5, { hooks: { onClashWin: [{ op: 'destroyTargetNextDie', count: '2' }] } }), die(2), die(3), die(2)] },
        { defenderSkill: { dice: [die(1), die(99), die(99), die(1)] }, rng });
    assert.deepEqual(result.clashes.map(clash => clash.defenseRoll), [1, null, null, 1]);
    assert.equal(result.damage.toDefender, 10);
    assert.equal(rng.drawCount, 6);
    const legacy = run([{ op: 'destroyTargetNextDie' }]);
    assert.equal(legacy.state.modifiers.destroyTargetNextDie, true);
    assert.equal(legacy.state.modifiers.destroyTargetDiceCount, 1);
});

test('onHit gets damage, actual stagger loss and rolled value for lifesteal and derived effects', () => {
    const result = action({ dice: [die(10, { hooks: { onHit: [
        { op: 'healHp', who: 'self', amount: 'event.damage * 0.5' },
        { op: 'modifyResource', who: 'self', amount: 'event.staggerDamage / 5' },
        { op: 'addShield', who: 'self', amount: 'event.rolled' },
    ] } })] }, { attacker: actor('A', { hp: 40, resource: 1 }),
        defender: actor('B', { stagger: 50, maxStagger: 50 }) });
    assert.equal(result.attacker.hp, 45);
    assert.equal(result.attacker.resource, 3);
    assert.equal(result.attacker.shield, 10);
    const hit = result.hookTrace.find(entry => entry.hookName === 'onHit');
    assert.equal(hit.damage, 10);
    assert.equal(hit.staggerDamage, 10);
    assert.equal(hit.rolled, 10);
});

test('onOneSided fires once when a page first becomes unopposed, including after partial clashes', () => {
    const skill = { onOneSided: [{ op: 'modifyAllDicePower', amount: '2' }, { op: 'drawCards', who: 'self', amount: '1' }],
        dice: [die(5), die(1), die(1)] };
    const result = action(skill, { defenderSkill: { dice: [die(1)] } });
    assert.deepEqual(result.clashes.map(clash => clash.attackTotal), [5, 3, 3]);
    assert.equal(result.attacker.cardsDrawn, 1);
    assert.equal(result.hookTrace.filter(entry => entry.hookName === 'onOneSided').length, 1);
    const opposed = action({ ...skill, dice: [die(5)] }, { defenderSkill: { dice: [die(1)] } });
    assert.equal(opposed.hookTrace.some(entry => entry.hookName === 'onOneSided'), false);
});

test('clash draw hook survives schema validation and affects the next die', () => {
    const skill = validateCodexAsset({ kind: 'skill_lor', id: 'draw', name: 'draw', dice: [
        die(2, { hooks: { onClashDraw: [{ op: 'modifyNextDiePower', amount: '3' }] } }), die(1),
    ] });
    const result = action(skill, { defenderSkill: { dice: [die(2), die(2)] } });
    assert.deepEqual(result.clashes.map(clash => clash.result), ['Draw', 'Aw']);
    assert.equal(result.clashes[1].attackTotal, 4);
    assert.equal(runDieHookBlocks({ dieSpec: skill.dice[0], hookName: 'onClashDraw' }).modifiers.nextDiePowerDelta, 3);
});

test('onRoll cancellation triggers one-sided hooks before rolling and preserves newly triggered stagger', () => {
    const result = action({
        onOneSided: [{ op: 'modifyDieBounds', minDelta: '0', maxDelta: '3' }, { op: 'modifyAllDicePower', amount: '2' }],
        dice: [die(4, { hooks: { onRoll: [{ op: 'dealStaggerDamage', who: 'target', amount: '5' }] } })],
    }, { defender: actor('B', { stagger: 5, maxStagger: 10 }), defenderSkill: { dice: [die(99)] } });
    assert.equal(result.clashes[0].defenseRoll, null);
    assert.equal(result.clashes[0].attackRoll, 7);
    assert.equal(result.clashes[0].attackTotal, 9);
    assert.equal(result.defender.staggered, true);
    assert.equal(result.damage.toDefender, 18);
    assert.equal(result.hookTrace.filter(entry => entry.hookName === 'onOneSided').length, 1);
});

test('added counter dice oppose later incoming dice and used dice expire at page end without persistence', () => {
    const result = action({ onUse: [{ op: 'addCounterDie', min: '7', max: '7', dieType: 'pierce' }], dice: [die(1)] },
        { defenderSkill: { dice: [die(2), die(2), die(2)] } });
    assert.deepEqual(result.clashes.map(clash => clash.attackRoll), [1, 7, 7]);
    assert.equal(result.damage.toDefender, 10);
    assert.equal(result.attacker.counterDice.length, 0);
    const stored = action({ dice: [die(1)] }, { attacker: actor('A', { counterDice: [die(5, { category: 'counter' })] }),
        defenderSkill: { dice: [die(2), die(9)] } });
    assert.equal(stored.attacker.counterDice.length, 0);
});

test('LC preattack coin growth, clash/base modifiers and reuse are deterministic outputs', () => {
    const skill = preset('lc.skill.tremor_growth');
    const result = run(skill.onBeforeAttack, {}, { statuses: { 流血: { stacks: 12 }, 震颤: { stacks: 3, count: 2 } } });
    assert.equal(result.state.modifiers.basePowerDelta, 1);
    assert.equal(result.state.modifiers.coinPowerDelta, 3);
    assert.equal(result.state.modifiers.clashPowerDelta, 1);
    assert.equal(result.state.modifiers.extraCoinReuses, 1);
    const hit = run(skill.coins[0].onHit, result.state.self, result.state.target);
    assert.equal(hit.state.triggeredStatuses[0].statusId, '震颤');
    const limited = run([{ op: 'repeat', times: '16', body: [{ op: 'reuseCoin', times: '99' }] }]);
    assert.equal(limited.state.modifiers.extraCoinReuses, 16);
});

test('new operations, groups, immunity, discard hooks and exhaust all contribute to budgets', () => {
    const budget = execute => evaluateAssetPowerBudget({ kind: 'effect', execute }).score;
    for (const op of ['scaleStatus', 'triggerStatusNow', 'addCounterDie', 'modifyBasePower', 'modifyCoinPower',
        'modifyClashPower', 'modifyDamagePct', 'reuseCoin', 'modifyAllDicePower', 'modifyRemainingDicePower', 'modifyDieBounds']) {
        assert.ok(budget([createDefaultBlock(op)]) > 0, op);
    }
    const bonus = { op: 'drawCards', who: 'self', amount: '3' };
    assert.ok(budget([bonus, { op: 'consumeStatus', who: 'self', amount: '5' }]) < budget([bonus]));
    const single = budget([{ op: 'applyStatus', who: 'target', stacks: '2', count: '0' }]);
    const group = budget([{ op: 'applyStatus', who: 'all_enemies', stacks: '2', count: '0' }]);
    assert.ok(Math.abs(group - single * (5 * 2 / 3)) < 0.2); // Phase 2C replaces the fixed 1.6 weight.
    const page = { kind: 'skill_lor', dice: [die(5)] };
    const base = evaluateAssetPowerBudget(page).score;
    assert.ok(evaluateAssetPowerBudget({ ...page, dice: [die(5, { immuneToPower: true })] }).score > base);
    assert.ok(evaluateAssetPowerBudget({ ...page, keywords: ['exhaust'] }).score < base);
    assert.ok(evaluateAssetPowerBudget({ ...page, onDiscard: [bonus] }).score > base);
    const boss = evaluateAssetPowerBudget({ ...page, onUse: [{ op: 'addCounterDie', min: '999', max: '999' }] });
    assert.equal(boss.exiledToOutskirts, true);
});

test('new hook failures retain RNG rollback and leave all supplied actors untouched', () => {
    const rng = new SeededRandom('phase2b-failure');
    const before = rng.snapshot();
    const attacker = actor('A', { statuses: { 充能: { stacks: 5, count: 0 } } });
    const defender = actor('B');
    const actorsBefore = clone({ attacker, defender });
    assert.throws(() => action({ dice: [die(2), die(2, { hooks: { onHit: [{ op: 'healHp', who: 'self', amount: 'status(self, "__proto__")' }] } })] },
        { rng, attacker, defender }));
    assert.deepEqual(rng.snapshot(), before);
    assert.deepEqual({ attacker, defender }, actorsBefore);
});
