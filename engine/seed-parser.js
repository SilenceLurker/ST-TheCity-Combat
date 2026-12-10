import { createCombatant, normalizeCombatMode } from './combatant.js';

const PROFILE_HEADER = /^【战斗档案·(.+?)】\s*$/gm;
const LC_COMPACT_FORMULA = /^\(\s*([+-]?\d+(?:\.\d+)?)\s*\+\s*(\d+)\s*\*\s*\(\s*([\u002b\u002d\u2212])\s*(\d+(?:\.\d+)?)\s*(\u2605)?\s*\)\s*\)$/;
const LC_TOKEN = /\{[^{}]*\}/g;
const LOR_DIE_TOKEN = /\[[^\[\]]*\]/g;

/**
 * Hard parser boundaries. These limits are exported so Type3 UI can mirror
 * maxlength/count hints without maintaining a second set of numbers.
 */
export const COMBAT_SEED_LIMITS = Object.freeze({
    totalInputChars: 131072,
    profileCount: 32,
    profileNameChars: 128,
    fieldNameChars: 64,
    fieldValueChars: 8192,
    skillsPerProfile: 64,
    skillLineChars: 16384,
    skillNameChars: 128,
    skillTypeChars: 64,
    skillFormulaChars: 4096,
    skillCostChars: 1024,
    skillEffectsChars: 8192,
    lcCoinsPerSkill: 64,
    lorDicePerSkill: 64,
});

export class CombatSeedLimitError extends RangeError {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'CombatSeedLimitError';
        this.code = code;
        this.limit = details.limit;
        this.actual = details.actual;
        this.field = details.field;
    }
}

/**
 * Parse the fixed LC L2 shorthand without evaluating arbitrary expressions.
 * Returns null for legacy or unrelated formula shapes.
 */
export function parseLcCompactFormula(value) {
    const source = String(value ?? '').trim();
    assertTextLimit(
        source,
        COMBAT_SEED_LIMITS.skillFormulaChars,
        'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        'LC compact formula',
        'formula',
    );
    const match = source.match(LC_COMPACT_FORMULA);
    if (!match) return null;

    const basePower = Number(match[1]);
    const coinCount = Number(match[2]);
    const magnitude = Number(match[4]);
    if (!Number.isFinite(basePower) || !Number.isFinite(magnitude)) {
        throw new TypeError('LC compact formula contains a non-finite number.');
    }
    if (!Number.isSafeInteger(coinCount) || coinCount < 1) {
        const error = new RangeError('LC compact formula coin count must be a positive safe integer.');
        error.code = 'COMBAT_SEED_LC_COIN_COUNT_INVALID';
        throw error;
    }
    assertCountLimit(
        coinCount,
        COMBAT_SEED_LIMITS.lcCoinsPerSkill,
        'COMBAT_SEED_TOO_MANY_LC_COINS',
        'LC compact formula coin count',
        'formula',
    );

    const coinValue = match[3] === '+' ? magnitude : -magnitude;
    const unbreakable = match[5] === '\u2605';
    const canonicalValue = coinValue >= 0 ? `+${coinValue}` : String(coinValue);
    const coinToken = `{${canonicalValue}${unbreakable ? '\u2605' : ''}}`;
    return {
        basePower,
        coinCount,
        coinValue,
        unbreakable,
        formula: coinToken.repeat(coinCount),
    };
}


/**
 * Parse one or more L2 worldbook combat profiles into engine-neutral combatants.
 * Unknown fields are retained as metadata for mode-specific resolvers.
 */
export function parseCombatProfiles(text, options = {}) {
    const source = String(text ?? '');
    assertTextLimit(
        source,
        COMBAT_SEED_LIMITS.totalInputChars,
        'COMBAT_SEED_INPUT_TOO_LARGE',
        'Combat seed input',
        'input',
    );
    const headers = [...source.matchAll(PROFILE_HEADER)];
    assertCountLimit(
        headers.length,
        COMBAT_SEED_LIMITS.profileCount,
        'COMBAT_SEED_TOO_MANY_PROFILES',
        'Combat profile count',
        'profiles',
    );
    const profiles = [];

    for (let index = 0; index < headers.length; index++) {
        const header = headers[index];
        const name = header[1].trim();
        assertTextLimit(
            name,
            COMBAT_SEED_LIMITS.profileNameChars,
            'COMBAT_SEED_PROFILE_NAME_TOO_LONG',
            'Combat profile name',
            'name',
        );
        const bodyStart = header.index + header[0].length;
        const bodyEnd = index + 1 < headers.length ? headers[index + 1].index : source.length;
        profiles.push(parseCombatProfile(name, source.slice(bodyStart, bodyEnd), options));
    }
    return profiles;
}

