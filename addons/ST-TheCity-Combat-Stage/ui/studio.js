import { check, POSES } from '../lib/common.js';
import { template } from '../lib/drafts.js';
import { exportProject, mergeProject, readProject } from '../lib/library.js';
import { Player } from '../lib/player.js';
import { dragWindow, icon, options, pressed } from './dom.js';
import { AssetEditor } from './asset-editor.js';
import { DraftEditor } from './draft-editor.js';

const files = ['workshop.html', 'workshop.css'];
export async function createStudio(db, connection, embedded) {
    const [markup, css] = embedded ?? await Promise.all(files.map(async path => {
        const response = await fetch(new URL(path, import.meta.url));
        check(response.ok, '工坊资源加载失败，请检查安装目录');
        return response.text();
    }));
    const container = document.createElement('div');
    container.id = 'thecity-stage';
    const root = container.attachShadow({ mode: 'open' });
    // Only bundled static markup is parsed. All user/model values use textContent or value.
    root.innerHTML = markup;
    const style = document.createElement('style');
    style.textContent = css;
    root.prepend(style);
    for (const node of root.querySelectorAll('[data-i]')) node.prepend(icon(node.dataset.i));
    const studio = new Studio(root, db, connection);
    document.body.append(container);
    return studio;
}

class Studio {
    constructor(root, db, connection) {
        this.root = root;
        const $ = this.$ = id => root.getElementById(id);
        const dialog = this.dialog = $('studio');
        this.db = db;
        this.connection = connection;
        this.host = connection.host;
        this.catalog = [];
        this.tabName = 'import';
        this.live = false;
        this.opened = false;
        this.mini = false;
        this.state = 0;
        this.player = new Player($('stage'), db, (frame, playing) => this.art.onFrame(frame, playing), e => this.error(e));
        this.drafts = new DraftEditor(this);
        this.art = new AssetEditor(this);
        this.tab('import');
        for (const name of ['import', 'generate', 'draft']) $(name + 'Tab').onclick = () => this.tab(name);
        $('preview').onclick = () => this.view(false);
        $('live').onclick = () => {
            this.view(true);
            if (!this.battle) this.sync();
        };
        $('sync').onclick = () => this.sync();
        $('play').onclick = () => {
            const { player } = this;
            if (player.playing) {
                player.play(false);
                player.paint();
            } else if (player.plan ? player.time >= player.plan.duration : this.art.frame >= (player.clip?.meta.order.length ?? 1) - 1) {
                player.replay();
            } else { player.play(true); player.paint(); }
        };
        $('replay').onclick = () => this.player.replay();
        $('background').onchange = () => this.run('正在切换背景…', async () => {
            const id = $('background').value;
            await db.setOption('background', id);
            this.background = this.catalog.find(m => m.id === id);
            if (!this.live && this.art.clip?.meta.pose === 'background') {
                this.live = true;
                this.status('已切至战斗现场预览所选背景');
            } else this.status('背景已切换');
            this.view(this.live);
        });
        $('auto').onchange = () => this.run('更新小窗设置…', async () => {
            const value = $('auto').checked;
            await db.setOption('auto', value);
            connection.auto = value;
            this.status(value ? '开战或收到新战局的首回合时自动显示小窗' : '已关闭自动显示小窗');
        });
        $('readProject').onclick = () => $('projectFile').click();
        $('projectFile').onchange = () => {
            const file = $('projectFile').files[0];
            $('projectFile').value = '';
            if (!file) return;
            this.run('正在校验工程…', async signal => {
                const pkg = mergeProject(await readProject(file, signal), this.catalog, this.drafts.saved);
                if (signal.aborted) return;
                const label = pkg.clips.length + ' 项素材、' + pkg.drafts.length + ' 份草稿，跳过 ' + pkg.skipped + ' 项重复内容';
                if (!pkg.clips.length && !pkg.drafts.length) return this.status('没有新内容 · ' + label);
                if (!confirm('导入 ' + label + '？')) return this.status('已取消导入');
                this.committing();
                if (this.background) pkg.background = '';
                await db.importPackage(pkg);
                await this.refresh();
                this.view(this.live);
                this.status('已导入 ' + label);
            }, true);
        };
        $('backup').onclick = () => this.run('正在打包工程…', async signal => {
            if ((this.art.dirty || this.drafts.dirty) && !confirm('工程只包含已保存的素材和草稿。继续导出？')) return this.status('已取消导出');
            await exportProject(db, signal);
            this.status('已导出工程 · 不含接口配置与密钥');
        }, true);
        $('mini').onclick = () => this.windowMode(!this.mini);
        $('close').onclick = () => this.close();
        dialog.addEventListener('cancel', e => { e.preventDefault(); this.close(); });
        dialog.addEventListener('keydown', e => {
            if (e.key === 'Escape' && this.mini) { e.preventDefault(); this.close(); }
            e.stopPropagation();
        });
        $('cancel').onclick = () => this.cancel();
        const reposition = dragWindow(dialog, $('grip'));
        window.addEventListener('resize', reposition);
        document.addEventListener('visibilitychange', () => {
            if (this.opened) this.player.play(this.player.playing);
        });
    }

