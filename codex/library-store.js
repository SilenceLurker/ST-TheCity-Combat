import { validateCodexAsset, ASSET_KINDS } from './block-schema.js';
import { evaluateAssetPowerBudget } from './power-budget.js';
import { COLLECTION_UID_RANGE } from './worldinfo-adapter.js';

export const DEFAULT_PLAYER_CODEX_BOOK = 'TheCity-Player-Codex';

export function createPlayerLibraryStore({
    worldInfoAdapter = null,
    bookName = DEFAULT_PLAYER_CODEX_BOOK,
    fallbackStorage = null,
    ensureBookExists = null,
    uidRange = COLLECTION_UID_RANGE,
} = {}) {
    if (typeof bookName !== 'string' || !bookName.trim()) throw new TypeError('bookName is required.');
    const storageKey = `thecity.player-codex:${bookName}`;
    let memory = [];
    let pending = Promise.resolve();
    const clone = value => JSON.parse(JSON.stringify(value));
    async function read() {
        if (worldInfoAdapter) {
            const { assets, errors = [] } = await worldInfoAdapter.readAssetsFromBook(bookName);
            if (errors.length) {
                throw Object.assign(new Error('Player codex contains damaged entries.'), {
                    code: 'CODEX_LIBRARY_ENTRIES_INVALID', errors,
                });
            }
            return assets.map(validateCodexAsset);
        }
        if (!fallbackStorage) return clone(memory);
        const raw = await fallbackStorage.getItem(storageKey);
        if (raw == null) return [];
        const assets = JSON.parse(raw);
        if (!Array.isArray(assets)) throw new TypeError('Stored player codex must be an array.');
        return assets.map(validateCodexAsset);
    }
    async function writeFallback(assets) {
        if (fallbackStorage) await fallbackStorage.setItem(storageKey, JSON.stringify(assets));
        else memory = clone(assets);
    }
    function mutate(operation) {
        const result = pending.then(operation);
        pending = result.catch(() => {});
        return result;
    }
    return {
        async listUnlockedAssets({ kind, system, tier } = {}) {
            await pending;
            return (await read()).map(asset => ({ ...asset, budget: evaluateAssetPowerBudget(asset) }))
                .filter(asset => (!kind || asset.kind === kind)
                    && (!system || asset.system === system)
                    && (!tier || asset.budget.tier.id === tier));
        },
        async hasAsset(assetId) {
            await pending;
            return (await read()).some(asset => asset.id === assetId);
        },
        async unlockAssets(assets = []) {
            if (!Array.isArray(assets)) throw new TypeError('assets must be an array.');
            // Validate the whole request before any writes, including duplicates.
            const validated = assets.map(validateCodexAsset);
            return mutate(async () => {
                const existing = await read();
                const ids = new Set(existing.map(asset => asset.id));
                const added = [];
                const skippedDuplicates = [];
                const rejected = [];
                for (const asset of validated) {
                    const budget = evaluateAssetPowerBudget(asset);
                    if (asset.kind === ASSET_KINDS.ACTOR || budget.exiledToOutskirts === true) {
                        rejected.push({ assetId: asset.id, asset, budget,
                            reason: asset.kind === ASSET_KINDS.ACTOR ? 'unsupported_kind' : 'exiled_to_outskirts' });
                    } else if (ids.has(asset.id)) {
                        skippedDuplicates.push(asset.id);
                    } else {
                        ids.add(asset.id);
                        added.push(asset);
                    }
                }
                if (worldInfoAdapter) {
                    if (added.length && typeof ensureBookExists === 'function') await ensureBookExists(bookName);
                    for (const asset of added) {
                        await worldInfoAdapter.upsertAssetToBook(bookName, asset, { uidRange, reserveSummarySlot: false });
                    }
                } else if (added.length) await writeFallback([...existing, ...added]);
                return { added, skippedDuplicates, rejected };
            });
        },
        async upsertCollectedAsset(asset, { allowExiled = false } = {}) {
            const validated = validateCodexAsset(asset);
            if (validated.kind === ASSET_KINDS.ACTOR) {
                throw Object.assign(new TypeError('Actor templates cannot be saved into player collection.'), {
                    code: 'CODEX_UNSUPPORTED_COLLECTION_KIND',
                });
            }
            const budget = evaluateAssetPowerBudget(validated);
            if (budget.exiledToOutskirts === true && allowExiled !== true) {
                throw Object.assign(new Error(budget.exileMessage), { code: 'CODEX_OUTSKIRTS_EXILED' });
            }
            return mutate(async () => {
                if (worldInfoAdapter) {
                    if (typeof ensureBookExists === 'function') await ensureBookExists(bookName);
                    const { uid } = await worldInfoAdapter.upsertAssetToBook(bookName, validated, {
                        uidRange,
                        reserveSummarySlot: false,
                    });
                    return { bookName, uid, asset: validated, budget };
                }
                const existing = await read();
                const next = [...existing.filter(item => item.id !== validated.id), validated];
                await writeFallback(next);
                return { bookName, uid: null, asset: validated, budget };
            });
        },
        async removeAsset(assetId) {
            return mutate(async () => {
                if (worldInfoAdapter) return worldInfoAdapter.removeAssetFromBook(bookName, assetId);
                const existing = await read();
                const remaining = existing.filter(asset => asset.id !== assetId);
                if (remaining.length === existing.length) return { removed: false };
                await writeFallback(remaining);
                return { removed: true };
            });
        },
    };
}
