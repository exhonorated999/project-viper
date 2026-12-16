/**
 * Computer Parser — FAT12 / FAT16 / FAT32 reader (pure JS, read-only)
 * ─────────────────────────────────────────────────────────────────────────
 * src: { size, read(offset, length) } covering ONE volume (offset 0 = boot sector).
 *
 * new FatFs(src) -> .info  (kind, cluster size, label, serial …)
 * await fs.walk(onEntry, { tick })  calls onEntry(entry) for every directory
 *   entry, allocated and deleted, parents before children:
 *   { key, parentKey, entryRef (TSK-compatible entry number), name, shortName,
 *     isDir, size, allocated, attrs, times { created, modified, accessed }
 *     (each { raw, ms } — ms = the stored local clock fields read as UTC;
 *     basis 'local-unknown' because FAT stores no time zone), loc { c },
 *     contentReadable 'all'|'partial'|'none'|'unknown', contentNote, dirEntryOffset }
 *   Volume label slots are listed too, as TSK does: name "<LABEL> (Volume Label
 *   Entry)", kind 'volume-label', size 0, contentReadable 'none'.
 * fs.contentRuns(loc, size, allocated) -> { runs [{ off, len }], readable, note }
 * fs.read(loc, size, allocated, offset, length) -> Buffer
 *
 * Deleted files: FAT clears the cluster chain on delete, so content is read
 * from the start cluster onward in one run (the usual assumption). That is
 * stated in contentNote; it is never presented as certain.
 */
'use strict';

const { fatKind } = require('./volumes');

const ROOT_INODE = 2;
const FIRST_INODE = 3;

class FatError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function dosTime(date, time, tenth) {
    const raw = { date, time };
    if (tenth != null) raw.tenth = tenth;
    if (!date) return { raw: fmtRaw(raw), ms: null };
    const y = 1980 + (date >> 9), mo = (date >> 5) & 0xf, d = date & 0x1f;
    const h = time != null ? time >> 11 : 0, mi = time != null ? (time >> 5) & 0x3f : 0, s = time != null ? (time & 0x1f) * 2 : 0;
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return { raw: fmtRaw(raw), ms: null, invalid: true };
    let ms = Date.UTC(y, mo - 1, d, h, mi, s);
    if (tenth) ms += Math.min(199, tenth) * 10;
    return { raw: fmtRaw(raw), ms };
}
function fmtRaw(r) {
    const h4 = (n) => '0x' + n.toString(16).padStart(4, '0');
    return `date ${h4(r.date)}` + (r.time != null ? ` time ${h4(r.time)}` : '') + (r.tenth != null ? ` tenth ${r.tenth}` : '');
}

function lfnChecksum(b, o) {
    let s = 0;
    for (let i = 0; i < 11; i++) s = (((s & 1) << 7) + (s >> 1) + b[o + i]) & 0xff;
    return s;
}

function lfnPart(b, o) {
    const u = Buffer.concat([b.subarray(o + 1, o + 11), b.subarray(o + 14, o + 26), b.subarray(o + 28, o + 32)]);
    let s = '';
    for (let i = 0; i + 1 < u.length; i += 2) {
        const c = u.readUInt16LE(i);
        if (c === 0x0000 || c === 0xffff) break;
        s += String.fromCharCode(c);
    }
    return s;
}

function shortName(b, o, deleted) {
    const nt = b[o + 12];
    let base = b.toString('latin1', o, o + 8).replace(/ +$/, '');
    let ext = b.toString('latin1', o + 8, o + 11).replace(/ +$/, '');
    if (b[o] === 0x05) base = '\u00e5' + base.slice(1);
    if (deleted) base = '_' + base.slice(1);
    if (nt & 0x08) base = base.toLowerCase();
    if (nt & 0x10) ext = ext.toLowerCase();
    return ext ? `${base}.${ext}` : base;
}

// ─── "likely a directory entry" (same rules as The Sleuth Kit's full test) ──
const is83 = (c) => !(c < 0x20 || c === 0x22 || (c >= 0x2a && c <= 0x2c) || c === 0x2e || c === 0x2f
    || (c >= 0x3a && c <= 0x3f) || (c >= 0x5b && c <= 0x5d) || c === 0x7c);
