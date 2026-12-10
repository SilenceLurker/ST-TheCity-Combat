import {
    COMBAT_MODES,
    createCombatant,
    normalizeCombatMode,
} from '../engine/combatant.js';
import {
    COMBAT_SEED_LIMITS,
    parseLcCompactFormula,
} from '../engine/seed-parser.js';
import {
    assertCombatSafeNumber,
} from '../engine/numeric-safety.js';

export const COMBAT_TABLE_SOURCE_FORMAT = 'amily2.combat-table-source';
export const COMBAT_TABLE_SOURCE_SCHEMA_VERSION = 1;

const MAX_SOURCE_TABLES = 512;
const MAX_SELECTED_COMBATANTS = COMBAT_SEED_LIMITS.profileCount;
const MAX_SOURCE_SNAPSHOT_CHARS = COMBAT_SEED_LIMITS.totalInputChars;
const MAX_STATUS_COUNT = 256;
const MAX_MAPPING_KEYS = 64;
const EXECUTABLE_SKILL_TYPES = new Set([
    'attack',
    'offense',
    'offensive',
    'strike',
    '攻击',
    '进攻',
]);

const COMBATANT_FIELD_DEFINITIONS = Object.freeze([
    field('name', '角色名', true, ['name', '角色名', '角色', '人物名', '名称']),
    field('faction', '阵营', false, ['faction', '阵营', '阵营立场', '立场', '所属阵营']),
    field('mode', '战斗模式', false, ['mode', '模式', '战斗模式', '战斗体系', '体系']),
    field('hp', '当前 HP', false, ['hp', '当前hp', '生命值', '当前生命']),
    field('maxHp', '最大 HP', false, ['maxhp', '最大hp', '生命上限', '最大生命值']),
    field('attackLevel', '攻击等级', false, ['attacklevel', '攻击等级', '攻等']),
    field('defenseLevel', '防御等级', false, ['defenselevel', '防御等级', '防等']),
    field('attackPower', '攻击力', false, ['attackpower', '攻击力', '攻击威力']),
    field('defensePower', '防御力', false, ['defensepower', '防御力', '防御威力']),
    field('speed', '速度', false, ['speed', '速度', '行动速度']),
    field('sanity', 'SP / 理智', false, ['sanity', 'sp', '理智', '理智值', '精神值']),
    field('resource', '资源', false, ['resource', '资源', '资源值', '能量']),
    field('statuses', '当前状态', false, ['statuses', 'status', '当前状态', '状态']),
    field('notes', '备注', false, ['notes', 'note', '备注', '战斗备注']),
]);

const SKILL_FIELD_DEFINITIONS = Object.freeze([
    field('owner', '所属角色', true, ['owner', 'character', '角色', '所属角色', '持有者', '使用者']),
    field('name', '技能名', true, ['name', 'skillname', '技能名', '技能', '招式名']),
    field('type', '技能类型', false, ['type', 'skilltype', '类型', '技能类型']),
    field('formula', '结算公式', true, ['formula', '技能公式', '结算公式', '骰子', '硬币公式', '威力公式']),
    field('cost', '消耗', false, ['cost', '消耗', '技能消耗']),
    field('effects', '技能效果', false, ['effects', 'effect', '技能效果', '效果', '说明']),
]);

function field(key, label, required, aliases) {
    return Object.freeze({
        key,
        label,
        required,
        aliases: Object.freeze(aliases.map(normalizeSemanticKey)),
    });
}

export class CombatTableSourceError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'CombatTableSourceError';
        this.code = code;
        Object.assign(this, details);
    }
}

export function getCombatTableSourceFieldDefinitions() {
    return {
        combatant: COMBATANT_FIELD_DEFINITIONS.map(publicFieldDefinition),
        skill: SKILL_FIELD_DEFINITIONS.map(publicFieldDefinition),
    };
}

export function createCombatTableSourceCatalog(tables) {
    const sourceTables = normalizeSourceTables(tables);
    const catalogTables = sourceTables.map(table => {
        const combatantMapping = detectMapping(table, COMBATANT_FIELD_DEFINITIONS);
        const skillMapping = detectMapping(table, SKILL_FIELD_DEFINITIONS);
        return {
            tableId: table.id,
            name: table.name,
            schemaVersion: table.schemaVersion,
            rowCount: table.rows.length,
            columns: table.columns.map(publicColumn),
            combatantMapping,
            skillMapping,
            combatantScore: mappingScore(combatantMapping, COMBATANT_FIELD_DEFINITIONS),
            skillScore: mappingScore(skillMapping, SKILL_FIELD_DEFINITIONS),
        };
    });

    const skillLinks = [];
    for (const combatantTable of sourceTables) {
        const combatantMapping = detectMapping(combatantTable, COMBATANT_FIELD_DEFINITIONS);
        if (!combatantMapping.name) continue;
        for (const skillTable of sourceTables) {
            if (skillTable.id === combatantTable.id) continue;
            const skillMapping = detectMapping(skillTable, SKILL_FIELD_DEFINITIONS);
            if (!skillMapping.name || !skillMapping.formula || !skillMapping.owner) continue;
            const link = resolveSkillLink({
                combatantTable,
                combatantMapping,
                skillTable,
                skillMapping,
            });
            if (!link) continue;
            skillLinks.push({
                combatantTableId: combatantTable.id,
                skillTableId: skillTable.id,
                combatantJoinColumnId: link.combatantJoinColumnId,
                skillOwnerColumnId: skillMapping.owner,
                relationStrength: link.relationStrength,
            });
        }
    }
    skillLinks.sort((left, right) => (
        right.relationStrength - left.relationStrength
        || left.skillTableId.localeCompare(right.skillTableId)
    ));

    return {
        format: 'amily2.combat-table-catalog',
        schemaVersion: 1,
        fields: getCombatTableSourceFieldDefinitions(),
        tables: catalogTables,
        skillLinks,
    };
}

