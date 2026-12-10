import { validateCodexAsset } from './block-schema.js';

export const WORLDINFO_ASSET_FORMAT = 'thecity.codex.asset';
const MARKER = /^\[TheCity:[^\]]+\](?:\s|$)/;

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
    if (!entry || typeof entry !== 'object') return null;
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
export function createWorldInfoCodexAdapter({ loadWorldInfo, saveWorldInfo, listWorldNames } = {}) {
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
        async upsertAssetToBook(bookName, asset) {
            const validated = validateCodexAsset(asset);
            return mutate(bookName, async (name, book) => {
                const matches = matchingEntries(book, validated.id);
                let key = matches[0]?.[0];
                let uid = matches[0]?.[1]?.uid ?? key;
                if (key === undefined) {
                    const used = new Set(Object.keys(book.entries));
                    for (const entry of Object.values(book.entries)) {
                        if (entry?.uid !== undefined) used.add(String(entry.uid));
                    }
                    uid = 0;
                    while (used.has(String(uid))) uid++;
                    key = String(uid);
                }
                book.entries[key] = {
                    ...book.entries[key],
                    ...serializeAssetToWorldInfoEntry(validated, uid),
                };
                for (const [duplicateKey] of matches.slice(1)) delete book.entries[duplicateKey];
                await saveWorldInfo(name, book);
                return { bookName: name, uid, asset: validated };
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
                    try { return JSON.parse(entry?.content)?.format === WORLDINFO_ASSET_FORMAT; }
                    catch { return false; }
                })) found.push(name);
            }
            return found;
        },
    };
    return adapter;
}
