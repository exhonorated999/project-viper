/**
 * Computer Parser — Recent files from shortcut (.lnk) files: artifacts-recent.js + the RecentDocs full path
 * (synthetic data only).
 *   node modules/computer-parser/__tests__/artifacts-recent.test.js
 */
'use strict';
const A = require('../artifacts');
const W = require('./_windows');
const B = require('./_lnk');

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
            entryRef: String(500 + id), created: Date.UTC(2025, 0, 1), modified: o.modified || Date.UTC(2025, 0, 2), _buf: o.buf || null };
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

(async () => {
    const w = W.exampleWindows();
    const X = w.expect;
    const field = (r, label) => r && r.fields.find((f) => f.label === label);

    // ─── NTFS Windows partition whose serial matches the shortcuts ───
    const src = fakeSrc({ 3: winList(w) }, { 3: { serial: '1234-ABCD' } });
    const out = await A.readArtifacts(src, { imageId: 'img_lnk', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z' });
    const lnk = out.records.filter((r) => r.kind === 'recent_file' && r.cat === 'lnk');
    const rd = out.records.filter((r) => r.kind === 'recent_file' && r.cat === 'recentdocs');
    const L = (p) => lnk.find((r) => r.prov.fullPath === p);
    ok(Number(A.PARSER.version) >= 1.3, 'parser version bumped', A.PARSER);
    ok(lnk.length === 6 && rd.length === 4, 'six shortcut records + four RecentDocs', [lnk.map((r) => r.title), rd.length]);
    ok(out.kinds.recent_file.state === 'read' && out.kinds.recent_file.problems.length === 1 && /damaged\.lnk/.test(out.kinds.recent_file.problems[0]), 'kind read; damaged shortcut listed as a problem', out.kinds.recent_file);

    const rep = L(X.LNK.report);
    const tgt = src.find(3, X.RB_PATHS.report.slice(2));
    const repE = src.find(3, X.LNK.report);
    ok(rep && rep.title === 'Example Report.docx' && rep.cols.path === X.RB_PATHS.report && rep.cols.source === 'Shortcut · Recent' && rep.cols.user === 'ExampleUser', 'report: columns', rep && rep.cols);
    ok(rep.cols.time && rep.cols.time.ms === Date.UTC(2025, 0, 2) && rep.cols.time.basis === 'utc' && rep.time === rep.cols.time, 'report: list time = shortcut modified (NTFS, UTC)', rep.cols.time);
    ok(/^\\Users\\ExampleUser\\Documents\\Example Report\.docx on P3 \(still there\)$/.test(field(rep, 'Target on this image').value), 'report: target found on this image', field(rep, 'Target on this image'));
    ok(rep.links.length === 2 && rep.links[0].entryId === tgt.id && /target/.test(rep.links[0].label) && rep.links[1].entryId === repE.id, 'report: links to target and shortcut', rep.links);
    ok(field(rep, 'Volume serial').value === '1234-ABCD' && /offset \d+$/.test(field(rep, 'Volume serial').src) && field(rep, 'Drive type').value === 'Fixed' && field(rep, 'Volume label').value === 'OS', 'report: volume', field(rep, 'Volume serial'));
    ok(/LinkInfo local base path/.test(field(rep, 'Target path').src), 'report: target source named', field(rep, 'Target path'));
    ok(field(rep, 'Target created').time.ms === X.LNK_T.c && field(rep, 'Target modified').time.ms === X.LNK_T.m && field(rep, 'Target accessed').time.ms === X.LNK_T.a
        && /FILETIME/.test(field(rep, 'Target created').time.basisLabel) && /offset 28$/.test(field(rep, 'Target created').src), 'report: target times with offsets');
    ok(field(rep, 'Target size (as stored)').value === '18,432 bytes' && field(rep, 'Working folder').value === 'C:\\Users\\ExampleUser\\Documents', 'report: size + working folder');
    ok(field(rep, 'Machine name (link tracking)').value === 'win-example01' && field(rep, 'File id (link tracking)').value === 'e0000000-0000-4000-8000-0000000000f1' && !field(rep, 'File id time (UUID version 1)'), 'report: tracker (version 4 id → no time)');
    ok(!field(rep, 'Target (ID list)'), 'report: ID list path same as target → not repeated');
    ok(/Windows rewrites a shortcut in Recent/.test(field(rep, 'Shortcut file modified').note) && field(rep, 'User').value === 'ExampleUser · S-1-5-21-1111-2222-3333-1001', 'report: Recent note + user with SID', field(rep, 'User'));
    ok(rep.prov.recordLocator === 'shortcut' && rep.prov.fileDeleted === false && /^00000000  4C 00 00 00 01 14 02 00/.test(rep.raw[0].text) && rep.raw[0].file === 'Shortcut file', 'report: provenance + hex', [rep.prov.recordLocator, rep.raw[0].text.slice(0, 40)]);

    const nts = L(X.LNK.notes);
    ok(nts && /^Not found at \\Users\\ExampleUser\\Desktop\\example-notes\.txt on P3/.test(field(nts, 'Target on this image').value) && nts.links.length === 1, 'notes (ANSI): target not on the partition → said so; shortcut link only', nts && field(nts, 'Target on this image'));
    const fol = L(X.LNK.folder);
    ok(fol && fol.cols.path === 'E:\\Example Folder' && field(fol, 'Target on this image').value === 'No partition on this image has volume serial BEEF-0001' && field(fol, 'Drive type').value === 'Removable', 'folder: other volume → no guess', fol && fol.fields.map((f) => f.label));
    ok(field(fol, 'Target attributes').value === 'folder (0x00000010)' && /folders/.test(field(fol, 'Target size (as stored)').note), 'folder: attributes + zero-size note');
    ok(field(fol, 'Target created').time === null && field(fol, 'Target created').note === 'Not recorded (0)', 'zero target time → honest note');
    const dmg = L(X.LNK.damaged);
    ok(dmg && dmg.title === 'damaged.lnk' && /^Could not be read: Not a shortcut/.test(field(dmg, 'Shortcut file').value) && dmg.raw.length === 1 && dmg.cols.path === null, 'damaged: record says so, raw kept', dmg && dmg.fields);
    const sh = L(X.LNK.share);
    ok(sh && sh.cols.path === '\\\\EXAMPLESRV\\share\\plan.txt' && field(sh, 'Network share').value === '\\\\EXAMPLESRV\\share' && field(sh, 'Mapped drive').value === 'Z:' && !field(sh, 'Target on this image') && sh.cols.source === 'Shortcut · Desktop', 'share: network target, no image lookup', sh && sh.cols);
    const app = L(X.LNK.app);
    ok(app && app.cols.path === 'C:\\Program Files\\Example Co\\ExampleApp.exe' && app.cols.source === 'Shortcut · Start Menu' && /ID list/.test(field(app, 'Target path').src), 'start menu (subfolder): ID-list target', app && app.cols);
    ok(!field(app, 'Target on this image'), 'ID-list only: no serial → no lookup field');

    // RecentDocs gets the full path from the shortcut in Recent
    const rdRep = rd.find((r) => r.title === 'Example Report.docx');
    ok(rdRep.cols.path === X.RB_PATHS.report && field(rdRep, 'Full path (from the shortcut in Recent)').value === X.RB_PATHS.report
        && field(rdRep, 'Full path (from the shortcut in Recent)').src.startsWith(X.LNK.report) && /Matched by the shortcut name/.test(field(rdRep, 'Full path (from the shortcut in Recent)').note), 'RecentDocs: full path from the shortcut', rdRep.cols);
    ok(rdRep.links.length === 2 && rdRep.links[0].entryId === tgt.id && rdRep.links[1].entryId === repE.id, 'RecentDocs: links to target + shortcut', rdRep.links);
    ok(rd.find((r) => r.title === 'Example Folder').cols.path === 'E:\\Example Folder', 'RecentDocs: folder path');
    const rdOld = rd.find((r) => r.title === 'old-example.txt');
    ok(rdOld.cols.path === null && !rdOld.links && !field(rdOld, 'Full path (from the shortcut in Recent)'), 'RecentDocs: no shortcut → no path, nothing guessed');

    // sources
    const rlog = out.sources.find((s) => s.name === 'Shortcut files' && s.status === 'read' && /\\Recent$/.test(s.path));
    ok(rlog && rlog.reason === '4 shortcuts' && rlog.user === 'ExampleUser', 'source: Recent logged with count', rlog);
    ok(out.sources.some((s) => s.name === 'Shortcut files' && s.status === 'read' && /Start Menu\\Programs$/.test(s.path) && s.reason === '1 shortcut'), 'source: Start Menu logged');
    ok(out.sources.some((s) => s.name === 'Shortcut files' && s.status === 'not_found' && s.user === 'OldExample'), 'source: missing Recent for a profile folder → not found');
    ok(!out.sources.some((s) => s.name === 'Shortcut files' && s.status === 'not_found' && /Desktop|Office/.test(s.path)), 'source: other missing folders are not logged');
    ok(out.sources.some((s) => s.name === 'Shortcut files' && s.status === 'error' && /damaged\.lnk/.test(s.reason)), 'source: damaged shortcut → error entry');
    ok(new Set(out.records.map((r) => r.rid)).size === out.records.length, 'rids unique');
    const again = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_lnk' });
    ok(again.records.filter((r) => r.cat === 'lnk').map((r) => r.rid).join() === lnk.map((r) => r.rid).join(), 'rids stable');

    // ─── FAT partition (local time, no serial match) ───
    const fat = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { fileSystem: 'FAT32', timeBasis: 'local-unknown', serial: '0000-0001' } }), { imageId: 'img_fat' });
    const frep = fat.records.find((r) => r.cat === 'lnk' && r.title === 'Example Report.docx');
    ok(frep.cols.time.basis === 'local' && frep.cols.time.ms === null && frep.cols.time.display === '2025-01-02 00:00:00' && /FAT32/.test(frep.cols.time.basisLabel), 'FAT: shortcut time kept as local, not converted', frep.cols.time);
    ok(field(frep, 'Target on this image').value === 'No partition on this image has volume serial 1234-ABCD', 'FAT: serial differs → said so');
    const fi = fat.records.find((r) => r.kind === 'recycled_file' && r.title === 'Example Report.docx');
    ok(field(fi, '$I file modified').time.basis === 'local' && field(fi, 'Deleted').time.basis === 'utc', 'FAT: Recycle Bin $I file time local; $I deleted time still UTC', field(fi, '$I file modified').time);
    const unk = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { fileSystem: 'Other', timeBasis: null } }), { imageId: 'img_unk' });
    const urep = unk.records.find((r) => r.cat === 'lnk' && r.title === 'Example Report.docx');
    ok(urep.cols.time.basis === 'unknown' && /not known/.test(urep.cols.time.basisLabel), 'unknown time basis → labelled as unknown', urep.cols.time);

    // ─── deleted entries ───
    const DEL = X.LNK_RECENT + '\\Example Report.lnk';
    const delOld = B.buildLnk({ linkInfo: { localBasePath: 'C:\\Users\\ExampleUser\\Documents\\older.docx', serial: X.LNK_SERIAL } });
    const odd = fakeSrc({ 3: winList(w).concat([
        { path: DEL, buf: delOld, allocated: false },
        { path: X.LNK_RECENT + '\\gone.lnk', buf: Buffer.from('deleted entry whose clusters were reused; example only, long enough to read'), allocated: false },
        { path: X.LNK_RECENT + '\\notes.txt', buf: Buffer.from('not a shortcut name') },
    ]) }, { 3: { serial: '1234-ABCD' } });
    const o2 = await A.readArtifacts(odd, { imageId: 'img_odd' });
    const l2 = o2.records.filter((r) => r.cat === 'lnk');
    const dOld = l2.find((r) => r.cols.path === 'C:\\Users\\ExampleUser\\Documents\\older.docx');
    ok(l2.length === 7 && dOld && dOld.prov.fileDeleted === true && /^shortcut \(deleted entry \d+\)$/.test(dOld.prov.recordLocator), 'deleted shortcut with a live one of the same name → own record + locator', dOld && dOld.prov);
    ok(!l2.some((r) => /gone\.lnk|notes\.txt/.test(r.prov.fullPath)), 'unreadable deleted shortcut skipped; non-.lnk ignored');
    const recentLog = o2.sources.find((s) => s.name === 'Shortcut files' && s.status === 'read' && /\\Recent$/.test(s.path));
    ok(recentLog.reason === '5 shortcuts; 1 deleted entry named .lnk could not be read as a shortcut and was skipped', 'skipped deleted entry counted in the log', recentLog.reason);
    ok(o2.records.find((r) => r.cat === 'recentdocs' && r.title === 'Example Report.docx').cols.path === X.RB_PATHS.report, 'RecentDocs uses the live shortcut, not the deleted one');

    // ─── stop while reading shortcuts ───
    const many = [];
    for (let i = 0; i < 30; i++) many.push({ path: X.LNK_RECENT + '\\many' + i + '.lnk', buf: B.buildLnk({ name: 'm' + i }) });
    let calls = 0, stopped = null;
    try { await A.readArtifacts(fakeSrc({ 3: winList(w).concat(many) }), { imageId: 'x', shouldCancel: () => ++calls > 30 }); } catch (x) { stopped = x.code; }
    ok(stopped === 'CANCELLED', 'stop honoured', stopped);

    console.log(`artifacts-recent: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
