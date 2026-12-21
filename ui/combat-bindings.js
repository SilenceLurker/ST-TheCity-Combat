import { slotOptions, previewActor, renderLorControls } from './lor-controls.js';
import { isMassPage } from '../engine/lor-mass.js';
import { isUsableSpeedDie } from '../engine/lor-speed.js';
import { getEffectivePageCost } from '../engine/lor-deck.js';
import { t } from '../i18n/index.js';
import { combatServiceAdapter } from './combat-service-adapter.js';
import { SeededRandom } from '../engine/random.js';
import { autoAssignNonPlayerSlots, deriveSimpleCombatChains } from './combat-chain-derivation.js';
import { getLorebookBridge } from './lorebook-bridge-client.js';
import { buildCombatantFromLoadout } from '../codex/lorebook-binding.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { eventSource, event_types } from '/script.js';

function getStandaloneAccessDecision() {
    try {
        const caps = combatServiceAdapter.getStorageCapabilities?.();
        const modeText = caps?.mode === 'amily2-bus'
            ? 'Amily2 表格联动模式：已连接 Amily2Bus，可读取用户表并使用临时工作区/战报记录表。'
            : '独立运行模式：未检测到 Amily2Bus，战斗状态将保存到当前聊天 chat_metadata。';
        return { allowed: true, message: modeText };
    } catch (error) {
        return { allowed: true, message: `存储状态：${error?.message || '独立运行'}` };
    }
}

const NAV_ROW_ID = 'amily2_combat_nav_row';
const NAV_BUTTON_ID = 'amily2_open_combat';
const MAX_CHAIN_JSON_CHARS = 65536;
const MAX_ACTION_SLOTS = 128;
const DEFAULT_PARTY_FACTION = '我方';
const DEFAULT_ENEMY_FACTION = '敌方';
const NEUTRAL_FACTION = '中立';

let boundPanel = null;
let bindingAbortController = null;
let unsubscribeAccess = null;
let slotSequence = 0;
let chatContextEpoch = 0;
let chatChangedBound = false;

const stanceChanges = new Map();
const uiState = {
    allowed: false,
    busy: false,
    encounter: null,
    slots: [],
    source: {
        busy: false,
        catalog: null,
        preview: null,
        previewEpoch: 0,
        autoSelectRows: true,
        combatantTableId: '',
        skillTableId: '',
        combatantMapping: {},
        skillMapping: {},
        combatantJoinColumnId: '',
        selectedRecordIds: new Set(),
        factionAssignments: new Map(),
    },
};

function panelElement(root = boundPanel) {
    if (root instanceof HTMLElement) return root;
    return document.getElementById('amily2_combat_panel');
}

function byId(id) {
    return panelElement()?.querySelector(`#${id}`) || null;
}

function createElement(tagName, className = '', text = '') {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
}

function option(value, label) {
    const item = document.createElement('option');
    item.value = String(value ?? '');
    item.textContent = String(label ?? '');
    return item;
}

function setStatus(message, level = 'info') {
    const status = byId('amily2_combat_access_status');
    if (!status) return;
    status.textContent = String(message ?? '');
    status.dataset.level = level;
}

function setOperationStatus(message = '') {
    const status = byId('amily2_combat_operation_status');
    if (status) status.textContent = String(message);
}

function setSourceStatus(message = '') {
    const status = byId('amily2_combat_source_status');
    if (status) status.textContent = String(message);
}

function setReport(value) {
    const report = byId('amily2_combat_report');
    if (report) report.textContent = String(value || '暂无战报。');
}

function combatants() {
    return Array.isArray(uiState.encounter?.combatants)
        ? uiState.encounter.combatants
        : [];
}

function combatantById(id) {
    return combatants().find(item => String(item?.id) === String(id)) || null;
}

function isActiveEncounter() {
    return uiState.encounter?.active === true;
}

function sourcePreviewRecord(recordId) {
    return uiState.source.preview?.records?.find(item => (
        String(item?.recordId) === String(recordId)
    )) || null;
}

function resetTableSourceState() {
    uiState.source.previewEpoch += 1;
    uiState.source.busy = false;
    uiState.source.catalog = null;
    uiState.source.preview = null;
    uiState.source.autoSelectRows = true;
    uiState.source.combatantTableId = '';
    uiState.source.skillTableId = '';
    uiState.source.combatantMapping = {};
    uiState.source.skillMapping = {};
    uiState.source.combatantJoinColumnId = '';
    uiState.source.selectedRecordIds.clear();
    uiState.source.factionAssignments.clear();
    setSourceStatus('尚未读取数据源。');
}

function sourceCatalogTable(tableId) {
    return uiState.source.catalog?.tables?.find(item => (
        String(item?.tableId) === String(tableId)
    )) || null;
}

function renderTableSource() {
    renderSourceTableSelectors();
    renderSourceMappings();
    renderSourceRows();
    syncControls();
}

function renderSourceTableSelectors() {
    const combatantSelect = byId('amily2_combat_character_table');
    const skillSelect = byId('amily2_combat_skill_table');
    if (!combatantSelect || !skillSelect) return;
    const tables = Array.isArray(uiState.source.catalog?.tables)
        ? uiState.source.catalog.tables
        : [];
    if (tables.length === 0) {
        combatantSelect.replaceChildren(option('', '当前聊天没有用户表'));
        skillSelect.replaceChildren(option('', '当前聊天没有用户表'));
        return;
    }

    combatantSelect.replaceChildren(option('', '请选择战斗角色表'));
    skillSelect.replaceChildren(option('', '请选择技能表'));
    for (const table of tables) {
        const combatantHint = table.combatantMapping?.name
            ? ` · 角色匹配 ${table.combatantScore}`
            : ' · 未识别角色名';
        const skillHint = table.skillMapping?.name && table.skillMapping?.formula
            ? ` · 技能匹配 ${table.skillScore}`
            : ' · 未识别完整技能结构';
        combatantSelect.append(option(
            table.tableId,
            `${table.name}（${table.rowCount} 行${combatantHint}）`,
        ));
        skillSelect.append(option(
            table.tableId,
            `${table.name}（${table.rowCount} 行${skillHint}）`,
        ));
    }
    combatantSelect.value = uiState.source.combatantTableId;
    skillSelect.value = uiState.source.skillTableId;
}

function renderSourceMappings() {
    const root = byId('amily2_combat_source_mapping');
    if (!root) return;
    root.replaceChildren();
    const catalog = uiState.source.catalog;
    const combatantTable = sourceCatalogTable(uiState.source.combatantTableId);
    const skillTable = sourceCatalogTable(uiState.source.skillTableId);
    if (!catalog || !combatantTable || !skillTable) {
        root.append(createElement(
            'div',
            'am2-combat-empty',
            '选择角色表和技能表后显示字段映射。',
        ));
        return;
    }

    root.append(
        createSourceMappingGroup({
            title: '角色字段',
            kind: 'combatant',
            definitions: catalog.fields?.combatant || [],
            table: combatantTable,
            mapping: uiState.source.combatantMapping,
            includeJoin: true,
        }),
        createSourceMappingGroup({
            title: '技能字段',
            kind: 'skill',
            definitions: catalog.fields?.skill || [],
            table: skillTable,
            mapping: uiState.source.skillMapping,
            includeJoin: false,
        }),
    );
}

