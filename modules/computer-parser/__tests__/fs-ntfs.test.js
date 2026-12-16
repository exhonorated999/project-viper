/**
 * Computer Parser — NTFS reader tests (synthetic image built in memory; no real evidence).
 * Run: node modules/computer-parser/__tests__/fs-ntfs.test.js
 */
'use strict';
const { NtfsFs, lznt1Decompress, decodeRuns, applyFixup, filetime, ORPHAN_KEY, ROOT_ENTRY } = require('../fs-ntfs.js');
const { bufferSource } = require('../volumes.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('FAIL', msg); } }

// ─── synthetic volume (shared builder) ──────────────────────────────────
const { img, CS, RS, NREC, MFT_LCN, FT, T1, T2, pattern, encRuns, abcdChunk, ABCD, span } = require('./_ntfs-image');

// ─── unit tests ─────────────────────────────────────────────────────────
(async () => {
    // LZNT1: position-dependent split of length/distance bits (token at position 20 uses 11 length bits... 5 distance bits)
    {
        const s = Buffer.from('0123456789abcdefghij', 'latin1');
        const tok = Buffer.alloc(2); tok.writeUInt16LE((19 << 11) | 17);
        const body = Buffer.concat([Buffer.from([0]), s.subarray(0, 8), Buffer.from([0]), s.subarray(8, 16), Buffer.from([0x10]), s.subarray(16, 20), tok]);
        const h = Buffer.alloc(2); h.writeUInt16LE(0xb000 | (body.length - 1));
        const out = lznt1Decompress(Buffer.concat([h, body]), 4096);
        ok(out.subarray(0, 40).toString('latin1') === '0123456789abcdefghij0123456789abcdefghij', 'lznt1 back-reference at position 20');
        ok(out[40] === 0 && out.length === 4096, 'lznt1 short chunk is followed by zeros');
    }
    {
        const raw = pattern(4096, 11);
        const h = Buffer.alloc(2); h.writeUInt16LE(0x3000 | 4095);
        const out = lznt1Decompress(Buffer.concat([h, raw, h, raw]), 8192);
        ok(out.equals(Buffer.concat([raw, raw])), 'lznt1 stored (uncompressed) chunks');
    }
    {
        const out = lznt1Decompress(Buffer.concat([abcdChunk, abcdChunk]), 8192);
        ok(out.equals(ABCD.subarray(0, 8192)), 'lznt1 two compressed chunks');
        let threw = false;
        try { lznt1Decompress(Buffer.from([0x03, 0xb0, 0x01, 0xff, 0xff, 0x00]), 4096); } catch (e) { threw = true; }
        ok(!threw, 'lznt1 corrupt token does not throw');
    }
    {
        const rl = encRuns([{ lcn: 1000, len: 5 }, { lcn: null, len: 3 }, { lcn: 900, len: 2 }, { lcn: 70000, len: 300 }]);
        const r = decodeRuns(rl, 0, rl.length, 10);
        ok(r.length === 4, 'runs: count');
        ok(r[0].vcn === 10 && r[0].lcn === 1000 && r[0].len === 5, 'runs: first');
        ok(r[1].lcn === null && r[1].vcn === 15 && r[1].len === 3, 'runs: sparse');
        ok(r[2].lcn === 900 && r[2].vcn === 18, 'runs: negative offset');
        ok(r[3].lcn === 70000 && r[3].len === 300, 'runs: multi-byte');
    }
    {
        const t = filetime(Buffer.from(new BigUint64Array([FT(T1)]).buffer), 0);
        ok(t.ms === Date.parse(T1) && t.raw === FT(T1).toString(), 'filetime decode');
        ok(filetime(Buffer.alloc(8), 0).ms === null, 'filetime zero = not set');
    }
    {
        const r = Buffer.from(img.subarray(MFT_LCN * CS + 31 * RS, MFT_LCN * CS + 32 * RS));
        ok(applyFixup(r, 0, RS) === false, 'fix-up mismatch detected');
        const g = Buffer.from(img.subarray(MFT_LCN * CS + 34 * RS, MFT_LCN * CS + 35 * RS));
        ok(applyFixup(g, 0, RS) === true, 'fix-up ok');
    }
    {
        let code = null;
        try { new NtfsFs(bufferSource(Buffer.alloc(4096))); } catch (e) { code = e.code; }
        ok(code === 'NOT_NTFS', 'non-NTFS volume rejected');
    }

    // ─── volume ─────────────────────────────────────────────────────────
    const nt = new NtfsFs(bufferSource(img));
    const info = nt.info;
    ok(info.fileSystem === 'NTFS' && info.clusterSize === 1024 && info.mftRecordSize === 1024, 'info sizes');
    ok(info.mftRecords === NREC, 'info MFT record count');
    ok(info.label === 'SYNTH' && info.ntfsVersion === '3.1', 'label and version');
    ok(info.serial === '1234-5678', 'serial');
    ok(info.timeBasis === 'utc', 'time basis UTC');
    ok(nt.clusterInUse(200) && !nt.clusterInUse(400), 'cluster bitmap');
    const fr = nt.freeRuns();
    ok(fr.length > 0 && fr[0].off === 101 * CS, 'free runs start after the bitmap cluster');

    let ticks = 0;
    const all = [];
    const res = await nt.walk((e) => all.push(e), { tick: () => { ticks++; } });
    const byKey = new Map(all.map(e => [e.key, e]));
    const byName = (n) => all.filter(e => e.name === n);
    const one = (n) => byName(n)[0];
    ok(ticks > 0, 'walk progress ticks');
    ok(res.entries === all.length && all.length === 24, 'entry count ' + all.length);
    ok(res.folders === 5, 'folder count ' + res.folders);
    ok(res.orphans === 2, 'orphan count ' + res.orphans);
    ok(res.records === NREC, 'records');
    ok(res.problems.length === 0, 'no problems');
    ok(!byName('bad.txt').length, 'record failing fix-up is not listed');
    ok(!all.some(e => e.entryRef === '28'), 'extension record not listed by itself');

    const root = byKey.get('n' + ROOT_ENTRY);
    ok(root && root.isRoot && root.parentKey === null && root.isDir && root.name === '', 'root entry');
    const keys = new Set(all.map(e => e.key));
    ok(all.every(e => e.parentKey === null || e.parentKey === ORPHAN_KEY || keys.has(e.parentKey)), 'every parentKey is emitted');

    const hello = one('Hello World.txt');
    ok(hello && hello.parentKey === 'n5' && hello.allocated && hello.size === 11, 'resident file');
    ok(hello.shortName === 'HELLOW~1.TXT', 'DOS short name kept separately');
    ok(!byName('HELLOW~1.TXT').length, 'DOS name is not a separate entry');
    ok(nt.read(hello.loc, 0, 100).toString() === 'Hello NTFS\n', 'resident read');
    ok(hello.times.created.ms === Date.parse(T1) && hello.times.modified.ms === Date.parse(T1) + 1000, '$SI times');
    ok(hello.fnTimes.created.ms === Date.parse(T2), '$FN times kept separately');
    ok(hello.attrs === 0x20 && hello.entryRef === '16' && hello.seq === 1, 'attrs / entry / seq');

    const big = one('big.bin');
    ok(big.size === 2500 && nt.read(big.loc, 0, 5000).equals(pattern(3 * CS, 1).subarray(0, 2500)), 'non-resident read stops at real size');
    ok(nt.read(big.loc, 1000, 100).equals(pattern(3 * CS, 1).subarray(1000, 1100)), 'read at offset across clusters');
    ok(big.streams && big.streams[0].name === 'Zone.Identifier', 'streams listed on the file');
    const ads = one('big.bin:Zone.Identifier');
    ok(ads && ads.isStream && ads.streamOf === big.key && ads.parentKey === 'n5' && ads.key === 'n17:5', 'ADS entry');
    ok(nt.read(ads.loc, 0, 100).toString() === '[ZoneTransfer]\r\nZoneId=3\r\n', 'ADS read');

    const docs = one('Docs');
    ok(docs.isDir && docs.parentKey === 'n5' && docs.key === 'n18', 'folder');
    const comp = one('comp.txt');
    ok(comp.parentKey === 'n18' && comp.compressed && comp.contentReadable === 'all', 'compressed file in folder');
    ok(nt.read(comp.loc, 0, 16384).equals(ABCD), 'LZNT1 compressed read');
    ok(nt.read(comp.loc, 4090, 12).toString() === 'CDABCDABCDAB', 'compressed read across chunks');
    const comp2 = one('comp2.bin');
    const want2 = Buffer.concat([pattern(16384, 6), ABCD.subarray(0, 5000)]);
    ok(comp2.size === 21384 && nt.read(comp2.loc, 0, 30000).equals(want2), 'stored + compressed units');
    ok(nt.read(comp2.loc, 16000, 1000).equals(want2.subarray(16000, 17000)), 'read across compression units');

    const gone = one('gone.dat');
    ok(gone && !gone.allocated && gone.parentKey === 'n18' && !gone.orphan && !gone.parentDeleted, 'deleted file in live folder');
    ok(gone.contentReadable === 'unknown' && /not in use/.test(gone.contentNote), 'deleted, clusters free = unknown');
    ok(nt.read(gone.loc, 0, 2048).equals(pattern(2048, 2)), 'deleted file content read as stored');
    const reused = one('reused.dat');
    ok(reused.contentReadable === 'none', 'deleted, clusters reused = none');

    const old = one('OldDir'), inner = one('inner.txt');
    ok(old && !old.allocated && old.isDir && old.parentKey === 'n5', 'deleted folder');
    ok(inner.parentKey === old.key && inner.parentDeleted && !inner.orphan, 'deleted folder: child matches seq-1');
    ok(inner.contentReadable === 'all' && nt.read(inner.loc, 0, 10).toString() === 'inner', 'deleted resident content');

    const lost = one('lost.txt');
    ok(lost.parentKey === ORPHAN_KEY && lost.orphan, 'bad parent reference = orphan');

    const links = all.filter(e => e.entryRef === '25');
    ok(links.length === 2, 'hard link: two entries');
    const la = links.find(e => e.name === 'a.txt'), lb = links.find(e => e.name === 'b.txt');
    ok(la && la.key === 'n25' && la.parentKey === 'n5', 'hard link: first name');
    ok(lb && lb.key === 'n25~1' && lb.parentKey === 'n18' && lb.linkOf === 'n25', 'hard link: second name');

    const efs = one('secret.efs');
    ok(efs.encrypted === 'EFS' && efs.contentReadable === 'encrypted' && /EFS/.test(efs.contentNote), 'EFS flagged');
    ok(nt.read(efs.loc, 0, 1000).equals(pattern(1000, 9)), 'EFS read = stored bytes');

    const ext = one('ext.bin');
    ok(ext.size === 777 && Array.isArray(ext.loc.x) && ext.loc.x[0] === 28, 'extension record merged');
    ok(nt.read(ext.loc, 0, 1000).equals(pattern(777, 3)), 'read via extension record');
    ok(nt.readability(ext.loc).readable === 'all', 'readability via loc');

    const cA = one('cycA'), cB = one('cycB');
    ok(cA.parentKey === ORPHAN_KEY && cB.parentKey === cA.key, 'deleted folder cycle broken');

    const sp = one('sparse.bin');
    ok(sp.sparse && nt.read(sp.loc, 0, 3072).equals(Buffer.concat([pattern(CS, 4), Buffer.alloc(2048)])), 'sparse reads zeros');
    const ini = one('init.bin');
    const r2 = nt.read(ini.loc, 0, 2048);
    ok(r2.subarray(0, 1000).every(b => b === 0xaa) && r2.subarray(1000).every(b => b === 0), 'past valid data length reads zeros');

    const sp2 = one('span.txt');
    ok(nt.read(sp2.loc, 0, 600).equals(span), 'resident content across sector fix-up');

    ok(one('$MFT').entryRef === '0' && one('$MFT').size === NREC * RS, 'system file $MFT');

    console.log(`fs-ntfs: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL exception', e.stack || e); process.exit(1); });
