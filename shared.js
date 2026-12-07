/**
 * Token Fast Estimate — shared constants, settings, calibration state.
 */

export const MODULE_NAME = 'token-fast-estimate';

export const DEFAULTS = {
    enabled: true,
    bytesPerToken: 3.35,
    autoCalibrate: true,
};

/** Only requests whose URL matches this are touched. */
export const COUNT_PATH = /\/api\/tokenizers\/[^/]*\/?(?:remote\/[^/]+\/)?count(?:\?|$)/;

/**
 * Sampling and calibration tuning.
 *
 * Sampling exists because the byte/token ratio depends on the content mix: a
 * chat full of Chinese or emoji needs a very different divisor than plain
 * English. Requesting every message would put us back where we started
 * (one round-trip per message), so we sample sparsely and only to keep the
 * ratio honest.
 */
export const CALIBRATION = {
    /** Cold start: how many real samples before we trust the median. */
    coldTarget: 20,
    /** Cold phase samples 1 in every COLD_EVERY messages. */
    coldEvery: 5,
    /** Steady phase samples 1 in every STEADY_EVERY messages. */
    steadyEvery: 50,
    /** Recompute the ratio only after this many newly collected samples. */
    updateEvery: 10,
    /** Keep at most this many samples (sliding window). */
    maxSamples: 200,
    /** Median ratio is clamped to this range so one outlier cannot wreck it. */
    minRatio: 2.5,
    maxRatio: 5.0,
};

const SETTINGS_KEY = 'token-fast-estimate:settings';
const CALIBRATION_KEY = 'token-fast-estimate:calibration';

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
 * ceil(utf8Bytes(str) / bytesPerToken).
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

/** UTF-8 byte length of the serialized payload (the numerator for calibration). */
export function payloadBytes(payload) {
    let text;
    try {
        text = JSON.stringify(payload);
    } catch (e) {
        text = String(payload);
    }
    return new TextEncoder().encode(text).length;
}

/**
 * Calibration state.
 *
 * `samples` holds real bytes-per-token ratios measured from live counts.
 * `ratio` is the median of that window, which is what the estimator uses.
 * Missing entries are tolerated: a corrupt or older blob just means we fall
 * back to DEFAULTS.bytesPerToken until enough new samples arrive.
 */
export const calibration = {
    samples: [],
    ratio: DEFAULTS.bytesPerToken,
    // How many samples existed when ratio was last recomputed.
    lastUpdateCount: 0,
    // Monotonic counter of messages we have considered for sampling.
    seen: 0,
};

export function loadCalibration() {
    try {
        const raw = window.localStorage?.getItem(CALIBRATION_KEY);
        if (!raw) {
            return;
        }
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.samples)) {
            calibration.samples = parsed.samples
                .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0)
                .slice(-CALIBRATION.maxSamples);
        }
        if (typeof parsed?.ratio === 'number' && Number.isFinite(parsed.ratio)) {
            calibration.ratio = clampRatio(parsed.ratio);
        }
        if (typeof parsed?.lastUpdateCount === 'number') {
            calibration.lastUpdateCount = parsed.lastUpdateCount;
        }
    } catch (e) {
        console.debug(MODULE_NAME, 'calibration read failed, using defaults', e);
    }
}

export function saveCalibration() {
    try {
        window.localStorage?.setItem(CALIBRATION_KEY, JSON.stringify({
            samples: calibration.samples,
            ratio: calibration.ratio,
            lastUpdateCount: calibration.lastUpdateCount,
        }));
    } catch (e) {
        console.debug(MODULE_NAME, 'calibration write failed', e);
    }
}

export function clampRatio(value) {
    if (!Number.isFinite(value) || value <= 0) {
        return DEFAULTS.bytesPerToken;
    }
    return Math.min(CALIBRATION.maxRatio, Math.max(CALIBRATION.minRatio, value));
}

/** Median of a numeric array; returns NaN for an empty array. */
export function median(values) {
    if (!values.length) {
        return NaN;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Record one real measurement.
 *
 * The ratio only moves once `updateEvery` new samples have accumulated since
 * the last update. Messages fire dozens of counts per turn; recomputing on
 * every sample would make the divisor jitter, which is worse than a slightly
 * stale value — the estimator would drift with whichever message happened to
 * arrive last.
 *
 * @param {number} bytes Byte length of the payload that was counted.
 * @param {number} realTokens Real token count from the server.
 * @returns {boolean} true when the ratio changed.
 */
export function recordSample(bytes, realTokens) {
    if (!Number.isFinite(bytes) || bytes <= 0 || !Number.isFinite(realTokens) || realTokens <= 0) {
        return false;
    }
    calibration.samples.push(bytes / realTokens);
    if (calibration.samples.length > CALIBRATION.maxSamples) {
        calibration.samples.shift();
    }

    const sinceUpdate = calibration.samples.length - calibration.lastUpdateCount;
    if (sinceUpdate < CALIBRATION.updateEvery) {
        return false;
    }

    const next = clampRatio(median(calibration.samples));
    calibration.lastUpdateCount = calibration.samples.length;
    if (Number.isFinite(next) && next !== calibration.ratio) {
        calibration.ratio = next;
        saveCalibration();
        return true;
    }
    saveCalibration();
    return false;
}

/**
 * Decide whether this message is due for a calibration sample.
 *
 * Sampling is sparse by design: the point of this extension is to stop
 * talking to the server, so we only spend a request when it buys accuracy —
 * 1 in 5 while the sample window is still cold, 1 in 50 afterwards.
 *
 * Advances the sampling clock on every call. Callers must skip this entirely
 * while a sample is in flight (see queueSample), so the window is only spent
 * on messages that could actually have been sent.
 */
export function isSampleDue(settings) {
    if (!settings.autoCalibrate) {
        return false;
    }
    calibration.seen += 1;
    if (calibration.samples.length < CALIBRATION.coldTarget) {
        return calibration.seen % CALIBRATION.coldEvery === 0;
    }
    return calibration.seen % CALIBRATION.steadyEvery === 0;
}

/** The divisor the estimator should use right now. */
export function activeRatio(settings) {
    if (settings.autoCalibrate && calibration.samples.length >= CALIBRATION.updateEvery) {
        return calibration.ratio;
    }
    return settings.bytesPerToken;
}

export const stats = {
    estimated: 0,  // count requests answered locally
    sampled: 0,    // calibration requests actually sent
    sampleOk: 0,   // calibration requests that returned a usable number
    sampleFail: 0, // calibration requests that failed
};

export function resetStats() {
    stats.estimated = 0;
    stats.sampled = 0;
    stats.sampleOk = 0;
    stats.sampleFail = 0;
}
