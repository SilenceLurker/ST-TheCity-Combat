import { evaluateSafeExpression } from '../codex/safe-expression.js';
import { SeededRandom, createSeededRandomTransaction } from './random.js';
import { assertUniqueLorPassives } from './lor-passives.js';

export const LOR_DECK_LIMITS = Object.freeze({
    deckSize: 9, copies: 3, openingHand: 4, drawPerScene: 1, handLimit: 8, insertLimit: 10,
});

export function validateDeckBonuses(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid deckBonuses.');
    const result = {};
    for (const [key, bonus] of Object.entries(value)) {
        if (!Object.hasOwn(LOR_DECK_LIMITS, key) || !Number.isSafeInteger(bonus) || bonus < 0 || bonus > 64) {
            throw new RangeError(`Invalid deck bonus: ${key}`);
        }
        result[key] = bonus;
    }
    return result;
}

export function lorDeckLimits(passives = []) {
    assertUniqueLorPassives(passives);
    const limits = { ...LOR_DECK_LIMITS };
    for (const passive of passives) {
        if (passive?.deckBonuses === undefined) continue;
        for (const [key, bonus] of Object.entries(validateDeckBonuses(passive.deckBonuses))) {
            limits[key] += bonus;
            if (limits[key] > 64) throw new RangeError(`LoR deck limit exceeds 64: ${key}`);
        }
    }
    limits.insertLimit = Math.max(limits.insertLimit, limits.handLimit);
    return limits;
}

// IDs are available on a key page. Resolve names as well before starting combat.
export function validateLorDeck(pages, limits = LOR_DECK_LIMITS) {
    if (!Array.isArray(pages) || pages.length > limits.deckSize) {
        throw new RangeError(`LoR deck cannot exceed ${limits.deckSize} pages.`);
    }
    const ids = new Map();
    const names = new Map();
    for (const page of pages) {
        const id = typeof page === 'string' ? page.trim() : page?.id?.trim();
        if (!id) throw new TypeError('LoR deck requires page IDs.');
        const name = page?.name?.trim() || id;
        for (const [counts, key] of [[ids, id], [names, name]]) {
            const count = (counts.get(key) ?? 0) + 1;
            if (count > limits.copies) throw new RangeError(`LoR deck exceeds ${limits.copies} copies of ${key}.`);
            counts.set(key, count);
        }
    }
    return pages;
}

function shuffle(pages, rng) {
    if (pages.length > 1 && !(rng instanceof SeededRandom)) throw new TypeError('LoR shuffle requires SeededRandom.');
    for (let i = pages.length - 1; i > 0; i--) {
        const j = rng.int(0, i, 'LoR:shuffle');
        [pages[i], pages[j]] = [pages[j], pages[i]];
    }
    return pages;
}

export function syncLorPiles(actor) {
    const hand = actor.handPages ?? actor.hand;
    if (Array.isArray(hand)) actor.handCount = hand.length;
    if (Array.isArray(actor.deck)) actor.deckCount = actor.deck.length;
    if (Array.isArray(actor.discardPile)) actor.discardCount = actor.discardPile.length;
    if (actor.lorDeckRules) {
        const names = [...hand, ...actor.deck, ...actor.discardPile].map(page => page.name || page.id);
        names.push(...(actor.lorReservedNames ?? []));
        actor.isSingleton = new Set(names).size === names.length;
    }
}

function remainingSlots(actor, key) {
    const limit = (actor.lorDeckRules ?? LOR_DECK_LIMITS)[key];
    const held = (actor.handPages ?? actor.hand)?.length ?? actor.handCount ?? 0;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 64 || !Number.isSafeInteger(held) || held < 0) {
        throw new RangeError('Invalid LoR hand size or limit.');
    }
    return Math.max(0, limit - held);
}

