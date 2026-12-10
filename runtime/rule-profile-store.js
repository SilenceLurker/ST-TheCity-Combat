/**
 * Standalone rule profile store for ST-Amily-Combat.
 * Replaces Amily2's internal CombatRuleProfileManager without requiring
 * Amily2 settings or Type3 authorization.
 */

import {
    DEFAULT_COMBAT_RULE_PROFILE,
    createCombatRuleProfile,
    snapshotCombatRuleProfile,
} from '../engine/rules-profile.js';

export function createRuleProfileStore({
    getSettings = () => null,
    saveSettings = null,
} = {}) {
    let inMemoryProfile = snapshotCombatRuleProfile(DEFAULT_COMBAT_RULE_PROFILE);

    function readSavedProfile() {
        try {
            const settings = typeof getSettings === 'function' ? getSettings() : null;
            if (settings?.activeRuleProfile) {
                return snapshotCombatRuleProfile(createCombatRuleProfile(settings.activeRuleProfile));
            }
        } catch {
            // Fall back to in-memory default if stored settings are malformed.
        }
        return snapshotCombatRuleProfile(inMemoryProfile);
    }

    return {
        getDefaultProfile() {
            return snapshotCombatRuleProfile(DEFAULT_COMBAT_RULE_PROFILE);
        },

        getActiveProfile() {
            return readSavedProfile();
        },

        setActiveProfile(profileInput) {
            const normalized = snapshotCombatRuleProfile(createCombatRuleProfile(profileInput));
            inMemoryProfile = normalized;
            try {
                const settings = typeof getSettings === 'function' ? getSettings() : null;
                if (settings && typeof settings === 'object') {
                    settings.activeRuleProfile = normalized;
                    if (typeof saveSettings === 'function') saveSettings();
                }
            } catch {
                // Keep in-memory update even if persistence is unavailable.
            }
            return normalized;
        },

        resetToDefault() {
            return this.setActiveProfile(DEFAULT_COMBAT_RULE_PROFILE);
        },
    };
}
