/**
 * Computer Parser — partition table and volume detection (pure JS, read-only)
 * ─────────────────────────────────────────────────────────────────────────
 * Input is a "source": { size, read(offset, length) -> Buffer } (EwfImage
 * provides read() and mediaSize; tests pass a Buffer-backed source).
 *
 * readVolumes(src, opts) -> {
 *   scheme: 'GPT' | 'MBR' | 'none' | 'unknown',
 *   sectorSize, diskGuid?,
 *   volumes: [{ index, label 'P1'…, schemeType, typeCode, typeName, name?, guid?,
 *               startOffset, lengthBytes, fileSystem, encrypted, status, statusText,
 *               fsInfo? }],
 *   gaps: [{ startOffset, lengthBytes }],      // space not in any partition (>= 1 MiB)
 *   problems: [{ code, message }],
 * }
 *
 * status: 'readable' (VIPER reads this file system) | 'not_read' (recognized,
 * not read in this version) | 'encrypted' | 'unrecognized' | 'out_of_range'.
 * Values are what the table records; nothing is repaired or guessed.
 */
'use strict';

const MIN_GAP = 1024 * 1024;

const MBR_TYPES = {
    0x01: 'FAT12', 0x04: 'FAT16 (< 32 MB)', 0x05: 'Extended', 0x06: 'FAT16', 0x07: 'NTFS / exFAT',
    0x0b: 'FAT32 (CHS)', 0x0c: 'FAT32 (LBA)', 0x0e: 'FAT16 (LBA)', 0x0f: 'Extended (LBA)',
    0x11: 'Hidden FAT12', 0x12: 'Diagnostics / recovery', 0x14: 'Hidden FAT16', 0x16: 'Hidden FAT16',
    0x17: 'Hidden NTFS / exFAT', 0x1b: 'Hidden FAT32', 0x1c: 'Hidden FAT32 (LBA)', 0x1e: 'Hidden FAT16 (LBA)',
    0x27: 'Windows recovery', 0x42: 'Windows dynamic disk (LDM)', 0x82: 'Linux swap', 0x83: 'Linux',
    0x85: 'Linux extended', 0x8e: 'Linux LVM', 0xa5: 'FreeBSD', 0xa8: 'Apple UFS', 0xab: 'Apple boot',
    0xaf: 'Apple HFS / HFS+', 0xde: 'Dell utility', 0xee: 'GPT protective', 0xef: 'EFI system', 0xfd: 'Linux RAID',
};
const EXTENDED = new Set([0x05, 0x0f, 0x85]);

const GPT_TYPES = {
    '00000000-0000-0000-0000-000000000000': 'Unused',
    'C12A7328-F81F-11D2-BA4B-00A0C93EC93B': 'EFI system',
    'E3C9E316-0B5C-4DB8-817D-F92DF00215AE': 'Microsoft reserved',
    'EBD0A0A2-B9E5-4433-87C0-68B6B72699C7': 'Basic data (Windows)',
    'DE94BBA4-06D1-4D40-A16A-BFD50179D6AC': 'Windows recovery',
    '5808C8AA-7E8F-42E0-85D2-E1E90434CFB3': 'Windows LDM metadata',
    'AF9B60A0-1431-4F62-BC68-3311714A69AD': 'Windows LDM data',
    'E75CAF8F-F680-4CEE-AFA3-B001E56EFC2D': 'Windows Storage Spaces',
    '21686148-6449-6E6F-744E-656564454649': 'BIOS boot',
    '0FC63DAF-8483-4772-8E79-3D69D8477DE4': 'Linux file system',
    '0657FD6D-A4AB-43C4-84E5-0933C84B4F4F': 'Linux swap',
    'E6D6D379-F507-44C2-A23C-238F2A3DF928': 'Linux LVM',
    'A19D880F-05FC-4D3B-A006-743F0F84911E': 'Linux RAID',
    '48465300-0000-11AA-AA11-00306543ECAC': 'Apple HFS+',
    '7C3457EF-0000-11AA-AA11-00306543ECAC': 'Apple APFS',
    '426F6F74-0000-11AA-AA11-00306543ECAC': 'Apple boot',
};

const READABLE_FS = new Set(['NTFS', 'FAT12', 'FAT16', 'FAT32']);