// Pile operations work on the caller's isolated combat/executor snapshot.
export function drawLorPages(actor, requested, rng, { unknownDeck = false } = {}) {
    const hand = actor.handPages ?? actor.hand;
    const available = remainingSlots(actor, 'handLimit');
    const count = Math.min(available, Math.max(0, Math.trunc(requested)));
    let drawn = 0;
    if (Array.isArray(actor.deck) || Array.isArray(actor.discardPile) || Array.isArray(hand)) {
        // Never replace a partially described hand with only the newly drawn cards.
        const dest = hand ?? (actor.handCount ? null : (actor.handPages = []));
        actor.deck ??= [];
        while (drawn < count) {
            if (!actor.deck.length && actor.discardPile?.length) {
                actor.deck = shuffle(actor.discardPile, rng);
                actor.discardPile = [];
            }
            if (!actor.deck.length) break;
            const page = actor.deck.shift();
            if (dest) dest.push(page);
            else actor.handCount++;
            drawn++;
        }
        syncLorPiles(actor);
    } else {
        // Older sandboxes sometimes supply counts only, or no deck information at all.
        const deck = Math.max(0, actor.deckCount ?? 0);
        const discard = Math.max(0, actor.discardCount ?? 0);
        const refill = count > deck && discard > 0;
        const supply = deck + (refill ? discard : 0);
        drawn = unknownDeck && !supply ? count : Math.min(count, supply);
        if (refill) actor.discardCount = 0;
        actor.deckCount = Math.max(0, supply - drawn);
        actor.handCount = (actor.handCount ?? 0) + drawn;
    }
    actor.cardsDrawn = (actor.cardsDrawn ?? 0) + drawn;
    return drawn;
}

export function insertLorPages(actor, page, requested) {
    const hand = actor.handPages ?? actor.hand;
    const held = hand?.length ?? actor.handCount ?? 0;
    const amount = Math.min(remainingSlots(actor, 'insertLimit'), Math.max(0, Math.trunc(requested)));
    if (!amount) return 0;
    if (page && (isEgoPage(page) || actor.egoPool?.some(e => e.pageId === page.id))) throw new Error('Cannot insert an E.G.O. page.');
    if (!page?.id) throw new TypeError('A known LoR page is required for insertion.');
    if (hand || held === 0) {
        const dest = hand ?? (actor.handPages = []);
        for (let i = 0; i < amount; i++) dest.push(structuredClone(page));
        syncLorPiles(actor);
    } else actor.handCount = held + amount;
    return amount;
}

export function lorPageIds(key = {}) {
    return [...(key?.deckPageIds ?? []), ...(key?.exclusivePageIds ?? []), ...(key?.startingHandPageIds ?? []),
        ...(key?.stanceDecks ?? []).flatMap(s => s.deckPageIds), ...(key?.egoPageIds ?? []), ...(key?.floorEgoPageIds ?? [])];
}

export const isEgoPage = page => Boolean(page.egoConfig || page.keywords?.includes('ego'));

export function buildEgoPool(key, catalog) {
    return [...(key?.egoPageIds ?? []), ...(key?.floorEgoPageIds ?? [])].map(pageId => {
        const page = catalog.get(pageId);
        if (!page) throw new Error('Unknown E.G.O. page: ' + pageId);
        const floor = key.floorEgoPageIds?.includes(pageId);
        if (floor && page.egoConfig?.scope !== 'floor') throw new TypeError('Expected a floor E.G.O. page.');
        return { pageId, page, scope: 'personal', unlockEmotionLevel: 1, cooldownEmotionCoins: 6,
            oncePerEncounter: false, ...page.egoConfig, cooldownRemaining: 0, usedCount: 0 };
    });
}

function expressionActor(actor) {
    return { ...actor, resource: lorLight(actor), emotionLevel: actor.emotionState?.level ?? actor.emotionLevel ?? 0,
        isPhilosophyFloor: ['philosophy', '哲学层'].includes(actor.floorId),
        statuses: actor.statusEffects ?? actor.statuses };
}

// Keep shared entries synchronized for the team even when their owner cannot cast them.
export function canUseEgoScope(entry, actor) {
    return entry.scope !== 'floor' || !actor.passives?.some(p => p.personalEgoOnly);
}

