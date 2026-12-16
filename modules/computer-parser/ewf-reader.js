/**
 * Computer Parser — EWF (E01) reader. Pure JavaScript, read-only.
 *
 * Reads EnCase Expert Witness Format v1 segment sets (.E01, .E02 … .E99,
 * .EAA …): finds the segments, reads the header values exactly as stored,
 * the stored MD5 / SHA-1, the media geometry, the acquisition read-error
 * list, and gives random access to the media bytes. Also runs the one-pass
 * verification (MD5 + SHA-1 over the media, compared with the stored values).
 *
 * Evidence rules:
 *   - Segment files are opened with flag 'r' only. Nothing is ever written,
 *     renamed, moved or "repaired".
 *   - Nothing here touches the network.
 *   - What the image does not store is reported as absent, never guessed.
 *
 * Format reference: libyal "Expert Witness Compression Format (EWF)"
 * specification (public documentation; no code taken from libewf).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const READER_NAME = 'viper-ewf';
const READER_VERSION = '0.1.0';

const SIG_EVF = Buffer.from([0x45, 0x56, 0x46, 0x09, 0x0d, 0x0a, 0xff, 0x00]);  // "EVF\t\r\n\xff\0"
const SIG_LVF = Buffer.from([0x4c, 0x56, 0x46, 0x09, 0x0d, 0x0a, 0xff, 0x00]);  // L01 (logical)
const SIG_EVF2 = Buffer.from([0x45, 0x56, 0x46, 0x32, 0x0d, 0x0a, 0x81, 0x00]); // Ex01 (EWF2)
const SIG_LVF2 = Buffer.from([0x4c, 0x45, 0x46, 0x32, 0x0d, 0x0a, 0x81, 0x00]); // Lx01

const FILE_HEADER_SIZE = 13;
const SECTION_DESC_SIZE = 76;
const ZERO16 = Buffer.alloc(16);
const ZERO20 = Buffer.alloc(20);

/** Header value identifiers → field names (spec 7.1). Unknown ids are kept under `other`. */
const HEADER_KEYS = {
    c: 'caseNumber', n: 'evidenceNumber', e: 'examiner', t: 'notes', a: 'description',
    md: 'model', sn: 'serial', l: 'deviceLabel', av: 'acqSoftwareVersion', ov: 'platform',
    m: 'acquiredRaw', u: 'systemDateRaw', p: 'passwordHash', r: 'compressionRaw',
    pid: 'processIdentifier', dc: 'unknownDc', ext: 'extents',
};
/** Plain-English labels for the UI (shown next to the value exactly as stored). */
const HEADER_LABELS = {
    caseNumber: 'Case number', evidenceNumber: 'Evidence number', examiner: 'Examiner',
    notes: 'Notes', description: 'Description', model: 'Model', serial: 'Serial number',
    deviceLabel: 'Device label', acqSoftwareVersion: 'Acquisition software version',
    platform: 'Acquisition platform', acquiredRaw: 'Acquired', systemDateRaw: 'System date',
};

// ─── small helpers ──────────────────────────────────────────────────────

function adler32(buf, start, end) {
    let a = 1, b = 0;
    const s = start || 0, e = end === undefined ? buf.length : end;
    let i = s;
    while (i < e) {
        const n = Math.min(e - i, 3800);           // keep sums below 2^32 before mod
        for (let k = 0; k < n; k++) { a += buf[i++]; b += a; }
        a %= 65521; b %= 65521;
    }
    return ((b << 16) | a) >>> 0;
}

function readU64(buf, off) {
    const lo = buf.readUInt32LE(off), hi = buf.readUInt32LE(off + 4);
    return hi * 0x100000000 + lo;                  // exact up to 2^53
}

function isZero(buf) { for (let i = 0; i < buf.length; i++) if (buf[i]) return false; return true; }

class EwfError extends Error {
    constructor(code, message, extra) { super(message); this.code = code; Object.assign(this, extra || {}); }
}

// ─── signature detection and segment discovery ──────────────────────────

