export const COMBAT_ACTION_SCHEDULE_FORMAT = 'amily2.combat-action-schedule';
export const COMBAT_ACTION_SCHEDULE_SCHEMA_VERSION = 1;
const MAX_SCHEDULE_SLOTS = 512;
const MAX_SCHEDULE_CHAINS = 512;
const MAX_CHAIN_MEMBERS = 512;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_STRING_LIST_ITEMS = 1024;

/**
 * Compile a round plan into a deterministic, JSON-portable action schedule.
 *
 * A chain is anchored to one opposing speed slot. Its members are all actions
 * from the same camp that target that exact slot. The opposing slot's resolved
 * initiative orders independent chains, while orderedSlotIds is authoritative
 * inside the chain.
 */
export function createActionSchedule(input) {
    if (!isPlainObject(input)) {
        throw new TypeError('Action schedule input must be a JSON object.');
    }

    const slots = normalizeSlots(input.slots);
    const slotById = new Map(slots.map(slot => [slot.slotId, slot]));
    const chainsInput = input.chains ?? [];
    if (!Array.isArray(chainsInput)) {
        throw new TypeError('chains must be an array.');
    }
    if (chainsInput.length > MAX_SCHEDULE_CHAINS) {
        throw new RangeError(`chains cannot exceed ${MAX_SCHEDULE_CHAINS} entries.`);
    }

    const chainIds = new Set();
    const anchorIds = new Set();
    const memberIds = new Set();
    const chains = chainsInput.map((source, chainIndex) => {
        if (!isPlainObject(source)) {
            throw new TypeError(`chains[${chainIndex}] must be a JSON object.`);
        }

        const chainId = requiredString(source.chainId, `chains[${chainIndex}].chainId`);
        if (chainIds.has(chainId)) {
            throw new Error(`Duplicate chainId: ${chainId}`);
        }
        chainIds.add(chainId);

        const anchorSlotId = requiredString(
            source.anchorSlotId,
            `chains[${chainIndex}].anchorSlotId`,
        );
        const anchor = slotById.get(anchorSlotId);
        if (!anchor) {
            throw new Error(`Unknown anchor slot: ${anchorSlotId}`);
        }
        if (anchorIds.has(anchorSlotId)) {
            throw new Error(`Anchor slot already has an action chain: ${anchorSlotId}`);
        }
        anchorIds.add(anchorSlotId);

        if (!Array.isArray(source.orderedSlotIds) || source.orderedSlotIds.length === 0) {
            throw new Error(`Action chain ${chainId} must contain at least one ordered slot.`);
        }
        if (source.orderedSlotIds.length > MAX_CHAIN_MEMBERS) {
            throw new RangeError(
                `Action chain ${chainId} cannot exceed ${MAX_CHAIN_MEMBERS} members.`,
            );
        }
        const orderedSlotIds = source.orderedSlotIds.map((value, memberIndex) => requiredString(
            value,
            `chains[${chainIndex}].orderedSlotIds[${memberIndex}]`,
        ));
        const localMemberIds = new Set();
        let controllerCampId = null;

        for (const slotId of orderedSlotIds) {
            if (localMemberIds.has(slotId)) {
                throw new Error(`Action slot repeated inside chain ${chainId}: ${slotId}`);
            }
            if (memberIds.has(slotId)) {
                throw new Error(`Action slot belongs to more than one chain: ${slotId}`);
            }
            localMemberIds.add(slotId);
            memberIds.add(slotId);

            const member = slotById.get(slotId);
            if (!member) {
                throw new Error(`Unknown action slot in chain ${chainId}: ${slotId}`);
            }
            if (member.skip || anchor.skip) throw new Error('Skipped dice cannot clash.');
            if (slotId === anchorSlotId) {
                throw new Error(`Anchor slot cannot attack itself in chain ${chainId}.`);
            }
            if (member.targetSlotId !== anchorSlotId) {
                throw new Error(
                    `Action slot ${slotId} must target anchor slot ${anchorSlotId}.`,
                );
            }
            if (controllerCampId === null) {
                controllerCampId = member.campId;
            } else if (member.campId !== controllerCampId) {
                throw new Error(`All members of chain ${chainId} must belong to the same camp.`);
            }
            if (compareInitiative(member, anchor) <= 0) {
                throw new Error(
                    `Action slot ${slotId} must have higher initiative than anchor ${anchorSlotId}.`,
                );
            }
        }

        if (controllerCampId === anchor.campId) {
            throw new Error(`Action chain ${chainId} must target an opposing camp.`);
        }

        const clashSlotId = source.clashSlotId === null || source.clashSlotId === undefined
            ? null
            : requiredString(source.clashSlotId, `chains[${chainIndex}].clashSlotId`);
        if (clashSlotId !== null && !localMemberIds.has(clashSlotId)) {
            throw new Error(`clashSlotId must be a member of chain ${chainId}: ${clashSlotId}`);
        }

        return {
            chainId,
            anchorSlotId,
            controllerCampId,
            orderedSlotIds,
            clashSlotId,
            initiative: initiativeOf(anchor),
        };
    });

    for (const slotId of memberIds) {
        if (anchorIds.has(slotId)) {
            throw new Error(
                `Action slot cannot be both a chain member and an independent chain anchor: ${slotId}`,
            );
        }
    }

    const queue = [
        ...chains.map(chain => ({
            kind: 'chain',
            id: chain.chainId,
            initiative: { ...chain.initiative },
        })),
        ...slots
            .filter(slot => !slot.skip && !memberIds.has(slot.slotId) && !anchorIds.has(slot.slotId))
            .map(slot => ({
                kind: 'standalone',
                id: slot.slotId,
                initiative: initiativeOf(slot),
            })),
    ].sort(compareQueueItems);

    return {
        format: COMBAT_ACTION_SCHEDULE_FORMAT,
        schemaVersion: COMBAT_ACTION_SCHEDULE_SCHEMA_VERSION,
        slots,
        chains,
        queue,
    };
}

