import assert from 'node:assert/strict';
import test from 'node:test';

import { validateCodexAsset } from '../codex/block-schema.js';
import {
    convertMoonSkillToLcAsset,
    importExternalAssetsToBridge,
    parseExternalImportPayload,
} from '../codex/external-importer.js';
import { createCombatRuntimeService } from '../runtime/CombatRuntimeService.js';
import {
    EXTERNAL_COMBAT_EVENTS,
    buildExternalSettlementPayload,
    createExternalCombatBridge,
    normalizeExternalCombatants,
} from '../runtime/external-bridge.js';

function createMockContext() {
    const metadata = {};
    return {
        chatId: 'chat_external_bridge_test',
        chat_metadata: metadata,
        characters: [],
        name1: 'User',
    };
}

function createMockLorebookBridge() {
    const collection = [];
    const persona = [];
    const character = [];
    return {
        collection,
        persona,
        character,
        async saveToCollection(asset) {
            collection.push(asset);
            return { ok: true, id: asset.id };
        },
        async saveAssetToScope({ scope, asset, alsoCollect }) {
            if (alsoCollect) collection.push(asset);
            const bucket = scope === 'persona' ? persona : character;
            bucket.push(asset);
            return { ok: true, bookName: `${scope}-TC-Combat`, uid: 9000 + bucket.length - 1, asset };
        },
    };
}

test('convertMoonSkillToLcAsset converts Moon Project skill with unbreakable coins and effects', () => {
    const moonSkill = {
        名称: '血刃',
        类别: '战斗',
        罪孽: '暴怒',
        攻击类型: '斩击',
        基础威力: 4,
        硬币: [
            { 威力: 3, 类型: '普通', 命中效果: [{ type: '获得护盾', 目标: '自己', 数值: 6 }] },
            { 威力: 3, 类型: '不可摧毁', 命中效果: [{ type: '施加状态', 目标: '敌人', 状态: '流血', 层数: 2, 强度: 3 }] },
            { 威力: 2, 类型: '普通', 命中效果: [{ type: '震颤引爆', 目标: '敌人' }] },
        ],
        攻击等级修正: 2,
        攻击容量: 2,
        描述: '以血祭刃的狂暴斩击。',
        effects: [
            { type: '调整数值', 时机: '使用时', 目标: '自己', 生命: 5, SP: 3 },
        ],
    };

    const asset = convertMoonSkillToLcAsset(moonSkill, { owner: '测试角色' });
    const validated = validateCodexAsset(asset);
    assert.equal(validated.kind, 'skill_lc');
    assert.equal(validated.name, '血刃');
    assert.equal(validated.sinAffinity, 'wrath');
    assert.equal(validated.damageType, 'slash');
    assert.equal(validated.basePower, 4);
    assert.equal(validated.coinPower, 3);
    assert.equal(validated.offenseLevelOffset, 2);
    assert.equal(validated.attackWeight, 2);
    assert.equal(validated.coins.length, 3);
    assert.equal(validated.coins[0].coinKind, 'normal');
    assert.equal(validated.coins[0].onHit[0].op, 'addShield');
    assert.equal(validated.coins[1].coinKind, 'unbreakable');
    assert.equal(validated.coins[1].onHit[0].op, 'applyStatus');
    assert.equal(validated.coins[2].onHit[0].op, 'triggerStatusNow');
    assert.equal(validated.onUse.length, 2);
    assert.equal(validated.onUse[0].op, 'healHp');
    assert.equal(validated.onUse[1].op, 'modifySp');
});

test('parseExternalImportPayload parses multi-owner Moon library and skips invalid entries', () => {
    const library = {
        通用: {
            利刃斩击: {
                名称: '利刃斩击',
                罪孽: '暴怒',
                攻击类型: '斩击',
                基础威力: 4,
                硬币: [{ 威力: 3, 类型: '普通' }, { 威力: 3, 类型: '普通' }],
            },
            坏条目: { 备注: '没有威力与硬币' },
        },
        良秀: {
            赤眼: {
                名称: '赤眼',
                罪孽: '色欲',
                攻击类型: '斩击',
                基础威力: 5,
                硬币威力: [4, 4],
                硬币类型: ['普通', '不可摧毁'],
            },
        },
    };

    const parsed = parseExternalImportPayload(JSON.stringify(library));
    assert.equal(parsed.format, 'moon_skill_library');
    assert.equal(parsed.assets.length, 2);
    assert.deepEqual(parsed.assets.map(a => a.name).sort(), ['利刃斩击', '赤眼']);
});

