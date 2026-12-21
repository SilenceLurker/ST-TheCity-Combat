import test from 'node:test';
import assert from 'node:assert/strict';
import { ASSET_KINDS, CITY_TIERS, MAX_APPENDED_PAGE_DICE, validateCodexAsset, validateBlockList } from '../codex/block-schema.js';
import { executeBlockList } from '../codex/block-executor.js';
import { evaluateAssetPowerBudget } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { serializeAssetToWorldInfoEntry, parseWorldInfoEntryToAsset, createWorldInfoCodexAdapter } from '../codex/worldinfo-adapter.js';
import { createPlayerLibraryStore } from '../codex/library-store.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { onSceneEndCounterCleanup } from '../engine/lor-mechanics.js';
import { resolveLcAction } from '../engine/modes/lc.js';
import { SeededRandom } from '../engine/random.js';
import { createI18n } from '../i18n/index.js';

const clone = value => JSON.parse(JSON.stringify(value));
const actor = (name, extra = {}) => ({ id: name, name, hp: 1000, maxHp: 1000, attackLevel: 1, defenseLevel: 1,
    attackPower: 0, defensePower: 0, sanity: 45, statuses: [], ...extra });
const die = (min, max = min, hooks = {}) => ({ category: 'offense', dieType: 'slash', min, max, hooks });
const counter = value => ({ ...die(value), category: 'counter', reusable: true });
const lor = (attackerSkill, extra = {}) => resolveLorAction({ round: 1, attacker: actor('A'), defender: actor('B'),
    attackerSkill, rng: new SeededRandom('phase3a-lor'), ...extra });
const lcSkill = (extra = {}) => ({ kind: 'skill_lc', id: 'lc.test', name: 'test', basePower: 4, coinPower: 0,
    coins: [{ coinKind: 'normal' }], ...extra });
const lc = (attackerSkill, extra = {}) => resolveLcAction({ round: 1, attacker: actor('A'), defender: actor('B'),
    attackerSkill, rng: new SeededRandom('phase3a-lc'), ...extra });
const equipment = (kind, extra = {}) => validateCodexAsset({ kind, id: kind, name: kind, ...extra });
const effect = { kind: 'effect', id: 'passive.effect', name: 'effect', execute: [{ op: 'addShield', who: 'self', amount: '2' }] };

test('equipment defaults, metadata, skills, resistances and licensing validate deterministically', () => {
    assert.equal(ASSET_KINDS.KEY_PAGE_LOR, 'key_page_lor');
    assert.equal(ASSET_KINDS.IDENTITY_LC, 'identity_lc');
    const key = equipment('key_page_lor');
    assert.deepEqual([key.system, key.maxHp, key.maxStagger, key.maxLight, key.passiveCostLimit], ['lor', 80, 40, 3, 8]);
    assert.deepEqual(key.speedDice, [{ min: 2, max: 6 }]);
    assert.deepEqual(key.hpResistances, { slash: 1, pierce: 1, blunt: 1 });
    assert.deepEqual(key.staggerResistances, key.hpResistances);
    assert.deepEqual(key.passives, []);
    assert.deepEqual(key.lootTable, []);
    assert.equal(key.license, 'CC-BY-NC-SA-4.0');
    const identity = equipment('identity_lc');
    assert.deepEqual([identity.system, identity.maxHp, identity.speedMin, identity.speedMax, identity.defenseLevelOffset], ['lc', 150, 3, 6, 0]);
    assert.deepEqual(identity.staggerThresholds, [0.7, 0.4]);
    assert.deepEqual(identity.skillSlots, { skill1Id: '', skill2Id: '', skill3Id: '', defenseSkillId: '' });
    assert.deepEqual(validateCodexAsset(identity), identity);
});

