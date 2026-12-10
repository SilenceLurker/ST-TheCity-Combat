import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCodexAsset } from '../codex/block-schema.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { evaluateAssetPowerBudget } from '../codex/power-budget.js';
import { WORLDINFO_ASSET_FORMAT, serializeAssetToWorldInfoEntry, parseWorldInfoEntryToAsset,
    createWorldInfoCodexAdapter } from '../codex/worldinfo-adapter.js';
import { DEFAULT_PLAYER_CODEX_BOOK, createPlayerLibraryStore } from '../codex/library-store.js';
import { resolveEncounterLoot } from '../codex/loot-resolver.js';
import { SeededRandom } from '../engine/random.js';

const clone = value => JSON.parse(JSON.stringify(value));
const preset = kind => validateCodexAsset(BUILTIN_CODEX_PRESETS.find(asset => asset.kind === kind));
const effect = preset('effect');
const lor = preset('skill_lor');
const lc = preset('skill_lc');
const actor = validateCodexAsset({ kind: 'actor', id: 'enemy.rat', name: '耗子', system: 'lor',
    hp: 30, maxHp: 30, stagger: 12, maxStagger: 12, skills: [lor.id],
    lootTable: [{ assetId: lor.id, dropMode: 'first_clear' }] });

function provider(initial = {}) {
    const books = new Map(Object.entries(clone(initial)));
    const calls = [];
    const adapter = createWorldInfoCodexAdapter({
        loadWorldInfo: async name => books.get(name) ?? null,
        saveWorldInfo: async (name, data) => { calls.push(name); books.set(name, clone(data)); },
        listWorldNames: async () => [...books.keys()],
    });
    return { adapter, books, calls };
}

for (const asset of [effect, lor, lc, actor]) {
    test(`${asset.kind} survives a disabled WorldInfo JSON round trip`, async () => {
        const entry = serializeAssetToWorldInfoEntry(asset, 7);
        assert.equal(entry.uid, 7);
        assert.deepEqual(entry.key, [asset.id, asset.name]);
        assert.equal(entry.comment, `[TheCity:${asset.kind}] ${asset.name}`);
        assert.equal(entry.disable, true);
        assert.equal(entry.constant, false);
        assert.equal(JSON.parse(entry.content).format, WORLDINFO_ASSET_FORMAT);
        assert.deepEqual(parseWorldInfoEntryToAsset(entry), asset);
        const { adapter, books } = provider();
        await adapter.upsertAssetToBook('Assets', asset);
        assert.deepEqual((await adapter.readAssetsFromBook('Assets')).assets, [asset]);
        assert.equal(Object.values(books.get('Assets').entries)[0].disable, true);
    });
}

test('ordinary entries are ignored and marked corruption raises coded errors', () => {
    for (const entry of [null, {}, { comment: '普通世界书', content: 'some prose {' },
        { content: JSON.stringify({ format: 'another.plugin', asset: lor }) }]) {
        assert.equal(parseWorldInfoEntryToAsset(entry), null);
    }
    const entry = serializeAssetToWorldInfoEntry(lor);
    assert.throws(() => parseWorldInfoEntryToAsset({ ...entry, content: '{' }),
        { code: 'CODEX_WORLDINFO_JSON_INVALID' });
    assert.throws(() => parseWorldInfoEntryToAsset({ ...entry, content: '{}' }),
        { code: 'CODEX_WORLDINFO_FORMAT_INVALID' });
    assert.throws(() => parseWorldInfoEntryToAsset({ ...entry,
        content: JSON.stringify({ format: WORLDINFO_ASSET_FORMAT, asset: { kind: 'unknown' } }) }),
    { code: 'CODEX_WORLDINFO_ASSET_INVALID' });
});

