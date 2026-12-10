import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_EMOTION_THRESHOLDS, createEmotionState, recordDieRollEmotion,
    recordClashOutcomeEmotion, advanceEmotionLevelIfReady, applyStaggerDamage,
    getEffectiveResistanceMultiplier, onSceneEndStaggerRecovery, runDieHookBlocks } from '../engine/lor-mechanics.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { SeededRandom } from '../engine/random.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';

const page = BUILTIN_CODEX_PRESETS.find(asset => asset.id === 'lor.page.light_barrage');
const clone = value => JSON.parse(JSON.stringify(value));
const actor = (name, overrides = {}) => ({ id: name, name, hp: 100, maxHp: 100,
    attackLevel: 1, defenseLevel: 1, attackPower: 0, defensePower: 0,
    statuses: [], ...overrides });
const die = (min, max = min, hooks = {}) => ({ category: 'offense', dieType: 'slash', min, max, hooks });

test('emotion state defaults are immutable and thresholds are frozen', () => {
    const initial = createEmotionState();
    assert.deepEqual(initial, { level: 0, positive: 0, negative: 0, totalCoins: 0, pendingLevelUp: false, lean: 'neutral' });
    assert.ok(Object.isFrozen(DEFAULT_EMOTION_THRESHOLDS));
    const next = recordDieRollEmotion(Object.freeze(initial), { rolled: 8, min: 3, max: 8 });
    assert.equal(next.positive, 1);
    assert.equal(initial.positive, 0);
    assert.notEqual(next, initial);
});

test('maximum/win grant positive coins and minimum/loss grant negative coins', () => {
    let state = createEmotionState();
    state = recordDieRollEmotion(state, { rolled: 8, min: 3, max: 8 });
    state = recordClashOutcomeEmotion(state, 'win');
    state = recordDieRollEmotion(state, { rolled: 3, min: 3, max: 8 });
    state = recordClashOutcomeEmotion(state, 'lose');
    assert.equal(state.positive, 2);
    assert.equal(state.negative, 2);
    assert.equal(state.totalCoins, 4);
    assert.equal(state.pendingLevelUp, true);
    for (const rolled of [3, 5, 8]) {
        const fixed = recordDieRollEmotion(state, { rolled, min: rolled, max: rolled });
        assert.deepEqual(fixed, state); // Fixed dice never grant min/max coins.
    }
    assert.deepEqual(recordClashOutcomeEmotion(state, 'draw'), state);
    assert.deepEqual(recordDieRollEmotion(state, { rolled: 5, min: 3, max: 8 }), state);
});

test('emotion leveling resets current-level coins, preserves lifetime total and chooses lean', () => {
    for (const [positive, negative, lean] of [[2, 1, 'positive'], [1, 2, 'negative'], [2, 2, 'neutral']]) {
        const initial = createEmotionState({ positive, negative });
        const next = advanceEmotionLevelIfReady(initial);
        assert.deepEqual(next, { level: 1, positive: 0, negative: 0, totalCoins: positive + negative,
            pendingLevelUp: false, lean });
        assert.equal(initial.level, 0);
    }
    const insufficient = createEmotionState({ level: 2, positive: 4 });
    assert.deepEqual(advanceEmotionLevelIfReady(insufficient), insufficient);
});

test('emotion progresses through all thresholds, respects custom thresholds and stops at five', () => {
    let state = createEmotionState();
    for (const threshold of DEFAULT_EMOTION_THRESHOLDS) {
        for (let i = 0; i < threshold; i++) state = recordClashOutcomeEmotion(state, 'win');
        assert.equal(state.pendingLevelUp, true);
        state = advanceEmotionLevelIfReady(state);
    }
    assert.equal(state.level, 5);
    assert.equal(state.totalCoins, 27);
    state = recordClashOutcomeEmotion(state, 'win');
    assert.equal(state.pendingLevelUp, false);
    assert.equal(advanceEmotionLevelIfReady(state).level, 5);
    const custom = advanceEmotionLevelIfReady(createEmotionState({ positive: 1 }), [1, 2, 3, 4, 5]);
    assert.equal(custom.level, 1);
    assert.throws(() => advanceEmotionLevelIfReady(state, [0, 1, 2, 3, 4]));
    assert.throws(() => createEmotionState({ level: 6 }));
    assert.throws(() => createEmotionState({ positive: -1 }));
    assert.throws(() => recordClashOutcomeEmotion(state, 'victory'));
    assert.throws(() => recordDieRollEmotion(state, { rolled: 9, min: 1, max: 8 }));
});

