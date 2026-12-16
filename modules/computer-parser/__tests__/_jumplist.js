/**
 * Test helper — builds synthetic OLE compound files and Windows jump lists (EXAMPLE DATA ONLY).
 *   buildCfb([{ name, data, big }], { major: 3|4, dirLoop, created, modified })   → Buffer (buf.layout = { ss, fatStart, dirStart, … })
 *   destListBuf({ version, entries:[{ entryNumber, path, lastUsed, pin, count, host, volumeId, fileId, birthVolumeId, birthFileId }] })
 *   buildAutomatic({ version, entries, streams:{ name: Buffer }, noDestList })
 *   buildCustom([[lnkBuf…] per category], { noFooter })
 * Paths, machine names and GUIDs are made up.
 */
'use strict';
const { ft } = require('./_hive');
const { guidBuf } = require('./_lnk');

const ENDOFCHAIN = 0xFFFFFFFE, FREESECT = 0xFFFFFFFF, FATSECT = 0xFFFFFFFD, NOSTREAM = 0xFFFFFFFF;

function buildCfb(streams, o = {}) {
    const major = o.major || 3;
    const ss = major === 4 ? 4096 : 512, per = ss / 4;
    const secs = [], fat = [];
    const alloc = (buf) => {
        if (!buf.length) return ENDOFCHAIN;
        const n = Math.ceil(buf.length / ss), start = secs.length;
        for (let i = 0; i < n; i++) {
            const s = Buffer.alloc(ss);
            buf.copy(s, 0, i * ss, Math.min(buf.length, (i + 1) * ss));
            secs.push(s);
            fat.push(i === n - 1 ? ENDOFCHAIN : start + i + 1);
        }
        return start;
    };
    const miniParts = [], miniFat = [];
    const ents = streams.map((st) => {
        const data = st.data || Buffer.alloc(0);
        if (data.length < 4096 && !st.big) {
            const n = Math.ceil(data.length / 64);
            const start = n ? miniFat.length : ENDOFCHAIN;
            for (let i = 0; i < n; i++) miniFat.push(i === n - 1 ? ENDOFCHAIN : miniFat.length + 1);
            if (n) { const p = Buffer.alloc(n * 64); data.copy(p); miniParts.push(p); }
            return { name: st.name, start, size: data.length };
        }
        return { name: st.name, start: alloc(data), size: data.length };
    });
    const miniStream = Buffer.concat(miniParts);
    const rootStart = miniStream.length ? alloc(miniStream) : ENDOFCHAIN;
    let mfStart = ENDOFCHAIN, numMiniFat = 0;
    if (miniFat.length) {
        numMiniFat = Math.ceil(miniFat.length * 4 / ss);
        const b = Buffer.alloc(numMiniFat * ss, 0xFF);
        miniFat.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
        mfStart = alloc(b);
    }
    const nDir = ents.length + 1;
    const dir = Buffer.alloc(Math.ceil(nDir * 128 / ss) * ss);
    for (let i = 0; i * 128 < dir.length; i++) { dir.writeUInt32LE(NOSTREAM, i * 128 + 0x44); dir.writeUInt32LE(NOSTREAM, i * 128 + 0x48); dir.writeUInt32LE(NOSTREAM, i * 128 + 0x4C); }
    const writeEnt = (i, name, type, right, child, start, size) => {
        const o2 = i * 128;
        const nb = Buffer.from(name, 'utf16le');
        nb.copy(dir, o2, 0, 62);
        dir.writeUInt16LE(Math.min(nb.length, 62) + 2, o2 + 0x40);
        dir[o2 + 0x42] = type; dir[o2 + 0x43] = 1;
        dir.writeUInt32LE(NOSTREAM, o2 + 0x44); dir.writeUInt32LE(right >>> 0, o2 + 0x48); dir.writeUInt32LE(child >>> 0, o2 + 0x4C);
        if (o.created) dir.writeBigUInt64LE(ft(o.created), o2 + 0x64);
        if (o.modified) dir.writeBigUInt64LE(ft(o.modified), o2 + 0x6C);
        dir.writeUInt32LE(start >>> 0, o2 + 0x74);
        dir.writeUInt32LE(size >>> 0, o2 + 0x78);
    };
    writeEnt(0, 'Root Entry', 5, NOSTREAM, ents.length ? 1 : NOSTREAM, rootStart, miniStream.length);
    ents.forEach((e, k) => writeEnt(k + 1, e.name, 2, k + 2 <= ents.length ? k + 2 : (o.dirLoop ? 1 : NOSTREAM), NOSTREAM, e.start, e.size));
    const dirStart = alloc(dir);
    let nFat = 1;
    while (nFat * per < secs.length + nFat) nFat++;
    const fatStart = secs.length;
    for (let i = 0; i < nFat; i++) { secs.push(Buffer.alloc(ss, 0xFF)); fat.push(FATSECT); }
    fat.forEach((v, i) => secs[fatStart + Math.floor(i / per)].writeUInt32LE(v >>> 0, (i % per) * 4));
    const h = Buffer.alloc(ss);
    Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(h, 0);
    h.writeUInt16LE(0x3E, 0x18); h.writeUInt16LE(major, 0x1A); h.writeUInt16LE(0xFFFE, 0x1C);
    h.writeUInt16LE(major === 4 ? 12 : 9, 0x1E); h.writeUInt16LE(6, 0x20);
    h.writeUInt32LE(major === 4 ? Math.ceil(dir.length / ss) : 0, 0x28);
    h.writeUInt32LE(nFat, 0x2C); h.writeUInt32LE(dirStart, 0x30); h.writeUInt32LE(4096, 0x38);
    h.writeUInt32LE(mfStart >>> 0, 0x3C); h.writeUInt32LE(numMiniFat, 0x40);
    h.writeUInt32LE(ENDOFCHAIN, 0x44); h.writeUInt32LE(0, 0x48);
    for (let i = 0; i < 109; i++) h.writeUInt32LE(i < nFat ? fatStart + i : FREESECT, 0x4C + i * 4);
    const buf = Buffer.concat([h].concat(secs));
    buf.layout = { ss, fatStart, nFat, dirStart, rootStart, mfStart, ents };
    return buf;
}

