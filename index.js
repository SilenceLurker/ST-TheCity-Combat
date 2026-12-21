/**
 * ST-TheCity-Combat — Standalone SillyTavern Extension Entry Point
 *
 * Supports Library of Ruina (LoR) and Limbus Company (LC) deterministic combat.
 * Runs standalone using SillyTavern chat_metadata/settings, and automatically
 * bridges to Amily2's TableSystem via window.Amily2Bus when installed.
 */

import {
    extension_settings,
    getContext,
    saveMetadataDebounced,
} from '/scripts/extensions.js';
import {
    eventSource,
    event_types,
    saveSettingsDebounced, isGenerating,
    setExtensionPrompt,
} from '/script.js';
import { configureCombatRuntimeService, getCombatRuntimeService } from './runtime/instance.js';
import { createRuleProfileStore } from './runtime/rule-profile-store.js';
import { initStLorebookHost } from './runtime/st-lorebook-host.js';
import { handoffToChat } from './runtime/narrative-handoff.js';
import { hasPendingFileAttachment } from '/scripts/chats.js';
import { t } from './i18n/index.js';
import { COMBAT_REPORT_PROMPT_ID, injectLatestCombatReport } from './runtime/prompt-injector.js';
import { createExternalCombatBridge } from './runtime/external-bridge.js';
import { STORAGE_MODES } from './storage/storage-adapter.js';
import { bindCombatPanel, refreshCombatPanel } from './ui/combat-bindings.js';

export const EXTENSION_NAME = 'ST-TheCity-Combat';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    storageMode: STORAGE_MODES.AUTO,
    injectReportToPrompt: true,
    autoAdvanceCombat: false,
    promptDepth: 1,
    activeRuleProfile: null,
});

function ensureExtensionSettings() {
    if (!extension_settings[EXTENSION_NAME] || typeof extension_settings[EXTENSION_NAME] !== 'object') {
        extension_settings[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
    } else {
        const settings = extension_settings[EXTENSION_NAME];
        for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
            if (settings[key] === undefined) settings[key] = value;
        }
    }
    return extension_settings[EXTENSION_NAME];
}

function getExtensionBaseUrl() {
    return new URL('.', import.meta.url).href;
}

