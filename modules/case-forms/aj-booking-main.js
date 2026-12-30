'use strict';
/*
 * modules/case-forms/aj-booking-main.js — main process only.
 *
 * Optional Apache Junction 9-page booking packet. Off by default. The packet is
 * never shipped with VIPER: the officer chooses their copy of the PDF once
 * (enable), it is validated, repaired and stored under <userData>/aj-booking.
 *
 * Repair (enable):
 *   1. Validate: 9 pages, expected key fields on expected pages.
 *   2. mupdf: remove the fixed sentence on page 5 from the page content
 *      (text redaction, no overlay). Other page-5 text is untouched.
 *   3. pdf-lib: split generic, unrelated, multi-page fields (Check Box1, Text3,
 *      p4_3_1 …) into one independent field per widget. Semantic names that
 *      repeat across pages (suspect_last_name …) stay linked on purpose.
 *   4. Blank: every value cleared, every checkbox off, text appearances dropped.
 *   5. Label every widget from the printed text next to it.
 *
 * Field metadata lives in the state file (name → { originalName, page, label }),
 * so inspect can report originalName/label without a second parse.
 *
 * IPC (registerIpc):
 *   aj-booking-status   → { success, enabled }
 *   aj-booking-enable   → native PDF chooser, repair, atomic persist, enabled:true
 *   aj-booking-disable  → enabled:false, template kept
 *   aj-booking-inspect  → pdf-form.inspect of the repaired packet + originalName/label
 *   aj-booking-fill     → { values, mode: 'open'|'case'|'saveAs', caseNumber, nameHint }
 */
const nodePath = require('path');
const crypto = require('crypto');
const { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, PDFRef } = require('pdf-lib');
const pdfForm = require('./pdf-form.js');

const PACKET_PAGES = 9;
const FIXED_TEXT = 'The victim is a neighborhood association.';
const FIXED_TEXT_PAGE = 5;                       // 1-based
const TITLE = 'Apache Junction Booking Packet';
const DIR_NAME = 'aj-booking';
const STATE_FILE = 'booking-state.json';
const MAX_LABEL = 80;

// Key fields that must be present on the stated page (1-based) before install.
const REQUIRED_FIELDS = [
    ['case_dr_number', 1],
    ['suspect_last_name', 1],
    ['case_charge6_felony', 1],
    ['victim_name', 2],
    ['p2_details_of_arrest_1', 3],
    ['p4_check_box104_1', 5],
    ['p5_email_1', 6],
];

// Auto-generated names that the form author reused for unrelated boxes.
const GENERIC_RE = /^(check ?box|text|field|dropdown|list ?box|radio ?button|button|group|combo ?box)\s*\d+$|^p\d+_(\d+|[a-z])_\d+$/i;
// Attributes a split widget inherits from its (parent) field.
const INHERITABLE = ['FT', 'Ff', 'V', 'DV', 'DA', 'Q', 'Opt', 'MaxLen', 'TU'];

let _mupdf = null;
async function loadMupdf() {
    if (!_mupdf) _mupdf = await import('mupdf');
    return _mupdf;
}

function fail(msg) { throw new Error(msg); }

/* ------------------------------------------------------------------------ */
/* Inventory + validation (pdf-lib)                                         */
/* ------------------------------------------------------------------------ */

function annotPageMap(doc) {
    const map = new Map();
    doc.getPages().forEach((page, i) => {
        const annots = page.node.lookup(PDFName.of('Annots'));
        if (!(annots instanceof PDFArray)) return;
        for (let k = 0; k < annots.size(); k++) {
            const r = annots.get(k);
            if (r instanceof PDFRef) map.set(r.toString(), i);
        }
    });
    return map;
}

function inventory(doc) {
    const onPage = annotPageMap(doc);
    const pageRefs = doc.getPages().map(p => p.ref.toString());
    return doc.getForm().getFields().map(field => {
        const widgets = field.acroField.getWidgets().map(w => {
            const ref = doc.context.getObjectRef(w.dict);
            let page = 0;
            try {
                const p = w.P();
                const pi = p ? pageRefs.indexOf(p.toString()) : -1;
                if (pi >= 0) page = pi;
                else if (ref && onPage.has(ref.toString())) page = onPage.get(ref.toString());
            } catch (_) { if (ref && onPage.has(ref.toString())) page = onPage.get(ref.toString()); }
            const r = w.getRectangle();
            return { ref, page, rect: [r.x, r.y, r.x + r.width, r.y + r.height] };
        });
        return { name: field.getName(), field, type: pdfForm.typeOf(field), widgets, ref: doc.context.getObjectRef(field.acroField.dict) };
    });
}

