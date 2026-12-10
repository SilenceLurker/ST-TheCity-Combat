import test from 'node:test';
import assert from 'node:assert/strict';

import { validateCodexAsset } from '../codex/block-schema.js';
import {
    evaluateSafeExpression,
    executeBlockList,
    runEffectAsset,
} from '../codex/block-executor.js';
import { evaluateAssetPowerBudget, evaluateEffectiveCost } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';

test('all built-in LoR and LC presets pass codex schema validation and default to CC-BY-NC-SA-4.0', () => {
    assert.ok(BUILTIN_CODEX_PRESETS.length >= 5);
    for (const preset of BUILTIN_CODEX_PRESETS) {
        const validated = validateCodexAsset(preset);
        assert.equal(validated.id, preset.id);
        assert.equal(validated.kind, preset.kind);
        assert.equal(validated.license, 'CC-BY-NC-SA-4.0');
    }
    const customLicensed = validateCodexAsset({
        ...BUILTIN_CODEX_PRESETS[0],
        license: 'CC0-1.0',
    });
    assert.equal(customLicensed.license, 'CC0-1.0');
});

test('LoR Bleed preset deals self.stacks HP damage and reduces stacks to ceil(2/3)', () => {
    const bleed = BUILTIN_CODEX_PRESETS.find(p => p.id === 'lor.status.bleed');
    const step1 = runEffectAsset(bleed, {
        phase: 'trigger',
        event: 'onRollOffenseDie',
        self: { stacks: 5, count: 0 },
        target: { hp: 50, maxHp: 50, shield: 0 },
    });
    assert.equal(step1.triggered, true);
    assert.equal(step1.state.target.hp, 45);
    assert.equal(step1.state.self.stacks, 4); // ceil(5 * 2 / 3) = 4

    const step2 = runEffectAsset(bleed, {
        phase: 'trigger',
        event: 'onRollOffenseDie',
        self: step1.state.self,
        target: step1.state.target,
    });
    assert.equal(step2.state.target.hp, 41);
    assert.equal(step2.state.self.stacks, 3); // ceil(4 * 2 / 3) = 3
});

test('LoR Burn preset triggers in setup.onRoundEnd and floors 2/3 decay', () => {
    const burn = BUILTIN_CODEX_PRESETS.find(p => p.id === 'lor.status.burn');
    const res = runEffectAsset(burn, {
        phase: 'setup',
        hook: 'onRoundEnd',
        self: { stacks: 5, count: 0 },
        target: { hp: 40, maxHp: 40, shield: 2 },
    });
    // 5 damage, 2 absorbed by shield -> 3 HP loss -> 37 HP
    assert.equal(res.state.target.shield, 0);
    assert.equal(res.state.target.hp, 37);
    assert.equal(res.state.self.stacks, 3); // floor(5 * 2 / 3) = 3
});

test('LC Bleed preset decrements count on coin flip and marks removed when count reaches 0', () => {
    const lcBleed = BUILTIN_CODEX_PRESETS.find(p => p.id === 'lc.status.bleed');
    const r1 = runEffectAsset(lcBleed, {
        phase: 'trigger',
        event: 'onCoinFlip',
        self: { stacks: 6, count: 1 },
        target: { hp: 30, maxHp: 30 },
    });
    assert.equal(r1.triggered, true);
    assert.equal(r1.state.target.hp, 24);
    assert.equal(r1.state.self.count, 0);
    assert.equal(r1.state.self.removed, true);
});

test('LoR conditional while-loop consumes remaining light to boost power and add rerolls', () => {
    const page = BUILTIN_CODEX_PRESETS.find(p => p.id === 'lor.page.light_barrage');
    const rollHooks = page.dice[0].hooks.onRoll;
    const res = executeBlockList(rollHooks, {
        mode: 'skill',
        self: { resource: 3, maxResource: 6 },
        target: { hp: 50, stagger: 30 },
    });
    assert.equal(res.state.self.resource, 0);
    assert.equal(res.state.modifiers.powerDelta, 3);
    assert.equal(res.state.modifiers.extraRerolls, 3);

    const hitHooks = page.dice[0].hooks.onHit;
    const hitRes = executeBlockList(hitHooks, {
        mode: 'skill',
        self: { resource: 0 },
        target: { hp: 50, stagger: 30 },
    });
    assert.equal(hitRes.state.target.stagger, 27);
    assert.deepEqual(hitRes.state.target.nextSceneStatuses['流血'], { stacks: 2, count: 0 });
});

test('repeat loop and if/else branching execute deterministically with hard iteration cap', () => {
    const blocks = [
        {
            op: 'repeat',
            times: '3',
            body: [
                { op: 'dealHpDamage', who: 'target', amount: '2', damageType: 'slash' },
            ],
        },
        {
            op: 'if',
            condition: 'target.hp <= 45',
            body: [
                { op: 'healHp', who: 'self', amount: '5' },
            ],
            elseBody: [
                { op: 'addShield', who: 'self', amount: '5' },
            ],
        },
    ];
    const res = executeBlockList(blocks, {
        mode: 'skill',
        self: { hp: 30, maxHp: 50 },
        target: { hp: 50, maxHp: 50 },
    });
    assert.equal(res.state.target.hp, 44);
    assert.equal(res.state.self.hp, 35);
    assert.equal(res.state.self.shield, 0);
});

