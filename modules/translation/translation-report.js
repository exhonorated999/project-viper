/**
 * Translations in evidence reports (main process).
 * ─────────────────────────────────────────────────────────────────────────
 * When an investigator pushes flagged messages to Evidence with translation
 * on, the Mobile Parser sends a small request (which message has which
 * language, the report options). This module:
 *
 *   • reads each message's translation from the case's translation store
 *     (never from the renderer) and keeps it only when its source-text
 *     SHA-256 matches the text in the report — a snapshot that goes into
 *     report.json;
 *   • renders every message as a bilingual block: the original as recorded,
 *     always, and the English machine translation beside it (or under it),
 *     with "Machine translation · not certified", the engine and pack, and
 *     the source location;
 *   • adds a translation summary to the report header (engine, packs with
 *     their SHA-256, counts, "Translations as of …");
 *   • repeats the legend at the top and the court caveat at the bottom of
 *     every printed page (table header / footer groups), so the HTML and the
 *     PDF made from it say the same thing;
 *   • embeds Noto Sans SC / TC (SIL OFL), cut down to the characters in the
 *     report with HarfBuzz, so Chinese prints on a computer with no CJK
 *     fonts. Characters in neither font are counted and named in the report.
 *
 * Nothing here interprets the messages. Translation off → no request → the
 * report is the original only, as before.
 */
'use strict';

const CAVEAT = 'Machine translation for investigative use only; not a certified translation. ' +
    'A certified translation by a qualified translator is required before this content is relied on in court.';
const LABEL = 'Machine translation · not certified';
const LABEL_CORRECTED = 'Machine translation, corrected by investigator · not certified';
const DIFF_LEGEND = 'Struck-through words were removed from the machine output by the investigator. Bold underlined words were added by the investigator.';
const WordDiff = require('./word-diff.js');
const FORMAT = 'viper-translation-report';
const MAX_TEXT = 20000;               // same cut as translation-store / mp-translate (hash must match)
const MAX_ITEMS = 20000;              // per section
const LAYOUTS = ['side', 'stacked'];

// Noto Sans CJK region subsets (notofonts/noto-cjk, Sans/SubsetOTF), SIL OFL 1.1.
const FONTS = [
    { id: 'sc', family: 'VIPER Noto Sans SC', file: 'NotoSansSC-Regular.otf', name: 'Noto Sans SC',
      sha256: 'faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9' },
    { id: 'tc', family: 'VIPER Noto Sans TC', file: 'NotoSansTC-Regular.otf', name: 'Noto Sans TC',
      sha256: '5bab0cb3c1cf89dde07c4a95a4054b195afbcfe784d69d75c340780712237537' },
];

const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const str = (v, max) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max || 500);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const cut = (t) => { const s = String(t == null ? '' : t); return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s; };
const LANG_RX = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

/** Code points that need a CJK font (Han, kana, Hangul, CJK symbols, fullwidth forms). */
function needsCjk(cp) {
    return (cp >= 0x1100 && cp <= 0x11FF) || (cp >= 0x2E80 && cp <= 0x9FFF) || (cp >= 0xA960 && cp <= 0xA97F)
        || (cp >= 0xAC00 && cp <= 0xD7FF) || (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE10 && cp <= 0xFE1F)
        || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x20000 && cp <= 0x3FFFF);
}

// ─── request from the renderer ──────────────────────────────────────────

/**
 * Check and trim what the renderer sent. Returns null when there is nothing
 * usable (then the report is the original only).
 */
