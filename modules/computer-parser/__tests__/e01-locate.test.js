/**
 * e01-locate — the .E01 for whatever the user chose (names only).
 * Synthetic folders in the temp dir; nothing real.
 * Run: node modules/computer-parser/__tests__/e01-locate.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { locate, findE01s } = require('../e01-locate.js');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
    if (cond) { passed++; console.log('  ok  ' + name); }
    else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'e01loc-'));
const mk = (rel, text) => { const p = path.join(ROOT, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text || 'x'); return p; };
const mkdir = (rel) => { const p = path.join(ROOT, rel); fs.mkdirSync(p, { recursive: true }); return p; };

try {
    // A DataPilot extraction unzipped one level deeper than usual:
    // acq\acq\{dptData.db, dpsmr, DPData\dptData.db, FileSystem\<serial>\DRIVE.E01..E03}
    const acq = mkdir('acq');
    const inner = path.join(acq, 'acq');
    const e01 = mk('acq/acq/FileSystem/1234/DRIVE.E01');
    mk('acq/acq/FileSystem/1234/DRIVE.E02');
    const e03 = mk('acq/acq/FileSystem/1234/DRIVE.E03');
    const db = mk('acq/acq/dptData.db');
    const dpdb = mk('acq/acq/DPData/dptData.db');
    const smr = mk('acq/acq/dpsmr');
    const zip = mk('acq.zip');

    console.log('folders');
    let r = locate(acq);
    ok('outer folder → found E01 three levels down', r.kind === 'found' && r.from === 'folder' && r.found.length === 1 && r.found[0] === e01, r);
    r = locate(inner);
    ok('inner folder → found', r.kind === 'found' && r.found[0] === e01, r);
    r = locate(path.join(inner, 'FileSystem', '1234'));
    ok('segment folder → found', r.kind === 'found' && r.found[0] === e01, r);
    const empty = mkdir('empty/a/b');
    r = locate(path.join(ROOT, 'empty'));
    ok('folder with no E01 → none', r.kind === 'none' && r.from === 'folder', r);
    mk('deep/1/2/3/4/5/TOO.E01');
    r = locate(path.join(ROOT, 'deep'));
    ok('depth limit (5 levels down not searched)', r.kind === 'none', r);
    mk('deep4/1/2/3/4/OK.E01');
    r = locate(path.join(ROOT, 'deep4'));
    ok('4 levels down found', r.kind === 'found' && r.found.length === 1, r);
    mk('two/a/ONE.E01'); mk('two/b/TWO.e01'); mk('two/b/TWO.e02');
    r = locate(path.join(ROOT, 'two'));
    ok('several E01s listed (lower-case .e01 too), later segments not', r.kind === 'found' && r.found.length === 2 && r.found.every(p => /\.e01$/i.test(p)), r);
    mk('two/$RECYCLE.BIN/OLD.E01');
    ok('recycle bin skipped', locate(path.join(ROOT, 'two')).found.length === 2);

    console.log('files');
    r = locate(e01);
    ok('.E01 → itself', r.kind === 'e01' && r.path === e01, r);
    r = locate(e03);
    ok('.E03 → its .E01', r.kind === 'segment' && r.path === e01 && r.chosen === e03, r);
    const lone = mk('lone/ONLY.E02');
    r = locate(lone);
    ok('.E02 without .E01 → passed on (reader explains)', r.kind === 'e01' && r.path === lone, r);
    const eaa = mk('big/IMG.EAA'); const bigFirst = mk('big/IMG.E01');
    r = locate(eaa);
    ok('.EAA → .E01', r.kind === 'segment' && r.path === bigFirst, r);
    const lowSeg = mk('low/img.e05'); const lowFirst = mk('low/img.e01');
    r = locate(lowSeg);
    ok('lower-case .e05 → .e01', r.kind === 'segment' && r.path.toLowerCase() === lowFirst.toLowerCase(), r);
    r = locate(db);
    ok('dptData.db → E01 near it', r.kind === 'found' && r.from === 'file' && r.found[0] === e01, r);
    r = locate(dpdb);
    ok('DPData\\dptData.db → E01 from the acquisition folder', r.kind === 'found' && r.found[0] === e01, r);
    r = locate(smr);
    ok('dpsmr → E01 near it', r.kind === 'found' && r.found[0] === e01, r);
    r = locate(zip);
    ok('.zip → zip (not read)', r.kind === 'zip' && r.chosen === zip, r);
    const stray = mk('stray/notes.txt');
    r = locate(stray);
    ok('unrelated file, nothing near → passed on as is', r.kind === 'e01' && r.path === stray, r);
    r = locate(path.join(ROOT, 'nope', 'X.E01'));
    ok('missing path', r.kind === 'missing', r);
    r = locate('');
    ok('empty path → resolves to cwd folder, no throw', r && typeof r.kind === 'string');

    console.log('limits + read-only');
    const fakeFs = {
        statSync: () => ({ isDirectory: () => true, isFile: () => false }),
        readdirSync: () => Array.from({ length: 80 }, (_, i) => ({ name: 'F' + i + '.E01', isFile: () => true, isDirectory: () => false })),
    };
    ok('found list capped at 50', findE01s('X:\\', fakeFs).length === 50);
    const writes = [];
    const spyFs = Object.assign({}, fs, { writeFileSync: (...a) => writes.push(a), openSync: (p, fl) => { if (fl && fl !== 'r') writes.push(p); return fs.openSync(p, fl); } });
    locate(acq, spyFs); locate(db, spyFs); locate(e03, spyFs);
    ok('nothing written', writes.length === 0);
    const before = fs.readdirSync(inner).sort().join('|');
    locate(inner);
    ok('folder unchanged', fs.readdirSync(inner).sort().join('|') === before);
    void empty;
} finally {
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
