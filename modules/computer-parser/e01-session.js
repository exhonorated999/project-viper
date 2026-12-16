/**
 * Computer Parser — one open image + its index (used inside the E01 worker).
 *
 *   const s = new Session({ imagePath, dbPath, Database, fs, openImage });
 *   await s.build({ rebuild, onProgress, onVolume, shouldCancel })
 *   await s.hash({ rebuild, onProgress, shouldCancel })
 *   s.summary(libStamp) / s.list(parentId, opts) / s.tree(parentId) / s.file(id) / s.read(id, off, len)
 *   await s.derive({ lib, onProgress, shouldCancel })   hash match results, NSRL known, media list
 *   s.mediaList(opts) / await s.mediaInfo(id)
 *   s.contentsSummary() / s.contentsList(opts)          "What's on this drive" (contents.js)
 *   await s.summaryAsync / contentsSummaryAsync / contentsListAsync / mediaListAsync
 *       the same answers, with whole-index passes paused between id ranges (the worker uses these, so
 *       a drive with millions of entries never holds the worker for more than a moment)
 *   await s.exportTo(id, destPath, { shouldCancel })
 *   await s.artifacts({ reread, imageId, imageName, onProgress, shouldCancel })   Windows artifacts (artifacts.js)
 *   s.artifactsSummary() / s.artifactsList(opts) / s.artifactsGet(rids) / s.artifactsLookup(value) / s.artifactSecret(rid)
 *   s.close()
 *
 * The index (SQLite) lives in the case folder; the image is opened read-only
 * and only when content is needed, so browsing works even when the drive
 * that holds the image is not connected.
 *
 * Hash states written per file (hash_state):
 *   complete   all content was read (allocated, or deleted but fully readable)
 *   recovered  deleted entry whose clusters are not in use by other files —
 *              the hash is of the bytes there now; they may still have been overwritten
 *   partial    only part of the content could be read — partial, not comparable
 *   none       no content to read (clusters now used by another file)
 *   encrypted  encrypted by the file system (EFS) — not hashed
 *   error      reading stopped with an error
 * Signature (sig) and whether the extension fits it (sig_match) are facts.
 * sig_match is only set for complete content; recovered/partial → NULL (not comparable).
 */
'use strict';

const crypto = require('crypto');
const idx = require('./e01-index');
const fileSig = require('./file-sig');
const contents = require('./contents');

const PIECE = 4 * 1024 * 1024;
const READ_MAX = 4 * 1024 * 1024;
const YIELD_MS = 30;
const EXIF_HEAD = 256 * 1024;            // bytes read per picture while building the media list
const EXIF_FULL = 4 * 1024 * 1024;       // bytes read when one picture is opened
const PDF_MAX = 200 * 1024 * 1024;       // largest PDF opened in the in-app viewer
const PDF_PX = 4000;                     // longest side of one drawn page
const yieldNow = () => new Promise((r) => setImmediate(r));
const err = (code, msg) => Object.assign(new Error(msg), { code });
let _exif = null;
const exifMod = () => (_exif || (_exif = require('../cellebrite/media-exif')));

const PICTURE_SIGS = new Set(['JPEG image', 'PNG image', 'GIF image', 'BMP image', 'TIFF image', 'WebP image', 'HEIC/HEIF image']);
/** Picture / video by signature (the first bytes), with the audio-only extensions of shared containers left out. */
function mediaType(sig, ext) {
    if (!sig) return null;
    if (PICTURE_SIGS.has(sig)) return 'picture';
    const x = String(ext || '').toLowerCase();
    switch (sig) {
        case 'AVI video': case 'QuickTime video': return 'video';
        case 'MP4 media': return ['m4a', 'm4b', 'm4p', 'aac'].includes(x) ? null : 'video';
        case 'Matroska/WebM video': return x === 'mka' ? null : 'video';
        case 'Windows Media file': return x === 'wma' ? null : 'video';
        case 'Ogg media': return x === 'ogv' ? 'video' : null;
        default: return null;
    }
}
const MEDIA_SIG_LIST = [...PICTURE_SIGS, 'AVI video', 'QuickTime video', 'MP4 media', 'Matroska/WebM video', 'Windows Media file', 'Ogg media'];
// Windows thumbnail / icon caches, found by name (listed only; their contents are not read in this version).
const CACHE_WHERE = `is_dir = 0 AND is_stream = 0 AND is_virtual = 0 AND (name_lc LIKE 'thumbcache\\_%.db' ESCAPE '\\'
    OR name_lc = 'thumbs.db' OR name_lc LIKE 'ehthumbs%.db' OR name_lc LIKE 'iconcache%.db')`;

const DERIVED_SCHEMA = `
CREATE TABLE IF NOT EXISTS hs_sets (set_id INTEGER PRIMARY KEY, kind TEXT, name TEXT, version TEXT, category TEXT,
  imported_at TEXT, count INTEGER, source_name TEXT, source_sha256 TEXT);
CREATE TABLE IF NOT EXISTS hs_hit (entry_id INTEGER NOT NULL, set_id INTEGER NOT NULL, algos TEXT, categories TEXT, media_ids TEXT,
  PRIMARY KEY (entry_id, set_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS hs_nsrl (entry_id INTEGER PRIMARY KEY, algos TEXT);
CREATE TABLE IF NOT EXISTS media (entry_id INTEGER PRIMARY KEY, type TEXT NOT NULL, exif_state TEXT,
  make TEXT, model TEXT, taken_raw TEXT, gps_lat REAL, gps_lon REAL, gps_raw TEXT);
`;
// Windows artifacts (artifacts.js), kept as read. Key material is kept apart and only read on a logged reveal.
const ART_SCHEMA = `
CREATE TABLE IF NOT EXISTS art_records (rid TEXT PRIMARY KEY, seq INTEGER NOT NULL, kind TEXT NOT NULL, vol INTEGER, cat TEXT,
  title TEXT, sort_ms REAL, json TEXT NOT NULL, search TEXT);
CREATE INDEX IF NOT EXISTS ix_art_kind ON art_records (kind, cat, seq);
CREATE TABLE IF NOT EXISTS art_secrets (rid TEXT PRIMARY KEY, text TEXT NOT NULL);
`;
const ART_CHILDREN = 20000;              // most entries listed from one folder while reading artifacts
let _art = null;
const artMod = () => (_art || (_art = require('./artifacts')));
// Made one at a time (a few seconds each on millions of entries), with a pause between.
const DERIVED_INDEXES = [
    'CREATE INDEX IF NOT EXISTS ix_sha1 ON entries (sha1) WHERE sha1 IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS ix_md5 ON entries (md5) WHERE md5 IS NOT NULL',
    'CREATE INDEX IF NOT EXISTS ix_sig ON entries (sig) WHERE sig IS NOT NULL',
];
// Whole-index counts are kept per state of these meta values (see Session._memo).
const MEMO_VERSION = 1;
const MEMO_KEYS = ['state', 'finishedAt', 'hashState', 'hashStartedAt', 'hashFinishedAt', 'deriveState', 'comparedAt'];
const J = (s, d) => { if (s == null) return d; try { return JSON.parse(s); } catch (_) { return d; } };

/**
 * Add up one-row counts over entry id ranges, pausing (yield) between ranges. Each query takes the range
 * as its first two parameters (low exclusive, high inclusive). Returns { field: total } for `fields`.
 */
function* rangeSums(db, sqls, fields) {
    const st = sqls.map((q) => db.prepare(q));
    const out = {};
    for (const f of fields) out[f] = 0;
    const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
    for (let a = 0; a < maxId; a += contents.SPAN) {
        for (const s of st) {
            const r = s.get(a, a + contents.SPAN);
            if (r) for (const f of Object.keys(r)) out[f] = (out[f] || 0) + (r[f] || 0);
        }
        yield { done: Math.min(maxId, a + contents.SPAN), total: maxId };
    }
    return out;
}