export function previewCombatTableSelection(tables, selection) {
    const resolved = resolveSelection(tables, selection, { requireSelectedRecords: false });
    const skillIndex = buildSkillIndex(resolved);
    return {
        format: 'amily2.combat-table-preview',
        schemaVersion: 1,
        selection: resolved.publicSelection,
        records: resolved.combatantTable.rows.map((row, rowIndex) => {
            const recordId = resolved.combatantTable.rowMeta[rowIndex].id;
            const values = rowValues(resolved.combatantTable, row);
            const name = mappedText(values, resolved.combatantMapping.name);
            const faction = mappedText(values, resolved.combatantMapping.faction);
            const joinValue = mappedText(values, resolved.combatantJoinColumnId);
            const skills = skillIndex.get(joinValue) || [];
            const warnings = [];
            if (!name) warnings.push('缺少角色名');
            if (!joinValue && resolved.skillTable) warnings.push('缺少技能关联值');
            if (resolved.skillTable && skills.length === 0) warnings.push('没有关联技能');
            return {
                recordId,
                label: name || `第 ${rowIndex + 1} 行`,
                faction,
                skillCount: skills.length,
                warnings,
            };
        }),
    };
}

/**
 * Materialize the selected source rows into detached engine combatants.
 *
 * Field mappings and source-table identities are initialization inputs only:
 * callers can put the returned combatants into a temporary workspace without
 * persisting a mapping/provenance snapshot.
 */
export function createCombatantsFromTableSelection(tables, selection) {
    const resolved = resolveSelection(tables, selection, { requireSelectedRecords: true });
    return buildSelectedCombatants(resolved);
}

/**
 * Legacy export retained for old integrations that explicitly requested a
 * portable source snapshot. The authoritative battle lifecycle no longer uses
 * or persists this envelope.
 */
export function createCombatTableSourceSnapshot(tables, selection) {
    const resolved = resolveSelection(tables, selection, { requireSelectedRecords: true });
    const normalizedCombatants = buildSelectedCombatants(resolved);
    const snapshot = {
        format: COMBAT_TABLE_SOURCE_FORMAT,
        schemaVersion: COMBAT_TABLE_SOURCE_SCHEMA_VERSION,
        kind: 'table-selection',
        combatants: normalizedCombatants,
        provenance: {
            combatantTable: {
                tableId: resolved.combatantTable.id,
                schemaVersion: resolved.combatantTable.schemaVersion,
            },
            skillTable: resolved.skillTable
                ? {
                    tableId: resolved.skillTable.id,
                    schemaVersion: resolved.skillTable.schemaVersion,
                }
                : null,
            selectedRecordIds: resolved.selectedRecords.map(item => item.recordId),
            combatantMapping: { ...resolved.combatantMapping },
            skillMapping: { ...resolved.skillMapping },
            combatantJoinColumnId: resolved.combatantJoinColumnId,
        },
    };
    assertSourceSnapshotSize(snapshot);
    return snapshot;
}

