/**
 * Computer Parser — NTFS reader (pure JS, read-only)
 * ─────────────────────────────────────────────────────────────────────────
 * src: { size, read(offset, length) } covering ONE volume (offset 0 = boot sector).
 *
 * new NtfsFs(src) -> .info  (cluster size, MFT record size, serial, label …)
 * await fs.walk(onEntry, { tick })  calls onEntry(entry) once per file name and
 *   once per alternate data stream, for every MFT entry that still holds a
 *   $FILE_NAME — in use and not in use (deleted):
 *   { key, parentKey, entryRef (MFT entry number), seq, name, shortName, isDir,
 *     isStream, size, allocated, parentDeleted, orphan, attrs ($SI flags),
 *     times { created, modified, changed, accessed } from $STANDARD_INFORMATION,
 *     fnTimes { … } from $FILE_NAME (each { raw (FILETIME, decimal string), ms }),
 *     loc { i, s, x }, contentReadable 'all'|'partial'|'none'|'unknown'|'encrypted',
 *     contentNote, compressed, encrypted, sparse, streams [{ name, size }] }
 *   Entries are NOT emitted parents-first; parentKey always names an entry that
 *   is emitted (or ORPHAN_KEY). Placement follows The Sleuth Kit: a name goes in
 *   the folder its $FILE_NAME points to when that MFT entry is a folder with the
 *   same sequence number (a deleted folder: same or one lower); otherwise it is
 *   listed under ORPHAN_KEY.
 *   Then (unless opts.indexSlack === false) each in-use folder's $I30 index
 *   allocation is searched for names left in slack / freed index records that no
 *   MFT entry still accounts for: kind 'index-slack', allocated false, loc null,
 *   contentReadable 'none', times {} (only fnTimes from the index key).
 * fs.read(loc, offset, length) -> Buffer      (decompresses LZNT1; EFS = stored bytes)
 * fs.readability(loc) -> { readable, note }
 *
 * NTFS stores times as UTC FILETIME values (100 ns since 1601-01-01).
 */
'use strict';

const ORPHAN_KEY = 'n-orphans';
const ROOT = 5;
const POPCOUNT = new Uint8Array(256).map((_, i) => { let n = 0; for (let x = i; x; x >>= 1) n += x & 1; return n; });
const FILETIME_EPOCH = 116444736000000000n;

const AT = { SI: 0x10, ATTR_LIST: 0x20, FN: 0x30, VOL_NAME: 0x60, VOL_INFO: 0x70, DATA: 0x80, IDX_ROOT: 0x90, IDX_ALLOC: 0xA0, BITMAP: 0xB0, END: 0xffffffff };
const FN_DIR = 0x10000000;
const MS_1980 = Date.UTC(1980, 0, 1), MS_2100 = Date.UTC(2100, 0, 1);
const SLACK_NOTE = (ref) => `Name recovered from leftover space in this folder's index ($I30). MFT entry ${ref} no longer lists this name here, so no content or $STANDARD_INFORMATION times can be tied to it.`;
const ST_VALID = 1, ST_INUSE = 2, ST_DIR = 4, ST_BASE = 8, ST_NAME = 16;

class NtfsError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function uintLE(b, o, n) {
    let v = 0, m = 1;
    for (let i = 0; i < n; i++) { v += b[o + i] * m; m *= 256; }
    return v;
}
function intLE(b, o, n) {
    const v = uintLE(b, o, n);
    return b[o + n - 1] & 0x80 ? v - Math.pow(2, 8 * n) : v;
}
const u48 = (b, o) => uintLE(b, o, 6);

function filetime(b, o) {
    const v = b.readBigUInt64LE(o);
    if (v === 0n) return { raw: '0', ms: null };
    return { raw: v.toString(), ms: Number((v - FILETIME_EPOCH) / 10000n) };
}

/** LZNT1 (NTFS compression) — one compression unit's stored bytes -> up to outLen bytes. */
function lznt1Decompress(src, outLen) {
    const out = Buffer.alloc(outLen);
    let sp = 0, op = 0;
    while (sp + 2 <= src.length && op < outLen) {
        const h = src.readUInt16LE(sp); sp += 2;
        if (h === 0) break;
        const csize = (h & 0x0fff) + 1;
        const end = Math.min(src.length, sp + csize);
        const chunkStart = op;
        const chunkEnd = Math.min(outLen, op + 4096);
        if (!(h & 0x8000)) {                       // stored uncompressed
            const n = Math.min(end - sp, chunkEnd - op);
            src.copy(out, op, sp, sp + n);
            op = chunkStart + 4096; sp = end;
            continue;
        }
        while (sp < end && op < chunkEnd) {
            const flags = src[sp++];
            for (let bit = 0; bit < 8 && sp < end && op < chunkEnd; bit++) {
                if (!(flags & (1 << bit))) { out[op++] = src[sp++]; continue; }
                if (sp + 2 > end) { sp = end; break; }
                const tok = src.readUInt16LE(sp); sp += 2;
                let pos = op - chunkStart, lenMask = 0x0fff, dispShift = 12;
                for (let i = pos - 1; i >= 0x10; i >>= 1) { lenMask >>= 1; dispShift--; }
                const disp = (tok >> dispShift) + 1, len = (tok & lenMask) + 3;
                if (disp > pos) { sp = end; break; }   // corrupt token: stop this chunk
                for (let k = 0; k < len && op < chunkEnd; k++, op++) out[op] = out[op - disp];
            }
        }
        op = chunkStart + 4096;                    // a short chunk is followed by zeros
        sp = end;
    }
    return out;
}

