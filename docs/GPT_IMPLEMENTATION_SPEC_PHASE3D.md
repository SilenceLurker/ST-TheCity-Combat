# GPT 纯逻辑实现规范（Phase 3D：世界书号段合并、`{{user}}`/`{{char}}` 自动绑定、Amily2 托管指针预留与出战装载器）

> [!IMPORTANT]
> **给 GPT 的严格约束（请逐条遵守）**：
> 1. **纯逻辑范围**：本次仅编写核心纯 JS 逻辑、`i18n` 对称词条与精简冒烟测试；**禁止修改任何 UI、HTML、CSS 或 `index.js`、`ui/`、`assets/`、`ST-Amily2-Chat-Optimisation-Dev/`、`amily-remote-source/`**（前端酒馆世界书 API 对接与界面交互后续在另一侧统一接入）。
> 2. **零外部依赖 & 纯 ESM**：项目使用原生 ES Modules（`node tests/run-tests.mjs`），不得引入第三方 npm 包或 Node 专有内置模块（须同时兼容浏览器 ESM 与 Node 20+）。
> 3. **向后兼容 & 零回归**：仓库当前已有 **`219` 个通过用例（含原有 2 项 TODO）** 必须 100% 保持通过；特别注意 `tests/codex-worldinfo-loot.test.mjs` 第 88 行校验了“**更新已有条目时必须保留原有 `uid` 与宿主元数据**”，不得破坏该语义。
> 4. **双语 i18n 对称性**：所有新增 key 必须在 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 中**成对补齐且键结构完全对称**（`tests/squad-and-i18n.test.mjs` 会校验）。
> 5. **测试保持精简**：新增单测文件 `tests/phase3d-lorebook-binding.test.mjs` **严格控制在 5～6 个核心冒烟测试**，验证主流程与关键边界即可，**不要堆砌大量冗余细碎测试**。
> 6. **文件编码**：所有修改或新增文件均保存为 **UTF-8（无 BOM）**。

---

## 模块一：`codex/worldinfo-adapter.js` 与 `codex/library-store.js` 双层号段隔离（全局已收集藏书库 vs 随身出战配装书）

### 1.1 导出常量与适配器扩展（`codex/worldinfo-adapter.js`）
- 导出两套号段常量：
  ```js
  export const THECITY_UID_RANGE = Object.freeze({ start: 9000, end: 9199 });      // 角色/人设随身配装书尾部号段
  export const COLLECTION_UID_RANGE = Object.freeze({ start: 0, end: 99999 });      // 全局“已收集”独立世界书大容量号段
  ```
- 扩展 `createWorldInfoCodexAdapter({ loadWorldInfo, saveWorldInfo, listWorldNames, uidRange = THECITY_UID_RANGE } = {})`：
  - 校验 `uidRange` 合法性（`Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < end`）。
  - 随身配装书默认预留 `uidRange.end`（`9199`）作为可选 RP 摘要槽位，战斗资产条目使用 `[uidRange.start, uidRange.end - 1]`（默认 **`9000..9198`**）。
  - 扩展 `upsertAssetToBook(bookName, asset, options = {})` 允许单次调用传入 `{ uidRange, reserveSummarySlot }` 覆盖（例如写入全局已收集库 `TheCity-Player-Codex` 时传入 `{ uidRange: COLLECTION_UID_RANGE, reserveSummarySlot: false }`，避免受 199 条上限约束）。