function buildSelectedCombatants(resolved) {
    const skillIndex = buildSkillIndex(resolved);
    const combatants = resolved.selectedRecords.map((selected, selectedIndex) => {
        const values = rowValues(resolved.combatantTable, selected.row);
        const name = requiredMappedText(
            values,
            resolved.combatantMapping.name,
            `参战行 ${selected.rowIndex + 1} 的角色名`,
        );
        const joinValue = requiredMappedText(
            values,
            resolved.combatantJoinColumnId,
            `角色“${name}”的技能关联值`,
        );
        const sourceSkills = skillIndex.get(joinValue) || [];
        if (sourceSkills.length === 0) {
            throw sourceError(
                'COMBAT_SOURCE_SKILLS_MISSING',
                `角色“${name}”没有可用于战斗的关联技能。`,
                { recordId: selected.recordId },
            );
        }
        const mode = normalizeSourceMode(
            mappedText(values, resolved.combatantMapping.mode),
            name,
        );
        const hp = mappedInteger(values, resolved.combatantMapping.hp, 10, `${name} HP`);
        const maxHp = mappedInteger(
            values,
            resolved.combatantMapping.maxHp,
            hp,
            `${name} 最大HP`,
        );
        const sanity = mappedInteger(
            values,
            resolved.combatantMapping.sanity,
            0,
            `${name} SP`,
        );
        const sourceResource = mappedText(values, resolved.combatantMapping.resource);
        const actorId = createSourceActorId(
            resolved.combatantTable.id,
            selected.recordId,
            selectedIndex + 1,
        );
        const combatant = createCombatant({
            id: actorId,
            name,
            faction: resolved.factionAssignments.get(selected.recordId)
                || mappedText(values, resolved.combatantMapping.faction)
                || defaultFactionForSelectionIndex(selectedIndex),
            mode,
            hp,
            maxHp,
            attackLevel: mappedInteger(
                values,
                resolved.combatantMapping.attackLevel,
                1,
                `${name} 攻击等级`,
            ),
            defenseLevel: mappedInteger(
                values,
                resolved.combatantMapping.defenseLevel,
                1,
                `${name} 防御等级`,
            ),
            attackPower: mappedInteger(
                values,
                resolved.combatantMapping.attackPower,
                0,
                `${name} 攻击力`,
            ),
            defensePower: mappedInteger(
                values,
                resolved.combatantMapping.defensePower,
                0,
                `${name} 防御力`,
            ),
            speed: mappedInteger(
                values,
                resolved.combatantMapping.speed,
                0,
                `${name} 速度`,
            ),
            sanity,
            resource: mode === COMBAT_MODES.LC
                ? `SP:${sanity}`
                : (sourceResource || '-'),
            statuses: mappedText(values, resolved.combatantMapping.statuses),
            notes: mappedText(values, resolved.combatantMapping.notes),
            skills: sourceSkills.map(item => item.skill),
        });
        return {
            ...combatant,
            sourceRef: Object.freeze({
                tableId: resolved.combatantTable.id,
                recordId: selected.recordId,
            }),
        };
    });

    return normalizeStructuredCombatants(combatants);
}

export function serializeCombatTableSourceSnapshot(snapshot) {
    const normalized = normalizeCombatTableSourceSnapshot(snapshot);
    const serialized = JSON.stringify(normalized);
    if (serialized.length > MAX_SOURCE_SNAPSHOT_CHARS) {
        throw sourceError(
            'COMBAT_SOURCE_SNAPSHOT_TOO_LARGE',
            `结构化战斗来源不能超过 ${MAX_SOURCE_SNAPSHOT_CHARS} 个字符。`,
        );
    }
    return serialized;
}

export function parseCombatTableSourceSnapshot(value) {
    const source = String(value ?? '').trim();
    if (!source.startsWith('{')) return null;
    let parsed;
    try {
        parsed = JSON.parse(source);
    } catch {
        return null;
    }
    if (parsed?.format !== COMBAT_TABLE_SOURCE_FORMAT) return null;
    return normalizeCombatTableSourceSnapshot(parsed);
}

export function normalizeCombatTableSourceSnapshot(snapshot) {
    if (!isPlainObject(snapshot)
        || snapshot.format !== COMBAT_TABLE_SOURCE_FORMAT
        || snapshot.schemaVersion !== COMBAT_TABLE_SOURCE_SCHEMA_VERSION
        || snapshot.kind !== 'table-selection') {
        throw sourceError(
            'COMBAT_SOURCE_SNAPSHOT_INVALID',
            '结构化战斗来源格式或版本无效。',
        );
    }
    const combatants = normalizeStructuredCombatants(snapshot.combatants);
    const provenance = normalizeProvenance(snapshot.provenance);
    const normalized = {
        format: COMBAT_TABLE_SOURCE_FORMAT,
        schemaVersion: COMBAT_TABLE_SOURCE_SCHEMA_VERSION,
        kind: 'table-selection',
        combatants,
        provenance,
    };
    assertSourceSnapshotSize(normalized);
    return normalized;
}

export function normalizeStructuredCombatants(input) {
    if (!Array.isArray(input) || input.length === 0 || input.length > MAX_SELECTED_COMBATANTS) {
        throw sourceError(
            'COMBAT_SOURCE_COMBATANT_COUNT_INVALID',
            `结构化战斗必须包含 1 至 ${MAX_SELECTED_COMBATANTS} 名角色。`,
        );
    }
    const actorIds = new Set();
    return input.map((source, index) => {
        if (!isPlainObject(source)) {
            throw sourceError(
                'COMBAT_SOURCE_COMBATANT_INVALID',
                `结构化参战者 ${index + 1} 必须是对象。`,
            );
        }
        const id = boundedText(source.id, `参战者 ${index + 1} ID`, 256);
        if (actorIds.has(id)) {
            throw sourceError(
                'COMBAT_DUPLICATE_ACTOR_ID',
                `结构化参战者 ID 重复：${id}。`,
            );
        }
        actorIds.add(id);
        const name = boundedText(
            source.name,
            `参战者 ${index + 1} 名称`,
            COMBAT_SEED_LIMITS.profileNameChars,
        );
        const mode = normalizeSourceMode(source.mode, name);
        const hp = safeInteger(source.hp, `${name} HP`);
        const maxHp = safeInteger(source.maxHp, `${name} 最大HP`);
        const attackLevel = safeInteger(source.attackLevel, `${name} 攻击等级`);
        const defenseLevel = safeInteger(source.defenseLevel, `${name} 防御等级`);
        const attackPower = safeInteger(source.attackPower, `${name} 攻击力`);
        const defensePower = safeInteger(source.defensePower, `${name} 防御力`);
        const speed = safeInteger(source.speed, `${name} 速度`);
        const sanity = safeInteger(source.sanity ?? 0, `${name} SP`);
        const skills = normalizeStructuredSkills(source.skills, name);
        const resource = normalizeStoredResource(source.resource);
        const statuses = normalizeStoredStatuses(source.statuses, name);
        const normalized = createCombatant({
            id,
            name,
            faction: boundedText(
                source.faction || '中立',
                `${name} 阵营`,
                COMBAT_SEED_LIMITS.fieldValueChars,
            ),
            mode,
            hp,
            maxHp,
            attackLevel,
            defenseLevel,
            attackPower,
            defensePower,
            speed,
            sanity,
            resource,
            statuses,
            notes: optionalBoundedText(
                source.notes,
                `${name} 备注`,
                COMBAT_SEED_LIMITS.fieldValueChars,
            ),
            skills,
        });
        return {
            ...normalized,
            sourceRef: normalizeSourceRef(source.sourceRef, index),
        };
    });
}

