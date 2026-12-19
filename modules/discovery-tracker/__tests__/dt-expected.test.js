/* Discovery Tracker: expected items from VIPER modules in the case model (SPEC §11). Run:
 *   node modules/discovery-tracker/__tests__/dt-expected.test.js
 * dt-links derive() → dt-model viperDiff / applyViper / diffImport. All names and numbers are made up.
 */
'use strict';
const path = require('path');
const D = require(path.join(__dirname, '..', 'dt-core.js'));
const M = require(path.join(__dirname, '..', 'dt-model.js'));
const L = require(path.join(__dirname, '..', 'dt-links.js'));

let pass = 0, fail = 0; const fails = [];
function t(name, fn) { try { fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); } }
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const CASE = '202500888';
const TODAY = D.todayISO();
const fresh = () => M.create({ caseNo: CASE, snapshot: { moduleData: {} }, intake: null, agency: 'Test PD' });
const derive = snap => L.derive(Object.assign({ today: TODAY }, snap));
const byOrigin = (c, key) => c.items.find(i => (i.origins || []).some(o => M.originKey(o) === key));
const refresh = (c, snap, opts) => { const d = M.viperDiff(c, derive(snap)); return { d, n: M.applyViper(c, d, opts) }; };
const ecomCsv = rows => '"Evidence ID","ID","Title","Owner Last Name","Owner First Name","Owner Badge ID","Owner Rank","Uploaded on","Recorded on","Duration","Category","Status","File Type","Source","Shared To","cameraType","Interviewee"\n' +
  rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n') + '\n';
const erow = (eid, title, to) => [eid, CASE, title, 'Doe', 'Jane', '1234', 'Police Officer', '01 Jan 2026 10:00:00', '01 Jan 2026 09:00:00', '1m', 'Felony', 'Active', 'other', 'Upload', to == null ? '17th Judicial District Attorney\'s Office' : to, '-', '-'];
const portal = rows => D.parsePortalText(`From: eDiscoveryLEAConfirmation@cdac.state.co.us Sent: Monday, December 7, 2026 7:08 AM Subject: Case Number: ${CASE} has been successfully sent to the DA. ` +
  `Case Number: ${CASE} has been successfully sent to the DA. Attachment Count: ${rows.length} Filename Description Date ` + rows.join(' '));
function imp(c, p, opts) {
  const diff = M.diffImport(c, p, opts);
  return { diff, r: M.applyImport(c, { p, diff, skipLines: {}, skipUpd: new Set(), files: [] }) };
}

const SNAP = {
  warrants: [{ id: 'w1', type: 'search', issuedTo: 'Google LLC', referenceNumber: 'SW-26-0500', dateSigned: '2026-11-01', dateServed: '2026-11-02' }],
  cellebrite: [{ id: 'c1', evidenceTag: 'E1000001', deviceLabel: 'iPhone 13' }],
  evidence: [{ id: 'e1', type: 'photo', description: 'Scene photos', tag: 'E1000002' }, { id: 'e2', type: 'photo', description: 'Internal notes', discoverable: false }],
  victims: [{ name: 'Brandt, Oliver' }],
  rmsImports: [{ reportNumber: CASE, narratives: [{ officer: 'Roe, John', badge: '77' }] }],
  prosecution: { courtCaseNumber: '26CR123', daAssigned: 'DA Test', courtDates: [{ date: '2099-01-02', type: 'Prelim' }] },
};

// ---------------------------------------------------------------- migrate
t('migrate adds the VIPER fields; bad origins dropped; old cases keep working', () => {
  const c = M.migrate({ caseNo: CASE, items: [{ name: 'a', origins: 'x' }, { name: 'b', origins: [{ module: 'evidence', id: '1', part: 'item' }] }] });
  eq([c.viperDeclined, c.viperNoLink, c.viperLog, c.viper], [{}, {}, [], { courtCaseNo: '', daName: '', next: null }]);
  ok(!('origins' in c.items[0]));
  eq(c.items[1].origins.length, 1);
  const c2 = M.migrate({ viper: { courtCaseNo: 'X' }, viperDeclined: { k: { d: '2026-01-01' } } });
  eq([c2.viper.courtCaseNo, c2.viper.next, Object.keys(c2.viperDeclined)], ['X', null, ['k']]);
});

