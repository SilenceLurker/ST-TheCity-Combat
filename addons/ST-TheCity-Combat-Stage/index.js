import { projectBattle } from './lib/battle.js';
import { openLibrary } from './lib/library.js';
import { createStudio } from './ui/studio.js';
import { check } from './lib/common.js';

const context = () => globalThis.SillyTavern?.getContext?.();
const eventNames = {
    'thecity_combat:started': 'start',
    'thecity_combat:round_resolved': 'round',
    'thecity_combat:settled': 'end',
};

function report(error) {
    const message = error?.message || '工坊无法启动';
    if (globalThis.toastr?.error) globalThis.toastr.error(message, '演出工坊', { escapeHtml: true });
    else console.error('[Combat Stage]', message);
}

async function init() {
    if (document.getElementById('thecity-stage-open')) return;
    const standalone = !globalThis.SillyTavern;
    let generation = 0, studio, pending, db;
    const connection = {
        battle: null, auto: false,
        get imageSource() { return context()?.extensionSettings?.sd?.source; },
        async host() {
            const ctx = context();
            check(ctx, '酒馆生成功能需要在 SillyTavern 中打开');
            const host = await import('/script.js');
            check(!host.isGenerating?.(), '酒馆正在生成消息，请等它完成后再试');
            return ctx;
        },
        async sync() {
            const ticket = ++generation;
            const detail = await globalThis.TheCityCombat?.getActiveEncounter?.();
            if (ticket !== generation) return;
            if (detail) this.battle = projectBattle(detail, this.battle, 'sync');
            else if (!this.battle?.ended) this.battle = null;
        },
    };
    async function setup() {
        let scope = 'standalone';
        if (!standalone) {
            const users = await import('/scripts/user.js');
            scope = 'st:' + users.getCurrentUserHandle();
        }
        db = await openLibrary(scope);
        connection.auto = (await db.option('auto')) === true;
    }
    let ready;
    function connect() {
        return ready ??= setup().catch(error => { ready = null; throw error; });
    }
    async function open(live = false, mini = false) {
        await connect();
        try {
            studio ??= await (pending ??= createStudio(db, connection));
            await studio.open(live, mini);
        } finally { pending = null; }
    }
    function show(live) { void open(live).catch(report); }

    const settings = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    const drawer = document.createElement('div');
    drawer.id = 'thecity-stage-open';
    drawer.className = 'inline-drawer';
    drawer.innerHTML = '<div class="inline-drawer-toggle inline-drawer-header">' +
        '<b>都市战斗 · 演出工坊</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>' +
        '<div class="inline-drawer-content"><div class="flex-container">' +
        '<button type="button" id="thecity-stage-editor" class="menu_button">打开演出工坊</button>' +
        '<button type="button" id="thecity-stage-live" class="menu_button">战斗现场</button>' +
        '</div></div>';
    drawer.querySelector('#thecity-stage-editor').onclick = () => show(false);
    drawer.querySelector('#thecity-stage-live').onclick = () => show(true);
    (settings || document.body).append(drawer);

    function addShortcuts() {
        const menu = document.getElementById('extensionsMenu');
        if (menu && !document.getElementById('thecity-stage-wand')) {
            const wand = document.createElement('div');
            wand.id = 'thecity-stage-wand';
            wand.className = 'list-group-item flex-container flexGap5';
            wand.tabIndex = 0;
            wand.setAttribute('role', 'button');
            wand.innerHTML = '<i class="fa-solid fa-film"></i><span>演出工坊</span>';
            wand.onclick = () => show(false);
            wand.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') show(false); };
            menu.append(wand);
        }
        const combat = document.getElementById('st_thecity_combat_toggle_panel');
        if (combat && !document.getElementById('thecity-stage-shortcut')) {
            const button = document.createElement('button');
            button.type = 'button';
            button.id = 'thecity-stage-shortcut';
            button.className = 'menu_button';
            button.textContent = '演出小窗';
            button.onclick = () => void open(true, true).catch(report);
            combat.after(button);
        }
    }

    for (const [name, event] of Object.entries(eventNames)) {
        // Passive visual subscriber: no waitUntil, no settlement or loadout writes.
        window.addEventListener(name, e => {
            try {
                const previous = connection.battle;
                const next = projectBattle(e.detail, previous, event);
                if (!next || next === previous) return;
                generation++;
                connection.battle = next;
                if (studio?.opened) studio.onBattle();
                else if (connection.auto && !next.ended && (event === 'start' || previous?.id !== next.id)) {
                    void open(true, true).catch(report);
                }
            } catch (error) { report(error); }
        });
    }
    const ctx = context();
    if (ctx?.eventTypes?.CHAT_CHANGED) ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
        generation++;
        connection.battle = null;
        studio?.onBattle(true);
    });
    if (ctx?.eventTypes?.APP_READY) ctx.eventSource.on(ctx.eventTypes.APP_READY, addShortcuts);
    window.addEventListener('pagehide', e => {
        if (e.persisted) return;
        studio?.close(true);
        db?.close();
    });
    addShortcuts();
    void connect().catch(report);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => void init().catch(report), { once: true });
else void init().catch(report);
