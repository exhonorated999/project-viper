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

// Device chip size: GrayKey shows the phone file system, not the compressed wrapper.
{
    const GB = 1024 ** 3;
    const wrapped = { ...gkIos, bundleSize: 9.7 * GB, graykey: { ...gkIos.graykey, innerSize: 18.3 * GB } };
    const c1 = UI._deriveDeviceChip(wrapped);
    ok('chip: GrayKey wrapper shows file-system size', c1.size === UI.fmtBytes(18.3 * GB), c1.size);
    ok('chip: title explains the smaller zip', /file system/i.test(c1.sizeTitle) && c1.sizeTitle.includes(UI.fmtBytes(9.7 * GB)), c1.sizeTitle);
    const c2 = UI._deriveDeviceChip({ ...gkIos, bundleSize: 5 * GB, fileSystemSize: 6 * GB });
    ok('chip: index fileSystemSize used when graykey block lacks it', c2.size === UI.fmtBytes(6 * GB), c2.size);
    const c3 = UI._deriveDeviceChip({ ...gkIos, bundleSize: 5 * GB });
    ok('chip: older GrayKey import falls back to the zip size', c3.size === UI.fmtBytes(5 * GB) && !c3.sizeTitle, c3);
    const c4 = UI._deriveDeviceChip({ ...cb, bundleSize: 2 * GB, fileSystemSize: 9 * GB });
    ok('chip: Cellebrite keeps the bundle size', c4.size === UI.fmtBytes(2 * GB), c4.size);
}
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

    // ── phone extractions already on the Evidence tab ─────────────────────
    {
        const PHONE_ZIP = 'D:\\Downloads\\SYNTH-phone.zip';
        let store = {
            'T-1': [
                { id: 111, type: 'phone', tag: 'Magnet <x>', storageMode: 'reference', referenceOnly: true, files: [{ name: 'SYNTH-phone.zip', path: PHONE_ZIP }] },
                { id: 112, type: 'phone', tag: 'Gone', released: true, files: [{ path: 'D:\\Downloads\\released.zip' }] },
                { id: 113, type: 'graykeyExtraction', tag: 'Linked', cellebriteImport: { importId: 'imp-gk-ios' }, sourcePath: 'D:\\Other\\linked.zip' },
                { id: 114, type: 'ncmecCybertip', tag: 'CT', files: [{ path: 'C:\\cases\\T-1\\Evidence\\tip.zip' }] },
                { id: 115, type: 'other', tag: 'UFED', sourcePath: 'E:\\UFED\\EvidenceCollection.ufdx' },
                { id: 116, type: 'phone', tag: 'Dup', files: [{ path: GK_ZIP.replace(/\\/g, '/').toUpperCase() }] },
                { id: 117, type: 'document', tag: 'PDF', files: [{ path: 'D:\\Downloads\\report.pdf' }] },
            ],
        };
        const writes = [];
        win.localStorage = {
            getItem: (k) => k === 'viperCaseEvidence' ? JSON.stringify(store) : null,
            setItem: (k, v) => { writes.push(k); if (k === 'viperCaseEvidence') store = JSON.parse(v); },
            removeItem() {},
        };
        const savedImports = mod.data.imports;
        mod.data.imports = [gkIos];
        const cands = mod.evidenceCandidates();
        const paths = cands.map(c => c.path);
        ok('candidates: phone zip, CyberTip zip, ufdx', paths.length === 3 && paths[0] === PHONE_ZIP
            && paths.includes('C:\\cases\\T-1\\Evidence\\tip.zip') && paths.includes('E:\\UFED\\EvidenceCollection.ufdx'), paths);
        ok('candidates: released item skipped', !paths.some(p => /released/.test(p)));
        ok('candidates: item linked to a loaded import skipped', !paths.some(p => /linked/.test(p)));
        ok('candidates: path already imported skipped (case / slash insensitive)', !cands.some(c => c.evidenceId === '116'));
        ok('candidates: non-zip skipped', !paths.some(p => /\.pdf$/.test(p)));
        const c0 = cands[0];
        ok('candidate carries id, type, tag, kind, mode', c0.evidenceId === '111' && c0.type === 'phone' && c0.tag === 'Magnet <x>'
            && c0.kind === 'zip' && c0.storageMode === 'reference', c0);
        ok('candidate ufdx kind', cands.find(c => c.evidenceId === '115').kind === 'ufdx');
        mod.data.imports = [];
        ok('candidates: a link to an import no longer loaded is offered again', mod.evidenceCandidates().some(c => c.evidenceId === '113'));
        mod.data.imports = [gkIos];

        // rows: which inspected candidates to show
        const gkPick = { success: true, sourceTool: 'graykey', sourcePath: PHONE_ZIP, bundleSize: 9.7 * 1024 ** 3,
            detection: { kind: 'wrapper', platform: 'ios', withheld: ['x_keychain.plist'] }, stagingBytes: { imported: 1, referenced: 0 } };
        const rows = UI._evidenceFoundRows([
            { c: cands[0], r: gkPick },
            { c: cands.find(c => c.evidenceId === '114'), r: { success: false, error: 'Could not read the zip file.' } },
            { c: { path: 'D:\\a.zip', type: 'other', kind: 'zip' }, r: { success: false, notRecognised: true } },
            { c: { path: 'D:\\b.zip', type: 'other', kind: 'zip' }, r: { success: false, missing: true } },
            { c: cands.find(c => c.evidenceId === '115'), r: { success: false, missing: true, error: 'gone' } },
            { c: { path: 'D:\\c.zip', type: 'phone', kind: 'zip' }, r: { success: false, noIpc: true } },
        ]);
        ok('rows: recognised phone extraction shown', rows[0] && rows[0].ok === true && rows[0].c === cands[0]);
        ok('rows: unreadable CyberTip zip / plain zip / missing non-phone zip not shown', rows.length === 3, rows.map(r => r.c.path));
        ok('rows: missing ufdx shown as an error', rows[1] && rows[1].ok === false && rows[1].c.kind === 'ufdx');
        ok('rows: phone item needing a restart shown', rows[2] && rows[2].r.noIpc === true);

        const html = UI._evidenceFoundHtml(rows, true);
        ok('html: heading', /Found on the Evidence tab/.test(html));
        ok('html: tag escaped', html.includes('Magnet &lt;x&gt;') && !html.includes('Magnet <x>'));
        ok('html: iOS GrayKey label + icon', /🍎/.test(html) && /GrayKey · iOS/.test(html));
        ok('html: file name + size', /SYNTH-phone\.zip/.test(html) && /9\.7 GB/.test(html), html.match(/·[^<]*GB/));
        ok('html: one Import button (errors have none)', (html.match(/data-cb-ev-import=/g) || []).length === 1 && /data-cb-ev-import="0"/.test(html));
        ok('html: missing → reconnect advice', /reconnect the drive/.test(html));
        ok('html: no IPC → restart advice', /Restart VIPER/.test(html));
        ok('html: compact banner when imports exist', /not loaded here yet/.test(UI._evidenceFoundHtml(rows, false)) && !/Found on the Evidence tab/.test(UI._evidenceFoundHtml(rows, false)));
        ok('html: nothing to show → empty', UI._evidenceFoundHtml([], true) === '');

        // import from evidence → links the Evidence item
        const links = [];
        win.viperLinkEvidenceToPhoneImport = (id, link) => { links.push([id, link]); return true; };
        const inspected = [];
        mod.inspectPath = async (p) => { inspected.push(p); return gkPick; };
        const pres = [];
        UI._confirmGrayKeyImport = async (picked, pre) => { pres.push(pre); return { sourceMode: 'imported', evidenceTag: pre.evidenceTag, stagingDir: null }; };
        mod.importBundle = async (o) => {
            mod.data.imports.unshift({ id: 'i-ev', sourceTool: 'graykey', platform: 'ios', sourceMode: 'imported',
                originalSourcePath: o.picked.sourcePath, deviceLabel: 'Apple iPhone' });
            return { success: true, importId: 'i-ev', counts: {} };
        };
        r = await UI.importFromEvidence(PHONE_ZIP, 111);
        ok('evidence import: inspected the file fresh', inspected.length === 1 && inspected[0] === PHONE_ZIP);
        ok('evidence import: tag handed to confirm', pres[0] && pres[0].evidenceTag === 'Magnet <x>' && pres[0].sourceMode === 'referenced');
        ok('evidence import: succeeded', r && r.success && r.importId === 'i-ev');
        ok('evidence import: Evidence item linked', links.length === 1 && links[0][0] === '111' && links[0][1].importId === 'i-ev'
            && links[0][1].sourceTool === 'graykey' && links[0][1].originalSourcePath === PHONE_ZIP && links[0][1].platform === 'ios', links);

        // second time: already loaded → link + show, no new import
        links.length = 0; inspected.length = 0;
        let active = null;
        const origSet = mod.setActiveImport;
        mod.setActiveImport = (id) => { active = id; };
        r = await UI.importFromEvidence(PHONE_ZIP.toLowerCase(), '111');
        ok('evidence import: already loaded → shown, not read again', r && r.existing === true && r.importId === 'i-ev' && active === 'i-ev' && inspected.length === 0);
        ok('evidence import: already loaded → still linked', links.length === 1 && links[0][1].importId === 'i-ev');
        mod.setActiveImport = origSet;

        // not a phone extraction → error toast, nothing imported
        mod.inspectPath = async () => ({ success: false, notRecognised: true });
        toasts.length = 0;
        r = await UI.importFromEvidence('D:\\Downloads\\other.zip', 114);
        ok('evidence import: unrecognised zip refused', r && r.notRecognised === true && toasts.some(([m, k]) => k === 'error' && /not a recognised/.test(m)));

        // link fallback without the case page helper
        delete win.viperLinkEvidenceToPhoneImport;
        ok('link fallback: writes viperCaseEvidence', mod.linkEvidence('115', { id: 'i-u', sourceTool: 'cellebrite', ufdxPath: 'E:\\UFED\\EvidenceCollection.ufdx' }) === true
            && writes.includes('viperCaseEvidence') && store['T-1'].find(e => e.id === 115).cellebriteImport.importId === 'i-u');
        ok('link fallback: unknown evidence id → false', mod.linkEvidence('999', { id: 'x' }) === false);

        // inspectPath without IPC
        delete mod.inspectPath;
        const noIpc = await mod.inspectPath('D:\\x.zip');
        ok('inspectPath: no IPC → noIpc (no toast)', noIpc && noIpc.success === false && noIpc.noIpc === true);
        win.electronAPI = { cellebriteInspectPath: async () => { throw new Error("Error invoking remote method 'cellebrite-inspect-path': Error: No handler registered for 'cellebrite-inspect-path'"); } };
        const stale = await mod.inspectPath('D:\\x.zip');
        ok('inspectPath: main not restarted → restart advice', stale && stale.noIpc === true && /Restart VIPER/.test(stale.error));
        delete win.electronAPI;

        mod.data.imports = savedImports;
        win.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    }

    // ── case-detail zip panel helpers (extracted and run) ─────────────────
    {
        const cdSrc = read('case-detail-with-analytics.html');
        const a = cdSrc.indexOf('const EV_PHONE_INNER_RE');
        const b = cdSrc.indexOf('function _evPhoneBanner');
        const ctx = vm.createContext({});
        vm.runInContext(cdSrc.slice(a, b) + '\nthis.isPhone = _evZipIsPhoneExtraction; this.isWithheld = _evIsWithheldEntry; this.RE = EV_PHONE_INNER_RE;', ctx);
        ok('panel: wrapper with inner _files_full.zip is a phone extraction',
            ctx.isPhone({ type: 'phone' }, { name: 'X.zip' }, [{ name: 'X_files_full.zip', kind: 'zip' }, { name: 'X_keychain.plist' }]));
        ok('panel: BFU inner zip too', ctx.isPhone({ type: 'other' }, { name: 'X.zip' }, [{ name: 'sub/X_files_bfu.zip' }]));
        ok('panel: direct *_files_full.zip file', ctx.isPhone({}, { path: 'D:\\x\\SER_files_full.zip' }, []));
        ok('panel: linked item', ctx.isPhone({ type: 'other', cellebriteImport: { importId: 'z' } }, { name: 'a.zip' }, []));
        ok('panel: CyberTip zip is not', !ctx.isPhone({ type: 'ncmecCybertip' }, { name: 'tip.zip' }, [{ name: 'media.zip', kind: 'zip' }, { name: 'r.pdf' }]));
        ok('panel: nested _files_full.zip inside a nested zip does not count', !ctx.isPhone({}, { name: 'a.zip' }, [{ name: 'X_files_full.zip', inZip: 'b.zip' }]));
        ok('panel: keychain withheld', ctx.isWithheld({ name: 'SER_keychain.plist' }) && ctx.isWithheld({ name: 'dir/ks/keystore.bin' }));
        ok('panel: hash report not withheld', !ctx.isWithheld({ name: 'SER-FFS-Hashes.txt' }));
        // A linked item that also holds files the import did NOT read.
        const linkedCb = { type: 'other', cellebriteImport: { importId: 'cb', sourceTool: 'cellebrite', originalUfdxPath: 'D:\\Ext\\UFED Phone\\EvidenceCollection.ufdx', ufdxPath: 'D:\\Ext\\UFED Phone\\EvidenceCollection.ufdx' } };
        ok('panel: zip inside the .ufdx folder is the loaded one', ctx.isPhone(linkedCb, { path: 'D:\\Ext\\UFED Phone\\EXTRACTION_FFS 01\\EXTRACTION_FFS.zip' }, []));
        ok('panel: a backup zip beside it is NOT marked loaded', !ctx.isPhone(linkedCb, { path: 'D:\\Ext\\Backup\\00000000-TEST.zip' }, [{ name: 'Manifest.db' }]));
        const linkedGk = { type: 'other', cellebriteImport: { importId: 'gk', sourceTool: 'graykey', originalSourcePath: 'D:\\GK\\SER_files_full.zip' } };
        ok('panel: GrayKey linked zip itself', ctx.isPhone(linkedGk, { path: 'd:/gk/SER_files_full.zip' }, []));
        ok('panel: other zip on a GrayKey-linked item is not', !ctx.isPhone(linkedGk, { path: 'D:\\GK\\notes.zip' }, []));
    }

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
    // Export list in the page + the case navigation registry (bar menus and Add Module window).
    ok('case-detail: tab label', (cd.match(/label: 'Phone Extractions \(Cellebrite \/ GrayKey\)'/g) || []).length === 1
        && /id: 'cellebrite', cat: 'digital', label: 'Phone Extractions \(Cellebrite \/ GrayKey\)'/.test(read('modules/case-nav/case-nav.js')));
    ok('case-detail: save hands both types to the tab', /if \(_isPhoneExtractionType\(type\)\)/.test(cd));
    ok('case-detail: filed GrayKey record type', /type: isGk \? 'graykeyExtraction' : 'cellebriteExtraction'/.test(cd));
    ok('case-detail: GrayKey record opens the tab', /evidence\.type === 'graykeyExtraction'\) && evidence\.cellebriteImport/.test(cd));
    ok('case-detail: picker keeps Type in step with the file', /const wantType = isGk \? 'graykeyExtraction' : 'cellebriteExtraction'/.test(cd));
    for (const [name, file] of [['x-warrant', ['modules', 'x-warrant', 'x-warrant-module.js']], ['bittorrent', ['modules', 'bittorrent', 'bittorrent-module.js']]]) {
        ok(`${name}: phone extractions not scanned as linked evidence`, /ev\.type === 'cellebriteExtraction' \|\| ev\.type === 'graykeyExtraction'\s*\|\| \(ev\.cellebriteImport && ev\.cellebriteImport\.importId\)\) continue/.test(read(...file)));
    }
    ok('preload: cellebriteInspectPath', /cellebriteInspectPath:\s*\(data\)\s*=>\s*ipcRenderer\.invoke\('cellebrite-inspect-path', data\)/.test(pre));
    const cm = read('modules', 'cellebrite', 'cellebrite-main.js');
    ok('main: inspect-path handler + shared inspector', /ipcMain\.handle\('cellebrite-inspect-path'/.test(cm) && /return await inspectPhoneSource\(result\.filePaths\[0\]\)/.test(cm));
    ok('ui: evidence finder hydrated on both layouts', (ui.match(/this\._hydrateEvidenceFound\(root\)/g) || []).length === 2 && (ui.match(/data-cb-evidence-found/g) || []).length >= 3);
    ok('case-detail: link helper on window', /window\.viperLinkEvidenceToPhoneImport = viperLinkEvidenceToPhoneImport/.test(cd)
        && /function viperLinkEvidenceToPhoneImport\(evidenceId, link\)[\s\S]{0,600}allEvidence\[currentCase\.caseNumber\] = caseEvidence/.test(cd));
    ok('case-detail: zip panel banner hands the file to the tab', /mod\.ui\.importFromEvidence\(zipPath, ev \? ev\.id : null\)/.test(cd) && /\$\{phoneBanner\}/.test(cd));
    ok('case-detail: inner phone zip error hidden in the panel', /!\(st\.phone && n && EV_PHONE_INNER_RE\.test/.test(cd));
    ok('case-detail: withheld files never viewed', /if \(st\.phone && _evIsWithheldEntry\(e\)\) return;/.test(cd) && /data-ev-withheld/.test(cd));

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
