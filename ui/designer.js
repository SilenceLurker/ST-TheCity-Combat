/**
 * Full-page drag-and-drop block designer for ST-Amily-Combat.
 * Supports Effect (`setup`/`trigger`/`execute`), LoR Combat Page (`dice[]`),
 * and LC Skill (`coins[]`), with nested control flow (`if`/`repeat`/`while`)
 * and live deterministic sandbox execution.
 */

import {
    ASSET_KINDS,
    ASSET_LICENSES,
    BLOCK_CATALOG,
    BLOCK_CATALOG_BY_OP,
    CARD_ROLES,
    CODEX_SCHEMA_VERSION,
    DEFAULT_ASSET_LICENSE,
    LC_COIN_KINDS,
    LC_SIN_AFFINITIES,
    LOR_DIE_CATEGORIES,
    LOR_DIE_TYPES,
    LOR_PAGE_KEYWORDS,
    LOR_RANGES,
    SETUP_HOOKS,
    TRIGGER_EVENTS,
    createDefaultBlock,
    validateCodexAsset,
} from '../codex/block-schema.js';
import { executeBlockList, runEffectAsset } from '../codex/block-executor.js';
import { evaluateAssetPowerBudget, evaluateEffectiveCost } from '../codex/power-budget.js';
import {
    DEFAULT_SQUAD_CAPS,
    MAX_SQUAD_CAP,
} from '../codex/block-schema.js';
import { getLocale, hasKey, setLocale, t } from '../i18n/index.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { initDesignerTutorial } from './designer-tutorial.js';

const LOCALE_STORAGE_KEY = 'st_thecity_combat_locale_v1';

function tr(key, fallback, params = {}) {
    return hasKey(key) ? t(key, params) : fallback;
}

function isEnglish() {
    return getLocale() === 'en-US';
}

function localizeBlockOp(spec) {
    return tr(`blocks.ops.${spec.op}`, spec.label || spec.op);
}

const PALETTE_GROUPS = [
    { id: 'character', title: '角色数值（最简原子块）' },
    { id: 'status', title: '效果施加 & 自身层数' },
    { id: 'dice', title: '骰子 / 硬币机制' },
    { id: 'control', title: '控制流 & 循环（可嵌套）' },
];

const FIELD_LABEL_ZH = Object.freeze({
    who: '对象',
    amount: '数值/表达式',
    damageType: '伤害来源',
    timing: '生效时机',
    statusId: '效果名称',
    stacks: '层数/强度',
    count: '次数/数量',
    expr: '目标表达式',
    mul: '分子',
    div: '分母',
    round: '取整方式',
    times: '次数',
    condition: '条件表达式',
    maxIterations: '循环上限',
    consumeCount: '消耗维度',
    field: '缩放维度',
    strategy: '弃牌策略',
    minDelta: '下限变化',
    maxDelta: '上限变化',
    dieType: '骰子类型',
    min: '最小点数',
    max: '最大点数',
    percent: '伤害百分比(%)',
});

const OPTION_LABEL_ZH = Object.freeze({
    // who 对象
    self: '自身 (self)',
    target: '目标 (target)',
    all_allies: '全体友方',
    all_enemies: '全体敌方',
    lowest_hp_ally: '体力最低友方',
    // damageType / dieType 伤害来源与骰子类型
    status: '状态伤害',
    slash: '斩击',
    pierce: '穿刺',
    blunt: '打击',
    true: '真实伤害',
    block: '格挡',
    evade: '闪避',
    // timing 生效时机
    this_scene: '本幕生效',
    next_scene: '下一幕生效',
    // round 取整方式
    ceil: '向上取整',
    floor: '向下取整',
    round: '四舍五入',
    // strategy 弃牌策略
    lowest_cost: '最低费手牌',
    highest_cost: '最高费手牌',
    random: '随机手牌',
    // stacks / count 维度
    stacks: '层数 / 强度',
    count: '次数 (LC)',
});

function localizeFieldLabel(field) {
    if (field.label && field.label !== field.key) return field.label;
    return FIELD_LABEL_ZH[field.key] || field.label || field.key;
}

function localizeOptionLabel(value) {
    return OPTION_LABEL_ZH[value] || value;
}

const LOR_HOOK_LABELS = {
    onRoll: '投掷时 (onRoll)',
    onClashWin: '拼点胜利 (onClashWin)',
    onClashLose: '拼点失败 (onClashLose)',
    onClashDraw: '拼点平局 (onClashDraw)',
    onHit: '命中时 (onHit)',
    onEvadeSuccess: '闪避成功 (onEvadeSuccess)',
    onBlockSuccess: '格挡成功 (onBlockSuccess)',
};

const LOR_KEYWORD_LABELS = {
    exhaust: '佚亡（使用后本场移除）',
    singleton: '独一（卡组无重复书页）',
    fleeting: '临时（幕末未使用则消失）',
    retain: '免弃（不会被弃牌效果丢弃）',
};

const LC_COIN_HOOK_LABELS = {
    onHit: '命中时 (onHit)',
    onHeadsHit: '正面命中 (onHeadsHit)',
    onTailsHit: '反面命中 (onTailsHit)',
};

function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function createBlankAsset(kind) {
    if (kind === ASSET_KINDS.SKILL_LOR) {
        return {
            schemaVersion: CODEX_SCHEMA_VERSION,
            kind: ASSET_KINDS.SKILL_LOR,
            id: 'lor.page.custom_1',
            name: '自定义战斗书页',
            system: 'lor',
            cost: 1,
            range: 'melee',
            description: '',
            tags: ['LoR'],
            author: '',
            version: '1.0.0',
            license: DEFAULT_ASSET_LICENSE,
            onUse: [],
            onCombatStart: [],
            dice: [
                {
                    category: 'offense',
                    dieType: 'slash',
                    min: 4,
                    max: 8,
                    reusable: false,
                    hooks: { onRoll: [], onClashWin: [], onHit: [] },
                },
            ],
        };
    }
    if (kind === ASSET_KINDS.SKILL_LC) {
        return {
            schemaVersion: CODEX_SCHEMA_VERSION,
            kind: ASSET_KINDS.SKILL_LC,
            id: 'lc.skill.custom_1',
            name: '自定义 LC 技能',
            system: 'lc',
            basePower: 4,
            coinPower: 3,
            offenseLevelOffset: 0,
            sinAffinity: 'wrath',
            damageType: 'slash',
            attackWeight: 1,
            description: '',
            tags: ['LC'],
            author: '',
            version: '1.0.0',
            license: DEFAULT_ASSET_LICENSE,
            onUse: [],
            onClashWin: [],
            onClashLose: [],
            coins: [
                { coinKind: 'normal', onHit: [], onHeadsHit: [], onTailsHit: [] },
                { coinKind: 'normal', onHit: [], onHeadsHit: [], onTailsHit: [] },
            ],
        };
    }
    return clone(BUILTIN_CODEX_PRESETS[0]);
}

let currentAsset = clone(BUILTIN_CODEX_PRESETS[0]);
let activeListPath = 'execute';
let dragPayload = null;

/**
 * Resolve a dot/bracket path into a block array inside `currentAsset`.
 * Examples:
 *   "execute"
 *   "setup.onRoundEnd"
 *   "dice.0.hooks.onRoll"
 *   "dice.0.hooks.onRoll.0.body"
 *   "coins.1.onHit"
 */
function resolveBlockListByPath(root, path) {
    const parts = String(path || '').split('.').filter(Boolean);
    let cursor = root;
    for (let i = 0; i < parts.length; i++) {
        const key = parts[i];
        if (cursor === null || cursor === undefined) return null;
        const isLast = i === parts.length - 1;
        if (cursor[key] === undefined) {
            if (isLast) {
                cursor[key] = [];
            } else {
                cursor[key] = /^\d+$/.test(parts[i + 1]) ? [] : {};
            }
        }
        cursor = cursor[key];
    }
    return Array.isArray(cursor) ? cursor : null;
}

