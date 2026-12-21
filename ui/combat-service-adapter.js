import { getCombatRuntimeService } from '../runtime/instance.js';

/**
 * UI-facing adapter delegating all lifecycle and table-source operations
 * to the configured CombatRuntimeService instance.
 */
export const combatServiceAdapter = Object.freeze({
    getStorageCapabilities() {
        return getCombatRuntimeService().getStorageCapabilities();
    },
    setStorageMode(mode) {
        return getCombatRuntimeService().setStorageMode(mode);
    },
    getTableSourceCatalog() {
        return getCombatRuntimeService().getCombatTableSourceCatalog();
    },
    previewTableSource(selection) {
        return getCombatRuntimeService().previewCombatTableSource(selection);
    },
    startEncounterFromLoadouts(combatants, options = {}) {
        return getCombatRuntimeService().startEncounterFromLoadouts(combatants, options);
    },
    startEncounterFromTableSelection(selection, options = {}) {
        return getCombatRuntimeService().startEncounterFromTableSelection(selection, options);
    },
    startEncounterFromSeeds(seedText, options = {}) {
        return getCombatRuntimeService().startEncounterFromSeeds(seedText, options);
    },
    restoreEncounter(options = {}) {
        return getCombatRuntimeService().restoreEncounter(options);
    },
    resolveEncounterRound(input) {
        return getCombatRuntimeService().resolveEncounterRound(input);
    },
    endEncounter(options = {}) {
        return getCombatRuntimeService().endEncounter(options);
    },
    getRoundHistory() {
        return getCombatRuntimeService().getRoundHistory();
    },
});

export default combatServiceAdapter;
