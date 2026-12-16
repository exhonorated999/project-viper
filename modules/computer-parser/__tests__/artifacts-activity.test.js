/**
 * Computer Parser — Recycle Bin / UserAssist / RecentDocs tests (synthetic data only).
 *   node modules/computer-parser/__tests__/artifacts-activity.test.js
 */
'use strict';
const A = require('../artifacts');
const ACT = require('../artifacts-activity');
const W = require('./_windows');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}

/**
 * In-memory source that allows several entries with the same path (deleted + allocated):
 *   { vol: [{ path, buf, dir, allocated }] }
 */
function fakeSrc(vols) {
    let id = 0;
    const byPath = new Map();    // `${vol}|${lc}` → [entry]
    const kids = new Map();
    const dirOf = (vol, path) => {
        const k = vol + '|' + path.toLowerCase();
        const have = (byPath.get(k) || []).find((e) => e.isDir && e.allocated);
        if (have) return have;
        return add(vol, { path, dir: true });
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
        vlist.push({ vol: n, label: 'P' + n, fileSystem: 'NTFS' });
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
        all: () => [].concat(...byPath.values()),
    };
}
const winList = (w, skip) => Object.entries(w.files).filter(([p]) => !(skip && skip(p))).map(([path, buf]) => ({ path, buf }))
    .concat(w.dirs.map((d) => ({ path: d, dir: true })));

