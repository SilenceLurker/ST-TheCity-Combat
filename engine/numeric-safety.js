export const COMBAT_NUMERIC_SAFE_LIMIT = Number.MAX_SAFE_INTEGER;
export const COMBAT_NUMERIC_OUT_OF_RANGE = 'COMBAT_NUMERIC_OUT_OF_RANGE';

/**
 * Combat state is persisted as JSON and later used for deterministic replay.
 * Keep every number finite and inside the exact integer range so JSON
 * serialization cannot turn Infinity/NaN into null or preserve an already
 * imprecise magnitude.
 */
export function assertCombatNumericTree(value, label = 'combat value', seen = new WeakSet()) {
    if (typeof value === 'number') {
        return assertCombatSafeNumber(value, label);
    }
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return value;
    seen.add(value);

    if (Array.isArray(value)) {
        value.forEach((entry, index) => {
            assertCombatNumericTree(entry, `${label}[${index}]`, seen);
        });
        return value;
    }

    for (const [key, entry] of Object.entries(value)) {
        assertCombatNumericTree(entry, `${label}.${key}`, seen);
    }
    return value;
}

export function assertCombatSafeNumber(value, label = 'combat number') {
    if (typeof value !== 'number'
        || !Number.isFinite(value)
        || Math.abs(value) > COMBAT_NUMERIC_SAFE_LIMIT) {
        const error = new RangeError(
            `${label} must be finite and within +/-${COMBAT_NUMERIC_SAFE_LIMIT}.`,
        );
        error.code = COMBAT_NUMERIC_OUT_OF_RANGE;
        error.field = label;
        error.value = value;
        throw error;
    }
    return value;
}

export function safeCombatAdd(left, right, label) {
    assertCombatSafeNumber(left, `${label} left operand`);
    assertCombatSafeNumber(right, `${label} right operand`);
    return assertCombatSafeNumber(left + right, label);
}

export function safeCombatSubtract(left, right, label) {
    assertCombatSafeNumber(left, `${label} left operand`);
    assertCombatSafeNumber(right, `${label} right operand`);
    return assertCombatSafeNumber(left - right, label);
}

export function safeCombatMultiply(left, right, label) {
    assertCombatSafeNumber(left, `${label} left operand`);
    assertCombatSafeNumber(right, `${label} right operand`);
    return assertCombatSafeNumber(left * right, label);
}
