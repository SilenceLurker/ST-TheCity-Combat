import { el, options } from './dom.js';
import { buildPack, DAMAGE, DICE, SINS, template, validateDraft } from '../lib/drafts.js';
import { generateDraft } from '../lib/generate.js';
import { saveJson } from '../lib/common.js';

function input(parent, title, key, value, range, cls) {
    const label = el('label', title, cls);
    const select = range && !Array.isArray(range);
    const node = el(select ? 'select' : 'input');
    node.dataset.field = key;
    if (select) options(node, Object.entries(range), value);
    else {
        if (range) {
            node.type = 'number';
            [node.min, node.max] = range;
        } else node.maxLength = 64;
        node.value = value;
    }
    label.append(node);
    parent.append(label);
    return node;
}

function dieRow(group, die) {
    const row = el('div', null, 'row die');
    input(row, '骰子', 'type', die.type, DICE);
    input(row, '下限', 'min', die.min, [0, 99]);
    input(row, '上限', 'max', die.max, [0, 99]);
    const remove = el('button', '−');
    remove.title = '移除骰子';
    remove.onclick = () => {
        if (group.childElementCount > 1) {
            row.remove();
            group.dispatchEvent(new Event('input', { bubbles: true }));
        }
    };
    row.append(remove);
    group.append(row);
}

function skillRow(s, index, lor) {
    const item = el('section', null, 'stack');
    const heading = el('div', null, 'row');
    input(heading, (lor ? '战斗书页 ' : '技能 ') + (index+1), 'name', s.name, null, 'fill');
    item.append(heading);
    if (lor) {
        input(heading, '费用', 'cost', s.cost, [0, 9], 'cost');
        const dice = el('div', null, 'stack dice');
        for (const die of s.dice) dieRow(dice, die);
        const add = el('button', '＋ 添加骰子', 'link');
        add.onclick = () => {
            if (dice.childElementCount < 5) {
                dieRow(dice, { type: 'slash', min: 1, max: 4 });
                dice.dispatchEvent(new Event('input', { bubbles: true }));
            }
        };
        item.append(dice, add);
    } else {
        const affinities = el('div', null, 'grid two');
        input(affinities, '攻击', 'type', s.type, DAMAGE);
        input(affinities, '罪孽', 'sin', s.sin, SINS);
        const stats = el('div', null, 'grid three');
        input(stats, '基础威力', 'basePower', s.basePower, [0, 99]);
        input(stats, '硬币威力', 'coinPower', s.coinPower, [-99, 99]);
        input(stats, '硬币数', 'coins', s.coins, [1, 8]);
        item.append(affinities, stats);
    }
    return item;
}

function values(root) {
    return Object.fromEntries(Array.from(root.querySelectorAll('[data-field]'), n => [n.dataset.field, n.value]));
}

