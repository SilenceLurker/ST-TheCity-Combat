import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExternalImportPayload } from '../codex/external-importer.js';
import { validateCodexAsset } from '../codex/block-schema.js';
import { buildCombatantFromLoadout } from '../codex/lorebook-binding.js';
import { startLorDeck, switchLorStance, isEgoPageAvailable, tickEgoCooldowns, markEgoPageUsed,
    getEffectivePageCost, applyPageCostDelta, finishLorPiles } from '../engine/lor-deck.js';
import { SeededRandom } from '../engine/random.js';
import { beginLorScene, resolveLorAction } from '../engine/modes/lor.js';
import { compareInitiative } from '../engine/action-scheduler.js';
import { computeEffectiveSpeedDice } from '../engine/lor-mechanics.js';
import { SPEED_PRESETS, isUsableSpeedDie } from '../engine/lor-speed.js';
import { autoAssignNonPlayerSlots } from '../ui/combat-chain-derivation.js';
import { createCombatRuntimeService } from '../runtime/CombatRuntimeService.js';
import { buildNamedLoadoutIndex, createExternalCombatBridge } from '../runtime/external-bridge.js';
import { readMoonWorld } from '../runtime/moon-library.js';
import { slotOptions } from '../ui/lor-controls.js';
import { applyStaggerDamage, onSceneEndStaggerRecovery } from '../engine/stagger.js';

// Small synthetic inputs keep the engine tests independent of local loadout packs.
const hit = (n = 2) => ({ min: n, max: n, dieType: 'slash', category: 'offense' });
const page = (id, options = {}) => ({ id, name: id, kind: 'skill_lor', cost: 0, dice: [hit()], ...options });
const deckPageIds = Array.from({ length: 9 }, (_, i) => 'test.' + i);
const core = (id, options = {}) => ({ id, name: id, kind: 'key_page_lor', maxLight: 5, deckPageIds, ...options });
const ego = (id, cost, config, options) => page(id, { cost, keywords: ['ego'], egoConfig: config, ...options });
const assets = parseExternalImportPayload(JSON.stringify([
    ...deckPageIds.map(id => page(id)),
    page('starter'),
    core('test.early', { name: '罗兰', tags: ['总类层'] }),
    core('test.speed', {
        passives: [SPEED_PRESETS[2], { id: 'test.effect', name: 'test passive', personalEgoOnly: true,
            removeStatusOnStagger: 'active', effect: { kind: 'effect', id: 'test.setup', name: 'test setup',
                system: 'lor', setup: { onSceneStart: [{ op: 'setMinSpeedDieInfinite' },
                    { op: 'addCounterDie', dieType: 'slash', min: '1', max: '2' }] } } }],
        egoPageIds: ['test.enable', 'test.free', 'test.gated'], floorEgoPageIds: ['test.shared'],
    }),
    core('test.stances', { startingHandPageIds: ['starter'], egoPageIds: ['test.other', 'test.extra'],
        stanceDecks: ['stance_origin', 'stance_extra'].map(id => ({ id, name: id, deckPageIds })) }),
    ego('test.enable', 2, { unlockEmotionLevel: 4, oncePerEncounter: true }, {
        dice: [], onUse: [{ op: 'applyStatus', who: 'self', statusId: 'active', stacks: '1', timing: 'this_scene' }] }),
    ego('test.free', 1, { unlockEmotionLevel: 0 }),
    ego('test.gated', 3, { conditionExpr: "status(self, 'active') > 0" }),
    ego('test.shared', 4, { scope: 'floor', unlockEmotionLevel: 3 }, { range: 'mass_summation' }),
    ego('test.other', 1, {}), ego('test.extra', 1, {}),
    page('test.discount', { cost: 2, dice: [hit(), hit(), hit()], onPageEnd: [
        { op: 'if', condition: 'event.pageDamageDealt >= 8', body: [
            { op: 'modifyPageCost', scope: 'same_name_all', delta: '-1' }, { op: 'drawCards', amount: '1' }] }] }),
    page('test.reward', { dice: [hit(32)], onPageEnd: [
        { op: 'if', condition: 'event.pageDamageDealt > 30', body: [
            { op: 'modifyResource', who: 'self', amount: '3' }, { op: 'drawCards', amount: '2' }] }] }),
])).assets;
const find = id => assets.find(p => p.id === id);
const key = find('test.speed');
const mo = find('test.stances');
const unit = (id, activeKeyPage, faction = id) => buildCombatantFromLoadout({ id, faction,
    loadout: { activeKeyPage, lorSkills: assets.filter(p => p.kind === 'skill_lor') } });