function sanitizeRequest(t) {
    if (!isObj(t) || typeof t.noteKey !== 'string' || !t.noteKey || t.noteKey.length > 2000) return null;
    const out = {
        noteKey: t.noteKey,
        layout: LAYOUTS.includes(t.layout) ? t.layout : 'side',
        engineLine: t.engineLine !== false,
        provenanceLine: t.provenanceLine !== false,
        notes: t.notes !== false,
        diff: t.diff !== false,
        pdf: t.pdf === true,
        createdBy: str(t.createdBy, 200),
        extraction: isObj(t.extraction) ? {
            label: str(t.extraction.label, 300), vendorLabel: str(t.extraction.vendorLabel, 100), sourcePath: str(t.extraction.sourcePath, 1000),
        } : { label: '', vendorLabel: '', sourcePath: '' },
        sections: {},
    };
    const secs = isObj(t.sections) ? t.sections : {};
    for (const sid of Object.keys(secs).slice(0, 20)) {
        const s = secs[sid];
        if (!isObj(s) || !isObj(s.items) || !/^[\w-]{1,40}$/.test(sid)) continue;
        const keyField = /^[\w]{1,40}$/.test(s.keyField || '') ? s.keyField : 'id';
        const items = {};
        for (const k of Object.keys(s.items).slice(0, MAX_ITEMS)) {
            const m = s.items[k];
            if (!isObj(m)) continue;
            const pv = isObj(m.provenance) ? m.provenance : {};
            const tm = isObj(m.time) ? m.time : {};
            items[k] = {
                rid: str(m.rid, 300),
                lang: LANG_RX.test(m.lang || '') || m.lang === 'und' ? m.lang : 'und',
                langBy: ['msg', 'thread', 'det'].includes(m.langBy) ? m.langBy : 'det',
                state: ['ok', 'en', 'none', 'pending', 'error'].includes(m.state) ? m.state : 'none',
                reason: str(m.reason, 300),
                time: { display: str(tm.display, 80), basis: str(tm.basis, 200) },
                thread: str(m.thread, 300), app: str(m.app, 100), dir: str(m.dir, 40),
                provenance: { vendorLabel: str(pv.vendorLabel, 100), sourcePath: str(pv.sourcePath, 1000), locator: str(pv.locator, 500) },
                note: out.notes ? str(m.note, 4000) : '',
            };
        }
        out.sections[sid] = { keyField, items };
    }
    return Object.keys(out.sections).length ? out : null;
}

// ─── snapshot (goes into report.json) ───────────────────────────────────

/**
 * Build the translation snapshot for a report.
 *   req        sanitizeRequest() output
 *   sections   { sectionId: items[] } exactly as the report shows them
 *   textOf     (sectionId, item) → the message text shown in the report
 *   doc        translation-store doc for req.noteKey (or null), current(doc, rid)
 *   correction (doc, rid, row) → { cur, earlier } investigator correction of that machine row (optional)
 *   loadError  why doc is null (e.g. Field Security locked), shown per message
 * Entries are aligned with the report's items (like citations). A corrected
 * entry keeps both texts: `text` = the investigator's English, `machineText`
 * = the machine output; the word-level difference is computed when rendered.
 */
