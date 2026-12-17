/**
 * Cellebrite — iOS full file system bundle (UFED "EXTRACTION_FFS 01" layout).
 *
 * Newer UFED iOS extractions do not use "FileSystem NN" folders. The .ufdx
 * names the folder (<Extraction Path="EXTRACTION_FFS 01\EXTRACTION_FFS.ufd">)
 * and the zip splits the phone into partitions:
 *   filesystem1/ = the system volume (/)
 *   filesystem2/ = the data volume mounted at /private/var
 *   extra/KeychainDump/ = keychain (never opened)
 *
 * Pins:
 *   - the extraction folder is found from the .ufdx (and never outside it);
 *   - filesystem2/ normalizes to private/var/ so the iOS targets match;
 *   - the bundle is recognised as iOS (zip contents, then the .ufd);
 *   - keychain entries are never matched or extracted;
 *   - the unlock passcode in the .ufd / .ufdx is never kept;
 *   - media in filesystem2/mobile/Media/DCIM is indexed with its raw name.
 *
 * Synthetic data only — no real phone data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\cellebrite-ios-ffs.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..', '..');
const JSZip = require(path.join(ROOT, 'node_modules', 'jszip'));
const X = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-extractor'));
const Parser = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-parser'));
const CbMain = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-main'));
const I = CbMain._internals;

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const FAKE_PASS = 'ZZ-TEST-UNLOCK-9137';

(async () => {
    console.log('\n[partition roots]');
    const names = [
        'extra/KeychainDump/backup_keychain_v2.plist',
        'filesystem1/', 'filesystem1/System/Library/CoreServices/SystemVersion.plist',
        'filesystem2/mobile/Library/SMS/sms.db',
        'filesystem2/containers/Bundle/Application/0A1B2C3D-0000-4000-8000-00000000AAAA/Sample.app/Info.plist',
    ];
    const roots = X.detectZipRoots(names);
    ok('filesystem2 is the data volume (/private/var)', roots.filesystem2 === 'private/var/', roots);
    ok('filesystem1 stays the system root', !roots.filesystem1, roots);
    ok('filesystem2 path normalizes under private/var', X.normalizeZipPath('filesystem2/mobile/Library/SMS/sms.db', roots) === 'private/var/mobile/Library/SMS/sms.db');
    ok('filesystem1 path still strips to /', X.normalizeZipPath('filesystem1/System/Library/CoreServices/SystemVersion.plist', roots) === 'System/Library/CoreServices/SystemVersion.plist');
    ok('no roots → unchanged behaviour', X.normalizeZipPath('filesystem2/mobile/Library/SMS/sms.db') === 'mobile/Library/SMS/sms.db');
    ok('a GrayKey-style filesystem1/private/var zip is not remapped',
        Object.keys(X.detectZipRoots(['filesystem1/private/var/mobile/Library/SMS/sms.db', 'filesystem1/mobile/Library/x'])).length === 0);
    ok('matchTarget uses the roots', (X.matchTarget('filesystem2/mobile/Library/SMS/sms.db', roots) || {}).kind === 'ios-sms');

    console.log('\n[credentials never matched]');
    ok('extra/KeychainDump not matched', X.matchTarget('extra/KeychainDump/backup_keychain_v2.plist', roots) === null);
    ok('keychain-2.db not matched', X.matchTarget('filesystem2/Keychains/keychain-2.db', roots) === null);

    console.log('\n[.ufd / .ufdx: passcode dropped, platform]');
    const ufdText = [
        '[DeviceInfo]', 'Vendor=Apple', 'Model=iPhone Test', 'OS=16.1.2 (20B110)', `Passcode_0=${FAKE_PASS}`, `PIN=${FAKE_PASS}`, '',
        '[Dumps]', 'FileDump=EXTRACTION_FFS.zip', 'Keychain=EXTRACTION_FFS.zip', '',
        '[FileDump]', 'ExtractionMethod=iOS_Full_Filesystem', 'Type=ZIP', '',
        '[General]', 'ExtractionType=FileSystem', 'Version=7.0.0.1', '',
        '[Keychain]', 'ZIPLogicalPath=extra/KeychainDump', '',
    ].join('\r\n');
    const pu = Parser.parseUfd(ufdText);
    ok('ufd parses', pu.success);
    ok('platform ios', pu.data.platform === 'ios', pu.data.platform);
    ok('keychain dump noted', pu.data.hasKeychainDump === true);
    ok('extraction method from [FileDump]', pu.data.extractionMethod === 'iOS_Full_Filesystem');
    ok('passcode never kept', !JSON.stringify(pu).includes(FAKE_PASS));
    ok('android ufd → android', Parser.parseUfd('[DeviceInfo]\nVendor=Samsung\nOS=Android 14\n').data.platform === 'android');
    ok('unknown ufd → null', Parser.parseUfd('[DeviceInfo]\nVendor=Acme\n').data.platform === null);

    const ufdxText = `<?xml version="1.0"?>
<EvidenceCollection EvidenceID="00000000-0000-0000-0000-000000000000">
  <DeviceInfo Vendor="Apple" Model="iPhone Test" Passcode="${FAKE_PASS}" />
  <Fields>
    <Fields Caption="Examiner Name" Value="Test Examiner" />
    <Fields Caption="Passcode" Value="${FAKE_PASS}" />
  </Fields>
  <Extractions>
    <Extraction TransferType="FileSystemDump" Path="EXTRACTION_FFS 01\\EXTRACTION_FFS.ufd" />
    <Extraction TransferType="FileSystemDump" Path="..\\Outside\\X.ufd" />
  </Extractions>
</EvidenceCollection>`;
    const px = Parser.parseUfdx(ufdxText);
    ok('ufdx parses', px.success);
    ok('ufdx passcode never kept', !JSON.stringify(px).includes(FAKE_PASS));
    ok('ufdx other fields kept', px.data.captionMap['Examiner Name'] === 'Test Examiner');

    console.log('\n[runScan on the EXTRACTION_FFS layout]');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-cb-iosffs-'));
    const bundle = path.join(work, 'UFED Apple iPhone Test (001)');
    const ffs = path.join(bundle, 'EXTRACTION_FFS 01');
    fs.mkdirSync(ffs, { recursive: true });
    const outside = path.join(work, 'Outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'X.ufd'), '[DeviceInfo]\nVendor=Samsung\n');
    fs.writeFileSync(path.join(bundle, 'EvidenceCollection.ufdx'), ufdxText);
    fs.writeFileSync(path.join(ffs, 'EXTRACTION_FFS.ufd'), ufdText);
    const PLIST = '<?xml version="1.0"?><plist version="1.0"><dict><key>ProductVersion</key><string>16.1.2</string></dict></plist>';
    const z = new JSZip();
    z.file('extra/KeychainDump/backup_keychain_v2.plist', 'SECRET-KEYCHAIN-BYTES');
    z.file('metadata1/metadata.msgpack', 'x');
    z.file('filesystem1/System/Library/CoreServices/SystemVersion.plist', PLIST);
    z.file('filesystem2/mobile/Library/SMS/sms.db', 'not-a-real-db');
    z.file('filesystem2/mobile/Library/CallHistoryDB/CallHistory.storedata', 'not-a-real-db');
    z.file('filesystem2/Keychains/keychain-2.db', 'SECRET-KEYCHAIN-BYTES');
    z.file('filesystem2/mobile/Media/DCIM/100APPLE/IMG_0001.JPG', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]));
    fs.writeFileSync(path.join(ffs, 'EXTRACTION_FFS.zip'), await z.generateAsync({ type: 'nodebuffer' }));

    const scan = await I.runScan(path.join(bundle, 'EvidenceCollection.ufdx'));
    ok('scan ok', scan.success, scan.error);
    ok('extraction folder found from the .ufdx', scan.fileSystems.length === 1 && scan.fileSystems[0].name === 'EXTRACTION_FFS 01', scan.fileSystems);
    ok('the folder outside the bundle is never used', !scan.fileSystems.some(f => /Outside/i.test(f.path)));
    ok('the .ufd is read', scan.ufds.length === 1 && scan.ufds[0].parsed.data.platform === 'ios');
    ok('one zip scanned', scan.zips.length === 1 && scan.zips[0].name === 'EXTRACTION_FFS.zip');
    ok('platform ios', scan.platform === 'ios', scan.platform);
    const kinds = Object.keys(scan.targetIndex);
    ok('iOS targets found (sms, call history, system version)', ['ios-sms', 'ios-callhistory', 'ios-sysversion'].every(k => kinds.includes(k)), kinds);
    ok('no keychain target', !JSON.stringify(scan.targetIndex).toLowerCase().includes('keychain'));
    ok('passcode not in the scan result', !JSON.stringify(scan).includes(FAKE_PASS));

    console.log('\n[extract + media]');
    const out = path.join(work, 'extracted');
    const er = await X.extractTargets({ zipPath: scan.zips[0].path, outDir: out });
    ok('extract ok', er.success, er.errors);
    ok('sms.db extracted', er.extracted.some(f => f.kind === 'ios-sms' && fs.existsSync(f.destPath)));
    ok('keychain never extracted', !er.extracted.some(f => /keychain/i.test(f.srcPath)));
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    ok('no keychain bytes on disk', !walk(out).some(f => fs.readFileSync(f, 'latin1').includes('SECRET-KEYCHAIN')));
    const mi = await X.indexMediaInZip(scan.zips[0].path);
    ok('DCIM photo indexed', mi.success && mi.items.length === 1, mi);
    ok('media entry path normalized, raw name kept', mi.items[0] && mi.items[0].entryPath === 'private/var/mobile/Media/DCIM/100APPLE/IMG_0001.JPG'
        && mi.items[0].rawEntryName === 'filesystem2/mobile/Media/DCIM/100APPLE/IMG_0001.JPG', mi.items[0]);

    console.log('\n[platform fallback]');
    ok('.ufd says Apple, zip unknown → ios', I.cellebritePlatform(null, [{ parsed: { success: true, data: { platform: 'ios' } } }], [{ platform: null }]) === 'ios');
    ok('.ufdx vendor Apple only → ios', I.cellebritePlatform({ deviceInfo: { Vendor: 'Apple' } }, [], []) === 'ios');
    ok('zip android wins', I.cellebritePlatform(null, [{ parsed: { success: true, data: { platform: 'ios' } } }], [{ platform: 'android' }]) === 'android');
    ok('nothing known → android (as before)', I.cellebritePlatform(null, [], []) === 'android');

    console.log('\n[classic FileSystem NN still works]');
    const classic = path.join(work, 'UFED Classic');
    fs.mkdirSync(path.join(classic, 'FileSystem 01'), { recursive: true });
    fs.writeFileSync(path.join(classic, 'EvidenceCollection.ufdx'), '<EvidenceCollection><Extractions><Extraction TransferType="FileSystemDump" Path="FileSystem 01\\Phone.ufd" /></Extractions></EvidenceCollection>');
    fs.writeFileSync(path.join(classic, 'FileSystem 01', 'Phone.ufd'), '[DeviceInfo]\nVendor=Google\n[Dumps]\nFileDump=Phone.zip\n');
    const cz = new JSZip();
    cz.file('Dump/system/build.prop', 'ro.product.model=Test\n');
    cz.file('Dump/data/data/com.android.providers.contacts/databases/contacts2.db', 'x');
    fs.writeFileSync(path.join(classic, 'FileSystem 01', 'Phone.zip'), await cz.generateAsync({ type: 'nodebuffer' }));
    const cs = await I.runScan(path.join(classic, 'EvidenceCollection.ufdx'));
    ok('classic: one folder (no duplicate)', cs.success && cs.fileSystems.length === 1 && cs.fileSystems[0].name === 'FileSystem 01', cs.fileSystems);
    ok('classic: android', cs.platform === 'android', cs.platform);

    try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
