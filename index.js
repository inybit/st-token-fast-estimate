/**
 * Token Fast Estimate — SillyTavern extension entry point.
 *
 * THE PROBLEM
 * SillyTavern builds the outgoing context by counting tokens for every message,
 * one awaited HTTP POST per message (countTokensOpenAIAsync in
 * public/scripts/tokenizers.js). With a cold token cache — first load, chat
 * switch, squashSystemMessages — that is 50+ serial round-trips before
 * /generate is even sent.
 *
 * WHY THIS HOOKS jQuery.ajax
 * The upstream fix (ransxd/sillytavern-incremental-save) deletes the `await`
 * inside that loop so the loop stops waiting on the network. An extension
 * cannot edit that source, but tokenizers.js calls the *global* `jQuery.ajax`
 * (it does not import $ — it relies on window.jQuery) and awaits its result.
 * Replacing window.jQuery.ajax lets us return an already-resolved thenable, so
 * the `await` finishes in a microtask and the loop never blocks — the same
 * effect as deleting the await, achieved from outside the source.
 *
 * WHAT IT DOES
 *   1. tokenizer count requests -> answered immediately (cache or estimate) and
 *      resolved right away;
 *   2. the real count is fetched in the background with native fetch;
 *   3. the real value is written back into SillyTavern's own token cache, so
 *      ST's next lookup hits and is exact — no request at all.
 *
 * Every non-tokenizer jQuery.ajax call is forwarded untouched.
 */

import { MODULE_NAME, COUNT_PATH, getSettingsRoot, estimateTokens, stats } from './shared.js';
import { storeSet, hydrateSyncCache, isPersisted, storeCount } from './storage.js';
import { writeStCache } from './st-cache.js';
import { mountPanel, updatePanelStats, setInactiveReason, refreshPanelMeta, startPanelAutoRefresh, isPanelTimerRunning } from './panel.js';

let installed = false;
let originalAjax = null;

/** Tokenizer model from the request URL. */
function getModelFromUrl(url) {
    try {
        return new URL(url, window.location.origin).searchParams.get('model') || '';
    } catch (e) {
        return '';
    }
}

/** Does this ajax options object target a tokenizer count endpoint? */
function isCountRequest(options) {
    if (!options || typeof options !== 'object') {
        return false;
    }
    const url = options.url;
    if (typeof url !== 'string' || !COUNT_PATH.test(url)) {
        return false;
    }
    return String(options.type || options.method || 'GET').toUpperCase() === 'POST';
}

/** Minimal jqXHR-like object: thenable plus done/fail/always, like jQuery's. */
function makeDeferred(result) {
    const resolved = Promise.resolve(result);
    const deferred = {
        then: (onOk, onErr) => resolved.then(onOk, onErr),
        catch: (onErr) => resolved.catch(onErr),
        finally: (fn) => resolved.finally(fn),
        done: (fn) => {
            resolved.then(fn).catch(() => {});
            return deferred;
        },
        fail: () => deferred,
        always: (fn) => {
            resolved.then(fn, fn).catch(() => {});
            return deferred;
        },
        abort: () => deferred,
        promise: () => deferred,
        status: 200,
        readyState: 4,
        statusText: 'OK',
        responseText: JSON.stringify(result),
    };
    return deferred;
}

/** Normalize the ajax data option into a message array. */
function parseMessages(data) {
    try {
        const parsed = typeof data === 'string' ? JSON.parse(data) : data;
        if (Array.isArray(parsed)) {
            return parsed;
        }
        return parsed == null ? [] : [parsed];
    } catch (e) {
        return [];
    }
}

/**
 * ST rejects /api/* POSTs without the CSRF header (403). jQuery.ajax gets it
 * injected by ST's own ajaxPrefilter, but native fetch does not, so the
 * background backfill has to fetch the token itself. It is stable for the
 * session; cache it and refresh only if a request comes back 403.
 */
let csrfToken = null;
let csrfPromise = null;

function getCsrfToken({ force = false } = {}) {
    if (!force && csrfToken) {
        return Promise.resolve(csrfToken);
    }
    if (!force && csrfPromise) {
        return csrfPromise;
    }
    csrfPromise = fetch('/csrf-token', { credentials: 'same-origin' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
            const t = data?.token;
            if (typeof t === 'string' && t) {
                csrfToken = t;
                return t;
            }
            return null;
        })
        .catch(() => null)
        .finally(() => {
            csrfPromise = null;
        });
    return csrfPromise;
}

/**
 * POST one message to the count endpoint and return its real token count.
 * Retries once with a fresh CSRF token if the server answers 403 (stale token).
 * @returns {Promise<number>} NaN when the count cannot be obtained.
 */
async function fetchOne(url, message, retried = false) {
    const token = await getCsrfToken({ force: retried });
    if (!token) {
        return NaN;
    }
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': token,
        },
        body: JSON.stringify([message]),
        credentials: 'same-origin',
    });
    if (response.status === 403 && !retried) {
        return fetchOne(url, message, true);
    }
    if (!response.ok) {
        return NaN;
    }
    const data = await response.json();
    return Number(data?.token_count);
}