function buildSnapshot(o) {
    const { req, sections, textOf, doc, current, textHash, packList, engine, langName, now } = o;
    const correctionOf = typeof o.correction === 'function' ? o.correction : null;
    const name = typeof langName === 'function' ? langName : (l) => l;
    const snap = {
        format: FORMAT, v: 1, asOf: now || new Date().toISOString(), caveat: CAVEAT, label: LABEL, labelCorrected: LABEL_CORRECTED,
        layout: req.layout, options: { engineLine: req.engineLine, provenanceLine: req.provenanceLine, notes: req.notes, diff: req.diff !== false },
        createdBy: req.createdBy, extraction: req.extraction,
        engine: engine ? { id: engine.id, version: engine.version, name: engine.name || engine.id } : null,
        packs: [], counts: { messages: 0, translated: 0, corrected: 0, notTranslated: 0, english: 0, notes: 0 }, sections: {},
    };
    const usedPacks = new Map();
    for (const sid of Object.keys(req.sections)) {
        const items = Array.isArray(sections && sections[sid]) ? sections[sid] : null;
        if (!items) continue;
        const R = req.sections[sid];
        snap.sections[sid] = items.map((item) => {
            const key = item && item[R.keyField] != null ? String(item[R.keyField]).trim() : '';
            const m = key ? R.items[key] : null;
            snap.counts.messages++;
            const text = String(textOf(sid, item) || '');
            if (!m) { snap.counts.notTranslated++; return { state: 'none', reason: 'no translation information was sent for this message', lang: 'und' }; }
            const base = {
                lang: m.lang, langName: m.lang === 'und' ? '' : name(m.lang), langBy: m.langBy,
                time: m.time, thread: m.thread, app: m.app, dir: m.dir, provenance: m.provenance,
            };
            if (m.note) { base.note = m.note; snap.counts.notes++; }
            if (m.state === 'en' || m.lang === 'en') { snap.counts.english++; return Object.assign(base, { state: 'en' }); }
            if (!text.trim()) { snap.counts.notTranslated++; return Object.assign(base, { state: 'none', reason: 'no text to translate' }); }
            const row = doc && m.rid ? current(doc, m.rid) : null;
            if (row && row.status === 'ok' && row.src === m.lang && typeof row.text === 'string') {
                const h = textHash(cut(text));
                if (row.h === h) {
                    snap.counts.translated++;
                    const pk = String(row.pack || '');
                    if (pk && !usedPacks.has(pk)) usedPacks.set(pk, row);
                    const out = Object.assign(base, {
                        state: 'ok', text: row.text, sourceSha256: h, pack: pk, packVersion: row.packVersion || '',
                        modelVersion: row.modelVersion || '', engine: row.engine || '', engineVersion: row.engineVersion || '',
                        jobId: row.jobId || '', translatedAt: row.at || '',
                    });
                    const c = correctionOf ? correctionOf(doc, m.rid, row) : null;
                    if (c && c.cur && typeof c.cur.text === 'string') {
                        snap.counts.corrected++;
                        out.machineText = row.text;
                        out.text = c.cur.text;
                        out.corrected = {
                            id: str(c.cur.id, 100), by: str(c.cur.by, 200), at: str(c.cur.at, 40), reason: str(c.cur.reason, 500),
                            earlier: (c.earlier || []).slice(-50).map(e => ({ by: str(e.by, 200), at: str(e.at, 40) })),
                        };
                    }
                    return out;
                }
                snap.counts.notTranslated++;
                return Object.assign(base, { state: 'none', reason: 'the text in this report differs from the text that was translated' });
            }
            snap.counts.notTranslated++;
            let reason = m.reason || '';
            if (!doc && o.loadError && (m.state === 'ok' || m.state === 'pending')) reason = o.loadError;
            else if (m.state === 'pending') reason = 'translation was still running when this report was made';
            else if (m.state === 'ok') reason = 'translation not found in the case';
            return Object.assign(base, { state: 'none', reason: reason || 'not translated' });
        });
    }
    for (const [pk, row] of usedPacks) {
        const at = pk.lastIndexOf('@');
        const packId = at > 0 ? pk.slice(0, at) : pk, version = at > 0 ? pk.slice(at + 1) : (row.packVersion || '');
        const b = (packList || []).find(p => p.packId === packId && p.version === version) || null;
        snap.packs.push({
            key: pk, packId, version, name: b ? b.displayName : packId, src: row.src, modelVersion: row.modelVersion || (b && b.modelVersion) || '',
            sha256: b ? b.sha256 : '', engine: row.engine || '', engineVersion: row.engineVersion || '',
        });
    }
    snap.packs.sort((a, b) => a.key.localeCompare(b.key));
    return snap;
}

// ─── HTML ───────────────────────────────────────────────────────────────

const fmtUtc = (iso) => {
    const s = String(iso || '');
    return /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(s) ? s.replace('T', ' ').slice(0, 19) + ' UTC' : s;
};
const engineName = (id, v) => (/^bergamot/i.test(String(id || '')) ? 'Bergamot' : String(id || 'engine')) + (v ? ' ' + v : '');

function legendText(snap) {
    const base = snap && snap.layout === 'stacked'
        ? 'Original: the message as recorded (top). English: machine translation made offline by VIPER (below), marked “' + LABEL + '”.'
        : 'Original: the message as recorded (left column). English: machine translation made offline by VIPER (right column), marked “' + LABEL + '”.';
    const corr = snap && snap.counts && snap.counts.corrected;
    if (!corr) return base;
    return base + ' English corrected by an investigator is marked “' + LABEL_CORRECTED + '”.'
        + (snap.options && snap.options.diff === false ? '' : ' ' + DIFF_LEGEND);
}

