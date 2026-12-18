/* Discovery Tracker case model (dt-model.js). Run:  node modules/discovery-tracker/__tests__/dt-model.test.js
 *
 * The app.js port must behave like the handoff, and the VIPER glue must keep the tracker and the
 * Intake / Discovery checklist in step. All names and numbers are made up.
 */
'use strict';
const path = require('path');
const D = require(path.join(__dirname, '..', 'dt-core.js'));
const V = require(path.join(__dirname, '..', 'dt-viper-adapter.js'));
const M = require(path.join(__dirname, '..', 'dt-model.js'));
const IC = require(path.join(__dirname, '..', '..', 'prosecution', 'intake-checklist.js'));

let pass = 0, fail = 0; const fails = [];
function t(name, fn) { try { fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); } }
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const CASE = '202500777';
const TODAY = D.todayISO();
const lfCsv = rows => 'Path\tName\tCreation Date\tLast Modified\tPage Count\tTemplate Name\tUploaded to DA\tPath\n' + rows.map(r => r.join('\t')).join('\n') + '\n';
const lfRow = (name, up, p, tpl) => [p || '\\Police Reports\\2025', name, '11/19/2025 10:00 AM', '', '2', tpl || 'PD Case Reports', up, p || '\\Police Reports\\2025'];
const portalEmail = rows => `From: eDiscoveryLEAConfirmation@cdac.state.co.us Sent: Monday, December 7, 2026 7:08 AM Subject: Case Number: ${CASE} has been successfully sent to the DA. ` +
  `Case Number: ${CASE} has been successfully sent to the DA. Attachment Count: ${rows.length} Filename Description Date ` + rows.join(' ');
const ecomCsv = rows => '"Evidence ID","ID","Title","Owner Last Name","Owner First Name","Owner Badge ID","Owner Rank","Uploaded on","Recorded on","Duration","Category","Status","File Type","Source","Shared To","cameraType","Interviewee"\n' +
  rows.map(r => r.map(v => `"${v}"`).join(',')).join('\n') + '\n';
const er = (id, title, o) => Object.assign({ eid: id, case: CASE, title, last: 'Doe', first: 'Jane', status: 'Active', ft: 'video', src: 'axonbody4', to: '17th Judicial District Attorney\'s Office', cam: '-', iv: '-' }, o);
const erow = x => [x.eid, x.case, x.title, x.last, x.first, '1234', 'Police Officer', '01 Jan 2026 10:00:00', '01 Jan 2026 09:00:00', '1m', 'Felony', x.status, x.ft, x.src, x.to, x.cam, x.iv];
const qPage = rows => ({ items: [{ str: 'Category', x: 50, y: 700, w: 30 }, { str: 'Barcode', x: 110, y: 700, w: 40 }, { str: 'Description', x: 200, y: 700, w: 60 },
  { str: 'Money Total', x: 560, y: 700, w: 50 }, { str: 'MAKE', x: 650, y: 700, w: 30 }, { str: 'QTY', x: 900, y: 700, w: 20 }, { str: 'UNIT', x: 950, y: 700, w: 25 }]
  .concat(...rows.map((r, k) => { const y = 680 - k * 20; return [{ str: 'E', x: 60, y, w: 5 }, { str: r[0], x: 112, y, w: 40 }, { str: r[1], x: 200, y, w: 100 }]; })) });

