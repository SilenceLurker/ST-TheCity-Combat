# GPT 实现规范（Phase 4：Amily2 命名空间修复、LoR 原生血量接管、独立 E.G.O. 书页池与多架势牌组）

> [!IMPORTANT]
> **给 GPT / Codex 的严格约束（请逐条遵守）**：
> 1. **基线提交与测试状态**：当前仓库基线为 `3d7f19e`（`node tests/run-tests.mjs`：**247 个用例，245 pass，0 fail，2 项既有 TODO**）。每完成一个子模块须确保全部测试通过且无新增失败。
> 2. **零外部依赖 & 纯 ESM**：项目使用原生 ES Modules，禁止引入第三方 npm 包或 Node 专有内置模块（核心模块须同时兼容浏览器 ESM 与 Node 20+）。
> 3. **严禁越界修改外部仓库**：禁止修改 `ST-Amily2-Chat-Optimisation-Dev/`、`ST-Amily2-Chat-Optimisation/` 或用户角色卡原文件。
> 4. **向后兼容 & 既有断言保护**：
>    - `tests/combat-temporary-workspace.test.mjs:72` 断言默认调用 `createCombatTemporaryIds(encounterId)` 返回 `combat:` 前缀，**不得破坏默认参数语义**；
>    - `tests/codex-worldinfo-loot.test.mjs` 断言更新既有世界书条目时保留原有 `uid` 与宿主元数据；
>    - `tests/squad-and-i18n.test.mjs` 校验 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 键结构完全对称；
>    - `codex/block-schema.js:651` 既有静态资产抗性范围 `0.25..2` 除非明确放开并同步评估 `tests/phase3a-equip-rules-lc.test.mjs:108`，否则不要顺手改动。
> 5. **文件编码**：所有新增与修改文件一律保存为 **UTF-8（无 BOM）**。
> 6. **建议分批提交**：按 P0 → P1 → P2 顺序分批实现并验证；若只修线上阻断问题，可优先交付 P0-1 与 P0-2。

---

## 模块概览与优先级

| 优先级 | 模块 | 目标 | 主要涉及文件 |
| --- | --- | --- | --- |
| **P0-1** | Amily2Bus 命名空间修复 | 解决联动模式开战报 `groupId "combat:..." must use namespace "the-city-combat:"` | `storage/temporary-workspace.js`, `storage/amily2-bus-adapter.js`, `storage/standalone-adapter.js`, `storage/storage-adapter.js`, `runtime/CombatRuntimeService.js`, `tests/dual-storage-runtime.test.mjs` |
| **P0-2** | 外部接驳 LoR 血量/混乱接管 | 解决 MVU 4k 血 vs 敌人默认 120 血倒挂，命中真实核心书页时以核心书页原生上限为准并双向按比例同步 | `runtime/external-bridge.js`, `tests/external-bridge-and-importer.test.mjs` |
| **P0-3** | LoR 模式屏蔽攻防等级差畸变 | 解决 `90 vs 1` 按 `Math.floor((90-1)/3) = +29` 算出离谱起手威力加成的问题，LoR 下统一基准攻防等级为 `1` | `runtime/external-bridge.js`, `codex/lorebook-binding.js`, `engine/modes/lor.js`, `tests/external-bridge-and-importer.test.mjs`, `tests/phase3d-lorebook-binding.test.mjs` |
| **P1-1** | LoR 独立 E.G.O. 书页池 | 按情感等级解锁、独立情感硬币冷却、不占 9 张牌库槽位 | `codex/block-schema.js`, `codex/lorebook-binding.js`, `engine/lor-deck.js`, `engine/lor-mechanics.js`, `engine/round-controller.js`, `storage/temporary-workspace.js`, `ui/combat-panel.html`, `ui/combat-bindings.js`, `ui/designer.html`, `ui/designer.js`, `i18n/locales/*.js` |
| **P1-2** | LoR 多牌组 / 架势切换 & 开局固定手牌 | 多套独立书页组自由切换、支持开局固定手牌（如《镜反》），正文临时武装不再篡改固有卡组 | `codex/block-schema.js`, `codex/lorebook-binding.js`, `engine/lor-deck.js`, `runtime/CombatRuntimeService.js`, `storage/temporary-workspace.js`, `ui/combat-panel.html`, `ui/combat-bindings.js`, `ui/designer.*`, `i18n/locales/*.js` |
| **P1-3** | LoR 书页结算钩子、动态改费与无限速度骰 | 补齐 `onPageEnd`（累计伤害触发）、`modifyPageCost`（同名书页减费）与「最强之人」最低速度骰无限（∞）机制 | `codex/block-schema.js`, `codex/block-executor.js`, `engine/modes/lor.js`, `engine/lor-deck.js`, `engine/action-scheduler.js`, `storage/temporary-workspace.js`, `tests/lor-deck.test.mjs` |
| **P1-4** | LoR 多速度骰行动槽与自动转移拼点链 | 按核心书页 `speedDice`、被动（如 `速战速决 3`）与情感等级自动生成全部行动槽，升级 `deriveSimpleCombatChains` 支持速度拦截/转移 | `engine/lor-mechanics.js`, `ui/combat-bindings.js`, `ui/combat-chain-derivation.js`, `tests/combat-chain-derivation.test.mjs` |
| **P1-5** | 战斗面板 ↔ SillyTavern 会话无缝推演闭环 | 累计多回合未演出战报 + 结束战斗保留终局战报 + 一键/自动带战报触发 AI 推进剧情 | `runtime/CombatRuntimeService.js`, `runtime/prompt-injector.js`, `ui/combat-panel.html`, `ui/combat-bindings.js`, `index.js`, `i18n/locales/*.js`, `tests/dual-storage-runtime.test.mjs` |
| **P2** | 资产还原与可选优化 | 默心解放版原生固定 9 张卡组还原、红姐（殷红迷雾）原版被动与多骰书页纠偏、负倍率吸收回血（可选） | 资产 JSON、`engine/stagger.js`（可选） |

---

## P0-1：修复 Amily2Bus 临时表格组命名空间冲突（阻断 Bug）

### 1. 现象与根因
在启用 Amily2 表格联动（默认 `storageMode: 'auto'`）时，点击「移交 ST-TheCity-Combat 开战」报错：
```text
⚠️ 启动失败：groupId "combat:2g0fs0a0paoeq" must use namespace "the-city-combat:".
```

