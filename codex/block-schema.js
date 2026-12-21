/**
 * Declarative Block IR & Asset Schema for ST-Amily-Combat.
 *
 * Three asset kinds share one unified, eval-free atomic + nested block language:
 *   - `effect`    : Status / passive with `setup`, `trigger`, `execute` sections
 *   - `skill_lc`  : Limbus Company skill (base/coin power, offense level, coins[])
 *   - `skill_lor` : Library of Ruina combat page (cost, range, dice[] with offense/defense/counter)
 */

import { lorDeckLimits, validateDeckBonuses, validateLorDeck } from '../engine/lor-deck.js';
import { speedPresetFor } from '../engine/lor-speed.js';
import { assertUniqueLorPassives, lorPassiveGroup } from '../engine/lor-passives.js';

export const CODEX_SCHEMA_VERSION = 1;

export const DEFAULT_ASSET_LICENSE = 'CC-BY-NC-SA-4.0';

export const ASSET_LICENSES = Object.freeze([
    { id: 'CC-BY-NC-SA-4.0', label: 'CC BY-NC-SA 4.0（默认：署名-非商业-相同方式共享）' },
    { id: 'CC-BY-NC-ND-4.0', label: 'CC BY-NC-ND 4.0（署名-非商业-禁止演绎）' },
    { id: 'CC-BY-SA-4.0', label: 'CC BY-SA 4.0（署名-相同方式共享）' },
    { id: 'CC-BY-4.0', label: 'CC BY 4.0（仅要求署名）' },
    { id: 'CC0-1.0', label: 'CC0 1.0（公有领域贡献）' },
    { id: 'ALL-RIGHTS-RESERVED', label: '保留所有权利（仅限查看/个人游玩）' },
]);

export const CARD_ROLES = Object.freeze([
    { id: 'player', label: '常规玩家卡（参与费用校验）' },
    { id: 'boss_gimmick', label: '机制 Boss 卡（变幻莫测 · 0 费免算）' },
]);

export const CITY_TIERS = Object.freeze([
    { id: 'canard', label: '传闻', minScore: 0, color: '#8f9bb3' },
    { id: 'urban_myth', label: '都市怪谈', minScore: 14, color: '#5fa8d3' },
    { id: 'urban_legend', label: '都市传说', minScore: 24, color: '#4caf7d' },
    { id: 'urban_plague', label: '都市恶疾', minScore: 36, color: '#d9a043' },
    { id: 'urban_nightmare', label: '都市梦魇', minScore: 52, color: '#e07a3d' },
    { id: 'star_of_the_city', label: '都市之星', minScore: 72, color: '#c94a6a' },
    { id: 'impuritas_civitatis', label: '杂质', minScore: 100, color: '#a855f7' },
]);

export const ASSET_KINDS = Object.freeze({
    EFFECT: 'effect',
    SKILL_LC: 'skill_lc',
    SKILL_LOR: 'skill_lor',
    ACTOR: 'actor',
    KEY_PAGE_LOR: 'key_page_lor',
    IDENTITY_LC: 'identity_lc',
});

export const SETUP_HOOKS = Object.freeze([
    { id: 'onSceneStart', label: '幕开始' },
    { id: 'onPageEnd', label: '书页结束' },
    { id: 'onDamageDealt', label: '造成伤害' },
    { id: 'onApply', label: '赋予时 (onApply)' },
    { id: 'onBattleStart', label: '战斗开始 (onBattleStart)' },
    { id: 'onRoundStart', label: '回合开始 / 幕开始 (onRoundStart)' },
    { id: 'onRoundEnd', label: '回合结束 / 幕结束 (onRoundEnd)' },
]);

export const TRIGGER_EVENTS = Object.freeze([
    { id: 'onSceneStart', label: '幕开始时 (LoR)' },
    { id: 'onDamageDealt', label: '造成伤害时 (LoR)' },
    { id: 'onPageEnd', label: '书页结束时 (LoR)' },
    { id: 'onRollOffenseDie', label: '投掷进攻骰子时 (LoR)' },
    { id: 'onRollDefenseDie', label: '投掷防御骰子时 (LoR)' },
    { id: 'onRollAnyDie', label: '投掷任意战斗骰子时 (LoR)' },
    { id: 'onCoinFlip', label: '投掷硬币时 (LC)' },
    { id: 'onUse', label: '使用书页/技能时' },
    { id: 'onCombatStart', label: '战斗开始时' },
    { id: 'onClashWin', label: '拼点胜利时' },
    { id: 'onClashLose', label: '拼点失败时' },
    { id: 'onHit', label: '命中时' },
    { id: 'onHeadsHit', label: '正面命中时 (LC)' },
    { id: 'onTailsHit', label: '反面命中时 (LC)' },
    { id: 'onDamaged', label: '受到伤害时' },
    { id: 'onEvadeSuccess', label: '闪避成功时 (LoR)' },
    { id: 'onBlockSuccess', label: '格挡成功时 (LoR)' },
    { id: 'onKill', label: '击杀目标时' },
]);

export const LOR_DIE_CATEGORIES = Object.freeze([
    { id: 'offense', label: '进攻骰子' },
    { id: 'defense', label: '防御骰子' },
    { id: 'counter', label: '反击骰子 (待机复用)' },
]);

export const LOR_DIE_TYPES = Object.freeze([
    { id: 'slash', label: '斩击', category: 'offense' },
    { id: 'pierce', label: '穿刺', category: 'offense' },
    { id: 'blunt', label: '打击', category: 'offense' },
    { id: 'block', label: '格挡', category: 'defense' },
    { id: 'evade', label: '闪避 (胜出复用)', category: 'defense' },
]);

