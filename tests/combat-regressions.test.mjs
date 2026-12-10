import test from 'node:test';
import assert from 'node:assert/strict';

import { createCombatant } from '../engine/combatant.js';
import { resolveLcAction } from '../engine/modes/lc.js';
import { resolveLorAction } from '../engine/modes/lor.js';

function sequenceChance(values) {
    let index = 0;
    return {
        chance(_probability, label) {
            if (index >= values.length) {
                throw new Error(`Unexpected LC random draw: ${label}`);
            }
            return values[index++];
        },
        get draws() {
            return index;
        },
    };
}

function lcCombatant(name, overrides = {}) {
    return createCombatant({
        name,
        mode: 'LC',
        hp: 100,
        maxHp: 100,
        attackLevel: 1,
        defenseLevel: 1,
        sanity: 0,
        ...overrides,
    });
}

function lorCombatant(name, overrides = {}) {
    return createCombatant({
        name,
        mode: 'LoR',
        hp: 100,
        maxHp: 100,
        attackLevel: 1,
        defenseLevel: 1,
        ...overrides,
    });
}

test('LC unilateral attacks do not change SP, sanity, or the mirrored resource', () => {
    const attacker = lcCombatant('A', { sanity: 17 });
    const defender = lcCombatant('B', { sanity: -11 });
    const rng = sequenceChance([true]);

    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '单方面攻击', basePower: 4, formula: '{+2}' },
        defender,
        rng,
    });

    assert.deepEqual(result.spDelta, { attacker: 0, defender: 0 });
    assert.equal(result.flags.unopposed, true);
    assert.equal(result.attacker.sanity, 17);
    assert.equal(result.defender.sanity, -11);
    assert.deepEqual(result.attacker.resource, attacker.resource);
    assert.deepEqual(result.defender.resource, defender.resource);
});

test('LC counts a tie and the decisive attempt as two total subrounds for SP', () => {
    const rng = sequenceChance([
        true, true,  // R1: 1 vs 1, tie
        true, false, // R2: 1 vs 0, attacker wins
        true,        // winner S
    ]);
    const result = resolveLcAction({
        round: 1,
        attacker: lcCombatant('A'),
        attackerSkill: { name: '攻势', basePower: 0, formula: '{+1}' },
        defender: lcCombatant('B'),
        defenderSkill: { name: '应战', basePower: 0, formula: '{+1}' },
        rng,
    });

    const clashes = result.report.events.filter(event => event.kind === 'clash');
    assert.deepEqual(clashes.map(event => event.result), ['Draw', 'Aw']);
    assert.deepEqual(result.spDelta, { attacker: 12, defender: -7 });
    assert.equal(result.attacker.sanity, 12);
    assert.equal(result.attacker.resource.value, 12);
    assert.equal(result.defender.sanity, -7);
    assert.equal(result.defender.resource.value, -7);
});

test('LC SP clamps at its boundary, returns the actual delta, and synchronizes resource', () => {
    const result = resolveLcAction({
        round: 1,
        attacker: lcCombatant('A', { sanity: 40 }),
        attackerSkill: { name: '压制', basePower: 1, formula: '{+1}' },
        defender: lcCombatant('B', { sanity: -42 }),
        defenderSkill: { name: '失势', basePower: 0, formula: '{+1}' },
        rng: sequenceChance([true, false, true]),
    });

    assert.deepEqual(result.spDelta, { attacker: 5, defender: -3 });
    assert.equal(result.attacker.sanity, 45);
    assert.deepEqual(result.attacker.resource, { type: 'SP', value: 45, raw: 'SP:45' });
    assert.equal(result.defender.sanity, -45);
    assert.deepEqual(result.defender.resource, { type: 'SP', value: -45, raw: 'SP:-45' });
});

test('a losing unbreakable coin counters after the winner S phase', () => {
    const attacker = lcCombatant('A', { hp: 30, maxHp: 30 });
    const defender = lcCombatant('B', { hp: 30, maxHp: 30 });
    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '胜方攻击', basePower: 10, formula: '{+0}' },
        defender,
        defenderSkill: { name: '败方不破币', basePower: 3, formula: '{+1★}' },
        rng: sequenceChance([true, true, true, true]),
    });

    assert.equal(result.flags.attackerWins, true);
    assert.equal(result.flags.unbreakableCounterBy, 'B');
    assert.equal(result.damage.toDefender, 10);
    assert.equal(result.damage.toAttacker, 4);
    assert.equal(result.defender.hp, 20);
    assert.equal(result.attacker.hp, 26);

    const winnerSettlement = result.report.events.findIndex(
        event => event.kind === 'settlement' && event.actor === 'A',
    );
    const counterMarker = result.report.events.findIndex(
        event => event.kind === 'state' && event.tags.includes('不可破坏硬币反击'),
    );
    const counterSettlement = result.report.events.findIndex(
        (event, index) => index > counterMarker && event.kind === 'settlement' && event.actor === 'B',
    );
    assert.ok(winnerSettlement >= 0);
    assert.ok(counterMarker > winnerSettlement);
    assert.ok(counterSettlement > counterMarker);
});

test('a losing unbreakable coin cannot counter after its owner is killed by winner S', () => {
    const result = resolveLcAction({
        round: 1,
        attacker: lcCombatant('A', { hp: 30, maxHp: 30 }),
        attackerSkill: { name: '致命攻击', basePower: 20, formula: '{+0}' },
        defender: lcCombatant('B', { hp: 10, maxHp: 10 }),
        defenderSkill: { name: '来不及反击', basePower: 3, formula: '{+1★}' },
        rng: sequenceChance([true, true, true]),
    });

    assert.equal(result.defender.hp, 0);
    assert.equal(result.damage.toAttacker, 0);
    assert.equal(result.attacker.hp, 30);
    assert.equal(result.flags.unbreakableCounterBy, null);
    assert.equal(result.report.events.some(event => event.tags?.includes('不可破坏硬币反击')), false);
});

test('large LC and LoR hits no longer write the deferred break status', () => {
    const lcResult = resolveLcAction({
        round: 1,
        attacker: lcCombatant('LC-A'),
        attackerSkill: { name: '重击', basePower: 40, formula: '{+0}' },
        defender: lcCombatant('LC-B', { statuses: ['既有状态'] }),
        rng: sequenceChance([true]),
    });
    assert.equal(lcResult.damage.toDefender, 40);
    assert.deepEqual(lcResult.defender.statuses, ['既有状态']);
    assert.equal(lcResult.defender.statuses.includes('破防'), false);

    const lorResult = resolveLorAction({
        round: 1,
        attacker: lorCombatant('LoR-A'),
        attackerSkill: { name: '重击', formula: '[40-40]' },
        defender: lorCombatant('LoR-B', { statuses: ['既有状态'] }),
        rng: { int: (_min, max) => max },
    });
    assert.equal(lorResult.damage.toDefender, 40);
    assert.equal(lorResult.flags.unopposed, true);
    assert.deepEqual(lorResult.defender.statuses, ['既有状态']);
    assert.equal(lorResult.defender.statuses.includes('破防'), false);
});

test('LoR rolling every die at maximum no longer grants the retired 1.5 critical', () => {
    const result = resolveLorAction({
        round: 1,
        attacker: lorCombatant('A'),
        attackerSkill: { name: '双最大值', formula: '[10-10][10-10]' },
        defender: lorCombatant('B'),
        rng: { int: (_min, max) => max },
    });

    assert.equal(result.damage.toDefender, 20);
    assert.equal(result.flags.attackerCritical, false);
    assert.equal(result.report.events.some(event => event.tags?.includes('暴击')), false);
});
