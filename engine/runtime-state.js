import { SeededRandom } from './random.js';
import { COMBAT_SEED_LIMITS } from './seed-parser.js';

export const COMBAT_RUNTIME_FORMAT = 'amily2.combat-runtime';
export const COMBAT_RUNTIME_SCHEMA_VERSION = 1;

const MAX_ENCOUNTER_ID_CHARS = 256;
const MAX_CURSOR_JSON_CHARS = 16384;
const COMBAT_RUNTIME_RECORD_FORMAT = 'amily2.combat-runtime-record';
const COMBAT_RUNTIME_RECORD_SCHEMA_VERSION = 1;
const MAX_INSTANCE = 1_000_000;
const MAX_PARSE_OPTION_TEXT_CHARS = 256;

export class CombatRuntimeStateError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'CombatRuntimeStateError';
        this.code = code;
    }
}

export function createInitialCombatRuntime({ encounterId, seedText, seed, parseOptions = {} }) {
    return createCombatRuntimeState({
        encounterId,
        seedText,
        rngCursor: new SeededRandom(requiredText(seed, 'seed', 4096)).snapshot(),
        parseOptions,
    });
}

export function createCombatRuntimeState({
    encounterId,
    seedText,
    rngCursor,
    parseOptions = {},
}) {
    const normalizedEncounterId = requiredText(
        encounterId,
        'encounterId',
        MAX_ENCOUNTER_ID_CHARS,
    );
    if (typeof seedText !== 'string') {
        throw runtimeError(
            'COMBAT_RUNTIME_SEED_TEXT_INVALID',
            'Combat runtime seedText must be a string.',
        );
    }
    if (seedText.length > COMBAT_SEED_LIMITS.totalInputChars) {
        throw runtimeError(
            'COMBAT_RUNTIME_SEED_TEXT_TOO_LONG',
            `Combat runtime seedText cannot exceed ${COMBAT_SEED_LIMITS.totalInputChars} characters.`,
        );
    }

    let cursor;
    try {
        cursor = SeededRandom.restore(rngCursor).snapshot();
    } catch (error) {
        throw runtimeError(
            'COMBAT_RUNTIME_RNG_CURSOR_INVALID',
            `Combat runtime random cursor is invalid: ${error?.message ?? error}`,
        );
    }

    return Object.freeze({
        format: COMBAT_RUNTIME_FORMAT,
        schemaVersion: COMBAT_RUNTIME_SCHEMA_VERSION,
        encounterId: normalizedEncounterId,
        seedText,
        rngCursor: cursor,
        parseOptions: normalizeCombatParseOptions(parseOptions),
    });
}

export function combatRuntimeToRecordValues(runtime) {
    const normalized = assertCombatRuntimeState(runtime);
    const serializedRuntimeRecord = JSON.stringify({
        format: COMBAT_RUNTIME_RECORD_FORMAT,
        schemaVersion: COMBAT_RUNTIME_RECORD_SCHEMA_VERSION,
        rngCursor: normalized.rngCursor,
        parseOptions: normalized.parseOptions,
    });
    if (serializedRuntimeRecord.length > MAX_CURSOR_JSON_CHARS) {
        throw runtimeError(
            'COMBAT_RUNTIME_RECORD_TOO_LONG',
            `Combat runtime record cannot exceed ${MAX_CURSOR_JSON_CHARS} characters.`,
        );
    }
    return {
        encounterId: normalized.encounterId,
        seedText: normalized.seedText,
        // Keep using the existing required string column so active encounters
        // created by the previous table schema remain readable. The envelope
        // is versioned independently from the verified RNG cursor.
        rngCursor: serializedRuntimeRecord,
    };
}

export function combatRuntimeFromRecordValues(values) {
    if (!isPlainObject(values)) {
        throw runtimeError(
            'COMBAT_RUNTIME_RECORD_INVALID',
            'Combat runtime record must be a JSON object.',
        );
    }
    const source = String(values.rngCursor ?? '');
    if (!source || source.length > MAX_CURSOR_JSON_CHARS) {
        throw runtimeError(
            'COMBAT_RUNTIME_RNG_CURSOR_INVALID',
            `Combat runtime rngCursor must contain at most ${MAX_CURSOR_JSON_CHARS} characters.`,
        );
    }

    let parsed;
    try {
        parsed = JSON.parse(source);
    } catch (error) {
        throw runtimeError(
            'COMBAT_RUNTIME_RNG_CURSOR_INVALID',
            `Combat runtime rngCursor contains malformed JSON: ${error.message}`,
        );
    }
    const isEnvelope = parsed?.format === COMBAT_RUNTIME_RECORD_FORMAT;
    if (isEnvelope && parsed.schemaVersion !== COMBAT_RUNTIME_RECORD_SCHEMA_VERSION) {
        throw runtimeError(
            'COMBAT_RUNTIME_RECORD_VERSION_UNSUPPORTED',
            `Unsupported combat runtime record schema ${String(parsed.schemaVersion)}.`,
        );
    }
    return createCombatRuntimeState({
        encounterId: values.encounterId,
        seedText: values.seedText,
        rngCursor: isEnvelope ? parsed.rngCursor : parsed,
        parseOptions: isEnvelope ? parsed.parseOptions : {},
    });
}

