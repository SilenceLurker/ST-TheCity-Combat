/**
 * External Skill Importer & Converter for ST-TheCity-Combat.
 *
 * Converts external Moon Project / Limbus Company card skill JSON formats
 * (such as 《月亮计划正式版1.6》 `技能库`) into validated `skill_lc` codex assets,
 * and supports batch saving into either the global collection book
 * (`TheCity-Player-Codex`) or persona/character loadout books (9000..9198).
 */

import {
    ASSET_KINDS,
    BLOCK_LIMITS,
    CODEX_SCHEMA_VERSION,
    DEFAULT_ASSET_LICENSE,
    validateCodexAsset,
} from './block-schema.js';

const SIN_MAP = Object.freeze({
    暴怒: 'wrath',
    色欲: 'lust',
    怠惰: 'sloth',
    暴食: 'gluttony',
    忧郁: 'gloom',
    傲慢: 'pride',
    嫉妒: 'envy',
    无: 'none',
    无罪孽: 'none',
    wrath: 'wrath',
    lust: 'lust',
    sloth: 'sloth',
    gluttony: 'gluttony',
    gloom: 'gloom',
    pride: 'pride',
    envy: 'envy',
    none: 'none',
});

const DAMAGE_TYPE_MAP = Object.freeze({
    斩击: 'slash',
    突刺: 'pierce',
    穿刺: 'pierce',
    打击: 'blunt',
    slash: 'slash',
    pierce: 'pierce',
    blunt: 'blunt',
});

const TIMING_HOOK_MAP = Object.freeze({
    使用时: 'onUse',
    战斗开始时: 'onUse',
    回合开始时: 'onUse',
    攻击前: 'onBeforeAttack',
    拼点胜利时: 'onClashWin',
    拼点失败时: 'onClashLose',
});

function shortHash(text) {
    let h = 2166136261;
    const str = String(text ?? '');
    for (let i = 0; i < str.length; i += 1) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36).slice(0, 6);
}

function safeAsciiSlug(text, fallback = 'skill') {
    const cleaned = String(text ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 24);
    return cleaned || fallback;
}

function buildExternalId(idPrefix, owner, name) {
    const prefix = String(idPrefix || 'ext.lc').replace(/[^a-zA-Z0-9._-]/g, '').replace(/\.+$/, '') || 'ext.lc';
    const ownerPart = owner && owner !== '通用' ? `${safeAsciiSlug(owner, 'owner')}_` : '';
    const namePart = safeAsciiSlug(name, 'skill');
    const digest = shortHash(`${owner || ''}::${name || ''}`);
    return `${prefix}.${ownerPart}${namePart}_${digest}`;
}

function normalizeWho(rawTarget) {
    const text = String(rawTarget ?? '').trim();
    if (text === '自己' || text === 'self' || text === '自身' || text === '我方') {
        return 'self';
    }
    return 'target';
}

function toFiniteInt(value, fallback = 0) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.trunc(n);
}

function convertEffectListToBlocks(rawEffects) {
    if (!Array.isArray(rawEffects)) return [];
    const blocks = [];
    for (const eff of rawEffects) {
        if (!eff || typeof eff !== 'object') continue;
        const type = String(eff.type || eff.类型 || '').trim();
        const who = normalizeWho(eff.目标 ?? eff.who);
        if (type === '施加状态') {
            const statusId = String(eff.状态 || eff.statusId || '流血').trim() || '流血';
            const stacks = Math.max(1, toFiniteInt(eff.层数 ?? eff.stacks ?? 1, 1));
            const count = Math.max(0, toFiniteInt(eff.强度 ?? eff.count ?? 0, 0));
            blocks.push({
                op: 'applyStatus',
                who,
                timing: 'next_scene',
                statusId,
                stacks: String(stacks),
                count: String(count),
            });
        } else if (type === '调整数值') {
            if (eff.生命 !== undefined && eff.生命 !== null) {
                const hpDelta = toFiniteInt(eff.生命, 0);
                if (hpDelta > 0) {
                    blocks.push({ op: 'healHp', who, amount: String(hpDelta) });
                } else if (hpDelta < 0) {
                    blocks.push({ op: 'dealHpDamage', who, amount: String(-hpDelta), damageType: 'true' });
                }
            }
            if (eff.SP !== undefined && eff.SP !== null) {
                const spDelta = toFiniteInt(eff.SP, 0);
                if (spDelta !== 0) {
                    blocks.push({ op: 'modifySp', who, amount: String(spDelta) });
                }
            }
        } else if (type === '获得护盾') {
            const amount = Math.max(1, toFiniteInt(eff.数值 ?? eff.amount ?? 1, 1));
            blocks.push({ op: 'addShield', who, amount: String(amount) });
        } else if (type === '震颤引爆') {
            blocks.push({ op: 'triggerStatusNow', who, statusId: '震颤', times: '1' });
        } else if (type === '条件增伤') {
            const pct = toFiniteInt(eff.数值 ?? eff.percent ?? 10, 10);
            blocks.push({ op: 'modifyDamagePct', percent: String(pct) });
        }
        if (blocks.length >= BLOCK_LIMITS.maxBlocksPerList) break;
    }
    return blocks;
}

