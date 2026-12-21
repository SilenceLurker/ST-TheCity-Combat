import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCodexAsset } from '../codex/block-schema.js';
import { executeBlockList } from '../codex/block-executor.js';
import { startLorDeck } from '../engine/lor-deck.js';
import { SeededRandom } from '../engine/random.js';
import { resolveLorAction } from '../engine/modes/lor.js';

const page = n => ({ kind: 'skill_lor', id: 'p' + n, name: 'Page ' + n, cost: 1,
    dice: [{ category: 'offense', dieType: 'slash', min: 1, max: 1 }] });
const pages = Array.from({ length: 12 }, (_, i) => page(i));
const ids = pages.slice(0, 9).map(p => p.id);
const key = (deckPageIds, passives = []) => validateCodexAsset({
    kind: 'key_page_lor', id: 'key', name: 'Key', deckPageIds, passives,
});
const actor = { id: 'a', name: 'A', hp: 100, maxHp: 100, attackLevel: 1, defenseLevel: 1, skills: pages };
const start = (config = key(ids), rng = new SeededRandom('deck')) => startLorDeck(actor, config, rng);
const draw = amount => ({ op: 'drawCards', who: 'self', amount: String(amount) });
const add = amount => ({ op: 'addPageToHand', who: 'self', pageId: 'p11', amount: String(amount) });
const run = (self, blocks, rng = new SeededRandom('test')) => executeBlockList(blocks, { mode: 'skill', self, rng });

test('LoR deck validates capacity and copies by ID and resolved name before consuming RNG', () => {
    assert.throws(() => key([...ids, 'other']), /9 pages/);
    assert.throws(() => key(Array(4).fill('same')), /3 copies/);
    assert.equal(start(key(Array(3).fill('p1'))).handCount, 3);
    const rng = new SeededRandom('deck');
    assert.throws(() => start(key(['missing']), rng), /Unknown/);
    assert.throws(() => startLorDeck({ skills: pages.map(p => ({ ...p, name: 'same' })) }, key(ids), rng), /copies/);
    assert.equal(rng.drawCount, 0);
});

test('opening shuffle is replayable and passive bonuses can extend deck, draws and hand limits', () => {
    const first = start();
    assert.deepEqual(first, start());
    assert.equal(first.handCount, 4);
    assert.equal(first.deckCount, 5);
    assert.equal(first.isSingleton, true);
    const passive = { id: 'bonus', name: 'Bonus', deckBonuses: {
        deckSize: 1, copies: 1, openingHand: 1, drawPerScene: 1, handLimit: 1, insertLimit: 1,
    } };
    const boosted = start(key([...ids.slice(0, 7), 'p0', 'p0', 'p0'], [passive]));
    assert.equal(boosted.handCount, 5);
    assert.equal(boosted.lorDeckRules.drawPerScene, 2);
    assert.equal(boosted.isSingleton, false);
    const result = run(boosted, [draw(20), add(20)]);
    assert.deepEqual(result.trace.map(t => t.amount), [4, 2]);
    assert.equal(result.state.self.handCount, 11);
    assert.throws(() => key(ids, [{ ...passive, deckBonuses: { handLimit: -1 } }]));
});

test('normal draw stops at eight, generated pages at ten and both occupy hand slots', () => {
    const initial = start();
    const result = run(initial, [draw(9), add(3), draw(1), add(1)]);
    const self = result.state.self;
    assert.deepEqual(result.trace.map(t => t.amount), [4, 2, 0, 0]);
    assert.equal(self.handCount, 10);
    assert.equal(self.deckCount, 1);
    assert.equal(self.cardsDrawn, 8);
    assert.deepEqual(self.handPages.slice(-2).map(p => p.id), ['p11', 'p11']);
    assert.equal(self.isSingleton, false);
    assert.equal(initial.handPages.length, 4);
    const blocked = run(initial, [draw(3), add(1), draw(2)]);
    assert.equal(blocked.state.self.handCount, 8);
    assert.equal(blocked.state.self.deckCount, 2);
    assert.equal(blocked.trace.at(-1).amount, 0);
    const freed = run(self, [{ op: 'discardCards', who: 'self', amount: '3' }, draw(1)]);
    assert.equal(freed.state.self.handCount, 8);
    assert.equal(freed.state.self.deckCount, 0);
    assert.equal(freed.state.self.discardCount, 3);
});

test('draw exhausts the deck before shuffling discard, with no phantom pages or failed RNG commits', () => {
    const self = { handPages: [], deck: [page(0)], discardPile: pages.slice(1, 4) };
    const rng = new SeededRandom('test');
    const before = rng.snapshot();
    assert.throws(() => run(self, [draw(5), { ...add(1), pageId: 'unknown' }], rng), /known LoR page/);
    assert.deepEqual(rng.snapshot(), before);
    const result = run(self, [draw(5)], rng);
    assert.deepEqual(result.state.self, run(self, [draw(5)]).state.self);
    assert.equal(rng.drawCount, 2);
    assert.equal(result.state.self.handPages[0].id, 'p0');
    assert.equal(result.state.self.cardsDrawn, 4);
    assert.equal(result.state.self.discardCount, 0);
    assert.equal(result.state.self.deckCount, 0);
    assert.equal(self.discardPile.length, 3);
    assert.equal(run({ handCount: 8, deckCount: 0 }, [draw(3)]).state.self.handCount, 8);
    assert.equal(run({ handCount: 3, deckCount: 0 }, [draw(3)]).state.self.handCount, 3);
    assert.equal(run({ handCount: 7, deckCount: 2 }, [draw(3)]).state.self.handCount, 8);
});

test('LoR action passes actual generated pages between hooks without consuming the draw pile', () => {
    const attacker = start();
    const result = resolveLorAction({ round: 1, rng: new SeededRandom('deck action'), attacker,
        defender: { ...actor, id: 'b', name: 'B' },
        attackerSkill: { ...page(11), onUse: [add(1)], dice: [{ ...page(11).dice[0], hooks: {
            onHit: [{ op: 'discardCards', strategy: 'same_name', amount: '1', who: 'self' }],
        } }] } });
    assert.equal(result.attacker.handCount, 4);
    assert.equal(result.attacker.discardPile[0].id, 'p11');
    assert.equal(result.attacker.deckCount, 5);
});
