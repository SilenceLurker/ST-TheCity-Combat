---
name: thecity-card-crafter
description: Design, author, polish RP descriptions for, and offline-validate ST-TheCity-Combat JSON assets (effect, skill_lor, skill_lc, key_page_lor, identity_lc, actor) without running any network service or arbitrary scripts.
---

# ST-TheCity-Combat 卡牌与效果设计助手 (`thecity-card-crafter`)

本 Skill 用于辅助玩家通过自然语言构思并生成 **100% 合法可导入 `ST-TheCity-Combat` 积木工坊与世界书** 的标准声明式 JSON 资产，同时编写高质量、可被酒馆主模型参考的 `rpDescription`（动作演出描写）与斜体台词。

---

## 一、核心安全与授权铁律（务必严格遵守）

1. **纯声明式 JSON，严禁脚本**：
   - 绝对禁止在任何字段中输出 JavaScript 代码、`eval`、`Function` 或未列入白名单的函数名/属性。
   - 所有动态数值与条件必须使用本引擎白名单安全表达式。
2. **默认授权协议**：
   - 除非用户明确要求其他授权，所有生成资产必须包含 `"license": "CC-BY-NC-SA-4.0"`（可选：`CC-BY-NC-ND-4.0`、`CC-BY-SA-4.0`、`CC-BY-4.0`、`CC0-1.0`、`ALL-RIGHTS-RESERVED`）。
3. **非官方原创合规**：
   - 不得直接照搬官方游戏的版权美术 URL、音频或大段官方原文；鼓励原创角色/书页或机制重绘。
4. **体系隔离原则**：
   - **LoR 与 LC 严禁混用**：LoR 书页 (`skill_lor`) / 核心书页 (`key_page_lor`) 与 LC 技能 (`skill_lc`) / 人格 (`identity_lc`) 各自独立结算。
5. **数值平衡与调律者红线**：
   - 常规玩家卡 (`cardRole: "player"`) 强度分 **不得 ≥ 500**，否则会被调律者拦截并送往郊区（无法保存/入库）。
   - 机制 Boss 专用卡需显式设置 `"cardRole": "boss_gimmick"`（对应“变幻莫测 · 0 费”，玩家卡免低费警告，但强度分仍不得 ≥ 3000）。
   - 常规玩家 LoR 书页的 `cost` 应尽量对齐预算评估出的 `suggestedCost`（可通过 `onUse` 自伤、消耗自身光芒/状态、弃牌或 `exhaust` 佚亡来合理折抵费用，自身代价至多抵扣正向总分的 35%）。

---

## 二、六类资产 Schema 速查

所有资产共享基础元数据：
- `schemaVersion`: `1`
- `kind`: `'effect' | 'skill_lor' | 'skill_lc' | 'key_page_lor' | 'identity_lc' | 'actor'`
- `id`: 唯一英文点分 ID（如 `lor.page.crimson_arc`）
- `name`: 显示名称
- `description`: 机制说明（给玩家看）
- `tags`: 字符串数组
- `author`: 作者署名
- `version`: 如 `'1.0.0'`
- `license`: 默认 `'CC-BY-NC-SA-4.0'`
- `allySquadCap` / `enemySquadCap`: 可选 `1..7` 整数（默认 LoR `5/5`，LC `7/6`，最高支持 `7v7` 团战）

### 1. 效果 / 状态 / 被动 (`kind: "effect"`)
- `system`: `'lor' | 'lc' | 'shared'`
- `stackMode`: `'stacks'`（LoR 单层数）或 `'potency_count'`（LC 强度+次数）
- `setup`: `{ onApply?, onBattleStart?, onRoundStart?, onRoundEnd? }`（每项为积木数组）
- `trigger`: `{ event, condition }` 或 `null`（可用事件：`onRollOffenseDie`, `onRollDefenseDie`, `onRollAnyDie`, `onCoinFlip`, `onUse`, `onCombatStart`, `onClashWin`, `onClashLose`, `onClashDraw`, `onHit`, `onHeadsHit`, `onTailsHit`, `onDamaged`, `onEvadeSuccess`, `onBlockSuccess`, `onKill`）
- `execute`: 积木数组（注意：在 `effect` 中，`self` 指效果自身 `{ stacks, count }`，`target` 指宿主角色）

