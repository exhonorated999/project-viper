'use strict';
// Tests for the pure helpers in modules/case-forms/aj-booking-ui.js. SYNTHETIC data only.
// Run: node modules/case-forms/__tests__/aj-booking-ui.test.js
const A = require('../aj-booking-ui.js');

let pass = 0, fail = 0;
function ok(c, label) { if (c) pass++; else { fail++; console.error('FAIL:', label); } }
function eq(a, b, label) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  ok(x === y, label + ' — got ' + x + ', want ' + y);
}

// ---- Exports and node load ---------------------------------------------------------------------
['mappedValues', 'buildDefaults', 'fillValues', 'describeField', 'labelFor', 'groupByPage', 'matchFields', 'button', 'lastNameOf']
  .forEach(n => ok(typeof A[n] === 'function', 'export: ' + n));
ok(typeof A.open === 'undefined' && typeof A.showSettings === 'undefined', 'node: no renderer exported');
ok(A.TRUSTED_RE.test('suspect_last_name') && !A.TRUSTED_RE.test('p4_05_03_1992_3') && !A.TRUSTED_RE.test('Check Box1'), 'trusted prefixes only');

// ---- Fixtures ----------------------------------------------------------------------------------
const F = (name, type, extra) => Object.assign({ name, type, page: 0, boxes: [{ page: 0, x: 10, y: 20, width: 5, height: 5 }] }, extra || {});
const PACKET = [
    F('case_report_date', 'text'), F('case_dr_number', 'text'), F('case_offense_date', 'text'),
    F('case_arrest_date', 'text', { page: 2 }), F('case_charge6_ars', 'text'), F('case_charge6_felony', 'checkbox'),
    F('suspect_last_name', 'text'), F('suspect_first_name', 'text'), F('suspect_middle_name', 'text'),
    F('suspect_dob', 'text'), F('suspect_age', 'text'), F('suspect_sex', 'text'), F('suspect_race', 'text'),
    F('suspect_height', 'text'), F('suspect_weight', 'text'), F('suspect_hair', 'text'), F('suspect_eyes', 'text'),
    F('suspect_address', 'text'), F('suspect_ssn', 'text'), F('suspect_gang_name', 'text'),
    F('officer_last_name', 'text'), F('officer_phone', 'text'),
    F('victim_name', 'text', { page: 1 }), F('victim_gender', 'text', { page: 1 }), F('victim_birthdate', 'text', { page: 1 }),
    F('victim_address', 'text', { page: 1 }), F('victim_city', 'text', { page: 1 }), F('victim_state', 'text', { page: 1 }),
    F('victim_zip', 'text', { page: 1 }), F('victim_phone', 'text', { page: 1 }),
    F('p4_05_03_1992_3', 'text', { page: 3 }), F('Check Box1', 'checkbox', { page: 3 }), F('Text3', 'text', { page: 0 }),
    F('court_court', 'text', { page: 4 }),
];
const ctx = { caseNumber: '26-0001', currentCase: { caseNumber: '26-0001', offenseDate: '2026-11-01T10:00' } };
const suspect = {
    name: 'Smith, John Paul Jr', dob: '1990-05-03', sex: 'Male', race: 'White', height: '5-10', weight: '180',
    hairColor: 'Brown', eyeColor: 'Blue', address: '12 Main St', addressCityStateZip: 'Apache Junction, AZ 85119',
    arrested: true, arrestDate: '2026-05-02',
};
const officer = { affiantName: 'Det. Pat Sample', affiantPhone: '555-0100' };
const NOW = new Date(2026, 11, 29);   // 2026-12-29 local

// ---- Mapping: suspect, case, officer -----------------------------------------------------------
const d1 = A.buildDefaults(PACKET, { ctx, person: suspect, officer, now: NOW });
const v = d1.values;
eq(v.suspect_last_name, 'Smith Jr', 'suffix stays with last name');
eq(v.suspect_first_name, 'John', 'first name');
eq(v.suspect_middle_name, 'Paul', 'middle name');
eq(v.suspect_dob, '05/03/1990', 'DOB MM/DD/YYYY');
eq(v.suspect_address, '12 Main St, Apache Junction, AZ 85119', 'address composed');
eq(v.suspect_height, require('../form-sources.js').normPerson(suspect).height, 'height as normPerson formats it');
eq(v.suspect_hair, 'Brown', 'hair');
eq(v.suspect_eyes, 'Blue', 'eyes');
eq(v.suspect_sex, 'Male', 'sex');
eq(v.case_dr_number, '26-0001', 'DR number from case number');
eq(v.case_report_date, '12/29/2026', 'report date = now');
eq(v.case_offense_date, '11/01/2026', 'offense date from case');
eq(v.case_arrest_date, '05/02/2026', 'arrest date from person record');
eq(v.officer_last_name, 'Sample', 'officer last name from profile');
eq(v.officer_phone, '555-0100', 'officer phone from profile');
eq(d1.sources.officer_phone, 'officer', 'source tag');

