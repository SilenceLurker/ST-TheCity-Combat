import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COMBAT_RUNTIME_FORMAT,
    COMBAT_RUNTIME_SCHEMA_VERSION,
    assertUniqueCombatActorIds,
    assertCombatRuntimeState,
    combatRuntimeFromRecordValues,
    combatRuntimeToRecordValues,
    createCombatRuntimeState,
    createInitialCombatRuntime,
    normalizeCombatParseOptions,
    restoreCombatRandom,
} from '../engine/runtime-state.js';

test('combat runtime persists seed text and a compact deterministic cursor', () => {
    const runtime = createInitialCombatRuntime({
        encounterId: 'combat:alpha',
        seedText: '【战斗档案·甲】\nHP: 10',
        seed: 'alpha',
    });

    assert.equal(runtime.format, COMBAT_RUNTIME_FORMAT);
    assert.equal(runtime.schemaVersion, COMBAT_RUNTIME_SCHEMA_VERSION);
    assert.equal(runtime.rngCursor.drawCount, 0);
    assert.equal(Object.hasOwn(runtime.rngCursor, 'draws'), false);

    const restored = combatRuntimeFromRecordValues(combatRuntimeToRecordValues(runtime));
    assert.deepEqual(restored, runtime);
});

test('combat runtime persists identity-affecting parser options in a backward-compatible record envelope', () => {
    const parseOptions = normalizeCombatParseOptions({
        instance: 7,
        defaultHp: 25,
        defaultMode: 'LoR',
        defaultFaction: 'guest',
        seed: 'lifecycle-only',
    });
    const runtime = createInitialCombatRuntime({
        encounterId: 'combat:options',
        seedText: '【战斗档案·Alice】\nHP: 10',
        seed: 'options',
        parseOptions,
    });
    const values = combatRuntimeToRecordValues(runtime);
    const envelope = JSON.parse(values.rngCursor);

    assert.equal(envelope.format, 'amily2.combat-runtime-record');
    assert.deepEqual(envelope.parseOptions, {
        instance: 7,
        defaultHp: 25,
        defaultMode: 'LoR',
        defaultFaction: 'guest',
    });
    assert.deepEqual(combatRuntimeFromRecordValues(values), runtime);

    const legacyValues = {
        ...values,
        rngCursor: JSON.stringify(runtime.rngCursor),
    };
    assert.deepEqual(
        combatRuntimeFromRecordValues(legacyValues).parseOptions,
        {},
        'records created before the envelope remain readable with original defaults',
    );
});

test('combat actor identities reject duplicates before lifecycle persistence', () => {
    assert.throws(
        () => assertUniqueCombatActorIds([
            { id: 'Alice:1' },
            { id: 'Alice:1' },
        ]),
        error => error?.code === 'COMBAT_DUPLICATE_ACTOR_ID',
    );
    assert.deepEqual(
        assertUniqueCombatActorIds([{ id: 'Alice:1' }, { id: 'Alice:2' }]),
        [{ id: 'Alice:1' }, { id: 'Alice:2' }],
    );
});

test('combat parse options cannot create an unreadable runtime record envelope', () => {
    assert.throws(
        () => normalizeCombatParseOptions({
            defaultFaction: 'x'.repeat(257),
        }),
        error => error?.code === 'COMBAT_PARSE_OPTION_TEXT_INVALID',
    );

    const runtime = createInitialCombatRuntime({
        encounterId: 'combat:bounded-options',
        seedText: '【战斗档案·Alice】\nHP: 10',
        seed: 'bounded-options',
        parseOptions: {
            defaultMode: 'm'.repeat(256),
            defaultFaction: 'f'.repeat(256),
        },
    });
    assert.ok(combatRuntimeToRecordValues(runtime).rngCursor.length < 16384);
});

test('combat runtime resumes the exact next random draw', () => {
    const initial = createInitialCombatRuntime({
        encounterId: 'combat:resume',
        seedText: '【战斗档案·甲】\nHP: 10',
        seed: 'resume',
    });
    const first = restoreCombatRandom(initial);
    first.next('one');
    const advanced = createCombatRuntimeState({
        ...initial,
        rngCursor: first.snapshot(),
    });

    const resumedValue = restoreCombatRandom(advanced).next('two');
    const replay = restoreCombatRandom(initial);
    replay.next('one');
    assert.equal(resumedValue, replay.next('two'));
});

test('combat runtime rejects encounter, seed and cursor tampering', () => {
    const runtime = createInitialCombatRuntime({
        encounterId: 'combat:locked',
        seedText: '【战斗档案·甲】\nHP: 10',
        seed: 'locked',
    });

    assert.throws(
        () => assertCombatRuntimeState(runtime, { encounterId: 'combat:other' }),
        error => error?.code === 'COMBAT_RUNTIME_ENCOUNTER_MISMATCH',
    );
    assert.throws(
        () => assertCombatRuntimeState(runtime, { seed: 'other' }),
        error => error?.code === 'COMBAT_RUNTIME_SEED_MISMATCH',
    );
    assert.throws(
        () => combatRuntimeFromRecordValues({
            ...combatRuntimeToRecordValues(runtime),
            rngCursor: '{"algorithm":"mulberry32-v1"}',
        }),
        error => error?.code === 'COMBAT_RUNTIME_RNG_CURSOR_INVALID',
    );
});
