/**
 * Computer Parser — shared test helper: synthetic NTFS volume built in memory.
 * All bytes are made up here; no sample data. Not a test file by itself.
 * `img` is built once at load; callers must not modify it (copy it first).
 */
'use strict';

const CS = 1024, RS = 1024, NCL = 2048, MFT_LCN = 16, NREC = 64;
const EPOCH = 116444736000000000n;
const FT = (iso) => BigInt(Date.parse(iso)) * 10000n + EPOCH;
const align8 = (n) => (n + 7) & ~7;
const pattern = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 255; return b; };

function minU(v) { const b = []; do { b.push(v & 255); v = Math.floor(v / 256); } while (v > 0); return Buffer.from(b); }
function minS(v) {
    for (let n = 1; n <= 8; n++) {
        const lim = Math.pow(2, 8 * n - 1);
        if (v >= -lim && v < lim) { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b.subarray(0, n); }
    }
    throw new Error('run offset too large');
}
function encRuns(runs) {
    const parts = []; let prev = 0;
    for (const r of runs) {
        const lb = minU(r.len);
        let ob = Buffer.alloc(0);
        if (r.lcn != null) { ob = minS(r.lcn - prev); prev = r.lcn; }
        parts.push(Buffer.from([(ob.length << 4) | lb.length]), lb, ob);
    }
    parts.push(Buffer.from([0]));
    return Buffer.concat(parts);
}
function resAttr(type, content, o) {
    o = o || {};
    const nb = Buffer.from(o.name || '', 'utf16le');
    const coff = align8(24 + nb.length), len = align8(coff + content.length);
    const a = Buffer.alloc(len);
    a.writeUInt32LE(type, 0); a.writeUInt32LE(len, 4); a[8] = 0; a[9] = (o.name || '').length; a.writeUInt16LE(24, 10);
    a.writeUInt16LE(o.flags || 0, 12); a.writeUInt16LE(o.id || 0, 14);
    a.writeUInt32LE(content.length, 16); a.writeUInt16LE(coff, 20);
    nb.copy(a, 24); content.copy(a, coff);
    return a;
}
function nonResAttr(type, runs, o) {
    const nb = Buffer.from(o.name || '', 'utf16le'), rl = encRuns(runs);
    const roff = align8(0x40 + nb.length), len = align8(roff + rl.length);
    const a = Buffer.alloc(len);
    const nCl = runs.reduce((s, r) => s + r.len, 0);
    a.writeUInt32LE(type, 0); a.writeUInt32LE(len, 4); a[8] = 1; a[9] = (o.name || '').length; a.writeUInt16LE(0x40, 10);
    a.writeUInt16LE(o.flags || 0, 12); a.writeUInt16LE(o.id || 0, 14);
    a.writeBigUInt64LE(BigInt(o.startVcn || 0), 16); a.writeBigUInt64LE(BigInt((o.startVcn || 0) + nCl - 1), 24);
    a.writeUInt16LE(roff, 32); a.writeUInt16LE(o.compUnit || 0, 34);
    a.writeBigUInt64LE(BigInt(o.alloc != null ? o.alloc : nCl * CS), 40);
    a.writeBigUInt64LE(BigInt(o.real), 48);
    a.writeBigUInt64LE(BigInt(o.init != null ? o.init : o.real), 56);
    nb.copy(a, 0x40); rl.copy(a, roff);
    return a;
}
const T1 = '2020-01-02T03:04:05Z', T2 = '2021-06-07T08:09:10Z';
function si(attrs, iso) {
    const c = Buffer.alloc(48);
    const t = FT(iso || T1);
    c.writeBigUInt64LE(t, 0); c.writeBigUInt64LE(t + 10000000n, 8); c.writeBigUInt64LE(t + 20000000n, 16); c.writeBigUInt64LE(t + 30000000n, 24);
    c.writeUInt32LE(attrs || 0, 32);
    return resAttr(0x10, c, { id: 0 });
}
function fn(parent, pseq, name, ns, dir, id) {
    const nb = Buffer.from(name, 'utf16le');
    const c = Buffer.alloc(0x42 + nb.length);
    c.writeUIntLE(parent, 0, 6); c.writeUInt16LE(pseq, 6);
    const t = FT(T2);
    for (let k = 0; k < 4; k++) c.writeBigUInt64LE(t, 8 + k * 8);
    c.writeUInt32LE(dir ? 0x10000000 : 0x20, 0x38);
    c[0x40] = name.length; c[0x41] = ns; nb.copy(c, 0x42);
    return resAttr(0x30, c, { id: id || 2 });
}
const data = (content, o) => resAttr(0x80, Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1'), Object.assign({ id: 3 }, o));
const ndata = (runs, o) => nonResAttr(0x80, runs, Object.assign({ id: 3 }, o));

const img = Buffer.alloc(NCL * CS);
// boot sector
img.write('NTFS    ', 3, 'latin1'); img.writeUInt16LE(512, 11); img[13] = 2;
img.writeBigUInt64LE(BigInt(NCL * 2), 0x28); img.writeBigUInt64LE(BigInt(MFT_LCN), 0x30);
img.writeInt8(-10, 0x40); img.writeInt8(1, 0x44); img.writeUInt32LE(0x12345678, 0x48); img.writeUInt16LE(0xaa55, 510);

function writeRec(i, o, target) {
    const r = Buffer.alloc(RS);
    r.write('FILE', 0, 'latin1'); r.writeUInt16LE(0x30, 4); r.writeUInt16LE(3, 6);
    r.writeUInt16LE(o.seq, 0x10); r.writeUInt16LE(1, 0x12); r.writeUInt16LE(0x38, 0x14);
    r.writeUInt16LE((o.inUse ? 1 : 0) | (o.dir ? 2 : 0), 0x16);
    let p = 0x38;
    for (const a of o.attrs) { a.copy(r, p); p += a.length; }
    r.writeUInt32LE(0xffffffff, p); p += 8;
    if (p > RS - 8) throw new Error('record ' + i + ' too full');
    r.writeUInt32LE(p, 0x18); r.writeUInt32LE(RS, 0x1c); r.writeUIntLE(o.base || 0, 0x20, 6); r.writeUInt16LE(10, 0x28);
    const usn = 7;
    r.writeUInt16LE(usn, 0x30);
    for (let s = 1; s <= 2; s++) {
        const pos = s * 512 - 2;
        r.copy(r, 0x30 + s * 2, pos, pos + 2);
        r.writeUInt16LE(o.badFixup && s === 2 ? 0x0bad : usn, pos);
    }
    r.copy(target || img, MFT_LCN * CS + i * RS);
}
const put = (lcn, buf) => buf.copy(img, lcn * CS);

// LZNT1 chunk: 'ABCD' then a back-reference (distance 4, length 4092) = 4096 bytes.
const abcdChunk = Buffer.from([0x06, 0xb0, 0x10, 0x41, 0x42, 0x43, 0x44, 0xf9, 0x3f]);
const ABCD = Buffer.alloc(16384, 'ABCD');

writeRec(0, { seq: 1, inUse: true, attrs: [si(6), fn(5, 5, '$MFT', 3), ndata([{ lcn: MFT_LCN, len: NREC }], { real: NREC * RS })] });
const vinfo = Buffer.alloc(12); vinfo[8] = 3; vinfo[9] = 1;
writeRec(3, { seq: 3, inUse: true, attrs: [si(6), fn(5, 5, '$Volume', 3), resAttr(0x60, Buffer.from('SYNTH', 'utf16le'), { id: 4 }), resAttr(0x70, vinfo, { id: 5 })] });
writeRec(5, { seq: 5, inUse: true, dir: true, attrs: [si(6), fn(5, 5, '.', 3, true)] });
writeRec(6, { seq: 6, inUse: true, attrs: [si(6), fn(5, 5, '$Bitmap', 3), ndata([{ lcn: 100, len: 1 }], { real: NCL / 8 })] });
writeRec(16, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'Hello World.txt', 1), fn(5, 5, 'HELLOW~1.TXT', 2, false, 4), data('Hello NTFS\n')] });
writeRec(17, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'big.bin', 3), ndata([{ lcn: 200, len: 3 }], { real: 2500 }), data('[ZoneTransfer]\r\nZoneId=3\r\n', { name: 'Zone.Identifier', id: 5 })] });
put(200, pattern(3 * CS, 1));
writeRec(18, { seq: 1, inUse: true, dir: true, attrs: [si(0x10), fn(5, 5, 'Docs', 3, true)] });
writeRec(19, { seq: 1, inUse: true, attrs: [si(0x800), fn(18, 1, 'comp.txt', 3), ndata([{ lcn: 300, len: 1 }, { lcn: null, len: 15 }], { flags: 1, compUnit: 4, real: 16384, alloc: 16384 })] });
put(300, Buffer.concat([abcdChunk, abcdChunk, abcdChunk, abcdChunk]));
writeRec(20, { seq: 3, inUse: false, attrs: [si(0x20), fn(18, 1, 'gone.dat', 3), ndata([{ lcn: 400, len: 2 }], { real: 2048 })] });
put(400, pattern(2 * CS, 2));
writeRec(21, { seq: 2, inUse: false, attrs: [si(0x20), fn(5, 5, 'reused.dat', 3), ndata([{ lcn: 200, len: 1 }], { real: 1024 })] });
writeRec(22, { seq: 2, inUse: false, dir: true, attrs: [si(0x10), fn(5, 5, 'OldDir', 3, true)] });
writeRec(23, { seq: 2, inUse: false, attrs: [si(0x20), fn(22, 1, 'inner.txt', 3), data('inner')] });
writeRec(24, { seq: 2, inUse: false, attrs: [si(0x20), fn(40, 7, 'lost.txt', 3), data('lost')] });
writeRec(25, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'a.txt', 1), fn(18, 1, 'b.txt', 1, false, 4), data('linked')] });
writeRec(26, { seq: 1, inUse: true, attrs: [si(0x4020), fn(5, 5, 'secret.efs', 3), ndata([{ lcn: 600, len: 1 }], { flags: 0x4000, real: 1000 })] });
put(600, pattern(CS, 9));
writeRec(27, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'ext.bin', 3)] });
writeRec(28, { seq: 1, inUse: true, base: 27, attrs: [ndata([{ lcn: 610, len: 1 }], { real: 777 })] });
put(610, pattern(CS, 3));
writeRec(29, { seq: 2, inUse: false, dir: true, attrs: [si(0x10), fn(30, 1, 'cycA', 3, true)] });
writeRec(30, { seq: 2, inUse: false, dir: true, attrs: [si(0x10), fn(29, 1, 'cycB', 3, true)] });
writeRec(31, { seq: 1, inUse: true, badFixup: true, attrs: [si(0x20), fn(5, 5, 'bad.txt', 3), data('bad')] });
writeRec(32, { seq: 1, inUse: true, attrs: [si(0x220), fn(5, 5, 'sparse.bin', 3), ndata([{ lcn: 500, len: 1 }, { lcn: null, len: 2 }], { flags: 0x8000, real: 3072 })] });
put(500, pattern(CS, 4));
writeRec(33, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'init.bin', 3), ndata([{ lcn: 510, len: 2 }], { real: 2048, init: 1000 })] });
put(510, Buffer.alloc(2 * CS, 0xaa));
const span = pattern(600, 5);
writeRec(34, { seq: 1, inUse: true, attrs: [si(0x20), fn(5, 5, 'span.txt', 3), data(span)] });
writeRec(35, { seq: 1, inUse: true, attrs: [si(0x820), fn(5, 5, 'comp2.bin', 3), ndata([{ lcn: 700, len: 16 }, { lcn: 716, len: 1 }, { lcn: null, len: 15 }], { flags: 1, compUnit: 4, real: 16384 + 5000, alloc: 32768 })] });
put(700, pattern(16384, 6)); put(716, Buffer.concat([abcdChunk, abcdChunk]));

// $Bitmap: clusters in use
const bm = Buffer.alloc(NCL / 8);
const use = (a, b) => { for (let c = a; c <= b; c++) bm[c >> 3] |= 1 << (c & 7); };
use(0, 100); use(200, 202); use(300, 300); use(500, 500); use(510, 511); use(600, 600); use(610, 610); use(700, 716);
put(100, bm);

module.exports = { img, CS, RS, NCL, MFT_LCN, NREC, FT, T1, T2, pattern, encRuns, abcdChunk, ABCD, span, writeRec, resAttr, nonResAttr, si, fn };
