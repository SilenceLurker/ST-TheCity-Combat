import { validateCodexAsset, BLOCK_LIMITS } from '../codex/block-schema.js';
import { executeBlockList } from '../codex/block-executor.js';
import { SeededRandom } from './random.js';
import { safeCombatAdd, safeCombatSubtract } from './numeric-safety.js';

const SKILL_HOOKS = ['onUse', 'onBeforeAttack', 'onClashWin', 'onClashLose'];
const COIN_HOOKS = ['onHit', 'onHeadsHit', 'onTailsHit'];

export function getLcBlockAsset(skill, provided) {
    if (provided === undefined && skill?.kind !== 'skill_lc' && !Array.isArray(skill?.coins)
        && !SKILL_HOOKS.some(key => skill?.[key]?.length)) return null;
    if (Array.isArray(provided)) provided = { onBeforeAttack: provided };
    const merged = { ...skill, ...provided };
    if (merged.kind !== undefined && merged.kind !== 'skill_lc') throw new TypeError('LC skillBlocks must describe a skill_lc asset.');
    return validateCodexAsset({ ...merged, kind: 'skill_lc', id: merged.id || 'lc.action', name: merged.name || 'LC action' });
}

export function parseStructuredLcSkill(asset) {
    return { name: asset.name, basePower: asset.basePower, algorithm: 'cumulative', cost: '-', speed: 0,
        coins: asset.coins.map(coin => {
            const signed = coin.coinKind === 'minus' ? -Math.abs(asset.coinPower) : asset.coinPower;
            return signed < 0 ? { type: 'subtract', divisor: -signed, unbreakable: coin.coinKind === 'unbreakable' }
                : { type: 'normal', power: signed, unbreakable: coin.coinKind === 'unbreakable' };
        }) };
}

export function hasLcBlockHooks(asset) {
    return asset && (SKILL_HOOKS.some(key => asset[key].length)
        || asset.coins.some(coin => COIN_HOOKS.some(key => coin[key].length)));
}

const changedFields = {
    dealHpDamage: ['hp', 'shield'], healHp: ['hp'], dealStaggerDamage: ['stagger'], healStagger: ['stagger'],
    modifySp: ['sp'], modifyResource: ['resource'], addShield: ['shield'], drawCards: ['handCount', 'deckCount', 'cardsDrawn'],
    discardCards: ['handCount', 'discardCount', 'cardsDiscarded', 'deckCount'], applyStatus: ['statuses', 'nextSceneStatuses'],
    consumeStatus: ['statuses'], scaleStatus: ['statuses'], triggerStatusNow: ['statuses'],
};
const sandboxDefaults = ['stagger', 'maxStagger', 'sp', 'resource', 'maxResource', 'shield', 'cardsDrawn',
    'handCount', 'deckCount', 'discardCount', 'cardsDiscarded', 'emotionLevel', 'isSingleton', 'staggered', 'nextSceneStatuses'];

function toBlockActor(actor) {
    return { ...actor, sp: actor.sanity ?? actor.sp ?? 0,
        resource: typeof actor.resource === 'object' && actor.resource ? actor.resource.value ?? 0 : actor.resource ?? 0,
        statuses: Array.isArray(actor.statuses)
            ? { ...Object.fromEntries(actor.statuses.map(id => [id, { stacks: 1, count: 0 }])), ...actor.statusEffects }
            : actor.statuses ?? {} };
}

function fromBlockActor(actor, previous, trace, who) {
    const next = { ...actor };
    const changed = new Set(trace.filter(entry => (entry.resolvedWho ?? entry.who) === who)
        .flatMap(entry => changedFields[entry.op] ?? []));
    for (const key of sandboxDefaults) if (!Object.hasOwn(previous, key) && !changed.has(key)) delete next[key];
    if (Array.isArray(previous.statuses)) {
        next.statuses = Object.keys(actor.statuses);
        if (changed.has('statuses') || previous.statusEffects) next.statusEffects = actor.statuses;
    }
    const spChanged = changed.has('sp');
    const resourceSpChanged = changed.has('resource') && previous.resource?.type === 'SP';
    next.sanity = spChanged ? actor.sp : resourceSpChanged ? Math.max(-45, Math.min(45, actor.resource)) : previous.sanity;
    if (previous.resource && typeof previous.resource === 'object') {
        const value = spChanged || resourceSpChanged ? next.sanity : actor.resource;
        next.resource = { ...previous.resource, value, raw: `${previous.resource.type}:${value}` };
    } else if (spChanged) next.resource = { type: 'SP', value: next.sanity, raw: `SP:${next.sanity}` };
    if (previous.sp !== undefined) next.sp = next.sanity;
    return next;
}