test('stagger reaches zero immediately, forces fatal multipliers and cancels actions', () => {
    const initial = Object.freeze({ stagger: 4, maxStagger: 15, staggered: false });
    const result = applyStaggerDamage(initial, 10);
    assert.equal(result.staggerLoss, 4);
    assert.equal(result.triggeredStaggerNow, true);
    assert.equal(result.state.stagger, 0);
    assert.equal(result.state.staggered, true);
    assert.equal(result.state.skipRemainingActions, true);
    for (const base of [0, 0.25, 0.5, 1, 1.5, 4]) {
        assert.equal(getEffectiveResistanceMultiplier(result.state, base), 2);
    }
    assert.equal(getEffectiveResistanceMultiplier(initial, 0.5), 0.5);
    assert.equal(initial.stagger, 4);
    const again = applyStaggerDamage(result.state, 3);
    assert.equal(again.staggerLoss, 0);
    assert.equal(again.triggeredStaggerNow, false);
    assert.equal(applyStaggerDamage({ stagger: 0, maxStagger: 10 }, 0).triggeredStaggerNow, true);
});

test('stagger lasts through this scene and recovers only at the following scene end', () => {
    const triggered = applyStaggerDamage({ stagger: 3, maxStagger: 20 }, 3).state;
    const thisSceneEnd = onSceneEndStaggerRecovery(triggered);
    assert.equal(thisSceneEnd.staggered, true);
    assert.equal(thisSceneEnd.skipRemainingActions, true);
    const nextSceneEnd = onSceneEndStaggerRecovery(thisSceneEnd);
    assert.equal(nextSceneEnd.staggered, false);
    assert.equal(nextSceneEnd.stagger, 20);
    assert.equal(nextSceneEnd.skipRemainingActions, false);
    assert.equal(triggered.staggeredThisScene, true);
    assert.deepEqual(onSceneEndStaggerRecovery(nextSceneEnd), nextSceneEnd);
    // Restored state already staggered at scene start can recover at this end.
    assert.equal(onSceneEndStaggerRecovery({ stagger: 0, maxStagger: 7, staggered: true }).stagger, 7);
    assert.throws(() => applyStaggerDamage({ stagger: 3 }, -1));
});

test('die hook bridge executes light barrage loop and queues next-scene bleed', () => {
    const selfActor = { hp: 50, resource: 3, maxResource: 6 };
    const targetActor = { hp: 50, stagger: 30, maxStagger: 30 };
    const roll = runDieHookBlocks({ dieSpec: page.dice[0], hookName: 'onRoll', selfActor, targetActor });
    assert.equal(roll.state.self.resource, 0);
    assert.equal(roll.modifiers.powerDelta, 3);
    assert.equal(roll.modifiers.extraRerolls, 3);
    assert.ok(roll.trace.some(entry => entry.op === 'while'));
    const hit = runDieHookBlocks({ dieSpec: page.dice[0], hookName: 'onHit',
        selfActor: roll.state.self, targetActor: roll.state.target });
    assert.equal(hit.state.target.stagger, 27);
    assert.deepEqual(hit.state.target.nextSceneStatuses['流血'], { stacks: 2, count: 0 });
    assert.deepEqual(selfActor, { hp: 50, resource: 3, maxResource: 6 });
    assert.deepEqual(targetActor, { hp: 50, stagger: 30, maxStagger: 30 });
    const empty = runDieHookBlocks({ hookName: 'onHit', selfActor, targetActor });
    assert.deepEqual(empty.trace, []);
});

test('stagger caused inside a block list immediately affects later physical damage and prevents healing', () => {
    const result = runDieHookBlocks({ dieSpec: die(1, 1, { onHit: [
        { op: 'dealStaggerDamage', who: 'target', amount: '3' },
        { op: 'healStagger', who: 'target', amount: '20' },
        { op: 'dealHpDamage', who: 'target', amount: '4', damageType: 'slash' },
    ] }), hookName: 'onHit', selfActor: {}, targetActor: { hp: 20, stagger: 3, maxStagger: 20 } });
    assert.equal(result.state.target.stagger, 0);
    assert.equal(result.state.target.hp, 12);
    assert.equal(result.state.target.staggered, true);
    assert.equal(result.state.target.skipRemainingActions, true);
});

