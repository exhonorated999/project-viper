/**
 * E01 host (main process) — starts the E01 worker in an Electron
 * utilityProcess on first use, sends it requests, forwards progress, and stops
 * it after a few idle minutes. If the worker exits during a job, the job's
 * promise rejects with code WORKER_EXIT; a job is never resumed — it starts
 * again from zero when the user asks.
 */
'use strict';

const IDLE_MS = 2 * 60 * 1000;
const INSPECT_TIMEOUT_MS = 2 * 60 * 1000;
const FS_TIMEOUT_MS = 60 * 1000;

function createE01Host(deps) {
    const d = deps || {};
    const utilityProcess = d.utilityProcess;
    const workerPath = d.workerPath;
    const log = d.log || (() => {});
    const idleMs = d.idleMs || IDLE_MS;

    let child = null;
    let seq = 0;
    const pending = new Map();   // id -> { resolve, reject, timer, onProgress }
    let idleTimer = null;
    let lastNet = 0;

    function failAll(err) {
        for (const [, p] of pending) { clearTimeout(p.timer); p.reject(err); }
        pending.clear();
    }

    function start() {
        if (child) return;
        child = utilityProcess.fork(workerPath, [], { serviceName: 'VIPER E01 reader', stdio: 'pipe' });
        const c = child;
        if (c.stdout) c.stdout.on('data', (b) => log('[e01] ' + String(b).trim()));
        if (c.stderr) c.stderr.on('data', (b) => log('[e01] ' + String(b).trim()));
        c.on('message', (msg) => {
            if (!msg || typeof msg.id !== 'number') return;
            if (typeof msg.net === 'number') lastNet = msg.net;
            const p = pending.get(msg.id);
            if (!p) return;
            if (msg.progress) { if (p.onProgress) try { p.onProgress(msg.progress); } catch (_) {} return; }
            pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.ok) p.resolve(msg.result);
            else p.reject(Object.assign(new Error(msg.error), { code: msg.code }, msg.scratch ? { scratch: msg.scratch } : {}));
        });
        c.on('exit', (code) => {
            if (child !== c) return;
            child = null;
            failAll(Object.assign(new Error('The E01 reader stopped unexpectedly (exit code ' + code + ').'), { code: 'WORKER_EXIT' }));
        });
    }

    function send(op, payload, opts) {
        const o = opts || {};
        start();
        clearTimeout(idleTimer);
        const id = ++seq;
        return new Promise((resolve, reject) => {
            const timer = o.timeoutMs ? setTimeout(() => {
                pending.delete(id);
                reject(Object.assign(new Error('The E01 reader did not answer in time.'), { code: 'TIMEOUT' }));
            }, o.timeoutMs) : null;
            pending.set(id, { resolve, reject, timer, onProgress: o.onProgress });
            try { child.postMessage(Object.assign({ id, op }, payload || {})); }
            catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
        }).finally(touch);
    }

    function touch() {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => { if (!pending.size) stop(); }, idleMs);
        if (idleTimer.unref) idleTimer.unref();
    }

    function stop() {
        clearTimeout(idleTimer);
        const c = child;
        child = null;
        if (c) { try { c.kill(); } catch (_) {} }
        failAll(Object.assign(new Error('The E01 reader was stopped.'), { code: 'STOPPED' }));
    }

    const inspect = (p) => send('inspect', { path: p }, { timeoutMs: INSPECT_TIMEOUT_MS });
    /** Resolves with the verify result (ewf-reader verify()), never times out. */
    const verify = (p, jobId, onProgress) => send('verify', { path: p, jobId }, { onProgress });
    /** Build the index (resolves { already, summary }); never times out. */
    const index = (p, dbPath, jobId, opts, onProgress) => send('index-start', { path: p, dbPath, jobId, rebuild: !!(opts && opts.rebuild) }, { onProgress });
    /** Hash files (resolves counts); never times out. */
    const hash = (p, dbPath, jobId, opts, onProgress) => send('hash-start', { path: p, dbPath, jobId, rebuild: !!(opts && opts.rebuild) }, { onProgress });
    /** Copy one entry to dest (resolves { bytes, md5, sha1, sha256 }). */
    const exportEntry = (p, dbPath, entryId, dest, jobId, onProgress) => send('fs-export', { path: p, dbPath, entryId, dest, jobId }, { onProgress });
    /** Hash match results + NSRL known + media list for one image (resolves counts); never times out. */
    const derive = (p, dbPath, libDir, jobId, onProgress) => send('derive-start', { path: p, dbPath, libDir, jobId }, { onProgress });
    /** Windows artifacts for one image (resolves { already, summary }); never times out. */
    const artifacts = (p, dbPath, jobId, opts, onProgress) => send('artifacts-start', Object.assign({ path: p, dbPath, jobId },
        { reread: !!(opts && opts.reread), imageId: (opts && opts.imageId) || null, imageName: (opts && opts.imageName) || null }), { onProgress });
    /** Hash-set library (app data). */
    const hsList = (libDir) => send('hs-list', { libDir }, { timeoutMs: FS_TIMEOUT_MS });
    const hsImport = (libDir, payload, jobId, onProgress) => send('hs-import', Object.assign({}, payload || {}, { libDir, jobId }), { onProgress });
    const hsRemove = (libDir, payload) => send('hs-remove', Object.assign({}, payload || {}, { libDir }), { timeoutMs: FS_TIMEOUT_MS });
    /** Browse ops: fs-summary | fs-tree | fs-list | fs-file | fs-read | media-list | media-info | contents-summary | contents-list | pdf-page
     *  | artifacts-summary | artifacts-list | artifacts-get | artifacts-lookup | artifact-secret. */
    async function fsOp(op, p, dbPath, payload) {
        if (!/^(fs-(summary|tree|list|file|read|resolve)|media-(list|info)|contents-(summary|list)|pdf-page|artifacts-(summary|list|get|lookup)|artifact-secret)$/.test(op)) throw Object.assign(new Error('Unknown op ' + op), { code: 'BAD_OP' });
        // Whole-index passes (summaries, searches) pause between steps, so other requests are answered meanwhile;
        // on a drive with millions of entries they can take minutes.
        const slow = op === 'fs-summary' || op === 'contents-summary' || op === 'contents-list' || op === 'media-list';
        const r = await send(op, Object.assign({}, payload || {}, { path: p, dbPath }), { timeoutMs: op === 'pdf-page' ? 3 * FS_TIMEOUT_MS : slow ? 10 * FS_TIMEOUT_MS : FS_TIMEOUT_MS });
        if ((op === 'fs-read' || op === 'pdf-page') && r && r.bytes) {
            // structured clone gives a Uint8Array; a forked test worker gives { type: 'Buffer', data }
            r.bytes = r.bytes.type === 'Buffer' && Array.isArray(r.bytes.data) ? Buffer.from(r.bytes.data) : Buffer.from(r.bytes.buffer ? new Uint8Array(r.bytes.buffer, r.bytes.byteOffset, r.bytes.byteLength) : r.bytes);
        }
        return r;
    }
    async function closeIndex(dbPath) {
        if (!child) return { closed: false };
        return send('close', { dbPath }, { timeoutMs: 15 * 1000 });
    }
    async function cancel(jobId) {
        if (!child) return { cancelled: false };
        return send('cancel', { jobId }, { timeoutMs: 15 * 1000 });
    }
    async function status() {
        if (!child) return { running: false, jobs: [], netAttempts: lastNet };
        const r = await send('status', {}, { timeoutMs: 15 * 1000 });
        return { running: true, jobs: r.jobs, rssBytes: r.rssBytes, netAttempts: r.netAttempts.length };
    }

    return { inspect, verify, index, hash, exportEntry, derive, artifacts, hsList, hsImport, hsRemove, fsOp, closeIndex, cancel, status, stop, _send: send, get running() { return !!child; }, get netAttempts() { return lastNet; } };
}

module.exports = { createE01Host };
