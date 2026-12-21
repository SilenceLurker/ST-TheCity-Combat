/**
 * SillyTavern Host Lorebook Bridge for ST-TheCity-Combat.
 *
 * Bridges `createLorebookBindingCoordinator` to live SillyTavern WorldInfo,
 * Persona (`{{user}}`), Character (`{{char}}`), optional Amily2 managed host,
 * and cross-tab BroadcastChannel RPC for `ui/designer.html`.
 */

import { getContext } from '/scripts/extensions.js';
import {
    world_names,
    world_info,
    loadWorldInfo,
    saveWorldInfo,
    createNewWorldInfo,
    charUpdatePrimaryWorld,
    setWorldInfoButtonClass,
} from '/scripts/world-info.js';
import {
    user_avatar,
    setPersonaDescription,
    getOrCreatePersonaDescriptor,
} from '/scripts/personas.js';
import { power_user } from '/scripts/power-user.js';
import { saveSettingsDebounced } from '/script.js';
import { createWorldInfoCodexAdapter } from '../codex/worldinfo-adapter.js';
import { createLorebookBindingCoordinator } from '../codex/lorebook-binding.js';

export const LOREBOOK_BRIDGE_CHANNEL = 'st_thecity_combat_bridge_v1';
export const HOST_GLOBAL_KEY = '__THECITY_COMBAT_HOST__';

