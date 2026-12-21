import test from 'node:test';
import assert from 'node:assert/strict';
import { BLOCK_LIMITS, MAX_APPENDED_PAGE_DICE, CITY_TIERS, validateCodexAsset, validateBlockList } from '../codex/block-schema.js';
import { executeBlockList } from '../codex/block-executor.js';
import { evaluateAssetPowerBudget, evaluateEffectiveCost, getMechanicTierFloor, MECHANIC_TIER_FLOORS } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { SeededRandom } from '../engine/random.js';
import { createI18n } from '../i18n/index.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const actor = (name, extra = {}) => ({ id: name, name, hp: 1000, maxHp: 1000, stagger: 1000, maxStagger: 1000,
    attackLevel: 1, defenseLevel: 1, attackPower: 0, defensePower: 0, statuses: [], ...extra });
const die = (min, hooks = {}, max = min) => ({ category: 'offense', dieType: 'pierce', min, max, hooks });
const page = (dice = [die(1)], extra = {}) => ({ kind: 'skill_lor', id: 'test.page', name: 'test.page', cost: 0, dice, ...extra });
const resolve = (attackerSkill, extra = {}) => resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
    attackerSkill, rng: new SeededRandom('phase3c'), ...extra });
const run = (blocks, extra = {}) => executeBlockList(blocks, { mode: 'skill', self: actor('A'), target: actor('B'), ...extra });
const tierRank = id => CITY_TIERS.findIndex(tier => tier.id === id);
const append = (amount = 2) => ({ op: 'appendPageDie', min: String(amount), max: String(amount) });
const destroyCurrent = { op: 'destroyTargetCurrentDie' };
const absorb = { op: 'appendDiscardedPageDice' };
const sameNameDiscard = { op: 'discardCards', who: 'self', amount: '1', strategy: 'same_name', destination: 'deck_bottom' };
const clone = value => JSON.parse(JSON.stringify(value));

test('static LoR pages stop at five dice while runtime extension reaches eight total', () => {
    assert.equal(BLOCK_LIMITS.maxDicePerLorPage, 5);
    assert.equal(MAX_APPENDED_PAGE_DICE, 8);
    assert.throws(() => validateCodexAsset(page(Array.from({ length: 6 }, () => die(1)))), /exceed.*5/i);
    const base = page(Array.from({ length: 5 }, () => die(1)), { onUse: [{ op: 'repeat', times: '16', body: [append(2)] }] });
    assert.equal(validateCodexAsset(base).dice.length, 5);
    const result = resolve(base);
    assert.equal(result.clashes.length, 8);
    assert.equal(result.damage.toDefender, 11);
    const direct = run([{ op: 'repeat', times: '16', body: [append()] }], { context: { currentPageDice: base.dice } });
    assert.equal(direct.state.modifiers.appendedPageDice.length, 3);
    assert.equal(run([{ op: 'repeat', times: '16', body: [append()] }]).state.modifiers.appendedPageDice.length, 8);
    const rng = new SeededRandom('legacy-static-limit');
    assert.throws(() => resolve({ name: 'legacy', formula: '[1-1]'.repeat(6) }, { rng }), /5 initial dice/);
    assert.equal(rng.drawCount, 0);
});

test('losing clash destruction cancels the opponent current die damage, stagger and onHit', () => {
    const attacker = actor('A');
    const defender = actor('B');
    const result = resolve(page([die(1, { onClashLose: [destroyCurrent] })]), {
        attacker, defender, defenderSkill: page([die(9, { onHit: [
            { op: 'dealHpDamage', who: 'target', amount: '99' },
            { op: 'dealStaggerDamage', who: 'target', amount: '99' },
        ] })]),
    });
    assert.equal(result.attacker.hp, 1000);
    assert.equal(result.attacker.stagger, 1000);
    assert.equal(result.damage.toAttacker, 0);
    assert.equal(result.clashes[0].result, 'Bw');
    assert.equal(result.clashes[0].defenseDestroyed, true);
    assert.equal(result.hookTrace.some(entry => entry.side === 'defender' && entry.hookName === 'onHit'), false);
    assert.ok(result.destructionEvents.some(event => event.type === 'current' && event.target === 'defender' && event.applied));
    assert.equal(attacker.hp, 1000);
});

