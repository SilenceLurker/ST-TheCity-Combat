/**
 * Deterministic Power Budget, Suggested Cost, and City Threat Tier evaluator.
 *
 * Classifies LoR combat pages, LC skills, and effects into The City's 7 threat
 * tiers (传闻 -> 都市怪谈 -> 都市传说 -> 都市恶疾 -> 都市梦魇 -> 都市之星 -> 杂质),
 * while exempting `boss_gimmick` ("变幻莫测") cards from player cost penalties.
 */

import { ASSET_KINDS, BLOCK_LIMITS, CITY_TIERS, DEFAULT_SQUAD_CAPS, MAX_SQUAD_CAP, validateCodexAsset } from './block-schema.js';
import { evaluateSafeExpression } from './block-executor.js';

function estimateNumericExpr(expr, fallback = 2) {
    if (typeof expr === 'number' && Number.isFinite(expr)) return expr;
    const text = String(expr ?? '').trim();
    if (!text) return fallback;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return Number(text);
    // Conservative heuristic for symbolic expressions like `self.stacks`
    if (text.includes('self.stacks')) return 4;
    if (text.includes('self.resource')) return 3;
    if (text.includes('event.damage')) return 4;
    return fallback;
}

const POSITIVE_STATUS_KEYWORDS = Object.freeze([
    '强壮', '忍耐', '迅捷', '守护', '振奋', '充能', '呼吸', '呼吸法', '威力', '保护', '屏障',
    'strength', 'endurance', 'haste', 'protection', 'charge', 'poise',
]);

function isPositiveBuffStatus(statusId) {
    const normalized = String(statusId || '').trim().toLowerCase();
    if (!normalized) return false;
    return POSITIVE_STATUS_KEYWORDS.some(k => normalized.includes(k));
}

const HOOK_RELIABILITY_WEIGHTS = Object.freeze({
    onUse: 1.0,
    onCombatStart: 1.0,
    onBeforeAttack: 1.0,
    onRoll: 0.95,
    onHit: 0.72,
    onClashWin: 0.72,
    onHeadsHit: 0.72,
    onEvadeSuccess: 0.72,
    onBlockSuccess: 0.72,
    onOneSided: 0.72,
    onClashLose: 0.45,
    onTailsHit: 0.45,
    onClashDraw: 0.45,
    onDiscard: 0.5,
});

export const MAX_SELF_COST_DISCOUNT_RATIO = 0.35;

function applyDiscountCap(positiveTotal, discountTotal, breakdown) {
    const maxAllowedDiscount = -positiveTotal * MAX_SELF_COST_DISCOUNT_RATIO;
    if (discountTotal < maxAllowedDiscount) {
        breakdown.push(`自身代价折抵触及上限（最多抵扣 35%：${maxAllowedDiscount.toFixed(1)}）`);
        return positiveTotal + maxAllowedDiscount;
    }
    return positiveTotal + discountTotal;
}

