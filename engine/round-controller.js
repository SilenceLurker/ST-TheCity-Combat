import {
    applyScheduledActionResult,
    createActionSchedule,
    createActionScheduleState,
    nextScheduledAction,
} from './action-scheduler.js';
import { COMBAT_MODES } from './combatant.js';
import { resolveLcAction, parseLcSkill } from './modes/lc.js';
import { parseStructuredLcSkill } from './lc-block-runtime.js';
import { isMassPage, resolveLorMass } from './lor-mass.js';
import { beginLorScene, parseLorDice, resolveLorAction } from './modes/lor.js';
import { drawLorPages, finishLorPiles, getEffectivePageCost, isEgoPageAvailable, lorLight,
    markEgoPageUsed, setLorLight, switchLorStance, syncFloorEgo, tickEgoCooldowns } from './lor-deck.js';
import { advanceEmotionLevelIfReady, onSceneEndStaggerRecovery, onSceneEndCounterCleanup } from './lor-mechanics.js';
import { SeededRandom } from './random.js';
import { bindSpeedSlots, expireSpeedStatuses, isUsableSpeedDie, refreshSpeedDice } from './lor-speed.js';
import { verifyCombatRuleSnapshot } from './rules-profile.js';
import {
    assertCombatNumericTree,
    assertCombatSafeNumber,
} from './numeric-safety.js';

export const COMBAT_ROUND_RESULT_FORMAT = 'amily2.combat-round-result';
export const COMBAT_ROUND_RESULT_SCHEMA_VERSION = 1;

export const COMBAT_ROUND_ERROR_CODES = Object.freeze({
    INVALID_INPUT: 'COMBAT_ROUND_INVALID_INPUT',
    DUPLICATE_ACTOR_ID: 'COMBAT_ROUND_DUPLICATE_ACTOR_ID',
    DUPLICATE_RECORD_ID: 'COMBAT_ROUND_DUPLICATE_RECORD_ID',
    UNKNOWN_ACTOR: 'COMBAT_ROUND_UNKNOWN_ACTOR',
    UNKNOWN_TARGET: 'COMBAT_ROUND_UNKNOWN_TARGET',
    INVALID_TARGET: 'COMBAT_ROUND_INVALID_TARGET',
    UNKNOWN_SKILL: 'COMBAT_ROUND_UNKNOWN_SKILL',
    DUPLICATE_SKILL_ID: 'COMBAT_ROUND_DUPLICATE_SKILL_ID',
    UNSUPPORTED_MODE: 'COMBAT_ROUND_UNSUPPORTED_MODE',
    MODE_MISMATCH: 'COMBAT_ROUND_MODE_MISMATCH',
    UNSUPPORTED_SKILL_TYPE: 'COMBAT_ROUND_SKILL_TYPE_UNSUPPORTED',
    GUARD_UNSUPPORTED: 'COMBAT_GUARD_CONTROLLER_UNSUPPORTED',
    COUNTER_UNSUPPORTED: 'COMBAT_COUNTER_CONTROLLER_UNSUPPORTED',
    EVADE_UNSUPPORTED: 'COMBAT_EVADE_CONTROLLER_UNSUPPORTED',
    STATUS_UNSUPPORTED: 'COMBAT_STATUS_CONTROLLER_UNSUPPORTED',
    LOR_RESISTANCE_UNSUPPORTED: 'COMBAT_LOR_RESISTANCE_CONTROLLER_UNSUPPORTED',
    MULTIPLY_UNSUPPORTED: 'COMBAT_MULTIPLY_CONTROLLER_UNSUPPORTED',
    SCHEDULER_UNSUPPORTED: 'COMBAT_SPEED_SCHEDULER_UNSUPPORTED',
    RNG_INVALID: 'COMBAT_ROUND_RNG_INVALID',
});

const MAX_COMBATANTS = 512;
const MAX_SKILLS_PER_COMBATANT = 512;
const MAX_IDENTIFIER_LENGTH = 256;

const ATTACK_TYPES = new Set([
    'attack',
    'offense',
    'offensive',
    'strike',
    '攻击',
    '进攻',
]);
const GUARD_MARKERS = ['guard', 'defense', 'defence', 'block', '防御', '格挡'];
const COUNTER_MARKERS = ['counter', '反击'];
const EVADE_MARKERS = ['evade', 'dodge', '闪避'];
const STATUS_MARKERS = ['status', 'buff', 'debuff', '状态'];
const LOR_TYPED_ATTACK_MARKERS = ['slash', 'pierce', 'blunt', '斩击', '突刺', '打击'];
const STRUCTURED_STATUS_KEYS = [
    'status',
    'statuses',
    'statusEffects',
    'applyStatus',
    'onHit',
    'onClashWin',
    'onClashLose',
];

export class CombatRoundControllerError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'CombatRoundControllerError';
        this.code = code;
    }
}

/**
 * Resolve one complete combat round without mutating caller-owned encounter
 * state or its SeededRandom instance.
 *
 * Structured LoR pages use the live deck lifecycle. Legacy formula skills
 * retain the original preflight restrictions.
 */
