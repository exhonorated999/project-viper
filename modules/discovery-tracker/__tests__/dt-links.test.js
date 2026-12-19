/* Discovery Tracker: expected discovery from VIPER modules (dt-links.js, SPEC §11). Run:
 *   node modules/discovery-tracker/__tests__/dt-links.test.js
 * All names, numbers and serials are made up.
 */
'use strict';
const path = require('path');
const D = require(path.join(__dirname, '..', 'dt-core.js'));
const L = require(path.join(__dirname, '..', 'dt-links.js'));

let pass = 0, fail = 0; const fails = [];
function t(name, fn) { try { fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); } }
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const TODAY = '2026-12-19';
const run = snap => L.derive(Object.assign({ today: TODAY }, snap));
const rec = (out, key) => out.recs.find(r => r.key === key);
const keys = out => out.recs.map(r => r.key);

// ---------------------------------------------------------------- shape + rules for every record
const FULL = {
  warrants: [
    { id: 'w1', type: 'search', issuedTo: 'Google LLC', referenceNumber: 'SW-26-0101', dateSigned: '2026-11-01', dateServed: '2026-11-02', dueDate: '2026-11-20', description: 'Account contents' },
    { id: 'w2', type: 'arrest', issuedTo: 'Hale, Corey', referenceNumber: 'AW-26-0002', hasWarrantFile: true },
    { id: 'w3', type: 'preservation', issuedTo: 'Snap Inc', referenceNumber: 'PR-1' },
    { id: 'w4', type: 'court-order', issuedTo: 'T-Mobile', description: 'Tower dump', referenceNumber: 'CO-77', dateSigned: '2026-10-01', dateServed: '2026-10-02', hasCourtReturn: true, returnReceived: true, returnReceivedDate: '2026-10-15' },
    { id: 'w5', type: 'search', issuedTo: 'Residence 100 Example St', referenceNumber: 'SW-26-0103' },
  ],
  waDrafts: [
    { id: 'd1', status: 'served', type: 'esp', swNumber: 'SW-26-0200', addendums: [{ id: 'a1', providerKey: 'meta' }, { id: 'a2', providerKey: 'snapchat' }] },
    { id: 'd2', status: 'draft', type: 'residential', swNumber: 'SW-26-0201' },
    { id: 'd3', status: 'signed', type: 'residential', swNumber: 'SW-26-0101' },
  ],
  returns: { googleWarrant: [{ id: 'g1', accountEmail: 'test.account@example.com', importedAt: '2026-11-25T10:00:00Z' }], kikWarrant: [{ id: 'k1', username: 'synthetic_user' }] },
  cellebrite: [{ id: 'c1', evidenceTag: 'E100', deviceLabel: 'iPhone 13', createdAt: '2026-11-05' }, { id: 'c2', status: 'failed', evidenceTag: 'E101' }],
  datapilot: [{ id: 'p1', evidenceTag: 'E102', deviceInfo: { make: 'Samsung', model: 'A10' } }],
  forensics: [
    { id: 'x1', linkedImportRef: 'cellebrite:c1', hasReportFile: true, lastModified: '2026-11-07', serialNumber: 'SNX0001' },
    { id: 'x2', deviceCategory: 'computer', makeModel: 'Dell laptop', subjectName: 'Hale, Corey', serialNumber: 'DL-7788', tool: 'FTK Imager' },
  ],
  evidence: [
    { id: 'e1', type: 'photo', description: 'Scene photos', tag: 'E200' },
    { id: 'e2', type: 'video', description: 'Store CCTV export', tag: 'E201' },
    { id: 'e3', type: 'cellebrite', description: 'Phone dump', tag: 'E100' },
    { id: 'e4', type: 'other', description: 'Laptop image', tag: 'E202', files: [{ name: 'laptop.E01' }] },
    { id: 'e5', type: 'photo', description: 'Internal notes', discoverable: false },
    { id: 'e6', type: 'photo', description: 'Seized images', csamSensitive: true },
    { id: 'e7', type: 'sak', tag: 'E300', kit: { propertyBarcode: 'BC123456', cosakNumber: 'CS-9', lab: 'State Lab', facility: 'General Hospital', reportingOption: 'le', dates: { collected: '2026-11-01', labSubmitted: '2026-11-10' } } },
    { id: 'e8', type: 'sak', kit: { propertyBarcode: 'BC999', reportingOption: 'anonymous', dates: { labSubmitted: '2026-11-10' } } },
  ],
  firearms: [{ id: 'f1', make: 'Glock', model: '19', caliber: '9mm', serialNumber: 'ABC123' }, { id: 'f2', make: 'Glock', model: '19', serialNumber: 'abc-123' }],
  suspects: [
    { name: 'Hale, Corey', firearms: [{ makeModel: 'Ruger LCP', serialNumber: 'RG5555' }, { makeModel: 'Glock 19', serialNumber: 'ABC123' }, { makeModel: 'Unknown' }],
      rapSheet: { fileName: 'rap.pdf' }, criminalHistory: [{ charge: 'X' }, { charge: 'Y' }] },
  ],
  victims: [{ name: 'Brandt, Oliver', dob: '2012-12-20', statement: 'Synthetic statement text', guardian: 'Brandt, Pat', address: '1 Test Rd', addressCityStateZip: 'Town, CO 80000' }],
  witnesses: [{ firstName: 'Ann', lastName: 'Example', dob: '1990-01-01' }],
  involved: [{ name: 'Quill, Ray', statement: 'not used' }],
  consents: [
    { id: 'cs1', consentType: 'written', consentingParty: 'Ann Example', dateTime: '2026-11-03T10:00', scopeOfSearch: 'Vehicle', attachedFiles: [{ name: 'form.pdf' }] },
    { id: 'cs2', consentType: 'verbal', consentingParty: 'Ray Quill', scopeOfSearch: 'Cell phone' },
    { id: 'cs3', consentGiven: false, consentingParty: 'Refuser' },
  ],
  fieldwork: [
    { id: 'fw1', preset: 'interview', presetLabel: 'Interview', fields: { personInterviewed: 'Ann Example' }, occurredAt: '2026-11-04', media: [{ kind: 'audio' }, { kind: 'photo' }] },
    { id: 'fw2', preset: 'surveillance', presetLabel: 'Surveillance', media: [{ kind: 'video' }, { kind: 'video' }] },
    { id: 'fw3', preset: 'canvass', presetLabel: 'Canvass', media: [{ kind: 'document', discoverable: false }] },
  ],
  rmsImports: [{ reportNumber: '202600001', reportDate: '2026-11-01',
    narratives: [{ officer: 'DOE, JANE', badge: '1234' }, { officer: 'Det. John Roe' }, { officer: 'Doe, Jane' }, { officer: '12345' }],
    digital: [{ description: 'Body worn camera video' }, { description: 'Thumb drive contents' }],
    property: [{ description: 'Phone', make: 'Apple', serial: 'F2LX0001' }] }],
  report: { content: '<p>Synthetic&nbsp;report</p>', lastSaved: '2026-11-08' },
  pcNarrative: { body: 'Synthetic PC', updatedAt: '2026-11-02' },
  cyberTips: [{ reportNumber: '100000001', esp: { name: 'Example ESP' }, receivedDate: '2026-10-01', uploadedFiles: [{ sourceIps: ['192.0.2.1'] }, { ip: '192.0.2.2' }] }],
  prosecution: { courtCaseNumber: '26CR000', daAssigned: 'DA Test', courtDates: [{ date: '2026-12-01', type: 'Old' }, { date: '2027-02-01', type: 'Prelim', time: '09:00' }, { date: '2027-01-10', type: 'Arraignment', courtroom: '3A' }] },
};
const out = run(FULL);

