import { el, icon, options, pressed } from './dom.js';
import { aborted, check, download, integer, LOOPS, POSES, uid } from '../lib/common.js';
import { decodeClip, drawFrame, exportFrame, exportSheet, frameOrder, orderedFiles, prepareClip, slot, validateMeta } from '../lib/media.js';
import { endpoint, generateImage, promptFor } from '../lib/generate.js';
import { PortraitPicker } from './portrait-picker.js';

export class AssetEditor {
    constructor(app) {
        this.app = app;
        const { $, run, status } = app;
        this.$ = $;
        options($('pose'), Object.entries(POSES));
        this.reference = new PortraitPicker(this);
        this.reset();
        $('art').addEventListener('input', e => {
            if (['name', 'bind', 'pose', 'fps', 'loop', 'scale', 'count', 'cols', 'rows', 'useKey', 'key', 'tolerance'].includes(e.target.id)) {
                this.dirty ||= Boolean(this.clip);
            }
            this.prompt();
        });
        $('unit').onchange = () => {
            const unit = app.battle?.units.find(u => u.id === $('unit').value);
            if (!unit) return;
            $('name').value = unit.name;
            $('bind').value = unit.id;
            this.update();
        };
        $('pose').onchange = () => {
            $('loop').checked = LOOPS.includes($('pose').value);
            this.update();
        };
        for (const key of ['fps', 'scale', 'loop', 'name', 'bind']) $(key).onchange = () => this.update();
        for (const key of ['cols', 'rows', 'count', 'key', 'useKey', 'tolerance']) {
            $(key).onchange = () => {
                if (['cols', 'rows'].includes(key)) this.gridDefaults();
                this.reflect();
                this.rebuild(['cols', 'rows', 'count'].includes(key));
            };
        }
        $('sequence').onclick = () => this.layout(false);
        $('sheet').onclick = () => this.layout(true);
        $('drop').onclick = () => $('png').click();
        $('png').onchange = () => {
            const files = orderedFiles($('png').files);
            $('png').value = '';
            if (files.length) this.import(files);
        };
        for (const type of ['dragover', 'dragenter', 'dragleave', 'drop']) {
            $('drop').addEventListener(type, e => {
                e.preventDefault();
                e.stopPropagation();
                $('drop').classList.toggle('over', type === 'dragover' || type === 'dragenter');
                if (type === 'drop' && e.dataTransfer.files.length) this.import(orderedFiles(e.dataTransfer.files));
            });
        }
        $('saveClip').onclick = () => run('正在保存素材…', () => this.save());
        $('fresh').onclick = () => {
            if (!this.confirm()) return;
            this.reset();
            app.tab('import');
            app.view(false);
            this.renderCatalog();
            status('已新建空白素材');
        };
        $('remove').onclick = () => run('正在删除素材…', async () => {
            const item = app.catalog.find(m => m.id === this.selected);
            if (!item || !confirm('删除本机的「' + item.name + ' · ' + POSES[item.pose] + '」？')) return status('已取消删除');
            await app.db.removeClip(item.id);
            this.reset();
            await app.refresh();
            app.view(app.live);
            status('素材已删除');
        });
        $('seek').oninput = () => app.player.scrub(Number($('seek').value));
        $('left').onclick = () => this.edit(-1);
        $('right').onclick = () => this.edit(1);
        $('cut').onclick = () => this.edit(0);
        $('resetOrder').onclick = () => {
            const m = this.clip.meta;
            m.order = frameOrder(m.sheet ? m.rows * m.cols : this.material.files.length);
            $('count').value = m.order.length;
            this.restrip(0);
        };
        $('saveFrame').onclick = () => run('正在导出 PNG…', async () => {
            const index = this.frame;
            const blob = await exportFrame(this.clip, index);
            download(blob, ($('name').value.trim() || '素材') + '_' + POSES[this.clip.meta.pose] + '_' + (index+1) + '.png');
            status('已导出当前帧 · ' + (index + 1));
        });
        $('saveSheet').onclick = () => run('正在合成 PNG 图集…', async () => {
            const { blob, cols, rows, count } = await exportSheet(this.clip);
            const tag = cols + '列' + rows + '行_' + count + '帧';
            download(blob, ($('name').value.trim() || '素材') + '_' + POSES[this.clip.meta.pose] + '_' + tag + '.png');
            status('已按当前帧序导出图集 · ' + tag);
        });
        $('provider').onchange = () => {
            $('token').value = '';
            this.reflect();
        };
        $('url').oninput = () => { $('token').value = ''; };
        $('makeImage').onclick = () => this.generate();
        $('animatePortrait').onclick = () => {
            const saved = app.catalog.find(m => m.id === this.selected && m.pose === 'portrait');
            if (!saved || !this.confirm()) return;
            this.reset();
            this.reference.reset(saved.id);
            this.write({ ...saved, pose: 'attack', sheet: true, cols: 4, rows: 2, order: frameOrder(8), fps: 8, loop: false });
            this.renderCatalog();
            app.tab('generate');
            app.view(false);
            status('已引用「' + saved.name + '」的立绘 · 可选择动作和帧数');
        };
    }

