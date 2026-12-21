import { SeededRandom, createSeededRandomTransaction } from './random.js';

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
    if (!page?.id) throw new TypeError('A known LoR page is required for insertion.');
    if (hand || held === 0) {
        const dest = hand ?? (actor.handPages = []);
        for (let i = 0; i < amount; i++) dest.push(structuredClone(page));
        syncLorPiles(actor);
    } else actor.handCount = held + amount;
    return amount;
}

export function startLorDeck(actor, { deckPageIds, passives = [] }, rng) {
    if (!Array.isArray(deckPageIds) || deckPageIds.some(id => typeof id !== 'string')) {
        throw new TypeError('deckPageIds must be an array of page IDs.');
    }
    deckPageIds = deckPageIds.map(id => id.trim());
    const limits = lorDeckLimits(passives);
    validateLorDeck(deckPageIds, limits);
    if (!deckPageIds.length) throw new RangeError('A combat deck cannot be empty.');
    const catalog = new Map(actor.skills.map(page => [page.id, page]));
    if (catalog.size !== actor.skills.length) throw new Error('Duplicate LoR catalog ID.');
    const pages = deckPageIds.map(id => {
        const page = catalog.get(id);
        if (!page) throw new Error(`Unknown LoR deck page: ${id}`);
        return structuredClone(page);
    });
    validateLorDeck(pages, limits);
    const tx = createSeededRandomTransaction(rng);
    const result = { ...actor, lorDeckRules: limits, handPages: [], deck: shuffle(pages, tx.rng),
        discardPile: [], cardsDrawn: 0, cardsDiscarded: 0 };
    drawLorPages(result, limits.openingHand, tx.rng);
    tx.commit();
    return result;
}
