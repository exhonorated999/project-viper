/**
 * Computer Parser — Prefetch records (artifacts-prefetch.js through artifacts.js), synthetic data only.
 *   node modules/computer-parser/__tests__/artifacts-prefetch.test.js
 */
'use strict';
const A = require('../artifacts');
const PFA = require('../artifacts-prefetch');
const W = require('./_windows');
const P = require('./_prefetch');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}

/** In-memory source (several entries may share a path: deleted + allocated). meta: { vol: { serial, timeBasis, fileSystem } } */
function fakeSrc(vols, meta) {
    let id = 0;
    const byPath = new Map();
    const kids = new Map();
    const dirOf = (vol, path) => {
        const have = (byPath.get(vol + '|' + path.toLowerCase()) || []).find((e) => e.isDir && e.allocated);
        return have || add(vol, { path, dir: true });
    };
    function add(vol, o) {
        const path = o.path;
        const parent = path ? dirOf(vol, path.slice(0, path.lastIndexOf('\\'))) : null;
        const e = { id: ++id, vol, path, name: path.split('\\').pop(), isDir: !!o.dir, size: o.buf ? o.buf.length : 0, allocated: o.allocated !== false,
            entryRef: String(500 + id), created: Date.UTC(2025, 0, 1), modified: Date.UTC(2025, 0, 2), _buf: o.buf || null };
        const k = vol + '|' + path.toLowerCase();
        if (!byPath.has(k)) byPath.set(k, []);
        byPath.get(k).push(e);
        if (parent) { if (!kids.has(parent.id)) kids.set(parent.id, []); kids.get(parent.id).push(e); }
        return e;
    }
    const vlist = [];
    for (const [vol, list] of Object.entries(vols)) {
        const n = Number(vol);
        vlist.push(Object.assign({ vol: n, label: 'P' + n, fileSystem: 'NTFS', serial: null, timeBasis: 'utc' }, (meta || {})[n] || {}));
        dirOf(n, '');
        for (const o of list) add(n, o);
    }
    return {
        volumes: () => vlist,
        find: (vol, path) => { const l = byPath.get(vol + '|' + path.toLowerCase()) || []; return l.find((e) => e.allocated) || l[0] || null; },
        children: (e) => (kids.get(e.id) || []).slice(),
        readAll: async (e, cap) => {
            if (e.size > cap) throw Object.assign(new Error('too big'), { code: 'TOO_BIG' });
            return e._buf;
        },
    };
}
const winList = (w, skip) => Object.entries(w.files).filter(([p]) => !(skip && skip(p))).map(([path, buf]) => ({ path, buf }))
    .concat(w.dirs.map((d) => ({ path: d, dir: true })));
const field = (r, label) => r && r.fields.find((f) => f.label === label);
const APP_FILE = '\\Program Files\\ExampleApp\\ExampleApp.exe';