test('importExternalAssetsToBridge routes to global collection and scoped loadout books', async () => {
    const mockBridge = createMockLorebookBridge();
    const assets = parseExternalImportPayload({
        名称: '重斩',
        罪孽: '傲慢',
        攻击类型: '打击',
        基础威力: 5,
        硬币: [{ 威力: 4, 类型: '普通' }],
    }).assets;

    const r1 = await importExternalAssetsToBridge(mockBridge, assets, { target: 'collection' });
    assert.equal(r1.imported.length, 1);
    assert.equal(mockBridge.collection.length, 1);
    assert.equal(mockBridge.persona.length, 0);

    const r2 = await importExternalAssetsToBridge(mockBridge, assets, { target: 'persona', syncRpSummary: true });
    assert.equal(r2.imported.length, 1);
    assert.equal(mockBridge.persona.length, 1);

    const r3 = await importExternalAssetsToBridge(mockBridge, assets, { target: 'character', syncRpSummary: true });
    assert.equal(r3.imported.length, 1);
    assert.equal(mockBridge.character.length, 1);
});

test('normalizeExternalCombatants scales extreme MVU HP while preserving ratio and preferring lorebook loadouts', () => {
    const customLorSkill = validateCodexAsset({
        kind: 'skill_lor',
        id: 'test.custom_lor_slash',
        name: '定制斩击',
        cost: 1,
        range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 5, max: 9 }],
    });

    const { combatants, metaMap, mode } = normalizeExternalCombatants({
        mode: 'lor',
        units: [
            { id: 'p1', name: '玩家', isPlayer: true, hp: 1500, maxHp: 3000, level: 80 },
            { id: 'e1', name: '比娜', faction: '敌人', hp: 2000, maxHp: 2000, level: 85 },
        ],
        lorebookLoadouts: {
            persona: { ownerName: '玩家', activeKeyPage: null, lorSkills: [customLorSkill] },
            character: null,
        },
        hpScaling: 'auto',
    });

    assert.equal(mode, 'LoR');
    assert.equal(combatants.length, 2);
    assert.ok(combatants[0].maxHp <= 280 && combatants[0].maxHp >= 120);
    assert.ok(Math.abs(combatants[0].hp / combatants[0].maxHp - 0.5) < 0.02);
    assert.equal(combatants[0].skills[0].id, 'test.custom_lor_slash');
    assert.ok(combatants[1].skills.length > 0);
    assert.equal(metaMap.get('p1').originalMaxHp, 3000);
});

test('real LoR pages preserve native stats and the external scale across a serialized restore', () => {
    const load = (maxHp, maxStagger) => ({ activeKeyPage: { maxHp, maxStagger },
        lorSkills: [{ kind: 'skill_lor', id: 'p', name: 'test', dice: [{ min: 1, max: 1 }] }] });
    const start = (hp = 3890, hpScaling = 'auto') => normalizeExternalCombatants({ hpScaling,
        units: [{ isPlayer: true, id: 'a', name: '默心', hp, maxHp: 3890, maxStagger: 200 },
            { id: 'b', name: 'Gebura', hp: 120, maxHp: 120 }],
        lorebookLoadouts: { persona: load(130, 70), byName: { Gebura: load(150, 85) } } });
    assert.deepEqual(start().combatants.map(a => [a.hp, a.maxHp, a.stagger, a.maxStagger]), [[130, 130, 70, 70], [150, 150, 85, 85]]);
    const units = [{ id: 'a', name: 'A', level: 90 }, { id: 'b', name: 'B', attackLevel: 1, defenseLevel: 1 }];
    for (const mode of ['lor', 'lc']) {
        const [a, b] = normalizeExternalCombatants({ units, mode }).combatants;
        const level = mode === 'lor' ? 1 : 90;
        assert.deepEqual([a.attackLevel, a.defenseLevel, b.attackLevel, b.defenseLevel], [level, level, 1, 1]);
    }
    const wounded = start(1945);
    assert.equal(wounded.metaMap.get('a').hpSource, 'key_page');
    assert.equal(wounded.combatants[0].hp, 65);
    wounded.combatants[0].stagger = 35;
    const [result] = buildExternalSettlementPayload(JSON.parse(JSON.stringify({ combatants: wounded.combatants }))).units;
    assert.deepEqual([result.mappedOriginalHp, result.mappedOriginalStagger], [1945, 100]);
    assert.equal(start(0).combatants[0].hp, 0);
    assert.equal(start(1945, 'none').combatants[0].hp, 1945);
    assert.equal(start(1945, 'compress').combatants[0].maxHp, 248);
});