const SUPP = `Supplement Incident ${CASE}.004 Doe, Jane 1234`;
const snapshot = (extra) => ({ moduleData: Object.assign({
  suspects: [{ name: 'Hale, Corey' }], victims: [{ name: 'Brandt, Oliver' }],
  rmsImports: [
    { reportNumber: CASE, reportType: 'Supplement', supplementNo: '004', fileName: 'a.pdf', narratives: [{ officer: 'Doe, Jane', badge: '1234' }] },
    { reportNumber: CASE, reportType: 'Supplement', supplementNo: '006', fileName: 'b.pdf', narratives: [] },
    { reportNumber: '202500778', reportType: 'Supplement', supplementNo: '009', fileName: 'other.pdf', narratives: [] },
  ],
}, extra || {}) });
const fresh = o => M.create(Object.assign({ caseNo: CASE, snapshot: snapshot(), intake: null, agency: 'Test PD' }, o || {}));
// the review's apply, as the UI will run it: diff against the live case, then apply
function imp(c, p, R) {
  const diff = D.diffImport(c, p);
  return M.applyImport(c, Object.assign({ p, diff, skipLines: {}, skipUpd: new Set(), files: [] }, R || {}));
}
const lf = rows => D.parseLF(lfCsv(rows));
const portal = rows => D.parsePortalText(portalEmail(rows));
const item = (c, re) => c.items.find(i => re.test(i.name) || re.test(i.meta.portalFile || ''));
const SUPP_KEY = `rms:${CASE}.004`;
const supps = c => c.items.filter(i => i.key === SUPP_KEY || i.meta.rmsKey === SUPP_KEY);

// ==================================================================== store / constants
t('store key is discoveryTracker_<caseId>; schema 6; import order lf < ecom < portal < qtel', () => {
  eq(M.storeKey('c_1'), 'discoveryTracker_c_1');
  eq(M.SCHEMA, 6); eq(M.SOURCE_DIR, 'Discovery Imports');
  eq(['qtel', 'portal', 'lf', 'ecom'].map(type => ({ type })).sort(M.byImportOrder).map(x => x.type), ['lf', 'ecom', 'portal', 'qtel']);
  ok(Object.isFrozen(M));
});

// ==================================================================== migrate / newItem / hist (app.js port)
t('migrate fills every default the UI reads', () => {
  const c = M.migrate({ caseNo: CASE, items: [{ name: 'x', line: 'nonsense' }], officers: [{ last: 'Doe' }] });
  eq([c.schema, c.status, c.daNotes, c.genPrefs], [6, 'open', '', { forms: ['I'], perDef: false, blankNA: true, pending: true }]);
  const i = c.items[0];
  eq([i.line, i.cls, i.status, i.loc, i.dates, i.locked, i.meta], ['unsorted', 'disc', 'todo', {}, {}, {}, {}]);
  eq([c.officers[0].expected, c.officers[0].doneManual, c.officers[0].sentManual, c.officers[0].employeeId], [true, null, null, '']);
});
t('migrate: work product is kept as N/A, never deleted', () => {
  const c = M.migrate({ schema: 6, caseNo: CASE, items: [{ name: 'Notes', line: 'wp' }] });
  eq([c.items[0].line, c.items[0].cls, c.items[0].locked], ['other_docs', 'na', { cls: true, line: true }]);
  ok(/Work product/.test(c.items[0].history[0].m));
});
t('migrate schema < 6: Laserfiche "Uploaded to DA" alone goes back to Stored (the Portal decides); a locked status stays', () => {
  const mk = locked => ({ name: `${CASE} Docs_Other A`, line: 'other_docs', source: 'lf', status: 'discovered', loc: { lf: true, portal: true }, dates: { discovered: '2026-01-01' }, locked, meta: {}, history: [] });
  const c = M.migrate({ schema: 5, caseNo: CASE, items: [mk({}), mk({ status: true })] });
  eq(c.items.map(i => i.status), ['stored', 'discovered']);
  eq(c.items[0].dates.discovered, undefined);
});
t('newItem / hist: defaults, history capped at 60', () => {
  const it = M.newItem({ name: 'A' });
  eq([it.name, it.line, it.cls, it.status, it.source, it.key, it.group], ['A', 'unsorted', 'disc', 'todo', 'manual', null, null]);
  for (let k = 0; k < 70; k++) M.hist(it, 'm' + k);
  eq([it.history.length, it.history[0].m, it.history[59].m, it.history[0].d], [60, 'm10', 'm69', TODAY]);
});
t('displayName drops the case number in front', () => {
  const c = { caseNo: CASE };
  eq(M.displayName(c, { name: `${CASE} Docs_Other A` }), 'Docs_Other A');
  eq(M.displayName({ caseNo: '2025-00777' }, { name: '202500777 X' }), 'X');
  eq(M.displayName(c, { name: 'Plain' }), 'Plain');
});