/** Decode a runlist into [{ vcn, lcn (null = sparse), len }] (clusters). */
function decodeRuns(b, p, end, startVcn) {
    const runs = [];
    let lcn = 0, vcn = startVcn;
    while (p < end) {
        const h = b[p++];
        if (!h) break;
        const ls = h & 0x0f, os = h >> 4;
        if (!ls || ls > 8 || os > 8 || p + ls + os > end) break;
        const len = uintLE(b, p, ls); p += ls;
        if (os) { lcn += intLE(b, p, os); p += os; runs.push({ vcn, lcn, len }); }
        else runs.push({ vcn, lcn: null, len });
        vcn += len;
    }
    return runs;
}

/** Apply the update-sequence fix-up to one MFT/index record in place. Returns false when it does not check out. */
function applyFixup(b, o, recLen) {
    if (o + 8 > b.length) return false;
    const usaOff = b.readUInt16LE(o + 4), usaCnt = b.readUInt16LE(o + 6);
    if (usaCnt < 2 || usaOff + usaCnt * 2 > recLen || (usaCnt - 1) * 512 > recLen) return false;
    const usn = b.readUInt16LE(o + usaOff);
    let okAll = true;
    for (let i = 1; i < usaCnt; i++) {
        const pos = o + i * 512 - 2;
        if (b.readUInt16LE(pos) !== usn) okAll = false;
        b[pos] = b[o + usaOff + i * 2]; b[pos + 1] = b[o + usaOff + i * 2 + 1];
    }
    return okAll;
}

/** Parse the attributes of one fixed-up record. Light mode returns only $FILE_NAME parent/namespace. */
function parseAttrs(b, o, recLen, light) {
    const out = [];
    let p = o + b.readUInt16LE(o + 0x14);
    const used = Math.min(recLen, b.readUInt32LE(o + 0x18));
    while (p + 16 <= o + used) {
        const type = b.readUInt32LE(p);
        if (type === AT.END) break;
        const len = b.readUInt32LE(p + 4);
        if (len < 16 || p + len > o + recLen || len % 8) break;
        if (light && type !== AT.FN) { p += len; continue; }
        const nonres = b[p + 8], nlen = b[p + 9], noff = b.readUInt16LE(p + 10);
        const a = { type, flags: b.readUInt16LE(p + 12), id: b.readUInt16LE(p + 14), name: nlen ? b.toString('utf16le', p + noff, p + noff + nlen * 2) : '' };
        if (!nonres) {
            const cl = b.readUInt32LE(p + 16), co = b.readUInt16LE(p + 20);
            if (co + cl > len) { p += len; continue; }
            a.resident = true;
            a.content = b.subarray(p + co, p + co + cl);
        } else {
            if (len < 0x40) { p += len; continue; }
            a.resident = false;
            a.startVcn = uintLE(b, p + 16, 8);
            a.lastVcn = uintLE(b, p + 24, 8);
            a.compUnit = b.readUInt16LE(p + 34);
            a.allocSize = uintLE(b, p + 40, 8);
            a.realSize = uintLE(b, p + 48, 8);
            a.initSize = uintLE(b, p + 56, 8);
            a.runs = decodeRuns(b, p + b.readUInt16LE(p + 32), p + len, a.startVcn);
        }
        if (type === AT.FN && a.resident && a.content.length >= 0x42) {
            const c = a.content;
            const nl = c[0x40];
            a.fn = {
                parent: u48(c, 0), parentSeq: c.readUInt16LE(6), ns: c[0x41],
                name: c.toString('utf16le', 0x42, Math.min(c.length, 0x42 + nl * 2)), flags: c.readUInt32LE(0x38),
            };
            if (!light) {
                a.fn.times = { created: filetime(c, 0x08), modified: filetime(c, 0x10), changed: filetime(c, 0x18), accessed: filetime(c, 0x20) };
                a.fn.allocSize = uintLE(c, 0x28, 8); a.fn.realSize = uintLE(c, 0x30, 8);
            }
        }
        out.push(a);
        p += len;
    }
    return out;
}

/** Best name first: Win32 (1) or Win32+DOS (3), then POSIX (0), then DOS-only (2). */
const NS_RANK = { 1: 0, 3: 0, 0: 1, 2: 2 };
function sortNames(fns) { return fns.slice().sort((a, b) => (NS_RANK[a.ns] ?? 3) - (NS_RANK[b.ns] ?? 3)); }