/** Create a JSON-portable runtime cursor for a compiled schedule. */
export function createActionScheduleState(schedule, options = {}) {
    assertSchedule(schedule);
    if (!isPlainObject(options)) {
        throw new TypeError('Action schedule state options must be a JSON object.');
    }

    const actorIds = [...new Set(schedule.slots.map(slot => slot.actorId))];
    const capabilitiesInput = options.capabilities ?? {};
    if (!isPlainObject(capabilitiesInput)) {
        throw new TypeError('capabilities must be a JSON object keyed by actorId.');
    }

    const capabilities = Object.create(null);
    const canceledSlotIds = new Set();
    for (const actorId of actorIds) {
        const normalized = normalizeCapability(
            Object.hasOwn(capabilitiesInput, actorId) ? capabilitiesInput[actorId] : {},
            `capabilities.${actorId}`,
        );
        capabilities[actorId] = normalized;
        for (const slotId of normalized.cancelSlotIds) {
            canceledSlotIds.add(slotId);
        }
    }

    return {
        format: `${COMBAT_ACTION_SCHEDULE_FORMAT}.state`,
        schemaVersion: COMBAT_ACTION_SCHEDULE_SCHEMA_VERSION,
        queueIndex: 0,
        chainCursors: Object.fromEntries(schedule.chains.map(chain => [chain.chainId, 0])),
        anchorDone: Object.fromEntries(schedule.chains.map(chain => [chain.chainId, false])),
        consumedSlotIds: [],
        canceledSlotIds: [...canceledSlotIds],
        capabilities,
        pending: null,
        complete: false,
        events: [],
    };
}

/**
 * Return the next action instruction and a new cursor state.
 * Automatic skips/cancellations are recorded before the next executable action.
 */