### 1.1B 全局“已收集”独立世界书扩展（`codex/library-store.js`）
- 继续复用 `DEFAULT_PLAYER_CODEX_BOOK = 'TheCity-Player-Codex'` 作为全存档共享的“**已收集**”独立世界书，**永不绑定到任何 `{{user}}` 人设或 `{{char}}` 角色卡**（所有条目均为 `disable: true, constant: false`，零对话上下文开销）。
- 扩展 `createPlayerLibraryStore({ worldInfoAdapter, bookName = DEFAULT_PLAYER_CODEX_BOOK, fallbackStorage = null, ensureBookExists = null, uidRange = COLLECTION_UID_RANGE } = {})`：
  - 首次向 `worldInfoAdapter` 写入前，若提供了 `ensureBookExists`，先调用 `await ensureBookExists(bookName)` 确保独立世界书已创建；
  - `upsertAssetToBook` 传入 `uidRange`（默认 `COLLECTION_UID_RANGE`，允许存储上万张已解锁/战利品掉落/工坊创作卡片）；
  - 除了已有的 `unlockAssets(assets)`（战利品解锁时按 `id` 去重跳过）外，新增 `upsertCollectedAsset(asset)`（在工坊中编辑已有收集卡片时允许覆盖更新，同时同样执行郊区超模门禁）。

### 1.2 更新与新增条目的号段/排序策略
- **更新既有资产条目（`upsertAssetToBook` 命中同 `asset.id` 时）**：
  - **保持既有 `key`、`uid` 与宿主扩展字段不变**（完全兼容 `tests/codex-worldinfo-loot.test.mjs` 既有断言）。
  - 若原有条目缺少 `displayIndex`，可按 `Number.isSafeInteger(Number(uid)) ? Number(uid) : uidRange.start` 补齐 `displayIndex`。
- **新增资产条目（未命中既有 `asset.id` 时）**：
  - 在 `[uidRange.start, uidRange.end - 1]`（`9000..9198`）内分配最小未被占用的整数 `uid`（同时检查 `book.entries` 的键与已有 `entry.uid`）。
  - 若号段已满无空位，抛出带 `code: 'CODEX_WORLDINFO_UID_RANGE_EXHAUSTED'` 的 `RangeError`。
  - 写入 `book.entries[String(uid)]` 时除保留既有 `serializeAssetToWorldInfoEntry` 字段（`disable: true`, `constant: false`）外，设置 **`displayIndex: uid`**，使其在酒馆原生世界书编辑器中自动沉底至底部区域，且不抢占用户 `0, 1, 2...` 的日常设定号段。

### 1.3 可选 RP 摘要条目同步：`adapter.syncRpSummaryEntry`
- 扩展 `parseWorldInfoEntryToAsset(entry)`：
  - 若 `entry.comment` 匹配 `/^\[TheCity:rp_summary\](?:\s|$)/i`，直接返回 `null`（**绝不能**当成损坏的 JSON 资产抛 `CODEX_WORLDINFO_JSON_INVALID`）。
- 在适配器返回对象上新增方法：
  ```js
  async syncRpSummaryEntry(bookName, {
      ownerName = '',
      keyPage = null,
      identity = null,
      skills = [],
      enabled = false,
  } = {})
  ```
  - 固定使用槽位 `summaryUid = uidRange.end`（默认 `9199`），识别标识为 `comment` 以 `[TheCity:rp_summary]` 开头（以及 `uid === summaryUid` 的同标记条目）。
  - 当 `enabled !== true`：若目标世界书中存在该 `[TheCity:rp_summary]` 摘要条目则删除并保存（不存在时可空操作返回 `{ removed: false, updated: false }`）。
  - 当 `enabled === true`：生成**纯中文可读、不含任何 JSON/代码**的简明文本条目：
    - `uid: summaryUid`、`displayIndex: summaryUid`、`disable: false`、`constant: false`
    - `key`: `[ownerName, '战斗书页摘要', '核心书页'].filter(Boolean)`
    - `comment`: `[TheCity:rp_summary] ${ownerName || '角色'} 战斗配置摘要`
    - `content`: 按核心书页/人格名 + 已配书页/技能名称与 `rpDescription`（无 `rpDescription` 时简要回退 `description`）拼装精简文本，方便主模型在 RP 时参考招式表现。

---

