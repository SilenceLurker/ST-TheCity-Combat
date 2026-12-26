import { aborted, check, choice, integer, line, POSES, safeId, uid } from './common.js';

export const MAX_FILES = 64;
export const MAX_BYTES = 24 * 1024 * 1024;
export const MAX_PIXELS = 16 * 1024 * 1024;
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
export const orderedFiles = files => Array.from(files).sort((a, b) => collator.compare(a.name, b.name));
export const frameOrder = n => Array.from({ length: n }, (_, i) => i);

function dimensions(width, height, type) {
    check(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= MAX_PIXELS,
        '单图最长边 8192 像素，最多 1678 万像素');
    return { width, height, type };
}

// Bound the decoded area before asking the browser to allocate a bitmap.
export function imageHeader(bytes, pngOnly = true) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const u32 = i => view.getUint32(i);
    check(bytes.length >= 24, '图片内容不完整');
    if (u32(0) === 0x89504e47 && u32(4) === 0x0d0a1a0a && u32(8) === 13 && u32(12) === 0x49484452) {
        for (let p = 8; p + 12 <= bytes.length; p += u32(p) + 12) {
            if (u32(p + 4) === 0x49444154) break;
            check(u32(p + 4) !== 0x6163544c, '请把 APNG 展开成多张独立 PNG 后导入');
        }
        return dimensions(u32(16), u32(20), 'image/png');
    }
    check(!pngOnly, '导入只接受 PNG 序列或一张 PNG 精灵图');
    if (view.getUint16(0) === 0xffd8) {
        for (let p = 2; p + 9 <= bytes.length && bytes[p] === 255;) {
            if (bytes[p + 1] === 255) { p++; continue; }
            const marker = bytes[p + 1];
            if ([0xc0, 0xc1, 0xc2].includes(marker)) return dimensions(view.getUint16(p + 7), view.getUint16(p + 5), 'image/jpeg');
            if (marker === 0xda || marker === 0xd9) break;
            p += 2 + view.getUint16(p + 2);
        }
    }
    if (u32(0) === 0x52494646 && u32(8) === 0x57454250 && bytes.length >= 30) {
        const tag = u32(12);
        if (tag === 0x56503858) {
            check(!(bytes[20] & 2), '生图结果需要是静态图片');
            const le24 = i => bytes[i] | bytes[i+1] << 8 | bytes[i+2] << 16;
            return dimensions(1 + le24(24), 1 + le24(27), 'image/webp');
        }
        if (tag === 0x5650384c) {
            const v = view.getUint32(21, true);
            return dimensions((v & 16383) + 1, (v >> 14 & 16383) + 1, 'image/webp');
        }
        if (tag === 0x56503820) return dimensions(view.getUint16(26, true) & 16383, view.getUint16(28, true) & 16383, 'image/webp');
    }
    throw new Error('生图结果需要是 PNG、JPEG 或静态 WebP 图片');
}

export function canvasBlob(canvas) {
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('PNG 编码失败')), 'image/png'));
}

// A Tavern card or generated picture can carry an entire card, chat instructions
// or prompts in auxiliary chunks. Keep only raster and color information.
export function rasterPng(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const keep = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'cHRM', 'gAMA', 'sRGB', 'iCCP', 'sBIT']);
    const parts = [bytes.subarray(0, 8)];
    let hasData = false, chunks = 0;
    for (let p = 8; p + 12 <= bytes.length;) {
        const next = p + 12 + view.getUint32(p);
        check(next <= bytes.length && ++chunks <= 16384, 'PNG 数据块不完整或数量过多');
        const type = String.fromCharCode(...bytes.subarray(p+4, p+8));
        if (keep.has(type)) parts.push(bytes.subarray(p, next));
        if (type === 'IDAT') hasData = true;
        if (type === 'IEND' && hasData) return new Blob(parts, { type: 'image/png' });
        p = next;
    }
    throw new Error('PNG 文件缺少有效的像素或结束块');
}

export async function normalizeGenerated(blob, signal) {
    check(blob.size <= MAX_BYTES, '生成的图片超过 24 MiB');
    const header = imageHeader(new Uint8Array(await blob.arrayBuffer()), false);
    aborted(signal);
    if (header.type === 'image/png') return blob.slice(0, blob.size, header.type);
    const bitmap = await createImageBitmap(blob.slice(0, blob.size, header.type));
    try {
        aborted(signal);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        return await canvasBlob(canvas);
    } finally { bitmap.close(); }
}