const STATUS_TEXT = {
    readable: 'VIPER reads this file system.',
    not_read: 'File system recognized. VIPER does not read it in this version.',
    encrypted: 'Encrypted volume (BitLocker). Contents not readable without a recovery key.',
    unrecognized: 'No file system VIPER recognizes was found at the start of this partition.',
    out_of_range: 'The partition table places this partition partly or wholly past the end of the image.',
    extended: 'Container for further partitions (listed separately).',
};

function guidStr(b, o) {
    const h = (s, e) => b.slice(o + s, o + e).toString('hex');
    const le = (s, e) => Buffer.from(b.slice(o + s, o + e)).reverse().toString('hex');
    return `${le(0, 4)}-${le(4, 6)}-${le(6, 8)}-${h(8, 10)}-${h(10, 16)}`.toUpperCase();
}

function u64(b, o) { return Number(b.readBigUInt64LE(o)); }

function safeRead(src, off, len) {
    if (off < 0 || off >= src.size) return Buffer.alloc(0);
    try { return src.read(off, Math.min(len, src.size - off)); } catch (_) { return Buffer.alloc(0); }
}

/**
 * What file system starts at `off`? Returns { fileSystem, encrypted, details }.
 * Only signatures are used; nothing is mounted.
 */
function detectFs(src, off) {
    const b = safeRead(src, off, 4096);
    const res = { fileSystem: null, encrypted: null, details: {} };
    if (b.length < 512) return res;
    const oem = b.toString('latin1', 3, 11);
    if (oem === '-FVE-FS-') { res.encrypted = 'BitLocker'; return res; }
    if (oem === 'NTFS    ') { res.fileSystem = 'NTFS'; return res; }
    if (oem === 'EXFAT   ') { res.fileSystem = 'exFAT'; return res; }
    if (b.toString('latin1', 3, 7) === 'ReFS') { res.fileSystem = 'ReFS'; return res; }
    const fat = fatKind(b);
    if (fat) {
        res.fileSystem = fat.kind; res.details = fat;
        // BitLocker To Go keeps a FAT32 boot sector with an FVE signature.
        if (b.length >= 512 && b.toString('latin1', 3, 11) === 'MSWIN4.1' && b.indexOf('-FVE-FS-', 0, 'latin1') >= 0) res.encrypted = 'BitLocker';
        return res;
    }
    if (b.length >= 32 + 4 && b.toString('latin1', 32, 36) === 'NXSB') { res.fileSystem = 'APFS'; return res; }
    if (b.length >= 1026) {
        const hfs = b.toString('latin1', 1024, 1026);
        if (hfs === 'H+' || hfs === 'HX') { res.fileSystem = 'HFS+'; return res; }
    }
    if (b.length >= 1024 + 58 && b.readUInt16LE(1024 + 56) === 0xef53) {
        const compat = b.readUInt32LE(1024 + 92), incompat = b.readUInt32LE(1024 + 96);
        res.fileSystem = (incompat & 0x40) ? 'ext4' : (compat & 0x4) ? 'ext3' : 'ext2';
        return res;
    }
    return res;
}

/** FAT boot-sector check (BPB sanity), returns { kind, ... } or null. */
function fatKind(b) {
    if (b.length < 512 || b[510] !== 0x55 || b[511] !== 0xaa) return null;
    if (!(b[0] === 0xeb || b[0] === 0xe9)) return null;
    const bps = b.readUInt16LE(11), spc = b[13], rsv = b.readUInt16LE(14), nf = b[16];
    if (![512, 1024, 2048, 4096].includes(bps)) return null;
    if (!spc || (spc & (spc - 1))) return null;
    if (!rsv || nf < 1 || nf > 4) return null;
    const rootEnt = b.readUInt16LE(17);
    const tot16 = b.readUInt16LE(19), fat16 = b.readUInt16LE(22);
    const tot32 = b.readUInt32LE(32), fat32 = b.readUInt32LE(36);
    const total = tot16 || tot32;
    const fatSz = fat16 || fat32;
    if (!total || !fatSz) return null;
    const rootSecs = Math.ceil((rootEnt * 32) / bps);
    const dataSecs = total - (rsv + nf * fatSz + rootSecs);
    if (dataSecs <= 0) return null;
    const clusters = Math.floor(dataSecs / spc);
    const kind = clusters < 4085 ? 'FAT12' : clusters < 65525 ? 'FAT16' : 'FAT32';
    if (kind === 'FAT32' && fat16) return null;
    return { kind, bytesPerSector: bps, sectorsPerCluster: spc, reservedSectors: rsv, fatCount: nf, rootEntries: rootEnt, totalSectors: total, fatSectors: fatSz, clusters };
}

