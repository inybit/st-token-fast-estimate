/**
 * Simulated harness — NOT real SillyTavern.
 *
 * Replays the exact call shape of ST 1.19.1's countTokensOpenAIAsync()
 * (one awaited HTTP POST per message) against:
 *   (a) a mock XHR that costs RTT_MS per request  -> baseline
 *   (b) the real extension, imported as an ES module
 *
 * The extension's modules read `window`, `jQuery`, `document` and
 * `extension_settings` at import time, so we install those globals on
 * globalThis before the dynamic import.
 *
 * Run: node harness.mjs
 */

const RTT_MS = 6.21;     // measured loopback RTT + server on this host
const MESSAGES = 50;     // typical number of messages tokenized per send
const CONTENT = '这是一段用于测试的中文消息内容，混有 English words 和标点。';

// ---------------------------------------------------------------- mocks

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
    dispatchEvent(ev) {
        (this._listeners[ev.type] || []).forEach(fn => fn.call(this, ev));
        return true;
    }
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

function installGlobals() {
    globalThis.Event = class { constructor(t) { this.type = t; } };
    globalThis.XMLHttpRequest = MockXHR;
    globalThis.location = { origin: 'http://localhost:8000' };
    globalThis.jQuery = fn => { if (typeof fn === 'function') fn(); };
    // Minimal localStorage so settings round-trip like they do in the browser.
    const mem = new Map();
    globalThis.localStorage = {
        getItem: k => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: k => mem.delete(k),
    };
    globalThis.document = { getElementById: () => null };
    globalThis.indexedDB = undefined; // force the memory-only path
    globalThis.window = globalThis;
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
        const data = await new Promise(resolve => {
            const xhr = new globalThis.XMLHttpRequest();
            xhr.open('POST', '/api/tokenizers/openai/count?model=gpt-4o');
            xhr.setRequestHeader('Content-Type', 'application/json');
            xhr.onload = () => resolve(JSON.parse(xhr.responseText));
            xhr.send(JSON.stringify([message]));
        });
        total += Number(data.token_count);
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { ms, total, calls: MockXHR.realCalls };
}

// ---------------------------------------------------------------- run

MockXHR.realCalls = 0;
const baseline = await replay();

await import('./index.js');           // loads the extension, installs the hook
MockXHR.realCalls = 0;
const cold = await replay();

// Let background backfills land, then replay the same messages.
await new Promise(r => setTimeout(r, MockXHR.RTT * 6));
MockXHR.realCalls = 0;
const warm = await replay();

const pct = ((1 - cold.ms / baseline.ms) * 100).toFixed(1);
console.log('--- simulated (NOT real ST) ---');
console.log(`RTT=${RTT_MS}ms  messages=${MESSAGES}`);
console.log(`baseline (no ext) : ${baseline.ms.toFixed(0)} ms  ${baseline.calls} serial HTTP  tokens=${baseline.total}`);
console.log(`cold cache (1st)  : ${cold.ms.toFixed(0)} ms  ${cold.calls} bg HTTP     tokens=${cold.total}  (${pct}% faster)`);
console.log(`warm cache (2nd)  : ${warm.ms.toFixed(0)} ms  ${warm.calls} HTTP        tokens=${warm.total}`);
console.log(`warm exact?       : ${warm.total === baseline.total ? 'YES — matches the real tokenizer' : `NO — ${warm.total} vs ${baseline.total}`}`);
process.exit(0);
