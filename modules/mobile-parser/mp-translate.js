/**
 * Mobile Parser — offline message translation (mixin for MobileParserUI)
 * ─────────────────────────────────────────────────────────────────────────
 * Messages → Conversations gets:
 *   • a bar above the conversations: the suggested language with real counts
 *     (Confirm / Change… / Not now), then — once confirmed — the view switch
 *     (Original · English · Side by side), "Translate all" with progress and
 *     Stop, and the language pack state;
 *   • in each conversation header: the languages found, a language setting
 *     for the conversation, its own view setting, "Translate conversation";
 *   • under each message: the English machine translation with its label
 *     "Machine translation (engine, pack) · not certified", or why there is
 *     none (pending · in job / not translated · reason / en);
 *   • a per-message ⇄ button (Show original / Show English) for this session;
 *   • the record view: language, "Edit English" (investigator correction with
 *     an optional reason; machine output kept), "Revert to machine", the
 *     word-level change from the machine output and the correction history;
 *   • the conversation filter also matches the English text (corrected and machine);
 *   • an Overview card "Languages in messages".
 *
 * Rules: evidence is never changed — translations are kept in the case
 * folder apart from it (main process, modules/translation); nothing is
 * translated until the investigator confirms the languages and starts a
 * job; messages with no language assigned are never translated unless the
 * investigator sets the language; translation off → original only; no
 * keyboard shortcuts. Language detection runs on this computer
 * (modules/translation/lang-detect.js).
 */
