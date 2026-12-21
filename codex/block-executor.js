/**
 * Safe, deterministic, eval-free expression evaluator and block executor
 * for ST-Amily-Combat's `setup` / `trigger` / `execute` block language.
 *
 * Guarantees:
 *   - No eval, Function, or arbitrary property traversal
 *   - Bounded step count (maxTotalSteps) & loop iterations (maxLoopIterations)
 *   - Deterministic step-by-step execution trace for both combat logs and the
 *     visual designer's dry-run sandbox
 */

import { BLOCK_LIMITS, MAX_APPENDED_PAGE_DICE, MAX_SQUAD_CAP, DEFAULT_SQUAD_CAPS, validateBlockList, validateCodexAsset } from './block-schema.js';
export { MAX_APPENDED_PAGE_DICE } from './block-schema.js';
import { applyStaggerDamage, getEffectiveResistanceMultiplier } from '../engine/stagger.js';
import { drawLorPages, insertLorPages, syncLorPiles } from '../engine/lor-deck.js';
import { assertCombatNumericTree } from '../engine/numeric-safety.js';
import { SeededRandom, createSeededRandomTransaction } from '../engine/random.js';

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const EXECUTION_BUDGET = Symbol('executionBudget');

function ownValue(object, key) {
    if (object === null || typeof object !== 'object') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor) return undefined;
    if (!Object.hasOwn(descriptor, 'value')) throw new Error('Disallowed accessor in expression.');
    return descriptor.value;
}

const SAFE_FUNCTIONS = Object.freeze({
    ceil: Math.ceil,
    floor: Math.floor,
    round: Math.round,
    abs: Math.abs,
    min: Math.min,
    max: Math.max,
    clamp: (v, lo, hi) => Math.min(Math.max(v, lo), hi),
});

const TOKEN_REGEX = /\s*(?:(\d+(?:\.\d+)?)|(<=|>=|==|!=|&&|\|\||[+\-*/%()<>!,])|([a-zA-Z_][a-zA-Z0-9_.]*)|'([^'\\\r\n]*)'|"([^"\\\r\n]*)")/gy;

function tokenize(source) {
    const text = String(source ?? '').trim();
    if (!text) return [];
    const tokens = [];
    TOKEN_REGEX.lastIndex = 0;
    while (TOKEN_REGEX.lastIndex < text.length) {
        const start = TOKEN_REGEX.lastIndex;
        const match = TOKEN_REGEX.exec(text);
        if (!match || match.index !== start) {
            throw new SyntaxError(`Unsupported token in expression near "${text.slice(start, start + 16)}".`);
        }
        if (match[1] !== undefined) {
            tokens.push({ type: 'number', value: Number(match[1]) });
        } else if (match[2] !== undefined) {
            tokens.push({ type: 'op', value: match[2] });
        } else if (match[3] !== undefined) {
            tokens.push({ type: 'ident', value: match[3] });
        } else {
            tokens.push({ type: 'string', value: match[4] ?? match[5] });
        }
    }
    return tokens;
}

function resolveIdentifier(path, env) {
    if (path === 'true') return 1;
    if (path === 'false') return 0;
    const parts = path.split('.');
    for (const part of parts) if (FORBIDDEN_KEYS.has(part)) throw new Error(`Disallowed property "${part}".`);
    if (parts.length > 3) {
        throw new Error(`Identifier "${path}" exceeds max depth.`);
    }
    const rootKey = parts[0];
    if (!['self', 'target', 'event', 'die', 'coin'].includes(rootKey)) {
        throw new Error(`Disallowed identifier root "${rootKey}".`);
    }
    let current = ownValue(env, rootKey);
    for (let i = 1; i < parts.length; i++) {
        const key = parts[i];
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
            throw new Error(`Disallowed property "${key}".`);
        }
        if (current === null || current === undefined || typeof current !== 'object') {
            return 0;
        }
        current = ownValue(current, key);
    }
    if (typeof current === 'boolean') return current ? 1 : 0;
    if (typeof current === 'number' && Number.isFinite(current)) return current;
    return 0;
}

/**
 * Recursive-descent safe expression evaluator.
 * Supports arithmetic (+ - * / %), comparisons (< <= > >= == !=),
 * logical (&& || !), parentheses, and whitelisted math functions.
 */
