import { options } from './dom.js';
import { aborted, check } from '../lib/common.js';
import { closeSources } from '../lib/media.js';
import { isAction, matchPortrait, portraitFrame } from '../lib/reference.js';

const title = meta => meta.name + (meta.bind ? ' · ' + meta.bind : '');

export class PortraitPicker {
    constructor(editor) {
        this.editor = editor;
        const { $ } = editor;
        this.$ = $;
        this.reset();
        $('pickPortrait').onclick = () => $('portraitFile').click();
        $('portraitFile').onchange = () => {
            const file = $('portraitFile').files[0];
            $('portraitFile').value = '';
            if (!file) return;
            this.temp = file;
            this.naming = !$('name').value.trim() && !$('bind').value.trim();
            this.choice = 'temp';
            editor.prompt();
        };
        for (const field of ['name', 'bind', 'unit']) {
            $(field).addEventListener('change', () => { this.naming = false; });
        }
        $('portraitChoice').onchange = () => {
            this.choice = $('portraitChoice').value;
            if (this.choice !== 'temp') this.temp = null;
            if (!$('name').value.trim() && !$('bind').value.trim() && !editor.clip) {
                const chosen = editor.app.catalog.find(m => m.pose === 'portrait' && m.id === this.choice);
                if (chosen) {
                    $('name').value = chosen.name;
                    $('bind').value = chosen.bind;
                    this.target = null;
                }
            }
            editor.prompt();
        };
    }

    reset(choice = 'auto') {
        this.choice = choice;
        this.naming = false;
        this.temp = this.lastTemp = this.catalog = this.target = null;
        this.stop();
    }

    stop() {
        this.pending?.controller.abort();
        const preview = this.pending?.preview;
        this.pending = null;
        if (preview) {
            closeSources(preview.sources);
            this.refreshPreview();
        }
        const canvas = this.$('portraitPreview');
        canvas.hidden = true;
        canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    }

    refreshPreview() {
        const { app, clip } = this.editor;
        if (app.opened && !app.live && !clip) app.view(false);
    }

    sync() {
        const { $, editor: { app } } = this;
        const active = isAction($('pose').value);
        const name = $('name').value.trim(), bind = $('bind').value.trim();
        const target = JSON.stringify([name.toLowerCase(), bind]);
        const naming = this.choice === 'temp' && this.naming;
        if (this.target && ((!naming && target !== this.target) || !active)) {
            this.reset(active && this.choice === 'none' ? 'none' : 'auto');
        }
        if (active) this.target = target;
        const visible = active && app.tabName === 'generate';
        $('reference').hidden = !visible;
        if (!visible) {
            if (this.pending) this.stop();
            this.describe('');
            return;
        }
        const portraits = app.catalog.filter(m => m.pose === 'portrait');
        if (this.catalog !== app.catalog || this.lastTemp !== this.temp) {
            const pairs = [['auto', '自动匹配同名立绘'], ['none', '不用参考图（纯文字）']];
            if (this.temp) pairs.push(['temp', '临时 PNG']);
            pairs.push(...portraits.map(m => [m.id, title(m)]));
            if (!pairs.some(([key]) => key === this.choice)) pairs.push([this.choice, '原立绘已失效，请重新选择']);
            options($('portraitChoice'), pairs, this.choice);
            this.catalog = app.catalog;
            this.lastTemp = this.temp;
        }
        let source;
        try {
            if (this.choice === 'auto') source = matchPortrait(portraits, name, bind);
            else if (this.choice === 'temp') source = this.temp;
            else if (this.choice !== 'none') {
                source = portraits.find(m => m.id === this.choice);
                check(source, '所选立绘已失效，请重新选择');
            }
        } catch (error) {
            this.stop();
            this.describe(error.message, true);
            return;
        }
        if (!source) {
            this.stop();
            this.describe(this.choice === 'none' ? '只发送文字提示词。' : '未匹配立绘，将只发送文字。可从素材库选择或临时上传。');
            return;
        }
        if (this.pending?.source !== source) {
            this.stop();
            const state = this.pending = { source, controller: new AbortController() };
            state.ready = this.load(state).catch(error => {
                if (state !== this.pending) return;
                state.error = error.message || '无法读取立绘';
                this.describe(state.error, true);
            });
        }
        this.describe(this.pending.error || this.pending.label || '正在读取立绘…', Boolean(this.pending.error));
    }

    async load(state) {
        const { source, controller: { signal } } = state;
        const temporary = source === this.temp;
        const meta = temporary ? { pose: 'portrait', name: '', order: [0], fps: 1 } : source;
        const files = temporary ? [source] : await this.editor.app.db.files(meta.id);
        aborted(signal);
        const png = await portraitFrame(meta, files, signal);
        const bitmap = await createImageBitmap(png);
        try {
            aborted(signal);
            const canvas = this.$('portraitPreview');
            const ratio = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
            const w = bitmap.width * ratio, h = bitmap.height * ratio;
            canvas.getContext('2d').drawImage(bitmap, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
            canvas.hidden = false;
            const name = temporary ? '临时立绘' : title(meta) + (meta.order.length > 1 ? ' · 首帧' : '');
            state.label = name + ' · ' + bitmap.width + ' × ' + bitmap.height + ' px';
            state.png = png;
            // Borrowed by the player until stop(). Never make this an editable
            // output clip or allow it to be saved over an existing action.
            state.preview = {
                meta: { name, pose: 'portrait', sheet: false, order: [0], fps: 1, loop: false, scale: 100 },
                sources: [bitmap],
            };
            this.describe(state.label);
            this.refreshPreview();
        } finally { if (!state.preview) bitmap.close(); }
    }

    describe(hint, failed = false) {
        const { $ } = this;
        this.error = failed ? hint : '';
        const attached = Boolean(this.pending);
        const independent = $('provider').value === 'independent';
        $('referenceHint').textContent = hint;
        $('reference').classList.toggle('failed', failed);
        $('reference').classList.toggle('ready', Boolean(this.pending?.png));
        $('makeImage').disabled = failed || (attached && !this.pending.png);
        $('briefLabel').textContent = attached ? '补充动作描述（可选）' : '画面描述';
        $('generateLabel').textContent = failed ? '请先检查参考图' : attached ? '发送立绘并生成动作' : '生成一张并预览';
        const host = this.editor.app.connection;
        if (!attached) {
            $('costHint').textContent = independent ? '点击一次请求一张图。按你配置的独立服务计费，不自动重试。'
                : '使用酒馆当前生图配置，结果会存入酒馆图库，聊天中不发图。';
        } else if (independent) {
            $('costHint').textContent = '将向独立服务的 /images/edits 发送上图和提示词。单次请求，失败不重试。';
        } else if (host.preview) {
            $('costHint').textContent = '离线页可切换到独立 API。使用酒馆生图请打开扩展版。';
        } else {
            const source = host.imageSource;
            const label = source === 'openrouter' ? 'OpenRouter 模型' : source === 'comfy' ? 'ComfyUI 工作流' : '';
            $('costHint').textContent = label ? '将把上图交给酒馆当前的 ' + label + '。结果仅在工坊预览。'
                : '当前酒馆生图源无法传入立绘。请使用 OpenRouter、ComfyUI 或独立编辑接口。';
        }
    }

    async value(signal) {
        check(!this.error, this.error);
        const state = this.pending;
        if (!state) return null;
        await state.ready;
        aborted(signal);
        check(state === this.pending && state.png, state.error || '立绘选择已变化，请核对后再生成');
        return state.png;
    }
}
