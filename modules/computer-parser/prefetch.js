/**
 * Computer Parser — Windows Prefetch (.pf) reader, pure JS. Layouts follow the libscca "Windows Prefetch File
 * (PF) format" documentation (format versions 17 XP/2003, 23 Vista/7, 26 8.x, 30 Windows 10, 31 Windows 11).
 *
 *   parsePrefetch(buf[, { maxOut }]) → {
 *       compressed, mam: { signature, format, hasChecksum, checksum, size } | null,
 *       version, versionLabel, variant, layout (the layout used, or null when unknown), exeName, hash, hashHex, headerFlags, storedSize,
 *       info: { metricsOffset, metricsCount, traceOffset, traceCount, namesOffset, namesSize, volsOffset, volsCount, volsSize, size },
 *       runCount, runCountOffset, lastRuns: [{ slot, offset, ft: { raw, ms, iso } }]   (non-zero slots; slot 1 = most recent),
 *       files: [{ name, ref: { entry, seq } | null, flags }], filesTotal,
 *       volumes: [{ index, offset, devicePath, created, serial, serialText, dirs: [string], dirsTotal, fileRefCount }],
 *       data (the uncompressed file), problems: [string] }
 *   throws (err.code NOT_PREFETCH / BAD_DATA / TOO_BIG) when the file is not a Prefetch file VIPER can read.
 *
 * Compressed files ("MAM" header, Windows 10 and later) are LZXPRESS Huffman (xpress-huffman.js). A part that
 * cannot be read is listed in problems; values are as stored and nothing is filled in.
 */
'use strict';

const { decompress } = require('./xpress-huffman');
const { filetime } = require('./regf');

const MAX_OUT = 64 * 1024 * 1024;
const FILES_MAX = 5000;
const DIRS_MAX = 2000;
const VERSIONS = { 17: 'Windows XP / Server 2003', 23: 'Windows Vista / 7', 26: 'Windows 8 / 8.1', 30: 'Windows 10', 31: 'Windows 11' };
// Per version: file information size, expected metrics offset, run count / last run positions (from the file start).
const LAYOUT = {
    17: { info: 68, metrics: 0x98, runCount: 84 + 60, runs: 84 + 36, nRuns: 1, metricSize: 20, volSize: 40 },
    23: { info: 156, metrics: 0xF0, runCount: 84 + 68, runs: 84 + 44, nRuns: 1, metricSize: 32, volSize: 104 },
    26: { info: 220, metrics: 0x130, runCount: 84 + 124, runs: 84 + 44, nRuns: 8, metricSize: 32, volSize: 104 },
    '30.1': { info: 220, metrics: 0x130, runCount: 84 + 124, runs: 84 + 44, nRuns: 8, metricSize: 32, volSize: 96 },
    '30.2': { info: 212, metrics: 0x128, runCount: 84 + 116, runs: 84 + 44, nRuns: 8, metricSize: 32, volSize: 96 },
};

function err(code, msg) { return Object.assign(new Error(msg), { code }); }
const hex8 = (n) => (n >>> 0).toString(16).toUpperCase().padStart(8, '0');

/** UTF-16LE, stopping at the first NUL (unpaired surrogates are kept as Node decodes them). */
function utf16z(buf, off, maxBytes) {
    const end = Math.min(buf.length, off + maxBytes);
    let e = end - ((end - off) % 2);
    for (let i = off; i + 1 < e; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) { e = i; break; }
    return off < e ? buf.toString('utf16le', off, e) : '';
}

/** "MAM" header → { signature, format, hasChecksum, checksum, size, dataOffset } | null */
function mamHeader(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 8 || buf[0] !== 0x4D || buf[1] !== 0x41 || buf[2] !== 0x4D) return null;
    const b3 = buf[3];
    const hasChecksum = (b3 & 0x80) !== 0;
    return {
        signature: buf.subarray(0, 4).toString('hex').toUpperCase(), format: b3 & 0x0F, hasChecksum,
        checksum: hasChecksum && buf.length >= 12 ? hex8(buf.readUInt32LE(8)) : null,
        size: buf.readUInt32LE(4), dataOffset: hasChecksum ? 12 : 8,
    };
}

