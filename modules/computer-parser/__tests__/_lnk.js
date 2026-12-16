/**
 * Test helper — builds synthetic Windows shortcut (.lnk) files (EXAMPLE DATA ONLY).
 *   buildLnk({ unicode, created, accessed, modified, size, attrs, idList:[item…], linkInfo:{…}, name, relativePath,
 *              workingDir, arguments, iconLocation, tracker:{machineId, volumeId, fileId}, env, knownFolder, truncate })
 * All paths, serials, machine names and GUIDs are made up.
 */
'use strict';
const { ft } = require('./_hive');
const { fileItem } = require('./_windows');

const u16z = (s) => Buffer.from(s + '\0', 'utf16le');
const az = (s) => Buffer.from(s + '\0', 'latin1');
function guidBuf(g) {
    const h = g.replace(/[{}-]/g, '');
    const b = Buffer.from(h, 'hex');
    const out = Buffer.alloc(16);
    out.writeUInt32LE(b.readUInt32BE(0), 0);
    out.writeUInt16LE(b.readUInt16BE(4), 4);
    out.writeUInt16LE(b.readUInt16BE(6), 6);
    b.copy(out, 8, 8, 16);
    return out;
}
function rootItem(clsid) {
    const b = Buffer.alloc(20);
    b.writeUInt16LE(20, 0); b[2] = 0x1F; b[3] = 0x50;
    guidBuf(clsid).copy(b, 4);
    return b;
}
function volumeItem(letter) {
    const b = Buffer.alloc(25);
    b.writeUInt16LE(25, 0); b[2] = 0x2F;
    Buffer.from(letter, 'latin1').copy(b, 3);
    return b;
}
function netItem(path) {
    const s = az(path);
    const b = Buffer.concat([Buffer.alloc(5), s, Buffer.alloc(2)]);
    b.writeUInt16LE(b.length, 0); b[2] = 0x41;
    return b;
}
function idListBuf(items) {
    const body = Buffer.concat(items.concat([Buffer.alloc(2)]));
    const s = Buffer.alloc(2); s.writeUInt16LE(body.length, 0);
    return Buffer.concat([s, body]);
}
/** LinkInfo with header 0x1C (ANSI) or 0x24 (also Unicode paths). */
function linkInfoBuf(L) {
    const uni = !!L.unicode;
    const hsize = uni ? 0x24 : 0x1C;
    const parts = [];
    let off = hsize;
    const at = (buf) => { const o = off; parts.push(buf); off += buf.length; return o; };
    let flags = 0, volOff = 0, lbp = 0, cnrl = 0, cps = 0, lbpU = 0, cpsU = 0;
    if (L.localBasePath != null) {
        flags |= 1;
        const lab = az(L.label || '');
        const vid = Buffer.alloc(16);
        vid.writeUInt32LE(16 + lab.length, 0); vid.writeUInt32LE(L.driveType == null ? 3 : L.driveType, 4);
        vid.writeUInt32LE(L.serial >>> 0, 8); vid.writeUInt32LE(16, 12);
        volOff = at(Buffer.concat([vid, lab]));
        lbp = at(az(uni ? '' : L.localBasePath));
    }
    if (L.net) {
        flags |= 2;
        const nn = az(L.net.netName), dn = L.net.deviceName ? az(L.net.deviceName) : Buffer.alloc(0);
        const h = Buffer.alloc(20);
        h.writeUInt32LE(20 + nn.length + dn.length, 0); h.writeUInt32LE(L.net.deviceName ? 3 : 2, 4);
        h.writeUInt32LE(20, 8); h.writeUInt32LE(L.net.deviceName ? 20 + nn.length : 0, 12); h.writeUInt32LE(0x20000, 16);
        cnrl = at(Buffer.concat([h, nn, dn]));
    }
    cps = at(az(uni ? '' : (L.commonPathSuffix || '')));
    if (uni) {
        if (L.localBasePath != null) lbpU = at(u16z(L.localBasePath));
        cpsU = at(u16z(L.commonPathSuffix || ''));
    }
    const head = Buffer.alloc(hsize);
    head.writeUInt32LE(off, 0); head.writeUInt32LE(hsize, 4); head.writeUInt32LE(flags, 8);
    head.writeUInt32LE(volOff, 12); head.writeUInt32LE(lbp, 16); head.writeUInt32LE(cnrl, 20); head.writeUInt32LE(cps, 24);
    if (uni) { head.writeUInt32LE(lbpU, 28); head.writeUInt32LE(cpsU, 32); }
    return Buffer.concat([head].concat(parts));
}
function strBuf(s, unicode) {
    const n = Buffer.alloc(2); n.writeUInt16LE(s.length, 0);
    return Buffer.concat([n, unicode ? Buffer.from(s, 'utf16le') : Buffer.from(s, 'latin1')]);
}
function trackerBlock(t) {
    const b = Buffer.alloc(0x60);
    b.writeUInt32LE(0x60, 0); b.writeUInt32LE(0xA0000003, 4); b.writeUInt32LE(0x58, 8);
    Buffer.from(t.machineId, 'latin1').copy(b, 16, 0, 15);
    guidBuf(t.volumeId).copy(b, 32); guidBuf(t.fileId).copy(b, 48);
    guidBuf(t.birthVolumeId || t.volumeId).copy(b, 64); guidBuf(t.birthFileId || t.fileId).copy(b, 80);
    return b;
}
function envBlock(text) {
    const b = Buffer.alloc(788);
    b.writeUInt32LE(788, 0); b.writeUInt32LE(0xA0000001, 4);
    Buffer.from(text, 'latin1').copy(b, 8, 0, 259);
    Buffer.from(text, 'utf16le').copy(b, 268, 0, 518);
    return b;
}
function knownFolderBlock(guid) {
    const b = Buffer.alloc(28);
    b.writeUInt32LE(28, 0); b.writeUInt32LE(0xA000000B, 4);
    guidBuf(guid).copy(b, 8);
    return b;
}