function setActivePath(path) {
    activeListPath = path;
    const hint = document.getElementById('designer_active_slot_hint');
    if (hint) hint.textContent = `当前接收槽：${path}`;
    document.querySelectorAll('.drop-zone').forEach(el => {
        el.classList.toggle('active-target', el.dataset.path === path);
    });
}

function renderPalette() {
    const container = document.getElementById('designer_palette');
    if (!container) return;
    container.innerHTML = '';

    for (const group of PALETTE_GROUPS) {
        const groupEl = document.createElement('div');
        groupEl.className = 'palette-group';
        const titleEl = document.createElement('div');
        titleEl.className = 'palette-group-title';
        titleEl.textContent = group.title;
        groupEl.appendChild(titleEl);

        titleEl.textContent = group.id === 'character'
            ? tr('designer.character', group.title)
            : group.id === 'status'
                ? tr('designer.status', group.title)
                : group.id === 'control'
                    ? tr('designer.control', group.title)
                    : (isEnglish() ? 'Dice / Coin Mechanics' : group.title);

        for (const spec of BLOCK_CATALOG.filter(b => b.group === group.id)) {
            const item = document.createElement('div');
            item.className = 'palette-block';
            item.draggable = true;
            item.style.borderLeftColor = spec.color;
            const nestedBadge = spec.isContainer
                ? `<span class="tag-nested">${isEnglish() ? 'Nested' : '嵌套'}</span>`
                : '';
            item.innerHTML = `<span>${localizeBlockOp(spec)}</span>${nestedBadge}`;

            item.addEventListener('dragstart', e => {
                dragPayload = { source: 'palette', op: spec.op };
                e.dataTransfer.effectAllowed = 'copy';
                e.dataTransfer.setData('text/plain', JSON.stringify(dragPayload));
            });

            item.addEventListener('click', () => {
                const targetList = resolveBlockListByPath(currentAsset, activeListPath);
                if (!targetList) return;
                targetList.push(createDefaultBlock(spec.op));
                renderAll();
            });

            groupEl.appendChild(item);
        }
        container.appendChild(groupEl);
    }
}

function createDropZone(path, emptyHint = '将左侧积木拖拽到此处，或点击选中后从左侧添加') {
    const zone = document.createElement('div');
    zone.className = 'drop-zone';
    zone.dataset.path = path;
    if (path === activeListPath) zone.classList.add('active-target');

    const list = resolveBlockListByPath(currentAsset, path) || [];

    zone.addEventListener('click', e => {
        e.stopPropagation();
        setActivePath(path);
    });

    zone.addEventListener('dragover', e => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.add('drag-over');
    });

    zone.addEventListener('dragleave', e => {
        e.stopPropagation();
        zone.classList.remove('drag-over');
    });

    zone.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove('drag-over');
        const payload = dragPayload;
        dragPayload = null;
        if (!payload) return;

        const targetList = resolveBlockListByPath(currentAsset, path);
        if (!targetList) return;

        if (payload.source === 'palette') {
            targetList.push(createDefaultBlock(payload.op));
            setActivePath(path);
            renderAll();
            return;
        }

        if (payload.source === 'workspace') {
            // Prevent dropping a container into its own descendant path
            const movedPrefix = `${payload.fromPath}.${payload.index}`;
            if (path === movedPrefix || path.startsWith(`${movedPrefix}.`)) {
                return;
            }
            const sourceList = resolveBlockListByPath(currentAsset, payload.fromPath);
            if (!sourceList || payload.index < 0 || payload.index >= sourceList.length) return;
            const [moved] = sourceList.splice(payload.index, 1);
            targetList.push(moved);
            setActivePath(path);
            renderAll();
        }
    });

    if (list.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'drop-zone-empty';
        empty.textContent = emptyHint;
        zone.appendChild(empty);
    } else {
        list.forEach((block, index) => {
            zone.appendChild(renderBlockNode(block, path, index, list.length));
        });
    }

    return zone;
}

function renderBlockNode(block, parentPath, index, totalCount) {
    const spec = BLOCK_CATALOG_BY_OP[block.op];
    const node = document.createElement('div');
    node.className = 'block-node';
    node.style.borderLeftColor = spec?.color || '#d9a043';

    const header = document.createElement('div');
    header.className = 'block-node-header';
    header.draggable = true;
    header.addEventListener('dragstart', e => {
        e.stopPropagation();
        dragPayload = { source: 'workspace', fromPath: parentPath, index };
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', JSON.stringify(dragPayload));
    });

    const title = document.createElement('span');
    title.className = 'block-node-title';
    title.textContent = `⋮⋮ ${spec ? localizeBlockOp(spec) : block.op}`;
    header.appendChild(title);

    const controls = document.createElement('div');
    controls.className = 'block-node-controls';

    if (index > 0) {
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'btn btn-xs';
        upBtn.textContent = '↑';
        upBtn.addEventListener('click', e => {
            e.stopPropagation();
            const list = resolveBlockListByPath(currentAsset, parentPath);
            [list[index - 1], list[index]] = [list[index], list[index - 1]];
            renderAll();
        });
        controls.appendChild(upBtn);
    }
    if (index < totalCount - 1) {
        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'btn btn-xs';
        downBtn.textContent = '↓';
        downBtn.addEventListener('click', e => {
            e.stopPropagation();
            const list = resolveBlockListByPath(currentAsset, parentPath);
            [list[index + 1], list[index]] = [list[index], list[index + 1]];
            renderAll();
        });
        controls.appendChild(downBtn);
    }
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-xs btn-danger';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', e => {
        e.stopPropagation();
        const list = resolveBlockListByPath(currentAsset, parentPath);
        list.splice(index, 1);
        renderAll();
    });
    controls.appendChild(delBtn);

    header.appendChild(controls);
    node.appendChild(header);

    if (spec && spec.fields.length > 0) {
        const fieldsRow = document.createElement('div');
        fieldsRow.className = 'block-fields';
        const isRandomTarget = block.who === 'random_allies' || block.who === 'random_enemies';

        for (const field of spec.fields) {
            if (field.key === 'targetCount' && !isRandomTarget) {
                continue;
            }
            const wrap = document.createElement('label');
            wrap.className = 'block-field-inline';
            const fieldText = tr(`blocks.fields.${field.key}`, localizeFieldLabel(field));
            wrap.textContent = `${fieldText}:`;

            let inputEl;
            if (field.type === 'select') {
                inputEl = document.createElement('select');
                for (const optVal of field.options) {
                    const opt = document.createElement('option');
                    opt.value = optVal;
                    opt.textContent = tr(`blocks.options.${optVal}`, localizeOptionLabel(optVal));
                    if (String(block[field.key]) === optVal) opt.selected = true;
                    inputEl.appendChild(opt);
                }
                inputEl.addEventListener('change', () => {
                    const wasRandom = block.who === 'random_allies' || block.who === 'random_enemies';
                    block[field.key] = inputEl.value;
                    const nowRandom = block.who === 'random_allies' || block.who === 'random_enemies';
                    if (field.key === 'who' && wasRandom !== nowRandom) {
                        renderAll();
                        return;
                    }
                    syncJsonOutput();
                });
            } else {
                inputEl = document.createElement('input');
                inputEl.type = field.type === 'number' ? 'number' : 'text';
                inputEl.value = block[field.key] ?? field.default;
                if (field.type === 'expr') {
                    inputEl.size = Math.max(8, String(inputEl.value).length + 2);
                    inputEl.title = field.key === 'targetCount'
                        ? tr('designer.target_count_hint', '随机目标人数（1~7）')
                        : (isEnglish()
                            ? 'Enter a number (e.g. 5) or safe expression (e.g. self.stacks, ceil(self.stacks * 2 / 3), status(self, \'Charge\')).'
                            : '支持直接填数字（如 5），或写表达式（如 self.stacks、ceil(self.stacks * 2 / 3)、status(self, \'充能\')）。详见顶栏「📘 进阶：表达式」。');
                }
                inputEl.addEventListener('input', () => {
                    block[field.key] = field.type === 'number' ? Number(inputEl.value) : inputEl.value;
                    syncJsonOutput();
                });
            }
            wrap.appendChild(inputEl);
            fieldsRow.appendChild(wrap);
        }
        node.appendChild(fieldsRow);
    }

    if (spec?.isContainer) {
        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'nested-container';
        const bodyLabel = document.createElement('div');
        bodyLabel.className = 'nested-label';
        bodyLabel.textContent = block.op === 'if' ? '成立时执行 (then)' : '循环体执行 (body)';
        bodyWrap.appendChild(bodyLabel);
        bodyWrap.appendChild(createDropZone(`${parentPath}.${index}.body`, '拖入循环/分支内部积木'));
        node.appendChild(bodyWrap);

        if (block.op === 'if') {
            const elseWrap = document.createElement('div');
            elseWrap.className = 'nested-container';
            const elseLabel = document.createElement('div');
            elseLabel.className = 'nested-label';
            elseLabel.textContent = '否则执行 (else，可选)';
            elseWrap.appendChild(elseLabel);
            elseWrap.appendChild(createDropZone(`${parentPath}.${index}.elseBody`, '拖入 else 分支积木（可留空）'));
            node.appendChild(elseWrap);
        }
    }

    return node;
}

