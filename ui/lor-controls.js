import { t } from '../i18n/index.js';
import { SPEED_PRESETS, speedPresetFor, isUsableSpeedDie } from '../engine/lor-speed.js';
import { canUseEgoScope, isEgoPageAvailable, getEffectivePageCost, lorLight, switchLorStance } from '../engine/lor-deck.js';

const label = key => t('lor.' + key);
function element(tag, text = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}
function button(text, action) {
    const btn = element('button', text);
    btn.type = 'button';
    btn.className = 'btn btn-xs menu_button';
    btn.addEventListener('click', action);
    return btn;
}
function field(root, object, key, type, refresh) {
    const row = element('label', label(key) + ' ');
    const input = element(Array.isArray(type) ? 'select' : 'input');
    if (Array.isArray(type)) {
        for (const value of type) input.add(new Option(label(value), value));
    } else input.type = type;
    if (type === 'checkbox') input.checked = Boolean(object[key]);
    else input.value = object[key] ?? '';
    input.addEventListener('change', () => {
        object[key] = type === 'checkbox' ? input.checked : type === 'number' ? Number(input.value) : input.value.trim();
        refresh();
    });
    row.append(input);
    root.append(row);
}

export function editSpeedPassives(root, asset, refresh) {
    const passives = asset.passives ??= [];
    const index = passives.findIndex(p => speedPresetFor(p));
    const current = passives[index];
    const row = element('label', '速战速决（唯一被动） ');
    const select = element('select');
    select.add(new Option('无速战速决', ''));
    for (const p of SPEED_PRESETS) {
        const b = p.speedDieBonuses;
        select.add(new Option(p.name + ' · ' + p.cost + '点 · +' + b.baseBonus
            + (b.bonusAtEmotion ? '，情感Ⅲ再 +1' : ''), p.id));
    }
    select.value = current ? speedPresetFor(current).id : '';
    select.addEventListener('change', () => {
        const preset = SPEED_PRESETS.find(p => p.id === select.value);
        if (!preset) passives.splice(index, 1);
        else if (current) passives[index] = { ...current, ...structuredClone(preset),
            id: SPEED_PRESETS.some(p => p.id === current.id) ? preset.id : current.id };
        else passives.push(structuredClone(preset));
        refresh();
    });
    row.append(select);
    const broken = element('label', ' 永久破碎（独立被动） ');
    const count = element('select');
    const id = 'lor.permanent_break';
    const other = passives.filter(p => p.id !== id).reduce((n, p) => n + (p.permanentBrokenDice ?? 0), 0);
    for (let i = 0; i <= 6; i++) count.add(new Option(i + ' 颗', String(i)));
    count.value = String(passives.find(p => p.id === id)?.permanentBrokenDice ?? 0);
    count.addEventListener('change', () => {
        asset.passives = passives.filter(p => p.id !== id);
        if (Number(count.value)) asset.passives.push({ id, name: '永久破碎', cost: 0, permanentBrokenDice: Number(count.value) });
        refresh();
    });
    broken.append(count);
    if (other) broken.append('（已有其他被动破碎 ' + other + ' 颗）');
    root.append(row, broken, element('p', '下方只填基础骰。情感Ⅳ自动加 1 颗，总计最多 6 颗。'));
}

export function editEgo(root, asset, refresh) {
    const config = asset.egoConfig ??= { scope: 'personal', unlockEmotionLevel: 1, cooldownEmotionCoins: 6 };
    const grid = element('div');
    grid.className = 'form-grid';
    field(grid, config, 'scope', ['personal', 'floor'], refresh);
    for (const key of ['unlockEmotionLevel', 'cooldownEmotionCoins']) field(grid, config, key, 'number', refresh);
    field(grid, config, 'oncePerEncounter', 'checkbox', refresh);
    for (const key of ['conditionNote', 'conditionExpr']) field(grid, config, key, 'text', refresh);
    root.append(grid);
}

export function editStances(root, asset, catalog, refresh) {
    function section(title) {
        const box = element('div');
        box.className = 'workspace-section';
        box.append(element('strong', title));
        root.append(box);
        return box;
    }
    function idsEditor(box, ids, max) {
        const choices = element('select');
        for (const page of catalog) choices.add(new Option(page.name + ' · ' + page.id, page.id));
        const custom = element('input');
        custom.placeholder = label('unknownId');
        const add = button('+ ' + label('add'), () => {
            const value = custom.value.trim() || choices.value;
            if (value && ids.length < max) { ids.push(value); refresh(); }
        });
        add.disabled = ids.length >= max;
        const row = element('div');
        row.className = 'form-grid';
        row.append(choices, custom, add);
        box.append(row);
        ids.forEach((id, i) => {
            const chip = element('span', id);
            chip.className = 'tag-chip';
            if (i) chip.append(button('↑', () => { ids.splice(i - 1, 0, ...ids.splice(i, 1)); refresh(); }));
            chip.append(button('×', () => { ids.splice(i, 1); refresh(); }));
            box.append(chip);
        });
    }
    for (const key of ['egoPageIds', 'floorEgoPageIds', 'startingHandPageIds']) {
        idsEditor(section(label(key)), asset[key] ??= [], key === 'startingHandPageIds' ? 4 : 5);
    }
    const list = asset.stanceDecks ??= [];
    const header = section(label('stanceDecks'));
    if (list.length < 4) header.append(button('+', () => {
        let i = 1;
        while (list.some(s => s.id === 'stance_' + i)) i++;
        list.push({ id: 'stance_' + i, name: label('stanceDecks') + i, switchCost: 0, powerBonus: 0,
            deckPageIds: list.length ? [] : [...asset.deckPageIds] });
        refresh();
    }));
    list.forEach((stance, i) => {
        const box = section('#' + (i + 1) + ' ' + stance.name);
        if (i) box.append(button('↑', () => { list.splice(i - 1, 0, ...list.splice(i, 1)); refresh(); }));
        box.append(button('×', () => { list.splice(i, 1); refresh(); }));
        const grid = element('div');
        grid.className = 'form-grid';
        for (const key of ['id', 'name', 'switchCost', 'powerBonus']) {
            field(grid, stance, key, ['id','name'].includes(key) ? 'text' : 'number', refresh);
        }
        box.append(grid);
        idsEditor(box, stance.deckPageIds, 9);
    });
}

