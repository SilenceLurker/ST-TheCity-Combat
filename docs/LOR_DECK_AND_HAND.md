# LoR 牌组与手牌

## 数量规则

| 项目 | 默认值 | 结算时机 |
| --- | ---: | --- |
| 初始牌组容量 | 9 | 核心书页可保存未组完的牌组，开战至少带 1 张 |
| 同名上限 | 3 | 保存时按 ID 校验，开战时再按实际名称校验 |
| 起手 | 4 | 开战时洗牌后抽取，第一幕不再额外抽牌 |
| 每幕抽牌 | 1 | 幕末为下一幕准备手牌，读档不重复抽取 |
| 普通抽取上限 | 8 | 按当前全部手牌计数 |
| 直接置入上限 | 10 | 生成新书页，不消耗抽牌堆，不计入抽牌统计 |

例如 7 张普通书页加 1 张弹药时，普通抽取停止。直接置入还能再放 2 张。持有 10 张时，先移出至少 3 张才能再抽 1 张。初始牌组的容量和同名限制不限制战斗中生成的书页。

机制参考 [Combat Pages](https://libraryofruina.wiki.gg/wiki/Combat_Pages) 的抽取与置入上限，以及 [The Thumb](https://libraryofruina.wiki.gg/wiki/The_Thumb_%28reception%29) 的弹药置入。起手 4 张按本项目约定执行。

## 运行时接入

`startEncounterFromSeeds` 和 `startEncounterFromTableSelection` 的第二个参数支持 `lorDecks`，按角色 ID 指定。未配置的角色继续走原有的技能选择流程。示例中的 `actorId` 是战斗角色 ID，`service` 是 CombatRuntimeService 实例。

```js
const page = (id, name) => ({
    kind: 'skill_lor', id, name, cost: 1,
    dice: [{ category: 'offense', dieType: 'pierce', min: 2, max: 4 }],
});
const ammo = { ...page('ammo', '弹药'), cost: 0, keywords: ['exhaust'] };
const supply = {
    ...page('supply', '补给'),
    onUse: [{ op: 'addPageToHand', who: 'self', pageId: 'ammo', amount: '2' }],
};
const options = {
    seed: 'deck-example',
    lorDecks: {
        [actorId]: {
            pages: [supply, ammo, page('a', '试探'), page('b', '追击')],
            deckPageIds: ['supply', 'a', 'b', 'supply', 'a', 'b', 'supply', 'a', 'b'],
        },
    },
};
const started = await service.startEncounterFromSeeds(seedText, options);
const hand = started.combatants.find(actor => actor.id === actorId).handPages;
```

- `pages` 补充角色的技能目录，ID 不可重复。生成用的书页可以只注册在目录中。置入时从接收者的目录按 ID 查找。沙盒单独调用 `executeBlockList` 时可传 `context.pages`。
- 可以在角色配置中传入 `keyPage`，从核心书页读取 `deckPageIds` 和被动。显式传入的 `deckPageIds` 优先。LoR 被动可携带 `deckBonuses`，例如 `{ handLimit: 1, insertLimit: 1, drawPerScene: 1 }`。其他可调项为 `deckSize`、`copies` 和 `openingHand`。各项是非负整数增量，叠加后最大 64。置入上限至少等于普通抽取上限。
- 选牌时读取 `handPages`，用其中的 ID 作为行动槽的 `skillId`。完整回合调度会预留每个行动槽的牌，同一份实体不能重复使用。普通已用书页在幕末进入弃牌堆，`exhaust` 使用后移除，`equip` 使用后回到牌库底。未执行的预留页退回手牌，置入已满时回牌库顶。
- 需要继续抽牌且牌库为空时，使用同一战斗随机源洗回弃牌堆。两堆都为空时停止。手牌、牌序、弃牌和随机游标随战斗保存。仅传 `handCount` 且完全未提供牌库的旧沙盒仍支持模拟抽取，显式空牌库与空弃牌堆不会产生书页。
- 本次接入覆盖纯逻辑、完整回合服务和存储。单独调用 `resolveLorAction` 可运行抽取及置入积木，选牌预留与换幕补牌由 `resolveCombatRound` 负责。尚未提供界面组牌入口、完整装备准备阶段或自动弹药被动。示例中的弹药只是用于演示的普通书页。
