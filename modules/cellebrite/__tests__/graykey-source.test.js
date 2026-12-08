/**
 * GrayKey source — detection, sidecar hashes, staging, credential hygiene.
 *
 * Builds tiny synthetic GrayKey-shaped zips in a temp folder:
 *   - iOS wrapper: <id>_files_full.zip + <id>_keychain.plist + UTF-16LE
 *     HashMyFiles-style report;
 *   - Android wrapper: <id>_files_full.zip + <id>_android_keystore.zip +
 *     <inner>.sha256 sidecar;
 *   - direct file-system zips (absolute "/..." entry names).
 * Checks that the keychain / keystore entries are NEVER read.
 *
 *   node modules\cellebrite\__tests__\graykey-source.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..', '..');
const AdmZip = require(path.join(ROOT, 'node_modules', 'adm-zip'));

// Spy on node-stream-zip so we can prove credential entries are never read.
const szPath = require.resolve('node-stream-zip', { paths: [path.join(ROOT, 'modules', 'cellebrite')] });
const RealSZ = require(szPath);
const accessed = [];
function SpySZ(opts) {
    const z = new RealSZ(opts);
    const eds = z.entryDataSync.bind(z);
    const st = z.stream.bind(z);
    z.entryDataSync = (n) => { accessed.push(typeof n === 'string' ? n : n.name); return eds(n); };
    z.stream = (n, cb) => { accessed.push(typeof n === 'string' ? n : n.name); return st(n, cb); };
    return z;
}
require.cache[szPath].exports = SpySZ;

const GK = require(path.join(ROOT, 'modules', 'cellebrite', 'graykey-source'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gk-src-'));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');

function makeZip(file, entries) {
    const z = new AdmZip();
    for (const [name, data] of entries) z.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    z.writeZip(file);
    return fs.readFileSync(file);
}

// Synthetic inner file-system zips. Random payload makes them non-trivial in
// size so streaming produces several chunks (cancel test).
const rnd = crypto.randomBytes(3 * 1024 * 1024);
const iosInnerPath = path.join(tmp, 'TESTUDID0001_files_full.zip');
const iosInner = makeZip(iosInnerPath, [
    ['/private/var/mobile/Library/SMS/sms.db', 'not really sqlite'],
    ['/private/var/mobile/Library/AddressBook/AddressBook.sqlitedb', 'x'],
    ['/private/var/mobile/Media/DCIM/100APPLE/IMG_0001.HEIC', rnd],
    ['/System/Library/CoreServices/SystemVersion.plist', '<plist/>'],
]);
const andInnerPath = path.join(tmp, 'TESTSERIAL01_files_full.zip');
const andInner = makeZip(andInnerPath, [
    ['/data/data/com.android.providers.telephony/databases/mmssms.db', 'x'],
    ['/system/build.prop', 'ro.product.model=TEST\n'],
    ['/data/media/0/DCIM/Camera/IMG_1.jpg', rnd.slice(0, 1024)],
]);

// iOS wrapper with a UTF-16LE HashMyFiles-style report.
const report = [
    '==================================================',
    'Filename          : TESTUDID0001_files_full.zip',
    'MD5               : ' + md5(iosInner),
    'SHA1              : ' + crypto.createHash('sha1').update(iosInner).digest('hex'),
    'CRC32             : 0badf00d',
    'SHA-256           : ' + sha256(iosInner).toUpperCase(),
    'Full Path         : C:\\Exports\\TESTUDID0001_files_full.zip',
    'File Size         : ' + iosInner.length.toLocaleString('en-US'),
    '==================================================',
    '',
].join('\r\n');
const reportBuf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(report, 'utf16le')]);
const iosWrapPath = path.join(tmp, 'iPhoneTest.zip');
makeZip(iosWrapPath, [
    ['TESTUDID0001_files_full.zip', iosInner],
    ['TESTUDID0001_keychain.plist', '<plist>SECRET-KEYCHAIN</plist>'],
    ['iPhoneTest-FFS-Hashes.txt', reportBuf],
]);

// Android wrapper with a .sha256 sidecar.
const andWrapPath = path.join(tmp, 'AndroidTest.zip');
makeZip(andWrapPath, [
    ['TESTSERIAL01_files_full.zip', andInner],
    ['TESTSERIAL01_android_keystore.zip', 'SECRET-KEYSTORE'],
    ['TESTSERIAL01_files_full.zip.sha256', sha256(andInner)],
]);

// Wrapper whose sidecar does NOT match.
const badWrapPath = path.join(tmp, 'BadHash.zip');
makeZip(badWrapPath, [
    ['TESTSERIAL01_files_full.zip', andInner],
    ['TESTSERIAL01_files_full.zip.sha256', 'a'.repeat(64) + '  TESTSERIAL01_files_full.zip\n'],
]);

// Not a phone zip.
const plainPath = path.join(tmp, 'plain.zip');
makeZip(plainPath, [['docs/readme.txt', 'hello'], ['docs/a.csv', '1,2']]);

(async () => {
    try {
        console.log('-- sidecar parsing');
        ok('sha256 sidecar plain', GK.parseSha256Sidecar('AB'.repeat(32)) === 'ab'.repeat(32));
        ok('sha256 sidecar with filename', GK.parseSha256Sidecar('cd'.repeat(32) + '  x.zip\n') === 'cd'.repeat(32));
        ok('sha256 sidecar garbage → null', GK.parseSha256Sidecar('nope') === null);
        const recs = GK.parseHashReport(GK.decodeText(reportBuf));
        ok('report decoded from UTF-16LE', recs.length === 1, recs.length);
        ok('report sha256 lowercased', recs[0] && recs[0].sha256 === sha256(iosInner));
        ok('report size with commas', recs[0] && recs[0].size === iosInner.length, recs[0] && recs[0].size);
        ok('report md5', recs[0] && recs[0].md5 === md5(iosInner));
        ok('BOM-less UTF-16LE decoded', GK.decodeText(Buffer.from(report, 'utf16le')).includes('Filename'));

        console.log('-- detect: iOS wrapper');
        accessed.length = 0;
        const d1 = await GK.detectGrayKey(iosWrapPath);
        ok('success', d1.success && d1.isGrayKey, d1);
        ok('kind wrapper', d1.kind === 'wrapper');
        ok('platform ios (from keychain name)', d1.platform === 'ios');
        ok('deviceId from name', d1.deviceId === 'TESTUDID0001');
        ok('extraction full', d1.extractionType === 'full');
        ok('innerSize', d1.innerSize === iosInner.length);
        ok('expected from report', d1.expected && d1.expected.source === 'report' && d1.expected.sha256 === sha256(iosInner));
        ok('keychain listed as withheld', d1.withheld.length === 1 && /keychain/.test(d1.withheld[0]));
        ok('keychain never read during detect', !accessed.some(n => /keychain/i.test(n)), accessed);

        console.log('-- detect: Android wrapper');
        accessed.length = 0;
        const d2 = await GK.detectGrayKey(andWrapPath);
        ok('platform android (from keystore name)', d2.platform === 'android');
        ok('expected from sidecar', d2.expected && d2.expected.source === 'sidecar' && d2.expected.sha256 === sha256(andInner));
        ok('keystore withheld', d2.withheld.some(n => /keystore/.test(n)));
        ok('keystore never read', !accessed.some(n => /keystore/i.test(n)), accessed);

        console.log('-- detect: direct + plain');
        const d3 = await GK.detectGrayKey(iosInnerPath);
        ok('direct ios', d3.success && d3.isGrayKey && d3.kind === 'direct' && d3.platform === 'ios', d3);
        ok('direct deviceId', d3.deviceId === 'TESTUDID0001');
        fs.writeFileSync(andInnerPath + '.sha256', sha256(andInner));
        const d4 = await GK.detectGrayKey(andInnerPath);
        ok('direct android', d4.platform === 'android');
        ok('direct sibling sidecar', d4.expected && d4.expected.sha256 === sha256(andInner));
        const d5 = await GK.detectGrayKey(plainPath);
        ok('plain zip not GrayKey', d5.success && d5.isGrayKey === false);
        const d6 = await GK.detectGrayKey(path.join(tmp, 'missing.zip'));
        ok('missing file → success false', d6.success === false);

        console.log('-- stage: wrapper unpack + hash');
        accessed.length = 0;
        const out1 = path.join(tmp, 'case', 'Cellebrite', 'cb_1', 'source');
        let ticks = 0;
        const s1 = await GK.stageGrayKey({ src: iosWrapPath, detection: d1, destDir: out1, onProgress: () => ticks++ });
        ok('stage success', s1.success, s1);
        ok('inner written', s1.innerPath && fs.existsSync(s1.innerPath) && fs.readFileSync(s1.innerPath).equals(iosInner));
        ok('staged flag', s1.staged === true);
        ok('sha256 computed', s1.hash.sha256 === sha256(iosInner));
        ok('md5 computed', s1.hash.md5 === md5(iosInner));
        ok('match vs report', s1.hash.match === true && s1.hash.compared === 'sha256' && s1.hash.source === 'report');
        ok('size ok', s1.sizeOk === true);
        ok('progress reported', ticks >= 1);
        ok('keychain never read during stage', !accessed.some(n => /keychain/i.test(n)), accessed);
        const s1b = await GK.stageGrayKey({ src: andWrapPath, destDir: path.join(tmp, 'case2') });
        ok('android stage + sidecar match', s1b.success && s1b.hash.match === true && s1b.hash.source === 'sidecar');

        console.log('-- stage: mismatch');
        const s2 = await GK.stageGrayKey({ src: badWrapPath, destDir: path.join(tmp, 'bad') });
        ok('mismatch still stages', s2.success === true);
        ok('match false', s2.hash.match === false);

        console.log('-- stage: cancel');
        let n = 0;
        const out3 = path.join(tmp, 'cancel');
        const s3 = await GK.stageGrayKey({ src: iosWrapPath, detection: d1, destDir: out3, isCancelled: () => (++n > 1) });
        ok('cancelled result', s3.success === false && s3.cancelled === true, s3);
        await new Promise(r => setTimeout(r, 300));
        ok('partial file removed', !fs.existsSync(path.join(out3, 'TESTUDID0001_files_full.zip')));

        console.log('-- stage: direct');
        const s4 = await GK.stageGrayKey({ src: iosInnerPath, detection: d3, sourceMode: 'referenced' });
        ok('referenced uses file in place', s4.success && s4.innerPath === iosInnerPath && s4.staged === false);
        ok('referenced hashed', s4.hash.sha256 === sha256(iosInner) && s4.hash.match === null);
        const s5 = await GK.stageGrayKey({ src: andInnerPath, detection: d4, sourceMode: 'imported', destDir: path.join(tmp, 'imp') });
        ok('imported copies', s5.success && s5.staged && fs.readFileSync(s5.innerPath).equals(andInner));
        ok('imported match vs sibling sidecar', s5.hash.match === true);
        const s6 = await GK.stageGrayKey({ src: plainPath, sourceMode: 'referenced' });
        ok('plain zip refused', s6.success === false);

        console.log('-- helpers');
        ok('bytes needed wrapper', GK.stagingBytesNeeded(d1, 'referenced') === iosInner.length);
        ok('bytes needed direct referenced', GK.stagingBytesNeeded(d3, 'referenced') === 0);
        ok('bytes needed direct imported', GK.stagingBytesNeeded(d3, 'imported') === d3.innerSize);
        ok('compare md5 fallback', GK.compareHashes({ md5: 'aa' }, { md5: 'aa' }).match === true);
        ok('compare none', GK.compareHashes({ sha256: 'x' }, null).match === null);
    } catch (e) {
        failed++;
        console.log('  FAIL threw ' + (e && e.stack));
    } finally {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
        console.log(`\n${passed} passed, ${failed} failed`);
        process.exit(failed ? 1 : 0);
    }
})();