/** The few EXIF values kept in the media list (as stored; GPS decimal is worked out by VIPER). */
function exifBrief(t) {
    const out = { state: t.state, make: null, model: null, takenRaw: null, gpsLat: null, gpsLon: null, gpsRaw: null };
    const g = (id) => (t.groups || []).find((x) => x.id === id);
    const tag = (grp, name) => { const x = grp && grp.tags.find((p) => p[0] === name); return x ? x[1] : null; };
    const ifd0 = g('ifd0'), ex = g('exif'), gps = g('gps');
    out.make = tag(ifd0, 'Make'); out.model = tag(ifd0, 'Model');
    out.takenRaw = tag(ex, 'DateTimeOriginal');
    if (gps && gps.tags.some((p) => /^GPSLatitude|^GPSLongitude/.test(p[0]))) {
        out.gpsRaw = JSON.stringify(gps.tags.filter((p) => /^GPS(Latitude|Longitude|Altitude)(Ref)?$/.test(p[0])));
    }
    if (t.gps) { out.gpsLat = t.gps.lat; out.gpsLon = t.gps.lon; }
    return out;
}

class Session {
    constructor(o) {
        this.imagePath = o.imagePath;
        this.dbPath = o.dbPath;
        this.Database = o.Database;
        this.fs = o.fs || require('fs');
        this.openImage = o.openImage;
        this.progressMs = o.progressMs == null ? 250 : o.progressMs;
        this.busy = 0;
        this.img = null;
        this.db = null;
        this._reader = null;
        this._openDb();
    }

    _openDb() {
        this.db = new this.Database(this.dbPath);
        try { this.db.pragma('journal_mode = WAL'); this.db.pragma('synchronous = NORMAL'); this.db.pragma('cache_size = -65536'); } catch (_) {}
        // An index made before the list columns (cat / noise / trash / fit) is brought up to date once.
        try { contents.upgrade(this.db); } catch (_) {}
        this._memos = new Map();
        this._memoRuns = new Map();
        this._listHints = new Map();
    }

    get src() {
        if (!this.img) {
            try { this.img = this.openImage(this.imagePath); }
            catch (e) { throw err('IMAGE_UNAVAILABLE', 'The image files could not be opened: ' + ((e && e.message) || e)); }
        }
        return this.img;
    }
    get reader() {
        if (!this._reader) this._reader = new idx.ImageReader(this.src, this.db);
        return this._reader;
    }