## 模块二：`codex/lorebook-binding.js` 世界书自动绑定、尾部合并与 Amily2 托管指针

新建 `codex/lorebook-binding.js`（纯 ESM，零 DOM / 零浏览器全局直接依赖，全部通过注入 providers 运行）。

### 2.1 常量与命名工具
- `export const TC_COMBAT_BOOK_SUFFIX = '-TC-Combat';`
- `export function buildDedicatedCombatBookName(ownerName, fallback = 'Player')`
  - 清洗非法文件名/路径字符（如 `/ \ : * ? " < > |` 替换为 `_`，折叠连续空白，空串回退 `fallback`），截断长度确保加上 `-TC-Combat` 后不超过 64 字符，返回 `<sanitized>-TC-Combat`。

### 2.2 协调器工厂：`createLorebookBindingCoordinator(providers)`
接收注入的宿主能力对象（未提供可选钩子时优雅降级）：
```js
createLorebookBindingCoordinator({
    worldInfoAdapter,       // 必选：createWorldInfoCodexAdapter 实例
    createWorldBook,        // 可选 async (bookName) => boolean | void
    listWorldNames,         // 可选 async () => string[]
    getPersonaContext,      // 可选 async () => ({ name: string, lorebook: string })
    bindPersonaBook,        // 可选 async (bookName) => void
    getCharacterContext,    // 可选 async (characterRef) => ({ id, name, primaryBook: string, additionalBooks: string[] })
    bindCharacterBook,      // 可选 async (characterRef, bookName) => void
    getAmily2LorebookHost,  // 可选 () => ({ isPersonaManaged?: () => boolean|Promise<boolean>, getManagedBookName?: () => string|Promise<string>, registerPointer?: (pointer) => Promise<void> }) | null
} = {})
```

### 2.3 三路由解析：`resolveTargetBook({ scope = 'persona', characterRef = null, createIfMissing = true } = {})`
按以下规则决定目标世界书 `bookName` 与策略 `strategy`（返回 `{ scope, ownerName, bookName, strategy, additionalBooks, pointerRegistered, created }`）：

1. **`scope === 'persona'`（`{{user}}` 人设作用域）**：
   - 先探测 `amilyHost = typeof getAmily2LorebookHost === 'function' ? await getAmily2LorebookHost() : null`：
     - **策略 `'amily2_managed'`**：若 `amilyHost` 存在且（`await amilyHost.isPersonaManaged?.()` 为真，或 `amilyHost.registerPointer` 可用且当前策略启用了托管）：
       - 目标书名固定为专用书 `buildDedicatedCombatBookName(persona.name, 'User')`（即 `{{user}}-TC-Combat`）。
       - **绝不覆盖** `persona.lorebook`（不调用 `bindPersonaBook` 去顶掉由 Amily2 维护的总注入书）。
       - 当 `createIfMissing === true` 且专用书尚未存在时调用 `createWorldBook(bookName)`；如存在 `amilyHost.registerPointer`，调用其注册指针 `{ scope: 'persona', sourceBook: bookName, uidRange: THECITY_UID_RANGE, ownerName: persona.name }`，标记 `pointerRegistered: true`。
   - 否则按独立降级逻辑：
     - **策略 `'dedicated_bound'`**：若 `persona.lorebook` 为空，或其绑定名称本身已以 `TC_COMBAT_BOOK_SUFFIX` 结尾：
       - 目标书名为 `persona.lorebook`（若已为 `-TC-Combat`）或 `buildDedicatedCombatBookName(persona.name, 'User')`。
       - 若 `createIfMissing === true` 且尚未存在，调用 `createWorldBook(bookName)`；若 `persona.lorebook !== bookName`，调用 `bindPersonaBook(bookName)` 完成自动绑定。
     - **策略 `'tail_merged'`**：若 `persona.lorebook` 已绑定且**不是** `-TC-Combat` 专用书：
       - 保持用户原设定书绑定不动，直接返回 `bookName = persona.lorebook`，后续通过 `worldInfoAdapter` 仅在 `9000..9199` 尾部号段增量维护条目。

