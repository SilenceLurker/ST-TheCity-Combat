import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFENSE_ACTION_TYPE,
    DEFENSE_ERROR_CODES,
    DEFENSE_KINDS,
    absorbFinalDamage,
    beginRoundShieldLedger,
    clearRoundShieldLedger,
    getRoundShield,
    inspectDefenseKind,
    resolveDefenseAction,
} from '../engine/defense.js';

test('guard aliases normalize to the stable defense/guard identifiers', () => {
    assert.deepEqual(inspectDefenseKind('防御'), {
        actionType: DEFENSE_ACTION_TYPE,
        defenseKind: DEFENSE_KINDS.GUARD,
        supported: true,
        error: null,
    });
    assert.equal(inspectDefenseKind('BLOCK').defenseKind, DEFENSE_KINDS.GUARD);
});

test('counter and evade are recognized but return explicit unsupported results', () => {
    let ledger = beginRoundShieldLedger(1);
    ledger = resolveDefenseAction({
        ledger,
        combatantId: 'defender',
        defenseKind: 'guard',
        generatedShield: 9,
    }).ledger;

    for (const [source, kind] of [['反击', DEFENSE_KINDS.COUNTER], ['evade', DEFENSE_KINDS.EVADE]]) {
        const result = resolveDefenseAction({
            ledger,
            combatantId: 'defender',
            defenseKind: source,
            generatedShield: Number.POSITIVE_INFINITY,
        });
        assert.equal(result.ok, false);
        assert.equal(result.supported, false);
        assert.equal(result.defenseKind, kind);
        assert.deepEqual(result.error, {
            code: DEFENSE_ERROR_CODES.UNSUPPORTED_KIND,
            defenseKind: kind,
        });
        assert.equal(getRoundShield(result.ledger, 'defender'), 9);
        assert.deepEqual(result.effects, {
            entersClash: false,
            spDelta: 0,
            reflectionDamage: 0,
        });
    }
});

test('guard shield stacks immutably in one shared round ledger', () => {
    const empty = beginRoundShieldLedger(3);
    const first = resolveDefenseAction({
        ledger: empty,
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: 7.5,
    });
    const second = resolveDefenseAction({
        ledger: first.ledger,
        combatantId: 'A',
        actionType: 'DEFENSE',
        defenseKind: '格挡',
        generatedShield: 2.5,
    });
    const other = resolveDefenseAction({
        ledger: second.ledger,
        combatantId: 'B',
        defenseKind: 'defense',
        generatedShield: 4,
    });

    assert.equal(getRoundShield(empty, 'A'), 0);
    assert.equal(getRoundShield(first.ledger, 'A'), 7.5);
    assert.equal(getRoundShield(second.ledger, 'A'), 10);
    assert.equal(getRoundShield(other.ledger, 'A'), 10);
    assert.equal(getRoundShield(other.ledger, 'B'), 4);
    assert.deepEqual(second.effects, {
        entersClash: false,
        spDelta: 0,
        reflectionDamage: 0,
    });
});

test('already-final multi-hit damage consumes shield before HP without rescaling', () => {
    const guarded = resolveDefenseAction({
        ledger: beginRoundShieldLedger(1),
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: 10,
    });
    const result = absorbFinalDamage({
        ledger: guarded.ledger,
        combatantId: 'A',
        hp: 20,
        hits: [6, 7],
    });

    assert.deepEqual(result.hp, { before: 20, lost: 3, after: 17 });
    assert.deepEqual(result.shield, { before: 10, absorbed: 10, after: 0 });
    assert.deepEqual(result.damage.hits, [
        {
            index: 1,
            finalDamage: 6,
            shieldBefore: 10,
            toShield: 6,
            shieldAfter: 4,
            toHp: 0,
            hpAfter: 20,
            overkill: 0,
        },
        {
            index: 2,
            finalDamage: 7,
            shieldBefore: 4,
            toShield: 4,
            shieldAfter: 0,
            toHp: 3,
            hpAfter: 17,
            overkill: 0,
        },
    ]);
    assert.equal(getRoundShield(result.ledger, 'A'), 0);
});

test('shield can reduce actual HP loss to zero and remains for later round actions', () => {
    const guarded = resolveDefenseAction({
        ledger: beginRoundShieldLedger(2),
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: 12,
    });
    const first = absorbFinalDamage({ ledger: guarded.ledger, combatantId: 'A', hp: 20, hits: 5 });
    const second = absorbFinalDamage({ ledger: first.ledger, combatantId: 'A', hp: first.hp.after, hits: 4 });

    assert.equal(first.hp.lost, 0);
    assert.equal(second.hp.lost, 0);
    assert.equal(getRoundShield(second.ledger, 'A'), 3);
});

test('round clear removes every shield without mutating the prior ledger', () => {
    const guarded = resolveDefenseAction({
        ledger: beginRoundShieldLedger(4),
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: 5,
    }).ledger;
    const next = clearRoundShieldLedger(guarded, 5);

    assert.equal(guarded.round, 4);
    assert.equal(getRoundShield(guarded, 'A'), 5);
    assert.equal(next.round, 5);
    assert.equal(getRoundShield(next, 'A'), 0);
});

test('damage resolution clamps HP at zero and reports overkill separately', () => {
    const result = absorbFinalDamage({
        ledger: beginRoundShieldLedger(1),
        combatantId: 'A',
        hp: 3,
        hits: [5, 2],
    });

    assert.deepEqual(result.hp, { before: 3, lost: 3, after: 0 });
    assert.equal(result.damage.toHp, 3);
    assert.equal(result.damage.overkill, 4);
});

test('defense outputs are JSON serializable snapshots', () => {
    const resolved = resolveDefenseAction({
        ledger: beginRoundShieldLedger(1),
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: 3,
    });
    const absorbed = absorbFinalDamage({
        ledger: resolved.ledger,
        combatantId: 'A',
        hp: 10,
        hits: [1, 1],
    });

    assert.deepEqual(JSON.parse(JSON.stringify(absorbed)), absorbed);
});

test('invalid numeric values, unknown kinds, and malformed ledgers fail closed', () => {
    const ledger = beginRoundShieldLedger(1);
    assert.throws(() => beginRoundShieldLedger(0), /positive integer/);
    assert.throws(() => inspectDefenseKind('parry'), /Unknown defense kind/);
    assert.throws(() => resolveDefenseAction({
        ledger,
        combatantId: 'A',
        defenseKind: 'guard',
        generatedShield: Number.NaN,
    }), /finite number/);
    assert.throws(() => absorbFinalDamage({
        ledger,
        combatantId: 'A',
        hp: 10,
        hits: [1, Number.POSITIVE_INFINITY],
    }), /finite number/);
    assert.throws(() => getRoundShield({ ...ledger, entries: [
        { combatantId: 'A', shield: 1 },
        { combatantId: 'A', shield: 2 },
    ] }, 'A'), /Duplicate/);
});
