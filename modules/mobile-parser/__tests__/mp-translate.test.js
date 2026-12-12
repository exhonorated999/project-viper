/**
 * Mobile Parser message translation (mp-translate.js) — Node only, no DOM.
 * The UI mixin talks to the real case IPC handlers, the real translation
 * service and store (temp folder) and a fake engine. Example data only.
 * Run: node modules\mobile-parser\__tests__\mp-translate.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeCrypto = require('crypto');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms) {
    const end = Date.now() + (ms || 3000);
    while (Date.now() < end) { if (fn()) return true; await wait(10); }
    return false;
}

// ── renderer shims ───────────────────────────────────────────────────
const lsMap = new Map();
globalThis.localStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => lsMap.set(k, String(v)),
    removeItem: (k) => lsMap.delete(k),
};
if (!globalThis.crypto || !globalThis.crypto.subtle) globalThis.crypto = nodeCrypto.webcrypto;
const toasts = [];
globalThis.viperToast = (m, kind) => toasts.push({ m, kind });

// ── main process side: real service + IPC handlers ───────────────────
const { createTranslationStore } = require('../../translation/translation-store.js');
const { createTranslationService } = require('../../translation/translation-jobs.js');
const { registerCaseTranslationIpc } = require('../../translation/translation-ipc.js');
const { ENGINE } = require('../../translation/pack-list.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-mptr-'));
const events = [];
const listeners = new Set();
const host = {
    calls: [],
    async translate(texts, { src }) { host.calls.push({ n: texts.length, src }); return { texts: texts.map(t => 'EN(' + src + '):' + t) }; },
};
const packs = { list: async () => ({ packs: [
    { key: 'zh-Hans-en@1.0.0', src: 'zh-Hans', tgt: 'en', version: '1.0.0', enabled: true, displayName: 'Chinese (Simplified) → English', modelVersion: '1' },
    { key: 'zh-Hant-en@1.0.0', src: 'zh-Hant', tgt: 'en', version: '1.0.0', enabled: true, displayName: 'Chinese (Traditional) → English', modelVersion: '1' },
    { key: 'es-en@1.0.0', src: 'es', tgt: 'en', version: '1.0.0', enabled: true, displayName: 'Spanish → English', modelVersion: '1' },
] }) };
const store = createTranslationStore({ fs, path, crypto: nodeCrypto, casesDir: () => tmp, security: () => null });
const service = createTranslationService({
    store, host, packManager: packs, engine: ENGINE, batchSize: 2, saveEveryMs: 0,
    audit: (ev, data) => events.push({ ev, data }), emit: (p) => listeners.forEach(fn => fn(p)), user: () => 'tester',
});
const handlers = {};
registerCaseTranslationIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, service, {});
const call = (ch) => (a) => handlers[ch](null, a);
const catalog = [
    { key: 'zh-Hans-en@1.0.0', src: 'zh-Hans', tgt: 'en', sizeBytes: 40e6 },
    { key: 'es-en@1.0.0', src: 'es', tgt: 'en', sizeBytes: 20e6 },
    { key: 'vi-en@1.0.0', src: 'vi', tgt: 'en', sizeBytes: 30e6 },
];
globalThis.electronAPI = {
    translationCaseLoad: call('translation-case-load'),
    translationConfirm: call('translation-confirm'),
    translationDismiss: call('translation-dismiss'),
    translationOverride: call('translation-override'),
    translationSwitch: call('translation-switch'),
    translationJobStart: call('translation-job-start'),
    translationJobCancel: call('translation-job-cancel'),
    translationCorrect: call('translation-correct'),
    translationRevert: call('translation-correction-revert'),
    translationViewChanged: call('translation-view-changed'),
    translationPacksList: async () => ({ ok: true, catalog }),
    onTranslationJobProgress: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
};

// ── renderer modules ─────────────────────────────────────────────────
require('../mp-adapters.js');
require('../mp-ui.js');
require('../../translation/lang-detect.js');
globalThis.ViperWordDiff = require('../../translation/word-diff.js');
require('../mp-translate.js');
const UI = globalThis.MobileParserUI;
const A = globalThis.MobileParserAdapters;

// ── example extraction ───────────────────────────────────────────────
const TA = 'thread:alpha-77', TB = 'thread:bravo-88', TC = 'thread:charlie-99';
let n = 0;
const rec = (thread, text) => ({ recordId: 'message:' + (++n), kind: 'message', text, search: String(text).toLowerCase(),
    threadKey: thread, person: 'Example ' + thread.slice(7, 8), personKey: 'p:' + thread, dir: n % 2 ? 'in' : 'out',
    time: { ms: 1700000000000 + n * 60000 }, cells: { service: 'SMS' } });
const recs = [
    rec(TA, '我们明天见面吧'), rec(TA, '这个东西你收到了吗'), rec(TA, '你说什么时候还钱'), rec(TA, '我们明天见面吧'),
    rec(TB, 'Hola, ¿dónde estás? Te estoy esperando en el parque con mi hermano'), rec(TB, 'nos vemos mañana en la casa de mi madre'), rec(TB, '好'),
    rec(TC, 'See you tomorrow at the office, okay? I will bring the papers'), rec(TC, '😀👍'),
];
const R = (i) => recs[i - 1];
const threads = A.threadsOf(recs);
const threadOf = new Map(), threadByKey = new Map();
for (const t of threads) { threadByKey.set(t.key, t); for (const r of t.records) threadOf.set(r.recordId, t.key); }
const ext = { noteKey: 'cellebrite|c:/example/phone.ufdx', counts: { message: recs.length } };

const slot = { innerHTML: '', isConnected: true, classList: { remove() {} }, querySelector: () => null };
const detEl = { innerHTML: '' };
const u = Object.create(UI.prototype);
let chatPaints = 0;
Object.assign(u, {
    st: { view: 'list', thread: TA, selId: null },
    m: { caseId: 'case-example-1', caseNumber: 'EX-0001', loadRecords: async () => ({ records: recs }) },
    root: { isConnected: true, querySelector: (sel) => (sel === '[data-mp-trslot]' ? slot : sel === '[data-mp-trdet]' ? detEl : null) },
    _paintChat() { chatPaints++; },
    _listExt: ext, _all: recs, _rows: recs, _threadOf: threadOf, _threadByKey: threadByKey, _convoOn: true,
});
const btn = (attrs) => ({ getAttribute: (k) => (attrs && k in attrs ? attrs[k] : null) });
const input = (attr, value, checked) => ({ target: { value, checked, matches: (sel) => sel.split(',').some(s => s.trim() === '[' + attr + ']') } });
const html = (i) => u._msgTextHtml(R(i));

(async () => {
    // ── off ──
    u._convoLoadedExt(ext);
    ok('off: hint in the bar', /Offline translation is off/.test(slot.innerHTML) && /Settings › Language packs/.test(slot.innerHTML), slot.innerHTML);
    ok('off: original only', html(1) === '<div class="mp-msg-text">我们明天见面吧</div>', html(1));
    u._onClickExt('tr-hint-hide', btn());
    ok('off: hint can be hidden', slot.innerHTML === '' && lsMap.get('viperTranslationHintHidden') === '1');

    // ── on: suggestion ──
    lsMap.set('viperTranslationEnabled', 'true');
    u._convoLoadedExt(ext);
    await until(() => u._tr && u._tr.srv && u._tr.hashes && u._trCatalog);
    const T = u._tr;
    ok('detection ran', T.dets && T.dets.get(R(1).recordId).lang === 'zh-Hans' && T.dets.get(R(5).recordId).lang === 'es', T.dets && Array.from(T.dets.entries()));
    ok('suggestion with real counts', /Suggested language: <b>Chinese \(Simplified\)<\/b>, found in 4 messages across 1 thread\./.test(slot.innerHTML), slot.innerHTML);
    ok('suggestion: uncertain messages counted', /2 messages have no language assigned \(1 emoji-only, 1 very short\)/.test(slot.innerHTML), slot.innerHTML);
    ok('suggestion: pack ready shown', /language pack ready/.test(slot.innerHTML));
    ok('suggestion: Confirm / Change… / Not now', /data-mp-act="tr-confirm"/.test(slot.innerHTML) && /tr-change/.test(slot.innerHTML) && /tr-dismiss/.test(slot.innerHTML));
    ok('nothing translated before confirm', host.calls.length === 0);
    ok('before confirm: no state line under messages', !/mp-tr-state/.test(html(1)) && /lang="zh-Hans"/.test(html(1)), html(1));
    ok('no job, no case data in audit yet', events.length === 0, events);

    // ── change + confirm ──
    u._onClickExt('tr-change', btn());
    ok('change: lists the languages with checkboxes', /data-mp-trlang value="zh-Hans" checked/.test(slot.innerHTML) && /data-mp-trlang value="es"/.test(slot.innerHTML), slot.innerHTML);
    u._onChangeExt(input('data-mp-trlang', 'es', true));
    ok('change: both picked', /Confirm Chinese \(Simplified\), Spanish/.test(slot.innerHTML), slot.innerHTML);
    await u._onClickExt('tr-confirm', btn());
    ok('confirm stored', T.srv.confirm && T.srv.confirm.langs.join() === 'zh-Hans,es', T.srv.confirm);
    const ce = events.find(e => e.ev === 'TRANSLATION_LANGUAGES_CONFIRMED');
    ok('confirm audited with counts', ce && ce.data.languages.join() === 'zh-Hans,es' && ce.data.counts['zh-Hans'] === 4 && ce.data.suggested === 'zh-Hans', ce);
    ok('confirm does not start a job', host.calls.length === 0 && !events.some(e => /JOB/.test(e.ev)));
    ok('confirmed bar: Translate all (6)', /Translate all \(6\)/.test(slot.innerHTML), slot.innerHTML);
    ok('confirmed bar: label not certified', /not certified/.test(slot.innerHTML));
    ok('confirmed: reason under message', /not translated · no translation job run yet/.test(html(1)), html(1));
    ok('uncertain: reason says no language assigned', /not translated · no language assigned \(too short to tell\)/.test(html(7)), html(7));
    ok('emoji: no reason line', !/mp-tr-state/.test(html(9)), html(9));
    ok('English: en tag', /mp-tr-tag/.test(html(8)) && /lang="en"/.test(html(8)), html(8));

    // ── translate all ──
    await u._onClickExt('tr-all', btn());
    await until(() => T.pending.size === 0 && T.srv.rows[R(6).recordId] && !T.job, 3000);
    ok('job ran: 5 engine texts (identical text once)', host.calls.reduce((s, c) => s + c.n, 0) === 5, host.calls);
    ok('job sent only confirmed languages', host.calls.every(c => c.src === 'zh-Hans' || c.src === 'es'), host.calls);
    const h1 = html(1);
    ok('side by side: original + English', /lang="zh-Hans">我们明天见面吧</.test(h1) && /mp-tr-split/.test(h1) && /lang="en">EN\(zh-Hans\):我们明天见面吧</.test(h1), h1);
    ok('label: engine, pack, not certified', /Machine translation from Chinese \(Simplified\) \(Bergamot 0\.6\.0, zh-Hans-en 1\.0\.0\) · not certified/.test(h1), h1);
    ok('duplicate message translated too', /EN\(zh-Hans\)/.test(html(4)));
    ok('bar: 6 of 6 translated', /6 of 6 messages translated/.test(slot.innerHTML) && /last job reused 1 identical/.test(slot.innerHTML), slot.innerHTML);
    ok('repaint after job', chatPaints > 0);
    ok('uncertain stays untranslated', !T.srv.rows[R(7).recordId] && /no language assigned/.test(html(7)));

    // ── views ──
    await u._onClickExt('tr-mode', btn({ 'data-mode': 'en' }));
    ok('English view: English only', /EN\(zh-Hans\)/.test(html(1)) && !/>我们明天见面吧</.test(html(1)), html(1));
    ok('view saved per case', JSON.parse(lsMap.get('viperTranslationView_case-example-1')).mode === 'en');
    await wait(20);
    {
        const ve = events.filter(e => e.ev === 'TRANSLATION_VIEW_CHANGED');
        ok('module view change audited (mode + previous, no text)', ve.length === 1 && ve[0].data.scope === 'module' && ve[0].data.mode === 'en' && ve[0].data.previous === 'side', ve);
    }
    u._onClickExt('tr-flip', btn({ 'data-rid': R(1).recordId }));
    ok('flip: this message shows the original', !/mp-tr-en/.test(html(1)) && /EN\(zh-Hans\)/.test(html(2)), html(1));
    ok('flip button wording', /Show English/.test(u._msgActsExt(R(1))) && /Show original/.test(u._msgActsExt(R(2))));
    u._onClickExt('tr-mode', btn({ 'data-mode': 'side' }));
    ok('changing the view clears flips', u._trFlips.size === 0 && /mp-tr-split/.test(html(1)));
    await wait(20);
    ok('flips are not audited (session only)', events.filter(e => e.ev === 'TRANSLATION_VIEW_CHANGED').length === 2);
    u._onClickExt('tr-mode', btn({ 'data-mode': 'orig' }));
    ok('Original view: no English', !/EN\(/.test(html(1)) && /lang="zh-Hans"/.test(html(1)));
    u._onClickExt('tr-mode', btn({ 'data-mode': 'side' }));
    u._onChangeExt(input('data-mp-trtview', 'en'));
    ok('conversation view applies to its messages', !/>我们明天见面吧</.test(html(1)) && /mp-tr-split/.test(html(5)), html(5));
    await wait(20);
    {
        const te = events.filter(e => e.ev === 'TRANSLATION_VIEW_CHANGED').slice(-1)[0];
        ok('conversation view change audited without the thread id', te && te.data.scope === 'thread' && te.data.mode === 'en' && te.data.previous === 'follow' && !JSON.stringify(te.data).includes('alpha-77'), te);
    }
    u._onChangeExt(input('data-mp-trtview', ''));
    ok('conversation view back to default', /mp-tr-split/.test(html(1)));

    // ── search ──
    ok('filter matches English text', u._searchExt(R(1), 'en(zh-hans):我们') === true && u._searchExt(R(8), 'en(') === false);

    // ── conversation header ──
    const head = u._chatHeadExt(threadByKey.get(TA));
    ok('header: languages found + settings', /Chinese \(Simplified\) 4/.test(head) && /data-mp-trtlang/.test(head) && /data-mp-trtview/.test(head) && /4 messages translated/.test(head), head);

    // ── thread override ──
    await u._onChangeExt(input('data-mp-trtlang', 'zh-Hant'));
    ok('override stored', T.srv.overrides.thread[TA] === 'zh-Hant', T.srv.overrides);
    ok('override: old translation not shown, reason says why', /translated from Chinese \(Simplified\); language now set to Chinese \(Traditional\)/.test(html(1)) && !/EN\(zh-Hans\)/.test(html(1)), html(1));
    const oe = events.find(e => e.ev === 'TRANSLATION_LANGUAGE_OVERRIDE');
    ok('override audited without the thread id', oe && oe.data.language === 'zh-Hant' && !JSON.stringify(oe.data).includes('alpha-77'), oe);
    ok('header offers Translate conversation', /Translate conversation \(4\)/.test(u._chatHeadExt(threadByKey.get(TA))));
    await u._onChangeExt(input('data-mp-trtlang', ''));
    ok('override cleared → translation shown again', /EN\(zh-Hans\)/.test(html(1)));

    // ── language selects mark which packs are installed ──
    {
        const hd = u._chatHeadExt(threadByKey.get(TA));
        const sel = (hd.match(/<select[^>]*data-mp-trtlang[\s\S]*?<\/select>/) || [''])[0];
        const gi = sel.indexOf('<optgroup label="Installed: ready to translate (3)">');
        const gn = sel.indexOf('<optgroup label="Not installed: add the pack in Settings › Language packs (17)">');
        ok('select: installed group first, then not-installed group', gi > 0 && gn > gi, sel);
        const inst = sel.slice(gi, gn), rest = sel.slice(gn);
        ok('select: installed packs marked ✓', /✓ Chinese \(Simplified\)/.test(inst) && /✓ Chinese \(Traditional\)/.test(inst) && /✓ Spanish/.test(inst) && (inst.match(/<option /g) || []).length === 3, inst);
        ok('select: other languages say pack not installed', /value="vi" >Vietnamese · pack not installed/.test(rest) && /Arabic · pack not installed/.test(rest) && !/✓/.test(rest) && (rest.match(/<option /g) || []).length === 17, rest);
        ok('select: English (do not translate) and As detected kept', /<option value="">As detected<\/option><option value="en" >English \(do not translate\)<\/option>/.test(sel), sel);
        u._trPackRows = [{ src: 'ar', tgt: 'en', verified: true, enabled: false }, { src: 'ru', tgt: 'en', verified: false, enabled: false }];
        const sel2 = u._chatHeadExt(threadByKey.get(TA));
        ok('select: turned-off and failed packs are not shown as installed', /Arabic · pack turned off/.test(sel2) && /Russian · pack failed its check/.test(sel2), sel2);
        ok('pack status: turned off → Settings, no Download', /installed but turned off/.test(u._trPackStatus('ar')) && !/tr-dl/.test(u._trPackStatus('ar')));
        ok('pack status: failed → Settings', /failed its check/.test(u._trPackStatus('ru')));
        u._trPackRows = null;
        const dsel = u._detailExt(R(1));
        ok('record view select marks packs too', /data-mp-trmlang/.test(dsel) && /✓ Chinese \(Simplified\)/.test(dsel) && /Vietnamese · pack not installed/.test(dsel), dsel);
        await u._onChangeExt(input('data-mp-trtlang', 'vi'));
        const hv = u._chatHeadExt(threadByKey.get(TA));
        ok('conversation set to a language with no pack → header says so + Download', /mp-tr-packnote/.test(hv) && /Vietnamese: <span class="mp-sub">language pack not installed/.test(hv) && /data-mp-act="tr-dl" data-key="vi-en@1\.0\.0"/.test(hv) && /value="vi" selected/.test(hv), hv);
        ok('no pack → nothing to translate in that conversation', !/tr-thread/.test(hv), hv);
        await u._onChangeExt(input('data-mp-trtlang', ''));
        ok('ready language: no pack note in header', !/mp-tr-packnote/.test(u._chatHeadExt(threadByKey.get(TA))));
    }

    // ── stale text ──
    const realH = T.hashes.get(R(2).recordId);
    T.hashes.set(R(2).recordId, 'f'.repeat(64));
    ok('text differs from what was translated → not shown', !/EN\(/.test(html(2)), html(2));
    T.hashes.set(R(2).recordId, realH);

    // ── record view: per-message language ──
    const d1 = u._detailExt(R(1));
    ok('record view: translation + label + detection wording', /data-mp-trdet/.test(d1) && /EN\(zh-Hans\)/.test(d1) && /not certified/.test(d1) && /detected on this computer \(high confidence\); it can be wrong/.test(d1), d1);
    ok('record view: no card for messages without text or when off', u._detailExt(Object.assign({}, R(1), { text: '' })) === '' && u._detailExt({ kind: 'call', text: 'x' }) === '');
    u.st.selId = R(7).recordId;
    let d7 = u._detailExt(R(7));
    ok('record view: uncertain message has no language and no Translate button', /no language assigned \(too short to tell\)/.test(d7) && !/tr-msg/.test(d7) && /data-mp-trmlang/.test(d7), d7);
    await u._onChangeExt(input('data-mp-trmlang', 'zh-Hans'));
    ok('message language stored', T.srv.overrides.msg[R(7).recordId] === 'zh-Hans', T.srv.overrides);
    d7 = u._detailExt(R(7));
    ok('record view: set by you + Translate this message', /set by you for this message/.test(d7) && /data-mp-act="tr-msg"/.test(d7) && /value="zh-Hans" selected/.test(d7), d7);
    const me = events.filter(e => e.ev === 'TRANSLATION_LANGUAGE_OVERRIDE').slice(-1)[0];
    ok('message override audited without the record id', me && me.data.scope === 'msg' && !JSON.stringify(me.data).includes('message:7'), me);
    ok('bubble now shows a reason, not "no language assigned"', /not translated · no translation job run yet/.test(html(7)), html(7));
    const before = host.calls.length;
    await u._onClickExt('tr-msg', btn());
    await until(() => T.pending.size === 0 && T.srv.rows[R(7).recordId], 3000);
    ok('Translate this message: one text sent', host.calls.length === before + 1 && host.calls[before].n === 1, host.calls.slice(before));
    ok('record view repainted with the translation', /EN\(zh-Hans\):好/.test(detEl.innerHTML), detEl.innerHTML);
    await u._onChangeExt(input('data-mp-trmlang', ''));
    ok('message language cleared → back to detection', !T.srv.overrides.msg[R(7).recordId] && /no language assigned/.test(html(7)));
    u.st.selId = null;

    // ── investigator corrections ──
    {
        const rid = R(1).recordId;
        const fake = { ta: null, rs: null };
        const realQ = u.root.querySelector;
        u.root.querySelector = (sel) => (sel === '[data-mp-tredit]' ? fake.ta : sel === '[data-mp-trreason]' ? fake.rs : realQ(sel));
        u.st.selId = rid;
        const d0 = u._detailExt(R(1));
        ok('corr: record view offers Edit English, no Revert yet', /data-mp-act="tr-edit"/.test(d0) && !/tr-revert/.test(d0), d0);
        await u._onClickExt('tr-edit', btn());
        ok('corr: form opens with the current English', u._trEdit && u._trEdit.rid === rid && /data-mp-tredit/.test(detEl.innerHTML) && /EN\(zh-Hans\):我们明天见面吧<\/textarea>/.test(detEl.innerHTML), detEl.innerHTML);
        const formHtml = detEl.innerHTML;
        u._trRepaintDetail();
        ok('corr: background repaint keeps the open form', detEl.innerHTML === formHtml);
        fake.ta = { value: '   ' }; fake.rs = { value: '' };
        const nToast = toasts.length;
        await u._onClickExt('tr-edit-save', btn());
        ok('corr: empty English refused, nothing saved', toasts.length === nToast + 1 && toasts[toasts.length - 1].kind === 'error' && !events.some(e => e.ev === 'TRANSLATION_CORRECTED'));
        toasts.pop();   // expected error toast
        fake.ta = { value: 'Let us meet tomorrow' }; fake.rs = { value: 'Context <from thread>' };
        await u._onClickExt('tr-edit-save', btn());
        await until(() => !u._trEdit, 2000);
        const row = T.srv.rows[rid];
        ok('corr: saved, machine output kept', row && row.corr && row.corr.text === 'Let us meet tomorrow' && row.text === 'EN(zh-Hans):我们明天见面吧' && row.corr.by === 'tester', row);
        const cev = events.filter(e => e.ev === 'TRANSLATION_CORRECTED');
        ok('corr: audited with counts only (no text, reason or record id)', cev.length === 1 && cev[0].data.reason_given === true && cev[0].data.words_added > 0
            && !/meet|Context|message:1|我们/.test(JSON.stringify(cev[0].data)), cev);
        ok('corr: bubble shows corrected English + corrected label', /lang="en">Let us meet tomorrow</.test(html(1)) && /corrected by investigator/.test(html(1)) && /not certified/.test(html(1)), html(1));
        ok('corr: duplicate text in another message not affected', /EN\(zh-Hans\):我们明天见面吧/.test(html(4)) && !/corrected by investigator/.test(html(4)));
        const d1c = detEl.innerHTML;
        ok('corr: record view shows the change from machine output', /Change from machine output/.test(d1c) && /<b class="mp-tr-ins"><u>Let us meet tomorrow<\/u><\/b>/.test(d1c) && /<s class="mp-tr-del">EN\(zh-Hans\):我们明天见面吧<\/s>/.test(d1c), d1c);
        ok('corr: who / reason (escaped) / machine kept', /Corrected by tester/.test(d1c) && /Reason: Context &lt;from thread&gt;/.test(d1c) && /Machine output retained in VIPER/.test(d1c) && /Machine output \(kept\)/.test(d1c), d1c);
        ok('corr: Revert + history', /data-mp-act="tr-revert"/.test(d1c) && /Correction history \(1\)/.test(d1c));
        ok('corr: search finds corrected and machine English', u._searchExt(R(1), 'let us meet') === true && u._searchExt(R(1), 'en(zh-hans):我们') === true);
        // same text again → refused as unchanged
        await u._onClickExt('tr-edit', btn());
        fake.ta = { value: 'Let us meet tomorrow' }; fake.rs = { value: 'Context <from thread>' };
        await u._onClickExt('tr-edit-save', btn());
        ok('corr: unchanged correction not saved again', events.filter(e => e.ev === 'TRANSLATION_CORRECTED').length === 1 && u._trEdit && u._trEdit.rid === rid
            && toasts.length && toasts[toasts.length - 1].m === 'Nothing changed.', toasts.slice(-1));
        if (toasts.length && toasts[toasts.length - 1].m === 'Nothing changed.') toasts.pop();   // expected
        await u._onClickExt('tr-edit-cancel', btn());
        ok('corr: cancel closes the form', !u._trEdit && !/data-mp-tredit/.test(detEl.innerHTML));
        // reload from disk: correction persisted
        const fresh = await service.caseLoad({ caseNumber: u.m.caseNumber, noteKey: ext.noteKey });
        ok('corr: persisted in the case store', fresh && fresh.rows && fresh.rows[rid] && fresh.rows[rid].corr && fresh.rows[rid].corr.text === 'Let us meet tomorrow', fresh && fresh.rows && fresh.rows[rid]);
        // revert: declined, then confirmed
        const conf = [];
        let answer = false;
        globalThis.viperConfirm = async (m, o) => { conf.push(o); return answer; };
        await u._onClickExt('tr-revert', btn());
        ok('corr: revert declined → still corrected', T.srv.rows[rid].corr && conf.length === 1 && conf[0].okText === 'Revert to machine');
        answer = true;
        await u._onClickExt('tr-revert', btn());
        delete globalThis.viperConfirm;
        ok('corr: reverted → machine English, plain label', !T.srv.rows[rid].corr && /lang="en">EN\(zh-Hans\):我们明天见面吧</.test(html(1)) && !/corrected by investigator/.test(html(1)), html(1));
        const rev = events.filter(e => e.ev === 'TRANSLATION_CORRECTION_REVERTED');
        ok('corr: revert audited', rev.length === 1 && !/message:1/.test(JSON.stringify(rev[0].data)), rev);
        ok('corr: history keeps both entries', /Correction history \(2\)/.test(detEl.innerHTML) && /Reverted to machine by tester/.test(detEl.innerHTML), detEl.innerHTML);
        // correct again so the report section below has a corrected message
        await u._onClickExt('tr-edit', btn());
        fake.ta = { value: 'EN(zh-Hans):我们明天见面吧 soon' }; fake.rs = { value: '' };
        await u._onClickExt('tr-edit-save', btn());
        await until(() => !u._trEdit, 2000);
        ok('corr: second correction lists the earlier one', T.srv.rows[rid].corr && T.srv.rows[rid].corr.earlier.length === 1 && /Reason: not given/.test(detEl.innerHTML) && /1 earlier correction/.test(detEl.innerHTML), T.srv.rows[rid].corr);
        u.root.querySelector = realQ;
        u.st.selId = null;
    }

    // ── Table mode ──
    const u2 = Object.create(UI.prototype);
    Object.assign(u2, {
        st: { view: 'list', selId: R(5).recordId },
        m: u.m, root: { isConnected: true, querySelector: () => null },
        _paintChat() {}, _listExt: ext, _all: recs, _rows: recs, _convoOn: false,
    });
    u2._tableLoadedExt(ext);
    await until(() => u2._tr && u2._tr.srv && u2._tr.hashes);
    ok('table: thread map built', u2._tr.threadOf.size === recs.length);
    ok('table: record view shows the translation', /EN\(es\)/.test(u2._detailExt(R(5))), u2._detailExt(R(5)));
    ok('table: filter matches English text', u2._searchExt(R(5), 'en(es)') === true);

    // ── switched off for the case ──
    u.st.selId = null;
    await u._onClickExt('tr-case-off', btn());
    ok('case off: original only', html(1) === '<div class="mp-msg-text">我们明天见面吧</div>', html(1));
    ok('case off: bar says case and offers turn on', /off for this case/.test(slot.innerHTML) && /tr-case-on/.test(slot.innerHTML), slot.innerHTML);
    ok('case off audited at case level', events.some(e => e.ev === 'TRANSLATION_SWITCHED' && e.data.level === 'case' && e.data.enabled === false));
    await u._onClickExt('tr-case-on', btn());
    ok('case on again: translations shown', /EN\(zh-Hans\)/.test(html(1)));

    // ── switched off for the extraction ──
    await u._onClickExt('tr-off', btn());
    ok('off for extraction: original only', html(1) === '<div class="mp-msg-text">我们明天见面吧</div>', html(1));
    ok('off bar offers turn on', /Translation is off for this extraction/.test(slot.innerHTML) && /tr-on/.test(slot.innerHTML), slot.innerHTML);
    ok('switch audited', events.some(e => e.ev === 'TRANSLATION_SWITCHED' && e.data.enabled === false));
    await u._onClickExt('tr-on', btn());
    ok('on again: translations kept', /EN\(zh-Hans\)/.test(html(1)));

    // ── global setting off ──
    lsMap.set('viperTranslationEnabled', 'false');
    ok('global off: original only', html(1) === '<div class="mp-msg-text">我们明天见面吧</div>' && u._msgActsExt(R(1)) === '' && u._chatHeadExt(threadByKey.get(TA)) === '');
    ok('global off: search ignores English', u._searchExt(R(1), 'en(') === false);
    lsMap.set('viperTranslationEnabled', 'true');

    // ── overview card ──
    ok('overview card present', /Languages in messages/.test(u._ovCardsExt(ext)));
    ok('overview card absent when messages not parsed', u._ovCardsExt({ noteKey: 'x', counts: {} }) === '');
    const ov = { innerHTML: '', isConnected: true, classList: { remove() {} } };
    u._paintTok = 7;
    await u._ovFillExt({ querySelector: () => ov }, ext, 7);
    ok('overview: languages + chosen + translated count', /Chinese \(Simplified\)/.test(ov.innerHTML) && /Chosen for translation: Chinese \(Simplified\), Spanish/.test(ov.innerHTML) && /7 messages translated/.test(ov.innerHTML) /* 6 from the job + message 7 via "Translate this message" */, ov.innerHTML);
    ok('overview: can be wrong caveat', /It can be wrong/.test(ov.innerHTML));

    // ── push to Evidence: report options ──
    const made = [];
    globalThis.document = {
        createElement: () => {
            const el = { attrs: {}, className: '', innerHTML: '', listeners: {}, removed: false,
                state: { layout: 'side', ro: { engineLine: true, provenanceLine: true, notes: true, diff: true } },
                setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, fn) { this.listeners[t] = fn; }, remove() { this.removed = true; },
                querySelector(sel) {
                    if (sel.startsWith('input[name="mp-trrep-layout"]')) return { value: this.state.layout };
                    const mm = /data-mp-ro="(\w+)"/.exec(sel); if (mm) return { checked: this.state.ro[mm[1]] };
                    if (/data-mp-r="pdf"/.test(sel)) return { focus() {} };
                    return null;
                } };
            made.push(el); return el;
        },
        body: { appendChild() {} },
    };
    const clickR = (el, what) => el.listeners.click({ target: { closest: (s) => (s === '[data-mp-r]' ? btn({ 'data-mp-r': what }) : null) } });
    const flg = (i, key) => Object.assign({}, R(i), { flag: { section: 'sms', key },
        provenance: { vendorLabel: 'Cellebrite', sourcePath: 'C:\\example\\phone.ufdx', locator: 'sms › row ' + i },
        time: Object.assign({}, R(i).time, { display: '2026-01-02 03:0' + i, basisLabel: 'UTC — stored by the reader' }) });
    let flagged = [flg(1, '1 '), flg(5, '5'), flg(8, '8'), flg(9, '9'), { recordId: 'call:1', kind: 'call', flag: { section: 'calls', key: '1' } }];
    let flaggedCalls = 0;
    Object.assign(u.m, {
        flaggedFor: async () => { flaggedCalls++; return { found: flagged }; },
        getNote: (e, r) => (r.recordId === R(1).recordId ? { text: 'Ask a translator about this one' } : null),
    });
    globalThis._officerIdentity = () => ({ who: 'Det. Example' });
    Object.assign(ext, { engine: 'cellebrite', label: 'Example phone', vendorLabel: 'Cellebrite', sourcePath: 'C:\\example\\phone.ufdx' });
    const TRR = require('../../translation/translation-report.js');

    lsMap.set('viperTranslationEnabled', 'false');
    const offRes = await u._pushExt(ext);
    ok('push: global off → original only, no dialog', JSON.stringify(offRes) === '{}' && made.length === 0 && flaggedCalls === 0);
    lsMap.set('viperTranslationEnabled', 'true');

    flagged = [{ recordId: 'call:1', kind: 'call', flag: { section: 'calls', key: '1' } }];
    const noMsg = await u._pushExt(ext);
    ok('push: no flagged messages → no dialog', JSON.stringify(noMsg) === '{}' && made.length === 0);
    flagged = [flg(1, '1 '), flg(5, '5'), flg(8, '8'), flg(9, '9'), { recordId: 'call:1', kind: 'call', flag: { section: 'calls', key: '1' } }];

    // Cancel
    let p = u._pushExt(ext);
    await until(() => made.length === 1);
    const dlg = made[0];
    ok('push: dialog shown with counts', /Report with translations/.test(dlg.innerHTML) && /4 flagged messages: 2 translated \(1 corrected by an investigator\) · 1 English · 1 not translated/.test(dlg.innerHTML), dlg.innerHTML.slice(0, 600));
    ok('push: word-level changes option, on by default', /<input type="checkbox" data-mp-ro="diff" checked>/.test(dlg.innerHTML));
    ok('push: dialog has both buttons + caveat', /data-mp-r="html"/.test(dlg.innerHTML) && /data-mp-r="pdf"/.test(dlg.innerHTML)
        && dlg.innerHTML.includes(TRR.CAVEAT) && /Investigator notes \(1\)/.test(dlg.innerHTML));
    ok('push: side by side is the default', /value="side" checked/.test(dlg.innerHTML));
    clickR(dlg, 'cancel');
    ok('push: cancel → null', (await p) === null && dlg.removed && !u._modal);

    // Esc / outside click
    p = u._pushExt(ext);
    await until(() => made.length === 2);
    made[1].listeners.click({ target: made[1] });
    ok('push: click outside → null', (await p) === null);
    p = u._pushExt(ext);
    await until(() => made.length === 3);
    u._closeModal();
    ok('push: closed (Esc) → null', (await p) === null);

    // HTML
    p = u._pushExt(ext);
    await until(() => made.length === 4);
    clickR(made[3], 'html');
    const rh = await p;
    const tq = rh && rh.translation;
    ok('push: HTML → translation request, no PDF', tq && tq.pdf === false && tq.layout === 'side' && tq.engineLine && tq.provenanceLine && tq.notes && tq.diff === true && tq.noteKey === ext.noteKey, tq);
    const its = tq && tq.sections.sms && tq.sections.sms.items;
    ok('push: only messages, keyed by trimmed flag key (Cellebrite id)', tq && tq.sections.sms.keyField === 'id' && !tq.sections.calls
        && its && Object.keys(its).sort().join(',') === '1,5,8,9', tq && tq.sections);
    ok('push: translated message', its && its['1'].state === 'ok' && its['1'].lang === 'zh-Hans' && its['1'].rid === R(1).recordId && its['5'].state === 'ok' && its['5'].lang === 'es', its);
    ok('push: English message', its && its['8'].state === 'en' && its['8'].lang === 'en', its && its['8']);
    ok('push: uncertain → und, not translated, with a reason', its && its['9'].lang === 'und' && its['9'].state === 'none' && its['9'].reason.length > 0, its && its['9']);
    ok('push: note, time basis, thread, provenance carried', its && its['1'].note === 'Ask a translator about this one' && its['1'].time.basis === 'UTC — stored by the reader'
        && its['1'].provenance.locator === 'sms › row 1' && its['1'].app === 'SMS' && its['1'].thread.length > 0, its && its['1']);
    ok('push: created by + extraction', tq && tq.createdBy === 'Det. Example' && tq.extraction.label === 'Example phone' && tq.extraction.vendorLabel === 'Cellebrite');
    const san = TRR.sanitizeRequest(tq);
    ok('push: request passes the main-process check unchanged', san && Object.keys(san.sections.sms.items).length === 4 && san.sections.sms.items['1'].state === 'ok'
        && san.sections.sms.items['9'].lang === 'und' && san.layout === 'side' && san.pdf === false, san);
    ok('push: no text sent for translation, no translated text sent', tq && !JSON.stringify(tq).includes('EN(') && !JSON.stringify(tq).includes('我们明天见面吧'));

    // PDF + options
    p = u._pushExt(ext);
    await until(() => made.length === 5);
    made[4].state = { layout: 'stacked', ro: { engineLine: false, provenanceLine: true, notes: false, diff: false } };
    clickR(made[4], 'pdf');
    const rp = (await p).translation;
    ok('push: PDF + stacked + options', rp.pdf === true && rp.layout === 'stacked' && rp.engineLine === false && rp.provenanceLine === true && rp.notes === false && rp.diff === false, rp);

    // DataPilot keys
    const extDp = Object.assign({}, ext, { engine: 'datapilot' });
    p = u._pushExt(extDp);
    await until(() => made.length === 6);
    clickR(made[5], 'html');
    ok('push: DataPilot keyed by uid', (await p).translation.sections.sms.keyField === 'uid');

    // Off for the extraction → original only, no dialog
    await u._onClickExt('tr-off', btn());
    const offExt = await u._pushExt(ext);
    ok('push: off for the extraction → {} and no dialog', JSON.stringify(offExt) === '{}' && made.length === 6);
    await u._onClickExt('tr-on', btn());

    // Translations cannot be read (e.g. Field Security locked)
    const realLoad = globalThis.electronAPI.translationCaseLoad;
    globalThis.electronAPI.translationCaseLoad = async () => ({ ok: false, code: 'LOCKED', error: 'Field Security is locked.' });
    const confirms = [];
    let confirmAnswer = true;
    globalThis.viperConfirm = async (m, o) => { confirms.push({ m, o }); return confirmAnswer; };
    const u3 = Object.create(UI.prototype);
    Object.assign(u3, { st: { view: 'list' }, m: u.m, root: { isConnected: true, querySelector: () => null }, _paintChat() {} });
    const lk = await u3._pushExt(ext);
    ok('push: locked → asks, "Push original only" → {}', JSON.stringify(lk) === '{}' && confirms.length === 1 && /Field Security is locked/.test(confirms[0].m)
        && confirms[0].o.okText === 'Push original only' && made.length === 6);
    confirmAnswer = false;
    u3._tr = null;
    ok('push: locked → declined → null (nothing pushed)', (await u3._pushExt(ext)) === null);
    globalThis.electronAPI.translationCaseLoad = realLoad;
    delete globalThis.viperConfirm;

    const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'mp-ui.js'), 'utf8');
    ok('mp-ui: push stops when the dialog is cancelled', /if \(extra === null\) return;/.test(uiSrc) && /this\.m\.pushFlagged\(x, extra\)/.test(uiSrc));

    // ── source rules ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'mp-translate.js'), 'utf8');
    ok('no keyboard shortcuts', !/keydown|keyup|keypress/.test(src));
    ok('no network in the renderer mixin', !/fetch\(|XMLHttpRequest|https?:\/\//.test(src));
    ok('no toast errors during the run', !toasts.some(t => t.kind === 'error'), toasts);

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed: ' + (e && e.stack || e)); process.exit(1); });
