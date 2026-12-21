/**
 * Unified External Combat Bridge (`window.TheCityCombat`) for ST-TheCity-Combat.
 *
 * Allows any SillyTavern character card (e.g. MVU cards like 《月亮计划1.6》)
 * to delegate both Library of Ruina (LoR) and Limbus Company (LC) combat to
 * this plugin's deterministic engine, automatically merging persona/character
 * lorebook loadouts (9000..9198) and emitting proportional settlement events.
 */

import { COMBAT_MODES } from '../engine/combatant.js';
import { buildCombatantFromLoadout } from '../codex/lorebook-binding.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { convertMoonSkillToLcAsset } from '../codex/external-importer.js';

export const EXTERNAL_COMBAT_EVENTS = Object.freeze({
    STARTED: 'thecity_combat:started',
    ROUND_RESOLVED: 'thecity_combat:round_resolved',
    SETTLED: 'thecity_combat:settled',
});

function normalizeSystem(mode) {
    const raw = String(mode ?? 'lor').trim().toLowerCase();
    return raw === 'lc' || raw === 'limbus' || raw === '边狱' ? 'lc' : 'lor';
}

function normalizeFaction(rawFaction, isPlayer = false) {
    const text = String(rawFaction ?? '').trim();
    if (isPlayer || text === '玩家' || text === '我方' || text === '盟友' || text === 'ally') {
        return '我方';
    }
    if (text === '中立' || text === 'neutral') {
        return '中立';
    }
    return '敌方';
}

function safeNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function computeScaledHp(originalHp, originalMaxHp, system, hpScaling) {
    const safeMax = Math.max(1, Math.round(safeNumber(originalMaxHp, system === 'lor' ? 80 : 150)));
    const safeHp = Math.max(0, Math.min(safeMax, Math.round(safeNumber(originalHp, safeMax))));
    if (hpScaling === 'none') {
        return { hp: safeHp, maxHp: safeMax, scaled: false };
    }
    const threshold = system === 'lor' ? 320 : 450;
    if (safeMax <= threshold) {
        return { hp: safeHp, maxHp: safeMax, scaled: false };
    }
    const floor = system === 'lor' ? 120 : 200;
    const ceiling = system === 'lor' ? 280 : 420;
    const ratio = safeHp / safeMax;
    const normalized = Math.min(1, Math.log10(Math.max(10, safeMax) / threshold + 1) / 1.4);
    const scaledMax = Math.max(floor, Math.min(ceiling, Math.round(floor + (ceiling - floor) * normalized)));
    const scaledHp = Math.max(safeHp > 0 ? 1 : 0, Math.min(scaledMax, Math.round(scaledMax * ratio)));
    return { hp: scaledHp, maxHp: scaledMax, scaled: true };
}

function fallbackPresetLoadout(system, label) {
    const cloned = JSON.parse(JSON.stringify(BUILTIN_CODEX_PRESETS));
    if (system === 'lor') {
        return {
            ownerName: label,
            activeKeyPage: cloned.find(item => item.id === 'lor.key_page.fixer_demo') || null,
            lorSkills: cloned.filter(item => item.kind === 'skill_lor'),
        };
    }
    return {
        ownerName: label,
        activeIdentity: cloned.find(item => item.id === 'lc.identity.sinner_demo') || null,
        lcSkills: cloned.filter(item => item.kind === 'skill_lc'),
    };
}

function normalizeResistances(rawRes) {
    const src = rawRes && typeof rawRes === 'object' ? rawRes : {};
    const pick = (keys, fallback = 1) => {
        for (const k of keys) {
            const v = Number(src[k]);
            if (Number.isFinite(v) && v >= 0.25 && v <= 2) return v;
        }
        return fallback;
    };
    return {
        slash: pick(['slash', '斩击'], 1),
        pierce: pick(['pierce', '突刺'], 1),
        blunt: pick(['blunt', '打击'], 1),
    };
}

function normalizeStatuses(rawStatuses) {
    if (Array.isArray(rawStatuses)) {
        return rawStatuses
            .filter(Boolean)
            .map(item => (typeof item === 'string' ? item : { ...item }));
    }
    if (rawStatuses && typeof rawStatuses === 'object') {
        const list = [];
        for (const [key, val] of Object.entries(rawStatuses)) {
            if (!val || typeof val !== 'object') continue;
            const stacks = Math.max(0, Math.round(safeNumber(val.层数 ?? val.stacks ?? 0, 0)));
            const potency = Math.max(0, Math.round(safeNumber(val.强度 ?? val.potency ?? 0, 0)));
            if (stacks > 0 || potency > 0) {
                list.push({ id: key, name: key, stacks: stacks || potency, potency: potency || stacks });
            }
        }
        return list;
    }
    return [];
}

