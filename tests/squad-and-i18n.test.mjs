import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SQUAD_CAP, DEFAULT_SQUAD_CAPS, ACTOR_TARGETS, BLOCK_CATALOG, CITY_TIERS, ASSET_KINDS,
    ASSET_LICENSES, CARD_ROLES, LOR_PAGE_KEYWORDS, LOR_DIE_CATEGORIES, LOR_DIE_TYPES, LOR_RANGES,
    LC_SIN_AFFINITIES, LC_COIN_KINDS, SETUP_HOOKS, TRIGGER_EVENTS,
    validateCodexAsset, validateBlockList, createDefaultBlock } from '../codex/block-schema.js';
import { executeBlockList, runEffectAsset } from '../codex/block-executor.js';
import { evaluateAssetPowerBudget } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { serializeAssetToWorldInfoEntry, parseWorldInfoEntryToAsset } from '../codex/worldinfo-adapter.js';
import { SeededRandom } from '../engine/random.js';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, normalizeLocale, createI18n, registerLocale,
    getLocale, setLocale, t } from '../i18n/index.js';
import zhCN from '../i18n/locales/zh-CN.js';
import enUS from '../i18n/locales/en-US.js';

const actor = (id, extra = {}) => ({ id, name: id, hp: 100, maxHp: 100, ...extra });
const team = (prefix, count) => Array.from({ length: count }, (_, index) => actor(`${prefix}${index}`));
const clone = value => JSON.parse(JSON.stringify(value));
const shield = (who, targetCount = '2') => ({ op: 'addShield', who, amount: '1', targetCount });
const selectedIds = result => result.trace.filter(entry => entry.op === 'addShield').map(entry => entry.actorId);
const run = (blocks, extra = {}) => executeBlockList(blocks, { mode: 'skill', self: actor('self'), target: actor('target'), ...extra });
const budget = (block, extra = {}) => evaluateAssetPowerBudget({ kind: 'effect', system: 'lor', execute: [block], ...extra });

test('squad constants are frozen and assets fill system-specific defaults without changing actor templates', () => {
    assert.equal(MAX_SQUAD_CAP, 7);
    assert.deepEqual(DEFAULT_SQUAD_CAPS, { lor: { allies: 5, enemies: 5 }, lc: { allies: 7, enemies: 6 } });
    assert.ok(Object.isFrozen(DEFAULT_SQUAD_CAPS));
    for (const entry of Object.values(DEFAULT_SQUAD_CAPS)) assert.ok(Object.isFrozen(entry));
    for (const [kind, system, expected] of [
        ['effect', 'lor', [5, 5]], ['effect', 'lc', [7, 6]], ['skill_lor', undefined, [5, 5]], ['skill_lc', undefined, [7, 6]],
    ]) {
        const asset = validateCodexAsset({ id: 'test', name: 'test', kind, system });
        assert.deepEqual([asset.allySquadCap, asset.enemySquadCap], expected);
    }
    const template = validateCodexAsset({ id: 'actor', name: 'actor', kind: 'actor' });
    assert.equal(Object.hasOwn(template, 'allySquadCap'), false);
});

