/**
 * Simulated harness — NOT real SillyTavern.
 *
 * Verifies the one claim that matters: with window.jQuery.ajax replaced, a
 * faithful replay of ST 1.19.1's countTokensOpenAIAsync() loop (one awaited
 * POST per message) finishes without waiting on the network.
 *
 * The mock costs RTT_MS per real HTTP call, so a loop that actually blocks
 * shows RTT * N; a short-circuited loop shows ~0.
 *
 * Run: node harness.mjs
 */

const RTT_MS = 900;      // your observed per-request latency
const MESSAGES = 50;
const CONTENT = '这是一段用于测试的中文消息内容，混有 English words 和标点。';
const URL_COUNT = '/api/tokenizers/openai/count?model=gpt-4o';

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
            this.responseText = JSON.stringify({ token_count: Math.ceil(n / 1.6) });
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
        return { ok: true, status: 200, json: async () => ({ token_count: Math.ceil(n / 1.6) }) };
    };
    const mem = new Map();
    globalThis.localStorage = {
        getItem: k => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: k => mem.delete(k),
    };
    globalThis.sessionStorage = { getItem: () => null, setItem: () => {} };
    globalThis.document = { getElementById: () => null };
    globalThis.indexedDB = undefined;   // force the memory-only path
    globalThis.localforage = undefined;
    globalThis.characters = [{ chat: 'testchat' }];
    globalThis.this_chid = 0;
    globalThis.selected_group = null;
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
    return { ms, total, calls: MockXHR.realCalls };
}

// ---------------------------------------------------------------- run

MockXHR.realCalls = 0;
const baseline = await replay();

await import('./index.js');           // loads the extension, replaces jQuery.ajax
MockXHR.realCalls = 0;
const cold = await replay();

await new Promise(r => setTimeout(r, MockXHR.RTT * 3));
MockXHR.realCalls = 0;
const warm = await replay();

console.log('--- simulated (NOT real ST) ---');
console.log(`RTT=${RTT_MS}ms  messages=${MESSAGES}  (mock tokenizer = chars/1.6)`);
console.log(`baseline (no ext) : ${baseline.ms.toFixed(0)} ms  ${baseline.calls} HTTP   tokens=${baseline.total}`);
console.log(`cold cache (1st)  : ${cold.ms.toFixed(0)} ms  ${cold.calls} bg HTTP  tokens=${cold.total}`);
console.log(`warm cache (2nd)  : ${warm.ms.toFixed(0)} ms  ${warm.calls} HTTP   tokens=${warm.total}`);
console.log(`warm exact?       : ${warm.total === baseline.total ? 'YES — matches the real tokenizer' : `NO — ${warm.total} vs ${baseline.total}`}`);
console.log(`loop blocked?     : ${cold.ms > baseline.ms * 0.5 ? 'YES (bad)' : 'NO (good)'}`);
process.exit(0);