export function createLcBlockRuntime({ attacker, defender, sources, skills, rng }) {
    if (!(rng instanceof SeededRandom)) throw new TypeError('LC block hooks require a SeededRandom transaction.');
    const actors = { attacker: JSON.parse(JSON.stringify(attacker)), defender: JSON.parse(JSON.stringify(defender)) };
    const modifiers = Object.fromEntries(['attacker', 'defender'].map(side => [side, {
        basePowerDelta: 0, coinPowerDelta: 0, clashPowerDelta: 0, damagePctDelta: 0, extraCoinReuses: 0,
    }]));
    const basePower = { attacker: skills.attacker.basePower, defender: skills.defender?.basePower ?? 0 };
    for (const skill of Object.values(skills)) for (const coin of skill?.coins ?? []) {
        coin.blockInitialContribution = coin.type === 'subtract' ? -coin.divisor : coin.power;
    }
    const hookTrace = [];
    const damage = { toAttacker: 0, toDefender: 0 };
    function recordDamage(recipient, amount) {
        const field = recipient === 'attacker' ? 'toAttacker' : 'toDefender';
        damage[field] = safeCombatAdd(damage[field], amount, 'LC block accumulated damage');
    }
    return {
        actors, modifiers, hookTrace, damage,
        run(side, hookName, event = {}, coinIndex) {
            const source = sources[side];
            const blocks = coinIndex === undefined ? source?.[hookName] : source?.coins[coinIndex]?.[hookName];
            if (!blocks?.length) return;
            const other = side === 'attacker' ? 'defender' : 'attacker';
            const result = executeBlockList(blocks, { mode: 'skill', system: 'lc', self: toBlockActor(actors[side]),
                target: toBlockActor(actors[other]), event, rng,
                allySquadCap: source.allySquadCap, enemySquadCap: source.enemySquadCap });
            actors[side] = fromBlockActor(result.state.self, actors[side], result.trace, 'self');
            actors[other] = fromBlockActor(result.state.target, actors[other], result.trace, 'target');
            hookTrace.push({ side, hookName, ...(coinIndex === undefined ? {} : { coinIndex }), ...event, trace: result.trace });
            for (const key of Object.keys(modifiers[side])) {
                modifiers[side][key] = safeCombatAdd(modifiers[side][key], result.state.modifiers[key], `LC ${key}`);
            }
            modifiers[side].extraCoinReuses = Math.min(BLOCK_LIMITS.maxLoopIterations, modifiers[side].extraCoinReuses);
            for (const entry of result.trace) if (entry.op === 'dealHpDamage') {
                recordDamage((entry.resolvedWho ?? entry.who) === 'self' ? side : other, entry.hpLoss);
            }
        },
        syncSkill(side, liveCoins = []) {
            const skill = skills[side];
            if (!skill) return;
            skill.basePower = safeCombatAdd(basePower[side], modifiers[side].basePowerDelta, 'LC modified base power');
            skill.blockClashPower = modifiers[side].clashPowerDelta;
            for (const coin of [...skill.coins, ...liveCoins]) {
                if (coin.type === 'multiply') {
                    if (modifiers[side].coinPowerDelta !== 0) throw new Error('LC multiply coin power modifiers are unsupported.');
                    continue;
                }
                const signed = safeCombatAdd(coin.blockInitialContribution, modifiers[side].coinPowerDelta, 'LC modified coin power');
                if (signed < 0) { coin.type = 'subtract'; coin.divisor = -signed; delete coin.power; }
                else { coin.type = 'normal'; coin.power = signed; delete coin.divisor; }
            }
        },
        applyHit(side, amount) {
            const recipient = side === 'attacker' ? 'defender' : 'attacker';
            const actor = actors[recipient];
            const hp = Math.max(0, safeCombatSubtract(actor.hp, amount, 'LC block remaining HP'));
            const statuses = Array.isArray(actor.statuses) ? [...actor.statuses] : { ...actor.statuses };
            if (hp === 0) {
                if (Array.isArray(statuses)) { if (!statuses.includes('dead')) statuses.push('dead'); }
                else statuses.dead = { stacks: 1, count: 0 };
            }
            actors[recipient] = { ...actor, hp, statuses };
            recordDamage(recipient, amount);
        },
    };
}
