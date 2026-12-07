/**
 * Simulated harness — NOT real SillyTavern.
 *
 * Verifies the claims that matter for the estimate-only design:
 *   1. a faithful replay of ST 1.19.1's countTokensOpenAIAsync() loop (one
 *      awaited POST per message) no longer waits on the network;
 *   2. the extension sends almost no HTTP: only sparse calibration samples;
 *   3. calibration converges on a ratio that shrinks the estimate error.
 *
 * Run: node harness.mjs
 */

const RTT_MS = 900;      // observed per-request latency
const MESSAGES = 50;
const CONTENT = '这是一段用于测试的中文消息内容，混有 English words 和标点。';
const URL_COUNT = '/api/tokenizers/openai/count?model=gpt-4o';

// The "real" tokenizer the mock server uses. Deliberately different from the
// extension's default 3.35 divisor so calibration has something to fix.
const TRUE_CHARS_PER_TOKEN = 1.6;

// ---------------------------------------------------------------- mock net

class MockXHR {
    constructor() {
        this.responseType = '';
        this._listeners = {};
        this.status = 0;
        this.readyState = 0;
        this.responseText = '';
        this.response = '';
        this.onload = null;
    }
    addEventListener(n, fn) { (this._listeners[n] ||= []).push(fn); }
    dispatchEvent(ev) { (this._listeners[ev.type] || []).forEach(fn => fn.call(this, ev)); return true; }
    open(method, url) { this._method = method; this._url = url; this.readyState = 1; }
    setRequestHeader() {}
    send(body) {
        MockXHR.realCalls++;
        const arr = JSON.parse(body);
        const n = arr.reduce((a, m) => a + (m.content?.length ?? 0), 0);
        setTimeout(() => {
            this.readyState = 4;
            this.status = 200;
            this.responseText = JSON.stringify({ token_count: Math.ceil(n / TRUE_CHARS_PER_TOKEN) });
            this.response = this.responseText;
            this.dispatchEvent({ type: 'readystatechange' });
            this.dispatchEvent({ type: 'load' });
            this.dispatchEvent({ type: 'loadend' });
            if (typeof this.onload === 'function') this.onload();
        }, MockXHR.RTT);
    }
}
MockXHR.RTT = RTT_MS;
MockXHR.realCalls = 0;

/** jQuery-style ajax on MockXHR: returns a thenable and honours callbacks. */
function makeRealAjax() {
    return function ajax(options) {
        const opts = typeof options === 'string' ? { url: options } : options;
        const xhr = new MockXHR();
        let resolveFn, rejectFn;
        const p = new Promise((res, rej) => { resolveFn = res; rejectFn = rej; });
        xhr.onload = () => {
            let data;
            try { data = JSON.parse(xhr.responseText); } catch (e) { data = xhr.responseText; }
            resolveFn(data);
            opts.success?.(data, 'success', xhr);
            opts.complete?.(xhr, 'success');
        };
        xhr.onerror = () => { rejectFn(new Error('network')); opts.error?.(xhr, 'error', 'x'); };
        const deferred = {
            then: (a, b) => p.then(a, b),
            catch: (b) => p.catch(b),
            done: (a) => { p.then(a).catch(() => {}); return deferred; },
            always: (fn) => { p.then(fn, fn).catch(() => {}); return deferred; },
            abort: () => {},
        };
        xhr.open(opts.type || 'POST', opts.url);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.send(typeof opts.data === 'string' ? opts.data : JSON.stringify(opts.data));
        return deferred;
    };
}

// ---------------------------------------------------------------- env