export function resolveCombatRound(input) {
    if (!isPlainObject(input)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            'Combat round input must be a JSON object.',
        );
    }

    const round = positiveSafeInteger(input.round, 'round');
    if (round >= Number.MAX_SAFE_INTEGER) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            'Combat round cannot advance beyond the safe integer range.',
        );
    }

    const rulesProfile = verifyCombatRuleSnapshot(input.rulesSnapshot);
    assertCombatNumericTree(
        {
            round: input.round,
            revision: input.revision,
            combatants: input.combatants,
            slots: input.slots,
            chains: input.chains,
            rulesSnapshot: input.rulesSnapshot,
        },
        'Combat round input',
    );
    if (rulesProfile.features.speedScheduler.strategy !== 'target-chain-v1') {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.SCHEDULER_UNSUPPORTED,
            'The locked combat rules do not enable target-chain-v1 scheduling.',
        );
    }

    const rngCursorBefore = snapshotRng(input.rng);
    const rng = SeededRandom.restore(rngCursorBefore);
    const combatants = normalizeCombatants(input.combatants);
    for (const [id, stance] of Object.entries(input.stanceChanges ?? {})) {
        const index = combatants.findIndex(a => a.id === id);
        if (index < 0) throw new Error('Unknown stance owner.');
        combatants[index] = switchLorStance(combatants[index], stance, rng);
    }
    syncFloorEgo(combatants);
    const schedule = createActionSchedule({
        slots: Array.isArray(input.slots) ? bindSpeedSlots(input.slots, combatants) : input.slots,
        chains: input.chains ?? [],
    });
    const prepared = preflightRound({ combatants, schedule, rulesProfile });
    const combatantById = new Map(combatants.map(combatant => [combatant.id, combatant]));
    const reservations = reserveLorPages(combatants, schedule, prepared, combatantById);
    const played = new Set();
    let schedulerState = createActionScheduleState(schedule, {
        capabilities: createInitialCapabilities(combatants, prepared.slotIdsByActor),
    });
    const actionResults = [];
    const massSlots = new Set(schedule.slots.filter(s => isMassPage(prepared.skillBySlotId.get(s.slotId))).map(s => s.slotId));
    schedule.queue.sort((a, b) => Number(massSlots.has(b.id)) - Number(massSlots.has(a.id)));
    const living = actor => [...combatantById.values()].filter(a => a.faction === actor.faction && a.hp > 0);
    const fullLight = new Set();
    const destroyedPages = new Set();

    while (!schedulerState.complete) {
        const next = nextScheduledAction(schedule, schedulerState);
        schedulerState = next.state;
        if (!next.action) break;

        const action = next.action;
        const actorSlot = prepared.slotById.get(action.actorSlotId);
        const targetSlot = prepared.slotById.get(action.targetSlotId);
        const attacker = combatantById.get(action.actorId);
        const defender = combatantById.get(action.targetActorId);
        const attackerSkill = prepared.skillBySlotId.get(actorSlot.slotId);
        const actionRngBefore = cloneJson(rng.snapshot());

        if (isDefeated(defender)) {
            const summary = createSkippedSummary({
                round,
                attacker,
                attackerSkill,
                defender,
                reason: 'target_defeated',
            });
            const skipped = {
                status: 'skipped',
                reason: 'target_defeated',
                ...actionIdentity(action, actorSlot, targetSlot),
                rngCursorBefore: actionRngBefore,
                rngCursorAfter: cloneJson(rng.snapshot()),
                summary,
                resolution: null,
            };
            actionResults.push(skipped);
            schedulerState = applyScheduledActionResult(schedule, schedulerState, {
                eventId: action.eventId,
                controllerStatus: skipped.status,
                reason: skipped.reason,
            });
            continue;
        }

        const defenderSkill = action.kind === 'clash'
            ? prepared.skillBySlotId.get(targetSlot.slotId)
            : null;
        if (attacker.lorReservedPages) attacker.currentPageIndex = reservations.get(actorSlot.slotId)?.reservedIndex;
        if (defenderSkill && defender.lorReservedPages) defender.currentPageIndex = reservations.get(targetSlot.slotId)?.reservedIndex;
        const pending = s => !s.skip && !played.has(s.slotId) && !destroyedPages.has(s.slotId);
        const context = { attacker: { livingAllies: living(attacker).length }, defender: { livingAllies: living(defender).length } };
        const options = { round, attacker, attackerSkill, defender, defenderSkill, rng, rulesProfile, context };
        const mass = isMassPage(attackerSkill) && !defenderSkill ? resolveLorMass({
            ...options, targetSlot, actors: combatantById, prepared, pending,
        }) : null;
        const resolution = mass?.results[0] ?? resolveModeAction(options);
        const extra = mass?.results.slice(1) ?? [];
        const cancelSlotIds = mass?.canceled ?? [];
        if (extra.length) resolution.attacker = extra.at(-1).attacker;
        for (const result of extra) combatantById.set(result.defender.id, result.defender);

        assertCombatNumericTree(resolution, 'Combat mode resolution');
        assertResolutionIdentity(resolution, attacker.id, defender.id);
        played.add(actorSlot.slotId);
        if (defenderSkill) played.add(targetSlot.slotId);
        combatantById.set(attacker.id, resolution.attacker);
        combatantById.set(defender.id, resolution.defender);

        if (resolution.mode === 'LoR') applyLorPageRules({ ...options, resolution, combatantById, living,
            schedule, pending, fullLight, cancelSlotIds, extra });
        if (resolution.mode === 'LoR') {
            for (const actor of [resolution.attacker, resolution.defender, ...extra.map(r => r.defender)]) {
                refreshSpeedDice(actor);
                if (actor.staggered) continue; // Existing stagger rules cancel the whole actor.
                for (const slot of schedule.slots) {
                    if (slot.actorId === actor.id && pending(slot) && !isUsableSpeedDie(actor.speedDice?.[slot.speedDieIndex])
                        && !cancelSlotIds.includes(slot.slotId)) cancelSlotIds.push(slot.slotId);
                }
            }
        }
        for (const id of cancelSlotIds) destroyedPages.add(id);
        settleEgoCooldowns([[attacker, resolution.attacker, actorSlot],
            [defender, resolution.defender, defenderSkill && targetSlot]], reservations, combatantById);
        const capabilityChanges = createDefeatCapabilityChanges(
            [resolution.attacker, resolution.defender, ...extra.map(r => r.defender)]
                .filter(a => prepared.slotIdsByActor.get(a.id)?.length),
            prepared.slotIdsByActor,
        );
        const summary = createResolutionSummary(resolution);
        if (extra.length) {
            resolution.additionalTargets = extra.map(r => createResolutionSummary(r));
            resolution.reportText += '\n' + extra.map(r => r.reportText).join('\n');
        }
        const actionResult = {
            status: 'resolved',
            reason: null,
            ...actionIdentity(action, actorSlot, targetSlot),
            mode: resolution.mode,
            rngCursorBefore: actionRngBefore,
            rngCursorAfter: cloneJson(rng.snapshot()),
            summary,
            resolution: cloneResolution(resolution),
        };
        actionResults.push(actionResult);
        schedulerState = applyScheduledActionResult(schedule, schedulerState, {
            eventId: action.eventId,
            controllerStatus: actionResult.status,
            damage: cloneJson(resolution.damage),
            capabilityChanges, cancelSlotIds,
        });
    }

    const updatedCombatants = finishRoundPiles({ combatants, prepared, combatantById, reservations,
        played, destroyedPages, fullLight, rng });
    const result = {
        format: COMBAT_ROUND_RESULT_FORMAT,
        schemaVersion: COMBAT_ROUND_RESULT_SCHEMA_VERSION,
        ...(input.encounterId === undefined
            ? {}
            : { encounterId: requiredIdentifier(input.encounterId, 'encounterId') }),
        ...(input.revision === undefined
            ? {}
            : { revision: nonNegativeSafeInteger(input.revision, 'revision') }),
        round,
        nextRound: round + 1,
        rulesHash: input.rulesSnapshot.profileHash,
        combatants: cloneJson(updatedCombatants),
        actionResults,
        roundSummaries: actionResults.flatMap(r => [cloneJson(r.summary), ...(r.resolution?.additionalTargets ?? [])]),
        schedule: cloneJson(schedule),
        schedulerState: cloneJson(schedulerState),
        schedulerTrace: cloneJson(schedulerState.events),
        rngCursorBefore,
        rngCursor: cloneJson(rng.snapshot()),
    };
    assertCombatNumericTree(result, 'Combat round result');
    return result;
}

