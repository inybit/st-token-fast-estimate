/**
 * Token Fast Estimate — SillyTavern extension entry point.
 *
 * SillyTavern counts tokens for every message of the outgoing context with one
 * awaited HTTP POST per message (countTokensOpenAIAsync in
 * public/scripts/tokenizers.js). ST exposes no module patch API and its export
 * bindings are read-only, so the only extension-side interception surface is
 * the network layer: jQuery.ajax -> XMLHttpRequest.
 *
 * For each tokenizer count request we:
 *   1. answer from our own cache if we know the true value,
 *   2. otherwise fabricate a byte-based estimate immediately (~0 ms),
 *   3. run the real request in the background and store the true value,
 * so the next identical call is exact.
 *
 * We never write SillyTavern's own token cache: ST keys it with an internal,
 * non-exported getStringHash() that an extension cannot reproduce.
 */

import { MODULE_NAME, COUNT_PATH, getSettingsRoot, estimateTokens, stats } from './shared.js';
import { storeGet, storeSet } from './storage.js';
import { mountPanel, updatePanelStats, setInactiveReason, refreshPanelMeta } from './panel.js';

const XHR = window.XMLHttpRequest;
const origOpen = XHR.prototype.open;
const origSend = XHR.prototype.send;
const interceptState = new WeakMap();

let installed = false;

function parseRequest(xhr) {
    const st = interceptState.get(xhr);
    if (!st) {
        return null;
    }
    const url = st.url || '';
    if (!COUNT_PATH.test(url)) {
        return null;
    }
    if (typeof st.body !== 'string' || !st.body) {
        return null;
    }
    let model;
    try {
        model = new URL(url, window.location.origin).searchParams.get('model') || '';
    } catch (e) {
        model = '';
    }
    return { url, body: st.body, model };
}

/** Fabricate a completed response so jQuery.ajax resolves right away. */
function fabricateResponse(xhr, jsonText) {
    const define = (prop, value) => {
        try {
            Object.defineProperty(xhr, prop, { configurable: true, get: () => value });
        } catch (e) {
            /* non-configurable on some engines; dispatch below still runs */
        }
    };
    define('readyState', 4);
    define('status', 200);
    define('statusText', 'OK');
    define('responseText', jsonText);
    define('response', jsonText);
    if (xhr.responseType && xhr.responseType !== 'text') {
        try {
            define('response', JSON.parse(jsonText));
        } catch (e) {
            /* ignore: parsing our own payload cannot fail */
        }
    }

    const fire = name => {
        try {
            xhr.dispatchEvent(new Event(name));
        } catch (e) {
            /* ignore */
        }
        const handler = xhr['on' + name];
        if (typeof handler === 'function') {
            try {
                handler.call(xhr, new Event(name));
            } catch (e) {
                console.debug(MODULE_NAME, 'on' + name + ' handler threw', e);
            }
        }
    };
    fire('readystatechange');
    fire('load');
    fire('loadend');
}

/** Send the real request out-of-band, bypassing our own interceptor. */
function fetchReal(url, body, onDone) {
    const net = new XHR();
    origOpen.call(net, 'POST', url, true);
    try {
        net.setRequestHeader('Content-Type', 'application/json');
    } catch (e) {
        /* ignore */
    }
    net.onload = () => {
        try {
            onDone(Number(JSON.parse(net.responseText).token_count));
        } catch (e) {
            onDone(NaN);
        }
    };
    net.onerror = () => onDone(NaN);
    net.ontimeout = () => onDone(NaN);
    origSend.call(net, body);
}

const pending = new Map();

export function installInterceptor() {
    if (installed) {
        return;
    }
    installed = true;

    XHR.prototype.open = function (method, url, ...rest) {
        interceptState.set(this, { url: String(url || ''), body: undefined });
        return origOpen.call(this, method, url, ...rest);
    };

    XHR.prototype.send = function (body) {
        const st = interceptState.get(this);
        if (st) {
            st.body = body;
        }

        const req = parseRequest(this);
        if (!req || !getSettingsRoot().enabled) {
            return origSend.call(this, body);
        }

        const key = req.model + '\u0000' + req.body;
        const xhr = this;

        (async () => {
            const known = await storeGet(key);
            if (known !== undefined) {
                stats.served++;
                fabricateResponse(xhr, JSON.stringify({ token_count: known }));
                updatePanelStats();
                return;
            }

            let payload;
            try {
                payload = JSON.parse(req.body);
            } catch (e) {
                payload = req.body;
            }
            stats.estimated++;
            fabricateResponse(xhr, JSON.stringify({
                token_count: estimateTokens(payload, getSettingsRoot().bytesPerToken),
            }));
            updatePanelStats();

            // Backfill: coalesce concurrent identical requests.
            if (pending.has(key)) {
                return;
            }
            pending.set(key, true);
            fetchReal(req.url, req.body, value => {
                pending.delete(key);
                if (Number.isFinite(value) && value > 0) {
                    stats.realOk++;
                    storeSet(key, value);
                } else {
                    stats.realFail++;
                }
                updatePanelStats();
            });
        })();

        // Fully handled here; never fall through to the network layer.
        return undefined;
    };
}

export function uninstallInterceptor() {
    if (!installed) {
        return;
    }
    XHR.prototype.open = origOpen;
    XHR.prototype.send = origSend;
    installed = false;
}

function featureDetect() {
    const problems = [];
    if (typeof XHR !== 'function') {
        problems.push('XMLHttpRequest missing');
    }
    if (!window.extension_settings && typeof window.saveSettingsDebounced !== 'function') {
        problems.push('extension_settings missing');
    }
    return problems;
}

jQuery(() => {
    const problems = featureDetect();
    if (problems.length) {
        console.warn(MODULE_NAME, 'inactive:', problems.join(', '));
    } else {
        installInterceptor();
        console.debug(MODULE_NAME, 'interceptor installed');
    }

    mountPanel(() => {
        if (problems.length) {
            setInactiveReason(problems.join(', '));
        } else {
            refreshPanelMeta();
        }
    });
});