// ---------------------------------------------------------------- first refresh
t('first refresh: everything new, officers offered, court changed; nothing applied by viperDiff', () => {
  const c = fresh(), n0 = c.items.length;
  const d = M.viperDiff(c, derive(SNAP));
  ok(d.news.length >= 6, 'news ' + d.news.length);
  eq(d.officers.map(o => o.last), ['Roe']);
  eq(d.court.courtCaseNo, '26CR123');
  eq(d.pending, d.news.length + 1);
  eq(c.items.length, n0);
  eq(c.viper.courtCaseNo, '');
});
t('apply: items are source viper, keyless, linked back, never Discovered; N/A not locked', () => {
  const c = fresh();
  const { d, n } = refresh(c, SNAP);
  eq([n.added, n.officers, n.declined], [d.news.length, 1, 0]);
  const ext = byOrigin(c, 'viper:cellebrite:c1:extraction');
  eq([ext.source, ext.key, ext.line, ext.status, ext.catOk], ['viper', null, 'phone_ext', 'stored', true]);
  ok(ext.dates.stored, 'dated');
  ok(/Expected from VIPER · Phone extractions \(Stored\)/.test(ext.history[0].m), ext.history[0].m);
  eq(ext.origins[0].tab, 'mobileParser');
  ok(c.items.every(i => i.status !== 'discovered'));
  const na = byOrigin(c, 'viper:evidence:e2:item');
  eq([na.cls, na.meta.viperNa, !!na.locked.cls], ['na', true, false]);
  eq(c.viper, { courtCaseNo: '26CR123', daName: 'DA Test', next: { date: '2099-01-02', time: '', type: 'Prelim', courtroom: '' } });
  eq(c.officers.filter(o => o.last === 'Roe').length, 1);
  eq(c.viperLog.length, 1);
  ok(!c.imports.length, 'refreshes are not imports');
  eq(M.viperDiff(c, derive(SNAP)).pending, 0, 'second refresh: nothing pending');
});
t('unchecked = declined, never offered again (items and officers); undecline brings them back', () => {
  const c = fresh();
  const d = M.viperDiff(c, derive(SNAP));
  const k = 'viper:cellebrite:c1:dfe';
  const n = M.applyViper(c, d, { skip: new Set([k]), skipOfficers: new Set(['officer:roe|john']) });
  eq(n.declined, 2);
  ok(!byOrigin(c, k));
  ok(c.viperDeclined[k] && c.viperDeclined['officer:roe|john']);
  const d2 = M.viperDiff(c, derive(SNAP));
  eq([d2.pending, d2.declined.map(r => r.key)], [0, [k]]);
  eq(M.undecline(c), 2);
  const d3 = M.viperDiff(c, derive(SNAP));
  eq([d3.news.map(r => r.key), d3.officers.length], [[k], 1]);
});
t('deleting an expected item declines it', () => {
  const c = fresh(); refresh(c, SNAP);
  const it = byOrigin(c, 'viper:evidence:e1:item');
  M.forgetItem(c, it); c.items = c.items.filter(i => i !== it);
  const d = M.viperDiff(c, derive(SNAP));
  eq([d.pending, d.declined.length], [0, 1]);
});