/** Reads the first 8 bytes of a file and names its format. Read-only. */
function detect(filePath) {
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
        const b = Buffer.alloc(8);
        const n = fs.readSync(fd, b, 0, 8, 0);
        if (n < 8) return { format: null, signatureHex: b.slice(0, n).toString('hex') };
        if (b.equals(SIG_EVF)) return { format: 'E01', signatureHex: b.toString('hex') };
        if (b.equals(SIG_EVF2)) return { format: 'Ex01', signatureHex: b.toString('hex') };
        if (b.equals(SIG_LVF)) return { format: 'L01', signatureHex: b.toString('hex') };
        if (b.equals(SIG_LVF2)) return { format: 'Lx01', signatureHex: b.toString('hex') };
        return { format: null, signatureHex: b.toString('hex') };
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}

/**
 * EWF segment extension for segment number n (1-based):
 * E01..E99, then EAA..EZZ, then FAA..ZZZ. `first` is the first letter of the
 * first segment's extension ('E' or 'L'), case preserved by the caller.
 */
function segmentExt(n, first) {
    const F = (first || 'E').toUpperCase();
    if (n < 1) throw new Error('segment number');
    if (n <= 99) return F + String(n).padStart(2, '0');
    let k = n - 100;                                // 0 → AA
    const third = k % 26; k = Math.floor(k / 26);
    const second = k % 26; k = Math.floor(k / 26);
    const firstCode = F.charCodeAt(0) + k;
    if (firstCode > 90) throw new Error('segment number out of range');
    return String.fromCharCode(firstCode) + String.fromCharCode(65 + second) + String.fromCharCode(65 + third);
}

/**
 * Lists the segment files for a first segment, in EWF order, by looking only
 * in the same folder. Stops at the first gap; anything after a gap is
 * reported as `extra` so a missing segment is named, never skipped.
 */
function listSegments(firstPath) {
    const dir = path.dirname(firstPath);
    const base = path.basename(firstPath);
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    const letter = ext.slice(1, 2) || 'E';
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { throw new EwfError('NO_FOLDER', 'The folder could not be read: ' + e.message); }
    const byLower = new Map(names.map(n => [n.toLowerCase(), n]));
    // every file that looks like a segment of this set
    const re = new RegExp('^' + stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').toLowerCase() + '\\.([a-z])([a-z0-9])([a-z0-9])$');
    const candidates = new Set(names.filter(n => re.test(n.toLowerCase())).map(n => n.toLowerCase()));
    const segments = [];
    for (let i = 1; i < 14972; i++) {
        let want;
        try { want = (stem + '.' + segmentExt(i, letter)).toLowerCase(); } catch (_) { break; }
        const real = byLower.get(want);
        if (!real) break;
        candidates.delete(want);
        const p = path.join(dir, real);
        const st = fs.statSync(p);
        segments.push({ number: i, name: real, path: p, sizeBytes: st.size, modifiedAt: st.mtime.toISOString() });
    }
    const extra = [...candidates].map(l => byLower.get(l)).sort();
    return { segments, extra };
}

// ─── header text ────────────────────────────────────────────────────────

/** Decompresses a header / header2 section and returns its text. */
function headerText(data, isHeader2) {
    let raw;
    try { raw = zlib.inflateSync(data); } catch (e) { return { text: null, error: 'Header could not be decompressed: ' + e.message }; }
    let text;
    if (isHeader2 || (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe)) {
        text = raw.toString('utf16le');
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    } else {
        text = raw.toString('latin1');
    }
    return { text, error: null };
}

/**
 * Parses header text: line 1 count, line 2 "main", line 3 ids, line 4 values
 * (tab separated). Values are kept exactly as stored (no trimming beyond the
 * line break). Empty values are dropped (that is the "no value" state).
 */
function parseHeaderText(text) {
    const out = { values: {}, other: {}, ids: [] };
    if (!text) return out;
    const lines = text.split(/\r?\n/);
    const mainAt = lines.findIndex(l => l.trim() === 'main');
    if (mainAt < 0 || mainAt + 2 >= lines.length) return out;
    const ids = lines[mainAt + 1].split('\t');
    const vals = lines[mainAt + 2].split('\t');
    out.ids = ids;
    ids.forEach((id, i) => {
        const v = vals[i];
        if (v === undefined || v === '') return;
        const key = HEADER_KEYS[id];
        if (key) out.values[key] = v; else out.other[id] = v;
    });
    return out;
}

/**
 * Calculated time for a stored date value. header2 stores POSIX seconds;
 * the older header stores "YYYY M D h m s" in the acquiring machine's local
 * time (zone not stored). Returns { ms, basis } or null. The raw string is
 * always shown next to it by the caller.
 */
function headerDate(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (/^\d{9,11}$/.test(s)) return { ms: Number(s) * 1000, basis: 'utc', basisLabel: 'POSIX time (UTC)' };
    const m = s.match(/^(\d{4})\s+(\d{1,2})\s+(\d{1,2})\s+(\d{1,2})\s+(\d{1,2})\s+(\d{1,2})$/);
    if (m) {
        return { ms: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]), basis: 'local-unknown',
                 basisLabel: 'Local time of the acquiring computer (zone not stored)' };
    }
    return null;
}

