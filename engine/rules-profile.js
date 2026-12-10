export const COMBAT_RULE_PROFILE_FORMAT = 'amily2.combat-rule-profile';
export const COMBAT_RULE_PROFILE_SCHEMA_VERSION = 2;
export const COMBAT_RULESET_ID = 'amily2-core';
export const COMBAT_RULESET_VERSION = 1;
export const COMBAT_ENGINE_API_VERSION = 1;

export const COMBAT_RULE_SNAPSHOT_FORMAT = 'amily2.combat-rule-snapshot';
export const COMBAT_RULE_SNAPSHOT_VERSION = 1;
const DEFAULT_PROFILE_SOURCE = {
    format: COMBAT_RULE_PROFILE_FORMAT,
    schemaVersion: COMBAT_RULE_PROFILE_SCHEMA_VERSION,
    id: 'amily2-default-combat-rules',
    rulesetId: COMBAT_RULESET_ID,
    rulesetVersion: COMBAT_RULESET_VERSION,
    engineApiVersion: COMBAT_ENGINE_API_VERSION,
    features: {
        speedScheduler: { strategy: 'target-chain-v1' },
        spSettlement: {
            strategy: 'total-subround-step-v1',
            winner: [10, 12, 13, 14, 15],
            loser: [5, 7, 8, 9, 10],
        },
        guard: { strategy: 'shield-v1' },
        counter: { strategy: 'off' },
        evade: { strategy: 'off' },
        lorResistance: { strategy: 'off' },
        statusEngine: { strategy: 'off' },
        multiplySettlement: { strategy: 'off' },
    },
    name: 'Amily2 默认战斗规则',
    levelScaling: {
        enabled: true,
        powerBonusStep: 3,
        higherLevelCurve: {
            type: 'linear',
            stepLevels: 10,
            multiplierPerStep: 1,
            cap: 5,
        },
        lowerLevelCurve: {
            type: 'exponential',
            halfLife: 10,
        },
        minimumHitDamage: 1,
        roundingMode: 'floor',
    },
};

export const DEFAULT_COMBAT_RULE_PROFILE = deepFreeze(cloneJson(DEFAULT_PROFILE_SOURCE));

/**
 * Validate and materialize a portable JSON combat-rule profile.
 * Missing fields inherit the built-in defaults; malformed supplied fields fail closed.
 */
export function createCombatRuleProfile(input = {}) {
    if (!isPlainObject(input)) {
        throw new TypeError('Combat rule profile must be a JSON object.');
    }
    if (input.schemaVersion === 1) {
        return migrateV1CombatRuleProfile(input);
    }
    return materializeV2Profile(input);
}

/** Parse a user-imported profile without accepting unrelated or versionless JSON. */
export function parseImportedCombatRuleProfile(input) {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    if (!isPlainObject(parsed)) {
        throw new TypeError('Imported combat rule profile must be a JSON object.');
    }
    if (parsed.format !== COMBAT_RULE_PROFILE_FORMAT) {
        throw new Error(`Unsupported combat rule profile format: ${String(parsed.format)}`);
    }
    if (parsed.schemaVersion === 1) {
        return migrateV1CombatRuleProfile(parsed);
    }
    if (parsed.schemaVersion !== COMBAT_RULE_PROFILE_SCHEMA_VERSION) {
        throw new Error(`Unsupported combat rule profile schemaVersion: ${String(parsed.schemaVersion)}`);
    }
    for (const field of [
        'id', 'rulesetId', 'rulesetVersion', 'engineApiVersion', 'features',
    ]) {
        if (!(field in parsed)) {
            throw new Error(`Imported schema v2 combat rule profile is missing ${field}.`);
        }
    }
    return materializeV2Profile(parsed);
}

/** Produce an encounter-safe immutable copy, detached from the user's live JSON object. */
export function snapshotCombatRuleProfile(input) {
    return createCombatRuleProfile(input ?? DEFAULT_COMBAT_RULE_PROFILE);
}

/** Hash the normalized v2 profile with canonical JSON and FNV-1a 32-bit. */
export function hashCombatRuleProfile(input = DEFAULT_COMBAT_RULE_PROFILE) {
    const profile = createCombatRuleProfile(input);
    const hash = fnv1a32(stableJson(profile));
    return `fnv1a32:${hash.toString(16).padStart(8, '0')}`;
}

