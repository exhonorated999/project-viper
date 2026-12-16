/**
 * Computer Parser — Windows shortcut (LNK, MS-SHLLINK) reader. Pure JS, read-only, no I/O.
 *
 *   const { parseLnk } = require('./lnk');
 *   const l = parseLnk(buf)   // throws .code BAD_LNK when buf is not a shortcut
 *
 * Every value keeps the file offset it was read from (l.off.*), so the preview can say where it came
 * from. Text marked ANSI is read as Latin-1: the code page of the computer is not known.
 * Nothing here decides what a value means.
 */
'use strict';

const { filetime } = require('./regf');

const LNK_CLSID = '00021401-0000-0000-c000-000000000046';
const FLAGS = [
    [0x1, 'HasLinkTargetIDList'], [0x2, 'HasLinkInfo'], [0x4, 'HasName'], [0x8, 'HasRelativePath'], [0x10, 'HasWorkingDir'],
    [0x20, 'HasArguments'], [0x40, 'HasIconLocation'], [0x80, 'IsUnicode'], [0x100, 'ForceNoLinkInfo'], [0x200, 'HasExpString'],
    [0x400, 'RunInSeparateProcess'], [0x1000, 'HasDarwinID'], [0x2000, 'RunAsUser'], [0x4000, 'HasExpIcon'], [0x8000, 'NoPidlAlias'],
    [0x20000, 'RunWithShimLayer'], [0x40000, 'ForceNoLinkTrack'], [0x80000, 'EnableTargetMetadata'], [0x100000, 'DisableLinkPathTracking'],
    [0x200000, 'DisableKnownFolderTracking'], [0x400000, 'DisableKnownFolderAlias'], [0x800000, 'AllowLinkToLink'], [0x1000000, 'UnaliasOnSave'],
    [0x2000000, 'PreferEnvironmentPath'], [0x4000000, 'KeepLocalIDListForUNCTarget'],
];
const ATTRS = [[0x1, 'read-only'], [0x2, 'hidden'], [0x4, 'system'], [0x10, 'folder'], [0x20, 'archive'], [0x80, 'normal'], [0x100, 'temporary'],
    [0x200, 'sparse'], [0x400, 'reparse point'], [0x800, 'compressed'], [0x1000, 'offline'], [0x2000, 'not content indexed'], [0x4000, 'encrypted']];
const DRIVE_TYPES = ['Unknown', 'No root folder', 'Removable', 'Fixed', 'Network', 'CD-ROM', 'RAM disk'];
const SHOW = { 1: 'Normal window', 3: 'Maximized', 7: 'Minimized' };
const BLOCKS = {
    0xA0000001: 'Environment variables', 0xA0000002: 'Console', 0xA0000003: 'Distributed link tracker', 0xA0000004: 'Console code page',
    0xA0000005: 'Special folder', 0xA0000006: 'Darwin (installer)', 0xA0000007: 'Icon environment', 0xA0000008: 'Shim layer',
    0xA0000009: 'Property store', 0xA000000B: 'Known folder', 0xA000000C: 'ID list (Vista and later)',
};
/** Root folder shell items (CLSID) seen in target ID lists. */
const ROOT_CLSIDS = {
    '20d04fe0-3aea-1069-a2d8-08002b30309d': 'This PC',
    '59031a47-3f72-44a7-89c5-5595fe6b30ee': 'User files',
    '450d8fba-ad25-11d0-98a8-0800361b1103': 'Documents',
    'f02c1a0d-be21-4350-88b0-7367fc96ef3c': 'Network',
    '645ff040-5081-101b-9f08-00aa002f954e': 'Recycle Bin',
    '031e4825-7b94-4dc3-b131-e946b44c8dd5': 'Libraries',
    '679f85cb-0220-4080-b29b-5540cc05aab6': 'Quick access',
    '208d2c60-3aea-1069-a2d7-08002b30309d': 'Network (My Network Places)',
    '871c5380-42a0-1069-a2ea-08002b30309d': 'Internet Explorer',
    '21ec2020-3aea-1069-a2dd-08002b30309d': 'Control Panel',
    '26ee0668-a00a-44d7-9371-beb064c98683': 'Control Panel (category)',
};