function reserveLorPages(combatants, schedule, prepared, combatantById) {
    // A slotted page is unavailable for a second slot or an in-combat discard.
    const reservations = new Map();
    const egoSelections = new Set();
    const hands = new Map(combatants.map(a => [a.id, a.handPages?.slice()]));
    const budgets = new Map();
    for (const slot of schedule.slots) {
        const actor = combatantById.get(slot.actorId);
        if (!actor.lorDeckRules || slot.skip) continue;
        const ego = actor.egoPool?.find(entry => entry.pageId === slot.skillId);
        let page, reservedIndex;
        if (ego) {
            const floor = ego.scope === 'floor';
            const key = JSON.stringify([ego.scope, floor ? actor.faction : actor.id, ego.pageId]);
            if (egoSelections.has(key) || !isEgoPageAvailable(ego,
                floor ? actor.floorEmotionLevel : actor.emotionState?.level ?? 0, actor)) throw new Error('E.G.O. unavailable: ' + ego.page.name);
            egoSelections.add(key);
            page = ego.page;
        } else {
            const index = slot.handIndex === undefined ? actor.handPages.findIndex(p => p.id === slot.skillId)
                : actor.handPages.indexOf(hands.get(actor.id)[slot.handIndex]);
            if (index < 0 || actor.handPages[index].id !== slot.skillId) throw controllerError(COMBAT_ROUND_ERROR_CODES.UNKNOWN_SKILL,
                'LoR page ' + slot.skillId + ' is not available in hand.');
            page = actor.handPages.splice(index, 1)[0];
            reservedIndex = (actor.lorReservedPages ??= []).push(page) - 1;
            (actor.lorReservedNames ??= []).push(page.name || page.id);
            actor.handCount = actor.handPages.length;
        }
        const cost = getEffectivePageCost(page, actor);
        if (cost) budgets.set(actor, (budgets.get(actor) ?? lorLight(actor)) - cost);
        reservations.set(slot.slotId, { reservedIndex, cost, ego });
        prepared.skillBySlotId.set(slot.slotId, page);
    }
    for (const [actor, remaining] of budgets) setLorLight(actor, remaining);
    return reservations;
}