test('current destruction interrupts additional rolls without cancelling later independent dice', () => {
    const rng = new SeededRandom('interrupt-current');
    const result = resolve(page([die(1, { onClashLose: [destroyCurrent] }), die(2)]), {
        rng, defenderSkill: page([die(9, { onRoll: [{ op: 'rerollCurrentDie', times: '3' }],
            onHit: [{ op: 'dealHpDamage', who: 'target', amount: '99' }] }), die(5)]),
    });
    assert.equal(rng.drawCount, 4); // 2 initial clash draws, then 2 draws for the next pair.
    assert.equal(rng.draws.some(draw => draw.label.includes('reroll')), false);
    assert.equal(result.damage.toAttacker, 3);
    assert.equal(result.attacker.stagger, 997);
    assert.equal(result.clashes.length, 2);
    assert.equal(result.clashes[1].defenseRoll, 5);
});

test('destruction in onRoll and onClashStart is scoped to that current opposing die', () => {
    for (const hookName of ['onRoll', 'onClashStart']) {
        const rng = new SeededRandom(hookName);
        const result = resolve(page([die(1, { [hookName]: [destroyCurrent] }), die(1)]), {
            rng, defenderSkill: page([die(20, { onHit: [{ op: 'dealHpDamage', amount: '100' }] }), die(3)]),
        });
        assert.equal(result.clashes[0].defenseRoll, null);
        assert.equal(result.clashes[1].defenseRoll, 3);
        assert.equal(result.damage.toAttacker, 2);
        assert.equal(result.damage.toDefender, 1);
        assert.equal(rng.drawCount, 3);
    }
});

test('a cancelled winner cannot execute damage blocks in its remaining clash-win or hit hooks', () => {
    const result = resolve(page([die(1, { onClashLose: [destroyCurrent] })]), { defenderSkill: page([die(9, {
        onClashWin: [{ op: 'dealHpDamage', who: 'target', amount: '20' }],
        onHit: [{ op: 'dealStaggerDamage', who: 'target', amount: '20' }],
    })]) });
    assert.equal(result.attacker.hp, 1000);
    assert.equal(result.attacker.stagger, 1000);
    assert.equal(result.damage.toAttacker, 0);
});

test('next-die destruction launched onRoll leaves the current clash intact', () => {
    const result = resolve(page([die(9, { onRoll: [{ op: 'destroyTargetNextDie', count: '1' }] }), die(1), die(1)]), {
        defenderSkill: page([die(3), die(9)], { onUse: [append(4)] }),
    });
    assert.deepEqual(result.clashes.map(clash => clash.defenseRoll), [3, null, 4]);
    assert.equal(result.damage.toDefender, 7);
    assert.equal(result.damage.toAttacker, 3);
});

test('next-die destruction can consume a queued appended die after the original die', () => {
    const result = resolve(page([die(1), die(1)]), {
        defenderSkill: page([die(9, { onClashWin: [{ op: 'destroyTargetNextDie' }] })]),
        context: { currentPageName: 'test.page' },
    });
    assert.equal(result.damage.toDefender, 0);
    assert.ok(result.destructionEvents.some(event => event.type === 'next' && event.index === 2));
    const appended = resolve(page([die(9, { onClashWin: [{ op: 'destroyTargetNextDie' }] }), die(1)]), {
        defenderSkill: page([die(1)], { onUse: [append(10)] }),
    });
    assert.deepEqual(appended.clashes.map(clash => clash.defenseRoll), [1, null]);
    assert.equal(appended.damage.toAttacker, 0);
});

test('remaining destruction clears initial and appended queue entries for either selected side', () => {
    const target = resolve(page([die(9, { onClashWin: [{ op: 'destroyRemainingDice', who: 'target' }] }), die(1)]), {
        defenderSkill: page([die(1), die(20)], { onUse: [append(30)] }),
    });
    assert.deepEqual(target.clashes.map(clash => clash.defenseRoll), [1, null]);
    assert.equal(target.damage.toAttacker, 0);
    assert.equal(target.destructionEvents.find(event => event.type === 'remaining').count, 2);
    const self = resolve(page([die(1, { onClashLose: [{ op: 'destroyRemainingDice', who: 'self' }] }), die(20)], { onUse: [append(30)] }),
        { defenderSkill: page([die(9)]) });
    assert.equal(self.clashes.length, 1);
    assert.equal(self.damage.toDefender, 0);
    assert.equal(self.destructionEvents.find(event => event.type === 'remaining').target, 'attacker');
    assert.equal(self.destructionEvents.find(event => event.type === 'remaining').count, 2);
});

