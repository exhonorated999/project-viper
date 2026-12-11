/**
 * Translation host (main process) — starts the translation worker in an
 * Electron utilityProcess on first use, sends it requests, and stops it after
 * a few idle minutes (a loaded model uses about 500 MB).
 *
 * The worker gets file paths and expected hashes only; it reads and checks
 * the files itself. A pack is marked in use (Pack Manager) for the whole of a
 * request so it cannot be removed underneath a job.
 */
'use strict';

const IDLE_MS = 2 * 60 * 1000;
const INIT_TIMEOUT_MS = 60 * 1000;
const LOAD_TIMEOUT_MS = 2 * 60 * 1000;
const TRANSLATE_TIMEOUT_MS = 5 * 60 * 1000;

function createTranslationHost(deps) {
    const d = deps || {};
    const utilityProcess = d.utilityProcess;
    const workerPath = d.workerPath;
    const engineDir = d.engineDir;
    const engineInfo = d.engineInfo;
    const packs = d.packManager;
    const log = d.log || (() => {});
    const idleMs = d.idleMs || IDLE_MS;

    let child = null;
    let ready = null;            // Promise for init
    let seq = 0;
    const pending = new Map();   // id -> { resolve, reject, timer }
    let idleTimer = null;
    let lastNet = 0;
    const loaded = new Set();

    function failAll(err) {
        for (const [, p] of pending) { clearTimeout(p.timer); p.reject(err); }
        pending.clear();
    }

    function start() {
        if (child) return;
        child = utilityProcess.fork(workerPath, [], { serviceName: 'VIPER translation', stdio: 'pipe' });
        const c = child;
        if (c.stdout) c.stdout.on('data', (b) => log('[translation] ' + String(b).trim()));
        if (c.stderr) c.stderr.on('data', (b) => log('[translation] ' + String(b).trim()));
        c.on('message', (msg) => {
            if (!msg || typeof msg.id !== 'number') return;
            if (typeof msg.net === 'number') lastNet = msg.net;
            const p = pending.get(msg.id);
            if (!p) return;
            pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve(msg.result);
            else p.reject(Object.assign(new Error(msg.error), { code: msg.code }));
        });
        c.on('exit', (code) => {
            // A child replaced by stop() + a new start(): stop() already failed its
            // requests, and the pending map now belongs to the new child.
            if (child !== c) return;
            child = null; ready = null; loaded.clear();
            failAll(Object.assign(new Error('The translation engine stopped (exit ' + code + ').'), { code: 'EXITED' }));
        });
    }

    function send(op, payload, timeoutMs) {
        start();
        const id = ++seq;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(Object.assign(new Error('The translation engine did not answer in time.'), { code: 'TIMEOUT' }));
                stop();   // a stuck engine is restarted on the next request
            }, timeoutMs);
            pending.set(id, { resolve, reject, timer });
            child.postMessage(Object.assign({ id, op }, payload || {}));
        });
    }

    function ensureReady() {
        if (!ready) {
            ready = send('init', { engineDir, engineInfo }, INIT_TIMEOUT_MS).catch((e) => { ready = null; throw e; });
        }
        return ready;
    }

    function touch() {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { if (!pending.size) stop(); }, idleMs);
        if (idleTimer.unref) idleTimer.unref();
    }

    function stop() {
        clearTimeout(idleTimer);
        const c = child;
        child = null; ready = null; loaded.clear();
        if (c) { try { c.kill(); } catch (_) {} }
        failAll(Object.assign(new Error('The translation engine was stopped.'), { code: 'STOPPED' }));
    }

    /**
     * Translate texts src → tgt with the verified pack for that pair.
     * Returns { texts, key, packVersion, modelVersion, ms, netAttempts }.
     */
    async function translate(texts, opts) {
        const o = opts || {};
        const pack = await packs.resolveForLoad(o.src, o.tgt || 'en');
        if (!pack) {
            throw Object.assign(new Error('No verified language pack for ' + o.src + ' → ' + (o.tgt || 'en') + '. Check Settings › Language packs.'), { code: 'NO_PACK' });
        }
        packs.markInUse(pack.key);
        try {
            await ensureReady();
            if (!loaded.has(pack.key)) {
                await send('load', { pack: {
                    key: pack.key, src: pack.src, tgt: pack.tgt, manifestPath: pack.manifestPath,
                    expectedManifestSha256: pack.expectedManifestSha256,
                } }, LOAD_TIMEOUT_MS);
                loaded.add(pack.key);
            }
            const r = await send('translate', { key: pack.key, texts }, TRANSLATE_TIMEOUT_MS);
            return { texts: r.texts, ms: r.ms, key: pack.key, packVersion: pack.version, modelVersion: pack.modelVersion, netAttempts: lastNet };
        } finally {
            packs.release(pack.key);
            touch();
        }
    }

    /** Drop a model from the worker (before its pack is removed). */
    async function unloadPack(key) {
        if (!child || !loaded.has(key)) return;
        try { await send('unload', { key }, 30 * 1000); } catch (_) {}
        loaded.delete(key);
    }

    async function status() {
        if (!child) return { running: false, loaded: [], netAttempts: lastNet };
        const r = await send('status', {}, 15 * 1000);
        return { running: true, loaded: r.loaded, rssBytes: r.rssBytes, netAttempts: r.netAttempts.length };
    }

    return { translate, unloadPack, status, stop, get running() { return !!child; } };
}

module.exports = { createTranslationHost };
