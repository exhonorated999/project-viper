/**
 * Computer Parser — NTFS $I30 index-slack name recovery (synthetic image; no real evidence).
 * Run: node modules/computer-parser/__tests__/fs-ntfs-slack.test.js
 */
'use strict';
const { NtfsFs } = require('../fs-ntfs.js');
const { bufferSource } = require('../volumes.js');
const { img, CS, FT, T2, writeRec, resAttr, nonResAttr, si, fn } = require('./_ntfs-image');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('FAIL', msg); } }

const align8 = (n) => (n + 7) & ~7;
function fnKey(parent, pseq, name, ns, o) {
    o = o || {};
    const nb = Buffer.from(name, 'utf16le');
    const c = Buffer.alloc(0x42 + nb.length);
    c.writeUIntLE(parent, 0, 6); c.writeUInt16LE(pseq, 6);
    const t = o.noTime ? 0n : FT(o.iso || T2);
    for (let k = 0; k < 4; k++) c.writeBigUInt64LE(t, 8 + k * 8);
    c.writeBigUInt64LE(BigInt(o.size || 0), 0x28); c.writeBigUInt64LE(BigInt(o.size || 0), 0x30);
    c.writeUInt32LE(o.dir ? 0x10000000 : 0x20, 0x38);
    c[0x40] = name.length; c[0x41] = ns; nb.copy(c, 0x42);
    return c;
}
function ient(ref, seq, key, flags) {
    const len = key ? align8(16 + key.length) : 16;
    const e = Buffer.alloc(len);
    e.writeUIntLE(ref, 0, 6); e.writeUInt16LE(seq, 6); e.writeUInt16LE(len, 8); e.writeUInt16LE(key ? key.length : 0, 10); e[12] = flags || 0;
    if (key) key.copy(e, 16);
    return e;
}
const END = () => ient(0, 0, null, 2);
/** One 1024-byte INDX record: live entries, then raw slack bytes after the index length. */
function indx(vcn, live, slack) {
    const r = Buffer.alloc(CS);
    r.write('INDX', 0, 'latin1'); r.writeUInt16LE(0x28, 4); r.writeUInt16LE(3, 6); r.writeBigUInt64LE(BigInt(vcn), 0x10);
    const body = Buffer.concat(live), eo = 0x40;
    r.writeUInt32LE(eo - 0x18, 0x18); r.writeUInt32LE(eo - 0x18 + body.length, 0x1C); r.writeUInt32LE(CS - 0x18, 0x20);
    body.copy(r, eo);
    Buffer.concat(slack).copy(r, eo + body.length);
    if (eo + body.length + Buffer.concat(slack).length > CS) throw new Error('INDX too full');
    const usn = 9;
    r.writeUInt16LE(usn, 0x28);
    for (let s = 1; s <= 2; s++) { const pos = s * 512 - 2; r.copy(r, 0x28 + s * 2, pos, pos + 2); r.writeUInt16LE(usn, pos); }
    return r;
}

const im = Buffer.from(img);
// Docs (MFT 18, seq 1) gets a $I30 index: root (end entry only) + allocation at clusters 800-801, bitmap = node 0 in use.
const iroot = Buffer.alloc(48);
iroot.writeUInt32LE(0x30, 0); iroot.writeUInt32LE(1, 4); iroot.writeUInt32LE(CS, 8); iroot[12] = 1;
iroot.writeUInt32LE(16, 16); iroot.writeUInt32LE(32, 20); iroot.writeUInt32LE(32, 24); iroot[28] = 1;
END().copy(iroot, 32);
writeRec(18, { seq: 1, inUse: true, dir: true, attrs: [
    si(0x10), fn(5, 5, 'Docs', 3, true),
    resAttr(0x90, iroot, { name: '$I30', id: 6 }),
    nonResAttr(0xA0, [{ lcn: 800, len: 2 }], { name: '$I30', real: 2 * CS, id: 7 }),
    resAttr(0xB0, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]), { name: '$I30', id: 8 }),
] }, im);
const garbage = Buffer.alloc(32, 0x5a);
const node0 = indx(0,
    [ient(19, 1, fnKey(18, 1, 'comp.txt', 3)), ient(45, 1, fnKey(18, 1, 'live-only.txt', 1)), END()],
    [
        ient(19, 1, fnKey(18, 1, 'comp.txt', 3)),                     // stale copy of a live entry -> skipped
        ient(20, 2, fnKey(18, 1, 'gone.dat', 3)),                     // MFT 20 (deleted, seq 3) still names it -> skipped
        ient(40, 1, fnKey(18, 1, 'old report.docx', 1, { size: 4321 })), // recovered, Win32 name
        ient(40, 1, fnKey(18, 1, 'OLDREP~1.DOC', 2, { size: 4321 })),   // its DOS name -> shortName
        ient(42, 1, fnKey(18, 2, 'wrongseq.txt', 1)),                 // parent sequence does not match -> skipped
        garbage,
        ient(43, 1, fnKey(18, 1, 'notime.txt', 1, { noTime: true })), // implausible times -> skipped
    ]);