    confirm() { return !this.dirty || confirm('当前素材尚未保存，放弃这次编辑？'); }

    release() {
        this.clip?.close();
        this.clip = this.material = this.selected = null;
        this.dirty = false;
        this.frame = 0;
        this.$('strip').replaceChildren();
        this.$('edits').hidden = true;
        this.$('remove').hidden = true;
    }

    reset() {
        this.reference.reset();
        this.release();
        this.$('unit').value = '';
        this.$('brief').value = '';
        this.write({ pose: 'portrait', name: '', bind: '', sheet: false, cols: 4, rows: 2, fps: 8,
            tolerance: 45, scale: 100, loop: true, key: '', order: frameOrder(8) });
    }

    write(meta) {
        const { $ } = this;
        this.sheet = meta.sheet;
        for (const key of ['name', 'bind', 'pose', 'fps', 'scale', 'tolerance']) $(key).value = meta[key];
        $('cols').value = this.sheet ? meta.cols : 4;
        $('rows').value = this.sheet ? meta.rows : 2;
        this.gridDefaults();
        if (this.sheet) $('count').value = meta.order.length;
        $('loop').checked = meta.loop;
        $('useKey').checked = Boolean(meta.key);
        $('key').value = meta.key || '#00ff00';
        this.reflect();
    }

    settings(resetOrder = false) {
        const { $ } = this;
        let order = resetOrder ? undefined : this.clip?.meta.order;
        if (this.sheet && !order) order = frameOrder(integer($('count').value, '有效帧', 1, 64));
        return {
            name: $('name').value.trim(), pose: $('pose').value, bind: $('bind').value.trim(),
            sheet: this.sheet, cols: $('cols').value, rows: $('rows').value, order,
            fps: $('fps').value, loop: $('loop').checked, scale: $('scale').value,
            key: $('useKey').checked ? $('key').value : '', tolerance: $('tolerance').value,
        };
    }

    gridDefaults() {
        const { $ } = this;
        const n = Math.max(1, Math.min(64, Number($('cols').value) * Number($('rows').value)));
        $('count').value = $('count').max = n;
    }

    layout(sheet) {
        if (sheet === this.sheet) return;
        if (sheet && this.material?.files.length > 1) {
            if (!this.confirm()) return;
            this.release();
            this.app.view(false);
        }
        this.sheet = sheet;
        this.gridDefaults();
        this.reflect();
        this.rebuild(true);
    }

