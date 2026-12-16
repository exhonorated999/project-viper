/**
 * Computer Parser — file signature tests (example bytes only).
 *   node modules/computer-parser/__tests__/file-sig.test.js
 */
'use strict';
const { detect, extensionFits } = require('../file-sig');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const pad = (b) => Buffer.concat([b, Buffer.alloc(64)]);
const hex = (h) => pad(Buffer.from(h, 'hex'));
const asc = (s) => pad(Buffer.from(s, 'latin1'));
const cat = (...parts) => pad(Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p))));
const H = (h) => Buffer.from(h, 'hex');
const sigOf = (b) => { const d = detect(b); return d ? d.sig : null; };

ok(/JPEG/.test(sigOf(hex('FFD8FFE000104A464946'))), 'JPEG');
ok(/PNG/.test(sigOf(hex('89504E470D0A1A0A'))), 'PNG');
ok(/GIF/.test(sigOf(asc('GIF89a'))), 'GIF');
ok(/PDF/.test(sigOf(asc('%PDF-1.7'))), 'PDF');
ok(/ZIP/.test(sigOf(hex('504B0304'))), 'ZIP');
ok(/OLE/.test(sigOf(hex('D0CF11E0A1B11AE1'))), 'OLE');
ok(/executable/.test(sigOf(asc('MZ'))), 'PE');
ok(/SQLite/.test(sigOf(asc('SQLite format 3\0'))), 'SQLite');
ok(/registry/.test(sigOf(asc('regf'))), 'hive');
ok(/event log/.test(sigOf(asc('ElfFile\0'))), 'EVTX');
ok(/shortcut/.test(sigOf(hex('4C0000000114020000000000C000000000000046'))), 'LNK');
ok(/HEIC/.test(sigOf(cat(H('00000018'), 'ftypheic'))), 'HEIC by ftyp brand');
ok(/MP4/.test(sigOf(cat(H('00000018'), 'ftypisom'))), 'MP4 by ftyp');
ok(/QuickTime/.test(sigOf(cat(H('00000014'), 'ftypqt  '))), 'QuickTime');
ok(/WebP/.test(sigOf(cat('RIFF', H('00000000'), 'WEBP'))), 'WebP');
ok(/WAV/.test(sigOf(cat('RIFF', H('00000000'), 'WAVE'))), 'WAV');
ok(/E01/.test(sigOf(hex('455646090D0AFF00'))), 'E01');
ok(sigOf(asc('Hello world, plain text')) === null, 'text has no signature');
ok(detect(Buffer.alloc(0)) === null && detect(null) === null, 'empty');
ok(sigOf(asc('BMxxxxxxxxxxxxxx')) === null, 'BM without zero reserved bytes is not BMP');

const jpg = detect(hex('FFD8FFE0'));
ok(extensionFits('jpg', jpg) === true && extensionFits('JPEG', jpg) === true, 'jpg fits JPEG');
ok(extensionFits('txt', jpg) === false, 'txt does not fit JPEG');
ok(extensionFits(null, jpg) === null, 'no extension → nothing to compare');
const zip = detect(hex('504B0304'));
ok(extensionFits('docx', zip) === true && extensionFits('apk', zip) === true, 'Office/app containers fit ZIP');
ok(extensionFits('jpg', null, 5000) === false, 'jpg with no JPEG signature → does not fit');
ok(extensionFits('jpg', null, 4) === null, 'tiny file → nothing to compare');
ok(extensionFits('txt', null, 5000) === null, 'txt has no fixed signature');
ok(extensionFits('dat', null, 5000) === null && extensionFits('sys', null, 5000) === null, 'loose extensions never reported');
const pe = detect(asc('MZ'));
ok(extensionFits('dll', pe) === true && extensionFits('pdf', pe) === false, 'PE vs dll/pdf');

console.log(`file-sig: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