export const LOR_RANGES = Object.freeze([
    { id: 'melee', label: '近战' },
    { id: 'ranged', label: '远程' },
    { id: 'mass_individual', label: '广域·个体' },
    { id: 'mass_summation', label: '广域·合算' },
]);

export const LC_SIN_AFFINITIES = Object.freeze([
    { id: 'wrath', label: '暴怒' },
    { id: 'lust', label: '色欲' },
    { id: 'sloth', label: '怠惰' },
    { id: 'gluttony', label: '暴食' },
    { id: 'gloom', label: '忧郁' },
    { id: 'pride', label: '傲慢' },
    { id: 'envy', label: '嫉妒' },
    { id: 'none', label: '无罪孽' },
]);

export const LC_COIN_KINDS = Object.freeze([
    { id: 'normal', label: '普通硬币' },
    { id: 'unbreakable', label: '不可摧毁硬币' },
    { id: 'minus', label: '反转/减算硬币' },
]);

export const BLOCK_LIMITS = Object.freeze({
    maxNestingDepth: 6,
    maxBlocksPerList: 32,
    maxTotalSteps: 256,
    maxLoopIterations: 16,
    maxDicePerLorPage: 5,
    maxCoinsPerLcSkill: 8,
});

export const MAX_APPENDED_PAGE_DICE = 8;
export const MAX_SQUAD_CAP = 7;
export const DEFAULT_SQUAD_CAPS = Object.freeze({
    lor: Object.freeze({ allies: 5, enemies: 5 }),
    lc: Object.freeze({ allies: 7, enemies: 6 }),
});
export const ACTOR_TARGETS = Object.freeze([
    'self', 'target', 'all_allies', 'all_enemies', 'lowest_hp_ally', 'random_allies', 'random_enemies',
]);
export const LOR_PAGE_KEYWORDS = Object.freeze(['exhaust', 'fleeting', 'retain', 'singleton', 'equip', 'ego']);
const exprField = (key, value) => ({ key, label: key, type: 'expr', default: value });
const selectField = (key, options, value) => ({ key, label: key, type: 'select', options, default: value });
const statusFields = [selectField('who', ACTOR_TARGETS, 'target'),
    { key: 'statusId', label: '状态 ID', type: 'text', default: '流血' }];
const atom = (op, group, label, fields) => ({ op, group, label, fields,
    color: group === 'status' ? '#a3489b' : group === 'dice' ? '#2e7d62' : '#7a5cc7' });

/**
 * Palette catalog of atomic & control-flow blocks for both the executor and the
 * drag-and-drop visual designer UI.
 */
