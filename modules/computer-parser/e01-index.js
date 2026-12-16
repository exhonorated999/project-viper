/**
 * Computer Parser — per-image file-system index (SQLite via better-sqlite3).
 * ─────────────────────────────────────────────────────────────────────────
 * The index lives in the case folder (cases/<case>/ComputerParser/images/<id>/
 * index.db). The image is only read; nothing is written beside it.
 *
 * Writer (worker):  await buildIndex(db, src, { tick, shouldCancel, onVolume })
 *   reads the partition table, walks every readable file system (FAT, NTFS),
 *   then looks for lost FAT entries in free clusters. Each volume can be
 *   browsed as soon as its walk is finished (volumes.state = 'indexed').
 * Reader:  listVolumes / listChildren / treeChildren / getEntry / streamsOf /
 *   summary — plain objects for the UI.
 * Content: new ImageReader(src, db).read(id, offset, length).
 *
 * Every volume gets two virtual folders under its root, always labelled as
 * such: "$OrphanFiles" (entries whose folder is not known) and
 * "Unallocated space" (free clusters, as Unalloc_<start>_<end> pieces).
 * Times are stored as milliseconds (for sorting) plus the raw stored values
 * (JSON) — the raw value is what is shown when asked for.
 */
'use strict';

const { readVolumes, subSource } = require('./volumes');
const { FatFs, readRuns, ORPHAN_KEY: FAT_ORPHANS } = require('./fs-fat');
const { NtfsFs, ORPHAN_KEY: NTFS_ORPHANS } = require('./fs-ntfs');

const INDEX_FORMAT = 'viper-e01-index';
const INDEX_VERSION = 2;
const UNALLOC_KEY = 'unalloc';
const UNALLOC_MAX_BYTES = 256 * 1024 * 1024;
const UNALLOC_MAX_RUNS = 4096;
const BATCH = 2000;
const FLAG = { compressed: 1, encrypted: 2, sparse: 4 };
const ORPHANS_NAME = '$OrphanFiles';
const UNALLOC_NAME = 'Unallocated space';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS volumes (
  vol INTEGER PRIMARY KEY, label TEXT, type_name TEXT, start_offset INTEGER, length INTEGER,
  file_system TEXT, status TEXT, status_text TEXT, state TEXT, info TEXT, problems TEXT, counts TEXT);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY, vol INTEGER NOT NULL, key TEXT NOT NULL, parent_key TEXT, parent INTEGER,
  name TEXT NOT NULL, name_lc TEXT NOT NULL, ext TEXT, short_name TEXT,
  is_dir INTEGER NOT NULL DEFAULT 0, is_stream INTEGER NOT NULL DEFAULT 0, stream_of TEXT,
  is_virtual INTEGER NOT NULL DEFAULT 0, kind TEXT,
  size INTEGER NOT NULL DEFAULT 0, allocated INTEGER NOT NULL DEFAULT 1, orphan INTEGER NOT NULL DEFAULT 0,
  parent_deleted INTEGER NOT NULL DEFAULT 0, entry_ref TEXT, seq INTEGER, link_of TEXT, attrs INTEGER,
  flags INTEGER NOT NULL DEFAULT 0,
  created INTEGER, modified INTEGER, accessed INTEGER, changed INTEGER, times TEXT,
  readable TEXT, note TEXT, dir_note TEXT, loc TEXT, streams TEXT,
  child_count INTEGER NOT NULL DEFAULT 0, deleted_count INTEGER NOT NULL DEFAULT 0, path TEXT,
  md5 TEXT, sha1 TEXT, hash_state TEXT, sig TEXT, sig_match INTEGER,
  cat TEXT, noise INTEGER NOT NULL DEFAULT 0, trash INTEGER NOT NULL DEFAULT 0, fit INTEGER,
  UNIQUE (vol, key));
