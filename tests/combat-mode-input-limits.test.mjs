import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCombatant } from '../engine/combatant.js';
import { parseLcSkill, resolveLcAction } from '../engine/modes/lc.js';
import { parseLorDice, resolveLorAction } from '../engine/modes/lor.js';
import { SeededRandom } from '../engine/random.js';
import { COMBAT_NUMERIC_OUT_OF_RANGE } from '../engine/numeric-safety.js';
import {
    COMBAT_SEED_LIMITS,
    CombatSeedLimitError,
} from '../engine/seed-parser.js';

function assertLimitError(action, code, limit) {
    assert.throws(action, error => {
        assert.equal(error instanceof CombatSeedLimitError, true);
        assert.equal(error.code, code);
        assert.equal(error.limit, limit);
        assert.equal(error.actual > limit, true);
        return true;
    });
}

function assertRangeError(action, code) {
    assert.throws(action, error => {
        assert.equal(error instanceof RangeError, true);
        assert.equal(error.code, code);
        return true;
    });
}
function exactLengthLcFormula(length) {
    return `{+1${' '.repeat(length - 4)}}`;
}

function exactLengthLorFormula(length) {
    return `[1${' '.repeat(length - 5)}-1]`;
}

function combatants(mode) {
    return {
        attacker: createCombatant({
            name: 'A',
            mode,
            hp: 100,
            maxHp: 100,
            attackLevel: 10,
            defenseLevel: 10,
        }),
        defender: createCombatant({
            name: 'B',
            mode,
            hp: 100,
            maxHp: 100,
            attackLevel: 10,
            defenseLevel: 10,
        }),
    };
}

test('direct LC parser accepts exact limits and rejects formula or coin overflow', () => {
    const exactFormula = exactLengthLcFormula(COMBAT_SEED_LIMITS.skillFormulaChars);
    assert.equal(parseLcSkill({ name: 'Boundary', formula: exactFormula }).coins.length, 1);

    assertLimitError(
        () => parseLcSkill({
            name: 'Formula overflow',
            formula: exactLengthLcFormula(COMBAT_SEED_LIMITS.skillFormulaChars + 1),
        }),
        'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        COMBAT_SEED_LIMITS.skillFormulaChars,
    );

    const exactCoins = '{+1}'.repeat(COMBAT_SEED_LIMITS.lcCoinsPerSkill);
    assert.equal(parseLcSkill({ name: 'Coin boundary', formula: exactCoins }).coins.length, 64);

    assertLimitError(
        () => parseLcSkill({
            name: 'Coin overflow',
            formula: exactCoins + '{+1}',
        }),
        'COMBAT_SEED_TOO_MANY_LC_COINS',
        COMBAT_SEED_LIMITS.lcCoinsPerSkill,
    );
});

test('direct LoR parser accepts exact limits and rejects formula or die overflow', () => {
    const exactFormula = exactLengthLorFormula(COMBAT_SEED_LIMITS.skillFormulaChars);
    assert.equal(parseLorDice(exactFormula).length, 1);

    assertLimitError(
        () => parseLorDice(exactLengthLorFormula(COMBAT_SEED_LIMITS.skillFormulaChars + 1)),
        'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        COMBAT_SEED_LIMITS.skillFormulaChars,
    );

    const exactDice = '[1-1]'.repeat(COMBAT_SEED_LIMITS.lorDicePerSkill);
    assert.equal(parseLorDice(exactDice).length, 64);

    assertLimitError(
        () => parseLorDice(exactDice + '[1-1]'),
        'COMBAT_SEED_TOO_MANY_LOR_DICE',
        COMBAT_SEED_LIMITS.lorDicePerSkill,
    );
});