### 2. LoR 战斗书页 (`kind: "skill_lor"`)
- `system`: `'lor'`，`cardRole`: `'player' | 'boss_gimmick'`，`rpDescription`: 可选动作演出参考
- `cost`: 光芒消耗（非负整数），`costModifierExpr`: 可选动态减费表达式
- `range`: `'melee' | 'ranged' | 'mass_individual' | 'mass_summation'`
- `keywords`: 可选数组，仅允许 `['exhaust', 'singleton', 'fleeting', 'retain']`（常用：**`exhaust` 佚亡**、**`singleton` 独一**、**`fleeting` 临时·幕末移除**）
- 书页级钩子：`onUse`, `onCombatStart`, `onDiscard`, `onOneSided`
- `dice`（1~8 颗）：每颗包含 `{ category: 'offense'|'defense'|'counter', dieType: 'slash'|'pierce'|'blunt'|'block'|'evade', min, max, reusable, immuneToPower, rpDescription?, hooks: { onRoll?, onClashWin?, onClashLose?, onClashDraw?, onHit?, onEvadeSuccess?, onBlockSuccess? } }`

### 3. LC 技能卡 (`kind: "skill_lc"`)
- `system`: `'lc'`，`cardRole`: `'player' | 'boss_gimmick'`，`rpDescription`: 可选动作演出参考
- `basePower`, `coinPower`, `offenseLevelOffset`, `sinAffinity` (`wrath|lust|sloth|gluttony|gloom|pride|envy|none`), `damageType` (`slash|pierce|blunt`), `attackWeight`
- 技能级钩子：`onBeforeAttack`, `onUse`, `onClashWin`, `onClashLose`
- `coins`（1~8 枚）：每枚 `{ coinKind: 'normal'|'unbreakable'|'minus', rpDescription?, onHit, onHeadsHit, onTailsHit }`

### 4. LoR 核心书页 / 装备书页 (`kind: "key_page_lor"`)
- `system`: `'lor'`，`maxHp`, `maxStagger`, `maxLight`, `speedDice: [{ min, max }]`（最多 6 颗）
- `hpResistances` / `staggerResistances`: `{ slash, pierce, blunt }`（`0.25..2.0`）
- `passiveCostLimit`, `passives: [{ id, name, cost, effect? }]`（`effect` 必须为合法 `effect` 资产）
- `exclusivePageIds`, `deckPageIds`, `lootTable`

### 5. LC 人格卡 (`kind: "identity_lc"`)
- `system`: `'lc'`，`maxHp`, `speedMin`, `speedMax`, `defenseLevelOffset`, `hpResistances`
- `staggerThresholds`: 降序小数数组（如 `[0.7, 0.4, 0.2]`）
- `skillSlots`: `{ skill1Id, skill2Id, skill3Id, defenseSkillId }`
- `combatPassives` / `supportPassives`

### 6. 角色 / 敌人模板 (`kind: "actor"`)
- 包含基础属性与 `lootTable`: `[{ assetId, dropMode: 'guaranteed'|'first_clear'|'chance', chance? }]`

---

## 三、白名单积木原语与控制流（共 36 种 `op`）

### 对象范围 (`who`)
- 通用群体支持：`self`（自身）、`target`（当前目标）、`all_allies`（同小队全体友方，受 `allySquadCap` 限制并按 `2/3` 期望计费）、`all_enemies`（同小队全体敌方，受 `enemySquadCap` 限制并按 `2/3` 期望计费）、`lowest_hp_ally`（存活最低血量友方）、`random_allies` / `random_enemies`（配合 `targetCount` 表达式，全规模通用，最多 7 人）。
- 例外：**`setCounterPersistence` 严格仅支持 `'self' | 'target'`**。

### 原子操作清单
- **角色数值**：
  - `dealHpDamage(who, amount, damageType, targetCount)`（`damageType`: `'status'|'slash'|'pierce'|'blunt'|'true'`）
  - `dealStaggerDamage(who, amount, targetCount)`
  - `healHp(who, amount, targetCount)`
  - `healStagger(who, amount, targetCount)`
  - `modifySp(who, amount, targetCount)`
  - `modifyResource(who, amount, targetCount)`
  - `addShield(who, amount, targetCount)`
  - `drawCards(who, amount, targetCount)`
  - `discardCards(who, amount, strategy, targetCount)`（`strategy`: `'random'|'lowest_cost'|'highest_cost'`）
