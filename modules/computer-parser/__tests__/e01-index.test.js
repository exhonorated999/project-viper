/**
 * Computer Parser — per-image index tests (synthetic MBR disk: FAT16 + NTFS).
 *
 *   node modules/computer-parser/__tests__/e01-index.test.js
 *
 * better-sqlite3 is built for Electron's ABI, so under plain node this file
 * re-runs itself with ELECTRON_RUN_AS_NODE=1. No sample data is used.
 */
'use strict';
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
let Database;
try {
    Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    new Database(':memory:').close();
} catch (e) {
    if (!process.versions.electron) {
        const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
        const r = cp.spawnSync(exe, [__filename], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'inherit' });
        process.exit(r.status == null ? 2 : r.status);
    }
    throw e;
}

const idx = require('../e01-index');
const { bufferSource } = require('../volumes');
const { MiB, pattern: fatPattern } = require('./_fat-image');
const { disk, f16, ntfs, FAT_LBA, NT_LBA } = require('./_disk-image');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}

// ─── synthetic disk (_disk-image): P1 FAT16 at LBA 2048, P2 NTFS at LBA 8192 ───
const src = bufferSource(disk);

function rowsAll(db, parent, o) {
    const out = [];
    for (let off = 0; ; off += 1000) {
        const p = idx.listChildren(db, parent, Object.assign({}, o, { offset: off, limit: 1000 }));
        out.push(...p.rows);
        if (out.length >= p.total || !p.rows.length) return out;
    }
}
const byPath = (db, p) => db.prepare('SELECT id FROM entries WHERE path = ?').get(p);
const entry = (db, p) => { const r = byPath(db, p); return r ? idx.getEntry(db, r.id) : null; };