function validatePacket(doc, inv) {
    const n = doc.getPages().length;
    if (n !== PACKET_PAGES) fail(`This is not the Apache Junction booking packet (expected ${PACKET_PAGES} pages, found ${n}).`);
    const missing = [];
    for (const [name, page] of REQUIRED_FIELDS) {
        const hit = inv.some(f => f.name === name && f.widgets.some(w => w.page === page - 1));
        if (!hit) missing.push(`${name} (page ${page})`);
    }
    if (missing.length) fail('This is not the Apache Junction booking packet. Missing: ' + missing.join(', ') + '.');
}

/* ------------------------------------------------------------------------ */
/* Labels from printed text (mupdf)                                         */
/* ------------------------------------------------------------------------ */

function pageLines(mpage) {
    const lines = [];
    let cur = null;
    const st = mpage.toStructuredText();
    st.walk({
        beginLine() { cur = []; },
        onChar(c, origin, font, size, quad) {
            // Mirrored / upside-down glyph runs read backwards; skip them.
            if (!cur || !c || !c.trim() || quad[0] > quad[2] + 0.5) return;
            const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
            cur.push({ c, x0: Math.min(...xs), x1: Math.max(...xs), t: Math.min(...ys), b: Math.max(...ys) });
        },
        endLine() { if (cur && cur.length) lines.push(cur); cur = null; },
    });
    return lines;
}

// A line split into runs at gaps wider than 14pt; run text is left to right with a
// space where the gap is > 1.5pt.
function runsOf(line) {
    const ord = line.slice().sort((a, b) => a.x0 - b.x0);
    const groups = [[ord[0]]];
    for (let i = 1; i < ord.length; i++) {
        if (ord[i].x0 - ord[i - 1].x1 > 14) groups.push([]);
        groups[groups.length - 1].push(ord[i]);
    }
    return groups.map(r => {
        let s = '';
        r.forEach((ch, i) => { if (i > 0 && ch.x0 - r[i - 1].x1 > 1.5) s += ' '; s += ch.c; });
        return { x0: r[0].x0, x1: r[r.length - 1].x1, text: s.replace(/\s+/g, ' ').replace(/^[\s_:.]+|[\s_:.]+$/g, '').slice(0, MAX_LABEL) };
    });
}

// Best caption for a box: the nearest run on its row. A checkbox takes the printed
// name on its right, anything else the caption on its left.
function labelFor(lines, rect, type) {
    const [x0, t, x1, b] = rect;
    const sides = type === 'checkbox' ? ['right', 'left'] : ['left', 'right'];
    let best = null;
    for (const line of lines) {
        const lt = Math.min(...line.map(c => c.t)), lb = Math.max(...line.map(c => c.b));
        if (lb < t - 2 || lt > b + 2) continue;
        for (const run of runsOf(line)) {
            if (!/[A-Za-z]{2}/.test(run.text)) continue;
            let side = null, dist = Infinity;
            if (run.x1 <= x0 + 2 && x0 - run.x1 <= 180) { side = 'left'; dist = x0 - run.x1; }
            else if (run.x0 >= x1 - 2 && run.x0 - x1 <= 120) { side = 'right'; dist = run.x0 - x1; }
            if (!side) continue;
            const rank = sides.indexOf(side) * 1000 + dist;
            if (!best || rank < best.rank) best = { rank, text: run.text };
        }
    }
    return best ? best.text : '';
}

