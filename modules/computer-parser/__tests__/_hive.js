/**
 * Test helper — builds a small, valid registry hive (regf) from a JS tree.
 * EXAMPLE DATA ONLY: never put real hive content in tests.
 *
 *   const { buf, offsets } = buildHive({
 *       time: Date.UTC(2024, 0, 2),
 *       values: [['Current', 4, 1]],
 *       keys: { Select: { values: [['Current', 4, 1]] }, ControlSet001: { keys: { ... } } },
 *   }, { rootName: 'ROOT', dirty: false, listType: 'lh' | 'li' | 'ri', minor: 5 });
 *
 * Value data: types 1/2/6 string, 7 string[], 4/5 number, 11 number|bigint,
 * anything else (or an explicit Buffer for any type) = raw bytes.
 * offsets[path] = hive-relative nk cell offset ('' = root) for corruption tests.
 */
'use strict';

const BASE = 4096;
const BIG_SEG = 16344;

function ft(ms) { return (BigInt(Math.round(ms)) + 11644473600000n) * 10000n; }

function encodeData(type, data) {
    if (Buffer.isBuffer(data)) return data;
    switch (type) {
        case 1: case 2: case 6: return Buffer.from(String(data) + '\0', 'utf16le');
        case 7: return Buffer.from((data || []).map(s => s + '\0').join('') + '\0', 'utf16le');
        case 4: { const b = Buffer.alloc(4); b.writeUInt32LE(data >>> 0); return b; }
        case 5: { const b = Buffer.alloc(4); b.writeUInt32BE(data >>> 0); return b; }
        case 11: { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(data)); return b; }
        default: return Buffer.from(data || []);
    }
}

const isLatin1 = (s) => /^[\x00-\xff]*$/.test(s);
function lhHash(name) { let h = 0; for (const ch of name.toUpperCase()) h = (Math.imul(h, 37) + ch.charCodeAt(0)) >>> 0; return h; }