class NtfsFs {
    constructor(src) {
        this.src = src;
        const b = src.read(0, 512);
        if (b.length < 512 || b.toString('latin1', 3, 11) !== 'NTFS    ') throw new NtfsError('NOT_NTFS', 'No NTFS boot sector at the start of this volume.');
        this.bps = b.readUInt16LE(11);
        const spcRaw = b[13];
        this.spc = spcRaw > 0x80 ? Math.pow(2, 256 - spcRaw) : spcRaw;
        if (![512, 1024, 2048, 4096].includes(this.bps) || !this.spc) throw new NtfsError('BAD_BOOT', 'The NTFS boot sector has an invalid sector or cluster size.');
        this.clusterSize = this.bps * this.spc;
        this.totalSectors = uintLE(b, 0x28, 8);
        this.clusterCount = Math.floor(this.totalSectors / this.spc);
        this.mftLcn = uintLE(b, 0x30, 8);
        const cpr = b.readInt8(0x40), cpi = b.readInt8(0x44);
        this.recSize = cpr > 0 ? cpr * this.clusterSize : Math.pow(2, -cpr);
        this.idxSize = cpi > 0 ? cpi * this.clusterSize : Math.pow(2, -cpi);
        if (this.recSize < 256 || this.recSize > 65536) throw new NtfsError('BAD_BOOT', 'The NTFS boot sector gives an invalid MFT record size.');
        const ser = b.readUInt32LE(0x48);
        this.serial = ser.toString(16).toUpperCase().padStart(8, '0').replace(/(.{4})/, '$1-');
        this.problems = [];
        this._recCache = new Map();
        this._cuCache = null;
        this._bitmap = null;
        this._loadMft();
        this.label = null; this.version = null;
        try {
            const vol = this._record(3);
            if (vol) for (const a of vol.attrs) {
                if (a.type === AT.VOL_NAME && a.resident) this.label = a.content.toString('utf16le') || null;
                if (a.type === AT.VOL_INFO && a.resident && a.content.length >= 10) this.version = `${a.content[8]}.${a.content[9]}`;
            }
        } catch (e) { /* label is optional */ }
    }

    get info() {
        return {
            fileSystem: 'NTFS', bytesPerSector: this.bps, sectorsPerCluster: this.spc, clusterSize: this.clusterSize,
            clusterCount: this.clusterCount, mftRecordSize: this.recSize, mftRecords: this.recCount, serial: this.serial,
            label: this.label, ntfsVersion: this.version, timeBasis: 'utc', timeBasisLabel: 'NTFS stores times in UTC',
        };
    }

    // ─── $MFT location ──────────────────────────────────────────────────
    _loadMft() {
        const off = this.mftLcn * this.clusterSize;
        const b = Buffer.from(this.src.read(off, this.recSize));
        if (b.length < this.recSize || b.toString('latin1', 0, 4) !== 'FILE' || !applyFixup(b, 0, this.recSize)) throw new NtfsError('BAD_MFT', 'The first $MFT record could not be read.');
        const attrs = parseAttrs(b, 0, this.recSize, false);
        let pieces = attrs.filter(a => a.type === AT.DATA && !a.name && !a.resident);
        this.mftRuns = [];
        const setRuns = () => { this.mftRuns = [].concat(...pieces.slice().sort((x, y) => x.startVcn - y.startVcn).map(p => p.runs)); };
        setRuns();
        const first = pieces.find(p => p.startVcn === 0);
        if (!first) throw new NtfsError('BAD_MFT', 'The $MFT record has no data runs.');
        this.mftSize = first.realSize;
        // A fragmented $MFT keeps the rest of its runs in other records, listed in $ATTRIBUTE_LIST.
        const al = attrs.find(a => a.type === AT.ATTR_LIST);
        if (al) {
            const list = al.resident ? al.content : this._readNonres({ runs: al.runs, realSize: al.realSize, initSize: al.initSize, compUnit: 0, flags: 0 }, 0, al.realSize);
            for (let p = 0; p + 26 <= list.length;) {
                const type = list.readUInt32LE(p), len = list.readUInt16LE(p + 4);
                if (len < 26) break;
                const ref = u48(list, p + 16), nlen = list[p + 6];
                if (type === AT.DATA && ref !== 0 && !nlen) {
                    const rb = this._rawRecord(ref);
                    if (rb) pieces = pieces.concat(parseAttrs(rb, 0, this.recSize, false).filter(a => a.type === AT.DATA && !a.name && !a.resident));
                    setRuns();
                }
                p += len;
            }
        }
        this.recCount = Math.floor(this.mftSize / this.recSize);
    }

    /** Byte offset of MFT record i in the volume, or -1. */
    _recOffset(i) {
        const byte = i * this.recSize;
        const vcn = Math.floor(byte / this.clusterSize), within = byte - vcn * this.clusterSize;
        for (const r of this.mftRuns) if (vcn >= r.vcn && vcn < r.vcn + r.len) return r.lcn == null ? -1 : (r.lcn + vcn - r.vcn) * this.clusterSize + within;
        return -1;
    }

    _rawRecord(i) {
        const off = this._recOffset(i);
        if (off < 0) return null;
        const b = Buffer.from(this.src.read(off, this.recSize));
        if (b.length < this.recSize || b.toString('latin1', 0, 4) !== 'FILE') return null;
        if (!applyFixup(b, 0, this.recSize)) return null;
        return b;
    }

    /** Parsed record { i, inUse, isDir, seq, base, attrs } (small cache). */
    _record(i) {
        if (this._recCache.has(i)) return this._recCache.get(i);
        const b = this._rawRecord(i);
        const r = b ? this._parseRecord(b, 0, i) : null;
        this._recCache.set(i, r);
        if (this._recCache.size > 64) this._recCache.delete(this._recCache.keys().next().value);
        return r;
    }

    _parseRecord(b, o, i) {
        const flags = b.readUInt16LE(o + 0x16);
        return {
            i, inUse: !!(flags & 1), isDir: !!(flags & 2), seq: b.readUInt16LE(o + 0x10),
            base: u48(b, o + 0x20), attrs: parseAttrs(b, o, this.recSize, false),
        };
    }