CREATE INDEX IF NOT EXISTS ix_parent ON entries (parent, is_stream, is_dir, name_lc);
CREATE INDEX IF NOT EXISTS ix_root ON entries (vol) WHERE kind = 'root';
`;
// "What's on this drive" lists (contents.js). Made once at the end of a build: a few seconds on millions of entries.
const FILES_WHERE = 'is_dir = 0 AND is_stream = 0 AND is_virtual = 0';
const CONTENT_INDEXES = [
    `CREATE INDEX IF NOT EXISTS ix_cpath ON entries (path) WHERE ${FILES_WHERE} AND noise = 0`,
    `CREATE INDEX IF NOT EXISTS ix_calloc ON entries (allocated, path) WHERE ${FILES_WHERE} AND noise = 0`,
    `CREATE INDEX IF NOT EXISTS ix_ccat ON entries (cat, path) WHERE ${FILES_WHERE} AND noise = 0`,
    `CREATE INDEX IF NOT EXISTS ix_ccata ON entries (cat, allocated, path) WHERE ${FILES_WHERE} AND noise = 0`,
    'CREATE INDEX IF NOT EXISTS ix_cnoise ON entries (path) WHERE noise = 1',
];
let _contents = null;
const contentsMod = () => (_contents || (_contents = require('./contents')));   // lazy: contents.js requires this file
const DAY = 86400000;

class IndexError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function createSchema(db) {
    db.exec(SCHEMA);
    const v = db.prepare('SELECT v FROM meta WHERE k = ?').get('version');
    if (v && Number(v.v) !== INDEX_VERSION) throw new IndexError('INDEX_VERSION', 'This index was made by a different VIPER version. Build it again.');
}

function extOf(name, isDir) {
    if (isDir || !name) return null;
    const base = name.split(':')[0];
    const i = base.lastIndexOf('.');
    if (i <= 0 || i === base.length - 1) return null;
    const x = base.slice(i + 1).toLowerCase();
    return x.length <= 16 ? x : null;
}
const ms = (t) => (t && t.ms != null && Number.isFinite(t.ms) ? t.ms : null);
const fsKind = (name) => (name === 'NTFS' ? 'ntfs' : /^FAT/.test(name || '') ? 'fat' : null);

function openFs(vsrc, fileSystem) {
    const k = fsKind(fileSystem);
    if (k === 'ntfs') return new NtfsFs(vsrc);
    if (k === 'fat') return new FatFs(vsrc);
    throw new IndexError('NO_READER', 'VIPER does not read ' + (fileSystem || 'this file system') + ' in this version.');
}

// ─── writer ─────────────────────────────────────────────────────────────
class IndexWriter {
    constructor(db) {
        this.db = db;
        createSchema(db);
        this.buf = [];
        this._meta = db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
        this._vol = db.prepare(`INSERT OR REPLACE INTO volumes (vol, label, type_name, start_offset, length, file_system, status, status_text, state, info, problems, counts)
            VALUES (@vol, @label, @type_name, @start_offset, @length, @file_system, @status, @status_text, @state, @info, @problems, @counts)`);
        this._volState = db.prepare('UPDATE volumes SET state = ?, problems = ?, info = COALESCE(?, info) WHERE vol = ?');
        this._ins = db.prepare(`INSERT OR IGNORE INTO entries (vol, key, parent_key, name, name_lc, ext, short_name, is_dir, is_stream, stream_of,
            is_virtual, kind, size, allocated, orphan, parent_deleted, entry_ref, seq, link_of, attrs, flags,
            created, modified, accessed, changed, times, readable, note, dir_note, loc, streams, cat, noise)
            VALUES (@vol, @key, @parent_key, @name, @name_lc, @ext, @short_name, @is_dir, @is_stream, @stream_of,
            @is_virtual, @kind, @size, @allocated, @orphan, @parent_deleted, @entry_ref, @seq, @link_of, @attrs, @flags,
            @created, @modified, @accessed, @changed, @times, @readable, @note, @dir_note, @loc, @streams, @cat, @noise)`);
        this._insMany = db.transaction((rows) => { for (const r of rows) this._ins.run(r); });
        this._lens = new Map();                       // vol → partition bytes (set-aside test)
        this._cutoff = Date.now() + 2 * DAY;          // "changed after the day the file list was built"
        this._doneUpTo = new Map();                   // vol → last entry id linked by finishVolume
    }

    meta(k, v) { this._meta.run(k, typeof v === 'string' ? v : JSON.stringify(v)); }

    volume(v) {
        this._lens.set(v.vol, Number(v.lengthBytes) || 0);
        this._vol.run({
            vol: v.vol, label: v.label || null, type_name: v.typeName || null, start_offset: v.startOffset, length: v.lengthBytes,
            file_system: v.fileSystem || null, status: v.status || null, status_text: v.statusText || null, state: v.state || 'pending',
            info: v.info ? JSON.stringify(v.info) : null, problems: JSON.stringify(v.problems || []), counts: null,
        });
    }
    volumeState(vol, state, problems, info) { this._volState.run(state, JSON.stringify(problems || []), info ? JSON.stringify(info) : null, vol); }

    static row(vol, e) {
        const t = e.times || {};
        const flags = (e.compressed ? FLAG.compressed : 0) | (e.encrypted ? FLAG.encrypted : 0) | (e.sparse ? FLAG.sparse : 0);
        const raw = {};
        if (e.times && Object.keys(e.times).length) raw.si = e.times;
        if (e.fnTimes) raw.fn = e.fnTimes;
        if (e.encrypted && typeof e.encrypted === 'string') raw.encryption = e.encrypted;
        const name = e.isRoot ? '' : String(e.name == null ? '' : e.name);
        return {
            vol, key: e.key, parent_key: e.isRoot ? null : (e.parentKey == null ? null : e.parentKey),
            name, name_lc: name.toLowerCase(), ext: extOf(name, e.isDir), short_name: e.shortName || null,
            is_dir: e.isDir ? 1 : 0, is_stream: e.isStream ? 1 : 0, stream_of: e.streamOf || null,
            is_virtual: e.isVirtual ? 1 : 0, kind: e.isRoot ? 'root' : (e.kind || null),
            size: Number(e.size) || 0, allocated: e.allocated === false ? 0 : 1, orphan: e.orphan ? 1 : 0,
            parent_deleted: e.parentDeleted ? 1 : 0, entry_ref: e.entryRef == null ? null : String(e.entryRef),
            seq: e.seq == null ? null : e.seq, link_of: e.linkOf || null, attrs: e.attrs == null ? null : e.attrs, flags,
            created: ms(t.created), modified: ms(t.modified), accessed: ms(t.accessed), changed: ms(t.changed),
            times: Object.keys(raw).length ? JSON.stringify(raw) : null,
            readable: e.contentReadable || null, note: e.contentNote || null, dir_note: e.dirNote || null,
            loc: e.loc ? JSON.stringify(e.loc) : null, streams: e.streams ? JSON.stringify(e.streams) : null,
            cat: null, noise: 0,
        };
    }

    add(vol, e) {
        const r = IndexWriter.row(vol, e);
        if (!r.is_dir && !r.is_stream && !r.is_virtual) {
            // Kind by name (the signature is added while hashing) and the set-aside test, kept as columns so
            // "What's on this drive" never has to work them out row by row.
            const C = contentsMod();
            r.cat = C.catOf(r.ext, null);
            r.noise = C.isNoise(r.allocated, r.name, r.size, this._lens.get(vol) || 0, r.modified, this._cutoff);
        }
        this.buf.push(r);
        if (this.buf.length >= BATCH) this.flush();
    }
    flush() {
        if (!this.buf.length) return;
        const rows = this.buf; this.buf = [];
        this._insMany(rows);
    }

    /**
     * Link every entry to its folder, add the virtual folders, count children,
     * and fill in full paths. Safe to run again after more entries are added
     * (only entries not linked yet are visited; counts are added to).
     * Sync form (small indexes, tests); buildIndex uses finishVolumeAsync so a
     * volume with millions of entries never holds the worker for long.
     * o: { orphanKey, freeRuns (array or iterable of { off, len }), problems (array, gets a FREE note on error) }
     */
    finishVolume(vol, o) {
        const it = this._finishSteps(vol, o);
        while (!it.next().done) { /* run every step */ }
    }
    async finishVolumeAsync(vol, o, tick) {
        const it = this._finishSteps(vol, o);
        for (let s = it.next(); !s.done; s = it.next()) if (tick) await tick(s.value);
    }

    *_finishSteps(vol, o) {
        this.flush();
        const db = this.db;
        const opt = o || {};
        const P = (step, done, total) => ({ phase: 'finish', vol, step, done, total: total || 0 });
        const root = db.prepare("SELECT id, key FROM entries WHERE vol = ? AND kind = 'root'").get(vol);
        if (!root) throw new IndexError('NO_ROOT', 'The file system root was not found.');
        const orphanKey = opt.orphanKey;
        this._ins.run(IndexWriter.row(vol, { key: orphanKey, parentKey: root.key, name: ORPHANS_NAME, isDir: true, isVirtual: true, kind: 'orphans', allocated: true, contentReadable: 'all' }));

        // 1. Unallocated space: free runs joined into pieces of ≤ 256 MiB / ≤ 4096 runs, in disk order.
        if (opt.freeRuns) {
            this._ins.run(IndexWriter.row(vol, { key: UNALLOC_KEY, parentKey: root.key, name: UNALLOC_NAME, isDir: true, isVirtual: true, kind: 'unalloc', allocated: true, contentReadable: 'all' }));
            let cur = null, n = 0;
            const out = [];
            const push = () => {
                if (!cur) return;
                const first = cur.runs[0], last = cur.runs[cur.runs.length - 1];
                out.push(IndexWriter.row(vol, {
                    key: `u${first.off}`, parentKey: UNALLOC_KEY, name: `Unalloc_${first.off}_${last.off + last.len}`,
                    isVirtual: true, kind: 'unalloc-chunk', size: cur.size, allocated: true, contentReadable: 'all',
                    contentNote: `Free space: ${cur.runs.length} run(s) of clusters not in use by any file, joined in disk order.`,
                    loc: { runs: cur.runs },
                }));
                cur = null;
            };
            try {
                for (const r of opt.freeRuns) {
                    if (!r) { yield P('free', n, 0); continue; }      // pause point from the reader
                    if (!cur) cur = { runs: [], size: 0 };
                    cur.runs.push({ off: r.off, len: r.len }); cur.size += r.len;
                    if (cur.size >= UNALLOC_MAX_BYTES || cur.runs.length >= UNALLOC_MAX_RUNS) push();
                    if (out.length >= 64) this._insMany(out.splice(0));
                    if (++n % 65536 === 0) yield P('free', n, 0);
                }
            } catch (e) {
                if (Array.isArray(opt.problems)) opt.problems.push({ code: 'FREE', message: 'Free space could not be mapped in full: ' + ((e && e.message) || e) });
            }
            push();
            this._insMany(out.splice(0));
        }

        // 2. Every folder of the volume in memory: key → { id, parent key, name, path, trash }.
        const C = contentsMod();
        const dirs = new Map();
        const pageDirs = db.prepare('SELECT id, key, parent_key, name, path, parent, orphan, trash FROM entries WHERE id > ? AND +vol = ? AND is_dir = 1 ORDER BY id LIMIT 20000');
        for (let last = 0; ;) {
            const rows = pageDirs.all(last, vol);
            if (!rows.length) break;
            for (const r of rows) {
                last = r.id;
                dirs.set(r.key, { id: r.id, pk: r.parent_key, name: r.name, path: r.path, parent: r.parent, orphan: r.orphan, trash: r.trash });
            }
            yield P('folders', dirs.size, 0);
        }
        const rootD = dirs.get(root.key);
        rootD.path = rootD.path == null ? '' : rootD.path; rootD.parent = null; rootD.pk = null; rootD.trash = 0;
        const orph = dirs.get(orphanKey);
        const tn = (name) => (C.isTrashName(name) ? 1 : 0);
        // A folder reference that matches nothing, a loop of folders, or a chain deeper than 512: list it
        // with the orphans (never dropped).
        const orphanize = (d) => { d.parent = orph.id; d.pk = orphanKey; d.orphan = 1; d.path = orph.path + '\\' + d.name; d.trash = tn(d.name); };
        const resolve = (d) => {
            if (d.path != null) return d;
            const chain = [], on = new Set();
            let cur = d;
            while (cur.path == null) {
                if (on.has(cur) || chain.length >= 512) { orphanize(cur); break; }
                const p = cur.pk != null ? dirs.get(cur.pk) : null;
                if (!p) { orphanize(cur); break; }
                chain.push(cur); on.add(cur);
                cur = p;
            }
            for (let i = chain.length - 1; i >= 0; i--) {
                const x = chain[i];
                if (x.path != null) continue;
                const p = dirs.get(x.pk);
                x.parent = p.id; x.path = p.path + '\\' + x.name; x.trash = p.trash || tn(x.name) ? 1 : 0;
            }
            return d;
        };
        resolve(orph);

        // 3. One pass over the entries not linked yet (path IS NULL), in id order, in small transactions.
        // (+vol keeps SQLite on the id order instead of the (vol, key) index, which would sort every page.)
        const start = this._doneUpTo.get(vol) || 0;
        const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
        const page = db.prepare(`SELECT id, key, parent_key, name, is_dir, is_stream, is_virtual, allocated, orphan, kind
            FROM entries WHERE id > ? AND +vol = ? AND path IS NULL ORDER BY id LIMIT 5000`);
        const upd = db.prepare('UPDATE entries SET parent = ?, parent_key = ?, orphan = ?, path = ?, trash = ? WHERE id = ?');
        const kids = new Map();     // folder id → [children, deleted children]
        const vc = { entries: 0, folders: 0, files: 0, streams: 0, deleted: 0, orphans: 0 };
        let lastId = start, done = 0;
        const linkPage = db.transaction((rows) => {
            for (const r of rows) {
                let parent, pk, orphan = r.orphan ? 1 : 0, path, trash;
                if (r.kind === 'root') { parent = null; pk = null; path = rootD.path; trash = 0; }
                else if (r.is_dir && dirs.has(r.key)) {
                    const d = resolve(dirs.get(r.key));
                    parent = d.parent; pk = d.pk; path = d.path; trash = d.trash; if (d.orphan) orphan = 1;
                } else {
                    const p = r.parent_key != null ? dirs.get(r.parent_key) : null;
                    if (p) { resolve(p); parent = p.id; pk = r.parent_key; path = p.path + '\\' + r.name; trash = p.trash || tn(r.name) ? 1 : 0; }
                    else { parent = orph.id; pk = orphanKey; orphan = 1; path = orph.path + '\\' + r.name; trash = tn(r.name); }
                }
                upd.run(parent, pk, orphan, path, trash, r.id);
                if (!r.is_stream && parent != null) {
                    const k = kids.get(parent);
                    if (k) { k[0]++; if (!r.allocated) k[1]++; } else kids.set(parent, [1, r.allocated ? 0 : 1]);
                }
                vc.entries++;
                if (r.is_dir && !r.is_virtual) vc.folders++;
                if (!r.is_dir && !r.is_stream && !r.is_virtual) vc.files++;
                if (r.is_stream) vc.streams++;
                if (!r.allocated && !r.is_virtual) vc.deleted++;
                if (orphan) vc.orphans++;
                lastId = r.id;
            }
        });
        for (;;) {
            const rows = page.all(lastId, vol);
            if (!rows.length) break;
            linkPage(rows);
            done += rows.length;
            yield P('link', done, Math.max(done, maxId - start));
        }
        this._doneUpTo.set(vol, lastId);

        // 4. Children per folder (added to what an earlier run counted).
        const addKids = db.prepare('UPDATE entries SET child_count = child_count + ?, deleted_count = deleted_count + ? WHERE id = ?');
        const kidRows = [...kids];
        const writeKids = db.transaction((rows) => { for (const [id, k] of rows) addKids.run(k[0], k[1], id); });
        for (let i = 0; i < kidRows.length; i += 10000) {
            writeKids(kidRows.slice(i, i + 10000));
            yield P('counts', Math.min(kidRows.length, i + 10000), kidRows.length);
        }

        // 5. Volume counts.
        const prev = J(db.prepare('SELECT counts FROM volumes WHERE vol = ?').pluck().get(vol), null) || {};
        const c = {};
        for (const k of Object.keys(vc)) c[k] = (Number(prev[k]) || 0) + vc[k];
        db.prepare('UPDATE volumes SET counts = ? WHERE vol = ?').run(JSON.stringify(c), vol);
    }
}

/** Indexes for the "What's on this drive" lists. Each statement is one step (a few seconds on millions of entries). */
function* contentIndexSteps(db) {
    for (let i = 0; i < CONTENT_INDEXES.length; i++) {
        yield { phase: 'finish', step: 'lists', done: i, total: CONTENT_INDEXES.length };
        db.exec(CONTENT_INDEXES[i]);
    }
}
function ensureContentIndexes(db) { for (const _ of contentIndexSteps(db)) { /* run */ } }

/**
 * Build the whole index. o.tick({ phase, vol, done, total }) is awaited often
 * (progress); o.shouldCancel() → stop with code CANCELLED; o.onVolume(vol) after
 * each volume is browsable. Returns summary(db).
 */
async function buildIndex(db, src, o) {
    const opt = o || {};
    const w = new IndexWriter(db);
    const check = () => { if (opt.shouldCancel && opt.shouldCancel()) throw new IndexError('CANCELLED', 'Stopped by the user.'); };
    const tick = async (p) => { check(); if (opt.tick) await opt.tick(p); };
    w.meta('format', INDEX_FORMAT);
    w.meta('version', String(INDEX_VERSION));
    w.meta('state', 'indexing');
    w.meta('startedAt', new Date().toISOString());
    const vr = readVolumes(src);
    w.meta('layout', { scheme: vr.scheme, sectorSize: vr.sectorSize, diskGuid: vr.diskGuid || null, mediaSize: src.size, gaps: vr.gaps, problems: vr.problems });
    const vols = vr.volumes.map((v, i) => Object.assign({ vol: i + 1 }, v));
    for (const v of vols) w.volume(Object.assign({}, v, { state: v.status === 'readable' ? 'pending' : 'not_read' }));
    for (const v of vols) {
        if (v.status !== 'readable') continue;
        await tick({ phase: 'walk', vol: v.vol, done: 0, total: 0 });
        const vsrc = subSource(src, v.startOffset, v.lengthBytes);
        let fsx;
        try { fsx = openFs(vsrc, v.fileSystem); } catch (e) {
            w.volumeState(v.vol, 'error', [{ code: e.code || 'OPEN', message: e.message }]);
            continue;
        }
        w.volumeState(v.vol, 'indexing', [], fsx.info);
        const isNtfs = fsKind(v.fileSystem) === 'ntfs';
        let res;
        try {
            res = await fsx.walk((e) => w.add(v.vol, e), {
                tick: (d, t) => tick({ phase: 'walk', vol: v.vol, done: d, total: t || 0 }),
            });
        } catch (e) {
            w.flush();
            if (e && e.code === 'CANCELLED') throw e;
            w.volumeState(v.vol, 'error', [{ code: e.code || 'WALK', message: e.message }]);
            continue;
        }
        let free = [];
        try { free = fsx.freeRunsIter ? fsx.freeRunsIter() : fsx.freeRuns(); } catch (e) { res.problems = (res.problems || []).concat([{ code: 'FREE', message: 'Free space could not be mapped: ' + e.message }]); }
        if (!Array.isArray(res.problems)) res.problems = [];
        await w.finishVolumeAsync(v.vol, { orphanKey: isNtfs ? NTFS_ORPHANS : FAT_ORPHANS, freeRuns: free, problems: res.problems }, tick);
        w.volumeState(v.vol, 'indexed', res.problems || [], fsx.info);
        if (opt.onVolume) await opt.onVolume(v.vol);
        if (!isNtfs && opt.fatOrphans !== false) {
            // Lost FAT entries in free clusters (deleted folders whose parent is gone).
            const known = new Set(db.prepare('SELECT entry_ref FROM entries WHERE vol = ? AND entry_ref IS NOT NULL').pluck().all(v.vol));
            try {
                await fsx.scanOrphans(known, (e) => w.add(v.vol, e), { tick: (d, t) => tick({ phase: 'orphans', vol: v.vol, done: d, total: t }) });
            } catch (e) {
                w.flush();
                if (e && e.code === 'CANCELLED') throw e;
                res.problems = (res.problems || []).concat([{ code: 'ORPHANS', message: 'The search for lost entries stopped: ' + e.message }]);
            }
            await w.finishVolumeAsync(v.vol, { orphanKey: FAT_ORPHANS, freeRuns: null }, tick);
            w.volumeState(v.vol, 'indexed', fsx.problems || res.problems || [], fsx.info);
            if (opt.onVolume) await opt.onVolume(v.vol);
        }
    }
    for (const p of contentIndexSteps(db)) await tick(p);
    w.meta('state', 'ready');
    w.meta('finishedAt', new Date().toISOString());
    return summary(db);
}

// ─── reader ─────────────────────────────────────────────────────────────
const J = (s, d) => { if (s == null) return d; try { return JSON.parse(s); } catch (_) { return d; } };

function shapeEntry(r, full) {
    if (!r) return null;
    const o = {
        id: r.id, vol: r.vol, parent: r.parent, name: r.name, shortName: r.short_name, ext: r.ext,
        isDir: !!r.is_dir, isStream: !!r.is_stream, isVirtual: !!r.is_virtual, kind: r.kind,
        size: r.size, allocated: !!r.allocated, orphan: !!r.orphan, parentDeleted: !!r.parent_deleted,
        entryRef: r.entry_ref, seq: r.seq, linkOf: r.link_of, attrs: r.attrs,
        compressed: !!(r.flags & FLAG.compressed), encrypted: !!(r.flags & FLAG.encrypted), sparse: !!(r.flags & FLAG.sparse),
        created: r.created, modified: r.modified, accessed: r.accessed, changed: r.changed,
        readable: r.readable, note: r.note, dirNote: r.dir_note, childCount: r.child_count, deletedCount: r.deleted_count,
        path: r.path, md5: r.md5, sha1: r.sha1, hashState: r.hash_state, sig: r.sig,
        sigMatch: r.sig_match == null ? null : !!r.sig_match, hasStreams: !!r.streams,
        key: r.key,     // stable locator in the volume (survives a rebuild; ids do not)
    };
    if (full) {
        o.streamOf = r.stream_of;
        o.rawTimes = J(r.times, null);
        o.streams = J(r.streams, null);
    }
    return o;
}

function meta(db) {
    const out = {};
    for (const r of db.prepare('SELECT k, v FROM meta').all()) out[r.k] = r.k === 'layout' ? J(r.v, null) : r.v;
    return out;
}

function listVolumes(db) {
    return db.prepare('SELECT * FROM volumes ORDER BY vol').all().map(v => {
        const root = db.prepare("SELECT id FROM entries WHERE vol = ? AND kind = 'root'").get(v.vol);
        return {
            vol: v.vol, label: v.label, typeName: v.type_name, startOffset: v.start_offset, lengthBytes: v.length,
            fileSystem: v.file_system, status: v.status, statusText: v.status_text, state: v.state,
            info: J(v.info, null), problems: J(v.problems, []), counts: J(v.counts, null),
            rootId: root ? root.id : null,
        };
    });
}

const SORTS = { name: 'name_lc', size: 'size', modified: 'modified', created: 'created', accessed: 'accessed', changed: 'changed', entry: 'CAST(entry_ref AS INTEGER)', type: 'ext' };

/**
 * One page of a folder. o: { offset, limit (≤ 1000), showDeleted (true),
 * streams (false), sort (name|size|modified|created|accessed|changed|entry|type), desc }.
 * Folders come first; virtual folders last. Returns { total, rows }.
 */
function hasTable(db, name) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/** Hash match (hs_hit) and NSRL (hs_nsrl) columns, when the derived tables exist. */
function derivedCols(db) {
    const hit = hasTable(db, 'hs_hit'), ns = hasTable(db, 'hs_nsrl');
    return {
        hit, ns,
        sql: (hit ? ', (SELECT COUNT(*) FROM hs_hit h WHERE h.entry_id = entries.id) AS hit_n' : '')
            + (ns ? ', (SELECT algos FROM hs_nsrl n WHERE n.entry_id = entries.id) AS nsrl_algos' : ''),
    };
}
function addDerived(o, r) {
    if (r.hit_n !== undefined) o.hits = r.hit_n || 0;
    if (r.nsrl_algos !== undefined) o.nsrl = r.nsrl_algos || null;
    return o;
}

function listChildren(db, parentId, o) {
    const opt = o || {};
    const where = ['parent = ?'];
    const args = [parentId];
    if (!opt.streams) where.push('is_stream = 0');
    if (opt.showDeleted === false) where.push('allocated = 1');
    const d = derivedCols(db);
    const col = SORTS[opt.sort] || SORTS.name;
    const dir = opt.desc ? 'DESC' : 'ASC';
    const limit = Math.max(1, Math.min(1000, opt.limit | 0 || 200));
    const offset = Math.max(0, opt.offset | 0);
    const nsrlCond = 'EXISTS (SELECT 1 FROM hs_nsrl n WHERE n.entry_id = entries.id)'
        + (d.hit ? ' AND NOT EXISTS (SELECT 1 FROM hs_hit h WHERE h.entry_id = entries.id)' : '');
    // NSRL known software files are hidden unless hideNsrl === false; the count hidden is returned.
    // A file with a hash match result is never hidden.
    let hiddenNsrl = 0;
    if (d.ns) {
        const w0 = where.join(' AND ');
        hiddenNsrl = db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE ${w0} AND ${nsrlCond}`).get(...args).n;
        if (opt.hideNsrl !== false) where.push('NOT (' + nsrlCond + ')');
        else hiddenNsrl = 0;
    }
    const w = where.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE ${w}`).get(...args).n;
    // Unallocated pieces are added in disk order, so by name they sort by id (not as text).
    const chunkOrder = col === SORTS.name ? `CASE WHEN kind = 'unalloc-chunk' THEN id END ${dir}, ` : '';
    const rows = db.prepare(`SELECT *${d.sql} FROM entries WHERE ${w}
        ORDER BY is_virtual ASC, is_dir DESC, ${chunkOrder}${col} IS NULL, ${col} ${dir}, name_lc ASC, id ASC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    const out = { total, rows: rows.map(r => addDerived(shapeEntry(r, false), r)) };
    if (d.ns) out.hiddenNsrl = hiddenNsrl;
    return out;
}