test('explicit 1..7 caps round trip while malformed asset caps fail validation', () => {
    for (const kind of ['effect', 'skill_lor', 'skill_lc']) {
        const asset = validateCodexAsset({ kind, id: kind, name: kind, allySquadCap: 7, enemySquadCap: 1 });
        assert.deepEqual(parseWorldInfoEntryToAsset(serializeAssetToWorldInfoEntry(asset)), asset);
        for (const cap of [0, 8, -1, 1.5, '7', null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(() => validateCodexAsset({ ...asset, allySquadCap: cap }));
            assert.throws(() => validateCodexAsset({ ...asset, enemySquadCap: cap }));
        }
    }
});

test('actor blocks receive targetCount defaults and random factions except explicitly single-target primitives', () => {
    for (const spec of BLOCK_CATALOG) {
        const hasWho = spec.fields.some(field => field.key === 'who');
        const counts = spec.fields.filter(field => field.key === 'targetCount');
        assert.equal(counts.length, hasWho ? 1 : 0);
        if (!hasWho) continue;
        assert.deepEqual(counts[0], { key: 'targetCount', label: 'targetCount', type: 'expr', default: '2' });
        assert.equal(validateBlockList([{ op: spec.op }])[0].targetCount, '2');
        for (const who of ['random_allies', 'random_enemies']) {
            if (['setCounterPersistence', 'destroyRemainingDice', 'modifyPageCost', 'setMinSpeedDieInfinite'].includes(spec.op)) {
                assert.throws(() => validateBlockList([{ op: spec.op, who }]));
                continue;
            }
            assert.equal(validateBlockList([{ op: spec.op, who, targetCount: '3' }])[0].who, who);
        }
        assert.equal(createDefaultBlock(spec.op).targetCount, '2');
    }
    // Non-random scopes ignore even an invalid count expression.
    assert.equal(run([shield('self', 'this is not an expression')]).state.self.shield, 1);
});

test('LoR large ally groups affect five living actors and always retain a late self anchor', () => {
    const allies = team('ally', 12);
    const self = allies[11];
    allies[0].hp = 0;
    const before = clone(allies);
    const result = run([shield('all_allies')], { self, allies });
    assert.deepEqual(selectedIds(result), ['ally11', 'ally1', 'ally2', 'ally3', 'ally4']);
    assert.equal(result.state.allies.length, 12);
    assert.equal(result.state.allies.filter(ally => ally.shield > 0).length, 5);
    assert.equal(result.state.self.shield, 1);
    assert.deepEqual(allies, before);
});

test('LC defaults and 7v7 overrides cap allies/enemies independently', () => {
    const allies = team('ally', 12);
    const enemies = team('enemy', 12);
    const input = { self: allies[11], target: enemies[11], allies, enemies };
    const lc = run([shield('all_allies'), shield('all_enemies')], { ...input, system: 'lc' });
    assert.equal(lc.trace.filter(entry => entry.who === 'all_allies').length, 7);
    assert.equal(lc.trace.filter(entry => entry.who === 'all_enemies').length, 6);
    assert.equal(lc.state.self.shield, 1);
    assert.equal(lc.state.target.shield, 1);
    const seven = run([shield('all_allies'), shield('all_enemies')], { ...input, allySquadCap: 7, enemySquadCap: 7 });
    assert.equal(seven.trace.length, 14);
    const clamped = run([shield('all_allies'), shield('all_enemies')], { ...input, allySquadCap: 99, enemySquadCap: -3 });
    assert.equal(clamped.trace.filter(entry => entry.who === 'all_allies').length, 7);
    assert.deepEqual(clamped.trace.filter(entry => entry.who === 'all_enemies').map(entry => entry.actorId), ['enemy11']);
});

test('all-target sampling retains its anchor and replays with the same seed', () => {
    const allies = team('ally', 12);
    const rngA = new SeededRandom('squad-anchor');
    const rngB = new SeededRandom('squad-anchor');
    const input = { allies, self: allies[11] };
    const a = run([shield('all_allies')], { ...input, rng: rngA });
    const b = run([shield('all_allies')], { ...input, rng: rngB });
    assert.deepEqual(a, b);
    assert.equal(selectedIds(a)[0], 'ally11');
    assert.equal(new Set(selectedIds(a)).size, 5);
    assert.deepEqual(rngA.draws, rngB.draws);
    assert.equal(rngA.drawCount, 4);
    const smallRng = new SeededRandom('no-truncation');
    run([shield('all_allies')], { self: allies[0], allies: allies.slice(0, 3), rng: smallRng });
    assert.equal(smallRng.drawCount, 0);
});

test('random enemies select exactly three unique living targets and replay both result and cursor', () => {
    const enemies = team('enemy', 10);
    enemies[2].hp = 0;
    enemies[7].hp = 0;
    const input = { enemies, target: enemies[9] };
    const rngA = new SeededRandom('seed-1');
    const rngB = new SeededRandom('seed-1');
    const a = run([shield('random_enemies', '3')], { ...input, rng: rngA });
    const b = run([shield('random_enemies', '3')], { ...input, rng: rngB });
    assert.deepEqual(a, b);
    assert.equal(selectedIds(a).length, 3);
    assert.equal(new Set(selectedIds(a)).size, 3);
    assert.ok(selectedIds(a).every(id => !['enemy2', 'enemy7'].includes(id)));
    assert.deepEqual(rngA.snapshot(), rngB.snapshot());
    assert.equal(rngA.drawCount, 3);
    assert.deepEqual(selectedIds(run([shield('random_enemies', '3')], input)), ['enemy0', 'enemy1', 'enemy3']);
});

test('random count follows the runtime 0..7 bound even on larger battlefields or smaller squad caps', () => {
    const allies = team('ally', 50);
    const input = { self: allies[49], allies, allySquadCap: 1 };
    assert.equal(run([shield('random_allies', '99')], input).trace.length, 7);
    assert.equal(run([shield('random_allies', '3.9')], input).trace.length, 3);
    const rng = new SeededRandom('no-targets');
    assert.equal(run([shield('random_allies', '-5')], { ...input, rng }).trace.length, 0);
    assert.equal(rng.drawCount, 0);
    assert.equal(run([shield('random_allies', 'self.handCount + 1')], { ...input, self: { ...allies[49], handCount: 1 } }).trace.length, 2);
    const dead = team('dead', 3).map(member => ({ ...member, hp: 0 }));
    assert.equal(run([shield('random_enemies', '7')], { target: dead[0], enemies: dead, rng }).trace.length, 0);
});

test('duplicate IDs/references do not bias sampling and dead anchors are not reintroduced', () => {
    const enemies = team('enemy', 3);
    const result = run([shield('random_enemies', '7')], { target: enemies[0], enemies: [
        enemies[0], { ...enemies[0] }, enemies[1], enemies[1], enemies[2],
    ] });
    assert.deepEqual(selectedIds(result), ['enemy0', 'enemy1', 'enemy2']);
    const all = run([shield('all_allies')], { self: actor('dead-self', { hp: 0 }), allies: team('alive', 12) });
    assert.deepEqual(selectedIds(all), ['alive0', 'alive1', 'alive2', 'alive3', 'alive4']);
    assert.equal(all.state.self.shield, 0);
});

test('failed blocks roll back sampled RNG draws and do not mutate any supplied actor', () => {
    const enemies = team('enemy', 10);
    const rng = new SeededRandom('failed-sampling');
    rng.next('prior-success');
    const cursor = rng.snapshot();
    const draws = clone(rng.draws);
    const before = clone(enemies);
    assert.throws(() => run([shield('random_enemies', '3'), { op: 'healHp', amount: '1 / 0' }],
        { target: enemies[9], enemies, rng }), /Division by zero/);
    assert.deepEqual(rng.snapshot(), cursor);
    assert.deepEqual(rng.draws, draws);
    assert.deepEqual(enemies, before);
    assert.throws(() => run([shield('random_enemies')], { enemies, rng: { int: () => 0 } }), /SeededRandom/);
});

test('effect wrapper forwards its system, caps, groups and deterministic RNG', () => {
    const effect = validateCodexAsset({ kind: 'effect', system: 'lc', id: 'squad-buff', name: 'squad-buff',
        allySquadCap: 7, enemySquadCap: 7, setup: { onRoundEnd: [shield('all_allies')] } });
    const allies = team('ally', 12);
    const result = runEffectAsset(effect, { phase: 'setup', target: allies[11], allies, rng: new SeededRandom('effect-squad') });
    assert.equal(result.trace.length, 7);
    assert.equal(result.trace[0].actorId, 'ally11');
    assert.equal(result.state.target.shield, 1);
});

test('nested effect sampling still rolls back with its failing parent execution', () => {
    const rng = new SeededRandom('nested-sampling');
    const cursor = rng.snapshot();
    const burst = { kind: 'effect', id: 'burst', name: 'burst', execute: [shield('random_enemies', '1')] };
    assert.throws(() => run([{ op: 'triggerStatusNow', statusId: 'burst', who: 'target' },
        { op: 'modifyResource', amount: '1 / 0' }], { target: actor('host', { statuses: { burst: { stacks: 1 } } }),
        statusDefinitions: { burst }, rng }), /Division by zero/);
    assert.deepEqual(rng.snapshot(), cursor);
    assert.equal(rng.draws.length, 0);
});

test('all-target budgets use 2/3 of each side cap with readable scope metadata', () => {
    const base = { op: 'dealHpDamage', who: 'target', amount: '30' };
    const single = budget(base).score;
    assert.equal(single, 33);
    const five = budget({ ...base, who: 'all_allies' });
    const seven = budget({ ...base, who: 'all_allies' }, { allySquadCap: 7, enemySquadCap: 7 });
    assert.equal(five.score, 110);
    assert.equal(seven.score, 154);
    assert.equal(five.usesSquadAllTarget, true);
    assert.match(five.squadScopeNotice, /5v5.*2\/3/);
    assert.match(seven.squadScopeNotice, /7v7/);
    assert.equal(budget({ ...base, who: 'all_enemies' }, { system: 'lc' }).score, single * 4);
    assert.equal(budget({ ...base, who: 'all_allies' }, { system: 'lc' }).score, single * 14 / 3);
    assert.equal(budget({ ...base, who: 'all_allies' }, { allySquadCap: 1 }).score, single);
});

test('random budgets use rounded targetCount clamped to the side cap without squad-wide notices', () => {
    const block = { op: 'dealHpDamage', who: 'random_allies', amount: '30', targetCount: '3' };
    const result = budget(block);
    assert.equal(result.score, 99);
    assert.equal(result.usesSquadAllTarget, false);
    assert.equal(result.squadScopeNotice, '');
    assert.equal(budget({ ...block, targetCount: '3.6' }).score, 132);
    assert.equal(budget({ ...block, targetCount: '99' }).score, 165);
    assert.equal(budget({ ...block, targetCount: '-3' }).score, 33);
    assert.equal(budget({ ...block, targetCount: 'event.unknown' }).score, 66);
    assert.equal(budget({ ...block, who: 'random_enemies', targetCount: '99' }, { system: 'lc' }).score, 198);
    assert.equal(evaluateAssetPowerBudget(null).usesSquadAllTarget, false);
});

test('squad cap scoring reaches nested control branches, page hooks, coin hooks and metadata', () => {
    const nested = { op: 'if', condition: '0', elseBody: [{ op: 'repeat', times: '2', body: [shield('all_allies')] }] };
    const effectFive = budget(nested);
    const effectSeven = budget(nested, { allySquadCap: 7, enemySquadCap: 7 });
    assert.ok(effectSeven.score > effectFive.score);
    assert.equal(effectFive.usesSquadAllTarget, true); // Possible branches count even when not presently taken.
    const damage = { op: 'dealHpDamage', who: 'all_enemies', amount: '30' };
    const page = { kind: 'skill_lor', onDiscard: [damage] };
    const skill = { kind: 'skill_lc', system: 'lc', coins: [{ onHit: [damage] }] };
    assert.ok(evaluateAssetPowerBudget({ ...page, enemySquadCap: 7 }).score > evaluateAssetPowerBudget(page).score);
    assert.ok(evaluateAssetPowerBudget({ ...skill, enemySquadCap: 7 }).score > evaluateAssetPowerBudget({ ...skill, enemySquadCap: 1 }).score);
    assert.equal(evaluateAssetPowerBudget(skill).usesSquadAllTarget, true);
});

test('random-scope budgets preserve the existing ally/enemy polarity for healing, buffs and SP', () => {
    assert.ok(budget({ op: 'healHp', who: 'random_allies', amount: '10' }).score > 0);
    assert.equal(budget({ op: 'healHp', who: 'random_enemies', amount: '10' }).score, 0);
    assert.ok(budget({ op: 'applyStatus', who: 'random_allies', statusId: '强壮', stacks: '2' }).score > 0);
    assert.equal(budget({ op: 'applyStatus', who: 'random_enemies', statusId: '强壮', stacks: '2' }).score, 0);
    assert.ok(budget({ op: 'modifySp', who: 'random_allies', amount: '10' }).score > 0);
    assert.ok(budget({ op: 'modifySp', who: 'random_enemies', amount: '-10' }).score > 0);
});

test('every built-in player preset stays below exile after the new squad pricing', () => {
    for (const raw of BUILTIN_CODEX_PRESETS) {
        const asset = validateCodexAsset(raw);
        if (asset.cardRole === 'boss_gimmick') continue;
        assert.notEqual(evaluateAssetPowerBudget(asset).exiledToOutskirts, true, asset.id);
    }
});

test('built-in dictionaries have identical non-empty keys and are immutable', () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
    assert.ok(Object.isFrozen(zhCN));
    assert.ok(Object.isFrozen(enUS));
    for (const dictionary of [zhCN, enUS]) {
        for (const [key, value] of Object.entries(dictionary)) {
            assert.equal(typeof value, 'string', key);
            assert.ok(value.trim().length > 0, key);
        }
    }
});