test('embedded effect passives, sin conditions, page links and loot survive normalization', () => {
    const key = equipment('key_page_lor', { passives: [{ id: 'passive', name: '被动', cost: 3, effect }],
        exclusivePageIds: ['exclusive'], deckPageIds: ['page1'], lootTable: [{ assetId: 'page1', dropMode: 'first_clear' }] });
    assert.deepEqual(key.passives[0].effect, validateCodexAsset(effect));
    assert.equal(key.passives[0].cost, 3);
    assert.equal(key.lootTable[0].dropMode, 'first_clear');
    const identity = equipment('identity_lc', { skillSlots: { skill1Id: 'S1' }, combatPassives: [
        { id: 'C', name: '战斗', sinCondition: { sin: 'wrath', mode: 'owned', count: 3 }, effect },
    ], supportPassives: [{ id: 'S', name: '支援', sinCondition: { sin: 'gloom', mode: 'resonance', count: 2 } }] });
    assert.equal(identity.skillSlots.skill1Id, 'S1');
    assert.equal(identity.skillSlots.skill2Id, '');
    assert.equal(identity.combatPassives[0].sinCondition.count, 3);
    assert.equal(identity.supportPassives[0].sinCondition.mode, 'resonance');
});

test('equipment rejects malformed stats, passive definitions, arrays and resistance ranges', () => {
    for (const fields of [
        { maxHp: 0 }, { maxHp: 100000 }, { maxHp: '80' }, { maxStagger: 0 }, { maxLight: 10 },
        { speedDice: [] }, { speedDice: Array.from({ length: 7 }, () => ({ min: 1, max: 2 })) },
        { speedDice: [{ min: 0, max: 2 }] }, { speedDice: [{ min: 3, max: 2 }] },
        { hpResistances: { slash: 0 } }, { staggerResistances: { blunt: 2.1 } },
        { hpResistances: { pierce: Infinity } }, { passiveCostLimit: -1 },
        { passives: Array.from({ length: 13 }, () => ({ id: 'a', name: 'a', cost: 1 })) },
        { passives: [{ id: 'a', name: 'a', cost: -1 }] }, { passives: [{ id: 'a', name: 'a', effect: lcSkill() }] },
        { exclusivePageIds: [3] }, { lootTable: [{ assetId: 'x', dropMode: 'invalid' }] },
    ]) assert.throws(() => equipment('key_page_lor', fields));
    for (const fields of [
        { speedMin: 0 }, { speedMin: 7, speedMax: 6 }, { defenseLevelOffset: 1.5 },
        { staggerThresholds: [0.4, 0.7] }, { staggerThresholds: [0.7, 0.7] }, { staggerThresholds: [0] },
        { staggerThresholds: [1] }, { skillSlots: { skill1Id: 4 } },
        { combatPassives: [{ id: 'P', name: 'P', sinCondition: { sin: 'unknown', mode: 'owned', count: 1 } }] },
        { supportPassives: [{ id: 'P', name: 'P', sinCondition: { sin: 'wrath', mode: 'unknown', count: 1 } }] },
    ]) assert.throws(() => equipment('identity_lc', fields));
});

test('both equipment kinds round trip through worldbook providers and unlock in player libraries', async () => {
    const books = new Map();
    const adapter = createWorldInfoCodexAdapter({ loadWorldInfo: async name => books.get(name) ?? null,
        saveWorldInfo: async (name, data) => books.set(name, clone(data)), listWorldNames: async () => [...books.keys()] });
    const store = createPlayerLibraryStore({ worldInfoAdapter: adapter });
    for (const asset of [equipment('key_page_lor'), equipment('identity_lc')]) {
        const entry = serializeAssetToWorldInfoEntry(asset, 7);
        assert.equal(entry.disable, true);
        assert.deepEqual(parseWorldInfoEntryToAsset(entry), asset);
        await adapter.upsertAssetToBook('equipment', asset);
        assert.equal((await store.unlockAssets([asset])).added[0].kind, asset.kind);
        assert.equal((await store.unlockAssets([asset])).skippedDuplicates[0], asset.id);
        const listed = await store.listUnlockedAssets({ kind: asset.kind });
        assert.equal(listed.length, 1);
        assert.deepEqual(listed[0].budget, evaluateAssetPowerBudget(asset));
    }
    assert.equal((await adapter.readAssetsFromBook('equipment')).assets.length, 2);
});

