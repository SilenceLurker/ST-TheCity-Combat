# ST-TheCity-Combat Phase 2C 纯逻辑施工接口文档（局域小队 7v7 群体模型 & i18n 国际化底座，供 GPT 实现）

> **分工边界**：本文档仅包含**纯 JavaScript 逻辑模块、i18n 字典与单元测试**，**禁止修改任何 HTML/CSS 或 `ui/` 目录、`index.js` 等界面文件**（UI 语言切换与人数输入框后续由另一侧接入）。
> **工作目录**：`E:\VSCODE\amily\ST-TheCity-Combat`
> **运行环境**：Node.js 20+ ESM（`"type": "module"`）& SillyTavern 浏览器 ESM。
> **验证命令**：在 `ST-TheCity-Combat` 目录下运行 `npm test`（当前已有 142 个通过用例，禁止破坏任何现有测试）。

---

## 全局硬性约束（Guardrails）

1. **零外部依赖 & 纯 ESM**：不引入任何 npm 第三方包。
2. **禁止动态代码执行 & 禁止 `Math.random`**：随机抽样必须只能使用注入的确定性 `SeededRandom`（`engine/random.js`）；未注入 `rng` 时（如静态沙盒试跑）按确定性顺序取前 `N` 名存活目标。
3. **100% 向后兼容**：所有既有资产 JSON 与既有 142 项通过测试必须零回归通过（新增字段均提供默认值）。
4. **不修改 Amily2 仓 & 不碰 UI 文件**：禁止改动 `ST-Amily2-Chat-Optimisation-Dev` 以及 `ST-TheCity-Combat/ui/*`、`assets/*`、`index.js`。
5. **保持 UTF-8 无 BOM 编码**。

---

## 模块 A：局域小队战规模（最高 7v7）+ 随机 X 名目标 + `2/3` 期望计费

### A.1 设计背景与核心规则

为避免大兵团 RP 混战中出现“一张群体卡给几十人全军套 Buff”的数值与叙事崩坏，将群体目标严格拆为两类：

1. **随机定额目标（`random_allies` / `random_enemies`，全规模战斗通用）**：
   - 作用于**随机 `targetCount`（`1..7`，默认 `'2'`）名存活（`hp > 0`）**的我方/敌方角色；
   - 不论战场总人数是 5 人还是 50 人，最多只命中 `targetCount` 人。
2. **全体小队目标（`all_allies` / `all_enemies`，限定局域个人战 / 小队团战 `1v1 ~ 7v7`）**：
   - 硬上限常量：`MAX_SQUAD_CAP = 7`（最高支持 7v7 团战，如 LC 7 人编队或 7v7 战队赛）。
   - 默认小队规模（`DEFAULT_SQUAD_CAPS`）：
     - `lor`: `{ allies: 5, enemies: 5 }`（LoR 满编层 5v5）
     - `lc`: `{ allies: 7, enemies: 6 }`（LC 后期常规 7v6）
   - 资产可选覆盖字段（在 `skill_lor` / `skill_lc` / `effect` 上可选配置 `squadCap`）：
     - `allySquadCap`: `1..7` 的整数（缺省按 `system` 取 `DEFAULT_SQUAD_CAPS[system].allies`）
     - `enemySquadCap`: `1..7` 的整数（缺省按 `system` 取 `DEFAULT_SQUAD_CAPS[system].enemies`）
   - **实战人数截断**：执行 `all_allies` / `all_enemies` 时，若传入的存活候选角色数超过对应 `squadCap`，按确定性顺序（优先保留 `self` / 当前 `target`，其余按传入顺序，若注入了 `rng` 则对其余存活成员用 `SeededRandom` 确定性抽样补齐至 `squadCap`）**最多只对 `squadCap` 名角色生效**。
   - **费用预算期望公式（替代旧版写死的 `1.6`）**：
     - 对 `all_allies`：期望生效人数系数为
       $$\text{expectedTargets} = \max\left(1,\; \frac{2}{3} \times \text{allySquadCap}\right)$$
       （例如 LoR 5 人队：`5 * 2 / 3 ≈ 3.333...`；LC/7v7 7 人队：`7 * 2 / 3 ≈ 4.666...`）
     - 对 `all_enemies`：期望生效人数系数为
       $$\text{expectedTargets} = \max\left(1,\; \frac{2}{3} \times \text{enemySquadCap}\right)$$
       （例如 LoR 5 人：`5 * 2 / 3`；LC 6 人：`6 * 2 / 3 = 4.0`；7v7：`7 * 2 / 3`）
     - 对 `random_allies` / `random_enemies`：取 `clampedX = clamp(round(estimate(targetCount)), 1, squadCap)`，乘数直接为 `clampedX`（`1` 人时为 `1.0`）。
     - **注意向后兼容预设**：检查内置预设（如 `codex/presets.js` 中的群体支援预设），确保更新乘数后内置玩家卡预设不会意外超过 `500` 分触发郊区驱逐，且原有单测断言保持兼容（若有旧单测硬编码断言了 `1.6`，仅在确属新规则替代处做最小兼容或确认旧单测未锁死 `1.6` 具体小数）。