export function isEgoPageAvailable(entry, emotionLevel, actor = {}) {
    return canUseEgoScope(entry, actor) && emotionLevel >= entry.unlockEmotionLevel && entry.cooldownRemaining === 0
        && !(entry.oncePerEncounter && entry.usedCount > 0)
        && (!entry.conditionExpr || Boolean(evaluateSafeExpression(entry.conditionExpr, { self: expressionActor(actor) })));
}

export function tickEgoCooldowns(egoPool, coinsGained = 1) {
    if (!Number.isSafeInteger(coinsGained) || coinsGained < 0) throw new RangeError('Invalid emotion coin count.');
    return egoPool.map(entry => entry.cooldownRemaining > 0
        ? { ...entry, cooldownRemaining: Math.max(0, entry.cooldownRemaining - coinsGained) } : entry);
}

export function markEgoPageUsed(egoPool, pageId) {
    return egoPool.map(entry => entry.pageId === pageId ? { ...entry, usedCount: entry.usedCount + 1,
        cooldownRemaining: entry.cooldownEmotionCoins } : entry);
}

// Floor pages are projected onto each ally's selectable catalog. Synchronize by faction and page ID.
export function syncFloorEgo(actors) {
    const teams = new Map();
    for (const actor of actors) {
        if (!actor.lorDeckRules) continue;
        if (!teams.has(actor.faction)) teams.set(actor.faction, []);
        teams.get(actor.faction).push(actor);
    }
    for (const team of teams.values()) {
        const living = team.filter(a => a.hp > 0);
        const level = Math.floor(living.reduce((n, a) => n + (a.emotionState?.level ?? 0), 0) / (living.length || 1));
        const shared = new Map();
        for (const actor of team) for (const entry of actor.egoPool ?? []) {
            if (entry.scope === 'floor') shared.set(entry.pageId, entry);
        }
        for (const actor of team) {
            if (!shared.size) continue;
            actor.floorEmotionLevel = level;
            actor.egoPool = (actor.egoPool ?? []).filter(e => e.scope !== 'floor');
            for (const entry of shared.values()) {
                if (actor.egoPool.some(e => e.pageId === entry.pageId)) throw new Error('Conflicting E.G.O. scopes.');
                actor.egoPool.push(structuredClone(entry));
                if (!actor.skills.some(p => p.id === entry.pageId)) actor.skills.push(structuredClone(entry.page));
            }
        }
    }
}

export const lorLight = actor => Number(actor.resource?.value ?? actor.resource ?? 0);
export function setLorLight(actor, light) {
    if (!Number.isSafeInteger(light) || light < 0) throw new RangeError('Insufficient Light.');
    actor.resource = typeof actor.resource === 'object' && actor.resource
        ? { ...actor.resource, value: light, raw: actor.resource.type + ':' + light } : light;
}

export function getEffectivePageCost(page, actor = {}, state = {}) {
    const adjustment = page.costModifierExpr
        ? Math.trunc(evaluateSafeExpression(page.costModifierExpr, { ...state, self: expressionActor(actor) })) : 0;
    const cost = Math.max(0, page.minCost ?? 0, page.sceneMinCost ?? 0,
        (page.cost ?? 0) + (page.costDelta ?? 0) + (page.sceneCostDelta ?? 0) + adjustment);
    if (!Number.isSafeInteger(cost)) throw new RangeError('Invalid LoR page cost.');
    return cost;
}

const piles = ['handPages', 'deck', 'discardPile'];
const snapshot = actor => Object.fromEntries(piles.map(key => [key, actor[key]]));

