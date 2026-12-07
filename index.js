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
 * The count order is untouched: ST still asks for every message in sequence,
 * still waits for each answer. Only the answer's source changes, from a
 * round-trip to a local byte-count estimate.
 *
 * WHAT IT DOES
 *   1. tokenizer count requests -> answered immediately with an estimate;
 *   2. nothing is persisted and no per-message request is sent;
 *   3. sparsely (1 in 5 while cold, then 1 in 50) one message is sent to the
 *      server on idle time purely to keep the bytes-per-token divisor honest.
 *
 * Every non-tokenizer jQuery.ajax call is forwarded untouched.
 */

import {
    MODULE_NAME, COUNT_PATH, getSettingsRoot, estimateTokens, activeRatio,
    loadCalibration, calibration, stats, isSampleDue, CALIBRATION,
} from './shared.js';
import { queueSample, isSampling } from './sampler.js';
import {
    mountPanel, updatePanelStats, setInactiveReason, startPanelAutoRefresh,
} from './panel.js';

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
 * Answer one tokenizer count request from local estimation.
 *
 * Must stay synchronous apart from the fire-and-forget sample: ST awaits this
 * result before it will send /generate, so any blocking work here reintroduces
 * exactly the stall the extension exists to remove.
 *
 * @returns {object|null} A jqXHR-like deferred, or null to fall through.
 */
function handleCount(options) {
    const url = options.url;
    const messages = parseMessages(options.data);
    if (!messages.length) {
        return null;
    }

    const settings = getSettingsRoot();
    const ratio = activeRatio(settings);

    let total = 0;
    for (const message of messages) {
        total += estimateTokens(message, ratio);
    }
    stats.estimated++;
    updatePanelStats();

    // At most one message per request is sampled, and only when due. The
    // estimate above already answered the caller. Skipping the due-check while
    // a sample is in flight keeps the sparse sampling window from being spent
    // on messages that could not have been sent anyway.
    if (!isSampling() && isSampleDue(settings)) {
        const pick = messages[messages.length - 1];
        queueSample(url, pick, updatePanelStats);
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
        loadCalibration();
        installInterceptor();
    }

    mountPanel(() => {
        if (problems.length) {
            setInactiveReason(problems.join(', '));
        } else {
            updatePanelStats();
            startPanelAutoRefresh();
        }
    });

    // Diagnostic handle: the panel only shows a summary, and a stale label is
    // indistinguishable from a wrong ratio without reading module state.
    window.__tfe = {
        stats,
        calibration,
        CALIBRATION,
        getSettings: getSettingsRoot,
        getRatio: sideRatio,
        problems,
    };

    console.debug(MODULE_NAME, 'boot ok', problems.length ? `(inactive: ${problems.join(', ')})` : '');
}

function sideRatio() {
    return { active: activeRatio(getSettingsRoot()), calibrated: calibration.ratio, samples: calibration.samples.length };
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
