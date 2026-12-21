/**
 * Lorebook Bridge Client for Block Designer UI & Combat Panel UI.
 *
 * Connects to SillyTavern's live host bridge via:
 *   1. `globalThis.__THECITY_COMBAT_HOST__` (same-window extension panel)
 *   2. `globalThis.opener?.__THECITY_COMBAT_HOST__` (Designer opened from ST)
 *   3. `BroadcastChannel('st_thecity_combat_bridge_v1')` (cross-tab RPC)
 *   4. Local browser `localStorage` fallback when opened standalone outside ST
 */

import { createWorldInfoCodexAdapter } from '../codex/worldinfo-adapter.js';
import { createLorebookBindingCoordinator } from '../codex/lorebook-binding.js';

export const LOREBOOK_BRIDGE_CHANNEL = 'st_thecity_combat_bridge_v1';
export const HOST_GLOBAL_KEY = '__THECITY_COMBAT_HOST__';
const LOCAL_BOOKS_STORAGE_KEY = 'st_thecity_combat_local_books_v1';
const LOCAL_META_STORAGE_KEY = 'st_thecity_combat_local_bindings_v1';

let localBridgeCache = null;

function createLocalFallbackBridge() {
    if (localBridgeCache) return localBridgeCache;

    const readJson = (key, fallback) => {
        try {
            const raw = globalThis.localStorage?.getItem(key);
            if (!raw) return fallback;
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : fallback;
        } catch {
            return fallback;
        }
    };

    const writeJson = (key, value) => {
        try {
            globalThis.localStorage?.setItem(key, JSON.stringify(value));
        } catch {
            // Ignore quota errors in private mode.
        }
    };

    const getBooks = () => readJson(LOCAL_BOOKS_STORAGE_KEY, {});
    const saveBooks = books => writeJson(LOCAL_BOOKS_STORAGE_KEY, books);
    const getMeta = () => readJson(LOCAL_META_STORAGE_KEY, {
        persona: { name: 'User', lorebook: '' },
        character: { name: 'Character', primaryBook: '', additionalBooks: [] },
    });
    const saveMeta = meta => writeJson(LOCAL_META_STORAGE_KEY, meta);

    const adapter = createWorldInfoCodexAdapter({
        loadWorldInfo: async name => getBooks()[name] ?? null,
        saveWorldInfo: async (name, data) => {
            const books = getBooks();
            books[name] = data;
            saveBooks(books);
        },
        listWorldNames: async () => Object.keys(getBooks()),
    });

    const coordinator = createLorebookBindingCoordinator({
        worldInfoAdapter: adapter,
        createWorldBook: async name => {
            const books = getBooks();
            if (books[name]) return false;
            books[name] = { entries: {} };
            saveBooks(books);
            return true;
        },
        listWorldNames: async () => Object.keys(getBooks()),
        getPersonaContext: async () => getMeta().persona,
        bindPersonaBook: async name => {
            const meta = getMeta();
            meta.persona.lorebook = name;
            saveMeta(meta);
        },
        getCharacterContext: async () => getMeta().character,
        bindCharacterBook: async (_ref, name) => {
            const meta = getMeta();
            meta.character.primaryBook = name;
            saveMeta(meta);
        },
    });

    localBridgeCache = {
        mode: 'local_fallback',
        collectionBookName: coordinator.collectionBookName,
        async getHostStatus() {
            const meta = getMeta();
            const personaTarget = await coordinator.resolveTargetBook({ scope: 'persona', createIfMissing: false });
            const charTarget = await coordinator.resolveTargetBook({ scope: 'character', createIfMissing: false });
            return {
                connected: false,
                mode: 'local_fallback',
                collectionBookName: coordinator.collectionBookName,
                worldCount: Object.keys(getBooks()).length,
                persona: {
                    name: meta.persona.name,
                    boundBook: meta.persona.lorebook,
                    targetBook: personaTarget.bookName,
                    strategy: personaTarget.strategy,
                },
                character: {
                    hasCharacter: true,
                    id: 'local-char',
                    name: meta.character.name,
                    primaryBook: meta.character.primaryBook,
                    additionalBooks: meta.character.additionalBooks,
                    targetBook: charTarget.bookName,
                    strategy: charTarget.strategy,
                },
            };
        },
        resolveTargetBook: options => coordinator.resolveTargetBook(options),
        listCollection: filters => coordinator.listCollection(filters),
        saveToCollection: (asset, options) => coordinator.saveToCollection(asset, options),
        removeFromCollection: assetId => coordinator.removeFromCollection(assetId),
        equipAssetsFromCollection: options => coordinator.equipAssetsFromCollection(options),
        saveAssetToScope: options => coordinator.saveAssetToScope(options),
        removeAssetFromScope: options => coordinator.removeAssetFromScope(options),
        unequipAssetFromScope: options => coordinator.unequipAssetFromScope(options),
        readCombatLoadout: options => coordinator.readCombatLoadout(options),
        readExternalSkillLibraries: async () => ({ available: false, source: '', payload: null }),
    };
    return localBridgeCache;
}

function callOverBroadcastChannel(method, args = [], timeoutMs = 650) {
    if (typeof globalThis.BroadcastChannel !== 'function') {
        return Promise.reject(new Error('BroadcastChannel unavailable'));
    }
    return new Promise((resolve, reject) => {
        const channel = new globalThis.BroadcastChannel(LOREBOOK_BRIDGE_CHANNEL);
        const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const timer = setTimeout(() => {
            channel.close();
            reject(new Error('SillyTavern host bridge timeout'));
        }, timeoutMs);
        channel.addEventListener('message', event => {
            const data = event?.data;
            if (!data || data.requestId !== requestId) return;
            clearTimeout(timer);
            channel.close();
            if (data.ok) {
                resolve(data.result);
                return;
            }
            const err = new Error(data.error?.message || 'Host bridge call failed');
            if (data.error?.code) err.code = data.error.code;
            reject(err);
        });
        channel.postMessage({ requestId, method, args });
    });
}

function directHost() {
    if (globalThis[HOST_GLOBAL_KEY]) return globalThis[HOST_GLOBAL_KEY];
    try {
        if (globalThis.opener && !globalThis.opener.closed && globalThis.opener[HOST_GLOBAL_KEY]) {
            return globalThis.opener[HOST_GLOBAL_KEY];
        }
    } catch {
        // Cross-origin opener access blocked; BroadcastChannel will handle same-origin fallback.
    }
    return null;
}

export async function getLorebookBridge() {
    const direct = directHost();
    if (direct) return direct;

    try {
        const pong = await callOverBroadcastChannel('ping', [], 450);
        if (pong?.ok) {
            const rpc = method => (...args) => callOverBroadcastChannel(method, args, 3000);
            return {
                mode: 'sillytavern_rpc',
                getHostStatus: rpc('getHostStatus'),
                resolveTargetBook: rpc('resolveTargetBook'),
                listCollection: rpc('listCollection'),
                saveToCollection: rpc('saveToCollection'),
                removeFromCollection: rpc('removeFromCollection'),
                equipAssetsFromCollection: rpc('equipAssetsFromCollection'),
                saveAssetToScope: rpc('saveAssetToScope'),
                removeAssetFromScope: rpc('removeAssetFromScope'),
                unequipAssetFromScope: rpc('unequipAssetFromScope'),
                readCombatLoadout: rpc('readCombatLoadout'),
                readExternalSkillLibraries: rpc('readExternalSkillLibraries'),
            };
        }
    } catch {
        // Fall back to localStorage bridge when SillyTavern host tab is absent.
    }
    return createLocalFallbackBridge();
}
