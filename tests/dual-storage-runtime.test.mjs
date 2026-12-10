import test from 'node:test';
import assert from 'node:assert/strict';

import { createCombatRuntimeService } from '../runtime/CombatRuntimeService.js';
import { injectLatestCombatReport, COMBAT_REPORT_PROMPT_ID } from '../runtime/prompt-injector.js';
import { STORAGE_MODES } from '../storage/storage-adapter.js';
import { deriveSimpleCombatChains } from '../ui/combat-chain-derivation.js';

const SAMPLE_SEED_TEXT = `
【战斗档案·罗兰】
阵营: 我方
模式: LoR
HP: 60/60
速度: 6
理智: 0
资源: 3
技能:
- 漆黑连斩 | 攻击 | [4-8][3-7] | 消耗: 1

【战斗档案·扭曲访客】
阵营: 敌方
模式: LoR
HP: 50/50
速度: 4
理智: 0
资源: 3
技能:
- 猛击 | 攻击 | [3-6] | 消耗: 1
`.trim();

function createMockAmily2Bus(userTables = []) {
    const groups = new Map();
    const tablesByGroup = new Map();
    const moduleTables = new Map();
    const publicRegistry = new Map();
    const registeredPlugins = new Set();

    publicRegistry.set('TableSystem', {
        listTables: () => structuredClone(userTables),
        getMemoryState: () => structuredClone(userTables),
    });

    const tableService = {
        listTemporaryGroups(_caller, { namespace } = {}) {
            return Array.from(groups.values())
                .filter(g => !namespace
                    || g.metadata?.namespace === namespace
                    || String(g.groupId || '').startsWith(`${namespace}:`))
                .map(g => structuredClone(g));
        },
        createTemporaryGroup(_caller, { groupId, metadata }) {
            const group = {
                groupId,
                revision: 0,
                metadata: structuredClone(metadata),
            };
            groups.set(groupId, group);
            tablesByGroup.set(groupId, new Map());
            return structuredClone(group);
        },
        createTemporaryTable({ caller }, { groupId, definition, initialRows = [] }) {
            const group = groups.get(groupId);
            const table = {
                groupId,
                groupRevision: group.revision,
                tableId: definition.id,
                owner: caller,
                schemaVersion: definition.schemaVersion,
                name: definition.name,
                columns: structuredClone(definition.columns || []),
                records: structuredClone(initialRows),
            };
            tablesByGroup.get(groupId).set(definition.id, table);
            return structuredClone(table);
        },
        queryTemporaryTable(_caller, { groupId, tableId }) {
            const group = groups.get(groupId);
            const table = tablesByGroup.get(groupId)?.get(tableId);
            if (!group || !table) throw new Error('Temporary table not found');
            return structuredClone({
                ...table,
                groupRevision: group.revision,
            });
        },
        mutateTemporaryRecords(_caller, { groupId, tableId, expectedRevision, operations = [], metadataPatch = {} }) {
            const group = groups.get(groupId);
            const table = tablesByGroup.get(groupId)?.get(tableId);
            if (!group || !table) throw new Error('Temporary table not found');
            if (group.revision !== expectedRevision) {
                const err = new Error('Stale revision');
                err.code = 'COMBAT_REVISION_STALE';
                throw err;
            }
            for (const op of operations) {
                if (op.op === 'update' && op.recordId) {
                    const idx = table.records.findIndex(r => r.recordId === op.recordId || r.actorId === op.recordId);
                    if (idx >= 0) {
                        table.records[idx] = {
                            ...table.records[idx],
                            ...structuredClone(op.patch || op.values || op.record || {}),
                        };
                    }
                } else if (op.op === 'upsert' && op.record) {
                    const idx = table.records.findIndex(r => r.actorId === op.record.actorId);
                    if (idx >= 0) table.records[idx] = structuredClone(op.record);
                    else table.records.push(structuredClone(op.record));
                }
            }
            group.revision += 1;
            group.metadata = {
                ...group.metadata,
                ...structuredClone(metadataPatch),
                revision: group.revision,
            };
            table.groupRevision = group.revision;
            return {
                group: structuredClone(group),
                table: structuredClone(table),
            };
        },
        dropTemporaryGroup(_caller, { groupId, expectedRevision }) {
            const group = groups.get(groupId);
            if (!group) return { dropped: false, releasedTableCount: 0 };
            if (expectedRevision !== undefined && group.revision !== expectedRevision) {
                const err = new Error('Stale revision');
                err.code = 'COMBAT_REVISION_STALE';
                throw err;
            }
            const releasedTableCount = tablesByGroup.get(groupId)?.size || 0;
            groups.delete(groupId);
            tablesByGroup.delete(groupId);
            return { dropped: true, releasedTableCount };
        },
        registerTableDefinition(_caller, definition) {
            moduleTables.set(definition.id, { definition, records: [] });
            return { registered: true };
        },
        ensureRegisteredTable(_caller, tableId) {
            if (!moduleTables.has(tableId)) throw new Error('Not registered');
            return { ensured: true };
        },
        mutateOwnedRecords(_caller, { tableId, operations = [] }) {
            const entry = moduleTables.get(tableId);
            if (!entry) throw new Error('Not registered');
            for (const op of operations) {
                if (op.op === 'upsert') {
                    entry.records.push(structuredClone(op.record));
                }
            }
            return { count: entry.records.length };
        },
        queryOwnedRecords(_caller, { tableId }) {
            const entry = moduleTables.get(tableId);
            return { records: structuredClone(entry?.records || []) };
        },
    };

    return {
        bus: {
            query(name) {
                return publicRegistry.get(name) || null;
            },
            register(pluginName) {
                if (registeredPlugins.has(pluginName)) {
                    throw new Error(`Plugin ${pluginName} already registered`);
                }
                registeredPlugins.add(pluginName);
                return {
                    expose(api) {
                        publicRegistry.set(pluginName, Object.freeze({ ...api }));
                    },
                    callService(target, method, ...args) {
                        if (target !== 'TableSystem' || !tableService[method]) {
                            throw new Error(`Service '${target}' is not available.`);
                        }
                        return tableService[method]({ caller: pluginName }, ...args);
                    },
                };
            },
        },
        groups,
        moduleTables,
        publicRegistry,
    };
}

