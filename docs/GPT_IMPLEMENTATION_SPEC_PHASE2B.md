# ST-TheCity-Combat Phase 2B 纯逻辑施工接口文档（原版 LoR / LC 书页与技能全量积木扩充，供 GPT 实现）

> **分工边界**：本文档仅包含**纯 JavaScript 逻辑模块、预设数据与单元测试**，**不要修改任何 HTML/CSS 或 `ui/designer.js` 等界面文件**（UI 面板后续由另一侧接入）。
> **工作目录**：`E:\VSCODE\amily\ST-TheCity-Combat`
> **运行环境**：Node.js 20+ ESM（`"type": "module"`）& SillyTavern 浏览器 ESM。
> **验证命令**：在 `ST-TheCity-Combat` 目录下运行 `npm test`（当前已有 117 个通过用例，禁止破坏任何现有测试）。

---

## 全局硬性约束（Guardrails）

1. **零外部依赖 & 纯 ESM**：不引入 npm 第三方包。
2. **禁止动态代码执行**：严禁 `eval` / `new Function`；安全表达式仅允许白名单函数与只读路径。
3. **100% 向后兼容**：所有既有资产 JSON、既有 117 项测试、既有积木 `op` 与字段保持完全兼容（新增字段均提供安全默认值）。
4. **不修改 Amily2 仓**：禁止改动 `ST-Amily2-Chat-Optimisation-Dev` 任何文件。
5. **保持 UTF-8 无 BOM 编码**。

---

## 改造目标文件清单

1. `codex/block-schema.js`（扩充原子积木目录、对象范围、书页关键字、骰子/硬币属性与校验）
2. `codex/block-executor.js`（扩充安全表达式字符串字面量与 `status`/`statusCount` 函数、新原子块执行逻辑、群体对象分发与新修正器）
3. `codex/power-budget.js`（为新增原子块、群体对象与 `immuneToPower` 补齐确定性强度预算计分）
4. `codex/presets.js`（补充原版机制代表性预设：充能消耗、弃牌联动、唯一/群辅、LC 震颤引爆/硬币威力成长）
5. `engine/modes/lor.js`（支持 `immuneToPower` 骰子免疫威力增减、`destroyTargetNextDie(count)`、`modifyDieBounds`、`modifyRemainingDicePower`、`addCounterDie` 与 `onOneSided` 钩子）
6. `tests/codex-vanilla-parity.test.mjs`（新增全套原版机制复刻验收测试）

---

## 1. 安全表达式扩充（`codex/block-executor.js`）

### 1.1 新增字符串字面量（仅限函数参数）
- 词法器支持单引号或双引号字符串字面量（如 `'流血'`、`"充能"`，不允许转义执行或任意对象下标访问），仅可作为白名单函数参数传入。

### 1.2 新增白名单只读函数
```js
// 读取指定对象某状态当前层数/强度（不存在返回 0）
// who 可为 'self' | 'target'（传字符串或标识 self / target 均兼容）
status(who, statusId)      // => number (>= 0)

// 读取指定对象某状态当前次数 (LC Count，不存在返回 0)
statusCount(who, statusId) // => number (>= 0)
```
示例必须支持：
- `status(self, '充能') >= 5`
- `min(3, floor(status(target, '流血') / 3))`
- `statusCount(target, '震颤') > 0`

### 1.3 新增常用只读上下文属性
在 `defaultActor()` 与执行上下文中支持（缺省安全返回 `0`）：
- `self.handCount`、`self.deckCount`、`self.discardCount`、`self.emotionLevel`、`self.isSingleton`（boolean → 0/1）、`self.staggered`（boolean → 0/1）
- `target.staggered`（boolean → 0/1）、`target.hp`、`target.maxHp`、`target.stagger`、`target.sp`、`target.resource`
- `event.damage`、`event.staggerDamage`、`event.rolled`

---

## 2. 群体对象范围扩充（`who` 字段）

所有作用于角色的原子块（`dealHpDamage`、`dealStaggerDamage`、`healHp`、`healStagger`、`modifySp`、`modifyResource`、`addShield`、`drawCards`、`applyStatus`、`consumeStatus`、`scaleStatus`、`triggerStatusNow`、`discardCards`）的 `who` 选项扩展为：
- `'self'`（自身）
- `'target'`（当前目标）
- `'all_allies'`（全体友方，含自身）
- `'all_enemies'`（全体敌方，含当前目标）
- `'lowest_hp_ally'`（当前存活且体力最低的友方）

执行器 `executeBlockList(blocks, initialContext)` 支持传入可选数组 `allies: Actor[]`、`enemies: Actor[]`：
- 当未传入 `allies` 时，`'all_allies'` / `'lowest_hp_ally'` 安全退化为 `[self]`（效果模式为 `[target]`）；
- 当未传入 `enemies` 时，`'all_enemies'` 安全退化为 `[target]`；
- 群体目标按顺序逐一应用并记录中文 `trace`。