function finish(v, src) {
    if (v.startOffset + v.lengthBytes > src.size) {
        v.status = 'out_of_range';
    } else if (v.extended) {
        v.status = 'extended';
    } else {
        const d = detectFs(src, v.startOffset);
        v.fileSystem = d.fileSystem; v.encrypted = d.encrypted;
        if (d.encrypted) v.status = 'encrypted';
        else if (d.fileSystem && READABLE_FS.has(d.fileSystem)) v.status = 'readable';
        else if (d.fileSystem) v.status = 'not_read';
        else v.status = 'unrecognized';
    }
    v.statusText = STATUS_TEXT[v.status];
    return v;
}

function readGpt(src, ss, problems) {
    const h = safeRead(src, ss, ss);
    if (h.length < 92 || h.toString('latin1', 0, 8) !== 'EFI PART') return null;
    const entLba = u64(h, 72), n = h.readUInt32LE(80), es = h.readUInt32LE(84);
    const diskGuid = guidStr(h, 56);
    if (es < 128 || es > 4096 || n > 4096) { problems.push({ code: 'GPT', message: `The GPT header lists ${n} entries of ${es} bytes; VIPER did not read them.` }); return { diskGuid, volumes: [] }; }
    const tab = safeRead(src, entLba * ss, n * es);
    const vols = [];
    for (let i = 0; i < n && (i + 1) * es <= tab.length; i++) {
        const o = i * es;
        const type = guidStr(tab, o);
        if (type === '00000000-0000-0000-0000-000000000000') continue;
        const first = u64(tab, o + 32), last = u64(tab, o + 40);
        let name = tab.toString('utf16le', o + 56, o + Math.min(es, 128));
        const z = name.indexOf('\u0000'); if (z >= 0) name = name.slice(0, z);
        vols.push({
            schemeType: 'GPT', tableIndex: i, typeCode: type, typeName: GPT_TYPES[type] || 'Unknown type ' + type,
            guid: guidStr(tab, o + 16), name, startOffset: first * ss, lengthBytes: (last - first + 1) * ss,
            attributes: '0x' + tab.readBigUInt64LE(o + 48).toString(16),
        });
    }
    if (tab.length < n * es) problems.push({ code: 'GPT', message: 'The GPT entry table is cut short by the end of the image.' });
    return { diskGuid, volumes: vols };
}

function mbrEntries(b, base) {
    const out = [];
    for (let i = 0; i < 4; i++) {
        const o = 446 + i * 16;
        const status = b[o], type = b[o + 4];
        const lba = b.readUInt32LE(o + 8), cnt = b.readUInt32LE(o + 12);
        out.push({ i, status, type, lba, cnt, base });
    }
    return out;
}

function readMbr(src, ss, problems) {
    const b = safeRead(src, 0, 512);
    if (b.length < 512 || b[510] !== 0x55 || b[511] !== 0xaa) return null;
    const ents = mbrEntries(b, 0);
    if (ents.some(e => e.type && e.status !== 0 && e.status !== 0x80)) return null;
    const used = ents.filter(e => e.type && e.cnt);
    if (!used.length) return null;
    const vols = [];
    for (const e of used) {
        const v = { schemeType: 'MBR', tableIndex: e.i, typeCode: '0x' + e.type.toString(16).padStart(2, '0'), typeName: MBR_TYPES[e.type] || 'Type 0x' + e.type.toString(16).padStart(2, '0'), bootable: e.status === 0x80, startOffset: e.lba * ss, lengthBytes: e.cnt * ss };
        if (EXTENDED.has(e.type)) {
            v.extended = true;
            vols.push(v);
            // EBR chain: each EBR holds one logical partition + a link to the next.
            const extBase = e.lba;
            let next = e.lba, guard = 0, k = 0;
            const seen = new Set();
            while (next && guard++ < 256) {
                if (seen.has(next)) { problems.push({ code: 'MBR', message: 'The extended partition chain loops; VIPER stopped following it.' }); break; }
                seen.add(next);
                const eb = safeRead(src, next * ss, 512);
                if (eb.length < 512 || eb[510] !== 0x55 || eb[511] !== 0xaa) { problems.push({ code: 'MBR', message: `No extended boot record signature at sector ${next}.` }); break; }
                const [l, link] = mbrEntries(eb, next);
                if (l.type && l.cnt) vols.push({ schemeType: 'MBR', tableIndex: 4 + k++, logical: true, typeCode: '0x' + l.type.toString(16).padStart(2, '0'), typeName: MBR_TYPES[l.type] || 'Type 0x' + l.type.toString(16).padStart(2, '0'), startOffset: (next + l.lba) * ss, lengthBytes: l.cnt * ss });
                next = link.type && EXTENDED.has(link.type) && link.lba ? extBase + link.lba : 0;
            }
        } else vols.push(v);
    }
    return { volumes: vols, protective: used.some(e => e.type === 0xee) };
}

