# ST-TheCity-Combat Phase 3A 纯逻辑施工接口文档（装备书页 + 古老规则反击续航 + 末尾追加骰子 + LC 引擎修正器，供 GPT 实现）

> **分工边界**：本文档仅包含**纯 JavaScript 逻辑模块、预设、i18n 词典与单元测试**，**禁止修改任何 HTML/CSS 或 `ui/` 目录、`index.js` 等界面文件**。
> **工作目录**：`E:\VSCODE\amily\ST-TheCity-Combat`
> **运行环境**：Node.js 20+ ESM（`"type": "module"`）& SillyTavern 浏览器 ESM。
> **验证命令**：在 `ST-TheCity-Combat` 目录下运行 `npm test`（当前已有 167 个通过用例，禁止破坏任何现有测试）。

---

## 全局硬性约束（Guardrails）

1. **零外部依赖 & 纯 ESM**：不引入任何 npm 第三方包。
2. **禁止动态代码执行 & 禁止 `Math.random`**：所有随机过程必须走注入的确定性 `SeededRandom` 事务。
3. **100% 向后兼容**：既有 167 项测试、既有资产 JSON、既有世界书读写契约全部保持零回归通过。
4. **双语 i18n 同步对齐**：所有新增资产类型、积木 `op`、字段、选项必须在 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 中 100% 对称补齐（保证 `squad-and-i18n.test.mjs` 动态全量校验通过）。
5. **不修改 Amily2 仓 & 不碰 UI 文件**：禁止改动 `ST-Amily2-Chat-Optimisation-Dev` 及 `ST-TheCity-Combat/ui/*`、`assets/*`、`index.js`，保持 UTF-8 无 BOM 编码。

---

## 模块 1：装备书页（LoR 核心书页 `key_page_lor` & LC 人格 `identity_lc`）

### 1.1 `codex/block-schema.js` 扩展
在 `ASSET_KINDS` 中新增两种资产类型：
```js
KEY_PAGE_LOR: 'key_page_lor',
IDENTITY_LC: 'identity_lc',
```

#### A. LoR 核心书页 / 装备书页（`kind: 'key_page_lor'`）
`validateCodexAsset` 校验并返回：
- 复用基础元数据（`schemaVersion`, `kind`, `id`, `name`, `description`, `tags`, `author`, `version`, `license` 默认 `'CC-BY-NC-SA-4.0'`）
- `system: 'lor'`
- `cardRole`: `'player' | 'boss_gimmick'`（默认 `'player'`）
- `rpDescription`: 可选字符串（默认 `''`）
- `maxHp`: 正安全整数（默认 `80`，范围 `1..99999`）
- `maxStagger`: 正安全整数（默认 `40`，范围 `1..99999`）
- `maxLight`: 非负安全整数（默认 `3`，范围 `0..9`）
- `speedDice`: 非空数组（最多 6 颗），每项 `{ min: int >= 1, max: int >= min }`（默认 `[{ min: 2, max: 6 }]`）
- `hpResistances`: `{ slash, pierce, blunt }`（每项有限正数 `0.25..2.0`，默认均为 `1.0`）
- `staggerResistances`: `{ slash, pierce, blunt }`（同上，默认均为 `1.0`）
- `passiveCostLimit`: 非负安全整数（默认 `8`，用于原版被动归属点数上限）
- `passives`: 数组（最多 12 项），每项支持 `{ id, name, cost: int >= 0, effect?: ValidatedEffectAsset }`
- `exclusivePageIds`: `string[]`（默认 `[]`）
- `deckPageIds`: `string[]`（默认 `[]`）
- `lootTable`: 复用 `validateLootTable`（默认 `[]`，用于接待获胜掉落）

#### B. LC 人格卡（`kind: 'identity_lc'`）
`validateCodexAsset` 校验并返回：
- 复用基础元数据 + `system: 'lc'`、`cardRole`、`rpDescription`
- `maxHp`: 正安全整数（默认 `150`，范围 `1..99999`）
- `speedMin` / `speedMax`: 正安全整数（默认 `3` / `6`，`speedMax >= speedMin`）
- `defenseLevelOffset`: 安全整数（默认 `0`）
- `hpResistances`: `{ slash, pierce, blunt }`（每项 `0.25..2.0`，默认 `1.0`）
- `staggerThresholds`: 降序小数数组（如 `[0.7, 0.4, 0.2]`，每项 `0 < v < 1`，默认 `[0.7, 0.4]`）
- `skillSlots`: `{ skill1Id: string, skill2Id: string, skill3Id: string, defenseSkillId: string }`（允许空字符串）
- `combatPassives` / `supportPassives`: 数组，每项 `{ id, name, sinCondition?: { sin, mode: 'owned' | 'resonance', count }, effect?: ValidatedEffectAsset }`

