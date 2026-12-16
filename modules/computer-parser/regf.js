/**
 * Computer Parser — read-only Windows registry hive (regf) reader.
 *
 *   const hive = openHive(buf)        // buf = the whole hive file (Buffer); throws RegfError
 *   hive.header                       // { dirty, primarySeq, secondarySeq, lastWritten, major, minor,
 *                                     //   rootOffset, fileName, checksumOk, binsSize }
 *   hive.root()                       // → Key
 *   hive.key('ControlSet001\\Enum')   // → Key | null   (case-insensitive, relative to the root key)
 *
 *   Key   { offset, name, path, lastWritten:{raw,ms,iso}, subkeyCount, valueCount, className() }
 *         subkeys() → Key[]   subkey(name) → Key|null   values() → Value[]   value(name) → Value|null
 *   Value { name ('' = default value), type, typeName, size, data (Buffer), value (decoded), resident, error? }
 *
 * Pure JS, no native code, never writes. Every offset is bounds-checked and every
 * list walk is cycle- and count-limited: a damaged hive yields fewer keys/values
 * (with Key.problems / Value.error noted), never a crash or an endless loop.
 *
 * A "dirty" hive (primary and secondary sequence numbers differ) has changes that
 * were still in the .LOG1/.LOG2 transaction logs. This reader does NOT apply the
 * logs; callers must say so where they show data from a dirty hive.
 */
'use strict';

const BASE = 4096;               // hive bins start after the 4 KB base block
const BIG_SEG = 16344;           // max bytes per big-data ('db') segment
const MAX_LIST = 1 << 20;        // sanity limit for any list count
const MAX_DATA = 64 * 1024 * 1024;
const FILETIME_EPOCH_MS = 11644473600000n;

const TYPES = {
    0: 'REG_NONE', 1: 'REG_SZ', 2: 'REG_EXPAND_SZ', 3: 'REG_BINARY', 4: 'REG_DWORD', 5: 'REG_DWORD_BIG_ENDIAN',
    6: 'REG_LINK', 7: 'REG_MULTI_SZ', 8: 'REG_RESOURCE_LIST', 9: 'REG_FULL_RESOURCE_DESCRIPTOR',
    10: 'REG_RESOURCE_REQUIREMENTS_LIST', 11: 'REG_QWORD',
};

class RegfError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

/** FILETIME (64-bit, 100 ns since 1601 UTC) → { raw: '0x…', ms, iso } ; zero/absurd → ms null. */
function filetime(buf, off) {
    if (!buf || off < 0 || off + 8 > buf.length) return { raw: null, ms: null, iso: null };
    const v = buf.readBigUInt64LE(off);
    return filetimeFromBig(v);
}
function filetimeFromBig(v) {
    const raw = '0x' + v.toString(16).toUpperCase().padStart(16, '0');
    if (v === 0n || v === 0xFFFFFFFFFFFFFFFFn) return { raw, ms: null, iso: null };
    const ms = Number(v / 10000n - FILETIME_EPOCH_MS);
    // Outside 1970..2200 is not a plausible time here; keep the raw value only.
    if (!Number.isFinite(ms) || ms < 0 || ms > 7258118400000) return { raw, ms: null, iso: null };
    return { raw, ms, iso: new Date(ms).toISOString() };
}

function utf16z(buf) {
    let end = buf.length - (buf.length % 2);
    for (let i = 0; i + 1 < end; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) { end = i; break; }
    return buf.toString('utf16le', 0, end);
}

function decodeValue(type, data) {
    switch (type) {
        case 1: case 2: case 6: return utf16z(data);
        case 4: return data.length >= 4 ? data.readUInt32LE(0) : null;
        case 5: return data.length >= 4 ? data.readUInt32BE(0) : null;
        case 11: {
            if (data.length < 8) return null;
            const v = data.readBigUInt64LE(0);
            return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
        }
        case 7: {
            const out = [];
            const n = data.length - (data.length % 2);
            let start = 0, ended = false;
            for (let i = 0; i + 1 < n; i += 2) {
                if (data[i] === 0 && data[i + 1] === 0) {
                    if (i === start) { ended = true; break; }   // empty string = end of list
                    out.push(data.toString('utf16le', start, i));
                    start = i + 2;
                }
            }
            if (!ended && start < n && out.length < MAX_LIST) {
                const tail = data.toString('utf16le', start, n);
                if (tail) out.push(tail);
            }
            return out;
        }
        default: return data;
    }
}