function convertExternalSkillsForUnit(rawSkills, system, ownerName) {
    if (!Array.isArray(rawSkills) || !rawSkills.length) return [];
    const converted = [];
    for (const skill of rawSkills) {
        if (!skill || typeof skill !== 'object') continue;
        if (skill.kind === `skill_${system}`) {
            converted.push(skill);
            continue;
        }
        if (system === 'lc' && (skill.名称 || skill.基础威力 !== undefined)) {
            try {
                converted.push(convertMoonSkillToLcAsset(skill, { owner: ownerName, idPrefix: 'bridge.lc' }));
            } catch {
                // Skip invalid individual skill objects.
            }
        }
    }
    return converted;
}

/**
 * Convert external MVU/card unit payloads into ST-TheCity-Combat combatants.
 * Preserves original HP/stagger scale in `metaMap` for exact proportional write-back.
 */
export function normalizeExternalCombatants({
    mode = 'lor',
    units = [],
    lorebookLoadouts = {},
    hpScaling = 'auto',
} = {}) {
    const system = normalizeSystem(mode);
    const engineMode = system === 'lor' ? COMBAT_MODES.LOR : COMBAT_MODES.LC;
    const list = Array.isArray(units) ? units : [];
    const metaMap = new Map();
    const usedIds = new Set();
    let enemyMatchedCharLoadout = false;

    const combatants = list.map((raw, index) => {
        const name = String(raw?.name ?? raw?.名称 ?? `单位${index + 1}`).trim() || `单位${index + 1}`;
        const isPlayer = Boolean(raw?.isPlayer || raw?.阵营 === '玩家');
        const faction = normalizeFaction(raw?.faction ?? raw?.阵营, isPlayer);
        let id = String(raw?.id ?? (isPlayer ? 'ext_player' : `ext_${index + 1}`)).trim() || `ext_${index + 1}`;
        if (usedIds.has(id)) id = `${id}_${index + 1}`;
        usedIds.add(id);

        const originalMaxHp = Math.max(1, Math.round(safeNumber(
            raw?.maxHp ?? raw?.生命上限 ?? raw?.hp ?? raw?.生命值 ?? (system === 'lor' ? 80 : 150),
            system === 'lor' ? 80 : 150,
        )));
        const originalHp = Math.max(0, Math.min(originalMaxHp, Math.round(safeNumber(
            raw?.hp ?? raw?.生命值 ?? originalMaxHp,
            originalMaxHp,
        ))));
        const originalMaxStagger = Math.max(1, Math.round(safeNumber(
            raw?.maxStagger ?? raw?.混乱阈值 ?? Math.round(originalMaxHp * 0.5),
            Math.round(originalMaxHp * 0.5),
        )));
        const originalStagger = Math.max(0, Math.round(safeNumber(
            raw?.stagger ?? raw?.混乱值 ?? 0,
            0,
        )));

        const scaledHp = computeScaledHp(originalHp, originalMaxHp, system, hpScaling);
        const level = Math.max(1, Math.round(safeNumber(raw?.level ?? raw?.等级 ?? 1, 1)));
        const attackLevel = Math.max(1, Math.round(safeNumber(raw?.attackLevel ?? raw?.攻击等级 ?? level, level)));
        const defenseLevel = Math.max(1, Math.round(safeNumber(raw?.defenseLevel ?? raw?.防御等级 ?? level, level)));
        const sanity = Math.max(-45, Math.min(45, Math.round(safeNumber(raw?.sanity ?? raw?.理智值 ?? 0, 0))));
        const hpResistances = normalizeResistances(raw?.physicalResistances ?? raw?.物理抗性 ?? raw?.hpResistances);
        const statuses = normalizeStatuses(raw?.statuses ?? raw?.状态效果);

        const hasLoadoutSkills = (ld, sys) => {
            if (!ld || typeof ld !== 'object') return false;
            const sysArr = sys === 'lor' ? ld.lorSkills : ld.lcSkills;
            return (Array.isArray(ld.skills) && ld.skills.length > 0)
                || (Array.isArray(sysArr) && sysArr.length > 0);
        };

        let loadout = null;
        if (isPlayer && hasLoadoutSkills(lorebookLoadouts?.persona, system)) {
            loadout = lorebookLoadouts.persona;
        } else if (
            !isPlayer
            && faction === '敌方'
            && !enemyMatchedCharLoadout
            && hasLoadoutSkills(lorebookLoadouts?.character, system)
        ) {
            loadout = lorebookLoadouts.character;
            enemyMatchedCharLoadout = true;
        } else if (hasLoadoutSkills(lorebookLoadouts?.byName?.[name], system)) {
            loadout = lorebookLoadouts.byName[name];
        }

        if (!loadout) {
            const unitConvertedSkills = convertExternalSkillsForUnit(raw?.skills ?? raw?.技能, system, name);
            if (unitConvertedSkills.length > 0) {
                loadout = system === 'lor'
                    ? { ownerName: name, activeKeyPage: null, lorSkills: unitConvertedSkills }
                    : { ownerName: name, activeIdentity: null, lcSkills: unitConvertedSkills };
            } else {
                loadout = fallbackPresetLoadout(system, name);
            }
        }

        const actor = buildCombatantFromLoadout({ id, name, faction, system, loadout });
        actor.hp = scaledHp.hp;
        actor.maxHp = scaledHp.maxHp;
        actor.attackLevel = attackLevel;
        actor.defenseLevel = defenseLevel;
        actor.hpResistances = hpResistances;
        if (statuses.length > 0) actor.statuses = statuses;

        if (system === 'lor') {
            const scaledMaxStagger = Math.max(20, Math.min(180, Math.round(scaledHp.maxHp * 0.55)));
            const staggerRemainingRatio = originalMaxStagger > 0
                ? Math.max(0, Math.min(1, (originalMaxStagger - Math.min(originalMaxStagger, originalStagger)) / originalMaxStagger))
                : 1;
            actor.maxStagger = scaledMaxStagger;
            actor.stagger = Math.round(scaledMaxStagger * staggerRemainingRatio);
            actor.staggerResistances = hpResistances;
        } else {
            actor.sanity = sanity;
            actor.sp = sanity;
            actor.resource = { type: 'SP', value: sanity, raw: `SP:${sanity}` };
        }

        metaMap.set(id, {
            id,
            name,
            isPlayer,
            externalKey: String(raw?.externalKey ?? name),
            originalHp,
            originalMaxHp,
            originalStagger,
            originalMaxStagger,
            scaled: scaledHp.scaled,
        });

        return actor;
    });

    return { combatants, metaMap, mode: engineMode, system };
}