test('both languages directly cover every schema constant, operation, field, option and hook', () => {
    const keys = new Set(['app.name', 'budget.squad_scope_notice', 'budget.dynamic_cost_hint', 'designer.save', 'designer.run_sandbox']);
    for (const kind of Object.values(ASSET_KINDS)) keys.add(`app.asset.${kind}`);
    for (const mode of ['lor', 'lc', 'dnd', 'standalone', 'amily2_bus', 'worldinfo', 'memory']) keys.add(`modes.${mode}`);
    for (const spec of BLOCK_CATALOG) {
        keys.add(`blocks.ops.${spec.op}`);
        for (const field of spec.fields) {
            keys.add(`blocks.fields.${field.key}`);
            for (const option of field.options ?? []) keys.add(`blocks.options.${option}`);
        }
    }
    for (const who of ACTOR_TARGETS) keys.add(`blocks.options.${who}`);
    for (const keyword of LOR_PAGE_KEYWORDS) keys.add(`keywords.${keyword}`);
    for (const [namespace, entries] of [
        ['tiers', CITY_TIERS], ['roles', CARD_ROLES], ['licenses', ASSET_LICENSES],
        ['dice', LOR_DIE_CATEGORIES], ['dice', LOR_DIE_TYPES], ['ranges', LOR_RANGES],
        ['sins', LC_SIN_AFFINITIES], ['coins', LC_COIN_KINDS], ['hooks', SETUP_HOOKS], ['hooks', TRIGGER_EVENTS],
    ]) for (const entry of entries) keys.add(`${namespace}.${entry.id}`);
    for (const hook of ['onRoll', 'onClashDraw', 'onDiscard', 'onOneSided', 'onBeforeAttack']) keys.add(`hooks.${hook}`);
    for (const [code, dictionary] of [['zh-CN', zhCN], ['en-US', enUS]]) {
        const i18n = createI18n({ locale: code });
        for (const key of keys) {
            assert.ok(Object.hasOwn(dictionary, key), `${code} lacks ${key}`);
            assert.equal(i18n.hasKey(key), true, `${code}: ${key}`);
            assert.equal(i18n.t(key), dictionary[key], `${code}: ${key}`);
            assert.notEqual(i18n.t(key), key);
        }
    }
});

