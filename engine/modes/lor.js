import { CombatReport } from '../report.js';
import { refreshSpeedDice } from '../lor-speed.js';
import { COMBAT_SEED_LIMITS, CombatSeedLimitError } from '../seed-parser.js';
import {
    assertCombatNumericTree,
    assertCombatSafeNumber,
    safeCombatAdd,
    safeCombatSubtract,
} from '../numeric-safety.js';
import { SeededRandom, createSeededRandomTransaction } from '../random.js';
import { validateCodexAsset, BLOCK_LIMITS, MAX_APPENDED_PAGE_DICE } from '../../codex/block-schema.js';
import { executeBlockList } from '../../codex/block-executor.js';
import {
    passiveBlocks, computeEffectiveSpeedDice, createEmotionState, recordDieRollEmotion, recordClashOutcomeEmotion, runDieHookBlocks,
    applyStaggerDamage, getEffectiveResistanceMultiplier,
} from '../lor-mechanics.js';
import { safeCombatMultiply } from '../numeric-safety.js';

/** Parse LoR dice shorthand such as [3-8][4-9]. */
export function parseLorDice(formula) {
    const source = String(formula ?? '');
    assertLorFormulaLength(source);
    const dice = [];
    for (const match of source.matchAll(/\[(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)\]/g)) {
        if (dice.length >= COMBAT_SEED_LIMITS.lorDicePerSkill) {
            throw new CombatSeedLimitError(
                'COMBAT_SEED_TOO_MANY_LOR_DICE',
                `LoR dice count per skill exceeds hard limit ${COMBAT_SEED_LIMITS.lorDicePerSkill} (received at least ${dice.length + 1}).`,
                {
                    limit: COMBAT_SEED_LIMITS.lorDicePerSkill,
                    actual: dice.length + 1,
                    field: 'skill.formula',
                },
            );
        }
        const min = Number(match[1]);
        const max = Number(match[2]);
        if (!isValidDieBound(min) || !isValidDieBound(max)) {
            const error = new RangeError(
                `LoR die bounds must be finite non-negative safe integers: [${match[1]}-${match[2]}]`,
            );
            error.code = 'COMBAT_LOR_DIE_VALUE_OUT_OF_RANGE';
            error.min = match[1];
            error.max = match[2];
            throw error;
        }
        if (min > max) {
            const error = new RangeError(`Invalid LoR die range: [${min}-${max}]`);
            error.code = 'COMBAT_LOR_DIE_RANGE_INVALID';
            error.min = min;
            error.max = max;
            throw error;
        }
        dice.push({ min, max });
    }
    if (!dice.length) throw new Error(`LoR skill has no dice: ${formula}`);
    return dice;
}