/** Create an immutable, self-verifying rules snapshot for encounter persistence. */
export function createCombatRuleSnapshot(input = DEFAULT_COMBAT_RULE_PROFILE) {
    const profile = snapshotCombatRuleProfile(input);
    return deepFreeze({
        format: COMBAT_RULE_SNAPSHOT_FORMAT,
        snapshotVersion: COMBAT_RULE_SNAPSHOT_VERSION,
        profileHash: hashCombatRuleProfile(profile),
        profile,
    });
}

/** Verify an encounter snapshot and return its detached immutable v2 profile. */
export function verifyCombatRuleSnapshot(input) {
    if (!isPlainObject(input)) {
        throw new TypeError('Combat rule snapshot must be a JSON object.');
    }
    assertKnownKeys(
        input,
        ['format', 'snapshotVersion', 'profileHash', 'profile'],
        'combat rule snapshot',
    );
    if (input.format !== COMBAT_RULE_SNAPSHOT_FORMAT) {
        throw new Error(`Unsupported combat rule snapshot format: ${String(input.format)}`);
    }
    if (input.snapshotVersion !== COMBAT_RULE_SNAPSHOT_VERSION) {
        throw new Error(
            `Unsupported combat rule snapshotVersion: ${String(input.snapshotVersion)}`,
        );
    }
    if (typeof input.profileHash !== 'string'
        || !/^fnv1a32:[0-9a-f]{8}$/.test(input.profileHash)) {
        throw new TypeError('Combat rule snapshot profileHash is malformed.');
    }
    if (!isPlainObject(input.profile)
        || input.profile.schemaVersion !== COMBAT_RULE_PROFILE_SCHEMA_VERSION) {
        throw new Error('Combat rule snapshot must contain a schema v2 profile.');
    }

    const rawHash = fnv1a32(stableJson(input.profile));
    const actualHash = `fnv1a32:${rawHash.toString(16).padStart(8, '0')}`;
    if (actualHash !== input.profileHash) {
        throw new Error('Combat rule snapshot hash mismatch; the rules profile was modified.');
    }
    const profile = materializeV2Profile(input.profile);
    if (hashCombatRuleProfile(profile) !== input.profileHash) {
        throw new Error('Combat rule snapshot profile is not a canonical v2 rules profile.');
    }
    return profile;
}

function stableJson(value) {
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
        return JSON.stringify(value);
    }
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (isPlainObject(value)) {
        return `{${Object.keys(value).sort().map(key => (
            `${JSON.stringify(key)}:${stableJson(value[key])}`
        )).join(',')}}`;
    }
    throw new TypeError('Combat rule profile contains a non-JSON value.');
}