根因：
- `storage/amily2-bus-adapter.js:19-20` 注册到 `Amily2Bus` 的插件名为 `THECITY_COMBAT_BUS_PLUGIN_NAME = 'TheCityCombat'`；
- Amily2 的 `core/table-system/temporary-groups.js:612-628` 会把调用方名称按 `ownerNamespace(caller)`（去除末尾 `System` 后转 kebab-case 小写）计算为 **`the-city-combat`**，并强制要求 `groupId` 与 `tableId` 均以 `the-city-combat:` 开头；
- 但 `storage/temporary-workspace.js:46-53` 硬编码了旧内置前缀 `combat:`，`storage/amily2-bus-adapter.js:20` 也硬编码了 `COMBAT_GROUP_NAMESPACE = 'combat'`，且 `storage/temporary-workspace.js:604` 硬编码了 `if (!groupId.startsWith('combat:') ...)`。

### 2. 精确修改清单

#### 2.1 `storage/temporary-workspace.js`
1. 扩展 `createCombatTemporaryIds(encounterId, namespace = 'combat')`（第 46 行）：
   - 默认 `namespace` 保持 `'combat'`，完全兼容既有单测 `tests/combat-temporary-workspace.test.mjs:72`；
   - 校验 `namespace` 符合 `/^[a-z][a-z0-9-]*$/u`（否则抛 `COMBAT_TEMP_IDS_INVALID`）；
   - 生成 `const groupId = \`${normalizedNamespace}:${stableHash(normalized)}\`;` 与 `actorTableId: \`${groupId}:actors\``。
2. 放宽 `normalizeIds(ids)`（第 598–611 行）：
   - 允许合法命名空间前缀：`/^[a-z][a-z0-9-]*:[a-z0-9]+$/u`，且 `actorTableId === \`${groupId}:actors\``；
   - 拒绝空前缀、大写字母、非法字符或不匹配的 `actorTableId`，保持抛 `COMBAT_TEMP_IDS_INVALID`。

#### 2.2 `storage/amily2-bus-adapter.js`
1. 新增与 Amily2 同源的命名空间派生函数：
   ```js
   export function deriveBusOwnerNamespace(caller) {
       const withoutSystem = String(caller ?? '').trim().replace(/System$/u, '');
       return withoutSystem
           .replace(/([a-z0-9])([A-Z])/gu, '$1-$2')
           .toLowerCase();
   }
   ```
   当 `pluginName = 'TheCityCombat'` 时，派生值为 `'the-city-combat'`。
2. 在适配器内部用 `const groupNamespace = deriveBusOwnerNamespace(pluginName);` 替代写死的 `COMBAT_GROUP_NAMESPACE = 'combat'`；
3. 适配器返回对象新增方法：
   ```js
   getWorkspaceNamespace() {
       return groupNamespace;
   },
   ```
4. 确认 `readActiveWorkspace`（第 166 行 `listTemporaryGroups` 的 `namespace` 参数）、`createWorkspace`、`updateWorkspace`、`dropWorkspace` 全部使用 `groupNamespace` 与传入的 `ids.groupId` / `ids.actorTableId`。
5. 若未来需要兼容自定义 `pluginName`，`createAmily2BusStorageAdapter` 自动由 `pluginName` 计算，不写死字符串。

#### 2.3 `storage/standalone-adapter.js` 与 `storage/storage-adapter.js`
- `storage/standalone-adapter.js` 返回对象新增：
  ```js
  getWorkspaceNamespace() {
      return 'combat';
  },
  ```
- `storage/storage-adapter.js` 返回对象透传：
  ```js
  getWorkspaceNamespace() {
      return resolveActiveAdapter().getWorkspaceNamespace?.() || 'combat';
  },
  ```

#### 2.4 `runtime/CombatRuntimeService.js`
- 第 200 行 `createWorkspaceTransaction` 内改为：
  ```js
  const namespace = typeof storage.getWorkspaceNamespace === 'function'
      ? storage.getWorkspaceNamespace()
      : 'combat';
  const ids = createCombatTemporaryIds(encounter.encounterId, namespace);
  ```

### 3. 回归测试（`tests/dual-storage-runtime.test.mjs`）
1. 在 `createMockAmily2Bus()` 的 `createTemporaryGroup` 与 `createTemporaryTable` 中加入与真实 Amily2 一致的校验逻辑：
   - 计算 `ownerNamespace(caller)`；
   - 若 `groupId` 或 `definition.id` 不以 `${ownerNamespace}:` 开头，抛出 `TABLE_TEMP_NAMESPACE_MISMATCH` 错误。
2. 断言 `amily2` 模式下：
   - 创建的 `groupId` 匹配 `/^the-city-combat:[a-z0-9]+$/u`；
   - `listTemporaryGroups({ namespace: 'the-city-combat' })` 能正确读回；
   - 完整跑通 `startEncounterFromSeeds` → `resolveEncounterRound` → `endEncounter` 释放全流程。
3. 断言 `standalone` 模式与直接调用 `createCombatTemporaryIds(id)` 仍使用 `combat:` 前缀。

---

## P0-2：修复外部接驳 LoR 血量 / 混乱倒挂

### 1. 现象与根因
在外部 MVU 角色卡（如《月亮计划1.6_废墟图书馆解耦版》）接驳开战时：
- 玩家（`默心`）因原卡按 90 级膨胀公式计算，传入 `3890 / 3890 HP`；
- 敌人（`Gebura`）在 AI 未写 `生命上限` 且 `角色` 档案缺失时，接驳卡片保底传入 `120 / 120 HP`；
- 在 `runtime/external-bridge.js:373-397` 中，不论是否命中真实核心书页，代码都会用 `scaledHp` **强行覆盖** `actor.maxHp` 与 `actor.maxStagger`：
  - `默心` 3890 触发对数压缩（`> 320`），变成 ~250 HP（远高于核心书页的 `130 HP / 70 混乱`）；
  - `Gebura` 120 未超 320 不缩放，反而把刚匹配的「卡莉 · 殷红迷雾」核心书页原生 **`150 HP / 85 混乱`** 压扁成 **`120 HP / 66 混乱`**，造成严重数值倒挂。