/** Background: fetch the real counts and persist them. */
async function backfill(url, model, messages) {
    for (const message of messages) {
        const key = model + '\u0000' + JSON.stringify(message);
        if (stats.pendingBackfill.has(key)) {
            continue;
        }
        stats.pendingBackfill.add(key);
        try {
            const value = await fetchOne(url, message);
            if (!Number.isFinite(value) || value <= 0) {
                stats.realFail++;
                continue;
            }
            stats.realOk++;
            await storeSet(key, value);
            stats.syncCache.set(key, value);
            await writeStCache(model, message, value);
        } catch (e) {
            stats.realFail++;
        } finally {
            stats.pendingBackfill.delete(key);
        }
    }
    updatePanelStats();
}

/** Handle one tokenizer count request; returns a jqXHR-like deferred or null. */
function handleCount(options) {
    const url = options.url;
    const model = getModelFromUrl(url);
    const messages = parseMessages(options.data);
    if (!messages.length) {
        return null;
    }

    const bytesPerToken = getSettingsRoot().bytesPerToken;

    // Sum per message: use a known value when we have one, otherwise estimate.
    let total = 0;
    let missing = [];
    for (const message of messages) {
        const key = model + '\u0000' + JSON.stringify(message);
        const known = stats.syncCache.get(key);
        if (typeof known === 'number') {
            stats.served++;
            total += known;
        } else {
            stats.estimated++;
            total += estimateTokens(message, bytesPerToken);
            missing.push(message);
        }
    }
    updatePanelStats();

    if (missing.length) {
        void backfill(url, model, missing);
    }

    return makeDeferred({ token_count: total });
}

export function installInterceptor() {
    if (installed) {
        return;
    }
    const jq = window.jQuery;
    if (!jq || typeof jq.ajax !== 'function') {
        return;
    }
    originalAjax = jq.ajax;

    jq.ajax = function (options, ...rest) {
        try {
            if (isCountRequest(options) && getSettingsRoot().enabled) {
                const handled = handleCount(options);
                if (handled) {
                    return handled;
                }
            }
        } catch (e) {
            console.debug(MODULE_NAME, 'interceptor fell through to original ajax', e);
        }
        return originalAjax.call(this, options, ...rest);
    };

    installed = true;
    console.debug(MODULE_NAME, 'jQuery.ajax interceptor installed');
}

export function uninstallInterceptor() {
    if (!installed || !window.jQuery || !originalAjax) {
        return;
    }
    window.jQuery.ajax = originalAjax;
    installed = false;
}

function featureDetect() {
    const problems = [];
    if (!window.jQuery || typeof window.jQuery.ajax !== 'function') {
        problems.push('jQuery.ajax missing');
    }
    return problems;
}

function boot() {
    const problems = featureDetect();
    if (problems.length) {
        console.warn(MODULE_NAME, 'inactive:', problems.join(', '));
    } else {
        installInterceptor();
    }

    // Open the store first, then paint the panel: the panel shows persisted
    // vs memory-only and the cached-entry count, both of which are only
    // correct once IndexedDB has actually opened. Painting earlier left the
    // panel stuck on "memory only — not persisted" for the whole session.
    const ready = problems.length
        ? Promise.resolve()
        : hydrateSyncCache(stats.syncCache).then(n => {
            console.debug(MODULE_NAME, 'sync cache hydrated:', n);
        }).catch(() => {});

    ready.then(() => {
        mountPanel(() => {
            if (problems.length) {
                setInactiveReason(problems.join(', '));
            } else {
                refreshPanelMeta();
                startPanelAutoRefresh();
            }
        });
        console.debug(MODULE_NAME, 'boot ok', problems.length ? `(inactive: ${problems.join(', ')})` : '');
    });

    // Diagnostic handle: the panel can only show a summary, and a stale label
    // is indistinguishable from a broken store by looking at the DOM alone.
    // Expose the live module state so `__tfe` answers what the panel shows.
    window.__tfe = {
        isPersisted,
        storeCount,
        stats,
        problems,
        refresh: refreshPanelMeta,
        isTimerRunning: () => isPanelTimerRunning(),
    };
}

const BOOT_RETRY_MS = 250;
const MAX_BOOT_RETRIES = 40; // ~10s

/**
 * Do NOT call the bare global `jQuery(...)` here.
 *
 * ST loads this file as `<script type="module">`, and module scope does not
 * resolve undeclared globals the way a classic script does at that moment —
 * a bare `jQuery(...)` at module top level throws `ReferenceError: jQuery is
 * not defined`, which aborts the whole module before any of it runs (no
 * interceptor, no panel) while leaving `import` of sibling modules working.
 * Wait for jQuery on `window` instead, with a bounded retry.
 */
function startWhenReady(attempt = 0) {
    if (window.jQuery && typeof window.jQuery.ajax === 'function') {
        try {
            window.jQuery(boot);
        } catch (e) {
            console.debug(MODULE_NAME, 'jQuery ready callback failed, booting directly', e);
            boot();
        }
        return;
    }
    if (attempt >= MAX_BOOT_RETRIES) {
        console.warn(MODULE_NAME, 'inactive: jQuery never appeared');
        mountPanel(() => setInactiveReason('jQuery missing'));
        return;
    }
    setTimeout(() => startWhenReady(attempt + 1), BOOT_RETRY_MS);
}

startWhenReady();
