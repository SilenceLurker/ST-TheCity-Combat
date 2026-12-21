/**
 * Standalone prompt injector for SillyTavern's generate_interceptor.
 *
 * Injects the bounded, settled combat narration report into the chat prompt
 * when an encounter has a latest report and prompt injection is enabled.
 */

export const COMBAT_REPORT_PROMPT_ID = 'st_thecity_combat_latest_report';

export async function injectLatestCombatReport({
    runtimeService,
    setExtensionPrompt = null,
    enabled = true,
    depth = 1,
    position = 1,
    role = 0,
} = {}) {
    if (typeof setExtensionPrompt !== 'function') {
        return { injected: false, text: '' };
    }
    if (!enabled || !runtimeService) {
        setExtensionPrompt(COMBAT_REPORT_PROMPT_ID, '', position, depth, false, role);
        return { injected: false, text: '' };
    }

    let reportText = '';
    const receipt = {};
    try {
        reportText = runtimeService.getCombatReportForPrompt
            ? await runtimeService.getCombatReportForPrompt({ scope: 'unseen', receipt })
            : await runtimeService.getLatestCombatReportMemoryBlock();
    } catch {
        reportText = '';
    }

    const normalized = String(reportText || '').trim();
    setExtensionPrompt(COMBAT_REPORT_PROMPT_ID, normalized, position, depth, false, role);
    return {
        injected: normalized.length > 0,
        text: normalized,
        ...(receipt.encounterId ? { receipt } : {}),
    };
}