test('equipment scores cover all city tiers and count speed, resistances and embedded passives', () => {
    const tiers = [1, 65, 150, 250, 400, 550, 800].map(maxHp => evaluateAssetPowerBudget(equipment('key_page_lor', {
        maxHp, maxStagger: 1, maxLight: 0, speedDice: [{ min: 1, max: 1 }],
    })).tier.id);
    assert.deepEqual(tiers, CITY_TIERS.map(tier => tier.id));
    const baseline = evaluateAssetPowerBudget(equipment('key_page_lor')).score;
    for (const fields of [{ speedDice: [{ min: 2, max: 6 }, { min: 2, max: 6 }] },
        { hpResistances: { slash: 0.25 } }, { passives: [{ id: 'P', name: 'P', cost: 1, effect }] }]) {
        assert.ok(evaluateAssetPowerBudget(equipment('key_page_lor', fields)).score > baseline);
    }
});

test('boss equipment bypasses player cost warnings but both exile thresholds remain enforced', async () => {
    const player = equipment('key_page_lor', { maxHp: 6000 });
    const boss = equipment('key_page_lor', { id: 'boss', maxHp: 6000, cardRole: 'boss_gimmick' });
    const huge = equipment('identity_lc', { id: 'huge', maxHp: 99999, cardRole: 'boss_gimmick' });
    assert.equal(evaluateAssetPowerBudget(player).exiledToOutskirts, true);
    assert.equal(evaluateAssetPowerBudget(boss).exiledToOutskirts, false);
    assert.equal(evaluateAssetPowerBudget(boss).suggestedCost, 0);
    assert.equal(evaluateAssetPowerBudget(huge).exiledToOutskirts, true);
    const result = await createPlayerLibraryStore().unlockAssets([player, boss, huge]);
    assert.deepEqual(result.added.map(asset => asset.id), ['boss']);
    assert.deepEqual(result.rejected.map(entry => entry.assetId), [player.id, 'huge']);
});

test('ancient rules is strictly single-target, positively budgeted and has a licensed two-cost preset', () => {
    for (const who of ['all_allies', 'all_enemies', 'random_allies', 'random_enemies', 'lowest_hp_ally']) {
        assert.throws(() => validateBlockList([{ op: 'setCounterPersistence', who }]));
    }
    for (const who of ['self', 'target']) {
        const result = executeBlockList([{ op: 'setCounterPersistence', who }], { mode: 'skill' });
        assert.equal(result.state[who].persistCounterDiceThisScene, true);
        assert.equal(result.state.modifiers.counterPersistenceGranted, true);
        assert.match(result.trace[0].text, /古老规则/);
    }
    assert.equal(evaluateAssetPowerBudget({ kind: 'effect', execute: [{ op: 'setCounterPersistence', who: 'self' }] }).score, 28);
    const preset = validateCodexAsset(BUILTIN_CODEX_PRESETS.find(asset => asset.id === 'lor.page.ancient_rules'));
    assert.equal(preset.dice.length, 0);
    assert.deepEqual(preset.onUse.map(block => block.op), ['setCounterPersistence']);
    assert.equal(preset.cost, 2);
    assert.equal(preset.license, 'CC-BY-NC-SA-4.0');
    const budget = evaluateAssetPowerBudget(preset);
    assert.equal(budget.suggestedCost, 2);
    assert.equal(budget.costWarning, '');
    assert.equal(budget.tierFloor?.tierId, 'star_of_the_city');
    assert.equal(budget.tier.id, 'star_of_the_city');
    assert.ok(preset.keywords.includes('equip'));
    assert.throws(() => validateCodexAsset({
        ...preset,
        dice: [{ category: 'offense', dieType: 'slash', min: 3, max: 6 }],
    }), RangeError);
    assert.ok(preset.rpDescription.length > 0);
});

