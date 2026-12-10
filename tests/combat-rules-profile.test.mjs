import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    COMBAT_RULE_PROFILE_FORMAT,
    COMBAT_RULE_PROFILE_SCHEMA_VERSION,
    COMBAT_RULESET_ID,
    COMBAT_RULESET_VERSION,
    COMBAT_ENGINE_API_VERSION,
    COMBAT_RULE_SNAPSHOT_FORMAT,
    COMBAT_RULE_SNAPSHOT_VERSION,
    DEFAULT_COMBAT_RULE_PROFILE,
    calculateHitDamage,
    calculateLevelDamageMultiplier,
    calculateSpSettlement,
    calculateLevelPowerBonus,
    createCombatRuleSnapshot,
    createCombatRuleProfile,
    hashCombatRuleProfile,
    parseImportedCombatRuleProfile,
    snapshotCombatRuleProfile,
    verifyCombatRuleSnapshot,
} from '../engine/rules-profile.js';

test('default combat profile uses continuous level curves without capping character levels', () => {
    assert.equal(COMBAT_RULE_PROFILE_SCHEMA_VERSION, 2);
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.rulesetId, COMBAT_RULESET_ID);
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.rulesetVersion, COMBAT_RULESET_VERSION);
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.engineApiVersion, COMBAT_ENGINE_API_VERSION);
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.features.speedScheduler.strategy, 'target-chain-v1');
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.features.spSettlement.strategy, 'total-subround-step-v1');
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.features.guard.strategy, 'shield-v1');
    for (const feature of ['counter', 'evade', 'lorResistance', 'statusEngine', 'multiplySettlement']) {
        assert.equal(DEFAULT_COMBAT_RULE_PROFILE.features[feature].strategy, 'off');
    }
    assert.equal(Object.hasOwn(DEFAULT_COMBAT_RULE_PROFILE, 'spSettlement'), false);
    assert.equal(Object.isFrozen(DEFAULT_COMBAT_RULE_PROFILE.features), true);
    assert.equal(Object.isFrozen(DEFAULT_COMBAT_RULE_PROFILE.features.spSettlement.winner), true);
    assert.equal(calculateLevelPowerBonus(101, 1), 33);
    assert.equal(calculateLevelDamageMultiplier(6, 1), 1.5);
    assert.equal(calculateLevelDamageMultiplier(11, 1), 2);
    assert.equal(calculateLevelDamageMultiplier(21, 1), 3);
    assert.equal(calculateLevelDamageMultiplier(41, 1), 5);
    assert.equal(calculateLevelDamageMultiplier(101, 1), 5);
    assert.equal(calculateLevelDamageMultiplier(1, 11), 0.5);
    assert.equal(calculateLevelDamageMultiplier(1, 21), 0.25);
});

test('custom JSON can replace level steps, curves, caps, and scaling enablement', () => {
    const custom = createCombatRuleProfile({
        levelScaling: {
            powerBonusStep: 5,
            higherLevelCurve: { stepLevels: 20, multiplierPerStep: 2, cap: null },
            lowerLevelCurve: { halfLife: 5 },
        },
    });
    assert.equal(calculateLevelPowerBonus(11, 1, custom), 2);
    assert.equal(calculateLevelDamageMultiplier(101, 1, custom), 11);
    assert.equal(calculateLevelDamageMultiplier(1, 6, custom), 0.5);

    const disabled = createCombatRuleProfile({ levelScaling: { enabled: false } });
    assert.equal(calculateLevelPowerBonus(101, 1, disabled), 0);
    assert.equal(calculateLevelDamageMultiplier(101, 1, disabled), 1);
});

test('one hit applies configured rounding and minimum damage after level scaling', () => {
    assert.equal(calculateHitDamage(10, 3, 1), 12);
    assert.equal(calculateHitDamage(10, 1, 6), 7);
    assert.equal(calculateHitDamage(0, 1, 90), 1);

    const ceilProfile = createCombatRuleProfile({
        levelScaling: { roundingMode: 'ceil', minimumHitDamage: 2 },
    });
    assert.equal(calculateHitDamage(10, 1, 6, ceilProfile), 8);
    assert.equal(calculateHitDamage(0, 1, 6, ceilProfile), 2);
});

