# Phase 3C 精准破坏、弃置吸骰与机制保底接入说明

对应 `GPT_IMPLEMENTATION_SPEC_PHASE3C.md`。修改范围仅为逻辑、预算、词典、测试和本说明；未修改 UI、HTML/CSS、根目录 `index.js`、`ui/`、`assets/`、Amily2 或 `amily-remote-source/`。

## 骰数上限

- `BLOCK_LIMITS.maxDicePerLorPage = 5`：静态资产最多配置 5 颗初始骰子。结构化技能和旧公式进入 `resolveLorAction` 时都执行此约束，失败不提交 RNG。
- `MAX_APPENDED_PAGE_DICE = 8` 保留：独立积木沙盒缺少当前书页信息时，至多生成 8 颗追加骰；提供当前书页后，按“初始骰 + 本次行动累计追加骰 <= 8”限制。
- `appendPageDie` 与 `appendDiscardedPageDice` 共用上限。反击类追加进入待机队列，其他类型进入本页队尾；普通 `addCounterDie` 仍使用既有待机区上限。
- 公开的 `parseLorDice` 文本解析接口及种子硬限额保持兼容；实际行动入口在解析后执行新的 5 颗初始骰限制。

## 三类破坏语义

`destroyTargetCurrentDie` 无字段，仅针对当前索引正在拼点的对手骰子。触发后不执行该骰的剩余重投、体力/混乱伤害及命中钩子，也不会把破坏次数带到下一颗独立骰。

当失败钩子含当前破坏机制时，先结算失败侧的当前破坏，再决定胜者能否继续执行效果。这样无效化的胜者也不能通过尚未执行的伤害块造成伤害。若该对骰同时存在额外重投，则逐次结算拼点钩子，在发生当前破坏时立即停止该对骰的后续重投；未使用此机制的旧重投路径维持原行为。

新增可选骰子钩子 `onClashStart`，在当前对骰的原始投掷前执行，兼容 `onRoll` 和 `onClashLose` 的破坏用法。

`destroyTargetNextDie(count)` 始终作用于后续骰子。行动前触发时从首颗开始，拼点期间（含 `onRoll`）触发时从下一颗独立骰开始，包含队尾追加与吸收的骰子。

`destroyRemainingDice` 严格只接受 `who: 'self' | 'target'`：

- 行动前破坏被选书页的全部骰子；当前对骰期间则破坏该页其后的全部未结算骰子，包括队尾追加。
- 被关闭的主动书页不能通过稍后的追加钩子恢复后续主动骰。
- 未受保护的待机区可被剩余破坏清理；已启用 `persistCounterDiceThisScene` 的待机反击骰继续免疫非破碎破坏，可接替已破坏的主动骰应对来袭。

结果新增 `destructionEvents`，区分 `current` / `next` / `remaining`，并记录索引、作用侧、应用结果或保护信息。`clashes` 增加 `attackDestroyed` / `defenseDestroyed`；战报为当前破坏添加中文标记。真实拼点输/平局仍按既有规则使反击骰破碎。

## 同名弃置与吸收骰子

`discardCards` 新增 `strategy: 'same_name'` 和 `destination: 'discard' | 'deck_bottom'`，默认去向是 `discard`。请求写入 `state.discardRequests`，最近一次结果写入 `state.event.lastDiscarded`。

已知手牌可以放在角色 `handPages` / `hand` 数组，也可通过 `context.handPages` / `context.hand` 注入。数组中的页使用 `{ id, name, cost, dice, ... }` 形式。已知手牌数组作为具体选择依据；没有数组时，其他旧策略仍按 `handCount` 返回声明式请求，`same_name` 则安全返回零命中。

同名条件读取 `context.currentPageName`（或 `context.currentPage.name` / `event.pageName`）。没有同名页时设置数量 0、空骰子列表，阻止后续吸收复用过时数据或回退模板。

有具体手牌时，最低费/最高费按费用与原索引确定；随机策略使用注入的 `SeededRandom`。无 RNG 的静态沙盒按顺序选择。所有状态均使用快照，失败时手牌与 RNG 都不被修改。

`deck_bottom` 将具体页追加到已提供的 `deck` 末尾并增加 `deckCount`；`discard` 将具体页加入已提供的 `discardPile` 并增加 `discardCount`。两者都更新移出手牌统计 `cardsDiscarded`。没有提供实际牌库/弃牌堆数组时只更新计数和请求，不编造具体卡牌。

`appendDiscardedPageDice(maxDice)` 的来源优先级：

1. `event.lastDiscarded.dice`；显式零命中优先阻止任何回退。
2. `context.discardedPageDice`。
3. 未记录零命中时，使用显式 `context.currentPageDice` 做静态自复制回退。