export function validateMeta(input, nFiles, allowUnnamed = false) {
    integer(nFiles, 'PNG 张数', 1, MAX_FILES);
    const pose = choice(input.pose, Object.keys(POSES), '素材类型');
    const sheet = input.sheet === true;
    check(!sheet || nFiles === 1, '精灵图模式只能选一张 PNG');
    const cols = sheet ? integer(input.cols, '列数', 1, MAX_FILES) : 1;
    const rows = sheet ? integer(input.rows, '行数', 1, MAX_FILES) : 1;
    check(cols * rows <= MAX_FILES, '每张图最多切分 64 格');
    const count = sheet ? cols * rows : nFiles;
    const order = input.order ?? frameOrder(count);
    check(Array.isArray(order) && order.length > 0 && order.length <= count && new Set(order).size === order.length,
        '帧序列无效，请恢复原顺序后重试');
    check(!input.key || /^#[0-9a-f]{6}$/i.test(input.key), '透明色格式不正确');
    return {
        id: safeId(input.id ?? uid()),
        name: line(input.name, pose === 'background' ? '背景名称' : '角色名', 64, !allowUnnamed),
        bind: pose === 'background' ? '' : line(input.bind ?? '', '单位标识', 160, false),
        pose, sheet, cols, rows, order: order.map(i => integer(i, '帧号', 0, count - 1)),
        fps: integer(input.fps, '帧率', 1, 30), loop: Boolean(input.loop),
        key: input.key || '', tolerance: integer(input.tolerance ?? 45, '色差', 0, 255),
        scale: integer(input.scale ?? 100, '显示大小', 25, 180),
    };
}

export function slot(meta) {
    return JSON.stringify([meta.pose, meta.bind, meta.name.toLowerCase()]);
}

export async function prepareClip(input, files, signal, allowUnnamed = false) {
    const meta = validateMeta(input, files.length, allowUnnamed);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    check(total > 0 && total <= MAX_BYTES, '每项素材的 PNG 合计不能超过 24 MiB');
    let pixels = 0;
    const dimensions = [], pngs = [];
    for (const file of files) {
        aborted(signal);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { width, height } = imageHeader(bytes);
        check(width >= meta.cols && height >= meta.rows, '分格数量超过图片像素数');
        pixels += width * height;
        check(pixels <= MAX_PIXELS, '这组帧合计超过 1678 万像素，请缩小尺寸或拆分动作');
        dimensions.push({ width, height });
        pngs.push(rasterPng(bytes));
    }
    aborted(signal);
    return {
        meta: { ...meta, dimensions, pixels, bytes: pngs.reduce((n, file) => n + file.size, 0), slot: slot(meta) },
        files: pngs,
    };
}

function keyed(source, key, tolerance) {
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const [r, g, b] = key.match(/[a-f0-9]{2}/gi).map(x => parseInt(x, 16));
    const color = [r, g, b];
    const dominant = color.indexOf(Math.max(...color));
    const other = (dominant + 1) % 3, third = (dominant + 2) % 3;
    const strength = color[dominant] - Math.max(color[other], color[third]);
    for (let i = 0, data = pixels.data; i < data.length; i += 4) {
        const delta = Math.max(Math.abs(data[i]-r), Math.abs(data[i+1]-g), Math.abs(data[i+2]-b));
        if (delta <= tolerance) { data[i+3] = 0; continue; }
        // Remove matte spill at antialiased edges of a saturated green/blue screen.
        if (strength < 110 || tolerance === 0) continue;
        const spill = data[i+dominant] - Math.max(data[i+other], data[i+third]);
        if (spill < 15 || spill >= strength || delta > 255 - tolerance / 4) continue;
        const alpha = 1 - spill / strength;
        for (let j = 0; j < 3; j++) data[i+j] = (data[i+j] - color[j] * (1 - alpha)) / alpha;
        data[i+3] *= alpha;
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas;
}

export function frameBox(meta, index, dimensions) {
    const i = meta.order[index];
    const { width, height } = dimensions[meta.sheet ? 0 : i];
    if (!meta.sheet) return [i, 0, 0, width, height];
    const col = i % meta.cols, row = Math.floor(i / meta.cols);
    const x = Math.floor(col * width / meta.cols), y = Math.floor(row * height / meta.rows);
    return [0, x, y, Math.floor((col + 1) * width / meta.cols) - x, Math.floor((row + 1) * height / meta.rows) - y];
}

export function closeSources(sources) {
    for (const image of sources) {
        if (image.close) image.close();
        else image.width = image.height = 0;
    }
    sources.length = 0;
}

// Decode each sheet once. Live scenes can use smaller sources than the editor.
export async function decodeClip({ meta, files }, signal, maxEdge = Infinity) {
    const sources = [];
    try {
        for (const [i, file] of files.entries()) {
            aborted(signal);
            const { width, height } = meta.dimensions[i];
            const scale = Math.min(1, maxEdge / Math.max(width / meta.cols, height / meta.rows));
            const options = scale >= 1 ? {} : {
                resizeWidth: Math.max(meta.cols, Math.round(width * scale)),
                resizeHeight: Math.max(meta.rows, Math.round(height * scale)),
                resizeQuality: 'high',
            };
            const image = await createImageBitmap(file, options);
            if (meta.key) {
                try { sources.push(keyed(image, meta.key, meta.tolerance)); }
                finally { image.close(); }
            } else sources.push(image);
        }
        aborted(signal);
        return { meta, sources, close: () => closeSources(sources) };
    } catch (e) {
        closeSources(sources);
        if (e.name === 'InvalidStateError') throw new Error('PNG 解码失败，请确认文件完整');
        throw e;
    }
}

export function drawFrame(ctx, clip, index, x, y, w, h, cover = false, flip = false) {
    if (!clip?.sources.length) return;
    const [file, sx, sy, sw, sh] = frameBox(clip.meta, index, clip.sources);
    const ratio = cover ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh);
    const dw = sw * ratio, dh = sh * ratio;
    ctx.save();
    ctx.translate(x + w / 2, cover ? y + (h - dh) / 2 : y + h - dh);
    if (flip) ctx.scale(-1, 1);
    ctx.drawImage(clip.sources[file], sx, sy, sw, sh, -dw / 2, 0, dw, dh);
    ctx.restore();
}

export function frameAt(meta, elapsed) {
    const n = Math.floor(Math.max(0, elapsed) * meta.fps / 1000);
    return meta.loop ? n % meta.order.length : Math.min(n, meta.order.length - 1);
}

export async function exportFrame(clip, frame) {
    const [file, x, y, w, h] = frameBox(clip.meta, frame, clip.sources);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(clip.sources[file], x, y, w, h, 0, 0, w, h);
    return canvasBlob(canvas);
}

export async function exportSheet(clip) {
    const { meta, sources } = clip;
    const boxes = meta.order.map((_, i) => frameBox(meta, i, sources));
    const w = Math.max(...boxes.map(box => box[3]));
    const h = Math.max(...boxes.map(box => box[4]));
    const candidates = frameOrder(boxes.length).map(i => {
        const cols = i + 1, rows = Math.ceil(boxes.length / cols);
        const ratio = Math.abs(Math.log((cols * w) / (rows * h)));
        return { cols, rows, pixels: cols*rows*w*h, score: ratio + (cols*rows - boxes.length) / boxes.length };
    }).filter(g => g.pixels <= MAX_PIXELS && g.cols*w <= 8192 && g.rows*h <= 8192 && g.cols*g.rows <= MAX_FILES);
    check(candidates.length, '帧尺寸差异过大，无法合成可重新导入的图集，请使用当前帧或工程导出');
    const grid = candidates.find(g => meta.sheet && g.cols === meta.cols) ?? candidates.sort((a, b) => a.score-b.score)[0];
    const canvas = document.createElement('canvas');
    canvas.width = w * grid.cols;
    canvas.height = h * grid.rows;
    const ctx = canvas.getContext('2d');
    boxes.forEach(([file, x, y, sw, sh], i) => {
        const dx = (i % grid.cols)*w + Math.floor((w-sw)/2);
        const dy = Math.floor(i / grid.cols)*h + h-sh;
        ctx.drawImage(sources[file], x, y, sw, sh, dx, dy, sw, sh);
    });
    return { blob: await canvasBlob(canvas), cols: grid.cols, rows: grid.rows, count: boxes.length };
}