### 2. 精确修改清单（`runtime/external-bridge.js`）
1. 在 `fallbackPresetLoadout(system, label)` 返回对象上新增标记 `isFallbackPreset: true`（便于区分真实世界书核心书页与保底演示预设）。
2. 在 `normalizeExternalCombatants(...)`（约第 373–397 行）：
   - 判定：
     ```js
     const hasRealKeyPage = Boolean(
         system === 'lor' && loadout?.activeKeyPage && !loadout.isFallbackPreset,
     );
     ```
   - 当 **`hasRealKeyPage && hpScaling !== 'compress' && hpScaling !== 'none'`（即默认 `hpScaling === 'auto'`）** 时：
     - **以核心书页原生 `maxHp`、`maxStagger` 为准**（例如默心 `130 / 70`、卡莉 `150 / 85`、比娜 `145 / 80`、罗兰 `112 / 62`、助理司书 `92 / 50`）；
     - 当前 `hp` 按 MVU 传入的血量比例折算：
       ```js
       const hpRatio = originalMaxHp > 0 ? Math.max(0, Math.min(1, originalHp / originalMaxHp)) : 1;
       actor.maxHp = Math.max(1, Math.round(loadout.activeKeyPage.maxHp));
       actor.hp = originalHp > 0 ? Math.max(1, Math.min(actor.maxHp, Math.round(actor.maxHp * hpRatio))) : 0;
       ```
     - 当前 `stagger` 按核心书页原生 `maxStagger` 与 MVU 混乱剩余比例折算：
       ```js
       const staggerRemainingRatio = originalMaxStagger > 0
           ? Math.max(0, Math.min(1, (originalMaxStagger - Math.min(originalMaxStagger, originalStagger)) / originalMaxStagger))
           : 1;
       actor.maxStagger = Math.max(1, Math.round(loadout.activeKeyPage.maxStagger));
       actor.stagger = Math.round(actor.maxStagger * staggerRemainingRatio);
       ```
     - 在 `metaMap` 中记录 `hpSource: 'key_page'`，`originalHp / originalMaxHp` 与 `originalStagger / originalMaxStagger` 保持不变，因此 `buildExternalSettlementPayload` 回写时会自动按 LoR 剩余百分比映射回 MVU 原尺度（例如默心从 130 掉到 65，回写 MVU `1945 / 3890`）。
   - 当 `hpScaling === 'none'` 时保持原值直传；当 `hpScaling === 'compress'` 或未命中真实核心书页时，沿用现有 `computeScaledHp` 逻辑。
3. 抗性透传保持 `3d7f19e` 的既有行为（`0..2`，支持 `0.1` 高抗与 `0.0` 免疫）。

### 3. 回归测试（`tests/external-bridge-and-importer.test.mjs`）
新增用例：
- 传入玩家 `默心`（`3890/3890`）与敌人 `Gebura`（`120/120`）及两者真实 `key_page_lor`（`130/70`、`150/85`），`hpScaling: 'auto'`：
  - 断言 `默心` 为 `130/130 HP`、`70/70 Stagger`；
  - 断言 `Gebura` 为 `150/150 HP`、`85/85 Stagger`；
- 传入受伤 `50%` 的 `默心`（`1945/3890`），断言进战为 `65/130 HP`；
- 结算时 `默心` 剩余 `65/130` 经 `buildExternalSettlementPayload` 回写，断言 `mappedOriginalHp === 1945`；
- 断言 `hpScaling: 'none'` 与 `'compress'` 均按各自策略工作，现有用例全部通过。

---

## P0-3：修复 LoR 模式攻防等级差导致起手 +29 威力畸变

### 1. 现象与根因
在 LoR 模式下开战后，玩家（`默心`）起手获得 **+29 点骰子威力加成**，而敌人（`Gebura`）攻防等级为 `1`：
1. `engine/modes/lor.js:77-82, 283-284` 沿用了类似 LC 的攻防等级差公式：`calculateLevelAdvantage(ownLevel, opposingLevel) = Math.max(0, Math.floor((ownLevel - opposingLevel) / 3))`（但《废墟图书馆》原作并无「等级差 ÷ 3 拼点威力加成」机制）；
2. 外部角色卡中玩家按 90 级传入 `attackLevel: 90` / `defenseLevel: 90`，而敌人未显式写入 `攻击等级 / 防御等级` 时落为 `1`，`runtime/external-bridge.js:327-328, 380-381` 又无条件将两者覆盖进 LoR 单位，直接算出 `Math.floor((90 - 1) / 3) = +29`；
3. 此外 `codex/lorebook-binding.js:224-225` 在 LoR 模式下也会把核心书页的展示用 `level` 直接当成 `attackLevel / defenseLevel`，导致不同核心书页（例如 `level: 40` 罗兰 vs `level: 55` 卡莉）在拼点中凭空产生 `+5` 隐藏威力差。

### 2. 精确修改清单
1. **`runtime/external-bridge.js`（约第 327–382 行）**：
   - 仅在 `system === 'lc'` 时透传 MVU 的 `attackLevel / defenseLevel`（并优先回退至 `level`）；
   - 当 **`system === 'lor'`** 时，统一强制将 **`actor.attackLevel = 1`、`actor.defenseLevel = 1`**（保留展示用 `actor.level` 若有需要，但绝不让外部膨胀等级污染 LoR 拼点威力）。
2. **`codex/lorebook-binding.js`（第 224–225 行）**：
   - 当 `lor === true` 时，`buildCombatantFromLoadout` 默认将 `attackLevel = 1`、`defenseLevel = 1`（可将 `equipment?.level ?? 1` 留在展示字段或元数据中，避免不同核心书页 `level` 差在 LoR 拼点中产生隐形加成）。
3. **`engine/modes/lor.js`（第 77–82, 283–284 行）**：
   - 保留 `calculateLevelAdvantage` 导出及默认行为以 100% 兼容既有单测（如 `tests/combat-foundation.test.mjs:94-95`）；
   - 支持当 `actionContext?.disableLevelAdvantage === true` 时，将 `attackAdvantage` 与 `defenseAdvantage` 固定为 `0`。
4. **备注（外部解耦卡侧，不在本仓库）**：
   - `build_decoupled_card.py` 的 `buildUnits()` 在 LC 模式下应确认 `attackLevel / defenseLevel` 回退链包含 `profile?.基础信息?.等级`（与 `unit.等级`、`profile?.战斗属性?.攻击等级` 齐平），避免 LC 模式下敌人攻防等级掉回 `1`。

### 3. 回归测试
- `tests/external-bridge-and-importer.test.mjs`：
  - LoR 模式下玩家 `level: 90, attackLevel: 90, defenseLevel: 90` 对战敌人 `level: 90, attackLevel: 1, defenseLevel: 1`，归一化后断言双方 `attackLevel === 1 && defenseLevel === 1`，实际 `resolveLorAction` 拼点 `advantage === 0`；
  - LC 模式下同样输入，断言攻防等级仍正常透传。
- `tests/phase3d-lorebook-binding.test.mjs`：
  - 两张不同 `level`（如 `40` vs `55`）的 LoR 核心书页经 `buildCombatantFromLoadout` 构建后，断言双方 `attackLevel === 1 && defenseLevel === 1`。

---

## P1-1：LoR 独立 E.G.O. 书页池（情感等级解锁 + 独立冷却）