test('book reads isolate damaged entries and scans find only asset envelopes', async () => {
    const { adapter } = provider({ Mixed: { entries: {
        0: { uid: 0, content: '普通剧情' }, 1: serializeAssetToWorldInfoEntry(effect, 1),
        2: { uid: 2, comment: '[TheCity:effect] broken', content: '{' },
        3: { comment: '[TheCity:effect] invalid', content: JSON.stringify({ format: WORLDINFO_ASSET_FORMAT }) },
    } }, Ordinary: { entries: { 0: { content: '文字' } } },
    Damaged: { entries: { 0: { content: JSON.stringify({ format: WORLDINFO_ASSET_FORMAT }) } } } });
    const result = await adapter.readAssetsFromBook('Mixed');
    assert.deepEqual(result.assets, [effect]);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(result.errors.map(error => error.uid), [2, '3']);
    assert.deepEqual(await adapter.scanAvailableBooks(), ['Mixed', 'Damaged']);
    assert.deepEqual(await adapter.readAssetsFromBook('Absent'), { bookName: 'Absent', assets: [], errors: [] });
});

test('upsert preserves UIDs, host metadata and unrelated entries; remove is idempotent', async () => {
    const original = { entries: {
        0: { uid: 0, comment: 'ordinary', content: 'keep' },
        2: { ...serializeAssetToWorldInfoEntry(lor, 9), order: 42 },
        3: serializeAssetToWorldInfoEntry(lor, 3),
    }, name: 'book metadata' };
    const { adapter, books } = provider({ Assets: original });
    const renamed = { ...lor, name: '改名的书页' };
    const result = await adapter.upsertAssetToBook('Assets', renamed);
    assert.equal(result.uid, 9);
    assert.equal(books.get('Assets').entries[2].order, 42);
    assert.equal(books.get('Assets').entries[0].content, 'keep');
    assert.equal(books.get('Assets').entries[3], undefined);
    assert.equal(books.get('Assets').name, 'book metadata');
    assert.deepEqual((await adapter.readAssetsFromBook('Assets')).assets, [renamed]);
    assert.deepEqual(await adapter.removeAssetFromBook('Assets', lor.id), { removed: true });
    assert.deepEqual(await adapter.removeAssetFromBook('Assets', lor.id), { removed: false });
});

test('concurrent writes through an adapter cannot overwrite another asset', async () => {
    const { adapter } = provider();
    const results = await Promise.all([effect, lor, lc].map(asset => adapter.upsertAssetToBook('Assets', asset)));
    assert.equal(new Set(results.map(result => result.uid)).size, 3);
    assert.deepEqual((await adapter.readAssetsFromBook('Assets')).assets, [effect, lor, lc]);
});

test('missing providers and failed saves fail explicitly without modifying loaded objects', async () => {
    await assert.rejects(createWorldInfoCodexAdapter().readAssetsFromBook('Assets'),
        { code: 'CODEX_WORLDINFO_PROVIDER_MISSING' });
    const original = { entries: { 0: serializeAssetToWorldInfoEntry(effect, 0) } };
    const before = clone(original);
    let fail = true;
    const adapter = createWorldInfoCodexAdapter({ loadWorldInfo: async () => original,
        saveWorldInfo: async () => { if (fail) throw new Error('disk failure'); } });
    await assert.rejects(adapter.upsertAssetToBook('Assets', lor), /disk failure/);
    assert.deepEqual(original, before);
    fail = false;
    await adapter.upsertAssetToBook('Assets', lc); // A rejected queue must remain usable.
});