const isTime = (x) => (x & 0x1f) <= 30 && ((x >> 5) & 0x3f) <= 59 && (x >> 11) <= 23;
// Latest plausible year: TSK stops at 2037 (32-bit time); never earlier than next year.
const MAX_YEAR_FIELD = Math.max(2037, new Date().getUTCFullYear() + 1) - 1980;
const isDate = (x) => { const d = x & 0x1f, m = (x >> 5) & 0xf; return d >= 1 && d <= 31 && m >= 1 && m <= 12 && (x >> 9) <= MAX_YEAR_FIELD; };
function is83Name(b, o) {
    const n0 = b[o];
    if (n0 !== 0x05 && n0 !== 0x2e && !is83(n0)) return false;
    if (n0 === 0x20) return false;
    if (b[o + 1] === 0x2e) { if (n0 !== 0x2e) return false; } else if (!is83(b[o + 1])) return false;
    for (let i = 2; i < 11; i++) if (!is83(b[o + i])) return false;
    if ((b[o + 11] & 0x08) !== 0x08) {
        for (let i = 1; i < 7; i++) if (b[o + i] === 0x20 && b[o + i + 1] !== 0x20) return false;
        if (b[o + 9] === 0x20 && b[o + 10] !== 0x20) return false;
    }
    return true;
}

/** Full test for a 32-byte slot in space not known to be a folder (free clusters, deleted folders). */
function isDentry(b, o, fs) {
    const attr = b[o + 11];
    if ((attr & 0x0f) === 0x0f) { const seq = b[o]; return !(seq > 0x4f && seq !== 0xe5); }
    if (b[o + 12] & ~0x18) return false;
    if (attr & ~0x3f) return false;
    if ((attr & 0x08) && (attr & 0x31)) return false;
    const ctime = b.readUInt16LE(o + 14), cdate = b.readUInt16LE(o + 16), adate = b.readUInt16LE(o + 18);
    const wtime = b.readUInt16LE(o + 22), wdate = b.readUInt16LE(o + 24);
    if (ctime && !isTime(ctime)) return false;
    if (wtime && !isTime(wtime)) return false;
    if (cdate && !isDate(cdate)) return false;
    if (b[o + 13] > 200) return false;
    if (adate && !isDate(adate)) return false;
    if (wdate && !isDate(wdate)) return false;
    // TSK always joins the high word (FAT12/16 too), and "end of chain" is the masked EOF range only.
    const clust = ((b.readUInt16LE(o + 20) << 16) >>> 0) + b.readUInt16LE(o + 26);
    const eofMin = fs.kind === 'FAT32' ? 0x0ffffff8 : fs.kind === 'FAT16' ? 0xfff8 : 0xff8;
    if (clust > fs.maxCluster && !(clust >= eofMin && clust <= 0x0fffffff)) return false;
    const size = b.readUInt32LE(o + 28);
    if (size > fs.clusterCount * fs.clusterSize) return false;
    if (size > 0 && clust === 0) return false;
    if (!is83Name(b, o)) return false;
    if (!ctime && !wtime && !cdate && !adate && !wdate && !clust && !size) return false;
    return true;
}

/** Key of the virtual folder that holds entries found in free space with no known parent folder. */
const ORPHAN_KEY = 'f-orphans';
const ORPHANS_MAX = 1000000;     // lost entries kept from free space (memory bound on very large volumes)