// Map "fieldName|widgetIndex" → label, using the (already redacted) mupdf document.
function computeLabels(mdoc, doc, inv) {
    const out = new Map();
    const cache = new Map();
    const pages = doc.getPages();
    for (const f of inv) {
        f.widgets.forEach((w, i) => {
            if (!cache.has(w.page)) {
                try { cache.set(w.page, pageLines(mdoc.loadPage(w.page))); } catch (_) { cache.set(w.page, []); }
            }
            const cb = pages[w.page].getCropBox();
            const top = cb.y + cb.height;
            const rect = [w.rect[0] - cb.x, top - w.rect[3], w.rect[2] - cb.x, top - w.rect[1]];
            const label = labelFor(cache.get(w.page), rect, f.type);
            if (label) out.set(`${f.name}|${i}`, label);
        });
    }
    return out;
}

/* ------------------------------------------------------------------------ */
/* Repair                                                                   */
/* ------------------------------------------------------------------------ */

function removeFixedText(mupdf, bytes, warnings) {
    const mdoc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
    if (!mdoc) fail('The booking packet is not a PDF.');
    const page = mdoc.loadPage(FIXED_TEXT_PAGE - 1);
    const hits = page.search(FIXED_TEXT, 10) || [];
    if (!hits.length) warnings.push({ field: '', code: 'fixed-text', message: 'The fixed example sentence was not found on page 5.' });
    for (const quads of hits) {
        const annot = page.createAnnotation('Redact');
        annot.setQuadPoints(quads);
    }
    if (hits.length) page.applyRedactions(false, 0, 0, 0);
    return { mdoc, removed: hits.length };
}

function indexOfRef(arr, ref) {
    for (let i = 0; i < arr.size(); i++) if (arr.get(i) && arr.get(i).toString() === ref.toString()) return i;
    return -1;
}

function splitField(doc, item, labels, meta) {
    const ctx = doc.context;
    const acro = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
    const fieldsArr = acro.lookup(PDFName.of('Fields'), PDFArray);
    const F = item.field.acroField.dict;
    const kids = F.lookup(PDFName.of('Kids'), PDFArray);
    const pages = doc.getPages();
    const perPage = new Map();
    for (let i = 0; i < kids.size(); i++) {
        const kRef = kids.get(i);
        const kd = ctx.lookup(kRef, PDFDict);
        const pageIdx = item.widgets[i].page;
        const k = (perPage.get(pageIdx) || 0) + 1;
        perPage.set(pageIdx, k);
        const newName = `${item.name}#p${pageIdx + 1}.${k}`;
        const nd = kd.clone(ctx);
        nd.delete(PDFName.of('Parent'));
        for (const key of INHERITABLE) {
            const pn = PDFName.of(key);
            if (!nd.has(pn) && F.get(pn) !== undefined) nd.set(pn, F.get(pn));
        }
        nd.set(PDFName.of('T'), PDFString.of(newName));
        const nRef = ctx.register(nd);
        const annots = pages[pageIdx].node.lookup(PDFName.of('Annots'), PDFArray);
        if (annots) {
            const j = indexOfRef(annots, kRef);
            if (j >= 0) annots.set(j, nRef); else annots.push(nRef);
        }
        fieldsArr.push(nRef);
        meta[newName] = { originalName: item.name, page: pageIdx + 1, label: labels.get(`${item.name}|${i}`) || '' };
    }
    const at = indexOfRef(fieldsArr, item.ref);
    if (at >= 0) fieldsArr.remove(at);
    return kids.size();
}

function isSplittable(item) {
    if (item.type === 'radio' || item.widgets.length < 2 || !GENERIC_RE.test(item.name)) return false;
    const F = item.field.acroField.dict;
    if (F.has(PDFName.of('Parent'))) return false;          // nested field: keep as is
    const kids = F.lookup(PDFName.of('Kids'));
    if (!(kids instanceof PDFArray) || kids.size() !== item.widgets.length) return false;
    for (let i = 0; i < kids.size(); i++) {
        const kd = kids.lookup(i, PDFDict);
        if (!(kd instanceof PDFDict) || kd.has(PDFName.of('Kids'))) return false;
        const st = kd.get(PDFName.of('Subtype'));
        if (!st || st.toString() !== '/Widget') return false;
    }
    return true;
}