### 1. 设计目标
对标《废墟图书馆》原版机制：
- E.G.O. 书页**不占 9 张主牌库 `deckPageIds` 槽位**，不参与洗牌、抽牌、弃牌；
- 按单位自身 **情感等级（1–5 级）** 解锁；
- 使用后正常消耗光芒，进入 **情感硬币冷却**（或 `oncePerEncounter` 本场限一次），通过后续获取正/负情感硬币递减冷却；
- 支持可选的 **隐藏/条件解锁字段**（例如哲学层接待 + 情感 III + 妖灵 ≥ 10 时解锁特定 E.G.O.）。

### 2. Schema 扩展（`codex/block-schema.js`）
1. `LOR_PAGE_KEYWORDS`（第 130 行）追加 `'ego'`：
   ```js
   export const LOR_PAGE_KEYWORDS = Object.freeze(['exhaust', 'fleeting', 'retain', 'singleton', 'equip', 'ego']);
   ```
2. `skill_lor` 新增可选字段 `egoConfig`（仅在包含 `'ego'` 关键词或显式传入时校验）：
   ```js
   egoConfig: {
       scope: 'personal',              // 'personal'（个人核心专属）| 'floor'（楼层/阵营共享）
       unlockEmotionLevel: 1..5,       // 整数，默认 1
       cooldownEmotionCoins: 0..50,    // 整数，默认 6（每次获取情感硬币 -1）
       oncePerEncounter: false,        // 布尔值，默认 false
       conditionNote: '',              // 可选纯文本说明（用于 UI 与 RP 展示）
   }
   ```
   - `'personal'`：绑定在角色核心书页上（如红姐《红雾传说》显现 / 《血雾弥漫》《尸横遍野》、默心哲学层破锁 E.G.O.），按个人情感等级与条件解锁，冷却归个人；
   - `'floor'`：绑定在楼层/阵营共享 E.G.O. 池中（如语言层灰机 Wiki 官中译名：《猩红创痕》《郁蓝创痕》《笑靥》《渴血症》《拟态》），按楼层/阵营情感等级解锁，全队共享同一份冷却状态（任一司书打出后整队该张楼层 E.G.O. 进入冷却）。
3. `key_page_lor` 新增可选字段 `egoPageIds`（默认 `[]`，最多 5 项非空字符串 ID，**不计入 `validateLorDeck` 9 张上限**）。

### 3. 运行时状态与引擎接入
- **`codex/lorebook-binding.js`**：
  - `selectedSkills` 在 `system === 'lor'` 时同时收集 `keyPage.egoPageIds` 对应的 `skill_lor`（避免因未编入 `deckPageIds` 而被过滤掉）；
  - `buildCombatantFromLoadout` 为 `actor` 初始化独立数组：
    ```js
    egoPool: egoPages.map(page => ({
        pageId: page.id,
        page,
        unlockEmotionLevel: page.egoConfig?.unlockEmotionLevel ?? 1,
        cooldownEmotionCoins: page.egoConfig?.cooldownEmotionCoins ?? 6,
        cooldownRemaining: 0,
        oncePerEncounter: Boolean(page.egoConfig?.oncePerEncounter),
        usedCount: 0,
    }))
    ```
- **`engine/lor-deck.js`**：
  - 新增纯函数：
    - `isEgoPageAvailable(entry, emotionLevel)`（检查 `emotionLevel >= unlockEmotionLevel`、`cooldownRemaining === 0`、且非 `oncePerEncounter && usedCount > 0`）；
    - `tickEgoCooldowns(egoPool, coinsGained = 1)`（所有 `cooldownRemaining > 0` 项按 `Math.max(0, cooldownRemaining - coinsGained)` 递减）；
    - `markEgoPageUsed(egoPool, pageId)`（`usedCount += 1`，`cooldownRemaining = cooldownEmotionCoins`）；
  - 绝不把 `egoPool` 项塞入 `handPages` / `deck` / `discardPile` / `isSingleton` 统计。
- **`engine/lor-mechanics.js` & `engine/round-controller.js`**：
  - 战斗单位结算获得情感硬币时，同步调用 `tickEgoCooldowns(actor.egoPool, delta)`；
  - 动作调度与回合结算中允许单位直接声明使用 `egoPool` 中可用的书页（正常校验光芒费用），结算完成后调用 `markEgoPageUsed`，不放入 `discardPile`。
- **`storage/temporary-workspace.js`**：
  - 在 `metadataJson` 中安全持久化与恢复 `egoPool` 与 `emotionState`（保持 `MAX_JSON_FIELD_CHARS` 限制内）。

