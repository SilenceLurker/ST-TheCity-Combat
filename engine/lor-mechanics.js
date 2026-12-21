import { executeBlockList } from '../codex/block-executor.js';
import { speedPresetFor } from './lor-speed.js';
import { assertUniqueLorPassives } from './lor-passives.js';
import { safeCombatAdd, assertCombatNumericTree } from './numeric-safety.js';
export { applyStaggerDamage, getEffectiveResistanceMultiplier, onSceneEndStaggerRecovery } from './stagger.js';

export const DEFAULT_EMOTION_THRESHOLDS = Object.freeze([3, 3, 5, 7, 9]);

export function passiveBlocks(actor, event) {
    return (actor.passives ?? []).flatMap(({ effect }) => {
        const list = [...(effect?.setup?.[event] ?? [])];
        if (event === 'onSceneStart') list.push(...(effect?.setup?.onRoundStart ?? []));
        if (effect?.trigger?.event === event) list.push({ op: 'if', condition: effect.trigger.condition || '1', body: effect.execute });
        return list;
    });
}

export function computeEffectiveSpeedDice(actor) {
    const base = actor.baseSpeedDice ?? actor.speedDice;
    const dice = (base?.length ? base : [{ min: 2, max: 6 }]).slice(0, 6).map(d => ({ ...d }));
    const level = actor.emotionState?.level ?? actor.emotionLevel ?? 0;
    let bonus = level >= 4 && !actor.disableEmotionSpeedBonus ? 1 : 0;
    assertUniqueLorPassives(actor.passives ?? []);
    for (const passive of actor.passives ?? []) {
        const b = (speedPresetFor(passive) ?? passive).speedDieBonuses;
        if (b) bonus += (b.baseBonus ?? 0) + (level >= (b.emotionThreshold ?? 3) ? b.bonusAtEmotion ?? 0 : 0);
    }
    while (dice.length < 6 && bonus-- > 0) dice.push({ min: dice[0].min, max: dice[0].max });
    return dice;
}

export function onSceneEndCounterCleanup(actorState) {
    return { ...actorState, persistCounterDiceThisScene: false, counterDice: [] };
}

function coinCount(value, label) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer.`);
    return value;
}

export function createEmotionState(overrides = {}) {
    const level = coinCount(overrides.level ?? 0, 'Emotion level');
    if (level > 5) throw new RangeError('Emotion level cannot exceed 5.');
    const positive = coinCount(overrides.positive ?? 0, 'Positive coins');
    const negative = coinCount(overrides.negative ?? 0, 'Negative coins');
    const totalCoins = coinCount(overrides.totalCoins ?? safeCombatAdd(positive, negative, 'Emotion coins'), 'Total coins');
    if (totalCoins < positive + negative) throw new RangeError('totalCoins cannot be less than current-level coins.');
    const lean = overrides.lean ?? 'neutral';
    if (!['positive', 'negative', 'neutral'].includes(lean)) throw new TypeError('Invalid emotion lean.');
    return { level, positive, negative, totalCoins,
        pendingLevelUp: level < 5 && positive + negative >= DEFAULT_EMOTION_THRESHOLDS[level], lean };
}

function addCoin(state, kind) {
    const next = createEmotionState(state);
    next[kind] = safeCombatAdd(next[kind], 1, 'Emotion coin count');
    next.totalCoins = safeCombatAdd(next.totalCoins, 1, 'Emotion lifetime coins');
    return createEmotionState(next);
}

export function recordDieRollEmotion(state, { rolled, min, max }) {
    if (![rolled, min, max].every(Number.isSafeInteger) || min < 0 || min > max || rolled < min || rolled > max) {
        throw new RangeError('Emotion roll must be within valid integer die bounds.');
    }
    if (min < max && rolled === max) return addCoin(state, 'positive');
    if (min < max && rolled === min) return addCoin(state, 'negative');
    return createEmotionState(state);
}

export function recordClashOutcomeEmotion(state, outcome) {
    if (outcome === 'win') return addCoin(state, 'positive');
    if (outcome === 'lose') return addCoin(state, 'negative');
    if (outcome !== 'draw') throw new TypeError('Clash outcome must be win, lose, or draw.');
    return createEmotionState(state);
}

export function advanceEmotionLevelIfReady(state, thresholds = DEFAULT_EMOTION_THRESHOLDS) {
    if (!Array.isArray(thresholds) || thresholds.length !== 5
        || thresholds.some(value => !Number.isSafeInteger(value) || value <= 0)) {
        throw new RangeError('Emotion thresholds must contain five positive safe integers.');
    }
    const next = createEmotionState(state);
    next.pendingLevelUp = next.level < 5 && next.positive + next.negative >= thresholds[next.level];
    if (!next.pendingLevelUp) return next;
    return { ...next, level: next.level + 1, positive: 0, negative: 0, pendingLevelUp: false,
        lean: next.positive > next.negative ? 'positive' : next.negative > next.positive ? 'negative' : 'neutral' };
}

export function runDieHookBlocks({ dieSpec, hookName, selfActor, targetActor, eventPayload = {}, context = {}, rng }) {
    if (!['onRoll', 'onClashStart', 'onClashWin', 'onClashLose', 'onClashDraw', 'onHit', 'onEvadeSuccess', 'onBlockSuccess'].includes(hookName)) {
        throw new TypeError(`Unsupported LoR die hook: ${hookName}`);
    }
    assertCombatNumericTree({ dieSpec, selfActor, targetActor, eventPayload }, 'LoR hook input');
    const result = executeBlockList(dieSpec?.hooks?.[hookName] || [], {
        mode: 'skill', system: 'lor', self: selfActor, target: targetActor, event: eventPayload, context, rng,
    });
    assertCombatNumericTree(result, 'LoR hook result');
    return { ...result, modifiers: result.state.modifiers };
}
