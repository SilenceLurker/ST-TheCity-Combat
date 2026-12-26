import { aborted, check, choice, integer, POSES } from './common.js';
import { draftInstructions, parseDraft } from './drafts.js';
import { fromBase64 } from './library.js';
import { MAX_BYTES, normalizeGenerated } from './media.js';

const ACTIONS = {
    portrait: 'single full-body standing portrait, three-quarter view',
    idle: 'relaxed ready stance, slow breathing loop',
    attack: 'wind-up, strike and follow-through, then recover',
    guard: 'raise guard, brace for impact, recover',
    hurt: 'brief recoil upon impact then regain balance',
    stagger: 'momentarily dazed, unsteady stance',
    defeat: 'lose balance, sink to the ground, hold the final pose',
    victory: 'relax, then hold a confident victory pose',
};

export function promptFor(options) {
    const { pose, sheet, name, brief } = options;
    check(Object.hasOwn(POSES, pose), '请先选择素材类型');
    const description = String(brief || '').trim();
    check(description.length > 0 && description.length <= 2400, '请填写画面描述，最多 2400 字符');
    const lines = ['Original 2D game art, crisp silhouette, no typography, no watermark, no UI.'];
    if (sheet) {
        const cols = integer(options.cols, '列数', 1, 64), rows = integer(options.rows, '行数', 1, 64);
        check(cols * rows > 1 && cols * rows <= 64, '精灵图请设置 2 至 64 格');
        const count = integer(options.order?.length ?? cols * rows, '有效帧', 1, cols * rows);
        lines.push('One uniform sprite sheet of exactly ' + cols + ' columns and ' + rows + ' rows, ' +
            count + ' sequential animation frames in row-major order from top left. ' +
            'Equal cells, no borders, no gutters, each pose centered inside its cell. Identical design, scale and camera across frames.');
        if (count < cols * rows) lines.push('Leave the final ' + (cols*rows-count) + ' unused cells blank.');
    }
    if (pose === 'background') {
        lines.push('Wide side-view battle environment, atmospheric depth, clear level foreground for actors, no people or characters.');
    } else {
        lines.push('Original character' + (name ? ' ' + name : '') + ', facing right, entire figure and weapon in frame, consistent foot baseline, ' + ACTIONS[pose] + '.');
        lines.push(options.key ? 'Flat uniform background ' + options.key + ' for chroma keying, no shadows, avoid that color on the character.'
            : 'Transparent background with alpha, no checker pattern, no scenery.');
    }
    return lines.concat(description).join('\n');
}

function secureUrl(text, base) {
    let url;
    try { url = new URL(text, base); } catch { throw new Error('请填写完整的生图接口地址'); }
    check(!url.username && !url.password && !url.hash, '地址不能包含账号、密码或片段');
    check(url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)), '生图接口需要 HTTPS 或本机回环地址');
    return url;
}

export function endpoint(text) {
    const url = secureUrl(text.trim());
    check(!url.search, '接口地址不能包含查询参数，密钥请填在独立输入框');
    if (url.pathname === '/') url.pathname = '/v1/images/generations';
    else if (/\/v1\/?$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/$/, '') + '/images/generations';
    return url;
}

async function readResponse(response, limit) {
    check(response.ok, '图片请求失败（HTTP ' + response.status + '）');
    const reader = response.body?.getReader();
    check(reader, '接口没有返回内容');
    let size = 0;
    const parts = [];
    try {
        check(Number(response.headers.get('Content-Length') || '0') <= limit, '接口返回内容过大');
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            check(size <= limit, '接口返回内容过大');
            parts.push(value);
        }
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }
    return new Blob(parts, { type: response.headers.get('Content-Type') || '' });
}

async function resolveImage(result, base, signal, tavern) {
    aborted(signal);
    check(typeof result === 'string' && result.trim(), tavern
        ? '酒馆没有返回图片，请检查图像生成扩展的连接与模型' : '独立接口没有返回有效的图片地址');
    let blob;
    if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(result)) {
        blob = fromBase64(result.slice(result.indexOf(',') + 1));
    } else {
        check(result.length < 8192, '图片地址过长');
        const url = tavern ? new URL(result, base) : secureUrl(result, base);
        if (tavern) check(url.origin === location.origin && /^https?:$/.test(url.protocol)
            && !url.username && !url.password, '酒馆返回了外部图片地址，请先保存至酒馆图库');
        else check(url.origin === base.origin || url.protocol === 'https:', '不接受跨站本机图片地址');
        const response = await fetch(url, { signal, credentials: tavern ? 'same-origin' : 'omit',
            redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
        blob = await readResponse(response, MAX_BYTES);
    }
    return normalizeGenerated(blob, signal);
}

let hostPending = false;
async function withHost(signal, call) {
    check(!hostPending, '上一条酒馆请求尚未结束，请稍后再试');
    aborted(signal);
    hostPending = true;
    try {
        const result = await call();
        aborted(signal);
        return result;
    } finally {
        hostPending = false;
    }
}

export async function generateImage(context, settings, prompt, signal) {
    const { provider, size } = settings;
    choice(size, ['auto', '512x512', '768x768', '1024x1024', '1536x1024', '1024x1536', '1344x768', '768x1344'], '画布尺寸');
    aborted(signal);
    if (provider === 'tavern') {
        const commands = context?.SlashCommandParser?.commands;
        const command = commands?.imagine ?? commands?.sd;
        check(typeof command?.callback === 'function', '请启用酒馆自带的图像生成扩展，并先配置可用的生图源');
        // Pass the prompt as data. Never execute user text as a slash-command pipeline.
        const args = { quiet: 'true', extend: 'false', edit: 'false', gallery: 'true', _abortController: signal };
        if (size !== 'auto') [args.width, args.height] = size.split('x');
        const result = await withHost(signal, () => command.callback(args, prompt));
        return resolveImage(result, location.href, signal, true);
    }
    check(provider === 'independent', '请指定生图入口');
    const url = endpoint(settings.url);
    const model = settings.model.trim();
    check(model.length && model.length <= 180, '请填写独立接口的模型名');
    const headers = { 'Content-Type': 'application/json' };
    if (settings.token.trim()) headers.Authorization = 'Bearer ' + settings.token.trim();
    const request = { model, prompt, n: 1 };
    if (size !== 'auto') request.size = size;
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(request),
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal });
    if (response.headers.get('Content-Type')?.startsWith('image/')) {
        return normalizeGenerated(await readResponse(response, MAX_BYTES), signal);
    }
    const json = await readResponse(response, Math.ceil(MAX_BYTES * 1.4));
    let first;
    try { first = JSON.parse(await json.text())?.data?.[0]; }
    catch { throw new Error('生图接口未返回兼容的 JSON 或图片'); }
    aborted(signal);
    if (first?.b64_json) return normalizeGenerated(fromBase64(first.b64_json), signal);
    return resolveImage(first?.url, url, signal, false);
}

export async function generateDraft(context, { mode, brief, name }, signal) {
    check(typeof context?.generateRaw === 'function', '当前页面没有可用的酒馆文本生成接口');
    check(brief.trim() && brief.length <= 2400, '请填写角色构想，最多 2400 字符');
    const result = await withHost(signal, () => context.generateRaw({
        systemPrompt: draftInstructions(mode), prompt: (name ? '角色名为 ' + name + '\n' : '') + brief.trim(),
        responseLength: 1800, trimNames: false,
    }));
    const draft = parseDraft(typeof result === 'string' ? result : result?.content, mode);
    if (name.trim()) draft.name = name.trim();
    if (!draft.description) draft.description = brief.trim().slice(0, 1200);
    return draft;
}