    /** Base record merged with its extension records (x = extension record numbers). */
    _merged(i, x) {
        const r = this._record(i);
        if (!r) return null;
        if (!x || !x.length) return r;
        const attrs = r.attrs.slice();
        for (const k of x) {
            const e = this._record(k);
            if (e && e.base === i && e.inUse === r.inUse) for (const a of e.attrs) attrs.push(a);
        }
        return Object.assign({}, r, { attrs });
    }

    /** The data stream (name '' = main) of a merged record: { resident, content } or { runs, realSize, initSize, compUnit, flags }. */
    static stream(rec, name) {
        const parts = rec.attrs.filter(a => a.type === AT.DATA && a.name === (name || ''));
        if (!parts.length) return null;
        const res = parts.find(a => a.resident);
        if (res) return { resident: true, content: res.content, realSize: res.content.length, flags: res.flags };
        parts.sort((a, b) => a.startVcn - b.startVcn);
        const head = parts.find(a => a.startVcn === 0) || parts[0];
        return {
            resident: false, runs: [].concat(...parts.map(p => p.runs)), realSize: head.realSize, initSize: head.initSize,
            allocSize: head.allocSize, compUnit: head.compUnit, flags: head.flags,
        };
    }

    // ─── cluster bitmap ($Bitmap, MFT entry 6) ──────────────────────────
    _clusterBitmap() {
        if (this._bitmap) return this._bitmap;
        const rec = this._record(6);
        const st = rec && NtfsFs.stream(rec, '');
        this._bitmap = st ? this._readStream(st, 0, st.realSize) : Buffer.alloc(0);
        return this._bitmap;
    }
    clusterInUse(lcn) {
        const bm = this._clusterBitmap();
        const byte = Math.floor(lcn / 8);       // (not >> 3: cluster numbers can pass 2^31 on large volumes)
        return byte < bm.length ? !!(bm[byte] & (1 << (lcn % 8))) : true;
    }
    /** How many clusters in [a, z) are marked in use (whole bytes counted at once). */
    _countInUse(a, z) {
        const bm = this._clusterBitmap();
        let n = 0, c = a;
        for (; c < z && c % 8; c++) if (this.clusterInUse(c)) n++;
        for (; c + 8 <= z; c += 8) { const b = c / 8; n += b < bm.length ? POPCOUNT[bm[b]] : 8; }
        for (; c < z; c++) if (this.clusterInUse(c)) n++;
        return n;
    }
    /** Runs of free clusters [{ off, len }] (bytes), for the "unallocated space" view. */
    freeRuns() { return [...this.freeRunsIter()].filter(Boolean); }
    /**
     * The same runs one at a time, in disk order (a large volume can have millions). The bitmap is read
     * now; whole bytes all free or all in use are passed over at once. A null now and then is a pause point.
     */
    freeRunsIter() {
        const bm = this._clusterBitmap();
        const cc = this.clusterCount, cs = this.clusterSize;
        return (function* () {
            let start = -1;
            const nbytes = Math.ceil(cc / 8);
            for (let b = 0; b < nbytes; b++) {
                if (b && b % 4194304 === 0) yield null;           // pause point for the caller (32M clusters)
                const v = b < bm.length ? bm[b] : 0xff;      // past the bitmap: not free
                const base = b * 8;
                if (base + 8 <= cc && v === 0x00) { if (start < 0) start = base; continue; }
                if (base + 8 <= cc && v === 0xff) { if (start >= 0) { yield { off: start * cs, len: (base - start) * cs }; start = -1; } continue; }
                for (let k = 0; k < 8; k++) {
                    const c = base + k;
                    if (c >= cc) break;
                    const free = !(v & (1 << k));
                    if (free && start < 0) start = c;
                    else if (!free && start >= 0) { yield { off: start * cs, len: (c - start) * cs }; start = -1; }
                }
            }
            if (start >= 0) yield { off: start * cs, len: (cc - start) * cs };
        })();
    }

    // ─── content ────────────────────────────────────────────────────────
    _readStream(st, offset, length) {
        if (st.resident) return st.content.subarray(Math.min(offset, st.content.length), Math.min(st.content.length, offset + length));
        return this._readNonres(st, offset, length);
    }

    _readNonres(st, offset, length) {
        const size = st.realSize;
        const end = Math.min(size, offset + length);
        if (end <= offset) return Buffer.alloc(0);
        const out = Buffer.alloc(end - offset);
        const cs = this.clusterSize;
        if ((st.flags & 0x0001) && st.compUnit) {
            const cuClusters = 1 << st.compUnit, cuBytes = cuClusters * cs;
            for (let u = Math.floor(offset / cuBytes); u * cuBytes < end; u++) {
                const cu = this._compUnit(st, u, cuClusters);
                const a = Math.max(offset, u * cuBytes), z = Math.min(end, (u + 1) * cuBytes);
                cu.copy(out, a - offset, a - u * cuBytes, z - u * cuBytes);
            }
        } else {
            for (const r of st.runs) {
                const rs = r.vcn * cs, re = rs + r.len * cs;
                if (re <= offset || rs >= end) continue;
                if (r.lcn == null) continue;
                const a = Math.max(rs, offset), z = Math.min(re, end);
                const chunk = this.src.read(r.lcn * cs + (a - rs), z - a);
                chunk.copy(out, a - offset);
            }
        }
        // Bytes past the valid data length read as zeros.
        if (st.initSize < end) out.fill(0, Math.max(0, st.initSize - offset));
        return out;
    }