// ==================================================================== setStatus
t('setStatus: no-op when unchanged; first date kept; history says from → to · why', () => {
  const c = fresh(), it = M.newItem({ name: 'A', line: 'photos' }); c.items.push(it);
  eq(M.setStatus(c, it, 'todo'), false);
  ok(M.setStatus(c, it, 'stored', '2026-02-01', 'manual'));
  eq([it.status, it.dates.stored, it.history.pop().m], ['stored', '2026-02-01', 'To Do → Stored · manual']);
});
t('setStatus: a PE List going Discovered takes its barcodes with it, and says how many (notify, not toast)', () => {
  const c = fresh();
  const pe = M.newItem({ name: 'PE List', line: 'pe_list', status: 'stored', meta: { barcodes: ['001', '002'] } });
  const a = M.newItem({ name: 'Gun', line: 'physical', key: 'qtel:001', status: 'stored' });
  const b = M.newItem({ name: 'Bag', line: 'physical', key: 'qtel:002', status: 'discovered', dates: { discovered: '2025-12-01' } });
  c.items.push(pe, a, b);
  const said = [];
  M.setStatus(c, pe, 'discovered', '2026-03-03', 'manual', m => said.push(m));
  eq([a.status, a.dates.discovered, a.loc.portal, b.dates.discovered], ['discovered', '2026-03-03', true, '2025-12-01']);
  eq(said, ['1 property item marked Discovered via the PE List']);
  // no callback → still works, says nothing
  const c2 = fresh(); const pe2 = M.newItem({ line: 'pe_list', meta: { barcodes: ['9'] } }); const x = M.newItem({ key: 'qtel:9' }); c2.items.push(pe2, x);
  M.setStatus(c2, pe2, 'discovered'); eq(x.status, 'discovered');
});

