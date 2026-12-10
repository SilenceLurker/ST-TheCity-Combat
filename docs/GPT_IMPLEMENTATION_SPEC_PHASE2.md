# ST-TheCity-Combat Phase 2 纯逻辑施工接口文档（供 GPT 实现）

> **分工边界**：本文档仅包含**纯 JavaScript 逻辑模块与单元测试**，**不要编写任何 HTML/CSS 或 UI 界面代码**（UI 由人工/另一侧负责）。
> **工作目录**：`E:\VSCODE\amily\ST-TheCity-Combat`
> **运行环境**：Node.js 20+ ESM（`"type": "module"`）& SillyTavern 浏览器 ESM。
> **验证命令**：在 `ST-TheCity-Combat` 目录下运行 `npm test`（当前已有 81 个通过用例，禁止破坏现有测试）。

---

## 全局硬性约束（Guardrails）

1. **零外部依赖 & 纯 ESM**：不引入 npm 第三方包；所有模块仅使用标准 ES2022 语法。
2. **禁止动态代码执行**：严禁使用 `eval`、`new Function` 或任意脚本字符串执行；所有技能/状态效果必须经 `codex/block-executor.js` 执行。
3. **不修改 Amily2 仓**：禁止改动 `ST-Amily2-Chat-Optimisation-Dev` 中任何文件。
4. **可注入依赖（方便 Node 单测）**：所有涉及 SillyTavern 世界书 API 的模块必须支持构造函数/参数注入底层 WorldInfo Provider，在 Node 单测中不依赖浏览器全局对象即可 100% 跑通。
5. **保持 UTF-8 无 BOM 编码**。

---

## 模块 A：世界书资产读写层 & 个人书页库 / 战利品结算

### A.1 新增文件清单

1. `codex/worldinfo-adapter.js`
2. `codex/library-store.js`
3. `codex/loot-resolver.js`
4. `tests/codex-worldinfo-loot.test.mjs`

### A.2 `codex/worldinfo-adapter.js` 接口契约

将 `codex/block-schema.js` 中定义的三类资产（`effect` / `skill_lor` / `skill_lc`）以及新增的 `actor`（角色/敌人模板，见下）与 SillyTavern 世界书条目双向序列化。

#### 条目识别标记
- 世界书条目的 `comment`（标题）统一带前缀：`[TheCity:<kind>] <name>`（如 `[TheCity:skill_lor] 余光倾泻`）。
- 世界书条目的 `content` 存标准 JSON 字符串，外层必须包含 `format: 'thecity.codex.asset'` 与 `asset: <validatedAsset>`。
- 默认 `disable: true`（仅作结构化资产存储，不自动污染主模型世界书注入上下文，由战斗引擎按需投影）。

#### 必须导出的函数
```js
export const WORLDINFO_ASSET_FORMAT = 'thecity.codex.asset';

/** 将资产序列化为世界书条目对象（校验失败抛错） */
export function serializeAssetToWorldInfoEntry(asset, existingUid = undefined)
// 返回: { uid, key: [asset.id, asset.name], comment: `[TheCity:${asset.kind}] ${asset.name}`, content: JSON.stringify(...), disable: true, constant: false }

/** 解析单条世界书条目；非本插件格式返回 null；格式损坏抛带 code 的 Error */
export function parseWorldInfoEntryToAsset(entry)

/** 创建可注入底层读写器的适配器 */
export function createWorldInfoCodexAdapter({
    loadWorldInfo,   // async (bookName) => { entries: Record<string, Entry> } | null
    saveWorldInfo,   // async (bookName, data) => void
    listWorldNames,  // async () => string[]
} = {})
```

适配器实例方法：
- `async readAssetsFromBook(bookName)` → `{ bookName, assets: Asset[], errors: Array<{ uid, message }> }`
- `async upsertAssetToBook(bookName, asset)` → `{ bookName, uid, asset }`（按 `asset.id` 幂等覆盖或新增）
- `async removeAssetFromBook(bookName, assetId)` → `{ removed: boolean }`
- `async scanAvailableBooks()` → 返回包含至少一条 `thecity.codex.asset` 的世界书名称列表

### A.3 `codex/library-store.js` 接口契约（玩家个人书页库）

管理玩家已解锁/收藏的技能卡（战斗书页）与效果资产，默认写入玩家专属世界书 `TheCity-Player-Codex`（无世界书 provider 时回退到内存/注入的 `localStore`）。

```js
export const DEFAULT_PLAYER_CODEX_BOOK = 'TheCity-Player-Codex';

export function createPlayerLibraryStore({
    worldInfoAdapter = null,
    bookName = DEFAULT_PLAYER_CODEX_BOOK,
    fallbackStorage = null, // 可选 { getItem, setItem }
} = {})
```

实例方法：
- `async listUnlockedAssets({ kind, system, tier } = {})` → 返回经过 `evaluateAssetPowerBudget` 附加 `budget` 信息的资产列表（支持按 `kind` / `system` / `tier` 筛选）
- `async hasAsset(assetId)` → `boolean`
- `async unlockAssets(assets = [])` → `{ added: Asset[], skippedDuplicates: string[] }`（严格校验 + `exiledToOutskirts` 为 `true` 的超模卡禁止入玩家库并记入 `rejected`！）
- `async removeAsset(assetId)` → `{ removed: boolean }`

### A.4 `codex/loot-resolver.js` 接口契约（接待胜利掉落结算）