### A.2 具体文件契约

#### 1. `codex/block-schema.js`
- 导出常量：
  ```js
  export const MAX_SQUAD_CAP = 7;
  export const DEFAULT_SQUAD_CAPS = Object.freeze({
      lor: Object.freeze({ allies: 5, enemies: 5 }),
      lc: Object.freeze({ allies: 7, enemies: 6 }),
  });
  ```
- `ACTOR_TARGETS` 扩展为：
  ```js
  export const ACTOR_TARGETS = Object.freeze([
      'self', 'target', 'all_allies', 'all_enemies', 'lowest_hp_ally', 'random_allies', 'random_enemies',
  ]);
  ```
- 所有包含 `who` 字段的原子积木自动附带可选字段 `targetCount`（`type: 'expr'`, `default: '2'`，当旧 JSON 未提供 `targetCount` 时默认 `'2'`，仅在 `who` 为 `random_allies` / `random_enemies` 时被消费，其余 `who` 忽略该字段）。
- `validateCodexAsset` 在 `effect` / `skill_lor` / `skill_lc` 上支持可选 `allySquadCap` 与 `enemySquadCap`（若提供则校验为 `1..7` 的安全整数；未提供则按 `system` 填充默认值：`lor -> 5/5`，`lc -> 7/6`）。

#### 2. `codex/block-executor.js`
- `executeBlockList(blocks, initialContext)` 新增可选上下文参数：
  - `rng`: 可选 `SeededRandom` 实例
  - `allySquadCap`: 默认按 `initialContext.system === 'lc' ? 7 : 5`（钳制在 `1..7`）
  - `enemySquadCap`: 默认按 `initialContext.system === 'lc' ? 6 : 5`（钳制在 `1..7`）
- 目标解析规则：
  - `random_allies` / `random_enemies`：从对应阵营**存活（`hp > 0`）**候选池（去重后）抽取 `k = clamp(trunc(eval(block.targetCount)), 0, min(MAX_SQUAD_CAP, livingPool.length))` 人；若提供 `rng`，使用 `rng.nextInt` 做无放回确定性 Fisher-Yates 部分洗牌抽样（失败回滚不污染外层 RNG，或由调用方传事务 RNG）；未提供 `rng` 时确定性取 `livingPool.slice(0, k)`。
  - `all_allies` / `all_enemies`：候选池按原有去重顺序构建，但最多取 `cap`（`allySquadCap` / `enemySquadCap`）人（优先保证 `self` / `target` 在列；若超出 `cap` 且提供了 `rng`，保留首位锚点后对其余存活成员确定性抽样补满 `cap`；未提供 `rng` 则直接 `.slice(0, cap)`）。

