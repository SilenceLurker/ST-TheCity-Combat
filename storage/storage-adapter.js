/**
 * Dual-mode storage coordinator.
 *
 * Automatically prefers Amily2Bus when detected (unless forced to 'standalone'),
 * and seamlessly falls back to standalone chat_metadata/memory storage when
 * Amily2 is absent or unavailable.
 */

import { createAmily2BusStorageAdapter } from './amily2-bus-adapter.js';
import { createStandaloneStorageAdapter } from './standalone-adapter.js';

export const STORAGE_MODES = Object.freeze({
    AUTO: 'auto',
    AMILY2: 'amily2',
    STANDALONE: 'standalone',
});

export function createDualStorageAdapter({
    mode = STORAGE_MODES.AUTO,
    getBus = () => globalThis.window?.Amily2Bus || globalThis.Amily2Bus || null,
    getContext = () => null,
    saveMetadata = null,
    persistHistoryToModuleTable = true,
    amily2Adapter = null,
    standaloneAdapter = null,
} = {}) {
    let preferredMode = mode;
    const amily2 = amily2Adapter || createAmily2BusStorageAdapter({
        getBus,
        persistHistoryToModuleTable,
    });
    const standalone = standaloneAdapter || createStandaloneStorageAdapter({
        getContext,
        saveMetadata,
    });

    function resolveActiveAdapter() {
        if (preferredMode === STORAGE_MODES.STANDALONE) {
            return standalone;
        }
        if (preferredMode === STORAGE_MODES.AMILY2) {
            if (amily2.isAvailable()) return amily2;
            const error = new Error('已指定 Amily2 存储模式，但未检测到可用的 Amily2Bus。');
            error.code = 'AMILY2_BUS_UNAVAILABLE';
            throw error;
        }
        return amily2.isAvailable() ? amily2 : standalone;
    }

    return {
        setPreferredMode(nextMode) {
            if (!Object.values(STORAGE_MODES).includes(nextMode)) {
                throw new Error(`Unsupported storage mode: ${nextMode}`);
            }
            preferredMode = nextMode;
        },

        getPreferredMode() {
            return preferredMode;
        },

        getActiveAdapter() {
            return resolveActiveAdapter();
        },

        getWorkspaceNamespace() { return resolveActiveAdapter().getWorkspaceNamespace?.() || 'combat'; },
        getCapabilities() {
            const active = resolveActiveAdapter();
            const caps = active.getCapabilities();
            return Object.freeze({
                ...caps,
                preferredMode,
                amily2Available: amily2.isAvailable(),
            });
        },

        exposePublicApi(apiMethods) {
            return amily2.isAvailable() ? amily2.exposePublicApi(apiMethods) : false;
        },

        async listUserTables() {
            if (preferredMode !== STORAGE_MODES.STANDALONE && amily2.isAvailable()) {
                return amily2.listUserTables();
            }
            return standalone.listUserTables();
        },

        readActiveWorkspace(chatScope) {
            return resolveActiveAdapter().readActiveWorkspace(chatScope);
        },

        createWorkspace(chatScope, payload) {
            return resolveActiveAdapter().createWorkspace(chatScope, payload);
        },

        updateWorkspace(chatScope, payload) {
            return resolveActiveAdapter().updateWorkspace(chatScope, payload);
        },

        dropWorkspace(chatScope, payload) {
            return resolveActiveAdapter().dropWorkspace(chatScope, payload);
        },

        appendHistoryEntry(chatScope, entry) {
            return resolveActiveAdapter().appendHistoryEntry(chatScope, entry);
        },

        listHistoryEntries(chatScope) {
            return resolveActiveAdapter().listHistoryEntries(chatScope);
        },
    };
}
