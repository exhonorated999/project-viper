'use strict';
/**
 * Discovery Tracker — main-process side (one channel: 'discovery-tracker').
 *
 * The officer drops third-party exports (Evidence.com / Laserfiche CSV, DA Portal
 * email or attachment list, PE List PDF) onto the Intake / Discovery checklist.
 * The renderer parses them; this file keeps the exact bytes in the case folder
 * (cases/<n>/Discovery Imports/, encrypted under Field Security) as the proof of
 * what was imported, and fills the county .docx checklist from the case.
 *
 *   op 'saveSource'  { caseNumber, rec: {id, name, saved, sha?}, dataBase64 }  (stored as DTModel.sourceFileName(rec))
 *                    → { sha, size, fileName, path: ['Discovery Imports', fileName] }
 *   op 'readSource'  { caseNumber, fileName, sha } → { dataBase64, size }
 *   op 'openSource'  { caseNumber, fileName, sha, name, action: 'open'|'show'|'saveAs' }
 *   op 'generate'    { caseNumber, mode: 'case'|'folder'|'open',
 *                      docs: [{ form: 'I'|'F', fileName, fill: {values, notes, header} }
 *                           | { form: 'J', fileName, pdf: {values: {field: text}, contact: {yes, phone, email}} }
 *                           | { form: 'W', fileName, list: {caseNo, courtCaseNo, defendants, prepared, rows[]} }] }  (witness list PDF)
 *                    → { files: [{ fileName, sha, size, mapped, unmapped }] }
 *   op 'openForm'    { caseNumber, fileName, action: 'open'|'show' }  (a generated .docx / .pdf in Forms)
 *   op 'openMail'    { url: 'mailto:…' }  hands a draft to the default mail program. Nothing is sent.
 *
 * The SHA-256 is always of the plaintext. A saved copy whose bytes no longer
 * match the SHA-256 recorded at import is never handed back as if it were the
 * original. Nothing here talks to the network.
 */
const nodePath = require('path');
const nodeCrypto = require('crypto');

const SOURCE_DIR = 'Discovery Imports';
const FORMS_DIR = 'Forms';
const TEMPLATES = Object.freeze({
    I: 'Intake Discovery Checklist- FINAL_.docx',
    F: 'FCU Intake Discovery Checklist.docx',
    J: 'Jeffco Misdemeanor Intake Form.pdf',
});
const MAX_SOURCE_BYTES = 200 * 1024 * 1024;
const MAX_DOCS = 40;
const MAX_MAILTO = 32000;

const sha256 = (buf) => nodeCrypto.createHash('sha256').update(buf).digest('hex');

