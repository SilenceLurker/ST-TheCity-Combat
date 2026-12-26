import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { atTime, planScene, posesFor, projectBattle, reportCues } from '../lib/battle.js';
import { buildPack, parseDraft, template } from '../lib/drafts.js';
import { endpoint, promptFor } from '../lib/generate.js';
import { frameAt, frameBox, imageHeader, orderedFiles, validateMeta } from '../lib/media.js';
import { mergeProject } from '../lib/library.js';
import { aspectRatio, matchPortrait, referenceWorkflow } from '../lib/reference.js';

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

test('动作立绘优先绑定，重名或绑定冲突不猜测，参考模式才允许空描述', () => {
    const a = { name: 'Nora', pose: 'portrait', bind: 'a' };
    const b = { ...a, bind: 'b' }, fallback = { ...a, bind: '' };
    assert.equal(matchPortrait([a, b, fallback], ' nora ', 'b'), b);
    assert.equal(matchPortrait([a, b, fallback], 'Nora', ''), fallback);
    assert.equal(matchPortrait([a, b], '别的角色', 'a'), null);
    assert.equal(matchPortrait([{ ...a, pose: 'attack' }], 'Nora', 'a'), null);
    assert.throws(() => matchPortrait([a, b], 'Nora', ''), /手选/);
    assert.throws(() => matchPortrait([a], 'Nora', 'b'), /手选/);
    assert.match(promptFor({ pose: 'guard', reference: true }), /identity reference/);
    for (const pose of ['portrait', 'background']) assert.throws(() => promptFor({ pose, reference: true }), /描述/);
    for (const path of ['v1', 'v1/images/generations/', 'v1/images/edits']) {
        assert.equal(endpoint('https://studio.example/api/' + path, true).href, 'https://studio.example/api/v1/images/edits');
    }
    assert.throws(() => endpoint('https://studio.example/custom', true), /地址/);
    assert.equal(aspectRatio(1344, 768), '16:9');
});

test('ComfyUI 仅向工作流输入传图，文案、注释和自定义字段不能冒充图片输入', () => {
    const sd = { seed: 0, width: 768, comfy_placeholders: [{ find: 'stage_reference', replace: 'bad' }] };
    const node = { class_type: 'Example', inputs: { text: '%prompt%', seed: '%seed%', width: '%width%' } };
    const graph = { 1: { ...node, _meta: { title: '%stage_reference%' } } };
    assert.throws(() => referenceWorkflow(graph, sd, '%char_avatar%', 'png'), /图片节点/);
    for (const token of ['%char_avatar%', '%stage_reference%']) {
        graph[1].inputs.image = token;
        const output = referenceWorkflow(graph, sd, '"%stage_reference%"', 'png');
        assert.deepEqual(output[1].inputs, { text: '"%stage_reference%"', image: 'png', seed: 0, width: 768 });
        assert.equal(node.inputs.image, token);
    }
    graph[1].inputs.other = '%user_avatar%';
    assert.throws(() => referenceWorkflow(graph, sd, 'text', 'png'), /用户头像/);
});

const bridgeFile = new URL('../../../runtime/external-bridge.js', import.meta.url);
test('Combat 真实配装校验与战报格式', { skip: !existsSync(bridgeFile) }, async () => {
    const { createExternalCombatBridge, normalizeExternalCombatants } = await import(bridgeFile);
    const { createLatestCombatReport, formatLatestCombatReportMemoryBlock } = await import(new URL('../storage/temporary-workspace.js', bridgeFile));
    const { validateCodexAsset } = await import(new URL('../codex/block-schema.js', bridgeFile));
    const bridge = createExternalCombatBridge();
    for (const mode of ['lor', 'lc']) {
        const draft = template(mode, '点灯人');
        if (mode === 'lc') draft.skills[0].coinPower = -2;
        const pack = buildPack(draft);
        const assets = bridge.validateEncounterAssets?.(pack, mode) ?? pack.map(validateCodexAsset);
        const { combatants: [actor] } = normalizeExternalCombatants({ mode, units: [{ name: draft.name, faction: '敌方', maxHp: 130 }],
            lorebookLoadouts: { collectionAssets: assets } });
        assert.deepEqual(actor.skills.map(skill => skill.id), pack.slice(1).map(asset => asset.id));
        assert.equal(actor.maxHp, mode === 'lc' ? 130 : draft.maxHp);
    }
    const result = { encounterId: 'e', round: 1, combatants: units, roundSummaries: [
        { actor: '甲', target: '乙', skill: '探路', damage: 7, result: '拼点胜' },
    ] };
    const formatted = formatLatestCombatReportMemoryBlock(createLatestCombatReport(result, 2));
    assert.equal(reportCues(formatted, units)[0].actor, 'a');
});