export function nextScheduledAction(schedule, previousState) {
    assertSchedule(schedule);
    const state = cloneState(previousState);
    if (state.pending) {
        throw new Error(`Pending action must be resolved first: ${state.pending.eventId}`);
    }
    if (state.complete) {
        return { state, action: null };
    }

    const slotById = new Map(schedule.slots.map(slot => [slot.slotId, slot]));
    const chainById = new Map(schedule.chains.map(chain => [chain.chainId, chain]));

    while (state.queueIndex < schedule.queue.length) {
        const queueItem = schedule.queue[state.queueIndex];
        if (queueItem.kind === 'standalone') {
            const slot = slotById.get(queueItem.id);
            if (!slotCanAct(slot, state)) {
                state.events.push(skippedEvent(slot.slotId, null, 'actor_cannot_act'));
                state.queueIndex += 1;
                continue;
            }
            return setPending(state, {
                eventId: `standalone:${slot.slotId}`,
                kind: 'standalone',
                plannedKind: 'standalone',
                chainId: null,
                actorSlotId: slot.slotId,
                actorId: slot.actorId,
                targetSlotId: slot.targetSlotId,
                targetActorId: slot.targetSlotId ? slotById.get(slot.targetSlotId)?.actorId ?? null : null,
                producesSp: null,
            });
        }

        const chain = chainById.get(queueItem.id);
        const anchor = slotById.get(chain.anchorSlotId);
        const anchorCapability = state.capabilities[anchor.actorId];
        let cursor = state.chainCursors[chain.chainId];

        if (anchorCapability.defeated) {
            while (cursor < chain.orderedSlotIds.length) {
                const slotId = chain.orderedSlotIds[cursor];
                state.events.push(skippedEvent(slotId, chain.chainId, 'target_defeated'));
                cursor += 1;
            }
            state.chainCursors[chain.chainId] = cursor;
            state.anchorDone[chain.chainId] = true;
            state.queueIndex += 1;
            continue;
        }

        if (cursor < chain.orderedSlotIds.length) {
            const actorSlotId = chain.orderedSlotIds[cursor];
            const actorSlot = slotById.get(actorSlotId);
            if (!slotCanAct(actorSlot, state)) {
                state.events.push(skippedEvent(actorSlotId, chain.chainId, 'actor_cannot_act'));
                state.chainCursors[chain.chainId] = cursor + 1;
                continue;
            }
            if (!anchorCapability.canBeTargeted) {
                state.events.push(skippedEvent(actorSlotId, chain.chainId, 'target_cannot_be_targeted'));
                state.chainCursors[chain.chainId] = cursor + 1;
                continue;
            }

            const plannedClash = actorSlotId === chain.clashSlotId;
            const anchorAvailable = anchorCapability.canAct
                && !state.consumedSlotIds.includes(anchor.slotId)
                && !state.canceledSlotIds.includes(anchor.slotId);
            const kind = plannedClash && anchorAvailable ? 'clash' : 'one_sided';
            const downgradeReason = plannedClash && !anchorAvailable
                ? 'anchor_cannot_act'
                : null;

            return setPending(state, {
                eventId: `chain:${chain.chainId}:${cursor}:${actorSlotId}`,
                kind,
                plannedKind: plannedClash ? 'clash' : 'one_sided',
                chainId: chain.chainId,
                actorSlotId,
                actorId: actorSlot.actorId,
                targetSlotId: anchor.slotId,
                targetActorId: anchor.actorId,
                producesSp: kind === 'clash',
                downgradeReason,
            });
        }

        const anchorAvailable = anchorCapability.canAct
            && !anchorCapability.defeated
            && !state.consumedSlotIds.includes(anchor.slotId)
            && !state.canceledSlotIds.includes(anchor.slotId);
        if (!state.anchorDone[chain.chainId] && anchorAvailable) {
            return setPending(state, {
                eventId: `chain:${chain.chainId}:anchor:${anchor.slotId}`,
                kind: 'anchor_action',
                plannedKind: 'anchor_action',
                chainId: chain.chainId,
                actorSlotId: anchor.slotId,
                actorId: anchor.actorId,
                targetSlotId: anchor.targetSlotId,
                targetActorId: anchor.targetSlotId
                    ? slotById.get(anchor.targetSlotId)?.actorId ?? null
                    : null,
                producesSp: null,
                downgradeReason: null,
            });
        }

        state.anchorDone[chain.chainId] = true;
        state.queueIndex += 1;
    }

    state.complete = true;
    return { state, action: null };
}

/** Apply one resolver result and return a new JSON-portable scheduler state. */
export function applyScheduledActionResult(schedule, previousState, result = {}) {
    assertSchedule(schedule);
    if (!isPlainObject(result)) {
        throw new TypeError('Scheduled action result must be a JSON object.');
    }
    const state = cloneState(previousState);
    const action = state.pending;
    if (!action) {
        throw new Error('There is no pending scheduled action to resolve.');
    }
    if (result.eventId !== undefined && result.eventId !== action.eventId) {
        throw new Error(`Scheduled action result eventId mismatch: ${String(result.eventId)}`);
    }

    applyCapabilityChanges(state, action, result);
    addUnique(state.consumedSlotIds, action.actorSlotId);
    if (action.kind === 'clash') {
        addUnique(state.consumedSlotIds, action.targetSlotId);
    }

    state.events.push({
        ...action,
        status: 'resolved',
        result: cloneJson(result),
    });

    if (action.chainId === null) {
        state.queueIndex += 1;
    } else if (action.kind === 'anchor_action') {
        state.anchorDone[action.chainId] = true;
        state.queueIndex += 1;
    } else {
        state.chainCursors[action.chainId] += 1;
    }
    state.pending = null;
    return state;
}