function parsePrefetch(input, o) {
    const opt = o || {};
    if (!Buffer.isBuffer(input) || input.length < 8) throw err('NOT_PREFETCH', 'The file is too small to be a Prefetch file.');
    const problems = [];
    const mam = mamHeader(input);
    let buf = input;
    if (mam) {
        if (mam.format !== 4) throw err('BAD_DATA', `The file is compressed with a method VIPER does not read (MAM format ${mam.format}; only 4, Xpress Huffman, is read).`);
        buf = decompress(input.subarray(mam.dataOffset), mam.size, { maxOut: opt.maxOut || MAX_OUT });
    }
    if (buf.length < 84 || buf.toString('latin1', 4, 8) !== 'SCCA') throw err('NOT_PREFETCH', mam ? 'The decompressed data is not a Prefetch file (no SCCA signature).' : 'Not a Prefetch file (no SCCA or MAM signature).');
    const version = buf.readUInt32LE(0);
    if (!VERSIONS[version]) throw err('BAD_DATA', `Prefetch format version ${version} is not one VIPER reads (17, 23, 26, 30, 31).`);
    const u32 = (p) => (p >= 0 && p + 4 <= buf.length ? buf.readUInt32LE(p) : null);
    const out = {
        compressed: !!mam, mam: mam ? { signature: mam.signature, format: mam.format, hasChecksum: mam.hasChecksum, checksum: mam.checksum, size: mam.size } : null,
        version, versionLabel: VERSIONS[version], variant: null, layout: null,
        storedSize: u32(12), exeName: utf16z(buf, 16, 60), hash: u32(76), hashHex: hex8(u32(76)), headerFlags: u32(80),
        info: null, runCount: null, runCountOffset: null, lastRuns: [],
        files: [], filesTotal: 0, volumes: [], data: buf, problems,
    };
    if (out.storedSize !== buf.length) problems.push(`The size stored in the header (${out.storedSize} bytes) is not the ${mam ? 'decompressed ' : ''}file size (${buf.length} bytes).`);

    const info = {
        metricsOffset: u32(84), metricsCount: u32(88), traceOffset: u32(92), traceCount: u32(96),
        namesOffset: u32(100), namesSize: u32(104), volsOffset: u32(108), volsCount: u32(112), volsSize: u32(116),
    };
    let key = String(version);
    if (version === 30 || version === 31) {
        if (info.metricsOffset === 0x130) { key = '30.1'; out.variant = 1; }
        else if (info.metricsOffset === 0x128) { key = '30.2'; out.variant = 2; }
        else key = null;
    }
    const L = key && LAYOUT[key];
    info.size = L ? L.info : null;
    out.info = info;
    if (!L) problems.push(`The file information layout (metrics at offset ${info.metricsOffset}) is not one VIPER knows for version ${version}; run count and run times were not read.`);
    else {
        if (info.metricsOffset !== L.metrics) problems.push(`The file metrics offset (${info.metricsOffset}) is not the usual ${L.metrics} for version ${version}; values were read at the documented positions.`);
        if (version === 31) out.layout = 'version 30 variant ' + out.variant + ' (documented to match version 31)';
        else out.layout = 'version ' + version + (out.variant ? ' variant ' + out.variant : '');
        out.runCount = u32(L.runCount);
        out.runCountOffset = L.runCount;
        for (let i = 0; i < L.nRuns; i++) {
            const p = L.runs + i * 8;
            if (p + 8 > buf.length) break;
            const ft = filetime(buf, p);
            if (ft.raw && !/^0x0+$/.test(ft.raw)) out.lastRuns.push({ slot: i + 1, offset: p, ft });
        }
    }

    // files (metrics array → names), else the names section split at NULs
    const inBuf = (off, len) => off != null && len != null && off >= 0 && len >= 0 && off + len <= buf.length;
    if (!inBuf(info.namesOffset, info.namesSize)) problems.push('The file name list is outside the file; files referenced were not read.');
    else {
        const msize = L ? L.metricSize : (version === 17 ? 20 : 32);
        const count = info.metricsCount || 0;
        if (count && inBuf(info.metricsOffset, count * msize)) {
            out.filesTotal = count;
            for (let i = 0; i < Math.min(count, FILES_MAX); i++) {
                const e = info.metricsOffset + i * msize;
                const nOff = buf.readUInt32LE(e + (msize === 20 ? 8 : 12)), nLen = buf.readUInt32LE(e + (msize === 20 ? 12 : 16));
                const flags = buf.readUInt32LE(e + (msize === 20 ? 16 : 20));
                if (nOff + nLen * 2 > info.namesSize) { problems.push(`File metrics entry ${i + 1} points outside the file name list.`); continue; }
                let ref = null;
                if (msize === 32) {
                    const lo = buf.readUInt32LE(e + 24), hi = buf.readUInt16LE(e + 28), seq = buf.readUInt16LE(e + 30);
                    const entry = hi * 4294967296 + lo;
                    if (entry || seq) ref = { entry, seq };
                }
                out.files.push({ name: buf.toString('utf16le', info.namesOffset + nOff, info.namesOffset + nOff + nLen * 2), ref, flags });
            }
        } else {
            if (count) problems.push('The file metrics array is outside the file; file names were read from the name list only.');
            const names = buf.toString('utf16le', info.namesOffset, info.namesOffset + info.namesSize - (info.namesSize % 2)).split('\0').filter(Boolean);
            out.filesTotal = names.length;
            for (const name of names.slice(0, FILES_MAX)) out.files.push({ name, ref: null, flags: null });
        }
    }

    // volumes
    const vsize = L ? L.volSize : (version === 17 ? 40 : version >= 30 ? 96 : 104);
    if (!info.volsCount) { /* none stored */ } else if (!inBuf(info.volsOffset, info.volsCount * vsize)) problems.push('The volume information is outside the file; volumes were not read.');
    else {
        const base = info.volsOffset;
        for (let i = 0; i < Math.min(info.volsCount, 64); i++) {
            const e = base + i * vsize;
            const pOff = buf.readUInt32LE(e), pLen = buf.readUInt32LE(e + 4);
            const v = {
                index: i + 1, offset: e,
                devicePath: inBuf(base + pOff, pLen * 2) ? buf.toString('utf16le', base + pOff, base + pOff + pLen * 2) : null,
                created: filetime(buf, e + 8), serial: buf.readUInt32LE(e + 16), serialText: null,
                dirs: [], dirsTotal: buf.readUInt32LE(e + 32), fileRefCount: null,
            };
            v.serialText = hex8(v.serial).replace(/^(.{4})/, '$1-');
            if (v.devicePath == null) problems.push(`Volume ${i + 1}: its device path is outside the file.`);
            const rOff = buf.readUInt32LE(e + 20), rSize = buf.readUInt32LE(e + 24);
            if (rSize >= 8 && inBuf(base + rOff, 8)) v.fileRefCount = buf.readUInt32LE(base + rOff + 4);
            let p = base + buf.readUInt32LE(e + 28);
            for (let d = 0; d < Math.min(v.dirsTotal, DIRS_MAX); d++) {
                if (!inBuf(p, 2)) { problems.push(`Volume ${i + 1}: the folder list ends early (${d} of ${v.dirsTotal} read).`); break; }
                const chars = buf.readUInt16LE(p);
                if (!inBuf(p + 2, (chars + 1) * 2)) { problems.push(`Volume ${i + 1}: the folder list ends early (${d} of ${v.dirsTotal} read).`); break; }
                v.dirs.push(buf.toString('utf16le', p + 2, p + 2 + chars * 2));
                p += 2 + (chars + 1) * 2;
            }
            out.volumes.push(v);
        }
    }
    return out;
}

/** "NAME.EXE-1A2B3C4D.pf" → { name, hash } | null (an ADS name such as "notepad.exe:x.pf" has no hash). */
function pfNameParts(fileName) {
    const m = /^(.*)-([0-9A-F]{8})\.pf$/i.exec(String(fileName || ''));
    return m ? { name: m[1], hash: m[2].toUpperCase() } : null;
}

module.exports = { parsePrefetch, mamHeader, pfNameParts, VERSIONS, LAYOUT, FILES_MAX };
