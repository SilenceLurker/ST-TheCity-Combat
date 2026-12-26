import { aborted, check, choice, integer, POSES } from './common.js';
import { draftInstructions, parseDraft } from './drafts.js';
import { fromBase64, toBase64 } from './library.js';
import { MAX_BYTES, normalizeGenerated } from './media.js';
import { aspectRatio, isAction, referenceSource, referenceWorkflow } from './reference.js';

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
    const referenced = isAction(pose) && options.reference;
    check((referenced || description.length > 0) && description.length <= 2400, '请填写画面描述，最多 2400 字符');
    const lines = ['Original 2D game art, crisp silhouette, no typography, no watermark, no UI.'];
    if (referenced) {
        lines.push('Use the attached portrait as the identity reference for every frame. Keep exactly the same character, ' +
            'face, hairstyle, proportions, outfit, equipment, colors and art style. Change only the pose and expression for the action.');
    }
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
    return lines.concat(description).filter(Boolean).join('\n');
}

function secureUrl(text, base) {
    let url;
    try { url = new URL(text, base); } catch { throw new Error('请填写完整的生图接口地址'); }
    check(!url.username && !url.password && !url.hash, '地址不能包含账号、密码或片段');
    check(url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)), '生图接口需要 HTTPS 或本机回环地址');
    return url;
}

export function endpoint(text, reference = false) {
    const url = secureUrl(text.trim());
    check(!url.search, '接口地址不能包含查询参数，密钥请填在独立输入框');
    if (url.pathname === '/') url.pathname = '/v1/images/generations';
    else if (/\/v1\/?$/.test(url.pathname)) url.pathname = url.pathname.replace(/\/$/, '') + '/images/generations';
    if (reference) {
        check(/\/images\/(generations|edits)\/?$/.test(url.pathname),
            '有立绘时请填写 /v1、/images/generations 或 /images/edits 地址');
        url.pathname = url.pathname.replace(/\/images\/(generations|edits)\/?$/, '/images/edits');
    } else if (/\/images\/edits\/?$/.test(url.pathname)) {
        url.pathname = url.pathname.replace(/\/edits\/?$/, '/generations');
    }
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

async function tavernEdit(context, { size, reference }, prompt, signal) {
    const sd = { ...context?.extensionSettings?.sd };
    const source = referenceSource(sd);
    check(typeof context?.getRequestHeaders === 'function', '当前酒馆版本无法发送参考图请求');
    if (size !== 'auto') [sd.width, sd.height] = size.split('x').map(Number);
    const positive = [sd.prompt_prefix?.trim(), prompt].filter(Boolean).join('\n');
    const post = async (path, payload, limit = Math.ceil(MAX_BYTES * 1.4)) => {
        aborted(signal);
        const response = await fetch(path, { method: 'POST', headers: context.getRequestHeaders(),
            body: JSON.stringify(payload), credentials: 'same-origin', redirect: 'error', signal });
        const json = await readResponse(response, limit);
        try { return JSON.parse(await json.text()); }
        catch { throw new Error('酒馆返回的参考图响应格式无效'); }
    };
    let png;
    if (source === 'openrouter') {
        check(sd.model && sd.model !== 'N/A', '请在酒馆选择支持图片输入和输出的 OpenRouter 模型');
        const data = await toBase64(reference);
        const result = await post('/api/openrouter/image/generate', {
            model: sd.model, aspect_ratio: aspectRatio(sd.width, sd.height),
            prompt: [{ type: 'text', text: positive }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } }],
        });
        png = result?.image;
    } else {
        const runpod = sd.comfy_type === 'runpod_serverless';
        const url = runpod ? sd.comfy_runpod_url : sd.comfy_url;
        check(url && sd.comfy_workflow, '请在酒馆选择 ComfyUI 连接和带图片输入的工作流');
        const workflow = await post('/api/sd/comfy/workflow', { file_name: sd.comfy_workflow }, 4 * 1024 * 1024);
        aborted(signal);
        const graph = referenceWorkflow(workflow, sd, positive, await toBase64(reference));
        const result = await post(runpod ? '/api/sd/comfyrunpod/generate' : '/api/sd/comfy/generate',
            { url, prompt: JSON.stringify({ prompt: graph }) });
        png = result?.data;
    }
    aborted(signal);
    check(png, '酒馆未返回图片，请确认所选模型或工作流支持参考图');
    return normalizeGenerated(fromBase64(png), signal);
}

export async function generateImage(context, settings, prompt, signal) {
    const { provider, size, reference } = settings;
    choice(size, ['auto', '512x512', '768x768', '1024x1024', '1536x1024', '1024x1536', '1344x768', '768x1344'], '画布尺寸');
    aborted(signal);
    if (reference != null) check(reference instanceof Blob && reference.type === 'image/png' &&
        reference.size > 0 && reference.size <= MAX_BYTES, '立绘参考图无效');
    if (provider === 'tavern') {
        if (reference) return withHost(signal, () => tavernEdit(context, settings, prompt, signal));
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
    const url = endpoint(settings.url, Boolean(reference));
    const model = settings.model.trim();
    check(model.length && model.length <= 180, '请填写独立接口的模型名');
    const headers = {};
    if (settings.token.trim()) headers.Authorization = 'Bearer ' + settings.token.trim();
    const request = { model, prompt, n: 1 };
    if (size !== 'auto') request.size = size;
    let body;
    if (reference) {
        body = new FormData();
        for (const [key, value] of Object.entries(request)) body.set(key, value);
        body.set('image', reference, 'portrait.png');
    } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(request);
    }
    const response = await fetch(url, { method: 'POST', headers, body,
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