function resolveSelection(tables, selection, { requireSelectedRecords }) {
    const sourceTables = normalizeSourceTables(tables);
    if (!isPlainObject(selection)) {
        throw sourceError('COMBAT_SOURCE_SELECTION_INVALID', '战斗表格选择必须是对象。');
    }
    const combatantTable = requireTable(sourceTables, selection.combatantTableId, '角色');
    const detectedCombatantMapping = detectMapping(
        combatantTable,
        COMBATANT_FIELD_DEFINITIONS,
    );
    const combatantMapping = normalizeMapping(
        combatantTable,
        selection.combatantMapping,
        detectedCombatantMapping,
        COMBATANT_FIELD_DEFINITIONS,
    );
    const skillTable = selection.skillTableId
        ? requireTable(sourceTables, selection.skillTableId, '技能')
        : null;
    const detectedSkillMapping = skillTable
        ? detectMapping(skillTable, SKILL_FIELD_DEFINITIONS)
        : emptyMapping(SKILL_FIELD_DEFINITIONS);
    const skillMapping = skillTable
        ? normalizeMapping(
            skillTable,
            selection.skillMapping,
            detectedSkillMapping,
            SKILL_FIELD_DEFINITIONS,
        )
        : detectedSkillMapping;
    if (!skillTable) {
        throw sourceError(
            'COMBAT_SOURCE_SKILL_TABLE_REQUIRED',
            '当前结构化战斗需要选择一张技能数据表。',
        );
    }

    const link = resolveSkillLink({
        combatantTable,
        combatantMapping,
        skillTable,
        skillMapping,
        requestedJoinColumnId: selection.combatantJoinColumnId,
    });
    if (!link) {
        throw sourceError(
            'COMBAT_SOURCE_SKILL_RELATION_INVALID',
            '无法确定角色表与技能表的关联列，请在字段映射中指定。',
        );
    }

    const selectedRecordIds = normalizeSelectedRecordIds(
        selection.selectedRecordIds,
        requireSelectedRecords,
    );
    const selectedSet = new Set(selectedRecordIds);
    const selectedRecords = combatantTable.rows
        .map((row, rowIndex) => ({
            row,
            rowIndex,
            recordId: combatantTable.rowMeta[rowIndex].id,
        }))
        .filter(item => selectedSet.has(item.recordId));
    if (requireSelectedRecords && selectedRecords.length !== selectedRecordIds.length) {
        throw sourceError(
            'COMBAT_SOURCE_RECORD_NOT_FOUND',
            '至少一个所选角色行已不存在，请刷新数据源后重试。',
        );
    }
    const factionAssignments = normalizeFactionAssignments(
        selection.factionAssignments,
        selectedRecordIds,
    );

    return {
        combatantTable,
        combatantMapping,
        skillTable,
        skillMapping,
        combatantJoinColumnId: link.combatantJoinColumnId,
        selectedRecords,
        factionAssignments,
        publicSelection: {
            combatantTableId: combatantTable.id,
            skillTableId: skillTable.id,
            combatantMapping: { ...combatantMapping },
            skillMapping: { ...skillMapping },
            combatantJoinColumnId: link.combatantJoinColumnId,
            selectedRecordIds,
            factionAssignments: [...factionAssignments].map(([recordId, faction]) => ({
                recordId,
                faction,
            })),
        },
    };
}

function buildSkillIndex(resolved) {
    const skillIndex = new Map();
    if (!resolved.skillTable) return skillIndex;
    resolved.skillTable.rows.forEach((row, rowIndex) => {
        const values = rowValues(resolved.skillTable, row);
        const owner = mappedText(values, resolved.skillMapping.owner);
        if (!owner) return;
        try {
            const skill = normalizeSkillFromRow(
                resolved.skillTable,
                rowIndex,
                values,
                resolved.skillMapping,
            );
            const items = skillIndex.get(owner) || [];
            items.push({ skill, recordId: resolved.skillTable.rowMeta[rowIndex].id });
            skillIndex.set(owner, items);
        } catch (error) {
            if ([
                'COMBAT_SOURCE_SKILL_INCOMPLETE',
                'COMBAT_SOURCE_SKILL_UNSUPPORTED',
            ].includes(error?.code)) return;
            throw error;
        }
    });
    return skillIndex;
}

