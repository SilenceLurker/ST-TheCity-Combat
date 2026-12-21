import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorldInfoCodexAdapter, parseWorldInfoEntryToAsset, THECITY_UID_RANGE } from '../codex/worldinfo-adapter.js';
import { buildDedicatedCombatBookName, createLorebookBindingCoordinator, buildCombatantFromLoadout } from '../codex/lorebook-binding.js';
import { createCombatRuntimeService } from '../runtime/CombatRuntimeService.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { resolveLcAction } from '../engine/modes/lc.js';
import { SeededRandom } from '../engine/random.js';

const page = { kind: 'skill_lor', id: 'p', name: '试探', rpDescription: '轻巧地踏出一步。', dice: [{ min: 3, max: 5 }] };
const coin = { kind: 'skill_lc', id: 's', name: '回响', coins: [{ coinKind: 'normal' }] };
const core = { kind: 'key_page_lor', id: 'k', name: '旅人', level: 6, maxHp: 90, maxLight: 4, deckPageIds: ['p', 'p'] };
function fixture(providers = {}, uidRange) {
    const books = new Map();
    const listWorldNames = () => [...books.keys()];
    const adapter = createWorldInfoCodexAdapter({ uidRange, listWorldNames,
        loadWorldInfo: name => books.get(name), saveWorldInfo: (name, book) => books.set(name, structuredClone(book)) });
    const coordinator = createLorebookBindingCoordinator({ worldInfoAdapter: adapter, listWorldNames,
        createWorldBook(name) { assert.ok(!books.has(name)); books.set(name, { entries: {} }); }, ...providers });
    return { adapter, books, coordinator };
}

test('tail UIDs respect both kinds of occupancy, preserve host keys and isolate optional RP prose', async () => {
    const { adapter, books } = fixture();
    books.set('A', { entries: { 0: { uid: 0 }, 1: { uid: 1 }, 9000: { uid: 9001 } } });
    const saved = await adapter.upsertAssetToBook('A', page);
    assert.equal(saved.uid, 9002);
    const entry = books.get('A').entries[9002];
    assert.deepEqual([entry.displayIndex, entry.disable, entry.constant], [9002, true, false]);
    Object.assign(entry, { key: ['原有关键词'], order: 55, displayIndex: 22 });
    await adapter.upsertAssetToBook('A', { ...page, name: '新名' });
    const updated = books.get('A').entries[9002];
    assert.deepEqual([updated.uid, updated.key, updated.order, updated.displayIndex], [9002, ['原有关键词'], 55, 22]);
    await adapter.syncRpSummaryEntry('A', { enabled: true, ownerName: '甲', keyPage: core, skills: [page] });
    const summary = books.get('A').entries[9199];
    assert.deepEqual([summary.displayIndex, summary.disable, summary.constant], [9199, false, false]);
    assert.match(summary.content, /旅人[\s\S]+轻巧/);
    assert.doesNotMatch(summary.content, /[{}]|skill_lor/);
    assert.equal(parseWorldInfoEntryToAsset(summary), null);
    assert.deepEqual((await adapter.readAssetsFromBook('A')).errors, []);
    await adapter.syncRpSummaryEntry('A');
    assert.equal(books.get('A').entries[9199], undefined);
    const small = fixture({}, { start: 7, end: 8 });
    small.books.set('B', { entries: { 8: { uid: 8, content: '普通条目' } } });
    await small.adapter.upsertAssetToBook('B', page);
    await assert.rejects(small.adapter.upsertAssetToBook('B', coin), { code: 'CODEX_WORLDINFO_UID_RANGE_EXHAUSTED' });
    await assert.rejects(small.adapter.syncRpSummaryEntry('B', { enabled: true }), { code: 'CODEX_WORLDINFO_SUMMARY_SLOT_OCCUPIED' });
    assert.equal(small.books.get('B').entries[8].content, '普通条目');
    assert.throws(() => fixture({}, { start: 3, end: 3 }), RangeError);
});

test('persona creates and binds once, removes stale summary, then merges into a normal bound book', async () => {
    const persona = { name: '甲/乙  号', lorebook: '' };
    const binds = [];
    const { coordinator, books } = fixture({ getPersonaContext: () => persona,
        bindPersonaBook(name) { binds.push(name); persona.lorebook = name; } });
    assert.ok(buildDedicatedCombatBookName('甲'.repeat(90)).length <= 64);
    assert.deepEqual(await coordinator.removeAssetFromScope({ assetId: 'p' }), { removed: false, bookName: '' });
    assert.equal(books.size, 0);
    const saved = await coordinator.saveAssetToScope({ asset: page, syncRpSummary: true });
    assert.equal(saved.strategy, 'dedicated_bound');
    assert.equal(saved.created, true);
    assert.match(books.get(persona.lorebook).entries[9199].content, /试探/);
    await coordinator.removeAssetFromScope({ assetId: 'p', syncRpSummary: true });
    assert.deepEqual(books.get(persona.lorebook).entries, {});
    persona.lorebook = '原设定';
    books.set('原设定', { entries: { 0: { content: '保留' } } });
    const merged = await coordinator.saveAssetToScope({ asset: page });
    assert.deepEqual([merged.strategy, merged.uid, merged.created], ['tail_merged', 9000, false]);
    assert.equal(books.get('原设定').entries[0].content, '保留');
    assert.deepEqual(binds, ['甲_乙 号-TC-Combat']);
});

