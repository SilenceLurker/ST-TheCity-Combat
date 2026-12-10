import assert from 'node:assert/strict';
import test from 'node:test';

import { createCombatant } from '../engine/combatant.js';
import {
    DEFAULT_COMBAT_RULE_PROFILE,
    createCombatRuleSnapshot,
} from '../engine/rules-profile.js';
import {
    createCombatTemporaryActorRows,
    createCombatTemporaryActorTableDefinition,
    createCombatTemporaryActorUpdateOperations,
    createCombatTemporaryIds,
    createCombatTemporaryMetadata,
    createLatestCombatReport,
    formatLatestCombatReportMemoryBlock,
    normalizeLatestCombatReport,
    normalizeCombatTemporaryMetadata,
    restoreCombatantsFromTemporaryTable,
} from '../storage/temporary-workspace.js';

function actor(overrides = {}) {
    const combatant = createCombatant({
        id: 'actor:aria',
        name: '亚里亚',
        faction: '武侦',
        mode: 'LC',
        hp: 20,
        maxHp: 20,
        attackLevel: 3,
        defenseLevel: 2,
        attackPower: 1,
        defensePower: 0,
        speed: 5,
        sanity: 12,
        statuses: ['警戒'],
        notes: '测试角色',
        passives: [{ name: '双剑双枪' }],
        skills: [{
            id: 'skill:shot',
            name: '射击',
            type: 'attack',
            formula: { kind: 'lc', base: 3, coins: [{ power: 2 }] },
        }],
        ...overrides,
    });
    return {
        ...combatant,
        metadata: { resistance: 'normal' },
        sourceRef: { tableId: 'memory.characters', recordId: 'source-row' },
    };
}

function tableSnapshot(definition, rows, groupRevision = 0) {
    return {
        groupId: definition.id.slice(0, -':actors'.length),
        groupRevision,
        tableId: definition.id,
        owner: 'CombatSystem',
        schemaVersion: definition.schemaVersion,
        name: definition.name,
        columns: definition.columns,
        records: rows,
    };
}

test('one encounter creates one namespaced actor table without persisting source mappings', () => {
    const ids = createCombatTemporaryIds('测试战斗/第 1 场');
    const definition = createCombatTemporaryActorTableDefinition(ids);
    const rows = createCombatTemporaryActorRows([actor()], ids);

    assert.match(ids.groupId, /^combat:[a-z0-9]+$/u);
    assert.equal(ids.actorTableId, `${ids.groupId}:actors`);
    assert.equal(definition.id, ids.actorTableId);
    assert.equal(rows.length, 1);

    const restored = restoreCombatantsFromTemporaryTable(
        tableSnapshot(definition, rows),
        ids,
    );
    assert.equal(restored[0].name, '亚里亚');
    assert.deepEqual(restored[0].passives, [{ name: '双剑双枪' }]);
    assert.equal(restored[0].skills[0].id, 'skill:shot');
    assert.deepEqual(restored[0].metadata, { resistance: 'normal' });
    assert.equal(Object.hasOwn(restored[0], 'sourceRef'), false);
    assert.doesNotMatch(JSON.stringify(rows), /memory\.characters|source-row/u);
});

test('temporary metadata locks rules and deterministic cursor to the group revision', () => {
    const rulesSnapshot = createCombatRuleSnapshot(DEFAULT_COMBAT_RULE_PROFILE);
    const metadata = createCombatTemporaryMetadata({
        encounterId: 'encounter-1',
        seed: 'deterministic-seed',
        rulesSnapshot,
        sourceKind: 'table-selection',
    });
    const normalized = normalizeCombatTemporaryMetadata(metadata, 0);

    assert.equal(normalized.round, 0);
    assert.equal(normalized.revision, 0);
    assert.equal(normalized.rngCursor.seed, 'deterministic-seed');
    assert.equal(normalized.rulesSnapshot.profileHash, rulesSnapshot.profileHash);
    assert.throws(
        () => normalizeCombatTemporaryMetadata(metadata, 1),
        { code: 'COMBAT_TEMP_REVISION_MISMATCH' },
    );
});

test('actor updates cover the exact temporary actor set', () => {
    const ids = createCombatTemporaryIds('encounter-update');
    const definition = createCombatTemporaryActorTableDefinition(ids);
    const rows = createCombatTemporaryActorRows([
        actor(),
        actor({ id: 'actor:enemy', name: '敌人', faction: '敌对' }),
    ], ids);
    const snapshot = tableSnapshot(definition, rows);
    const restored = restoreCombatantsFromTemporaryTable(snapshot, ids);
    const updated = restored.map(item => ({
        ...item,
        hp: item.id === 'actor:enemy' ? 13 : item.hp,
    }));
    const operations = createCombatTemporaryActorUpdateOperations(snapshot, updated, ids);

    assert.equal(operations.length, 2);
    assert.ok(operations.every(item => item.tableId === ids.actorTableId));
    assert.equal(
        operations.find(item => item.values.actorId === 'actor:enemy').values.hp,
        '13',
    );
    assert.throws(
        () => createCombatTemporaryActorUpdateOperations(snapshot, updated.slice(0, 1), ids),
        { code: 'COMBAT_TEMP_ACTOR_SET_MISMATCH' },
    );
});

test('latest-report memory projection is bounded and omits engine internals', () => {
    const report = createLatestCombatReport({
        encounterId: 'encounter-report',
        round: 1,
        roundSummaries: [{
            actor: '<script>亚里亚</script>',
            skill: '射击',
            target: '敌人',
            result: '命中',
            damage: 7,
            statusChange: '敌人:受伤',
            resourceChange: '亚里亚:SP+3',
        }],
        combatants: [
            actor({ sanity: 10 }),
            actor({
                id: 'actor:enemy',
                name: '敌人',
                hp: 13,
                faction: '敌对',
                sanity: -5,
            }),
        ],
        rngCursor: { secret: true },
        rulesHash: 'private-hash',
    }, 1);
    const text = formatLatestCombatReportMemoryBlock(report);

    assert.match(text, /第 1 回合/u);
    assert.match(text, /＜script＞亚里亚＜\/script＞/u);
    assert.match(text, /覆盖角色来源表或更早上下文中的旧 HP、资源与状态/u);
    assert.match(text, /亚里亚：HP 20\/20；资源 SP:10/u);
    assert.match(text, /敌人：HP 13\/20；资源 SP:-5/u);
    assert.match(text, /不得追加援军、脚步声、环境异变、下一回合事件/u);
    assert.match(text, /不得替 \{\{user\}\} 决定额外言行/u);
    assert.doesNotMatch(text, /actor:aria|private-hash|rngCursor|secret/u);

    const revalidated = normalizeLatestCombatReport(report);
    assert.equal(revalidated.actors[0].resource, 'SP:10');
    assert.equal(revalidated.actors[1].resource, 'SP:-5');
});
