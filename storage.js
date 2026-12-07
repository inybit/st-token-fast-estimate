/**
 * Token Fast Estimate — engine-owned cache store.
 *
 * We deliberately do NOT write SillyTavern's token cache: ST keys it with an
 * internal, non-exported getStringHash() that an extension cannot reproduce.
 * Writing a guessed key there would corrupt ST's own counts.
 *
 * This store is keyed by `model + "\0" + requestBody`, which is fully
 * reproducible from the intercepted request. IndexedDB when available,
 * otherwise it degrades to an in-memory Map for the session.
 */

import { MODULE_NAME, STORE } from './shared.js';

let dbPromise = null;
const memCache = new Map();
let persisted = false;

export function isPersisted() {
    return persisted;
}

function openDb() {
    if (dbPromise) {
        return dbPromise;
    }
    dbPromise = new Promise(resolve => {
        let req;
        try {
            if (typeof indexedDB === 'undefined' || !indexedDB) {
                console.debug(MODULE_NAME, 'indexedDB unavailable, memory-only mode');
                return resolve(null);
            }
            req = indexedDB.open(STORE.dbName, STORE.dbVersion);
        } catch (e) {
            console.debug(MODULE_NAME, 'indexedDB unavailable', e);
            return resolve(null);
        }
        req.onupgradeneeded = event => {
            const db = req.result;
            let store;
            if (!db.objectStoreNames.contains(STORE.storeName)) {
                store = db.createObjectStore(STORE.storeName);
            } else {
                store = req.transaction.objectStore(STORE.storeName);
            }
            // v1 -> v2: old keys were raw JSON payloads, unreachable under the
            // new hash keys. Drop them rather than keep dead weight forever.
            if (event.oldVersion > 0 && event.oldVersion < 2) {
                try {
                    store.clear();
                } catch (e) {
                    console.debug(MODULE_NAME, 'could not clear legacy cache', e);
                }
            }
        };
        req.onsuccess = () => {
            persisted = true;
            const db = req.result;
            // Let a newer tab upgrade the schema instead of pinning this one.
            db.onversionchange = () => {
                try { db.close(); } catch (e) { /* ignore */ }
                dbPromise = null;
            };
            resolve(db);
        };
        req.onerror = () => {
            console.debug(MODULE_NAME, 'indexedDB open failed', req.error);
            resolve(null);
        };
        // Another connection is holding an old version open; it is not fatal,
        // the request will proceed once that connection closes.
        req.onblocked = () => {
            console.debug(MODULE_NAME, 'indexedDB open blocked by another connection');
        };
    });
    return dbPromise;
}

export async function storeGet(key) {
    if (memCache.has(key)) {
        return memCache.get(key);
    }
    const db = await openDb();
    if (!db) {
        return undefined;
    }
    return new Promise(resolve => {
        const tx = db.transaction(STORE.storeName, 'readonly');
        const req = tx.objectStore(STORE.storeName).get(key);
        req.onsuccess = () => {
            const v = req.result;
            if (typeof v === 'number') {
                memCache.set(key, v);
            }
            resolve(typeof v === 'number' ? v : undefined);
        };
        req.onerror = () => resolve(undefined);
    });
}

export async function storeSet(key, value) {
    memCache.set(key, value);
    const db = await openDb();
    if (!db) {
        return;
    }
    try {
        const tx = db.transaction(STORE.storeName, 'readwrite');
        tx.objectStore(STORE.storeName).put(value, key);
    } catch (e) {
        console.debug(MODULE_NAME, 'indexedDB write failed', e);
    }
}

export async function storeClear() {
    memCache.clear();
    const db = await openDb();
    if (!db) {
        return;
    }
    await new Promise(resolve => {
        const tx = db.transaction(STORE.storeName, 'readwrite');
        tx.objectStore(STORE.storeName).clear();
        tx.oncomplete = resolve;
        tx.onerror = resolve;
    });
}

export async function storeCount() {
    const db = await openDb();
    if (!db) {
        return memCache.size;
    }
    return new Promise(resolve => {
        const tx = db.transaction(STORE.storeName, 'readonly');
        const req = tx.objectStore(STORE.storeName).count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(memCache.size);
    });
}

/**
 * Load every stored entry into the synchronous hit map.
 * The interceptor cannot await, so it must consult a plain Map; IndexedDB is
 * only touched here (at startup) and on writes.
 * @returns {Promise<number>} number of hydrated entries
 */
export async function hydrateSyncCache(targetMap) {
    const db = await openDb();
    if (!db) {
        for (const [k, v] of memCache) {
            targetMap.set(k, v);
        }
        return targetMap.size;
    }
    return new Promise(resolve => {
        try {
            const tx = db.transaction(STORE.storeName, 'readonly');
            const req = tx.objectStore(STORE.storeName).openCursor();
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) {
                    resolve(targetMap.size);
                    return;
                }
                if (typeof cursor.value === 'number') {
                    targetMap.set(cursor.key, cursor.value);
                }
                cursor.continue();
            };
            req.onerror = () => resolve(targetMap.size);
        } catch (e) {
            console.debug(MODULE_NAME, 'hydrate failed', e);
            resolve(targetMap.size);
        }
    });
}