### 1.2 配套支持
- `codex/worldinfo-adapter.js` 与 `codex/library-store.js`：支持将 `key_page_lor` / `identity_lc` 序列化存入世界书和玩家个人书页库（均走 `evaluateAssetPowerBudget` 校验，超模仍受郊区驱逐拦截）。
- `codex/power-budget.js`：为 `key_page_lor` 和 `identity_lc` 增加确定性强度分与都市七级灾害分级（基于血量/混乱上限、速度骰数量与上限、抗性优势、被动数量/效果分；`boss_gimmick` 同样豁免玩家低费预警，仍受郊区驱逐上限保护）。

---

## 模块 2：「古老规则」单体本幕反击续航机制

### 2.1 新增原子积木 `setCounterPersistence`（`codex/block-schema.js` + `codex/block-executor.js`）
- `op`: `'setCounterPersistence'`，`group`: `'dice'`
- 字段：`who`（严格单目标 select：`['self', 'target']`，默认 `'self'`；**明确限定单体角色，禁止群体**）
- 执行行为：
  - 在 `state.self`（或 `state.target`）上设置 `persistCounterDiceThisScene = true`，并在 `state.modifiers` 记录 `counterPersistenceGranted = true`；
  - 写入中文 `trace`（如 `${actor.name} 本幕获得「古老规则」：反击骰子不因破碎以外的效果消耗`）。

### 2.2 引擎层行为（`engine/modes/lor.js` + `engine/lor-mechanics.js`）
- 在 `resolveLorAction` 中：
  - 当某方角色 `persistCounterDiceThisScene === true` 时：
    1. **不因对方书页结束而消耗**：单次行动/对手书页结算完毕后，该角色待机队列 `counterDice` 中**未在拼点中破碎（即胜出或未参战）的反击骰子全部保留**在返回的 `nextAttacker.counterDice` / `nextDefender.counterDice` 中，供本幕后续下一张对自身发动的单方面攻击书页继续拼点；
    2. **不因 `destroyTargetNextDie` 等非破碎效果消耗**：若对手触发摧毁下颗骰子效果，且轮到的是处于 `persistCounterDiceThisScene === true` 保护下的待机反击骰，跳过摧毁（仅真实拼点输/平局破碎才会移除该反击骰）；
    3. 当 `persistCounterDiceThisScene !== true`（默认现行规则）时：参与了当前对手书页的反击骰在对手书页结束后按现行规则清空/消耗（兼容既有行为）。
- 在 `engine/lor-mechanics.js` 新增幕末清理函数：
  ```js
  export function onSceneEndCounterCleanup(actorState)
  // 幕末统一重置 persistCounterDiceThisScene = false 并清空 counterDice = []
  ```

### 2.3 内置预设 & 预算（`codex/presets.js` + `codex/power-budget.js`）
- `power-budget.js`：为 `setCounterPersistence` 赋予正向预算分（约 `+14` 分，使 2 费纯机制书页/装备页刚好落在合理 2 费区间）。
- `presets.js` 新增预设 `lor.page.ancient_rules`（**「古老规则」**，2 费 LoR 特殊书页，`onUse` 挂 `setCounterPersistence(self)` + 1 颗待机反击骰，含 RP 描写参考与 `CC-BY-NC-SA-4.0` 授权）。

---

## 模块 3：条件末尾追加骰子（`appendPageDie`）

### 3.1 新增原子积木 `appendPageDie`（`codex/block-schema.js` + `codex/block-executor.js`）
- `op`: `'appendPageDie'`，`group`: `'dice'`
- 字段：
  - `category`: select `['offense', 'defense', 'counter']`（默认 `'offense'`）
  - `dieType`: select `['slash', 'pierce', 'blunt', 'block', 'evade']`（默认 `'slash'`）
  - `min`: expr（默认 `'4'`）
  - `max`: expr（默认 `'8'`）
