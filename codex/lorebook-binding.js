import { validateCodexAsset } from './block-schema.js';
import { evaluateAssetPowerBudget } from './power-budget.js';
import { COLLECTION_UID_RANGE, THECITY_UID_RANGE } from './worldinfo-adapter.js';
import { DEFAULT_PLAYER_CODEX_BOOK, createPlayerLibraryStore } from './library-store.js';
import { assertCombatNumericTree } from '../engine/numeric-safety.js';
import { lorPageIds, buildEgoPool, isEgoPage, lorDeckLimits, syncLorPiles } from '../engine/lor-deck.js';

export const TC_COMBAT_BOOK_SUFFIX = '-TC-Combat';
const text = value => typeof value === 'string' ? value.trim() : '';
const uniqueNames = names => [...new Set(names.map(text).filter(Boolean))];

export function buildDedicatedCombatBookName(ownerName, fallback = 'Player') {
    const clean = value => text(value).replace(/\s+/g, ' ').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
    const name = clean(ownerName) || clean(fallback) || 'Player';
    const prefix = name.slice(0, 64 - TC_COMBAT_BOOK_SUFFIX.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    return prefix + TC_COMBAT_BOOK_SUFFIX;
}

function selectedSkills(system, keyPage, identity, lorSkills, lcSkills) {
    function resolve(skills, ids) {
        const byId = new Map(skills.map(skill => [skill.id, skill]));
        const matched = uniqueNames(ids).map(id => byId.get(id)).filter(Boolean);
        return matched.length ? matched : skills;
    }
    const slots = identity?.skillSlots ?? identity;
    return [
        ...(system === 'lc' ? [] : resolve(lorSkills, lorPageIds(keyPage))),
        ...(system === 'lor' ? [] : resolve(lcSkills, [slots?.skill1Id, slots?.skill2Id, slots?.skill3Id, slots?.defenseSkillId])),
    ];
}

function checkSystem(system) {
    if (system !== 'lor' && system !== 'lc') throw new TypeError('Expected lor or lc.');
}

export function createLorebookBindingCoordinator({
    worldInfoAdapter: adapter, createWorldBook, listWorldNames,
    getPersonaContext, bindPersonaBook, getCharacterContext, bindCharacterBook, getAmily2LorebookHost,
    collectionBookName = DEFAULT_PLAYER_CODEX_BOOK, fallbackStorage = null,
} = {}) {
    if (typeof adapter?.readAssetsFromBook !== 'function') throw new TypeError('worldInfoAdapter is required.');

    // Keep create/bind, asset mutation and optional summary refresh in the same write order.
    let pending = Promise.resolve();
    function enqueue(operation) {
        const next = pending.then(operation);
        pending = next.catch(() => {});
        return next;
    }

    async function exists(name) {
        if (listWorldNames) return (await listWorldNames()).includes(name);
        return adapter.hasBook?.(name);
    }

    async function resolve({ scope = 'persona', characterRef = null, createIfMissing = true } = {}) {
        if (!['persona', 'character'].includes(scope)) throw new TypeError('Expected persona or character scope.');
        const persona = scope === 'persona';
        const host = persona ? await getAmily2LorebookHost?.() : null;
        const context = (persona ? await getPersonaContext?.() : await getCharacterContext?.(characterRef)) ?? {};
        const ownerName = text(context.name);
        const bound = text(persona ? context.lorebook : context.primaryBook);
        const additionalBooks = !persona && Array.isArray(context.additionalBooks)
            ? uniqueNames(context.additionalBooks).filter(name => name !== bound) : [];
        let managed = false;
        if (typeof host?.isPersonaManaged === 'function') {
            managed = Boolean(await host.isPersonaManaged());
        } else if (typeof host?.registerPointer === 'function' && typeof host.getManagedBookName === 'function') {
            managed = Boolean(bound && text(await host.getManagedBookName()) === bound);
        }
        const tail = !managed && bound && !bound.endsWith(TC_COMBAT_BOOK_SUFFIX);
        const strategy = managed ? 'amily2_managed' : tail ? 'tail_merged' : 'dedicated_bound';
        const name = (!managed && bound) || buildDedicatedCombatBookName(ownerName, persona ? 'User' : 'Character');
        const target = { scope, ownerName, bookName: name, strategy, additionalBooks, pointerRegistered: false, created: false };
        if (tail) return target;
        if (createIfMissing !== true) {
            // A read/removal must never bind an orphaned book or register a pointer.
            if (!managed && !bound) target.bookName = '';
            return target;
        }
        if (createWorldBook && !(await exists(name))) {
            const created = await createWorldBook(name);
            if (created === false && !(await exists(name))) throw new Error('Could not create combat lorebook: ' + name);
            target.created = created !== false;
        }
        if (managed) {
            if (typeof host.registerPointer === 'function') {
                await host.registerPointer({ scope, sourceBook: name, uidRange: adapter.uidRange ?? THECITY_UID_RANGE, ownerName });
                target.pointerRegistered = true;
            }
        } else if (!bound) {
            if (persona) await bindPersonaBook?.(name);
            else await bindCharacterBook?.(characterRef, name);
        }
        return target;
    }

    async function collect(target, { system = null, keyPageId = null, identityId = null } = {}) {
        if (system !== null) checkSystem(system);
        const bookNames = uniqueNames([target.bookName, ...target.additionalBooks]);
        const byId = new Map();
        const errors = [];
        for (const bookName of bookNames) {
            const result = await adapter.readAssetsFromBook(bookName);
            for (const asset of result.assets) if (!byId.has(asset.id)) byId.set(asset.id, asset);
            for (const error of result.errors ?? []) errors.push({ ...error, bookName });
        }
        const assets = [...byId.values()];
        const ofKind = kind => assets.filter(asset => asset.kind === kind);
        const keyPages = ofKind('key_page_lor');
        const identities = ofKind('identity_lc');
        const lorSkills = ofKind('skill_lor');
        const lcSkills = ofKind('skill_lc');
        const activeKeyPage = keyPages.find(page => page.id === keyPageId) ?? keyPages[0] ?? null;
        const activeIdentity = identities.find(item => item.id === identityId) ?? identities[0] ?? null;
        const skills = selectedSkills(system, activeKeyPage, activeIdentity, lorSkills, lcSkills);
        return { ...target, bookNames, assets, errors, keyPages, identities, lorSkills, lcSkills,
            effects: ofKind('effect'), actors: ofKind('actor'), activeKeyPage, activeIdentity,
            skills, availableSkills: skills };
    }

    async function refresh(target) {
        const { activeKeyPage, activeIdentity, skills } = await collect(target);
        await adapter.syncRpSummaryEntry(target.bookName, {
            ownerName: target.ownerName, keyPage: activeKeyPage, identity: activeIdentity, skills,
            enabled: Boolean(activeKeyPage || activeIdentity || skills.length),
        });
    }

    const libraryStore = createPlayerLibraryStore({
        worldInfoAdapter: adapter,
        bookName: collectionBookName,
        fallbackStorage,
        uidRange: COLLECTION_UID_RANGE,
        ensureBookExists: async name => {
            if (createWorldBook && !(await exists(name))) {
                const created = await createWorldBook(name);
                if (created === false && !(await exists(name))) {
                    throw new Error('Could not create collection lorebook: ' + name);
                }
            }
        },
    });

    function removeAssetFromScope({ scope, characterRef, assetId, syncRpSummary = false } = {}) {
        return enqueue(async () => {
            const target = await resolve({ scope, characterRef, createIfMissing: false });
            if (!target.bookName) return { removed: false, bookName: '' };
            const { removed } = await adapter.removeAssetFromBook(target.bookName, assetId);
            if (removed && syncRpSummary === true) await refresh(target);
            return { ...target, removed };
        });
    }

    return {
        collectionBookName,
        resolveTargetBook: options => enqueue(() => resolve(options)),
        listCollection: (filters = {}) => enqueue(() => libraryStore.listUnlockedAssets(filters)),
        saveToCollection: (asset, options = {}) => enqueue(() => libraryStore.upsertCollectedAsset(asset, options)),
        removeFromCollection: assetId => enqueue(() => libraryStore.removeAsset(assetId)),
        async equipAssetsFromCollection({ assetIds = [], scope = 'persona', characterRef = null, syncRpSummary = false } = {}) {
            if (!Array.isArray(assetIds)) throw new TypeError('assetIds must be an array.');
            const ids = uniqueNames(assetIds);
            return enqueue(async () => {
                const collected = await libraryStore.listUnlockedAssets();
                const byId = new Map(collected.map(item => [item.id, item]));
                const missing = ids.filter(id => !byId.has(id));
                if (missing.length) {
                    throw Object.assign(new Error(`Collection missing asset: ${missing[0]}`), {
                        code: 'CODEX_COLLECTION_ASSET_MISSING',
                        missingIds: missing,
                    });
                }
                const target = await resolve({ scope, characterRef });
                const equipped = [];
                for (const id of ids) {
                    const cleanAsset = validateCodexAsset(byId.get(id));
                    await adapter.upsertAssetToBook(target.bookName, cleanAsset);
                    equipped.push(cleanAsset);
                }
                if (syncRpSummary === true) await refresh(target);
                return { ...target, equipped };
            });
        },
        async saveAssetToScope({ scope, characterRef, asset, allowExiled = false, syncRpSummary = false, alsoCollect = false } = {}) {
            const validated = validateCodexAsset(asset);
            const budget = evaluateAssetPowerBudget(validated);
            if (budget.exiledToOutskirts && allowExiled !== true) {
                throw Object.assign(new Error(budget.exileMessage), { code: 'CODEX_OUTSKIRTS_EXILED' });
            }
            return enqueue(async () => {
                if (alsoCollect === true && validated.kind !== 'actor') {
                    await libraryStore.upsertCollectedAsset(validated, { allowExiled });
                }
                const target = await resolve({ scope, characterRef });
                const { uid } = await adapter.upsertAssetToBook(target.bookName, validated);
                if (syncRpSummary === true) await refresh(target);
                return { ...target, uid, asset: validated, budget, collected: Boolean(alsoCollect && validated.kind !== 'actor') };
            });
        },
        removeAssetFromScope,
        unequipAssetFromScope: removeAssetFromScope,
        async readCombatLoadout({ scope, characterRef, ...selection } = {}) {
            await pending;
            return collect(await resolve({ scope, characterRef, createIfMissing: false }), selection);
        },
    };
}

export function buildCombatantFromLoadout({ id, name, faction = 'ally', system = 'lor', loadout = {} } = {}) {
    checkSystem(system);
    const lor = system === 'lor';
    const equipment = lor ? loadout.activeKeyPage : loadout.activeIdentity;
    const selected = selectedSkills(system, loadout.activeKeyPage, loadout.activeIdentity,
        loadout.lorSkills ?? [], loadout.lcSkills ?? []);
    const skills = selected.length ? selected : (loadout.skills ?? loadout.availableSkills ?? [])
        .filter(skill => skill.kind === 'skill_' + system);
    const label = text(name) || text(loadout.ownerName) || text(equipment?.name) || '角色';
    const maxHp = equipment?.maxHp ?? (lor ? 60 : 150);
    const level = equipment?.level ?? 1;
    const offset = lor ? 0 : equipment?.defenseLevelOffset ?? 0;
    const actor = {
        id: text(id) || label, name: label, faction, mode: lor ? 'LoR' : 'LC', system,
        hp: maxHp, maxHp, level, attackLevel: lor ? 1 : equipment?.attackLevel ?? level,
        defenseLevel: lor ? 1 : equipment?.defenseLevel ?? Math.max(1, level + offset),
        attackPower: 0, defensePower: 0, statuses: [], sanity: 0, skills,
        hpResistances: equipment?.hpResistances ?? { slash: 1, pierce: 1, blunt: 1 },
    };
    if (lor) {
        const maxStagger = equipment?.maxStagger ?? 35;
        const speedDice = equipment?.speedDice ?? [{ min: 2, max: 6 }];
        const passives = equipment?.passives ?? [];
        const byId = new Map(skills.map(skill => [skill.id, skill]));
        const { stanceDecks = [], startingHandPageIds = [], egoPageIds = [], floorEgoPageIds = [] } = equipment ?? {};
        const deckPageIds = stanceDecks[0]?.deckPageIds ?? equipment?.deckPageIds ?? [];
        const egoPool = buildEgoPool(equipment, byId);
        const deck = deckPageIds.map(pageId => byId.get(pageId)).filter(Boolean);
        const limits = lorDeckLimits(passives);
        // A single-action preview has no RNG. Keep configured order and duplicate copies.
        // Encounter startup separately shuffles the original deck with the battle seed.
        const pool = deck.length ? deck : skills.filter(p => !isEgoPage(p) && !egoPool.some(e => e.pageId === p.id) && !startingHandPageIds.includes(p.id)).slice(0, limits.deckSize);
        const fixed = startingHandPageIds.map(id => byId.get(id)).filter(Boolean);
        const drawn = pool.slice(0, Math.min(limits.openingHand, limits.handLimit - fixed.length));
        const handPages = [...fixed, ...drawn];
        actor.egoPool = egoPool;
        actor.lorDeckConfig = { deckPageIds, stanceDecks, startingHandPageIds, egoPageIds, floorEgoPageIds };
        Object.assign(actor, {
            stagger: maxStagger, maxStagger, resource: equipment?.maxLight ?? 3, maxResource: equipment?.maxLight ?? 4,
            speedDice, speed: speedDice[0].min, passives, handPages, deck: pool.slice(drawn.length),
            discardPile: [], lorDeckRules: limits, cardsDrawn: drawn.length, cardsDiscarded: 0,
            staggerResistances: equipment?.staggerResistances ?? { slash: 1, pierce: 1, blunt: 1 },
        });
        syncLorPiles(actor);
    } else {
        const speedMin = equipment?.speedMin ?? 3;
        Object.assign(actor, {
            speed: speedMin, speedMin, speedMax: equipment?.speedMax ?? 6, defenseLevelOffset: offset,
            staggerThresholds: equipment?.staggerThresholds ?? [0.7, 0.4],
            combatPassives: equipment?.combatPassives ?? [], supportPassives: equipment?.supportPassives ?? [],
            resource: { type: 'SP', value: 0, raw: 'SP:0' }, sp: 0,
        });
    }
    assertCombatNumericTree(actor, 'Loaded combatant');
    return JSON.parse(JSON.stringify(actor));
}