const rng = () => new SeededRandom('phase4');
const open = (key, id = 'a') => beginLorScene(startLorDeck(unit(id, key), key, rng()), rng());

test('loadouts import without missing cards, stances preserve piles, starter is dealt exactly once', () => {
    assert.equal(assets.length, new Set(assets.map(p => p.id)).size);
    for (const core of assets.filter(a => a.kind === 'key_page_lor')) assert.equal(open(core).deckCount, 5);
    const config = structuredClone(mo);
    config.stanceDecks[1].switchCost = 2;
    const a = open(config);
    assert.equal(a.handCount, 5);
    assert.equal(a.handPages[0].name, 'starter');
    assert.equal(a.egoPool.length, 2);
    assert.equal(a.deck.length + a.handPages.length, 10);
    assert.throws(() => validateCodexAsset({ ...mo, egoPageIds: mo.deckPageIds }));
    assert.throws(() => switchLorStance({ ...a, roundLocked: true }, 'stance_extra'));
    const b = switchLorStance(a, 'stance_extra');
    assert.equal(b.resource, 3);
    assert.equal(b.handPages.some(p => p.name === 'starter'), false);
    b.discardPile.push(b.handPages.shift());
    const back = switchLorStance(b, 'stance_origin');
    assert.deepEqual(back.handPages, a.handPages);
    assert.equal(switchLorStance(back, 'stance_extra').discardCount, 1);
});

test('emotion dice bonuses, infinite priority and level IV single-use E.G.O.', () => {
    const a = open(key);
    assert.deepEqual([0, 3, 4, 5].map(level => computeEffectiveSpeedDice({ ...a, emotionState: { level } }).length), [2, 3, 4, 4]);
    const inf = a.speedDice.filter(d => d.infinite);
    assert.equal(inf.length, 1);
    assert.equal(inf[0].value, Math.min(...a.speedDice.map(d => d.value)));
    assert.ok(compareInitiative({ speed: 1, infinite: true }, { speed: 99 }) > 0);
    assert.equal(a.counterDice.length, 1);
    const [e] = a.egoPool;
    assert.equal(isEgoPageAvailable(e, 3), false);
    assert.equal(isEgoPageAvailable(e, 4), true);
    assert.equal(isEgoPageAvailable(tickEgoCooldowns(markEgoPageUsed([e], e.pageId), 50)[0], 5), false);
});

test('Speed I/II/III are exclusive, independent of the universal die and permanent break', () => {
    assert.deepEqual(SPEED_PRESETS.map(p => p.cost), [4, 8, 6]);
    const counts = passives => [0, 3, 4, 5].map(level => computeEffectiveSpeedDice({ passives, emotionLevel: level }).length);
    assert.deepEqual(counts([]), [1, 1, 2, 2]);
    assert.deepEqual(SPEED_PRESETS.map(p => counts([p])), [[2,2,3,3], [3,3,4,4], [2,3,4,4]]);
    assert.throws(() => validateCodexAsset({ ...key, passives: [SPEED_PRESETS[0], { id: 'old', name: '速战速决 3' }] }), /唯一/);
    assert.throws(() => counts([SPEED_PRESETS[1], SPEED_PRESETS[1]]), /唯一/);
    const equip = (...passives) => validateCodexAsset({ ...key, passives });
    assert.equal(equip({ id: 'old', name: '速战速决 3' }).passives[0].uniqueGroup, '速战速决');
    const p = { id: 'one', name: '助力', uniqueGroup: '援助' };
    assert.throws(() => equip(p, { id: 'two', name: '助力', uniqueGroup: '其他' }), /同名/);
    assert.throws(() => equip({ id: 'one', name: '手足之情／精疲力尽' }, { id: 'two', name: '手足之情/遍体鳞伤' }), /唯一/);
    assert.throws(() => startLorDeck(unit('a', key), { ...key, passives: [p, { ...p, id: 'two', name: '支援' }] }, rng()), /唯一/);
    assert.deepEqual(counts([SPEED_PRESETS[0], { ...p, speedDieBonuses: { baseBonus: 1 } }]), [3,3,4,4]);
    const core = validateCodexAsset({ ...key, passives: [SPEED_PRESETS[1],
        { id: 'exhausted', name: '疲惫不堪', permanentBrokenDice: 1 }] });
    const actor = open(core);
    assert.equal(actor.speedDice.filter(isUsableSpeedDie).length, 2);
    const slots = actor.speedDice.map((d, i) => ({ actorId: 'a', slotId: String(i), speedDieIndex: i, speed: d.value }));
    const planned = autoAssignNonPlayerSlots([...slots, { actorId: 'b', slotId: 'enemy' }],
        [actor, { ...unit('b', mo), isPlayer: true }], rng());
    assert.equal(planned[0].skip, true);
    const stunned = beginLorScene({ ...actor, statusEffects: { 眩晕: { stacks: 1 } } }, rng());
    assert.ok(stunned.speedDice.every(d => d.state === 'locked' && !d.value));
    const recovered = beginLorScene({ ...stunned, statusEffects: {}, emotionState: { level: 5 } }, rng());
    assert.equal(recovered.speedDice.filter(isUsableSpeedDie).length, 3);
});

