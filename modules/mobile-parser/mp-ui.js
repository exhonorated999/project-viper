/**
 * Mobile Parser — UI
 * ─────────────────────────────────────────────────────────────────────────
 * Header (device picker · Add extraction · Search · Flagged · Notes), left
 * nav by question (People / Communications / Places / Media / Device &
 * accounts), one list for every kind with a record view and its SOURCE
 * below, and an Insights dock on the right.
 *
 * Rules: no verdict words; insights are counts with links; empty means
 * "0 returned" or "not parsed", never "none on the device"; every row
 * carries its source chip; times are shown as the tool stored them.
 * Keyboard: / search · ↑↓ move · F flag · N note · Esc clear (off while typing).
 */
(function (root) {
    'use strict';
    const A = () => root.MobileParserAdapters;
    const ROW_H = 32;
    const DAYS_SHOWN = 180;

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const KIND_ICON = { contact: '👤', message: '💬', call: '📞', location: '📍', wifi: '📶', media: '🖼️', appdata: '🧩', account: '🔑', app: '📦' };

    // Column widths; `kind.col` overrides `col`.
    const WIDTHS = {
        when: '172px', dir: '84px', person: 'minmax(120px,210px)', service: '96px', preview: 'minmax(180px,1fr)',
        duration: '84px', name: 'minmax(150px,1fr)', identifiers: 'minmax(170px,1fr)', accounts: 'minmax(120px,220px)',
        lat: '104px', lon: '104px', accuracy: '84px', label: 'minmax(120px,1fr)',
        ssid: 'minmax(150px,1fr)', bssid: '150px', security: '120px', lastSeen: '172px',
        type: '130px', created: '172px', size: '86px', pkg: 'minmax(180px,1fr)', version: '120px',
        'account.service': 'minmax(140px,260px)', account: 'minmax(160px,1fr)',
        app: 'minmax(110px,180px)', category: 'minmax(110px,170px)', title: 'minmax(200px,2fr)', detail: 'minmax(160px,1.4fr)',
    };

    const LEGACY_KEY = 'viperMobileParserLegacyTabs';
    const MSG_MODE_KEY = 'viperMobileParserMsgMode';   // 'list' = table; anything else = conversations
    const DOCK_KEY = 'viperMobileParserDock';          // 'closed' = right panel folded to a rail
    const TROW_H = 62;      // conversation row height (px)
    const WIN = 150;        // messages rendered either side of the anchor

    class MobileParserUI {
        constructor(module) {
            this.m = module;
            this.root = null;
            this.st = this._loadState();
            this._all = [];
            this._rows = [];
            this._res = null;
            this._known = null;
            this._blob = null;
            this._insActions = [];
            this._refs = [];
            this._paintTok = 0;
            this._onKey = this._onKey.bind(this);
        }

        // ─── state ──────────────────────────────────────────────────────

        _stateKey() { return `mobileParserView_${this.m.caseId}`; }
        _loadState() {
            let s = {};
            try { s = JSON.parse(sessionStorage.getItem(this._stateKey()) || '{}') || {}; } catch (_) { s = {}; }
            return { extId: s.extId || null, view: s.view || 'overview', kind: s.kind || null, q: '', filter: '',
                     person: null, day: null, cat: '', selId: null, showEmpty: false, classic: false, thread: null, dockTab: 'rec' };
        }
        _msgMode() { try { return localStorage.getItem(MSG_MODE_KEY) === 'list' ? 'list' : 'convo'; } catch (_) { return 'convo'; } }
        _isConvo() { return this.st.view === 'list' && this.st.kind === 'message' && this._msgMode() === 'convo'; }
        _saveState() {
            try { sessionStorage.setItem(this._stateKey(), JSON.stringify({ extId: this.st.extId, view: this.st.view, kind: this.st.kind })); } catch (_) {}
        }
        _ext() { return this.st.extId ? this.m.extraction(this.st.extId) : null; }
        _q(sel) { return this.root ? this.root.querySelector(sel) : null; }

        // ─── mount ──────────────────────────────────────────────────────

        mount() {
            const el = document.getElementById(this.m.containerId);
            if (!el) return;
            this.root = el;
            el.innerHTML = `
                <div class="mp-shell" data-mp-shell>
                    <div class="mp-head">
                        <div class="mp-title">📱 Mobile Parser</div>
                        <div data-mp-picker></div>
                        <button class="mp-btn mp-btn-accent" data-mp-act="add" title="Cellebrite (.ufdx), GrayKey (.zip) or a DataPilot folder">+ Add extraction</button>
                        <div class="mp-spacer"></div>
                        <div class="mp-searchbox">
                            <input type="text" data-mp-search placeholder="Search this extraction" autocomplete="off" spellcheck="false">
                            <kbd title="Press / to search">/</kbd>
                        </div>
                        <button class="mp-btn" data-mp-act="view" data-view="flagged" title="Everything you flagged, on every extraction">🚩 Flagged <b data-mp-flagn>0</b></button>
                        <button class="mp-btn" data-mp-act="view" data-view="notes" title="Your notes, kept apart from the evidence">📝 Notes <b data-mp-noten>0</b></button>
                        <button class="mp-btn" data-mp-act="push" title="Send the flagged records of this extraction to the Evidence tab as a bundle">Push flagged to Evidence</button>
                        <button class="mp-btn" data-mp-act="classic" title="Open this extraction in its tool's original screens">Classic view</button>
                        <button class="mp-btn mp-btn-quiet" data-mp-act="legacy" title="Show the old Phone Extractions and DataPilot tabs instead (also in Settings)">Old tabs</button>
                    </div>
                    <div class="mp-body" data-mp-body>
                        <nav class="mp-nav" data-mp-nav></nav>
                        <section class="mp-main" data-mp-main></section>
                        <aside class="mp-dock" data-mp-dock></aside>
                    </div>
                    <div class="mp-classic" data-mp-classic hidden>
                        <div class="mp-classic-bar">
                            <button class="mp-btn mp-btn-accent" data-mp-act="classic-off">← Back to Mobile Parser</button>
                            <span class="mp-sub" data-mp-classic-label></span>
                        </div>
                        <div id="cellebrite-tab-container" class="mp-legacy-host" data-mp-host="cellebrite"></div>
                        <div id="datapilot-tab-container" class="mp-legacy-host" data-mp-host="datapilot"></div>
                    </div>
                </div>`;
            el.addEventListener('click', (e) => this._onClick(e));
            el.addEventListener('input', (e) => this._onInput(e));
            el.addEventListener('change', (e) => this._onChange(e));
            el.addEventListener('keydown', (e) => this._onFieldKey(e));
            document.addEventListener('keydown', this._onKey);
            this._onResize = () => { if (this._alive()) this._fit(); };
            window.addEventListener('resize', this._onResize);
            this.m.onChange((why) => this.refresh(why));
            this.refresh('mount');
            this._fit(true);
        }

        /**
         * Fill the tab area: the shell is as tall as the scroll area below the
         * case tab bar, and opening the tab scrolls the case header out of view
         * (scroll up to see it again). Classic view keeps its own height.
         */
        _fit(scroll) {
            const sh = this._q('[data-mp-shell]');
            if (!sh || !sh.isConnected) return;
            if (this.st.classic) { sh.style.height = ''; return; }
            const tabs = document.getElementById('caseTabs');
            const bar = tabs && tabs.closest('.border-b');
            const sc = this.root.closest('.overflow-y-auto');
            if (!bar || !sc) return;
            this._fitWatch(sc, bar);
            const host = this.root.parentElement;
            const cs = host && root.getComputedStyle ? root.getComputedStyle(host) : null;
            const padB = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
            // Positions inside the scroll content (independent of the current scroll).
            const top0 = sc.getBoundingClientRect().top - sc.scrollTop;
            const barY = bar.getBoundingClientRect().top - top0;
            const shY = sh.getBoundingClientRect().top - top0;
            // With the tab bar at the top of the view, the shell runs to the bottom edge.
            sh.style.height = Math.max(520, Math.floor(sc.clientHeight - (shY - barY) - padB)) + 'px';
            if (scroll && barY > sc.scrollTop) sc.scrollTop = barY;
            this._fitClamp();
        }

        /** Watch the page scroller: re-fit when it changes size, never scroll past the shell's bottom. */
        _fitWatch(sc, bar) {
            if (this._fitSc === sc) return;
            this._fitUnwatch();
            this._fitSc = sc;
            this._onFitScroll = () => { if (this._alive()) this._fitClamp(); };
            sc.addEventListener('scroll', this._onFitScroll, { passive: true });
            if (typeof ResizeObserver === 'function') {
                let raf = 0;
                this._fitRO = new ResizeObserver(() => {
                    if (raf) return;
                    raf = requestAnimationFrame(() => { raf = 0; if (this._alive()) this._fit(); });
                });
                this._fitRO.observe(sc);
                this._fitRO.observe(bar);
            }
        }

        _fitUnwatch() {
            if (this._fitSc && this._onFitScroll) this._fitSc.removeEventListener('scroll', this._onFitScroll);
            if (this._fitRO) this._fitRO.disconnect();
            this._fitSc = null; this._onFitScroll = null; this._fitRO = null;
        }

        /** Empty page space below the shell is never shown (that space belongs to the view). */
        _fitClamp() {
            const sc = this._fitSc;
            const sh = this._q('[data-mp-shell]');
            if (!sc || !sh || this.st.classic) return;
            const host = this.root.parentElement;
            const cs = host && root.getComputedStyle ? root.getComputedStyle(host) : null;
            const padB = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
            const top0 = sc.getBoundingClientRect().top - sc.scrollTop;
            const end = sh.getBoundingClientRect().bottom - top0 + padB;   // shell bottom in content coords
            const max = Math.ceil(end - sc.clientHeight);
            if (max >= 0 && sc.scrollTop > max + 1) sc.scrollTop = max;
        }

        _alive() {
            if (this.root && this.root.isConnected) return true;
            document.removeEventListener('keydown', this._onKey);
            if (this._onResize) window.removeEventListener('resize', this._onResize);
            this._fitUnwatch();
            this._closeModal();
            this._closeViewer(true);
            this._mapStop();
            return false;
        }

        // Gallery hooks; mp-gallery.js replaces these.
        _isGallery() { return false; }
        _closeViewer() {}
        _galLocal() {}
        _onClickExt() {}
        _onChangeExt() {}
        _onKeyGallery() { return false; }
        // Connections hooks; mp-connections.js replaces these.
        _paintConnections(main, ext, tok) { this.st.view = 'overview'; return this._paintOverview(main, ext, tok); }
        _cnStop() {}
        _cnLocal() {}
        _cnApply() {}
        _onKeyConnections() {}
        _onInsExt() {}
        // Translation hooks; mp-translate.js replaces these.
        _msgTextHtml(r) { return `<div class="mp-msg-text">${r.text ? esc(r.text) : '<span class="mp-novalue">no text</span>'}</div>`; }
        _msgActsExt() { return ''; }
        _chatHeadExt() { return ''; }
        _convoLoadedExt() {}
        _tableLoadedExt() {}
        _detailExt() { return ''; }
        _searchExt() { return false; }
        _ovCardsExt() { return ''; }
        _ovFillExt() {}
        // Map hooks; mp-map.js replaces these.
        _isMap() { return false; }
        _mapStop() {}
        _mapLocal() {}
        _mapApply() {}
        _onKeyMap() { return false; }
        _onInsGeo() {}
        _locDetailExt() { return ''; }
        _mapRecWord() { return 'Location'; }
        _sideHtml() { return ''; }
        _sideBarHtml() { return ''; }
        _sideFill() {}
        // App records hooks; mp-apps.js replaces these.
        _isApps() { return false; }
        _appsStop() {}
        _appsLocal() {}
        _appsApply() {}
        _onKeyApps() { return false; }
        _appsRecWord() { return 'Record'; }

        // ─── refresh ────────────────────────────────────────────────────

        refresh(why) {
            if (!this._alive()) return;
            const exts = this.m.extractions();
            const ids = exts.map(e => e.id);
            const ready = (this.m.engineReady('cellebrite') && this.m.engineReady('datapilot')) || why === 'engines-timeout';
            if (this._known && why !== 'local') {
                const fresh = ids.filter(id => !this._known.includes(id));
                if (fresh.length) { this.st.extId = fresh[fresh.length - 1]; this._resetList('overview'); }
            }
            if (ready) this._known = ids;
            if (!ids.includes(this.st.extId)) this.st.extId = ids.length ? ids[ids.length - 1] : null;

            this._paintHead(exts);
            if (this.st.classic) return;
            this._paintNav();
            if (why === 'local') {
                if (this.st.view === 'list' && this._isConvo()) {
                    this._noteMap = null;
                    if (this._convoOn) { this._countFlags(); this._paintThreads(); this._paintChat(true); this._paintDock(this._dockCards, this._dockLead); }
                }
                else if (this.st.view === 'list' && this._isGallery()) { this._noteMap = null; this._galLocal(); }
                else if (this.st.view === 'list' && this._isMap()) { this._noteMap = null; this._mapLocal(); }
                else if (this.st.view === 'list' && this._isApps()) { this._noteMap = null; this._appsLocal(); }
                else if (this.st.view === 'connections') this._cnLocal();
                else if (this.st.view === 'list') { this._noteMap = null; this._paintRows(); this._paintDetail(); }
                else if (this.st.view === 'flagged' || this.st.view === 'notes') this._paintMain();
                return;
            }
            this._paintMain();
        }

        _resetList(view) {
            this.st.view = view || this.st.view;
            this.st.filter = ''; this.st.person = null; this.st.day = null; this.st.selId = null; this.st.showEmpty = false; this.st.thread = null; this.st.cat = '';
            this._saveState();
        }

        // ─── header ─────────────────────────────────────────────────────

        _paintHead(exts) {
            const ext = this._ext();
            const picker = this._q('[data-mp-picker]');
            if (picker && document.activeElement !== picker.querySelector('select')) {
                picker.innerHTML = exts.length ? `
                    <select class="mp-select" data-mp-ext title="Extraction shown">
                        ${exts.map(e => `<option value="${esc(e.id)}" ${e.id === this.st.extId ? 'selected' : ''}>${esc(e.chip)} · ${esc(e.label)}${e.platform ? ' (' + esc(e.platform === 'ios' ? 'iOS' : e.platform === 'android' ? 'Android' : e.platform) + ')' : ''}</option>`).join('')}
                    </select>` : '';
            }
            const fn = this._q('[data-mp-flagn]'); if (fn) fn.textContent = String(this.m.totalFlags());
            const nn = this._q('[data-mp-noten]'); if (nn) nn.textContent = String(this.m.noteCount());
            const push = this._q('[data-mp-act="push"]');
            if (push) push.disabled = !(ext && this.m.flagCount(ext));
            const cl = this._q('[data-mp-act="classic"]');
            if (cl) cl.disabled = !(ext && this.m.engineReady(ext.engine));
            const s = this._q('[data-mp-search]');
            if (s) s.disabled = !ext;
        }

        // ─── nav ────────────────────────────────────────────────────────

        _countText(ext, kind) {
            const c = A().coverage(ext, kind);
            if (c.state === 'not-parsed') return { t: '—', title: 'Not parsed for this extraction' };
            return { t: Number(c.count).toLocaleString(), title: c.state === 'zero' ? '0 returned by the parser' : '' };
        }

        _paintNav() {
            const nav = this._q('[data-mp-nav]');
            if (!nav) return;
            const ad = A();
            const ext = this._ext();
            const v = this.st.view;
            const item = (attrs, label, count, title, active, disabled) => `
                <button class="mp-nav-item ${active ? 'is-active' : ''}" ${attrs} ${disabled ? 'disabled' : ''} ${title ? `title="${esc(title)}"` : ''}>
                    <span class="mp-nav-l">${label}</span>${count != null ? `<span class="mp-count">${esc(count)}</span>` : ''}
                </button>`;
            let h = item('data-mp-act="view" data-view="overview"', 'Overview', null, '', v === 'overview', !ext);
            for (const g of ad.GROUPS) {
                h += `<div class="mp-nav-group"><div class="mp-nav-glabel">${esc(g.label)}</div><div class="mp-nav-hint">${esc(g.hint)}</div>`;
                if (g.id === 'communications') {
                    h += item('data-mp-act="view" data-view="connections"', '🕸️ Connections', null, 'Who this phone was in contact with, how much, on which channels, over time', v === 'connections', !ext);
                }
                for (const k of g.kinds) {
                    const c = ext ? this._countText(ext, k) : { t: '', title: '' };
                    h += item(`data-mp-act="kind" data-kind="${k}"`, `${KIND_ICON[k]} ${esc(ad.KINDS[k].label)}`, ext ? c.t : null, c.title, v === 'list' && this.st.kind === k, !ext);
                }
                h += '</div>';
            }
            h += '<div class="mp-nav-sep"></div>';
            h += item('data-mp-act="view" data-view="flagged"', '🚩 Flagged', String(this.m.totalFlags()), 'Everything you flagged', v === 'flagged', false);
            h += item('data-mp-act="view" data-view="notes"', '📝 Notes', String(this.m.noteCount()), 'Your notes', v === 'notes', false);
            nav.innerHTML = h;
        }

        // ─── main ───────────────────────────────────────────────────────

        _paintMain() {
            const main = this._q('[data-mp-main]');
            if (!main) return;
            const tok = ++this._paintTok;
            this._revoke();
            const ext = this._ext();
            const v = this.st.view;
            this._convoOn = false;
            this._galOn = false;
            this._closeViewer(true);
            this._cnStop();
            this._mapStop();
            this._appsStop();
            const body = this._q('[data-mp-body]');
            if (body) body.classList.toggle('is-convo', !!(ext && this._isConvo()));
            if (body) body.classList.toggle('is-gallery', !!(ext && this._isGallery()));
            if (body) body.classList.toggle('is-map', !!(ext && this._isMap()));
            if (body) body.classList.toggle('is-apps', !!(ext && this._isApps()));
            if (body) body.classList.toggle('is-cn', !!(ext && v === 'connections'));
            if (v === 'flagged') return this._paintFlagged(main, tok);
            if (v === 'notes') return this._paintNotes(main, tok);
            if (!ext) return this._paintEmpty(main);
            if (v === 'connections') return this._paintConnections(main, ext, tok);
            if (v === 'list' && this.st.kind && A().KINDS[this.st.kind]) return this._paintList(main, ext, this.st.kind, tok);
            if (v === 'search' && this.st.q) return this._paintSearch(main, ext, tok);
            this.st.view = 'overview';
            return this._paintOverview(main, ext, tok);
        }

        _paintDock(cards, lead) {
            const dock = this._q('[data-mp-dock]');
            if (!dock) return;
            this._insActions = [];
            const body = (cards || []).map((c) => {
                let act = '';
                if (c.action) {
                    const i = this._insActions.push(c.action) - 1;
                    act = `<button class="mp-link" data-mp-act="ins" data-n="${i}">${esc(c.action.label || 'Open')}</button>`;
                }
                return `<div class="mp-ins">
                    <div class="mp-ins-t">${esc(c.title)}</div>
                    <div class="mp-ins-x">${esc(c.text)}</div>
                    ${act}
                    ${c.how ? `<details class="mp-how"><summary>How computed</summary><div>${esc(c.how)}</div></details>` : ''}
                </div>`;
            }).join('');
            this._dockCards = cards; this._dockLead = lead;
            const tabbed = this._isConvo() || this._isGallery() || this._isMap() || this._isApps();
            const recWord = this._isGallery() ? 'File' : this._isMap() ? this._mapRecWord() : this._isApps() ? this._appsRecWord() : 'Message';
            // Drawer: the dock can be closed to a thin rail (remembered on this computer).
            const closed = this._dockClosed();
            const mbody = this._q('[data-mp-body]');
            if (mbody && mbody.classList) mbody.classList.toggle('is-dockoff', closed);
            if (dock.classList) dock.classList.toggle('is-off', closed);
            if (closed) {
                const label = tabbed ? `${recWord} · Insights` : 'Insights';
                const sel = tabbed && !!this.st.selId;
                dock.innerHTML = `<button class="mp-dockrail" data-mp-act="dock" data-open="1" title="Show the ${esc(label)} panel">
                    <span class="mp-dockrail-i">‹</span><span class="mp-dockrail-t">${esc(label)}</span>${sel ? `<span class="mp-dockrail-dot" title="A ${esc(recWord.toLowerCase())} is selected"></span>` : ''}</button>`;
                return;
            }
            const hide = '<button class="mp-dockx" data-mp-act="dock" data-open="0" title="Hide this panel (more room for the view)">›</button>';
            const insHtml = `${lead ? `<div class="mp-sub mp-dock-lead">${esc(lead)}</div>` : ''}
                ${body || '<div class="mp-sub mp-dock-lead">Nothing to note for this view.</div>'}`;
            const foot = '<div class="mp-dock-foot">Annotations only. Nothing is flagged by the software. You decide what to flag.</div>';
            if (tabbed) {
                // Conversations / gallery / map: the dock holds the selected record (with its source) and the insights.
                const tab = this.st.dockTab === 'ins' ? 'ins' : 'rec';
                dock.innerHTML = `
                    <div class="mp-docktabs">
                        <button class="mp-dtab ${tab === 'rec' ? 'is-on' : ''}" data-mp-act="dtab" data-tab="rec">${recWord}</button>
                        <button class="mp-dtab ${tab === 'ins' ? 'is-on' : ''}" data-mp-act="dtab" data-tab="ins">Insights</button>
                        ${hide}
                    </div>
                    ${tab === 'rec' ? '<div class="mp-detail is-dock" data-mp-detail></div>' : insHtml}
                    ${foot}`;
                if (tab === 'rec') this._paintDetail();
                return;
            }
            dock.innerHTML = `
                <div class="mp-dock-hrow"><div class="mp-dock-h">Insights</div>${hide}</div>
                ${insHtml}
                ${foot}`;
        }

        _dockClosed() { try { return localStorage.getItem(DOCK_KEY) === 'closed'; } catch (_) { return false; } }

        _chip(v, label) {
            const ad = A();
            const vv = ad.VENDORS[v] ? v : 'cellebrite';
            return `<span class="mp-chip mp-chip-${vv}" title="${esc(label || ad.VENDORS[vv].label)}">${esc(ad.VENDORS[vv].chip)}</span>`;
        }

        // ─── empty state + add ──────────────────────────────────────────

        _paintEmpty(main) {
            const starting = !(this.m.engineReady('cellebrite') && this.m.engineReady('datapilot'));
            main.innerHTML = `
                <div class="mp-empty">
                    <div class="mp-empty-icon">📱</div>
                    <h2>No phone extractions in this case yet.</h2>
                    <p class="mp-sub">Add a Cellebrite UFED extraction (.ufdx), a GrayKey export (.zip, iPhone or Android) or a DataPilot export folder (CSV or DPX).</p>
                    <button class="mp-btn mp-btn-accent mp-btn-lg" data-mp-act="add">+ Add extraction</button>
                    ${starting ? '<p class="mp-sub">Starting the importers…</p>' : ''}
                    <div class="mp-cands" data-mp-cands></div>
                </div>`;
            this._paintDock([], 'Insights appear when an extraction is open.');
            if (!starting) this._fillCands(main.querySelector('[data-mp-cands]'));
        }

        async _fillCands(slot) {
            if (!slot) return;
            slot.innerHTML = '<div class="mp-sub">Checking the Evidence tab for phone extractions…</div>';
            let cands = [];
            try { cands = await this.m.evidenceCandidates(); } catch (_) { cands = []; }
            if (!slot.isConnected) return;
            this._cands = cands;
            if (!cands.length) { slot.innerHTML = ''; return; }
            slot.innerHTML = `
                <div class="mp-card">
                    <div class="mp-card-h">Found for this case, not loaded yet</div>
                    ${cands.map((c, i) => `
                        <div class="mp-frow">
                            ${this._chip(c.vendor)}
                            <span class="mp-grow mp-break">${c.tag ? `<span class="mp-tag">${esc(c.tag)}</span> ` : ''}${esc(c.name)}
                                <span class="mp-sub">— ${esc(c.detail)}</span></span>
                            ${c.ok ? `<button class="mp-btn" data-mp-act="cand" data-n="${i}">Import</button>` : ''}
                        </div>`).join('')}
                </div>`;
        }

        openAdd() {
            this._closeModal();
            const ad = A();
            const exts = this.m.extractions();
            const ov = document.createElement('div');
            ov.className = 'mp-modal';
            ov.setAttribute('data-mp-modal', '');
            ov.innerHTML = `
                <div class="mp-modal-card glass-card" role="dialog" aria-label="Add extraction">
                    <div class="mp-modal-h"><h3>Add extraction</h3><button class="mp-x" data-mp-m="close" title="Close (Esc)">×</button></div>
                    <p class="mp-sub">Choose what the tool gave you. VIPER reads it; nothing in the extraction is changed.</p>
                    <div class="mp-vendors">
                        <button class="mp-vendor" data-mp-m="cellebrite">${this._chip('cellebrite')}<b>Cellebrite UFED</b><span>Pick the EvidenceCollection.ufdx file.</span></button>
                        <button class="mp-vendor" data-mp-m="graykey">${this._chip('graykey')}<b>GrayKey (Magnet)</b><span>Pick the export .zip (iPhone or Android). Keychain and keystore files are never opened.</span></button>
                        <button class="mp-vendor" data-mp-m="datapilot">${this._chip('datapilot')}<b>DataPilot</b><span>Pick the export folder (CSV or DPX).</span></button>
                    </div>
                    <div class="mp-cands" data-mp-cands></div>
                    ${exts.length ? `<div class="mp-card"><div class="mp-card-h">Already loaded</div>
                        ${exts.map(e => `<div class="mp-frow">${this._chip(e.vendor, e.vendorLabel)}<span class="mp-grow mp-break">${esc(e.label)}</span>
                            <button class="mp-btn" data-mp-m="open" data-ext="${esc(e.id)}">Open</button></div>`).join('')}</div>` : ''}
                    <p class="mp-sub">Each tool's own import window shows what it found and asks before anything is read.</p>
                </div>`;
            document.body.appendChild(ov);
            this._modal = ov;
            ov.addEventListener('click', async (e) => {
                if (e.target === ov) return this._closeModal();
                const b = e.target.closest && e.target.closest('[data-mp-m],[data-mp-act="cand"]');
                if (!b) return;
                const what = b.getAttribute('data-mp-m');
                if (what === 'close') return this._closeModal();
                if (what === 'open') { this._closeModal(); return this._selectExt(b.getAttribute('data-ext')); }
                if (b.getAttribute('data-mp-act') === 'cand') {
                    const c = (this._cands || [])[Number(b.getAttribute('data-n'))];
                    this._closeModal();
                    return this._run(() => this.m.importCandidate(c));
                }
                this._closeModal();
                if (what === 'datapilot') return this._run(() => this.m.addDataPilotFolder());
                return this._run(() => this.m.addPhoneFile());
            });
            this._fillCands(ov.querySelector('[data-mp-cands]'));
            void ad;
        }

        _closeModal() {
            if (this._modal) {
                const done = this._modal._onClose;
                try { this._modal.remove(); } catch (_) {}
                this._modal = null;
                if (typeof done === 'function') { try { done(); } catch (_) {} }
            }
        }

        async _run(fn) {
            try {
                const r = await fn();
                if (r && r.success === false && r.error && !r.cancelled && typeof root.viperToast === 'function') root.viperToast(r.error, 'error');
            } catch (e) {
                console.error('[MobileParser]', e);
                if (typeof root.viperToast === 'function') root.viperToast('Import could not start: ' + (e.message || e), 'error');
            }
        }

        _selectExt(id) {
            if (!id) return;
            this.st.extId = id;
            this._resetList('overview');
            this.refresh('select');
        }

        // ─── overview ───────────────────────────────────────────────────

        _paintOverview(main, ext, tok) {
            const ad = A();
            const tiles = ad.KIND_ORDER.map(k => {
                const c = ad.coverage(ext, k);
                const n = c.state === 'not-parsed' ? '—' : Number(c.count).toLocaleString();
                const s = c.state === 'not-parsed' ? 'not parsed' : c.state === 'zero' ? '0 returned' : '';
                return `<button class="mp-tile ${c.state === 'imported' ? '' : 'is-dim'}" data-mp-act="kind" data-kind="${k}">
                    <div class="mp-tile-n">${esc(n)}</div><div class="mp-tile-l">${KIND_ICON[k]} ${esc(ad.KINDS[k].label)}</div>
                    <div class="mp-tile-s">${esc(s)}</div></button>`;
            }).join('');
            const imported = ext.importedAt ? (ad.fmtUtc(Date.parse(ext.importedAt)) || String(ext.importedAt)) : '';
            const mode = ext.sourceMode === 'referenced' ? 'Read where it is (not copied)' : ext.sourceMode === 'copied' ? 'Copied into the case folder' : ext.sourceMode;
            const plat = ext.platform === 'ios' ? 'iOS' : ext.platform === 'android' ? 'Android' : '';
            main.innerHTML = `
                <div class="mp-pane">
                    <div class="mp-ov-head">
                        <h2>${this._chip(ext.vendor, ext.vendorLabel)} ${esc(ext.label)}</h2>
                        <div class="mp-sub">${esc(ext.vendorLabel)}${ext.format ? ' · ' + esc(ext.format) : ''}${plat ? ' · ' + plat : ''}${imported ? ' · imported ' + esc(imported) : ''}</div>
                        ${this._discoveryChips(ext)}
                    </div>
                    <div class="mp-tiles">${tiles}</div>
                    <div class="mp-ov-grid">
                        <div class="mp-card mp-span2"><div class="mp-card-h">Activity by day</div><div data-mp-activity class="mp-sub">Counting…</div></div>
                        <div class="mp-card"><div class="mp-card-h">Device</div><div data-mp-device class="mp-sub">Reading…</div></div>
                        <div class="mp-card"><div class="mp-card-h">Import</div>
                            ${this._kv([
                                ['Tool', ext.vendorLabel + (ext.format ? ' (' + ext.format + ')' : '')],
                                ['Source', ext.sourcePath, 'path'],
                                ['Databases read from', ext.extractedPath && ext.extractedPath !== ext.sourcePath ? ext.extractedPath : '', 'path'],
                                ['Read mode', mode],
                                ['Evidence tag', ext.evidenceTag],
                                ['Imported (UTC)', imported],
                                ['Status', ext.status],
                            ])}
                        </div>
                        ${this._ovCardsExt(ext)}
                    </div>
                </div>`;
            this._paintDock(ad.overviewInsights(ext));
            this._fillDevice(main.querySelector('[data-mp-device]'), ext, tok);
            this._fillActivity(main.querySelector('[data-mp-activity]'), ext, tok);
            this._ovFillExt(main, ext, tok);
        }

        // Discovery Tracker status of this extraction (host hook; '' when the case has no tracker).
        // The host returns its own escaped markup.
        _discoveryChips(ext) {
            const fn = this.m && this.m.opts && this.m.opts.discoveryChips;
            if (typeof fn !== 'function' || !ext || !ext.engine || ext.engineImportId == null) return '';
            let h = '';
            try { h = String(fn(ext.engine, String(ext.engineImportId)) || ''); } catch (_) { h = ''; }
            return h ? `<div class="mp-disc">${h}</div>` : '';
        }

        _kv(rows) {
            return `<table class="mp-kv">${rows.map(([l, v, kind, note]) => {
                const s = v == null ? '' : String(v);
                let cell = s ? esc(s) : '<span class="mp-novalue">no value</span>';
                if (s && kind === 'path') {
                    cell = `<span class="mp-mono mp-break">${esc(s)}</span>
                        <span class="mp-pathacts"><button class="mp-link" data-mp-act="copy" data-v="${esc(s)}">Copy path</button>
                        <button class="mp-link" data-mp-act="reveal" data-v="${esc(s)}">Show in folder</button></span>`;
                }
                return `<tr><th>${esc(l)}</th><td>${cell}${note ? `<div class="mp-note-s">${esc(note)}</div>` : ''}</td></tr>`;
            }).join('')}</table>`;
        }

        async _fillDevice(slot, ext, tok) {
            if (!slot) return;
            let f = null;
            try { f = await this.m.deviceFields(ext); } catch (_) { f = null; }
            if (tok !== this._paintTok || !slot.isConnected) return;
            if (!f) { slot.innerHTML = 'Device details could not be read for this extraction.'; return; }
            const have = f.filter(x => x.state === 'value');
            const empty = f.filter(x => x.state !== 'value');
            slot.classList.remove('mp-sub');
            slot.innerHTML = `
                ${have.length ? this._kv(have.map(x => [x.label, x.value])) : '<div class="mp-sub">The extraction recorded no device details VIPER reads.</div>'}
                ${empty.length ? `<details class="mp-how"><summary>${empty.length} field${empty.length === 1 ? '' : 's'} with no value</summary>
                    ${this._kv(empty.map(x => [x.label, '', '', x.state === 'not available' ? 'recorded as unknown (not available)' : '']))}</details>` : ''}
                <div class="mp-sub mp-caveat">As recorded in the extraction. VIPER did not check these against the device.</div>`;
        }

        async _fillActivity(slot, ext, tok) {
            if (!slot) return;
            const ad = A();
            const by = {};
            for (const k of ad.TIMED_KINDS) {
                if (ad.coverage(ext, k).state === 'not-parsed') continue;
                const r = await this.m.loadRecords(ext, k);
                if (tok !== this._paintTok || !slot.isConnected) return;
                by[k] = r.records || [];
            }
            const kinds = Object.keys(by);
            if (!kinds.length) { slot.textContent = 'The importer for this extraction reads no timed records (messages, calls, locations or app records).'; return; }
            const act = ad.activityByDay(by);
            if (!act.days.length) { slot.textContent = `No record in ${kinds.map(k => ad.KINDS[k].label).join(', ')} has a usable time.`; return; }
            const days = act.days.slice(-DAYS_SHOWN);
            const max = Math.max(1, ...days.map(d => d.total));
            const bars = days.map(d => {
                const tip = `${d.day}: ` + kinds.filter(k => d.counts[k]).map(k => `${d.counts[k]} ${d.counts[k] === 1 ? ad.KINDS[k].one : ad.KINDS[k].many}`).join(', ');
                return `<button class="mp-bar" data-mp-act="day" data-day="${esc(d.day)}" title="${esc(tip)}"><span style="height:${Math.max(4, Math.round(d.total / max * 100))}%"></span></button>`;
            }).join('');
            slot.classList.remove('mp-sub');
            slot.innerHTML = `
                <div class="mp-bars">${bars}</div>
                <div class="mp-bars-axis"><span>${esc(days[0].day)}</span><span>${esc(days[days.length - 1].day)}</span></div>
                <div class="mp-sub">${kinds.map(k => esc(ad.KINDS[k].label)).join(' + ')} per day, in ${esc(ad.basisWords(act.bases))}.
                    ${act.days.length > days.length ? `Showing the last ${days.length} of ${act.days.length} days.` : ''}
                    ${act.untimed ? `${act.untimed} record${act.untimed === 1 ? ' has' : 's have'} no usable time and ${act.untimed === 1 ? 'is' : 'are'} not counted.` : ''}
                    Click a day to open it.</div>`;
            this._dayCounts = new Map(act.days.map(d => [d.day, d.counts]));
        }

        // ─── list ───────────────────────────────────────────────────────

        async _paintList(main, ext, kind, tok) {
            const ad = A();
            if (kind === 'message' && this._msgMode() === 'convo') return this._paintConvo(main, ext, tok);
            if (kind === 'media' && this._isGallery()) return this._paintGallery(main, ext, tok);
            if (kind === 'location' && this._isMap()) return this._paintMap(main, ext, tok);
            if (kind === 'appdata' && this._isApps()) return this._paintApps(main, ext, tok);
            const K = ad.KINDS[kind];
            const chips = this._chipsHtml();
            main.innerHTML = `
                <div class="mp-listwrap">
                    <div class="mp-listhead">
                        <h2>${KIND_ICON[kind]} ${esc(K.label)}</h2>
                        <span class="mp-sub" data-mp-listcount>Loading…</span>
                        ${kind === 'message' ? this._segHtml() : ''}
                        ${kind === 'media' && this._galSegHtml ? this._galSegHtml() : ''}
                        ${kind === 'location' && this._mapSegHtml ? this._mapSegHtml() : ''}
                        ${kind === 'appdata' && this._appsSegHtml ? this._appsSegHtml() : ''}
                        ${kind === 'appdata' ? '<select class="mp-catsel" data-mp-cat title="Show one category"><option value="">All categories</option></select>' : ''}
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter this list" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                        ${chips}
                        <span class="mp-sub" data-mp-hiddencols></span>
                    </div>
                    <div class="mp-split">
                        <div class="mp-scroll" data-mp-scroll tabindex="-1">
                            <div class="mp-thead" data-mp-thead></div>
                            <div class="mp-rows" data-mp-rows></div>
                        </div>
                        <div class="mp-detail" data-mp-detail></div>
                    </div>
                </div>`;
            this._paintDock([], 'Reading…');
            const res = await this.m.loadRecords(ext, kind);
            if (tok !== this._paintTok) return;
            this._res = res;
            this._all = res.records || [];
            this._listExt = ext;
            this._listKind = kind;
            this._noteMap = null;
            const scroll = main.querySelector('[data-mp-scroll]');
            if (scroll) scroll.addEventListener('scroll', () => {
                if (this._raf) return;
                this._raf = requestAnimationFrame(() => { this._raf = null; this._paintRows(); });
            });
            if (res.state !== 'imported') {
                const text = res.state === 'error' ? (res.error || 'The list could not be read.') : ad.emptyStateText(kind, res.state);
                main.querySelector('[data-mp-listcount]').textContent = res.state === 'not-parsed' ? 'not parsed' : res.state === 'zero' ? '0 returned' : '';
                main.querySelector('[data-mp-rows]').innerHTML = `<div class="mp-emptylist">${esc(text)}</div>`;
                main.querySelector('[data-mp-detail]').innerHTML = '';
                this._rows = [];
                this._paintDock(ad.insightsFor(kind, [], ext, res.notes));
                return;
            }
            this._fillCats();
            this._applyFilter();
            this._paintDock(ad.insightsFor(kind, this._all, ext, res.notes));
            if (kind === 'message') this._tableLoadedExt(ext);
        }

        /** Category choices for App records: every category in the list, with its count. */
        _fillCats() {
            const sel = this._q('[data-mp-cat]');
            if (!sel) { this.st.cat = ''; return; }
            const counts = new Map();
            for (const r of this._all) { const c = r.category || ''; counts.set(c, (counts.get(c) || 0) + 1); }
            const cats = Array.from(counts.keys()).sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
            const val = (c) => c || '__none__';
            if (this.st.cat && !counts.has(this.st.cat === '__none__' ? '' : this.st.cat)) this.st.cat = '';
            sel.innerHTML = `<option value="">All categories (${this._all.length.toLocaleString()})</option>`
                + cats.map(c => `<option value="${esc(val(c))}" ${val(c) === this.st.cat ? 'selected' : ''}>${esc(c || 'No category recorded')} (${counts.get(c).toLocaleString()})</option>`).join('');
        }

        _chipsHtml() {
            const chips = [];
            if (this.st.person) chips.push(`<span class="mp-fchip">Person: ${esc(this.st.person.label || this.st.person.key)} <button data-mp-act="clear-person" title="Remove">×</button></span>`);
            if (this.st.day) chips.push(`<span class="mp-fchip">Day: ${esc(this.st.day)} <button data-mp-act="clear-day" title="Remove">×</button></span>`);
            return chips.join('');
        }

        _segHtml() {
            const c = this._msgMode() === 'convo';
            return `<span class="mp-seg" title="How messages are shown">
                <button class="${c ? 'is-on' : ''}" data-mp-act="msgmode" data-mode="convo">💬 Conversations</button><button class="${c ? '' : 'is-on'}" data-mp-act="msgmode" data-mode="list">☰ Table</button></span>`;
        }

        // ─── messages as conversations ──────────────────────────────────

        async _paintConvo(main, ext, tok) {
            const ad = A();
            main.innerHTML = `
                <div class="mp-listwrap">
                    <div class="mp-listhead">
                        <h2>💬 Messages</h2>
                        <span class="mp-sub" data-mp-listcount>Loading…</span>
                        ${this._segHtml()}
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter messages" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                        ${this._chipsHtml()}
                    </div>
                    <div class="mp-trslot" data-mp-trslot></div>
                    <div class="mp-convo">
                        <div class="mp-threads" data-mp-threads tabindex="-1"><div class="mp-trows" data-mp-trows></div></div>
                        <div class="mp-chat" data-mp-chat></div>
                    </div>
                </div>`;
            this._threads = [];
            this._threadsAll = [];
            this._paintDock([], 'Reading…');
            const res = await this.m.loadRecords(ext, 'message');
            if (tok !== this._paintTok) return;
            this._res = res;
            this._all = res.records || [];
            this._rows = this._all;
            this._listExt = ext;
            this._listKind = 'message';
            this._noteMap = null;
            this._threadsAll = ad.threadsOf(this._all);
            this._threadOf = new Map();
            this._threadByKey = new Map();
            this._byRid = new Map();
            for (const t of this._threadsAll) {
                this._threadByKey.set(t.key, t);
                for (const r of t.records) { this._threadOf.set(r.recordId, t.key); this._byRid.set(r.recordId, r); }
            }
            const sc = main.querySelector('[data-mp-threads]');
            if (sc) sc.addEventListener('scroll', () => {
                if (this._traf) return;
                this._traf = requestAnimationFrame(() => { this._traf = null; this._paintThreads(); });
            });
            if (res.state !== 'imported') {
                const text = res.state === 'error' ? (res.error || 'The list could not be read.') : ad.emptyStateText('message', res.state);
                main.querySelector('[data-mp-listcount]').textContent = res.state === 'not-parsed' ? 'not parsed' : res.state === 'zero' ? '0 returned' : '';
                main.querySelector('[data-mp-trows]').innerHTML = `<div class="mp-emptylist">${esc(text)}</div>`;
                this._insCards = ad.insightsFor('message', [], ext, res.notes);
                this._paintDock(this._insCards);
                return;
            }
            this._insCards = ad.insightsFor('message', this._all, ext, res.notes);
            this._convoOn = true;
            this._convoLoadedExt(ext);
            this._applyFilter();
        }

        _applyConvoFilter(keepScroll) {
            if (!this._convoOn) return;
            const ad = A();
            const q = this.st.filter.trim().toLowerCase();
            const pk = this.st.person && this.st.person.key;
            const day = this.st.day;
            const filtering = !!(q || pk || day);
            const hit = (r) => (!q || r.search.indexOf(q) >= 0 || this._searchExt(r, q)) && (!pk || r.personKey === pk) && (!day || ad.dayOf(r) === day);
            this._hits = filtering ? new Set() : null;
            const threads = [];
            let msgs = 0;
            for (const t of this._threadsAll) {
                let n = t.count;
                if (filtering) {
                    n = 0;
                    for (const r of t.records) if (hit(r)) { n++; this._hits.add(r.recordId); }
                    if (!n) continue;
                }
                threads.push({ t, hits: n });
                msgs += n;
            }
            this._threads = threads;
            this._rows = filtering ? this._all.filter(r => this._hits.has(r.recordId)) : this._all;
            const all = this._threadsAll.length;
            const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
            const cnt = this._q('[data-mp-listcount]');
            if (cnt) cnt.textContent = filtering
                ? `${threads.length.toLocaleString()} of ${plural(all, 'conversation', 'conversations')} · ${msgs.toLocaleString()} of ${plural(this._all.length, 'message', 'messages')}`
                : `${plural(all, 'conversation', 'conversations')} · ${plural(this._all.length, 'message', 'messages')}`;
            // Which conversation is open: the selected message's, else the current one, else the newest.
            let key = this.st.selId ? this._threadOf.get(this.st.selId) : null;
            if (!key || !threads.some(x => x.t.key === key)) {
                key = threads.some(x => x.t.key === this.st.thread) ? this.st.thread : (threads[0] ? threads[0].t.key : null);
            }
            if (key !== this.st.thread) { this.st.thread = key; this._win = null; }
            if (this.st.selId && this._threadOf.get(this.st.selId) !== key) this.st.selId = null;
            if (!keepScroll) this._win = null;
            this._countFlags();
            const sc = this._q('[data-mp-threads]');
            if (sc && !keepScroll) {
                const i = threads.findIndex(x => x.t.key === key);
                sc.scrollTop = i > 3 ? (i - 2) * TROW_H : 0;
            }
            this._paintThreads();
            this._paintChat();
            this._paintDock(this._insCards);
        }

        _countFlags() {
            const ext = this._listExt;
            const first = this._all[0];
            this._fset = ext && first && first.flag ? this.m.flagSet(ext, first.flag.section) : new Set();
            this._tflags = new Map();
            for (const t of (this._threadsAll || [])) {
                let n = 0;
                for (const r of t.records) if (this._isFl(r)) n++;
                if (n) this._tflags.set(t.key, n);
            }
        }

        _isFl(r) { return !!(r && r.flag && this._fset && this._fset.has(String(r.flag.key))); }

        _curThread() { return (this._threadByKey && this.st.thread != null && this._threadByKey.get(this.st.thread)) || null; }

        _paintThreads() {
            const sc = this._q('[data-mp-threads]');
            const el = this._q('[data-mp-trows]');
            if (!sc || !el || !this._convoOn) return;
            const ad = A();
            const list = this._threads || [];
            if (!list.length) {
                el.style.height = '';
                el.innerHTML = '<div class="mp-emptylist">No message matches the filter.</div>';
                return;
            }
            el.style.height = (list.length * TROW_H) + 'px';
            const start = Math.max(0, Math.floor(sc.scrollTop / TROW_H) - 6);
            const end = Math.min(list.length, start + Math.ceil((sc.clientHeight || 600) / TROW_H) + 12);
            let h = '';
            for (let i = start; i < end; i++) {
                const x = list[i];
                const t = x.t;
                const last = t.last || {};
                const arrow = last.dir === 'out' ? '→ ' : last.dir === 'in' ? '← ' : '';
                const prev = last.text ? String(last.text).replace(/\s+/g, ' ').slice(0, 140)
                    : last.attachments ? '📎 attachment' : 'no text';
                const day = ad.dayOf(last) || 'no usable time';
                const fl = (this._tflags && this._tflags.get(t.key)) || 0;
                const cnt = this._hits ? `${x.hits.toLocaleString()} of ${t.count.toLocaleString()}` : t.count.toLocaleString();
                h += `<button class="mp-trow ${t.key === this.st.thread ? 'is-sel' : ''}" data-mp-act="thread" data-n="${i}" style="top:${i * TROW_H}px" title="${esc(t.people.join(', ') || t.label)}">
                    <div class="mp-trow-1"><span class="mp-trow-name">${esc(t.label)}</span><span class="mp-trow-time">${esc(day)}</span></div>
                    <div class="mp-trow-2"><span class="mp-trow-prev">${esc(arrow + prev)}</span>${fl ? `<span class="mp-trow-flag" title="You flagged ${fl} in this conversation">🚩 ${fl}</span>` : ''}<span class="mp-count" title="${this._hits ? 'Messages matching the filter, of all in this conversation' : 'Messages in this conversation'}">${esc(cnt)}</span></div>
                </button>`;
            }
            el.innerHTML = h;
        }

        _shortTime(r, day) {
            const s = r.time ? String(r.time.display || '') : '';
            if (!s) return 'no time recorded';
            return day && s.indexOf(day) === 0 ? (s.slice(day.length).replace(/^[\sT,]+/, '') || s) : s;
        }

        _paintChat(keep) {
            const el = this._q('[data-mp-chat]');
            if (!el || !this._convoOn) return;
            const ad = A();
            const t = this._curThread();
            if (!t) {
                el.innerHTML = `<div class="mp-detail-empty">${this._threads && this._threads.length ? 'Select a conversation' : 'No conversation to show'}</div>`;
                return;
            }
            const recs = t.records;
            const N = recs.length;
            let w = this._win && this._win.key === t.key ? this._win : null;
            if (!w) {
                let anchor = this.st.selId ? recs.findIndex(r => r.recordId === this.st.selId) : -1;
                if (anchor < 0 && this._hits) anchor = recs.findIndex(r => this._hits.has(r.recordId));
                w = anchor >= 0 ? { key: t.key, from: Math.max(0, anchor - WIN), to: Math.min(N, anchor + WIN + 1), anchored: true }
                    : { key: t.key, from: Math.max(0, N - 2 * WIN), to: N, anchored: false };
                this._win = w;
                keep = false;
            }
            const old = el.querySelector('[data-mp-chatscroll]');
            const oldTop = old ? old.scrollTop : 0;
            const oldFromBottom = old ? old.scrollHeight - old.scrollTop : 0;
            const notes = this._notesFor(this._listExt);
            const group = t.people.length > 1;
            const days = recs.map(r => ad.dayOf(r)).filter(Boolean);
            const range = days.length ? (days[0] === days[days.length - 1] ? days[0] : `${days[0]} – ${days[days.length - 1]}`) : 'no usable time';
            const services = Array.from(new Set(recs.map(r => r.cells.service).filter(Boolean))).slice(0, 4);
            const fl = (this._tflags && this._tflags.get(t.key)) || 0;
            const prov = (t.last && t.last.provenance) || {};
            let h = '';
            if (w.from > 0) h += `<button class="mp-btn mp-loadmore" data-mp-act="cmore" data-dir="up">Load earlier messages (${w.from.toLocaleString()} more)</button>`;
            let prevDay = null;
            for (let i = w.from; i < w.to; i++) {
                const r = recs[i];
                const dd = ad.dayOf(r) || '';
                if (dd !== prevDay) { h += `<div class="mp-dsep"><span>${esc(dd || 'no usable time')}</span></div>`; prevDay = dd; }
                const side = r.dir === 'out' ? 'is-out' : r.dir === 'in' ? 'is-in' : 'is-other';
                const f = this._isFl(r);
                const nt = notes.has(r.recordId);
                const meta = [this._shortTime(r, dd)];
                if (r.dir !== 'out' && r.dir !== 'in') meta.push(r.dir ? `direction as stored: ${r.dir}` : 'direction not recorded');
                if (r.cells.service) meta.push(r.cells.service);
                h += `<div class="mp-msg ${side} ${r.recordId === this.st.selId ? 'is-sel' : ''} ${f ? 'is-flag' : ''} ${this._hits && this._hits.has(r.recordId) ? 'is-hit' : ''}" data-mp-act="csel" data-rid="${esc(r.recordId)}">
                    <div class="mp-msg-b">
                        ${group && r.dir !== 'out' && r.person ? `<div class="mp-msg-who">${esc(r.person)}</div>` : ''}
                        ${this._msgTextHtml(r)}
                        ${r.attachments ? `<div class="mp-msg-att">📎 ${r.attachments} attachment${r.attachments === 1 ? '' : 's'}</div>` : ''}
                        <div class="mp-msg-meta" title="${esc(r.time ? r.time.basisLabel : 'The tool stored no time for this message')}">${esc(meta.join(' · '))}</div>
                    </div>
                    <div class="mp-msg-acts">
                        <button class="mp-ico" data-mp-act="cflag" data-rid="${esc(r.recordId)}" title="${f ? 'Unflag' : 'Flag'} this message (F)">${f ? '🚩' : '⚐'}</button>
                        <button class="mp-ico" data-mp-act="cnote" data-rid="${esc(r.recordId)}" title="${nt ? 'Edit your note' : 'Add a note'} (N)">${nt ? '📝' : '✎'}</button>
                        ${this._msgActsExt(r)}
                    </div>
                </div>`;
            }
            if (w.to < N) h += `<button class="mp-btn mp-loadmore" data-mp-act="cmore" data-dir="down">Load later messages (${(N - w.to).toLocaleString()} more)</button>`;
            el.innerHTML = `
                <div class="mp-chat-h">
                    <div class="mp-chat-h1"><b class="mp-grow mp-break">${esc(t.label)}</b>${prov.vendor ? this._chip(prov.vendor, prov.vendorLabel) : ''}</div>
                    <div class="mp-sub mp-break">${(group || t.people.length > 3 || (t.title && t.people.join(', ') !== t.title)) && t.people.length ? esc(t.people.join(', ')) + ' · ' : ''}${N.toLocaleString()} message${N === 1 ? '' : 's'}${services.length ? ' · ' + esc(services.join(', ')) : ''} · ${esc(range)}${fl ? ` · 🚩 ${fl} flagged` : ''}${w.to - w.from < N ? ` · showing ${(w.to - w.from).toLocaleString()}` : ''}</div>
                    ${this._chatHeadExt(t)}
                </div>
                <div class="mp-chat-scroll" data-mp-chatscroll tabindex="-1">${h}</div>`;
            const sc = el.querySelector('[data-mp-chatscroll]');
            if (!sc) return;
            if (keep === 'up') sc.scrollTop = sc.scrollHeight - oldFromBottom;
            else if (keep) sc.scrollTop = oldTop;
            else {
                const s = sc.querySelector('.mp-msg.is-sel') || (w.anchored ? sc.querySelector('.mp-msg.is-hit') : null);
                if (s && s.scrollIntoView) s.scrollIntoView({ block: 'center' });
                else sc.scrollTop = sc.scrollHeight;
            }
        }

        _cselect(rid, focusNote) {
            const t = this._curThread();
            if (!t || !rid) return;
            const i = t.records.findIndex(r => r.recordId === rid);
            if (i < 0) return;
            this.st.selId = rid;
            this.st.dockTab = 'rec';
            const w = this._win;
            let keep = true;
            if (w && (i < w.from || i >= w.to)) {
                if (i === w.from - 1) { w.from = Math.max(0, w.from - 2 * WIN); keep = 'up'; }
                else if (i === w.to) w.to = Math.min(t.count, w.to + 2 * WIN);
                else { this._win = null; keep = false; }
            }
            this._paintChat(keep);
            const s = this._q('.mp-msg.is-sel');
            if (s && s.scrollIntoView) s.scrollIntoView({ block: 'nearest' });
            this._paintDock(this._dockCards, this._dockLead);
            if (focusNote) { const ta = this._q('[data-mp-note-text]'); if (ta) ta.focus(); }
        }

        _applyFilter(keepScroll) {
            if (this.st.view === 'connections') return this._cnApply();
            if (this._isConvo()) return this._applyConvoFilter(keepScroll);
            if (this._isGallery()) return this._applyGalleryFilter(keepScroll);
            if (this._isMap()) return this._mapApply(keepScroll);
            if (this._isApps()) return this._appsApply(keepScroll);
            const ad = A();
            const q = this.st.filter.trim().toLowerCase();
            const pk = this.st.person && this.st.person.key;
            const day = this.st.day;
            const cat = this._listKind === 'appdata' ? (this.st.cat || '') : '';
            this._rows = this._all.filter(r => (!q || r.search.indexOf(q) >= 0 || this._searchExt(r, q)) && (!pk || r.personKey === pk) && (!day || ad.dayOf(r) === day)
                && (!cat || (cat === '__none__' ? !r.category : r.category === cat)));
            const cnt = this._q('[data-mp-listcount]');
            if (cnt) cnt.textContent = this._rows.length === this._all.length
                ? `${this._all.length.toLocaleString()} record${this._all.length === 1 ? '' : 's'}`
                : `${this._rows.length.toLocaleString()} of ${this._all.length.toLocaleString()}`;
            // Columns empty in every row are hidden (with a Show control).
            const hidden = this.st.showEmpty ? [] : ad.emptyColumns(this._listKind, this._all);
            this._cols = (ad.COLUMNS[this._listKind] || []).filter(c => !hidden.includes(c[0]));
            const hc = this._q('[data-mp-hiddencols]');
            if (hc) {
                const all = ad.emptyColumns(this._listKind, this._all).length;
                hc.innerHTML = all ? (this.st.showEmpty
                    ? `<button class="mp-link" data-mp-act="cols">Hide ${all} empty column${all === 1 ? '' : 's'}</button>`
                    : `${all} empty column${all === 1 ? '' : 's'} hidden <button class="mp-link" data-mp-act="cols">Show</button>`) : '';
            }
            const iconCol = this._listKind === 'app';
            this._grid = (iconCol ? ['40px'] : []).concat(this._cols.map(c => WIDTHS[this._listKind + '.' + c[0]] || WIDTHS[c[0]] || 'minmax(100px,1fr)')).concat(['48px', '64px']).join(' ');
            const th = this._q('[data-mp-thead]');
            if (th) th.innerHTML = `<div class="mp-row mp-row-h" style="grid-template-columns:${this._grid}">
                ${iconCol ? '<div class="mp-cell" title="App icon, where the extraction holds one">Icon</div>' : ''}${this._cols.map(c => `<div class="mp-cell">${esc(c[1])}</div>`).join('')}<div class="mp-cell">Source</div><div class="mp-cell" title="F flag · N note">Mark</div></div>`;
            const rowsEl = this._q('[data-mp-rows]');
            if (rowsEl) rowsEl.style.height = (this._rows.length * ROW_H) + 'px';
            if (!this._rows.length) {
                if (rowsEl) rowsEl.innerHTML = `<div class="mp-emptylist">No record in this list matches the filter.</div>`;
                if (rowsEl) rowsEl.style.height = '';
            }
            let idx = this.st.selId ? this._rows.findIndex(r => r.recordId === this.st.selId) : -1;
            if (idx < 0 && this.st.selId) this.st.selId = null;
            const sc = this._q('[data-mp-scroll]');
            if (sc && !keepScroll) sc.scrollTop = idx >= 0 ? Math.max(0, idx * ROW_H - 3 * ROW_H) : 0;
            this._paintRows();
            this._paintDetail();
        }

        _notesFor(ext) {
            if (!this._noteMap) {
                const map = new Set();
                for (const n of this.m.allNotes()) if (ext && n.noteKey === ext.noteKey) map.add(n.recordId);
                this._noteMap = map;
            }
            return this._noteMap;
        }

        _paintRows() {
            const sc = this._q('[data-mp-scroll]');
            const rowsEl = this._q('[data-mp-rows]');
            if (!sc || !rowsEl || !this._rows.length || this.st.view !== 'list') return;
            const ext = this._listExt;
            const notes = this._notesFor(ext);
            const headH = 30;
            const top = Math.max(0, sc.scrollTop - headH);
            const start = Math.max(0, Math.floor(top / ROW_H) - 10);
            const end = Math.min(this._rows.length, start + Math.ceil((sc.clientHeight || 600) / ROW_H) + 20);
            const iconCol = this._listKind === 'app';
            let h = '';
            for (let i = start; i < end; i++) {
                const r = this._rows[i];
                const fl = this.m.isFlagged(ext, r);
                const nt = notes.has(r.recordId);
                h += `<div class="mp-row ${r.recordId === this.st.selId ? 'is-sel' : ''} ${fl ? 'is-flag' : ''}" data-mp-row="${i}" style="top:${i * ROW_H}px;grid-template-columns:${this._grid}">
                    ${iconCol ? `<div class="mp-cell mp-appicon" data-mp-icon="${i}">${this._iconHtml(ext ? this.m.appIconNow(ext, r) : null)}</div>` : ''}
                    ${this._cols.map(c => { const v = r.cells[c[0]]; return `<div class="mp-cell" title="${esc(v)}">${v ? esc(v) : '<span class="mp-novalue" title="no value">—</span>'}</div>`; }).join('')}
                    <div class="mp-cell">${this._chip(r.provenance.vendor, r.provenance.vendorLabel)}</div>
                    <div class="mp-cell mp-actions">
                        <button class="mp-ico" data-mp-act="flag" data-n="${i}" title="${fl ? 'Unflag' : 'Flag'} (F)">${fl ? '🚩' : '⚐'}</button>
                        <button class="mp-ico" data-mp-act="note" data-n="${i}" title="${nt ? 'Edit your note' : 'Add a note'} (N)">${nt ? '📝' : '✎'}</button>
                    </div>
                </div>`;
            }
            rowsEl.innerHTML = h;
            if (iconCol && ext) this._fillIcons(ext, start, end);
        }

        /** Icon cell content: picture, "no icon" (with the reason), or a placeholder while reading. */
        _iconHtml(v, big) {
            if (v === undefined || v === null) return `<span class="mp-noicon" title="Reading…">…</span>`;
            if (v.url) return `<img class="${big ? 'mp-appicon-big' : ''}" src="${esc(v.url)}" alt="" title="${esc(v.note || 'App icon')}" data-mp-iconimg>`;
            return `<span class="mp-noicon" title="${esc(v.none || 'not available')}">no icon</span>`;
        }

        _fillIcons(ext, start, end) {
            const rowsEl = this._q('[data-mp-rows]');
            for (let i = start; i < end; i++) {
                const r = this._rows[i];
                if (!r || this.m.appIconNow(ext, r) !== undefined) continue;
                this.m.appIcon(ext, r).then((v) => {
                    if (this._listExt !== ext || this._rows[i] !== r) return;
                    const cell = rowsEl && rowsEl.querySelector(`[data-mp-icon="${i}"]`);
                    if (cell && cell.isConnected) { cell.innerHTML = this._iconHtml(v); this._iconErrors(cell); }
                });
            }
            this._iconErrors(rowsEl);
        }

        /** A picture the renderer cannot draw becomes "no icon" with the reason. */
        _iconErrors(scope) {
            if (!scope) return;
            scope.querySelectorAll('img[data-mp-iconimg]').forEach((img) => {
                if (img._mpErr) return;
                img._mpErr = true;
                img.addEventListener('error', () => {
                    const s = document.createElement('span');
                    s.className = 'mp-noicon';
                    s.title = 'The icon file is in the extraction but could not be drawn';
                    s.textContent = 'no icon';
                    img.replaceWith(s);
                });
            });
        }

        _sel() {
            if (!this.st.selId) return null;
            return this._rows.find(r => r.recordId === this.st.selId) || this._all.find(r => r.recordId === this.st.selId) || null;
        }

        _select(i, focusNote) {
            const r = this._rows[i];
            if (!r) return;
            this.st.selId = r.recordId;
            const sc = this._q('[data-mp-scroll]');
            if (sc) {
                const y = i * ROW_H + 30;
                if (y < sc.scrollTop + 30) sc.scrollTop = Math.max(0, y - 30 - ROW_H);
                else if (y + ROW_H > sc.scrollTop + sc.clientHeight) sc.scrollTop = y + ROW_H - sc.clientHeight + ROW_H;
            }
            this._paintRows();
            this._paintDetail();
            if (focusNote) { const t = this._q('[data-mp-note-text]'); if (t) t.focus(); }
        }

        // ─── record view + source ───────────────────────────────────────

        _paintDetail() {
            const d = this._q('[data-mp-detail]');
            if (!d) return;
            this._revoke();
            const rec = this._sel();
            const ext = this._listExt;
            if (!rec || !ext) {
                d.innerHTML = `<div class="mp-detail-empty">Select a ${this._isConvo() ? 'message' : this._isGallery() ? 'file' : this._isMap() ? 'location on the map' : 'row'} to see the record and its source</div>`;
                return;
            }
            const ad = A();
            const K = ad.KINDS[rec.kind];
            const fl = this.m.isFlagged(ext, rec);
            const note = this.m.getNote(ext, rec);
            const t = rec.time;
            const timeHtml = t ? `<div class="mp-time"><div class="mp-time-v">${esc(t.display)}</div><div class="mp-sub">${esc(t.basisLabel)}</div>
                ${t.derivedUtc ? `<details class="mp-how"><summary>UTC (worked out by VIPER)</summary><div>${esc(t.derivedUtc)}</div></details>` : ''}</div>` : '';
            const gal = !!(rec.media && this._isGallery());
            // Map: a photo, video, message or call picked on the map is shown here, on the same screen.
            const side = this._sideHtml(rec);
            const mediaHtml = gal ? this._galDetailMedia(rec) : side ? side : rec.media ? `<div class="mp-media" data-mp-media>
                <button class="mp-btn" data-mp-act="reveal-media">Show this picture</button>
                <span class="mp-sub">Pictures are shown only when you ask.</span></div>` : '';
            const prov = rec.provenance;
            const srcBtn = this.m.sourceButtonHtml(ext, rec);
            const rawKeys = Object.keys(rec.raw || {});
            d.innerHTML = `
                <div class="mp-rec">
                    ${side ? this._sideBarHtml(rec) : ''}
                    <div class="mp-rec-head">
                        <span class="mp-sub">${KIND_ICON[rec.kind]} ${esc(K.one)}</span>
                        <b class="mp-grow mp-break">${esc(rec.person || rec.cells.name || rec.cells.ssid || rec.cells.service || '')}</b>
                        <button class="mp-btn ${fl ? 'is-on' : ''}" data-mp-act="flag-sel" title="F">${fl ? '🚩 Flagged' : '⚐ Flag'}</button>
                    </div>
                    ${timeHtml}
                    ${rec.kind === 'app' ? `<div class="mp-iconrow" data-mp-iconbig>${this._iconHtml(this.m.appIconNow(ext, rec), true)}</div>` : ''}
                    ${mediaHtml}
                    ${rec.kind === 'location' ? this._locDetailExt(rec) : ''}
                    ${rec.kind === 'message' ? this._detailExt(rec) : ''}
                    ${rec.kind === 'message' && !this._isConvo() ? this._threadHtml(rec) : ''}
                    ${this._kv(rec.fields.map(f => [f[0], f[1], '', f[2]]))}
                    <div class="mp-notebox">
                        <label class="mp-sub" for="mpNoteText">Your note (N)</label>
                        <textarea id="mpNoteText" data-mp-note-text rows="3" placeholder="Write a note about this record">${esc(note ? note.text : '')}</textarea>
                        <div class="mp-noteacts"><button class="mp-btn" data-mp-act="note-save">Save note</button>
                            ${note ? `<button class="mp-link" data-mp-act="note-del">Delete note</button>` : ''}
                            <span class="mp-sub">Kept apart from the evidence. It stays with this record if the extraction is imported again.</span></div>
                    </div>
                </div>
                <div class="mp-src">
                    <div class="mp-src-h">Source</div>
                    <div class="mp-src-tool">${this._chip(prov.vendor, prov.vendorLabel)} ${esc(prov.vendorLabel)}</div>
                    ${this._kv([
                        ['Extraction', ext.label],
                        ['File', prov.sourcePath, 'path'],
                        ['Where in it', prov.locator],
                    ].concat((prov.citeValues || []).slice(0, 4).map(([l, v]) => [l ? `Value to find (${l})` : 'Value to find', v])))}
                    ${srcBtn ? `<div class="mp-srcbtn">${srcBtn} <span class="mp-sub">Open the original at this record</span></div>` : ''}
                    <details class="mp-how"><summary>Fields as stored (${rawKeys.length})</summary>
                        ${this._kv(rawKeys.map(k => [k, rec.raw[k] == null ? '' : rec.raw[k]]))}</details>
                </div>`;
            if (gal) this._fillGalDetail(d, rec);
            else if (side) this._sideFill(d, rec);
            if (rec.kind === 'app') {
                this.m.appIcon(ext, rec).then((v) => {
                    if (this._sel() !== rec) return;
                    const slot = d.querySelector('[data-mp-iconbig]');
                    if (!slot) return;
                    slot.innerHTML = this._iconHtml(v, true)
                        + `<span class="mp-sub">${esc(v && v.url ? 'Icon: ' + (v.note || 'from the extraction') : 'No icon: ' + ((v && v.none) || 'not available'))}</span>`;
                    this._iconErrors(slot);
                });
            }
        }

        _threadHtml(rec) {
            if (!rec.threadKey) return '';
            const same = this._all.filter(r => r.threadKey === rec.threadKey);
            if (same.length < 2) return '';
            const key = (r) => (r.time && r.time.ms) || 0;
            const raw = (r) => (r.time && String(r.time.raw)) || '';
            same.sort((a, b) => (key(a) - key(b)) || raw(a).localeCompare(raw(b)));
            const at = same.indexOf(rec);
            const from = Math.max(0, at - 25), to = Math.min(same.length, at + 26);
            const items = same.slice(from, to).map(r => {
                const dir = A().normDir(r.raw && (r.raw.direction || r.raw.type));
                return `<button class="mp-bubble ${dir === 'out' ? 'is-out' : 'is-in'} ${r === rec ? 'is-sel' : ''}" data-mp-act="open-rid" data-rid="${esc(r.recordId)}">
                    <span class="mp-bubble-t">${esc(r.cells.preview || '(no text)')}</span><span class="mp-bubble-w">${esc(r.cells.when)}</span></button>`;
            }).join('');
            return `<details class="mp-thread" open><summary>Conversation · ${same.length} message${same.length === 1 ? '' : 's'}${same.length > to - from ? ` (showing ${to - from} around this one)` : ''}</summary>
                <div class="mp-bubbles">${items}</div>
                <button class="mp-link" data-mp-act="to-convo">Open this conversation full size</button></details>`;
        }

        async _revealMedia() {
            const rec = this._sel();
            const slot = this._q('[data-mp-media]');
            if (!rec || !slot) return;
            slot.innerHTML = '<span class="mp-sub">Reading…</span>';
            let r;
            try { r = await this.m.mediaPreview(this._listExt, rec); } catch (e) { r = { note: 'Could not read the picture: ' + (e.message || e) }; }
            if (!slot.isConnected || this._sel() !== rec) { if (r && r.revoke) URL.revokeObjectURL(r.url); return; }
            if (r && r.url) {
                if (r.revoke) this._blob = r.url;
                slot.innerHTML = `<img src="${esc(r.url)}" alt="${esc(rec.cells.name)}" class="mp-media-img">`;
            } else slot.innerHTML = `<span class="mp-sub">${esc((r && r.note) || 'No preview.')}</span>`;
        }

        _revoke() { if (this._blob) { try { URL.revokeObjectURL(this._blob); } catch (_) {} this._blob = null; } }

        // ─── flagged / notes / search ───────────────────────────────────

        async _paintFlagged(main, tok) {
            const ad = A();
            const exts = this.m.extractions();
            main.innerHTML = `<div class="mp-pane"><h2>🚩 Flagged</h2>
                <p class="mp-sub">Records you flagged. Each tool keeps its flags with its own import; Push sends them to the Evidence tab as a bundle.</p>
                <div data-mp-fl>Reading…</div></div>`;
            this._paintDock([], 'Flags are set by you. The software sets none.');
            this._refs = [];
            const out = [];
            for (const ext of exts) {
                const n = this.m.flagCount(ext);
                if (!n) continue;
                const f = await this.m.flaggedFor(ext);
                if (tok !== this._paintTok) return;
                const rows = f.found.map(r => {
                    const i = this._refs.push({ ext, rec: r }) - 1;
                    return `<div class="mp-frow">${KIND_ICON[r.kind]} <span class="mp-sub">${esc(ad.KINDS[r.kind].one)}</span>
                        <span class="mp-grow mp-break">${esc(this._summary(r))}</span>${this._chip(r.provenance.vendor, r.provenance.vendorLabel)}
                        <button class="mp-btn" data-mp-act="ref-open" data-n="${i}">Open</button>
                        <button class="mp-link" data-mp-act="ref-unflag" data-n="${i}">Unflag</button></div>`;
                }).join('');
                const orph = f.orphans.map(o => `<div class="mp-frow mp-orphan">Kept: a flag on ${esc(ad.KINDS[o.kind].one)} <span class="mp-mono">${esc(o.key)}</span> — ${esc(o.why)}.</div>`).join('');
                const other = f.otherSections.map(o => `<div class="mp-frow mp-sub">${o.count} flagged in “${esc(o.section)}” — listed in the classic view.</div>`).join('');
                out.push(`<div class="mp-card"><div class="mp-card-h">${this._chip(ext.vendor, ext.vendorLabel)} ${esc(ext.label)} · ${n} flagged
                    <span class="mp-grow"></span><button class="mp-btn" data-mp-act="push-ext" data-ext="${esc(ext.id)}">Push to Evidence</button></div>${rows}${orph}${other}</div>`);
            }
            const fc = typeof this.m.flaggedContacts === 'function' ? this.m.flaggedContacts() : [];
            if (fc.length) {
                const rows = fc.map(c => `<div class="mp-frow">🕸️ <span class="mp-sub">contact</span>
                    <span class="mp-grow mp-break">${esc(c.label || c.key.replace(/^(tel|id):/, ''))}${c.tag ? ' · ' + esc(c.tag) : ''}${c.comment ? ' — ' + esc(c.comment) : ''}</span>${this._chip(c.ext.vendor, c.ext.vendorLabel)}
                    <button class="mp-btn" data-mp-act="cx-open" data-ext="${esc(c.ext.id)}" data-k="${esc(c.key)}">Open</button>
                    <button class="mp-link" data-mp-act="cx-unflag" data-ext="${esc(c.ext.id)}" data-k="${esc(c.key)}">Unflag</button></div>`).join('');
                out.push(`<div class="mp-card"><div class="mp-card-h">🕸️ Contacts you flagged in Connections · ${fc.length}</div>
                    <div class="mp-sub">Kept in VIPER's investigator layer for this case. Push to Evidence sends record flags only.</div>${rows}</div>`);
            }
            const slot = main.querySelector('[data-mp-fl]');
            if (slot) slot.innerHTML = out.join('') || '<div class="mp-sub">Nothing is flagged yet. Select a record and press F.</div>';
        }

        _summary(r) {
            const cols = A().COLUMNS[r.kind] || [];
            return cols.map(c => r.cells[c[0]]).filter(Boolean).join(' · ');
        }

        _paintNotes(main) {
            const ad = A();
            const notes = this.m.allNotes();
            this._refs = notes;
            main.innerHTML = `<div class="mp-pane"><h2>📝 Notes</h2>
                <p class="mp-sub">Your notes. They are kept apart from the evidence and stay with a record when its extraction is imported again.</p>
                ${notes.length ? notes.map((n, i) => `
                    <div class="mp-card">
                        <div class="mp-card-h">${n.ext ? this._chip(n.ext.vendor, n.ext.vendorLabel) + ' ' + esc(n.ext.label) : `<span class="mp-sub">Kept: ${esc(n.extractionLabel || 'extraction')} is not loaded in this case</span>`}
                            · ${KIND_ICON[n.kind] || ''} ${esc((ad.KINDS[n.kind] || {}).one || n.kind || '')}<span class="mp-grow"></span>
                            ${n.ext ? `<button class="mp-btn" data-mp-act="note-open" data-n="${i}">Open</button>` : ''}</div>
                        <div class="mp-sub mp-break">${esc(n.summary || n.recordId)}</div>
                        <div class="mp-notetext">${esc(n.text)}</div>
                        <div class="mp-sub">${esc(n.provenance && n.provenance.locator || '')}${n.updatedAt ? ' · written ' + esc(ad.fmtUtc(Date.parse(n.updatedAt))) : ''}</div>
                    </div>`).join('') : '<div class="mp-sub">No notes yet. Select a record and press N.</div>'}
            </div>`;
            this._paintDock([], 'Notes are yours and never change the evidence.');
        }

        async _paintSearch(main, ext, tok) {
            const ad = A();
            const q = this.st.q.trim().toLowerCase();
            main.innerHTML = `<div class="mp-pane"><h2>Search: “${esc(this.st.q)}”</h2>
                <p class="mp-sub">Looks in the text of every list parsed for ${esc(ext.label)}.</p><div data-mp-sr>Searching…</div></div>`;
            this._paintDock([], 'Search shows matches. It does not rank or judge them.');
            this._refs = [];
            const parts = [];
            let total = 0;
            for (const k of ad.KIND_ORDER) {
                if (ad.coverage(ext, k).state === 'not-parsed') continue;
                const res = await this.m.loadRecords(ext, k);
                if (tok !== this._paintTok) return;
                const hits = (res.records || []).filter(r => r.search.indexOf(q) >= 0);
                if (!hits.length) continue;
                total += hits.length;
                const rows = hits.slice(0, 25).map(r => {
                    const i = this._refs.push({ ext, rec: r }) - 1;
                    return `<div class="mp-frow"><span class="mp-grow mp-break">${esc(this._summary(r))}</span>${this._chip(r.provenance.vendor, r.provenance.vendorLabel)}
                        <button class="mp-btn" data-mp-act="ref-open" data-n="${i}" data-q="1">Open</button></div>`;
                }).join('');
                parts.push(`<div class="mp-card"><div class="mp-card-h">${KIND_ICON[k]} ${esc(ad.KINDS[k].label)} · ${hits.length.toLocaleString()}<span class="mp-grow"></span>
                    <button class="mp-link" data-mp-act="search-all" data-kind="${k}">Show all ${hits.length.toLocaleString()} in ${esc(ad.KINDS[k].label)}</button></div>${rows}</div>`);
            }
            const slot = main.querySelector('[data-mp-sr]');
            if (slot) slot.innerHTML = parts.join('') || `<div class="mp-sub">0 records matched in the lists parsed for this extraction.</div>`;
            void total;
        }

        async openRecord(ext, kind, recordId, filter) {
            this.st.extId = ext.id;
            this.st.view = 'list';
            this.st.kind = kind;
            this.st.filter = filter || '';
            this.st.person = null; this.st.day = null; this.st.showEmpty = false;
            this.st.selId = recordId;
            this._saveState();
            this.refresh('open');
        }

        _openKind(kind) {
            this.st.view = 'list';
            this.st.kind = kind;
            this.st.filter = ''; this.st.person = null; this.st.day = null; this.st.selId = null; this.st.showEmpty = false; this.st.cat = '';
            this._saveState();
            this._paintNav();
            this._paintMain();
        }

        // ─── classic view + old tabs ────────────────────────────────────

        _classic(on) {
            const ext = this._ext();
            const body = this._q('[data-mp-body]');
            const wrap = this._q('[data-mp-classic]');
            if (!body || !wrap) return;
            if (on && ext) {
                const m = this.m.engine(ext.engine);
                if (!m) return;
                this.st.classic = true;
                body.hidden = true;
                wrap.hidden = false;
                wrap.querySelectorAll('[data-mp-host]').forEach(h => { h.hidden = h.getAttribute('data-mp-host') !== ext.engine; });
                const lab = this._q('[data-mp-classic-label]');
                if (lab) lab.textContent = `${ext.engine === 'cellebrite' ? 'Phone Extractions (Cellebrite / GrayKey)' : 'DataPilot'} — the original screens for ${ext.label}`;
                try { if (typeof m.setActiveImport === 'function') m.setActiveImport(ext.engineImportId); } catch (_) {}
                this._fit();
            } else {
                this.st.classic = false;
                body.hidden = false;
                wrap.hidden = true;
                this._fit();
                this.refresh('classic-off');
            }
        }

        // ─── events ─────────────────────────────────────────────────────

        async _onClick(e) {
            const b = e.target.closest && e.target.closest('[data-mp-act],[data-mp-row]');
            if (!b || !this.root.contains(b)) return;
            const act = b.getAttribute('data-mp-act');
            const n = Number(b.getAttribute('data-n'));
            const ext = this._ext();
            if (!act && b.hasAttribute('data-mp-row')) return this._select(Number(b.getAttribute('data-mp-row')));
            switch (act) {
                case 'add': return this.openAdd();
                case 'view': {
                    const v = b.getAttribute('data-view');
                    this.st.view = v; this.st.selId = null; this._saveState();
                    this._paintNav(); return this._paintMain();
                }
                case 'kind': return this._openKind(b.getAttribute('data-kind'));
                case 'push': case 'push-ext': {
                    const x = act === 'push' ? ext : this.m.extraction(b.getAttribute('data-ext'));
                    if (!x) return;
                    b.disabled = true;
                    try {
                        // Translation on → options dialog (null = cancelled); off → original only.
                        const extra = typeof this._pushExt === 'function' ? await this._pushExt(x) : {};
                        if (extra === null) return;
                        const r = await this.m.pushFlagged(x, extra);
                        if (r && r.success === false && r.error && typeof root.viperToast === 'function') root.viperToast(r.error, 'error');
                    } finally { b.disabled = false; this.refresh('local'); }
                    return;
                }
                case 'classic': return this._classic(true);
                case 'classic-off': return this._classic(false);
                case 'legacy': {
                    const ok = typeof root.viperConfirm === 'function'
                        ? await root.viperConfirm('Show the old Phone Extractions and DataPilot tabs instead of Mobile Parser? You can switch back in Settings → Mobile Parser.')
                        : true;
                    if (!ok) return;
                    try { localStorage.setItem(LEGACY_KEY, '1'); } catch (_) {}
                    if (typeof this.m.opts.onLegacyChange === 'function') this.m.opts.onLegacyChange(true);
                    return;
                }
                case 'cand': {
                    const c = (this._cands || [])[n];
                    if (c) return this._run(() => this.m.importCandidate(c));
                    return;
                }
                case 'copy': {
                    const v = b.getAttribute('data-v') || '';
                    try { await navigator.clipboard.writeText(v); if (typeof root.viperToast === 'function') root.viperToast('Path copied', 'success'); } catch (_) {}
                    return;
                }
                case 'reveal': {
                    const api = root.electronAPI;
                    if (api && api.showItemInFolder) { try { await api.showItemInFolder(b.getAttribute('data-v')); } catch (_) {} }
                    return;
                }
                case 'day': {
                    const day = b.getAttribute('data-day');
                    const counts = (this._dayCounts && this._dayCounts.get(day)) || {};
                    const kind = A().TIMED_KINDS.filter(k => counts[k]).sort((a, c) => counts[c] - counts[a])[0] || 'message';
                    this._openKind(kind);
                    this.st.day = day;
                    this._paintMain();
                    return;
                }
                case 'ins': {
                    const a = this._insActions[n];
                    if (!a) return;
                    if (a.type && a.type.indexOf('cx-') === 0) return this._onInsExt(a);
                    if (a.type && a.type.indexOf('geo-') === 0) return this._onInsGeo(a);
                    if (a.type === 'person') { this.st.person = { key: a.personKey, label: (this._all.find(r => r.personKey === a.personKey) || {}).person || '' }; }
                    else { this.st.person = null; this.st.day = null; this.st.filter = ''; }
                    this.st.selId = null;
                    return this._paintMain();
                }
                case 'clear-person': this.st.person = null; return this._paintMain();
                case 'clear-day': this.st.day = null; return this._paintMain();
                case 'cols': this.st.showEmpty = !this.st.showEmpty; return this._applyFilter(true);
                case 'flag': {
                    const r = this._rows[n];
                    if (r) { this.st.selId = r.recordId; this.m.toggleFlag(this._listExt, r); }
                    return;
                }
                case 'note': return this._select(n, true);
                case 'flag-sel': { const r = this._sel(); if (r) this.m.toggleFlag(this._listExt, r); return; }
                case 'note-save': case 'note-del': {
                    const r = this._sel();
                    const t = this._q('[data-mp-note-text]');
                    if (!r) return;
                    this.m.setNote(this._listExt, r, act === 'note-del' ? '' : (t ? t.value : ''));
                    if (typeof root.viperToast === 'function') root.viperToast(act === 'note-del' ? 'Note deleted' : 'Note saved', 'success');
                    return;
                }
                case 'reveal-media': return this._revealMedia();
                case 'open-rid': {
                    const rid = b.getAttribute('data-rid');
                    let i = this._rows.findIndex(r => r.recordId === rid);
                    if (i < 0) { this.st.filter = ''; this.st.person = null; this.st.day = null; this.st.selId = rid; return this._paintMain(); }
                    return this._select(i);
                }
                case 'ref-open': {
                    const ref = this._refs[n];
                    if (ref) return this.openRecord(ref.ext, ref.rec.kind, ref.rec.recordId, b.getAttribute('data-q') ? this.st.q : '');
                    return;
                }
                case 'ref-unflag': { const ref = this._refs[n]; if (ref) this.m.toggleFlag(ref.ext, ref.rec); return; }
                case 'note-open': {
                    const nt = this._refs[n];
                    if (!nt || !nt.ext) return;
                    const res = await this.m.loadRecords(nt.ext, nt.kind);
                    if (!(res.records || []).some(r => r.recordId === nt.recordId)) {
                        if (typeof root.viperToast === 'function') root.viperToast('This record is not in the current import. The note is kept.', 'info');
                        return;
                    }
                    return this.openRecord(nt.ext, nt.kind, nt.recordId, '');
                }
                case 'search-all': {
                    const q = this.st.q;
                    this._openKind(b.getAttribute('data-kind'));
                    this.st.filter = q;
                    return this._paintMain();
                }
                case 'msgmode': case 'to-convo': {
                    const mode = act === 'to-convo' ? 'convo' : (b.getAttribute('data-mode') === 'list' ? 'list' : 'convo');
                    try { localStorage.setItem(MSG_MODE_KEY, mode); } catch (_) {}
                    this._win = null;
                    if (mode === 'convo' && this.st.selId) this.st.dockTab = 'rec';
                    return this._paintMain();
                }
                case 'thread': {
                    const x = (this._threads || [])[n];
                    if (!x) return;
                    this.st.thread = x.t.key; this.st.selId = null; this._win = null;
                    this._paintThreads(); this._paintChat();
                    return this._paintDock(this._dockCards, this._dockLead);
                }
                case 'csel': return this._cselect(b.getAttribute('data-rid'));
                case 'cnote': return this._cselect(b.getAttribute('data-rid'), true);
                case 'cflag': {
                    const r = this._byRid && this._byRid.get(b.getAttribute('data-rid'));
                    if (!r) return;
                    this.st.selId = r.recordId; this.st.dockTab = 'rec';
                    this.m.toggleFlag(this._listExt, r);
                    return;
                }
                case 'cmore': {
                    const t = this._curThread();
                    const w = this._win;
                    if (!t || !w) return;
                    if (b.getAttribute('data-dir') === 'up') { w.from = Math.max(0, w.from - 2 * WIN); return this._paintChat('up'); }
                    w.to = Math.min(t.count, w.to + 2 * WIN);
                    return this._paintChat(true);
                }
                case 'dtab':
                    this.st.dockTab = b.getAttribute('data-tab') === 'ins' ? 'ins' : 'rec';
                    return this._paintDock(this._dockCards, this._dockLead);
                case 'dock':
                    try {
                        if (b.getAttribute('data-open') === '0') localStorage.setItem(DOCK_KEY, 'closed');
                        else localStorage.removeItem(DOCK_KEY);
                    } catch (_) {}
                    return this._paintDock(this._dockCards, this._dockLead);
                default: return this._onClickExt(act, b, e);
            }
        }

        _onInput(e) {
            const t = e.target;
            if (t.matches && t.matches('[data-mp-filter]')) {
                this.st.filter = t.value;
                clearTimeout(this._fTimer);
                this._fTimer = setTimeout(() => this._applyFilter(), 120);
            }
        }

        _onChange(e) {
            const t = e.target;
            if (t.matches && t.matches('[data-mp-ext]')) this._selectExt(t.value);
            else if (t.matches && t.matches('[data-mp-cat]')) { this.st.cat = t.value; this.st.selId = null; this._applyFilter(); }
            else if (t.matches) this._onChangeExt(e);
        }

        _onFieldKey(e) {
            const t = e.target;
            if (!t.matches) return;
            if (t.matches('[data-mp-search]')) {
                if (e.key === 'Enter') {
                    const q = t.value.trim();
                    if (!q) return;
                    this.st.q = q; this.st.view = 'search';
                    this._paintNav(); this._paintMain();
                } else if (e.key === 'Escape') { t.value = ''; t.blur(); }
            } else if (t.matches('[data-mp-filter]') && e.key === 'Escape') {
                t.value = ''; this.st.filter = ''; this._applyFilter(); t.blur();
            } else if (t.matches('[data-mp-note-text]') && e.key === 'Escape') {
                t.blur();
            }
        }

        _onKey(e) {
            if (!this._alive()) return;
            if (this._modal && e.key === 'Escape') { this._closeModal(); return; }
            if (this.st.classic || this.root.offsetParent === null) return;
            if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
            const t = e.target;
            if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || ''))) return;
            if (document.querySelector('.modal.active, #manageTabsModal, #exportCaseModal, .sv-overlay, [role="dialog"]:not([data-mp-modal] *)')) return;
            if (this._viewer) { this._onKeyGallery(e); return; }
            if (e.key === '/') {
                const s = this._q('[data-mp-search]');
                if (s && !s.disabled) { e.preventDefault(); s.focus(); s.select(); }
                return;
            }
            if (this.st.view === 'list' && this._isGallery()) { this._onKeyGallery(e); return; }
            if (this.st.view === 'connections') { this._onKeyConnections(e); return; }
            if (this.st.view === 'list' && this._isMap()) { this._onKeyMap(e); return; }
            if (this.st.view === 'list' && this._isApps()) { this._onKeyApps(e); return; }
            if (this.st.view === 'list' && this._isConvo()) {
                const t = this._curThread();
                if (!t || !this._convoOn) return;
                const recs = t.records;
                const i = this.st.selId ? recs.findIndex(r => r.recordId === this.st.selId) : -1;
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    const next = i < 0 ? recs.length - 1 : e.key === 'ArrowDown' ? Math.min(recs.length - 1, i + 1) : Math.max(0, i - 1);
                    return this._cselect(recs[next].recordId);
                }
                if (i < 0) return;
                if (e.key === 'f' || e.key === 'F') { e.preventDefault(); this.m.toggleFlag(this._listExt, recs[i]); return; }
                if (e.key === 'n' || e.key === 'N') { e.preventDefault(); return this._cselect(recs[i].recordId, true); }
                if (e.key === 'Escape') { this.st.selId = null; this._paintChat(true); this._paintDock(this._dockCards, this._dockLead); }
                return;
            }
            if (this.st.view !== 'list' || !this._rows.length) return;
            const i = this.st.selId ? this._rows.findIndex(r => r.recordId === this.st.selId) : -1;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const next = e.key === 'ArrowDown' ? Math.min(this._rows.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
                return this._select(next);
            }
            if (i < 0) return;
            if (e.key === 'f' || e.key === 'F') { e.preventDefault(); this.m.toggleFlag(this._listExt, this._rows[i]); return; }
            if (e.key === 'n' || e.key === 'N') { e.preventDefault(); const ta = this._q('[data-mp-note-text]'); if (ta) ta.focus(); return; }
            if (e.key === 'Escape') { this.st.selId = null; this._paintRows(); this._paintDetail(); }
        }
    }

    MobileParserUI.LEGACY_KEY = LEGACY_KEY;
    MobileParserUI.MSG_MODE_KEY = MSG_MODE_KEY;
    MobileParserUI.DOCK_KEY = DOCK_KEY;
    root.MobileParserUI = MobileParserUI;
    if (typeof module === 'object' && module && module.exports) module.exports = MobileParserUI;
}(typeof window !== 'undefined' ? window : globalThis));
