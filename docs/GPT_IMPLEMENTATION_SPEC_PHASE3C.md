# GPT 纯逻辑实现规范（Phase 3C：骰子上限收敛、精准破坏机制、同名弃置吸骰与机制保底定级）

> [!IMPORTANT]
> **给 GPT 的严格约束（请逐条遵守）**：
> 1. **纯逻辑范围**：本次仅实现核心规则/积木引擎/预算评估/i18n/单元测试，**禁止修改任何 UI、HTML、CSS 或 `index.js`、`ui/`、`assets/`、`ST-Amily2-Chat-Optimisation-Dev/`、`amily-remote-source/`**。
> 2. **零外部依赖 & 纯 ESM**：项目使用原生 ES Modules（`node tests/run-tests.mjs`），不得引入第三方 npm 包或构建工具。
> 3. **向后兼容**：改动后必须确保仓库**当前已有 193 个通过用例**全部保持通过（零回归），并保留既有 API 签名兼容。
> 4. **双语 i18n 对称性**：所有新增积木、字段、枚举选项、预算/定级说明文案必须在 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 中**成对补齐且键结构完全对称**（`tests/squad-and-i18n.test.mjs` 会校验键一致性）。
> 5. **文件编码**：所有修改或新增文件均保存为 **UTF-8（无 BOM）**。

---

## 模块一：LoR 书页初始骰数收敛与精准破坏语义（`codex/block-schema.js`、`codex/block-executor.js`、`engine/modes/lor.js`）

### 1.1 书页初始骰数上限与追加骰子上限分离
- 在 `codex/block-schema.js` 中：
  - 将 `BLOCK_LIMITS.maxDicePerLorPage` 从 `8` 调整为 **`5`**（代表单张 LoR 书页静态配置的初始骰子上限为 5 颗）。
  - 保留战斗内追加骰子上限 `MAX_APPENDED_PAGE_DICE = 8` 不变（单张书页在战斗中最多可通过 `appendPageDie` / `appendDiscardedPageDice` 追加至总计 8 颗上限）。
  - 在校验逻辑中确认：超过 `BLOCK_LIMITS.maxDicePerLorPage`（> 5）的静态 LoR 书页应返回校验失败/超限错误，而战斗运行时的 `state.modifiers.appendedPageDice` 仍受 `MAX_APPENDED_PAGE_DICE`（8）约束。

### 1.2 新增积木：`destroyTargetCurrentDie`（破坏对方当前正在拼点的骰子 —— 妖灵之柱 / 珍娜之线机制）
- **位置**：`codex/block-schema.js`（`BLOCK_CATALOG`）与 `codex/block-executor.js`、`engine/modes/lor.js`
- **分组与参数**：
  - `group: 'dice'`
  - `fields: []`（无额外参数，专门作用于当前拼点中的对手骰子；推荐用于 `onClashLose` / `onClashStart` / `onRoll` 等拼点期钩子）
- **战斗结算语义（`engine/modes/lor.js` -> `resolveLorAction` 等）**：
  1. 在拼点执行过程中，若触发了 `destroyTargetCurrentDie`（包括在 `onClashLose` 拼点失败时触发）：
     - **当前正在拼点的对手骰子立即被视为破坏/无效化**：即使己方本次拼点失败，己方**不受到**该颗对手骰子的任何体力伤害或混乱伤害，且对手该颗骰子的 `onHit` / 命中效果**不会触发**。
     - **仅中断当前骰子的剩余重复投掷（`extraRerolls`）**：若对手当前这颗骰子拥有重复投掷次数，被破坏后立即终止该骰子的后续 `extraRerolls`，不得继续重投。
     - **不影响后续独立骰子与追加骰子**：对手书页队列中的下一颗初始骰子或通过 `appendPageDie` / `appendDiscardedPageDice` 追加的后续独立骰子**不受** `destroyTargetCurrentDie` 的影响，仍应正常进入后续拼点/单方面攻击流程。
  2. 记录相应的破坏事件状态/日志标记（供结果审计与单元测试断言）。

### 1.3 新增积木：`destroyRemainingDice`（破坏当前书页全部剩余骰子）
- **位置**：`codex/block-schema.js`（`BLOCK_CATALOG`）与 `codex/block-executor.js`、`engine/modes/lor.js`
- **分组与参数**：
  - `group: 'dice'`
  - `fields: [selectField('who', ['target', 'self'], 'target')]`