test('SP settlement uses configurable total-subround steps and caps at the last entry', () => {
    assert.deepEqual(calculateSpSettlement(0), { producesSp: false, winner: 0, loser: 0 });
    assert.deepEqual(calculateSpSettlement(1), { producesSp: true, winner: 10, loser: 5 });
    assert.deepEqual(calculateSpSettlement(4), { producesSp: true, winner: 14, loser: 9 });
    assert.deepEqual(calculateSpSettlement(99), { producesSp: true, winner: 15, loser: 10 });

    const custom = createCombatRuleProfile({
        features: {
            spSettlement: {
                strategy: 'total-subround-step-v1',
                winner: [3, 8],
                loser: [1, 4, 6],
            },
        },
    });
    assert.deepEqual(
        calculateSpSettlement(20, custom),
        { producesSp: true, winner: 8, loser: 6 },
    );

    const disabled = createCombatRuleProfile({
        features: {
            speedScheduler: { strategy: 'off' },
            spSettlement: { strategy: 'off' },
        },
    });
    assert.deepEqual(calculateSpSettlement(3, disabled), { producesSp: false, winner: 0, loser: 0 });
});

test('encounter rule snapshots detach and freeze user-authored JSON', () => {
    const source = {
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: COMBAT_RULE_PROFILE_SCHEMA_VERSION,
        id: 'my-world',
        name: '我的世界规则',
        levelScaling: {
            higherLevelCurve: { cap: 50 },
        },
    };
    const snapshot = snapshotCombatRuleProfile(source);
    source.levelScaling.higherLevelCurve.cap = 2;

    assert.equal(snapshot.levelScaling.higherLevelCurve.cap, 50);
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.levelScaling), true);
    assert.equal(DEFAULT_COMBAT_RULE_PROFILE.levelScaling.higherLevelCurve.cap, 5);
});

test('imported combat profiles require their explicit format, version, and JSON types', () => {
    const imported = parseImportedCombatRuleProfile(JSON.stringify({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: COMBAT_RULE_PROFILE_SCHEMA_VERSION,
        id: 'valid-import',
        name: '有效导入',
        rulesetId: COMBAT_RULESET_ID,
        rulesetVersion: COMBAT_RULESET_VERSION,
        engineApiVersion: COMBAT_ENGINE_API_VERSION,
        features: DEFAULT_COMBAT_RULE_PROFILE.features,
        levelScaling: { enabled: false },
    }));
    assert.equal(imported.levelScaling.enabled, false);

    assert.throws(() => parseImportedCombatRuleProfile('{}'), /format/i);
    assert.throws(() => parseImportedCombatRuleProfile({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: '1',
    }), /schemaVersion/i);
    assert.throws(() => createCombatRuleProfile({
        levelScaling: { enabled: 'false' },
    }), /boolean/i);
    assert.throws(() => createCombatRuleProfile({
        levelScaling: { powerBonusStep: '3' },
    }), /finite number/i);
    assert.throws(() => createCombatRuleProfile({
        levelScaling: { minimumHitDamage: null },
    }), /finite number/i);
    assert.throws(() => createCombatRuleProfile({
        levelScaling: null,
    }), /JSON object/i);
    assert.throws(() => createCombatRuleProfile({
        levelScaling: { higherLevelCurve: null },
    }), /Level curves/i);
    assert.throws(() => createCombatRuleProfile({
        name: { nested: 'not text' },
    }), /strings/i);
});

