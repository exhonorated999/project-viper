/* Discovery Tracker behaviour tests. Run:  node modules/discovery-tracker/__tests__/dt-run.test.js   (Node 16+, no packages)
 *
 * Every test is a rule the detective decided, with the reason. All names and numbers are made up.
 * Vendored from the Discovery Tracker v1.1.0 pack (tests/run.js). Only the two require paths below
 * changed, to point at VIPER's copies (dt-core.js = src/core.js, dt-viper-adapter.js = viper/viper-adapter.js).
 * dt-core.js differs from src/core.js only in DEFAULT_CONTACTS: names and addresses are blank (real staff
 * contacts stay out of the repo; users enter them in the Contacts window).
 */
'use strict';
const path = require('path');
const CORE = process.env.DT_CORE || path.join(__dirname, '..', 'dt-core.js');
const D = require(CORE);
const V = require(path.join(__dirname, '..', 'dt-viper-adapter.js'));

let pass = 0, fail = 0; const fails = [];
function t(name, fn) {
  try { fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${e.message}`); }
}
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const CASE = '202500777';
const blankCase = extra => Object.assign({ caseNo: CASE, items: [], officers: [], lineOverrides: {}, checks: {}, rmsResolved: {}, imports: [], defendants: [], victims: [] }, extra);
let idn = 0;
// mimics app.js applyImport closely enough for logic tests
function apply(c, p) {
  const d = D.diffImport(c, p);
  for (const ch of d.changes) {
    const r = ch.rec;
    if (ch.kind === 'new') c.items.push({ id: 'i' + (++idn), name: r.name, line: r.line, cls: r.cls || 'disc', status: r.status, key: r.key, source: r.source, officer: null,
      loc: Object.assign({}, r.loc), meta: Object.assign({}, r.meta), dates: { stored: r.storedDate || '', [r.status]: r.date || '2026-01-01' }, locked: {}, history: [], group: r.group, groupLabel: r.groupLabel, _off: r.officer });
    else {
      const it = ch.item;
      if (ch.status) { it.status = ch.status.to; it.dates[ch.status.to] = r.date || '2026-01-01'; }
      ch.loc.forEach(k => { it.loc[k] = true; });
      if (ch.attachKey) it.key = r.key;
      if (ch.gone) it.cls = 'na';
      Object.assign(it.meta, r.meta);
    }
  }
  return d;
}
const portalEmail = rows => `From: eDiscoveryLEAConfirmation@cdac.state.co.us Sent: Monday, December 7, 2026 7:08 AM Subject: Case Number: ${CASE} has been successfully sent to the DA. ` +
  `Case Number: ${CASE} has been successfully sent to the DA. Attachment Count: ${rows.length} Filename Description Date ` + rows.join(' ');

// ==================================================================== detection
t('detects each export type by its contents, not its file name', () => {
  eq(D.detectText('x.csv', '"Evidence ID","ID","Title","Shared To"\n'), 'ecom');
  eq(D.detectText('x.csv', 'Path\tName\tTemplate Name\tUploaded to DA\n'), 'lf');
  eq(D.detectText('x.pdf', 'CASE ATTACHMENT LIST ... Date Sent To DA: 1/1/2026'), 'portallist');
  eq(D.detectText('x.pdf', portalEmail([])), 'portal');
  eq(D.detectText('x.pdf', 'Westminster Police Department Evidence List CASE #: 2025-00777 Category Barcode Description'), 'qtel');
});

// ==================================================================== DA Portal confirmation email
t('Portal: every listed file is read, incl. non-PDF and rows with a Description; count matches "Attachment Count"', () => {
  const p = D.parsePortalText(portalEmail([`${CASE} Docs_Other A.pdf Some description 11/19/2025`, `${CASE} Photo C.jpg 11/19/2025`, `${CASE} Docs_Other B.pdf 11/20/2025`]));
  eq(p.records.map(r => r.meta.portalFile), [`${CASE} Docs_Other A.pdf`, `${CASE} Photo C.jpg`, `${CASE} Docs_Other B.pdf`]);
  eq([p.expected, p.rowsRead], [3, 3]);
  eq(p.records[0].meta.portalDesc, 'Some description');
});
t('Portal: a forwarded email takes the DA confirmation\'s Sent date, not the forward\'s', () => {
  const txt = 'From: Det Smith Sent: Tuesday, December 8, 2026 2:52 PM Subject: Fw: ' + portalEmail([`${CASE} X.pdf 12/07/2026`]);
  eq(D.parsePortalText(txt).sentDate, '2026-12-07');
});
t('Portal: the same file listed twice with the same date is one item; different dates stay two', () => {
  const p = D.parsePortalText(portalEmail([`${CASE} DOR_Other X.pdf 12/15/2025`, `${CASE} DOR_Other X.pdf 12/15/2025`, `${CASE} Receipt (2).pdf 11/19/2025`, `${CASE} Receipt (2).pdf 12/02/2025`]));
  eq(p.records.length, 3); eq(p.listedTwice, 1);
});
t('Portal: a file naming another case number is flagged (imported, user checks it)', () => {
  const p = D.parsePortalText(portalEmail(['Case 202500778 - 12152025.pdf 12/15/2025', `Supplement Incident 202500778.005 Lee, Cal 1902.pdf 12/12/2025`]));
  eq(p.records.map(r => r.meta.otherCase), ['202500778', '202500778']);
});
t('RMS file names: supplement number, officer and RMS number are read; any report type works', () => {
  const r = n => D.parsePortalText(portalEmail([n + ' 01/02/2026'])).records[0];
  const s = r(`Supplement Incident ${CASE}.045 Keller, Dana 154000.pdf`);
  eq([s.key, s.line, s.officer], [`rms:${CASE}.045`, 'reports', { last: 'Keller', first: 'Dana', rmsNo: '154000' }]);
  eq(r(`Supplement Citation ${CASE}.003 Doe, Jane 1234.pdf`).key, `rms:${CASE}.003`);
  eq(r(`Initial Accident ${CASE}.0 Doe, Jane 1234.pdf`).key, `rms:${CASE}.0`);
  eq(r(`Supplement Incident ${CASE}.004A Doe, Jane 1234.pdf`).key, `rms:${CASE}.004a`);
  eq(r(`Supplement Incident ${CASE}.004 De La Cruz, Juan 1234.pdf`).officer.last, 'De La Cruz');
});
t('RMS: TOW events are Vehicle impound/towing; Initial Arrest AA… is a Custody form (prosecution packet)', () => {
  const r = n => D.parsePortalText(portalEmail([n + ' 01/02/2026'])).records[0];
  const tow = r('Initial Other Event TOW202500900.0 Moore, Evan 2300.pdf');
  eq([tow.line, tow.name], ['vehicle', 'Tow report TOW202500900 – Moore, Evan']);
  eq(r('Initial Arrest AA2600100 Reyes, Paul 2200.pdf').line, 'pros_custody');
});

// ==================================================================== Laserfiche export
const lfCsv = rows => 'Path\tName\tCreation Date\tLast Modified\tPage Count\tTemplate Name\tUploaded to DA\tPath\n' + rows.map(r => r.join('\t')).join('\n') + '\n';
const lfRow = (name, up, path, tpl) => [path || '\\Police Reports\\2025', name, '11/19/2025 10:00 AM', '', '2', tpl || 'PD Case Reports', up, path || '\\Police Reports\\2025'];
t('Laserfiche never makes anything Discovered: the DA Portal is the authority ("Uploaded to DA" is set by Records and can be wrong)', () => {
  const p = D.parseLF(lfCsv([lfRow(`${CASE} Docs_Other A`, 'Yes'), lfRow(`${CASE} Docs_Other B`, 'No'), lfRow(`${CASE} Docs_Other C`, 'NA')]));
  eq(p.records.map(r => r.status), ['stored', 'stored', 'stored']);
});
t('Laserfiche: blank, "__" or _TO BE WORKED → Awaiting (Records still working it)', () => {
  const p = D.parseLF(lfCsv([lfRow(`${CASE} A`, ''), lfRow(`${CASE} B`, '__'), lfRow(`${CASE} C`, 'No', '\\Police Reports\\_TO BE WORKED\\x')]));
  eq(p.records.map(r => r.status), ['awaiting', 'awaiting', 'awaiting']);
});
t('Laserfiche: records search requests ("PD Search", \\Search Requests\\) are skipped; case # = most common prefix', () => {
  const p = D.parseLF(lfCsv([lfRow('20251216 INC (2)', '', '\\Police Reports\\Search Requests\\2025', 'PD Search'), lfRow(`${CASE} A`, 'Yes'), lfRow(`${CASE} B`, 'Yes')]));
  eq([p.skipped, p.caseNo, p.records.length], [1, CASE, 2]);
});
t('Laserfiche: a UTF-16 export (how Laserfiche saves) decodes', () => {
  const txt = lfCsv([lfRow(`${CASE} A`, 'Yes')]);
  const u8 = new Uint8Array(2 + txt.length * 2); u8[0] = 0xFF; u8[1] = 0xFE;
  for (let i = 0; i < txt.length; i++) { u8[2 + i * 2] = txt.charCodeAt(i) & 255; u8[3 + i * 2] = txt.charCodeAt(i) >> 8; }
  eq(D.detectText('x', D.decodeBytes(u8)), 'lf');
});
t('Case Disposition (final dispo from the DA after a plea) is Laserfiche-only and never discovered → N/A', () => {
  eq(D.parseLF(lfCsv([lfRow(`${CASE} Case Disposition`, 'No')])).records[0].cls, 'na');
});

// ==================================================================== Evidence.com export
const ecomCsv = rows => '"Evidence ID","ID","Title","Owner Last Name","Owner First Name","Owner Badge ID","Owner Rank","Uploaded on","Recorded on","Duration","Category","Status","File Type","Source","Shared To","cameraType","Interviewee"\n' +
  rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n') + '\n';
const er = (id, title, o) => Object.assign({ eid: id, case: CASE, title, last: 'Doe', first: 'Jane', status: 'Active', ft: 'video', src: 'axonbody4', to: '17th Judicial District Attorney\'s Office', cam: '-', iv: '-' }, o);
const erow = x => [x.eid, x.case, x.title, x.last, x.first, '1234', 'Police Officer', '01 Jan 2026 10:00:00', '01 Jan 2026 09:00:00', '1m', 'Felony', x.status, x.ft, x.src, x.to, x.cam, x.iv];
t('E.com: a share to any DA office counts; one that reached only another DA (e.g. 1st JD) is flagged, not dropped', () => {
  const p = D.parseEcom(ecomCsv([er('a', 'x', {}), er('b', 'y', { to: '1st Judicial District (CO) Attorney\'s Office' }), er('c', 'z', { to: 'Colorado 17th Judicial District Attorney\'s Office, 1st Judicial District (CO) Attorney\'s Office' })].map(erow)));
  eq(p.records.map(r => [r.status, r.otherDA]), [['discovered', false], ['discovered', true], ['discovered', false]]);
});
t('E.com: City Attorney / Attorney General are not the DA', () => {
  const p = D.parseEcom(ecomCsv([er('a', 'x', { to: 'Westminster City Attorney\'s Office' }), er('b', 'y', { to: 'Colorado Attorney General' })].map(erow)));
  eq(p.records.map(r => r.status), ['stored', 'stored']);
});
t('E.com: Deleted / Queued for Deletion can\'t be discovered → N/A and flagged', () => {
  const p = D.parseEcom(ecomCsv([er('a', 'x', { status: 'Queued for Deletion' })].map(erow)));
  eq([p.records[0].status, p.records[0].cls, p.records[0].gone], ['stored', 'na', true]);
});
t('E.com: "Unassigned, Unassigned" owner is no one (not added as an officer)', () => {
  eq(D.parseEcom(ecomCsv([er('a', 'x', { last: 'Unassigned', first: 'Unassigned' })].map(erow))).records[0].officer, null);
});
t('Interviews: listed defendant → Defendant; listed victim → Victim; anyone else → Witness. Family sharing a last name is not the defendant', () => {
  const people = { defendants: ['Ortega Salas, Mateo', 'Hale, Corey'], victims: ['Brandt, Oliver'] };
  const iv = (title, who) => er(title, title, { src: 'interview', ft: 'video', iv: who });
  const p = D.parseEcom(ecomCsv([iv('Mateo Ortega Salas Axon Interview', 'mateo'), iv('Raul Ortega Salas Axon Interview', 'raul ortega salas'),
    iv('Axon Interview - INV 1', 'corey'), iv('Axon Interview - VA', 'Oliver Brandt'), iv('Axon Interview - RR 1', 'Sam')].map(erow)), people);
  eq(p.records.map(r => r.line), ['def_int', 'witness_int', 'def_int', 'victim_int', 'witness_int']);
});

// ==================================================================== Qtel / Evidence List (pdf.js positioned text)
const qPage = rows => ({ items: [{ str: 'Category', x: 50, y: 700, w: 30 }, { str: 'Barcode', x: 110, y: 700, w: 40 }, { str: 'Description', x: 200, y: 700, w: 60 },
  { str: 'Money Total', x: 560, y: 700, w: 50 }, { str: 'MAKE', x: 650, y: 700, w: 30 }, { str: 'QTY', x: 900, y: 700, w: 20 }, { str: 'UNIT', x: 950, y: 700, w: 25 }]
  .concat(...rows.map((r, k) => { const y = 680 - k * 20; return [{ str: 'E', x: 60, y, w: 5 }, { str: r[0], x: 112, y, w: 40 }, { str: r[1], x: 200, y, w: 100 }]
    .concat(r[2] ? [{ str: r[2], x: 570, y, w: 25 }] : [], r[3] ? [{ str: r[3], x: 902, y, w: 15 }] : [], r[4] ? [{ str: r[4], x: 952, y, w: 20 }] : []); })) });
t('Evidence List: barcode, description, money, qty and unit land in their columns; odd barcode lengths are kept', () => {
  const p = D.parseQtelPages([qPage([['00078716', '$1.47 IN US CURRENCY', '$1.47'], ['00078898', 'SUSPECTED COCAINE', '', '41.02', 'GRAM'], ['0007835', 'SEVEN DIGIT BARCODE', '', '1']])]);
  eq(p.records.map(r => [r.meta.barcode, r.meta.money || '', r.meta.qty || '', r.meta.unit || '']), [['00078716', '$1.47', '', ''], ['00078898', '', '41.02', 'GRAM'], ['0007835', '', '1', '']]);
  eq(p.unread, 0);
});

// ==================================================================== categories (Westminster / Laserfiche naming)
const CATS = [
  // [file name, line, why]
  ['202500777 Docs_Other LE Agency DPD 25-000001 Shooting Report', 'rep_outside_le', 'Docs_Other is sorted by the rest of the name'],
  ['202500777 Docs_Other LE Agency DPD Tom Ruiz FI', 'rep_outside_le', 'FI = field interview card, not forensic interview'],
  ['202500777 Docs_Other Latent Print Exam 2', 'other_forensic', ''], ['202500777 DOCS_OTHER Denver NIBIN 25-000 SUPP DOCS 66902', 'other_forensic', 'SUPP DOCS = RMS attachment #, not a supplement'],
  ['202500777 Docs_Other Corey and Mom Texts 110825', 'messages', ''], ['202500777 Docs_Other Witness map of apartment', 'other_docs', 'nothing specific → Other documents'],
  ['202500777 DOCS_MEDICAL Oliver Brandt SUPP DOCS 74237', 'med_records', ''], ['202500777 Docs_Medical WFD Trip Sheet NFIRS', 'med_records', ''],
  ['202500777 WARRANTS_ARREST Hale, Corey', 'affidavit', 'type comes first in Laserfiche names'],
  ['202500777 Warrants_Affidavit for Production of Records Cellphone PRTT 3035550100 Signed', 'search_warrants', 'production/search affidavits are not the arrest affidavit'],
  ['202500777 Warrants_Court Order for Production of Records', 'court_orders', ''],
  ['202500777 Property_Evidence Inventory Receipt Blue Sedan', 'search_warrants', 'inventory receipts are search warrant addendums, NOT the PE List'],
  ['202500777 Evidence Receipt', 'search_warrants', ''], ['202500777 Evidence List 121525', 'pe_list', ''],
  ['202500777 Validated Impounded Glock Pistol ser..ABC1234', 'ncic', 'CCIC entries for impounded guns'], ['202500777 DOR_Other Mateo Ortega Salas DOR', 'ncic', ''],
  ['202500777 Electronic Device Consent to Search Sam Ito', 'consent', 'consents have their own category'],
  ['Corey Hale Custody Report', 'pros_custody', 'prosecution packet'], ['Lane Case Filing Custody Report', 'pros_custody', ''], ['202500777 Initial Arrest AA2500200', 'pros_custody', ''],
  ['202500777 Detention Log', 'pros_detention', ''], ['202500777 Fingerprints Lane, Victor', 'pros_prints', ''],
  ['202500777 __DO NOT DISCOVER__ Hale, Corey', 'pros_dnd', '1st JD packet sheet: goes to the DA, not to the defense'],
  ['Rosa Lane Proseccution Report', 'pros_report', 'misspelling'], ['Case 202500777 - 10082026', 'reports', 'RMS report missing its name: user renames it'],
  ['202500777 Vehicle_Hold or Release Highlander', 'vehicle', ''], ['202500777 DOCS_OTHER City Towing Receipt', 'vehicle', ''],
  ['CBI Lab Results (2)', 'other_forensic', ''], ['Autopsy Report', 'coroner', 'own tracked line'], ['CBI Lab Request', 'other_docs', 'requests are correspondence'],
  ['Medical_Physician Statement SBI Form request Fax', 'other_docs', ''], ['Statement of Probable Cause', 'affidavit', ''], ['Bond Paperwork', 'pros_custody', ''],
  ['202500777 Docs_Other LE Agency NGPD Muni Summons TE000001', 'rep_outside_le', 'another agency\'s summons is their report'],
  ['Crash Report', 'reports', ''], ['Search Warrant Return', 'search_warrants', ''], ['Leads Online', 'other_digital', ''], ['Firearm Trace ATF', 'other_forensic', ''],
  ['DJI_20251110003649_0002_V.MP4', 'drone', ''], ['DISPATCH AUDIO', 'radio', ''], ['Pickup Read_1a2b3c4d-0000-4000-8000-000000000001.pdf', 'lpr', 'Flock reads'],
];
CATS.forEach(([n, line, why]) => t(`category: "${n}" → ${line}${why ? ' (' + why + ')' : ''}`, () => eq(D.categorize(n), line)));
t('category prompts: names that clearly fit are not questioned', () => {
  ['202500777 Docs_Other Facebook Messages Corey and Nolan', '202500777 Warrants_Affidavit for Production of Records Facebook Instagram PRTT Signed', '202500777 Property_Evidence Inventory Receipt (2)']
    .forEach(n => eq(D.checkCategory(n, D.categorize(n)), null, n));
});

// ==================================================================== matching
t('Laserfiche and Portal copies match even though RMS adds "SUPP DOCS 12345" to the Portal name', () => {
  const c = blankCase(); apply(c, D.parseLF(lfCsv([lfRow(`${CASE} Docs_Other Denver NIBIN 25-000`, 'Yes')])));
  apply(c, D.parsePortalText(portalEmail([`${CASE} DOCS_OTHER Denver NIBIN 25-000 SUPP DOCS 66902.pdf 12/22/2025`])));
  eq([c.items.length, c.items[0].status, c.items[0].loc.portal], [1, 'discovered', true]);
});
t('An RMS supplement that is also in Laserfiche is one item, not two', () => {
  const c = blankCase(); apply(c, D.parseLF(lfCsv([lfRow(`${CASE} Supplement Incident ${CASE}.004 Doe, Jane 1234`, 'Yes')])));
  apply(c, D.parsePortalText(portalEmail([`Supplement Incident ${CASE}.004 Doe, Jane 1234.pdf 01/02/2026`])));
  eq([c.items.length, c.items[0].meta.rmsKey, D.rmsSuppCheck(c).maxSent], [1, `rms:${CASE}.004`, 4]);
});
t('Officers: nicknames and middle names match; different people sharing an initial do not', () => {
  const same = (a, b) => D.sameOfficer({ last: 'X', first: a }, { last: 'X', first: b });
  eq([same('William', 'Bill'), same('Rob', 'Robert'), same('M. Scott', 'Milton'), same('M. Scott', 'Scott'), same('Steve M.', 'Steven'), same('Zac', 'Zachary'), same('Mark', 'Michael'), same('Lily', 'Mark')],
    [true, true, true, true, true, true, false, false]);
});

// ==================================================================== Laserfiche vs Portal checks
t('In Laserfiche but not on the Portal = possible missing discovery; on the Portal but LF says No = "Laserfiche not updated"', () => {
  const c = blankCase(); apply(c, D.parseLF(lfCsv([lfRow(`${CASE} Docs_Other A`, 'Yes'), lfRow(`${CASE} Docs_Other B`, 'No')])));
  apply(c, D.parsePortalText(portalEmail([`${CASE} Docs_Other B.pdf 01/02/2026`])));
  const k = D.lfPortalCheck(c);
  eq([k.missing.map(i => i.name), k.saidYes.length, k.notUpdated.map(i => i.name)], [[`${CASE} Docs_Other A`], 1, [`${CASE} Docs_Other B`]]);
});
t('Renamed in Laserfiche after sending: a likely Portal match is suggested (user confirms); different people\'s consents are not', () => {
  const c = blankCase(); apply(c, D.parsePortalText(portalEmail([`${CASE} MEDICAL_Records Release Form.pdf 11/19/2025`, `${CASE} Electronic Device Consent to Search Ava Cole.pdf 11/19/2025`])));
  apply(c, D.parseLF(lfCsv([lfRow(`${CASE} MEDICAL_Records Release Form Ava Cole`, 'Yes'), lfRow(`${CASE} Electronic Device Consent to Search Leo Park`, 'Yes')])));
  c.items.forEach(i => { if (i.source === 'lf') i.dates.stored = '2025-11-01'; });
  const k = D.lfPortalCheck(c);
  const sug = k.missing.map(i => k.suggest.get(i.id) ? k.suggest.get(i.id).meta.portalFile : null);
  eq(sug, [`${CASE} MEDICAL_Records Release Form.pdf`, null]);
});

// ==================================================================== RMS supplement check
const rmsItem = (n, status) => ({ key: `rms:${CASE}.${String(n).padStart(3, '0')}`.replace(/\.000$/, '.0'), status: status || 'discovered', cls: 'disc', line: 'reports', name: '' });
t('RMS: gaps between supplement numbers on the Portal are flagged (RMS reports never pass through Laserfiche)', () => {
  eq(D.rmsSuppCheck(blankCase({ items: [rmsItem(0), rmsItem(1), rmsItem(3)] })).open.map(m => m.label), ['.002']);
});
t('RMS: numbers above the highest sent, up to the highest the user saw in RMS (or VIPER imported), are flagged', () => {
  eq(D.rmsSuppCheck(blankCase({ items: [rmsItem(0), rmsItem(1)], checks: { rms: { highest: 3 } } })).open.map(m => m.label), ['.002', '.003']);
  eq(D.rmsSuppCheck(blankCase({ items: [rmsItem(0), rmsItem(1)], checks: { rms: { known: [4] } } })).open.map(m => m.label), ['.002', '.003', '.004']);
});
t('RMS: a missing Initial report is flagged; voided numbers can be cleared', () => {
  eq(D.rmsSuppCheck(blankCase({ items: [rmsItem(1), rmsItem(3)], rmsResolved: { 2: 'void' } })).open.map(m => m.label), ['.000']);
});
t('Body cam on THIS case with no supplement on the Portal = possible missing supplement; another case\'s or agency\'s BWC does not count', () => {
  const c = blankCase({ officers: [{ id: 'o1', last: 'Fox', first: 'Jordan', expected: true, doneManual: null, sentManual: null }, { id: 'o2', last: 'Price', first: 'Anna', expected: true, doneManual: null, sentManual: null }],
    items: [{ id: 'b1', officer: 'o1', line: 'bwc', cls: 'disc', status: 'discovered', meta: { ecomCase: CASE } }, { id: 'b2', officer: 'o2', line: 'bwc', cls: 'disc', status: 'discovered', meta: { ecomCase: 'TPD2025000001' } }] });
  eq(D.officerStatus(c).map(o => [o.last, o.bwcNoReport]), [['Fox', true], ['Price', false]]);
});
t('Manual checks are stale when never done or done before the newest import', () => {
  eq(D.staleChecks(blankCase({ imports: [{ type: 'lf', date: '2026-12-09T10:00:00Z' }], checks: { qtel: { date: '2026-12-09' }, rms: { date: '2026-12-01' } } })), ['rms', 'ecom']);
});

// ==================================================================== PE List
t('A PE List on the Portal confirms the Qtel list printed on or before the send date (not a newer one)', () => {
  const mk = (id, printed) => ({ id, line: 'pe_list', status: 'stored', cls: 'disc', key: 'qtel-list:' + printed, name: 'Qtel ' + printed, meta: { barcodes: ['1'] }, dates: { stored: printed }, loc: { qtel: true } });
  const c = blankCase({ items: [mk('old', '2026-11-20'), mk('new', '2026-12-09')] });
  const rec = D.parsePortalText(portalEmail([`${CASE}_Evidence List Update 112426.pdf 11/24/2026`])).records[0];
  eq(D.diffImport(c, { type: 'portal', records: [rec] }).changes[0].item.id, 'old');
});

// ==================================================================== roll-up onto the DA form
t('Prosecution packet (custody, detention log, prints, DND sheet) counts toward Prosecution Report; witness list follows the report itself', () => {
  const c = blankCase({ items: [{ line: 'pros_report', cls: 'disc', status: 'discovered' }, { line: 'pros_custody', cls: 'disc', status: 'stored' }] });
  eq([D.computeLine(c, 'pros_report').value, D.computeLine(c, 'witness_list').value], [false, true]);
});
t('Tracked-only lines (consent, coroner) don\'t print on the form but outstanding ones go in the DA notes', () => {
  const c = blankCase({ items: [{ line: 'consent', cls: 'disc', status: 'stored', name: 'Consent A' }, { line: 'coroner', cls: 'disc', status: 'awaiting', name: 'Autopsy B' }] });
  eq(D.isFormLine(D.LINES.consent), false);
  ok(D.notesFor(c, 'I', true).some(l => /Consent A/.test(l)) && D.notesFor(c, 'I', true).some(l => /Autopsy B/.test(l)));
});

// ==================================================================== VIPER adapter
const viperSnap = { caseMetadata: { caseNumber: '2026-00777' }, moduleData: {
  suspects: [{ name: 'Doe, John Q' }], victims: [{ name: 'Roe, Mary' }],
  rmsImports: [{ reportNumber: '2026-00777', reportType: 'Initial Incident Report', supplementNo: '', narratives: [{ officer: 'Ofc A', badge: '1' }], personsInvolved: [{ involvement: 'Victim', name: 'Poe, Ann' }] },
    { reportNumber: '2026-00777', reportType: 'Supplemental Report', supplementNo: '003', narratives: [{ officer: 'Ofc B', badge: '2' }], personsInvolved: [] }],
  prosecution: { intakeChecklist: { header: {}, checks: { caseSummary: true }, statuses: { forensicInterview: { status: 'requested', detail: 'CAC 1/5' }, photos: { status: 'in_file' } } } } } };
t('VIPER: suspects → defendants; victims module + RMS "Victim" involvement → victims', () => {
  eq(V.peopleFromViper(viperSnap), { defendants: ['Doe, John Q'], victims: ['Roe, Mary', 'Poe, Ann'] });
});
t('VIPER: imported RMS supplements become known supplement numbers for the RMS check', () => {
  const c = V.applyKnownSupps(blankCase({ caseNo: '2026-00777' }), V.suppsFromViper(viperSnap, '2026-00777'));
  eq(c.checks.rms.known, [3]);
});
t('VIPER: a hand-filled intakeChecklist round-trips through Discovery Tracker unchanged', () => {
  const ic = viperSnap.moduleData.prosecution.intakeChecklist;
  const c = blankCase({ lineOverrides: V.overridesFromViperIntake(ic) });
  const out = V.toViperIntake(D, c, ic);
  eq([out.checks.caseSummary, out.statuses.forensicInterview, out.statuses.photos.status], [true, { status: 'requested', detail: 'CAC 1/5' }, 'in_file']);
});

// ==================================================================== added since the first handoff (v1.0.6 to v1.1.0)
const mk = (line, status, extra) => Object.assign({ id: 'n' + (++idn), name: line, line, cls: 'disc', status: status || 'discovered', loc: { portal: true }, meta: {}, dates: {}, locked: {}, history: [] }, extra);
const filed = (filing, extra) => blankCase(Object.assign({ defendants: ['Testerman, Jordan'], filing: Object.assign({ evidence: {}, people: {}, req: {} }, filing) }, extra));
const reqIds = c => D.filingRequirements(c).map(r => r.id);

t('v1.0.6: a Laserfiche key saved with "SUPP DOCS" still matches after Records files the document without it', () => {
  const c = blankCase({ items: [mk('other_docs', 'stored', { name: `${CASE} Docs_Other X SUPP DOCS 75211`, key: `lf:${CASE} docs other x supp docs 75211`, source: 'lf', loc: { lf: true } })] });
  const d = D.diffImport(c, D.parseLF(`Name\tTemplate Name\tUploaded to DA\tPath\n${CASE} Docs_Other X\tPD Case Reports\tYes\t\\Police Reports\\2025\n`));
  eq([d.changes.filter(x => x.kind === 'new').length, d.missing.length, d.matched.length], [0, 0, 1]);
});
t('v1.0.7: the packet alone does not check the Prosecution Report line; the report itself does; a hand override wins', () => {
  const c = blankCase({ items: [mk('pros_custody'), mk('pros_prints')] });
  eq(D.computeLine(c, 'pros_report').value, false);
  c.items.push(mk('pros_report')); eq(D.computeLine(c, 'pros_report').value, true);
  c.lineOverrides.pros_report = { value: false }; eq(D.computeLine(c, 'pros_report').value, false);
});
t('v1.1.0: the Prosecution Report\'s Evidence statement is read as yes / no / not stated', () => {
  eq(D.evidenceFlags('See attached evidence list of custodial items (there is digital evidence in evidence.com also)'), { physical: true, digital: true });
  eq(D.evidenceFlags('No custodial items. No digital evidence.'), { physical: false, digital: false });
  eq(D.evidenceFlags('None'), { physical: false, digital: false });
  eq(D.evidenceFlags(''), { physical: null, digital: null });
});
t('v1.1.0: age is taken on the day of the offense', () => {
  eq([D.ageOn('2008-06-15', '2026-06-14'), D.ageOn('2008-06-15', '2026-06-15')], [17, 18]);
});
t('v1.1.0: "Not applicable" checks: by hand, or because the report says there is none, until such evidence turns up. RMS always applies', () => {
  const c = filed({ evidence: { physical: false, digital: null } });
  eq(D.staleChecks(c), ['rms', 'ecom']);
  c.checks.ecom = { na: '2026-01-01' }; eq(D.staleChecks(c), ['rms']);
  c.items.push(mk('pe_items', 'stored', { loc: { qtel: true } })); eq(D.staleChecks(c), ['qtel', 'rms']);
});
t('v1.1.0: requirements follow the filing type and county', () => {
  const ret = reqIds(filed({ county: 'adams', type: 'return' })), mw = reqIds(filed({ county: 'jeffco', type: 'mwarrant' })), jf = reqIds(filed({ county: 'jeffco', type: 'fwarrant' }));
  ok(['custody', 'affidavit', 'prints', 'jail_log'].every(x => ret.includes(x)) && !ret.includes('summons') && !ret.includes('dnd'));
  ok(mw.includes('summons') && mw.includes('misd_intake') && !mw.includes('prints') && !mw.includes('dnd'));
  ok(jf.includes('dnd') && !jf.includes('misd_intake') && !jf.includes('summons'));
  ok(!reqIds(filed({ county: 'adams', type: 'mwarrant', juvenile: true })).includes('summons'), 'no summons for juveniles');
});
t('v1.1.0: a requirement marked by hand wins', () => {
  const r = D.filingRequirements(filed({ county: 'adams', type: 'return', req: { prints: 'na' } })).find(x => x.id === 'prints');
  eq([r.state, r.auto, r.manual], ['na', 'missing', true]);
});
t('v1.1.0: who to notify, by county, type, unit and juvenile', () => {
  const k = f => { const p = D.notifyPlan(filed(f)); return p.mode === 'email' ? p.key + ':' + p.purpose : p.mode; };
  eq([k({ county: 'adams', type: 'return' }), k({ county: 'adams', type: 'mwarrant' }), k({ county: 'adams', type: 'fwarrant', unit: 'svu' }), k({ county: 'jeffco', type: 'return' }), k({ county: 'jeffco', type: 'fwarrant' }), k({ county: 'jeffco', type: 'fwarrant', unit: 'cvu' }), k({ county: 'adams', type: 'return', juvenile: true, unit: 'cvu' }), k({})],
    ['adams_felony:appointment', 'adams_misdwarrant:notify', 'adams_svu:appointment', 'jeffco_intake:appointment', 'none', 'jeffco_cvu:notify', 'adams_juvenile:notify', 'unknown']);
});
t('v1.1.0: an edited contact is used instead of the built-in one', () => {
  eq(D.notifyPlan(filed({ county: 'adams', type: 'return' }), { adams_felony: { to: 'new@example.gov' } }).to, 'new@example.gov');
  eq(D.dispatchEmail({ caseNo: CASE }, { dispatch: { to: 'd@example.gov' } }).to, 'd@example.gov');
});
t('v1.1.0: charge lines for the Jeffco form give statute, description, class and DV', () => {
  eq(D.chargeLine({ statute: '18-9-111', desc: 'Harassment', cls: 'Misdemeanor/M1', dv: true }), '18-9-111 Harassment (M1, DV)');
});

// ====================================================================
console.log(fails.join('\n'));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