function createSourceMappingGroup({
    title,
    kind,
    definitions,
    table,
    mapping,
    includeJoin,
}) {
    const group = createElement('section', 'am2-combat-mapping-group');
    group.append(createElement('h4', '', title));
    const fields = createElement('div', 'am2-combat-mapping-fields');
    for (const definition of definitions) {
        const control = createSelectField(
            `${definition.label}${definition.required ? ' *' : ''}`,
            `source-${kind}-${definition.key}`,
        );
        control.select.dataset.sourceMappingKind = kind;
        control.select.dataset.sourceMappingKey = definition.key;
        control.select.append(option(
            '',
            definition.required ? '未映射（必需）' : '不映射',
        ));
        for (const column of table.columns || []) {
            control.select.append(option(column.id, `${column.label} · ${column.id}`));
        }
        control.select.value = mapping?.[definition.key] || '';
        fields.append(control.label);
    }
    if (includeJoin) {
        const relation = createSelectField('技能关联列 *', 'source-combatant-join');
        relation.select.dataset.sourceJoinColumn = 'true';
        relation.select.append(option('', '请选择关联列'));
        for (const column of table.columns || []) {
            relation.select.append(option(column.id, `${column.label} · ${column.id}`));
        }
        relation.select.value = uiState.source.combatantJoinColumnId || '';
        fields.append(relation.label);
    }
    group.append(fields);
    return group;
}

function renderSourceRows() {
    const root = byId('amily2_combat_source_rows');
    if (!root) return;
    root.replaceChildren();
    const records = Array.isArray(uiState.source.preview?.records)
        ? uiState.source.preview.records
        : [];
    if (records.length === 0) {
        root.append(createElement(
            'div',
            'am2-combat-empty',
            uiState.source.preview
                ? '所选角色表当前没有记录。'
                : '读取表格后在这里选择参战角色。',
        ));
        return;
    }

    ensureSelectedFactionAssignments();
    for (const record of records) {
        const recordId = String(record?.recordId || '');
        const warnings = Array.isArray(record?.warnings)
            ? record.warnings.map(String).filter(Boolean)
            : [];
        const valid = Boolean(recordId) && warnings.length === 0;
        if (!valid) {
            uiState.source.selectedRecordIds.delete(recordId);
            uiState.source.factionAssignments.delete(recordId);
        }

        const row = createElement('div', 'am2-combat-source-row');
        row.dataset.valid = String(valid);
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.dataset.sourceRecordId = recordId;
        checkbox.checked = valid && uiState.source.selectedRecordIds.has(recordId);
        checkbox.disabled = !valid;
        checkbox.setAttribute('aria-label', `选择参战角色：${record?.label || recordId || '未命名记录'}`);

        const label = createElement('span', 'am2-combat-source-label');
        label.append(
            createElement('strong', '', record?.label || recordId || '未命名记录'),
            createElement(
                'span',
                '',
                warnings.length ? warnings.join('；') : '结构与技能关联有效',
            ),
        );
        const faction = document.createElement('select');
        faction.className = 'text_pole am2-combat-source-faction';
        faction.dataset.sourceFactionRecordId = recordId;
        faction.setAttribute('aria-label', `${record?.label || recordId || '未命名记录'}的当次阵营`);
        const sourceFaction = String(record?.faction || '').trim();
        const assignedFaction = String(
            uiState.source.factionAssignments.get(recordId)
            || sourceFaction
            || NEUTRAL_FACTION,
        );
        const factionOptions = new Set([
            DEFAULT_PARTY_FACTION,
            DEFAULT_ENEMY_FACTION,
            NEUTRAL_FACTION,
        ]);
        if (sourceFaction) factionOptions.add(sourceFaction);
        if (assignedFaction) factionOptions.add(assignedFaction);
        for (const value of factionOptions) {
            const labelText = value === sourceFaction && ![
                DEFAULT_PARTY_FACTION,
                DEFAULT_ENEMY_FACTION,
                NEUTRAL_FACTION,
            ].includes(value)
                ? `沿用原表：${value}`
                : value;
            faction.append(option(value, labelText));
        }
        faction.value = assignedFaction;
        faction.disabled = !valid;
        const count = createElement(
            'span',
            'am2-combat-source-count',
            `${Number(record?.skillCount) || 0} 个技能`,
        );
        row.append(checkbox, label, faction, count);
        root.append(row);
    }
}

function ensureSelectedFactionAssignments() {
    const records = Array.isArray(uiState.source.preview?.records)
        ? uiState.source.preview.records
        : [];
    const selectedInDisplayOrder = records.filter(record => (
        uiState.source.selectedRecordIds.has(String(record?.recordId || ''))
    ));
    selectedInDisplayOrder.forEach((record, selectedIndex) => {
        const recordId = String(record?.recordId || '');
        if (!recordId || uiState.source.factionAssignments.has(recordId)) return;
        const sourceFaction = String(record?.faction || '').trim();
        uiState.source.factionAssignments.set(
            recordId,
            sourceFaction
            || (selectedIndex === 0 ? DEFAULT_PARTY_FACTION : DEFAULT_ENEMY_FACTION),
        );
    });
}

function selectDefaultTableSource(catalog) {
    const tables = Array.isArray(catalog?.tables) ? catalog.tables : [];
    const links = Array.isArray(catalog?.skillLinks) ? catalog.skillLinks : [];
    const preferredLink = links[0] || null;
    const combatant = preferredLink
        ? tables.find(item => item.tableId === preferredLink.combatantTableId)
        : [...tables].sort((left, right) => (
            Number(right.combatantScore || 0) - Number(left.combatantScore || 0)
        ))[0];
    const skill = preferredLink
        ? tables.find(item => item.tableId === preferredLink.skillTableId)
        : [...tables].sort((left, right) => (
            Number(right.skillScore || 0) - Number(left.skillScore || 0)
        ))[0];
    uiState.source.combatantTableId = combatant?.tableId || '';
    uiState.source.skillTableId = skill?.tableId || '';
    applyDetectedSourceMappings();
}

function applyDetectedSourceMappings() {
    const combatantTable = sourceCatalogTable(uiState.source.combatantTableId);
    const skillTable = sourceCatalogTable(uiState.source.skillTableId);
    uiState.source.combatantMapping = { ...(combatantTable?.combatantMapping || {}) };
    uiState.source.skillMapping = { ...(skillTable?.skillMapping || {}) };
    const link = uiState.source.catalog?.skillLinks?.find(item => (
        item.combatantTableId === uiState.source.combatantTableId
        && item.skillTableId === uiState.source.skillTableId
    ));
    uiState.source.combatantJoinColumnId = String(
        link?.combatantJoinColumnId
        || uiState.source.combatantMapping.name
        || '',
    );
    uiState.source.preview = null;
    uiState.source.selectedRecordIds.clear();
    uiState.source.factionAssignments.clear();
    uiState.source.autoSelectRows = true;
}

function currentTableSourceSelection() {
    ensureSelectedFactionAssignments();
    return {
        combatantTableId: uiState.source.combatantTableId,
        skillTableId: uiState.source.skillTableId,
        combatantMapping: { ...uiState.source.combatantMapping },
        skillMapping: { ...uiState.source.skillMapping },
        combatantJoinColumnId: uiState.source.combatantJoinColumnId,
        selectedRecordIds: [...uiState.source.selectedRecordIds],
        factionAssignments: [...uiState.source.selectedRecordIds].map(recordId => ({
            recordId,
            faction: uiState.source.factionAssignments.get(recordId),
        })),
    };
}

