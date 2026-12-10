import { COMBAT_MODES, createCombatant } from './combatant.js';

export const COMBAT_TABLE_IDS = Object.freeze({
    STATE: 'combat.state',
    ROUNDS: 'combat.rounds',
});

const STATE_COLUMNS = Object.freeze([
    'name', 'faction', 'mode', 'hp', 'maxHp', 'attackLevel', 'defenseLevel',
    'speed', 'resource', 'statuses', 'notes',
]);

const ROUND_COLUMNS = Object.freeze([
    'round', 'actor', 'skill', 'target', 'result', 'damage', 'statusChange', 'resourceChange',
]);

/**
 * Rebuild the engine-facing encounter state from TableSystem snapshots.
 * Skills and passives are intentionally merged from optional seed combatants,
 * because combat.state only persists mutable runtime fields.
 */
export function restoreEncounterFromSnapshots(stateTable, roundsTable, options = {}) {
    assertCombatTable(stateTable, COMBAT_TABLE_IDS.STATE, STATE_COLUMNS);
    assertCombatTable(roundsTable, COMBAT_TABLE_IDS.ROUNDS, ROUND_COLUMNS);

    const seedCombatants = Array.isArray(options.seedCombatants) ? options.seedCombatants : [];
    const seedByName = new Map(seedCombatants.map(combatant => [combatant.name, combatant]));
    const combatants = stateTable.rows.map((row, index) => {
        const values = rowToValues(stateTable, row);
        const seed = seedByName.get(String(values.name ?? '').trim());
        const mode = values.mode ?? seed?.mode;
        const restored = createCombatant({
            ...seed,
            id: seed?.id ?? stateTable.rowMeta?.[index]?.id ?? values.name,
            name: values.name,
            faction: values.faction,
            mode,
            hp: values.hp,
            maxHp: values.maxHp,
            attackLevel: values.attackLevel,
            defenseLevel: values.defenseLevel,
            speed: values.speed,
            resource: values.resource,
            sanity: mode === COMBAT_MODES.LC ? undefined : seed?.sanity,
            statuses: values.statuses,
            notes: values.notes === '-' ? '' : values.notes,
        });
        return {
            ...restored,
            ...(seed?.metadata ? { metadata: seed.metadata } : {}),
            recordId: stateTable.rowMeta?.[index]?.id ?? null,
        };
    });

    const rounds = roundsTable.rows.map(row => normalizeRound(rowToValues(roundsTable, row)));
    const lastRound = rounds.reduce((max, summary) => (
        Number.isFinite(summary.round) ? Math.max(max, summary.round) : max
    ), 0);
    const seed = options.seed === undefined || options.seed === null
        ? null
        : String(options.seed);

    return {
        schemaVersion: Number(stateTable.schemaVersion) || 1,
        source: 'persistent-tables',
        seed,
        hasReplaySeed: seed !== null,
        combatants,
        rounds,
        lastRound,
        nextRound: lastRound + 1,
    };
}

function assertCombatTable(table, expectedId, requiredColumns) {
    if (!table || table.id !== expectedId) {
        throw new Error(`Combat table "${expectedId}" is missing.`);
    }
    if (!Array.isArray(table.columns) || !Array.isArray(table.rows)) {
        throw new Error(`Combat table "${expectedId}" has an invalid snapshot.`);
    }
    const columnIds = new Set(table.columns.map(column => column?.id));
    const missing = requiredColumns.filter(columnId => !columnIds.has(columnId));
    if (missing.length > 0) {
        throw new Error(`Combat table "${expectedId}" is missing columns: ${missing.join(', ')}.`);
    }
    if (table.rows.some(row => !Array.isArray(row) || row.length !== table.columns.length)) {
        throw new Error(`Combat table "${expectedId}" contains malformed rows.`);
    }
    if (!Array.isArray(table.rowMeta)
        || table.rowMeta.length !== table.rows.length
        || table.rowMeta.some(meta => !meta?.id)) {
        throw new Error(`Combat table "${expectedId}" has invalid record metadata.`);
    }
}

function rowToValues(table, row) {
    return Object.fromEntries(table.columns.map((column, index) => [column.id, row[index]]));
}

function normalizeRound(values) {
    const roundNumber = Number.parseInt(values.round, 10);
    const damageNumber = Number(values.damage);
    return {
        round: Number.isFinite(roundNumber) ? roundNumber : values.round,
        actor: String(values.actor ?? '-'),
        skill: String(values.skill ?? '-'),
        target: String(values.target ?? '-'),
        result: String(values.result ?? '-'),
        damage: Number.isFinite(damageNumber) ? damageNumber : values.damage,
        statusChange: String(values.statusChange ?? '-'),
        resourceChange: String(values.resourceChange ?? '-'),
    };
}
