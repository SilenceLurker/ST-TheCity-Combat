import { speedPresetFor } from './lor-speed.js';

function normalizedName(passive) {
    return String(typeof passive === 'string' ? passive : passive.name ?? '').normalize('NFKC').trim();
}

// Attribution treats these variants as one name, even in packs with local IDs.
export function lorPassiveGroup(passive) {
    const name = normalizedName(passive);
    const speed = speedPresetFor(typeof passive === 'string' ? { name } : passive);
    if (speed) return speed.uniqueGroup;
    if (/^手足之情(?:\s*\/\s*(?:精疲力尽|遍体鳞伤))?$/u.test(name)) return '手足之情';
    if (passive.uniqueGroup === undefined) return undefined;
    if (typeof passive.uniqueGroup !== 'string' || !passive.uniqueGroup.trim()) {
        throw new TypeError('被动的 uniqueGroup 必须是非空字符串。');
    }
    return passive.uniqueGroup.normalize('NFKC').trim();
}

export function assertUniqueLorPassives(passives) {
    const names = new Set();
    const groups = new Map();
    for (const passive of passives) {
        const name = normalizedName(passive);
        if (name && names.has(name)) throw new Error(`同名被动「${name}」只能装备一次（唯一被动）。`);
        if (name) names.add(name);
        const group = lorPassiveGroup(passive);
        if (!group) continue;
        if (groups.has(group)) {
            throw new Error(`「${groups.get(group)}」和「${name}」同属唯一被动「${group}」，只能装备一项。`);
        }
        groups.set(group, name);
    }
}