// Clear every value; checkboxes off; drop sample text appearances.
function blankAll(doc) {
    const form = doc.getForm();
    for (const f of form.getFields()) {
        const af = f.acroField;
        const type = pdfForm.typeOf(f);
        af.dict.delete(PDFName.of('V'));
        af.dict.delete(PDFName.of('DV'));
        for (const w of af.getWidgets()) {
            if (w.dict.has(PDFName.of('AS'))) w.dict.set(PDFName.of('AS'), PDFName.of('Off'));
            if (type === 'text') w.dict.delete(PDFName.of('AP'));
        }
    }
}

async function prepareTemplate(bytes) {
    const warnings = [];
    if (!bytes || bytes.length < 8 || bytes.slice(0, 5).toString('latin1') !== '%PDF-') fail('The file is not a PDF.');
    if (bytes.length > pdfForm.MAX_PDF_BYTES) fail('The PDF is larger than ' + (pdfForm.MAX_PDF_BYTES >> 20) + ' MB.');
    const raw = await PDFDocument.load(bytes, { updateMetadata: false });
    validatePacket(raw, inventory(raw));

    const mupdf = await loadMupdf();
    const { mdoc, removed } = removeFixedText(mupdf, bytes, warnings);
    const redacted = Buffer.from(mdoc.saveToBuffer('garbage=compact').asUint8Array());
    const verify = mupdf.Document.openDocument(redacted, 'application/pdf').asPDF();
    if (removed && verify.loadPage(FIXED_TEXT_PAGE - 1).search(FIXED_TEXT, 1).length) fail('The fixed sentence could not be removed from page 5.');

    const doc = await PDFDocument.load(redacted, { updateMetadata: false });
    const inv = inventory(doc);
    const labels = computeLabels(mdoc, doc, inv);
    const meta = {};
    let splitFields = 0, splitWidgets = 0;
    for (const item of inv) {
        if (isSplittable(item)) {
            splitWidgets += splitField(doc, item, labels, meta);
            splitFields++;
            continue;
        }
        const first = labels.get(`${item.name}|0`) || '';
        meta[item.name] = { originalName: item.name, page: (item.widgets[0] ? item.widgets[0].page : 0) + 1, label: first };
    }
    blankAll(doc);
    const out = Buffer.from(await doc.save());
    // Post-repair check: the required fields are still reachable by original name.
    const after = Object.values(meta);
    for (const [name, page] of REQUIRED_FIELDS) {
        if (!after.some(m => m.originalName === name && m.page === page)) fail(`Repair lost the required field ${name} (page ${page}).`);
    }
    return {
        bytes: out,
        meta,
        pageCount: doc.getPages().length,
        fieldCount: doc.getForm().getFields().length,
        splitFields,
        splitWidgets,
        fixedTextRemoved: removed,
        warnings,
    };
}

/* ------------------------------------------------------------------------ */
/* Persistence (sync, atomic)                                               */
/* ------------------------------------------------------------------------ */

function createStore(deps) {
    const fs = deps.fs || require('fs');
    const path = deps.path || nodePath;
    const rootDir = deps.rootDir ? path.resolve(deps.rootDir) : null;

    function dir() {
        let base = typeof deps.userDataDir === 'function' ? deps.userDataDir() : deps.userDataDir;
        if (!base) base = require('electron').app.getPath('userData');
        const d = path.resolve(base, DIR_NAME);
        if (rootDir) {
            // Never persist the packet into the source tree.
            for (const bad of [rootDir]) {
                const rel = path.relative(bad, d);
                if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) fail('The booking packet cannot be stored in the application source folder.');
            }
        }
        return d;
    }
    const statePath = () => path.join(dir(), STATE_FILE);

    function readState() {
        try {
            const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
            if (!s || typeof s !== 'object' || typeof s.enabled !== 'boolean') return null;
            if (typeof s.file !== 'string' || !/^booking-packet-[a-f0-9]{16}\.pdf$/.test(s.file)) return null;
            return s;
        } catch (_) { return null; }
    }

    function writeAtomic(file, data) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, file);
    }

    function readPacket(state) {
        const bytes = fs.readFileSync(path.join(dir(), state.file));
        const sha = crypto.createHash('sha256').update(bytes).digest('hex');
        if (sha !== state.sha256) fail('The stored booking packet does not match its record. Enable it again.');
        return bytes;
    }

    function persist(template, sourceSha) {
        const file = `booking-packet-${sourceSha.slice(0, 16)}.pdf`;
        const prev = readState();
        writeAtomic(path.join(dir(), file), template.bytes);
        const state = {
            version: 1,
            enabled: true,
            file,
            sha256: crypto.createHash('sha256').update(template.bytes).digest('hex'),
            installedAt: new Date().toISOString(),
            pageCount: template.pageCount,
            fieldCount: template.fieldCount,
            splitFields: template.splitFields,
            fixedTextRemoved: template.fixedTextRemoved,
            fields: template.meta,
        };
        writeAtomic(statePath(), JSON.stringify(state));
        if (prev && prev.file !== file) { try { fs.unlinkSync(path.join(dir(), prev.file)); } catch (_) { /* keep */ } }
        return state;
    }

    function setEnabled(enabled) {
        const s = readState();
        if (!s) return { enabled: false };
        s.enabled = !!enabled;
        writeAtomic(statePath(), JSON.stringify(s));
        return { enabled: s.enabled };
    }

    return { dir, readState, readPacket, persist, setEnabled, writeAtomic, fs, path };
}

