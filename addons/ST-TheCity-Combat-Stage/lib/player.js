import { atTime, planScene } from './battle.js';
import { drawFrame, decodeClip, frameAt } from './media.js';
import { H, W, backdrop, platform, standIn } from './scenery.js';

function sceneAssets(plan, background) {
    const wanted = new Map();
    if (background) wanted.set(background.id, background);
    if (plan) {
        const ticks = [0, plan.settle, plan.duration];
        for (const s of plan.steps) ticks.push(s.start, s.start + s.impact);
        for (const t of ticks) {
            for (const { asset } of atTime(plan, t).actors) if (asset) wanted.set(asset.id, asset);
        }
    }
    return wanted;
}

function drawActor(c, entry, x, y, width, height, loaded) {
    const { unit: u, asset, pose, time, active } = entry;
    const clip = loaded.get(asset?.id);
    const tint = u.enemy ? '#fc997b' : '#87d9c8';
    const scale = (asset?.scale ?? 100) / 100;
    c.save();
    c.beginPath();
    c.ellipse(x, y, width*.36, 10, 0, 0, Math.PI * 2);
    c.fillStyle = active ? '#fbd28677' : '#0809148c';
    c.fill();
    if (pose === 'defeat' && asset?.pose !== 'defeat') c.globalAlpha = .35;
    if (clip) drawFrame(c, clip, frameAt(clip.meta, time), x-width*scale/2, y-height*scale, width*scale, height*scale, false, u.enemy);
    else standIn(c, x, y, Math.min(height*.78, width*1.06), u.enemy, pose);
    c.restore();
    if (entry.impact) {
        const { damage, fraction } = entry.impact;
        const top = y - Math.min(height*.86, width*1.11) - fraction*36;
        c.save();
        c.globalAlpha = Math.min(1, (1-fraction)*3);
        c.textAlign = 'center';
        c.font = 'bold 32px monospace';
        c.lineWidth = 6;
        c.strokeStyle = '#24121a';
        c.strokeText('−' + damage, x, top);
        c.fillStyle = '#ffbc85';
        c.fillText('−' + damage, x, top);
        c.restore();
    }
    const label = Math.min(195, width*.92);
    c.fillStyle = '#0c111ced';
    c.fillRect(x-label/2, y+9, label, 52);
    c.fillStyle = '#463d48';
    c.fillRect(x-label/2, y+8, label, 5);
    c.fillStyle = tint;
    c.fillRect(x-label/2, y+8, label*u.hp/u.maxHp, 5);
    c.font = '600 19px "Microsoft Yahei", sans-serif';
    c.textAlign = 'center';
    c.fillStyle = active ? '#ffda8a' : '#fff1dc';
    c.fillText(u.name, x, y+35, label-9);
    c.font = 'bold 15px monospace';
    c.fillStyle = pose === 'hurt' ? '#ffa28e' : tint;
    c.fillText(u.hp + ' / ' + u.maxHp, x, y+54, label-5);
}

function drawBattle(c, scene, loaded) {
    for (const enemy of [false, true]) {
        const group = scene.actors.filter(a => a.unit.enemy === enemy);
        const rows = Math.ceil(group.length / 5);
        const perRow = Math.ceil(group.length / rows);
        for (const [i, actor] of group.entries()) {
            const row = Math.floor(i / perRow), col = i % perRow;
            const num = Math.min(perRow, group.length - row * perRow);
            const cell = Math.min(570 / num, 330);
            const offset = 335 + cell * (col - (num-1)/2);
            const x = enemy ? W - offset : offset;
            const y = rows === 1 ? 570 + (col % 2) * 38 : 615 - (rows-1-row) * (495 / rows);
            if (!col && row < rows - 1) platform(c, enemy ? W-319 : 319, y, 638, enemy);
            drawActor(c, actor, x, y, cell, rows === 1 ? 410 : 445/rows-27, loaded);
        }
    }
    if (scene.label) {
        c.fillStyle = '#141520de';
        c.fillRect(295, 44, 690, 54);
        c.fillStyle = '#ffdf9b';
        c.textAlign = 'center';
        c.font = 'bold 24px "Microsoft Yahei", sans-serif';
        c.fillText(scene.label, 640, 80, 660);
    }
}

// One clock for the whole stage. Static images require no recurring timer.
export class Player {
    constructor(canvas, db, onFrame, onError) {
        this.c = canvas.getContext('2d', { alpha: false });
        this.db = db;
        this.onFrame = onFrame;
        this.onError = onError;
        this.loaded = new Map();
        this.raf = this.last = this.time = 0;
        this.visible = this.playing = false;
        this.tick = now => {
            this.raf = 0;
            if (!this.visible || !this.playing || document.hidden) return;
            if (now - this.last >= 32) {
                this.time += Math.max(0, now - this.last);
                this.last = now;
                this.paint();
            }
            this.schedule();
        };
    }