    metaValue(k) {
        try { const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; }
        catch (_) { return null; }     // no index yet
    }
    setMeta(k, v) { this.db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, v == null ? null : String(v)); }
    state() { return { state: this.metaValue('state'), version: this.metaValue('version') }; }
    isReady() { const s = this.state(); return s.state === 'ready' && s.version === String(idx.INDEX_VERSION); }

    /** Close and delete the index files, then start an empty one. */
    _reset() {
        try { this.db.close(); } catch (_) {}
        for (const f of [this.dbPath, this.dbPath + '-wal', this.dbPath + '-shm']) {
            try { if (this.fs.existsSync(f)) this.fs.unlinkSync(f); } catch (e) { throw err('INDEX_LOCKED', 'The old index could not be removed: ' + e.message); }
        }
        this._reader = null;
        this._openDb();
    }

    _pacer(onProgress) {
        let last = 0, lastYield = Date.now();
        const ms = this.progressMs;
        return {
            progress: (p, force) => {
                const now = Date.now();
                if (onProgress && (force || now - last >= ms)) { last = now; try { onProgress(p); } catch (_) {} }
            },
            maybeYield: async () => {
                const now = Date.now();
                if (now - lastYield >= YIELD_MS) { lastYield = now; await yieldNow(); lastYield = Date.now(); }
            },
        };
    }

    /**
     * Build the file list. Already built (same index version) and not
     * rebuild → { already: true, summary }. A stopped or failed earlier build
     * is thrown away and started again from zero.
     */
    async build(o) {
        const opt = o || {};
        if (this.isReady() && !opt.rebuild) return { already: true, summary: idx.summary(this.db) };
        if (this.state().state || opt.rebuild) this._reset();
        const pace = this._pacer(opt.onProgress);
        const src = this.src;
        this.busy++;
        try {
            const summary = await idx.buildIndex(this.db, src, {
                shouldCancel: opt.shouldCancel,
                tick: async (p) => { pace.progress(p); await pace.maybeYield(); },
                onVolume: async (vol) => { if (opt.onVolume) try { opt.onVolume(vol); } catch (_) {} await yieldNow(); },
            });
            this._reader = null;
            return { already: false, summary };
        } catch (e) {
            try { this.setMeta('state', e && e.code === 'CANCELLED' ? 'stopped' : 'failed'); this.setMeta('endedAt', new Date().toISOString()); } catch (_) {}
            throw e;
        } finally { this.busy--; }
    }

    _hashOne(r, onBytes, shouldCancel, pace) {
        const readable = r.readable || 'all';
        const base = { id: r.id, md5: null, sha1: null, sig: null, sigMatch: null };
        if (readable === 'none' || readable === 'encrypted') return Promise.resolve(Object.assign(base, { state: readable }));
        const reader = this.reader;
        const m5 = crypto.createHash('md5'), s1 = crypto.createHash('sha1');
        let head = null;
        return (async () => {
            try {
                for (let off = 0; off < r.size; off += PIECE) {
                    const want = Math.min(PIECE, r.size - off);
                    const b = reader.read(r.id, off, want);
                    if (b.length !== want) throw err('SHORT_READ', 'Read ' + b.length + ' of ' + want + ' bytes.');
                    if (!head) head = b.subarray(0, 64);
                    m5.update(b); s1.update(b);
                    onBytes(b.length);
                    if (want === PIECE) { await pace.maybeYield(); if (shouldCancel && shouldCancel()) throw err('CANCELLED', 'Stopped by the user.'); }
                }
            } catch (e) {
                if (e && e.code === 'CANCELLED') throw e;
                return Object.assign(base, { state: 'error' });
            }
            const d = head ? fileSig.detect(head) : null;
            // Extension vs signature is only compared when the content was read as it was (complete).
            // For recovered/partial content the bytes there may belong to something else: not comparable.
            const fits = readable === 'all' && (d || head) ? fileSig.extensionFits(r.ext, d, r.size) : null;
            return Object.assign(base, {
                md5: m5.digest('hex'), sha1: s1.digest('hex'),
                state: readable === 'all' ? 'complete' : readable === 'partial' ? 'partial' : 'recovered',
                sig: d ? d.sig : null, sigMatch: fits == null ? null : (fits ? 1 : 0),
            });
        })();
    }

    /**
     * MD5 + SHA-1 + signature for every file and stream (not folders or the
     * virtual Unallocated pieces). Files hashed before are kept unless
     * rebuild, so a stopped run carries on where it stopped.
     */
    async hash(o) {
        const opt = o || {};
        if (!this.isReady()) throw err('NOT_INDEXED', 'Build the file list first.');
        const db = this.db;
        const pace = this._pacer(opt.onProgress);
        this.busy++;
        try {
            if (opt.rebuild) {
                await this._clearHashes(pace);
                this._clearDerived();
            }
            const where = 'is_dir = 0 AND is_virtual = 0 AND hash_state IS NULL';
            const tot = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM entries WHERE ${where}`).get();
            await yieldNow();
            const already = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE is_dir = 0 AND is_virtual = 0 AND hash_state IS NOT NULL').get().n;
            this.setMeta('hashState', 'running');
            this.setMeta('hashStartedAt', new Date().toISOString());
            // The kind can now also come from the signature (files with no or an unknown extension) and the
            // content check (fit) from the first bytes: both kept as columns for "What's on this drive".
            const upd = db.prepare('UPDATE entries SET md5 = ?, sha1 = ?, hash_state = ?, sig = ?, sig_match = ?, fit = ?, cat = COALESCE(?, cat) WHERE id = ?');
            const write = db.transaction((rows) => { for (const x of rows) upd.run(x.md5, x.sha1, x.state, x.sig, x.sigMatch, x.fit, x.cat, x.id); });
            // Set-aside records (random data in free space, see contents.js) are hashed last.
            const page = db.prepare(`SELECT id, size, readable, ext, is_stream FROM entries WHERE id > ? AND ${where} AND noise = ? ORDER BY id LIMIT 500`);
            const counts = { complete: 0, recovered: 0, partial: 0, none: 0, encrypted: 0, error: 0 };
            let pending = [], files = 0, bytes = 0, mismatches = 0;
            const flush = () => { if (pending.length) { write(pending); pending = []; } };
            const prog = (force) => pace.progress({ phase: 'hash', files, filesTotal: tot.n, bytes, bytesTotal: tot.b, alreadyHashed: already }, force);
            try {
                for (const noise of [0, 1]) {
                    let lastId = 0;
                    for (;;) {
                        flush();
                        const rows = page.all(lastId, noise);
                        if (!rows.length) break;
                        for (const r of rows) {
                            if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.');
                            lastId = r.id;
                            const b0 = bytes;
                            const res = await this._hashOne(r, (n) => { bytes += n; prog(false); }, opt.shouldCancel, pace);
                            bytes = b0 + r.size;
                            res.fit = contents.fitOf(r.ext, res.sig, r.size, res.state);
                            res.cat = r.is_stream ? null : contents.catOf(r.ext, res.sig);
                            pending.push(res);
                            counts[res.state] = (counts[res.state] || 0) + 1;
                            if (res.sigMatch === 0) mismatches++;
                            files++;
                            if (pending.length >= 200) flush();
                            prog(false);
                            await pace.maybeYield();
                        }
                    }
                }
            } catch (e) {
                flush();
                this.setMeta('hashState', e && e.code === 'CANCELLED' ? 'stopped' : 'failed');
                e.hashed = { files, bytes, counts, mismatches };
                throw e;
            }
            flush();
            prog(true);
            this.setMeta('hashState', 'done');
            this.setMeta('hashFinishedAt', new Date().toISOString());
            return { files, bytes, filesTotal: tot.n, bytesTotal: tot.b, alreadyHashed: already, counts, mismatches };
        } finally { this.busy--; }
    }

    /** Forget every hash (rebuild), a range of ids at a time so the worker keeps answering. */
    async _clearHashes(pace) {
        const db = this.db;
        const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
        const sigRows = db.prepare(`SELECT id, ext FROM entries WHERE id > ? AND id <= ? AND sig IS NOT NULL AND ${idx.FILES_WHERE}`);
        const setCat = db.prepare('UPDATE entries SET cat = ? WHERE id = ?');
        const clear = db.prepare(`UPDATE entries SET md5 = NULL, sha1 = NULL, hash_state = NULL, sig = NULL, sig_match = NULL, fit = NULL
            WHERE id > ? AND id <= ? AND (hash_state IS NOT NULL OR sig IS NOT NULL OR md5 IS NOT NULL OR sha1 IS NOT NULL)`);
        const step = db.transaction((a, b) => {
            for (const r of sigRows.all(a, b)) setCat.run(contents.catOf(r.ext, null), r.id);
            clear.run(a, b);
        });
        for (let a = 0; a < maxId; a += 20000) {
            step(a, a + 20000);
            pace.progress({ phase: 'hash', files: 0, filesTotal: 0, bytes: 0, bytesTotal: 0, clearing: true });
            await yieldNow();
        }
    }

    /**
     * Counts that need a pass over every entry, worked out once per state of the index and kept (in memory
     * and in the index's cache table, so reopening a case is quick). While a job is running the answer is
     * reused for a while (at least 2 s, or 10× what it took, at most a minute) so polling never holds the
     * worker for long. `gen` is a generator function (a stepped pass, see contents.SPAN): _memo runs it
     * straight through; _memoAsync pauses between steps so other requests are answered meanwhile.
     */
    _memoKey() { return JSON.stringify([MEMO_VERSION].concat(MEMO_KEYS.map((k) => this.metaValue(k)))); }
    _memoHit(name, key) {
        const mem = this._memos.get(name);
        if (!this.busy) {
            if (mem && mem.key === key) return mem;
            const saved = this._cacheGet(name);
            if (saved && saved.key === key) { const m = { key, value: saved.value }; this._memos.set(name, m); return m; }
            return null;
        }
        if (mem && mem.at && Date.now() - mem.at < Math.min(60000, Math.max(2000, 10 * mem.cost))) return mem;
        return null;
    }
    _memoStore(name, key, value, t0, wasBusy) {
        if (!wasBusy && !this.busy && this._memoKey() === key) {
            this._memos.set(name, { key, value });
            if (this.metaValue('state') === 'ready') this._cachePut(name, { key, value });
        } else {
            const end = Date.now();
            this._memos.set(name, { key: null, value, at: end, cost: end - t0 });
        }
    }
    _memo(name, gen) {
        const key = this._memoKey();
        const hit = this._memoHit(name, key);
        if (hit) return hit.value;
        const t0 = Date.now(), wasBusy = !!this.busy;
        const value = contents.drain(gen());
        this._memoStore(name, key, value, t0, wasBusy);
        return value;
    }
    _memoAsync(name, gen) {
        const key = this._memoKey();
        const hit = this._memoHit(name, key);
        if (hit) return Promise.resolve(hit.value);
        const run = name + '\u0000' + key + (this.busy ? '\u0000busy' : '');
        if (this._memoRuns.has(run)) return this._memoRuns.get(run);     // the same pass is already under way
        const t0 = Date.now(), wasBusy = !!this.busy;
        const p = (async () => {
            try {
                const it = gen();
                for (let s = it.next(); ; s = it.next()) {
                    if (s.done) { this._memoStore(name, key, s.value, t0, wasBusy); return s.value; }
                    await yieldNow();
                    if (!this.db) throw err('CLOSED', 'The image was closed.');
                }
            } finally { this._memoRuns.delete(run); }
        })();
        this._memoRuns.set(run, p);
        return p;
    }
    _cacheGet(name) {
        try { return J(this.db.prepare('SELECT v FROM cache WHERE k = ?').pluck().get(name), null); } catch (_) { return null; }
    }
    _cachePut(name, v) {
        try {
            this.db.exec('CREATE TABLE IF NOT EXISTS cache (k TEXT PRIMARY KEY, v TEXT)');
            this.db.prepare('INSERT OR REPLACE INTO cache (k, v) VALUES (?, ?)').run(name, JSON.stringify(v));
        } catch (_) { /* a cache only */ }
    }

    _hashSteps() {
        return rangeSums(this.db, [`SELECT COUNT(*) AS files, SUM(hash_state IS NOT NULL) AS done,
                SUM(hash_state = 'complete') AS complete, SUM(hash_state = 'recovered') AS recovered, SUM(hash_state = 'partial') AS partial,
                SUM(hash_state = 'none') AS none, SUM(hash_state = 'encrypted') AS encrypted, SUM(hash_state = 'error') AS error,
                SUM(sig_match = 0) AS mismatches FROM entries NOT INDEXED WHERE id > ? AND id <= ? AND is_dir = 0 AND is_virtual = 0`],
            ['files', 'done', 'complete', 'recovered', 'partial', 'none', 'encrypted', 'error', 'mismatches']);
    }
    _summaryWith(libStamp, hashes, media) {
        // A partition still being read is counted row by row: reuse that count for a while (as _memo does).
        const countVol = (vol, fn) => {
            const key = this._memoKey() + '|' + this.db.prepare('SELECT MAX(id) FROM entries').pluck().get();
            const m = (this._volCounts || (this._volCounts = new Map())).get(vol);
            const now = Date.now();
            if (m && (this.busy ? now - m.at < Math.min(60000, Math.max(2000, 10 * m.cost)) : m.key === key && !m.busy)) return m.v;
            const v = fn(), end = Date.now();
            this._volCounts.set(vol, { v, key, at: end, cost: end - now, busy: !!this.busy });
            return v;
        };
        const s = idx.summary(this.db, { countVol });
        s.hashes = Object.assign({}, hashes);
        s.hashes.state = this.metaValue('hashState');
        s.upToDate = this.state().version === String(idx.INDEX_VERSION);
        s.media = this._mediaSummaryWith(libStamp, media);
        return s;
    }
    summary(libStamp) {
        if (!this.state().state) return null;
        const media = this._hasDerived() ? this._memo('media', () => this._mediaSteps()) : null;
        return this._summaryWith(libStamp, this._memo('hashes', () => this._hashSteps()), media);
    }
    /** As summary(), pausing between steps of the whole-index counts (used by the worker). */
    async summaryAsync(libStamp) {
        if (!this.state().state) return null;
        const hashes = await this._memoAsync('hashes', () => this._hashSteps());
        const media = this._hasDerived() ? await this._memoAsync('media', () => this._mediaSteps()) : null;
        return this._summaryWith(libStamp, hashes, media);
    }
    /**
     * "What's on this drive": files grouped into plain-language kinds (see contents.js).
     * Kept per state of the index (see _memo).
     */
    contentsSummary() {
        if (!this.state().state) return null;
        const value = Object.assign({}, this._memo('contents', () => contents.summarizeSteps(this.db)));
        value.indexState = this.metaValue('state');
        return value;
    }
    async contentsSummaryAsync() {
        if (!this.state().state) return null;
        const value = Object.assign({}, await this._memoAsync('contents', () => contents.summarizeSteps(this.db)));
        value.indexState = this.metaValue('state');
        return value;
    }
    contentsList(o) {
        if (!this.state().state) return { total: 0, rows: [] };
        const r = contents.list(this.db, o);
        delete r.hint;
        return r;
    }
    /**
     * As contentsList(), pausing between steps of a search; the total (and, for a short list, the order) of
     * the same list is reused for its next pages while the index does not change.
     */
    async contentsListAsync(o) {
        if (!this.state().state) return { total: 0, rows: [] };
        const opt = Object.assign({}, o || {});
        const hk = JSON.stringify([this._memoKey(), opt.cat, opt.only, opt.year, opt.q, opt.sort, !!opt.desc]);
        const hint = this.busy ? null : this._listHints.get(hk);
        const it = contents.listSteps(this.db, opt, hint);
        const gen = (this._listGen = (this._listGen || 0) + 1);
        let s;
        for (s = it.next(); !s.done; s = it.next()) {
            await yieldNow();
            if (!this.db) throw err('CLOSED', 'The image was closed.');
            // A newer list request for this image replaces this one (the view only shows the latest).
            if (gen !== this._listGen) throw err('SUPERSEDED', 'A newer list replaced this one.');
        }
        const r = s.value;
        if (r.hint && !this.busy && this._memoKey() === JSON.parse(hk)[0]) {
            this._listHints.delete(hk);
            this._listHints.set(hk, r.hint);
            while (this._listHints.size > 8) this._listHints.delete(this._listHints.keys().next().value);
        }
        delete r.hint;
        return r;
    }
    /** Current index ids for stable locators (vol + key survive a rebuild; ids do not). Missing → id null. */
    resolve(keys) {
        const q = this.db.prepare('SELECT id FROM entries WHERE vol = ? AND key = ?');
        return (Array.isArray(keys) ? keys : []).slice(0, 5000).map((k) => {
            const vol = Number(k && k.vol), key = String((k && k.key) == null ? '' : k.key);
            const r = Number.isInteger(vol) && key ? q.get(vol, key) : null;
            return { vol, key, id: r ? r.id : null };
        });
    }
    list(parentId, o) { return idx.listChildren(this.db, parentId, o); }
    tree(parentId) { return idx.treeChildren(this.db, parentId); }
    file(id) {
        const e = idx.getEntry(this.db, id);
        if (!e) throw err('NO_ENTRY', 'This entry is not in the index.');
        e.streamList = idx.streamsOf(this.db, id);
        if (!e.allocated && !e.isDir) e.startsLike = contents.startsLike(e.ext, e.sig, e.size, e.hashState);
        if (this._hasDerived()) {
            e.hits = this._hitsOf(id);
            const n = this.db.prepare('SELECT algos FROM hs_nsrl WHERE entry_id = ?').get(id);
            e.nsrl = n ? n.algos : null;
            const m = this.db.prepare('SELECT type FROM media WHERE entry_id = ?').get(id);
            e.mediaType = m ? m.type : null;
        }
        return e;
    }

    // ─── derived layer: hash match results, NSRL known, media list ──────
    // Computed from the index + the hash-set library. Never a flag and never a
    // decision: those are kept by the investigator layer in the app.

    _hasDerived() { return idx.hasTable(this.db, 'hs_hit') && idx.hasTable(this.db, 'media'); }
    _ensureDerived() { this.db.exec(DERIVED_SCHEMA); }
    _clearDerived() {
        if (!this._hasDerived()) return;
        this.db.exec('DELETE FROM hs_hit; DELETE FROM hs_nsrl; DELETE FROM hs_sets; DELETE FROM media;');
        for (const k of ['compareStamp', 'comparedAt', 'deriveState']) this.db.prepare('DELETE FROM meta WHERE k = ?').run(k);
    }

    _hitsOf(id) {
        return this.db.prepare(`SELECT h.set_id, h.algos, h.categories, h.media_ids, s.kind, s.name, s.version, s.category, s.imported_at
            FROM hs_hit h LEFT JOIN hs_sets s ON s.set_id = h.set_id WHERE h.entry_id = ? ORDER BY h.set_id`).all(id).map((r) => ({
            setId: r.set_id, setName: r.name, setKind: r.kind, setVersion: r.version, importedAt: r.imported_at,
            algos: (r.algos || '').split(',').filter(Boolean), categories: J(r.categories, []), mediaIds: J(r.media_ids, []),
        }));
    }

    _mediaSteps() {
        return rangeSums(this.db, [
            "SELECT SUM(type = 'picture') AS pictures, SUM(type = 'video') AS videos, SUM(gps_raw IS NOT NULL) AS gps FROM media WHERE entry_id > ? AND entry_id <= ?",
            'SELECT COUNT(DISTINCT entry_id) AS hits FROM hs_hit WHERE entry_id > ? AND entry_id <= ?',
            'SELECT COUNT(*) AS nsrl FROM hs_nsrl WHERE entry_id > ? AND entry_id <= ?',
            'SELECT COUNT(*) AS deleted FROM media m JOIN entries e ON e.id = m.entry_id WHERE m.entry_id > ? AND m.entry_id <= ? AND e.allocated = 0',
            `SELECT COUNT(*) AS caches FROM entries NOT INDEXED WHERE id > ? AND id <= ? AND ${CACHE_WHERE}`,
        ], ['pictures', 'videos', 'hits', 'nsrl', 'gps', 'deleted', 'caches']);
    }
    _mediaSummary(libStamp) {
        return this._mediaSummaryWith(libStamp, this._hasDerived() ? this._memo('media', () => this._mediaSteps()) : null);
    }
    _mediaSummaryWith(libStamp, counts) {
        if (!this._hasDerived() || !counts) return { state: null };
        const out = Object.assign({
            state: this.metaValue('deriveState'),
            comparedAt: this.metaValue('comparedAt'),
        }, counts, {
            sets: this.db.prepare('SELECT set_id AS id, kind, name, version, imported_at AS importedAt, count FROM hs_sets ORDER BY set_id').all(),
        });
        const st = this.metaValue('compareStamp');
        out.current = libStamp == null ? null : st === libStamp;
        return out;
    }

    /**
     * Compare every hashed file with the hash-set library and the NSRL lookup
     * (MD5 + SHA-1 of complete or recovered content; partial content is not
     * comparable), then add any new pictures / videos to the media list with
     * a few EXIF values. The comparison is redone in full each time; media
     * rows already read are kept, so a stopped run carries on.
     */
    async derive(o) {
        const opt = o || {};
        if (!this.isReady()) throw err('NOT_INDEXED', 'Build the file list first.');
        const lib = opt.lib;
        const db = this.db;
        this._ensureDerived();
        const pace = this._pacer(opt.onProgress);
        const cancel = () => { if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.'); };
        this.busy++;
        this.setMeta('deriveState', 'running');
        try {
            for (let i = 0; i < DERIVED_INDEXES.length; i++) {
                pace.progress({ phase: 'compare', files: 0, filesTotal: 0, preparing: true }, true);
                await yieldNow();
                db.exec(DERIVED_INDEXES[i]);
            }
            // 1. hash comparison
            const stamp = lib ? lib.stamp() : null;
            const sets = lib ? lib.sets() : [];
            const nsrlInfo = lib ? lib.nsrl() : { present: false };
            const m = lib ? lib.matcher() : null;
            // (+column: walk the entries in id order rather than through the hash indexes.)
            const where = "is_dir = 0 AND is_virtual = 0 AND hash_state IN ('complete', 'recovered') AND (+md5 IS NOT NULL OR +sha1 IS NOT NULL)";
            const tot = db.prepare(`SELECT COUNT(*) FROM entries WHERE ${where}`).pluck().get();
            const page = db.prepare(`SELECT id, md5, sha1 FROM entries WHERE ${where} AND id > ? ORDER BY id LIMIT 1000`);
            const hits = [], nsrl = [];
            let files = 0, lastId = 0;
            if (m && (m.setCount || m.hasNsrl)) {
                for (;;) {
                    const rows = page.all(lastId);
                    if (!rows.length) break;
                    for (const r of rows) {
                        lastId = r.id;
                        const res = m.match(r.md5, r.sha1);
                        for (const h of res.hits) hits.push([r.id, h.setId, h.algos.join(','), JSON.stringify(h.categories), JSON.stringify(h.mediaIds)]);
                        if (res.nsrl) nsrl.push([r.id, [res.nsrl.md5 && 'md5', res.nsrl.sha1 && 'sha1'].filter(Boolean).join(',')]);
                        files++;
                    }
                    pace.progress({ phase: 'compare', files, filesTotal: tot });
                    await pace.maybeYield();
                    cancel();
                }
            }
            const insHit = db.prepare('INSERT OR REPLACE INTO hs_hit (entry_id, set_id, algos, categories, media_ids) VALUES (?, ?, ?, ?, ?)');
            const insNs = db.prepare('INSERT OR REPLACE INTO hs_nsrl (entry_id, algos) VALUES (?, ?)');
            const insSet = db.prepare(`INSERT OR REPLACE INTO hs_sets (set_id, kind, name, version, category, imported_at, count, source_name, source_sha256)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
            db.transaction(() => {
                db.exec('DELETE FROM hs_hit; DELETE FROM hs_nsrl; DELETE FROM hs_sets;');
                for (const h of hits) insHit.run(...h);
                for (const n of nsrl) insNs.run(...n);
                for (const s of sets) insSet.run(s.id, s.kind, s.name, s.version, s.category, s.importedAt, s.count, s.sourceName, s.sourceSha256);
                this.setMeta('compareStamp', stamp);
                this.setMeta('comparedAt', new Date().toISOString());
                this.setMeta('compareNsrl', JSON.stringify({ present: !!nsrlInfo.present, sources: (nsrlInfo.sources || []).map((x) => ({ name: x.name, version: x.version, importedAt: x.importedAt })) }));
            })();
            pace.progress({ phase: 'compare', files, filesTotal: tot }, true);

            // 2. media list (new entries only)
            const sigIn = MEDIA_SIG_LIST.map(() => '?').join(',');
            const mWhere = `e.is_dir = 0 AND e.is_virtual = 0 AND e.sig IN (${sigIn}) AND NOT EXISTS (SELECT 1 FROM media x WHERE x.entry_id = e.id)`;
            const mTot = db.prepare(`SELECT COUNT(*) FROM entries e WHERE ${mWhere}`).pluck().get(...MEDIA_SIG_LIST);
            const mPage = db.prepare(`SELECT e.id, e.sig, e.ext, e.size FROM entries e WHERE e.id > ? AND ${mWhere.replace('e.sig IN', '+e.sig IN')} ORDER BY e.id LIMIT 200`);
            const insMedia = db.prepare(`INSERT OR REPLACE INTO media (entry_id, type, exif_state, make, model, taken_raw, gps_lat, gps_lon, gps_raw)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
            const writeMedia = db.transaction((rows) => { for (const r of rows) insMedia.run(...r); });
            let media = 0, lastM = 0, imgOk = true;
            for (;;) {
                const rows = mPage.all(lastM, ...MEDIA_SIG_LIST);
                if (!rows.length) break;
                const out = [];
                for (const r of rows) {
                    lastM = r.id;
                    const type = mediaType(r.sig, r.ext);
                    if (!type) { out.push([r.id, 'other', null, null, null, null, null, null, null]); continue; }
                    let b = { state: null };
                    if (type === 'picture' && imgOk) {
                        try {
                            const want = Math.min(r.size, EXIF_HEAD);
                            const buf = this.reader.read(r.id, 0, want);
                            b = exifBrief(await exifMod().readTags(buf, { truncated: want < r.size }));
                        } catch (e) {
                            if (e && e.code === 'IMAGE_UNAVAILABLE') imgOk = false;
                            b = { state: 'error' };
                        }
                    }
                    out.push([r.id, type, b.state, b.make || null, b.model || null, b.takenRaw || null,
                        b.gpsLat == null ? null : b.gpsLat, b.gpsLon == null ? null : b.gpsLon, b.gpsRaw || null]);
                    media++;
                    pace.progress({ phase: 'media', files: media, filesTotal: mTot });
                    await pace.maybeYield();
                }
                writeMedia(out);
                cancel();
            }
            this.setMeta('deriveState', 'done');
            this._memos.delete('media');
            const ms = await this._memoAsync('media', () => this._mediaSteps());
            return {
                compared: files, sets: sets.length, nsrlPresent: !!nsrlInfo.present,
                hitFiles: ms.hits, nsrlFiles: ms.nsrl, pictures: ms.pictures, videos: ms.videos, gps: ms.gps,
                imageUnavailable: !imgOk,
            };
        } catch (e) {
            try { this.setMeta('deriveState', e && e.code === 'CANCELLED' ? 'stopped' : 'failed'); } catch (_) {}
            throw e;
        } finally { this.busy--; }
    }

    /**
     * One page of the media view. o: { filter: all|hits|gps|deleted|caches,
     * type: picture|video, hideNsrl (true), offset, limit ≤ 500 }.
     * Hash match results first, then by path. 'hits' lists every file with a
     * hash match result (any type); 'caches' lists thumbnail caches by name.
     */
    mediaList(o) {
        const r = contents.drain(this._mediaListSteps(o, null));
        delete r.hint;
        return r;
    }
    async mediaListAsync(o) {
        const opt = Object.assign({}, o || {});
        const hk = JSON.stringify([this._memoKey(), opt.filter || 'all', opt.type || null, opt.hideNsrl !== false]);
        const hint = this.busy ? null : this._listHints.get(hk);
        const it = this._mediaListSteps(opt, hint);
        const gen = (this._mediaGen = (this._mediaGen || 0) + 1);
        let s;
        for (s = it.next(); !s.done; s = it.next()) {
            await yieldNow();
            if (!this.db) throw err('CLOSED', 'The image was closed.');
            if (gen !== this._mediaGen) throw err('SUPERSEDED', 'A newer list replaced this one.');
        }
        const r = s.value;
        if (r.hint && !this.busy && this._memoKey() === JSON.parse(hk)[0]) {
            this._listHints.delete(hk);
            this._listHints.set(hk, r.hint);
            while (this._listHints.size > 8) this._listHints.delete(this._listHints.keys().next().value);
        }
        delete r.hint;
        return r;
    }
    *_mediaListSteps(o, hint) {
        const opt = o || {};
        if (!this._hasDerived()) return { total: 0, rows: [], hiddenNsrl: 0, ready: false };
        const db = this.db;
        const limit = Math.max(1, Math.min(500, opt.limit | 0 || 120));
        const offset = Math.max(0, opt.offset | 0);
        const filter = opt.filter || 'all';
        const HIT = '(SELECT COUNT(*) FROM hs_hit h WHERE h.entry_id = e.id)';
        const NS = 'EXISTS (SELECT 1 FROM hs_nsrl n WHERE n.entry_id = e.id)';
        let from, range, where = [], args = [];
        if (filter === 'caches') { from = 'entries e NOT INDEXED LEFT JOIN media m ON m.entry_id = e.id'; range = 'e.id > ? AND e.id <= ?'; where.push(CACHE_WHERE.replace(/\b(is_|name_lc)/g, 'e.$1')); }
        else if (filter === 'hits') { from = 'entries e NOT INDEXED LEFT JOIN media m ON m.entry_id = e.id'; range = 'e.id > ? AND e.id <= ?'; where.push('EXISTS (SELECT 1 FROM hs_hit h WHERE h.entry_id = e.id)'); }
        else {
            from = 'media m JOIN entries e ON e.id = m.entry_id';
            range = 'm.entry_id > ? AND m.entry_id <= ?';
            where.push("m.type IN ('picture', 'video')");
            if (filter === 'gps') where.push('m.gps_raw IS NOT NULL');
            if (filter === 'deleted') where.push('e.allocated = 0');
        }
        if (opt.type === 'picture' || opt.type === 'video') { where.push('m.type = ?'); args.push(opt.type); }
        // NSRL known files are hidden unless asked; a file with a hash match result is never hidden.
        const hide = opt.hideNsrl !== false;
        const keep = offset + limit;
        const h = hint || {};
        let total = Number.isInteger(h.total) ? h.total : null;
        let hiddenNsrl = Number.isInteger(h.hiddenNsrl) ? h.hiddenNsrl : null;
        let ids = Array.isArray(h.ids) ? h.ids : null;
        let pageIds;
        if (ids) pageIds = ids.slice(offset, keep);
        else {
            // One pass in entry id ranges (pausing between them): hash match results first, then by path.
            const pick = db.prepare(`SELECT e.id, e.path AS p, ${HIT} AS hn, ${NS} AS ns FROM ${from} WHERE ${range} AND ${where.join(' AND ')}`);
            const cmpS = (a, b) => (a === b ? 0 : a == null ? -1 : b == null ? 1 : a < b ? -1 : 1);
            const cmp = (a, b) => ((b.hn > 0) - (a.hn > 0)) || cmpS(a.p, b.p) || a.id - b.id;
            const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
            let best = [], all = [], n = 0, hid = 0;
            const SPAN = contents.SPAN, KEEP = 20000;
            for (let a = 0; a < maxId; a += SPAN) {
                for (const r of pick.all(a, a + SPAN, ...args)) {
                    if (r.ns && !r.hn) { hid++; if (hide) continue; }
                    n++;
                    best.push(r);
                    if (all) { if (n <= KEEP) all.push(r); else all = null; }
                }
                if (best.length > 2 * keep + SPAN) { best.sort(cmp); best.length = keep; }
                yield { phase: 'media-list', done: Math.min(maxId, a + SPAN), total: maxId };
            }
            total = n; hiddenNsrl = hide ? hid : 0;
            if (all) { all.sort(cmp); ids = all.map((r) => r.id); pageIds = ids.slice(offset, keep); }
            else { best.sort(cmp); pageIds = best.slice(offset, keep).map((r) => r.id); }
        }
        const get = db.prepare(`SELECT e.*, m.type AS m_type, m.exif_state, m.make, m.model, m.taken_raw, m.gps_lat, m.gps_lon, m.gps_raw,
                ${HIT} AS hit_n, (SELECT algos FROM hs_nsrl n WHERE n.entry_id = e.id) AS nsrl_algos
            FROM entries e LEFT JOIN media m ON m.entry_id = e.id WHERE e.id = ?`);
        const rows = pageIds.map((id) => get.get(id)).filter(Boolean);
        return {
            total, hiddenNsrl, ready: true,
            hint: { total, hiddenNsrl, ids: ids || undefined },
            rows: rows.map((r) => {
                const x = idx.shapeEntry(r, false);
                x.mediaType = r.m_type || null;
                x.exif = r.m_type === 'picture' ? { state: r.exif_state, make: r.make, model: r.model, takenRaw: r.taken_raw, gpsLat: r.gps_lat, gpsLon: r.gps_lon, gpsRaw: J(r.gps_raw, null) } : null;
                x.hits = r.hit_n || 0;
                x.nsrl = r.nsrl_algos || null;
                if (x.hits) x.hitList = this._hitsOf(r.id);
                return x;
            }),
        };
    }

    /**
     * Everything the media dock shows for one entry: hash match results, NSRL,
     * full EXIF (pictures; first 4 MiB), and other paths with the same hash.
     */
    async mediaInfo(id) {
        const e = this.file(id);
        const out = { entry: e, hits: e.hits || [], nsrl: e.nsrl || null, exif: null, alsoAt: { count: 0, rows: [] } };
        const hcol = e.sha1 ? 'sha1' : e.md5 ? 'md5' : null;
        if (hcol && (e.hashState === 'complete' || e.hashState === 'recovered')) {
            const v = e[hcol];
            out.alsoAt.algo = hcol;
            out.alsoAt.count = this.db.prepare(`SELECT COUNT(*) FROM entries WHERE ${hcol} = ? AND id <> ? AND is_virtual = 0`).pluck().get(v, id);
            out.alsoAt.rows = this.db.prepare(`SELECT id, vol, path, allocated, hash_state FROM entries WHERE ${hcol} = ? AND id <> ? AND is_virtual = 0 ORDER BY path LIMIT 20`)
                .all(v, id).map((r) => ({ id: r.id, vol: r.vol, path: r.path, deleted: !r.allocated, hashState: r.hash_state }));
        }
        const type = e.mediaType || mediaType(e.sig, e.ext);
        out.mediaType = type;
        if (type === 'picture' && e.readable !== 'none' && e.readable !== 'encrypted') {
            try {
                const want = Math.min(e.size, EXIF_FULL);
                const buf = this.reader.read(id, 0, want);
                out.exif = await exifMod().readTags(buf, { truncated: want < e.size });
            } catch (x) {
                out.exif = { state: 'error', error: x && x.code === 'IMAGE_UNAVAILABLE' ? x.message : 'The picture could not be read: ' + ((x && x.message) || x), groups: [], gps: null };
            }
        }
        return out;
    }
    /** Up to 4 MiB of one entry's content. */
    read(id, offset, length) {
        const e = idx.getEntry(this.db, id);
        if (!e) throw err('NO_ENTRY', 'This entry is not in the index.');
        const off = Math.max(0, Number(offset) || 0);
        const len = Math.max(0, Math.min(Number(length) || 0, READ_MAX));
        const bytes = this.reader.read(id, off, len);
        return { id, offset: off, size: e.size, bytes };
    }

    /**
     * In-app viewer: one PDF page drawn as a PNG, in memory. The whole file
     * is read once (≤ PDF_MAX) and kept open for the next page of the same
     * entry; nothing is written. page is 0-based.
     * → { id, pages, page, width, height, bytes } | throws NO_CONTENT / TOO_BIG / NOT_PDF / PDF_PASSWORD.
     */
    async pdfPage(id, page, scale) {
        const e = idx.getEntry(this.db, id);
        if (!e) throw err('NO_ENTRY', 'This entry is not in the index.');
        if (e.isDir) throw err('IS_FOLDER', 'This is a folder.');
        if (e.readable === 'none' || e.readable === 'encrypted') throw err('NO_CONTENT', e.note || 'There is no readable content to show.');
        if (e.size > PDF_MAX) throw err('TOO_BIG', `This PDF is larger than ${Math.round(PDF_MAX / 1048576)} MB and is not opened here. Use Export copy.`);
        const mupdf = await import('mupdf');
        let c = this._pdf && this._pdf.id === id ? this._pdf : null;
        if (!c) {
            this._closePdf();
            const parts = [];
            this.busy++;
            try {
                for (let off = 0; off < e.size; off += PIECE) parts.push(this.reader.read(id, off, Math.min(PIECE, e.size - off)));
            } finally { this.busy--; }
            const buf = Buffer.concat(parts);
            let doc;
            try { doc = mupdf.Document.openDocument(buf, 'application/pdf'); } catch (x) {
                throw err('NOT_PDF', 'The content read for this file could not be opened as a PDF.');
            }
            if (doc.needsPassword && doc.needsPassword()) {
                try { doc.destroy && doc.destroy(); } catch (_) {}
                throw err('PDF_PASSWORD', 'This PDF is password-protected and is not opened here.');
            }
            let pages = 0;
            try { pages = doc.countPages(); } catch (_) { pages = 0; }
            if (!pages) { try { doc.destroy && doc.destroy(); } catch (_) {} throw err('NOT_PDF', 'The content read for this file has no pages that could be opened.'); }
            c = this._pdf = { id, doc, pages };
        }
        const pi = Math.max(0, Math.min(c.pages - 1, Number(page) | 0));
        const pg = c.doc.loadPage(pi);
        try {
            const b = pg.getBounds();
            const w = Math.max(1, b[2] - b[0]), h = Math.max(1, b[3] - b[1]);
            let s = Math.min(3, Math.max(0.25, Number(scale) || 1.5));
            s = Math.min(s, PDF_PX / w, PDF_PX / h);
            let pix;
            try { pix = pg.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceRGB, false, true); } catch (x) {
                throw err('NOT_PDF', `Page ${pi + 1} could not be drawn.`);
            }
            const bytes = Buffer.from(pix.asPNG());
            const out = { id, pages: c.pages, page: pi, width: pix.getWidth(), height: pix.getHeight(), bytes };
            try { pix.destroy && pix.destroy(); } catch (_) {}
            return out;
        } finally { try { pg.destroy && pg.destroy(); } catch (_) {} }
    }
    _closePdf() {
        if (this._pdf) { try { this._pdf.doc.destroy && this._pdf.doc.destroy(); } catch (_) {} }
        this._pdf = null;
    }

    /**
     * Copy one entry's content to destPath (must not exist). Returns
     * { bytes, md5, sha1, sha256 }. A stopped or failed copy is deleted.
     */
    async exportTo(id, destPath, o) {
        const opt = o || {};
        const e = idx.getEntry(this.db, id);
        if (!e) throw err('NO_ENTRY', 'This entry is not in the index.');
        if (e.isDir) throw err('IS_FOLDER', 'Folders are not exported in this version. Export the files inside it.');
        if (e.readable === 'none' || e.readable === 'encrypted') throw err('NO_CONTENT', e.note || 'There is no readable content to export.');
        const reader = this.reader;
        const pace = this._pacer(opt.onProgress);
        const h = { md5: crypto.createHash('md5'), sha1: crypto.createHash('sha1'), sha256: crypto.createHash('sha256') };
        const fs = this.fs;
        const fd = fs.openSync(destPath, 'wx');
        let bytes = 0, ok = false;
        this.busy++;
        try {
            for (let off = 0; off < e.size; off += PIECE) {
                const b = reader.read(id, off, Math.min(PIECE, e.size - off));
                fs.writeSync(fd, b, 0, b.length);
                for (const k of Object.keys(h)) h[k].update(b);
                bytes += b.length;
                pace.progress({ phase: 'export', bytes, bytesTotal: e.size });
                await pace.maybeYield();
                if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.');
            }
            ok = true;
        } finally {
            this.busy--;
            try { fs.closeSync(fd); } catch (_) {}
            if (!ok) { try { fs.unlinkSync(destPath); } catch (_) {} }
        }
        return { bytes, size: e.size, readable: e.readable, md5: h.md5.digest('hex'), sha1: h.sha1.digest('hex'), sha256: h.sha256.digest('hex') };
    }

    // ─── Windows artifacts (registry and related files; artifacts.js) ───────
    // Read after the file list is built (the index is wiped on a rebuild, so they are read again then).
    // Records are kept in the index as read; Wi-Fi key material is kept apart (art_secrets) and only
    // returned by artifactSecret(), which the main process logs before it answers.

    _hasArtifacts() { return idx.hasTable(this.db, 'art_records'); }

    /** The file list as artifacts.js reads it (see the src interface there). */
    _artSource(pace, cancel, seen) {
        const db = this.db;
        const rootQ = db.prepare("SELECT id FROM entries WHERE vol = ? AND kind = 'root'").pluck();
        const oneQ = db.prepare('SELECT * FROM entries WHERE id = ?');
        const childQ = db.prepare(`SELECT * FROM entries WHERE parent = ? AND is_stream = 0 AND name_lc = ? AND is_virtual = 0
            ORDER BY allocated DESC, id ASC LIMIT 1`);
        const kidsQ = db.prepare(`SELECT * FROM entries WHERE parent = ? AND is_stream = 0 AND is_virtual = 0
            ORDER BY name_lc ASC, allocated DESC, id ASC LIMIT ${ART_CHILDREN}`);
        return {
            volumes: () => idx.listVolumes(db).filter((v) => v.rootId != null).map((v) => ({ vol: v.vol, label: v.label, fileSystem: v.fileSystem,
                serial: (v.info && v.info.serial) || null, timeBasis: (v.info && v.info.timeBasis) || null })),
            find: (vol, p) => {
                let id = rootQ.get(vol);
                if (id == null) return null;
                let r = null;
                for (const part of String(p || '').split('\\').filter(Boolean)) {
                    r = childQ.get(id, part.toLowerCase());
                    if (!r) return null;
                    id = r.id;
                }
                return idx.shapeEntry(r || oneQ.get(id), false);
            },
            children: (e) => kidsQ.all(e.id).map((r) => idx.shapeEntry(r, false)),
            streams: (e) => idx.streamsOf(db, e.id),
            readAll: async (e, cap) => {
                if (e.readable === 'none' || e.readable === 'encrypted') throw err('NO_CONTENT', e.note || 'There is no readable content.');
                if (e.size > cap) throw err('TOO_BIG', `It is larger than ${Math.round(cap / 1048576)} MB and was not read.`);
                const parts = [];
                try {
                    for (let off = 0; off < e.size; off += PIECE) {
                        parts.push(this.reader.read(e.id, off, Math.min(PIECE, e.size - off)));
                        await pace.maybeYield();
                        cancel();
                    }
                } catch (x) {
                    if (x && x.code === 'IMAGE_UNAVAILABLE') seen.unavailable = x;
                    throw x;
                }
                return Buffer.concat(parts);
            },
        };
    }

    /**
     * Read the Windows artifacts (artifacts.js) and keep them in the index. Already read by this parser
     * version and not reread → { already: true, summary }. A stopped or failed read keeps the earlier
     * records (if any). The image must be reachable: if it is not, nothing is replaced.
     */
    async artifacts(o) {
        const opt = o || {};
        if (!this.isReady()) throw err('NOT_INDEXED', 'Build the file list first.');
        const A = artMod();
        if (!opt.reread && this._hasArtifacts() && this.metaValue('artState') === 'done' && this.metaValue('artParser') === A.PARSER.version) {
            return { already: true, summary: this.artifactsSummary() };
        }
        const pace = this._pacer(opt.onProgress);
        const cancel = () => { if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.'); };
        const seen = { unavailable: null };
        const db = this.db;
        this.busy++;
        this.setMeta('artState', 'running');
        // Browser databases are copied here (next to index.db), read read-only and deleted (scratch-db.js).
        const SD = require('./scratch-db');
        const scratch = SD.createScratch({ dir: require('path').join(require('path').dirname(this.dbPath), 'scratch'), Database: this.Database, fs: this.fs });
        const scratchInfo = SD.scratchInfo;
        const leftover = scratch.clear();
        try {
            const out = await A.readArtifacts(this._artSource(pace, cancel, seen), {
                imageId: opt.imageId || null, imageName: opt.imageName || null, scratch,
                shouldCancel: opt.shouldCancel, onProgress: (p) => pace.progress(p, true),
            });
            if (seen.unavailable) throw seen.unavailable;
            db.exec(ART_SCHEMA);
            const ins = db.prepare('INSERT OR REPLACE INTO art_records (rid, seq, kind, vol, cat, title, sort_ms, json, search) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
            const insS = db.prepare('INSERT OR REPLACE INTO art_secrets (rid, text) VALUES (?, ?)');
            db.transaction(() => {
                db.exec('DELETE FROM art_records; DELETE FROM art_secrets;');
                out.records.forEach((r, i) => ins.run(r.rid, i, r.kind, r.vol, r.cat || null, r.title || '', A.sortMs(r.time), JSON.stringify(r), r.search || ''));
                for (const rid of Object.keys(out.secrets)) insS.run(rid, String(out.secrets[rid]));
                this.setMeta('artInfo', JSON.stringify({ windows: out.windows, sources: out.sources, kinds: out.kinds, parser: out.parser }));
                this.setMeta('artParser', A.PARSER.version);
                this.setMeta('artAt', out.parsedAt);
                this.setMeta('artError', null);
                this.setMeta('artState', 'done');
            })();
            return { already: false, summary: this.artifactsSummary(), scratch: scratchInfo(scratch, leftover) };
        } catch (e) {
            try {
                this.setMeta('artState', e && e.code === 'CANCELLED' ? 'stopped' : 'failed');
                this.setMeta('artError', String((e && e.message) || e).slice(0, 500));
            } catch (_) {}
            try { if (e && typeof e === 'object') e.scratch = scratchInfo(scratch, leftover); } catch (_) {}
            throw e;
        } finally { this.busy--; }
    }

    /**
     * { state: null|running|done|stopped|failed, at, error, windows, sources, kinds, parser,
     *   counts: { kind: { all, <cat>: n } } }. Records from an earlier read stay listed after a stopped re-read.
     */
    artifactsSummary() {
        const info = J(this.metaValue('artInfo'), null) || {};
        const out = {
            state: this.metaValue('artState'), at: this.metaValue('artAt'), error: this.metaValue('artError'),
            windows: info.windows || [], sources: info.sources || [], kinds: info.kinds || {}, parser: info.parser || null, counts: {},
        };
        if (this._hasArtifacts()) {
            for (const r of this.db.prepare('SELECT kind, cat, COUNT(*) AS n FROM art_records GROUP BY kind, cat').all()) {
                const c = out.counts[r.kind] || (out.counts[r.kind] = { all: 0 });
                c[r.cat || 'other'] = (c[r.cat || 'other'] || 0) + r.n;
                c.all += r.n;
            }
        }
        return out;
    }

    /** One page of one kind. o: { kind, cat, q (contains, any letter case), sort: seq|title|time, desc, offset, limit ≤ 500 }. */
    artifactsList(o) {
        const opt = o || {};
        if (!this._hasArtifacts()) return { total: 0, rows: [], ready: false };
        const where = ['kind = ?'], args = [String(opt.kind || '')];
        if (opt.cat && opt.cat !== 'all') { where.push('cat = ?'); args.push(String(opt.cat)); }
        const q = String(opt.q || '').trim().toLowerCase();
        if (q) { where.push("search LIKE ? ESCAPE '\\'"); args.push('%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%'); }
        const dir = opt.desc ? 'DESC' : 'ASC';
        const order = opt.sort === 'title' ? `title COLLATE NOCASE ${dir}, seq ASC`
            : opt.sort === 'time' ? `sort_ms IS NULL, sort_ms ${dir}, seq ASC` : `seq ${dir}`;
        const limit = Math.max(1, Math.min(500, opt.limit | 0 || 200));
        const offset = Math.max(0, opt.offset | 0);
        const w = where.join(' AND ');
        const total = this.db.prepare(`SELECT COUNT(*) FROM art_records WHERE ${w}`).pluck().get(...args);
        const rows = this.db.prepare(`SELECT json FROM art_records WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).pluck().all(...args, limit, offset);
        return { total, ready: true, rows: rows.map((s) => J(s, null)).filter(Boolean) };
    }

    /** Records by stable id (flags / notes pages). Unknown ids are left out. */
    artifactsGet(rids) {
        if (!this._hasArtifacts() || !Array.isArray(rids)) return [];
        const q = this.db.prepare('SELECT json FROM art_records WHERE rid = ?').pluck();
        return rids.slice(0, 500).map((r) => J(q.get(String(r)), null)).filter(Boolean);
    }

    /**
     * Records with a field (or list column) whose value is exactly `value` (letter case ignored,
     * spaces at the ends ignored). For the case-wide lookup. → [{ rid, kind, title, labels }]
     */
    artifactsLookup(value) {
        const want = String(value == null ? '' : value).trim().toLowerCase();
        if (!want || !this._hasArtifacts()) return [];
        const out = [];
        for (const s of this.db.prepare('SELECT json FROM art_records ORDER BY seq').pluck().iterate()) {
            const r = J(s, null);
            if (!r) continue;
            const labels = [];
            for (const f of r.fields || []) if (!f.secret && f.value != null && String(f.value).trim().toLowerCase() === want) labels.push(f.label);
            if (labels.length) out.push({ rid: r.rid, kind: r.kind, title: r.title, vol: r.vol, labels: [...new Set(labels)] });
            if (out.length >= 200) break;
        }
        return out;
    }

    /** A hidden stored value for one record (Wi-Fi key material, cookie value, form entry), as stored (never decrypted). The main process logs the reveal first. */
    artifactSecret(rid) {
        const r = this._hasArtifacts() ? this.db.prepare('SELECT text FROM art_secrets WHERE rid = ?').get(String(rid || '')) : null;
        if (!r) throw err('NO_SECRET', 'No hidden value is stored for this record.');
        return { rid: String(rid), text: r.text };
    }

    close() {
        this._closePdf();
        try { if (this.db) this.db.close(); } catch (_) {}
        try { if (this.img && this.img.close) this.img.close(); } catch (_) {}
        this.db = null; this.img = null; this._reader = null;
    }
}

module.exports = { Session, READ_MAX, PIECE, mediaType, exifBrief };