function normalizeSkillFromRow(table, rowIndex, values, mapping) {
    const recordId = table.rowMeta[rowIndex].id;
    const name = mappedText(values, mapping.name);
    const formula = mappedText(values, mapping.formula);
    if (!name || !formula) {
        throw sourceError(
            'COMBAT_SOURCE_SKILL_INCOMPLETE',
            `技能表第 ${rowIndex + 1} 行缺少技能名或结算公式。`,
            { recordId },
        );
    }
    const sourceType = mappedText(values, mapping.type) || '攻击';
    if (!EXECUTABLE_SKILL_TYPES.has(sourceType.trim().toLowerCase())) {
        throw sourceError(
            'COMBAT_SOURCE_SKILL_UNSUPPORTED',
            `技能表第 ${rowIndex + 1} 行的类型“${sourceType}”当前不能由完整回合控制器执行。`,
            { recordId },
        );
    }
    const compact = parseLcCompactFormula(formula);
    return {
        id: createSourceSkillId(table.id, recordId),
        name: boundedText(name, '技能名', COMBAT_SEED_LIMITS.skillNameChars),
        type: optionalBoundedText(
            sourceType,
            `${name} 类型`,
            COMBAT_SEED_LIMITS.skillTypeChars,
        ) || '攻击',
        formula: boundedText(
            compact?.formula ?? formula,
            `${name} 公式`,
            COMBAT_SEED_LIMITS.skillFormulaChars,
        ),
        ...(compact ? { basePower: compact.basePower } : {}),
        cost: optionalBoundedText(
            mappedText(values, mapping.cost) || '-',
            `${name} 消耗`,
            COMBAT_SEED_LIMITS.skillCostChars,
        ) || '-',
        effects: optionalBoundedText(
            mappedText(values, mapping.effects) || '-',
            `${name} 效果`,
            COMBAT_SEED_LIMITS.skillEffectsChars,
        ) || '-',
    };
}

function normalizeStructuredSkills(input, ownerName) {
    if (!Array.isArray(input)
        || input.length === 0
        || input.length > COMBAT_SEED_LIMITS.skillsPerProfile) {
        throw sourceError(
            'COMBAT_SOURCE_SKILLS_INVALID',
            `角色“${ownerName}”必须包含 1 至 ${COMBAT_SEED_LIMITS.skillsPerProfile} 个技能。`,
        );
    }
    const ids = new Set();
    return input.map((skill, index) => {
        if (!isPlainObject(skill)) {
            throw sourceError(
                'COMBAT_SOURCE_SKILL_INVALID',
                `角色“${ownerName}”的技能 ${index + 1} 必须是对象。`,
            );
        }
        const id = boundedText(skill.id, `${ownerName} 技能 ID`, 256);
        if (ids.has(id)) {
            throw sourceError(
                'COMBAT_SOURCE_SKILL_DUPLICATE',
                `角色“${ownerName}”包含重复技能 ID：${id}。`,
            );
        }
        ids.add(id);
        const name = boundedText(
            skill.name,
            `${ownerName} 技能名`,
            COMBAT_SEED_LIMITS.skillNameChars,
        );
        const formula = boundedText(
            skill.formula,
            `${name} 公式`,
            COMBAT_SEED_LIMITS.skillFormulaChars,
        );
        const compact = parseLcCompactFormula(formula);
        const basePower = skill.basePower === undefined
            ? compact?.basePower
            : assertCombatSafeNumber(Number(skill.basePower), `${name} 基础威力`);
        const sourceType = optionalBoundedText(
            skill.type || '攻击',
            `${name} 类型`,
            COMBAT_SEED_LIMITS.skillTypeChars,
        ) || '攻击';
        if (!EXECUTABLE_SKILL_TYPES.has(sourceType.trim().toLowerCase())) {
            throw sourceError(
                'COMBAT_SOURCE_SKILL_UNSUPPORTED',
                `角色“${ownerName}”的技能“${name}”当前不能由完整回合控制器执行。`,
            );
        }
        return {
            id,
            name,
            type: sourceType,
            formula: compact?.formula ?? formula,
            ...(basePower === undefined ? {} : { basePower }),
            cost: optionalBoundedText(
                skill.cost || '-',
                `${name} 消耗`,
                COMBAT_SEED_LIMITS.skillCostChars,
            ) || '-',
            effects: optionalBoundedText(
                skill.effects || '-',
                `${name} 效果`,
                COMBAT_SEED_LIMITS.skillEffectsChars,
            ) || '-',
        };
    });
}