export function parseCombatProfile(name, body, options = {}) {
    const profileName = String(name ?? '').trim();
    const bodySource = String(body ?? '');
    assertTextLimit(
        profileName,
        COMBAT_SEED_LIMITS.profileNameChars,
        'COMBAT_SEED_PROFILE_NAME_TOO_LONG',
        'Combat profile name',
        'name',
    );
    assertTextLimit(
        bodySource,
        COMBAT_SEED_LIMITS.totalInputChars,
        'COMBAT_SEED_INPUT_TOO_LARGE',
        'Combat profile body',
        'body',
    );

    const fields = {};
    const skills = [];
    let inSkills = false;

    for (const rawLine of bodySource.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^技能\s*[:：]\s*$/.test(line)) {
            inSkills = true;
            continue;
        }
        if (inSkills && line.startsWith('-')) {
            assertCountLimit(
                skills.length + 1,
                COMBAT_SEED_LIMITS.skillsPerProfile,
                'COMBAT_SEED_TOO_MANY_SKILLS',
                `Combat profile "${profileName}" skill count`,
                'skills',
            );
            skills.push(parseSkill(line.slice(1).trim(), skills.length));
            continue;
        }

        const pair = line.match(/^([^:：]+)\s*[:：]\s*(.+)$/);
        if (pair) {
            inSkills = false;
            const fieldName = pair[1].trim();
            const fieldValue = pair[2].trim();
            assertTextLimit(
                fieldName,
                COMBAT_SEED_LIMITS.fieldNameChars,
                'COMBAT_SEED_FIELD_NAME_TOO_LONG',
                'Combat profile field name',
                fieldName,
            );
            assertTextLimit(
                fieldValue,
                COMBAT_SEED_LIMITS.fieldValueChars,
                'COMBAT_SEED_FIELD_VALUE_TOO_LONG',
                `Combat profile field "${fieldName}"`,
                fieldName,
            );
            fields[fieldName] = fieldValue;
        }
    }

    const hp = numberOrDefault(fields.HP, options.defaultHp ?? 10);
    const mode = normalizeCombatMode(fields.模式, options.defaultMode);
    const sanitySource = fields.SP ?? fields.理智 ?? fields.sanity;
    return {
        ...createCombatant({
            id: `${profileName}:${options.instance ?? 1}`,
            name: profileName,
            faction: fields.阵营 ?? options.defaultFaction ?? '中立',
            mode,
            hp,
            maxHp: numberOrDefault(fields.最大HP, hp),
            attackLevel: numberOrDefault(fields.攻击等级, 1),
            defenseLevel: numberOrDefault(fields.防御等级, 1),
            attackPower: numberOrDefault(fields.攻击力, 0),
            defensePower: numberOrDefault(fields.防御力, 0),
            speed: numberOrDefault(fields.速度, 0),
            sanity: sanitySource === undefined ? undefined : numberOrDefault(sanitySource, 0),
            resource: fields.资源 ?? '-',
            statuses: fields.当前状态 ?? '',
            notes: fields.备注 ?? '',
            passives: splitList(fields.被动),
            skills,
        }),
        metadata: fields,
    };
}

function parseSkill(raw, index) {
    assertTextLimit(
        raw,
        COMBAT_SEED_LIMITS.skillLineChars,
        'COMBAT_SEED_SKILL_LINE_TOO_LONG',
        `Combat skill line ${index + 1}`,
        'skill',
    );
    const [name = '', type = '攻击', formula = '-', cost = '-', effects = '-'] = raw
        .split('|')
        .map(part => part.trim());

    assertTextLimit(name, COMBAT_SEED_LIMITS.skillNameChars, 'COMBAT_SEED_SKILL_NAME_TOO_LONG', 'Combat skill name', 'skill.name');
    assertTextLimit(type, COMBAT_SEED_LIMITS.skillTypeChars, 'COMBAT_SEED_SKILL_TYPE_TOO_LONG', 'Combat skill type', 'skill.type');
    assertTextLimit(formula, COMBAT_SEED_LIMITS.skillFormulaChars, 'COMBAT_SEED_SKILL_FORMULA_TOO_LONG', 'Combat skill formula', 'skill.formula');
    assertTextLimit(cost, COMBAT_SEED_LIMITS.skillCostChars, 'COMBAT_SEED_SKILL_COST_TOO_LONG', 'Combat skill cost', 'skill.cost');
    assertTextLimit(effects, COMBAT_SEED_LIMITS.skillEffectsChars, 'COMBAT_SEED_SKILL_EFFECTS_TOO_LONG', 'Combat skill effects', 'skill.effects');

    const compact = parseLcCompactFormula(formula);
    assertFormulaUnitLimits(formula, compact);
    return {
        id: `skill-${index + 1}`,
        name: name || `未命名技能${index + 1}`,
        type: type || '攻击',
        formula: compact?.formula ?? (formula || '-'),
        ...(compact ? { basePower: compact.basePower } : {}),
        cost: cost || '-',
        effects: effects || '-',
    };
}

function assertFormulaUnitLimits(formula, compact) {
    const lcCoinCount = compact?.coinCount ?? countMatches(formula, LC_TOKEN);
    assertCountLimit(
        lcCoinCount,
        COMBAT_SEED_LIMITS.lcCoinsPerSkill,
        'COMBAT_SEED_TOO_MANY_LC_COINS',
        'LC coin count per skill',
        'skill.formula',
    );

    const lorDiceCount = countMatches(formula, LOR_DIE_TOKEN);
    assertCountLimit(
        lorDiceCount,
        COMBAT_SEED_LIMITS.lorDicePerSkill,
        'COMBAT_SEED_TOO_MANY_LOR_DICE',
        'LoR dice count per skill',
        'skill.formula',
    );
}

function countMatches(value, pattern) {
    return [...String(value ?? '').matchAll(pattern)].length;
}

function assertTextLimit(value, limit, code, label, field) {
    const actual = String(value ?? '').length;
    assertCountLimit(actual, limit, code, `${label} length`, field);
}

function assertCountLimit(actual, limit, code, label, field) {
    if (actual <= limit) return;
    throw new CombatSeedLimitError(
        code,
        `${label} exceeds hard limit ${limit} (received ${actual}).`,
        { limit, actual, field },
    );
}

function splitList(value) {
    return String(value ?? '')
        .split(/[，,]/)
        .map(item => item.trim())
        .filter(Boolean);
}

function numberOrDefault(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}