    reflect() {
        const { $ } = this;
        const background = $('pose').value === 'background';
        $('binding').hidden = background;
        $('nameLabel').textContent = background ? '背景名称' : '角色名';
        $('name').placeholder = background ? '例如 雾港' : '与参战角色同名';
        $('scale').disabled = background;
        $('key').disabled = $('tolerance').disabled = !$('useKey').checked;
        pressed($('sequence'), !this.sheet);
        pressed($('sheet'), this.sheet);
        $('png').multiple = !this.sheet;
        $('grid').hidden = !this.sheet;
        $('dropTitle').textContent = this.sheet ? '选择或拖入一张精灵图' : '选择或拖入 PNG';
        $('dropHint').textContent = this.sheet ? '从左到右、从上到下切分，最多 64 格' : '多张图片按文件名中的数字排序';
        const independent = $('provider').value === 'independent';
        $('independent').hidden = !independent;
        const m = this.clip?.meta;
        $('details').textContent = m ? m.order.length + ' 帧 · ' + m.dimensions[0].width + ' × ' + m.dimensions[0].height +
            ' px · ' + (m.bytes / 1048576).toFixed(2) + ' MiB' : (background ? '背景会居中裁切至 16∶9。' : '建议角色面向右侧，脚底对齐。敌方立绘会自动镜像。');
        $('saveClip').disabled = !this.clip;
        this.prompt();
    }

    prompt() {
        const { $ } = this;
        this.reference.sync();
        $('animatePortrait').hidden = $('pose').value !== 'portrait' ||
            !this.app.catalog.some(m => m.id === this.selected && m.pose === 'portrait');
        try { $('prompt').textContent = promptFor({ ...this.settings(true), brief: $('brief').value, reference: Boolean(this.reference.pending) }); }
        catch (error) { $('prompt').textContent = error.message; }
    }

    update() {
        this.reflect();
        if (!this.clip) return;
        this.dirty = true;
        try {
            const meta = validateMeta(this.settings(), this.material.files.length, true);
            Object.assign(this.clip.meta, meta, { slot: slot(meta) });
            this.app.view(false);
        } catch (error) { this.app.error(error); }
    }

    rebuild(resetOrder) {
        if (!this.material) return;
        this.app.run('正在更新预览…', async signal => {
            try {
                await this.load(this.settings(resetOrder), this.material.files, signal, this.selected, true);
            } catch (error) {
                if (this.clip) this.write(this.clip.meta);
                throw error;
            }
        });
    }

    import(files) {
        if (!this.confirm()) return;
        this.app.run('正在读取 PNG…', async signal => {
            const settings = this.settings(true);
            if (!settings.name && settings.pose === 'background') settings.name = files[0].name.replace(/\.png$/i, '').slice(0,64);
            await this.load(settings, files, signal, null, true);
        }, true);
    }

    async load(input, files, signal, selected, dirty) {
        const material = await prepareClip(input, files, signal, true);
        const clip = await decodeClip(material, signal);
        if (signal.aborted) { clip.close(); aborted(signal); }
        this.release();
        this.material = material;
        this.clip = clip;
        this.selected = selected;
        this.dirty = dirty;
        this.write(clip.meta);
        this.renderCatalog();
        this.strip();
        this.app.view(false);
        this.app.status(dirty ? '预览已更新 · 保存素材后才会用于战斗' : '正在预览 · ' + clip.meta.name);
    }

    async save() {
        const { app } = this;
        check(this.material, '请先导入或生成图片');
        const { files } = this.material;
        const meta = validateMeta(this.settings(), files.length);
        const same = app.catalog.find(m => m.slot === slot(meta));
        if (same && same.id !== this.selected && !confirm('替换已保存的「' + meta.name + ' · ' + POSES[meta.pose] + '」？')) {
            return app.status('已取消替换，预览已保留');
        }
        const id = same?.id ?? uid();
        const full = { ...this.material.meta, ...meta, id, slot: slot(meta) };
        await app.db.saveClip({ meta: full, files });
        this.selected = id;
        this.dirty = false;
        Object.assign(this.material.meta, full);
        await app.refresh();
        app.view(false);
        app.status('已保存 · ' + full.name + ' / ' + POSES[full.pose] + (full.pose === 'background' ? '，已设为当前背景' : ''));
    }

