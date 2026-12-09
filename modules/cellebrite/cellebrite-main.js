/**
 * Cellebrite (Mobile Forensics) — Main-process side
 * ─────────────────────────────────────────────────────────────────────────
 * Phase 1.2 — REAL scan + import orchestration for Device + Apps + Contacts.
 * Phase 1.3 — Calls, SMS/MMS, Accounts, Wi-Fi parsers wired into the same
 *             storage layout; no IPC churn from 1.2.
 *
 * IPC surface (all on `window.electronAPI` via preload):
 *   cellebrite-pick-bundle      → file dialog, returns {ufdxPath, parentDir, bundleSize}
 *   cellebrite-scan-bundle      → opens .ufdx + scans each FileSystem NN/*.zip central dir
 *   cellebrite-import           → full import (copy/ref + extract + parse + write parsed/*.json)
 *   cellebrite-read-parsed      → lazy-load parsed/{surface}.json
 *   cellebrite-delete-import    → rm -r the importId folder + return success
 *   cellebrite-cancel-import    → set cancel flag for active import
 *
 * Storage layout written to disk (locked in plan §2):
 *   cases/{caseNumber}/Cellebrite/{importId}/
 *     manifest.json
 *     extracted/        ← selectively-pulled SQLite + XML files
 *     parsed/           ← per-surface JSON
 *     source/           ← copy of original bundle (only if sourceMode='imported')
 *     log.txt
 *
 * Progress events: `cellebrite-import-progress` on webContents.
 *   { importId, stage, current, total, label }
 *
 * Stages: 'precheck' | 'copying' | 'scanning' | 'extracting' |
 *         'parsing-device' | 'parsing-apps' | 'parsing-contacts' |
 *         'parsing-calls' | 'parsing-sms' | 'parsing-accounts' |
 *         'parsing-wifi' | 'fingerprinting' | 'done'
 */

const fs = require('fs');
const path = require('path');
const { dialog } = require('electron');

const Extractor = require('./cellebrite-extractor');
const Parser    = require('./cellebrite-parser');
const MediaIndexer = require('./cellebrite-media-indexer');
const GrayKey   = require('./graykey-source');
const GkPipe    = require('./graykey-pipeline');
const AppData   = require('./appdata-parser');
const AppIcons  = require('./app-icons');

// ─── Cancel-flag map: importId → boolean ────────────────────────────────
const _cancelFlags = new Map();

function isCancelled(importId) { return _cancelFlags.get(importId) === true; }
function setCancelled(importId, v) { _cancelFlags.set(importId, !!v); }
function clearCancelled(importId) { _cancelFlags.delete(importId); }

// ─── Field Security wiring (Phase 1.4) ──────────────────────────────────
// SecurityManager is injected from electron-main.js after IPC registration.
// When security is enabled AND unlocked, parsed/*.json + manifest.json are
// written as VIPENC blobs. Reads transparently handle both encrypted and
// legacy plaintext layouts (older imports predate this).
//
// When security is enabled but LOCKED, writes proceed in plaintext (we
// won't surface the unlock UI mid-import) but reads will return a
// distinguishable {success:false, locked:true} response so the UI can
// prompt the user.
let _security = null;
function setSecurityManager(sm) { _security = sm; }
function _isSecActive() { return !!(_security && _security.isEnabled() && _security.isUnlocked()); }

// electron-main's case folder (it can be moved in Settings). Evidence bundles
// are written there by warrant-export-flags-bundle, so flagged media copied
// into a bundle must use the same root. Falls back to the relative 'cases'.
let _casesDirGetter = null;
function setCasesDirGetter(fn) { _casesDirGetter = typeof fn === 'function' ? fn : null; }
function _casesRoot() {
    try { const d = _casesDirGetter && _casesDirGetter(); if (d) return d; } catch (_) {}
    return 'cases';
}

// ─── Source Validation fingerprint ──────────────────────────────────────
// electron-main.js injects its _sourceFingerprint() so the record taken here
// has exactly the same shape as every other warrant module's. Only the files
// VIPER actually reads are fingerprinted (the extracted databases/XML), plus
// a separate SHA-256 of the report's own index files (.ufdx/.ufd). The whole
// multi-gigabyte dump is never hashed — that would take minutes.
let _fingerprintFn = null;
function setSourceFingerprint(fn) { _fingerprintFn = typeof fn === 'function' ? fn : null; }

function _sha256File(p) {
    return new Promise((resolve) => {
        try {
            const h = require('crypto').createHash('sha256');
            const s = fs.createReadStream(p);
            s.on('data', (d) => h.update(d));
            s.on('error', () => resolve(null));
            s.on('end', () => resolve(h.digest('hex')));
        } catch (_) { resolve(null); }
    });
}

async function _cellebriteFingerprint(extractedDir, extractedFiles, indexPaths) {
    if (!_fingerprintFn) return null;
    try {
        const root = path.resolve(extractedDir);
        const hashOnly = [];
        for (const f of (extractedFiles || [])) {
            if (!f || !f.destPath) continue;
            const rel = path.relative(root, path.resolve(f.destPath)).split(path.sep).join('/');
            // -shm is SQLite scratch space that merely opening a database can rewrite.
            if (!rel || rel.startsWith('..') || /-(shm|journal)$/i.test(rel)) continue;
            if (!hashOnly.includes(rel)) hashOnly.push(rel);
        }
        if (!hashOnly.length) return null;
        hashOnly.sort();
        const out = await _fingerprintFn({ path: root, hashOnly: hashOnly.slice(0, 256) });
        if (!out) return null;
        const indexFiles = [];
        for (const p of (indexPaths || [])) {
            if (!p || indexFiles.some(x => x.path === p)) continue;
            let size = 0;
            try { size = fs.statSync(p).size; } catch (_) { continue; }
            const sha256 = await _sha256File(p);
            if (sha256) indexFiles.push({ name: path.basename(p), path: p, size, sha256 });
        }
        if (indexFiles.length) out.indexFiles = indexFiles;
        return out;
    } catch (e) {
        console.warn('[Cellebrite] fingerprint failed:', e && e.message);
        return null;
    }
}

// ─── Media source check ─────────────────────────────────────────────────
// Pictures, videos and audio are never extracted: VIPER reads them straight
// out of the phone dump Cellebrite wrote (FileSystem NN/<device>.zip). A
// source check re-reads those exact bytes and shows:
//   1. size and CRC-32 against what Cellebrite wrote into the dump's own
//      directory for that file — the bytes are the ones Cellebrite stored;
//   2. SHA-256 and MD5 of the file, to compare with any other tool;
//   3. on request, the whole dump against the SHA-256 Cellebrite recorded in
//      its .ufd when the extraction was made. That one is slow (a dump can be
//      48 GB) so it runs in the background and its result is kept.

const _CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        t[n] = c >>> 0;
    }
    return t;
})();

