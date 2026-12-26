import { aborted, check, saveJson } from './common.js';
import { validateDraft } from './drafts.js';
import { decodeClip, MAX_BYTES, MAX_FILES, prepareClip } from './media.js';

const FORMAT = 'thecity.combat.stage/1';
const MAX_BUNDLE = 64 * 1024 * 1024;
const STORES = ['clips', 'files', 'drafts', 'options'];

export async function openLibrary(scope) {
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('thecity-stage-v1:' + scope, 1);
        req.onupgradeneeded = () => {
            const connection = req.result;
            for (const name of STORES) connection.createObjectStore(name);
            req.transaction.objectStore('clips').createIndex('slot', 'slot', { unique: true });
        };
        req.onblocked = () => reject(new Error('请关闭其他工坊页后重试'));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    db.onversionchange = () => db.close();

    function run(names, mode, work) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(names, mode);
            let request;
            tx.oncomplete = () => resolve(request?.result);
            tx.onabort = () => reject(tx.error || new Error('本地存储写入未完成'));
            try { request = work(name => tx.objectStore(name)); }
            catch (e) { tx.abort(); reject(e); }
        });
    }
    const all = name => run([name], 'readonly', store => store(name).getAll());
    const get = (name, key) => run([name], 'readonly', store => store(name).get(key));
    const put = (name, key, value) => run([name], 'readwrite', store => store(name).put(value, key));

    return {
        catalog: () => all('clips'), drafts: () => all('drafts'), files: id => get('files', id),
        option: key => get('options', key), setOption: (key, value) => put('options', key, value),
        saveDraft: draft => put('drafts', draft.id, validateDraft(draft)),
        removeDraft: id => run(['drafts'], 'readwrite', s => s('drafts').delete(id)),
        removeClip: id => run(['clips', 'files'], 'readwrite', s => {
            s('clips').delete(id);
            s('files').delete(id);
        }),
        saveClip: ({ meta, files }) => run(['clips', 'files', 'options'], 'readwrite', s => {
            s('clips').put(meta, meta.id);
            s('files').put(files, meta.id);
            if (meta.pose === 'background') s('options').put(meta.id, 'background');
        }),
        importPackage: ({ clips, drafts, background }) => run(STORES, 'readwrite', s => {
            // Refuse collisions here as well as in the UI, including concurrent imports.
            for (const { meta, files } of clips) {
                s('clips').add(meta, meta.id);
                s('files').add(files, meta.id);
            }
            for (const d of drafts) s('drafts').add(d, d.id);
            if (background) s('options').put(background, 'background');
        }),
        close: () => db.close(),
    };
}

export function toBase64(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
}

export function fromBase64(text) {
    check(typeof text === 'string' && text.length <= Math.ceil(MAX_BYTES / 3) * 4, '图片数据过大或无效');
    let decoded;
    try { decoded = atob(text); } catch { throw new Error('图片 Base64 格式无效'); }
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
}

export async function exportProject(db, signal) {
    const [catalog, drafts, background] = await Promise.all([db.catalog(), db.drafts(), db.option('background')]);
    check(catalog.length + drafts.length, '请先保存至少一项素材或草稿');
    check(catalog.length <= 512 && drafts.length <= 512, '工程条目过多');
    const bytes = catalog.reduce((sum, m) => sum + m.bytes, 0);
    check(bytes * 4 / 3 < MAX_BUNDLE, '工程超过 64 MiB，请减少大图后再导出');
    check(catalog.reduce((n, m) => n + m.pixels, 0) <= 256 * 1024 * 1024, '工程展开后过大，请分动作导出图集');
    const clips = [];
    for (const meta of catalog) {
        aborted(signal);
        const files = await db.files(meta.id);
        check(files, '素材在导出时被修改，请重试');
        const png = [];
        for (const file of files) png.push(await toBase64(file));
        clips.push({ meta, png });
    }
    aborted(signal);
    const bundle = { format: FORMAT, clips, drafts, background: catalog.some(c => c.id === background) ? background : '' };
    check(new Blob([JSON.stringify(bundle, null, 2)]).size <= MAX_BUNDLE, '工程超过 64 MiB');
    saveJson(bundle, '演出工坊.stage');
}

export async function readProject(file, signal) {
    check(file.size > 0 && file.size <= MAX_BUNDLE, '工程文件需在 64 MiB 内');
    const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    check(data?.format === FORMAT && Array.isArray(data.clips) && data.clips.length <= 512
        && Array.isArray(data.drafts) && data.drafts.length <= 512, '请选择工坊导出的 .stage.json 工程');
    const drafts = data.drafts.map(validateDraft);
    const clips = [];
    let decodedPixels = 0;
    for (const item of data.clips) {
        aborted(signal);
        check(item?.meta && Array.isArray(item.png) && item.png.length <= MAX_FILES, '工程素材无效');
        const clip = await prepareClip(item.meta, item.png.map(fromBase64), signal);
        decodedPixels += clip.meta.pixels;
        check(decodedPixels <= 256 * 1024 * 1024, '工程展开后过大');
        // Verify payloads before entering the single commit transaction.
        const decoded = await decodeClip(clip, signal, 96);
        decoded.close();
        clips.push(clip);
    }
    const background = clips.find(c => c.meta.pose === 'background' && c.meta.id === data.background)?.meta.id || '';
    return { clips, drafts, background };
}

// Merging a backup never silently overwrites material made on this device.
export function mergeProject(pkg, catalog, drafts) {
    const ids = new Set(catalog.map(m => m.id));
    const slots = new Set(catalog.map(m => m.slot));
    const roleIds = new Set(drafts.map(d => d.id));
    const newClips = pkg.clips.filter(({ meta }) => {
        if (ids.has(meta.id) || slots.has(meta.slot)) return false;
        ids.add(meta.id);
        slots.add(meta.slot);
        return true;
    });
    const newDrafts = pkg.drafts.filter(d => {
        if (roleIds.has(d.id)) return false;
        roleIds.add(d.id);
        return true;
    });
    return {
        clips: newClips, drafts: newDrafts,
        background: newClips.some(c => c.meta.id === pkg.background) ? pkg.background : '',
        skipped: pkg.clips.length + pkg.drafts.length - newClips.length - newDrafts.length,
    };
}