/** Translation summary for the report header. */
function summaryHtml(snap, fonts) {
    if (!snap) return '';
    const c = snap.counts;
    const rows = [
        ['Created by', snap.createdBy], ['Extraction', [snap.extraction.label, snap.extraction.vendorLabel].filter(Boolean).join(' · ')],
        ['Source', snap.extraction.sourcePath], ['Translations as of', fmtUtc(snap.asOf)],
        ['Messages', `${c.messages.toLocaleString()} · ${c.translated.toLocaleString()} translated${c.corrected ? ` (${c.corrected.toLocaleString()} corrected by an investigator)` : ''} · ${c.notTranslated.toLocaleString()} not translated · ${c.english.toLocaleString()} English`],
        ['Engine', snap.engine ? `${snap.engine.name} ${snap.engine.version} (${snap.engine.id}), on this computer, offline` : ''],
    ].filter(r => r[1]).map(r => `<div class="kv-row"><div class="kv-label">${esc(r[0])}</div><div class="kv-value">${esc(r[1])}</div></div>`).join('');
    const packs = snap.packs.length ? `<table class="tr-packs"><thead><tr><th>Language pack</th><th>Pack id / version</th><th>Model</th><th>Pack SHA-256</th></tr></thead><tbody>${
        snap.packs.map(p => `<tr><td>${esc(p.name)}</td><td><code>${esc(p.packId)}</code> ${esc(p.version)}</td><td>${esc(p.modelVersion || '—')}</td><td><code class="tr-hash">${esc(p.sha256 || 'not in this VIPER version\u2019s pack list')}</code></td></tr>`).join('')
    }</tbody></table>` : '<div class="tr-sub">No message in this report has a machine translation.</div>';
    const fontNote = fonts && fonts.note ? `<div class="tr-sub">${esc(fonts.note)}</div>` : '';
    return `<div class="tr-sumwrap"><h2>Translation</h2>
<div class="tr-summary">
  <div class="tr-caveat-box">${esc(CAVEAT)}</div>
  ${rows}
  ${packs}
  <div class="tr-sub">${esc(legendText(snap))} Every message shows its original. The language of each message was detected on this computer or set by the investigator, as stated under it.</div>
  ${fontNote}
</div></div>`;
}

/** Language line under a message. */
function langLine(e) {
    if (!e.lang || e.lang === 'und') return 'Language: not assigned';
    const by = e.langBy === 'msg' ? 'set by the investigator for this message' : e.langBy === 'thread' ? 'set by the investigator for this conversation' : 'detected on this computer';
    return `Language: ${e.langName || e.lang} (${by})`;
}

/**
 * Investigator correction under the English: the word-level change from the
 * machine output (computed here, never stored), who corrected it, when, why,
 * and earlier corrections. '' when the English is the machine output.
 */
function correctionHtml(e, opts) {
    const c = e && e.corrected;
    if (!c) return '';
    let diff = '';
    if (!opts || opts.diff !== false) {
        const ops = WordDiff.diff(String(e.machineText || ''), String(e.text || ''));
        diff = `<div class="tr-diff-h">Change from machine output</div>` + (WordDiff.same(ops)
            ? `<div class="tr-diff tr-diff-none">No word changes</div>`
            : `<div class="tr-diff">${WordDiff.toHtml(ops, { esc, delClass: 'tr-del', insClass: 'tr-ins' })}</div>`);
    }
    const line = `<div class="tr-corr-line">Corrected by ${esc(c.by || 'unknown user')} · ${esc(fmtUtc(c.at))} · Reason: ${c.reason ? esc(c.reason) : 'not given'} · Machine output retained in VIPER.</div>`;
    const earlier = Array.isArray(c.earlier) && c.earlier.length
        ? `<div class="tr-corr-line tr-corr-earlier">${c.earlier.length} earlier correction${c.earlier.length === 1 ? '' : 's'}: ${c.earlier.map(x => `${esc((x && x.by) || 'unknown user')}, ${esc(fmtUtc(x && x.at))}`).join('; ')}</div>`
        : '';
    return diff + line + earlier;
}

/**
 * One message as a bilingual block.
 *   n          item number (1-based)
 *   original   the message text as recorded (shown in the report)
 *   head       { author, time } from the report's own fields (fallbacks)
 *   extraHtml  attachments / source citation etc., already HTML
 */