- **战斗结算语义**：
  - 当 `who === 'target'`：破坏对手当前正在使用书页队列中**所有尚未结算的剩余骰子**（**包含**通过 `appendPageDie` / `appendDiscardedPageDice` 追加到该书页末尾的后续独立骰子）。
  - 当 `who === 'self'`：破坏己方当前正在使用书页队列中**所有尚未结算的剩余骰子**（同样**包含**追加到自身当前书页末尾的后续独立骰子）。
  - **反击骰子保护兼容性**：若目标角色启用了“古老规则”同款状态 `persistCounterDiceThisScene`，其待机区的反击骰子依然免疫非破碎性消耗/破坏，仅破坏当前出招书页队列中的剩余主动骰子。

### 1.4 `destroyTargetNextDie`（破坏下一颗/N 颗骰子）边界确认
- 保持 `codex/block-schema.js` 中现有 `destroyTargetNextDie`（`fields: [exprField('count', '1')]`）签名兼容。
- 在 `engine/modes/lor.js` 中明确并验证：
  - `destroyTargetNextDie` 作用于对手后续队列中的接下来 `count` 颗骰子，**必须包含**对手书页上由 `appendPageDie` / `appendDiscardedPageDice` 产生并排队中的追加骰子。
  - 若目标角色激活了 `persistCounterDiceThisScene`，待机反击骰子不受非破碎破坏影响。

---

## 模块二：同名弃牌去向控制与吸收被弃书页骰子（火光一闪机制）

### 2.1 扩展 `discardCards` 积木参数（`codex/block-schema.js` & `codex/block-executor.js`）
- 保持向后兼容，扩展 `discardCards` 字段定义：
  - `who`: `selectField('who', ACTOR_TARGETS, 'self')`（保留）
  - `amount`: `exprField('amount', '1')`（保留）
  - `strategy`: `selectField('strategy', ['random', 'lowest_cost', 'highest_cost', 'same_name'], 'lowest_cost')`（新增 `'same_name'`：优先/仅弃置与当前触发书页同名的手牌）
  - `destination`: `selectField('destination', ['discard', 'deck_bottom'], 'discard')`（新增可选去向字段，默认 `'discard'` 弃牌堆；`'deck_bottom'` 表示置入卡堆/牌库底部）
- 在 `codex/block-executor.js` 执行 `discardCards` 时：
  - 在 `state.discardRequests` 中完整写入 `{ who, amount, strategy, destination, ... }`（缺省 `destination` 默认为 `'discard'`，保证老数据兼容）。
  - 在 `state.event.lastDiscarded`（或等效结构化事件状态）中记录本次弃置请求/命中的上下文信息（如 `strategy`、`destination`、数量以及可选的被弃书页骰子引用），供后续积木衔接与测试验证。
- 若宿主状态/手牌上下文中不存在同名手牌（当 `strategy === 'same_name'`）：按零命中安全处理，不抛出异常，且后续 `appendDiscardedPageDice` 不会误追加不存在的骰子。

### 2.2 新增积木：`appendDiscardedPageDice`（将被弃书页的骰子追加至当前书页）
- **位置**：`codex/block-schema.js`、`codex/block-executor.js`、`engine/modes/lor.js`
- **分组与参数**：
  - `group: 'dice'`
  - `fields: [exprField('maxDice', String(MAX_APPENDED_PAGE_DICE))]`（可选或默认受 `MAX_APPENDED_PAGE_DICE = 8` 硬上限约束；若字段为空或超出 8，按 `MAX_APPENDED_PAGE_DICE` 截断）
- **执行与追加逻辑**：
  1. 在 `codex/block-executor.js` 中，优先从 `state.event.lastDiscarded?.dice` / `state.context.discardedPageDice` 获取被弃置书页的骰子列表；若调用方仅提供了同一张书页模板用于自复制语义（fallback），则安全回退读取 `state.context.currentPageDice`。
  2. **防止无限递归（剥离自复制钩子）**：复制并追加出来的骰子**必须剥离/清空其附带的递归弃置或自追加钩子**（至少移除包含 `discardCards(strategy='same_name')`、`appendDiscardedPageDice` 以及会再次复制整张书页的递归触发链，或标记为 `isAppendedClone: true` 跳过递归追加块），确保不会发生无限复制死循环。
  3. 追加后的总追加数/总骰数严格受 `MAX_APPENDED_PAGE_DICE = 8` 限制（超过部分丢弃）。
  4. 在 `engine/modes/lor.js` 结算时，通过 `appendDiscardedPageDice` 追加的骰子作为当前书页队列末尾的**独立骰子**执行（因此：不被上一颗骰子的 `destroyTargetCurrentDie` 连带破坏，但可以被对手的 `destroyTargetNextDie` 或 `destroyRemainingDice` 破坏）。