2. **`scope === 'character'`（`{{char}}` 角色卡作用域）**：
   - 读取 `charCtx = await getCharacterContext(characterRef)`，取 `primaryBook`（字符串）与 `additionalBooks`（去重数组）。
   - **策略 `'dedicated_bound'`**：若 `primaryBook` 为空，或已是 `*-TC-Combat`：
     - 目标书名为 `primaryBook` 或 `buildDedicatedCombatBookName(charCtx.name, 'Character')`；当 `createIfMissing === true` 且未存在时调用 `createWorldBook(bookName)`，未绑定时调用 `bindCharacterBook(characterRef, bookName)`。
   - **策略 `'tail_merged'`**：若 `primaryBook` 已绑定非 `-TC-Combat` 世界书，保持原绑定不动，目标 `bookName = primaryBook` 走 `9000..9199` 尾部维护。

### 2.4 双层世界书架构（全局已收集藏书库 ↔ 随身出战配装书）与读写方法
明确两类世界书的职责分工：
- **全局“已收集”独立世界书（`collectionBookName`，默认 `DEFAULT_PLAYER_CODEX_BOOK` = `'TheCity-Player-Codex'`）**：全存档共享，不绑定任何人设/角色，存放所有掉落解锁、工坊创作的书页/人格/状态（使用 `COLLECTION_UID_RANGE`）。
- **随身“出战配装”世界书（`<Name>-TC-Combat` 或原世界书 `9000..9199` 尾部）**：仅存放当前人设/角色当下**实际装备出战**的核心书页、人格与卡组（通常仅数条～二十余条，绝不沦为全量字典，且分享角色时随卡自洽）。

在 `createLorebookBindingCoordinator` 配置中增加可选字段 `collectionBookName = DEFAULT_PLAYER_CODEX_BOOK`（与可选 `libraryStore`），并在协调器实例上提供以下方法：
1. `async saveToCollection(asset, { allowExiled = false } = {})` & `async listCollection(filters = {})`
   - 校验与郊区门禁后，自动调用 `createWorldBook(collectionBookName)`（若不存在）并将资产写入全局“已收集”世界书 `TheCity-Player-Codex`（使用 `COLLECTION_UID_RANGE`，**绝不**绑定给 `{{user}}` 或 `{{char}}`）；`listCollection({ kind, system, tier })` 从总库检索全部已收集书页/人格。
2. `async equipAssetsFromCollection({ assetIds = [], scope = 'persona', characterRef = null, syncRpSummary = false } = {})`
   - 从 `collectionBookName` 按 `assetIds` 查找已收集资产（若某个 ID 在收集库中不存在，抛出带 `code: 'CODEX_COLLECTION_ASSET_MISSING'` 的错误）；
   - 将选中资产拷贝写入目标作用域的随身配装世界书（`9000..9198`），并按需同步 `9199` RP 摘要。
3. `async saveAssetToScope({ scope = 'persona', characterRef = null, asset, allowExiled = false, syncRpSummary = false, alsoCollect = (scope === 'persona') } = {})`
   - 先校验 `validateCodexAsset(asset)`；
   - 预算门禁：调用 `evaluateAssetPowerBudget(validated)`，若 `budget.exiledToOutskirts === true && allowExiled !== true`，直接抛出带 `code: 'CODEX_OUTSKIRTS_EXILED'` 的 `Error`（在创建空书或写世界书前拦截）；
   - 若 `alsoCollect === true`（人设工坊保存默认开启），同步收录进全局“已收集”世界书 `collectionBookName`；
   - 解析目标随身配装书并调用 `worldInfoAdapter.upsertAssetToBook(target.bookName, validated)`；
   - 若 `syncRpSummary === true`，读取最新装载并调用 `worldInfoAdapter.syncRpSummaryEntry(target.bookName, { ... , enabled: true })`；
   - 返回 `{ ...target, uid, asset: validated, budget, collected: alsoCollect }`。