// ---------------------------------------------------------------- updates
t('status moves forward only; a locked status is left alone', () => {
  const c = fresh(); refresh(c, SNAP);
  const prod = byOrigin(c, 'viper:warrants:w1:production');
  eq(prod.status, 'awaiting');
  const recv = JSON.parse(JSON.stringify(SNAP)); recv.warrants[0].returnReceived = true;
  const { d, n } = refresh(c, recv);
  eq(d.updates.filter(u => u.status).map(u => [u.rec.key, u.status.to]), [['viper:warrants:w1:production', 'stored']]);
  eq([n.updated, prod.status], [1, 'stored']);
  ok(/Awaiting → Stored · VIPER · Warrants/.test(prod.history[prod.history.length - 1].m));
  // VIPER going back (return un-ticked) never moves the item back
  eq(M.viperDiff(c, derive(SNAP)).pending, 0);
  // locked
  const c2 = fresh(); refresh(c2, SNAP);
  const p2 = byOrigin(c2, 'viper:warrants:w1:production'); p2.locked.status = true;
  eq(M.viperDiff(c2, derive(recv)).pending, 0);
});
t('discoverable flips: own items follow VIPER unless the class was set by hand', () => {
  const c = fresh(); refresh(c, SNAP);
  const s2 = JSON.parse(JSON.stringify(SNAP)); s2.evidence[0].discoverable = false; s2.evidence[1].discoverable = true;
  const { d } = refresh(c, s2);
  eq(d.updates.filter(u => u.cls).map(u => u.cls.to).sort(), ['disc', 'na']);
  eq([byOrigin(c, 'viper:evidence:e1:item').cls, byOrigin(c, 'viper:evidence:e2:item').cls], ['na', 'disc']);
  ok(byOrigin(c, 'viper:evidence:e1:item').meta.viperNa && !byOrigin(c, 'viper:evidence:e2:item').meta.viperNa);
  const it = byOrigin(c, 'viper:evidence:e1:item'); it.cls = 'disc'; it.locked.cls = true;
  eq(M.viperDiff(c, derive(s2)).updates.filter(u => u.cls).length, 0);
});
t('renames follow VIPER unless the name was set by hand', () => {
  const c = fresh(); refresh(c, SNAP);
  const s2 = JSON.parse(JSON.stringify(SNAP)); s2.evidence[0].description = 'Scene photos (front)';
  refresh(c, s2);
  const it = byOrigin(c, 'viper:evidence:e1:item');
  ok(/front/.test(it.name), it.name);
  it.locked.name = true; s2.evidence[0].description = 'Other';
  eq(M.viperDiff(c, derive(s2)).pending, 0);
});
t('a declined update is not offered again; a later, different one is', () => {
  const c = fresh(); refresh(c, SNAP);
  const s2 = JSON.parse(JSON.stringify(SNAP)); s2.evidence[0].description = 'Renamed once';
  refresh(c, s2, { skipUpd: new Set(['viper:evidence:e1:item']) });
  eq(byOrigin(c, 'viper:evidence:e1:item').name, 'Scene photos (E1000002)');
  eq(M.viperDiff(c, derive(s2)).pending, 0);
  s2.evidence[0].description = 'Renamed twice';
  eq(M.viperDiff(c, derive(s2)).pending, 1);
});
t('a parsed return added later links quietly (no review) and the item records it', () => {
  const c = fresh(); refresh(c, SNAP);
  const s2 = Object.assign({}, SNAP, { returns: { googleWarrant: [{ id: 'g1', accountEmail: 'x@example.com' }] } });
  const d = M.viperDiff(c, derive(s2));
  eq(d.pending, 1, 'only the status change (awaiting → stored) is reviewed');
  M.applyViper(c, d);
  const it = byOrigin(c, 'viper:googleWarrant:g1:return');
  ok(it && it === byOrigin(c, 'viper:warrants:w1:production'));
  eq(it.status, 'stored');
});
t('viperTouch: why text + court without review', () => {
  const c = fresh(); refresh(c, SNAP);
  const s2 = JSON.parse(JSON.stringify(SNAP)); s2.prosecution.daAssigned = 'DA Other'; s2.warrants[0].dueDate = '2000-01-01';
  const d = M.viperDiff(c, derive(s2));
  eq(d.pending, 0);
  ok(M.viperTouch(c, d));
  eq(c.viper.daName, 'DA Other');
  eq(byOrigin(c, 'viper:warrants:w1:production').meta.viperOverdue, '2000-01-01');
  ok(!M.viperTouch(c, M.viperDiff(c, derive(s2))), 'idempotent');
});