    generate() {
        const { app, $ } = this;
        this.prompt();
        if (this.reference.error) return app.status(this.reference.error, 'error');
        if (!this.confirm()) return;
        app.run('生成中，请勿重复提交…', async signal => {
            const input = this.settings(true);
            validateMeta(input, 1, true);
            const reference = await this.reference.value(signal);
            aborted(signal);
            const prompt = promptFor({ ...input, brief: $('brief').value, reference: Boolean(reference) });
            const prefs = { provider: $('provider').value, size: $('size').value, model: $('model').value.trim() };
            if (prefs.provider === 'independent') prefs.url = endpoint($('url').value).href;
            const host = prefs.provider === 'tavern' ? await app.host() : null;
            const png = await generateImage(host, { ...prefs, token: $('token').value, reference }, prompt, signal);
            aborted(signal);
            await this.load(input, [png], signal, null, true);
            await app.db.setOption('generator', prefs);
        }, true);
    }

    renderCatalog() {
        const { app, $ } = this;
        this.prompt();
        $('amount').textContent = app.catalog.length;
        $('remove').hidden = !this.selected;
        const container = $('items');
        container.replaceChildren();
        if (!app.catalog.length) container.append(el('p', '暂无素材。导入或生成图片后，点击「保存素材」加入这里。'));
        const names = new Set(app.drafts.saved.map(d => d.name));
        for (const m of app.catalog) {
            if (m.pose !== 'background') names.add(m.name);
            const button = el('button');
            button.setAttribute('aria-current', String(this.selected === m.id));
            button.title = m.name + (m.bind ? ' · ' + m.bind : '');
            button.append(el('strong', m.name), el('small', POSES[m.pose] + ' · ' + m.order.length + ' 帧' + (m.bind ? ' · ' + m.bind : '')));
            button.onclick = () => {
                if (!this.confirm()) return;
                app.run('读取素材…', async signal => {
                    const files = await app.db.files(m.id);
                    check(files, '素材已被删除，请重新打开工坊');
                    await this.load(m, files, signal, m.id, false);
                    $('brief').value = '';
                    app.tab('import');
                }, true);
            };
            container.append(button);
        }
        options($('names'), Array.from(names, name => [name, name]));
    }

    strip() {
        const { $ } = this;
        const strip = $('strip');
        strip.replaceChildren();
        $('edits').hidden = !this.clip;
        if (!this.clip) return;
        const n = this.clip.meta.order.length;
        $('seek').max = n - 1;
        for (let i = 0; i < n; i++) {
            const button = el('button');
            const canvas = el('canvas');
            canvas.width = 142;
            canvas.height = 96;
            drawFrame(canvas.getContext('2d'), this.clip, i, 0, 0, 142, 96);
            button.append(canvas, el('span', i+1));
            button.title = '第 ' + (i+1) + ' 帧';
            button.onclick = () => this.app.player.scrub(i);
            strip.append(button);
        }
        this.onFrame(0, false, true);
    }

    onFrame(index, playing, force = false) {
        const { $ } = this;
        if (this.playing !== playing || force) {
            $('play').replaceChildren(icon(playing ? 'pause' : 'play'));
            $('play').title = playing ? '暂停' : '播放';
            this.playing = playing;
        }
        if (this.app.live) return;
        const count = this.clip?.meta.order.length ?? 0;
        if (this.frame === index && !force && this.shownCount === count) return;
        const buttons = $('strip').children;
        buttons[this.frame]?.removeAttribute('aria-current');
        buttons[index]?.setAttribute('aria-current', 'true');
        this.frame = index;
        this.shownCount = count;
        $('seek').value = index;
        $('seek').disabled = count < 2;
        $('left').disabled = !index;
        $('right').disabled = index >= count - 1;
        $('cut').disabled = count < 2;
        const pad = n => String(n).padStart(2, '0');
        $('frame').textContent = pad(count ? index + 1 : 0) + ' / ' + pad(count);
    }

    edit(delta) {
        const list = this.clip.meta.order;
        const index = this.frame;
        const next = index + delta;
        if (next < 0 || next >= list.length || list.length < 2) return;
        if (delta) [list[next], list[index]] = [list[index], list[next]];
        else list.splice(index, 1);
        this.$('count').value = list.length;
        this.restrip(Math.min(next, list.length - 1));
    }

    restrip(index) {
        this.dirty = true;
        this.strip();
        this.reflect();
        this.app.player.scrub(index);
    }
}
