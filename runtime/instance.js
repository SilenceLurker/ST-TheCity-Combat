/**
 * Shared runtime singleton container for ST-Amily-Combat.
 * Allows index.js (browser/SillyTavern) or tests to configure the active service.
 */

import { createCombatRuntimeService } from './CombatRuntimeService.js';

let activeService = null;

export function configureCombatRuntimeService(options = {}) {
    activeService = createCombatRuntimeService(options);
    return activeService;
}

export function getCombatRuntimeService() {
    if (!activeService) {
        activeService = createCombatRuntimeService();
    }
    return activeService;
}