function normalizeSourceTables(tables) {
    if (!Array.isArray(tables) || tables.length > MAX_SOURCE_TABLES) {
        throw sourceError(
            'COMBAT_SOURCE_TABLES_INVALID',
            '用户表格目录无效或超过可处理上限。',
        );
    }
    return tables.map((table, tableIndex) => {
        if (!isPlainObject(table)
            || typeof table.id !== 'string'
            || typeof table.name !== 'string'
            || table.owner !== 'user'
            || !Array.isArray(table.columns)
            || !Array.isArray(table.rows)
            || !Array.isArray(table.rowMeta)
            || table.rows.length !== table.rowMeta.length
            || table.rows.some(row => !Array.isArray(row) || row.length !== table.columns.length)) {
            throw sourceError(
                'COMBAT_SOURCE_TABLE_INVALID',
                `用户表格目录中的第 ${tableIndex + 1} 张表结构无效。`,
            );
        }
        const columnIds = new Set();
        for (const column of table.columns) {
            if (!isPlainObject(column)
                || typeof column.id !== 'string'
                || typeof column.label !== 'string'
                || columnIds.has(column.id)) {
                throw sourceError(
                    'COMBAT_SOURCE_TABLE_INVALID',
                    `用户表“${table.name}”包含无效或重复的列 ID。`,
                );
            }
            columnIds.add(column.id);
        }
        const recordIds = new Set();
        for (const meta of table.rowMeta) {
            const recordId = String(meta?.id ?? '');
            if (!recordId || recordIds.has(recordId)) {
                throw sourceError(
                    'COMBAT_SOURCE_TABLE_INVALID',
                    `用户表“${table.name}”包含无效或重复的记录 ID。`,
                );
            }
            recordIds.add(recordId);
        }
        return table;
    });
}

function resolveSkillLink({
    combatantTable,
    combatantMapping,
    skillTable,
    skillMapping,
    requestedJoinColumnId,
}) {
    const ownerColumn = columnById(skillTable, skillMapping.owner);
    if (!ownerColumn) return null;
    if (requestedJoinColumnId) {
        const requested = columnById(combatantTable, requestedJoinColumnId);
        if (!requested) return null;
        return {
            combatantJoinColumnId: requested.id,
            relationStrength: relationStrength(requested, ownerColumn, combatantTable),
        };
    }
    if (ownerColumn.references?.tableId === combatantTable.id
        && columnById(combatantTable, ownerColumn.references.columnId)) {
        return {
            combatantJoinColumnId: ownerColumn.references.columnId,
            relationStrength: 3,
        };
    }
    const sharedReference = combatantTable.columns.find(column => (
        column.references
        && ownerColumn.references
        && column.references.tableId === ownerColumn.references.tableId
        && column.references.columnId === ownerColumn.references.columnId
    ));
    if (sharedReference) {
        return {
            combatantJoinColumnId: sharedReference.id,
            relationStrength: 2,
        };
    }
    if (combatantMapping.name) {
        return {
            combatantJoinColumnId: combatantMapping.name,
            relationStrength: 1,
        };
    }
    return null;
}

function relationStrength(combatantColumn, ownerColumn, combatantTable) {
    if (ownerColumn.references?.tableId === combatantTable.id
        && ownerColumn.references?.columnId === combatantColumn.id) return 3;
    if (combatantColumn.references && ownerColumn.references
        && combatantColumn.references.tableId === ownerColumn.references.tableId
        && combatantColumn.references.columnId === ownerColumn.references.columnId) return 2;
    return 1;
}

function detectMapping(table, definitions) {
    const used = new Set();
    return Object.fromEntries(definitions.map(definition => {
        const match = table.columns.find(column => (
            !used.has(column.id)
            && definition.aliases.some(alias => (
                normalizeSemanticKey(column.id) === alias
                || normalizeSemanticKey(column.label) === alias
                || normalizeSemanticKey(column.id).endsWith(alias)
            ))
        ));
        if (match) used.add(match.id);
        return [definition.key, match?.id || null];
    }));
}

function normalizeMapping(table, requested, detected, definitions) {
    if (requested !== undefined && !isPlainObject(requested)) {
        throw sourceError('COMBAT_SOURCE_MAPPING_INVALID', '字段映射必须是对象。');
    }
    if (requested && Object.keys(requested).length > MAX_MAPPING_KEYS) {
        throw sourceError('COMBAT_SOURCE_MAPPING_INVALID', '字段映射项目过多。');
    }
    const mapping = {};
    for (const definition of definitions) {
        const requestedId = requested?.[definition.key];
        const columnId = requestedId === undefined
            ? detected[definition.key]
            : (requestedId || null);
        if (columnId !== null && !columnById(table, columnId)) {
            throw sourceError(
                'COMBAT_SOURCE_MAPPING_COLUMN_UNKNOWN',
                `表“${table.name}”不存在映射列“${String(columnId)}”。`,
            );
        }
        if (definition.required && !columnId) {
            throw sourceError(
                'COMBAT_SOURCE_MAPPING_REQUIRED',
                `表“${table.name}”必须映射“${definition.label}”列。`,
                { field: definition.key },
            );
        }
        mapping[definition.key] = columnId;
    }
    return mapping;
}