    schedule() {
        if (!this.raf && this.visible && this.playing && !document.hidden && !this.loading) {
            this.raf = requestAnimationFrame(this.tick);
        }
    }

    play(on) {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        this.playing = on;
        this.last = performance.now();
        this.schedule();
    }

    scrub(frame) {
        if (!this.clip) return;
        this.play(false);
        this.time = (frame + .001) * 1000 / this.clip.meta.fps;
        this.paint();
    }

    replay() {
        this.time = 0;
        this.play(true);
        this.paint();
    }

    async show({ live, battle, catalog, background, clip, autoplay = true }) {
        this.stopLoad?.abort();
        const controller = this.stopLoad = new AbortController();
        const { signal } = controller;
        this.play(false);
        this.visible = true;
        this.live = live;
        this.clip = live ? null : clip;
        this.plan = live && battle ? planScene(battle, catalog) : null;
        this.background = this.clip?.meta.pose === 'background' ? null : background;
        this.time = !autoplay && this.plan ? this.plan.duration : 0;
        this.loading = true;
        this.play(autoplay);
        const wanted = sceneAssets(this.plan, this.background);
        // Share a fixed texture budget across all active sprites and sheets.
        const actors = Math.max(1, wanted.size - (this.background ? 1 : 0));
        const budget = Math.floor(22 * 1024 * 1024 / actors);
        const edge = m => {
            const max = m.pose === 'background' ? 1280 : 640;
            const pixels = m.pose === 'background' ? 6 * 1024 * 1024 : budget;
            const largest = Math.max(...m.dimensions.map(d => Math.max(d.width/m.cols, d.height/m.rows)));
            return Math.min(max, Math.max(1, Math.floor(largest * Math.sqrt(pixels / m.pixels))));
        };
        for (const [id, item] of this.loaded) {
            if (item.meta !== wanted.get(id) || item.edge !== edge(item.meta)) {
                item.close();
                this.loaded.delete(id);
            }
        }
        this.paint();
        try {
            for (const [id, meta] of wanted) {
                if (this.loaded.has(id)) continue;
                try {
                    const files = await this.db.files(id);
                    if (signal.aborted) return;
                    if (!files) continue;
                    const size = edge(meta);
                    const decoded = await decodeClip({ meta, files }, signal, size);
                    if (signal.aborted) { decoded.close(); return; }
                    decoded.edge = size;
                    this.loaded.set(id, decoded);
                } catch (error) {
                    if (!signal.aborted) this.onError(error);
                }
            }
        } finally {
            if (!signal.aborted) {
                this.loading = false;
                this.play(this.playing);
                this.paint();
            }
        }
    }

    paint() {
        if (!this.visible) return;
        const c = this.c, clip = this.clip;
        const bg = clip?.meta.pose === 'background' ? clip : this.loaded.get(this.background?.id);
        this.sky ??= backdrop();
        c.drawImage(this.sky, 0, 0);
        if (bg) drawFrame(c, bg, frameAt(bg.meta, this.time), 0, 0, W, H, true);
        let frame = 0;
        let moving = bg && bg.meta.order.length > 1 && (bg.meta.loop || this.time < bg.meta.order.length*1000/bg.meta.fps);
        if (this.plan) {
            const scene = atTime(this.plan, this.time);
            drawBattle(c, scene, this.loaded);
            moving ||= this.time < this.plan.duration || scene.actors.some(({ asset, time }) =>
                asset && asset.order.length > 1 && (asset.loop || time < asset.order.length * 1000 / asset.fps));
        } else if (clip) {
            frame = frameAt(clip.meta, this.time);
            if (clip !== bg) {
                const scale = clip.meta.scale / 100;
                drawFrame(c, clip, frame, 640-355*scale, 618-510*scale, 710*scale, 510*scale);
            }
            moving ||= clip.meta.order.length > 1 && (clip.meta.loop || this.time < clip.meta.order.length * 1000 / clip.meta.fps);
        } else if (!this.live) {
            standIn(c, 617, 586, 374, false, 'idle');
        }
        if (!moving && !this.loading) this.play(false);
        this.onFrame(frame, this.playing);
    }

    hide() {
        this.stopLoad?.abort();
        this.visible = false;
        this.play(false);
        for (const c of this.loaded.values()) c.close();
        this.loaded.clear();
        this.clip = this.plan = this.sky = this.background = null;
        this.c.clearRect(0, 0, W, H);
    }
}
