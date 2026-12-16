/**
 * Computer Parser — LNK (MS-SHLLINK) reader tests (synthetic data only).
 *   node modules/computer-parser/__tests__/lnk.test.js
 */
'use strict';
const L = require('../lnk');
const B = require('./_lnk');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
/** A version-1 UUID for a time and node (as Windows link tracking writes). */
function uuidFor(ms, node) {
    const t = BigInt(ms + 12219292800000) * 10000n;
    const hex = t.toString(16).padStart(15, '0');
    return `${hex.slice(7)}-${hex.slice(3, 7)}-1${hex.slice(0, 3)}-8123-${node}`;
}

const T = { c: Date.UTC(2025, 9, 1, 8, 0, 0), a: Date.UTC(2025, 11, 2, 18, 5, 0), m: Date.UTC(2025, 11, 2, 18, 0, 0), birth: Date.UTC(2025, 9, 1, 7, 59, 0) };
const FILE_ID = uuidFor(T.birth, '0200005e00aa');

// ─── a full Unicode shortcut: ID list + LinkInfo + strings + tracker + known folder ───
const full = B.buildLnk({
    created: T.c, accessed: T.a, modified: T.m, size: 18432, attrs: 0x21,
    idList: [B.rootItem(B.MY_PC), B.volumeItem('C:\\'), B.fileItem('Users', 'Users'), B.fileItem('EXAMPL~1', 'ExampleUser'), B.fileItem('DOCUME~1', 'Documents'), B.fileItem('EXAMPL~1.DOC', 'Example Report.docx')],
    linkInfo: { localBasePath: 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx', serial: 0x1234ABCD, label: 'EXAMPLEVOL', driveType: 3, unicode: true },
    name: 'Example description', relativePath: '..\\..\\..\\Documents\\Example Report.docx', workingDir: 'C:\\Users\\ExampleUser\\Documents',
    arguments: '/example', iconLocation: '%SystemRoot%\\example.ico',
    tracker: { machineId: 'win-example01', volumeId: 'e0000000-0000-4000-8000-0000000000e1', fileId: FILE_ID },
    knownFolder: 'fdd39ad0-238f-46af-adb4-6c85480369c7',
});
const f = L.parseLnk(full);
ok(f.problems.length === 0, 'full: no problems', f.problems);
ok(f.unicode === true, 'full: unicode flag');
ok(f.flagNames.includes('HasLinkTargetIDList') && f.flagNames.includes('HasLinkInfo') && f.flagNames.includes('HasArguments'), 'full: flag names', f.flagNames);
ok(f.attributeNames.join(',') === 'read-only,archive', 'full: attribute names', f.attributeNames);
ok(f.created && f.created.ms === T.c && f.modified.ms === T.m && f.accessed.ms === T.a, 'full: target FILETIMEs', [f.created, f.modified]);
ok(f.fileSize === 18432, 'full: size');
ok(f.idList && f.idList.path === 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx' && f.idList.anchored && !f.idList.partial, 'full: ID list path (This PC root not shown)', f.idList && f.idList.path);
ok(f.idList.items[0].kind === 'root' && f.idList.items[0].name === 'This PC' && f.idList.items[1].kind === 'volume', 'full: item kinds');
ok(f.linkInfo && f.linkInfo.volume.serial === '1234-ABCD' && f.linkInfo.volume.serialRaw === 0x1234ABCD, 'full: volume serial', f.linkInfo && f.linkInfo.volume);
ok(f.linkInfo.volume.label === 'EXAMPLEVOL' && f.linkInfo.volume.driveTypeName === 'Fixed', 'full: label + drive type');
ok(full.readUInt32LE(f.linkInfo.volume.serialOffset) === 0x1234ABCD, 'full: serial offset points at the bytes');
ok(f.linkInfo.localBaseUnicode === true && f.linkInfo.localBasePath === 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx', 'full: unicode local base path');
ok(f.target && f.target.path === 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx' && /LinkInfo local base path/.test(f.target.from), 'full: target from LinkInfo', f.target);
ok(full.toString('utf16le', f.target.offset, f.target.offset + 4) === 'C:', 'full: target offset points at the text');
ok(f.strings.name === 'Example description' && f.strings.arguments === '/example' && f.strings.workingDir === 'C:\\Users\\ExampleUser\\Documents', 'full: strings', f.strings);
ok(f.strings.relativePath === '..\\..\\..\\Documents\\Example Report.docx' && f.strings.iconLocation === '%SystemRoot%\\example.ico', 'full: relative + icon');
ok(full.readUInt16LE(f.off.arguments) === 8, 'full: string offset = count field');
ok(f.extra.tracker && f.extra.tracker.machineId === 'win-example01', 'full: tracker machine id', f.extra.tracker);
ok(f.extra.tracker.fileId === FILE_ID && f.extra.tracker.volumeId === 'e0000000-0000-4000-8000-0000000000e1', 'full: tracker ids', f.extra.tracker);
ok(f.extra.tracker.fileUuid && f.extra.tracker.fileUuid.ms === T.birth && f.extra.tracker.fileUuid.node === '02:00:00:5E:00:AA', 'full: UUID v1 time + node', f.extra.tracker.fileUuid);
ok(f.extra.knownFolder && f.extra.knownFolder.guid === 'fdd39ad0-238f-46af-adb4-6c85480369c7', 'full: known folder', f.extra.knownFolder);
ok(f.extra.blocks.map((b) => b.name).join('|') === 'Distributed link tracker|Known folder', 'full: block names', f.extra.blocks);
ok(f.showName === 'Normal window', 'full: show command');

// ─── ANSI shortcut, LinkInfo with common path suffix ───
const ansi = L.parseLnk(B.buildLnk({ unicode: false, modified: T.m, linkInfo: { localBasePath: 'E:\\', commonPathSuffix: 'Example Folder\\a.txt', serial: 0xBEEF0001, driveType: 2, label: 'EXUSB' }, workingDir: 'E:\\Example Folder' }));
ok(ansi.problems.length === 0 && ansi.unicode === false, 'ansi: read', ansi.problems);
ok(ansi.target.path === 'E:\\Example Folder\\a.txt' && /common path suffix/.test(ansi.target.from), 'ansi: base + suffix (no double backslash)', ansi.target);
ok(ansi.linkInfo.volume.driveTypeName === 'Removable' && ansi.linkInfo.volume.serial === 'BEEF-0001', 'ansi: removable + serial');
ok(ansi.strings.workingDir === 'E:\\Example Folder', 'ansi: latin1 string');
const ansi2 = L.parseLnk(B.buildLnk({ unicode: false, linkInfo: { localBasePath: 'C:\\Example', commonPathSuffix: 'b.txt', serial: 1 } }));
ok(ansi2.target.path === 'C:\\Example\\b.txt', 'ansi: separator added', ansi2.target);

// ─── network share ───
const net = L.parseLnk(B.buildLnk({ linkInfo: { net: { netName: '\\\\EXAMPLESRV\\share', deviceName: 'Z:' }, commonPathSuffix: 'docs\\plan.txt' } }));
ok(net.linkInfo.net && net.linkInfo.net.netName === '\\\\EXAMPLESRV\\share' && net.linkInfo.net.deviceName === 'Z:', 'net: share + drive', net.linkInfo.net);
ok(net.target.path === '\\\\EXAMPLESRV\\share\\docs\\plan.txt' && /network share/.test(net.target.from), 'net: target', net.target);
ok(net.linkInfo.volume === null, 'net: no volume');

// ─── ID list only (no LinkInfo) ───
const idOnly = L.parseLnk(B.buildLnk({ idList: [B.rootItem(B.MY_PC), B.volumeItem('D:\\'), B.fileItem('EXAMPL~1', 'Example Folder')] }));
ok(idOnly.target.path === 'D:\\Example Folder' && /ID list/.test(idOnly.target.from), 'idlist: target', idOnly.target);
const lib = L.parseLnk(B.buildLnk({ idList: [B.rootItem('031e4825-7b94-4dc3-b131-e946b44c8dd5'), B.fileItem('X', 'Documents')] }));
ok(lib.idList.path === '[Libraries]\\Documents' && !lib.idList.anchored, 'idlist: root folder in brackets', lib.idList.path);
const unk = L.parseLnk(B.buildLnk({ idList: [B.volumeItem('C:\\'), Buffer.from([5, 0, 0x77, 1, 2])] }));
ok(unk.idList.partial && /\[item 0x77\]/.test(unk.idList.path) && /partly read/.test(unk.target.from), 'idlist: unknown item marked', unk.target);
const netId = L.parseLnk(B.buildLnk({ idList: [B.netItem('\\\\EXAMPLESRV\\share'), B.fileItem('A', 'a.txt')] }));
ok(netId.idList.path === '\\\\EXAMPLESRV\\share\\a.txt', 'idlist: network item', netId.idList.path);

// ─── environment block only ───
const env = L.parseLnk(B.buildLnk({ env: '%windir%\\example.exe' }));
ok(env.target && env.target.path === '%windir%\\example.exe' && /not expanded/.test(env.target.from), 'env: target', env.target);
ok(env.extra.envTarget.text === '%windir%\\example.exe', 'env: unicode part read');

// ─── damaged / not a shortcut ───
let threw = null;
try { L.parseLnk(Buffer.from('not a shortcut at all, just text that is long enough to pass the size check ok')); } catch (x) { threw = x; }
ok(threw && threw.code === 'BAD_LNK', 'bad: wrong header', threw && threw.message);
threw = null;
try { L.parseLnk(Buffer.alloc(20)); } catch (x) { threw = x; }
ok(threw && threw.code === 'BAD_LNK', 'bad: too short');
const cut = L.parseLnk(B.buildLnk({ created: T.c, modified: T.m, linkInfo: { localBasePath: 'C:\\Example\\cut.txt', serial: 7 }, name: 'cut', truncate: 100 }));
ok(cut.problems.length === 1 && /LinkInfo/.test(cut.problems[0]) && cut.target === null && cut.modified.ms === T.m, 'cut: header kept, problem stated', cut.problems);
const cut2Buf = B.buildLnk({ linkInfo: { localBasePath: 'C:\\Example\\x.txt', serial: 7 }, name: 'a description that gets cut' });
const cut2 = L.parseLnk(cut2Buf.subarray(0, cut2Buf.length - 20));
ok(cut2.target && cut2.target.path === 'C:\\Example\\x.txt' && cut2.problems.some((p) => /name text/.test(p)), 'cut2: target kept, string problem stated', cut2.problems);
const badBlock = Buffer.concat([B.buildLnk({ name: 'x' }).subarray(0, -4), Buffer.from([0x40, 0, 0, 0, 3, 0, 0, 0xA0])]);
const bb = L.parseLnk(badBlock);
ok(bb.problems.some((p) => /extra data block/.test(p)), 'bad block: stated', bb.problems);
const zeroTimes = L.parseLnk(B.buildLnk({ name: 'x' }));
ok(!zeroTimes.created || zeroTimes.created.ms == null, 'zero FILETIME → no time', zeroTimes.created);

// ─── helpers ───
ok(L.guidAt(B.guidBuf('00021401-0000-0000-c000-000000000046'), 0) === L.LNK_CLSID, 'guidAt round-trip');
ok(L.uuidV1('12345678-1234-4234-8234-123456789abc') === null, 'uuidV1: not version 1');
ok(L.uuidV1(null) === null, 'uuidV1: null');

console.log(`lnk: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