function messageHtml({ n, entry, original, head, extraHtml, snap }) {
    const e = entry || { state: 'none', reason: 'no translation information', lang: 'und' };
    const h = head || {};
    const opts = (snap && snap.options) || {};
    const timeTxt = e.time && e.time.display ? e.time.display + (e.time.basis ? ` (${e.time.basis})` : '') : (h.time || '');
    const dirTxt = e.dir || h.dir || '';
    const headBits = [
        `<span class="tr-n">#${n}</span>`,
        dirTxt ? `<span class="tr-dir">${esc(dirTxt)}</span>` : '',
        h.author ? `<span class="msg-author">${esc(h.author)}</span>` : '',
        e.thread ? `<span class="tr-thread">Conversation: ${esc(e.thread)}</span>` : '',
        e.app ? `<span class="tr-app">${esc(e.app)}</span>` : '',
        `<span class="msg-time">${timeTxt ? esc(timeTxt) : 'time: no value'}</span>`,
    ].filter(Boolean).join('');
    const pv = e.provenance || {};
    const prov = opts.provenanceLine === false ? '' : `<div class="tr-prov">Source: ${esc(pv.vendorLabel || 'no value')} · ${esc(pv.sourcePath || 'no value')} · ${esc(pv.locator || 'no value')}</div>`;
    const origLang = (e.lang && e.lang !== 'und' && e.lang !== 'zh' ? ` lang="${esc(e.lang)}"` : '') + ' dir="auto"';
    const origTxt = String(original == null ? '' : original);
    const origBody = origTxt ? esc(origTxt) : '<em class="muted">(no text)</em>';
    let body;
    if (e.state === 'ok') {
        const engineLine = opts.engineLine === false ? '' : `<div class="tr-engine">${esc(engineName(e.engine, e.engineVersion))} · pack ${esc(String(e.pack || '').replace('@', ' '))}${e.modelVersion ? ' · model ' + esc(e.modelVersion) : ''}${e.jobId ? ' · job ' + esc(e.jobId) : ''}${e.translatedAt ? ' · translated ' + esc(fmtUtc(e.translatedAt)) : ''}</div>`;
        const label = e.corrected ? `<div class="tr-label tr-label-corr">${esc(LABEL_CORRECTED)}</div>` : `<div class="tr-label">${esc(LABEL)}</div>`;
        body = `<div class="tr-cols tr-${snap && snap.layout === 'stacked' ? 'stacked' : 'side'}">
            <div class="tr-col"><div class="tr-col-h">Original (${esc(e.langName || e.lang)})</div><div class="tr-text"${origLang}>${origBody}</div></div>
            <div class="tr-col"><div class="tr-col-h">English</div><div class="tr-text" lang="en">${esc(e.text)}</div>${label}${engineLine}${correctionHtml(e, opts)}</div>
          </div>`;
    } else if (e.state === 'en') {
        body = `<div class="tr-full"><div class="tr-text" lang="en">${origBody}</div><div class="tr-state">Language: English, no translation needed</div></div>`;
    } else {
        body = `<div class="tr-full"><div class="tr-col-h">Original${e.lang && e.lang !== 'und' ? ` (${esc(e.langName || e.lang)})` : ''}</div><div class="tr-text"${origLang}>${origBody}</div>
            <div class="tr-state">Not translated${e.reason ? ' · ' + esc(e.reason) : ''}</div></div>`;
    }
    const note = e.note && opts.notes !== false ? `<div class="tr-note"><b>Investigator note:</b> ${esc(e.note)}</div>` : '';
    const lang = e.state === 'en' ? '' : `<div class="tr-lang">${esc(langLine(e))}</div>`;
    return `<div class="msg tr-item">
        <div class="msg-head">${headBits}</div>
        ${prov}
        ${body}
        ${lang}
        ${note}
        ${extraHtml || ''}
      </div>`;
}