// Age at arrest (2026-05-02, dob 1990-05-03 → 35) vs now (2026-12-29 → 36).
eq(v.suspect_age, '35', 'age on arrest date, not today');
const d2 = A.buildDefaults(PACKET, { ctx, person: Object.assign({}, suspect, { arrestDate: '' }), officer, now: NOW });
eq(d2.values.suspect_age, '36', 'age on now when no arrest date');
ok(d2.values.case_arrest_date === undefined, 'no arrest date → arrest date blank');

// ---- Never guessed --------------------------------------------------------------------------
const never = ['case_charge6_ars', 'case_charge6_felony', 'p4_05_03_1992_3', 'Check Box1', 'Text3', 'court_court', 'suspect_ssn', 'suspect_gang_name'];
never.forEach(n => ok(!(n in v), 'not pre-filled: ' + n));
ok(!Object.keys(v).some(n => /^victim_/.test(n)), 'no victim selected → no victim boxes');
ok(!Object.values(v).length || Object.keys(v).every(n => !/checkbox/.test(n)), 'no checkbox values');
const checkboxNames = PACKET.filter(f => f.type === 'checkbox').map(f => f.name);
ok(checkboxNames.every(n => !(n in v)), 'zero checkbox defaults');

// ---- Victim: explicit choice only ----------------------------------------------------------
const victim = { name: 'Ana Victim', dob: '1985-02-10', sex: 'Female', address: '5 Oak Rd', addressCityStateZip: 'Mesa, AZ 85201', phone: '480-555-0101' };
const dv = A.buildDefaults(PACKET, { ctx, person: suspect, officer, now: NOW, victim });
eq(dv.values.victim_name, 'Ana Victim', 'chosen victim name');
eq(dv.values.victim_birthdate, '02/10/1985', 'chosen victim DOB');
eq(dv.values.victim_city, 'Mesa', 'chosen victim city');
eq(dv.values.victim_zip, '85201', 'chosen victim zip');
eq(dv.values.victim_phone, '480-555-0101', 'chosen victim phone');
eq(dv.sources.victim_name, 'victim', 'victim source tag');

const mv = A.mappedValues({ victim });
eq(mv.victim_address.value, '5 Oak Rd', 'victim street only in victim_address');
const mvNoPhone = A.mappedValues({ victim: { name: 'No Phone', agencyPhone: '555-9999' } });
ok(!('victim_phone' in mvNoPhone), 'agency phone never printed as victim phone');

// ---- Missing packet fields are reported ------------------------------------------------------
const d3 = A.buildDefaults(PACKET.filter(f => f.name !== 'case_offense_date'), { ctx, person: suspect, officer, now: NOW });
ok(d3.skipped.includes('case_offense_date'), 'skipped lists mapped names absent from packet');
ok(!('case_offense_date' in d3.values), 'absent field not in values');

// ---- Read-only boxes are never pre-filled ----------------------------------------------------
const d4 = A.buildDefaults([F('suspect_last_name', 'text', { readOnly: true })], { person: suspect, now: NOW });
ok(!('suspect_last_name' in d4.values), 'readOnly not pre-filled');

// ---- lastNameOf -----------------------------------------------------------------------------
eq(A.lastNameOf('Det. Pat Sample'), 'Sample', 'lastNameOf full name');
eq(A.lastNameOf('Sample'), 'Sample', 'lastNameOf one word');
eq(A.lastNameOf(''), '', 'lastNameOf blank');

// ---- Tri-state checkboxes and fill payload ---------------------------------------------------
const FILL = [
    F('suspect_last_name', 'text'), F('suspect_first_name', 'text'),
    F('case_charge6_felony', 'checkbox'), F('Check Box1', 'checkbox'), F('case_charge5_felony', 'checkbox'),
    F('p5_domestic_1', 'checkbox'), F('ddl', 'dropdown', { options: ['A', 'B'] }),
    F('x_btn', 'button'), F('ro', 'text', { readOnly: true }),
];
const payload = A.fillValues(FILL, {
    suspect_last_name: '   ', suspect_first_name: 'Pat', case_charge6_felony: 'yes', 'Check Box1': 'no',
    case_charge5_felony: '', x_btn: 'a', ro: 'z', ddl: 'B',
});
eq(payload, { suspect_first_name: 'Pat', case_charge6_felony: true, 'Check Box1': false, ddl: 'B' }, 'unknown omitted, yes/no as booleans');
ok(!('p5_domestic_1' in payload), 'untouched checkbox omitted');
ok(!('x_btn' in payload) && !('ro' in payload), 'non-editable and read-only omitted');