function renderMetadataSection() {
    const section = document.createElement('div');
    section.className = 'workspace-section';
    section.innerHTML = `<div class="workspace-section-header"><span>基础元数据 &amp; 共享授权协议</span></div>`;

    const grid = document.createElement('div');
    grid.className = 'form-grid';

    const fields = [
        { key: 'id', label: '唯一 ID' },
        { key: 'name', label: '显示名称' },
        { key: 'author', label: '作者' },
        { key: 'version', label: '版本' },
    ];
    for (const f of fields) {
        const wrap = document.createElement('div');
        wrap.className = 'form-field';
        wrap.innerHTML = `<label>${f.label}</label>`;
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.value = currentAsset[f.key] || '';
        inp.addEventListener('input', () => {
            currentAsset[f.key] = inp.value;
            syncJsonOutput();
        });
        wrap.appendChild(inp);
        grid.appendChild(wrap);
    }

    const licWrap = document.createElement('div');
    licWrap.className = 'form-field';
    licWrap.innerHTML = `<label>共享授权协议 (默认 CC-BY-NC-SA-4.0)</label>`;
    const licSel = document.createElement('select');
    const currentLicense = currentAsset.license || DEFAULT_ASSET_LICENSE;
    for (const lic of ASSET_LICENSES) {
        const opt = document.createElement('option');
        opt.value = lic.id;
        opt.textContent = lic.label;
        if (currentLicense === lic.id) opt.selected = true;
        licSel.appendChild(opt);
    }
    licSel.addEventListener('change', () => {
        currentAsset.license = licSel.value;
        syncJsonOutput();
    });
    licWrap.appendChild(licSel);
    grid.appendChild(licWrap);

    if (currentAsset.kind === ASSET_KINDS.SKILL_LOR || currentAsset.kind === ASSET_KINDS.SKILL_LC) {
        const roleWrap = document.createElement('div');
        roleWrap.className = 'form-field';
        roleWrap.innerHTML = `<label>卡片定位（常规 / 机制 Boss）</label>`;
        const roleSel = document.createElement('select');
        const currentRole = currentAsset.cardRole === 'boss_gimmick' ? 'boss_gimmick' : 'player';
        for (const r of CARD_ROLES) {
            const opt = document.createElement('option');
            opt.value = r.id;
            opt.textContent = r.label;
            if (currentRole === r.id) opt.selected = true;
            roleSel.appendChild(opt);
        }
        roleSel.addEventListener('change', () => {
            currentAsset.cardRole = roleSel.value;
            if (roleSel.value === 'boss_gimmick' && currentAsset.kind === ASSET_KINDS.SKILL_LOR) {
                currentAsset.cost = 0;
                renderAll();
                return;
            }
            syncJsonOutput();
        });
        roleWrap.appendChild(roleSel);
        grid.appendChild(roleWrap);
    }

    const sysKey = currentAsset.system === 'lc' ? 'lc' : 'lor';
    const defaultCaps = DEFAULT_SQUAD_CAPS[sysKey] || DEFAULT_SQUAD_CAPS.lor;

    const allyCapWrap = document.createElement('div');
    allyCapWrap.className = 'form-field';
    allyCapWrap.innerHTML = `<label>${tr('budget.ally_squad_cap', '我方小队上限')} (1~${MAX_SQUAD_CAP})</label>`;
    const allyCapInp = document.createElement('input');
    allyCapInp.type = 'number';
    allyCapInp.min = '1';
    allyCapInp.max = String(MAX_SQUAD_CAP);
    allyCapInp.value = currentAsset.allySquadCap ?? defaultCaps.allies;
    allyCapInp.addEventListener('input', () => {
        const num = Math.max(1, Math.min(MAX_SQUAD_CAP, Math.trunc(Number(allyCapInp.value) || defaultCaps.allies)));
        currentAsset.allySquadCap = num;
        syncJsonOutput();
    });
    allyCapWrap.appendChild(allyCapInp);
    grid.appendChild(allyCapWrap);

    const enemyCapWrap = document.createElement('div');
    enemyCapWrap.className = 'form-field';
    enemyCapWrap.innerHTML = `<label>${tr('budget.enemy_squad_cap', '敌方小队上限')} (1~${MAX_SQUAD_CAP})</label>`;
    const enemyCapInp = document.createElement('input');
    enemyCapInp.type = 'number';
    enemyCapInp.min = '1';
    enemyCapInp.max = String(MAX_SQUAD_CAP);
    enemyCapInp.value = currentAsset.enemySquadCap ?? defaultCaps.enemies;
    enemyCapInp.addEventListener('input', () => {
        const num = Math.max(1, Math.min(MAX_SQUAD_CAP, Math.trunc(Number(enemyCapInp.value) || defaultCaps.enemies)));
        currentAsset.enemySquadCap = num;
        syncJsonOutput();
    });
    enemyCapWrap.appendChild(enemyCapInp);
    grid.appendChild(enemyCapWrap);

    section.appendChild(grid);

    const descWrap = document.createElement('div');
    descWrap.className = 'form-field';
    descWrap.style.marginTop = '8px';
    descWrap.innerHTML = `<label>机制说明（给玩家看）</label>`;
    const descInp = document.createElement('input');
    descInp.type = 'text';
    descInp.value = currentAsset.description || '';
    descInp.addEventListener('input', () => {
        currentAsset.description = descInp.value;
        syncJsonOutput();
    });
    descWrap.appendChild(descInp);
    section.appendChild(descWrap);

    if (currentAsset.kind === ASSET_KINDS.SKILL_LOR || currentAsset.kind === ASSET_KINDS.SKILL_LC) {
        const rpWrap = document.createElement('div');
        rpWrap.className = 'form-field';
        rpWrap.style.marginTop = '8px';
        rpWrap.innerHTML = `<label>RP 演出 / 技能描写参考（可选，供 AI 叙事参考）</label>`;
        const rpInp = document.createElement('textarea');
        rpInp.rows = 2;
        rpInp.value = currentAsset.rpDescription || '';
        rpInp.placeholder = '例如：挥动漆黑长剑划出残影，借由光芒加速连斩……';
        rpInp.addEventListener('input', () => {
            currentAsset.rpDescription = rpInp.value;
            syncJsonOutput();
        });
        rpWrap.appendChild(rpInp);
        section.appendChild(rpWrap);
    }

    return section;
}