4. `async removeAssetFromScope({ scope = 'persona', characterRef = null, assetId, syncRpSummary = false } = {})`（也可导出别名 `unequipAssetFromScope`）
   - 使用 `createIfMissing: false` 解析随身配装书；若当前无绑定世界书直接返回 `{ removed: false, bookName: '' }`；
   - 仅从当前随身配装书卸下/移除该条目，**保留全局“已收集”世界书 `TheCity-Player-Codex` 中的藏品不受影响**，必要时刷新/清理 RP 摘要。
5. `async readCombatLoadout({ scope = 'persona', characterRef = null, system = null, keyPageId = null, identityId = null } = {})`
   - 使用 `createIfMissing: false` 解析目标书；
   - 对 `character` 作用域，收集去重后的 `[target.bookName, ...target.additionalBooks].filter(Boolean)` 逐本调用 `worldInfoAdapter.readAssetsFromBook`，按 `asset.id` 去重（同 ID 以主书优先），并汇总 `errors`（不因单条损坏整本崩溃）；
   - 将资产分类为：`keyPages`（`key_page_lor`）、`identities`（`identity_lc`）、`lorSkills`（`skill_lor`）、`lcSkills`（`skill_lc`）、`effects`（`effect`）、`actors`（`actor`）；
   - 解析当前激活核心书页/人格：优先匹配显式传入的 `keyPageId` / `identityId`，否则回退取第一张 `key_page_lor` / `identity_lc`（没有时为 `null`）；
   - 解析可用技能列表（若指定了 `system` 为 `'lor'` 或 `'lc'`，对应筛出；若激活了 `keyPage`/`identity`，优先收集其 `deckPageIds`/`exclusivePageIds` 或 `skill1Id`/`skill2Id`/`skill3Id`/`defenseSkillId` 对应的资产，缺失或未配核心书页时优雅回退返回本书内全部可用对应技能）。

---

## 模块三：装载结果转参战角色构建器（`buildCombatantFromLoadout`）

在 `codex/lorebook-binding.js` 中导出纯函数（若拆分为 `codex/loadout-combatant.js` 也必须在 `codex/lorebook-binding.js` 中重新导出）：

```js
export function buildCombatantFromLoadout({
    id,
    name,
    faction = 'ally',
    system = 'lor',
    loadout,
} = {})
```

- **职责**：把 `readCombatLoadout` 返回的资产集合组装成可直接传入 `resolveLorAction` / `resolveLcAction` / `CombatRuntimeService` 的标准参战角色快照：
  - 若 `system === 'lor'`：
    - 若存在 `loadout.activeKeyPage`：读取其 `maxHp`、`maxStagger`、`maxLight`（映射为 `resource` 与 `maxResource`）、`speedDice`、`hpResistances`、`staggerResistances`、`passives`、`level`（或默认 `attackLevel`/`defenseLevel`）；
    - 若无核心书页（仅携带若干战斗书页）：提供安全清晰的默认白板面板（如 `hp: 60, maxHp: 60, stagger: 35, maxStagger: 35, resource: 3, maxResource: 4, attackLevel: 1, defenseLevel: 1`），不报错；
    - 挂载 `skills`（或 `combatPages`）数组与 `handPages` 引用，使其中的每张 `skill_lor` 可直接作为 `attackerSkill` / `defenderSkill` 参与 `resolveLorAction`。
  - 若 `system === 'lc'`：
    - 若存在 `loadout.activeIdentity`：读取其 `maxHp`、`speedMin`、`speedMax`、`defenseLevelOffset`、`staggerThresholds`、`hpResistances`、`combatPassives`、`supportPassives`；
    - 无激活人格时使用干净默认面板，挂载可用的 `skill_lc` 数组，直接兼容 `resolveLcAction`。
  - 始终返回深拷贝后的安全数字对象（保证不共享可变引用、不污染原 `loadout`）。