test('ordinary used counters expire at page end while protected counters intercept a second page', () => {
    const initial = actor('B', { counterDice: [counter(6)] });
    const ordinary = lor({ dice: [die(1)] }, { defender: initial });
    assert.equal(ordinary.damage.toAttacker, 5);
    assert.equal(ordinary.defender.counterDice.length, 0);
    const unused = lor({ dice: [die(1)] }, { defender: actor('B', { counterDice: [counter(6), counter(7)] }) });
    assert.equal(unused.defender.counterDice.length, 1);
    assert.equal(unused.defender.counterDice[0].min, 7);
    const enabled = executeBlockList([{ op: 'setCounterPersistence' }], { mode: 'skill', self: initial }).state.self;
    const first = lor({ dice: [die(1)] }, { defender: enabled });
    assert.equal(first.defender.counterDice.length, 1);
    const second = lor({ dice: [die(1)] }, { defender: first.defender });
    assert.equal(second.damage.toAttacker, 5);
    assert.equal(second.defender.counterDice.length, 1);
    assert.equal(initial.persistCounterDiceThisScene, undefined);
});

test('the ancient rules preset only grants counter persistence without creating dice of its own', () => {
    const ancient = BUILTIN_CODEX_PRESETS.find(asset => asset.id === 'lor.page.ancient_rules');
    const bare = lor({ dice: [die(1)] }, { defenderSkill: ancient });
    assert.equal(bare.defender.persistCounterDiceThisScene, true);
    assert.equal((bare.defender.counterDice ?? []).length, 0);
    assert.equal(bare.damage.toDefender, 1);

    const withStandby = lor({ dice: [die(1)] }, {
        defender: actor('B', { counterDice: [counter(6)] }),
        defenderSkill: ancient,
    });
    assert.equal(withStandby.defender.persistCounterDiceThisScene, true);
    assert.equal(withStandby.defender.counterDice.length, 1);
    assert.ok(withStandby.damage.toAttacker >= 5);
    const next = lor({ dice: [die(1)] }, { defender: withStandby.defender });
    assert.equal(next.defender.counterDice.length, 1);
    assert.ok(next.damage.toAttacker >= 5);
});

test('persistent counters ignore non-shatter destruction but still break on losses and draws', () => {
    const attackerSkill = { onUse: [{ op: 'destroyTargetNextDie', count: '1' }], dice: [die(1)] };
    const initial = actor('B', { counterDice: [counter(6)] });
    assert.equal(lor(attackerSkill, { defender: initial }).defender.counterDice.length, 0);
    const protectedActor = { ...initial, persistCounterDiceThisScene: true };
    const protectedResult = lor(attackerSkill, { defender: protectedActor });
    assert.equal(protectedResult.damage.toAttacker, 5);
    assert.equal(protectedResult.defender.counterDice.length, 1);
    for (const value of [6, 9]) assert.equal(lor({ dice: [die(value)] }, { defender: protectedActor }).defender.counterDice.length, 0);
    assert.equal(protectedActor.counterDice.length, 1);
});

test('scene cleanup is immutable, clears protection/counters and preserves unrelated actor state', () => {
    const initial = actor('B', { persistCounterDiceThisScene: true, counterDice: [counter(6)] });
    const next = onSceneEndCounterCleanup(initial);
    assert.equal(next.persistCounterDiceThisScene, false);
    assert.deepEqual(next.counterDice, []);
    assert.equal(next.hp, initial.hp);
    assert.equal(initial.counterDice.length, 1);
    assert.deepEqual(onSceneEndCounterCleanup(next), next);
});

test('onHit conditions append at the page tail and low rolls do not append', () => {
    const hooks = { onHit: [{ op: 'if', condition: 'event.rolled >= 7', body: [
        { op: 'appendPageDie', min: '3', max: '3' },
    ] }] };
    const high = lor({ dice: [die(7, 7, hooks), die(1)] });
    assert.deepEqual(high.clashes.map(clash => clash.attackRoll), [7, 1, 3]);
    assert.equal(high.damage.toDefender, 11);
    const low = lor({ dice: [die(6, 6, hooks)] });
    assert.equal(low.clashes.length, 1);
    assert.equal(low.damage.toDefender, 6);
});