function renderEffectWorkspace(root) {
    root.appendChild(renderMetadataSection());

    // 1. Setup section
    const setupSec = document.createElement('div');
    setupSec.className = 'workspace-section';
    setupSec.innerHTML = `<div class="workspace-section-header"><span>1. SETUP 段（回合开始 / 回合结束 / 赋予时）</span></div>`;
    for (const hook of SETUP_HOOKS) {
        const box = document.createElement('div');
        box.className = 'hook-box';
        box.innerHTML = `<div class="hook-label"><span>${hook.label}</span></div>`;
        box.appendChild(createDropZone(`setup.${hook.id}`, `拖入 ${hook.id} 阶段积木（不需要可留空）`));
        setupSec.appendChild(box);
    }
    root.appendChild(setupSec);

    // 2. Trigger section
    const trigSec = document.createElement('div');
    trigSec.className = 'workspace-section';
    trigSec.innerHTML = `<div class="workspace-section-header"><span>2. TRIGGER 段（事件监听与触发条件）</span></div>`;

    const trigGrid = document.createElement('div');
    trigGrid.className = 'form-grid';

    const evWrap = document.createElement('div');
    evWrap.className = 'form-field';
    evWrap.innerHTML = `<label>监听事件</label>`;
    const evSel = document.createElement('select');
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '（无事件触发，仅走 setup）';
    evSel.appendChild(noneOpt);
    for (const ev of TRIGGER_EVENTS) {
        const opt = document.createElement('option');
        opt.value = ev.id;
        opt.textContent = ev.label;
        if (currentAsset.trigger?.event === ev.id) opt.selected = true;
        evSel.appendChild(opt);
    }
    evSel.addEventListener('change', () => {
        if (!evSel.value) {
            currentAsset.trigger = null;
        } else {
            currentAsset.trigger = {
                event: evSel.value,
                condition: currentAsset.trigger?.condition || 'self.stacks > 0',
            };
        }
        syncJsonOutput();
        refreshSandboxHookOptions();
    });
    evWrap.appendChild(evSel);
    trigGrid.appendChild(evWrap);

    const condWrap = document.createElement('div');
    condWrap.className = 'form-field';
    condWrap.innerHTML = `<label>触发条件表达式</label>`;
    const condInp = document.createElement('input');
    condInp.type = 'text';
    condInp.value = currentAsset.trigger?.condition || '';
    condInp.placeholder = '例如: self.stacks > 0';
    condInp.addEventListener('input', () => {
        if (!currentAsset.trigger) {
            currentAsset.trigger = { event: 'onRollOffenseDie', condition: condInp.value };
        } else {
            currentAsset.trigger.condition = condInp.value;
        }
        syncJsonOutput();
    });
    condWrap.appendChild(condInp);
    trigGrid.appendChild(condWrap);

    trigSec.appendChild(trigGrid);
    root.appendChild(trigSec);

    // 3. Execute section
    const execSec = document.createElement('div');
    execSec.className = 'workspace-section';
    execSec.innerHTML = `<div class="workspace-section-header"><span>3. EXECUTE 段（触发后执行的作用机理）</span></div>`;
    execSec.appendChild(createDropZone('execute', '拖入效果核心执行积木（如：造成体力伤害 + 缩放自身层数）'));
    root.appendChild(execSec);
}