const bad = (m) => Object.assign(new Error(m), { code: 'BAD_LNK' });

function guidAt(b, o) {
    if (o + 16 > b.length) return null;
    const h = (x) => x.toString(16).padStart(2, '0');
    const le = (n, len) => { let s = ''; for (let i = len - 1; i >= 0; i--) s += h(b[o + n + i]); return s; };
    let tail = '';
    for (let i = 8; i < 16; i++) tail += h(b[o + i]);
    return `${le(0, 4)}-${le(4, 2)}-${le(6, 2)}-${tail.slice(0, 4)}-${tail.slice(4)}`;
}
/** UUID version 1 (as Windows link tracking uses): time (100 ns since 1582-10-15, UTC) and node. */
function uuidV1(guid) {
    if (!guid) return null;
    const p = guid.split('-');
    if (p.length !== 5 || p[2][0] !== '1') return null;
    const t = (BigInt('0x' + p[2].slice(1)) << 48n) | (BigInt('0x' + p[1]) << 32n) | BigInt('0x' + p[0]);
    const ms = Number(t / 10000n) - 12219292800000;
    const ok = ms > Date.UTC(1990, 0, 1) && ms < Date.UTC(2200, 0, 1);
    const node = p[4].toUpperCase().replace(/(..)(?!$)/g, '$1:');
    return { raw: '0x' + t.toString(16).toUpperCase(), ms: ok ? ms : null, iso: ok ? new Date(ms).toISOString() : null, node, seq: parseInt(p[3], 16) & 0x3FFF };
}
function cstr(b, o, end, unicode) {
    const e = Math.min(end == null ? b.length : end, b.length);
    if (o < 0 || o >= e) return null;
    if (unicode) {
        let i = o;
        for (; i + 1 < e; i += 2) if (b[i] === 0 && b[i + 1] === 0) break;
        return b.toString('utf16le', o, i - ((i - o) % 2));
    }
    let i = o;
    while (i < e && b[i] !== 0) i++;
    return b.toString('latin1', o, i);
}
const names = (v, list) => list.filter(([bit]) => v & bit).map(([, t]) => t);
const printable = (s) => !!s && !/[\u0000-\u001f\ufffd\ud800-\udfff]/.test(s);

/** One shell item → { type, kind, name, clsid } (enough to build a path; the raw bytes stay in the hex box). */
function shellItem(it) {
    const type = it.length > 2 ? it[2] : 0;
    const cls = type & 0x70;
    if (type === 0x1F && it.length >= 20) {
        const clsid = guidAt(it, 4);
        return { type, kind: 'root', clsid, name: ROOT_CLSIDS[clsid] || null };
    }
    if (cls === 0x20) {
        const s = cstr(it, 3, Math.min(it.length, 3 + 20), false);
        return { type, kind: 'volume', name: s && /^[A-Za-z]:\\?$/.test(s) ? s.replace(/\\?$/, '\\') : null };
    }
    if (cls === 0x30 && it.length >= 16) {
        const f = fileItem(it);
        return { type, kind: 'file', name: f ? (f.longName || f.shortName) : null, shortName: f && f.shortName, longName: f && f.longName, folder: f ? !!(f.type & 0x01) : false };
    }
    if (cls === 0x40 && it.length > 5) {
        const s = cstr(it, 5, it.length, false);
        return { type, kind: 'network', name: printable(s) ? s : null };
    }
    return { type, kind: 'other', name: null };
}
/** File-entry shell item: short name at 14, then the 0xBEEF0004 block with the long name. */
function fileItem(item) {
    if (item.length < 16) return null;
    const type = item[2];
    const unicode = !!(type & 0x04);
    let p = 14, shortName;
    if (unicode) {
        let i = p;
        for (; i + 1 < item.length; i += 2) if (item[i] === 0 && item[i + 1] === 0) break;
        shortName = item.toString('utf16le', p, i); p = i + 2;
    } else {
        let e = p;
        while (e < item.length && item[e] !== 0) e++;
        shortName = item.toString('latin1', p, e); p = e + 1;
    }
    if (p % 2) p++;
    let longName = null;
    if (p + 8 <= item.length && item.readUInt32LE(p + 4) === 0xBEEF0004) {
        const size = item.readUInt16LE(p), ver = item.readUInt16LE(p + 2);
        const off = ver >= 9 ? 46 : ver === 8 ? 42 : ver === 7 ? 38 : ver >= 3 ? 20 : null;
        if (off != null && size >= 8 && p + size <= item.length && off < size) {
            const s = cstr(item, p + off, p + size, true);
            if (printable(s)) longName = s;
        }
    }
    return { type, shortName: printable(shortName) ? shortName : null, longName };
}