function destListBuf(o) {
    const version = o.version == null ? 4 : o.version;
    const v3 = version >= 2;   // same rule as the parser: version 1 = old layout, 2 and later = newer layout
    const parts = o.entries.map((e) => {
        const path = Buffer.from(e.path || '', 'utf16le');
        const fixed = v3 ? 130 : 114;
        const b = Buffer.alloc(fixed + path.length + (v3 ? 4 : 0));
        Buffer.from('0123456789abcdef', 'hex').copy(b, 0);
        guidBuf(e.volumeId || '00000000-0000-0000-0000-000000000000').copy(b, 8);
        guidBuf(e.fileId || '00000000-0000-0000-0000-000000000000').copy(b, 24);
        guidBuf(e.birthVolumeId || e.volumeId || '00000000-0000-0000-0000-000000000000').copy(b, 40);
        guidBuf(e.birthFileId || e.fileId || '00000000-0000-0000-0000-000000000000').copy(b, 56);
        Buffer.from(e.host || '', 'latin1').copy(b, 72, 0, 15);
        b.writeUInt32LE(e.entryNumber, 88);
        if (e.lastUsed) b.writeBigUInt64LE(ft(e.lastUsed), 100);
        b.writeInt32LE(e.pin == null ? -1 : e.pin, 108);
        if (v3) { b.writeInt32LE(-1, 112); b.writeUInt32LE(e.count || 0, 116); b.writeUInt16LE(path.length / 2, 128); path.copy(b, 130); }
        else { b.writeUInt16LE(path.length / 2, 112); path.copy(b, 114); }
        // e.extra (Buffer, first u32 non-zero) replaces the 4 trailing bytes, like the undocumented block in version 6
        if (v3 && e.extra) return Buffer.concat([b.subarray(0, b.length - 4), e.extra]);
        return b;
    });
    const h = Buffer.alloc(32);
    h.writeUInt32LE(version, 0); h.writeUInt32LE(o.count != null ? o.count : o.entries.length, 4);
    h.writeUInt32LE(o.entries.filter((e) => e.pin != null && e.pin >= 0).length, 8);
    h.writeUInt32LE(Math.max(0, ...o.entries.map((e) => e.entryNumber)), 16);
    h.writeBigUInt64LE(BigInt(o.entries.length), 24);
    return Buffer.concat([h].concat(parts));
}

function buildAutomatic(o) {
    const streams = [];
    if (!o.noDestList) streams.push({ name: 'DestList', data: o.destList || destListBuf(o) });
    for (const [name, data] of Object.entries(o.streams || {})) streams.push({ name, data });
    return buildCfb(streams, o.cfb || {});
}

const LNK_GUID = '00021401-0000-0000-c000-000000000046';
function buildCustom(cats, o = {}) {
    const parts = [];
    const h = Buffer.alloc(12);
    h.writeUInt32LE(2, 0); h.writeUInt32LE(cats.length, 4);
    parts.push(h);
    cats.forEach((lnks, i) => {
        const name = Buffer.from('Example category ' + (i + 1), 'utf16le');
        const ch = Buffer.alloc(2 + 4);
        ch.writeUInt32LE(0, 0); ch.writeUInt16LE(name.length / 2, 4);
        const cnt = Buffer.alloc(4); cnt.writeUInt32LE(lnks.length, 0);
        parts.push(ch, name, cnt);
        for (const l of lnks) parts.push(guidBuf(LNK_GUID), l);
        if (!o.noFooter || i < cats.length - 1) { const f = Buffer.alloc(4); f.writeUInt32LE(0xBABFFBAB, 0); parts.push(f); }
    });
    return Buffer.concat(parts);
}

module.exports = { buildCfb, destListBuf, buildAutomatic, buildCustom, ENDOFCHAIN, FREESECT, NOSTREAM };