/**
 * Sub-folders of one folder (for the tree), at most `max` (500). When there are more, the last row is
 * { more: true, id: null, parent, shown, total } — the folder's own list (listChildren) pages through all.
 */
const TREE_MAX = 500;
function treeChildren(db, parentId, max) {
    const lim = Math.max(1, max | 0 || TREE_MAX);
    const rows = db.prepare(`SELECT * FROM entries WHERE parent = ? AND is_stream = 0 AND is_dir = 1 AND is_virtual = 0
        ORDER BY name_lc ASC, id ASC LIMIT ?`).all(parentId, lim + 1);
    // VIPER's own folders ($OrphanFiles, Unallocated space) are always listed, after the rest.
    const virt = db.prepare(`SELECT * FROM entries WHERE parent = ? AND is_stream = 0 AND is_dir = 1 AND is_virtual = 1
        ORDER BY name_lc ASC, id ASC`).all(parentId).map(r => shapeEntry(r, false));
    if (rows.length <= lim) return rows.map(r => shapeEntry(r, false)).concat(virt);
    const total = db.prepare('SELECT COUNT(*) FROM entries WHERE parent = ? AND is_stream = 0 AND is_dir = 1 AND is_virtual = 0').pluck().get(parentId);
    const out = rows.slice(0, lim).map(r => shapeEntry(r, false));
    out.push({ more: true, id: null, parent: parentId, shown: lim, total });
    return out.concat(virt);
}