// ==================================================================== applyImport (the pipeline after review)
t('Laserfiche never marks Discovered: an LF "Yes" is Stored until the DA Portal shows it', () => {
  const c = fresh();
  const r = imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'Yes'), lfRow(`${CASE} Docs_Other Witness map`, 'No')]));
  eq(r.nNew, 2);
  ok(c.items.every(i => i.status !== 'discovered'), 'nothing discovered from Laserfiche');
  eq(c.imports.length, 1); eq([c.imports[0].type, c.imports[0].added, c.imports[0].records], ['lf', 2, 2]);
});
t('DA Portal confirmation is what marks Discovered; proof points at the Portal import', () => {
  const c = fresh();
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'Yes')]));
  const r = imp(c, portal([`${SUPP}.pdf 12/07/2026`]));
  const found = supps(c);
  eq(found.length, 1, 'Portal row matched the Laserfiche item');
  const it = found[0];
  eq(it.status, 'discovered');
  eq(r.nNew, 0);
  const portalImp = c.imports.find(e => e.type === 'portal');
  eq(it.proof.map(p => p.imp), [portalImp.id]);
  ok(it.loc.lf && it.loc.portal);
  ok(c.officers.some(o => o.last === 'Doe'), 'officer from the RMS file name is on the roster');
});
t('statuses only move forward: a later Laserfiche "No" never undoes the Portal', () => {
  const c = fresh();
  imp(c, portal([`${SUPP}.pdf 12/07/2026`]));
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'No')]));
  eq(supps(c).map(i => i.status), ['discovered']);
});
t('imports never overwrite a status locked by hand', () => {
  const c = fresh();
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'No')]));
  const it = c.items[0]; it.locked.status = true;
  imp(c, portal([`${SUPP}.pdf 12/07/2026`]));
  ok(it.status !== 'discovered', 'locked status kept: ' + it.status);
});
t('skipLines / skipUpd (unticked in review) are honoured', () => {
  const c = fresh();
  const p = lf([lfRow(`${CASE} ${SUPP}`, 'Yes'), lfRow(`${CASE} Docs_Other Witness map`, 'No')]);
  const line = p.records.find(r => /map/i.test(r.name)).line;
  imp(c, p, { skipLines: { [line]: true } });
  eq(c.items.length, 1);
  const p2 = portal([`${SUPP}.pdf 12/07/2026`]);
  const d2 = D.diffImport(c, p2);
  M.applyImport(c, { p: p2, diff: d2, skipLines: {}, skipUpd: new Set([d2.changes[0].rec]), files: [] });
  eq(c.items[0].status, 'stored');
});
t('Evidence.com: shared to a DA → Discovered with Shared To kept; a deleted file → N/A', () => {
  const c = fresh();
  imp(c, D.parseEcom(ecomCsv([er('a', 'Cam 1', {}), er('b', 'Cam 2', { to: '' }), er('d', 'Cam 3', { status: 'Queued for Deletion', to: '' })].map(erow))));
  const s = c.items.map(i => [i.status, i.cls]);
  eq(s, [['discovered', 'disc'], ['stored', 'disc'], ['stored', 'na']]);
  ok(/Attorney/.test(c.items[0].meta.sharedTo || ''));
  eq(c.items[0].proof.length, 1);
});
t('Evidence.com parts "(1-2)" + "(3-4)" merge into one import; a gap or a missing first part is partial', () => {
  const mk = (fn, ids) => Object.assign(D.parseEcom(ecomCsv(ids.map(x => erow(er(x, 'T' + x, {}))))), { fileName: fn, srcFiles: [fn] });
  const out = M.mergeEcomParts([mk('export (1-2).csv', ['a', 'b']), mk('export (3-4).csv', ['c', 'a'])]);
  eq(out.length, 1); eq(out[0].records.length, 3); eq([out[0].partial, out[0].gap, out[0].srcFiles], [false, false, ['export (1-2).csv', 'export (3-4).csv']]);
  ok(/2 parts/.test(out[0].label));
  const gap = M.mergeEcomParts([mk('e (1-2).csv', ['a']), mk('e (5-6).csv', ['b'])]);
  eq([gap[0].gap, gap[0].partial], [true, true]);
  eq(M.mergeEcomParts([mk('e (3-4).csv', ['a'])])[0].partial, true);
  eq(M.mergeEcomParts([mk('e.csv', ['a'])])[0].partial, false);
});
t('Qtel PE List: tracked list item made Stored; uploaded → Discovered and its property follows', () => {
  const c = fresh();
  const p = Object.assign(D.parseQtelPages([qPage([['00078716', 'CURRENCY'], ['00078898', 'BAG']])]), { fileName: 'pe.pdf', caseNo: CASE, printed: '2026-03-01' });
  const said = [];
  const r = imp(c, p, { peUploaded: true, notify: m => said.push(m) });
  const list = c.items.find(i => i.line === 'pe_list');
  ok(list, 'PE List item'); eq([list.status, list.cls, list.loc.portal], ['discovered', 'disc', true]);
  eq(c.items.filter(i => String(i.key).startsWith('qtel:0')).map(i => i.status), ['discovered', 'discovered']);
  eq(c.checks.qtel, { date: TODAY });
  ok(r.nNew >= 3); eq(said.length, 1);
});
t('applyImport returns the import entry, with the kept source files', () => {
  const c = fresh();
  const files = [{ id: 'f1', name: 'lf.csv', sha: 'ab', path: ['Discovery Imports', 'x'] }];
  const r = imp(c, lf([lfRow(`${CASE} A`, 'Yes')]), { files });
  eq(r.entry.files, files); eq(c.imports[0], r.entry);
});

// ==================================================================== overrides / groups / checks
t('setOverride: auto deletes; check lines store booleans; dd lines keep typed text', () => {
  const c = fresh();
  M.setOverride(c, 'bwc', 'true'); eq(c.lineOverrides.bwc, { value: true, text: '' });
  M.setOverride(c, 'photos', 'Other (specify below)'); c.lineOverrides.photos.text = 'at the lab';
  M.setOverride(c, 'photos', 'Requested'); eq(c.lineOverrides.photos, { value: 'Requested', text: 'at the lab' });
  M.setOverride(c, 'bwc', 'auto'); eq(c.lineOverrides.bwc, undefined);
});
t('moveGroup locks the line and confirms the category; markChecked dates a check and keeps RMS highest in 0–999', () => {
  const c = fresh();
  const a = M.newItem({ name: 'a', line: 'witness_int', group: 'g1' }), b = M.newItem({ name: 'b', line: 'witness_int', group: 'g1' });
  c.items.push(a, b);
  M.moveGroup(c, 'g1', 'victim_int');
  eq([a.line, b.line, a.locked.line, a.catOk], ['victim_int', 'victim_int', true, true]);
  eq(M.groupList(c, 'g1').length, 2);
  M.markChecked(c, 'rms', '1500'); eq([c.checks.rms.date, c.checks.rms.highest], [TODAY, 999]);
  ok(Array.isArray(c.checks.rms.known), 'known supplements kept');
  M.markChecked(c, 'qtel'); eq(c.checks.qtel, { date: TODAY });
});