class Hive {
    constructor(buf) {
        if (!Buffer.isBuffer(buf)) throw new RegfError('not_buffer', 'Hive data must be a Buffer');
        if (buf.length < BASE + 32) throw new RegfError('too_small', 'File is too small to be a registry hive');
        if (buf.toString('latin1', 0, 4) !== 'regf') throw new RegfError('not_regf', 'File does not start with the registry hive signature "regf"');
        this.buf = buf;
        let x = 0;
        for (let i = 0; i < 508; i += 4) x = (x ^ buf.readUInt32LE(i)) >>> 0;
        const primarySeq = buf.readUInt32LE(4), secondarySeq = buf.readUInt32LE(8);
        let fileName = buf.toString('utf16le', 48, 48 + 64);
        const z = fileName.indexOf('\0'); if (z >= 0) fileName = fileName.slice(0, z);
        this.header = {
            primarySeq, secondarySeq, dirty: primarySeq !== secondarySeq,
            lastWritten: filetime(buf, 12),
            major: buf.readUInt32LE(20), minor: buf.readUInt32LE(24),
            rootOffset: buf.readUInt32LE(36), binsSize: buf.readUInt32LE(40),
            fileName, checksumOk: x === buf.readUInt32LE(508),
        };
        if (buf.toString('latin1', BASE, BASE + 4) !== 'hbin') throw new RegfError('no_hbin', 'Hive has no hive bin after the base block');
        this._root = null;
    }

    /** Cell data (without the 4-byte size) at a hive-relative offset, or null if out of bounds/damaged. */
    cell(off) {
        if (typeof off !== 'number' || off === 0xFFFFFFFF || off < 0) return null;
        const abs = BASE + off;
        if (abs + 4 > this.buf.length) return null;
        const size = Math.abs(this.buf.readInt32LE(abs));
        if (size < 8 || abs + size > this.buf.length) return null;
        return this.buf.subarray(abs + 4, abs + size);
    }

    root() {
        if (!this._root) {
            const k = this.keyAt(this.header.rootOffset, null);
            if (!k) throw new RegfError('bad_root', 'The hive root key could not be read');
            this._root = k;
        }
        return this._root;
    }

    keyAt(off, parent) {
        const c = this.cell(off);
        if (!c || c.length < 76 || c[0] !== 0x6e || c[1] !== 0x6b) return null;   // 'nk'
        return new Key(this, off, c, parent);
    }

    /** Path relative to the root key, '\\' separated, case-insensitive. '' = root. */
    key(path) {
        let k = this.root();
        const parts = String(path || '').split('\\').filter(Boolean);
        for (const p of parts) { k = k.subkey(p); if (!k) return null; }
        return k;
    }
}

class Key {
    constructor(hive, offset, c, parent) {
        this.hive = hive;
        this.offset = offset;
        this.parent = parent || null;
        this.flags = c.readUInt16LE(2);
        this.lastWritten = filetime(c, 4);
        this.subkeyCount = c.readUInt32LE(20);
        this._subOff = c.readUInt32LE(28);
        this.valueCount = c.readUInt32LE(36);
        this._valOff = c.readUInt32LE(40);
        this._classOff = c.readUInt32LE(48);
        this._classLen = c.readUInt16LE(74);
        const nlen = c.readUInt16LE(72);
        const nb = c.subarray(76, Math.min(c.length, 76 + nlen));
        this.name = (this.flags & 0x20) ? nb.toString('latin1') : nb.toString('utf16le');
        this.problems = [];
        this._subs = null;
    }

    /** Path from (not including) the root key. */
    get path() {
        const parts = [];
        for (let k = this; k && k.parent; k = k.parent) parts.unshift(k.name);
        return parts.join('\\');
    }

    className() {
        if (!this._classLen || this._classOff === 0xFFFFFFFF) return '';
        const c = this.hive.cell(this._classOff);
        if (!c) return '';
        return c.toString('utf16le', 0, Math.min(c.length, this._classLen) & ~1);
    }