/** Running CRC-32 (the checksum ZIP files use). Start with 0. */
function _crc32(buf, prev) {
    let c = ((prev >>> 0) ^ 0xFFFFFFFF) >>> 0;
    for (let i = 0; i < buf.length; i++) c = _CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function _importDir(caseNumber, importId) {
    return path.join('cases', String(caseNumber), 'Cellebrite', String(importId));
}

// ── One shared reader per phone dump, for previews ─────────────────────
// Opening a FileSystem zip reads its whole central directory: measured at
// ~0.5 s on a 48 GB / 195,197-entry Pixel dump, while reading one picture
// out of it takes ~1 ms. Re-opening per thumbnail made a grid of 30
// previews take ~15 s. Previews now share one open reader per dump, keyed
// on the dump's size + modified time (a changed dump gets a fresh reader),
// and closed after DUMP_READER_IDLE_MS idle so the drive can be ejected.
// The source check deliberately does NOT use this — it opens the dump fresh.
const DUMP_READER_IDLE_MS = 30 * 1000;
const _dumpReaders = new Map();   // zipPath → { key, promise, users, timer, retired }

function _closeDumpEntry(ent) {
    ent.promise.then((r) => { try { r.close(); } catch (_) {} }, () => {});
}

function _retireDumpReader(zipPath, ent) {
    if (_dumpReaders.get(zipPath) === ent) _dumpReaders.delete(zipPath);
    if (ent.timer) { clearTimeout(ent.timer); ent.timer = null; }
    if (ent.retired) return;
    ent.retired = true;
    if (ent.users === 0) _closeDumpEntry(ent);
}

async function _withDumpReader(zipPath, fn) {
    const st = fs.statSync(zipPath);
    const key = `${st.size}|${st.mtimeMs}`;
    let ent = _dumpReaders.get(zipPath);
    if (ent && ent.key !== key) { _retireDumpReader(zipPath, ent); ent = null; }
    if (!ent) {
        const { openZip } = require('../_shared/zip-reader');
        ent = { key, users: 0, timer: null, retired: false, promise: openZip(zipPath, { absoluteNames: true }) };
        ent.promise.catch(() => {});   // handled by the awaiting caller
        _dumpReaders.set(zipPath, ent);
    }
    ent.users++;
    if (ent.timer) { clearTimeout(ent.timer); ent.timer = null; }
    try {
        let reader;
        try { reader = await ent.promise; }
        catch (e) { _retireDumpReader(zipPath, ent); throw e; }
        return await fn(reader);
    } finally {
        ent.users--;
        if (ent.users === 0) {
            if (ent.retired) _closeDumpEntry(ent);
            else {
                ent.timer = setTimeout(() => _retireDumpReader(zipPath, ent), DUMP_READER_IDLE_MS);
                if (ent.timer.unref) ent.timer.unref();
            }
        }
    }
}

function _closeDumpReaders() {
    for (const [p, ent] of Array.from(_dumpReaders.entries())) _retireDumpReader(p, ent);
}

/** Close (and wait for) shared readers on dumps inside any of `dirs`, so the
 *  folders can be deleted (Windows refuses to delete an open file). */
async function _closeDumpReadersUnder(dirs) {
    const roots = (dirs || []).filter(Boolean).map(d => path.resolve(d).toLowerCase() + path.sep);
    const waits = [];
    for (const [p, ent] of Array.from(_dumpReaders.entries())) {
        const rp = path.resolve(p).toLowerCase();
        if (!roots.some(r => rp.startsWith(r))) continue;
        _retireDumpReader(p, ent);
        waits.push(ent.promise.then((r) => { try { r.close(); } catch (_) {} }, () => {}));
    }
    await Promise.all(waits);
    if (waits.length) await new Promise(r => setTimeout(r, 50));
}

/** Look a media item up by id in the import's own index — never by a path
 *  the renderer supplies. Returns { ok, item } or { ok:false, error, locked }. */
function _loadMediaItem(caseNumber, importId, mediaId) {
    if (!caseNumber || !importId || !mediaId) {
        return { ok: false, error: 'caseNumber + importId + mediaId required' };
    }
    const p = path.join(_importDir(caseNumber, importId), 'parsed', 'media.json');
    let st;
    try { st = fs.statSync(p); } catch (_) { return { ok: false, error: 'media.json not found for this import' }; }
    const key = `${st.size}|${st.mtimeMs}`;
    let ent = _mediaIndexCache.get(p);
    if (ent && ent.key !== key) { _mediaIndexCache.delete(p); ent = null; }
    if (ent) {
        // An encrypted index stays behind the lock even when cached.
        if (ent.enc && (!_security || !_security.isUnlocked())) {
            return { ok: false, locked: true, error: 'Field Security is locked — unlock to view this Cellebrite import.' };
        }
        _mediaIndexCache.delete(p); _mediaIndexCache.set(p, ent);   // most recent last
    } else {
        const r = _secureReadJson(p);
        if (!r.ok) return { ok: false, error: r.error, locked: !!r.locked };
        const byId = new Map();
        for (const x of ((r.data && r.data.items) || [])) if (x && x.id) byId.set(x.id, x);
        ent = { key, enc: _fileIsVipenc(p), byId };
        _mediaIndexCache.set(p, ent);
        while (_mediaIndexCache.size > MEDIA_INDEX_CACHE_MAX) _mediaIndexCache.delete(_mediaIndexCache.keys().next().value);
    }
    const item = ent.byId.get(mediaId);
    if (!item) return { ok: false, error: `media id not found: ${mediaId}` };
    return { ok: true, item };
}

// Parsed media.json indexes, so opening pictures one after another does not
// re-read (and re-decrypt) the whole index each time. Checked by size+mtime.
const _mediaIndexCache = new Map();
const MEDIA_INDEX_CACHE_MAX = 2;
function _fileIsVipenc(p) {
    let fd = null;
    try {
        fd = fs.openSync(p, 'r');
        const b = Buffer.alloc(6);
        const n = fs.readSync(fd, b, 0, 6, 0);
        return n === 6 && b.equals(Buffer.from('VIPENC'));
    } catch (_) { return true; }   // unknown → treat as protected
    finally { if (fd != null) try { fs.closeSync(fd); } catch (_) {} }
}

/**
 * What Cellebrite itself recorded about a dump, from the .ufd beside it:
 * the dump's SHA-256 (the [SHA256] section) plus when and with what it was
 * made. null when there is no .ufd naming this dump.
 */
function _ufdRecordFor(zipPath) {
    try {
        const dir = path.dirname(zipPath);
        const zipName = path.basename(zipPath).toLowerCase();
        for (const ent of readDirSafe(dir)) {
            if (!ent.isFile() || !/\.ufd$/i.test(ent.name)) continue;
            const full = path.join(dir, ent.name);
            let parsed;
            try { parsed = Parser.parseUfd(fs.readFileSync(full, 'utf-8')); } catch (_) { continue; }
            const d = parsed && parsed.data;
            const secs = (d && d.sections) || {};
            const pick = (secName) => {
                const sec = secs[secName] || secs[secName.toLowerCase()] || null;
                if (!sec) return null;
                const k = Object.keys(sec).find(x => x.toLowerCase() === zipName);
                return k ? String(sec[k]).trim() : null;
            };
            const sha256 = pick('SHA256');
            const md5 = pick('MD5');
            const dumpName = d && d.fileDump ? String(d.fileDump).toLowerCase() : '';
            if (!sha256 && !md5 && dumpName !== zipName) continue;
            const gen = secs.General || {};
            return {
                ufdName: ent.name,
                ufdPath: full,
                sha256: sha256 ? sha256.toLowerCase() : null,
                md5: md5 ? md5.toLowerCase() : null,
                tool: [gen.AcquisitionTool, gen.Version].filter(Boolean).join(' ') || null,
                extractedAt: gen.Date || null,
                machine: gen.MachineName || null,
            };
        }
    } catch (_) {}
    return null;
}

/**
 * GrayKey equivalent of _ufdRecordFor: the hash GrayKey shipped with the
 * export (sidecar / hash report) or, failing that, the SHA-256 VIPER took
 * while unpacking. Read from this import's own manifest. null otherwise.
 */
function _grayKeyRecordFor(caseNumber, importId, zipPath) {
    try {
        const mp = path.join(_importDir(caseNumber, importId), 'manifest.json');
        if (!fs.existsSync(mp)) return null;
        const r = _secureReadJson(mp);
        const gk = r.ok && r.data && r.data.graykey;
        if (!gk || !gk.hash) return null;
        if (gk.innerPath && zipPath && path.resolve(gk.innerPath).toLowerCase() !== path.resolve(zipPath).toLowerCase()) return null;
        const h = gk.hash;
        const exp = h.expected || {};
        const fromGrayKey = !!exp.sha256;
        return {
            ufdName: exp.file || null,
            ufdPath: null,
            sha256: String(fromGrayKey ? exp.sha256 : (h.sha256 || '')).toLowerCase() || null,
            md5: exp.md5 ? String(exp.md5).toLowerCase() : (h.md5 || null),
            tool: 'GrayKey',
            extractedAt: null,
            machine: null,
            graykey: true,
            basis: fromGrayKey ? 'graykey' : 'import',
            importMatch: h.compared ? !!h.match : null,
        };
    } catch (_) { return null; }
}

/** Re-read one media entry from the dump and check it. Never throws. */
/**
 * One entry's bytes, read straight from its local header with no CRC check
 * (stored or deflated). Used only after the zip library has refused an
 * entry, so the altered bytes can still be measured.
 */
async function _rawEntryStream(zipPath, meta) {
    const fd = fs.openSync(zipPath, 'r');
    let start;
    try {
        const h = Buffer.alloc(30);
        fs.readSync(fd, h, 0, 30, meta.offset);
        if (h.readUInt32LE(0) !== 0x04034b50) throw new Error('local file header not found');
        start = meta.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
    } finally { fs.closeSync(fd); }
    const src = meta.compressedSize > 0
        ? fs.createReadStream(zipPath, { start, end: start + meta.compressedSize - 1 })
        : require('stream').Readable.from([]);
    if (meta.method === 0) return src;
    if (meta.method !== 8) throw new Error(`unsupported compression method ${meta.method}`);
    const inf = require('zlib').createInflateRaw();
    src.on('error', (e) => inf.destroy(e));
    return src.pipe(inf);
}

async function _checkMediaItem(item) {
    const out = {
        filename: item.filename || '',
        mime: item.mime || '',
        type: item.type || '',
        entryPath: item.entryPath || '',
        rawEntryName: item.rawEntryName || '',
        sourceZip: item.sourceZip || '',
        sourceZipName: item.sourceZip ? path.basename(item.sourceZip) : '',
        sourceFolder: item.sourceZip ? path.basename(path.dirname(item.sourceZip)) : '',
        // Android's own gallery thumbnails, not the original picture.
        thumbnail: /(^|\/)\.thumbnails?\//i.test(item.entryPath || item.rawEntryName || ''),
        recorded: { size: item.size || 0, crc32: item.crc32 != null ? (item.crc32 >>> 0) : null, mtime: item.mtime || null },
        capturedAt: item.capturedAt || null,
        gps: item.gps || null,
        width: item.width || null,
        height: item.height || null,
        checkedAt: new Date().toISOString(),
    };
    if (!item.sourceZip || !fs.existsSync(item.sourceZip)) {
        out.zipMissing = true;
        return out;
    }
    try {
        const st = fs.statSync(item.sourceZip);
        out.zipSize = st.size;
        out.zipMtimeMs = Math.round(st.mtimeMs);
    } catch (_) {}
    out.ufd = _ufdRecordFor(item.sourceZip);

    const { openZip } = require('../_shared/zip-reader');
    let reader = null;
    try {
        reader = await openZip(item.sourceZip, { absoluteNames: true });
        const meta = reader._zip && typeof reader._zip.entry === 'function'
            ? reader._zip.entry(item.rawEntryName) : null;
        if (!meta) { out.entryMissing = true; return out; }
        out.container = {
            size: meta.size,
            compressedSize: meta.compressedSize,
            crc32: meta.crc != null ? (meta.crc >>> 0) : null,
            time: meta.time || null,
            stored: meta.method === 0,
        };
        const measure = async (stm) => {
            const sha = require('crypto').createHash('sha256');
            const md5 = require('crypto').createHash('md5');
            let crc = 0, size = 0;
            await new Promise((resolve, reject) => {
                stm.on('data', (b) => { sha.update(b); md5.update(b); crc = _crc32(b, crc); size += b.length; });
                stm.on('error', reject);
                stm.on('end', resolve);
            });
            out.read = { size, crc32: crc, sha256: sha.digest('hex'), md5: md5.digest('hex') };
        };
        try {
            const stm = await reader.openStream(item.rawEntryName);
            if (!stm) { out.entryMissing = true; return out; }
            await measure(stm);
        } catch (e) {
            // The zip library refuses an entry whose bytes don't fit the
            // dump's own CRC — and drops the last chunk when it does. Read
            // the entry again WITHOUT that check so the real (altered) bytes
            // can be measured and shown as a mismatch.
            const msg = (e && e.message) || String(e);
            if (!/crc/i.test(msg) || meta.offset == null) throw e;
            out.libraryRefused = msg;
            await measure(await _rawEntryStream(item.sourceZip, meta));
        }
        out.checks = {
            sizeMatch: out.read.size === out.container.size,
            crcMatch: out.container.crc32 != null && out.read.crc32 === out.container.crc32,
            // The dump's directory still says what it said when imported.
            sameAsImport: out.recorded.size === out.container.size &&
                (out.recorded.crc32 == null || out.recorded.crc32 === out.container.crc32),
            importHadCrc: out.recorded.crc32 != null,
        };
    } catch (e) {
        // A read that fails outright is a failed check, not a crash.
        out.readError = (e && e.message) || String(e);
    } finally {
        if (reader) { try { reader.close(); } catch (_) {} }
    }
    return out;
}

// Whole-dump checks: one per dump file at a time, keyed by path+size+mtime.
const _dumpJobs = new Map();

function _dumpKey(zipPath, st) { return `${path.resolve(zipPath)}|${st.size}|${Math.round(st.mtimeMs)}`; }

function _dumpCheckFile(caseNumber, importId) {
    return path.join(_importDir(caseNumber, importId), 'dump-check.json');
}

/** A finished whole-dump check saved earlier for this exact file, or null. */
function _savedDumpCheck(caseNumber, importId, key) {
    try {
        const p = _dumpCheckFile(caseNumber, importId);
        if (!fs.existsSync(p)) return null;
        const r = _secureReadJson(p);
        const rec = r.ok && r.data && r.data[key];
        return rec && rec.state === 'done' ? rec : null;
    } catch (_) { return null; }
}

function _saveDumpCheck(caseNumber, importId, key, rec) {
    try {
        const p = _dumpCheckFile(caseNumber, importId);
        let all = {};
        if (fs.existsSync(p)) { const r = _secureReadJson(p); if (r.ok && r.data) all = r.data; }
        all[key] = rec;
        _secureWriteJson(p, all);
    } catch (e) { console.warn('[Cellebrite] could not save dump check:', e && e.message); }
}

function _startDumpJob(caseNumber, importId, zipPath, key, size, expected) {
    const job = { state: 'running', done: 0, total: size, startedAt: new Date().toISOString(), expected };
    _dumpJobs.set(key, job);
    const h = require('crypto').createHash('sha256');
    const s = fs.createReadStream(zipPath, { highWaterMark: 4 * 1024 * 1024 });
    s.on('data', (b) => { h.update(b); job.done += b.length; });
    s.on('error', (e) => {
        job.state = 'error';
        job.error = (e && e.message) || String(e);
        job.finishedAt = new Date().toISOString();
    });
    s.on('end', () => {
        job.sha256 = h.digest('hex');
        job.state = 'done';
        job.finishedAt = new Date().toISOString();
        job.match = expected ? job.sha256 === expected : null;
        _saveDumpCheck(caseNumber, importId, key, {
            state: 'done', sha256: job.sha256, expected: expected || null, match: job.match,
            total: job.total, startedAt: job.startedAt, finishedAt: job.finishedAt,
        });
    });
    return job;
}

function _publicJob(j) {
    if (!j) return { state: 'none' };
    const o = { state: j.state, done: j.done || 0, total: j.total || 0 };
    for (const k of ['sha256', 'expected', 'match', 'error', 'startedAt', 'finishedAt']) if (j[k] !== undefined) o[k] = j[k];
    return o;
}

function _secureWriteJson(filePath, obj) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const json = JSON.stringify(obj, null, 2);
    if (_isSecActive()) {
        const enc = _security.encryptBuffer(Buffer.from(json, 'utf-8'));
        fs.writeFileSync(filePath, enc);
    } else {
        fs.writeFileSync(filePath, json, 'utf-8');
    }
}

// Returns { ok, data, locked, error }.
// Treats a VIPENC magic header as encrypted; falls back to plaintext UTF-8.
function _secureReadJson(filePath) {
    let raw;
    try {
        raw = fs.readFileSync(filePath);
    } catch (e) {
        return { ok: false, error: e.message };
    }
    const isEnc = raw.length >= 6 && raw.subarray(0, 6).equals(Buffer.from('VIPENC'));
    if (!isEnc) {
        try {
            return { ok: true, data: JSON.parse(raw.toString('utf-8')) };
        } catch (e) {
            return { ok: false, error: `parse failed: ${e.message}` };
        }
    }
    // Encrypted blob — need unlocked security.
    if (!_security || !_security.isUnlocked()) {
        return { ok: false, locked: true, error: 'Field Security is locked — unlock to view this Cellebrite import.' };
    }
    try {
        const plain = _security.decryptBuffer(raw);
        return { ok: true, data: JSON.parse(plain.toString('utf-8')) };
    } catch (e) {
        return { ok: false, error: `decrypt failed: ${e.message}` };
    }
}

// ─── SMS/MMS/RCS dedup across stores ────────────────────────────────────
// Cross-source dedupe: when both mmssms.db AND bugle_db contain the same
// message (carrier device with Google Messages as default — mirrors all
// SMS through both), we collapse on (normalized address, body, timestamp ±1s).
// We keep the bugle_db copy when present because it carries RCS/protocol metadata.
function _cbNormAddr(s) {
    return String(s || '').replace(/[\s()\-]/g, '').replace(/^\+?/, '');
}
function _cbDedupeMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    // Sort so bugle_db wins (we iterate and keep first per key).
    const sorted = messages.slice().sort((a, b) => {
        const sa = a.source === 'bugle_db' ? 0 : 1;
        const sb = b.source === 'bugle_db' ? 0 : 1;
        return sa - sb;
    });
    const seen = new Map();
    const out = [];
    for (const m of sorted) {
        const ts = Math.round((m.timestamp || 0) / 1000); // 1s bucket
        const addr = _cbNormAddr(m.address || (m.addresses && m.addresses[0]) || '');
        const body = String(m.body || '').slice(0, 200);
        const key = `${ts}|${addr}|${body}`;
        if (!body && !addr && !ts) { out.push(m); continue; } // tombstones bypass
        if (seen.has(key)) continue;
        seen.set(key, true);
        out.push(m);
    }
    return out;
}

// ─── Helpers ────────────────────────────────────────────────────────────

