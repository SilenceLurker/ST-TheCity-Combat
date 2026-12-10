import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    combatantToTableRow,
    createCombatant,
    formatCombatantResource,
} from '../engine/combatant.js';
import { restoreEncounterFromSnapshots } from '../engine/encounter-state.js';
import { parseLcSkill, resolveLcAction } from '../engine/modes/lc.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { SeededRandom } from '../engine/random.js';
import {
    parseCombatProfiles,
    parseLcCompactFormula,
} from '../engine/seed-parser.js';

const ALWAYS_HEADS = Object.freeze({ chance: () => true });

const STATE_COLUMNS = [
    'name', 'faction', 'mode', 'hp', 'maxHp', 'attackLevel', 'defenseLevel',
    'speed', 'resource', 'statuses', 'notes',
].map(id => ({ id, label: id, type: 'string' }));

const ROUND_COLUMNS = [
    'round', 'actor', 'skill', 'target', 'result', 'damage', 'statusChange', 'resourceChange',
].map(id => ({ id, label: id, type: 'string' }));

test('LC sanity is restored from and serialized to the shared resource column', () => {
    const combatant = createCombatant({ name: '测试罪人', mode: 'LC', resource: 'SP:-20' });
    assert.equal(combatant.sanity, -20);
    assert.equal(combatant.resource.value, -20);

    const changed = { ...combatant, sanity: 17 };
    assert.equal(formatCombatantResource(changed), 'SP:17');
    assert.equal(combatantToTableRow(changed)[8], 'SP:17');
});

test('persistent snapshots restore runtime fields and merge seed-only skills', () => {
    const stateTable = {
        id: 'combat.state',
        schemaVersion: 1,
        columns: STATE_COLUMNS,
        rows: [['浮士德', '友方', 'LC', '31', '40', '8', '7', '5', 'SP:-12', '流血,破防', '-']],
        rowMeta: [{ id: 'record-faust' }],
    };
    const roundsTable = {
        id: 'combat.rounds',
        schemaVersion: 1,
        columns: ROUND_COLUMNS,
        rows: [['3', '浮士德', '表示放出', '异想体', '拼点胜', '9', '-', '浮士德:SP+11']],
        rowMeta: [{ id: 'record-round-3' }],
    };
    const seedCombatant = createCombatant({
        name: '浮士德',
        mode: 'LC',
        hp: 40,
        maxHp: 40,
        skills: [{ id: 'skill-1', name: '表示放出', formula: '{+4}' }],
        passives: ['分析'],
    });

    const restored = restoreEncounterFromSnapshots(stateTable, roundsTable, {
        seed: 'fight-001',
        seedCombatants: [seedCombatant],
    });

    assert.equal(restored.combatants[0].recordId, 'record-faust');
    assert.equal(restored.combatants[0].hp, 31);
    assert.equal(restored.combatants[0].sanity, -12);
    assert.deepEqual(restored.combatants[0].statuses, ['流血', '破防']);
    assert.equal(restored.combatants[0].skills[0].name, '表示放出');
    assert.deepEqual(restored.combatants[0].passives, ['分析']);
    assert.equal(restored.rounds[0].damage, 9);
    assert.equal(restored.lastRound, 3);
    assert.equal(restored.nextRound, 4);
    assert.equal(restored.hasReplaySeed, true);
});

test('snapshot restoration rejects schema drift instead of guessing column positions', () => {
    const stateTable = {
        id: 'combat.state',
        columns: STATE_COLUMNS.filter(column => column.id !== 'resource'),
        rows: [],
    };
    const roundsTable = { id: 'combat.rounds', columns: ROUND_COLUMNS, rows: [] };
    assert.throws(
        () => restoreEncounterFromSnapshots(stateTable, roundsTable),
        /missing columns: resource/,
    );
});

test('seeded LoR resolution replays to the same report and random draws', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LoR', hp: 30, maxHp: 30, attackLevel: 6 });
    const defender = createCombatant({ name: 'B', mode: 'LoR', hp: 30, maxHp: 30, defenseLevel: 5 });
    const skill = { name: '测试书页', formula: '[2-8][3-6]' };
    const firstRng = new SeededRandom('replay-seed');
    const secondRng = new SeededRandom('replay-seed');

    const first = resolveLorAction({ round: 1, attacker, attackerSkill: skill, defender, rng: firstRng });
    const second = resolveLorAction({ round: 1, attacker, attackerSkill: skill, defender, rng: secondRng });

    assert.equal(first.reportText, second.reportText);
    assert.deepEqual(first.damage, second.damage);
    assert.deepEqual(firstRng.draws, secondRng.draws);
});

test('unopposed unbreakable LC coin keeps its rolled power', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 30, maxHp: 30 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 30, maxHp: 30 });
    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '不可破坏', formula: '{+4★}', basePower: 5 },
        defender,
        rng: ALWAYS_HEADS,
    });

    assert.equal(result.flags.attackerWins, true);
    assert.equal(result.damage.toDefender, 9);
    assert.equal(result.defender.hp, 21);
});

test('multiply skills are rejected while multiply settlement is disabled', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 30, maxHp: 30 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 30, maxHp: 30 });
    assert.throws(
        () => resolveLcAction({
            round: 1,
            attacker,
            attackerSkill: { name: '压制', formula: '{+1}', basePower: 10 },
            defender,
            defenderSkill: { name: '乘算防御', formula: '{×3}', basePower: 1 },
            rng: ALWAYS_HEADS,
        }),
        /multiply settlement is disabled/i,
    );
});