/* ------------------------------------------------------------------------ */
/* Public operations                                                        */
/* ------------------------------------------------------------------------ */

function createAjBooking(deps) {
    deps = deps || {};
    const store = createStore(deps);
    const pdf = deps.pdfForm || pdfForm;

    const enabledState = () => {
        const s = store.readState();
        if (!s || !s.enabled) fail('The Apache Junction booking packet is not enabled.');
        return s;
    };
    const cases = () => { if (!deps.caseForms) fail('Saving to the case is not available'); return deps.caseForms; };

    function status() {
        const s = store.readState();
        return { enabled: !!(s && s.enabled) };
    }

    async function enable() {
        const win = deps.getWindow && deps.getWindow();
        let res;
        try {
            res = await deps.dialog.showOpenDialog(win || undefined, {
                title: 'Choose the Apache Junction booking packet',
                filters: [{ name: 'PDF', extensions: ['pdf'] }],
                properties: ['openFile'],
            });
        } finally { try { if (deps.restoreFocus) deps.restoreFocus(); } catch (_) { /* ignore */ } }
        if (!res || res.canceled || !res.filePaths || !res.filePaths.length) return { canceled: true };
        if (store.fs.statSync(res.filePaths[0]).size > pdfForm.MAX_PDF_BYTES) fail('The PDF is too large');
        const bytes = store.fs.readFileSync(res.filePaths[0]);
        const template = await prepareTemplate(bytes);
        const sourceSha = crypto.createHash('sha256').update(bytes).digest('hex');
        const state = store.persist(template, sourceSha);
        return { enabled: true, pageCount: state.pageCount, fieldCount: state.fieldCount, splitFields: template.splitFields, fixedTextRemoved: template.fixedTextRemoved, warnings: template.warnings };
    }

    function disable() {
        return store.setEnabled(false);
    }

    async function inspect() {
        const s = enabledState();
        const bytes = store.readPacket(s);
        const meta = s.fields || {};
        const info = await pdf.inspect(bytes);
        info.fields = info.fields.map(f => {
            const m = meta[f.name] || {};
            const out = Object.assign({}, f, { originalName: m.originalName || f.name });
            if (m.label) out.label = m.label;
            return out;
        });
        return info;
    }

    async function pagePreview(r) {
        const pageNumber = r && r.page;
        if (!Number.isInteger(pageNumber) || pageNumber < 0 || pageNumber >= PACKET_PAGES) fail('Unknown packet page');
        const bytes = store.readPacket(enabledState());
        const mupdf = await loadMupdf();
        const doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
        let page, pix;
        try {
            page = doc.loadPage(pageNumber);
            const bounds = page.getBounds();
            const scale = 740 / (bounds[2] - bounds[0]);
            pix = page.toPixmap([scale, 0, 0, scale, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
            const width = pix.getWidth(), height = pix.getHeight();
            const transform = page.getTransform();
            const info = await pdf.inspect(bytes);
            const boxes = [];
            for (const field of info.fields) for (const box of (field.widgets || field.boxes || [])) {
                if (box.page !== pageNumber) continue;
                const [a,b,c,d,e,f] = transform;
                const corners = [[box.x,box.y],[box.x+box.width,box.y],[box.x,box.y+box.height],[box.x+box.width,box.y+box.height]]
                    .map(([x,y]) => [(a*x+c*y+e-bounds[0])*scale,(b*x+d*y+f-bounds[1])*scale]);
                const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
                boxes.push({ name: field.name, x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs)-Math.min(...xs), height: Math.max(...ys)-Math.min(...ys) });
            }
            return { dataBase64: Buffer.from(pix.asPNG()).toString('base64'), width, height, boxes };
        } finally {
            if (pix) pix.destroy();
            if (page) page.destroy();
            doc.destroy();
        }
    }

    function isLocked() { return !!(deps.caseForms && deps.caseForms.locked && deps.caseForms.locked()); }

    async function fill(r) {
        r = r && typeof r === 'object' && !Array.isArray(r) ? r : {};
        const mode = r.mode;
        if (!['open', 'case', 'saveAs'].includes(mode)) fail('Unknown save option');
        const values = deps.checkValues ? deps.checkValues(r.values) : (r.values || {});
        const caseNumber = deps.safeCaseNumber ? deps.safeCaseNumber(r.caseNumber) : (typeof r.caseNumber === 'string' ? r.caseNumber.trim() : null);
        if (mode === 'case' && !caseNumber) fail('Open a case first');
        const { bytes } = { bytes: store.readPacket(enabledState()) };
        // Locked check before any output (open, case or export).
        if (isLocked()) {
            fail('Unlock Field Security first — filled forms are saved encrypted with the case');
        }
        const out = await pdf.fill(bytes, values, { flatten: false });
        if (isLocked()) fail('Unlock Field Security first');
        const warnings = out.warnings.slice(0, 200);
        const fileName = deps.outputFileName ? deps.outputFileName(TITLE, r.nameHint, new Date()) : `${TITLE}.pdf`;
        if (mode === 'open') {
            await cases().openTemp(fileName, out.bytes);
            return { opened: true, filled: out.filled.length, warnings };
        }
        if (mode === 'case') {
            const saved = cases().save(caseNumber, fileName, out.bytes);
            return { fileName: saved.fileName, filled: out.filled.length, warnings };
        }
        const win = deps.getWindow && deps.getWindow();
        let res;
        try {
            res = await deps.dialog.showSaveDialog(win || undefined, {
                title: 'Save filled booking packet',
                defaultPath: fileName,
                filters: [{ name: 'PDF', extensions: ['pdf'] }],
            });
        } finally { try { if (deps.restoreFocus) deps.restoreFocus(); } catch (_) { /* ignore */ } }
        if (!res || res.canceled || !res.filePath) return { canceled: true };
        if (isLocked()) fail('Unlock Field Security first');
        (deps.writeFile || store.fs.writeFileSync)(res.filePath, out.bytes);
        return { filePath: res.filePath, filled: out.filled.length, warnings };
    }

    return { status, enable, disable, inspect, pagePreview, fill, prepareTemplate };
}

/* ------------------------------------------------------------------------ */
/* IPC                                                                      */
/* ------------------------------------------------------------------------ */

function registerIpc(ipcMain, deps) {
    const ops = createAjBooking(deps);
    const wrap = (fn) => async (...args) => {
        try { return Object.assign({ success: true }, await fn(...args)); } catch (e) {
            return { success: false, error: e && e.message ? e.message : String(e) };
        }
    };
    ipcMain.handle('aj-booking-status', wrap(async () => ops.status()));
    ipcMain.handle('aj-booking-enable', wrap(async () => ops.enable()));
    ipcMain.handle('aj-booking-disable', wrap(async () => ops.disable()));
    ipcMain.handle('aj-booking-inspect', wrap(async () => ops.inspect()));
    ipcMain.handle('aj-booking-page', wrap(async (_e, r) => ops.pagePreview(r)));
    ipcMain.handle('aj-booking-fill', wrap(async (_e, r) => ops.fill(r)));
}

module.exports = { registerIpc, createAjBooking, prepareTemplate: (bytes) => createAjBooking({}).prepareTemplate(bytes), GENERIC_RE, REQUIRED_FIELDS, FIXED_TEXT, PACKET_PAGES };