---

## 3. 新增原子积木目录（`codex/block-schema.js` + `codex/block-executor.js`）

### 3.1 状态操控原语（group: `'status'`）
1. **`consumeStatus`（消耗指定状态层数）**
   - 字段：`who`（select）、`statusId`（text）、`amount`（expr，默认 `'1'`）、`consumeCount`（select: `'stacks'` | `'count'`，默认 `'stacks'`）
   - 行为：从目标对象的 `statuses[statusId]` 扣除 `min(当前值, amount)`，归零清理条目；将实际消耗量写入 `state.event.lastConsumed` 供后续积木引用。
2. **`scaleStatus`（按比例缩放指定状态）**
   - 字段：`who`（select）、`statusId`（text）、`mul`（number，默认 `2`）、`div`（number，默认 `1`）、`round`（select: `'ceil'` | `'floor'` | `'round'`，默认 `'floor'`）、`field`（select: `'stacks'` | `'count'`，默认 `'stacks'`）
   - 行为：对目标对象指定状态执行比例缩放（如流血/烧伤翻倍 `2/1` 或减半 `1/2`）。
3. **`triggerStatusNow`（立即结算 / 引爆指定状态）**
   - 字段：`who`（select）、`statusId`（text）、`times`（expr，默认 `'1'`，受 `BLOCK_LIMITS.maxLoopIterations` 限制）
   - 行为：记录到 `state.triggeredStatuses.push({ who, actorName, statusId, times })`；若 `initialContext.statusDefinitions?.[statusId]` 存在（标准 `effect` 资产），则通过 `executeBlockList` 安全触发其 `execute` / `setup.onRoundEnd` 逻辑；若未提供定义，则作为声明式引爆事件记录在 `state.triggeredStatuses` 和 `trace` 中（方便震颤引爆 / 沉沦泛滥结算）。

### 3.2 手牌与弃牌原语（group: `'character'`）
4. **`discardCards`（丢弃手牌）**
   - 字段：`who`（select）、`amount`（expr，默认 `'1'`）、`strategy`（select: `'random'` | `'lowest_cost'` | `'highest_cost'`，默认 `'lowest_cost'`）
   - 行为：扣减 `actor.handCount = Math.max(0, actor.handCount - actual)`，累加 `actor.cardsDiscarded += actual`，并记录 `state.discardRequests.push(...)`。

### 3.3 LoR 骰子特化原语（group: `'dice'`）
5. **`modifyDieBounds`（修正当前骰子上下限）**
   - 字段：`minDelta`（expr，默认 `'0'`）、`maxDelta`（expr，默认 `'2'`）
   - 行为：累加到 `state.modifiers.minDelta` 与 `state.modifiers.maxDelta`。
6. **`modifyAllDicePower`（修正本页所有骰子威力）**
   - 字段：`amount`（expr，默认 `'1'`）
   - 行为：累加到 `state.modifiers.allDicePowerDelta`。
7. **`modifyRemainingDicePower`（修正后续所有骰子威力）**
   - 字段：`amount`（expr，默认 `'1'`）
   - 行为：累加到 `state.modifiers.remainingDicePowerDelta`。
8. **`destroyTargetNextDie`（扩展现有块，保持向后兼容）**
   - 新增可选字段：`count`（expr，默认 `'1'`）
   - 行为：设置 `state.modifiers.destroyTargetNextDie = true` 且累加 `state.modifiers.destroyTargetDiceCount += count`（老 JSON 无 `count` 字段时默认按 `1` 处理）。
9. **`addCounterDie`（追加待机反击骰子）**
   - 字段：`dieType`（select: `'slash'` | `'pierce'` | `'blunt'` | `'block'` | `'evade'`，默认 `'slash'`）、`min`（expr，默认 `'4'`）、`max`（expr，默认 `'8'`）
   - 行为：向 `state.modifiers.addedCounterDice` 追加 `{ category: 'counter', dieType, min, max, reusable: true }`。

### 3.4 LC 技能特化原语（group: `'dice'`）
10. **`modifyBasePower`（修正基础威力）**
    - 字段：`amount`（expr，默认 `'1'`）→ 累加 `state.modifiers.basePowerDelta`。
11. **`modifyCoinPower`（修正硬币威力）**
    - 字段：`amount`（expr，默认 `'1'`）→ 累加 `state.modifiers.coinPowerDelta`。
12. **`modifyClashPower`（修正拼点威力）**
    - 字段：`amount`（expr，默认 `'1'`）→ 累加 `state.modifiers.clashPowerDelta`。
13. **`modifyDamagePct`（修正伤害百分比）**
    - 字段：`percent`（expr，默认 `'20'`，可正可负）→ 累加 `state.modifiers.damagePctDelta`。