    _compUnit(st, u, n) {
        if (this._cuCache && this._cuCache.runs === st.runs && this._cuCache.u === u) return this._cuCache.buf;
        const cs = this.clusterSize, v0 = u * n;
        const lcns = new Array(n).fill(null);
        for (const r of st.runs) {
            if (r.vcn + r.len <= v0 || r.vcn >= v0 + n) continue;
            for (let v = Math.max(v0, r.vcn); v < Math.min(v0 + n, r.vcn + r.len); v++) lcns[v - v0] = r.lcn == null ? null : r.lcn + (v - r.vcn);
        }
        const real = lcns.filter(x => x != null).length;
        let buf;
        if (real === 0) buf = Buffer.alloc(n * cs);
        else {
            const parts = [];
            for (const l of lcns) if (l != null) parts.push(this.src.read(l * cs, cs));
            const raw = Buffer.concat(parts);
            buf = real === n ? raw : lznt1Decompress(raw, n * cs);
            if (buf.length < n * cs) buf = Buffer.concat([buf, Buffer.alloc(n * cs - buf.length)]);
        }
        this._cuCache = { runs: st.runs, u, buf };
        return buf;
    }

    read(loc, offset, length) {
        const rec = this._merged(loc.i, loc.x);
        const st = rec && NtfsFs.stream(rec, loc.s || '');
        if (!st) return Buffer.alloc(0);
        return this._readStream(st, offset, length);
    }

    /** How much of a stream's content can be read as it was. */
    _readable(st, allocated) {
        if (!st || !st.realSize) return { readable: 'all' };
        if (st.flags & 0x4000) return { readable: 'encrypted', note: 'Encrypted with EFS. The bytes shown are the encrypted bytes as stored; the contents are not readable without the user\'s key.' };
        if (st.resident) return allocated ? { readable: 'all' } : { readable: 'all', note: 'Deleted. The content is stored inside the MFT entry itself, which has not been reused.' };
        let real = 0, inUse = 0, outside = 0;
        const need = Math.ceil(st.realSize / this.clusterSize);
        for (const r of st.runs) {
            if (r.lcn == null) continue;
            const take = Math.max(0, Math.min(r.len, need - r.vcn));     // clusters of this run within the size
            if (!take) continue;
            const inside = Math.max(0, Math.min(r.lcn + take, this.clusterCount) - r.lcn);
            outside += take - inside;
            real += inside;
            if (!allocated && inside) inUse += this._countInUse(r.lcn, r.lcn + inside);
        }
        const mapped = st.runs.reduce((a, r) => a + r.len, 0);
        if (outside) return { readable: real ? 'partial' : 'none', note: `${outside} cluster(s) of this file lie outside the volume.` };
        if (mapped < need && !(st.flags & 0x0001)) return { readable: 'partial', note: `The data runs cover ${mapped} of ${need} clusters.` };
        if (allocated) return { readable: 'all' };
        if (!real) return { readable: 'all', note: 'Deleted. The file holds no stored clusters (all sparse).' };
        if (inUse === real) return { readable: 'none', note: 'Deleted. All clusters this file used are now in use by other data.' };
        const n = (x) => x.toLocaleString('en-US');
        if (inUse) return { readable: 'partial', note: `Deleted. ${n(real - inUse)} of ${n(real)} clusters not in use by other files — may still have been overwritten. The other ${n(inUse)} are now in use by other data.` };
        return { readable: 'unknown', note: `Deleted. ${n(real)} of ${n(real)} clusters not in use by other files — may still have been overwritten.` };
    }

    readability(loc, allocated) {
        const rec = this._merged(loc.i, loc.x);
        const st = rec && NtfsFs.stream(rec, loc.s || '');
        return this._readable(st, allocated != null ? allocated : !!(rec && rec.inUse));
    }

    // ─── MFT scan ───────────────────────────────────────────────────────
    async _scan(onRecord, tick) {
        const rs = this.recSize, per = Math.max(1, Math.floor((1 << 20) / rs));
        let done = 0;
        for (let i = 0; i < this.recCount; i += per) {
            const n = Math.min(per, this.recCount - i);
            // contiguous pieces within this batch
            let j = 0;
            while (j < n) {
                const off = this._recOffset(i + j);
                let k = j + 1;
                while (k < n && this._recOffset(i + k) === off + (k - j) * rs) k++;
                if (off >= 0) {
                    const buf = Buffer.from(this.src.read(off, (k - j) * rs));
                    for (let q = 0; q < k - j; q++) {
                        const o = q * rs;
                        if (o + rs > buf.length || buf.readUInt32LE(o) !== 0x454c4946) { onRecord(i + j + q, null, 0); continue; }
                        const ok = applyFixup(buf, o, rs);
                        onRecord(i + j + q, ok ? buf : null, o);
                    }
                }
                j = k;
            }
            done += n;
            if (tick) await tick(done, this.recCount);
        }
    }