function getEntry(db, id) { return shapeEntry(db.prepare('SELECT * FROM entries WHERE id = ?').get(id), true); }

/** Alternate data streams of one entry. */
function streamsOf(db, id) {
    const e = db.prepare('SELECT vol, key FROM entries WHERE id = ?').get(id);
    if (!e) return [];
    return db.prepare('SELECT * FROM entries WHERE vol = ? AND stream_of = ? ORDER BY name_lc').all(e.vol, e.key).map(r => shapeEntry(r, false));
}

function summary(db, o) {
    // Totals from each partition's stored counts (written when it was linked); a partition still being
    // read (or stopped part way) is counted row by row (o.countVol(vol, count) may reuse a recent count).
    const vols = listVolumes(db);
    const t = { entries: 0, folders: 0, files: 0, streams: 0, deleted: 0, orphans: 0 };
    const add = (c) => { for (const k of Object.keys(t)) t[k] += Number(c && c[k]) || 0; };
    const any = db.prepare('SELECT 1 FROM entries WHERE vol = ? LIMIT 1').pluck();
    const count = db.prepare(`SELECT COUNT(*) AS entries, SUM(is_dir = 1 AND is_virtual = 0) AS folders,
        SUM(is_dir = 0 AND is_stream = 0 AND is_virtual = 0) AS files, SUM(is_stream) AS streams,
        SUM(allocated = 0 AND is_virtual = 0) AS deleted, SUM(orphan) AS orphans FROM entries WHERE vol = ?`);
    const countVol = o && o.countVol ? (vol) => o.countVol(vol, () => count.get(vol)) : (vol) => count.get(vol);
    for (const v of vols) {
        if (v.counts && v.state === 'indexed') add(v.counts);
        else if (any.get(v.vol)) add(countVol(v.vol));
    }
    return { meta: meta(db), totals: t, volumes: vols };
}

