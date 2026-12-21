/**
 * Amily2Bus storage adapter for ST-Amily-Combat.
 *
 * Uses Amily2's public Bus API and TableSystem service when Amily2 is present:
 * - Reads user-owned tables via `bus.query('TableSystem').listTables()`
 * - Stores active encounter state in TableSystem temporary groups
 * - Optionally persists combat summaries into a plugin-owned module table
 */

import {
    createCombatTemporaryActorRows,
    createCombatTemporaryActorTableDefinition,
    createCombatTemporaryActorUpdateOperations,
    createCombatTemporaryIds,
    normalizeCombatTemporaryMetadata,
    restoreCombatantsFromTemporaryTable,
} from './temporary-workspace.js';

export const THECITY_COMBAT_BUS_PLUGIN_NAME = 'TheCityCombat';
export function deriveBusOwnerNamespace(caller) {
    return String(caller ?? '').trim().replace(/System$/u, '').replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase();
}
const PERSISTENT_SUMMARY_TABLE_ID = 'thecity_combat_round_history';

function createBusStorageError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
}

function isTableServiceUnavailable(error) {
    return String(error?.message || error).includes("Service 'TableSystem' is not available.");
}

export function createAmily2BusStorageAdapter({
    getBus = () => globalThis.window?.Amily2Bus || globalThis.Amily2Bus || null,
    pluginName = THECITY_COMBAT_BUS_PLUGIN_NAME,
    persistHistoryToModuleTable = true,
    retryAttempts = 10,
    retryDelayMs = 40,
} = {}) {
    const groupNamespace = deriveBusOwnerNamespace(pluginName);
    let registeredContext = null;
    let registeredBusRef = null;
    let historyTableRegistered = false;

    function resolveBus() {
        try {
            const bus = typeof getBus === 'function' ? getBus() : null;
            if (bus && typeof bus.register === 'function' && typeof bus.query === 'function') {
                return bus;
            }
        } catch {
            // Ignore probe failures.
        }
        return null;
    }

    function ensureBusContext() {
        const bus = resolveBus();
        if (!bus) return null;
        if (registeredContext && registeredBusRef === bus) {
            return registeredContext;
        }
        try {
            registeredContext = bus.register(pluginName);
            registeredBusRef = bus;
            historyTableRegistered = false;
            return registeredContext;
        } catch {
            return null;
        }
    }

    async function callTableService(method, ...args) {
        const ctx = ensureBusContext();
        if (!ctx) {
            throw createBusStorageError('AMILY2_BUS_UNAVAILABLE', 'Amily2Bus 不可用。');
        }
        let lastError = null;
        for (let attempt = 0; attempt < retryAttempts; attempt++) {
            try {
                return await ctx.callService('TableSystem', method, ...args);
            } catch (error) {
                if (!isTableServiceUnavailable(error)) throw error;
                lastError = error;
                if (retryDelayMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, retryDelayMs));
                }
            }
        }
        throw lastError || createBusStorageError('AMILY2_TABLE_SERVICE_UNAVAILABLE', 'Amily2 TableSystem 服务未就绪。');
    }

    async function ensurePersistentHistoryTable(chatScope) {
        if (!persistHistoryToModuleTable || historyTableRegistered) return;
        const definition = {
            id: PERSISTENT_SUMMARY_TABLE_ID,
            name: '战斗战报记录',
            schemaVersion: 1,
            columns: [
                { id: 'entryId', name: '记录 ID', primaryKey: true },
                { id: 'encounterId', name: '战斗 ID' },
                { id: 'round', name: '回合' },
                { id: 'summary', name: '战报摘要' },
                { id: 'timestamp', name: '时间' },
            ],
            note: '由 ST-TheCity-Combat 独立战斗插件维护的战报持久化记录表。',
        };
        try {
            await callTableService('registerTableDefinition', definition);
            await callTableService('ensureRegisteredTable', PERSISTENT_SUMMARY_TABLE_ID, {
                expectedChatId: chatScope.chatId,
            });
            historyTableRegistered = true;
        } catch {
            // Optional persistence should never break core battle flow.
        }
    }

    return {
        kind: 'amily2-bus',

        isAvailable() {
            const bus = resolveBus();
            if (!bus) return false;
            return Boolean(bus.query('TableSystem') || ensureBusContext());
        },

        getBusContext() {
            return ensureBusContext();
        },

        exposePublicApi(apiMethods) {
            const ctx = ensureBusContext();
            if (!ctx || typeof ctx.expose !== 'function') return false;
            try {
                ctx.expose(apiMethods);
                return true;
            } catch {
                return false;
            }
        },

        getWorkspaceNamespace() { return groupNamespace; },
        getCapabilities() {
            const bus = resolveBus();
            const tableApi = bus ? bus.query('TableSystem') : null;
            const ctx = bus ? ensureBusContext() : null;
            return Object.freeze({
                mode: 'amily2-bus',
                amily2Detected: Boolean(bus),
                canReadUserTables: Boolean(tableApi && typeof tableApi.listTables === 'function'),
                canUseTemporaryTables: Boolean(ctx),
                canPersistModuleTables: Boolean(ctx && persistHistoryToModuleTable),
                canPersistChatMetadata: false,
            });
        },

        async listUserTables() {
            const bus = resolveBus();
            if (!bus) return [];
            const tableApi = bus.query('TableSystem');
            if (!tableApi || typeof tableApi.listTables !== 'function') return [];
            const tables = tableApi.listTables();
            return Array.isArray(tables) ? tables : [];
        },

        async readActiveWorkspace(chatScope) {
            const groups = await callTableService('listTemporaryGroups', {
                namespace: groupNamespace,
                expectedChatId: chatScope.chatId,
            });
            if (!Array.isArray(groups) || groups.length === 0) return null;
            if (groups.length > 1) {
                throw createBusStorageError(
                    'COMBAT_TEMP_GROUP_AMBIGUOUS',
                    '当前聊天存在多个临时战斗 GROUP，已拒绝选择不明确的战局。',
                );
            }
            const group = groups[0];
            const metadata = normalizeCombatTemporaryMetadata(group.metadata, group.revision);
            const ids = createCombatTemporaryIds(metadata.encounterId, groupNamespace);
            if (group.groupId !== ids.groupId) {
                throw createBusStorageError('COMBAT_TEMP_GROUP_ID_MISMATCH', '临时战斗 GROUP 与战斗 ID 不匹配。');
            }
            const table = await callTableService('queryTemporaryTable', {
                groupId: ids.groupId,
                tableId: ids.actorTableId,
                expectedChatId: chatScope.chatId,
            });
            if (table?.groupRevision !== group.revision) {
                throw createBusStorageError('COMBAT_REVISION_STALE', '临时战斗在读取期间发生变化，请重试。');
            }
            const combatants = restoreCombatantsFromTemporaryTable(table, ids);
            return {
                ids,
                groupId: group.groupId,
                actorTableId: ids.actorTableId,
                revision: group.revision,
                table,
                metadata,
                combatants,
            };
        },

        async createWorkspace(chatScope, { ids, metadata, combatants }) {
            const existing = await this.readActiveWorkspace(chatScope);
            if (existing) {
                throw createBusStorageError(
                    'COMBAT_ACTIVE_ENCOUNTER_EXISTS',
                    `当前聊天已有进行中的临时战斗 "${existing.metadata.encounterId}"；请先结束该战斗。`,
                );
            }
            let groupCreated = false;
            try {
                await callTableService('createTemporaryGroup', {
                    groupId: ids.groupId,
                    lifetime: 'manual',
                    metadata,
                    expectedChatId: chatScope.chatId,
                });
                groupCreated = true;

                const actorTable = await callTableService('createTemporaryTable', {
                    groupId: ids.groupId,
                    definition: createCombatTemporaryActorTableDefinition(ids),
                    initialRows: createCombatTemporaryActorRows(combatants, ids),
                    expectedChatId: chatScope.chatId,
                });
                const normalizedMetadata = normalizeCombatTemporaryMetadata(metadata, 0);
                const restoredCombatants = restoreCombatantsFromTemporaryTable(actorTable, ids);
                return {
                    ids,
                    groupId: ids.groupId,
                    actorTableId: ids.actorTableId,
                    revision: 0,
                    table: actorTable,
                    metadata: normalizedMetadata,
                    combatants: restoredCombatants,
                };
            } catch (error) {
                if (groupCreated) {
                    try {
                        await callTableService('dropTemporaryGroup', {
                            groupId: ids.groupId,
                            expectedChatId: chatScope.chatId,
                        });
                    } catch {
                        // Best-effort cleanup.
                    }
                }
                throw error;
            }
        },

        async updateWorkspace(chatScope, { ids, table, expectedRevision, metadataPatch, combatants }) {
            const mutation = await callTableService('mutateTemporaryRecords', {
                groupId: ids.groupId,
                tableId: ids.actorTableId,
                expectedRevision,
                operations: createCombatTemporaryActorUpdateOperations(table, combatants, ids),
                metadataPatch,
                expectedChatId: chatScope.chatId,
            });
            if (!mutation?.group || !mutation?.table) {
                throw createBusStorageError(
                    'COMBAT_MUTATION_INVALID',
                    'TableSystem returned an invalid temporary combat mutation result.',
                );
            }
            const committedMetadata = normalizeCombatTemporaryMetadata(
                mutation.group.metadata,
                mutation.group.revision,
            );
            const committedCombatants = restoreCombatantsFromTemporaryTable(mutation.table, ids);
            return {
                ids,
                groupId: ids.groupId,
                actorTableId: ids.actorTableId,
                revision: mutation.group.revision,
                table: mutation.table,
                metadata: committedMetadata,
                combatants: committedCombatants,
            };
        },

        async dropWorkspace(chatScope, { groupId, expectedRevision } = {}) {
            if (!groupId) {
                const active = await this.readActiveWorkspace(chatScope);
                if (!active) return { dropped: false, releasedTableCount: 0 };
                groupId = active.groupId;
                expectedRevision = active.revision;
            }
            const dropped = await callTableService('dropTemporaryGroup', {
                groupId,
                expectedRevision,
                expectedChatId: chatScope.chatId,
            });
            return {
                dropped: dropped?.dropped === true,
                releasedTableCount: Number(dropped?.releasedTableCount) || 0,
            };
        },

        async appendHistoryEntry(chatScope, entry) {
            if (!persistHistoryToModuleTable) return 0;
            await ensurePersistentHistoryTable(chatScope);
            if (!historyTableRegistered) return 0;
            try {
                await callTableService('mutateOwnedRecords', {
                    tableId: PERSISTENT_SUMMARY_TABLE_ID,
                    expectedChatId: chatScope.chatId,
                    operations: [
                        {
                            op: 'upsert',
                            record: {
                                entryId: String(entry.entryId || `${entry.encounterId}:r${entry.round}`),
                                encounterId: String(entry.encounterId || ''),
                                round: String(entry.round ?? 0),
                                summary: String(entry.summary || ''),
                                timestamp: String(entry.timestamp || new Date().toISOString()),
                            },
                        },
                    ],
                });
                return 1;
            } catch {
                return 0;
            }
        },

        async listHistoryEntries(chatScope) {
            if (!persistHistoryToModuleTable) return [];
            try {
                const result = await callTableService('queryOwnedRecords', {
                    tableId: PERSISTENT_SUMMARY_TABLE_ID,
                    expectedChatId: chatScope.chatId,
                });
                return Array.isArray(result?.records) ? result.records : [];
            } catch {
                return [];
            }
        },
    };
}
