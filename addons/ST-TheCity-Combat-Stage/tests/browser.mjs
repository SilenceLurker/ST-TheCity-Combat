import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { template } from '../lib/drafts.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.env.STAGE_OUT;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined,
    args: ['--disable-background-networking', '--no-first-run'] });
const p = await browser.newPage({ viewport: { width: 1440, height: 920 }, acceptDownloads: true });
p.setDefaultTimeout(5500);
const errors = [], api = [], hostApi = [];
let mode = 'b64', png;
p.on('pageerror', e => { errors.push(e.message); console.log('Page error', e.stack); });
p.on('dialog', d => void d.accept());
await p.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' };
    if (u.origin === 'https://studio.example' || u.origin === 'https://image.example') {
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        const type = req.headers()['content-type'];
        const data = type?.startsWith('multipart/form-data')
            ? await new Response(req.postDataBuffer(), { headers: { 'content-type': type } }).formData() : req.postDataJSON();
        api.push({ url: u.href, auth: req.headers().authorization, data });
        if (u.hostname === 'image.example') return route.fulfill({ body: Buffer.from(png, 'base64'), contentType: 'image/png', headers: cors });
        if (mode === 'fail') return route.fulfill({ status: 503, body: 'failure', headers: cors });
        const result = mode === 'url' ? { url: 'https://image.example/asset.png' } : { b64_json: png };
        return route.fulfill({ json: { data: [result] }, headers: cors });
    }
    if (u.origin !== 'http://stage.test') return route.abort();
    if (u.pathname.startsWith('/api/')) {
        const data = req.postDataJSON();
        hostApi.push({ path: u.pathname, csrf: req.headers()['x-csrf-token'], data });
        if (u.pathname === '/api/openrouter/image/generate') return route.fulfill({ json: { image: png } });
        if (u.pathname === '/api/sd/comfy/workflow') {
            const graph = { 1: { class_type: 'Text', inputs: { text: '%prompt%', width: '%width%' } } };
            if (data.file_name === 'ref.json') graph[2] = { class_type: 'Image', inputs: { image: '%stage_reference%' } };
            return route.fulfill({ json: JSON.stringify(graph) });
        }
        if (u.pathname === '/api/sd/comfy/generate') return route.fulfill({ json: { data: png } });
        return route.abort();
    }
    if (u.pathname === '/scripts/user.js') return route.fulfill({ contentType: 'text/javascript', body: 'export const getCurrentUserHandle = () => window.account;' });
    if (u.pathname === '/script.js') return route.fulfill({ contentType: 'text/javascript', body: 'export const isGenerating = () => false;' });
    const path = u.pathname.slice(1);
    if (!/^(dev\/|ui\/|lib\/|index\.js)/.test(path)) return route.abort();
    await route.fulfill({ body: await readFile(path), contentType: ({ '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' })[extname(path)] });
});
await p.addInitScript(draft => {
    window.account = localStorage.getItem('account') || 'tester';
    window.sd = { source: 'auto', model: 'test', width: 768, height: 1344 };
    window.calls = [];
    window.role = draft;
    const hooks = new Map();
    window.onChatChange = () => hooks.get('changed')();
    window.TheCityCombat = {
        getActiveEncounter: async () => null,
        validateEncounterAssets: assets => { window.lastPack = assets; return assets; },
    };
    window.SillyTavern = { getContext: () => ({
        extensionSettings: { sd: window.sd },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'local-test' }),
        eventTypes: { CHAT_CHANGED: 'changed', APP_READY: 'ready' },
        eventSource: { on: (key, listener) => hooks.set(key, listener) },
        SlashCommandParser: { commands: { imagine: { callback: async (args, prompt) => {
            window.calls.push({ prompt, quiet: args.quiet, extend: args.extend, width: args.width });
            if (window.hold) return new Promise(r => { window.release = r; });
            return window.response;
        } } } },
        generateRaw: async options => { window.calls.push({ prompt: options.prompt }); return JSON.stringify(window.role); },
    }) };
}, template('lor', '夜巡人'));
const loc = id => p.locator('#' + id);
const click = id => loc(id).click();
const select = (id, value) => loc(id).selectOption(value);
const fill = (id, val) => loc(id).fill(String(val));
const msg = async () => loc('message').textContent();
const expectMsg = async str => {
    try { await loc('message').filter({ hasText: str }).waitFor({ state: 'visible' }); }
    catch (error) { throw new Error('期望 ' + str + '，实际为 ' + await msg(), { cause: error }); }
};
const screen = async name => {
    if (!out) return;
    await p.mouse.move(0, 0);
    await p.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
};
async function download(id) {
    const [file] = await Promise.all([p.waitForEvent('download'), click(id)]);
    return readFile(await file.path());
}
async function grid(cols, rows, count) {
    await click('sheet');
    for (const [key, v] of Object.entries({ cols, rows, count })) {
        await fill(key, v);
        await loc(key).blur();
    }
}
const color = async i => loc('strip').locator('canvas').nth(i).evaluate(c => Array.from(c.getContext('2d').getImageData(71, 24, 1, 1).data));
const file = (name, data) => ({ name, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
const open = async () => {
    await p.goto('http://stage.test/dev/index.html');
    await click('thecity-stage-editor');
    await loc('stage').waitFor();
};
async function start(n1, n2, id) {
    await p.evaluate(({ n1, n2, id }) => {
        const names = ['夜巡人', '流萤', '工匠', '雨鸦', '医师', '守桥人', '北风', '沈南', '快刀', '铁匠', '落叶', '钟摆'];
        window.roster = Array.from({ length: n1+n2 }, (_, i) => ({ id: 'u' + i, faction: i < n1 ? '我方' : '敌方',
            name: names[i], hp: 75, maxHp: 100 }));
        window.dispatchEvent(new CustomEvent('thecity_combat:started', { detail: { encounter: {
            encounterId: id, revision: 1, combatants: window.roster,
        } } }));
    }, { n1, n2, id });
}
try {
    await open();
    assert.equal(await loc('provider').inputValue(), 'tavern');
    const fixtures = await p.evaluate(async () => {
        const { standIn } = await import('/lib/scenery.js');
        function make(w, h, draw) {
            const cv = Object.assign(document.createElement('canvas'), { width: w, height: h });
            draw(cv.getContext('2d'));
            return cv.toDataURL().split(',')[1];
        }
        const solid = color => make(36, 36, c => { c.fillStyle = color; c.fillRect(0, 0, 36, 36); });
        const sheet = make(512, 512, c => {
            c.fillStyle = '#00ff00'; c.fillRect(0, 0, 512, 512);
            for (let i = 0; i < 4; i++) {
                standIn(c, 120 + (i%2)*256, (1+Math.floor(i/2))*256 - 5, 230, false, ['idle', 'attack', 'guard', 'hurt'][i]);
            }
        });
        const keyed = make(24, 24, c => {
            c.fillStyle = '#00ff00'; c.fillRect(0, 0, 24, 24); c.fillStyle = '#0000ff'; c.fillRect(2, 2, 4, 4);
        });
        window.response = 'data:image/png;base64,' + sheet;
        const split = make(33, 32, c => {
            c.fillStyle = '#ff0000'; c.fillRect(0, 0, 16, 32);
            c.fillStyle = '#0000ff'; c.fillRect(16, 0, 17, 32);
        });
        return { red: solid('#ff0000'), blue: solid('#0000ff'), sheet, keyed, split };
    });
    png = fixtures.blue;
    await fill('name', '雨鸦');
    await select('pose', 'hurt');
    await loc('png').setInputFiles([file('frame10.png', fixtures.red), file('frame2.png', fixtures.blue)]);
    await expectMsg('预览已更新');
    assert.deepEqual(await color(0), [0, 0, 255, 255]);
    assert.deepEqual(await color(1), [255, 0, 0, 255]);
    await loc('strip').locator('button').first().click();
    await click('right');
    assert.deepEqual(await color(0), [255, 0, 0, 255]);
    await click('cut');
    assert.equal(await loc('strip').locator('button').count(), 1);
    await click('resetOrder');
    assert.equal(await loc('strip').locator('button').count(), 2);
    await click('saveClip');
    await expectMsg('已保存');
    assert.equal(await loc('amount').textContent(), '1');
    await loc('png').setInputFiles(file('bad.png', 'AA=='));
    await expectMsg('不完整');
    assert.deepEqual(await color(0), [0, 0, 255, 255]);
    console.log('PASS 序列帧自然排序、调序、移除、恢复、坏 PNG 不覆盖');
    await click('fresh');
    await fill('name', '透明测试');
    await click('useKey');
    await loc('png').setInputFiles(file('key.png', fixtures.keyed));
    await expectMsg('预览已更新');
    assert.equal((await color(0))[3], 0);
    assert.equal((await download('saveFrame')).readUInt32BE(16), 24);
    await click('fresh');
    await fill('name', '夜巡人');
    await select('pose', 'idle');
    await grid(2, 2, 3);
    await click('useKey');
    await loc('png').setInputFiles(file('page.png', fixtures.sheet));
    await expectMsg('预览已更新');
    assert.equal(await loc('strip').locator('button').count(), 3);
    await loc('strip').locator('button').nth(1).click();
    assert.equal((await download('saveFrame')).readUInt32BE(16), 256);
    const atlas = await download('saveSheet');
    assert.equal(atlas.readUInt32BE(16), 512);
    assert.equal(atlas.readUInt32BE(20), 512);
    await click('saveClip');
    await expectMsg('已保存');
    await screen('工坊预览');
    console.log('PASS 透明色、精灵图、有效帧、按原始分辨率导出 PNG');
    await click('generateTab');
    await select('pose', 'attack');
    await fill('brief', '夜巡人挥剑 | /echo {{user}}');
    await select('size', '1024x1024');
    await click('makeImage');
    await expectMsg('预览已更新');
    const calls = await p.evaluate(() => window.calls);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].quiet, 'true');
    assert.equal(calls[0].extend, 'false');
    assert.equal(calls[0].width, '1024');
    assert.match(calls[0].prompt, /2 columns and 2 rows/);
    assert.match(calls[0].prompt, /\/echo \{\{user\}\}/);
    await click('saveClip');
    await expectMsg('已保存');
    assert.equal(await loc('amount').textContent(), '3');
    await click('fresh');
    await click('generateTab');
    await select('pose', 'background');
    await fill('name', '晴空');
    await fill('brief', '月台');
    await select('provider', 'independent');
    await fill('url', 'https://studio.example/v1');
    await fill('model', 'demo');
    await fill('token', 'test-secret');
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(api.length, 1);
    assert.equal(api[0].auth, 'Bearer test-secret');
    assert.equal(api[0].data.n, 1);
    assert.equal(api[0].data.model, 'demo');
    assert.equal(api[0].url, 'https://studio.example/v1/images/generations');
    await click('saveClip');
    await expectMsg('已保存');
    const pixel = () => loc('stage').evaluate(c => Array.from(c.getContext('2d').getImageData(640, 360, 1, 1).data));
    assert.deepEqual(await pixel(), [0, 0, 255, 255]);
    mode = 'url';
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(api.length, 3);
    assert.equal(api[2].auth, undefined);
    mode = 'fail';
    await click('makeImage');
    await expectMsg('503');
    assert.equal(api.length, 4);
    assert.deepEqual(await pixel(), [0, 0, 255, 255]);
    await select('provider', 'tavern');
    assert.equal(await loc('token').inputValue(), '');
    await p.evaluate(() => { window.hold = true; });
    await click('makeImage');
    await p.waitForFunction(() => typeof window.release === 'function');
    await click('cancel');
    await expectMsg('已取消');
    await p.evaluate(red => window.release('data:image/png;base64,'+red), fixtures.red);
    assert.deepEqual(await pixel(), [0, 0, 255, 255]);
    console.log('PASS 两路生图、静默参数、跨域下载不带密钥、错误不重试、取消不覆盖');
    await click('fresh');
    await select('background', '');
    await expectMsg('背景已切换');
    await click('draftTab');
    await fill('description', '夜巡的守灯人');
    await click('makeRole');
    await expectMsg('草稿已生成');
    assert.equal(await loc('roleName').inputValue(), '夜巡人');
    await p.locator('[data-field="maxHp"]').fill('137');
    await p.locator('#skills [data-field="name"]').nth(0).fill('踏影');
    await click('saveDraft');
    await expectMsg('已保存草稿');
    const lor = JSON.parse(await download('exportPack'));
    assert.equal(lor[0].maxHp, 137);
    assert.equal(lor[1].name, '踏影');
    assert.equal(lor[0].deckPageIds.length, 9);
    assert.deepEqual(lor, await p.evaluate(() => window.lastPack));
    await click('toArt');
    assert.equal(await loc('name').inputValue(), '夜巡人');
    assert.equal(await loc('brief').inputValue(), '夜巡的守灯人');
    await click('draftTab');
    await select('mode', 'lc');
    await p.locator('#skills [data-field="coinPower"]').nth(0).fill('-3');
    await click('saveDraft');
    await expectMsg('已保存草稿');
    const lc = JSON.parse(await download('exportPack'));
    assert.equal(lc[0].kind, 'identity_lc');
    assert.equal(lc[0].skillSlots.skill1Id, lc[1].id);
    assert.equal(lc[1].coins[0].coinKind, 'minus');
    await p.evaluate(() => { window.role = { name: 'bad', skills: [] }; });
    await click('makeRole');
    await expectMsg('三项');
    assert.equal(await loc('roleName').inputValue(), '夜巡人');
    const project = await download('backup');
    assert.equal(project.includes('test-secret'), false);
    assert.equal(project.includes('studio.example'), false);
    assert.equal(JSON.parse(project).clips.length, 4);
    assert.equal(JSON.parse(project).drafts.length, 2);
    console.log('PASS 模型草稿编辑、LoR 与 LC 配装导出、非法结果保护、无密钥工程');
    await click('close');
    await open();
    assert.equal(await loc('amount').textContent(), '4');
    await p.evaluate(() => localStorage.setItem('account', 'other'));
    await open();
    assert.equal(await loc('amount').textContent(), '0');
    const upload = async data => loc('projectFile').setInputFiles({ name: 'stage.json', mimeType: 'application/json', buffer: data });
    const broken = JSON.parse(project);
    broken.clips.at(-1).png[0] = 'AA==';
    await upload(Buffer.from(JSON.stringify(broken)));
    await expectMsg('不完整');
    assert.equal(await loc('amount').textContent(), '0');
    await upload(project);
    await expectMsg('已导入');
    assert.equal(await loc('amount').textContent(), '4');
    await upload(project);
    await expectMsg('没有新内容');
    assert.equal(await loc('amount').textContent(), '4');
    console.log('PASS IndexedDB 重载、账户隔离、工程原子导入和去重');
    await start(5, 5, 'battle5');
    await click('live');
    assert.match(await loc('roundInfo').textContent(), /10 人/);
    await p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    await screen('五对五');
    await p.evaluate(() => {
        const units = window.roster;
        units[5].hp -= 13;
        const reportText = '已结算行动：\n1. 夜巡人 使用 踏影 对 守桥人：拼点胜；伤害 13；状态 无；资源 -\n当前可观察状态：\n';
        window.dispatchEvent(new CustomEvent('thecity_combat:round_resolved', { detail: { encounterId: 'battle5', units,
            round: 1, revision: 2, reportText } }));
    });
    assert.match(await loc('roundInfo').textContent(), /1 次/);
    await click('replay');
    await click('mini');
    assert.equal(await loc('studio').evaluate(d => d.matches(':modal')), false);
    await click('mini');
    await start(1, 7, 'boss');
    assert.match(await loc('roundInfo').textContent(), /8 人/);
    await screen('一对七');
    await p.evaluate(() => window.onChatChange());
    assert.match(await loc('caption').textContent(), /等待战斗/);
    await click('auto');
    await expectMsg('自动显示');
    await click('close');
    await start(5, 5, 'follow');
    await loc('studio').waitFor();
    assert.equal(await loc('studio').evaluate(d => d.classList.contains('mini')), true);
    await click('close');
    await click('thecity-stage-editor');
    await p.setViewportSize({ width: 390, height: 844 });
    await click('draftTab');
    assert.ok(await loc('studio').evaluate(d => d.scrollWidth <= d.offsetWidth));
    await screen('手机预览');
    await click('close');
    console.log('PASS 5v5、1v7、战报回放、自动小窗、切换聊天、移动端');
    await p.setViewportSize({ width: 1440, height: 920 });
    await open();
    await fill('name', '守桥人');
    await fill('bind', 'role-7');
    await fill('fps', '1');
    await loc('png').setInputFiles([file('1.png', fixtures.red), file('2.png', fixtures.blue)]);
    await expectMsg('预览已更新');
    await loc('strip').locator('button').first().click();
    await click('right');
    await click('saveClip');
    await expectMsg('已保存');
    await click('animatePortrait');
    await loc('portraitPreview').waitFor();
    assert.match(await loc('caption').textContent(), /参考立绘 · 守桥人/);
    assert.deepEqual(await pixel(), [0, 0, 255, 255]);
    assert.ok(await loc('saveClip').isDisabled());
    assert.equal(await loc('name').inputValue(), '守桥人');
    assert.equal(await loc('bind').inputValue(), 'role-7');
    assert.equal(await loc('pose').inputValue(), 'attack');
    assert.equal(await loc('count').inputValue(), '8');
    assert.equal(await loc('fps').inputValue(), '8');
    assert.match(await loc('prompt').textContent(), /identity reference/);
    const selected = await loc('portraitChoice').inputValue();
    assert.match(selected, /^[a-f0-9]{20}$/);
    const referencePixel = () => loc('portraitPreview').evaluate(c => Array.from(c.getContext('2d').getImageData(72, 84, 1, 1).data));
    assert.deepEqual(await referencePixel(), [0, 0, 255, 255]);
    await select('provider', 'tavern');
    await click('makeImage');
    await expectMsg('无法传入立绘');
    assert.equal(hostApi.length, 0);
    assert.equal(await p.evaluate(() => window.calls.length), 0);
    await p.evaluate(() => { window.sd.source = 'openrouter'; });
    await select('size', '1344x768');
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(hostApi.length, 1);
    assert.equal(hostApi[0].path, '/api/openrouter/image/generate');
    assert.equal(hostApi[0].csrf, 'local-test');
    assert.equal(hostApi[0].data.aspect_ratio, '16:9');
    assert.equal(hostApi[0].data.prompt[1].image_url.url, 'data:image/png;base64,' + fixtures.blue);
    assert.match(hostApi[0].data.prompt[0].text, /4 columns and 2 rows/);
    assert.equal(await p.evaluate(() => window.sd.width), 768);
    await click('saveClip');
    await expectMsg('已保存');
    await click('fresh');
    await click('generateTab');
    await fill('name', '守桥人');
    await fill('bind', 'role-7');
    await select('pose', 'guard');
    await loc('portraitPreview').waitFor();
    assert.equal(await loc('portraitChoice').inputValue(), 'auto');
    await p.evaluate(() => { Object.assign(window.sd, { source: 'comfy', comfy_url: 'http://localhost:8188', comfy_workflow: 'plain.json' }); });
    await click('makeImage');
    await expectMsg('图片节点');
    assert.equal(hostApi.length, 2);
    assert.deepEqual(hostApi[1].data, { file_name: 'plain.json' });
    await p.evaluate(() => { window.sd.comfy_workflow = 'ref.json'; });
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(hostApi.length, 4);
    assert.equal(hostApi[3].path, '/api/sd/comfy/generate');
    const graph = JSON.parse(hostApi[3].data.prompt).prompt;
    assert.equal(graph[2].inputs.image, fixtures.blue);
    assert.equal(graph[1].inputs.width, 1344);
    assert.match(graph[1].inputs.text, /raise guard/);
    assert.equal(await p.evaluate(() => window.calls.length), 0);
    console.log('PASS 立绘首帧调序、快捷动作、同名匹配、酒馆两条图生图路径、拒绝无图降级');
    await fill('bind', 'role-8');
    await loc('referenceHint').filter({ hasText: '手选' }).waitFor();
    assert.ok(await loc('makeImage').isDisabled());
    await select('portraitChoice', selected);
    await loc('portraitPreview').waitFor();
    await select('provider', 'independent');
    await fill('url', 'https://studio.example/v1/images/generations');
    await fill('model', 'demo');
    await fill('token', 'test-secret');
    await loc('portraitFile').setInputFiles(file('private.png', fixtures.red));
    await loc('referenceHint').filter({ hasText: '临时立绘' }).waitFor();
    assert.deepEqual(await referencePixel(), [255, 0, 0, 255]);
    mode = 'b64';
    const before = api.length;
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(api.length, before + 1);
    const edit = api.at(-1);
    assert.equal(edit.url, 'https://studio.example/v1/images/edits');
    assert.equal(edit.auth, 'Bearer test-secret');
    assert.equal(edit.data.get('image').name, 'portrait.png');
    assert.equal(edit.data.get('model'), 'demo');
    assert.equal(edit.data.get('n'), '1');
    assert.equal(Buffer.from(await edit.data.get('image').arrayBuffer()).toString('base64'), fixtures.red);
    assert.match(edit.data.get('prompt'), /identity reference/);
    mode = 'fail';
    await click('makeImage');
    await expectMsg('503');
    assert.equal(api.length, before + 2);
    await loc('portraitFile').setInputFiles(file('corrupt.png', 'AA=='));
    await loc('referenceHint').filter({ hasText: '不完整' }).waitFor();
    assert.ok(await loc('makeImage').isDisabled());
    assert.equal(await loc('portraitPreview').isVisible(), false);
    await select('portraitChoice', 'none');
    await fill('brief', '普通防守');
    mode = 'b64';
    await click('makeImage');
    await expectMsg('预览已更新');
    assert.equal(api.at(-1).url, 'https://studio.example/v1/images/generations');
    assert.doesNotMatch(api.at(-1).data.prompt, /identity reference/);
    await select('portraitChoice', selected);
    await loc('portraitPreview').waitFor();
    await p.setViewportSize({ width: 390, height: 844 });
    await loc('portraitPreview').scrollIntoViewIfNeeded();
    assert.ok(await loc('studio').evaluate(d => d.scrollWidth <= d.offsetWidth));
    await screen('手机立绘参考');
    await p.evaluate(() => window.onChatChange());
    assert.ok(await loc('portraitPreview').isHidden());
    assert.equal(await loc('token').inputValue(), '');
    await select('pose', 'background');
    assert.ok(await loc('reference').isHidden());
    await p.setViewportSize({ width: 1440, height: 920 });
    await click('fresh');
    await fill('name', '远灯');
    await grid(2, 1, 2);
    await loc('png').setInputFiles(file('split.png', fixtures.split));
    await expectMsg('预览已更新');
    await loc('strip').locator('button').first().click();
    await click('cut');
    await click('saveClip');
    await expectMsg('已保存');
    await click('animatePortrait');
    await loc('portraitPreview').waitFor();
    assert.match(await loc('referenceHint').textContent(), /17 × 32/);
    assert.deepEqual(await referencePixel(), [0, 0, 255, 255]);
    await click('fresh');
    await click('generateTab');
    await select('pose', 'idle');
    await loc('portraitFile').setInputFiles(file('private.png', fixtures.red));
    await loc('portraitPreview').waitFor();
    await loc('name').pressSequentially('Hero');
    await loc('name').blur();
    assert.equal(await loc('portraitChoice').inputValue(), 'temp');
    await select('pose', 'defeat');
    assert.equal(await loc('portraitChoice').inputValue(), 'temp');
    await fill('name', 'Someone else');
    assert.ok(await loc('portraitPreview').isHidden());
    await click('close');
    console.log('PASS 独立编辑请求的 PNG、临时立绘、无自动重试、纯文字切换、换聊天清空与手机布局');
    assert.deepEqual(errors, []);
} catch(error) {
    await screen('failed');
    console.error((await msg().catch(() => 'no UI')));
    throw error;
} finally { await browser.close(); }