// ─── the reader ─────────────────────────────────────────────────────────

class EwfImage {
    /**
     * Opens a segment set from its first segment. Throws EwfError with a code:
     * NOT_EWF, UNSUPPORTED, MISSING_SEGMENT, BAD_SEGMENT, NO_VOLUME, NO_TABLE.
     * Non-fatal problems are collected in `this.problems`.
     */
    constructor(firstPath, opts) {
        this.opts = Object.assign({ cacheChunks: 64 }, opts || {});
        this.firstPath = path.resolve(firstPath);
        this.problems = [];
        this._fds = [];
        this._cache = new Map();
        const d = detect(this.firstPath);
        if (!d.format) throw new EwfError('NOT_EWF', 'This file is not an E01 image. Its first bytes are ' + (d.signatureHex || '(empty)') + '.', { signatureHex: d.signatureHex });
        if (d.format !== 'E01') {
            const feat = d.format === 'Ex01' ? 'Ex01 (EnCase 7 EWF2) format'
                : d.format === 'L01' ? 'L01 logical evidence file' : 'Lx01 logical evidence file';
            throw new EwfError('UNSUPPORTED', 'This image uses a feature VIPER cannot read yet: ' + feat + '.', { feature: feat, format: d.format });
        }
        this.format = 'E01';
        const { segments, extra } = listSegments(this.firstPath);
        if (!segments.length) throw new EwfError('MISSING_SEGMENT', 'The first segment was not found.');
        this.segments = segments;
        this.extraFiles = extra;
        try { this._parse(); } catch (e) { this.close(); throw e; }
    }

    _fd(i) {
        if (this._fds[i] === undefined) this._fds[i] = fs.openSync(this.segments[i].path, 'r');   // read-only
        return this._fds[i];
    }