function cleanFileName(s, ext) {
    if (typeof s !== 'string') return null;
    const v = s.trim();
    if (!v || v.length > 255 || v !== nodePath.basename(v) || /[\\/\x00-\x1f<>:"|?*]/.test(v) || /^\.+$/.test(v)) return null;
    if (ext && !v.toLowerCase().endsWith(ext)) return null;
    return v;
}

// "<case#> DOCS_OTHER Discovery Checklist Intake.docx" — what generateDocs names it, made filesystem-safe.
function docxName(s) {
    return formName(s, '.docx', 'Discovery Checklist');
}
function formName(s, ext, fallback) {
    const v = String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
    if (!v) return fallback + ext;
    const stem = (v.toLowerCase().endsWith(ext) ? v.slice(0, -ext.length) : v).slice(0, 180);
    return stem + ext;
}

// Text the form's Helvetica (WinAnsi) can draw: typographic quotes/dashes become plain ones, anything else '?'.
function winAnsiText(s, charSet) {
    const t = String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ')
        .replace(/[\u2018\u2019\u201B\u2032]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"')
        .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\u2026/g, '...').replace(/[\u00A0\u2000-\u200B\u202F]/g, ' ');
    return [...t].map(ch => (charSet.has(ch.codePointAt(0)) ? ch : '?')).join('');
}

/**
 * Fill the fillable Jeffco Misdemeanor Intake Form. Stays fillable (not flattened) so the
 * officer can still correct it. Each text is sized to fit its box (12 pt at most, 4 pt at least),
 * as the handoff's fitPdfFieldText does. contact: {yes, phone, email} → radio "Group1" YES/NO and
 * the "phone above 1" / "email above 1" boxes.
 */
async function fillJeffcoPdf(templateBytes, values, contact, deps) {
    const PDFLib = (deps && deps.PDFLib) || require('pdf-lib');
    const { PDFDocument, StandardFonts, PDFTextField, PDFRadioGroup, PDFCheckBox } = PDFLib;
    const doc = await PDFDocument.load(templateBytes);
    const form = doc.getForm();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const charSet = new Set(font.getCharacterSet());
    const byName = new Map(form.getFields().map(f => [f.getName(), f]));
    const mapped = [], unmapped = [];
    const v = values && typeof values === 'object' ? values : {};
    for (const name of Object.keys(v)) {
        const text = winAnsiText(v[name], charSet).trim().slice(0, 500);
        const field = byName.get(name);
        if (!(field instanceof PDFTextField)) { if (text) unmapped.push(name); continue; }
        // Some of the form's boxes carry no default appearance; give them the same one the
        // Charge boxes use so a size can be set (and viewers can redraw them).
        if (!field.acroField.getDefaultAppearance()) field.acroField.setDefaultAppearance('/Helv 0 Tf 0 g');
        if (!text) { field.setText(''); continue; }
        const w = field.acroField.getWidgets()[0];
        const width = w ? w.getRectangle().width : 144;
        const w1 = font.widthOfTextAtSize(text, 1);
        const size = Math.max(4, Math.floor(Math.min(12, w1 ? (width - 4) / w1 : 12) * 100) / 100);
        field.setFontSize(size);
        field.setText(text);
        mapped.push(name);
    }
    const ct = contact && typeof contact === 'object' ? contact : {};
    const g = byName.get('Group1');
    if (g instanceof PDFRadioGroup) { g.select(ct.yes ? 'YES' : 'NO'); mapped.push('Group1'); } else unmapped.push('Group1');
    for (const [name, on] of [['phone above 1', !!(ct.yes && ct.phone)], ['email above 1', !!(ct.yes && ct.email)]]) {
        const b = byName.get(name);
        if (b instanceof PDFCheckBox) { if (on) b.check(); else b.uncheck(); mapped.push(name); } else unmapped.push(name);
    }
    form.updateFieldAppearances(font);
    const bytes = Buffer.from(await doc.save({ updateFieldAppearances: false }));
    return { bytes, mapped: mapped.length, unmapped };
}

/**
 * Fill one county checklist template. Pure apart from reading the template.
 * fill: { values, notes, header } exactly as dt-core fillChecklistXml takes them.
 */
function fillDocx(templateBytes, fill, deps) {
    const AdmZip = (deps && deps.AdmZip) || require('adm-zip');
    const D = (deps && deps.core) || require('./dt-core.js');
    const zip = new AdmZip(templateBytes);
    const entry = zip.getEntry('word/document.xml');
    if (!entry) throw new Error('the checklist template is damaged (no word/document.xml)');
    const xml = entry.getData().toString('utf8');
    const f = fill && typeof fill === 'object' ? fill : {};
    const r = D.fillChecklistXml(xml, {
        values: f.values && typeof f.values === 'object' ? f.values : {},
        notes: Array.isArray(f.notes) ? f.notes.map(String) : [],
        header: f.header && typeof f.header === 'object' ? f.header : {},
    });
    zip.updateFile('word/document.xml', Buffer.from(r.xml, 'utf8'));
    return { bytes: zip.toBuffer(), mapped: r.mapped.length, unmapped: r.unmapped.slice() };
}

/**
 * The witness list (SPEC §11: victims, witnesses, involved persons and officers from the case).
 * Made from scratch with pdf-lib (no template). list: { caseNo, courtCaseNo, defendants, prepared,
 * rows: [{ role, name, dob, age, juvenile, address, phone, guardian, badge }] }.
 */
const W_COLS = Object.freeze([
    ['Role', 78], ['Name', 132], ['DOB (age)', 70], ['Address', 186], ['Phone', 84], ['Parent / guardian', 112], ['Badge', 50],
]);
const MAX_W_ROWS = 500;
async function buildWitnessPdf(list, deps) {
    const PDFLib = (deps && deps.PDFLib) || require('pdf-lib');
    const { PDFDocument, StandardFonts, rgb } = PDFLib;
    const L = list && typeof list === 'object' ? list : {};
    const rows = (Array.isArray(L.rows) ? L.rows : []).filter(r => r && typeof r === 'object').slice(0, MAX_W_ROWS);
    if (!rows.length) throw new Error('there is nobody on the witness list');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const cs = new Set(font.getCharacterSet());
    const T = v => winAnsiText(v, cs).trim().slice(0, 400);
    doc.setTitle('Witness list' + (T(L.caseNo) ? ' - ' + T(L.caseNo) : ''));
    doc.setProducer('V.I.P.E.R.'); doc.setCreator('V.I.P.E.R. Discovery Tracker');
    const PW = 792, PH = 612, M = 40, FS = 9, LH = 11.5;
    const wrap = (text, width, f) => {
        const out = []; let cur = '';
        for (const word of String(text).split(/\s+/).filter(Boolean)) {
            const tryS = cur ? cur + ' ' + word : word;
            if (f.widthOfTextAtSize(tryS, FS) <= width) { cur = tryS; continue; }
            if (cur) out.push(cur);
            let w = word;
            while (f.widthOfTextAtSize(w, FS) > width && w.length > 1) {   // a word wider than the column
                let k = w.length - 1; while (k > 1 && f.widthOfTextAtSize(w.slice(0, k), FS) > width) k--;
                out.push(w.slice(0, k)); w = w.slice(k);
            }
            cur = w;
        }
        if (cur) out.push(cur);
        return out.length ? out : [''];
    };
    const pages = [];
    let page = null, y = 0;
    const header = () => {
        page = doc.addPage([PW, PH]); pages.push(page); y = PH - M;
        page.drawText('Witness list', { x: M, y: y - 14, size: 15, font: bold }); y -= 22;
        const facts = [T(L.caseNo) && 'Agency case # ' + T(L.caseNo), T(L.courtCaseNo) && 'Court case # ' + T(L.courtCaseNo), T(L.defendants) && 'Defendant: ' + T(L.defendants), T(L.prepared) && 'Prepared ' + T(L.prepared)].filter(Boolean).join('   ');
        if (facts) { wrap(facts, PW - 2 * M, font).forEach(l => { page.drawText(l, { x: M, y: y - FS, size: FS, font }); y -= LH; }); }
        y -= 6;
        let x = M;
        page.drawRectangle({ x: M, y: y - LH - 3, width: PW - 2 * M, height: LH + 5, color: rgb(0.9, 0.9, 0.9) });
        W_COLS.forEach(([h, w]) => { page.drawText(h, { x: x + 3, y: y - LH + 1, size: FS, font: bold }); x += w; });
        y -= LH + 6;
    };
    header();
    for (const r of rows) {
        const age = Number.isFinite(+r.age) && r.age !== null && r.age !== '' ? ` (${+r.age})` : '';
        const cells = [
            T(r.role) + (r.juvenile ? ' (juvenile)' : ''), T(r.name), (T(r.dob) || '') + (T(r.dob) ? age : ''),
            T(r.address), T(r.phone), r.juvenile ? (T(r.guardian) || 'not recorded') : T(r.guardian), T(r.badge),
        ];
        const lines = cells.map((c, i) => wrap(c, W_COLS[i][1] - 6, i === 1 ? bold : font));
        const h = Math.max(...lines.map(l => l.length)) * LH + 4;
        if (y - h < M + 14) header();
        let x = M;
        lines.forEach((ls, i) => {
            ls.forEach((l, k) => page.drawText(l, { x: x + 3, y: y - FS - k * LH, size: FS, font: i === 1 ? bold : font }));
            x += W_COLS[i][1];
        });
        y -= h;
        page.drawLine({ start: { x: M, y: y + 1 }, end: { x: PW - M, y: y + 1 }, thickness: 0.4, color: rgb(0.75, 0.75, 0.75) });
    }
    pages.forEach((p, i) => p.drawText(`Page ${i + 1} of ${pages.length}`, { x: PW - M - 60, y: M - 18, size: 8, font }));
    return { bytes: Buffer.from(await doc.save()), mapped: rows.length, unmapped: [] };
}

/**
 * deps: { safeCaseNumber, casesDir(), writeCaseFile(cn, sub, name, bytes) → {fileName,size},
 *         readCaseFile(cn, sub, name) → Buffer (throws), locked(), shell, dialog, getWindow,
 *         restoreFocus, defaultDir(), tempDir, templateDir, fs, audit(ev, data), now() }
 */
function registerDiscoveryTrackerIpc(ipcMain, deps) {
    const api = createDiscoveryTrackerApi(deps);
    ipcMain.handle('discovery-tracker', (_e, r) => api.handle(r));
    return api;
}

function createDiscoveryTrackerApi(deps) {
    deps = deps || {};
    const fs = deps.fs || require('fs');
    const now = deps.now || (() => Date.now());
    const audit = (ev, data) => { try { if (deps.audit) deps.audit(ev, data); } catch (_) { /* never block */ } };
    const fail = (msg) => { const e = new Error(msg); e.userMessage = true; throw e; };
    const templateDir = deps.templateDir || nodePath.join(__dirname, 'assets', 'forms');

    const needCase = (cn) => {
        const v = deps.safeCaseNumber ? deps.safeCaseNumber(cn) : null;
        if (!v) fail('Open a case first');
        return v;
    };
    const needUnlocked = (what) => {
        if (deps.locked && deps.locked()) fail(`Unlock Field Security first — ${what}`);
    };
    const absPath = (cn, sub, name) => {
        const root = deps.casesDir && deps.casesDir();
        if (!root) fail('The cases folder is not available');
        return nodePath.join(root, cn, sub, name);
    };
    const saveDialog = async (opts) => {
        const win = deps.getWindow && deps.getWindow();
        try { return await deps.dialog.showSaveDialog(win || undefined, opts); }
        finally { try { if (deps.restoreFocus) deps.restoreFocus(); } catch (_) { /* ignore */ } }
    };
    const folderDialog = async (opts) => {
        const win = deps.getWindow && deps.getWindow();
        try { return await deps.dialog.showOpenDialog(win || undefined, opts); }
        finally { try { if (deps.restoreFocus) deps.restoreFocus(); } catch (_) { /* ignore */ } }
    };
    const defaultPath = (name) => {
        const dir = (typeof deps.defaultDir === 'function' && deps.defaultDir()) || '';
        return dir ? nodePath.join(dir, name) : name;
    };
    // A temp copy for the officer's viewer — never the case-folder file itself, so
    // nothing opened from the tracker can edit the retained original.
    const openTempCopy = async (name, bytes) => {
        if (!deps.shell || !deps.tempDir) fail('Opening files is not available');
        fs.mkdirSync(deps.tempDir, { recursive: true });
        const target = nodePath.join(deps.tempDir, `${now()}_${name}`);
        fs.writeFileSync(target, bytes);
        const err = await deps.shell.openPath(target);
        if (err) fail('Could not open the file: ' + err);
        return target;
    };
    // Plaintext of a retained source, checked against the SHA-256 recorded at import.
    const readVerified = (cn, fileName, sha) => {
        needUnlocked('the imported files are saved encrypted with the case');
        if (!fs.existsSync(absPath(cn, SOURCE_DIR, fileName))) fail('That file is no longer in the case folder (Discovery Imports)');
        let buf;
        try { buf = deps.readCaseFile(cn, SOURCE_DIR, fileName); }
        catch (e) { fail((e && e.message) || 'Could not read the saved copy'); }
        const got = sha256(buf);
        if (sha && got !== String(sha).toLowerCase()) {
            const e = new Error('The saved copy has been changed since it was imported (its SHA-256 no longer matches). It was not opened.');
            e.userMessage = true; e.tampered = true; e.sha = got;
            throw e;
        }
        return { buf, sha: got };
    };

    async function saveSource(r) {
        const cn = needCase(r.caseNumber);
        needUnlocked('imported files are saved encrypted with the case');
        const rec = r.rec && typeof r.rec === 'object' ? r.rec : {};
        if (typeof r.dataBase64 !== 'string' || !r.dataBase64) fail('There is no file to keep');
        const buf = Buffer.from(r.dataBase64, 'base64');
        if (!buf.length) fail('That file is empty');
        if (buf.length > MAX_SOURCE_BYTES) fail('That file is too large to keep with the case (200 MB limit)');
        const sha = sha256(buf);
        if (rec.sha && String(rec.sha).toLowerCase() !== sha) fail('The file changed while it was being imported — drop it again');
        const DTM = deps.model || require('./dt-model.js');
        const name = cleanFileName(DTM.sourceFileName({ id: String(rec.id || ''), saved: String(rec.saved || ''), name: String(rec.name || 'file') }));
        if (!name) fail('Unusable file name');
        const saved = deps.writeCaseFile(cn, SOURCE_DIR, name, buf);
        audit('DISCOVERY_TRACKER_SOURCE_SAVED', { case_number: cn, file: saved.fileName, original_name: String(rec.name || ''), size: buf.length, sha256: sha });
        return { sha, size: buf.length, fileName: saved.fileName, path: [SOURCE_DIR, saved.fileName] };
    }

    async function readSource(r) {
        const cn = needCase(r.caseNumber);
        const fileName = cleanFileName(r.fileName) || fail('Unknown imported file');
        const { buf, sha } = readVerified(cn, fileName, r.sha);
        return { dataBase64: buf.toString('base64'), size: buf.length, sha };
    }

    async function openSource(r) {
        const cn = needCase(r.caseNumber);
        const fileName = cleanFileName(r.fileName) || fail('Unknown imported file');
        const action = r.action;
        if (!['open', 'show', 'saveAs'].includes(action)) fail('Unknown action');
        const display = cleanFileName(String(r.name || '')) || fileName;
        if (action === 'show') {
            const p = absPath(cn, SOURCE_DIR, fileName);
            if (!fs.existsSync(p)) fail('That file is no longer in the case folder (Discovery Imports)');
            if (!deps.shell) fail('Opening files is not available');
            deps.shell.showItemInFolder(p);
            return { shown: true };
        }
        const { buf, sha } = readVerified(cn, fileName, r.sha);
        if (action === 'open') {
            await openTempCopy(display, buf);
            audit('DISCOVERY_TRACKER_SOURCE_OPENED', { case_number: cn, file: fileName, sha256: sha });
            return { opened: true, sha };
        }
        const res = await saveDialog({ title: 'Save a copy of the imported file', defaultPath: defaultPath(display) });
        if (!res || res.canceled || !res.filePath) return { canceled: true };
        fs.writeFileSync(res.filePath, buf);
        audit('DISCOVERY_TRACKER_SOURCE_EXPORTED', { case_number: cn, file: fileName, exported_as: nodePath.basename(res.filePath), sha256: sha });
        return { fileName: nodePath.basename(res.filePath), filePath: res.filePath, sha };
    }

    async function generate(r) {
        const mode = r.mode;
        if (!['case', 'folder', 'open'].includes(mode)) fail('Unknown save option');
        const docs = Array.isArray(r.docs) ? r.docs : [];
        if (!docs.length) fail('Choose at least one checklist');
        if (docs.length > MAX_DOCS) fail('Too many checklists at once');
        const cn = mode === 'case' ? needCase(r.caseNumber) : (deps.safeCaseNumber && deps.safeCaseNumber(r.caseNumber)) || null;
        if (mode !== 'folder') needUnlocked('the checklist is saved encrypted with the case');
        const tpl = {};
        const built = [];
        for (const d of docs) {
            const form = d && ['I', 'F', 'J', 'W'].includes(d.form) ? d.form : null;
            if (!form) fail('Unknown checklist form');
            let out;
            if (form === 'W') {
                try { out = await buildWitnessPdf(d.list, deps); }
                catch (e) { fail('Could not make the witness list: ' + ((e && e.message) || e)); }
                built.push({ form, name: formName(d.fileName, '.pdf', 'Witness List'), bytes: out.bytes, mapped: out.mapped, unmapped: out.unmapped });
                continue;
            }
            if (!tpl[form]) {
                try { tpl[form] = fs.readFileSync(nodePath.join(templateDir, TEMPLATES[form])); }
                catch (_) { fail(form === 'J' ? 'The Jeffco form is missing from this install' : 'The checklist template is missing from this install'); }
            }
            if (form === 'J') {
                const pdf = d.pdf && typeof d.pdf === 'object' ? d.pdf : {};
                try { out = await fillJeffcoPdf(tpl[form], pdf.values, pdf.contact, deps); }
                catch (e) { fail('Could not fill the form: ' + ((e && e.message) || e)); }
                built.push({ form, name: formName(d.fileName, '.pdf', 'Jeffco Misdemeanor Intake Form'), bytes: out.bytes, mapped: out.mapped, unmapped: out.unmapped });
                continue;
            }
            try { out = fillDocx(tpl[form], d.fill, deps); }
            catch (e) { fail('Could not fill the checklist: ' + ((e && e.message) || e)); }
            built.push({ form, name: docxName(d.fileName), bytes: out.bytes, mapped: out.mapped, unmapped: out.unmapped });
        }
        let dir = null;
        if (mode === 'folder') {
            const res = await folderDialog({ title: 'Choose a folder for the checklist', defaultPath: defaultPath(''), properties: ['openDirectory', 'createDirectory'] });
            if (!res || res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
            dir = res.filePaths[0];
        }
        const files = [];
        for (const b of built) {
            const sha = sha256(b.bytes);
            let fileName = b.name;
            if (mode === 'case') {
                fileName = deps.writeCaseFile(cn, FORMS_DIR, b.name, b.bytes).fileName;
            } else if (mode === 'folder') {
                fileName = writeNoClobber(fs, dir, b.name, b.bytes);
            } else {
                await openTempCopy(b.name, b.bytes);
            }
            files.push({ form: b.form, fileName, sha, size: b.bytes.length, mapped: b.mapped, unmapped: b.unmapped });
        }
        if (mode !== 'open') {
            audit('DISCOVERY_TRACKER_GENERATED', {
                case_number: cn, destination: mode === 'case' ? 'case' : 'export',
                files: files.map(f => ({ file: f.fileName, sha256: f.sha })),
            });
        }
        return { files, destination: mode, folder: dir };
    }

    async function openForm(r) {
        const cn = needCase(r.caseNumber);
        const fileName = (cleanFileName(r.fileName, '.docx') || cleanFileName(r.fileName, '.pdf')) || fail('Unknown checklist file');
        const action = r.action === 'show' ? 'show' : 'open';
        const p = absPath(cn, FORMS_DIR, fileName);
        if (!fs.existsSync(p)) fail('That checklist is no longer in the case folder (Forms)');
        if (!deps.shell) fail('Opening files is not available');
        if (action === 'show') { deps.shell.showItemInFolder(p); return { shown: true }; }
        needUnlocked('the checklist is saved encrypted with the case');
        let buf;
        try { buf = deps.readCaseFile(cn, FORMS_DIR, fileName); }
        catch (e) { fail((e && e.message) || 'Could not read the checklist'); }
        await openTempCopy(fileName, buf);
        return { opened: true };
    }

    // A draft for the officer's mail program. Only mailto: links; VIPER never sends anything.
    async function openMail(r) {
        const url = typeof r.url === 'string' ? r.url : '';
        if (!/^mailto:/i.test(url) || url.length > MAX_MAILTO || /[\x00-\x1f]/.test(url)) fail('That is not an email draft');
        if (!deps.shell || typeof deps.shell.openExternal !== 'function') fail('Opening the mail program is not available');
        try { await deps.shell.openExternal(url); }
        catch (e) { fail('Could not open the mail program: ' + ((e && e.message) || e)); }
        // Logged like an export: case details left VIPER for the mail program (the draft text is not logged).
        const cn = (deps.safeCaseNumber && deps.safeCaseNumber(r.caseNumber)) || null;
        const to = (/^mailto:([^?]*)/i.exec(url) || [])[1] || '';
        let toText = to; try { toText = decodeURIComponent(to); } catch (_) { /* keep raw */ }
        audit('DISCOVERY_TRACKER_EMAIL_OPENED', { case_number: cn, kind: r.kind === 'dispatch' ? 'dispatch' : 'da', to: toText.slice(0, 500) });
        return { opened: true };
    }

    const OPS = { saveSource, readSource, openSource, generate, openForm, openMail };

    async function handle(r) {
        try {
            r = (r && typeof r === 'object' && !Array.isArray(r)) ? r : {};
            const fn = Object.prototype.hasOwnProperty.call(OPS, r.op) ? OPS[r.op] : null;
            if (!fn) fail('Unknown Discovery Tracker request');
            return Object.assign({ success: true }, await fn(r));
        } catch (e) {
            const msg = (e && e.userMessage) ? e.message : ('Discovery Tracker error: ' + ((e && e.message) || e));
            const out = { success: false, error: msg };
            if (e && e.tampered) { out.tampered = true; out.sha = e.sha; }
            return out;
        }
    }

    return { handle, saveSource, readSource, openSource, generate, openForm, openMail };
}

// Never overwrite an officer's file in a folder they picked: "name (1).docx", …
function writeNoClobber(fs, dir, name, bytes) {
    const ext = nodePath.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let finalName = name;
    for (let n = 1; ; n++) {
        try { fs.writeFileSync(nodePath.join(dir, finalName), bytes, { flag: 'wx' }); return finalName; }
        catch (e) {
            if (!e || e.code !== 'EEXIST') throw e;
            if (n > 999) throw new Error('Too many files with that name');
            finalName = `${stem} (${n})${ext}`;
        }
    }
}

module.exports = {
    registerDiscoveryTrackerIpc, createDiscoveryTrackerApi, fillDocx, fillJeffcoPdf, buildWitnessPdf, winAnsiText, docxName, formName, cleanFileName, sha256,
    SOURCE_DIR, FORMS_DIR, TEMPLATES,
};
