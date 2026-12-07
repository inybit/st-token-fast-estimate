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
    // v2: cache keys became hashes instead of raw JSON payloads. Bumping the
    // version is the only way to drop the old, now-unreachable entries — an
    // unchanged version never fires onupgradeneeded.
    dbVersion: 2,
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
    /**
     * Synchronous hit map: `model\0payload` -> real count.
     * Must be synchronous because the interceptor answers jQuery.ajax without
     * awaiting anything (that is the whole point — a blocking lookup would
     * reintroduce the stall). Hydrated from IndexedDB at start and refreshed
     * as backfills land.
     */
    syncCache: new Map(),
    /** Keys with a background fetch in flight, to coalesce duplicates. */
    pendingBackfill: new Set(),
};

export function resetStats() {
    stats.served = 0;
    stats.estimated = 0;
    stats.realOk = 0;
    stats.realFail = 0;
}

/**
 * Verbatim copy of SillyTavern's getStringHash (public/scripts/utils.js).
 * Pure function of the string, so a copy stays key-compatible with ST's cache.
 */
export function getStringHash(str, seed = 0) {
    if (typeof str !== 'string') {
        return 0;
    }

    let h1 = 0xdeadbeef ^ seed,
        h2 = 0x41c6ce57 ^ seed;
    for (let i = 0, ch; i < str.length; i++) {
        ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }

    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);

    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Cache key for one message.
 *
 * Hashes the serialized message instead of storing it: a raw
 * JSON.stringify(message) key runs to several KB per entry, which bloats
 * IndexedDB by orders of magnitude for no benefit. A 32-bit hash keeps the key
 * ~10 bytes, and ST accepts the same collision risk in its own token cache.
 *
 * @param {string} model Tokenizer model from the count request URL.
 * @param {unknown} message Message object being counted.
 * @returns {string} Stable, short cache key.
 */
export function makeCacheKey(model, message) {
    return `${model}\u0000${getStringHash(JSON.stringify(message))}`;
}

/**
 * Current chat id, matching ST's own getTokenCacheObject() resolution:
 * group chat id when a group is selected, otherwise the character's chat file.
 */
export function getChatId() {
    try {
        const groups = window.groups;
        const selectedGroup = window.selected_group;
        if (selectedGroup) {
            return String(groups?.find(x => x.id == selectedGroup)?.chat_id ?? 'undefined');
        }
        const chid = window.this_chid;
        if (chid !== undefined) {
            return String(window.characters?.[chid]?.chat ?? 'undefined');
        }
    } catch (e) {
        /* fall through to the default bucket */
    }
    return 'undefined';
}