test('library unlocks by id, reports duplicates and attaches filterable budgets', async () => {
    const { adapter, books } = provider();
    const store = createPlayerLibraryStore({ worldInfoAdapter: adapter });
    const result = await store.unlockAssets([effect, lor, { ...lor, name: 'duplicate id' }, lc]);
    assert.deepEqual(result.added, [effect, lor, lc]);
    assert.deepEqual(result.skippedDuplicates, [lor.id]);
    assert.deepEqual(result.rejected, []);
    assert.ok(books.has(DEFAULT_PLAYER_CODEX_BOOK));
    assert.equal(await store.hasAsset(lor.id), true);
    assert.deepEqual((await store.unlockAssets([lor])).skippedDuplicates, [lor.id]);
    const tier = evaluateAssetPowerBudget(lor).tier.id;
    const selected = await store.listUnlockedAssets({ kind: 'skill_lor', system: 'lor', tier });
    assert.equal(selected.length, 1);
    assert.deepEqual(selected[0].budget, evaluateAssetPowerBudget(lor));
    assert.deepEqual(await store.listUnlockedAssets({ system: 'lc', tier: 'canard' }), []);
    selected[0].dice[0].min = 999;
    assert.deepEqual((await store.listUnlockedAssets({ kind: 'skill_lor' }))[0].dice, lor.dice);
    assert.deepEqual(await store.removeAsset(lor.id), { removed: true });
    assert.equal(await store.hasAsset(lor.id), false);
});

test('exiled player cards, boss cards and effects are rejected before persistence', async () => {
    const overpowered = [
        { ...lor, id: 'huge.lor', dice: [{ min: 999, max: 999 }] },
        { ...lc, id: 'huge.lc', basePower: 999 },
        { ...lor, id: 'huge.boss', cardRole: 'boss_gimmick', dice: [{ min: 9999, max: 9999 }] },
        { ...effect, id: 'huge.effect', execute: [{ op: 'dealHpDamage', amount: '9999' }] },
    ];
    const { adapter, calls } = provider();
    const store = createPlayerLibraryStore({ worldInfoAdapter: adapter });
    const result = await store.unlockAssets(overpowered);
    assert.equal(result.added.length, 0);
    assert.deepEqual(result.rejected.map(item => item.assetId), overpowered.map(asset => asset.id));
    assert.ok(result.rejected.every(item => item.budget.exiledToOutskirts === true));
    assert.equal(calls.length, 0);
    assert.deepEqual(await store.listUnlockedAssets(), []);
    assert.equal((await store.unlockAssets([actor])).rejected[0].reason, 'unsupported_kind');
});

test('memory fallback deduplicates concurrent unlocks and validates the entire batch', async () => {
    const store = createPlayerLibraryStore();
    const results = await Promise.all([store.unlockAssets([lor]), store.unlockAssets([lor, lc])]);
    assert.deepEqual(results[1].skippedDuplicates, [lor.id]);
    await assert.rejects(store.unlockAssets([effect, { kind: 'invalid' }]));
    assert.equal(await store.hasAsset(effect.id), false);
    await assert.rejects(store.unlockAssets([{ ...lc, basePower: 'NaN' }]));
    await assert.rejects(store.unlockAssets([{ ...lor, dice: [{ min: Infinity, max: Infinity }] }]));
    assert.equal((await store.listUnlockedAssets()).length, 2);
    assert.deepEqual(await store.removeAsset('missing'), { removed: false });
});

test('injected storage persists across instances and isolates book names', async () => {
    const values = new Map();
    const fallbackStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    await createPlayerLibraryStore({ fallbackStorage }).unlockAssets([effect]);
    assert.equal(await createPlayerLibraryStore({ fallbackStorage }).hasAsset(effect.id), true);
    assert.deepEqual(await createPlayerLibraryStore({ fallbackStorage, bookName: 'Other' }).listUnlockedAssets(), []);
    const store = createPlayerLibraryStore({ fallbackStorage });
    await store.removeAsset(effect.id);
    assert.deepEqual(await createPlayerLibraryStore({ fallbackStorage }).listUnlockedAssets(), []);
});