/**
 * Build a proportional write-back payload from an encounter result or snapshot.
 */
export function buildExternalSettlementPayload(
    encounterDto,
    metaMap = new Map(),
    { reportText = '', ended = false, fallbackCombatants = [] } = {},
) {
    const sourceCombatants = Array.isArray(encounterDto?.combatants) && encounterDto.combatants.length > 0
        ? encounterDto.combatants
        : (Array.isArray(fallbackCombatants) ? fallbackCombatants : []);

    const units = sourceCombatants.map(actor => {
        const meta = metaMap.get(actor.id) || {
            id: actor.id,
            name: actor.name,
            isPlayer: actor.faction === '我方',
            externalKey: actor.name,
            originalHp: actor.hp,
            originalMaxHp: actor.maxHp,
            originalStagger: 0,
            originalMaxStagger: actor.maxStagger ?? Math.round((actor.maxHp || 100) * 0.5),
            scaled: false,
        };
        const maxHp = Math.max(1, Number(actor.maxHp) || 1);
        const hp = Math.max(0, Math.min(maxHp, Number(actor.hp) || 0));
        const hpRatio = hp / maxHp;
        const mappedOriginalHp = meta.originalMaxHp > 0
            ? Math.max(hp > 0 ? 1 : 0, Math.min(meta.originalMaxHp, Math.round(hpRatio * meta.originalMaxHp)))
            : hp;

        let mappedOriginalStagger = meta.originalStagger || 0;
        if (actor.mode === COMBAT_MODES.LOR && Number(actor.maxStagger) > 0) {
            const consumedRatio = Math.max(0, Math.min(1, 1 - (Number(actor.stagger) || 0) / Number(actor.maxStagger)));
            mappedOriginalStagger = Math.round(consumedRatio * meta.originalMaxStagger);
        }

        return {
            id: actor.id,
            name: actor.name,
            externalKey: meta.externalKey,
            isPlayer: meta.isPlayer,
            faction: actor.faction,
            mode: actor.mode,
            hp,
            maxHp,
            hpRatio,
            mappedOriginalHp,
            originalMaxHp: meta.originalMaxHp,
            stagger: Number(actor.stagger) || 0,
            maxStagger: Number(actor.maxStagger) || 0,
            mappedOriginalStagger,
            sanity: Number.isFinite(Number(actor.sanity)) ? Number(actor.sanity) : 0,
            statuses: Array.isArray(actor.statuses) ? actor.statuses : [],
            alive: hp > 0,
        };
    });

    return {
        encounterId: encounterDto?.encounterId || '',
        round: Number(encounterDto?.round ?? encounterDto?.currentRound ?? 0),
        revision: Number(encounterDto?.revision ?? 0),
        ended: Boolean(ended),
        reportText: String(reportText || '').trim(),
        units,
        timestamp: Date.now(),
    };
}

