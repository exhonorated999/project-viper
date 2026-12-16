/**
 * Computer Parser — Jump List reader tests (synthetic data only).
 *   node modules/computer-parser/__tests__/jumplist.test.js
 */
'use strict';
const J = require('../jumplist');
const B = require('./_jumplist');
const { buildLnk } = require('./_lnk');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
function uuidFor(ms, node) {
    const t = BigInt(ms + 12219292800000) * 10000n;
    const hex = t.toString(16).padStart(15, '0');
    return `${hex.slice(7)}-${hex.slice(3, 7)}-1${hex.slice(0, 3)}-8123-${node}`;
}
const lnk = (p) => buildLnk({ linkInfo: { localBasePath: p, serial: 0x1234ABCD, label: 'EXAMPLEVOL', driveType: 3, unicode: true }, modified: Date.UTC(2025, 9, 1) });
const P1 = 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx';
const P2 = 'C:\\Users\\ExampleUser\\Pictures\\Example Photo.jpg';
const P3 = 'D:\\Example Folder\\Example Notes.txt';
const T1 = Date.UTC(2025, 10, 4, 13, 15, 0), T2 = Date.UTC(2025, 10, 2, 9, 5, 0), T3 = Date.UTC(2025, 9, 20, 22, 40, 0);
const BIRTH = Date.UTC(2025, 9, 1, 7, 59, 0);
const VOL = 'e0000000-0000-4000-8000-0000000000e1', FID = uuidFor(BIRTH, '0200005e00aa');
const extraBlock = (n) => { const b = Buffer.alloc(n, 0xAA); b.writeUInt32LE(1, 0); return b; };

// ─── appIdOf ───
ok(J.appIdOf('5F7B5F1E01B83767.automaticDestinations-ms') === '5f7b5f1e01b83767', 'appIdOf automatic (lower-cased)');
ok(J.appIdOf('9b9cdc69c1c24e2b.customDestinations-ms') === '9b9cdc69c1c24e2b', 'appIdOf custom');
ok(J.appIdOf('example.automaticDestinations-ms') === null && J.appIdOf(null) === null, 'appIdOf rejects other names');

// ─── version 4, three entries, all with streams ───
const E4 = [
    { entryNumber: 3, path: P3, lastUsed: T1, pin: 0, count: 7, host: 'example-pc', volumeId: VOL, fileId: FID },
    { entryNumber: 2, path: P2, lastUsed: T2, count: 2, host: 'example-pc' },
    { entryNumber: 1, path: P1, lastUsed: T3, count: 1, host: 'example-pc' },
];
{
    const buf = B.buildAutomatic({ version: 4, entries: E4, streams: { 1: lnk(P1), 2: lnk(P2), 3: lnk(P3) } });
    const a = J.parseAutomatic(buf);
    ok(a.problems.length === 0, 'v4: no problems', a.problems);
    ok(a.destList.version === 4 && a.destList.layout === 3 && a.destList.count === 3 && a.destList.pinned === 1 && a.destList.lastEntry === 3, 'v4: header', a.destList);
    const d = a.destList.entries;
    ok(d.length === 3 && d.map((e) => e.entryNumber).join() === '3,2,1', 'v4: entry order as stored', d.map((e) => e.entryNumber));
    ok(d[0].path === P3 && d[0].lastUsed.ms === T1 && d[0].pin === 0 && d[0].count === 7 && d[0].host === 'example-pc', 'v4: entry 1 fields', d[0]);
    ok(d[1].pin === -1 && d[1].lastUsed.ms === T2, 'v4: entry 2 not pinned');
    ok(d[0].volumeId === VOL && d[0].fileId === FID && d[0].birthFileId === FID, 'v4: ids', [d[0].volumeId, d[0].fileId]);
    ok(d[0].fileUuid && d[0].fileUuid.ms === BIRTH && d[0].fileUuid.node === '02:00:00:5E:00:AA', 'v4: file id time/node (UUID v1)', d[0].fileUuid);
    ok(d[0].offset === 32 && d[1].offset === d[0].end && d[0].pathOffset === 32 + 130, 'v4: offsets');
    ok(d.every((e) => e.extra === null), 'v4: no extra data');
    ok(a.items.length === 3 && a.items.every((it) => it.stream && it.entry && it.lnk && !it.problem), 'v4: one item per entry, each with its shortcut');
    ok(a.items[0].stream.name === '3' && a.items[0].lnk.target.path === P3, 'v4: entry 3 → stream "3"', a.items[0].lnk.target);
    ok(a.otherStreams.length === 0 && a.notes.length === 0, 'v4: no notes', a.notes);
}