test('Amily2 registers the dedicated source without replacing the persona book or writing on read', async () => {
    const pointers = [];
    const { coordinator, books } = fixture({
        getPersonaContext: () => ({ name: '旅客', lorebook: '总注入书' }), bindPersonaBook: () => assert.fail(),
        getAmily2LorebookHost: async () => ({ isPersonaManaged: async () => true, registerPointer: p => pointers.push(p) }),
    });
    const saved = await coordinator.saveAssetToScope({ asset: page });
    assert.deepEqual([saved.strategy, saved.pointerRegistered], ['amily2_managed', true]);
    assert.deepEqual([...books.keys()], ['旅客-TC-Combat']);
    assert.equal((await coordinator.readCombatLoadout()).skills[0].id, page.id);
    assert.deepEqual(pointers, [{ scope: 'persona', sourceBook: '旅客-TC-Combat', ownerName: '旅客', uidRange: THECITY_UID_RANGE }]);
});

test('character merges additional books in priority order, reports corruption and rejects exile before creation', async () => {
    const ctx = { name: '甲', primaryBook: '', additionalBooks: ['副', '副', '主'] };
    const target = { scope: 'character', characterRef: 5 };
    const { books, adapter, coordinator } = fixture({ getCharacterContext: ref => { assert.equal(ref, 5); return ctx; },
        bindCharacterBook: () => assert.fail() });
    await assert.rejects(coordinator.saveAssetToScope({ ...target, asset: { ...page, dice: [{ min: 999, max: 999 }] } }),
        { code: 'CODEX_OUTSKIRTS_EXILED' });
    assert.equal(books.size, 0);
    ctx.primaryBook = '主';
    await coordinator.saveAssetToScope({ ...target, asset: page });
    await adapter.upsertAssetToBook('副', { ...page, name: '重名副本' });
    await adapter.upsertAssetToBook('副', coin);
    books.get('副').entries[7] = { comment: '[TheCity:effect] 坏条目', content: '{' };
    const data = await coordinator.readCombatLoadout(target);
    assert.deepEqual(data.bookNames, ['主', '副']);
    assert.deepEqual(data.skills.map(s => s.name), ['试探', '回响']);
    assert.deepEqual(data.errors.map(e => e.bookName), ['副']);
});

test('LoR key page selects its deck and resolves a real clash without sharing loadout objects', async () => {
    const { coordinator } = fixture({ getPersonaContext: () => ({ lorebook: '甲' }) });
    for (const asset of [core, page, { ...page, id: 'other' }, coin]) await coordinator.saveAssetToScope({ asset });
    const loadout = await coordinator.readCombatLoadout({ system: 'lor' });
    const attacker = buildCombatantFromLoadout({ id: 'a', loadout });
    const defender = buildCombatantFromLoadout({ id: 'b', name: '乙' });
    assert.deepEqual([attacker.hp, attacker.resource, attacker.attackLevel, attacker.skills.length, attacker.handPages.length], [90, 4, 1, 1, 2]);
    assert.deepEqual([defender.hp, defender.stagger, defender.resource, defender.maxResource], [60, 35, 3, 4]);
    const preview = buildCombatantFromLoadout({ loadout: { lorSkills: Array.from({ length: 6 },
        (_, i) => ({ ...page, id: 'p' + i, name: '书页' + i })) } });
    assert.deepEqual([preview.handCount, preview.deckCount, preview.skills.length], [4, 2, 6]);
    const result = resolveLorAction({ round: 1, attacker, defender, attackerSkill: attacker.skills[0],
        defenderSkill: page, rng: new SeededRandom('lor-loadout') });
    assert.equal(result.clashes.length, 1);
    assert.equal(result.clashes[0].attackTotal - result.clashes[0].attackRoll, 0);
    for (const level of [40, 55]) {
        const unit = buildCombatantFromLoadout({ loadout: { ...loadout, activeKeyPage: { ...core, level } } });
        assert.deepEqual([unit.attackLevel, unit.defenseLevel], [1, 1]);
    }
    assert.ok(result.reportText);
    attacker.handPages[0].dice[0].min = 999;
    assert.equal(loadout.skills[0].dice[0].min, 3);
    assert.equal(attacker.skills[0].dice[0].min, 3);
});