// ---------------------------------------------------------------- links to imported items
t('VIPER record links to a Qtel item with the same barcode; "not the same" is remembered', () => {
  const mk = () => {
    const c = fresh();
    c.items.push(M.newItem({ name: 'SEXUAL ASSAULT KIT', line: 'pe_items', source: 'qtel', key: 'qtel:BC777777', status: 'stored', loc: { qtel: true }, meta: { barcode: 'BC777777' } }));
    return c;
  };
  const snap = { evidence: [{ id: 's1', type: 'sak', kit: { propertyBarcode: 'BC777777', reportingOption: 'medical' } }] };
  const c = mk();
  const d = M.viperDiff(c, derive(snap));
  eq(d.links.map(l => [l.rec.key, l.why]), [['viper:sak:s1:kit', 'barcode BC777777']]);
  eq(d.news.map(r => r.key), ['viper:sak:s1:sane']);
  M.applyViper(c, d);
  const it = c.items.find(i => i.key === 'qtel:BC777777');
  eq([it.source, it.origins[0].part], ['qtel', 'kit']);
  ok(/Linked to VIPER · Sexual assault kits/.test(it.history[it.history.length - 1].m));
  eq(M.viperDiff(c, derive(snap)).pending, 0);
  const c2 = mk();
  M.applyViper(c2, M.viperDiff(c2, derive(snap)), { skipLinks: new Set(['viper:sak:s1:kit']) });
  eq(c2.viperNoLink['viper:sak:s1:kit'].length, 1);
  const d2 = M.viperDiff(c2, derive(snap));
  eq([d2.links.length, d2.news.map(r => r.key)], [0, ['viper:sak:s1:kit']]);
});
t('reference numbers link only within the line family', () => {
  const c = fresh();
  c.items.push(M.newItem({ name: `${CASE} SW 26-0500 Search Warrant`, line: 'search_warrants', source: 'lf', key: 'lf:a', status: 'stored', loc: { lf: true } }));
  c.items.push(M.newItem({ name: `${CASE} SW 26-0500 inventory photos`, line: 'photos', source: 'lf', key: 'lf:b', status: 'stored', loc: { lf: true } }));
  const d = M.viperDiff(c, derive({ warrants: SNAP.warrants }));
  eq(d.links.map(l => [l.rec.key, l.item.key]), [['viper:warrants:w1:doc', 'lf:a']]);
  ok(d.news.some(r => r.key === 'viper:warrants:w1:return'), 'one item links once');
  eq(M.sameFamily('phone_ext', 'cloud'), true);
  eq(M.sameFamily('phone_ext', 'other_digital'), true);
  eq(M.sameFamily('photos', 'search_warrants'), false);
});