/** Target ID list → { size, offset, items[], path, partial } */
function parseIdList(b, off) {
    const size = b.readUInt16LE(off);
    const end = off + 2 + size;
    if (end > b.length) throw bad('The target ID list runs past the end of the file.');
    const items = [];
    let p = off + 2;
    while (p + 2 <= end) {
        const n = b.readUInt16LE(p);
        if (n === 0) break;
        if (n < 3 || p + n > end) { items.push({ offset: p, size: n, type: null, kind: 'damaged', name: null }); break; }
        items.push(Object.assign({ offset: p, size: n }, shellItem(b.subarray(p, p + n))));
        p += n;
    }
    // path: volume or network root, then file names; a root folder by itself is shown in [brackets]
    const parts = [];
    let partial = false, anchored = false;
    for (const it of items) {
        if (it.kind === 'root') { if (it.clsid !== '20d04fe0-3aea-1069-a2d8-08002b30309d') parts.push('[' + (it.name || '{' + it.clsid + '}') + ']'); continue; }
        if (it.kind === 'volume' && it.name) { parts.length = 0; parts.push(it.name.replace(/\\$/, '')); anchored = true; continue; }
        if (it.kind === 'network' && it.name) { parts.length = 0; parts.push(it.name); anchored = true; continue; }
        if (it.kind === 'file' && it.name) { parts.push(it.name); continue; }
        partial = true;
        parts.push('[item 0x' + (it.type == null ? '??' : it.type.toString(16).toUpperCase().padStart(2, '0')) + ']');
    }
    return { offset: off, size, items, path: parts.length ? parts.join('\\') : null, partial, anchored, end };
}