test('broken targets remain exposed, stagger recovery and seal expiry preserve permanent break', async () => {
    const ctx = { chatId: 'broken', chatMetadata: {} };
    const service = createCombatRuntimeService({ getContext: () => ctx });
    const target = unit('b', { ...key, passives: [SPEED_PRESETS[1], { id: 'break', name: '永久', permanentBrokenDice: 1 }] });
    Object.assign(target, { staggered: true, stagger: 0, skipRemainingActions: true, statuses: ['封印'],
        statusEffects: { 封印: { stacks: 1, count: 2 } } });
    const start = await service.startEncounterFromLoadouts([unit('a', key), target], { seed: 'break' });
    const [a, b] = start.combatants;
    assert.ok(b.speedDice.every(d => d.state === 'broken' && d.value === 0));
    const hit = { actorId: 'a', slotId: 'a', campId: 'a', skillId: a.handPages[0].id, speed: 5, targetSlotId: 'b' };
    const broken = { actorId: 'b', slotId: 'b', campId: 'b', skip: true, speedDieIndex: 0, speed: 0 };
    const run = (revision, slots) => service.resolveEncounterRound({ encounterId: start.encounterId, revision, slots });
    await assert.rejects(run(0, [hit, { ...broken, skip: false, skillId: b.handPages[0].id, targetSlotId: 'a' }]), /not available/);
    await run(0, [hit, broken]);
    const one = await service.restoreEncounter();
    assert.ok(one.combatants[1].hp < b.hp);
    assert.equal(one.combatants[1].speedDice.filter(isUsableSpeedDie).length, 1);
    await run(one.revision, [broken]);
    const two = await service.restoreEncounter();
    assert.equal(two.combatants[1].speedDice.filter(isUsableSpeedDie).length, 2);
    assert.deepEqual(two.combatants[1].speedDice[0].reasons, ['永久破碎']);
});

test('emotion V draws once for two played pages, never for an unused or sealed page', async () => {
    async function round(level, used, seal) {
        const ctx = { chatId: 'emotion', chatMetadata: {} };
        const service = createCombatRuntimeService({ getContext: () => ctx });
        const basic = { ...key, passives: [SPEED_PRESETS[2]], egoPageIds: [], floorEgoPageIds: [] };
        const a = unit('a', basic);
        const b = unit('b', basic);
        a.emotionState = { level };
        for (const actor of [a, b]) {
            actor.skills = actor.skills.map(p => ({ ...p, cost: 0, range: 'melee',
                dice: [{ min: 1, max: 1, category: 'offense', dieType: 'slash' }],
                onUse: actor === b ? [{ op: 'applyStatus', who: 'target', statusId: '封印',
                    timing: 'this_scene', stacks: '1', count: '1' }] : [], onCombatStart: [], onPageEnd: [], pageRules: {} }));
        }
        const start = await service.startEncounterFromLoadouts([a, b], { seed: 'emotion' });
        const [left, right] = start.combatants;
        const slots = left.handPages.slice(0, used).map((p, i) => ({ actorId: 'a', slotId: 'a' + i,
            campId: 'a', skillId: p.id, speed: 1, targetSlotId: 'b' }));
        slots.push({ actorId: 'b', slotId: 'b', campId: 'b', skip: !seal, speed: 9,
            ...(seal && { skillId: right.handPages[0].id, targetSlotId: 'a0' }) });
        const result = await service.resolveEncounterRound({ encounterId: start.encounterId, revision: 0, slots });
        const next = (await service.restoreEncounter()).combatants[0];
        assert.equal(next.speedDice.length, 4);
        assert.ok(next.speedDice.every(isUsableSpeedDie));
        return [result.actionResults.length, next.handCount];
    }
    assert.deepEqual(await round(4, 2, false), [2, 3]);
    assert.deepEqual(await round(5, 1, false), [1, 4]);
    assert.deepEqual(await round(5, 2, false), [2, 4]);
    assert.deepEqual(await round(5, 2, true), [2, 3]);
});

