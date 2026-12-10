export const DEFENSE_ACTION_TYPE = 'defense';

export const DEFENSE_KINDS = Object.freeze({
    GUARD: 'guard',
    COUNTER: 'counter',
    EVADE: 'evade',
});

export const DEFENSE_ERROR_CODES = Object.freeze({
    UNSUPPORTED_KIND: 'UNSUPPORTED_DEFENSE_KIND',
});

export const ROUND_SHIELD_LEDGER_FORMAT = 'amily2.combat-round-shield-ledger';
export const ROUND_SHIELD_LEDGER_SCHEMA_VERSION = 1;

const KIND_ALIASES = new Map([
    ['guard', DEFENSE_KINDS.GUARD],
    ['defense', DEFENSE_KINDS.GUARD],
    ['block', DEFENSE_KINDS.GUARD],
    ['防御', DEFENSE_KINDS.GUARD],
    ['格挡', DEFENSE_KINDS.GUARD],
    ['counter', DEFENSE_KINDS.COUNTER],
    ['反击', DEFENSE_KINDS.COUNTER],
    ['evade', DEFENSE_KINDS.EVADE],
    ['dodge', DEFENSE_KINDS.EVADE],
    ['闪避', DEFENSE_KINDS.EVADE],
]);

/**
 * Recognize a defense kind without silently treating unfinished mechanics as guard.
 * Known-but-unimplemented kinds return a JSON-safe unsupported descriptor.
 */
export function inspectDefenseKind(value) {
    const source = requiredText(value, 'defenseKind');
    const kind = KIND_ALIASES.get(source.toLowerCase());
    if (!kind) throw new TypeError(`Unknown defense kind: ${source}`);

    const supported = kind === DEFENSE_KINDS.GUARD;
    return {
        actionType: DEFENSE_ACTION_TYPE,
        defenseKind: kind,
        supported,
        error: supported ? null : {
            code: DEFENSE_ERROR_CODES.UNSUPPORTED_KIND,
            defenseKind: kind,
        },
    };
}

/** Create an empty, transient shield ledger for one atomic combat round. */
export function beginRoundShieldLedger(round) {
    return {
        format: ROUND_SHIELD_LEDGER_FORMAT,
        schemaVersion: ROUND_SHIELD_LEDGER_SCHEMA_VERSION,
        round: positiveInteger(round, 'round'),
        entries: [],
    };
}

/** Clear every shield, optionally advancing to another round. */
export function clearRoundShieldLedger(ledger, nextRound = ledger?.round) {
    assertRoundShieldLedger(ledger);
    return beginRoundShieldLedger(nextRound);
}

/** Read one combatant's remaining round shield. */
export function getRoundShield(ledger, combatantId) {
    assertRoundShieldLedger(ledger);
    const id = requiredText(combatantId, 'combatantId');
    return ledger.entries.find(entry => entry.combatantId === id)?.shield ?? 0;
}

/**
 * Resolve a phase-one defense action.
 *
 * `generatedShield` is already the mode adapter's final guard power. This layer
 * deliberately performs no level scaling, clash, SP, reflection, or status work.
 */
export function resolveDefenseAction({
    ledger,
    combatantId,
    actionType = DEFENSE_ACTION_TYPE,
    defenseKind,
    generatedShield,
}) {
    assertRoundShieldLedger(ledger);
    const id = requiredText(combatantId, 'combatantId');
    const normalizedActionType = requiredText(actionType, 'actionType').toLowerCase();
    if (normalizedActionType !== DEFENSE_ACTION_TYPE) {
        throw new TypeError(`Unsupported defense action type: ${actionType}`);
    }

    const capability = inspectDefenseKind(defenseKind);
    if (!capability.supported) {
        return {
            ok: false,
            ...capability,
            combatantId: id,
            ledger: cloneLedger(ledger),
            effects: zeroDefenseEffects(),
        };
    }

    const amount = nonNegativeFinite(generatedShield, 'generatedShield');
    const shieldBefore = getRoundShield(ledger, id);
    const shieldAfter = finiteSum(shieldBefore, amount, 'guard shield');
    const nextLedger = setRoundShield(ledger, id, shieldAfter);

    return {
        ok: true,
        ...capability,
        combatantId: id,
        ledger: nextLedger,
        shield: {
            before: shieldBefore,
            generated: amount,
            after: shieldAfter,
        },
        effects: {
            entersClash: false,
            spDelta: 0,
            reflectionDamage: 0,
        },
    };
}

/**
 * Absorb already-final, per-hit damage through the current round shield.
 *
 * Callers must perform every mode-specific power, level multiplier, and rounding
 * calculation first. Reapplying those calculations here would double scale damage.
 */
