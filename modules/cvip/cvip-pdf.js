/**
 * modules/cvip/cvip-pdf.js — prints an NCMEC CVIP submission on the official
 * May 2024 "Newly Identified Child Victim Submission" layout (main process;
 * pdf-lib), and the IPC that previews / prints / saves it.
 *
 *   buildCvipPdf(printModel, { now }) → Promise<Buffer>
 *       printModel = CvipModel.printable(submission). Victims are "Child N" only.
 *   registerCvipIpc(ipcMain, deps)
 *       deps: { caseForms (form-store createCaseForms: openTemp, locked), dialog,
 *               getWindow, restoreFocus, defaultDir, writeFile, exists, shell }
 *
 * The page is drawn from scratch in Helvetica (metric-compatible with the
 * form's Arial, so lines sit where the official form has them). Wording is the
 * official form's, except the case-initiation labels, which say CSAM. The blank
 * form's hints ("Enter # of images", "MM/DD/YYYY", ...) are never printed.
 * Nothing is sent anywhere; the renderer writes history and the audit entries.
 */
'use strict';

const nodePath = require('path');
const crypto = require('crypto');
const CvipModel = require('./cvip-model.js');

/* ── page geometry (points; "top" = distance from the top edge, as in the official render) ── */
const PAGE_W = 612, PAGE_H = 792;
const LEFT = 36, RIGHT = 577;
const TOP = 36, LIMIT = 733;            // content stays above the footer line (735)
const PITCH = 11.51;                    // the form's line pitch (10 pt Arial, single spacing)
const SIZE = 10, HEAD = 8;              // body text; table header text
const LINE_H = 10.5;                    // room one line needs
const ASC = 0.905;                      // Arial / Helvetica ascent: line top → baseline
const BOX = 8, BOX_BEFORE = 13.5;       // checkbox square; its left edge sits this far before the label
const FOOT_TOP = 735, VERSION_X = 426;
const CELL_PITCH = 10.4, HEAD_PITCH = 9;

/* ── official wording (May 2024) ── */
const ADDRESS = ['U.S. Postal Inspector Liaison', 'USPIS/NCMEC', 'Post Office Box 320401', 'Alexandria, VA  22320-4401'];
const TITLE = 'NEWLY IDENTIFIED CHILD VICTIM SUBMISSION';
const ENCLOSED = [
    'Enclosed please find material related to a newly identified child victim that we wish to have entered into NCMEC\u2019s',
    'clearinghouse of identified victim information.  At the time of this submission, all material contained within has been',
    'lawfully obtained through proper investigation and search procedures.  It is the understanding of the submitting agent that',
    'files will be reviewed to determine any known distribution through hash comparison, image/video matching technology',
    'and visual review by NCMEC analysts.  Should information pertaining distribution be determined by NCMEC,',
    'supplemental reports and details will be provided back to the submitting agent.  Additionally, if deemed applicable and',
    'resulting from the review of this material, NCMEC can offer recovery services, including victim notification, therapeutic',
    'referral services, and restitution support to child victims, their families, and their private counsel.'
];
const FAMILY = [
    'NCMEC\u2019s Family Advocacy Division is comprised of dedicated child and family advocates offering families crisis',
    'intervention, emotional support, referrals to local mental health professionals, and a peer connection resource called TEAM',
    'HOPE. NCMEC can also assist families in reducing content online and navigating the legal system for victims seeking',
    'restitution.'
];
const STATS = [
    'The below information is requested for statistics purposes to help inform NCMEC resource information towards public',
    'awareness, education on, and prevention of child sexual exploitation:'
];

/* Tables: column widths from the form's DOCX grid (twips), header lines per cell. */
const TABLE_X = 36.8;
const RP_TABLE = {
    widths: [2386, 773, 1215, 3016, 3061], headH: 19.2, headPad: 0.6, rowMin: 12, minRows: 3,
    header: [['Name & Gender', '(Add more rows as necessary)'], ['DOB'], ['', 'Ethnicity'],
        ['Email/Screenname/Social Networking', 'Sites/IP Addresses/Other'], { bold: true, lines: ['Relationship of Offender to Victim(s)*'] }]
};
const CHILD_TABLE = {
    widths: [1530, 1260, 1260, 1080, 1530, 1620, 1260], headH: 28.2, headPad: 0.8, rowMin: 12, minRows: 2,
    header: [['Child', '(Add more rows', 'as necessary)'], ['DOB'], ['Gender'], ['Ethnicity'],
        ['Age Range of', 'child when media', 'was produced'], ['Corresponding', 'files/folder names'], ['Current zip', 'code']]
};
const DEVICE_TABLE = {
    widths: [2790, 2790], headH: 32, headPad: 5.6, rowMin: 13, minRows: 2, headSize: 8.8,
    header: [['Device Make', '(Add more rows as necessary)'], ['Device Model']]
};