### 4. UI 与 i18n
- `ui/combat-panel.html` & `ui/combat-bindings.js`：在 LoR 出牌区下方/侧栏新增独立的 **E.G.O. 书页栏**，显示解锁等级、冷却剩余硬币数、已使用状态与禁用态；
- `ui/designer.html` & `ui/designer.js`：`skill_lor` 编辑区支持勾选 `ego` 关键词并配置 `egoConfig`；`key_page_lor` 编辑区支持勾选/排序 `egoPageIds`；
- `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 对称新增 E.G.O. 相关词条。

### 5. 最小冒烟测试
新增 3–4 个核心断言（放入 `tests/lor-deck.test.mjs` 或新文件 `tests/lor-ego-and-stances.test.mjs`）：
1. 9 张满编牌库 + 2 张 `egoPageIds` 顺利通过 `validateCodexAsset`，不触发 9 张上限报错；
2. 情感等级不足时 `isEgoPageAvailable` 返回 `false`，升级达标后返回 `true`；
3. 使用后不进弃牌堆、`cooldownRemaining` 按 `cooldownEmotionCoins` 置位，获取情感硬币逐次减至 `0` 后重新可用；
4. `oncePerEncounter: true` 使用一次后本场永久不可再用。

---

## P1-2：LoR 多牌组 / 架势切换与开局固定手牌（与正文临时武装解耦）

### 1. 设计原则
**正文叙事引入的临时武装（如剧情里随手掏出的「枢密使」「动力剑」）不应篡改角色核心书页的固定 LoR 牌组。** 角色的多套武装或形态应当通过 LoR 原生的 **多牌组 / 架势（类似紫泪）** 与 **开局固定手牌** 来表达。

### 2. Schema 扩展（`codex/block-schema.js`）
在 `key_page_lor` 中新增两个可选字段（均向后兼容，缺省为空数组）：
```js
startingHandPageIds: [],    // 最多 4 项字符串 ID；开战时直接置入手牌（不占用普通抽牌次数）
stanceDecks: [              // 最多 4 套；每套独立校验 deckPageIds 合法性
    {
        id: 'stance_default',
        name: '基础架势',
        deckPageIds: [...], // 须通过 validateLorDeck(deckPageIds, lorDeckLimits(passives))
        switchCost: 0,      // 切换消耗光芒（0..9，默认 0）
        powerBonus: 0,      // 可选：切入该架势时的全局骰子威力修正（默认 0）
    }
]
```

### 3. 运行时与引擎语义
- **开战初始化（`engine/lor-deck.js`）**：
  - 若存在 `stanceDecks`（非空），默认启用 `stanceDecks[0]` 作为 `activeStanceId`，并为每套架势保留独立的 `deckStates[stanceId] = { handPages, deck, discardPile }`；
  - 若存在 `startingHandPageIds`，开战时先从目录克隆对应书页置入手牌（受 `handLimit` 约束），再执行普通 `openingHand` 抽牌（不占 `deck` 中的同名牌副本数，也不受 9 张牌库上限挤占）。
- **幕间切换架势**：
  - 新增 `switchLorStance(actor, targetStanceId, rng)`：
    - 校验 `targetStanceId` 存在、非当前架势且当前光芒 `>= switchCost`；
    - 扣减光芒、保存当前架势的牌堆快照，切换为目标架势的牌堆并同步 `handCount / deckCount / discardCount`；
    - **禁止**在已锁定的回合结算中途切换（仅允许在幕开始/出牌前）。
- **持久化**：在 `storage/temporary-workspace.js` 的 `metadataJson` 中持久化 `activeStanceId` 与 `stanceDeckStates`。
- **外部接驳（`runtime/external-bridge.js`）**：
  - 绝不因为 MVU 正文叙述或状态文字中出现新武器名而自动改写 `deckPageIds`；外部武器如需入战，应显式作为可选资产由玩家在工坊中自行配入某套架势。

### 4. UI 与最小测试
- 战斗面板在 LoR 模式下，当单位拥有 `stanceDecks.length > 1` 时显示架势切换选择器与切换消耗提示；
- 工坊 `key_page_lor` 编辑器支持管理 `startingHandPageIds` 与多套 `stanceDecks`；
- 冒烟测试验证：开局固定手牌《镜反》正确入列、两套架势切换后各自牌堆进度独立保留且扣除 `switchCost` 光芒。

---

## P1-3：LoR 书页级结算钩子（`onPageEnd`）、动态改费积木（`modifyPageCost`）与「最强之人」速度骰无限机制

### 1. 问题背景
此前引擎与资产包尚未实现《废墟图书馆》高阶核心书页（尤其是**殷红迷雾 / 卡莉 / Gebura**以及默心《不可预测的复现》）依赖的三项基础能力：
1. **书页结束累计伤害触发**：卡莉的《大刀纵劈》（2 骰）、《大刀横斩》（2 骰）、《大刀直刺》（3 骰）核心循环为「若本页至少造成 8 点伤害 → 其余同名书页费用 -1，并抽 1 张书页（横斩为恢复 2 点光芒）」；《血雾弥漫》《尸横遍野》亦为专属高额 E.G.O. 书页；默心《不可预测的复现》同样需要「本页累计造成 > 30 点伤害 → 恢复 3 点光芒并抽 1 张牌」。
2. **同名书页动态费用修改**：现有 `costModifierExpr` 仅支持基于状态表达式实时求值，无法表达「本次战斗中其余同名书页持续 -1 费」或「本幕减费」这类挂在书页实例上的持续改费。
3. **「最强之人」无限速度骰（∞）**：卡莉招牌被动「最强之人」需要在每一幕开始时将自身数值最低的速度骰子设为无限大（∞），优先调度并可转移任意敌人目标。

### 2. Schema 与积木扩展（`codex/block-schema.js`、`codex/block-executor.js`）
1. **`skill_lor` 新增书页结束钩子字段**（与 `onUse` / `onCombatStart` / `onDiscard` / `onOneSided` 并列）：
   ```js
   onPageEnd: validateBlockList(asset.onPageEnd ?? [], 0, 'onPageEnd'),
   ```
2. **`BLOCK_CATALOG` 新增两个原子积木**：
   - **`modifyPageCost`**（`group: 'character'`）：动态修改书页实例费用
     - `who`: `select` (`'self' | 'target'`, 默认 `'self'`)
     - `scope`: `select` (`'same_name_in_hand' | 'same_name_all' | 'this_page' | 'all_in_hand'`, 默认 `'same_name_in_hand'`)
     - `pageName`: `text`（可选；留空时默认取当前结算书页名 `state.context.currentPageName`）
     - `delta`: `expr`（如 `'-1'`）
     - `minCost`: `expr`（默认 `'0'`）
     - `duration`: `select` (`'this_scene' | 'encounter'`, 默认 `'encounter'`)
   - **`setMinSpeedDieInfinite`**（`group: 'dice'`）：将目标自身当前幕最低速度骰标记为无限（`infinite: true`）
     - `who`: `select` (`'self'`, 默认 `'self'`)
     - `duration`: `select` (`'this_scene'`, 默认 `'this_scene'`)
3. **`codex/block-executor.js` 上下文注入**：
   - 在 `onPageEnd` 执行时向 `event` 注入以下只读汇总字段，供 `if` 积木直接判断：
     - `event.pageDamageDealt`：本书页所有骰子累计对目标造成的有效 HP 伤害总和；
     - `event.pageStaggerDealt`：本书页所有骰子累计对目标造成的混乱伤害总和；
     - `event.pageName` / `event.pageId`：当前结算书页名称与 ID；
   - 例：卡莉《大刀直刺》的 `onPageEnd` 可直接配置为：
     ```json
     [
       {
         "op": "if",
         "condition": "event.pageDamageDealt >= 8",
         "then": [
           { "op": "modifyPageCost", "who": "self", "scope": "same_name_all", "delta": "-1", "minCost": "0", "duration": "encounter" },
           { "op": "drawCards", "who": "self", "amount": "1" }
         ],
         "else": []
       }
     ]
     ```

### 3. 引擎与持久化接入
- **`engine/modes/lor.js`**：
  - `resolveLorAction` 在双方该书页全部骰子结算结束后，按真实扣血量累计 `pageDamageDealt` 与 `pageStaggerDealt`；
  - 若 `attackerSkill.onPageEnd` 或 `defenderSkill.onPageEnd` 非空，分别以对应阵营身份调用 `executeBlockList` 并把产生的 `costModifiers`、`drawCards`、`modifyResource` 效果收集进结算结果对象（由上层回合控制器统一应用到牌堆与手牌）。
- **`engine/lor-deck.js`**：
  - 为书页实例支持可选字段 `costDelta`（整数，默认 `0`）与 `sceneCostDelta`（幕末清零，默认 `0`）；
  - 新增纯函数 `getEffectivePageCost(page, actor, state)`：`Math.max(minCost, (page.cost ?? 0) + (page.costDelta ?? 0) + (page.sceneCostDelta ?? 0) + evalCostModifierExpr(page, ...))`；
  - 新增纯函数 `applyPageCostDelta(actor, { scope, pageName, pageId, delta, minCost, duration })`：按作用域更新 `handPages` / `deck` / `discardPile` 中匹配书页实例的费用偏移；
  - 幕末清理 `onSceneEnd` 时将所有实例的 `sceneCostDelta` 归零，`duration: 'encounter'` 的 `costDelta` 保持至本场结束。
- **`engine/action-scheduler.js`**：
  - 支持速度骰对象属性 `infinite: true`；排序比较时 `infinite: true` 严格高于任意有限整数速度值，并允许在调度规则中转移/拦截任意敌人目标。
- **被动生命周期钩子**：
  - `key_page_lor.passives` 中携带 `effect` 资产时，在 `onSceneStart`、`onPageEnd`、`onDamageDealt` 时机执行（用于承载「最强之人」每幕自动将数值最低的速度骰设为无限大、「红雾传说」情感等级 IV 置入《E.G.O展现》等机制）。
- **`storage/temporary-workspace.js`**：
  - 在 `metadataJson` 中随手牌/牌堆/弃牌堆实例持久化 `costDelta` 与 `sceneCostDelta`，以及速度骰的 `infinite` 标记。

### 4. 最小冒烟测试
新增 4 条核心断言（放入 `tests/lor-deck.test.mjs` 或新文件 `tests/lor-page-hooks-and-speed.test.mjs`）：
1. 3 骰《大刀直刺》本页累计造成 ≥ 8 点伤害时触发 `onPageEnd`，同名书页 `costDelta` 变为 `-1`（2 费 → 1 费）并抽 1 张牌；本页累计仅造成 7 点伤害时不触发；
2. 多次触发 `modifyPageCost` 后实际费用被钳制在 `minCost: 0`，且 `duration: 'encounter'` 的减费跨回合持久化；
3. 默心《不可预测的复现》单页累计造成 > 30 点伤害时触发回 3 光 + 抽 1 张牌；
4. 「最强之人」被动在幕开始时将单位最低速度骰标记为 `infinite: true`，调度优先级高于任意普通高速骰（如 99）。

---

## P1-4：LoR 多速度骰行动槽、被动/情感增骰与自动拼点转移链推导

### 1. 现象与根因
1. **`ui/combat-bindings.js:784` 只为每名单位生成 1 个行动槽**：`initializeSlots()` 执行 `combatants().map(member => createSlotModel(String(member.id)))`，完全忽略了 `actor.speedDice`（如卡莉 3 颗速度骰、默心 3 颗速度骰）、被动增骰（如 `速战速决 3`）以及情感等级增骰；
2. **`ui/combat-chain-derivation.js:39-57` 无法处理多行动槽常见场景**：一旦出现「多个槽位指向同一目标锚点，但锚点没有唯一互指」，或者「锚点与成员速度关系需要按 LoR 速度转移规则拆分」，就会直接抛错逼玩家手写高级目标链 JSON。

### 2. 精确修改清单
1. **`engine/lor-mechanics.js`**：
   - 新增纯函数 `computeEffectiveSpeedDice(actor)`：
     - 读取基础 `actor.speedDice`（缺省 `[{ min: 2, max: 6 }]`）；
     - 叠加被动增骰（支持 `passive.speedDieBonuses` 结构 `{ baseBonus?: number, emotionThreshold?: number, bonusAtEmotion?: number }`，例如 `速战速决 3`：`{ baseBonus: 1, emotionThreshold: 3, bonusAtEmotion: 1 }`）；
     - 叠加 LoR 情感等级增骰：当 `emotionLevel >= 4` 且未禁用时额外 `+1` 颗速度骰（总上限钳制在 `6` 颗）；
     - 若存在 `setMinSpeedDieInfinite` 效果，则在每幕掷速后将当前数值最低的速度骰标记为 `infinite: true`（排在调度最前）。
2. **`ui/combat-bindings.js`**：
   - `initializeSlots()` 改为按每名存活单位的有效速度骰数量自动生成全部行动槽（例如 3 槽 vs 3 槽），在各骰 `[min, max]` 内自动掷速（无限骰显示 `∞`）；
   - 默认目标分配改为智能错开配对（尽量优先一一对应敌方槽位，超出部分循环指向）；
   - 每张行动槽下拉列表允许选择「跳过本骰（不出牌）」，并在角色信息条旁实时显示「**已分配光芒 / 当前光芒**」（超费时标红提醒）；
   - 手动「添加行动槽」按钮保留，作为调试/特殊机制逃生口。
3. **`ui/combat-chain-derivation.js`**：
   - 升级 `deriveSimpleCombatChains(slots)` 以符合 LoR 速度转移 / 拦截规则：
     - **规则 A（互指优先）**：若锚点与某指向者互指，优先以该指向者作为拼点对象 `clashSlotId`；
     - **规则 B（高速拦截 / 转移）**：若锚点无互指，但指向者中存在速度严格高于锚点（或 `infinite: true`）的槽位，则自动选速度最高者作为 `clashSlotId`（按 LoR 规则拦截拼点），其余指向者转为单方面打击（`orderedSlotIds` 保留顺序）；
     - **规则 C（均不高于锚点）**：所有指向者均不高于锚点速度时，不再抛错，而是各自独立作为单方面行动槽结算；
     - 若用户显式填写了非空高级 `chains` JSON，依然优先采用用户配置。
4. **非玩家单位自动选牌（原生支持玩家独狼 1v1 / 1vN，不依赖场上有盟友）**：
   - 新增纯函数 `autoAssignNonPlayerSlots(slots, combatants, rng)`：
     - 对所有**非玩家单位**（敌方必填托管；若场上存在盟友单位同样默认托管，并允许玩家随时手动改选覆盖）的每颗速度骰，在当前手牌与剩余光芒预算内确定性挑选可负担的书页（光芒不足则自动设为「跳过本骰 / 不出牌」），并在存活的敌对槽位间合理分配目标；
     - 玩家**单人迎战 1v1 / 1vN** 时无需任何盟友即可开打，只需专心配置自己角色的各颗速度骰即可一键结算（仍保留手动调整敌方出牌的能力供调试）。

### 3. 最小冒烟测试（`tests/combat-chain-derivation.test.mjs`）
1. `3v3` 多槽互指 + 单方面混排自动生成合法拼点链，零抛错；
2. 锚点指向别处但被高速槽（含 `infinite: true`）指向时，自动判定高速槽拦截拼点；
3. 多个低速槽同时指向高速锚点时，各自作为单方面行动槽结算，不再抛「请手写 JSON」错误；
4. `computeEffectiveSpeedDice` 验证 `速战速决 3` 在情感等级 `0`（基础 +1）与情感等级 `3`（再 +1）下的准确速度骰数，以及情感 `>= 4` 与总上限 `6` 钳制。

---

## P1-5：战斗面板 ↔ SillyTavern 会话无缝推演闭环（逐幕推进 + 整场总推演）

### 1. 现象与根因
1. **`ui/combat-bindings.js:1224-1233` 结算后无剧情推进闭环**：点击「结算回合」仅刷新面板日志并静默派发 `notifyRoundResolved` 回写 MVU，**不会**自动把战斗结果带回 SillyTavern 会话让 AI 接着写演出，导致「面板打面板的、剧情走剧情的」极度割裂；
2. **`runtime/prompt-injector.js` 与 `endEncounter` 丢失多回合/终局战报**：`getLatestCombatReportMemoryBlock()` 只读取活跃工作区的**最新 1 回合**战报；连打多幕会覆盖前几幕过程，点击「结束战斗」释放工作区后甚至直接返回空串，无法支持「整场打完再一次性让 AI 整体推演」。

### 2. 精确修改清单
1. **`runtime/CombatRuntimeService.js` 与存储适配层**：
   - 在活跃工作区元数据中维护有界数组 `roundReports: Array<{ round, text, narrated: boolean }>`（最多保留 `32` 幕，超限滚动淘汰最旧记录）；
   - 每次 `resolveEncounterRound` 成功后追加当幕精简战报（`narrated: false`）；
   - 在 `endEncounter` 释放临时工作区**之前**，将整场未演出回合（或完整汇总）写入一次性待消费字段 `pendingSettledReport`（按 `chatId` 隔离存储于 `chat_metadata` 或适配器持久区）；
   - 新增方法：
     - `getCombatReportForPrompt({ scope = 'unseen' } = {})`（支持 `'unseen'` 未演出累计、`'latest'` 最新 1 幕、`'full_encounter'` 整场完整战报；若无活跃战斗则返回 `pendingSettledReport`）；
     - `markReportsNarrated()`（将活跃 `roundReports` 标为已演出，并消费清除 `pendingSettledReport`）。
2. **`runtime/prompt-injector.js`**：
   - 优先调用 `getCombatReportForPrompt({ scope: 'unseen' })` 注入所有未演出回合的累计战报（无论是逐幕推进还是连打多幕后一次推演，AI 都能看到完整过程）；
   - 若无活跃战斗但存在 `pendingSettledReport`，注入整场终局汇总战报；生成触发后自动标记已消费（避免后续日常对话反复注入旧战报）。
3. **`ui/combat-panel.html`、`ui/combat-bindings.js`、`index.js`**：
   - 面板操作栏新增 4 个控件（对齐原卡流畅的交接体验）：
     - **「📤 带本幕战报推进」按钮**：确认 MVU 回写完成后，立即向主会话交接本幕/未演出累计战报并触发 AI 续写；
     - **「🏁 结束战斗并带整场战报推进」按钮**：结束战斗、回写终局 MVU（`战斗.进行中 = false`），保留 `pendingSettledReport` 并立即触发 AI 一次性写出完整战斗结局；
     - **「🏃 脱战并交接剧情」按钮**：标记本场以「脱战/撤离」收尾，回写终局 MVU 并交接 AI 续写脱离描写；
     - **可选开关 `☑ 回合结算后自动推进剧情`**（默认关闭，持久化到 `extension_settings[EXTENSION_NAME]`）：开启后每次点完「结算回合」自动折叠面板并触发会话生成。
   - **交接消息格式与触发回退链**（参考原卡 `createChatMessages` + `triggerSlash('/trigger')`）：
     1. 组装精简结构化摘要：`<战斗结算 第X幕> ...（关键动作、存活名单、剩余 HP/混乱与结果类型：结算/脱战）... </战斗结算>`，并附带指令「`本场战斗已由系统在本地完成数值结算，请据此续写剧情，不要重新计算数值。`」（完整逐骰明细继续通过 `setExtensionPrompt` 隐式注入避免刷屏）；
     2. 优先派发自定义事件 `thecity_combat:handoff_to_chat` 交由角色卡桥接处理；若未接管且宿主存在酒馆助手 API，则直接调用 `createChatMessages([{ role: 'user', message }], { refresh: 'affected' })` + `triggerSlash('/trigger')`；若均不可用，则优雅回退为填入 `#send_textarea` 并触发 `#send_but`；
     3. 触发成功后调用 `markReportsNarrated()` 并清除 `pendingSettledReport`，防止污染后续日常剧情。
   - **i18n 对称**：在 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 中成对补齐新增按钮、开关与状态提示文案。