`maxDice` 默认/空字符串按 8 处理，超出 8 截断。吸收骰清空所有来源钩子，不携带弃置、自追加或其他递归触发链；原模板保持不变。当前书页的总骰数仍最多 8 颗。

`resolveLorAction` 自动注入每方当前书页名称与初始骰模板，并在同次行动的钩子间保留各自最近弃置结果。结果新增带 side 的 `discardRequests`。额外上下文可传入 `context.attacker` / `context.defender`；未分侧的 context 默认作用于 attacker。

```js
resolveLorAction({
    round, rng, defender,
    attacker: { ...attacker, handPages: knownHandPages },
    attackerSkill: {
        kind: 'skill_lor', id: 'example.flash', name: '火光一闪',
        dice: initialDice,
        onUse: [
            { op: 'discardCards', who: 'self', amount: '1', strategy: 'same_name', destination: 'deck_bottom' },
            { op: 'appendDiscardedPageDice', maxDice: '8' },
        ],
    },
});
```

既有 `onDiscard` 生命周期仍由宿主根据实际移出的书页决定，不自动把当前出招书页误当成被弃书页。

## 机制保底与推荐费用

导出冻结的 `MECHANIC_TIER_FLOORS` 规则表和 `getMechanicTierFloor`。遍历嵌套分支、骰子/硬币钩子及嵌入效果，取最高保底等级：

- 杂质：标价 0 费且改变整幕战斗规则的 LoR 书页、`destroyRemainingDice` 的 self / target 两分支，以及下一骰破坏数量 >= 3。
- 都市之星：破坏当前骰、破坏后续骰，以及改变整幕战斗规则的机制（当前为古老规则反击续航）。
- 都市梦魇：群体攻击、不可破坏标记、状态比例缩放。
- 都市恶疾：动态追加、吸收弃置骰、硬币复用、立即结算状态、威力免疫。

整幕规则变动按具体机制识别。目前 `setCounterPersistence` 或 `persistCounterDiceThisScene: true` 会触发都市之星保底。单独的 `equip` 标签或 `addCounterDie` 不触发该保底。「古老规则」使用时直接赋予反击续航，计 28 分，标价和推荐费用均为 2 费。

整幕规则变动类 LoR 书页以面板标价判级。0 费直接升为杂质，1 费仍以都市之星起步并提示低费，2 费及以上以都市之星起步。即使效果藏在条件或骰子钩子里，也按所属书页的标价判断。未填费用沿用书页默认值 1，临时减费至 0 不触发升档。普通玩家书页低于 2 费时即使触发概率折扣使推荐费用更低，也会提示低费。Boss 保留原有费用豁免。

返回结构稳定包含 `tierFloor`（未命中为 null；命中为 `{ tierId, tierLabel, reasons }`）。`reasons` 带有命中机制、资产路径、作用侧或破坏数量；`breakdown` 追加中文机制保底审计行。

保底只影响最终 `tier` 和审计，不修改 `score`、`suggestedCost`、低费预警的数值来源或郊区驱逐阈值。破坏机制自身的数值计分独立为：下一骰每颗 16 分、当前骰 18 分、剩余破坏 self 16 / target 24 分；在 `onClashLose` / `onRoll` 及其条件分支下按全额计分，保留循环次数的增量。其他机制仍按原有钩子可靠性权重评估。

验收例：5 颗 1..1 骰挂拼输破坏下一骰时不能借折扣降为零费；1 颗当前破坏低点数页按数值推荐 1 费，但威胁至少都市之星；威力免疫的低点数页可以为都市恶疾且仍推荐 0 费。“3..6 突刺 + 随机弃 1 抽 2”的 0 费功能页继续推荐 0 费。

双语字典补齐新积木、说明、字段、去向选项和每条保底原因的 `reasonKey`。CLI 所需的现有导出接口未移除。

## 验证

2026-12-11：`npm test` 共 221 项，219 项通过、0 失败，保留原有 2 项 TODO。新文件 `tests/phase3c-destroy-clone-tierfloor.test.mjs` 的 26 项通过，覆盖精准中断、队列隔离、反击保护、同名置底、递归剥离、随机/失败回滚、保底与费用解耦、双语和离线 CLI。

`tests/run-tests.mjs` 原本递归收集全部 `*.test.mjs`，因此新增测试已自动纳入，无需改写收集器。既有 193 项继续通过；仅在新规范明确替代处迁移旧断言：弃置请求增加默认 destination、书页总骰数上限改为 8，以及严格单体积木的范围例外。

未执行 UI 或 SillyTavern 实机验收。