function applyLorPageRules({ resolution, attacker, defender, attackerSkill, defenderSkill,
    combatantById, living, schedule, pending, fullLight, cancelSlotIds, extra, round, rng }) {
    for (const [side, own, other, skill, oldTarget] of [
        ['attacker', resolution.attacker, resolution.defender, attackerSkill, defender],
        ['defender', resolution.defender, resolution.attacker, defenderSkill, attacker],
    ]) {
        for (const hook of resolution.hookTrace.filter(h => h.side === side)) {
            for (const entry of hook.trace) {
                if (entry.op !== 'healHp' || entry.who !== 'all_allies') continue;
                for (const ally of living(own)) {
                    if (ally.id !== own.id) ally.hp = Math.min(ally.maxHp, ally.hp + entry.amount);
                }
            }
        }
        const rules = skill?.pageRules;
        if (!rules) continue;
        if (rules.restoreLightOnKill && other.hp === 0) fullLight.add(own.id);
        if (rules.destroyPendingOnHit && resolution.pageTotals[side].pageDamageDealt > 0) {
            const choices = schedule.slots.filter(s => s.actorId === other.id && pending(s));
            if (choices.length) cancelSlotIds.push(choices[rng.int(0, choices.length - 1, 'LoR:destroy-page')].slotId);
        }
        if (rules.repeatOnKillOrStagger && own.hp > 0 && (other.hp === 0 || (!oldTarget.staggered && other.staggered))) {
            const choices = [...combatantById.values()].filter(a => a.hp > 0 && a.id !== other.id && a.faction !== own.faction);
            if (!choices.length) continue;
            const target = choices[rng.int(0, choices.length - 1, 'LoR:follow-up')];
            const follow = resolveLorAction({ attacker: own, attackerSkill: skill, defender: target, round, rng });
            extra.push(follow);
            resolution[side] = follow.attacker;
            combatantById.set(own.id, follow.attacker);
            combatantById.set(target.id, follow.defender);
        }
    }
}

function settleEgoCooldowns(participants, reservations, combatantById) {
    for (const [before, after, slot] of participants) {
        if (!after.lorDeckRules) continue;
        delete after.currentPageIndex;
        const coins = after.emotionState.totalCoins - (before.emotionState?.totalCoins ?? 0);
        const ego = reservations.get(slot?.slotId)?.ego;
        for (const ally of combatantById.values()) {
            if (ally.faction !== after.faction || !ally.egoPool) continue;
            ally.egoPool = ally.egoPool.map(entry => {
                const own = ally.id === after.id;
                if (!own && entry.scope !== 'floor') return entry;
                const [next] = tickEgoCooldowns([entry], coins);
                return ego?.pageId === entry.pageId ? markEgoPageUsed([next], entry.pageId)[0] : next;
            });
        }
    }
}

function finishRoundPiles({ combatants, prepared, combatantById, reservations, played, destroyedPages, fullLight, rng }) {
    const pagesUsed = new Map();
    for (const [slotId, { reservedIndex, cost, ego }] of reservations) {
        const actor = combatantById.get(prepared.slotById.get(slotId).actorId);
        if (played.has(slotId)) pagesUsed.set(actor.id, (pagesUsed.get(actor.id) ?? 0) + 1);
        if (destroyedPages.has(slotId)) played.add(slotId);
        if (!played.has(slotId) && cost) setLorLight(actor, Math.min(actor.maxResource ?? Infinity, lorLight(actor) + cost));
        if (ego) continue;
        const page = actor.lorReservedPages[reservedIndex];
        if (!played.has(slotId)) {
            if (actor.handPages.length < actor.lorDeckRules.insertLimit) actor.handPages.push(page);
            else actor.deck.unshift(page);
        } else if (page.keywords?.includes('equip')) actor.deck.push(page);
        else if (!page.keywords?.includes('exhaust')) actor.discardPile.push(page);
    }
    const updatedCombatants = combatants.map(combatant => {
        const actor = combatantById.get(combatant.id);
        if (!actor.lorDeckRules) return actor;
        delete actor.lorReservedNames;
        delete actor.lorReservedPages;
        finishLorPiles(actor);
        const next = onSceneEndStaggerRecovery(onSceneEndCounterCleanup(actor));
        if (isDefeated(next)) return next;
        const previous = next.emotionState?.level ?? 0;
        const locked = next.passives?.some(p => p.emotionLimit <= previous && !next.statusEffects?.[p.releaseStatus]?.stacks);
        if (!locked) next.emotionState = advanceEmotionLevelIfReady(next.emotionState);
        const raised = next.emotionState.level > previous;
        if (next.resource != null) {
            next.maxResource ??= Math.max(3, lorLight(next));
            if (raised) next.maxResource = Math.min(9, next.maxResource + 1);
            setLorLight(next, raised || fullLight.has(next.id) ? next.maxResource : Math.min(next.maxResource, lorLight(next) + 1));
        }
        const assimilation = next.statusEffects?.['同化'];
        if (assimilation && --assimilation.stacks <= 0) {
            delete next.statusEffects['同化'];
            next.statuses = next.statuses.filter(s => s !== '同化');
        }
        expireSpeedStatuses(next);
        if (next.nextSceneStatuses || next.sceneStatuses) {
            const existing = next.statuses ?? [];
            next.statusEffects ??= {};
            const expired = new Set(next.sceneStatuses ?? []);
            for (const key of expired) delete next.statusEffects[key];
            Object.assign(next.statusEffects, next.nextSceneStatuses);
            next.sceneStatuses = Object.keys(next.nextSceneStatuses ?? {});
            next.statuses = [...new Set([...existing.filter(s => !expired.has(s)), ...Object.keys(next.statusEffects)])];
            next.nextSceneStatuses = {};
        }
        const extraDraw = previous === 5 && pagesUsed.get(next.id) >= 2 ? 1 : 0;
        drawLorPages(next, next.lorDeckRules.drawPerScene + extraDraw, rng);
        return beginLorScene(next, rng);
    });
    syncFloorEgo(updatedCombatants);
    return updatedCombatants;
}