function emptyMapping(definitions) {
    return Object.fromEntries(definitions.map(definition => [definition.key, null]));
}

function mappingScore(mapping, definitions) {
    return definitions.reduce((score, definition) => (
        score + (mapping[definition.key] ? (definition.required ? 5 : 1) : 0)
    ), 0);
}

function normalizeSelectedRecordIds(value, required) {
    if (value === undefined && !required) return [];
    if (!Array.isArray(value)
        || (required && value.length === 0)
        || value.length > MAX_SELECTED_COMBATANTS) {
        throw sourceError(
            'COMBAT_SOURCE_SELECTION_COUNT_INVALID',
            `请选择 1 至 ${MAX_SELECTED_COMBATANTS} 名参战角色。`,
        );
    }
    const ids = value.map(item => String(item ?? '').trim());
    if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
        throw sourceError(
            'COMBAT_SOURCE_SELECTION_INVALID',
            '参战角色选择包含空值或重复记录。',
        );
    }
    return ids;
}

function normalizeFactionAssignments(value, selectedRecordIds) {
    if (value === undefined) return new Map();
    if (!Array.isArray(value) || value.length > MAX_SELECTED_COMBATANTS) {
        throw sourceError(
            'COMBAT_SOURCE_FACTION_ASSIGNMENTS_INVALID',
            `阵营分配必须是至多 ${MAX_SELECTED_COMBATANTS} 项的数组。`,
        );
    }
    const selectedSet = new Set(selectedRecordIds);
    const assignments = new Map();
    for (const [index, item] of value.entries()) {
        if (!isPlainObject(item)) {
            throw sourceError(
                'COMBAT_SOURCE_FACTION_ASSIGNMENTS_INVALID',
                `阵营分配第 ${index + 1} 项必须是对象。`,
            );
        }
        const recordId = String(item.recordId ?? '').trim();
        if (!recordId || !selectedSet.has(recordId)) {
            throw sourceError(
                'COMBAT_SOURCE_FACTION_RECORD_INVALID',
                '阵营分配只能引用本次已选择的角色记录。',
                { recordId },
            );
        }
        if (assignments.has(recordId)) {
            throw sourceError(
                'COMBAT_SOURCE_FACTION_RECORD_DUPLICATE',
                `角色记录“${recordId}”存在重复阵营分配。`,
                { recordId },
            );
        }
        assignments.set(
            recordId,
            boundedText(
                item.faction,
                `阵营分配 ${index + 1}`,
                COMBAT_SEED_LIMITS.fieldValueChars,
            ),
        );
    }
    return assignments;
}

function defaultFactionForSelectionIndex(index) {
    return index === 0 ? '我方' : '敌方';
}

function normalizeProvenance(value) {
    if (!isPlainObject(value)
        || !isPlainObject(value.combatantTable)
        || typeof value.combatantTable.tableId !== 'string'
        || !Array.isArray(value.selectedRecordIds)
        || !isPlainObject(value.combatantMapping)
        || !isPlainObject(value.skillMapping)
        || typeof value.combatantJoinColumnId !== 'string') {
        throw sourceError(
            'COMBAT_SOURCE_PROVENANCE_INVALID',
            '结构化战斗来源的表格溯源信息无效。',
        );
    }
    return JSON.parse(JSON.stringify(value));
}

function normalizeSourceRef(value, index) {
    if (!isPlainObject(value)
        || typeof value.tableId !== 'string'
        || typeof value.recordId !== 'string') {
        throw sourceError(
            'COMBAT_SOURCE_REFERENCE_INVALID',
            `结构化参战者 ${index + 1} 缺少来源记录标识。`,
        );
    }
    return {
        tableId: boundedText(value.tableId, '来源表 ID', 1024),
        recordId: boundedText(value.recordId, '来源记录 ID', 1024),
    };
}

function normalizeSourceMode(value, name) {
    const source = String(value ?? '').trim();
    const normalizedKey = source.toLowerCase();
    const recognized = new Set([
        '',
        'lor',
        '图书馆',
        'lc',
        'limbus',
        '边狱',
        'dnd',
        'd&d',
    ]);
    if (!recognized.has(normalizedKey)) {
        throw sourceError(
            'COMBAT_SOURCE_MODE_UNKNOWN',
            `角色“${name}”的战斗模式无法识别：${source}。请使用 LC 或 LoR。`,
        );
    }
    const mode = normalizeCombatMode(source, COMBAT_MODES.LC);
    if (mode !== COMBAT_MODES.LOR && mode !== COMBAT_MODES.LC) {
        throw sourceError(
            'COMBAT_SOURCE_MODE_UNSUPPORTED',
            `角色“${name}”使用当前未开放的战斗模式：${String(value)}。`,
        );
    }
    return mode;
}

function normalizeStoredResource(value) {
    if (isPlainObject(value)) {
        if (typeof value.raw === 'string' && value.raw.trim()) return value.raw;
        if (typeof value.type === 'string' && Number.isFinite(Number(value.value))) {
            return `${value.type}:${Number(value.value)}`;
        }
        if (typeof value.type === 'string') return value.type;
    }
    return optionalBoundedText(value, '资源', COMBAT_SEED_LIMITS.fieldValueChars) || '-';
}