// ==================================================================== source files
t('source file names: safe characters, date + id prefix, max 110 for the name part', () => {
  eq(M.safeName('a/b:c*?.pdf'), 'a_b_c_.pdf');
  eq(M.safeName('trailing. . '), 'trailing');
  eq(M.safeName(''), 'file');
  eq(M.safeName('x'.repeat(200)).length, 110);
  eq(M.sourceFileName({ saved: '2026-12-18T10:11:12.000Z', id: 'abcdef', name: 'Portal: email.eml' }), '2026-12-18-10-11-12_abcd_Portal_ email.eml');
});
t('the same bytes imported twice keep one copy (by SHA-256)', () => {
  const c = fresh();
  const rec = Object.assign(M.sourceRecord({ name: 'a.csv', size: 10, sha: 'f00' }), { path: ['Discovery Imports', 'x'] });
  ok(rec.id && rec.saved);
  c.imports.push({ id: 'e1', type: 'lf', files: [rec] });
  eq(M.sourceBySha(c, 'f00'), rec); eq(M.sourceBySha(c, 'bad'), null); eq(M.sourceBySha(c, ''), null);
  eq(M.findSource(c, rec.id), rec); eq(M.allSources(c).length, 1);
});

// ==================================================================== VIPER: create / refresh
t('create: defendants from the checklist header plus case suspects (no duplicates); victims; supplements VIPER knows', () => {
  const c = fresh({ intake: IC.create({ defendants: 'hale, corey; Ruiz, Tom', agency: 'Typed PD' }) });
  eq(c.caseNo, CASE); eq(c.schema, 6);
  eq(c.defendants, ['hale, corey', 'Ruiz, Tom']);
  eq(c.victims, ['Brandt, Oliver']);
  eq(c.agency, 'Typed PD');
  eq(c.checks.rms.known, [4, 6], 'another case\'s report is not counted');
  eq(fresh().agency, 'Test PD', 'agency profile when the header is empty');
});
t('create: what was typed on the checklist is kept as manual lines; values the tracker shows anyway stay automatic', () => {
  let cl = IC.create({});
  cl = IC.setCheck(cl, 'witnessList', true);
  cl = IC.setStatus(cl, 'photos', 'in_file');
  cl = IC.setStatus(cl, 'call911', 'na');
  cl = IC.setStatus(cl, 'cadReport', 'other'); cl = IC.setDetail(cl, 'cadReport', 'dispatch has it');
  cl = IC.setNotes(cl, 'Call the DA first.');
  const c = fresh({ intake: cl });
  eq(c.lineOverrides.witness_list, { value: true, text: '' });
  eq(c.lineOverrides.photos, { value: 'In File', text: '' });
  eq(c.lineOverrides.call911, undefined, 'N/A on an empty line is what the form prints anyway');
  eq(c.lineOverrides.cad, { value: 'Other (specify below)', text: 'dispatch has it' });
  eq(c.daNotes, 'Call the DA first.');
});
t('refreshFromViper adds new people and supplements, never removes; false when nothing changed', () => {
  const c = fresh();
  eq(M.refreshFromViper(c, snapshot()), false);
  const s2 = snapshot({ suspects: [{ name: 'Hale, Corey' }, { name: 'Ruiz, Tom' }] });
  s2.moduleData.rmsImports.push({ reportNumber: CASE, reportType: 'Supplement', supplementNo: '007', narratives: [] });
  eq(M.refreshFromViper(c, s2), true);
  eq(c.defendants, ['Hale, Corey', 'Ruiz, Tom']); eq(c.checks.rms.known, [4, 6, 7]);
  eq(M.refreshFromViper(c, { moduleData: {} }), true, 'supplement list follows VIPER');
  eq(c.defendants, ['Hale, Corey', 'Ruiz, Tom'], 'people never removed');
});