test('remaining destruction cannot resurrect an active page through a later append hook', () => {
    const result = resolve(page([die(1)], { onUse: [{ op: 'destroyRemainingDice', who: 'self' }, append(50)] }));
    assert.equal(result.clashes.length, 0);
    assert.equal(result.damage.toDefender, 0);
});

test('ancient-rules standby counters are protected from all three non-shatter destruction scopes', () => {
    const defender = actor('B', { persistCounterDiceThisScene: true,
        counterDice: [{ ...die(7), category: 'counter', reusable: true }] });
    for (const op of ['destroyTargetNextDie', 'destroyRemainingDice']) {
        const result = resolve(page([die(1)], { onUse: [{ op, who: 'target' }] }), { defender });
        assert.equal(result.clashes[0].defenseRoll, 7);
        assert.equal(result.defender.counterDice.length, 1);
    }
    const current = resolve(page([die(1, { onClashLose: [destroyCurrent] })]), { defender });
    assert.equal(current.damage.toAttacker, 6);
    assert.equal(current.defender.counterDice.length, 1);
    assert.ok(current.destructionEvents.some(event => event.protectedCounter));
});

test('same-name discard sends only matched hand pages to the deck bottom and records its dice', () => {
    const matching = page([die(2), die(3)], { id: 'copy', name: '火光一闪' });
    const other = page([die(99)], { id: 'other', name: '其他书页' });
    const self = actor('A', { handPages: [other, matching], deck: [], deckCount: 2 });
    const before = clone(self);
    const result = run([sameNameDiscard], { self, context: { currentPageName: '火光一闪' } });
    assert.deepEqual(result.state.discardRequests, [{ who: 'self', actorName: 'A', amount: 1, strategy: 'same_name', destination: 'deck_bottom' }]);
    assert.equal(result.state.self.handCount, 1);
    assert.equal(result.state.self.handPages[0].id, 'other');
    assert.equal(result.state.self.deck[0].id, 'copy');
    assert.equal(result.state.self.deckCount, 3);
    assert.equal(result.state.self.discardCount, 0);
    assert.deepEqual(result.state.event.lastDiscarded.dice, matching.dice);
    assert.deepEqual(self, before);
});

test('missing same-name pages produce a zero hit and suppress both stale dice and template fallback', () => {
    const result = run([sameNameDiscard, absorb], { self: actor('A', { handPages: [page([die(99)], { name: 'other' })] }),
        context: { currentPageName: '火光一闪', currentPageDice: [die(8)], discardedPageDice: [die(9)] },
        event: { lastDiscarded: { amount: 1, dice: [die(100)] } } });
    assert.equal(result.state.event.lastDiscarded.amount, 0);
    assert.deepEqual(result.state.event.lastDiscarded.dice, []);
    assert.equal(result.state.modifiers.appendedPageDice.length, 0);
    assert.equal(run([sameNameDiscard, absorb], { self: actor('A', { handCount: 5 }), context: { currentPageDice: [die(9)] } })
        .state.modifiers.appendedPageDice.length, 0);
});

test('a second zero-hit discard clears the first request instead of duplicating stale matched dice', () => {
    const matching = page([die(2)], { name: '火光一闪' });
    const result = run([sameNameDiscard, sameNameDiscard, absorb], {
        self: actor('A', { hand: [matching] }), context: { currentPageName: matching.name, currentPageDice: [die(5)] },
    });
    assert.deepEqual(result.state.discardRequests.map(request => request.amount), [1, 0]);
    assert.equal(result.state.modifiers.appendedPageDice.length, 0);
});