    _read(i, pos, len) {
        const b = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
            const n = fs.readSync(this._fd(i), b, got, len - got, pos + got);
            if (n <= 0) break;
            got += n;
        }
        return got === len ? b : b.slice(0, got);
    }

    _parse() {
        const tables = [];          // { seg, base, entries: Uint32Array, endOffset, firstChunk }
        let volume = null;
        const headers = { header: null, header2: null };
        const errors2 = [];
        this.sectionLog = [];
        let ended = false;
        let chunkCursor = 0;

        for (let si = 0; si < this.segments.length; si++) {
            const seg = this.segments[si];
            const fh = this._read(si, 0, FILE_HEADER_SIZE);
            if (fh.length < FILE_HEADER_SIZE || !fh.slice(0, 8).equals(SIG_EVF)) {
                throw new EwfError('BAD_SEGMENT', `Segment ${seg.name} does not start with the E01 signature.`, { segment: seg.name });
            }
            const segNo = fh.readUInt16LE(9);
            if (segNo !== seg.number) {
                throw new EwfError('BAD_SEGMENT', `Segment ${seg.name} says it is segment ${segNo}, expected ${seg.number}. The segments may be out of order or from different images.`, { segment: seg.name });
            }
            // walk the section chain
            let off = FILE_HEADER_SIZE;
            const starts = [];
            const sects = [];
            let guard = 0;
            while (off + SECTION_DESC_SIZE <= seg.sizeBytes && guard++ < 1e6) {
                const d = this._read(si, off, SECTION_DESC_SIZE);
                const type = d.slice(0, 16).toString('latin1').replace(/\0.*$/s, '');
                const next = readU64(d, 16);
                const size = readU64(d, 24);
                const ck = d.readUInt32LE(72);
                if (adler32(d, 0, 72) !== ck) {
                    this.problems.push({ code: 'SECTION_CHECKSUM', segment: seg.name, offset: off,
                        message: `Section header checksum does not match in ${seg.name} at offset ${off}.` });
                }
                sects.push({ type, off, next, size });
                starts.push(off);
                this.sectionLog.push({ segment: seg.name, type, offset: off, size });
                if (type === 'done' || type === 'next') { if (type === 'done') ended = true; break; }
                if (!next || next <= off) {
                    this.problems.push({ code: 'SECTION_CHAIN', segment: seg.name, offset: off,
                        message: `Section chain stops early in ${seg.name} at offset ${off} (section "${type}").` });
                    break;
                }
                off = next;
            }
            starts.push(seg.sizeBytes);
            const sectionEndAfter = (p) => { for (const s of starts) if (s > p) return s; return seg.sizeBytes; };

            for (const s of sects) {
                const dataOff = s.off + SECTION_DESC_SIZE;
                const dataLen = Math.max(0, (s.size || 0) - SECTION_DESC_SIZE);
                if ((s.type === 'header' || s.type === 'header2') && !headers[s.type]) {
                    const r = headerText(this._read(si, dataOff, dataLen), s.type === 'header2');
                    headers[s.type] = r;
                    if (r.error) this.problems.push({ code: 'HEADER', segment: seg.name, message: r.error });
                } else if ((s.type === 'volume' || s.type === 'disk' || s.type === 'data') && !volume) {
                    volume = this._parseVolume(this._read(si, dataOff, Math.min(dataLen, 1052)), seg.name);
                } else if (s.type === 'table') {
                    const t = this._parseTable(si, dataOff, dataLen, sectionEndAfter);
                    if (t) { t.firstChunk = chunkCursor; chunkCursor += t.entries.length; tables.push(t); }
                } else if (s.type === 'hash') {
                    const b = this._read(si, dataOff, 16);
                    if (b.length === 16 && !isZero(b)) this._storedMd5 = this._storedMd5 || b.toString('hex');
                } else if (s.type === 'digest') {
                    const b = this._read(si, dataOff, 36);
                    if (b.length >= 16 && !isZero(b.slice(0, 16))) this._storedMd5 = b.slice(0, 16).toString('hex');
                    if (b.length >= 36 && !isZero(b.slice(16, 36))) this._storedSha1 = b.slice(16, 36).toString('hex');
                } else if (s.type === 'error2') {
                    const b = this._read(si, dataOff, dataLen);
                    if (b.length >= 4) {
                        const n = b.readUInt32LE(0);
                        const start = 520;                    // count(4) + 512 padding + checksum(4)
                        for (let k = 0; k < n && start + k * 8 + 8 <= b.length; k++) {
                            errors2.push({ startSector: b.readUInt32LE(start + k * 8), count: b.readUInt32LE(start + k * 8 + 4) });
                        }
                    }
                }
            }
            if (ended && si < this.segments.length - 1) {
                this.problems.push({ code: 'EXTRA_SEGMENTS', message: `Segment ${seg.name} marks the end of the image, but more segment files follow it.` });
                this.segments = this.segments.slice(0, si + 1);
                break;
            }
        }
        if (!ended) {
            const last = this.segments[this.segments.length - 1];
            const nextName = path.basename(last.name, path.extname(last.name)) + '.' + segmentExt(last.number + 1, path.extname(last.name).slice(1, 2));
            throw new EwfError('MISSING_SEGMENT', `Segment ${nextName} not found in this folder. VIPER cannot read the image without it.`, { missing: nextName });
        }
        if (!volume) throw new EwfError('NO_VOLUME', 'The image has no volume section, so its size is unknown.');
        if (!tables.length) throw new EwfError('NO_TABLE', 'The image has no chunk table.');

        this.volume = volume;
        this.tables = tables;
        this.chunkSize = volume.sectorsPerChunk * volume.bytesPerSector;
        this.bytesPerSector = volume.bytesPerSector;
        this.mediaSize = volume.sectorCount * volume.bytesPerSector;
        this.chunkCount = chunkCursor;
        if (volume.chunkCount && volume.chunkCount !== chunkCursor) {
            this.problems.push({ code: 'CHUNK_COUNT', message: `The image says it has ${volume.chunkCount} chunks; ${chunkCursor} were found in the tables.` });
        }
        if (Math.ceil(this.mediaSize / this.chunkSize) > chunkCursor) {
            this.problems.push({ code: 'SHORT', message: `The chunk tables cover ${chunkCursor * this.chunkSize} bytes; the media size is ${this.mediaSize} bytes.` });
        }
        const h2 = headers.header2 && headers.header2.text ? parseHeaderText(headers.header2.text) : null;
        const h1 = headers.header && headers.header.text ? parseHeaderText(headers.header.text) : null;
        const used = h2 && Object.keys(h2.values).length ? h2 : h1;
        this.header = Object.assign({}, used ? used.values : {});
        this.headerOther = used ? used.other : {};
        this.headerSource = used === h2 ? 'header2' : used === h1 ? 'header' : null;
        this.rawHeaderText = (used === h2 ? headers.header2.text : used === h1 ? headers.header.text : '') || '';
        this.storedHashes = {};
        if (this._storedMd5) this.storedHashes.md5 = this._storedMd5;
        if (this._storedSha1) this.storedHashes.sha1 = this._storedSha1;
        this.readErrorRanges = errors2;
    }

    _parseVolume(b, segName) {
        if (b.length >= 94 && b.length < 1052) {
            // EWF-S01 (SMART) layout
            return { mediaType: null, chunkCount: b.readUInt32LE(4), sectorsPerChunk: b.readUInt32LE(8),
                     bytesPerSector: b.readUInt32LE(12), sectorCount: b.readUInt32LE(16), compressionLevel: null };
        }
        if (b.length < 64) throw new EwfError('NO_VOLUME', `The volume section in ${segName} is too short.`);
        return {
            mediaType: b[0], chunkCount: b.readUInt32LE(4), sectorsPerChunk: b.readUInt32LE(8),
            bytesPerSector: b.readUInt32LE(12), sectorCount: readU64(b, 16),
            mediaFlags: b[36], compressionLevel: b[52], errorGranularity: b.readUInt32LE(56),
            guid: isZero(b.slice(64, 80)) ? null : b.slice(64, 80).toString('hex'),
        };
    }

    _parseTable(si, dataOff, dataLen, sectionEndAfter) {
        const seg = this.segments[si];
        const h = this._read(si, dataOff, 24);
        if (h.length < 24) { this.problems.push({ code: 'TABLE', segment: seg.name, message: `Chunk table in ${seg.name} is cut short.` }); return null; }
        const n = h.readUInt32LE(0);
        const base = readU64(h, 8);
        if (adler32(h, 0, 20) !== h.readUInt32LE(20)) {
            this.problems.push({ code: 'TABLE_CHECKSUM', segment: seg.name, offset: dataOff,
                message: `Chunk table header checksum does not match in ${seg.name} at offset ${dataOff}.` });
        }
        const raw = this._read(si, dataOff + 24, n * 4);
        if (raw.length < n * 4) { this.problems.push({ code: 'TABLE', segment: seg.name, message: `Chunk table in ${seg.name} lists ${n} chunks but is cut short.` }); return null; }
        const entries = new Uint32Array(n);
        for (let k = 0; k < n; k++) entries[k] = raw.readUInt32LE(k * 4);
        // end of the last chunk = the next section boundary after it
        const lastOff = base + (entries[n - 1] & 0x7fffffff);
        return { seg: si, base, entries, endOffset: sectionEndAfter(lastOff), firstChunk: 0 };
    }

    _locate(chunk) {
        let lo = 0, hi = this.tables.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1, t = this.tables[mid];
            if (chunk < t.firstChunk) hi = mid - 1;
            else if (chunk >= t.firstChunk + t.entries.length) lo = mid + 1;
            else {
                const k = chunk - t.firstChunk, e = t.entries[k];
                const off = t.base + (e & 0x7fffffff);
                const end = k + 1 < t.entries.length ? t.base + (t.entries[k + 1] & 0x7fffffff) : t.endOffset;
                return { seg: t.seg, offset: off, size: end - off, compressed: (e >>> 31) === 1 };
            }
        }
        return null;
    }

    /**
     * Returns the media bytes of one chunk (chunkSize bytes, or fewer for the
     * last chunk). Throws EwfError CHUNK with the offset on a checksum or
     * decompression failure.
     */
    readChunk(chunk) {
        const hit = this._cache.get(chunk);
        if (hit) { this._cache.delete(chunk); this._cache.set(chunk, hit); return hit; }
        const loc = this._locate(chunk);
        if (!loc) throw new EwfError('CHUNK', `Chunk ${chunk} is not in the chunk tables.`, { chunk });
        const segName = this.segments[loc.seg].name;
        const stored = this._read(loc.seg, loc.offset, loc.size);
        let data;
        if (loc.compressed) {
            try { data = zlib.inflateSync(stored); }
            catch (e) { throw new EwfError('CHUNK', `Chunk ${chunk} (${segName} offset ${loc.offset}) could not be decompressed: ${e.message}`, { chunk, segment: segName, offset: loc.offset }); }
        } else {
            const want = Math.min(this.chunkSize, this.mediaSize - chunk * this.chunkSize);
            data = stored.slice(0, want);
            if (stored.length >= want + 4) {
                const ck = stored.readUInt32LE(want);
                if (adler32(data) !== ck) {
                    throw new EwfError('CHUNK', `Chunk ${chunk} (${segName} offset ${loc.offset}) checksum does not match.`, { chunk, segment: segName, offset: loc.offset, data });
                }
            }
        }
        this._cache.set(chunk, data);
        if (this._cache.size > this.opts.cacheChunks) this._cache.delete(this._cache.keys().next().value);
        return data;
    }

    /** Random-access read of media bytes. Reads past the end are cut at the media size. */
    read(offset, length) {
        if (offset < 0) throw new RangeError('offset');
        const end = Math.min(this.mediaSize, offset + length);
        if (end <= offset) return Buffer.alloc(0);
        const out = Buffer.alloc(end - offset);
        let pos = offset;
        while (pos < end) {
            const c = Math.floor(pos / this.chunkSize);
            const within = pos - c * this.chunkSize;
            const data = this.readChunk(c);
            const n = Math.min(data.length - within, end - pos);
            if (n <= 0) break;
            data.copy(out, pos - offset, within, within + n);
            pos += n;
        }
        return out;
    }

    /** Plain summary for the UI / index (spec 7.1 EvidenceImage, without ids). */
    info() {
        const hd = {};
        for (const k of ['acquiredRaw', 'systemDateRaw']) if (this.header[k]) hd[k] = headerDate(this.header[k]);
        return {
            format: this.format, firstSegmentPath: this.firstPath,
            segments: this.segments.map(s => ({ number: s.number, name: s.name, path: s.path, sizeBytes: s.sizeBytes, modifiedAt: s.modifiedAt })),
            extraFiles: this.extraFiles,
            header: Object.assign({}, this.header), headerOther: Object.assign({}, this.headerOther),
            headerSource: this.headerSource, rawHeaderText: this.rawHeaderText, headerDates: hd,
            storedHashes: Object.assign({}, this.storedHashes),
            mediaSizeBytes: this.mediaSize, bytesPerSector: this.bytesPerSector, chunkSize: this.chunkSize,
            chunkCount: this.chunkCount, compressionLevel: this.volume.compressionLevel,
            readErrorRanges: this.readErrorRanges.slice(),
            problems: this.problems.slice(),
            reader: { name: READER_NAME, version: READER_VERSION },
        };
    }

    close() {
        for (const fd of this._fds) if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {}
        this._fds = [];
        this._cache.clear();
    }
}