export function absorbFinalDamage({ ledger, combatantId, hp, hits }) {
    assertRoundShieldLedger(ledger);
    const id = requiredText(combatantId, 'combatantId');
    const hpBefore = nonNegativeFinite(hp, 'hp');
    const finalHits = normalizeFinalHits(hits);
    const shieldBefore = getRoundShield(ledger, id);

    let shieldRemaining = shieldBefore;
    let hpRemaining = hpBefore;
    let totalIncoming = 0;
    let totalToShield = 0;
    let totalToHp = 0;
    let totalOverkill = 0;

    const resolvedHits = finalHits.map((finalDamage, index) => {
        const hitShieldBefore = shieldRemaining;
        const absorbed = Math.min(hitShieldBefore, finalDamage);
        shieldRemaining = finiteDifference(hitShieldBefore, absorbed, 'remaining shield');

        const afterShield = finiteDifference(finalDamage, absorbed, 'damage after shield');
        const hpLoss = Math.min(hpRemaining, afterShield);
        hpRemaining = finiteDifference(hpRemaining, hpLoss, 'remaining hp');
        const overkill = finiteDifference(afterShield, hpLoss, 'overkill damage');

        totalIncoming = finiteSum(totalIncoming, finalDamage, 'incoming damage');
        totalToShield = finiteSum(totalToShield, absorbed, 'shield damage');
        totalToHp = finiteSum(totalToHp, hpLoss, 'hp damage');
        totalOverkill = finiteSum(totalOverkill, overkill, 'overkill damage');

        return {
            index: index + 1,
            finalDamage,
            shieldBefore: hitShieldBefore,
            toShield: absorbed,
            shieldAfter: shieldRemaining,
            toHp: hpLoss,
            hpAfter: hpRemaining,
            overkill,
        };
    });

    return {
        combatantId: id,
        ledger: setRoundShield(ledger, id, shieldRemaining),
        hp: {
            before: hpBefore,
            lost: totalToHp,
            after: hpRemaining,
        },
        shield: {
            before: shieldBefore,
            absorbed: totalToShield,
            after: shieldRemaining,
        },
        damage: {
            incoming: totalIncoming,
            toShield: totalToShield,
            toHp: totalToHp,
            overkill: totalOverkill,
            hits: resolvedHits,
        },
    };
}

function normalizeFinalHits(hits) {
    const values = Array.isArray(hits) ? hits : [hits];
    if (!values.length) throw new TypeError('hits must contain at least one final damage value.');
    return values.map((value, index) => nonNegativeFinite(value, `hits[${index}]`));
}

function setRoundShield(ledger, combatantId, shield) {
    const amount = nonNegativeFinite(shield, 'shield');
    const entries = ledger.entries
        .filter(entry => entry.combatantId !== combatantId)
        .map(entry => ({ ...entry }));
    if (amount > 0) entries.push({ combatantId, shield: amount });
    return { ...ledger, entries };
}

function assertRoundShieldLedger(ledger) {
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) {
        throw new TypeError('Round shield ledger must be an object.');
    }
    if (ledger.format !== ROUND_SHIELD_LEDGER_FORMAT) {
        throw new TypeError(`Unsupported round shield ledger format: ${String(ledger.format)}`);
    }
    if (ledger.schemaVersion !== ROUND_SHIELD_LEDGER_SCHEMA_VERSION) {
        throw new TypeError(`Unsupported round shield ledger schemaVersion: ${String(ledger.schemaVersion)}`);
    }
    positiveInteger(ledger.round, 'ledger.round');
    if (!Array.isArray(ledger.entries)) throw new TypeError('ledger.entries must be an array.');

    const ids = new Set();
    ledger.entries.forEach((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new TypeError(`ledger.entries[${index}] must be an object.`);
        }
        const id = requiredText(entry.combatantId, `ledger.entries[${index}].combatantId`);
        if (ids.has(id)) throw new TypeError(`Duplicate shield ledger combatantId: ${id}`);
        ids.add(id);
        nonNegativeFinite(entry.shield, `ledger.entries[${index}].shield`);
    });
}

function cloneLedger(ledger) {
    return { ...ledger, entries: ledger.entries.map(entry => ({ ...entry })) };
}

function zeroDefenseEffects() {
    return {
        entersClash: false,
        spDelta: 0,
        reflectionDamage: 0,
    };
}

function requiredText(value, field) {
    if (typeof value !== 'string') throw new TypeError(`${field} must be a string.`);
    const text = value.trim();
    if (!text) throw new TypeError(`${field} must not be empty.`);
    return text;
}

function positiveInteger(value, field) {
    if (!Number.isInteger(value) || value < 1) {
        throw new TypeError(`${field} must be a positive integer.`);
    }
    return value;
}

function nonNegativeFinite(value, field) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new TypeError(`${field} must be a finite number greater than or equal to 0.`);
    }
    return value;
}

function finiteSum(left, right, field) {
    const result = left + right;
    if (!Number.isFinite(result)) throw new RangeError(`${field} exceeded the finite number range.`);
    return result;
}

function finiteDifference(left, right, field) {
    const result = left - right;
    if (!Number.isFinite(result)) throw new RangeError(`${field} exceeded the finite number range.`);
    return result;
}
