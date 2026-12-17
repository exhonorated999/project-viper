/**
 * Mobile Parser — App records by app (UI mixin)
 * ─────────────────────────────────────────────────────────────────────────
 * App records open as a grid of app cards: what each app kept (history,
 * searches, downloads, bookmarks, notes, maps, device activity, removal
 * records, conversations) with counts and the first / last time. An app
 * opens to its own page with one tab per feature:
 *
 *   History        sites grouped by domain, records over time, visits listed
 *   Searches       search words: stored by the app, or read by VIPER from a
 *                  search page address (said which)
 *   Notes          a note reader (folder, state, text as decoded)
 *   Maps           searches and directions / places, positions as stored
 *   Device activity  a day timeline: app use, lock, screen, plugged in,
 *                  battery, notifications (start and end as stored)
 *   Conversations  app messages (also in Messages) and chat-like records
 *   others         plain record lists
 *
 * Logic lives in mp-appdata.js (MobileParserAppData); this file draws it.
 * The Table switch keeps the old list. Every row has the provenance chip
 * and its own flag button; bulk buttons name the count. The software
 * flags nothing. Every time states its clock.
 */
(function (root) {
    'use strict';
    const UI = root.MobileParserUI;
    if (!UI) return;
    const A = () => root.MobileParserAdapters;
    const D = () => root.MobileParserAppData;
    const G = () => root.MobileParserGeo;

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const MODE_KEY = 'viperMobileParserAppsMode';  // 'table' = table; anything else = apps
    const PREF_KEY = 'viperMobileParserApps';      // clock + sort only
    const HOUR = 3600000;
    const LIST_CAP = 200;
    const MORE = 500;
    const LANE_CAP = 15;
    const OTHER_CAP = 8;
    const DAY_STRIP = 400;
    const MSG_CAP = 400;
    const ALL_ACT = '__activity__';
    const SORTS = [['records', 'Most records'], ['last', 'Latest record'], ['name', 'Name']];
    const STATE_WORD = { lock: 'Lock state', screen: 'Screen', plug: 'Plugged in', battery: 'Battery' };
    const MAP_ICON = { search: '🔎', directions: '🧭', place: '📍', other: '•' };
    const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
    const ll = (lat, lng) => `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
    const newest = (a, b) => ((D().timeOf(b) || 0) - (D().timeOf(a) || 0));
    const pct = (v, mx) => Math.round((v / Math.max(1, mx)) * 100);

    const prevClick = UI.prototype._onClickExt;
    const prevChange = UI.prototype._onChangeExt;
    const prevSel = UI.prototype._sel;
    const prevThread = UI.prototype._threadHtml;

    const PAGE_RESET = { tab: null, domain: null, search: null, folder: null, thread: null, threadRid: null, day: null, caps: {} };

    Object.assign(UI.prototype, {

        // ─── mode + preferences ─────────────────────────────────────────

        _appsMode() { try { return localStorage.getItem(MODE_KEY) === 'table' ? 'table' : 'apps'; } catch (_) { return 'apps'; } },
        _isApps() { return this.st.view === 'list' && this.st.kind === 'appdata' && this._appsMode() === 'apps'; },

        _appsSegHtml() {
            const a = this._appsMode() === 'apps';
            return `<span class="mp-seg" title="How app records are shown">
                <button class="${a ? 'is-on' : ''}" data-mp-act="appsmode" data-mode="apps">▦ Apps</button><button class="${a ? '' : 'is-on'}" data-mp-act="appsmode" data-mode="table">☰ Table</button></span>`;
        },

        _apst() {
            if (!this._apS) {
                let s = {};
                try { s = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (_) { s = {}; }
                this._apS = Object.assign({
                    zone: typeof s.zone === 'string' && s.zone ? s.zone : 'UTC',
                    sort: SORTS.some(x => x[0] === s.sort) ? s.sort : 'records',
                    feat: '', extId: null, app: null,
                }, PAGE_RESET, { caps: {} });
            }
            return this._apS;
        },
        _apSave() {
            const p = this._apst();
            try { localStorage.setItem(PREF_KEY, JSON.stringify({ zone: p.zone, sort: p.sort })); } catch (_) {}
        },
        _apClock() { return G().clock(this._apst().zone); },

        _apZoneOpts(tz) {
            const z = this._apst().zone;
            if (typeof this._zoneOptions === 'function') return this._zoneOptions(tz, z);
            return `<option value="UTC" ${z === 'UTC' ? 'selected' : ''}>UTC</option>${tz && tz.zone ? `<option value="${esc(tz.zone)}" ${z === tz.zone ? 'selected' : ''}>Phone setting · ${esc(tz.zone)}</option>` : ''}`;
        },

        // ─── paint ──────────────────────────────────────────────────────

        async _paintApps(main, ext, tok) {
            const ad = A(), p = this._apst();
            if (p.extId !== ext.id) { Object.assign(p, PAGE_RESET, { caps: {}, extId: ext.id, app: null, feat: '' }); }
            main.innerHTML = `
                <div class="mp-listwrap mp-appswrap">
                    <div class="mp-listhead">
                        <h2>🧩 ${esc(ad.KINDS.appdata.label)}</h2>
                        <span class="mp-sub" data-mp-listcount>Loading…</span>
                        ${this._appsSegHtml()}
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter apps, sites, words or values" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                        ${this._chipsHtml()}
                    </div>
                    <div class="mp-mtools mp-atools">
                        <span class="mp-atrail" data-mp-atrail></span>
                        <span class="mp-grow"></span>
                        <label class="mp-mopt" title="Clock used for every time in this view">Clock
                            <select class="mp-msel" data-mp-apps="zone">${this._apZoneOpts(null)}</select></label>
                    </div>
                    <div class="mp-abody" data-mp-abody tabindex="-1"><div class="mp-emptylist">Reading…</div></div>
                </div>`;
            this._apD = null;
            this._insCards = [];
            this._paintDock([], 'Reading…');
            const res = await this.m.loadRecords(ext, 'appdata');
            if (tok !== this._paintTok) return;
            let msgs = [];
            if (ad.coverage(ext, 'message').state === 'imported') {
                try {
                    const mr = await this.m.loadRecords(ext, 'message');
                    msgs = ((mr && mr.records) || []).filter(r => D().appMessage(r));
                } catch (_) { msgs = []; }
                if (tok !== this._paintTok) return;
            }
            const recs = res.state === 'imported' ? (res.records || []) : [];
            this._res = res;
            this._all = recs.concat(msgs);
            this._rows = this._all;
            this._listExt = ext;
            this._listKind = 'appdata';
            this._noteMap = null;
            const body = main.querySelector('[data-mp-abody]');
            if (!this._all.length) {
                const text = res.state === 'error' ? (res.error || 'The list could not be read.') : ad.emptyStateText('appdata', res.state === 'imported' ? 'zero' : res.state);
                main.querySelector('[data-mp-listcount]').textContent = res.state === 'not-parsed' ? 'not parsed' : res.state === 'zero' ? '0 returned' : '';
                if (body) body.innerHTML = `<div class="mp-emptylist">${esc(text)}</div>`;
                this._insCards = ad.insightsFor('appdata', [], ext, res.notes);
                this._paintDock(this._insCards);
                return;
            }
            if (!G() || !D()) {
                if (body) body.innerHTML = '<div class="mp-emptylist">The app view could not start. The Table view lists every record.</div>';
                return;
            }
            try { this._apTz = await this.m.deviceTimeZone(ext); } catch (_) { this._apTz = null; }
            if (tok !== this._paintTok) return;
            const zs = main.querySelector('[data-mp-apps="zone"]');
            if (zs) zs.innerHTML = this._apZoneOpts(this._apTz);
            const d = D();
            const model = d.appsModel(recs, msgs);
            const byId = new Map();
            for (const r of this._all) byId.set(r.recordId, r);
            this._apD = { ext, recs, msgs, res, model, byId, all: this._apAllActivity(recs), memo: new Map() };
            this._apFl = new Map();
            if (p.app && !this._apApp()) Object.assign(p, PAGE_RESET, { caps: {}, app: null });
            // Opened at a record (Flagged, search, a note): go to its app and feature.
            if (this.st.selId && byId.has(this.st.selId)) this._apGoto(byId.get(this.st.selId));
            this._apInsights();
            this._appsApply(false);
            this._paintDock(this._insCards, '');
        },

        /** Every device activity record, as one "all apps" page. */
        _apAllActivity(recs) {
            const d = D();
            const list = recs.filter(r => d.featureOf(r) === 'activity');
            if (!list.length) return null;
            let first = null, last = null, untimed = 0;
            const vendors = new Set();
            for (const r of list) {
                const t = d.timeOf(r);
                if (t == null) untimed++;
                else { if (first == null || t < first) first = t; if (last == null || t > last) last = t; }
                if (r.provenance && r.provenance.vendor) vendors.add(r.provenance.vendor);
            }
            const F = d.FEATURE.activity;
            return { key: ALL_ACT, name: 'Device activity (all apps)', id: '', total: list.length, counts: { activity: list.length },
                     features: [{ id: 'activity', label: F.label, icon: F.icon, n: list.length }], first, last, untimed,
                     vendors: Array.from(vendors), bases: [], recs: list, fromMessages: 0, isAll: true, searchN: 0 };
        },

        _apApp() {
            const x = this._apD, p = this._apst();
            if (!x || !p.app) return null;
            if (p.app === ALL_ACT) return x.all;
            return x.model.byKey.get(p.app) || null;
        },

        _apGoto(rec) {
            const d = D(), p = this._apst();
            const f = d.featureOf(rec);
            Object.assign(p, PAGE_RESET, { caps: {}, app: d.appOf(rec).key, tab: f });
            if (f === 'browse') p.domain = d.domainOf(d.urlOf(rec)) || '__none__';
            if (f === 'chat') p.threadRid = rec.recordId;
            if (f === 'activity') { const t = d.timeOf(rec); if (t != null) p.day = this._apClock().dayKey(t); }
            if (f === 'search' || (f === 'browse' && d.searchOf(rec) && !d.domainOf(d.urlOf(rec)))) {
                const s = d.searchOf(rec);
                if (s) { p.tab = 'search'; p.search = s.words.toLowerCase().replace(/\s+/g, ' ').trim(); }
            }
            this.st.dockTab = 'rec';
            this._apChatBottom = false;
        },

        _apInsights() {
            const ad = A(), x = this._apD, t = x.model.totals;
            const cards = ad.insightsFor('appdata', x.recs, x.ext, x.res.notes);
            const feats = D().FEATURES.filter(f => t.byFeature[f.id]).map(f => `${f.label} ${t.byFeature[f.id].toLocaleString()}`);
            cards.unshift({
                id: 'apps', title: 'Apps',
                text: `${plural(t.apps, 'app', 'apps')} kept these ${plural(t.records, 'record', 'records')}: ${feats.join(' · ')}.`,
                how: 'Grouped by the bundle or package id stored with each record (by the app name when no id is stored). What a record is (history, search, note and so on) comes from the category stored by VIPER\'s reader or DataPilot, then from the names of its stored fields.',
                action: null,
            });
            if (t.fromMessages) {
                cards.push({
                    id: 'appmsg', title: 'Conversations from Messages',
                    text: `${plural(t.fromMessages, 'message', 'messages')} from apps (not SMS, MMS, iMessage or RCS) are shown under their app as Conversations. They are the same records as in Messages; a flag on one is a flag on both.`,
                    how: 'Message records whose stored service is not the phone\'s own texting.', action: null,
                });
            }
            this._insCards = cards;
        },

        _appsApply(keepScroll) {
            if (!this._apD) return;
            this._apCount();
            this._apPaintBody(!!keepScroll);
            this._paintDetail();
        },

        _apCount() {
            const cnt = this._q('[data-mp-listcount]');
            if (!cnt || !this._apD) return;
            const t = this._apD.model.totals;
            cnt.textContent = `${plural(t.apps, 'app', 'apps')} · ${plural(t.records, 'record', 'records')}`;
        },

        /** Repaint the view. keep = keep every scroll position. */
        _apPaintBody(keep) {
            const body = this._q('[data-mp-abody]');
            if (!body || !this._apD) return;
            const old = { top: body.scrollTop, inner: {} };
            if (keep && body.querySelectorAll) body.querySelectorAll('[data-mp-ascroll]').forEach(el => { old.inner[el.getAttribute('data-mp-ascroll')] = [el.scrollTop, el.scrollLeft]; });
            this._apList = [];
            this._apBulkSets = [];
            const app = this._apApp();
            body.innerHTML = app ? this._apPageHtml(app) : this._apGridHtml();
            const trail = this._q('[data-mp-atrail]');
            if (trail) trail.innerHTML = app
                ? `<button class="mp-link" data-mp-act="ap-home" title="Back to every app (Esc)">‹ All apps</button><b class="mp-break">${esc(app.name)}</b>`
                : '<span class="mp-sub">Click an app to open its page.</span>';
            if (!body.querySelectorAll) return;
            if (keep) {
                body.scrollTop = old.top;
                body.querySelectorAll('[data-mp-ascroll]').forEach(el => {
                    const v = old.inner[el.getAttribute('data-mp-ascroll')];
                    if (v) { el.scrollTop = v[0]; el.scrollLeft = v[1]; }
                });
            } else {
                body.scrollTop = 0;
                const s = body.querySelector('.is-sel[data-rid]');
                if (s && s.scrollIntoView) s.scrollIntoView({ block: 'nearest' });
            }
            const chat = body.querySelector('[data-mp-ascroll="chat"]');
            if (chat && (this._apChatBottom || (!keep && !body.querySelector('.mp-aconv .is-sel')))) chat.scrollTop = chat.scrollHeight;
            this._apChatBottom = false;
            const strip = body.querySelector('[data-mp-ascroll="days"]');
            const on = strip && strip.querySelector('.mp-aday.is-on');
            if (on && !(keep && old.inner.days)) strip.scrollLeft = Math.max(0, on.offsetLeft - strip.clientWidth / 2);
        },

        // ─── shared pieces ──────────────────────────────────────────────

        _apMatchFn() {
            const q = this.st.filter.trim().toLowerCase();
            const day = this.st.day;
            if (!q && !day) return null;
            const ad = A();
            return (r) => (!q || String(r.search || '').indexOf(q) >= 0 || this._searchExt(r, q)) && (!day || ad.dayOf(r) === day);
        },
        _apFilterKey() { return this.st.filter.trim().toLowerCase() + '|' + (this.st.day || ''); },
        _apRecs(app) {
            const f = this._apMatchFn();
            return this._apMemo(`recs|${app.key}`, () => (f ? app.recs.filter(f) : app.recs));
        },
        _apMemo(key, fn) {
            const m = this._apD.memo;
            const k = key + '|' + this._apFilterKey();
            if (!m.has(k)) { if (m.size > 60) m.clear(); m.set(k, fn()); }
            return m.get(k);
        },

        _apIsFl(rec) {
            if (!rec || !rec.flag || !this._listExt) return false;
            const sec = rec.flag.section;
            if (!this._apFl) this._apFl = new Map();
            let s = this._apFl.get(sec);
            if (!s) { s = this.m.flagSet(this._listExt, sec); this._apFl.set(sec, s); }
            return s.has(String(rec.flag.key));
        },

        _apTime(rec) {
            const t = rec && rec.time;
            if (!t) return 'No time recorded';
            if (t.basis === 'utc' && t.ms) return this._apClock().fmt(t.ms, true);
            return `${t.display} (as stored)`;
        },
        _apSpan(first, last, untimed) {
            const ck = this._apClock();
            const s = first == null ? 'No time recorded' : first === last ? ck.fmt(first) : `${ck.fmt(first)} → ${ck.fmt(last)}`;
            return untimed && first != null ? `${s} · ${untimed.toLocaleString()} with no time` : s;
        },
        _apClockLine() {
            const ck = this._apClock();
            const bases = this._apD.model.totals.bases;
            let s = `Times in ${ck.label}${ck.isUtc ? ' (as stored)' : ' (converted from the stored UTC)'}.`;
            if (bases.indexOf('device-local') >= 0) s += ' DataPilot rows keep the phone\'s own clock as text: their rows show it as stored, and spans use the UTC VIPER worked out from it.';
            return `<div class="mp-sub mp-mclock">${esc(s)}</div>`;
        },

        _apChips(vendors) { return (vendors || []).map(v => this._chip(v)).join(''); },

        _apNone(what) {
            const f = this._apMatchFn();
            return `<div class="mp-emptylist">${f ? `No ${esc(what)} in this app matches the filter.` : `No ${esc(what)} in this app.`}</div>`;
        },

        /** One record row: main text, a second line, the time, the source chip and its own flag button. */
        _apRow(rec, main, sub, tag) {
            this._apList.push(rec);
            const sel = rec.recordId === this.st.selId, fl = this._apIsFl(rec);
            const pv = rec.provenance || {};
            return `<div class="mp-arow ${sel ? 'is-sel' : ''} ${fl ? 'is-flag' : ''}" data-mp-act="ap-sel" data-rid="${esc(rec.recordId)}">
                ${tag ? `<span class="mp-mtag">${esc(tag)}</span>` : ''}
                <span class="mp-arow-t"><span class="mp-arow-m mp-break">${main ? esc(main) : '<span class="mp-novalue">no value</span>'}</span>${sub ? `<span class="mp-sub mp-break">${esc(sub)}</span>` : ''}</span>
                <span class="mp-arow-w">${esc(this._apTime(rec))}</span>
                ${this._chip(pv.vendor, pv.vendorLabel)}
                <button class="mp-ico ${fl ? 'is-on' : ''}" data-mp-act="ap-flag" data-rid="${esc(rec.recordId)}" title="${fl ? 'Unflag' : 'Flag'} this record (F)">${fl ? '🚩' : '⚐'}</button>
            </div>`;
        },
        _apRows(list, key, render) {
            const cap = this._apst().caps[key] || LIST_CAP;
            let h = list.slice(0, cap).map(render).join('');
            if (list.length > cap) h += `<button class="mp-btn mp-amore" data-mp-act="ap-more" data-k="${esc(key)}">Show ${Math.min(MORE, list.length - cap).toLocaleString()} more (${(list.length - cap).toLocaleString()} not shown)</button>`;
            return h;
        },
        _apPlainRow(r, tag) {
            const c = r.cells || {};
            const d = D();
            const main = c.title || d.titleOf(r) || r.category || '';
            const sub = c.detail && c.detail !== main ? c.detail : '';
            return this._apRow(r, main, sub, tag);
        },

        /** Bulk flag buttons for a list; both name the count. */
        _apBulk(list, where) {
            if (!list || !list.length) return '';
            const fl = list.filter(r => this._apIsFl(r)).length;
            const i = this._apBulkSets.push(list) - 1;
            return `<div class="mp-mbtns mp-abulk">
                ${fl < list.length ? `<button class="mp-btn" data-mp-act="ap-flagall" data-n="${i}">Flag all ${plural(list.length, 'record', 'records')} ${esc(where)}</button>` : ''}
                ${fl ? `<button class="mp-link" data-mp-act="ap-unflagall" data-n="${i}">Remove the ${fl.toLocaleString()} flag${fl === 1 ? '' : 's'} ${esc(where)}</button>` : ''}
            </div>`;
        },

        _apSpark(vals, title) {
            const mx = Math.max(1, ...vals);
            return `<span class="mp-mspark" title="${esc(title)}">${vals.map(v => `<i style="height:${pct(v, mx)}%"></i>`).join('')}</span>`;
        },
        _apBars(vals, lo, hi, what) {
            const ck = this._apClock();
            const mx = Math.max(1, ...vals);
            const step = (hi - lo) / vals.length;
            return `<div class="mp-abars">${vals.map((v, i) => `<span class="mp-abar" title="${esc(`${ck.fmt(lo + i * step)} → ${ck.fmt(lo + (i + 1) * step)}: ${plural(v, what[0], what[1])}`)}"><i style="height:${v ? Math.max(3, pct(v, mx)) : 0}%"></i></span>`).join('')}</div>
                <div class="mp-bars-axis"><span>${esc(ck.fmt(lo))}</span><span>${esc(ck.fmt(hi))}</span></div>`;
        },

        // ─── grid of apps ───────────────────────────────────────────────

        _apGridHtml() {
            const p = this._apst(), x = this._apD, d = D();
            const f = this._apMatchFn();
            const q = this.st.filter.trim().toLowerCase();
            let list = x.model.apps.map(a => ({ a, hit: f ? this._apRecs(a).length : a.total }));
            if (f) list = list.filter(y => y.hit || (q && !this.st.day && (y.a.name.toLowerCase().indexOf(q) >= 0 || y.a.id.toLowerCase().indexOf(q) >= 0)));
            const has = (a, id) => !!(a.counts[id] || (id === 'search' && a.searchN));
            const featN = {};
            for (const y of list) for (const F of d.FEATURES) if (has(y.a, F.id)) featN[F.id] = (featN[F.id] || 0) + 1;
            if (p.feat && !featN[p.feat]) p.feat = '';
            if (p.feat) list = list.filter(y => has(y.a, p.feat));
            const sorter = {
                records: (m, n) => (n.hit - m.hit) || m.a.name.localeCompare(n.a.name),
                last: (m, n) => ((n.a.last || 0) - (m.a.last || 0)) || m.a.name.localeCompare(n.a.name),
                name: (m, n) => m.a.name.localeCompare(n.a.name),
            }[p.sort];
            list.sort(sorter);
            const chips = `<div class="mp-afeats">
                <button class="mp-afeat ${p.feat ? '' : 'is-on'}" data-mp-act="ap-feat" data-feat="">All apps <span class="mp-count">${list.length && !p.feat ? list.length.toLocaleString() : ''}</span></button>
                ${d.FEATURES.filter(F => featN[F.id]).map(F => `<button class="mp-afeat ${p.feat === F.id ? 'is-on' : ''}" data-mp-act="ap-feat" data-feat="${F.id}" title="Apps with ${esc(F.label.toLowerCase())}">${F.icon} ${esc(F.label)} <span class="mp-count">${featN[F.id].toLocaleString()}</span></button>`).join('')}
            </div>`;
            const tools = `<div class="mp-mrowf">
                <label class="mp-mopt">Sort <select class="mp-msel" data-mp-apps="sort">${SORTS.map(([v, l]) => `<option value="${v}" ${p.sort === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
                <span class="mp-sub">${plural(list.length, 'app', 'apps')}${f ? ' with a record matching the filter' : ''}.</span>
            </div>`;
            let cards = '';
            const all = x.all;
            if (all && (!p.feat || p.feat === 'activity')) {
                const hit = f ? this._apRecs(all).length : all.total;
                if (hit) cards += `<button class="mp-acard is-dev" data-mp-act="ap-app" data-key="${ALL_ACT}">
                    <div class="mp-acard-h"><span class="mp-acard-n">⏱️ Device activity · all apps</span>${this._apChips(all.vendors)}</div>
                    <div class="mp-acard-id">A day timeline of app use, lock state, screen, plugged in, battery and notifications, as the phone logged them.</div>
                    <div class="mp-acard-t">${esc(this._apSpan(all.first, all.last, all.untimed))}</div>
                    <div class="mp-acard-s">${plural(all.total, 'record', 'records')}${f ? ` · ${hit.toLocaleString()} match` : ''}</div>
                </button>`;
            }
            for (const y of list) {
                const a = y.a;
                const fl = a.recs.reduce((n, r) => n + (this._apIsFl(r) ? 1 : 0), 0);
                const pills = a.features.map(F => `<span class="mp-apill" title="${esc(F.label)}">${F.icon} ${esc(F.label)} <b>${F.n.toLocaleString()}</b></span>`).join('')
                    + (a.searchN && !a.counts.search ? `<span class="mp-apill" title="Search words VIPER read from search page addresses in the history">🔎 Searches <b>${a.searchN.toLocaleString()}</b></span>` : '');
                cards += `<button class="mp-acard" data-mp-act="ap-app" data-key="${esc(a.key)}" title="Open ${esc(a.name)}">
                    <div class="mp-acard-h"><span class="mp-acard-n mp-break">${esc(a.name)}</span>${this._apChips(a.vendors)}</div>
                    ${a.id && a.id !== a.name ? `<div class="mp-acard-id mp-mono mp-break">${esc(a.id)}</div>` : ''}
                    <div class="mp-acard-f">${pills}</div>
                    <div class="mp-acard-t">${esc(this._apSpan(a.first, a.last, a.untimed))}</div>
                    <div class="mp-acard-s">${plural(a.total, 'record', 'records')}${f ? ` · ${y.hit.toLocaleString()} match` : ''}${a.fromMessages ? ` · ${a.fromMessages.toLocaleString()} from Messages` : ''}${fl ? ` · 🚩 ${fl.toLocaleString()}` : ''}</div>
                </button>`;
            }
            return `<div class="mp-asec">${chips}${tools}${this._apClockLine()}</div>
                ${cards ? `<div class="mp-agrid">${cards}</div>` : '<div class="mp-emptylist">No app has a record matching the filter.</div>'}`;
        },

        // ─── one app ────────────────────────────────────────────────────

        _apTabs(app) {
            if (app.isAll) return [{ id: 'activity', label: 'Device activity', icon: '⏱️', n: app.total, unit: 'records' }];
            return D().tabsOf(app);
        },

        _apPageHtml(app) {
            const p = this._apst();
            const tabs = this._apTabs(app);
            if (!tabs.some(t => t.id === p.tab)) { p.tab = tabs.length ? tabs[0].id : null; p.caps = {}; }
            return `<div class="mp-apage-h">
                    <div class="mp-apage-t"><b class="mp-break">${esc(app.name)}</b>${app.id && app.id !== app.name ? `<span class="mp-mono mp-sub mp-break">${esc(app.id)}</span>` : ''}${this._apChips(app.vendors)}</div>
                    <div class="mp-sub">${plural(app.total, 'record', 'records')} · ${esc(this._apSpan(app.first, app.last, app.untimed))}${app.fromMessages ? ` · ${plural(app.fromMessages, 'message is', 'messages are')} also in Messages` : ''}</div>
                    ${this._apClockLine()}
                </div>
                <div class="mp-atabs">${tabs.map(t => `<button class="mp-atab ${t.id === p.tab ? 'is-on' : ''}" data-mp-act="ap-tab" data-tab="${t.id}" title="${esc(`${t.n.toLocaleString()} ${t.unit}`)}">${t.icon} ${esc(t.label)} <span class="mp-count">${t.n.toLocaleString()}</span></button>`).join('')}</div>
                <div class="mp-apane">${p.tab ? this._apTabHtml(app, p.tab) : this._apNone('record')}</div>`;
        },

        _apTabHtml(app, tab) {
            const recs = this._apRecs(app);
            switch (tab) {
                case 'browse': return this._apBrowseHtml(app, recs);
                case 'search': return this._apSearchHtml(app, recs);
                case 'note': return this._apNotesHtml(app, recs);
                case 'maps': return this._apMapsHtml(app, recs);
                case 'activity': return this._apActHtml(app, recs);
                case 'chat': return this._apChatHtml(app, recs);
                default: return this._apPlainHtml(app, recs, tab);
            }
        },

        // History: sites by domain.
        _apBrowseHtml(app, recs) {
            const d = D(), p = this._apst(), ck = this._apClock();
            const dm = this._apMemo(`dom|${app.key}`, () => d.domainsModel(recs));
            if (!dm.total) return this._apNone('web history');
            let lo = null, hi = null;
            const times = [];
            for (const x of dm.domains) {
                if (x.first != null) { lo = lo == null ? x.first : Math.min(lo, x.first); hi = hi == null ? x.last : Math.max(hi, x.last); }
                for (const t of x.times) times.push(t);
            }
            const sN = this._apMemo(`srch|${app.key}`, () => d.searchesModel(recs)).filter(s => s.how.indexOf('address') >= 0).length;
            const sparkT = lo != null ? `Records per period, ${ck.fmt(lo)} → ${ck.fmt(hi)} (the same scale for every site)` : '';
            const domRow = (x, label, key) => {
                const open = p.domain === key;
                const vals = lo != null ? d.histogram(x.times, lo, hi, 24) : [];
                return `<div class="mp-adom ${open ? 'is-open' : ''}">
                    <button class="mp-adom-h" data-mp-act="ap-dom" data-dom="${esc(key)}">
                        <span class="mp-adom-caret">${open ? '▾' : '▸'}</span>
                        <span class="mp-arow-t"><b class="mp-break">${esc(label)}</b>${x.title ? `<span class="mp-sub mp-break">${esc(x.title)}</span>` : ''}</span>
                        <span class="mp-adom-n">${plural(x.n, 'record', 'records')}</span>
                        ${vals.length && x.times.length ? this._apSpark(vals, sparkT) : '<span class="mp-mspark"></span>'}
                        <span class="mp-arow-w">${x.last != null ? esc(ck.fmt(x.last)) : 'No time recorded'}</span>
                    </button>
                    ${open ? `<div class="mp-adom-b">${this._apBulk(x.recs, 'on this site')}${this._apRows(x.recs, 'dom:' + key, r => {
                        const url = d.urlOf(r), title = d.titleOf(r);
                        const cat = String(r.category || '');
                        return this._apRow(r, title || url, [title ? url : '', /^web history$/i.test(cat) ? '' : cat].filter(Boolean).join(' · '));
                    })}</div>` : ''}
                </div>`;
            };
            let rows = this._apRows(dm.domains, 'doms', x => domRow(x, x.domain, x.domain));
            if (dm.noAddress.length) {
                const t = dm.noAddress.map(r => d.timeOf(r)).filter(v => v != null);
                rows += domRow({ n: dm.noAddress.length, recs: dm.noAddress, times: t, last: t.length ? Math.max(...t) : null, title: '' }, 'No web address stored', '__none__');
            }
            return `<div class="mp-asec">
                    <div class="mp-mh">Records over time</div>
                    ${lo != null ? this._apBars(d.histogram(times, lo, hi, 48), lo, hi, ['record', 'records']) : '<div class="mp-sub">No history record has a usable time.</div>'}
                    <div class="mp-sub">${plural(dm.total, 'history record', 'history records')} on ${plural(dm.domains.length, 'site', 'sites')}${dm.noAddress.length ? ` · ${dm.noAddress.length.toLocaleString()} with no web address` : ''}. A site is the host name in the stored address ("www." left out). Click a site to list its records.</div>
                    ${sN ? `<button class="mp-link" data-mp-act="ap-tab" data-tab="search">${plural(sN, 'search phrase', 'search phrases')} read from these addresses ›</button>` : ''}
                    ${this._apBulk(dm.domains.reduce((a, x) => a.concat(x.recs), []).concat(dm.noAddress), 'in History')}
                </div>
                <div class="mp-alist">${rows}</div>`;
        },

        // Searches: the words, and how they were obtained.
        _apSearchHtml(app, recs) {
            const d = D(), p = this._apst(), ck = this._apClock();
            const list = this._apMemo(`srch|${app.key}`, () => d.searchesModel(recs));
            if (!list.length) return this._apNone('search');
            const HOW = { stored: 'stored by the app as a search', address: 'read by VIPER from the search page address' };
            const rows = this._apRows(list, 'srchs', x => {
                const open = p.search === x.key;
                return `<div class="mp-adom ${open ? 'is-open' : ''}">
                    <button class="mp-adom-h" data-mp-act="ap-srch" data-k="${esc(x.key)}">
                        <span class="mp-adom-caret">${open ? '▾' : '▸'}</span>
                        <span class="mp-arow-t"><b class="mp-break">${esc(x.words)}</b><span class="mp-sub">${esc(x.how.map(h => HOW[h]).join(' · '))}</span></span>
                        <span class="mp-adom-n">${plural(x.n, 'record', 'records')}</span>
                        <span class="mp-arow-w">${x.last != null ? esc(ck.fmt(x.last)) : 'No time recorded'}</span>
                    </button>
                    ${open ? `<div class="mp-adom-b">${this._apBulk(x.recs, 'for these words')}${x.recs.slice().sort(newest).map(r => this._apRow(r, d.titleOf(r) || (r.cells || {}).title, d.urlOf(r) || r.category)).join('')}</div>` : ''}
                </div>`;
            });
            return `<div class="mp-asec">
                    <div class="mp-sub">${plural(list.length, 'search phrase', 'search phrases')}, latest first (the same words in a different case count as one). "Stored by the app" = the app's own search record. "Read by VIPER from the search page address" = the words are in the address of a history record; the app did not store them as a search.</div>
                    ${this._apBulk(list.reduce((a, x) => a.concat(x.recs), []).filter((r, i, arr) => arr.indexOf(r) === i), 'behind these searches')}
                </div>
                <div class="mp-alist">${rows}</div>`;
        },

        // Notes: folders, a list, and a reader.
        _apNotesHtml(app, recs) {
            const d = D(), p = this._apst(), ck = this._apClock();
            const nm = this._apMemo(`note|${app.key}`, () => d.notesModel(recs));
            if (!nm.notes.length) return this._apNone('note');
            if (p.folder != null && !nm.folders.some(f => f.name === p.folder)) p.folder = null;
            const notes = p.folder == null ? nm.notes : nm.notes.filter(n => n.folder === p.folder);
            const cur = nm.notes.find(n => n.rec.recordId === this.st.selId) || null;
            const folders = nm.folders.length > 1 || (nm.folders[0] && nm.folders[0].name) ? `<div class="mp-afeats">
                <button class="mp-afeat ${p.folder == null ? 'is-on' : ''}" data-mp-act="ap-fold" data-all="1">All <span class="mp-count">${nm.notes.length.toLocaleString()}</span></button>
                ${nm.folders.map(f => `<button class="mp-afeat ${p.folder === f.name ? 'is-on' : ''}" data-mp-act="ap-fold" data-f="${esc(f.name)}">📁 ${esc(f.name || 'No folder stored')} <span class="mp-count">${f.n.toLocaleString()}</span></button>`).join('')}
            </div>` : '';
            const items = this._apRows(notes, 'notes', n => {
                this._apList.push(n.rec);
                const fl = this._apIsFl(n.rec);
                const title = n.title || (n.text ? n.text.split('\n')[0].slice(0, 80) : '') || '(no title stored)';
                const when = n.modified != null ? ck.fmt(n.modified) : this._apTime(n.rec);
                const badges = [n.pinned ? '📌 pinned' : '', n.locked ? '🔒 locked' : '', n.marked ? '🗑️ marked for deletion' : ''].filter(Boolean);
                return `<div class="mp-anitem ${n.rec.recordId === this.st.selId ? 'is-sel' : ''} ${fl ? 'is-flag' : ''}" data-mp-act="ap-sel" data-rid="${esc(n.rec.recordId)}">
                    <b class="mp-break">${esc(title)}</b>
                    <span class="mp-sub">${esc([n.folder, when].filter(Boolean).join(' · '))}${fl ? ' · 🚩' : ''}</span>
                    ${n.text ? `<span class="mp-sub mp-anprev">${esc(n.text.replace(/\s+/g, ' ').slice(0, 120))}</span>` : ''}
                    ${badges.length ? `<span class="mp-anbadge">${esc(badges.join(' · '))}</span>` : ''}
                </div>`;
            });
            let reader = '<div class="mp-detail-empty">Select a note to read it</div>';
            if (cur) {
                const fl = this._apIsFl(cur.rec);
                const state = [cur.pinned ? 'Pinned' : '', cur.locked ? 'Locked' : '', cur.marked ? 'Marked for deletion' : ''].filter(Boolean).join(' · ');
                const pv = cur.rec.provenance || {};
                reader = `<div class="mp-anread-h"><b class="mp-grow mp-break">${esc(cur.title || '(no title stored)')}</b>${this._chip(pv.vendor, pv.vendorLabel)}
                        <button class="mp-btn ${fl ? 'is-on' : ''}" data-mp-act="ap-flag" data-rid="${esc(cur.rec.recordId)}" title="F">${fl ? '🚩 Flagged' : '⚐ Flag'}</button></div>
                    ${this._kv([
                        ['Folder', cur.folder],
                        ['Created', this._apTime(cur.rec)],
                        ['Modified', cur.modified != null ? ck.fmt(cur.modified, true) : ''],
                        ['State', state],
                    ])}
                    ${cur.text ? `<div class="mp-antext">${esc(cur.text)}</div>`
                        : `<div class="mp-mnote">${cur.why ? `The note text was not decoded: ${esc(cur.why)}` : 'No note text was decoded for this note.'}</div>`}
                    ${cur.locked && cur.text ? '<div class="mp-sub">Marked locked on the phone; the text shown is what VIPER\'s reader decoded.</div>' : ''}`;
            }
            return `<div class="mp-asec">${folders}
                    <div class="mp-sub">${plural(notes.length, 'note', 'notes')}, latest change first. The text is shown as decoded from the extraction; nothing is added.</div>
                    ${this._apBulk(notes.map(n => n.rec), p.folder != null ? 'in this folder' : 'in Notes')}
                </div>
                <div class="mp-anotes">
                    <div class="mp-anlist" data-mp-ascroll="notes">${items}</div>
                    <div class="mp-anread">${reader}</div>
                </div>`;
        },

        // Maps: searches and directions / places.
        _apMapsHtml(app, recs) {
            const d = D();
            const mm = this._apMemo(`maps|${app.key}`, () => d.mapsModel(recs));
            if (!mm.searches.length && !mm.history.length) return this._apNone('Maps record');
            const row = (x) => {
                const main = x.query || x.title || x.shown || x.kind;
                const sub = [x.kind, x.shown && x.shown !== main ? x.shown : '', x.lat != null ? ll(x.lat, x.lng) : ''].filter(Boolean).join(' · ');
                return this._apRow(x.rec, main, sub, `${MAP_ICON[x.type] || '•'} ${x.type === 'search' ? 'Search' : x.type === 'directions' ? 'Directions' : x.type === 'place' ? 'Place' : 'Record'}`);
            };
            const sec = (title, list, key) => list.length ? `<div class="mp-asec">
                    <div class="mp-mh">${esc(title)} · ${list.length.toLocaleString()}</div>
                    ${this._apBulk(list.map(x => x.rec), `in ${title}`)}
                    <div class="mp-alist">${this._apRows(list, key, row)}</div>
                </div>` : '';
            return `<div class="mp-asec"><div class="mp-sub">${mm.withCoords ? `${plural(mm.withCoords, 'record has', 'records have')} a stored position (latitude, longitude as stored). ` : ''}VIPER does not look up addresses or draw routes; places and directions are listed as Maps kept them.</div></div>
                ${sec('Searches', mm.searches, 'msrch')}
                ${sec('Directions and places', mm.history, 'mhist')}`;
        },

        // Plain lists (downloads, bookmarks, removal records, others).
        _apPlainHtml(app, recs, tab) {
            const d = D();
            const F = d.FEATURE[tab] || d.FEATURE.other;
            const list = this._apMemo(`plain|${app.key}|${tab}`, () => recs.filter(r => d.featureOf(r) === tab).sort(newest));
            if (!list.length) return this._apNone(F.label.toLowerCase());
            const multiCat = new Set(list.map(r => r.category || '')).size > 1;
            return `<div class="mp-asec">
                    <div class="mp-sub">${plural(list.length, 'record', 'records')}, latest first.${tab === 'removal' ? ' A removal record is the app\'s own log that something was removed; it is listed as stored.' : ''}</div>
                    ${this._apBulk(list, `in ${F.label}`)}
                </div>
                <div class="mp-alist">${this._apRows(list, 'plain:' + tab, r => this._apPlainRow(r, multiCat ? (r.category || 'No category') : ''))}</div>`;
        },

        // Device activity: days, then one day as lanes.
        _apActHtml(app, recs) {
            const d = D(), p = this._apst(), ck = this._apClock();
            const model = this._apMemo(`act|${app.key}|${ck.zone}`, () => d.activityModel(recs, ck));
            if (!model.items.length) {
                return model.untimed ? `<div class="mp-emptylist">${plural(model.untimed, 'activity record has', 'activity records have')} no usable time, so none can be placed on a day. The Table view lists them.</div>` : this._apNone('device activity');
            }
            const days = model.days;
            this._apDays = days.map(x => x.day);
            if (!p.day || !days.some(x => x.day === p.day)) p.day = days[days.length - 1].day;
            const strip = days.length > DAY_STRIP ? days.slice(-DAY_STRIP) : days;
            if (!strip.some(x => x.day === p.day)) strip.push(days.find(x => x.day === p.day));
            const useWord = model.useLane === 'use' ? '"App in use"' : model.useLane === 'focus' ? '"App in focus"' : '';
            const mx = Math.max(1, ...strip.map(x => (model.useLane ? x.useMs : x.n)));
            const bars = strip.map(x => {
                const v = model.useLane ? x.useMs : x.n;
                const wd = WEEKDAYS[new Date(x.day + 'T12:00:00Z').getUTCDay()];
                const tip = `${wd} ${x.day}: ${model.useLane ? `${d.fmtDur(x.useMs) || '0 s'} in use · ` : ''}${plural(x.n, 'record', 'records')}`;
                return `<button class="mp-aday ${x.day === p.day ? 'is-on' : ''}" data-mp-act="ap-day" data-day="${esc(x.day)}" title="${esc(tip)}"><i style="height:${v ? Math.max(4, pct(v, mx)) : 0}%"></i><em>${esc(x.day.slice(5))}</em></button>`;
            }).join('');
            const dv = d.activityDay(model, p.day);
            if (!dv) return this._apNone('device activity');
            const from = dv.from, to = dv.to, span = to - from;
            const dayItems = model.items.filter(it => (it.t1 != null ? it.t0 < to && it.t1 > from : false) || (it.t0 >= from && it.t0 < to));
            for (const it of dayItems) this._apList.push(it.rec);
            const seg = (it, cls) => {
                const s = Math.max(from, it.t0), e = it.t1 != null ? Math.min(to, it.t1) : null;
                const left = ((s - from) / span) * 100;
                const sel = it.rec.recordId === this.st.selId ? 'is-sel' : '';
                const fl = this._apIsFl(it.rec) ? 'is-flag' : '';
                const tip = `${it.label}${it.app && it.lane !== 'lock' && it.lane !== 'screen' && it.lane !== 'plug' && it.lane !== 'battery' ? ' · ' + it.app : ''} · ${ck.fmt(it.t0, true)}${it.t1 != null ? ` → ${ck.fmt(it.t1, true)} (${d.fmtDur(it.t1 - it.t0)}, end minus start)` : ' (no end stored)'}${it.value !== '' ? ` · value as stored: ${it.value}` : ''}`;
                if (e == null || e <= s) return `<button class="mp-atick ${cls} ${sel} ${fl}" style="left:${left.toFixed(3)}%" data-mp-act="ap-sel" data-rid="${esc(it.rec.recordId)}" title="${esc(tip)}"></button>`;
                const w = Math.max(0.2, ((e - s) / span) * 100);
                return `<button class="mp-aseg ${cls} ${sel} ${fl}" style="left:${left.toFixed(3)}%;width:${w.toFixed(3)}%" data-mp-act="ap-sel" data-rid="${esc(it.rec.recordId)}" title="${esc(tip)}"></button>`;
            };
            const vcls = (it) => (String(it.value) === '1' ? 'is-v1' : String(it.value) === '0' ? 'is-v0' : '');
            const lane = (label, title, inner) => `<div class="mp-alane"><span class="mp-alane-l mp-break" title="${esc(title || label)}">${esc(label)}</span><div class="mp-alane-t">${inner}</div></div>`;
            let axis = '';
            for (let t = from; t <= to; t += HOUR) {
                const h = ck.parts(t).h;
                if (h % 3 === 0) axis += `<span style="left:${(((t - from) / span) * 100).toFixed(3)}%">${esc(ck.hm(t))}</span>`;
            }
            const axisRow = `<div class="mp-alane mp-aaxis"><span class="mp-alane-l"></span><div class="mp-alane-t">${axis}</div></div>`;
            // Apps
            const useItems = dayItems.filter(it => it.lane === model.useLane);
            const appLanes = dv.apps.slice(0, LANE_CAP).map(a => {
                const mine = useItems.filter(it => it.appKey === a.key);
                return lane(`${a.app}${a.ms ? ' · ' + d.fmtDur(a.ms) : ''}`, `${a.app}: ${a.ms ? d.fmtDur(a.ms) + ' in use (end minus start, overlaps counted once)' : 'no row with an end'}${a.ticks.length ? ` · ${a.ticks.length} with no end` : ''}`,
                    mine.map(it => seg(it, '')).join(''));
            }).join('');
            const moreApps = dv.apps.length > LANE_CAP ? dv.apps.slice(LANE_CAP) : [];
            // Phone state, notifications, other streams
            let stateLanes = '';
            for (const [k] of d.STATE_LANES) {
                const list = dv.states[k] || [];
                if (list.length) stateLanes += lane(STATE_WORD[k], `${STATE_WORD[k]}: ${plural(list.length, 'row', 'rows')}. Bright = value 1 as stored, dim = value 0 as stored; the value is in each tip.`, list.map(x => seg(x.it, k === 'battery' ? 'is-bat' : vcls(x.it))).join(''));
            }
            if (dv.notif.length) stateLanes += lane(`Notifications · ${dv.notif.length.toLocaleString()}`, 'One tick per notification row', dv.notif.map(x => seg(x.it, 'is-notif')).join(''));
            const otherLanes = dv.other.slice(0, OTHER_CAP).map(o => lane(`${o.label} · ${o.list.length.toLocaleString()}`, o.label, o.list.map(x => seg(x.it, 'is-other')).join(''))).join('');
            const i = this._apDays.indexOf(p.day);
            const wd = WEEKDAYS[new Date(p.day + 'T12:00:00Z').getUTCDay()];
            return `<div class="mp-asec">
                    <div class="mp-mh">${model.useLane ? `Time in use per day (${esc(useWord)} rows)` : 'Records per day'} · ${esc(ck.label)} days</div>
                    <div class="mp-adays" data-mp-ascroll="days">${bars}</div>
                    ${days.length > strip.length ? `<div class="mp-sub">The latest ${DAY_STRIP} of ${days.length.toLocaleString()} days are shown.</div>` : ''}
                    ${model.untimed ? `<div class="mp-sub">${plural(model.untimed, 'record has', 'records have')} no usable time and ${model.untimed === 1 ? 'is' : 'are'} not drawn.</div>` : ''}
                </div>
                <div class="mp-asec">
                    <div class="mp-adayh">
                        <button class="mp-btn" data-mp-act="ap-dayprev" ${i <= 0 ? 'disabled' : ''} title="Earlier day (←)">‹</button>
                        <b>${esc(wd)} ${esc(p.day)}</b>
                        <button class="mp-btn" data-mp-act="ap-daynext" ${i >= this._apDays.length - 1 ? 'disabled' : ''} title="Later day (→)">›</button>
                        <span class="mp-sub">${model.useLane ? `${esc(d.fmtDur(dv.useMs) || '0 s')} in use · ` : ''}${plural(dv.n, 'record', 'records')} this day · 00:00 to 24:00 ${esc(ck.label)}</span>
                    </div>
                    ${this._apBulk(dayItems.map(it => it.rec), 'on this day')}
                    <div class="mp-alanes">
                        ${axisRow}
                        ${appLanes ? `<div class="mp-alaneh">Apps${useWord ? ` (${esc(useWord)} rows)` : ''}</div>${appLanes}` : `<div class="mp-sub">No app-use row on this day.</div>`}
                        ${moreApps.length ? `<div class="mp-sub">${plural(moreApps.length, 'more app', 'more apps')} this day: ${esc(moreApps.slice(0, 12).map(a => a.app + (a.ms ? ' ' + d.fmtDur(a.ms) : '')).join(', '))}${moreApps.length > 12 ? '…' : ''}</div>` : ''}
                        ${stateLanes ? `<div class="mp-alaneh">Phone</div>${stateLanes}` : ''}
                        ${otherLanes ? `<div class="mp-alaneh">Other activity streams</div>${otherLanes}` : ''}
                        ${dv.other.length > OTHER_CAP ? `<div class="mp-sub">${dv.other.length - OTHER_CAP} more streams are in the Table view.</div>` : ''}
                    </div>
                    <details class="mp-how"><summary>How this is drawn</summary><div>Each bar is one stored row, from its start to its end as stored; a row with no end is a tick. Time in use = end minus start of ${esc(useWord || 'app-use')} rows; overlapping rows of one app are counted once and a row crossing midnight is split at midnight (${esc(ck.label)}). Values (1 / 0, battery level) are shown as stored in each tip; VIPER does not say what they mean on the phone. Click a bar to see its record.</div></details>
                </div>`;
        },

        // Conversations: app messages (as in Messages) and chat-like records.
        _apChatHtml(app, recs) {
            const ad = A(), d = D(), p = this._apst();
            const data = this._apMemo(`chat|${app.key}`, () => {
                const threads = [];
                for (const t of ad.threadsOf(recs.filter(r => r.kind === 'message'))) {
                    threads.push({ key: 'm:' + t.key, label: t.label, n: t.count, recs: t.records, last: t.last ? d.timeOf(t.last) : null, isMsg: true, people: t.people || [] });
                }
                const cm = d.chatModel(recs);
                for (const t of cm.threads) threads.push({ key: 'c:' + t.key, label: t.label || (cm.field ? `(no ${cm.field} stored)` : 'All records'), n: t.n, recs: t.recs, last: t.last, isMsg: false, people: [] });
                return { threads, field: cm.field };
            });
            const threads = data.threads;
            if (!threads.length) return this._apNone('conversation');
            if (p.threadRid) {
                const t = threads.find(x => x.recs.some(r => r.recordId === p.threadRid));
                if (t) p.thread = t.key;
                p.threadRid = null;
            }
            let cur = threads.find(t => t.key === p.thread);
            if (!cur) { cur = threads[0]; p.thread = cur.key; }
            const ck = this._apClock();
            const list = this._apRows(threads, 'thr', t => `<button class="mp-athr ${t.key === cur.key ? 'is-sel' : ''}" data-mp-act="ap-thr" data-k="${esc(t.key)}">
                    <b class="mp-break">${esc(t.label)}</b>
                    <span class="mp-sub">${plural(t.n, t.isMsg ? 'message' : 'record', t.isMsg ? 'messages' : 'records')} · ${t.last != null ? esc(ck.fmt(t.last)) : 'no usable time'}</span>
                </button>`);
            const cap = p.caps.msg || MSG_CAP;
            const shown = cur.recs.length > cap ? cur.recs.slice(-cap) : cur.recs;
            const group = cur.people.length > 1;
            let prevDay = null;
            const bubbles = shown.map(r => {
                this._apList.push(r);
                const t = d.timeOf(r);
                const day = t != null && r.time.basis === 'utc' ? ck.dayKey(t) : (ad.dayOf(r) || '');
                let sep = '';
                if (day !== prevDay) { sep = `<div class="mp-dsep"><span>${esc(day || 'no usable time')}</span></div>`; prevDay = day; }
                const isMsg = r.kind === 'message';
                const line = isMsg ? { text: r.text, from: r.person, dir: r.dir } : d.chatLineOf(r);
                const side = line.dir === 'out' ? 'is-out' : line.dir === 'in' ? 'is-in' : 'is-other';
                const fl = this._apIsFl(r);
                const meta = [this._apTime(r)];
                if (line.dir !== 'out' && line.dir !== 'in') meta.push(isMsg && r.dir ? `direction as stored: ${r.dir}` : 'direction not recorded');
                const who = (group || !isMsg) && line.dir !== 'out' && line.from ? `<div class="mp-msg-who">${esc(line.from)}</div>` : '';
                const text = isMsg ? this._msgTextHtml(r) : `<div class="mp-msg-text">${line.text ? esc(line.text) : '<span class="mp-novalue">no text</span>'}</div>`;
                return `${sep}<div class="mp-msg ${side} ${r.recordId === this.st.selId ? 'is-sel' : ''} ${fl ? 'is-flag' : ''}" data-mp-act="ap-sel" data-rid="${esc(r.recordId)}">
                    <div class="mp-msg-b">${who}${text}
                        ${isMsg && r.attachments ? `<div class="mp-msg-att">📎 ${r.attachments} attachment${r.attachments === 1 ? '' : 's'}</div>` : ''}
                        <div class="mp-msg-meta">${esc(meta.join(' · '))}</div></div>
                    <div class="mp-msg-acts"><button class="mp-ico" data-mp-act="ap-flag" data-rid="${esc(r.recordId)}" title="${fl ? 'Unflag' : 'Flag'} (F)">${fl ? '🚩' : '⚐'}</button></div>
                </div>`;
            }).join('');
            const pv = (cur.recs[cur.recs.length - 1] || {}).provenance || {};
            const openRid = cur.isMsg ? ((cur.recs.find(r => r.recordId === this.st.selId) || cur.recs[cur.recs.length - 1]) || {}).recordId : '';
            const how = cur.isMsg ? 'Grouped by the conversation id the tool stored (or the other party when none is stored), as in Messages.'
                : data.field ? `Grouped by the stored field "${data.field}".` : 'No conversation field is stored, so these records are one list.';
            return `<div class="mp-achat">
                    <div class="mp-athreads" data-mp-ascroll="threads">${list}</div>
                    <div class="mp-aconv">
                        <div class="mp-aconv-h">
                            <div class="mp-chat-h1"><b class="mp-grow mp-break">${esc(cur.label)}</b>${pv.vendor ? this._chip(pv.vendor, pv.vendorLabel) : ''}
                                ${openRid ? `<button class="mp-link" data-mp-act="ap-openmsg" data-rid="${esc(openRid)}" title="Leave App records and open it in Messages">Open in Messages ↗</button>` : ''}</div>
                            <div class="mp-sub mp-break">${group ? esc(cur.people.join(', ')) + ' · ' : ''}${plural(cur.n, cur.isMsg ? 'message' : 'record', cur.isMsg ? 'messages' : 'records')}${shown.length < cur.recs.length ? ` · showing the latest ${shown.length.toLocaleString()}` : ''} · ${esc(how)}</div>
                            ${this._apBulk(cur.recs, 'in this conversation')}
                        </div>
                        <div class="mp-aconv-s" data-mp-ascroll="chat">
                            ${shown.length < cur.recs.length ? `<button class="mp-btn mp-loadmore" data-mp-act="ap-more" data-k="msg">Show earlier (${(cur.recs.length - shown.length).toLocaleString()} more)</button>` : ''}
                            ${bubbles}
                        </div>
                    </div>
                </div>`;
        },

        // ─── selection, flags, dock ─────────────────────────────────────

        _sel() {
            if (this._isApps() && this._apD) return this.st.selId ? (this._apD.byId.get(this.st.selId) || null) : null;
            return prevSel.call(this);
        },

        _threadHtml(rec) { return this._isApps() ? '' : prevThread.call(this, rec); },

        _appsRecWord() { const r = this._sel(); return r && r.kind === 'message' ? 'Message' : 'Record'; },

        _apSelect(rid, focusNote) {
            const r = this._apD && this._apD.byId.get(rid);
            if (!r) return;
            this.st.selId = rid;
            this.st.dockTab = 'rec';
            this._apPaintBody(true);
            const s = this._q('[data-mp-abody] .is-sel[data-rid]');
            if (s && s.scrollIntoView) s.scrollIntoView({ block: 'nearest' });
            this._paintDock(this._insCards, '');
            if (focusNote) { const ta = this._q('[data-mp-note-text]'); if (ta) ta.focus(); }
        },

        _apSetFlags(recs, on) {
            const n = this.m.setFlags(this._listExt, recs, on);
            if (typeof root.viperToast === 'function') root.viperToast(n ? `${on ? 'Flagged' : 'Removed the flag from'} ${plural(n, 'record', 'records')}` : (on ? 'Already flagged' : 'Nothing to remove'), n ? 'success' : 'info');
            return n;
        },

        _apHome() {
            const p = this._apst();
            Object.assign(p, PAGE_RESET, { caps: {}, app: null });
            this.st.selId = null;
            this._apPaintBody(false);
            this._paintDock(this._insCards, '');
        },

        _apDayStep(dir) {
            const p = this._apst(), days = this._apDays || [];
            const i = days.indexOf(p.day), j = i + dir;
            if (i < 0 || j < 0 || j >= days.length) return;
            p.day = days[j];
            this._apPaintBody(true);
        },

        // ─── refresh hooks ──────────────────────────────────────────────

        _appsLocal() {
            if (!this._apD) return;
            this._apFl = new Map();
            this._apPaintBody(true);
            this._paintDetail();
        },
        _appsStop() { this._apD = null; },

        // ─── events ─────────────────────────────────────────────────────

        _onClickExt(act, b, e) {
            if (!act || (act !== 'appsmode' && act.indexOf('ap-') !== 0)) return prevClick.call(this, act, b, e);
            if (act === 'appsmode') {
                const mode = b.getAttribute('data-mode') === 'table' ? 'table' : 'apps';
                try { localStorage.setItem(MODE_KEY, mode); } catch (_) {}
                if (mode === 'apps' && this.st.selId) this.st.dockTab = 'rec';
                return this._paintMain();
            }
            if (!this._apD) return;
            const p = this._apst();
            const rid = b.getAttribute('data-rid');
            switch (act) {
                case 'ap-app':
                    Object.assign(p, PAGE_RESET, { caps: {}, app: b.getAttribute('data-key') });
                    this.st.selId = null;
                    this._apChatBottom = true;
                    this._apPaintBody(false);
                    return this._paintDock(this._insCards, '');
                case 'ap-home': return this._apHome();
                case 'ap-tab': p.tab = b.getAttribute('data-tab'); p.caps = {}; this._apChatBottom = true; return this._apPaintBody(false);
                case 'ap-feat': p.feat = b.getAttribute('data-feat') || ''; return this._apPaintBody(false);
                case 'ap-dom': { const v = b.getAttribute('data-dom'); p.domain = p.domain === v ? null : v; return this._apPaintBody(true); }
                case 'ap-srch': { const v = b.getAttribute('data-k'); p.search = p.search === v ? null : v; return this._apPaintBody(true); }
                case 'ap-fold': p.folder = b.getAttribute('data-all') ? null : (b.getAttribute('data-f') || ''); return this._apPaintBody(true);
                case 'ap-thr': p.thread = b.getAttribute('data-k'); delete p.caps.msg; this._apChatBottom = true; return this._apPaintBody(true);
                case 'ap-day': p.day = b.getAttribute('data-day'); return this._apPaintBody(true);
                case 'ap-dayprev': return this._apDayStep(-1);
                case 'ap-daynext': return this._apDayStep(1);
                case 'ap-sel': return this._apSelect(rid);
                case 'ap-flag': {
                    const r = this._apD.byId.get(rid);
                    if (!r) return;
                    this.st.selId = r.recordId;
                    this.st.dockTab = 'rec';
                    this.m.toggleFlag(this._listExt, r);
                    return;
                }
                case 'ap-flagall': case 'ap-unflagall': {
                    const list = (this._apBulkSets || [])[Number(b.getAttribute('data-n'))];
                    if (list) this._apSetFlags(list, act === 'ap-flagall');
                    return;
                }
                case 'ap-more': {
                    const k = b.getAttribute('data-k');
                    p.caps[k] = (p.caps[k] || (k === 'msg' ? MSG_CAP : LIST_CAP)) + MORE;
                    return this._apPaintBody(true);
                }
                case 'ap-openmsg': return rid ? this.openRecord(this._listExt, 'message', rid, '') : undefined;
                default: return;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            const k = t && t.getAttribute && t.getAttribute('data-mp-apps');
            if (!k || !this._isApps()) return prevChange.call(this, e);
            const p = this._apst();
            if (k === 'zone') { p.zone = t.value || 'UTC'; this._apSave(); return this._apPaintBody(true); }
            if (k === 'sort') { p.sort = SORTS.some(x => x[0] === t.value) ? t.value : 'records'; this._apSave(); return this._apPaintBody(false); }
        },

        _onKeyApps(e) {
            if (!this._apD) return false;
            const p = this._apst();
            const k = e.key;
            if (k === 'Escape') {
                if (this.st.selId) { this.st.selId = null; this._apPaintBody(true); this._paintDock(this._insCards, ''); return true; }
                if (p.app) { this._apHome(); return true; }
                return false;
            }
            if (p.app && p.tab === 'activity' && (k === 'ArrowLeft' || k === 'ArrowRight')) { e.preventDefault(); this._apDayStep(k === 'ArrowRight' ? 1 : -1); return true; }
            if (k === 'ArrowDown' || k === 'ArrowUp') {
                const list = this._apList || [];
                if (!list.length) return false;
                e.preventDefault();
                const i = this.st.selId ? list.findIndex(r => r.recordId === this.st.selId) : -1;
                const j = i < 0 ? 0 : k === 'ArrowDown' ? Math.min(list.length - 1, i + 1) : Math.max(0, i - 1);
                this._apSelect(list[j].recordId);
                return true;
            }
            const r = this._sel();
            if (!r) return false;
            if (k === 'f' || k === 'F') { e.preventDefault(); this.m.toggleFlag(this._listExt, r); return true; }
            if (k === 'n' || k === 'N') { e.preventDefault(); this._apSelect(r.recordId, true); return true; }
            return false;
        },
    });

    UI.APPS_MODE_KEY = MODE_KEY;
}(typeof window !== 'undefined' ? window : globalThis));