export class DraftEditor {
    constructor(app) {
        this.app = app;
        const { $, run, status } = app;
        this.$ = $;
        this.saved = [];
        this.write(template());
        $('draft').addEventListener('input', e => {
            if (!['drafts', 'mode'].includes(e.target.id)) this.dirty = true;
            if (e.target.hasAttribute('data-field') || e.target.closest('#skills')) this.statEdits = true;
        });
        $('mode').onchange = () => {
            if (!this.confirm()) { $('mode').value = this.mode; return; }
            const next = template($('mode').value, $('roleName').value);
            next.description = $('description').value;
            this.write(next);
            status('已切换体系并应用对应的招式模板');
        };
        $('newDraft').onclick = () => {
            if (this.confirm()) this.write(template(this.mode));
        };
        $('drafts').onchange = () => {
            const selected = this.saved.find(d => d.id === $('drafts').value);
            if (this.confirm()) this.write(selected || template(this.mode));
            else this.updateList();
        };
        $('makeRole').onclick = () => run('正在请求酒馆文本模型…', async signal => {
            if (this.statEdits && !confirm('生成成功后会用新草稿替换当前未保存的数值和招式。继续请求模型？')) {
                return status('已取消，未请求模型');
            }
            const draft = await generateDraft(await app.host(), { mode: this.mode, brief: $('description').value, name: $('roleName').value }, signal);
            if (signal.aborted) return;
            this.write(draft);
            this.statEdits = this.dirty = true;
            status('草稿已生成，请核对数值后保存或导出');
        }, true);
        $('toArt').onclick = () => app.artFromRole($('roleName').value.trim(), $('description').value.trim());
        $('saveDraft').onclick = () => run('正在保存草稿…', async () => {
            const d = this.read();
            await app.db.saveDraft(d);
            await app.refresh();
            this.write(d);
            status('已保存草稿 · ' + d.name);
        });
        $('deleteDraft').onclick = () => run('正在删除草稿…', async () => {
            if (!confirm('删除本机的这份草稿？同名图片会保留。')) return status('已取消删除');
            await app.db.removeDraft(this.id);
            this.write(template(this.mode));
            await app.refresh();
            status('草稿已删除');
        });
        $('exportPack').onclick = () => run('正在校验配装…', async () => {
            const d = this.read();
            const pack = buildPack(d);
            const bridge = globalThis.TheCityCombat;
            const checked = typeof bridge?.validateEncounterAssets === 'function';
            if (checked) await bridge.validateEncounterAssets(pack, d.mode);
            saveJson(pack, d.name + '_' + d.mode + '_Combat配装');
            status(checked ? 'Combat 校验通过 · 请在解耦卡中选择「载入本场 JSON」'
                : '已导出配装 · 仅通过工坊校验，本场载入需 Combat 1.1.0 桥接和配套解耦卡');
        });
    }

    confirm() { return !this.dirty || confirm('当前角色草稿未保存，放弃这次编辑？'); }

    updateList() {
        const { $ } = this;
        const saved = this.saved.some(d => d.id === this.id);
        options($('drafts'), [['', '未保存的新草稿'], ...this.saved.map(d => [d.id, d.name + ' · ' + d.mode.toUpperCase()])], saved ? this.id : '');
        $('deleteDraft').disabled = !saved;
    }

    write(d) {
        const { $ } = this;
        this.id = d.id;
        this.mode = $('mode').value = d.mode;
        $('roleName').value = d.name;
        $('description').value = d.description;
        this.updateList();
        const lor = d.mode === 'lor';
        const stats = $('stats');
        stats.replaceChildren();
        input(stats, '生命上限', 'maxHp', d.maxHp, [1, 99999]);
        input(stats, '最低速度', 'speedMin', d.speedMin, [1, 99]);
        input(stats, '最高速度', 'speedMax', d.speedMax, [1, 99]);
        if (lor) {
            input(stats, '混乱抗性', 'maxStagger', d.maxStagger, [1, 99999]);
            input(stats, '光芒上限', 'maxLight', d.maxLight, [0, 9]);
            input(stats, '基础速度骰', 'speedDice', d.speedDice, [1, 6]);
        } else input(stats, '等级', 'level', d.level, [1, 999]);
        $('skills').replaceChildren(...d.skills.map((s, i) => skillRow(s, i, lor)));
        $('packNote').textContent = (lor
            ? '核心书页与三种战斗书页，每种三张，共九张。每页最多五颗骰子。'
            : '人格与三项技能。解耦卡开战时的生命值沿用参战单位数据。') +
            '配装包只提供装备与招式，角色名用于匹配已有参战者。';
        this.statEdits = this.dirty = false;
    }

    read() {
        const { $ } = this;
        const skills = Array.from($('skills').children, item => this.mode === 'lc' ? values(item) : {
            ...values(item.firstElementChild), dice: Array.from(item.querySelectorAll('.die'), values),
        });
        return validateDraft({ id: this.id, mode: this.mode, name: $('roleName').value,
            description: $('description').value, ...values($('stats')), skills });
    }
}
