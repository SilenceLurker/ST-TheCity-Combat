#!/usr/bin/env node
/**
 * Zero-network, read-only offline validator for ST-TheCity-Combat JSON assets.
 * Usage:
 *   node scripts/validate-asset.mjs <path-to-asset.json>
 *   node scripts/validate-asset.mjs --preset <presetId>
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ASSET_KINDS, validateCodexAsset } from '../codex/block-schema.js';
import { evaluateAssetPowerBudget, evaluateEffectiveCost } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';

function printUsage() {
    console.log('用法:');
    console.log('  node scripts/validate-asset.mjs <asset.json>');
    console.log('  node scripts/validate-asset.mjs --preset <presetId>');
}

function main() {
    const args = process.argv.slice(2);
    if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
        printUsage();
        process.exit(args.length === 0 ? 2 : 0);
    }

    let rawAsset;
    if (args[0] === '--preset') {
        const presetId = args[1];
        if (!presetId) {
            console.error('错误: --preset 需要提供预设 ID。');
            process.exit(2);
        }
        rawAsset = BUILTIN_CODEX_PRESETS.find(p => p.id === presetId);
        if (!rawAsset) {
            console.error(`错误: 未找到内置预设 "${presetId}"。`);
            process.exit(1);
        }
    } else {
        const filePath = resolve(process.cwd(), args[0]);
        let content;
        try {
            content = readFileSync(filePath, 'utf8');
        } catch (err) {
            console.error(`错误: 无法读取文件 "${filePath}": ${err.message}`);
            process.exit(1);
        }
        try {
            const parsed = JSON.parse(content);
            rawAsset = parsed?.format === 'thecity.codex.asset' && parsed?.asset
                ? parsed.asset
                : parsed;
        } catch (err) {
            console.error(`错误: JSON 解析失败: ${err.message}`);
            process.exit(1);
        }
    }

    let validated;
    try {
        validated = validateCodexAsset(rawAsset);
    } catch (err) {
        console.error(`Schema 校验失败: ${err.message}`);
        process.exit(1);
    }

    const budget = evaluateAssetPowerBudget(validated);

    console.log('=== ST-TheCity-Combat 离线资产校验报告 ===');
    console.log(`资产 ID   : ${validated.id}`);
    console.log(`名称      : ${validated.name}`);
    console.log(`类型      : ${validated.kind} (体系: ${validated.system || 'shared'})`);
    console.log(`授权协议  : ${validated.license}`);
    console.log(`灾害分级  : ${budget.tier.label} (${budget.tier.id})`);
    console.log(`强度分    : ${budget.score}`);
    if (validated.kind === ASSET_KINDS.SKILL_LOR) {
        console.log(`当前费用  : ${validated.cost} | 推荐费用: ${budget.suggestedCost}`);
        if (validated.costModifierExpr) {
            const eff = evaluateEffectiveCost(validated, {
                self: { statuses: { '充能': { stacks: 5, count: 0 } }, resource: 3, handCount: 4 },
                target: { statuses: { '流血': { stacks: 4, count: 0 } } },
            });
            if (eff.error) {
                console.error(`动态费用表达式错误: ${eff.error}`);
                process.exit(1);
            }
            console.log(`动态减费  : "${validated.costModifierExpr}" (示例状态下有效费用: ${eff.effectiveCost})`);
        }
    } else if (validated.kind === ASSET_KINDS.SKILL_LC) {
        console.log(`建议定位  : ${budget.suggestedSlot || '-'}`);
    }
    if (budget.usesSquadAllTarget && budget.squadScopeNotice) {
        console.log(`群体范围  : ${budget.squadScopeNotice}`);
    }
    if (budget.costWarning) {
        console.log(`平衡提示  : ${budget.costWarning}`);
    }
    if (budget.breakdown.length > 0) {
        console.log(`构成明细  : ${budget.breakdown.join(' | ')}`);
    }

    if (budget.exiledToOutskirts) {
        console.error(`校验阻断  : ${budget.exileMessage}`);
        process.exit(3);
    }

    console.log('校验结果  : 通过 (可用于导入工坊或写入世界书)');
}

main();
