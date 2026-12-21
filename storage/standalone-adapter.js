/**
 * Standalone storage adapter for running ST-Amily-Combat without Amily2.
 * Persists active encounter workspaces and round history in SillyTavern's
 * chat_metadata (with an in-memory Map fallback for headless/test usage).
 */

import { normalizeCombatTemporaryMetadata } from './temporary-workspace.js';

const METADATA_KEY = 'st_thecity_combat_v1';
const MAX_HISTORY_ENTRIES = 64;

function deepClone(value) {
    if (typeof structuredClone === 'function') {
        return structuredClone(value);
    }
    return JSON.parse(JSON.stringify(value));
}

function createStorageError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

export function createStandaloneStorageAdapter({
    getContext = () => null,
    saveMetadata = null,
    persistInChatMetadata = true,
} = {}) {
    const memoryBuckets = new Map();

    function getBucket(chatId) {
        if (!chatId) {
            throw createStorageError('COMBAT_NO_ACTIVE_CHAT', '战斗操作需要一个已加载的聊天。');
        }
        const context = safeGetContext(getContext);
        const metadata = persistInChatMetadata
            ? (context?.chatMetadata || context?.chat_metadata || null)
            : null;
        if (metadata && typeof metadata === 'object') {
            if (!metadata[METADATA_KEY] || typeof metadata[METADATA_KEY] !== 'object') {
                metadata[METADATA_KEY] = {
                    workspace: null,
                    history: [],
                };
            }
            return {
                bucket: metadata[METADATA_KEY],
                persisted: true,
            };
        }
        if (!memoryBuckets.has(chatId)) {
            memoryBuckets.set(chatId, {
                workspace: null,
                history: [],
            });
        }
        return {
            bucket: memoryBuckets.get(chatId),
            persisted: false,
        };
    }

    function notifySaved(persisted) {
        if (persisted && typeof saveMetadata === 'function') {
            try {
                saveMetadata();
            } catch {
                // Non-fatal in UI/test environments.
            }
        }
    }

    return {
        kind: 'standalone',

        isAvailable() {
            return true;
        },

        getWorkspaceNamespace() { return 'combat'; },
        getCapabilities() {
            return Object.freeze({
                mode: 'standalone',
                amily2Detected: false,
                canReadUserTables: false,
                canUseTemporaryTables: false,
                canPersistModuleTables: false,
                canPersistChatMetadata: Boolean(persistInChatMetadata),
            });
        },

        async listUserTables() {
            return [];
        },

        async readActiveWorkspace(chatScope) {
            const { bucket } = getBucket(chatScope.chatId);
            if (!bucket.workspace) return null;
            const cloned = deepClone(bucket.workspace);
            cloned.metadata = normalizeCombatTemporaryMetadata(cloned.metadata, cloned.revision);
            return cloned;
        },

        async createWorkspace(chatScope, { ids, metadata, combatants }) {
            const { bucket, persisted } = getBucket(chatScope.chatId);
            if (bucket.workspace) {
                throw createStorageError(
                    'COMBAT_ACTIVE_ENCOUNTER_EXISTS',
                    `当前聊天已有进行中的临时战斗 "${bucket.workspace.metadata?.encounterId || ''}"；请先结束该战斗。`,
                );
            }
            const normalizedMetadata = normalizeCombatTemporaryMetadata(metadata, 0);
            const workspace = {
                ids: deepClone(ids),
                groupId: ids.groupId,
                actorTableId: ids.actorTableId,
                revision: 0,
                table: null,
                metadata: normalizedMetadata,
                combatants: deepClone(combatants),
            };
            bucket.workspace = workspace;
            notifySaved(persisted);
            return deepClone(workspace);
        },

        async updateWorkspace(chatScope, { ids, expectedRevision, metadataPatch, combatants }) {
            const { bucket, persisted } = getBucket(chatScope.chatId);
            const current = bucket.workspace;
            if (!current || current.groupId !== ids.groupId) {
                throw createStorageError('COMBAT_NO_ACTIVE_ENCOUNTER', '当前聊天没有进行中的战斗。');
            }
            if (current.revision !== expectedRevision) {
                throw createStorageError('COMBAT_REVISION_STALE', '战斗状态版本已过期，请刷新后重试。');
            }
            const nextRevision = current.revision + 1;
            const mergedMetadata = {
                ...current.metadata,
                ...(metadataPatch || {}),
                revision: nextRevision,
            };
            const normalizedMetadata = normalizeCombatTemporaryMetadata(mergedMetadata, nextRevision);
            const nextWorkspace = {
                ...current,
                revision: nextRevision,
                metadata: normalizedMetadata,
                combatants: deepClone(combatants),
            };
            bucket.workspace = nextWorkspace;
            notifySaved(persisted);
            return deepClone(nextWorkspace);
        },

        async dropWorkspace(chatScope, { groupId, expectedRevision } = {}) {
            const { bucket, persisted } = getBucket(chatScope.chatId);
            if (!bucket.workspace) return { dropped: false, releasedTableCount: 0 };
            if (groupId && bucket.workspace.groupId !== groupId) {
                return { dropped: false, releasedTableCount: 0 };
            }
            if (expectedRevision !== undefined && bucket.workspace.revision !== expectedRevision) {
                throw createStorageError('COMBAT_REVISION_STALE', '战斗状态版本已过期，请刷新后重试。');
            }
            bucket.workspace = null;
            notifySaved(persisted);
            return { dropped: true, releasedTableCount: 1 };
        },

        async appendHistoryEntry(chatScope, entry) {
            const { bucket, persisted } = getBucket(chatScope.chatId);
            if (!Array.isArray(bucket.history)) {
                bucket.history = [];
            }
            bucket.history.push(deepClone(entry));
            if (bucket.history.length > MAX_HISTORY_ENTRIES) {
                bucket.history.splice(0, bucket.history.length - MAX_HISTORY_ENTRIES);
            }
            notifySaved(persisted);
            return bucket.history.length;
        },

        async listHistoryEntries(chatScope) {
            const { bucket } = getBucket(chatScope.chatId);
            return deepClone(Array.isArray(bucket.history) ? bucket.history : []);
        },
    };
}

function safeGetContext(getContext) {
    try {
        return typeof getContext === 'function' ? getContext() : null;
    } catch {
        return null;
    }
}
