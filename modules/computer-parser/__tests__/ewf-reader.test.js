/**
 * Computer Parser — EWF reader. Synthetic example images only (written to the
 * system temp folder by ewf-fixture.js, deleted afterwards).
 * Run: node modules\computer-parser\__tests__\ewf-reader.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const E = require('../ewf-reader.js');
const { makeE01, exampleMedia } = require('./ewf-fixture.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const fileHash = (p) => md5(fs.readFileSync(p));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-ewf-test-'));
const dir = (n) => { const d = path.join(ROOT, n); fs.mkdirSync(d, { recursive: true }); return d; };
const throwsCode = (fn) => { try { fn(); return null; } catch (e) { return e; } };

(async () => {
    // ── helpers ──
    ok('segment names E01..E99', E.segmentExt(1) === 'E01' && E.segmentExt(99) === 'E99');
    ok('segment names after E99 are EAA, EAB … EZZ, FAA', E.segmentExt(100) === 'EAA' && E.segmentExt(101) === 'EAB' && E.segmentExt(125) === 'EAZ' && E.segmentExt(126) === 'EBA' && E.segmentExt(775) === 'EZZ' && E.segmentExt(776) === 'FAA', [E.segmentExt(775), E.segmentExt(776)]);
    ok('adler32 known value ("Wikipedia" = 0x11E60398)', E._internal.adler32(Buffer.from('Wikipedia')) === 0x11E60398);
    {
        const h = E._internal.parseHeaderText('1\r\nmain\r\nc\tn\ta\te\tt\tav\tov\tm\tu\tp\tzz\r\nCASE-1\t\tdesc\tExaminer A\t\t7.0\tWindows\t1700000000\t1700000005\t0\tq\r\n\r\n');
        ok('header text: values exactly as stored', h.values.caseNumber === 'CASE-1' && h.values.description === 'desc' && h.values.examiner === 'Examiner A' && h.values.acqSoftwareVersion === '7.0', h);
        ok('header text: empty value is absent (no value), not ""', !('evidenceNumber' in h.values) && !('notes' in h.values));
        ok('header text: unknown ids kept under other', h.other.zz === 'q');
    }
    {
        const d = E._internal.headerDate('1700000000');
        ok('header date: POSIX seconds → UTC', d && d.ms === 1700000000000 && d.basis === 'utc');
        const d2 = E._internal.headerDate('2002 3 4 10 19 59');
        ok('header date: old local form → basis says zone not stored', d2 && d2.basis === 'local-unknown' && /zone not stored/.test(d2.basisLabel));
        ok('header date: unknown form → null (shown raw only)', E._internal.headerDate('yesterday') === null);
    }

    // ── single segment, mixed compressed / uncompressed chunks ──
    const media = exampleMedia(700);                 // 358,400 bytes; last chunk partial
    {
        const d = dir('one');
        const [p] = makeE01(d, 'EX-ONE', media, { chunkSize: 32768 });
        const before = fileHash(p);
        const img = new E.EwfImage(p);
        const inf = img.info();
        ok('one: format E01, one segment', inf.format === 'E01' && inf.segments.length === 1 && inf.segments[0].name === 'EX-ONE.E01');
        ok('one: media size and geometry', inf.mediaSizeBytes === media.length && inf.bytesPerSector === 512 && inf.chunkSize === 32768 && inf.chunkCount === 11, inf);
        ok('one: header from header2, exactly as stored', inf.headerSource === 'header2' && inf.header.caseNumber === 'EXAMPLE-0001' && inf.header.examiner === 'Example Examiner' && inf.header.acquiredRaw === '1700000000', inf.header);
        ok('one: acquired date calculated next to the raw value', inf.headerDates.acquiredRaw && inf.headerDates.acquiredRaw.ms === 1700000000000);
        ok('one: stored MD5 and SHA-1 read', inf.storedHashes.md5 === md5(media) && inf.storedHashes.sha1 === sha1(media), inf.storedHashes);
        ok('one: no problems', inf.problems.length === 0, inf.problems);
        ok('one: segment size and modified time recorded', inf.segments[0].sizeBytes === fs.statSync(p).size && !!inf.segments[0].modifiedAt);
        ok('one: read whole media', img.read(0, media.length).equals(media));
        ok('one: read across a chunk boundary', img.read(32768 - 10, 20).equals(media.slice(32768 - 10, 32768 + 10)));
        ok('one: read inside last partial chunk', img.read(media.length - 100, 100).equals(media.slice(media.length - 100)));
        ok('one: read past the end is cut at media size', img.read(media.length - 10, 100).length === 10 && img.read(media.length, 10).length === 0);
        const prog = [];
        const v = await E.verify(img, { batchChunks: 2, onProgress: (p) => prog.push(p) });
        ok('one: Verified', v.result === 'verified' && v.text === E.VERIFY_TEXT.verified, v);
        ok('one: computed = real hashes', v.computed.md5 === md5(media) && v.computed.sha1 === sha1(media));
        ok('one: progress in bytes, ends at media size', prog.length >= 3 && prog[prog.length - 1].done === media.length && prog[prog.length - 1].total === media.length);
        ok('one: result names the reader and version', v.reader.name === E.READER_NAME && !!v.reader.version && !!v.startedAt && !!v.endedAt);
        img.close();
        ok('one: no byte of the segment changed', fileHash(p) === before);
    }

    // ── multi segment, all compressed ──
    {
        const d = dir('multi');
        const paths = makeE01(d, 'EX-MULTI', media, { chunkSize: 4096, chunksPerSegment: 20, compress: 'all' });
        ok('multi: fixture wrote several segments', paths.length === 5, paths.length);
        const before = paths.map(fileHash);
        fs.writeFileSync(path.join(d, 'unrelated.txt'), 'x');
        const img = new E.EwfImage(paths[0]);
        const inf = img.info();
        ok('multi: segments found in order', JSON.stringify(inf.segments.map(s => s.name)) === JSON.stringify(['EX-MULTI.E01', 'EX-MULTI.E02', 'EX-MULTI.E03', 'EX-MULTI.E04', 'EX-MULTI.E05']));
        ok('multi: read whole media across segments', img.read(0, media.length).equals(media));
        const v = await E.verify(img);
        ok('multi: Verified', v.result === 'verified', v);
        img.close();
        ok('multi: no byte of any segment changed', JSON.stringify(paths.map(fileHash)) === JSON.stringify(before));

        // missing middle segment: named, blocks opening
        const d2 = dir('gap');
        const p2 = makeE01(d2, 'EX-GAP', media, { chunkSize: 4096, chunksPerSegment: 20 });
        fs.unlinkSync(p2[2]);                                   // remove E03
        const e = throwsCode(() => new E.EwfImage(p2[0]));
        ok('gap: missing segment named', e && e.code === 'MISSING_SEGMENT' && /Segment EX-GAP\.E03 not found in this folder\. VIPER cannot read the image without it\./.test(e.message), e && e.message);
        const ls = E.listSegments(p2[0]);
        ok('gap: files after the gap are listed as extra, not used', ls.segments.length === 2 && ls.extra.length === 2 && ls.extra[0] === 'EX-GAP.E04', ls.extra);

        // missing last segment
        const d3 = dir('nolast');
        const p3 = makeE01(d3, 'EX-NOLAST', media, { chunkSize: 4096, chunksPerSegment: 20 });
        fs.unlinkSync(p3[4]);
        const e3 = throwsCode(() => new E.EwfImage(p3[0]));
        ok('no last: missing last segment named', e3 && e3.code === 'MISSING_SEGMENT' && /EX-NOLAST\.E05/.test(e3.message), e3 && e3.message);

        // segments from two images mixed (wrong number inside)
        const d4 = dir('swap');
        const p4 = makeE01(d4, 'EX-SWAP', media, { chunkSize: 4096, chunksPerSegment: 20 });
        const tmp = path.join(d4, 'tmp');
        fs.renameSync(p4[1], tmp); fs.renameSync(p4[2], p4[1]); fs.renameSync(tmp, p4[2]);
        const e4 = throwsCode(() => new E.EwfImage(p4[0]));
        ok('swap: out-of-order segment named', e4 && e4.code === 'BAD_SEGMENT' && /EX-SWAP\.E02 says it is segment 3, expected 2/.test(e4.message), e4 && e4.message);
    }

    // ── no stored hash ──
    {
        const d = dir('nohash');
        const [p] = makeE01(d, 'EX-NOHASH', media, { md5: false, sha1: false });
        const img = new E.EwfImage(p);
        ok('no hash: all-zero stored values are "not set"', !img.info().storedHashes.md5 && !img.info().storedHashes.sha1, img.info().storedHashes);
        const v = await E.verify(img);
        ok('no hash: result no_stored_hash with approved text', v.result === 'no_stored_hash' && v.text === E.VERIFY_TEXT.no_stored_hash && v.computed.md5 === md5(media), v);
        img.close();
    }
    // ── MD5 only ──
    {
        const d = dir('md5only');
        const [p] = makeE01(d, 'EX-MD5', media, { sha1: false, digest: false });
        const img = new E.EwfImage(p);
        const v = await E.verify(img);
        ok('md5 only: Verified, text says no SHA-1 stored', v.result === 'verified' && v.text === E.VERIFY_TEXT.verifiedMd5 && !v.stored.sha1, v);
        img.close();
    }

    // ── mismatch: stored hash differs ──
    {
        const d = dir('mismatch');
        const [p] = makeE01(d, 'EX-MIS', media, { md5: '00112233445566778899aabbccddeeff' });
        const img = new E.EwfImage(p);
        const v = await E.verify(img);
        ok('mismatch: result mismatch, MD5 named, both values kept', v.result === 'mismatch' && JSON.stringify(v.mismatched) === '["MD5"]' && v.stored.md5 === '00112233445566778899aabbccddeeff' && v.computed.md5 === md5(media), v);
        ok('mismatch: approved wording', v.text === E.VERIFY_TEXT.mismatch('MD5') && /Nothing was changed by VIPER\./.test(v.text));
        img.close();
    }

    // ── one byte changed in an uncompressed chunk: checksum error with offset, Failed ──
    {
        const d = dir('flip');
        const [p] = makeE01(d, 'EX-FLIP', media, { compress: 'none' });
        const copy = path.join(dir('flipcopy'), 'EX-FLIP.E01');
        fs.copyFileSync(p, copy);
        const b = fs.readFileSync(copy);
        const at = b.indexOf(Buffer.from('EXAMPLE SECTOR 100'));
        b[at + 8] ^= 0x01;
        fs.writeFileSync(copy, b);
        const img = new E.EwfImage(copy);
        const v = await E.verify(img);
        ok('flip: Failed with chunk error and offset', v.result === 'failed' && v.chunkErrors.length === 1 && v.chunkErrors[0].chunk === 1 && typeof v.chunkErrors[0].offset === 'number' && /checksum does not match/.test(v.chunkErrors[0].message), v);
        ok('flip: computed hash still differs from stored (bytes as stored were hashed)', v.computed.md5 !== v.stored.md5);
        ok('flip: never says Verified', v.result !== 'verified');
        img.close();
    }
    // ── one byte changed in a compressed chunk ──
    {
        const d = dir('zflip');
        const [p] = makeE01(d, 'EX-ZFLIP', media, { compress: 'all' });
        const b = fs.readFileSync(p);
        const sec = b.indexOf(Buffer.from('sectors'));
        b[sec + 76 + 40] ^= 0xff;
        fs.writeFileSync(p, b);
        const img = new E.EwfImage(p);
        const v = await E.verify(img);
        ok('zflip: not Verified (Failed or Mismatch)', v.result === 'failed' || v.result === 'mismatch', v.result);
        img.close();
    }

    // ── cancel → Not completed ──
    {
        const d = dir('cancel');
        const [p] = makeE01(d, 'EX-CANCEL', exampleMedia(4096), { chunkSize: 4096 });
        const img = new E.EwfImage(p);
        let calls = 0;
        const v = await E.verify(img, { batchChunks: 8, shouldCancel: () => ++calls >= 3 });
        ok('cancel: Not completed, never Verified', v.result === 'not_completed' && v.text === E.VERIFY_TEXT.not_completed && v.bytesRead < v.mediaSize, v);
        ok('cancel: no computed hash reported for a partial read', !v.computed.md5);
        img.close();
    }

    // ── not EWF / unsupported ──
    {
        const d = dir('bad');
        const p = path.join(d, 'notes.E01');
        fs.writeFileSync(p, 'PK\x03\x04 this is a zip, not an image');
        const e = throwsCode(() => new E.EwfImage(p));
        ok('not EWF: says what the signature is', e && e.code === 'NOT_EWF' && /not an E01 image/.test(e.message) && e.signatureHex === '504b030420746869', e && e.message);
        const p2 = path.join(d, 'new.Ex01');
        fs.writeFileSync(p2, Buffer.concat([Buffer.from([0x45, 0x56, 0x46, 0x32, 0x0d, 0x0a, 0x81, 0x00]), Buffer.alloc(100)]));
        const e2 = throwsCode(() => new E.EwfImage(p2));
        ok('Ex01: unsupported feature named', e2 && e2.code === 'UNSUPPORTED' && e2.message === 'This image uses a feature VIPER cannot read yet: Ex01 (EnCase 7 EWF2) format.', e2 && e2.message);
        ok('detect by signature, not extension', E.detect(p).format === null && E.detect(p2).format === 'Ex01');
    }

    // ── read-only open (never 'r+' / 'w') ──
    {
        const src = fs.readFileSync(path.join(__dirname, '..', 'ewf-reader.js'), 'utf8');
        const opens = src.match(/openSync\([^)]*\)/g) || [];
        ok('reader opens files read-only only', opens.length >= 2 && opens.every(s => /'r'\)$/.test(s)), opens);
        ok('reader has no write calls', !/writeFileSync|writeSync|appendFile|renameSync|unlinkSync|createWriteStream/.test(src));
        ok('reader has no network modules', !/require\(['"](https?|net|dgram|tls|dns)['"]\)/.test(src));
    }

    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.log('CRASH ' + e.stack); process.exit(1); });