test('standalone mode runs full encounter lifecycle, persists to chatMetadata, and injects prompt report', async () => {
    let saveCalls = 0;
    const chatMetadata = {};
    const context = {
        chatId: 'chat-standalone-1',
        characterId: '0',
        chatMetadata,
    };

    const service = createCombatRuntimeService({
        getContext: () => context,
        getBus: () => null,
        saveMetadata: () => { saveCalls += 1; },
        storageMode: STORAGE_MODES.AUTO,
    });

    const caps = service.getStorageCapabilities();
    assert.equal(caps.mode, 'standalone');
    assert.equal(caps.amily2Detected, false);

    const started = await service.startEncounterFromSeeds(SAMPLE_SEED_TEXT, {
        seed: 'standalone-seed-1',
        encounterId: 'enc-standalone-1',
    });
    assert.equal(started.active, true);
    assert.equal(started.storageMode, 'standalone');
    assert.equal(started.combatants.length, 2);
    assert.ok(saveCalls >= 1);

    const restored = await service.restoreEncounter({ encounterId: 'enc-standalone-1' });
    assert.equal(restored.revision, 0);
    assert.equal(restored.combatants.length, 2);

    const [roland, visitor] = restored.combatants;
    const standaloneSlots = [
        {
            slotId: 's1',
            actorId: roland.id,
            campId: roland.faction || '我方',
            speed: 6,
            skillId: roland.skills[0].id,
            targetSlotId: 's2',
        },
        {
            slotId: 's2',
            actorId: visitor.id,
            campId: visitor.faction || '敌方',
            speed: 4,
            skillId: visitor.skills[0].id,
            targetSlotId: 's1',
        },
    ];
    const round1 = await service.resolveEncounterRound({
        encounterId: restored.encounterId,
        revision: restored.revision,
        slots: standaloneSlots,
        chains: deriveSimpleCombatChains(standaloneSlots),
    });
    assert.equal(round1.currentRound, 1);
    assert.equal(round1.revision, 1);
    assert.equal(round1.hasLatestReport, true);

    const prompts = new Map();
    const injected = await injectLatestCombatReport({
        runtimeService: service,
        setExtensionPrompt: (id, text) => prompts.set(id, text),
        enabled: true,
    });
    assert.equal(injected.injected, true);
    assert.ok(prompts.get(COMBAT_REPORT_PROMPT_ID).includes('第 1 回合'));

    const history = await service.getRoundHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].round, 1);

    const ended = await service.endEncounter({
        encounterId: round1.encounterId,
        revision: round1.revision,
    });
    assert.equal(ended.active, false);
    assert.equal(ended.released, true);
    assert.equal(ended.releasedLatestReport, true);

    const afterEndReport = await service.getLatestCombatReportMemoryBlock();
    assert.equal(afterEndReport, '');
});