    status = (message, kind = '') => {
        this.$('message').textContent = message;
        this.root.querySelector('footer').className = 'row ' + kind;
    };

    error = error => {
        let message = error?.message || '操作失败';
        if (error?.name === 'QuotaExceededError') message = '本机存储空间不足，保存未完成';
        if (error?.name === 'ConstraintError') message = '素材已存在，请刷新素材库后重试';
        if (error instanceof TypeError && /fetch/i.test(message)) message = '连接失败，请检查地址、跨域许可或浏览器的安全连接限制';
        this.status(message.slice(0, 220), 'error');
    };

    busy(on) {
        for (const id of ['inputs', 'saveDraft', 'exportPack', 'backup', 'readProject', 'remove',
            'fresh', 'background', 'auto', 'sync', 'mini', 'importTab', 'generateTab', 'draftTab']) this.$(id).disabled = on;
        this.$('saveClip').disabled = on || !this.art.clip;
        for (const id of ['items', 'strip', 'edits', 'progress']) this.$(id).inert = on;
        this.$('cancel').hidden = !on || !this.job?.cancellable;
    }

    cancel(reason = '操作已取消，已发出的酒馆请求可能仍在服务端运行') {
        if (!this.job?.cancellable) return;
        clearTimeout(this.job.timer);
        this.job.controller.abort();
        this.job = null;
        this.busy(false);
        this.status(reason);
    }

    committing() {
        this.job.cancellable = false;
        clearTimeout(this.job.timer);
        this.$('cancel').hidden = true;
    }

    run = async (label, action, cancellable = false) => {
        if (this.job) return;
        const job = this.job = { controller: new AbortController(), cancellable };
        if (cancellable) job.timer = setTimeout(() => {
            if (job === this.job) this.cancel('等待超时，未自动重试');
        }, 180000);
        this.busy(true);
        this.status(label, 'busy');
        try {
            await action(job.controller.signal);
        } catch (error) {
            if (job === this.job) this.error(error);
        } finally {
            clearTimeout(job.timer);
            if (job === this.job) {
                this.job = null;
                this.busy(false);
            }
        }
    };

    async refresh() {
        const [catalog, drafts, background] = await Promise.all([this.db.catalog(), this.db.drafts(), this.db.option('background')]);
        this.catalog = catalog.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        this.background = catalog.find(m => m.id === background && m.pose === 'background');
        this.drafts.saved = drafts;
        this.drafts.updateList();
        this.art.renderCatalog();
        const entries = catalog.filter(m => m.pose === 'background').map(m => [m.id, m.name]);
        options(this.$('background'), [['', '暮色高架 · 内置'], ...entries], this.background?.id || '');
    }

    tab(name) {
        const { $ } = this;
        this.tabName = name;
        for (const tab of ['import', 'generate', 'draft']) pressed($(tab + 'Tab'), name === tab);
        const draft = name === 'draft';
        $('art').hidden = $('saveClip').hidden = draft;
        $('draft').hidden = $('saveDraft').hidden = $('exportPack').hidden = !draft;
        $('ai').hidden = name !== 'generate';
        $('local').hidden = name !== 'import';
        $('layoutTitle').textContent = name === 'generate' ? '出图排列' : 'PNG 排列';
        $('sequence').textContent = name === 'generate' ? '单图' : '单图 / 序列';
        this.art.prompt();
        this.root.querySelector('.scroll').scrollTop = 0;
    }

    artFromRole(name, description) {
        if (!this.art.confirm()) return;
        this.art.reset();
        this.art.renderCatalog();
        this.$('name').value = name;
        this.$('brief').value = description;
        this.art.reflect();
        this.tab('generate');
        this.view(false);
        this.status('角色设定已带入，可继续选择立绘、动作或精灵图');
    }

