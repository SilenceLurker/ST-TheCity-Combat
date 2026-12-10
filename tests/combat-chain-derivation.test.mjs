import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveSimpleCombatChains } from '../ui/combat-chain-derivation.js';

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

test('ambiguous fan-in is rejected instead of silently becoming one-sided attacks', () => {
    assert.throws(
        () => deriveSimpleCombatChains([
            slot('a', 8, 0, 'anchor'),
            slot('b', 7, 1, 'anchor'),
            slot('anchor', 2, 2, null),
        ]),
        /高级目标链 JSON/u,
    );
});

test('non-reciprocal single targets stay standalone', () => {
    assert.deepEqual(
        deriveSimpleCombatChains([
            slot('attacker', 8, 0, 'target'),
            slot('target', 2, 1, null),
        ]),
        [],
    );
});
