const text = value => typeof value === 'string' ? value.trim().slice(0, 160) : '';
const hp = value => Math.max(0, Math.round(Number(value) || 0));

function unitSnapshot(actor) {
    const maxHp = Math.max(1, hp(actor.maxHp));
    const name = text(actor.name);
    const external = actor.metadata?.theCityExternal;
    return {
        id: text(actor.id), name,
        key: text(actor.externalKey ?? external?.externalKey),
        enemy: actor.faction === '敌方' || actor.faction === 'enemy',
        hp: Math.min(maxHp, hp(actor.hp)), maxHp,
        staggered: Boolean(actor.staggered || (actor.mode === 'LoR' && actor.maxStagger > 0 && actor.stagger === 0)
            || (Array.isArray(actor.statuses) && actor.statuses.some(s => ['混乱', 'staggered'].includes(s?.name ?? s)))),
    };
}

// Accept only complete, unambiguous lines emitted by Combat's latest-report formatter.
// Never infer action ownership from substring matches, shared names or narrative text.
export function reportCues(report, units) {
    if (typeof report !== 'string' || report.length > 131072) return [];
    const block = report.split('已结算行动：\n')[1]?.split('\n当前可观察状态：')[0];
    if (!block) return [];
    const names = new Map();
    for (const u of units) names.set(u.name, names.has(u.name) ? null : u.id);
    const cues = [];
    for (const line of block.split('\n').slice(0, 64)) {
        if (line.length > 1536 || line.split(' 使用 ').length !== 2 || line.split(' 对 ').length !== 2) continue;
        const match = /^\d+\. (.+?) 使用 (.+?) 对 (.+?)：(拼点胜(?:（遭反击）)?|单方面攻击|命中|反击命中|势均)；伤害 (\d+)；状态 .*；资源 .*$/.exec(line);
        if (!match || match[2].includes(' 使用 ') || match[2].includes(' 对 ') || match[3].includes(' 对 ')) continue;
        const actor = names.get(match[1]), target = names.get(match[3]);
        if (!actor || !target || actor === target) continue;
        cues.push({ actor, target, skill: match[2].slice(0, 60), damage: Number(match[5]),
            clash: ['拼点胜', '拼点胜（遭反击）', '势均'].includes(match[4]) });
    }
    return cues;
}

export function projectBattle(detail, previous = null, event = 'round') {
    const data = detail?.encounter ?? detail;
    const source = data?.units ?? data?.combatants;
    const id = text(data?.encounterId);
    if (!id || !Array.isArray(source)) return previous;
    const revision = hp(data.revision);
    const before = previous?.id === id && event !== 'start' ? previous : null;
    const ended = Boolean(data.ended || event === 'end');
    if (before && (before.ended || revision < before.revision || (revision === before.revision && !ended))) return previous;
    const units = source.slice(0, 32).filter(a => a?.id && a.name).map(unitSnapshot);
    if (!units.length && ended && before) units.push(...before.units);
    if (!units.length) return previous;
    const oldHp = new Map(before?.units.map(u => [u.id, u.hp]));
    const round = hp(data.round ?? data.currentRound);
    const keepLast = ended && before && before.round === round;
    const present = new Set(units.map(u => u.id));
    const cues = keepLast ? before.cues.filter(c => present.has(c.actor) && present.has(c.target))
        : event === 'round' ? reportCues(data.reportText, units) : [];
    const hurt = keepLast ? before.hurt.filter(id => present.has(id))
        : units.filter(u => u.hp < oldHp.get(u.id) && !cues.some(c => c.target === u.id && c.damage > 0)).map(u => u.id);
    // Intentionally retain no decks, messages, executable waitUntil, or report strings.
    return { id, revision, round, ended, units, cues, hurt };
}

export function posesFor(catalog, unit) {
    const result = {};
    const scores = {};
    const name = unit.name.toLowerCase();
    for (const m of catalog) {
        if (m.pose === 'background') continue;
        const sameName = name === m.name.toLowerCase();
        const score = m.bind
            ? ((unit.id === m.bind || unit.key === m.bind) ? (sameName ? 3 : 2) : 0)
            : sameName ? 1 : 0;
        if (!score || score < (scores[m.pose] ?? 0)) continue;
        result[m.pose] = scores[m.pose] === score ? null : m;
        scores[m.pose] = score;
    }
    return result;
}

export function planScene(battle, catalog) {
    const cast = battle.units.map(u => ({ ...u, poses: posesFor(catalog, u) }));
    const byId = new Map(cast.map(u => [u.id, u]));
    const steps = [];
    const duration = (unit, pose) => {
        const clip = unit.poses[pose];
        return clip ? Math.min(3200, Math.max(500, 1000 * clip.order.length / clip.fps)) : 650;
    };
    let time = 0;
    for (const cue of battle.cues) {
        const actor = byId.get(cue.actor), target = byId.get(cue.target);
        const attack = duration(actor, 'attack');
        const impact = Math.round(attack * 0.45);
        const length = Math.max(attack, impact + (cue.damage ? duration(target, 'hurt') : 350));
        steps.push({ ...cue, label: actor.name + '  /  ' + cue.skill + '   →   ' + target.name,
            start: time, impact, end: time + length });
        time += length;
    }
    const settle = time;
    if (battle.hurt.length) time += Math.max(...battle.hurt.map(id => duration(byId.get(id), 'hurt')));
    const fall = new Map();
    for (const u of cast) {
        const last = steps.findLast(s => s.target === u.id && s.damage);
        if (u.hp === 0) fall.set(u.id, last?.end ?? time);
    }
    return { ...battle, cast, steps, settle, duration: time, fall };
}

export function atTime(plan, ms) {
    const step = plan.steps.find(s => ms >= s.start && ms < s.end);
    return {
        label: step?.label ?? '',
        actors: plan.cast.map(u => {
            const elapsed = ms - (step?.start ?? 0);
            const sinceSettle = ms - plan.duration;
            let pose = 'idle', time = ms, active = false;
            if (ms >= plan.fall.get(u.id)) {
                pose = 'defeat';
                time = ms - plan.fall.get(u.id);
            } else if (step && step.actor === u.id) {
                pose = 'attack';
                time = elapsed;
                active = true;
            } else if (step && step.target === u.id) {
                if (elapsed >= step.impact && step.damage > 0) { pose = 'hurt'; time = elapsed - step.impact; }
                else if (step.clash) { pose = 'guard'; time = elapsed; }
            } else if (ms >= plan.settle && sinceSettle < 0 && plan.hurt.includes(u.id)) {
                pose = 'hurt';
                time = ms - plan.settle;
            } else if (sinceSettle >= 0) {
                time = sinceSettle;
                if (plan.ended && plan.cast.some(a => a.enemy !== u.enemy) && !plan.cast.some(a => a.enemy !== u.enemy && a.hp)) pose = 'victory';
                else if (u.staggered) pose = 'stagger';
            }
            const asset = u.poses[pose] ?? u.poses.idle ?? u.poses.portrait;
            const impact = step?.target === u.id && step.damage > 0 && elapsed >= step.impact
                ? { damage: step.damage, fraction: (elapsed - step.impact) / (step.end - step.start - step.impact) } : null;
            return { unit: u, pose, time, active, asset, impact };
        }),
    };
}
