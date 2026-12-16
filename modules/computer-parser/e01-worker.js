/**
 * E01 worker — Electron utilityProcess entry (started by e01-host.js in the
 * main process). Image bytes are read here and nowhere else; only summaries
 * and results go back to the main process over the local parent port.
 *
 * Read-only: segment files are opened with flag 'r' only. Nothing is written
 * beside the image. The only files written are the index (index.db) and
 * exported copies, both at paths the main process gives, in the case folder,
 * and the hash-set library (app data folder given by the main process).
 *
 * No network: before anything else, every way to open a connection is
 * replaced with a function that refuses and records the attempt. The count is
 * sent with every reply so the main process (and the tests) can see it stays 0.
 *
 * Protocol (parentPort, or process.send when forked by tests):
 *   → { id, op: 'inspect', path }
 *   → { id, op: 'verify', jobId, path }      ← { id, progress: { done, total } } …
 *   → { id, op: 'cancel', jobId }
 *   → { id, op: 'status' }
 *   Index (path = first segment, dbPath = …/index.db in the case folder):
 *   → { id, op: 'index-start', jobId, path, dbPath, rebuild }   ← progress { phase, vol, done, total } | { phase: 'volume-ready', vol }
 *   → { id, op: 'hash-start', jobId, path, dbPath, rebuild }    ← progress { phase: 'hash', files, filesTotal, bytes, bytesTotal }
 *   → { id, op: 'fs-summary' | 'fs-tree' | 'fs-list' | 'fs-file' | 'fs-read', path, dbPath, parentId?, entryId?, opts?, offset?, length? }
 *   → { id, op: 'fs-resolve', path, dbPath, keys: [{ vol, key }] } → [{ vol, key, id|null }]
 *   → { id, op: 'fs-export', jobId, path, dbPath, entryId, dest }   (dest must not exist; written in the case folder)
 *   Hash sets (libDir = app data folder for the hash-set library, given by the main process):
 *   → { id, op: 'hs-list', libDir }
 *   → { id, op: 'hs-import', jobId, libDir, kind: vics|list|nsrl, file, name?, category?, expectHash?, by? }
 *   → { id, op: 'hs-remove', libDir, setId | nsrl: true }
 *   → { id, op: 'derive-start', jobId, path, dbPath, libDir }   ← progress { phase: compare|media, files, filesTotal }
 *   → { id, op: 'media-list', path, dbPath, opts } | { id, op: 'media-info', path, dbPath, entryId }
 *   → { id, op: 'contents-summary', path, dbPath } | { id, op: 'contents-list', path, dbPath, opts }   "What's on this drive"
 *   Windows artifacts (artifacts.js; read after the file list is built):
 *   → { id, op: 'artifacts-start', jobId, path, dbPath, reread, imageId, imageName }   ← progress { phase: 'artifacts', step, steps }
 *   → { id, op: 'artifacts-summary' | 'artifacts-list' | 'artifacts-get' | 'artifacts-lookup' | 'artifact-secret', path, dbPath, opts? | rids? | value? | rid? }
 *   (fs-summary also takes libDir, to say whether the comparison is current)
 *   → { id, op: 'close', dbPath }
 *   ← { id, ok: true, result, net } | { id, ok: false, error, code, net }
 * Requests are handled as they arrive (not queued) so a cancel reaches a
 * running verification.
 */
'use strict';