export function evaluateSafeExpression(expression, env = {}) {
    if (typeof expression === 'number') {
        if (!Number.isFinite(expression)) throw new RangeError('Non-finite numeric expression.');
        return expression;
    }
    const tokens = tokenize(expression);
    if (tokens.length === 0) return 0;
    let pos = 0;

    function peek() {
        return tokens[pos] || null;
    }
    function consume(expectedOp = null) {
        const tok = tokens[pos];
        if (!tok) throw new SyntaxError('Unexpected end of expression.');
        if (expectedOp !== null && (tok.type !== 'op' || tok.value !== expectedOp)) {
            throw new SyntaxError(`Expected "${expectedOp}" but got "${tok.value}".`);
        }
        pos += 1;
        return tok;
    }

    function parseOr() {
        let left = parseAnd();
        while (peek()?.type === 'op' && peek().value === '||') {
            consume('||');
            const right = parseAnd();
            left = (left !== 0 || right !== 0) ? 1 : 0;
        }
        return left;
    }

    function parseAnd() {
        let left = parseEquality();
        while (peek()?.type === 'op' && peek().value === '&&') {
            consume('&&');
            const right = parseEquality();
            left = (left !== 0 && right !== 0) ? 1 : 0;
        }
        return left;
    }

    function parseEquality() {
        let left = parseComparison();
        while (peek()?.type === 'op' && (peek().value === '==' || peek().value === '!=')) {
            const op = consume().value;
            const right = parseComparison();
            left = op === '==' ? (left === right ? 1 : 0) : (left !== right ? 1 : 0);
        }
        return left;
    }

    function parseComparison() {
        let left = parseAdditive();
        while (peek()?.type === 'op' && ['<', '<=', '>', '>='].includes(peek().value)) {
            const op = consume().value;
            const right = parseAdditive();
            if (op === '<') left = left < right ? 1 : 0;
            else if (op === '<=') left = left <= right ? 1 : 0;
            else if (op === '>') left = left > right ? 1 : 0;
            else left = left >= right ? 1 : 0;
        }
        return left;
    }

    function parseAdditive() {
        let left = parseMultiplicative();
        while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
            const op = consume().value;
            const right = parseMultiplicative();
            left = op === '+' ? left + right : left - right;
        }
        return left;
    }

    function parseMultiplicative() {
        let left = parseUnary();
        while (peek()?.type === 'op' && ['*', '/', '%'].includes(peek().value)) {
            const op = consume().value;
            const right = parseUnary();
            if (op === '*') left *= right;
            else if (op === '/') {
                if (right === 0) throw new RangeError('Division by zero in block expression.');
                left /= right;
            } else {
                if (right === 0) throw new RangeError('Modulo by zero in block expression.');
                left %= right;
            }
        }
        return left;
    }

    function parseUnary() {
        if (peek()?.type === 'op' && (peek().value === '-' || peek().value === '+' || peek().value === '!')) {
            const op = consume().value;
            const val = parseUnary();
            if (op === '-') return -val;
            if (op === '!') return val === 0 ? 1 : 0;
            return +val;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        const tok = peek();
        if (!tok) throw new SyntaxError('Unexpected end of expression.');
        if (tok.type === 'number') {
            consume();
            return tok.value;
        }
        if (tok.type === 'op' && tok.value === '(') {
            consume('(');
            const value = parseOr();
            consume(')');
            return value;
        }
        if (tok.type === 'ident') {
            const name = consume().value;
            if (peek()?.type === 'op' && peek().value === '(') {
                const statusFunction = name === 'status' || name === 'statusCount';
                const fn = Object.hasOwn(SAFE_FUNCTIONS, name) ? SAFE_FUNCTIONS[name] : null;
                if (!fn && !statusFunction) throw new Error(`Unsupported function "${name}" in block expression.`);
                consume('(');
                const args = [];
                function argument() {
                    if (peek()?.type === 'string') return consume().value;
                    if (statusFunction && args.length === 0 && peek()?.type === 'ident'
                        && ['self', 'target'].includes(peek().value)
                        && tokens[pos + 1]?.value === ',') return consume().value;
                    return parseOr();
                }
                if (!(peek()?.type === 'op' && peek().value === ')')) {
                    args.push(argument());
                    while (peek()?.type === 'op' && peek().value === ',') {
                        consume(',');
                        args.push(argument());
                    }
                }
                consume(')');
                if (statusFunction) {
                    if (args.length !== 2 || !['self', 'target'].includes(args[0]) || typeof args[1] !== 'string'
                        || FORBIDDEN_KEYS.has(args[1])) throw new TypeError('Invalid status lookup arguments.');
                    const bucket = ownValue(ownValue(env, args[0]), 'statuses');
                    const status = ownValue(bucket, args[1]);
                    const value = ownValue(status, name === 'status' ? 'stacks' : 'count');
                    return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
                }
                if (args.some(arg => typeof arg !== 'number')) throw new TypeError('Math functions require numeric arguments.');
                const result = fn(...args);
                if (!Number.isFinite(result)) {
                    throw new RangeError(`Function "${name}" returned a non-finite result.`);
                }
                return result;
            }
            return resolveIdentifier(name, env);
        }
        throw new SyntaxError(`Unexpected token "${tok.value}" in expression.`);
    }

    const result = parseOr();
    if (pos !== tokens.length) {
        throw new SyntaxError(`Trailing token "${tokens[pos].value}" in expression.`);
    }
    if (!Number.isFinite(result)) {
        throw new RangeError('Expression evaluated to a non-finite number.');
    }
    return result;
}

function deepClone(value) {
    return JSON.parse(JSON.stringify(value));
}

function defaultActor(overrides = {}) {
    return {
        name: '角色',
        hp: 50,
        maxHp: 50,
        stagger: 30,
        maxStagger: 30,
        sp: 0,
        resource: 3,
        maxResource: 6,
        shield: 0,
        cardsDrawn: 0,
        handCount: 0,
        deckCount: 0,
        discardCount: 0,
        cardsDiscarded: 0,
        emotionLevel: 0,
        isSingleton: false,
        staggered: false,
        statuses: {},
        nextSceneStatuses: {},
        ...overrides,
    };
}

/**
 * Execute a validated block list against a deterministic state snapshot.
 *
 * For `effect` assets:
 *   - `state.self` holds `{ stacks, count, removed }`
 *   - `state.target` holds the host actor
 * For `skill_lor` / `skill_lc` assets:
 *   - `state.self` holds the caster actor
 *   - `state.target` holds the target actor
 */