test('createExternalCombatBridge runs full LoR lifecycle and emits proportional settlement events', async () => {
    const ctx = createMockContext();
    const service = createCombatRuntimeService({
        getContext: () => ctx,
        storageMode: 'standalone',
    });
    const events = [];
    const bridge = createExternalCombatBridge({
        service,
        getLorebookHost: () => null,
        openPanel: async () => true,
        refreshPanel: () => {},
        dispatchEvent: (name, detail) => events.push({ name, detail }),
    });

    const started = await bridge.startExternalEncounter({
        mode: 'lor',
        seed: 'bridge-lor-seed-1',
        units: [
            { id: 'u_player', name: '测试主角', isPlayer: true, hp: 2000, maxHp: 2000, level: 70 },
            { id: 'u_enemy', name: '测试来宾', faction: '敌人', hp: 1000, maxHp: 1000, level: 60 },
        ],
    });
    assert.equal(started.encounter.active, true);
    assert.equal(events[0].name, EXTERNAL_COMBAT_EVENTS.STARTED);

    const enc = started.encounter;
    const pHand = enc.combatants[0].handPages;
    const eHand = enc.combatants[1].handPages;
    assert.ok(pHand.length > 0 && eHand.length > 0);

    const roundRes = await service.resolveEncounterRound({
        encounterId: enc.encounterId,
        revision: enc.revision,
        slots: [
            { slotId: 's1', actorId: 'u_player', campId: '我方', speed: 6, tieBreak: 0, skillId: pHand[0].id, targetSlotId: 's2' },
            { slotId: 's2', actorId: 'u_enemy', campId: '敌方', speed: 4, tieBreak: 1, skillId: eHand[0].id, targetSlotId: 's1' },
        ],
        chains: [{ chainId: 'c1', anchorSlotId: 's2', orderedSlotIds: ['s1'], clashSlotId: 's1' }],
    });
    const roundPayload = await bridge.notifyRoundResolved(roundRes);
    assert.equal(roundPayload.ended, false);
    assert.equal(roundPayload.units.length, 2);
    assert.ok(roundPayload.units[0].mappedOriginalHp > 0 && roundPayload.units[0].mappedOriginalHp <= 2000);
    assert.equal(events[1].name, EXTERNAL_COMBAT_EVENTS.ROUND_RESOLVED);

    const endRes = await service.endEncounter({
        encounterId: enc.encounterId,
        revision: roundRes.revision,
    });
    const settled = await bridge.notifyEncounterEnded(endRes, roundRes.combatants, roundPayload.reportText);
    assert.equal(settled.ended, true);
    assert.equal(events[2].name, EXTERNAL_COMBAT_EVENTS.SETTLED);
    assert.equal(settled.units.length, 2);
});

test('createExternalCombatBridge supports LC mode and forceReplace of existing encounter', async () => {
    const ctx = createMockContext();
    const service = createCombatRuntimeService({
        getContext: () => ctx,
        storageMode: 'standalone',
    });
    const bridge = createExternalCombatBridge({
        service,
        getLorebookHost: () => null,
        openPanel: async () => true,
    });

    const first = await bridge.startExternalEncounter({
        mode: 'lor',
        seed: 'first-lor',
        units: [
            { id: 'a1', name: '甲', isPlayer: true, hp: 100, maxHp: 100 },
            { id: 'b1', name: '乙', faction: '敌人', hp: 100, maxHp: 100 },
        ],
    });
    assert.equal(first.engineMode, 'LoR');

    const second = await bridge.startExternalEncounter({
        mode: 'lc',
        seed: 'second-lc',
        forceReplace: true,
        units: [
            { id: 'a2', name: '丙', isPlayer: true, hp: 300, maxHp: 300, sanity: 15 },
            { id: 'b2', name: '丁', faction: '敌人', hp: 300, maxHp: 300, sanity: 0 },
        ],
    });
    assert.equal(second.engineMode, 'LC');
    assert.equal(second.encounter.combatants[0].mode, 'LC');
    assert.equal(second.encounter.combatants[0].sanity, 15);
});