// ─── content ────────────────────────────────────────────────────────────
class ImageReader {
    constructor(src, db) { this.src = src; this.db = db; this._fs = new Map(); }

    fsFor(vol) {
        if (this._fs.has(vol)) return this._fs.get(vol);
        const v = this.db.prepare('SELECT * FROM volumes WHERE vol = ?').get(vol);
        if (!v) throw new IndexError('NO_VOLUME', 'Unknown volume.');
        const vsrc = subSource(this.src, v.start_offset, v.length);
        const out = { vsrc, fs: openFs(vsrc, v.file_system), kind: fsKind(v.file_system) };
        this._fs.set(vol, out);
        return out;
    }

    /** Bytes [offset, offset + length) of one entry's content (never past its size). */
    read(id, offset, length) {
        const r = this.db.prepare('SELECT vol, size, allocated, kind, is_dir, loc FROM entries WHERE id = ?').get(id);
        if (!r) throw new IndexError('NO_ENTRY', 'Unknown entry.');
        const off = Math.max(0, Number(offset) || 0);
        const len = Math.max(0, Math.min(Number(length) || 0, r.size - off));
        if (!len || r.is_dir) return Buffer.alloc(0);
        const loc = J(r.loc, null);
        if (!loc) return Buffer.alloc(0);
        const v = this.fsFor(r.vol);
        if (r.kind === 'unalloc-chunk') return readRuns(v.vsrc, loc.runs, off, len);
        if (v.kind === 'ntfs') return v.fs.read(loc, off, len);
        return v.fs.read(loc, r.size, !!r.allocated, off, len);
    }
}

module.exports = {
    buildIndex, IndexWriter, ImageReader, IndexError, createSchema, openFs,
    listVolumes, listChildren, treeChildren, getEntry, streamsOf, summary, meta, hasTable, shapeEntry,
    INDEX_FORMAT, INDEX_VERSION, UNALLOC_KEY, ORPHANS_NAME, UNALLOC_NAME,
    contentIndexSteps, ensureContentIndexes, CONTENT_INDEXES, FILES_WHERE,
};