test('canonical tier, keyword, role and sin translations match the required terminology', () => {
    const english = createI18n({ locale: 'en' });
    assert.equal(english.t('tiers.canard'), 'Canard');
    assert.equal(english.t('tiers.impuritas_civitatis'), 'Impuritas Civitatis');
    assert.equal(english.t('roles.boss_gimmick'), 'Shimmering');
    assert.equal(english.t('sins.gloom'), 'Gloom');
    assert.equal(t('keywords.exhaust', {}, 'zh-CN'), '佚亡');
    assert.equal(t('keywords.singleton', {}, 'zh-CN'), '独一');
    assert.equal(t('keywords.retain', {}, 'zh-CN'), '保留');
});

test('locale normalization accepts aliases and unknown values fall back to Chinese', () => {
    assert.equal(DEFAULT_LOCALE, 'zh-CN');
    assert.deepEqual(SUPPORTED_LOCALES, ['zh-CN', 'en-US']);
    assert.ok(Object.isFrozen(SUPPORTED_LOCALES));
    for (const input of ['zh', 'zh-CN', 'zh-TW', 'ZH_cn']) assert.equal(normalizeLocale(input), 'zh-CN');
    for (const input of ['en', 'en-GB', 'en-us', ' EN_au ']) assert.equal(normalizeLocale(input), 'en-US');
    for (const input of [undefined, null, '', '??invalid', 'fr-FR']) assert.equal(normalizeLocale(input), 'zh-CN');
});