---

## 模块四：双语 i18n 与精简冒烟测试

### 4.1 `i18n/locales/zh-CN.js` & `i18n/locales/en-US.js`
成对对称新增以下键（`zh-CN` / `en-US` 键树完全一致）：
- `"lorebook.strategy.dedicated_bound"`: `"新建专用战斗书并自动绑定"` / `"Dedicated Combat Lorebook (Auto-Bound)"`
- `"lorebook.strategy.tail_merged"`: `"已有世界书尾部号段合并 (9000+)"` / `"Tail-Range Merged into Existing Lorebook (9000+)"`
- `"lorebook.strategy.amily2_managed"`: `"Amily2 人设世界书指针托管"` / `"Amily2 Managed Persona Lorebook Pointer"`
- `"lorebook.collection_book_label"`: `"已收集藏书库（全局独立世界书）"` / `"Collected Archive (Standalone Lorebook)"`
- `"lorebook.rp_summary_title"`: `"战斗配置 RP 摘要"` / `"Combat Loadout RP Summary"`

### 4.2 `tests/phase3d-lorebook-binding.test.mjs`（严格控制在 6 个核心冒烟测试）
在 `tests/phase3d-lorebook-binding.test.mjs` 中编写 **6 个高信号冒烟测试**（`tests/run-tests.mjs` 会自动收集）：
1. **尾部号段分配 & 摘要隔离**：普通条目（`uid: 0, 1`）共存时，新增资产自动写入 `9000..9198` 且带 `displayIndex >= 9000`；更新已有资产保留原 `uid`；`syncRpSummaryEntry(enabled: true/false)` 正确读写/删除 `9199` 纯文本摘要，且 `parseWorldInfoEntryToAsset` 跳过 `[TheCity:rp_summary]` 不误判损坏。
2. **`{{user}}` 无书新建绑定 vs 有书尾部合并**：人设未绑书时创建并绑定 `<User>-TC-Combat`（`dedicated_bound`）；人设已绑普通世界书时保持原绑定不变并在尾部号段维护（`tail_merged`）。
3. **Amily2 托管指针优先路由**：存在 `getAmily2LorebookHost()` 时，自动走 `amily2_managed`、创建 `<User>-TC-Combat` 并调用 `registerPointer`，绝不覆盖 `persona_description_lorebook`。
4. **`{{char}}` 多书合并去重 & 超模拦截至郊区**：主书 + 附加书（`additionalBooks`）去重合并读取，且 `saveAssetToScope` 在写入前拦截 `exiledToOutskirts` 资产（`CODEX_OUTSKIRTS_EXILED`）。
5. **双层世界书闭环（已收集总库 ↔ 随身配装书）**：通过 `saveToCollection` / `unlockAssets` 写入全局独立世界书 `TheCity-Player-Codex`（不绑定人设/角色、使用 `COLLECTION_UID_RANGE`）；`equipAssetsFromCollection` 选取其中卡片装配到 `{{user}}` 的 `9000..9198` 配装书；从 `{{user}}` 卸下后全局已收集总库仍完整保留该卡片。
6. **装载直通实战（`buildCombatantFromLoadout` -> `resolveLorAction`）**：从模拟世界书读取 `key_page_lor` + `skill_lor`，经 `buildCombatantFromLoadout` 组装参战对象后，直接传入 `resolveLorAction` 与 `SeededRandom` 成功打出一轮合法拼点战报。

### 验收命令
- 在 `E:\VSCODE\amily\ST-TheCity-Combat` 目录运行 `npm test`：原有 `219` 个通过用例 + 本轮 `5～6` 个冒烟测试全部通过（`0 failed`）。