function renderLorWorkspace(root) {
    root.appendChild(renderMetadataSection());

    const pageSec = document.createElement('div');
    pageSec.className = 'workspace-section';
    pageSec.innerHTML = `<div class="workspace-section-header"><span>书页属性 &amp; 书页级触发</span></div>`;

    const grid = document.createElement('div');
    grid.className = 'form-grid';

    const costWrap = document.createElement('div');
    costWrap.className = 'form-field';
    costWrap.innerHTML = `<label>光芒消耗 (Cost)</label>`;
    const costInp = document.createElement('input');
    costInp.type = 'number';
    costInp.value = currentAsset.cost ?? 1;
    costInp.addEventListener('input', () => {
        currentAsset.cost = Number(costInp.value);
        syncJsonOutput();
    });
    costWrap.appendChild(costInp);
    grid.appendChild(costWrap);

    const rangeWrap = document.createElement('div');
    rangeWrap.className = 'form-field';
    rangeWrap.innerHTML = `<label>射程类型</label>`;
    const rangeSel = document.createElement('select');
    for (const r of LOR_RANGES) {
        const opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = r.label;
        if (currentAsset.range === r.id) opt.selected = true;
        rangeSel.appendChild(opt);
    }
    rangeSel.addEventListener('change', () => {
        currentAsset.range = rangeSel.value;
        syncJsonOutput();
    });
    rangeWrap.appendChild(rangeSel);
    grid.appendChild(rangeWrap);

    const costModWrap = document.createElement('div');
    costModWrap.className = 'form-field';
    costModWrap.innerHTML = `<label>动态减费表达式（可选）</label>`;
    const costModInp = document.createElement('input');
    costModInp.type = 'text';
    costModInp.value = currentAsset.costModifierExpr || '';
    costModInp.placeholder = "例如: -min(2, floor(status(self, '充能') / 5))";
    costModInp.addEventListener('input', () => {
        currentAsset.costModifierExpr = costModInp.value;
        syncJsonOutput();
    });
    costModWrap.appendChild(costModInp);
    grid.appendChild(costModWrap);

    pageSec.appendChild(grid);

    const kwWrap = document.createElement('div');
    kwWrap.className = 'form-field';
    kwWrap.style.marginTop = '8px';
    kwWrap.innerHTML = `<label>书页关键字 (Keywords)</label>`;
    const kwRow = document.createElement('div');
    kwRow.style.display = 'flex';
    kwRow.style.flexWrap = 'wrap';
    kwRow.style.gap = '10px';
const LOR_VISIBLE_KEYWORDS = Object.freeze(['exhaust', 'singleton', 'fleeting']);
const currentKeywords = new Set(Array.isArray(currentAsset.keywords) ? currentAsset.keywords : []);
for (const kw of LOR_VISIBLE_KEYWORDS) {
        const lbl = document.createElement('label');
        lbl.style.display = 'flex';
        lbl.style.alignItems = 'center';
        lbl.style.gap = '4px';
        lbl.style.fontSize = '12px';
        lbl.style.color = 'var(--text-main)';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = currentKeywords.has(kw);
        cb.addEventListener('change', () => {
            if (cb.checked) currentKeywords.add(kw);
            else currentKeywords.delete(kw);
            currentAsset.keywords = [...currentKeywords];
            syncJsonOutput();
        });
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(LOR_KEYWORD_LABELS[kw] || kw));
        kwRow.appendChild(lbl);
    }
    kwWrap.appendChild(kwRow);
    pageSec.appendChild(kwWrap);

    for (const [hookKey, hookLabel, hint] of [
        ['onUse', '使用时 (onUse)', '拖入书页使用时积木（如：抽牌、回光芒、消耗充能）'],
        ['onCombatStart', '战斗开始时 (onCombatStart)', '拖入战斗开始时积木（如：全体友方增益、生成反击骰）'],
        ['onOneSided', '单方面攻击时 (onOneSided)', '拖入单方面攻击时积木（无对应拼点骰时触发）'],
        ['onDiscard', '被丢弃时 (onDiscard)', '拖入被弃牌时触发的积木（如：臼齿回光芒/抽牌）'],
    ]) {
        const hBox = document.createElement('div');
        hBox.className = 'hook-box';
        hBox.innerHTML = `<div class="hook-label"><span>${hookLabel}</span></div>`;
        hBox.appendChild(createDropZone(hookKey, hint));
        pageSec.appendChild(hBox);
    }

    root.appendChild(pageSec);

    // Dice list
    const diceSec = document.createElement('div');
    diceSec.className = 'workspace-section';
    const diceHeader = document.createElement('div');
    diceHeader.className = 'workspace-section-header';
    diceHeader.innerHTML = `<span>骰子列表（进攻 / 防御 / 闪避 / 反击）</span>`;
    const addDieBtn = document.createElement('button');
    addDieBtn.type = 'button';
    addDieBtn.className = 'btn btn-primary btn-xs';
    addDieBtn.textContent = '+ 添加骰子';
    addDieBtn.addEventListener('click', () => {
        currentAsset.dice.push({
            category: 'offense',
            dieType: 'slash',
            min: 4,
            max: 8,
            reusable: false,
            hooks: { onRoll: [], onClashWin: [], onHit: [] },
        });
        renderAll();
    });
    diceHeader.appendChild(addDieBtn);
    diceSec.appendChild(diceHeader);

    (currentAsset.dice || []).forEach((die, idx) => {
        const card = document.createElement('div');
        card.className = 'subcard';

        const cardHeader = document.createElement('div');
        cardHeader.className = 'subcard-header';
        cardHeader.innerHTML = `<span>骰子 #${idx + 1}</span>`;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-xs btn-danger';
        delBtn.textContent = '删除骰子';
        delBtn.addEventListener('click', () => {
            currentAsset.dice.splice(idx, 1);
            renderAll();
        });
        cardHeader.appendChild(delBtn);
        card.appendChild(cardHeader);

        const dGrid = document.createElement('div');
        dGrid.className = 'form-grid';

        const catWrap = document.createElement('div');
        catWrap.className = 'form-field';
        catWrap.innerHTML = `<label>骰子类别</label>`;
        const catSel = document.createElement('select');
        for (const c of LOR_DIE_CATEGORIES) {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.label;
            if (die.category === c.id) opt.selected = true;
            catSel.appendChild(opt);
        }
        catSel.addEventListener('change', () => {
            die.category = catSel.value;
            die.reusable = die.category === 'counter' || die.dieType === 'evade';
            renderAll();
        });
        catWrap.appendChild(catSel);
        dGrid.appendChild(catWrap);

        const typeWrap = document.createElement('div');
        typeWrap.className = 'form-field';
        typeWrap.innerHTML = `<label>子类型</label>`;
        const typeSel = document.createElement('select');
        for (const t of LOR_DIE_TYPES) {
            const opt = document.createElement('option');
            opt.value = t.id;
            opt.textContent = t.label;
            if (die.dieType === t.id) opt.selected = true;
            typeSel.appendChild(opt);
        }
        typeSel.addEventListener('change', () => {
            die.dieType = typeSel.value;
            die.reusable = die.category === 'counter' || die.dieType === 'evade';
            renderAll();
        });
        typeWrap.appendChild(typeSel);
        dGrid.appendChild(typeWrap);

        const minWrap = document.createElement('div');
        minWrap.className = 'form-field';
        minWrap.innerHTML = `<label>最小点数</label>`;
        const minInp = document.createElement('input');
        minInp.type = 'number';
        minInp.value = die.min;
        minInp.addEventListener('input', () => {
            die.min = Number(minInp.value);
            syncJsonOutput();
        });
        minWrap.appendChild(minInp);
        dGrid.appendChild(minWrap);

        const maxWrap = document.createElement('div');
        maxWrap.className = 'form-field';
        maxWrap.innerHTML = `<label>最大点数</label>`;
        const maxInp = document.createElement('input');
        maxInp.type = 'number';
        maxInp.value = die.max;
        maxInp.addEventListener('input', () => {
            die.max = Number(maxInp.value);
            syncJsonOutput();
        });
        maxWrap.appendChild(maxInp);
        dGrid.appendChild(maxWrap);

        card.appendChild(dGrid);

        const dieFlagRow = document.createElement('div');
        dieFlagRow.style.display = 'flex';
        dieFlagRow.style.gap = '12px';
        dieFlagRow.style.marginTop = '6px';
        const immLabel = document.createElement('label');
        immLabel.style.display = 'flex';
        immLabel.style.alignItems = 'center';
        immLabel.style.gap = '4px';
        immLabel.style.fontSize = '11px';
        immLabel.style.color = 'var(--text-main)';
        const immCb = document.createElement('input');
        immCb.type = 'checkbox';
        immCb.checked = Boolean(die.immuneToPower);
        immCb.addEventListener('change', () => {
            die.immuneToPower = immCb.checked;
            syncJsonOutput();
        });
        immLabel.appendChild(immCb);
        immLabel.appendChild(document.createTextNode('不受威力增减影响 (immuneToPower)'));
        dieFlagRow.appendChild(immLabel);
        card.appendChild(dieFlagRow);

        const dieRpWrap = document.createElement('div');
        dieRpWrap.className = 'form-field';
        dieRpWrap.style.marginTop = '6px';
        dieRpWrap.innerHTML = `<label>该骰子 RP 动作描写（可选）</label>`;
        const dieRpInp = document.createElement('input');
        dieRpInp.type = 'text';
        dieRpInp.value = die.rpDescription || '';
        dieRpInp.placeholder = '例如：顺势侧身闪避并回旋突刺……';
        dieRpInp.addEventListener('input', () => {
            die.rpDescription = dieRpInp.value;
            syncJsonOutput();
        });
        dieRpWrap.appendChild(dieRpInp);
        card.appendChild(dieRpWrap);

        // Relevant hooks for this die type
        const hookKeys = die.dieType === 'evade'
            ? ['onRoll', 'onEvadeSuccess', 'onClashDraw', 'onClashLose']
            : die.dieType === 'block'
                ? ['onRoll', 'onBlockSuccess', 'onClashWin', 'onClashDraw']
                : ['onRoll', 'onClashWin', 'onClashDraw', 'onHit'];

        for (const hKey of hookKeys) {
            const hBox = document.createElement('div');
            hBox.className = 'hook-box';
            hBox.innerHTML = `<div class="hook-label"><span>${LOR_HOOK_LABELS[hKey]}</span></div>`;
            hBox.appendChild(createDropZone(`dice.${idx}.hooks.${hKey}`, `拖入 ${LOR_HOOK_LABELS[hKey]} 积木`));
            card.appendChild(hBox);
        }

        diceSec.appendChild(card);
    });

    root.appendChild(diceSec);
}