- **状态操控**：
  - `applyStatus(who, timing, statusId, stacks, count, targetCount)`（`timing`: `'this_scene'|'next_scene'`）
  - `consumeStatus(who, statusId, amount, consumeCount, targetCount)`（`consumeCount`: `'stacks'|'count'`）
  - `scaleStatus(who, statusId, mul, div, round, field, targetCount)`（`round`: `'ceil'|'floor'|'round'`，`field`: `'stacks'|'count'`）
  - `triggerStatusNow(who, statusId, times, targetCount)`（立即引爆/结算如烧伤、震颤、沉沦）
  - `setSelfStacks(expr)` / `addSelfStacks(amount)` / `scaleSelfStacks(mul, div, round)` / `addSelfCount(amount)` / `removeSelf()`（仅 `effect` 内部调整自身层数）
- **LoR 骰子 & LC 硬币机制**：
  - `modifyPower(amount)` / `modifyNextDiePower(amount)` / `modifyAllDicePower(amount)` / `modifyRemainingDicePower(amount)`
  - `modifyDieBounds(minDelta, maxDelta)` / `rerollCurrentDie(times)` / `destroyTargetNextDie(count)`
  - `addCounterDie(dieType, min, max)`（追加待机反击骰）
  - `setCounterPersistence(who)`（仅 `self|target`：本幕反击骰不因破碎以外的效果消耗）
  - `appendPageDie(category, dieType, min, max)`（向本页队尾或待机区追加一颗骰子，单方上限 8 颗）
  - `modifyBasePower(amount)` / `modifyCoinPower(amount)` / `modifyClashPower(amount)` / `modifyDamagePct(percent)` / `reuseCoin(times)`（LC 专用）
- **控制流（可嵌套，最大深度 6）**：
  - `if(condition)` + `body` + 可选 `elseBody`
  - `repeat(times)` + `body`
  - `while(condition, maxIterations)` + `body`（迭代上限 `16`）

---

## 四、安全表达式语法速查

- **运算符**：`+ - * / % () < <= > >= == != && || !`
- **数学函数**：`ceil(x)`, `floor(x)`, `round(x)`, `abs(x)`, `min(a,b)`, `max(a,b)`, `clamp(x,lo,hi)`
- **状态读取**：`status(self, '充能')`、`status(target, '流血')`、`statusCount(target, '震颤')`
- **只读属性**：
  - `self.hp`, `self.maxHp`, `self.stagger`, `self.sp`, `self.resource`, `self.handCount`, `self.emotionLevel`, `self.isSingleton`, `self.staggered`
  - `self.stacks`, `self.count`（在 `effect` 资产中使用）
  - `target.hp`, `target.stagger`, `target.staggered`
  - `event.rolled`, `event.min`, `event.max`, `event.isMax`, `event.isMin`, `event.damage`, `event.staggerDamage`
- **注意**：不要在书页积木里重复手写混乱归零全抗性变 `2.0` 或情感币统计，这两项由 LoR 引擎自动处理。

---

## 五、RP 描写与台词写作指南

为书页/技能、单骰、单硬币撰写 `rpDescription` 及可选 `binding.quote` 时，请遵循：
1. **只写施放姿态与招式意象**：描述武器轨迹、光芒/罪孽流转、脚步节奏与攻击方式。
2. **严禁替主模型剧透或越权裁决**：不要写“必然命中”“将敌人砍成重伤”“敌人无力闪避”等替对方写死结果的话，留给确定性战斗结算与主模型演出。
3. **风格简洁有画面感**：书页 `rpDescription` 控制在 1~2 句（30~80 字），单骰/单硬币 `rpDescription` 控制在 10~25 字。

---

## 六、离线自检与交付流程（零网络、零风险）

每次为玩家生成或修改资产 JSON 后，请务必在 `ST-TheCity-Combat` 目录运行离线校验命令进行自检（将 JSON 写入临时文件或在沙盒校验后交付）：

```powershell
npm run validate:asset -- <path-to-asset.json>
```

也可以运行内置预设测试检查器是否正常：

```powershell
npm run validate:asset -- --preset lor.page.ancient_rules
```

检查输出中的：
- Schema 是否完全合法；
- 都市七级灾害分级与 `suggestedCost` 是否合理；
- 是否触发 `exiledToOutskirts`（若触发，必须收敛数值或征询用户是否改作 `boss_gimmick`，严禁交付被调律者驱逐的玩家卡）。