/**
 * Create the public `window.TheCityCombat` bridge object.
 */
export function createExternalCombatBridge({
    service,
    getLorebookHost = () => null,
    openPanel = async () => false,
    refreshPanel = () => {},
    dispatchEvent = null,
} = {}) {
    let activeMetaMap = new Map();
    let lastSystem = 'lor';

    const emit = (eventName, detail) => {
        if (typeof dispatchEvent === 'function') {
            try {
                dispatchEvent(eventName, detail);
            } catch {
                // Event listener failures must not break combat lifecycle.
            }
        }
    };

    async function readLorebookLoadouts(system) {
        const host = typeof getLorebookHost === 'function' ? getLorebookHost() : null;
        if (!host || typeof host.readCombatLoadout !== 'function') {
            return {};
        }
        try {
            const [persona, character] = await Promise.all([
                host.readCombatLoadout({ scope: 'persona', system }).catch(() => null),
                host.readCombatLoadout({ scope: 'character', system }).catch(() => null),
            ]);
            return { persona, character };
        } catch {
            return {};
        }
    }

    return {
        version: '1.0.0',
        events: EXTERNAL_COMBAT_EVENTS,

        isReady() {
            return Boolean(service);
        },

        getCapabilities() {
            return {
                ready: Boolean(service),
                version: '1.0.0',
                modes: ['lor', 'lc'],
                storage: service?.getStorageCapabilities?.() || null,
            };
        },

        async openPanel({ mode } = {}) {
            const nextMode = mode ? normalizeSystem(mode) : lastSystem;
            return openPanel({ mode: nextMode });
        },

        async startExternalEncounter({
            mode = 'lor',
            units = [],
            seed = '',
            encounterId = '',
            metadata = {},
            hpScaling = 'auto',
            forceReplace = false,
            openUi = true,
        } = {}) {
            if (!service) {
                throw new Error('ST-TheCity-Combat runtime service is not ready.');
            }
            if (!Array.isArray(units) || units.length === 0) {
                throw new TypeError('startExternalEncounter requires at least 1 unit.');
            }

            const system = normalizeSystem(mode);
            lastSystem = system;

            if (forceReplace) {
                const existing = await service.restoreEncounter({}).catch(() => null);
                if (existing?.active) {
                    await service.endEncounter({
                        encounterId: existing.encounterId,
                        revision: Number(existing.revision),
                    });
                }
            }

            const lorebookLoadouts = await readLorebookLoadouts(system);
            const normalized = normalizeExternalCombatants({
                mode: system,
                units,
                lorebookLoadouts,
                hpScaling,
            });
            activeMetaMap = normalized.metaMap;

            const options = {};
            if (seed) options.seed = String(seed);
            if (encounterId) options.encounterId = String(encounterId);

            const encounter = await service.startEncounterFromLoadouts(normalized.combatants, options);

            if (openUi) {
                await openPanel({ mode: system });
                refreshPanel();
            }

            const payload = {
                encounter,
                mode: system,
                engineMode: normalized.mode,
                metaCount: activeMetaMap.size,
                metadata,
            };
            emit(EXTERNAL_COMBAT_EVENTS.STARTED, payload);
            return payload;
        },

        async getActiveEncounter() {
            if (!service) return null;
            return service.restoreEncounter({}).catch(() => null);
        },

        async getLatestReport() {
            if (!service) return '';
            return service.getLatestCombatReportMemoryBlock().catch(() => '');
        },

        async notifyRoundResolved(result) {
            const reportText = result?.reportText
                || await service?.getLatestCombatReportMemoryBlock?.().catch(() => '')
                || '';
            const payload = buildExternalSettlementPayload(result, activeMetaMap, {
                reportText,
                ended: false,
            });
            emit(EXTERNAL_COMBAT_EVENTS.ROUND_RESOLVED, payload);
            return payload;
        },

        async notifyEncounterEnded(result, lastCombatants = [], lastReport = '') {
            const reportText = String(lastReport || '').trim();
            const payload = buildExternalSettlementPayload(result, activeMetaMap, {
                reportText,
                ended: true,
                fallbackCombatants: lastCombatants,
            });
            activeMetaMap = new Map();
            emit(EXTERNAL_COMBAT_EVENTS.SETTLED, payload);
            return payload;
        },
    };
}
