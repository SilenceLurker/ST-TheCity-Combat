import { SeededRandom } from '../engine/random.js';
import { isUsableSpeedDie } from '../engine/lor-speed.js';
import { getEffectivePageCost, lorLight } from '../engine/lor-deck.js';
import { slotOptions } from './lor-controls.js';
import { compareInitiative as initiativeDelta } from '../engine/action-scheduler.js';

// Plan only on a private cursor. Reopening the panel must never reroll combat RNG.
export function autoAssignNonPlayerSlots(slots, combatants, rng) {
    const result = slots.map(s => ({ ...s }));
    const random = rng instanceof SeededRandom ? SeededRandom.restore(rng.snapshot()) : new SeededRandom('slots');
    const players = combatants.filter(a => a.isPlayer || a.metadata?.theCityExternal?.isPlayer || a.id === 'lorebook_user');
    if (!players.length) {
        const leader = combatants.find(a => ['我方','玩家','ally','player'].includes(a.faction));
        if (leader) players.push(leader);
    }
    const shared = new Set();
    const living = new Map(combatants.filter(a => a.hp > 0).map(a => [a.id, a]));
    for (const slot of result) {
        const die = living.get(slot.actorId)?.speedDice?.[slot.speedDieIndex];
        if (isUsableSpeedDie(die)) continue;
        Object.assign(slot, { skip: true, skillId: '', targetSlotId: '', speed: 0, infinite: false });
        delete slot.handIndex;
    }
    const offsets = new Map();
    for (const actor of living.values()) {
        if (players.includes(actor) || !actor.handPages) continue;
        const targets = result.filter(s => living.has(s.actorId) && living.get(s.actorId).faction !== actor.faction);
        const available = slotOptions(actor);
        const own = result.filter(s => s.actorId === actor.id && isUsableSpeedDie(actor.speedDice?.[s.speedDieIndex]))
            .sort(compareInitiativeDescending);
        let light = lorLight(actor);
        for (const slot of own) {
            const index = offsets.get(actor.faction) ?? 0;
            slot.targetSlotId = targets[index % targets.length]?.slotId ?? '';
            offsets.set(actor.faction, index + 1);
            const choices = available.filter(p => getEffectivePageCost(p, actor) <= light
                && !shared.has(JSON.stringify([actor.faction, p.id])));
            const selected = targets.length && choices.length && !actor.skipRemainingActions
                ? choices[random.int(0, choices.length - 1, 'LoR:auto')] : null;
            slot.skillId = selected?.id ?? '';
            slot.handIndex = selected?.handIndex;
            slot.skip = !selected;
            if (!selected) continue;
            available.splice(available.indexOf(selected), 1);
            if (selected.egoConfig?.scope === 'floor') shared.add(JSON.stringify([actor.faction, selected.id]));
            light -= getEffectivePageCost(selected, actor);
        }
    }
    return result;
}

function compareInitiativeDescending(left, right) {
    return -initiativeDelta(left, right);
}

// A slot may belong to just one chain. Reserve all reciprocal pairs first,
// then resolve redirects from fastest to slowest before attaching spare attackers.
export function deriveSimpleCombatChains(slots = []) {
    if (!Array.isArray(slots)) throw new TypeError('Combat slots must be an array.');
    const sorted = slots.filter(s => !s.skip && !s.mass).sort(compareInitiativeDescending);
    const byId = new Map(sorted.map(s => [s.slotId, s]));
    const taken = new Set();
    const pairs = [];
    const faster = (s, target) => Boolean(s.infinite) !== Boolean(target.infinite)
        ? s.infinite === true : s.speed > target.speed;
    for (const reciprocal of [true, false]) {
        for (const member of sorted) {
            const anchor = byId.get(member.targetSlotId);
            if (!anchor || anchor === member || taken.has(member) || taken.has(anchor)) continue;
            if (member.campId && member.campId === anchor.campId) continue;
            if (reciprocal ? anchor.targetSlotId !== member.slotId || initiativeDelta(member, anchor) <= 0
                : !faster(member, anchor)) continue;
            pairs.push({ member, anchor });
            taken.add(member);
            taken.add(anchor);
        }
    }
    return pairs.map(({ member, anchor }) => ({
        chainId: 'auto:' + anchor.slotId,
        anchorSlotId: anchor.slotId,
        orderedSlotIds: sorted.filter(s => s === member || (!taken.has(s) && s.targetSlotId === anchor.slotId
            && member.campId === s.campId && faster(s, anchor))).map(s => s.slotId),
        clashSlotId: member.slotId,
    }));
}

export default deriveSimpleCombatChains;