### 3. 最小冒烟测试（`tests/dual-storage-runtime.test.mjs`）
1. 连续结算第 1、2 幕后，未标记演出时 `getCombatReportForPrompt({ scope: 'unseen' })` 同时包含第 1、2 幕战报；调用 `markReportsNarrated()` 后不再重复返回旧幕；
2. `endEncounter` 释放临时工作区后，仍能读到 `pendingSettledReport`；消费清除后返回空串，不污染后续日常剧情；
3. `prompt-injector.js` 正确区分活跃未演出累计战报与终局待消费战报。

---

## P2：资产还原与可选优化备忘

### 1. 默心（解放-LoR）资产包还原规格（待 P1-1 / P1-2 就绪后执行）
按用户原始设定 `liberatedEdition_LoR.txt` 还原 `默心_解放LoR资产包.json`（移出混入默认 9 张卡组的《枢密使》《动力剑》）：
- **开局固定手牌 (`startingHandPageIds`)**：`镜反`（4 费专属战斗书页）
- **原始固定 9 张主卡组 (`stance_origin`，「原始固定组」)**：
  1. `劣化妖灵` ×2
  2. `灰雾` ×2
  3. `线` ×1
  4. `冲击充能` ×2
  5. `极限速射` ×1
  6. `沉寂` ×1