async function refreshSourceCatalog() {
    if (!uiState.allowed || uiState.busy || uiState.source.busy || isActiveEncounter()) return;
    const operationEpoch = chatContextEpoch;
    const previewEpoch = ++uiState.source.previewEpoch;
    uiState.source.busy = true;
    setSourceStatus('正在读取当前聊天的用户表……');
    syncControls();
    try {
        const catalog = await combatServiceAdapter.getTableSourceCatalog();
        if (operationEpoch !== chatContextEpoch
            || previewEpoch !== uiState.source.previewEpoch) return;
        if (!catalog || !Array.isArray(catalog.tables)) {
            throw new Error('战斗服务返回了无效的表格目录。');
        }
        uiState.source.catalog = catalog;
        selectDefaultTableSource(catalog);
        renderTableSource();
        setSourceStatus(
            catalog.tables.length
                ? `已读取 ${catalog.tables.length} 张用户表，正在检查角色与技能关联……`
                : '当前聊天没有可用的用户表；请先导入或创建表格预设。',
        );
    } catch (error) {
        if (operationEpoch !== chatContextEpoch) return;
        uiState.source.catalog = null;
        uiState.source.preview = null;
        renderTableSource();
        setSourceStatus(`读取失败：${error?.message || error}`);
        setStatus(`读取战斗数据源失败：${error?.message || error}`, 'error');
    } finally {
        if (operationEpoch === chatContextEpoch
            && previewEpoch === uiState.source.previewEpoch) {
            uiState.source.busy = false;
            syncControls();
        }
    }
    if (operationEpoch === chatContextEpoch
        && previewEpoch === uiState.source.previewEpoch
        && uiState.source.catalog
        && uiState.source.combatantTableId
        && uiState.source.skillTableId) {
        await refreshSourcePreview();
    }
}

async function refreshSourcePreview() {
    if (!uiState.allowed
        || !uiState.source.catalog
        || !uiState.source.combatantTableId
        || !uiState.source.skillTableId
        || isActiveEncounter()) {
        uiState.source.preview = null;
        renderSourceRows();
        syncControls();
        return;
    }
    const operationEpoch = chatContextEpoch;
    const previewEpoch = ++uiState.source.previewEpoch;
    uiState.source.busy = true;
    setSourceStatus('正在校验字段映射与技能关系……');
    syncControls();
    try {
        const preview = await combatServiceAdapter.previewTableSource(
            currentTableSourceSelection(),
        );
        if (operationEpoch !== chatContextEpoch
            || previewEpoch !== uiState.source.previewEpoch) return;
        uiState.source.preview = preview;
        const validIds = new Set(
            (preview.records || [])
                .filter(record => !record?.warnings?.length)
                .map(record => String(record.recordId)),
        );
        if (uiState.source.autoSelectRows) {
            uiState.source.selectedRecordIds = new Set([...validIds].slice(0, 32));
        } else {
            uiState.source.selectedRecordIds = new Set(
                [...uiState.source.selectedRecordIds].filter(id => validIds.has(id)),
            );
        }
        uiState.source.factionAssignments = new Map(
            [...uiState.source.factionAssignments]
                .filter(([recordId]) => validIds.has(recordId)),
        );
        ensureSelectedFactionAssignments();
        uiState.source.autoSelectRows = false;
        renderSourceRows();
        const invalidCount = (preview.records || []).length - validIds.size;
        setSourceStatus(
            `可初始化 ${validIds.size} 名角色`
            + (invalidCount ? `；${invalidCount} 行需要补齐字段或技能` : '；已自动全选'),
        );
    } catch (error) {
        if (operationEpoch !== chatContextEpoch) return;
        uiState.source.preview = null;
        uiState.source.selectedRecordIds.clear();
        uiState.source.factionAssignments.clear();
        renderSourceRows();
        setSourceStatus(`映射无效：${error?.message || error}`);
    } finally {
        if (operationEpoch === chatContextEpoch
            && previewEpoch === uiState.source.previewEpoch) {
            uiState.source.busy = false;
            syncControls();
        }
    }
}

function ensureNavigationEntry() {
    if (!uiState.allowed || document.getElementById(NAV_ROW_ID)) return;
    const referenceButton = document.getElementById('amily2_open_time_river');
    const referenceRow = referenceButton?.closest('.button-group');
    const mainPanel = referenceButton?.closest('.plugin-features');
    if (!referenceRow || !mainPanel) return;

    const row = createElement('div', 'button-group');
    row.id = NAV_ROW_ID;
    row.style.display = 'flex';
    row.style.marginTop = '8px';

    const button = createElement('button', 'menu_button wide_button');
    button.id = NAV_BUTTON_ID;
    button.type = 'button';

    const icon = createElement('i', 'fas fa-dice-d20');
    button.append(icon, document.createTextNode(' 战斗演算'));
    row.append(button);
    referenceRow.insertAdjacentElement('afterend', row);
}

function removeNavigationEntry() {
    document.getElementById(NAV_ROW_ID)?.remove();
}

function clearSensitiveUi() {
    uiState.encounter = null;
    uiState.slots = [];
    resetTableSourceState();
    const seedText = byId('amily2_combat_seed_text');
    const seed = byId('amily2_combat_seed');
    const chains = byId('amily2_combat_chains');
    if (seedText) seedText.value = '';
    if (seed) seed.value = '';
    if (chains) chains.value = '[]';
    setReport('暂无战报。');
    renderEncounter();
    renderSlots();
    renderTableSource();
}

function syncControls() {
    const allowed = uiState.allowed && !uiState.busy && !uiState.source.busy;
    const active = allowed && isActiveEncounter();
    const sourceReady = Boolean(
        uiState.source.preview
        && uiState.source.selectedRecordIds.size > 0
        && uiState.source.selectedRecordIds.size <= 32
        && [...uiState.source.selectedRecordIds].every(recordId => (
            sourcePreviewRecord(recordId)?.warnings?.length === 0
            && Boolean(String(uiState.source.factionAssignments.get(recordId) || '').trim())
        )),
    );
    const controls = {
        amily2_combat_seed_text: allowed && !active,
        amily2_combat_seed: allowed && !active,
        amily2_combat_start: allowed && !active && sourceReady,
        amily2_combat_legacy_start: allowed && !active,
        amily2_combat_lb_system: allowed && !active,
        amily2_combat_lb_enemy_fallback: allowed && !active,
        amily2_combat_lb_refresh: allowed && !active,
        amily2_combat_lb_start: allowed && !active,
        amily2_combat_source_refresh: allowed && !active,
        amily2_combat_character_table: allowed && !active && Boolean(uiState.source.catalog),
        amily2_combat_skill_table: allowed && !active && Boolean(uiState.source.catalog),
        amily2_combat_restore: allowed,
        amily2_combat_push: allowed,
        amily2_combat_end_push: active,
        amily2_combat_retreat: active,
        amily2_combat_auto_push: allowed,
        amily2_combat_end: active,
        amily2_combat_add_slot: active && combatants().some(a => !hasSpeedSlots(a)),
        amily2_combat_chains: active,
        amily2_combat_resolve: active && uiState.slots.length > 0,
    };
    for (const [id, enabled] of Object.entries(controls)) {
        const control = byId(id);
        if (control) control.disabled = !enabled;
    }
    panelElement()?.querySelectorAll(
        '#amily2_combat_source_mapping select, #amily2_combat_source_rows input, '
        + '#amily2_combat_source_rows select',
    ).forEach(control => {
        const row = control.closest('.am2-combat-source-row');
        const rowValid = row?.dataset.valid !== 'false';
        control.disabled = !allowed || active || (row && !rowValid);
    });
    const loadouts = byId('amily2_combat_lor');
    if (loadouts) loadouts.inert = !active;
    const start = byId('amily2_combat_start');
    if (start) {
        start.title = active
            ? '当前战斗进行中；如需开始新战斗，请先结束当前战斗。'
            : '';
    }
    panelElement()?.querySelectorAll('.am2-combat-slot input, .am2-combat-slot select, .am2-combat-slot button')
        .forEach(control => {
            control.disabled = !active || control.dataset.fixed === 'true';
        });
}