14. **`reuseCoin`（硬币再投）**
    - 字段：`times`（expr，默认 `'1'`）→ 累加 `state.modifiers.extraCoinReuses`（上限 `BLOCK_LIMITS.maxLoopIterations`）。

---

## 4. 书页与骰子 Schema 扩充（`codex/block-schema.js`）

### 4.1 LoR 书页 (`skill_lor`) 新增可选字段
- `keywords: string[]`（默认 `[]`，白名单：`'exhaust'` 一次性消耗、`'fleeting'` 虚无、`'retain'` 保留、`'singleton'` 唯一）
- `costModifierExpr: string`（默认 `''`，可选动态减费表达式，如 `'-min(2, floor(status(self, \'充能\') / 5))'`）
- 新增书页级钩子：`onDiscard: Block[]`（被丢弃时生效）、`onOneSided: Block[]`（单方面攻击时生效）
- 骰子对象新增可选字段：
  - `immuneToPower: boolean`（默认 `false`：本骰不受威力增减影响）
  - `hooks` 新增可选 `'onClashDraw'`（平局时）

### 4.2 LC 技能 (`skill_lc`) 新增可选字段
- `keywords: string[]`（默认 `[]`）
- 新增技能级钩子：`onBeforeAttack: Block[]`（攻击前生效，用于计算动态基础/硬币/拼点威力加成）

### 4.3 `engine/modes/lor.js` 集成要求
- 若某颗 LoR 骰子 `immuneToPower === true`：忽略 `powerDelta`、`nextDiePowerDelta`、`allDicePowerDelta`、`remainingDicePowerDelta`（仍保留 `minDelta`/`maxDelta` 显式改上下限与基础骰值）。
- 支持 `destroyTargetDiceCount` 连续摧毁对手接下来 N 颗骰子。
- 支持 `modifyDieBounds`（钳制 `min >= 0`、`max >= min`）与 `allDicePowerDelta` / `remainingDicePowerDelta` 向后续骰子传播。
- 单方面攻击（无对手对应防御/进攻骰）时触发书页 `onOneSided` 钩子。
- 骰子命中后调用 `onHit` 时，向 `eventPayload` 传入 `{ damage, staggerDamage, rolled }`，使「恢复等同本次伤害 50% 体力」等吸血积木可直接工作。

---

## 5. 强度预算适配（`codex/power-budget.js`）

- 为新增原子块补齐确定性计分（`consumeStatus` 消耗自身状态给合理折抵，`scaleStatus` / `triggerStatusNow` / `addCounterDie` / `modifyBasePower` / `modifyCoinPower` / `modifyClashPower` / `modifyDamagePct` / `reuseCoin` / `modifyAllDicePower` / `modifyDieBounds` 计入正向强度分；`who` 为 `all_allies` / `all_enemies` 时乘以 `1.6` 群体权重）。
- `immuneToPower: true` 的骰子增加少量稳定权重（×1.1）；`keywords` 含 `'exhaust'`（一次性消耗）给予 `0.85` 费用折抵系数。

---

## 6. 验收测试清单（`tests/codex-vanilla-parity.test.mjs`）

GPT 实现完成后运行 `npm test`，必须满足：
1. 原有 **117 项测试全部保持通过（0 失败）**。
2. 新增测试至少覆盖以下原版经典机制复刻：
   - **食指·唯一书页**：`self.isSingleton == 1` 时 `modifyAllDicePower(+2)` + `drawCards(1)`，非唯一时不触发。
   - **W 社·充能消耗**：`if status(self, '充能') >= 5` → `consumeStatus(self, '充能', 5)` + `modifyDieBounds(0, 6)` + `modifyDamagePct(30)`。
   - **臼齿·弃牌联动**：`discardCards(self, 1, 'lowest_cost')` 减少 `handCount` 并支持 `onDiscard` 钩子回光芒/抽牌。
   - **群体辅助**：`who: 'all_allies'` 下一幕全体施加 2 层强壮、`who: 'lowest_hp_ally'` 精准治疗体力最低友方。
   - **状态翻倍与引爆**：`scaleStatus` 使流血翻倍；`triggerStatusNow` 立即触发内置 `lor.status.burn` 或记录 LC 震颤引爆事件。
   - **不受威力影响 & 多骰摧毁 & 吸血**：`resolveLorAction` 中验证 `immuneToPower: true` 屏蔽威力修正、`destroyTargetNextDie(count: 2)` 连续摧毁两颗敌方骰子、`onHit` 通过 `event.damage` 恢复 50% 体力。
   - **LC 硬币威力成长 & 再投**：`modifyCoinPower("min(3, floor(status(target, '流血') / 3))")` + `reuseCoin(1)` 正确计入 `modifiers`。
   - **安全表达式红线**：字符串参数无法访问 `__proto__` / 注入代码，非法函数与非法属性继续 fail-closed。