(async () => {
    const w = W.exampleWindows({ noLnk: true });
    const X = w.expect;
    const PFD = PFA.PF_DIR;

    // ─── main read: two live files, a deleted duplicate, a deleted unreadable entry, a live unreadable file, a hash mismatch ───
    const extra = [
        { path: APP_FILE, buf: Buffer.from('MZ example only') },
        { path: X.PF.app, allocated: false, buf: P.buildPf({ version: 30, variant: 1, exe: 'EXAMPLEAPP.EXE', hash: 0x1A2B3C4D, runCount: 1, runs: [Date.UTC(2025, 11, 1)], files: [], volumes: [] }) },
        { path: PFD + '\\OLDTHING.EXE-11112222.pf', allocated: false, buf: Buffer.from('reused clusters example only') },
        { path: PFD + '\\BROKEN.EXE-33334444.pf', buf: Buffer.from('not prefetch, example only') },
        { path: PFD + '\\EXAMPLETOOL.EXE-DEADBEEF.pf', buf: P.buildPf({ version: 26, exe: 'EXAMPLETOOL.EXE', hash: 0x0BADF00D, runCount: 2, runs: [Date.UTC(2025, 9, 1)], files: [], volumes: [] }) },
        { path: PFD + '\\Layout.ini', buf: Buffer.from('example') },
    ];
    const out = await A.readArtifacts(fakeSrc({ 3: winList(w).concat(extra) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_pf', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z' });
    ok(A.PARSER.version === '1.6', 'parser version 1.6', A.PARSER);
    const PF = out.records.filter((r) => r.kind === 'program_run' && r.cat === 'prefetch');
    ok(PF.length === 4, '4 Prefetch records (2 example + deleted duplicate + hash mismatch)', PF.map((r) => r.prov.recordLocator));
    ok(out.records.filter((r) => r.kind === 'program_run' && r.cat === 'userassist').length === 3, 'UserAssist records still there');

    const app = PF.find((r) => r.prov.recordLocator === 'EXAMPLEAPP.EXE-1A2B3C4D.pf');
    ok(app && app.title === 'EXAMPLEAPP.EXE' && app.cols.program === X.PF_APP_PATH && app.cols.count === 3 && app.cols.source === 'Prefetch' && app.cols.user === null, 'app: title and columns', app && app.cols);
    ok(app && app.cols.last && app.cols.last.ms === X.PF_T.app[0] && app.time && app.time.ms === X.PF_T.app[0], 'app: last run = slot 1 (UTC)', app && app.cols.last);
    ok(field(app, 'Executable name (as stored)').value === 'EXAMPLEAPP.EXE' && /\(decompressed data\) offset 16$/.test(field(app, 'Executable name (as stored)').src), 'app: exe name with decompressed offset', field(app, 'Executable name (as stored)'));
    ok(field(app, 'Program path (as stored)').value === X.PF_APP_PATH, 'app: program path as stored');
    const on = field(app, 'Program file on this image');
    ok(on && /Program Files\\ExampleApp\\ExampleApp\.exe on P3 \(still there\)/.test(on.value) && /serial 1234-ABCD/.test(on.src), 'app: program found by volume serial', on);
    ok(app.links && app.links.length === 1 && app.links[0].label === 'Open the program file in File system' && app.links[0].entryId > 0, 'app: link to the program file', app.links);
    ok(field(app, 'Run count (as stored)').value === '3' && /offset 200$/.test(field(app, 'Run count (as stored)').src), 'app: run count at offset 200 (v30 variant 2)', field(app, 'Run count (as stored)'));
    ok(field(app, 'Last run').time.ms === X.PF_T.app[0] && /offset 128$/.test(field(app, 'Last run').src)
        && field(app, 'Earlier run (slot 2)').time.ms === X.PF_T.app[1] && /offset 136$/.test(field(app, 'Earlier run (slot 2)').src)
        && field(app, 'Earlier run (slot 3)').time.ms === X.PF_T.app[2] && !field(app, 'Earlier run (slot 4)'), 'app: 3 run times with offsets; empty slots skipped');
    ok(field(app, 'Prefetch hash (header)').value === '1A2B3C4D' && !field(app, 'Prefetch hash (header)').note, 'app: hash matches the file name, no note');
    ok(/^30 \(Windows 10\) · read as version 30 variant 2$/.test(field(app, 'Format version').value), 'app: format version', field(app, 'Format version').value);
    ok(/^MAM, Xpress Huffman \([\d,]+ bytes decompressed\)$/.test(field(app, 'Compression').value), 'app: compression', field(app, 'Compression').value);
    ok(/^3 \(listed in the raw box\)$/.test(field(app, 'Files referenced').value), 'app: files referenced count');
    ok(/^\\VOLUME\{01d00000a1b2c3d4-1234abcd\} · serial 1234-ABCD · 3 folder\(s\) referenced$/.test(field(app, 'Volume 1').value) && field(app, 'Volume 1 created').time.ms === X.PF_T.vol, 'app: volume', field(app, 'Volume 1'));
    ok(!field(app, 'Header flags') && field(app, 'Prefetch file created') && field(app, 'Prefetch file modified'), 'app: no boot flag; file system times');
    ok(app.notes.length === 0, 'app: no notes (v30 stores 8 run times)', app.notes);
    const filesRaw = app.raw.find((x) => x && x.file === 'Files referenced');
    ok(filesRaw && /NTDLL\.DLL  \[MFT entry 1234, sequence 3\]/.test(filesRaw.text) && /EXAMPLE REPORT\.DOCX$/m.test(filesRaw.text) && app.raw[0].file === 'Prefetch header and file information (decompressed)' && /^00000000  /.test(app.raw[0].text), 'app: raw boxes (header hex, files with MFT refs)', app.raw.map((x) => x && x.file));
    ok(app.raw.find((x) => x && x.file === 'Folders referenced').text.split('\n').length === 3, 'app: folders raw box');
    ok(/EXAMPLEAPP/i.test(app.search || JSON.stringify(app)), 'app: searchable');

    const setup = PF.find((r) => r.prov.recordLocator === 'EXAMPLESETUP.EXE-0BADF00D.pf');
    ok(setup && setup.cols.count === 1 && setup.cols.last.ms === X.PF_T.setup && !field(setup, 'Earlier run (slot 2)'), 'setup (v23): one run time', setup && setup.cols);
    ok(setup && setup.notes.includes('This format version stores only the last run time.'), 'setup: v23 note', setup && setup.notes);
    ok(field(setup, 'Program file on this image').value === 'Not found at \\USERS\\EXAMPLEUSER\\DOWNLOADS\\EXAMPLESETUP.EXE on P3, the partition with serial 1234-ABCD' && !setup.links, 'setup: \\DEVICE\\HARDDISKVOLUME path resolved by serial; file absent → not found, no link', field(setup, 'Program file on this image'));
    ok(field(setup, 'Compression').value === 'Not compressed' && /EXAMPLESETUP\.EXE-0BADF00D\.pf offset 76$/.test(field(setup, 'Prefetch hash (header)').src), 'setup: uncompressed offsets');

    const dup = PF.find((r) => /deleted entry/.test(r.prov.recordLocator));
    ok(dup && /^EXAMPLEAPP\.EXE-1A2B3C4D\.pf \(deleted entry \d+\)$/.test(dup.prov.recordLocator) && dup.cols.source === 'Prefetch (deleted entry)' && dup.cols.count === 1, 'deleted duplicate: own locator and source', dup && [dup.prov.recordLocator, dup.cols]);
    ok(dup && dup.cols.program === 'EXAMPLEAPP.EXE' && field(dup, 'Program path').value === 'No file referenced has the executable name', 'deleted duplicate: no files → honest program path', dup && dup.fields.map((f) => f.label));
    ok(dup && dup.rid !== app.rid, 'deleted duplicate: its own stable id');

    const mm = PF.find((r) => r.prov.recordLocator === 'EXAMPLETOOL.EXE-DEADBEEF.pf');
    ok(mm && field(mm, 'Prefetch hash (header)').value === '0BADF00D' && /file name has DEADBEEF/.test(field(mm, 'Prefetch hash (header)').note), 'hash mismatch: noted', mm && field(mm, 'Prefetch hash (header)'));
    ok(mm && /^26 \(Windows 8 \/ 8\.1\)/.test(field(mm, 'Format version').value) && mm.notes.length === 0, 'v26: no only-last-run note');

    const logs = out.sources.filter((s) => s.name === 'Prefetch');
    const rd = logs.find((s) => s.status === 'read'), er = logs.find((s) => s.status === 'error');
    ok(rd && rd.path === PFD && rd.reason === '4 Prefetch file(s) read (1 from deleted entries); 1 deleted entry could not be read as Prefetch files (the content may have been reused); 1 could not be read', 'source log: counts', rd && rd.reason);
    ok(rd && !/EnablePrefetcher/.test(rd.reason), 'EnablePrefetcher not mentioned when files exist');
    ok(er && /BROKEN\.EXE-33334444\.pf: Not a Prefetch file/.test(er.reason) && !/OLDTHING/.test(er.reason), 'error source: live unreadable file only', er && er.reason);
    ok(out.kinds.program_run.state === 'read', 'program_run read', out.kinds.program_run);

    // ─── program file on another serial / not found ───
    const o2 = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { serial: '0000-0001' } }), { imageId: 'img_pf2' });
    const a2 = o2.records.find((r) => r.cat === 'prefetch' && r.title === 'EXAMPLEAPP.EXE');
    ok(a2 && field(a2, 'Program file on this image').value === 'No partition on this image has volume serial 1234-ABCD' && !a2.links, 'serial differs → said so, no link', a2 && field(a2, 'Program file on this image'));
    const o3 = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { serial: '1234-abcd' } }), { imageId: 'img_pf3' });
    const a3 = o3.records.find((r) => r.cat === 'prefetch' && r.title === 'EXAMPLEAPP.EXE');
    ok(a3 && /^Not found at \\PROGRAM FILES\\EXAMPLEAPP\\EXAMPLEAPP\.EXE on P3, the partition with serial 1234-ABCD$/.test(field(a3, 'Program file on this image').value) && !a3.links, 'serial matches, file absent → not found', a3 && field(a3, 'Program file on this image'));

    // ─── Prefetch only (no UserAssist) → kind still read ───
    const o4 = await A.readArtifacts(fakeSrc({ 3: winList(w, (p) => /NTUSER\.DAT$/i.test(p)) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_pf4' });
    ok(o4.records.filter((r) => r.kind === 'program_run').every((r) => r.cat === 'prefetch') && o4.records.filter((r) => r.cat === 'prefetch').length === 2 && o4.kinds.program_run.state === 'read', 'Prefetch alone → program_run read', o4.kinds.program_run);

    // ─── folder missing → not_found with EnablePrefetcher ───
    const wNo = W.exampleWindows({ noLnk: true, noPf: true });
    const o5 = await A.readArtifacts(fakeSrc({ 3: winList(wNo) }), { imageId: 'img_pf5' });
    const nf = o5.sources.find((s) => s.name === 'Prefetch');
    ok(nf && nf.status === 'not_found' && nf.reason === 'Not found at \\Windows\\Prefetch. EnablePrefetcher = 3 (program start-up and boot, as Microsoft documents the values) (SYSTEM\\ControlSet001\\Control\\Session Manager\\Memory Management\\PrefetchParameters\\EnablePrefetcher).', 'folder missing: not_found + EnablePrefetcher as stored', nf);
    ok(o5.kinds.program_run.state === 'read', 'UserAssist alone still read');

    // ─── empty folder ───
    const o6 = await A.readArtifacts(fakeSrc({ 3: winList(wNo).concat([{ path: PFD, dir: true }, { path: PFD + '\\Layout.ini', buf: Buffer.from('x') }]) }), { imageId: 'img_pf6' });
    const ef = o6.sources.find((s) => s.name === 'Prefetch');
    ok(ef && ef.status === 'read' && /^The folder has no \.pf files\. EnablePrefetcher = 3 /.test(ef.reason), 'empty folder: said so with EnablePrefetcher', ef);

    // ─── neither UserAssist nor Prefetch ───
    const o7 = await A.readArtifacts(fakeSrc({ 3: winList(wNo, (p) => /NTUSER\.DAT$/i.test(p)) }), { imageId: 'img_pf7' });
    ok(o7.kinds.program_run.state === 'not_found' && /Prefetch files in \\Windows\\Prefetch/.test(o7.kinds.program_run.reason), 'nothing read → not found, says where it looked', o7.kinds.program_run);

    // ─── a referenced path on no listed volume → said so, no guess ───
    const odd = P.buildPf({ version: 30, variant: 2, exe: 'ODD.EXE', hash: 0x00C0FFEE, runCount: 1, runs: [Date.UTC(2025, 8, 1)],
        files: [{ name: '\\DEVICE\\EXAMPLE\\ODD.EXE', ref: null, flags: 0 }], volumes: [{ path: X.PF_VOL, created: X.PF_T.vol, serial: 0x1234ABCD, dirs: [] }] });
    const o8 = await A.readArtifacts(fakeSrc({ 3: winList(wNo).concat([{ path: PFD + '\\ODD.EXE-00C0FFEE.pf', buf: odd }]) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_pf8' });
    const od = o8.records.find((r) => r.cat === 'prefetch');
    ok(od && /does not start with a volume listed/.test(field(od, 'Program file on this image').value) && !od.links, 'path on no listed volume → no lookup guess, no link', od && field(od, 'Program file on this image'));

    // ─── programCandidates (truncated names) ───
    const H = { push: () => ({}), F: () => null, FT: () => null, utcTime: () => null, fsTime: () => null, num: () => null, yieldNow: async () => {} };
    const pc = PFA.create(H).programCandidates;
    const long = 'EXAMPLE-LONG-PROGRAM-NAME-SETUP.EXE';
    ok(pc({ exeName: long.slice(0, 29), files: [{ name: 'X\\' + long }, { name: 'X\\OTHER.EXE' }] }).length === 1, 'truncated (29) name matches by prefix');
    ok(pc({ exeName: 'SHORT.EXE', files: [{ name: 'X\\SHORT.EXE.BAK' }, { name: 'X\\short.exe' }] }).map((f) => f.name).join() === 'X\\short.exe', 'short name: exact (case-insensitive) only');
    ok(pc({ exeName: '', files: [{ name: 'X\\A.EXE' }] }).length === 0, 'no exe name → none');

    console.log(`${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e && e.stack); process.exit(1); });
