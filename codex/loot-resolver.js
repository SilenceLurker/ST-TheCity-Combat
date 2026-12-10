import { validateCodexAsset, validateLootTable } from './block-schema.js';
import { createSeededRandomTransaction } from '../engine/random.js';

/** first_clear means not yet owned; this API does not carry encounter-clear history. */
export function resolveEncounterLoot({
    defeatedEnemies = [], assetCatalog = new Map(), alreadyUnlockedIds = new Set(), rng,
} = {}) {
    if (!Array.isArray(defeatedEnemies) || !(assetCatalog instanceof Map) || !(alreadyUnlockedIds instanceof Set)) {
        throw new TypeError('Loot requires an enemy array, asset Map, and owned-id Set.');
    }
    const enemies = defeatedEnemies.map(enemy => {
        if (!enemy || typeof enemy !== 'object') throw new TypeError('Loot enemy must be an object.');
        return { ...enemy, lootTable: validateLootTable(enemy.lootTable) };
    });
    const catalog = new Map();
    for (const enemy of enemies) for (const entry of enemy.lootTable) {
        if (assetCatalog.has(entry.assetId) && !catalog.has(entry.assetId)) {
            const asset = validateCodexAsset(assetCatalog.get(entry.assetId));
            if (asset.id !== entry.assetId) throw new TypeError('Loot catalog key must match asset.id.');
            catalog.set(entry.assetId, asset);
        }
    }
    if (enemies.some(enemy => enemy.lootTable.some(entry => entry.dropMode === 'chance'))
        && typeof rng?.chance !== 'function') throw new TypeError('Chance loot requires a deterministic rng.');
    const transaction = createSeededRandomTransaction(rng);
    const drops = [];
    const skippedAlreadyOwned = new Set();
    const missingAssetIds = new Set();
    const summaryLines = [];
    const awarded = new Set(alreadyUnlockedIds);
    for (const [enemyIndex, enemy] of enemies.entries()) {
        for (const [entryIndex, entry] of enemy.lootTable.entries()) {
            if (!catalog.has(entry.assetId)) {
                missingAssetIds.add(entry.assetId);
                summaryLines.push(`掉落资产缺失：${entry.assetId}`);
                continue;
            }
            if (awarded.has(entry.assetId)) {
                skippedAlreadyOwned.add(entry.assetId);
                continue;
            }
            const won = entry.dropMode !== 'chance' || transaction.rng.chance(entry.chance,
                `Loot:${enemy.id ?? enemyIndex}:${entryIndex}:${entry.assetId}`);
            if (won) {
                const asset = catalog.get(entry.assetId);
                awarded.add(asset.id);
                drops.push(asset);
                summaryLines.push(`${enemy.name ?? enemy.id ?? '敌人'}：获得「${asset.name}」`);
            }
        }
    }
    transaction.commit();
    return { drops, skippedAlreadyOwned: [...skippedAlreadyOwned], missingAssetIds: [...missingAssetIds], summaryLines };
}