- 执行行为：
  - 钳制 `min >= 0`、`max >= min`，追加到 `state.modifiers.appendedPageDice`（单次执行/单场行动单方硬上限 **`MAX_APPENDED_PAGE_DICE = 8`**，追加出来的骰子默认 `hooks: {}` 不递归追加）。

### 3.2 `engine/modes/lor.js` 集成
- 每次投掷骰子并触发 `onClashWin` / `onClashLose` / `onClashDraw` / `onHit` / `onEvadeSuccess` / `onBlockSuccess` 时，确保 `eventPayload` 包含：
  `{ rolled, min, max, isMax: min < max && rolled === max, isMin: min < max && rolled === min, damage, staggerDamage }`
  （使工坊里可以直接用 `If: event.rolled >= 7` 或 `If: event.isMax == 1` 判断是否追加骰子）。
- 钩子执行完后，若 `modifiers.appendedPageDice.length > 0`：
  - 若 `category === 'counter'`，追加到角色 `counterDice` 待机队列；
  - 否则追加到本方**当前书页剩余骰子队列末尾**（受单方总追加上限 8 颗限制），并继续参与本行动后续拼点或单方面攻击。
- `power-budget.js`：为 `appendPageDie` 按追加骰子的期望值计分（受钩子可靠性权重缩放）。

---

## 模块 4：LC 引擎消费 Phase 2B 新修正器（`engine/modes/lc.js`）

保持原有 `resolveLcAction` 全部既有签名与 100% 测试兼容，同时扩展支持可选结构化 `skillBlocks` / `attackerSkill`（符合 `skill_lc` schema，含 `onBeforeAttack`、`onUse`、`onClashWin`、`onClashLose`、`coins[].onHit / onHeadsHit / onTailsHit`）：
- 在行动开始前执行 `onBeforeAttack` / `onUse`，消费输出的：
  - `basePowerDelta`（调整基础威力）
  - `coinPowerDelta`（调整硬币威力）
  - `clashPowerDelta`（仅在拼点对比阶段附加到拼点总值，不影响单方面伤害计算）
  - `damagePctDelta`（按 `1 + damagePctDelta / 100` 缩放最终伤害，下限钳制 `>= 0`）
  - `extraCoinReuses`（命中后额外重投当前硬币最多 `min(extraCoinReuses, 16)` 次，继续使用同一 `SeededRandom` 事务）
- 返回值新增 `hookTrace` 以便战报与测试核对；若未提供积木钩子，走原路径零性能/行为变化。

---

## 验收测试清单（新增 `tests/phase3a-equip-rules-lc.test.mjs`）

运行 `npm test` 必须满足：
1. 原有 **167 项测试全部保持通过（0 失败）**（含 `squad-and-i18n.test.mjs` 对所有新增资产类型、积木 `op`、字段、选项的双语 100% 对齐校验）。
2. **装备书页测试**：`key_page_lor` 与 `identity_lc` 校验、世界书往返、玩家书页库入库、都市七级灾害分级与 `boss_gimmick` 豁免。
3. **「古老规则」测试**：
   - 未开启时：反击骰在对手第一张书页结束后不保留跨页续航；
   - 开启 `setCounterPersistence(self)` 后：未破碎的反击骰跨过第一张对手书页保留下来，继续成功拦截本幕第二张单方面攻击书页，且免疫 `destroyTargetNextDie` 非破碎摧毁；拼输破碎时正常移除；调用 `onSceneEndCounterCleanup` 后幕末清空。
4. **条件末尾追加骰子测试**：
   - `onHit` / `onClashWin` 中用 `if (event.rolled >= 7)` + `appendPageDie`：投出 ≥ 7 时书页末尾成功追加新骰并立即参与后续结算造成额外伤害；投出 < 7 时不追加；验证单方最多追加 8 颗硬上限。
5. **LC 引擎修正器测试**：
   - `onBeforeAttack` 动态读取 `status(target, '流血')` 触发 `modifyCoinPower`、`modifyBasePower`、`modifyClashPower`、`modifyDamagePct` 与 `reuseCoin`，在 `resolveLcAction` 中确定性生效且同种子 100% 可复现。
