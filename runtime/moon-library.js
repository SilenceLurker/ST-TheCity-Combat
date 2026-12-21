// The 1.6 card sends sourceCard and period, but its event id is in message MVU.
const SOURCE = '月亮计划正式版1.6_废墟图书馆解耦版';
const PERIOD = '废墟图书馆时期';

export function readMoonWorld(host = globalThis) {
    const api = host.TavernHelper ?? host;
    const vars = api.getVariables?.({ type: 'message', message_id: -1 });
    return vars?.stat_data?.世界状态;
}

function glovesFact(world) {
    const facts = Array.isArray(world.已发生事实) ? world.已发生事实 : [];
    for (const fact of [world.当前剧情偏离, ...facts.slice().reverse()]) {
        if (typeof fact !== 'string') continue;
        for (const line of fact.split(/[。！？\n]/u).reverse()) {
            if (!/手套/.test(line) || !/罗兰|奥利维耶|漆黑噤默/.test(line)) continue;
            if (/尚未|还未|没有|未能|未曾|未交|未归|未拿|未取|未还|没拿|没还|没交|并未|拒绝|失去|丢失|被夺|被收走/.test(line)) return false;
            if (/即将|准备|计划|如果|可能|将要|打算/.test(line)) continue;
            if (/罗兰.{0,12}(拿回|取回|收回|接过|戴上|重新获得)/.test(line)
                || /奥利维耶.{0,24}(交还|归还|还给|交给|交予|塞给)/.test(line)) return true;
        }
    }
}

export function moonEncounterMetadata(metadata, units, readWorld, factionOf) {
    if (metadata?.sourceCard !== SOURCE || metadata.period !== PERIOD
        || typeof metadata.blackSilenceUnlocked === 'boolean') return metadata;
    const unitName = u => [u.name, u.名称, u.externalKey].filter(Boolean).join(' ');
    const roland = units.find(u => /罗兰|漆黑噤默|\bRoland\b/i.test(unitName(u)));
    if (!roland) return metadata;
    let world;
    try { world = readWorld?.(); } catch { /* A card may run without message-variable access. */ }
    if (world?.时期 && world.时期 !== PERIOD) world = undefined;
    const progress = String(metadata.libraryProgress ?? world?.废墟图书馆进度 ?? '').trim();
    const known = /^(?:0[1-6]-\d{2}|07-0[12]|08-(?:0[1-9]|1[0-7]))$/.test(progress);
    const fact = glovesFact(world ?? {});
    if (!known && fact === undefined) return metadata;
    const duel = progress === '07-01' && units.some(u => /奥利维耶|奥利维叶|\bOlivier\b/i.test(unitName(u))
        && factionOf(u) !== factionOf(roland));
    return { ...metadata, ...(known ? { libraryProgress: progress } : {}),
        blackSilenceUnlocked: fact ?? (duel || progress === '07-02' || progress.startsWith('08-')) };
}