function preflightRound({ combatants, schedule, rulesProfile }) {
    const combatantById = new Map(combatants.map(combatant => [combatant.id, combatant]));
    const slotById = new Map(schedule.slots.map(slot => [slot.slotId, slot]));
    const slotIdsByActor = new Map(combatants.map(combatant => [combatant.id, []]));
    const skillMaps = new Map();
    const campByActor = new Map();

    for (const combatant of combatants) {
        assertCombatantFeaturesSupported(combatant);
        skillMaps.set(combatant.id, createSkillMap(combatant));
    }

    const skillBySlotId = new Map();
    for (const slot of schedule.slots) {
        const actor = combatantById.get(slot.actorId);
        if (!actor) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_ACTOR,
                `Action slot ${slot.slotId} references unknown actor ${slot.actorId}.`,
            );
        }
        const knownCamp = campByActor.get(slot.actorId);
        if (knownCamp !== undefined && knownCamp !== slot.campId) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `Actor ${slot.actorId} cannot use slots from multiple camps in one round.`,
            );
        }
        campByActor.set(slot.actorId, slot.campId);
        slotIdsByActor.get(slot.actorId).push(slot.slotId);

        if (slot.skip) continue;
        if (!slot.skillId) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_SKILL,
                `Action slot ${slot.slotId} must select a skillId.`,
            );
        }
        const skill = skillMaps.get(slot.actorId).get(slot.skillId);
        if (!skill) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_SKILL,
                `Action slot ${slot.slotId} references unknown skill ${slot.skillId} for actor ${slot.actorId}.`,
            );
        }
        assertSkillSupported(actor, skill, rulesProfile);
        skillBySlotId.set(slot.slotId, skill);

        if (!slot.targetSlotId) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_TARGET,
                `Attack slot ${slot.slotId} must explicitly target another speed slot.`,
            );
        }
        const targetSlot = slotById.get(slot.targetSlotId);
        if (!targetSlot) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_TARGET,
                `Action slot ${slot.slotId} references unknown target slot ${slot.targetSlotId}.`,
            );
        }
        if (targetSlot.actorId === slot.actorId || targetSlot.campId === slot.campId) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_TARGET,
                `Action slot ${slot.slotId} must target an opposing actor and camp.`,
            );
        }
        const target = combatantById.get(targetSlot.actorId);
        if (!target) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.UNKNOWN_TARGET,
                `Target slot ${targetSlot.slotId} references unknown actor ${targetSlot.actorId}.`,
            );
        }
        if (actor.mode !== target.mode) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.MODE_MISMATCH,
                `Action ${slot.slotId} cannot resolve ${actor.mode} against ${target.mode}.`,
            );
        }
    }

    return { slotById, slotIdsByActor, skillBySlotId };
}