function renderLcWorkspace(root) {
    root.appendChild(renderMetadataSection());

    const paramSec = document.createElement('div');
    paramSec.className = 'workspace-section';
    paramSec.innerHTML = `<div class="workspace-section-header"><span>LC 技能核心数值</span></div>`;

    const grid = document.createElement('div');
    grid.className = 'form-grid';

    const numFields = [
        { key: 'basePower', label: '基础威力' },
        { key: 'coinPower', label: '硬币威力 (+/-)' },
        { key: 'offenseLevelOffset', label: '攻击等级补正' },
        { key: 'attackWeight', label: '攻击容量 (群攻)' },
    ];
    for (const f of numFields) {
        const wrap = document.createElement('div');
        wrap.className = 'form-field';
        wrap.innerHTML = `<label>${f.label}</label>`;
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.value = currentAsset[f.key] ?? 0;
        inp.addEventListener('input', () => {
            currentAsset[f.key] = Number(inp.value);
            syncJsonOutput();
        });
        wrap.appendChild(inp);
        grid.appendChild(wrap);
    }

    const sinWrap = document.createElement('div');
    sinWrap.className = 'form-field';
    sinWrap.innerHTML = `<label>罪孽属性</label>`;
    const sinSel = document.createElement('select');
    for (const s of LC_SIN_AFFINITIES) {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = s.label;
        if (currentAsset.sinAffinity === s.id) opt.selected = true;
        sinSel.appendChild(opt);
    }
    sinSel.addEventListener('change', () => {
        currentAsset.sinAffinity = sinSel.value;
        syncJsonOutput();
    });
    sinWrap.appendChild(sinSel);
    grid.appendChild(sinWrap);

    paramSec.appendChild(grid);

    for (const [k, lbl] of [
        ['onBeforeAttack', '攻击前 (onBeforeAttack · 算基础/硬币/拼点威力)'],
        ['onUse', '使用时 (onUse)'],
        ['onClashWin', '拼点胜利 (onClashWin)'],
        ['onClashLose', '拼点失败 (onClashLose)'],
    ]) {
        const hBox = document.createElement('div');
        hBox.className = 'hook-box';
        hBox.innerHTML = `<div class="hook-label"><span>${lbl}</span></div>`;
        hBox.appendChild(createDropZone(k, `拖入 ${lbl} 积木`));
        paramSec.appendChild(hBox);
    }

    root.appendChild(paramSec);

    // Coins list
    const coinSec = document.createElement('div');
    coinSec.className = 'workspace-section';
    const coinHeader = document.createElement('div');
    coinHeader.className = 'workspace-section-header';
    coinHeader.innerHTML = `<span>硬币列表 (Coins)</span>`;
    const addCoinBtn = document.createElement('button');
    addCoinBtn.type = 'button';
    addCoinBtn.className = 'btn btn-primary btn-xs';
    addCoinBtn.textContent = '+ 添加硬币';
    addCoinBtn.addEventListener('click', () => {
        currentAsset.coins.push({ coinKind: 'normal', onHit: [], onHeadsHit: [], onTailsHit: [] });
        renderAll();
    });
    coinHeader.appendChild(addCoinBtn);
    coinSec.appendChild(coinHeader);

    (currentAsset.coins || []).forEach((coin, idx) => {
        const card = document.createElement('div');
        card.className = 'subcard';

        const cardHeader = document.createElement('div');
        cardHeader.className = 'subcard-header';
        cardHeader.innerHTML = `<span>硬币 #${idx + 1}</span>`;
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn btn-xs btn-danger';
        delBtn.textContent = '删除硬币';
        delBtn.addEventListener('click', () => {
            currentAsset.coins.splice(idx, 1);
            renderAll();
        });
        cardHeader.appendChild(delBtn);
        card.appendChild(cardHeader);

        const kindWrap = document.createElement('div');
        kindWrap.className = 'form-field';
        kindWrap.innerHTML = `<label>硬币类型</label>`;
        const kindSel = document.createElement('select');
        for (const k of LC_COIN_KINDS) {
            const opt = document.createElement('option');
            opt.value = k.id;
            opt.textContent = k.label;
            if (coin.coinKind === k.id) opt.selected = true;
            kindSel.appendChild(opt);
        }
        kindSel.addEventListener('change', () => {
            coin.coinKind = kindSel.value;
            syncJsonOutput();
        });
        kindWrap.appendChild(kindSel);
        card.appendChild(kindWrap);

        const coinRpWrap = document.createElement('div');
        coinRpWrap.className = 'form-field';
        coinRpWrap.style.marginTop = '6px';
        coinRpWrap.innerHTML = `<label>该硬币 RP 动作描写（可选）</label>`;
        const coinRpInp = document.createElement('input');
        coinRpInp.type = 'text';
        coinRpInp.value = coin.rpDescription || '';
        coinRpInp.placeholder = '例如：反手补刀撕裂伤口……';
        coinRpInp.addEventListener('input', () => {
            coin.rpDescription = coinRpInp.value;
            syncJsonOutput();
        });
        coinRpWrap.appendChild(coinRpInp);
        card.appendChild(coinRpWrap);

        for (const [hKey, hLabel] of Object.entries(LC_COIN_HOOK_LABELS)) {
            const hBox = document.createElement('div');
            hBox.className = 'hook-box';
            hBox.innerHTML = `<div class="hook-label"><span>${hLabel}</span></div>`;
            hBox.appendChild(createDropZone(`coins.${idx}.${hKey}`, `拖入 ${hLabel} 积木`));
            card.appendChild(hBox);
        }

        coinSec.appendChild(card);
    });

    root.appendChild(coinSec);
}

function renderWorkspace() {
    const root = document.getElementById('designer_workspace');
    const title = document.getElementById('designer_workspace_title');
    if (!root) return;
    root.innerHTML = '';

    document.querySelectorAll('.designer-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.kind === currentAsset.kind);
    });

    if (currentAsset.kind === ASSET_KINDS.EFFECT) {
        if (title) title.textContent = '效果 / 状态工作区（setup / trigger / execute）';
        renderEffectWorkspace(root);
    } else if (currentAsset.kind === ASSET_KINDS.SKILL_LOR) {
        if (title) title.textContent = 'LoR 战斗书页工作区（多骰子 + 进攻/防御/闪避/反击）';
        renderLorWorkspace(root);
    } else {
        if (title) title.textContent = 'LC 技能卡工作区（基础/硬币威力 + 硬币列表）';
        renderLcWorkspace(root);
    }
}

function refreshSandboxHookOptions() {
    const sel = document.getElementById('sb_target_hook');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '';

    const options = [];
    if (currentAsset.kind === ASSET_KINDS.EFFECT) {
        if (currentAsset.trigger?.event) {
            options.push({ value: 'effect:trigger', label: `触发段 (${currentAsset.trigger.event})` });
        }
        for (const h of SETUP_HOOKS) {
            options.push({ value: `effect:setup:${h.id}`, label: `Setup: ${h.label}` });
        }
    } else if (currentAsset.kind === ASSET_KINDS.SKILL_LOR) {
        options.push(
            { value: 'skill:onUse', label: '书页使用时 (onUse)' },
            { value: 'skill:onCombatStart', label: '战斗开始时 (onCombatStart)' },
            { value: 'skill:onOneSided', label: '单方面攻击时 (onOneSided)' },
            { value: 'skill:onDiscard', label: '被丢弃时 (onDiscard)' },
        );
        (currentAsset.dice || []).forEach((d, i) => {
            for (const hKey of Object.keys(d.hooks || {})) {
                if ((d.hooks[hKey] || []).length > 0) {
                    options.push({ value: `skill:dice.${i}.hooks.${hKey}`, label: `骰子 #${i + 1} · ${LOR_HOOK_LABELS[hKey] || hKey}` });
                }
            }
        });
    } else {
        options.push(
            { value: 'skill:onBeforeAttack', label: '攻击前 (onBeforeAttack)' },
            { value: 'skill:onUse', label: '使用时 (onUse)' },
            { value: 'skill:onClashWin', label: '拼点胜利 (onClashWin)' },
            { value: 'skill:onClashLose', label: '拼点失败 (onClashLose)' },
        );
        (currentAsset.coins || []).forEach((c, i) => {
            for (const hKey of ['onHit', 'onHeadsHit', 'onTailsHit']) {
                if ((c[hKey] || []).length > 0) {
                    options.push({ value: `skill:coins.${i}.${hKey}`, label: `硬币 #${i + 1} · ${LC_COIN_HOOK_LABELS[hKey]}` });
                }
            }
        });
    }

    for (const item of options) {
        const opt = document.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        if (item.value === prev) opt.selected = true;
        sel.appendChild(opt);
    }
}