/**
 * Convenience runner for tests and deterministic replays.
 * outcomes may be keyed by eventId first, then by actorSlotId as a fallback.
 */
export function simulateActionSchedule(schedule, options = {}) {
    if (!isPlainObject(options)) {
        throw new TypeError('Simulation options must be a JSON object.');
    }
    const outcomes = options.outcomes ?? {};
    if (!isPlainObject(outcomes)) {
        throw new TypeError('outcomes must be a JSON object.');
    }

    let state = createActionScheduleState(schedule, {
        capabilities: options.capabilities ?? {},
    });
    while (!state.complete) {
        const next = nextScheduledAction(schedule, state);
        state = next.state;
        if (!next.action) {
            break;
        }
        const outcome = Object.hasOwn(outcomes, next.action.eventId)
            ? outcomes[next.action.eventId]
            : (Object.hasOwn(outcomes, next.action.actorSlotId)
                ? outcomes[next.action.actorSlotId]
                : {});
        state = applyScheduledActionResult(schedule, state, outcome);
    }
    return state;
}

export function compareInitiative(left, right) {
    if ((left.infinite === true) !== (right.infinite === true)) return left.infinite === true ? 1 : -1;
    const speedDifference = Number(left.speed) - Number(right.speed);
    if (speedDifference !== 0) return speedDifference;
    return Number(left.tieBreak ?? 0) - Number(right.tieBreak ?? 0);
}

function normalizeSlots(source) {
    if (!Array.isArray(source) || source.length === 0) {
        throw new Error('slots must be a non-empty array.');
    }
    if (source.length > MAX_SCHEDULE_SLOTS) {
        throw new RangeError(`slots cannot exceed ${MAX_SCHEDULE_SLOTS} entries.`);
    }
    const ids = new Set();
    return source.map((slot, index) => {
        if (!isPlainObject(slot)) {
            throw new TypeError(`slots[${index}] must be a JSON object.`);
        }
        const slotId = requiredString(slot.slotId, `slots[${index}].slotId`);
        if (ids.has(slotId)) {
            throw new Error(`Duplicate action slot: ${slotId}`);
        }
        ids.add(slotId);
        return {
            slotId,
            actorId: requiredString(slot.actorId, `slots[${index}].actorId`),
            campId: requiredString(slot.campId, `slots[${index}].campId`),
            ...(slot.skip === true ? { skip: true } : {}),
            ...(slot.infinite === true ? { infinite: true } : {}),
            ...(slot.handIndex === undefined ? {} : { handIndex: slot.handIndex }),
            ...(slot.speedDieIndex === undefined ? {} : { speedDieIndex: slot.speedDieIndex }),
            speed: finiteNumber(slot.speed, `slots[${index}].speed`),
            tieBreak: finiteNumber(slot.tieBreak ?? 0, `slots[${index}].tieBreak`),
            skillId: optionalString(slot.skillId, `slots[${index}].skillId`),
            targetSlotId: optionalString(slot.targetSlotId, `slots[${index}].targetSlotId`),
        };
    });
}

function compareQueueItems(left, right) {
    const initiativeDifference = compareInitiative(right.initiative, left.initiative);
    if (initiativeDifference !== 0) return initiativeDifference;
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    return left.id.localeCompare(right.id);
}

function initiativeOf(slot) {
    return { speed: slot.speed, tieBreak: slot.tieBreak, ...(slot.infinite ? { infinite: true } : {}) };
}

function normalizeCapability(source, label) {
    if (!isPlainObject(source)) {
        throw new TypeError(`${label} must be a JSON object.`);
    }
    return {
        canAct: optionalBoolean(source.canAct, true, `${label}.canAct`),
        canBeTargeted: optionalBoolean(
            source.canBeTargeted,
            true,
            `${label}.canBeTargeted`,
        ),
        defeated: optionalBoolean(source.defeated, false, `${label}.defeated`),
        cancelSlotIds: normalizeStringArray(source.cancelSlotIds ?? [], `${label}.cancelSlotIds`),
    };
}