test('instances and singleton have independent locales and temporary overrides do not change them', () => {
    const a = createI18n({ locale: 'en' });
    const b = createI18n();
    assert.equal(a.getLocale(), 'en-US');
    assert.equal(b.getLocale(), 'zh-CN');
    assert.equal(a.t('tiers.canard', {}, 'zh'), '传闻');
    assert.equal(a.getLocale(), 'en-US');
    assert.equal(a.setLocale('unknown'), 'zh-CN');
    try {
        assert.equal(setLocale('en-GB'), 'en-US');
        assert.equal(getLocale(), 'en-US');
        assert.equal(t('tiers.canard'), 'Canard');
        assert.equal(b.getLocale(), 'zh-CN');
    } finally { setLocale(DEFAULT_LOCALE); }
});

test('interpolation is literal, preserves missing parameters and never changes an unknown key', () => {
    const en = createI18n({ locale: 'en-US' });
    assert.equal(en.t('trace.hp_damage', { amount: 5 }), 'Deal 5 HP damage');
    assert.equal(en.t('trace.hp_damage'), 'Deal {amount} HP damage');
    assert.equal(en.t('trace.hp_damage', { amount: '$& ${globalThis.pwned = 1}' }), 'Deal $& ${globalThis.pwned = 1} HP damage');
    assert.equal(en.t('unknown.{amount}', { amount: 9 }), 'unknown.{amount}');
    assert.equal(en.t('trace.hp_damage', Object.create({ amount: 7 })), 'Deal {amount} HP damage');
    assert.equal(en.t('trace.hp_damage', { amount: false }), 'Deal false HP damage');
    assert.match(en.t('budget.squad_scope_notice', { allyCap: 7, enemyCap: 7 }), /7v7.*2\/3/);
});