function isNativeCodexAsset(obj) {
    return Boolean(obj && typeof obj === 'object' && !Array.isArray(obj)
        && Object.values(ASSET_KINDS).includes(String(obj.kind || '')));
}

function isMoonSkillObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (typeof obj.名称 !== 'string' || !obj.名称.trim()) return false;
    return obj.基础威力 !== undefined || Array.isArray(obj.硬币) || Array.isArray(obj.硬币威力);
}

/**
 * Convert a single 《月亮计划正式版1.6》 LC skill object into a validated `skill_lc` asset.
 */
export function convertMoonSkillToLcAsset(rawSkill, { owner = '', idPrefix = 'ext.lc' } = {}) {
    if (!isMoonSkillObject(rawSkill)) {
        throw new TypeError('无效的外部技能对象：缺少「名称」或威力/硬币字段。');
    }
    const name = String(rawSkill.名称).trim();
    const ownerLabel = String(owner || rawSkill.所属角色 || '').trim();
    const sinRaw = String(rawSkill.罪孽 || 'none').trim();
    const dmgRaw = String(rawSkill.攻击类型 || 'slash').trim();
    const sinAffinity = SIN_MAP[sinRaw] || 'none';
    const damageType = DAMAGE_TYPE_MAP[dmgRaw] || 'slash';
    const basePower = Math.max(0, Math.min(50, toFiniteInt(rawSkill.基础威力 ?? 4, 4)));

    const rawCoins = Array.isArray(rawSkill.硬币)
        ? rawSkill.硬币
        : Array.isArray(rawSkill.硬币威力)
            ? rawSkill.硬币威力.map((pw, idx) => ({
                威力: pw,
                类型: Array.isArray(rawSkill.硬币类型) ? rawSkill.硬币类型[idx] : '普通',
            }))
            : [{ 威力: 3, 类型: '普通' }];

    const clampedCoins = rawCoins.slice(0, BLOCK_LIMITS.maxCoinsPerLcSkill);
    const firstNonZeroPower = clampedCoins
        .map(c => toFiniteInt(c?.威力 ?? 0, 0))
        .find(v => v !== 0);
    const fallbackCoinPower = Array.isArray(rawSkill.硬币威力) && rawSkill.硬币威力.length
        ? toFiniteInt(rawSkill.硬币威力[0], 3)
        : 3;
    const coinPower = firstNonZeroPower !== undefined ? firstNonZeroPower : fallbackCoinPower;

    const coins = clampedCoins.map(c => {
        const kindText = String(c?.类型 || '普通').trim();
        const pw = toFiniteInt(c?.威力 ?? coinPower, coinPower);
        let coinKind = 'normal';
        if (kindText.includes('不可摧毁') || kindText.includes('截除') || kindText.includes('无我') || kindText === 'unbreakable') {
            coinKind = 'unbreakable';
        } else if (pw < 0 || kindText === 'minus' || kindText.includes('减算')) {
            coinKind = 'minus';
        }
        const onHit = convertEffectListToBlocks(c?.命中效果);
        return {
            coinKind,
            rpDescription: kindText && kindText !== '普通' ? `原硬币类型：${kindText}` : '',
            onHit,
            onHeadsHit: [],
            onTailsHit: [],
        };
    });

    const hooks = {
        onUse: [],
        onBeforeAttack: [],
        onClashWin: [],
        onClashLose: [],
    };
    if (Array.isArray(rawSkill.effects)) {
        for (const eff of rawSkill.effects) {
            if (!eff || typeof eff !== 'object') continue;
            const slot = TIMING_HOOK_MAP[String(eff.时机 || '').trim()] || 'onUse';
            const converted = convertEffectListToBlocks([eff]);
            if (converted.length && hooks[slot].length < BLOCK_LIMITS.maxBlocksPerList) {
                hooks[slot].push(...converted);
            }
        }
    }

    const tags = ['external_import', 'moon_1.6'];
    if (ownerLabel && ownerLabel !== '通用') tags.push(ownerLabel);
    if (rawSkill.类别 && typeof rawSkill.类别 === 'string') tags.push(rawSkill.类别.trim());

    const descParts = [];
    if (ownerLabel && ownerLabel !== '通用') descParts.push(`所属：${ownerLabel}`);
    if (typeof rawSkill.描述 === 'string' && rawSkill.描述.trim()) descParts.push(rawSkill.描述.trim());
    if (typeof rawSkill.效果 === 'string' && rawSkill.效果.trim()) descParts.push(`原效果：${rawSkill.效果.trim()}`);

    const draft = {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.SKILL_LC,
        id: buildExternalId(idPrefix, ownerLabel, name),
        name,
        description: String(rawSkill.描述 || '').trim(),
        rpDescription: descParts.join('｜'),
        tags,
        author: ownerLabel || 'external',
        version: '1.0.0',
        license: DEFAULT_ASSET_LICENSE,
        cardRole: 'player',
        system: 'lc',
        sinAffinity,
        damageType,
        basePower,
        coinPower,
        offenseLevelOffset: Math.max(-20, Math.min(20, toFiniteInt(rawSkill.攻击等级修正 ?? 0, 0))),
        attackWeight: Math.max(1, toFiniteInt(rawSkill.攻击容量 ?? 1, 1)),
        onUse: hooks.onUse,
        onBeforeAttack: hooks.onBeforeAttack,
        onClashWin: hooks.onClashWin,
        onClashLose: hooks.onClashLose,
        coins,
    };

    return validateCodexAsset(draft);
}