test('hook event payloads are detached and cannot invoke arbitrary script expressions', () => {
    const eventPayload = { bonus: 3 };
    const result = runDieHookBlocks({ dieSpec: die(1, 1, { onRoll: [{ op: 'modifyPower', amount: 'event.bonus' }] }),
        hookName: 'onRoll', selfActor: {}, targetActor: {}, eventPayload });
    assert.equal(result.modifiers.powerDelta, 3);
    result.state.event.bonus = 99;
    assert.equal(eventPayload.bonus, 3);
    assert.throws(() => runDieHookBlocks({ dieSpec: die(1, 1, { onRoll: [{ op: 'modifyPower', amount: 'globalThis.alert(1)' }] }),
        hookName: 'onRoll' }));
    assert.throws(() => runDieHookBlocks({ hookName: 'unknown' }));
});

test('LoR automatically counts roll and opposed clash coins without unilateral victory coins', () => {
    const result = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { formula: '[4-4]' }, defenderSkill: { formula: '[1-1]' }, rng: new SeededRandom('coins') });
    assert.equal(result.attacker.emotionState.positive, 1);
    assert.equal(result.defender.emotionState.negative, 1);
    const unopposed = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { formula: '[4-4]' }, rng: new SeededRandom('coins') });
    assert.equal(unopposed.attacker.emotionState.totalCoins, 0);
    const extremum = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { formula: '[1-2]' }, rng: { int: (_min, max) => max } });
    assert.equal(extremum.attacker.emotionState.positive, 1);
});

test('LoR supports optional emotion state and marks pending level-up without leveling mid-action', () => {
    const emotionState = createEmotionState({ positive: 2 });
    const result = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'), emotionState,
        attackerSkill: { formula: '[4-4]' }, defenderSkill: { formula: '[1-1]' }, rng: new SeededRandom('pending') });
    assert.equal(result.attacker.emotionState.pendingLevelUp, true);
    assert.equal(result.attacker.emotionState.level, 0);
    assert.equal(advanceEmotionLevelIfReady(result.attacker.emotionState).level, 1);
    assert.equal(emotionState.positive, 2);
});

test('LoR stagger cancels remaining defense dice and doubles subsequent incoming damage', () => {
    const attacker = actor('A');
    const defender = actor('B', { stagger: 5, maxStagger: 10 });
    const before = clone({ attacker, defender });
    const result = resolveLorAction({ round: 1, attacker, defender,
        attackerSkill: { formula: '[10-10][1-1]' }, defenderSkill: { formula: '[2-2][99-99]' }, rng: new SeededRandom('stagger') });
    assert.deepEqual(result.clashes.map(clash => clash.defenseRoll), [2, null]);
    assert.equal(result.damage.toDefender, 10); // (10 - 2) + (1 * 2)
    assert.equal(result.damage.toAttacker, 0);
    assert.equal(result.defender.hp, 90);
    assert.equal(result.defender.staggered, true);
    assert.equal(result.defender.skipRemainingActions, true);
    assert.deepEqual({ attacker, defender }, before);
});

test('an actor already staggered cannot act and receives fatal damage over base resistances', () => {
    const rng = new SeededRandom('skip');
    const skipped = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'), staggered: true,
        attackerSkill: { formula: '[9-9]' }, rng });
    assert.equal(rng.drawCount, 0);
    assert.equal(skipped.clashes.length, 0);
    const received = resolveLorAction({ round: 1, attacker: actor('A'),
        defender: actor('B', { staggered: true, hpResistances: { slash: 0.5 } }),
        attackerSkill: { dice: [die(5)] }, rng: new SeededRandom('fatal') });
    assert.equal(received.damage.toDefender, 10);
    const resisted = resolveLorAction({ round: 1, attacker: actor('A'),
        defender: actor('B', { hpResistances: { slash: 0.5 } }),
        attackerSkill: { dice: [die(5)] }, rng: new SeededRandom('resist') });
    assert.equal(resisted.damage.toDefender, 2);
});

