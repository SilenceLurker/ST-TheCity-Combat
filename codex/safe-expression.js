export const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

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