// ── network traps (first) ──────────────────────────────────────────
const netAttempts = [];
function trap(name) {
    return function blockedNetwork() {
        netAttempts.push(name);
        throw new Error('Network access is disabled in the E01 worker (' + name + ').');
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

const ewf = require('./ewf-reader.js');
const dp = require('./datapilot-bundle.js');

const port = process.parentPort;
const cancelled = new Set();
const running = new Map();     // jobId -> { path, done, total }
const sessions = new Map();    // dbPath -> Session (image + its index)

function send(msg) {
    msg.net = netAttempts.length;
    if (port) port.postMessage(msg);
    else if (process.send) process.send(msg);
}

function openImage(p) {
    const img = new ewf.EwfImage(p);
    return { size: img.mediaSize, read: (o, l) => img.read(o, l), close: () => img.close() };
}

function session(msg) {
    const key = String(msg.dbPath || '');
    if (!/index\.db$/i.test(key)) throw Object.assign(new Error('No index path given.'), { code: 'BAD_INDEX' });
    let s = sessions.get(key);
    if (s && s.imagePath !== msg.path) { if (s.busy) throw Object.assign(new Error('This index is busy.'), { code: 'BUSY' }); s.close(); s = null; }
    if (!s) {
        const { Session } = require('./e01-session.js');
        s = new Session({ imagePath: msg.path, dbPath: key, Database: require('better-sqlite3'), fs: require('fs'), openImage });
        sessions.set(key, s);
    }
    return s;
}

/** Long jobs on a session: index-start, hash-start, fs-export. */
async function runJob(msg, fn) {
    const { id, jobId } = msg;
    const s = session(msg);
    const job = { path: msg.path, op: msg.op, done: 0, total: 0, progress: null };
    if (jobId) running.set(jobId, job);
    try {
        return await fn(s, {
            shouldCancel: () => !!jobId && cancelled.has(jobId),
            onProgress: (p) => { job.progress = p; send({ id, progress: p }); },
        });
    } finally {
        if (jobId) { running.delete(jobId); cancelled.delete(jobId); }
    }
}

/** Long jobs that are not tied to one image (hash-set imports). */
async function runPlainJob(msg, fn) {
    const { id, jobId } = msg;
    const job = { path: null, op: msg.op, done: 0, total: 0, progress: null };
    if (jobId) running.set(jobId, job);
    try {
        return await fn({
            shouldCancel: () => !!jobId && cancelled.has(jobId),
            onProgress: (p) => { job.progress = p; send({ id, progress: p }); },
        });
    } finally {
        if (jobId) { running.delete(jobId); cancelled.delete(jobId); }
    }
}

/**
 * The hash-set library (one per computer, in app data; folder given by the
 * main process). Opened once and kept open. optional → null when no folder.
 */
let lib = null, libDir = null, libBusy = false;
function libFor(msg, optional) {
    const dir = typeof msg.libDir === 'string' ? msg.libDir : '';
    if (!dir) {
        if (optional) return null;
        throw Object.assign(new Error('No hash-set folder given.'), { code: 'NO_LIBRARY' });
    }
    if (lib && libDir === dir) return lib;
    if (lib) { if (libBusy) throw Object.assign(new Error('A hash-set import is running.'), { code: 'BUSY' }); lib.close(); lib = null; }
    const { createLibrary } = require('./hashsets.js');
    lib = createLibrary({ Database: require('better-sqlite3'), fs: require('fs'), path: require('path'), dir });
    libDir = dir;
    return lib;
}

function openDb(buf) {
    const Database = require('better-sqlite3');
    try { return new Database(buf, { readonly: true }); }
    catch (_) { return new Database(buf); }       // in-memory copy either way
}

function dataPilotFor(firstPath) {
    let b = null;
    try { b = dp.findBundle(firstPath); } catch (_) {}
    if (!b) return { found: false };
    const r = dp.readBundle(b.dbPath, openDb);
    r.root = b.root;
    return r;
}

function inspect(p) {
    const out = { path: p, detected: null, image: null, error: null, segments: null, extraFiles: [], dataPilot: { found: false } };
    try { out.detected = ewf.detect(p); }
    catch (e) {
        out.error = { code: e.code === 'ENOENT' ? 'NO_FILE' : 'UNREADABLE', message: 'The file could not be opened: ' + e.message };
        return out;
    }
    try { const ls = ewf.listSegments(p); out.segments = ls.segments; out.extraFiles = ls.extra; } catch (_) {}
    let img = null;
    try {
        img = new ewf.EwfImage(p);
        out.image = img.info();
    } catch (e) {
        out.error = Object.assign({ code: e.code || 'ERROR', message: e.message }, e.signatureHex ? { signatureHex: e.signatureHex } : {},
            e.feature ? { feature: e.feature } : {}, e.segment ? { segment: e.segment } : {});
    } finally { if (img) img.close(); }
    if (out.detected && out.detected.format) out.dataPilot = dataPilotFor(p);
    return out;
}

async function runVerify(msg) {
    const { id, jobId } = msg;
    const img = new ewf.EwfImage(msg.path);
    const job = { path: msg.path, done: 0, total: img.mediaSize };
    running.set(jobId, job);
    let last = 0;
    try {
        return await ewf.verify(img, {
            batchChunks: msg.batchChunks || 256,
            onProgress: (pr) => {
                job.done = pr.done;
                const now = Date.now();
                if (now - last >= 250 || pr.done >= pr.total) { last = now; send({ id, progress: { done: pr.done, total: pr.total } }); }
            },
            shouldCancel: () => cancelled.has(jobId),
        });
    } finally {
        img.close();
        running.delete(jobId);
        cancelled.delete(jobId);
    }
}

async function handle(msg) {
    const { id, op } = msg || {};
    try {
        let result;
        if (op === 'inspect') result = inspect(msg.path);
        else if (op === 'verify') result = await runVerify(msg);
        else if (op === 'index-start') {
            result = await runJob(msg, (s, j) => s.build({ rebuild: !!msg.rebuild, shouldCancel: j.shouldCancel, onProgress: j.onProgress,
                onVolume: (vol) => send({ id, progress: { phase: 'volume-ready', vol } }) }));
        } else if (op === 'hash-start') {
            result = await runJob(msg, (s, j) => s.hash({ rebuild: !!msg.rebuild, shouldCancel: j.shouldCancel, onProgress: j.onProgress }));
        } else if (op === 'fs-export') {
            if (!msg.dest || typeof msg.dest !== 'string') throw Object.assign(new Error('No destination given.'), { code: 'BAD_DEST' });
            result = await runJob(msg, (s, j) => s.exportTo(msg.entryId, msg.dest, j));
        } else if (op === 'fs-summary') {
            const lib = libFor(msg, true);
            result = await session(msg).summaryAsync(lib ? lib.stamp() : null);
        }
        else if (op === 'derive-start') {
            const lib = libFor(msg, true);
            if (libBusy) throw Object.assign(new Error('A hash-set import is running. Compare again when it ends.'), { code: 'BUSY' });
            result = await runJob(msg, (s, j) => s.derive({ lib, shouldCancel: j.shouldCancel, onProgress: j.onProgress }));
        }
        else if (op === 'media-list') result = await session(msg).mediaListAsync(msg.opts || {});
        else if (op === 'artifacts-start') {
            result = await runJob(msg, (s, j) => s.artifacts({ reread: !!msg.reread, imageId: msg.imageId || null, imageName: msg.imageName || null,
                shouldCancel: j.shouldCancel, onProgress: j.onProgress }));
        }
        else if (op === 'artifacts-summary') result = session(msg).artifactsSummary();
        else if (op === 'artifacts-list') result = session(msg).artifactsList(msg.opts || {});
        else if (op === 'artifacts-get') result = session(msg).artifactsGet(msg.rids);
        else if (op === 'artifacts-lookup') result = session(msg).artifactsLookup(msg.value);
        else if (op === 'artifact-secret') result = session(msg).artifactSecret(msg.rid);
        else if (op === 'media-info') result = await session(msg).mediaInfo(msg.entryId);
        else if (op === 'contents-summary') result = await session(msg).contentsSummaryAsync();
        else if (op === 'contents-list') result = await session(msg).contentsListAsync(msg.opts || {});
        else if (op === 'hs-list') { const lib = libFor(msg, false); result = { sets: lib.sets(), nsrl: lib.nsrl(), stamp: lib.stamp() }; }
        else if (op === 'hs-import') {
            const lib = libFor(msg, false);
            const kind = msg.kind;
            if (!['vics', 'list', 'nsrl'].includes(kind)) throw Object.assign(new Error('Unknown hash-set type.'), { code: 'BAD_KIND' });
            if (!msg.file || typeof msg.file !== 'string') throw Object.assign(new Error('No file given.'), { code: 'NO_FILE' });
            if (libBusy) throw Object.assign(new Error('Another hash-set import is running.'), { code: 'BUSY' });
            libBusy = true;
            try {
                result = await runPlainJob(msg, (j) => {
                    const o = { by: msg.by || null, name: msg.name, category: msg.category, expectHash: msg.expectHash, shouldCancel: j.shouldCancel, onProgress: j.onProgress };
                    return kind === 'vics' ? lib.importVics(msg.file, o) : kind === 'list' ? lib.importList(msg.file, o) : lib.importNsrl(msg.file, o);
                });
            } finally { libBusy = false; }
        }
        else if (op === 'hs-remove') {
            const lib = libFor(msg, false);
            if (libBusy || [...running.values()].some((j) => j.op === 'derive-start')) throw Object.assign(new Error('A hash-set import or comparison is running. Try again when it ends.'), { code: 'BUSY' });
            result = msg.nsrl ? { nsrl: lib.removeNsrl() } : { set: lib.removeSet(msg.setId) };
        }
        else if (op === 'fs-list') result = session(msg).list(msg.parentId, msg.opts || {});
        else if (op === 'fs-tree') result = session(msg).tree(msg.parentId);
        else if (op === 'fs-file') result = session(msg).file(msg.entryId);
        else if (op === 'fs-resolve') result = session(msg).resolve(msg.keys);
        else if (op === 'fs-read') result = session(msg).read(msg.entryId, msg.offset, msg.length);
        else if (op === 'pdf-page') result = await session(msg).pdfPage(msg.entryId, msg.page, msg.scale);
        else if (op === 'close') {
            const s = sessions.get(String(msg.dbPath || ''));
            if (s && s.busy) throw Object.assign(new Error('This index is busy.'), { code: 'BUSY' });
            if (s) { s.close(); sessions.delete(String(msg.dbPath)); }
            result = { closed: !!s };
        }
        else if (op === 'cancel') {
            const known = running.has(msg.jobId);
            if (known) cancelled.add(msg.jobId);
            result = { cancelled: known };
        } else if (op === 'status') {
            const m = process.memoryUsage();
            result = { jobs: [...running].map(([jobId, j]) => ({ jobId, op: j.op || 'verify', done: j.done, total: j.total, progress: j.progress || null })), sessions: sessions.size, rssBytes: m.rss, netAttempts: netAttempts.slice() };
        } else if (op === 'net-probe') {
            // test hook: proves the traps are in place (every call must be refused)
            const tries = [() => globalThis.fetch('http://127.0.0.1/'), () => require('http').get('http://127.0.0.1/'),
                           () => require('net').connect(80, '127.0.0.1'), () => require('dns').lookup('localhost', () => {})];
            let refused = 0;
            for (const t of tries) { try { t(); } catch (_) { refused++; } }
            result = { tried: tries.length, refused };
        } else {
            throw Object.assign(new Error('Unknown op ' + op), { code: 'BAD_OP' });
        }
        send({ id, ok: true, result });
    } catch (e) {
        send(Object.assign({ id, ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' }, e && e.scratch ? { scratch: e.scratch } : {}));
    }
}

if (port) port.on('message', (e) => handle(e && e.data !== undefined ? e.data : e));
else process.on('message', handle);
