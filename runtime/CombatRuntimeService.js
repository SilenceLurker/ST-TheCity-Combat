/**
 * CombatRuntimeService — Decoupled combat lifecycle & orchestration service.
 *
 * Works identically in both standalone mode (chat_metadata / memory) and
 * Amily2 integration mode (Amily2Bus TableSystem temporary groups & module tables).
 */

import { SeededRandom } from '../engine/random.js';
import { combatantToTableRow, COMBAT_MODES } from '../engine/combatant.js';
import { formatHandoff } from './narrative-handoff.js';
import { beginLorScene } from '../engine/modes/lor.js';
import { startLorDeck, isEgoPage, syncFloorEgo } from '../engine/lor-deck.js';
import { validateCodexAsset } from '../codex/block-schema.js';
import { parseCombatProfiles } from '../engine/seed-parser.js';
import { CombatReport } from '../engine/report.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { resolveLcAction } from '../engine/modes/lc.js';
import { resolveCombatRound } from '../engine/round-controller.js';
import {
    assertUniqueCombatActorIds,
    normalizeCombatParseOptions,
} from '../engine/runtime-state.js';
import {
    DEFAULT_COMBAT_RULE_PROFILE,
    createCombatRuleProfile,
    createCombatRuleSnapshot,
    snapshotCombatRuleProfile,
    verifyCombatRuleSnapshot,
} from '../engine/rules-profile.js';
import {
    applyScheduledActionResult,
    createActionSchedule,
    createActionScheduleState,
    nextScheduledAction,
    simulateActionSchedule,
} from '../engine/action-scheduler.js';
import {
    absorbFinalDamage,
    beginRoundShieldLedger,
    clearRoundShieldLedger,
    getRoundShield,
    inspectDefenseKind,
    resolveDefenseAction,
} from '../engine/defense.js';
import {
    createCombatTables,
    createCombatStateUpdateOperations,
    createRoundSummaryOperation,
} from '../storage/table-adapter.js';
import {
    createCombatTableSourceCatalog,
    createCombatantsFromTableSelection,
    previewCombatTableSelection,
} from '../storage/table-source.js';
import {
    createCombatTemporaryIds,
    createCombatTemporaryMetadata,
    createLatestCombatReport,
    formatLatestCombatReportMemoryBlock,
} from '../storage/temporary-workspace.js';
import {
    captureChatScope,
    chatScopesMatch,
} from '../storage/chat-scope.js';
import { createDualStorageAdapter } from '../storage/storage-adapter.js';
import { createRuleProfileStore } from './rule-profile-store.js';

const MAX_COMBAT_LIFECYCLE_SLOTS = 128;

