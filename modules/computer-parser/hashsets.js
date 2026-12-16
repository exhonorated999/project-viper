/**
 * Computer Parser — local hash-set library (one per computer, in app data).
 *
 *   const lib = createLibrary({ Database, fs, path, dir })
 *   await lib.importVics(file, { name, by, onProgress, shouldCancel })
 *   await lib.importList(file, { name, category, by, ... })
 *   await lib.importNsrl(file, { by, expectHash, ... })
 *   lib.sets() / lib.nsrl() / lib.stamp() / lib.removeSet(id) / lib.removeNsrl()
 *   const m = lib.matcher(); m.match(md5hex, sha1hex) → { hits, nsrl }
 *   lib.close()
 *
 * Rules (E01 spec Phase 3):
 *  - Hash sets are imported by the investigator from files they choose. VIPER
 *    never downloads, uploads, exports or ships them.
 *  - Only MD5 and SHA-1 are compared. Alternative hashes in a VICS file
 *    (PhotoDNA etc.) are stored as found and never computed or compared.
 *  - Category values are stored exactly as found (as text) and shown as stored.
 *  - A comparison is a hash match result, never a flag.
 *
 * Files in `dir`:
 *   library.db  sets + items (VICS and plain lists)
 *   nsrl.db     compact NSRL lookup built from RDSv3 files (MD5 and SHA-1 only);
 *               the RDS file itself can be moved or deleted after import.
 */
'use strict';

const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

const err = (code, msg) => Object.assign(new Error(msg), { code });
const yieldNow = () => new Promise((r) => setImmediate(r));

const ITEM_BATCH = 5000;
const NSRL_BATCH = 250000;
const MAX_MEDIA_CHARS = 64 * 1024 * 1024;
const HEAD_CHARS = 65536;
const ALT_KEYS = new Set(['photodna', 'alternativehashes', 'alternativehash', 'alternatehashes']);

function hexBuf(h, n) {
    if (typeof h !== 'string') return null;
    const s = h.trim();
    if (s.length !== n * 2 || !/^[0-9a-fA-F]+$/.test(s)) return null;
    return Buffer.from(s, 'hex');
}
const toHex = (b) => (b ? Buffer.from(b).toString('hex') : null);
const clip = (v, n) => { const s = String(v); return s.length > n ? s.slice(0, n) : s; };

/**
 * Streaming scanner: finds every object inside an array whose key is "Media"
 * (any letter case) and hands its JSON text to onObject. Works on files of
 * any size; only one media object is held in memory at a time.
 */
class MediaScanner {
    constructor(onObject) {
        this.onObject = onObject;
        this.stack = [];
        this.inStr = false; this.esc = false;
        this.str = ''; this.strLong = false; this.lastStr = null;
        this.cap = null; this.capDepth = 0; this.capLen = 0;
        this.head = '';
        this.first = null;
        this.tooBig = 0;
    }
    feed(text) {
        if (this.head.length < HEAD_CHARS) this.head += text.slice(0, HEAD_CHARS - this.head.length);
        let capStart = 0;
        const n = text.length;
        for (let i = 0; i < n; i++) {
            const c = text.charCodeAt(i);
            if (this.inStr) {
                if (this.esc) { this.esc = false; if (!this.cap && !this.strLong) this.str += text[i]; continue; }
                if (c === 92) { this.esc = true; continue; }
                if (c === 34) { this.inStr = false; if (!this.cap) this.lastStr = this.strLong ? null : this.str; continue; }
                if (!this.cap && !this.strLong) { if (this.str.length < 64) this.str += text[i]; else this.strLong = true; }
                continue;
            }
            if (this.first === null) {
                if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xFEFF) continue;
                this.first = c;
                if (c !== 123 && c !== 91) return false;
            }
            if (c === 34) { this.inStr = true; if (!this.cap) { this.str = ''; this.strLong = false; } continue; }
            if (this.cap) {
                if (c === 123 || c === 91) this.capDepth++;
                else if (c === 125 || c === 93) {
                    this.capDepth--;
                    if (this.capDepth === 0) {
                        const piece = text.slice(capStart, i + 1);
                        this.capLen += piece.length;
                        if (this.cap !== true) this.cap.push(piece);
                        const whole = this.cap === true ? null : this.cap.join('');
                        this.cap = null;
                        if (whole == null || this.capLen > MAX_MEDIA_CHARS) this.tooBig++;
                        else this.onObject(whole);
                    }
                }
                continue;
            }
            const top = this.stack[this.stack.length - 1];
            if (c === 58) { if (top && top.t === 'o') top.key = this.lastStr; }
            else if (c === 44) { if (top && top.t === 'o') top.key = null; }
            else if (c === 123) {
                if (top && top.t === 'a' && top.media) { this.cap = []; this.capDepth = 1; this.capLen = 0; capStart = i; }
                else this.stack.push({ t: 'o', key: null });
            } else if (c === 91) {
                this.stack.push({ t: 'a', media: !!(top && top.t === 'o' && top.key && /^media$/i.test(top.key)) });
            } else if (c === 125 || c === 93) this.stack.pop();
        }
        if (this.cap) {
            const piece = text.slice(capStart);
            this.capLen += piece.length;
            if (this.cap !== true) {
                if (this.capLen > MAX_MEDIA_CHARS) this.cap = true;     // keep counting depth, drop the text
                else this.cap.push(piece);
            }
        }
        return true;
    }
}