function installGlobals() {
    globalThis.Event = class { constructor(t) { this.type = t; } };
    globalThis.XMLHttpRequest = MockXHR;
    globalThis.location = { origin: 'http://localhost:8000' };
    globalThis.fetch = async (url, init) => {
        // CSRF token endpoint: instant, no network cost.
        if (String(url).includes('/csrf-token')) {
            return { ok: true, status: 200, json: async () => ({ token: 'test-token' }) };
        }
        MockXHR.realCalls++;
        const arr = JSON.parse(init.body);
        const n = arr.reduce((a, m) => a + (m.content?.length ?? 0), 0);
        await new Promise(r => setTimeout(r, MockXHR.RTT));
        return { ok: true, status: 200, json: async () => ({ token_count: Math.ceil(n / TRUE_CHARS_PER_TOKEN) }) };
    };
    const mem = new Map();
    globalThis.localStorage = {
        getItem: k => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: k => mem.delete(k),
    };
    globalThis.document = { getElementById: () => null };
    globalThis.window = globalThis;

    const jq = function (fn) { if (typeof fn === 'function') fn(); };
    jq.ajax = makeRealAjax();
    globalThis.jQuery = jq;
    globalThis.$ = jq;
}

installGlobals();

const messages = Array.from({ length: MESSAGES }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant',
    content: CONTENT + ' #' + i,
}));

/** Faithful replay of countTokensOpenAIAsync(): one awaited POST per message. */
async function replay() {
    const t0 = process.hrtime.bigint();
    let total = 0;
    for (const message of messages) {
        const data = await jQuery.ajax({
            async: true,
            type: 'POST',
            url: URL_COUNT,
            data: JSON.stringify([message]),
            dataType: 'json',
            contentType: 'application/json',
        });
        total += Number(data.token_count);
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { ms, total };
}

const pctError = (est, real) => (real ? ((est - real) / real) * 100 : NaN);

// ---------------------------------------------------------------- run

MockXHR.realCalls = 0;
const baseline = await replay();
const baselineCalls = MockXHR.realCalls;

await import('./index.js');           // loads the extension, replaces jQuery.ajax

MockXHR.realCalls = 0;
const estimated = await replay();

// Drain calibration samples across several simulated turns. In real use the
// user sends turns over time; the sampler is capped at one in-flight request,
// so sample throughput is bounded by RTT + idle delay (~1 per 2s here).
// 60 turns * 50 counts = 3000 due-checks; give the sampler ~40s of wall time.
for (let turn = 0; turn < 12; turn++) {
    await replay();
    await new Promise(r => setTimeout(r, 3200));
}
await new Promise(r => setTimeout(r, 2500));

const { calibration, activeRatio, getSettingsRoot } = await import('./shared.js');

const activeRatioNow = activeRatio(getSettingsRoot());
const estimatedWithRatio = Math.round(messages.reduce(
    (a, m) => a + Math.ceil(new TextEncoder().encode(JSON.stringify(m)).length / activeRatioNow), 0));

console.log('--- simulated (NOT real ST) ---');
console.log(`RTT=${RTT_MS}ms  messages=${MESSAGES}  (mock tokenizer = chars/${TRUE_CHARS_PER_TOKEN})`);
console.log(`baseline (no ext) : ${baseline.ms.toFixed(0)} ms  ${baselineCalls} HTTP  tokens=${baseline.total}`);
console.log(`with extension    : ${estimated.ms.toFixed(0)} ms  ${MockXHR.realCalls} HTTP (samples)  tokens=${estimated.total}`);
console.log(`loop blocked?     : ${estimated.ms > baseline.ms * 0.5 ? 'YES (bad)' : 'NO (good)'}`);
console.log(`HTTP reduction    : ${baselineCalls} -> ${MockXHR.realCalls} requests`);
console.log('');
console.log(`calibration ratio : ${activeRatioNow.toFixed(3)}  (samples=${calibration.samples.length})`);
const errBefore = pctError(estimated.total, baseline.total);
const errAfter = pctError(estimatedWithRatio, baseline.total);
console.log(`estimate error    : ${errBefore.toFixed(1)}% at default ratio -> ${errAfter.toFixed(1)}% at calibrated ratio`);
process.exit(0);
