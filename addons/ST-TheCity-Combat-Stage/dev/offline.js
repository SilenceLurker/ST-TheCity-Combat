import { example } from './example.js';
import { createStudio } from '../ui/studio.js';
import { mergeProject, openLibrary, readProject } from '../lib/library.js';
import { projectBattle } from '../lib/battle.js';
import markup from '../ui/workshop.html';
import style from '../ui/workshop.css';

async function init() {
    const db = await openLibrary('offline-demo-1');
    const first = !(await db.option('initialized'));
    async function sample() {
        const file = new Blob([JSON.stringify(await example())]);
        const pkg = mergeProject(await readProject(file), await db.catalog(), await db.drafts());
        await db.importPackage(pkg);
        await db.setOption('initialized', true);
    }
    if (first) await sample();
    const battle = projectBattle({
        encounterId: 'local-preview', revision: 1, round: 1,
        units: [
            { id: 'lamp', name: '雾港提灯人', hp: 75, maxHp: 80, faction: '我方' },
            { id: 'guest', name: '夜航客', hp: 56, maxHp: 70, faction: '敌方' },
        ],
        reportText: '已结算行动：\n1. 雾港提灯人 使用 潮汐将至 对 夜航客：单方面攻击；伤害 14；状态 -；资源 -\n' +
            '2. 夜航客 使用 回击 对 雾港提灯人：拼点胜；伤害 5；状态 -；资源 -\n当前可观察状态：',
    });
    const studio = await createStudio(db, { preview: true, battle, auto: false,
        host: () => { throw new Error('酒馆接口请在 SillyTavern 扩展版中使用'); } }, [markup, style]);
    const { $ } = studio;
    $('auto').closest('label').hidden = true;
    $('sync').hidden = true;
    $('live').textContent = '示例战局';
    $('makeRole').disabled = true;
    $('makeRole').title = '需要酒馆扩展版';
    async function open() {
        await studio.open();
        const m = studio.catalog.find(m => m.pose === 'attack' && m.name === '雾港提灯人');
        if (m) {
            await studio.art.load(m, await db.files(m.id), new AbortController().signal, m.id, false);
            studio.player.scrub(Math.min(4, m.order.length-1));
        }
        studio.status('离线演练 · 可点播放或「示例战局」。工程可导入酒馆扩展版。');
    }
    document.getElementById('open').onclick = open;
    document.getElementById('restore').onclick = async () => { await sample(); await open(); };
    await open();
    document.getElementById('loading').hidden = true;
}
init().catch(error => { document.getElementById('loading').textContent = '启动失败，请使用支持 IndexedDB 的浏览器打开。' + error.message; });