test('normalizeExternalCombatants keeps independent HP/stagger resistances and respects activeKeyPage priority', () => {
    const customKeyPage = validateCodexAsset({
        kind: 'key_page_lor',
        id: 'test.key_page.independent_res',
        name: '双抗性核心书页',
        maxHp: 110,
        maxStagger: 60,
        hpResistances: { slash: 0.5, pierce: 1.5, blunt: 1 },
        staggerResistances: { slash: 1.5, pierce: 0.5, blunt: 1 },
    });
    const customLorSkill = validateCodexAsset({
        kind: 'skill_lor',
        id: 'test.skill.independent_res',
        name: '测试斩击',
        cost: 1,
        range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 4, max: 8 }],
    });

    const { combatants } = normalizeExternalCombatants({
        mode: 'lor',
        units: [
            {
                id: 'kp_user',
                name: '核心书页玩家',
                isPlayer: true,
                hp: 110,
                maxHp: 110,
                physicalResistances: { 斩击: 1, 突刺: 1, 打击: 1 },
                staggerResistances: { 斩击: 1, 突刺: 1, 打击: 1 },
            },
            {
                id: 'ext_enemy',
                name: '独立抗性对手',
                faction: '敌人',
                hp: 120,
                maxHp: 120,
                physicalResistances: { 斩击: 0.5, 突刺: 1, 打击: 1.5 },
                staggerResistances: { 斩击: 1.5, 突刺: 0.5, 打击: 1 },
            },
        ],
        lorebookLoadouts: {
            persona: { ownerName: '核心书页玩家', activeKeyPage: customKeyPage, lorSkills: [customLorSkill] },
            character: null,
        },
    });

    // External default all-1s must NOT overwrite activeKeyPage's custom HP/stagger resistances.
    assert.deepEqual(combatants[0].hpResistances, { slash: 0.5, pierce: 1.5, blunt: 1 });
    assert.deepEqual(combatants[0].staggerResistances, { slash: 1.5, pierce: 0.5, blunt: 1 });
    // External custom independent HP & stagger resistances must stay distinct.
    assert.deepEqual(combatants[1].hpResistances, { slash: 0.5, pierce: 1, blunt: 1.5 });
    assert.deepEqual(combatants[1].staggerResistances, { slash: 1.5, pierce: 0.5, blunt: 1 });
});

test('normalizeExternalCombatants passes through 0.1 and 0.0 immunity resistances without falling back to 1.0', () => {
    const { combatants } = normalizeExternalCombatants({
        mode: 'lor',
        units: [
            {
                id: 'tank',
                name: '默心',
                isPlayer: true,
                hp: 130,
                maxHp: 130,
                physicalResistances: { 斩击: 0.1, 突刺: 0.0, 打击: 0.25 },
                staggerResistances: { 斩击: 0.1, 突刺: 0.1, 打击: 0.25 },
            },
        ],
    });
    assert.deepEqual(combatants[0].hpResistances, { slash: 0.1, pierce: 0, blunt: 0.25 });
    assert.deepEqual(combatants[0].staggerResistances, { slash: 0.1, pierce: 0.1, blunt: 0.25 });
});

test('normalizeExternalCombatants auto-matches named Sephirah and assistant librarian decks from collectionAssets', () => {
    const geburaPage = validateCodexAsset({
        kind: 'skill_lor', id: 'geb.slash', name: '大刀纵斩', cost: 2, range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 10, max: 18 }],
    });
    const binahPage = validateCodexAsset({
        kind: 'skill_lor', id: 'bin.fairy', name: '妖灵', cost: 1, range: 'ranged',
        dice: [{ category: 'offense', dieType: 'pierce', min: 4, max: 7 }],
    });
    const assistantPage = validateCodexAsset({
        kind: 'skill_lor', id: 'asst.guard', name: '制式迎击', cost: 1, range: 'melee',
        dice: [{ category: 'defense', dieType: 'block', min: 4, max: 8 }],
    });
    const geburaCore = validateCodexAsset({
        kind: 'key_page_lor', id: 'kp.gebura', name: '卡莉 · 殷红迷雾', maxHp: 150, maxStagger: 85,
        tags: ['LoR', '卡莉', 'Gebura', '殷红迷雾', '语言层'],
        deckPageIds: ['geb.slash'],
    });
    const binahCore = validateCodexAsset({
        kind: 'key_page_lor', id: 'kp.binah', name: '比娜 · 哲学层', maxHp: 145, maxStagger: 80,
        tags: ['LoR', '比娜', 'Binah', '加里翁', '哲学层'],
        deckPageIds: ['bin.fairy'],
    });
    const assistantCore = validateCodexAsset({
        kind: 'key_page_lor', id: 'kp.assistant', name: '图书馆助理司书', maxHp: 92, maxStagger: 50,
        tags: ['LoR', '助理司书'],
        deckPageIds: ['asst.guard'],
    });

    const { combatants } = normalizeExternalCombatants({
        mode: 'lor',
        units: [
            { id: 'u1', name: '默心', isPlayer: true, hp: 130, maxHp: 130 },
            { id: 'e1', name: '卡莉', faction: '敌人', hp: 150, maxHp: 150 },
            { id: 'e2', name: 'Binah', faction: '敌人', hp: 145, maxHp: 145 },
            { id: 'e3', name: '语言层助理司书甲', faction: '敌人', hp: 92, maxHp: 92 },
        ],
        lorebookLoadouts: {
            collectionAssets: [geburaCore, geburaPage, binahCore, binahPage, assistantCore, assistantPage],
        },
    });

    assert.equal(combatants[1].skills[0].id, 'geb.slash');
    assert.equal(combatants[2].skills[0].id, 'bin.fairy');
    assert.equal(combatants[3].skills[0].id, 'asst.guard');
});
