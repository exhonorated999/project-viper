/**
 * Computer Parser — shared test helper: synthetic disk / FAT image builders.
 * All bytes are made up here; no sample data. Not a test file by itself.
 */
'use strict';

const { lfnChecksum } = require('../fs-fat');

const MiB = 1024 * 1024;
const BASIC = 'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7';
const LINUX = '0FC63DAF-8483-4772-8E79-3D69D8477DE4';

// ─── byte helpers ───────────────────────────────────────────────────────
function guidBytes(s) {
    const p = s.split('-');
    const le = (h) => Buffer.from(h, 'hex').reverse();
    return Buffer.concat([le(p[0]), le(p[1]), le(p[2]), Buffer.from(p[3], 'hex'), Buffer.from(p[4], 'hex')]);
}
function stubNtfs(buf, off) { buf.write('NTFS    ', off + 3, 'latin1'); buf[off + 510] = 0x55; buf[off + 511] = 0xaa; }
function stubBitLocker(buf, off) { buf[off] = 0xeb; buf.write('-FVE-FS-', off + 3, 'latin1'); buf[off + 510] = 0x55; buf[off + 511] = 0xaa; }
function stubExt4(buf, off) { buf.writeUInt16LE(0xef53, off + 1024 + 56); buf.writeUInt32LE(0x40, off + 1024 + 96); }
function mbrEntry(buf, sectorOff, i, status, type, lba, cnt) {
    const o = sectorOff + 446 + i * 16;
    buf[o] = status; buf[o + 4] = type; buf.writeUInt32LE(lba, o + 8); buf.writeUInt32LE(cnt, o + 12);
    buf[sectorOff + 510] = 0x55; buf[sectorOff + 511] = 0xaa;
}
const PATTERN = Buffer.from('ABCDEFGHIJKLMNOP', 'latin1');   // byte 11 = 'L' → never a folder entry
function pattern(n) { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = PATTERN[i % 16]; return b; }

// ─── FAT image builder (512-byte sectors, 1 sector per cluster) ─────────
const TIME = (10 << 11) | (30 << 5) | 10;                       // 10:30:20
const DATE = ((2024 - 1980) << 9) | (5 << 5) | 6;               // 2024-05-06
function buildFat(kind, clusters) {
    const rsv = kind === 'FAT32' ? 32 : 1, nf = 2, rootEnt = kind === 'FAT16' ? 512 : 0;
    const entSz = kind === 'FAT32' ? 4 : 2;
    const fatSz = Math.ceil(((clusters + 2) * entSz) / 512);
    const rootSecs = (rootEnt * 32) / 512;
    const total = rsv + nf * fatSz + rootSecs + clusters;
    const buf = Buffer.alloc(total * 512);
    buf[0] = 0xeb; buf[1] = 0x3c; buf[2] = 0x90; buf.write('MSDOS5.0', 3, 'latin1');
    buf.writeUInt16LE(512, 11); buf[13] = 1; buf.writeUInt16LE(rsv, 14); buf[16] = nf; buf.writeUInt16LE(rootEnt, 17);
    buf[21] = 0xf8;
    if (kind === 'FAT32') { buf.writeUInt32LE(total, 32); buf.writeUInt32LE(fatSz, 36); buf.writeUInt32LE(2, 44); }
    else { buf.writeUInt16LE(total, 19); buf.writeUInt16LE(fatSz, 22); }
    const lo = kind === 'FAT32' ? 64 : 36;
    buf[lo + 2] = 0x29; buf.writeUInt32LE(0x1234abcd, lo + 3); buf.write('BOOTLABEL  ', lo + 7, 'latin1');
    buf[510] = 0x55; buf[511] = 0xaa;
    const EOF = kind === 'FAT32' ? 0x0fffffff : 0xffff;
    const setFat = (c, v) => {
        for (let i = 0; i < nf; i++) {
            const off = (rsv + i * fatSz) * 512 + c * entSz;
            if (entSz === 4) buf.writeUInt32LE(v, off); else buf.writeUInt16LE(v, off);
        }
    };
    setFat(0, kind === 'FAT32' ? 0x0ffffff8 : 0xfff8); setFat(1, EOF);
    const dataStart = rsv + nf * fatSz + rootSecs;
    const cOff = (c) => (dataStart + c - 2) * 512;
    if (kind === 'FAT32') setFat(2, EOF);
    const rootOff = kind === 'FAT32' ? cOff(2) : (rsv + nf * fatSz) * 512;
    return { buf, setFat, cOff, rootOff, EOF, dataStart, inodeBase: rsv + nf * fatSz };
}
function sn(base, ext) { return base.padEnd(8, ' ') + (ext || '').padEnd(3, ' '); }
function dent(buf, off, name11, attr, cl, size, opts) {
    const o = opts || {};
    buf.write(name11, off, 'latin1');
    buf[off + 11] = attr; buf[off + 12] = o.nt || 0; buf[off + 13] = o.tenth != null ? o.tenth : 50;
    buf.writeUInt16LE(o.time != null ? o.time : TIME, off + 14);
    buf.writeUInt16LE(o.date != null ? o.date : DATE, off + 16);
    buf.writeUInt16LE(o.date != null ? o.date : DATE, off + 18);
    buf.writeUInt16LE((cl >>> 16) & 0xffff, off + 20);
    buf.writeUInt16LE(o.time != null ? o.time : TIME, off + 22);
    buf.writeUInt16LE(o.date != null ? o.date : DATE, off + 24);
    buf.writeUInt16LE(cl & 0xffff, off + 26);
    buf.writeUInt32LE(size >>> 0, off + 28);
    if (o.deleted) buf[off] = 0xe5;
}
/** Long-name slots (last part first), returns slot count. */
function lfn(buf, off, long, short11, deleted) {
    const ck = lfnChecksum(Buffer.from(short11, 'latin1'), 0);
    const chars = [...long].map(c => c.charCodeAt(0));
    if (chars.length % 13) { chars.push(0); while (chars.length % 13) chars.push(0xffff); }
    const n = chars.length / 13;
    for (let i = 0; i < n; i++) {
        const k = n - i, o = off + i * 32;
        buf[o] = deleted ? 0xe5 : (k | (k === n ? 0x40 : 0));
        buf[o + 11] = 0x0f; buf[o + 13] = ck;
        for (let j = 0; j < 13; j++) {
            const ch = chars[(k - 1) * 13 + j];
            const p = j < 5 ? 1 + 2 * j : j < 11 ? 14 + 2 * (j - 5) : 28 + 2 * (j - 11);
            buf.writeUInt16LE(ch, o + p);
        }
    }
    return n;
}