export const BLOCK_CATALOG = Object.freeze([
    // ── 角色伤害与回复（基础原子操作） ──
    {
        op: 'dealHpDamage',
        group: 'character',
        label: '造成体力伤害',
        color: '#c94a4a',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['target', 'self'], default: 'target' },
            { key: 'amount', label: '数值/表达式', type: 'expr', default: 'self.stacks' },
            { key: 'damageType', label: '伤害来源', type: 'select', options: ['status', 'slash', 'pierce', 'blunt', 'true'], default: 'status' },
        ],
    },
    {
        op: 'dealStaggerDamage',
        group: 'character',
        label: '造成混乱伤害',
        color: '#d9822b',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['target', 'self'], default: 'target' },
            { key: 'amount', label: '数值/表达式', type: 'expr', default: '3' },
        ],
    },
    {
        op: 'healHp',
        group: 'character',
        label: '恢复体力',
        color: '#3a9b6e',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '数值/表达式', type: 'expr', default: '5' },
        ],
    },
    {
        op: 'healStagger',
        group: 'character',
        label: '恢复混乱抗性',
        color: '#2e8b9b',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '数值/表达式', type: 'expr', default: '4' },
        ],
    },
    {
        op: 'modifySp',
        group: 'character',
        label: '增减理智 (SP)',
        color: '#4e6ec9',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '变化量/表达式', type: 'expr', default: '5' },
        ],
    },
    {
        op: 'modifyResource',
        group: 'character',
        label: '增减光芒 / 资源',
        color: '#c29b27',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '变化量/表达式', type: 'expr', default: '-1' },
        ],
    },
    {
        op: 'addShield',
        group: 'character',
        label: '获得护盾',
        color: '#4a85a8',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '护盾值/表达式', type: 'expr', default: '5' },
        ],
    },
    {
        op: 'drawCards',
        group: 'character',
        label: '抽取书页',
        color: '#7a5cc7',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['self', 'target'], default: 'self' },
            { key: 'amount', label: '张数', type: 'expr', default: '1' },
        ],
    },

    // ── 状态施加与自身层数操作 ──
    {
        op: 'applyStatus',
        group: 'status',
        label: '施加效果',
        color: '#a3489b',
        fields: [
            { key: 'who', label: '对象', type: 'select', options: ['target', 'self'], default: 'target' },
            { key: 'timing', label: '生效时机', type: 'select', options: ['this_scene', 'next_scene'], default: 'next_scene' },
            { key: 'statusId', label: '效果名称/ID', type: 'text', default: '流血' },
            { key: 'stacks', label: '层数/强度', type: 'expr', default: '2' },
            { key: 'count', label: '次数（LoR 封印、眩晕填持续幕数）', type: 'expr', default: '0' },
        ],
    },
    {
        op: 'setSelfStacks',
        group: 'status',
        label: '设置自身层数',
        color: '#8e3d86',
        fields: [
            { key: 'expr', label: '目标层数表达式', type: 'expr', default: 'ceil(self.stacks * 2 / 3)' },
        ],
    },
    {
        op: 'addSelfStacks',
        group: 'status',
        label: '增减自身层数',
        color: '#8e3d86',
        fields: [
            { key: 'amount', label: '变化量/表达式', type: 'expr', default: '-1' },
        ],
    },
    {
        op: 'scaleSelfStacks',
        group: 'status',
        label: '比例缩放自身层数',
        color: '#8e3d86',
        fields: [
            { key: 'mul', label: '分子', type: 'number', default: 2 },
            { key: 'div', label: '分母', type: 'number', default: 3 },
            { key: 'round', label: '取整方式', type: 'select', options: ['ceil', 'floor', 'round'], default: 'ceil' },
        ],
    },
    {
        op: 'addSelfCount',
        group: 'status',
        label: '增减自身次数 (LC)',
        color: '#8e3d86',
        fields: [
            { key: 'amount', label: '变化量/表达式', type: 'expr', default: '-1' },
        ],
    },
    {
        op: 'removeSelf',
        group: 'status',
        label: '移除自身效果',
        color: '#6b345c',
        fields: [],
    },

    // ── 骰子 / 硬币机制块 ──
    {
        op: 'modifyPower',
        group: 'dice',
        label: '当前骰子/硬币威力修正',
        color: '#2e7d62',
        fields: [
            { key: 'amount', label: '威力变化', type: 'expr', default: '1' },
        ],
    },
    {
        op: 'modifyNextDiePower',
        group: 'dice',
        label: '下一颗骰子威力修正',
        color: '#2e7d62',
        fields: [
            { key: 'amount', label: '威力变化', type: 'expr', default: '2' },
        ],
    },
    {
        op: 'rerollCurrentDie',
        group: 'dice',
        label: '额外重投当前骰子',
        color: '#1e6e8c',
        fields: [
            { key: 'times', label: '追加次数', type: 'expr', default: '1' },
        ],
    },
    {
        op: 'destroyTargetNextDie',
        group: 'dice',
        label: '摧毁目标下一颗骰子',
        color: '#a83c3c',
        fields: [exprField('count', '1')],
    },

    atom('consumeStatus', 'status', '消耗指定状态', [...statusFields, exprField('amount', '1'),
        selectField('consumeCount', ['stacks', 'count'], 'stacks')]),
    atom('scaleStatus', 'status', '缩放指定状态', [...statusFields,
        { key: 'mul', label: '分子', type: 'number', default: 2 },
        { key: 'div', label: '分母', type: 'number', default: 1 },
        selectField('round', ['ceil', 'floor', 'round'], 'floor'), selectField('field', ['stacks', 'count'], 'stacks')]),
    atom('triggerStatusNow', 'status', '立即结算指定状态', [...statusFields, exprField('times', '1')]),
    atom('modifyPageCost', 'character', '修改书页费用', [selectField('who', ['self','target'], 'self'),
        selectField('scope', ['same_name_in_hand','same_name_all','this_page','all_in_hand'], 'same_name_in_hand'),
        { key: 'pageName', label: '书页名', type: 'text', default: '' }, exprField('delta', '-1'), exprField('minCost', '0'),
        selectField('duration', ['this_scene','encounter'], 'encounter')]),
    atom('setMinSpeedDieInfinite', 'dice', '最低速度骰变为无限', [
        selectField('who', ['self'], 'self'), selectField('duration', ['this_scene'], 'this_scene')]),
    atom('addPageToHand', 'character', '直接置入手牌', [selectField('who', ACTOR_TARGETS, 'self'),
        { key: 'pageId', label: '书页 ID', type: 'text', default: '' }, exprField('amount', '1')]),
    atom('discardCards', 'character', '丢弃手牌', [selectField('who', ACTOR_TARGETS, 'self'),
        exprField('amount', '1'), selectField('strategy', ['random', 'lowest_cost', 'highest_cost', 'same_name'], 'lowest_cost'),
        selectField('destination', ['discard', 'deck_bottom'], 'discard')]),
    atom('destroyTargetCurrentDie', 'dice', '破坏对方当前骰子', []),
    atom('destroyRemainingDice', 'dice', '破坏本页全部剩余骰子', [selectField('who', ['target', 'self'], 'target')]),
    atom('appendDiscardedPageDice', 'dice', '追加被弃书页骰子', [exprField('maxDice', String(MAX_APPENDED_PAGE_DICE))]),
    atom('modifyDieBounds', 'dice', '修正当前骰子上下限', [exprField('minDelta', '0'), exprField('maxDelta', '2')]),
    atom('modifyAllDicePower', 'dice', '修正本页所有骰子威力', [exprField('amount', '1')]),
    atom('modifyRemainingDicePower', 'dice', '修正后续所有骰子威力', [exprField('amount', '1')]),
    atom('addCounterDie', 'dice', '追加待机反击骰子', [
        selectField('dieType', ['slash', 'pierce', 'blunt', 'block', 'evade'], 'slash'),
        exprField('min', '4'), exprField('max', '8')]),
    atom('setCounterPersistence', 'dice', '赋予本幕古老规则', [selectField('who', ['self', 'target'], 'self')]),
    atom('appendPageDie', 'dice', '在书页末尾追加骰子', [
        selectField('category', ['offense', 'defense', 'counter'], 'offense'),
        selectField('dieType', ['slash', 'pierce', 'blunt', 'block', 'evade'], 'slash'),
        exprField('min', '4'), exprField('max', '8')]),
    ...[['modifyBasePower', '修正基础威力'], ['modifyCoinPower', '修正硬币威力'],
        ['modifyClashPower', '修正拼点威力']].map(([op, label]) => atom(op, 'dice', label, [exprField('amount', '1')])),
    atom('modifyDamagePct', 'dice', '修正伤害百分比', [exprField('percent', '20')]),
    atom('reuseCoin', 'dice', '硬币再投', [exprField('times', '1')]),

    // ── 控制流 / 特殊嵌套块 ──
    {
        op: 'if',
        group: 'control',
        label: '条件分支 (如果)',
        color: '#3c5a99',
        isContainer: true,
        fields: [
            { key: 'condition', label: '条件表达式', type: 'expr', default: 'self.resource >= 1' },
        ],
    },
    {
        op: 'repeat',
        group: 'control',
        label: '定次循环 (重复 N 次)',
        color: '#3c5a99',
        isContainer: true,
        fields: [
            { key: 'times', label: '次数表达式', type: 'expr', default: '2' },
        ],
    },
    {
        op: 'while',
        group: 'control',
        label: '条件循环 (当满足时重复)',
        color: '#2d477d',
        isContainer: true,
        fields: [
            { key: 'condition', label: '继续条件', type: 'expr', default: 'self.resource >= 1' },
            { key: 'maxIterations', label: '最大循环上限', type: 'number', default: 10 },
        ],
    },
].map(spec => ({ ...spec, fields: [
    ...spec.fields.map(field => field.key === 'who' && !['setCounterPersistence', 'destroyRemainingDice', 'modifyPageCost', 'setMinSpeedDieInfinite'].includes(spec.op)
        ? { ...field, options: ACTOR_TARGETS } : field),
    ...(spec.fields.some(field => field.key === 'who') ? [exprField('targetCount', '2')] : []),
] })));

