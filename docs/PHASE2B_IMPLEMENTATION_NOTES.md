# Phase 2B 纯逻辑实现与接入说明

对应 `GPT_IMPLEMENTATION_SPEC_PHASE2B.md`。仅修改逻辑、预设、测试和本说明；未修改 UI、HTML/CSS 或 Amily2 仓库。

## 已实现接口

- `block-schema.js`：新增 13 个原子块、原有摧毁块的 `count`、五种对象范围、LoR 关键字/动态费用表达式/弃牌及单方面钩子/威力免疫/平局钩子，以及 LC `onBeforeAttack`。旧资产缺省值保持可用。
- `block-executor.js`：支持只作为函数参数的单双引号字符串、`status` / `statusCount`、新增只读上下文、群体分发、状态消耗/缩放/立即触发、弃牌请求和新增骰子/硬币修正器。
- `power-budget.js`：新增块与新钩子计分、群体 ×1.6、威力免疫骰主体 ×1.1、一次性消耗 ×0.85；仍为确定性静态预算，不按剧情推算强弱。
- `presets.js`：新增唯一指令、充能释放、弃牌循环、群体支援、震颤引爆与硬币成长五个机制示例。它们用于展示积木表达能力，不声明数值逐项对应某张官方卡。
- `engine/modes/lor.js`：接入威力免疫、连续摧毁、上下限修正、本页/后续威力、伤害百分比、单方面与平局钩子、待机反击骰及完整命中事件。`lor-mechanics.js` 同步接受 `onClashDraw`。

## 表达式与执行边界

字符串只能直接出现在白名单函数参数中；数学函数继续只收数字。字符串不支持反斜杠转义、对象下标或脚本片段。`status(self, '充能')` 和 `status('self', '充能')` 等价；状态不存在时返回 0。查询只访问自有数据属性，拒绝访问器、原型相关键和非白名单函数。

`allies` / `enemies` 的执行结果位于 `state.allies` / `state.enemies`。组内按传入顺序执行，按对象引用或显式 `id` 去重，并补入自身/当前目标。原始输入不被修改。最低体力友方使用当前 HP 的绝对值，只考虑 `hp > 0` 的对象，同血量按输入顺序选择。未提供数组时按规范退化为单个对象。

群体分发的每个对象、控制流和嵌套状态触发共用 `maxTotalSteps`，不能通过嵌套触发重置执行上限。硬币再投累计最多 16 次，新增反击骰队列最多 16 颗。

## 弃牌与状态触发

`discardCards` 只根据给定手牌数量扣减，并返回 `state.discardRequests`，不凭空选择具体卡牌。请求包含 `{ who, actorName, amount, strategy }`。`random` 也是请求策略，此层不调用 `Math.random`。

宿主确定实际弃掉的书页后，将其 `onDiscard` 交给 `executeBlockList` 执行，可以回光芒、抽牌。不能因为当前使用的书页要求弃掉其他牌，就自动执行当前页自己的 `onDiscard`。抽牌同步增加 `handCount`，减少 `deckCount`（下限 0），保留原有 `cardsDrawn` 统计。

`triggerStatusNow` 始终记录 `{ who, actorName, statusId, times }`。若注入 `statusDefinitions[statusId]`，验证为 `effect` 资产后执行非空 `execute`，否则执行 `setup.onRoundEnd`；每次使用最新状态层数。未提供定义时仅声明引爆事件，宿主后续结算震颤/沉沦等专属规则。此层不推算未定义状态的伤害公式。

## LoR 修正器时序

`modifyAllDicePower` 对当前及后续骰生效；`modifyRemainingDicePower` 在骰子的 `onRoll` 中执行时仅影响后续骰。`modifyNextDiePower` 的修正被下一颗实际投掷的骰消耗。摧毁不消耗 RNG，也不消耗被跳过骰所等待的下一骰威力。

书页级 `modifyDieBounds` 等待下一颗骰，骰子 `onRoll` 的修改作用于当前骰；上下限钳制为 `min >= 0`、`max >= min`。威力免疫骰保留显式上下限修改和原始点数，忽略威力修正（含角色基础加减值与等级优势）；伤害百分比仍单独生效。

`onOneSided` 在一张书页首次出现无对应对手骰时执行一次，包含部分拼点后剩余骰单方面攻击的情况。`onRoll` 导致对方行动取消时也会在原始骰投掷前执行该钩子。`onClashDraw` 仅在双方实际投骰并平局时执行。

`addCounterDie` 追加到角色 `counterDice` 待机队列；当书页骰耗尽、对方仍有对应骰时参与后续拼点。胜出保留，失败/平局或被摧毁时移除。它不扩展完整的回合调度规则，也不构建额外的自动行动轮次。

`onHit` 的 `event.damage` 是抗性及百分比调整后的本次伤害值，`event.staggerDamage` 为本次实际混乱损失，`event.rolled` 为最终原始骰点。新增机制继续使用原有 RNG 事务，失败不提交游标，也不修改输入角色。

## 宿主后续接入

LC 新块在执行器中输出 `basePowerDelta`、`coinPowerDelta`、`clashPowerDelta`、`damagePctDelta`、`extraCoinReuses`；本次按规范未修改 `engine/modes/lc.js`，其完整行动结算消费这些修正器需要后续接入。`costModifierExpr`、`keywords` 和 `onDiscard` 已完成 schema 与安全执行支持；动态费用扣除、真实手牌选择与关键字生命周期由宿主管理。

浏览器界面和 SillyTavern 实机验收不在此次纯逻辑修改内。

## 验证

2026-12-09：`npm test` 共 143 项，141 项通过、0 失败，保留原有 2 项 TODO。原有 117 项全部通过，新增 `tests/codex-vanilla-parity.test.mjs` 的 24 项通过。覆盖规范中的八类机制验收及状态递归上限、群体身份去重、钩子时序、反击队列和 RNG 回滚。