function applyCapabilityChanges(state, action, result) {
    const changes = result.capabilityChanges ?? {};
    if (!isPlainObject(changes)) {
        throw new TypeError('result.capabilityChanges must be a JSON object.');
    }
    for (const [actorId, patch] of Object.entries(changes)) {
        if (!Object.hasOwn(state.capabilities, actorId)) {
            throw new Error(`Unknown capability actorId: ${actorId}`);
        }
        state.capabilities[actorId] = mergeCapability(
            state.capabilities[actorId],
            patch,
            `result.capabilityChanges.${actorId}`,
        );
    }

    if (result.targetCapabilities !== undefined) {
        if (!action.targetActorId || !Object.hasOwn(state.capabilities, action.targetActorId)) {
            throw new Error('targetCapabilities supplied for an action without a known target actor.');
        }
        state.capabilities[action.targetActorId] = mergeCapability(
            state.capabilities[action.targetActorId],
            result.targetCapabilities,
            'result.targetCapabilities',
        );
    }

    const directCanceled = normalizeStringArray(
        result.cancelSlotIds ?? [],
        'result.cancelSlotIds',
    );
    for (const slotId of directCanceled) addUnique(state.canceledSlotIds, slotId);
    for (const capability of Object.values(state.capabilities)) {
        for (const slotId of capability.cancelSlotIds) addUnique(state.canceledSlotIds, slotId);
    }
}

function mergeCapability(current, patch, label) {
    if (!isPlainObject(patch)) {
        throw new TypeError(`${label} must be a JSON object.`);
    }
    const merged = {
        canAct: optionalBoolean(patch.canAct, current.canAct, `${label}.canAct`),
        canBeTargeted: optionalBoolean(
            patch.canBeTargeted,
            current.canBeTargeted,
            `${label}.canBeTargeted`,
        ),
        defeated: optionalBoolean(patch.defeated, current.defeated, `${label}.defeated`),
        cancelSlotIds: patch.cancelSlotIds === undefined
            ? [...current.cancelSlotIds]
            : normalizeStringArray(patch.cancelSlotIds, `${label}.cancelSlotIds`),
    };
    if (merged.defeated) merged.canAct = false;
    return merged;
}

function slotCanAct(slot, state) {
    const capability = state.capabilities[slot.actorId];
    return capability.canAct
        && !capability.defeated
        && !state.consumedSlotIds.includes(slot.slotId)
        && !state.canceledSlotIds.includes(slot.slotId);
}

function setPending(state, action) {
    state.pending = action;
    return { state, action: { ...action } };
}

function skippedEvent(actorSlotId, chainId, reason) {
    return {
        eventId: `skip:${chainId ?? 'standalone'}:${actorSlotId}`,
        kind: 'canceled',
        plannedKind: null,
        chainId,
        actorSlotId,
        producesSp: false,
        status: 'skipped',
        reason,
    };
}

function assertSchedule(schedule) {
    if (!isPlainObject(schedule)
        || schedule.format !== COMBAT_ACTION_SCHEDULE_FORMAT
        || schedule.schemaVersion !== COMBAT_ACTION_SCHEDULE_SCHEMA_VERSION
        || !Array.isArray(schedule.slots)
        || !Array.isArray(schedule.chains)
        || !Array.isArray(schedule.queue)) {
        throw new Error('Invalid compiled combat action schedule.');
    }
}

function cloneState(source) {
    if (!isPlainObject(source)) {
        throw new TypeError('Action schedule state must be a JSON object.');
    }
    return cloneJson(source);
}

function normalizeStringArray(source, label) {
    if (!Array.isArray(source)) {
        throw new TypeError(`${label} must be an array.`);
    }
    if (source.length > MAX_STRING_LIST_ITEMS) {
        throw new RangeError(`${label} cannot exceed ${MAX_STRING_LIST_ITEMS} entries.`);
    }
    const result = [];
    const seen = new Set();
    source.forEach((value, index) => {
        const normalized = requiredString(value, `${label}[${index}]`);
        if (!seen.has(normalized)) {
            seen.add(normalized);
            result.push(normalized);
        }
    });
    return result;
}

function requiredString(value, label) {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError(`${label} must be a non-empty string.`);
    }
    const normalized = value.trim();
    if (normalized.length > MAX_IDENTIFIER_LENGTH) {
        throw new RangeError(`${label} cannot exceed ${MAX_IDENTIFIER_LENGTH} characters.`);
    }
    return normalized;
}

function optionalString(value, label) {
    if (value === null || value === undefined || value === '') return null;
    return requiredString(value, label);
}

function finiteNumber(value, label) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`${label} must be a finite number.`);
    }
    return value;
}

function optionalBoolean(value, fallback, label) {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') {
        throw new TypeError(`${label} must be a boolean.`);
    }
    return value;
}

function addUnique(target, value) {
    if (!target.includes(value)) target.push(value);
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
    return value !== null
        && typeof value === 'object'
        && !Array.isArray(value)
        && (Object.getPrototypeOf(value) === Object.prototype
            || Object.getPrototypeOf(value) === null);
}
