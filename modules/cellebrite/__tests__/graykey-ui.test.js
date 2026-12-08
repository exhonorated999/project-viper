/**
 * GrayKey (Magnet) — renderer wiring on the Phone Extractions tab.
 *
 * The GrayKey import reuses the Cellebrite tab's UI. This pins the parts
 * that change with the source tool / platform:
 *   - tool + platform helpers and the source badge text;
 *   - the subject block of an evidence push (iOS rows, Extraction Tool,
 *     Source File = the GrayKey zip, not the relocated extracted folder);
 *   - iPhone citations point at the iOS databases, never at Android ones;
 *   - HEIC note, message attachment chips, Photos flags summary;
 *   - location history data (sorting, span, draw cap) and its card;
 *   - verify wording names GrayKey, and VIPER's own hash when GrayKey
 *     shipped none;
 *   - GrayKey source card: hash verdict + withheld keychain notice;
 *   - the GrayKey confirm facts and the import call (scan:null, stagingDir,
 *     diskBlocked advice);
 *   - Evidence form / preload / scanner wiring is present.
 *
 * Synthetic values only — no real phone data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\graykey-ui.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const toasts = [];
const alerts = [];
const win = {
    console, Date, Number, Math, JSON, Map, Set, Promise, setTimeout, clearTimeout,
    viperToast: (m, k) => toasts.push([m, k]),
    alert: (m) => alerts.push(m),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
};
win.window = win;
vm.createContext(win);
vm.runInContext(read('modules', 'cellebrite', 'cellebrite-module.js'), win);
vm.runInContext(read('modules', 'cellebrite', 'cellebrite-ui.js'), win);

const mod = new win.CellebriteModule('c-1', 'T-1', 'Test');
const UI = new win.CellebriteUI(mod);
mod.ui = UI;

// ── synthetic imports ─────────────────────────────────────────────────────
const GK_ZIP = 'D:\\Exports\\SYNTH-0001_export.zip';
const gkIos = {
    id: 'imp-gk-ios', sourceTool: 'graykey', platform: 'ios', deviceLabel: 'Apple iPhone',
    evidenceTag: 'EVID-GK-000001', createdAt: '2026-01-02T03:04:05Z',
    sourcePath: 'E:\\Moved\\extracted',            // relocated extracted folder — not the source file
    originalSourcePath: GK_ZIP, ufdxPath: null,
    graykey: {
        sourcePath: GK_ZIP, kind: 'wrapper', platform: 'ios', deviceId: 'SYNTH-UDID-0001',
        innerName: 'SYNTH-0001_files_full.zip', withheld: ['SYNTH-0001_keychain.plist'], stagedByViper: true,
        hash: { sha256: 'a'.repeat(64), expected: 'a'.repeat(64), match: true, compared: 'sha256', source: 'report' },
    },
};
const gkAnd = {
    id: 'imp-gk-and', sourceTool: 'graykey', platform: 'android', deviceLabel: 'Android phone',
    originalSourcePath: 'D:\\Exports\\SYNTH-0002.zip', ufdxPath: null,
    graykey: { kind: 'direct', platform: 'android', withheld: [], hash: { sha256: 'b'.repeat(64), match: false, compared: 'sha256' } },
};
const cb = { id: 'imp-cb', sourceTool: 'cellebrite', ufdxPath: 'D:\\UFED\\EvidenceCollection.ufdx', deviceLabel: 'Pixel' };
const legacyCb = { id: 'imp-old', ufdxPath: 'D:\\UFED\\Old.ufdx' };   // made before GrayKey support

// ── helpers ───────────────────────────────────────────────────────────────
ok('isGrayKey: graykey import', UI._isGrayKey(gkIos) === true);
ok('isGrayKey: cellebrite import', UI._isGrayKey(cb) === false);
ok('toolName GrayKey', UI._toolName(gkIos) === 'GrayKey');
ok('toolName Cellebrite (legacy, no sourceTool)', UI._toolName(legacyCb) === 'Cellebrite');
ok('isIos: platform ios', UI._isIos(gkIos) === true);
ok('isIos: android', UI._isIos(gkAnd) === false);
ok('isIos: legacy cellebrite defaults to android', UI._isIos(legacyCb) === false);
ok('platform icon iOS', UI._platformIcon(gkIos) === '🍎');
ok('platform icon Android', UI._platformIcon(gkAnd) === '🤖');
ok('module platformOf legacy = android', mod._platformOf(legacyCb) === 'android');
ok('sourceFileOf GrayKey = picked zip (not relocated folder)', mod._sourceFileOf(gkIos) === GK_ZIP);
ok('sourceFileOf GrayKey falls back to graykey.sourcePath',
    mod._sourceFileOf({ sourceTool: 'graykey', graykey: { sourcePath: 'X:\\a.zip' } }) === 'X:\\a.zip');
ok('sourceFileOf Cellebrite = ufdx', mod._sourceFileOf(cb) === cb.ufdxPath);

// ── subject info (evidence push) ──────────────────────────────────────────
mod._parsedCache.set(gkIos.id, { device: {
    device: { make: 'Apple', model: 'iPhone', productType: 'iPhone99,1', osVersion: '18.0', osBuild: '22A000',
              deviceName: 'Synthetic Phone', phoneNumber: '+15550000000', serial: 'SYNTHSERIAL', imei: ['000000000000000'], platform: 'ios' },
    extraction: { tool: 'GrayKey' } } });
const si = mod._buildSubjectInfo(gkIos);
ok('subject: iOS row with build', si['iOS'] === '18.0 (22A000)', si['iOS']);
ok('subject: Model Identifier', si['Model Identifier'] === 'iPhone99,1');
ok('subject: Device Name', si['Device Name'] === 'Synthetic Phone');
ok('subject: Phone Number', si['Phone Number'] === '+15550000000');
ok('subject: UDID falls back to GrayKey device id', si['UDID'] === 'SYNTH-UDID-0001');
ok('subject: no Android row on iOS', !('Android' in si));
ok('subject: Extraction Tool GrayKey', si['Extraction Tool'] === 'GrayKey');
ok('subject: Source File = GrayKey zip', si['Source File'] === GK_ZIP);
const siA = mod._buildSubjectInfo(cb);
ok('subject (cellebrite): Android row present', 'Android' in siA && !('iOS' in siA));
ok('subject (cellebrite): Extraction Tool Cellebrite', siA['Extraction Tool'] === 'Cellebrite');
ok('subject (cellebrite): Source File = ufdx', siA['Source File'] === cb.ufdxPath);

// ── iPhone citations ──────────────────────────────────────────────────────
const cC = mod._citationFor(gkIos, 'contacts', { id: '12', displayName: 'Test Person', phones: [{ number: '5550001111' }], emails: [] });
ok('ios contact cite → AddressBook ABPerson row', cC.record && cC.record.member === 'AddressBook.sqlitedb' && cC.record.table === 'ABPerson' && cC.record.rowid === 12, cC.record);
ok('ios contact values include phone', cC.values.includes('5550001111'));
const cK = mod._citationFor(gkIos, 'calls', { id: '7', number: '5550002222', timestamp: 1700000000000 });
ok('ios call cite → CallHistory ZCALLRECORD', cK.record && cK.record.member === 'CallHistory.storedata' && cK.record.table === 'ZCALLRECORD' && cK.record.rowid === 7);
ok('ios call cite has no raw time value (Apple epoch)', !cK.labels.some(l => /time/i.test(l)));
const cS = mod._citationFor(gkIos, 'sms', { id: 'ios-345', body: 'hello there\nsecond', address: 'test@example.com', timestamp: 1 });
ok('ios sms cite → sms.db message rowid', cS.record && cS.record.member === 'sms.db' && cS.record.table === 'message' && cS.record.rowid === 345);
ok('ios sms cite uses first line', cS.values[0] === 'hello there');
ok('ios sms hint is sms.db only', cS.memberHints.length === 1 && cS.memberHints[0] === 'sms.db');
const cA = mod._citationFor(gkIos, 'accounts', { id: '3', name: 'user@example.com', type: 'com.apple.account.IMAP' });
ok('ios account cite → Accounts3 ZACCOUNT', cA.record && cA.record.member === 'Accounts3.sqlite' && cA.record.table === 'ZACCOUNT');
const cW = mod._citationFor(gkIos, 'wifi', { ssid: 'SynthNet', bssid: '00:11:22:33:44:55' });
ok('ios wifi cite → known-networks plist', cW.memberHints.includes('com.apple.wifi.known-networks.plist'));
const cAnd = mod._citationFor(cb, 'contacts', { id: '12', displayName: 'X' });
ok('android contact cite still contacts2.db', cAnd.record && cAnd.record.member === 'contacts2.db');

// ── HEIC / attachments / Photos flags ─────────────────────────────────────
ok('isHeic by ext', UI._isHeic({ ext: 'HEIC' }));
ok('isHeic by mime', UI._isHeic({ mime: 'image/heif' }));
ok('isHeic false for jpg', !UI._isHeic({ ext: 'jpg', mime: 'image/jpeg' }));
ok('heic note marked', /data-cb-heic/.test(UI._heicNoteHtml(true)) && /data-cb-heic/.test(UI._heicNoteHtml(false)));
const chips = UI._attachmentChipsHtml({ attachments: [
    { id: '1', name: 'IMG_0001.HEIC', mediaId: 'm_1' },
    { id: '2', dataPath: '~/Library/SMS/Attachments/ab/cd/<script>.jpg' },
] });
ok('attachment chip opens linked media', /data-cb-open-media="m_1"/.test(chips));
ok('unlinked attachment is a plain chip', (chips.match(/data-cb-open-media/g) || []).length === 1);
ok('attachment names are escaped', !/<script>/.test(chips) && /&lt;script&gt;/.test(chips));
ok('no attachments → empty', UI._attachmentChipsHtml({}) === '');
const fsum = UI._mediaFlagSummaryHtml([{ trashed: true }, { trashed: true }, { hidden: true }, {}]);
ok('photos flags summary counts', /2 in Recently Deleted/.test(fsum) && /1 hidden/.test(fsum));
ok('photos flags summary empty when none', UI._mediaFlagSummaryHtml([{}, {}]) === '');

// ── location history ──────────────────────────────────────────────────────
const T0 = Date.UTC(2026, 0, 1, 12);
const loc = UI._mvLocationData({ locations: {
    points: [
        { lat: 39.1, lng: -105.1, t: T0 + 3600e3 },
        { lat: 39.0, lng: -105.0, t: T0 },
        { lat: 'x', lng: -105.0, t: T0 },              // dropped: not a number
        { lat: 39.2, lng: -105.2, t: T0 + 86400e3 },
    ],
    visits: [
        { lat: 39.5, lng: -104.9, start: T0 - 7200e3, end: T0 - 3600e3, place: 'Synthetic Place' },
        { lat: null, lng: -104.9, start: T0 },          // dropped
    ],
    capped: true,
} });
ok('location: invalid points dropped', loc.points.length === 3);
ok('location: points sorted by time', loc.points[0].t === T0 && loc.points[2].t === T0 + 86400e3);
ok('location: invalid visits dropped', loc.visits.length === 1);
ok('location: span set', typeof loc.span === 'string' && loc.span.includes('→'));
ok('location: draw cap 5000', loc.maxDrawn === 5000 && loc.drawnPoints === 3);
ok('location: capped flag carried', loc.capped === true);
const empty = UI._mvLocationData({});
ok('location: none → empty lists, no span', empty.points.length === 0 && empty.visits.length === 0 && empty.span === null);
const card = UI._renderLocationHistoryCard(loc);
ok('location card marked', /data-cb-location-history/.test(card));
ok('location card names sources', /Cache\.sqlite/.test(card) && /Local\.sqlite/.test(card));
ok('location card shows capped note', /list capped/.test(card));
ok('location card lists the visit place', /Synthetic Place/.test(card));

// ── verify wording ────────────────────────────────────────────────────────
const bad = UI._mvVerdict({ success: true, checks: { sizeMatch: false, crcMatch: true } }, 'GrayKey');
ok('verdict mismatch names GrayKey', /GrayKey recorded/.test(bad.text));
const good = UI._mvVerdict({ success: true, checks: { sizeMatch: true, crcMatch: true } }, 'GrayKey');
ok('verdict match names GrayKey', /what GrayKey wrote/.test(good.text));
ok('verdict default tool Cellebrite', /Cellebrite/.test(UI._mvVerdict({ success: true, checks: {} }).text));
const dumpOwn = UI._mvDumpHtml({ imp: gkAnd, r: { success: true, sourceZipName: 'x_files_full.zip',
    ufd: { sha256: 'c'.repeat(64), graykey: true, basis: 'import' } }, dump: { state: 'none' } });
ok('dump: own hash says VIPER recorded it at import', /When VIPER imported this GrayKey extraction/.test(dumpOwn));
const dumpGk = UI._mvDumpHtml({ imp: gkIos, r: { success: true, sourceZipName: 'x_files_full.zip',
    ufd: { sha256: 'a'.repeat(64), tool: 'GrayKey', graykey: true, basis: 'graykey' } }, dump: { state: 'none' } });
ok('dump: GrayKey hash says GrayKey made it', /When GrayKey made this extraction/.test(dumpGk));
ok('dump: GrayKey wording does not repeat the tool name in brackets', !/\(GrayKey/.test(dumpGk));
const dumpNone = UI._mvDumpHtml({ imp: gkIos, r: { success: true, sourceZipName: 'x.zip', ufd: null }, dump: { state: 'none' } });
ok('dump: no record → names the hash file, not .ufd', /hash file/.test(dumpNone) && !/\.ufd file/.test(dumpNone));

// ── GrayKey source card ───────────────────────────────────────────────────
const srcIos = UI._renderGrayKeySourceBits(gkIos, {});
ok('source card: export path shown', srcIos.includes('SYNTH-0001_export.zip'));
ok('source card: inner zip (unpacked by VIPER)', /unpacked by VIPER/.test(srcIos) && srcIos.includes('SYNTH-0001_files_full.zip'));
ok('source card: hash match', /data-cb-gk-hash/.test(srcIos) && /✓ matches GrayKey/.test(srcIos));
ok('source card: withheld notice', /data-cb-gk-withheld/.test(srcIos) && /did not open it/.test(srcIos));
ok('source card: withheld file name not needed in text', !srcIos.includes('keychain.plist'));
const srcAnd = UI._renderGrayKeySourceBits(gkAnd, {});
ok('source card: mismatch is loud', /does NOT match/.test(srcAnd));
ok('source card: no withheld notice when none', !/data-cb-gk-withheld/.test(srcAnd));

// ── confirm facts ─────────────────────────────────────────────────────────
const pickWrap = {
    success: true, sourceTool: 'graykey', sourcePath: 'D:\\Exports\\SYNTH-0001_export.zip', bundleSize: 5e9,
    detection: { kind: 'wrapper', platform: 'ios', extractionType: 'full', innerName: 'SYNTH-0001_files_full.zip', innerSize: 4e9,
                 expected: { sha256: 'a'.repeat(64), source: 'report', file: 'SYNTH Hashes.txt' }, withheld: ['SYNTH-0001_keychain.plist'] },
    stagingBytes: { imported: 4e9, referenced: 4e9 }, freeBytes: 1e9,
};
const f1 = UI._grayKeyConfirmFacts(pickWrap);
ok('facts: platform iOS', f1.platform === 'ios' && f1.platformLabel === 'iOS');
ok('facts: file name only', f1.fileName === 'SYNTH-0001_export.zip');
ok('facts: wrapper', f1.kind === 'wrapper');
ok('facts: hash report noted', f1.hasExpected && /SHA-256 from the GrayKey hash report/.test(f1.hashNote));
ok('facts: withheld listed', f1.withheld.length === 1);
ok('facts: space need + free', f1.need.imported === 4e9 && f1.freeBytes === 1e9);
const f2 = UI._grayKeyConfirmFacts({ sourceTool: 'graykey', sourcePath: 'x.zip',
    detection: { kind: 'direct', platform: 'android', extractionType: 'bfu', expected: null, withheld: [] },
    stagingBytes: { imported: 100, referenced: 0 } });
ok('facts: direct + android', f2.kind === 'direct' && f2.platformLabel === 'Android');
ok('facts: BFU flagged', f2.bfu === true);
ok('facts: no sidecar → VIPER records its own', !f2.hasExpected && /VIPER will record its own SHA-256/.test(f2.hashNote));
ok('facts: free space unknown → null', f2.freeBytes === null);

// ── GrayKey import call ───────────────────────────────────────────────────
(async () => {
    const calls = [];
    UI._showProgressOverlay = () => {};
    UI._hideProgressOverlay = () => {};
    mod.render = () => {};
    UI._confirmGrayKeyImport = async () => ({ sourceMode: 'imported', evidenceTag: 'EVID-1', stagingDir: 'F:\\Big' });
    mod.importBundle = async (opts) => { calls.push(opts); return { success: true, importId: 'i1', counts: { contacts: 2, sms: 3, calls: 4 } }; };
    let r = await UI.onImportClick({ picked: pickWrap, sourceMode: 'referenced', evidenceTag: null });
    ok('import: GrayKey pick skips the .ufdx scan', calls.length === 1 && calls[0].scan === null);
    ok('import: staging dir passed', calls[0].stagingDir === 'F:\\Big');
    ok('import: mode + tag from confirm', calls[0].sourceMode === 'imported' && calls[0].evidenceTag === 'EVID-1');
    ok('import: picked passed through', calls[0].picked === pickWrap);
    ok('import: result returned for the Evidence handoff', r && r.success && r.importId === 'i1');
    ok('import: toast names GrayKey + counts', toasts.some(([m]) => /^GrayKey import complete — 2 contacts, 3 messages, 4 calls$/.test(m)));

    mod.importBundle = async () => ({ success: false, diskBlocked: true, required: 5e9, free: 1e9 });
    r = await UI.onImportClick({ picked: pickWrap });
    ok('import: disk blocked → advice to use another drive', alerts.length === 1 && /another drive/.test(alerts[0]));
    ok('import: disk blocked result returned', r && r.diskBlocked === true);

    UI._confirmGrayKeyImport = async () => null;
    calls.length = 0;
    mod.importBundle = async (o) => { calls.push(o); return { success: true }; };
    r = await UI.onImportClick({ picked: pickWrap });
    ok('import: cancel at confirm → nothing imported', calls.length === 0 && r.cancelled === true);

    // ── static wiring ─────────────────────────────────────────────────────
    const ui = read('modules', 'cellebrite', 'cellebrite-ui.js');
    ok('ui: progress overlay is tool-neutral', /Phone Extraction Import/.test(ui) && !/>\s*Cellebrite Import\s*</.test(ui));
    ok('ui: GrayKey pick routed before scan', ui.indexOf("picked.sourceTool === 'graykey'") < ui.indexOf('this.module.scanBundle(picked.ufdxPath)'));
    ok('ui: confirm offers another drive', /Unpack onto another drive/.test(ui) && /cellebritePickStagingDir/.test(ui));
    const pre = read('preload.js');
    ok('preload: cellebritePickStagingDir', /cellebritePickStagingDir:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('cellebrite-pick-staging-dir'\)/.test(pre));
    const cd = read('case-detail-with-analytics.html');
    ok('case-detail: GrayKey evidence type option', /<option value="graykeyExtraction">/.test(cd));
    ok('case-detail: label map', /graykeyExtraction:\s*'GrayKey Extraction'/.test(cd));
    ok('case-detail: icon map', /graykeyExtraction:\s*'📱'/.test(cd));
    ok('case-detail: tab label', (cd.match(/label: 'Phone Extractions \(Cellebrite \/ GrayKey\)'/g) || []).length === 4);
    ok('case-detail: save hands both types to the tab', /if \(_isPhoneExtractionType\(type\)\)/.test(cd));
    ok('case-detail: filed GrayKey record type', /type: isGk \? 'graykeyExtraction' : 'cellebriteExtraction'/.test(cd));
    ok('case-detail: GrayKey record opens the tab', /evidence\.type === 'graykeyExtraction'\) && evidence\.cellebriteImport/.test(cd));
    ok('case-detail: picker keeps Type in step with the file', /const wantType = isGk \? 'graykeyExtraction' : 'cellebriteExtraction'/.test(cd));
    for (const [name, file] of [['x-warrant', ['modules', 'x-warrant', 'x-warrant-module.js']], ['bittorrent', ['modules', 'bittorrent', 'bittorrent-module.js']]]) {
        ok(`${name}: phone extractions not scanned as linked evidence`, /ev\.type === 'cellebriteExtraction' \|\| ev\.type === 'graykeyExtraction'\) continue/.test(read(...file)));
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