test('safe expression evaluator blocks prototype traversal, unknown roots, and division by zero', () => {
    assert.equal(evaluateSafeExpression('ceil(self.stacks * 2 / 3)', { self: { stacks: 5 } }), 4);
    assert.throws(() => evaluateSafeExpression('window.alert(1)', {}), /Unsupported function|Disallowed/);
    assert.throws(() => evaluateSafeExpression('self.__proto__', { self: {} }), /Disallowed property/);
    assert.throws(() => evaluateSafeExpression('10 / 0', {}), /Division by zero/);
});

test('power budget classifies weak cards as 传闻, flags 0-cost 999-999 as 杂质, and exempts boss_gimmick', () => {
    const canardCard = {
        kind: 'skill_lor',
        cost: 0,
        range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 2, max: 5, hooks: {} }],
    };
    const canardEval = evaluateAssetPowerBudget(canardCard);
    assert.equal(canardEval.tier.id, 'canard');
    assert.equal(canardEval.suggestedCost, 0);
    assert.equal(canardEval.costWarning, '');

    const absurdCard = {
        kind: 'skill_lor',
        cardRole: 'player',
        cost: 0,
        range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 999, max: 999, hooks: {} }],
    };
    const absurdEval = evaluateAssetPowerBudget(absurdCard);
    assert.equal(absurdEval.tier.id, 'impuritas_civitatis');
    assert.ok(absurdEval.suggestedCost >= 5);
    assert.equal(absurdEval.exiledToOutskirts, true);
    assert.match(absurdEval.exileMessage, /调律者送到郊区/);

    const bossCard = {
        kind: 'skill_lor',
        cardRole: 'boss_gimmick',
        cost: 0,
        range: 'melee',
        dice: [{ category: 'offense', dieType: 'slash', min: 18, max: 30, hooks: {} }],
    };
    const bossEval = evaluateAssetPowerBudget(bossCard);
    assert.equal(bossEval.tier.id, 'impuritas_civitatis');
    assert.equal(bossEval.suggestedCost, 0);
    assert.equal(bossEval.isBossGimmick, true);
    assert.equal(bossEval.exiledToOutskirts, false);
    assert.match(bossEval.costWarning, /变幻莫测/);

    const dynamicCostPage = {
        kind: 'skill_lor',
        cost: 3,
        costModifierExpr: "-min(2, floor(status(self, '充能') / 5))",
    };
    const eff = evaluateEffectiveCost(dynamicCostPage, {
        self: { statuses: { '充能': { stacks: 10, count: 0 } } },
    });
    assert.equal(eff.baseCost, 3);
    assert.equal(eff.delta, -2);
    assert.equal(eff.effectiveCost, 1);
    assert.equal(eff.error, '');
});

test('onUse self-damage lowers budget more than conditional onHit heal, while discount cap stops 9999 self-damage exploits', () => {
    const basePage = {
        kind: 'skill_lor',
        cost: 2,
        range: 'melee',
        onUse: [],
        dice: [
            { category: 'offense', dieType: 'slash', min: 6, max: 10, hooks: {} },
            { category: 'offense', dieType: 'pierce', min: 5, max: 9, hooks: {} },
        ],
    };
    const baseEval = evaluateAssetPowerBudget(basePage);

    // 1) Self-damage onUse reduces score & can lower suggested cost
    const selfDamagePage = {
        ...basePage,
        onUse: [{ op: 'dealHpDamage', who: 'self', amount: '6', damageType: 'true' }],
    };
    const selfDmgEval = evaluateAssetPowerBudget(selfDamagePage);
    assert.ok(selfDmgEval.score < baseEval.score);

    // 2) Equal amount of unconditional onUse self-damage (3) + conditional onHit heal (3) still yields a net risk discount
    const bloodTradePage = {
        ...basePage,
        onUse: [{ op: 'dealHpDamage', who: 'self', amount: '3', damageType: 'true' }],
        dice: [
            {
                ...basePage.dice[0],
                hooks: { onHit: [{ op: 'healHp', who: 'self', amount: '3' }] },
            },
            basePage.dice[1],
        ],
    };
    const tradeEval = evaluateAssetPowerBudget(bloodTradePage);
    assert.ok(tradeEval.score < baseEval.score, 'unconditional self-damage outweighs conditional equal onHit heal');

    // 3) Self-inflicted debuff (易损) reduces score, whereas self-buff (强壮) increases score
    const selfDebuffEval = evaluateAssetPowerBudget({
        ...basePage,
        onUse: [{ op: 'applyStatus', who: 'self', timing: 'this_scene', statusId: '易损', stacks: '2', count: '0' }],
    });
    const selfBuffEval = evaluateAssetPowerBudget({
        ...basePage,
        onUse: [{ op: 'applyStatus', who: 'self', timing: 'this_scene', statusId: '强壮', stacks: '2', count: '0' }],
    });
    assert.ok(selfDebuffEval.score < baseEval.score);
    assert.ok(selfBuffEval.score > baseEval.score);

    // 4) Exploit guard: 999-999 die + 9999 self-damage cannot bypass Outskirts exile
    const exploitEval = evaluateAssetPowerBudget({
        kind: 'skill_lor',
        cardRole: 'player',
        cost: 0,
        range: 'melee',
        onUse: [{ op: 'dealHpDamage', who: 'self', amount: '9999', damageType: 'true' }],
        dice: [{ category: 'offense', dieType: 'slash', min: 999, max: 999, hooks: {} }],
    });
    assert.equal(exploitEval.exiledToOutskirts, true);
});