t('every record: valid line, never Discovered, origin + key agree', () => {
  ok(out.recs.length > 20, 'recs ' + out.recs.length);
  out.recs.forEach(r => {
    ok(D.LINES[r.line], 'line ' + r.line);
    ok(['todo', 'awaiting', 'stored'].includes(r.status), r.key + ' ' + r.status);
    ok(r.cls === 'disc' || r.cls === 'na', r.key);
    eq(r.key, `viper:${r.origin.module}:${r.origin.id}:${r.origin.part}`, 'key');
    ok(r.origin.tab, 'tab ' + r.key);
    ok(Array.isArray(r.extra));
    ok(r.name && r.name.length <= 160, 'name ' + r.key);
    ok(!r.date || /^\d{4}-\d{2}-\d{2}$/.test(r.date), 'date ' + r.date);
  });
  eq(new Set(keys(out)).size, out.recs.length, 'unique keys');
});
t('derive is deterministic and does not touch the snapshot', () => {
  const copy = JSON.parse(JSON.stringify(FULL));
  eq(run(FULL), out);
  eq(FULL, copy);
});
t('empty / malformed snapshots', () => {
  eq(L.derive({}).recs, []);
  eq(L.derive(null).recs, []);
  eq(L.derive({ warrants: 'x', evidence: [null, 3, 'a'], returns: [] }).recs, []);
  eq(L.derive({}).court, { courtCaseNo: '', daName: '', next: null });
});