    /**
     * Walk every MFT entry. opts.tick(done, total) is awaited per ~1 MiB of MFT.
     * Returns { entries, folders, orphans, records, problems }.
     */
    async walk(onEntry, opts) {
        const o = opts || {};
        const N = this.recCount;
        const st = new Uint8Array(N), seq = new Uint16Array(N);
        const pIn = new Float64Array(N).fill(-1), pSeq = new Uint16Array(N);
        const ext = new Map();
        // Pass 1: header, primary name's parent, extension records.
        await this._scan((i, b, off) => {
            if (!b) return; // empty slot or failed fix-up
            const flags = b.readUInt16LE(off + 0x16), base = u48(b, off + 0x20);
            let s = ST_VALID | (flags & 1 ? ST_INUSE : 0) | (flags & 2 ? ST_DIR : 0) | (base === 0 ? ST_BASE : 0);
            seq[i] = b.readUInt16LE(off + 0x10);
            let fns;
            try { fns = parseAttrs(b, off, this.recSize, true).filter(a => a.fn).map(a => a.fn); } catch (e) { fns = []; }
            if (base === 0) {
                if (fns.length) { s |= ST_NAME; const f = sortNames(fns)[0]; pIn[i] = f.parent; pSeq[i] = f.parentSeq; }
            } else if (base < N) {
                if (!ext.has(base)) ext.set(base, []);
                ext.get(base).push(i);
                if (fns.length && pIn[base] < 0) { const f = sortNames(fns)[0]; pIn[base] = f.parent; pSeq[base] = f.parentSeq; }
            }
            st[i] = s;
        }, o.tick ? (d, t) => o.tick(Math.floor(d / 3), t) : null);
        for (const b of ext.keys()) if (pIn[b] >= 0 && (st[b] & ST_BASE)) st[b] |= ST_NAME;

        const NEED = ST_VALID | ST_BASE | ST_DIR | ST_NAME;
        const validParent = (P, S) => {
            if (P < 0 || P >= N || (st[P] & NEED) !== NEED) return false;
            if (st[P] & ST_INUSE) return seq[P] === S;
            return seq[P] === S || ((seq[P] - 1) & 0xffff) === S;
        };
        // Folder parents, with cycles among deleted folders broken (lowest entry number goes to the orphans).
        const dirPar = new Float64Array(N).fill(-2);
        for (let i = 0; i < N; i++) {
            if ((st[i] & NEED) !== NEED) continue;
            dirPar[i] = i === ROOT ? -3 : validParent(pIn[i], pSeq[i]) ? pIn[i] : -1;
        }
        const state = new Uint8Array(N);
        for (let i = 0; i < N; i++) {
            if (dirPar[i] < 0 || state[i]) continue;
            const chain = [];
            let c = i;
            while (c >= 0 && dirPar[c] >= 0 && !state[c]) { state[c] = 1; chain.push(c); c = dirPar[c]; }
            if (c >= 0 && state[c] === 1) {
                const cyc = chain.slice(chain.indexOf(c));
                dirPar[Math.min(...cyc)] = -1;
            }
            for (const x of chain) state[x] = 2;
        }

        // Pass 2: full entries.
        let n = 0, folders = 0, orphans = 0;
        const emit = (e) => { onEntry(e); n++; };
        await this._scan((i, b, off) => {
            if (!b || (st[i] & (ST_VALID | ST_BASE | ST_NAME)) !== (ST_VALID | ST_BASE | ST_NAME)) return;
            let rec = this._parseRecord(b, off, i);
            const xs = ext.get(i);
            if (xs) {
                const attrs = rec.attrs.slice();
                for (const k of xs) { const e = this._record(k); if (e && e.base === i && e.inUse === rec.inUse) for (const a of e.attrs) attrs.push(a); }
                rec = Object.assign({}, rec, { attrs });
            }
            this._entriesFor(rec, xs, { st, seq, dirPar, validParent }, (e) => {
                if (e.parentKey === ORPHAN_KEY) orphans++;
                if (e.isDir) folders++;
                emit(e);
            });
        }, o.tick ? (d, t) => o.tick(Math.floor(t / 3 + d / 3), t) : null);

        // Pass 3: names left in each in-use folder's $I30 index slack.
        let slack = 0;
        if (o.indexSlack !== false) {
            const dirs = [];
            for (let i = 0; i < N; i++) if ((st[i] & (NEED | ST_INUSE)) === (NEED | ST_INUSE)) dirs.push(i);
            const ctx = { st, seq, N, ext };
            for (let k = 0; k < dirs.length; k++) {
                try {
                    this._indexSlack(dirs[k], ctx, (e) => { slack++; emit(e); });
                } catch (err) {
                    this.problems.push({ code: 'I30', message: `Folder index of MFT entry ${dirs[k]} could not be searched for leftover names: ${err.message}` });
                }
                if (o.tick && (k % 256 === 255)) await o.tick(Math.floor((2 * N) / 3 + ((k + 1) / dirs.length) * (N / 3)), N);
            }
        }
        if (o.tick) await o.tick(N, N);
        return { entries: n, folders, orphans, slack, records: N, problems: this.problems };
    }

    /** Index entries [{ pos, ref, seq, len, flags, key }] in b[from, to); stops at the last-entry marker. */
    static _liveEntries(b, from, to) {
        const out = [];
        for (let p = from; p + 16 <= to;) {
            const len = b.readUInt16LE(p + 8), klen = b.readUInt16LE(p + 10), fl = b[p + 12];
            if (len < 16 || p + len > to) break;
            if (fl & 2) break;
            if (klen >= 0x42 && 16 + klen <= len) out.push({ ref: u48(b, p), seq: b.readUInt16LE(p + 6), key: b.subarray(p + 16, p + 16 + klen) });
            p += len;
        }
        return out;
    }