export function applyPageCostDelta(actor, { scope = 'same_name_in_hand', pageName, pageId, delta,
    minCost = 0, duration = 'encounter' }) {
    const scene = duration === 'this_scene';
    const key = scene ? 'sceneCostDelta' : 'costDelta';
    const floor = scene ? 'sceneMinCost' : 'minCost';
    const result = { ...actor };
    let found = false;
    for (const pile of ['lorReservedPages', ...piles]) {
        if (!actor[pile] || (pile !== 'handPages' && !['same_name_all', 'this_page'].includes(scope))) continue;
        result[pile] = actor[pile].map((page, i) => {
            // Discount other copies, leaving the source instance at its prior price.
            if (scope === 'same_name_all' && pile === 'lorReservedPages' && i === actor.currentPageIndex) return page;
            if (scope === 'this_page') {
                if (found || (actor.currentPageIndex !== undefined
                    ? pile !== 'lorReservedPages' || i !== actor.currentPageIndex : page.id !== pageId)) return page;
                found = true;
            } else if (scope !== 'all_in_hand' && !(pageName ? page.name === pageName : page.id === pageId)) return page;
            return { ...page, [key]: (page[key] ?? 0) + delta, [floor]: Math.max(0, minCost) };
        });
    }
    return result;
}

export function finishLorPiles(actor) {
    if (actor.activeStanceId) actor.deckStates[actor.activeStanceId] = snapshot(actor);
    for (const state of actor.deckStates ? Object.values(actor.deckStates) : [actor]) {
        for (const key of piles) for (const page of state[key]) {
            delete page.sceneCostDelta;
            delete page.sceneMinCost;
        }
    }
    syncLorPiles(actor);
}

export function switchLorStance(actor, targetStanceId, rng) {
    const stance = actor.stanceDecks?.find(s => s.id === targetStanceId);
    if (actor.roundLocked || actor.sceneLocked || actor.lorReservedPages || !stance || targetStanceId === actor.activeStanceId
        || !actor.deckStates?.[targetStanceId]) throw new Error('Cannot switch LoR stance.');
    const next = structuredClone(actor);
    setLorLight(next, lorLight(actor) - (stance.switchCost ?? 0));
    next.deckStates[next.activeStanceId] = snapshot(next);
    next.activeStanceId = targetStanceId;
    Object.assign(next, next.deckStates[targetStanceId]);
    syncLorPiles(next);
    return next;
}

export function startLorDeck(actor, config, rng) {
    const { stanceDecks = [], startingHandPageIds = [], passives = actor.passives ?? [] } = config;
    const limits = lorDeckLimits(passives);
    const catalog = new Map(actor.skills.map(page => [page.id, page]));
    if (catalog.size !== actor.skills.length) throw new Error('Duplicate LoR catalog ID.');
    const egoPool = config.egoPageIds || config.floorEgoPageIds ? buildEgoPool(config, catalog) : actor.egoPool ?? [];
    const copy = id => {
        const page = catalog.get(id.trim());
        if (!page) throw new Error('Unknown LoR deck page: ' + id);
        if (isEgoPage(page) || egoPool.some(e => e.pageId === page.id)) throw new Error('Cannot draw E.G.O. pages.');
        return structuredClone(page);
    };
    const tx = createSeededRandomTransaction(rng);
    const open = (ids, initial) => {
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new TypeError('deckPageIds must be an array of page IDs.');
        if (!ids.length) throw new RangeError('A combat deck cannot be empty.');
        const pages = validateLorDeck(ids.map(copy), limits);
        const state = { lorDeckRules: limits, deck: shuffle(pages, tx.rng), discardPile: [],
            handPages: initial ? startingHandPageIds.slice(0, limits.handLimit).map(copy) : [] };
        drawLorPages(state, limits.openingHand, tx.rng);
        return state;
    };
    const result = { ...actor, passives, egoPool, cardsDiscarded: 0 };
    if (actor.resource && typeof actor.resource === 'object' && actor.resource.value == null && /^\d+$/.test(actor.resource.raw)) {
        result.resource = { type: '光芒', value: Number(actor.resource.raw), raw: '光芒:' + actor.resource.raw };
    }
    if (stanceDecks.length) {
        const states = stanceDecks.map((s, i) => open(s.deckPageIds, i === 0));
        result.stanceDecks = stanceDecks;
        result.activeStanceId = stanceDecks[0].id;
        result.deckStates = Object.fromEntries(stanceDecks.map((s, i) => [s.id, snapshot(states[i])]));
        Object.assign(result, states[0]);
    } else Object.assign(result, open(config.deckPageIds, true));
    tx.commit();
    return result;
}