function css() {
    return `
  .tr-item { border-left-color: #374151; }
  .tr-n { font-weight: 700; color: #111827; }
  .tr-dir { font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: #374151; }
  .tr-thread, .tr-app { color: #374151; }
  .tr-prov { font-size: 11px; color: #4b5563; margin: 2px 0 6px; word-break: break-word; }
  .tr-cols.tr-side { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1px solid #9ca3af; }
  .tr-cols.tr-side > .tr-col + .tr-col { border-left: 1px solid #9ca3af; }
  .tr-cols.tr-stacked { border: 1px solid #9ca3af; }
  .tr-cols.tr-stacked > .tr-col + .tr-col { border-top: 1px solid #9ca3af; }
  .tr-col { padding: 6px 10px; min-width: 0; }
  .tr-col-h { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #374151; margin-bottom: 3px; }
  .tr-text { font-size: 14px; white-space: pre-wrap; word-break: break-word; }
  .tr-label { display: inline-block; margin-top: 6px; border: 1px solid #111827; padding: 1px 6px; font-size: 10px; font-weight: 700; color: #111827; }
  .tr-label.tr-label-corr { border: 3px double #111827; }
  .tr-diff-h { margin-top: 6px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #374151; }
  .tr-diff { font-size: 12px; white-space: pre-wrap; word-break: break-word; border: 1px dashed #9ca3af; padding: 3px 6px; margin-top: 2px; }
  .tr-diff s.tr-del { text-decoration: line-through; color: #374151; }
  .tr-diff b.tr-ins { font-weight: 700; color: #111827; }
  .tr-diff b.tr-ins u { text-decoration: underline; }
  .tr-diff-none { font-style: italic; color: #374151; }
  .tr-corr-line { margin-top: 4px; font-size: 10px; color: #111827; word-break: break-word; }
  .tr-corr-earlier { color: #4b5563; }
  .tr-engine { margin-top: 4px; font-size: 10px; color: #4b5563; word-break: break-word; }
  .tr-full { border: 1px solid #9ca3af; padding: 6px 10px; }
  .tr-state { margin-top: 5px; font-size: 11px; font-style: italic; color: #374151; }
  .tr-lang { margin-top: 4px; font-size: 10px; color: #4b5563; }
  .tr-note { margin-top: 6px; font-size: 12px; border-left: 3px double #6b7280; padding-left: 8px; white-space: pre-wrap; word-break: break-word; }
  .tr-summary { background: #fff; border: 1px solid #9ca3af; border-radius: 8px; padding: 12px 16px; font-size: 12px; }
  .tr-summary .kv-label { min-width: 150px; }
  .tr-caveat-box { border: 2px solid #111827; padding: 8px 10px; font-weight: 700; margin-bottom: 8px; color: #111827; }
  .tr-sub { margin-top: 8px; color: #374151; font-size: 11px; }
  table.tr-packs { margin-top: 8px; }
  code.tr-hash { word-break: break-all; font-size: 10px; }
  table.tr-page { width: 100%; border: 0; border-collapse: collapse; background: transparent; border-radius: 0; overflow: visible; margin: 0; }
  table.tr-page > thead > tr > td.tr-page-cell, table.tr-page > tfoot > tr > td.tr-page-cell, table.tr-page > tbody > tr > td.tr-page-cell {
    padding: 0; border: 0; font-size: inherit; vertical-align: top; background: transparent; }
  .tr-legend { font-size: 10px; color: #374151; border-bottom: 1px solid #9ca3af; padding: 0 0 4px; margin-bottom: 8px; }
  .tr-foot { font-size: 9.5px; color: #111827; border-top: 1px solid #9ca3af; padding: 4px 0 0; margin-top: 10px; }
  .tr-foot .tr-fontnote { color: #4b5563; }
  @media print { .tr-item { break-inside: avoid; } .tr-sumwrap > h2 { break-after: avoid; } .tr-summary, table.tr-page { break-inside: auto; }
    .tr-caveat-box, .tr-summary .kv-row, table.tr-packs tr, .tr-summary .tr-sub { break-inside: avoid; }
    table.tr-page > thead { display: table-header-group; } table.tr-page > tfoot { display: table-footer-group; } }`;
}

function fontFamilyCss(fonts) {
    const have = new Set(((fonts && fonts.faces) || []).map(f => f.id));
    if (!have.size) return '';
    const sc = have.has('sc') ? '"VIPER Noto Sans SC", ' : '';
    const tc = have.has('tc') ? '"VIPER Noto Sans TC", ' : '';
    const stack = (first) => `-apple-system, "Segoe UI", Roboto, ${first}sans-serif`;
    return `
  body { font-family: ${stack(sc + tc)}; }
  [lang="zh-Hant"] { font-family: ${stack(tc + sc)}; }`;
}

/**
 * Add the translation CSS, the embedded fonts, the summary and the per-page
 * legend + caveat to a finished report.
 *   summaryAt  a marker string in the html before which the summary goes
 *              (falls back to the top of the body)
 */