function normalizeCombatants(source) {
    if (!Array.isArray(source) || source.length === 0) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            'combatants must be a non-empty array.',
        );
    }
    if (source.length > MAX_COMBATANTS) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `combatants cannot exceed ${MAX_COMBATANTS} entries.`,
        );
    }

    const actorIds = new Set();
    const recordIds = new Set();
    return source.map((combatant, index) => {
        if (!isPlainObject(combatant)) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `combatants[${index}] must be a JSON object.`,
            );
        }
        const cloned = cloneJson(combatant);
        const actorId = requiredIdentifier(cloned.id, `combatants[${index}].id`);
        if (actorIds.has(actorId)) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.DUPLICATE_ACTOR_ID,
                `Duplicate combatant actorId: ${actorId}.`,
            );
        }
        actorIds.add(actorId);

        if (cloned.recordId !== undefined && cloned.recordId !== null) {
            const recordId = requiredIdentifier(
                cloned.recordId,
                `combatants[${index}].recordId`,
            );
            if (recordIds.has(recordId)) {
                throw controllerError(
                    COMBAT_ROUND_ERROR_CODES.DUPLICATE_RECORD_ID,
                    `Duplicate combatant recordId: ${recordId}.`,
                );
            }
            recordIds.add(recordId);
            cloned.recordId = recordId;
        }

        cloned.id = actorId;
        requiredIdentifier(cloned.name, `combatants[${index}].name`);
        finiteNumber(cloned.hp, `combatants[${index}].hp`);
        const maxHp = finiteNumber(cloned.maxHp, `combatants[${index}].maxHp`);
        if (cloned.hp < 0 || maxHp <= 0 || cloned.hp > maxHp) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `combatants[${index}] has an invalid HP range.`,
            );
        }
        finiteNumber(cloned.attackLevel, `combatants[${index}].attackLevel`);
        finiteNumber(cloned.defenseLevel, `combatants[${index}].defenseLevel`);
        if (!Array.isArray(cloned.skills) || cloned.skills.length > MAX_SKILLS_PER_COMBATANT) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `combatants[${index}].skills must be an array with at most ${MAX_SKILLS_PER_COMBATANT} entries.`,
            );
        }
        if (!Array.isArray(cloned.statuses)) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `combatants[${index}].statuses must be an array.`,
            );
        }
        return cloned;
    });
}

function createSkillMap(combatant) {
    const skills = new Map();
    combatant.skills.forEach((skill, index) => {
        if (!isPlainObject(skill)) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
                `Skill ${index + 1} on ${combatant.id} must be a JSON object.`,
            );
        }
        const id = requiredIdentifier(skill.id, `${combatant.id}.skills[${index}].id`);
        if (skills.has(id)) {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.DUPLICATE_SKILL_ID,
                `Combatant ${combatant.id} has duplicate skillId ${id}.`,
            );
        }
        skills.set(id, skill);
    });
    return skills;
}

function assertSkillSupported(combatant, skill, rulesProfile) {
    if (combatant.mode === COMBAT_MODES.LOR && skill.kind === 'skill_lor' && Array.isArray(skill.dice)) {
        return;
    }
    if (combatant.mode === COMBAT_MODES.LC && skill.kind === 'skill_lc' && Array.isArray(skill.coins)) {
        parseStructuredLcSkill(skill);
        return;
    }
    const type = normalizeSkillType(skill.type);
    if (containsMarker(type, COUNTER_MARKERS)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.COUNTER_UNSUPPORTED,
            `Counter skill "${skill.name ?? skill.id}" is not supported by this round controller.`,
        );
    }
    if (containsMarker(type, EVADE_MARKERS)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.EVADE_UNSUPPORTED,
            `Evade skill "${skill.name ?? skill.id}" is not supported by this round controller.`,
        );
    }
    if (containsMarker(type, GUARD_MARKERS)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.GUARD_UNSUPPORTED,
            `Guard skill "${skill.name ?? skill.id}" has no unambiguous final-power adapter.`,
        );
    }
    if (containsMarker(type, STATUS_MARKERS) || hasStructuredStatusDeclaration(skill)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.STATUS_UNSUPPORTED,
            `Executable status skill "${skill.name ?? skill.id}" is not supported.`,
        );
    }
    if (containsMarker(type, LOR_TYPED_ATTACK_MARKERS)
        || hasMeaningfulValue(skill.attackType)
        || hasMeaningfulValue(skill.affinity)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.LOR_RESISTANCE_UNSUPPORTED,
            `LoR typed attack/resistance data on "${skill.name ?? skill.id}" is not supported.`,
        );
    }
    if (type && !ATTACK_TYPES.has(type)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.UNSUPPORTED_SKILL_TYPE,
            `Unsupported skill type "${skill.type}" on "${skill.name ?? skill.id}".`,
        );
    }

    if (combatant.mode === COMBAT_MODES.LC) {
        const parsed = parseLcSkill(skill);
        if (parsed.algorithm === 'multiply'
            && rulesProfile.features.multiplySettlement.strategy === 'off') {
            throw controllerError(
                COMBAT_ROUND_ERROR_CODES.MULTIPLY_UNSUPPORTED,
                `LC multiply skill "${skill.name ?? skill.id}" is disabled by the locked rules.`,
            );
        }
        return;
    }
    if (combatant.mode === COMBAT_MODES.LOR) {
        if (skill.kind !== 'skill_lor' || !Array.isArray(skill.dice)) parseLorDice(skill.formula);
        return;
    }
    throw controllerError(
        COMBAT_ROUND_ERROR_CODES.UNSUPPORTED_MODE,
        `Combat mode ${String(combatant.mode)} is not supported by this round controller.`,
    );
}