- **额外可选架势组 (`stance_extra`，「解放武装组」)**：包含 `不可预测的复现`、`龙鳞装甲`、`纳米飞刃`、`质量守恒` 与装备书页 `古老规则`（若剧情需要也可另建「外部武装组」放 `枢密使`、`动力剑`，绝不污染原始固定 9 张）。
- **E.G.O. 书页池示例**：预留哲学层隐藏条件 E.G.O. 槽位（仅限哲学层、情感 III 且妖灵 ≥ 10 时移除「心之锁」并展现 E.G.O.；情感 V 时进一步解放）。

### 2. 红姐（「殷红迷雾」卡莉 / Gebura）原版被动与战斗书页纠偏规格（均采用灰机 Wiki 官中译名，待 P1-1 / P1-3 就绪后执行）
此前导入 `TheCity-Player-Codex` 的 `lor.key_page.gebura` 及其 5 张书页为**简化占位版**（如《大刀直刺》仅 2 骰、《尸横遍野》仅 1 骰占位，且缺少累计伤害减费、抽牌/回光与无限速度骰被动），须按原作官中译名还原：
- **核心书页被动**（《殷红迷雾》核心自带）：
  - `红雾传说`（唯一被动）：允许使用固有 E.G.O. 书页；每幕开始时若情感等级达到 4 级，将 1 张 2 费《E.G.O展现》置入手中（每舞台限 1 次）；
  - `最强之人`：每幕开始时将自身数值最低的速度骰子设为 **无限大（∞）**（依赖 P1-3 `setMinSpeedDieInfinite`）；
  - `后发制敌`：下令战斗时获得 1 颗斩击反击骰子（4~8，每幕限 1 次）；
  - `速战速决 3`：速度骰子 +1，情感等级达到 3 级后额外 +1。