// FAT16 test volume: live files, long names, deleted files, a deleted folder,
// a broken chain, and two orphans in free clusters (one with a child folder).
function makeFat16() {
    const f = buildFat('FAT16', 5000);
    const { buf, setFat, cOff, rootOff, EOF } = f;
    let s = 0; const slot = () => rootOff + 32 * s++;
    dent(buf, slot(), 'TESTVOL    ', 0x08, 0, 0);
    const longShort = sn('LONGFI~1', 'TXT');
    s += lfn(buf, rootOff + 32 * s, 'Long File Name.txt', longShort, false);
    dent(buf, slot(), longShort, 0x20, 3, 600);                         // slot 3 → entry 6
    dent(buf, slot(), sn('DOCS'), 0x10, 5, 0);
    dent(buf, slot(), sn('OLDDIR'), 0x10, 8, 0, { deleted: true });
    dent(buf, slot(), sn('BROKEN', 'BIN'), 0x20, 10, 1500);
    setFat(3, 4); setFat(4, EOF); setFat(5, EOF); setFat(6, EOF); setFat(10, 11);   // 11 stays free → broken chain
    pattern(600).copy(buf, cOff(3));
    // DOCS (cluster 5)
    let d = cOff(5), k = 0; const ds = () => d + 32 * k++;
    dent(buf, ds(), '.          ', 0x10, 5, 0);
    dent(buf, ds(), '..         ', 0x10, 0, 0);
    dent(buf, ds(), sn('A', 'TXT'), 0x20, 6, 10);
    const delShort = sn('DELETE~1', 'TXT');
    k += lfn(buf, d + 32 * k, 'Deleted Report.txt', delShort, true);
    dent(buf, ds(), delShort, 0x20, 7, 100, { deleted: true });
    dent(buf, ds(), sn('REUSED', 'TXT'), 0x20, 6, 10, { deleted: true });
    buf.write('helloworld', cOff(6), 'latin1');
    pattern(100).copy(buf, cOff(7));
    // deleted folder OLDDIR (cluster 8, free) still holds its entries
    d = cOff(8); k = 0;
    dent(buf, ds(), '.          ', 0x10, 8, 0);
    dent(buf, ds(), '..         ', 0x10, 0, 0);
    dent(buf, ds(), sn('INNER', 'TXT'), 0x20, 9, 20);
    buf.write('inner file contents.', cOff(9), 'latin1');
    pattern(1024).copy(buf, cOff(10));
    // orphans: cluster 20 = what is left of a lost parent folder
    d = cOff(20); k = 0;
    dent(buf, ds(), sn('LOSTDIR'), 0x10, 21, 0);
    dent(buf, ds(), sn('LOST', 'TXT'), 0x20, 22, 50);
    d = cOff(21); k = 0;
    dent(buf, ds(), '.          ', 0x10, 21, 0);
    dent(buf, ds(), '..         ', 0x10, 20, 0);
    dent(buf, ds(), sn('CHILD', 'TXT'), 0x20, 23, 5);
    pattern(50).copy(buf, cOff(22));
    buf.write('child', cOff(23), 'latin1');
    // cluster 30: junk; cluster 31: first slot junk, second slot a real-looking entry (must be skipped)
    let x = 12345;
    for (let i = 0; i < 512; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; buf[cOff(30) + i] = x >> 16 & 0xff; }
    buf.fill(0xff, cOff(31), cOff(31) + 32);
    dent(buf, cOff(31) + 32, sn('HIDDEN', 'TXT'), 0x20, 32, 5);
    return f;
}

module.exports = {
    MiB, BASIC, LINUX, guidBytes, stubNtfs, stubBitLocker, stubExt4, mbrEntry,
    PATTERN, pattern, TIME, DATE, buildFat, sn, dent, lfn, makeFat16,
};