export function assertCombatRuntimeState(runtime, expected = {}) {
    if (!isPlainObject(runtime)
        || runtime.format !== COMBAT_RUNTIME_FORMAT
        || runtime.schemaVersion !== COMBAT_RUNTIME_SCHEMA_VERSION) {
        throw runtimeError(
            'COMBAT_RUNTIME_STATE_INVALID',
            'Combat runtime state has an unsupported format or schema version.',
        );
    }
    const normalized = createCombatRuntimeState(runtime);
    if (expected.encounterId !== undefined
        && normalized.encounterId !== String(expected.encounterId)) {
        throw runtimeError(
            'COMBAT_RUNTIME_ENCOUNTER_MISMATCH',
            'Combat runtime belongs to a different encounter.',
        );
    }
    if (expected.seed !== undefined
        && normalized.rngCursor.seed !== String(expected.seed)) {
        throw runtimeError(
            'COMBAT_RUNTIME_SEED_MISMATCH',
            'Combat runtime random cursor belongs to a different seed.',
        );
    }
    return normalized;
}

export function restoreCombatRandom(runtime, expected = {}) {
    const normalized = assertCombatRuntimeState(runtime, expected);
    return SeededRandom.restore(normalized.rngCursor);
}

/**
 * Persist only parser options that affect the reconstructed combatants.
 * Lifecycle-only options such as seed/encounterId/rulesProfile deliberately
 * stay outside this object.
 */
export function normalizeCombatParseOptions(options = {}) {
    if (!isPlainObject(options)) {
        throw runtimeError(
            'COMBAT_PARSE_OPTIONS_INVALID',
            'Combat parse options must be a JSON object.',
        );
    }

    const normalized = {};
    if (Object.hasOwn(options, 'instance')) {
        const instance = Number(options.instance);
        if (!Number.isSafeInteger(instance) || instance < 1 || instance > MAX_INSTANCE) {
            throw runtimeError(
                'COMBAT_PARSE_INSTANCE_INVALID',
                `Combat parse option instance must be a safe integer from 1 to ${MAX_INSTANCE}.`,
            );
        }
        normalized.instance = instance;
    }
    if (Object.hasOwn(options, 'defaultHp')) {
        const defaultHp = Number(options.defaultHp);
        if (!Number.isSafeInteger(defaultHp)) {
            throw runtimeError(
                'COMBAT_PARSE_DEFAULT_HP_INVALID',
                'Combat parse option defaultHp must be a safe integer.',
            );
        }
        normalized.defaultHp = defaultHp;
    }
    if (Object.hasOwn(options, 'defaultMode')) {
        normalized.defaultMode = boundedOptionalText(
            options.defaultMode,
            'defaultMode',
            MAX_PARSE_OPTION_TEXT_CHARS,
        );
    }
    if (Object.hasOwn(options, 'defaultFaction')) {
        normalized.defaultFaction = boundedOptionalText(
            options.defaultFaction,
            'defaultFaction',
            MAX_PARSE_OPTION_TEXT_CHARS,
        );
    }
    return Object.freeze(normalized);
}

export function assertUniqueCombatActorIds(combatants) {
    if (!Array.isArray(combatants)) {
        throw runtimeError(
            'COMBAT_COMBATANTS_INVALID',
            'Combatants must be an array.',
        );
    }
    const actorIds = new Set();
    for (const [index, combatant] of combatants.entries()) {
        const actorId = String(combatant?.id ?? '').trim();
        if (!actorId) {
            throw runtimeError(
                'COMBAT_ACTOR_ID_INVALID',
                `Combatant ${index + 1} has no actor id.`,
            );
        }
        if (actorIds.has(actorId)) {
            throw runtimeError(
                'COMBAT_DUPLICATE_ACTOR_ID',
                `Combatant actor id is duplicated: ${actorId}.`,
            );
        }
        actorIds.add(actorId);
    }
    return combatants;
}

function boundedOptionalText(value, field, maxLength) {
    if (typeof value !== 'string') {
        throw runtimeError(
            'COMBAT_PARSE_OPTION_TEXT_INVALID',
            `Combat parse option ${field} must be a string.`,
        );
    }
    const normalized = value.trim();
    if (!normalized || normalized.length > maxLength) {
        throw runtimeError(
            'COMBAT_PARSE_OPTION_TEXT_INVALID',
            `Combat parse option ${field} must contain 1 to ${maxLength} characters.`,
        );
    }
    return normalized;
}

function requiredText(value, field, maxLength) {
    if (typeof value !== 'string') {
        throw runtimeError(
            'COMBAT_RUNTIME_TEXT_INVALID',
            `Combat runtime ${field} must be a string.`,
        );
    }
    const normalized = value.trim();
    if (!normalized) {
        throw runtimeError(
            'COMBAT_RUNTIME_TEXT_INVALID',
            `Combat runtime ${field} must not be empty.`,
        );
    }
    if (normalized.length > maxLength) {
        throw runtimeError(
            'COMBAT_RUNTIME_TEXT_TOO_LONG',
            `Combat runtime ${field} cannot exceed ${maxLength} characters.`,
        );
    }
    return normalized;
}

function runtimeError(code, message) {
    return new CombatRuntimeStateError(code, message);
}

function isPlainObject(value) {
    return value !== null
        && typeof value === 'object'
        && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype
            || Object.getPrototypeOf(value) === null);
}