export function createCombatRuntimeService({
    getContext = () => null,
    storageAdapter = null,
    ruleProfileStore = null,
    saveMetadata = null,
    getBus = () => globalThis.window?.Amily2Bus || globalThis.Amily2Bus || null,
    storageMode = 'auto',
} = {}) {
    const storage = storageAdapter || createDualStorageAdapter({
        mode: storageMode,
        getBus,
        getContext,
        saveMetadata,
    });
    const rulesStore = ruleProfileStore || createRuleProfileStore();

    let lifecycleTail = Promise.resolve();
    // Narrative acknowledgements must not advance the combat revision (revision === round).
    const memoryReports = new Map();
    function narrative(execution) {
        assertExecutionContext(execution);
        const ctx = safeGetContext(getContext);
        const metadata = ctx?.chatMetadata ?? ctx?.chat_metadata;
        const key = 'st_thecity_reports_v1';
        const chatId = execution.expectedChatId;
        if (metadata) {
            if (metadata[key]?.chatId !== chatId) metadata[key] = { chatId };
            return metadata[key];
        }
        if (!memoryReports.has(chatId)) memoryReports.set(chatId, { chatId });
        return memoryReports.get(chatId);
    }
    function rowsFor(metadata, book) {
        const rows = metadata.roundReports?.length ? metadata.roundReports : metadata.latestReport
            ? [reportRow(metadata.latestReport)] : [];
        const through = book.encounterId === metadata.encounterId ? book.through ?? 0 : 0;
        return rows.map(row => ({ ...row, narrated: row.narrated || row.round <= through }));
    }
    function reportRow(report, result) {
        const dice = (result?.actionResults ?? []).flatMap(({ resolution }) => {
            if (!resolution?.clashes?.length) return [];
            const rolls = resolution.clashes.map(c => (c.attackTotal ?? '—') + '/' + (c.defenseTotal ?? '—')).join('、');
            return [rolls];
        });
        const text = formatLatestCombatReportMemoryBlock(report).replace('当前可观察状态：', () =>
            (dice.length ? '逐骰终值（攻/守）' + dice.join(' ｜ ') + '\n' : '') + '当前可观察状态：');
        return { round: report.round, text: text.length > 4096
            ? text.slice(0, 3000) + '\n[行动节选]\n' + text.slice(-1000) : text, narrated: false };
    }
    function selectReports(rows, scope) {
        if (!['latest','unseen','full_encounter'].includes(scope)) throw new Error('Unknown report scope.');
        const selected = scope === 'latest' ? rows.slice(-1) : scope === 'unseen' ? rows.filter(r => !r.narrated) : rows;
        if (selected.length < 2) return selected[0]?.text ?? '';
        // Keep the latest state and narrative constraints once, after all earlier actions.
        const past = selected.slice(0, -1).map(r => r.text.split('当前可观察状态：')[0]
            .replace('<Amily2_combat_report>', '').trim().slice(0, 900));
        return selected.at(-1).text.replace('<Amily2_combat_report>', () => '<Amily2_combat_report>\n' + past.join('\n'));
    }
    async function saveNarrative() {
        if (typeof saveMetadata === 'function') await saveMetadata();
    }

    function serializeLifecycle(work) {
        const run = lifecycleTail.then(work, work);
        lifecycleTail = run.then(() => undefined, () => undefined);
        return run;
    }

    function captureExecutionContext() {
        const chatScope = captureChatScope(safeGetContext(getContext));
        if (!chatScope.chatId) {
            const error = new Error('战斗操作需要一个已加载的聊天。');
            error.code = 'COMBAT_NO_ACTIVE_CHAT';
            throw error;
        }
        return Object.freeze({
            chatScope,
            expectedChatId: chatScope.chatId,
        });
    }

    function assertExecutionContext(execution) {
        const liveScope = captureChatScope(safeGetContext(getContext));
        if (!chatScopesMatch(execution?.chatScope, liveScope)) {
            const error = new Error('聊天已变化，战斗操作已取消。');
            error.code = 'COMBAT_STALE_CHAT_CONTEXT';
            throw error;
        }
        return liveScope;
    }

    function createEncounterFromSeeds(seedText, options = {}) {
        const parseOptions = normalizeCombatParseOptions(options);
        const combatants = parseCombatProfiles(seedText, parseOptions);
        assertUniqueCombatActorIds(combatants);
        return createEncounterFromCombatants(combatants, options, parseOptions);
    }

    function createEncounterFromCombatants(combatants, options, parseOptions) {
        assertUniqueCombatActorIds(combatants);
        const seed = requiredText(options.seed ?? Date.now(), 'Combat seed', 4096);
        const encounterId = requiredText(
            options.encounterId ?? `combat:${seed}`,
            'Combat encounterId',
            256,
        );
        const rulesSnapshot = createCombatRuleSnapshot(
            options.rulesProfile ?? rulesStore.getActiveProfile(),
        );
        const rng = new SeededRandom(seed);
        if (options.lorDecks !== undefined) {
            const configs = new Map(Object.entries(options.lorDecks));
            combatants = combatants.map(actor => {
                if (!configs.has(actor.id)) return actor;
                if (actor.mode !== COMBAT_MODES.LOR) throw new TypeError('Only LoR actors can use lorDecks.');
                const config = configs.get(actor.id);
                configs.delete(actor.id);
                const keyPage = config.keyPage ? validateCodexAsset(config.keyPage) : null;
                if (keyPage && keyPage.kind !== 'key_page_lor') throw new TypeError('Expected a LoR key page.');
                const pages = (config.pages ?? []).map(page => {
                    const normalized = validateCodexAsset(page);
                    if (normalized.kind !== 'skill_lor') throw new TypeError('Expected a LoR combat page.');
                    return normalized;
                });
                return beginLorScene(startLorDeck({ ...actor, ...(keyPage ? { speedDice: keyPage.speedDice } : {}), skills: [...actor.skills, ...pages] }, {
                    ...actor.lorDeckConfig, ...keyPage, ...config,
                    deckPageIds: config.deckPageIds ?? keyPage?.deckPageIds ?? actor.lorDeckConfig?.deckPageIds,
                    passives: config.passives ?? keyPage?.passives ?? actor.passives,
                }, rng), rng);
            });
            syncFloorEgo(combatants);
            if (configs.size) throw new Error(`Unknown LoR deck actor: ${configs.keys().next().value}`);
        }
        return {
            schemaVersion: 3,
            encounterId,
            seed,
            ...(options.lorDecks !== undefined ? { rngCursor: rng.snapshot() } : {}),
            rulesSnapshot,
            rulesProfile: rulesSnapshot.profile,
            rulesHash: rulesSnapshot.profileHash,
            hasRulesSnapshot: true,
            parseOptions,
            combatants,
            tableRows: combatants.map(combatantToTableRow),
        };
    }

    async function readUserTables(execution) {
        assertExecutionContext(execution);
        const tables = await storage.listUserTables();
        assertExecutionContext(execution);
        if (!Array.isArray(tables)) {
            const error = new Error('存储适配器返回了无效的用户表目录。');
            error.code = 'COMBAT_TABLE_SOURCE_INVALID';
            throw error;
        }
        return tables;
    }

    async function readRequiredWorkspace(execution) {
        assertExecutionContext(execution);
        const workspace = await storage.readActiveWorkspace(execution.chatScope);
        assertExecutionContext(execution);
        if (!workspace) {
            const error = new Error('当前聊天没有进行中的战斗；请先初始化一场战斗。');
            error.code = 'COMBAT_NO_ACTIVE_ENCOUNTER';
            throw error;
        }
        assertUniqueCombatActorIds(workspace.combatants);
        return workspace;
    }

    async function createWorkspaceTransaction(encounter, sourceKind, execution) {
        assertExecutionContext(execution);
        if (!Array.isArray(encounter.combatants) || encounter.combatants.length === 0) {
            throw new Error('A combat encounter requires at least one combatant.');
        }
        const ids = createCombatTemporaryIds(encounter.encounterId, storage.getWorkspaceNamespace?.() || 'combat');
        const metadata = createCombatTemporaryMetadata({
            encounterId: encounter.encounterId,
            seed: encounter.seed,
            rulesSnapshot: encounter.rulesSnapshot,
            sourceKind,
        });
        if (encounter.rngCursor) metadata.rngCursor = encounter.rngCursor;
        const workspace = await storage.createWorkspace(execution.chatScope, {
            ids,
            metadata,
            combatants: encounter.combatants,
        });
        assertExecutionContext(execution);
        const book = narrative(execution);
        delete book.pendingSettledReport;
        book.encounterId = encounter.encounterId;
        book.through = 0;
        book.generation = (book.generation ?? 0) + 1;
        return createLifecycleDto(workspace, storage.getCapabilities());
    }

    async function getCombatTableSourceCatalog() {
        const execution = captureExecutionContext();
        return createCombatTableSourceCatalog(await readUserTables(execution));
    }

    async function previewCombatTableSource(selection) {
        const execution = captureExecutionContext();
        return previewCombatTableSelection(await readUserTables(execution), selection);
    }

    function restoreEncounter(options = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            const workspace = await readRequiredWorkspace(execution);
            assertExpectedEncounterIdentity(workspace.metadata, options);
            return createLifecycleDto(workspace, storage.getCapabilities());
        });
    }

    function startEncounterFromSeeds(seedText, options = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            assertExecutionContext(execution);
            const encounter = createEncounterFromSeeds(String(seedText ?? ''), options);
            return createWorkspaceTransaction(encounter, 'legacy-text', execution);
        });
    }

    function startEncounterFromLoadouts(combatantsInput, options = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            assertExecutionContext(execution);
            const existing = await storage.readActiveWorkspace(execution.chatScope);
            if (existing) {
                const error = new Error(
                    `当前聊天已有进行中的战斗 "${existing.metadata?.encounterId || ''}"；请先结束该战斗。`,
                );
                error.code = 'COMBAT_ACTIVE_ENCOUNTER_EXISTS';
                throw error;
            }
            if (!Array.isArray(combatantsInput) || combatantsInput.length === 0) {
                throw new TypeError('startEncounterFromLoadouts requires a non-empty combatants array.');
            }
            const cloned = combatantsInput.map(actor => JSON.parse(JSON.stringify(actor)));
            const resolvedOptions = { ...options };
            if (resolvedOptions.lorDecks === undefined) {
                const lorDecks = {};
                for (const actor of cloned) {
                    if (actor?.mode !== COMBAT_MODES.LOR) continue;
                    const config = actor.lorDeckConfig;
                    const lorPages = (actor.skills ?? []).filter(skill => skill?.kind === 'skill_lor'
                        && !isEgoPage(skill) && !actor.egoPool?.some(e => e.pageId === skill.id)
                        && !config?.startingHandPageIds?.includes(skill.id));
                    if (!lorPages.length) continue;
                    const pilePages = [
                        ...(actor.handPages ?? []),
                        ...(actor.deck ?? []),
                        ...(actor.discardPile ?? []),
                    ].filter(page => lorPages.some(skill => skill.id === page?.id));
                    let deckPageIds = config?.deckPageIds?.length ? config.deckPageIds : pilePages.map(page => page.id);
                    if (!deckPageIds.length) {
                        const deckSize = Number(actor.lorDeckRules?.deckSize) || 9;
                        const maxCopies = Number(actor.lorDeckRules?.copies) || 3;
                        const nameCounts = new Map();
                        const built = [];
                        while (built.length < deckSize) {
                            let addedThisPass = false;
                            for (const page of lorPages) {
                                if (built.length >= deckSize) break;
                                const key = page.name || page.id;
                                const used = nameCounts.get(key) || 0;
                                if (used >= maxCopies) continue;
                                nameCounts.set(key, used + 1);
                                built.push(page.id);
                                addedThisPass = true;
                            }
                            if (!addedThisPass) break;
                        }
                        deckPageIds = built;
                    }
                    if (deckPageIds.length) {
                        lorDecks[actor.id] = { ...config, deckPageIds };
                    }
                }
                if (Object.keys(lorDecks).length > 0) {
                    resolvedOptions.lorDecks = lorDecks;
                }
            }
            const parseOptions = normalizeCombatParseOptions(resolvedOptions);
            const encounter = createEncounterFromCombatants(cloned, resolvedOptions, parseOptions);
            return createWorkspaceTransaction(encounter, 'lorebook-loadout', execution);
        });
    }

    function startEncounterFromTableSelection(selection, options = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            assertExecutionContext(execution);
            const existing = await storage.readActiveWorkspace(execution.chatScope);
            if (existing) {
                const error = new Error(
                    `当前聊天已有进行中的战斗 "${existing.metadata?.encounterId || ''}"；请先结束该战斗。`,
                );
                error.code = 'COMBAT_ACTIVE_ENCOUNTER_EXISTS';
                throw error;
            }
            const combatants = createCombatantsFromTableSelection(
                await readUserTables(execution),
                selection,
            );
            assertExecutionContext(execution);
            const parseOptions = normalizeCombatParseOptions(options);
            const encounter = createEncounterFromCombatants(combatants, options, parseOptions);
            return createWorkspaceTransaction(encounter, 'table-selection', execution);
        });
    }

    function resolveEncounterRound(input = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            assertExecutionContext(execution);
            if (!input || typeof input !== 'object' || Array.isArray(input)) {
                throw new TypeError('Combat round lifecycle input must be a JSON object.');
            }
            assertLifecycleRoundSlots(input.slots);
            const workspace = await readRequiredWorkspace(execution);
            const { metadata, combatants, ids, table } = workspace;
            assertExpectedEncounterRevision(metadata, input, 'Combat round');
            if (metadata.round >= Number.MAX_SAFE_INTEGER
                || workspace.revision >= Number.MAX_SAFE_INTEGER) {
                throw new Error('Combat encounter cannot advance beyond the safe integer range.');
            }

            const result = resolveCombatRound({
                encounterId: metadata.encounterId,
                revision: workspace.revision,
                round: metadata.round + 1,
                rulesSnapshot: metadata.rulesSnapshot,
                rng: SeededRandom.restore(metadata.rngCursor),
                combatants,
                slots: input.slots,
                chains: input.chains ?? [],
                stanceChanges: input.stanceChanges,
            });
            assertRoundResultMatchesWorkspace(result, workspace);
            assertExecutionContext(execution);

            const nextRevision = workspace.revision + 1;
            const latestReport = createLatestCombatReport(result, nextRevision);
            const updatedWorkspace = await storage.updateWorkspace(execution.chatScope, {
                ids,
                table,
                expectedRevision: workspace.revision,
                metadataPatch: {
                    round: result.round,
                    revision: nextRevision,
                    rngCursor: result.rngCursor,
                    latestReport,
                    roundReports: [...rowsFor(metadata, narrative(execution)), reportRow(latestReport, result)].slice(-32),
                    reportRevision: nextRevision,
                },
                combatants: result.combatants,
            });
            assertExecutionContext(execution);

            // Best-effort persistent round history log (Amily2 module table or chat_metadata).
            try {
                await storage.appendHistoryEntry(execution.chatScope, {
                    entryId: `${metadata.encounterId}:r${result.round}:rev${nextRevision}`,
                    encounterId: metadata.encounterId,
                    round: result.round,
                    summary: formatLatestCombatReportMemoryBlock(latestReport),
                    timestamp: new Date().toISOString(),
                });
            } catch {
                // History persistence is supplementary.
            }

            return {
                ...result,
                ...createLifecycleDto(updatedWorkspace, storage.getCapabilities()),
            };
        });
    }

    function endEncounter(options = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            const workspace = await readRequiredWorkspace(execution);
            const { metadata, ids } = workspace;
            assertExpectedEncounterRevision(metadata, options, 'Combat end');
            const hadLatestReport = metadata.latestReport !== null;
            const book = narrative(execution);
            const outcome = options.retreat ? 'retreat' : 'settled';
            const message = formatHandoff(metadata.round, outcome, workspace.combatants, metadata.latestReport);
            const reports = selectReports(rowsFor(metadata, book), options.fullReport ? 'full_encounter' : 'unseen');
            const pending = (reports || options.fullReport) ? [reports, message].filter(Boolean).join('\n') : '';
            const previous = book.pendingSettledReport;
            if (pending) {
                book.pendingSettledReport = { encounterId: metadata.encounterId, round: metadata.round, outcome, message, text: pending };
                await saveNarrative();
                assertExecutionContext(execution);
            }
            const dropped = await storage.dropWorkspace(execution.chatScope, {
                groupId: ids.groupId,
                expectedRevision: workspace.revision,
            }).catch(async error => {
                book.pendingSettledReport = previous;
                await saveNarrative();
                throw error;
            });
            assertExecutionContext(execution);
            return {
                schemaVersion: 4,
                encounterId: metadata.encounterId,
                active: false,
                outcome,
                released: dropped?.dropped === true,
                releasedTableCount: Number(dropped?.releasedTableCount) || 0,
                releasedLatestReport: hadLatestReport,
                currentRound: metadata.round,
                nextRound: metadata.round + 1,
                revision: workspace.revision,
                rulesSnapshot: metadata.rulesSnapshot,
                rulesProfile: metadata.rulesProfile,
                rulesHash: metadata.rulesSnapshot.profileHash,
                storageMode: storage.getCapabilities().mode,
            };
        });
    }

    function getCombatReportForPrompt({ scope = 'unseen', receipt } = {}) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            const workspace = await storage.readActiveWorkspace(execution.chatScope);
            const book = narrative(execution);
            const report = workspace?.metadata ?? book.pendingSettledReport;
            if (!report) return '';
            if (receipt) Object.assign(receipt, { chatId: book.chatId, generation: book.generation,
                encounterId: report.encounterId, round: report.round, active: Boolean(workspace),
                outcome: workspace ? 'round' : report.outcome,
                message: workspace ? formatHandoff(report.round, 'round', workspace.combatants, report.latestReport) : report.message });
            return workspace ? selectReports(rowsFor(report, book), scope) : report.text;
        });
    }
    function markReportsNarrated(receipt) {
        const execution = captureExecutionContext();
        return serializeLifecycle(async () => {
            const workspace = await storage.readActiveWorkspace(execution.chatScope);
            const book = narrative(execution);
            const report = workspace?.metadata ?? book.pendingSettledReport;
            if (!report || (receipt && (receipt.chatId !== book.chatId || receipt.generation !== book.generation
                || receipt.encounterId !== report.encounterId || receipt.active !== Boolean(workspace)))) return;
            if (workspace) {
                book.encounterId = report.encounterId;
                book.through = Math.max(book.through ?? 0, Math.min(receipt?.round ?? report.round, report.round));
            } else delete book.pendingSettledReport;
            await saveNarrative();
        });
    }

    function getLatestCombatReportMemoryBlock() {
        let execution;
        try {
            execution = captureExecutionContext();
        } catch (error) {
            if (error?.code === 'COMBAT_NO_ACTIVE_CHAT') return Promise.resolve('');
            throw error;
        }
        return serializeLifecycle(async () => {
            try {
                const workspace = await readRequiredWorkspace(execution);
                return workspace.metadata.latestReport
                    ? formatLatestCombatReportMemoryBlock(workspace.metadata.latestReport)
                    : '';
            } catch (error) {
                if (error?.code === 'COMBAT_NO_ACTIVE_ENCOUNTER') return '';
                throw error;
            }
        });
    }

    function getRoundHistory() {
        const execution = captureExecutionContext();
        return serializeLifecycle(() => storage.listHistoryEntries(execution.chatScope));
    }

    function createConfiguredActionSchedule(input) {
        const rulesProfile = snapshotCombatRuleProfile(
            input?.rulesProfile ?? rulesStore.getActiveProfile(),
        );
        if (rulesProfile.features.speedScheduler.strategy !== 'target-chain-v1') {
            throw new Error('The active combat rule profile disables the target-chain scheduler.');
        }
        return createActionSchedule(input);
    }

    function resolveConfiguredDefenseAction(input) {
        const rulesProfile = snapshotCombatRuleProfile(
            input?.rulesProfile ?? rulesStore.getActiveProfile(),
        );
        if (rulesProfile.features.guard.strategy !== 'shield-v1') {
            throw new Error('The active combat rule profile disables guard settlement.');
        }
        return resolveDefenseAction(input);
    }

    const service = {
        getStorageCapabilities: () => storage.getCapabilities(),
        setStorageMode: mode => storage.setPreferredMode(mode),
        getCombatTableSourceCatalog,
        previewCombatTableSource,
        createEncounterFromSeeds,
        startEncounterFromSeeds,
        startEncounterFromLoadouts,
        startEncounterFromTableSelection,
        restoreEncounter,
        resolveEncounterRound,
        endEncounter,
        getLatestCombatReportMemoryBlock, getCombatReportForPrompt, markReportsNarrated,
        getRoundHistory,
        createRandom: seed => new SeededRandom(seed),
        createReport: round => new CombatReport(round),
        createRuleProfile: createCombatRuleProfile,
        getDefaultRuleProfile: () => snapshotCombatRuleProfile(DEFAULT_COMBAT_RULE_PROFILE),
        getActiveRuleProfile: () => rulesStore.getActiveProfile(),
        setActiveRuleProfile: profile => rulesStore.setActiveProfile(profile),
        createActionSchedule: createConfiguredActionSchedule,
        createActionScheduleState,
        nextScheduledAction,
        applyScheduledActionResult,
        simulateActionSchedule,
        inspectDefenseKind,
        beginRoundShieldLedger,
        clearRoundShieldLedger,
        getRoundShield,
        resolveDefenseAction: resolveConfiguredDefenseAction,
        absorbFinalDamage,
        resolveLoR: resolveLorAction,
        resolveLC: input => resolveLcAction({
            ...input,
            rulesProfile: input?.rulesProfile ?? rulesStore.getActiveProfile(),
        }),
        createCombatTables,
        createCombatStateUpdateOperations,
        createRoundSummaryOperation,
        registerOnAmily2Bus() {
            return storage.exposePublicApi({
                getStorageCapabilities: () => storage.getCapabilities(),
                getLatestCombatReportMemoryBlock: () => getLatestCombatReportMemoryBlock(),
                restoreEncounter: options => restoreEncounter(options),
                startEncounterFromSeeds: (seedText, options) => startEncounterFromSeeds(seedText, options),
                resolveEncounterRound: input => resolveEncounterRound(input),
                endEncounter: options => endEncounter(options),
                resolveLoR: resolveLorAction,
                resolveLC: input => resolveLcAction({
                    ...input,
                    rulesProfile: input?.rulesProfile ?? rulesStore.getActiveProfile(),
                }),
            });
        },
    };

    return service;
}