function readSandboxEnv() {
    const selfStacks = Number(document.getElementById('sb_self_stacks')?.value || 0);
    const selfCount = Number(document.getElementById('sb_self_count')?.value || 0);
    const selfResource = Number(document.getElementById('sb_self_resource')?.value || 0);
    const selfHand = Number(document.getElementById('sb_self_hand')?.value || 4);
    const selfCharge = Number(document.getElementById('sb_self_charge')?.value || 0);
    const selfSingleton = Boolean(document.getElementById('sb_self_singleton')?.checked);
    const targetHp = Number(document.getElementById('sb_target_hp')?.value || 50);
    const targetStagger = Number(document.getElementById('sb_target_stagger')?.value || 30);
    const targetShield = Number(document.getElementById('sb_target_shield')?.value || 0);

    return {
        selfStacks,
        selfCount,
        selfActor: {
            hp: 50,
            maxHp: 50,
            stagger: 30,
            maxStagger: 30,
            resource: selfResource,
            maxResource: 10,
            handCount: selfHand,
            deckCount: 9,
            isSingleton: selfSingleton,
            statuses: selfCharge > 0 ? { '充能': { stacks: selfCharge, count: 0 } } : {},
        },
        targetActor: {
            hp: targetHp,
            maxHp: Math.max(50, targetHp),
            stagger: targetStagger,
            maxStagger: Math.max(30, targetStagger),
            shield: targetShield,
            statuses: { '流血': { stacks: 6, count: 2 }, '震颤': { stacks: 4, count: 2 } },
        },
    };
}