test('clash payloads contain own roll bounds and extrema, including losing/drawn/defense hooks', () => {
    const append = [{ op: 'if', condition: 'event.rolled >= 7', body: [{ op: 'appendPageDie', min: '2', max: '2' }] }];
    const win = lor({ dice: [die(7, 7, { onClashWin: append })] }, { defenderSkill: { dice: [die(1)] } });
    assert.equal(win.damage.toDefender, 8);
    const event = win.hookTrace.find(entry => entry.hookName === 'onClashWin');
    assert.deepEqual([event.rolled, event.min, event.max, event.isMax, event.isMin, event.damage, event.staggerDamage], [7, 7, 7, false, false, 0, 0]);
    const lose = lor({ dice: [die(1, 1, { onClashLose: [{ op: 'modifyPower', amount: 'event.rolled' }] })] },
        { defenderSkill: { dice: [die(9)] } });
    assert.equal(lose.hookTrace.find(entry => entry.hookName === 'onClashLose').rolled, 1);
    const draw = lor({ dice: [die(3, 3, { onClashDraw: [{ op: 'appendPageDie', min: '1', max: '1' }] })] },
        { defenderSkill: { dice: [die(3)] } });
    assert.equal(draw.clashes.length, 2);
    for (const [dieType, hookName] of [['block', 'onBlockSuccess'], ['evade', 'onEvadeSuccess']]) {
        const block = lor({ dice: [die(5, 5, { [hookName]: [{ op: 'appendPageDie', min: '2', max: '2' }] })]
            .map(d => ({ ...d, dieType, category: 'defense' })) }, { defenderSkill: { dice: [die(1)] } });
        assert.equal(block.hookTrace.find(entry => entry.hookName === hookName).rolled, 5);
        assert.equal(block.clashes.length, 2);
    }
});

test('a variable die extrema reflects the actual raw roll rather than power-modified total', () => {
    const result = lor({ dice: [die(1, 2, { onRoll: [{ op: 'modifyPower', amount: '50' }],
        onHit: [{ op: 'appendPageDie', min: '1', max: '1' }] })] });
    const hit = result.hookTrace.find(entry => entry.hookName === 'onHit');
    assert.equal(hit.isMax, hit.rolled === 2);
    assert.equal(hit.isMin, hit.rolled === 1);
    assert.deepEqual([hit.min, hit.max], [1, 2]);
    assert.equal(result.clashes[0].attackTotal, hit.rolled + 50);
});

test('appended dice are hook-free and bounded to eight per execution and eight total dice per page', () => {
    assert.equal(MAX_APPENDED_PAGE_DICE, 8);
    const repeat = [{ op: 'repeat', times: '16', body: [{ op: 'appendPageDie', min: '2', max: '2' }] }];
    const executed = executeBlockList(repeat, { mode: 'skill' });
    assert.equal(executed.state.modifiers.appendedPageDice.length, 8);
    assert.ok(executed.state.modifiers.appendedPageDice.every(die => Object.keys(die.hooks).length === 0));
    const result = lor({ dice: [die(7, 7, { onHit: repeat }), die(7, 7, { onHit: repeat })] });
    assert.equal(result.clashes.length, 8);
    assert.equal(result.damage.toDefender, 26);
    const stored = lor({ onUse: [{ op: 'appendPageDie', category: 'counter', min: '4', max: '4' }], dice: [die(1)] });
    assert.equal(stored.clashes.length, 1);
    assert.equal(stored.attacker.counterDice.length, 1);
});

test('LC no-hook formula and structured paths preserve damage, RNG and report behavior', () => {
    const rngA = new SeededRandom('legacy-structured');
    const rngB = new SeededRandom('legacy-structured');
    const old = lc({ name: 'same', basePower: 4, formula: '{+2}{+2}' }, { rng: rngA });
    const modern = lc(lcSkill({ name: 'same', coinPower: 2, coins: [{}, {}] }), { rng: rngB });
    assert.deepEqual(old.damage, modern.damage);
    assert.equal(old.reportText, modern.reportText);
    assert.deepEqual(rngA.draws, rngB.draws);
    assert.deepEqual(old.hookTrace, []);
});