function fnv1a32(value) {
    let hash = 0x811c9dc5;
    for (const byte of utf8Bytes(value)) {
        hash ^= byte;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

function utf8Bytes(value) {
    return [...new TextEncoder().encode(value)];
}

/** Resolve configured LC clash SP magnitudes from the total R-subround count. */
export function calculateSpSettlement(totalSubrounds, profile = DEFAULT_COMBAT_RULE_PROFILE) {
    if (!Number.isInteger(totalSubrounds) || totalSubrounds < 0) {
        throw new TypeError('totalSubrounds must be a non-negative integer.');
    }
    const settlement = profile?.features?.spSettlement;
    if (!settlement || settlement.strategy === 'off' || totalSubrounds === 0) {
        return { producesSp: false, winner: 0, loser: 0 };
    }
    if (settlement.strategy !== 'total-subround-step-v1') {
        throw new Error(`Unsupported SP settlement strategy: ${String(settlement.strategy)}`);
    }
    const winnerIndex = Math.min(totalSubrounds - 1, settlement.winner.length - 1);
    const loserIndex = Math.min(totalSubrounds - 1, settlement.loser.length - 1);
    return {
        producesSp: true,
        winner: settlement.winner[winnerIndex],
        loser: settlement.loser[loserIndex],
    };
}

/** Positive level difference grants one point per configured step; disadvantage grants none. */
export function calculateLevelPowerBonus(ownLevel, opposingLevel, profile = DEFAULT_COMBAT_RULE_PROFILE) {
    const scaling = profile.levelScaling;
    if (!scaling?.enabled) return 0;
    const delta = finiteLevel(ownLevel, 'ownLevel') - finiteLevel(opposingLevel, 'opposingLevel');
    return Math.max(0, Math.floor(delta / scaling.powerBonusStep));
}

/**
 * Higher level: continuous linear growth, capped by default at x5.
 * Lower level: continuous exponential decay, halving at each configured interval.
 */
export function calculateLevelDamageMultiplier(ownLevel, opposingLevel, profile = DEFAULT_COMBAT_RULE_PROFILE) {
    const scaling = profile.levelScaling;
    if (!scaling?.enabled) return 1;

    const delta = finiteLevel(ownLevel, 'ownLevel') - finiteLevel(opposingLevel, 'opposingLevel');
    if (delta >= 0) {
        const curve = scaling.higherLevelCurve;
        const uncapped = 1 + (delta / curve.stepLevels) * curve.multiplierPerStep;
        return curve.cap === null ? uncapped : Math.min(curve.cap, uncapped);
    }

    return 2 ** (delta / scaling.lowerLevelCurve.halfLife);
}

/** Convert one non-negative settlement power into one hit of HP damage. */
export function calculateHitDamage(hitPower, ownLevel, opposingLevel, profile = DEFAULT_COMBAT_RULE_PROFILE) {
    const power = finiteAtLeast(hitPower, 0, 0, 'hitPower');
    const multiplier = calculateLevelDamageMultiplier(ownLevel, opposingLevel, profile);
    const scaled = power * multiplier;
    if (!Number.isFinite(scaled)) {
        throw new RangeError('Combat damage exceeded the finite number range.');
    }

    const rounding = profile.levelScaling.roundingMode;
    const rounded = rounding === 'ceil'
        ? Math.ceil(scaled)
        : rounding === 'round'
            ? Math.round(scaled)
            : Math.floor(scaled);
    return Math.max(profile.levelScaling.minimumHitDamage, rounded);
}

const V2_PROFILE_KEYS = [
    'format', 'schemaVersion', 'id', 'name', 'rulesetId', 'rulesetVersion',
    'engineApiVersion', 'features', 'levelScaling',
];
const V1_PROFILE_KEYS = ['format', 'schemaVersion', 'id', 'name', 'levelScaling'];
const FEATURE_KEYS = [
    'speedScheduler', 'spSettlement', 'guard', 'counter', 'evade',
    'lorResistance', 'statusEngine', 'multiplySettlement',
];

function materializeV2Profile(input) {
    assertKnownKeys(input, V2_PROFILE_KEYS, 'combat rule profile');
    if (input.format !== undefined && input.format !== COMBAT_RULE_PROFILE_FORMAT) {
        throw new Error(`Unsupported combat rule profile format: ${String(input.format)}`);
    }
    if (input.schemaVersion !== undefined
        && input.schemaVersion !== COMBAT_RULE_PROFILE_SCHEMA_VERSION) {
        throw new Error(`Unsupported combat rule profile schemaVersion: ${String(input.schemaVersion)}`);
    }

    const rulesetId = optionalString(input.rulesetId, COMBAT_RULESET_ID);
    if (rulesetId !== COMBAT_RULESET_ID) {
        throw new Error(`Unsupported combat rulesetId: ${rulesetId}`);
    }
    const rulesetVersion = exactVersion(
        input.rulesetVersion,
        COMBAT_RULESET_VERSION,
        'rulesetVersion',
    );
    const engineApiVersion = exactVersion(
        input.engineApiVersion,
        COMBAT_ENGINE_API_VERSION,
        'engineApiVersion',
    );
    const features = normalizeFeatures(input.features);

    return deepFreeze({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: COMBAT_RULE_PROFILE_SCHEMA_VERSION,
        id: optionalString(input.id, DEFAULT_PROFILE_SOURCE.id),
        name: optionalString(input.name, DEFAULT_PROFILE_SOURCE.name),
        rulesetId,
        rulesetVersion,
        engineApiVersion,
        features,
        levelScaling: normalizeLevelScaling(input.levelScaling),
    });
}

function migrateV1CombatRuleProfile(input) {
    assertKnownKeys(input, V1_PROFILE_KEYS, 'schema v1 combat rule profile');
    if (input.format !== undefined && input.format !== COMBAT_RULE_PROFILE_FORMAT) {
        throw new Error(`Unsupported combat rule profile format: ${String(input.format)}`);
    }
    if (input.schemaVersion !== 1) {
        throw new Error(`Unsupported legacy combat rule profile schemaVersion: ${String(input.schemaVersion)}`);
    }
    return materializeV2Profile({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: COMBAT_RULE_PROFILE_SCHEMA_VERSION,
        id: input.id,
        name: input.name,
        rulesetId: COMBAT_RULESET_ID,
        rulesetVersion: COMBAT_RULESET_VERSION,
        engineApiVersion: COMBAT_ENGINE_API_VERSION,
        features: cloneJson(DEFAULT_PROFILE_SOURCE.features),
        levelScaling: input.levelScaling,
    });
}

function normalizeFeatures(source = {}) {
    if (!isPlainObject(source)) {
        throw new TypeError('features must be a JSON object.');
    }
    assertKnownKeys(source, FEATURE_KEYS, 'features');

    const features = {
        speedScheduler: normalizeSimpleFeature(
            source.speedScheduler,
            'speedScheduler',
            ['target-chain-v1', 'off'],
            DEFAULT_PROFILE_SOURCE.features.speedScheduler.strategy,
        ),
        spSettlement: normalizeSpSettlement(source.spSettlement),
        guard: normalizeSimpleFeature(
            source.guard,
            'guard',
            ['shield-v1', 'off'],
            DEFAULT_PROFILE_SOURCE.features.guard.strategy,
        ),
        counter: normalizeSimpleFeature(source.counter, 'counter', ['off'], 'off'),
        evade: normalizeSimpleFeature(source.evade, 'evade', ['off'], 'off'),
        lorResistance: normalizeSimpleFeature(
            source.lorResistance,
            'lorResistance',
            ['off'],
            'off',
        ),
        statusEngine: normalizeSimpleFeature(source.statusEngine, 'statusEngine', ['off'], 'off'),
        multiplySettlement: normalizeSimpleFeature(
            source.multiplySettlement,
            'multiplySettlement',
            ['off'],
            'off',
        ),
    };

    if (features.spSettlement.strategy === 'total-subround-step-v1'
        && features.speedScheduler.strategy !== 'target-chain-v1') {
        throw new Error(
            'spSettlement total-subround-step-v1 requires speedScheduler target-chain-v1.',
        );
    }
    return features;
}

function normalizeSimpleFeature(source, featureName, allowedStrategies, fallbackStrategy) {
    const config = source === undefined ? {} : source;
    if (!isPlainObject(config)) {
        throw new TypeError(`features.${featureName} must be a JSON object.`);
    }
    assertKnownKeys(config, ['strategy'], `features.${featureName}`);
    const strategy = strategyName(config.strategy, fallbackStrategy, featureName);
    if (!allowedStrategies.includes(strategy)) {
        throw new Error(`Unsupported ${featureName} strategy: ${strategy}`);
    }
    return { strategy };
}

function normalizeSpSettlement(source) {
    const config = source === undefined ? {} : source;
    if (!isPlainObject(config)) {
        throw new TypeError('features.spSettlement must be a JSON object.');
    }
    assertKnownKeys(config, ['strategy', 'winner', 'loser'], 'features.spSettlement');
    const strategy = strategyName(
        config.strategy,
        DEFAULT_PROFILE_SOURCE.features.spSettlement.strategy,
        'spSettlement',
    );
    if (!['total-subround-step-v1', 'off'].includes(strategy)) {
        throw new Error(`Unsupported spSettlement strategy: ${strategy}`);
    }
    if (strategy === 'off') {
        if (config.winner !== undefined || config.loser !== undefined) {
            throw new Error('spSettlement winner/loser steps require total-subround-step-v1.');
        }
        return { strategy };
    }
    return {
        strategy,
        winner: normalizeStepArray(
            config.winner,
            DEFAULT_PROFILE_SOURCE.features.spSettlement.winner,
            'features.spSettlement.winner',
        ),
        loser: normalizeStepArray(
            config.loser,
            DEFAULT_PROFILE_SOURCE.features.spSettlement.loser,
            'features.spSettlement.loser',
        ),
    };
}

function normalizeStepArray(value, fallback, field) {
    const source = value === undefined ? fallback : value;
    if (!Array.isArray(source) || source.length === 0 || source.length > 1000) {
        throw new TypeError(`${field} must be a non-empty array with at most 1000 entries.`);
    }
    return source.map((entry, index) => {
        if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0) {
            throw new TypeError(`${field}[${index}] must be a finite non-negative number.`);
        }
        return entry;
    });
}

function normalizeLevelScaling(source = {}) {
    if (!isPlainObject(source)) {
        throw new TypeError('levelScaling must be a JSON object.');
    }
    assertKnownKeys(
        source,
        [
            'enabled', 'powerBonusStep', 'higherLevelCurve', 'lowerLevelCurve',
            'minimumHitDamage', 'roundingMode',
        ],
        'levelScaling',
    );
    const higher = source.higherLevelCurve === undefined ? {} : source.higherLevelCurve;
    const lower = source.lowerLevelCurve === undefined ? {} : source.lowerLevelCurve;
    if (!isPlainObject(higher) || !isPlainObject(lower)) {
        throw new TypeError('Level curves must be JSON objects.');
    }
    assertKnownKeys(
        higher,
        ['type', 'stepLevels', 'multiplierPerStep', 'cap'],
        'levelScaling.higherLevelCurve',
    );
    assertKnownKeys(lower, ['type', 'halfLife'], 'levelScaling.lowerLevelCurve');

    const higherType = optionalString(
        higher.type,
        DEFAULT_PROFILE_SOURCE.levelScaling.higherLevelCurve.type,
    );
    const lowerType = optionalString(
        lower.type,
        DEFAULT_PROFILE_SOURCE.levelScaling.lowerLevelCurve.type,
    );
    if (higherType !== 'linear') {
        throw new Error(`Unsupported higher-level curve type: ${higherType}`);
    }
    if (lowerType !== 'exponential') {
        throw new Error(`Unsupported lower-level curve type: ${lowerType}`);
    }
    const cap = higher.cap === null
        ? null
        : finiteAtLeast(
            higher.cap,
            DEFAULT_PROFILE_SOURCE.levelScaling.higherLevelCurve.cap,
            1,
            'higherLevelCurve.cap',
        );
    const roundingMode = optionalString(
        source.roundingMode,
        DEFAULT_PROFILE_SOURCE.levelScaling.roundingMode,
    );
    if (!['floor', 'round', 'ceil'].includes(roundingMode)) {
        throw new Error(`Unsupported combat damage rounding mode: ${roundingMode}`);
    }

    return {
        enabled: optionalBoolean(source.enabled, true, 'levelScaling.enabled'),
        powerBonusStep: finiteGreaterThanZero(
            source.powerBonusStep,
            DEFAULT_PROFILE_SOURCE.levelScaling.powerBonusStep,
            'levelScaling.powerBonusStep',
        ),
        higherLevelCurve: {
            type: higherType,
            stepLevels: finiteGreaterThanZero(
                higher.stepLevels,
                DEFAULT_PROFILE_SOURCE.levelScaling.higherLevelCurve.stepLevels,
                'higherLevelCurve.stepLevels',
            ),
            multiplierPerStep: finiteAtLeast(
                higher.multiplierPerStep,
                DEFAULT_PROFILE_SOURCE.levelScaling.higherLevelCurve.multiplierPerStep,
                0,
                'higherLevelCurve.multiplierPerStep',
            ),
            cap,
        },
        lowerLevelCurve: {
            type: lowerType,
            halfLife: finiteGreaterThanZero(
                lower.halfLife,
                DEFAULT_PROFILE_SOURCE.levelScaling.lowerLevelCurve.halfLife,
                'lowerLevelCurve.halfLife',
            ),
        },
        minimumHitDamage: finiteAtLeast(
            source.minimumHitDamage,
            DEFAULT_PROFILE_SOURCE.levelScaling.minimumHitDamage,
            0,
            'levelScaling.minimumHitDamage',
        ),
        roundingMode,
    };
}

function exactVersion(value, expected, field) {
    const version = value === undefined ? expected : value;
    if (typeof version !== 'number' || version !== expected) {
        throw new Error(`Unsupported combat ${field}: ${String(version)}`);
    }
    return version;
}

function strategyName(value, fallback, featureName) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError(`features.${featureName}.strategy must be a non-empty string.`);
    }
    return value.trim();
}

function assertKnownKeys(value, allowedKeys, label) {
    const allowed = new Set(allowedKeys);
    for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
            throw new Error(`Unknown ${label} key: ${key}`);
        }
    }
}

function optionalBoolean(value, fallback, field) {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new TypeError(`${field} must be a boolean.`);
    return value;
}

function optionalString(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string') throw new TypeError('Combat rule profile text fields must be strings.');
    const normalized = value.trim();
    return normalized || fallback;
}

function finiteLevel(value, field) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new TypeError(`${field} must be a finite number.`);
    return parsed;
}

function finiteGreaterThanZero(value, fallback, field) {
    const parsed = value === undefined ? fallback : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) {
        throw new TypeError(`${field} must be a finite number greater than zero.`);
    }
    return parsed;
}

function finiteAtLeast(value, fallback, minimum, field) {
    const parsed = value === undefined ? fallback : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < minimum) {
        throw new TypeError(`${field} must be a finite number greater than or equal to ${minimum}.`);
    }
    return parsed;
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.values(value).forEach(deepFreeze);
    return Object.freeze(value);
}
