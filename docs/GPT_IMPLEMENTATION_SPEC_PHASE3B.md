# ST-TheCity-Combat Phase 3B 纯逻辑施工接口文档（定装加封面 + PNG 元数据编解码 + AI 生图提示与客户端，供 GPT 实现）

> **分工边界**：本文档仅包含**纯 JavaScript 逻辑模块、i18n 词典与单元测试**，**禁止修改任何 HTML/CSS 或 `ui/` 目录、`index.js` 等界面文件**（装帧卡面 Canvas 渲染、本地压缩裁切与 UI 交互后续由另一侧实现）。
> **工作目录**：`E:\VSCODE\amily\ST-TheCity-Combat`
> **运行环境**：Node.js 20+ ESM（`"type": "module"`）& SillyTavern 浏览器 ESM。
> **验证命令**：在 `ST-TheCity-Combat` 目录下运行 `npm test`（当前已有 193 个通过用例，禁止破坏任何现有测试）。

---

## 全局硬性约束（Guardrails）

1. **零外部依赖 & 纯 ESM**：不引入任何 npm 第三方包；PNG 编解码与 CRC32 必须使用标准 TypedArray（`Uint8Array` / `DataView` / `TextEncoder` / `TextDecoder`），同时兼容浏览器与 Node.js。
2. **安全边界**：严禁 `eval`、`new Function`；严格校验图片 URL 协议（仅允许 `http://` / `https://`）与内联 `data:image/...` 大小上限（≤ 80 KB）；严禁将用户的 AI API Key 写入导出的资产 JSON 或 PNG 元数据中。
3. **100% 向后兼容**：所有既有 193 项测试与既有不含 `binding` 的资产 JSON 必须零回归通过（`binding` 为可选字段，规范化后可提供安全默认值或按需保留）。
4. **双语 i18n 同步对齐**：新增装帧风格（`binding.styles.*`）与定装 UI 文案 key 必须在 `i18n/locales/zh-CN.js` 与 `i18n/locales/en-US.js` 中 100% 对称补齐。
5. **不修改 Amily2 仓 & 不碰 UI 文件**：禁止改动 `ST-Amily2-Chat-Optimisation-Dev` 及 `ST-TheCity-Combat/ui/*`、`assets/*`、`index.js`，保持 UTF-8 无 BOM。

---

## 模块 1：装帧与封面元数据（`codex/block-schema.js`）

导出常量：
```js
export const BINDING_STYLES = Object.freeze([
    { id: 'auto_tier', label: '跟随灾害评级' },
    { id: 'paperback', label: '素雅简装' },
    { id: 'hardcover', label: '厚重精装' },
    { id: 'gilded', label: '暗金烫印' },
    { id: 'ego', label: '异想体 / E.G.O' },
    { id: 'shimmering', label: '变幻莫测' },
]);

export const MAX_COVER_DATA_URL_BYTES = 81920; // 80 KB
```

在 `validateCodexAsset` 中为所有资产（`effect`、`skill_lor`、`skill_lc`、`key_page_lor`、`identity_lc`、`actor`）支持可选 `binding` 字段（未传时可省略或返回默认结构；若传入则严格校验并输出规范化对象）：
```js
binding: {
    style: 'auto_tier' | 'paperback' | 'hardcover' | 'gilded' | 'ego' | 'shimmering', // 默认 'auto_tier'
    quote: string,      // 斜体引言/角色台词，trim 后最多 160 字（超长截断或报错均可，建议超 160 字截断或抛 RangeError 并写明）
    aiPrompt: string,   // 可选生图提示词记录（最多 1000 字）
    cover: {
        mode: 'none' | 'url' | 'data_url', // 默认 'none'
        src: string,                       // mode === 'none' 时强制 ''
        focalX: number,                    // 0..100 整数，默认 50
        focalY: number,                    // 0..100 整数，默认 50
    }
}
```
安全校验规则：
- `cover.mode === 'url'`：`src` 必须经 `new URL(src)` 解析且 `protocol` 为 `'http:'` 或 `'https:'`（长度 ≤ 2048），否则抛出带 `code` 的 `TypeError`/`Error`（拦截 `javascript:`、`file:`、`data:` 等）。
- `cover.mode === 'data_url'`：`src` 必须匹配 `^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$`（拒绝 `image/svg+xml` 防止 SVG 内嵌脚本），且 Base64 解码后的原始字节数 `<= MAX_COVER_DATA_URL_BYTES`（81920 字节），超出时抛出带 `code: 'CODEX_COVER_TOO_LARGE'` 的 `RangeError`。

---

## 模块 2：零依赖 PNG 元数据编解码器（`codex/png-card-codec.js`）

仿照 SillyTavern 角色卡原理，将完整资产 JSON（UTF-8 → Base64）嵌入 PNG 图片的 `tEXt` chunk 中，支持“既是一张高清封面卡图，又可直接拖回工坊导入还原”。

### 导出常量与函数
```js
export const PNG_CODEX_KEYWORD = 'thecity_codex_v1';

/**
 * 将 validatedAsset 嵌入已有 PNG 字节流中。
 * - 默认调用 evaluateAssetPowerBudget(asset)，若 exiledToOutskirts === true 且 allowExiled !== true，
 *   抛出带 code: 'CODEX_OUTSKIRTS_EXILED' 的 Error（调律者拦截超模卡导出）。
 * - 校验输入 pngBytes 的 8 字节 PNG 文件头与各个 chunk 边界及 CRC32。
 * - 移除既有的同名 tEXt(thecity_codex_v1) chunk（幂等替换），并在 IEND 前插入新 tEXt chunk（含重算的 CRC32）。
 * - 返回新的 Uint8Array（不修改输入缓冲区）。
 */
export function embedAssetIntoPng(pngBytes, asset, { allowExiled = false } = {})

/**
 * 从 PNG 字节流中提取并校验资产。
 * - 校验 PNG 魔数及 chunk CRC32（损坏时抛 code: 'CODEX_PNG_INVALID' 或 'CODEX_PNG_CRC_MISMATCH'）。
 * - 读取关键字为 PNG_CODEX_KEYWORD 的 tEXt chunk，若缺失抛 code: 'CODEX_PNG_METADATA_MISSING'。
 * - 解码 Base64 -> UTF-8 JSON -> validateCodexAsset(parsed)，返回标准化资产对象。
 */
export function extractAssetFromPng(pngBytes)
```