test('LC preattack status growth, base/coin power, percentage and reuse take effect with exact replay', () => {
    const skill = lcSkill({ coinPower: 2, onBeforeAttack: [
        { op: 'modifyBasePower', amount: '1' },
        { op: 'modifyCoinPower', amount: "min(3, floor(status(target, '流血') / 3))" },
        { op: 'modifyClashPower', amount: '10' }, { op: 'modifyDamagePct', percent: '50' }, { op: 'reuseCoin', times: '1' },
    ] });
    const input = { defender: actor('B', { statuses: { 流血: { stacks: 9, count: 0 } } }) };
    const rngA = new SeededRandom('phase3a-growth');
    const rngB = new SeededRandom('phase3a-growth');
    const a = lc(skill, { ...input, rng: rngA });
    const b = lc(skill, { ...input, rng: rngB });
    assert.deepEqual(a, b);
    assert.deepEqual(rngA.draws, rngB.draws);
    assert.equal(rngA.drawCount, 2);
    const expected = rngA.draws.reduce((sum, draw) => sum + Math.floor((5 + (draw.value < 0.95 ? 5 : 0)) * 1.5), 0);
    assert.equal(a.damage.toDefender, expected);
    assert.equal(a.defender.hp, 1000 - expected);
    assert.equal(a.hookTrace[0].hookName, 'onBeforeAttack');
});

test('LC clash-only power decides R but does not enter unopposed or S-stage damage', () => {
    const skill = lcSkill({ onBeforeAttack: [{ op: 'modifyClashPower', amount: '10' }] });
    const clash = lc(skill, { defenderSkill: lcSkill({ id: 'D', basePower: 5 }) });
    assert.equal(clash.flags.attackerWins, true);
    assert.equal(clash.damage.toDefender, 4);
    assert.equal(lc(skill).damage.toDefender, 4);
    assert.equal(lc(lcSkill({ onBeforeAttack: [{ op: 'modifyDamagePct', percent: '-200' }] })).damage.toDefender, 0);
});

test('LC onUse, clash win/lose and heads/tails hit hooks modify the actual actor snapshots', () => {
    const skill = lcSkill({ onUse: [{ op: 'drawCards', who: 'self', amount: '1' }],
        onClashWin: [{ op: 'modifySp', who: 'self', amount: '2' }],
        coins: [{ onHit: [{ op: 'healHp', who: 'self', amount: 'event.damage / 2' }],
            onHeadsHit: [{ op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: 'HEAD', stacks: '1' }],
            onTailsHit: [{ op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: 'TAIL', stacks: '1' }] }] });
    const result = lc(skill, { attacker: actor('A', { hp: 500, sanity: 0 }), defenderSkill: lcSkill({ id: 'D', basePower: 1,
        onClashLose: [{ op: 'addShield', who: 'self', amount: '3' }] }) });
    assert.equal(result.attacker.cardsDrawn, 1);
    assert.equal(result.attacker.hp, 502);
    assert.equal(result.attacker.sanity, 12);
    assert.equal(result.attacker.resource.value, 12);
    assert.equal(result.defender.shield, 3);
    const keys = Object.keys(result.defender.nextSceneStatuses);
    assert.equal(keys.length, 1);
    assert.ok(['HEAD', 'TAIL'].includes(keys[0]));
    assert.ok(result.hookTrace.some(entry => entry.hookName === 'onClashLose'));
});

test('LC reuse from onHit is capped to sixteen extras and hook damage is reflected in totals', () => {
    const skill = lcSkill({ basePower: 1, coins: [{ onHit: [
        { op: 'reuseCoin', times: '99' }, { op: 'dealHpDamage', who: 'target', amount: '1', damageType: 'true' },
    ] }] });
    const rng = new SeededRandom('reuse-limit');
    const result = lc(skill, { rng });
    assert.equal(rng.drawCount, 17);
    assert.equal(result.damage.toDefender, 34);
    assert.equal(result.defender.hp, 966);
    assert.equal(result.hookTrace.filter(entry => entry.hookName === 'onHit').length, 17);
});