function runSandbox() {
    const traceEl = document.getElementById('designer_sandbox_trace');
    const summaryEl = document.getElementById('designer_sandbox_summary');
    const hookVal = document.getElementById('sb_target_hook')?.value || '';
    const sb = readSandboxEnv();

    try {
        const validated = validateCodexAsset(currentAsset);
        let result;
        if (hookVal === 'effect:trigger') {
            result = runEffectAsset(validated, {
                phase: 'trigger',
                event: validated.trigger?.event,
                self: { stacks: sb.selfStacks, count: sb.selfCount },
                target: sb.targetActor,
            });
        } else if (hookVal.startsWith('effect:setup:')) {
            const hook = hookVal.slice('effect:setup:'.length);
            result = runEffectAsset(validated, {
                phase: 'setup',
                hook,
                self: { stacks: sb.selfStacks, count: sb.selfCount },
                target: sb.targetActor,
            });
        } else if (hookVal.startsWith('skill:')) {
            const path = hookVal.slice('skill:'.length);
            const blocks = resolveBlockListByPath(validated, path) || [];
            result = executeBlockList(blocks, {
                mode: 'skill',
                self: sb.selfActor,
                target: sb.targetActor,
                event: { damage: 12, staggerDamage: 6, rolled: 7 },
            });
        } else {
            traceEl.textContent = '当前没有可执行的积木区段，请先拖入积木。';
            summaryEl.style.display = 'none';
            return;
        }

        if (!result.trace || result.trace.length === 0) {
            traceEl.textContent = '（执行完成，无状态变更或该区段为空）';
        } else {
            traceEl.innerHTML = result.trace
                .map((line, i) => `<div class="trace-line">${i + 1}. ${escapeHtml(line.text || JSON.stringify(line))}</div>`)
                .join('');
        }

        const st = result.state;
        const summaryParts = [];
        if (validated.kind === ASSET_KINDS.EFFECT) {
            summaryParts.push(`self.stacks=${st.self.stacks}, self.count=${st.self.count}${st.self.removed ? ' (已移除)' : ''}`);
        } else {
            summaryParts.push(`self.resource=${st.self.resource}, 威力修正=${st.modifiers.powerDelta >= 0 ? `+${st.modifiers.powerDelta}` : st.modifiers.powerDelta}, 追加重投=${st.modifiers.extraRerolls}`);
        }
        summaryParts.push(`target.hp=${st.target.hp}, target.stagger=${st.target.stagger}`);
        const nextStatuses = Object.entries(st.target.nextSceneStatuses || {});
        if (nextStatuses.length > 0) {
            summaryParts.push(`下一幕状态: ${nextStatuses.map(([k, v]) => `${k}×${v.stacks}`).join(', ')}`);
        }
        summaryEl.textContent = summaryParts.join(' | ');
        summaryEl.style.display = 'block';
    } catch (error) {
        traceEl.textContent = `执行错误：${error?.message || error}`;
        summaryEl.style.display = 'none';
    }
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function syncPowerBudget() {
    const badge = document.getElementById('budget_tier_badge');
    const scoreEl = document.getElementById('budget_score');
    const costEl = document.getElementById('budget_suggested_cost');
    const applyBtn = document.getElementById('budget_apply_cost_btn');
    const effCostEl = document.getElementById('budget_effective_cost');
    const squadNoticeEl = document.getElementById('budget_squad_notice');
    const warnEl = document.getElementById('budget_warning');
    const breakEl = document.getElementById('budget_breakdown');
    if (!badge || !scoreEl || !costEl) return;

    const evalRes = evaluateAssetPowerBudget(currentAsset);
    if (evalRes.exiledToOutskirts) {
        badge.textContent = tr('tiers.outskirts_exile', '首脑禁忌 · 驱逐郊区');
        badge.style.background = '#991b1b';
    } else {
        badge.textContent = tr(`tiers.${evalRes.tier.id}`, evalRes.tier.label);
        badge.style.background = evalRes.tier.color;
    }

    if (squadNoticeEl) {
        if (evalRes.usesSquadAllTarget) {
            const sysKey = currentAsset.system === 'lc' ? 'lc' : 'lor';
            const defCaps = DEFAULT_SQUAD_CAPS[sysKey] || DEFAULT_SQUAD_CAPS.lor;
            const allyCap = currentAsset.allySquadCap ?? defCaps.allies;
            const enemyCap = currentAsset.enemySquadCap ?? defCaps.enemies;
            squadNoticeEl.style.display = 'block';
            squadNoticeEl.textContent = `👥 ${tr('budget.squad_scope_notice', evalRes.squadScopeNotice, { allyCap, enemyCap })}`;
        } else {
            squadNoticeEl.style.display = 'none';
        }
    }
    scoreEl.textContent = String(evalRes.score);
    costEl.textContent = evalRes.exiledToOutskirts
        ? '已驱逐'
        : evalRes.isBossGimmick
            ? '0（变幻莫测）'
            : currentAsset.kind === ASSET_KINDS.SKILL_LC
                ? evalRes.suggestedSlot || String(evalRes.suggestedCost)
                : `${evalRes.suggestedCost} 光芒`;

    if (applyBtn) {
        const showApply = currentAsset.kind === ASSET_KINDS.SKILL_LOR
            && !evalRes.isBossGimmick
            && !evalRes.exiledToOutskirts
            && Number(currentAsset.cost ?? 0) !== evalRes.suggestedCost;
        applyBtn.style.display = showApply ? '' : 'none';
        applyBtn.dataset.suggestedCost = String(evalRes.suggestedCost);
    }

    if (effCostEl) {
        if (currentAsset.kind === ASSET_KINDS.SKILL_LOR && String(currentAsset.costModifierExpr || '').trim()) {
            const sb = readSandboxEnv();
            const eff = evaluateEffectiveCost(currentAsset, { self: sb.selfActor, target: sb.targetActor });
            effCostEl.style.display = 'block';
            if (eff.error) {
                effCostEl.style.color = '#ff9c99';
                effCostEl.textContent = `动态费用表达式错误：${eff.error}`;
            } else {
                effCostEl.style.color = '#9ab3f5';
                effCostEl.textContent = `按当前沙盒状态试算费用：基础 ${eff.baseCost} 费 → 有效 ${eff.effectiveCost} 费（变化 ${eff.delta >= 0 ? `+${eff.delta}` : eff.delta}）`;
            }
        } else {
            effCostEl.style.display = 'none';
        }
    }
    if (warnEl) {
        warnEl.textContent = evalRes.costWarning || '费用与强度预算匹配良好。';
        warnEl.style.color = (evalRes.exiledToOutskirts || (evalRes.costWarning && !evalRes.isBossGimmick && currentAsset.kind === ASSET_KINDS.SKILL_LOR))
            ? '#ff9c99'
            : '#8ee0b0';
    }
    if (breakEl) {
        breakEl.textContent = evalRes.breakdown.length > 0
            ? evalRes.breakdown.slice(0, 8).join(' · ')
            : '暂无强度构成项。';
    }
}

function syncJsonOutput() {
    syncPowerBudget();
    const out = document.getElementById('designer_json_output');
    const banner = document.getElementById('designer_status_banner');
    if (!out || !banner) return;
    try {
        const validated = validateCodexAsset(currentAsset);
        out.value = JSON.stringify(validated, null, 2);
        banner.className = 'status-banner ok';
        banner.textContent = `校验通过：${validated.kind} · ${validated.name}`;
    } catch (error) {
        out.value = JSON.stringify(currentAsset, null, 2);
        banner.className = 'status-banner err';
        banner.textContent = `校验提示：${error?.message || error}`;
    }
}

function syncStaticChromeTexts() {
    const brand = document.getElementById('designer_brand_title');
    if (brand) brand.textContent = `⚔️ ${tr('designer.title', 'TheCity 战斗积木工坊')}`;

    document.querySelectorAll('#designer_mode_tabs .designer-tab').forEach(btn => {
        const k = btn.dataset.kind;
        if (k) btn.textContent = tr(`app.asset.${k}`, btn.textContent);
    });

    const tutBtn = document.getElementById('designer_tutorial_btn');
    if (tutBtn) tutBtn.textContent = `📖 ${tr('designer.tutorial', '新手引导')}`;
    const exprBtn = document.getElementById('designer_expr_guide_btn');
    if (exprBtn) exprBtn.textContent = isEnglish() ? '📘 Expressions' : '📘 进阶：表达式';
    const impBtn = document.getElementById('designer_import_btn');
    if (impBtn) impBtn.textContent = tr('designer.import', '导入 JSON');
    const copyBtn = document.getElementById('designer_copy_btn');
    if (copyBtn) copyBtn.textContent = isEnglish() ? 'Copy JSON' : '复制成品';
    const dlBtn = document.getElementById('designer_download_btn');
    if (dlBtn) dlBtn.textContent = tr('designer.export', '导出 .json 成品');
    const runBtn = document.getElementById('designer_run_sandbox');
    if (runBtn) runBtn.textContent = `▶ ${tr('designer.run_sandbox', '运行试跑')}`;
    const applyBtn = document.getElementById('budget_apply_cost_btn');
    if (applyBtn) applyBtn.textContent = isEnglish() ? 'Apply Suggested' : '采纳推荐费';
}

function renderAll() {
    syncStaticChromeTexts();
    renderPalette();
    renderWorkspace();
    refreshSandboxHookOptions();
    syncJsonOutput();
}

function initDesigner() {
    const localeSelect = document.getElementById('designer_locale_select');
    try {
        const savedLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
        if (savedLocale) setLocale(savedLocale);
    } catch {
        // Ignore storage restrictions.
    }
    if (localeSelect) {
        localeSelect.value = getLocale();
        localeSelect.addEventListener('change', () => {
            const next = setLocale(localeSelect.value);
            document.documentElement.lang = next;
            try {
                localStorage.setItem(LOCALE_STORAGE_KEY, next);
            } catch {
                // Ignore storage restrictions.
            }
            renderAll();
        });
    }
    document.documentElement.lang = getLocale();
    renderPalette();

    const presetSel = document.getElementById('designer_preset_select');
    if (presetSel) {
        for (const p of BUILTIN_CODEX_PRESETS) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = `[${p.kind}] ${p.name}`;
            presetSel.appendChild(opt);
        }
        presetSel.addEventListener('change', () => {
            const found = BUILTIN_CODEX_PRESETS.find(p => p.id === presetSel.value);
            if (!found) return;
            currentAsset = clone(found);
            activeListPath = found.kind === ASSET_KINDS.EFFECT
                ? 'execute'
                : found.kind === ASSET_KINDS.SKILL_LOR
                    ? 'dice.0.hooks.onRoll'
                    : 'coins.0.onHit';
            renderAll();
            presetSel.value = '';
        });
    }

    document.querySelectorAll('.designer-tab').forEach(btn => {
        btn.addEventListener('click', () => {
            const kind = btn.dataset.kind;
            if (currentAsset.kind === kind) return;
            currentAsset = createBlankAsset(kind);
            activeListPath = kind === ASSET_KINDS.EFFECT
                ? 'execute'
                : kind === ASSET_KINDS.SKILL_LOR
                    ? 'dice.0.hooks.onRoll'
                    : 'coins.0.onHit';
            renderAll();
        });
    });

    document.getElementById('designer_run_sandbox')?.addEventListener('click', runSandbox);

    function guardOutskirtsExile() {
        const evalRes = evaluateAssetPowerBudget(currentAsset);
        if (!evalRes.exiledToOutskirts) return true;
        const banner = document.getElementById('designer_status_banner');
        const msg = `${evalRes.exileMessage}（强度分 ${evalRes.score}）`;
        if (banner) {
            banner.className = 'status-banner err';
            banner.textContent = `⚠️ ${msg}`;
        }
        if (typeof globalThis.alert === 'function') {
            globalThis.alert(`⚠️ 首脑执行通知\n\n${msg}\n\n请收敛一下数值再保存吧~`);
        }
        return false;
    }

    document.getElementById('designer_copy_btn')?.addEventListener('click', async () => {
        if (!guardOutskirtsExile()) return;
        const out = document.getElementById('designer_json_output');
        if (!out) return;
        try {
            await navigator.clipboard.writeText(out.value);
            const banner = document.getElementById('designer_status_banner');
            if (banner) banner.textContent = '已复制成品 JSON 到剪贴板。';
        } catch {
            out.select();
            document.execCommand('copy');
        }
    });

    document.getElementById('designer_download_btn')?.addEventListener('click', () => {
        if (!guardOutskirtsExile()) return;
        const validated = validateCodexAsset(currentAsset);
        const blob = new Blob([JSON.stringify(validated, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${validated.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
        a.click();
        URL.revokeObjectURL(url);
    });

    document.getElementById('designer_import_btn')?.addEventListener('click', () => {
        const out = document.getElementById('designer_json_output');
        const banner = document.getElementById('designer_status_banner');
        if (!out) return;
        try {
            const parsed = JSON.parse(out.value);
            currentAsset = validateCodexAsset(parsed);
            renderAll();
            if (banner) {
                banner.className = 'status-banner ok';
                banner.textContent = 'JSON 导入成功，画布已还原。';
            }
        } catch (error) {
            if (banner) {
                banner.className = 'status-banner err';
                banner.textContent = `导入失败：${error?.message || error}`;
            }
        }
    });

    document.getElementById('budget_apply_cost_btn')?.addEventListener('click', e => {
        const nextCost = Number(e.currentTarget?.dataset?.suggestedCost);
        if (Number.isFinite(nextCost) && currentAsset.kind === ASSET_KINDS.SKILL_LOR) {
            currentAsset.cost = Math.max(0, Math.trunc(nextCost));
            renderAll();
        }
    });

    document.getElementById('designer_sandbox_inputs')?.addEventListener('input', () => {
        syncPowerBudget();
    });
    document.getElementById('designer_sandbox_inputs')?.addEventListener('change', () => {
        syncPowerBudget();
    });

    renderAll();

    initDesignerTutorial({
        onLoadLorPreset: () => {
            const found = BUILTIN_CODEX_PRESETS.find(p => p.id === 'lor.page.light_barrage');
            if (!found) return;
            currentAsset = clone(found);
            activeListPath = 'dice.0.hooks.onRoll';
            renderAll();
        },
        onRunSandbox: () => {
            runSandbox();
        },
    });
}

initDesigner();
