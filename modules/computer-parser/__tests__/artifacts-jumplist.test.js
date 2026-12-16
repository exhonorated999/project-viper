/**
 * Computer Parser — Recent files from jump lists: artifacts-jumplist.js on a synthetic Windows partition
 * (synthetic data only).
 *   node modules/computer-parser/__tests__/artifacts-jumplist.test.js
 */
'use strict';
const A = require('../artifacts');
const W = require('./_windows');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}

/** In-memory source (same shape as artifacts-recent.test.js). */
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
const winList = (w, extra) => Object.entries(w.files).map(([path, buf]) => ({ path, buf }))
    .concat(w.dirs.map((d) => ({ path: d, dir: true })), extra || []);
const field = (r, label) => r && r.fields.find((f) => f.label === label);

(async () => {
    const w = W.exampleWindows();
    const X = w.expect;
    const src = fakeSrc({ 3: winList(w) }, { 3: { serial: '1234-ABCD' } });
    const out = await A.readArtifacts(src, { imageId: 'img_jl', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z' });
    const jl = out.records.filter((r) => r.kind === 'recent_file' && r.cat === 'jumplist');
    const auto = jl.filter((r) => r.prov.fullPath === X.JL.auto), cust = jl.filter((r) => r.prov.fullPath === X.JL.custom);
    ok(jl.length === 5 && auto.length === 3 && cust.length === 2, 'five jump list records: 3 automatic + 2 custom', jl.map((r) => [r.title, r.prov.recordLocator]));
    ok(out.kinds.recent_file.state === 'read' && out.kinds.recent_file.problems.length === 1, 'kind read; only the damaged shortcut is a problem', out.kinds.recent_file.problems);
    ok(out.records.filter((r) => r.cat === 'lnk').length === 6, 'shortcut step unchanged (jump list folders are not shortcut folders)');

    // entry 2: pinned, extra data after the path, target on the image
    const rep = auto.find((r) => r.prov.recordLocator === 'jump list entry 2');
    const tgt = src.find(3, X.RB_PATHS.report.slice(2)), file = src.find(3, X.JL.auto);
    ok(rep && rep.title === 'Example Report.docx' && rep.cols.path === X.RB_PATHS.report && rep.cols.source === 'Jump list · ' + X.JL_APP && rep.cols.user === 'ExampleUser', 'entry 2: columns', rep && rep.cols);
    ok(rep.cols.time && rep.cols.time.ms === X.JL_T.report && rep.cols.time.basis === 'utc' && /DestList/.test(rep.cols.time.basisLabel) && rep.time === rep.cols.time, 'entry 2: time = DestList last used (UTC)', rep.cols.time);
    ok(field(rep, 'Path (DestList)').value === X.RB_PATHS.report && /DestList offset 162$/.test(field(rep, 'Path (DestList)').src), 'entry 2: DestList path with offset', field(rep, 'Path (DestList)'));
    ok(/DestList offset 132$/.test(field(rep, 'Last used (DestList)').src), 'entry 2: last-used offset (32 + 100)', field(rep, 'Last used (DestList)').src);
    ok(field(rep, 'Pinned').value === 'Yes, pin position 0 (as stored)' && field(rep, 'Count (as stored)').value === '4' && field(rep, 'Entry number').value === '2 (stream "2")', 'entry 2: pin, count, entry number');
    ok(field(rep, 'Machine name (DestList)').value === 'win-example01' && field(rep, 'File id (DestList)').value === 'e0000000-0000-4000-8000-0000000000f1', 'entry 2: machine + file id');
    ok(field(rep, 'More data after the path (not read)').value === '40 bytes' && /not publicly documented/.test(field(rep, 'More data after the path (not read)').note), 'entry 2: extra data shown, not read');
    ok(field(rep, 'DestList version').value === '6' && /Newer than the publicly documented/.test(field(rep, 'DestList version').note), 'entry 2: version 6 with note');
    ok(/on P3 \(still there\)$/.test(field(rep, 'Target on this image').value), 'entry 2: target found via the embedded shortcut', field(rep, 'Target on this image'));
    ok(field(rep, 'Target size (as stored)').value === '18,432 bytes' && /stream "2" offset \d+ \(LinkInfo local base path\)$/.test(field(rep, 'Target path').src), 'entry 2: shortcut fields point into the stream', field(rep, 'Target path'));
    ok(!field(rep, 'Shortcut file modified') && !field(rep, 'Shortcut file'), 'entry 2: no shortcut-file rows for an embedded shortcut', rep.fields.map((f) => f.label));
    ok(field(rep, 'AppID (from the file name)').value === X.JL_APP && /does not translate/.test(field(rep, 'AppID (from the file name)').note), 'entry 2: AppID as stored, not translated');
    ok(/^Automatic destinations/.test(field(rep, 'Jump list type').value) && field(rep, 'Jump list file').value === X.JL.auto, 'entry 2: file + type');
    ok(rep.links.length === 2 && rep.links[0].entryId === tgt.id && rep.links[1].entryId === file.id && /jump list file/.test(rep.links[1].label), 'entry 2: links to target + jump list file', rep.links);
    ok(rep.raw.length === 2 && rep.raw[0].file === 'DestList entry' && rep.raw[1].file === 'Shortcut stream "2"' && /^00000000  4C 00 00 00/.test(rep.raw[1].text), 'entry 2: raw DestList entry + shortcut stream', rep.raw.map((r) => r.file));
    ok(rep.notes.some((n) => /Streams VIPER does not read: DestListPropertyStore/.test(n)) && rep.notes.some((n) => /1 DestList entry has more data/.test(n)), 'entry 2: file notes', rep.notes);
    ok(rep.search && rep.search.toLowerCase().includes('example report.docx'), 'entry 2: searchable');

    // entry 1: not pinned, read after the extra data of entry 2
    const ph = auto.find((r) => r.prov.recordLocator === 'jump list entry 1');
    ok(ph && ph.cols.path === X.RB_PATHS.photo && ph.cols.time.ms === X.JL_T.photo && field(ph, 'Pinned').value === 'No (-1)', 'entry 1: found after the extra data', ph && ph.cols);
    ok(/Not found at .*example-photo\.jpg on P3/.test(field(ph, 'Target on this image').value) && ph.links.length === 1, 'entry 1: target not on the image → said so', field(ph, 'Target on this image'));

    // stream 5: no DestList entry
    const s5 = auto.find((r) => r.prov.recordLocator === 'jump list stream 5');
    ok(s5 && s5.title === 'example-download.zip' && s5.cols.time === null && s5.notes.some((n) => /No DestList entry refers to this stream/.test(n)) && !field(s5, 'Pinned'), 'stream 5: listed, no time, said why', s5 && s5.notes);

    // custom: file modified time, no per-item time
    const cn = cust.find((r) => r.title === 'example-notes.txt'), cs = cust.find((r) => r.title === 'plan.txt');
    ok(cn && cs && cn.cols.path === X.RB_PATHS.notes && cs.cols.path === '\\\\EXAMPLESRV\\share\\plan.txt', 'custom: both shortcuts', cust.map((r) => r.cols.path));
    ok(cn.cols.time && cn.cols.time.ms === Date.UTC(2025, 0, 2) && cn.notes.some((n) => /custom jump list does not store a time/.test(n)), 'custom: file modified time, with note', cn.cols.time);
    ok(/^jump list item at offset \d+$/.test(cn.prov.recordLocator) && /^Custom destinations/.test(field(cn, 'Jump list type').value) && !field(cn, 'Pinned'), 'custom: locator + type');
    ok(/offset \d+ \(LinkInfo local base path\)$/.test(field(cn, 'Target path').src) && cn.raw.length === 1 && /^Shortcut at offset/.test(cn.raw[0].file), 'custom: offsets + raw shortcut');

    // sources
    const la = out.sources.find((s) => s.name === 'Jump lists' && /AutomaticDestinations$/.test(s.path));
    const lc = out.sources.find((s) => s.name === 'Jump lists' && /CustomDestinations$/.test(s.path));
    ok(la && la.status === 'read' && la.reason === '1 file, 3 items' && la.user === 'ExampleUser', 'source: automatic folder logged', la);
    ok(lc && lc.status === 'read' && lc.reason === '1 file, 2 items', 'source: custom folder logged', lc);
    ok(!out.sources.some((s) => s.name === 'Jump lists' && s.user === 'OldExample'), 'source: profile without Recent → no jump list entry (shortcut step logs it)');

    // rids
    ok(new Set(out.records.map((r) => r.rid)).size === out.records.length, 'rids unique');
    const again = await A.readArtifacts(fakeSrc({ 3: winList(w) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_jl' });
    ok(again.records.filter((r) => r.cat === 'jumplist').map((r) => r.rid).join() === jl.map((r) => r.rid).join(), 'rids stable');

    // ─── a jump list that cannot be read; a deleted one that cannot be read ───
    const wb = W.exampleWindows({ badJl: true });
    const garbage = Buffer.from('deleted example bytes, not a compound file. '.repeat(20));
    const bsrc = fakeSrc({ 3: winList(wb, [{ path: X.JL.auto.replace(X.JL_APP, '00000000000dead0'), buf: garbage, allocated: false }]) }, { 3: { serial: '1234-ABCD' } });
    const bo = await A.readArtifacts(bsrc, { imageId: 'img_jlbad' });
    const bad = bo.records.find((r) => r.cat === 'jumplist' && r.prov.fullPath === X.JL.bad);
    ok(bad && bad.title === '0000000000000bad.automaticDestinations-ms' && /^Could not be read: Not a compound file/.test(field(bad, 'Jump list file').value) && bad.raw.length === 1 && bad.cols.path === null, 'bad: record says so, raw kept', bad && bad.fields);
    ok(bo.kinds.recent_file.problems.some((p) => /0000000000000bad/.test(p)), 'bad: kind problem', bo.kinds.recent_file.problems);
    ok(bo.sources.some((s) => s.name === 'Jump lists' && s.status === 'error' && /0000000000000bad/.test(s.reason)), 'bad: error source');
    const bla = bo.sources.find((s) => s.name === 'Jump lists' && s.status === 'read' && /AutomaticDestinations$/.test(s.path));
    ok(bla && bla.reason === '2 files, 4 items; 1 deleted entry could not be read as a jump list and was skipped', 'bad: counts + skipped deleted entry', bla && bla.reason);
    ok(!bo.records.some((r) => /00000000000dead0/.test(r.prov.fullPath || '')), 'deleted unreadable entry: no record');

    // ─── no jump list folders ───
    const no = await A.readArtifacts(fakeSrc({ 3: winList(W.exampleWindows({ noJl: true })) }, { 3: { serial: '1234-ABCD' } }), { imageId: 'img_nojl' });
    ok(!no.records.some((r) => r.cat === 'jumplist'), 'no folders: no records');
    ok(no.sources.filter((s) => s.name === 'Jump lists' && s.status === 'not_found').length === 2, 'no folders: both logged as not found', no.sources.filter((s) => s.name === 'Jump lists'));

    console.log(`artifacts-jumplist: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e && e.stack); process.exit(1); });