function applyAccessDecision(decision = getStandaloneAccessDecision()) {
    const allowed = decision?.allowed !== false;
    uiState.allowed = allowed;

    const panel = panelElement();
    if (panel) panel.hidden = !allowed;

    if (allowed) {
        ensureNavigationEntry();
        setStatus(decision?.message || '战斗引擎已就绪。', 'success');
        if (!uiState.source.catalog && !uiState.source.busy) {
            queueMicrotask(() => {
                if (uiState.allowed && !uiState.source.catalog) {
                    void refreshSourceCatalog();
                }
            });
        }
    } else {
        removeNavigationEntry();
        setStatus('战斗引擎当前不可用。', 'error');
        clearSensitiveUi();
        if (panel) {
            panel.style.display = 'none';
            const mainPanel = panel.parentElement?.querySelector('.plugin-features');
            if (mainPanel instanceof HTMLElement) mainPanel.style.display = '';
        }
    }
    syncControls();
}

function renderEncounter() {
    const meta = byId('amily2_combat_meta');
    const list = byId('amily2_combatants');
    if (!meta || !list) return;
    list.replaceChildren();

    const encounter = uiState.encounter;
    if (!encounter) {
        meta.textContent = '尚未载入战斗。';
        list.append(createElement('div', 'am2-combat-empty', '开始战斗或读取本页战局后，这里会显示角色状态。'));
        return;
    }

    const stateLabel = encounter.active === false ? '已结束' : '进行中';
    const rulesHash = String(encounter.rulesHash || encounter.rulesSnapshot?.profileHash || '');
    meta.textContent = [
        `状态：${stateLabel}`,
        `战斗 ID：${encounter.encounterId || '-'}`,
        `回合：${Number(encounter.currentRound) || 0}`,
        `修订：${Number(encounter.revision) || 0}`,
        rulesHash ? `规则：${rulesHash.slice(0, 12)}…` : '',
        encounter.active === false ? '' : '开始新战斗前请先结束当前战斗。',
    ].filter(Boolean).join('　');

    const members = combatants();
    if (members.length === 0) {
        list.append(createElement('div', 'am2-combat-empty', '当前战斗没有可显示的角色。'));
        return;
    }

    for (const member of members) {
        const card = createElement('article', 'am2-combatant-card');
        const title = createElement('h4', '', member?.name || member?.id || '未命名角色');
        const stats = createElement('div', 'am2-combatant-stats');
        const rows = [
            ['阵营', member?.faction ?? '-'],
            ['模式', member?.mode ?? '-'],
            ['HP', `${numberOr(member?.hp, 0)} / ${numberOr(member?.maxHp, 0)}`],
            ...(Number.isFinite(Number(member?.stagger)) && String(member?.mode).toUpperCase() === 'LOR'
                ? [['混乱', `${numberOr(member.stagger, 0)} / ${numberOr(member.maxStagger, 0)}`]]
                : []),
            ['资源', formatResource(member)],
            ['攻防等级', `${numberOr(member?.attackLevel, 0)} / ${numberOr(member?.defenseLevel, 0)}`],
            ['速度', numberOr(member?.speed, 0)],
            ['状态', Array.isArray(member?.statuses) && member.statuses.length ? member.statuses.join('、') : '-'],
            ...(Array.isArray(member?.handPages)
                ? [['手牌/牌库', `手牌 ${member.handPages.length} · 牌库 ${member.deck?.length ?? 0} · 弃牌 ${member.discardPile?.length ?? 0}`]]
                : []),
            ['技能', Array.isArray(member?.skills) ? member.skills.length : 0],
        ];
        for (const [label, value] of rows) {
            const item = createElement('span');
            const strong = createElement('strong', '', `${label}：`);
            item.append(strong, document.createTextNode(String(value)));
            stats.append(item);
        }
        const warning = member.metadata?.theCityExternal?.loadoutWarning;
        if (warning) stats.append(createElement('strong', '', warning));
        card.append(title, stats);
        list.append(card);
    }
}

function formatResource(member) {
    if (Number.isFinite(Number(member?.sanity)) && String(member?.mode).toUpperCase() === 'LC') {
        return `SP:${Number(member.sanity)}`;
    }
    const resource = member?.resource;
    if (typeof resource === 'number' && Number.isFinite(resource)) {
        return `光芒:${resource}`;
    }
    if (!resource || typeof resource !== 'object') return String(resource ?? '-');
    if (Number.isFinite(Number(resource.value))) return `${resource.type || '-'}:${Number(resource.value)}`;
    return String(resource.raw || resource.type || '-');
}