function parseLinkInfo(b, li) {
    if (li + 28 > b.length) throw bad('The LinkInfo structure runs past the end of the file.');
    const size = b.readUInt32LE(li), hsize = b.readUInt32LE(li + 4), flags = b.readUInt32LE(li + 8);
    if (size < 28 || li + size > b.length) throw bad('The LinkInfo size does not fit the file.');
    const end = li + size;
    const out = { offset: li, size, flags, volume: null, localBasePath: null, commonPathSuffix: null, net: null, off: {} };
    const volOff = b.readUInt32LE(li + 12), lbp = b.readUInt32LE(li + 16), cnrl = b.readUInt32LE(li + 20), cps = b.readUInt32LE(li + 24);
    const lbpU = hsize >= 0x24 ? b.readUInt32LE(li + 28) : 0, cpsU = hsize >= 0x24 ? b.readUInt32LE(li + 32) : 0;
    if ((flags & 1) && volOff && li + volOff + 16 <= end) {
        const v = li + volOff;
        const driveType = b.readUInt32LE(v + 4), ser = b.readUInt32LE(v + 8), lo = b.readUInt32LE(v + 12);
        const vEnd = Math.min(end, v + b.readUInt32LE(v));
        let label = null, labelAt = null, labelUnicode = false;
        if (lo === 0x14 && v + 20 <= end) { labelAt = v + b.readUInt32LE(v + 16); labelUnicode = true; label = cstr(b, labelAt, vEnd, true); }
        else if (lo) { labelAt = v + lo; label = cstr(b, labelAt, vEnd, false); }
        out.volume = {
            offset: v, driveType, driveTypeName: DRIVE_TYPES[driveType] || `Value ${driveType}`,
            serialRaw: ser, serial: ser.toString(16).toUpperCase().padStart(8, '0').replace(/(.{4})/, '$1-'), serialOffset: v + 8,
            label: label || null, labelOffset: labelAt, labelUnicode,
        };
    }
    if (flags & 1) {
        if (lbpU) { out.localBasePath = cstr(b, li + lbpU, end, true); out.off.localBasePath = li + lbpU; out.localBaseUnicode = true; }
        else if (lbp) { out.localBasePath = cstr(b, li + lbp, end, false); out.off.localBasePath = li + lbp; }
    }
    if (cpsU) { out.commonPathSuffix = cstr(b, li + cpsU, end, true); out.off.commonPathSuffix = li + cpsU; }
    else if (cps) { out.commonPathSuffix = cstr(b, li + cps, end, false); out.off.commonPathSuffix = li + cps; }
    if ((flags & 2) && cnrl && li + cnrl + 20 <= end) {
        const c = li + cnrl;
        const cEnd = Math.min(end, c + b.readUInt32LE(c));
        const nOff = b.readUInt32LE(c + 8), dOff = b.readUInt32LE(c + 12), cf = b.readUInt32LE(c + 4);
        const uni = nOff > 0x14 && c + 28 <= end;
        const netName = uni ? cstr(b, c + b.readUInt32LE(c + 20), cEnd, true) : cstr(b, c + nOff, cEnd, false);
        const devName = (cf & 1) ? (uni && b.readUInt32LE(c + 24) ? cstr(b, c + b.readUInt32LE(c + 24), cEnd, true) : dOff ? cstr(b, c + dOff, cEnd, false) : null) : null;
        out.net = { offset: c, netName: netName || null, deviceName: devName || null, providerType: (cf & 2) ? b.readUInt32LE(c + 16) : null };
    }
    return out;
}

function parseExtra(b, p, problems) {
    const out = { blocks: [], tracker: null, envTarget: null, knownFolder: null, specialFolder: null, darwin: null };
    let guard = 0;
    while (p + 4 <= b.length && guard++ < 64) {
        const size = b.readUInt32LE(p);
        if (size < 4) { out.end = p + 4; break; }
        if (size < 8 || p + size > b.length) { problems.push(`An extra data block at offset ${p} runs past the end of the file.`); break; }
        const sig = b.readUInt32LE(p + 4);
        out.blocks.push({ offset: p, size, signature: sig, name: BLOCKS[sig] || null });
        if (sig === 0xA0000003 && size >= 0x60) {
            const vol = guidAt(b, p + 32), file = guidAt(b, p + 48), bvol = guidAt(b, p + 64), bfile = guidAt(b, p + 80);
            out.tracker = { offset: p, machineId: cstr(b, p + 16, p + 32, false) || null, volumeId: vol, fileId: file, birthVolumeId: bvol, birthFileId: bfile, fileUuid: uuidV1(file), birthUuid: uuidV1(bfile) };
        } else if (sig === 0xA0000001 && size >= 268) {
            const u = size >= 788 ? cstr(b, p + 268, p + 788, true) : null;
            out.envTarget = { offset: u ? p + 268 : p + 8, text: u || cstr(b, p + 8, p + 268, false) || null };
        } else if (sig === 0xA0000006 && size >= 268) {
            out.darwin = cstr(b, p + 268, p + Math.min(size, 788), true) || cstr(b, p + 8, p + 268, false) || null;
        } else if (sig === 0xA000000B && size >= 28) {
            out.knownFolder = { offset: p + 8, guid: guidAt(b, p + 8) };
        } else if (sig === 0xA0000005 && size >= 16) {
            out.specialFolder = { offset: p + 8, id: b.readUInt32LE(p + 8) };
        }
        p += size;
    }
    return out;
}

