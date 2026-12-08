/**
 * GrayKey import — end to end through the real `cellebrite-import` handler.
 *
 * Builds two tiny synthetic GrayKey exports (entry names start with "/"):
 *   - iOS wrapper: <id>_files_full.zip + <id>_keychain.plist, unpacked onto a
 *     separate "other drive" folder (stagingDir);
 *   - Android direct file-system zip, referenced in place, with a .sha256
 *     sidecar next to it.
 * Then checks every parsed surface, the manifest, media (dedupe, Photos
 * details, message-attachment links), media read / verify, the whole-dump
 * check against the GrayKey hash, and delete-import cleanup.
 *
 * Synthetic data only: 555-01xx numbers, .invalid domains, made-up names.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\graykey-import.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const AdmZip = require(path.join(ROOT, 'node_modules', 'adm-zip'));
const CbMain = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-main'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'gk-import-'));
const APP = path.join(WORK, 'app');         // the handler writes to cwd-relative cases/
const DBS = path.join(WORK, 'dbs');
const OTHER = path.join(WORK, 'otherdrive');
for (const d of [APP, DBS, OTHER]) fs.mkdirSync(d, { recursive: true });
process.chdir(APP);

const APPLE_EPOCH_MS = 978307200000;
const appleSec = (ms) => (ms - APPLE_EPOCH_MS) / 1000;
const T = (iso) => Date.parse(iso);

// ── fixture helpers ─────────────────────────────────────────────────────
function xv(v) {
    if (typeof v === 'string') return '<string>' + v + '</string>';
    if (typeof v === 'number') return Number.isInteger(v) ? '<integer>' + v + '</integer>' : '<real>' + v + '</real>';
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (v instanceof Date) return '<date>' + v.toISOString().replace(/\.\d{3}Z$/, 'Z') + '</date>';
    if (Buffer.isBuffer(v)) return '<data>' + v.toString('base64') + '</data>';
    if (Array.isArray(v)) return '<array>' + v.map(xv).join('') + '</array>';
    return '<dict>' + Object.keys(v).map(k => '<key>' + k + '</key>' + xv(v[k])).join('') + '</dict>';
}
const plist = (obj) => Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">' + xv(obj) + '</plist>', 'utf8');

function makeDb(name, ddl, fill) {
    const p = path.join(DBS, name);
    const db = new Sqlite(p);
    try { db.exec(ddl); if (fill) fill(db); } finally { db.close(); }
    return fs.readFileSync(p);
}
function makeZip(file, entries) {
    const z = new AdmZip();
    for (const [name, data] of entries) z.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data));
    z.writeZip(file);
    return fs.readFileSync(file);
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Fake ipcMain / event.
const H = {};
CbMain.registerIpc({ handle: (name, fn) => { H[name] = fn; } });
const stages = [];
const EVENT = { sender: { isDestroyed: () => false, send: (ch, p) => { if (p && p.stage) stages.push(p.stage); } } };
const call = (name, args) => H[name](EVENT, args);
function readParsed(caseNumber, importId, surface) {
    return JSON.parse(fs.readFileSync(path.join(APP, 'cases', caseNumber, 'Cellebrite', importId, 'parsed', surface + '.json'), 'utf8'));
}

// ═══ iOS export ═════════════════════════════════════════════════════════
const IMG_DCIM = crypto.randomBytes(4096);
const IMG_ATT = crypto.randomBytes(2048);
const IMG_CPL = crypto.randomBytes(3072);
const APP_GUID = '0A1B2C3D-0000-4000-8000-00000000AA01';

const smsDb = makeDb('sms.db', `
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, chat_identifier TEXT);
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB,
        handle_id INTEGER, service TEXT, subject TEXT, date INTEGER, date_read INTEGER,
        is_from_me INTEGER, is_read INTEGER);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER);
    CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    INSERT INTO handle VALUES (1, '+15550100101', 'iMessage');
    INSERT INTO chat VALUES (1, 'chat-1', '', '+15550100101');
    INSERT INTO chat_handle_join VALUES (1, 1);
    INSERT INTO message VALUES (1, 'g1', 'hello from test', NULL, 1, 'iMessage', NULL, 700000000, 0, 0, 1);
    INSERT INTO message VALUES (2, 'g2', 'picture attached', NULL, 0, 'iMessage', NULL, 700000100, 0, 1, 1);
    INSERT INTO chat_message_join VALUES (1, 1, 0);
    INSERT INTO chat_message_join VALUES (1, 2, 0);
    INSERT INTO attachment VALUES (1, 'a1', '~/Library/SMS/Attachments/ab/12/GUID-1/IMG_1.HEIC', 'image/heic', 'IMG_1.HEIC', 2048);
    INSERT INTO message_attachment_join VALUES (2, 1);
`);
const abDb = makeDb('AddressBook.sqlitedb', `
    CREATE TABLE ABPerson (ROWID INTEGER PRIMARY KEY, First TEXT, Last TEXT, Middle TEXT, Organization TEXT, Nickname TEXT);
    CREATE TABLE ABMultiValue (UID INTEGER PRIMARY KEY, record_id INTEGER, property INTEGER, identifier INTEGER, label INTEGER, value TEXT);
    CREATE TABLE ABMultiValueLabel (value TEXT);
    INSERT INTO ABMultiValueLabel (value) VALUES ('_$!<Mobile>!$_');
    INSERT INTO ABPerson (ROWID, First, Last) VALUES (1, 'Test', 'Person');
    INSERT INTO ABMultiValue (record_id, property, identifier, label, value) VALUES (1, 3, 0, 1, '555-0101');
`);
const chDb = makeDb('CallHistory.storedata', `
    CREATE TABLE ZCALLRECORD (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER,
        ZADDRESS BLOB, ZNAME VARCHAR, ZDATE TIMESTAMP, ZDURATION FLOAT, ZORIGINATED INTEGER,
        ZANSWERED INTEGER, ZCALLTYPE INTEGER, ZISO_COUNTRY_CODE VARCHAR, ZLOCATION VARCHAR);
    INSERT INTO ZCALLRECORD (Z_PK, ZADDRESS, ZDATE, ZDURATION, ZORIGINATED, ZANSWERED, ZCALLTYPE) VALUES (1, '555-0101', 700000000, 30, 1, 1, 1);
`);
const photosDb = makeDb('Photos.sqlite', `
    CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZDIRECTORY TEXT, ZFILENAME TEXT, ZDATECREATED REAL, ZLATITUDE REAL, ZLONGITUDE REAL, ZWIDTH INTEGER, ZHEIGHT INTEGER, ZTRASHEDSTATE INTEGER, ZHIDDEN INTEGER, ZFAVORITE INTEGER);
    INSERT INTO ZASSET VALUES (1, 'DCIM/100APPLE', 'IMG_0001.HEIC', ${appleSec(T('2024-06-01T12:00:00Z'))}, 39.5, -104.5, 4032, 3024, 1, 0, 0);
    INSERT INTO ZASSET VALUES (2, 'PhotoData/CPLAssets/group418', 'AAAA0000-1111-4222-8333-444455556666.JPG', ${appleSec(T('2024-07-04T18:30:00Z'))}, NULL, NULL, 1200, 900, 0, 0, 1);
`);
const cacheDb = makeDb('Cache.sqlite', `
    CREATE TABLE ZRTCLLOCATIONMO (Z_PK INTEGER PRIMARY KEY, ZLATITUDE REAL, ZLONGITUDE REAL, ZTIMESTAMP REAL, ZHORIZONTALACCURACY REAL);
    INSERT INTO ZRTCLLOCATIONMO VALUES (1, 39.2, -104.2, ${appleSec(T('2024-05-03T00:00:00Z'))}, 5.0);
    INSERT INTO ZRTCLLOCATIONMO VALUES (2, 39.1, -104.1, ${appleSec(T('2024-05-01T00:00:00Z'))}, 8.0);
`);

const iosInnerName = 'TESTUDID0001_files_full.zip';
const iosInnerTmp = path.join(WORK, 'build-' + iosInnerName);
const iosInner = makeZip(iosInnerTmp, [
    ['/System/Library/CoreServices/SystemVersion.plist', plist({ ProductName: 'iPhone OS', ProductVersion: '17.1', ProductBuildVersion: '21B80' })],
    ['/private/var/containers/Shared/SystemGroup/0A1B2C3D-0000-4000-8000-0000000000G1/Library/Caches/com.apple.MobileGestalt.plist', plist({ CacheExtra: { 'synthetic-key': 'iPhone14,8' } })],
    ['/private/var/root/Library/Lockdown/data_ark.plist', plist({ '-DeviceName': 'Test Phone', '-TimeZone': 'America/Denver' })],
    ['/private/var/mobile/Library/SMS/sms.db', smsDb],
    ['/private/var/mobile/Library/AddressBook/AddressBook.sqlitedb', abDb],
    ['/private/var/mobile/Library/CallHistoryDB/CallHistory.storedata', chDb],
    ['/private/var/mobile/Media/PhotoData/Photos.sqlite', photosDb],
    ['/private/var/mobile/Library/Caches/com.apple.routined/Cache.sqlite', cacheDb],
    ['/private/var/preferences/com.apple.wifi.known-networks.plist', plist({
        'wifi.network.ssid.TestNet': { SSID: Buffer.from('TestNet'), SupportedSecurityTypes: 'WPA2_PSK', AddedAt: new Date(T('2024-03-01T10:00:00Z')) },
    })],
    ['/private/var/containers/Bundle/Application/' + APP_GUID + '/Alpha.app/Info.plist', plist({ CFBundleIdentifier: 'com.test.alpha', CFBundleDisplayName: 'Alpha', CFBundleShortVersionString: '1.2.3' })],
    ['/private/var/containers/Bundle/Application/' + APP_GUID + '/iTunesMetadata.plist', plist({ 'com.apple.iTunesStore.downloadInfo': { purchaseDate: new Date(T('2023-09-09T09:09:09Z')) } })],
    ['/private/var/mobile/Media/DCIM/100APPLE/IMG_0001.HEIC', IMG_DCIM],
    // iCloud Photos original synced to the phone + its derivative under
    // PhotoData/Metadata (the derivative must NOT be listed).
    ['/private/var/mobile/Media/PhotoData/CPLAssets/group418/AAAA0000-1111-4222-8333-444455556666.JPG', IMG_CPL],
    ['/private/var/mobile/Media/PhotoData/Metadata/PhotoData/CPLAssets/group418/AAAA0000-1111-4222-8333-444455556666.JPG', IMG_CPL.subarray(0, 100)],
    ['/private/var/mobile/Library/SMS/Attachments/ab/12/GUID-1/IMG_1.HEIC', IMG_ATT],
]);
const iosWrapper = path.join(WORK, 'TESTUDID0001.zip');
makeZip(iosWrapper, [
    [iosInnerName, iosInner],
    ['TESTUDID0001_keychain.plist', 'SYNTHETIC KEYCHAIN — must never be opened'],
]);

// ═══ Android export (direct, referenced) ════════════════════════════════
const JPG1 = crypto.randomBytes(1024);
const JPG2 = crypto.randomBytes(1500);
const t0 = 1780000000000;
const contactsDb = makeDb('contacts2.db', `
    CREATE TABLE mimetypes (_id INTEGER PRIMARY KEY, mimetype TEXT);
    CREATE TABLE raw_contacts (_id INTEGER PRIMARY KEY, display_name TEXT);
    CREATE TABLE data (_id INTEGER PRIMARY KEY, raw_contact_id INTEGER, mimetype_id INTEGER, data1 TEXT, data2 TEXT, data3 TEXT);
    INSERT INTO mimetypes VALUES (1, 'vnd.android.cursor.item/phone_v2');
    INSERT INTO raw_contacts VALUES (1, 'Test Contact');
    INSERT INTO data VALUES (1, 1, 1, '555-0101', '2', NULL);
`);
const SMS_DDL = 'CREATE TABLE sms (_id INTEGER PRIMARY KEY, thread_id INTEGER, address TEXT, body TEXT, date INTEGER, type INTEGER);';
const mmsDe = makeDb('mmssms-de.db', SMS_DDL + `
    INSERT INTO sms VALUES (1, 1, '+15550100101', 'hello there', ${t0 + 1000}, 1);
    INSERT INTO sms VALUES (2, 1, '+15550100101', 'reply back', ${t0 + 2000}, 2);
`);
const mmsCe = makeDb('mmssms-ce.db', SMS_DDL + `
    INSERT INTO sms VALUES (5, 7, '+15550100101', 'hello there', ${t0 + 1000}, 1);
    INSERT INTO sms VALUES (6, 7, '(555) 010-0101', 'older one', ${t0}, 1);
    INSERT INTO sms VALUES (7, 8, '+15550100109', 'only in ce', ${t0 + 3000}, 1);
`);
const packagesXml = [
    '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>',
    '<packages>',
    '  <package name="com.example.one" codePath="/data/app/com.example.one-1" version="5" versionName="1.0" userId="10111" installer="com.android.vending" />',
    '  <package name="com.example.two" codePath="/data/app/com.example.two-1" version="7" versionName="2.0" userId="10112" />',
    '</packages>',
].join('\n');

const andName = 'TESTSERIAL01_files_full.zip';
const andZip = path.join(WORK, andName);
const andBuf = makeZip(andZip, [
    ['/vendor/build.prop', 'ro.product.vendor.model=SM-T000\nro.product.vendor.brand=testbrand\nro.vendor.build.version.release=14\nro.vendor.build.security_patch=2024-05-01\n'],
    ['/data/data/com.samsung.android.providers.contacts/databases/contacts2.db', contactsDb],
    // A journal from a DIFFERENT folder than the chosen db — must be dropped.
    ['/data/data/com.android.providers.contacts/databases/contacts2.db-wal', crypto.randomBytes(256)],
    ['/data/user_de/0/com.android.providers.telephony/databases/mmssms.db', mmsDe],
    ['/data/data/com.android.providers.telephony/databases/mmssms.db', mmsCe],
    ['/data/system/packages.xml', packagesXml],
    ['/data/data/com.example.one/files/a.txt', 'x'],
    ['/data/data/com.example.extra/files/b.txt', 'y'],
    ['/data/media/0/DCIM/Camera/IMG_1.jpg', JPG1],
    ['/data/media/0/DCIM/Camera/IMG_2.jpg', JPG2],
    ['/storage/emulated/0/DCIM/Camera/IMG_1.jpg', JPG1],   // same file, second mount
]);
const andSha = sha256(andBuf);
fs.writeFileSync(andZip + '.sha256', andSha + '  ' + andName + '\n');

(async () => {
    // ═══ inspect-path (extraction already on the Evidence tab) ═════════
    console.log('\n[inspect-path]');
    {
        const ip = await call('cellebrite-inspect-path', { filePath: iosWrapper });
        ok('inspect: wrapper recognised as GrayKey', ip && ip.success && ip.sourceTool === 'graykey' && ip.sourcePath === iosWrapper, ip && ip.error);
        ok('inspect: same shape as pick (detection + staging bytes)', ip && ip.detection && ip.detection.kind === 'wrapper'
            && ip.stagingBytes && ip.stagingBytes.imported > 0 && ip.parentDir === path.dirname(iosWrapper));
        ok('inspect: keychain listed as withheld', ip && (ip.detection.withheld || []).some(w => /keychain/i.test(w)));
        const ia = await call('cellebrite-inspect-path', { filePath: andZip });
        ok('inspect: direct Android zip', ia && ia.success && ia.detection && ia.detection.kind === 'direct' && ia.detection.platform === 'android');
        const plainZip = path.join(WORK, 'not-a-phone.zip');
        makeZip(plainZip, [['report.pdf', '%PDF-1.4 synthetic']]);
        const np = await call('cellebrite-inspect-path', { filePath: plainZip });
        ok('inspect: ordinary zip → notRecognised', np && np.success === false && np.notRecognised === true);
        const gone = await call('cellebrite-inspect-path', { filePath: path.join(WORK, 'gone.zip') });
        ok('inspect: missing file → missing', gone && gone.success === false && gone.missing === true);
        const pdf = await call('cellebrite-inspect-path', { filePath: path.join(WORK, 'x.pdf') });
        ok('inspect: other extension refused', pdf && pdf.success === false && pdf.notRecognised === true);
        const rel = await call('cellebrite-inspect-path', { filePath: 'relative\\x.zip' });
        ok('inspect: relative path refused', rel && rel.success === false && /absolute/i.test(rel.error || ''));
        ok('inspect: helper exported', typeof CbMain._internals.inspectPhoneSource === 'function');
    }

    // ═══ iOS ════════════════════════════════════════════════════════════
    console.log('\n[iOS wrapper → other drive]');
    const r = await call('cellebrite-import', {
        sourceTool: 'graykey', sourcePath: iosWrapper, caseNumber: 'GK-TEST-1', caseId: 'c1',
        sourceMode: 'imported', stagingDir: OTHER,
    });
    ok('import succeeded', r && r.success === true, r && (r.error || r.errors));
    const id = r.importId;
    ok('platform ios + sourceTool graykey', r.platform === 'ios' && r.sourceTool === 'graykey', [r.platform, r.sourceTool]);
    ok('progress went through unpacking', stages.includes('unpacking') && stages.includes('done'), [...new Set(stages)]);
    const gk = r.graykey || {};
    const stagedDir = path.join(OTHER, 'Cellebrite', id, 'source');
    ok('staged on the other drive', gk.stagedByViper === true && path.resolve(gk.stagedDir) === path.resolve(stagedDir), gk.stagedDir);
    ok('inner zip unpacked there', fs.existsSync(path.join(stagedDir, iosInnerName)));
    ok('inner zip bytes identical', fs.existsSync(path.join(stagedDir, iosInnerName)) && sha256(fs.readFileSync(path.join(stagedDir, iosInnerName))) === sha256(iosInner));
    ok('keychain withheld, never staged', (gk.withheld || []).some(w => /keychain/.test(w)) && !fs.readdirSync(stagedDir).some(f => /keychain/i.test(f)), gk.withheld);
    ok('hash recorded (no GrayKey hash to compare)', gk.hash && gk.hash.sha256 === sha256(iosInner) && !gk.hash.compared, gk.hash);
    ok('nothing written to the case folder source/', !fs.existsSync(path.join(APP, 'cases', 'GK-TEST-1', 'Cellebrite', id, 'source')));

    const man = JSON.parse(fs.readFileSync(path.join(APP, 'cases', 'GK-TEST-1', 'Cellebrite', id, 'manifest.json'), 'utf8'));
    ok('manifest completed with graykey block', man.status === 'completed' && man.sourceTool === 'graykey' && man.platform === 'ios' && man.graykey && man.graykey.innerName === iosInnerName, [man.status, man.sourceTool, man.platform]);

    const dev = readParsed('GK-TEST-1', id, 'device');
    ok('device: Apple iPhone 14 Plus', dev.device.make === 'Apple' && dev.device.model === 'iPhone 14 Plus' && dev.device.productType === 'iPhone14,8', dev.device);
    ok('device: iOS 17.1 (21B80), udid from file name', dev.device.osVersion === '17.1' && dev.device.osBuild === '21B80' && dev.device.udid === 'TESTUDID0001', dev.device);
    ok('device: name + platform', dev.device.deviceName === 'Test Phone' && dev.device.platform === 'ios');
    ok('device: extraction tool GrayKey', dev.extraction && dev.extraction.tool === 'GrayKey', dev.extraction);
    ok('device: source block', dev.source && dev.source.tool === 'GrayKey' && dev.source.innerName === iosInnerName, dev.source);

    const apps = readParsed('GK-TEST-1', id, 'apps');
    ok('apps: Alpha from Info.plist', (apps.apps || []).some(a => a.packageName === 'com.test.alpha' || a.bundleId === 'com.test.alpha' || a.id === 'com.test.alpha'), apps.apps);

    const contacts = readParsed('GK-TEST-1', id, 'contacts');
    ok('contacts: 1 from AddressBook', contacts.contacts.length === 1 && contacts.contacts[0].displayName === 'Test Person', contacts.contacts);
    const calls = readParsed('GK-TEST-1', id, 'calls');
    ok('calls: 1 from CallHistory', calls.calls.length === 1 && calls.calls[0].number === '555-0101', calls.calls);

    const sms = readParsed('GK-TEST-1', id, 'sms');
    ok('messages: 2, 1 thread', sms.messages.length === 2 && sms.threads.length === 1, [sms.messages.length, sms.threads.length]);
    const withAtt = sms.messages.find(m => (m.attachments || []).length);
    ok('attachment dataPath resolved', withAtt && /^private\/var\/mobile\/Library\/SMS\/Attachments\/ab\/12\/GUID-1\/IMG_1\.HEIC$/.test(withAtt.attachments[0].dataPath), withAtt && withAtt.attachments);

    const wifi = readParsed('GK-TEST-1', id, 'wifi');
    ok('wifi: TestNet', wifi.networks.length === 1 && wifi.networks[0].ssid === 'TestNet', wifi.networks);
    const loc = readParsed('GK-TEST-1', id, 'locations');
    ok('locations: 2 points', loc.points.length === 2, loc.points.length);
    ok('counts recorded', r.counts.sms === 2 && r.counts.contacts === 1 && r.counts.calls === 1 && r.counts.locations === 2, r.counts);

    const media = readParsed('GK-TEST-1', id, 'media');
    ok('media: 3 items (DCIM + iCloud Photos original + attachment)', media.totalCount === 3, media.totalCount);
    const cam = media.items.find(i => i.category === 'camera' && /DCIM/.test(i.entryPath));
    const att = media.items.find(i => i.category === 'attachment');
    const cpl = media.items.find(i => /PhotoData\/CPLAssets\//.test(i.entryPath));
    ok('media: camera + attachment categories', !!cam && !!att, media.items.map(i => i.category));
    ok('media: iCloud Photos original listed as camera', cpl && cpl.category === 'camera' && cpl.entryPath === 'private/var/mobile/Media/PhotoData/CPLAssets/group418/AAAA0000-1111-4222-8333-444455556666.JPG', media.items.map(i => i.entryPath));
    ok('media: PhotoData/Metadata derivative not listed', !media.items.some(i => /PhotoData\/Metadata\//.test(i.entryPath)));
    ok('Photos: iCloud original gets its taken date + favourite', cpl && cpl.capturedAt === '2024-07-04T18:30:00.000Z' && cpl.favorite === true && cpl.photosLibrary === true, cpl);
    ok('graykey block records the file-system size', gk.innerSize === iosInner.length, [gk.innerSize, iosInner.length]);
    ok('media: sourceZip is the staged inner zip', cam && path.resolve(cam.sourceZip) === path.resolve(gk.innerPath));
    ok('Photos: taken date, place, size, Recently Deleted', cam && cam.capturedAt === '2024-06-01T12:00:00.000Z' && cam.gps && cam.gps.lat === 39.5 && cam.width === 4032 && cam.trashed === true && cam.photosLibrary === true, cam);
    ok('attachment linked to its media item', withAtt && att && withAtt.attachments[0].mediaId === att.id, withAtt && withAtt.attachments[0]);

    const rd = await call('cellebrite-media-read', { caseNumber: 'GK-TEST-1', importId: id, mediaId: cam.id });
    ok('media-read returns the exact bytes', rd.success && Buffer.from(rd.buffer, 'base64').equals(IMG_DCIM), rd.error);
    const ufd = CbMain._internals._grayKeyRecordFor('GK-TEST-1', id, gk.innerPath);
    ok('integrity record: basis import (no GrayKey hash)', ufd && ufd.graykey === true && ufd.basis === 'import' && ufd.sha256 === sha256(iosInner), ufd);
    ok('integrity record: wrong zip → null', CbMain._internals._grayKeyRecordFor('GK-TEST-1', id, path.join(WORK, 'other.zip')) === null);

    const del = await call('cellebrite-delete-import', { caseNumber: 'GK-TEST-1', importId: id });
    ok('delete-import ok', del.success === true, del);
    ok('delete removed the case import folder', !fs.existsSync(path.join(APP, 'cases', 'GK-TEST-1', 'Cellebrite', id)));
    ok('delete removed the unpacked copy on the other drive', !fs.existsSync(stagedDir) && !fs.existsSync(path.join(OTHER, 'Cellebrite', id)));
    ok('delete left the original export alone', fs.existsSync(iosWrapper));

    // ═══ Android ═════════════════════════════════════════════════════════
    console.log('\n[Android direct zip, referenced in place]');
    stages.length = 0;
    const a = await call('cellebrite-import', {
        sourceTool: 'graykey', sourcePath: andZip, caseNumber: 'GK-TEST-2', caseId: 'c2', sourceMode: 'referenced',
    });
    ok('import succeeded', a && a.success === true, a && (a.error || a.errors));
    const aid = a.importId;
    const ag = a.graykey || {};
    ok('platform android', a.platform === 'android', a.platform);
    ok('referenced: not staged, hashed in place', ag.stagedByViper === false && path.resolve(ag.innerPath) === path.resolve(andZip) && stages.includes('hashing'), [ag.stagedByViper, ag.innerPath]);
    ok('sidecar hash compared and matches', ag.hash && ag.hash.compared && ag.hash.match === true && ag.hash.expected && ag.hash.expected.sha256 === andSha, ag.hash);

    const am = JSON.parse(fs.readFileSync(path.join(APP, 'cases', 'GK-TEST-2', 'Cellebrite', aid, 'manifest.json'), 'utf8'));
    const kinds = (am.extractedFiles || []).map(f => f.kind);
    ok('WAL from another folder dropped', kinds.includes('contacts2') && !kinds.includes('contacts2-wal'), kinds);
    ok('both SMS copies extracted', kinds.includes('mmssms') && kinds.includes('mmssms-ce'), kinds);

    const ad = readParsed('GK-TEST-2', aid, 'device');
    ok('device: model from vendor build.prop', ad.device.model === 'SM-T000' && ad.device.make === 'testbrand', ad.device);
    ok('device: Android 14, patch level', ad.device.androidVersion === '14' && ad.device.securityPatch === '2024-05-01', ad.device);
    ok('device: serial from file name, platform android', ad.device.serial === 'TESTSERIAL01' && ad.device.platform === 'android', ad.device);
    ok('device: extraction GrayKey full file system', ad.extraction.tool === 'GrayKey' && /Full file system/.test(ad.extraction.type || ''), ad.extraction);

    const aa = readParsed('GK-TEST-2', aid, 'apps');
    ok('apps: from packages.xml', aa.source === 'packages.xml' && aa.apps.length === 2, [aa.source, (aa.apps || []).length]);
    ok('apps: data folder with no package listed is an extra', (aa.extras || []).some(e => (e.packageName || e) === 'com.example.extra'), aa.extras);

    const ac = readParsed('GK-TEST-2', aid, 'contacts');
    ok('contacts: 1 from contacts2.db', ac.contacts.length === 1, ac);

    const as = readParsed('GK-TEST-2', aid, 'sms');
    ok('messages: duplicate collapsed → 4', as.messages.length === 4, as.messages.map(m => m.id + ':' + m.body));
    ok('messages: user_de copy kept for the duplicate', as.messages.some(m => m.id === 'sms-1') && !as.messages.some(m => m.id === 'ce-sms-5'));
    const older = as.messages.find(m => m.body === 'older one');
    ok('messages: ce message joins the matching thread', older && older.threadId === 1, older);
    const t1 = as.threads.find(t => t.threadId === 1);
    ok('threads: thread 1 recounted to 3', t1 && t1.messageCount === 3, as.threads);
    ok('threads: ce-only conversation gets its own thread', as.threads.length === 2 && as.threads.some(t => t.threadId !== 1 && t.messageCount === 1), as.threads);
    ok('sources list both copies', (as.sources || []).includes('mmssms.db') && (as.sources || []).includes('mmssms.db (ce)'), as.sources);

    const amed = readParsed('GK-TEST-2', aid, 'media');
    ok('media: second mount deduped → 2', amed.totalCount === 2 && amed.items.every(i => i.entryPath.startsWith('data/media/0/')), amed.items.map(i => i.entryPath));

    const item = amed.items[0];
    const mv = await call('cellebrite-media-verify', { caseNumber: 'GK-TEST-2', importId: aid, mediaId: item.id });
    ok('media-verify: GrayKey hash as the dump record', mv.success && mv.ufd && mv.ufd.graykey === true && mv.ufd.basis === 'graykey' && mv.ufd.sha256 === andSha, mv.ufd || mv.error);

    let dv = await call('cellebrite-dump-verify', { caseNumber: 'GK-TEST-2', importId: aid, mediaId: item.id, start: true });
    for (let i = 0; i < 100 && dv.success && dv.check && dv.check.state === 'running'; i++) {
        await new Promise(res => setTimeout(res, 50));
        dv = await call('cellebrite-dump-verify', { caseNumber: 'GK-TEST-2', importId: aid, mediaId: item.id });
    }
    ok('dump-verify: whole zip matches the GrayKey hash', dv.success && dv.check && dv.check.state === 'done' && dv.check.match === true, dv.check || dv.error);

    const del2 = await call('cellebrite-delete-import', { caseNumber: 'GK-TEST-2', importId: aid });
    ok('delete-import ok', del2.success === true);
    ok('referenced export left in place', fs.existsSync(andZip) && fs.existsSync(andZip + '.sha256'));

    // ═══ refusals ════════════════════════════════════════════════════════
    console.log('\n[refusals]');
    const notGk = path.join(WORK, 'plain.zip');
    makeZip(notGk, [['notes/readme.txt', 'nothing to see']]);
    const nr = await call('cellebrite-import', { sourceTool: 'graykey', sourcePath: notGk, caseNumber: 'GK-TEST-3' });
    ok('non-GrayKey zip refused', nr.success === false && /not a recognised/i.test(nr.error || ''), nr);
    const ms = await call('cellebrite-import', { sourceTool: 'graykey', sourcePath: path.join(WORK, 'missing.zip'), caseNumber: 'GK-TEST-3' });
    ok('missing file refused', ms.success === false, ms);
    const bs = await call('cellebrite-import', { sourceTool: 'graykey', sourcePath: andZip, caseNumber: 'GK-TEST-3', stagingDir: path.join(WORK, 'nope') });
    ok('missing unpack folder refused', bs.success === false && /unpack folder/i.test(bs.error || ''), bs);

    CbMain._internals._closeDumpReaders();
    process.chdir(os.tmpdir());
    await new Promise(res => setTimeout(res, 100));
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