test('clones strip every source hook and obey explicit maxDice and total page capacity', () => {
    const recursive = die(3, { onHit: [sameNameDiscard, absorb], onClashWin: [append()] });
    const before = clone(recursive);
    const result = run([{ op: 'appendDiscardedPageDice', maxDice: '99' }], {
        context: { currentPageDice: Array.from({ length: 5 }, () => die(1)), discardedPageDice: Array.from({ length: 7 }, () => recursive) },
    });
    assert.equal(result.state.modifiers.appendedPageDice.length, 3);
    assert.ok(result.state.modifiers.appendedPageDice.every(clone => Object.keys(clone.hooks).length === 0));
    assert.deepEqual(recursive, before);
    const limited = run([{ op: 'appendDiscardedPageDice', maxDice: '1' }], { context: { discardedPageDice: [die(2), die(3)] } });
    assert.equal(limited.state.modifiers.appendedPageDice.length, 1);
    assert.equal(run([{ op: 'appendDiscardedPageDice', maxDice: '' }], { context: { discardedPageDice: [die(2)] } })
        .state.modifiers.appendedPageDice.length, 1);
});

test('explicit current-page templates support sandbox fallback without a discard request', () => {
    const result = run([absorb], { context: { currentPageDice: [die(2), die(3)] } });
    assert.deepEqual(result.state.modifiers.appendedPageDice.map(d => d.min), [2, 3]);
    const absent = run([absorb]);
    assert.equal(absent.state.modifiers.appendedPageDice.length, 0);
});

test('absorbed dice remain independent after current destruction, but next/remaining destruction can remove them', () => {
    const copy = page([die(2, { onHit: [sameNameDiscard, absorb] })], { name: '火光一闪' });
    const self = actor('A', { handPages: [copy] });
    const skill = page([die(1, { onClashLose: [destroyCurrent] })], { name: copy.name, onUse: [sameNameDiscard, absorb] });
    const result = resolve(skill, { attacker: self, defenderSkill: page([die(9)]) });
    assert.equal(result.attacker.hp, 1000);
    assert.deepEqual(result.clashes.map(clash => clash.attackRoll), [1, 2]);
    assert.equal(result.damage.toDefender, 2);
    assert.equal(result.discardRequests.length, 1);
    for (const op of ['destroyTargetNextDie', 'destroyRemainingDice']) {
        const removed = resolve({ ...skill, dice: [die(1)] }, { attacker: self,
            defenderSkill: page([die(9, { onClashWin: [{ op, who: 'target' }] })]) });
        assert.equal(removed.damage.toDefender, 0);
        assert.ok(removed.destructionEvents.some(event => event.target === 'attacker'));
    }
});

test('last discarded dice can be consumed by a later hook in the same action', () => {
    const copy = page([die(2)], { name: '火光一闪' });
    const result = resolve(page([die(3, { onHit: [absorb] })], { name: copy.name, onUse: [sameNameDiscard] }),
        { attacker: actor('A', { handPages: [copy] }) });
    assert.deepEqual(result.clashes.map(clash => clash.attackRoll), [3, 2]);
    assert.equal(result.discardRequests.length, 1);
});

test('known random hand selection replays and failures roll back both sampling and actor changes', () => {
    const hand = [page([die(2)], { id: 'one' }), page([die(3)], { id: 'two' }), page([die(4)], { id: 'three' })];
    const self = actor('A', { handPages: hand });
    const rngA = new SeededRandom('discard-random');
    const rngB = new SeededRandom('discard-random');
    const block = { op: 'discardCards', who: 'self', amount: '1', strategy: 'random' };
    const a = run([block, absorb], { self, rng: rngA });
    const b = run([block, absorb], { self, rng: rngB });
    assert.deepEqual(a, b);
    assert.equal(a.state.modifiers.appendedPageDice.length, 1);
    assert.deepEqual(rngA.draws, rngB.draws);
    const cursor = rngA.snapshot();
    const before = clone(self);
    assert.throws(() => run([block, { op: 'modifyPower', amount: '1 / 0' }], { self, rng: rngA }));
    assert.deepEqual(rngA.snapshot(), cursor);
    assert.deepEqual(self, before);
});