// ─── version 1 (Windows 7 layout) ───
{
    const buf = B.buildAutomatic({ version: 1, entries: E4.slice(0, 2), streams: { 3: lnk(P3), 2: lnk(P2) } });
    const a = J.parseAutomatic(buf);
    ok(a.problems.length === 0 && a.destList.layout === 1, 'v1: read with the old layout', a.problems);
    ok(a.destList.entries[0].path === P3 && a.destList.entries[1].path === P2 && a.destList.entries[0].count === null, 'v1: paths, no count field', a.destList.entries.map((e) => e.path));
    ok(a.destList.entries[0].pathOffset === 32 + 114, 'v1: path at entry+114');
}

// ─── version 6: extra data after the path, next entry found by checks ───
{
    const ents = [
        Object.assign({}, E4[0], { extra: extraBlock(60) }),
        Object.assign({}, E4[1], { lastUsed: 0, extra: extraBlock(24) }),   // zero last-used time (seen on real files)
        Object.assign({}, E4[2], { extra: extraBlock(36) }),                // last entry: extra runs to the end
    ];
    const dl = B.destListBuf({ version: 6, entries: ents });
    const r = J.parseDestList(dl, { streams: new Set([1, 2, 3]) });
    ok(r.problems.length === 0, 'v6: no problems', r.problems);
    ok(r.entries.length === 3 && r.entries.map((e) => e.path).join('|') === [P3, P2, P1].join('|'), 'v6: all three entries read', r.entries.map((e) => e.path));
    ok(r.entries[0].extra && r.entries[0].extra.size === 60 && r.entries[0].extra.first === 1 && r.entries[0].extra.offset === r.entries[0].pathOffset + P3.length * 2, 'v6: extra block of entry 1', r.entries[0].extra);
    ok(r.entries[1].lastUsed.ms === null && r.entries[1].lastUsed.raw === '0x0000000000000000', 'v6: zero time kept as stored, no ms', r.entries[1].lastUsed);
    ok(r.entries[2].extra && r.entries[2].extra.size === 36 && r.entries[2].end === dl.length, 'v6: last entry extra runs to the end', r.entries[2].extra);
    ok(r.notes.some((n) => /newer than the versions publicly documented/.test(n)), 'v6: newer-version note', r.notes);
    ok(r.notes.some((n) => /3 DestList entries have more data after the path/.test(n)), 'v6: extra-data note', r.notes);
}

// ─── version 6: next entry cannot be found → partial, reported ───
{
    const dl = B.destListBuf({ version: 6, entries: [Object.assign({}, E4[0], { extra: extraBlock(400) })], count: 2 });
    const r = J.parseDestList(dl, { streams: new Set([1, 2, 3]) });
    ok(r.entries.length === 1, 'lost: first entry kept');
    ok(r.problems.length === 1 && /could not find where the next entry starts/.test(r.problems[0]), 'lost: reported', r.problems);
    const a = J.parseAutomatic(B.buildAutomatic({ destList: dl, streams: { 3: lnk(P3), 2: lnk(P2) } }));
    ok(a.items.length === 2 && a.items[1].entry === null && a.items[1].stream.name === '2', 'lost: unmatched stream still listed', a.items.map((i) => [i.stream && i.stream.name, !!i.entry]));
}

// ─── header count larger than entries present ───
{
    const dl = B.destListBuf({ version: 4, entries: E4.slice(0, 1), count: 3 });
    const r = J.parseDestList(dl);
    ok(r.entries.length === 1 && r.problems.some((p) => /runs past the end|3 entries; 1 were read/.test(p)), 'count mismatch reported', r.problems);
}

// ─── unsupported / short / empty ───
{
    const dl = B.destListBuf({ version: 65, entries: E4.slice(0, 1) });
    const r = J.parseDestList(dl);
    ok(r.entries.length === 0 && /version 65 is not one VIPER reads/.test(r.problems[0]), 'version 65 refused', r.problems);
    let code = null; try { J.parseDestList(Buffer.alloc(10)); } catch (e) { code = e.code; }
    ok(code === 'BAD_JUMPLIST', 'short DestList throws BAD_JUMPLIST');
    const e = J.parseDestList(Buffer.alloc(0));
    ok(e.empty === true && e.entries.length === 0 && e.problems.length === 0, 'zero-byte DestList = empty jump list');
    const a = J.parseAutomatic(B.buildAutomatic({ destList: Buffer.alloc(0), streams: {} }));
    ok(a.problems.length === 0 && a.items.length === 0, 'automatic with empty DestList: nothing, no problems', a.problems);
}