test('schema v1 imports migrate only known legacy fields into an immutable v2 profile', () => {
    const migrated = parseImportedCombatRuleProfile({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: 1,
        id: 'legacy-local-id',
        name: '旧规则档案',
        levelScaling: { powerBonusStep: 7 },
    });

    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.id, 'legacy-local-id');
    assert.equal(migrated.rulesetId, COMBAT_RULESET_ID);
    assert.equal(migrated.features.speedScheduler.strategy, 'target-chain-v1');
    assert.equal(migrated.features.spSettlement.winner[4], 15);
    assert.equal(migrated.levelScaling.powerBonusStep, 7);
    assert.equal(Object.isFrozen(migrated.features.spSettlement.winner), true);

    assert.throws(() => parseImportedCombatRuleProfile({
        format: COMBAT_RULE_PROFILE_FORMAT,
        schemaVersion: 1,
        id: 'legacy-with-surprise',
        hiddenRule: true,
    }), /Unknown schema v1/i);
});

test('unknown profile keys, strategies, versions, and broken feature dependencies fail closed', () => {
    assert.throws(
        () => createCombatRuleProfile({ futureRule: true }),
        /Unknown combat rule profile key/i,
    );
    assert.throws(
        () => createCombatRuleProfile({ rulesetVersion: COMBAT_RULESET_VERSION + 1 }),
        /rulesetVersion/i,
    );
    assert.throws(
        () => createCombatRuleProfile({ engineApiVersion: '1' }),
        /engineApiVersion/i,
    );
    assert.throws(
        () => createCombatRuleProfile({ features: { futureFeature: { strategy: 'off' } } }),
        /Unknown features key/i,
    );
    assert.throws(
        () => createCombatRuleProfile({
            features: { speedScheduler: { strategy: 'fastest-first-v9' } },
        }),
        /Unsupported speedScheduler strategy/i,
    );
    assert.throws(
        () => createCombatRuleProfile({
            features: { speedScheduler: { strategy: 'off' } },
        }),
        /requires speedScheduler target-chain-v1/i,
    );
    assert.throws(
        () => createCombatRuleProfile({
            features: { statusEngine: { strategy: 'status-v1' } },
        }),
        /Unsupported statusEngine strategy/i,
    );
    assert.throws(
        () => createCombatRuleProfile({
            features: {
                spSettlement: { strategy: 'off', winner: [1] },
            },
        }),
        /winner\/loser steps require/i,
    );
    assert.throws(
        () => parseImportedCombatRuleProfile({
            format: COMBAT_RULE_PROFILE_FORMAT,
            schemaVersion: 2,
            id: 'incomplete-v2',
        }),
        /missing rulesetId/i,
    );
});

test('canonical rule snapshots reject profile or hash tampering', () => {
    const profile = createCombatRuleProfile({
        id: 'snapshot-test',
        features: {
            spSettlement: {
                winner: [10, 11],
                loser: [5, 6],
            },
        },
    });
    const snapshot = createCombatRuleSnapshot(profile);

    assert.equal(snapshot.format, COMBAT_RULE_SNAPSHOT_FORMAT);
    assert.equal(snapshot.snapshotVersion, COMBAT_RULE_SNAPSHOT_VERSION);
    assert.match(snapshot.profileHash, /^fnv1a32:[0-9a-f]{8}$/);
    assert.equal(snapshot.profileHash, hashCombatRuleProfile(profile));
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.profile), true);
    assert.equal(verifyCombatRuleSnapshot(snapshot).id, 'snapshot-test');

    const reordered = {
        levelScaling: profile.levelScaling,
        features: profile.features,
        engineApiVersion: profile.engineApiVersion,
        rulesetVersion: profile.rulesetVersion,
        rulesetId: profile.rulesetId,
        name: profile.name,
        id: profile.id,
    };
    assert.equal(hashCombatRuleProfile(reordered), snapshot.profileHash);

    const tampered = JSON.parse(JSON.stringify(snapshot));
    tampered.profile.features.spSettlement.winner[0] = 999;
    assert.throws(() => verifyCombatRuleSnapshot(tampered), /hash mismatch/i);
});