function gapsOf(vols, size) {
    const spans = vols.filter(v => !v.extended && v.status !== 'out_of_range').map(v => [v.startOffset, v.startOffset + v.lengthBytes]).sort((a, b) => a[0] - b[0]);
    const gaps = [];
    let cur = 0;
    for (const [s, e] of spans) { if (s - cur >= MIN_GAP) gaps.push({ startOffset: cur, lengthBytes: s - cur }); cur = Math.max(cur, e); }
    if (size - cur >= MIN_GAP) gaps.push({ startOffset: cur, lengthBytes: size - cur });
    return gaps;
}

function readVolumes(src, opts) {
    const o = opts || {};
    const problems = [];
    let ss = o.sectorSize || 512;
    // A file system boot sector at byte 0 = no partition table (whole-disk volume).
    const at0 = detectFs(src, 0);
    let scheme = 'unknown', vols = [], diskGuid;
    let gpt = readGpt(src, ss, problems);
    if (!gpt && ss === 512) { const g4 = readGpt(src, 4096, problems); if (g4) { gpt = g4; ss = 4096; } }
    if (gpt) { scheme = 'GPT'; vols = gpt.volumes; diskGuid = gpt.diskGuid; }
    else if ((at0.fileSystem || at0.encrypted) && !(at0.fileSystem && at0.fileSystem.startsWith('FAT') && readMbrLooksReal(src, ss))) {
        scheme = 'none';
        vols = [{ schemeType: 'none', tableIndex: 0, typeCode: null, typeName: 'Whole disk (no partition table)', startOffset: 0, lengthBytes: src.size }];
    } else {
        const m = readMbr(src, ss, problems);
        if (m) { scheme = 'MBR'; vols = m.volumes; if (m.protective) problems.push({ code: 'GPT', message: 'The MBR marks the disk as GPT, but no GPT header was found.' }); }
    }
    vols.sort((a, b) => (a.extended ? 1 : 0) - (b.extended ? 1 : 0) || a.startOffset - b.startOffset);
    let n = 0;
    for (const v of vols) {
        finish(v, src);
        if (!v.extended) v.label = 'P' + (++n);
        else v.label = 'EXT';
        v.index = v.extended ? -1 : n - 1;
        v.fileSystem = v.fileSystem || null; v.encrypted = v.encrypted || null;
    }
    const out = vols.filter(v => !v.extended).concat(vols.filter(v => v.extended));
    if (scheme === 'unknown') problems.push({ code: 'NO_TABLE', message: 'No partition table or file system VIPER recognizes was found at the start of the image.' });
    return { scheme, sectorSize: ss, diskGuid: diskGuid || null, volumes: out, gaps: gapsOf(out, src.size), problems };
}

/** A FAT boot sector at 0 can also carry a real MBR table (rare); trust the table only when it is sane. */
function readMbrLooksReal(src, ss) {
    const b = safeRead(src, 0, 512);
    const ents = mbrEntries(b, 0).filter(e => e.type && e.cnt);
    if (!ents.length || ents.some(e => e.status !== 0 && e.status !== 0x80)) return false;
    return ents.every(e => e.lba > 0 && (e.lba + e.cnt) * ss <= src.size && fatKind(safeRead(src, e.lba * ss, 512)));
}

/** Buffer-backed or offset-shifted sources. */
function bufferSource(buf) { return { size: buf.length, read: (o, l) => buf.subarray(o, Math.min(buf.length, o + l)) }; }
function subSource(src, off, len) {
    const size = Math.max(0, Math.min(len, src.size - off));
    return { size, read: (o, l) => (o >= size ? Buffer.alloc(0) : src.read(off + o, Math.min(l, size - o))) };
}

module.exports = { readVolumes, detectFs, fatKind, bufferSource, subSource, guidStr, MBR_TYPES, GPT_TYPES, STATUS_TEXT, READABLE_FS };
