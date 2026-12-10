# Phase 2 纯逻辑实现与接入说明

对应 `GPT_IMPLEMENTATION_SPEC_PHASE2.md`。实现仅涉及 JavaScript 逻辑和 Node 单测，未修改 UI、HTML/CSS 或 Amily2 仓库。

## 世界书与个人库

`codex/worldinfo-adapter.js` 导出规范中的常量、序列化函数和适配器工厂。宿主注入 `loadWorldInfo`、`saveWorldInfo`、`listWorldNames`；模块不读取浏览器全局对象。无 provider 时，适配器方法报 `CODEX_WORLDINFO_PROVIDER_MISSING`。

- 条目内容为 `{ format: 'thecity.codex.asset', asset: validatedAsset }`，默认禁用自动注入。
- 同一适配器内按书名排队写入。更新保留 UID、条目额外字段及书本额外字段，其他世界书条目原样保留。
- 读取损坏条目时收集 `{ uid, message }`，继续读取其他资产。单条解析的错误带有 `code`。
- 扫描按 JSON 外层 `format` 识别书本，包含资产损坏、外层格式仍可识别的书本，便于修复。

`codex/library-store.js` 默认使用 `TheCity-Player-Codex`。有适配器时写世界书；否则使用注入的 `fallbackStorage`，均未注入时使用当前实例内存。持久化 key 为 `thecity.player-codex:<bookName>`。provider/存储出错会向调用方抛出，不会静默切换后端。玩家库发现损坏条目时报错，避免将不完整的读取结果当成完整收藏。

`unlockAssets` 返回 `{ added, skippedDuplicates, rejected }`。拒绝记录为 `{ assetId, asset, budget, reason }`，其中超模资产的 `reason` 为 `exiled_to_outskirts`，角色模板为 `unsupported_kind`。技能与效果均通过预算评估后入库；全批次先做 schema 校验。世界书后端逐条保存，不提供跨条目事务；若中途保存失败，可重试，已保存项按 ID 去重。`tier` 筛选使用 `budget.tier.id`。

## Actor 模板补充约定

原规范提到 `actor`，但未给出字段定义。本实现为 `ASSET_KINDS` 增加 `ACTOR`，复用资产基本字段（ID、名称、许可证等），默认 `system: 'lor'`，支持 `lor` / `lc`。额外 JSON 字段保留，以容纳宿主角色模板；不根据名称或描述推算数值。

若提供常见引擎数值（HP、混乱、等级、威力、速度等），校验为非负有限安全数值；当前 HP/混乱不得高于各自最大值。`lootTable` 严格校验规范中的三种掉落模式和概率。其他字段只存储，不自动转为战斗行动，也不执行脚本。

## 掉落结算

`resolveEncounterLoot` 返回规范要求的四个字段，不写玩家库。调用方可将 `drops` 传给 `unlockAssets`，以取得最终接受/拒绝结果。

- `guaranteed`：确定掉落；`chance`：使用传入的 `SeededRandom.chance`。
- `first_clear`：接口只有 `alreadyUnlockedIds`，因此按尚未拥有该资产判定，不另行推测接待首通历史。若删除收藏后仍须永久记录首通，需要宿主另外保存历史并扩展接口。
- 所有模式跳过已有资产，同次结算也按 ID 去重。缺失目录项单独报告。
- 顺序固定为敌人数组顺序及其掉落表顺序。缺失/已有项不消耗随机数；其余概率项（包括 0 和 1）各消耗一次随机数。
- 非法掉落表或目录资产在抽取前报错。真实 `SeededRandom` 通过事务提交游标，失败不消耗其随机序列。

## 情感、混乱与骰子钩子

`engine/lor-mechanics.js` 导出规范中的全部纯函数。混乱基础函数放在 `engine/stagger.js` 并重新导出，供引擎和积木执行器共用，避免循环依赖。

情感的 `positive` / `negative` 为本级累计，`totalCoins` 为历次累计。升一级清空本级两种币，并按本级币数确定 `lean`；一次调用最多升一级，超过阈值的本级币不结转。等级上限 5。行动结算自动记录极值和实际拼点的币（包含显式积木重投），单方面攻击不产生拼点胜负币。行动中只设置 `pendingLevelUp`，宿主在需要的升级时机调用 `advanceEmotionLevelIfReady`。

混乱新触发时设置 `staggeredThisScene: true`。**每幕结束调用一次** `onSceneEndStaggerRecovery`：触发当幕只将标记改为 `false`，下一幕结束恢复满混乱并解除行动跳过。持久化时需一并保留此标记。已经在本幕开始时混乱的状态（标记为 false 或未提供）会在本次幕末恢复。

`resolveLorAction` 保留原有公式接口，并接受：

```js
resolveLorAction({
    round, attacker, attackerSkill, defender, defenderSkill, rng,
    // 也可以直接设置在 attacker / defender 上。
    staggered: { attacker: false, defender: true },
    emotionState: { attacker: createEmotionState(), defender: createEmotionState() },
    diceBlocks: { attacker: attackDice, defender: defenseDice },
});
```

`staggered: boolean`、直接传一个情感状态、直接传骰子数组时，分别作用于 attacker。技能内可用 `diceBlocks` 或 schema 中的 `dice`，均优先于旧 `formula`。未提供混乱数值的旧角色保持旧伤害路径；提供 `stagger` 时，同步结算混乱伤害。HP 抗性读取 `hpResistances[dieType]`，其次 `resistances[dieType]`；混乱抗性读取 `staggerResistances[dieType]`，默认均为 1，混乱时统一覆盖为 2。

`onUse` / `onCombatStart` 和六种骰子钩子均经安全积木执行器执行，返回新增 `hookTrace`。`onRoll` 产生的威力修正影响本骰，追加重投通过同一 RNG 执行，保留最后一次点数；单骰最多追加 16 次。下一骰威力和摧毁标记应用于后续骰子。积木造成混乱时立即影响后续积木及行动。固定状态/真实伤害不经过物理抗性倍率。

此阶段未扩展回合调度器的高级 LoR 规则限制，也未添加完整的反击/闪避复用队列。宿主接入世界书 provider、玩家库写入、幕末生命周期和 UI 后仍需浏览器验收；Node 单测不代表已完成 SillyTavern 实机验收。

## 验证

在仓库目录执行 `npm test`。新增 `tests/codex-worldinfo-loot.test.mjs` 和 `tests/lor-mechanics.test.mjs`，覆盖资产往返、坏条目隔离、幂等收藏、超模拒收、确定性掉落、情感等级、跨幕混乱恢复、积木桥接及引擎集成。

2026-12-09 验证结果：原有 81 项保持通过，新增 36 项通过；合计 117 项通过、0 失败，另有原有 2 项 TODO。所有变更文件均校验为 UTF-8 无 BOM。新增模块零第三方依赖。