(async () => {
    // ─── build ──────────────────────────────────────────────────────────
    const db = new Database(':memory:');
    const ticks = [], ready = [];
    const sum = await idx.buildIndex(db, src, {
        tick: (p) => { ticks.push(p); },
        onVolume: (v) => { ready.push(v); },
    });
    ok(sum.meta.format === idx.INDEX_FORMAT && sum.meta.version === String(idx.INDEX_VERSION), 'meta format/version');
    ok(sum.meta.state === 'ready' && sum.meta.startedAt && sum.meta.finishedAt, 'meta state ready');
    ok(sum.meta.layout && sum.meta.layout.scheme === 'MBR' && sum.meta.layout.mediaSize === disk.length, 'layout stored', sum.meta.layout);
    ok(ticks.some(t => t.phase === 'walk' && t.vol === 1) && ticks.some(t => t.phase === 'walk' && t.vol === 2), 'walk ticks for both volumes');
    ok(ready.join(',') === '1,1,2', 'onVolume: FAT after walk + after orphan scan, then NTFS', ready);

    const vols = idx.listVolumes(db);
    ok(vols.length === 2, 'two volumes', vols.length);
    const [v1, v2] = vols;
    ok(v1.fileSystem === 'FAT16' && v1.state === 'indexed' && v1.rootId, 'P1 FAT16 indexed', v1);
    ok(v2.fileSystem === 'NTFS' && v2.state === 'indexed' && v2.rootId, 'P2 NTFS indexed', v2);
    ok(v1.startOffset === FAT_LBA * 512 && v2.startOffset === NT_LBA * 512, 'volume offsets');
    ok(v2.info && v2.info.label === 'SYNTH' && v2.info.clusterSize === 1024, 'NTFS info kept', v2.info);
    ok(v1.info && v1.info.label === 'TESTVOL', 'FAT info kept', v1.info);

    // ─── NTFS ───────────────────────────────────────────────────────────
    const root2 = idx.getEntry(db, v2.rootId);
    ok(root2.kind === 'root' && root2.name === '' && root2.parent === null && root2.path === '', 'NTFS root row', root2);
    const top = rowsAll(db, v2.rootId);
    const names = top.map(r => r.name);
    ok(names[names.length - 2] === idx.ORPHANS_NAME && names[names.length - 1] === idx.UNALLOC_NAME, 'virtual folders listed last', names);
    const firstFile = top.findIndex(r => !r.isDir);
    ok(top.slice(0, firstFile).every(r => r.isDir) && top.slice(firstFile).filter(r => r.isDir).every(r => r.isVirtual), 'folders first', names);
    ok(!names.includes('big.bin:Zone.Identifier'), 'streams hidden by default');
    ok(rowsAll(db, v2.rootId, { streams: true }).some(r => r.name === 'big.bin:Zone.Identifier'), 'streams listed when asked');
    ok(!names.includes('lost.txt') && !names.includes('inner.txt'), 'no misplaced entries at the root');

    const orph2 = top.find(r => r.name === idx.ORPHANS_NAME);
    ok(orph2.isVirtual && orph2.kind === 'orphans' && orph2.isDir, 'NTFS $OrphanFiles is virtual', orph2);
    const orphKids = rowsAll(db, orph2.id).map(r => r.name).sort();
    ok(orphKids.join(',') === 'cycA,lost.txt', '$OrphanFiles children', orphKids);
    ok(orph2.childCount === 2, '$OrphanFiles child count', orph2.childCount);
    const lost = entry(db, '\\$OrphanFiles\\lost.txt');
    ok(lost && lost.orphan && !lost.allocated, 'orphan path + flags', lost);
    ok(entry(db, '\\$OrphanFiles\\cycA\\cycB'), 'cycle broken under $OrphanFiles');

    const docs = entry(db, '\\Docs');
    ok(docs && docs.isDir && docs.childCount === 3 && docs.deletedCount === 1, 'Docs counts', docs && [docs.childCount, docs.deletedCount]);
    const comp = entry(db, '\\Docs\\comp.txt');
    ok(comp && comp.compressed && comp.ext === 'txt' && comp.size === 16384, 'compressed file row', comp);
    ok(entry(db, '\\Docs\\b.txt').linkOf === 'n25', 'hard link row');
    ok(entry(db, '\\OldDir\\inner.txt').parentDeleted, 'entry in deleted folder');

    const hello = entry(db, '\\Hello World.txt');
    ok(hello && hello.shortName === 'HELLOW~1.TXT' && hello.entryRef === '16', 'resident file row', hello);
    ok(hello.modified === Date.parse(ntfs.T1) + 1000 && hello.created === Date.parse(ntfs.T1), 'times in ms');
    ok(hello.rawTimes && hello.rawTimes.si && hello.rawTimes.fn && hello.rawTimes.fn.created.raw, 'raw $SI and $FN kept', hello.rawTimes);
    const efs = entry(db, '\\secret.efs');
    ok(efs.encrypted && efs.readable === 'encrypted' && efs.rawTimes.encryption === 'EFS', 'EFS row');

    const big = entry(db, '\\big.bin');
    ok(big.hasStreams && big.streams[0].name === 'Zone.Identifier', 'streams on file row');
    const st = idx.streamsOf(db, big.id);
    ok(st.length === 1 && st[0].isStream && st[0].name === 'big.bin:Zone.Identifier', 'streamsOf', st);

    // paging + sort + deleted filter
    const p1 = idx.listChildren(db, v2.rootId, { offset: 0, limit: 4 });
    const p2 = idx.listChildren(db, v2.rootId, { offset: 4, limit: 4 });
    ok(p1.total === top.length && p1.rows.length === 4 && p2.rows.length === 4, 'paging sizes', [p1.total, top.length]);
    ok(p1.rows.map(r => r.id).concat(p2.rows.map(r => r.id)).join() === top.slice(0, 8).map(r => r.id).join(), 'pages line up');
    const bySize = rowsAll(db, v2.rootId, { sort: 'size', desc: true }).filter(r => !r.isDir);
    ok(bySize.every((r, i) => i === 0 || bySize[i - 1].size >= r.size), 'sort by size desc');
    ok(bySize[0].name === '$MFT', 'largest file first', bySize[0].name);
    const live = rowsAll(db, v2.rootId, { showDeleted: false });
    ok(live.every(r => r.allocated) && !live.some(r => r.name === 'reused.dat' || r.name === 'OldDir'), 'showDeleted false hides deleted');
    ok(top.some(r => r.name === 'reused.dat'), 'deleted shown by default');
    ok(idx.listChildren(db, v2.rootId, { sort: 'name; DROP TABLE entries' }).total === top.length, 'unknown sort falls back safely');
    const tree = idx.treeChildren(db, v2.rootId).map(r => r.name);
    ok(tree.includes('Docs') && tree.includes(idx.ORPHANS_NAME) && !tree.includes('big.bin'), 'tree = folders only', tree);

    // unallocated space
    const un2 = top.find(r => r.name === idx.UNALLOC_NAME);
    ok(un2.kind === 'unalloc' && un2.isVirtual, 'Unallocated space folder', un2);
    const chunks = rowsAll(db, un2.id);
    ok(chunks.length >= 1 && chunks.every(c => c.kind === 'unalloc-chunk' && /^Unalloc_\d+_\d+$/.test(c.name)), 'unalloc chunks', chunks.map(c => c.name));
    const { NtfsFs } = require('../fs-ntfs');
    const free = new NtfsFs(bufferSource(ntfs.img)).freeRuns();
    const freeBytes = free.reduce((s, r) => s + r.len, 0);
    ok(chunks.reduce((s, c) => s + c.size, 0) === freeBytes, 'unalloc size = free clusters', freeBytes);
    const ch = idx.getEntry(db, chunks[0].id);
    ok(/not in use by any file/.test(ch.note), 'unalloc note wording', ch.note);

    // content
    const rd = new idx.ImageReader(src, db);
    ok(rd.read(hello.id, 0, 100).toString() === 'Hello NTFS\n', 'read resident');
    ok(rd.read(comp.id, 0, 16384).equals(ntfs.ABCD), 'read compressed');
    ok(rd.read(comp.id, 16380, 100).length === 4, 'read clamped to size');
    ok(rd.read(docs.id, 0, 10).length === 0, 'folder reads nothing');
    ok(rd.read(st[0].id, 0, 100).toString() === '[ZoneTransfer]\r\nZoneId=3\r\n', 'read stream');
    const c0 = free[0];
    ok(rd.read(chunks[0].id, 0, 64).equals(ntfs.img.subarray(c0.off, c0.off + 64)), 'read unallocated chunk');
    if (free.length > 1) {
        const at = free[0].len;
        ok(rd.read(chunks[0].id, at, 16).equals(ntfs.img.subarray(free[1].off, free[1].off + 16)), 'unalloc chunk joins runs in order');
    }
    let code = null;
    try { rd.read(999999, 0, 1); } catch (e) { code = e.code; }
    ok(code === 'NO_ENTRY', 'unknown entry rejected');

    // ─── FAT16 ──────────────────────────────────────────────────────────
    const top1 = rowsAll(db, v1.rootId).map(r => r.name);
    ok(top1.includes('Long File Name.txt') && top1.includes('DOCS') && top1.includes(idx.ORPHANS_NAME) && top1.includes(idx.UNALLOC_NAME), 'FAT root listing', top1);
    ok(top1.includes('TESTVOL (Volume Label Entry)') && !top1.includes('TESTVOL'), 'volume label entry listed as TSK names it');
    const lbr = entry(db, '\\TESTVOL (Volume Label Entry)');
    ok(lbr && lbr.kind === 'volume-label' && lbr.readable === 'none' && !lbr.isDir && rd.read(lbr.id, 0, 10).length === 0, 'label row: no content', lbr);
    const lf = entry(db, '\\Long File Name.txt');
    ok(lf && lf.vol === 1 && lf.ext === 'txt' && lf.shortName === 'LONGFI~1.TXT', 'FAT long name row', lf);
    ok(rd.read(lf.id, 0, 600).equals(fatPattern(600)), 'FAT read');
    const delr = entry(db, '\\DOCS\\Deleted Report.txt');
    ok(delr && !delr.allocated && rd.read(delr.id, 0, 100).equals(fatPattern(100)), 'FAT deleted file read');
    const f1docs = entry(db, '\\DOCS');
    ok(f1docs.childCount === 3 && f1docs.deletedCount === 2, 'FAT DOCS counts', [f1docs.childCount, f1docs.deletedCount]);
    const child = entry(db, '\\$OrphanFiles\\LOSTDIR\\CHILD.TXT');
    ok(child && child.orphan && rd.read(child.id, 0, 5).toString() === 'child', 'FAT orphan nested under $OrphanFiles');
    ok(entry(db, '\\$OrphanFiles\\LOST.TXT'), 'FAT top-level orphan');
    const fo = entry(db, '\\$OrphanFiles');
    ok(fo.childCount === 2 && fo.isVirtual, 'FAT $OrphanFiles count', fo.childCount);
    ok(!db.prepare("SELECT 1 FROM entries WHERE vol = 1 AND name = 'HIDDEN.TXT'").get(), 'FAT junk entry not indexed');
    const un1 = entry(db, '\\Unallocated space');
    const ch1 = rowsAll(db, un1.id);
    ok(ch1.length === 1 && ch1[0].name === 'Unalloc_' + f16.cOff(2) + '_' + (f16.cOff(5001) + 512), 'FAT unalloc chunk name', ch1.map(c => c.name));
    ok(rd.read(ch1[0].id, 0, 32).equals(f16.buf.subarray(f16.cOff(2), f16.cOff(2) + 32)), 'FAT unalloc read');
    ok(rd.read(ch1[0].id, 512, 32).equals(f16.buf.subarray(f16.cOff(7), f16.cOff(7) + 32)), 'FAT unalloc skips used clusters');

    // ─── counts / summary / re-run ──────────────────────────────────────
    ok(v1.counts && v1.counts.orphans === 3 && v1.counts.files >= 6, 'FAT volume counts', v1.counts);
    ok(v2.counts && v2.counts.streams === 1 && v2.counts.orphans === 2, 'NTFS volume counts', v2.counts);
    ok(sum.totals.entries === db.prepare('SELECT COUNT(*) AS n FROM entries').get().n, 'summary totals');
    const nullParents = db.prepare("SELECT COUNT(*) AS n FROM entries WHERE parent IS NULL AND kind IS NOT 'root'").get().n;
    ok(nullParents === 0, 'every non-root entry has a folder', nullParents);
    const noPath = db.prepare('SELECT COUNT(*) AS n FROM entries WHERE path IS NULL').get().n;
    ok(noPath === 0, 'every entry has a path', noPath);
    const before = JSON.stringify(idx.listVolumes(db).map(v => v.counts));
    new idx.IndexWriter(db).finishVolume(2, { orphanKey: 'n-orphans', freeRuns: free });
    ok(JSON.stringify(idx.listVolumes(db).map(v => v.counts)) === before, 'finishVolume is re-runnable');

    // ─── unallocated pieces: split at the cap, listed in disk order ──────
    {
        const d5 = new Database(':memory:');
        const w5 = new idx.IndexWriter(d5);
        w5.add(1, { key: 'r', isRoot: true, isDir: true, name: '' });
        w5.finishVolume(1, { orphanKey: 'o', freeRuns: [{ off: 600000000, len: 300 * MiB }, { off: 1700000000, len: 10 }, { off: 1700001000, len: 20 }] });
        const un = d5.prepare("SELECT id FROM entries WHERE kind = 'unalloc'").get();
        const pcs = idx.listChildren(d5, un.id).rows.map(r => r.name);
        ok(pcs.join() === 'Unalloc_600000000_914572800,Unalloc_1700000000_1700001020', 'unalloc pieces: cap split + disk order', pcs);
        const rev = idx.listChildren(d5, un.id, { desc: true }).rows.map(r => r.name);
        ok(rev[0] === 'Unalloc_1700000000_1700001020', 'unalloc pieces reverse order', rev);
        d5.close();
    }

    // ─── large-drive paths: free runs by whole bytes, stepped finish, list indexes, tree cap ───
    {
        // Free runs / in-use counts against a cluster-by-cluster reference, on a made-up bitmap.
        const nf = new NtfsFs(bufferSource(ntfs.img));
        const bm = Buffer.from([0x00, 0x00, 0xff, 0x0f, 0xf0, 0x00, 0xff, 0xff, 0x01, 0x80, 0x00, 0x00]);
        nf._bitmap = bm;
        Object.defineProperty(nf, 'clusterCount', { value: bm.length * 8 + 21, configurable: true });  // runs past the bitmap
        const ref = [];
        let s0 = -1;
        for (let c = 0; c < nf.clusterCount; c++) {
            const used = nf.clusterInUse(c);
            if (!used && s0 < 0) s0 = c;
            if (used && s0 >= 0) { ref.push({ off: s0 * nf.clusterSize, len: (c - s0) * nf.clusterSize }); s0 = -1; }
        }
        if (s0 >= 0) ref.push({ off: s0 * nf.clusterSize, len: (nf.clusterCount - s0) * nf.clusterSize });
        ok(JSON.stringify(nf.freeRuns()) === JSON.stringify(ref), 'free runs (whole bytes skipped) = cluster by cluster', { got: nf.freeRuns(), ref });
        const slow = (a, z) => { let n = 0; for (let c = a; c < z; c++) if (nf.clusterInUse(c)) n++; return n; };
        const spans = [[0, 96], [3, 29], [17, 18], [60, 117], [90, 117], [5, 5]];
        ok(spans.every(([a, z]) => nf._countInUse(a, z) === slow(a, z)), 'in-use counts by whole bytes = cluster by cluster', spans.map(([a, z]) => [nf._countInUse(a, z), slow(a, z)]));
        const big = { clusterCount: 4194304 * 8 * 2 + 3, clusterSize: 4096, _clusterBitmap: () => Buffer.alloc(0) };
        const it = NtfsFs.prototype.freeRunsIter.call(big);
        let pauses = 0, runs = 0;
        for (const r of it) { if (r === null) pauses++; else runs++; }
        ok(pauses === 2 && runs === 0, 'free runs: pause points on a large bitmap; past the bitmap counts as in use', { pauses, runs });

        // Stepped finish: folders linked in one pass; a parent that is a file, a missing parent and a loop go to the orphans.
        const d6 = new Database(':memory:');
        idx.createSchema(d6);
        const w6 = new idx.IndexWriter(d6);
        w6.volume({ vol: 1, startOffset: 0, lengthBytes: 1e9, fileSystem: 'NTFS', status: 'readable', state: 'indexing' });
        w6.add(1, { key: 'r', isRoot: true, isDir: true, allocated: true, name: '' });
        w6.add(1, { key: 'a', parentKey: 'r', name: 'A', isDir: true, allocated: true });
        w6.add(1, { key: 'b', parentKey: 'a', name: 'B', isDir: true, allocated: false });
        w6.add(1, { key: 'f1', parentKey: 'b', name: 'one.txt', size: 5, allocated: false });
        w6.add(1, { key: 'f2', parentKey: 'f1', name: 'under-a-file.txt', size: 5, allocated: true });
        w6.add(1, { key: 'f3', parentKey: 'gone', name: 'lost.txt', size: 5, allocated: false });
        w6.add(1, { key: 'x', parentKey: 'y', name: 'X', isDir: true, allocated: false });
        w6.add(1, { key: 'y', parentKey: 'x', name: 'Y', isDir: true, allocated: false });
        w6.add(1, { key: 'f4', parentKey: 'y', name: 'in-loop.txt', size: 5, allocated: false });
        const steps = [];
        await w6.finishVolumeAsync(1, { orphanKey: 'o', freeRuns: [{ off: 0, len: 10 }, null, { off: 100, len: 10 }] }, async (p) => { steps.push(p.step); });
        const P = (p) => d6.prepare('SELECT * FROM entries WHERE path = ?').get(p);
        const O = '\\' + idx.ORPHANS_NAME;
        ok(P('\\A\\B\\one.txt') && P('\\A\\B').child_count === 1 && P('\\A').deleted_count === 1, 'stepped finish: paths and counts');
        ok(P(O + '\\under-a-file.txt') && P(O + '\\under-a-file.txt').orphan === 1, 'parent that is a file → orphans');
        ok(P(O + '\\lost.txt') && P(O + '\\lost.txt').orphan === 1, 'missing parent → orphans');
        const loopRows = d6.prepare("SELECT path, orphan FROM entries WHERE key IN ('x', 'y', 'f4')").all();
        ok(loopRows.length === 3 && loopRows.every(r => r.path && r.path.startsWith(O + '\\')), 'folder loop → under the orphans, nothing dropped', loopRows);
        ok(d6.prepare('SELECT COUNT(*) FROM entries WHERE path IS NULL').pluck().get() === 0, 'stepped finish: every entry has a path');
        ok(steps.includes('free') && steps.includes('folders') && steps.includes('link') && steps.includes('counts'), 'stepped finish: pauses per step', steps);
        const vc = JSON.parse(d6.prepare('SELECT counts FROM volumes WHERE vol = 1').pluck().get());
        const cnt = (w) => d6.prepare(`SELECT COUNT(*) FROM entries WHERE ${w}`).pluck().get();
        ok(vc.files === 4 && vc.files === cnt('is_dir = 0 AND is_stream = 0 AND is_virtual = 0') && vc.folders === cnt('is_dir = 1 AND is_virtual = 0')
            && vc.orphans === cnt('orphan = 1') && vc.deleted === cnt('allocated = 0 AND is_virtual = 0'), 'stepped finish: volume counts', vc);
        // list indexes: one statement per step, all present after
        const ci = [...idx.contentIndexSteps(d6)];
        const have = d6.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ix_c%'").pluck().all();
        ok(ci.length === idx.CONTENT_INDEXES.length && have.length === idx.CONTENT_INDEXES.length, 'list indexes made one step at a time', have);
        // tree: at most 500 folders, then a "more" line; virtual folders always listed
        const w7 = new idx.IndexWriter(d6);
        for (let i = 0; i < 520; i++) w7.add(1, { key: 'm' + i, parentKey: 'a', name: 'Sub ' + String(i).padStart(3, '0'), isDir: true, allocated: true });
        await w7.finishVolumeAsync(1, { orphanKey: 'o', freeRuns: null });
        const tr = idx.treeChildren(d6, P('\\A').id);
        const more = tr.find(r => r.more);
        ok(tr.filter(r => !r.more).length === 500 && more && more.total === 521 && more.shown === 500 && more.id === null, 'tree capped at 500 with a "more" line', more);
        const rootTree = idx.treeChildren(d6, P('').id);
        ok(rootTree.some(r => r.name === idx.ORPHANS_NAME), 'virtual folders still listed', rootTree.map(r => r.name));
        d6.close();
    }

    // ─── version guard + cancel + unreadable ────────────────────────────
    db.prepare("UPDATE meta SET v = '99' WHERE k = 'version'").run();
    code = null;
    try { idx.createSchema(db); } catch (e) { code = e.code; }
    ok(code === 'INDEX_VERSION', 'index from another version rejected');
    db.close();

    const db2 = new Database(':memory:');
    code = null;
    try { await idx.buildIndex(db2, src, { shouldCancel: () => true }); } catch (e) { code = e.code; }
    ok(code === 'CANCELLED', 'cancel stops the build');
    ok(idx.meta(db2).state === 'indexing', 'cancelled index not marked ready');
    db2.close();

    const db3 = new Database(':memory:');
    let n = 0;
    code = null;
    try { await idx.buildIndex(db3, src, { shouldCancel: () => ++n > 3 }); } catch (e) { code = e.code; }
    ok(code === 'CANCELLED', 'cancel during a walk');
    db3.close();

    const db4 = new Database(':memory:');
    const s4 = await idx.buildIndex(db4, bufferSource(Buffer.alloc(2 * MiB)), {});
    ok(s4.meta.state === 'ready' && s4.volumes.length === 0 && s4.totals.entries === 0, 'blank image: empty index, no throw');
    ok(s4.meta.layout.problems.some(p => p.code === 'NO_TABLE'), 'blank image problem recorded');
    db4.close();

    code = null;
    try { idx.openFs(src, 'ext4'); } catch (e) { code = e.code; }
    ok(code === 'NO_READER', 'unsupported file system named');

    console.log(`e01-index: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL exception', e.stack || e); process.exit(1); });
