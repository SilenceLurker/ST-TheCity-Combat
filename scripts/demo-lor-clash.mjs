import { validateCodexAsset } from '../codex/block-schema.js';
import { evaluateAssetPowerBudget } from '../codex/power-budget.js';
import { BUILTIN_CODEX_PRESETS } from '../codex/presets.js';
import { resolveLorAction } from '../engine/modes/lor.js';
import { SeededRandom } from '../engine/random.js';

function getPreset(id) {
    const found = BUILTIN_CODEX_PRESETS.find(item => item.id === id);
    if (!found) throw new Error(`Missing built-in preset: ${id}`);
    return structuredClone(found);
}

function makeActor(id, name, overrides = {}) {
    return {
        id,
        name,
        hp: 60,
        maxHp: 60,
        stagger: 35,
        maxStagger: 35,
        resource: 3,
        maxResource: 4,
        attackLevel: 30,
        defenseLevel: 30,
        statuses: {},
        ...overrides,
    };
}

const lightBarrage = getPreset('lor.page.light_barrage');
const ancientRules = getPreset('lor.page.ancient_rules');

const fairyPillar = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.fairy_pillar',
    name: '妖灵之柱（试作）',
    system: 'lor',
    cost: 3,
    range: 'ranged',
    description: '拼点失败时破坏对手当前拼点骰，无效化该骰伤害并打断其剩余重投。',
    dice: [
        {
            category: 'offense',
            dieType: 'blunt',
            min: 4,
            max: 7,
            hooks: {
                onClashLose: [
                    { op: 'destroyTargetCurrentDie' },
                ],
                onHit: [
                    { op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: '妖灵', stacks: '2' },
                ],
            },
        },
        {
            category: 'defense',
            dieType: 'block',
            min: 3,
            max: 6,
        },
    ],
});

const flashClone = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.flash_clone',
    name: '火光一闪（试作）',
    system: 'lor',
    cost: 1,
    range: 'melee',
    description: '使用时将手牌中 1 张同名书页置于牌库底，并将其骰子追加到本页末尾。',
    onUse: [
        { op: 'discardCards', who: 'self', amount: '1', strategy: 'same_name', destination: 'deck_bottom' },
        { op: 'appendDiscardedPageDice', maxDice: '8' },
    ],
    dice: [
        {
            category: 'offense',
            dieType: 'slash',
            min: 5,
            max: 8,
            hooks: {
                onHit: [
                    { op: 'dealStaggerDamage', who: 'target', amount: '2' },
                ],
            },
        },
    ],
});

const calmness = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.calmness',
    name: '平心静气（试作）',
    system: 'lor',
    cost: 0,
    range: 'melee',
    description: '使用时随机弃置 1 张手牌，抽取 2 张书页。',
    onUse: [
        { op: 'discardCards', who: 'self', amount: '1', strategy: 'random', destination: 'discard' },
        { op: 'drawCards', who: 'self', amount: '2' },
    ],
    dice: [
        { category: 'offense', dieType: 'pierce', min: 3, max: 6 },
    ],
});

const decisiveJudgment = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.decisive_judgment',
    name: '决意断罪（试作）',
    system: 'lor',
    cost: 3,
    range: 'melee',
    description: '首骰拼点胜利破坏对方本页剩余骰子，拼点失败则破坏自身本页剩余骰子。',
    dice: [
        {
            category: 'offense',
            dieType: 'slash',
            min: 6,
            max: 11,
            hooks: {
                onClashWin: [
                    { op: 'destroyRemainingDice', who: 'target' },
                ],
                onClashLose: [
                    { op: 'destroyRemainingDice', who: 'self' },
                ],
            },
        },
        {
            category: 'offense',
            dieType: 'slash',
            min: 3,
            max: 5,
            hooks: {
                onHit: [
                    { op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: '流血', stacks: '2' },
                ],
            },
        },
        {
            category: 'offense',
            dieType: 'pierce',
            min: 3,
            max: 5,
        },
    ],
});

const standardGuardCounter = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.standard_counter',
    name: '稳固架势（靶标页）',
    system: 'lor',
    cost: 1,
    dice: [
        { category: 'defense', dieType: 'block', min: 2, max: 5 },
    ],
});

const waveAssault = validateCodexAsset({
    kind: 'skill_lor',
    id: 'demo.lor.wave_assault',
    name: '乱舞连袭（来袭页）',
    system: 'lor',
    cost: 2,
    dice: [
        { category: 'offense', dieType: 'slash', min: 3, max: 6 },
        { category: 'offense', dieType: 'blunt', min: 3, max: 5 },
    ],
});

function printCardBudgets(pages) {
    console.log('================ 1. 书页校验与都市定级 ================');
    for (const page of pages) {
        const budget = evaluateAssetPowerBudget(page);
        const floorText = budget.tierFloor
            ? `${budget.tierFloor.tierLabel} (${budget.tierFloor.reasons.join('; ')})`
            : '无';
        console.log(
            `- ${page.name} | 初始骰=${page.dice.length} | 设定费=${page.cost ?? 0} | 推荐费=${budget.suggestedCost}` +
            ` | 分级=${budget.tier?.label || budget.tier?.id} (分数 ${budget.score}) | 机制保底=${floorText}`,
        );
    }
    console.log('');
}