/**
 * Parse JSON string or object/array into normalized TheCity codex assets.
 * Supports:
 *   - native single asset
 *   - native/mixed array or `{ assets: [...] }`
 *   - single Moon Project skill object
 *   - per-character skill map `{ skillName: skillObj }`
 *   - full multi-character library `{ ownerName: { skillName: skillObj } }`
 */
export function parseExternalImportPayload(rawInput, { owner = '', idPrefix = 'ext.lc' } = {}) {
    let parsed = rawInput;
    if (typeof rawInput === 'string') {
        parsed = JSON.parse(rawInput);
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new TypeError('导入内容必须是有效的 JSON 对象或数组。');
    }

    const assets = [];
    const warnings = [];
    const skipped = [];

    const pushNative = item => {
        try {
            assets.push(validateCodexAsset(item));
        } catch (error) {
            skipped.push({ name: String(item?.name || item?.id || '未命名资产'), reason: error?.message || String(error) });
        }
    };

    const pushMoonSkill = (item, skillOwner = owner, fallbackName = '') => {
        try {
            const normalizedInput = item && typeof item === 'object' && !item.名称 && fallbackName
                ? { ...item, 名称: fallbackName }
                : item;
            assets.push(convertMoonSkillToLcAsset(normalizedInput, { owner: skillOwner, idPrefix }));
        } catch (error) {
            skipped.push({ name: String(item?.名称 || fallbackName || '未命名技能'), reason: error?.message || String(error) });
        }
    };

    // 1. Native single asset
    if (isNativeCodexAsset(parsed)) {
        pushNative(parsed);
        return { format: 'native_single', assets, warnings, skipped };
    }

    // 2. Single external Moon skill
    if (isMoonSkillObject(parsed)) {
        pushMoonSkill(parsed, owner);
        return { format: 'moon_skill_single', assets, warnings, skipped };
    }

    // 3. Array or { assets: [...] } bundle
    const bundleList = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.assets) ? parsed.assets : null);
    if (bundleList) {
        let nativeCount = 0;
        let externalCount = 0;
        for (const item of bundleList) {
            if (isNativeCodexAsset(item)) {
                nativeCount += 1;
                pushNative(item);
            } else if (isMoonSkillObject(item)) {
                externalCount += 1;
                pushMoonSkill(item, owner);
            } else {
                skipped.push({ name: String(item?.name || item?.名称 || '未知条目'), reason: '无法识别为原生资产或外部技能格式。' });
            }
        }
        const format = nativeCount > 0 && externalCount > 0
            ? 'mixed_bundle'
            : (externalCount > 0 ? 'moon_skill_bundle' : 'native_bundle');
        return { format, assets, warnings, skipped };
    }

    // 4. Skill map or multi-character library
    let matchedAny = false;
    for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        if (isNativeCodexAsset(value)) {
            matchedAny = true;
            pushNative(value);
        } else if (isMoonSkillObject(value)) {
            matchedAny = true;
            pushMoonSkill(value, owner, key);
        } else {
            // Nested character map: { 角色名: { 技能名: 技能对象 } }
            for (const [subKey, subVal] of Object.entries(value)) {
                if (isNativeCodexAsset(subVal)) {
                    matchedAny = true;
                    pushNative(subVal);
                } else if (isMoonSkillObject(subVal)) {
                    matchedAny = true;
                    pushMoonSkill(subVal, key, subKey);
                }
            }
        }
    }

    if (!matchedAny) {
        warnings.push('未在 JSON 中检测到可识别的原生资产或外部技能结构。');
    }
    return { format: 'moon_skill_library', assets, warnings, skipped };
}