function buildHive(tree, opts = {}) {
    const minor = opts.minor == null ? 5 : opts.minor;
    const listType = opts.listType || 'lh';
    let bins = Buffer.alloc(1 << 16);
    let pos = 32;                                   // after the hbin header; offsets are relative to BASE
    const ensure = (n) => {
        while (pos + n > bins.length) { const nb = Buffer.alloc(bins.length * 2); bins.copy(nb); bins = nb; }
    };
    const alloc = (len) => {
        const size = (4 + len + 7) & ~7;
        ensure(size);
        const off = pos;
        bins.writeInt32LE(-size, off);
        pos += size;
        return off;                                  // cell data starts at off + 4
    };
    const put = (data) => { const off = alloc(data.length); data.copy(bins, off + 4); return off; };
    const offsets = {};

    function writeValue(name, type, data) {
        const d = encodeData(type, data);
        const nb = isLatin1(name) ? Buffer.from(name, 'latin1') : Buffer.from(name, 'utf16le');
        const vk = Buffer.alloc(20 + nb.length);
        vk.write('vk', 0, 'latin1');
        vk.writeUInt16LE(nb.length, 2);
        vk.writeUInt32LE(type >>> 0, 12);
        vk.writeUInt16LE(isLatin1(name) ? 1 : 0, 16);
        nb.copy(vk, 20);
        if (d.length <= 4) {
            vk.writeUInt32LE((d.length | 0x80000000) >>> 0, 4);
            d.copy(vk, 8);
        } else if (d.length > BIG_SEG && minor >= 4) {
            const segs = [];
            for (let i = 0; i < d.length; i += BIG_SEG) segs.push(put(d.subarray(i, i + BIG_SEG)));
            const list = Buffer.alloc(segs.length * 4);
            segs.forEach((o, i) => list.writeUInt32LE(o, i * 4));
            const lo = put(list);
            const db = Buffer.alloc(8);
            db.write('db', 0, 'latin1'); db.writeUInt16LE(segs.length, 2); db.writeUInt32LE(lo, 4);
            vk.writeUInt32LE(d.length, 4);
            vk.writeUInt32LE(put(db), 8);
        } else {
            vk.writeUInt32LE(d.length, 4);
            vk.writeUInt32LE(put(d), 8);
        }
        return put(vk);
    }

    function writeList(kids) {
        const mk = (sig, items) => {
            const step = sig === 'lh' || sig === 'lf' ? 8 : 4;
            const b = Buffer.alloc(4 + items.length * step);
            b.write(sig, 0, 'latin1'); b.writeUInt16LE(items.length, 2);
            items.forEach((k, i) => {
                b.writeUInt32LE(k.off, 4 + i * step);
                if (step === 8) b.writeUInt32LE(lhHash(k.name), 8 + i * step);
            });
            return put(b);
        };
        if (listType !== 'ri') return mk(listType, kids);
        const subs = [];
        for (let i = 0; i < kids.length; i += 2) subs.push({ off: mk('li', kids.slice(i, i + 2)) });
        return mk('ri', subs);
    }

    function writeKey(name, node, parentOff, path, isRoot) {
        node = node || {};
        const nb = isLatin1(name) ? Buffer.from(name, 'latin1') : Buffer.from(name, 'utf16le');
        const off = alloc(76 + nb.length);
        offsets[path] = off;
        const at = off + 4;                           // cell data position inside `bins`
        const w = (fn, v, o) => bins[fn](v, at + o);
        bins.write('nk', at, 'latin1');
        w('writeUInt16LE', (isRoot ? 0x2C : 0x20) & (isLatin1(name) ? 0xFFFF : ~0x20), 2);
        w('writeBigUInt64LE', ft(node.time == null ? Date.UTC(2024, 0, 1) : node.time), 4);
        w('writeUInt32LE', parentOff >>> 0, 16);
        w('writeUInt32LE', 0xFFFFFFFF, 28);
        w('writeUInt32LE', 0xFFFFFFFF, 32);
        w('writeUInt32LE', 0xFFFFFFFF, 40);
        w('writeUInt32LE', 0xFFFFFFFF, 44);
        w('writeUInt32LE', 0xFFFFFFFF, 48);
        w('writeUInt16LE', nb.length, 72);
        nb.copy(bins, at + 76);

        const names = Object.keys(node.keys || {}).sort((a, b) => a.toUpperCase() < b.toUpperCase() ? -1 : 1);
        const kids = names.map(n => ({ name: n, off: writeKey(n, node.keys[n], off, path ? path + '\\' + n : n, false) }));
        const vals = (node.values || []).map(([n, t, d]) => writeValue(n, t, d));
        let listOff = 0xFFFFFFFF, valOff = 0xFFFFFFFF, classOff = 0xFFFFFFFF, classLen = 0;
        if (kids.length) listOff = writeList(kids);
        if (vals.length) { const b = Buffer.alloc(vals.length * 4); vals.forEach((o, i) => b.writeUInt32LE(o, i * 4)); valOff = put(b); }
        if (node.className) { const cb = Buffer.from(node.className, 'utf16le'); classOff = put(cb); classLen = cb.length; }
        // `bins` may have been reallocated by the writes above
        bins.writeUInt32LE(kids.length, at + 20);
        bins.writeUInt32LE(listOff >>> 0, at + 28);
        bins.writeUInt32LE(vals.length, at + 36);
        bins.writeUInt32LE(valOff >>> 0, at + 40);
        bins.writeUInt32LE(classOff >>> 0, at + 48);
        bins.writeUInt16LE(classLen, at + 74);
        return off;
    }

    const rootOff = writeKey(opts.rootName || 'ROOT', tree, 0xFFFFFFFF, '', true);
    const binSize = Math.ceil(pos / 4096) * 4096;
    ensure(binSize - pos);
    if (binSize > pos) bins.writeInt32LE(binSize - pos, pos);      // trailing free cell
    const hbin = bins.subarray(0, binSize);
    hbin.write('hbin', 0, 'latin1');
    hbin.writeUInt32LE(0, 4);
    hbin.writeUInt32LE(binSize, 8);

    const base = Buffer.alloc(BASE);
    base.write('regf', 0, 'latin1');
    const seq = opts.seq || 7;
    base.writeUInt32LE(seq, 4);
    base.writeUInt32LE(opts.dirty ? seq - 1 : seq, 8);
    base.writeBigUInt64LE(ft(opts.lastWritten == null ? Date.UTC(2024, 0, 3) : opts.lastWritten), 12);
    base.writeUInt32LE(1, 20);
    base.writeUInt32LE(minor, 24);
    base.writeUInt32LE(0, 28);
    base.writeUInt32LE(1, 32);
    base.writeUInt32LE(rootOff, 36);
    base.writeUInt32LE(binSize, 40);
    base.writeUInt32LE(1, 44);
    Buffer.from(String(opts.fileName || '\\??\\C:\\Windows\\System32\\config\\EXAMPLE').slice(-31), 'utf16le').copy(base, 48);
    let x = 0;
    for (let i = 0; i < 508; i += 4) x = (x ^ base.readUInt32LE(i)) >>> 0;
    base.writeUInt32LE(x, 508);
    return { buf: Buffer.concat([base, hbin]), offsets };
}

module.exports = { buildHive, ft, lhHash };
