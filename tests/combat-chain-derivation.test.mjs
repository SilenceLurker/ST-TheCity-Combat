import assert from 'node:assert/strict';
import test from 'node:test';

import { SeededRandom } from '../engine/random.js';
import { autoAssignNonPlayerSlots, deriveSimpleCombatChains } from '../ui/combat-chain-derivation.js';

function slot(slotId, speed, tieBreak, targetSlotId) {
    return { slotId, speed, tieBreak, targetSlotId };
}

test('a reciprocal pair derives one clash chain anchored on lower initiative', () => {
    assert.deepEqual(
        deriveSimpleCombatChains([
            slot('fast', 8, 0, 'slow'),
            slot('slow', 3, 1, 'fast'),
        ]),
        [{
            chainId: 'auto:slow',
            anchorSlotId: 'slow',
            orderedSlotIds: ['fast'],
            clashSlotId: 'fast',
        }],
    );
});

test('tieBreak produces a deterministic reciprocal clash', () => {
    assert.deepEqual(
        deriveSimpleCombatChains([
            slot('first', 5, 0, 'second'),
            slot('second', 5, 1, 'first'),
        ]),
        [{
            chainId: 'auto:first',
            anchorSlotId: 'first',
            orderedSlotIds: ['second'],
            clashSlotId: 'second',
        }],
    );
});

test('a target chain derives only when the anchor selects a unique clash member', () => {
    assert.deepEqual(
        deriveSimpleCombatChains([
            slot('fast', 8, 0, 'anchor'),
            slot('heavy', 6, 1, 'anchor'),
            slot('anchor', 2, 2, 'fast'),
        ]),
        [{
            chainId: 'auto:anchor',
            anchorSlotId: 'anchor',
            orderedSlotIds: ['fast', 'heavy'],
            clashSlotId: 'fast',
        }],
    );
});

test('fastest redirect wins, equal and slower dice remain one-sided, reciprocal pairs take priority', () => {
    const slow = [slot('a', 8, 0, 'anchor'), slot('b', 7, 1, 'anchor'), slot('anchor', 8, 2, null)];
    assert.deepEqual(deriveSimpleCombatChains(slow), []);
    const rows = [{ ...slot('inf', 1, 0, 'anchor'), infinite: true }, slot('fast', 99, 1, 'anchor'),
        slot('anchor', 8, 2, 'other'), slot('other', 9, 3, null),
        slot('x', 7, 4, 'y'), slot('y', 6, 5, 'x')];
    const chains = deriveSimpleCombatChains(rows);
    assert.deepEqual(chains.map(c => c.clashSlotId), ['x', 'inf']);
    assert.deepEqual(chains[1].orderedSlotIds, ['inf', 'fast']);
    rows[2].targetSlotId = 'fast';
    assert.equal(deriveSimpleCombatChains(rows)[0].clashSlotId, 'fast');
});

test('solo player stays manual while opponents reserve affordable distinct copies without advancing RNG', () => {
    const rng = new SeededRandom('selection');
    const actors = ['p','a','b'].map(id => ({ id, faction: id === 'p' ? 'ally' : 'enemy', hp: 10,
        isPlayer: id === 'p', resource: 2, handPages: [{ id: '1', cost: 1 }, { id: '2', cost: 1 }, { id: '3', cost: 3 }] }));
    const slots = actors.flatMap(a => [0,1,2].map(i => ({ actorId: a.id, slotId: a.id + i, speed: i + 1 })));
    const result = autoAssignNonPlayerSlots(slots, actors, rng);
    assert.deepEqual(result, autoAssignNonPlayerSlots(slots, actors, rng));
    assert.equal(rng.drawCount, 0);
    assert.deepEqual(result.slice(0, 3), slots.slice(0, 3));
    for (const id of ['a','b']) {
        const chosen = result.filter(s => s.actorId === id && !s.skip);
        assert.deepEqual(chosen.map(s => s.skillId).sort(), ['1','2']);
        assert.ok(chosen.every(s => s.targetSlotId.startsWith('p')));
    }
});