function lowerMap(o) {
    const m = new Map();
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const k of Object.keys(o)) m.set(k.toLowerCase(), { k, v: o[k] });
    return m;
}
const val = (m, k) => (m.has(k) ? m.get(k).v : undefined);

/** One VICS media object → stored item (hashes as bytes; category as text exactly as stored). */
function vicsItem(o) {
    const m = lowerMap(o);
    let md5 = hexBuf(val(m, 'md5'), 16), sha1 = hexBuf(val(m, 'sha1'), 20);
    const files = val(m, 'mediafiles');
    if (!md5 && !sha1 && Array.isArray(files)) {
        for (const f of files) {
            const fm = lowerMap(f);
            md5 = hexBuf(val(fm, 'md5'), 16); sha1 = hexBuf(val(fm, 'sha1'), 20);
            if (md5 || sha1) break;
        }
    }
    const c = val(m, 'category');
    const category = c == null ? null : (typeof c === 'object' ? JSON.stringify(c) : String(c));
    const mid = val(m, 'mediaid');
    const alt = {};
    let altN = 0;
    for (const [lk, e] of m) if (ALT_KEYS.has(lk) && e.v != null && e.v !== '') { alt[e.k] = e.v; altN++; }
    return { md5, sha1, category, mediaId: mid == null ? null : clip(mid, 200), alt: altN ? clip(JSON.stringify(alt), 65536) : null };
}

/** Top-level "Key": value pairs from the start of a VICS file (set info), before the first Media array. */
function headInfo(head) {
    const out = {};
    const cut = head.search(/"media"\s*:/i);
    const text = cut >= 0 ? head.slice(0, cut) : head;
    const re = /"([A-Za-z@.][A-Za-z0-9@._]{0,60})"\s*:\s*("(?:[^"\\]|\\.){0,300}"|-?\d+(?:\.\d+)?|true|false)/g;
    let mm, n = 0;
    while ((mm = re.exec(text)) && n < 16) {
        if (/^(md5|sha1|category|mediaid)$/i.test(mm[1])) continue;
        let v = mm[2];
        if (v[0] === '"') { try { v = JSON.parse(v); } catch (_) { v = v.slice(1, -1); } }
        out[mm[1]] = clip(v, 200);
        n++;
    }
    return out;
}

function cleanHash(h) {
    const s = String(h || '').trim().toLowerCase();
    if (!s) return null;
    const algo = /^[0-9a-f]{32}$/.test(s) ? 'md5' : /^[0-9a-f]{40}$/.test(s) ? 'sha1' : /^[0-9a-f]{64}$/.test(s) ? 'sha256' : null;
    if (!algo) throw err('BAD_HASH', 'The published hash must be MD5 (32), SHA-1 (40) or SHA-256 (64) hexadecimal characters.');
    return { algo, hex: s };
}

