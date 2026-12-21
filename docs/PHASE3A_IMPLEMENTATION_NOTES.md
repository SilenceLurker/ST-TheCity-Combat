# Phase 3A 纯逻辑实现与接入说明

对应 `GPT_IMPLEMENTATION_SPEC_PHASE3A.md`。仅涉及逻辑、预设、词典、测试及本说明；未修改 `ui/`、`assets/`、根目录 `index.js` 或 Amily2 仓库。

## 装备资产

新增 `ASSET_KINDS.KEY_PAGE_LOR` / `IDENTITY_LC`。核心书页与人格按规范校验基础元数据、体力/混乱/光芒、速度、抗性、被动、专属/牌组引用、技能槽和罪孽条件；嵌入的被动只能是经过校验的 `effect` 资产。

- LoR 默认 80 HP / 40 混乱 / 3 光芒、1 颗 2..6 速度骰、归属点数上限 8。速度骰最多 6 颗，被动最多 12 项。
- LC 默认 150 HP、3..6 速度、混乱阈值 `[0.7, 0.4]`。显式阈值必须严格降序；技能槽允许空字符串。
- 所有抗性缺省为 1，显式值限定在 0.25..2。体力及混乱上限限定为 1..99999。
- `passiveCostLimit` 与被动 `cost` 是结构化归属数据；本阶段不执行装备选择或归属操作，也不根据人物描述推算数值。

世界书适配器和玩家库原本使用统一 `validateCodexAsset` 路径，因此无需增加分支即可存储两类新资产。新增测试已通过注入 provider 验证读写、禁用自动注入、ID 去重、预算筛选及拒收超模装备。

装备预算使用确定性静态公式：体力/混乱上限、速度骰数量与速度范围、光芒上限、抗性优势、被动数量及嵌入效果分共同计分。继续使用都市七级和玩家 500 / Boss 3000 的郊区驱逐阈值。装备不消耗书页光芒，因此 `suggestedCost` 为 0；Boss 标记保留机制说明，不产生玩家低费预警。该预算是资产平衡启发式，不宣称复刻官方装备评分。

## 古老规则与反击队列

`setCounterPersistence` 严格只接受 `who: 'self' | 'target'`，设置角色 `persistCounterDiceThisScene = true`，并返回 `modifiers.counterPersistenceGranted`。该块基础预算为 +28，作为整幕规则变动，威胁等级至少为都市之星。

内置 `lor.page.ancient_rules` 为 2 费回合装备卡（`equip`），包含 RP 描写与默认 CC BY-NC-SA 授权。使用时只改变本幕反击骰的消耗规则，反击骰需由其他来源提供。该预设的推荐费用为 2。

待机反击骰在当前书页缺少对应普通骰时继续参与来袭骰的拼点：

- 默认规则：参与过本次行动且未破碎的反击骰在行动结束时消耗；未参战的队列项仍保留。
- 古老规则：胜出或未参战的反击骰保留到本幕后续行动；非破碎摧毁请求消耗其摧毁次数，但不移除、跳过该反击骰。
- 双方实际拼点时，反击骰失败或平局仍会破碎，不受古老规则保护。

宿主在幕末调用 `onSceneEndCounterCleanup(actorState)`，获得清空 `counterDice` 且将保护标记重置为 false 的新快照。行动中不会擅自按时间或书页数量判断幕末。该函数与混乱恢复函数相互独立。

## 末尾追加骰子

`MAX_APPENDED_PAGE_DICE = 8` 从 schema 及执行器导出。`appendPageDie` 支持 offense / defense / counter 三类及五种骰型，显式上下限钳制为 `min >= 0`、`max >= min`。

- 单次执行（包括嵌套状态执行）至多生成 8 颗；超过时记录封顶 trace。
- 同一行动每方所有钩子累计至多接收 8 颗追加骰，包含追加的待机反击骰。
- 普通进攻/防御骰加入本方书页队尾；反击骰进入待机队列。追加骰的 `hooks` 始终为空，避免继承来源骰钩子而递归生成。
- 结算循环读取动态队列长度，所以新骰在本次行动内继续拼点或单方面攻击。

