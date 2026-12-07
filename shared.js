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

const SETTINGS_KEY = 'token-fast-estimate:settings';

/**
 * Settings live in localStorage, not in SillyTavern's extension_settings.
 * ST 1.19+ keeps extension_settings as an ES-module export that is not on
 * `window`, so a third-party extension cannot reach it without importing ST's
 * own modules by relative path — fragile across install layouts. The
 * interceptor needs none of ST's state, so we keep our own store and stay
 * independent of ST's module graph.
 */
export function getSettingsRoot() {
    let s = { ...DEFAULTS };
    try {
        const raw = window.localStorage?.getItem(SETTINGS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                s = { ...s, ...parsed };
            }
        }
    } catch (e) {
        console.debug(MODULE_NAME, 'settings read failed, using defaults', e);
    }
    for (const k of Object.keys(DEFAULTS)) {
        if (s[k] === undefined || s[k] === null) {
            s[k] = DEFAULTS[k];
        }
    }
    return s;
}

export function saveSettings(settings) {
    try {
        window.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(settings ?? getSettingsRoot()));
    } catch (e) {
        console.debug(MODULE_NAME, 'settings write failed', e);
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