function createLibrary(o) {
    const { Database, fs, path } = o;
    const dir = o.dir;
    if (!dir) throw err('NO_DIR', 'No hash-set folder.');
    fs.mkdirSync(dir, { recursive: true });
    const libPath = path.join(dir, 'library.db');
    const nsrlPath = path.join(dir, 'nsrl.db');

    const db = new Database(libPath);
    try { db.pragma('journal_mode = WAL'); db.pragma('synchronous = NORMAL'); } catch (_) {}
    db.exec(`
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE TABLE IF NOT EXISTS sets (
            id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT, version TEXT, category TEXT,
            source_name TEXT, source_size INTEGER, source_sha256 TEXT,
            imported_at TEXT, imported_by TEXT, count INTEGER DEFAULT 0, info TEXT, state TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS items (set_id INTEGER NOT NULL, md5 BLOB, sha1 BLOB, category TEXT, media_id TEXT, alt TEXT);
        CREATE INDEX IF NOT EXISTS items_md5 ON items(md5) WHERE md5 IS NOT NULL;
        CREATE INDEX IF NOT EXISTS items_sha1 ON items(sha1) WHERE sha1 IS NOT NULL;
        CREATE INDEX IF NOT EXISTS items_set ON items(set_id);
    `);
    // An import that was stopped by a crash leaves an 'importing' set: remove it.
    for (const r of db.prepare("SELECT id FROM sets WHERE state <> 'ready'").all()) {
        db.prepare('DELETE FROM items WHERE set_id = ?').run(r.id);
        db.prepare('DELETE FROM sets WHERE id = ?').run(r.id);
    }

    let ndb = null;
    function nsrlDb(create) {
        if (ndb) return ndb;
        if (!create && !fs.existsSync(nsrlPath)) return null;
        ndb = new Database(nsrlPath);
        ndb.exec(`
            CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
            CREATE TABLE IF NOT EXISTS md5 (h BLOB PRIMARY KEY) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS sha1 (h BLOB PRIMARY KEY) WITHOUT ROWID;
        `);
        return ndb;
    }
    const nmeta = (k) => { const d = nsrlDb(false); if (!d) return null; const r = d.prepare('SELECT v FROM meta WHERE k = ?').get(k); return r ? r.v : null; };
    const nsetMeta = (d, k, v) => d.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(k, v == null ? null : String(v));

    function bumpStamp() {
        const v = new Date().toISOString() + '.' + crypto.randomBytes(4).toString('hex');
        db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('stamp', ?)").run(v);
        return v;
    }
    function stamp() {
        const r = db.prepare("SELECT v FROM meta WHERE k = 'stamp'").get();
        return r ? r.v : bumpStamp();
    }

    function setRow(r) {
        let info = null;
        try { info = r.info ? JSON.parse(r.info) : null; } catch (_) {}
        return {
            id: r.id, kind: r.kind, name: r.name, version: r.version, category: r.category,
            sourceName: r.source_name, sourceSize: r.source_size, sourceSha256: r.source_sha256,
            importedAt: r.imported_at, importedBy: r.imported_by, count: r.count, info,
        };
    }
    const sets = () => db.prepare("SELECT * FROM sets WHERE state = 'ready' ORDER BY id").all().map(setRow);

    function nsrl() {
        const d = nsrlDb(false);
        if (!d) return { present: false, md5Count: 0, sha1Count: 0, sources: [] };
        let sources = [];
        try { sources = JSON.parse(nmeta('sources') || '[]'); } catch (_) {}
        const md5Count = Number(nmeta('md5Count')) || 0, sha1Count = Number(nmeta('sha1Count')) || 0;
        return { present: md5Count + sha1Count > 0, md5Count, sha1Count, sources };
    }

    /** Hash a file (SHA-256 always, plus extra algorithms). */
    async function hashFile(file, extra, opt) {
        const algos = ['sha256'].concat((extra || []).filter((a) => a !== 'sha256'));
        const h = {};
        for (const a of algos) h[a] = crypto.createHash(a);
        let bytes = 0;
        for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
            for (const a of algos) h[a].update(chunk);
            bytes += chunk.length;
            if (opt && opt.onBytes) opt.onBytes(bytes);
            if (opt && opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.');
        }
        const out = { bytes };
        for (const a of algos) out[a] = h[a].digest('hex');
        return out;
    }

    function statFile(file) {
        let st;
        try { st = fs.statSync(file); } catch (e) { throw err('NO_FILE', 'The file could not be opened: ' + e.message); }
        if (!st.isFile()) throw err('NO_FILE', 'Choose a file, not a folder.');
        return st;
    }

    function pacer(onProgress) {
        let last = 0, lastYield = Date.now();
        return {
            progress: (p, force) => {
                const now = Date.now();
                if (onProgress && (force || now - last >= 250)) { last = now; try { onProgress(p); } catch (_) {} }
            },
            maybeYield: async () => { if (Date.now() - lastYield >= 30) { await yieldNow(); lastYield = Date.now(); } },
        };
    }

    /** Shared item import (VICS and lists): rows written in batches to an 'importing' set. */
    async function importItems(kind, file, opt, feedAll) {
        const st = statFile(file);
        const by = opt.by || null;
        const name = clip(String(opt.name || path.basename(file)).trim() || path.basename(file), 200);
        const category = opt.category == null || String(opt.category).trim() === '' ? null : clip(String(opt.category).trim(), 200);
        const setId = Number(db.prepare(`INSERT INTO sets (kind, name, category, source_name, source_size, imported_by, state)
            VALUES (?, ?, ?, ?, ?, ?, 'importing')`).run(kind, name, category, path.basename(file), st.size, by).lastInsertRowid);
        const ins = db.prepare('INSERT INTO items (set_id, md5, sha1, category, media_id, alt) VALUES (?, ?, ?, ?, ?, ?)');
        const write = db.transaction((rows) => { for (const r of rows) ins.run(setId, r.md5, r.sha1, r.category, r.mediaId, r.alt); });
        let pending = [], count = 0;
        const flush = () => { if (pending.length) { write(pending); count += pending.length; pending = []; } };
        const push = (r) => { pending.push(r); if (pending.length >= ITEM_BATCH) flush(); };
        try {
            const res = await feedAll(push, flush, st);
            flush();
            if (!count) throw err('NO_RECORDS', res.noRecordsMsg || 'No MD5 or SHA-1 values were found in this file.');
            const now = new Date().toISOString();
            db.prepare(`UPDATE sets SET count = ?, version = ?, source_sha256 = ?, imported_at = ?, info = ?, state = 'ready' WHERE id = ?`)
                .run(count, res.version || null, res.sha256, now, JSON.stringify(res.info || {}), setId);
            bumpStamp();
            return setRow(db.prepare('SELECT * FROM sets WHERE id = ?').get(setId));
        } catch (e) {
            try { db.prepare('DELETE FROM items WHERE set_id = ?').run(setId); db.prepare('DELETE FROM sets WHERE id = ?').run(setId); } catch (_) {}
            throw e;
        }
    }

    /** VICS 1.x / 2.0 JSON (streamed). */
    function importVics(file, o2) {
        const opt = o2 || {};
        return importItems('vics', file, opt, async (push, flush, st) => {
            const pace = pacer(opt.onProgress);
            const sha = crypto.createHash('sha256');
            const dec = new StringDecoder('utf8');
            let media = 0, noHash = 0, alt = 0, bad = 0, bytes = 0;
            const sc = new MediaScanner((txt) => {
                media++;
                let obj;
                try { obj = JSON.parse(txt); } catch (_) { bad++; return; }
                const it = vicsItem(obj);
                if (it.alt) alt++;
                if (!it.md5 && !it.sha1) { noHash++; return; }
                push(it);
            });
            for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
                sha.update(chunk);
                bytes += chunk.length;
                if (sc.feed(dec.write(chunk)) === false) throw err('NOT_VICS', 'This file is not VICS JSON (it does not start with { or [).');
                pace.progress({ phase: 'vics', bytes, bytesTotal: st.size, records: media });
                await pace.maybeYield();
                if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.');
            }
            sc.feed(dec.end());
            flush();
            if (sc.first === null) throw err('NOT_VICS', 'This file is empty.');
            if (!media) throw err('NO_RECORDS', 'No "Media" records were found. VICS JSON keeps its records in a "Media" list.');
            const vm = /DataModels\/([0-9.]+)\.xml/i.exec(sc.head);
            pace.progress({ phase: 'vics', bytes, bytesTotal: st.size, records: media }, true);
            return {
                version: vm ? vm[1] : null,
                sha256: sha.digest('hex'),
                info: { media, withoutHash: noHash, unreadable: bad, tooLarge: sc.tooBig, alternativeHashes: alt, head: headInfo(sc.head) },
                noRecordsMsg: 'The "Media" records in this file have no MD5 or SHA-1 values.',
            };
        });
    }

    /** Plain text list: one MD5 and/or SHA-1 per line; blank lines and #, // comments skipped. */
    function importList(file, o2) {
        const opt = o2 || {};
        if (!String(opt.name || '').trim()) throw err('NO_NAME', 'Give the list a set name.');
        return importItems('list', file, opt, async (push, flush, st) => {
            const pace = pacer(opt.onProgress);
            const sha = crypto.createHash('sha256');
            const dec = new StringDecoder('utf8');
            let rest = '', lines = 0, skipped = 0, bytes = 0;
            const re = /\b([0-9a-fA-F]{40}|[0-9a-fA-F]{32})\b/g;
            const line = (l) => {
                const s = l.trim();
                if (!s || s[0] === '#' || s.startsWith('//')) return;
                lines++;
                let md5 = null, sha1 = null, m;
                re.lastIndex = 0;
                while ((m = re.exec(s))) {
                    if (m[1].length === 32 && !md5) md5 = Buffer.from(m[1], 'hex');
                    else if (m[1].length === 40 && !sha1) sha1 = Buffer.from(m[1], 'hex');
                }
                if (!md5 && !sha1) { skipped++; return; }
                push({ md5, sha1, category: null, mediaId: null, alt: null });
            };
            for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
                sha.update(chunk);
                bytes += chunk.length;
                const parts = (rest + dec.write(chunk)).split('\n');
                rest = parts.pop();
                for (const p of parts) line(p);
                pace.progress({ phase: 'list', bytes, bytesTotal: st.size, records: lines });
                await pace.maybeYield();
                if (opt.shouldCancel && opt.shouldCancel()) throw err('CANCELLED', 'Stopped by the user.');
            }
            line(rest + dec.end());
            pace.progress({ phase: 'list', bytes, bytesTotal: st.size, records: lines }, true);
            return { sha256: sha.digest('hex'), info: { lines, skipped } };
        });
    }

    /** NSRL RDSv3 SQLite file → compact MD5 / SHA-1 lookup (nsrl.db). Several RDS files can be added. */
    async function importNsrl(file, o2) {
        const opt = o2 || {};
        const st = statFile(file);
        const want = cleanHash(opt.expectHash);
        const pace = pacer(opt.onProgress);
        // SQLite header check before handing the file to SQLite.
        const head = Buffer.alloc(16);
        const fd = fs.openSync(file, 'r');
        try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
        if (head.toString('latin1') !== 'SQLite format 3\u0000') throw err('NOT_RDS', 'This is not an NSRL RDSv3 file (RDSv3 files are SQLite databases).');

        const fh = await hashFile(file, want ? [want.algo] : [], {
            shouldCancel: opt.shouldCancel,
            onBytes: (b) => pace.progress({ phase: 'check', bytes: b, bytesTotal: st.size }),
        });
        if (want && fh[want.algo] !== want.hex) {
            throw err('HASH_MISMATCH', `The file's ${want.algo.toUpperCase()} (${fh[want.algo]}) does not match the published hash you entered. Nothing was imported.`);
        }

        const src = new Database(file, { readonly: true, fileMustExist: true });
        let d = null, began = false;
        try {
            const objs = src.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')").all();
            const t = objs.find((x) => String(x.name).toLowerCase() === 'file');
            if (!t) throw err('NOT_RDS', 'This SQLite file has no FILE table, so it is not an NSRL RDSv3 file.');
            const cols = src.prepare(`PRAGMA table_info("${t.name.replace(/"/g, '""')}")`).all().map((c) => String(c.name).toLowerCase());
            if (!cols.includes('md5') || !cols.includes('sha1')) throw err('NOT_RDS', 'The FILE table has no md5 and sha1 columns, so this is not an NSRL RDSv3 file.');
            let version = null;
            const vt = objs.find((x) => /^(version|metadata)$/i.test(String(x.name)));
            if (vt) {
                try {
                    const r = src.prepare(`SELECT * FROM "${vt.name.replace(/"/g, '""')}" LIMIT 1`).get();
                    if (r) { version = {}; for (const k of Object.keys(r).slice(0, 12)) if (r[k] != null) version[k] = clip(r[k], 200); }
                } catch (_) {}
            }
            let total = null;
            try { total = src.prepare(`SELECT MAX(rowid) AS n FROM "${t.name.replace(/"/g, '""')}"`).get().n; } catch (_) {}

            d = nsrlDb(true);
            try { d.pragma('cache_size = -131072'); } catch (_) {}
            const i5 = d.prepare('INSERT OR IGNORE INTO md5 (h) VALUES (?)');
            const i1 = d.prepare('INSERT OR IGNORE INTO sha1 (h) VALUES (?)');
            d.exec('BEGIN IMMEDIATE');
            began = true;
            let rows = 0, add5 = 0, add1 = 0, m5 = [], s1 = [];
            const flush = () => {
                m5.sort(); s1.sort();
                let prev = null;
                for (const h of m5) { if (h !== prev) add5 += i5.run(Buffer.from(h, 'hex')).changes; prev = h; }
                prev = null;
                for (const h of s1) { if (h !== prev) add1 += i1.run(Buffer.from(h, 'hex')).changes; prev = h; }
                m5 = []; s1 = [];
            };
            const it = src.prepare(`SELECT md5, sha1 FROM "${t.name.replace(/"/g, '""')}"`).raw().iterate();
            for (const r of it) {
                rows++;
                const a = typeof r[0] === 'string' ? r[0].trim().toLowerCase() : '';
                const b = typeof r[1] === 'string' ? r[1].trim().toLowerCase() : '';
                if (a.length === 32 && /^[0-9a-f]{32}$/.test(a)) m5.push(a);
                if (b.length === 40 && /^[0-9a-f]{40}$/.test(b)) s1.push(b);
                if (rows % NSRL_BATCH === 0) {
                    flush();
                    pace.progress({ phase: 'nsrl', rows, rowsTotal: total }, true);
                    await yieldNow();
                    if (opt.shouldCancel && opt.shouldCancel()) { try { it.return(); } catch (_) {} throw err('CANCELLED', 'Stopped by the user.'); }
                }
            }
            flush();
            if (!rows) throw err('NO_RECORDS', 'The FILE table in this RDS file is empty.');
            let sources = [];
            try { sources = JSON.parse(nmeta('sources') || '[]'); } catch (_) {}
            const source = {
                name: path.basename(file), size: st.size, sha256: fh.sha256, checkedAgainst: want ? want.algo : null,
                version, rows, addedMd5: add5, addedSha1: add1, importedAt: new Date().toISOString(), importedBy: opt.by || null,
            };
            sources.push(source);
            nsetMeta(d, 'sources', JSON.stringify(sources));
            nsetMeta(d, 'md5Count', (Number(nmeta('md5Count')) || 0) + add5);
            nsetMeta(d, 'sha1Count', (Number(nmeta('sha1Count')) || 0) + add1);
            d.exec('COMMIT');
            began = false;
            bumpStamp();
            pace.progress({ phase: 'nsrl', rows, rowsTotal: total }, true);
            return source;
        } catch (e) {
            if (began) { try { d.exec('ROLLBACK'); } catch (_) {} }
            throw e;
        } finally {
            try { src.close(); } catch (_) {}
            if (d) { try { d.pragma('cache_size = -2000'); } catch (_) {} }
        }
    }

    function removeSet(id) {
        const r = db.prepare('SELECT * FROM sets WHERE id = ?').get(Number(id));
        if (!r) throw err('NO_SET', 'That hash set is not in the library.');
        db.transaction(() => {
            db.prepare('DELETE FROM items WHERE set_id = ?').run(r.id);
            db.prepare('DELETE FROM sets WHERE id = ?').run(r.id);
        })();
        bumpStamp();
        return setRow(r);
    }

    function removeNsrl() {
        const before = nsrl();
        if (ndb) { try { ndb.close(); } catch (_) {} ndb = null; }
        for (const f of [nsrlPath, nsrlPath + '-wal', nsrlPath + '-shm', nsrlPath + '-journal']) {
            try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { throw err('LOCKED', 'The NSRL lookup could not be removed: ' + e.message); }
        }
        bumpStamp();
        return before;
    }

    /** Lookups against every ready set and the NSRL lookup. Hex in, plain objects out. */
    function matcher() {
        const q5 = db.prepare(`SELECT i.set_id AS setId, i.category AS cat, i.media_id AS mid, s.category AS scat
            FROM items i JOIN sets s ON s.id = i.set_id AND s.state = 'ready' WHERE i.md5 = ?`);
        const q1 = db.prepare(`SELECT i.set_id AS setId, i.category AS cat, i.media_id AS mid, s.category AS scat
            FROM items i JOIN sets s ON s.id = i.set_id AND s.state = 'ready' WHERE i.sha1 = ?`);
        const d = nsrlDb(false);
        const n5 = d ? d.prepare('SELECT 1 FROM md5 WHERE h = ?').pluck() : null;
        const n1 = d ? d.prepare('SELECT 1 FROM sha1 WHERE h = ?').pluck() : null;
        const setCount = db.prepare("SELECT COUNT(*) FROM sets WHERE state = 'ready'").pluck().get();
        return {
            setCount,
            hasNsrl: !!d && nsrl().present,
            match(md5hex, sha1hex) {
                const b5 = hexBuf(md5hex, 16), b1 = hexBuf(sha1hex, 20);
                const by = new Map();
                const add = (rows, algo) => {
                    for (const r of rows) {
                        let h = by.get(r.setId);
                        if (!h) { h = { setId: r.setId, algos: [], categories: [], mediaIds: [] }; by.set(r.setId, h); }
                        if (!h.algos.includes(algo)) h.algos.push(algo);
                        const cat = r.cat != null ? r.cat : r.scat;
                        if (!h.categories.includes(cat) && h.categories.length < 20) h.categories.push(cat);
                        if (r.mid != null && !h.mediaIds.includes(r.mid) && h.mediaIds.length < 20) h.mediaIds.push(r.mid);
                    }
                };
                if (setCount) {
                    if (b5) add(q5.all(b5), 'md5');
                    if (b1) add(q1.all(b1), 'sha1');
                }
                const ns = { md5: !!(n5 && b5 && n5.get(b5)), sha1: !!(n1 && b1 && n1.get(b1)) };
                return { hits: [...by.values()], nsrl: ns.md5 || ns.sha1 ? ns : null };
            },
        };
    }

    function close() {
        try { db.close(); } catch (_) {}
        if (ndb) { try { ndb.close(); } catch (_) {} ndb = null; }
    }

    return { dir, sets, nsrl, stamp, importVics, importList, importNsrl, removeSet, removeNsrl, matcher, close };
}

module.exports = { createLibrary, MediaScanner, vicsItem, headInfo, toHex };