test('LC resolver rejects direct-input overflows before consuming RNG', () => {
    const { attacker, defender } = combatants('LC');
    const cases = [
        {
            formula: exactLengthLcFormula(COMBAT_SEED_LIMITS.skillFormulaChars + 1),
            code: 'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        },
        {
            formula: '{+1}'.repeat(COMBAT_SEED_LIMITS.lcCoinsPerSkill + 1),
            code: 'COMBAT_SEED_TOO_MANY_LC_COINS',
        },
    ];

    for (const entry of cases) {
        const rng = new SeededRandom(`lc-${entry.code}`);
        assertLimitError(
            () => resolveLcAction({
                round: 1,
                attacker,
                attackerSkill: { name: 'Overflow', formula: entry.formula, basePower: 1 },
                defender,
                rng,
            }),
            entry.code,
            entry.code === 'COMBAT_SEED_SKILL_FORMULA_TOO_LONG'
                ? COMBAT_SEED_LIMITS.skillFormulaChars
                : COMBAT_SEED_LIMITS.lcCoinsPerSkill,
        );
        assert.equal(rng.drawCount, 0);
    }
});

test('LoR resolver rejects direct-input overflows before consuming RNG', () => {
    const { attacker, defender } = combatants('LoR');
    const cases = [
        {
            formula: exactLengthLorFormula(COMBAT_SEED_LIMITS.skillFormulaChars + 1),
            code: 'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        },
        {
            formula: '[1-1]'.repeat(COMBAT_SEED_LIMITS.lorDicePerSkill + 1),
            code: 'COMBAT_SEED_TOO_MANY_LOR_DICE',
        },
    ];

    for (const entry of cases) {
        const rng = new SeededRandom(`lor-${entry.code}`);
        assertLimitError(
            () => resolveLorAction({
                round: 1,
                attacker,
                attackerSkill: { name: 'Overflow', formula: entry.formula },
                defender,
                rng,
            }),
            entry.code,
            entry.code === 'COMBAT_SEED_SKILL_FORMULA_TOO_LONG'
                ? COMBAT_SEED_LIMITS.skillFormulaChars
                : COMBAT_SEED_LIMITS.lorDicePerSkill,
        );
        assert.equal(rng.drawCount, 0);
    }
});

test('LC rejects unsafe coin magnitudes before consuming RNG', () => {
    const { attacker, defender } = combatants('LC');
    const huge = '9'.repeat(400);
    const formulas = [`{x${huge}}`, `{-${huge}}`, `{+${huge}}`];

    for (const [index, formula] of formulas.entries()) {
        const rng = new SeededRandom(`lc-unsafe-coin-${index}`);
        const before = rng.snapshot();
        assertRangeError(
            () => resolveLcAction({
                round: 1,
                attacker,
                attackerSkill: { name: 'Unsafe coin', formula, basePower: 1 },
                defender,
                rng,
            }),
            'COMBAT_LC_COIN_VALUE_OUT_OF_RANGE',
        );
        assert.deepEqual(rng.snapshot(), before);
        assert.equal(rng.drawCount, 0);
    }
});

test('LoR rejects unsafe or invalid die ranges before consuming RNG', () => {
    const { attacker, defender } = combatants('LoR');
    const huge = '9'.repeat(400);
    const cases = [
        { formula: `[${huge}-1]`, code: 'COMBAT_LOR_DIE_VALUE_OUT_OF_RANGE' },
        { formula: `[1-${huge}]`, code: 'COMBAT_LOR_DIE_VALUE_OUT_OF_RANGE' },
        { formula: '[-1-2]', code: 'COMBAT_LOR_DIE_VALUE_OUT_OF_RANGE' },
        { formula: '[1.5-2]', code: 'COMBAT_LOR_DIE_VALUE_OUT_OF_RANGE' },
        { formula: '[2-1]', code: 'COMBAT_LOR_DIE_RANGE_INVALID' },
    ];

    for (const [index, entry] of cases.entries()) {
        const rng = new SeededRandom(`lor-unsafe-die-${index}`);
        const before = rng.snapshot();
        assertRangeError(
            () => resolveLorAction({
                round: 1,
                attacker,
                attackerSkill: { name: 'Unsafe die', formula: entry.formula },
                defender,
                rng,
            }),
            entry.code,
        );
        assert.deepEqual(rng.snapshot(), before);
        assert.equal(rng.drawCount, 0);
    }
});

test('mode resolvers reject non-finite combat inputs before consuming RNG', () => {
    const lc = combatants('LC');
    const lcRng = new SeededRandom('lc-non-finite-input');
    assert.throws(
        () => resolveLcAction({
            round: 1,
            attacker: { ...lc.attacker, attackLevel: Number.NaN },
            attackerSkill: { name: 'Invalid', formula: '{+1}', basePower: 1 },
            defender: lc.defender,
            rng: lcRng,
        }),
        error => error.code === COMBAT_NUMERIC_OUT_OF_RANGE,
    );
    assert.equal(lcRng.drawCount, 0);

    const lor = combatants('LoR');
    const lorRng = new SeededRandom('lor-non-finite-input');
    assert.throws(
        () => resolveLorAction({
            round: 1,
            attacker: { ...lor.attacker, attackPower: Number.POSITIVE_INFINITY },
            attackerSkill: { name: 'Invalid', formula: '[1-1]' },
            defender: lor.defender,
            rng: lorRng,
        }),
        error => error.code === COMBAT_NUMERIC_OUT_OF_RANGE,
    );
    assert.equal(lorRng.drawCount, 0);
});

test('LoR rejects finite-but-unsafe accumulated damage instead of returning a lethal result', () => {
    const { attacker, defender } = combatants('LoR');
    const rng = new SeededRandom('lor-safe-range-overflow');
    const cursor = rng.snapshot();

    assert.throws(
        () => resolveLorAction({
            round: 1,
            attacker: {
                ...attacker,
                attackPower: Number.MAX_SAFE_INTEGER - 1,
            },
            attackerSkill: {
                name: 'Unsafe accumulation',
                formula: '[1-1][1-1]',
            },
            defender,
            rng,
        }),
        error => error.code === COMBAT_NUMERIC_OUT_OF_RANGE
            && /accumulated defender damage/i.test(error.message),
    );
    assert.deepEqual(rng.snapshot(), cursor);
    assert.equal(rng.draws.length, 0);
});

test('LC rejects arithmetic overflow without committing its speculative RNG draws', () => {
    const { attacker, defender } = combatants('LC');
    const rng = new SeededRandom('lc-safe-range-overflow');
    const cursor = rng.snapshot();

    assert.throws(
        () => resolveLcAction({
            round: 1,
            attacker: { ...attacker, attackLevel: 13 },
            attackerSkill: {
                name: 'Unsafe advantage',
                formula: '{+0}',
                basePower: Number.MAX_SAFE_INTEGER,
            },
            defender,
            defenderSkill: {
                name: 'Weak defense',
                formula: '{+0}',
                basePower: 0,
            },
            rng,
        }),
        error => error.code === COMBAT_NUMERIC_OUT_OF_RANGE,
    );
    assert.deepEqual(rng.snapshot(), cursor);
    assert.equal(rng.draws.length, 0);
});

test('successful direct mode resolution atomically advances the supplied RNG', () => {
    const lor = combatants('LoR');
    const lorRng = new SeededRandom('lor-atomic-success');
    const lorTwin = new SeededRandom('lor-atomic-success');
    const lorInput = {
        round: 1,
        attacker: lor.attacker,
        attackerSkill: { name: 'Hit', formula: '[2-4]' },
        defender: lor.defender,
    };
    const lorResult = resolveLorAction({ ...lorInput, rng: lorRng });
    const lorTwinResult = resolveLorAction({ ...lorInput, rng: lorTwin });
    assert.equal(lorRng.drawCount, 1);
    assert.deepEqual(lorRng.snapshot(), lorTwin.snapshot());
    assert.deepEqual(lorRng.draws, lorTwin.draws);
    assert.deepEqual(lorResult.damage, lorTwinResult.damage);

    const lc = combatants('LC');
    const lcRng = new SeededRandom('lc-atomic-success');
    const lcTwin = new SeededRandom('lc-atomic-success');
    const lcInput = {
        round: 1,
        attacker: lc.attacker,
        attackerSkill: { name: 'Hit', formula: '{+2}', basePower: 1 },
        defender: lc.defender,
    };
    const lcResult = resolveLcAction({ ...lcInput, rng: lcRng });
    const lcTwinResult = resolveLcAction({ ...lcInput, rng: lcTwin });
    assert.equal(lcRng.drawCount, 1);
    assert.deepEqual(lcRng.snapshot(), lcTwin.snapshot());
    assert.deepEqual(lcRng.draws, lcTwin.draws);
    assert.deepEqual(lcResult.damage, lcTwinResult.damage);
});