function numberOr(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function nextSlotId() {
    slotSequence += 1;
    return `slot-${slotSequence}`;
}

function hasSpeedSlots(actor) {
    return actor?.mode === 'LoR' && actor.speedDice?.length > 0;
}

function dieLabel(slot) {
    const die = combatantById(slot.actorId)?.speedDice?.[slot.speedDieIndex];
    if (!die) return '';
    const state = isUsableSpeedDie(die) ? '' : ' · ' + t('lor.' + die.state) + '（' + die.reasons.join('、') + '）';
    return ' #' + (slot.speedDieIndex + 1) + state;
}

function leastUsedCombatantId() {
    const members = combatants().filter(a => !hasSpeedSlots(a));
    if (members.length === 0) return '';
    const counts = new Map(members.map(member => [String(member.id), 0]));
    for (const slot of uiState.slots) {
        counts.set(slot.actorId, (counts.get(slot.actorId) || 0) + 1);
    }
    return String([...counts.entries()].sort((left, right) => left[1] - right[1])[0][0]);
}

function formatSkillOptionLabel(skill, actor) {
    if (skill?.kind === 'skill_lor') {
        return `${skill.name} · ${getEffectivePageCost(skill, actor)}费 (${skill.dice?.length ?? 0}骰)`;
    }
    if (skill?.kind === 'skill_lc') {
        return `${skill.name} · 基础${skill.basePower ?? 0}/币${skill.coinPower ?? 0} (${skill.coins?.length ?? 0}币)`;
    }
    return `${skill?.name || skill?.id || '未命名'} · ${skill?.type || '技能'}`;
}

function createSlotModel(actorId = leastUsedCombatantId()) {
    const actor = combatantById(actorId);
    const firstSkill = actor?.handPages ? null : slotOptions(actor)[0];
    return {
        slotId: nextSlotId(),
        actorId: String(actor?.id || ''),
        skillId: String(firstSkill?.id || ''),
        targetSlotId: '',
        speed: Math.max(0, Math.trunc(numberOr(actor?.speed, 0))),
    };
}

function initializeSlots() {
    const chains = byId('amily2_combat_chains');
    if (chains) chains.value = '[]';
    stanceChanges.clear();
    const living = combatants().filter(a => a.hp > 0);
    uiState.slots = living.flatMap(actor => {
        const dice = hasSpeedSlots(actor) ? actor.speedDice : [null];
        return dice.map((die, i) => ({ ...createSlotModel(actor.id), ...(die ? {
            speedDieIndex: i, speed: die.value ?? die.min, infinite: Boolean(die.infinite) } : {}) }));
    });
    const offsets = new Map();
    for (const slot of uiState.slots) {
        if (!isUsableSpeedDie(combatantById(slot.actorId)?.speedDice?.[slot.speedDieIndex])) continue;
        const faction = combatantById(slot.actorId).faction;
        const enemies = uiState.slots.filter(other => combatantById(other.actorId).faction !== faction);
        const index = offsets.get(faction) ?? 0;
        slot.targetSlotId = enemies[index % enemies.length]?.slotId ?? '';
        offsets.set(faction, index + 1);
    }
    const cursor = uiState.encounter?.rngCursor;
    uiState.slots = autoAssignNonPlayerSlots(uiState.slots, living, cursor && SeededRandom.restore(cursor));
    renderSlots();
}

function renderSlots() {
    renderLorControls(byId('amily2_combat_lor'), isActiveEncounter() ? combatants() : [], uiState.slots, stanceChanges, renderSlots);
    const list = byId('amily2_combat_slots');
    if (!list) return;
    list.replaceChildren();
    if (!isActiveEncounter() || uiState.slots.length === 0) {
        list.append(createElement(
            'div',
            'am2-combat-empty',
            isActiveEncounter() ? '尚未添加行动槽。' : '载入战局后添加行动槽。',
        ));
        syncControls();
        return;
    }

    uiState.slots.forEach((slot, slotIndex) => {
        const row = createElement('article', 'am2-combat-slot');
        row.dataset.slotId = slot.slotId;
        const heading = createElement('div', 'am2-combat-slot-heading');
        heading.append(createElement('span', 'am2-combat-slot-id', slot.slotId + dieLabel(slot)));
        const remove = createElement('button', 'menu_button danger_button small_button');
        remove.type = 'button';
        remove.dataset.action = 'remove-slot';
        remove.title = '删除行动槽';
        const removeIcon = createElement('i', 'fas fa-trash-alt');
        remove.append(removeIcon, document.createTextNode(' 删除'));
        heading.append(remove);

        const grid = createElement('div', 'am2-combat-slot-grid');
        const actorSelect = createSelectField('行动者', 'actor');
        for (const member of combatants()) {
            if (hasSpeedSlots(member) && member.id !== slot.actorId) continue;
            actorSelect.select.append(option(member.id, `${member.name} · ${member.faction}`));
        }
        actorSelect.select.value = slot.actorId;

        const skillSelect = createSelectField('技能', 'skill');
        const actor = previewActor(combatantById(slot.actorId), stanceChanges);
        const skills = slotOptions(actor);
        skillSelect.select.append(option('', t('lor.skip')));
        for (const [i, skill] of skills.entries()) {
            const item = option(String(i), formatSkillOptionLabel(skill, actor));
            item.selected = skill.id === slot.skillId && skill.handIndex === slot.handIndex;
            item.disabled = skill.handIndex !== undefined && uiState.slots.some(s =>
                s !== slot && s.actorId === actor.id && s.handIndex === skill.handIndex);
            skillSelect.select.append(item);
        }

        const targetSelect = createSelectField('目标行动槽', 'target');
        targetSelect.select.append(option('', '不指定'));
        for (const candidate of uiState.slots) {
            if (candidate.slotId === slot.slotId) continue;
            const candidateActor = combatantById(candidate.actorId);
            targetSelect.select.append(option(
                candidate.slotId,
                `${candidate.slotId} · ${candidateActor?.name || candidate.actorId || '未选角色'}` + dieLabel(candidate),
            ));
        }
        if (!uiState.slots.some(candidate => candidate.slotId === slot.targetSlotId)) {
            slot.targetSlotId = '';
        }
        targetSelect.select.value = slot.targetSlotId;

        const speedField = createElement('label', 'am2-combat-field');
        speedField.append(createElement('span', '', '速度'));
        const speed = document.createElement('input');
        speed.className = 'text_pole';
        speed.type = 'number';
        speed.min = '0';
        speed.max = '9007199254740991';
        speed.step = '1';
        if (slot.infinite) { speed.type = 'text'; speed.readOnly = true; }
        speed.value = slot.infinite ? '∞' : String(slot.speed);
        speed.dataset.field = 'speed';
        if (slot.speedDieIndex !== undefined) {
            remove.dataset.fixed = actorSelect.select.dataset.fixed = 'true';
            speed.readOnly = true;
            if (!isUsableSpeedDie(actor.speedDice[slot.speedDieIndex])) {
                skillSelect.select.dataset.fixed = targetSelect.select.dataset.fixed = 'true';
            }
        }
        speedField.append(speed);

        grid.append(actorSelect.label, skillSelect.label, targetSelect.label, speedField);
        row.append(heading, grid);
        row.dataset.tieBreak = String(slotIndex);
        list.append(row);
    });
    syncControls();
}

function createSelectField(labelText, fieldName) {
    const label = createElement('label', 'am2-combat-field');
    label.append(createElement('span', '', labelText));
    const select = document.createElement('select');
    select.className = 'text_pole';
    select.dataset.field = fieldName;
    label.append(select);
    return { label, select };
}

function updateSlotFromControl(control) {
    const row = control.closest('.am2-combat-slot');
    const slot = uiState.slots.find(item => item.slotId === row?.dataset.slotId);
    if (!slot) return;
    switch (control.dataset.field) {
        case 'actor': {
            slot.actorId = String(control.value || '');
            const actor = combatantById(slot.actorId);
            slot.skillId = '';
            delete slot.speedDieIndex;
            delete slot.handIndex;
            delete slot.infinite;
            slot.speed = Math.max(0, Math.trunc(numberOr(actor?.speed, 0)));
            renderSlots();
            break;
        }
        case 'skill':
            const skill = control.value === '' ? null :
                slotOptions(previewActor(combatantById(slot.actorId), stanceChanges))[Number(control.value)];
            slot.skillId = skill?.id ?? '';
            slot.handIndex = skill?.handIndex;
            renderSlots();
            break;
        case 'target':
            slot.targetSlotId = String(control.value || '');
            break;
        case 'speed':
            slot.speed = Math.max(0, Math.trunc(numberOr(control.value, 0)));
            control.value = String(slot.speed);
            break;
    }
}

function removeSlot(slotId) {
    uiState.slots = uiState.slots.filter(slot => slot.slotId !== slotId);
    for (const slot of uiState.slots) {
        if (slot.targetSlotId === slotId) slot.targetSlotId = '';
    }
    renderSlots();
}

function collectRoundInput() {
    const encounter = uiState.encounter;
    if (!encounter?.encounterId || !Number.isSafeInteger(Number(encounter.revision))) {
        throw new Error('当前战局缺少有效的战斗 ID 或修订号，请先恢复战斗。');
    }
    if (uiState.slots.length === 0) {
        throw new Error('至少需要一个行动槽。');
    }
    if (uiState.slots.length > MAX_ACTION_SLOTS) {
        throw new Error(`单回合行动槽不能超过 ${MAX_ACTION_SLOTS} 个。`);
    }

    const slots = uiState.slots.map((slot, index) => {
        const actor = combatantById(slot.actorId);
        if (!actor) throw new Error(`${slot.slotId} 没有有效行动者。`);
        if (slot.skillId && !slotOptions(previewActor(actor, stanceChanges)).some(skill =>
            String(skill.id) === slot.skillId && skill.handIndex === slot.handIndex)) {
            throw new Error(`${slot.slotId} 没有选择有效技能。`);
        }
        const speed = Number(slot.speed);
        if (!Number.isSafeInteger(speed) || speed < 0) {
            throw new Error(`${slot.slotId} 的速度必须是非负安全整数。`);
        }
        return {
            slotId: slot.slotId,
            actorId: String(actor.id),
            campId: String(actor.faction || actor.id),
            speed,
            tieBreak: index,
            mass: isMassPage(actor.skills.find(p => p.id === slot.skillId)),
            skip: !slot.skillId, handIndex: slot.handIndex, speedDieIndex: slot.speedDieIndex, infinite: slot.infinite,
            skillId: slot.skillId,
            targetSlotId: slot.skillId ? slot.targetSlotId || null : null,
        };
    });

    const chains = parseChains();
    return {
        encounterId: String(encounter.encounterId),
        revision: Number(encounter.revision),
        slots,
        stanceChanges: Object.fromEntries(stanceChanges),
        chains: chains.length > 0 ? chains : deriveSimpleCombatChains(slots),
    };
}

function parseChains() {
    const source = String(byId('amily2_combat_chains')?.value || '[]').trim() || '[]';
    if (source.length > MAX_CHAIN_JSON_CHARS) {
        throw new Error(`目标链 JSON 不能超过 ${MAX_CHAIN_JSON_CHARS} 个字符。`);
    }
    const chains = JSON.parse(source);
    if (!Array.isArray(chains)) throw new Error('目标链 JSON 必须是数组。');
    if (chains.length > MAX_ACTION_SLOTS) {
        throw new Error(`目标链不能超过 ${MAX_ACTION_SLOTS} 条。`);
    }
    if (chains.some(chain => !chain || typeof chain !== 'object' || Array.isArray(chain))) {
        throw new Error('每一条目标链都必须是对象。');
    }
    return chains;
}

function mergeEncounterResult(result, { resetSlots = false } = {}) {
    if (!result || typeof result !== 'object') {
        throw new Error('战斗服务返回了无效结果。');
    }
    const previous = uiState.encounter || {};
    uiState.encounter = {
        ...previous,
        ...result,
        active: result.active !== false,
        combatants: Array.isArray(result.combatants)
            ? result.combatants
            : (previous.combatants || []),
    };
    renderEncounter();
    if (resetSlots) initializeSlots();
    else renderSlots();
}

function formatLifecycleReport(label, result) {
    const lines = [label];
    if (result?.encounterId) lines.push(`战斗 ID：${result.encounterId}`);
    if (Number.isFinite(Number(result?.currentRound))) lines.push(`当前回合：${Number(result.currentRound)}`);
    if (Number.isFinite(Number(result?.revision))) lines.push(`修订：${Number(result.revision)}`);

    const actions = Array.isArray(result?.actionResults) ? result.actionResults : [];
    const proseReports = actions
        .map((item, idx) => item?.resolution?.reportText ? `[行动 ${idx + 1}] ${item.resolution.reportText}` : '')
        .filter(Boolean);
    const summaries = Array.isArray(result?.roundSummaries) ? result.roundSummaries : [];
    if (proseReports.length) {
        lines.push('', '拼点战报：', ...proseReports);
    }
    if (summaries.length) {
        lines.push('', '回合摘要：', JSON.stringify(summaries, null, 2));
    } else if (actions.length && !proseReports.length) {
        lines.push('', '行动结果：', JSON.stringify(actions, null, 2));
    } else if (Array.isArray(result?.combatants)) {
        lines.push('', `角色数量：${result.combatants.length}`);
    }
    return lines.join('\n');
}

async function runOperation(label, work, onSuccess) {
    if (!uiState.allowed || uiState.busy) return;
    const operationEpoch = chatContextEpoch;
    uiState.busy = true;
    syncControls();
    setOperationStatus(`${label}中……`);
    try {
        const result = await work();
        if (operationEpoch !== chatContextEpoch) return;
        await onSuccess(result);
        if (operationEpoch !== chatContextEpoch) return;
        setStatus(`${label}成功。`, 'success');
        setOperationStatus(`${label}完成`);
    } catch (error) {
        if (operationEpoch !== chatContextEpoch) return;
        const message = String(error?.message || error || '未知错误');
        const code = error?.code ? ` [${error.code}]` : '';
        setStatus(`${label}失败：${message}${code}`, 'error');
        setOperationStatus(`${label}失败`);
        setReport(`${label}失败\n${message}${code}`);
    } finally {
        if (operationEpoch === chatContextEpoch) {
            uiState.busy = false;
            syncControls();
        }
    }
}

function startEncounter() {
    if (isActiveEncounter()) {
        setStatus('当前战斗仍在进行中；请先结束当前战斗，再开始新的战斗。', 'error');
        setOperationStatus('请先结束当前战斗');
        return;
    }
    const selection = currentTableSourceSelection();
    if (selection.selectedRecordIds.length === 0) {
        setStatus('请先选择至少一名结构有效且有关联技能的参战角色。', 'error');
        return;
    }
    const seed = String(byId('amily2_combat_seed')?.value || '').trim();
    void runOperation(
        '初始化战斗',
        () => combatServiceAdapter.startEncounterFromTableSelection(
            selection,
            seed ? { seed } : {},
        ),
        result => {
            mergeEncounterResult(result, { resetSlots: true });
            setReport(formatLifecycleReport('战斗已从所选表格初始化为临时工作区', result));
        },
    );
}

function startLegacyEncounter() {
    if (isActiveEncounter()) {
        setStatus('当前战斗仍在进行中；请先结束当前战斗，再开始新的战斗。', 'error');
        setOperationStatus('请先结束当前战斗');
        return;
    }
    const seedText = String(byId('amily2_combat_seed_text')?.value || '');
    if (!seedText.trim()) {
        setStatus('请先粘贴战斗档案文本。', 'error');
        return;
    }
    const seed = String(byId('amily2_combat_seed')?.value || '').trim();
    void runOperation(
        '使用旧版档案初始化',
        () => combatServiceAdapter.startEncounterFromSeeds(seedText, seed ? { seed } : {}),
        result => {
            mergeEncounterResult(result, { resetSlots: true });
            setReport(formatLifecycleReport('战斗已从旧版档案初始化', result));
        },
    );
}

function handleSourceTableChange(control) {
    if (isActiveEncounter()) return;
    if (control.id === 'amily2_combat_character_table') {
        uiState.source.combatantTableId = String(control.value || '');
        const preferredLink = uiState.source.catalog?.skillLinks?.find(item => (
            item.combatantTableId === uiState.source.combatantTableId
        ));
        if (preferredLink) uiState.source.skillTableId = preferredLink.skillTableId;
    } else if (control.id === 'amily2_combat_skill_table') {
        uiState.source.skillTableId = String(control.value || '');
    }
    applyDetectedSourceMappings();
    renderTableSource();
    void refreshSourcePreview();
}

function handleSourceMappingChange(control) {
    if (isActiveEncounter()) return;
    const kind = control.dataset.sourceMappingKind;
    const key = control.dataset.sourceMappingKey;
    if (kind && key) {
        const target = kind === 'combatant'
            ? uiState.source.combatantMapping
            : uiState.source.skillMapping;
        target[key] = String(control.value || '') || null;
    } else if (control.dataset.sourceJoinColumn === 'true') {
        uiState.source.combatantJoinColumnId = String(control.value || '');
    } else {
        return;
    }
    uiState.source.autoSelectRows = false;
    void refreshSourcePreview();
}

function handleSourceRecordChange(control) {
    const recordId = String(control.dataset.sourceRecordId || '');
    if (!recordId || control.closest('.am2-combat-source-row')?.dataset.valid === 'false') return;
    if (control.checked) {
        if (uiState.source.selectedRecordIds.size >= 32) {
            control.checked = false;
            setSourceStatus('单场战斗最多选择 32 名角色。');
            return;
        }
        uiState.source.selectedRecordIds.add(recordId);
        ensureSelectedFactionAssignments();
    } else {
        uiState.source.selectedRecordIds.delete(recordId);
    }
    renderSourceRows();
    syncControls();
}

function handleSourceFactionChange(control) {
    const recordId = String(control.dataset.sourceFactionRecordId || '');
    const faction = String(control.value || '').trim();
    if (!recordId
        || !faction
        || control.closest('.am2-combat-source-row')?.dataset.valid === 'false') return;
    uiState.source.factionAssignments.set(recordId, faction);
    syncControls();
}

function restoreEncounter() {
    void runOperation(
        '读取本页战局',
        () => combatServiceAdapter.restoreEncounter({}),
        result => {
            mergeEncounterResult(result, { resetSlots: true });
            setReport(formatLifecycleReport('已读取本页临时战局', result));
        },
    );
}

let narration = {};
async function narrateAfter(write, push, epoch = chatContextEpoch) {
    try {
        await write;
        if (push && epoch === chatContextEpoch) await narration.advance();
    } catch (error) {
        if (epoch === chatContextEpoch) setReport(byId('amily2_combat_report').textContent + '\n' + t('lor.failed') + ' ' + error.message);
    }
}

function endEncounter(push = false, retreat = false) {
    if (!isActiveEncounter()) return;
    if (!push && uiState.encounter?.hasLatestReport && !confirm(t('lor.endConfirm'))) {
        setOperationStatus('已取消结束');
        return;
    }
    const snapshotCombatants = Array.isArray(uiState.encounter?.combatants)
        ? JSON.parse(JSON.stringify(uiState.encounter.combatants))
        : [];
    const snapshotReport = String(byId('amily2_combat_report')?.textContent || '');
    const options = {
        encounterId: uiState.encounter.encounterId,
        revision: Number(uiState.encounter.revision),
    };
    void runOperation(
        '结束战斗',
        () => combatServiceAdapter.endEncounter({ ...options, fullReport: push, retreat }),
        result => {
            // The service has dropped the whole temporary GROUP. Do not retain
            // a second UI-only copy of actors or latest-report availability
            // after that authoritative release.
            mergeEncounterResult({
                ...result,
                active: false,
                combatants: [],
                hasLatestReport: false,
            });
            uiState.slots = [];
            renderSlots();
            setReport(formatLifecycleReport('战斗已结束', result));
            return narrateAfter(globalThis.TheCityCombat?.notifyEncounterEnded?.(
                result,
                snapshotCombatants,
                snapshotReport,
            ), push);
        },
    );
}

function resolveRound() {
    let input;
    try {
        input = collectRoundInput();
    } catch (error) {
        setStatus(`无法结算：${error?.message || error}`, 'error');
        return;
    }
    void runOperation(
        '结算回合',
        () => combatServiceAdapter.resolveEncounterRound(input),
        result => {
            mergeEncounterResult(result, { resetSlots: true });
            setReport(formatLifecycleReport('整回合结算完成', result));
            return narrateAfter(globalThis.TheCityCombat?.notifyRoundResolved?.(result), byId('amily2_combat_auto_push')?.checked);
        },
    );
}

function bindPanelEvents(panel) {
    bindingAbortController?.abort();
    bindingAbortController = new AbortController();
    const { signal } = bindingAbortController;

    function fallbackPresetLoadout(system, roleLabel) {
        const cloned = JSON.parse(JSON.stringify(BUILTIN_CODEX_PRESETS));
        if (system === 'lor') {
            return {
                ownerName: roleLabel,
                activeKeyPage: cloned.find(item => item.id === 'lor.key_page.fixer_demo') || null,
                lorSkills: cloned.filter(item => item.kind === 'skill_lor'),
            };
        }
        return {
            ownerName: roleLabel,
            activeIdentity: cloned.find(item => item.id === 'lc.identity.sinner_demo') || null,
            lcSkills: cloned.filter(item => item.kind === 'skill_lc'),
        };
    }

    async function refreshLorebookLoadoutPreview() {
        const sumEl = byId('amily2_combat_lb_summary');
        const sys = byId('amily2_combat_lb_system')?.value === 'lc' ? 'lc' : 'lor';
        if (!sumEl) return;
        try {
            const bridge = await getLorebookBridge();
            const [status, personaLoadout, charLoadout] = await Promise.all([
                bridge.getHostStatus(),
                bridge.readCombatLoadout({ scope: 'persona', system: sys }),
                bridge.readCombatLoadout({ scope: 'character', system: sys }),
            ]);
            const userCount = personaLoadout?.skills?.length || 0;
            const charCount = charLoadout?.skills?.length || 0;
            sumEl.textContent =
                `{{user}} (${status.persona.name}): 书「${personaLoadout?.bookName || '未建书'}」(${userCount} 技能`
                + `${userCount === 0 ? '，开战将兜底内置示范卡组' : ''}) ｜ `
                + `{{char}} (${status.character.hasCharacter ? status.character.name : '未选角色'}): 书「${charLoadout?.bookName || '未建书'}」(${charCount} 技能)`;
        } catch (error) {
            sumEl.textContent = `读取世界书配装失败：${error?.message || error}`;
        }
    }

    function startLorebookEncounter() {
        if (isActiveEncounter()) {
            setStatus('当前战斗仍在进行中；请先结束当前战斗，再开始新的战斗。', 'error');
            setOperationStatus('请先结束当前战斗');
            return;
        }
        const sys = byId('amily2_combat_lb_system')?.value === 'lc' ? 'lc' : 'lor';
        const enemyFallback = byId('amily2_combat_lb_enemy_fallback')?.value || 'auto_preset';
        const seed = String(byId('amily2_combat_seed')?.value || '').trim();
        void runOperation(
            '世界书配装初始化战斗',
            async () => {
                const bridge = await getLorebookBridge();
                const [status, personaLoadout, charLoadout] = await Promise.all([
                    bridge.getHostStatus(),
                    bridge.readCombatLoadout({ scope: 'persona', system: sys }),
                    bridge.readCombatLoadout({ scope: 'character', system: sys }),
                ]);
                const effectivePersona = (personaLoadout?.skills?.length || 0) > 0
                    ? personaLoadout
                    : fallbackPresetLoadout(sys, status.persona.name || 'User');
                const ally = buildCombatantFromLoadout({
                    id: 'lorebook_user',
                    name: status.persona.name || 'User',
                    faction: DEFAULT_PARTY_FACTION,
                    system: sys,
                    loadout: effectivePersona,
                });

                const hasCharSkills = (charLoadout?.skills?.length || 0) > 0;
                if (!hasCharSkills && enemyFallback === 'strict_char') {
                    throw new Error(`角色「${status.character.name || 'Character'}」当前世界书缺少 ${sys.toUpperCase()} 战斗书页/技能。`);
                }
                const charDisplayName = status.character.hasCharacter ? status.character.name : '都市示范对手';
                const effectiveChar = hasCharSkills
                    ? charLoadout
                    : fallbackPresetLoadout(sys, `${charDisplayName}(陪练)`);
                const enemyName = hasCharSkills ? charDisplayName : `${charDisplayName}（陪练）`;
                const enemy = buildCombatantFromLoadout({
                    id: 'lorebook_char',
                    name: enemyName,
                    faction: DEFAULT_ENEMY_FACTION,
                    system: sys,
                    loadout: effectiveChar,
                });
                return combatServiceAdapter.startEncounterFromLoadouts([ally, enemy], seed ? { seed } : {});
            },
            result => {
                mergeEncounterResult(result, { resetSlots: true });
                setReport(formatLifecycleReport('战斗已由世界书配装初始化', result));
            },
        );
    }

    panel.querySelector('#amily2_combat_lb_refresh')
        ?.addEventListener('click', () => void refreshLorebookLoadoutPreview(), { signal });
    panel.querySelector('#amily2_combat_lb_system')
        ?.addEventListener('change', () => void refreshLorebookLoadoutPreview(), { signal });
    panel.querySelector('#amily2_combat_lb_start')
        ?.addEventListener('click', startLorebookEncounter, { signal });

    panel.querySelector('#amily2_combat_start')
        ?.addEventListener('click', startEncounter, { signal });
    panel.querySelector('#amily2_combat_legacy_start')
        ?.addEventListener('click', startLegacyEncounter, { signal });
    panel.querySelector('#amily2_combat_source_refresh')
        ?.addEventListener('click', () => void refreshSourceCatalog(), { signal });
    panel.querySelector('#amily2_combat_character_table')
        ?.addEventListener('change', event => handleSourceTableChange(event.currentTarget), { signal });
    panel.querySelector('#amily2_combat_skill_table')
        ?.addEventListener('change', event => handleSourceTableChange(event.currentTarget), { signal });
    panel.querySelector('#amily2_combat_source_mapping')
        ?.addEventListener('change', event => {
            if (event.target instanceof HTMLSelectElement) {
                handleSourceMappingChange(event.target);
            }
        }, { signal });
    panel.querySelector('#amily2_combat_source_rows')
        ?.addEventListener('change', event => {
            if (event.target instanceof HTMLInputElement
                && event.target.type === 'checkbox') {
                handleSourceRecordChange(event.target);
            } else if (event.target instanceof HTMLSelectElement
                && event.target.dataset.sourceFactionRecordId) {
                handleSourceFactionChange(event.target);
            }
        }, { signal });
    panel.querySelector('#amily2_combat_restore')
        ?.addEventListener('click', restoreEncounter, { signal });
    panel.querySelector('#amily2_combat_end')
        ?.addEventListener('click', () => endEncounter(), { signal });
    for (const node of panel.querySelectorAll('[data-lor]')) node.textContent = t('lor.' + node.dataset.lor);
    const auto = panel.querySelector('#amily2_combat_auto_push');
    auto.checked = Boolean(narration.auto);
    auto.addEventListener('change', () => narration.setAuto?.(auto.checked), { signal });
    panel.querySelector('#amily2_combat_retreat').addEventListener('click', () => endEncounter(true, true), { signal });
    panel.querySelector('#amily2_combat_end_push').addEventListener('click', () => endEncounter(true), { signal });
    panel.querySelector('#amily2_combat_push').addEventListener('click', () =>
        narration.advance().catch(error => setStatus(error.message, 'error')), { signal });
    panel.querySelector('#amily2_combat_add_slot')
        ?.addEventListener('click', () => {
            if (!isActiveEncounter() || uiState.slots.length >= MAX_ACTION_SLOTS) return;
            uiState.slots.push(createSlotModel());
            renderSlots();
        }, { signal });
    panel.querySelector('#amily2_combat_resolve')
        ?.addEventListener('click', resolveRound, { signal });
    panel.querySelector('#amily2_combat_slots')
        ?.addEventListener('change', event => {
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) {
                updateSlotFromControl(event.target);
            }
        }, { signal });
    panel.querySelector('#amily2_combat_slots')
        ?.addEventListener('click', event => {
            const button = event.target instanceof Element
                ? event.target.closest('[data-action="remove-slot"]')
                : null;
            const row = button?.closest('.am2-combat-slot');
            if (row?.dataset.slotId) removeSlot(row.dataset.slotId);
        }, { signal });
}