    /** A plausible $I30 entry at b[p] whose $FILE_NAME points at folder dir (sequence dseq), or null. */
    static _slackEntry(b, p, end, dir, dseq, nrec) {
        if (p + 16 + 0x42 > end) return null;
        const len = b.readUInt16LE(p + 8), klen = b.readUInt16LE(p + 10);
        if (klen < 0x42 || len < 16 + klen || len % 8 || p + 16 + klen > end) return null;
        const k = p + 16;
        if (u48(b, k) !== dir || b.readUInt16LE(k + 6) !== dseq) return null;
        const ref = u48(b, p);
        if (!ref || ref >= nrec || !b.readUInt16LE(p + 6)) return null;
        const nl = b[k + 0x40], ns = b[k + 0x41];
        if (!nl || ns > 3 || 0x42 + nl * 2 > klen) return null;
        const name = b.toString('utf16le', k + 0x42, k + 0x42 + nl * 2);
        if (/[\u0000-\u001f/]/.test(name)) return null;
        const created = filetime(b, k + 0x08), modified = filetime(b, k + 0x10);
        const okT = (t) => t.ms != null && t.ms >= MS_1980 && t.ms < MS_2100;
        if (!okT(created) || !okT(modified)) return null;
        return {
            ref, seq: b.readUInt16LE(p + 6), name, ns, flags: b.readUInt32LE(k + 0x38), realSize: uintLE(b, k + 0x30, 8),
            fnTimes: { created, modified, changed: filetime(b, k + 0x18), accessed: filetime(b, k + 0x20) },
        };
    }