function buildLnk(o) {
    const unicode = o.unicode !== false;
    let flags = unicode ? 0x80 : 0;
    const body = [];
    if (o.idList) { flags |= 0x1; body.push(idListBuf(o.idList)); }
    if (o.linkInfo) { flags |= 0x2; body.push(linkInfoBuf(o.linkInfo)); }
    for (const [bit, key] of [[0x4, 'name'], [0x8, 'relativePath'], [0x10, 'workingDir'], [0x20, 'arguments'], [0x40, 'iconLocation']]) {
        if (o[key] == null) continue;
        flags |= bit; body.push(strBuf(o[key], unicode));
    }
    if (o.tracker) body.push(trackerBlock(o.tracker));
    if (o.env) body.push(envBlock(o.env));
    if (o.knownFolder) body.push(knownFolderBlock(o.knownFolder));
    body.push(Buffer.alloc(4));
    const h = Buffer.alloc(76);
    h.writeUInt32LE(0x4C, 0);
    guidBuf('00021401-0000-0000-c000-000000000046').copy(h, 4);
    h.writeUInt32LE(flags, 20);
    h.writeUInt32LE(o.attrs == null ? 0x20 : o.attrs, 24);
    if (o.created) h.writeBigUInt64LE(ft(o.created), 28);
    if (o.accessed) h.writeBigUInt64LE(ft(o.accessed), 36);
    if (o.modified) h.writeBigUInt64LE(ft(o.modified), 44);
    h.writeUInt32LE(o.size || 0, 52);
    h.writeUInt32LE(1, 60);
    const all = Buffer.concat([h].concat(body));
    return o.truncate ? all.subarray(0, o.truncate) : all;
}

const MY_PC = '20d04fe0-3aea-1069-a2d8-08002b30309d';
module.exports = { buildLnk, guidBuf, rootItem, volumeItem, netItem, fileItem, idListBuf, linkInfoBuf, MY_PC };