test('tier floors raise low-number destruction pages without directly altering their price score', () => {
    const current = evaluateAssetPowerBudget(page([die(1, { onClashLose: [destroyCurrent] })]));
    assert.ok(tierRank(current.tier.id) >= tierRank('star_of_the_city'));
    assert.equal(current.tierFloor.tierId, 'star_of_the_city');
    assert.equal(current.score, 19.5);
    assert.equal(current.suggestedCost, 1); // Price follows numeric score, not Star-of-the-City's floor.
    assert.match(current.breakdown.join('\n'), /机制保底.*destroyTargetCurrentDie/);
    for (const who of ['target', 'self']) {
        const remaining = evaluateAssetPowerBudget(page([die(1, { onClashLose: [{ op: 'destroyRemainingDice', who }] })]));
        assert.equal(remaining.tier.id, 'impuritas_civitatis');
        assert.match(remaining.tierFloor.reasons.join(' '), new RegExp(`who=${who}`));
    }
});

test('five losing 1-1 destruction dice pay the full mechanism cost without loss/roll discounts', () => {
    const blocks = [{ op: 'destroyTargetNextDie' }];
    const cost = hookName => evaluateAssetPowerBudget(page(Array.from({ length: 5 }, () => die(1, { [hookName]: blocks }))));
    const lose = cost('onClashLose');
    const roll = cost('onRoll');
    assert.equal(lose.score, roll.score);
    assert.ok(lose.score >= 49);
    assert.ok(lose.suggestedCost > 0);
    assert.ok(tierRank(lose.tier.id) >= tierRank('star_of_the_city'));
    const three = evaluateAssetPowerBudget(page([die(1, { onClashLose: [{ op: 'destroyTargetNextDie', count: '1 + 2' }] })]));
    assert.equal(three.tier.id, 'impuritas_civitatis');
    assert.match(three.tierFloor.reasons.join(' '), /count≈3/);
});

test('destruction inside conditional lose/roll hooks does not recover the forbidden probability discount', () => {
    const direct = evaluateAssetPowerBudget(page([die(1, { onClashLose: [destroyCurrent] })]));
    const nested = evaluateAssetPowerBudget(page([die(1, { onClashLose: [{ op: 'if', condition: '0', body: [destroyCurrent] }] })]));
    assert.equal(direct.score, nested.score);
    assert.equal(nested.tierFloor.tierId, 'star_of_the_city');
});

test('calm-style 0-cost discard-one draw-two page retains a zero suggested Light cost', () => {
    const calm = page([die(3, {}, 6)], { onUse: [
        { op: 'discardCards', who: 'self', amount: '1', strategy: 'random' },
        { op: 'drawCards', who: 'self', amount: '2' },
    ] });
    assert.equal(evaluateAssetPowerBudget(calm).suggestedCost, 0);
    const immune = evaluateAssetPowerBudget(page([{ ...die(1), immuneToPower: true }]));
    assert.equal(immune.tier.id, 'urban_plague');
    assert.equal(immune.suggestedCost, 0);
});

test('mechanic floor rules cover every specified class and choose the maximum independently of score', () => {
    for (const [op, expected] of [['appendPageDie', 'urban_plague'], ['appendDiscardedPageDice', 'urban_plague'],
        ['reuseCoin', 'urban_plague'], ['triggerStatusNow', 'urban_plague'], ['scaleStatus', 'urban_nightmare'],
        ['setCounterPersistence', 'star_of_the_city']]) {
        const result = evaluateAssetPowerBudget({ kind: 'effect', execute: [{ op }] });
        assert.equal(result.tierFloor.tierId, expected, op);
        assert.ok(tierRank(result.tier.id) >= tierRank(expected));
    }
    const all = evaluateAssetPowerBudget(page([die(1)], { range: 'mass_individual', onUse: [
        { op: 'reuseCoin' }, { op: 'scaleStatus' }, { op: 'destroyRemainingDice', who: 'target' },
    ] }));
    assert.equal(all.tierFloor.tierId, 'impuritas_civitatis');
    assert.ok(all.tierFloor.reasons.length >= 3);
    assert.equal(all.exiledToOutskirts, false);
    assert.equal(evaluateAssetPowerBudget({ kind: 'skill_lc', coins: [{ coinKind: 'unbreakable' }] }).tierFloor.tierId, 'urban_nightmare');
    assert.equal(evaluateAssetPowerBudget(null).tierFloor, null);
    assert.equal(evaluateAssetPowerBudget(page()).tierFloor, null);
});