#### 3. `codex/power-budget.js`
- `evaluateAssetPowerBudget(asset)`：
  - 读取 `allyCap` / `enemyCap`（优先 `asset.allySquadCap` / `asset.enemySquadCap`，否则按 `asset.system === 'lc' ? 7/6 : 5/5`，钳制 `1..7`）。
  - `all_allies` 乘数：`Math.max(1, (allyCap * 2) / 3)`
  - `all_enemies` 乘数：`Math.max(1, (enemyCap * 2) / 3)`
  - `random_allies` 乘数：`clamp(Math.round(estimateNumericExpr(block.targetCount, 2)), 1, allyCap)`
  - `random_enemies` 乘数：`clamp(Math.round(estimateNumericExpr(block.targetCount, 2)), 1, enemyCap)`
  - 返回结果新增两个元数据字段，供 UI 展示小队规模提示：
    - `usesSquadAllTarget: boolean`（资产内任意积木使用了 `all_allies` 或 `all_enemies` 时为 `true`）
    - `squadScopeNotice: string`（当 `usesSquadAllTarget === true` 时返回说明文本，如 `'限定局域个人战/小队战（上限 5v5，按 2/3 人数期望计费）'`，否则 `''`）

---

## 模块 B：纯逻辑国际化底座（`i18n/`）

### B.1 新增文件清单

1. `i18n/locales/zh-CN.js`
2. `i18n/locales/en-US.js`
3. `i18n/index.js`
4. `tests/squad-and-i18n.test.mjs`（同时覆盖模块 A 与模块 B）

### B.2 `i18n/index.js` 接口契约

- 支持语言代码：`'zh-CN'`（默认回退语言）、`'en-US'`，并支持运行期 `registerLocale(localeCode, dictionary)` 以便未来社区扩展 `'ko-KR'` / `'ja-JP'`。
- 纯函数与轻量状态管理（不访问 `document` / DOM）：
  ```js
  export const DEFAULT_LOCALE = 'zh-CN';
  export const SUPPORTED_LOCALES = Object.freeze(['zh-CN', 'en-US']);

  export function normalizeLocale(locale) // 如 'zh' / 'zh-CN' -> 'zh-CN'; 'en' / 'en-GB' -> 'en-US'; 未知回退 'zh-CN'
  export function createI18n({ locale = DEFAULT_LOCALE } = {})
  // 实例方法:
  //   getLocale() => string
  //   setLocale(nextLocale) => string
  //   t(key, params = {}, overrideLocale = undefined) => string
  //   hasKey(key, locale = undefined) => boolean

  // 同时导出默认单例便捷函数:
  export function getLocale()
  export function setLocale(nextLocale)
  export function t(key, params = {}, overrideLocale = undefined)
  export function registerLocale(localeCode, messages)
  ```
- 插值语法：`{paramName}`（例如 `zh-CN`: `'造成 {amount} 点体力伤害'`，`en-US`: `'Deal {amount} HP damage'`；参数做纯字符串替换，缺失参数保留 `{paramName}`，不执行任何表达式）。
- 回退策略：目标语言缺失某 key 时回退到 `'zh-CN'`；仍缺失时原样返回 `key`。

### B.3 双语词典必须覆盖的命名空间（`zh-CN.js` 与 `en-US.js` Key 集合必须 100% 对齐）

词典采用扁平点分 key（或嵌套对象展开为点分 key 均可，只要 `t('tiers.impuritas_civitatis')` 能直接取到），必须完整覆盖：

1. **`app.*` & `modes.*`**：插件名、三大资产类型（`effect` / `skill_lor` / `skill_lc` / `actor`）、存储模式文案。
2. **`tiers.*`（贴合 Project Moon 官方英文译名）**：
   - `canard`: `'传闻'` / `'Canard'`
   - `urban_myth`: `'都市怪谈'` / `'Urban Myth'`
   - `urban_legend`: `'都市传说'` / `'Urban Legend'`
   - `urban_plague`: `'都市恶疾'` / `'Urban Plague'`
   - `urban_nightmare`: `'都市梦魇'` / `'Urban Nightmare'`
   - `star_of_the_city`: `'都市之星'` / `'Star of the City'`
   - `impuritas_civitatis`: `'杂质'` / `'Impuritas Civitatis'`
   - `outskirts_exile`: `'首脑禁忌 · 驱逐郊区'` / `'Taboo of the Head · Exiled to Outskirts'`
   - `outskirts_exile_message`: 调律者驱逐郊区彩蛋双语文案
