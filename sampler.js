/**
 * Token Fast Estimate — sparse calibration sampler.
 *
 * Sends at most one real /count request at a time, and only when the caller
 * decides a sample is worth spending. Requests are queued onto browser idle
 * time so they never compete with /generate for a connection slot.
 */

import { MODULE_NAME, payloadBytes, recordSample, stats } from './shared.js';

let csrfToken = null;
let csrfPromise = null;
let inFlight = false;

/**
 * ST rejects /api/* POSTs without the CSRF header (403). jQuery.ajax gets it
 * injected by ST's own ajaxPrefilter, but native fetch does not, so the
 * sampler has to fetch the token itself.
 */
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

/** Wait for an idle slot; falls back to a short timeout where unsupported. */
function whenIdle() {
    return new Promise(resolve => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => resolve(), { timeout: 3000 });
        } else {
            setTimeout(resolve, 1200);
        }
    });
}

/**
 * POST one message to the count endpoint and return its real token count.
 * Retries once with a fresh CSRF token if the server answers 403.
 * @returns {Promise<number>} NaN when the count cannot be obtained.
 */
async function fetchRealCount(url, message, retried = false) {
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
        return fetchRealCount(url, message, true);
    }
    if (!response.ok) {
        return NaN;
    }
    const data = await response.json();
    return Number(data?.token_count);
}

/**
 * Spend one calibration sample on this message.
 *
 * Fire-and-forget: the caller has already answered the request with an
 * estimate and must not wait. Concurrency is capped at one so sampling can
 * never occupy more than a single connection.
 *
 * When a sample is already in flight the message is dropped *without*
 * advancing the sampling counter, so a burst of counts cannot burn through
 * the sampling window while nothing can actually be sent.
 *
 * @param {() => void} [onDone] Called after the sample resolves.
 */
export function queueSample(url, message, onDone) {
    if (inFlight) {
        return;
    }
    inFlight = true;
    whenIdle()
        .then(async () => {
            stats.sampled++;
            try {
                const real = await fetchRealCount(url, message);
                if (Number.isFinite(real) && real > 0) {
                    stats.sampleOk++;
                    const bytes = payloadBytes(message);
                    recordSample(bytes, real);
                } else {
                    stats.sampleFail++;
                }
            } catch (e) {
                stats.sampleFail++;
                console.debug(MODULE_NAME, 'sample failed', e);
            } finally {
                inFlight = false;
                onDone?.();
            }
        })
        .catch(() => {
            inFlight = false;
        });
}

/** True while a calibration request is outstanding. */
export function isSampling() {
    return inFlight;
}