test('only a printed zero cost raises Ancient Rules to Impuritas without changing its score or recommendation', () => {
    const ancient = BUILTIN_CODEX_PRESETS.find(asset => asset.id === 'lor.page.ancient_rules');
    for (const cost of [0, 1, 2, 3]) {
        const asset = validateCodexAsset({ ...ancient, cost });
        const budget = evaluateAssetPowerBudget(asset);
        const expected = cost === 0 ? 'impuritas_civitatis' : 'star_of_the_city';
        assert.equal(budget.tier.id, expected);
        assert.equal(budget.tierFloor.tierId, expected);
        assert.deepEqual(getMechanicTierFloor(asset), budget.tierFloor);
        assert.equal(budget.score, 28);
        assert.equal(budget.suggestedCost, 2);
        assert.equal(Boolean(budget.costWarning), cost < 2);
        assert.equal(budget.exiledToOutskirts, false);
        assert.equal(budget.breakdown.some(line => /机制保底 杂质.*0 费.*整幕/.test(line)), cost === 0);
    }
    const discounted = { ...ancient, costModifierExpr: '-2' };
    assert.equal(evaluateEffectiveCost(discounted).effectiveCost, 0);
    assert.equal(getMechanicTierFloor(discounted).tierId, 'star_of_the_city');
    assert.equal(getMechanicTierFloor({ ...ancient, cost: undefined }).tierId, 'star_of_the_city');
});

test('scene rules use the owning page price even inside a discounted hook, without affecting ordinary equipment', () => {
    const rule = { op: 'setCounterPersistence', who: 'self' };
    const ordinary = page([], { keywords: ['equip'], onUse: [{ op: 'addCounterDie' }] });
    assert.equal(evaluateAssetPowerBudget(ordinary).tierFloor, null);
    const conditional = page([die(1, { onClashLose: [rule] })]);
    const free = evaluateAssetPowerBudget(conditional);
    assert.equal(free.tier.id, 'impuritas_civitatis');
    assert.equal(free.suggestedCost, 0);
    const paid = evaluateAssetPowerBudget({ ...conditional, cost: 1 });
    assert.equal(paid.tier.id, 'star_of_the_city');
    assert.equal(paid.suggestedCost, 0);
    assert.match(paid.costWarning, /低费/);
    assert.equal(getMechanicTierFloor(page([], { persistCounterDiceThisScene: true })).tierId, 'impuritas_civitatis');
    assert.equal(evaluateAssetPowerBudget({ persistCounterDiceThisScene: true }).tierFloor.tierId, 'star_of_the_city');
    const combined = page([], { cost: 2, onUse: [rule, { op: 'destroyRemainingDice', who: 'target' }] });
    assert.equal(evaluateAssetPowerBudget(combined).tier.id, 'impuritas_civitatis');
});

test('single-target remaining destruction and new discard/clone defaults validate explicitly', () => {
    assert.equal(validateBlockList([{ op: 'discardCards' }])[0].destination, 'discard');
    assert.equal(validateBlockList([absorb])[0].maxDice, '8');
    assert.equal(validateBlockList([{ op: 'destroyRemainingDice' }])[0].who, 'target');
    for (const who of ['all_allies', 'all_enemies', 'random_enemies']) assert.throws(() => validateBlockList([{ op: 'destroyRemainingDice', who }]));
});

test('all new operations, discard options and floor reasons have direct symmetric translations', () => {
    for (const locale of ['zh-CN', 'en-US']) {
        const i18n = createI18n({ locale });
        const keys = ['blocks.ops.destroyTargetCurrentDie', 'blocks.ops.destroyRemainingDice', 'blocks.ops.appendDiscardedPageDice',
            'blocks.fields.destination', 'blocks.fields.maxDice', 'blocks.options.same_name', 'blocks.options.discard', 'blocks.options.deck_bottom',
            'budget.tier_floor', 'budget.tier_floor_cost_notice', ...MECHANIC_TIER_FLOORS.map(rule => rule.reasonKey)];
        for (const key of keys) { assert.equal(i18n.hasKey(key), true, `${locale} ${key}`); assert.notEqual(i18n.t(key), key); }
    }
});

test('offline ancient-rules validator still exits successfully with unchanged public exports', () => {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const result = spawnSync(process.execPath, ['scripts/validate-asset.mjs', '--preset', 'lor.page.ancient_rules'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /lor.page.ancient_rules/);
});
