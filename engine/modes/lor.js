import { CombatReport } from '../report.js';
import { COMBAT_SEED_LIMITS, CombatSeedLimitError } from '../seed-parser.js';
import {
    assertCombatNumericTree,
    assertCombatSafeNumber,
    safeCombatAdd,
    safeCombatSubtract,
} from '../numeric-safety.js';
import { createSeededRandomTransaction } from '../random.js';
import { validateCodexAsset, BLOCK_LIMITS, MAX_APPENDED_PAGE_DICE } from '../../codex/block-schema.js';
import { executeBlockList } from '../../codex/block-executor.js';
import {
    createEmotionState, recordDieRollEmotion, recordClashOutcomeEmotion, runDieHookBlocks,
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
    staggered, emotionState, diceBlocks } = {}) {
    if (!rng || typeof rng.int !== 'function') throw new Error('LoR resolution requires a deterministic random source.');
    if (!attacker || !defender) throw new Error('LoR resolution requires attacker and defender.');
    const rngTransaction = createSeededRandomTransaction(rng);
    const resolverRng = rngTransaction.rng;
    assertCombatNumericTree(
        { round, attacker, attackerSkill, defender, defenderSkill, staggered, emotionState, diceBlocks },
        'LoR resolution input',
    );

    const attackDice = actionDice(attackerSkill, Array.isArray(diceBlocks) ? diceBlocks : diceBlocks?.attacker);
    const defenseDice = defenderSkill ? actionDice(defenderSkill, diceBlocks?.defender) : [];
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
    const allPower = { attacker: 0, defender: 0 };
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
        const context = { mode: 'skill', system: 'lor', self: toBlockActor(actors[side]),
            target: toBlockActor(actors[other]), event: payload };
        const executed = skillBlocks
            ? executeBlockList(skillBlocks, context)
            : runDieHookBlocks({ dieSpec, hookName, selfActor: context.self,
                targetActor: context.target, eventPayload: payload });
        actors[side] = fromBlockActor(executed.state.self, actors[side], executed.trace, 'self');
        actors[other] = fromBlockActor(executed.state.target, actors[other], executed.trace, 'target');
        hookTrace.push({ side, hookName, ...payload, trace: executed.trace });
        for (const entry of executed.trace) {
            if (entry.op !== 'dealHpDamage') continue;
            const recipient = (entry.resolvedWho ?? entry.who) === 'self' ? side : other;
            if (recipient === 'attacker') damageToAttacker = safeCombatAdd(damageToAttacker, entry.hpLoss, 'LoR accumulated attacker damage');
            else damageToDefender = safeCombatAdd(damageToDefender, entry.hpLoss, 'LoR accumulated defender damage');
        }
        const modifiers = executed.state.modifiers;
        pendingPower[side] = safeCombatAdd(pendingPower[side], modifiers.nextDiePowerDelta, 'LoR next die power');
        destroyed[other] = safeCombatAdd(destroyed[other], modifiers.destroyTargetDiceCount ?? (modifiers.destroyTargetNextDie ? 1 : 0), 'LoR destroyed dice');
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
            if (appendedCounts[side] >= MAX_APPENDED_PAGE_DICE) {
                hookTrace[hookTrace.length - 1].trace.push({ op: 'appendPageDie', capped: true, text: '本行动单方追加骰子已达 8 颗上限' });
                break;
            }
            appendedCounts[side]++;
            const [normalized] = actionDice({}, [appended]);
            if (normalized.category === 'counter') {
                if (counterDice[side].length >= BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Too many standby counter dice.');
                counterDice[side].push(normalized);
            } else (side === 'attacker' ? attackDice : defenseDice).push(normalized);
        }
        if (counterDice[side].length || actors[side].counterDice) actors[side].counterDice = counterDice[side];
        assertCombatNumericTree(executed, 'LoR hook result');
        return modifiers;
    }
    function prepareRoll(side, die, index, isCounter) {
        if (!die || actors[side].staggered || actors[side].skipRemainingActions) return { skipped: true };
        if (destroyed[side] > 0) {
            destroyed[side]--;
            if (!isCounter || actors[side].persistCounterDiceThisScene !== true) return { skipped: true, destroyed: true };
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
    function finishRoll(side, prepared, index) {
        if (prepared.skipped || actors[side].staggered || actors[side].skipRemainingActions) {
            return { rolled: null, total: null, destroyed: prepared.destroyed };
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
        for (let attempt = 0; attempt <= modifiers.extraRerolls; attempt++) {
            const label = `LoR:R${round}:${side === 'attacker' ? 'A' : 'D'}:${index + 1}${attempt ? `:reroll${attempt}` : ''}`;
            rolled = resolverRng.int(min, max, label);
            actors[side].emotionState = recordDieRollEmotion(actors[side].emotionState, { rolled, min, max });
        }
        const basePower = side === 'attacker' ? attackPower : defensePower;
        const advantage = die.immuneToPower ? 0 : side === 'attacker' ? attackAdvantage : defenseAdvantage;
        const pagePower = safeCombatAdd(allPower[side], remaining, 'LoR page power');
        const power = die.immuneToPower ? 0 : safeCombatAdd(safeCombatAdd(
            safeCombatAdd(basePower, nextPower, 'LoR pending power'), modifiers.powerDelta, 'LoR hook power'), pagePower, 'LoR combined power');
        const total = safeCombatAdd(safeCombatAdd(rolled, power, 'LoR die power'), advantage, 'LoR die total');
        return { rolled, min, max, isMax: min < max && rolled === max, isMin: min < max && rolled === min,
            damage: 0, staggerDamage: 0, total, power, advantage,
            damagePct: safeCombatAdd(pageDamagePct[side], modifiers.damagePctDelta ?? 0, 'LoR die damage percent') };
    }
    const attackAdvantage = calculateLevelAdvantage(attacker.attackLevel, defender.defenseLevel);
    const defenseAdvantage = calculateLevelAdvantage(defender.defenseLevel, attacker.attackLevel);
    const attackPower = numeric(attacker.attackPower, 0, 'LoR attacker power');
    const defensePower = numeric(defender.defensePower, 0, 'LoR defender power');
    const report = new CombatReport(round);
    const clashes = [];

    for (const [side, skill] of [['attacker', attackerSkill], ['defender', defenderSkill]]) {
        if (actors[side].staggered || actors[side].skipRemainingActions) continue;
        hook(side, null, 'onUse', {}, skill?.onUse);
        if (!actors[side].staggered && !actors[side].skipRemainingActions) {
            hook(side, null, 'onCombatStart', {}, skill?.onCombatStart);
        }
    }

    let sequence = 1;

    for (let index = 0; index < Math.max(attackDice.length, defenseDice.length); index++) {
        const attackCounter = !attackDice[index] && defenseDice[index] && counterDice.attacker.length > 0;
        const defenseCounter = !defenseDice[index] && attackDice[index] && counterDice.defender.length > 0;
        const attackDie = attackDice[index] ?? (attackCounter ? counterDice.attacker[0] : undefined);
        const defenseDie = defenseDice[index] ?? (defenseCounter ? counterDice.defender[0] : undefined);
        const available = (side, die) => die && !actors[side].staggered && !actors[side].skipRemainingActions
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
        const canRoll = (side, prepared) => !prepared.skipped && !actors[side].staggered && !actors[side].skipRemainingActions;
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
        const attack = finishRoll('attacker', preparedAttack, index);
        const defense = finishRoll('defender', preparedDefense, index);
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

        let result = 'Draw';
        let delta = 0;
        if (attackTotal !== null && defenseTotal === null) {
            result = 'Aw';
            delta = attackTotal;
        } else if (attackTotal === null && defenseTotal !== null) {
            result = 'Bw';
            delta = defenseTotal;
        } else if (attackTotal > defenseTotal) {
            result = 'Aw';
            delta = safeCombatSubtract(attackTotal, defenseTotal, 'LoR attack clash delta');
        } else if (defenseTotal > attackTotal) {
            result = 'Bw';
            delta = safeCombatSubtract(defenseTotal, attackTotal, 'LoR defense clash delta');
        }

        const opposed = attackTotal !== null && defenseTotal !== null;
        if (opposed) {
            actors.attacker.emotionState = recordClashOutcomeEmotion(actors.attacker.emotionState,
                result === 'Aw' ? 'win' : result === 'Bw' ? 'lose' : 'draw');
            actors.defender.emotionState = recordClashOutcomeEmotion(actors.defender.emotionState,
                result === 'Bw' ? 'win' : result === 'Aw' ? 'lose' : 'draw');
        }
        if (result === 'Draw' && opposed) {
            hook('attacker', attackDie, 'onClashDraw', dieEvent(attack, index));
            hook('defender', defenseDie, 'onClashDraw', dieEvent(defense, index));
        }
        if (result !== 'Draw') {
            const side = result === 'Aw' ? 'attacker' : 'defender';
            const other = result === 'Aw' ? 'defender' : 'attacker';
            const die = result === 'Aw' ? attackDie : defenseDie;
            const losingDie = result === 'Aw' ? defenseDie : attackDie;
            const rollResult = side === 'attacker' ? attack : defense;
            const losingRoll = side === 'attacker' ? defense : attack;
            const payload = { ...dieEvent(rollResult, index), delta };
            let clashDamagePct = 0;
            if (opposed) {
                clashDamagePct = hook(side, die, 'onClashWin', payload).damagePctDelta ?? 0;
                hook(other, losingDie, 'onClashLose', { ...dieEvent(losingRoll, index), delta });
            }
            const defensive = ['block', 'evade'].includes(die.dieType);
            if (!actors[side].staggered && !actors[side].skipRemainingActions) {
                if (defensive) {
                    let staggerDamage = 0;
                    if (die.dieType === 'block' && typeof actors[other].stagger === 'number') {
                        const staggerResult = applyStaggerDamage(actors[other], delta);
                        actors[other] = staggerResult.state;
                        staggerDamage = staggerResult.staggerLoss;
                    }
                    hook(side, die, die.dieType === 'block' ? 'onBlockSuccess' : 'onEvadeSuccess', { ...payload, staggerDamage });
                } else {
                    const multiplier = getEffectiveResistanceMultiplier(actors[other],
                        actors[other].hpResistances?.[die.dieType] ?? actors[other].resistances?.[die.dieType] ?? 1);
                    const percent = safeCombatAdd(rollResult.damagePct ?? 0, clashDamagePct, 'LoR total damage percent');
                    const factor = Math.max(0, safeCombatAdd(100, percent, 'LoR damage percent factor') / 100);
                    const damage = Math.max(0, Math.floor(safeCombatMultiply(
                        safeCombatMultiply(delta, multiplier, 'LoR resisted damage'), factor, 'LoR percentage damage')));
                    if (other === 'defender') damageToDefender = safeCombatAdd(damageToDefender, damage, 'LoR accumulated defender damage');
                    else damageToAttacker = safeCombatAdd(damageToAttacker, damage, 'LoR accumulated attacker damage');
                    actors[other] = applyDamage(actors[other], damage);
                    let staggerDamage = 0;
                    if (typeof actors[other].stagger === 'number') {
                        const staggerMultiplier = getEffectiveResistanceMultiplier(actors[other], actors[other].staggerResistances?.[die.dieType] ?? 1);
                        const loss = Math.max(0, Math.floor(safeCombatMultiply(delta, staggerMultiplier, 'LoR resisted stagger damage')));
                        const staggerResult = applyStaggerDamage(actors[other], loss);
                        actors[other] = staggerResult.state;
                        staggerDamage = staggerResult.staggerLoss;
                    }
                    hook(side, die, 'onHit', { ...payload, damage, staggerDamage, rolled: rollResult.rolled });
                }
            }
        }

        if (attackCounter && (attack.destroyed || (opposed && result !== 'Aw'))) counterDice.attacker.shift();
        if (defenseCounter && (defense.destroyed || (opposed && result !== 'Bw'))) counterDice.defender.shift();

        const tags = clashTags(result, delta, attacker.name, defender.name);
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
        clashes.push({ index: index + 1, attackRoll, defenseRoll, attackTotal, defenseTotal, result, delta });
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

    const result = {
        mode: 'LoR',
        round,
        attacker: nextAttacker,
        defender: nextDefender,
        attackerSkill: attackerSkill?.name ?? '未命名技能',
        defenderSkill: defenderSkill?.name ?? null,
        clashes,
        hookTrace,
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
    if (blocks === undefined) return parseLorDice(skill?.formula);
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
        isMax: roll.isMax, isMin: roll.isMin, damage: 0, staggerDamage: 0 };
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
        addShield: ['shield'], drawCards: ['cardsDrawn', 'handCount', 'deckCount'],
        discardCards: ['handCount', 'cardsDiscarded', 'discardCount'],
        consumeStatus: ['statuses'], scaleStatus: ['statuses'], triggerStatusNow: ['statuses'],
    };
    for (const entry of trace) {
        if ((entry.resolvedWho ?? entry.who) !== who) continue;
        for (const field of fieldsByOp[entry.op] || []) changed.add(field);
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