class FatFs {
    constructor(src) {
        this.src = src;
        const b = src.read(0, 512);
        const k = fatKind(b);
        if (!k) throw new FatError('NOT_FAT', 'No FAT boot sector at the start of this volume.');
        this.kind = k.kind;
        this.bps = k.bytesPerSector;
        this.spc = k.sectorsPerCluster;
        this.clusterSize = this.bps * this.spc;
        this.rsv = k.reservedSectors;
        this.nf = k.fatCount;
        this.fatSecs = k.fatSectors;
        this.totalSecs = k.totalSectors;
        this.rootEntries = k.rootEntries;
        this.rootSecs = Math.ceil((this.rootEntries * 32) / this.bps);
        this.fatStart = this.rsv * this.bps;
        this.inodeBaseSector = this.rsv + this.nf * this.fatSecs;           // TSK "firstdatasect"
        this.rootStartSector = this.inodeBaseSector;                         // FAT12/16 fixed root
        this.dataStartSector = this.inodeBaseSector + this.rootSecs;
        this.clusterCount = k.clusters;
        this.maxCluster = this.clusterCount + 1;
        this.eps = this.bps / 32;
        const is32 = this.kind === 'FAT32';
        this.rootCluster = is32 ? b.readUInt32LE(44) : 0;
        const lo = is32 ? 64 : 36;
        this.serial = b[lo + 2] === 0x29 ? b.readUInt32LE(lo + 3).toString(16).toUpperCase().padStart(8, '0').replace(/(.{4})/, '$1-') : null;
        this.bootLabel = b[lo + 2] === 0x29 ? b.toString('latin1', lo + 7, lo + 18).replace(/ +$/, '') : null;
        this.dirLabel = null;
        this.problems = [];
        this._fatCache = new Map();
    }

    get info() {
        return {
            fileSystem: this.kind, bytesPerSector: this.bps, sectorsPerCluster: this.spc, clusterSize: this.clusterSize,
            clusterCount: this.clusterCount, fatCount: this.nf, serial: this.serial,
            label: this.dirLabel || (this.bootLabel && this.bootLabel !== 'NO NAME' ? this.bootLabel : null),
            bootLabel: this.bootLabel, rootCluster: this.rootCluster || null, timeBasis: 'local-unknown',
            timeBasisLabel: 'FAT stores the clock of the computer that wrote the file, with no time zone',
        };
    }