// ---------------------------------------------------------------- warrants
t('search warrant: doc stored when signed; return To Do when served without court return', () => {
  const r = rec(out, 'viper:warrants:w1:doc');
  eq([r.line, r.status, r.date], ['search_warrants', 'stored', '2026-11-01']);
  eq(r.hints.refs, ['SW260101']);
  const ret = rec(out, 'viper:warrants:w1:return');
  eq([ret.line, ret.status], ['search_warrants', 'todo']);
});
t('Google warrant production is filled by the parsed Google return', () => {
  const r = rec(out, 'viper:warrants:w1:production');
  eq([r.line, r.status, r.date], ['cloud', 'stored', '2026-11-25']);
  ok(/Google return parsed/.test(r.why), r.why);
  eq(r.notes, '');
  ok(!r.meta.overdue, 'overdue cleared');
  eq(r.extra, [{ module: 'googleWarrant', id: 'g1', part: 'return', tab: 'googleWarrant' }]);
  ok(!rec(out, 'viper:googleWarrant:g1:return'), 'no separate Google item');
});
t('a return with no matching warrant gets its own item', () => {
  const r = rec(out, 'viper:kikWarrant:k1:return');
  eq([r.line, r.status], ['social', 'stored']);
  ok(/KIK account return — synthetic_user/.test(r.name), r.name);
});
t('unreceived production: awaiting when served, overdue flagged, note set', () => {
  const o = run({ warrants: [{ id: 'w', type: 'search', issuedTo: 'Meta Platforms', dateServed: '2026-11-01', dueDate: '2026-12-01' }] });
  const r = rec(o, 'viper:warrants:w:production');
  eq([r.line, r.status, r.meta.overdue, r.notes], ['social', 'awaiting', '2026-12-01', 'To be provided when received']);
  const o2 = run({ warrants: [{ id: 'w', type: 'search', issuedTo: 'Meta Platforms' }] });
  eq(rec(o2, 'viper:warrants:w:production').status, 'todo');
  eq(rec(o2, 'viper:warrants:w:doc').status, 'todo');
  ok(!rec(o2, 'viper:warrants:w:return'), 'no return before service');
});
t('arrest warrant → affidavit; no production, no return', () => {
  const r = rec(out, 'viper:warrants:w2:doc');
  eq([r.line, r.status], ['affidavit', 'stored']);
  ok(!rec(out, 'viper:warrants:w2:production') && !rec(out, 'viper:warrants:w2:return'));
});
t('preservation letters produce nothing', () => { ok(!keys(out).some(k => k.startsWith('viper:warrants:w3:'))); });
t('court order: description beats provider (T-Mobile tower dump → tower); filed return stored', () => {
  eq(rec(out, 'viper:warrants:w4:doc').line, 'court_orders');
  eq([rec(out, 'viper:warrants:w4:production').line, rec(out, 'viper:warrants:w4:production').status], ['tower', 'stored']);
  eq(rec(out, 'viper:warrants:w4:return').status, 'stored');
});
t('residence warrant: no production line unless records came back', () => {
  ok(!rec(out, 'viper:warrants:w5:production'));
  const o = run({ warrants: [{ id: 'w', type: 'search', issuedTo: 'Residence', hasProduction: true }] });
  eq(rec(o, 'viper:warrants:w:production').line, 'other_digital');
});
t('productionLine', () => {
  eq(L.productionLine('Verizon Wireless'), 'cdr');
  eq(L.productionLine('Verizon geofence'), 'tower');
  eq(L.productionLine('Comcast'), 'isp_records');
  eq(L.productionLine('Coinbase'), 'digital_fin');
  eq(L.productionLine('Wells Fargo'), 'bank_stmts');
  eq(L.productionLine('Apple iCloud'), 'cloud');
  eq(L.productionLine('Discord Inc'), 'social');
  eq(L.productionLine('Acme Widgets', 'prtt'), 'cdr');
  eq(L.productionLine('Acme Widgets'), null);
});

