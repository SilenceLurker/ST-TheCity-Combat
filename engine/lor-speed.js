// Base slots, passive slots and the universal emotion IV bonus are independent.
function speedPreset(tier, name, cost, baseBonus, bonusAtEmotion = 0) {
    return Object.freeze({ id: 'lor.speed.' + tier, name, cost, uniqueGroup: '速战速决',
        speedDieBonuses: Object.freeze({ baseBonus, emotionThreshold: 3, bonusAtEmotion }) });
}

export const SPEED_PRESETS = Object.freeze([
    speedPreset(1, '速战速决Ⅰ', 4, 1),
    speedPreset(2, '速战速决Ⅱ', 8, 2),
    speedPreset(3, '速战速决Ⅲ', 6, 1, 1),
]);

export function speedPresetFor(passive) {
    const byId = SPEED_PRESETS.find(p => p.id === passive.id);
    if (byId) return byId;
    // Older packs use local IDs and names such as "速战速决 3".
    const match = /^速战速决\s*([123]|I{1,3})?$/u.exec(String(passive.name ?? '').normalize('NFKC').trim());
    if (!match) return null;
    const tier = match[1] ?? '1';
    return SPEED_PRESETS[(Number(tier) || tier.length) - 1];
}

function stacks(actor, key) {
    const value = actor.statusEffects?.[key] ?? actor.statuses?.[key];
    return value?.stacks ?? (Array.isArray(actor.statuses) && actor.statuses.includes(key) ? 1 : 0);
}

export const SPEED_STATUSES = ['封印', '眩晕'];

// Keep different expiry times independent. A one-scene seal must not
// acquire the remaining lifetime of an earlier, longer seal.
export function mergeSpeedStatus(current, added, elapsed = 0) {
    const byDuration = new Map();
    for (const [status, age] of [[current, elapsed], [added, 0]]) {
        if (!status?.stacks) continue;
        let remaining = status.stacks;
        for (const part of status.durations ?? [status]) {
            const count = Math.max(1, part.count || 1) - age;
            const amount = Math.min(remaining, part.stacks);
            remaining -= amount;
            if (count > 0 && amount > 0) byDuration.set(count, (byDuration.get(count) ?? 0) + amount);
        }
    }
    const durations = Array.from(byDuration, ([count, stacks]) => ({ count, stacks }));
    if (durations.length < 2) return durations[0];
    return { stacks: durations.reduce((n, d) => n + d.stacks, 0), count: Math.max(...byDuration.keys()), durations };
}

export function expireSpeedStatuses(actor) {
    for (const key of SPEED_STATUSES) {
        const status = actor.statusEffects?.[key];
        if (!status && !actor.statuses?.includes(key)) continue;
        actor.sceneStatuses = [...new Set([...(actor.sceneStatuses ?? []), key])];
        const next = mergeSpeedStatus(status, actor.nextSceneStatuses?.[key], 1);
        if (next) (actor.nextSceneStatuses ??= {})[key] = next;
    }
}

// Rebuild from the independent sources. Recovering from stagger must never
// repair a permanently broken slot or clear a seal with time remaining.
export function refreshSpeedDice(actor) {
    if (!actor.speedDice?.length) return actor;
    const permanent = (actor.passives ?? []).reduce((n, p) => n + (p.permanentBrokenDice ?? 0), 0);
    const sealed = stacks(actor, '封印');
    const locked = stacks(actor, '眩晕') > 0;
    actor.speedDice = actor.speedDice.map((die, index) => {
        const reasons = [];
        if (index < permanent) reasons.push('永久破碎');
        else if (index < permanent + sealed) reasons.push('封印');
        if (actor.staggered) reasons.push('混乱');
        if (locked) reasons.push('眩晕');
        if (!reasons.length) return die.beforeDisable ?? die;
        return { min: die.min, max: die.max, value: 0, state: locked ? 'locked' : 'broken', reasons,
            beforeDisable: die.beforeDisable ?? die };
    });
    actor.speed = actor.speedDice.find(isUsableSpeedDie)?.value ?? 0;
    return actor;
}

export function isUsableSpeedDie(die) {
    return die?.state !== 'broken' && die?.state !== 'locked';
}

// Older callers omit indices. Reserve explicit indices first and assign the
// remaining actions to distinct usable dice, keeping skipped targets addressable.
export function bindSpeedSlots(slots, actors) {
    const byId = new Map(actors.filter(a => a.mode === 'LoR' && a.speedDice?.length).map(a => [a.id, a]));
    const reserved = new Map([...byId.keys()].map(id => [id, new Set()]));
    const indices = new Map();
    for (const slot of slots) {
        const actor = byId.get(slot.actorId);
        const i = slot.speedDieIndex;
        if (!actor || i === undefined) continue;
        const used = reserved.get(actor.id);
        if (!Number.isInteger(i) || !actor.speedDice[i] || used.has(i)) throw new Error('Unknown or duplicate speed die.');
        used.add(i);
        indices.set(slot, i);
    }
    for (const skip of [false, true]) {
        for (const slot of slots) {
            const actor = byId.get(slot.actorId);
            if (!actor || indices.has(slot) || Boolean(slot.skip) !== skip) continue;
            const used = reserved.get(actor.id);
            const i = actor.speedDice.findIndex((d, index) => !used.has(index) && (skip || isUsableSpeedDie(d)));
            if (i < 0) throw new Error('Speed die not available.');
            used.add(i);
            indices.set(slot, i);
        }
    }
    return slots.map(slot => {
        if (!indices.has(slot)) return slot;
        const speedDieIndex = indices.get(slot);
        const die = byId.get(slot.actorId).speedDice[speedDieIndex];
        if (!isUsableSpeedDie(die) && !slot.skip) throw new Error('Speed die not available: ' + slot.slotId);
        // External chains without an index already carry their own initiative order.
        if (slot.speedDieIndex === undefined && isUsableSpeedDie(die)) return { ...slot, speedDieIndex };
        return { ...slot, speedDieIndex, speed: die.value ?? slot.speed, infinite: die.infinite === true };
    });
}
