import { CombatReport } from '../report.js';
import {
    DEFAULT_COMBAT_RULE_PROFILE,
    calculateHitDamage,
    calculateLevelDamageMultiplier,
    calculateLevelPowerBonus,
    calculateSpSettlement,
    snapshotCombatRuleProfile,
} from '../rules-profile.js';
import { COMBAT_SEED_LIMITS, CombatSeedLimitError } from '../seed-parser.js';
import {
    assertCombatNumericTree,
    assertCombatSafeNumber,
    safeCombatAdd,
    safeCombatMultiply,
    safeCombatSubtract,
} from '../numeric-safety.js';
import { createSeededRandomTransaction } from '../random.js';
import { getLcBlockAsset, parseStructuredLcSkill, hasLcBlockHooks, createLcBlockRuntime } from '../lc-block-runtime.js';
import { BLOCK_LIMITS } from '../../codex/block-schema.js';

/**
 * LC (Limbus Company) coin resolution — deterministic, replayable.
 * Rules authority: docs/fight/rule.md (体系二) + 战斗数据层架构.md §5.
 *
 * Skill algorithm is exclusive (no mixing):
 *   - normal/unbreakable coins → S 阶段逐击累加 (cumulative hits)
 *   - multiply coins            → S 阶段逐次累乘 (cumulative multiplier)
 *   - subtract coins            → S 阶段逐击累加 with negative contribution
 */

// ── 技能解析 ──────────────────────────────────────────────────────

const COIN_TOKEN = /\{([^}]+)\}/g;

/**
 * Parse an LC skill formula into a normalized coin set.
 * Accepted formula shapes (examples):
 *   "{+4}{+4}{+4}"          → 3 normal coins, power +4
 *   "{×2}{×2}"              → 2 multiply coins (×2 each)
 *   "{×3}"                  → 1 multiply coin (×3)
 *   "{-12}{-12}{-12}"       → 3 subtract coins, divisor 12
 *   "{+2★}"                 → 1 unbreakable coin, power +2
 * Mixed shapes inside one skill are rejected (algorithm must be unique).
 */
export function parseLcSkill(skill) {
    const source = String(skill?.formula ?? '');
    assertLcFormulaLength(source);
    const formula = source.trim();
    if (!formula) throw new Error(`LC skill "${skill?.name ?? '?'}" has no formula.`);
    const rawCoins = [];
    for (const match of formula.matchAll(COIN_TOKEN)) {
        if (rawCoins.length >= COMBAT_SEED_LIMITS.lcCoinsPerSkill) {
            throw new CombatSeedLimitError(
                'COMBAT_SEED_TOO_MANY_LC_COINS',
                `LC coin count per skill exceeds hard limit ${COMBAT_SEED_LIMITS.lcCoinsPerSkill} (received at least ${rawCoins.length + 1}).`,
                {
                    limit: COMBAT_SEED_LIMITS.lcCoinsPerSkill,
                    actual: rawCoins.length + 1,
                    field: 'skill.formula',
                },
            );
        }
        rawCoins.push(parseCoinToken(match[1].trim()));
    }
    if (!rawCoins.length) throw new Error(`LC skill "${skill?.name ?? '?'}" has no coins: ${formula}`);

    const algorithm = detectAlgorithm(rawCoins, skill?.name ?? '?');
    return {
        name: skill?.name ?? '未命名技能',
        basePower: numeric(
            skill?.basePower ?? skill?.base ?? skill?.基础威力,
            0,
            'LC base power',
        ),
        coins: rawCoins,
        algorithm, // 'cumulative' | 'multiply'
        cost: skill?.cost ?? '-',
        speed: numeric(skill?.speed ?? skill?.速度, 0, 'LC skill speed'),
        effects: skill?.effects ?? '-',
    };
}

