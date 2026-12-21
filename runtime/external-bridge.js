/**
 * Unified External Combat Bridge (`window.TheCityCombat`) for ST-TheCity-Combat.
 *
 * Allows any SillyTavern character card (e.g. MVU cards like 《月亮计划1.6》)
 * to delegate both Library of Ruina (LoR) and Limbus Company (LC) combat to
 * this plugin's deterministic engine, automatically merging persona/character
 * lorebook loadouts (9000..9198) and emitting proportional settlement events.
 */

import { lorPageIds } from '../engine/lor-deck.js';
import { COMBAT_MODES } from '../engine/combatant.js';
import { buildCombatantFromLoadout } from '../codex/lorebook-binding.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { convertMoonSkillToLcAsset } from '../codex/external-importer.js';
import { moonEncounterMetadata, readMoonWorld } from './moon-library.js';

export const EXTERNAL_COMBAT_EVENTS = Object.freeze({
    STARTED: 'thecity_combat:started',
    HANDOFF_TO_CHAT: 'thecity_combat:handoff_to_chat',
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
            isFallbackPreset: true,
            ownerName: label,
            activeKeyPage: cloned.find(item => item.id === 'lor.key_page.fixer_demo') || null,
            lorSkills: cloned.filter(item => item.kind === 'skill_lor'),
        };
    }
    return {
        isFallbackPreset: true,
        ownerName: label,
        activeIdentity: cloned.find(item => item.id === 'lc.identity.sinner_demo') || null,
        lcSkills: cloned.filter(item => item.kind === 'skill_lc'),
    };
}

function hasCustomResistances(rawRes) {
    if (!rawRes || typeof rawRes !== 'object') return false;
    const keys = ['slash', 'pierce', 'blunt', '斩击', '突刺', '打击'];
    for (const k of keys) {
        if (rawRes[k] === undefined || rawRes[k] === null || rawRes[k] === '') continue;
        const v = Number(rawRes[k]);
        if (Number.isFinite(v) && v >= 0 && v <= 2 && Math.abs(v - 1) > 1e-6) {
            return true;
        }
    }
    return false;
}

function normalizeResistances(rawRes) {
    const src = rawRes && typeof rawRes === 'object' ? rawRes : {};
    const pick = (keys, fallback = 1) => {
        for (const k of keys) {
            if (src[k] === undefined || src[k] === null || src[k] === '') continue;
            const v = Number(src[k]);
            if (Number.isFinite(v)) return Math.max(0, Math.min(2, v));
        }
        return fallback;
    };
    return {
        slash: pick(['slash', '斩击'], 1),
        pierce: pick(['pierce', '突刺'], 1),
        blunt: pick(['blunt', '打击'], 1),
    };
}

const KNOWN_CHARACTER_ALIASES = Object.freeze([
    ['玛尔库特', 'malkuth', '历史层'],
    ['耶索德', 'yesod', '科技层'],
    ['霍德', 'hod', '文学层'],
    ['内察赫', 'netzach', '艺术层'],
    ['蒂法', 'tiphereth', '自然层', '自然科学层'],
    ['切塞德', 'chesed', '社会层', '社会科学层'],
    ['卡莉', 'gebura', '殷红迷雾', '语言层'],
    ['比娜', 'binah', '加里翁', '哲学层'],
    ['霍克玛', 'hokma', '宗教层'],
    ['罗兰', 'roland', '总类层', '漆黑噤默'],
]);

function normalizeAliasToken(value) {
    return String(value ?? '').trim().toLowerCase();
}

const blackSilenceName = /漆黑噤默|black[ _-]*silence/i;
const rolandName = /罗兰|\broland\b/i;

function isBlackSilenceCore(core) {
    return [core?.id, core?.name, ...(core?.tags ?? [])].some(value => blackSilenceName.test(value));
}