test('LoR runs page hooks, rerolls and onHit effects deterministically with existing resource/status shapes', () => {
    const attacker = actor('A', { resource: { type: '光芒', value: 3, raw: '光芒:3' }, maxResource: 6 });
    const defender = actor('B', { stagger: 30, maxStagger: 30 });
    const input = { round: 1, attacker, defender, attackerSkill: { ...page, dice: [page.dice[0]] } };
    const before = clone(input);
    const rngA = new SeededRandom('barrage');
    const rngB = new SeededRandom('barrage');
    const a = resolveLorAction({ ...input, rng: rngA });
    const b = resolveLorAction({ ...input, rng: rngB });
    assert.deepEqual(a, b);
    assert.deepEqual(rngA.draws, rngB.draws);
    assert.equal(rngA.drawCount, 4);
    assert.equal(a.attacker.resource.value, 0);
    assert.equal(a.attacker.resource.raw, '光芒:0');
    assert.equal(a.attacker.cardsDrawn, 1);
    assert.equal(a.clashes[0].attackTotal, a.clashes[0].attackRoll + 3);
    assert.deepEqual(a.defender.nextSceneStatuses['流血'], { stacks: 2, count: 0 });
    assert.equal(a.defender.stagger, 30 - a.damage.toDefender - 3);
    assert.deepEqual(input, before);
});

test('next die power and destruction modifiers are applied to later dice', () => {
    const result = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { dice: [die(5, 5, { onClashWin: [
            { op: 'modifyNextDiePower', amount: '3' }, { op: 'destroyTargetNextDie' },
        ] }), die(1)] }, defenderSkill: { dice: [die(1), die(99)] }, rng: new SeededRandom('mods') });
    assert.equal(result.clashes[1].attackTotal, 4);
    assert.equal(result.clashes[1].defenseRoll, null);
    assert.equal(result.damage.toDefender, 8);
});

test('block and evade success dispatch their hooks without dealing HP attack damage', () => {
    for (const [dieType, hookName] of [['block', 'onBlockSuccess'], ['evade', 'onEvadeSuccess']]) {
        const result = resolveLorAction({ round: 1, attacker: actor('A', { stagger: 10, maxStagger: 10 }),
            defender: actor('B'), attackerSkill: { dice: [die(1)] },
            defenderSkill: { dice: [{ ...die(5), category: 'defense', dieType,
                hooks: { [hookName]: [{ op: 'modifyResource', who: 'self', amount: '1' }] } }] }, rng: new SeededRandom(hookName) });
        assert.equal(result.damage.toAttacker, 0);
        assert.ok(result.hookTrace.some(entry => entry.hookName === hookName));
    }
});

test('hook HP damage is included in returned damage totals and settlements', () => {
    const result = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { dice: [die(2, 2, { onHit: [{ op: 'dealHpDamage', who: 'target', amount: '3', damageType: 'true' }] })] },
        rng: new SeededRandom('extra-damage') });
    assert.equal(result.damage.toDefender, 5);
    assert.equal(result.defender.hp, 95);
    assert.match(result.reportText, /HP-5/);
});

test('an unrelated page hook does not introduce default stagger or resources to legacy actors', () => {
    const result = resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
        attackerSkill: { formula: '[2-2]', onUse: [{ op: 'drawCards', who: 'self', amount: '1' }] },
        rng: new SeededRandom('legacy-hook') });
    assert.equal(result.attacker.cardsDrawn, 1);
    assert.equal(Object.hasOwn(result.attacker, 'stagger'), false);
    assert.equal(Object.hasOwn(result.defender, 'stagger'), false);
    assert.equal(Object.hasOwn(result.defender, 'resource'), false);
    assert.equal(Object.hasOwn(result.attacker, 'statusEffects'), false);
    assert.equal(result.damage.toDefender, 2);
});

test('top-level diceBlocks works and malformed blocks/reroll overflow do not commit RNG or mutate actors', () => {
    const attacker = actor('A');
    const defender = actor('B');
    const input = { round: 1, attacker, defender, attackerSkill: { name: 'blocks' } };
    const result = resolveLorAction({ ...input, diceBlocks: [die(3)], rng: new SeededRandom('top-level') });
    assert.equal(result.damage.toDefender, 3);
    const badDice = [
        [die(-1, 3)],
        [die(1, 2, { onRoll: [{ op: 'rerollCurrentDie', times: '9999' }] })],
        [die(1), die(1, 1, { onHit: [{ op: 'modifyResource', amount: '1 / 0' }] })],
    ];
    for (const diceBlocks of badDice) {
        const rng = new SeededRandom('invalid');
        const before = rng.snapshot();
        assert.throws(() => resolveLorAction({ ...input, diceBlocks, rng }));
        assert.deepEqual(rng.snapshot(), before);
        assert.equal(rng.draws.length, 0);
    }
    assert.deepEqual(attacker, actor('A'));
    assert.deepEqual(defender, actor('B'));
});