test('community locales support nested registration, direct key checks and Chinese fallback', () => {
    const dictionary = { app: { name: '도시 전투' }, custom: { greeting: '안녕 {name}' } };
    assert.equal(registerLocale('ko-KR', dictionary), 'ko-KR');
    dictionary.custom.greeting = 'changed';
    const korean = createI18n({ locale: 'ko-kr' });
    assert.equal(korean.getLocale(), 'ko-KR');
    assert.equal(normalizeLocale('ko'), 'ko-KR');
    assert.equal(korean.t('custom.greeting', { name: 'A' }), '안녕 A');
    assert.equal(korean.t('app.name'), '도시 전투');
    assert.equal(korean.hasKey('tiers.canard'), false);
    assert.equal(korean.t('tiers.canard'), '传闻');
    assert.equal(korean.t('unknown.key'), 'unknown.key');
    registerLocale('ko-KR', { 'custom.next': '다음' });
    assert.equal(korean.t('custom.greeting', { name: 'B' }), '안녕 B');
    assert.equal(korean.t('custom.next'), '다음');
    assert.equal(korean.hasKey('tiers.canard', 'en-US'), true);
    assert.deepEqual(SUPPORTED_LOCALES, ['zh-CN', 'en-US']); // Frozen built-ins remain stable.
});

test('invalid community dictionaries are rejected atomically without invoking accessors', () => {
    registerLocale('ja-JP', { 'custom.safe': '安全' });
    const japanese = createI18n({ locale: 'ja-JP' });
    let getterCalled = false;
    const accessor = Object.defineProperty({}, 'unsafe', { enumerable: true, get() { getterCalled = true; return 'bad'; } });
    const circular = {}; circular.loop = circular;
    for (const dictionary of [accessor, circular, { bad: '' }, { bad: 42 }, [],
        { 'custom.safe': 'overwritten', broken: null }, JSON.parse('{"__proto__":{"polluted":"yes"}}'),
        { 'a.b': 'one', a: { b: 'two' } }]) {
        assert.throws(() => registerLocale('ja-JP', dictionary));
        assert.equal(japanese.t('custom.safe'), '安全');
    }
    assert.equal(getterCalled, false);
    assert.equal({}.polluted, undefined);
    assert.throws(() => registerLocale('??bad', { key: 'value' }));
});