// ---------------------------------------------------------------- Warrant Author
t('WA: drafts skipped; drafts already in Warrants skipped', () => {
  ok(!keys(out).some(k => k.startsWith('viper:warrantAuthor:d2:')), 'draft');
  ok(!keys(out).some(k => k.startsWith('viper:warrantAuthor:d3:')), 'same SW# as w1');
});
t('WA ESP: doc stored + a production per addendum, awaiting once served', () => {
  eq(rec(out, 'viper:warrantAuthor:d1:doc').status, 'stored');
  const m = rec(out, 'viper:warrantAuthor:d1:production:a1'), sn = rec(out, 'viper:warrantAuthor:d1:production:a2');
  eq([m.line, m.status, sn.line, sn.status], ['social', 'awaiting', 'social', 'awaiting']);
  ok(!rec(out, 'viper:warrantAuthor:d1:return'), 'ESP: no physical return');
});
t('WA fully returned → stored; non-ESP served → return To Do', () => {
  const o = run({ waDrafts: [{ id: 'a', status: 'fully-returned', type: 'esp', addendums: [{ providerKey: 'google' }] }, { id: 'b', status: 'served', type: 'residential', swNumber: '9' }] });
  eq(rec(o, 'viper:warrantAuthor:a:production:0').status, 'stored');
  eq(rec(o, 'viper:warrantAuthor:a:production:0').line, 'cloud');
  eq(rec(o, 'viper:warrantAuthor:b:return').status, 'todo');
});
t('a parsed META return fills the WA META production (not the Snapchat one)', () => {
  const o = run({ waDrafts: FULL.waDrafts, returns: { metaWarrant: [{ id: 'm1' }] } });
  eq(rec(o, 'viper:warrantAuthor:d1:production:a1').status, 'stored');
  eq(rec(o, 'viper:warrantAuthor:d1:production:a2').status, 'awaiting');
  ok(!rec(o, 'viper:metaWarrant:m1:return'));
});
t('two returns for one warrant: the second one gets its own item', () => {
  const o = run({ warrants: [{ id: 'w', type: 'search', issuedTo: 'Google' }], returns: { googleWarrant: [{ id: 'g1' }, { id: 'g2' }] } });
  eq(rec(o, 'viper:warrants:w:production').extra.length, 1);
  ok(rec(o, 'viper:googleWarrant:g2:return'));
});

