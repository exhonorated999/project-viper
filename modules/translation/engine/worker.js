/**
 * Translation worker — Electron utilityProcess entry (started by
 * translation-host.js in the main process). Message text never leaves this
 * process except back to the main process.
 *
 * No network: before anything else, every way to open a connection is
 * replaced with a function that refuses and records the attempt (fetch,
 * http/https request/get, net connect, tls connect, dns lookup, Electron net).
 * The count is reported with every reply so the main process (and the tests)
 * can see it stays 0.
 *
 * Protocol (parentPort):
 *   → { id, op: 'init', engineDir, engineInfo }
 *   → { id, op: 'load', pack }
 *   → { id, op: 'translate', key, texts }
 *   → { id, op: 'unload', key? }
 *   → { id, op: 'status' }
 *   ← { id, ok: true, result, net } | { id, ok: false, error, code, net }
 */
'use strict';

// ── network traps (first) ──────────────────────────────────────────
const netAttempts = [];
function trap(name) {
    return function blockedNetwork() {
        netAttempts.push(name);
        throw new Error('Network access is disabled in the translation worker (' + name + ').');
    };
}
(function installTraps() {
    globalThis.fetch = trap('fetch');
    if (typeof globalThis.WebSocket !== 'undefined') globalThis.WebSocket = trap('WebSocket');
    for (const m of ['http', 'https']) {
        try { const mod = require(m); mod.request = trap(m + '.request'); mod.get = trap(m + '.get'); } catch (_) {}
    }
    try { const net = require('net'); net.connect = trap('net.connect'); net.createConnection = trap('net.createConnection'); net.Socket.prototype.connect = trap('net.Socket.connect'); } catch (_) {}
    try { const tls = require('tls'); tls.connect = trap('tls.connect'); } catch (_) {}
    try { const dns = require('dns'); dns.lookup = trap('dns.lookup'); dns.resolve = trap('dns.resolve'); if (dns.promises) { dns.promises.lookup = trap('dns.promises.lookup'); dns.promises.resolve = trap('dns.promises.resolve'); } } catch (_) {}
    try { const http2 = require('http2'); http2.connect = trap('http2.connect'); } catch (_) {}
    try { const el = require('electron'); if (el && el.net) { el.net.request = trap('electron.net.request'); el.net.fetch = trap('electron.net.fetch'); } } catch (_) {}
})();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BergamotWasmAdapter } = require('./bergamot-adapter.js');

let adapter = null;
const port = process.parentPort;

function reply(msg) {
    msg.net = netAttempts.length;
    if (port) port.postMessage(msg);
    else if (process.send) process.send(msg);
}

async function handle(msg) {
    const { id, op } = msg || {};
    try {
        let result;
        if (op === 'init') {
            if (!adapter) {
                adapter = new BergamotWasmAdapter({ fs, path, crypto, engineDir: msg.engineDir, engineInfo: msg.engineInfo, log: () => {} });
            }
            result = await adapter.init();
        } else if (op === 'load') {
            if (!adapter) throw Object.assign(new Error('Engine not started.'), { code: 'NOT_READY' });
            result = await adapter.load(msg.pack);
        } else if (op === 'translate') {
            if (!adapter) throw Object.assign(new Error('Engine not started.'), { code: 'NOT_READY' });
            const t0 = Date.now();
            const texts = adapter.translateBatch(msg.texts, { key: msg.key });
            result = { texts, ms: Date.now() - t0 };
        } else if (op === 'unload') {
            result = adapter ? adapter.unload(msg.key) : { unloaded: [] };
        } else if (op === 'status') {
            const m = process.memoryUsage();
            result = { loaded: adapter ? adapter.loadedKeys() : [], rssBytes: m.rss, netAttempts: netAttempts.slice() };
        } else {
            throw Object.assign(new Error('Unknown op ' + op), { code: 'BAD_OP' });
        }
        reply({ id, ok: true, result });
    } catch (e) {
        reply({ id, ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' });
    }
}

// One request at a time — the engine is synchronous and single-threaded.
let chain = Promise.resolve();
function enqueue(msg) { chain = chain.then(() => handle(msg)); }

if (port) port.on('message', (e) => enqueue(e && e.data !== undefined ? e.data : e));
else process.on('message', enqueue);