function extractCoreTokens(coreAsset) {
    const tokens = new Set();
    const rawName = normalizeAliasToken(coreAsset?.name);
    if (rawName) tokens.add(rawName);
    if (Array.isArray(coreAsset?.tags)) {
        for (const tag of coreAsset.tags) {
            const t = normalizeAliasToken(tag);
            if (!t || ['lor', 'lc', '核心书页', '人格', '图书馆', '通用', '司书'].includes(t)) continue;
            tokens.add(t);
        }
    }
    // Expand known Sephirah / Librarian aliases when core name or tags mention any alias in a group.
    const combined = [rawName, ...(Array.isArray(coreAsset?.tags) ? coreAsset.tags.map(normalizeAliasToken) : [])].join(' ');
    for (const group of KNOWN_CHARACTER_ALIASES) {
        if (group.some(alias => combined.includes(normalizeAliasToken(alias)))) {
            for (const alias of group) tokens.add(normalizeAliasToken(alias));
        }
    }
    return [...tokens];
}

/**
 * Build a name/alias matcher from combined global collection + character book assets
 * so multi-enemy receptions automatically equip each Librarian/character's own deck.
 */
export function buildNamedLoadoutIndex(assets = [], system = 'lor') {
    const isLor = system === 'lor';
    const coreKind = isLor ? 'key_page_lor' : 'identity_lc';
    const skillKind = isLor ? 'skill_lor' : 'skill_lc';
    const skillsById = new Map();
    const cores = [];
    const seenCoreIds = new Set();

    for (const item of Array.isArray(assets) ? assets : []) {
        if (!item || typeof item !== 'object') continue;
        if (item.kind === skillKind && item.id) {
            if (!skillsById.has(item.id)) skillsById.set(item.id, item);
        } else if (item.kind === coreKind && item.id && !seenCoreIds.has(item.id)) {
            seenCoreIds.add(item.id);
            cores.push(item);
        }
    }

    const specificEntries = [];
    let genericAssistantCore = null;

    for (const core of cores) {
        const nameLower = normalizeAliasToken(core.name);
        const tagLowers = Array.isArray(core.tags) ? core.tags.map(normalizeAliasToken) : [];
        const isAssistant = nameLower.includes('助理司书') || tagLowers.includes('助理司书');
        if (isAssistant) {
            if (!genericAssistantCore) genericAssistantCore = core;
            continue;
        }
        specificEntries.push({ core, tokens: extractCoreTokens(core), blackSilence: isLor && isBlackSilenceCore(core) });
    }

    function assembleLoadout(core, ownerName) {
        if (!core) return null;
        const pageIds = [];
        const pushUnique = id => {
            if (typeof id === 'string' && id && !pageIds.includes(id)) pageIds.push(id);
        };
        if (isLor) {
            for (const id of lorPageIds(core)) pushUnique(id);
            const lorSkills = pageIds.map(id => skillsById.get(id)).filter(Boolean);
            if (!lorSkills.length) return null;
            return { ownerName, activeKeyPage: core, lorSkills };
        }
        for (const id of Object.values(core.skillSlots || {})) pushUnique(id);
        const lcSkills = pageIds.map(id => skillsById.get(id)).filter(Boolean);
        if (!lcSkills.length) return null;
        return { ownerName, activeIdentity: core, lcSkills };
    }

    return {
        coreCount: cores.length,
        skillCount: skillsById.size,
        find(unitName, { blackSilenceUnlocked } = {}) {
            const target = normalizeAliasToken(unitName);
            if (!target) return null;
            // Assistant librarians often include the floor name (e.g. "语言层助理司书甲"),
            // so match the generic assistant core before floor-level aliases.
            if (target.includes('助理司书') && genericAssistantCore) {
                return assembleLoadout(genericAssistantCore, String(unitName || genericAssistantCore.name).trim());
            }
            let bestCore = null;
            let bestScore = 0;
            const useGloves = isLor && (blackSilenceName.test(target) || rolandName.test(target))
                && (blackSilenceUnlocked === true || (blackSilenceUnlocked === undefined && blackSilenceName.test(target)));
            if (useGloves) {
                for (const entry of specificEntries) {
                    if (!entry.blackSilence) continue;
                    const loadout = assembleLoadout(entry.core, String(unitName).trim());
                    if (loadout && lorPageIds(entry.core).every(id => skillsById.has(id))) return loadout;
                }
            }
            for (const entry of specificEntries) {
                if (entry.blackSilence) continue;
                for (const tok of entry.tokens) {
                    if (!tok) continue;
                    if (target === tok) {
                        const score = 1000 + tok.length;
                        if (score > bestScore) { bestScore = score; bestCore = entry.core; }
                    } else if (tok.length >= 2 && target.includes(tok)) {
                        const score = 500 + tok.length;
                        if (score > bestScore) { bestScore = score; bestCore = entry.core; }
                    }
                }
            }
            if (!bestCore && target.includes('司书') && genericAssistantCore) {
                bestCore = genericAssistantCore;
            }
            const loadout = bestCore && assembleLoadout(bestCore, String(unitName || bestCore.name).trim());
            if (loadout && useGloves) loadout.warning = '缺少完整的漆黑噤默配置，暂用「' + bestCore.name + '」。';
            return loadout;
        },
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
    metadata = {},
    hpScaling = 'auto',
} = {}) {
    const system = normalizeSystem(mode);
    const engineMode = system === 'lor' ? COMBAT_MODES.LOR : COMBAT_MODES.LC;
    const list = Array.isArray(units) ? units : [];
    const metaMap = new Map();
    const usedIds = new Set();
    let enemyMatchedCharLoadout = false;
    const combinedNamedAssets = [
        ...(Array.isArray(lorebookLoadouts?.collectionAssets) ? lorebookLoadouts.collectionAssets : []),
        ...(Array.isArray(lorebookLoadouts?.character?.assets) ? lorebookLoadouts.character.assets : []),
    ];
    const namedIndex = combinedNamedAssets.length > 0
        ? buildNamedLoadoutIndex(combinedNamedAssets, system)
        : null;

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
        const rawHpRes = raw?.physicalResistances ?? raw?.物理抗性 ?? raw?.hpResistances;
        const rawStaggerRes = raw?.staggerResistances ?? raw?.混乱抗性;
        const hpResistances = normalizeResistances(rawHpRes);
        const statuses = normalizeStatuses(raw?.statuses ?? raw?.状态效果);

        const hasLoadoutSkills = (ld, sys) => {
            if (!ld || typeof ld !== 'object') return false;
            const sysArr = sys === 'lor' ? ld.lorSkills : ld.lcSkills;
            return (Array.isArray(ld.skills) && ld.skills.length > 0)
                || (Array.isArray(sysArr) && sysArr.length > 0);
        };

        let loadout = null;
        const blackSilenceUnlocked = raw?.blackSilenceUnlocked ?? metadata?.blackSilenceUnlocked;
        if (isPlayer && hasLoadoutSkills(lorebookLoadouts?.persona, system)) {
            loadout = lorebookLoadouts.persona;
        } else if (!isPlayer && hasLoadoutSkills(lorebookLoadouts?.byName?.[name], system)) {
            loadout = lorebookLoadouts.byName[name];
        } else if (!isPlayer && namedIndex) {
            const matched = namedIndex.find(name, { blackSilenceUnlocked });
            if (hasLoadoutSkills(matched, system)) {
                loadout = matched;
            }
        }
        if (
            !loadout
            && !isPlayer
            && faction === '敌方'
            && !enemyMatchedCharLoadout
            && (system !== 'lor' || !isBlackSilenceCore(lorebookLoadouts?.character?.activeKeyPage))
            && hasLoadoutSkills(lorebookLoadouts?.character, system)
        ) {
            loadout = lorebookLoadouts.character;
            enemyMatchedCharLoadout = true;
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
        const hasKeyPage = Boolean(system === 'lor' && loadout?.activeKeyPage);
        const useKey = hasKeyPage && !loadout.isFallbackPreset && !['compress', 'none'].includes(hpScaling);
        actor.maxHp = useKey ? Math.max(1, Math.round(actor.maxHp)) : scaledHp.maxHp;
        actor.hp = useKey ? (originalHp > 0 ? Math.max(1, Math.round(actor.maxHp * originalHp / originalMaxHp)) : 0) : scaledHp.hp;
        if (system === 'lor') actor.floorId = String(raw?.floorId ?? raw?.楼层 ?? '');
        actor.attackLevel = system === 'lor' ? 1 : attackLevel;
        actor.defenseLevel = system === 'lor' ? 1 : defenseLevel;
        if (hasCustomResistances(rawHpRes) || !hasKeyPage) {
            actor.hpResistances = hpResistances;
        }
        if (statuses.length > 0) actor.statuses = statuses;

        if (system === 'lor') {
            const scaledMaxStagger = useKey ? Math.max(1, Math.round(actor.maxStagger))
                : hpScaling === 'none' ? originalMaxStagger : Math.max(20, Math.min(180, Math.round(scaledHp.maxHp * 0.55)));
            const staggerRemainingRatio = originalMaxStagger > 0
                ? Math.max(0, Math.min(1, (originalMaxStagger - Math.min(originalMaxStagger, originalStagger)) / originalMaxStagger))
                : 1;
            actor.maxStagger = scaledMaxStagger;
            actor.stagger = Math.round(scaledMaxStagger * staggerRemainingRatio);
            if (hasCustomResistances(rawStaggerRes)) {
                actor.staggerResistances = normalizeResistances(rawStaggerRes);
            } else if (!hasKeyPage) {
                actor.staggerResistances = rawStaggerRes && typeof rawStaggerRes === 'object' && Object.keys(rawStaggerRes).length > 0
                    ? normalizeResistances(rawStaggerRes)
                    : hpResistances;
            }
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
            scaled: actor.maxHp !== originalMaxHp,
            hpSource: useKey ? 'key_page' : scaledHp.scaled ? 'compressed' : 'external',
            ...(loadout?.warning ? { loadoutWarning: loadout.warning } : {}),
        });
        actor.metadata = { ...actor.metadata, theCityExternal: { ...metaMap.get(id) } };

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
        const meta = actor.metadata?.theCityExternal ?? metaMap.get(actor.id) ?? {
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
        outcome: encounterDto?.outcome ?? (ended ? 'settled' : 'round'),
        battleActive: !ended,
        战斗: { 进行中: !ended },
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
    readLibraryWorld = readMoonWorld,
    getLorebookHost = () => null,
    openPanel = async () => false,
    refreshPanel = () => {},
    dispatchEvent = null,
} = {}) {
    let activeMetaMap = new Map();
    let lastSystem = 'lor';

    const emit = async (eventName, detail) => {
        const writes = [];
        Object.defineProperty(detail, 'waitUntil', { enumerable: false, configurable: true,
            value: promise => writes.push(Promise.resolve(promise)) });
        if (typeof dispatchEvent === 'function') {
            try {
                await dispatchEvent(eventName, detail);
            } catch {
                // Event listener failures must not break combat lifecycle.
            }
        }
        delete detail.waitUntil;
        await Promise.all(writes);
    };

    async function readLorebookLoadouts(system) {
        const host = typeof getLorebookHost === 'function' ? getLorebookHost() : null;
        if (!host || typeof host.readCombatLoadout !== 'function') {
            return {};
        }
        try {
            const [persona, character, collectionAssets] = await Promise.all([
                host.readCombatLoadout({ scope: 'persona', system }).catch(() => null),
                host.readCombatLoadout({ scope: 'character', system }).catch(() => null),
                typeof host.listCollection === 'function'
                    ? host.listCollection().catch(() => [])
                    : Promise.resolve([]),
            ]);
            return { persona, character, collectionAssets: Array.isArray(collectionAssets) ? collectionAssets : [] };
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
            if (system === 'lor') metadata = moonEncounterMetadata(metadata, units, readLibraryWorld,
                unit => normalizeFaction(unit.faction ?? unit.阵营, unit.isPlayer));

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
                metadata,
                hpScaling,
            });

            if (metadata?.floorId) {
                for (const actor of normalized.combatants) actor.floorId ||= String(metadata.floorId);
            }
            const options = {};
            if (seed) options.seed = String(seed);
            if (encounterId) options.encounterId = String(encounterId);

            const encounter = await service.startEncounterFromLoadouts(normalized.combatants, options);
            activeMetaMap = normalized.metaMap;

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
            await emit(EXTERNAL_COMBAT_EVENTS.STARTED, payload);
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
            await emit(EXTERNAL_COMBAT_EVENTS.ROUND_RESOLVED, payload);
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
            await emit(EXTERNAL_COMBAT_EVENTS.SETTLED, payload);
            return payload;
        },
    };
}