function decorate(html, snap, fonts, summaryAt) {
    if (!snap) return html;
    const style = `<style>${css()}${(fonts && fonts.css) || ''}${fontFamilyCss(fonts)}\n</style>`;
    // Function replacers only: report text may contain "$&" and friends.
    let out = String(html);
    out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, () => style + '\n</head>') : style + out;
    const summary = summaryHtml(snap, fonts);
    const at = summaryAt ? out.indexOf(summaryAt) : -1;
    if (at >= 0) out = out.slice(0, at) + summary + '\n' + out.slice(at);
    else out = out.replace(/<body([^>]*)>/i, (m) => m + '\n' + summary);
    const legend = `<div class="tr-legend">${esc(legendText(snap))}</div>`;
    const foot = `<div class="tr-foot">${esc(CAVEAT)}${fonts && fonts.note ? ` <span class="tr-fontnote">${esc(fonts.note)}</span>` : ''}</div>`;
    out = out.replace(/<body([^>]*)>/i, (m) => `${m}\n<table class="tr-page"><thead><tr><td class="tr-page-cell">${legend}</td></tr></thead><tfoot><tr><td class="tr-page-cell">${foot}</td></tr></tfoot><tbody><tr><td class="tr-page-cell">`);
    const end = out.toLowerCase().lastIndexOf('</body>');
    const close = '</td></tr></tbody></table>\n';
    out = end >= 0 ? out.slice(0, end) + close + out.slice(end) : out + close;
    return out;
}

// ─── fonts ──────────────────────────────────────────────────────────────

/** Parse a font's cmap (format 12 or 4) into sorted [start, end] ranges. */
function cmapRanges(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    const numTables = b.readUInt16BE(4);
    let cmap = -1;
    for (let i = 0; i < numTables; i++) {
        const r = 12 + i * 16;
        if (b.toString('latin1', r, r + 4) === 'cmap') { cmap = b.readUInt32BE(r + 8); break; }
    }
    if (cmap < 0) throw new Error('font has no cmap table');
    const n = b.readUInt16BE(cmap + 2);
    let best = -1, bestFmt = 0;
    for (let i = 0; i < n; i++) {
        const r = cmap + 4 + i * 8;
        const pid = b.readUInt16BE(r), eid = b.readUInt16BE(r + 2), off = cmap + b.readUInt32BE(r + 4);
        const fmt = b.readUInt16BE(off);
        const unicode = pid === 0 || (pid === 3 && (eid === 1 || eid === 10));
        if (!unicode) continue;
        if (fmt === 12 && bestFmt !== 12) { best = off; bestFmt = 12; }
        else if (fmt === 4 && !bestFmt) { best = off; bestFmt = 4; }
    }
    if (best < 0) throw new Error('font has no Unicode cmap');
    const out = [];
    if (bestFmt === 12) {
        const groups = b.readUInt32BE(best + 12);
        for (let g = 0; g < groups; g++) {
            const r = best + 16 + g * 12;
            out.push([b.readUInt32BE(r), b.readUInt32BE(r + 4)]);
        }
    } else {
        const segX2 = b.readUInt16BE(best + 6);
        const ends = best + 14, starts = ends + segX2 + 2;
        for (let s = 0; s < segX2 / 2; s++) {
            const e = b.readUInt16BE(ends + s * 2), st = b.readUInt16BE(starts + s * 2);
            if (st === 0xFFFF) continue;
            out.push([st, e]);
        }
    }
    out.sort((x, y) => x[0] - y[0]);
    return out;
}

function covers(ranges, cp) {
    let lo = 0, hi = ranges.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (cp < ranges[mid][0]) hi = mid - 1;
        else if (cp > ranges[mid][1]) lo = mid + 1;
        else return true;
    }
    return false;
}

/** Code points in a string that need a CJK font, sorted. */
function cjkCodePoints(text) {
    const set = new Set();
    for (const ch of String(text || '')) {
        const cp = ch.codePointAt(0);
        if (needsCjk(cp)) set.add(cp);
    }
    return Array.from(set).sort((a, b) => a - b);
}

/** Subset a font to the given code points with harfbuzz-subset.wasm. Returns a Buffer. */
function subsetFont(wasmModule, fontBuf, cps) {
    const inst = new WebAssembly.Instance(wasmModule, {});      // fresh memory per call; freed with the instance
    const ex = inst.exports;
    const ptr = ex.malloc(fontBuf.length);
    new Uint8Array(ex.memory.buffer).set(fontBuf, ptr);
    const blob = ex.hb_blob_create(ptr, fontBuf.length, 2 /* HB_MEMORY_MODE_WRITABLE */, 0, 0);
    const face = ex.hb_face_create(blob, 0);
    ex.hb_blob_destroy(blob);
    const input = ex.hb_subset_input_create_or_fail();
    if (!input) throw new Error('font subsetter could not start');
    const uset = ex.hb_subset_input_unicode_set(input);
    for (const cp of cps) ex.hb_set_add(uset, cp);
    const sub = ex.hb_subset_or_fail(face, input);
    ex.hb_subset_input_destroy(input);
    if (!sub) throw new Error('font subset failed');
    const outBlob = ex.hb_face_reference_blob(sub);
    const off = ex.hb_blob_get_data(outBlob, 0);
    const len = ex.hb_blob_get_length(outBlob);
    if (!off || !len) throw new Error('font subset is empty');
    const out = Buffer.from(new Uint8Array(ex.memory.buffer, off, len));   // copy out of wasm memory
    ex.hb_blob_destroy(outBlob);
    return out;
}

