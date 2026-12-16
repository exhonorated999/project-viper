/**
 * Computer Parser — shared test helper: a small synthetic disk holding the
 * example Windows artifact files of _windows.js (EXAMPLE DATA ONLY) in a FAT16
 * partition with long names, so the whole path (index → artifacts) can be
 * tested on an E01. Not a test file by itself.
 *
 *   const { disk, w } = makeWindowsDisk({ dirty, extraFiles: { '\\path': Buffer } })
 *   w = exampleWindows(...) (files, dirs, expect)
 */
'use strict';
const { MiB, mbrEntry, buildFat, sn, dent, lfn } = require('./_fat-image');
const { exampleWindows } = require('./_windows');

function makeWindowsDisk(opt) {
    const w = exampleWindows(opt || {});
    // folder tree
    const root = { name: '', dirs: new Map(), files: [] };
    const dirOf = (p) => {
        let n = root;
        for (const part of p.split('\\').filter(Boolean)) {
            if (!n.dirs.has(part)) n.dirs.set(part, { name: part, dirs: new Map(), files: [] });
            n = n.dirs.get(part);
        }
        return n;
    };
    for (const [p, b] of Object.entries(Object.assign({}, w.files, (opt && opt.extraFiles) || {}))) {
        const parts = p.split('\\').filter(Boolean);
        const name = parts.pop();
        dirOf(parts.join('\\')).files.push({ name, buf: b });
    }
    for (const d of w.dirs) dirOf(d);

    const slotsFor = (name) => Math.ceil((name.length + 1) / 13) + 1;
    let need = 0;
    (function count(n) {
        for (const f of n.files) need += Math.max(1, Math.ceil(f.buf.length / 512));
        for (const d of n.dirs.values()) {
            let slots = 2;
            for (const f of d.files) slots += slotsFor(f.name);
            for (const x of d.dirs.values()) slots += slotsFor(x.name);
            need += Math.ceil((slots * 32) / 512);
            count(d);
        }
    })(root);
    const clusters = Math.max(5000, need + 200);
    if (clusters > 65000) throw new Error('example Windows files do not fit in FAT16');
    const f = buildFat('FAT16', clusters);
    const { buf, setFat, cOff, rootOff, EOF } = f;
    let next = 3, serial = 0;
    const alloc = (n) => {
        const first = next;
        next += n;
        for (let i = 0; i < n; i++) setFat(first + i, i === n - 1 ? EOF : first + i + 1);
        return first;
    };
    const shortName = (name, isDir) => {
        const dot = name.lastIndexOf('.');
        const ext = !isDir && dot > 0 ? name.slice(dot + 1).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) : '';
        return sn('X' + String(++serial).padStart(7, '0'), ext);
    };
    // Writes a folder's entries at the slot offsets given by at(i).
    function writeDir(n, at, self, parent) {
        let i = 0;
        if (self != null) {
            dent(buf, at(i++), '.          ', 0x10, self, 0);
            dent(buf, at(i++), '..         ', 0x10, parent || 0, 0);
        }
        for (const d of n.dirs.values()) {
            let slots = 2;
            for (const x of d.files) slots += slotsFor(x.name);
            for (const x of d.dirs.values()) slots += slotsFor(x.name);
            const cl = alloc(Math.ceil((slots * 32) / 512));
            const s11 = shortName(d.name, true);
            i += lfn(buf, at(i), d.name, s11, false);
            dent(buf, at(i++), s11, 0x10, cl, 0);
            const base = cOff(cl);
            writeDir(d, (k) => base + 32 * k, cl, self);
        }
        for (const x of n.files) {
            const nc = Math.max(1, Math.ceil(x.buf.length / 512));
            const cl = alloc(nc);
            for (let k = 0; k < nc; k++) x.buf.subarray(k * 512, (k + 1) * 512).copy(buf, cOff(cl + k));
            const s11 = shortName(x.name, false);
            i += lfn(buf, at(i), x.name, s11, false);
            dent(buf, at(i++), s11, 0x20, cl, x.buf.length);
        }
    }
    dent(buf, rootOff, 'EXAMPLEWIN ', 0x08, 0, 0);
    writeDir(root, (k) => rootOff + 32 * (k + 1), null, null);

    const LBA = 2048;
    const size = Math.ceil((LBA * 512 + f.buf.length) / MiB) * MiB;
    const disk = Buffer.alloc(size);
    f.buf.copy(disk, LBA * 512);
    mbrEntry(disk, 0, 0, 0x80, 0x06, LBA, f.buf.length / 512);
    return { disk, w };
}

module.exports = { makeWindowsDisk };