/* ── text helpers (Helvetica is WinAnsi: keep Latin-1, swap typographic characters) ── */
const SWAP = { '\u2018': "'", '\u2019': "'", '\u201a': "'", '\u201c': '"', '\u201d': '"', '\u201e': '"',
    '\u2013': '-', '\u2014': '-', '\u2212': '-', '\u2026': '...', '\u2022': '-', '\u2192': '->', '\u00a0': ' ', '\t': ' ', '\r': '' };
function pdfText(s) {
    let out = '';
    for (const ch of String(s == null ? '' : s)) {
        if (SWAP[ch] !== undefined) { out += SWAP[ch]; continue; }
        const c = ch.codePointAt(0);
        if (ch === '\n' || (c >= 0x20 && c <= 0x7e) || (c >= 0xa1 && c <= 0xff)) { out += ch; continue; }
        const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
        out += /^[\x20-\x7e]+$/.test(base) ? base : '?';
    }
    return out;
}
function wrap(text, font, size, width) {
    const lines = [];
    for (const para of pdfText(text).split('\n')) {
        const words = para.split(/ +/).filter(Boolean);
        if (!words.length) { lines.push(''); continue; }
        let line = '';
        for (let w of words) {
            while (font.widthOfTextAtSize(w, size) > width) {
                let n = w.length - 1;
                while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
                if (line) { lines.push(line); line = ''; }
                lines.push(w.slice(0, n));
                w = w.slice(n);
            }
            const cand = line ? line + ' ' + w : w;
            if (font.widthOfTextAtSize(cand, size) <= width) line = cand;
            else { if (line) lines.push(line); line = w; }
        }
        if (line) lines.push(line);
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
}
const s = (v) => (v == null ? '' : String(v)).trim();
const arr = (v) => (Array.isArray(v) ? v : []);

/* ── the page writer: a cursor that flows lines, bars, checkboxes and tables ── */
function createWriter(doc, F, rgb) {
    const BLACK = rgb(0, 0, 0), ORANGE = rgb(1, 0.7529, 0);
    const W = { page: null, y: TOP, pages: [] };
    const base = (top, size) => PAGE_H - (top + ASC * size);

    W.newPage = () => { W.page = doc.addPage([PAGE_W, PAGE_H]); W.pages.push(W.page); W.y = TOP; };
    W.index = () => W.pages.length - 1;
    W.atTop = () => W.y <= TOP + 0.01;
    W.need = (h) => { if (W.y + h > LIMIT && !W.atTop()) W.newPage(); };

    W.text = (str, x, top, font, size) => {
        const t = pdfText(str);
        if (!t) return 0;
        W.page.drawText(t, { x, y: base(top, size || SIZE), size: size || SIZE, font: font || F.r, color: BLACK });
        return (font || F.r).widthOfTextAtSize(t, size || SIZE);
    };
    W.underline = (x, top, w, size) => {
        const by = base(top, size || SIZE) - 1.3;
        W.page.drawLine({ start: { x, y: by }, end: { x: x + w, y: by }, thickness: 0.5, color: BLACK });
    };
    /* runs: [{ t, f: 'r'|'b'|'i'|'bi', u, x }] drawn left to right on one line. Returns the end x. */
    W.runs = (list, x0, top) => {
        let x = x0;
        for (const r of list) {
            if (r.x != null) x = r.x;
            const font = F[r.f || 'r'];
            const t = pdfText(r.t);
            const w = font.widthOfTextAtSize(t, SIZE);
            if (t.trim()) {
                W.page.drawText(t, { x, y: base(top, SIZE), size: SIZE, font, color: BLACK });
                if (r.u) {
                    const lead = t.length - t.trimStart().length;
                    const lw = font.widthOfTextAtSize(t.slice(0, lead), SIZE);
                    W.underline(x + lw, top, font.widthOfTextAtSize(t.trim(), SIZE), SIZE);
                }
            }
            x += w;
        }
        return x;
    };
    W.line = (list, opts) => {
        const o = opts || {};
        W.need(LINE_H + (o.keep || 0) * PITCH);
        const end = W.runs(list, o.x != null ? o.x : LEFT, W.y);
        W.y += PITCH;
        return end;
    };
    W.blank = (force) => { if (!force && W.atTop()) return; W.y += PITCH; };

    W.bar = (title) => {
        W.need(LINE_H + 2 * PITCH);
        W.page.drawRectangle({ x: LEFT - 1, y: PAGE_H - (W.y + 10.6), width: RIGHT - LEFT + 2, height: 10.9, color: ORANGE });
        W.text(title, LEFT, W.y, F.b);
        W.y += PITCH;
    };

    W.box = (labelX, top, on) => {
        const x = labelX - BOX_BEFORE, yb = PAGE_H - (top + 1.2 + BOX);
        W.page.drawRectangle({ x, y: yb, width: BOX, height: BOX, borderColor: BLACK, borderWidth: 0.6 });
        if (on) {
            const i = 1.6;
            W.page.drawLine({ start: { x: x + i, y: yb + i }, end: { x: x + BOX - i, y: yb + BOX - i }, thickness: 0.9, color: BLACK });
            W.page.drawLine({ start: { x: x + i, y: yb + BOX - i }, end: { x: x + BOX - i, y: yb + i }, thickness: 0.9, color: BLACK });
        }
    };
    /* A line of checkboxes, optionally after a question: boxes = [{ label, x, on }]. */
    W.checks = (lead, boxes, opts) => {
        W.need(LINE_H + ((opts && opts.keep) || 0) * PITCH);
        if (lead && lead.length) W.runs(lead, LEFT, W.y);
        for (const b of boxes) { W.box(b.x, W.y, !!b.on); W.text(b.label, b.x, W.y); }
        W.y += PITCH;
    };

    /* "Label: value" with the value wrapping under itself. */
    W.field = (label, value, opts) => {
        const o = opts || {};
        const lf = F[o.lf || 'r'];
        const x = o.x != null ? o.x : LEFT;
        const lab = pdfText(label);
        let vx = x + lf.widthOfTextAtSize(lab + '  ', SIZE);
        let lines = s(value) ? wrap(value, F.r, SIZE, RIGHT - vx) : [];
        let firstOwnLine = false;
        if (vx > 380 && lines.length) { vx = x + 18; lines = wrap(value, F.r, SIZE, RIGHT - vx); firstOwnLine = true; }
        W.need(LINE_H);
        W.text(lab, x, W.y, lf);
        if (o.u) W.underline(x, W.y, lf.widthOfTextAtSize(lab, SIZE));
        if (!firstOwnLine && lines.length) W.text(lines.shift(), vx, W.y);
        W.y += PITCH;
        for (const ln of lines) { W.need(LINE_H); W.text(ln, vx, W.y); W.y += PITCH; }
    };

    /* The form's ➢ bullet, drawn (Helvetica has no such glyph). */
    W.arrow = (list) => {
        W.need(LINE_H);
        const top = W.y, x = 60;
        W.page.drawSvgPath('M 0 0 L 6.4 3.3 L 0 6.6 L 1.8 3.3 Z', { x, y: PAGE_H - (top + 1.8), color: BLACK });
        W.runs(list, 72, top);
        W.y += PITCH;
    };

    /* Small caps the way the form sets its title: initials at full size, the rest smaller capitals. */
    W.smallCaps = (str, x, top) => {
        const small = SIZE * 0.8;
        let cx = x;
        const words = pdfText(str).split(' ');
        words.forEach((wd, i) => {
            if (i) cx += F.r.widthOfTextAtSize(' ', SIZE);
            if (!wd) return;
            W.page.drawText(wd[0], { x: cx, y: base(top, SIZE), size: SIZE, font: F.r, color: BLACK });
            cx += F.r.widthOfTextAtSize(wd[0], SIZE);
            const rest = wd.slice(1).toUpperCase();
            if (rest) {
                W.page.drawText(rest, { x: cx, y: base(top, SIZE), size: small, font: F.r, color: BLACK });
                cx += F.r.widthOfTextAtSize(rest, small);
            }
        });
        return cx;
    };

    /* Tables: borders like the form's, header repeated when a table breaks across pages. */
    W.table = (def, rows) => {
        const widths = def.widths.map((tw) => tw / 20);
        const xs = []; let acc = TABLE_X;
        widths.forEach((w) => { xs.push(acc); acc += w; });
        const heads = def.header.map((h) => (Array.isArray(h) ? { lines: h, bold: false } : h));
        const maxLines = Math.max(...heads.map((h) => h.lines.length));
        const maxRowLines = Math.floor((LIMIT - TOP - def.headH - 4) / CELL_PITCH);
        const rect = (x, top, w, h) => W.page.drawRectangle({ x, y: PAGE_H - (top + h), width: w, height: h, borderColor: BLACK, borderWidth: 0.5 });
        const drawHeader = () => {
            const top = W.y;
            heads.forEach((h, i) => {
                rect(xs[i], top, widths[i], def.headH);
                const n = h.lines.length;
                const startTop = (n === 1 && maxLines > 1)
                    ? top + (def.headH - HEAD_PITCH) / 2
                    : top + def.headPad;
                h.lines.forEach((ln, k) => {
                    const t = pdfText(ln);
                    if (!t) return;
                    const font = h.bold ? F.b : F.r;
                    const hs = def.headSize || HEAD;
                    const tw = font.widthOfTextAtSize(t, hs);
                    W.text(t, xs[i] + (widths[i] - tw) / 2, startTop + k * HEAD_PITCH, font, hs);
                });
            });
            W.y += def.headH;
        };
        // A cell whose longest word does not fit (a DOB in the narrow DOB column) prints smaller, down to 6 pt.
        const fitSize = (text, w) => {
            const words = pdfText(text).split(/\s+/).filter(Boolean);
            const longest = Math.max(0, ...words.map((x) => F.r.widthOfTextAtSize(x, SIZE)));
            return longest > w - 3 ? Math.max(6, Math.floor(SIZE * (w - 3) / longest * 10) / 10) : SIZE;
        };
        const prepared = rows.map((cells) => {
            const sizes = widths.map((w, i) => fitSize(s(cells[i]), w));
            const lines = widths.map((w, i) => wrap(s(cells[i]), F.r, sizes[i], w - 3).slice(0, maxRowLines));
            const h = Math.max(def.rowMin, ...lines.map((l, i) => l.length * (sizes[i] + 0.4) + 1.6));
            return { lines, sizes, h };
        });
        while (prepared.length < def.minRows) prepared.push({ lines: widths.map(() => []), sizes: widths.map(() => SIZE), h: def.rowMin });
        W.need(def.headH + prepared[0].h);
        drawHeader();
        for (const row of prepared) {
            if (W.y + row.h > LIMIT) { W.newPage(); drawHeader(); }
            const top = W.y;
            row.lines.forEach((cell, i) => {
                rect(xs[i], top, widths[i], row.h);
                const size = row.sizes[i];
                cell.forEach((ln, k) => {
                    const tw = F.r.widthOfTextAtSize(ln, size);
                    W.text(ln, xs[i] + (widths[i] - tw) / 2, top + 0.4 + (SIZE - size) * 0.5 + k * (size + 0.4), F.r, size);
                });
            });
            W.y += row.h;
        }
    };
    return W;
}

/* ── the three pages ── */
async function buildCvipPdf(printModel, opts) {
    const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
    const now = (opts && opts.now instanceof Date) ? opts.now : new Date();
    const pm = printModel && typeof printModel === 'object' ? printModel : CvipModel.printable(CvipModel.normalize({}));
    const sub = pm.submission || {}, pri = pm.primary || {}, ci = pm.caseInfo || {}, ai = pm.additionalInfo || {};
    const vs = pm.victimSpecialist || {}, cac = pm.cac || {};

    const doc = await PDFDocument.create();
    const F = {
        r: await doc.embedFont(StandardFonts.Helvetica),
        b: await doc.embedFont(StandardFonts.HelveticaBold),
        i: await doc.embedFont(StandardFonts.HelveticaOblique),
        bi: await doc.embedFont(StandardFonts.HelveticaBoldOblique)
    };
    // Neutral properties: never a victim, reported person or Child # label.
    doc.setTitle('CVIP Newly Identified Child Victim Submission');
    doc.setSubject('NCMEC CVIP submission form, version ' + CvipModel.FORM_VERSION);
    doc.setAuthor('');
    doc.setKeywords([]);
    doc.setCreator('V.I.P.E.R.');
    doc.setProducer('V.I.P.E.R.');
    doc.setCreationDate(now);
    doc.setModificationDate(now);

    const W = createWriter(doc, F, rgb);
    const on = (list, key) => arr(list).indexOf(key) >= 0;
    const yesNo = (val, xs) => [{ label: 'Yes', x: xs[0], on: val === 'yes' }, { label: 'No', x: xs[1], on: val === 'no' }];
    const preferred = (val) => [{ label: 'Phone', x: 184.5, on: val === 'phone' }, { label: 'Email', x: 265.5, on: val === 'email' }];
    const listserv = (val) => [{ label: 'Yes', x: 270.5, on: val === 'yes' }, { label: 'No', x: 307.5, on: val === 'no' },
        { label: 'Already subscribed', x: 340.5, on: val === 'already' }];
    const LISTSERV_Q = [{ t: 'Would you like to be added to the CVIP listserv?' }];
    const poc = (p) => {
        W.field('Name:', p.name);
        W.field('Agency:', p.agency);
        W.field('Mailing Address:', p.address);
        W.field('Phone Number:', p.phone);
        W.field('Email Address:', p.email);
        W.checks([{ t: 'Preferred method of contact?' }], preferred(p.preferred));
    };

    /* Page 1 — address, attestation, Submission Information, Point of Contact */
    W.newPage();
    ADDRESS.forEach((a) => W.line([{ t: a }]));
    W.blank();
    W.need(LINE_H); W.text('RE:', LEFT, W.y); W.smallCaps(TITLE, 72, W.y); W.y += PITCH;
    W.blank();
    ENCLOSED.forEach((l) => W.line([{ t: l }]));
    W.blank();
    W.line([{ t: 'This template form should be included as a hard-copy enclosure with the submission', f: 'b' }, { t: '. ' },
        { t: 'When possible, please also', f: 'i', u: true }]);
    W.line([{ t: 'include this document electronically as a pdf file on the submitted media.', f: 'i', u: true }]);
    W.blank();
    W.bar('Submission Information:');
    W.line([{ t: 'Submission Information:', f: 'b', u: true }]);
    W.field('# of images submitted:', sub.images);
    W.field('# of videos submitted:', sub.videos);
    W.field('Type and Number of Media:', sub.media);
    W.arrow([{ t: 'If you are submitting a hard drive, please do so in an antistatic bag', f: 'i' }]);
    W.field('Operation, if applicable:', sub.operation);
    W.field('Date Media Seized by Law Enforcement:', sub.dateSeized);
    W.blank();
    W.checks([{ t: 'Does this submission contain Possible GAI (Generative Artificial Intelligence) Files?', f: 'b', u: true }],
        yesNo(sub.gai, [473.5, 517.5]));
    W.field('If yes, # of GAI files submitted:', sub.gaiCount);
    W.line([{ t: 'When possible, please include this content in a separate folder from other submitted images/videos', f: 'i' }]);
    W.blank();
    W.bar('Point of Contact Information:');
    W.line([{ t: 'Contact Information for this series*', f: 'b', u: true }], { keep: 1 });
    W.line([{ t: 'Primary Point of Contact**', f: 'b' }], { keep: 1 });
    poc(pri);
    W.line([{ t: '*Please add as many Points of Contacts as necessary', f: 'i' }]);
    W.line([{ t: '**If you are submitting this case on behalf of the investigating case agent, please list the point of contact information for', f: 'i' }]);
    W.line([{ t: 'the case agent.', f: 'i' }]);
    W.blank();
    W.checks(LISTSERV_Q, listserv(pri.listserv));
    W.line([{ t: 'The listserv sends out only a handful of emails per year, pertaining to important program updates and news.', f: 'i' }]);
    const adds = arr(pm.additional).length ? arr(pm.additional) : [{}];
    adds.forEach((a, i) => {
        W.blank();
        W.line([{ t: 'Additional Point of Contact' + (i ? ' (' + (i + 1) + ')' : ''), f: 'b', u: true }], { keep: 2 });
        poc(a);
        W.checks([{ t: 'Additional POC will serve as:' }],
            [{ label: 'Secondary', x: 184.5, on: a.servesAs === 'secondary' }, { label: 'Alternate', x: 265.5, on: a.servesAs === 'alternate' }]);
        W.blank();
        W.checks(LISTSERV_Q, listserv(a.listserv));
    });

    /* Page 2 — Case Information, Reported Person, Child Victim, Services for Survivors */
    W.newPage();
    const caseInfoPage = W.index();
    W.bar('Case Information:');
    W.field('Case Number:', ci.caseNumber);
    W.field('Jurisdiction of production of files:', ci.jurisdiction);
    W.field('Zip code of jurisdiction of production:', ci.zip);
    W.field('Date identified by LEA:', ci.dateIdentified);
    W.field('Number of child victims:', ci.childCount);
    {
        W.need(LINE_H);
        const lab = 'Date range of when media was produced:';
        let x = LEFT + W.text(lab, LEFT, W.y) + F.r.widthOfTextAtSize('  ', SIZE);
        x += Math.max(W.text(s(ci.rangeFrom), x, W.y), s(ci.rangeFrom) ? 0 : 52);
        x += F.r.widthOfTextAtSize('  ', SIZE);
        x += W.text('to', x, W.y) + F.r.widthOfTextAtSize('  ', SIZE);
        W.text(s(ci.rangeTo), x, W.y);
        W.y += PITCH;
    }
    W.field('Approximate number of media files in series:', ci.approxFiles);
    W.line([{ t: 'Media type:' }], { keep: 1 });
    const MT = CvipModel.MEDIA_TYPES;
    for (let i = 0; i < MT.length; i += 2) {
        W.checks(null, MT.slice(i, i + 2).map((o, k) => ({ label: o.label, x: k ? 193.5 : 49.5, on: on(ci.media, o.key) })));
    }
    W.field('Known related CyberTipline/Technical Assistance reports:', ci.reports, { lf: 'b' });
    W.blank();
    W.bar('Reported Person Information (if applicable):');
    W.arrow([{ t: 'Please leave this section blank for cases of ', f: 'i' }, { t: 'Self-Production', f: 'bi' },
        { t: ', when the child created the exploitative', f: 'i' }]);
    W.line([{ t: 'images/videos on his/her own volition.', f: 'i' }], { x: 72 });
    W.arrow([{ t: 'Please complete this section for cases of ', f: 'i' }, { t: 'Online Enticement', f: 'bi' },
        { t: '. \u2018Reported Person\u201d is defined as the person(s)' }]);
    W.line([{ t: 'believed to have created or enticed the child to create the exploitative images/videos.' }], { x: 72 });
    W.line([{ t: 'Please do not provide any names for juvenile Reported Persons as CVIP does not maintain this information.' }], { keep: 3 });
    W.table(RP_TABLE, arr(pm.reportedPersons).map((r) => [r.nameGender, r.dob, r.ethnicity, r.accounts, r.relationship]));
    W.line([{ t: '*', f: 'b' }, { t: 'If reported person photos are included for cases involving multiple reported persons, please denote which photo', f: 'i' }]);
    W.line([{ t: 'corresponds to each listed reported person.', f: 'i' }]);
    W.blank();
    W.line([{ t: 'Child Victim Information (For Internal Records)', f: 'b', u: true }], { keep: 4 });
    W.line([{ t: 'Please do not provide victim\u2019s full name as CVIP does not maintain this information' }], { keep: 3 });
    W.table(CHILD_TABLE, arr(pm.children).map((c) => [c.label, c.dob, c.gender, c.ethnicity, c.ageRange, c.files, c.zip]));
    W.blank();
    W.line([{ t: 'Permission for certain case information (such as hash values and files) to be submitted to Interpol:' }], { keep: 1 });
    W.checks(null, yesNo(pm.interpol, [49.5, 193.5]));
    W.blank();
    W.line([{ t: 'Brief Case Summary', f: 'b', u: true }], { keep: 1 });
    W.line([{ t: 'Provide any additional, relevant case information below' }]);
    for (const ln of (s(pm.summary) ? wrap(pm.summary, F.r, SIZE, RIGHT - LEFT) : [''])) {
        if (ln) W.line([{ t: ln }]); else W.blank();     // the summary takes the form's empty typing line
    }
    W.bar('Services for Survivors');
    W.line([{ t: 'Permission to be contacted by NCMEC regarding further resources for the victim\u2019s family:' }], { keep: 1 });
    W.checks(null, yesNo(pm.familyContact, [49.5, 193.5]));
    FAMILY.forEach((l) => W.line([{ t: l, f: 'i' }]));
    W.blank();
    W.line([{ t: 'Victim Specialist Information:', u: true }], { keep: 2 });
    W.field('Name:', vs.name);
    W.field('Agency:', vs.agency);
    W.field('Phone Number:', vs.phone);
    W.field('Email Address:', vs.email);
    W.blank();
    W.line([{ t: 'Child Advocacy Center Information:', u: true }], { keep: 2 });
    W.field('Name:', cac.name);
    W.field('Phone Number:', cac.phone);
    W.field('Email Address:', cac.email);

    /* Page 3 — Additional Information (starts its own page when page 2 did not run over) */
    if (W.index() === caseInfoPage) { W.newPage(); W.blank(true); } else W.blank();
    W.bar('Additional Information:');
    STATS.forEach((l) => W.line([{ t: l, f: 'i' }]));
    W.blank();
    W.line([{ t: 'Check all that apply to the reported person:', f: 'b' }], { keep: 1 });
    W.checks(null, CvipModel.RP_FLAGS.map((o, k) => ({ label: o.label, x: k ? 157.5 : 49.5, on: on(ai.reportedPerson, o.key) })));
    W.blank();
    W.line([{ t: 'Distribution', f: 'b', u: true }], { keep: 2 });
    W.line([{ t: 'At this time and based on available information, is there confirmed or believed distribution of these files?' }], { keep: 1 });
    W.checks(null, yesNo(ai.distribution, [49.5, 85.5]));
    W.blank();
    W.line([{ t: 'Indicate applications used by the suspect to acquire/distribute files:' }], { keep: 1 });
    const AP = CvipModel.APPS, COLS = [49.5, 193.5, 337.5];
    for (let i = 0; i < AP.length; i += 3) {
        W.checks(null, AP.slice(i, i + 3).map((o, k) => ({ label: o.label, x: COLS[k], on: on(ai.apps, o.key) })));
    }
    {
        W.need(LINE_H);
        W.box(49.5, W.y, !!ai.otherTicked);
        const lab = 'Other:';
        const vx = 49.5 + W.text(lab, 49.5, W.y) + F.r.widthOfTextAtSize(' ', SIZE);
        const lines = s(ai.other) ? wrap(ai.other, F.r, SIZE, RIGHT - vx) : ['_______________'];
        W.text(lines.shift(), vx, W.y);
        W.y += PITCH;
        for (const ln of lines) { W.need(LINE_H); W.text(ln, vx, W.y); W.y += PITCH; }
    }
    W.blank();
    W.checks([{ t: 'Are you aware of files of the victim currently posted on public websites?' }], yesNo(ai.publicSites, [376.5, 414.5]));
    W.field('If so yes, please list URLs:', ai.urls);
    W.blank();
    W.line([{ t: 'Current Pending Charges (select all that apply)', f: 'b' }], { keep: 1 });
    const CX = [49.5, 127.5, 201.5, 273.5, 373.5, 440.5];
    W.checks(null, CvipModel.CHARGES.map((o, k) => ({ label: o.label, x: CX[k], on: on(ai.charges, o.key) })));
    W.blank();
    W.line([{ t: 'Devices Used in Production, Distribution and/or Possession of CSAM:', f: 'b' }], { keep: 4 });
    W.line([{ t: 'Enter make and model of device type (ex. Apple iPhone, Samsung Galaxy, etc.)' }], { keep: 3 });
    W.table(DEVICE_TABLE, arr(ai.devices).map((d) => [d.make, d.model]));
    W.blank();
    W.line([{ t: 'How was the Case Initiated?', f: 'b' }], { keep: 1 });
    CvipModel.INITIATION.forEach((o) => {
        const ticked = on(ai.initiation, o.key);
        if (o.key !== 'cybertip') { W.checks(null, [{ label: o.label, x: 49.5, on: ticked }]); return; }
        W.need(LINE_H);
        W.box(49.5, W.y, ticked);
        const lab = o.label + ':';
        const vx = 49.5 + W.text(lab, 49.5, W.y) + F.r.widthOfTextAtSize(' ', SIZE);
        const lines = s(ai.ctNumbers) ? wrap(ai.ctNumbers, F.r, SIZE, RIGHT - vx) : [];
        if (lines.length) W.text(lines.shift(), vx, W.y);
        W.y += PITCH;
        for (const ln of lines) { W.need(LINE_H); W.text(ln, vx, W.y); W.y += PITCH; }
    });
    W.blank();
    W.line([{ t: 'Does this case have any nexus to the United States Mail system:', f: 'b' }], { keep: 1 });
    W.checks(null, yesNo(ai.mail, [49.5, 121.5]));

    /* Footer on every page: "Page X of Y" left, form version right. */
    const total = W.pages.length;
    W.pages.forEach((pg, k) => {
        W.page = pg;
        W.text('Page ' + (k + 1) + ' of ' + total, LEFT, FOOT_TOP);
        W.text('version ' + (pm.formVersion || CvipModel.FORM_VERSION), VERSION_X, FOOT_TOP);
    });

    return Buffer.from(await doc.save());
}

/* ------------------------------------------------------------------------ */
/* IPC                                                                      */
/* ------------------------------------------------------------------------ */

/*
 * 'cvip-pdf'  r: { mode, submission, caseNumber, multi }  |  { mode: 'reveal', filePath, action }
 *   'preview' / 'print' → an unsaved temp copy opened in the PDF viewer (VIPER does not print directly)
 *   'saveAs'            → the save dialog; returns { fileName, filePath, sha256 }
 *   'reveal'            → open / show a file this session saved (nothing else)
 * Main re-checks the submission; anything blocking (a name that must not print) refuses.
 * Returns { ok, canceled?, error?, fileName?, filePath?, sha256? }.
 */
function registerCvipIpc(ipcMain, deps) {
    deps = deps || {};
    const saved = new Set();
    const fail = (msg) => { const e = new Error(msg); e.userMessage = true; throw e; };
    const exists = (p) => {
        try { return deps.exists ? !!deps.exists(p) : require('fs').existsSync(p); } catch (_) { return false; }
    };

    ipcMain.handle('cvip-pdf', async (_e, r) => {
        try {
            r = (r && typeof r === 'object' && !Array.isArray(r)) ? r : {};
            const mode = r.mode;
            if (!['preview', 'print', 'saveAs', 'reveal'].includes(mode)) fail('Unknown PDF option');

            if (mode === 'reveal') {
                const p = typeof r.filePath === 'string' ? r.filePath : '';
                if (!p || !saved.has(nodePath.resolve(p))) fail('That file was not saved by VIPER in this session.');
                if (!exists(p)) fail('The file is no longer there.');
                if (!deps.shell) fail('Opening files is not available');
                if (r.action === 'show') { deps.shell.showItemInFolder(p); return { ok: true }; }
                const err = await deps.shell.openPath(p);
                if (err) fail('Could not open the file: ' + err);
                return { ok: true };
            }

            if (!r.submission || typeof r.submission !== 'object') fail('There is no submission to print');
            const sub = CvipModel.normalize(JSON.parse(JSON.stringify(r.submission)));
            const chk = CvipModel.check(sub);
            if (chk.blocking.length) fail('The pre-export check found ' + chk.blocking.length + ' item' + (chk.blocking.length === 1 ? '' : 's') + ' that must be fixed first.');
            const now = new Date();
            const bytes = await buildCvipPdf(CvipModel.printable(sub), { now });
            const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
            const caseNumber = typeof r.caseNumber === 'string' ? r.caseNumber : '';
            const fileName = CvipModel.fileName(caseNumber || CvipModel.printable(sub).caseInfo.caseNumber, now, sub.number, !!r.multi);

            if (mode === 'preview' || mode === 'print') {
                const cf = deps.caseForms;
                if (!cf || typeof cf.openTemp !== 'function') fail('Opening files is not available');
                if (typeof cf.locked === 'function' && cf.locked()) fail('Unlock Field Security first');
                await cf.openTemp(fileName, bytes);
                return { ok: true, fileName, sha256 };
            }

            const dir = (typeof deps.defaultDir === 'function' && deps.defaultDir()) || '';
            const suggested = dir ? CvipModel.uniqueName(fileName, (n) => exists(nodePath.join(dir, n))) : fileName;
            const win = deps.getWindow && deps.getWindow();
            let res;
            try {
                res = await deps.dialog.showSaveDialog(win || undefined, {
                    title: 'Save CVIP submission PDF',
                    defaultPath: dir ? nodePath.join(dir, suggested) : suggested,
                    filters: [{ name: 'PDF', extensions: ['pdf'] }]
                });
            } finally { try { if (deps.restoreFocus) deps.restoreFocus(); } catch (_) { /* ignore */ } }
            if (!res || res.canceled || !res.filePath) return { ok: true, canceled: true };
            let target = res.filePath;
            if (!/\.pdf$/i.test(target)) target += '.pdf';
            (deps.writeFile || require('fs').writeFileSync)(target, bytes);
            saved.add(nodePath.resolve(target));
            return { ok: true, fileName: nodePath.basename(target), filePath: target, sha256 };
        } catch (e) {
            const msg = (e && e.userMessage) ? e.message : ('CVIP PDF error: ' + ((e && e.message) || e));
            return { ok: false, error: msg };
        }
    });
}

module.exports = { buildCvipPdf, registerCvipIpc, pdfText, wrap };