(function (root) {
    'use strict';
    const UI = root.MobileParserUI;
    if (!UI) return;
    const A = () => root.MobileParserAdapters;
    const LD = () => root.ViperLangDetect;
    const api = () => root.electronAPI || {};

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const cssEsc = (s) => (root.CSS && typeof root.CSS.escape === 'function') ? root.CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&');
    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
    const toast = (m, kind) => { if (typeof root.viperToast === 'function') root.viperToast(esc(m), kind || 'info'); };

    const ENABLED_KEY = 'viperTranslationEnabled';
    const HINT_KEY = 'viperTranslationHintHidden';
    const VIEW_KEY = (caseId) => `viperTranslationView_${caseId}`;
    const MAX_TEXT = 20000;          // same cut as the main process (hash must match)
    const MODES = [['orig', 'Original'], ['en', 'English'], ['side', 'Side by side']];
    const PACK_LANGS = ['zh-Hans', 'zh-Hant', 'es', 'ar', 'vi', 'ru', 'ko', 'ja', 'pt', 'fr', 'fa', 'hi', 'ur', 'tl', 'uk', 'tr', 'th', 'de', 'it', 'pl'];
    const QUIET_REASONS = { emoji_only: 1, no_text: 1 };     // nothing to translate: no reason line
    const UNCERTAIN_WORDS = [
        ['emoji_only', 'emoji-only'], ['too_short', 'very short'], ['possible_pinyin', 'possible pinyin'],
        ['variant_undetermined', 'Chinese, variant not determined'], ['not_determined', 'language not determined'], ['no_text', 'no letters'],
    ];

    const globalOn = () => { try { return root.localStorage.getItem(ENABLED_KEY) === 'true'; } catch (_) { return false; } };
    const hex = (buf) => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    const langName = (l) => (LD() ? LD().name(l) : l);
    const WD = () => root.ViperWordDiff;
    const fmtAt = (s) => (s ? String(s).replace('T', ' ').slice(0, 19) + ' UTC' : '');

    const prevClick = UI.prototype._onClickExt;
    const prevChange = UI.prototype._onChangeExt;

    Object.assign(UI.prototype, {

        // ─── state ──────────────────────────────────────────────────────

        _trEnsure(ext) {
            if (!this._tr || this._tr.noteKey !== ext.noteKey) {
                this._tr = { noteKey: ext.noteKey, srv: null, since: null, err: null, errCode: null, dets: null, summary: null,
                             hashes: null, pending: new Map(), finished: new Set(), job: null, lastJob: null,
                             showChange: false, showSuggest: false, reconfirm: false, busy: '' };
            }
            return this._tr;
        },

        _trPrefs() {
            if (!this._trp || this._trpCase !== this.m.caseId) {
                let s = {};
                try { s = JSON.parse(root.localStorage.getItem(VIEW_KEY(this.m.caseId)) || '{}') || {}; } catch (_) { s = {}; }
                this._trp = { mode: MODES.some(m => m[0] === s.mode) ? s.mode : 'side', threads: (s.threads && typeof s.threads === 'object') ? s.threads : {} };
                this._trpCase = this.m.caseId;
            }
            return this._trp;
        },
        _trSavePrefs() { try { root.localStorage.setItem(VIEW_KEY(this.m.caseId), JSON.stringify(this._trp)); } catch (_) {} },

        _trOff(srv) { return !srv || srv.enabled === false || (srv.enabled == null && srv.caseEnabled === false); },

        /** Record id → conversation key (Conversations or Table mode). */
        _trThreadOf() { return (this._tr && this._tr.threadOf) || this._threadOf || new Map(); },

        _trActive() {
            const T = this._tr;
            return !!(globalOn() && T && T.srv && T.dets && this._listExt && this._listExt.noteKey === T.noteKey && !this._trOff(T.srv));
        },

        /** Detection for one extraction's messages (cached by extraction + record count). */
        _trDetect(noteKey, recs, threadOf) {
            const c = this._trDet;
            if (c && c.noteKey === noteKey && c.n === recs.length) return c;
            const items = [];
            for (const r of recs) if (r.text) items.push({ id: r.recordId, thread: threadOf.get(r.recordId), text: r.text });
            const dets = LD().detectAll(items);
            const summary = LD().summarize(items, dets);
            this._trDet = { noteKey, n: recs.length, dets, summary };
            return this._trDet;
        },

        async _trLoad(full) {
            const T = this._tr;
            if (!T) return false;
            const a = api();
            if (typeof a.translationCaseLoad !== 'function') { T.err = 'Restart VIPER to use translation (this window was opened before the update).'; return true; }
            let r;
            try { r = await a.translationCaseLoad({ caseNumber: this.m.caseNumber, noteKey: T.noteKey, since: full || !T.srv ? undefined : T.since }); }
            catch (e) { r = { ok: false, error: e.message || String(e) }; }
            if (this._tr !== T) return false;
            if (!r || !r.ok) { T.err = (r && r.error) || 'Translations could not be read.'; T.errCode = (r && r.code) || null; return true; }
            T.err = null; T.errCode = null;
            if (!T.srv || !r.partial) T.srv = Object.assign({}, r, { rows: r.rows || {} });
            else {
                Object.assign(T.srv.rows, r.rows || {});
                for (const k of ['confirm', 'dismissed', 'overrides', 'enabled', 'caseEnabled', 'jobs', 'running', 'packs', 'engine']) T.srv[k] = r[k];
            }
            if (!T.srv.overrides) T.srv.overrides = { thread: {}, msg: {} };
            T.since = r.since || null;
            const live = (T.srv.jobs || []).filter(j => j.state === 'running' || j.state === 'queued');
            if (!T.job && live.length) T.job = live[live.length - 1];
            return true;
        },

        async _trHashAll(T, recs) {
            const subtle = root.crypto && root.crypto.subtle;
            if (!subtle || typeof root.TextEncoder !== 'function') { T.hashes = 'na'; return; }
            const enc = new root.TextEncoder();
            const list = recs.filter(r => r.text);
            const m = new Map();
            for (let i = 0; i < list.length; i += 400) {
                const chunk = list.slice(i, i + 400);
                const hs = await Promise.all(chunk.map(r => subtle.digest('SHA-256', enc.encode(r.text.length > MAX_TEXT ? r.text.slice(0, MAX_TEXT) : r.text))));
                if (this._tr !== T) return;
                chunk.forEach((r, k) => m.set(r.recordId, hex(hs[k])));
            }
            T.hashes = m;
        },

        async _trCatalogLoad(force) {
            if (this._trCatalog && !force) return;
            const a = api();
            if (typeof a.translationPacksList !== 'function') return;
            try {
                const r = await a.translationPacksList();
                if (r && Array.isArray(r.catalog)) this._trCatalog = r.catalog;
                if (r && Array.isArray(r.packs)) this._trPackRows = r.packs;
            } catch (_) {}
        },

        /** 'ready' (installed, verified, on) · 'off' (installed, turned off) · 'failed' (failed its check) · 'missing'. */
        _trPackInfo(lang) {
            const T = this._tr;
            if (T && T.srv && T.srv.packs && T.srv.packs[lang]) return 'ready';
            const rows = (this._trPackRows || []).filter(p => p && p.src === lang && (p.tgt || 'en') === 'en');
            if (rows.some(p => p.verified && !p.enabled)) return 'off';
            if (rows.some(p => !p.verified)) return 'failed';
            return 'missing';
        },

        /**
         * Language choices for the conversation / message language selects:
         * languages with a pack ready on this computer first (✓), then the ones
         * this VIPER version knows but that have no pack ready here — each
         * marked, so a choice never suggests a pack is installed when it is not.
         */
        _trLangOpts(sel) {
            const byName = (a, b) => String(langName(a)).localeCompare(String(langName(b)));
            const NOTE = { off: 'pack turned off', failed: 'pack failed its check', missing: 'pack not installed' };
            const opt = (l, txt) => `<option value="${l}" ${sel === l ? 'selected' : ''}>${esc(txt)}</option>`;
            const ready = [], other = [];
            for (const l of PACK_LANGS) { const s = this._trPackInfo(l); (s === 'ready' ? ready : other).push([l, s]); }
            ready.sort((a, b) => byName(a[0], b[0]));
            other.sort((a, b) => byName(a[0], b[0]));
            let h = `<option value="en" ${sel === 'en' ? 'selected' : ''}>English (do not translate)</option>`;
            if (ready.length) h += `<optgroup label="Installed: ready to translate (${ready.length})">${ready.map(([l]) => opt(l, '✓ ' + langName(l))).join('')}</optgroup>`;
            if (other.length) h += `<optgroup label="Not installed: add the pack in Settings › Language packs (${other.length})">${other.map(([l, s]) => opt(l, `${langName(l)} · ${NOTE[s]}`)).join('')}</optgroup>`;
            return h;
        },

        _trListen() {
            if (this._trUnsub || typeof api().onTranslationJobProgress !== 'function') return;
            this._trUnsub = api().onTranslationJobProgress((p) => this._trOnProgress(p));
        },

        _trOnProgress(p) {
            if (!this._alive()) { if (this._trUnsub) { try { this._trUnsub(); } catch (_) {} this._trUnsub = null; } return; }
            const T = this._tr;
            if (!T || !p || p.noteKey !== T.noteKey || String(p.caseNumber) !== String(this.m.caseNumber)) return;
            const fin = p.state !== 'running' && p.state !== 'queued';
            if (fin) {
                T.pending.delete(p.id); T.finished.add(p.id); T.lastJob = p;
                if (!T.job || T.job.id === p.id) T.job = null;
                if (p.error) toast('Translation stopped: ' + p.error, 'error');
            } else T.job = p;
            clearTimeout(this._trPullT);
            const pull = async () => {
                this._trPullAt = Date.now();
                await this._trLoad(false);
                if (this._tr === T) this._trRefresh();
            };
            if (fin || !this._trPullAt || Date.now() - this._trPullAt > 1200) pull();
            else { this._trPaintSlot(); this._trRepaintDetail(); this._trPullT = setTimeout(pull, 1200); }
        },

        _trPendingHas(rid) {
            for (const s of this._tr.pending.values()) if (s.has(rid)) return true;
            return false;
        },

        // ─── per-message logic ──────────────────────────────────────────

        /** Language to translate from: message setting > conversation setting > detection. */
        _trLang(r) {
            const T = this._tr;
            const o = T.srv.overrides || { thread: {}, msg: {} };
            const rid = r.recordId;
            const d = T.dets.get(rid);
            if (o.msg && o.msg[rid]) return { lang: o.msg[rid], by: 'msg', det: d };
            const tk = this._trThreadOf().get(rid);
            const quiet = d && QUIET_REASONS[d.reason];
            const isEn = d && d.lang === 'en' && d.conf !== 'uncertain';
            if (o.thread && tk != null && o.thread[tk] && !quiet && !isEn) return { lang: o.thread[tk], by: 'thread', det: d };
            return { lang: d ? d.lang : 'und', by: 'det', det: d };
        },

        _trRowFor(r) {
            const T = this._tr;
            const row = T.srv.rows[r.recordId];
            if (!row) return null;
            if (T.hashes == null) return { row, wait: true };
            if (T.hashes !== 'na' && T.hashes.get(r.recordId) !== row.h) return null;   // text differs from what was translated
            return { row };
        },

        /** True when the message is assigned a language to translate from (confirmed, or set by the investigator). */
        _trShould(r) {
            if (!r.text) return false;
            const L = this._trLang(r);
            if (!PACK_LANGS.includes(L.lang)) return false;
            if (L.by !== 'det') return true;
            const d = L.det;
            const conf = (this._tr.srv.confirm && this._tr.srv.confirm.langs) || [];
            return !!(d && d.conf !== 'uncertain' && conf.includes(L.lang));
        },

        _trState(r) {
            if (!r || !r.text || !this._trActive()) return null;
            return this._trStateOf(r);
        },

        /** Translation state of one message (this._tr loaded: srv, dets; hashes or null = wait). */
        _trStateOf(r) {
            const T = this._tr, srv = T.srv;
            const L = this._trLang(r);
            const la = L.lang;
            const show = !!srv.confirm || L.by !== 'det';
            if (la === 'en') return { kind: 'en', lang: 'en', show };
            const rv = this._trRowFor(r);
            if (rv && rv.wait) return null;
            if (rv && rv.row.status === 'ok' && rv.row.src === la) return { kind: 'ok', row: rv.row, lang: la, show: true };
            if (this._trPendingHas(r.recordId)) return { kind: 'pending', lang: la, show: true };
            if (rv && rv.row.status === 'error' && rv.row.src === la) return { kind: 'error', reason: rv.row.error || 'the engine returned no text', lang: la, show: true };
            const d = L.det;
            if (L.by === 'det' && d && QUIET_REASONS[d.reason]) return { kind: 'none', reason: '', lang: la, show: false };
            const nm = langName(la);
            const conf = (srv.confirm && srv.confirm.langs) || [];
            let reason;
            if (L.by === 'det' && (!d || d.conf === 'uncertain')) reason = 'no language assigned (' + LD().reasonText(d ? d.reason : 'not_determined') + ')';
            else if (rv && rv.row.status === 'ok') reason = `translated from ${langName(rv.row.src)}; language now set to ${nm}`;
            else if (!PACK_LANGS.includes(la)) reason = `no language pack for ${nm} in this version of VIPER`;
            else if (L.by === 'det' && !conf.includes(la)) reason = `${nm} not chosen for translation`;
            else if (!srv.packs || !srv.packs[la]) reason = `no ${nm} language pack installed`;
            else reason = 'no translation job run yet';
            return { kind: 'none', reason, lang: la, show };
        },

        _trViewFor(r) {
            const p = this._trPrefs();
            const tk = this._trThreadOf().get(r.recordId);
            const base = (tk != null && p.threads[tk]) || p.mode;
            if (this._trFlips && this._trFlips.has(r.recordId)) return base === 'orig' ? 'en' : 'orig';
            return base;
        },

        _trLabel(row) {
            const eng = /^bergamot/i.test(String(row.engine || '')) ? 'Bergamot ' + (row.engineVersion || '') : (row.engine || 'engine') + ' ' + (row.engineVersion || '');
            const pack = String(row.pack || '').replace('@', ' ');
            const tip = `Machine translation made on this computer by ${eng.trim()} with language pack ${pack}${row.modelVersion ? ' (model ' + row.modelVersion + ')' : ''}`
                + `${row.at ? ' on ' + row.at.replace('T', ' ').slice(0, 19) + ' UTC' : ''}. Not a certified translation: have a qualified translator check anything you rely on.`;
            if (row.corr) {
                const c = row.corr;
                const ctip = `The English was corrected by ${c.by || 'an investigator'}${c.at ? ' on ' + fmtAt(c.at) : ''}${c.reason ? '. Reason: ' + c.reason : ''}. `
                    + 'The machine output is kept in VIPER. ' + tip;
                return `<div class="mp-tr-label is-corr" title="${esc(ctip)}">Machine translation from ${esc(langName(row.src))}, corrected by investigator (${esc(c.by || 'investigator')}${c.at ? ', ' + esc(fmtAt(c.at).slice(0, 10)) : ''}) · not certified</div>`;
            }
            return `<div class="mp-tr-label" title="${esc(tip)}">Machine translation from ${esc(langName(row.src))} (${esc(eng.trim())}, ${esc(pack)}) · not certified</div>`;
        },

        /** The English shown: the investigator's correction when there is one, else the machine output. */
        _trEn(row) { return row.corr && typeof row.corr.text === 'string' ? row.corr.text : row.text; },

        // ─── hooks used by mp-ui.js ─────────────────────────────────────

        _msgTextHtml(r) {
            const orig = (lang) => `<div class="mp-msg-text"${lang ? ` lang="${esc(lang)}"` : ''}>${r.text ? esc(r.text) : '<span class="mp-novalue">no text</span>'}</div>`;
            const s = this._trState(r);
            if (!s) return orig('');
            const view = this._trViewFor(r);
            const la = s.lang && s.lang !== 'und' && s.lang !== 'zh' ? s.lang : '';
            if (s.kind === 'en') return orig('en') + (view !== 'orig' && s.show ? '<div class="mp-tr-state"><span class="mp-tr-tag" title="Detected as English; not translated">en</span></div>' : '');
            if (view === 'orig') return orig(la);
            if (s.kind === 'ok') {
                const en = `<div class="mp-msg-text mp-tr-en" lang="en">${esc(this._trEn(s.row))}</div>${this._trLabel(s.row)}`;
                return view === 'en' ? en : orig(la) + `<div class="mp-tr-split">${en}</div>`;
            }
            if (!s.show || !s.reason && s.kind === 'none') return orig(la);
            const why = s.kind === 'pending' ? 'pending · in job' : 'not translated · ' + s.reason;
            return orig(la) + `<div class="mp-tr-state ${s.kind === 'error' ? 'is-err' : ''}">${esc(why)}</div>`;
        },

        _msgActsExt(r) {
            const s = this._trState(r);
            if (!s || s.kind !== 'ok') return '';
            const showing = this._trViewFor(r);
            const label = showing === 'orig' ? 'Show English' : 'Show original';
            return `<button class="mp-ico mp-tr-flip ${this._trFlips && this._trFlips.has(r.recordId) ? 'is-on' : ''}" data-mp-act="tr-flip" data-rid="${esc(r.recordId)}" title="${label} (this message, until you change the view)">⇄</button>`;
        },

        _chatHeadExt(t) {
            if (!this._trActive() || !t) return '';
            const T = this._tr;
            const tl = {};
            let und = 0;
            for (const r of t.records) {
                if (!r.text) continue;
                const d = T.dets.get(r.recordId);
                if (!d || d.conf === 'uncertain') { if (!d || !QUIET_REASONS[d.reason]) und++; } else tl[d.lang] = (tl[d.lang] || 0) + 1;
            }
            const parts = Object.entries(tl).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l, n]) => `${langName(l)} ${n.toLocaleString()}`);
            const ov = (T.srv.overrides.thread || {})[t.key] || '';
            const p = this._trPrefs();
            const tv = p.threads[t.key] || '';
            const modeName = (MODES.find(m => m[0] === p.mode) || MODES[2])[1];
            let need = 0, done = 0, should = 0;
            for (const r of t.records) {
                if (!this._trShould(r)) continue;
                should++;
                const s = this._trState(r);
                if (s && s.kind === 'ok') done++;
                else if (s && s.kind !== 'pending' && T.srv.packs && T.srv.packs[s.lang]) need++;
            }
            const opts = this._trLangOpts(ov);
            const vopts = MODES.map(([k, l]) => `<option value="${k}" ${tv === k ? 'selected' : ''}>${l}</option>`).join('');
            let act = '';
            if (need) act = `<button class="mp-btn mp-btn-accent" data-mp-act="tr-thread" title="Translate the messages of this conversation that have a language assigned">Translate conversation (${need.toLocaleString()})</button>`;
            else if (should && done === should) act = `<span class="mp-sub">✓ ${plural(done, 'message', 'messages')} translated</span>`;
            else if (!should && !T.srv.confirm) act = '<span class="mp-sub">Confirm the languages above, or set this conversation\'s language, to translate it.</span>';
            const ovPack = ov && ov !== 'en' && PACK_LANGS.includes(ov) && this._trPackInfo(ov) !== 'ready'
                ? `<span class="mp-tr-packnote">${esc(langName(ov))}: ${this._trPackStatus(ov)}</span>` : '';
            return `<div class="mp-tr-thead">
                <span class="mp-sub" title="Found by VIPER's language detection on this computer; it can be wrong">🌐 ${parts.length ? esc(parts.join(' · ')) : 'no language detected'}${und ? ` · ${und.toLocaleString()} not assigned` : ''}</span>
                <label class="mp-tr-lbl">Language <select class="mp-tr-sel" data-mp-trtlang title="Set the language of this conversation's messages (instead of the detection). ✓ = language pack installed on this computer."><option value="">As detected</option>${opts}</select></label>
                <label class="mp-tr-lbl">Show <select class="mp-tr-sel" data-mp-trtview title="How this conversation is shown"><option value="">Default (${modeName})</option>${vopts}</select></label>
                ${act}
                ${ovPack}
            </div>`;
        },

        _convoLoadedExt(ext) { this._trBoot(ext, this._threadOf); },

        /** Messages in Table mode: same detection and translations; shown in the record view. */
        _tableLoadedExt(ext) {
            if (!globalOn() || !LD()) { this._tr = null; return; }
            const threadOf = new Map();
            for (const t of A().threadsOf(this._all || [])) for (const r of t.records) threadOf.set(r.recordId, t.key);
            this._trBoot(ext, threadOf);
        },

        _trBoot(ext, threadOf) {
            this._trFlips = this._trFlips || new Set();
            this._trListen();
            if (!globalOn() || !LD()) { this._tr = null; this._trPaintSlot(); return; }
            const T = this._trEnsure(ext);
            T.threadOf = threadOf || new Map();
            this._trPaintSlot();
            this._trRepaintDetail();
            const all = this._all;
            const boot = this._trBootTok = {};
            setTimeout(async () => {
                if (this._tr !== T || this._trBootTok !== boot || this._listExt !== ext) return;
                const det = this._trDetect(ext.noteKey, all, T.threadOf);
                T.dets = det.dets; T.summary = det.summary;
                const pHash = T.hashes ? null : this._trHashAll(T, all);
                await this._trLoad(!T.srv);
                if (this._tr !== T) return;
                this._trRefresh();
                if (pHash) { await pHash; if (this._tr === T) this._trRefresh(); }
                await this._trCatalogLoad();
                if (this._tr === T) this._trRefresh();
            }, 0);
        },

        // ─── record view (Conversations dock and Table mode) ────────────

        _detailExt(r) {
            if (!r || r.kind !== 'message' || !r.text || !globalOn() || !LD()) return '';
            return `<div class="mp-trdet" data-mp-trdet>${this._trDetInner(r)}</div>`;
        },

        _trDetInner(r) {
            const T = this._tr;
            const head = '<div class="mp-trdet-h">🌐 Language and translation</div>';
            if (!T || !T.dets || !T.srv) return head + `<div class="mp-sub">${T && T.err ? esc(T.err) : 'Checking the language…'}</div>`;
            if (this._trOff(T.srv)) return head + '<div class="mp-sub">Translation is off for this extraction. The message is shown as recorded.</div>';
            const L = this._trLang(r);
            const d = L.det;
            const o = ((T.srv.overrides && T.srv.overrides.msg) || {})[r.recordId] || '';
            let src;
            if (L.by === 'msg') src = `${esc(langName(L.lang))} <span class="mp-sub">· set by you for this message</span>`;
            else if (L.by === 'thread') src = `${esc(langName(L.lang))} <span class="mp-sub">· set by you for this conversation</span>`;
            else if (!d || d.conf === 'uncertain') src = `<span class="mp-sub">no language assigned (${esc(LD().reasonText(d ? d.reason : 'not_determined'))})</span>`;
            else src = `${esc(langName(d.lang))} <span class="mp-sub">· detected on this computer (${d.conf === 'high' ? 'high' : 'medium'} confidence${d.reason && d.reason !== 'ok' ? ', ' + esc(LD().reasonText(d.reason)) : ''}); it can be wrong</span>`;
            const s = this._trState(r);
            let body = '';
            if (s && s.kind === 'ok') body = this._trOkBody(r, s.row);
            else if (s && s.kind === 'pending') body = '<div class="mp-tr-state">pending · in job</div>';
            else if (s && s.kind === 'en') body = '<div class="mp-tr-state">English · not translated</div>';
            else if (s && s.kind === 'error') body = `<div class="mp-tr-state is-err">not translated · ${esc(s.reason)}</div>`;
            else if (s && s.reason) body = `<div class="mp-tr-state">not translated · ${esc(s.reason)}</div>`;
            const can = this._trNeed([r]).length > 0;
            const packMissing = PACK_LANGS.includes(L.lang) && !(T.srv.packs && T.srv.packs[L.lang]) && (L.by !== 'det' || (d && d.conf !== 'uncertain'));
            const opts = this._trLangOpts(o);
            const inherit = L.by === 'thread' || (!o && ((T.srv.overrides.thread || {})[this._trThreadOf().get(r.recordId)])) ? 'As the conversation' : 'As detected';
            return `${head}
                <div class="mp-tr-row"><span class="mp-sub">Language:</span> <span>${src}</span></div>
                ${body}
                <div class="mp-tr-row">
                    <label class="mp-tr-lbl">This message <select class="mp-tr-sel" data-mp-trmlang title="Set the language of this message only (instead of the conversation setting or the detection). ✓ = language pack installed on this computer."><option value="">${inherit}</option>${opts}</select></label>
                    ${can ? '<button class="mp-btn mp-btn-accent" data-mp-act="tr-msg" title="Translate this message on this computer">Translate this message</button>' : ''}
                </div>
                ${packMissing ? `<div class="mp-tr-row">${this._trPackStatus(L.lang)}</div>` : ''}
                ${!can && s && s.kind === 'none' && L.by === 'det' && d && d.conf !== 'uncertain' && !(T.srv.confirm && T.srv.confirm.langs.includes(L.lang))
                    ? '<div class="mp-sub">Confirm the languages in Messages › Conversations, or set this message\'s language, to translate it.</div>' : ''}`;
        },

        _trRepaintDetail(force) {
            const el = this._q('[data-mp-trdet]');
            if (!el) return;
            const r = this._sel ? this._sel() : null;
            // Do not rebuild an open correction form on background updates (cursor and focus would be lost).
            if (!force && r && this._trEdit && this._trEdit.rid === r.recordId) return;
            if (r && r.kind === 'message') el.innerHTML = this._trDetInner(r);
        },

        /** Keep what the investigator typed in the correction form. */
        _trEditSync() {
            const ed = this._trEdit;
            if (!ed) return;
            const ta = this._q('[data-mp-tredit]'), rs = this._q('[data-mp-trreason]');
            if (ta && typeof ta.value === 'string') ed.text = ta.value;
            if (rs && typeof rs.value === 'string') ed.reason = rs.value;
        },

        /** Record view for a translated message: English, correction form, change from machine output, history. */
        _trOkBody(r, row) {
            const c = row.corr;
            const ed = this._trEdit && this._trEdit.rid === r.recordId ? this._trEdit : null;
            let h = '';
            if (ed) {
                this._trEditSync();
                h += `<div class="mp-tr-edit">
                    <label class="mp-tr-editl">English for this message
                        <textarea class="mp-tr-ta" data-mp-tredit rows="4" maxlength="${MAX_TEXT}" lang="en">${esc(ed.text)}</textarea></label>
                    <label class="mp-tr-editl">Reason (optional; kept with the correction and printed in reports)
                        <input class="mp-tr-reason" data-mp-trreason maxlength="500" value="${esc(ed.reason)}"></label>
                    <div class="mp-tr-row">
                        <button class="mp-btn mp-btn-accent" data-mp-act="tr-edit-save">Save correction</button>
                        <button class="mp-btn" data-mp-act="tr-edit-cancel">Cancel</button>
                    </div>
                    <div class="mp-sub">The machine output is kept. The correction is recorded with your name and the time.</div>
                </div>`;
            } else {
                h += `<div class="mp-msg-text mp-tr-en" lang="en">${esc(this._trEn(row))}</div>${this._trLabel(row)}`;
            }
            if (c && !ed) {
                const w = WD();
                const ops = w ? w.diff(row.text, c.text) : null;
                h += '<div class="mp-tr-diffh">Change from machine output</div>';
                if (ops) h += w.same(ops) ? '<div class="mp-tr-diff mp-sub">No word changes</div>'
                    : `<div class="mp-tr-diff" lang="en">${w.toHtml(ops, { esc, delClass: 'mp-tr-del', insClass: 'mp-tr-ins' })}</div>`;
                h += `<div class="mp-sub">Corrected by ${esc(c.by || 'investigator')} · ${esc(fmtAt(c.at))} · Reason: ${c.reason ? esc(c.reason) : 'not given'} · Machine output retained in VIPER.</div>`;
                if (c.earlier && c.earlier.length) {
                    h += `<div class="mp-sub">${plural(c.earlier.length, 'earlier correction', 'earlier corrections')}: ${esc(c.earlier.map(e => (e.by || 'investigator') + ', ' + fmtAt(e.at)).join('; '))}</div>`;
                }
                h += `<div class="mp-tr-mach"><div class="mp-tr-diffh">Machine output (kept)</div><div class="mp-msg-text" lang="en">${esc(row.text)}</div>${this._trLabel(Object.assign({}, row, { corr: null }))}</div>`;
            }
            if (!ed) {
                h += `<div class="mp-tr-row"><button class="mp-btn" data-mp-act="tr-edit" title="Correct the English. The machine output is kept.">Edit English</button>
                    ${c ? '<button class="mp-btn" data-mp-act="tr-revert" title="Show the machine translation again. Your correction stays in the history.">Revert to machine</button>' : ''}</div>`;
            }
            const hist = row.corrHist || [];
            if (hist.length) {
                h += `<details class="mp-tr-hist"><summary>Correction history (${hist.length.toLocaleString()})</summary>${hist.slice().reverse().map(e => `<div class="mp-tr-histrow">${e.revert
                    ? `Reverted to machine by ${esc(e.by || 'investigator')} · ${esc(fmtAt(e.at))}`
                    : `Corrected by ${esc(e.by || 'investigator')} · ${esc(fmtAt(e.at))}${e.reason ? ' · Reason: ' + esc(e.reason) : ''}<div class="mp-msg-text" lang="en">${esc(e.text)}</div>`}</div>`).join('')}</details>`;
            }
            if (row.corrOther) {
                h += `<div class="mp-sub">${plural(row.corrOther, 'correction entry belongs', 'correction entries belong')} to an earlier machine translation of this message (kept in VIPER, not shown here).</div>`;
            }
            return h;
        },

        _trAuditView(scope, mode, previous) {
            const a = api();
            if (typeof a.translationViewChanged !== 'function' || mode === previous) return;
            const T = this._tr;
            Promise.resolve(a.translationViewChanged({ caseNumber: this.m.caseNumber, noteKey: T ? T.noteKey : undefined, scope, mode, previous }))
                .catch(() => {});
        },

        _searchExt(r, q) {
            if (!this._trActive()) return false;
            const rv = this._trRowFor(r);
            if (!rv || rv.wait || rv.row.status !== 'ok' || !rv.row.text) return false;
            // Both the current English (corrected) and the machine output are searched.
            if (rv.row._lc == null) rv.row._lc = ((rv.row.corr ? String(this._trEn(rv.row)) + '\n' : '') + String(rv.row.text)).toLowerCase();
            return rv.row._lc.indexOf(q) >= 0;
        },

        _ovCardsExt(ext) {
            if (A().coverage(ext, 'message').state !== 'imported') return '';
            return '<div class="mp-card"><div class="mp-card-h">🌐 Languages in messages</div><div data-mp-trov class="mp-sub">Checking…</div></div>';
        },

        async _ovFillExt(main, ext, tok) {
            const slot = main.querySelector('[data-mp-trov]');
            if (!slot) return;
            if (!globalOn() || !LD()) {
                slot.innerHTML = 'Offline translation is off. Turn it on in Settings › Language packs to see the languages found in the messages and translate them.';
                return;
            }
            const res = await this.m.loadRecords(ext, 'message');
            if (tok !== this._paintTok || !slot.isConnected) return;
            const recs = res.records || [];
            const threadOf = new Map();
            for (const t of A().threadsOf(recs)) for (const r of t.records) threadOf.set(r.recordId, t.key);
            await new Promise(r => setTimeout(r, 0));
            if (tok !== this._paintTok || !slot.isConnected) return;
            const det = this._trDetect(ext.noteKey, recs, threadOf);
            const T = this._trEnsure(ext);
            if (!T.srv) await this._trLoad(true);
            if (tok !== this._paintTok || !slot.isConnected) return;
            const S = det.summary;
            const top = S.languages.slice(0, 6);
            const nTr = T.srv ? Object.values(T.srv.rows).filter(x => x.status === 'ok').length : 0;
            const status = !T.srv ? esc(T.err || '') : this._trOff(T.srv) ? 'Translation is off for this extraction.'
                : T.srv.confirm ? `Chosen for translation: ${esc(T.srv.confirm.langs.map(langName).join(', '))}. ${plural(nTr, 'message', 'messages')} translated.`
                : S.suggested ? 'Nothing translated yet. Open Messages to confirm the languages.' : '';
            slot.classList.remove('mp-sub');
            slot.innerHTML = `
                ${top.length ? `<table class="mp-kv">${top.map(L => `<tr><th>${esc(L.name)}</th><td>${plural(L.messages, 'message', 'messages')} · ${plural(L.threads, 'conversation', 'conversations')}</td></tr>`).join('')}</table>`
                    : '<div class="mp-sub">No language found in the message text.</div>'}
                ${S.languages.length > top.length ? `<div class="mp-sub">and ${S.languages.length - top.length} more</div>` : ''}
                ${S.uncertainTotal ? `<div class="mp-sub">${esc(this._trUncertainText(S))}</div>` : ''}
                ${status ? `<div class="mp-sub">${status}</div>` : ''}
                <div class="mp-sub mp-caveat">Worked out on this computer from the letters and common words in each message (${esc(S.version)}). It can be wrong.</div>
                <button class="mp-link" data-mp-act="kind" data-kind="message">Open messages</button>`;
        },

        // ─── push to Evidence: translations in the report ───────────────

        /**
         * Called before flagged items are pushed to Evidence.
         * Translation off (Settings or this extraction), or no flagged message
         * → {} (the report shows the original only; no dialog).
         * On → options dialog; null when cancelled, else { translation }.
         */
        async _pushExt(ext) {
            if (!ext || !globalOn() || !LD()) return {};
            const fl = await this.m.flaggedFor(ext);
            const msgs = (fl.found || []).filter(r => r && r.kind === 'message' && r.flag && r.flag.key);
            if (!msgs.length) return {};
            const res = await this.m.loadRecords(ext, 'message');
            const recs = res.records || [];
            const T = this._trEnsure(ext);
            if (!T.threadOf || !T.threadOf.size) {
                const threadOf = new Map();
                for (const t of A().threadsOf(recs)) for (const r of t.records) threadOf.set(r.recordId, t.key);
                T.threadOf = threadOf;
            }
            if (!T.dets) { const det = this._trDetect(ext.noteKey, recs, T.threadOf); T.dets = det.dets; T.summary = det.summary; }
            await this._trLoad(!T.srv);
            if (this._tr !== T) return {};
            if (!T.srv) {
                const msg = `Translations could not be read: ${T.err || 'unknown error'} Push the report with the original messages only?`;
                const ok = typeof root.viperConfirm === 'function' ? await root.viperConfirm(esc(msg), { okText: 'Push original only' }) : true;
                return ok ? {} : null;
            }
            if (this._trOff(T.srv)) return {};
            if (T.hashes == null) await this._trHashAll(T, recs);
            if (this._tr !== T) return {};
            const items = msgs.map(r => this._trReportItem(r, ext));
            const o = await this._trReportDialog(ext, items);
            if (!o) return null;
            const sections = {};
            const keyField = ext.engine === 'datapilot' ? 'uid' : 'id';
            for (const it of items) {
                const S = sections[it.section] || (sections[it.section] = { keyField, items: {} });
                S.items[it.key] = it.req;
            }
            let createdBy = '';
            try { createdBy = (typeof root._officerIdentity === 'function' && root._officerIdentity().who) || ''; } catch (_) {}
            if (!createdBy) { try { createdBy = root.localStorage.getItem('viper_customer_name') || ''; } catch (_) {} }
            return {
                translation: {
                    noteKey: ext.noteKey, layout: o.layout, engineLine: o.engineLine, provenanceLine: o.provenanceLine,
                    notes: o.notes, diff: o.diff, pdf: o.pdf, createdBy,
                    extraction: { label: ext.label || '', vendorLabel: ext.vendorLabel || '', sourcePath: ext.sourcePath || '' },
                    sections,
                },
            };
        },

        /** What the report needs to know about one flagged message. The main process checks the text again. */
        _trReportItem(r, ext) {
            const L = this._trLang(r);
            const d = L.det;
            const assigned = L.by !== 'det' || (d && d.conf !== 'uncertain');
            const lang = assigned && L.lang ? L.lang : 'und';
            let state = 'none', reason = '';
            const s = r.text ? this._trStateOf(r) : null;
            if (!r.text) reason = 'no text to translate';
            else if (!s) reason = 'not checked';
            else if (s.kind === 'en') state = 'en';
            else if (s.kind === 'ok') state = 'ok';
            else if (s.kind === 'pending') state = 'pending';
            else if (s.kind === 'error') { state = 'error'; reason = 'the translation failed (' + s.reason + ')'; }
            else reason = s.reason || ('nothing to translate' + (d && d.reason ? ' (' + LD().reasonText(d.reason) + ')' : ''));
            let note = '';
            try { const n = this.m.getNote(ext, r); note = (n && n.text) || ''; } catch (_) {}
            const pv = r.provenance || {};
            return {
                section: r.flag.section, key: String(r.flag.key).trim(), state,
                corrected: !!(s && s.kind === 'ok' && s.row.corr),
                req: {
                    rid: r.recordId, lang, langBy: L.by, state, reason,
                    time: { display: (r.time && r.time.display) || '', basis: (r.time && r.time.basisLabel) || '' },
                    thread: r.threadTitle || r.person || '', app: (r.cells && r.cells.service) || '', dir: (r.cells && r.cells.dir) || '',
                    provenance: { vendorLabel: pv.vendorLabel || '', sourcePath: pv.sourcePath || '', locator: pv.locator || '' },
                    note,
                },
            };
        },

        /** Options for a report with translations. Resolves null when cancelled. */
        _trReportDialog(ext, items) {
            return new Promise((resolve) => {
                if (typeof this._closeModal === 'function') this._closeModal();
                const c = { ok: 0, en: 0, other: 0, notes: 0, corr: 0 };
                for (const it of items) {
                    if (it.state === 'ok') c.ok++; else if (it.state === 'en') c.en++; else c.other++;
                    if (it.req.note) c.notes++;
                    if (it.corrected) c.corr++;
                }
                const ov = document.createElement('div');
                ov.className = 'mp-modal';
                ov.setAttribute('data-mp-modal', '');
                ov.innerHTML = `
                    <div class="mp-modal-card glass-card mp-trrep" role="dialog" aria-label="Report with translations">
                        <div class="mp-modal-h"><h3>🌐 Report with translations</h3><button class="mp-x" data-mp-r="cancel" title="Close (Esc)">×</button></div>
                        <p class="mp-sub">${plural(items.length, 'flagged message', 'flagged messages')}: ${c.ok.toLocaleString()} translated${c.corr ? ` (${c.corr.toLocaleString()} corrected by an investigator)` : ''} · ${c.en.toLocaleString()} English · ${c.other.toLocaleString()} not translated.
                            Every message is shown as recorded; each translation sits next to it, marked “Machine translation · not certified”.</p>
                        <div class="mp-trrep-opts">
                            <div class="mp-trrep-h">Layout</div>
                            <label class="mp-trrep-o"><input type="radio" name="mp-trrep-layout" value="side" checked> Side by side (Original | English)</label>
                            <label class="mp-trrep-o"><input type="radio" name="mp-trrep-layout" value="stacked"> Stacked (Original above English)</label>
                            <div class="mp-trrep-h">Include</div>
                            <label class="mp-trrep-o"><input type="checkbox" data-mp-ro="engineLine" checked> Engine, language pack and job under each translation</label>
                            <label class="mp-trrep-o"><input type="checkbox" data-mp-ro="diff" checked> Word-level changes for corrected translations (struck-through = removed, bold underlined = added)</label>
                            <label class="mp-trrep-o"><input type="checkbox" data-mp-ro="provenanceLine" checked> Where each message was found (tool, file, location)</label>
                            <label class="mp-trrep-o"><input type="checkbox" data-mp-ro="notes" ${c.notes ? 'checked' : 'disabled'}> Investigator notes ${c.notes ? `(${c.notes.toLocaleString()})` : '(none on these messages)'}</label>
                        </div>
                        <p class="mp-sub mp-caveat">Machine translation for investigative use only; not a certified translation. A certified translation by a qualified translator is required before this content is relied on in court. This line is printed on every page.</p>
                        <p class="mp-sub">The report is saved to the case's Evidence with the other flagged items. The PDF is made from the same report.</p>
                        <div class="mp-trrep-btns">
                            <button class="mp-btn" data-mp-r="cancel">Cancel</button>
                            <button class="mp-btn" data-mp-r="html">Create HTML report</button>
                            <button class="mp-btn mp-btn-accent" data-mp-r="pdf">Create PDF report</button>
                        </div>
                    </div>`;
                let done = false;
                const finish = (v) => { if (done) return; done = true; resolve(v); };
                ov._onClose = () => finish(null);
                ov.addEventListener('click', (e) => {
                    if (e.target === ov) return this._closeModal();
                    const b = e.target.closest && e.target.closest('[data-mp-r]');
                    if (!b) return;
                    const what = b.getAttribute('data-mp-r');
                    if (what === 'cancel') return this._closeModal();
                    const lay = ov.querySelector('input[name="mp-trrep-layout"]:checked');
                    const on = (k) => { const x = ov.querySelector(`[data-mp-ro="${k}"]`); return !!(x && x.checked); };
                    const v = { layout: lay && lay.value === 'stacked' ? 'stacked' : 'side', engineLine: on('engineLine'),
                                provenanceLine: on('provenanceLine'), notes: on('notes'), diff: on('diff'), pdf: what === 'pdf' };
                    finish(v);
                    this._closeModal();
                });
                document.body.appendChild(ov);
                this._modal = ov;
                const first = ov.querySelector('[data-mp-r="pdf"]');
                if (first && typeof first.focus === 'function') first.focus();
            });
        },

        // ─── bar above the conversations ────────────────────────────────

        _trUncertainText(S) {
            const u = S.uncertain || {};
            const parts = UNCERTAIN_WORDS.filter(([k]) => u[k]).map(([k, w]) => `${u[k].toLocaleString()} ${w}`);
            return `${plural(S.uncertainTotal, 'message has', 'messages have')} no language assigned${parts.length ? ' (' + parts.join(', ') + ')' : ''}.`;
        },

        _trPackStatus(lang) {
            const T = this._tr;
            if (T.srv.packs && T.srv.packs[lang]) return '<span class="mp-tr-ok">language pack ready</span>';
            if (!PACK_LANGS.includes(lang)) return `<span class="mp-sub">no language pack for ${esc(langName(lang))} in this version of VIPER</span>`;
            const info = this._trPackInfo(lang);
            if (info === 'off') return '<span class="mp-sub">language pack installed but turned off — turn it on in Settings › Language packs</span>';
            if (info === 'failed') return '<span class="mp-sub">language pack failed its check — see Settings › Language packs</span>';
            const c = (this._trCatalog || []).find(x => x.src === lang && x.tgt === 'en');
            if (!this._trCatalog) return '<span class="mp-sub">checking language packs…</span>';
            if (!c) return `<span class="mp-sub">no language pack for ${esc(langName(lang))} in this version of VIPER</span>`;
            const mb = c.sizeBytes ? ` (${Math.max(1, Math.round(c.sizeBytes / 1048576))} MB)` : '';
            const busy = T.busy === 'dl:' + c.key;
            return `<span class="mp-sub">language pack not installed</span>
                <button class="mp-link" data-mp-act="tr-dl" data-key="${esc(c.key)}" ${T.busy ? 'disabled' : ''}>${busy ? 'Downloading…' : 'Download' + mb}</button>
                <button class="mp-link" data-mp-act="tr-file" ${T.busy ? 'disabled' : ''}>Install from file…</button>`;
        },

        _trModeSeg() {
            const m = this._trPrefs().mode;
            return `<span class="mp-seg" title="How translated messages are shown (each conversation can have its own setting)">${MODES.map(([k, l]) => `<button class="${m === k ? 'is-on' : ''}" data-mp-act="tr-mode" data-mode="${k}">${l}</button>`).join('')}</span>`;
        },

        _trCounts(recs) {
            const T = this._tr;
            const c = { should: 0, ok: 0, err: 0, pending: 0, waiting: 0, need: 0, waitLangs: new Set() };
            for (const r of recs) {
                if (!this._trShould(r)) continue;
                c.should++;
                const s = this._trState(r);
                if (!s) continue;
                if (s.kind === 'ok') c.ok++;
                else if (s.kind === 'pending') c.pending++;
                else if (!T.srv.packs || !T.srv.packs[s.lang]) { c.waiting++; c.waitLangs.add(s.lang); }
                else { c.need++; if (s.kind === 'error') c.err++; }
            }
            return c;
        },

        _trPaintSlot() {
            const el = this._q('[data-mp-trslot]');
            if (!el) return;
            if (!globalOn() || !LD()) {
                let hidden = false;
                try { hidden = root.localStorage.getItem(HINT_KEY) === '1'; } catch (_) {}
                el.innerHTML = hidden ? '' : `<div class="mp-tr-bar is-quiet">🌐 <span class="mp-grow">Offline translation is off. Turn it on in <b>Settings › Language packs</b> to translate messages written in other languages into English on this computer.</span>
                    <button class="mp-link" data-mp-act="tr-hint-hide">Hide</button></div>`;
                return;
            }
            const T = this._tr;
            if (!T || !T.dets || !T.srv) {
                el.innerHTML = T && T.err ? `<div class="mp-tr-bar is-quiet">🌐 ${esc(T.err)}</div>` : '<div class="mp-tr-bar is-quiet">🌐 Checking the languages of the messages…</div>';
                return;
            }
            const srv = T.srv;
            if (T.err) { el.innerHTML = `<div class="mp-tr-bar is-quiet">🌐 ${esc(T.err)}</div>`; return; }
            if (this._trOff(srv)) {
                const caseOff = srv.enabled == null && srv.caseEnabled === false;
                el.innerHTML = `<div class="mp-tr-bar is-quiet">🌐 <span class="mp-grow">Translation is off for this ${caseOff ? 'case' : 'extraction'}. Messages are shown as recorded.</span>
                    <button class="mp-link" data-mp-act="tr-on">Turn on for this extraction</button>
                    ${caseOff ? '<button class="mp-link" data-mp-act="tr-case-on">Turn on for the case</button>' : ''}</div>`;
                return;
            }
            const S = T.summary;
            const others = S.languages.filter(L => L.lang !== 'en');
            const suggesting = T.reconfirm || (!srv.confirm && (!srv.dismissed || T.showSuggest));
            if (suggesting && !others.length) {
                el.innerHTML = `<div class="mp-tr-bar is-quiet">🌐 <span class="mp-grow">No language other than English was found in the message text.
                    ${S.uncertainTotal ? esc(this._trUncertainText(S)) : ''} You can set the language of a conversation in its header.</span>
                    ${T.reconfirm ? '<button class="mp-link" data-mp-act="tr-cancel">Close</button>' : ''}</div>`;
                return;
            }
            if (suggesting) {
                const sug = S.suggested;
                const picked = T.pick || new Set(srv.confirm ? srv.confirm.langs : [sug.lang]);
                T.pick = picked;
                const list = T.showChange || T.reconfirm;
                const opts = list ? `<div class="mp-tr-opts">${others.map(L => `
                    <label class="mp-tr-opt"><input type="checkbox" data-mp-trlang value="${esc(L.lang)}" ${picked.has(L.lang) ? 'checked' : ''}>
                        <b>${esc(L.name)}</b> — ${plural(L.messages, 'message', 'messages')} in ${plural(L.threads, 'conversation', 'conversations')} · ${this._trPackStatus(L.lang)}</label>`).join('')}</div>`
                    : `<div class="mp-tr-row">${this._trPackStatus(sug.lang)}</div>`;
                const names = Array.from(picked).filter(l => others.some(L => L.lang === l)).map(langName);
                el.innerHTML = `<div class="mp-tr-bar mp-tr-suggest">
                    <div>🌐 Suggested language: <b>${esc(sug.name)}</b>, found in ${plural(sug.messages, 'message', 'messages')} across ${plural(sug.threads, 'thread', 'threads')}.</div>
                    ${opts}
                    ${S.uncertainTotal ? `<div class="mp-sub">${esc(this._trUncertainText(S))}</div>` : ''}
                    ${S.mixedThreads ? `<div class="mp-sub">${plural(S.mixedThreads, 'thread contains', 'threads contain')} more than one language.</div>` : ''}
                    <div class="mp-sub mp-caveat">Nothing is translated until you choose. The language is worked out on this computer from the letters and common words in each message; it can be wrong. You can set the language of any conversation in its header.</div>
                    <div class="mp-tr-row">
                        <button class="mp-btn mp-btn-accent" data-mp-act="tr-confirm" ${names.length ? '' : 'disabled'}>Confirm${names.length ? ' ' + esc(names.join(', ')) : ''}</button>
                        ${list ? '' : '<button class="mp-btn" data-mp-act="tr-change">Change…</button>'}
                        ${T.reconfirm ? '<button class="mp-btn mp-btn-quiet" data-mp-act="tr-cancel">Cancel</button>' : '<button class="mp-btn mp-btn-quiet" data-mp-act="tr-dismiss">Not now</button>'}
                        <span class="mp-grow"></span>
                        <button class="mp-link" data-mp-act="tr-off" title="Do not suggest or show translations for this extraction">Turn off for this extraction</button>
                        <button class="mp-link" data-mp-act="tr-case-off" title="Do not suggest or show translations in any extraction of this case">Turn off for the case</button>
                    </div></div>`;
                return;
            }
            if (!srv.confirm) {
                el.innerHTML = `<div class="mp-tr-bar is-quiet">🌐 <span class="mp-grow">Messages in ${esc(others.slice(0, 3).map(L => L.name).join(', '))}${others.length > 3 ? ' and more' : ''} were found. Nothing has been translated.</span>
                    ${Object.keys(srv.rows).length ? this._trModeSeg() : ''}
                    <button class="mp-link" data-mp-act="tr-show">Show suggestion</button></div>`;
                return;
            }
            // Confirmed.
            const c = this._trCounts(this._all || []);
            const job = T.job && (T.job.state === 'running' || T.job.state === 'queued') ? T.job : null;
            let jobHtml = '';
            if (job) {
                const pct = job.total ? Math.floor(job.done / job.total * 100) : 0;
                jobHtml = `<span class="mp-tr-prog">${job.state === 'queued' ? 'Waiting to start…' : `Translating ${job.done.toLocaleString()} of ${job.total.toLocaleString()}`}
                    <progress max="100" value="${pct}"></progress>
                    <button class="mp-btn" data-mp-act="tr-stop" data-job="${esc(job.id)}" title="Stop; what is translated is kept">Stop</button></span>`;
            } else if (c.need) {
                const last = (srv.jobs || []).slice(-1)[0];
                const cont = last && (last.state === 'interrupted' || last.state === 'stopped') && last.scope === 'extraction';
                jobHtml = `<button class="mp-btn mp-btn-accent" data-mp-act="tr-all" title="Translate every message that has a confirmed language and a ready language pack">${cont ? 'Continue' : 'Translate all'} (${c.need.toLocaleString()})</button>`;
            }
            const missing = Array.from(c.waitLangs).filter(l => PACK_LANGS.includes(l));
            const last = T.lastJob;
            el.innerHTML = `<div class="mp-tr-bar">
                <div class="mp-tr-row">
                    <span>🌐 Translating <b>${esc(srv.confirm.langs.map(langName).join(', '))}</b> into English</span>
                    <button class="mp-link" data-mp-act="tr-reopen">Change</button>
                    ${this._trModeSeg()}
                    <span class="mp-grow"></span>
                    ${jobHtml}
                </div>
                <div class="mp-sub">${c.ok.toLocaleString()} of ${plural(c.should, 'message', 'messages')} translated${c.err ? ` · ${c.err.toLocaleString()} not translated (the reason is under each message)` : ''}${c.waiting ? ` · ${c.waiting.toLocaleString()} wait for a language pack` : ''}${last && last.reused ? ` · last job reused ${last.reused.toLocaleString()} identical` : ''} · machine translation, offline · not certified
                    · <button class="mp-link" data-mp-act="tr-off" title="Show messages as recorded only; translations are kept">Turn off for this extraction</button>
                    · <button class="mp-link" data-mp-act="tr-case-off" title="Show messages as recorded only in every extraction of this case; translations are kept">Turn off for the case</button></div>
                ${missing.map(l => `<div class="mp-tr-row"><b>${esc(langName(l))}:</b> ${this._trPackStatus(l)}</div>`).join('')}
            </div>`;
        },

        _trRefresh() {
            this._trPaintSlot();
            if (this._convoOn && this.st.view === 'list') this._trRepaintChat();
            this._trRepaintDetail();
        },

        /** Repaint the open conversation keeping the first visible message where it was. */
        _trRepaintChat() {
            const sc = this._q('[data-mp-chatscroll]');
            if (!sc || !this._convoOn) return this._paintChat(true);
            const top = sc.getBoundingClientRect().top;
            let anchor = null, off = 0;
            for (const m of sc.querySelectorAll('.mp-msg')) {
                const r = m.getBoundingClientRect();
                if (r.bottom > top) { anchor = m.getAttribute('data-rid'); off = r.top - top; break; }
            }
            const atBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 4;
            this._paintChat(true);
            const sc2 = this._q('[data-mp-chatscroll]');
            if (!sc2) return;
            if (atBottom && !this.st.selId) { sc2.scrollTop = sc2.scrollHeight; return; }
            if (anchor) {
                const m = sc2.querySelector(`.mp-msg[data-rid="${cssEsc(anchor)}"]`);
                if (m) sc2.scrollTop += (m.getBoundingClientRect().top - sc2.getBoundingClientRect().top) - off;
            }
        },

        // ─── actions ────────────────────────────────────────────────────

        _trNeed(recs) {
            const T = this._tr;
            const items = [];
            for (const r of recs) {
                if (!this._trShould(r)) continue;
                const s = this._trState(r);
                if (!s || s.kind === 'ok' || s.kind === 'pending') continue;
                if (!T.srv.packs || !T.srv.packs[s.lang]) continue;
                items.push({ rid: r.recordId, text: r.text, lang: s.lang });
            }
            return items;
        },

        async _trStart(scope, recs, label) {
            const T = this._tr;
            const a = api();
            if (!T || typeof a.translationJobStart !== 'function') return;
            const items = this._trNeed(recs);
            if (!items.length) { toast('Nothing left to translate here.'); return; }
            const r = await a.translationJobStart({ caseNumber: this.m.caseNumber, noteKey: T.noteKey, scope, scopeLabel: label || '', items });
            if (this._tr !== T) return;
            if (!r || !r.ok) { toast((r && r.error) || 'The translation could not start.', 'error'); return; }
            if (r.job.state !== 'done' && !T.finished.has(r.job.id)) {
                T.pending.set(r.job.id, new Set(items.map(i => i.rid)));
                if (!T.job) T.job = r.job;
            }
            await this._trLoad(false);
            this._trRefresh();
        },

        async _trCall(fn, args, after) {
            const a = api();
            if (typeof a[fn] !== 'function') { toast('Restart VIPER to use translation.', 'error'); return null; }
            let r;
            try { r = await a[fn](Object.assign({ caseNumber: this.m.caseNumber }, args)); } catch (e) { r = { ok: false, error: e.message || String(e) }; }
            if (!r || !r.ok) { toast((r && r.error) || 'That did not work.', 'error'); return null; }
            if (after) await after(r);
            return r;
        },

        _onClickExt(act, b, e) {
            if (!act || act.indexOf('tr-') !== 0) return prevClick.call(this, act, b, e);
            const T = this._tr;
            switch (act) {
                case 'tr-hint-hide':
                    try { root.localStorage.setItem(HINT_KEY, '1'); } catch (_) {}
                    return this._trPaintSlot();
                case 'tr-flip': {
                    const rid = b.getAttribute('data-rid');
                    if (!rid) return;
                    this._trFlips = this._trFlips || new Set();
                    if (this._trFlips.has(rid)) this._trFlips.delete(rid); else this._trFlips.add(rid);
                    return this._trRepaintChat();
                }
                case 'tr-mode': {
                    const m = b.getAttribute('data-mode');
                    if (!MODES.some(x => x[0] === m)) return;
                    const prevMode = this._trPrefs().mode;
                    this._trPrefs().mode = m;
                    this._trSavePrefs();
                    this._trAuditView('module', m, prevMode);
                    if (this._trFlips) this._trFlips.clear();
                    return this._trRefresh();
                }
                default: break;
            }
            if (!T || !T.srv) return;
            const nk = { noteKey: T.noteKey };
            switch (act) {
                case 'tr-change': T.showChange = true; return this._trPaintSlot();
                case 'tr-show': T.showSuggest = true; return this._trPaintSlot();
                case 'tr-reopen': T.reconfirm = true; T.pick = new Set(T.srv.confirm ? T.srv.confirm.langs : []); return this._trPaintSlot();
                case 'tr-cancel': T.reconfirm = false; T.pick = null; return this._trPaintSlot();
                case 'tr-confirm': {
                    const S = T.summary;
                    const langs = Array.from(T.pick || []).filter(l => S.languages.some(L => L.lang === l && l !== 'en'));
                    if (!langs.length) { toast('Choose at least one language.'); return; }
                    const counts = {};
                    for (const L of S.languages) if (langs.includes(L.lang)) counts[L.lang] = L.messages;
                    return this._trCall('translationConfirm', Object.assign({ langs, suggested: S.suggested ? S.suggested.lang : null, detector: S.version, counts }, nk), (r) => {
                        T.srv.confirm = r.confirm; T.srv.dismissed = null;
                        T.reconfirm = false; T.showChange = false; T.showSuggest = false; T.pick = null;
                        this._trRefresh();
                    });
                }
                case 'tr-dismiss':
                    return this._trCall('translationDismiss', nk, () => { T.srv.dismissed = { at: new Date().toISOString() }; T.showSuggest = false; this._trPaintSlot(); });
                case 'tr-off': case 'tr-on':
                    return this._trCall('translationSwitch', Object.assign({ enabled: act === 'tr-on' }, nk), async () => { await this._trLoad(true); this._trRefresh(); });
                case 'tr-case-on':
                    return this._trCall('translationSwitch', { enabled: null }, async () => { await this._trLoad(true); this._trRefresh(); });
                case 'tr-case-off':
                    // Case off; this extraction follows the case again (a separate extraction setting would win).
                    return this._trCall('translationSwitch', { enabled: false }, () => this._trCall('translationSwitch', Object.assign({ enabled: null }, nk),
                        async () => { await this._trLoad(true); this._trRefresh(); }));
                case 'tr-msg': {
                    const r = this._sel ? this._sel() : null;
                    if (r && r.kind === 'message') return this._trStart('message', [r], '');
                    return;
                }
                case 'tr-edit': {
                    const r = this._sel ? this._sel() : null;
                    const s = r && r.kind === 'message' ? this._trState(r) : null;
                    if (!s || s.kind !== 'ok') return;
                    this._trEdit = { rid: r.recordId, h: s.row.h, text: this._trEn(s.row), reason: '' };
                    this._trRepaintDetail(true);
                    const ta = this._q('[data-mp-tredit]');
                    if (ta && typeof ta.focus === 'function') ta.focus();
                    return;
                }
                case 'tr-edit-cancel':
                    this._trEdit = null;
                    return this._trRepaintDetail(true);
                case 'tr-edit-save': {
                    const ed = this._trEdit;
                    if (!ed || ed.busy) return;
                    this._trEditSync();
                    if (!String(ed.text || '').trim()) { toast('The corrected English is empty.', 'error'); return; }
                    ed.busy = true;
                    return this._trCall('translationCorrect', { noteKey: T.noteKey, rid: ed.rid, h: ed.h, text: ed.text, reason: ed.reason }, (res) => {
                        T.srv.rows[ed.rid] = res.row;
                        if (this._trEdit === ed) this._trEdit = null;
                        toast('Correction saved. The machine output is kept.', 'success');
                        this._trRefresh();
                    }).then(() => { ed.busy = false; });
                }
                case 'tr-revert': {
                    const r = this._sel ? this._sel() : null;
                    const s = r && r.kind === 'message' ? this._trState(r) : null;
                    if (!s || s.kind !== 'ok' || !s.row.corr) return;
                    const ask = typeof root.viperConfirm === 'function'
                        ? root.viperConfirm(esc('Show the machine translation for this message again? Your correction stays in the correction history.'), { okText: 'Revert to machine' })
                        : Promise.resolve(true);
                    return Promise.resolve(ask).then((yes) => {
                        if (!yes) return null;
                        return this._trCall('translationRevert', { noteKey: T.noteKey, rid: r.recordId, h: s.row.h }, (res) => {
                            T.srv.rows[r.recordId] = res.row;
                            this._trEdit = null;
                            toast('Showing the machine translation again. The correction is kept in the history.', 'success');
                            this._trRefresh();
                        });
                    });
                }
                case 'tr-all': return this._trStart('extraction', this._all || [], '');
                case 'tr-thread': {
                    const t = this._curThread();
                    if (t) return this._trStart('thread', t.records, t.label);
                    return;
                }
                case 'tr-stop': return this._trCall('translationJobCancel', { jobId: b.getAttribute('data-job') });
                case 'tr-dl': case 'tr-file': {
                    if (T.busy) return;
                    const key = b.getAttribute('data-key');
                    T.busy = act === 'tr-dl' ? 'dl:' + key : 'file';
                    this._trPaintSlot();
                    const a = api();
                    const p = act === 'tr-dl' ? (a.translationPackDownload ? a.translationPackDownload(key) : null) : (a.translationPackInstallFile ? a.translationPackInstallFile({}) : null);
                    return Promise.resolve(p).then(async (r) => {
                        if (r && r.ok === false && r.code !== 'CANCELLED') toast(r.error || 'The language pack could not be installed.', 'error');
                        else if (r && r.ok !== false) toast('Language pack ready.', 'success');
                        await this._trCatalogLoad(true);
                        await this._trLoad(true);
                    }).catch((err) => toast(err.message || String(err), 'error')).then(() => {
                        if (this._tr === T) { T.busy = ''; this._trRefresh(); }
                    });
                }
                default: return;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            if (!t.matches || !t.matches('[data-mp-trlang],[data-mp-trtlang],[data-mp-trtview],[data-mp-trmlang]')) return prevChange.call(this, e);
            const T = this._tr;
            if (!T || !T.srv) return;
            if (t.matches('[data-mp-trlang]')) {
                T.pick = T.pick || new Set();
                if (t.checked) T.pick.add(t.value); else T.pick.delete(t.value);
                return this._trPaintSlot();
            }
            if (t.matches('[data-mp-trmlang]')) {
                const r = this._sel ? this._sel() : null;
                if (!r) return;
                const ml = t.value && (PACK_LANGS.includes(t.value) || t.value === 'en') ? t.value : null;
                return this._trCall('translationOverride', { noteKey: T.noteKey, scope: 'msg', ref: r.recordId, lang: ml }, (res) => {
                    T.srv.overrides = res.overrides;
                    this._trRefresh();
                });
            }
            const th = this._curThread();
            if (!th) return;
            if (t.matches('[data-mp-trtview]')) {
                const p = this._trPrefs();
                const prevView = p.threads[th.key] || '';
                if (MODES.some(m => m[0] === t.value)) p.threads[th.key] = t.value; else delete p.threads[th.key];
                this._trSavePrefs();
                this._trAuditView('thread', p.threads[th.key] || '', prevView);
                return this._trRepaintChat();
            }
            const lang = t.value && (PACK_LANGS.includes(t.value) || t.value === 'en') ? t.value : null;
            return this._trCall('translationOverride', { noteKey: T.noteKey, scope: 'thread', ref: th.key, lang }, (r) => {
                T.srv.overrides = r.overrides;
                this._trRefresh();
            });
        },
    });
}(typeof window !== 'undefined' ? window : globalThis));