async function mountCombatDrawerAndPanel(service) {
    const settings = ensureExtensionSettings();
    const settingsContainer = document.getElementById('extensions_settings2')
        || document.getElementById('extensions_settings');
    if (!settingsContainer || document.getElementById('st_thecity_combat_drawer')) {
        return;
    }

    const caps = service.getStorageCapabilities();
    const drawerHtml = `
        <div id="st_thecity_combat_drawer" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>都市战斗引擎 (LoR / LC)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="flex-container flexFlowColumn" style="gap: 8px; padding: 6px 0;">
                    <div id="st_thecity_combat_mode_badge" style="font-size: 0.85em; opacity: 0.9;">
                        当前存储模式：${caps.mode === 'amily2-bus' ? 'Amily2 表格联动' : '独立运行 (chat_metadata)'}
                    </div>
                    <label class="flex-container alignItemsCenter" style="gap: 6px;">
                        <span>存储模式：</span>
                        <select id="st_thecity_combat_storage_mode" class="text_pole" style="width: auto;">
                            <option value="auto">自动探测（优先 Amily2 表格）</option>
                            <option value="standalone">独立模式（chat_metadata）</option>
                            <option value="amily2">强制 Amily2 表格联动</option>
                        </select>
                    </label>
                    <label class="checkbox_label">
                        <input id="st_thecity_combat_inject_report" type="checkbox" ${settings.injectReportToPrompt ? 'checked' : ''} />
                        <span>自动注入最新战报到主模型上下文</span>
                    </label>
                    <button id="st_thecity_combat_toggle_panel" type="button" class="menu_button" style="width: 100%; justify-content: center;">
                        <i class="fa-solid fa-swords"></i> 打开 / 收起战斗演算面板
                    </button>
                    <button id="st_thecity_combat_open_designer" type="button" class="menu_button" style="width: 100%; justify-content: center;">
                        <i class="fa-solid fa-cubes"></i> 打开全页面积木技能/效果设计器
                    </button>
                    <div id="st_thecity_combat_panel_host" style="display: none; margin-top: 8px;"></div>
                </div>
            </div>
        </div>
    `;

    settingsContainer.insertAdjacentHTML('beforeend', drawerHtml);

    const modeSelect = document.getElementById('st_thecity_combat_storage_mode');
    const injectCheckbox = document.getElementById('st_thecity_combat_inject_report');
    const toggleBtn = document.getElementById('st_thecity_combat_toggle_panel');
    const designerBtn = document.getElementById('st_thecity_combat_open_designer');
    const panelHost = document.getElementById('st_thecity_combat_panel_host');
    const modeBadge = document.getElementById('st_thecity_combat_mode_badge');

    if (designerBtn) {
        designerBtn.addEventListener('click', () => {
            window.open(`${getExtensionBaseUrl()}ui/designer.html`, '_blank');
        });
    }

    if (modeSelect) {
        modeSelect.value = settings.storageMode || STORAGE_MODES.AUTO;
        modeSelect.addEventListener('change', () => {
            settings.storageMode = modeSelect.value;
            try {
                service.setStorageMode(modeSelect.value);
                const nextCaps = service.getStorageCapabilities();
                if (modeBadge) {
                    modeBadge.textContent = `当前存储模式：${nextCaps.mode === 'amily2-bus' ? 'Amily2 表格联动' : '独立运行 (chat_metadata)'}`;
                }
            } catch (error) {
                if (modeBadge) {
                    modeBadge.textContent = `存储模式切换失败：${error?.message || error}`;
                }
            }
            saveSettingsDebounced?.();
            refreshCombatPanel();
        });
    }

    if (injectCheckbox) {
        injectCheckbox.addEventListener('change', () => {
            settings.injectReportToPrompt = Boolean(injectCheckbox.checked);
            saveSettingsDebounced?.();
        });
    }

    let panelLoaded = false;
    async function ensurePanelOpen({ mode } = {}) {
        const drawer = document.getElementById('st_thecity_combat_drawer');
        if (drawer) {
            drawer.classList.add('openDrawer');
            const content = drawer.querySelector('.inline-drawer-content');
            if (content) content.style.display = 'block';
        }
        if (!panelLoaded) {
            const response = await fetch(`${getExtensionBaseUrl()}ui/combat-panel.html`);
            if (response.ok) {
                panelHost.innerHTML = await response.text();
                const panel = panelHost.querySelector('#amily2_combat_panel')
                    || panelHost.querySelector('.am2-combat-shell');
                if (panel) {
                    panel.style.display = '';
                    bindCombatPanel(panel, {
                        auto: ensureExtensionSettings().autoAdvanceCombat,
                        setAuto(value) { ensureExtensionSettings().autoAdvanceCombat = value; saveSettingsDebounced(); },
                        advance: () => advanceNarrative(service, panelHost),
                    });
                    panel.querySelector('#amily2_back_to_main_from_combat')?.addEventListener('click', () => {
                        panelHost.style.display = 'none';
                    });
                }
                panelLoaded = true;
            }
        }
        panelHost.style.display = '';
        if (mode === 'lor' || mode === 'lc') {
            const sysSelect = document.getElementById('amily2_combat_lb_system');
            if (sysSelect) sysSelect.value = mode;
        }
        refreshCombatPanel();
        return true;
    }

    if (toggleBtn && panelHost) {
        toggleBtn.addEventListener('click', async () => {
            const isHidden = panelHost.style.display === 'none';
            if (isHidden) {
                await ensurePanelOpen();
                return;
            }
            panelHost.style.display = 'none';
        });
    }
    return ensurePanelOpen;
}

function ensureCombatStylesheet() {
    if (typeof document === 'undefined' || !document.head) return;
    const styleId = 'st_thecity_combat_css';
    if (document.getElementById(styleId)) return;
    const link = document.createElement('link');
    link.id = styleId;
    link.rel = 'stylesheet';
    link.href = `${getExtensionBaseUrl()}assets/combat.css`;
    document.head.appendChild(link);
}