function summarizeResult(title, result) {
    console.log(`================ ${title} ================`);
    console.log(result.reportText);
    console.log('--- 逐骰明细 ---');
    for (const c of result.clashes) {
        const atk = c.attack?.total ?? '-';
        const def = c.defense?.total ?? '-';
        const flags = [
            c.attack?.rerollCount ? `攻重投×${c.attack.rerollCount}` : '',
            c.defense?.rerollCount ? `防重投×${c.defense.rerollCount}` : '',
            c.attackDestroyed ? '攻方当前骰被破坏' : '',
            c.defenseDestroyed ? '防方当前骰被破坏' : '',
        ].filter(Boolean).join(', ');
        console.log(`  #${c.index}: ${c.attackerDieType ?? '-'} [${atk}] vs ${c.defenderDieType ?? '-'} [${def}] => ${c.result}${flags ? ` (${flags})` : ''}`);
    }
    if (result.destructionEvents?.length) {
        console.log('--- 破坏事件 ---');
        for (const evt of result.destructionEvents) {
            console.log(`  type=${evt.type}, side=${evt.targetSide}, atIndex=${evt.index ?? '-'}, applied=${evt.applied ?? true}, protected=${Boolean(evt.protectedByCounterPersistence)}`);
        }
    }
    if (result.discardRequests?.length) {
        console.log('--- 弃牌请求 ---');
        for (const req of result.discardRequests) {
            console.log(`  side=${req.side}, strategy=${req.strategy}, dest=${req.destination}, matched=${req.matchedCount ?? req.amount}`);
        }
    }
    console.log(
        `--- 结算后状态 --- ` +
        `${result.attacker.name}: HP ${result.attacker.hp}/${result.attacker.maxHp}, 混乱 ${result.attacker.stagger}/${result.attacker.maxStagger}, 光芒 ${result.attacker.resource}, 待机反击=${result.attacker.counterDice?.length ?? 0} | ` +
        `${result.defender.name}: HP ${result.defender.hp}/${result.defender.maxHp}, 混乱 ${result.defender.stagger}/${result.defender.maxStagger}, 光芒 ${result.defender.resource}, 待机反击=${result.defender.counterDice?.length ?? 0}`,
    );
    console.log('');
}

printCardBudgets([fairyPillar, flashClone, calmness, decisiveJudgment, lightBarrage, ancientRules]);

// 场景 1：妖灵之柱 vs 余光倾泻（拼输破坏当前骰 + 打断余光重投）
const res1 = resolveLorAction({
    round: 1,
    rng: new SeededRandom('lor-showcase-pillar-1'),
    attacker: makeActor('roland', '罗兰', { resource: 3, maxResource: 4 }),
    attackerSkill: lightBarrage,
    defender: makeActor('binah', '比纳'),
    defenderSkill: fairyPillar,
});
summarizeResult('2. 实战拼点 #1：余光倾泻 vs 妖灵之柱（破坏当前骰打断重投）', res1);

// 场景 2：火光一闪（手牌含同名书页 -> 弃至牌库底并吸骰连斩）
const res2 = resolveLorAction({
    round: 2,
    rng: new SeededRandom('lor-showcase-flash-2'),
    attacker: makeActor('xiao', '邵', {
        handPages: [structuredClone(flashClone)],
        deck: [],
        handCount: 1,
        deckCount: 4,
    }),
    attackerSkill: flashClone,
    defender: makeActor('guard', '都市收尾人'),
    defenderSkill: standardGuardCounter,
});
summarizeResult('3. 实战拼点 #2：火光一闪（同名弃置牌库底 + 吸骰二连斩）', res2);

// 场景 3：决意断罪 vs 平心静气（拼点胜利/失败破坏剩余骰子）
const res3 = resolveLorAction({
    round: 3,
    rng: new SeededRandom('lor-showcase-judgment-3'),
    attacker: makeActor('kali', '卡莉'),
    attackerSkill: decisiveJudgment,
    defender: makeActor('fixer', '四协收尾人', { handCount: 3, deckCount: 5 }),
    defenderSkill: calmness,
});
summarizeResult('4. 实战拼点 #3：决意断罪 vs 平心静气（破坏剩余骰子 / 0费抽弃）', res3);

// 场景 4：古老规则（0 骰纯效果页）仅施加反击保留，保护奥利维耶其他书页提供的待机反击骰连挡两波
const wave1 = resolveLorAction({
    round: 4,
    rng: new SeededRandom('lor-showcase-ancient-4a'),
    attacker: makeActor('thug_a', '来袭敌人A'),
    attackerSkill: waveAssault,
    defender: makeActor('oliver', '奥利维耶', {
        counterDice: [{ category: 'counter', dieType: 'slash', min: 6, max: 10 }],
    }),
    defenderSkill: ancientRules,
});
summarizeResult('5A. 实战拼点 #4-上：奥利维耶使用 0 骰古老规则（仅加效果）保护既有待机反击骰迎击敌人A', wave1);

const wave2 = resolveLorAction({
    round: 4,
    rng: new SeededRandom('lor-showcase-ancient-4b'),
    attacker: makeActor('thug_b', '补刀敌人B'),
    attackerSkill: waveAssault,
    defender: wave1.defender,
    defenderSkill: null,
});
summarizeResult('5B. 实战拼点 #4-下：保留待机反击骰继续迎击敌人B单方面攻击', wave2);