function safeString(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function getLivePersonaContext() {
    const ctx = getContext?.() || {};
    const descriptor = power_user?.personas?.[user_avatar];
    const name = safeString(ctx.name1) || safeString(descriptor?.name) || 'User';
    const lorebook = safeString(power_user?.persona_description_lorebook) || safeString(descriptor?.lorebook);
    return { name, lorebook };
}

function bindLivePersonaBook(bookName) {
    const name = safeString(bookName);
    if (!name) return;
    power_user.persona_description_lorebook = name;
    if (typeof getOrCreatePersonaDescriptor === 'function') {
        const descriptor = getOrCreatePersonaDescriptor();
        if (descriptor && typeof descriptor === 'object') {
            descriptor.lorebook = name;
        }
    }
    if (typeof globalThis.jQuery === 'function') {
        globalThis.jQuery('#persona_lore_button').toggleClass('world_set', true);
    }
    setPersonaDescription?.();
    saveSettingsDebounced?.();
}

function resolveCharacterEntry(characterRef = null) {
    const ctx = getContext?.() || {};
    const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
    const activeIndex = ctx.characterId;
    if (characterRef === null || characterRef === undefined || characterRef === '') {
        if (activeIndex !== undefined && activeIndex !== null && characters[activeIndex]) {
            return { index: activeIndex, character: characters[activeIndex] };
        }
        return { index: null, character: null };
    }
    if (typeof characterRef === 'number' && characters[characterRef]) {
        return { index: characterRef, character: characters[characterRef] };
    }
    const refText = safeString(characterRef);
    const idx = characters.findIndex(c => c?.avatar === refText || c?.name === refText);
    if (idx >= 0) return { index: idx, character: characters[idx] };
    return { index: null, character: null };
}

function getLiveCharacterContext(characterRef = null) {
    const { index, character } = resolveCharacterEntry(characterRef);
    if (!character) {
        return { id: null, name: 'Character', primaryBook: '', additionalBooks: [] };
    }
    const primaryBook = safeString(character?.data?.extensions?.world);
    const avatarBase = safeString(character.avatar).replace(/\.[^/.]+$/, '');
    const extraRecord = Array.isArray(world_info?.charLore)
        ? world_info.charLore.find(item => item?.name === avatarBase || item?.name === character.avatar)
        : null;
    const additionalBooks = Array.isArray(extraRecord?.extraBooks)
        ? extraRecord.extraBooks.map(safeString).filter(Boolean)
        : [];
    return {
        id: index,
        avatar: safeString(character.avatar),
        name: safeString(character.name) || 'Character',
        primaryBook,
        additionalBooks,
    };
}

async function bindLiveCharacterBook(characterRef, bookName) {
    const { index, character } = resolveCharacterEntry(characterRef);
    const ctx = getContext?.() || {};
    if (!character || index === null || index !== ctx.characterId) {
        throw new Error('仅支持自动绑定当前激活聊天中的角色世界书。');
    }
    const targetName = safeString(bookName);
    if (!targetName) return;
    if (typeof charUpdatePrimaryWorld === 'function') {
        await charUpdatePrimaryWorld(targetName);
        setWorldInfoButtonClass?.(index, true);
    }
}

function probeAmily2LorebookHost() {
    try {
        const bus = globalThis.window?.Amily2Bus || globalThis.Amily2Bus || null;
        if (!bus || typeof bus.query !== 'function') return null;
        const service = bus.query('LorebookHost') || bus.query('PersonaLorebookHost') || null;
        if (!service) return null;
        return service;
    } catch {
        return null;
    }
}

export function createStLorebookHost() {
    const worldInfoAdapter = createWorldInfoCodexAdapter({
        loadWorldInfo: async name => (await loadWorldInfo(name)) ?? null,
        saveWorldInfo: async (name, data) => saveWorldInfo(name, data, true),
        listWorldNames: () => (Array.isArray(world_names) ? [...world_names] : []),
    });

    const coordinator = createLorebookBindingCoordinator({
        worldInfoAdapter,
        createWorldBook: async bookName => {
            if (Array.isArray(world_names) && world_names.includes(bookName)) return false;
            return Boolean(await createNewWorldInfo(bookName, { interactive: false }));
        },
        listWorldNames: () => (Array.isArray(world_names) ? [...world_names] : []),
        getPersonaContext: () => getLivePersonaContext(),
        bindPersonaBook: bookName => bindLivePersonaBook(bookName),
        getCharacterContext: ref => getLiveCharacterContext(ref),
        bindCharacterBook: (ref, bookName) => bindLiveCharacterBook(ref, bookName),
        getAmily2LorebookHost: () => probeAmily2LorebookHost(),
    });

    async function getHostStatus() {
        const personaCtx = getLivePersonaContext();
        const charCtx = getLiveCharacterContext(null);
        const personaTarget = await coordinator.resolveTargetBook({ scope: 'persona', createIfMissing: false });
        const hasCharacter = charCtx.id !== null;
        const charTarget = hasCharacter
            ? await coordinator.resolveTargetBook({ scope: 'character', createIfMissing: false })
            : { bookName: '', strategy: 'dedicated_bound', additionalBooks: [] };
        return {
            connected: true,
            mode: 'sillytavern',
            collectionBookName: coordinator.collectionBookName,
            worldCount: Array.isArray(world_names) ? world_names.length : 0,
            persona: {
                name: personaCtx.name,
                boundBook: personaCtx.lorebook,
                targetBook: personaTarget.bookName,
                strategy: personaTarget.strategy,
            },
            character: {
                hasCharacter,
                id: charCtx.id,
                name: charCtx.name,
                primaryBook: charCtx.primaryBook,
                additionalBooks: charCtx.additionalBooks,
                targetBook: charTarget.bookName,
                strategy: charTarget.strategy,
            },
        };
    }

    return {
        mode: 'sillytavern',
        collectionBookName: coordinator.collectionBookName,
        ping: async () => ({ ok: true, mode: 'sillytavern' }),
        getHostStatus,
        resolveTargetBook: options => coordinator.resolveTargetBook(options),
        listCollection: filters => coordinator.listCollection(filters),
        saveToCollection: (asset, options) => coordinator.saveToCollection(asset, options),
        removeFromCollection: assetId => coordinator.removeFromCollection(assetId),
        equipAssetsFromCollection: options => coordinator.equipAssetsFromCollection(options),
        saveAssetToScope: options => coordinator.saveAssetToScope(options),
        removeAssetFromScope: options => coordinator.removeAssetFromScope(options),
        unequipAssetFromScope: options => coordinator.unequipAssetFromScope(options),
        readCombatLoadout: options => coordinator.readCombatLoadout(options),
        async readExternalSkillLibraries() {
            const win = globalThis.window || globalThis;
            const candidates = [win?.技能库, win?.parent?.技能库];
            for (const lib of candidates) {
                if (!lib || typeof lib !== 'object') continue;
                try {
                    if (typeof lib.全部 === 'function') {
                        return { available: true, source: 'moon_project_skill_lib', payload: lib.全部() };
                    }
                    if (typeof lib.导出 === 'function') {
                        const raw = lib.导出();
                        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                        return { available: true, source: 'moon_project_skill_lib', payload: parsed };
                    }
                    if (typeof lib.列表 === 'function') {
                        return { available: true, source: 'moon_project_skill_lib', payload: lib.列表() };
                    }
                    if (lib.内置 && typeof lib.内置 === 'object') {
                        return { available: true, source: 'moon_project_skill_lib', payload: lib.内置 };
                    }
                } catch {
                    // Ignore inaccessible external library object and continue probing.
                }
            }
            return { available: false, source: '', payload: null };
        },
    };
}

let initializedChannel = null;

export function initStLorebookHost() {
    const host = createStLorebookHost();
    globalThis[HOST_GLOBAL_KEY] = host;

    if (!initializedChannel && typeof globalThis.BroadcastChannel === 'function') {
        try {
            const channel = new globalThis.BroadcastChannel(LOREBOOK_BRIDGE_CHANNEL);
            channel.addEventListener('message', async event => {
                const payload = event?.data;
                if (!payload || typeof payload !== 'object' || !payload.requestId || !payload.method) return;
                const fn = host[payload.method];
                if (typeof fn !== 'function') {
                    channel.postMessage({
                        requestId: payload.requestId,
                        ok: false,
                        error: { message: `Unknown host bridge method: ${payload.method}`, code: 'BRIDGE_UNKNOWN_METHOD' },
                    });
                    return;
                }
                try {
                    const args = Array.isArray(payload.args) ? payload.args : [];
                    const result = await fn(...args);
                    channel.postMessage({ requestId: payload.requestId, ok: true, result });
                } catch (error) {
                    channel.postMessage({
                        requestId: payload.requestId,
                        ok: false,
                        error: {
                            message: error?.message || String(error),
                            code: error?.code || 'BRIDGE_CALL_FAILED',
                        },
                    });
                }
            });
            initializedChannel = channel;
        } catch {
            // BroadcastChannel may be unavailable in restricted contexts.
        }
    }
    return host;
}
