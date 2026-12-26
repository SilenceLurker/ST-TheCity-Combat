import { aborted, check, POSES } from './common.js';
import { decodeClip, exportFrame, MAX_BYTES, prepareClip } from './media.js';

export function isAction(pose) {
    return Object.hasOwn(POSES, pose) && pose !== 'portrait' && pose !== 'background';
}

// A unit ID may be recycled across battles. Never look up a portrait by ID alone.
export function matchPortrait(catalog, name, bind) {
    const target = name.trim().toLowerCase();
    if (!target) return null;
    const same = catalog.filter(m => m.pose === 'portrait' && m.name.toLowerCase() === target);
    if (!same.length) return null;
    const exact = same.filter(m => m.bind === bind.trim());
    if (exact.length === 1) return exact[0];
    const candidates = bind.trim() ? same.filter(m => !m.bind) : same;
    check(!exact.length && candidates.length === 1, '同名立绘有多个或绑定了其他单位，请手选立绘或选择不用参考图');
    return candidates[0];
}

// Decode only the first effective frame. Re-encoding the pixels also drops all
// card metadata, other sheet cells and local filenames before the upload.
export async function portraitFrame(meta, files, signal) {
    check(meta.pose === 'portrait', '参考图需要是角色立绘');
    const first = meta.sheet ? 0 : meta.order[0];
    const file = files?.[first];
    check(file instanceof Blob, '立绘已失效，请重新选择');
    const input = { ...meta, order: [meta.sheet ? meta.order[0] : 0] };
    const material = await prepareClip(input, [file], signal, true);
    const clip = await decodeClip(material, signal, 1536);
    try {
        const png = await exportFrame(clip, 0);
        aborted(signal);
        return png;
    } finally { clip.close(); }
}

export function referenceSource(sd) {
    check(sd?.source === 'openrouter' || sd?.source === 'comfy',
        '当前酒馆生图源无法传入立绘。请选择支持图片输入的 OpenRouter 模型、ComfyUI 工作流或独立编辑接口');
    return sd.source;
}

export function aspectRatio(width, height) {
    const choices = ['1:1', '3:2', '2:3', '16:9', '9:16', '21:9', '9:21', '5:4', '4:5'];
    const distance = key => {
        const [w, h] = key.split(':');
        return Math.abs(width / height - w / h);
    };
    return choices.reduce((best, value) => distance(value) < distance(best) ? value : best);
}

// Only substitute complete ComfyUI API input values. Never substitute in a
// comment, in serialized JSON or recursively in text supplied by the user.
export function referenceWorkflow(raw, sd, prompt, image) {
    let workflow;
    try { workflow = typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw); }
    catch { throw new Error('酒馆 ComfyUI 工作流不是有效的 JSON'); }
    check(workflow && typeof workflow === 'object' && !Array.isArray(workflow), '请使用 ComfyUI 的 API 格式工作流');
    const values = new Map([
        ['%prompt%', prompt], ['%negative_prompt%', sd.negative_prompt ?? ''],
        ['%seed%', sd.seed >= 0 ? Number(sd.seed) : Math.floor(Math.random() * Number.MAX_SAFE_INTEGER)],
        ['%denoise%', sd.denoising_strength ?? 1], ['%clip_skip%', -Number(sd.clip_skip ?? 1)],
        ['%stage_reference%', image], ['%char_avatar%', image],
    ]);
    for (const key of ['model', 'vae', 'sampler', 'scheduler', 'steps', 'scale', 'width', 'height']) {
        values.set('%' + key + '%', sd[key]);
    }
    for (const item of sd.comfy_placeholders ?? []) {
        const key = '%' + item.find + '%';
        if (!values.has(key)) values.set(key, item.replace);
    }
    let images = 0, prompts = 0, expanded = 0;
    for (const node of Object.values(workflow)) {
        if (!node?.class_type || !node.inputs) continue;
        for (const [key, value] of Object.entries(node.inputs)) {
            if (typeof value !== 'string') continue;
            check(value !== '%user_avatar%', '参考图模式不会读取用户头像，请移除工作流中的 %user_avatar%');
            if (!values.has(value)) continue;
            if (value === '%stage_reference%' || value === '%char_avatar%') images++;
            if (value === '%prompt%') prompts++;
            const replacement = values.get(value);
            check(typeof replacement === 'string' || typeof replacement === 'boolean' || Number.isFinite(replacement),
                '请先在酒馆中配置工作流参数 ' + value);
            // One short marker can expand to several MiB of Base64. Bound the
            // total before serializing a workflow with repeated image inputs.
            if (typeof replacement === 'string') expanded += replacement.length;
            check(expanded <= 2 * MAX_BYTES, '工作流替换内容过大，请减少重复的图片输入或缩小立绘');
            node.inputs[key] = replacement;
        }
    }
    check(images && prompts, '工作流需将 %stage_reference% 或 %char_avatar% 接入 Base64 图片节点，并保留 %prompt%');
    return workflow;
}