    get battle() { return this.connection.battle; }

    roster() {
        const units = this.battle?.units ?? [];
        options(this.$('unit'), [['', units.length ? '选择参战者' : '暂无战局'],
            ...units.map(u => [u.id, u.name + ' · ' + u.id])]);
        const connected = Boolean(globalThis.TheCityCombat);
        this.$('connection').textContent = connected ? 'Combat 已连接' : this.connection.preview ? '离线演练' : '独立编辑';
        this.$('connection').classList.toggle('ready', connected);
    }

    sync() {
        return this.run('正在读取战局…', async () => {
            check(globalThis.TheCityCombat?.getActiveEncounter, '当前未连接 Combat，仍可制作素材与草稿');
            await this.connection.sync();
            this.roster();
            this.view(true);
            this.status(this.battle ? '已读取 · ' + this.battle.units.length + ' 名参战者' : '当前聊天没有进行中的战斗');
        });
    }

    onBattle(chatChanged = false) {
        if (!this.opened) return;
        if (chatChanged) {
            this.cancel('聊天已切换，旧请求的结果会被丢弃');
            this.$('token').value = '';
            this.art.reference.reset('none');
            this.art.prompt();
        }
        this.roster();
        if (this.live) this.view(true);
    }

    view(live) {
        const { $, battle } = this;
        this.live = live;
        pressed($('live'), live);
        pressed($('preview'), !live);
        $('roundInfo').hidden = !live;
        $('progress').hidden = $('filmEditor').hidden = live;
        const reference = !live && !this.art.clip ? this.art.reference.pending?.preview : null;
        const m = this.art.clip?.meta;
        $('caption').textContent = live
            ? battle ? '第 ' + battle.round + ' 回合 · ' + (this.connection.preview ? '示例' : battle.ended ? '战斗结束' : '已同步') : '等待战斗开始'
            : m ? (m.name || '未命名') + ' · ' + POSES[m.pose] : reference ? '参考立绘 · ' + reference.meta.name : '占位预览';
        $('roundInfo').textContent = battle ? battle.units.length + ' 人 · ' + battle.cues.length + ' 次可识别行动' : '暂无战局';
        this.art.onFrame(0, false, true);
        if (this.opened) void this.player.show({ live, battle, catalog: this.catalog, background: this.background,
            clip: this.art.clip ?? reference, autoplay: !matchMedia('(prefers-reduced-motion: reduce)').matches }).catch(this.error);
    }

    windowMode(mini) {
        const { dialog, $ } = this;
        if (dialog.open) dialog.close();
        this.mini = mini;
        if (mini) $('token').value = '';
        dialog.classList.toggle('mini', mini);
        dialog.style.removeProperty('inset');
        dialog.style.removeProperty('width');
        $('mini').replaceChildren(icon('mini'), mini ? '展开' : '小窗');
        if (mini) dialog.show();
        else dialog.showModal();
    }

    async open(live = false, mini = false) {
        if (this.opened) {
            if (!mini && this.mini) this.windowMode(false);
            if (live) this.view(true);
            return;
        }
        const ticket = ++this.state;
        const { $ } = this;
        await this.refresh();
        const prefs = await this.db.option('generator');
        if (ticket !== this.state) return;
        $('provider').value = prefs?.provider === 'independent' ? 'independent' : 'tavern';
        $('size').value = prefs?.size || 'auto';
        $('model').value = prefs?.model || '';
        $('url').value = prefs?.url || '';
        $('auto').checked = this.connection.auto;
        this.art.reflect();
        this.roster();
        this.opened = true;
        this.windowMode(mini);
        this.view(live);
        this.status(live ? '战斗演出已就绪' : '准备就绪 · 保存后即可用于战斗演出');
        if (!this.battle && globalThis.TheCityCombat?.getActiveEncounter) {
            void this.connection.sync().then(() => {
                if (this.state === ticket) this.onBattle();
            }).catch(this.error);
        }
    }

    close(force = false) {
        if (!force) {
            if (this.job && !this.job.cancellable) return this.status('正在保存，请稍候');
            if ((this.art.dirty || this.drafts.dirty || this.job) && !confirm('放弃未保存的编辑并关闭工坊？')) return;
        }
        this.state++;
        this.cancel();
        this.opened = false;
        this.dialog.close();
        this.player.hide();
        this.art.reset();
        this.drafts.write(template());
        this.$('token').value = this.$('brief').value = '';
        this.$('prompt').textContent = '';
        this.tab('import');
    }
}
