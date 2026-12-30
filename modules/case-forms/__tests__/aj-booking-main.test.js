'use strict';
// Tests for modules/case-forms/aj-booking-main.js. Every PDF is generated here (SYNTHETIC);
// no agency template is read or stored by the suite.
// Run: node modules/case-forms/__tests__/aj-booking-main.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const AJ = require('../aj-booking-main.js');
const PF = require('../pdf-form.js');
const FS_ = require('../form-store.js');

let pass = 0, fail = 0;
function ok(c, label) { if (c) pass++; else { fail++; console.error('FAIL:', label); } }
function eq(a, b, label) {
  const A = JSON.stringify(a), E = JSON.stringify(b);
  ok(A === E, label + ' — got ' + A + ', want ' + E);
}
async function rejects(p, re, label) {
  try { await p; ok(false, label + ' — did not throw'); } catch (e) { ok(re.test(e.message), label + ' — wrong error: ' + e.message); }
}

// Nine synthetic pages with the key fields in the places REQUIRED_FIELDS expects,
// generic split candidates, a linked semantic field, printed captions and the
// fixed sentence on page 5 (plus a caption that must survive).
async function makePacket(opts) {
  const o = Object.assign({ pages: 9, omit: [], fixed: true }, opts || {});
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = [];
  for (let i = 0; i < o.pages; i++) pages.push(doc.addPage([612, 792]));
  const form = doc.getForm();
  const existing = (name, get) => { try { return get(name); } catch (_) { return null; } };
  const place = (name, pi, x, y, w, h) => {
    const f = existing(name, n => form.getTextField(n)) || form.createTextField(name);
    f.addToPage(pages[pi], { x, y, width: w, height: h, font });
    return f;
  };
  const box = (name, pi, x, y) => {
    const f = existing(name, n => form.getCheckBox(n)) || form.createCheckBox(name);
    f.addToPage(pages[pi], { x, y, width: 12, height: 12 });
    return f;
  };
  const req = [['case_dr_number', 0, 300, 600, 120, 14], ['suspect_last_name', 0, 300, 560, 120, 14],
    ['victim_name', 1, 300, 600, 120, 14], ['p2_details_of_arrest_1', 2, 44, 480, 300, 30],
    ['p5_email_1', 5, 300, 216, 180, 14]];
  for (const [name, pi, x, y, w, h] of req) if (!o.omit.includes(name)) place(name, pi, x, y, w, h);
  if (!o.omit.includes('case_charge6_felony')) box('case_charge6_felony', 0, 50, 300);
  if (!o.omit.includes('p4_check_box104_1') && o.pages >= 5) box('p4_check_box104_1', 4, 300, 300);
  // Linked on purpose (semantic name, two pages).
  if (o.pages >= 3) place('suspect_last_name', 2, 300, 500, 120, 14);
  // Generic, unrelated boxes sharing one name.
  box('Check Box1', 0, 50, 260);
  box('Check Box1', 2, 50, 260);
  if (o.pages >= 6) box('Check Box1', 5, 50, 260);
  // Generic text sharing one name.
  place('Text3', 0, 200, 200, 120, 14);
  if (o.pages >= 3) place('Text3', 2, 200, 200, 120, 14);
  // A generic radio group must keep its mutually exclusive options.
  const radio = form.createRadioGroup('Group3');
  radio.addOptionToPage('Yes', pages[0], { x: 400, y: 100, width: 12, height: 12 });
  radio.addOptionToPage('No', pages[0], { x: 450, y: 100, width: 12, height: 12 });
  // Captions.
  const p1 = pages[0];
  p1.drawText('Felony', { x: 70, y: 262, size: 9, font });
  p1.drawText('Last Name:', { x: 120, y: 202, size: 9, font });
  // Sample value that the template must not keep.
  if (!o.omit.includes('case_dr_number')) form.getTextField('case_dr_number').setText('SAMPLE');
  if (o.fixed && o.pages >= 5) {
    pages[4].drawText('The victim is a neighborhood association.', { x: 50, y: 500, size: 10, font });
    pages[4].drawText('Victim name:', { x: 50, y: 520, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

const mupdf = () => import('mupdf');
async function pageHits(bytes, pageIdx, needle) {
  const m = await mupdf();
  const d = m.Document.openDocument(bytes, 'application/pdf').asPDF();
  return d.loadPage(pageIdx).search(needle, 5).length;
}

async function inspectBytes(bytes) { return PF.inspect(bytes); }

async function run() {
  // 1. Repair: fixed sentence gone from page 5, other page-5 text kept.
  const packet = await makePacket();
  const t = await AJ.prepareTemplate(packet);
  eq(t.pageCount, 9, 'repair keeps 9 pages');
  eq(t.fixedTextRemoved, 1, 'fixed sentence found once');
  eq(await pageHits(t.bytes, 4, 'neighborhood association'), 0, 'fixed sentence removed from page 5 content');
  ok(await pageHits(t.bytes, 4, 'Victim name') >= 1, 'other page-5 text is kept');

  // 2. Splitting: generic names become one independent field per widget; semantic links stay.
  const meta = t.meta;
  const radioInfo = (await PF.inspect(t.bytes)).fields.find(f => f.name === 'Group3');
  ok(radioInfo && radioInfo.type === 'radio' && radioInfo.options.length === 2, 'generic radio remains mutually exclusive');
  const splitNames = Object.keys(meta).filter(n => meta[n].originalName === 'Check Box1');
  eq(splitNames.sort(), ['Check Box1#p1.1', 'Check Box1#p3.1', 'Check Box1#p6.1'], 'Check Box1 split per page');
  eq(meta['Check Box1#p3.1'].page, 3, 'split field reports its page');
  eq(Object.keys(meta).filter(n => meta[n].originalName === 'Text3').length, 2, 'Text3 split per page');
  const info = await inspectBytes(t.bytes);
  ok(!info.fields.some(f => f.name === 'Check Box1' || f.name === 'Text3'), 'no shared generic name left in the template');
  const linked = info.fields.find(f => f.name === 'suspect_last_name');
  eq(linked && linked.widgets.length, 2, 'semantic linked field keeps both widgets');

  // 3. Independent checkbox: checking one split box leaves the others off.
  const filled = await PF.fill(t.bytes, { 'Check Box1#p1.1': true }, { flatten: false });
  const after = await inspectBytes(filled.bytes);
  const val = n => { const f = after.fields.find(x => x.name === n); return f ? f.value : undefined; };
  eq(val('Check Box1#p1.1'), true, 'checked split box is checked');
  eq(val('Check Box1#p3.1'), undefined, 'other split box on page 3 stays off');
  eq(val('Check Box1#p6.1'), undefined, 'other split box on page 6 stays off');

  // 4. Blank: sample value cleared.
  eq(info.fields.find(f => f.name === 'case_dr_number').value, undefined, 'sample text value cleared');
  eq(info.fields.filter(f => f.value !== undefined).length, 0, 'no field keeps a value in the template');

  // 5. Labels from the printed text.
  eq(meta['Check Box1#p1.1'].label, 'Felony', 'checkbox labelled from the caption on its right');
  eq(meta['Text3#p1.1'].label, 'Last Name', 'text box labelled from the caption on its left');
  eq(meta['Text3#p1.1'].originalName, 'Text3', 'split field metadata keeps originalName');

  // 6. Validation before install.
  await rejects(AJ.prepareTemplate(await makePacket({ pages: 8 })), /expected 9 pages/, 'wrong page count rejected');
  await rejects(AJ.prepareTemplate(await makePacket({ omit: ['case_dr_number'] })), /case_dr_number/, 'missing key field rejected');
  await rejects(AJ.prepareTemplate(Buffer.from('not a pdf at all')), /not a PDF/, 'non-PDF rejected');

  // 7. A packet without the fixed sentence still repairs and reports it.
  const noFixed = await AJ.prepareTemplate(await makePacket({ fixed: false }));
  eq(noFixed.fixedTextRemoved, 0, 'no fixed sentence: nothing removed');
  ok(noFixed.warnings.some(w => w.code === 'fixed-text'), 'missing fixed sentence is reported as a warning');

  await lifecycle(packet);
}

// IPC lifecycle: status, gating, enable/disable, lock, save paths, tamper check.
async function lifecycle(packet) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aj-booking-test-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const userData = path.join(root, 'userData');
  const pdfIn = path.join(root, 'chosen.pdf');
  fs.writeFileSync(pdfIn, packet);
  const handlers = {};
  const ipc = { handle: (ch, fn) => { handlers[ch] = fn; } };
  const calls = { save: 0, openTemp: 0 };
  let locked = false;
  let savePath = path.join(root, 'exported.pdf');
  const deps = {
    fs, path, rootDir: repo, userDataDir: userData,
    dialog: {
      showOpenDialog: async () => ({ filePaths: [pdfIn] }),
      showSaveDialog: async () => ({ filePath: savePath }),
    },
    getWindow: () => null,
    restoreFocus: () => {},
    caseForms: {
      locked: () => locked,
      save: (cn, name, bytes) => { calls.save++; return { fileName: name }; },
      openTemp: async () => { calls.openTemp++; return { opened: true }; },
    },
    outputFileName: (title, hint) => `${title}${hint ? ' - ' + hint : ''}.pdf`,
    checkValues: FS_.checkValues,
    safeCaseNumber: FS_.safeCaseNumber,
  };
  AJ.registerIpc(ipc, deps);
  const call = (ch, ...a) => handlers[ch]({}, ...a);

  eq(await call('aj-booking-status'), { success: true, enabled: false }, 'status disabled by default');
  const gated = await call('aj-booking-inspect');
  ok(gated.success === false && /not enabled/.test(gated.error), 'inspect refused while not enabled');
  const gatedFill = await call('aj-booking-fill', { values: {}, mode: 'open' });
  ok(gatedFill.success === false && /not enabled/.test(gatedFill.error), 'fill refused while not enabled');

  const en = await call('aj-booking-enable');
  ok(en.success && en.enabled === true, 'enable succeeds');
  eq(en.pageCount, 9, 'enable reports page count');
  const dir = path.join(userData, 'aj-booking');
  ok(!fs.existsSync(path.join(repo, 'aj-booking')) && fs.readdirSync(dir).every(n => !n.endsWith('.tmp')), 'template in userData, no temp files left');
  eq(await call('aj-booking-status'), { success: true, enabled: true }, 'status enabled after enable');

  const insp = await call('aj-booking-inspect');
  ok(insp.success && insp.fields.some(f => f.originalName === 'Check Box1' && f.name !== 'Check Box1'), 'inspect returns split fields with originalName');

  const preview = await call('aj-booking-page', { page: 0 });
  ok(preview.success && preview.width === 740 && preview.boxes.some(b => b.name === 'case_dr_number' && b.width > 0), 'page preview returns PNG and clickable field coordinates');
  ok(preview.dataBase64 && Buffer.from(preview.dataBase64, 'base64')[0] === 137, 'preview is PNG');
  ok(!(await call('aj-booking-page', { page: -1 })).success, 'preview validates page index');
  // Fill: locked refuses every output.
  locked = true;
  const lk = await call('aj-booking-fill', { values: { 'Check Box1#p1.1': true }, mode: 'case', caseNumber: '26-1' });
  ok(lk.success === false && /Unlock/.test(lk.error), 'locked: case save refused');
  const lk2 = await call('aj-booking-fill', { values: {}, mode: 'open' });
  ok(lk2.success === false && /Unlock/.test(lk2.error), 'locked: open refused');
  eq(calls.save + calls.openTemp, 0, 'locked: nothing written');
  locked = false;

  // Fill: bad input refused.
  const bad = await call('aj-booking-fill', { values: ['x'], mode: 'open' });
  ok(bad.success === false, 'values must be an object');
  const badMode = await call('aj-booking-fill', { values: {}, mode: 'print' });
  ok(badMode.success === false, 'unknown mode refused');
  const noCase = await call('aj-booking-fill', { values: {}, mode: 'case', caseNumber: '' });
  ok(noCase.success === false, 'case mode needs a case');

  // Fill: export through the dialog only; renderer-supplied paths ignored.
  const ex = await call('aj-booking-fill', { values: { 'Check Box1#p1.1': true, case_dr_number: 'DR-77' }, mode: 'saveAs', nameHint: 'Smith', filePath: path.join(root, 'evil.pdf') });
  ok(ex.success && ex.filled === 2, 'export reports filled count');
  ok(fs.existsSync(savePath) && !fs.existsSync(path.join(root, 'evil.pdf')), 'export writes to the dialog path only');
  const exported = await inspectBytes(fs.readFileSync(savePath));
  eq(exported.fields.find(f => f.name === 'Check Box1#p1.1').value, true, 'exported split checkbox filled');
  eq(exported.fields.find(f => f.name === 'case_dr_number').value, 'DR-77', 'exported text filled');
  ok(Array.isArray(ex.warnings), 'export returns warnings');

  // Open in viewer and into case.
  const op = await call('aj-booking-fill', { values: {}, mode: 'open' });
  ok(op.success && calls.openTemp === 1, 'open mode uses the temp viewer');
  const cs = await call('aj-booking-fill', { values: {}, mode: 'case', caseNumber: '26-1' });
  ok(cs.success && calls.save === 1 && /Booking Packet/.test(cs.fileName), 'case mode saves into the case');

  // Disable keeps the template; inspect/fill refused again.
  eq(await call('aj-booking-disable'), { success: true, enabled: false }, 'disable reports disabled');
  ok(fs.readdirSync(dir).some(n => /^booking-packet-.*\.pdf$/.test(n)), 'disable keeps the template on disk');
  ok((await call('aj-booking-inspect')).success === false, 'inspect refused after disable');

  // Tampered template is refused and never filled.
  await call('aj-booking-enable');
  const stored = fs.readdirSync(dir).find(n => /^booking-packet-.*\.pdf$/.test(n));
  fs.appendFileSync(path.join(dir, stored), '\n% tampered\n');
  const tam = await call('aj-booking-inspect');
  ok(tam.success === false && /does not match/.test(tam.error), 'tampered template refused');

  // Cancelled chooser changes nothing.
  deps.dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  eq(await call('aj-booking-enable'), { success: true, canceled: true }, 'cancelled chooser is a no-op');

  fs.rmSync(root, { recursive: true, force: true });
}

run().then(() => {
  console.log(`aj-booking-main: ${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}).catch(e => { console.error('CRASH', e && e.stack || e); process.exit(1); });
