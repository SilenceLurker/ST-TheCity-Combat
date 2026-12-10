export const COMBAT_MODES = Object.freeze({
    LOR: 'LoR',
    LC: 'LC',
    DND: 'DND',
});

export const COMBATANT_COLUMNS = Object.freeze([
    '角色名', '阵营', '模式', 'HP', '最大HP', '攻击等级', '防御等级', '速度', '资源值', '当前状态', '备注',
]);

const MODE_ALIASES = new Map([
    ['lor', COMBAT_MODES.LOR],
    ['图书馆', COMBAT_MODES.LOR],
    ['lc', COMBAT_MODES.LC],
    ['limbus', COMBAT_MODES.LC],
    ['边狱', COMBAT_MODES.LC],
    ['dnd', COMBAT_MODES.DND],
    ['d&d', COMBAT_MODES.DND],
]);

export function normalizeCombatMode(value, fallback = COMBAT_MODES.LC) {
    if (!value) return fallback;
    const normalized = String(value).trim();
    if (Object.values(COMBAT_MODES).includes(normalized)) return normalized;
    return MODE_ALIASES.get(normalized.toLowerCase()) || fallback;
}

export function parseResource(value) {
    const raw = String(value ?? '').trim();
    const match = raw.match(/^([^:：]+)\s*[:：]\s*(-?\d+(?:\.\d+)?)$/);
    if (!match) return { type: raw || '-', value: null, raw };
    return { type: match[1].trim(), value: Number(match[2]), raw };
}

export function formatResource(resource) {
    if (!resource?.type) return '-';
    return Number.isFinite(resource.value) ? `${resource.type}:${resource.value}` : resource.type;
}

export function parseStatuses(value) {
    if (Array.isArray(value)) return value.filter(Boolean).map(String);
    return String(value ?? '')
        .split(/[，,]/)
        .map(item => item.trim())
        .filter(Boolean);
}

export function createCombatant(input = {}) {
    const maxHp = positiveInteger(input.maxHp ?? input.hp, 10);
    const hp = clamp(integer(input.hp, maxHp), 0, maxHp);
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('Combatant name is required.');
    const mode = normalizeCombatMode(input.mode);
    const parsedResource = parseResource(input.resource);
    const hasExplicitSanity = input.sanity !== undefined && input.sanity !== null && input.sanity !== '';
    const resourceSanity = String(parsedResource.type).toUpperCase() === 'SP'
        ? parsedResource.value
        : null;
    const sanity = clamp(integer(hasExplicitSanity ? input.sanity : resourceSanity, 0), -45, 45);

    return {
        id: String(input.id ?? name),
        name,
        faction: String(input.faction ?? '中立').trim() || '中立',
        mode,
        hp,
        maxHp,
        attackLevel: Math.max(1, integer(input.attackLevel, 1)),
        defenseLevel: Math.max(1, integer(input.defenseLevel, 1)),
        attackPower: nonNegativeInteger(input.attackPower, 0),
        defensePower: nonNegativeInteger(input.defensePower, 0),
        speed: nonNegativeInteger(input.speed, 0),
        sanity,
        resource: mode === COMBAT_MODES.LC
            ? { type: 'SP', value: sanity, raw: `SP:${sanity}` }
            : parsedResource,
        statuses: parseStatuses(input.statuses),
        notes: String(input.notes ?? '').trim(),
        passives: Array.isArray(input.passives) ? input.passives.filter(Boolean) : [],
        skills: Array.isArray(input.skills) ? input.skills : [],
    };
}

export function combatantToTableRow(combatant) {
    return [
        combatant.name,
        combatant.faction,
        combatant.mode,
        String(combatant.hp),
        String(combatant.maxHp),
        String(combatant.attackLevel),
        String(combatant.defenseLevel),
        String(combatant.speed),
        formatCombatantResource(combatant),
        combatant.statuses.join(','),
        combatant.notes || '-',
    ];
}

/** LC persists its live sanity through the generic resource column. */
export function formatCombatantResource(combatant) {
    if (normalizeCombatMode(combatant?.mode) === COMBAT_MODES.LC) {
        return `SP:${clamp(integer(combatant?.sanity, 0), -45, 45)}`;
    }
    return formatResource(combatant?.resource);
}

function integer(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function positiveInteger(value, fallback) {
    return Math.max(1, integer(value, fallback));
}

function nonNegativeInteger(value, fallback) {
    return Math.max(0, integer(value, fallback));
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}
