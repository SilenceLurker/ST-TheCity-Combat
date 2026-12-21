import { assertCombatSafeNumber, safeCombatSubtract } from './numeric-safety.js';

function nonNegative(value, label) {
    assertCombatSafeNumber(value, label);
    if (value < 0) throw new RangeError(`${label} must be non-negative.`);
    return value;
}

export function applyStaggerDamage(actorState, amount) {
    nonNegative(amount, 'Stagger damage');
    const before = assertCombatSafeNumber(actorState.stagger, 'Stagger');
    const stagger = Math.max(0, safeCombatSubtract(before, amount, 'Remaining stagger'));
    const triggeredStaggerNow = stagger === 0 && actorState.staggered !== true;
    const state = { ...actorState, stagger };
    if (stagger === 0 || state.staggered === true) {
        state.stagger = 0;
        state.staggered = true;
        state.skipRemainingActions = true;
        for (const passive of state.passives ?? []) {
            const key = passive.removeStatusOnStagger;
            if (!key) continue;
            if (Array.isArray(state.statuses)) state.statuses = state.statuses.filter(name => name !== key);
            for (const field of ['statuses', 'statusEffects']) {
                if (Array.isArray(state[field]) || !Object.hasOwn(state[field] ?? {}, key)) continue;
                state[field] = { ...state[field] };
                delete state[field][key];
            }
        }
        if (triggeredStaggerNow) state.staggeredThisScene = true;
    }
    return { state, staggerLoss: Math.max(0, before - state.stagger), triggeredStaggerNow };
}

export function getEffectiveResistanceMultiplier(actorState, baseResistance = 1.0) {
    if (actorState.staggered === true) return 2.0;
    return nonNegative(baseResistance, 'Resistance multiplier');
}

export function onSceneEndStaggerRecovery(actorState) {
    if (actorState.staggered !== true) return { ...actorState };
    // First scene end after a trigger only arms recovery; the next one heals.
    if (actorState.staggeredThisScene === true) return { ...actorState, staggeredThisScene: false };
    return { ...actorState, stagger: nonNegative(actorState.maxStagger, 'Max stagger'),
        staggered: false, skipRemainingActions: false, staggeredThisScene: false };
}