test('LC explicit skillBlocks packets and legacy formulas with hooks are supported', () => {
    const legacy = { name: 'legacy', basePower: 4, formula: '{+0}' };
    const packets = { attacker: { onBeforeAttack: [{ op: 'modifyBasePower', amount: '3' }] } };
    assert.equal(lc(legacy, { skillBlocks: packets }).damage.toDefender, 7);
    assert.equal(lc({ ...legacy, onUse: [{ op: 'modifyDamagePct', percent: '50' }] }).damage.toDefender, 6);
    assert.equal(lc(legacy, { skillBlocks: [{ op: 'modifyBasePower', amount: '1' }] }).damage.toDefender, 5);
});

test('LC reused coins replace their own locked contribution instead of repeatedly compounding it', () => {
    const rng = new SeededRandom('reuse-prefix');
    const result = lc(lcSkill({ coinPower: 2, coins: [{}, {}],
        onBeforeAttack: [{ op: 'reuseCoin', times: '1' }] }), { rng });
    assert.equal(rng.drawCount, 4);
    const powers = rng.draws.map(draw => draw.value < 0.95 ? 2 : 0);
    const expected = (4 + powers[0]) + (4 + powers[1])
        + (4 + powers[1] + powers[2]) + (4 + powers[1] + powers[3]);
    assert.equal(result.damage.toDefender, expected);
    assert.equal(result.defender.hp, 1000 - expected);
});

test('LC structured minus and unbreakable coins retain their established settlement semantics', () => {
    const minus = lc(lcSkill({ basePower: 12, coinPower: -2, coins: [{ coinKind: 'minus' }] }));
    assert.ok(minus.damage.toDefender === 10 || minus.damage.toDefender === 12);
    const attackerSkill = lcSkill({ basePower: 10, onUse: [{ op: 'modifyDamagePct', percent: '0' }] });
    const defenderSkill = lcSkill({ id: 'unbreakable', basePower: 3, coins: [{ coinKind: 'unbreakable' }] });
    const result = lc(attackerSkill, { defenderSkill });
    assert.equal(result.flags.unbreakableCounterBy, 'B');
    assert.equal(result.damage.toDefender, 10);
    assert.equal(result.damage.toAttacker, 4);
});

test('LC hook execution rejects nontransactional RNGs while existing no-hook test sources stay compatible', () => {
    const rng = { chance: () => true };
    assert.equal(lc({ name: 'legacy', formula: '{+0}', basePower: 4 }, { rng }).damage.toDefender, 4);
    assert.throws(() => lc(lcSkill({ onBeforeAttack: [{ op: 'modifyBasePower', amount: '1' }] }), { rng }), /SeededRandom/);
});

test('LC broken coin hooks and LoR appended hooks roll back RNG and preserve supplied actors', () => {
    for (const mode of ['lc', 'lor']) {
        const attacker = actor('A');
        const defender = actor('B');
        const before = clone({ attacker, defender });
        const rng = new SeededRandom('failure');
        rng.next('prior');
        const cursor = rng.snapshot();
        const draws = clone(rng.draws);
        const invalid = [{ op: 'modifyBasePower', amount: '1 / 0' }];
        if (mode === 'lc') assert.throws(() => lc(lcSkill({ coins: [{ onHit: invalid }] }), { attacker, defender, rng }));
        else assert.throws(() => lor({ dice: [die(7, 7, { onHit: [
            { op: 'appendPageDie' }, ...invalid,
        ] })] }, { attacker, defender, rng }));
        assert.deepEqual({ attacker, defender }, before);
        assert.deepEqual(rng.snapshot(), cursor);
        assert.deepEqual(rng.draws, draws);
    }
});

test('new equipment labels, block labels, fields and category options are present in both languages', () => {
    for (const locale of ['zh-CN', 'en-US']) {
        const i18n = createI18n({ locale });
        for (const key of ['app.asset.key_page_lor', 'app.asset.identity_lc', 'blocks.ops.setCounterPersistence',
            'blocks.ops.appendPageDie', 'blocks.fields.category', 'blocks.options.offense', 'blocks.options.defense',
            'blocks.options.counter', 'equipment.skillSlots', 'equipment.staggerThresholds']) {
            assert.equal(i18n.hasKey(key), true);
            assert.notEqual(i18n.t(key), key);
        }
    }
});