// ─── verification (spec 6.1) ────────────────────────────────────────────

const VERIFY_TEXT = {
    verified: "Verified. VIPER's MD5 and SHA-1 match the hashes stored in the image at acquisition.",
    verifiedMd5: "Verified. VIPER's MD5 matches the MD5 stored in the image at acquisition. No SHA-1 is stored in this image.",
    verifiedSha1: "Verified. VIPER's SHA-1 matches the SHA-1 stored in the image at acquisition. No MD5 is stored in this image.",
    mismatch: (alg) => `Mismatch. VIPER's ${alg} does not match the ${alg} stored in the image. Both values are shown. The image may have changed since acquisition, or a segment may be damaged. Nothing was changed by VIPER.`,
    no_stored_hash: 'No hash is stored in this image. VIPER computed MD5 and SHA-1 and recorded them. There is nothing to compare them with.',
    not_completed: 'Not completed. Verification stopped before all media was read. This is not a verification result.',
    failed: (why) => `Failed. VIPER could not finish reading the media: ${why}`,
};

/**
 * One pass over the media: MD5 + SHA-1, compared with the stored values.
 * Async so a host can cancel and receive progress between batches.
 * opts: { onProgress({done,total}), shouldCancel(), batchChunks }
 * Chunk errors do not stop the pass (the bytes as stored are still hashed
 * where possible); they are listed with offsets and make the result Failed.
 */
