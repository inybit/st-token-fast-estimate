/**
 * Token Fast Estimate — shared constants and small helpers.
 */

export const MODULE_NAME = 'token-fast-estimate';

export const DEFAULTS = {
    enabled: true,
    bytesPerToken: 3.35,
};

/** Only requests whose URL matches this are touched. */
export const COUNT_PATH = /\/api\/tokenizers\/[^/]*\/?(?:remote\/[^/]+\/)?count(?:\?|$)/;

export const STORE = {
    dbName: 'TokenFastEstimate',
    dbVersion: 1,
    storeName: 'counts',
};

export function getSettingsRoot() {
    if (!window.extension_settings) {
        window.extension_settings = {};
    }
    if (!window.extension_settings[MODULE_NAME] || typeof window.extension_settings[MODULE_NAME] !== 'object') {
        window.extension_settings[MODULE_NAME] = { ...DEFAULTS };
    }
    const s = window.extension_settings[MODULE_NAME];
    for (const k of Object.keys(DEFAULTS)) {
        if (s[k] === undefined) {
            s[k] = DEFAULTS[k];
        }
    }
    return s;
}

export function saveSettings() {
    if (typeof window.saveSettingsDebounced === 'function') {
        try {
            window.saveSettingsDebounced();
        } catch (e) {
            console.debug(MODULE_NAME, 'settings save skipped', e);
        }
    }
}

/**
 * Byte-based estimate, mirroring SillyTavern's own guesstimate():
 * ceil(utf8Bytes(str) / BYTES_PER_TOKEN).
 */
export function estimateTokens(payload, bytesPerToken) {
    let text;
    try {
        text = JSON.stringify(payload);
    } catch (e) {
        text = String(payload);
    }
    const bytes = new TextEncoder().encode(text).length;
    return Math.max(1, Math.ceil(bytes / bytesPerToken));
}

export const stats = {
    served: 0,    // answered from cache
    estimated: 0, // answered with an estimate (real request in flight)
    realOk: 0,    // background backfills that succeeded
    realFail: 0,  // background backfills that failed
};

export function resetStats() {
    stats.served = 0;
    stats.estimated = 0;
    stats.realOk = 0;
    stats.realFail = 0;
}