function assertCombatantFeaturesSupported(combatant) {
    if (![COMBAT_MODES.LC, COMBAT_MODES.LOR].includes(combatant.mode)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.UNSUPPORTED_MODE,
            `Combat mode ${String(combatant.mode)} is not supported by this round controller.`,
        );
    }
    const structuredSystem = combatant.system === 'lor' || combatant.system === 'lc';
    if (hasMeaningfulValue(combatant.resistances)
        || (!structuredSystem && (hasMeaningfulValue(combatant.hpResistances)
            || hasMeaningfulValue(combatant.staggerResistances)))
        || metadataContainsResistance(combatant.metadata)) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.LOR_RESISTANCE_UNSUPPORTED,
            `Combatant ${combatant.id} declares deferred LoR resistance data.`,
        );
    }
}

function resolveModeAction({
    context, round,
    attacker,
    attackerSkill,
    defender,
    defenderSkill,
    rng,
    rulesProfile,
}) {
    if (attacker.mode === COMBAT_MODES.LC) {
        return resolveLcAction({
            round,
            attacker,
            attackerSkill,
            defender,
            defenderSkill,
            rng,
            rulesProfile,
        });
    }
    if (attacker.mode === COMBAT_MODES.LOR) {
        return resolveLorAction({
            context: { ...context, disableLevelAdvantage: attacker.system === 'lor' || defender.system === 'lor' },
            round,
            attacker,
            attackerSkill,
            defender,
            defenderSkill,
            rng,
        });
    }
    throw controllerError(
        COMBAT_ROUND_ERROR_CODES.UNSUPPORTED_MODE,
        `Combat mode ${String(attacker.mode)} is not supported by this round controller.`,
    );
}

function createInitialCapabilities(combatants, slotIdsByActor) {
    return Object.fromEntries(combatants.map(combatant => {
        const defeated = isDefeated(combatant);
        return [combatant.id, {
            canAct: !defeated && !combatant.skipRemainingActions,
            canBeTargeted: !defeated,
            defeated,
            cancelSlotIds: defeated ? slotIdsByActor.get(combatant.id) : [],
        }];
    }));
}

function createDefeatCapabilityChanges(combatants, slotIdsByActor) {
    const changes = Object.create(null);
    for (const combatant of combatants) {
        if (!isDefeated(combatant)) {
            if (combatant.skipRemainingActions) changes[combatant.id] = { canAct: false };
            continue;
        }
        changes[combatant.id] = {
            canAct: false,
            canBeTargeted: false,
            defeated: true,
            cancelSlotIds: slotIdsByActor.get(combatant.id) ?? [],
        };
    }
    return changes;
}

function isDefeated(combatant) {
    if (!combatant) return true;
    return Number(combatant.hp) <= 0
        || (combatant.statuses || []).some(status => String(status).trim().toLowerCase() === 'dead');
}

function actionIdentity(action, actorSlot, targetSlot) {
    return {
        eventId: action.eventId,
        kind: action.kind,
        plannedKind: action.plannedKind,
        chainId: action.chainId,
        actorSlotId: actorSlot.slotId,
        targetSlotId: targetSlot.slotId,
        actorId: actorSlot.actorId,
        targetActorId: targetSlot.actorId,
        attackerSkillId: actorSlot.skillId,
        defenderSkillId: action.kind === 'clash' ? targetSlot.skillId : null,
        producesSp: action.kind === 'clash',
        downgradeReason: action.downgradeReason ?? null,
    };
}

function createResolutionSummary(result) {
    const toAttacker = finiteDamage(result.damage?.toAttacker);
    const toDefender = finiteDamage(result.damage?.toDefender);
    let actor = '-';
    let skill = '-';
    let target = '-';
    let outcome = '势均';

    if (result.flags?.unopposed) {
        actor = result.attacker.name;
        skill = result.attackerSkill || '-';
        target = result.defender.name;
        outcome = '单方面攻击';
    } else if (result.flags?.attackerWins) {
        actor = result.attacker.name;
        skill = result.attackerSkill || '-';
        target = result.defender.name;
        outcome = result.flags.unbreakableCounterBy ? '拼点胜（遭反击）' : '拼点胜';
    } else if (result.flags?.defenderWins) {
        actor = result.defender.name;
        skill = result.defenderSkill || '-';
        target = result.attacker.name;
        outcome = result.flags.unbreakableCounterBy ? '拼点胜（遭反击）' : '拼点胜';
    } else if (toAttacker > 0 && toDefender > 0) {
        actor = `${result.attacker.name}/${result.defender.name}`;
        skill = `${result.attackerSkill || '-'}/${result.defenderSkill || '-'}`;
        target = '双方';
        outcome = '互有损伤';
    } else if (toDefender > 0) {
        actor = result.attacker.name;
        skill = result.attackerSkill || '-';
        target = result.defender.name;
        outcome = '命中';
    } else if (toAttacker > 0) {
        actor = result.defender.name;
        skill = result.defenderSkill || '-';
        target = result.attacker.name;
        outcome = '反击命中';
    } else if (result.mode === 'LoR') {
        actor = result.attacker.name;
        skill = [result.attackerSkill, result.defenderSkill].filter(Boolean).join(' / ');
        target = result.defender.name;
    }

    const damage = toAttacker > 0 && toDefender > 0
        ? `${result.attacker.name}:${toAttacker}; ${result.defender.name}:${toDefender}`
        : (toDefender > 0 ? toDefender : toAttacker);
    return {
        round: result.round,
        actor,
        skill,
        target,
        result: outcome,
        damage,
        statusChange: summarizeStatusChange(result.attacker, result.defender),
        resourceChange: summarizeResourceChange(result),
    };
}

