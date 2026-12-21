import { resolveLorAction } from './modes/lor.js';
import { recordDieRollEmotion } from './lor-mechanics.js';

export const isMassPage = page => ['mass_summation', 'mass_individual'].includes(page?.range);

// Each mass die has one roll for the whole formation. A defending page is
// tested without playing it. Surviving dice stay available for its own turn.
export function resolveLorMass({ attacker, attackerSkill, defender, targetSlot, actors, prepared, pending, round, rng }) {
    attacker = { ...attacker };
    const targets = [defender, ...[...actors.values()].filter(a =>
        a.id !== defender.id && a.faction !== attacker.faction && a.hp > 0 && a.mode === 'LoR')]
        .slice(0, attackerSkill.enemySquadCap ?? 5);
    const summation = attackerSkill.range === 'mass_summation';
    const rolls = attackerSkill.dice.map(die => {
        const rolled = rng.int(die.min, die.max, 'LoR:mass');
        attacker.emotionState = recordDieRollEmotion(attacker.emotionState, { ...die, rolled });
        return rolled;
    });
    const results = [];
    const canceled = [];
    const totals = { pageDamageDealt: 0, pageStaggerDealt: 0 };
    for (const [i, target] of targets.entries()) {
        const slot = i === 0 ? targetSlot : [...prepared.slotById.values()].find(s => s.actorId === target.id && pending(s));
        const guard = slot && pending(slot) && !target.staggered ? prepared.skillBySlotId.get(slot.slotId) : null;
        let defense = isMassPage(guard) ? [] : [...(guard?.dice ?? [])];
        const dice = attackerSkill.dice.map((die, index) => {
            const against = summation ? defense : defense.slice(index, index + 1).filter(Boolean);
            const threshold = against.reduce((sum, d) => sum + rng.int(d.min, d.max, 'LoR:mass-defense')
                + (d.immuneToPower ? 0 : target.scenePower ?? 0), 0);
            return { ...die, min: rolls[index], max: rolls[index], threshold };
        });
        const last = i === targets.length - 1;
        const result = resolveLorAction({
            round, rng, attacker, defender: { ...target, counterDice: [] },
            attackerSkill: { ...attackerSkill, dice, onUse: i ? [] : attackerSkill.onUse,
                onCombatStart: i ? [] : attackerSkill.onCombatStart },
            context: { disableLevelAdvantage: true, massDefense: dice.map(d => d.threshold),
                previousTotals: { ...totals }, deferPageEnd: !last },
        });
        result.defender.counterDice = target.counterDice ?? [];
        attacker = result.attacker;
        const hits = result.clashes.filter(c => c.result === 'Aw').map(c => c.index - 1);
        if (hits.length && defense.length) {
            defense = summation ? [] : defense.filter((_, index) => !hits.includes(index));
            if (!defense.length) canceled.push(slot.slotId);
            else prepared.skillBySlotId.set(slot.slotId, { ...guard, dice: defense });
        }
        Object.assign(totals, result.pageTotals.attacker);
        results.push(result);
    }
    return { results, canceled };
}