test('Amily2Bus mode detects Bus, reads user tables, uses temporary workspace, and logs persistent history', async () => {
    const userTables = [
        {
            id: 'tbl_chars',
            name: '角色表',
            owner: 'user',
            schemaVersion: 1,
            columns: [
                { id: 'c_name', label: '角色名', type: 'string', primaryKey: true },
                { id: 'c_faction', label: '阵营', type: 'string' },
                { id: 'c_mode', label: '战斗模式', type: 'string' },
                { id: 'c_hp', label: '当前 HP', type: 'number' },
                { id: 'c_maxhp', label: '最大 HP', type: 'number' },
                { id: 'c_speed', label: '速度', type: 'number' },
                { id: 'c_sp', label: 'SP', type: 'number' },
            ],
            headers: ['角色名', '阵营', '战斗模式', '当前 HP', '最大 HP', '速度', 'SP'],
            rows: [
                ['罗兰', '我方', 'LoR', '60', '60', '6', '0'],
                ['访客', '敌方', 'LoR', '45', '45', '4', '0'],
            ],
            rowMeta: [
                { id: 'rec_roland' },
                { id: 'rec_visitor' },
            ],
            rowStatuses: ['normal', 'normal'],
        },
        {
            id: 'tbl_skills',
            name: '技能表',
            owner: 'user',
            schemaVersion: 1,
            columns: [
                { id: 's_owner', label: '所属角色', type: 'string' },
                { id: 's_name', label: '技能名', type: 'string' },
                { id: 's_type', label: '技能类型', type: 'string' },
                { id: 's_formula', label: '结算公式', type: 'string' },
            ],
            headers: ['所属角色', '技能名', '技能类型', '结算公式'],
            rows: [
                ['罗兰', '漆黑连斩', '攻击', '[4-8]'],
                ['访客', '重击', '攻击', '[3-6]'],
            ],
            rowMeta: [
                { id: 'sk_1' },
                { id: 'sk_2' },
            ],
            rowStatuses: ['normal', 'normal'],
        },
    ];

    const mock = createMockAmily2Bus(userTables);
    const context = {
        chatId: 'chat-amily2-1',
        characterId: '1',
    };

    const service = createCombatRuntimeService({
        getContext: () => context,
        getBus: () => mock.bus,
        storageMode: STORAGE_MODES.AUTO,
    });

    const caps = service.getStorageCapabilities();
    assert.equal(caps.mode, 'amily2-bus');
    assert.equal(caps.amily2Detected, true);
    assert.equal(caps.canReadUserTables, true);
    assert.equal(caps.canUseTemporaryTables, true);

    assert.equal(service.registerOnAmily2Bus(), true);
    assert.ok(mock.publicRegistry.has('TheCityCombat'));

    const catalog = await service.getCombatTableSourceCatalog();
    assert.equal(catalog.tables.length, 2);
    assert.equal(catalog.skillLinks.length, 1);

    const started = await service.startEncounterFromTableSelection({
        combatantTableId: 'tbl_chars',
        skillTableId: 'tbl_skills',
        combatantMapping: catalog.tables[0].combatantMapping,
        skillMapping: catalog.tables[1].skillMapping,
        combatantJoinColumnId: catalog.skillLinks[0].combatantJoinColumnId,
        selectedRecordIds: ['rec_roland', 'rec_visitor'],
    }, {
        seed: 'amily2-seed-1',
        encounterId: 'enc-amily2-1',
    });

    assert.equal(started.active, true);
    assert.equal(started.storageMode, 'amily2-bus');
    assert.equal(started.combatants.length, 2);
    assert.equal(mock.groups.size, 1);

    const [roland, visitor] = started.combatants;
    const busSlots = [
        {
            slotId: 'a1',
            actorId: roland.id,
            campId: roland.faction || '我方',
            speed: 6,
            skillId: roland.skills[0].id,
            targetSlotId: 'a2',
        },
        {
            slotId: 'a2',
            actorId: visitor.id,
            campId: visitor.faction || '敌方',
            speed: 4,
            skillId: visitor.skills[0].id,
            targetSlotId: 'a1',
        },
    ];
    const round1 = await service.resolveEncounterRound({
        encounterId: started.encounterId,
        revision: started.revision,
        slots: busSlots,
        chains: deriveSimpleCombatChains(busSlots),
    });
    assert.equal(round1.currentRound, 1);
    assert.equal(round1.revision, 1);

    const history = await service.getRoundHistory();
    assert.equal(history.length, 1);
    assert.equal(mock.moduleTables.get('thecity_combat_round_history').records.length, 1);

    const ended = await service.endEncounter({
        encounterId: round1.encounterId,
        revision: round1.revision,
    });
    assert.equal(ended.released, true);
    assert.equal(mock.groups.size, 0);
});
