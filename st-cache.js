/**
 * Token Fast Estimate — backfill into SillyTavern's own token cache.
 *
 * ST keys its token cache with `${model}-${getStringHash(JSON.stringify(message))}`
 * and stores it in a localforage instance named 'SillyTavern_ChatCompletions'
 * under the 'tokenCache' item, per chat id.
 *
 * Writing real counts there is what makes the *second* send exact: ST's
 * countTokensOpenAIAsync() checks that cache before issuing any request, so a
 * backfilled entry means no network call and a precise number.
 *
 * getStringHash is copied verbatim from ST's public/scripts/utils.js — it is a
 * pure function of the string, so a faithful copy stays compatible.
 */

import { MODULE_NAME, getChatId, getStringHash } from './shared.js';

const ST_DB_NAME = 'SillyTavern_ChatCompletions';
const ST_CACHE_KEY = 'tokenCache';

let stStore = null;

function getStore() {
    if (stStore) {
        return stStore;
    }
    const lf = window.localforage;
    if (!lf || typeof lf.createInstance !== 'function') {
        return null;
    }
    try {
        stStore = lf.createInstance({ name: ST_DB_NAME });
    } catch (e) {
        console.debug(MODULE_NAME, 'cannot open ST cache instance', e);
        return null;
    }
    return stStore;
}

/** Build ST's cache key for one message object. */
export function stCacheKey(model, message) {
    let payload;
    try {
        payload = JSON.stringify(message);
    } catch (e) {
        return null;
    }
    return `${model}-${getStringHash(payload)}`;
}

/**
 * Read a real count out of ST's cache.
 * @returns {Promise<number|undefined>}
 */
export async function readStCache(model, message) {
    const store = getStore();
    if (!store) {
        return undefined;
    }
    const key = stCacheKey(model, message);
    if (!key) {
        return undefined;
    }
    try {
        const all = await store.getItem(ST_CACHE_KEY);
        if (!all || typeof all !== 'object') {
            return undefined;
        }
        const bucket = all[getChatId()];
        if (!bucket || typeof bucket !== 'object') {
            return undefined;
        }
        const v = bucket[key];
        return typeof v === 'number' ? v : undefined;
    } catch (e) {
        return undefined;
    }
}

/**
 * Write a real count into ST's cache so its next lookup hits.
 * Merges into the existing object; localforage replaces the whole item.
 */
export async function writeStCache(model, message, value) {
    const store = getStore();
    if (!store || !Number.isFinite(value)) {
        return false;
    }
    const key = stCacheKey(model, message);
    if (!key) {
        return false;
    }
    try {
        const all = (await store.getItem(ST_CACHE_KEY)) || {};
        // getStringHash-based map: mutate in place so a concurrent ST write is preserved
        const bucket = all[getChatId()] || {};

        // Never downgrade a real value that ST itself already stored.
        if (typeof bucket[key] === 'number') {
            return false;
        }
        bucket[key] = value;
        all[getChatId()] = bucket;
        await store.setItem(ST_CACHE_KEY, all);
        return true;
    } catch (e) {
        console.debug(MODULE_NAME, 'ST cache write failed', e);
        return false;
    }
}
