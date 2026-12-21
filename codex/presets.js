/**
 * Built-in LoR & LC presets showcasing the atomic + control-flow block language.
 */

import { ASSET_KINDS, CODEX_SCHEMA_VERSION } from './block-schema.js';

export const BUILTIN_CODEX_PRESETS = Object.freeze([
    {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.EFFECT,
        id: 'lor.status.bleed',
        name: '流血 (LoR)',
        system: 'lor',
        stackMode: 'stacks',
        description: '每次投掷进攻骰子时，受到等同于流血层数的体力伤害，并将层数降低至 2/3（向上取整）。',
        tags: ['LoR', '异常状态', '流血'],
        author: 'System',
        version: '1.0.0',
        setup: {},
        trigger: {
            event: 'onRollOffenseDie',
            condition: 'self.stacks > 0',
        },
        execute: [
            { op: 'dealHpDamage', who: 'target', amount: 'self.stacks', damageType: 'status' },
            { op: 'scaleSelfStacks', mul: 2, div: 3, round: 'ceil' },
        ],
    },
    {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.EFFECT,
        id: 'lor.status.burn',
        name: '烧伤 (LoR)',
        system: 'lor',
        stackMode: 'stacks',
        description: '每一幕结束时，受到等同于烧伤层数的体力伤害，并将层数降低至 2/3（向下取整）。',
        tags: ['LoR', '异常状态', '烧伤'],
        author: 'System',
        version: '1.0.0',
        setup: {
            onRoundEnd: [
                { op: 'dealHpDamage', who: 'target', amount: 'self.stacks', damageType: 'status' },
                { op: 'scaleSelfStacks', mul: 2, div: 3, round: 'floor' },
            ],
        },
        trigger: null,
        execute: [],
    },
    {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.EFFECT,
        id: 'lc.status.bleed',
        name: '流血 (LC)',
        system: 'lc',
        stackMode: 'potency_count',
        description: '每次投掷硬币时，受到等同于流血强度的伤害，并使流血次数 -1。',
        tags: ['LC', '异常状态', '流血'],
        author: 'System',
        version: '1.0.0',
        setup: {},
        trigger: {
            event: 'onCoinFlip',
            condition: 'self.stacks > 0 && self.count > 0',
        },
        execute: [
            { op: 'dealHpDamage', who: 'target', amount: 'self.stacks', damageType: 'status' },
            { op: 'addSelfCount', amount: '-1' },
        ],
    },
    {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.SKILL_LOR,
        id: 'lor.page.light_barrage',
        name: '余光倾泻 (LoR 示例书页)',
        system: 'lor',
        cost: 2,
        range: 'melee',
        description: '展示条件循环（消耗剩余光芒重投并加威力）、下一幕施加状态、闪避与反击骰子。',
        rpDescription: '将残余的光芒悉数灌注于剑锋之上，在疾风暴雨般的连斩后借势侧身回撤，并在敌人露出破绽时以短刺反击。',
        tags: ['LoR', '战斗书页', '循环示例'],
        author: 'System',
        version: '1.0.0',
        onUse: [
            { op: 'drawCards', who: 'self', amount: '1' },
        ],
        onCombatStart: [],
        dice: [
            {
                category: 'offense',
                dieType: 'slash',
                min: 4,
                max: 8,
                reusable: false,
                rpDescription: '倾泻光芒的连续横斩，每消耗一缕余光便再添一记重劈。',
                hooks: {
                    onRoll: [
                        {
                            op: 'while',
                            condition: 'self.resource >= 1',
                            maxIterations: 5,
                            body: [
                                { op: 'modifyResource', who: 'self', amount: '-1' },
                                { op: 'modifyPower', amount: '1' },
                                { op: 'rerollCurrentDie', times: '1' },
                            ],
                        },
                    ],
                    onHit: [
                        { op: 'dealStaggerDamage', who: 'target', amount: '3' },
                        { op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: '流血', stacks: '2', count: '0' },
                    ],
                },
            },
            {
                category: 'defense',
                dieType: 'evade',
                min: 4,
                max: 9,
                reusable: true,
                hooks: {
                    onEvadeSuccess: [
                        { op: 'healStagger', who: 'self', amount: '4' },
                    ],
                },
            },
            {
                category: 'counter',
                dieType: 'pierce',
                min: 5,
                max: 8,
                reusable: true,
                hooks: {
                    onClashWin: [
                        { op: 'applyStatus', who: 'target', timing: 'next_scene', statusId: '虚弱', stacks: '1', count: '0' },
                    ],
                },
            },
        ],
    },
    {
        schemaVersion: CODEX_SCHEMA_VERSION,
        kind: ASSET_KINDS.SKILL_LC,
        id: 'lc.skill.crimson_slash',
        name: '血色断斩 (LC 示例技能)',
        system: 'lc',
        basePower: 5,
        coinPower: 4,
        offenseLevelOffset: 2,
        sinAffinity: 'wrath',
        damageType: 'slash',
        attackWeight: 1,
        description: '两枚硬币，拼点胜利恢复理智，第二枚不可摧毁硬币命中时施加流血强度与次数。',
        rpDescription: '踏步挥出两段猩红弧斩，即便受阻仍以不可阻挡的惯性劈开护甲并撕裂伤口。',
        tags: ['LC', '技能', '流血'],
        author: 'System',
        version: '1.0.0',
        onUse: [],
        onClashWin: [
            { op: 'modifySp', who: 'self', amount: '5' },
        ],
        onClashLose: [],
        coins: [
            {
                coinKind: 'normal',
                onHit: [
                    { op: 'applyStatus', who: 'target', timing: 'this_scene', statusId: '流血', stacks: '2', count: '1' },
                ],
                onHeadsHit: [],
                onTailsHit: [],
            },
            {
                coinKind: 'unbreakable',
                onHit: [
                    { op: 'applyStatus', who: 'target', timing: 'this_scene', statusId: '流血', stacks: '3', count: '2' },
                ],
                onHeadsHit: [
                    { op: 'dealHpDamage', who: 'target', amount: '4', damageType: 'slash' },
                ],
                onTailsHit: [],
            },
        ],
    },
    {
        kind: ASSET_KINDS.SKILL_LOR, id: 'lor.page.singleton_support', name: '唯一指令（机制示例）',
        author: 'System', description: '食指式唯一条件：牌组唯一时本页全骰加威力并抽牌。',
        cost: 2, keywords: ['singleton'],
        onUse: [{ op: 'if', condition: 'self.isSingleton == 1', body: [
            { op: 'modifyAllDicePower', amount: '2' }, { op: 'drawCards', who: 'self', amount: '1' },
        ] }],
        dice: [{ category: 'offense', dieType: 'pierce', min: 3, max: 6 },
            { category: 'offense', dieType: 'slash', min: 3, max: 5 }],
    },
    {
        kind: ASSET_KINDS.SKILL_LOR, id: 'lor.page.charge_release', name: '充能释放（机制示例）',
        author: 'System', description: 'W 社式消耗 5 充能，提高骰子上限并增加伤害。', cost: 3,
        costModifierExpr: "-min(2, floor(status(self, '充能') / 5))",
        dice: [{ category: 'offense', dieType: 'slash', min: 4, max: 8, hooks: { onRoll: [
            { op: 'if', condition: "status(self, '充能') >= 5", body: [
                { op: 'consumeStatus', who: 'self', statusId: '充能', amount: '5' },
                { op: 'modifyDieBounds', minDelta: '0', maxDelta: '6' },
                { op: 'modifyDamagePct', percent: '30' },
            ] },
        ] } }],
    },
    {
        kind: ASSET_KINDS.SKILL_LOR, id: 'lor.page.discard_cycle', name: '弃牌循环（机制示例）',
        author: 'System', description: '臼齿式弃牌请求；本页被弃时回光并抽牌。', cost: 1, keywords: ['retain'],
        onUse: [{ op: 'discardCards', who: 'self', amount: '1', strategy: 'lowest_cost' }],
        onDiscard: [{ op: 'modifyResource', who: 'self', amount: '1' }, { op: 'drawCards', who: 'self', amount: '1' }],
        dice: [{ category: 'offense', dieType: 'blunt', min: 3, max: 6 }],
    },
    {
        kind: ASSET_KINDS.SKILL_LOR, id: 'lor.page.team_support', name: '群体支援（机制示例）',
        author: 'System', description: '全体友方下一幕获得强壮，治疗当前存活且体力最低的友方。', cost: 2,
        keywords: ['exhaust'], onUse: [
            { op: 'applyStatus', who: 'all_allies', timing: 'next_scene', statusId: '强壮', stacks: '2' },
            { op: 'healHp', who: 'lowest_hp_ally', amount: '5' },
        ], dice: [{ category: 'defense', dieType: 'block', min: 3, max: 7 }],
    },
    {
        kind: ASSET_KINDS.SKILL_LC, id: 'lc.skill.tremor_growth', name: '震颤引爆与硬币成长（机制示例）',
        author: 'System', description: '按目标流血强度增加硬币威力，追加一次再投，并声明震颤引爆。',
        basePower: 4, coinPower: 3, keywords: [], onBeforeAttack: [
            { op: 'modifyBasePower', amount: '1' },
            { op: 'modifyCoinPower', amount: "min(3, floor(status(target, '流血') / 3))" },
            { op: 'modifyClashPower', amount: '1' }, { op: 'reuseCoin', times: '1' },
        ], coins: [{ coinKind: 'normal', onHit: [{ op: 'if', condition: "statusCount(target, '震颤') > 0", body: [
            { op: 'triggerStatusNow', who: 'target', statusId: '震颤', times: '1' },
        ] }] }],
    },
    {
        kind: ASSET_KINDS.SKILL_LOR, id: 'lor.page.ancient_rules', name: '古老规则',
        system: 'lor', cost: 2, keywords: ['equip'], cardRole: 'player', author: 'System', version: '1.0.0', license: 'CC-BY-NC-SA-4.0',
        description: '本幕反击骰不因书页结束或非破碎摧毁而消耗；拼点输或平局时仍然破碎。',
        rpDescription: '将呼吸与步伐锁定在古老的节律中。每一次成功架开来袭的兵刃，都为下一次反击留下余力。',
        onUse: [{ op: 'setCounterPersistence', who: 'self' }], dice: [],
    },
    {
        kind: ASSET_KINDS.KEY_PAGE_LOR, id: 'lor.key_page.fixer_demo', name: '协会收尾人核心书页（示例）',
        system: 'lor', cardRole: 'player', author: 'System', version: '1.0.0', license: 'CC-BY-NC-SA-4.0',
        description: '均衡的 2 速度骰核心书页示例，自带 4 点光芒上限与示例牌组列表。',
        rpDescription: '身着深灰风衣的直属收尾人，动作干练利落，擅长以稳健步伐掌控节奏。',
        level: 20,
        maxHp: 86,
        maxStagger: 44,
        maxLight: 4,
        speedDice: [{ min: 3, max: 6 }, { min: 4, max: 7 }],
        hpResistances: { slash: 1, pierce: 0.75, blunt: 1 },
        staggerResistances: { slash: 1, pierce: 1, blunt: 0.75 },
        passiveCostLimit: 8,
        passives: [],
        exclusivePageIds: [],
        deckPageIds: ['lor.page.light_barrage', 'lor.page.singleton_support', 'lor.page.ancient_rules'],
    },
    {
        kind: ASSET_KINDS.IDENTITY_LC, id: 'lc.identity.sinner_demo', name: '都市剑客 示范人格（示例）',
        system: 'lc', cardRole: 'player', author: 'System', version: '1.0.0', license: 'CC-BY-NC-SA-4.0',
        description: '标准 3~6 速度、双混乱阈值与技能槽绑定的 LC 人格示例。',
        rpDescription: '紧握泛红长刃的战斗人格，越战越勇，善于借拼点压制撕开防线。',
        level: 25,
        maxHp: 155,
        speedMin: 3,
        speedMax: 6,
        defenseLevelOffset: 1,
        staggerThresholds: [0.7, 0.4],
        hpResistances: { slash: 0.75, pierce: 1, blunt: 1.5 },
        skillSlots: {
            skill1Id: 'lc.skill.crimson_slash',
            skill2Id: 'lc.skill.tremor_growth',
            skill3Id: 'lc.skill.crimson_slash',
            defenseSkillId: '',
        },
        combatPassives: [],
        supportPassives: [],
    },
]);