// ---- Labels: explicit, guessed, raw ----------------------------------------------------------
eq(A.labelFor('case_dr_number'), 'DR number', 'explicit label');
eq(A.labelFor('case_charge6_ars'), 'Charge 6 · ARS', 'charge label pattern');
const dA = A.describeField(F('case_dr_number', 'text'));
eq([dA.title, dA.guess], ['DR number', false], 'explicit label not a guess');
const dB = A.describeField(F('p4_05_03_1992_3', 'text', { label: 'Date of birth' }));
eq([dB.title, dB.guess], ['Date of birth', true], 'heuristic label marked as guess');
const dC = A.describeField(F('Check Box1#p3.1', 'checkbox', { originalName: 'Check Box1' }));
eq([dC.title, dC.raw, dC.orig, dC.guess], ['Check Box1#p3.1', 'Check Box1#p3.1', 'Check Box1', false], 'raw name with original shown, no label guessed');
eq(dC.where, 'p1 · 10,20', 'location from first box (zero-based page shown 1-based)');

// ---- Grouping, search, only-missing ---------------------------------------------------------
const groups = A.groupByPage(PACKET);
eq(groups.map(g => g.page), [1, 2, 3, 4, 5], 'pages grouped 1-based and ordered');
eq(groups[0].label, 'Master entry', 'page 1 label');
eq(groups[4].label, 'Court & supporting', 'page 5 label');
const hits = A.matchFields(PACKET, {}, { q: 'dr number' });
eq(hits.map(f => f.name), ['case_dr_number'], 'search matches explicit label');
const hits2 = A.matchFields(PACKET, {}, { q: 'booking record' });
ok(hits2.some(f => f.name === 'p4_05_03_1992_3') && hits2.some(f => f.name === 'Check Box1'), 'search by page label');
const missing = A.matchFields(PACKET, { case_dr_number: '26-0001' }, { onlyMissing: true });
ok(!missing.some(f => f.name === 'case_dr_number') && missing.length === PACKET.length - 1, 'only missing hides filled boxes');
ok(A.isFilled({ name: 'x' }, { x: 'no' }) && !A.isFilled({ name: 'x' }, {}), 'filled: a checkbox answer counts');

// ---- Button: suspects only, and only when enabled ---------------------------------------------
eq(A.button('suspects', 0), '', 'button hidden while disabled');
A._setCachedEnabled(true);
const b0 = A.button('suspects', 2);
ok(b0.includes('onclick="openAjBooking(2)"'), 'suspect button calls openAjBooking(index)');
eq(A.button('victims', 0), '', 'no button for victims');
eq(A.button('witnesses', 0), '', 'no button for witnesses');
eq(A.button('suspects', -1), '', 'no button for a bad index');
A._setCachedEnabled(false);
eq(A.button('suspects', 2), '', 'button hidden again when disabled');

// ---- Page preview: reply checks and box geometry ----------------------------------------------
const near = (a, b) => Math.abs(a - b) < 1e-9;
const PNG64 = 'iVBORw0KGgo=';
eq(A.PAGE_COUNT, 9, 'packet has 9 pages');
const pi = A.pageImage({ success: true, dataBase64: PNG64, width: 740, height: 740, boxes: [
    { name: 'suspect_last_name', x: 370, y: 0, width: 370, height: 74 },
    { name: '<img src=x onerror=1>', x: 10, y: 10, width: 20, height: 10 },
    { name: 'bad', x: 'nope', y: 0, width: 1, height: 1 },
    { name: 'zero', x: 0, y: 0, width: 0, height: 5 },
    null,
] });
ok(pi && pi.src === 'data:image/png;base64,' + PNG64 && pi.width === 740, 'page image: data URL from validated base64');
eq(pi.boxes.map(b => b.name), ['suspect_last_name', '<img src=x onerror=1>'], 'page image: keeps only finite, positive boxes; names kept as plain strings');
eq(A.pageImage({ success: true, dataBase64: 'x"><img src=x onerror=1>', width: 1, height: 1, boxes: [] }), null, 'page image: rejects a non-base64 payload');
eq(A.pageImage({ success: false, error: 'nope' }), null, 'page image: rejects a failed reply');
eq(A.pageImage({ success: true, dataBase64: PNG64, width: 0, height: 740, boxes: [] }), null, 'page image: rejects zero size');
eq(A.pageImage(undefined), null, 'page image: rejects a missing reply');
const bp = A.boxPct({ x: 370, y: 0, width: 370, height: 74 }, 740, 740);
ok(near(bp.left, 50) && near(bp.top, 0) && near(bp.width, 50) && near(bp.height, 10), 'box percent of the page image');
const bc = A.boxPct({ x: 700, y: 0, width: 370, height: 10 }, 740, 740);
ok(near(bc.width, 100 - 700 / 740 * 100), 'box past the right edge is clipped to the page');
eq(A.boxPct({ x: 740, y: 0, width: 5, height: 5 }, 740, 740), null, 'box off the page is not drawn');
eq(A.boxPct({ x: 1, y: 1, width: 5, height: 5 }, 0, 740), null, 'box without page size is not drawn');

console.log(`aj-booking-ui: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