// ─── no DestList, a non-hex stream, a duplicate number, a path stream in a storage-less file ───
{
    const a = J.parseAutomatic(B.buildAutomatic({ noDestList: true, streams: { 1: lnk(P1), 'DestListPropertyStore': Buffer.from('example'), '01': lnk(P2) } }));
    ok(a.problems.length === 0, 'no DestList: not a problem', a.problems);
    ok(a.notes.some((n) => /no DestList stream/.test(n)), 'no DestList: note', a.notes);
    ok(a.items.length === 1 && a.items[0].entry === null && a.items[0].lnk.target.path === P1, 'no DestList: stream "1" listed without entry', a.items.length);
    ok(a.otherStreams.includes('DestListPropertyStore') && a.otherStreams.includes('01'), 'non-hex and duplicate streams not read as shortcuts', a.otherStreams);
    ok(a.notes.some((n) => /Streams VIPER does not read: .*DestListPropertyStore/.test(n)), 'other streams named in a note', a.notes);
}

// ─── DestList entry with no stream; broken shortcut stream ───
{
    const a = J.parseAutomatic(B.buildAutomatic({ version: 4, entries: E4.slice(0, 2), streams: { 3: Buffer.from('not a shortcut, example bytes'), 7: lnk(P1) } }));
    ok(a.items.length === 3, 'mixed: 2 entries + 1 leftover stream', a.items.length);
    ok(a.items[0].problem && a.items[0].lnk === null && a.items[0].entry.path === P3, 'mixed: broken shortcut kept with its problem', a.items[0].problem);
    ok(a.items[1].stream === null && a.items[1].entry.path === P2, 'mixed: entry without stream');
    ok(a.items[2].entry === null && a.items[2].stream.name === '7', 'mixed: leftover stream 7');
}

// ─── v6 where few entries point at streams → layout warning ───
{
    const a = J.parseAutomatic(B.buildAutomatic({ version: 6, entries: E4, streams: { 9: lnk(P1) } }));
    ok(a.problems.some((p) => /Only 0 of 3 DestList entries point at a shortcut stream/.test(p)), 'v6 mismatch warning', a.problems);
}

// ─── not a compound file ───
{
    let code = null; try { J.parseAutomatic(Buffer.alloc(600)); } catch (e) { code = e.code; }
    ok(code === 'BAD_CFB', 'automatic: not a compound file → BAD_CFB', code);
}

// ─── custom destinations ───
{
    const l1 = lnk(P1), l2 = lnk(P2), l3 = lnk(P3);
    const c = J.parseCustom(B.buildCustom([[l1, l2], [l3]]));
    ok(c.version === 2 && c.problems.length === 0 && c.footer != null, 'custom: header and footer', c.problems);
    ok(c.items.length === 3 && c.items.map((i) => i.lnk && i.lnk.target.path).join('|') === [P1, P2, P3].join('|'), 'custom: three shortcuts in order', c.items.map((i) => i.problem));
    ok(c.items[0].lnkBuf.equals(l1) && c.items[1].lnkBuf.equals(l2) && c.items[2].lnkBuf.equals(l3), 'custom: shortcut bytes cut at the shortcut end');
    ok(c.items[0].offset > 12 && c.items[1].offset === c.items[0].offset + l1.length + 16, 'custom: offsets (16-byte CLSID before each shortcut)', c.items.map((i) => i.offset));
    const nf = J.parseCustom(B.buildCustom([[l1]], { noFooter: true }));
    ok(nf.items.length === 1 && nf.footer === null && nf.problems.some((p) => /does not end with the custom destinations footer/.test(p)), 'custom: missing footer reported, shortcut still read', nf.problems);
    const none = J.parseCustom(B.buildCustom([[]]));
    ok(none.items.length === 0 && none.problems.some((p) => /No shortcut was found/.test(p)), 'custom: no shortcuts reported', none.problems);
    let code = null; try { J.parseCustom(Buffer.alloc(4)); } catch (e) { code = e.code; }
    ok(code === 'BAD_JUMPLIST', 'custom: too short throws');
    const cut = B.buildCustom([[l1, l2]]);
    const cc = J.parseCustom(cut.subarray(0, cut.length - 4 - 20));
    ok(cc.items.length === 2 && cc.items[0].lnk && cc.problems.length >= 1, 'custom: cut short → first shortcut read, problem reported', cc.problems);
}

console.log(`jumplist: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
