/**
 * Test helper (synthetic data only): builds Windows Prefetch (.pf) files in the layouts prefetch.js reads
 * (format versions 17, 23, 26, 30 variant 1 / 2, 31), optionally MAM-compressed with the test encoder.
 *
 *   buildPf({ version, variant, exe, hash, flags, runCount, runs: [ms, most recent first], files: [{ name, ref, flags }],
 *             volumes: [{ path, created (ms), serial, dirs: [string], refs: [{ entry, seq }] }],
 *             compress, checksum, metricsOffset, storedSize, mamFormat }) → Buffer
 *   VOL, examplePf(opts) → Buffer   (EXAMPLE.EXE, version 30 variant 2, compressed)
 * All names, serials and times are made up.
 */
'use strict';

const { compress: xcompress } = require('./_xpress');

const INFO = { 17: 68, 23: 156, 26: 220, '30.1': 220, '30.2': 212 };
const RUNCOUNT = { 17: 60, 23: 68, 26: 124, '30.1': 124, '30.2': 116 };
const RUNS = { 17: 36, 23: 44, 26: 44, '30.1': 44, '30.2': 44 };
const NRUNS = { 17: 1, 23: 1, 26: 8, '30.1': 8, '30.2': 8 };
const VOL = '\\VOLUME{01d00000a1b2c3d4-1234abcd}';

const ft = (ms) => (ms == null ? 0n : (BigInt(Math.round(ms)) + 11644473600000n) * 10000n);
const u16z = (s) => Buffer.concat([Buffer.from(String(s), 'utf16le'), Buffer.alloc(2)]);
const pad8 = (n) => (n + 7) & ~7;

function layoutKey(version, variant) {
    if (version === 30 || version === 31) return variant === 1 ? '30.1' : '30.2';
    return String(version);
}