function createLifecycleDto(workspace, capabilities) {
    const { metadata, combatants } = workspace;
    return {
        schemaVersion: 4,
        encounterId: metadata.encounterId,
        active: true,
        currentRound: metadata.round,
        nextRound: metadata.round + 1,
        revision: workspace.revision,
        sourceKind: metadata.sourceKind,
        rngCursor: metadata.rngCursor,
        rulesSnapshot: metadata.rulesSnapshot,
        rulesProfile: metadata.rulesProfile,
        rulesHash: metadata.rulesSnapshot.profileHash,
        hasRulesSnapshot: true,
        combatants,
        latestReportRevision: metadata.reportRevision,
        hasLatestReport: metadata.latestReport !== null,
        temporary: capabilities?.mode === 'amily2-bus',
        storageMode: capabilities?.mode || 'standalone',
    };
}

function safeGetContext(getContext) {
    try {
        return typeof getContext === 'function' ? getContext() : null;
    } catch {
        return null;
    }
}

function assertLifecycleRoundSlots(slots) {
    if (!Array.isArray(slots)) {
        throw new TypeError('Combat round lifecycle slots must be an array.');
    }
    if (slots.length > MAX_COMBAT_LIFECYCLE_SLOTS) {
        const error = new Error(
            `Combat round lifecycle accepts at most ${MAX_COMBAT_LIFECYCLE_SLOTS} slots.`,
        );
        error.code = 'COMBAT_ROUND_SLOT_LIMIT';
        throw error;
    }
}

