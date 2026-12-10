function initiativeDelta(left, right) {
    const speedDifference = Number(left.speed) - Number(right.speed);
    if (speedDifference !== 0) return speedDifference;
    return Number(left.tieBreak ?? 0) - Number(right.tieBreak ?? 0);
}

function compareInitiativeDescending(left, right) {
    return -initiativeDelta(left, right);
}

/**
 * Convert only unambiguous target graphs into scheduler chains.
 *
 * - A reciprocal pair becomes one clash chain with the lower-initiative slot
 *   as the anchor.
 * - Several faster slots targeting one slower anchor are accepted only when
 *   the anchor reciprocally selects exactly one of them as the clash member.
 * - Ambiguous fan-in is rejected instead of silently becoming one-sided hits.
 */
export function deriveSimpleCombatChains(slots = []) {
    if (!Array.isArray(slots)) throw new TypeError('Combat slots must be an array.');
    const bySlotId = new Map(slots.map(slot => [slot.slotId, slot]));
    const incoming = new Map(slots.map(slot => [slot.slotId, []]));
    for (const slot of slots) {
        if (slot.targetSlotId && incoming.has(slot.targetSlotId)) {
            incoming.get(slot.targetSlotId).push(slot);
        }
    }

    const chains = [];
    const consumedMembers = new Set();
    for (const anchor of slots) {
        const members = (incoming.get(anchor.slotId) || [])
            .filter(member => member.slotId !== anchor.slotId)
            .sort(compareInitiativeDescending);
        if (members.length === 0) continue;

        const reciprocal = members.find(member => anchor.targetSlotId === member.slotId);
        if (!reciprocal) {
            if (members.length > 1) {
                throw new Error(
                    `${anchor.slotId} 同时被多个行动槽指向，但没有唯一的互指拼点对象；请填写高级目标链 JSON。`,
                );
            }
            continue;
        }

        // Scheduler members must all act before the anchor. The reverse pass
        // of a simple reciprocal pair is skipped; a real invalid fan-in fails.
        if (members.some(member => initiativeDelta(member, anchor) <= 0)) {
            if (members.length > 1) {
                throw new Error(
                    `${anchor.slotId} 的自动链包含不高于锚点速度的成员；请显式填写高级目标链 JSON。`,
                );
            }
            continue;
        }
        if (members.some(member => consumedMembers.has(member.slotId))) {
            throw new Error('行动槽同时属于多个自动目标链，请显式填写高级目标链 JSON。');
        }

        for (const member of members) consumedMembers.add(member.slotId);
        chains.push({
            chainId: `auto:${anchor.slotId}`,
            anchorSlotId: anchor.slotId,
            orderedSlotIds: members.map(member => member.slotId),
            clashSlotId: reciprocal.slotId,
        });
    }

    for (const slot of slots) {
        const target = bySlotId.get(slot.targetSlotId);
        if (!target || target.targetSlotId !== slot.slotId) continue;
        const covered = chains.some(chain => (
            chain.anchorSlotId === slot.slotId
            || chain.anchorSlotId === target.slotId
        ));
        if (!covered) {
            throw new Error(`${slot.slotId} 与 ${target.slotId} 的互指关系无法自动生成合法拼点链。`);
        }
    }
    return chains;
}

export default deriveSimpleCombatChains;
