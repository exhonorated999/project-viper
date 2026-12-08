/**
 * iOS device parsers — acceptance tests.
 *
 * Synthetic databases and plists only. Every value below is made up
 * ("TestNet", 39.0 / -104.0, test.example bundle IDs, 555 phone numbers).
 * Real GrayKey extractions must never be copied into this file.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\ios-device.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const M = require(path.join(ROOT, 'modules', 'cellebrite', 'ios-device'));
const { APPLE_EPOCH_MS } = require(path.join(ROOT, 'modules', '_shared', 'plist'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-device-test-'));
const SECRET = 'SYNTH-SECRET-' + 'TOKEN-42';

// ── fixture helpers ─────────────────────────────────────────────────────
function xml(body) {
    return Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">' + body + '</plist>', 'utf8');
}
function xv(v) {
    if (v === null) return '<dict/>';
    if (typeof v === 'string') return '<string>' + v + '</string>';
    if (typeof v === 'number') return Number.isInteger(v) ? '<integer>' + v + '</integer>' : '<real>' + v + '</real>';
    if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
    if (v instanceof Date) return '<date>' + v.toISOString().replace(/\.\d{3}Z$/, 'Z') + '</date>';
    if (Buffer.isBuffer(v)) return '<data>' + v.toString('base64') + '</data>';
    if (Array.isArray(v)) return '<array>' + v.map(xv).join('') + '</array>';
    return '<dict>' + Object.keys(v).map(k => '<key>' + k + '</key>' + xv(v[k])).join('') + '</dict>';
}
const plist = (obj) => xml(xv(obj));
const appleSec = (ms) => (ms - APPLE_EPOCH_MS) / 1000;
const T = (iso) => Date.parse(iso);

function makeDb(name, ddl, inserts) {
    const p = path.join(WORK, name);
    try { fs.rmSync(p, { force: true }); } catch (_) {}
    const db = new Sqlite(p);
    try {
        db.exec(ddl);
        if (inserts) inserts(db);
    } finally { db.close(); }
    return p;
}

// ── fixtures ────────────────────────────────────────────────────────────
const accountsDb = makeDb('Accounts3.sqlite', `
    CREATE TABLE ZACCOUNTTYPE (Z_PK INTEGER PRIMARY KEY, ZIDENTIFIER TEXT, ZACCOUNTTYPEDESCRIPTION TEXT);
    CREATE TABLE ZACCOUNT (Z_PK INTEGER PRIMARY KEY, ZUSERNAME TEXT, ZACCOUNTDESCRIPTION TEXT, ZDATE REAL, ZACTIVE INTEGER, ZACCOUNTTYPE INTEGER);
    CREATE TABLE ZACCOUNTPROPERTY (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZKEY TEXT, ZVALUE TEXT);
    INSERT INTO ZACCOUNTTYPE VALUES (1, 'com.apple.account.AppleAccount', 'Apple Account');
    INSERT INTO ZACCOUNTTYPE VALUES (2, 'com.test.mail', 'Test Mail');
    INSERT INTO ZACCOUNT VALUES (10, 'alice@test.example', 'Alice', ${appleSec(T('2024-01-02T00:00:00Z'))}, 1, 1);
    INSERT INTO ZACCOUNT VALUES (11, NULL, 'Work Mail', ${appleSec(T('2023-06-01T00:00:00Z'))}, 0, 2);
    INSERT INTO ZACCOUNTPROPERTY VALUES (1, 10, 'password', '${SECRET}');
`);

const emptyAccountsDb = makeDb('Accounts-empty.sqlite', `CREATE TABLE OTHER (x INTEGER);`);

const knownNetworksXml = plist({
    'wifi.network.ssid.TestNet': {
        SSID: Buffer.from('TestNet', 'utf8'),
        SupportedSecurityTypes: 'WPA2_PSK',
        AddedAt: new Date(T('2024-03-01T10:00:00Z')),
        JoinedBySystemAt: new Date(T('2024-03-02T10:00:00Z')),
        JoinedByUserAt: new Date(T('2024-03-05T10:00:00Z')),
        Hidden: false,
        BSSList: [
            { BSSID: '02:00:00:00:00:01', LastAssociatedAt: new Date(T('2024-03-05T10:00:00Z')) },
            { LEAKY_AP_BSSID: '02:00:00:00:00:02', LastAssociatedAt: new Date(T('2024-03-04T10:00:00Z')) },
        ],
    },
    'wifi.network.ssid.HiddenNet': {
        SSID: Buffer.from('HiddenNet', 'utf8'),
        SupportedSecurityTypes: 'NONE',
        AddedAt: new Date(T('2024-04-01T00:00:00Z')),
        Hidden: true,
        BSSList: [],
    },
});
const legacyWifiPlist = plist({
    Version: 1,
    List: [
        { SSID_STR: 'TestNet', BSSID: '02:00:00:00:00:99', lastJoined: new Date(T('2020-01-01T00:00:00Z')), SecurityMode: 'WPA_PSK' },
        { SSID_STR: 'LegacyNet', BSSID: '02:00:00:00:00:77', lastJoined: new Date(T('2022-02-02T00:00:00Z')), SecurityMode: 2 },
    ],
});

const infoAlpha = plist({ CFBundleIdentifier: 'com.test.alpha', CFBundleDisplayName: 'Alpha', CFBundleShortVersionString: '1.2.3', CFBundleVersion: '9' });
const infoBeta = plist({ CFBundleIdentifier: 'com.test.beta', CFBundleName: 'Beta', CFBundleVersion: '4.5' });
const itunesAlpha = plist({
    'com.apple.iTunesStore.downloadInfo': {
        purchaseDate: new Date(T('2023-09-09T09:09:09Z')),
        accountInfo: { AppleID: 'buyer@test.example', DSPersonID: 12345, FamilyID: 0 },
    },
});
const appStateDb = makeDb('applicationState.db', `
    CREATE TABLE application_identifier_tab (id INTEGER PRIMARY KEY, application_identifier TEXT);
    INSERT INTO application_identifier_tab VALUES (1, 'com.test.alpha');
    INSERT INTO application_identifier_tab VALUES (2, 'com.test.gamma');
    INSERT INTO application_identifier_tab VALUES (3, 'com.test.beta');
`);

const localDb = makeDb('Local.sqlite', `
    CREATE TABLE ZRTLEARNEDLOCATIONOFINTERESTMO (Z_PK INTEGER PRIMARY KEY, ZLOCATIONLATITUDE REAL, ZLOCATIONLONGITUDE REAL, ZPLACECUSTOMLABEL TEXT);
    CREATE TABLE ZRTLEARNEDLOCATIONOFINTERESTVISITMO (Z_PK INTEGER PRIMARY KEY, ZLOCATIONOFINTEREST INTEGER, ZLOCATIONLATITUDE REAL, ZLOCATIONLONGITUDE REAL, ZENTRYDATE REAL, ZEXITDATE REAL);
    INSERT INTO ZRTLEARNEDLOCATIONOFINTERESTMO VALUES (1, 39.0, -104.0, 'Test Place');
    INSERT INTO ZRTLEARNEDLOCATIONOFINTERESTVISITMO VALUES (1, 1, NULL, NULL, ${appleSec(T('2024-05-01T08:00:00Z'))}, ${appleSec(T('2024-05-01T09:00:00Z'))});
    INSERT INTO ZRTLEARNEDLOCATIONOFINTERESTVISITMO VALUES (2, NULL, 39.5, -104.5, ${appleSec(T('2024-05-02T08:00:00Z'))}, NULL);
`);

const cacheDb = makeDb('Cache.sqlite', `
    CREATE TABLE ZRTCLLOCATIONMO (Z_PK INTEGER PRIMARY KEY, ZLATITUDE REAL, ZLONGITUDE REAL, ZTIMESTAMP REAL, ZHORIZONTALACCURACY REAL);
    INSERT INTO ZRTCLLOCATIONMO VALUES (1, 39.2, -104.2, ${appleSec(T('2024-05-03T00:00:00Z'))}, 5.0);
    INSERT INTO ZRTCLLOCATIONMO VALUES (2, 39.1, -104.1, ${appleSec(T('2024-05-01T00:00:00Z'))}, NULL);
    INSERT INTO ZRTCLLOCATIONMO VALUES (3, NULL, -104.3, ${appleSec(T('2024-05-02T00:00:00Z'))}, 9.0);
`);

const photosDb = makeDb('Photos.sqlite', `
    CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZDIRECTORY TEXT, ZFILENAME TEXT, ZDATECREATED REAL, ZLATITUDE REAL, ZLONGITUDE REAL, ZWIDTH INTEGER, ZHEIGHT INTEGER, ZTRASHEDSTATE INTEGER, ZHIDDEN INTEGER, ZFAVORITE INTEGER);
    CREATE TABLE ZADDITIONALASSETATTRIBUTES (Z_PK INTEGER PRIMARY KEY, ZASSET INTEGER, ZORIGINALWIDTH INTEGER, ZORIGINALHEIGHT INTEGER);
    INSERT INTO ZASSET VALUES (1, 'DCIM/100APPLE', 'IMG_0001.HEIC', ${appleSec(T('2024-06-01T12:00:00Z'))}, 39.0, -104.0, 4032, 3024, 0, 0, 1);
    INSERT INTO ZASSET VALUES (2, 'DCIM/100APPLE', 'IMG_0002.JPG', ${appleSec(T('2024-06-02T12:00:00Z'))}, -180, -180, NULL, NULL, 1, 1, 0);
    INSERT INTO ZASSET VALUES (3, 'DCIM/101APPLE', 'IMG_0003.MOV', ${appleSec(T('2024-06-03T12:00:00Z'))}, 0, 0, NULL, NULL, 0, 0, 0);
    INSERT INTO ZADDITIONALASSETATTRIBUTES VALUES (1, 3, 1920, 1080);
`);

const genericPhotosDb = makeDb('Photos-old.sqlite', `
    CREATE TABLE ZGENERICASSET (Z_PK INTEGER PRIMARY KEY, ZDIRECTORY TEXT, ZFILENAME TEXT, ZDATECREATED REAL, ZLATITUDE REAL, ZLONGITUDE REAL, ZTRASHEDSTATE INTEGER, ZHIDDEN INTEGER, ZFAVORITE INTEGER);
    INSERT INTO ZGENERICASSET VALUES (1, 'DCIM/100APPLE', 'IMG_9000.JPG', ${appleSec(T('2019-01-01T00:00:00Z'))}, 39.9, -104.9, 0, 0, 0);
`);

// ═══ 1. Accounts ═══════════════════════════════════════════════════════
console.log('\n[accounts] parseIosAccounts');
{
    const r = M.parseIosAccounts(accountsDb);
    ok('accounts: success with 2 rows', r.success && r.data.length === 2, r);
    const apple = r.data.find(a => a.id === '10');
    ok('accounts: name is ZUSERNAME', apple && apple.name === 'alice@test.example');
    ok('accounts: type is ZACCOUNTTYPE.ZIDENTIFIER', apple && apple.type === 'com.apple.account.AppleAccount');
    ok('accounts: typeLabel is ZACCOUNTTYPEDESCRIPTION', apple && apple.typeLabel === 'Apple Account');
    ok('accounts: createdAt is Apple seconds → ms', apple && apple.createdAt === T('2024-01-02T00:00:00Z'), apple && apple.createdAt);
    ok('accounts: active flag', apple && apple.active === true);
    ok('accounts: hasPassword always false, previousName empty', apple && apple.hasPassword === false && apple.previousName === '');
    const mail = r.data.find(a => a.id === '11');
    ok('accounts: falls back to description when username null', mail && mail.name === 'Work Mail');
    ok('accounts: inactive flag', mail && mail.active === false);
    ok('accounts: credential value never appears in output', !JSON.stringify(r).includes(SECRET));
}
{
    const r = M.parseIosAccounts(path.join(WORK, 'does-not-exist.sqlite'));
    ok('accounts: missing file → success false, no throw', r.success === false && Array.isArray(r.data) && r.errors.length > 0);
    const r2 = M.parseIosAccounts(null);
    ok('accounts: null path → success false, no throw', r2.success === false);
    const r3 = M.parseIosAccounts(emptyAccountsDb);
    ok('accounts: no ZACCOUNT table → success true, empty', r3.success === true && r3.data.length === 0);
    const junk = path.join(WORK, 'not-sqlite.bin');
    fs.writeFileSync(junk, 'this is not a database');
    const r4 = M.parseIosAccounts(junk);
    ok('accounts: non-sqlite file → success false (no throw)', r4.success === false && r4.errors.length > 0);
}

// ═══ 2. Wi-Fi ══════════════════════════════════════════════════════════
console.log('\n[wifi] parseIosWifi');
{
    const r = M.parseIosWifi({ knownNetworks: knownNetworksXml, legacy: legacyWifiPlist });
    ok('wifi: success', r.success === true, r);
    const byS = Object.fromEntries(r.data.map(n => [n.ssid, n]));
    ok('wifi: three distinct SSIDs after merge', r.data.length === 3, r.data.map(n => n.ssid));
    const tn = byS.TestNet;
    ok('wifi: known-networks wins over legacy for TestNet', tn && tn.bssid === '02:00:00:00:00:01', tn);
    ok('wifi: bssidHistory collects BSSID and LEAKY_AP_BSSID', tn && tn.bssidHistory.length === 2 && tn.bssidHistory.includes('02:00:00:00:00:02'));
    ok('wifi: security from SupportedSecurityTypes', tn && tn.security === 'WPA2_PSK');
    ok('wifi: creationTime = AddedAt ms', tn && tn.creationTime === T('2024-03-01T10:00:00Z'));
    ok('wifi: lastConnected = latest JoinedBy* ms', tn && tn.lastConnected === T('2024-03-05T10:00:00Z'));
    ok('wifi: preSharedKeyPresent false, creatorName empty, status empty', tn && tn.preSharedKeyPresent === false && tn.creatorName === '' && tn.status === '');
    ok('wifi: hidden boolean carried through', byS.HiddenNet && byS.HiddenNet.hidden === true && byS.HiddenNet.security === 'NONE');
    const leg = byS.LegacyNet;
    ok('wifi: legacy-only network kept', !!leg && leg.bssid === '02:00:00:00:00:77');
    ok('wifi: legacy numeric SecurityMode mapped', leg && leg.security === 'WPA_PSK');
    ok('wifi: legacy lastConnected ms', leg && leg.lastConnected === T('2022-02-02T00:00:00Z'));
    ok('wifi: every row has the cellebrite keys', r.data.every(n => ['ssid', 'bssid', 'bssidHistory', 'security', 'hidden', 'status', 'autoConnect', 'creationTime', 'lastConnected', 'creatorName', 'preSharedKeyPresent'].every(k => k in n)));
}
{
    const r = M.parseIosWifi({ knownNetworks: null, legacy: null });
    ok('wifi: no inputs → success true, empty, no throw', r.success === true && r.data.length === 0);
    const r2 = M.parseIosWifi(null);
    ok('wifi: null argument → no throw', r2 && typeof r2.success === 'boolean');
    const r3 = M.parseIosWifi({ knownNetworks: Buffer.from('garbage'), legacy: null });
    ok('wifi: unreadable plist → errors, no throw', r3.success === true && r3.errors.length > 0 && r3.data.length === 0);
}

// ═══ 3. Apps ═══════════════════════════════════════════════════════════
console.log('\n[apps] parseIosApps');
{
    const r = M.parseIosApps({
        infoPlists: [{ dir: 'Bundle/Application/AAA', buf: infoAlpha }, { dir: 'Bundle/Application/BBB', buf: infoBeta }],
        itunesMetadata: [{ dir: 'Bundle/Application/AAA', buf: itunesAlpha }],
        applicationStateDb: appStateDb,
    });
    ok('apps: success', r.success === true, r);
    const alpha = r.apps.find(a => a.packageName === 'com.test.alpha');
    const beta = r.apps.find(a => a.packageName === 'com.test.beta');
    ok('apps: displayName = CFBundleDisplayName', alpha && alpha.displayName === 'Alpha');
    ok('apps: version = CFBundleShortVersionString', alpha && alpha.version === '1.2.3');
    ok('apps: displayName falls back to CFBundleName', beta && beta.displayName === 'Beta');
    ok('apps: version falls back to CFBundleVersion', beta && beta.version === '4.5');
    ok('apps: installer App Store only when iTunesMetadata present', alpha && alpha.installer === 'App Store' && beta && beta.installer === '');
    ok('apps: purchaseDate from downloadInfo, ms', alpha && alpha.purchaseDate === T('2023-09-09T09:09:09Z'));
    ok('apps: hasDataOnDisk true, dataPath empty, appleIdHash null', alpha && alpha.hasDataOnDisk === true && alpha.dataPath === '' && alpha.appleIdHash === null);
    ok('apps: purchaser Apple ID / DSID never emitted', !JSON.stringify(r).includes('buyer@test.example') && !JSON.stringify(r).includes('12345'));
    const extras = r.extras.map(x => x.packageName);
    ok('apps: applicationState-only bundle becomes extra', extras.length === 1 && extras[0] === 'com.test.gamma', extras);
    ok('apps: extra flagged __extraOnDisk', r.extras[0].__extraOnDisk === true);
    ok('apps: bundle with Info.plist is not duplicated as extra', !extras.includes('com.test.alpha') && !extras.includes('com.test.beta'));
}
{
    const r = M.parseIosApps({ infoPlists: [], itunesMetadata: [], applicationStateDb: null });
    ok('apps: empty input → success, no apps', r.success === true && r.apps.length === 0 && r.extras.length === 0);
    const r2 = M.parseIosApps({ infoPlists: [{ dir: 'x', buf: Buffer.from('nope') }], itunesMetadata: [], applicationStateDb: path.join(WORK, 'missing.db') });
    ok('apps: unreadable Info.plist + missing state db → errors, no throw', r2.success === true && r2.errors.length >= 2 && r2.apps.length === 0);
    const r3 = M.parseIosApps(null);
    ok('apps: null input → no throw', r3 && typeof r3.success === 'boolean');
}

// ═══ 4. Device identity ════════════════════════════════════════════════
console.log('\n[device] buildIosDevice');
{
    const r = M.buildIosDevice({
        systemVersion: plist({ ProductVersion: '17.5.1', ProductBuildVersion: '21F90', ProductName: 'iPhone OS' }),
        dataArk: plist({ '-DeviceName': 'Test Phone', '-TimeZone': 'America/Denver' }),
        mobileGestalt: plist({ CacheUUID: 'x', CacheVersion: 1, CacheExtra: { hashA: 'iPhone14,8', hashB: 'not-a-product' } }),
        commcenter: plist({ LastKnownICCID: '8901000000000000000', PhoneNumber: '+15550100' }),
        commcenterDevice: plist({ imeis: [{ first: 'IMEI', second: '356000000000001' }, { first: 'IMEI', second: '356000000000002' }], imei_svns: [{ first: 'SVN', second: '01' }, { first: 'SVN', second: '02' }], meid: '99' }),
    }, { deviceId: 'TEST-UDID-0001', extraction: { method: 'graykey' } });
    ok('device: success', r.success === true, r);
    const d = r.device;
    ok('device: make Apple, platform ios, osName iOS', d.make === 'Apple' && d.platform === 'ios' && d.osName === 'iOS');
    ok('device: productType from MobileGestalt scan', d.productType === 'iPhone14,8');
    ok('device: marketing model from table', d.model === 'iPhone 14 Plus');
    ok('device: osVersion / osBuild from SystemVersion', d.osVersion === '17.5.1' && d.osBuild === '21F90');
    ok('device: udid from deviceId, serial empty', d.udid === 'TEST-UDID-0001' && d.serial === '');
    ok('device: imei from imeis[].second pairs (both, svn decoys ignored)', Array.isArray(d.imei) && d.imei.length === 2 && d.imei.includes('356000000000002') && !d.imei.includes('01'));
    ok('device: iccid from commcenter', d.iccid.length === 1 && d.iccid[0] === '8901000000000000000');
    ok('device: phoneNumber from commcenter', d.phoneNumber === '+15550100');
    ok('device: deviceName from data_ark -DeviceName', d.deviceName === 'Test Phone');
    ok('device: timeZone from data_ark when present', d.timeZone === 'America/Denver');
    ok('device: androidVersion null', d.androidVersion === null);
    ok('device: extraction passed through, buildProp null', r.extraction && r.extraction.method === 'graykey' && r.buildProp === null);
}
{
    const r = M.buildIosDevice({ mobileGestalt: plist({ CacheExtra: { h: 'iPhone99,1' } }) }, { deviceId: 'u' });
    ok('device: unknown productType → model falls back to productType', r.device.model === 'iPhone99,1' && r.device.productType === 'iPhone99,1');
    ok('device: missing SystemVersion reported in errors', r.errors.some(e => /SystemVersion/.test(e)));
    ok('device: timeZone empty when absent', r.device.timeZone === '');
}
{
    const r = M.buildIosDevice({}, {});
    ok('device: all-null inputs → success, productType empty, no throw', r.success === true && r.device.productType === '' && r.device.imei.length === 0);
    ok('device: product table has iPhone 11 and 16 families', M.IOS_PRODUCT_NAMES['iPhone12,1'] === 'iPhone 11' && M.IOS_PRODUCT_NAMES['iPhone17,3'] === 'iPhone 16');
    const r2 = M.buildIosDevice(null, null);
    ok('device: null arguments → no throw', r2 && typeof r2.success === 'boolean');
}

// ═══ 5. Locations ══════════════════════════════════════════════════════
console.log('\n[locations] parseIosLocations');
{
    const r = M.parseIosLocations({ cacheDb, localDb });
    ok('locations: success', r.success === true, r);
    ok('locations: two points from Cache.sqlite (NULL-latitude row excluded)', r.points.length === 2, r.points.length);
    ok('locations: points sorted by time', r.points.every((p, i, a) => i === 0 || a[i - 1].t <= p.t));
    const p0 = r.points[0];
    ok('locations: point shape {lat,lng,t,accuracy,source}', p0.lat === 39.1 && p0.lng === -104.1 && p0.t === T('2024-05-01T00:00:00Z') && p0.accuracy === null && p0.source === 'Cache.sqlite', p0);
    ok('locations: accuracy carried when present', r.points.some(p => p.accuracy === 5));
    ok('locations: two visits from Local.sqlite', r.visits.length === 2, r.visits.length);
    const v1 = r.visits.find(v => v.start === T('2024-05-01T08:00:00Z'));
    ok('locations: visit joins LOI for place + coords', v1 && v1.place === 'Test Place' && v1.lat === 39.0 && v1.lng === -104.0 && v1.end === T('2024-05-01T09:00:00Z'), v1);
    const v2 = r.visits.find(v => v.start === T('2024-05-02T08:00:00Z'));
    ok('locations: visit with own coords and no LOI keeps them, place empty, end null', v2 && v2.lat === 39.5 && v2.place === '' && v2.end === null && v2.source === 'Local.sqlite');
}
{
    const r = M.parseIosLocations({ cacheDb: null, localDb: null });
    ok('locations: no DBs → success true, empty, error noted', r.success === true && r.points.length === 0 && r.visits.length === 0 && r.errors.length > 0);
    const r2 = M.parseIosLocations({ cacheDb: path.join(WORK, 'nope.sqlite'), localDb: null });
    ok('locations: missing cache file → error, no throw', r2.success === true && r2.errors.length > 0);
    ok('locations: point cap constant is 200000', M.LOCATION_CAP === 200000);
}

// ═══ 6. Photos ═════════════════════════════════════════════════════════
console.log('\n[photos] parsePhotosSqlite');
{
    const r = M.parsePhotosSqlite(photosDb);
    ok('photos: success', r.success === true, r);
    const k1 = 'private/var/mobile/Media/DCIM/100APPLE/IMG_0001.HEIC';
    const a1 = r.data[k1];
    ok('photos: keyed by private/var/mobile/Media/<dir>/<file>', !!a1);
    ok('photos: created = ZDATECREATED ms', a1 && a1.created === T('2024-06-01T12:00:00Z'));
    ok('photos: coords kept, favorite flag', a1 && a1.lat === 39.0 && a1.lng === -104.0 && a1.favorite === true && a1.trashed === false && a1.hidden === false);
    ok('photos: width/height from ZASSET', a1 && a1.width === 4032 && a1.height === 3024);
    const a2 = r.data['private/var/mobile/Media/DCIM/100APPLE/IMG_0002.JPG'];
    ok('photos: -180/-180 sentinel → null coords', a2 && a2.lat === null && a2.lng === null);
    ok('photos: trashed and hidden flags', a2 && a2.trashed === true && a2.hidden === true);
    ok('photos: null width falls back to ZADDITIONALASSETATTRIBUTES', r.data['private/var/mobile/Media/DCIM/101APPLE/IMG_0003.MOV'].width === 1920);
    ok('photos: 0/0 sentinel → null coords', r.data['private/var/mobile/Media/DCIM/101APPLE/IMG_0003.MOV'].lat === null);
    ok('photos: three entries', Object.keys(r.data).length === 3);
}
{
    const r = M.parsePhotosSqlite(genericPhotosDb);
    ok('photos: older ZGENERICASSET table supported', r.success === true && !!r.data['private/var/mobile/Media/DCIM/100APPLE/IMG_9000.JPG']);
    const g = r.data['private/var/mobile/Media/DCIM/100APPLE/IMG_9000.JPG'];
    ok('photos: older table coords and missing dims → null', g && g.lat === 39.9 && g.width === null && g.height === null);
    const r2 = M.parsePhotosSqlite(path.join(WORK, 'nope-photos.sqlite'));
    ok('photos: missing file → success false, no throw', r2.success === false && r2.errors.length > 0);
}

// ─── cleanup ───────────────────────────────────────────────────────────
try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (_) {}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