function assertExpectedEncounterRevision(metadata, input, label) {
    const encounterId = requiredText(input?.encounterId, `${label} encounterId`, 256);
    if (encounterId !== metadata.encounterId) {
        const error = new Error(`${label} belongs to a different encounter.`);
        error.code = 'COMBAT_ENCOUNTER_MISMATCH';
        throw error;
    }
    const revision = parseStrictInteger(
        input?.revision,
        `${label} revision`,
        { minimum: 0 },
    );
    if (revision !== metadata.revision) {
        const error = new Error(`${label} revision is stale.`);
        error.code = 'COMBAT_REVISION_STALE';
        throw error;
    }
}

function assertExpectedEncounterIdentity(metadata, options) {
    if (options.encounterId !== undefined
        && String(options.encounterId) !== metadata.encounterId) {
        throw new Error('Requested encounterId does not match the active combat encounter.');
    }
    if (options.seed !== undefined && String(options.seed) !== metadata.seed) {
        throw new Error('Requested replay seed does not match the active combat encounter.');
    }
    if (options.rulesHash !== undefined
        && String(options.rulesHash) !== metadata.rulesSnapshot.profileHash) {
        throw new Error('Requested rules hash does not match the active combat encounter.');
    }
    if (options.rulesSnapshot !== undefined) {
        assertMatchingRuleSnapshot(options.rulesSnapshot, metadata, 'Requested rules snapshot');
    }
    if (options.rulesProfile !== undefined) {
        assertMatchingRuleProfile(options.rulesProfile, metadata, 'Requested rules profile');
    }
}

