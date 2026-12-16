/**
 * Where is the E01? — turns whatever the user chose in "Add disk image" into
 * the first segment of an E01 image, by file names only (nothing is opened,
 * read or written).
 *
 *   PHYSICALDRIVE1.E01            → that file
 *   PHYSICALDRIVE1.E02 / .EAA …   → the .E01 beside it (if it is there)
 *   a folder (e.g. a DataPilot extraction, even unzipped one level deeper)
 *                                 → every .E01 found a few levels down
 *   dptData.db, dpsmr, any other file in such a folder
 *                                 → every .E01 found from that file's folder
 *   a .zip                        → "unzip it first" (zips are not read)
 *
 * locate(p) returns one of:
 *   { kind: 'e01',     path }                     — inspect this
 *   { kind: 'segment', path, chosen }             — a later segment; this is its .E01
 *   { kind: 'found',   found: [paths], chosen, from: 'folder'|'file' }
 *   { kind: 'zip',     chosen }
 *   { kind: 'none',    chosen, from: 'folder' }   — a folder with no .E01 in it
 *   { kind: 'missing', chosen }                   — nothing at that path
 * A file that is not an E01 and has no .E01 near it comes back as
 * { kind: 'e01', path } so the reader gives its usual "not an E01" answer.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MAX_DEPTH = 4;           // <folder>/<folder again>/FileSystem/<serial>/x.E01 is depth 3
const MAX_ENTRIES = 5000;
const MAX_FOUND = 50;
const SKIP_DIRS = /^(\$recycle\.bin|system volume information|node_modules|\.git)$/i;
const LATER_SEGMENT = /\.(e(?!01$)\d\d|e[a-z][a-z])$/i;

/** Every .E01 under dir (dir itself = depth 0), names only. */
function findE01s(dir, fsMod, opts) {
    const f = fsMod || fs;
    const o = opts || {};
    const maxDepth = o.maxDepth == null ? MAX_DEPTH : o.maxDepth;
    let budget = o.maxEntries || MAX_ENTRIES;
    const out = [];
    const walk = (d, depth) => {
        let names = [];
        try { names = f.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
        names.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        const subdirs = [];
        for (const e of names) {
            if (--budget < 0 || out.length >= MAX_FOUND) return;
            const full = path.join(d, e.name);
            if (e.isFile() && /\.e01$/i.test(e.name)) out.push(full);
            else if (e.isDirectory() && depth < maxDepth && !SKIP_DIRS.test(e.name)) subdirs.push(full);
        }
        for (const s of subdirs) { if (budget < 0 || out.length >= MAX_FOUND) return; walk(s, depth + 1); }
    };
    walk(dir, 0);
    return out;
}

function locate(chosen, fsMod) {
    const f = fsMod || fs;
    const p = path.resolve(String(chosen || ''));
    let st = null;
    try { st = f.statSync(p); } catch (_) { st = null; }
    if (!st) return { kind: 'missing', chosen: p };
    if (st.isDirectory()) {
        const found = findE01s(p, f);
        return found.length ? { kind: 'found', found, chosen: p, from: 'folder' } : { kind: 'none', chosen: p, from: 'folder' };
    }
    if (/\.e01$/i.test(p)) return { kind: 'e01', path: p };
    if (/\.zip$/i.test(p)) return { kind: 'zip', chosen: p };
    if (LATER_SEGMENT.test(p)) {
        const first = p.replace(/\.[^.\\/]+$/, (m) => (m[1] === 'E' ? '.E01' : '.e01'));
        try { if (f.statSync(first).isFile()) return { kind: 'segment', path: first, chosen: p }; } catch (_) {}
        // no first segment beside it: look around like any other file (the reader explains if nothing is found)
    }
    // Any other file: look around it (DataPilot keeps dptData.db in DPData\ too).
    let dir = path.dirname(p);
    if (/^dpdata$/i.test(path.basename(dir))) dir = path.dirname(dir);
    const found = findE01s(dir, f);
    if (found.length) return { kind: 'found', found, chosen: p, from: 'file' };
    return { kind: 'e01', path: p };
}

module.exports = { locate, findE01s, MAX_DEPTH, MAX_FOUND };