3. **`keywords.*` & `roles.*` & `licenses.*`**：
   - `exhaust` (`'佚亡'` / `'Exhaust'`), `singleton` (`'独一'` / `'Singleton'`), `fleeting` (`'临时（幕末移除）'` / `'Fleeting (Removed at Scene End)'`), `retain` (`'保留'` / `'Retain'`)
   - `player` / `boss_gimmick` (`'变幻莫测'` / `'Shimmering'`)
   - 全部 `ASSET_LICENSES`
4. **`blocks.ops.<op>`**：`BLOCK_CATALOG` 中**每一个**积木 `op` 的中英文显示名（单测必须遍历 `BLOCK_CATALOG` 动态校验 100% 覆盖！）。
5. **`blocks.fields.<fieldKey>` & `blocks.options.<optionValue>`**：`BLOCK_CATALOG` 中所有字段名（含 `targetCount`）与所有 `select` 选项值（含 `random_allies`、`random_enemies`、`all_allies`、`all_enemies`、`lowest_hp_ally` 等）的中英文标签（单测动态遍历校验 100% 覆盖！）。
6. **`hooks.*` & `dice.*` & `sins.*` & `coins.*` & `ranges.*`**：`SETUP_HOOKS`、`TRIGGER_EVENTS`、LoR 骰子类别/子类型/射程/钩子、LC 罪孽（`Wrath`/`Lust`/`Sloth`/`Gluttony`/`Gloom`/`Pride`/`Envy`）与硬币类型的全部中英文标签（单测遍历常量校验 100% 覆盖！）。
7. **`budget.*` & `designer.*`**：工坊顶栏按钮、区域标题、推荐费用、动态费用提示、小队规模限制提示（`budget.squad_scope_notice`）等 UI 文案 key，供后续前端页面直接绑定。

---

## 验收测试清单（`tests/squad-and-i18n.test.mjs`）

1. 原有 **142 个通过用例全部保持通过（0 失败）**。
2. **小队规模与随机目标测试**：
   - `all_allies` 在传入 12 名友军的大混战中，LoR 默认最多只对 5 人（含 `self`）生效，LC 或显式 `allySquadCap: 7`（7v7 团战）最多对 7 人（含 `self`）生效；
   - `random_enemies`（`targetCount: '3'`）在传入 10 名敌军 + `SeededRandom('seed-1')` 时只命中 3 名存活敌军，同种子重放结果 100% 一致，且不命中 `hp === 0` 的死亡角色；
   - `evaluateAssetPowerBudget` 验证：`all_allies` 在 5 人上限按 `5 * 2 / 3` 期望计分，在 7v7（`allySquadCap: 7`）按 `7 * 2 / 3` 期望计分，且 `usesSquadAllTarget === true`、`squadScopeNotice` 非空；`random_allies` 按 `targetCount` 计分且 `usesSquadAllTarget === false`。
3. **i18n 完整性对账测试**：
   - `zh-CN` 与 `en-US` 两个语言包的全部 key 集合严格相等（无漏翻、无孤儿 key），且无空字符串值；
   - 动态遍历 `BLOCK_CATALOG`、`CITY_TIERS`、`ACTOR_TARGETS`、`LOR_PAGE_KEYWORDS`、`LOR_DIE_CATEGORIES`、`LOR_DIE_TYPES`、`LOR_RANGES`、`LC_SIN_AFFINITIES`、`LC_COIN_KINDS`、`SETUP_HOOKS`、`TRIGGER_EVENTS`，断言每一项在 `zh-CN` 与 `en-US` 中都能取到非 fallback 的真实译文；
   - 验证 `{param}` 插值、`normalizeLocale('en-GB') === 'en-US'`、未知语言回退 `zh-CN` 以及 `registerLocale('ko-KR', ...)` 扩展能力。