export function executeBlockList(blocks, initialContext = {}) {
    const validated = validateBlockList(blocks || []);
    assertCombatNumericTree(initialContext, 'Block execution input');
    const mode = initialContext.mode === 'skill' ? 'skill' : 'effect';
    if (initialContext.rng !== undefined && !(initialContext.rng instanceof SeededRandom)) {
        throw new TypeError('Block sampling requires a SeededRandom instance.');
    }
    const rngTransaction = createSeededRandomTransaction(initialContext.rng);
    const rng = rngTransaction.rng;
    const defaultCaps = DEFAULT_SQUAD_CAPS[initialContext.system === 'lc' ? 'lc' : 'lor'];
    function clampCap(value, fallback) {
        const number = Number(value ?? fallback);
        return Number.isFinite(number) ? Math.min(MAX_SQUAD_CAP, Math.max(1, Math.trunc(number))) : fallback;
    }
    const allyCap = clampCap(initialContext.allySquadCap, defaultCaps.allies);
    const enemyCap = clampCap(initialContext.enemySquadCap, defaultCaps.enemies);
    const budget = initialContext[EXECUTION_BUDGET] ?? { steps: 0 };
    const startedAt = budget.steps;

    const state = {
        self: mode === 'skill'
            ? defaultActor({ name: '自身', ...deepClone(initialContext.self || {}) })
            : {
                stacks: Number(initialContext.self?.stacks ?? 0),
                count: Number(initialContext.self?.count ?? 0),
                removed: false,
            },
        target: defaultActor({ name: '目标', ...deepClone(initialContext.target || {}) }),
        event: { damage: 0, staggerDamage: 0, rolled: 0, ...deepClone(initialContext.event || {}) },
        die: deepClone(initialContext.die || {}),
        coin: deepClone(initialContext.coin || {}),
        context: deepClone({ ...initialContext.context,
            ...Object.fromEntries(['currentPageName', 'currentPageDice', 'discardedPageDice', 'handPages', 'hand'].filter(key => initialContext[key] !== undefined)
                .map(key => [key, initialContext[key]])) }),
        modifiers: {
            powerDelta: 0,
            nextDiePowerDelta: 0,
            extraRerolls: 0,
            destroyTargetNextDie: false,
            destroyTargetDiceCount: 0,
            destroyTargetCurrentDie: false,
            destroyRemainingDiceTargets: [],
            minDelta: 0, maxDelta: 0,
            allDicePowerDelta: 0, remainingDicePowerDelta: 0,
            addedCounterDice: [],
            appendedPageDice: [],
            counterPersistenceGranted: false,
            basePowerDelta: 0, coinPowerDelta: 0, clashPowerDelta: 0,
            damagePctDelta: 0, extraCoinReuses: 0,
        },
        triggeredStatuses: [],
        discardRequests: [],
    };

    const actorCopies = new Map();
    const actorsById = new Map();
    const handOwner = mode === 'skill' ? state.self : state.target;
    const suppliedHand = state.context.handPages ?? state.context.hand;
    if (!handOwner.handPages && !handOwner.hand && Array.isArray(suppliedHand)) {
        handOwner.handPages = deepClone(suppliedHand);
    }
    const unknownDeck = new WeakSet();
    function register(original, copy) {
        if (original?.deckCount == null && !original?.deck && !original?.discardPile) unknownDeck.add(copy);
        const hand = copy.handPages ?? copy.hand;
        if (Array.isArray(hand)) copy.handCount = hand.length;
        if (original && typeof original === 'object') actorCopies.set(original, copy);
        if (original?.id !== undefined) actorsById.set(String(original.id), copy);
        return copy;
    }
    if (mode === 'skill') register(initialContext.self, state.self);
    register(initialContext.target, state.target);
    function copyActor(original) {
        if (actorCopies.has(original)) return actorCopies.get(original);
        if (original?.id !== undefined && actorsById.has(String(original.id))) return actorsById.get(String(original.id));
        return register(original, defaultActor(deepClone(original)));
    }
    function group(provided, fallback) {
        if (provided !== undefined && !Array.isArray(provided)) throw new TypeError('Actor groups must be arrays.');
        const actors = (provided ?? []).map(original => {
            if (!original || typeof original !== 'object' || Array.isArray(original)) throw new TypeError('Group actor must be an object.');
            return copyActor(original);
        });
        return [...new Set([...actors, fallback])];
    }
    state.allies = group(initialContext.allies, mode === 'skill' ? state.self : state.target);
    state.enemies = group(initialContext.enemies, state.target);

    const trace = [];
    let selectedActor = null;

    function tick() {
        budget.steps += 1;
        if (budget.steps > BLOCK_LIMITS.maxTotalSteps) {
            throw new RangeError(`Block execution exceeded hard step limit (${BLOCK_LIMITS.maxTotalSteps}).`);
        }
    }

    function actorOf(who) {
        if (selectedActor) return selectedActor;
        if (who === 'target') return state.target;
        if (mode === 'skill') return state.self;
        return state.target;
    }

    function sample(pool, count, label) {
        if (!rng || count === 0) return pool.slice(0, count);
        const shuffled = [...pool];
        for (let index = 0; index < count; index++) {
            // The repository's SeededRandom integer API is `int`, not nextInt.
            const selected = rng.int(index, shuffled.length - 1, `Codex:${label}:${index}`);
            [shuffled[index], shuffled[selected]] = [shuffled[selected], shuffled[index]];
        }
        return shuffled.slice(0, count);
    }

    function actorsOf(block) {
        const { who } = block;
        if (['all_allies', 'all_enemies', 'random_allies', 'random_enemies'].includes(who)) {
            const friendly = who.endsWith('_allies');
            const pool = (friendly ? state.allies : state.enemies).filter(actor => actor.hp > 0);
            if (who.startsWith('random_')) {
                const count = Math.min(MAX_SQUAD_CAP, pool.length,
                    Math.max(0, Math.trunc(evaluateSafeExpression(block.targetCount, state))));
                return sample(pool, count, who);
            }
            const anchor = friendly && mode === 'skill' ? state.self : state.target;
            const anchored = pool.includes(anchor);
            const others = pool.filter(actor => actor !== anchor);
            const cap = friendly ? allyCap : enemyCap;
            if (pool.length <= cap) return pool;
            return [...(anchored ? [anchor] : []), ...sample(others, cap - (anchored ? 1 : 0), who)];
        }
        if (who === 'lowest_hp_ally') {
            const living = state.allies.filter(actor => actor.hp > 0);
            return living.length ? [living.reduce((lowest, actor) => actor.hp < lowest.hp ? actor : lowest)] : [];
        }
        return [who === 'target' || mode !== 'skill' ? state.target : state.self];
    }

    function runList(list) {
        for (const block of list) {
            tick();
            runBlock(block);
        }
    }

    function runBlock(block) {
        if (block.who === undefined) return runAtomicBlock(block);
        if (block.statusId && FORBIDDEN_KEYS.has(block.statusId)) throw new TypeError('Disallowed status ID.');
        for (const [index, actor] of actorsOf(block).entries()) {
            if (index > 0) tick(); // Extra group recipients also share the hard budget.
            const previous = selectedActor;
            const traceStart = trace.length;
            selectedActor = actor;
            try { runAtomicBlock(block); }
            finally { selectedActor = previous; }
            for (const entry of trace.slice(traceStart)) {
                entry.actorName ??= actor.name;
                entry.actorId ??= actor.id;
                entry.resolvedWho ??= actor === state.self ? 'self' : actor === state.target ? 'target' : block.who;
            }
        }
    }

    function runAtomicBlock(block) {
        switch (block.op) {
            case 'dealHpDamage': {
                const actor = actorOf(block.who);
                const multiplier = initialContext.system === 'lor' && !['status', 'true'].includes(block.damageType)
                    ? getEffectiveResistanceMultiplier(actor, actor.hpResistances?.[block.damageType] ?? actor.resistances?.[block.damageType] ?? 1)
                    : 1;
                const raw = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state) * multiplier));
                const absorbed = Math.min(actor.shield, raw);
                actor.shield -= absorbed;
                const hpLoss = Math.min(actor.hp, raw - absorbed);
                actor.hp -= hpLoss;
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount: raw,
                    absorbed,
                    hpLoss,
                    hpAfter: actor.hp,
                    text: `${actor.name} 受到 ${raw} 点体力伤害（护盾吸收 ${absorbed}，HP -> ${actor.hp}）`,
                });
                break;
            }
            case 'dealStaggerDamage': {
                const actor = actorOf(block.who);
                const raw = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                if (initialContext.system === 'lor') {
                    Object.assign(actor, applyStaggerDamage(actor, raw).state);
                } else {
                    actor.stagger -= Math.min(actor.stagger, raw);
                }
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount: raw,
                    staggerAfter: actor.stagger,
                    text: `${actor.name} 受到 ${raw} 点混乱伤害（混乱抗性 -> ${actor.stagger}）`,
                });
                break;
            }
            case 'healHp': {
                const actor = actorOf(block.who);
                const raw = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                actor.hp = Math.min(actor.maxHp, actor.hp + raw);
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount: raw,
                    hpAfter: actor.hp,
                    text: `${actor.name} 恢复 ${raw} 点体力（HP -> ${actor.hp}/${actor.maxHp}）`,
                });
                break;
            }
            case 'healStagger': {
                const actor = actorOf(block.who);
                const raw = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                actor.stagger = initialContext.system === 'lor' && actor.staggered === true
                    ? 0 : Math.min(actor.maxStagger, actor.stagger + raw);
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount: raw,
                    staggerAfter: actor.stagger,
                    text: `${actor.name} 恢复 ${raw} 点混乱抗性（混乱 -> ${actor.stagger}/${actor.maxStagger}）`,
                });
                break;
            }
            case 'modifySp': {
                const actor = actorOf(block.who);
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                actor.sp = Math.min(45, Math.max(-45, actor.sp + delta));
                trace.push({
                    op: block.op,
                    who: block.who,
                    delta,
                    spAfter: actor.sp,
                    text: `${actor.name} 理智 ${delta >= 0 ? `+${delta}` : delta}（SP -> ${actor.sp}）`,
                });
                break;
            }
            case 'modifyResource': {
                const actor = actorOf(block.who);
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                actor.resource = Math.min(actor.maxResource, Math.max(0, actor.resource + delta));
                trace.push({
                    op: block.op,
                    who: block.who,
                    delta,
                    resourceAfter: actor.resource,
                    text: `${actor.name} 光芒/资源 ${delta >= 0 ? `+${delta}` : delta}（当前 ${actor.resource}）`,
                });
                break;
            }
            case 'addShield': {
                const actor = actorOf(block.who);
                const amount = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                actor.shield += amount;
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount,
                    shieldAfter: actor.shield,
                    text: `${actor.name} 获得 ${amount} 点护盾（护盾 -> ${actor.shield}）`,
                });
                break;
            }
            case 'drawCards': {
                const actor = actorOf(block.who);
                const requested = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                let amount = requested;
                if (initialContext.system === 'lc') {
                    actor.cardsDrawn += amount;
                    actor.handCount += amount;
                    actor.deckCount = Math.max(0, actor.deckCount - amount);
                } else {
                    amount = drawLorPages(actor, requested, rng, { unknownDeck: unknownDeck.has(actor) });
                }
                trace.push({
                    op: block.op,
                    who: block.who,
                    amount, requested,
                    text: `${actor.name} 抽取 ${amount} 张书页`,
                });
                break;
            }
            case 'addPageToHand': {
                const actor = actorOf(block.who);
                const requested = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                const catalog = actor.lorDeckRules ? actor.skills : state.context.pages ?? actor.skills;
                const page = catalog?.find(item => item.id === block.pageId);
                const amount = insertLorPages(actor, page, requested);
                trace.push({ op: block.op, who: block.who, pageId: block.pageId, amount, requested,
                    text: `${actor.name} 直接置入 ${amount} 张书页（${block.pageId}）` });
                break;
            }
            case 'applyStatus': {
                const actor = actorOf(block.who);
                const statusId = block.statusId || '未命名效果';
                const stacks = Math.max(0, Math.trunc(evaluateSafeExpression(block.stacks, state)));
                const count = Math.max(0, Math.trunc(evaluateSafeExpression(block.count || '0', state)));
                const bucket = block.timing === 'next_scene' ? actor.nextSceneStatuses : actor.statuses;
                const prev = Object.hasOwn(bucket, statusId) ? bucket[statusId] : { stacks: 0, count: 0 };
                bucket[statusId] = {
                    stacks: prev.stacks + stacks,
                    count: prev.count + count,
                };
                const timingLabel = block.timing === 'next_scene' ? '下一幕' : '本幕';
                const countSuffix = count > 0 ? ` / ${count} 次` : '';
                trace.push({
                    op: block.op,
                    who: block.who,
                    timing: block.timing,
                    statusId,
                    stacks,
                    count,
                    text: `${timingLabel}对 ${actor.name} 施加 ${stacks} 层「${statusId}」${countSuffix}`,
                });
                break;
            }
            case 'consumeStatus': {
                const actor = actorOf(block.who);
                const status = Object.hasOwn(actor.statuses, block.statusId) ? actor.statuses[block.statusId] : null;
                const field = block.consumeCount;
                const requested = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                const actual = Math.min(Math.max(0, status?.[field] ?? 0), requested);
                if (status) {
                    status[field] = Math.max(0, (status[field] ?? 0) - actual);
                    if (status[field] <= 0) delete actor.statuses[block.statusId];
                }
                state.event.lastConsumed = actual;
                trace.push({ op: block.op, who: block.who, statusId: block.statusId, field, actual,
                    text: `${actor.name} 消耗「${block.statusId}」${actual} ${field === 'count' ? '次' : '层'}` });
                break;
            }
            case 'scaleStatus': {
                if (block.div === 0) throw new RangeError('scaleStatus denominator cannot be 0.');
                const actor = actorOf(block.who);
                const status = Object.hasOwn(actor.statuses, block.statusId) ? actor.statuses[block.statusId] : null;
                const before = Math.max(0, status?.[block.field] ?? 0);
                const after = Math.max(0, Math[block.round](before * block.mul / block.div));
                if (status) {
                    status[block.field] = after;
                    if (after === 0) delete actor.statuses[block.statusId];
                }
                trace.push({ op: block.op, who: block.who, statusId: block.statusId, before, after,
                    text: `${actor.name} 的「${block.statusId}」${before} → ${after}` });
                break;
            }
            case 'triggerStatusNow': {
                const actor = actorOf(block.who);
                const times = Math.min(BLOCK_LIMITS.maxLoopIterations,
                    Math.max(0, Math.trunc(evaluateSafeExpression(block.times, state))));
                const request = { who: block.who, actorName: actor.name, statusId: block.statusId, times };
                state.triggeredStatuses.push(request);
                trace.push({ op: block.op, ...request, text: `立即结算 ${actor.name} 的「${block.statusId}」×${times}` });
                const definitions = initialContext.statusDefinitions;
                const definition = definitions && Object.hasOwn(definitions, block.statusId) ? definitions[block.statusId] : null;
                if (!definition) break;
                const effect = validateCodexAsset(definition);
                if (effect.kind !== 'effect') throw new TypeError('Status definition must be an effect asset.');
                const effectBlocks = effect.execute.length ? effect.execute : effect.setup.onRoundEnd ?? [];
                for (let i = 0; i < times; i++) {
                    const status = Object.hasOwn(actor.statuses, block.statusId) ? actor.statuses[block.statusId] : null;
                    if (!status) break;
                    const result = executeBlockList(effectBlocks, { mode: 'effect', system: effect.system,
                        self: status, target: actor, event: state.event, statusDefinitions: definitions,
                        rng, allySquadCap: effect.allySquadCap, enemySquadCap: effect.enemySquadCap,
                        context: state.context,
                        [EXECUTION_BUDGET]: budget });
                    Object.assign(actor, result.state.target);
                    if (result.state.self.removed) delete actor.statuses[block.statusId];
                    else if (Object.hasOwn(actor.statuses, block.statusId)) {
                        actor.statuses[block.statusId] = { ...status, stacks: result.state.self.stacks, count: result.state.self.count };
                    }
                    Object.assign(state.event, result.state.event);
                    state.triggeredStatuses.push(...result.state.triggeredStatuses);
                    state.discardRequests.push(...result.state.discardRequests);
                    for (const [key, value] of Object.entries(result.state.modifiers)) {
                        if (Array.isArray(value)) state.modifiers[key].push(...value);
                        else if (typeof value === 'boolean') state.modifiers[key] ||= value;
                        else state.modifiers[key] += value;
                    }
                    state.modifiers.extraCoinReuses = Math.min(BLOCK_LIMITS.maxLoopIterations, state.modifiers.extraCoinReuses);
                    if (state.modifiers.addedCounterDice.length > BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Too many added counter dice.');
                    trace.push(...result.trace.map(entry => ({ ...entry, who: block.who,
                        resolvedWho: actor === state.self ? 'self' : actor === state.target ? 'target' : block.who })));
                }
                break;
            }
            case 'discardCards': {
                const actor = actorOf(block.who);
                const requested = Math.max(0, Math.trunc(evaluateSafeExpression(block.amount, state)));
                const handKey = Array.isArray(actor.handPages) ? 'handPages' : Array.isArray(actor.hand) ? 'hand' : null;
                const hand = handKey ? actor[handKey] : null;
                const pageName = state.context.currentPageName ?? state.context.currentPage?.name ?? state.event.pageName;
                let selected = [];
                if (hand) {
                    let candidates = hand.map((page, index) => ({ page, index }));
                    if (block.strategy === 'same_name') candidates = candidates.filter(({ page }) => typeof pageName === 'string' && page?.name === pageName);
                    else if (block.strategy === 'lowest_cost' || block.strategy === 'highest_cost') {
                        const sign = block.strategy === 'lowest_cost' ? 1 : -1;
                        candidates.sort((a, b) => sign * ((Number(a.page?.cost) || 0) - (Number(b.page?.cost) || 0)) || a.index - b.index);
                    }
                    const count = Math.min(requested, candidates.length);
                    selected = block.strategy === 'random' ? sample(candidates, count, 'discardCards') : candidates.slice(0, count);
                }
                const actual = hand ? selected.length : block.strategy === 'same_name' ? 0 : Math.min(Math.max(0, actor.handCount), requested);
                if (hand) {
                    const removed = new Set(selected.map(entry => entry.index));
                    actor[handKey ?? 'handPages'] = hand.filter((_, index) => !removed.has(index));
                    actor.handCount = hand.length - actual;
                } else actor.handCount -= actual;
                actor.cardsDiscarded += actual;
                if (block.destination === 'deck_bottom') {
                    actor.deckCount += actual;
                    if (Array.isArray(actor.deck)) actor.deck.push(...selected.map(entry => deepClone(entry.page)));
                } else {
                    actor.discardCount += actual;
                    if (Array.isArray(actor.discardPile)) actor.discardPile.push(...selected.map(entry => deepClone(entry.page)));
                }
                if (actor.lorDeckRules) syncLorPiles(actor);
                const request = { who: block.who, actorName: actor.name, amount: actual, strategy: block.strategy, destination: block.destination };
                state.discardRequests.push(request);
                state.event.lastDiscarded = { ...request, matched: actual > 0,
                    ...(hand ? { dice: selected.flatMap(entry => Array.isArray(entry.page?.dice) ? deepClone(entry.page.dice) : []),
                        pageIds: selected.map(entry => entry.page?.id ?? '') } : actual === 0 ? { dice: [] } : {}) };
                trace.push({ op: block.op, ...request, text: `${actor.name} 移出 ${actual} 张手牌（${block.strategy} → ${block.destination}）` });
                break;
            }
            case 'modifyDieBounds': {
                const minDelta = Math.trunc(evaluateSafeExpression(block.minDelta, state));
                const maxDelta = Math.trunc(evaluateSafeExpression(block.maxDelta, state));
                state.modifiers.minDelta += minDelta;
                state.modifiers.maxDelta += maxDelta;
                trace.push({ op: block.op, minDelta, maxDelta, text: `当前骰子下限 ${minDelta >= 0 ? '+' : ''}${minDelta}，上限 ${maxDelta >= 0 ? '+' : ''}${maxDelta}` });
                break;
            }
            case 'modifyAllDicePower':
            case 'modifyRemainingDicePower':
            case 'modifyBasePower':
            case 'modifyCoinPower':
            case 'modifyClashPower':
            case 'modifyDamagePct': {
                const fields = { modifyAllDicePower: 'allDicePowerDelta', modifyRemainingDicePower: 'remainingDicePowerDelta',
                    modifyBasePower: 'basePowerDelta', modifyCoinPower: 'coinPowerDelta', modifyClashPower: 'clashPowerDelta',
                    modifyDamagePct: 'damagePctDelta' };
                const delta = Math.trunc(evaluateSafeExpression(block.op === 'modifyDamagePct' ? block.percent : block.amount, state));
                state.modifiers[fields[block.op]] += delta;
                const labels = { modifyAllDicePower: '本页所有骰子威力', modifyRemainingDicePower: '后续骰子威力',
                    modifyBasePower: '基础威力', modifyCoinPower: '硬币威力', modifyClashPower: '拼点威力', modifyDamagePct: '伤害百分比' };
                trace.push({ op: block.op, delta, text: `${labels[block.op]} ${delta >= 0 ? '+' : ''}${delta}${block.op === 'modifyDamagePct' ? '%' : ''}` });
                break;
            }
            case 'reuseCoin': {
                const requested = Math.max(0, Math.trunc(evaluateSafeExpression(block.times, state)));
                const actual = Math.min(requested, BLOCK_LIMITS.maxLoopIterations - state.modifiers.extraCoinReuses);
                state.modifiers.extraCoinReuses += actual;
                trace.push({ op: block.op, times: actual, text: `追加硬币再投 ${actual} 次` });
                break;
            }
            case 'setCounterPersistence': {
                const actor = actorOf(block.who);
                actor.persistCounterDiceThisScene = true;
                state.modifiers.counterPersistenceGranted = true;
                trace.push({ op: block.op, who: block.who,
                    text: `${actor.name} 本幕获得「古老规则」：反击骰子不因破碎以外的效果消耗` });
                break;
            }
            case 'appendPageDie': {
                const min = Math.max(0, Math.trunc(evaluateSafeExpression(block.min, state)));
                const max = Math.max(min, Math.trunc(evaluateSafeExpression(block.max, state)));
                const die = { category: block.category, dieType: block.dieType, min, max,
                    reusable: block.category === 'counter' || block.dieType === 'evade', hooks: {} };
                appendDie(die, block.op);
                break;
            }
            case 'appendDiscardedPageDice': {
                const last = state.event.lastDiscarded;
                if (last?.amount === 0 || last?.matched === false) {
                    trace.push({ op: block.op, count: 0, text: '未命中弃置书页，不追加骰子' });
                    break;
                }
                const source = Array.isArray(last?.dice) ? last.dice : Array.isArray(state.context.discardedPageDice)
                    ? state.context.discardedPageDice : state.context.currentPageDice;
                const limit = String(block.maxDice ?? '').trim() === '' ? MAX_APPENDED_PAGE_DICE
                    : Math.min(MAX_APPENDED_PAGE_DICE, Math.max(0, Math.trunc(evaluateSafeExpression(block.maxDice, state))));
                for (const raw of (Array.isArray(source) ? source : []).slice(0, limit)) {
                    // Clones intentionally keep no source hooks: self-copy and
                    // recursive discard chains cannot travel with a cloned die.
                    const [die] = validateCodexAsset({ kind: 'skill_lor', id: 'discarded.clone', name: 'discarded.clone',
                        dice: [{ ...raw, hooks: {} }] }).dice;
                    if (!appendDie(die, block.op)) break;
                }
                break;
            }
            case 'destroyTargetCurrentDie': {
                state.modifiers.destroyTargetCurrentDie = true;
                trace.push({ op: block.op, text: '立即破坏对方当前骰子并中断其重投与命中' });
                break;
            }
            case 'destroyRemainingDice': {
                state.modifiers.destroyRemainingDiceTargets.push(block.who);
                trace.push({ op: block.op, who: block.who, text: `破坏${block.who === 'self' ? '自身' : '对方'}当前书页全部剩余骰子` });
                break;
            }
            case 'addCounterDie': {
                if (state.modifiers.addedCounterDice.length >= BLOCK_LIMITS.maxLoopIterations) throw new RangeError('Too many added counter dice.');
                const min = Math.max(0, Math.trunc(evaluateSafeExpression(block.min, state)));
                const max = Math.max(min, Math.trunc(evaluateSafeExpression(block.max, state)));
                const die = { category: 'counter', dieType: block.dieType, min, max, reusable: true };
                state.modifiers.addedCounterDice.push(die);
                trace.push({ op: block.op, die, text: `追加待机反击骰子 ${block.dieType} [${min}-${max}]` });
                break;
            }
            case 'setSelfStacks': {
                const next = Math.max(0, Math.trunc(evaluateSafeExpression(block.expr, state)));
                const before = state.self.stacks ?? 0;
                state.self.stacks = next;
                if (next <= 0) state.self.removed = true;
                trace.push({
                    op: block.op,
                    before,
                    after: next,
                    text: `自身层数 ${before} -> ${next}${next <= 0 ? '（已归零移除）' : ''}`,
                });
                break;
            }
            case 'addSelfStacks': {
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                const before = state.self.stacks ?? 0;
                const next = Math.max(0, before + delta);
                state.self.stacks = next;
                if (next <= 0) state.self.removed = true;
                trace.push({
                    op: block.op,
                    before,
                    delta,
                    after: next,
                    text: `自身层数 ${before} ${delta >= 0 ? `+${delta}` : delta} -> ${next}`,
                });
                break;
            }
            case 'scaleSelfStacks': {
                const before = state.self.stacks ?? 0;
                if (block.div === 0) throw new RangeError('scaleSelfStacks denominator cannot be 0.');
                const raw = (before * block.mul) / block.div;
                const rounder = block.round === 'floor' ? Math.floor : block.round === 'round' ? Math.round : Math.ceil;
                const next = Math.max(0, rounder(raw));
                state.self.stacks = next;
                if (next <= 0) state.self.removed = true;
                trace.push({
                    op: block.op,
                    before,
                    after: next,
                    text: `自身层数缩放 ${before} × ${block.mul}/${block.div} (${block.round}) -> ${next}`,
                });
                break;
            }
            case 'addSelfCount': {
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                const before = state.self.count ?? 0;
                const next = Math.max(0, before + delta);
                state.self.count = next;
                if (next <= 0) state.self.removed = true;
                trace.push({
                    op: block.op,
                    before,
                    delta,
                    after: next,
                    text: `自身次数 ${before} ${delta >= 0 ? `+${delta}` : delta} -> ${next}${next <= 0 ? '（耗尽移除）' : ''}`,
                });
                break;
            }
            case 'removeSelf': {
                state.self.stacks = 0;
                state.self.count = 0;
                state.self.removed = true;
                trace.push({
                    op: block.op,
                    text: '移除自身效果',
                });
                break;
            }
            case 'modifyPower': {
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                state.modifiers.powerDelta += delta;
                trace.push({
                    op: block.op,
                    delta,
                    powerDelta: state.modifiers.powerDelta,
                    text: `当前骰子/硬币威力 ${delta >= 0 ? `+${delta}` : delta}（累计 ${state.modifiers.powerDelta >= 0 ? `+${state.modifiers.powerDelta}` : state.modifiers.powerDelta}）`,
                });
                break;
            }
            case 'modifyNextDiePower': {
                const delta = Math.trunc(evaluateSafeExpression(block.amount, state));
                state.modifiers.nextDiePowerDelta += delta;
                trace.push({
                    op: block.op,
                    delta,
                    text: `下一颗骰子威力 ${delta >= 0 ? `+${delta}` : delta}`,
                });
                break;
            }
            case 'rerollCurrentDie': {
                const times = Math.max(0, Math.trunc(evaluateSafeExpression(block.times, state)));
                state.modifiers.extraRerolls += times;
                trace.push({
                    op: block.op,
                    times,
                    extraRerolls: state.modifiers.extraRerolls,
                    text: `追加重投当前骰子 +${times} 次（总追加 ${state.modifiers.extraRerolls} 次）`,
                });
                break;
            }
            case 'destroyTargetNextDie': {
                state.modifiers.destroyTargetNextDie = true;
                const count = Math.max(0, Math.trunc(evaluateSafeExpression(block.count, state)));
                state.modifiers.destroyTargetDiceCount += count;
                trace.push({
                    op: block.op,
                    count,
                    text: `摧毁目标接下来 ${count} 颗骰子`,
                });
                break;
            }
            case 'if': {
                const cond = evaluateSafeExpression(block.condition, state) !== 0;
                trace.push({
                    op: block.op,
                    condition: block.condition,
                    matched: cond,
                    text: `条件 (${block.condition}) => ${cond ? '成立' : '不成立'}`,
                });
                if (cond) {
                    runList(block.body || []);
                } else if (Array.isArray(block.elseBody) && block.elseBody.length > 0) {
                    runList(block.elseBody);
                }
                break;
            }
            case 'repeat': {
                const rawTimes = Math.max(0, Math.trunc(evaluateSafeExpression(block.times, state)));
                const times = Math.min(rawTimes, BLOCK_LIMITS.maxLoopIterations);
                trace.push({
                    op: block.op,
                    times,
                    text: `开始定次循环 ${times} 次`,
                });
                for (let i = 0; i < times; i++) {
                    runList(block.body || []);
                }
                break;
            }
            case 'while': {
                const cap = Math.min(
                    Math.max(1, Math.trunc(Number(block.maxIterations ?? BLOCK_LIMITS.maxLoopIterations))),
                    BLOCK_LIMITS.maxLoopIterations,
                );
                let iter = 0;
                while (iter < cap && evaluateSafeExpression(block.condition, state) !== 0) {
                    iter += 1;
                    trace.push({
                        op: block.op,
                        iteration: iter,
                        condition: block.condition,
                        text: `条件循环第 ${iter} 次 (${block.condition} 成立)`,
                    });
                    runList(block.body || []);
                }
                break;
            }
            default:
                throw new Error(`Unsupported block op: ${block.op}`);
        }
    }

    function appendDie(die, op) {
        const initialCount = Array.isArray(state.context.currentPageDice) ? state.context.currentPageDice.length : 0;
        const capacity = Math.max(0, MAX_APPENDED_PAGE_DICE - initialCount);
        if ((budget.appendedDice ?? 0) >= capacity) {
            trace.push({ op, capped: true, text: '当前书页骰子总数已达 8 颗上限' });
            return false;
        }
        budget.appendedDice = (budget.appendedDice ?? 0) + 1;
        state.modifiers.appendedPageDice.push(die);
        trace.push({ op, die, text: `在书页末尾追加 ${die.category} 骰子 ${die.dieType} [${die.min}-${die.max}]` });
        return true;
    }

    runList(validated);
    assertCombatNumericTree(state, 'Block execution result');
    rngTransaction.commit();
    return {
        state,
        trace,
        steps: budget.steps - startedAt,
    };
}