    _indexSlack(dir, ctx, emit) {
        const rec = this._merged(dir, ctx.ext.get(dir));
        if (!rec) return;
        const alloc = rec.attrs.filter(a => a.type === AT.IDX_ALLOC && a.name === '$I30' && !a.resident);
        if (!alloc.length) return;
        alloc.sort((a, b) => a.startVcn - b.startVcn);
        const head = alloc.find(a => a.startVcn === 0) || alloc[0];
        const sx = { resident: false, runs: [].concat(...alloc.map(a => a.runs)), realSize: head.realSize, initSize: head.initSize, compUnit: 0, flags: 0 };
        const bma = rec.attrs.find(a => a.type === AT.BITMAP && a.name === '$I30');
        let bm = null;
        if (bma) bm = bma.resident ? bma.content : this._readNonres({ runs: bma.runs, realSize: bma.realSize, initSize: bma.initSize, compUnit: 0, flags: 0 }, 0, bma.realSize);
        const isz = this.idxSize, count = Math.floor(sx.realSize / isz);
        const live = new Set();
        const ir = rec.attrs.find(a => a.type === AT.IDX_ROOT && a.name === '$I30' && a.resident);
        if (ir && ir.content.length >= 32) {
            const c = ir.content, eo = 16 + c.readUInt32LE(16), il = 16 + c.readUInt32LE(20);
            for (const x of NtfsFs._liveEntries(c, eo, Math.min(c.length, il))) live.add(`${x.ref}/${x.seq}/${x.key.toString('utf16le', 0x42, 0x42 + x.key[0x40] * 2)}`);
        }
        const hits = [];
        for (let r = 0; r < count; r++) {
            const b = Buffer.from(this._readNonres(sx, r * isz, isz));
            if (b.length < isz || b.toString('latin1', 0, 4) !== 'INDX' || !applyFixup(b, 0, isz)) continue;
            const eo = 0x18 + b.readUInt32LE(0x18), il = 0x18 + b.readUInt32LE(0x1C), al = Math.min(isz, 0x18 + b.readUInt32LE(0x20));
            const inUse = !bm || ((r >> 3) < bm.length && !!(bm[r >> 3] & (1 << (r & 7))));
            if (eo < 0x28 || eo >= al) continue;
            let from = eo;
            if (inUse) {
                for (const x of NtfsFs._liveEntries(b, eo, Math.min(il, al))) live.add(`${x.ref}/${x.seq}/${x.key.toString('utf16le', 0x42, 0x42 + x.key[0x40] * 2)}`);
                from = Math.max(eo, Math.min(il, al));
            }
            for (let p = from; p + 16 + 0x42 <= al; p += 8) {
                const h = NtfsFs._slackEntry(b, p, al, dir, rec.seq, ctx.N);
                if (h) hits.push(h);
            }
        }
        if (!hits.length) return;
        // Drop names an MFT entry (or this folder's live index) still accounts for.
        const known = (h) => {
            if (live.has(`${h.ref}/${h.seq}/${h.name}`)) return true;
            if (h.ref >= ctx.N || !(ctx.st[h.ref] & ST_VALID)) return false;
            const s = ctx.seq[h.ref], inUse = !!(ctx.st[h.ref] & ST_INUSE);
            if (!(s === h.seq || (!inUse && ((s - 1) & 0xffff) === h.seq))) return false;
            const base = (ctx.st[h.ref] & ST_BASE) ? h.ref : -1;
            if (base < 0) return false;
            const m = this._merged(base, ctx.ext.get(base));
            return !!(m && m.attrs.some(a => a.fn && a.fn.parent === dir && a.fn.name === h.name));
        };
        const groups = new Map(), seen = new Set();
        for (const h of hits) {
            const id = `${h.ref}/${h.seq}/${h.name}`;
            if (seen.has(id)) continue;
            seen.add(id);
            if (known(h)) continue;
            const g = `${h.ref}/${h.seq}`;
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g).push(h);
        }
        let j = 0;
        for (const hs of groups.values()) {
            const dos = hs.find(h => h.ns === 2);
            let names = hs.filter(h => h.ns !== 2);
            if (!names.length) names = [dos];
            for (const h of names) {
                const isDir = !!(h.flags & FN_DIR);
                emit({
                    key: `n${dir}s${j++}`, parentKey: 'n' + dir, entryRef: String(h.ref), seq: h.seq, name: h.name,
                    shortName: dos && dos !== h && dos.name !== h.name ? dos.name : null,
                    isDir, size: isDir ? 0 : h.realSize, allocated: false, attrs: (h.flags & 0xffff) | (isDir ? 0x10 : 0),
                    times: {}, fnTimes: h.fnTimes, loc: null, kind: 'index-slack', contentReadable: 'none', contentNote: SLACK_NOTE(h.ref),
                });
            }
        }
    }

    _entriesFor(rec, xs, ctx, emit) {
        const i = rec.i;
        const si = rec.attrs.find(a => a.type === AT.SI && a.resident && a.content.length >= 48);
        const times = si ? { created: filetime(si.content, 0), modified: filetime(si.content, 8), changed: filetime(si.content, 16), accessed: filetime(si.content, 24) } : {};
        const attrs = si ? si.content.readUInt32LE(32) : 0;
        const fns = sortNames(rec.attrs.filter(a => a.fn).map(a => a.fn));
        if (!fns.length) return;
        const dos = fns.find(f => f.ns === 2);
        const names = fns.filter(f => f.ns !== 2);
        if (!names.length) names.push(fns[0]);
        // one entry per distinct (parent, name): hard links
        const seen = new Set();
        const links = names.filter(f => { const k = f.parent + '/' + f.name; if (seen.has(k)) return false; seen.add(k); return true; });
        const x = xs && xs.length ? xs.slice() : undefined;
        const main = NtfsFs.stream(rec, '');
        const ads = rec.attrs.filter(a => a.type === AT.DATA && a.name && (a.resident || a.startVcn === 0));
        const parentFor = (f, primary) => {
            if (i === ROOT) return null;
            if (primary && rec.isDir) { const p = ctx.dirPar[i]; return p >= 0 ? 'n' + p : ORPHAN_KEY; }
            return ctx.validParent(f.parent, f.parentSeq) ? 'n' + f.parent : ORPHAN_KEY;
        };
        links.forEach((f, k) => {
            const key = k === 0 ? 'n' + i : `n${i}~${k}`;
            const parentKey = parentFor(f, k === 0);
            const pInum = parentKey && parentKey !== ORPHAN_KEY ? Number(parentKey.slice(1)) : -1;
            const e = {
                key, parentKey, entryRef: String(i), seq: rec.seq, name: i === ROOT ? '' : f.name,
                shortName: k === 0 && dos && dos.name !== f.name ? dos.name : null,
                isDir: rec.isDir, size: rec.isDir ? 0 : (main ? main.realSize : 0), allocated: rec.inUse, attrs,
                times, fnTimes: f.times, loc: { i, s: '' }, dirEntryOffset: this._recOffset(i),
            };
            if (x) e.loc.x = x;
            if (k > 0) e.linkOf = 'n' + i;
            if (i === ROOT) e.isRoot = true;
            if (parentKey === ORPHAN_KEY) e.orphan = true;
            if (pInum >= 0 && !(ctx.st[pInum] & ST_INUSE)) e.parentDeleted = true;
            if (main && !rec.isDir) {
                if (main.flags & 0x0001) e.compressed = true;
                if (main.flags & 0x4000) e.encrypted = 'EFS';
                if (main.flags & 0x8000) e.sparse = true;
                const r = this._readable(main, rec.inUse);
                e.contentReadable = r.readable; if (r.note) e.contentNote = r.note;
            } else e.contentReadable = 'all';
            if (ads.length) e.streams = ads.map(a => ({ name: a.name, size: a.resident ? a.content.length : a.realSize }));
            emit(e);
            if (k > 0) return;
            for (const a of ads) {
                const s = NtfsFs.stream(rec, a.name);
                const r = this._readable(s, rec.inUse);
                const se = {
                    key: `n${i}:${a.id}`, parentKey, entryRef: String(i), seq: rec.seq, name: `${f.name}:${a.name}`, streamName: a.name,
                    isDir: false, isStream: true, streamOf: key, size: s.realSize, allocated: rec.inUse, attrs, times, fnTimes: f.times,
                    loc: { i, s: a.name }, contentReadable: r.readable,
                };
                if (x) se.loc.x = x;
                if (r.note) se.contentNote = r.note;
                if (e.orphan) se.orphan = true;
                if (e.parentDeleted) se.parentDeleted = true;
                if (s.flags & 0x0001) se.compressed = true;
                if (s.flags & 0x4000) se.encrypted = 'EFS';
                emit(se);
            }
        });
    }
}

module.exports = { NtfsFs, NtfsError, lznt1Decompress, decodeRuns, applyFixup, parseAttrs, filetime, ORPHAN_KEY, ROOT_ENTRY: ROOT };