function createSkippedSummary({ round, attacker, attackerSkill, defender, reason }) {
    return {
        round,
        actor: attacker?.name ?? '-',
        skill: attackerSkill?.name ?? '-',
        target: defender?.name ?? '-',
        result: reason === 'target_defeated' ? '跳过（目标已败北）' : `跳过（${reason}）`,
        damage: 0,
        statusChange: '-',
        resourceChange: '-',
    };
}

function summarizeStatusChange(attacker, defender) {
    const attackerStatus = (attacker.statuses || []).join(',') || '-';
    const defenderStatus = (defender.statuses || []).join(',') || '-';
    return `${attacker.name}:${attackerStatus}; ${defender.name}:${defenderStatus}`;
}

function summarizeResourceChange(result) {
    if (!result.spDelta) return '-';
    const attackerDelta = finiteSigned(result.spDelta.attacker);
    const defenderDelta = finiteSigned(result.spDelta.defender);
    if (attackerDelta === 0 && defenderDelta === 0) return '-';
    return `${result.attacker.name}:SP${formatSigned(attackerDelta)}; ${result.defender.name}:SP${formatSigned(defenderDelta)}`;
}

function cloneResolution(result) {
    const portable = cloneJson(result);
    if (portable.report && !portable.report.events && Array.isArray(result.report?.events)) {
        portable.report.events = cloneJson(result.report.events);
    }
    return portable;
}

function assertResolutionIdentity(result, attackerId, defenderId) {
    if (result?.attacker?.id !== attackerId || result?.defender?.id !== defenderId) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            'Mode resolver changed a combatant identity.',
        );
    }
}

function snapshotRng(rng) {
    if (!(rng instanceof SeededRandom) || typeof rng.snapshot !== 'function') {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.RNG_INVALID,
            'Combat round resolution requires a SeededRandom instance with cursor support.',
        );
    }
    try {
        return cloneJson(rng.snapshot());
    } catch (error) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.RNG_INVALID,
            `Combat RNG cursor is invalid: ${error.message}`,
        );
    }
}

function normalizeSkillType(value) {
    if (value === undefined || value === null || String(value).trim() === '') return '';
    return String(value).trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function containsMarker(value, markers) {
    return markers.some(marker => value.includes(marker));
}

function hasStructuredStatusDeclaration(skill) {
    if (STRUCTURED_STATUS_KEYS.some(key => hasMeaningfulValue(skill[key]))) return true;
    return typeof skill.effects === 'object' && hasMeaningfulValue(skill.effects);
}

function metadataContainsResistance(metadata) {
    if (!isPlainObject(metadata)) return false;
    return Object.entries(metadata).some(([key, value]) => (
        /resistance|抗性/i.test(key) && hasMeaningfulValue(value)
    ));
}

function hasMeaningfulValue(value) {
    if (value === undefined || value === null || value === false) return false;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        return normalized !== '' && normalized !== '-' && normalized !== 'off' && normalized !== 'none';
    }
    if (Array.isArray(value)) return value.length > 0;
    if (isPlainObject(value)) return Object.keys(value).length > 0;
    return true;
}

function finiteDamage(value) {
    const parsed = Number(value);
    assertCombatSafeNumber(parsed, 'Combat resolution damage');
    return parsed > 0 ? parsed : 0;
}

function finiteSigned(value) {
    const parsed = Number(value);
    return assertCombatSafeNumber(parsed, 'Combat signed delta');
}

function formatSigned(value) {
    return value >= 0 ? `+${value}` : String(value);
}

function requiredIdentifier(value, label) {
    if (typeof value !== 'string') {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must be a string.`,
        );
    }
    const text = value.trim();
    if (!text || text.length > MAX_IDENTIFIER_LENGTH) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must contain 1 to ${MAX_IDENTIFIER_LENGTH} characters.`,
        );
    }
    return text;
}

function positiveSafeInteger(value, label) {
    if (!Number.isSafeInteger(value) || value < 1) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must be a positive safe integer.`,
        );
    }
    return value;
}

function nonNegativeSafeInteger(value, label) {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must be a non-negative safe integer.`,
        );
    }
    return value;
}

function finiteNumber(value, label) {
    if (typeof value !== 'number') {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must be a finite number.`,
        );
    }
    try {
        return assertCombatSafeNumber(value, label);
    } catch {
        throw controllerError(
            COMBAT_ROUND_ERROR_CODES.INVALID_INPUT,
            `${label} must be finite and within +/-${Number.MAX_SAFE_INTEGER}.`,
        );
    }
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function cloneJson(value) {
    return JSON.parse(JSON.stringify(value));
}

function controllerError(code, message) {
    return new CombatRoundControllerError(code, message);
}