拼点胜/负/平局、命中、格挡/闪避成功钩子都收到自身骰子的：

```js
{ rolled, min, max, isMax, isMin, damage, staggerDamage }
```

`rolled` 是威力修正前、显式上下限修改后的最终原始骰点；固定值骰不同时算最大/最小极值。伤害尚未发生的拼点钩子使用 `damage: 0, staggerDamage: 0`；命中/防御成功钩子获得相应结算值。下一骰修正、情感币和混乱规则继续沿用既有逻辑。

## LC 积木接入

`resolveLcAction` 兼容原有公式输入，同时接受：

```js
resolveLcAction({
    round, attacker, defender, rng,
    attackerSkill: structuredSkillLc,
    defenderSkill: structuredDefenseSkillLc,
});

resolveLcAction({
    round, attacker, defender, rng,
    attackerSkill: legacyFormulaSkill,
    skillBlocks: { attacker: skillLcOrHookPacket, defender: optionalDefensePacket },
});
```

直接的 `skillBlocks` 资产/钩子包作用于 attacker；直接传积木数组等价于 attacker 的 `onBeforeAttack`。公式技能也可直接携带新钩子。结构化普通、负威力与不可摧毁硬币转换为既有累加算法，保留 R 破币 / SP / S 逐击结算规则。

新增内部 `engine/lc-block-runtime.js` 负责积木上下文、修正器、状态回写和伤害累计。没有非空积木钩子的技能继续使用原结算路径，不执行积木执行器；返回新增 `hookTrace: []`。带钩子的路径要求真实 `SeededRandom` 事务，旧无钩子路径仍支持既有测试中的确定性替身。

执行时序与消费规则：

1. `onUse`、`onBeforeAttack` 在 R 阶段之前依次执行。
2. 基础威力和硬币威力修正进入 R / S；`clashPowerDelta` 仅进入 R 对比，不进入 S 伤害。
3. 真实拼点结束并按原规则结算 SP 后，各执行一次胜者 `onClashWin` / 败者 `onClashLose`。单方面攻击不产生拼点胜负钩子。
4. S 阶段每枚硬币命中后执行 `onHit`，再按实际面执行 `onHeadsHit` / `onTailsHit`。积木对体力、SP、状态及资源的修改回写到结果角色，伤害块计入总伤害。
5. `damagePctDelta` 在原有等级伤害换算之后缩放，结果向下取整且不小于 0。
6. `extraCoinReuses` 每枚硬币至多额外重投 16 次；再投经过同一 RNG，继续触发命中钩子。当前硬币再投替换本枚硬币贡献，不重复累加本枚贡献；下一枚硬币使用最终锁定的前缀贡献。角色退场后停止追加命中。

`hookTrace` 提供 side、hookName、硬币索引/命中数据及积木 trace。原 `spDelta` 继续表示规则驱动的拼点 SP 结算；显式积木 SP 变化体现在角色快照和钩子记录中。

既有乘算技能仍受原规则配置控制；乘算技能的积木结算没有混入累加算法，明确拒绝不支持的组合。罪孽资源、装备实际穿戴和回合调度器的功能开关不在本次纯逻辑接口内。

## i18n 与验收

双语词典同步增加装备资产、装备字段、两种新积木和类别选项；动态目录完整性测试继续覆盖全部资产类型、op、字段与 select 选项。

2026-12-10 执行 `npm test`：共 195 项，193 项通过、0 失败，保留原有 2 项 TODO。新增 `tests/phase3a-equip-rules-lc.test.mjs` 的 26 项通过，既有 167 项继续通过。

按新规范调整了旧反击测试中“未受保护的胜出反击骰跨页保留”的断言，并在原随机对象完整性测试中加入严格单体积木的例外。其余原有验证保持通过。测试包括装备往返/拒收、全部七级分级、古老规则跨页与破碎、幕末清理、末尾条件追加和上限、LC 结构化技能/钩子/再投/负硬币/不可摧毁硬币、同种子重放与失败回滚。

浏览器 UI 与 SillyTavern 实机验收尚未执行。
