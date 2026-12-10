# Phase 2C 小队模型与 i18n 接入说明

对应 `GPT_IMPLEMENTATION_SPEC_PHASE2C.md`。仅涉及纯逻辑、字典、测试和本说明；未修改 `ui/`、`assets/`、根目录 `index.js` 或 Amily2 仓库。

## 小队范围与随机定额

`codex/block-schema.js` 导出 `MAX_SQUAD_CAP = 7` 和冻结的 `DEFAULT_SQUAD_CAPS`：LoR 为 5/5，LC 为 7/6。`effect` / `skill_lor` / `skill_lc` 校验后包含 `allySquadCap` 和 `enemySquadCap`；显式资产值必须是 1..7 的安全整数。角色模板沿用原契约。

所有带 `who` 的积木新增表达式字段 `targetCount`，默认 `'2'`。只在 `random_allies` / `random_enemies` 时读取，其余范围忽略该字段。

`executeBlockList` 接受 `allies`、`enemies`、`system`、两个小队 cap，以及可选的 `SeededRandom` 实例。群体操作先按原有身份规则去重，再筛选当前 `hp > 0` 的角色；未存活的锚点不加入结果。

- `all_allies` / `all_enemies`：人数不超过 cap 时保持候选顺序。超过 cap 时先保留存活的自身/当前目标，再从其余存活候选中补齐至 cap。无 RNG 时按输入顺序补齐；有 RNG 时使用部分 Fisher–Yates 无放回抽样。
- `random_allies` / `random_enemies`：不强制保留锚点。执行数量按规范 A.2 为 `clamp(trunc(targetCount), 0, min(7, livingPool.length))`；无 RNG 时取前 N 名存活候选。此运行数量独立于全体小队 cap，因此大规模战斗也至多作用于 7 名目标。
- `state.allies` / `state.enemies` 保留完整候选状态，效果只施加到本次选出的成员。原始输入保持不变。执行步数仍覆盖每个实际目标和嵌套触发。

本仓库现有 `SeededRandom` 的整数方法名是 `int(min, max, label)`，实现使用该方法，未新增第三方随机源或修改随机算法。每次执行创建 RNG 事务，完成状态校验后提交；失败不消耗外层游标或诊断记录。嵌套状态触发使用同一事务链。

`runEffectAsset` 已支持转发群体、RNG 和小队 cap，并默认读取效果自身的 system/cap。直接执行技能积木时，宿主按以下方式传入资产配置：

```js
const result = executeBlockList(asset.onUse, {
    mode: 'skill',
    system: asset.system,
    self,
    target,
    allies,
    enemies,
    allySquadCap: asset.allySquadCap,
    enemySquadCap: asset.enemySquadCap,
    rng,
});
```

本阶段未改造完整行动引擎的群体战调度接口；后续宿主需把小队上下文传入相应积木执行入口。

## 强度预算

`evaluateAssetPowerBudget` 保留当前仓库的钩子可靠性权重、自身代价抵扣上限和动态费用计算。

- 全体小队范围使用 `max(1, sideCap * 2 / 3)` 替代旧 `1.6`。
- 随机定额范围按规范的预算公式使用 `clamp(round(estimate(targetCount)), 1, sideCap)`；这是预算期望值，与执行器的截断及 0..7 数量边界分别处理。
- 新范围继承对应阵营的已有治疗、增益和理智预算方向。
- 返回 `usesSquadAllTarget` 和 `squadScopeNotice`。任意嵌套分支、书页/骰子/硬币钩子出现全体小队范围时均给出提示；只有随机定额范围时不显示全体小队限制提示。

全部内置玩家预设已核对，更新期望人数后均未超过 500 分触发郊区驱逐。

## i18n

新增 `i18n/index.js`、`i18n/locales/zh-CN.js` 和 `i18n/locales/en-US.js`。两个字典均导出默认对象及命名导出 `messages`，各有 250 个完全对齐、非空的扁平 key，不读取 DOM 或浏览器宿主。

```js
import { createI18n, registerLocale } from '../i18n/index.js';

const i18n = createI18n({ locale: 'en-GB' }); // en-US
i18n.t('budget.squad_scope_notice', { allyCap: 7, enemyCap: 7 });
registerLocale('ko-KR', { app: { name: '도시 전투' } });
i18n.setLocale('ko-KR');
```

实例提供 `getLocale`、`setLocale`、`t`、`hasKey`，相互不共享当前语言；模块同时提供默认单例的 `getLocale` / `setLocale` / `t`。社区词典注册表为各实例共享，注册会校验、展开、复制并合并字典，不会保存调用方对象引用。访问器、循环引用、原型相关键及无效翻译值会被拒绝，失败不修改注册表。

内置语言归一化：`zh` 及其地区变体归为 `zh-CN`，`en` 及其地区变体归为 `en-US`；未知语言回退中文。注册社区语言后可按其完整代码使用，也可使用已注册的语言前缀。`SUPPORTED_LOCALES` 始终表示冻结的两种内置语言。

`t` 的查找顺序为目标语言、中文、原样 key。插值仅替换参数的自有属性，缺失参数保留占位符；不会解释字符串中的表达式或替换符。`hasKey` 只检查所选语言自己的字典，便于识别漏翻，不通过中文回退冒充完整覆盖。临时 `overrideLocale` 不改变实例当前语言。

主要 key 约定：

- `app.asset.<kind>`：四类资产；`modes.<id>`：战斗/存储模式。
- `blocks.ops.<op>`、`blocks.fields.<key>`、`blocks.options.<value>`：积木目录。
- `hooks.<id>`、`dice.<id>`、`ranges.<id>`、`sins.<id>`、`coins.<id>`：战斗术语。骰子还提供 `dice.categories.<id>` / `dice.types.<id>` 别名。
- `tiers.<id>`、`keywords.<id>`、`roles.<id>`、`licenses.<id>`：资产分类。
- `budget.*`、`designer.*`：后续工坊绑定文案；小队提示参数为 `allyCap`、`enemyCap`。

字典底座已就绪，界面语言切换和现有硬编码文案绑定仍由界面侧后续接入。

## 验证

2026-12-10 执行 `npm test`：169 项，167 项通过、0 失败，原有 2 项 TODO 保留。新增 `tests/squad-and-i18n.test.mjs` 的 25 项测试通过，动态核对全部积木、字段、选项、常量与双语 key，并验证 7v7、存活筛选、锚点、抽样重放、失败回滚、社区注册和回退。

既有 142 项测试继续通过。其中 Phase 2B 的三处群体规则断言做了规范明确要求的最小迁移：全体效果不再作用于退场角色；超大候选池先截断，执行步数上限仍用嵌套重复验证；预算乘数从固定 1.6 改为 5 人小队的 2/3 期望。
