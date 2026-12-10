import test from 'node:test';
import assert from 'node:assert/strict';

import {
    COMBAT_TABLE_SOURCE_FORMAT,
    createCombatTableSourceCatalog,
    createCombatTableSourceSnapshot,
    createCombatantsFromTableSelection,
    parseCombatTableSourceSnapshot,
    previewCombatTableSelection,
    serializeCombatTableSourceSnapshot,
} from '../storage/table-source.js';

function table({
    id,
    name,
    columns,
    rows,
}) {
    return {
        id,
        owner: 'user',
        schemaVersion: 1,
        name,
        headers: columns.map(column => column.label),
        columns,
        rows,
        rowMeta: rows.map((_, index) => ({ id: `${id}:row:${index + 1}` })),
        rowStatuses: rows.map(() => 'normal'),
    };
}

function sourceTables() {
    const characters = table({
        id: 'memory.characters',
        name: '角色栏',
        columns: [
            { id: 'character_name', label: '角色名', type: 'string', primaryKey: true },
            { id: 'description', label: '外貌', type: 'string' },
        ],
        rows: [
            ['霍雨儿', '灰发'],
            ['测试对手', '黑发'],
        ],
    });
    const combatants = table({
        id: 'memory.combatants',
        name: '战斗角色栏',
        columns: [
            {
                id: 'character_name',
                label: '角色名',
                type: 'reference',
                primaryKey: true,
                references: {
                    tableId: 'memory.characters',
                    columnId: 'character_name',
                },
            },
            { id: 'faction', label: '阵营', type: 'string' },
            { id: 'mode', label: '战斗模式', type: 'string' },
            { id: 'hp', label: '当前 HP', type: 'number' },
            { id: 'max_hp', label: '最大 HP', type: 'number' },
            { id: 'attack_level', label: '攻击等级', type: 'number' },
            { id: 'defense_level', label: '防御等级', type: 'number' },
            { id: 'attack_power', label: '攻击力', type: 'number' },
            { id: 'defense_power', label: '防御力', type: 'number' },
            { id: 'speed', label: '速度', type: 'number' },
            { id: 'sanity', label: 'SP', type: 'number' },
            { id: 'statuses', label: '当前状态', type: 'string' },
        ],
        rows: [
            ['霍雨儿', '日月皇家魂导师学院', 'LC', '40', '40', '6', '5', '4', '3', '7', '10', '专注'],
            ['测试对手', '对手', 'LC', '35', '35', '5', '5', '3', '2', '5', '0', ''],
        ],
    });
    const skills = table({
        id: 'memory.skills',
        name: '技能栏',
        columns: [
            {
                id: 'character_name',
                label: '所属角色',
                type: 'reference',
                references: {
                    tableId: 'memory.combatants',
                    columnId: 'character_name',
                },
            },
            { id: 'skill_name', label: '技能名', type: 'string' },
            { id: 'skill_type', label: '技能类型', type: 'string' },
            { id: 'formula', label: '结算公式', type: 'string' },
            { id: 'cost', label: '消耗', type: 'string' },
            { id: 'effects', label: '技能效果', type: 'string' },
        ],
        rows: [
            ['霍雨儿', '灵魂冲击', '攻击', '(3+2*(+2))', 'SP:5', '精神冲击'],
            ['霍雨儿', '尚未接入的防御', '防御', '{+9}', '-', '当前应跳过'],
            ['测试对手', '试探攻击', '攻击', '{+1}{+1}', '-', '-'],
        ],
    });
    return [characters, combatants, skills];
}

function selection(tables = sourceTables()) {
    const combatants = tables.find(item => item.id === 'memory.combatants');
    return {
        combatantTableId: 'memory.combatants',
        skillTableId: 'memory.skills',
        selectedRecordIds: combatants.rowMeta.map(item => item.id),
    };
}

function ordinaryCharacterSelection(tables = sourceTables()) {
    const characters = tables.find(item => item.id === 'memory.characters');
    return {
        combatantTableId: 'memory.characters',
        skillTableId: 'memory.skills',
        combatantJoinColumnId: 'character_name',
        selectedRecordIds: characters.rowMeta.map(item => item.id),
    };
}

test('catalog detects canonical combat and skill mappings plus their foreign-key link', () => {
    const catalog = createCombatTableSourceCatalog(sourceTables());
    const combatants = catalog.tables.find(item => item.tableId === 'memory.combatants');
    const skills = catalog.tables.find(item => item.tableId === 'memory.skills');

    assert.equal(combatants.combatantMapping.name, 'character_name');
    assert.equal(combatants.combatantMapping.maxHp, 'max_hp');
    assert.equal(skills.skillMapping.owner, 'character_name');
    assert.equal(skills.skillMapping.formula, 'formula');
    assert.deepEqual(catalog.skillLinks[0], {
        combatantTableId: 'memory.combatants',
        skillTableId: 'memory.skills',
        combatantJoinColumnId: 'character_name',
        skillOwnerColumnId: 'character_name',
        relationStrength: 3,
    });
});

test('preview reports selectable rows and their related skill count without exposing row arrays', () => {
    const preview = previewCombatTableSelection(sourceTables(), selection());

    assert.deepEqual(
        preview.records.map(item => [item.label, item.skillCount, item.warnings]),
        [
            ['霍雨儿', 1, []],
            ['测试对手', 1, []],
        ],
    );
    assert.equal('row' in preview.records[0], false);
});

