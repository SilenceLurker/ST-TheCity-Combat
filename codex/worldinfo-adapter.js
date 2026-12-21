import { validateCodexAsset } from './block-schema.js';

export const WORLDINFO_ASSET_FORMAT = 'thecity.codex.asset';
export const THECITY_UID_RANGE = Object.freeze({ start: 9000, end: 9199 });
export const COLLECTION_UID_RANGE = Object.freeze({ start: 0, end: 99999 });
const MARKER = /^\[TheCity:[^\]]+\](?:\s|$)/;
const isSummary = entry => /^\[TheCity:rp_summary\](?:\s|$)/i.test(entry?.comment ?? '');

function prose(value, max = 160) {
    if (typeof value !== 'string') return '';
    const text = value.replace(/`{3}[\s\S]*?`{3}/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (/[{}`]|^\[.*\]$/.test(text)) return '';
    return Array.from(text).slice(0, max).join('');
}

function summaryContent(owner, keyPage, identity, skills) {
    const lines = [`${owner || '角色'}的战斗配置`];
    function describe(label, item) {
        const name = prose(item?.name, 64);
        if (!name) return;
        const detail = prose(item.rpDescription) || prose(item.description);
        lines.push(`${label}《${name}》${detail ? '，' + detail : ''}`);
    }
    describe('核心书页', keyPage);
    describe('人格', identity);
    for (const skill of skills) describe(skill?.kind === 'skill_lc' ? '技能' : '战斗书页', skill);
    return lines.join('\n');
}

function assetError(code, message, cause) {
    return Object.assign(new Error(message, { cause }), { code });
}

export function serializeAssetToWorldInfoEntry(asset, existingUid = undefined) {
    const validatedAsset = validateCodexAsset(asset);
    return {
        uid: existingUid,
        key: [validatedAsset.id, validatedAsset.name],
        comment: `[TheCity:${validatedAsset.kind}] ${validatedAsset.name}`,
        content: JSON.stringify({ format: WORLDINFO_ASSET_FORMAT, asset: validatedAsset }),
        disable: true,
        constant: false,
    };
}

export function parseWorldInfoEntryToAsset(entry) {
    if (!entry || typeof entry !== 'object' || isSummary(entry)) return null;
    const marked = MARKER.test(String(entry.comment ?? ''));
    let envelope;
    try {
        envelope = JSON.parse(entry.content);
    } catch (cause) {
        if (!marked) return null;
        throw assetError('CODEX_WORLDINFO_JSON_INVALID', 'TheCity asset entry contains invalid JSON.', cause);
    }
    if (envelope?.format !== WORLDINFO_ASSET_FORMAT) {
        if (!marked) return null;
        throw assetError('CODEX_WORLDINFO_FORMAT_INVALID', 'TheCity asset entry has an invalid format.');
    }
    try {
        return validateCodexAsset(envelope.asset);
    } catch (cause) {
        throw assetError('CODEX_WORLDINFO_ASSET_INVALID', cause.message, cause);
    }
}

/** Providers own host integration; no browser globals are read by this module. */
export function createWorldInfoCodexAdapter({ loadWorldInfo, saveWorldInfo, listWorldNames, uidRange = THECITY_UID_RANGE } = {}) {
    const { start, end } = uidRange ?? {};
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end) {
        throw new RangeError('WorldInfo UID range must satisfy 0 <= start < end with safe integers.');
    }
    const pending = new Map();
    function requireProvider(fn, name) {
        if (typeof fn !== 'function') {
            throw assetError('CODEX_WORLDINFO_PROVIDER_MISSING', `WorldInfo provider requires ${name}.`);
        }
    }
    function normalizeBookName(bookName) {
        if (typeof bookName !== 'string' || !bookName.trim()) throw new TypeError('bookName is required.');
        return bookName.trim();
    }
    async function load(bookName) {
        requireProvider(loadWorldInfo, 'loadWorldInfo');
        const loaded = await loadWorldInfo(bookName);
        if (loaded == null) return { entries: {} };
        if (typeof loaded !== 'object' || Array.isArray(loaded)
            || !loaded.entries || typeof loaded.entries !== 'object' || Array.isArray(loaded.entries)) {
            throw assetError('CODEX_WORLDINFO_BOOK_INVALID', `WorldInfo book ${bookName} must contain an entries record.`);
        }
        // Do not mutate provider-owned snapshots before a successful save.
        return JSON.parse(JSON.stringify(loaded));
    }
    function matchingEntries(book, assetId) {
        return Object.entries(book.entries).filter(([, entry]) => {
            try { return parseWorldInfoEntryToAsset(entry)?.id === assetId; }
            catch { return false; } // Preserve damaged unrelated entries for the editor.
        });
    }
    function mutate(bookName, operation) {
        bookName = normalizeBookName(bookName);
        const next = (pending.get(bookName) || Promise.resolve()).then(async () => {
            requireProvider(saveWorldInfo, 'saveWorldInfo');
            return operation(bookName, await load(bookName));
        });
        const settled = next.catch(() => {});
        pending.set(bookName, settled);
        void settled.then(() => { if (pending.get(bookName) === settled) pending.delete(bookName); });
        return next;
    }
    const adapter = {
        uidRange: Object.freeze({ start, end }),
        async hasBook(bookName) {
            const name = normalizeBookName(bookName);
            await pending.get(name);
            if (typeof listWorldNames === 'function') return (await listWorldNames()).includes(name);
            requireProvider(loadWorldInfo, 'loadWorldInfo');
            return (await loadWorldInfo(name)) != null;
        },
        async readAssetsFromBook(bookName) {
            bookName = normalizeBookName(bookName);
            await pending.get(bookName);
            const book = await load(bookName);
            const assets = [];
            const errors = [];
            for (const [key, entry] of Object.entries(book.entries)) {
                try {
                    const asset = parseWorldInfoEntryToAsset(entry);
                    if (asset) assets.push(asset);
                } catch (error) {
                    errors.push({ uid: entry?.uid ?? key, message: error.message });
                }
            }
            return { bookName, assets, errors };
        },
        async upsertAssetToBook(bookName, asset, options = {}) {
            const validated = validateCodexAsset(asset);
            const range = options?.uidRange ?? { start, end };
            const rStart = range?.start;
            const rEnd = range?.end;
            if (!Number.isSafeInteger(rStart) || !Number.isSafeInteger(rEnd) || rStart < 0 || rStart >= rEnd) {
                throw new RangeError('WorldInfo UID range must satisfy 0 <= start < end with safe integers.');
            }
            const limit = options?.reserveSummarySlot === false ? rEnd + 1 : rEnd;
            return mutate(bookName, async (name, book) => {
                const matches = matchingEntries(book, validated.id);
                let key = matches[0]?.[0];
                let uid = matches[0]?.[1]?.uid ?? key;
                if (key === undefined) {
                    const used = new Set(Object.keys(book.entries).map(Number));
                    for (const entry of Object.values(book.entries)) {
                        if (entry?.uid != null) used.add(Number(entry.uid));
                    }
                    uid = rStart;
                    while (uid < limit && used.has(uid)) uid++;
                    if (uid === limit) throw Object.assign(new RangeError(`No free asset UID in ${rStart}..${limit - 1}.`),
                        { code: 'CODEX_WORLDINFO_UID_RANGE_EXHAUSTED' });
                    key = String(uid);
                }
                const previous = book.entries[key];
                const entry = serializeAssetToWorldInfoEntry(validated, uid);
                book.entries[key] = {
                    ...previous, ...entry,
                    key: previous && Object.hasOwn(previous, 'key') ? previous.key : entry.key,
                    displayIndex: previous?.displayIndex ?? (Number.isSafeInteger(Number(uid)) ? Number(uid) : rStart),
                };
                for (const [duplicateKey] of matches.slice(1)) delete book.entries[duplicateKey];
                await saveWorldInfo(name, book);
                return { bookName: name, uid, asset: validated };
            });
        },
        async syncRpSummaryEntry(bookName, { ownerName = '', keyPage = null, identity = null, skills = [], enabled = false } = {}) {
            return mutate(bookName, async (name, book) => {
                const entries = Object.entries(book.entries);
                const summaries = entries.filter(([, entry]) => isSummary(entry));
                if (enabled !== true && !summaries.length) return { removed: false, updated: false };
                if (enabled === true && entries.some(([key, entry]) =>
                    (Number(key) === end || Number(entry?.uid) === end) && !isSummary(entry))) {
                    throw assetError('CODEX_WORLDINFO_SUMMARY_SLOT_OCCUPIED', `WorldInfo UID ${end} is already occupied.`);
                }
                const previous = book.entries[end];
                for (const [key] of summaries) delete book.entries[key];
                if (enabled === true) {
                    const owner = prose(ownerName, 64);
                    book.entries[end] = {
                        ...previous, uid: end, displayIndex: end, disable: false, constant: false,
                        key: [owner, '战斗书页摘要', '核心书页'].filter(Boolean),
                        comment: `[TheCity:rp_summary] ${owner || '角色'} 战斗配置摘要`,
                        content: summaryContent(owner, keyPage, identity, skills),
                    };
                }
                await saveWorldInfo(name, book);
                return { removed: enabled !== true, updated: enabled === true, uid: end };
            });
        },
        async removeAssetFromBook(bookName, assetId) {
            if (typeof assetId !== 'string' || !assetId.trim()) throw new TypeError('assetId is required.');
            return mutate(bookName, async (name, book) => {
                const matches = matchingEntries(book, assetId);
                if (!matches.length) return { removed: false };
                for (const [key] of matches) delete book.entries[key];
                await saveWorldInfo(name, book);
                return { removed: true };
            });
        },
        async scanAvailableBooks() {
            requireProvider(listWorldNames, 'listWorldNames');
            const names = await listWorldNames();
            if (!Array.isArray(names) || names.some(name => typeof name !== 'string')) {
                throw assetError('CODEX_WORLDINFO_NAMES_INVALID', 'listWorldNames must return a string array.');
            }
            const found = [];
            for (const name of new Set(names)) {
                // A damaged TheCity entry is still discoverable so it can be repaired.
                const book = await load(normalizeBookName(name));
                if (Object.values(book.entries).some(entry => {
                    if (isSummary(entry)) return false;
                    try { return JSON.parse(entry?.content)?.format === WORLDINFO_ASSET_FORMAT; }
                    catch { return false; }
                })) found.push(name);
            }
            return found;
        },
    };
    return adapter;
}