test('page totals cap overkill, gate 8 and >30 rewards, and preserve only encounter discounts', () => {
    const spear = find('test.discount');
    const run = (p, hp) => resolveLorAction({ round: 1, rng: rng(), attackerSkill: p,
        attacker: { ...open(key), resource: 0, handPages: [spear], handCount: 1, maxResource: 5 },
        defender: { id: 'b', name: 'B', attackLevel: 1, defenseLevel: 1, hp, maxHp: 90, statuses: [], stagger: 80, maxStagger: 80 } });
    const fixed = { ...spear, dice: spear.dice.map(d => ({ ...d, min: 3, max: 3 })) };
    assert.equal(run(fixed, 7).attacker.handCount, 1);
    const result = run(fixed, 8);
    assert.deepEqual(result.pageTotals.attacker, { pageDamageDealt: 8, pageStaggerDealt: 9 });
    assert.equal(result.attacker.handCount, 2);
    assert.equal(getEffectivePageCost(result.attacker.handPages[0]), 1);
    const cheaper = applyPageCostDelta(result.attacker, { scope: 'same_name_all', pageName: spear.name, delta: -2 });
    assert.equal(getEffectivePageCost(cheaper.handPages[0]), 0);
    const scene = applyPageCostDelta(cheaper, { scope: 'all_in_hand', delta: 4, duration: 'this_scene' });
    finishLorPiles(scene);
    assert.equal(scene.handPages[0].costDelta, -3);
    assert.equal(getEffectivePageCost(scene.handPages[0]), 0);
    const repro = find('test.reward');
    const max = { ...repro, dice: repro.dice.map(d => ({ ...d, min: d.max })) };
    assert.equal(run(max, 30).attacker.resource, 0);
    const won = run(max, 31).attacker;
    assert.deepEqual([won.resource, won.handCount], [3, 3]);
});

test('Roland uses the servant loadout until the gloves are returned regardless of catalog order', () => {
    const early = find('test.early');
    const late = { ...early, id: 'test.late', name: '漆黑噤默之页', tags: ['漆黑噤默'] };
    for (const cores of [[early, late], [late, early]]) {
        const index = buildNamedLoadoutIndex([...cores, ...assets]);
        assert.equal(index.find('罗兰').activeKeyPage.id, early.id);
        assert.equal(index.find('总类层').activeKeyPage.id, early.id);
        assert.equal(index.find('罗兰', { blackSilenceUnlocked: true }).activeKeyPage.id, late.id);
        assert.equal(index.find('漆黑噤默').activeKeyPage.id, late.id);
        assert.equal(index.find('罗兰（漆黑噤默）', { blackSilenceUnlocked: false }).activeKeyPage.id, early.id);
    }
});

test('Moon 1.6 routes Roland by the glove handoff, never by period alone', async () => {
    const metadata = { sourceCard: '月亮计划正式版1.6_废墟图书馆解耦版', period: '废墟图书馆时期' };
    const early = find('test.early');
    const late = { ...early, id: 'test.gloves', name: '漆黑噤默之页', maxHp: 123 };
    async function run(progress, enemy, fact, catalog = [late, ...assets], faction = '敌人') {
        const ctx = { chatId: 'moon', chatMetadata: {} };
        const service = createCombatRuntimeService({ getContext: () => ctx });
        const world = { 时期: metadata.period, 废墟图书馆进度: progress, 已发生事实: fact ? [fact] : [] };
        const bridge = createExternalCombatBridge({ service,
            readLibraryWorld: () => readMoonWorld({ TavernHelper: { getVariables: opts => {
                assert.deepEqual(opts, { type: 'message', message_id: -1 });
                return { stat_data: { 世界状态: world } };
            } } }),
            getLorebookHost: () => ({ readCombatLoadout: async () => null, listCollection: async () => catalog }) });
        const result = await bridge.startExternalEncounter({ mode: 'lor', metadata, openUi: false, seed: 'gloves',
            units: [{ name: '罗兰', faction: '盟友' }, { name: enemy, faction }] });
        const [roland] = (await service.restoreEncounter()).combatants;
        assert.ok(!('已发生事实' in result.metadata));
        return [result.metadata.blackSilenceUnlocked, roland.maxHp, !!roland.metadata?.theCityExternal?.loadoutWarning];
    }
    assert.deepEqual(await run('06-14', '来宾'), [false, early.maxHp, false]);
    assert.deepEqual(await run('07-01', '来宾'), [false, early.maxHp, false]);
    assert.deepEqual(await run('07-01', '奥利维耶'), [true, late.maxHp, false]);
    assert.deepEqual(await run('07-01', '奥利维耶', '', undefined, '盟友'), [false, early.maxHp, false]);
    assert.deepEqual(await run('07-01', '来宾', '奥利维耶把漆黑噤默的手套塞给罗兰。'), [true, late.maxHp, false]);
    assert.deepEqual(await run('07-02', '来宾', '罗兰尚未拿回手套。'), [false, early.maxHp, false]);
    assert.deepEqual(await run('08-01', '来宾', '', assets), [true, early.maxHp, true]);
});