// ---------------------------------------------------------------- imports filling expected items
t('Evidence.com file with the phone barcode fills the expected extraction (Discovered by the import, not VIPER)', () => {
  const c = fresh(); refresh(c, SNAP);
  const it = byOrigin(c, 'viper:cellebrite:c1:extraction');
  const n0 = c.items.length;
  const { diff } = imp(c, D.parseEcom(ecomCsv([erow('ev1', 'E1000001 iPhone extraction')])));
  eq(diff.linked.length, 1);
  eq(diff.changes.filter(ch => ch.kind === 'new').length, 0);
  eq(c.items.length, n0);
  eq([it.status, it.source, it.key, it.loc.ecom], ['discovered', 'ecom', 'ecom:ev1', true]);
  ok(it.history.some(h => /Found in Evidence\.com/.test(h.m)));
  ok((it.proof || []).length === 1, 'proof recorded');
  // the next export matches by key; VIPER still finds it by origin and has nothing to say
  const { diff: d2 } = imp(c, D.parseEcom(ecomCsv([erow('ev1', 'E1000001 iPhone extraction')])));
  eq([d2.linked.length, d2.changes.length], [0, 0]);
  eq(M.viperDiff(c, derive(SNAP)).pending, 0);
  eq(M.chip(it).tone, 'ok');
});
t('noLink: the officer says the file is not the expected item → a new item', () => {
  const c = fresh(); refresh(c, SNAP);
  const p = D.parseEcom(ecomCsv([erow('ev1', 'E1000001 iPhone extraction')]));
  const n0 = c.items.length;
  imp(c, p, { noLink: new Set([p.records[0]]) });
  eq(c.items.length, n0 + 1);
  eq(byOrigin(c, 'viper:cellebrite:c1:extraction').status, 'stored');
});
t('Portal witness list fills the one expected witness list; discovered items are never filled', () => {
  const c = fresh(); refresh(c, SNAP);
  const wl = byOrigin(c, 'viper:people:all:witness_list');
  eq(wl.status, 'todo');
  imp(c, portal([`${CASE} Witness List.pdf 12/07/2026`]));
  eq([wl.status, wl.source, wl.loc.portal, wl.meta.portalFile], ['discovered', 'portal', true, `${CASE} Witness List.pdf`]);
  // a second copy on the Portal matches the same item by file name, not a new one
  const n0 = c.items.length;
  imp(c, portal([`${CASE} Witness List.pdf 12/08/2026`]));
  eq(c.items.length, n0);
});
t('Laserfiche (stored) fills an expected To Do but never marks it Discovered', () => {
  const c = fresh(); refresh(c, { warrants: [{ id: 'w9', type: 'search', issuedTo: 'Residence', referenceNumber: 'SW-26-0999' }] });
  const it = byOrigin(c, 'viper:warrants:w9:doc');
  const lf = D.parseLF('Path\tName\tCreation Date\tLast Modified\tPage Count\tTemplate Name\tUploaded to DA\tPath\n' +
    ['\\W', `${CASE} SW 26-0999 Search Warrant`, '11/19/2025 10:00 AM', '', '2', 'PD Case Reports', 'Yes', '\\W'].join('\t') + '\n');
  imp(c, lf);
  eq([it.status, it.source, it.loc.lf], ['stored', 'lf', true]);
  eq(M.chip(it).text, 'In Laserfiche, not on DA Portal');
});

// ---------------------------------------------------------------- VIPER pages
t('originIndex + chip', () => {
  const c = fresh(); refresh(c, SNAP);
  const ix = M.originIndex(c);
  eq(ix.get('cellebrite:c1').map(x => x.part).sort(), ['dfe', 'extraction']);
  eq(ix.get('warrants:w1').length, 3);
  const it = byOrigin(c, 'viper:evidence:e2:item');
  eq(M.chip(it), { tone: 'na', text: 'Not for discovery (N/A)' });
  eq(M.chip(byOrigin(c, 'viper:warrants:w1:production')).tone, 'wait');
  eq(M.chip(byOrigin(c, 'viper:cellebrite:c1:dfe')).tone, 'todo');
  eq(M.chip(byOrigin(c, 'viper:cellebrite:c1:extraction')).text, 'Not sent to DA yet');
});
t('RMS property missing from the Qtel list is information only', () => {
  const c = fresh(); c.checks.qtel = { date: TODAY };
  c.items.push(M.newItem({ name: 'PHONE', line: 'pe_items', source: 'qtel', key: 'qtel:1', meta: { barcode: '1', serial: 'F2LX0001' } }));
  const snap = { rmsImports: [{ reportNumber: CASE, property: [{ description: 'Phone', serial: 'F2LX0001' }, { description: 'Laptop', serial: 'LT-55555' }] }] };
  const d = M.viperDiff(c, derive(snap));
  eq([d.info.map(p => p.serial), d.pending], [['LT-55555'], 0]);
  c.checks.qtel = null;
  eq(M.viperDiff(c, derive(snap)).info.length, 0);
});

console.log(`dt-expected: ${pass} passed, ${fail} failed`);
if (fail) { console.log(fails.join('\n')); process.exitCode = 1; }