export const BLOCK_CATALOG_BY_OP = Object.freeze(
    Object.fromEntries(BLOCK_CATALOG.map(spec => [spec.op, spec])),
);

export function createDefaultBlock(op) {
    const spec = BLOCK_CATALOG_BY_OP[op];
    if (!spec) {
        throw new Error(`Unknown block op: ${op}`);
    }
    const block = { op };
    for (const field of spec.fields) {
        block[field.key] = field.default;
    }
    if (spec.isContainer) {
        block.body = [];
        if (op === 'if') {
            block.elseBody = [];
        }
    }
    return block;
}

export function validateBlockList(blocks, depth = 0, path = 'blocks') {
    if (!Array.isArray(blocks)) {
        throw new TypeError(`${path} must be an array.`);
    }
    if (depth > BLOCK_LIMITS.maxNestingDepth) {
        throw new RangeError(`${path} exceeds max nesting depth ${BLOCK_LIMITS.maxNestingDepth}.`);
    }
    if (blocks.length > BLOCK_LIMITS.maxBlocksPerList) {
        throw new RangeError(`${path} exceeds max block count ${BLOCK_LIMITS.maxBlocksPerList}.`);
    }
    return blocks.map((block, index) => validateBlock(block, depth, `${path}[${index}]`));
}

export function validateBlock(block, depth = 0, path = 'block') {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
        throw new TypeError(`${path} must be an object.`);
    }
    const spec = BLOCK_CATALOG_BY_OP[block.op];
    if (!spec) {
        throw new Error(`${path} has unsupported op "${String(block.op)}".`);
    }
    const normalized = { op: block.op };
    for (const field of spec.fields) {
        const raw = block[field.key] !== undefined ? block[field.key] : field.default;
        if (field.type === 'number') {
            const num = Number(raw);
            if (!Number.isFinite(num)) {
                throw new TypeError(`${path}.${field.key} must be a finite number.`);
            }
            normalized[field.key] = num;
        } else if (field.type === 'select') {
            const text = String(raw);
            if (!field.options.includes(text)) {
                throw new Error(`${path}.${field.key} must be one of [${field.options.join(', ')}].`);
            }
            normalized[field.key] = text;
        } else {
            normalized[field.key] = String(raw ?? '').trim();
        }
    }
    if (spec.isContainer) {
        normalized.body = validateBlockList(block.body ?? block.then ?? [], depth + 1, `${path}.body`);
        if (block.op === 'if') {
            normalized.elseBody = validateBlockList(block.elseBody ?? block.else ?? [], depth + 1, `${path}.elseBody`);
        }
    }
    return normalized;
}

