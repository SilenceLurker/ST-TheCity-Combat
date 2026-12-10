# ST-TheCity-Combat

独立的 **Library of Ruina (LoR)** 与 **Limbus Company (LC)** 确定性战斗引擎及积木式技能/效果工坊 SillyTavern 插件。

## 核心特性

- **纯确定性战斗内核**：LoR 骰子拼点、LC 硬币与理智结算、速度目标链调度、防御/护盾、规则档案快照与确定性随机数。
- **双模式存储适配**：
  - 独立运行模式：无外部插件依赖，默认使用 SillyTavern `chat_metadata` 与本地配置保存战斗状态与规则档案。
  - Amily2 兼容联动模式：自动探测 `window.Amily2Bus`，无缝读取用户表作为参战角色来源，并支持将战斗状态写入表格系统（临时表组 / 模块持久化表）。
- **全页面积木式技能与效果工坊**：
  - 三套独立设计视图：效果/状态（`setup` / `trigger` / `execute`）、LoR 战斗书页（多骰子进攻/防御/闪避/反击）、LC 技能卡（基础/硬币威力 + 硬币列表）。
  - 支持原子操作与可嵌套控制流（`if` / `repeat` / `while`），内置实时沙盒试跑器。
  - 用户共享资产默认附带 **`CC-BY-NC-SA-4.0`** 协议，作者可随时自行切换授权。

## 运行测试

```powershell
npm test
```