export function slotOptions(actor) {
    if (!actor?.handPages) return actor?.skills ?? [];
    return [...actor.handPages.map((p, handIndex) => ({ ...p, handIndex })),
        ...(actor.egoPool ?? []).filter(e => isEgoPageAvailable(e,
            e.scope === 'floor' ? actor.floorEmotionLevel : actor.emotionState?.level ?? 0, actor)
            && getEffectivePageCost(e.page, actor) <= lorLight(actor)).map(e => e.page)];
}

export function previewActor(actor, changes) {
    return changes.has(actor?.id) ? switchLorStance(actor, changes.get(actor.id)) : actor;
}

export function renderLorControls(root, actors, slots, changes, refresh) {
    if (!root) return;
    const expanded = new Set([...root.querySelectorAll('details[open]')].map(node => node.dataset.actor));
    root.replaceChildren();
    for (const original of actors) {
        if (!original.lorDeckRules || original.hp <= 0) continue;
        const actor = previewActor(original, changes);
        const box = element('article');
        box.className = 'am2-combatant-card am2-lor-loadout';
        const assigned = slots.filter(s => s.actorId === actor.id);
        const spent = assigned.reduce((total, slot) => {
            const page = actor.handPages[slot.handIndex] ?? actor.skills.find(p => p.id === slot.skillId);
            return total + (page && slot.skillId ? getEffectivePageCost(page, actor) : 0);
        }, lorLight(original) - lorLight(actor));
        const line = element('strong', actor.name + ' · ' + label('emotion') + ' ' + (actor.emotionState?.level ?? 0)
            + ' · ' + label('light') + ' ' + spent + ' / ' + lorLight(original));
        if (spent > lorLight(original)) line.style.color = '#ff6565';
        box.append(line);
        if (actor.stanceDecks?.length > 1) {
            const select = element('select');
            for (const stance of actor.stanceDecks) {
                const cost = stance.id === original.activeStanceId ? 0 : stance.switchCost;
                const opt = new Option(stance.name + ' · ' + label('switchCost') + ' ' + cost, stance.id);
                opt.disabled = cost > lorLight(original);
                select.add(opt);
            }
            select.value = actor.activeStanceId;
            select.addEventListener('change', () => {
                if (select.value === original.activeStanceId) changes.delete(actor.id);
                else changes.set(actor.id, select.value);
                for (const slot of assigned) { slot.skillId = ''; delete slot.handIndex; }
                refresh();
            });
            box.append(select);
        }
        const ego = element('details');
        ego.dataset.actor = actor.id;
        ego.open = expanded.has(actor.id);
        const visibleEgo = (actor.egoPool ?? []).filter(e => canUseEgoScope(e, actor));
        if (visibleEgo.length) {
            ego.append(element('summary', label('ego') + ' · ' + visibleEgo.length));
            box.append(ego);
        }
        for (const e of visibleEgo) {
            const level = e.scope === 'floor' ? actor.floorEmotionLevel : actor.emotionState?.level ?? 0;
            const cost = getEffectivePageCost(e.page, actor);
            const free = assigned.find(s => !s.skillId && isUsableSpeedDie(actor.speedDice?.[s.speedDieIndex]));
            const btn = button([e.page.name, label(e.scope), label('emotion') + ' ' + level + '/' + e.unlockEmotionLevel,
                label('light') + ' ' + cost, label('cooldown') + ' ' + e.cooldownRemaining,
                label('uses') + ' ' + e.usedCount + (e.oncePerEncounter ? '/1' : '')].join(' · '), () => {
                free.skillId = e.pageId;
                delete free.handIndex;
                refresh();
            });
            btn.disabled = !free || !isEgoPageAvailable(e, level, actor) || cost + spent > lorLight(original)
                || slots.some(s => s.skillId === e.pageId && (e.scope === 'floor'
                    ? actors.some(a => a.id === s.actorId && a.faction === actor.faction) : s.actorId === actor.id));
            ego.append(btn);
            if (e.conditionNote) ego.append(element('small', e.conditionNote));
        }
        root.append(box);
    }
}