    subkeys() {
        if (this._subs) return this._subs;
        const out = [];
        if (this.subkeyCount && this._subOff !== 0xFFFFFFFF) {
            const seen = new Set();
            for (let k = this; k; k = k.parent) seen.add(k.offset);   // a child pointing at an ancestor is a cycle
            const visitedLists = new Set();
            const walk = (off, depth) => {
                if (depth > 4 || visitedLists.has(off)) { this.problems.push('subkey list loop'); return; }
                visitedLists.add(off);
                const c = this.hive.cell(off);
                if (!c || c.length < 4) { this.problems.push('subkey list unreadable'); return; }
                const sig = c.toString('latin1', 0, 2);
                const n = Math.min(c.readUInt16LE(2), MAX_LIST);
                const step = (sig === 'lf' || sig === 'lh') ? 8 : (sig === 'li' || sig === 'ri') ? 4 : 0;
                if (!step) { this.problems.push('unknown subkey list type'); return; }
                for (let i = 0; i < n; i++) {
                    const p = 4 + i * step;
                    if (p + 4 > c.length) { this.problems.push('subkey list truncated'); break; }
                    const o = c.readUInt32LE(p);
                    if (sig === 'ri') { walk(o, depth + 1); continue; }
                    if (seen.has(o)) { this.problems.push('subkey loop'); continue; }
                    seen.add(o);
                    const k = this.hive.keyAt(o, this);
                    if (k) out.push(k); else this.problems.push('subkey unreadable');
                    if (out.length >= MAX_LIST) return;
                }
            };
            walk(this._subOff, 0);
        }
        this._subs = out;
        return out;
    }

    subkey(name) {
        const lc = String(name).toLowerCase();
        return this.subkeys().find(k => k.name.toLowerCase() === lc) || null;
    }

    values() {
        if (!this.valueCount || this._valOff === 0xFFFFFFFF) return [];
        const c = this.hive.cell(this._valOff);
        if (!c) { this.problems.push('value list unreadable'); return []; }
        const n = Math.min(this.valueCount, Math.floor(c.length / 4), MAX_LIST);
        if (n < this.valueCount) this.problems.push('value list truncated');
        const out = [];
        for (let i = 0; i < n; i++) {
            const v = this._valueAt(c.readUInt32LE(i * 4));
            if (v) out.push(v); else this.problems.push('value unreadable');
        }
        return out;
    }

    value(name) {
        const lc = String(name == null ? '' : name).toLowerCase();
        return this.values().find(v => v.name.toLowerCase() === lc) || null;
    }

    /** Decoded value or `dflt` when the value is missing. */
    get(name, dflt) {
        const v = this.value(name);
        return v && !v.error ? v.value : (dflt === undefined ? null : dflt);
    }

    _valueAt(off) {
        const c = this.hive.cell(off);
        if (!c || c.length < 20 || c[0] !== 0x76 || c[1] !== 0x6b) return null;   // 'vk'
        const nlen = c.readUInt16LE(2);
        const rawSize = c.readUInt32LE(4);
        const dataOff = c.readUInt32LE(8);
        const type = c.readUInt32LE(12);
        const flags = c.readUInt16LE(16);
        const nb = c.subarray(20, Math.min(c.length, 20 + nlen));
        const name = (flags & 1) ? nb.toString('latin1') : nb.toString('utf16le');
        const resident = (rawSize & 0x80000000) !== 0;
        const size = rawSize & 0x7FFFFFFF;
        const v = { name, type, typeName: TYPES[type] || ('0x' + type.toString(16)), size, resident, offset: off, data: Buffer.alloc(0), value: null };
        try {
            if (resident) v.data = Buffer.from(c.subarray(8, 8 + Math.min(4, size)));
            else if (size > MAX_DATA) throw new Error('value too large to read');
            else if (size > 0) v.data = this._readData(dataOff, size);
            v.value = decodeValue(type, v.data);
        } catch (e) {
            v.error = e.message || String(e);
        }
        return v;
    }

    _readData(off, size) {
        const c = this.hive.cell(off);
        if (!c) throw new Error('value data unreadable');
        if (size > BIG_SEG && this.hive.header.minor >= 4 && c.length >= 8 && c[0] === 0x64 && c[1] === 0x62) {   // 'db'
            const n = c.readUInt16LE(2);
            const list = this.hive.cell(c.readUInt32LE(4));
            if (!list) throw new Error('big data segment list unreadable');
            const parts = []; let got = 0;
            for (let i = 0; i < n && got < size; i++) {
                if (i * 4 + 4 > list.length) throw new Error('big data segment list truncated');
                const seg = this.hive.cell(list.readUInt32LE(i * 4));
                if (!seg) throw new Error('big data segment unreadable');
                const take = Math.min(seg.length, BIG_SEG, size - got);
                parts.push(seg.subarray(0, take)); got += take;
            }
            if (got < size) throw new Error('big data shorter than its recorded size');
            return Buffer.concat(parts, size);
        }
        if (c.length < size) throw new Error('value data shorter than its recorded size');
        return Buffer.from(c.subarray(0, size));
    }
}

function openHive(buf) { return new Hive(buf); }

module.exports = { openHive, Hive, Key, RegfError, filetime, filetimeFromBig, decodeValue, TYPES, BIG_SEG };