实现细节要求：
- Base64 ↔ UTF-8 编解码使用纯 `TextEncoder` / `TextDecoder` + 手写/标准字节转换（兼容浏览器与 Node 20，**不要假设有 `Buffer` 全局对象**）。
- 标准 IEEE 802.3 CRC32（多项式 `0xedb88320`），校验读取 chunk 的 CRC 并为新写入的 `tEXt` chunk 生成正确 CRC。
- 可选导出辅助函数 `hasEmbeddedCodexAsset(pngBytes)`（返回 `boolean`，永不因非本插件 PNG 抛未捕获异常）。

---

## 模块 3：AI 封面提示词构建器 & 生图客户端

### 3.1 `codex/cover-prompt-builder.js`
```js
export const COVER_STYLE_PRESETS = Object.freeze([
    { id: 'city_noir', label: '都市暗黑手绘' },
    { id: 'library_tarot', label: '图书馆塔罗金箔' },
    { id: 'limbus_poster', label: '边狱罪孽海报' },
    { id: 'watercolor_ink', label: '浓墨水彩' },
]);

/**
 * 根据资产的 name / kind / system / rpDescription / binding.quote / 灾害分级 / 骰子或罪孽属性，
 * 纯确定性地生成一段结构化的英文+关键意象生图 Prompt（不含任何危险注入或密钥）。
 */
export function buildCoverArtPrompt(asset, {
    stylePreset = 'city_noir',
    extraPrompt = '',
    aspectHint = 'vertical trading card illustration, centered focal composition, no text, no watermark',
} = {})
// 返回: { prompt: string, negativePrompt: string, tierLabel: string }
```

### 3.2 `codex/ai-cover-client.js`
兼容主流 OpenAI-compatible 图像生成接口（`/v1/images/generations`）：
```js
/**
 * 调用生图 API 获取封面图，返回规范化结果（不保存/不返回 apiKey）。
 */
export async function requestAiCoverImage({
    endpoint,               // 必须为 http:// 或 https://，自动兼容传根域名或完整 /v1/images/generations
    apiKey = '',
    model = 'dall-e-3',
    prompt,
    negativePrompt = '',    // 若传入则安全附加到请求或提示说明中（保持与常见兼容接口兼容）
    size = '1024x1024',
    fetchImpl = globalThis.fetch,
    timeoutMs = 60000,
} = {})
// 返回:
// {
//   mode: 'data_url' | 'url',
//   src: string,              // 若接口返回 b64_json，规范化为 data:image/png;base64,...；若返回 url，校验 http/https
//   revisedPrompt: string,
// }
```
边界要求：
- 缺少 `endpoint` 或协议非 `http:` / `https:` 时抛出 `CODEX_AI_ENDPOINT_INVALID`。
- `prompt` 为空时抛出 `CODEX_AI_PROMPT_EMPTY`。
- HTTP 非 2xx 或响应 JSON 缺失 `data[0].b64_json` 与 `data[0].url` 时，抛出带清晰错误码（`CODEX_AI_REQUEST_FAILED` / `CODEX_AI_RESPONSE_INVALID`）且**绝对不在错误信息中回显 `apiKey`**。
- 支持 `AbortController` 超时中止。

---

## 验收测试清单（新增 `tests/phase3b-binding-png-ai.test.mjs`）

运行 `npm test` 必须满足：
1. 原有 **193 项测试全部保持通过（0 失败）**（含 `squad-and-i18n.test.mjs` 对新增装帧风格与 i18n key 的双语全量对账）。
2. **`binding` 校验测试**：
   - `url` 拒绝 `javascript:alert(1)`、`file:///...`、`data:image/svg+xml...`；
   - `data_url` 允许合法 `webp`/`jpeg`/`png`，拒绝 `svg+xml` 以及解码后超过 `81920` 字节的数据；
   - `focalX` / `focalY` 校验边界，旧资产不传 `binding` 仍正常通过。
3. **PNG 编解码测试（构造真实最小有效 1×1 PNG）**：
   - 嵌入含中文名称、`rpDescription`、`quote`、`binding` 的 LoR/LC/装备书页资产 → 提取后与原资产完全一致；
   - 重复调用 `embedAssetIntoPng` 幂等替换旧 `thecity_codex_v1` chunk（不会写两份）；
   - 修改任意字节破坏 CRC 后 `extractAssetFromPng` 明确报错；普通无元数据 PNG 返回 `hasEmbeddedCodexAsset === false` 并抛 `CODEX_PNG_METADATA_MISSING`；
   - 触发 `exiledToOutskirts` 的超模卡默认被 `embedAssetIntoPng` 拦截（调律者驱逐郊区）。
4. **Prompt 构建 & AI 生图客户端测试**：
   - `buildCoverArtPrompt` 正确结合灾害分级、RP 描写、引言与风格预设产出非空 `prompt` 和 `negativePrompt`；
   - 注入 mock `fetchImpl` 分别验证 `b64_json` 与 `url` 两种返回格式、非 `https` endpoint 拒绝，以及失败时错误信息绝不泄露 `apiKey`。