test('personal E.G.O. can be usable at level zero or require a status cleared by stagger', async () => {
    const vertical = 'test.free';
    const horizontal = 'test.gated';
    const manifest = 'test.enable';
    const canSelect = (a, id) => slotOptions(a).some(p => p.id === id);
    const initial = open(key);
    assert.ok(canSelect(initial, vertical));
    assert.ok(!canSelect(initial, manifest) && !canSelect(initial, horizontal));
    const ctx = { chatId: 'manifest', chatMetadata: {} };
    const service = createCombatRuntimeService({ getContext: () => ctx });
    const source = { ...unit('a', key), emotionState: { level: 4 }, resource: 8, maxResource: 8 };
    const start = await service.startEncounterFromLoadouts([source, unit('b', mo)], { seed: 'manifest' });
    const play = (skillId, revision = 0) => service.resolveEncounterRound({ encounterId: start.encounterId, revision,
        slots: [{ actorId: 'a', slotId: 'a', campId: 'a', speed: 5, skillId, targetSlotId: 'b' },
            { actorId: 'b', slotId: 'b', campId: 'b', skip: true, speed: 1 }] });
    await assert.rejects(play(horizontal), /unavailable/);
    await play(manifest);
    const resumed = await service.restoreEncounter();
    const active = resumed.combatants[0];
    assert.ok(canSelect(active, vertical) && canSelect(active, horizontal) && !canSelect(active, manifest));
    const broken = applyStaggerDamage(active, active.stagger).state;
    const recovered = onSceneEndStaggerRecovery(onSceneEndStaggerRecovery(broken));
    assert.ok(canSelect(recovered, vertical) && !canSelect(recovered, horizontal) && !canSelect(recovered, manifest));
    await play(horizontal, resumed.revision);
});

test('shared E.G.O. casts once across allies and mass targets, pays once, survives restore outside piles', async () => {
    const ctx = { chatId: 'test', chatMetadata: {} };
    const service = createCombatRuntimeService({ getContext: () => ctx });
    const allies = [unit('a', key), unit('c', mo, 'a')];
    for (const a of allies) a.emotionState = { level: 3 };
    const start = await service.startEncounterFromLoadouts([...allies, unit('b', mo), unit('d', mo, 'b')], { seed: 'mass' });
    const skillId = 'test.shared';
    const slots = [{ actorId: 'c', slotId: 'c', campId: 'a', speed: 1, skillId, targetSlotId: 'b' },
        { actorId: 'b', slotId: 'b', campId: 'b', skip: true, speed: 2 }];
    const resolve = slots => service.resolveEncounterRound({ encounterId: start.encounterId, revision: 0, slots });
    assert.ok(!slotOptions(start.combatants[0]).some(p => p.id === skillId));
    assert.ok(slotOptions(start.combatants[1]).some(p => p.id === skillId));
    await assert.rejects(resolve([{ ...slots[0], actorId: 'a', slotId: 'a' }, slots[1]]), /unavailable/);
    await assert.rejects(resolve([...slots, { ...slots[0], actorId: 'a', slotId: 'a' }]), /unavailable/);
    const result = await resolve(slots);
    assert.equal(result.roundSummaries.length, 2);
    const [a, c, b, d] = (await service.restoreEncounter()).combatants;
    assert.equal(c.resource, 2);
    assert.ok(b.hp < b.maxHp && d.hp < d.maxHp);
    for (const ally of [a, c]) {
        const e = ally.egoPool.find(e => e.pageId === skillId);
        assert.equal(e.cooldownRemaining, 6);
        assert.ok(isEgoPageAvailable(tickEgoCooldowns([e], 6)[0], 3));
        assert.ok(![...ally.handPages, ...ally.deck, ...ally.discardPile].some(p => p.id === skillId));
    }
});