/** A shortcut file → everything VIPER reads from it, with offsets. */
function parseLnk(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 76) throw bad('Too short to be a shortcut (' + (buf ? buf.length : 0) + ' bytes).');
    if (buf.readUInt32LE(0) !== 0x4C || guidAt(buf, 4) !== LNK_CLSID) throw bad('Not a shortcut: the header size or class id is not the one Windows writes.');
    const flags = buf.readUInt32LE(20), attributes = buf.readUInt32LE(24);
    const unicode = !!(flags & 0x80);
    const out = {
        flags, flagNames: names(flags, FLAGS), attributes, attributeNames: names(attributes, ATTRS),
        created: filetime(buf, 28), accessed: filetime(buf, 36), modified: filetime(buf, 44),
        fileSize: buf.readUInt32LE(52), iconIndex: buf.readInt32LE(56), showCommand: buf.readUInt32LE(60), showName: SHOW[buf.readUInt32LE(60)] || null,
        idList: null, linkInfo: null, strings: {}, extra: null, target: null, problems: [], unicode, off: {},
    };
    let p = 76;
    try {
        if (flags & 0x1) {
            if (p + 2 > buf.length) throw bad('The target ID list size is past the end of the file.');
            out.idList = parseIdList(buf, p);
            p = out.idList.end;
        }
        if ((flags & 0x2) && !(flags & 0x100)) {
            out.linkInfo = parseLinkInfo(buf, p);
            p += out.linkInfo.size;
        }
        for (const [bit, key] of [[0x4, 'name'], [0x8, 'relativePath'], [0x10, 'workingDir'], [0x20, 'arguments'], [0x40, 'iconLocation']]) {
            if (!(flags & bit)) continue;
            if (p + 2 > buf.length) throw bad(`The ${key} text is past the end of the file.`);
            const n = buf.readUInt16LE(p);
            const len = unicode ? n * 2 : n;
            if (p + 2 + len > buf.length) throw bad(`The ${key} text runs past the end of the file.`);
            out.strings[key] = unicode ? buf.toString('utf16le', p + 2, p + 2 + len) : buf.toString('latin1', p + 2, p + 2 + len);
            out.off[key] = p;
            p += 2 + len;
        }
        out.extra = parseExtra(buf, p, out.problems);
        out.end = out.extra.end || null;
    } catch (x) {
        out.problems.push((x && x.message) || String(x));
    }
    // target path: LinkInfo first (as Windows resolves it), then the ID list, then the environment block
    const L = out.linkInfo;
    if (L && L.localBasePath) out.target = { path: L.localBasePath + (L.commonPathSuffix ? (/\\$/.test(L.localBasePath) ? '' : '\\') + L.commonPathSuffix : ''), from: 'LinkInfo local base path' + (L.commonPathSuffix ? ' + common path suffix' : ''), offset: L.off.localBasePath };
    else if (L && L.net && L.net.netName) out.target = { path: L.net.netName + (L.commonPathSuffix ? '\\' + L.commonPathSuffix : ''), from: 'LinkInfo network share' + (L.commonPathSuffix ? ' + common path suffix' : ''), offset: L.net.offset };
    else if (out.idList && out.idList.path) out.target = { path: out.idList.path, from: 'target ID list (shell items)' + (out.idList.partial ? ', partly read' : ''), offset: out.idList.offset };
    else if (out.extra && out.extra.envTarget && out.extra.envTarget.text) out.target = { path: out.extra.envTarget.text, from: 'environment variables block (not expanded)', offset: out.extra.envTarget.offset };
    return out;
}

module.exports = { parseLnk, parseIdList, shellItem, guidAt, uuidV1, LNK_CLSID, DRIVE_TYPES, BLOCKS, ROOT_CLSIDS };
