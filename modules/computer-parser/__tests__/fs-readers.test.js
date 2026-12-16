/**
 * Computer Parser — volume table + FAT reader tests.
 * All images are built in memory from synthetic bytes; no sample data.
 * Run: node modules/computer-parser/__tests__/fs-readers.test.js
 */
'use strict';

const { readVolumes, detectFs, fatKind, bufferSource, subSource, guidStr } = require('../volumes');
const { FatFs, isDentry, dosTime, lfnChecksum, ORPHAN_KEY } = require('../fs-fat');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const {
    MiB, BASIC, LINUX, guidBytes, stubNtfs, stubBitLocker, stubExt4, mbrEntry,
    PATTERN, pattern, TIME, DATE, buildFat, sn, dent, lfn, makeFat16,
} = require('./_fat-image');

async function collect(fs) {
    const ents = [];
    const res = await fs.walk((e) => ents.push(e));
    return { ents, res, by: (n) => ents.find(e => e.name === n) };
}

(async () => {
    // ─── volumes: GPT (512-byte sectors) ────────────────────────────────
    {
        const disk = Buffer.alloc(6 * MiB);
        mbrEntry(disk, 0, 0, 0, 0xee, 1, 12287);
        disk.write('EFI PART', 512, 'latin1');
        guidBytes('11111111-2222-3333-4444-555555555555').copy(disk, 512 + 56);
        disk.writeBigUInt64LE(2n, 512 + 72); disk.writeUInt32LE(128, 512 + 80); disk.writeUInt32LE(128, 512 + 84);
        const ent = (i, type, first, last, name) => {
            const o = 1024 + i * 128;
            guidBytes(type).copy(disk, o); guidBytes('AAAAAAAA-0000-0000-0000-00000000000' + i).copy(disk, o + 16);
            disk.writeBigUInt64LE(BigInt(first), o + 32); disk.writeBigUInt64LE(BigInt(last), o + 40);
            disk.write(name, o + 56, 'utf16le');
        };
        ent(0, BASIC, 2048, 4095, 'Data');
        ent(1, BASIC, 4096, 6143, 'Locked');
        ent(2, LINUX, 8192, 10239, 'Linux');
        ent(3, BASIC, 12000, 12999, 'Past end');
        stubNtfs(disk, 2048 * 512); stubBitLocker(disk, 4096 * 512); stubExt4(disk, 8192 * 512);
        const r = readVolumes(bufferSource(disk));
        ok('gpt scheme', r.scheme === 'GPT', r.scheme);
        ok('gpt sector size', r.sectorSize === 512);
        ok('gpt disk guid', r.diskGuid === '11111111-2222-3333-4444-555555555555', r.diskGuid);
        ok('gpt 4 volumes', r.volumes.length === 4, r.volumes.length);
        const [a, b, c, d] = r.volumes;
        ok('gpt P1 NTFS readable', a.label === 'P1' && a.fileSystem === 'NTFS' && a.status === 'readable' && a.name === 'Data', a);
        ok('gpt P1 offsets', a.startOffset === MiB && a.lengthBytes === MiB);
        ok('gpt P1 type name', a.typeName === 'Basic data (Windows)' && a.typeCode === BASIC);
        ok('gpt P1 guid', a.guid === 'AAAAAAAA-0000-0000-0000-000000000000', a.guid);
        ok('gpt P2 BitLocker encrypted', b.status === 'encrypted' && b.encrypted === 'BitLocker' && /BitLocker/.test(b.statusText), b);
        ok('gpt P3 ext4 not read', c.fileSystem === 'ext4' && c.status === 'not_read' && c.typeName === 'Linux file system', c);
        ok('gpt P4 out of range', d.status === 'out_of_range' && d.label === 'P4', d);
        ok('gpt gaps', JSON.stringify(r.gaps) === JSON.stringify([
            { startOffset: 0, lengthBytes: MiB }, { startOffset: 3 * MiB, lengthBytes: MiB }, { startOffset: 5 * MiB, lengthBytes: MiB }]), r.gaps);
        ok('gpt no problems', r.problems.length === 0, r.problems);
        ok('guidStr round trip', guidStr(guidBytes(BASIC), 0) === BASIC);
    }
    // ─── volumes: GPT with 4096-byte sectors ────────────────────────────
    {
        const disk = Buffer.alloc(3 * MiB);
        disk.write('EFI PART', 4096, 'latin1');
        disk.writeBigUInt64LE(2n, 4096 + 72); disk.writeUInt32LE(4, 4096 + 80); disk.writeUInt32LE(128, 4096 + 84);
        guidBytes(BASIC).copy(disk, 8192);
        disk.writeBigUInt64LE(256n, 8192 + 32); disk.writeBigUInt64LE(511n, 8192 + 40);
        stubNtfs(disk, MiB);
        const r = readVolumes(bufferSource(disk));
        ok('gpt4k scheme + sector size', r.scheme === 'GPT' && r.sectorSize === 4096, r);
        ok('gpt4k volume', r.volumes.length === 1 && r.volumes[0].startOffset === MiB && r.volumes[0].lengthBytes === MiB && r.volumes[0].fileSystem === 'NTFS', r.volumes);
    }
    // ─── volumes: MBR + extended chain, FAT16 in P1 ─────────────────────
    const f16 = makeFat16();
    {
        const disk = Buffer.alloc(16 * MiB);
        f16.buf.copy(disk, 2048 * 512);
        const fatSecs = f16.buf.length / 512;
        mbrEntry(disk, 0, 0, 0x80, 0x06, 2048, fatSecs);
        mbrEntry(disk, 0, 1, 0, 0x0f, 8192, 16384);
        mbrEntry(disk, 8192 * 512, 0, 0, 0x0b, 63, 2000);
        mbrEntry(disk, 8192 * 512, 1, 0, 0x05, 4096, 4096);
        mbrEntry(disk, 12288 * 512, 0, 0, 0x83, 63, 2000);
        stubExt4(disk, 12351 * 512);
        const r = readVolumes(bufferSource(disk));
        ok('mbr scheme', r.scheme === 'MBR', r.scheme);
        ok('mbr volumes', r.volumes.map(v => v.label).join(',') === 'P1,P2,P3,EXT', r.volumes.map(v => v.label));
        const [p1, p2, p3, ext] = r.volumes;
        ok('mbr P1 FAT16 bootable', p1.fileSystem === 'FAT16' && p1.status === 'readable' && p1.bootable === true && p1.typeCode === '0x06', p1);
        ok('mbr P2 logical', p2.logical === true && p2.tableIndex === 4 && p2.startOffset === 8255 * 512 && p2.status === 'unrecognized' && p2.typeName === 'FAT32 (CHS)', p2);
        ok('mbr P3 logical ext4', p3.logical === true && p3.tableIndex === 5 && p3.startOffset === 12351 * 512 && p3.fileSystem === 'ext4', p3);
        ok('mbr EXT last', ext.extended === true && ext.status === 'extended' && ext.index === -1, ext);
        ok('mbr gaps', r.gaps.length === 3 && r.gaps[0].startOffset === 0 && r.gaps[0].lengthBytes === MiB, r.gaps);
        // P1 read through subSource
        const fs = new FatFs(subSource(bufferSource(disk), p1.startOffset, p1.lengthBytes));
        ok('mbr P1 opens as FAT16', fs.info.fileSystem === 'FAT16');
    }
    // MBR loop + protective without GPT
    {
        const disk = Buffer.alloc(2 * MiB);
        mbrEntry(disk, 0, 0, 0, 0x05, 1024, 2048);
        mbrEntry(disk, 1024 * 512, 0, 0, 0x83, 63, 10);
        mbrEntry(disk, 1024 * 512, 1, 0, 0x05, 100, 100);
        mbrEntry(disk, 1124 * 512, 0, 0, 0x83, 63, 10);
        mbrEntry(disk, 1124 * 512, 1, 0, 0x05, 100, 100);   // points to itself
        const r = readVolumes(bufferSource(disk));
        ok('ebr loop detected', r.problems.some(p => p.code === 'MBR' && /loops/.test(p.message)), r.problems);
        ok('ebr loop keeps found logicals', r.volumes.filter(v => v.logical).length === 2, r.volumes.length);
        const d2 = Buffer.alloc(MiB);
        mbrEntry(d2, 0, 0, 0, 0xee, 1, 2047);
        const r2 = readVolumes(bufferSource(d2));
        ok('protective MBR without GPT noted', r2.scheme === 'MBR' && r2.problems.some(p => p.code === 'GPT'), r2.problems);
    }
    // whole-disk volumes and nothing at all
    {
        const r = readVolumes(bufferSource(f16.buf));
        ok('whole-disk FAT16', r.scheme === 'none' && r.volumes.length === 1 && r.volumes[0].fileSystem === 'FAT16' && r.volumes[0].lengthBytes === f16.buf.length, r);
        const bl = Buffer.alloc(2 * MiB); stubBitLocker(bl, 0);
        const rb = readVolumes(bufferSource(bl));
        ok('whole-disk BitLocker', rb.scheme === 'none' && rb.volumes[0].status === 'encrypted', rb.volumes);
        const rz = readVolumes(bufferSource(Buffer.alloc(2 * MiB)));
        ok('blank image: unknown', rz.scheme === 'unknown' && rz.volumes.length === 0 && rz.problems.some(p => p.code === 'NO_TABLE'), rz);
        ok('blank image: whole gap', rz.gaps.length === 1 && rz.gaps[0].lengthBytes === 2 * MiB);
        // BitLocker To Go: a FAT32 boot sector carrying the FVE signature
        const tg = Buffer.alloc(4096);
        tg[0] = 0xeb; tg.write('MSWIN4.1', 3, 'latin1'); tg.writeUInt16LE(512, 11); tg[13] = 8; tg.writeUInt16LE(32, 14); tg[16] = 2;
        tg.writeUInt32LE(1000000, 32); tg.writeUInt32LE(1000, 36); tg.write('-FVE-FS-', 0x1a0, 'latin1'); tg[510] = 0x55; tg[511] = 0xaa;
        const dt = detectFs(bufferSource(tg), 0);
        ok('BitLocker To Go', dt.fileSystem === 'FAT32' && dt.encrypted === 'BitLocker', dt);
        ok('fatKind rejects bad bps', fatKind(Buffer.concat([Buffer.from([0xeb]), Buffer.alloc(509), Buffer.from([0x55, 0xaa])])) === null);
        const ss = subSource(bufferSource(Buffer.from('0123456789')), 4, 100);
        ok('subSource clamps', ss.size === 6 && ss.read(2, 100).toString() === '6789' && ss.read(6, 1).length === 0);
    }

    // ─── FAT16 walk ─────────────────────────────────────────────────────
    const fs = new FatFs(bufferSource(f16.buf));
    const { ents, res, by } = await collect(fs);
    ok('fat16 kind', fs.info.fileSystem === 'FAT16' && fs.info.clusterCount === 5000 && fs.info.clusterSize === 512, fs.info);
    ok('fat16 serial', fs.info.serial === '1234-ABCD', fs.info.serial);
    ok('fat16 label from root folder', fs.info.label === 'TESTVOL' && fs.info.bootLabel === 'BOOTLABEL', fs.info);
    ok('fat16 time basis', fs.info.timeBasis === 'local-unknown');
    ok('fat16 root first', ents[0].isRoot && ents[0].key === 'f2' && ents[0].parentKey === null);
    const lbl = ents.find(e => e.kind === 'volume-label');
    ok('fat16 label entry listed', lbl && lbl.name === 'TESTVOL (Volume Label Entry)' && lbl.parentKey === 'f2' && !lbl.isDir && lbl.size === 0, lbl);
    ok('fat16 label entry has no content', lbl && lbl.contentReadable === 'none' && /not a file/.test(lbl.contentNote) && lbl.allocated && !('label' in lbl));
    ok('fat16 label entry number', lbl && /^\d+$/.test(lbl.entryRef) && lbl.key === 'f' + lbl.entryRef);
    ok('fat16 entry count', ents.length === 10, ents.map(e => e.name));
    const lf = by('Long File Name.txt');
    ok('long name', lf && lf.shortName === 'LONGFI~1.TXT' && lf.size === 600 && lf.allocated, lf);
    ok('TSK entry number', lf && lf.entryRef === '6' && lf.key === 'f6', lf && lf.entryRef);
    ok('long name parent root', lf && lf.parentKey === 'f2');
    ok('created time', lf.times.created.ms === Date.UTC(2024, 4, 6, 10, 30, 20) + 500, lf.times.created);
    ok('modified time', lf.times.modified.ms === Date.UTC(2024, 4, 6, 10, 30, 20));
    ok('accessed date only', lf.times.accessed.ms === Date.UTC(2024, 4, 6));
    ok('content all', lf.contentReadable === 'all');
    ok('read whole', fs.read(lf.loc, lf.size, true, 0, 600).equals(pattern(600)));
    ok('read across clusters', fs.read(lf.loc, lf.size, true, 500, 50).equals(pattern(600).subarray(500, 550)));
    ok('read past end clipped', fs.read(lf.loc, lf.size, true, 590, 100).length === 10);
    const docs = by('DOCS'), a = by('A.TXT');
    ok('folder', docs && docs.isDir && docs.allocated);
    ok('child of folder', a && a.parentKey === docs.key && fs.read(a.loc, a.size, true, 0, 10).toString() === 'helloworld');
    const del = by('Deleted Report.txt');
    ok('deleted long name', del && !del.allocated && del.shortName === '_ELETE~1.TXT', del && del.shortName);
    ok('deleted content unknown', del && del.contentReadable === 'unknown' && /clusters not in use by other files — may still have been overwritten/.test(del.contentNote) && !/not overwritten/.test(del.contentNote), del && del.contentNote);
    ok('deleted content readable', del && fs.read(del.loc, del.size, false, 0, 100).equals(pattern(100)));
    const reused = by('_EUSED.TXT');
    ok('deleted, clusters reused', reused && reused.contentReadable === 'none', reused);
    const old = by('_LDDIR');
    ok('deleted folder listed', old && old.isDir && !old.allocated);
    const inner = by('INNER.TXT');
    ok('entry in deleted folder', inner && inner.parentKey === old.key && !inner.allocated && inner.parentDeleted === true, inner);
    const brk = by('BROKEN.BIN');
    ok('broken chain partial', brk && brk.contentReadable === 'partial' && /free cluster/.test(brk.contentNote), brk && brk.contentNote);
    // FAT[10] → 11 (free): both clusters the table names are read, nothing past them
    ok('broken chain reads what exists', fs.read(brk.loc, brk.size, true, 0, 1500).length === 1024);
    ok('walk counts', res.entries === 9 && res.folders === 3, res);
    ok('parents before children', ents.every((e, i) => !e.parentKey || ents.slice(0, i).some(p => p.key === e.parentKey)));

    // ─── FAT16 orphan scan ──────────────────────────────────────────────
    const known = new Set(ents.map(e => e.entryRef));
    const orph = [];
    const or = await fs.scanOrphans(known, (e) => orph.push(e));
    ok('orphans found', orph.map(e => e.name).join(',') === 'LOSTDIR,CHILD.TXT,LOST.TXT', orph.map(e => e.name));
    ok('orphan counts', or.entries === 3 && or.topLevel === 2, or);
    const lost = orph[0], child = orph[1];
    ok('orphan top level', lost.parentKey === ORPHAN_KEY && orph[2].parentKey === ORPHAN_KEY);
    ok('orphan nested child', child.parentKey === lost.key);
    ok('orphans not allocated', orph.every(e => e.orphan && !e.allocated));
    ok('orphan content', child.contentReadable === 'unknown' && fs.read(child.loc, child.size, false, 0, 5).toString() === 'child');
    ok('orphan skips sector with bad first slot', !orph.some(e => e.name === 'HIDDEN.TXT'));
    ok('orphan skips known entries', !orph.some(e => e.name === 'INNER.TXT'));
    ok('orphans added to known', known.has(lost.entryRef));

    // ─── isDentry ───────────────────────────────────────────────────────
    {
        const t = (fsLike, edit) => { const b = Buffer.alloc(32); dent(b, 0, sn('FILE', 'TXT'), 0x20, 5, 100); if (edit) edit(b); return isDentry(b, 0, fsLike); };
        const f16l = { kind: 'FAT16', maxCluster: 5001, clusterCount: 5000, clusterSize: 512 };
        const f32l = { kind: 'FAT32', maxCluster: 70001, clusterCount: 70000, clusterSize: 4096 };
        ok('dentry valid', t(f16l));
        // TSK joins the high word on FAT16 too; 0x10000005 is past the volume and past the EOF range
        ok('dentry FAT16 high word counts', !t(f16l, b => b.writeUInt16LE(0x1000, 20)));
        // …while 0x00010005 falls inside TSK's masked EOF range (>= 0xfff8) and is accepted
        ok('dentry FAT16 masked EOF range', t(f16l, b => b.writeUInt16LE(1, 20)));
        ok('dentry FAT16 EOF start accepted', t(f16l, b => b.writeUInt16LE(0xfff8, 26)));
        ok('dentry FAT16 0xfff7 rejected', !t(f16l, b => b.writeUInt16LE(0xfff7, 26)));
        ok('dentry FAT32 EOF accepted', t(f32l, b => { b.writeUInt16LE(0x0fff, 20); b.writeUInt16LE(0xfff8, 26); }));
        ok('dentry FAT32 bad-cluster value rejected', !t(f32l, b => { b.writeUInt16LE(0x0fff, 20); b.writeUInt16LE(0xfff7, 26); }));
        ok('dentry FAT32 cluster in range', t(f32l, b => b.writeUInt16LE(1, 20)));
        ok('dentry nt byte', !t(f16l, b => { b[12] = 0x01; }));
        ok('dentry nt case bits ok', t(f16l, b => { b[12] = 0x18; }));
        ok('dentry attr high bits', !t(f16l, b => { b[11] = 0x40; }));
        ok('dentry label + folder', !t(f16l, b => { b[11] = 0x18; }));
        ok('dentry bad seconds', !t(f16l, b => b.writeUInt16LE((10 << 11) | 31, 22)));
        ok('dentry bad month', !t(f16l, b => b.writeUInt16LE((44 << 9) | (13 << 5) | 1, 24)));
        ok('dentry far-future year', !t(f16l, b => b.writeUInt16LE((120 << 9) | (1 << 5) | 1, 16)));
        ok('dentry tenths', !t(f16l, b => { b[13] = 201; }));
        ok('dentry size > volume', !t(f16l, b => b.writeUInt32LE(5000 * 512 + 1, 28)));
        ok('dentry size without cluster', !t(f16l, b => b.writeUInt16LE(0, 26)));
        ok('dentry bad name char', !t(f16l, b => { b[2] = 0x2a; }));
        ok('dentry embedded space', !t(f16l, b => b.write('FI LE   ', 0, 'latin1')));
        ok('dentry all zero', !isDentry(Buffer.alloc(32), 0, f16l));
        const l = Buffer.alloc(32); l[11] = 0x0f;
        l[0] = 0x41; ok('long-name slot ok', isDentry(l, 0, f16l));
        l[0] = 0xe5; ok('deleted long-name slot ok', isDentry(l, 0, f16l));
        l[0] = 0x50; ok('long-name bad sequence', !isDentry(l, 0, f16l));
    }
    ok('dosTime null date', dosTime(0, 0).ms === null);
    ok('dosTime invalid flagged', dosTime((44 << 9) | (13 << 5) | 1, 0).invalid === true);

    // ─── FAT32: root cluster chain + start cluster above 65535 ──────────
    {
        const f = buildFat('FAT32', 66000);
        const { buf, setFat, cOff, rootOff, EOF } = f;
        dent(buf, rootOff, sn('HIGH', 'BIN'), 0x20, 65600, 700);
        dent(buf, rootOff + 32, sn('SUB'), 0x10, 3, 0);
        setFat(65600, 65601); setFat(65601, EOF); setFat(3, EOF); setFat(4, EOF);
        pattern(1024).copy(buf, cOff(65600));
        dent(buf, cOff(3), '.          ', 0x10, 3, 0);
        dent(buf, cOff(3) + 32, '..         ', 0x10, 0, 0);
        dent(buf, cOff(3) + 64, sn('X', 'TXT'), 0x20, 4, 3, { nt: 0x18 });
        buf.write('xyz', cOff(4), 'latin1');
        const fs32 = new FatFs(bufferSource(buf));
        const c = await collect(fs32);
        ok('fat32 kind', fs32.info.fileSystem === 'FAT32' && fs32.info.rootCluster === 2, fs32.info);
        ok('fat32 label falls back to boot sector', fs32.info.label === 'BOOTLABEL');
        const hi = c.by('HIGH.BIN');
        ok('fat32 high cluster', hi && hi.loc.c === 65600 && hi.entryRef === '3', hi);
        ok('fat32 high cluster read', hi && fs32.read(hi.loc, hi.size, true, 0, 700).equals(pattern(700)));
        const x = c.by('x.txt');
        ok('fat32 lower-case flags', !!x && x.parentKey === c.by('SUB').key, c.ents.map(e => e.name));
        const o32 = [];
        const r32 = await fs32.scanOrphans(new Set(c.ents.map(e => e.entryRef)), (e) => o32.push(e));
        ok('fat32 empty free space: no orphans', o32.length === 0 && r32.clustersScanned > 65000, r32);
    }

    console.log(`${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