export function validateCodexAsset(asset) {
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
        throw new TypeError('Codex asset must be a JSON object.');
    }
    assertAssetJson(asset);
    const kind = String(asset.kind || '');
    if (!Object.values(ASSET_KINDS).includes(kind)) {
        throw new Error(`Unsupported codex asset kind "${kind}".`);
    }
    const id = String(asset.id || '').trim();
    const name = String(asset.name || '').trim();
    if (!id) throw new Error('Codex asset requires a non-empty id.');
    if (!name) throw new Error('Codex asset requires a non-empty name.');

    const license = String(asset.license || DEFAULT_ASSET_LICENSE).trim() || DEFAULT_ASSET_LICENSE;

    const base = {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind,
        id,
        name,
        description: String(asset.description || '').trim(),
        tags: Array.isArray(asset.tags) ? asset.tags.map(t => String(t).trim()).filter(Boolean) : [],
        author: String(asset.author || '').trim(),
        version: String(asset.version || '1.0.0').trim(),
        license,
    };

    if (kind === ASSET_KINDS.ACTOR) {
        // Actor fields are intentionally open in Phase 2. Preserve the JSON
        // template while validating common engine stats and loot references.
        const actor = { ...JSON.parse(JSON.stringify(asset)), ...base };
        actor.system = String(asset.system || 'lor');
        if (!['lor', 'lc'].includes(actor.system)) throw new TypeError('Actor system must be lor or lc.');
        if (actor.system === 'lor' && actor.deckPageIds !== undefined) {
            actor.deckPageIds = validateLorDeck(equipmentStrings(actor.deckPageIds, 'deckPageIds'), lorDeckLimits(actor.passives));
        }
        for (const key of ['hp', 'maxHp', 'stagger', 'maxStagger', 'attackLevel', 'defenseLevel',
            'attackPower', 'defensePower', 'speed', 'maxResource', 'shield']) {
            if (actor[key] !== undefined && (typeof actor[key] !== 'number' || actor[key] < 0)) {
                throw new TypeError(`Actor ${key} must be a non-negative number.`);
            }
        }
        for (const [current, maximum] of [['hp', 'maxHp'], ['stagger', 'maxStagger']]) {
            if (actor[current] !== undefined && actor[maximum] !== undefined && actor[current] > actor[maximum]) {
                throw new RangeError(`Actor ${current} cannot exceed ${maximum}.`);
            }
        }
        if (asset.lootTable !== undefined) actor.lootTable = validateLootTable(asset.lootTable);
        return actor;
    }

    if (kind === ASSET_KINDS.KEY_PAGE_LOR || kind === ASSET_KINDS.IDENTITY_LC) {
        return validateEquipmentAsset(asset, base);
    }

    const system = kind === ASSET_KINDS.SKILL_LC ? 'lc'
        : kind === ASSET_KINDS.SKILL_LOR ? 'lor' : String(asset.system || 'lor');
    const squadDefaults = DEFAULT_SQUAD_CAPS[system === 'lc' ? 'lc' : 'lor'];
    for (const [field, fallback] of [['allySquadCap', squadDefaults.allies], ['enemySquadCap', squadDefaults.enemies]]) {
        const cap = asset[field] === undefined ? fallback : asset[field];
        if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_SQUAD_CAP) {
            throw new RangeError(`${field} must be a safe integer between 1 and ${MAX_SQUAD_CAP}.`);
        }
        base[field] = cap;
    }

    if (kind === ASSET_KINDS.EFFECT) {
        const setup = {};
        if (asset.setup && typeof asset.setup === 'object') {
            for (const hook of SETUP_HOOKS) {
                if (Array.isArray(asset.setup[hook.id]) && asset.setup[hook.id].length > 0) {
                    setup[hook.id] = validateBlockList(asset.setup[hook.id], 0, `setup.${hook.id}`);
                }
            }
        }
        const trigger = asset.trigger && typeof asset.trigger === 'object'
            ? {
                event: String(asset.trigger.event || 'onRollOffenseDie'),
                condition: String(asset.trigger.condition || 'self.stacks > 0').trim(),
            }
            : null;
        return {
            ...base,
            system: String(asset.system || 'lor'),
            stackMode: asset.stackMode === 'potency_count' ? 'potency_count' : 'stacks',
            setup,
            trigger,
            execute: validateBlockList(asset.execute || [], 0, 'execute'),
        };
    }

    if (kind === ASSET_KINDS.SKILL_LC) {
        const rawCoins = Array.isArray(asset.coins) ? asset.coins : [];
        if (rawCoins.length > BLOCK_LIMITS.maxCoinsPerLcSkill) {
            throw new RangeError(`LC skill cannot exceed ${BLOCK_LIMITS.maxCoinsPerLcSkill} coins.`);
        }
        return {
            ...base,
            system: 'lc',
            keywords: validateKeywords(asset.keywords),
            cardRole: asset.cardRole === 'boss_gimmick' ? 'boss_gimmick' : 'player',
            rpDescription: String(asset.rpDescription || '').trim(),
            basePower: assetNumber(asset.basePower ?? 4, 'basePower'),
            coinPower: assetNumber(asset.coinPower ?? 3, 'coinPower'),
            offenseLevelOffset: assetNumber(asset.offenseLevelOffset ?? 0, 'offenseLevelOffset'),
            sinAffinity: String(asset.sinAffinity || 'wrath'),
            damageType: String(asset.damageType || 'slash'),
            attackWeight: Math.max(1, Math.trunc(assetNumber(asset.attackWeight ?? 1, 'attackWeight'))),
            onUse: validateBlockList(asset.onUse || [], 0, 'onUse'),
            onBeforeAttack: validateBlockList(asset.onBeforeAttack ?? [], 0, 'onBeforeAttack'),
            onClashWin: validateBlockList(asset.onClashWin || [], 0, 'onClashWin'),
            onClashLose: validateBlockList(asset.onClashLose || [], 0, 'onClashLose'),
            coins: rawCoins.map((coin, idx) => ({
                coinKind: LC_COIN_KINDS.some(k => k.id === coin?.coinKind) ? coin.coinKind : 'normal',
                rpDescription: String(coin?.rpDescription || '').trim(),
                onHit: validateBlockList(coin?.onHit || [], 0, `coins[${idx}].onHit`),
                onHeadsHit: validateBlockList(coin?.onHeadsHit || [], 0, `coins[${idx}].onHeadsHit`),
                onTailsHit: validateBlockList(coin?.onTailsHit || [], 0, `coins[${idx}].onTailsHit`),
            })),
        };
    }

    // ASSET_KINDS.SKILL_LOR
    const rawDice = Array.isArray(asset.dice) ? asset.dice : [];
    const keywords = validateKeywords(asset.keywords, LOR_PAGE_KEYWORDS);
    if (keywords.includes('equip') && rawDice.length > 0) {
        throw new RangeError('LoR equip page cannot contain combat dice.');
    }
    if (rawDice.length > BLOCK_LIMITS.maxDicePerLorPage) {
        throw new RangeError(`LoR page cannot exceed ${BLOCK_LIMITS.maxDicePerLorPage} dice.`);
    }
    return {
        ...base,
        system: 'lor',
        keywords,
        ...(keywords.includes('ego') || asset.egoConfig !== undefined ? { egoConfig: normalizeEgo(asset.egoConfig) } : {}),
        ...(asset.pageRules ? { pageRules: validatePageRules(asset.pageRules) } : {}),
        onPageEnd: validateBlockList(asset.onPageEnd ?? [], 0, 'onPageEnd'),
        costModifierExpr: String(asset.costModifierExpr ?? '').trim(),
        cardRole: asset.cardRole === 'boss_gimmick' ? 'boss_gimmick' : 'player',
        rpDescription: String(asset.rpDescription || '').trim(),
        cost: Math.max(0, Math.trunc(assetNumber(asset.cost ?? 1, 'cost'))),
        range: LOR_RANGES.some(r => r.id === asset.range) ? asset.range : 'melee',
        onUse: validateBlockList(asset.onUse || [], 0, 'onUse'),
        onCombatStart: validateBlockList(asset.onCombatStart || [], 0, 'onCombatStart'),
        onDiscard: validateBlockList(asset.onDiscard ?? [], 0, 'onDiscard'),
        onOneSided: validateBlockList(asset.onOneSided ?? [], 0, 'onOneSided'),
        dice: rawDice.map((die, idx) => {
            const min = Math.max(0, Math.trunc(assetNumber(die?.min ?? 1, `dice[${idx}].min`)));
            const max = Math.max(min, Math.trunc(assetNumber(die?.max ?? min, `dice[${idx}].max`)));
            const category = LOR_DIE_CATEGORIES.some(c => c.id === die?.category) ? die.category : 'offense';
            const dieType = LOR_DIE_TYPES.some(t => t.id === die?.dieType) ? die.dieType : 'slash';
            const hooks = {};
            const rawHooks = die?.hooks && typeof die.hooks === 'object' ? die.hooks : {};
            for (const hookName of ['onRoll', 'onClashStart', 'onClashWin', 'onClashLose', 'onClashDraw', 'onHit', 'onEvadeSuccess', 'onBlockSuccess']) {
                if (Array.isArray(rawHooks[hookName]) && rawHooks[hookName].length > 0) {
                    hooks[hookName] = validateBlockList(rawHooks[hookName], 0, `dice[${idx}].hooks.${hookName}`);
                }
            }
            if (die?.immuneToPower !== undefined && typeof die.immuneToPower !== 'boolean') {
                throw new TypeError(`dice[${idx}].immuneToPower must be boolean.`);
            }
            return {
                category,
                dieType,
                min,
                max,
                immuneToPower: die?.immuneToPower ?? false,
                reusable: category === 'counter' || dieType === 'evade' ? true : Boolean(die?.reusable),
                rpDescription: String(die?.rpDescription || '').trim(),
                hooks,
            };
        }),
    };
}

