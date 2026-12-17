/**
 * Mobile Parser — adapters, module (fake engines) and wording guards.
 * Synthetic data only.
 *
 *   node modules\mobile-parser\__tests__\mobile-parser.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const MP = path.join(ROOT, 'modules', 'mobile-parser');

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

// localStorage shim for the module's notes layer.
const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};

const A = require(path.join(MP, 'mp-adapters.js'));
const MobileParserModule = require(path.join(MP, 'mp-module.js'));

// Engine flag-key helpers, lifted from the engine source (it needs a browser).
const cbSrc = fs.readFileSync(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-module.js'), 'utf8');
function liftStatic(name) {
    const m = new RegExp('static ' + name + '\\((\\w+)\\) \\{\\s*return (`[^`]*`);\\s*\\}').exec(cbSrc);
    if (!m) return null;
    return new Function(m[1], 'return ' + m[2] + ';');
}
const locVisitKey = liftStatic('locVisitKey');
const locPointKey = liftStatic('locPointKey');

// ─── synthetic engine data ──────────────────────────────────────────────
const T0 = Date.UTC(2026, 0, 2, 3, 4, 5);
const cbImp = {
    id: 'imp_gk1', sourceTool: 'graykey', platform: 'ios', createdAt: '2026-11-01T10:00:00Z',
    originalSourcePath: 'D:\\Exports\\Test Phone.zip', sourcePath: 'C:\\cases\\X\\extracted',
    deviceLabel: 'Test iPhone',
    counts: { contacts: 2, sms: 3, calls: 0, locations: 2, wifi: 1, media: 1, accounts: 1, apps: 2 },
    flagged: { sms: ['m2'], locations: [], apps: ['com.example.gone'] },
};
const cbSurfaces = {
    contacts: { contacts: [
        { id: 'c1', displayName: 'Alex Sample', phones: [{ number: '+1 (555) 010-0001' }], emails: [] },
        { id: 'c2', displayName: '(no name)', phones: [], emails: [{ address: 'x@example.test' }] },
    ] },
    sms: { messages: [
        { id: 'm1', timestamp: T0, direction: 'incoming', address: '5550100001', body: 'hello', kind: 'sms' },
        { id: 'm2', timestamp: T0 + 60000, direction: 'outgoing', address: '+15550100001', body: 'reply', kind: 'sms' },
        { id: 'm3', timestamp: T0 + 86400000, direction: 'incoming', address: '5550100002', body: 'other', kind: 'imessage' },
    ], errors: ['chat.db: one table could not be read'] },
    calls: { calls: [] },
    locations: {
        visits: [{ start: T0, end: T0 + 3600000, lat: 39.1234567, lng: -104.7654321, place: 'Somewhere' }],
        points: [{ t: T0 + 5000, lat: 39.2, lng: -104.8, accuracy: 12.4, source: 'Cache.sqlite' }],
    },
    wifi: { networks: [{ ssid: 'TestNet', bssid: 'aa:bb:cc:dd:ee:ff', security: 'WPA2', lastConnected: T0, preSharedKey: 'secret!' }] },
    media: { items: [{ id: 'md1', filename: 'IMG_0001.JPG', mime: 'image/jpeg', type: 'image', size: 2048, capturedAt: T0, entryPath: 'private/var/mobile/Media/DCIM/IMG_0001.JPG', sourceZip: 'D:\\Exports\\Test Phone.zip' }] },
    accounts: { accounts: [{ id: 'a1', type: 'com.example', name: 'user@example.test' }] },
    apps: { apps: [{ packageName: 'com.example.app', displayName: 'Example', version: '1.0' }], extras: [{ packageName: 'com.example.app' }, { packageName: 'com.example.extra', __extraOnDisk: true }] },
    device: { device: { make: 'Apple', model: 'iPhone', serial: '', imei: 'unknown' }, extraction: { tool: 'GrayKey' } },
};

const dpImp = {
    id: 'dp1', format: 'csv', importedAt: '2026-11-02T10:00:00Z', folderPath: 'E:\\DP\\Export1', label: 'DP Phone',
    contacts: [{ no: 1, uuid: 'u-1', name: 'Sam Example', phones: [{ number: '555-010-0003' }] }],
    messages: [
        { no: 7, uid: 'msg-7', timestamp: '2026-01-02 08:09:10', timestampIso: '2026-01-02T15:09:10Z', direction: 'Received', address: '5550100003', text: 'dp hi' },
        { no: 8, uid: 'msg-8', timestamp: '01/03/2026 9:00 AM', direction: 'Sent', address: '5550100003', text: 'dp bye' },
    ],
    calls: [{ no: 11, uid: '', timestamp: '2026-01-04 10:00:00', direction: 'Outgoing', number: '5550100003', duration: 65 }],
    media: [{ no: 3, sha256: 'ab'.repeat(32), fileName: 'p.jpg', mediaType: 'photo', previewPath: 'media/p.jpg', sizeBytes: 100 }],
    apps: [{ no: 4, appId: 'com.dp.app', displayName: 'DP App' }],
    flagged: { calls: ['11'], calendar: ['x'] },
    deviceInfo: { make: 'Samsung', model: '' },
};

// ─── adapters: summaries + coverage ─────────────────────────────────────
console.log('summaries');
const sCb = A.summarizeCellebrite(cbImp);
const sDp = A.summarizeDatapilot(dpImp);
ok('GrayKey summary: vendor/chip/platform', sCb.vendor === 'graykey' && sCb.chip === 'GK' && sCb.platform === 'ios' && sCb.id === 'cb:imp_gk1');
ok('GrayKey source is the original zip, not the extracted folder', sCb.sourcePath === cbImp.originalSourcePath && sCb.extractedPath === cbImp.sourcePath);
ok('GrayKey noteKey is keyed by the source file (survives a new import id)', sCb.noteKey === A.summarizeCellebrite(Object.assign({}, cbImp, { id: 'imp_other' })).noteKey);
ok('legacy Cellebrite import defaults to Android with a stated basis', (() => { const s = A.summarizeCellebrite({ id: 'x', ufdxPath: 'a.ufdx', counts: {} }); return s.vendor === 'cellebrite' && s.chip === 'CB' && s.platform === 'android' && /Android/.test(s.platformBasis); })());
ok('DataPilot summary: DP chip, CSV, label', sDp.chip === 'DP' && sDp.format === 'CSV' && sDp.label === 'DP Phone' && sDp.id === 'dp:dp1');
ok('coverage: 0 is "zero", not "not-parsed"', A.coverage(sCb, 'call').state === 'zero' && A.coverage(sCb, 'call').count === 0);
ok('coverage: missing count is "not-parsed"', A.coverage(A.summarizeCellebrite({ id: 'y', counts: {} }), 'call').state === 'not-parsed');
ok('coverage: DataPilot has no locations/accounts (not parsed)', A.coverage(sDp, 'location').state === 'not-parsed' && A.coverage(sDp, 'account').state === 'not-parsed');
ok('coverage: DataPilot CSV has no Wi-Fi list (not parsed)', A.coverage(sDp, 'wifi').state === 'not-parsed');
ok('coverage: DPX counts Wi-Fi', A.coverage(A.summarizeDatapilot(Object.assign({}, dpImp, { format: 'dpx', wifiNetworks: [] })), 'wifi').state === 'zero');
ok('empty text says the device may still have had some', /does not mean the device had none/.test(A.emptyStateText('call', 'zero')));
ok('not-parsed text names the importer', /did not parse Calls/.test(A.emptyStateText('call', 'not-parsed')));

// ─── adapters: Cellebrite / GrayKey records ─────────────────────────────
console.log('cellebrite records');
const cite = (section, it) => (section === 'sms' && it.id === 'm1' ? { record: { member: 'sms.db', table: 'message', rowid: 42 } } : null);
const recs = {};
for (const kind of A.KIND_ORDER) recs[kind] = A.cellebriteRecords(kind, cbSurfaces[A.KINDS[kind].cb], { summary: sCb, citationFor: cite });
ok('every kind returns records (calls: 0)', recs.contact.length === 2 && recs.message.length === 3 && recs.call.length === 0 && recs.location.length === 2
    && recs.wifi.length === 1 && recs.media.length === 1 && recs.account.length === 1 && recs.app.length === 2, A.KIND_ORDER.map(k => recs[k].length));
const allCb = [].concat(...A.KIND_ORDER.map(k => recs[k]));
ok('every record has a provenance chip and a locator', allCb.every(r => r.provenance && r.provenance.chip === 'GK' && r.provenance.locator));
ok('every record carries the engine row (src) for its Source button', allCb.every(r => r.src && typeof r.src === 'object'));
ok('record ids are unique per kind', A.KIND_ORDER.every(k => new Set(recs[k].map(r => r.recordId)).size === recs[k].length));
ok('record ids are stable across loads', JSON.stringify(A.cellebriteRecords('location', cbSurfaces.locations, { summary: sCb }).map(r => r.recordId)) === JSON.stringify(recs.location.map(r => r.recordId)));
ok('"(no name)" placeholder is not shown as a name', recs.contact[1].cells.name === '');
ok('locator names member, table and row when the reader recorded it', recs.message[0].provenance.locator === 'sms.db › message › row 42');
ok('locator says so when the row was not recorded', /not recorded/.test(recs.message[1].provenance.locator));
ok('UTC time display + basis', recs.message[0].time.display === '2026-01-02 03:04:05 UTC' && recs.message[0].time.basis === 'utc');
ok('direction normalised', recs.message[0].cells.dir === '← in' && recs.message[1].cells.dir === '→ out');
ok('person key matches across number formats', recs.message[0].personKey === recs.message[1].personKey && recs.message[0].personKey === 'tel:5550100001');
ok('Wi-Fi password is never copied into shown fields', !('preSharedKey' in recs.wifi[0].raw) && !JSON.stringify([recs.wifi[0].raw, recs.wifi[0].fields, recs.wifi[0].cells, recs.wifi[0].search]).includes('secret!'));
ok('apps: duplicates between the list and on-disk extras are merged', recs.app.map(r => r.flag.key).join(',') === 'com.example.app,com.example.extra');
ok('media record has a preview handle, no picture loaded', recs.media[0].media && recs.media[0].media.isImage === true && !recs.media[0].media.url);
ok('media locator is zip › entry', recs.media[0].provenance.locator === 'Test Phone.zip › private/var/mobile/Media/DCIM/IMG_0001.JPG');

console.log('cellebrite flag keys match the engine');
ok('engine key helpers lifted from cellebrite-module.js', typeof locVisitKey === 'function' && typeof locPointKey === 'function');
const visit = recs.location.find(r => r.cells.label.startsWith('Visit'));
const point = recs.location.find(r => r.cells.label === 'Point');
ok('visit flag key === CellebriteModule.locVisitKey', locVisitKey && visit.flag.key === locVisitKey(cbSurfaces.locations.visits[0]), visit && visit.flag.key);
ok('point flag key === CellebriteModule.locPointKey', locPointKey && point.flag.key === locPointKey(cbSurfaces.locations.points[0]), point && point.flag.key);
ok('flag sections are the engine sections', recs.message[0].flag.section === 'sms' && recs.location[0].flag.section === 'locations' && recs.app[0].flag.section === 'apps');
ok('message/contact/media/account keys are String(id)', recs.message[1].flag.key === 'm2' && recs.contact[0].flag.key === 'c1' && recs.media[0].flag.key === 'md1' && recs.account[0].flag.key === 'a1');
ok('wifi key is ssid::bssid', recs.wifi[0].flag.key === 'TestNet::aa:bb:cc:dd:ee:ff');
ok('importer notes are passed through as given', A.cellebriteNotes('message', cbSurfaces.sms)[0].text === 'chat.db: one table could not be read');

// ─── adapters: DataPilot records ────────────────────────────────────────
console.log('datapilot records');
const dp = {};
for (const kind of A.KIND_ORDER) dp[kind] = A.datapilotRecords(kind, dpImp, { summary: sDp });
ok('DataPilot record counts', dp.contact.length === 1 && dp.message.length === 2 && dp.call.length === 1 && dp.media.length === 1 && dp.app.length === 1 && dp.location.length === 0);
ok('DataPilot time is shown exactly as stored', dp.message[0].time.display === '2026-01-02 08:09:10' && dp.message[0].time.basis === 'device-local');
ok('derived UTC is offered separately', dp.message[0].time.derivedUtc === '2026-01-02 15:09:10 UTC');
ok('unparseable device time is still shown, with no derived UTC', dp.message[1].time.display === '01/03/2026 9:00 AM' && !dp.message[1].time.derivedUtc);
ok('contact name matched by VIPER is labelled as such', dp.message[0].person === 'Sam Example' && dp.message[0].fields.some(f => f[0] === 'Contact name' && /matched by VIPER/.test(f[2])));
ok('DP flag keys match datapilot-module (messages uid, calls/contacts/apps no, media sha256)',
    dp.message[0].flag.key === 'msg-7' && dp.call[0].flag.key === '11' && dp.contact[0].flag.key === '1' && dp.app[0].flag.key === '4' && dp.media[0].flag.key === 'ab'.repeat(32));
ok('DP flag sections', dp.message[0].flag.section === 'messages' && dp.call[0].flag.section === 'calls');
ok('DP rows carry the DP chip and the engine row', [].concat(dp.contact, dp.message, dp.call, dp.media, dp.app).every(r => r.provenance.chip === 'DP' && r.src));
ok('DP call without uid falls back to no for the record id', dp.call[0].recordId === 'call:11');

// ─── app records (DataPilot appRecords + VIPER's own app data surface) ──
console.log('app records');
ok('App records kind: own nav group, timed, both engines', A.KINDS.appdata && A.KINDS.appdata.group === 'apps' && A.GROUPS.some(g => g.id === 'apps' && g.kinds.includes('appdata'))
    && A.TIMED_KINDS.includes('appdata') && A.KIND_ORDER.includes('appdata') && A.KINDS.appdata.dpFlag === 'appRecords' && A.KINDS.appdata.cbFlag === 'appdata');
ok('DP CSV: app records not parsed (null), DPX without the list: not parsed', A.coverage(sDp, 'appdata').state === 'not-parsed'
    && A.coverage(A.summarizeDatapilot(Object.assign({}, dpImp, { format: 'dpx' })), 'appdata').state === 'not-parsed');
const dpxImp = Object.assign({}, dpImp, { format: 'dpx', appRecords: [
    { no: 1, uid: 'app_E1', app: 'Chrome', group: 'Searches', time: '2026-01-05T17:00:00.000Z', _timeKey: 'Date', fields: { 'Search': 'weather tomorrow', 'Date': '2026-01-05 10:00:00', 'URL': 'https://search.example/?q=weather' } },
    { no: 2, uid: 'app_E2', app: 'Notes', group: 'Notes', time: '2026-01-06T01:02:03.000Z', _timeKey: 'Modified (UTC)', fields: { 'Title': 'Shopping', 'Modified (UTC)': '2026-01-06 01:02:03' } },
    { no: 3, uid: '', app: 'Maps', group: '', time: '', _timeKey: '', fields: { 'Latitude': '39.1', 'Longitude': '-104.2' } },
] });
const sDpx = A.summarizeDatapilot(dpxImp);
ok('DPX counts app records', A.coverage(sDpx, 'appdata').state === 'imported' && sDpx.counts.appdata === 3);
const dpa = A.datapilotRecords('appdata', dpxImp, { summary: sDpx });
ok('DP app records: one per record, DP chip, engine row kept', dpa.length === 3 && dpa.every(r => r.provenance.chip === 'DP' && r.src && r.kind === 'appdata'));
ok('DP app record flag key matches DataPilot\'s own (appRecords, uid else no)', dpa[0].flag.section === 'appRecords' && dpa[0].flag.key === 'app_E1' && dpa[2].flag.key === '3');
ok('DP title follows DataPilot\'s order (search before URL)', dpa[0].cells.title === 'weather tomorrow' && dpa[0].cells.detail === 'https://search.example/?q=weather', dpa[0].cells);
ok('DP device-local time shown as stored, UTC derived separately', dpa[0].time.display === '2026-01-05 10:00:00' && dpa[0].time.basis === 'device-local' && dpa[0].time.derivedUtc === '2026-01-05 17:00:00 UTC');
ok('DP "(UTC)" field is UTC with that basis named', dpa[1].time.basis === 'utc' && /\(UTC\)/.test(dpa[1].time.basisLabel) && dpa[1].time.display === '2026-01-06 01:02:03 UTC');
ok('DP record with no time has none (not invented)', dpa[2].time === null && dpa[2].cells.when === '' && dpa[2].cells.title === '39.1, -104.2');
ok('DP every stored field is listed, the time field is marked', dpa[0].fields.some(f => f[0] === 'Search' && f[1] === 'weather tomorrow') && dpa[0].fields.some(f => f[0] === 'Date' && /time VIPER uses/.test(f[2])));
ok('DP category is the DataPilot group; empty stays empty', dpa[0].category === 'Searches' && dpa[2].category === '');
ok('DP app records are searchable by any field', dpa[0].search.includes('search.example') && dpa[1].search.includes('shopping'));
const cbApp = { records: [
    { id: 'chrome:v:5', app: 'Chrome', appId: 'com.android.chrome', category: 'Web history', title: 'Example Domain', url: 'https://example.test/', timestamp: T0, timeLabel: 'Visit time',
      fields: [['visit_time (as stored, microseconds since 1601-01-01 UTC)', '13412345678000000']], member: 'app_chrome/Default/History', table: 'visits', rowid: 5 },
    { id: 'chrome:s:1', app: 'Chrome', category: 'Web search', title: 'pizza near me', timestamp: null, member: 'app_chrome/Default/History', table: 'keyword_search_terms' },
    { id: '', app: 'x' }, null,
] };
const cba = A.cellebriteRecords('appdata', cbApp, { summary: sCb });
ok('CB app data: rows without an id are skipped', cba.length === 2);
ok('CB app data: locator is member › table › row', cba[0].provenance.locator === 'app_chrome/Default/History › visits › row 5' && cba[0].provenance.chip === 'GK');
ok('CB app data: row not recorded is said', /not recorded/.test(cba[1].provenance.locator));
ok('CB app data: title then URL as detail; stored value kept beside the UTC conversion', cba[0].cells.title === 'Example Domain' && cba[0].cells.detail === 'https://example.test/'
    && cba[0].fields.some(f => /as stored/.test(f[0]) && f[1] === '13412345678000000') && cba[0].fields.some(f => f[0] === 'Visit time (UTC)' && /Converted to UTC by VIPER/.test(f[2])));
ok('CB app data: no time → none', cba[1].time === null && cba[1].cells.when === '');
ok('CB app data: flag section appdata, key = id', cba[0].flag.section === 'appdata' && cba[0].flag.key === 'chrome:v:5' && cba[0].recordId === 'appdata:chrome:v:5');
ok('CB counts.appdata missing → not parsed; 0 → zero', A.coverage(sCb, 'appdata').state === 'not-parsed'
    && A.coverage(A.summarizeCellebrite(Object.assign({}, cbImp, { counts: { appdata: 0 } })), 'appdata').state === 'zero');
ok('app records count in the activity by day', A.activityByDay({ appdata: dpa }).days.length === 2);
const chatThreads = A.threadsOf(A.datapilotRecords('message', Object.assign({}, dpImp, { messages: [
    { no: 1, uid: 'g1', chatUuid: 'C1', chatTitle: 'Weekend plans', timestamp: '2026-01-02 08:00:00', timestampIso: '2026-01-02T15:00:00Z', direction: 'Received', address: '5550100003', text: 'a' },
    { no: 2, uid: 'g2', chatUuid: 'C1', chatTitle: 'Weekend plans', timestamp: '2026-01-02 08:01:00', timestampIso: '2026-01-02T15:01:00Z', direction: 'Received', address: '5550100004', text: 'b' },
    { no: 3, uid: 'g3', chatUuid: 'C2', chatTitle: '', timestamp: '2026-01-02 08:02:00', timestampIso: '2026-01-02T15:02:00Z', direction: 'Received', address: '5550100005', text: 'c' },
] }), { summary: sDp }));
ok('DataPilot chat name leads the conversation label; people kept', chatThreads.find(t => t.key === 'chat:C1').label === 'Weekend plans' && chatThreads.find(t => t.key === 'chat:C1').people.length === 2);
ok('no chat name → people label', chatThreads.find(t => t.key === 'chat:C2').label === '5550100005' && chatThreads.find(t => t.key === 'chat:C2').title === '');
const igRecs = A.cellebriteRecords('message', { messages: [
    { id: 'ig-4', kind: 'instagram', app: 'Instagram', source: 'direct.db', threadId: 'ig:340282366841710300949128100000000001', threadName: 'Synthetic Group',
      address: 'synthetic_user', personKey: 'instagram:1000000001', direction: 'in', timestamp: T0, body: 'hey', contentType: 'text',
      fields: [['Time (messages.timestamp)', '1767323045000000', 'As stored: microseconds since 1970-01-01 UTC']], member: 'data/data/com.instagram.android/databases/direct.db', table: 'messages', rowid: 4 },
    { id: 'ig-5', kind: 'instagram', app: 'Instagram', source: 'direct.db', threadId: 'ig:340282366841710300949128100000000001', threadName: 'Synthetic Group',
      address: 'Instagram user id 1000000002', personKey: 'instagram:1000000002', direction: 'out', timestamp: T0 + 1000, body: '', contentType: 'media_share', fields: [] },
] }, { summary: sCb, citationFor: (s, m) => ({ memberHints: ['direct.db'], record: { member: 'direct.db', table: 'messages', rowid: Number(String(m.id).slice(3)) } }) });
ok('Instagram message: service is the app (chat channel)', igRecs[0].cells.service === 'Instagram' && A.channelOf(igRecs[0]) === 'chat');
ok('Instagram message: person key from the stored user id (never a phone-number match)', igRecs[0].personKey === 'instagram:1000000001' && igRecs[1].personKey === 'instagram:1000000002');
ok('Instagram message: chat name labels the conversation', (() => { const t = A.threadsOf(igRecs); return t.length === 1 && t[0].label === 'Synthetic Group'; })());
ok('Instagram message: no text → type said plainly, not invented', igRecs[1].cells.preview === '(media_share, no text stored)' && igRecs[1].text === '');
ok('Instagram message: stored time kept beside UTC', igRecs[0].fields.some(f => /messages\.timestamp/.test(f[0]) && f[1] === '1767323045000000') && igRecs[0].fields.some(f => f[0] === 'Time (UTC)'));
ok('Instagram message: locator direct.db › messages › row', igRecs[0].provenance.locator === 'direct.db › messages › row 4');
ok('SMS records keep their old service label and key', recs.message[0].cells.service === recs.message[0].src.kind.toUpperCase() || recs.message[0].cells.service === '');

// ─── messages as conversations ──────────────────────────────────────────
console.log('conversations');
ok('CB message carries full text, direction and attachment count', recs.message[0].text === 'hello' && recs.message[0].dir === 'in' && recs.message[1].dir === 'out' && recs.message[0].attachments === 0);
ok('DP message carries full text and direction', dp.message[0].text === 'dp hi' && dp.message[0].dir === 'in' && dp.message[1].dir === 'out');
ok('DP unknown direction becomes empty (shown as "direction not recorded")',
    A.datapilotRecords('message', Object.assign({}, dpImp, { messages: [{ no: 1, uid: 'q', timestamp: '', direction: '', address: '1', text: 'x' }] }), { summary: sDp })[0].dir === '');
const longText = 'line one\n' + 'x'.repeat(500);
const longRec = A.cellebriteRecords('message', { messages: [{ id: 'L', timestamp: T0, direction: 'in', address: '5550100009', body: longText }] }, { summary: sCb })[0];
ok('full text is kept (preview is shortened, text is not)', longRec.text === longText && longRec.cells.preview.length < longText.length);
const th = A.threadsOf(recs.message);
ok('threads group by the other party when no thread id was recorded', th.length === 2 && th.find(t => t.key === 'tel:5550100001').count === 2, th.map(t => t.key + ':' + t.count));
ok('newest conversation first', th[0].key === 'tel:5550100002');
ok('messages inside a conversation run oldest first', th[1].records.map(r => r.text).join() === 'hello,reply' && th[1].last.text === 'reply');
ok('thread label is the other party', th[0].label === '5550100002' && th[0].people.join() === '5550100002');
ok('same number in two formats is one person (shown in its first/most used form)', th[1].people.length === 1 && th[1].label === '5550100001', th[1].people);
const thId = A.threadsOf(A.cellebriteRecords('message', { messages: [
    { id: 'a', threadId: 9, timestamp: T0, direction: 'in', address: '5550100001', body: '1' },
    { id: 'b', threadId: 9, timestamp: T0 + 1, direction: 'in', address: '5550100002', body: '2' },
    { id: 'c', threadId: 9, timestamp: T0 + 2, direction: 'in', address: '5550100002', body: '3' },
] }, { summary: sCb }));
ok('the tool\'s thread id wins over the address (group chat)', thId.length === 1 && thId[0].key === 'thread:9' && thId[0].count === 3);
ok('group label lists people, most messages first', thId[0].people.join() === '5550100002,5550100001');
const many = A.threadsOf([1, 2, 3, 4, 5].map(i => ({ kind: 'message', recordId: 'g' + i, threadKey: 'chat:g', person: 'P' + i, time: null })));
ok('more than three people: "a, b, c +N"', many[0].label === 'P1, P2, P3 +2');
ok('no address at all: said plainly', A.threadsOf([{ kind: 'message', recordId: 'z', threadKey: '', personKey: '', person: '', time: null }])[0].label === '(no address recorded)');
ok('threadsOf ignores other kinds', A.threadsOf([].concat(recs.contact, recs.message)).reduce((n, t) => n + t.count, 0) === 3);
const mo = A.messageOrder([
    { id: 1, time: null }, { id: 2, time: { ms: 5, raw: 'b' } }, { id: 3, time: { ms: 2, raw: 'z' } },
    { id: 4, time: { ms: null, raw: '2026-01-01' } }, { id: 5, time: { ms: 2, raw: 'a' } }, { id: 6, time: null },
]);
ok('messageOrder: time, then stored value, then import order; untimed last', mo.map(r => r.id).join() === '5,3,2,1,6,4', mo.map(r => r.id));

// ─── media gallery + EXIF ───────────────────────────────────────────────
console.log('gallery');
ok('mediaTypeOf: type, MIME, then file name', A.mediaTypeOf('image', '', '') === 'photo' && A.mediaTypeOf('', 'video/mp4', '') === 'video'
    && A.mediaTypeOf('thumbnail', '', '') === 'photo' && A.mediaTypeOf('', '', 'a.HEIC') === 'photo' && A.mediaTypeOf('', '', 'b.mov') === 'video'
    && A.mediaTypeOf('', '', 'c.m4a') === 'audio' && A.mediaTypeOf('', '', 'd.pdf') === 'other' && A.mediaTypeOf('document', 'application/pdf', 'x.jpg') === 'other');
ok('sortableMs: instants, ISO with zone, zone-less read as written, never guessed',
    A.sortableMs(T0) === T0 && A.sortableMs('2026-01-02T03:04:05.000Z') === T0 && A.sortableMs('2026:01:02 03:04:05') === T0
    && A.sortableMs('2026-01-02 03:04:05') === T0 && A.sortableMs('01/02/2026 3:04:05 AM') === T0 && A.sortableMs('01/02/2026 3:04 PM') === Date.UTC(2026, 0, 2, 15, 4)
    && A.sortableMs('12/02/2026 12:00 AM') === Date.UTC(2026, 11, 2, 0, 0) && A.sortableMs('2026-01-02T03:04:05+02:00') === T0 - 2 * 3600000
    && A.sortableMs('yesterday') === null && A.sortableMs('') === null && A.sortableMs(0) === null && A.sortableMs('2026-13-01') === null);
const g0 = recs.media[0].gallery;
ok('CB media: gallery facts from the index (taken = EXIF date kept at import)', g0.type === 'photo' && g0.takenMs === T0 && g0.takenText === '2026-01-02 03:04:05 UTC' && /import index/.test(g0.takenLabel) && g0.modifiedMs === null);
const dpEx = Object.assign({}, dpImp, {
    media: dpImp.media.concat([{ no: 9, sha256: 'cd'.repeat(32), fileName: 'v.mp4', mediaType: 'video', sizeBytes: 5, lastModified: '01/05/2026 1:00 PM' }]),
    photoExifByHash: { ['ab'.repeat(32)]: { imageTakenDate: '2026:01:03 10:00:00', make: 'Samsung', model: 'SM-X', dimension: '4000 x 3000', gps: { lat: 39.5, lng: -104.25 }, raw: { 'Image Taken Date': '2026:01:03 10:00:00', 'Latitude': '39° 30\' 0"' } } },
});
const dpm = A.datapilotRecords('media', dpEx, { summary: sDp });
ok('DP media: EXIF found by sha256; taken from DataPilot\'s EXIF listing', dpm[0].gallery.exifDp && dpm[0].gallery.takenMs === Date.UTC(2026, 0, 3, 10) && dpm[0].gallery.takenText === '2026:01:03 10:00:00' && dpm[0].gallery.dimension === '4000 x 3000');
ok('DP media: video with only a modified date', dpm[1].gallery.type === 'video' && dpm[1].gallery.takenMs === null && dpm[1].gallery.modifiedMs === Date.UTC(2026, 0, 5, 13));
const mk = (id, type, taken, modified, name) => ({ recordId: id, cells: { name: name || id }, search: (name || id).toLowerCase(), gallery: A.galleryOf({ type, taken, modified }) });
const pool = [
    mk('a', 'image', '2026:01:02 10:00:00', null), mk('b', 'image', '2026:01:02 09:00:00', null), mk('c', 'video', null, Date.UTC(2026, 0, 4)),
    mk('d', 'image', null, null, 'zz.jpg'), mk('e', 'audio', '2026:01:01 08:00:00', null), mk('f', 'image', null, null, 'aa.jpg'),
];
const go = A.galleryOrder(pool, {});
ok('galleryOrder default: taken else modified, newest first, grouped by day', go.groups.map(g => g.key + ':' + g.items.map(x => x.r.recordId).join('')).join(' ') === '2026-01-04:c 2026-01-02:ab 2026-01-01:e :fd', go.groups.map(g => g.key + ':' + g.items.map(x => x.r.recordId).join('')));
ok('galleryOrder: each item says which date placed it', go.groups[0].items[0].basis === 'modified' && go.groups[1].items[0].basis === 'taken');
ok('galleryOrder: undated last, by name, in a group that says so', go.undated === 2 && go.groups[3].label === 'No date taken or modified recorded');
ok('galleryOrder: counts per type', go.counts.all === 6 && go.counts.photo === 4 && go.counts.video === 1 && go.counts.other === 1);
const asc = A.galleryOrder(pool, { dir: 'asc', type: 'photo', by: 'taken' });
ok('galleryOrder: oldest first, photos only, taken only (modified is not used)', asc.groups.map(g => g.items.map(x => x.r.recordId).join('')).join('|') === 'ba|fd' && asc.counts.all === 6 && asc.groups[1].label === 'No date taken recorded');
ok('galleryOrder: videos only by modified', A.galleryOrder(pool, { type: 'video', by: 'modified' }).groups.map(g => g.key).join() === '2026-01-04');
ok('galleryOrder: text filter narrows counts too', A.galleryOrder(pool, { q: 'zz' }).counts.all === 1);

console.log('exif');
const ef = A.exifFromFile({ success: true, state: 'read', bytesRead: 5000, truncated: false, gps: { lat: 39.5, lon: -104.25 },
    groups: [{ id: 'ifd0', label: 'Image', tags: [['Make', 'Apple'], ['Model', 'iPhone'], ['Software', '17.1']] },
             { id: 'exif', label: 'Camera', tags: [['DateTimeOriginal', '2026:01:02 03:04:05'], ['OffsetTimeOriginal', '-07:00'], ['ExifImageWidth', '4032'], ['ExifImageHeight', '3024']] }] });
const sv = (r, l) => (r.summary.find(x => x[0] === l) || [])[1];
ok('EXIF from file: values as stored, labelled by tag', ef.state === 'read' && sv(ef, 'Date taken (DateTimeOriginal)') === '2026:01:02 03:04:05'
    && sv(ef, 'Time zone offset (OffsetTimeOriginal)') === '-07:00' && sv(ef, 'Camera make') === 'Apple' && sv(ef, 'Pixel size') === '4032 × 3024' && ef.tagCount === 7);
ok('EXIF: GPS decimal says VIPER worked it out', /^39\.500000, -104\.250000$/.test(sv(ef, 'GPS (decimal degrees)')) && /Worked out by VIPER/.test(ef.summary.find(x => x[0].startsWith('GPS'))[2]));
const en = A.exifFromFile({ success: true, state: 'read', groups: [], bytesRead: 4194304, truncated: true });
ok('EXIF: none found says how much was read; core rows stay (shown as no value)', en.state === 'none' && /first 4\.0 MB/.test(en.reason) && sv(en, 'Camera make') === '' && sv(en, 'Lens') === undefined);
ok('EXIF: video is not parsed; lock and errors pass through', A.exifFromFile({ success: true, state: 'not-parsed', reason: 'r' }).state === 'not-parsed'
    && A.exifFromFile({ success: false, locked: true, error: 'x' }).state === 'locked' && A.exifFromFile({ success: true, state: 'error', error: 'bad' }).reason === 'bad');
const ed = A.exifFromDataPilot(dpEx.photoExifByHash['ab'.repeat(32)]);
ok('EXIF from DataPilot: its own listing, labelled', ed.state === 'read' && ed.source === 'datapilot' && /DataPilot/.test(ed.sourceLabel) && ed.groups[0].tags.length === 2
    && sv(ed, 'Date taken') === '2026:01:03 10:00:00' && /^39\.500000, -104\.250000$/.test(sv(ed, 'GPS (decimal degrees)')));
ok('EXIF from DataPilot: missing listing said plainly', A.exifFromDataPilot(null).state === 'none' && /did not list EXIF/.test(A.exifFromDataPilot(null).reason));

// ─── activity, columns, insights ────────────────────────────────────────
console.log('activity + insights');
const act = A.activityByDay({ message: recs.message });
ok('activity by UTC day', act.days.length === 2 && act.days[0].day === '2026-01-02' && act.days[0].total === 2 && act.bases.join() === 'utc');
const actDp = A.activityByDay({ message: dp.message });
ok('DP day comes from the stored text; unparseable counted as untimed', actDp.days.length === 1 && actDp.untimed === 1 && A.basisWords(actDp.bases) === 'device-local days, as stored');
ok('mixed bases are named', A.basisWords(['utc', 'device-local']).includes('mixed'));
ok('emptyColumns finds the all-empty column', A.emptyColumns('message', recs.message).length === 0 && A.emptyColumns('call', dp.call).length === 0 && A.emptyColumns('contact', recs.contact).includes('accounts'));
const ins = A.insightsFor('message', recs.message, sCb, A.cellebriteNotes('message', cbSurfaces.sms));
ok('insights: span, most frequent contact, import note', ['span', 'top', 'notes'].every(id => ins.some(i => i.id === id)), ins.map(i => i.id));
ok('most frequent contact links to a person filter', (() => { const t = ins.find(i => i.id === 'top'); return t && t.action.type === 'person' && t.action.personKey === 'tel:5550100001' && /2 of 3/.test(t.text); })());
ok('every insight says how it was computed', ins.every(i => i.how));
ok('zero list insight says not the same as none on the device', /not the same as no calls on the device/.test(A.insightsFor('call', [], sCb, [])[0].text));
ok('not-parsed list insight', A.insightsFor('location', [], sDp, [])[0].text.startsWith('The importer did not parse Locations'));
const allIns = [].concat(ins, A.insightsFor('call', [], sCb, []), A.insightsFor('location', [], sDp, []), A.overviewInsights(sCb), A.overviewInsights(sDp));
const verdictRe = /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i;
ok('no verdict words in any insight', allIns.every(i => !verdictRe.test(i.title + ' ' + i.text + ' ' + i.how)));
ok('device fields: blank = "no value", "unknown" = "not available"', (() => {
    const f = A.deviceFields(sCb, cbSurfaces.device);
    const s = f.find(x => x.label === 'Serial'), i = f.find(x => x.label === 'IMEI'), t = f.find(x => x.label === 'Extraction tool');
    return s.state === 'no value' && i.state === 'not available' && t.value === 'GrayKey';
})());

// ─── wording guards over the source ─────────────────────────────────────
console.log('wording guards');
for (const f of ['mp-adapters.js', 'mp-module.js', 'mp-ui.js', 'mp-gallery.js', 'mp-connections.js', 'mp-translate.js', 'mp-geo.js', 'mp-map.js', 'mp-appdata.js', 'mp-apps.js']) {
    const lines = fs.readFileSync(path.join(MP, f), 'utf8').split(/\r?\n/)
        .filter(l => !/VERDICT_WORDS\s*=/.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l));
    const bad = lines.filter(l => verdictRe.test(l) || (/flagged by/i.test(l) && !/Nothing is flagged by the software/.test(l)));
    ok(`${f}: no verdict words in strings`, bad.length === 0, bad.slice(0, 2));
    ok(`${f}: no child-abuse label other than CSAM`, !lines.some(l => /child porn|child sexual abuse material/i.test(l) || /\bCP\b/.test(l)));
}
const uiSrc = fs.readFileSync(path.join(MP, 'mp-ui.js'), 'utf8');
ok('dock footer states the software does not flag', uiSrc.includes('Annotations only. Nothing is flagged by the software. You decide what to flag.'));
ok('empty selection text', uiSrc.includes("Select a ${this._isConvo() ? 'message' : this._isGallery() ? 'file' : this._isMap() ? 'location on the map' : 'row'} to see the record and its source"));
ok('messages: conversations are the default view, table is the switch', uiSrc.includes("const MSG_MODE_KEY = 'viperMobileParserMsgMode'")
    && /_msgMode\(\)\s*\{[^}]*=== 'list' \? 'list' : 'convo'/.test(uiSrc));
ok('messages: every bubble has its own flag and note buttons', /data-mp-act="cflag"/.test(uiSrc) && /data-mp-act="cnote"/.test(uiSrc));
ok('messages: missing text and direction are said plainly', uiSrc.includes("'<span class=\"mp-novalue\">no text</span>'") && uiSrc.includes("'direction not recorded'"));
ok('case shell: Settings switch key is shared', uiSrc.includes("'viperMobileParserLegacyTabs'")
    && fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8').includes("'viperMobileParserLegacyTabs'")
    && fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8').includes("'viperMobileParserLegacyTabs'"));
const css = fs.readFileSync(path.join(MP, 'mobile-parser.css'), 'utf8');
const galSrc = fs.readFileSync(path.join(MP, 'mp-gallery.js'), 'utf8');
const cnSrc = fs.readFileSync(path.join(MP, 'mp-connections.js'), 'utf8');
const trSrc = fs.readFileSync(path.join(MP, 'mp-translate.js'), 'utf8');
const mapSrc = fs.readFileSync(path.join(MP, 'mp-map.js'), 'utf8');
const appsSrc = fs.readFileSync(path.join(MP, 'mp-apps.js'), 'utf8');
const used = Array.from(new Set((uiSrc.match(/class="[^"]*"/g) || []).concat(galSrc.match(/class(Name)?\s*=\s*['"][^'"]*['"]/g) || [], galSrc.match(/class="[^"]*"/g) || [], cnSrc.match(/class="[^"]*"/g) || [], trSrc.match(/class="[^"]*"/g) || [],
    appsSrc.match(/class="[^"]*"/g) || [],
    mapSrc.match(/class="[^"]*"/g) || [], mapSrc.match(/className\s*=\s*'[^']*'/g) || [], mapSrc.match(/_mIcon\('[^']*'/g) || [], mapSrc.match(/DomUtil\.create\('div', '[^']*'/g) || [])
    .join(' ').match(/\bmp-[a-z0-9-]+/g) || []));
const missing = used.filter(c => !new RegExp('\\.' + c.replace(/-/g, '\\-') + '(?![\\w-])').test(css) && !/^mp-(chip|cnsw|cne)-$/.test(c));
ok('every mp-* class used in markup has a style', missing.length === 0, missing);
ok('dock cards never shrink under the footer (text drawn over text)', /\.mp-dock > \* \{ flex-shrink: 0; \}/.test(css));
ok('gallery: media opens as a gallery by default; table is the switch', galSrc.includes("const MODE_KEY = 'viperMobileParserMediaMode'")
    && /_mediaMode\(\)\s*\{[^}]*=== 'table' \? 'table' : 'gallery'/.test(galSrc));
ok('gallery: blur is off by default (only "1" turns it on); reveal-all lasts this session only',
    /_blurOn\(\)\s*\{[^}]*=== '1'/.test(galSrc) && /sessionStorage\.getItem\(REVEAL_ALL_KEY\)/.test(galSrc) && !/localStorage\.setItem\(REVEAL_ALL_KEY/.test(galSrc));
ok('gallery: the viewer is not a role=dialog (keys stay live) and is read-only', !/role="dialog"/.test(galSrc) && /Read-only view of the file/.test(galSrc));
ok('gallery: html loads mp-gallery.js after mp-ui.js', (() => {
    const h = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const a = h.indexOf('mobile-parser/mp-ui.js'), b = h.indexOf('mobile-parser/mp-gallery.js'), c = h.indexOf('mobile-parser/mp-module.js');
    return a > 0 && b > a && c > b;
})());
ok('connections: html loads mp-connections.js after mp-gallery.js, before mp-module.js', (() => {
    const h = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const a = h.indexOf('mobile-parser/mp-gallery.js'), b = h.indexOf('mobile-parser/mp-connections.js'), c = h.indexOf('mobile-parser/mp-module.js');
    return a > 0 && b > a && c > b;
})());
ok('translation: html loads lang-detect.js then mp-translate.js after mp-connections.js, before mp-module.js', (() => {
    const h = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const a = h.indexOf('mobile-parser/mp-connections.js'), d = h.indexOf('translation/lang-detect.js'), b = h.indexOf('mobile-parser/mp-translate.js'), c = h.indexOf('mobile-parser/mp-module.js');
    return a > 0 && d > a && b > d && c > b;
})());
ok('map: html loads mp-geo.js then mp-map.js after mp-connections.js, before lang-detect.js and mp-module.js', (() => {
    const h = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const a = h.indexOf('mobile-parser/mp-connections.js'), g = h.indexOf('mobile-parser/mp-geo.js'), m = h.indexOf('mobile-parser/mp-map.js'),
        d = h.indexOf('translation/lang-detect.js'), c = h.indexOf('mobile-parser/mp-module.js'), lf = h.indexOf('libs/leaflet.js');
    return lf > 0 && a > lf && g > a && m > g && d > m && c > m;
})());
ok('map: locations open as a map by default; table is the switch', mapSrc.includes("const MODE_KEY = 'viperMobileParserLocMode'")
    && /_locMode\(\)\s*\{[^}]*=== 'table' \? 'table' : 'map'/.test(mapSrc) && /data-mp-act="locmode" data-mode="table"/.test(mapSrc));
ok('map: the table view of Locations carries the Map switch', uiSrc.includes("kind === 'location' && this._mapSegHtml ? this._mapSegHtml() : ''"));
ok('map: places are numbered, never named', !/['"`][^'"`]*\b(Home|Work)\b[^'"`]*['"`]/.test(mapSrc) && /Places are numbered/.test(mapSrc));
ok('map: no position is made up between records (said in the tools)', /VIPER does not estimate a position between records/.test(mapSrc)
    && /The marker stays at the last record/.test(mapSrc) && /it does not move between records/.test(mapSrc));
ok('map: messages and calls on the map are marked estimated', /Estimated/.test(mapSrc) && /nearest location record/.test(mapSrc));
ok('map: every tool states its clock', (mapSrc.match(/this\._mClockLine\(\)/g) || []).length >= 5);
ok('map: bulk flags only from buttons that name the count', /Flag the \$\{plural\(visits/.test(mapSrc) && /Flag these \$\{plural\(inside\.size/.test(mapSrc)
    && (mapSrc.match(/this\.m\.setFlags\(/g) || []).length === 1);
ok('map: online tiles use the shared basemap config', /root\.VIPER_BASEMAP && root\.VIPER_BASEMAP\.dark/.test(mapSrc));
ok('apps: html loads mp-appdata.js then mp-apps.js after mp-map.js, before lang-detect.js and mp-module.js', (() => {
    const h = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const m = h.indexOf('mobile-parser/mp-map.js'), d = h.indexOf('mobile-parser/mp-appdata.js'), a = h.indexOf('mobile-parser/mp-apps.js'),
        l = h.indexOf('translation/lang-detect.js'), c = h.indexOf('mobile-parser/mp-module.js');
    return m > 0 && d > m && a > d && l > a && c > a;
})());
ok('apps: app records open by app by default; table is the switch', appsSrc.includes("const MODE_KEY = 'viperMobileParserAppsMode'")
    && /_appsMode\(\)\s*\{[^}]*=== 'table' \? 'table' : 'apps'/.test(appsSrc) && /data-mp-act="appsmode" data-mode="table"/.test(appsSrc));
ok('apps: the table view of App records carries the Apps switch', uiSrc.includes("kind === 'appdata' && this._appsSegHtml ? this._appsSegHtml() : ''"));
ok('apps: bulk flags only from buttons that name the count; one setFlags call', /Flag all \$\{plural\(list\.length/.test(appsSrc) && /Remove the \$\{fl\.toLocaleString\(\)\} flag/.test(appsSrc)
    && (appsSrc.match(/this\.m\.setFlags\(/g) || []).length === 1);
ok('apps: every view states its clock', (appsSrc.match(/this\._apClockLine\(\)/g) || []).length >= 2 && /00:00 to 24:00/.test(appsSrc));
ok('apps: every record row has the source chip and its own flag button', /_apRow\(rec, main, sub, tag\) \{[\s\S]*?this\._chip\(pv\.vendor, pv\.vendorLabel\)[\s\S]*?data-mp-act="ap-flag"/.test(appsSrc));
ok('apps: preferences keep only the clock and the sort', /_apSave\(\)\s*\{[\s\S]*?JSON\.stringify\(\{ zone: p\.zone, sort: p\.sort \}\)/.test(appsSrc));
ok('map: preferences never store a spot, a time or a day', (() => {
    const m = /_mpSave\(\)\s*\{[\s\S]*?JSON\.stringify\(\{([^}]*)\}/.exec(mapSrc);
    return !!m && !/\b(spot|whenMs|day|dayT|place|view)\s*:/.test(m[1]);
})());
ok('layout: the parser fills the tab area (host class, no p-8 around it)', /#tabContent\.mp-tabhost \{ padding:/.test(css)
    && /contentDiv\.classList\.toggle\('mp-tabhost', tabId === 'mobileParser'( \|\| tabId === 'computerParser')?\)/.test(fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8'))
    && /window\.removeEventListener\('resize', this\._onResize\)/.test(uiSrc));
ok('layout: host beats the page #tabContent rule (160px !important pad, max-height, own scroll)',
    /#tabContent\.mp-tabhost \{ padding: [^;]*!important; max-height: none; overflow: visible; \}/.test(css)
    && /#tabContent \{\s*max-height: calc\(100vh - 200px\);[\s\S]*?padding-bottom: 160px !important;/.test(fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8')));

// ─── adapters: connections ──────────────────────────────────────────────
console.log('connections model');
const cxMsgs = recs.message.concat(A.cellebriteRecords('message', { messages: [
    { id: 'm4', timestamp: null, direction: 'incoming', address: '5550100002', body: 'no time' },
    { id: 'm5', timestamp: T0 + 2000, direction: 'incoming', address: '', body: 'no address' },
] }, { summary: sCb }));
const cm = A.connectionsModel({ call: [], message: cxMsgs, contact: recs.contact });
const n1 = cm.byKey.get('tel:5550100001'), n2 = cm.byKey.get('tel:5550100002');
ok('connections: one node per identifier; two number formats are one', cm.nodes.length === 2 && n1 && n2 && n1.wholeTotal === 2, cm.nodes.map(n => n.key));
ok('connections: saved contact matched on a phone number; label is the contact name', n1.saved === true && n1.contactName === 'Alex Sample' && n1.label === 'Alex Sample' && n1.contactRid === recs.contact[0].recordId);
ok('connections: not in contacts is false (contacts parsed)', n2.saved === false && cm.contactsParsed === true && cm.savedCount === 1);
ok('connections: ranked by records', n1.rank === 0 && n2.rank === 1);
ok('connections: record with no identifier counted, not drawn', cm.noId === 1);
ok('connections: record with no usable time counted apart', cm.untimed === 1 && n2.untimed === 1 && n2.timed === 1 && cm.timed === 3);
ok('connections: identifiers kept as stored', n1.identifiers.join('|') === '5550100001|+15550100001', n1.identifiers);
ok('connections: first/last are timed records only', n1.firstMs === T0 && n1.lastMs === T0 + 60000 && n2.firstMs === T0 + 86400000);
ok('connections: daily histogram', cm.hist.bin === 1 && cm.hist.bins.join() === '2,1', cm.hist);
const cmNp = A.connectionsModel({ message: cxMsgs });
ok('connections: contacts not parsed → saved unknown (null), never false', cmNp.contactsParsed === false && cmNp.nodes.every(n => n.saved === null));
ok('connections: channel from the service field (none → SMS / MMS)', A.channelOf({ kind: 'call' }) === 'calls' && A.channelOf({ kind: 'message', cells: {} }) === 'sms_mms'
    && A.channelOf({ kind: 'message', cells: { service: 'MMS' } }) === 'sms_mms' && A.channelOf({ kind: 'message', cells: { service: 'WhatsApp' } }) === 'chat');
const at1 = A.connectionsAt(cm, { asOf: T0 + 30000 });
const r1 = at1.rows.find(r => r.n === n1), r2 = at1.rows.find(r => r.n === n2);
ok('connectionsAt: counts through the as-of instant', r1.total === 1 && r1.counts.sms_mms.in === 1 && at1.shown === 1 && at1.possible === 3);
ok('connectionsAt: first contact after the date is "later"', r2.later === true && r2.total === 0 && r2.quiet === false);
const at2 = A.connectionsAt(cm, { asOf: T0 + 86400000 + 1, windowDays: 1 });
ok('connectionsAt: trailing window', at2.rows.find(r => r.n === n1).total === 1 && at2.rows.find(r => r.n === n2).total === 1 && at2.from === T0 + 1);
const at3 = A.connectionsAt(cm, { asOf: T0 + 86400000 * 10, windowDays: 1 });
ok('connectionsAt: earlier contact but none in the window is "quiet"', at3.rows.every(r => r.quiet && !r.later));
const atAll = A.connectionsAt(cm, { includeUntimed: true });
ok('connectionsAt: whole extraction + records with no time', atAll.asOf === null && atAll.shown === 4 && atAll.possible === 4);
ok('connectionsFilter: min records hides, pinned always passes', A.connectionsFilter(atAll.rows, { minVolume: 3 }).visible.length === 0
    && A.connectionsFilter(atAll.rows, { minVolume: 3, pinned: new Set(['tel:5550100002']) }).visible.length === 1);
ok('connections: iMessage counts as a chat app; 2+ channels', n2.channels.join() === 'sms_mms,chat' && n1.channels.join() === 'sms_mms');
ok('connectionsFilter: saved only, text, 2+ channels', A.connectionsFilter(atAll.rows, { savedOnly: true }).visible[0].n === n1
    && A.connectionsFilter(atAll.rows, { q: '0100002' }).visible[0].n === n2 && (() => { const v = A.connectionsFilter(atAll.rows, { multi: true }).visible; return v.length === 1 && v[0].n === n2; })()
    && A.connectionsFilter(atAll.rows, { savedOnly: true }).hidden === 1);
const wk = A.weeklyOf(n1, T0, T0 + 86400000 * 20, 2);
ok('weeklyOf: Monday weeks, latest kept, cut counted', wk.weeks.length === 2 && wk.cut === 2 && wk.weeks.every(w => new Date(w.startMs).getUTCDay() === 1) && wk.weeks.every(w => w.count === 0), wk);
ok('weeklyOf: counts', A.weeklyOf(n1, T0, T0, 4).weeks[0].count === 2);
ok('connectionsBasis: time basis said', A.connectionsBasis(['utc']).includes('UTC') && A.connectionsBasis([]) === 'time basis unknown');
const cins = A.connectionsInsights(cm);
ok('connections insights: counts, untimed and no-identifier said', cins.map(x => x.id).join() === 'ids,top,untimed,noid' && /1 match a saved contact/.test(cins[0].text));
ok('connections insights: contacts not parsed said', /Contacts were not parsed/.test(A.connectionsInsights(cmNp)[0].text));
ok('connections insights: no verdict words', !cins.concat(A.connectionsInsights(cmNp)).some(x => verdictRe.test(x.title + x.text + x.how)));
ok('connections: empty input → empty model', A.connectionsModel({}).nodes.length === 0 && A.connectionsModel({}).hist.bins.length === 0 && A.connectionsInsights(A.connectionsModel({})).length === 0);

function fakeEl(extra) {
    return Object.assign({ innerHTML: '', textContent: '', hidden: false, isConnected: true, style: {}, value: '', attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
        querySelector: () => null, querySelectorAll: () => [], contains: () => false }, extra || {});
}

function connectionsUiTests(UI) {
    console.log('connections UI (mixin, no DOM)');
    require(path.join(MP, 'mp-connections.js'));
    ok('connections mixin installed', typeof UI.prototype._paintConnections === 'function' && UI.CONNECTIONS_PREF_KEY === 'viperMobileParserConnections');
    globalThis.document = { activeElement: null };
    const els = {};
    for (const s of ['[data-mp-cnhead]', '[data-mp-cntools]', '[data-mp-cnlegend]', '[data-mp-cnnote]', '[data-mp-cntable]', '[data-mp-cnplay]', '[data-mp-cnbody]', '[data-mp-filter]']) els[s] = fakeEl();
    els['[data-mp-cnsvg]'] = fakeEl({ clientWidth: 800, clientHeight: 600 });
    const main = fakeEl({ querySelector: (s) => els[s] || null });
    const dock = fakeEl();
    const anns = {};
    const ext = { id: 'cb:x', noteKey: 'k', label: 'Test iPhone', vendor: 'graykey', vendorLabel: 'GrayKey' };
    const u = Object.create(UI.prototype);
    Object.assign(u, {
        st: { view: 'connections', kind: null, filter: '', person: null, selId: null, dockTab: 'rec' },
        m: { contactAnns: () => Object.assign({}, anns), setContactAnn: (e, k, p) => { anns[k] = Object.assign({}, anns[k] || {}, p); u._cnLocal(); return true; } },
        _q: (s) => (s === '[data-mp-dock]' ? dock : null),
    });
    store.delete('viperMobileParserConnections');
    u._cn = { ext, model: cm, notes: [], main, idx: null, sel: null, drag: new Map(), view: null, sort: { k: 'total', dir: -1 }, limit: 300, dockTab: 'contact', timer: null, layoutSig: '', pos: new Map(), outer: 150 };
    u._cnApply(true);
    const svg = els['[data-mp-cnsvg]'].innerHTML;
    ok('graph: hub plus one node per identifier', (svg.match(/data-mp-cnk="/g) || []).length === 2 && /mp-cnhub/.test(svg));
    ok('graph: saved node solid, unsaved ringed', /class="mp-cnn is-saved" data-mp-cnk="tel:5550100001"/.test(svg) && /class="mp-cnn is-unsaved" data-mp-cnk="tel:5550100002"[\s\S]*?mp-cnn-ring/.test(svg));
    ok('graph: edges coloured by channel', /mp-cne mp-cne-sms_mms/.test(svg));
    ok('head: identifier count', els['[data-mp-cnhead]'].textContent === '2 identifiers');
    ok('play bar: histogram and basis', /data-mp-cnhist/.test(els['[data-mp-cnplay]'].innerHTML) && /UTC, as stored/.test(els['[data-mp-cnplay]'].innerHTML));
    ok('play bar: records with no usable time offered, not placed', /Always include the 1 record with no usable time/.test(els['[data-mp-cnplay]'].innerHTML));
    ok('graph mode: table empty, order still kept for keys', els['[data-mp-cntable]'].innerHTML === '' && u._cn.order.join() === 'tel:5550100001,tel:5550100002');
    ok('dock: insights until a contact is selected', /Select a contact in the graph/.test(dock.innerHTML) && /Nothing is flagged by the software/.test(dock.innerHTML));
    u._cnSelect('tel:5550100002');
    ok('select: dock shows the contact, honest "no match", flag and pin', /No match in the parsed contacts/.test(dock.innerHTML) && /data-mp-act="cx-flag"/.test(dock.innerHTML) && /data-mp-act="cx-pin"/.test(dock.innerHTML));
    ok('select: 1 with no usable time said', /1 with no usable time/.test(dock.innerHTML));
    u._cnPrefs().mode = 'table';
    u._cnApply(false);
    const tb = els['[data-mp-cntable]'].innerHTML;
    ok('table: one row per identifier, selected marked, with in/out breakdown', (tb.match(/data-mp-act="cx-sel"/g) || []).length === 2 && /class="is-sel/.test(tb) && /1↓ 0↑/.test(tb));
    u._onClickExt('cx-sort', fakeEl({ attrs: { 'data-s': 'label' } }));
    ok('table: sort by person (A→Z)', u._cn.order[0] === 'tel:5550100002' && u._cn.sort.dir === 1, u._cn.order);
    u._onClickExt('cx-sort', fakeEl({ attrs: { 'data-s': 'first' } }));
    ok('table: sort by first contact (oldest first)', u._cn.order.join() === 'tel:5550100001,tel:5550100002');
    u._onKeyConnections({ key: 'Home', preventDefault() {} });
    ok('Home: as of the first day; later identifier faded', u._cn.idx === 0 && /class="mp-cnn is-unsaved is-later/.test(els['[data-mp-cnsvg]'].innerHTML));
    u._onKeyConnections({ key: ']', preventDefault() {} });
    ok('step forward to the last bar = whole extraction', u._cn.idx === null);
    u._onKeyConnections({ key: 'f', preventDefault() {} });
    ok('F flags the selected contact (investigator layer)', anns['tel:5550100002'] && anns['tel:5550100002'].flagged === true && /🚩/.test(els['[data-mp-cnsvg]'].innerHTML));
    u._cnPrefs().minVol = 3;
    u._cnApply(false);
    const drawnKeys = () => (els['[data-mp-cnsvg]'].innerHTML.match(/data-mp-cnk="[^"]*"/g) || []).join();
    ok('min records hides, but the selected contact stays', drawnKeys() === 'data-mp-cnk="tel:5550100002"', drawnKeys());
    u._onKeyConnections({ key: 'Escape', preventDefault() {} });
    ok('Esc clears the selection; filter then hides it, with a note and Clear filters', u._cn.sel === null && drawnKeys() === ''
        && /2 identifiers hidden by the filters/.test(els['[data-mp-cnnote]'].innerHTML) && /cx-clear/.test(els['[data-mp-cnnote]'].innerHTML));
    u._cnToggle('tel:5550100001', 'pinned');
    ok('pinned contact always shows', anns['tel:5550100001'].pinned === true && drawnKeys() === 'data-mp-cnk="tel:5550100001"' && /📌/.test(els['[data-mp-cnsvg]'].innerHTML), drawnKeys());
    u._onClickExt('cx-clear', fakeEl());
    ok('Clear filters resets the filter prefs', u._cnPrefs().minVol === 1 && (els['[data-mp-cnsvg]'].innerHTML.match(/data-mp-cnk="/g) || []).length === 2);
    u._onKeyConnections({ key: 'ArrowDown', preventDefault() {} });
    u._onKeyConnections({ key: 'ArrowDown', preventDefault() {} });
    ok('↓ walks the table order', u._cn.sel === u._cn.order[1]);
    const z0 = u._cnView().k;
    u._onClickExt('cx-zoom', fakeEl({ attrs: { 'data-z': 'in' } }));
    ok('zoom in', u._cnView().k > z0);
    u._onClickExt('cx-zoom', fakeEl({ attrs: { 'data-z': 'fit' } }));
    ok('fit resets the view', u._cn.view === null && Math.abs(u._cnView().k - z0) < 1e-9);
    let passed2 = false;
    const prevSave = u._saveState;
    u._saveState = () => {}; u.refresh = (why) => { passed2 = why === 'open'; };
    u._onClickExt('cx-open', fakeEl({ attrs: { 'data-ext': 'cb:x', 'data-k': 'tel:5550100002' } }));
    ok('Flagged view → open in Connections keeps the selection', passed2 && u.st.view === 'connections' && u._cnKeep.get('cb:x').sel === 'tel:5550100002');
    u._saveState = prevSave;
    u._cnStop();
    ok('stop keeps the view state for this extraction', u._cn === null && u._cnKeep.get('cb:x').sort.k === 'first');
    const csrc = fs.readFileSync(path.join(MP, 'mp-connections.js'), 'utf8');
    ok('connections: non cx- actions go to the gallery/base handlers', /if \(!act \|\| act\.indexOf\('cx-'\) !== 0\) return prevClick\.call/.test(csrc));
    delete globalThis.document;
}

async function mapUiTests(UI) {
    console.log('location map UI (mixin, no DOM, no Leaflet)');
    require(path.join(MP, 'mp-geo.js'));
    require(path.join(MP, 'mp-map.js'));
    ok('map mixin installed', typeof UI.prototype._paintMap === 'function' && UI.LOC_MODE_KEY === 'viperMobileParserLocMode');
    const H = 3600000, MN = 60000, D = Date.UTC(2026, 2, 1);
    // Made-up coordinates. Spot A: three night visits + one wide point. Spot B: four points. One untimed point.
    const locs = A.cellebriteRecords('location', {
        visits: [
            { start: D + 1 * H, end: D + 5 * H, lat: 10.00001, lng: 20.00002 },
            { start: D + 26 * H, end: D + 30 * H, lat: 10.00003, lng: 20.0 },
            { start: D + 49 * H, end: D + 52 * H, lat: 9.99998, lng: 20.00001 },
        ],
        points: [
            { t: D + 9 * H, lat: 10.05, lng: 20.05, accuracy: 10 },
            { t: D + 9 * H + 10 * MN, lat: 10.05001, lng: 20.05, accuracy: 10 },
            { t: D + 9 * H + 20 * MN, lat: 10.04999, lng: 20.05001, accuracy: 10 },
            { t: D + 22 * H, lat: 10.0, lng: 20.0, accuracy: 300 },
            { t: D + 37 * H, lat: 10.05, lng: 20.04999, accuracy: 10 },
            { t: null, lat: 10.1, lng: 20.1 },
        ],
    }, { summary: sCb });
    const msgs = A.cellebriteRecords('message', { messages: [
        { id: 'mm1', timestamp: D + 7 * H + 5 * MN, direction: 'incoming', address: '5550100009', body: 'far from any record', kind: 'sms' },
        { id: 'mm2', timestamp: D + 9 * H + 12 * MN, direction: 'outgoing', address: '5550100009', body: 'near a record', kind: 'sms' },
    ] }, { summary: sCb });
    const media = [
        { recordId: 'media:p1', kind: 'media', cells: { name: 'IMG_1.JPG' }, gallery: { type: 'photo', takenText: '2026-03-01 09:15:00 (UTC)' }, src: { gps: { lat: 10.001, lng: 20.001 }, capturedAt: D + 9 * H + 15 * MN } },
        { recordId: 'media:p2', kind: 'media', cells: { name: 'IMG_2.JPG' }, src: { gps: { lat: 0, lng: 0 } } },
    ];
    const flags = new Set();
    const els = {};
    for (const s of ['[data-mp-listcount]', '[data-mp-mpanel]', '[data-mp-mlstat]', '[data-mp-mothers]', '[data-mp-mdaylist]', '[data-mp-mread]', '[data-mp-mslider]']) els[s] = fakeEl();
    let dock = null;
    const ext = { id: 'cb:map1', noteKey: 'k', label: 'Test iPhone', vendor: 'graykey', vendorLabel: 'GrayKey' };
    const u = Object.create(UI.prototype);
    Object.assign(u, {
        st: { view: 'list', kind: 'location', filter: '', person: null, day: null, selId: null, dockTab: 'rec' },
        m: {
            flagSet: () => new Set(flags),
            setFlags: (e, recs, on) => { let n = 0; for (const r of recs) { const k = String(r.flag.key); if (on && !flags.has(k)) { flags.add(k); n++; } else if (!on && flags.has(k)) { flags.delete(k); n++; } } return n; },
            loadRecords: async (e, kind) => (kind === 'message' ? { state: 'ok', records: msgs } : kind === 'media' ? { state: 'ok', records: media } : { state: 'zero', records: [] }),
        },
        _q: (s) => els[s] || null, root: null,
        _listExt: ext, _all: locs, _res: { notes: [] }, _insCards: [],
        _paintDock: (cards, lead) => { dock = { cards, lead }; }, _paintDetail: () => {},
    });
    store.delete('viperMobileParserMap'); store.delete('viperMobileParserLocMode');
    ok('map: Locations open as a map by default; Table is the switch', u._isMap() && /data-mode="table"/.test(u._mapSegHtml()));
    store.set('viperMobileParserLocMode', 'table');
    ok('map: Table choice is remembered', !u._isMap());
    store.delete('viperMobileParserLocMode');
    u._mapApply(false);
    const g = u._g;
    ok('map: every location record becomes a point; untimed counted', g.pts.length === 9 && g.untimed === 1 && g.visits === 3, { n: g.pts.length, u: g.untimed });
    ok('map: count line', els['[data-mp-listcount]'].textContent === '9 records');
    ok('map: dock lead states the clock', /9 records on the map · times in UTC/.test(dock.lead));
    const ids = dock.cards.map(c => c.id);
    ok('map insights: places, gaps, accuracy, untimed, clock', ['geo-places', 'geo-gaps', 'geo-acc', 'geo-untimed', 'geo-clock'].every(x => ids.includes(x)), ids);
    const gapCard = dock.cards.find(c => c.id === 'geo-gaps');
    ok('map insights: 3 stretches of 6 h or more, longest first, with the clock', /3 stretches of 6 hours or more in all \(UTC\)/.test(gapCard.text) && /^12 h 40 min from 2026-03-01 09:20/.test(gapCard.text), gapCard.text);
    ok('map insights: wide accuracy counted and offered as a filter', /1 of them are wider than 100 m/.test(dock.cards.find(c => c.id === 'geo-acc').text));
    ok('map insights: no verdict words, no home/work', !dock.cards.some(c => verdictRe.test(c.title + c.text + (c.how || '')) || /\b(home|work)\b/i.test(c.title + c.text + (c.how || ''))));
    const panel = () => els['[data-mp-mpanel]'].innerHTML;
    const pl = u._mPlaces().places;
    ok('places: two numbered places of 4 records each', pl.length === 2 && pl.every(x => x.n === 4), pl.map(x => x.n));
    ok('places panel: list with the clock line', (panel().match(/data-mp-act="geo-place" data-n="\d"/g) || []).length === 2 && /Times in UTC \(as stored\)/.test(panel()));
    const pa = pl.find(x => x.members.some(m => m.visit));
    ok('places: spot A seen on 3 days and 3 nights (UTC)', pa.days === 3 && pa.nights === 3, { d: pa.days, n: pa.nights });
    u._onClickExt('geo-place', fakeEl({ attrs: { 'data-n': String(pa.id) } }));
    ok('place detail: numbered, histograms, bulk flag buttons name the count', new RegExp(`<b>Place ${pa.id}</b>`).test(panel()) && /mp-mhist/.test(panel())
        && /Flag the 3 visits here/.test(panel()) && /Flag all 4 records here/.test(panel()) && !/Remove the/.test(panel()));
    ok('place detail: highlights its members', u._mHi && u._mHi.size === 4);
    u._onClickExt('geo-flag-place', fakeEl({ attrs: { 'data-n': String(pa.id), 'data-what': 'visits' } }));
    ok('flag visits: only the 3 visits, by the investigator', flags.size === 3 && Array.from(flags).every(k => /^v:/.test(k)));
    u._mapLocal();
    ok('after flagging: Remove offered with the count', /Remove the 3 flags here/.test(panel()));
    u._onClickExt('geo-unflag-place', fakeEl({ attrs: { 'data-n': String(pa.id) } }));
    ok('remove flags at a place', flags.size === 0);
    const p = u._mpst();
    u._mToolSet('when');
    p.whenMs = D + 7 * H;
    u._mRefreshTool(false);
    ok('when: before/after with gaps, no position between them', /mp-mtag">Before</.test(panel()) && /2 h earlier/.test(panel()) && /2 h later/.test(panel())
        && /No location record within ±30 min of this time/.test(panel()) && /VIPER does not estimate a position between records/.test(panel()));
    await new Promise(r => setTimeout(r, 10));
    const oth = els['[data-mp-mothers]'].innerHTML;
    ok('when: other records in the window listed with the offset', /data-kind="message"/.test(oth) && /5 min after/.test(oth) && !/near a record/.test(oth), oth.slice(0, 300));
    u._mToolSet('near');
    p.spot = { lat: 10.05, lng: 20.05 }; p.spotR = 150;
    u._mRefreshTool(false);
    ok('near: 2 passes, 4 records inside, flag button names the count', /<b>2 passes<\/b> · 4 records inside 150 m/.test(panel()) && /Flag these 4 records/.test(panel()));
    u._onClickExt('geo-pass', fakeEl({ attrs: { 'data-n': '0' } }));
    ok('near: a pass shows the records just before and after it', /mp-mtag">Before</.test(panel()) && /mp-mtag">After</.test(panel()) && /from the spot/.test(panel()));
    u._onClickExt('geo-flag-pass', fakeEl({ attrs: { 'data-n': '0' } }));
    ok('near: flag one pass (3 records)', flags.size === 3);
    flags.clear();
    p.spot = { lat: -10, lng: -20 };
    u._mRefreshTool(false);
    ok('near: honest absence', /No timed location record inside 150 m of this spot/.test(panel()) && /not the same as the phone never being there/.test(panel()));
    p.day = '2026-03-01';
    u._mToolSet('day');
    ok('day: track of the day, straight lines said, gaps listed', u._mTrack.pts.length === 5 && /not a route/.test(panel()) && /mp-mtag">Gap</.test(panel()));
    ok('day: starts at the first record', p.dayT === D + 1 * H && /Inside a recorded visit/.test(els['[data-mp-mread]'].innerHTML));
    u._mStep(1);
    ok('day: → steps to the next record and selects it', p.dayT === D + 9 * H && u.st.selId === u._mTrack.pts[1].rid);
    p.dayT = D + 15 * H;
    u._mReplayPaint(false);
    ok('day: long gap is said, marker not moved', /No location record for 5 h 40 min/.test(els['[data-mp-mread]'].innerHTML) && /The marker stays at the last record/.test(els['[data-mp-mread]'].innerHTML));
    await new Promise(r => setTimeout(r, 10));
    ok('day: messages in the day list', /data-kind="message"/.test(els['[data-mp-mdaylist]'].innerHTML));
    u._mToolSet('layers');
    p.layers.msgs = true; p.layers.photos = true;
    await u._mLayersDraw();
    const ls = els['[data-mp-mlstat]'].innerHTML;
    ok('layers: messages placed only within the limit, the rest counted', u._mEst.size === 1 && /Placed 1 of 2 messages\. 1 had no location record within 15 min; 0 had no UTC time/.test(ls), ls);
    ok('layers: photo GPS counted, 0,0 left off and said', u._mPh.size === 1 && /1 media file of 2 carry GPS in the file; 1 more record 0, 0/.test(ls), ls);
    p.pick = { type: 'est', rid: Array.from(u._mEst.keys())[0] };
    u._mPanel(false);
    ok('layers: estimated pick names it and the time gap', /Estimated position: 1 item/.test(panel()) && /2 min after the location record/.test(panel()));
    ok('layers: estimated rows show in the panel on the right (no leaving the map)', /data-mp-act="geo-show" data-kind="message"/.test(panel()));
    // Same screen: a picked item is shown in the dock, the map stays.
    const estRid = u._mEst.values().next().value.items[0].o.rec.recordId;
    let opened = 0; u.openRecord = () => { opened++; };
    await u._onClickExt('geo-show', fakeEl({ attrs: { 'data-kind': 'message', 'data-rid': estRid } }));
    ok('side: message shown in the dock, map not left', u._mSide && u._mSide.rid === estRid && opened === 0 && u.st.dockTab === 'rec' && u._mapRecWord() === 'Message');
    ok('side: the record view reads the picked item', u._sel() === u._mSide.rec);
    const sh = u._sideHtml(u._mSide.rec);
    ok('side: estimated position and its gap are said', /Estimated position: it has no position of its own/.test(sh) && /2 min after the location record/.test(sh));
    ok('side: bar offers close and Open in its list', /data-mp-act="geo-side-close"/.test(u._sideBarHtml(u._mSide.rec)) && /Open in Messages ↗/.test(u._sideBarHtml(u._mSide.rec)));
    ok('side: estimated row marked as shown', /mp-mrow is-sel" data-mp-act="geo-show"/.test(panel()));
    store.set(UI.DOCK_KEY, 'closed');
    const phKey = u._mPh.keys().next().value;
    p.pick = { type: 'photo', key: phKey };
    u._mSideSet({ kind: 'media', rid: 'media:p1', rec: media[0] }, false);
    ok('side: a photo marker opens the drawer and shows the photo there', !store.has(UI.DOCK_KEY) && u._mSide.rid === 'media:p1' && u._mapRecWord() === 'Photo');
    const psh = u._sideHtml(media[0]);
    ok('side: photo slot, GPS from the file, dates, EXIF', /data-mp-mmedia/.test(psh) && /GPS stored in the file \(10\.00100, 20\.00100\)/.test(psh) && /2026-03-01 09:15/.test(psh) && /data-mp-exif/.test(psh));
    ok('photo pick: listed with small pictures, click shows it on the right', /mp-mthumb" data-mp-mthumb="media:p1"/.test(panel()) && /Click one to see it in the panel on the right/.test(panel())
        && /mp-mrow is-sel" data-mp-act="geo-show" data-kind="media" data-rid="media:p1"/.test(panel()));
    ok('side: no verdict words', !verdictRe.test(sh + psh + panel()));
    u._onKeyMap({ key: 'Escape', preventDefault() {} });
    ok('side: Esc closes the shown item first, keeps the pick', !u._mSide && p.pick && p.pick.type === 'photo' && u._mapRecWord() === 'Location' && u._sel() !== media[0]);
    u._onKeyMap({ key: 'Escape', preventDefault() {} });
    ok('side: second Esc closes the pick', !p.pick);
    await u._onClickExt('geo-show', fakeEl({ attrs: { 'data-kind': 'media', 'data-rid': 'media:nope' } }));
    ok('side: unknown record leaves nothing shown', !u._mSide);
    p.pick = null;
    const bRec = locs.find(r => r.src.t === D + 9 * H + 10 * MN);
    const det = (u.st.selId = bRec.recordId, u._locDetailExt(bRec));
    ok('record detail: place link, previous/next with gap and distance, tools', /data-mp-act="geo-place"/.test(det) && /‹ Previous/.test(det) && /Next ›/.test(det)
        && /10 min before/.test(det) && /Where at this time/.test(det) && /Replay this day/.test(det));
    const unt = locs.find(r => r.src.t === null);
    ok('record detail: untimed record offers no time tools', !/Replay this day/.test(u._locDetailExt(unt)) && /Use as spot/.test(u._locDetailExt(unt)));
    u._onChangeExt({ target: fakeEl({ value: 'America/Denver', attrs: { 'data-mp-geo': 'zone' } }) });
    ok('clock: another zone is said as converted', u._g.ck.label === 'America/Denver' && /converted from the stored UTC/.test(u._mClockLine()) && /times in America\/Denver/.test(dock.lead));
    const saved = JSON.parse(store.get('viperMobileParserMap'));
    ok('prefs: tool and clock kept; no spot, time or day stored', saved.zone === 'America/Denver' && saved.tool === 'layers' && !('spot' in saved) && !('whenMs' in saved) && !('day' in saved));
    u._onInsGeo({ type: 'geo-acc', v: 100 });
    ok('accuracy filter hides the wide record and says so', u._g.pts.length === 8 && u._g.accDropped === 1
        && /1 record is hidden by the accuracy setting/.test(dock.cards.find(c => c.id === 'geo-acc').text));
    ok('map panels: no verdict words', !verdictRe.test(panel() + els['[data-mp-mread]'].innerHTML + ls));
    store.delete('viperMobileParserMap');
}

async function appsUiTests(UI) {
    console.log('app records UI (mixin, no DOM)');
    require(path.join(MP, 'mp-appdata.js'));
    require(path.join(MP, 'mp-apps.js'));
    ok('apps mixin installed', typeof UI.prototype._paintApps === 'function' && UI.APPS_MODE_KEY === 'viperMobileParserAppsMode');
    const H = 3600000, MN = 60000, T = Date.UTC(2026, 0, 2, 10, 0, 0);
    const iso = (ms) => new Date(ms).toISOString();
    let n = 0;
    const cb = (o) => Object.assign({ id: 'ar' + (++n), member: 'x.db', table: 't', rowid: n }, o);
    const kc = (appId, app, label, start, end, extra) => cb({ app, appId, category: 'Device activity: ' + label, title: app, timestamp: start, timeLabel: 'Start',
        fields: [['End (UTC)', end != null ? iso(end) : 'no value', 'converted by VIPER']].concat(extra || []) });
    const SF = 'com.apple.mobilesafari', NT = 'com.apple.mobilenotes';
    const rows = [
        cb({ app: 'Safari', appId: SF, category: 'Web history', title: 'Example', url: 'https://www.example.test/a', timestamp: T }),
        cb({ app: 'Safari', appId: SF, category: 'Web history', title: 'Example B', url: 'https://example.test/b', timestamp: T + H }),
        cb({ app: 'Safari', appId: SF, category: 'Web history (search results page)', title: 'pizza - Search', url: 'https://search.test/?q=pizza', text: 'pizza', timestamp: T + 2 * H }),
        cb({ app: 'Safari', appId: SF, category: 'Bookmark', title: 'Fav', url: 'https://example.test/', timestamp: null }),
        cb({ app: 'Notes', appId: NT, category: 'Note', title: 'Groceries', text: 'milk', timestamp: T,
             fields: [['Folder (folder row ZTITLE2)', 'Lists'], ['Note text', 'milk\neggs', 'decoded'], ['Modified (UTC)', iso(T + 5 * H), 'converted by VIPER']] }),
        cb({ app: 'Maps', appId: 'com.apple.Maps', category: 'Maps search', title: 'coffee', timestamp: T + 2 * H,
             fields: [['Search text (ZQUERY)', 'coffee'], ['Latitude (ZLATITUDE)', '10.5'], ['Longitude (ZLONGITUDE)', '20.25']] }),
        kc(SF, 'Safari', 'App in use', T, T + 10 * MN),
        kc(SF, 'Safari', 'App in use', Date.UTC(2026, 0, 2, 23, 50), Date.UTC(2026, 0, 3, 0, 20)),
        kc(NT, 'Notes', 'App in use', T + H, T + H + 30 * MN),
        kc('com.apple.coreduet', 'knowledgeC (device activity)', 'Device lock state', T - H, T - 30 * MN, [['Value integer (ZOBJECT.ZVALUEINTEGER)', '1']]),
        kc(NT, 'Notes', 'Notification', T + 20 * MN, null),
    ];
    const ext = A.summarizeCellebrite({ id: 'gkapps', sourceTool: 'graykey', platform: 'ios', deviceLabel: 'Test iPhone', counts: { appdata: rows.length, sms: 3 } });
    const recs = A.cellebriteRecords('appdata', { records: rows }, { summary: ext });
    const prov = { vendor: 'graykey', vendorLabel: 'GrayKey' };
    const tm = (ms) => ({ ms, basis: 'utc', display: iso(ms).replace('T', ' ').slice(0, 19) + ' (UTC)', basisLabel: 'UTC' });
    const wa = (id, ms, dir, who, text) => ({ recordId: 'message:' + id, kind: 'message', cells: { service: 'WhatsApp', person: who }, time: tm(ms), src: {}, threadKey: 'chat:wa1',
        threadTitle: '', text, dir, person: who, personKey: 'name:' + who, attachments: 0, fields: [['Text', text]], raw: {}, provenance: prov, flag: { section: 'sms', key: id }, search: text.toLowerCase() });
    const msgs = [wa('w1', T + 3 * H, 'in', 'synthetic_a', 'hello from the app'), wa('w2', T + 3 * H + MN, 'out', '', 'reply in the app'),
        Object.assign(wa('s1', T, 'in', 'synthetic_b', 'plain text'), { cells: { service: 'SMS' } })];
    const flags = new Set();
    let setFlagsCalls = 0, toggles = 0, dock = null;
    const els = {};
    for (const s of ['[data-mp-listcount]', '[data-mp-abody]', '[data-mp-atrail]', '[data-mp-apps="zone"]']) els[s] = fakeEl();
    const main = fakeEl({ querySelector: (s) => els[s] || null });
    const u = Object.create(UI.prototype);
    Object.assign(u, {
        st: { view: 'list', kind: 'appdata', filter: '', person: null, day: null, selId: null, dockTab: 'ins' },
        m: {
            flagSet: () => new Set(flags),
            isFlagged: (e, r) => flags.has(String(r.flag.key)),
            toggleFlag: (e, r) => { toggles++; const k = String(r.flag.key); if (flags.has(k)) flags.delete(k); else flags.add(k); },
            setFlags: (e, list, on) => { setFlagsCalls++; let c = 0; for (const r of list) { const k = String(r.flag.key); if (on && !flags.has(k)) { flags.add(k); c++; } else if (!on && flags.has(k)) { flags.delete(k); c++; } } return c; },
            loadRecords: async (e, kind) => (kind === 'message' ? { state: 'imported', records: msgs } : { state: 'imported', records: recs, notes: [] }),
            deviceTimeZone: async () => ({ zone: 'America/Denver' }),
        },
        _q: (s) => els[s] || null, root: null, _paintTok: 1,
        _paintDock: (cards, lead) => { dock = { cards, lead }; }, _paintDetail: () => {},
    });
    const body = () => els['[data-mp-abody]'].innerHTML;
    const click = (act, attrs) => u._onClickExt(act, fakeEl({ attrs: attrs || {} }));
    store.delete('viperMobileParserApps'); store.delete('viperMobileParserAppsMode');
    ok('apps: App records open by app by default; Table is the switch', u._isApps() && /data-mp-act="appsmode" data-mode="table"/.test(u._appsSegHtml()));
    store.set('viperMobileParserAppsMode', 'table');
    ok('apps: Table choice is remembered', !u._isApps());
    store.delete('viperMobileParserAppsMode');
    await u._paintApps(main, ext, 1);
    ok('apps: reads app records and app messages (not SMS)', u._apD && u._apD.msgs.length === 2 && u._all.length === recs.length + 2, u._apD && u._apD.msgs.length);
    ok('apps: count line names apps and records', /^\d+ apps · 13 records$/.test(els['[data-mp-listcount]'].textContent), els['[data-mp-listcount]'].textContent);
    const g0 = body();
    ok('grid: a card per app plus the all-apps device activity card', /data-key="id:com\.apple\.mobilesafari"/.test(g0) && /data-key="id:com\.apple\.mobilenotes"/.test(g0)
        && /data-key="id:com\.apple\.maps"/.test(g0) && /data-key="__activity__"/.test(g0) && /mp-acard is-dev/.test(g0) && /WhatsApp/.test(g0));
    ok('grid: cards say what was recovered with counts, and first / last time', /🌐 History <b>3<\/b>/.test(g0) && /🔖 Bookmarks <b>1<\/b>/.test(g0)
        && /2026-01-02 10:00 → /.test(g0) && /with no time/.test(g0));
    ok('grid: every card carries the source chip; the clock is stated', (g0.match(/mp-chip-graykey/g) || []).length >= 5 && /Times in UTC \(as stored\)/.test(g0));
    ok('grid: feature chips', /data-mp-act="ap-feat" data-feat="note"/.test(g0) && /data-mp-act="ap-feat" data-feat="chat"/.test(g0));
    const ids = dock.cards.map(c => c.id);
    ok('dock: Apps card and the Messages note', ids[0] === 'apps' && ids.includes('appmsg') && /a flag on one is a flag on both/.test(dock.cards.find(c => c.id === 'appmsg').text));
    ok('dock: no verdict words', !dock.cards.some(c => verdictRe.test(c.title + c.text + (c.how || ''))));
    click('ap-feat', { 'data-feat': 'note' });
    ok('grid: a feature chip keeps only apps with it', /data-key="id:com\.apple\.mobilenotes"/.test(body()) && !/data-key="id:com\.apple\.mobilesafari"/.test(body()));
    click('ap-feat', { 'data-feat': '' });
    u.st.filter = 'pizza';
    u._appsApply(false);
    ok('grid: the filter keeps apps with a matching record and says the count', /data-key="id:com\.apple\.mobilesafari"/.test(body()) && /1 match/.test(body()) && !/data-key="id:com\.apple\.mobilenotes"/.test(body()));
    u.st.filter = '';
    // Safari page
    click('ap-app', { 'data-key': 'id:' + SF });
    let b = body();
    ok('page: trail back to all apps; a tab per feature with counts', /All apps/.test(els['[data-mp-atrail]'].innerHTML)
        && /data-tab="browse"/.test(b) && /data-tab="search"/.test(b) && /data-tab="bookmark"/.test(b) && /data-tab="activity"/.test(b) && /mp-atab is-on" data-mp-act="ap-tab" data-tab="browse"/.test(b));
    ok('history: sites grouped by domain ("www." left out), records over time', /data-dom="example\.test"/.test(b) && !/data-dom="www\./.test(b) && /mp-abars/.test(b)
        && /3 history records on 2 sites/.test(b) && /1 search phrase read from these addresses/.test(b));
    click('ap-dom', { 'data-dom': 'example.test' });
    b = body();
    ok('history: a site opens to its rows; each row has the chip and its own flag', (b.match(/data-mp-act="ap-sel"/g) || []).length === 2 && (b.match(/data-mp-act="ap-flag"/g) || []).length === 2
        && /mp-adom is-open/.test(b) && /Flag all 2 records on this site/.test(b));
    const bi = /data-mp-act="ap-flagall" data-n="(\d+)">Flag all 2 records on this site/.exec(b);
    click('ap-flagall', { 'data-n': bi ? bi[1] : '-1' });
    ok('history: bulk flag from the button that names the count', flags.size === 2 && setFlagsCalls === 1);
    u._appsLocal();
    ok('history: after flagging, Remove names the count; rows marked', /Remove the 2 flags on this site/.test(body()) && /mp-arow is-flag|mp-arow  is-flag/.test(body()));
    flags.clear();
    click('ap-tab', { 'data-tab': 'search' });
    b = body();
    ok('searches: words pulled out, how they were obtained is said', /<b class="mp-break">pizza<\/b>/.test(b) && /read by VIPER from the search page address/.test(b));
    click('ap-tab', { 'data-tab': 'activity' });
    b = body();
    ok('activity (Safari): day strip, latest day open, lanes, clock stated', /mp-aday is-on" data-mp-act="ap-day" data-day="2026-01-03"/.test(b) && /mp-alane/.test(b) && /00:00 to 24:00 UTC/.test(b));
    u._onKeyApps({ key: 'ArrowLeft', preventDefault() {} });
    b = body();
    ok('activity: ← steps to the earlier day', /<b>Fri 2026-01-02<\/b>/.test(b) && /mp-aseg/.test(b), (b.match(/<b>[A-Z][a-z]{2} [\d-]+<\/b>/) || [])[0]);
    ok('activity: bar tips give start → end and say how the length is worked out', /end minus start/.test(b) && /10:00:00 → 2026-01-02 10:10:00/.test(b));
    u._onKeyApps({ key: 'Escape', preventDefault() {} });
    ok('Esc: page → grid', !u._apst().app && /mp-agrid/.test(body()));
    // Device activity, all apps
    click('ap-app', { 'data-key': '__activity__' });
    u._apst().day = '2026-01-02';
    u._apPaintBody(true);
    b = body();
    ok('activity (all apps): app lanes plus phone state and notifications', /Safari · 20 min/.test(b) && /Notes · 30 min/.test(b) && /Lock state/.test(b) && /Notifications · 1/.test(b)
        && /value as stored: 1/.test(b) && /VIPER does not say what they mean on the phone/.test(b));
    const segRid = /mp-aseg[^"]*" style="[^"]*" data-mp-act="ap-sel" data-rid="([^"]+)"/.exec(b);
    click('ap-sel', { 'data-rid': segRid ? segRid[1] : '' });
    ok('activity: a bar selects its record (record view in the dock)', !!u._sel() && u._sel().recordId === (segRid && segRid[1]) && u.st.dockTab === 'rec' && u._appsRecWord() === 'Record');
    u._onKeyApps({ key: 'f', preventDefault() {} });
    ok('F flags the selected record', toggles === 1 && flags.size === 1);
    flags.clear();
    u._onKeyApps({ key: 'Escape', preventDefault() {} });
    ok('Esc: selection first', u.st.selId === null && u._apst().app === '__activity__');
    u._apHome();
    // Notes
    click('ap-app', { 'data-key': 'id:' + NT });
    b = body();
    ok('notes: folder chips, list, reader waiting for a pick', /📁 Lists/.test(b) && /mp-anitem/.test(b) && /Select a note to read it/.test(b));
    const noteRid = recs.find(r => r.src.title === 'Groceries').recordId;
    click('ap-sel', { 'data-rid': noteRid });
    b = body();
    ok('notes: the reader shows the text as decoded, with folder and times', /<div class="mp-antext">milk\neggs<\/div>/.test(b) && /mp-anread-h/.test(b) && /Lists/.test(b) && /2026-01-02 15:00/.test(b));
    u._apHome();
    // Maps
    click('ap-app', { 'data-key': 'id:com.apple.maps' });
    b = body();
    ok('maps: searches listed with the stored position; no address lookup', /coffee/.test(b) && /10\.50000, 20\.25000/.test(b) && /VIPER does not look up addresses or draw routes/.test(b));
    u._apHome();
    // WhatsApp conversation
    const waKey = u._apD.model.apps.find(a => a.name === 'WhatsApp').key;
    click('ap-app', { 'data-key': waKey });
    b = body();
    ok('conversations: threads and bubbles, in and out', /mp-athr is-sel/.test(b) && /mp-msg is-in/.test(b) && /mp-msg is-out/.test(b) && /hello from the app/.test(b) && /reply in the app/.test(b));
    ok('conversations: Open in Messages offered; same records as Messages', /data-mp-act="ap-openmsg"/.test(b) && /Grouped by the conversation id the tool stored/.test(b));
    click('ap-sel', { 'data-rid': 'message:w1' });
    ok('conversations: a bubble selects the message; no thread list repeated in the dock', u._sel() && u._sel().recordId === 'message:w1' && u._appsRecWord() === 'Message' && u._threadHtml(u._sel()) === '');
    let opened = null; u.openRecord = (e, kind, rid) => { opened = [kind, rid]; };
    click('ap-openmsg', { 'data-rid': 'message:w1' });
    ok('conversations: Open in Messages goes to the message', opened && opened[0] === 'message' && opened[1] === 'message:w1');
    u.st.selId = null;
    u._apHome();
    // Clock
    u._onChangeExt({ target: fakeEl({ value: 'America/Denver', attrs: { 'data-mp-apps': 'zone' } }) });
    ok('clock: another zone is said as converted', /Times in America\/Denver \(converted from the stored UTC\)/.test(body()) && /2026-01-02 03:00/.test(body()));
    const saved = JSON.parse(store.get('viperMobileParserApps'));
    ok('prefs: only the clock and the sort are kept', saved.zone === 'America/Denver' && Object.keys(saved).sort().join() === 'sort,zone');
    ok('apps view: no verdict words', !verdictRe.test(g0 + body()));
    store.delete('viperMobileParserApps');
    u._appsStop();
    ok('stop: drops the view data', u._apD === null);
}

async function galleryUiTests() {
    console.log('gallery UI (mixin, no DOM)');
    const ssn = new Map();
    globalThis.sessionStorage = { getItem: (k) => (ssn.has(k) ? ssn.get(k) : null), setItem: (k, v) => ssn.set(k, String(v)), removeItem: (k) => ssn.delete(k) };
    require(path.join(MP, 'mp-ui.js'));
    require(path.join(MP, 'mp-gallery.js'));
    const UI = globalThis.MobileParserUI;
    ok('mixin installed on MobileParserUI', typeof UI.prototype._paintGallery === 'function' && UI.MEDIA_MODE_KEY === 'viperMobileParserMediaMode');
    const prov = { vendor: 'graykey', vendorLabel: 'GrayKey' };
    const gp = pool.map(r => Object.assign({}, r, { provenance: prov }));
    const els = { '[data-mp-gscroll]': { clientWidth: 512, clientHeight: 1000, scrollTop: 0 }, '[data-mp-gcanvas]': { style: {}, innerHTML: '' } };
    const asked = [], flagged = [];
    const u = Object.create(UI.prototype);
    Object.assign(u, {
        st: { view: 'list', kind: 'media', filter: '', person: null, day: null, selId: null, dockTab: 'rec' },
        m: { isFlagged: (e, r) => r.recordId === 'b', toggleFlag: (e, r) => flagged.push(r.recordId), allNotes: () => [],
             mediaThumb: (e, r) => { asked.push(r.recordId); return Promise.resolve(r.gallery.type === 'photo' ? { url: 'data:image/jpeg;base64,AA' } : { icon: r.gallery.type }); } },
        _q: (s) => els[s] || null, _listExt: { id: 'x1', noteKey: 'k' },
        _all: gp, _gByRid: new Map(gp.map(r => [r.recordId, r])), _galOn: true, _gThumb: new Map(), _gQ: [], _gPending: new Set(),
        _gActive: 0, _gVis: new Set(), _gRevealed: new Set(), _insCards: [],
    });
    store.delete('viperMobileParserBlur'); store.delete('viperMobileParserGallery');
    u._applyGalleryFilter();
    const cv = els['[data-mp-gcanvas]'];
    ok('gallery: 3 columns of 160 px tiles fit in 512 px', u._gl.cols === 3);
    ok('gallery: rows follow galleryOrder (newest first, undated last)', u._rows.map(r => r.recordId).join('') === 'cabefd', u._rows.map(r => r.recordId).join(''));
    ok('gallery: day headers with counts', /2026-01-02 <span class="mp-sub">· 2 files/.test(cv.innerHTML) && /No date taken or modified recorded/.test(cv.innerHTML));
    ok('gallery: every tile carries its source chip and a flag button', (cv.innerHTML.match(/data-mp-gt="/g) || []).length === 6
        && (cv.innerHTML.match(/mp-chip-graykey/g) || []).length === 6 && (cv.innerHTML.match(/data-mp-act="gflag"/g) || []).length === 6);
    ok('gallery: flagged tile is marked', /class="mp-gt\s+is-flag" data-mp-act="gsel" data-mp-gt="b"/.test(cv.innerHTML));
    ok('gallery: undated tile says "no date"', /no date/.test(cv.innerHTML));
    ok('gallery: at most 4 thumbnails read at once', asked.length === 4, asked);
    await new Promise(r => setTimeout(r, 20));
    ok('gallery: the rest are read as the first finish', asked.length === 6, asked);
    u._paintGalleryRows(true);
    ok('gallery: blur is off by default (pictures shown, no reveal buttons)', !/is-blur/.test(cv.innerHTML) && !/greveal/.test(cv.innerHTML) && /data:image\/jpeg/.test(cv.innerHTML));
    store.set('viperMobileParserBlur', '1');
    u._paintGalleryRows(true);
    ok('gallery: Blur on: thumbnails blurred until revealed, with a reveal button', /mp-gt-img is-blur/.test(cv.innerHTML) && /data-mp-act="greveal" data-rid="a"/.test(cv.innerHTML));
    u._onClickExt('greveal', { getAttribute: (k) => (k === 'data-rid' ? 'a' : null) });
    ok('gallery: reveal one tile', !/data-mp-act="greveal" data-rid="a"/.test(cv.innerHTML) && /data-mp-act="greveal" data-rid="b"/.test(cv.innerHTML));
    store.set('viperMobileParserBlur', '0');
    u._paintGalleryRows(true);
    ok('gallery: Blur thumbnails off shows every picture', !/is-blur/.test(cv.innerHTML) && !/greveal/.test(cv.innerHTML));
    store.set('viperMobileParserBlur', '1');
    ssn.set('viperMobileParserRevealAll', '1');
    u._paintGalleryRows(true);
    ok('gallery: Reveal all (this session)', !/is-blur/.test(cv.innerHTML));
    ssn.delete('viperMobileParserRevealAll');
    store.delete('viperMobileParserBlur');
    const key = (k) => ({ key: k, preventDefault() {} });
    const seq = [];
    for (const k of ['ArrowRight', 'ArrowDown', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'ArrowLeft']) { u._onKeyGallery(key(k)); seq.push(u.st.selId); }
    ok('gallery keys: → selects first, ↓ next row (same column or last), ← → step', seq.join('') === 'cabeac', seq.join(''));
    u._onKeyGallery(key('f'));
    ok('gallery keys: F flags the selected file', flagged.join() === 'c');
    u._gst().dir = 'asc'; u._gst().type = 'photo';
    u._applyGalleryFilter();
    ok('gallery: oldest first, photos only', u._rows.map(r => r.recordId).join('') === 'bafd', u._rows.map(r => r.recordId).join(''));
    ok('gallery: selection outside the filter is cleared', u.st.selId === null);
    u._gst().size = 'l';
    u._galLayout();
    ok('gallery: large tiles → 2 columns', u._gl.cols === 2);
    els['[data-mp-gscroll]'].clientHeight = 50;
    u._paintGalleryRows(true);
    ok('gallery: only tiles near the screen are drawn', (cv.innerHTML.match(/data-mp-gt="/g) || []).length === 2, (cv.innerHTML.match(/data-mp-gt="/g) || []).length);
    const html = u._exifHtml(ef);
    ok('EXIF panel: summary, copy coordinates, all tags count', /Date taken \(DateTimeOriginal\)/.test(html) && /data-mp-act="gcopy" data-v="39\.500000, -104\.250000"/.test(html) && /All tags as stored \(7\)/.test(html));
    ok('EXIF panel: honest states', /Locked\./.test(u._exifHtml({ state: 'locked', reason: 'r' })) && /Try again/.test(u._exifHtml({ state: 'error', reason: 'r' }))
        && /Not parsed\./.test(u._exifHtml({ state: 'not-parsed', reason: 'r' })) && /No EXIF tags\./.test(u._exifHtml({ state: 'none', reason: 'r' })));
    ok('EXIF panel: cut-off read is said', /read the first 4\.0 MB/.test(u._exifHtml(Object.assign({}, ef, { truncated: true, bytesRead: 4194304 }))));
    ok('EXIF panel: empty value shown as "no value"', /mp-novalue">no value/.test(u._exifHtml(Object.assign({}, ef, { summary: [['Lens', '']] }))));
    ok('app icon cell: reading / no icon with reason / picture with its source', /…/.test(u._iconHtml(undefined))
        && /class="mp-noicon" title="No icon for this app in the extraction">no icon</.test(u._iconHtml({ none: 'No icon for this app in the extraction' }))
        && /<img class="" src="data:image\/png;base64,AA" alt="" title="Icon\.db › icon › row 3 &quot;x&quot;"/.test(u._iconHtml({ url: 'data:image/png;base64,AA', note: 'Icon.db › icon › row 3 "x"' })));
    ok('app icon: large version in the record view', /class="mp-appicon-big"/.test(u._iconHtml({ url: 'data:image/png;base64,AA' }, true)));
    connectionsUiTests(UI);
    await mapUiTests(UI);
    await dockDrawerTests(UI);
    await appsUiTests(UI);
    delete globalThis.MobileParserUI;   // the module tests below run without a UI
}

async function dockDrawerTests(UI) {
    console.log('dock drawer (no DOM)');
    ok('drawer key exported', UI.DOCK_KEY === 'viperMobileParserDock');
    const cls = () => { const s = new Set(); return { toggle: (c, on) => (on ? s.add(c) : s.delete(c)), contains: (c) => s.has(c) }; };
    const dock = fakeEl({ classList: cls() });
    const mbody = fakeEl({ classList: cls() });
    const u = Object.create(UI.prototype);
    Object.assign(u, {
        st: { view: 'locations', selId: 'r1', dockTab: 'ins' },
        root: { contains: () => true },
        _q: (s) => (s === '[data-mp-dock]' ? dock : s === '[data-mp-body]' ? mbody : null),
        _isConvo: () => false, _isGallery: () => false, _isMap: () => true,
        _ext: () => null, _paintDetail() {},
    });
    store.delete(UI.DOCK_KEY);
    const cards = [{ title: 'Places', text: '3 numbered places' }];
    u._paintDock(cards, 'lead');
    ok('drawer: open by default, with a hide button', !dock.classList.contains('is-off') && !mbody.classList.contains('is-dockoff')
        && /data-mp-act="dock" data-open="0"/.test(dock.innerHTML) && /Nothing is flagged by the software/.test(dock.innerHTML));
    const click = (open) => u._onClick({ target: { closest: () => fakeEl({ attrs: { 'data-mp-act': 'dock', 'data-open': open } }) } });
    await click('0');
    ok('drawer: hide folds to a rail and is remembered', store.get(UI.DOCK_KEY) === 'closed' && dock.classList.contains('is-off') && mbody.classList.contains('is-dockoff')
        && /class="mp-dockrail" data-mp-act="dock" data-open="1"/.test(dock.innerHTML) && /Location · Insights/.test(dock.innerHTML));
    ok('drawer: rail marks a selected location', /mp-dockrail-dot/.test(dock.innerHTML) && !/mp-ins-t/.test(dock.innerHTML));
    await click('1');
    ok('drawer: rail opens it again (cards kept)', !store.has(UI.DOCK_KEY) && !dock.classList.contains('is-off') && !mbody.classList.contains('is-dockoff')
        && /3 numbered places/.test(dock.innerHTML));
    u._isMap = () => false;
    u._paintDock(cards, '');
    ok('drawer: plain insights dock has the hide button too', /mp-dock-hrow[\s\S]*data-mp-act="dock" data-open="0"/.test(dock.innerHTML));
    const css = fs.readFileSync(path.join(MP, 'mobile-parser.css'), 'utf8');
    ok('drawer: closed grid keeps a rail column (wide and narrow)', (css.match(/\.mp-shell \.mp-body\.is-dockoff \{ grid-template-columns: \d+px minmax\(0, 1fr\) 30px; \}/g) || []).length === 2);
    const src = fs.readFileSync(path.join(MP, 'mp-ui.js'), 'utf8');
    ok('fit: page scroller watched and unwatched', /_fitUnwatch\(\)/.test(src) && /this\._fitRO\.disconnect\(\)/.test(src) && /removeEventListener\('scroll', this\._onFitScroll\)/.test(src));
    store.delete(UI.DOCK_KEY);
}

// ─── module with fake engines ───────────────────────────────────────────
(async () => {
    await galleryUiTests();
    console.log('module (fake engines)');
    const toggled = [];
    globalThis.cellebriteModule = {
        caseId: 'case1', data: { imports: [cbImp] }, ui: { _srcBtn: (s, r) => `<button data-src="${s}:${r.id}">Source</button>` },
        loadSurface: async (id, s) => (/^imp_gk/.test(id) ? cbSurfaces[s] : null),
        _citationFor: (imp, s, it) => cite(s, it),
        toggleFlag(section, key) {
            const imp = this.data.imports.find(i => i.id === this.activeImportId);
            const arr = imp.flagged[section] || (imp.flagged[section] = []);
            const i = arr.indexOf(key);
            if (i >= 0) arr.splice(i, 1); else arr.push(key);
            toggled.push([this.activeImportId, section, key]);
            return i < 0;
        },
        render() {},
    };
    globalThis.datapilotModule = { caseId: 'case1', data: { imports: [dpImp] }, ui: {}, render() {}, _citationFor: () => ({ memberHints: ['Messages.csv'], values: ['dp hi'], labels: ['Text'] }) };
    const mod = new MobileParserModule('case1', 'C-1', 'Test');
    const exts = mod.extractions();
    ok('one list of extractions across both engines, by import time', exts.length === 2 && exts[0].id === 'cb:imp_gk1' && exts[1].id === 'dp:dp1');
    const ext = exts[0];
    const r = await mod.loadRecords(ext, 'message');
    ok('loadRecords reads the engine surface', r.state === 'imported' && r.records.length === 3 && r.notes.length === 1);
    ok('loadRecords is cached', (await mod.loadRecords(ext, 'message')) === r);
    const vs = await mod._videoStill(ext, { kind: 'media', gallery: { type: 'video' }, src: {}, media: { engine: 'cellebrite' } });
    ok('video tile without a screen keeps the video icon with the reason', vs && vs.icon === 'video' && /Open it to play/.test(vs.note) && !vs.url);
    ok('video tiles ask for a still (not a bare icon)', /if \(g\.type === 'video'\) return this\._videoStill\(ext, rec\);/.test(fs.readFileSync(path.join(MP, 'mp-module.js'), 'utf8')));
    ok('zero-count list says zero', (await mod.loadRecords(ext, 'call')).state === 'zero');
    ok('not-parsed list says not parsed', (await mod.loadRecords(exts[1], 'location')).state === 'not-parsed');
    const dpMsgs = await mod.loadRecords(exts[1], 'message');
    ok('DP locator from the engine citation', dpMsgs.records[0].provenance.locator === 'Messages.csv · DataPilot record no. 7' && dpMsgs.records[0].provenance.citeValues[0][1] === 'dp hi');
    ok('isFlagged reads the engine flags', mod.isFlagged(ext, r.records[1]) === true && mod.isFlagged(ext, r.records[0]) === false);
    const fs1 = mod.flagSet(ext, 'sms');
    ok('flagSet agrees with isFlagged (for painting conversations)', fs1.has('m2') && !fs1.has('m1') && r.records.every(x => fs1.has(x.flag.key) === mod.isFlagged(ext, x)));
    ok('flagSet of a section with no flags is empty', mod.flagSet(ext, 'calls').size === 0 && mod.flagSet(exts[1], 'messages').size === 0);
    let localEvents = 0;
    mod.onChange((why) => { if (why === 'local') localEvents++; });
    const on = mod.toggleFlag(ext, r.records[0]);
    ok('toggleFlag goes through the engine on the right import', on === true && toggled[0].join('|') === 'imp_gk1|sms|m1' && mod.isFlagged(ext, r.records[0]));
    ok('toggleFlag tells the UI', localEvents === 1);
    mod.toggleFlag(ext, r.records[0]);
    ok('flag count', mod.flagCount(ext) === 2 && mod.totalFlags() === 4);
    const fl = await mod.flaggedFor(ext);
    ok('flagged: found records', fl.found.length === 1 && fl.found[0].recordId === 'message:m2');
    ok('flagged: missing record kept as an orphan', fl.orphans.length === 1 && fl.orphans[0].key === 'com.example.gone');
    const fd = await mod.flaggedFor(exts[1]);
    ok('flagged: sections this tab does not list are counted, not dropped', fd.otherSections.length === 1 && fd.otherSections[0].section === 'calendar' && fd.found.length === 1);
    ok('engine Source button for a record', mod.sourceButtonHtml(ext, r.records[0]).includes('data-src="sms:m1"'));

    // app icons: from the engine's stored icons, honest when absent
    {
        const app = (pkg, extra) => ({ recordId: 'app:' + pkg, kind: 'app', cells: { pkg }, src: Object.assign({ packageName: pkg }, extra || {}) });
        const hadIcons = Object.prototype.hasOwnProperty.call(cbSurfaces, 'appicons');
        const old = cbSurfaces.appicons;
        delete cbSurfaces.appicons;
        const n0 = await mod.appIcon(ext, app('com.example.old'));
        ok('icons: import made before icons were read → says so', !n0.url && /import it again/.test(n0.none), n0);
        cbSurfaces.appicons = { version: 1, icons: { 'com.example.a': { dataUri: 'data:image/png;base64,AA', note: 'Launcher icon cache (Icon.db › icon › row 3)' } } };
        const a = app('com.example.a');
        const v = await mod.appIcon(ext, a);
        ok('icons: icon found by package, with its source', v.url === 'data:image/png;base64,AA' && /row 3/.test(v.note));
        ok('icons: cached, and readable synchronously once read', mod.appIcon(ext, a) === mod.appIcon(ext, a) && mod.appIconNow(ext, a) === v);
        ok('icons: not read yet → undefined (cell shows a placeholder)', mod.appIconNow(ext, app('com.example.unread')) === undefined);
        const nb = await mod.appIcon(ext, app('com.example.b'));
        ok('icons: no icon for this app → "no icon", never a stand-in', !nb.url && nb.none === 'No icon for this app in the extraction');
        const np = await mod.appIcon(ext, app('constructor'));
        ok('icons: object keys are not icons', !np.url);
        globalThis.datapilotModule.readMedia = async (p) => (p === 'icons/a.png' ? 'data:image/png;base64,BB' : null);
        const d1 = await mod.appIcon(exts[1], app('dp.a', { iconPath: 'icons/a.png' }));
        ok('icons: DataPilot icon file read through the engine', d1.url === 'data:image/png;base64,BB' && /icons\/a\.png/.test(d1.note));
        const d2 = await mod.appIcon(exts[1], app('dp.b', { iconPath: '' }));
        const d3 = await mod.appIcon(exts[1], app('dp.c', { iconPath: 'icons/missing.png' }));
        ok('icons: DataPilot without / with an unreadable icon file says so', /did not record an icon/.test(d2.none) && /could not be read/.test(d3.none));
        if (hadIcons) cbSurfaces.appicons = old; else delete cbSurfaces.appicons;
    }

    // contact annotations (Connections): separate layer, delete when empty
    const evBefore = JSON.stringify(cbImp);
    const le0 = localEvents;
    mod.setContactAnn(ext, 'tel:5550100001', { flagged: true, tag: '  family ' }, 'Alex Sample');
    const ca = mod.contactAnn(ext, 'tel:5550100001');
    ok('contact annotation saved under the case key, trimmed, outside the evidence', store.has('mobileParserContacts_case1') && ca.flagged === true && ca.tag === 'family'
        && ca.label === 'Alex Sample' && ca.flaggedAt && JSON.stringify(cbImp) === evBefore);
    ok('contact annotation tells the UI', localEvents === le0 + 1);
    ok('flaggedContacts lists it with its extraction', mod.flaggedContacts().length === 1 && mod.flaggedContacts()[0].ext.id === ext.id && mod.flaggedContacts()[0].key === 'tel:5550100001');
    mod.setContactAnn(ext, 'tel:5550100001', { flagged: false });
    ok('unflag keeps the tag', mod.flaggedContacts().length === 0 && mod.contactAnn(ext, 'tel:5550100001').tag === 'family');
    mod.setContactAnn(ext, 'tel:5550100001', { tag: '' });
    ok('empty annotation is deleted', mod.contactAnn(ext, 'tel:5550100001') === null && Object.keys(JSON.parse(store.get('mobileParserContacts_case1')).ann).length === 0);
    ok('contact annotation needs an extraction and a key', mod.setContactAnn(null, 'x', { pinned: true }) === false && mod.setContactAnn(ext, '', { pinned: true }) === false);

    // notes: separate layer, survives re-import, orphans kept
    const before = JSON.stringify(cbImp);
    mod.setNote(ext, r.records[2], '  check this thread  ');
    ok('note saved, trimmed, outside the evidence', mod.getNote(ext, r.records[2]).text === 'check this thread' && JSON.stringify(cbImp) === before);
    ok('note stored under the case key', store.has('mobileParserNotes_case1'));
    ok('note keeps a summary and provenance', (() => { const n = mod.getNote(ext, r.records[2]); return n.kind === 'message' && n.provenance.chip === 'GK' && n.summary.includes('2026-01-03'); })());
    // re-import: same source file, new import id
    globalThis.cellebriteModule.data.imports = [Object.assign({}, cbImp, { id: 'imp_gk2' })];
    mod._dropStale();
    const ext2 = mod.extractions().find(e => e.engine === 'cellebrite');
    const r2 = await mod.loadRecords(ext2, 'message');
    ok('after re-import the note is still on the same record', ext2.id === 'cb:imp_gk2' && mod.getNote(ext2, r2.records[2]) && mod.getNote(ext2, r2.records[2]).text === 'check this thread');
    // extraction removed: the note is kept as an orphan
    globalThis.cellebriteModule.data.imports = [];
    const orphans = mod.allNotes().filter(n => !n.ext);
    ok('removed extraction: note kept and listed as not loaded', orphans.length === 1 && orphans[0].recordId === 'message:m3' && mod.noteCount() === 1);
    globalThis.cellebriteModule.data.imports = [cbImp];
    mod.setNote(mod.extraction('cb:imp_gk1'), r.records[2], '');
    ok('empty note deletes it', mod.noteCount() === 0);
    globalThis.cellebriteModule.caseId = 'other';
    ok('an engine for another case is ignored', mod.extractions().length === 1 && mod.extractions()[0].engine === 'datapilot');

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