test('unbreakable LC coin can leave R at one point and still settle after a comeback', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 40, maxHp: 40 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 40, maxHp: 40 });
    const flips = [
        false, false, true, true, // R1: attacker loses; first unbreakable coin leaves R
        true, false, false,       // R2: attacker wins; defender loses its first coin
        true, true,               // R3: attacker wins; defender loses its final coin
        true, true,               // S: both surviving attacker coins roll heads
    ];
    let draw = 0;
    const rng = { chance: () => flips[draw++] };

    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '逆转', formula: '{+1★}{+10}', basePower: 0 },
        defender,
        defenderSkill: { name: '双重守势', formula: '{+8}{+8}', basePower: 0 },
        rng,
    });

    assert.equal(result.flags.attackerWins, true);
    assert.equal(result.damage.toDefender, 12);
    assert.equal(result.defender.hp, 28);
});

test('LC clash reflips every active coin on both sides', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 80, maxHp: 80 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 80, maxHp: 80 });
    const labels = [];
    const rng = {
        chance: (_probability, label) => {
            labels.push(label);
            return !label.includes(':D2:');
        },
    };

    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '稳势', formula: '{+10}{+10}', basePower: 0 },
        defender,
        defenderSkill: { name: '应战', formula: '{+9}{+9}', basePower: 0 },
        rng,
    });

    assert.equal(result.flags.attackerWins, true);
    assert.equal(labels.some(label => label.includes(':A2:')), true);
    assert.equal(labels.some(label => label.includes(':D2:')), true);
});

test('LC ties reroll both sides until one side wins without a final draw', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 80, maxHp: 80 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 80, maxHp: 80 });
    const flips = [true, true, true, false, false];
    const labels = [];
    const rng = {
        chance: (_probability, label) => {
            labels.push(label);
            return flips.shift() ?? false;
        },
    };

    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '攻势', formula: '{+3}', basePower: 0 },
        defender,
        defenderSkill: { name: '守势', formula: '{+3}', basePower: 0 },
        rng,
    });
    const clashes = result.report.events.filter(event => event.kind === 'clash');

    assert.deepEqual(clashes.map(event => event.result), ['Draw', 'Aw']);
    assert.equal(labels.some(label => label.includes(':A2:')), true);
    assert.equal(labels.some(label => label.includes(':D2:')), true);
    assert.equal(result.flags.attackerWins, true);
    assert.equal(result.flags.defenderWins, false);
    assert.equal(result.flags.draw, false);
    assert.equal(result.report.events.some(event => event.kind === 'settlement' && event.tags.includes('势均')), false);
});

test('LC subtract damage floors every hit before summing', () => {
    const attacker = createCombatant({ name: 'A', mode: 'LC', hp: 100, maxHp: 100 });
    const defender = createCombatant({ name: 'B', mode: 'LC', hp: 100, maxHp: 100 });
    const result = resolveLcAction({
        round: 1,
        attacker,
        attackerSkill: { name: '疯狂撕咬', formula: '{-12}{-12}{-12}', basePower: 31 },
        defender,
        rng: ALWAYS_HEADS,
    });

    assert.equal(result.damage.toDefender, 27);
    assert.equal(result.defender.hp, 73);
});

test('L2 compact LC formulas carry base power and coin count into the resolver', () => {
    const [profile] = parseCombatProfiles(`
\u3010\u6218\u6597\u6863\u6848\u00b7Compact\u3011
\u6a21\u5f0f: LC
HP: 100
\u6280\u80fd:
- Add | attack | (18+3*(+3)) | - | -
- Subtract | attack | (31+3*(-12)) | - | -
- Unbreakable | defense | (5+3*(+2\u2605)) | - | -
- Legacy | attack | {+3}{+3} | - | -
`);

    const [addSkill, subtractSkill, unbreakableSkill, legacySkill] = profile.skills;
    assert.equal(addSkill.basePower, 18);
    assert.equal(addSkill.formula, '{+3}{+3}{+3}');
    assert.deepEqual(
        parseLcSkill(addSkill).coins.map(coin => [coin.type, coin.power]),
        [['normal', 3], ['normal', 3], ['normal', 3]],
    );

    assert.equal(subtractSkill.basePower, 31);
    assert.equal(subtractSkill.formula, '{-12}{-12}{-12}');
    assert.deepEqual(
        parseLcSkill(subtractSkill).coins.map(coin => [coin.type, coin.divisor]),
        [['subtract', 12], ['subtract', 12], ['subtract', 12]],
    );

    assert.equal(unbreakableSkill.basePower, 5);
    assert.equal(unbreakableSkill.formula, '{+2\u2605}{+2\u2605}{+2\u2605}');
    assert.equal(parseLcSkill(unbreakableSkill).coins.every(coin => coin.unbreakable), true);
    assert.equal(parseLcCompactFormula(legacySkill.formula), null);
    assert.equal(parseLcSkill(legacySkill).coins.length, 2);
    assert.throws(() => parseLcCompactFormula('(5+0*(+2))'), /coin count/i);

    const result = resolveLcAction({
        round: 1,
        attacker: createCombatant({ name: 'A', mode: 'LC', hp: 100, maxHp: 100 }),
        attackerSkill: addSkill,
        defender: createCombatant({ name: 'B', mode: 'LC', hp: 100, maxHp: 100 }),
        rng: ALWAYS_HEADS,
    });
    assert.equal(result.damage.toDefender, 72);
});
test.todo('LC multiply quotas wait for the dedicated skill-balance rules');
test.todo('LC multiply settlement and SP costs wait for the dedicated skill-balance rules');