---

## 模块三：机制威胁分级保底与低费高威胁解耦（`codex/power-budget.js`）

### 3.1 分级保底与光芒费用完全解耦
- **核心设计原则**：在 `codex/power-budget.js` 的 `evaluateAssetPowerBudget` 中，**都市威胁分级（`tier`，使用 `CITY_TIERS`：`canard`, `urban_myth`, `urban_legend`, `urban_plague`, `urban_nightmare`, `star_of_the_city`, `impuritas_civitatis`）的保底机制（`MECHANIC_TIER_FLOORS`）只允许抬高 `tier`（以及输出审计信息），绝不允许强行抬高推荐费用 `suggestedCost`！**
- **典例验证要求**：像“平心静气”风格的 0 费功能卡（0 费、1 颗 3–6 突刺骰、使用时随机弃 1 抽 2），即使包含抽弃机制，其 `suggestedCost` 必须仍然保持为 `0`，不会被保底或机制评分强行推成高费卡。

### 3.2 `MECHANIC_TIER_FLOORS` 保底规则表
在 `codex/power-budget.js` 中定义清晰的 `MECHANIC_TIER_FLOORS` 判定规则（取所有命中规则中的最高分级作为 `tierFloor`，并与数值评分推导出的基础分级取 `max`）：
1. **`impuritas_civitatis`（杂质）**：
   - 使用 `destroyRemainingDice` 且 `who === 'target'`（破坏对方当前书页剩余骰子）；或
   - 使用 `destroyTargetNextDie` 且解析出的目标破坏颗数 `count >= 3`。
2. **`star_of_the_city`（都市之星）**：
   - 使用 `destroyTargetCurrentDie`（拼点破坏对方当前骰子）；或
   - 使用 `destroyTargetNextDie`（任意数量，默认 1–2 颗）；或
   - 使用 `destroyRemainingDice`（`who === 'self'` 等其余分支若未命中更高规则至少按都市之星或以上保底；注意若用户构建“拼点失败破坏自身剩余骰子”类高危杂质玩法，建议结合现有 `onClashLose` + `destroyRemainingDice('self')` 同样明确映射到 `impuritas_civitatis` 或在文档与测试中对齐）。
   - **特别约定**：若书页中同时存在 `destroyRemainingDice`（不论 `target` 还是 `self` 作为典型杂质双刃剑拼点机制），在本次实现中可将 `destroyRemainingDice` 统一视作 `impuritas_civitatis` 保底，或 `target` -> `impuritas_civitatis`、`self` -> `impuritas_civitatis`（请在 `tierFloor.reasons` 中清晰标明命中原因）。
3. **`urban_nightmare`（都市梦魇）**：
   - 群体攻击（mass attack / `all_enemies` 群体打击类标记）；或
   - 不可破坏硬币/不可破坏骰子（unbreakable）；或
   - 使用 `scaleStatus`（如流血/烧伤等层数翻倍或按比例放大）。
4. **`urban_plague`（都市疾病）**：
   - 使用 `appendPageDie` 或 `appendDiscardedPageDice`（动态追加战斗骰子）；或
   - 使用 `reuseCoin`（硬币重投/复用）；或
   - 使用 `triggerStatusNow`（立即结算异常状态）；或
   - 使用 `immuneToPower`（免疫威力增减）。
5. **`urban_legend`（都市传说）**：
   - 使用 `setCounterPersistence`（反击骰子跨出招保留，如 `persistCounterDiceThisScene`）。

### 3.3 取消 `destroyTargetNextDie` 在低概率触发钩子上的费用折扣
- 防止出现“5 颗 `1-1` 骰子 + `onClashLose` 破坏对方下一颗骰子”的赖皮 0 费卡：
  - 在 `codex/power-budget.js` 计算块权重时，当 `destroyTargetNextDie`（以及 `destroyTargetCurrentDie`、`destroyRemainingDice`）挂载在 `onClashLose` 或 `onRoll` 钩子上时，**禁止对其应用“低概率/拼输触发折扣”**，必须按全额机制威胁权重计入评分与费用评估。

### 3.4 返回结构补充
`evaluateAssetPowerBudget` 的返回值中必须包含：
- `tierFloor`: `{ tierId, tierLabel, reasons }`（未命中任何保底规则时可为 `null` 或 `{ tierId: null, tierLabel: null, reasons: [] }`，保持结构稳定）
- `breakdown`: 需显式记录 `tierFloor` 命中详情（例如纳入 `breakdown.tierFloor` 或等值字段，便于开发者/UI/CLI 审计为何该卡被定级为对应都市威胁等级）。