async function verify(img, opts) {
    const o = Object.assign({ batchChunks: 256 }, opts || {});
    const md5 = crypto.createHash('md5'), sha1 = crypto.createHash('sha1');
    const chunkErrors = [];
    const total = img.mediaSize;
    let done = 0;
    const startedAt = new Date().toISOString();
    const savedCache = img.opts.cacheChunks;
    img.opts.cacheChunks = 4;
    img._cache.clear();
    try {
        const chunks = Math.ceil(total / img.chunkSize);
        for (let c = 0; c < chunks; c++) {
            let data;
            try { data = img.readChunk(c); }
            catch (e) {
                chunkErrors.push({ chunk: c, segment: e.segment || null, offset: e.offset !== undefined ? e.offset : null, message: e.message });
                if (e.data) data = e.data;               // checksum failure: bytes as stored
                else data = Buffer.alloc(Math.min(img.chunkSize, total - c * img.chunkSize));
                if (chunkErrors.length > 1000) break;
            }
            const n = Math.min(data.length, total - done);
            md5.update(n === data.length ? data : data.slice(0, n));
            sha1.update(n === data.length ? data : data.slice(0, n));
            done += n;
            if ((c + 1) % o.batchChunks === 0) {
                if (o.onProgress) o.onProgress({ done, total });
                await new Promise(r => setImmediate(r));
                if (o.shouldCancel && o.shouldCancel()) {
                    return verifyResult(img, 'not_completed', null, chunkErrors, startedAt, { done, total });
                }
            }
        }
    } finally {
        img.opts.cacheChunks = savedCache;
        img._cache.clear();
    }
    if (o.onProgress) o.onProgress({ done, total });
    const computed = { md5: md5.digest('hex'), sha1: sha1.digest('hex') };
    if (done < total) return verifyResult(img, 'failed', computed, chunkErrors, startedAt, { done, total }, `only ${done} of ${total} bytes could be read.`);
    if (chunkErrors.length) return verifyResult(img, 'failed', computed, chunkErrors, startedAt, { done, total }, `${chunkErrors.length} chunk(s) could not be read cleanly (listed with offsets).`);
    const st = img.storedHashes;
    if (!st.md5 && !st.sha1) return verifyResult(img, 'no_stored_hash', computed, chunkErrors, startedAt, { done, total });
    const bad = [];
    if (st.md5 && st.md5 !== computed.md5) bad.push('MD5');
    if (st.sha1 && st.sha1 !== computed.sha1) bad.push('SHA-1');
    return verifyResult(img, bad.length ? 'mismatch' : 'verified', computed, chunkErrors, startedAt, { done, total }, null, bad);
}

function verifyResult(img, result, computed, chunkErrors, startedAt, progress, why, bad) {
    let text;
    if (result === 'verified') {
        const st = img.storedHashes;
        text = st.md5 && st.sha1 ? VERIFY_TEXT.verified : st.md5 ? VERIFY_TEXT.verifiedMd5 : VERIFY_TEXT.verifiedSha1;
    } else if (result === 'mismatch') text = VERIFY_TEXT.mismatch((bad || []).join(' and '));
    else if (result === 'failed') text = VERIFY_TEXT.failed(why || 'unknown error');
    else text = VERIFY_TEXT[result];
    return {
        result, text,
        computed: computed || {}, stored: Object.assign({}, img.storedHashes),
        mismatched: bad || [],
        chunkErrors, bytesRead: progress.done, mediaSize: progress.total,
        startedAt, endedAt: new Date().toISOString(),
        reader: { name: READER_NAME, version: READER_VERSION },
    };
}

module.exports = {
    READER_NAME, READER_VERSION, HEADER_LABELS, VERIFY_TEXT,
    EwfImage, EwfError, detect, listSegments, segmentExt, verify,
    _internal: { adler32, parseHeaderText, headerText, headerDate, readU64 },
};