// ==================================================================== VIPER: toIntake
t('toIntake: header from the tracker; a typed agency case number is kept; output is a clean VIPER checklist', () => {
  const c = fresh();
  c.assistAgency = 'County SO'; c.assistCaseNos = '26CR1';
  const prev = IC.setHeader(IC.create({ agencyCaseNumber: 'PD-26-777' }), 'agency', 'Old');
  const out = M.toIntake(c, prev);
  eq(out.header, { defendants: 'Hale, Corey', agency: 'Test PD', agencyCaseNumber: 'PD-26-777', assistingAgencies: 'County SO', caseNumbers: '26CR1' });
  eq(out.createdAt, prev.createdAt);
  eq(M.toIntake(c, null).header.agencyCaseNumber, CASE);
  eq(JSON.stringify(IC.normalize(out)), JSON.stringify(out), 'already normalized');
});
t('toIntake: empty lines print N/A; tracked items decide In File / Requested and the ticks', () => {
  const c = fresh();
  let out = M.toIntake(c, null);
  eq(out.statuses.photos, { status: 'na' }); eq(out.checks, {});
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'Yes')]));
  out = M.toIntake(c, out);
  eq(out.checks.reportsShared, undefined, 'a Stored report is not shared yet');
  imp(c, portal([`${SUPP}.pdf 12/07/2026`]));
  out = M.toIntake(c, out);
  eq(out.checks.reportsShared, true);
});
t('toIntake: notes = investigator notes + "Outstanding / to be provided as received"', () => {
  const c = fresh(); c.daNotes = 'Line one';
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'Yes')]));
  const notes = M.toIntake(c, null).notes.split('\n');
  eq(notes[0], 'Line one');
  ok(notes.includes('Outstanding / to be provided as received:'), notes.join('|'));
  ok(notes.some(n => /Supplement Incident .*\(Stored\)/.test(n)), notes.join('|'));
});
t('toIntake: updatedAt only moves when something changed', () => {
  const c = fresh();
  const a = M.toIntake(c, null); a.updatedAt = '2020-01-01T00:00:00.000Z';
  eq(M.toIntake(c, a).updatedAt, '2020-01-01T00:00:00.000Z');
  c.daNotes = 'new';
  ok(M.toIntake(c, a).updatedAt !== '2020-01-01T00:00:00.000Z');
});