function genImportId() {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const rnd = Math.random().toString(36).slice(2, 8);
    return `cb_${ts}_${rnd}`;
}

function statSafe(p) {
    try { return fs.statSync(p); } catch { return null; }
}

function readDirSafe(p) {
    try { return fs.readdirSync(p, { withFileTypes: true }); } catch { return []; }
}

function sumBundleSize(ufdxPath) {
    const parent = path.dirname(ufdxPath);
    let total = 0;
    const walk = (dir, depth) => {
        if (depth > 4) return;
        for (const ent of readDirSafe(dir)) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(full, depth + 1);
            else if (ent.isFile()) { const s = statSafe(full); if (s) total += s.size; }
        }
    };
    walk(parent, 0);
    return total;
}

/**
 * Free space on the volume hosting `targetDir`. Best-effort: prefers
 * fs.statfsSync (Node 18+); falls back to a generous guess if statfs
 * is unavailable. NEVER throws.
 */
function freeSpaceFor(targetDir) {
    try {
        // Find an existing ancestor — statfsSync requires an existing path.
        let probe = targetDir;
        while (probe && !fs.existsSync(probe)) {
            const parent = path.dirname(probe);
            if (parent === probe) break;
            probe = parent;
        }
        if (fs.statfsSync) {
            const st = fs.statfsSync(probe);
            return Number(st.bsize) * Number(st.bavail);
        }
    } catch (_) { /* fall through */ }
    return Number.MAX_SAFE_INTEGER;
}

/**
 * Describe a phone-extraction source file (Cellebrite .ufdx or GrayKey .zip)
 * in the same shape pick-bundle returns. Used by the file dialog and by
 * extractions that are already on the Evidence tab. A zip is only read as far
 * as its central directory and the small hash sidecars.
 */
async function inspectPhoneSource(picked) {
    if (/\.zip$/i.test(picked)) {
        const det = await GrayKey.detectGrayKey(picked);
        if (!det.success) return { success: false, error: det.error || 'Could not read the zip file.' };
        if (!det.isGrayKey) {
            return { success: false, notRecognised: true, error: 'This zip is not a recognised GrayKey phone extraction. Pick a Cellebrite .ufdx or a GrayKey export (.zip).' };
        }
        let freeBytes = null;
        try { freeBytes = freeSpaceFor(path.resolve('cases')); } catch (_) {}
        return {
            success: true,
            sourceTool: 'graykey',
            sourcePath: picked,
            parentDir: path.dirname(picked),
            bundleSize: det.outerSize || 0,
            detection: det,
            stagingBytes: {
                imported: GrayKey.stagingBytesNeeded(det, 'imported'),
                referenced: GrayKey.stagingBytesNeeded(det, 'referenced'),
            },
            freeBytes,
        };
    }
    const ufdxPath = picked;
    return { success: true, sourceTool: 'cellebrite', ufdxPath, parentDir: path.dirname(ufdxPath), bundleSize: sumBundleSize(ufdxPath) };
}

