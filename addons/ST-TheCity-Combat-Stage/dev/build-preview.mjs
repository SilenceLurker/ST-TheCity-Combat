import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const { build } = createRequire(import.meta.url)(process.env.ESBUILD_PATH || 'esbuild');
const output = resolve(process.env.STAGE_OUT || 'dist');
await mkdir(output, { recursive: true });
const result = await build({
    entryPoints: ['dev/offline.js'], bundle: true, minify: true, write: false, format: 'esm',
    target: 'es2022', loader: { '.html': 'text', '.css': 'text' }, charset: 'utf8',
});
const document = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>都市战斗 · 演出工坊</title>' +
    '<style>body{font:16px/1.8 system-ui;color:#f1e7d9;background:#10131b;margin:12vh auto;width:min(90vw,650px)}' +
    'p{color:#adb2c1}button{border:0;border-radius:7px;padding:12px 17px;margin:4px;background:#efbc83;color:#211821;cursor:pointer}</style>' +
    '<body><h1>演出工坊 · 离线试用</h1><p>可编辑 PNG 动作、场景和双规则角色草稿。示例战局只用于演示。' +
    '在酒馆中安装扩展即可接入模型和实际战局。离线页与酒馆分开存储，使用「导出工程」和「导入工程」迁移。</p>' +
    '<button id="open">打开工坊</button><button id="restore">补回缺少的示例素材</button><p id="loading">正在准备本地示例…</p>' +
    '<script type="module">' + result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script') + '</script></body></html>';
await writeFile(join(output, '演出工坊_离线试用.html'), document);
