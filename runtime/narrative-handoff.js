import { EXTERNAL_COMBAT_EVENTS } from './external-bridge.js';

const compact = value => String(value ?? '').replace(/[<>\r\n{}]/g, ' ').trim().slice(0, 60);

export function formatHandoff(round, outcome, actors, report) {
    const result = { round: '本幕结算', settled: '战斗结束', retreat: '脱战撤离' }[outcome];
    const actions = (report?.summaries ?? []).slice(0, 6).map(a =>
        compact(a.actor) + '·' + compact(a.skill) + ' → ' + compact(a.target) + ' ' + compact(a.result));
    const alive = actors.filter(a => a.hp > 0).map(a => compact(a.name) + ' HP ' + a.hp + '/' + a.maxHp
        + (a.maxStagger ? ' 混乱 ' + a.stagger + '/' + a.maxStagger : ''));
    return ['<战斗结算 第' + round + '幕>', result, actions.join('，'), '存活 ' + (alive.join('，') || '无'),
        '</战斗结算>', '本场战斗已由系统在本地完成数值结算，请据此续写剧情，不要重新计算数值。'].filter(Boolean).join('\n');
}

// A card claims the handoff synchronously with preventDefault(), handled,
// or waitUntil(). Never retry through another channel after a partial send.
export async function handoffToChat({ message, receipt, check, retry, host = globalThis }) {
    const waits = [];
    const detail = { ...receipt, message, handled: false, waitUntil(task) { waits.push(Promise.resolve(task)); } };
    const event = new host.CustomEvent(EXTERNAL_COMBAT_EVENTS.HANDOFF_TO_CHAT, { cancelable: true, detail });
    host.dispatchEvent(event);
    if (event.defaultPrevented || detail.handled || waits.length) {
        await Promise.all(waits);
        return 'card';
    }
    check();
    const api = host.TavernHelper ?? host;
    if (typeof api.createChatMessages === 'function' && typeof api.triggerSlash === 'function') {
        if (!retry) await api.createChatMessages([{ role: 'user', message }], { refresh: 'affected' });
        check();
        await api.triggerSlash('/trigger');
        return 'helper';
    }
    const input = host.document.querySelector('#send_textarea');
    const send = host.document.querySelector('#send_but');
    if (!input || !send || send.disabled || input.value) throw new Error('Chat composer unavailable.');
    if (!retry) {
        input.value = message;
        input.dispatchEvent(new host.Event('input', { bubbles: true }));
    }
    send.click();
    return 'composer';
}
