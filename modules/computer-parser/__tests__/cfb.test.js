/**
 * Computer Parser — OLE compound file (MS-CFB) reader tests (synthetic data only).
 *   node modules/computer-parser/__tests__/cfb.test.js
 */
'use strict';
const C = require('../cfb');
const B = require('./_jumplist');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function throwsBad(fn, msg, re) {
    try { fn(); ok(false, msg + ' (did not throw)'); }
    catch (e) { ok(e.code === 'BAD_CFB' && (!re || re.test(e.message)), msg, [e.code, e.message]); }
}
const fill = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xFF; return b; };
const T = { c: Date.UTC(2025, 8, 1, 9, 0, 0), m: Date.UTC(2025, 10, 3, 14, 30, 0) };

for (const major of [3, 4]) {
    const small = fill(300, 1), small2 = fill(64, 2), big = fill(9000, 3), empty = Buffer.alloc(0);
    const buf = B.buildCfb([
        { name: 'DestList', data: small }, { name: '1', data: small2 }, { name: 'a', data: big }, { name: 'Empty', data: empty },
    ], { major, created: T.c, modified: T.m });
    const c = C.openCfb(buf);
    const tag = 'v' + major;
    ok(c.header.major === major && c.header.sectorSize === (major === 4 ? 4096 : 512), tag + ': header', c.header);
    ok(c.problems.length === 0, tag + ': no problems', c.problems);
    ok(c.streams().map((s) => s.name).join(',') === 'DestList,1,a,Empty', tag + ': stream names in tree order', c.streams().map((s) => s.name));
    ok(c.entries.every((e) => e.path === e.name), tag + ': root-level paths');
    ok(c.find('destlist') && c.find('DESTLIST').name === 'DestList', tag + ': find ignores letter case');
    ok(c.find('missing') === null, tag + ': find → null');
    ok(c.read(c.find('DestList')).equals(small), tag + ': mini stream read (300 bytes, 5 mini sectors)');
    ok(c.read(c.find('1')).equals(small2), tag + ': mini stream read (exactly one mini sector)');
    ok(c.read(c.find('a')).equals(big), tag + ': regular sector chain read (9000 bytes)');
    ok(c.read(c.find('Empty')).length === 0, tag + ': empty stream');
    const e1 = c.find('a');
    ok(e1.created && e1.created.ms === T.c && e1.modified && e1.modified.ms === T.m, tag + ': directory entry times', [e1.created, e1.modified]);
    throwsBad(() => c.read(e1, 1000), tag + ': read cap enforced', /over the 1000 byte limit/);
    throwsBad(() => c.read({ type: 1 }), tag + ': read of a storage refused', /Not a stream/);
}

// ─── header checks ───
const good = B.buildCfb([{ name: 'DestList', data: fill(100, 4) }]);
throwsBad(() => C.openCfb(Buffer.alloc(100)), 'too short', /Too short/);
throwsBad(() => C.openCfb(null), 'not a buffer', /Too short/);
{ const b = Buffer.from(good); b[0] = 0; throwsBad(() => C.openCfb(b), 'bad signature', /signature/); }
{ const b = Buffer.from(good); b.writeUInt16LE(5, 0x1A); throwsBad(() => C.openCfb(b), 'bad major version', /version 5/); }
{ const b = Buffer.from(good); b.writeUInt16LE(12, 0x1E); throwsBad(() => C.openCfb(b), 'v3 with a 4096-byte sector shift', /sector shift 12/); }
{ const b = Buffer.from(good); b.writeUInt16LE(7, 0x20); throwsBad(() => C.openCfb(b), 'bad mini sector shift', /Mini sector shift 7/); }
{ const b = Buffer.from(good); b.writeUInt32LE(8192, 0x38); throwsBad(() => C.openCfb(b), 'bad mini stream cutoff'); }

// ─── directory sibling loop: reported, the rest is still read ───
{
    const b = B.buildCfb([{ name: 'DestList', data: fill(70, 5) }, { name: '1', data: fill(80, 6) }, { name: '2', data: fill(90, 7) }], { dirLoop: true });
    const c = C.openCfb(b);
    ok(c.problems.some((p) => /reached twice/.test(p)), 'dir loop: problem reported', c.problems);
    ok(c.streams().length === 3 && c.read(c.find('2')).length === 90, 'dir loop: all three streams still read');
}

// ─── a stream not linked from the tree ───
{
    const b = B.buildCfb([{ name: 'DestList', data: fill(70, 5) }, { name: '1', data: fill(80, 6) }, { name: '2', data: fill(90, 7) }]);
    const L = b.layout;
    b.writeUInt32LE(C.NOSTREAM, (L.dirStart + 1) * L.ss + 2 * 128 + 0x48);   // entry "1" loses its right sibling ("2")
    const c = C.openCfb(b);
    ok(c.streams().map((s) => s.name).join(',') === 'DestList,1', 'unlinked: only linked streams listed', c.streams().map((s) => s.name));
    ok(c.problems.some((p) => /1 stream entry is not linked/.test(p)), 'unlinked: counted in problems', c.problems);
    ok(c.find('2') === null, 'unlinked: not findable');
}

// ─── FAT chain loop and out-of-range sector on a regular stream ───
{
    const b = B.buildCfb([{ name: 'a', data: fill(5000, 8) }]);
    const L = b.layout, s0 = L.ents[0].start;
    const fatAt = (i) => (L.fatStart + 1) * L.ss + i * 4;
    const loop = Buffer.from(b); loop.writeUInt32LE(s0, fatAt(s0 + 1));
    const c1 = C.openCfb(loop);
    throwsBad(() => c1.read(c1.find('a')), 'FAT chain loop refused');
    const far = Buffer.from(b); far.writeUInt32LE(900000, fatAt(s0 + 1));
    const c2 = C.openCfb(far);
    throwsBad(() => c2.read(c2.find('a')), 'FAT chain pointing past the file refused');
}

// ─── truncated file: open fails or read fails, never a silent short read ───
{
    const b = B.buildCfb([{ name: 'a', data: fill(6000, 9) }, { name: 'DestList', data: fill(100, 10) }]);
    const cut = b.subarray(0, (b.layout.ents[0].start + 1) * b.layout.ss + 1024);
    let threw = false, short = false;
    try { const c = C.openCfb(cut); try { short = c.read(c.find('a')).length !== 6000; } catch (e) { threw = e.code === 'BAD_CFB'; } }
    catch (e) { threw = e.code === 'BAD_CFB'; }
    ok(threw && !short, 'truncated: BAD_CFB, no silent short read', { threw, short });
}

// ─── mini stream size larger than the mini FAT chain ───
{
    const b = B.buildCfb([{ name: 'DestList', data: fill(100, 11) }]);
    const L = b.layout;
    b.writeUInt32LE(200, (L.dirStart + 1) * L.ss + 1 * 128 + 0x78);   // claims 200 bytes, chain holds 128
    const c = C.openCfb(b);
    throwsBad(() => c.read(c.find('DestList')), 'mini chain shorter than the stream size refused');
}

console.log(`cfb: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