---

## 模块四：i18n 与离线校验兼容（`i18n/locales/zh-CN.js`、`i18n/locales/en-US.js`）

- 为以下新增或扩展项补充中英双语键（确保 `zh-CN.js` 与 `en-US.js` 键树完全一致）：
  - 积木名称与说明：`destroyTargetCurrentDie`、`destroyRemainingDice`、`appendDiscardedPageDice`
  - 积木字段与选项：`discardCards` 的 `strategy` 新增选项 `'same_name'`、新增字段 `destination`（`'discard'` / `'deck_bottom'`）；`destroyRemainingDice` 的 `who`（`'target'` / `'self'`）；`appendDiscardedPageDice` 的 `maxDice`
  - `power-budget` 中的 `tierFloor` / `MECHANIC_TIER_FLOORS` 各命中原因文案（如需要 i18n key）
- 确保 `npm run validate:asset -- --preset lor.page.ancient_rules` 仍可正常退出 `0`（不破坏 `scripts/validate-asset.mjs` 依赖的导出接口）。

---

## 模块五：验收测试（新建 `tests/phase3c-destroy-clone-tierfloor.test.mjs`）

请在 `tests/` 下新增 `phase3c-destroy-clone-tierfloor.test.mjs`（并在 `tests/run-tests.mjs` 中纳入运行），至少覆盖以下场景：
1. **初始骰数上限收敛与追加上限保留**：
   - 静态 LoR 书页包含 6 颗初始骰子时，schema 校验失败（超过 `BLOCK_LIMITS.maxDicePerLorPage === 5`）；
   - 5 颗初始骰子书页校验通过，且在战斗中通过 `appendPageDie` / `appendDiscardedPageDice` 仍可合法追加至 `MAX_APPENDED_PAGE_DICE === 8`。
2. **`destroyTargetCurrentDie`（妖灵之柱/珍娜之线语义）**：
   - 己方骰子拼点失败并触发 `onClashLose -> destroyTargetCurrentDie`：己方不掉血不掉混乱抗性、对手该骰 `onHit` 不触发；
   - 对手当前骰子自带的 `extraRerolls` 被立即中断；
   - 对手后续队列中的普通骰子或追加骰子（`appendPageDie`）不受本次 `destroyTargetCurrentDie` 影响，仍正常结算。
3. **`destroyTargetNextDie` 与 `destroyRemainingDice`**：
   - `destroyTargetNextDie(1)` 可正确破坏对手后续队列中包括 `appendPageDie` 在内的下一颗骰子；
   - `destroyRemainingDice('target')` / `destroyRemainingDice('self')` 破坏各自书页全部剩余骰子（含追加骰子）；
   - 在激活 `persistCounterDiceThisScene` 时，待机反击骰子仍受保护不被非破碎破坏清除。
4. **`discardCards` 同名弃牌置底 + `appendDiscardedPageDice`**：
   - `discardCards` 支持 `strategy: 'same_name'` 与 `destination: 'deck_bottom'`，结果结构正确写入 `discardRequests` 与 `lastDiscarded`；
   - `appendDiscardedPageDice` 能将被弃书页（或 `currentPageDice` 回退）的骰子追加到当前书页末尾，自动剥离递归自复制钩子，遵守上限 `8`，且追加的骰子在战斗中具备独立骰子特性（不被前一颗的 `destroyTargetCurrentDie` 中断，但可被 `destroyTargetNextDie` 破坏）。
5. **机制保底定级（`MECHANIC_TIER_FLOORS`）与费用解耦**：
   - 1-1 低点数 + 破坏对手当前/下一颗骰子（哪怕 5 颗 1-1 挂 `onClashLose -> destroyTargetNextDie`），`tier` 至少保底 `star_of_the_city`（或命中 3+ / 剩余破坏保底 `impuritas_civitatis`），且因取消低概率折扣，其评分/费用不会被压成 0 费赖皮卡；
   - 仿“平心静气”0 费功能卡（0 费、1 颗 3–6 突刺、使用时随机弃 1 抽 2），`suggestedCost` 严格保持 `0`；
   - 含 `tierFloor: { tierId, tierLabel, reasons }` 且写入 `breakdown`。
6. **全量回归与 i18n 对称性**：
   - 运行 `node tests/run-tests.mjs`（或 `npm test`），原有 193 个用例 + 新增 Phase 3C 用例全部通过，`0 failed`。
