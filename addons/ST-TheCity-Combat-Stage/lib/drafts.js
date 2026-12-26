import { check, choice, integer, line, safeId, uid } from './common.js';

export const DAMAGE = { slash: '斩击', pierce: '穿刺', blunt: '打击' };
export const DICE = { ...DAMAGE, block: '格挡', evade: '闪避' };
export const SINS = {
    wrath: '暴怒', lust: '色欲', sloth: '怠惰', gluttony: '暴食',
    gloom: '忧郁', pride: '傲慢', envy: '嫉妒', none: '无罪孽',
};

export function template(mode = 'lor', name = '') {
    const base = { id: uid(), mode, name, description: '', speedMin: 2, speedMax: 6 };
    return mode === 'lor' ? {
        ...base, maxHp: 80, maxStagger: 40, maxLight: 3, speedDice: 1,
        skills: [
            { name: '探路', cost: 0, dice: [{ type: 'pierce', min: 2, max: 5 }] },
            { name: '回身', cost: 1, dice: [{ type: 'block', min: 3, max: 6 }, { type: 'slash', min: 2, max: 4 }] },
            { name: '断流', cost: 2, dice: [{ type: 'slash', min: 5, max: 9 }, { type: 'blunt', min: 3, max: 6 }] },
        ],
    } : {
        ...base, maxHp: 150, level: 30, speedMin: 3,
        skills: [
            { name: '探路', basePower: 4, coinPower: 4, coins: 1, type: 'pierce', sin: 'pride' },
            { name: '回身', basePower: 4, coinPower: 3, coins: 2, type: 'slash', sin: 'wrath' },
            { name: '断流', basePower: 5, coinPower: 4, coins: 3, type: 'blunt', sin: 'gloom' },
        ],
    };
}

// The model never supplies IDs, hooks, executable blocks, permissions or remote paths.
export function validateDraft(raw) {
    check(raw && Array.isArray(raw.skills) && raw.skills.length === 3, '需要三项有名称的招式');
    const mode = choice(raw.mode, ['lor', 'lc'], '战斗体系');
    const speedMin = integer(raw.speedMin, '最低速度', 1, 99);
    const draft = {
        id: safeId(raw.id), mode, name: line(raw.name, '角色名'),
        description: String(raw.description ?? '').trim().slice(0, 1200),
        speedMin, speedMax: integer(raw.speedMax, '最高速度', speedMin, 99),
        maxHp: integer(raw.maxHp, '生命上限', 1, 99999),
    };
    if (mode === 'lor') Object.assign(draft, {
        maxStagger: integer(raw.maxStagger, '混乱抗性', 1, 99999),
        maxLight: integer(raw.maxLight, '初始光芒上限', 0, 9),
        speedDice: integer(raw.speedDice, '基础速度骰', 1, 6),
    });
    else draft.level = integer(raw.level, '等级', 1, 999);
    const names = new Set();
    draft.skills = raw.skills.map((skill, i) => {
        const name = line(skill?.name, '第 ' + (i + 1) + ' 项招式名');
        check(!names.has(name), '三项招式不能重名');
        names.add(name);
        if (mode === 'lc') return {
            name, basePower: integer(skill.basePower, '基础威力', 0, 99),
            coinPower: integer(skill.coinPower, '硬币威力', -99, 99),
            coins: integer(skill.coins, '硬币数', 1, 8),
            type: choice(skill.type, Object.keys(DAMAGE), '攻击属性'),
            sin: choice(skill.sin, Object.keys(SINS), '罪孽属性'),
        };
        check(Array.isArray(skill.dice) && skill.dice.length >= 1 && skill.dice.length <= 5, name + '需要 1 至 5 颗骰子');
        const dice = skill.dice.map(d => {
            const min = integer(d?.min, '骰子下限', 0, 99);
            return { type: choice(d.type, Object.keys(DICE), '骰子类型'), min, max: integer(d.max, '骰子上限', min, 99) };
        });
        return { name, cost: integer(skill.cost, '费用', 0, 9), dice };
    });
    return draft;
}

export function draftInstructions(mode) {
    const { id, ...example } = template(mode, '原创角色名');
    example.description = '简短的外貌、衣着、武器与性格，便于同一角色生成多种动作';
    return [
        '你是战斗角色设计师。根据用户设定创作一个可编辑的原创角色草稿。只返回一个 JSON 对象，无代码块或解释。字段和类型参照此例。',
        JSON.stringify(example), '用中文命名，三个招式名不同，不添加脚本或额外字段。数值为整数，速度范围 1 到 99，生命 1 到 99999。',
        mode === 'lor'
            ? '每页费用 0 到 9，1 到 5 颗骰子，type 取 slash/pierce/blunt/block/evade，0 ≤ min ≤ max ≤ 99。基础速度骰 1 到 6，通常为 1。maxLight 0 到 9。'
            : '等级 1 到 999。每招 1 到 8 枚硬币，基础威力 0 到 99，硬币威力 -99 到 99。type 取 slash/pierce/blunt，sin 取 ' + Object.keys(SINS).join('/') + '。',
    ].join('\n');
}

export function parseDraft(text, mode) {
    check(typeof text === 'string' && text.length > 0 && text.length < 32768, '模型未返回可用的角色 JSON');
    let raw;
    try {
        raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch {
        throw new Error('模型输出无法解析为 JSON，原草稿已保留');
    }
    check(raw && (!raw.mode || raw.mode === mode), '模型给出的战斗体系不匹配');
    return validateDraft({ ...raw, id: uid(), mode });
}

export function buildPack(input) {
    const d = validateDraft(input);
    const lor = d.mode === 'lor';
    const prefix = 'stage_' + d.mode + '_' + d.id;
    const common = { schemaVersion: 1, system: d.mode, license: 'ALL-RIGHTS-RESERVED', tags: [d.name] };
    const skills = d.skills.map((s, i) => {
        const head = { ...common, id: prefix + '_s' + (i + 1), name: s.name };
        if (lor) return {
            ...head, kind: 'skill_lor', cost: s.cost, range: 'melee',
            dice: s.dice.map(({ type, min, max }) => ({
                category: ['block', 'evade'].includes(type) ? 'defense' : 'offense', dieType: type, min, max,
            })),
        };
        return {
            ...head, kind: 'skill_lc', basePower: s.basePower, coinPower: s.coinPower,
            sinAffinity: s.sin, damageType: s.type,
            coins: Array.from({ length: s.coins }, () => ({ coinKind: s.coinPower < 0 ? 'minus' : 'normal' })),
        };
    });
    const base = { ...common, id: prefix, name: d.name + (lor ? '之页' : ' · 人格'), description: d.description, maxHp: d.maxHp };
    const core = lor ? {
        ...base, kind: 'key_page_lor', maxStagger: d.maxStagger, maxLight: d.maxLight,
        speedDice: Array.from({ length: d.speedDice }, () => ({ min: d.speedMin, max: d.speedMax })),
        deckPageIds: skills.flatMap(s => Array(3).fill(s.id)),
    } : {
        ...base, kind: 'identity_lc', level: d.level, speedMin: d.speedMin, speedMax: d.speedMax,
        skillSlots: { skill1Id: skills[0].id, skill2Id: skills[1].id, skill3Id: skills[2].id },
    };
    return [core, ...skills];
}