let explicitNarration;
let injectedReceipt;
let handingOff = false;
async function advanceNarrative(service, panelHost) {
    const ctx = getContext();
    const receipt = {};
    const text = await service.getCombatReportForPrompt({ receipt });
    if (!text) throw new Error(t('lor.empty'));
    const check = () => {
        if (isGenerating() || hasPendingFileAttachment() || document.querySelector('#send_textarea')?.value
            || getContext().chatId !== ctx.chatId || getContext().chat !== ctx.chat) throw new Error(t('lor.busy'));
    };
    if (handingOff) throw new Error(t('lor.busy'));
    check();
    handingOff = true;
    explicitNarration = receipt;
    try {
        const last = ctx.chat.at(-1);
        await handoffToChat({ message: receipt.message, receipt, check, retry: last?.is_user && last.mes === receipt.message });
        panelHost.style.display = 'none';
    } catch (error) {
        explicitNarration = undefined;
        throw error;
    } finally {
        handingOff = false;
    }
}

async function initExtension() {
    ensureCombatStylesheet();
    const settings = ensureExtensionSettings();
    const ruleProfileStore = createRuleProfileStore({
        getSettings: () => ensureExtensionSettings(),
        saveSettings: () => saveSettingsDebounced?.(),
    });

    const service = configureCombatRuntimeService({
        getContext,
        saveMetadata: () => saveMetadataDebounced?.(),
        ruleProfileStore,
        storageMode: settings.storageMode || STORAGE_MODES.AUTO,
    });

    // Expose on Amily2Bus if Amily2 is loaded now or finishes loading shortly after.
    service.registerOnAmily2Bus();
    setTimeout(() => service.registerOnAmily2Bus(), 1500);

    // Register SillyTavern generate_interceptor hook.
    const clearInjection = () => {
        explicitNarration = undefined;
        injectedReceipt = undefined;
        setExtensionPrompt(COMBAT_REPORT_PROMPT_ID, '', 1, 1, false, 0);
    };
    eventSource.on(event_types.GENERATION_STOPPED, clearInjection);
    eventSource.on(event_types.GENERATION_ENDED, clearInjection);
    eventSource.on(event_types.CHAT_CHANGED, clearInjection);
    eventSource.on(event_types.MESSAGE_RECEIVED, async (id, type) => {
        const message = getContext().chat[id];
        if (!injectedReceipt || message?.is_user || message?.is_system || !message?.mes?.trim()
            || type === 'first_message' || type === 'quiet') return;
        const receipt = injectedReceipt;
        clearInjection();
        await service.markReportsNarrated(receipt);
    });
    globalThis.theCityCombat_generateInterceptor = async (_chat, _size, _abort, type) => {
        if (type === 'quiet' || type === 'impersonate') { clearInjection(); return; }
        const currentSettings = ensureExtensionSettings();
        const result = await injectLatestCombatReport({
            runtimeService: getCombatRuntimeService(),
            setExtensionPrompt,
            enabled: currentSettings.enabled !== false && (explicitNarration || currentSettings.injectReportToPrompt !== false),
            depth: Number(currentSettings.promptDepth) || 1,
        });
        injectedReceipt = result.receipt;
        explicitNarration = undefined;
    };

    initStLorebookHost();
    const ensurePanelOpen = await mountCombatDrawerAndPanel(service);

    // Expose unified external combat bridge for decoupled character cards.
    const externalBridge = createExternalCombatBridge({
        service,
        getLorebookHost: () => globalThis.__THECITY_COMBAT_HOST__ || null,
        openPanel: typeof ensurePanelOpen === 'function' ? ensurePanelOpen : async () => false,
        refreshPanel: () => refreshCombatPanel(),
        dispatchEvent: (eventName, detail) => {
            if (typeof globalThis.dispatchEvent === 'function' && typeof globalThis.CustomEvent === 'function') {
                globalThis.dispatchEvent(new globalThis.CustomEvent(eventName, { detail }));
            }
        },
    });
    globalThis.TheCityCombat = externalBridge;

    if (eventSource?.on && event_types?.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            refreshCombatPanel();
        });
    }
}

if (typeof globalThis.jQuery === 'function') {
    globalThis.jQuery(() => {
        void initExtension();
    });
} else if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => void initExtension(), { once: true });
    } else {
        void initExtension();
    }
}