    // ─── FAT table ──────────────────────────────────────────────────────
    _fatBytes(off, len) {
        const BLK = 65536;
        const out = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
            const p = off + got, bi = Math.floor(p / BLK), within = p - bi * BLK;
            let blk = this._fatCache.get(bi);
            if (!blk) {
                blk = this.src.read(this.fatStart + bi * BLK, Math.min(BLK, this.fatSecs * this.bps - bi * BLK));
                this._fatCache.set(bi, blk);
                if (this._fatCache.size > 256) this._fatCache.delete(this._fatCache.keys().next().value);
            }
            const n = Math.min(len - got, blk.length - within);
            if (n <= 0) break;
            blk.copy(out, got, within, within + n);
            got += n;
        }
        return out;
    }
    _fatBlock(bi) {
        let blk = this._fatCache.get(bi);
        if (!blk) {
            blk = this.src.read(this.fatStart + bi * 65536, Math.min(65536, this.fatSecs * this.bps - bi * 65536));
            this._fatCache.set(bi, blk);
            if (this._fatCache.size > 256) this._fatCache.delete(this._fatCache.keys().next().value);
        }
        return blk;
    }
    next(c) {
        // FAT32/16 entries never straddle a 64 KiB block: read straight from the cached block (hot path).
        if (this.kind === 'FAT32' || this.kind === 'FAT16') {
            const w = this.kind === 'FAT32' ? 4 : 2, p = c * w, bi = p >>> 16, within = p & 0xffff;
            const blk = this._fatBlock(bi);
            if (within + w > blk.length) return 0;
            return w === 4 ? blk.readUInt32LE(within) & 0x0fffffff : blk.readUInt16LE(within);
        }
        const v = this._fatBytes(c + (c >> 1), 2).readUInt16LE(0);
        return c & 1 ? v >> 4 : v & 0xfff;
    }
    isEnd(v) { return this.kind === 'FAT32' ? v >= 0x0ffffff8 : this.kind === 'FAT16' ? v >= 0xfff8 : v >= 0xff8; }
    isBad(v) { return this.kind === 'FAT32' ? v === 0x0ffffff7 : this.kind === 'FAT16' ? v === 0xfff7 : v === 0xff7; }
    validCluster(c) { return c >= 2 && c <= this.maxCluster; }

    /** Allocated chain from c. { clusters, complete, note } */
    chain(c, max) {
        const out = [];
        const seen = new Set();
        let cur = c;
        const lim = max || this.clusterCount;
        while (true) {
            if (!this.validCluster(cur)) return { clusters: out, complete: false, note: `The cluster chain points outside the volume (cluster ${cur}).` };
            if (seen.has(cur)) return { clusters: out, complete: false, note: 'The cluster chain loops.' };
            seen.add(cur); out.push(cur);
            if (out.length >= lim) return { clusters: out, complete: true };
            const n = this.next(cur);
            if (this.isEnd(n)) return { clusters: out, complete: true };
            if (n === 0) return { clusters: out, complete: false, note: 'The cluster chain ends at a free cluster.' };
            if (this.isBad(n)) return { clusters: out, complete: false, note: 'The cluster chain reaches a cluster marked bad.' };
            cur = n;
        }
    }

    clusterOffset(c) { return (this.dataStartSector + (c - 2) * this.spc) * this.bps; }

    /** Runs of free clusters [{ off, len }] (bytes, volume-relative), for the "Unallocated space" folder. */
    freeRuns() { return [...this.freeRunsIter()].filter(Boolean); }
    /**
     * The same runs one at a time, in disk order. A null now and then (every 1M clusters) is a pause
     * point for the caller (a large FAT has tens of millions of clusters).
     */
    freeRunsIter() {
        const self = this;
        return (function* () {
            let start = -1;
            for (let c = 2; c <= self.maxCluster + 1; c++) {
                const free = c <= self.maxCluster && self.next(c) === 0;
                if (free && start < 0) start = c;
                else if (!free && start >= 0) { yield { off: self.clusterOffset(start), len: (c - start) * self.clusterSize }; start = -1; }
                if ((c & 0xfffff) === 0) yield null;
            }
        })();
    }

    // ─── content ────────────────────────────────────────────────────────
    contentRuns(loc, size, allocated) {
        const c = loc && loc.c;
        if (!size) return { runs: [], readable: 'all' };
        const need = Math.ceil(size / this.clusterSize);
        if (!c) return { runs: [], readable: 'none', note: 'No start cluster is recorded.' };
        if (!this.validCluster(c)) return { runs: [], readable: 'none', note: `The start cluster (${c}) is outside the volume.` };
        let clusters, readable = 'all', note;
        if (allocated) {
            const ch = this.chain(c, need);
            clusters = ch.clusters;
            if (!ch.complete || clusters.length < need) { readable = clusters.length ? 'partial' : 'none'; note = ch.note || `The cluster chain holds ${clusters.length} of ${need} clusters.`; }
        } else {
            clusters = [];
            let inUse = 0;
            for (let i = 0; i < need && this.validCluster(c + i); i++) { clusters.push(c + i); if (this.next(c + i) !== 0) inUse++; }
            if (clusters.length < need) { readable = 'partial'; note = 'The deleted file would run past the end of the volume.'; }
            else if (inUse === need) { readable = 'none'; note = 'Deleted. All clusters it would occupy are now in use by other data.'; }
            else if (inUse) { readable = 'partial'; note = `Deleted. ${(need - inUse).toLocaleString('en-US')} of ${need.toLocaleString('en-US')} clusters not in use by other files — may still have been overwritten. The other ${inUse.toLocaleString('en-US')} are now in use by other data. Read from the start cluster onward in one run (FAT does not keep the chain of a deleted file).`; }
            else { readable = 'unknown'; note = `Deleted. ${need.toLocaleString('en-US')} of ${need.toLocaleString('en-US')} clusters not in use by other files — may still have been overwritten. Read from the start cluster onward in one run (FAT does not keep the chain of a deleted file).`; }
        }
        const runs = [];
        for (const k of clusters) {
            const off = this.clusterOffset(k);
            const last = runs[runs.length - 1];
            if (last && last.off + last.len === off) last.len += this.clusterSize; else runs.push({ off, len: this.clusterSize });
        }
        // trim to size
        let left = size;
        for (const r of runs) { r.len = Math.min(r.len, left); left -= r.len; }
        return { runs: runs.filter(r => r.len > 0), readable, note };
    }

    read(loc, size, allocated, offset, length) {
        // Large files are read piece by piece; working out the runs walks every cluster, so keep the last few.
        const key = (loc && loc.c) + ':' + size + ':' + (allocated ? 1 : 0);
        if (!this._runsCache) this._runsCache = new Map();
        let runs = this._runsCache.get(key);
        if (!runs) {
            runs = this.contentRuns(loc, size, allocated).runs;
            this._runsCache.set(key, runs);
            if (this._runsCache.size > 16) this._runsCache.delete(this._runsCache.keys().next().value);
        }
        return readRuns(this.src, runs, offset, length);
    }

    // ─── directories ────────────────────────────────────────────────────
    _rootDir() {
        if (this.kind === 'FAT32') {
            const ch = this.chain(this.rootCluster);
            if (!ch.complete) this.problems.push({ code: 'ROOT', message: 'The root folder cluster chain is incomplete: ' + (ch.note || '') });
            return ch.clusters.map(c => ({ off: this.clusterOffset(c), len: this.clusterSize }));
        }
        return [{ off: this.rootStartSector * this.bps, len: this.rootSecs * this.bps }];
    }

    _dirRuns(c, allocated) {
        if (!this.validCluster(c)) return [];
        if (allocated) return this.chain(c).clusters.map(k => ({ off: this.clusterOffset(k), len: this.clusterSize }));
        // deleted folder: only the first cluster, and only if it still looks like this folder
        const off = this.clusterOffset(c);
        const b = this.src.read(off, 64);
        if (b.length < 64 || b.toString('latin1', 0, 11) !== '.          ' || b.toString('latin1', 32, 43) !== '..         ') return null;
        return [{ off, len: this.clusterSize }];
    }

    inodeFor(byteOff) {
        const sector = Math.floor(byteOff / this.bps);
        return (sector - this.inodeBaseSector) * this.eps + Math.floor((byteOff % this.bps) / 32) + FIRST_INODE;
    }

    /**
     * Walk every folder from the root. opts.tick() is awaited every 500 entries
     * (progress / cancel). Returns { entries, folders, problems }.
     */
    async walk(onEntry, opts) {
        const o = opts || {};
        let n = 0, folders = 0;
        onEntry({ key: 'f' + ROOT_INODE, parentKey: null, entryRef: String(ROOT_INODE), name: '', isDir: true, isRoot: true, size: 0, allocated: true, attrs: 0x10, times: {}, loc: { c: this.rootCluster || 0, root: true }, contentReadable: 'all' });
        const stack = [{ runs: this._rootDir(), key: 'f' + ROOT_INODE, depth: 0, allocated: true }];
        const seenDirs = new Set();
        while (stack.length) {
            const d = stack.pop();
            folders++;
            const ents = this._readDir(d.runs, !d.allocated);
            for (const e of ents) {
                if (e.label) {
                    if (d.depth === 0 && e.allocated && !this.dirLabel) this.dirLabel = e.labelText;
                    delete e.label; delete e.labelText;
                    e.parentKey = d.key;
                    if (!d.allocated) { e.allocated = false; e.parentDeleted = true; }
                    e.contentReadable = 'none';
                    e.contentNote = 'Volume label entry: a folder slot that holds the volume\'s name, not a file. It has no content.';
                    onEntry(e);
                    if (++n % 500 === 0 && o.tick) await o.tick(n);
                    continue;
                }
                e.parentKey = d.key;
                if (!d.allocated) { e.allocated = false; e.parentDeleted = true; }
                if (!e.isDir) {
                    const cr = this.contentRuns(e.loc, e.size, e.allocated);
                    e.contentReadable = cr.readable; if (cr.note) e.contentNote = cr.note;
                } else e.contentReadable = 'all';
                onEntry(e);
                if (++n % 500 === 0 && o.tick) await o.tick(n);
                if (e.isDir && e.loc.c && d.depth < 128) {
                    const id = e.loc.c + (e.allocated ? 'a' : 'd');
                    if (seenDirs.has(e.loc.c) && e.allocated) { this.problems.push({ code: 'LOOP', message: `Folder ${e.name} points to a cluster already read as another folder (cluster ${e.loc.c}).` }); continue; }
                    const runs = this._dirRuns(e.loc.c, e.allocated);
                    if (!runs) { e.dirNote = 'Deleted folder: its first cluster no longer holds this folder, so its contents could not be listed.'; continue; }
                    if (e.allocated) seenDirs.add(e.loc.c);
                    void id;
                    stack.push({ runs, key: e.key, depth: d.depth + 1, allocated: e.allocated });
                }
            }
        }
        return { entries: n, folders, problems: this.problems };
    }

    /**
     * Look through every free cluster for folder entries that no folder still
     * points to (deleted folders whose parent is gone). A sector counts only when
     * its first slot looks like a real entry; each slot is then checked on its own.
     * Entries already seen (knownRefs: Set of entryRef) are skipped.
     * An entry that sits in the first cluster of a found deleted folder is listed
     * inside that folder; the rest go in the virtual folder ORPHAN_KEY.
     * All found entries get allocated false, orphan true. Parents are emitted
     * before children. opts.tick(done, total) is awaited every 4096 clusters.
     * Returns { entries, topLevel, clustersScanned, sectorsMatched }.
     */
    async scanOrphans(knownRefs, onEntry, opts) {
        const o = opts || {};
        const BATCH = 256;
        const MAX_FOUND = o.maxFound || ORPHANS_MAX;
        let scanned = 0, matched = 0;
        const total = this.maxCluster - 1;
        const found = [];
        let sinceTick = 0;
        for (let c = 2; c <= this.maxCluster;) {
            // a run of free clusters, at most BATCH long
            if (this.next(c) !== 0) { c++; if (++sinceTick >= 4096) { sinceTick = 0; if (o.tick) await o.tick(c - 2, total); } continue; }
            let e = c + 1;
            while (e <= this.maxCluster && e - c < BATCH && this.next(e) === 0) e++;
            const base = this.clusterOffset(c);
            const buf = this.src.read(base, (e - c) * this.clusterSize);
            for (let k = c; k < e; k++) {
                const co = (k - c) * this.clusterSize;
                if (co >= buf.length) break;
                const runs = [];
                for (let s = 0; s < this.spc; s++) {
                    const so = co + s * this.bps;
                    if (so + 32 > buf.length) break;
                    if (!isDentry(buf, so, this)) continue;
                    matched++;
                    const last = runs[runs.length - 1];
                    if (last && last.off + last.len === base + so) last.len += this.bps;
                    else runs.push({ off: base + so, len: this.bps });
                }
                if (!runs.length) continue;
                for (const ent of this._readDir(runs, true)) {
                    if (ent.label || knownRefs.has(ent.entryRef)) continue;
                    knownRefs.add(ent.entryRef);
                    ent.allocated = false;
                    ent.orphan = true;
                    ent._cl = k;
                    found.push(ent);
                }
            }
            scanned += e - c;
            sinceTick += e - c;
            c = e;
            if (sinceTick >= 4096) { sinceTick = 0; if (o.tick) await o.tick(c - 2, total); }
            if (found.length >= MAX_FOUND) {
                this.problems.push({ code: 'ORPHANS_CAP', message: `The search for lost entries stopped at ${MAX_FOUND.toLocaleString('en-US')} entries (cluster ${c} of ${this.maxCluster}). Clusters after that were not searched.` });
                break;
            }
        }
        // Nest the way The Sleuth Kit does: in entry-number order, each found
        // folder not already placed is opened (its first cluster, if that cluster
        // is free) and walked down; everything reached is placed inside it. A
        // walk stops when it reaches an entry already placed. Entries reached
        // this way that the sector test above skipped are added too.
        const byRef = new Map(found.map(e => [e.entryRef, e]));
        const placed = new Set();
        const parent = new Map();
        const extra = [];
        const MAX_DEPTH = 128;
        const openDir = (d) => {
            const c = d.loc && d.loc.c;
            if (!this.validCluster(c) || this.next(c) !== 0) return [];
            return this._readDir([{ off: this.clusterOffset(c), len: this.clusterSize }], true);
        };
        const walkDir = (d, stack) => {
            for (const raw of openDir(d)) {
                if (raw.label) continue;
                let ent = byRef.get(raw.entryRef);
                if (placed.has(raw.entryRef)) return 'stop';
                placed.add(raw.entryRef);
                if (!ent && !knownRefs.has(raw.entryRef)) {
                    ent = raw; ent.allocated = false; ent.orphan = true;
                    byRef.set(ent.entryRef, ent); extra.push(ent);
                }
                if (ent && ent !== d && !parent.has(ent)) parent.set(ent, d);
                const node = ent || raw;
                if (node.isDir && stack.length < MAX_DEPTH && !stack.includes(node.entryRef)) {
                    stack.push(node.entryRef);
                    const r = walkDir(node, stack);
                    stack.pop();
                    if (r === 'stop') return 'stop';
                }
            }
            return 'cont';
        };
        let walked = 0;
        for (const ent of found) {
            if (placed.has(ent.entryRef)) continue;
            if (ent.isDir) walkDir(ent, [ent.entryRef]);
            if (++walked % 2000 === 0 && o.tick) await o.tick(total, total);
        }
        for (const ent of extra) { found.push(ent); knownRefs.add(ent.entryRef); }
        // A parent that is not ours to list (already in the folder tree) → top level.
        for (const [k, p] of parent) if (!byRef.has(p.entryRef) || byRef.get(p.entryRef) !== p) parent.delete(k);
        for (const ent of found) delete ent._cl;
        // Break cycles (lowest entry number becomes top level).
        const state = new Map();
        for (const ent of found) {
            if (state.has(ent)) continue;
            const pathSet = new Set(), chainArr = [];
            let cur = ent;
            while (cur && !state.has(cur) && !pathSet.has(cur)) { pathSet.add(cur); chainArr.push(cur); cur = parent.get(cur); }
            if (cur && pathSet.has(cur)) {
                const cyc = chainArr.slice(chainArr.indexOf(cur));
                const low = cyc.reduce((a, b) => (Number(b.entryRef) < Number(a.entryRef) ? b : a));
                parent.delete(low);
            }
            for (const x of chainArr) state.set(x, 1);
        }
        const kids = new Map();
        const tops = [];
        for (const ent of found) {
            const p = parent.get(ent);
            if (p) { ent.parentKey = p.key; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(ent); }
            else { ent.parentKey = ORPHAN_KEY; tops.push(ent); }
        }
        let n = 0;
        const stack = tops.slice().reverse();
        while (stack.length) {
            const ent = stack.pop();
            delete ent._cl;
            if (!ent.isDir) {
                const cr = this.contentRuns(ent.loc, ent.size, false);
                ent.contentReadable = cr.readable; if (cr.note) ent.contentNote = cr.note;
            } else ent.contentReadable = 'all';
            onEntry(ent);
            if (++n % 2000 === 0 && o.tick) await o.tick(total, total);
            const ks = kids.get(ent);
            if (ks) for (let i = ks.length - 1; i >= 0; i--) stack.push(ks[i]);
        }
        return { entries: n, topLevel: tops.length, clustersScanned: scanned, sectorsMatched: matched };
    }

    _readDir(runs, inDeleted) {
        const out = [];
        let lfn = [];
        for (const r of runs) {
            const b = this.src.read(r.off, r.len);
            for (let o = 0; o + 32 <= b.length; o += 32) {
                const first = b[o];
                if (first === 0x00) { lfn = []; continue; }
                // Space that is not a live folder: keep only slots that look like real entries.
                if (inDeleted && !isDentry(b, o, this)) { lfn = []; continue; }
                const attr = b[o + 11];
                const deleted = first === 0xe5;
                if ((attr & 0x0f) === 0x0f) {      // long-name slot (same rule as TSK; a short entry can never have all four bits)
                    lfn.push({ part: lfnPart(b, o), ck: b[o + 13], ord: b[o], deleted });
                    continue;
                }
                const nameField = b.toString('latin1', o, o + 11);
                if (nameField === '.          ' || nameField === '..         ') { lfn = []; continue; }
                // Long name: parts appear last-first before the short entry.
                let long = null;
                if (lfn.length) {
                    const ck = lfnChecksum(b, o);
                    const parts = lfn.filter(p => p.deleted === deleted);
                    const okCk = deleted ? parts.every(p => p.ck === parts[0].ck) : parts.every(p => p.ck === ck);
                    if (parts.length && okCk) long = parts.slice().reverse().map(p => p.part).join('');
                }
                lfn = [];
                const off = r.off + o;
                const isLabel = (attr & 0x08) && !(attr & 0x10);
                if (isLabel) {
                    const raw = b.toString('latin1', o, o + 11).replace(/ +$/, '');
                    const shown = deleted ? '_' + raw.slice(1) : raw;
                    const ino = this.inodeFor(off);
                    out.push({
                        label: true, labelText: raw, key: 'f' + ino, entryRef: String(ino), name: `${shown} (Volume Label Entry)`, shortName: null,
                        isDir: false, size: 0, allocated: !deleted && !inDeleted, attrs: attr, kind: 'volume-label',
                        times: {
                            created: dosTime(b.readUInt16LE(o + 16), b.readUInt16LE(o + 14), b[o + 13]),
                            modified: dosTime(b.readUInt16LE(o + 24), b.readUInt16LE(o + 22)),
                            accessed: dosTime(b.readUInt16LE(o + 18), null),
                        },
                        loc: { c: 0 }, dirEntryOffset: off,
                    });
                    continue;
                }
                if (!deleted && !/[^\x00]/.test(nameField)) continue;
                const sn = shortName(b, o, deleted);
                const ino = this.inodeFor(off);
                const isDir = !!(attr & 0x10);
                const cl = (this.kind === 'FAT32' ? (b.readUInt16LE(o + 20) << 16) >>> 0 : 0) + b.readUInt16LE(o + 26);
                out.push({
                    key: 'f' + ino, entryRef: String(ino), name: long || sn, shortName: long ? sn : null,
                    isDir, size: isDir ? 0 : b.readUInt32LE(o + 28), allocated: !deleted && !inDeleted, attrs: attr,
                    times: {
                        created: dosTime(b.readUInt16LE(o + 16), b.readUInt16LE(o + 14), b[o + 13]),
                        modified: dosTime(b.readUInt16LE(o + 24), b.readUInt16LE(o + 22)),
                        accessed: dosTime(b.readUInt16LE(o + 18), null),
                    },
                    loc: { c: cl }, dirEntryOffset: off,
                });
            }
        }
        return out;
    }
}

/** Read [offset, offset+length) from a list of byte runs (sparse runs: { sparse: true } read as zeros). */
function readRuns(src, runs, offset, length) {
    const total = runs.reduce((a, r) => a + r.len, 0);
    const end = Math.min(total, offset + length);
    if (end <= offset) return Buffer.alloc(0);
    const out = Buffer.alloc(end - offset);
    let pos = 0, w = 0;
    for (const r of runs) {
        const rs = pos, re = pos + r.len;
        pos = re;
        if (re <= offset) continue;
        if (rs >= end) break;
        const a = Math.max(rs, offset), z = Math.min(re, end);
        if (!r.sparse) {
            const chunk = src.read(r.off + (a - rs), z - a);
            chunk.copy(out, a - offset);
        }
        w += z - a;
    }
    return w === out.length ? out : out.subarray(0, w);
}

module.exports = { FatFs, FatError, readRuns, dosTime, lfnChecksum, isDentry, ROOT_INODE, ORPHAN_KEY };
