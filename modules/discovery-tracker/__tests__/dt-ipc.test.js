/* Discovery Tracker main-process side (dt-ipc.js). Run:  node modules/discovery-tracker/__tests__/dt-ipc.test.js
 *
 * Retained source files (exact bytes, SHA-256 of the plaintext, tamper check before every
 * open), Field Security refusal while locked, and filling the county .docx checklists.
 * Everything is written under a throwaway temp folder. All names and numbers are made up.
 */
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const D = require(path.join(__dirname, '..', 'dt-core.js'));
const M = require(path.join(__dirname, '..', 'dt-model.js'));
const X = require(path.join(__dirname, '..', 'dt-ipc.js'));
const AL = require(path.join(__dirname, '..', '..', 'audit-log.js'));

let pass = 0, fail = 0; const fails = [];
async function t(name, fn) { try { await fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${String(e.stack).split('\n').slice(0, 3).join('\n    ')}`); } }
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const CASE = '202500777';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dtipc-'));
const CASES = path.join(ROOT, 'cases');
const TEMP = path.join(ROOT, 'temp');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(OUT, { recursive: true });
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

// A stand-in for Field Security: "VIPENC" + every byte flipped.
const SEC = { enabled: false, unlocked: true };
const MAGIC = Buffer.from('VIPENC');
const enc = b => Buffer.concat([MAGIC, Buffer.from(b.map(x => x ^ 0xff))]);
const isEnc = b => b.length >= 6 && b.subarray(0, 6).equals(MAGIC);
const dec = b => Buffer.from(b.subarray(6).map(x => x ^ 0xff));
function writeCaseFile(cn, sub, name, buf) {
  const dir = path.join(CASES, cn, sub); fs.mkdirSync(dir, { recursive: true });
  const bytes = SEC.enabled && SEC.unlocked ? enc(buf) : buf;
  const ext = path.extname(name), stem = name.slice(0, name.length - ext.length);
  let fn = name;
  for (let n = 1; ; n++) {
    try { fs.writeFileSync(path.join(dir, fn), bytes, { flag: 'wx' }); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; fn = `${stem} (${n})${ext}`; }
  }
  return { fileName: fn, size: buf.length };
}
function readCaseFile(cn, sub, name) {
  const raw = fs.readFileSync(path.join(CASES, cn, sub, name));
  if (isEnc(raw)) { if (!SEC.unlocked) throw new Error('File is encrypted; unlock Field Security to view.'); return dec(raw); }
  return raw;
}
const audits = [], opened = [], shown = [], mailed = [];
let dialogAnswer = null;
const handlers = {};
const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
const api = X.registerDiscoveryTrackerIpc(ipcMain, {
  safeCaseNumber: s => (typeof s === 'string' && s.trim() && !/[\\/]|\.\./.test(s) ? s.trim() : null),
  casesDir: () => CASES, writeCaseFile, readCaseFile,
  locked: () => SEC.enabled && !SEC.unlocked,
  shell: { openPath: async p => { opened.push(p); return ''; }, showItemInFolder: p => shown.push(p), openExternal: async u => { mailed.push(u); } },
  dialog: {
    showSaveDialog: async () => dialogAnswer || { canceled: true },
    showOpenDialog: async () => dialogAnswer || { canceled: true },
  },
  getWindow: () => null, restoreFocus: () => {}, defaultDir: () => OUT, tempDir: TEMP,
  audit: (ev, data) => audits.push({ ev, data }),
});
const call = r => handlers['discovery-tracker'](null, r);

const CSV = Buffer.from('"Evidence ID","ID","Title"\n"AB-1","' + CASE + '","Body camera Doe"\n', 'utf8');
const rec = (o) => Object.assign({ id: 'abcd1234', name: 'Evidence export.csv', saved: '2026-12-18T10:11:12.000Z' }, o);

(async () => {
  await t('registers one channel; every audit event it writes exists in EVENT_TYPES', async () => {
    eq(Object.keys(handlers), ['discovery-tracker']);
    const src = fs.readFileSync(path.join(__dirname, '..', 'dt-ipc.js'), 'utf8');
    const used = [...new Set((src.match(/audit\('([A-Z_]+)'/g) || []).map(s => s.slice(7, -1)))];
    ok(used.length >= 4, 'audit calls found');
    used.forEach(ev => ok(AL.EVENT_TYPES && AL.EVENT_TYPES[ev], 'missing EVENT_TYPES.' + ev));
    ['DISCOVERY_TRACKER_CREATED', 'DISCOVERY_TRACKER_IMPORTED', 'DISCOVERY_TRACKER_ITEM_UPDATED'].forEach(ev => ok(AL.EVENT_TYPES[ev], 'renderer event ' + ev));
  });

  await t('unknown op / junk request → a sentence, never a throw', async () => {
    const a = await call({ op: 'rm' }); eq(a.success, false); ok(/Unknown Discovery Tracker request/.test(a.error));
    const b = await call(null); eq(b.success, false);
    const c = await call({ op: 'toString' }); eq(c.success, false);
  });

  let saved;
  await t('saveSource keeps the exact bytes under Discovery Imports with the plaintext SHA-256', async () => {
    const r = await call({ op: 'saveSource', caseNumber: CASE, rec: rec(), dataBase64: CSV.toString('base64') });
    ok(r.success, r.error);
    eq(r.sha, sha(CSV)); eq(r.size, CSV.length);
    eq(r.fileName, M.sourceFileName(rec()), 'name comes from DTModel.sourceFileName');
    eq(r.path, ['Discovery Imports', r.fileName]);
    ok(fs.readFileSync(path.join(CASES, CASE, 'Discovery Imports', r.fileName)).equals(CSV), 'bytes identical');
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_SOURCE_SAVED'); eq(a.data.sha256, sha(CSV)); eq(a.data.case_number, CASE);
    saved = r;
  });

  await t('saveSource never overwrites: same name again gets " (1)"', async () => {
    const r = await call({ op: 'saveSource', caseNumber: CASE, rec: rec(), dataBase64: CSV.toString('base64') });
    ok(r.success); ok(/ \(1\)\.csv$/.test(r.fileName), r.fileName);
    ok(fs.readFileSync(path.join(CASES, CASE, 'Discovery Imports', saved.fileName)).equals(CSV), 'first copy intact');
  });

  await t('saveSource refuses: no case, path-y case number, empty file, SHA mismatch, hostile name is sanitised', async () => {
    eq((await call({ op: 'saveSource', caseNumber: '', rec: rec(), dataBase64: CSV.toString('base64') })).error, 'Open a case first');
    eq((await call({ op: 'saveSource', caseNumber: '../x', rec: rec(), dataBase64: CSV.toString('base64') })).error, 'Open a case first');
    ok(/no file/.test((await call({ op: 'saveSource', caseNumber: CASE, rec: rec(), dataBase64: '' })).error));
    ok(/changed while/.test((await call({ op: 'saveSource', caseNumber: CASE, rec: rec({ sha: 'ab'.repeat(32) }), dataBase64: CSV.toString('base64') })).error));
    const r = await call({ op: 'saveSource', caseNumber: CASE, rec: rec({ name: '..\\..\\evil:name?.csv' }), dataBase64: CSV.toString('base64') });
    ok(r.success, r.error); ok(!/[\\/:?]/.test(r.fileName), r.fileName);
    ok(fs.existsSync(path.join(CASES, CASE, 'Discovery Imports', r.fileName)), 'stayed inside Discovery Imports');
  });

  await t('readSource returns the bytes when the SHA matches', async () => {
    const r = await call({ op: 'readSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha });
    ok(r.success, r.error); ok(Buffer.from(r.dataBase64, 'base64').equals(CSV)); eq(r.sha, saved.sha);
  });

  await t('readSource: unknown / traversal names refused; missing file named honestly', async () => {
    ok(/Unknown imported file/.test((await call({ op: 'readSource', caseNumber: CASE, fileName: '..\\electron-main.js' })).error));
    ok(/Unknown imported file/.test((await call({ op: 'readSource', caseNumber: CASE, fileName: 'a/b.csv' })).error));
    ok(/no longer in the case folder/.test((await call({ op: 'readSource', caseNumber: CASE, fileName: 'gone.csv', sha: saved.sha })).error));
  });

  await t('a saved copy that was edited after import is refused everywhere (tamper check)', async () => {
    const p = path.join(CASES, CASE, 'Discovery Imports', saved.fileName);
    const orig = fs.readFileSync(p);
    fs.writeFileSync(p, Buffer.concat([orig, Buffer.from('"ZZ-9","x","added later"\n')]));
    try {
      const r = await call({ op: 'readSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha });
      eq(r.success, false); ok(r.tampered); ok(/changed since it was imported/.test(r.error)); ok(r.sha && r.sha !== saved.sha);
      const n = opened.length;
      const o = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha, action: 'open' });
      eq(o.success, false); ok(o.tampered); eq(opened.length, n, 'nothing opened');
      dialogAnswer = { canceled: false, filePath: path.join(OUT, 'copy.csv') };
      const s = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha, action: 'saveAs' });
      eq(s.success, false); ok(!fs.existsSync(path.join(OUT, 'copy.csv')), 'nothing exported');
    } finally { fs.writeFileSync(p, orig); dialogAnswer = null; }
  });

  await t('openSource open → a temp copy (never the case file), audited', async () => {
    const r = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha, name: 'Evidence export.csv', action: 'open' });
    ok(r.success, r.error);
    const p = opened[opened.length - 1];
    ok(p.startsWith(TEMP), 'opened from temp'); ok(/Evidence export\.csv$/.test(p), 'shows the original name');
    ok(fs.readFileSync(p).equals(CSV));
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_SOURCE_OPENED'); eq(a.data.sha256, saved.sha);
  });

  await t('openSource show → the case folder file; saveAs → plaintext where picked; cancel writes nothing', async () => {
    const r = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, action: 'show' });
    ok(r.success && r.shown); eq(shown.pop(), path.join(CASES, CASE, 'Discovery Imports', saved.fileName));
    const c = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha, action: 'saveAs' });
    ok(c.success && c.canceled);
    dialogAnswer = { canceled: false, filePath: path.join(OUT, 'copy.csv') };
    const s = await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, sha: saved.sha, action: 'saveAs' });
    dialogAnswer = null;
    ok(s.success, s.error); ok(fs.readFileSync(path.join(OUT, 'copy.csv')).equals(CSV));
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_SOURCE_EXPORTED'); eq(a.data.exported_as, 'copy.csv');
    ok(/Unknown action/.test((await call({ op: 'openSource', caseNumber: CASE, fileName: saved.fileName, action: 'delete' })).error));
  });

  let encSaved;
  await t('Field Security on: stored encrypted, SHA is of the plaintext, read back decrypted', async () => {
    SEC.enabled = true; SEC.unlocked = true;
    const r = await call({ op: 'saveSource', caseNumber: CASE, rec: rec({ id: 'ffff0000', name: 'PE List.pdf' }), dataBase64: CSV.toString('base64') });
    ok(r.success, r.error); eq(r.sha, sha(CSV));
    const raw = fs.readFileSync(path.join(CASES, CASE, 'Discovery Imports', r.fileName));
    ok(isEnc(raw) && !raw.equals(CSV), 'encrypted on disk');
    const b = await call({ op: 'readSource', caseNumber: CASE, fileName: r.fileName, sha: r.sha });
    ok(b.success, b.error); ok(Buffer.from(b.dataBase64, 'base64').equals(CSV));
    encSaved = r;
  });

  await t('Field Security locked: save / read / open / generate refused with a sentence; show still works', async () => {
    SEC.unlocked = false;
    try {
      const n = fs.readdirSync(path.join(CASES, CASE, 'Discovery Imports')).length;
      ok(/Unlock Field Security/.test((await call({ op: 'saveSource', caseNumber: CASE, rec: rec({ id: 'eeee' }), dataBase64: CSV.toString('base64') })).error));
      eq(fs.readdirSync(path.join(CASES, CASE, 'Discovery Imports')).length, n, 'nothing written in plaintext');
      ok(/Unlock Field Security/.test((await call({ op: 'readSource', caseNumber: CASE, fileName: encSaved.fileName, sha: encSaved.sha })).error));
      ok(/Unlock Field Security/.test((await call({ op: 'openSource', caseNumber: CASE, fileName: encSaved.fileName, sha: encSaved.sha, action: 'open' })).error));
      ok(/Unlock Field Security/.test((await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [{ form: 'I', fileName: 'x.docx', fill: {} }] })).error));
      ok((await call({ op: 'openSource', caseNumber: CASE, fileName: encSaved.fileName, action: 'show' })).shown);
    } finally { SEC.unlocked = true; SEC.enabled = false; }
  });

  // ---- the county checklists
  const tplI = fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', X.TEMPLATES.I));
  const tplF = fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', X.TEMPLATES.F));
  const docXml = b => new AdmZip(b).getEntry('word/document.xml').getData().toString('utf8');
  const L0 = Object.values(D.LINES).find(L => D.isFormLine(L) && L.forms.includes('I'));
  const ids = [L0.id];
  const v0 = L0.type === 'check' ? true : D.DD_VALUES[1];

  await t('both shipped templates are recognised (≥10 lines mapped)', async () => {
    const a = X.fillDocx(tplI, {}), b = X.fillDocx(tplF, {});
    ok(a.mapped >= 10, 'Intake mapped ' + a.mapped); ok(b.mapped >= 10, 'FCU mapped ' + b.mapped);
  });

  await t('fillDocx == dt-core fillChecklistXml on the same inputs (header, values, notes)', async () => {
    const fill = { values: { [ids[0]]: v0 }, notes: ['Outstanding: body camera (Doe)'], header: { defendants: 'ROE, RICHARD', agency: 'Test PD', caseNo: CASE, assist: '', assistNos: '' } };
    const out = X.fillDocx(tplI, fill);
    const want = D.fillChecklistXml(docXml(tplI), fill).xml;
    eq(docXml(out.bytes) === want, true, 'document.xml identical to the core result');
    ok(docXml(out.bytes).includes('ROE, RICHARD') && docXml(out.bytes).includes(CASE), 'header filled');
    ok(docXml(out.bytes).includes('Outstanding: body camera (Doe)'), 'notes filled');
    ok(new AdmZip(out.bytes).getEntries().length === new AdmZip(tplI).getEntries().length, 'every other part kept');
  });

  await t('generate → Forms folder, safe names, SHA of the bytes written, audited', async () => {
    const r = await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [
      { form: 'I', fileName: `${CASE} DOCS_OTHER Discovery Checklist Intake.docx`, fill: { header: { caseNo: CASE } } },
      { form: 'F', fileName: `${CASE} DOCS_OTHER Discovery Checklist FCU - a/b:c.docx`, fill: { header: { caseNo: CASE } } },
    ] });
    ok(r.success, r.error); eq(r.files.length, 2);
    eq(r.files[0].fileName, `${CASE} DOCS_OTHER Discovery Checklist Intake.docx`);
    ok(!/[\\/:]/.test(r.files[1].fileName), r.files[1].fileName);
    r.files.forEach(f => eq(sha(fs.readFileSync(path.join(CASES, CASE, 'Forms', f.fileName))), f.sha));
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_GENERATED'); eq(a.data.destination, 'case'); eq(a.data.files.length, 2);
    const again = await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [{ form: 'I', fileName: `${CASE} DOCS_OTHER Discovery Checklist Intake.docx`, fill: {} }] });
    ok(/ \(1\)\.docx$/.test(again.files[0].fileName), 'second copy never overwrites');
    audits.pop();
  });

  await t('generate folder (pick, no-clobber), cancel, open (temp, unaudited), bad input', async () => {
    const c = await call({ op: 'generate', caseNumber: CASE, mode: 'folder', docs: [{ form: 'I', fileName: 'x.docx', fill: {} }] });
    ok(c.success && c.canceled);
    dialogAnswer = { canceled: false, filePaths: [OUT] };
    fs.writeFileSync(path.join(OUT, 'Mine.docx'), 'officer file');
    const f = await call({ op: 'generate', caseNumber: CASE, mode: 'folder', docs: [{ form: 'F', fileName: 'Mine.docx', fill: {} }] });
    dialogAnswer = null;
    ok(f.success, f.error); eq(f.files[0].fileName, 'Mine (1).docx'); eq(fs.readFileSync(path.join(OUT, 'Mine.docx'), 'utf8'), 'officer file');
    eq(audits.pop().data.destination, 'export');
    const n = audits.length;
    const o = await call({ op: 'generate', caseNumber: CASE, mode: 'open', docs: [{ form: 'I', fileName: 'Look.docx', fill: {} }] });
    ok(o.success, o.error); ok(opened[opened.length - 1].startsWith(TEMP)); eq(audits.length, n, 'a look is not an export');
    ok(/Unknown checklist form/.test((await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [{ form: 'Z' }] })).error));
    ok(/at least one/.test((await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [] })).error));
    ok(/Unknown save option/.test((await call({ op: 'generate', caseNumber: CASE, mode: 'email', docs: [{ form: 'I' }] })).error));
    eq((await call({ op: 'generate', caseNumber: '', mode: 'case', docs: [{ form: 'I' }] })).error, 'Open a case first');
  });

  await t('openForm opens a generated .docx or .pdf from Forms as a temp copy; other names refused', async () => {
    const r = await call({ op: 'openForm', caseNumber: CASE, fileName: `${CASE} DOCS_OTHER Discovery Checklist Intake.docx` });
    ok(r.success, r.error); ok(opened[opened.length - 1].startsWith(TEMP));
    ok(/Unknown checklist file/.test((await call({ op: 'openForm', caseNumber: CASE, fileName: 'x.txt' })).error));
    ok(/Unknown checklist file/.test((await call({ op: 'openForm', caseNumber: CASE, fileName: '../x.pdf' })).error));
    ok(/no longer/.test((await call({ op: 'openForm', caseNumber: CASE, fileName: 'gone.docx' })).error));
    ok(/no longer/.test((await call({ op: 'openForm', caseNumber: CASE, fileName: 'gone.pdf' })).error));
  });

  // ---- the Jeffco Misdemeanor Intake Form (fillable PDF, v1.1.0)
  const { PDFDocument } = require('pdf-lib');
  const tplJ = fs.readFileSync(path.join(__dirname, '..', 'assets', 'forms', X.TEMPLATES.J));
  const jc = { caseNo: CASE };
  const jme = { officer: 'Officer Test #123', phone: '555-0100', email: 'officer@example.gov', supName: 'Sgt. Sample', supEmail: 'sgt@example.gov' };
  const longCharge = '18-3-203(1)(b) Assault in the Second Degree - Intent to Cause Bodily Injury With a Deadly Weapon, Victim Over 70 (F4, DV, crime of violence, at-risk adult sentence enhancer)';
  const jcharges = ['18-3-208 Reckless Endangerment (M2, DV)', longCharge, 'Smart “quotes” and – dash ’ Ω', '', '', '', '', ''];
  const daSize = f => { const m = /([\d.]+)\s+Tf/.exec(f.acroField.getDefaultAppearance() || ''); return m ? +m[1] : NaN; };

  await t('Jeffco template: every field the core names exists (text, radio Group1 YES/NO, two checkboxes)', async () => {
    const form = (await PDFDocument.load(tplJ)).getForm();
    Object.values(D.JEFFCO_FIELDS).concat([1, 2, 3, 4, 5, 6, 7, 8].map(i => `Charge ${i}`)).forEach(n => ok(form.getTextField(n), n));
    eq(form.getRadioGroup('Group1').getOptions(), ['YES', 'NO']);
    ok(form.getCheckBox('phone above 1') && form.getCheckBox('email above 1'));
  });

  await t('fillJeffcoPdf: values written, sized to fit (4–12 pt), WinAnsi-safe, contact boxes, still fillable', async () => {
    const values = M.jeffcoValues(jc, 'ROE, RICHARD', jme, jcharges);
    const r = await X.fillJeffcoPdf(tplJ, values, { yes: true, phone: false, email: true });
    eq(r.unmapped, []);
    const doc = await PDFDocument.load(r.bytes), form = doc.getForm();
    eq(form.getFields().length, (await PDFDocument.load(tplJ)).getForm().getFields().length, 'not flattened');
    eq(form.getTextField('Agency Case Number').getText(), CASE);
    eq(form.getTextField('Defendant Name').getText(), 'ROE, RICHARD');
    eq(form.getTextField('Detective').getText(), 'Officer Test #123');
    eq(form.getTextField('Charge 1').getText(), '18-3-208 Reckless Endangerment (M2, DV)');
    eq(form.getTextField('Charge 3').getText(), 'Smart "quotes" and - dash \' ?');
    eq(form.getTextField('Charge 4').getText() || '', '');
    const s1 = daSize(form.getTextField('Charge 1')), s2 = daSize(form.getTextField('Charge 2'));
    ok(s1 === 12, 'short charge at 12 pt: ' + s1); ok(s2 < 12 && s2 >= 4, 'long charge shrunk: ' + s2);
    ok(daSize(form.getTextField('Supervisor Email')) <= 12);
    eq(form.getRadioGroup('Group1').getSelected(), 'YES');
    eq(form.getCheckBox('phone above 1').isChecked(), false); eq(form.getCheckBox('email above 1').isChecked(), true);
    const no = await PDFDocument.load((await X.fillJeffcoPdf(tplJ, values, { yes: false, phone: true, email: true })).bytes);
    eq(no.getForm().getRadioGroup('Group1').getSelected(), 'NO');
    eq(no.getForm().getCheckBox('phone above 1').isChecked(), false, 'No → neither box'); eq(no.getForm().getCheckBox('email above 1').isChecked(), false);
    const bad = await X.fillJeffcoPdf(tplJ, { 'Not A Field': 'x', 'Detective': 'y' }, {});
    eq(bad.unmapped, ['Not A Field']);
  });

  await t('generate J → Forms .pdf (one per defendant), SHA of the bytes written, audited; open is a temp copy', async () => {
    const docs = ['ROE, RICHARD', 'DOE, JANE'].map(d => ({ form: 'J', fileName: M.jeffcoFileName(jc, d, true), pdf: { values: M.jeffcoValues(jc, d, jme, jcharges), contact: { yes: true, email: true } } }));
    const r = await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs });
    ok(r.success, r.error); eq(r.files.length, 2);
    eq(r.files.map(f => f.fileName), [`${CASE} DOCS_OTHER Jeffco Misdemeanor Intake Form - ROE.pdf`, `${CASE} DOCS_OTHER Jeffco Misdemeanor Intake Form - DOE.pdf`]);
    for (const f of r.files) {
      const b = fs.readFileSync(path.join(CASES, CASE, 'Forms', f.fileName));
      eq(sha(b), f.sha); eq(b.subarray(0, 5).toString(), '%PDF-');
    }
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_GENERATED'); eq(a.data.files.length, 2);
    const o = await call({ op: 'openForm', caseNumber: CASE, fileName: r.files[0].fileName });
    ok(o.success, o.error); ok(opened[opened.length - 1].startsWith(TEMP));
    const n = audits.length;
    const t2 = await call({ op: 'generate', caseNumber: CASE, mode: 'open', docs: [{ form: 'J', fileName: 'Look', pdf: {} }] });
    ok(t2.success, t2.error); eq(t2.files[0].fileName, 'Look.pdf'); eq(audits.length, n, 'a look is not an export');
  });

  // ---- the witness list (SPEC §11; made from scratch, no template)
  const WROWS = [
    { role: 'Victim', name: 'Brandt, Oliver', dob: '2012-03-04', age: 14, juvenile: true, address: '1 Example Way, Testville', phone: '555-0101', guardian: 'Brandt, Pat' },
    { role: 'Witness', name: 'Smart “quote” Ω Person', dob: '', age: null, juvenile: false, address: 'A very long address line that will need wrapping across more than one line in its column 12345', phone: '', guardian: '' },
    { role: 'Officer', name: 'Ann Sample', dob: '', age: null, juvenile: false, address: '', phone: '', guardian: '', badge: '123' },
  ];
  await t('buildWitnessPdf: a PDF with every row, WinAnsi-safe, pages numbered; nobody → refused', async () => {
    const r = await X.buildWitnessPdf({ caseNo: CASE, courtCaseNo: '26CR0001', defendants: 'ROE, RICHARD', prepared: 'Dec 19, 2026', rows: WROWS });
    eq(r.mapped, 3); eq(r.bytes.subarray(0, 5).toString(), '%PDF-');
    const doc = await PDFDocument.load(r.bytes);
    eq(doc.getPageCount(), 1); ok(/Witness list/.test(doc.getTitle()));
    const many = await X.buildWitnessPdf({ caseNo: CASE, rows: Array.from({ length: 120 }, (_, i) => ({ role: 'Witness', name: 'Person ' + i })) });
    ok((await PDFDocument.load(many.bytes)).getPageCount() > 1, 'long lists run onto more pages');
    let threw = false; try { await X.buildWitnessPdf({ caseNo: CASE, rows: [] }); } catch (e) { threw = /nobody/.test(e.message); }
    ok(threw);
  });
  await t('generate W → Forms .pdf, SHA of the bytes written, audited; an empty list is an error', async () => {
    const r = await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [{ form: 'W', fileName: `${CASE} Witness List.pdf`, list: { caseNo: CASE, rows: WROWS } }] });
    ok(r.success, r.error); eq(r.files.map(f => f.fileName), [`${CASE} Witness List.pdf`]);
    const b = fs.readFileSync(path.join(CASES, CASE, 'Forms', r.files[0].fileName));
    eq(sha(b), r.files[0].sha);
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_GENERATED'); eq(a.data.files[0].file, `${CASE} Witness List.pdf`);
    const e = await call({ op: 'generate', caseNumber: CASE, mode: 'case', docs: [{ form: 'W', fileName: 'x', list: { rows: [] } }] });
    ok(!e.success && /witness list/.test(e.error), e.error);
  });

  await t('openMail: only mailto: drafts reach the mail program; nothing else opens', async () => {
    const url = D.mailtoUrl({ to: 'a@example.gov; b@example.gov', subject: CASE, body: 'Line 1\nLine 2' });
    const r = await call({ op: 'openMail', caseNumber: CASE, kind: 'dispatch', url });
    ok(r.success && r.opened, r.error); eq(mailed[mailed.length - 1], url);
    const a = audits.pop(); eq(a.ev, 'DISCOVERY_TRACKER_EMAIL_OPENED'); eq(a.data.case_number, CASE); eq(a.data.kind, 'dispatch'); eq(a.data.to, 'a@example.gov;b@example.gov');
    ok(!JSON.stringify(a.data).includes('Line 1'), 'the draft text is not logged');
    const n = mailed.length, na = audits.length;
    for (const bad of ['https://example.gov', 'file:///C:/x', 'javascript:alert(1)', 'mailto:a@example.gov\nx', 42, null, 'mailto:' + 'x'.repeat(40000)]) {
      ok(/not an email draft/.test((await call({ op: 'openMail', url: bad })).error), String(bad).slice(0, 30));
    }
    eq(mailed.length, n, 'nothing else opened'); eq(audits.length, na, 'refused drafts are not logged');
  });

  await t('winAnsiText / formName', async () => {
    eq(X.winAnsiText('a\u2019b\u201Cc\u201D\u2014d\u2026\u00A0é\u03A9', new Set([...'abcd\'"-. é'].map(c => c.codePointAt(0)))), 'a\'b"c"-d... é?');
    eq(X.formName('a:b', '.pdf', 'F'), 'a_b.pdf'); eq(X.formName('', '.pdf', 'F'), 'F.pdf'); eq(X.formName('x.PDF', '.pdf', 'F'), 'x.pdf');
  });

  await t('docxName / cleanFileName', async () => {
    eq(X.docxName('a:b?.docx'), 'a_b_.docx'); eq(X.docxName(''), 'Discovery Checklist.docx'); eq(X.docxName('x'), 'x.docx');
    eq(X.cleanFileName('..'), null); eq(X.cleanFileName('a\\b'), null); eq(X.cleanFileName('ok.csv'), 'ok.csv'); eq(X.cleanFileName('ok.csv', '.docx'), null);
  });

  await t('wired: electron-main registers it with the case-media read/write + lock; preload exposes it', async () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'electron-main.js'), 'utf8');
    const i = main.indexOf("require('./modules/discovery-tracker/dt-ipc.js').registerDiscoveryTrackerIpc(ipcMain, {");
    ok(i > 0, 'registered');
    const blk = main.slice(i, main.indexOf('});', i));
    ['_writeCaseMediaFile', '_readCaseMediaFile', 'caseForms.locked()', 'viper-view-discovery', 'AUDIT_EVENTS[ev]'].forEach(s => ok(blk.includes(s), s));
    const pre = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'preload.js'), 'utf8');
    ok(pre.includes("discoveryTracker: (req) => ipcRenderer.invoke('discovery-tracker', req)"), 'preload');
  });

  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) { /* temp */ }
  fails.forEach(f => console.log(f));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