/**
 * Font service. deps: { fs, path, crypto, fontsDir, wasmPath }.
 * embed(text) → { faces:[{id,name,chars,bytes}], css, missing:[cp], note }
 */
function createReportFonts(deps) {
    const { fs, path, crypto } = deps;
    let wasm = null;
    const rangesCache = new Map();
    const getWasm = () => {
        if (!wasm) wasm = new WebAssembly.Module(fs.readFileSync(deps.wasmPath));
        return wasm;
    };
    const readFont = (f) => {
        const buf = fs.readFileSync(path.join(deps.fontsDir, f.file));
        const h = crypto.createHash('sha256').update(buf).digest('hex');
        if (h !== f.sha256) throw Object.assign(new Error(`${f.file} does not match the SHA-256 compiled into VIPER`), { code: 'FONT_HASH' });
        return buf;
    };
    function embed(text, opts) {
        const want = cjkCodePoints(text);
        const res = { faces: [], css: '', missing: [], note: '', errors: [] };
        if (!want.length) return res;
        const traditional = !!(opts && opts.traditional);
        const remaining = new Set(want);
        const order = traditional ? [FONTS[1], FONTS[0]] : [FONTS[0], FONTS[1]];
        const css = [];
        for (const f of order) {
            // With Traditional Chinese present both fonts get every character
            // they have ([lang="zh-Hant"] uses TC first, the rest SC first).
            if (!remaining.size && !traditional) break;
            let buf;
            try { buf = readFont(f); } catch (e) { res.errors.push(e.message); continue; }
            let ranges = rangesCache.get(f.id);
            if (!ranges) { ranges = cmapRanges(buf); rangesCache.set(f.id, ranges); }
            const mine = (traditional ? want : Array.from(remaining)).filter(cp => covers(ranges, cp));
            if (!mine.length) continue;
            let sub;
            try { sub = subsetFont(getWasm(), buf, mine); } catch (e) { res.errors.push(`${f.name}: ${e.message}`); continue; }
            for (const cp of mine) remaining.delete(cp);
            res.faces.push({ id: f.id, name: f.name, chars: mine.length, bytes: sub.length });
            css.push(`
  @font-face { font-family: "${f.family}"; src: url(data:font/otf;base64,${sub.toString('base64')}) format("opentype"); font-weight: 400; font-style: normal; }`);
        }
        res.css = css.join('');
        res.missing = Array.from(remaining);
        const parts = [];
        if (res.faces.length) parts.push(`Chinese and Japanese characters use embedded fonts (${res.faces.map(f => f.name).join(', ')}, SIL Open Font License).`);
        if (res.missing.length) parts.push(`${res.missing.length.toLocaleString()} character${res.missing.length === 1 ? ' is' : 's are'} not in the embedded font${res.faces.length > 1 ? 's' : ''} and print${res.missing.length === 1 ? 's' : ''} with this computer's fonts, if it has them.`);
        if (res.errors.length) parts.push('The embedded fonts could not be used (' + res.errors.join('; ') + '); Chinese prints with this computer\'s fonts, if it has them.');
        res.note = parts.join(' ');
        return res;
    }
    return { embed };
}

/** All the text a report shows, for choosing font characters. */
function textForFonts(html) {
    // Data URLs are ASCII; skipping them saves time on big image reports.
    return String(html || '').replace(/data:[^"')\s]{200,}/g, '');
}

module.exports = {
    CAVEAT, LABEL, LABEL_CORRECTED, DIFF_LEGEND, FORMAT, FONTS, MAX_TEXT,
    sanitizeRequest, buildSnapshot, messageHtml, correctionHtml, summaryHtml, legendText, decorate, css,
    cmapRanges, covers, cjkCodePoints, needsCjk, subsetFont, createReportFonts, textForFonts, esc,
};