// ---------------------------------------------------------------- extractions + exams
t('Cellebrite extraction stored with barcode hint; DFE stored from the linked exam', () => {
  const r = rec(out, 'viper:cellebrite:c1:extraction');
  eq([r.line, r.status, r.origin.tab], ['phone_ext', 'stored', 'mobileParser']);
  eq(r.hints.barcodes, ['E100']);
  const d = rec(out, 'viper:cellebrite:c1:dfe');
  eq([d.line, d.status, d.date], ['rep_dfe', 'stored', '2026-11-07']);
  eq(d.hints.serials, ['SNX0001']);
  ok(!keys(out).some(k => k.startsWith('viper:forensics:x1:')), 'linked exam not doubled');
});
t('failed extraction skipped; DataPilot uses make/model; no exam → DFE To Do', () => {
  ok(!keys(out).some(k => k.includes(':c2:')));
  const r = rec(out, 'viper:datapilot:p1:extraction');
  ok(/Samsung A10/.test(r.name) && /DataPilot/.test(r.why), r.name);
  eq(rec(out, 'viper:datapilot:p1:dfe').status, 'todo');
});
t('stand-alone device exam: computer line + DFE To Do; serial hints', () => {
  const r = rec(out, 'viper:forensics:x2:extraction');
  eq([r.line, r.status], ['computer', 'stored']);
  eq(r.hints.serials, ['DL7788']);
  ok(/FTK Imager/.test(r.why));
  eq(rec(out, 'viper:forensics:x2:dfe').status, 'todo');
});

// ---------------------------------------------------------------- evidence
t('evidence lines by type', () => {
  eq(rec(out, 'viper:evidence:e1:item').line, 'photos');
  eq(rec(out, 'viper:evidence:e2:item').line, 'surveillance');
  eq(rec(out, 'viper:evidence:e4:item').line, 'computer');
  eq(rec(out, 'viper:evidence:e4:dfe').status, 'todo');
  ok(!rec(out, 'viper:evidence:e3:item'), 'extraction evidence already covered by the Cellebrite import');
  const o = run({ evidence: [{ id: 'v', type: 'video', description: 'Phone video' }, { id: 'a', type: 'audio' }, { id: 'c', type: 'cellebrite', tag: 'Z9' }, { id: 'o', type: 'other', description: 'zzqq' }] });
  eq(['v', 'a', 'c', 'o'].map(i => rec(o, `viper:evidence:${i}:item`).line), ['video', 'audio', 'phone_ext', 'other_docs']);
});
t('not discoverable → N/A marked viperNa; CSAM note', () => {
  const r = rec(out, 'viper:evidence:e5:item');
  eq([r.cls, r.meta.viperNa], ['na', true]);
  ok(/CSAM/.test(rec(out, 'viper:evidence:e6:item').notes));
  ok(rec(out, 'viper:evidence:e6:item').notes.includes('never share copies'));
  eq(rec(out, 'viper:evidence:e1:item').notes, '');
});
t('SAK (LE report): kit + SANE To Do + lab awaiting with note', () => {
  const k = rec(out, 'viper:sak:e7:kit');
  eq([k.line, k.status, k.origin.tab], ['pe_items', 'stored', 'evidence']);
  eq(k.hints.barcodes, ['BC123456', 'E300']);
  eq(rec(out, 'viper:sak:e7:sane').status, 'todo');
  const lab = rec(out, 'viper:sak:e7:lab');
  eq([lab.line, lab.status, lab.date], ['other_forensic', 'awaiting', '2026-11-10']);
  ok(/pending/.test(lab.notes));
  const o = run({ evidence: [{ id: 's', type: 'sak', kit: { dates: { labSubmitted: '2026-11-10', resultsReceived: '2026-12-01' } } }] });
  eq(rec(o, 'viper:sak:s:lab').status, 'stored');
});
t('SAK anonymous / medical: no lab item', () => {
  ok(rec(out, 'viper:sak:e8:kit') && !rec(out, 'viper:sak:e8:lab'));
  const o = run({ evidence: [{ id: 's', type: 'sak', kit: {} }] });
  ok(!rec(o, 'viper:sak:s:lab'), 'not submitted');
});

