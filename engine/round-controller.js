import {
    applyScheduledActionResult,
    createActionSchedule,
    createActionScheduleState,
    nextScheduledAction,
} from './action-scheduler.js';
import { COMBAT_MODES } from './combatant.js';
import { resolveLcAction, parseLcSkill } from './modes/lc.js';
import { parseStructuredLcSkill } from './lc-block-runtime.js';
import { parseLorDice, resolveLorAction } from './modes/lor.js';
import { drawLorPages, syncLorPiles } from './lor-deck.js';
import { onSceneEndCounterCleanup } from './lor-mechanics.js';
import { SeededRandom } from './random.js';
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
 * Only attack-vs-attack clashes and explicit one-sided attacks are orchestrated
 * here. Guard has a stable fail-closed error until a mode adapter can produce
 * its unambiguous final guard power; counter, evade, executable statuses and
 * LoR typed resistance are likewise rejected instead of being downgraded.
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
    const schedule = createActionSchedule({
        slots: input.slots,
        chains: input.chains ?? [],
    });
    const prepared = preflightRound({ combatants, schedule, rulesProfile });
    const combatantById = new Map(combatants.map(combatant => [combatant.id, combatant]));
    // A slotted page is unavailable for a second slot or an in-combat discard.
    const reservations = new Map();
    const played = new Set();
    for (const slot of schedule.slots) {
        const actor = combatantById.get(slot.actorId);
        if (!actor.lorDeckRules) continue;
        const index = actor.handPages.findIndex(page => page.id === slot.skillId);
        if (index < 0) throw controllerError(COMBAT_ROUND_ERROR_CODES.UNKNOWN_SKILL,
            `LoR page ${slot.skillId} is not available in ${actor.name}'s hand.`);
        reservations.set(slot.slotId, actor.handPages.splice(index, 1)[0]);
        (actor.lorReservedNames ??= []).push(reservations.get(slot.slotId).name || slot.skillId);
        actor.handCount = actor.handPages.length;
    }

    let schedulerState = createActionScheduleState(schedule, {
        capabilities: createInitialCapabilities(combatants, prepared.slotIdsByActor),
    });
    const actionResults = [];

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
        const resolution = resolveModeAction({
            round,
            attacker,
            attackerSkill,
            defender,
            defenderSkill,
            rng,
            rulesProfile,
        });

        assertCombatNumericTree(resolution, 'Combat mode resolution');
        assertResolutionIdentity(resolution, attacker.id, defender.id);
        played.add(actorSlot.slotId);
        if (defenderSkill) played.add(targetSlot.slotId);
        combatantById.set(attacker.id, resolution.attacker);
        combatantById.set(defender.id, resolution.defender);

        const capabilityChanges = createDefeatCapabilityChanges(
            [resolution.attacker, resolution.defender],
            prepared.slotIdsByActor,
        );
        const summary = createResolutionSummary(resolution);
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
            capabilityChanges,
        });
    }

    for (const [slotId, page] of reservations) {
        const actor = combatantById.get(prepared.slotById.get(slotId).actorId);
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
        syncLorPiles(actor);
        // Prepare the selectable hand before the host asks for next scene's slots.
        if (!isDefeated(actor)) drawLorPages(actor, actor.lorDeckRules.drawPerScene, rng);
        return onSceneEndCounterCleanup(actor);
    });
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
        roundSummaries: actionResults.map(result => cloneJson(result.summary)),
        schedule: cloneJson(schedule),
        schedulerState: cloneJson(schedulerState),
        schedulerTrace: cloneJson(schedulerState.events),
        rngCursorBefore,
        rngCursor: cloneJson(rng.snapshot()),
    };
    assertCombatNumericTree(result, 'Combat round result');
    return result;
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
    round,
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
            canAct: !defeated,
            canBeTargeted: !defeated,
            defeated,
            cancelSlotIds: defeated ? slotIdsByActor.get(combatant.id) : [],
        }];
    }));
}

function createDefeatCapabilityChanges(combatants, slotIdsByActor) {
    const changes = Object.create(null);
    for (const combatant of combatants) {
        if (!isDefeated(combatant)) continue;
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