/**
 * Batch save normalized assets to the selected LorebookBridge target.
 * Targets:
 *   - 'collection'               : Global `TheCity-Player-Codex` only
 *   - 'persona'                  : `{{user}}` loadout book (9000..9198) + global collection
 *   - 'character'                : `{{char}}` loadout book (9000..9198) only
 *   - 'character_and_collection' : `{{char}}` loadout book + global collection
 */
export async function importExternalAssetsToBridge(
    bridge,
    assets,
    { target = 'collection', syncRpSummary = false, allowExiled = false } = {},
) {
    if (!bridge || typeof bridge !== 'object') {
        throw new TypeError('Lorebook bridge is required for batch import.');
    }
    if (!Array.isArray(assets)) {
        throw new TypeError('assets must be an array.');
    }

    const validTarget = ['collection', 'persona', 'character', 'character_and_collection'].includes(target)
        ? target
        : 'collection';
    const imported = [];
    const failed = [];

    for (let i = 0; i < assets.length; i += 1) {
        const asset = assets[i];
        const isLast = i === assets.length - 1;
        try {
            const validated = validateCodexAsset(asset);
            if (validTarget === 'collection') {
                await bridge.saveToCollection(validated, { allowExiled });
                imported.push({ id: validated.id, name: validated.name, target: 'collection' });
            } else if (validTarget === 'persona') {
                const res = await bridge.saveAssetToScope({
                    scope: 'persona',
                    asset: validated,
                    syncRpSummary: syncRpSummary && isLast,
                    alsoCollect: true,
                    allowExiled,
                });
                imported.push({ id: validated.id, name: validated.name, target: 'persona', bookName: res?.bookName, uid: res?.uid });
            } else {
                const res = await bridge.saveAssetToScope({
                    scope: 'character',
                    asset: validated,
                    syncRpSummary: syncRpSummary && isLast,
                    alsoCollect: validTarget === 'character_and_collection',
                    allowExiled,
                });
                imported.push({ id: validated.id, name: validated.name, target: validTarget, bookName: res?.bookName, uid: res?.uid });
            }
        } catch (error) {
            failed.push({
                id: String(asset?.id || ''),
                name: String(asset?.name || '未命名资产'),
                reason: error?.message || String(error),
            });
        }
    }

    return {
        target: validTarget,
        total: assets.length,
        imported,
        failed,
    };
}
