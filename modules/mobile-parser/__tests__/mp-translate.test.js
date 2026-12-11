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
];
globalThis.electronAPI = {
    translationCaseLoad: call('translation-case-load'),
    translationConfirm: call('translation-confirm'),
    translationDismiss: call('translation-dismiss'),
    translationOverride: call('translation-override'),
    translationSwitch: call('translation-switch'),
    translationJobStart: call('translation-job-start'),
    translationJobCancel: call('translation-job-cancel'),
    translationPacksList: async () => ({ ok: true, catalog }),
    onTranslationJobProgress: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
};

// ── renderer modules ─────────────────────────────────────────────────
require('../mp-adapters.js');
require('../mp-ui.js');
require('../../translation/lang-detect.js');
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
    u._onClickExt('tr-flip', btn({ 'data-rid': R(1).recordId }));
    ok('flip: this message shows the original', !/mp-tr-en/.test(html(1)) && /EN\(zh-Hans\)/.test(html(2)), html(1));
    ok('flip button wording', /Show English/.test(u._msgActsExt(R(1))) && /Show original/.test(u._msgActsExt(R(2))));
    u._onClickExt('tr-mode', btn({ 'data-mode': 'side' }));
    ok('changing the view clears flips', u._trFlips.size === 0 && /mp-tr-split/.test(html(1)));
    u._onClickExt('tr-mode', btn({ 'data-mode': 'orig' }));
    ok('Original view: no English', !/EN\(/.test(html(1)) && /lang="zh-Hans"/.test(html(1)));
    u._onClickExt('tr-mode', btn({ 'data-mode': 'side' }));
    u._onChangeExt(input('data-mp-trtview', 'en'));
    ok('conversation view applies to its messages', !/>我们明天见面吧</.test(html(1)) && /mp-tr-split/.test(html(5)), html(5));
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

    // ── source rules ──
    const src = fs.readFileSync(path.join(__dirname, '..', 'mp-translate.js'), 'utf8');
    ok('no keyboard shortcuts', !/keydown|keyup|keypress/.test(src));
    ok('no network in the renderer mixin', !/fetch\(|XMLHttpRequest|https?:\/\//.test(src));
    ok('no toast errors during the run', !toasts.some(t => t.kind === 'error'), toasts);

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed: ' + (e && e.stack || e)); process.exit(1); });