function buildPf(o) {
    const opt = Object.assign({ version: 30, exe: 'EXAMPLE.EXE', hash: 0x1A2B3C4D, flags: 0, runCount: 1, runs: [], files: [], volumes: [] }, o || {});
    const version = opt.version;
    const key = layoutKey(version, opt.variant);
    const infoSize = INFO[key];
    const msize = version === 17 ? 20 : 32;
    const vsize = version === 17 ? 40 : version >= 30 ? 96 : 104;
    const metricsOff = 84 + infoSize;

    // file names section
    const nameBufs = opt.files.map((f) => u16z(f.name));
    const nameOffs = [];
    let np = 0;
    for (const b of nameBufs) { nameOffs.push(np); np += b.length; }
    const namesRaw = Buffer.concat(nameBufs.concat([Buffer.alloc(0)]));
    const traceOff = metricsOff + opt.files.length * msize;
    const tsize = version >= 30 ? 8 : 12;
    const traceCount = opt.files.length;            // one chain entry per file, as Windows writes
    const namesOff = traceOff + traceCount * tsize;
    const namesSize = namesRaw.length;
    const volsOff = pad8(namesOff + namesSize);

    // volumes section: entries, then per volume path / file references / folder strings
    const vEntries = Buffer.alloc(opt.volumes.length * vsize);
    const vData = [];
    let vp = vEntries.length;
    opt.volumes.forEach((v, i) => {
        const e = i * vsize;
        const pathBuf = u16z(v.path || VOL);
        vEntries.writeUInt32LE(vp, e);
        vEntries.writeUInt32LE((v.path || VOL).length, e + 4);
        vEntries.writeBigUInt64LE(ft(v.created), e + 8);
        vEntries.writeUInt32LE((v.serial == null ? 0x1234ABCD : v.serial) >>> 0, e + 16);
        vData.push(pathBuf); vp += pathBuf.length;
        vData.push(Buffer.alloc(pad8(vp) - vp)); vp = pad8(vp);
        const refs = v.refs || [];
        const head = version === 17 ? 8 : 16;
        const rb = Buffer.alloc(head + refs.length * 8);
        rb.writeUInt32LE(version === 17 ? 1 : 3, 0);
        rb.writeUInt32LE(refs.length, 4);
        refs.forEach((r, k) => { rb.writeUInt32LE(r.entry >>> 0, head + k * 8); rb.writeUInt16LE(Math.floor(r.entry / 4294967296), head + k * 8 + 4); rb.writeUInt16LE(r.seq || 0, head + k * 8 + 6); });
        vEntries.writeUInt32LE(vp, e + 20);
        vEntries.writeUInt32LE(rb.length, e + 24);
        vData.push(rb); vp += rb.length;
        const dirs = v.dirs || [];
        vEntries.writeUInt32LE(vp, e + 28);
        vEntries.writeUInt32LE(dirs.length, e + 32);
        for (const d of dirs) {
            const db = Buffer.alloc(2); db.writeUInt16LE(d.length, 0);
            const s = u16z(d);
            vData.push(db, s); vp += 2 + s.length;
        }
        if (version >= 23) vEntries.writeUInt32LE(dirs.length, e + (version >= 30 ? 64 : 68));
    });
    vData.push(Buffer.alloc(8));                    // trailing bytes, as real files have
    const volsRaw = Buffer.concat([vEntries].concat(vData));
    const total = volsOff + volsRaw.length;

    const buf = Buffer.alloc(total);
    buf.writeUInt32LE(version, 0);
    buf.write('SCCA', 4, 'latin1');
    buf.writeUInt32LE(version === 17 ? 0x0F : 0x11, 8);
    buf.writeUInt32LE(opt.storedSize == null ? total : opt.storedSize, 12);
    Buffer.from(String(opt.exe).slice(0, 29), 'utf16le').copy(buf, 16);
    buf.writeUInt32LE(opt.hash >>> 0, 76);
    buf.writeUInt32LE(opt.flags >>> 0, 80);
    const I = 84;
    buf.writeUInt32LE(opt.metricsOffset == null ? metricsOff : opt.metricsOffset, I);
    buf.writeUInt32LE(opt.files.length, I + 4);
    buf.writeUInt32LE(traceOff, I + 8);
    buf.writeUInt32LE(traceCount, I + 12);
    buf.writeUInt32LE(namesOff, I + 16);
    buf.writeUInt32LE(namesSize, I + 20);
    buf.writeUInt32LE(volsOff, I + 24);
    buf.writeUInt32LE(opt.volumes.length, I + 28);
    buf.writeUInt32LE(volsRaw.length, I + 32);
    opt.runs.slice(0, NRUNS[key]).forEach((ms, k) => buf.writeBigUInt64LE(ft(ms), I + RUNS[key] + k * 8));
    buf.writeUInt32LE(opt.runCount >>> 0, I + RUNCOUNT[key]);
    if (version >= 23) buf.writeUInt32LE(1, I + RUNCOUNT[key] + 4);
    opt.files.forEach((f, i) => {
        const e = metricsOff + i * msize;
        buf.writeUInt32LE(i, e);                       // trace chain index
        buf.writeUInt32LE(1, e + 4);                   // number of trace entries
        const t = traceOff + i * tsize;
        if (tsize === 12) { buf.writeUInt32LE(0xFFFFFFFF, t); buf.writeUInt32LE(1, t + 4); buf[t + 8] = 0x02; }
        else { buf.writeUInt32LE(1, t); buf[t + 4] = 0x02; buf[t + 5] = 1; }
        if (msize === 20) {
            buf.writeUInt32LE(nameOffs[i], e + 8); buf.writeUInt32LE(f.name.length, e + 12); buf.writeUInt32LE((f.flags || 0) >>> 0, e + 16);
        } else {
            buf.writeUInt32LE(nameOffs[i], e + 12); buf.writeUInt32LE(f.name.length, e + 16); buf.writeUInt32LE((f.flags || 0) >>> 0, e + 20);
            if (f.ref) { buf.writeUInt32LE(f.ref.entry >>> 0, e + 24); buf.writeUInt16LE(Math.floor(f.ref.entry / 4294967296), e + 28); buf.writeUInt16LE(f.ref.seq || 0, e + 30); }
        }
    });
    namesRaw.copy(buf, namesOff);
    volsRaw.copy(buf, volsOff);

    if (!opt.compress) return buf;
    const data = xcompress(buf);
    const head = Buffer.alloc(opt.checksum ? 12 : 8);
    head.write('MAM', 0, 'latin1');
    head[3] = (opt.mamFormat == null ? 4 : opt.mamFormat) | (opt.checksum ? 0x80 : 0);
    head.writeUInt32LE(buf.length, 4);
    if (opt.checksum) head.writeUInt32LE(0xC0FFEE11, 8);
    return Buffer.concat([head, data]);
}

/** The example program: run 3 times, from the example user's folder, version 30 variant 2, compressed. */
function examplePf(o) {
    const opt = o || {};
    const exe = opt.exe || 'EXAMPLE.EXE';
    const dir = opt.dir || '\\USERS\\EXAMPLEUSER\\DOWNLOADS';
    return buildPf(Object.assign({
        version: 30, variant: 2, exe, hash: 0x1A2B3C4D, compress: true,
        runCount: 3, runs: [Date.UTC(2026, 0, 5, 14, 30, 0), Date.UTC(2026, 0, 4, 9, 0, 0), Date.UTC(2026, 0, 2, 8, 15, 0)],
        files: [
            { name: VOL + '\\WINDOWS\\SYSTEM32\\NTDLL.DLL', ref: { entry: 1234, seq: 3 }, flags: 0x200 },
            { name: VOL + '\\WINDOWS\\SYSTEM32\\KERNEL32.DLL', ref: null, flags: 0x200 },
            { name: VOL + dir + '\\' + exe, ref: { entry: 70001, seq: 2 }, flags: 0x200 },
            { name: VOL + dir + '\\NOTES-EXAMPLE.TXT', ref: null, flags: 0x2 },
        ],
        volumes: [{ path: VOL, created: Date.UTC(2025, 5, 1, 12, 0, 0), serial: 0x1234ABCD, dirs: [VOL + '\\USERS', VOL + dir, VOL + '\\WINDOWS', VOL + '\\WINDOWS\\SYSTEM32'] }],
    }, opt.pf || {}));
}

module.exports = { buildPf, examplePf, VOL, ft, layoutKey };