test('snapshot creates stable source identities and converts compact LC formulas', () => {
    const tables = sourceTables();
    const first = createCombatTableSourceSnapshot(tables, selection(tables));
    const second = createCombatTableSourceSnapshot(tables, selection(tables));

    assert.equal(first.format, COMBAT_TABLE_SOURCE_FORMAT);
    assert.deepEqual(
        first.combatants.map(item => item.id),
        second.combatants.map(item => item.id),
    );
    assert.equal(first.combatants[0].name, '霍雨儿');
    assert.equal(first.combatants[0].skills[0].formula, '{+2}{+2}');
    assert.equal(first.combatants[0].skills[0].basePower, 3);
    assert.equal(first.combatants[0].skills.length, 1);
    assert.deepEqual(first.combatants[0].sourceRef, {
        tableId: 'memory.combatants',
        recordId: 'memory.combatants:row:1',
    });
});

test('one-time selection materializes combatants without a provenance envelope', () => {
    const tables = sourceTables();
    const combatants = createCombatantsFromTableSelection(tables, selection(tables));

    assert.equal(Array.isArray(combatants), true);
    assert.equal(combatants.length, 2);
    assert.equal(combatants[0].name, '霍雨儿');
    assert.equal(Object.hasOwn(combatants, 'provenance'), false);
});

test('ordinary character rows receive editable one-time factions without requiring a combat table', () => {
    const tables = sourceTables();
    const defaulted = createCombatantsFromTableSelection(
        tables,
        ordinaryCharacterSelection(tables),
    );
    assert.deepEqual(defaulted.map(item => item.faction), ['我方', '敌方']);

    const selected = ordinaryCharacterSelection(tables);
    selected.factionAssignments = [
        { recordId: selected.selectedRecordIds[0], faction: '日月帝国' },
        { recordId: selected.selectedRecordIds[1], faction: '袭击者' },
    ];
    const overridden = createCombatantsFromTableSelection(tables, selected);
    assert.deepEqual(overridden.map(item => item.faction), ['日月帝国', '袭击者']);
    assert.equal(Object.hasOwn(overridden, 'factionAssignments'), false);
});

test('one-time faction assignments reject duplicate and unselected source records', () => {
    const tables = sourceTables();
    const selected = ordinaryCharacterSelection(tables);
    assert.throws(
        () => createCombatantsFromTableSelection(tables, {
            ...selected,
            factionAssignments: [
                { recordId: selected.selectedRecordIds[0], faction: '我方' },
                { recordId: selected.selectedRecordIds[0], faction: '敌方' },
            ],
        }),
        error => error?.code === 'COMBAT_SOURCE_FACTION_RECORD_DUPLICATE',
    );
    assert.throws(
        () => createCombatantsFromTableSelection(tables, {
            ...selected,
            factionAssignments: [
                { recordId: 'memory.characters:row:missing', faction: '敌方' },
            ],
        }),
        error => error?.code === 'COMBAT_SOURCE_FACTION_RECORD_INVALID',
    );
});

test('snapshot round-trip stays structured and rejects stale record selections', () => {
    const tables = sourceTables();
    const snapshot = createCombatTableSourceSnapshot(tables, selection(tables));
    const serialized = serializeCombatTableSourceSnapshot(snapshot);

    assert.deepEqual(parseCombatTableSourceSnapshot(serialized), snapshot);
    assert.equal(parseCombatTableSourceSnapshot('【战斗档案·旧格式】'), null);
    assert.throws(
        () => createCombatTableSourceSnapshot(tables, {
            ...selection(tables),
            selectedRecordIds: ['missing-record'],
        }),
        error => error?.code === 'COMBAT_SOURCE_RECORD_NOT_FOUND',
    );
});

test('snapshot fails closed for missing skills, unknown columns and unsupported modes', () => {
    const tables = sourceTables();
    tables[2].rows = [];
    tables[2].rowMeta = [];
    tables[2].rowStatuses = [];
    assert.throws(
        () => createCombatTableSourceSnapshot(tables, selection(tables)),
        error => error?.code === 'COMBAT_SOURCE_SKILLS_MISSING',
    );

    const unknownColumnTables = sourceTables();
    assert.throws(
        () => createCombatTableSourceSnapshot(unknownColumnTables, {
            ...selection(unknownColumnTables),
            combatantMapping: { name: 'not-a-column' },
        }),
        error => error?.code === 'COMBAT_SOURCE_MAPPING_COLUMN_UNKNOWN',
    );

    const unsupportedModeTables = sourceTables();
    unsupportedModeTables[1].rows[0][2] = 'DND';
    assert.throws(
        () => createCombatTableSourceSnapshot(
            unsupportedModeTables,
            selection(unsupportedModeTables),
        ),
        error => error?.code === 'COMBAT_SOURCE_MODE_UNSUPPORTED',
    );

    const unknownModeTables = sourceTables();
    unknownModeTables[1].rows[0][2] = '魂师体系';
    assert.throws(
        () => createCombatTableSourceSnapshot(
            unknownModeTables,
            selection(unknownModeTables),
        ),
        error => error?.code === 'COMBAT_SOURCE_MODE_UNKNOWN',
    );
});
