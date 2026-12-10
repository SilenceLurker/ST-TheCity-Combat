/**
 * Deterministic random source for combat resolution and replay.
 * Never use Math.random() inside combat rules.
 */
const CURSOR_ALGORITHM = 'mulberry32-v1';
const CURSOR_SCHEMA_VERSION = 1;
const STATE_INCREMENT = 0x6D2B79F5;
const UINT32_MAX = 0xFFFFFFFF;
const MAX_CURSOR_SEED_LENGTH = 4096;

export class SeededRandomCursorError extends TypeError {
    constructor(code, message) {
        super(message);
        this.name = 'SeededRandomCursorError';
        this.code = code;
    }
}

export class SeededRandom {
    constructor(seed = `${Date.now()}`) {
        const normalizedSeed = String(seed);
        if (normalizedSeed.length > MAX_CURSOR_SEED_LENGTH) {
            throw cursorError(
                'COMBAT_RNG_CURSOR_SEED_INVALID',
                `SeededRandom seed must be no longer than ${MAX_CURSOR_SEED_LENGTH} characters.`,
            );
        }
        this.seed = normalizedSeed;
        this._state = hashSeed(this.seed);
        this._drawCount = 0;
        this.draws = [];
    }

    next(label = '') {
        if (this._drawCount >= Number.MAX_SAFE_INTEGER) {
            throw cursorError(
                'COMBAT_RNG_CURSOR_DRAW_COUNT_OUT_OF_RANGE',
                'SeededRandom draw count exceeds the safe integer range.',
            );
        }

        this._state = (this._state + STATE_INCREMENT) >>> 0;
        let state = this._state;
        state = Math.imul(state ^ (state >>> 15), state | 1);
        state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
        const value = ((state ^ (state >>> 14)) >>> 0) / 4294967296;
        this._drawCount++;
        this.draws.push({ label, value });
        return value;
    }

    int(min, max, label = '') {
        if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) {
            throw new Error(`Invalid integer range: ${min}..${max}`);
        }
        return min + Math.floor(this.next(label) * (max - min + 1));
    }

    chance(probability, label = '') {
        if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
            throw new Error(`Invalid probability: ${probability}`);
        }
        return this.next(label) < probability;
    }

    get drawCount() {
        return this._drawCount;
    }

    /**
     * Return a compact JSON-safe cursor. Draw diagnostics intentionally stay
     * in-memory and are never included in the persisted cursor.
     */
    snapshot() {
        const cursor = {
            algorithm: CURSOR_ALGORITHM,
            schemaVersion: CURSOR_SCHEMA_VERSION,
            seed: this.seed,
            state: this._state,
            drawCount: this._drawCount,
        };
        normalizeCursor(cursor);
        return Object.freeze(cursor);
    }

    snapshotCursor() {
        return this.snapshot();
    }

    /**
     * Restore this instance from a cursor. The stored state is verified
     * against seed + drawCount, preventing a malformed cursor from silently
     * changing the deterministic replay stream.
     */
    restore(cursor) {
        const normalized = normalizeCursor(cursor);
        this.seed = normalized.seed;
        this._state = normalized.state;
        this._drawCount = normalized.drawCount;
        this.draws = [];
        return this;
    }

    restoreCursor(cursor) {
        return this.restore(cursor);
    }

    static restore(cursor) {
        return new SeededRandom('').restore(cursor);
    }

    static fromSnapshot(cursor) {
        return SeededRandom.restore(cursor);
    }
}

export function restoreSeededRandom(cursor) {
    return SeededRandom.restore(cursor);
}

/**
 * Run one synchronous resolver against a detached RNG cursor and publish the
 * new cursor only after the resolver has produced a valid result. This keeps
 * deterministic diagnostics on successful calls while making failed combat
 * calculations atomic from the caller's perspective.
 *
 * Legacy deterministic test doubles remain supported and are passed through;
 * authoritative combat paths always use SeededRandom.
 */
export function createSeededRandomTransaction(rng) {
    if (!(rng instanceof SeededRandom)) {
        return Object.freeze({
            rng,
            commit() {},
        });
    }

    const originalDraws = rng.draws.map(draw => ({ ...draw }));
    const working = SeededRandom.restore(rng.snapshot());
    let settled = false;

    return Object.freeze({
        rng: working,
        commit() {
            if (settled) {
                throw cursorError(
                    'COMBAT_RNG_TRANSACTION_ALREADY_SETTLED',
                    'SeededRandom transaction can only be committed once.',
                );
            }
            settled = true;
            const committedDraws = working.draws.map(draw => ({ ...draw }));
            rng.restore(working.snapshot());
            rng.draws = [...originalDraws, ...committedDraws];
        },
    });
}

function hashSeed(seed) {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

function normalizeCursor(cursor) {
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_INVALID',
            'SeededRandom cursor must be a JSON object.',
        );
    }

    const allowedKeys = new Set(['algorithm', 'schemaVersion', 'seed', 'state', 'drawCount']);
    const unexpectedKey = Object.keys(cursor).find(key => !allowedKeys.has(key));
    if (unexpectedKey) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_INVALID',
            `SeededRandom cursor contains an unexpected field: ${unexpectedKey}.`,
        );
    }
    if (cursor.algorithm !== CURSOR_ALGORITHM || cursor.schemaVersion !== CURSOR_SCHEMA_VERSION) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_VERSION_UNSUPPORTED',
            `Unsupported SeededRandom cursor: ${String(cursor.algorithm)} schema ${String(cursor.schemaVersion)}.`,
        );
    }
    if (typeof cursor.seed !== 'string' || cursor.seed.length > MAX_CURSOR_SEED_LENGTH) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_SEED_INVALID',
            `SeededRandom cursor seed must be a string no longer than ${MAX_CURSOR_SEED_LENGTH} characters.`,
        );
    }
    if (!Number.isInteger(cursor.state) || cursor.state < 0 || cursor.state > UINT32_MAX) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_STATE_OUT_OF_RANGE',
            'SeededRandom cursor state must be an unsigned 32-bit integer.',
        );
    }
    if (!Number.isSafeInteger(cursor.drawCount) || cursor.drawCount < 0) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_DRAW_COUNT_OUT_OF_RANGE',
            'SeededRandom cursor drawCount must be a non-negative safe integer.',
        );
    }

    const expectedState = stateAfterDraws(cursor.seed, cursor.drawCount);
    if (cursor.state !== expectedState) {
        throw cursorError(
            'COMBAT_RNG_CURSOR_STATE_MISMATCH',
            'SeededRandom cursor state does not match its seed and drawCount.',
        );
    }

    return {
        algorithm: CURSOR_ALGORITHM,
        schemaVersion: CURSOR_SCHEMA_VERSION,
        seed: cursor.seed,
        state: cursor.state,
        drawCount: cursor.drawCount,
    };
}

function stateAfterDraws(seed, drawCount) {
    const state = BigInt(hashSeed(seed));
    const advance = BigInt(drawCount) * BigInt(STATE_INCREMENT);
    return Number((state + advance) & BigInt(UINT32_MAX));
}

function cursorError(code, message) {
    return new SeededRandomCursorError(code, message);
}