// ---------------------------------------------------------------- firearms
t('firearms merged by serial; suspect guns only with a new serial', () => {
  const fk = keys(out).filter(k => k.startsWith('viper:firearms:'));
  eq(fk.sort(), ['viper:firearms:sn-ABC123:ccic', 'viper:firearms:sn-ABC123:tests', 'viper:firearms:sn-RG5555:ccic', 'viper:firearms:sn-RG5555:tests']);
  const t1 = rec(out, 'viper:firearms:sn-ABC123:tests');
  eq([t1.line, t1.status, t1.origin.tab], ['other_forensic', 'todo', 'firearms']);
  const c2 = rec(out, 'viper:firearms:sn-RG5555:ccic');
  eq([c2.line, c2.origin.tab], ['ncic', 'suspects']);
  ok(/uncheck if it was not seized/.test(c2.why));
  ok(/^CCIC Validated Impounded/.test(c2.name));
});

// ---------------------------------------------------------------- consent
t('consent: written form stored, verbal N/A, refused skipped', () => {
  const w = rec(out, 'viper:consentSearch:cs1:form');
  eq([w.line, w.cls, w.status], ['consent', 'disc', 'stored']);
  const v = rec(out, 'viper:consentSearch:cs2:form');
  eq([v.cls, v.meta.viperNa], ['na', true]);
  ok(!keys(out).some(k => k.includes(':cs3:')));
  ok(!rec(out, 'viper:consentSearch:cs2:extraction'), 'extractions exist already');
  const o = run({ consents: [{ id: 'c', consentingParty: 'A', scopeOfSearch: 'his cell phone' }] });
  eq(rec(o, 'viper:consentSearch:c:form').status, 'todo');
  eq([rec(o, 'viper:consentSearch:c:extraction').line, rec(o, 'viper:consentSearch:c:extraction').status], ['phone_ext', 'todo']);
});

// ---------------------------------------------------------------- field work
t('field work: interview → witness_int; audio folded in; media by kind', () => {
  eq(rec(out, 'viper:fieldwork:fw1:interview').line, 'witness_int');
  ok(!rec(out, 'viper:fieldwork:fw1:media:audio'));
  eq(rec(out, 'viper:fieldwork:fw1:media:photo').line, 'photos');
  const sv = rec(out, 'viper:fieldwork:fw2:media:video');
  eq(sv.line, 'surveillance');
  ok(/\(2\)$/.test(sv.name), sv.name);
  const d = rec(out, 'viper:fieldwork:fw3:media:document');
  eq([d.line, d.cls], ['other_docs', 'na']);
});

// ---------------------------------------------------------------- people + witness list
t('statements from victims/witnesses only; witness list counts everyone but suspects', () => {
  const s1 = rec(out, 'viper:people:brandt oliver:statement');
  eq([s1.line, s1.status, s1.origin.tab], ['written_stmt', 'stored', 'victims']);
  ok(!keys(out).some(k => k.includes('quill')), 'involved persons: no statement item');
  const wl = rec(out, 'viper:people:all:witness_list');
  eq([wl.line, wl.status, wl.meta.count], ['witness_list', 'todo', 3]);
});
t('witnessList rows: ages vs today, juvenile, guardian, officers; no suspects', () => {
  const rows = L.witnessList(Object.assign({ today: TODAY }, FULL), out.officers);
  eq(rows.map(r => r.role), ['Victim', 'Witness', 'Involved person', 'Officer', 'Officer']);
  eq([rows[0].age, rows[0].juvenile, rows[0].guardian, rows[0].address], [13, true, 'Brandt, Pat', '1 Test Rd, Town, CO 80000']);
  eq([rows[1].name, rows[1].age, rows[1].juvenile], ['Ann Example', 36, false]);
  eq([rows[3].name, rows[3].badge], ['Jane Doe', '1234']);
  ok(!rows.some(r => /Hale/.test(r.name)));
});