function handleChatChanged() {
    chatContextEpoch += 1;
    uiState.busy = false;
    clearSensitiveUi();
    setOperationStatus('');
    syncControls();
}

function unbindChatChangedListener() {
    if (!chatChangedBound) return;
    if (typeof eventSource?.off === 'function') {
        eventSource.off(event_types.CHAT_CHANGED, handleChatChanged);
    } else if (typeof eventSource?.removeListener === 'function') {
        eventSource.removeListener(event_types.CHAT_CHANGED, handleChatChanged);
    }
    chatChangedBound = false;
}

function bindChatChangedListener() {
    unbindChatChangedListener();
    if (typeof eventSource?.on !== 'function' || !event_types?.CHAT_CHANGED) return;
    eventSource.on(event_types.CHAT_CHANGED, handleChatChanged);
    chatChangedBound = true;
}

export function bindCombatPanel(root = document.getElementById('amily2_combat_panel'), options = {}) {
    narration = options;
    const panel = panelElement(root);
    if (!panel) return;
    if (boundPanel && boundPanel !== panel) unbindCombatPanel(boundPanel);
    boundPanel = panel;
    bindPanelEvents(panel);
    bindChatChangedListener();
    applyAccessDecision(getStandaloneAccessDecision());
    renderTableSource();
    renderEncounter();
    renderSlots();
    panel.querySelector('#amily2_combat_lb_refresh')?.click();
}

export function unbindCombatPanel(root = boundPanel) {
    if (root && boundPanel && root !== boundPanel) return;
    bindingAbortController?.abort();
    bindingAbortController = null;
    unbindChatChangedListener();
    removeNavigationEntry();
    boundPanel = null;
}

export function refreshCombatPanel() {
    if (!boundPanel) return false;
    applyAccessDecision(getStandaloneAccessDecision());
    renderTableSource();
    renderEncounter();
    renderSlots();
    if (!isActiveEncounter() && !uiState.busy) {
        void combatServiceAdapter.restoreEncounter({})
            .then(res => {
                if (res?.active && !isActiveEncounter()) {
                    mergeEncounterResult(res, { resetSlots: true });
                }
            })
            .catch(() => {});
    }
    byId('amily2_combat_lb_refresh')?.click();
    return uiState.allowed;
}
