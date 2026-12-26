import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { atTime, planScene, posesFor, projectBattle, reportCues } from '../lib/battle.js';
import { buildPack, parseDraft, template } from '../lib/drafts.js';
import { endpoint, promptFor } from '../lib/generate.js';
import { frameAt, frameBox, imageHeader, orderedFiles, validateMeta } from '../lib/media.js';
import { mergeProject } from '../lib/library.js';

test('自然排序、非整除切格、帧序及输入上限', () => {
    assert.deepEqual(orderedFiles([{ name: 'x10.png' }, { name: 'x2.png' }]).map(f => f.name), ['x2.png', 'x10.png']);
    const m = validateMeta({ name: '点灯人', pose: 'idle', sheet: true, cols: 3, rows: 2, order: [5, 1], fps: 10, loop: true }, 1);
    assert.deepEqual(frameBox(m, 0, [{ width: 101, height: 59 }]), [0, 67, 29, 34, 30]);
    assert.deepEqual(frameBox(m, 1, [{ width: 101, height: 59 }]), [0, 33, 0, 34, 29]);
    assert.equal(frameAt(m, 250), 0);
    assert.equal(frameAt({ ...m, loop: false }, 259), 1);
    assert.throws(() => validateMeta({ ...m, order: [3, 3] }, 1));
    assert.throws(() => validateMeta({ ...m, order: [6] }, 1));
    assert.throws(() => validateMeta(m, 2));
    assert.throws(() => validateMeta({ ...m, cols: 33 }, 1));
    const fake = new Uint8Array(32);
    const view = new DataView(fake.buffer);
    [0x89504e47, 0x0d0a1a0a, 13, 0x49484452, 16384, 8].forEach((v, i) => view.setUint32(i*4, v));
    assert.throws(() => imageHeader(fake), /最长边/);
});

test('模型字段白名单、双规则草稿与资产碰撞保护', () => {
    for (const mode of ['lor', 'lc']) {
        const draft = template(mode, '点灯人');
        draft.id = 'untrusted';
        draft.skills[0].onUse = [{ op: 'bad' }];
        const parsed = parseDraft('\x60\x60\x60json\n' + JSON.stringify(draft) + '\n\x60\x60\x60', mode);
        assert.notEqual(parsed.id, draft.id);
        const pack = buildPack(parsed);
        assert.equal(pack.length, 4);
        assert.equal(pack[1].onUse, undefined);
        if (mode === 'lor') {
            assert.equal(pack[0].deckPageIds.length, 9);
            assert.equal(pack[2].dice[0].category, 'defense');
        } else assert.equal(pack[0].skillSlots.skill3Id, pack[3].id);
        assert.deepEqual(buildPack(parsed), pack);
        assert.throws(() => buildPack({ ...parsed, speedMax: 0 }));
        assert.throws(() => buildPack({ ...parsed, skills: Array(3).fill(parsed.skills[0]) }));
        const pkg = mergeProject({ clips: [{ meta: { id: 'a', slot: 's' } }], drafts: [parsed] }, [{ id: 'b', slot: 's' }], [parsed]);
        assert.equal(pkg.skipped, 2);
    }
    assert.throws(() => parseDraft('{"mode":"lc"}', 'lor'));
    assert.throws(() => endpoint('https://account:secret@example.net/v1'));
    assert.throws(() => endpoint('https://example.net/?key=secret'));
    assert.equal(endpoint('http://127.0.0.1:8000/v1/').pathname, '/v1/images/generations');
    assert.match(promptFor({ pose: 'attack', sheet: true, cols: 4, rows: 2, brief: '挥剑' }), /8 sequential/);
});

const units = [
    { name: '甲', id: 'a', hp: 20, maxHp: 20, faction: '我方' },
    { name: '乙', id: 'b', hp: 20, maxHp: 20, faction: '敌方' },
];
const report = '已结算行动：\n1. 甲 使用 探路 对 乙：拼点胜；伤害 7；状态 无；资源 -\n' +
    '2. 乙 使用 探路 对 甲：跳过（目标已败北）；伤害 0；状态 无；资源 -\n当前可观察状态：';

test('战斗演出只保留快照，不猜重名动作，不重复播放旧结算', () => {
    const start = projectBattle({ encounter: { encounterId: 'e', revision: 1, combatants: units } }, null, 'start');
    const next = projectBattle({ encounterId: 'e', revision: 2, units, reportText: report }, start);
    assert.equal(next.cues.length, 1);
    assert.equal('reportText' in next, false);
    assert.equal(reportCues(report, [...units, { ...units[0], id: 'z' }]).length, 0);
    assert.equal(projectBattle({ encounterId: 'e', revision: 2, units }, next), next);
    assert.equal(posesFor([{ name: '甲', bind: 'missing', pose: 'idle' }], next.units[0]).idle, undefined);
    const plan = planScene(next, []);
    assert.deepEqual(atTime(plan, 0).actors.map(a => a.pose), ['attack', 'guard']);
    assert.deepEqual(atTime(plan, 400).actors.map(a => a.pose), ['attack', 'hurt']);
    const ended = projectBattle({ encounterId: 'e', revision: 3, units: [units[0], { ...units[1], hp: 0 }] }, next, 'end');
    assert.deepEqual(atTime(planScene(ended, []), 3000).actors.map(a => a.pose), ['victory', 'defeat']);
});

const bridgeFile = new URL('../../ST-TheCity-Combat/runtime/external-bridge.js', import.meta.url);
test('兄弟工程 Combat 真实配装校验与战报格式', { skip: !existsSync(bridgeFile) }, async () => {
    const { createExternalCombatBridge, normalizeExternalCombatants } = await import(bridgeFile);
    const { createLatestCombatReport, formatLatestCombatReportMemoryBlock } = await import('../../ST-TheCity-Combat/storage/temporary-workspace.js');
    const bridge = createExternalCombatBridge();
    for (const mode of ['lor', 'lc']) {
        const draft = template(mode, '点灯人');
        if (mode === 'lc') draft.skills[0].coinPower = -2;
        const assets = bridge.validateEncounterAssets(buildPack(draft), mode);
        const { combatants: [actor] } = normalizeExternalCombatants({ mode, units: [{ name: draft.name, faction: '敌方', maxHp: 130 }],
            lorebookLoadouts: { collectionAssets: assets } });
        assert.equal(actor.metadata.theCityExternal.loadoutSource, 'named');
        assert.equal(actor.skills.length, 3);
        assert.equal(actor.maxHp, mode === 'lc' ? 130 : draft.maxHp);
    }
    const result = { encounterId: 'e', round: 1, combatants: units, roundSummaries: [
        { actor: '甲', target: '乙', skill: '探路', damage: 7, result: '拼点胜' },
    ] };
    const formatted = formatLatestCombatReportMemoryBlock(createLatestCombatReport(result, 2));
    assert.equal(reportCues(formatted, units)[0].actor, 'a');
});