// ---------------------------------------------------------------- suspects, RMS, reports, tips, court
t('suspects: rap sheet stored, priors To Do', () => {
  eq(rec(out, 'viper:suspects:hale corey:ncic').status, 'stored');
  const p = rec(out, 'viper:suspects:hale corey:priors');
  eq([p.line, p.status], ['prior_conv', 'todo']);
  ok(/2 criminal history entries/.test(p.why), p.why);
});
t('RMS: officers deduplicated + split; digital items; property kept for PE check', () => {
  eq(out.officers.map(o => [o.last, o.first, o.rmsNo]), [['Doe', 'Jane', '1234'], ['Roe', 'John', '']]);
  const dk = keys(out).filter(k => k.startsWith('viper:rmsImport:'));
  eq(dk.length, 2);
  ok(out.recs.filter(r => r.module === 'rmsImport').every(r => D.LINES[r.line].section === 'digital'));
  eq(out.rmsProperty, [{ report: '202600001', desc: 'Phone Apple', serial: 'F2LX0001' }]);
});
t('splitOfficer', () => {
  eq(L.splitOfficer('Sgt. mary-ann o\'neil'), { last: 'O\'neil', first: 'Mary-Ann', rmsNo: '', employeeId: '' });
  eq(L.splitOfficer('SMITH, BOB', '77').last, 'Smith');
  eq(L.splitOfficer('Officer Lee 4411'), { last: 'Lee', first: '', rmsNo: '', employeeId: '' });
  eq(L.splitOfficer('1234'), null);
  eq(L.splitOfficer(''), null);
});
t('report + PC narrative', () => {
  eq(rec(out, 'viper:reports:report:pros_report').status, 'stored');
  const pc = rec(out, 'viper:reports:pc:affidavit');
  eq([pc.line, pc.origin.tab], ['affidavit', 'warrantAuthor']);
  ok(!rec(run({ report: { content: '<p>&nbsp;</p>' } }), 'viper:reports:report:pros_report'), 'blank report');
});
t('CyberTip: report stored, files N/A inspection only, ISP To Do only without an ISP warrant', () => {
  const r = rec(out, 'viper:cyberTips:100000001:report');
  eq([r.line, r.status, r.hints.refs], ['other_digital', 'stored', ['100000001']]);
  const f = rec(out, 'viper:cyberTips:100000001:files');
  eq([f.cls, f.meta.viperNa], ['na', true]);
  ok(/inspection only/.test(f.name));
  const i = rec(out, 'viper:cyberTips:100000001:isp');
  eq([i.line, i.status], ['isp_records', 'todo']);
  ok(/2 IP addresses/.test(i.name), i.name);
  const o = run({ cyberTips: FULL.cyberTips, warrants: [{ id: 'w', type: 'search', issuedTo: 'Comcast' }] });
  ok(!rec(o, 'viper:cyberTips:100000001:isp'));
});
t('court: next date ≥ today, case # and DA', () => {
  eq(out.court, { courtCaseNo: '26CR000', daName: 'DA Test', next: { date: '2027-01-10', time: '', type: 'Arraignment', courtroom: '3A' } });
});
t('module labels/tabs', () => {
  eq(L.moduleLabel('sak'), 'Sexual assault kits');
  eq(L.moduleTab('cellebrite'), 'mobileParser');
  eq(L.moduleTab('nope'), null);
  Object.keys(L.MODULES).forEach(m => ok(L.moduleTab(m)));
});

console.log(`dt-links: ${pass} passed, ${fail} failed`);
if (fail) { console.log(fails.join('\n')); process.exitCode = 1; }