/**
 * Evaluate an `effect` asset for a specific lifecycle or trigger event.
 */
export function runEffectAsset(asset, {
    phase = 'trigger',
    hook = 'onRoundEnd',
    event = 'onRollOffenseDie',
    self = { stacks: 0, count: 0 },
    target = {},
    eventPayload = {},
    allies, enemies, rng,
    allySquadCap = asset?.allySquadCap,
    enemySquadCap = asset?.enemySquadCap,
    statusDefinitions,
} = {}) {
    const executionContext = { system: asset?.system, allies, enemies, rng, allySquadCap, enemySquadCap, statusDefinitions };
    if (phase === 'setup') {
        const blocks = asset?.setup?.[hook] || [];
        return executeBlockList(blocks, {
            ...executionContext,
            mode: 'effect',
            self,
            target,
            event: eventPayload,
        });
    }
    if (!asset?.trigger || asset.trigger.event !== event) {
        return {
            triggered: false,
            state: { self: { ...self, removed: false }, target: defaultActor(target) },
            trace: [],
            steps: 0,
        };
    }
    const condition = String(asset.trigger.condition || '').trim();
    if (condition) {
        const matched = evaluateSafeExpression(condition, { self, target, event: eventPayload }) !== 0;
        if (!matched) {
            return {
                triggered: false,
                state: { self: { ...self, removed: false }, target: defaultActor(target) },
                trace: [{ op: 'trigger', text: `触发条件 (${condition}) 未满足` }],
                steps: 0,
            };
        }
    }
    const result = executeBlockList(asset.execute || [], {
        ...executionContext,
        mode: 'effect',
        self,
        target,
        event: eventPayload,
    });
    return {
        triggered: true,
        ...result,
    };
}