- **语言层 5 张楼层共享 E.G.O. 书页**（灰机 Wiki 官中译名，不属于红姐核心被动，应归入 `egoConfig.scope = 'floor'` 的楼层共享 E.G.O. 池）：
  - `猩红创痕`（1 费，小红帽雇佣兵：3 幕内与小红帽雇佣兵同化）；
  - `郁蓝创痕`（5 费，大坏狼：多骰积攒伤害后一次性爆发结算）；
  - `笑靥`（4 费，微笑的尸山：群体攻击-交锋 7~14，命中这一幕施加 2 层虚弱与破绽）；
  - `渴血症`（5 费，诺斯费拉图：17~28，命中回 5 血、自身下幕 1 强壮、目标下幕 1 强壮与 5 流血；*注：红舞鞋《血红欲望》属文学层，勿混淆*）；
  - `拟态`（5 费，一无所有：19~35，击中按伤害量吸血，命中下幕施加 10 层流血）。
- **「殷红迷雾」专属战斗书页与固有 E.G.O. 书页纠偏清单**（灰机 Wiki 官中译名）：
  1. `大刀纵劈`（2 费，**2 骰**斩击）+ `onPageEnd`：若至少造成 8 点伤害，抽取 1 张书页并使其余同名书页费用 -1；
  2. `大刀横斩`（2 费，**2 骰**斩击）+ `onPageEnd`：若至少造成 8 点伤害，恢复 2 点光芒并使其余同名书页费用 -1（命中下幕施加流血）；
  3. `大刀直刺`（2 费，**3 骰**穿刺）+ `onPageEnd`：若至少造成 8 点伤害，抽取 1 张书页并使其余同名书页费用 -1；
  4. `屏息凝神`（2 费，防御/辅助）：命中时下一幕使自身获得 3 层强壮；
  5. `陷阵之志`（3 费，强力单体）：击杀目标或使其混乱时，随机对另一敌方再次使用本书页；
  6. `E.G.O展现`（2 费，固有 E.G.O. 触发页，放入 `egoPageIds` 池）；
  7. `血雾弥漫`（5 费，固有 E.G.O. 书页，击中随机摧毁目标即将使用的 1 张书页，放入 `egoPageIds` 池）；
  8. `尸横遍野`（6 费，固有 E.G.O. 书页，群体攻击-清算 28~42，命中下幕施加 5 层流血，放入 `egoPageIds` 池）。

### 3. 可选优化（不阻塞 Phase 4）
- **`engine/stagger.js` 负抗性吸收治疗**：支持 `< 0` 倍率将伤害转为回复（如 `-0.5` 吸收 50% 伤害回血），需同步核查 `tests/lor-mechanics.test.mjs`。
- **角色卡侧弹窗防跑飞**（属于外部卡脚本，不在本仓库）：`人格库界面` / `状态编辑器` 从 `localStorage` 恢复位置时钳制在视口范围内。

---

## 验收标准与验证命令

每完成一个阶段，在仓库根目录 `E:\VSCODE\amily\ST-TheCity-Combat` 执行：

```powershell
node tests/run-tests.mjs
```

### 完成检查表
- [ ] **P0-1**：`amily2` 模式下 `groupId` / `actorTableId` 使用 `the-city-combat:` 前缀，模拟与真实 Amily2Bus 均不再报命名空间错误；`standalone` 模式与默认 `createCombatTemporaryIds(id)` 仍保持 `combat:` 前缀。
- [ ] **P0-2**：默心（`3890/3890`）vs Gebura（`120/120`）命中核心书页后进入 LoR 精确为 `130/70` vs `150/85`，按比例双向回写。
- [ ] **P0-3**：LoR 模式下 `external-bridge.js` 与 `lorebook-binding.js` 统一基准 `attackLevel = defenseLevel = 1`，彻底消除 `90 vs 1` 起手 `+29` 及核心书页 `level` 差导致的隐藏威力加成；LC 模式不受影响。
- [ ] **P1-1**：`egoPageIds` 不占 9 张牌库上限，情感等级解锁与硬币冷却工作正常，UI 独立栏展示清晰。
- [ ] **P1-2**：`stanceDecks` 与 `startingHandPageIds` 校验、切换、持久化正常，正文武器不再改动固有卡组。
- [ ] **P1-3**：`onPageEnd` 累计伤害阈值触发、`modifyPageCost` 实例减费持久化与 `infinite: true` 速度骰调度全部工作正常。
- [ ] **P1-4**：LoR 多速度骰行动槽（含 `速战速决 3` 与情感增骰）自动展开，光芒分配实时统计，`deriveSimpleCombatChains` 自动支持高速转移拦截，且非玩家单位支持自动选牌（原生适配玩家独狼 1v1 / 1vN）。
- [ ] **P1-5**：支持多回合累计未演出战报与 `pendingSettledReport` 终局保留，面板可一键「推进 / 结算 / 脱战」或自动带 `<战斗结算>` 交接触发 SillyTavern 会话续写剧情（兼容 `createChatMessages` + `/trigger` 与无酒馆助手回退）。
- [ ] **全量测试 & i18n**：`node tests/run-tests.mjs` 0 fail，中英双语键完全对称，无未处理警告或 BOM 字符。