test('LC character binds a dedicated book and selects explicit identity slots for settlement', async () => {
    const ctx = { name: '丙' };
    const target = { scope: 'character', characterRef: 'C' };
    const { coordinator } = fixture({ getCharacterContext: () => ctx,
        bindCharacterBook(ref, book) { assert.equal(ref, 'C'); ctx.primaryBook = book; } });
    const identity = { kind: 'identity_lc', id: 'i', name: '侦察员' };
    for (const asset of [identity, { ...identity, id: 'chosen', skillSlots: { skill1Id: 's' }, defenseLevelOffset: 2 },
        { ...coin, id: 'extra' }, coin, page]) await coordinator.saveAssetToScope({ ...target, asset });
    assert.equal(ctx.primaryBook, '丙-TC-Combat');
    const loadout = await coordinator.readCombatLoadout({ ...target, system: 'lc', identityId: 'chosen' });
    const attacker = buildCombatantFromLoadout({ system: 'lc', loadout });
    assert.deepEqual(attacker.skills.map(s => s.id), ['s']);
    assert.equal(attacker.defenseLevel, 3);
    const defender = buildCombatantFromLoadout({ system: 'lc', name: '丁' });
    assert.ok(resolveLcAction({ round: 1, attacker, defender, attackerSkill: attacker.skills[0],
        rng: new SeededRandom('lc-loadout') }).reportText);
});

test('dual-book collection stores unbound archives up to 0..99999 and equips/unequips without erasing collection', async () => {
    const persona = { name: '收集者', lorebook: '' };
    const { books, coordinator } = fixture({
        getPersonaContext: () => persona,
        bindPersonaBook(name) { persona.lorebook = name; },
    });
    const saved = await coordinator.saveToCollection(page);
    assert.equal(saved.uid, 0);
    assert.equal(books.has('TheCity-Player-Codex'), true);
    assert.equal(persona.lorebook, '');
    await assert.rejects(coordinator.equipAssetsFromCollection({ assetIds: ['missing'], scope: 'persona' }),
        { code: 'CODEX_COLLECTION_ASSET_MISSING' });
    const equipped = await coordinator.equipAssetsFromCollection({ assetIds: ['p'], scope: 'persona', syncRpSummary: true });
    assert.equal(equipped.strategy, 'dedicated_bound');
    assert.equal(books.get(persona.lorebook).entries[9000] !== undefined, true);
    await coordinator.unequipAssetFromScope({ scope: 'persona', assetId: 'p', syncRpSummary: true });
    assert.equal((await coordinator.readCombatLoadout({ scope: 'persona' })).assets.length, 0);
    assert.equal((await coordinator.listCollection()).length, 1);
});

test('CombatRuntimeService starts and resolves structured LoR and LC loadout encounters end-to-end', async () => {
    for (const system of ['lor', 'lc']) {
        const chatMetadata = {};
        const service = createCombatRuntimeService({
            storageMode: 'standalone',
            getContext: () => ({ chatId: `chat-${system}`, chatMetadata }),
        });
        const ally = buildCombatantFromLoadout({
            id: 'user_1', name: '玩家', faction: '我方', system,
            loadout: system === 'lor' ? { activeKeyPage: core, lorSkills: [page] } : { lcSkills: [coin] },
        });
        const enemy = buildCombatantFromLoadout({
            id: 'char_1', name: '对手', faction: '敌方', system,
            loadout: system === 'lor' ? { lorSkills: [page] } : { lcSkills: [coin] },
        });
        const started = await service.startEncounterFromLoadouts([ally, enemy], { seed: `seed-${system}` });
        assert.equal(started.combatants.length, 2);
        const s1 = started.combatants[0];
        const s2 = started.combatants[1];
        const skill1 = (s1.handPages?.[0] ?? s1.skills[0]).id;
        const skill2 = (s2.handPages?.[0] ?? s2.skills[0]).id;
        const roundRes = await service.resolveEncounterRound({
            encounterId: started.encounterId,
            revision: started.revision,
            slots: [
                { slotId: 'slot-1', actorId: s1.id, campId: s1.faction, speed: 5, tieBreak: 0, skillId: skill1, targetSlotId: 'slot-2' },
                { slotId: 'slot-2', actorId: s2.id, campId: s2.faction, speed: 4, tieBreak: 1, skillId: skill2, targetSlotId: 'slot-1' },
            ],
            chains: [{ chainId: 'c1', anchorSlotId: 'slot-2', orderedSlotIds: ['slot-1'], clashSlotId: 'slot-1' }],
        });
        assert.equal(roundRes.currentRound, 1);
        assert.ok(roundRes.actionResults[0]?.resolution?.reportText);
    }
});