function equipmentInteger(value, fallback, min, max, field) {
    value = value === undefined ? fallback : value;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`${field} must be an integer in ${min}..${max}.`);
    return value;
}

function equipmentObject(value, field) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${field} must be an object.`);
    return value;
}

function resistanceMap(value = {}) {
    equipmentObject(value, 'resistances');
    return Object.fromEntries(['slash', 'pierce', 'blunt'].map(type => {
        const multiplier = value[type] === undefined ? 1 : value[type];
        if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier < 0.25 || multiplier > 2) {
            throw new RangeError(`${type} resistance must be in 0.25..2.`);
        }
        return [type, multiplier];
    }));
}

function equipmentStrings(value = [], field) {
    if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !id.trim())) throw new TypeError(`${field} must contain non-empty string IDs.`);
    return value.map(id => id.trim());
}

function validatePageRules(rules) {
    const allowed = ['copyOpposingRolls', 'repeatOnKillOrStagger', 'destroyPendingOnHit', 'burstAtEnd',
        'lastDieTargetsWeakness', 'restoreLightOnKill', 'repeatWithLight'];
    for (const [key, value] of Object.entries(equipmentObject(rules, 'pageRules'))) {
        if (!allowed.includes(key) || typeof value !== 'boolean') throw new TypeError('Invalid page rule: ' + key);
    }
    return { ...rules };
}

function normalizeEgo(config = {}) {
    equipmentObject(config, 'egoConfig');
    const { scope = 'personal', oncePerEncounter = false, conditionNote = '', conditionExpr = '' } = config;
    if (!['personal', 'floor'].includes(scope) || typeof oncePerEncounter !== 'boolean'
        || typeof conditionNote !== 'string' || typeof conditionExpr !== 'string') throw new TypeError('Invalid egoConfig.');
    return { scope, oncePerEncounter, conditionNote: conditionNote.trim(), conditionExpr: conditionExpr.trim(),
        unlockEmotionLevel: equipmentInteger(config.unlockEmotionLevel, 1, scope === 'personal' ? 0 : 1, 5, 'unlockEmotionLevel'),
        cooldownEmotionCoins: equipmentInteger(config.cooldownEmotionCoins, 6, 0, 50, 'cooldownEmotionCoins') };
}

function lorLoadout(asset, passives) {
    const ids = (field, limit) => {
        const list = equipmentStrings(asset[field], field);
        if (list.length > limit) throw new RangeError(field + ' exceeds ' + limit);
        return list;
    };
    const egoPageIds = ids('egoPageIds', 5);
    const floorEgoPageIds = ids('floorEgoPageIds', 5);
    const ego = new Set([...egoPageIds, ...floorEgoPageIds]);
    if (ego.size !== egoPageIds.length + floorEgoPageIds.length) throw new Error('Duplicate E.G.O. page.');
    const ordinary = list => {
        if (list.some(id => ego.has(id))) throw new Error('E.G.O. pages must stay outside the deck.');
        return list;
    };
    const deck = list => validateLorDeck(ordinary(equipmentStrings(list, 'deckPageIds')), lorDeckLimits(passives));
    const stances = asset.stanceDecks === undefined ? [] : asset.stanceDecks;
    if (!Array.isArray(stances) || stances.length > 4) throw new RangeError('Invalid stanceDecks.');
    const seen = new Set();
    const stanceDecks = stances.map(stance => {
        const [id, name] = equipmentStrings([stance?.id, stance?.name], 'stance');
        if (seen.has(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) throw new Error('Invalid stance ID.');
        seen.add(id);
        const deckPageIds = deck(stance.deckPageIds);
        if (!deckPageIds.length) throw new Error('Empty stance deck.');
        return { id, name, deckPageIds, switchCost: equipmentInteger(stance.switchCost, 0, 0, 9, 'switchCost'),
            powerBonus: equipmentInteger(stance.powerBonus, 0, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 'powerBonus') };
    });
    return { deckPageIds: deck(asset.deckPageIds), startingHandPageIds: ordinary(ids('startingHandPageIds', 4)),
        egoPageIds, floorEgoPageIds, stanceDecks };
}

function equipmentPassives(value = [], isLor = false) {
    if (!Array.isArray(value) || (isLor && value.length > 12)) throw new RangeError('Invalid equipment passive array.');
    const normalized = value.map((passive, index) => {
        equipmentObject(passive, `passives[${index}]`);
        if (typeof passive.id !== 'string' || !passive.id.trim() || typeof passive.name !== 'string' || !passive.name.trim()) {
            throw new TypeError('A passive requires a non-empty id and name.');
        }
        const result = { id: passive.id.trim(), name: passive.name.trim() };
        const preset = isLor && speedPresetFor(result);
        if (preset) passive = { ...passive, ...preset };
        const group = isLor && lorPassiveGroup(passive);
        if (group) result.uniqueGroup = group;
        if (isLor && passive.personalEgoOnly !== undefined) {
            if (typeof passive.personalEgoOnly !== 'boolean') throw new TypeError('personalEgoOnly must be boolean.');
            result.personalEgoOnly = passive.personalEgoOnly;
        }
        if (isLor && passive.removeStatusOnStagger !== undefined) {
            if (typeof passive.removeStatusOnStagger !== 'string' || !passive.removeStatusOnStagger.trim()) {
                throw new TypeError('removeStatusOnStagger requires a status name.');
            }
            result.removeStatusOnStagger = passive.removeStatusOnStagger.trim();
        }
        if (isLor && passive.permanentBrokenDice !== undefined) {
            result.permanentBrokenDice = equipmentInteger(passive.permanentBrokenDice, 0, 0, 6, 'permanentBrokenDice');
        }
        if (isLor) result.cost = equipmentInteger(passive.cost, 0, 0, Number.MAX_SAFE_INTEGER, 'passive.cost');
        if (isLor && passive.speedDieBonuses !== undefined) {
            const b = equipmentObject(passive.speedDieBonuses, 'speedDieBonuses');
            result.speedDieBonuses = { baseBonus: equipmentInteger(b.baseBonus, 0, 0, 6, 'baseBonus'),
                emotionThreshold: equipmentInteger(b.emotionThreshold, 3, 0, 5, 'emotionThreshold'),
                bonusAtEmotion: equipmentInteger(b.bonusAtEmotion, 0, 0, 6, 'bonusAtEmotion') };
        }
        if (isLor && passive.emotionLimit !== undefined) {
            result.emotionLimit = equipmentInteger(passive.emotionLimit, 5, 0, 5, 'emotionLimit');
            result.releaseStatus = String(passive.releaseStatus ?? '');
        }
        if (isLor && passive.deckBonuses !== undefined) result.deckBonuses = validateDeckBonuses(passive.deckBonuses);
        if (passive.effect !== undefined) {
            if (passive.effect?.kind !== ASSET_KINDS.EFFECT) throw new TypeError('An embedded passive must be an effect asset.');
            result.effect = validateCodexAsset(passive.effect);
        }
        if (!isLor && passive.sinCondition !== undefined) {
            const condition = equipmentObject(passive.sinCondition, 'sinCondition');
            if (!LC_SIN_AFFINITIES.some(sin => sin.id === condition.sin)
                || !['owned', 'resonance'].includes(condition.mode)) throw new TypeError('Invalid passive sin condition.');
            result.sinCondition = { sin: condition.sin, mode: condition.mode,
                count: equipmentInteger(condition.count, undefined, 0, Number.MAX_SAFE_INTEGER, 'sinCondition.count') };
        }
        return result;
    });
    if (isLor) assertUniqueLorPassives(normalized);
    return normalized;
}

function validateEquipmentAsset(asset, base) {
    const lor = base.kind === ASSET_KINDS.KEY_PAGE_LOR;
    if (asset.cardRole !== undefined && !['player', 'boss_gimmick'].includes(asset.cardRole)) throw new TypeError('Invalid equipment cardRole.');
    const common = { ...base, system: lor ? 'lor' : 'lc', cardRole: asset.cardRole ?? 'player',
        rpDescription: String(asset.rpDescription ?? '').trim(),
        maxHp: equipmentInteger(asset.maxHp, lor ? 80 : 150, 1, 99999, 'maxHp'),
        hpResistances: resistanceMap(asset.hpResistances) };
    for (const field of ['level', 'attackLevel', 'defenseLevel']) {
        if (asset[field] !== undefined) common[field] = equipmentInteger(asset[field], 1, 1, Number.MAX_SAFE_INTEGER, field);
    }
    if (lor) {
        const dice = asset.speedDice === undefined ? [{ min: 2, max: 6 }] : asset.speedDice;
        const passives = equipmentPassives(asset.passives, true);
        if (!Array.isArray(dice) || !dice.length || dice.length > 6) throw new RangeError('speedDice must contain 1..6 dice.');
        return { ...common,
            maxStagger: equipmentInteger(asset.maxStagger, 40, 1, 99999, 'maxStagger'),
            maxLight: equipmentInteger(asset.maxLight, 3, 0, 9, 'maxLight'),
            speedDice: dice.map(die => {
                equipmentObject(die, 'speedDie');
                const min = equipmentInteger(die.min, undefined, 1, Number.MAX_SAFE_INTEGER, 'speedDie.min');
                return { min, max: equipmentInteger(die.max, undefined, min, Number.MAX_SAFE_INTEGER, 'speedDie.max') };
            }),
            staggerResistances: resistanceMap(asset.staggerResistances),
            passiveCostLimit: equipmentInteger(asset.passiveCostLimit, 8, 0, Number.MAX_SAFE_INTEGER, 'passiveCostLimit'),
            passives,
            exclusivePageIds: equipmentStrings(asset.exclusivePageIds, 'exclusivePageIds'),
            ...lorLoadout(asset, passives),
            lootTable: validateLootTable(asset.lootTable),
        };
    }
    const speedMin = equipmentInteger(asset.speedMin, 3, 1, Number.MAX_SAFE_INTEGER, 'speedMin');
    const thresholds = asset.staggerThresholds === undefined ? [0.7, 0.4] : asset.staggerThresholds;
    if (!Array.isArray(thresholds) || thresholds.some((value, index) => typeof value !== 'number'
        || !Number.isFinite(value) || value <= 0 || value >= 1 || (index > 0 && value >= thresholds[index - 1]))) {
        throw new RangeError('staggerThresholds must be strictly descending fractions between 0 and 1.');
    }
    const slots = asset.skillSlots === undefined ? {} : equipmentObject(asset.skillSlots, 'skillSlots');
    const skillSlots = Object.fromEntries(['skill1Id', 'skill2Id', 'skill3Id', 'defenseSkillId'].map(key => {
        const id = slots[key] === undefined ? (asset[key] ?? '') : slots[key];
        if (typeof id !== 'string') throw new TypeError(`${key} must be a string.`);
        return [key, id.trim()];
    }));
    return { ...common, speedMin,
        speedMax: equipmentInteger(asset.speedMax, 6, speedMin, Number.MAX_SAFE_INTEGER, 'speedMax'),
        defenseLevelOffset: equipmentInteger(asset.defenseLevelOffset, 0, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 'defenseLevelOffset'),
        staggerThresholds: [...thresholds], skillSlots,
        combatPassives: equipmentPassives(asset.combatPassives), supportPassives: equipmentPassives(asset.supportPassives),
    };
}

function validateKeywords(keywords = [], allowed) {
    if (!Array.isArray(keywords) || keywords.some(word => typeof word !== 'string'
        || !word.trim() || (allowed && !allowed.includes(word.trim())))) {
        throw new TypeError('keywords must be an array of supported non-empty strings.');
    }
    return [...new Set(keywords.map(word => word.trim()))];
}

function assetNumber(value, path) {
    const number = Number(value);
    if (!Number.isFinite(number) || Math.abs(number) > Number.MAX_SAFE_INTEGER) {
        throw new RangeError(`${path} must be a finite safe number.`);
    }
    return number;
}

function assertAssetJson(value, seen = new Set()) {
    if (typeof value === 'number') assetNumber(value, 'Asset number');
    if (['function', 'symbol', 'bigint'].includes(typeof value)) throw new TypeError('Asset must contain JSON data only.');
    if (!value || typeof value !== 'object') return;
    if (seen.has(value)) throw new TypeError('Asset must not contain circular references.');
    if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw new TypeError('Asset must contain plain JSON objects.');
    }
    seen.add(value);
    for (const item of Object.values(value)) assertAssetJson(item, seen);
    seen.delete(value);
}

export function validateLootTable(entries = []) {
    if (!Array.isArray(entries)) throw new TypeError('lootTable must be an array.');
    return entries.map((entry, index) => {
        if (!entry || typeof entry.assetId !== 'string' || !entry.assetId.trim()) {
            throw new TypeError(`lootTable[${index}] requires assetId.`);
        }
        if (!['guaranteed', 'first_clear', 'chance'].includes(entry.dropMode)) {
            throw new TypeError(`lootTable[${index}] has invalid dropMode.`);
        }
        if (entry.dropMode === 'chance'
            && (typeof entry.chance !== 'number' || !Number.isFinite(entry.chance) || entry.chance < 0 || entry.chance > 1)) {
            throw new RangeError(`lootTable[${index}].chance must be between 0 and 1.`);
        }
        return { assetId: entry.assetId.trim(), dropMode: entry.dropMode,
            ...(entry.dropMode === 'chance' ? { chance: entry.chance } : {}) };
    });
}