test('storage errors do not silently turn a persistent library into an empty memory store', async () => {
    const store = createPlayerLibraryStore({ fallbackStorage: { getItem: () => '{', setItem() {} } });
    await assert.rejects(store.listUnlockedAssets(), SyntaxError);
    const { adapter } = provider({ [DEFAULT_PLAYER_CODEX_BOOK]: { entries: {
        0: { comment: '[TheCity:effect] broken', content: '{' },
    } } });
    await assert.rejects(createPlayerLibraryStore({ worldInfoAdapter: adapter }).unlockAssets([effect]),
        { code: 'CODEX_LIBRARY_ENTRIES_INVALID' });
});

test('loot modes deduplicate guaranteed/first clear, report owned/missing IDs and never mutate inputs', () => {
    const input = { defeatedEnemies: [{ id: 'rat', name: '耗子', lootTable: [
        { assetId: lor.id, dropMode: 'guaranteed' }, { assetId: lc.id, dropMode: 'first_clear' },
        { assetId: effect.id, dropMode: 'first_clear' }, { assetId: 'missing', dropMode: 'guaranteed' },
        { assetId: lor.id, dropMode: 'guaranteed' },
    ] }], assetCatalog: new Map([lor, lc, effect].map(asset => [asset.id, asset])), alreadyUnlockedIds: new Set([effect.id]) };
    const result = resolveEncounterLoot(input);
    assert.deepEqual(result.drops, [lor, lc]);
    assert.deepEqual(result.skippedAlreadyOwned, [effect.id, lor.id]);
    assert.deepEqual(result.missingAssetIds, ['missing']);
    assert.ok(result.summaryLines.some(line => line.includes(lor.name)));
    assert.equal(input.alreadyUnlockedIds.size, 1);
    result.drops[0].name = 'mutated';
    assert.notEqual(input.assetCatalog.get(lor.id).name, 'mutated');
    assert.deepEqual(resolveEncounterLoot().drops, []);
});

test('chance loot replays exactly from SeededRandom, including probability boundaries', () => {
    const assets = Array.from({ length: 24 }, (_, index) => ({ ...effect, id: `chance.${index}` }));
    const input = { defeatedEnemies: [{ id: 'boss', lootTable: assets.map((asset, index) => ({
        assetId: asset.id, dropMode: 'chance', chance: index === 0 ? 0 : index === 1 ? 1 : 0.5,
    })) }], assetCatalog: new Map(assets.map(asset => [asset.id, asset])) };
    const rngA = new SeededRandom('loot-phase2');
    const rngB = new SeededRandom('loot-phase2');
    const a = resolveEncounterLoot({ ...input, rng: rngA });
    const b = resolveEncounterLoot({ ...input, rng: rngB });
    assert.deepEqual(a, b);
    assert.deepEqual(rngA.snapshot(), rngB.snapshot());
    assert.deepEqual(rngA.draws, rngB.draws);
    assert.equal(rngA.drawCount, 24);
    assert.ok(!a.drops.some(asset => asset.id === 'chance.0'));
    assert.ok(a.drops.some(asset => asset.id === 'chance.1'));
    assert.ok(a.drops.length > 1 && a.drops.length < 23);
});

test('malformed loot is rejected before consuming any randomness', () => {
    const rng = new SeededRandom('invalid-loot');
    const before = rng.snapshot();
    const assetCatalog = new Map([[lor.id, lor]]);
    for (const entry of [
        { assetId: lor.id, dropMode: 'chance', chance: -1 },
        { assetId: lor.id, dropMode: 'chance', chance: NaN },
        { assetId: lor.id, dropMode: 'chance' },
        { assetId: lor.id, dropMode: 'unknown' },
    ]) assert.throws(() => resolveEncounterLoot({ rng, assetCatalog, defeatedEnemies: [{ lootTable: [
        { assetId: lor.id, dropMode: 'chance', chance: 0.5 }, entry,
    ] }] }));
    assert.deepEqual(rng.snapshot(), before);
    assert.throws(() => serializeAssetToWorldInfoEntry({ ...actor, lootTable: [{ assetId: lor.id, dropMode: 'chance', chance: 2 }] }));
});