function assertLcFormulaLength(formula) {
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

function parseCoinToken(token) {
    const unbreakable = token.endsWith('★');
    const core = unbreakable ? token.slice(0, -1).trim() : token;

    // multiply: ×N
    const mul = core.match(/^[×x]\s*(\d+(?:\.\d+)?)$/i);
    if (mul) {
        return {
            type: 'multiply',
            multiplier: parseCoinMagnitude(mul[1], 'multiplier'),
            unbreakable,
        };
    }
    // subtract: -N
    const sub = core.match(/^[-−]\s*(\d+(?:\.\d+)?)$/);
    if (sub) {
        return {
            type: 'subtract',
            divisor: parseCoinMagnitude(sub[1], 'divisor'),
            unbreakable,
        };
    }
    // normal: +N
    const norm = core.match(/^[+]?\s*(\d+(?:\.\d+)?)$/);
    if (norm) {
        return {
            type: 'normal',
            power: parseCoinMagnitude(norm[1], 'power'),
            unbreakable,
        };
    }
    throw new Error(`Unparseable LC coin token: "${token}"`);
}

function parseCoinMagnitude(rawValue, field) {
    const value = Number(rawValue);
    if (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
        return value;
    }
    const error = new RangeError(
        `LC coin ${field} must be finite and within +/-${Number.MAX_SAFE_INTEGER}.`,
    );
    error.code = 'COMBAT_LC_COIN_VALUE_OUT_OF_RANGE';
    error.field = field;
    error.value = rawValue;
    throw error;
}

function detectAlgorithm(coins, skillName) {
    const hasMultiply = coins.some(c => c.type === 'multiply');
    const hasOther = coins.some(c => c.type !== 'multiply');
    if (hasMultiply && hasOther) {
        throw new Error(`LC skill "${skillName}" mixes multiply coins with others — algorithm must be unique.`);
    }
    return hasMultiply ? 'multiply' : 'cumulative';
}

// ── SP / 正面率 ───────────────────────────────────────────────────

/**
 * LC sanity (SP) ∈ [-45, +45]. Heads probability = 50% + SP%.
 * Used by SeededRandom.chance() for deterministic coin flips.
 */
export function headsProbability(sanity) {
    const sp = clamp(numeric(sanity, 0), -45, 45);
    return clamp(0.5 + sp / 100, 0.05, 0.95);
}

// ── 等级优势（与 lor.js 同公式） ─────────────────────────────────

export function calculateLevelAdvantage(ownLevel, opposingLevel, rulesProfile = DEFAULT_COMBAT_RULE_PROFILE) {
    return calculateLevelPowerBonus(ownLevel, opposingLevel, rulesProfile);
}

// ── R 阶段：拼点（一次投掷比总威力 → 破坏 → reflip） ─────────────

const MAX_CONSECUTIVE_TIED_REFLIPS = 1000;

/**
 * Resolve the clash (R) phase: both sides reflip all active coins every attempt,
 * compare total clash power, and reflip again on equal totals. A resolved loser
 * loses one coin; repeat until one side is exhausted, then enter settlement.
 *
 * Returns the surviving coin states for each side (coins still in play after R).
 */
function resolveClashPhase({ round, sequence, attacker, attackerSkill, defender, defenderSkill, rng, report, rulesProfile }) {
    const attackAdvantage = calculateLevelAdvantage(attacker.attackLevel, defender.defenseLevel, rulesProfile);
    const defenseAdvantage = calculateLevelAdvantage(defender.defenseLevel, attacker.attackLevel, rulesProfile);
    const attackerCoins = attackerSkill.coins.map((coin, i) => ({ ...coin, index: i, alive: true, clashActive: true, lastFace: null }));
    const defenderCoins = (defenderSkill?.coins ?? []).map((coin, i) => ({ ...coin, index: i, alive: true, clashActive: true, lastFace: null }));

    let clashRound = 0;
    let flipAttempt = 0;
    let consecutiveTies = 0;
    while (attackerCoins.some(c => c.clashActive) && defenderCoins.some(c => c.clashActive)) {
        flipAttempt++;
        flipCoins(attackerCoins, attacker.sanity, rng, round, `A${flipAttempt}`, attacker.name);
        flipCoins(defenderCoins, defender.sanity, rng, round, `D${flipAttempt}`, defender.name);

        const attackTotal = safeCombatAdd(clashPower(attackerSkill, attackerCoins, attackAdvantage),
            attackerSkill.blockClashPower ?? 0, 'LC attack clash-only power');
        const defenseTotal = defenderCoins.length
            ? safeCombatAdd(clashPower(defenderSkill, defenderCoins, defenseAdvantage),
                defenderSkill.blockClashPower ?? 0, 'LC defense clash-only power')
            : 0;

        const result = attackTotal > defenseTotal ? 'Aw'
            : attackTotal < defenseTotal ? 'Bw'
            : 'Draw';

        const tags = clashTags(result, Math.abs(attackTotal - defenseTotal), attacker.name, defender.name);

        report.addClash({
            sequence: sequence.value++,
            attacker: attacker.name,
            attackerValues: coinContributionList(attackerSkill, attackerCoins),
            defender: defender.name,
            defenderValues: coinContributionList(defenderSkill, defenderCoins),
            result,
            tags,
            note: `${attackTotal} vs ${defenseTotal}`,
        });

        if (result === 'Draw') {
            consecutiveTies++;
            if (consecutiveTies >= MAX_CONSECUTIVE_TIED_REFLIPS) {
                throw new Error(
                    `LC clash remained tied for ${MAX_CONSECUTIVE_TIED_REFLIPS} consecutive reflips.`,
                );
            }
            continue;
        }

        consecutiveTies = 0;
        clashRound++;

        // The next losing coin leaves R. Unbreakable coins remain available for S at 1.
        const loserCoins = result === 'Aw' ? defenderCoins : attackerCoins;
        const resolved = resolveLostCoin(loserCoins);
        if (!resolved) {
            // Defensive guard: the loop should always have an active losing coin.
            break;
        }
    }

    return {
        attackerCoins,
        defenderCoins,
        attackAdvantage,
        defenseAdvantage,
        clashRounds: clashRound,
        totalSubrounds: flipAttempt,
    };
}

// ── SP 变动规则（R 阶段拼点胜负驱动） ──────────────────────────────

/**
 * Skill polarity: subtract-only skills are 'inverse' (SP delta flipped),
 * everything else (normal/multiply/unbreakable) is 'normal'.
 * Inverse lets a subtract build 'win → go madder (SP↓ → subtract hits harder)',
 * mirroring the normal build's 'win → sharper (SP↑ → heads rate↑)'.
 */
function skillPolarity(skill) {
    const coins = skill?.coins ?? [];
    if (!coins.length) return 'normal';
    return coins.every(c => c.type === 'subtract') ? 'inverse' : 'normal';
}

/**
 * Resolve the configured absolute SP step from the total number of R subrounds.
 * Overflow uses the last configured step; polarity only changes direction.
 */
function clashSpDelta({ won, polarity, totalSubrounds, rulesProfile }) {
    const settlement = calculateSpSettlement(totalSubrounds, rulesProfile);
    const magnitude = won ? settlement.winner : settlement.loser;
    if (!settlement.producesSp) return 0;
    let delta = won ? magnitude : -magnitude;
    if (polarity === 'inverse') delta = -delta;
    return delta;
}

function applySanityDelta(combatant, requestedDelta) {
    const before = clamp(numeric(combatant.sanity, 0), -45, 45);
    const after = clamp(before + numeric(requestedDelta, 0), -45, 45);
    return {
        combatant: {
            ...combatant,
            sanity: after,
            resource: { type: 'SP', value: after, raw: 'SP:' + after },
        },
        actualDelta: after - before,
    };
}

function describeSpChange(actor, delta) {
    const value = numeric(delta, 0);
    return {
        actor,
        change: 'SP' + (value >= 0 ? '+' : '') + value,
        tags: value > 0 ? ['士气高涨'] : value < 0 ? ['士气下挫'] : [],
    };
}


function flipCoins(coins, sanity, rng, round, sideLabel, actorName) {
    const prob = headsProbability(sanity);
    for (const coin of coins) {
        if (!coin.clashActive) continue;
        const label = `LC:R${round}:${sideLabel}:coin${coin.index + 1}@${actorName}`;
        coin.lastFace = rng.chance(prob, label) ? 'heads' : 'tails';
    }
}

/** Per-coin clash contribution (multiply → ×N on heads; others → power/-divisor). */
function coinClashContribution(skill, coin) {
    if (!coin.clashActive) return null;
    if (coin.lastFace === 'tails') return skill.algorithm === 'multiply' ? 1 : 0;
    // heads
    if (coin.type === 'multiply') return coin.multiplier;
    if (coin.type === 'subtract') return -coin.divisor;
    return coin.power; // normal / unbreakable
}

/** Total clash power for a side (not damage — only decides win/loss & shatter). */
function clashPower(skill, coins, advantage) {
    if (skill.algorithm === 'multiply') {
        // 基础点数 × Π(倍率) + 等级优势
        let product = skill.basePower;
        for (const coin of coins) {
            if (!coin.clashActive) continue;
            const v = coinClashContribution(skill, coin);
            product = safeCombatMultiply(product, v ?? 1, 'LC clash product');
        }
        return safeCombatAdd(product, advantage, 'LC multiply clash power');
    }
    // cumulative: 基础 + Σ(贡献) + 一次等级优势
    let sum = skill.basePower;
    for (const coin of coins) {
        if (!coin.clashActive) continue;
        sum = safeCombatAdd(
            sum,
            coinClashContribution(skill, coin) ?? 0,
            'LC cumulative clash power',
        );
    }
    return safeCombatAdd(sum, advantage, 'LC cumulative clash advantage');
}

/** Formatted contribution list for report [a+b+c]; null → '—', 0 stays. */
function coinContributionList(skill, coins) {
    return coins.map(coin => coinClashContribution(skill, coin));
}

/**
 * Resolve the next coin lost in R. A breakable coin leaves both R and S;
 * an unbreakable coin leaves R but remains alive for S with contribution 1.
 */
function resolveLostCoin(coins) {
    const lost = coins.find(c => c.clashActive);
    if (!lost) return false;

    lost.clashActive = false;
    lost.lastFace = null;
    if (lost.unbreakable) {
        lost.clampedTo1 = true;
    } else {
        lost.alive = false;
    }
    return true;
}

// ── S 阶段：攻击结算（SP 先结算 → 逐枚重投锁定 → 按算法结算） ────

/**
 * Resolve the settlement (S) phase for the winning side's surviving coins
 * striking the losing side. Strict order:
 *   1. settle SP changes from clash outcome
 *   2. re-flip surviving coins with the post-SP heads probability
 *   3. each coin locks after flipping → one hit/attack
 *   4. compute damage by algorithm (cumulative hits / cumulative multiplier)
 *   5. cumulative skills add level power to their S-stage base before the first coin
 */
function resolveSettlementPhase({
    round,
    sequence,
    striker,
    strikerSkill,
    strikerCoins,
    target,
    clashAdvantage,
    settlementOwnLevel,
    settlementOpposingLevel,
    rng,
    report,
    rulesProfile,
    blockRuntime = null,
    side,
}) {
    if (blockRuntime) return resolveBlockSettlement({ round, sequence, strikerSkill, strikerCoins,
        clashAdvantage, settlementOwnLevel, settlementOpposingLevel, rng, report, rulesProfile, blockRuntime, side });
    // SP has already been settled for both sides; S re-flips with that value.
    const surviving = strikerCoins.filter(c => c.alive);
    const prob = headsProbability(striker.sanity);
    for (const coin of surviving) {
        const label = `LC:S${round}:coin${coin.index + 1}@${striker.name}`;
        coin.lastFace = rng.chance(prob, label) ? 'heads' : 'tails';
        coin.locked = true;
    }

    // ④ damage by algorithm
    let totalDamage;
    if (strikerSkill.algorithm === 'multiply') {
        totalDamage = settleMultiply(strikerSkill, surviving, round, sequence, striker.name, report);
    } else {
        totalDamage = settleCumulative({
            skill: strikerSkill,
            surviving,
            advantage: clashAdvantage,
            ownLevel: settlementOwnLevel,
            opposingLevel: settlementOpposingLevel,
            round,
            sequence,
            actorName: striker.name,
            report,
            rulesProfile,
        });
    }

    // Multiply balancing is intentionally deferred; its legacy settlement stays isolated.
    if (strikerSkill.algorithm === 'multiply') {
        totalDamage = safeCombatAdd(
            totalDamage,
            clashAdvantage,
            'LC multiply settlement advantage',
        );
    }

    return {
        damage: assertCombatSafeNumber(
            Math.max(0, totalDamage),
            'LC settlement damage',
        ),
    };
}

/** Structured hooks use the same cumulative damage rules, with bounded coin reuse. */
function resolveBlockSettlement({ round, sequence, strikerSkill, strikerCoins, clashAdvantage,
    settlementOwnLevel, settlementOpposingLevel, rng, report, rulesProfile, blockRuntime, side }) {
    if (strikerSkill.algorithm !== 'cumulative') throw new Error('LC block hooks require cumulative coin settlement.');
    const other = side === 'attacker' ? 'defender' : 'attacker';
    const surviving = strikerCoins.filter(coin => coin.alive);
    let runningSum = 0;
    let total = 0;
    for (const coin of surviving) {
        const priorSum = runningSum;
        let attempt = 0;
        do {
            if (blockRuntime.actors[side].hp <= 0 || blockRuntime.actors[other].hp <= 0) break;
            blockRuntime.syncSkill(side, strikerCoins);
            const actor = blockRuntime.actors[side];
            const label = `LC:S${round}:coin${coin.index + 1}@${actor.name}${attempt ? `:reuse${attempt}` : ''}`;
            coin.lastFace = rng.chance(headsProbability(actor.sanity), label) ? 'heads' : 'tails';
            coin.locked = true;
            runningSum = safeCombatAdd(priorSum, coinContribution(strikerSkill, coin), 'LC reused running coin power');
            const base = safeCombatAdd(strikerSkill.basePower, clashAdvantage, 'LC block settlement base');
            const hitPower = Math.max(0, safeCombatAdd(base, runningSum, 'LC block hit power'));
            const normalDamage = calculateHitDamage(hitPower, settlementOwnLevel, settlementOpposingLevel, rulesProfile);
            const factor = Math.max(0, safeCombatAdd(100, blockRuntime.modifiers[side].damagePctDelta, 'LC damage percentage') / 100);
            const damage = Math.max(0, Math.floor(safeCombatMultiply(normalDamage, factor, 'LC percentage damage')));
            total = safeCombatAdd(total, damage, 'LC block settlement damage');
            blockRuntime.applyHit(side, damage);
            report.addSettlement({ sequence: sequence.value++, actor: actor.name, values: [base, runningSum],
                tags: [injuryTag(damage), ...(attempt ? ['硬币再投'] : [])], note: `威力${hitPower} → 伤害${damage}` });
            const event = { damage, staggerDamage: 0, rolled: hitPower, coinIndex: coin.index,
                heads: coin.lastFace === 'heads', reuseIndex: attempt };
            blockRuntime.run(side, 'onHit', event, coin.index);
            blockRuntime.run(side, coin.lastFace === 'heads' ? 'onHeadsHit' : 'onTailsHit', event, coin.index);
            attempt++;
        } while (attempt <= Math.min(blockRuntime.modifiers[side].extraCoinReuses, BLOCK_LIMITS.maxLoopIterations));
    }
    return { damage: total };
}

/** S 阶段 · 乘算逐次累乘: 投一枚→锁定→一次攻击；未投=×1。 */
function settleMultiply(skill, surviving, round, sequence, actorName, report) {
    let lockedProduct = 1;
    let total = 0;
    surviving.forEach((coin, i) => {
        const multiplier = coin.clampedTo1 ? 1 : coin.lastFace === 'heads' ? coin.multiplier : 1;
        lockedProduct = safeCombatMultiply(
            lockedProduct,
            multiplier,
            'LC locked multiplier product',
        );
        const hitPower = safeCombatMultiply(
            skill.basePower,
            lockedProduct,
            'LC multiply hit power',
        );
        total = safeCombatAdd(total, hitPower, 'LC multiply total damage');
        report.addSettlement({
            sequence: sequence.value++,
            actor: actorName,
            values: [`${skill.basePower}×${formatProduct(coin, lockedProduct)}`],
            tags: i === 0
                ? [multiplier > 1 ? '倍率爆发' : '爆发落空']
                : [multiplier > 1 ? '倍率爆发' : '爆发落空', '累乘'],
        });
    });
    return total;
}

/** S 阶段 · 逐击累加：等级点数先进入基础，每击威力独立归零并换算实际伤害。 */
function settleCumulative({
    skill,
    surviving,
    advantage,
    ownLevel,
    opposingLevel,
    round,
    sequence,
    actorName,
    report,
    rulesProfile,
}) {
    const settlementBasePower = safeCombatAdd(
        skill.basePower,
        advantage,
        'LC settlement base power',
    );
    const levelMultiplier = calculateLevelDamageMultiplier(ownLevel, opposingLevel, rulesProfile);
    let runningSum = 0;
    let total = 0;
    surviving.forEach((coin, i) => {
        const contribution = coinContribution(skill, coin);
        runningSum = safeCombatAdd(runningSum, contribution, 'LC running coin power');
        const rawHitPower = safeCombatAdd(
            settlementBasePower,
            runningSum,
            'LC cumulative hit power',
        );
        const hitPower = Math.max(0, rawHitPower);
        const hitDamage = calculateHitDamage(hitPower, ownLevel, opposingLevel, rulesProfile);
        assertCombatSafeNumber(hitDamage, 'LC hit damage');
        total = safeCombatAdd(total, hitDamage, 'LC cumulative total damage');
        report.addSettlement({
            sequence: sequence.value++,
            actor: actorName,
            values: [settlementBasePower, ...surviving.slice(0, i + 1).map(c => coinContribution(skill, c))],
            tags: [injuryTag(hitDamage), i > 0 ? '累加' : ''].filter(Boolean),
            note: `威力${hitPower}×等级${formatMultiplier(levelMultiplier)}=${hitDamage}`,
        });
    });
    return total;
}

/** Per-coin settlement contribution (unbreakable shattered in R → 1). */
function coinContribution(skill, coin) {
    if (coin.unbreakable && coin.clampedTo1) return 1;
    if (coin.lastFace === 'tails') return 0;
    if (coin.type === 'subtract') return -coin.divisor;
    return coin.power; // normal / unbreakable
}

// ── 总入口 ────────────────────────────────────────────────────────

/**
 * Deterministically resolve one LC clash + settlement.
 * @param {object} args
 * @param {number} args.round
 * @param {object} args.attacker    combatant (attacker)
 * @param {object} args.attackerSkill  LC skill object {name, formula, basePower, ...}
 * @param {object} args.defender    combatant (defender)
 * @param {object|null} args.defenderSkill  LC defense skill, or null (unopposed)
 * @param {SeededRandom} args.rng   deterministic random source
 * @param {object} [args.rulesProfile] portable combat-rule JSON profile
 */
export function resolveLcAction({ round, attacker, attackerSkill, defender, defenderSkill = null, rng, rulesProfile, skillBlocks } = {}) {
    if (!rng || typeof rng.chance !== 'function') throw new Error('LC resolution requires a deterministic random source (rng.chance).');
    if (!attacker || !defender) throw new Error('LC resolution requires attacker and defender.');
    const rngTransaction = createSeededRandomTransaction(rng);
    const resolverRng = rngTransaction.rng;
    assertCombatNumericTree(
        { round, attacker, attackerSkill, defender, defenderSkill, rulesProfile, skillBlocks },
        'LC resolution input',
    );

    const pairedBlocks = skillBlocks && !Array.isArray(skillBlocks)
        && (Object.hasOwn(skillBlocks, 'attacker') || Object.hasOwn(skillBlocks, 'defender'));
    const aSource = getLcBlockAsset(attackerSkill, pairedBlocks ? skillBlocks.attacker : skillBlocks);
    const dSource = getLcBlockAsset(defenderSkill, pairedBlocks ? skillBlocks.defender : undefined);
    const aSkill = aSource?.coins.length ? parseStructuredLcSkill(aSource) : parseLcSkill(attackerSkill);
    const dSkill = dSource?.coins.length ? parseStructuredLcSkill(dSource) : defenderSkill ? parseLcSkill(defenderSkill) : null;
    const resolvedRulesProfile = snapshotCombatRuleProfile(rulesProfile);

    if ((aSkill.algorithm === 'multiply' || dSkill?.algorithm === 'multiply')
        && resolvedRulesProfile.features.multiplySettlement.strategy === 'off') {
        throw new Error('LC multiply settlement is disabled by the active combat rule profile.');
    }

    const report = new CombatReport(round);
    const sequence = { value: 1 };
    const blockRuntime = hasLcBlockHooks(aSource) || hasLcBlockHooks(dSource)
        ? createLcBlockRuntime({ attacker, defender, sources: { attacker: aSource, defender: dSource },
            skills: { attacker: aSkill, defender: dSkill }, rng: resolverRng }) : null;
    if (blockRuntime) {
        for (const side of ['attacker', 'defender']) {
            blockRuntime.run(side, 'onUse');
            blockRuntime.run(side, 'onBeforeAttack');
            blockRuntime.syncSkill(side);
        }
        attacker = blockRuntime.actors.attacker;
        defender = blockRuntime.actors.defender;
    }

    const { attackerCoins, defenderCoins, attackAdvantage, defenseAdvantage, totalSubrounds } = resolveClashPhase({
        round,
        sequence,
        attacker,
        attackerSkill: aSkill,
        defender,
        defenderSkill: dSkill,
        rng: resolverRng,
        report,
        rulesProfile: resolvedRulesProfile,
    });

    // determine clash winner
    const attackerAlive = attackerCoins.some(c => c.alive);
    const attackerActive = attackerCoins.some(c => c.clashActive);
    const defenderActive = defenderCoins.some(c => c.clashActive);
    const attackerWins = dSkill ? attackerActive && !defenderActive : attackerAlive;
    const defenderWins = dSkill ? defenderActive && !attackerActive : false;

    // SP belongs to the R phase only; a unilateral attack never creates SP.
    const aPolarity = skillPolarity(aSkill);
    const dPolarity = skillPolarity(dSkill);
    const requestedSpAttacker = dSkill
        ? clashSpDelta({ won: attackerWins, polarity: aPolarity, totalSubrounds, rulesProfile: resolvedRulesProfile })
        : 0;
    const requestedSpDefender = dSkill
        ? clashSpDelta({ won: defenderWins, polarity: dPolarity, totalSubrounds, rulesProfile: resolvedRulesProfile })
        : 0;
    const attackerSanity = applySanityDelta(attacker, requestedSpAttacker);
    const defenderSanity = applySanityDelta(defender, requestedSpDefender);
    let settledAttacker = attackerSanity.combatant;
    let settledDefender = defenderSanity.combatant;
    const spDeltaAttacker = attackerSanity.actualDelta;
    const spDeltaDefender = defenderSanity.actualDelta;
    if (blockRuntime) {
        blockRuntime.actors.attacker = settledAttacker;
        blockRuntime.actors.defender = settledDefender;
        if (dSkill) {
            blockRuntime.run(attackerWins ? 'attacker' : 'defender', 'onClashWin', { totalSubrounds });
            blockRuntime.run(attackerWins ? 'defender' : 'attacker', 'onClashLose', { totalSubrounds });
        }
        blockRuntime.syncSkill('attacker', attackerCoins);
        blockRuntime.syncSkill('defender', defenderCoins);
        settledAttacker = blockRuntime.actors.attacker;
        settledDefender = blockRuntime.actors.defender;
    }

    if (dSkill) {
        report.addStateChanges({
            phase: 'R',
            sequence: sequence.value++,
            changes: [
                describeSpChange(attacker.name, spDeltaAttacker),
                describeSpChange(defender.name, spDeltaDefender),

            ],
        });
    }
    let damageToAttacker = 0;
    let damageToDefender = 0;
    let unbreakableCounterBy = null;

    // S phase: only the side that still has coins AND won (or is unopposed) strikes
    if (attackerWins || (attackerAlive && !dSkill)) {
        const result = resolveSettlementPhase({
            round, sequence,
            striker: settledAttacker, strikerSkill: aSkill, strikerCoins: attackerCoins,
            target: settledDefender,
            clashAdvantage: attackAdvantage,
            settlementOwnLevel: attacker.attackLevel,
            settlementOpposingLevel: defender.defenseLevel,
            rng: resolverRng,
            report,
            rulesProfile: resolvedRulesProfile,
            blockRuntime, side: 'attacker',
        });
        damageToDefender = result.damage;
        const counterCoins = defenderCoins.filter(coin => coin.alive && coin.unbreakable);
        if (dSkill && counterCoins.length > 0 && (blockRuntime ? blockRuntime.actors.defender.hp > 0 : numeric(settledDefender.hp) - damageToDefender > 0)) {
            report.addStateChanges({
                phase: 'S',
                sequence: sequence.value++,
                changes: [],
                tags: ['不可破坏硬币反击'],
            });
            const counter = resolveSettlementPhase({
                round, sequence,
                striker: settledDefender, strikerSkill: dSkill, strikerCoins: counterCoins,
                target: settledAttacker,
                clashAdvantage: defenseAdvantage,
                settlementOwnLevel: defender.defenseLevel,
                settlementOpposingLevel: attacker.attackLevel,
                rng: resolverRng,
                report,
                rulesProfile: resolvedRulesProfile,
                blockRuntime, side: 'defender',
            });
            damageToAttacker = counter.damage;
            unbreakableCounterBy = defender.name;
        }
    } else if (defenderWins) {
        const result = resolveSettlementPhase({
            round, sequence,
            striker: settledDefender, strikerSkill: dSkill, strikerCoins: defenderCoins,
            target: settledAttacker,
            clashAdvantage: defenseAdvantage,
            settlementOwnLevel: defender.defenseLevel,
            settlementOpposingLevel: attacker.attackLevel,
            rng: resolverRng,
            report,
            rulesProfile: resolvedRulesProfile,
            blockRuntime, side: 'defender',
        });
        damageToAttacker = result.damage;
        const counterCoins = attackerCoins.filter(coin => coin.alive && coin.unbreakable);
        if (counterCoins.length > 0 && (blockRuntime ? blockRuntime.actors.attacker.hp > 0 : numeric(settledAttacker.hp) - damageToAttacker > 0)) {
            report.addStateChanges({
                phase: 'S',
                sequence: sequence.value++,
                changes: [],
                tags: ['不可破坏硬币反击'],
            });
            const counter = resolveSettlementPhase({
                round, sequence,
                striker: settledAttacker, strikerSkill: aSkill, strikerCoins: counterCoins,
                target: settledDefender,
                clashAdvantage: attackAdvantage,
                settlementOwnLevel: attacker.attackLevel,
                settlementOpposingLevel: defender.defenseLevel,
                rng: resolverRng,
                report,
                rulesProfile: resolvedRulesProfile,
                blockRuntime, side: 'attacker',
            });
            damageToDefender = counter.damage;
            unbreakableCounterBy = attacker.name;
        }
    } else {
        throw new Error('LC clash ended without a winner.');
    }

    const nextAttacker = blockRuntime ? blockRuntime.actors.attacker : applyDamage(settledAttacker, damageToAttacker);
    const nextDefender = blockRuntime ? blockRuntime.actors.defender : applyDamage(settledDefender, damageToDefender);

    const result = {
        mode: 'LC',
        round,
        attacker: nextAttacker,
        defender: nextDefender,
        attackerSkill: aSkill.name,
        defenderSkill: dSkill?.name ?? null,
        damage: blockRuntime ? blockRuntime.damage : { toAttacker: damageToAttacker, toDefender: damageToDefender },
        hookTrace: blockRuntime?.hookTrace ?? [],
        spDelta: { attacker: spDeltaAttacker, defender: spDeltaDefender },
        flags: { attackerWins, defenderWins, draw: false, unopposed: !dSkill, unbreakableCounterBy },
        rulesProfile: resolvedRulesProfile,
        report,
        reportText: report.toText(),
    };
    assertCombatNumericTree(result, 'LC resolution result');
    rngTransaction.commit();
    return result;
}

// ── 辅助 ──────────────────────────────────────────────────────────

function applyDamage(combatant, damage) {
    const hp = Math.max(
        0,
        safeCombatSubtract(numeric(combatant.hp), damage, 'LC remaining HP'),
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
    const loser = result === 'Aw' ? defenderName : attackerName;
    if (delta >= 10) return [`${winner}碾压`, `${loser}招式被打散`];
    if (delta >= 4) return [`${winner}压制`, `${loser}招式被打散`];
    return [`${winner}险胜`, `${loser}招式被打散`];
}

function injuryTag(damage) {
    if (damage >= 20) return '致命';
    if (damage >= 12) return '重伤';
    if (damage >= 5) return '轻伤';
    return '擦伤';
}

function formatProduct(coin, lockedProduct) {
    // render like "1×2" so the report shows base×product context compactly
    return !coin.clampedTo1 && coin.lastFace === 'heads'
        ? `…×${coin.multiplier}=${lockedProduct}`
        : `…×1=${lockedProduct}`;
}

function formatMultiplier(value) {
    return Number(value.toFixed(4)).toString();
}

function numeric(value, fallback = 0, label = 'LC numeric value') {
    const parsed = Number(value);
    if ((value === undefined || value === null || value === '') && fallback !== undefined) {
        return assertCombatSafeNumber(fallback, `${label} fallback`);
    }
    return assertCombatSafeNumber(parsed, label);
}

function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}