function assertRoundResultMatchesWorkspace(result, workspace) {
    const { metadata } = workspace;
    if (result.encounterId !== metadata.encounterId
        || result.revision !== workspace.revision
        || result.round !== metadata.round + 1
        || result.rulesHash !== metadata.rulesSnapshot.profileHash) {
        throw new Error('Combat round controller returned an inconsistent encounter envelope.');
    }
    if (!cursorSnapshotsMatch(result.rngCursorBefore, metadata.rngCursor)) {
        throw new Error('Combat round controller did not start from the temporary random cursor.');
    }
    const nextCursor = SeededRandom.restore(result.rngCursor).snapshot();
    if (nextCursor.seed !== metadata.seed
        || nextCursor.drawCount < metadata.rngCursor.drawCount) {
        throw new Error('Combat round controller returned an invalid random cursor.');
    }
}

function cursorSnapshotsMatch(left, right) {
    return left?.algorithm === right?.algorithm
        && left?.schemaVersion === right?.schemaVersion
        && left?.seed === right?.seed
        && left?.state === right?.state
        && left?.drawCount === right?.drawCount;
}

function assertMatchingRuleSnapshot(candidate, metadata, label) {
    let parsed = candidate;
    if (typeof candidate === 'string') {
        try {
            parsed = JSON.parse(candidate);
        } catch (error) {
            throw new Error(`${label} contains malformed JSON: ${error.message}`);
        }
    }
    const profile = verifyCombatRuleSnapshot(parsed);
    assertMatchingRuleProfile(profile, metadata, label);
}

function assertMatchingRuleProfile(profile, metadata, label) {
    const profileHash = createCombatRuleSnapshot(profile).profileHash;
    if (profileHash !== metadata.rulesSnapshot.profileHash) {
        throw new Error(`${label} does not match the locked encounter snapshot.`);
    }
}

function requiredText(value, label, maxChars = 4096) {
    const normalized = String(value ?? '').trim();
    if (!normalized || normalized.length > maxChars) {
        throw new Error(`${label} must contain 1-${maxChars} characters.`);
    }
    return normalized;
}

function parseStrictInteger(value, label, { minimum }) {
    const normalized = String(value ?? '').trim();
    if (!/^(0|[1-9]\d*)$/u.test(normalized)) {
        throw new Error(`${label} must be a non-negative integer.`);
    }
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed < minimum) {
        throw new Error(`${label} must be a safe integer greater than or equal to ${minimum}.`);
    }
    return parsed;
}