// ==================================================================== VIPER: fromIntakeEdit
t('a tick that differs from the tracker becomes manual; ticking it back to what the tracker says returns to Auto', () => {
  const c = fresh();
  ok(M.fromIntakeEdit(c, { kind: 'check', id: 'bodyCamUploaded', value: true }));
  eq(c.lineOverrides.bwc, { value: true, text: '' });
  eq(M.lineState(c, 'bodyCamUploaded').manual, true);
  ok(M.fromIntakeEdit(c, { kind: 'check', id: 'bodyCamUploaded', value: false }));
  eq(c.lineOverrides.bwc, undefined);
  eq(M.fromIntakeEdit(c, { kind: 'check', id: 'nope', value: true }), false);
});
t('status: a different value is manual; the tracker\'s own value or "" is Auto; a typed detail survives', () => {
  const c = fresh();
  M.fromIntakeEdit(c, { kind: 'status', id: 'photos', value: 'requested' });
  eq(c.lineOverrides.photos, { value: 'Requested', text: '' });
  M.fromIntakeEdit(c, { kind: 'detail', id: 'photos', value: 'from the victim' });
  eq(c.lineOverrides.photos.text, 'from the victim');
  M.fromIntakeEdit(c, { kind: 'status', id: 'photos', value: 'na' });
  eq(c.lineOverrides.photos, { value: null, text: 'from the victim' }, 'back to Auto, detail kept');
  eq(M.toIntake(c, null).statuses.photos, { status: 'na', detail: 'from the victim' });
  M.fromIntakeEdit(c, { kind: 'detail', id: 'photos', value: '' });
  eq(c.lineOverrides.photos, undefined);
  M.fromIntakeEdit(c, { kind: 'detail', id: 'cadReport', value: 'x' });
  M.fromIntakeEdit(c, { kind: 'status', id: 'cadReport', value: '' });
  eq(c.lineOverrides.cad, { value: null, text: 'x' });
});
t('status edit after imports: In File on a fully discovered line is Auto; N/A there is manual', () => {
  const c = fresh();
  imp(c, D.parseEcom(ecomCsv([er('a', 'Scene photo 1', { ft: 'image', src: 'Axon Capture' })].map(erow))));
  const st = M.lineState(c, 'photos');
  if (st.disc) {
    eq(st.auto, 'In File');
    M.fromIntakeEdit(c, { kind: 'status', id: 'photos', value: 'in_file' }); eq(c.lineOverrides.photos, undefined);
    M.fromIntakeEdit(c, { kind: 'status', id: 'photos', value: 'na' }); eq(c.lineOverrides.photos.value, 'N/A');
  } else ok(false, 'expected the photo on the photos line, got ' + c.items.map(i => i.line).join(','));
});
t('header and notes edits reach the tracker; the agency case number stays on the checklist only', () => {
  const c = fresh();
  ok(M.fromIntakeEdit(c, { kind: 'header', id: 'defendants', value: ' Hale, Corey ;  Ruiz, Tom ; ' }));
  eq(c.defendants, ['Hale, Corey', 'Ruiz, Tom']);
  M.fromIntakeEdit(c, { kind: 'header', id: 'agency', value: 'A PD' });
  M.fromIntakeEdit(c, { kind: 'header', id: 'assistingAgencies', value: 'B SO' });
  M.fromIntakeEdit(c, { kind: 'header', id: 'caseNumbers', value: '26CR9' });
  eq([c.agency, c.assistAgency, c.assistCaseNos], ['A PD', 'B SO', '26CR9']);
  eq(M.fromIntakeEdit(c, { kind: 'header', id: 'agencyCaseNumber', value: 'X' }), false);
  eq(c.caseNo, CASE);
  ok(M.fromIntakeEdit(c, { kind: 'notes', value: 'my note' })); eq(c.daNotes, 'my note');
  eq(M.fromIntakeEdit(c, { kind: 'notes', value: 'my note' }), false);
});

// ==================================================================== summary
t('summary: counts for the Intake card strip', () => {
  const c = fresh();
  let s = M.summary(c);
  eq([s.items, s.outstanding, s.imports, s.sources, s.lastImport, s.manualLines], [0, 0, 0, 0, '', 0]);
  ok(s.rmsMissing > 0, 'VIPER knows .004 and .006; nothing on the Portal yet');
  ok(D.rmsSuppCheck(c).open.length === s.rmsMissing);
  imp(c, lf([lfRow(`${CASE} ${SUPP}`, 'Yes'), lfRow(`${CASE} Docs_Other Witness map`, 'No')]), { files: [{ id: 'f', name: 'a.csv', sha: 's' }] });
  M.fromIntakeEdit(c, { kind: 'check', id: 'witnessList', value: true });
  M.fromIntakeEdit(c, { kind: 'detail', id: 'photos', value: 'text only' });
  s = M.summary(c);
  eq([s.items, s.disc, s.discovered, s.outstanding, s.imports, s.sources, s.manualLines], [2, 2, 0, 2, 1, 1, 1]);
  ok(s.lastImport.startsWith(TODAY.slice(0, 4)));
  c.imports.push({ id: 'g', type: 'generate', date: '2099-01-01T00:00:00Z' });
  eq(M.summary(c).imports, 1, 'generating a form is not an import');
});

// ==================================================================== ground rules
t('dt-core.js and dt-viper-adapter.js are not edited by the model (no extra exports)', () => {
  ok(!('DTModel' in D)); ok(!('create' in V));
});

console.log(fails.join('\n'));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