function scoreBlockList(blocks, parentMultiplier = 1, caps = DEFAULT_SQUAD_CAPS.lor) {
    if (!Array.isArray(blocks) || blocks.length === 0) {
        return { points: 0, positive: 0, discount: 0, notes: [] };
    }
    let positive = 0;
    let discount = 0;
    const notes = [];
    const recordDelta = delta => {
        if (delta >= 0) positive += delta;
        else discount += delta;
    };

    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        let targetMultiplier = 1;
        if (block.who === 'all_allies') targetMultiplier = Math.max(1, caps.allies * 2 / 3);
        else if (block.who === 'all_enemies') targetMultiplier = Math.max(1, caps.enemies * 2 / 3);
        else if (block.who === 'random_allies' || block.who === 'random_enemies') {
            const cap = block.who === 'random_allies' ? caps.allies : caps.enemies;
            targetMultiplier = Math.min(cap, Math.max(1, Math.round(estimateNumericExpr(block.targetCount, 2))));
        }
        const multiplier = parentMultiplier * targetMultiplier;
        switch (block.op) {
            case 'dealHpDamage': {
                const amt = Math.max(0, estimateNumericExpr(block.amount, 3));
                const sign = block.who === 'self' ? -0.85 : 1.0;
                const delta = amt * 1.1 * sign * multiplier;
                recordDelta(delta);
                notes.push(`${block.who === 'self' ? '自伤代价折抵' : '体力伤害'} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'dealStaggerDamage': {
                const amt = Math.max(0, estimateNumericExpr(block.amount, 3));
                const sign = block.who === 'self' ? -0.75 : 1.0;
                const delta = amt * 0.9 * sign * multiplier;
                recordDelta(delta);
                notes.push(`${block.who === 'self' ? '自身混乱代价折抵' : '混乱伤害'} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'healHp':
            case 'healStagger':
            case 'addShield': {
                const amt = Math.max(0, estimateNumericExpr(block.amount, 4));
                const sign = ['target', 'all_enemies', 'random_enemies'].includes(block.who) ? -0.6 : 1.0;
                const delta = amt * 0.9 * sign * multiplier;
                recordDelta(delta);
                notes.push(`回复/护盾 (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'modifySp': {
                const amt = estimateNumericExpr(block.amount, 5);
                const helpful = (['self', 'all_allies', 'lowest_hp_ally', 'random_allies'].includes(block.who) && amt > 0)
                    || (['target', 'all_enemies', 'random_enemies'].includes(block.who) && amt < 0);
                const delta = Math.abs(amt) * 0.45 * (helpful ? 1 : -0.6) * multiplier;
                recordDelta(delta);
                notes.push(`理智变动 (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'modifyResource': {
                const amt = estimateNumericExpr(block.amount, -1);
                if (block.who === 'self' && amt < 0) {
                    const disc = amt * 3.5 * multiplier;
                    recordDelta(disc);
                    notes.push(`消耗自身光芒折抵 (${disc.toFixed(1)})`);
                } else {
                    const delta = Math.abs(amt) * 4.5 * multiplier;
                    recordDelta(delta);
                    notes.push(`回复/夺取光芒 (+${delta.toFixed(1)})`);
                }
                break;
            }
            case 'drawCards': {
                const amt = Math.max(0, estimateNumericExpr(block.amount, 1));
                const delta = amt * 5.0 * multiplier;
                recordDelta(delta);
                notes.push(`抽牌 ×${amt} (+${delta.toFixed(1)})`);
                break;
            }
            case 'applyStatus': {
                const stacks = Math.max(0, estimateNumericExpr(block.stacks, 2));
                const count = Math.max(0, estimateNumericExpr(block.count, 0));
                const isBuff = isPositiveBuffStatus(block.statusId);
                const onAlly = ['self', 'all_allies', 'lowest_hp_ally', 'random_allies'].includes(block.who);
                const sign = onAlly
                    ? (isBuff ? 1.0 : -0.75)
                    : (isBuff ? -0.6 : 1.0);
                const timingWeight = block.timing === 'next_scene' ? 0.9 : 1.1;
                const delta = (stacks * 1.4 + count * 1.8) * sign * timingWeight * multiplier;
                recordDelta(delta);
                notes.push(`施加「${block.statusId || '状态'}」(${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'modifyPower':
            case 'modifyNextDiePower':
            case 'modifyAllDicePower':
            case 'modifyRemainingDicePower':
            case 'modifyBasePower':
            case 'modifyCoinPower':
            case 'modifyClashPower': {
                const amt = estimateNumericExpr(block.amount, 1);
                const pageFactor = ['modifyAllDicePower', 'modifyRemainingDicePower'].includes(block.op) ? 2 : 1;
                const delta = amt * 4.0 * multiplier * pageFactor;
                recordDelta(delta);
                notes.push(`威力修正 ${amt >= 0 ? '+' : ''}${amt} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)})`);
                break;
            }
            case 'rerollCurrentDie': {
                const times = Math.max(0, estimateNumericExpr(block.times, 1));
                const delta = times * 7.5 * multiplier;
                recordDelta(delta);
                notes.push(`追加重投 ×${times} (+${delta.toFixed(1)})`);
                break;
            }
            case 'destroyTargetNextDie': {
                const delta = 8.0 * Math.max(0, estimateNumericExpr(block.count, 1)) * multiplier;
                recordDelta(delta);
                notes.push(`摧毁目标下颗骰子 (+${delta.toFixed(1)})`);
                break;
            }
            case 'consumeStatus': {
                const amount = Math.max(0, estimateNumericExpr(block.amount, 1));
                const delta = amount * (block.who === 'self' ? -0.8 : 1.2) * multiplier;
                recordDelta(delta);
                notes.push(`消耗状态折算 (${delta.toFixed(1)})`);
                break;
            }
            case 'scaleStatus': {
                const ratio = Number(block.div ?? 1) === 0 ? 16 : Math.abs(Number(block.mul ?? 2) / Number(block.div ?? 1));
                const delta = Math.max(0.5, Math.abs(ratio - 1)) * 6 * multiplier;
                recordDelta(delta);
                notes.push(`状态缩放 (+${delta.toFixed(1)})`);
                break;
            }
            case 'triggerStatusNow':
            case 'reuseCoin': {
                const times = Math.min(BLOCK_LIMITS.maxLoopIterations, Math.max(0, estimateNumericExpr(block.times, 1)));
                const delta = times * (block.op === 'reuseCoin' ? 8 : 6) * multiplier;
                recordDelta(delta);
                notes.push(`额外结算/再投 ×${times} (+${delta.toFixed(1)})`);
                break;
            }
            case 'discardCards': {
                const amount = Math.max(0, estimateNumericExpr(block.amount, 1));
                const delta = amount * (block.who === 'self' ? -2 : 3) * multiplier;
                recordDelta(delta);
                notes.push(`弃牌折算 (${delta.toFixed(1)})`);
                break;
            }
            case 'modifyDieBounds': {
                const delta = (Math.max(0, estimateNumericExpr(block.minDelta, 0))
                    + Math.max(0, estimateNumericExpr(block.maxDelta, 2))) * 2.5 * multiplier;
                recordDelta(delta);
                notes.push(`骰子上下限修正 (+${delta.toFixed(1)})`);
                break;
            }
            case 'setCounterPersistence': {
                const delta = 14 * multiplier;
                recordDelta(delta);
                notes.push(`古老规则反击续航 (+${delta.toFixed(1)})`);
                break;
            }
            case 'appendPageDie':
            case 'addCounterDie': {
                const min = Math.max(0, estimateNumericExpr(block.min, 4));
                const max = Math.max(min, estimateNumericExpr(block.max, 8));
                const typeWeight = block.op === 'addCounterDie' || block.category === 'counter' ? 1.35 : block.dieType === 'evade' ? 1.25 : 1;
                const delta = ((min + max) / 2 * 1.45 + (max > 10 ? Math.pow(max - 10, 1.45) * 0.85 : 0)) * typeWeight * multiplier;
                recordDelta(delta);
                notes.push(`待机反击骰子 (+${delta.toFixed(1)})`);
                break;
            }
            case 'modifyDamagePct': {
                const delta = estimateNumericExpr(block.percent, 20) * 0.2 * multiplier;
                recordDelta(delta);
                notes.push(`伤害百分比修正 (${delta.toFixed(1)})`);
                break;
            }
            case 'if': {
                const thenRes = scoreBlockList(block.body, multiplier * 0.75, caps);
                const elseRes = scoreBlockList(block.elseBody, multiplier * 0.35, caps);
                positive += thenRes.positive + elseRes.positive;
                discount += thenRes.discount + elseRes.discount;
                notes.push(...thenRes.notes, ...elseRes.notes);
                break;
            }
            case 'repeat': {
                const times = Math.min(
                    Math.max(1, Math.trunc(estimateNumericExpr(block.times, 2))),
                    BLOCK_LIMITS.maxLoopIterations,
                );
                const bodyRes = scoreBlockList(block.body, multiplier * times, caps);
                positive += bodyRes.positive;
                discount += bodyRes.discount;
                notes.push(`定次循环 ×${times}`, ...bodyRes.notes);
                break;
            }
            case 'while': {
                const cap = Math.min(
                    Math.max(1, Math.trunc(Number(block.maxIterations ?? 4))),
                    BLOCK_LIMITS.maxLoopIterations,
                );
                const effLoops = Math.max(1, Math.round(cap * 0.6));
                const bodyRes = scoreBlockList(block.body, multiplier * effLoops, caps);
                positive += bodyRes.positive;
                discount += bodyRes.discount;
                notes.push(`条件循环(估 ${effLoops}/${cap} 次)`, ...bodyRes.notes);
                break;
            }
            default:
                break;
        }
    }

    return { points: positive + discount, positive, discount, notes };
}

export const OUTSKIRTS_EXILE_THRESHOLDS = Object.freeze({
    player: 500,
    boss_gimmick: 3000,
});

export const OUTSKIRTS_EXILE_MESSAGE = '该书页因数值突破都市禁忌，已被调律者送到郊区里了~';

function checkOutskirtsExile(score, isBossGimmick) {
    const threshold = isBossGimmick
        ? OUTSKIRTS_EXILE_THRESHOLDS.boss_gimmick
        : OUTSKIRTS_EXILE_THRESHOLDS.player;
    return score >= threshold;
}

export function resolveCityTier(score) {
    let matched = CITY_TIERS[0];
    for (const tier of CITY_TIERS) {
        if (score >= tier.minScore) {
            matched = tier;
        }
    }
    return matched;
}

/**
 * Evaluate a LoR page's effective light cost after applying its optional
 * `costModifierExpr` against a combat/sandbox state snapshot.
 */
export function evaluateEffectiveCost(asset, env = {}) {
    const baseCost = Math.max(0, Math.trunc(Number(asset?.cost ?? 0)));
    if (asset?.cardRole === 'boss_gimmick') {
        return { baseCost: 0, delta: 0, effectiveCost: 0, expr: '', error: '' };
    }
    const expr = String(asset?.costModifierExpr || '').trim();
    if (!expr) {
        return { baseCost, delta: 0, effectiveCost: baseCost, expr: '', error: '' };
    }
    try {
        const delta = Math.trunc(evaluateSafeExpression(expr, env));
        return {
            baseCost,
            delta,
            effectiveCost: Math.max(0, baseCost + delta),
            expr,
            error: '',
        };
    } catch (error) {
        return {
            baseCost,
            delta: 0,
            effectiveCost: baseCost,
            expr,
            error: error?.message || String(error),
        };
    }
}

function suggestedLorCostFromScore(score) {
    if (score < 16) return 0;
    if (score < 28) return 1;
    if (score < 42) return 2;
    if (score < 58) return 3;
    if (score < 76) return 4;
    if (score < 96) return 5;
    return Math.min(9, Math.ceil((score - 20) / 14));
}

export function evaluateAssetPowerBudget(asset) {
    if (!asset || typeof asset !== 'object') {
        return {
            score: 0,
            tier: CITY_TIERS[0],
            suggestedCost: 0,
            isBossGimmick: false,
            costWarning: '',
            breakdown: [],
            usesSquadAllTarget: false,
            squadScopeNotice: '',
        };
    }

    const isBossGimmick = asset.cardRole === 'boss_gimmick';
    const defaults = DEFAULT_SQUAD_CAPS[asset.system === 'lc' ? 'lc' : 'lor'];
    const clampCap = (value, fallback) => {
        const number = Number(value ?? fallback);
        return Number.isFinite(number) ? Math.min(MAX_SQUAD_CAP, Math.max(1, Math.trunc(number))) : fallback;
    };
    const caps = { allies: clampCap(asset.allySquadCap, defaults.allies), enemies: clampCap(asset.enemySquadCap, defaults.enemies) };
    const seen = new WeakSet();
    function usesAllTarget(value) {
        if (!value || typeof value !== 'object' || seen.has(value)) return false;
        seen.add(value);
        return ['all_allies', 'all_enemies'].includes(value.who) || Object.values(value).some(usesAllTarget);
    }
    const usesSquadAllTarget = usesAllTarget(asset);
    const scope = { usesSquadAllTarget, squadScopeNotice: usesSquadAllTarget
        ? `限定局域个人战/小队战（上限 ${caps.allies}v${caps.enemies}，按 2/3 人数期望计费）` : '' };
    let score = 0;
    const breakdown = [];

    if ([ASSET_KINDS.KEY_PAGE_LOR, ASSET_KINDS.IDENTITY_LC].includes(asset.kind)) {
        const equipment = validateCodexAsset(asset);
        const lor = equipment.kind === ASSET_KINDS.KEY_PAGE_LOR;
        const speed = lor ? equipment.speedDice.reduce((sum, die) => sum + 5 + (die.min + die.max) * 0.75, 0)
            : (equipment.speedMin + equipment.speedMax) * 0.75;
        const resistanceScore = map => Object.values(map).reduce((sum, value) => sum + Math.max(0, 1 / value - 1) * 8, 0);
        score = equipment.maxHp * 0.12 + speed + resistanceScore(equipment.hpResistances);
        if (lor) score += equipment.maxStagger * 0.12 + equipment.maxLight * 2 + resistanceScore(equipment.staggerResistances);
        else score += Math.max(0, equipment.defenseLevelOffset) * 1.5 + equipment.staggerThresholds.length * 2;
        breakdown.push(`装备体力/混乱/速度/抗性主体: +${score.toFixed(1)}`);
        const passives = lor ? equipment.passives : [...equipment.combatPassives, ...equipment.supportPassives];
        for (const passive of passives) {
            const effectScore = passive.effect ? evaluateAssetPowerBudget(passive.effect).score : 0;
            score += 4 + effectScore;
            breakdown.push(`被动「${passive.name}」: +${(4 + effectScore).toFixed(1)}`);
        }
        const finalScore = Math.max(0, Math.round(score * 10) / 10);
        const exiledToOutskirts = checkOutskirtsExile(finalScore, isBossGimmick);
        return { ...scope, score: finalScore, tier: resolveCityTier(finalScore), suggestedCost: 0, isBossGimmick,
            exiledToOutskirts, exileMessage: exiledToOutskirts ? OUTSKIRTS_EXILE_MESSAGE : '',
            costWarning: exiledToOutskirts ? OUTSKIRTS_EXILE_MESSAGE : isBossGimmick ? '变幻莫测（机制 Boss 装备专属）' : '', breakdown };
    }

    if (asset.kind === ASSET_KINDS.SKILL_LOR) {
        const dice = Array.isArray(asset.dice) ? asset.dice : [];
        let diceTotal = 0;

        for (let i = 0; i < dice.length; i++) {
            const die = dice[i];
            const min = Math.max(0, Number(die?.min ?? 1));
            const max = Math.max(min, Number(die?.max ?? min));
            const avg = (min + max) / 2;

            // Superlinear penalty above 10 max roll to flag 999-999 explosions immediately
            const ceilingPenalty = max > 10 ? Math.pow(max - 10, 1.45) * 0.85 : 0;
            let typeWeight = 1.0;
            if (die?.category === 'counter') typeWeight = 1.35;
            else if (die?.dieType === 'evade') typeWeight = 1.25;

            const dieScore = (avg * 1.45 + ceilingPenalty) * typeWeight * (die?.immuneToPower === true ? 1.1 : 1);
            diceTotal += dieScore;
            breakdown.push(`骰子 #${i + 1} (${min}-${max}): +${dieScore.toFixed(1)}`);
        }

        const countFactor = dice.length > 2 ? 1 + (dice.length - 2) * 0.12 : 1.0;
        const rangeWeight = asset.range === 'mass_summation' || asset.range === 'mass_individual'
            ? 1.6
            : asset.range === 'ranged'
                ? 1.15
                : 1.0;
        // Re-collect die hook positive/discount with hook reliability weights
        let positiveTotal = diceTotal * countFactor * rangeWeight;
        let discountTotal = 0;
        breakdown.length = 0;
        for (let i = 0; i < dice.length; i++) {
            const die = dice[i];
            const min = Math.max(0, Number(die?.min ?? 1));
            const max = Math.max(min, Number(die?.max ?? min));
            const avg = (min + max) / 2;
            const ceilingPenalty = max > 10 ? Math.pow(max - 10, 1.45) * 0.85 : 0;
            let typeWeight = 1.0;
            if (die?.category === 'counter') typeWeight = 1.35;
            else if (die?.dieType === 'evade') typeWeight = 1.25;
            const dieScore = (avg * 1.45 + ceilingPenalty) * typeWeight * (die?.immuneToPower === true ? 1.1 : 1);
            breakdown.push(`骰子 #${i + 1} (${min}-${max}): +${dieScore.toFixed(1)}`);

            const hooks = die?.hooks || {};
            for (const [hookKey, hookList] of Object.entries(hooks)) {
                const weight = HOOK_RELIABILITY_WEIGHTS[hookKey] ?? 0.72;
                const hRes = scoreBlockList(hookList, weight, caps);
                positiveTotal += hRes.positive;
                discountTotal += hRes.discount;
                breakdown.push(...hRes.notes);
            }
        }

        for (const key of ['onUse', 'onCombatStart', 'onDiscard', 'onOneSided']) {
            const weight = HOOK_RELIABILITY_WEIGHTS[key] ?? 1.0;
            const hookScore = scoreBlockList(asset[key], weight, caps);
            positiveTotal += hookScore.positive;
            discountTotal += hookScore.discount;
            breakdown.push(...hookScore.notes);
        }

        score = applyDiscountCap(positiveTotal, discountTotal, breakdown);
        if (asset.keywords?.includes('exhaust')) { score *= 0.85; breakdown.push('佚亡折抵 ×0.85'); }

        const finalScore = Math.max(0, Math.round(score * 10) / 10);
        const tier = resolveCityTier(finalScore);
        const suggestedCost = isBossGimmick ? 0 : suggestedLorCostFromScore(finalScore);
        const actualCost = Math.max(0, Math.trunc(Number(asset.cost ?? 0)));
        const exiledToOutskirts = checkOutskirtsExile(finalScore, isBossGimmick);

        let costWarning = '';
        if (exiledToOutskirts) {
            costWarning = OUTSKIRTS_EXILE_MESSAGE;
        } else if (isBossGimmick) {
            costWarning = '变幻莫测（机制 Boss 专属 · 0 费免校验）';
        } else if (actualCost < suggestedCost) {
            costWarning = `当前费用 (${actualCost}) 低于推荐费用 (${suggestedCost})，常规玩家池建议提费或调整数值`;
        }

        return {
            ...scope,
            score: finalScore,
            tier,
            suggestedCost,
            isBossGimmick,
            exiledToOutskirts,
            exileMessage: exiledToOutskirts ? OUTSKIRTS_EXILE_MESSAGE : '',
            costWarning,
            breakdown,
        };
    }

    if (asset.kind === ASSET_KINDS.SKILL_LC) {
        const base = Number(asset.basePower ?? 4);
        const coinPow = Number(asset.coinPower ?? 3);
        const coins = Array.isArray(asset.coins) ? asset.coins : [];
        const offOffset = Number(asset.offenseLevelOffset ?? 0);
        const weight = Math.max(1, Number(asset.attackWeight ?? 1));

        let coinTotal = 0;
        let positiveTotal = 0;
        let discountTotal = 0;
        for (const coin of coins) {
            const unbreakableFactor = coin?.coinKind === 'unbreakable' ? 1.35 : 1.0;
            const effCoinPower = Math.abs(coinPow) * 0.72 * unbreakableFactor;
            const ceilingPenalty = Math.abs(coinPow) > 8 ? Math.pow(Math.abs(coinPow) - 8, 1.4) : 0;
            coinTotal += (effCoinPower * 1.6 + ceilingPenalty);

            for (const key of ['onHit', 'onHeadsHit', 'onTailsHit']) {
                const weight = HOOK_RELIABILITY_WEIGHTS[key] ?? 0.72;
                const hRes = scoreBlockList(coin?.[key], weight, caps);
                positiveTotal += hRes.positive;
                discountTotal += hRes.discount;
                breakdown.push(...hRes.notes);
            }
        }

        const baseCeilingPenalty = base > 12 ? Math.pow(base - 12, 1.45) : 0;
        const baseScore = (base * 1.4 + baseCeilingPenalty + coinTotal + offOffset * 1.2) * (1 + (weight - 1) * 0.45);
        positiveTotal += baseScore;
        breakdown.unshift(`LC 基础/硬币/群攻主体: +${baseScore.toFixed(1)}`);

        for (const key of ['onUse', 'onClashWin', 'onClashLose', 'onBeforeAttack']) {
            const weight = HOOK_RELIABILITY_WEIGHTS[key] ?? 0.8;
            const hRes = scoreBlockList(asset[key], weight, caps);
            positiveTotal += hRes.positive;
            discountTotal += hRes.discount;
            breakdown.push(...hRes.notes);
        }

        score = applyDiscountCap(positiveTotal, discountTotal, breakdown);

        if (asset.keywords?.includes('exhaust')) { score *= 0.85; breakdown.push('一次性消耗折抵 ×0.85'); }

        const finalScore = Math.max(0, Math.round(score * 10) / 10);
        const tier = resolveCityTier(finalScore);
        const suggestedSlot = finalScore < 26 ? '1 技能' : finalScore < 48 ? '2 技能' : finalScore < 76 ? '3 技能' : 'E.G.O / Boss 级';
        const exiledToOutskirts = checkOutskirtsExile(finalScore, isBossGimmick);

        return {
            ...scope,
            score: finalScore,
            tier,
            suggestedCost: isBossGimmick ? 0 : suggestedLorCostFromScore(finalScore),
            suggestedSlot,
            isBossGimmick,
            exiledToOutskirts,
            exileMessage: exiledToOutskirts ? OUTSKIRTS_EXILE_MESSAGE : '',
            costWarning: exiledToOutskirts
                ? OUTSKIRTS_EXILE_MESSAGE
                : isBossGimmick
                    ? '变幻莫测（机制 Boss 专属）'
                    : `建议定位：${suggestedSlot}`,
            breakdown,
        };
    }

    // ASSET_KINDS.EFFECT
    const execRes = scoreBlockList(asset.execute, 1, caps);
    score += execRes.points;
    breakdown.push(...execRes.notes);
    for (const hookList of Object.values(asset.setup || {})) {
        const sRes = scoreBlockList(hookList, 1, caps);
        score += sRes.points;
        breakdown.push(...sRes.notes);
    }
    const finalScore = Math.max(0, Math.round(score * 10) / 10);
    return {
        ...scope,
        score: finalScore,
        tier: resolveCityTier(finalScore),
        suggestedCost: 0,
        isBossGimmick: false,
        exiledToOutskirts: checkOutskirtsExile(finalScore, false),
        exileMessage: checkOutskirtsExile(finalScore, false) ? OUTSKIRTS_EXILE_MESSAGE : '',
        costWarning: checkOutskirtsExile(finalScore, false) ? OUTSKIRTS_EXILE_MESSAGE : '',
        breakdown,
    };
}