const node1 = indx(1, [END()], [
    ient(19, 1, fnKey(18, 1, 'renamed-before.txt', 1, { size: 99 })), // MFT 19 now named comp.txt -> recovered
    ient(41, 1, fnKey(18, 1, 'OldFolder', 1, { dir: true })),         // freed node: a folder name
    ient(5000, 1, fnKey(18, 1, 'farref.txt', 1)),                     // MFT ref past the end of the MFT -> skipped
    ient(44, 0, fnKey(18, 1, 'seqzero.txt', 1)),                      // sequence 0 -> skipped
]);
node0.copy(im, 800 * CS); node1.copy(im, 801 * CS);

(async () => {
    const nt = new NtfsFs(bufferSource(im));
    const all = [];
    const res = await nt.walk((e) => all.push(e));
    const sl = all.filter(e => e.kind === 'index-slack');
    const names = sl.map(e => e.name).sort();
    ok(JSON.stringify(names) === JSON.stringify(['OldFolder', 'old report.docx', 'renamed-before.txt']), 'recovered names: ' + names.join(','));
    ok(res.slack === 3, 'walk reports slack count');
    ok(all.length === 24 + 3, 'other entries unchanged (' + all.length + ')');
    const rep = sl.find(e => e.name === 'old report.docx');
    ok(rep && rep.shortName === 'OLDREP~1.DOC', 'DOS name kept as shortName');
    ok(rep && rep.parentKey === 'n18' && rep.entryRef === '40' && rep.seq === 1, 'parent + MFT ref');
    ok(rep && rep.size === 4321 && !rep.isDir && rep.allocated === false, 'size from index key; not allocated');
    ok(rep && rep.loc === null && rep.contentReadable === 'none' && /\$I30/.test(rep.contentNote), 'no content, explained');
    ok(rep && rep.fnTimes.created.ms === Date.parse(T2) && Object.keys(rep.times).length === 0, 'only $FILE_NAME times');
    ok(rep && !/not overwritten/i.test(rep.contentNote), 'no "not overwritten" wording');
    const of = sl.find(e => e.name === 'OldFolder');
    ok(of && of.isDir && of.size === 0, 'folder name from freed index record');
    const rb = sl.find(e => e.name === 'renamed-before.txt');
    ok(rb && rb.entryRef === '19' && rb.size === 99, 'earlier name of a live file');
    ok(!all.some(e => e.name === 'live-only.txt'), 'live index entries are not emitted as slack');
    ok(new Set(all.map(e => e.key)).size === all.length, 'keys unique');
    ok(all.filter(e => e.name === 'gone.dat').length === 1, 'deleted MFT name not duplicated');
    const nos = [];
    await nt.walk((e) => nos.push(e), { indexSlack: false });
    ok(!nos.some(e => e.kind === 'index-slack') && nos.length === 24, 'indexSlack:false skips the search');
    const ticks = [];
    await nt.walk(() => {}, { tick: (d, t) => { ticks.push([d, t]); } });
    ok(ticks.length && ticks[ticks.length - 1][0] === ticks[ticks.length - 1][1], 'progress ends at 100%');
    ok(ticks.every((x, k) => !k || x[0] >= ticks[k - 1][0]), 'progress never goes back');
    // A broken index record (bad fix-up) is skipped, not fatal.
    const bad = Buffer.from(im); bad.writeUInt16LE(0x0bad, 800 * CS + 510);
    const b2 = [];
    const r2 = await new NtfsFs(bufferSource(bad)).walk((e) => b2.push(e));
    ok(b2.filter(e => e.kind === 'index-slack').length === 2, 'bad node skipped, freed node still read');
    ok(r2.entries === b2.length, 'entry count');

    console.log(`fs-ntfs-slack: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crash', e && e.stack); process.exit(1); });