function writeLogLine(logPath, line) {
    try {
        fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`, 'utf-8');
    } catch (_) {}
}

function sendProgress(event, importId, payload) {
    try {
        if (event && event.sender && !event.sender.isDestroyed()) {
            event.sender.send('cellebrite-import-progress', { importId, ...payload });
        }
    } catch (_) {}
}

/**
 * Recursive directory remove with safety guard: refuses to delete anything
 * outside a path that contains 'Cellebrite' segment to avoid catastrophes.
 */
function rmrfSafe(target) {
    if (!target) return;
    const norm = path.resolve(target).replace(/\\/g, '/');
    if (!norm.includes('/Cellebrite/')) {
        throw new Error(`rmrfSafe refused: path does not contain /Cellebrite/ segment: ${target}`);
    }
    if (fs.rmSync) {
        fs.rmSync(target, { recursive: true, force: true });
    } else {
        // Fallback for very old Node
        const walk = (p) => {
            const st = fs.lstatSync(p);
            if (st.isDirectory()) {
                for (const ent of fs.readdirSync(p)) walk(path.join(p, ent));
                fs.rmdirSync(p);
            } else {
                fs.unlinkSync(p);
            }
        };
        walk(target);
    }
}

/**
 * Copy a file with simple progress reporting. Used for bundle copy in
 * sourceMode='imported'. NEVER use fs.copyFileSync on a 48GB file — it
 * pulls the whole thing into a single syscall and can stall.
 */
async function copyFileStreamed(src, dest, onProgress) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const total = (statSafe(src) || {}).size || 0;
        let copied = 0;
        const rs = fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 });
        const ws = fs.createWriteStream(dest);
        rs.on('data', chunk => {
            copied += chunk.length;
            if (onProgress) onProgress({ copied, total });
        });
        rs.on('error', reject);
        ws.on('error', reject);
        ws.on('close', resolve);
        rs.pipe(ws);
    });
}

async function copyBundleDir(srcUfdxPath, destDir, isCancelledFn, onFileProgress, onOverallProgress) {
    // Copy the entire bundle directory (parent of .ufdx) to destDir.
    // Sibling files + FileSystem NN/ folders.
    const srcParent = path.dirname(srcUfdxPath);
    fs.mkdirSync(destDir, { recursive: true });

    // First pass: enumerate files for accurate progress total.
    const files = [];
    let total = 0;
    const walk = (dir, depth, relSoFar) => {
        if (depth > 6) return;
        for (const ent of readDirSafe(dir)) {
            const full = path.join(dir, ent.name);
            const rel = path.join(relSoFar, ent.name);
            if (ent.isDirectory()) walk(full, depth + 1, rel);
            else if (ent.isFile()) {
                const sz = (statSafe(full) || {}).size || 0;
                files.push({ src: full, rel, size: sz });
                total += sz;
            }
        }
    };
    walk(srcParent, 0, '');

    let copiedBytes = 0;
    for (let i = 0; i < files.length; i++) {
        if (isCancelledFn && isCancelledFn()) {
            return { cancelled: true, files: i, totalFiles: files.length, copiedBytes, totalBytes: total };
        }
        const { src, rel, size } = files[i];
        const dest = path.join(destDir, rel);
        await copyFileStreamed(src, dest, ({ copied }) => {
            if (onFileProgress) onFileProgress({ file: rel, copied, total: size });
            if (onOverallProgress) onOverallProgress({ copiedBytes: copiedBytes + copied, totalBytes: total, file: rel, idx: i, fileCount: files.length });
        });
        copiedBytes += size;
        if (onOverallProgress) onOverallProgress({ copiedBytes, totalBytes: total, file: rel, idx: i + 1, fileCount: files.length });
    }
    return { cancelled: false, files: files.length, totalFiles: files.length, copiedBytes, totalBytes: total };
}

// ─── IPC handlers ───────────────────────────────────────────────────────

function registerIpc(ipcMain) {

    // ── pick-bundle: file dialog for .ufdx (Cellebrite) or .zip (GrayKey) ─
    ipcMain.handle('cellebrite-pick-bundle', async () => {
        try {
            const result = await dialog.showOpenDialog({
                title: 'Select Phone Extraction (Cellebrite .ufdx or GrayKey .zip)',
                properties: ['openFile'],
                filters: [
                    { name: 'Phone Extractions (Cellebrite / GrayKey)', extensions: ['ufdx', 'zip'] },
                    { name: 'Cellebrite Evidence Collection', extensions: ['ufdx'] },
                    { name: 'GrayKey Export', extensions: ['zip'] },
                    { name: 'All Files', extensions: ['*'] }
                ]
            });
            if (result.canceled || !result.filePaths?.length) {
                return { success: false, cancelled: true };
            }
            return await inspectPhoneSource(result.filePaths[0]);
        } catch (e) {
            console.error('[Cellebrite] pick-bundle error:', e);
            return { success: false, error: e.message };
        }
    });

    // ── inspect-path: same answer as pick-bundle, for a file already on the
    // Evidence tab (no dialog). Only .ufdx / .zip; nothing is opened beyond
    // the zip's central directory and its small hash sidecars.
    ipcMain.handle('cellebrite-inspect-path', async (event, { filePath } = {}) => {
        try {
            const p = String(filePath || '');
            if (!p || !/\.(zip|ufdx)$/i.test(p)) return { success: false, notRecognised: true, error: 'Not a .ufdx or .zip file.' };
            if (!path.isAbsolute(p)) return { success: false, error: 'Path must be absolute.' };
            if (!fs.existsSync(p)) return { success: false, missing: true, error: 'The file is not where it was added from: ' + p };
            return await inspectPhoneSource(p);
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // ── pick-staging-dir: another drive to unpack a GrayKey export onto ──
    ipcMain.handle('cellebrite-pick-staging-dir', async () => {
        try {
            const result = await dialog.showOpenDialog({
                title: 'Choose a folder with enough free space to unpack the extraction',
                properties: ['openDirectory', 'createDirectory'],
            });
            if (result.canceled || !result.filePaths?.length) return { success: false, cancelled: true };
            const dir = result.filePaths[0];
            return { success: true, dir, freeBytes: freeSpaceFor(dir) };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // ── scan-bundle: real scan ───────────────────────────────────────────
    // Opens .ufdx, parses XML, finds each *.ufd + each FileSystem NN/*.zip,
    // walks each zip's central directory, reports target presence + sizes.
    ipcMain.handle('cellebrite-scan-bundle', async (event, { ufdxPath } = {}) => {
        try {
            if (!ufdxPath || !fs.existsSync(ufdxPath)) {
                return { success: false, error: 'ufdx path does not exist' };
            }
            const parentDir = path.dirname(ufdxPath);

            // 1. Parse .ufdx XML.
            const ufdxText = fs.readFileSync(ufdxPath, 'utf-8');
            const ufdx = Parser.parseUfdx(ufdxText);

            // 2. Enumerate sibling files + FileSystem NN dirs.
            const fileSystems = [];
            const ufdFiles = [];
            const otherSiblings = [];

            for (const ent of readDirSafe(parentDir)) {
                const full = path.join(parentDir, ent.name);
                if (ent.isDirectory() && /^FileSystem\s+\d+$/i.test(ent.name)) {
                    fileSystems.push({ name: ent.name, path: full });
                } else if (ent.isFile()) {
                    const s = statSafe(full);
                    if (ent.name.toLowerCase().endsWith('.ufd')) {
                        ufdFiles.push({ name: ent.name, path: full, size: s?.size || 0 });
                    } else {
                        otherSiblings.push({ name: ent.name, path: full, size: s?.size || 0 });
                    }
                }
            }

            // Also walk into each FileSystem NN/ for .ufd files inside.
            for (const fsDir of fileSystems) {
                for (const ent of readDirSafe(fsDir.path)) {
                    const full = path.join(fsDir.path, ent.name);
                    if (!ent.isFile()) continue;
                    const s = statSafe(full);
                    if (ent.name.toLowerCase().endsWith('.ufd')) {
                        ufdFiles.push({ name: ent.name, path: full, size: s?.size || 0, fileSystemName: fsDir.name });
                    }
                }
            }

            // 3. Parse each .ufd
            const ufds = [];
            for (const u of ufdFiles) {
                try {
                    const text = fs.readFileSync(u.path, 'utf-8');
                    const parsed = Parser.parseUfd(text);
                    ufds.push({ name: u.name, path: u.path, size: u.size, fileSystemName: u.fileSystemName || null, parsed });
                } catch (e) {
                    ufds.push({ name: u.name, path: u.path, size: u.size, fileSystemName: u.fileSystemName || null, parsed: { success: false, errors: [e.message] } });
                }
            }

            // 4. Scan each FileSystem NN/*.zip central directory.
            const zips = [];
            for (const fsDir of fileSystems) {
                for (const ent of readDirSafe(fsDir.path)) {
                    if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.zip')) continue;
                    const full = path.join(fsDir.path, ent.name);
                    const s = statSafe(full);
                    const scan = await Extractor.scanZipTargets(full);
                    zips.push({
                        name: ent.name,
                        path: full,
                        size: s?.size || 0,
                        fileSystemName: fsDir.name,
                        entryCount: scan.entryCount,
                        targets: scan.targets,
                        dataDataPackages: scan.dataDataPackages,
                        anyDataData: scan.anyDataData,
                        errors: scan.errors,
                    });
                }
            }

            // 5. Aggregate target index across all zips.
            const targetIndex = {};
            for (const z of zips) {
                for (const t of z.targets) {
                    if (!targetIndex[t.kind]) targetIndex[t.kind] = [];
                    targetIndex[t.kind].push({ zip: z.name, path: t.path, size: t.size });
                }
            }

            // 6. Compute totals.
            const bundleSize = sumBundleSize(ufdxPath);
            const targetSizeTotal = Object.values(targetIndex).flat().reduce((a, t) => a + (t.size || 0), 0);

            return {
                success: true,
                ufdxPath,
                parentDir,
                bundleSize,
                ufdx: ufdx.data || null,
                ufdxErrors: ufdx.errors,
                ufds,
                fileSystems: fileSystems.map(f => ({ name: f.name, path: f.path })),
                otherSiblings,
                zips,
                targetIndex,
                targetSizeTotal,
                phase: '1.2',
            };
        } catch (e) {
            console.error('[Cellebrite] scan-bundle error:', e);
            return { success: false, error: e.message };
        }
    });

    // ── import: full orchestration ───────────────────────────────────────
    ipcMain.handle('cellebrite-import', async (event, opts = {}) => {
        const {
            ufdxPath,
            caseNumber,
            caseId,                  // VIPER case.id for the localStorage key
            sourceMode = 'imported', // 'imported' | 'referenced'
            evidenceTag = null,
            deviceLabel = null,
            sourceTool = 'cellebrite', // 'cellebrite' | 'graykey'
            sourcePath = null,         // GrayKey: the picked .zip
            stagingDir = null,         // GrayKey: optional other drive to unpack onto
        } = opts;
        const isGrayKey = sourceTool === 'graykey';

        if (isGrayKey) {
            if (!sourcePath || !fs.existsSync(sourcePath)) {
                return { success: false, error: 'GrayKey extraction file does not exist' };
            }
            if (stagingDir && !fs.existsSync(stagingDir)) {
                return { success: false, error: 'The chosen unpack folder does not exist' };
            }
        } else if (!ufdxPath || !fs.existsSync(ufdxPath)) {
            return { success: false, error: 'ufdx path does not exist' };
        }
        if (!caseNumber) {
            return { success: false, error: 'caseNumber required' };
        }

        const importId = genImportId();
        const caseRoot = path.join('cases', String(caseNumber), 'Cellebrite', importId);
        const extractedDir = path.join(caseRoot, 'extracted');
        const parsedDir    = path.join(caseRoot, 'parsed');
        const sourceDir    = (isGrayKey && stagingDir)
            ? path.join(stagingDir, 'Cellebrite', importId, 'source')
            : path.join(caseRoot, 'source');
        const manifestPath = path.join(caseRoot, 'manifest.json');
        const logPath      = path.join(caseRoot, 'log.txt');

        clearCancelled(importId);
        fs.mkdirSync(extractedDir, { recursive: true });
        fs.mkdirSync(parsedDir,    { recursive: true });

        const log = (msg) => writeLogLine(logPath, msg);
        log(isGrayKey
            ? `GrayKey import started — importId=${importId} source=${path.basename(sourcePath)} sourceMode=${sourceMode}${stagingDir ? ' (unpacking to another drive)' : ''}`
            : `Cellebrite import started — importId=${importId} ufdxPath=${ufdxPath} sourceMode=${sourceMode}`);

        const counts = { apps: 0, contacts: 0, calls: 0, sms: 0, accounts: 0, wifi: 0 };
        const errors = [];
        let graykey = null;   // manifest block for GrayKey imports

        try {
            let bundleSize = 0;
            let importedUfdxPath = ufdxPath || null;
            let scan;
            if (isGrayKey) {
                // ── GrayKey: detect → space check → unpack/copy/hash → scan ──
                sendProgress(event, importId, { stage: 'precheck', current: 0, total: 1, label: 'Reading the GrayKey export...' });
                const det = await GrayKey.detectGrayKey(sourcePath);
                if (!det.success || !det.isGrayKey) {
                    const msg = det.error || 'This zip is not a recognised GrayKey phone extraction.';
                    log(`PRECHECK FAILED: ${msg}`);
                    return { success: false, error: msg, importId };
                }
                bundleSize = det.outerSize || 0;
                const need = GrayKey.stagingBytesNeeded(det, sourceMode) + (500 * 1024 * 1024);
                const free = freeSpaceFor(det.kind === 'wrapper' || sourceMode === 'imported' ? sourceDir : extractedDir);
                if (need > free) {
                    const msg = `Not enough disk space: need ${need} bytes, have ${free} on target volume`;
                    log(`PRECHECK FAILED: ${msg}`);
                    return { success: false, error: msg, importId, diskBlocked: true, required: need, free, bundleSize };
                }
                log(`GrayKey ${det.platform || 'unknown platform'} ${det.kind} export; file-system zip ${det.innerName || path.basename(sourcePath)} (${det.innerSize || det.outerSize || 0} bytes); withheld (not opened): ${(det.withheld || []).length}`);

                const stageLabel = det.kind === 'wrapper' ? 'unpacking' : (sourceMode === 'imported' ? 'copying' : 'hashing');
                const stageText = stageLabel === 'unpacking' ? 'Unpacking the file-system zip...'
                    : stageLabel === 'copying' ? 'Copying the extraction into the case folder...'
                    : 'Fingerprinting the extraction (SHA-256)...';
                sendProgress(event, importId, { stage: stageLabel, current: 0, total: det.innerSize || det.outerSize || 1, label: stageText });
                const st = await GrayKey.stageGrayKey({
                    src: sourcePath,
                    detection: det,
                    destDir: sourceDir,
                    sourceMode,
                    onProgress: ({ current, total }) => sendProgress(event, importId, { stage: stageLabel, current, total, label: stageText }),
                    isCancelled: () => isCancelled(importId),
                });
                graykey = {
                    sourcePath: path.resolve(sourcePath),
                    kind: det.kind,
                    platform: det.platform || null,
                    deviceId: det.deviceId || null,
                    extractionType: det.extractionType || null,
                    innerName: det.innerName || path.basename(sourcePath),
                    // Size of the phone's file system (the inner zip). For a
                    // wrapper this is bigger than the .zip the user picked.
                    innerSize: (st && st.bytes) || det.innerSize || null,
                    withheld: det.withheld || [],
                    otherFiles: det.otherFiles || [],
                    stagedByViper: !!(st && st.staged),
                    stagedDir: st && st.staged ? path.resolve(sourceDir) : null,
                    innerPath: st && st.innerPath ? path.resolve(st.innerPath) : null,
                    hash: st && st.hash ? st.hash : null,
                };
                if (st && st.cancelled) {
                    log(`Cancelled during ${stageLabel}`);
                    if (graykey.stagedByViper || det.kind === 'wrapper' || sourceMode === 'imported') {
                        try { rmrfSafe(sourceDir); } catch (_) {}
                    }
                    writeManifest({ status: 'cancelled', lastCompletedStage: stageLabel, importId, sourceTool, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, graykey: { ...graykey, stagedByViper: false, innerPath: null } });
                    return { success: false, cancelled: true, importId, stage: stageLabel };
                }
                if (!st || !st.success) {
                    const msg = (st && st.error) || 'Could not unpack the GrayKey export';
                    errors.push({ stage: stageLabel, error: msg });
                    log(`${stageLabel} failed: ${msg}`);
                    writeManifest({ status: 'failed', lastCompletedStage: stageLabel, importId, sourceTool, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, graykey });
                    return { success: false, error: msg, importId };
                }
                const h = st.hash || {};
                log(`Staged ${st.bytes || 0} bytes; sha256=${h.sha256 || '?'}; ${h.compared ? (h.match ? 'MATCHES' : 'DOES NOT MATCH') + ' the GrayKey ' + (h.source || 'hash') : 'no GrayKey hash to compare'}`);

                sendProgress(event, importId, { stage: 'scanning', current: 0, total: 1, label: 'Scanning the file system...' });
                scan = await GkPipe.scanGrayKeyZip(st.innerPath, det);
                if (!scan.success) {
                    errors.push({ stage: 'scanning', error: scan.error });
                    log(`Scan failed: ${scan.error}`);
                    writeManifest({ status: 'failed', lastCompletedStage: 'scanning', importId, sourceTool, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, graykey });
                    return { success: false, error: scan.error, importId };
                }
                graykey.platform = scan.platform || graykey.platform;
                log(`Scan OK: ${scan.zips[0].entryCount} entries, platform=${scan.platform || 'unknown'}, ${Object.keys(scan.targetIndex).length} target kind(s)`);
            } else {
            // ── precheck: bundle size + free disk ─────────────────────────
            sendProgress(event, importId, { stage: 'precheck', current: 0, total: 1, label: 'Checking disk space...' });
            bundleSize = sumBundleSize(ufdxPath);
            const targetVolume = sourceMode === 'imported' ? caseRoot : extractedDir;
            const free = freeSpaceFor(targetVolume);

            // For 'imported' mode we need bundleSize + small extracted footprint.
            // For 'referenced' mode we only need extracted footprint (~100MB).
            const required = (sourceMode === 'imported' ? bundleSize : 0) + (200 * 1024 * 1024); // 200MB cushion for extracted+parsed
            if (required > free) {
                const msg = `Not enough disk space: need ${required} bytes, have ${free} on target volume`;
                log(`PRECHECK FAILED: ${msg}`);
                return { success: false, error: msg, importId, diskBlocked: true, required, free, bundleSize };
            }

            // ── copy bundle if imported mode ──────────────────────────────
            if (sourceMode === 'imported') {
                sendProgress(event, importId, { stage: 'copying', current: 0, total: bundleSize, label: 'Copying bundle into case folder...' });
                const copyRes = await copyBundleDir(
                    ufdxPath,
                    sourceDir,
                    () => isCancelled(importId),
                    null,
                    ({ copiedBytes, totalBytes, file }) => {
                        sendProgress(event, importId, { stage: 'copying', current: copiedBytes, total: totalBytes, label: file });
                    }
                );
                if (copyRes.cancelled) {
                    log('Cancelled during copy stage');
                    writeManifest({ status: 'cancelled', lastCompletedStage: 'copying', importId, ufdxPath, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, copyProgress: copyRes });
                    return { success: false, cancelled: true, importId, stage: 'copying' };
                }
                // Compute new path of .ufdx inside sourceDir
                importedUfdxPath = path.join(sourceDir, path.basename(ufdxPath));
                if (!fs.existsSync(importedUfdxPath)) {
                    // The .ufdx was inside its parent — recursive copy preserves layout.
                    // Just walk sourceDir to find it.
                    const found = findFirstByExt(sourceDir, '.ufdx');
                    if (found) importedUfdxPath = found;
                }
                log(`Bundle copied: ${copyRes.copiedBytes} bytes across ${copyRes.totalFiles} files`);
            }

            // ── scan bundle (cheap; gives us zip list + target index) ─────
            sendProgress(event, importId, { stage: 'scanning', current: 0, total: 1, label: 'Scanning bundle...' });
            scan = await runScan(importedUfdxPath);
            if (!scan.success) {
                errors.push({ stage: 'scanning', error: scan.error });
                log(`Scan failed: ${scan.error}`);
                writeManifest({ status: 'failed', lastCompletedStage: 'scanning', importId, ufdxPath: importedUfdxPath, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, scan });
                return { success: false, error: scan.error, importId };
            }
            log(`Scan OK: ${scan.zips.length} inner zip(s), ${scan.ufds.length} .ufd file(s), ${Object.keys(scan.targetIndex).length} target kind(s)`);
            } // end Cellebrite source branch
            const platform = isGrayKey ? (scan.platform || null) : 'android';
            const isIos = platform === 'ios';
            const cancelManifest = (stage, extra) => writeManifest(Object.assign({ status: 'cancelled', lastCompletedStage: stage, importId, ufdxPath: importedUfdxPath, sourceTool, platform, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, bundleSize, graykey }, extra || {}));

            // ── extract target files from each inner zip ──────────────────
            const extractedFiles = [];
            for (let zi = 0; zi < scan.zips.length; zi++) {
                if (isCancelled(importId)) {
                    log('Cancelled during extract stage');
                    cancelManifest('extracting', { scan, extractedFiles });
                    return { success: false, cancelled: true, importId, stage: 'extracting' };
                }
                const z = scan.zips[zi];
                if (!z.targets || z.targets.length === 0) continue;
                sendProgress(event, importId, { stage: 'extracting', current: zi, total: scan.zips.length, label: `Extracting from ${z.name}...` });
                const er = await Extractor.extractTargets({
                    zipPath: z.path,
                    outDir: extractedDir,
                    includeMmsParts: false,
                    onProgress: (p) => {
                        sendProgress(event, importId, { stage: 'extracting', current: p.current, total: p.total, label: p.label || z.name });
                    },
                    isCancelled: () => isCancelled(importId),
                });
                if (er.cancelled) {
                    log('Cancelled during extract (in-zip)');
                    cancelManifest('extracting', { scan, extractedFiles });
                    return { success: false, cancelled: true, importId, stage: 'extracting' };
                }
                for (const f of er.extracted) extractedFiles.push(f);
                for (const e of er.errors) {
                    errors.push({ stage: 'extracting', zip: z.name, ...e });
                    log(`Extract error: ${z.name} :: ${e.path} :: ${e.error}`);
                }
            }
            log(`Extracted ${extractedFiles.length} target file(s) into ${extractedDir}`);

            // ── fingerprint (before anything opens the databases) ─────────
            // A failed fingerprint never fails the import.
            sendProgress(event, importId, { stage: 'fingerprinting', current: 0, total: 1, label: 'Recording SHA-256 fingerprint...' });
            const sourceIntegrity = await _cellebriteFingerprint(
                extractedDir, extractedFiles,
                [importedUfdxPath].concat((scan.ufds || []).map(u => u && u.path)));
            log(sourceIntegrity ? `Fingerprint recorded: ${sourceIntegrity.fileCount} file(s), sha256=${sourceIntegrity.sha256}` : 'Fingerprint not recorded');

            // ── parse: device ─────────────────────────────────────────────
            sendProgress(event, importId, { stage: 'parsing-device', current: 0, total: 1, label: 'Parsing device overview...' });
            // iOS: every surface comes from one pass over the extracted files.
            const ios = isIos ? GkPipe.parseIosSurfaces(extractedFiles, { detection: graykey }) : null;
            let deviceData;
            if (isIos) {
                deviceData = ios.device;
            } else {
                deviceData = buildDeviceOverview(scan, extractedFiles);
                if (isGrayKey) {
                    deviceData.extraction = Object.assign({}, deviceData.extraction, GkPipe.grayKeyExtraction(graykey));
                    if (!deviceData.device.serial && graykey.deviceId) deviceData.device.serial = graykey.deviceId;
                }
                deviceData.device.platform = 'android';
            }
            if (isGrayKey) {
                deviceData.source = {
                    tool: 'GrayKey',
                    sourcePath: graykey.sourcePath,
                    innerName: graykey.innerName,
                    zipPaths: (scan.zips || []).map(z => ({ name: z.name, path: z.path, size: z.size })),
                    bundleSize,
                };
            }
            await writeParsed(parsedDir, 'device', deviceData);
            log(`Parsed device: ${deviceData.device?.model || '(unknown)'}`);

            // ── parse: apps ───────────────────────────────────────────────
            sendProgress(event, importId, { stage: 'parsing-apps', current: 0, total: 1, label: 'Parsing installed apps...' });
            let appsData;
            if (isIos) {
                appsData = ios.apps;
            } else {
                appsData = parseAppsForBundle(scan);
                // No Cellebrite InstalledAppsList.txt (always the case for
                // GrayKey): the phone's own package list is the next best.
                if (!(appsData.apps || []).length) {
                    const px = extractedFiles.find(f => f.kind === 'packagesXml');
                    const pkgs = [];
                    for (const z of (scan.zips || [])) for (const p of (z.dataDataPackages || [])) pkgs.push(p);
                    const r = px ? GkPipe.appsFromPackagesXml(px.destPath, [...new Set(pkgs)], Parser) : null;
                    if (r && (r.apps || []).length) appsData = { apps: r.apps, extras: r.extras, errors: r.errors, source: 'packages.xml' };
                    else if (r) appsData.errors = (appsData.errors || []).concat(r.errors || []);
                }
            }
            const appsOut = { apps: appsData.apps, extras: appsData.extras, errors: appsData.errors };
            if (appsData.source) appsOut.source = appsData.source;
            await writeParsed(parsedDir, 'apps', appsOut);
            counts.apps = (appsData.apps?.length || 0) + (appsData.extras?.length || 0);
            log(`Parsed apps: ${appsData.apps?.length || 0} listed + ${appsData.extras?.length || 0} extra-on-disk`);

            if (isIos) {
                // ── iOS: contacts / calls / messages / accounts / wifi ─────
                sendProgress(event, importId, { stage: 'parsing-contacts', current: 0, total: 1, label: 'Parsing contacts...' });
                await writeParsed(parsedDir, 'contacts', ios.contacts);
                counts.contacts = ios.contacts.contacts.length;
                sendProgress(event, importId, { stage: 'parsing-calls', current: 0, total: 1, label: 'Parsing call log...' });
                await writeParsed(parsedDir, 'calls', ios.calls);
                counts.calls = ios.calls.calls.length;
                sendProgress(event, importId, { stage: 'parsing-sms', current: 0, total: 1, label: 'Parsing iMessage / SMS...' });
                await writeParsed(parsedDir, 'sms', ios.sms);
                counts.sms = ios.sms.messages.length;
                sendProgress(event, importId, { stage: 'parsing-accounts', current: 0, total: 1, label: 'Parsing accounts...' });
                await writeParsed(parsedDir, 'accounts', ios.accounts);
                counts.accounts = ios.accounts.accounts.length;
                sendProgress(event, importId, { stage: 'parsing-wifi', current: 0, total: 1, label: 'Parsing Wi-Fi networks...' });
                await writeParsed(parsedDir, 'wifi', ios.wifi);
                counts.wifi = ios.wifi.networks.length;
                await writeParsed(parsedDir, 'locations', ios.locations);
                counts.locations = ios.locations.points.length + ios.locations.visits.length;
                log(`Parsed iOS: contacts=${counts.contacts} calls=${counts.calls} messages=${counts.sms} accounts=${counts.accounts} wifi=${counts.wifi} locations=${ios.locations.points.length}+${ios.locations.visits.length} visits`);
            } else {
            // ── parse: contacts ───────────────────────────────────────────
            sendProgress(event, importId, { stage: 'parsing-contacts', current: 0, total: 1, label: 'Parsing contacts...' });
            const contactsFile = extractedFiles.find(f => f.kind === 'contacts2');
            let contactsData = { contacts: [], errors: ['no contacts2.db found'] };
            if (contactsFile) {
                const r = Parser.parseContactsDb(contactsFile.destPath);
                if (r.success) {
                    contactsData = { contacts: r.data, errors: [] };
                } else {
                    contactsData = { contacts: [], errors: r.errors || ['unknown parse error'] };
                    if (r.skipped) contactsData.skipped = r.skipped;
                }
            }
            await writeParsed(parsedDir, 'contacts', contactsData);
            counts.contacts = contactsData.contacts?.length || 0;
            log(`Parsed contacts: ${counts.contacts}`);

            // ── parse: calls ──────────────────────────────────────────────
            // Modern Android (12+) splits the call log into a standalone
            // calllog.db (same com.android.providers.contacts package).
            // Legacy AOSP kept the `calls` table inside contacts2.db, so we
            // fall back to it when calllog.db isn't present.
            sendProgress(event, importId, { stage: 'parsing-calls', current: 0, total: 1, label: 'Parsing call log...' });
            const callLogFile = extractedFiles.find(f => f.kind === 'calllog');
            const callsSource = callLogFile || contactsFile;
            let callsData = { calls: [], errors: ['no calllog.db or contacts2.db found'] };
            if (callsSource) {
                const r = Parser.parseCallLogDb(callsSource.destPath);
                if (r.success) {
                    callsData = { calls: r.data, errors: [] };
                } else {
                    callsData = { calls: [], errors: r.errors || ['unknown parse error'] };
                    if (r.skipped) callsData.skipped = r.skipped;
                }
                callsData.source = callLogFile ? 'calllog.db' : 'contacts2.db';
            }
            await writeParsed(parsedDir, 'calls', callsData);
            counts.calls = callsData.calls?.length || 0;
            log(`Parsed calls: ${counts.calls} (source=${callsData.source || 'none'})`);

            // ── parse: sms / mms / rcs ────────────────────────────────────
            // Merges classic AOSP (mmssms.db) + Google Messages (bugle_db).
            // Pixel/stock Android: bugle only. Carrier devices: often both — the
            // legacy mmssms.db carries pre-Messages history while bugle_db has
            // recent traffic incl. RCS. We surface BOTH and dedupe identical
            // (timestamp, address, body) triplets within ±1s.
            sendProgress(event, importId, { stage: 'parsing-sms', current: 0, total: 1, label: 'Parsing SMS / MMS / RCS...' });
            const smsFile   = extractedFiles.find(f => f.kind === 'mmssms');
            const bugleFile = extractedFiles.find(f => f.kind === 'bugle');
            const allMessages = [];
            const allThreads  = [];
            const smsErrors   = [];
            const smsSkipped  = [];
            const smsSources  = [];

            if (smsFile) {
                const r = Parser.parseMmsSmsDb(smsFile.destPath);
                if (r.success) {
                    for (const m of (r.data || [])) {
                        if (!m.source) m.source = 'mmssms.db';
                        allMessages.push(m);
                    }
                    for (const t of (r.threads || [])) allThreads.push({ ...t, source: 'mmssms.db' });
                    smsSources.push('mmssms.db');
                } else {
                    for (const e of (r.errors || [])) smsErrors.push(`mmssms.db: ${e}`);
                    if (r.skipped) for (const s of r.skipped) smsSkipped.push({ ...s, source: 'mmssms.db' });
                }
            }
            if (bugleFile) {
                const r = Parser.parseBugleDb(bugleFile.destPath);
                if (r.success) {
                    for (const m of (r.data || [])) allMessages.push(m);
                    for (const t of (r.threads || [])) allThreads.push({ ...t, source: 'bugle_db' });
                    smsSources.push('bugle_db');
                } else {
                    for (const e of (r.errors || [])) smsErrors.push(`bugle_db: ${e}`);
                    if (r.skipped) for (const s of r.skipped) smsSkipped.push({ ...s, source: 'bugle_db' });
                }
            }
            if (!smsFile && !bugleFile && !extractedFiles.some(f => f.kind === 'mmssms-ce')) {
                smsErrors.push('no mmssms.db or bugle_db found');
            }
            // Samsung (full file system): a second, different mmssms.db under
            // data/data. Merge it in; identical messages collapse below.
            const smsCeFile = extractedFiles.find(f => f.kind === 'mmssms-ce');
            let mergedCe = false;
            if (smsCeFile) {
                const r = Parser.parseMmsSmsDb(smsCeFile.destPath);
                if (r.success) {
                    r.sourceLabel = 'mmssms.db (ce)';
                    const merged = GkPipe.mergeSecondaryMessages({ messages: allMessages.filter(m => m.source === 'mmssms.db'), threads: allThreads.filter(t => t.source === 'mmssms.db') }, r, 'ce');
                    for (const m of merged.messages) allMessages.push(m);
                    for (const t of merged.threads) allThreads.push(t);
                    smsSources.push('mmssms.db (ce)');
                    mergedCe = true;
                } else {
                    for (const e of (r.errors || [])) smsErrors.push(`mmssms.db (ce): ${e}`);
                }
            }

            // Dedupe across sources: collapse identical (normalized address,
            // body, timestamp ±1s) when present in BOTH stores.
            let dedupedMessages = _cbDedupeMessages(allMessages);
            let finalThreads = allThreads;
            if (mergedCe) {
                // Prefer the user_de copy's row when both copies hold a message
                // (the dedupe keeps the first one it meets).
                const order = (m) => (m.source === 'bugle_db' ? 0 : m.source === 'mmssms.db' ? 1 : 2);
                dedupedMessages = _cbDedupeMessages(allMessages.slice().sort((a, b) => order(a) - order(b)));
                finalThreads = GkPipe.recountThreads(allThreads, dedupedMessages, (s) => /^mmssms\.db/.test(s));
            }

            // Instagram direct messages (direct.db): a separate app, so they
            // never collapse with SMS rows.
            try {
                const ig = AppData.parseInstagramFiles(extractedFiles);
                if (ig.found) {
                    for (const m of ig.messages) dedupedMessages.push(m);
                    for (const t of ig.threads) finalThreads.push(t);
                    for (const e of ig.errors) smsErrors.push(e);
                    if (ig.read) smsSources.push('direct.db (Instagram)');
                    log(`Parsed Instagram direct.db: ${ig.messages.length} message(s)`);
                }
            } catch (e) {
                smsErrors.push(`direct.db: ${e.message || String(e)}`);
            }

            // Re-sort newest first
            dedupedMessages.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            finalThreads.sort((a, b) => (b.latestTimestamp || 0) - (a.latestTimestamp || 0));

            const smsData = {
                messages: dedupedMessages,
                threads: finalThreads,
                sources: smsSources,
                errors: smsErrors,
            };
            if (smsSkipped.length) smsData.skipped = smsSkipped;
            await writeParsed(parsedDir, 'sms', smsData);
            counts.sms = smsData.messages.length;
            const rcsCount = smsData.messages.filter(m => m.kind === 'rcs').length;
            log(`Parsed sms: ${counts.sms} (${smsData.threads.length} threads, sources: ${smsSources.join('+') || 'none'}, rcs: ${rcsCount})`);

            // ── parse: accounts ───────────────────────────────────────────
            // Prefer accounts-ce, fall back to accounts-de.
            sendProgress(event, importId, { stage: 'parsing-accounts', current: 0, total: 1, label: 'Parsing accounts...' });
            const accountsFile =
                extractedFiles.find(f => f.kind === 'accounts-ce') ||
                extractedFiles.find(f => f.kind === 'accounts-de');
            let accountsData = { accounts: [], errors: ['no accounts db found'] };
            if (accountsFile) {
                const r = Parser.parseAccountsDb(accountsFile.destPath);
                if (r.success) {
                    accountsData = { accounts: r.data, errors: [], sourcePath: accountsFile.srcPath };
                } else {
                    accountsData = { accounts: [], errors: r.errors || ['unknown parse error'] };
                    if (r.skipped) accountsData.skipped = r.skipped;
                }
            }
            await writeParsed(parsedDir, 'accounts', accountsData);
            counts.accounts = accountsData.accounts?.length || 0;
            log(`Parsed accounts: ${counts.accounts}`);

            // ── parse: wifi ───────────────────────────────────────────────
            sendProgress(event, importId, { stage: 'parsing-wifi', current: 0, total: 1, label: 'Parsing Wi-Fi configurations...' });
            const wifiFile = extractedFiles.find(f => f.kind === 'wifi-store');
            let wifiData = { networks: [], errors: ['no WifiConfigStore.xml found'] };
            if (wifiFile) {
                try {
                    const text = fs.readFileSync(wifiFile.destPath, 'utf-8');
                    const r = Parser.parseWifiConfigStore(text);
                    if (r.success) {
                        wifiData = { networks: r.data, errors: [], sourcePath: wifiFile.srcPath };
                    } else {
                        wifiData = { networks: [], errors: r.errors || ['unknown parse error'] };
                    }
                } catch (e) {
                    wifiData = { networks: [], errors: ['read failed: ' + e.message] };
                }
            }
            await writeParsed(parsedDir, 'wifi', wifiData);
            counts.wifi = wifiData.networks?.length || 0;
            log(`Parsed wifi: ${counts.wifi}`);
            } // end Android surfaces

            // ── parse: app data (browser history / searches / bookmarks) ──
            sendProgress(event, importId, { stage: 'parsing-appdata', current: 0, total: 1, label: 'Parsing app data (browser history, searches, notes, device activity)...' });
            try {
                const appNames = {};
                for (const a of (appsData.apps || [])) {
                    const id = a && (a.packageName || a.bundleId);
                    const nm = a && (a.displayName || a.name);
                    if (id && nm && nm !== id) appNames[id] = nm;
                }
                const ad = AppData.parseAppData(extractedFiles, { appNames });
                await writeParsed(parsedDir, 'appdata', ad);
                counts.appdata = ad.records.length;
                log(`Parsed app data: ${counts.appdata} record(s) from ${ad.sources.length} database(s)${ad.errors.length ? `, ${ad.errors.length} error(s)` : ''}`);
            } catch (e) {
                errors.push({ stage: 'parsing-appdata', error: e.message || String(e) });
                log(`App data parse error: ${e.message}`);
            }

            // ── parse: app icons (launcher cache / bundle AppIcon files) ──
            try {
                const ic = AppIcons.parseAppIcons(extractedFiles, { shrink: _iconShrink });
                await writeParsed(parsedDir, 'appicons', ic);
                counts.appicons = Object.keys(ic.icons).length;
                log(`App icons: ${counts.appicons}${ic.errors.length ? `, ${ic.errors.length} note(s)` : ''}`);
            } catch (e) {
                errors.push({ stage: 'parsing-appicons', error: e.message || String(e) });
                log(`App icon read error: ${e.message}`);
            }

            // ── index: media (Phase 1.4 — additive, NO extraction) ────────
            sendProgress(event, importId, { stage: 'indexing-media', current: 0, total: 1, label: 'Indexing media...' });
            let mediaResult = { totalCount: 0, totalBytes: 0, byCategory: {}, byType: {}, items: [], errors: [] };
            try {
                const perZipHits = [];
                for (let zi = 0; zi < scan.zips.length; zi++) {
                    if (isCancelled(importId)) break;
                    const z = scan.zips[zi];
                    sendProgress(event, importId, { stage: 'indexing-media', current: zi, total: scan.zips.length, label: `Scanning media in ${z.name}...` });
                    const r = await Extractor.indexMediaInZip(z.path, { security: null });
                    if (r.success) {
                        perZipHits.push({ zipPath: z.path, items: r.items });
                    } else {
                        for (const e of (r.errors || [])) errors.push({ stage: 'indexing-media', zip: z.name, error: e });
                    }
                }
                mediaResult = await MediaIndexer.buildMediaIndex(perZipHits, {
                    parseExif: true,
                    isCancelled: () => isCancelled(importId),
                    onProgress: (p) => {
                        sendProgress(event, importId, { stage: 'indexing-media', current: p.current, total: p.total, label: `EXIF ${p.current}/${p.total}: ${p.label}` });
                    },
                });
                for (const e of (mediaResult.errors || [])) errors.push({ stage: 'indexing-media', ...e });
            } catch (e) {
                errors.push({ stage: 'indexing-media', error: e.message || String(e) });
                log(`Media index error: ${e.message}`);
            }
            if (isIos) {
                // Photos.sqlite: date taken, location, Recently Deleted / Hidden.
                const enriched = GkPipe.enrichMediaWithPhotos(mediaResult, ios.photos && ios.photos.data);
                if (enriched) log(`Photos library details added to ${enriched} media item(s)`);
                // Message attachments that are in the media index open from there.
                const linked = GkPipe.linkAttachmentsToMedia(ios.sms.messages, mediaResult);
                if (linked) {
                    await writeParsed(parsedDir, 'sms', ios.sms);
                    log(`Linked ${linked} message attachment(s) to media`);
                }
            }
            await writeParsed(parsedDir, 'media', mediaResult);
            counts.media = mediaResult.totalCount || 0;
            log(`Indexed media: ${counts.media} (${(mediaResult.totalBytes / (1024 * 1024)).toFixed(1)} MB across categories: ${Object.entries(mediaResult.byCategory || {}).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'})`);

            // ── manifest + done ───────────────────────────────────────────
            const manifest = writeManifest({
                status: 'completed',
                lastCompletedStage: 'done',
                importId,
                ufdxPath: importedUfdxPath,
                originalUfdxPath: ufdxPath || null,
                sourceTool,
                platform,
                sourceMode,
                caseNumber,
                evidenceTag,
                deviceLabel: deviceLabel || deviceData.device?.model || null,
                counts,
                errors,
                bundleSize,
                createdAt: new Date().toISOString(),
                scanSummary: {
                    zipCount: scan.zips.length,
                    ufdCount: scan.ufds.length,
                    targetSizeTotal: scan.targetSizeTotal,
                },
                extractedFiles: extractedFiles.map(f => ({ kind: f.kind, srcPath: f.srcPath, destPath: f.destPath, size: f.size })),
                extractedDir: path.resolve(extractedDir),
                sourceIntegrity,
                graykey,
            });

            sendProgress(event, importId, { stage: 'done', current: 1, total: 1, label: 'Import complete' });
            log(`Import completed: ${JSON.stringify(counts)}`);

            return {
                success: true,
                importId,
                caseNumber,
                caseId,
                caseRoot,
                extractedDir: path.resolve(extractedDir),
                sourceIntegrity,
                manifest,
                counts,
                errors,
                sourceTool,
                platform,
                graykey,
                phase: '1.2',
            };
        } catch (e) {
            errors.push({ stage: 'fatal', error: e.message, stack: e.stack });
            log(`FATAL: ${e.message}\n${e.stack}`);
            try {
                writeManifest({ status: 'failed', lastCompletedStage: 'unknown', importId, ufdxPath, sourceTool, sourceMode, caseNumber, evidenceTag, deviceLabel, counts, errors, graykey });
            } catch (_) {}
            return { success: false, error: e.message, importId };
        } finally {
            clearCancelled(importId);
        }

        // ── inner helpers ─────────────────────────────────────────────────
        function writeManifest(m) {
            try {
                _secureWriteJson(manifestPath, m);
            } catch (_) {}
            return m;
        }
    });

    // ── read-parsed: load parsed/{surface}.json ──────────────────────────
    ipcMain.handle('cellebrite-read-parsed', async (event, { caseNumber, importId, surface } = {}) => {
        try {
            const file = path.join(
                'cases', String(caseNumber), 'Cellebrite', String(importId),
                'parsed', `${surface}.json`
            );
            // Source Validation: where the databases this import read live.
            // Lets imports made before fingerprints existed still be opened.
            const ex = path.resolve('cases', String(caseNumber), 'Cellebrite', String(importId), 'extracted');
            const extractedDir = fs.existsSync(ex) ? ex : null;
            if (!fs.existsSync(file)) {
                return { success: true, data: null, exists: false, extractedDir };
            }
            const r = _secureReadJson(file);
            if (!r.ok) {
                return { success: false, error: r.error, locked: !!r.locked };
            }
            return { success: true, data: r.data, exists: true, extractedDir };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // ── delete-import: rm -r the importId folder ─────────────────────────
    ipcMain.handle('cellebrite-delete-import', async (event, { caseNumber, importId } = {}) => {
        try {
            if (!caseNumber || !importId) {
                return { success: false, error: 'caseNumber + importId required' };
            }
            const target = path.join('cases', String(caseNumber), 'Cellebrite', String(importId));
            if (!fs.existsSync(target)) {
                return { success: true, alreadyMissing: true };
            }
            // A GrayKey export unpacked onto another drive lives outside the
            // case folder. Remove it too — only if VIPER made it, and only the
            // exact <dir>/Cellebrite/<importId>/source folder it recorded.
            try {
                const mp = path.join(target, 'manifest.json');
                const m = fs.existsSync(mp) ? _secureReadJson(mp) : null;
                const gk = m && m.ok && m.data && m.data.graykey;
                const staged = gk && gk.stagedByViper && gk.stagedDir ? path.resolve(gk.stagedDir) : null;
                const inside = staged && !path.relative(path.resolve(target), staged).startsWith('..');
                const shapeOk = staged && path.basename(staged) === 'source'
                    && path.basename(path.dirname(staged)) === String(importId)
                    && path.basename(path.dirname(path.dirname(staged))) === 'Cellebrite';
                await _closeDumpReadersUnder([target, staged]);
                if (staged && !inside && shapeOk && fs.existsSync(staged)) {
                    rmrfSafe(staged);
                    try { fs.rmdirSync(path.dirname(staged)); } catch (_) {}
                }
            } catch (e) { console.warn('[Cellebrite] staged copy cleanup:', e && e.message); }
            await _closeDumpReadersUnder([target]);
            rmrfSafe(target);
            return { success: true };
        } catch (e) {
            console.error('[Cellebrite] delete-import error:', e);
            return { success: false, error: e.message };
        }
    });

    // ── cancel-import ────────────────────────────────────────────────────
    ipcMain.handle('cellebrite-cancel-import', async (event, { importId } = {}) => {
        setCancelled(importId, true);
        return { success: true };
    });

    // ── media-read: lazy fetch a single media entry's bytes ──────────────
    // Renderer passes {caseNumber, importId, mediaId}; we look up the item
    // in parsed/media.json, open its sourceZip, stream the entry bytes,
    // and return {buffer (base64), mime, size, filename}.
    //
    // NEVER add this to a public handler — caller must already have a valid
    // case path. ID lookup prevents arbitrary-entry reads.
    ipcMain.handle('cellebrite-media-read', async (event, { caseNumber, importId, mediaId } = {}) => {
        try {
            if (!caseNumber || !importId || !mediaId) {
                return { success: false, error: 'caseNumber + importId + mediaId required' };
            }
            const mediaJsonPath = path.join(
                'cases', String(caseNumber), 'Cellebrite', String(importId),
                'parsed', 'media.json'
            );
            if (!fs.existsSync(mediaJsonPath)) {
                return { success: false, error: 'media.json not found for this import' };
            }
            const r = _secureReadJson(mediaJsonPath);
            if (!r.ok) {
                return { success: false, error: r.error, locked: !!r.locked };
            }
            const idx = r.data;
            const item = (idx.items || []).find(x => x && x.id === mediaId);
            if (!item) {
                return { success: false, error: `media id not found: ${mediaId}` };
            }
            if (!item.sourceZip || !fs.existsSync(item.sourceZip)) {
                return { success: false, error: 'sourceZip missing on disk', sourceZip: item.sourceZip };
            }

            // Shared reader — see _withDumpReader. Never close it here.
            return await _withDumpReader(item.sourceZip, (reader) => {
                const buf = reader._zip
                    ? reader._zip.entryDataSync(item.rawEntryName)
                    : (function () {
                        const entries = reader.getEntries();
                        const found = entries.find(e => (e.entryName || e._name) === item.rawEntryName);
                        return found ? found.getData() : null;
                    })();
                if (!Buffer.isBuffer(buf)) {
                    return { success: false, error: 'entry read returned no buffer' };
                }
                return {
                    success: true,
                    mediaId,
                    filename: item.filename,
                    mime: item.mime,
                    size: buf.length,
                    buffer: buf.toString('base64'),
                };
            });
        } catch (e) {
            console.error('[Cellebrite] media-read error:', e);
            return { success: false, error: e.message || String(e) };
        }
    });

    // ── media-verify: check one picture/video against the phone dump ─────
    ipcMain.handle('cellebrite-media-verify', async (event, { caseNumber, importId, mediaId } = {}) => {
        try {
            const got = _loadMediaItem(caseNumber, importId, mediaId);
            if (!got.ok) return { success: false, error: got.error, locked: !!got.locked };
            const out = await _checkMediaItem(got.item);
            if (!out.ufd && !out.zipMissing) out.ufd = _grayKeyRecordFor(caseNumber, importId, got.item.sourceZip);
            if (out.zipSize != null) {
                const key = _dumpKey(got.item.sourceZip, { size: out.zipSize, mtimeMs: out.zipMtimeMs });
                out.dumpCheck = _publicJob(_dumpJobs.get(key) || _savedDumpCheck(caseNumber, importId, key));
            }
            return Object.assign({ success: true, mediaId }, out);
        } catch (e) {
            console.error('[Cellebrite] media-verify error:', e);
            return { success: false, error: e.message || String(e) };
        }
    });

    // ── dump-verify: whole-dump SHA-256 vs the one Cellebrite recorded ───
    // Polled by the renderer; {start:true} begins a check if none is running
    // or saved. The dump is found through the media item, never a raw path.
    ipcMain.handle('cellebrite-dump-verify', async (event, { caseNumber, importId, mediaId, start } = {}) => {
        try {
            const got = _loadMediaItem(caseNumber, importId, mediaId);
            if (!got.ok) return { success: false, error: got.error, locked: !!got.locked };
            const zip = got.item.sourceZip;
            if (!zip || !fs.existsSync(zip)) return { success: false, error: 'The phone dump is not on disk at its recorded location.' };
            const st = fs.statSync(zip);
            const key = _dumpKey(zip, st);
            let job = _dumpJobs.get(key);
            if (!job || job.state === 'error') {
                const saved = _savedDumpCheck(caseNumber, importId, key);
                if (saved) return { success: true, check: _publicJob(saved) };
                if (start) {
                    const ufd = _ufdRecordFor(zip) || _grayKeyRecordFor(caseNumber, importId, zip);
                    job = _startDumpJob(caseNumber, importId, zip, key, st.size, ufd && ufd.sha256);
                }
            }
            return { success: true, check: _publicJob(job) };
        } catch (e) {
            return { success: false, error: e.message || String(e) };
        }
    });

    // ── media-save: save an exact copy of one file out of the dump ───────
    ipcMain.handle('cellebrite-media-save', async (event, { caseNumber, importId, mediaId } = {}) => {
        try {
            const got = _loadMediaItem(caseNumber, importId, mediaId);
            if (!got.ok) return { success: false, error: got.error, locked: !!got.locked };
            const item = got.item;
            if (!item.sourceZip || !fs.existsSync(item.sourceZip)) return { success: false, error: 'The phone dump is not on disk at its recorded location.' };
            const safeName = String(item.filename || 'media').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
            const res = await dialog.showSaveDialog({ title: 'Save an exact copy of this file', defaultPath: safeName });
            if (res.canceled || !res.filePath) return { success: false, canceled: true };
            const { openZip } = require('../_shared/zip-reader');
            const reader = await openZip(item.sourceZip, { absoluteNames: true });
            try { await reader.extractEntryToFile(item.rawEntryName, res.filePath); }
            finally { try { reader.close(); } catch (_) {} }
            return { success: true, path: res.filePath, sha256: await _sha256File(res.filePath) };
        } catch (e) {
            return { success: false, error: e.message || String(e) };
        }
    });

    // ── copy-flagged-media: flagged files → the Evidence bundle folder ───
    // Items are looked up by id in the import's own index; the renderer
    // never supplies a path.
    ipcMain.handle('cellebrite-copy-flagged-media', async (event, opts = {}) => {
        try { return await copyFlaggedMedia(opts || {}); }
        catch (e) { return { success: false, error: e.message || String(e) }; }
    });

    // ── media-thumb: small JPEG preview (data URI) for the PDF report ────
    ipcMain.handle('cellebrite-media-thumb', async (event, { caseNumber, importId, mediaId } = {}) => {
        try {
            const got = _loadMediaItem(caseNumber, importId, mediaId);
            if (!got.ok) return { success: false, error: got.error, locked: !!got.locked };
            const item = got.item;
            if (!THUMB_MIME_RE.test(String(item.mime || ''))) return { success: false, error: 'No preview for this file type' };
            if ((Number(item.size) || 0) > THUMB_SRC_CAP) return { success: false, error: 'Too large to preview' };
            if (!item.sourceZip || !fs.existsSync(item.sourceZip)) return { success: false, error: 'The phone dump is not on disk at its recorded location.' };
            const buf = await _withDumpReader(item.sourceZip, async (reader) => {
                const stm = await reader.openStream(item.rawEntryName);
                if (!stm) return null;
                const parts = [];
                await new Promise((resolve, reject) => {
                    stm.on('data', (b) => parts.push(b));
                    stm.on('error', reject);
                    stm.on('end', resolve);
                });
                return Buffer.concat(parts);
            });
            const dataUri = buf ? _thumbDataUri(buf) : null;
            return dataUri ? { success: true, dataUri } : { success: false, error: 'Could not make a preview' };
        } catch (e) {
            return { success: false, error: e.message || String(e) };
        }
    });

    // ── media-exif: EXIF tags of one picture, read from the dump as stored ─
    // Reads at most MediaExif.READ_CAP bytes from the start of the entry.
    // Nothing is written; the item is looked up by id, never by path.
    ipcMain.handle('cellebrite-media-exif', async (event, { caseNumber, importId, mediaId } = {}) => {
        try {
            const got = _loadMediaItem(caseNumber, importId, mediaId);
            if (!got.ok) return { success: false, error: got.error, locked: !!got.locked };
            const item = got.item;
            const MediaExif = require('./media-exif');
            if (!MediaExif.canRead(item)) {
                return { success: true, state: 'not-parsed', reason: 'VIPER reads EXIF tags from pictures only. This file is not a picture type VIPER reads tags from.' };
            }
            if (!item.sourceZip || !fs.existsSync(item.sourceZip)) return { success: false, error: 'The phone dump is not on disk at its recorded location.' };
            const cap = MediaExif.READ_CAP;
            const size = Number(item.size) || 0;
            const buf = await _withDumpReader(item.sourceZip, async (reader) => {
                const stm = await reader.openStream(item.rawEntryName);
                if (!stm) return null;
                const parts = [];
                let n = 0;
                await new Promise((resolve, reject) => {
                    let done = false;
                    const finish = () => { if (!done) { done = true; resolve(); } };
                    stm.on('data', (b) => {
                        if (done) return;
                        parts.push(b); n += b.length;
                        if (n >= cap) { finish(); try { stm.destroy(); } catch (_) {} }
                    });
                    stm.on('error', (e) => { if (!done) { done = true; reject(e); } });
                    stm.on('end', finish);
                    stm.on('close', finish);
                });
                const all = Buffer.concat(parts);
                return all.length > cap ? all.subarray(0, cap) : all;
            });
            if (!buf) return { success: false, error: 'The file could not be opened inside the phone dump.' };
            const truncated = size ? buf.length < size : buf.length >= cap;
            const out = await MediaExif.readTags(buf, { truncated });
            return Object.assign({ success: true, mediaId }, out);
        } catch (e) {
            return { success: false, error: e.message || String(e) };
        }
    });
}

// ─── Internal helpers (used by import handler) ──────────────────────────

async function runScan(ufdxPath) {
    // Re-runs the scan logic the IPC handler does — extracted so the
    // import flow can call it without round-tripping through ipcMain.
    if (!ufdxPath || !fs.existsSync(ufdxPath)) {
        return { success: false, error: 'ufdx path does not exist' };
    }
    const parentDir = path.dirname(ufdxPath);
    const ufdxText = fs.readFileSync(ufdxPath, 'utf-8');
    const ufdx = Parser.parseUfdx(ufdxText);

    const fileSystems = [];
    const ufdFiles = [];
    const otherSiblings = [];
    for (const ent of readDirSafe(parentDir)) {
        const full = path.join(parentDir, ent.name);
        if (ent.isDirectory() && /^FileSystem\s+\d+$/i.test(ent.name)) {
            fileSystems.push({ name: ent.name, path: full });
        } else if (ent.isFile()) {
            const s = statSafe(full);
            if (ent.name.toLowerCase().endsWith('.ufd')) ufdFiles.push({ name: ent.name, path: full, size: s?.size || 0 });
            else otherSiblings.push({ name: ent.name, path: full, size: s?.size || 0 });
        }
    }
    for (const fsDir of fileSystems) {
        for (const ent of readDirSafe(fsDir.path)) {
            const full = path.join(fsDir.path, ent.name);
            if (!ent.isFile()) continue;
            const s = statSafe(full);
            if (ent.name.toLowerCase().endsWith('.ufd')) {
                ufdFiles.push({ name: ent.name, path: full, size: s?.size || 0, fileSystemName: fsDir.name });
            }
        }
    }
    const ufds = [];
    for (const u of ufdFiles) {
        try {
            const text = fs.readFileSync(u.path, 'utf-8');
            ufds.push({ name: u.name, path: u.path, size: u.size, fileSystemName: u.fileSystemName || null, parsed: Parser.parseUfd(text) });
        } catch (e) {
            ufds.push({ name: u.name, path: u.path, size: u.size, fileSystemName: u.fileSystemName || null, parsed: { success: false, errors: [e.message] } });
        }
    }
    const zips = [];
    for (const fsDir of fileSystems) {
        for (const ent of readDirSafe(fsDir.path)) {
            if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.zip')) continue;
            const full = path.join(fsDir.path, ent.name);
            const s = statSafe(full);
            const scan = await Extractor.scanZipTargets(full);
            zips.push({
                name: ent.name,
                path: full,
                size: s?.size || 0,
                fileSystemName: fsDir.name,
                entryCount: scan.entryCount,
                targets: scan.targets,
                dataDataPackages: scan.dataDataPackages,
                anyDataData: scan.anyDataData,
                errors: scan.errors,
            });
        }
    }
    const targetIndex = {};
    for (const z of zips) for (const t of z.targets) {
        if (!targetIndex[t.kind]) targetIndex[t.kind] = [];
        targetIndex[t.kind].push({ zip: z.name, path: t.path, size: t.size });
    }
    const bundleSize = sumBundleSize(ufdxPath);
    const targetSizeTotal = Object.values(targetIndex).flat().reduce((a, t) => a + (t.size || 0), 0);
    return { success: true, ufdxPath, parentDir, bundleSize, ufdx: ufdx.data || null, ufds, fileSystems, otherSiblings, zips, targetIndex, targetSizeTotal };
}

function buildDeviceOverview(scan, extractedFiles) {
    // Precedence for device-identity fields (highest wins):
    //   1. build.prop    (ground truth from the device itself)
    //   2. .ufd record   (Cellebrite's per-extraction device manifest)
    //   3. .ufdx record  (top-level evidence collection; often generic class)
    //
    // We layer in reverse order (ufdx → ufd → build.prop) and let each
    // layer overwrite the previous when it has a non-empty value.
    let device = {
        make: null, model: null, serial: null, imei: [], iccid: [],
        androidVersion: null, buildFingerprint: null, fbeStatus: 'unknown',
        securityPatch: null, chipset: null,
    };
    let extraction = {
        tool: null, version: null, date: null, examiner: null,
        caseNumber: null, evidenceNumber: null, type: null,
    };
    const _take = (cur, val) => {
        if (val === null || val === undefined) return cur;
        const s = (typeof val === 'string') ? val.trim() : val;
        if (s === '' || s === null || s === undefined) return cur;
        return s;
    };

    // Layer 1: ufdx
    if (scan.ufdx) {
        extraction.tool           = _take(extraction.tool,           scan.ufdx.toolName);
        extraction.version        = _take(extraction.version,        scan.ufdx.toolVersion);
        extraction.date           = _take(extraction.date,           scan.ufdx.extractionDate);
        extraction.examiner       = _take(extraction.examiner,       scan.ufdx.examinerName);
        extraction.caseNumber     = _take(extraction.caseNumber,     scan.ufdx.caseNumber);
        extraction.evidenceNumber = _take(extraction.evidenceNumber, scan.ufdx.evidenceNumber);
        if (scan.ufdx.deviceInfo) {
            const di = scan.ufdx.deviceInfo;
            device.make  = _take(device.make,  di.Vendor || di.Manufacturer);
            device.model = _take(device.model, di.Model);
        }
        if (Array.isArray(scan.ufdx.extractions) && scan.ufdx.extractions.length) {
            extraction.type = _take(extraction.type, scan.ufdx.extractions[0].transferType);
        }
    }
    // Layer 2: .ufd (overrides ufdx)
    for (const u of (scan.ufds || [])) {
        if (!u.parsed || !u.parsed.success) continue;
        const d = u.parsed.data || {};
        device.make             = _take(device.make,             d.make);
        device.model            = _take(device.model,            d.model);
        device.serial           = _take(device.serial,           d.serial);
        device.androidVersion   = _take(device.androidVersion,   d.androidVersion);
        device.buildFingerprint = _take(device.buildFingerprint, d.buildFingerprint);
        device.securityPatch    = _take(device.securityPatch,    d.securityPatch);
        device.chipset          = _take(device.chipset,          d.chipset);
        if (Array.isArray(d.imei))  for (const x of d.imei)  if (x && !device.imei.includes(x))  device.imei.push(x);
        if (Array.isArray(d.iccid)) for (const x of d.iccid) if (x && !device.iccid.includes(x)) device.iccid.push(x);
        extraction.type = _take(extraction.type, d.extractionType);
        extraction.date = _take(extraction.date, d.extractionDate);
        extraction.tool = _take(extraction.tool, d.acquisitionTool);
    }

    // Layer 3: build.prop (ground truth — highest precedence)
    // Newer Android splits the props: system/build.prop may hold only the
    // generic system image values, with the real model in vendor / odm /
    // product build.prop (ro.product.vendor.model etc.).
    const bpFile = (extractedFiles || []).find(f => f.kind === 'buildProp');
    let buildProp = null;
    const extraKeys = {};
    for (const kind of ['buildProp-vendor', 'buildProp-odm', 'buildProp-product']) {
        const f = (extractedFiles || []).find(x => x.kind === kind);
        if (!f) continue;
        try {
            const r = Parser.parseBuildProp(fs.readFileSync(f.destPath, 'utf-8'));
            if (r.success) for (const [k, v] of Object.entries(r.data.keys || {})) if (!(k in extraKeys)) extraKeys[k] = v;
        } catch (_) {}
    }
    const PROP_ALTS = {
        model:        ['ro.product.model', 'ro.product.vendor.model', 'ro.product.odm.model', 'ro.product.product.model', 'ro.product.system.model'],
        brand:        ['ro.product.brand', 'ro.product.vendor.brand', 'ro.product.odm.brand', 'ro.product.product.brand', 'ro.product.system.brand'],
        manufacturer: ['ro.product.manufacturer', 'ro.product.vendor.manufacturer', 'ro.product.odm.manufacturer', 'ro.product.product.manufacturer', 'ro.product.system.manufacturer'],
        release:      ['ro.build.version.release', 'ro.vendor.build.version.release', 'ro.odm.build.version.release', 'ro.product.build.version.release', 'ro.system.build.version.release'],
        fingerprint:  ['ro.build.fingerprint', 'ro.vendor.build.fingerprint', 'ro.odm.build.fingerprint', 'ro.product.build.fingerprint', 'ro.system.build.fingerprint'],
    };
    const fromParts = (keys, field) => {
        for (const name of PROP_ALTS[field]) {
            const v = keys[name] || extraKeys[name];
            if (v && String(v).trim()) return v;
        }
        return null;
    };
    if (bpFile || Object.keys(extraKeys).length) {
        try {
            const r = bpFile ? Parser.parseBuildProp(fs.readFileSync(bpFile.destPath, 'utf-8')) : null;
            if (!bpFile || r.success) {
                buildProp = r ? r.data : null;
                const k = (r && r.data.keys) || {};
                device.model            = _take(device.model,            fromParts(k, 'model'));
                device.make             = _take(device.make,             fromParts(k, 'brand') || fromParts(k, 'manufacturer'));
                device.serial           = _take(device.serial,           k['ro.serialno'] || k['ro.boot.serialno'] || extraKeys['ro.serialno']);
                device.androidVersion   = _take(device.androidVersion,   fromParts(k, 'release'));
                device.buildFingerprint = _take(device.buildFingerprint, fromParts(k, 'fingerprint'));
                device.securityPatch    = _take(device.securityPatch,    k['ro.build.version.security_patch'] || extraKeys['ro.vendor.build.security_patch']);
                if (r) device.fbeStatus = r.data.fbe;
            }
        } catch (_) {}
    }

    return {
        device,
        extraction,
        buildProp,
        source: {
            ufdxPath: scan.ufdxPath || null,
            bundleSize: scan.bundleSize || 0,
            zipPaths: (scan.zips || []).map(z => ({ name: z.name, path: z.path, size: z.size })),
        },
    };
}

function parseAppsForBundle(scan) {
    // Find InstalledAppsList.txt in any FileSystem NN/ — there's usually one.
    let appsText = '';
    for (const fsDir of (scan.fileSystems || [])) {
        const candidate = path.join(fsDir.path, 'InstalledAppsList.txt');
        if (fs.existsSync(candidate)) {
            try { appsText = fs.readFileSync(candidate, 'utf-8'); break; } catch (_) {}
        }
    }
    let result = { apps: [], extras: [], errors: [] };
    if (appsText) {
        const r = Parser.parseInstalledAppsList(appsText);
        if (r.success) result.apps = r.data;
        else result.errors.push(...r.errors);
    } else {
        result.errors.push('no InstalledAppsList.txt found');
    }
    // Aggregate /data/data/* packages across all zips
    const pkgSet = new Set();
    for (const z of (scan.zips || [])) for (const p of (z.dataDataPackages || [])) pkgSet.add(p);
    const cross = Parser.crossCheckAppsWithDataDir(result.apps, [...pkgSet]);
    return { apps: cross.apps, extras: cross.extras, errors: result.errors };
}

async function writeParsed(parsedDir, surface, data) {
    const file = path.join(parsedDir, `${surface}.json`);
    _secureWriteJson(file, data);
    return file;
}

function findFirstByExt(dir, ext) {
    const stack = [dir];
    while (stack.length) {
        const cur = stack.pop();
        for (const ent of readDirSafe(cur)) {
            const full = path.join(cur, ent.name);
            if (ent.isDirectory()) stack.push(full);
            else if (ent.isFile() && full.toLowerCase().endsWith(ext.toLowerCase())) return full;
        }
    }
    return null;
}

// ─── Flagged media → Evidence bundle ────────────────────────────────────
// Copies each flagged picture/video out of the phone dump into
// <cases>/<case>/Evidence/Cellebrite/<bundleId>/media/ so the evidence item
// carries the files themselves, not just a list. Streams to disk (a video
// can be gigabytes). With Field Security on, a file is encrypted in memory
// (there is no streaming encryption), so files above ENC_COPY_CAP are left
// out with a reason rather than written in plain text.
const ENC_COPY_CAP = 512 * 1024 * 1024;
const THUMB_SRC_CAP = 40 * 1024 * 1024;
const THUMB_MIME_RE = /^image\/(jpe?g|png|gif|webp|bmp)$/i;

/** App icon → ≤96 px PNG for display (keeps transparency). null when Electron cannot draw it. */
function _iconShrink(buf) {
    const { nativeImage } = require('electron');
    if (!nativeImage || !buf || !buf.length) return null;
    const img = nativeImage.createFromBuffer(buf);
    if (!img || img.isEmpty()) return null;
    const sz = img.getSize();
    return sz.width > 96 ? img.resize({ width: 96, quality: 'best' }).toPNG() : null;
}

function _thumbDataUri(buf) {
    try {
        const { nativeImage } = require('electron');
        if (!nativeImage || !buf || !buf.length) return null;
        const img = nativeImage.createFromBuffer(buf);
        if (!img || img.isEmpty()) return null;
        const sz = img.getSize();
        const small = sz.width > 360 ? img.resize({ width: 360, quality: 'good' }) : img;
        const jpg = small.toJPEG(72);
        return jpg && jpg.length ? 'data:image/jpeg;base64,' + jpg.toString('base64') : null;
    } catch (_) { return null; }
}

function _safeBundleSeg(s, max) {
    return String(s == null ? '' : s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, max);
}

async function copyFlaggedMedia({ caseNumber, importId, bundleId, mediaIds } = {}) {
    if (!caseNumber || !importId || !bundleId) return { success: false, error: 'caseNumber + importId + bundleId required' };
    const ids = Array.from(new Set((Array.isArray(mediaIds) ? mediaIds : []).map(String))).filter(Boolean);
    if (!ids.length) return { success: true, files: [], skipped: [], totalSize: 0 };

    const p = path.join(_importDir(caseNumber, importId), 'parsed', 'media.json');
    if (!fs.existsSync(p)) return { success: false, error: 'media.json not found for this import' };
    const r = _secureReadJson(p);
    if (!r.ok) return { success: false, error: r.error, locked: !!r.locked };
    const want = new Set(ids);
    const byId = new Map();
    for (const it of ((r.data && r.data.items) || [])) if (it && want.has(String(it.id))) byId.set(String(it.id), it);

    const caseSeg = _safeBundleSeg(caseNumber, 120);
    const mediaDir = path.join(_casesRoot(), caseSeg, 'Evidence', 'Cellebrite', _safeBundleSeg(bundleId, 80), 'media');
    const enc = _isSecActive();

    // Room for every file we intend to copy, plus a margin.
    let need = 0;
    for (const it of byId.values()) {
        if (enc && (Number(it.size) || 0) > ENC_COPY_CAP) continue;
        need += Number(it.size) || 0;
    }
    const free = freeSpaceFor(mediaDir);
    if (need && free < need + 200 * 1024 * 1024) {
        return { success: false, noSpace: true, need, free,
            error: `Not enough free space to copy the flagged files into the case folder (needs about ${Math.ceil(need / 1048576)} MB, ${Math.floor(free / 1048576)} MB free).` };
    }
    fs.mkdirSync(mediaDir, { recursive: true });

    const crypto = require('crypto');
    const { pipeline, Transform, Writable } = require('stream');
    const pipe = require('util').promisify(pipeline);
    const files = [], skipped = [];
    const usedNames = new Set();
    let totalSize = 0;

    for (const id of ids) {
        const item = byId.get(id);
        if (!item) { skipped.push({ mediaId: id, reason: 'Not in this import\'s media list' }); continue; }
        const label = item.filename || id;
        if (!item.sourceZip || !fs.existsSync(item.sourceZip)) {
            skipped.push({ mediaId: id, filename: label, reason: 'The phone dump was not on disk at its recorded location' });
            continue;
        }
        const size0 = Number(item.size) || 0;
        if (enc && size0 > ENC_COPY_CAP) {
            skipped.push({ mediaId: id, filename: label, reason: `Too large to encrypt (${Math.ceil(size0 / 1048576)} MB; Field Security limit ${ENC_COPY_CAP / 1048576} MB) — use 💾 Save copy on the card` });
            continue;
        }
        const wantThumb = THUMB_MIME_RE.test(String(item.mime || '')) && size0 <= THUMB_SRC_CAP;
        const tmp = path.join(mediaDir, `.part-${crypto.randomBytes(6).toString('hex')}`);
        try {
            const out = await _withDumpReader(item.sourceZip, async (reader) => {
                const stm = await reader.openStream(item.rawEntryName);
                if (!stm) throw new Error('not found in the phone dump');
                const h = crypto.createHash('sha256');
                let size = 0;
                const keep = (enc || wantThumb) ? [] : null;
                const tap = new Transform({
                    transform(chunk, _e, cb) { h.update(chunk); size += chunk.length; if (keep) keep.push(chunk); cb(null, chunk); },
                });
                // Encrypted: hold the bytes in memory only; nothing plain hits the disk.
                const sink = enc
                    ? new Writable({ write(_c, _e, cb) { cb(); } })
                    : fs.createWriteStream(tmp);
                await pipe(stm, tap, sink);
                return { sha256: h.digest('hex'), size, buf: keep ? Buffer.concat(keep) : null };
            });
            const ext = path.extname(item.filename || item.rawEntryName || '');
            const stem = _safeBundleSeg(path.basename(item.filename || item.rawEntryName || 'media', ext), 80) || 'media';
            let name = `${out.sha256.slice(0, 12)}__${stem}${_safeBundleSeg(ext, 12)}`;
            for (let n = 2; usedNames.has(name.toLowerCase()); n++) name = `${out.sha256.slice(0, 12)}__${stem}_${n}${_safeBundleSeg(ext, 12)}`;
            usedNames.add(name.toLowerCase());
            const dest = path.join(mediaDir, name);
            if (enc) fs.writeFileSync(dest, _security.encryptBuffer(out.buf));
            else fs.renameSync(tmp, dest);
            const thumb = wantThumb && out.buf ? _thumbDataUri(out.buf) : null;
            totalSize += out.size;
            files.push({ mediaId: id, name, relPath: 'media/' + name, path: dest, size: out.size,
                sha256: out.sha256, encrypted: enc, mime: item.mime || 'application/octet-stream', thumb });
        } catch (e) {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
            const msg = (e && e.message) || String(e);
            skipped.push({ mediaId: id, filename: label,
                reason: /crc/i.test(msg) ? 'Could not be copied cleanly — the bytes do not match the dump\'s own CRC (check it with 🔍 on the card)'
                    : /ENOSPC/i.test(msg) ? 'The disk filled up while copying' : 'Could not be copied (' + msg + ')' });
        }
    }
    return { success: true, files, skipped, totalSize, encrypted: enc, mediaDir };
}

module.exports = {
    registerIpc,
    setSecurityManager,
    setSourceFingerprint,
    setCasesDirGetter,
    copyFlaggedMedia,
    _internals: { _cellebriteFingerprint, _crc32, _checkMediaItem, _rawEntryStream, _withDumpReader, _closeDumpReaders, _dumpReaders, DUMP_READER_IDLE_MS, _ufdRecordFor, _grayKeyRecordFor, _loadMediaItem, _mediaIndexCache, genImportId, sumBundleSize, isCancelled, setCancelled, clearCancelled, runScan, buildDeviceOverview, parseAppsForBundle, freeSpaceFor, inspectPhoneSource, rmrfSafe, _cbDedupeMessages, _cbNormAddr, _secureWriteJson, _secureReadJson, setSecurityManager },
};