function normalizeStoredStatuses(value, ownerName) {
    const statuses = Array.isArray(value)
        ? value.map(item => String(item).trim()).filter(Boolean)
        : String(value ?? '').split(/[，,]/u).map(item => item.trim()).filter(Boolean);
    if (statuses.length > MAX_STATUS_COUNT) {
        throw sourceError(
            'COMBAT_SOURCE_STATUSES_TOO_MANY',
            `角色“${ownerName}”的状态条目超过 ${MAX_STATUS_COUNT} 项。`,
        );
    }
    statuses.forEach(status => boundedText(
        status,
        `${ownerName} 状态`,
        COMBAT_SEED_LIMITS.fieldValueChars,
    ));
    return statuses;
}

function normalizeSemanticKey(value) {
    return String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/[\s_.:：/\\()[\]{}<>《》【】\-]+/gu, '');
}

function publicFieldDefinition(definition) {
    return {
        key: definition.key,
        label: definition.label,
        required: definition.required,
    };
}

function publicColumn(column) {
    return {
        id: column.id,
        label: column.label,
        type: column.type || 'string',
        ...(column.primaryKey ? { primaryKey: true } : {}),
        ...(column.unique ? { unique: true } : {}),
        ...(column.references ? { references: { ...column.references } } : {}),
    };
}

function rowValues(table, row) {
    return Object.fromEntries(table.columns.map((column, index) => [
        column.id,
        String(row[index] ?? ''),
    ]));
}

function mappedText(values, columnId) {
    return columnId ? String(values[columnId] ?? '').trim() : '';
}

function requiredMappedText(values, columnId, label) {
    const value = mappedText(values, columnId);
    if (!value) {
        throw sourceError(
            'COMBAT_SOURCE_REQUIRED_VALUE_MISSING',
            `${label}不能为空。`,
        );
    }
    return value;
}

function mappedInteger(values, columnId, fallback, label) {
    if (!columnId) return fallback;
    const source = mappedText(values, columnId);
    if (!source) return fallback;
    if (!/^[+-]?\d+$/u.test(source)) {
        throw sourceError(
            'COMBAT_SOURCE_NUMERIC_INVALID',
            `${label}必须是整数，当前值为“${source}”。`,
        );
    }
    return safeInteger(Number(source), label);
}

function safeInteger(value, label) {
    const numeric = assertCombatSafeNumber(Number(value), label);
    if (!Number.isSafeInteger(numeric)) {
        throw sourceError(
            'COMBAT_SOURCE_NUMERIC_INVALID',
            `${label}必须是安全整数。`,
        );
    }
    return numeric;
}

function boundedText(value, label, maxLength) {
    if (typeof value !== 'string') {
        throw sourceError('COMBAT_SOURCE_TEXT_INVALID', `${label}必须是字符串。`);
    }
    const normalized = value.trim();
    if (!normalized || normalized.length > maxLength) {
        throw sourceError(
            'COMBAT_SOURCE_TEXT_INVALID',
            `${label}长度必须为 1 至 ${maxLength} 个字符。`,
        );
    }
    return normalized;
}

function optionalBoundedText(value, label, maxLength) {
    if (value === undefined || value === null || value === '') return '';
    return boundedText(String(value), label, maxLength);
}

function createSourceActorId(tableId, recordId, instance) {
    return `table-actor:${stableHash(`${tableId}\u0000${recordId}`)}:${instance}`;
}

function createSourceSkillId(tableId, recordId) {
    return `table-skill:${stableHash(`${tableId}\u0000${recordId}`)}`;
}

function stableHash(value) {
    let hash = 0xcbf29ce484222325n;
    for (const character of String(value)) {
        hash ^= BigInt(character.codePointAt(0));
        hash = BigInt.asUintN(64, hash * 0x100000001b3n);
    }
    return hash.toString(36);
}

function requireTable(tables, tableId, label) {
    const normalizedId = String(tableId ?? '');
    const table = tables.find(item => item.id === normalizedId);
    if (!table) {
        throw sourceError(
            'COMBAT_SOURCE_TABLE_NOT_FOUND',
            `${label}数据表已不存在，请刷新后重试。`,
        );
    }
    return table;
}

function columnById(table, columnId) {
    return table?.columns.find(column => column.id === columnId) || null;
}

function assertSourceSnapshotSize(snapshot) {
    let serialized;
    try {
        serialized = JSON.stringify(snapshot);
    } catch {
        throw sourceError(
            'COMBAT_SOURCE_SNAPSHOT_INVALID',
            '结构化战斗来源无法序列化。',
        );
    }
    if (serialized.length > MAX_SOURCE_SNAPSHOT_CHARS) {
        throw sourceError(
            'COMBAT_SOURCE_SNAPSHOT_TOO_LARGE',
            `结构化战斗来源不能超过 ${MAX_SOURCE_SNAPSHOT_CHARS} 个字符。`,
        );
    }
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function sourceError(code, message, details = {}) {
    return new CombatTableSourceError(code, message, details);
}
