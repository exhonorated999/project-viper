/**
 * Sexual assault kit sharing in the Case-Status Digest (opt-in).
 *
 * Off  → the digest is identical to one built without SakCore loaded, and
 *        carries no kit keys anywhere.
 * On   → each case row gets its kits (SakCore.supervisorKits) and kit
 *        activity lines (SakCore.activityEvents); the manifest gets
 *        kitsShared + kitCount. Nothing victim-identifying, no facility,
 *        no notes text ever appears in the serialised digest.
 *
 * Synthetic data only. The shipping files are run as-is.
 * Run: node modules\supervisor-link\__tests__\supervisor-kits.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(label, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + label); }
    else { fail++; console.log('  FAIL ' + label + (detail ? '  -> ' + detail : '')); }
}
function section(t) { console.log('\n== ' + t + ' =='); }

const SUP = fs.readFileSync(path.join(__dirname, '..', 'supervisor-link-ui.js'), 'utf8');
const SAK = fs.readFileSync(path.join(__dirname, '..', '..', 'sak', 'sak-core.js'), 'utf8');

function ymd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function ago(n) { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); }

const SYN_KIT = {
    cosakNumber: '24-0001',
    propertyBarcode: 'PB-SYN-1',
    lab: 'CBI Forensic Laboratory - Denver',
    facility: 'Synthetic Facility Clinic',
    reportingOption: 'le',
    consentToTest: true,
    dates: { collected: ago(40), agencyReceived: ago(30) },
    victim: { name: 'Pat Example', phone: '555-0100', email: 'pat@example.invalid', methods: ['call'], notifyDestruction: true },
    notes: 'SYNTHETIC KIT NOTE',
    notifications: [{ at: ago(5) + 'T10:00:00', kind: 'status90', method: 'call', note: 'SYNTHETIC NOTIFY NOTE' }],
};

const CASES = [
    { id: 1, caseNumber: 'SYN-100', synopsis: 'Synthetic case', status: 'active', priority: 2,
      createdAt: ago(60) + 'T09:00:00.000Z', lastModified: ago(1) + 'T09:00:00.000Z', createdBy: 'Investigator Synth' },
    { id: 2, caseNumber: 'SYN-200', synopsis: 'Second synthetic case', status: 'active', priority: 0,
      createdAt: ago(20) + 'T09:00:00.000Z', lastModified: ago(2) + 'T09:00:00.000Z' },
];

const EVIDENCE = {
    'SYN-100': [
        { id: 9001, type: 'sak', kit: SYN_KIT, createdAt: ago(30) + 'T08:00:00.000Z' },
        { id: 9002, type: 'Phone', createdAt: ago(10) + 'T08:00:00.000Z' },
    ],
};

function makeStorage(obj) {
    const m = {};
    Object.keys(obj).forEach(k => { m[k] = typeof obj[k] === 'string' ? obj[k] : JSON.stringify(obj[k]); });
    return {
        getItem(k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
        setItem(k, v) { m[k] = String(v); },
        removeItem(k) { delete m[k]; },
    };
}

// Builds a digest inside a fresh vm context. withSak loads sak-core.js first;
// kitsFlag sets viperSupervisorShareKits.
function digestFor({ withSak, kitsFlag }) {
    const data = {
        viperCases: CASES,
        viperCaseEvidence: EVIDENCE,
        viper_customer_name: 'Investigator Synth',
    };
    if (kitsFlag !== undefined) data.viperSupervisorShareKits = kitsFlag;
    const sb = {
        localStorage: makeStorage(data),
        addEventListener() {},
        document: { readyState: 'complete', addEventListener() {}, createElement() { return {}; }, getElementById() { return null; } },
    };
    sb.window = sb;
    vm.createContext(sb);
    if (withSak) vm.runInContext(SAK, sb, { filename: 'sak-core.js' });
    vm.runInContext(SUP, sb, { filename: 'supervisor-link-ui.js' });
    const digest = sb.SupervisorLink.buildCaseDigest();
    return { digest, json: JSON.stringify(digest, (k, v) => (k === 'generatedAt' ? undefined : v)) };
}

const FORBIDDEN = ['Pat Example', 'pat@example.invalid', '555-0100', 'Synthetic Facility Clinic',
    'SYNTHETIC KIT NOTE', 'SYNTHETIC NOTIFY NOTE', '"victim"', '"facility"', '"email"', '"phone"'];

(function main() {
    // ── OFF ─────────────────────────────────────────────────────────────
    section('switch OFF (absent)');
    const offSak = digestFor({ withSak: true, kitsFlag: undefined });
    const offNoSak = digestFor({ withSak: false, kitsFlag: undefined });
    check('OFF digest identical to a build without SakCore', offSak.json === offNoSak.json);
    check('OFF: no kits key on any row', offSak.digest.body.rows.every(r => !('kits' in r)));
    check('OFF: no kitsShared / kitCount in manifest',
        !('kitsShared' in offSak.digest.manifest) && !('kitCount' in offSak.digest.manifest));
    check('OFF: generic sak evidence line unchanged',
        offSak.digest.body.rows[0].activity.events.some(e => /sak evidence logged/.test(e.action)));
    check('OFF: no kit activity lines',
        !offSak.digest.body.rows[0].activity.events.some(e => e.category === 'sak'));

    section('switch explicitly "false"');
    const falseFlag = digestFor({ withSak: true, kitsFlag: 'false' });
    check('"false" identical to absent', falseFlag.json === offNoSak.json);

    // ── ON ──────────────────────────────────────────────────────────────
    section('switch ON');
    const on = digestFor({ withSak: true, kitsFlag: 'true' });
    const rows = on.digest.body.rows;
    const r1 = rows.find(r => r.caseNumber === 'SYN-100');
    const r2 = rows.find(r => r.caseNumber === 'SYN-200');
    check('ON: manifest.kitsShared true', on.digest.manifest.kitsShared === true);
    check('ON: manifest.kitCount is 1', on.digest.manifest.kitCount === 1, String(on.digest.manifest.kitCount));
    check('ON: SYN-100 row has kits array of 1', Array.isArray(r1.kits) && r1.kits.length === 1);
    check('ON: kit ref is CoSAK 24-0001', r1.kits && r1.kits[0].kitRef === 'CoSAK 24-0001', r1.kits && r1.kits[0].kitRef);
    check('ON: lab carried through', r1.kits && r1.kits[0].lab === 'CBI Forensic Laboratory - Denver');
    check('ON: kit deadlines present with states',
        r1.kits && r1.kits[0].deadlines.length >= 1 && r1.kits[0].deadlines.every(d => ['ok', 'dueSoon', 'overdue', 'met', 'closed'].includes(d.state)));
    check('ON: 21-day submit deadline in row', r1.kits && r1.kits[0].deadlines.some(d => d.rule === 'submit21'));
    check('ON: case with no kits gets no kits key', r2 && !('kits' in r2));
    check('ON: generic "sak evidence logged" replaced', !r1.activity.events.some(e => /sak evidence logged/.test(e.action)));
    const kitLines = r1.activity.events.filter(e => e.category === 'sak').map(e => e.action);
    check('ON: activity has "Kit received"', kitLines.includes('Kit received'), kitLines.join(' | '));
    check('ON: activity has "Victim notified (90-day)"', kitLines.includes('Victim notified (90-day)'), kitLines.join(' | '));
    check('ON: phone-type evidence line still present',
        r1.activity.events.some(e => /Phone evidence logged/.test(e.action)));
    check('ON: kit activity dates are ISO', r1.activity.events.filter(e => e.category === 'sak').every(e => /^\d{4}-\d{2}-\d{2}T/.test(e.date)));

    section('ON: tracking fields');
    const k1 = r1.kits ? r1.kits[0] : {};
    check('ON: dateAdded from the evidence item', k1.dateAdded === ago(30), String(k1.dateAdded));
    check('ON: caseCreated from the case record', /^\d{4}-\d{2}-\d{2}$/.test(String(k1.caseCreated)), String(k1.caseCreated));
    check('ON: notifications list of 1', Array.isArray(k1.notifications) && k1.notifications.length === 1);
    const n1 = (k1.notifications || [])[0] || {};
    check('ON: notification date', n1.date === ago(5), String(n1.date));
    check('ON: notification kind label', n1.kind === 'Status update (90-day)', String(n1.kind));
    check('ON: notification method label', n1.method === 'Phone call', String(n1.method));
    check('ON: notification outcome absent when not recorded', n1.outcome === undefined, String(n1.outcome));
    check('ON: notification carries only date/kind/method/outcome',
        Object.keys(n1).every(k => ['date', 'kind', 'method', 'outcome'].includes(k)), Object.keys(n1).join(','));

    section('ON: privacy');
    FORBIDDEN.forEach(s => check('payload excludes ' + s, on.json.indexOf(s) === -1));

    section('ON without SakCore loaded');
    const onNoSak = digestFor({ withSak: false, kitsFlag: 'true' });
    check('no SakCore → digest identical to OFF', onNoSak.json === offNoSak.json);
    check('no SakCore → no kit manifest keys', !('kitsShared' in onNoSak.digest.manifest));

    section('ON leaves other sections untouched');
    const offRows = offSak.digest.body.rows.map(r => { const c = Object.assign({}, r); delete c.activity; return c; });
    const onRows = rows.map(r => { const c = Object.assign({}, r); delete c.activity; delete c.kits; return c; });
    check('ON rows match OFF rows apart from activity/kits', JSON.stringify(offRows) === JSON.stringify(onRows));
    check('ON manifest keeps every OFF key',
        Object.keys(offSak.digest.manifest).every(k => k in on.digest.manifest));

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