function isValidDieBound(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function assertLorFormulaLength(formula) {
    const actual = formula.length;
    if (actual <= COMBAT_SEED_LIMITS.skillFormulaChars) return;
    throw new CombatSeedLimitError(
        'COMBAT_SEED_SKILL_FORMULA_TOO_LONG',
        `Combat skill formula length exceeds hard limit ${COMBAT_SEED_LIMITS.skillFormulaChars} (received ${actual}).`,
        {
            limit: COMBAT_SEED_LIMITS.skillFormulaChars,
            actual,
            field: 'skill.formula',
        },
    );
}

export function calculateLevelAdvantage(ownLevel, opposingLevel) {
    const own = assertCombatSafeNumber(Number(ownLevel), 'LoR own level');
    const opposing = assertCombatSafeNumber(Number(opposingLevel), 'LoR opposing level');
    const delta = safeCombatSubtract(own, opposing, 'LoR level difference');
    return assertCombatSafeNumber(Math.max(0, Math.floor(delta / 3)), 'LoR level advantage');
}

/**
 * Deterministically resolve one LoR attack declaration.
 * The caller supplies a SeededRandom instance so every result can be replayed from its seed.
 */
export function resolveLorAction({ round, attacker, attackerSkill, defender, defenderSkill = null, rng,
    staggered, emotionState, diceBlocks, context: actionContext = {} } = {}) {
    if (!rng || typeof rng.int !== 'function') throw new Error('LoR resolution requires a deterministic random source.');
    if (!attacker || !defender) throw new Error('LoR resolution requires attacker and defender.');
    const rngTransaction = createSeededRandomTransaction(rng);
    const resolverRng = rngTransaction.rng;
    assertCombatNumericTree(
        { round, attacker, attackerSkill, defender, defenderSkill, staggered, emotionState, diceBlocks, actionContext },
        'LoR resolution input',
    );

    const attackDice = actionDice(attackerSkill, Array.isArray(diceBlocks) ? diceBlocks : diceBlocks?.attacker);
    const defenseDice = defenderSkill ? actionDice(defenderSkill, diceBlocks?.defender) : [];
    const mirror = { attacker: attackerSkill?.pageRules?.copyOpposingRolls, defender: defenderSkill?.pageRules?.copyOpposingRolls };
    const copyDice = dice => dice.map(d => ({ ...d, hooks: {} }));
    if (mirror.attacker) attackDice.splice(0, attackDice.length, ...copyDice(defenseDice));
    if (mirror.defender) defenseDice.splice(0, defenseDice.length, ...copyDice(attackDice));
    const initialPageDice = JSON.parse(JSON.stringify({ attacker: attackDice, defender: defenseDice }));
    const actors = {
        attacker: prepareActor(attacker, typeof staggered === 'boolean' ? staggered : staggered?.attacker,
            emotionState?.attacker ?? (emotionState && 'level' in emotionState ? emotionState : undefined)),
        defender: prepareActor(defender, staggered?.defender, emotionState?.defender),
    };
    const hookTrace = [];
    let damageToAttacker = 0;
    let damageToDefender = 0;
    const pendingPower = { attacker: 0, defender: 0 };
    const destroyed = { attacker: 0, defender: 0 };
    const deferredDestroyed = { attacker: 0, defender: 0 };
    const currentDestroyed = { attacker: false, defender: false };
    const currentCounters = { attacker: false, defender: false };
    const pageClosed = { attacker: false, defender: false };
    const destructionEvents = [];
    const discardRequests = [];
    const lastDiscarded = {};
    let currentIndex = -1;
    const allPower = {};
    const pageTotals = {};
    const costModifiers = [];
    const burst = { attacker: 0, defender: 0 };
    const skills = { attacker: attackerSkill, defender: defenderSkill };
    for (const [side, actor] of Object.entries(actors)) {
        const stance = actor.stanceDecks?.find(s => s.id === actor.activeStanceId);
        allPower[side] = (stance?.powerBonus ?? 0) + (actor.scenePower ?? 0);
        pageTotals[side] = { pageDamageDealt: 0, pageStaggerDealt: 0 };
    }
    if (actionContext.previousTotals) Object.assign(pageTotals.attacker, actionContext.previousTotals);
    const remainingPower = { attacker: 0, defender: 0 };
    const pageDamagePct = { attacker: 0, defender: 0 };
    const pendingBounds = { attacker: { min: 0, max: 0 }, defender: { min: 0, max: 0 } };
    const oneSidedTriggered = new Set();
    const counterDice = { attacker: [], defender: [] };
    const usedCounters = { attacker: new Set(), defender: new Set() };
    const appendedCounts = { attacker: 0, defender: 0 };
    for (const side of ['attacker', 'defender']) {
        const existing = actors[side].counterDice ?? [];
        if (!Array.isArray(existing) || existing.length > BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Invalid counter dice queue.');
        counterDice[side] = existing.flatMap(die => actionDice({}, [die]));
    }
    function hook(side, dieSpec, hookName, payload = {}, skillBlocks) {
        const blocks = skillBlocks ?? dieSpec?.hooks?.[hookName];
        if (!blocks?.length) return { powerDelta: 0, extraRerolls: 0 };
        const other = side === 'attacker' ? 'defender' : 'attacker';
        const injected = actionContext[side] ?? (side === 'attacker' && !actionContext.defender ? actionContext : {});
        const skill = side === 'attacker' ? attackerSkill : defenderSkill;
        payload = { ...payload, livingAllies: injected.livingAllies ?? 1 };
        const context = { mode: 'skill', system: 'lor', self: toBlockActor(actors[side]),
            target: toBlockActor(actors[other]), event: { ...payload, ...(lastDiscarded[side] ? { lastDiscarded: lastDiscarded[side] } : {}) },
            rng: resolverRng instanceof SeededRandom ? resolverRng : undefined,
            context: { ...injected, currentPageId: skill?.id, currentPageName: skill?.name ?? injected.currentPageName, currentPageDice: initialPageDice[side] } };
        const executed = skillBlocks
            ? executeBlockList(skillBlocks, context)
            : runDieHookBlocks({ dieSpec, hookName, selfActor: context.self,
                targetActor: context.target, eventPayload: context.event, context: context.context, rng: context.rng });
        actors[side] = fromBlockActor(executed.state.self, actors[side], executed.trace, 'self');
        actors[other] = fromBlockActor(executed.state.target, actors[other], executed.trace, 'target');
        hookTrace.push({ side, hookName, ...payload, trace: executed.trace });
        if (executed.state.event.lastDiscarded) lastDiscarded[side] = executed.state.event.lastDiscarded;
        discardRequests.push(...executed.state.discardRequests.map(request => ({ side, ...request })));
        for (const entry of executed.trace) {
            if ((entry.resolvedWho ?? entry.who) === 'target' && hookName !== 'onPageEnd') {
                if (entry.op === 'dealHpDamage') pageTotals[side].pageDamageDealt += entry.hpLoss;
                if (entry.op === 'dealStaggerDamage') pageTotals[side].pageStaggerDealt += entry.staggerLoss;
            }
            if (entry.op !== 'dealHpDamage') continue;
            const recipient = (entry.resolvedWho ?? entry.who) === 'self' ? side : other;
            if (recipient === 'attacker') damageToAttacker = safeCombatAdd(damageToAttacker, entry.hpLoss, 'LoR accumulated attacker damage');
            else damageToDefender = safeCombatAdd(damageToDefender, entry.hpLoss, 'LoR accumulated defender damage');
        }
        const modifiers = executed.state.modifiers;
        costModifiers.push(...modifiers.costModifiers.map(m => ({ ...m, side })));
        pendingPower[side] = safeCombatAdd(pendingPower[side], modifiers.nextDiePowerDelta, 'LoR next die power');
        const nextDestroyed = currentIndex < 0 ? destroyed : deferredDestroyed;
        nextDestroyed[other] = safeCombatAdd(nextDestroyed[other], modifiers.destroyTargetDiceCount ?? (modifiers.destroyTargetNextDie ? 1 : 0), 'LoR destroyed dice');
        if (modifiers.destroyTargetCurrentDie) {
            const protectedCounter = currentCounters[other] && actors[other].persistCounterDiceThisScene === true;
            if (currentIndex >= 0 && !protectedCounter) currentDestroyed[other] = true;
            destructionEvents.push({ type: 'current', source: side, target: other, index: currentIndex + 1,
                applied: currentIndex >= 0 && !protectedCounter, protectedCounter });
        }
        allPower[side] = safeCombatAdd(allPower[side], modifiers.allDicePowerDelta, 'LoR all dice power');
        remainingPower[side] = safeCombatAdd(remainingPower[side], modifiers.remainingDicePowerDelta, 'LoR remaining dice power');
        if (hookName !== 'onRoll') {
            pendingBounds[side].min = safeCombatAdd(pendingBounds[side].min, modifiers.minDelta, 'LoR pending minimum');
            pendingBounds[side].max = safeCombatAdd(pendingBounds[side].max, modifiers.maxDelta, 'LoR pending maximum');
        }
        if (skillBlocks) pageDamagePct[side] = safeCombatAdd(pageDamagePct[side], modifiers.damagePctDelta, 'LoR page damage percent');
        if (counterDice[side].length + modifiers.addedCounterDice.length > BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Too many standby counter dice.');
        for (const counter of modifiers.addedCounterDice) counterDice[side].push(...actionDice({}, [counter]));
        for (const appended of modifiers.appendedPageDice) {
            if (appendedCounts[side] >= Math.max(0, MAX_APPENDED_PAGE_DICE - initialPageDice[side].length)) {
                hookTrace[hookTrace.length - 1].trace.push({ op: 'appendPageDie', capped: true, text: '本行动单方追加骰子已达 8 颗上限' });
                break;
            }
            appendedCounts[side]++;
            const [normalized] = actionDice({}, [appended]);
            if (normalized.category === 'counter') {
                if (counterDice[side].length >= BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Too many standby counter dice.');
                counterDice[side].push(normalized);
            } else if (!pageClosed[side]) (side === 'attacker' ? attackDice : defenseDice).push(normalized);
        }
        for (const who of modifiers.destroyRemainingDiceTargets) {
            const recipient = who === 'self' ? side : other;
            const queue = recipient === 'attacker' ? attackDice : defenseDice;
            let count = 0;
            for (let index = Math.max(0, currentIndex + 1); index < queue.length; index++) {
                if (queue[index]) { queue[index] = null; count++; }
            }
            pageClosed[recipient] = true;
            if (actors[recipient].persistCounterDiceThisScene !== true) counterDice[recipient].length = 0;
            destructionEvents.push({ type: 'remaining', source: side, target: recipient, index: currentIndex + 1, count });
        }
        if (counterDice[side].length || actors[side].counterDice) actors[side].counterDice = counterDice[side];
        assertCombatNumericTree(executed, 'LoR hook result');
        return modifiers;
    }
    function prepareRoll(side, die, index, isCounter) {
        if (!die || currentDestroyed[side] || actors[side].staggered || actors[side].skipRemainingActions) return { skipped: true, destroyed: currentDestroyed[side] };
        if (destroyed[side] > 0) {
            destroyed[side]--;
            if (!isCounter || actors[side].persistCounterDiceThisScene !== true) {
                destructionEvents.push({ type: 'next', target: side, index: index + 1, applied: true });
                return { skipped: true, destroyed: true };
            }
            hookTrace.push({ side, hookName: 'counterProtection', index: index + 1,
                trace: [{ op: 'setCounterPersistence', text: `${actors[side].name} 的「古老规则」保护待机反击骰免于摧毁` }] });
        }
        const nextPower = pendingPower[side];
        pendingPower[side] = 0;
        const remaining = remainingPower[side];
        const bounds = pendingBounds[side];
        pendingBounds[side] = { min: 0, max: 0 };
        const modifiers = hook(side, die, 'onRoll', { index: index + 1 });
        return { die, nextPower, remaining, bounds, modifiers };
    }
    function finishRoll(side, prepared, index, oneAttempt = undefined) {
        if (prepared.skipped || currentDestroyed[side] || actors[side].staggered || actors[side].skipRemainingActions) {
            return { rolled: null, total: null, destroyed: prepared.destroyed || currentDestroyed[side] };
        }
        const { die, nextPower, remaining, bounds, modifiers } = prepared;
        const min = Math.max(0, safeCombatAdd(die.min,
            safeCombatAdd(bounds.min, modifiers.minDelta ?? 0, 'LoR minimum delta'), 'LoR modified minimum'));
        const max = Math.max(min, safeCombatAdd(die.max,
            safeCombatAdd(bounds.max, modifiers.maxDelta ?? 0, 'LoR maximum delta'), 'LoR modified maximum'));
        if (actors[side].staggered || actors[side].skipRemainingActions) return { rolled: null, total: null };
        if (!Number.isSafeInteger(modifiers.extraRerolls) || modifiers.extraRerolls < 0
            || modifiers.extraRerolls > BLOCK_LIMITS.maxLoopIterations) {
            throw new RangeError('LoR hook rerolls exceed the per-die limit.');
        }
        let rolled;
        for (let attempt = oneAttempt ?? 0; attempt <= (oneAttempt ?? modifiers.extraRerolls); attempt++) {
            const label = `LoR:R${round}:${side === 'attacker' ? 'A' : 'D'}:${index + 1}${attempt ? `:reroll${attempt}` : ''}`;
            rolled = resolverRng.int(min, max, label);
            actors[side].emotionState = recordDieRollEmotion(actors[side].emotionState, { rolled, min, max });
        }
        const effects = actors[side].statusEffects;
        const nullified = effects?.['威力无效']?.stacks > 0;
        const offensive = !['evade','block'].includes(die.dieType);
        const bonus = offensive ? (effects?.['强壮']?.stacks ?? 0) - (effects?.['虚弱']?.stacks ?? 0)
            : -(effects?.['破绽']?.stacks ?? 0);
        const basePower = (side === 'attacker' ? attackPower : defensePower) + bonus;
        const advantage = die.immuneToPower ? 0 : side === 'attacker' ? attackAdvantage : defenseAdvantage;
        const pagePower = safeCombatAdd(allPower[side], remaining, 'LoR page power');
        const power = die.immuneToPower || nullified ? 0 : safeCombatAdd(safeCombatAdd(
            safeCombatAdd(basePower, nextPower, 'LoR pending power'), modifiers.powerDelta, 'LoR hook power'), pagePower, 'LoR combined power');
        const total = safeCombatAdd(safeCombatAdd(rolled, power, 'LoR die power'), advantage, 'LoR die total');
        return { rolled, min, max, isMax: min < max && rolled === max, isMin: min < max && rolled === min,
            damage: 0, staggerDamage: 0, total, power, advantage,
            damagePct: safeCombatAdd(pageDamagePct[side], modifiers.damagePctDelta ?? 0, 'LoR die damage percent') };
    }
    function settleClashHooks(attack, defense, attackDie, defenseDie, index) {
        const { result, delta, opposed } = classifyClash(attack, defense);
        let clashDamagePct = 0;
        if (opposed) {
            actors.attacker.emotionState = recordClashOutcomeEmotion(actors.attacker.emotionState,
                result === 'Aw' ? 'win' : result === 'Bw' ? 'lose' : 'draw');
            actors.defender.emotionState = recordClashOutcomeEmotion(actors.defender.emotionState,
                result === 'Bw' ? 'win' : result === 'Aw' ? 'lose' : 'draw');
            if (result === 'Draw') {
                hook('attacker', attackDie, 'onClashDraw', dieEvent(attack, index));
                hook('defender', defenseDie, 'onClashDraw', dieEvent(defense, index));
            } else {
                const side = result === 'Aw' ? 'attacker' : 'defender';
                const other = side === 'attacker' ? 'defender' : 'attacker';
                const winningDie = side === 'attacker' ? attackDie : defenseDie;
                const losingDie = side === 'attacker' ? defenseDie : attackDie;
                const lose = () => hook(other, losingDie, 'onClashLose',
                    { ...dieEvent(side === 'attacker' ? defense : attack, index), delta });
                const win = () => hook(side, winningDie, 'onClashWin',
                    { ...dieEvent(side === 'attacker' ? attack : defense, index), delta }).damagePctDelta ?? 0;
                // A losing die's current-destruction mechanic cancels damage
                // before the invalidated winner can run its remaining effects.
                if (containsCurrentDestruction(losingDie)) {
                    lose();
                    if (!currentDestroyed[side]) clashDamagePct = win();
                } else { clashDamagePct = win(); lose(); }
            }
        }
        return { result, delta, opposed, clashDamagePct };
    }
    const attackAdvantage = actionContext?.disableLevelAdvantage ? 0 : calculateLevelAdvantage(attacker.attackLevel, defender.defenseLevel);
    const defenseAdvantage = actionContext?.disableLevelAdvantage ? 0 : calculateLevelAdvantage(defender.defenseLevel, attacker.attackLevel);
    const attackPower = numeric(attacker.attackPower, 0, 'LoR attacker power');
    const defensePower = numeric(defender.defensePower, 0, 'LoR defender power');
    const report = new CombatReport(round);
    const clashes = [];

    for (const [side, skill] of [['attacker', attackerSkill], ['defender', defenderSkill]]) {
        if (actors[side].staggered || actors[side].skipRemainingActions) continue;
        if (skill?.pageRules?.repeatWithLight) {
            const dice = side === 'attacker' ? attackDice : defenseDice;
            const repeats = Math.min(MAX_APPENDED_PAGE_DICE - dice.length, Number(actors[side].resource?.value ?? actors[side].resource ?? 0));
            for (let i = 1; i <= repeats; i++) dice.push({ ...dice[0], hooks: {
                onRoll: [{ op: 'modifyResource', who: 'self', amount: '-1' }, { op: 'modifyPower', amount: String(skill.cost + i) }],
            } });
        }
        hook(side, null, 'onUse', {}, skill?.onUse);
        if (!actors[side].staggered && !actors[side].skipRemainingActions) {
            hook(side, null, 'onCombatStart', {}, skill?.onCombatStart);
        }
    }

    let sequence = 1;

    for (let index = 0; index < Math.max(attackDice.length, defenseDice.length); index++) {
        currentIndex = index;
        for (const side of ['attacker', 'defender']) {
            destroyed[side] = safeCombatAdd(destroyed[side], deferredDestroyed[side], 'LoR pending destruction');
            deferredDestroyed[side] = 0;
            currentDestroyed[side] = false;
        }
        const attackCounter = !attackDice[index] && defenseDice[index] && counterDice.attacker.length > 0;
        const defenseCounter = !defenseDice[index] && attackDice[index] && counterDice.defender.length > 0;
        const attackDie = attackDice[index] ?? (attackCounter ? counterDice.attacker[0] : undefined);
        const defenseDie = defenseDice[index] ?? (defenseCounter ? counterDice.defender[0] : undefined);
        currentCounters.attacker = Boolean(attackCounter);
        currentCounters.defender = Boolean(defenseCounter);
        if (attackDie && defenseDie) {
            hook('attacker', attackDie, 'onClashStart', { opponentEvade: defenseDie.dieType === 'evade', index: index + 1, damage: 0, staggerDamage: 0, rolled: 0 });
            hook('defender', defenseDie, 'onClashStart', { opponentEvade: attackDie.dieType === 'evade', index: index + 1, damage: 0, staggerDamage: 0, rolled: 0 });
        }
        const available = (side, die) => die && !currentDestroyed[side] && !actors[side].staggered && !actors[side].skipRemainingActions
            && (destroyed[side] === 0 || (die === counterDice[side][0] && actors[side].persistCounterDiceThisScene === true));
        for (const [side, ownDie, other, otherDie, skill] of [
            ['attacker', attackDie, 'defender', defenseDie, attackerSkill],
            ['defender', defenseDie, 'attacker', attackDie, defenderSkill],
        ]) {
            if (available(side, ownDie) && !available(other, otherDie) && !oneSidedTriggered.has(side)) {
                oneSidedTriggered.add(side);
                hook(side, null, 'onOneSided', { index: index + 1 }, skill?.onOneSided);
            }
        }
        const preparedAttack = prepareRoll('attacker', attackDie, index, attackCounter);
        const preparedDefense = prepareRoll('defender', defenseDie, index, defenseCounter);
        const canRoll = (side, prepared) => !prepared.skipped && !currentDestroyed[side] && !actors[side].staggered && !actors[side].skipRemainingActions;
        // onRoll may cancel the opposing action. Resolve one-sided page hooks
        // before drawing either raw die so bounds and power apply consistently.
        for (const [side, prepared, other, opposing, skill] of [
            ['attacker', preparedAttack, 'defender', preparedDefense, attackerSkill],
            ['defender', preparedDefense, 'attacker', preparedAttack, defenderSkill],
        ]) {
            if (canRoll(side, prepared) && !canRoll(other, opposing) && !oneSidedTriggered.has(side)) {
                oneSidedTriggered.add(side);
                const modifiers = hook(side, null, 'onOneSided', { index: index + 1 }, skill?.onOneSided);
                const nextDelta = modifiers.nextDiePowerDelta ?? 0;
                prepared.nextPower = safeCombatAdd(prepared.nextPower, nextDelta, 'LoR one-sided next power');
                pendingPower[side] = safeCombatSubtract(pendingPower[side], nextDelta, 'LoR consumed one-sided power');
                prepared.remaining = safeCombatAdd(prepared.remaining, modifiers.remainingDicePowerDelta ?? 0, 'LoR one-sided remaining power');
                for (const [bound, field] of [['min', 'minDelta'], ['max', 'maxDelta']]) {
                    prepared.bounds[bound] = safeCombatAdd(prepared.bounds[bound], modifiers[field] ?? 0, 'LoR one-sided bounds');
                    pendingBounds[side][bound] = safeCombatSubtract(pendingBounds[side][bound], modifiers[field] ?? 0, 'LoR consumed one-sided bounds');
                }
            }
        }
        const preciseRerolls = (containsCurrentDestruction(attackDie) || containsCurrentDestruction(defenseDie))
            && ((preparedAttack.modifiers?.extraRerolls ?? 0) > 0 || (preparedDefense.modifiers?.extraRerolls ?? 0) > 0);
        let attack = finishRoll('attacker', preparedAttack, index, preciseRerolls ? 0 : undefined);
        let defense = finishRoll('defender', preparedDefense, index, preciseRerolls ? 0 : undefined);
        let resolvedClash = null;
        if (preciseRerolls) {
            const attempts = Math.max(preparedAttack.modifiers?.extraRerolls ?? 0, preparedDefense.modifiers?.extraRerolls ?? 0);
            for (let attempt = 0; attempt <= attempts; attempt++) {
                resolvedClash = settleClashHooks(attack, defense, attackDie, defenseDie, index);
                if (currentDestroyed.attacker || currentDestroyed.defender || attempt === attempts) break;
                if (attempt < (preparedAttack.modifiers?.extraRerolls ?? 0)) attack = finishRoll('attacker', preparedAttack, index, attempt + 1);
                if (attempt < (preparedDefense.modifiers?.extraRerolls ?? 0)) defense = finishRoll('defender', preparedDefense, index, attempt + 1);
            }
        }
        if ((mirror.attacker || mirror.defender) && attack.rolled !== null && defense.rolled !== null) {
            const [copy, original] = mirror.attacker ? [attack, defense] : [defense, attack];
            copy.rolled = original.rolled;
            copy.total = copy.rolled + copy.power + copy.advantage;
        }
        const attackRoll = attack.rolled;
        const defenseRoll = defense.rolled;
        const attackTotal = attack.total;
        const defenseTotal = defense.total;
        if (attackCounter && attackRoll !== null) usedCounters.attacker.add(attackDie);
        if (defenseCounter && defenseRoll !== null) usedCounters.defender.add(defenseDie);
        if (attackTotal === null && defenseTotal === null) {
            if (attackCounter && attack.destroyed) counterDice.attacker.shift();
            if (defenseCounter && defense.destroyed) counterDice.defender.shift();
            continue;
        }

        if (actionContext.massDefense && attack.total !== null) {
            const threshold = actionContext.massDefense[index] ?? 0;
            resolvedClash = { result: attack.total > threshold ? 'Aw' : 'Draw',
                delta: Math.max(0, attack.total), opposed: false, clashDamagePct: 0 };
        }
        const { result, delta, opposed, clashDamagePct } = resolvedClash
            ?? settleClashHooks(attack, defense, attackDie, defenseDie, index);
        if (result !== 'Draw') {
            const side = result === 'Aw' ? 'attacker' : 'defender';
            const other = result === 'Aw' ? 'defender' : 'attacker';
            const die = result === 'Aw' ? attackDie : defenseDie;
            const rollResult = side === 'attacker' ? attack : defense;
            const payload = { ...dieEvent(rollResult, index), delta };
            const defensive = ['block', 'evade'].includes(die.dieType);
            if (!currentDestroyed[side] && !actors[side].staggered && !actors[side].skipRemainingActions) {
                if (defensive) {
                    let staggerDamage = 0;
                    if (die.dieType === 'block' && typeof actors[other].stagger === 'number') {
                        const staggerResult = applyStaggerDamage(actors[other], delta);
                        actors[other] = staggerResult.state;
                        staggerDamage = staggerResult.staggerLoss;
                        pageTotals[side].pageStaggerDealt += staggerDamage;
                    }
                    hook(side, die, die.dieType === 'block' ? 'onBlockSuccess' : 'onEvadeSuccess', { ...payload, staggerDamage });
                } else {
                    const rules = skills[side]?.pageRules;
                    const types = actors[other].hpResistances ?? actors[other].resistances ?? {};
                    const weak = rules?.lastDieTargetsWeakness && index === initialPageDice[side].length - 1;
                    const type = weak ? ['slash','pierce','blunt'].sort((a,b) => (types[b] ?? 1) - (types[a] ?? 1))[0] : die.dieType;
                    const multiplier = getEffectiveResistanceMultiplier(actors[other], types[type] ?? 1);
                    const percent = safeCombatAdd(rollResult.damagePct ?? 0, clashDamagePct, 'LoR total damage percent');
                    const factor = Math.max(0, safeCombatAdd(100, percent, 'LoR damage percent factor') / 100);
                    let damage = Math.max(0, Math.floor(safeCombatMultiply(
                        safeCombatMultiply(delta, multiplier, 'LoR resisted damage'), factor, 'LoR percentage damage')));
                    if (rules?.burstAtEnd) {
                        burst[side] += damage;
                        damage = 0;
                    }
                    if (other === 'defender') damageToDefender = safeCombatAdd(damageToDefender, damage, 'LoR accumulated defender damage');
                    else damageToAttacker = safeCombatAdd(damageToAttacker, damage, 'LoR accumulated attacker damage');
                    const hpLoss = Math.min(actors[other].hp, damage);
                    pageTotals[side].pageDamageDealt += hpLoss;
                    actors[other] = applyDamage(actors[other], damage);
                    let staggerDamage = 0;
                    if (typeof actors[other].stagger === 'number') {
                        const staggerMultiplier = getEffectiveResistanceMultiplier(actors[other], actors[other].staggerResistances?.[type] ?? 1);
                        const loss = Math.max(0, Math.floor(safeCombatMultiply(delta, staggerMultiplier, 'LoR resisted stagger damage')));
                        const staggerResult = applyStaggerDamage(actors[other], loss);
                        actors[other] = staggerResult.state;
                        staggerDamage = staggerResult.staggerLoss;
                        pageTotals[side].pageStaggerDealt += staggerDamage;
                    }
                    const hit = { ...payload, damage: hpLoss, staggerDamage, rolled: rollResult.rolled };
                    hook(side, die, 'onHit', hit);
                    if (hpLoss) hook(side, null, 'onDamageDealt', hit, passiveBlocks(actors[side], 'onDamageDealt'));
                }
            }
        }

        if (attackCounter && (attack.destroyed || (opposed && result !== 'Aw'))) counterDice.attacker.shift();
        if (defenseCounter && (defense.destroyed || (opposed && result !== 'Bw'))) counterDice.defender.shift();

        const tags = clashTags(result, delta, attacker.name, defender.name);
        if (currentDestroyed.attacker || currentDestroyed.defender) tags.push('当前骰子已破坏');
        report.addClash({
            sequence: sequence++,
            attacker: attacker.name,
            attackerValues: attackRoll === null ? [null] : [attackRoll, attack.power, attack.advantage],
            defender: defender.name,
            defenderValues: defenseRoll === null ? [null] : [defenseRoll, defense.power, defense.advantage],
            result,
            tags,
            note: `${attackTotal ?? '—'} vs ${defenseTotal ?? '—'}`,
        });
        clashes.push({ index: index + 1, attackRoll, defenseRoll, attackTotal, defenseTotal, result, delta,
            attackDestroyed: Boolean(attack.destroyed || currentDestroyed.attacker),
            defenseDestroyed: Boolean(defense.destroyed || currentDestroyed.defender) });
    }

    for (const [side, skill] of [['attacker', attackerSkill], ['defender', defenderSkill]]) {
        if (!skill || actionContext.deferPageEnd || (side === 'attacker' ? attacker : defender).staggered) continue;
        const other = side === 'attacker' ? 'defender' : 'attacker';
        if (burst[side]) {
            const loss = Math.min(actors[other].hp, burst[side]);
            actors[other] = applyDamage(actors[other], loss);
            pageTotals[side].pageDamageDealt += loss;
            if (other === 'attacker') damageToAttacker += loss;
            else damageToDefender += loss;
            if (loss) hook(side, null, 'onDamageDealt', { damage: loss }, passiveBlocks(actors[side], 'onDamageDealt'));
        }
        const event = { ...pageTotals[side], pageName: skill.name, pageId: skill.id };
        actors[side].damageDealt = (actors[side].damageDealt ?? 0) + event.pageDamageDealt;
        hook(side, null, 'onPageEnd', event, skill.onPageEnd);
        hook(side, null, 'onPageEnd', event, passiveBlocks(actors[side], 'onPageEnd'));
    }
    const attackerCritical = false;
    const perfectBlock = false;
    const reflectionDamage = 0;

    for (const side of ['attacker', 'defender']) {
        if (actors[side].persistCounterDiceThisScene !== true) {
            counterDice[side] = counterDice[side].filter(die => !usedCounters[side].has(die));
        }
        if (actors[side].counterDice || counterDice[side].length) actors[side].counterDice = counterDice[side];
    }

    const nextAttacker = actors.attacker;
    const nextDefender = actors.defender;
    const settlementTags = [];
    if (attackerCritical) settlementTags.push('暴击');
    if (perfectBlock) settlementTags.push('完美格挡');

    if (damageToDefender > 0) {
        report.addSettlement({
            sequence: sequence++,
            actor: defender.name,
            change: `HP-${damageToDefender}`,
            tags: [...settlementTags, injuryTag(damageToDefender, defender.maxHp)],
        });
    }
    if (damageToAttacker > 0) {
        report.addSettlement({
            sequence: sequence++,
            actor: attacker.name,
            change: `HP-${damageToAttacker}`,
            tags: reflectionDamage ? ['反震', injuryTag(damageToAttacker, attacker.maxHp)] : [injuryTag(damageToAttacker, attacker.maxHp)],
        });
    }

    if (!report.events.length && attackerSkill?.kind === 'skill_lor') {
        const effects = hookTrace.filter(h => h.side === 'attacker').flatMap(h => h.trace.map(t => t.text)).filter(Boolean);
        report.addSettlement({ sequence, actor: attacker.name, change: attackerSkill.name, note: effects.join('，') || '无可结算骰子' });
    }
    const result = {
        mode: 'LoR',
        round,
        attacker: nextAttacker,
        defender: nextDefender,
        attackerSkill: attackerSkill?.name ?? '未命名技能',
        defenderSkill: defenderSkill?.name ?? null,
        clashes,
        hookTrace, pageTotals, costModifiers,
        pageEffects: hookTrace.filter(h => h.hookName === 'onPageEnd').flatMap(h => h.trace.map(t => ({ ...t, side: h.side }))),
        destructionEvents,
        discardRequests,
        damage: { toAttacker: damageToAttacker, toDefender: damageToDefender, reflection: reflectionDamage },
        flags: { attackerCritical, perfectBlock, unopposed: !defenderSkill },
        report,
        reportText: report.toText(),
    };
    assertCombatNumericTree(result, 'LoR resolution result');
    rngTransaction.commit();
    return result;
}

function actionDice(skill, providedBlocks) {
    const blocks = providedBlocks ?? skill?.diceBlocks ?? skill?.dice;
    if (blocks === undefined) {
        const parsed = parseLorDice(skill?.formula);
        if (parsed.length > BLOCK_LIMITS.maxDicePerLorPage) throw new RangeError(`LoR action cannot exceed ${BLOCK_LIMITS.maxDicePerLorPage} initial dice.`);
        return parsed;
    }
    if (Array.isArray(blocks) && !blocks.length && (skill?.onUse?.length || skill?.onCombatStart?.length)) return [];
    if (!Array.isArray(blocks) || !blocks.length) throw new TypeError('LoR diceBlocks must be a non-empty die array.');
    const normalized = validateCodexAsset({ kind: 'skill_lor', id: skill?.id || 'lor.action',
        name: skill?.name || 'LoR action', dice: blocks }).dice;
    // Use the same direct-input integer bounds contract as shorthand dice.
    for (const die of blocks) {
        if (!isValidDieBound(die?.min) || !isValidDieBound(die?.max) || die.min > die.max) {
            throw new RangeError('LoR diceBlocks require non-negative safe integer bounds with min <= max.');
        }
    }
    return normalized;
}

function dieEvent(roll, index) {
    return { index: index + 1, rolled: roll.rolled, min: roll.min, max: roll.max,
        total: roll.total, isMax: roll.isMax, isMin: roll.isMin, damage: 0, staggerDamage: 0 };
}

function classifyClash(attack, defense) {
    const a = attack.total;
    const b = defense.total;
    if (a === null && b === null) return { result: 'Draw', delta: 0, opposed: false };
    if (b === null) return { result: 'Aw', delta: a, opposed: false };
    if (a === null) return { result: 'Bw', delta: b, opposed: false };
    if (a > b) return { result: 'Aw', delta: safeCombatSubtract(a, b, 'LoR attack clash delta'), opposed: true };
    if (b > a) return { result: 'Bw', delta: safeCombatSubtract(b, a, 'LoR defense clash delta'), opposed: true };
    return { result: 'Draw', delta: 0, opposed: true };
}

function containsCurrentDestruction(die) {
    function visit(node) {
        return node && typeof node === 'object' && (node.op === 'destroyTargetCurrentDie' || Object.values(node).some(visit));
    }
    return ['onClashWin', 'onClashLose', 'onClashDraw'].some(name => visit(die?.hooks?.[name]));
}

export function beginLorScene(actor, rng) {
    actor.emotionState = createEmotionState(actor.emotionState ?? { level: actor.emotionLevel ?? 0 });
    actor.emotionLevel = actor.emotionState.level;
    if (actor.speedDice?.length || actor.system === 'lor') {
        actor.baseSpeedDice ??= actor.speedDice?.map(({ min, max }) => ({ min, max })) ?? [{ min: 2, max: 6 }];
        actor.speedDice = computeEffectiveSpeedDice(actor).map(({ min, max }) =>
            ({ min, max, value: rng.int(min, max, 'LoR:speed') }));
        refreshSpeedDice(actor);
    }
    actor.scenePower = 0;
    const blocks = passiveBlocks(actor, 'onSceneStart');
    if (!blocks.length) return actor;
    const { state, trace } = executeBlockList(blocks, { mode: 'skill', system: 'lor', self: toBlockActor(actor), rng });
    const next = fromBlockActor(state.self, actor, trace, 'self');
    next.counterDice = [...(next.counterDice ?? []), ...state.modifiers.addedCounterDice];
    next.scenePower = state.modifiers.allDicePowerDelta;
    return refreshSpeedDice(next);
}

function prepareActor(actor, staggered, emotionState) {
    const state = JSON.parse(JSON.stringify(actor));
    if (staggered !== undefined) {
        if (typeof staggered !== 'boolean') throw new TypeError('staggered must be boolean.');
        state.staggered = staggered;
    }
    state.emotionState = createEmotionState(emotionState ?? actor.emotionState);
    if (typeof state.stagger === 'number') return applyStaggerDamage(state, 0).state;
    if (state.staggered) state.skipRemainingActions = true;
    return state;
}

function toBlockActor(actor) {
    return { ...actor,
        emotionLevel: actor.emotionLevel ?? actor.emotionState?.level ?? 0,
        resource: typeof actor.resource === 'object' && actor.resource !== null ? actor.resource.value ?? 0 : actor.resource ?? 3,
        statuses: Array.isArray(actor.statuses)
            ? { ...Object.fromEntries(actor.statuses.map(name => [name, { stacks: 1, count: 0 }])), ...actor.statusEffects }
            : actor.statuses ?? {},
    };
}

function fromBlockActor(actor, previous, trace, who) {
    const next = { ...actor };
    // Executor sandbox defaults must not opt a legacy actor into stagger or
    // resource mechanics merely because an unrelated hook was executed.
    const changed = new Set();
    const fieldsByOp = {
        dealHpDamage: ['hp', 'shield'], healHp: ['hp'], dealStaggerDamage: ['stagger'],
        healStagger: ['stagger'], modifySp: ['sp'], modifyResource: ['resource'],
        addShield: ['shield'], drawCards: ['cardsDrawn', 'handCount', 'deckCount', 'discardCount'],
        addPageToHand: ['handCount'],
        discardCards: ['handCount', 'cardsDiscarded', 'discardCount', 'deckCount'],
        consumeStatus: ['statuses'], scaleStatus: ['statuses'], triggerStatusNow: ['statuses'],
    };
    for (const entry of trace) {
        if ((entry.resolvedWho ?? entry.who) !== who) continue;
        for (const field of fieldsByOp[entry.op] || []) changed.add(field);
        if (entry.op === 'applyStatus' && entry.timing === 'this_scene' && ['威力无效','虚弱','破绽','强壮'].includes(entry.statusId)) {
            next.sceneStatuses = [...new Set([...(next.sceneStatuses ?? []), entry.statusId])];
        }
        if (entry.op === 'applyStatus') changed.add(entry.timing === 'next_scene' ? 'nextSceneStatuses' : 'statuses');
    }
    for (const field of ['hp', 'maxHp', 'stagger', 'maxStagger', 'sp', 'resource',
        'maxResource', 'shield', 'cardsDrawn', 'statuses', 'nextSceneStatuses',
        'handCount', 'deckCount', 'cardsDiscarded', 'discardCount', 'emotionLevel', 'isSingleton']) {
        if (!Object.hasOwn(previous, field) && !changed.has(field)) delete next[field];
    }
    if (!Object.hasOwn(previous, 'staggered') && actor.staggered === false) delete next.staggered;
    if (previous.resource && typeof previous.resource === 'object') {
        next.resource = { ...previous.resource, value: actor.resource,
            raw: `${previous.resource.type}:${actor.resource}` };
    }
    if (Array.isArray(previous.statuses)) {
        if (changed.has('statuses') || previous.statusEffects) next.statusEffects = actor.statuses;
        next.statuses = Object.keys(actor.statuses);
    }
    return next;
}

function applyDamage(combatant, damage) {
    const hp = Math.max(
        0,
        safeCombatSubtract(
            numeric(combatant.hp, 0, 'LoR combatant HP'),
            damage,
            'LoR remaining HP',
        ),
    );
    const statuses = Array.isArray(combatant.statuses) ? [...combatant.statuses] : { ...combatant.statuses };
    if (hp === 0) {
        if (Array.isArray(statuses)) { if (!statuses.includes('dead')) statuses.push('dead'); }
        else statuses.dead = { stacks: 1, count: 0 };
    }
    return { ...combatant, hp, statuses };
}

function clashTags(result, delta, attackerName, defenderName) {
    if (result === 'Draw') return ['势均'];
    const winner = result === 'Aw' ? attackerName : defenderName;
    if (delta >= 10) return [`${winner}碾压`];
    if (delta >= 4) return [`${winner}压制`];
    return [`${winner}险胜`];
}

function injuryTag(damage, maxHp) {
    if (damage >= numeric(maxHp, 0, 'LoR max HP') * 0.5) return '致命';
    if (damage >= numeric(maxHp, 0, 'LoR max HP') * 0.3) return '重伤';
    if (damage >= numeric(maxHp, 0, 'LoR max HP') * 0.1) return '轻伤';
    return '擦伤';
}

function numeric(value, fallback = 0, label = 'LoR numeric value') {
    const parsed = Number(value);
    if ((value === undefined || value === null || value === '') && fallback !== undefined) {
        return assertCombatSafeNumber(fallback, `${label} fallback`);
    }
    return assertCombatSafeNumber(parsed, label);
}
