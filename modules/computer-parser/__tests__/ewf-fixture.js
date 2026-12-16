/**
 * TEST-ONLY: writes small synthetic E01 segment sets from a Buffer so tests
 * never need a real image. Example data only. Never shipped (tests are not
 * packaged).
 *
 * makeE01(dir, stem, media, opts) → [paths]
 *   opts.chunkSize        bytes per chunk (multiple of 512; default 32768)
 *   opts.chunksPerSegment chunks per segment file (default: all in one)
 *   opts.compress         'all' | 'none' | 'mixed' (default 'mixed')
 *   opts.header           { c, n, e, t, a, md, sn, av, ov, m, u } values (example data)
 *   opts.md5 / opts.sha1  true (default) = store the real hash; false = none;
 *                         a hex string = store that value (to make a mismatch)
 *   opts.digest           also write a digest section with SHA-1 (default true)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const SIG = Buffer.from([0x45, 0x56, 0x46, 0x09, 0x0d, 0x0a, 0xff, 0x00]);

function adler32(buf) {
    let a = 1, b = 0;
    for (let i = 0; i < buf.length; i++) { a = (a + buf[i]) % 65521; b = (b + a) % 65521; }
    return ((b << 16) | a) >>> 0;
}
function u64(n) { const b = Buffer.alloc(8); b.writeUInt32LE(n % 0x100000000, 0); b.writeUInt32LE(Math.floor(n / 0x100000000), 4); return b; }
function u32(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; }

function ext(n) {
    if (n <= 99) return 'E' + String(n).padStart(2, '0');
    let k = n - 100; const c3 = k % 26; k = Math.floor(k / 26); const c2 = k % 26; k = Math.floor(k / 26);
    return String.fromCharCode(69 + k) + String.fromCharCode(65 + c2) + String.fromCharCode(65 + c3);
}

class SegWriter {
    constructor() { this.parts = []; this.len = 0; }
    push(b) { this.parts.push(b); this.len += b.length; }
    section(type, data) {
        const off = this.len;
        const size = 76 + data.length;
        const d = Buffer.alloc(76);
        d.write(type, 0, 'latin1');
        u64(off + size).copy(d, 16);
        u64(size).copy(d, 24);
        d.writeUInt32LE(adler32(d.slice(0, 72)), 72);
        this.push(d); this.push(data);
        return off;
    }
    terminal(type) {
        const off = this.len;
        const d = Buffer.alloc(76);
        d.write(type, 0, 'latin1');
        u64(off).copy(d, 16);
        u64(76).copy(d, 24);
        d.writeUInt32LE(adler32(d.slice(0, 72)), 72);
        this.push(d);
    }
    buf() { return Buffer.concat(this.parts); }
}

function headerSections(h) {
    const ids = Object.keys(h);
    const vals = ids.map(k => h[k]);
    const text = `1\nmain\n${ids.join('\t')}\n${vals.join('\t')}\n\n`;
    const h2 = zlib.deflateSync(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
    const h1 = zlib.deflateSync(Buffer.from(text, 'latin1'));
    return { h2, h1 };
}

function volumeData(chunkCount, sectorsPerChunk, sectorCount) {
    const b = Buffer.alloc(1052);
    b[0] = 1;                                   // fixed disk
    b.writeUInt32LE(chunkCount, 4);
    b.writeUInt32LE(sectorsPerChunk, 8);
    b.writeUInt32LE(512, 12);
    u64(sectorCount).copy(b, 16);
    b[52] = 1;
    b.writeUInt32LE(64, 56);
    b.writeUInt32LE(adler32(b.slice(0, 1048)), 1048);
    return b;
}

function makeE01(dir, stem, media, opts) {
    const o = Object.assign({ chunkSize: 32768, compress: 'mixed', md5: true, sha1: true, digest: true,
        header: { c: 'EXAMPLE-0001', n: 'EX1', e: 'Example Examiner', t: 'example data', a: 'synthetic test image',
                  av: 'test-writer 1', ov: 'Windows', m: '1700000000', u: '1700000005' } }, opts || {});
    fs.mkdirSync(dir, { recursive: true });
    if (media.length % 512) throw new Error('media must be whole sectors');
    const spc = o.chunkSize / 512;
    const nChunks = Math.ceil(media.length / o.chunkSize);
    const per = o.chunksPerSegment || nChunks;
    const nSeg = Math.max(1, Math.ceil(nChunks / per));
    const md5 = crypto.createHash('md5').update(media).digest();
    const sha1 = crypto.createHash('sha1').update(media).digest();
    const pick = (v, real, len) => v === true ? real : v === false ? Buffer.alloc(len) : Buffer.from(v, 'hex');
    const { h2, h1 } = headerSections(o.header);
    const paths = [];
    for (let s = 0; s < nSeg; s++) {
        const w = new SegWriter();
        const fh = Buffer.alloc(13); SIG.copy(fh, 0); fh[8] = 1; fh.writeUInt16LE(s + 1, 9);
        w.push(fh);
        if (s === 0) {
            w.section('header2', h2); w.section('header2', h2); w.section('header', h1);
            w.section('volume', volumeData(nChunks, spc, media.length / 512));
        } else {
            w.section('data', volumeData(nChunks, spc, media.length / 512));
        }
        // sectors section with chunk data
        const first = s * per, last = Math.min(nChunks, first + per);
        const chunkBufs = [], rel = [];
        const sectorsDataStart = w.len + 76;
        let cur = 0;
        for (let c = first; c < last; c++) {
            const data = media.slice(c * o.chunkSize, Math.min(media.length, (c + 1) * o.chunkSize));
            const compress = o.compress === 'all' || (o.compress === 'mixed' && c % 2 === 0);
            let stored;
            if (compress) stored = zlib.deflateSync(data);
            else stored = Buffer.concat([data, u32(adler32(data))]);
            rel.push({ off: cur, compressed: compress });
            chunkBufs.push(stored);
            cur += stored.length;
        }
        w.section('sectors', Buffer.concat(chunkBufs));
        const base = sectorsDataStart;
        const th = Buffer.alloc(24);
        th.writeUInt32LE(rel.length, 0);
        u64(base).copy(th, 8);
        th.writeUInt32LE(adler32(th.slice(0, 20)), 20);
        const ents = Buffer.alloc(rel.length * 4);
        rel.forEach((r, i) => ents.writeUInt32LE(((r.compressed ? 0x80000000 : 0) | r.off) >>> 0, i * 4));
        const tdata = Buffer.concat([th, ents, u32(adler32(ents))]);
        w.section('table', tdata);
        w.section('table2', tdata);
        if (s === nSeg - 1) {
            if (o.digest) {
                const dg = Buffer.alloc(80);
                pick(o.md5, md5, 16).copy(dg, 0);
                pick(o.sha1, sha1, 20).copy(dg, 16);
                dg.writeUInt32LE(adler32(dg.slice(0, 76)), 76);
                w.section('digest', dg);
            }
            const hs = Buffer.alloc(36);
            pick(o.md5, md5, 16).copy(hs, 0);
            hs.writeUInt32LE(adler32(hs.slice(0, 32)), 32);
            w.section('hash', hs);
            w.terminal('done');
        } else {
            w.terminal('next');
        }
        const p = path.join(dir, stem + '.' + ext(s + 1));
        fs.writeFileSync(p, w.buf());
        paths.push(p);
    }
    return paths;
}

/** Deterministic example media: sector n starts with "EXAMPLE SECTOR n", rest a simple pattern. */
function exampleMedia(sectors) {
    const b = Buffer.alloc(sectors * 512);
    for (let i = 0; i < sectors; i++) {
        b.write('EXAMPLE SECTOR ' + i, i * 512, 'latin1');
        for (let k = 32; k < 512; k++) b[i * 512 + k] = (i * 7 + k) & 0xff;
    }
    return b;
}

module.exports = { makeE01, exampleMedia, adler32 };