```js
/**
 * 根据被击败敌人的掉落表 + 确定性 SeededRandom 结算本次战斗获得的技能卡/效果。
 *
 * lootEntry 结构:
 *   { assetId: string, dropMode: 'guaranteed' | 'first_clear' | 'chance', chance?: number (0..1) }
 */
export function resolveEncounterLoot({
    defeatedEnemies = [],   // [{ id, name, lootTable: LootEntry[] }]
    assetCatalog = new Map(), // Map<assetId, Asset>（通常从战斗角色卡绑定世界书读取）
    alreadyUnlockedIds = new Set(),
    rng,                    // engine/random.js 的 SeededRandom 实例
} = {})
// 返回:
// {
//   drops: Asset[],
//   skippedAlreadyOwned: string[],
//   missingAssetIds: string[],
//   summaryLines: string[],
// }
```

---

## 模块 B：LoR 引擎层深化（情感币 + 混乱致命 ×2.0 + 积木效果接入）

### B.1 涉及文件

1. `engine/lor-mechanics.js`（新增：纯确定性情感币与混乱状态机）
2. `engine/modes/lor.js`（扩展：保持向后兼容，允许传入可选 `staggered` / `emotionState` / `diceBlocks`）
3. `tests/lor-mechanics.test.mjs`（新增单测）

### B.2 `engine/lor-mechanics.js` 接口契约

#### 1. 情感币系统（Emotion Coins — 引擎层自动统计）
- **规则**：
  - 骰子投出**最大值**（`rolled === max && min < max`）或 **拼点胜利** → `positive += 1`；
  - 骰子投出**最小值**（`rolled === min && min < max`）或 **拼点失败** → `negative += 1`；
  - 默认情感升级阈值：`[3, 3, 5, 7, 9]`（情感等级 `0 -> 5`）。
- **必须导出的纯函数（不可变返回新状态）**：
```js
export const DEFAULT_EMOTION_THRESHOLDS = Object.freeze([3, 3, 5, 7, 9]);

export function createEmotionState(overrides = {})
// => { level: 0, positive: 0, negative: 0, totalCoins: 0, pendingLevelUp: false, lean: 'neutral' }

export function recordDieRollEmotion(state, { rolled, min, max })
export function recordClashOutcomeEmotion(state, outcome /* 'win' | 'lose' | 'draw' */)
export function advanceEmotionLevelIfReady(state, thresholds = DEFAULT_EMOTION_THRESHOLDS)
// 当本级已攒币 >= thresholds[level] 时 level += 1，并根据本级 positive vs negative 设置 lean: 'positive' | 'negative' | 'neutral'
```

#### 2. 混乱状态机（Stagger — 引擎层统一结算）
- **规则**：
  - `stagger` 降至 `<= 0` 时，立即进入 `staggered = true`（`stagger = 0`），该角色**所有抗性倍率强制覆盖为 `2.0`（致命 Fatal）**，并标记 `skipRemainingActions = true`；
  - 混乱持续至**下一幕结束**（调用 `onSceneEndStaggerRecovery(state)`），恢复满混乱抗性 `stagger = maxStagger` 且 `staggered = false`。
- **必须导出的纯函数**：
```js
export function applyStaggerDamage(actorState, amount)
// => { state: nextActorState, staggerLoss, triggeredStaggerNow: boolean }

export function getEffectiveResistanceMultiplier(actorState, baseResistance = 1.0)
// 若 actorState.staggered === true 恒返回 2.0，否则返回 baseResistance

export function onSceneEndStaggerRecovery(actorState)
// 若本幕开始时已处于 staggered，则幕末解除混乱并恢复 stagger = maxStagger
```

#### 3. 积木效果桥接（将 `codex/block-executor.js` 接入单颗骰子/技能钩子）
```js
export function runDieHookBlocks({
    dieSpec,         // codex/block-schema.js 中的 LoR die 对象
    hookName,        // 'onRoll' | 'onClashWin' | 'onClashLose' | 'onHit' | 'onEvadeSuccess' | 'onBlockSuccess'
    selfActor,
    targetActor,
    eventPayload = {},
})
// 内部调用 executeBlockList(dieSpec?.hooks?.[hookName] || [], { mode: 'skill', self: selfActor, target: targetActor, event: eventPayload })
// 返回 { state, trace, modifiers }
```

---

## 验收测试清单（GPT 实现后必须全部通过）

1. `npm test` 原有 **81 个通过用例全部保持通过（0 失败）**。
2. `tests/codex-worldinfo-loot.test.mjs` 至少覆盖：
   - 三类资产（`effect` / `skill_lor` / `skill_lc`）写入世界书 → 读取还原完全一致，且 `disable === true`；
   - 非本插件世界书条目被安全忽略（返回 `null`），损坏 JSON 报错不崩溃；
   - 玩家书页库按 `asset.id` 幂等解锁、去重，且**触发郊区驱逐（`exiledToOutskirts === true`）的超模卡被拒绝写入玩家库**；
   - 战利品结算 `guaranteed` / `first_clear` / `chance`（使用 `SeededRandom` 验证同种子结果 100% 可复现）。
3. `tests/lor-mechanics.test.mjs` 至少覆盖：
   - 投出最大值/拼点胜产出正面情感币，投出最小值/拼点败产出负面情感币，达到阈值升级并正确判定 `lean`；
   - 混乱抗性归零立即触发 `staggered = true`、抗性倍率强制变为 `2.0`、下一幕结束自动恢复满混乱抗性；
   - `runDieHookBlocks` 正确执行内置预设 `lor.page.light_barrage` 的 `onRoll` 条件循环与 `onHit` 下一幕流血施加。