(async () => {
    const { ft } = require('./_hive');
    const w = W.exampleWindows({ noLnk: true, noPf: true });   // shortcut files: artifacts-recent.test.js; Prefetch: artifacts-prefetch.test.js
    const X = w.expect, T = X.T;

    // ─── pure parsers ────────────────────────────────────────────────
    ok(ACT.rot13('HRZR_PGYFRFFVBA') === 'UEME_CTLSESSION' && ACT.rot13(ACT.rot13('Ab-C:\\x{1}')) === 'Ab-C:\\x{1}', 'rot13 decodes and round-trips; non-letters kept');
    ok(ACT.rot13(null) === '', 'rot13 null');

    const i2 = ACT.parseRecycleI(W.recycleI2(X.RB_PATHS.report, 18432, T.recycled1));
    ok(i2.version === 2 && i2.path === X.RB_PATHS.report && i2.size === 18432 && i2.deleted.ms === T.recycled1 && i2.pathOffset === 28 && i2.pathChars === X.RB_PATHS.report.length + 1, '$I v2', i2);
    const i1 = ACT.parseRecycleI(W.recycleI1(X.RB_PATHS.notes, 120, T.recycled2));
    ok(i1.version === 1 && i1.path === X.RB_PATHS.notes && i1.size === 120 && i1.deleted.ms === T.recycled2 && i1.pathOffset === 24 && i1.pathChars === null, '$I v1', i1);
    const throwsBad = (b) => { try { ACT.parseRecycleI(b); return false; } catch (x) { return x.code === 'BAD_I'; } };
    ok(throwsBad(Buffer.alloc(10)) && throwsBad(null), '$I too short → BAD_I');
    const v3 = W.recycleI2('C:\\x', 1, T.recycled1); v3.writeBigUInt64LE(3n, 0);
    ok(throwsBad(v3), '$I unknown version → BAD_I');
    const vlong = W.recycleI2('C:\\x', 1, T.recycled1); vlong.writeUInt32LE(5000, 24);
    ok(throwsBad(vlong), '$I v2 path length past the end → BAD_I');
    const big = W.recycleI2('C:\\big.bin', 1, T.recycled1); big.writeBigUInt64LE(0xFFFFFFFFFFFFFFF0n, 8);
    ok(ACT.parseRecycleI(big).size === '18446744073709551600', 'huge size kept as text, not rounded');
    const z = W.recycleI2('C:\\z', 1, T.recycled1); z.writeBigUInt64LE(0n, 16);
    ok(ACT.parseRecycleI(z).deleted.ms === null && /^0x0+$/.test(ACT.parseRecycleI(z).deleted.raw), '$I zero time → no ms, raw kept');

    const u7 = ACT.parseUserAssistData(W.uaData(7, 3, 125000, T.uaLast));
    ok(u7.format === 'win7' && u7.runCount === 7 && u7.focusCount === 3 && u7.focusMs === 125000 && u7.lastRun.ms === T.uaLast && u7.offsets.lastRun === 60, 'UserAssist win7 layout', u7);
    ok(ACT.parseUserAssistData(W.uaData(1, 0, 0, 0)).lastRun.ms === null, 'UserAssist zero last run → no ms');
    const ux = ACT.parseUserAssistData(W.uaDataXp(1, 6, T.uaXp));
    ok(ux.format === 'xp' && ux.runCount === 6 && ux.lastRun.ms === T.uaXp && ux.focusCount === null, 'UserAssist XP layout', ux);
    ok(ACT.parseUserAssistData(Buffer.alloc(20)).format === 'unknown' && ACT.parseUserAssistData(null).format === 'unknown', 'UserAssist unknown layout');

    ok(ACT.parseMruListEx(W.mruEx([2, 0, 1])).join() === '2,0,1' && ACT.parseMruListEx(null).length === 0 && ACT.parseMruListEx(Buffer.from([1, 0, 0, 0, 5])).join() === '1', 'MRUListEx');
    ok(ACT.beef0004NameOffset(9) === 46 && ACT.beef0004NameOffset(8) === 42 && ACT.beef0004NameOffset(7) === 38 && ACT.beef0004NameOffset(3) === 20 && ACT.beef0004NameOffset(2) === null, 'BEEF0004 long-name offsets');

    const it = ACT.parseFileShellItem(W.fileItem('EXAMPL~1.LNK', 'Example Report.lnk'));
    ok(it && it.shortName === 'EXAMPL~1.LNK' && it.longName === 'Example Report.lnk' && it.extVersion === 9 && it.attributes === 0x20, 'file shell item', it);
    const notFile = W.fileItem('A', 'B'); notFile[2] = 0x1F;
    ok(ACT.parseFileShellItem(notFile) === null && ACT.parseFileShellItem(Buffer.alloc(4)) === null, 'non-file shell item → null');
    const noExt = W.fileItem('ABC.TXT', 'abc.txt'); noExt.writeUInt32LE(0x12345678, 14 + 8 + 4);
    const ne = ACT.parseFileShellItem(noExt);
    ok(ne && ne.shortName === 'ABC.TXT' && ne.longName === null && ne.extVersion === null, 'no BEEF0004 block → short name only', ne);

    const rd = ACT.parseRecentDocsValue(W.rdValue('Example Report.docx', 'Example Report.lnk', 'EXAMPL~1.LNK'));
    ok(rd.name === 'Example Report.docx' && rd.shortcut === 'Example Report.lnk' && rd.shortcutShort === 'EXAMPL~1.LNK' && rd.extVersion === 9, 'RecentDocs value', rd);
    const rdOnly = ACT.parseRecentDocsValue(Buffer.from('only.txt\0', 'utf16le'));
    ok(rdOnly.name === 'only.txt' && rdOnly.shortcut === null, 'RecentDocs value with no shell item');
    ok(ACT.parseRecentDocsValue(null).name === null, 'RecentDocs null');

    const kf = ACT.knownFolderOf(X.UA.app);
    ok(kf && /FOLDERID_ProgramFilesX64/.test(kf.folder) && ACT.knownFolderOf('{00000000-0000-0000-0000-000000000000}\\x').folder === null && ACT.knownFolderOf('C:\\x') === null, 'known folder ids');
    const hd = ACT.hexDump(Buffer.from('ABCDEFGHIJKLMNOPQR'));
    ok(/^00000000  41 42/.test(hd) && hd.split('\n').length === 2 && /ABCDEFGHIJKLMNOP/.test(hd), 'hex dump');
    ok(/bytes in all/.test(ACT.hexDump(Buffer.alloc(40), 16)), 'hex dump capped');

    // ─── readers on the example Windows volume ───────────────────────
    const src = fakeSrc({ 3: winList(w) });
    const out = await A.readArtifacts(src, { imageId: 'img_example', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z' });
    const by = (k) => out.records.filter((r) => r.kind === k);
    const one = (k, title) => out.records.find((r) => r.kind === k && r.title === title);
    const field = (r, label) => r && r.fields.find((f) => f.label === label);
    for (const k of ['program_run', 'recent_file', 'recycled_file']) ok(out.kinds[k].state === 'read' && out.kinds[k].problems.length === 0, 'kind read ' + k, out.kinds[k]);

    // UserAssist
    const ua = by('program_run');
    ok(ua.length === 3 && !ua.some((r) => /UEME/.test(r.title)), 'UserAssist: 3 programs, control values skipped', ua.map((r) => r.title));
    const app = one('program_run', X.UA.app);
    ok(app && app.cat === 'userassist' && app.cols.count === 7 && app.cols.last.ms === T.uaLast && app.time.ms === T.uaLast && app.cols.user === 'ExampleUser', 'UserAssist: app columns', app && app.cols);
    ok(field(app, 'Name as stored (ROT13)').value === X.uaStored && field(app, 'Program (decoded)').value === X.UA.app, 'UserAssist: stored (ROT13) and decoded names both shown');
    ok(/FOLDERID_ProgramFilesX64/.test(field(app, 'Known folder id').value) && /offset 60/.test(field(app, 'Last run').src), 'UserAssist: known folder + offset');
    ok(/0h 2m 5s \(125000 ms\)/.test(field(app, 'Focus time (as stored)').value) && field(app, 'Run count (as stored)').value === '7', 'UserAssist: focus time + count as stored');
    ok(app.prov.recordLocator === ACT.UA_PATH + '\\' + X.UA_EXE + '\\Count\\' + X.uaStored && app.prov.fullPath === '\\Users\\ExampleUser\\NTUSER.DAT', 'UserAssist: provenance', app.prov);
    ok(/Executable files/.test(app.cols.source) && field(app, 'Count key last written').time.ms === T.uaKey, 'UserAssist: group + key time');
    ok(app.raw[0] && app.raw[0].values && app.raw[0].values.some((v) => v.name === X.uaStored), 'UserAssist: raw value shown', app.raw[0]);
    const setup = one('program_run', X.UA.setup);
    ok(setup && setup.time === null && setup.cols.last === null && field(setup, 'Last run').note === 'Not recorded (0)', 'UserAssist: zero last run → honest "Not recorded"', setup && field(setup, 'Last run'));
    const xp = one('program_run', X.UA.xp);
    ok(xp && xp.cols.count === 6 && /starting at 5/.test(field(xp, 'Run count (as stored)').note) && /Shortcut files/.test(xp.cols.source), 'UserAssist: XP layout count shown as stored with a note');
    const uaLog = out.sources.find((s) => s.name === 'UserAssist' && s.status === 'read');
    ok(uaLog && uaLog.reason === '3 entries' && uaLog.user === 'ExampleUser', 'UserAssist: source logged', uaLog);

    // RecentDocs
    const rds = by('recent_file');
    ok(rds.length === 4, 'RecentDocs: 3 in the main key + 1 only under .txt', rds.map((r) => r.title));
    const rep = one('recent_file', 'Example Report.docx');
    ok(rep && rep.time.ms === T.rdDocx && /position 0/.test(field(rep, 'Also listed under .docx').value) && /\.docx/.test(rep.cols.source), 'RecentDocs: time from the .docx key where it is position 0', rep && rep.cols);
    ok(field(rep, 'Shortcut name').value === 'Example Report.lnk' && /0xBEEF0004 v9/.test(field(rep, 'Shortcut name').src) && field(rep, 'Position in this list').value === '1 (0 = most recent)', 'RecentDocs: shortcut + position');
    ok(/not necessarily this one/.test(field(rep, 'RecentDocs key last written').note) && rep.cols.path === null, 'RecentDocs: key time caveat; no path stored');
    const nts = one('recent_file', 'example-notes.txt');
    ok(nts && nts.time.ms === T.rdKey && /position 0/.test(nts.cols.source) && /This entry is at position 0/.test(field(nts, 'RecentDocs key last written').note), 'RecentDocs: position 0 → main key time', nts && nts.cols);
    const fol = one('recent_file', 'Example Folder');
    ok(fol && fol.time === null && field(fol, 'Position in this list').value === 'Not in MRUListEx', 'RecentDocs: not in MRUListEx → no time');
    const old = one('recent_file', 'old-example.txt');
    ok(old && old.time.ms === T.rdTxt && old.prov.recordLocator === ACT.RD_PATH + '\\.txt\\1' && field(old, 'RecentDocs key last written') && /Not listed in the main/.test(field(old, 'RecentDocs key last written').note), 'RecentDocs: entry only under .txt', old && old.prov);
    ok(rep.raw.length === 2, 'RecentDocs: raw for the main key and .docx');

    // Recycle Bin
    const rb = by('recycled_file');
    ok(rb.length === 4, 'Recycle Bin: 3 $I + 1 $R only (desktop.ini ignored)', rb.map((r) => r.title));
    const r1 = one('recycled_file', 'Example Report.docx');
    const rEntry = src.find(3, X.RB + '\\$REX01AB.docx');
    ok(r1 && r1.cat === 'present' && r1.cols.path === X.RB_PATHS.report && r1.cols.deleted.ms === T.recycled1 && r1.cols.size === 18432 && r1.cols.r === '$R still there', 'Recycle Bin: v2 + $R', r1 && r1.cols);
    ok(r1.cols.user === 'ExampleUser' && field(r1, 'User folder (SID)').value === 'S-1-5-21-1111-2222-3333-1001', 'Recycle Bin: SID → user', r1.cols.user);
    ok(r1.links && r1.links[0].entryId === rEntry.id && r1.prov.alsoFrom === rEntry.path && r1.prov.fullPath === X.RB + '\\$IEX01AB.docx', 'Recycle Bin: $R link + provenance', [r1.links, r1.prov]);
    ok(/offset 28/.test(field(r1, 'Original path (as stored)').src) && /Version 2/.test(field(r1, '$I layout').value) && /^00000000  02 00/.test(r1.raw[0].text), 'Recycle Bin: offsets, layout, hex');
    const r2 = one('recycled_file', 'example-notes.txt');
    ok(r2 && r2.cat === 'present' && /Version 1/.test(field(r2, '$I layout').value) && r2.cols.deleted.ms === T.recycled2, 'Recycle Bin: v1');
    const r3 = one('recycled_file', 'example-photo.jpg');
    ok(r3 && r3.cat === 'gone' && r3.cols.r === '$R not found' && /No \$R file/.test(r3.notes.join()) && !r3.links, 'Recycle Bin: $I without $R', r3 && r3.cols);
    const r4 = one('recycled_file', '$REX04GH.png');
    ok(r4 && r4.cat === 'r_only' && r4.time === null && r4.cols.path === null && /No \$I record/.test(r4.notes.join()), 'Recycle Bin: $R without $I');
    const rbLog = out.sources.find((s) => s.name === 'Recycle Bin' && s.status === 'read');
    ok(rbLog && /^3 \$I record\(s\), 1 \$R item\(s\) with no \$I in 1 user folder\(s\)$/.test(rbLog.reason), 'Recycle Bin: source logged', rbLog);
    ok(new Set(out.records.map((r) => r.rid)).size === out.records.length, 'rids unique');
    const again = await A.readArtifacts(fakeSrc({ 3: winList(w) }), { imageId: 'img_example', parsedAt: '2026-02-02T00:00:00Z' });
    ok(again.records.filter((r) => r.kind === 'recycled_file').map((r) => r.rid).join() === rb.map((r) => r.rid).join(), 'rids stable across reads');

    // ─── harder cases ────────────────────────────────────────────────
    const DUP = X.RB + '\\$IDUP001.txt';
    const odd = fakeSrc({
        3: winList(w).concat([
            { path: DUP, buf: W.recycleI2('C:\\Users\\ExampleUser\\dup-old.txt', 10, T.recycled2), allocated: false },
            { path: DUP, buf: W.recycleI2('C:\\Users\\ExampleUser\\dup-new.txt', 11, T.recycled3) },
            { path: X.RB + '\\$RDUP001.txt', buf: Buffer.from('x'), allocated: false },
            { path: X.RB + '\\$IBAD001.bin', buf: Buffer.alloc(10) },
            { path: '\\RECYCLER', dir: true },
        ]),
        4: [
            { path: '\\$Recycle.Bin\\S-1-5-21-9-9-9-1005\\$IDATA01.mp4', buf: W.recycleI2('E:\\Example Videos\\clip.mp4', 999, T.recycled1) },
            { path: '\\$Recycle.Bin\\S-1-5-21-9-9-9-1005\\$RDATA01.mp4', dir: true },
        ],
        5: [{ path: '\\Other\\file.txt', buf: Buffer.from('x') }],
    });
    const o2 = await A.readArtifacts(odd, { imageId: 'img_odd' });
    const rb2 = o2.records.filter((r) => r.kind === 'recycled_file');
    const dn = rb2.find((r) => r.title === 'dup-new.txt'), dold = rb2.find((r) => r.title === 'dup-old.txt');
    ok(dn && dold && dn.rid !== dold.rid && dn.prov.recordLocator === '$IDUP001.txt' && /^\$IDUP001\.txt \(deleted entry \d+\)$/.test(dold.prov.recordLocator), 'deleted + allocated $I with one name → two records, distinct locators', [dn && dn.prov.recordLocator, dold && dold.prov.recordLocator]);
    ok(dn.cat === 'gone' && dn.cols.r === '$R deleted entry' && /deleted entry/.test(dn.prov.alsoFrom), '$R deleted entry → cat gone');
    ok(rb2.find((r) => r.title === 'dup-old.txt').prov.fileDeleted === true, 'deleted $I → fileDeleted');
    const bad = rb2.find((r) => r.title === '$IBAD001.bin');
    ok(bad && /Could not be read/.test(field(bad, '$I record').value) && bad.raw.length === 1, 'damaged $I → record says so, raw kept', bad && bad.fields);
    ok(o2.kinds.recycled_file.state === 'read' && o2.kinds.recycled_file.problems.some((p) => /\$IBAD001/.test(p)), 'damaged $I → problem listed, kind still read', o2.kinds.recycled_file);
    ok(o2.sources.some((s) => s.name === 'Recycle Bin (Windows XP)' && s.status === 'error' && /does not read/.test(s.reason)), 'XP RECYCLER → logged as not read');
    const dv = rb2.find((r) => r.title === 'clip.mp4');
    ok(dv && dv.vol === 4 && dv.cols.user === 'S-1-5-21-9-9-9-1005' && dv.cat === 'present' && /folder, still there/.test(field(dv, '$R file').value), 'data partition recycle bin; unknown SID shown as SID; $R folder', dv && dv.cols);
    ok(!o2.sources.some((s) => s.name === 'Recycle Bin' && s.vol === 5), 'no recycle bin on a non-Windows partition → nothing logged');
    ok(o2.sources.some((s) => s.name === 'Recycle Bin' && s.vol === 4 && s.status === 'read'), 'data partition recycle bin logged');

    // NTUSER that cannot be read → UserAssist / RecentDocs say so
    const badNt = fakeSrc({ 3: winList(w, (p) => /NTUSER/.test(p)).concat([{ path: '\\Users\\ExampleUser\\NTUSER.DAT', buf: Buffer.from('not a hive at all, example only') }]) });
    const o3 = await A.readArtifacts(badNt, { imageId: 'x' });
    ok(o3.kinds.program_run.state === 'error' && o3.kinds.recent_file.state === 'error', 'NTUSER unreadable → UserAssist/RecentDocs error', [o3.kinds.program_run, o3.kinds.recent_file]);
    ok(o3.sources.some((s) => s.name === 'UserAssist' && s.status === 'error' && /NTUSER\.DAT could not be read/.test(s.reason)), 'UserAssist error source says why');

    // no UserAssist / RecentDocs keys in a readable NTUSER → not found
    const { buildHive } = require('./_hive');
    const emptyNt = buildHive({ keys: { Software: { keys: {} } } }).buf;
    const o4 = await A.readArtifacts(fakeSrc({ 3: winList(w, (p) => /NTUSER|Recycle/.test(p)).concat([{ path: '\\Users\\ExampleUser\\NTUSER.DAT', buf: emptyNt }]) }), { imageId: 'x' });
    ok(o4.kinds.program_run.state === 'not_found' && o4.kinds.recent_file.state === 'not_found' && o4.kinds.recycled_file.state === 'not_found', 'keys / folder missing → not found', [o4.kinds.program_run, o4.kinds.recycled_file]);
    ok(o4.sources.some((s) => s.name === 'Recycle Bin' && s.status === 'not_found' && /\$Recycle\.Bin/.test(s.reason)), 'missing recycle bin logged on the Windows partition');

    // stop while reading the recycle bin
    let calls = 0;
    const many = [];
    for (let i = 0; i < 30; i++) many.push({ path: X.RB + '\\$IMANY' + i + '.txt', buf: W.recycleI2('C:\\m' + i, 1, T.recycled1) });
    let stopped = null;
    try { await A.readArtifacts(fakeSrc({ 3: winList(w).concat(many) }), { imageId: 'x', shouldCancel: () => ++calls > 40 }); } catch (x) { stopped = x.code; }
    ok(stopped === 'CANCELLED', 'stop honoured', stopped);
    void ft;

    console.log(`artifacts-activity: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
