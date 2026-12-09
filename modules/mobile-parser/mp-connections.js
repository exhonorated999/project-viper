/**
 * Mobile Parser — Connections over time (mixin for MobileParserUI)
 * ─────────────────────────────────────────────────────────────────────────
 * A hub graph: the phone in the middle, one node per number or address it
 * called or messaged. Line thickness = how many records; line colour = the
 * channel (calls, SMS / MMS, chat apps); a solid node is a saved contact, a
 * dashed ring is not in the contacts, a dotted ring means contacts were not
 * parsed. A play bar under the graph shows the connections as of any day.
 * The same rows are in a sortable table; selecting one shows its counts,
 * weekly activity and latest records in the dock.
 *
 * Rules: counts only, never a score or a verdict; dates are UTC days;
 * records with no usable time are said and never placed; pins, tags,
 * comments and contact flags are the investigator's, kept apart from the
 * evidence; dragging a node moves the drawing only.
 */
(function (root) {
    'use strict';
    const UI = root.MobileParserUI;
    if (!UI) return;
    const A = () => root.MobileParserAdapters;

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const cssEsc = (s) => (root.CSS && typeof root.CSS.escape === 'function') ? root.CSS.escape(String(s)) : String(s).replace(/["\\]/g, '\\$&');

    const PREF_KEY = 'viperMobileParserConnections';   // { mode, minVol, savedOnly, multi, win, speed, untimed }
    const MAX_DRAWN = 150;      // nodes drawn in the graph (the table lists all)
    const LABELS_SHOWN = 24;    // node labels always written; the rest on hover
    const TABLE_PAGE = 300;
    const DAY = 86400000;
    const WINDOWS = [[0, 'Everything up to the date'], [7, 'Trailing 7 days'], [30, 'Trailing 30 days'], [90, 'Trailing 90 days'], [365, 'Trailing 365 days']];
    const SPEEDS = [0.5, 1, 2, 4];
    const MODES = [['graph', '🕸️ Graph'], ['table', '☰ Table'], ['both', '◫ Both']];
    const CH_ICON = { calls: '📞', sms_mms: '💬', chat: '🗨️' };
    const HUB_R = 24;

    const prevClick = UI.prototype._onClickExt;
    const prevChange = UI.prototype._onChangeExt;

    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
    const dayOf = (ms) => (ms == null ? '' : A().fmtUtc(ms).slice(0, 10));
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const short = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

    Object.assign(UI.prototype, {

        // ─── preferences ────────────────────────────────────────────────

        _cnPrefs() {
            if (!this._cnp) {
                let s = {};
                try { s = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (_) { s = {}; }
                this._cnp = {
                    mode: MODES.some(m => m[0] === s.mode) ? s.mode : 'graph',
                    minVol: clamp(Math.floor(Number(s.minVol)) || 1, 1, 99999),
                    savedOnly: s.savedOnly === true,
                    multi: s.multi === true,
                    win: WINDOWS.some(w => w[0] === s.win) ? s.win : 0,
                    speed: SPEEDS.includes(s.speed) ? s.speed : 1,
                    untimed: s.untimed === true,
                };
            }
            return this._cnp;
        },
        _cnSave() { try { localStorage.setItem(PREF_KEY, JSON.stringify(this._cnPrefs())); } catch (_) {} },

        // ─── paint ──────────────────────────────────────────────────────

        async _paintConnections(main, ext, tok) {
            const ad = A();
            const p = this._cnPrefs();
            main.innerHTML = `
                <div class="mp-listwrap mp-cn">
                    <div class="mp-listhead">
                        <h2>🕸️ Connections over time</h2>
                        <span class="mp-sub" data-mp-cnhead>Loading…</span>
                        <span class="mp-seg" title="How connections are shown">${MODES.map(m => `<button class="${p.mode === m[0] ? 'is-on' : ''}" data-mp-act="cx-mode" data-mode="${m[0]}">${m[1]}</button>`).join('')}</span>
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter by name or number" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                    </div>
                    <div class="mp-cntools" data-mp-cntools></div>
                    <div class="mp-cnbody" data-mp-cnbody data-mode="${p.mode}">
                        <div class="mp-cngraph" data-mp-cngraph>
                            <svg class="mp-cnsvg" data-mp-cnsvg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Connections graph"></svg>
                            <div class="mp-cnzoom">
                                <button class="mp-ico" data-mp-act="cx-zoom" data-z="in" title="Zoom in (+)">+</button>
                                <button class="mp-ico" data-mp-act="cx-zoom" data-z="out" title="Zoom out (−)">−</button>
                                <button class="mp-ico" data-mp-act="cx-zoom" data-z="fit" title="Fit (0) — also puts dragged nodes back">⤢</button>
                            </div>
                            <div class="mp-cnnote" data-mp-cnnote></div>
                        </div>
                        <div class="mp-cntable" data-mp-cntable></div>
                    </div>
                    <div class="mp-cnlegend" data-mp-cnlegend></div>
                    <div class="mp-cnplay" data-mp-cnplay></div>
                </div>`;
            this._cn = null;
            this._listExt = ext;
            this._listKind = null;
            this._all = []; this._rows = [];
            this._paintDock([], 'Reading…');
            const got = {};
            const notes = [];
            for (const k of ['call', 'message', 'contact']) {
                const res = await this.m.loadRecords(ext, k);
                if (tok !== this._paintTok) return;
                const label = ad.KINDS[k].label;
                if (res.state === 'imported' || res.state === 'zero') { got[k] = res.records || []; continue; }
                if (res.state === 'not-parsed') {
                    notes.push({ id: 'np-' + k, title: `${label}: not parsed`, action: null,
                        text: k === 'contact' ? 'Contacts were not parsed for this extraction, so whether a number is saved is unknown (dotted ring).'
                            : `The importer did not parse ${label} for this extraction, so none are drawn. That is not the same as none on the phone.`,
                        how: 'Coverage of the extraction as recorded by its importer.' });
                } else {
                    notes.push({ id: 'err-' + k, title: `${label}: could not be read`, action: null,
                        text: res.error || 'The list could not be read.', how: 'The importer returned an error for this list.' });
                }
            }
            const model = ad.connectionsModel({ call: got.call, message: got.message, contact: got.contact });
            const keep = (this._cnKeep && this._cnKeep.get(ext.id)) || {};
            const bins = model.hist.bins.length;
            this._cn = {
                ext, model, notes, main,
                idx: keep.idx != null && keep.idx >= 0 && keep.idx < bins - 1 ? keep.idx : null,
                sel: keep.sel && model.byKey.has(keep.sel) ? keep.sel : null,
                drag: keep.drag instanceof Map ? keep.drag : new Map(),
                view: keep.view || null,
                sort: keep.sort || { k: 'total', dir: -1 },
                limit: TABLE_PAGE, dockTab: 'contact', timer: null, layoutSig: '', pos: new Map(), outer: 150,
            };
            if (!model.nodes.length) {
                main.querySelector('[data-mp-cnhead]').textContent = '0 identifiers';
                main.querySelector('[data-mp-cnbody]').innerHTML = `<div class="mp-emptylist">No calls or messages with a number or address were imported for this extraction, so there is nothing to connect.
                    ${model.noId ? `<br>${plural(model.noId, 'record has', 'records have')} no number or address.` : ''}
                    <br><button class="mp-btn" data-mp-act="view" data-view="overview">Open Overview</button></div>`;
                this._paintDock(notes, 'Connections are drawn from calls and messages.');
                return;
            }
            this._cnWire(main);
            this._cnApply(true);
        },

        _cnWire(main) {
            const svg = main.querySelector('[data-mp-cnsvg]');
            const play = main.querySelector('[data-mp-cnplay]');
            const c = this._cn;
            let raf = 0;
            const paint = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; if (this._cn === c) this._cnPaintGraph(); }); };
            if (svg) {
                svg.addEventListener('pointerdown', (e) => {
                    if (e.button !== 0) return;
                    const g = e.target.closest && e.target.closest('[data-mp-cnk]');
                    const key = g ? g.getAttribute('data-mp-cnk') : null;
                    const v = this._cnView();
                    const pos = key ? this._cnPos(key) : null;
                    c.ptr = { id: e.pointerId, x: e.clientX, y: e.clientY, key, moved: false, start: key ? { x: pos.x, y: pos.y } : { tx: v.tx, ty: v.ty } };
                    try { svg.setPointerCapture(e.pointerId); } catch (_) {}
                });
                svg.addEventListener('pointermove', (e) => {
                    const pt = c.ptr;
                    if (!pt || pt.id !== e.pointerId) return;
                    const dx = e.clientX - pt.x, dy = e.clientY - pt.y;
                    if (!pt.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
                    pt.moved = true;
                    const v = this._cnView();
                    if (pt.key) c.drag.set(pt.key, { x: pt.start.x + dx / v.k, y: pt.start.y + dy / v.k });
                    else c.view = { k: v.k, tx: pt.start.tx + dx, ty: pt.start.ty + dy };
                    paint();
                });
                const up = (e) => {
                    const pt = c.ptr;
                    if (!pt || pt.id !== e.pointerId) return;
                    c.ptr = null;
                    if (!pt.moved && e.type === 'pointerup') this._cnSelect(pt.key || null, !pt.key);
                };
                svg.addEventListener('pointerup', up);
                svg.addEventListener('pointercancel', up);
                svg.addEventListener('wheel', (e) => {
                    e.preventDefault();
                    const r = svg.getBoundingClientRect();
                    this._cnZoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
                }, { passive: false });
                if (typeof ResizeObserver === 'function') {
                    const ro = new ResizeObserver(() => {
                        if (!svg.isConnected || this._cn !== c) { try { ro.disconnect(); } catch (_) {} return; }
                        paint();
                    });
                    ro.observe(svg);
                }
            }
            if (play) {
                const at = (e) => {
                    const h = play.querySelector('[data-mp-cnhist]');
                    const bins = c.model.hist.bins.length;
                    if (!h || !bins) return;
                    const r = h.getBoundingClientRect();
                    const i = clamp(Math.floor((e.clientX - r.left) / Math.max(1, r.width) * bins), 0, bins - 1);
                    const idx = i >= bins - 1 ? null : i;
                    if (idx !== c.idx) { c.idx = idx; this._cnApply(false); }
                };
                play.addEventListener('pointerdown', (e) => {
                    if (e.button !== 0 || !(e.target.closest && e.target.closest('[data-mp-cnhist]'))) return;
                    this._cnPause();
                    c.scrub = e.pointerId;
                    try { e.target.closest('[data-mp-cnhist]').setPointerCapture(e.pointerId); } catch (_) {}
                    at(e);
                });
                play.addEventListener('pointermove', (e) => { if (c.scrub === e.pointerId) at(e); });
                const stop = (e) => { if (c.scrub === e.pointerId) c.scrub = null; };
                play.addEventListener('pointerup', stop);
                play.addEventListener('pointercancel', stop);
            }
        },

        _cnStop() {
            const c = this._cn;
            if (!c) return;
            this._cnPause();
            this._cnKeep = this._cnKeep || new Map();
            this._cnKeep.set(c.ext.id, { idx: c.idx, sel: c.sel, view: c.view, drag: c.drag, sort: c.sort });
            this._cn = null;
        },

        _cnLocal() { this._cnApply(false); },

        _cnAsOf() {
            const c = this._cn;
            const h = c && c.model.hist;
            if (!c || c.idx == null || !h || !h.bins.length) return null;
            return h.start + (c.idx + 1) * h.bin * DAY - 1;
        },

        /** Recompute counts for the as-of date and filters; repaint. full=false skips the tool row and legend. */
        _cnApply(full) {
            const c = this._cn;
            if (!c || !c.main.isConnected) return;
            if (full === undefined) full = true;
            const ad = A();
            const p = this._cnPrefs();
            c.asOf = this._cnAsOf();
            c.untimedOn = p.untimed || !c.model.timed;
            const at = ad.connectionsAt(c.model, { asOf: c.asOf, windowDays: p.win, includeUntimed: c.untimedOn });
            const anns = this.m.contactAnns(c.ext);
            const pinned = new Set(Object.keys(anns).filter(k => anns[k] && anns[k].pinned));
            const keepIn = new Set(pinned);
            if (c.sel) keepIn.add(c.sel);
            const filt = ad.connectionsFilter(at.rows, { minVolume: p.minVol, savedOnly: p.savedOnly, multi: p.multi, q: this.st.filter, pinned: keepIn });
            const drawn = filt.visible.slice(0, MAX_DRAWN);
            for (const r of filt.visible.slice(MAX_DRAWN)) if (keepIn.has(r.n.key)) drawn.push(r);
            Object.assign(c, { at, anns, pinned, filt, drawn, notDrawn: filt.visible.length - drawn.length, rowByKey: new Map(at.rows.map(r => [r.n.key, r])) });
            const sig = drawn.map(r => r.n.key).join('\u0001');
            if (sig !== c.layoutSig) { c.layoutSig = sig; this._cnLayout(drawn); }
            this._cnPaintHead();
            if (full) { this._cnPaintTools(); this._cnPaintLegend(); }
            this._cnPaintGraph();
            this._cnPaintTable();
            this._cnPaintPlay(full);
            this._cnPaintSide();
        },

        _cnPaintHead() {
            const c = this._cn;
            const el = c.main.querySelector('[data-mp-cnhead]');
            if (!el) return;
            const n = c.model.nodes.length, v = c.filt.visible.length;
            el.textContent = v === n ? plural(n, 'identifier', 'identifiers') : `${v.toLocaleString()} of ${plural(n, 'identifier', 'identifiers')}`;
        },

        _cnPaintTools() {
            const c = this._cn;
            const el = c.main.querySelector('[data-mp-cntools]');
            if (!el) return;
            const p = this._cnPrefs();
            const cp = c.model.contactsParsed;
            el.innerHTML = `
                <label class="mp-glabel" title="Hide identifiers with fewer records than this over the whole extraction">Min records
                    <input type="number" class="mp-cnnum" min="1" step="1" value="${p.minVol}" data-mp-cxmin></label>
                <label class="mp-glabel" title="${cp ? 'Only identifiers that match a saved contact' : 'Contacts were not parsed for this extraction'}">
                    <input type="checkbox" data-mp-cxsaved ${p.savedOnly && cp ? 'checked' : ''} ${cp ? '' : 'disabled'}> Saved contacts only</label>
                <label class="mp-glabel" title="Only identifiers reached on two or more channels (calls, SMS / MMS, chat apps)">
                    <input type="checkbox" data-mp-cxmulti ${p.multi ? 'checked' : ''}> 2+ channels</label>
                <span class="mp-sub mp-grow">Filters hide; they never remove data. Pinned contacts always show.</span>`;
        },

        _cnPaintLegend() {
            const c = this._cn;
            const el = c.main.querySelector('[data-mp-cnlegend]');
            if (!el) return;
            const ad = A();
            el.innerHTML = `${ad.CHANNELS.map(ch => `<span class="mp-cnlg"><i class="mp-cnsw mp-cnsw-${ch}"></i>${esc(ad.CHANNEL_LABEL[ch])}</span>`).join('')}
                <span class="mp-cnlg">thicker line = more records</span>
                <span class="mp-cnlg"><i class="mp-cndot is-saved"></i>saved contact</span>
                <span class="mp-cnlg"><i class="mp-cndot is-unsaved"></i>not in contacts</span>
                <span class="mp-cnlg"><i class="mp-cndot is-unknown"></i>contacts not parsed</span>
                <span class="mp-cnlg">faded = first contact after the date</span>
                <span class="mp-cnlg">📌 pinned · 🚩 you flagged</span>`;
        },

        // ─── graph ──────────────────────────────────────────────────────

        /** Concentric rings by whole-extraction rank; odd rings offset half a step. */
        _cnLayout(drawn) {
            const c = this._cn;
            const pos = new Map();
            let i = 0, ring = 0, r = 150;
            while (i < drawn.length) {
                const cap = Math.max(6, Math.floor(2 * Math.PI * r / 52));
                const n = Math.min(cap, drawn.length - i);
                const off = ring % 2 ? Math.PI / n : 0;
                for (let j = 0; j < n; j++, i++) {
                    const a = -Math.PI / 2 + off + 2 * Math.PI * j / n;
                    pos.set(drawn[i].n.key, { x: Math.round(r * Math.cos(a)), y: Math.round(r * Math.sin(a)) });
                }
                ring++; r += 90;
            }
            c.pos = pos;
            c.outer = Math.max(150, r - 90);
        },

        _cnPos(key) {
            const c = this._cn;
            return (c.drag && c.drag.get(key)) || c.pos.get(key) || { x: 0, y: 0 };
        },

        _cnSize() {
            const svg = this._cn && this._cn.main.querySelector('[data-mp-cnsvg]');
            return { w: (svg && svg.clientWidth) || 800, h: (svg && svg.clientHeight) || 480 };
        },

        _cnView() {
            const c = this._cn;
            if (c.view) return c.view;
            const s = this._cnSize();
            return { k: clamp(Math.min(s.w, s.h) / 2 / (c.outer + 70), 0.15, 2), tx: 0, ty: 0 };
        },

        _cnZoomAt(f, mx, my) {
            const c = this._cn;
            if (!c) return;
            const v = this._cnView();
            const k = clamp(v.k * f, 0.15, 6);
            c.view = { k, tx: mx - (mx - v.tx) * k / v.k, ty: my - (my - v.ty) * k / v.k };
            this._cnPaintGraph();
        },

        _cnNodeClass(r) {
            const c = this._cn;
            const n = r.n, a = c.anns[n.key] || {};
            return ['mp-cnn', n.saved === true ? 'is-saved' : n.saved === false ? 'is-unsaved' : 'is-unknown',
                r.later ? 'is-later' : '', !r.later && !r.total ? 'is-quiet' : '', c.sel === n.key ? 'is-sel' : '',
                a.flagged ? 'is-flag' : '', a.pinned ? 'is-pin' : ''].filter(Boolean).join(' ');
        },

        _cnSavedWords(n) {
            return n.saved === true ? 'saved contact' : n.saved === false ? 'not in contacts' : 'contacts not parsed';
        },

        _cnPaintGraph() {
            const c = this._cn;
            if (!c) return;
            const svg = c.main.querySelector('[data-mp-cnsvg]');
            if (!svg) return;
            const ad = A();
            const s = this._cnSize();
            const v = this._cnView();
            const max = Math.max(1, ...c.drawn.map(r => r.total));
            const labelled = new Set(c.drawn.slice(0, LABELS_SHOWN).map(r => r.n.key));
            const edges = [], nodes = [];
            for (const r of c.drawn) {
                const n = r.n, p = this._cnPos(n.key), a = c.anns[n.key] || {};
                const len = Math.hypot(p.x, p.y) || 1;
                const ux = p.x / len, uy = p.y / len;
                const rad = r.total ? 7 + 15 * Math.sqrt(r.total / max) : 6;
                const x0 = ux * HUB_R, y0 = uy * HUB_R, span = Math.max(0, len - HUB_R - rad);
                if (r.total) {
                    const w = (1.2 + 7 * Math.sqrt(r.total / max)).toFixed(1);
                    let d0 = 0;
                    for (const ch of ad.CHANNELS) {
                        const t = r.mix[ch];
                        if (!t) continue;
                        const d1 = d0 + span * t / r.total;
                        edges.push(`<line class="mp-cne mp-cne-${ch}${c.sel === n.key ? ' is-sel' : ''}" x1="${(x0 + ux * d0).toFixed(1)}" y1="${(y0 + uy * d0).toFixed(1)}" x2="${(x0 + ux * d1).toFixed(1)}" y2="${(y0 + uy * d1).toFixed(1)}" stroke-width="${w}"/>`);
                        d0 = d1;
                    }
                } else {
                    edges.push(`<line class="mp-cne mp-cne-none" x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${(x0 + ux * span).toFixed(1)}" y2="${(y0 + uy * span).toFixed(1)}"/>`);
                }
                const cue = r.later ? 'first contact after this date' : !r.total ? 'none in this window' : this._cnSavedWords(n);
                const tip = `${n.label}${n.label !== n.identifier && n.identifier ? ' · ' + n.identifier : ''}\n${this._cnSavedWords(n)} · ${cue}\n`
                    + `${r.total} record${r.total === 1 ? '' : 's'} shown (${ad.CHANNELS.map(ch => `${ad.CHANNEL_LABEL[ch]} ${r.mix[ch]}`).join(', ')})\n${n.wholeTotal} in the whole extraction`;
                const showLabel = labelled.has(n.key) || c.sel === n.key || a.pinned || a.flagged;
                const marks = (a.pinned ? '📌' : '') + (a.flagged ? '🚩' : '');
                nodes.push(`<g class="${this._cnNodeClass(r)}" data-mp-cnk="${esc(n.key)}" transform="translate(${p.x.toFixed(1)},${p.y.toFixed(1)})">
                    <circle class="mp-cnn-c" r="${rad.toFixed(1)}"/>${n.saved !== true ? `<circle class="mp-cnn-ring" r="${(rad + 3.5).toFixed(1)}"/>` : ''}
                    ${showLabel ? `<text class="mp-cnn-t" y="${(rad + 14).toFixed(1)}">${esc(short(n.label, 22))}</text>` : ''}
                    ${marks ? `<text class="mp-cnn-m" x="${(rad * 0.7).toFixed(1)}" y="${(-rad * 0.7).toFixed(1)}">${marks}</text>` : ''}
                    <title>${esc(tip)}</title></g>`);
            }
            const ext = c.ext;
            svg.setAttribute('viewBox', `0 0 ${s.w} ${s.h}`);
            svg.innerHTML = `<g transform="translate(${(s.w / 2 + v.tx).toFixed(1)},${(s.h / 2 + v.ty).toFixed(1)}) scale(${v.k.toFixed(4)})">
                <g class="mp-cnedges">${edges.join('')}</g>
                <g class="mp-cnhub"><circle r="${HUB_R}"/><text class="mp-cnhub-i" y="7">📱</text><text class="mp-cnn-t" y="${HUB_R + 15}">${esc(short(ext.label, 28))}</text><title>${esc(ext.label)} (this extraction)</title></g>
                <g class="mp-cnnodes">${nodes.join('')}</g></g>`;
            const note = c.main.querySelector('[data-mp-cnnote]');
            if (note) {
                const parts = [];
                if (c.filt.hidden) parts.push(`${plural(c.filt.hidden, 'identifier', 'identifiers')} hidden by the filters <button class="mp-link" data-mp-act="cx-clear">Clear filters</button>`);
                if (c.notDrawn) parts.push(`${c.notDrawn.toLocaleString()} more not drawn — the graph shows the ${MAX_DRAWN} with the most records plus pinned; the table lists all`);
                if (c.asOf != null && !c.at.shown) parts.push(`No activity yet as of ${esc(dayOf(c.asOf))}`);
                if (!c.filt.visible.length) parts.push('No identifier passes the filters');
                note.innerHTML = parts.join(' · ');
                note.hidden = !parts.length;
            }
        },

        // ─── table ──────────────────────────────────────────────────────

        _cnSorted() {
            const c = this._cn;
            const s = c.sort, d = s.dir;
            const val = (r) => {
                switch (s.k) {
                    case 'rank': return r.n.rank;
                    case 'label': return r.n.label.toLowerCase();
                    case 'first': return r.first == null ? Infinity * d : r.first;   // no date: always last
                    case 'last': return r.last == null ? Infinity * d : r.last;
                    case 'calls': case 'sms_mms': case 'chat': return r.mix[s.k];
                    default: return r.total;
                }
            };
            return c.filt.visible.slice().sort((a, b) => {
                const x = val(a), y = val(b);
                return (x < y ? -1 : x > y ? 1 : 0) * d || a.n.rank - b.n.rank;
            });
        },

        _cnSpark(n, endMs) {
            const end = endMs != null ? endMs : this._cn.model.maxMs;
            if (end == null) return '<span class="mp-novalue">no time</span>';
            const wk = A().weeklyOf(n, end - 83 * DAY, end, 12).weeks;
            const m = Math.max(1, ...wk.map(w => w.count));
            return `<svg class="mp-cnspark" viewBox="0 0 ${wk.length * 5} 16" preserveAspectRatio="none" aria-hidden="true">${wk.map((w, i) => w.count
                ? `<rect x="${i * 5}" y="${(16 - 16 * w.count / m).toFixed(1)}" width="4" height="${(16 * w.count / m).toFixed(1)}"/>` : `<rect class="is-zero" x="${i * 5}" y="15" width="4" height="1"/>`).join('')}</svg>`;
        },

        _cnPaintTable() {
            const c = this._cn;
            const el = c.main.querySelector('[data-mp-cntable]');
            if (!el) return;
            if (this._cnPrefs().mode === 'graph') { el.innerHTML = ''; c.order = this._cnSorted().map(r => r.n.key); return; }
            const ad = A();
            const rows = this._cnSorted();
            c.order = rows.map(r => r.n.key);
            const sc = el.querySelector('.mp-cntab-scroll');
            const top = sc ? sc.scrollTop : 0;
            const arrow = (k) => (c.sort.k === k ? (c.sort.dir < 0 ? ' ▼' : ' ▲') : '');
            const th = (k, label, title) => `<th data-mp-act="cx-sort" data-s="${k}" title="${esc(title || 'Sort')}">${label}${arrow(k)}</th>`;
            const chCell = (r, ch) => {
                const x = r.counts[ch];
                const t = x.in + x.out + x.other;
                if (!t) return '<td class="mp-cnnum0">—</td>';
                return `<td title="${x.in} in · ${x.out} out${x.other ? ' · ' + x.other + ' direction not recorded' : ''}"><b>${t}</b> <span class="mp-sub">${x.in}↓ ${x.out}↑${x.other ? ' ' + x.other + '?' : ''}</span></td>`;
            };
            const when = (ms, r) => (ms != null ? esc(dayOf(ms)) : `<span class="mp-novalue">${r.later ? 'after this date' : r.n.timed ? 'none in window' : 'no time'}</span>`);
            const body = rows.slice(0, c.limit).map(r => {
                const n = r.n, a = c.anns[n.key] || {};
                return `<tr class="${c.sel === n.key ? 'is-sel' : ''} ${a.flagged ? 'is-flag' : ''} ${r.total ? '' : 'is-later'}" data-mp-act="cx-sel" data-k="${esc(n.key)}">
                    <td class="mp-cnnum0">${n.rank + 1}</td>
                    <td class="mp-cnperson"><div class="mp-cnname">${a.pinned ? '📌 ' : ''}${esc(n.label)}</div>
                        <div class="mp-sub">${esc(this._cnSavedWords(n))}${n.identifier && n.identifier !== n.label ? ' · ' + esc(n.identifier) : ''}</div></td>
                    <td>${this._cnSpark(n, c.asOf)}</td>
                    <td>${when(r.first, r)}</td><td>${when(r.last, r)}</td>
                    ${chCell(r, 'calls')}${chCell(r, 'sms_mms')}${chCell(r, 'chat')}
                    <td><b>${r.total}</b>${r.total !== n.wholeTotal ? ` <span class="mp-sub">of ${n.wholeTotal}</span>` : ''}</td>
                    <td class="mp-cntag">${a.tag ? `<span class="mp-tag">${esc(a.tag)}</span>` : ''}${a.comment ? ` <span class="mp-sub" title="${esc(a.comment)}">💬</span>` : ''}</td>
                    <td><button class="mp-ico ${a.flagged ? 'is-on' : ''}" data-mp-act="cx-flag" data-k="${esc(n.key)}" title="${a.flagged ? 'Unflag this contact' : 'Flag this contact (F)'}">${a.flagged ? '🚩' : '⚐'}</button></td></tr>`;
            }).join('');
            el.innerHTML = `<div class="mp-cntab-scroll"><table class="mp-cntab">
                <thead><tr>${th('rank', '#', 'Order by records over the whole extraction')}${th('label', 'Person')}<th title="Records per week, the 12 weeks up to the date">12 weeks</th>
                    ${th('first', 'First')}${th('last', 'Last')}${th('calls', CH_ICON.calls + ' ' + ad.CHANNEL_LABEL.calls)}${th('sms_mms', CH_ICON.sms_mms + ' ' + ad.CHANNEL_LABEL.sms_mms)}${th('chat', CH_ICON.chat + ' ' + ad.CHANNEL_LABEL.chat)}
                    ${th('total', 'Total')}<th>Tag</th><th title="Contacts you flagged">Flag</th></tr></thead>
                <tbody>${body || '<tr><td colspan="11" class="mp-emptylist">No identifier passes the filters.</td></tr>'}</tbody></table>
                ${rows.length > c.limit ? `<button class="mp-btn mp-cnmore" data-mp-act="cx-more">Show ${Math.min(TABLE_PAGE, rows.length - c.limit).toLocaleString()} more (${(rows.length - c.limit).toLocaleString()} not shown)</button>` : ''}
                <div class="mp-sub mp-cntab-foot">Counts are ${c.asOf == null ? 'for the whole extraction' : 'through ' + esc(dayOf(c.asOf)) + ' (UTC day)'}${this._cnPrefs().win ? ', trailing ' + this._cnPrefs().win + ' days' : ''}. ↓ in · ↑ out · ? direction not recorded.</div></div>`;
            const sc2 = el.querySelector('.mp-cntab-scroll');
            if (sc2) sc2.scrollTop = top;
        },

        // ─── play bar ───────────────────────────────────────────────────

        _cnPaintPlay(full) {
            const c = this._cn;
            const el = c.main.querySelector('[data-mp-cnplay]');
            if (!el) return;
            const ad = A();
            const p = this._cnPrefs();
            const h = c.model.hist;
            if (!h.bins.length) {
                el.innerHTML = `<div class="mp-sub">No call or message has a usable time, so there is nothing to play. Counts are for the whole extraction.</div>`;
                return;
            }
            if (full || !el.querySelector('[data-mp-cnhist]')) {
                el.innerHTML = `
                    <div class="mp-cnplay-row">
                        <button class="mp-btn" data-mp-act="cx-step" data-d="-1" title="Back one bar ([ or ←)">⏮</button>
                        <button class="mp-btn mp-btn-accent mp-cnplaybtn" data-mp-act="cx-play" data-mp-cnplaybtn title="Play or pause (Space)"></button>
                        <button class="mp-btn" data-mp-act="cx-step" data-d="1" title="Forward one bar (] or →)">⏭</button>
                        <button class="mp-btn" data-mp-act="cx-end" title="Show the whole extraction (End)">All</button>
                        <label class="mp-glabel">Speed <select class="mp-select" data-mp-cxspeed>${SPEEDS.map(s => `<option value="${s}" ${p.speed === s ? 'selected' : ''}>${s}×</option>`).join('')}</select></label>
                        <label class="mp-glabel">Show <select class="mp-select" data-mp-cxwin>${WINDOWS.map(w => `<option value="${w[0]}" ${p.win === w[0] ? 'selected' : ''}>${esc(w[1])}</option>`).join('')}</select></label>
                        <span class="mp-sub mp-grow mp-cnread" data-mp-cnread></span>
                    </div>
                    <div class="mp-cnhist" data-mp-cnhist role="slider" tabindex="0" aria-label="Date shown. Arrow keys step; Home and End jump." aria-valuemin="0" aria-valuemax="${h.bins.length - 1}"></div>
                    <div class="mp-cnaxis"><span>${esc(dayOf(h.start))}</span>
                        <span>each bar = 1 ${esc(h.unit)} · UTC days · ${esc(ad.connectionsBasis(c.model.bases))}</span>
                        <span>${esc(dayOf(c.model.maxMs))}</span></div>
                    ${c.model.untimed ? `<label class="mp-glabel mp-cnuntimed"><input type="checkbox" data-mp-cxuntimed ${p.untimed ? 'checked' : ''}>
                        Always include the ${plural(c.model.untimed, 'record', 'records')} with no usable time (they cannot be placed on a date)</label>` : ''}`;
            }
            const btn = el.querySelector('[data-mp-cnplaybtn]');
            if (btn) btn.textContent = c.timer ? '⏸ Pause' : '▶ Play';
            const read = el.querySelector('[data-mp-cnread]');
            if (read) {
                const through = c.asOf == null ? 'Showing the whole extraction' : `Showing through ${dayOf(c.asOf)} (UTC day)`;
                const win = p.win && c.at.from != null ? ` · from ${dayOf(c.at.from + 1)}` : '';
                read.textContent = `${through}${win} · ${c.at.shown.toLocaleString()} of ${c.at.possible.toLocaleString()} records${c.asOf != null ? ' · later activity faded' : ''}`;
            }
            const hist = el.querySelector('[data-mp-cnhist]');
            if (!hist) return;
            const last = h.bins.length - 1;
            const cur = c.idx == null ? last : c.idx;
            hist.setAttribute('aria-valuenow', String(cur));
            hist.setAttribute('aria-valuetext', c.asOf == null ? 'Whole extraction' : dayOf(c.asOf));
            const m = Math.max(1, ...h.bins);
            const winBins = p.win ? Math.ceil(p.win / h.bin) : Infinity;
            let overlay = '';
            const sn = c.sel && c.model.byKey.get(c.sel);
            if (sn) {
                const ob = new Array(h.bins.length).fill(0);
                for (let i = 0; i < sn.timed; i++) ob[Math.floor((Math.floor(sn.events[i].ms / DAY) - h.start / DAY) / h.bin)]++;
                overlay = ob.map((v, i) => (v ? `<rect class="mp-cnhist-sel" x="${i * 4}" y="${(40 - 40 * v / m).toFixed(2)}" width="3" height="${(40 * v / m).toFixed(2)}"/>` : '')).join('');
            }
            const bars = h.bins.map((v, i) => {
                const cls = i > cur ? 'is-later' : (cur - i >= winBins ? 'is-out' : '');
                return v ? `<rect class="${cls}" x="${i * 4}" y="${(40 - 40 * v / m).toFixed(2)}" width="3" height="${(40 * v / m).toFixed(2)}"><title>${esc(dayOf(h.start + i * h.bin * DAY))} · ${v}</title></rect>` : '';
            }).join('');
            hist.innerHTML = `<svg viewBox="0 0 ${h.bins.length * 4} 40" preserveAspectRatio="none" aria-hidden="true">${bars}${overlay}
                <line class="mp-cnhist-at" x1="${(cur + 1) * 4 - 0.5}" x2="${(cur + 1) * 4 - 0.5}" y1="0" y2="40"/></svg>`;
        },

        _cnPause() {
            const c = this._cn;
            if (c && c.timer) { clearInterval(c.timer); c.timer = null; }
        },

        _cnPlay() {
            const c = this._cn;
            if (!c) return;
            if (c.timer) { this._cnPause(); return this._cnPaintPlay(false); }
            const bins = c.model.hist.bins.length;
            if (bins < 2) return;
            if (c.idx == null) c.idx = 0;
            const step = Math.max(1, Math.round(bins / 60));
            c.timer = setInterval(() => {
                if (this._cn !== c || !c.main.isConnected) { clearInterval(c.timer); return; }
                const nx = c.idx + step;
                if (nx >= bins - 1) { c.idx = null; this._cnPause(); } else c.idx = nx;
                this._cnApply(false);
            }, Math.round(700 / this._cnPrefs().speed));
            this._cnApply(false);
        },

        _cnStep(d) {
            const c = this._cn;
            if (!c) return;
            const bins = c.model.hist.bins.length;
            if (!bins) return;
            this._cnPause();
            const cur = c.idx == null ? bins - 1 : c.idx;
            const nx = clamp(cur + d, 0, bins - 1);
            c.idx = nx >= bins - 1 ? null : nx;
            this._cnApply(false);
        },

        // ─── selection + dock ───────────────────────────────────────────

        _cnSelect(key, clear) {
            const c = this._cn;
            if (!c) return;
            if (clear) { if (!c.sel) return; c.sel = null; }
            else {
                if (!key || !c.model.byKey.has(key)) return;
                c.sel = key;
                c.dockTab = 'contact';
            }
            this._cnApply(false);
            const row = c.sel && c.main.querySelector(`.mp-cntab tr[data-k="${cssEsc(c.sel)}"]`);
            if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
        },

        _cnPaintSide() {
            const c = this._cn;
            const dock = this._q('[data-mp-dock]');
            if (!dock) return;
            const ae = document.activeElement;
            if (ae && dock.contains(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName)) return;
            const ad = A();
            const cards = ad.connectionsInsights(c.model).concat(c.notes);
            const n = c.sel && c.model.byKey.get(c.sel);
            if (!n) return this._paintDock(cards, 'Select a contact in the graph or the table to see its records.');
            this._dockCards = cards; this._dockLead = '';
            const tab = c.dockTab === 'ins' ? 'ins' : 'contact';
            const tabs = `<div class="mp-docktabs">
                <button class="mp-dtab ${tab === 'contact' ? 'is-on' : ''}" data-mp-act="cx-tab" data-tab="contact">Contact</button>
                <button class="mp-dtab ${tab === 'ins' ? 'is-on' : ''}" data-mp-act="cx-tab" data-tab="ins">Insights</button></div>`;
            const foot = '<div class="mp-dock-foot">Annotations only. Nothing is flagged by the software. You decide what to flag.</div>';
            if (tab === 'ins') {
                this._insActions = [];
                const body = cards.map((x) => {
                    let act = '';
                    if (x.action) { const i = this._insActions.push(x.action) - 1; act = `<button class="mp-link" data-mp-act="ins" data-n="${i}">${esc(x.action.label || 'Open')}</button>`; }
                    return `<div class="mp-ins"><div class="mp-ins-t">${esc(x.title)}</div><div class="mp-ins-x">${esc(x.text)}</div>${act}
                        ${x.how ? `<details class="mp-how"><summary>How computed</summary><div>${esc(x.how)}</div></details>` : ''}</div>`;
                }).join('');
                dock.innerHTML = `${tabs}${body || '<div class="mp-sub mp-dock-lead">Nothing to note for this view.</div>'}${foot}`;
                return;
            }
            dock.innerHTML = `${tabs}${this._cnContactHtml(n)}${foot}`;
        },

        _cnContactHtml(n) {
            const c = this._cn;
            const ad = A();
            const r = c.rowByKey.get(n.key);
            const a = c.anns[n.key] || {};
            const chs = (counts) => ad.CHANNELS.filter(ch => counts[ch]).map(ch => `${ad.CHANNEL_LABEL[ch]} ${counts[ch]}`).join(', ') || 'none';
            const whole = {};
            for (const ch of ad.CHANNELS) whole[ch] = n.whole[ch].in + n.whole[ch].out + n.whole[ch].other;
            // weekly activity, first to last contact (latest 104 weeks), weeks after the date faded
            let weekly = '<div class="mp-sub">No timed records for this identifier.</div>';
            if (n.firstMs != null) {
                const wk = ad.weeklyOf(n, n.firstMs, n.lastMs, 104);
                const m = Math.max(1, ...wk.weeks.map(w => w.count));
                const W = Math.max(1, wk.weeks.length) * 4;
                weekly = `<svg class="mp-cnweek" viewBox="0 0 ${W} 36" preserveAspectRatio="none" aria-hidden="true">${wk.weeks.map((w, i) => (w.count
                    ? `<rect class="${c.asOf != null && w.startMs > c.asOf ? 'is-later' : ''}" x="${i * 4}" y="${(36 - 36 * w.count / m).toFixed(1)}" width="3" height="${(36 * w.count / m).toFixed(1)}"><title>Week of ${esc(w.weekStart)} · ${w.count}</title></rect>` : '')).join('')}</svg>
                    <div class="mp-cnaxis"><span>${esc(wk.weeks.length ? wk.weeks[0].weekStart : '')}</span><span>per week (Monday, UTC)${wk.cut ? ` · ${wk.cut} earlier weeks not shown` : ''}</span><span>${esc(wk.weeks.length ? wk.weeks[wk.weeks.length - 1].weekStart : '')}</span></div>`;
            }
            const upTo = c.asOf == null ? Infinity : c.asOf;
            const recent = n.events.filter(e => e.ms != null && e.ms <= upTo).slice(-8).reverse();
            const recRows = recent.map(e => {
                const rec = c.model.records.get(e.rid);
                if (!rec) return '';
                const what = rec.kind === 'call' ? (rec.cells.duration || 'call') : (rec.cells.preview || rec.text || '');
                return `<button class="mp-cnrec" data-mp-act="cx-rec" data-rid="${esc(e.rid)}" title="Open this record">
                    <span class="mp-cnrec-w">${esc(dayOf(e.ms))}</span><span>${CH_ICON[e.ch]}</span><span class="mp-sub">${e.dir === 'in' ? 'in' : e.dir === 'out' ? 'out' : '?'}</span>
                    <span class="mp-grow mp-cnrec-t">${what ? esc(short(what, 80)) : '<span class="mp-novalue">no text</span>'}</span></button>`;
            }).join('');
            const hasMsg = n.events.some(e => e.kind === 'message'), hasCall = n.events.some(e => e.kind === 'call');
            const kv = (k, v) => `<tr><th>${esc(k)}</th><td>${v === '' || v == null ? '<span class="mp-novalue">no value</span>' : v}</td></tr>`;
            return `<div class="mp-cnd">
                <div class="mp-cnd-h"><b class="mp-break">${esc(n.label)}</b> ${this._chip(c.ext.vendor, c.ext.vendorLabel)}</div>
                <div class="mp-sub">${esc(this._cnSavedWords(n))}${n.identifier && n.identifier !== n.label ? ' · <span class="mp-mono">' + esc(n.identifier) + '</span>' : ''}</div>
                <div class="mp-cnd-acts">
                    <button class="mp-btn ${a.flagged ? 'is-on' : ''}" data-mp-act="cx-flag" data-k="${esc(n.key)}" title="F">${a.flagged ? '🚩 Unflag' : '⚐ Flag contact'}</button>
                    <button class="mp-btn ${a.pinned ? 'is-on' : ''}" data-mp-act="cx-pin" data-k="${esc(n.key)}" title="P — pinned contacts always show">${a.pinned ? '📌 Unpin' : '📌 Pin'}</button>
                </div>
                <div class="mp-ins">
                    <div class="mp-ins-t">${c.asOf == null ? 'Whole extraction' : 'Through ' + esc(dayOf(c.asOf))}${this._cnPrefs().win && c.asOf != null ? ', trailing ' + this._cnPrefs().win + ' days' : ''}</div>
                    <div class="mp-ins-x">${r ? `${plural(r.total, 'record', 'records')} (${esc(chs(r.mix))})` : '0 records'}</div>
                    <div class="mp-ins-x">Whole extraction: ${plural(n.wholeTotal, 'record', 'records')} (${esc(chs(whole))})${n.untimed ? ` · ${n.untimed} with no usable time` : ''}</div>
                </div>
                ${weekly}
                <table class="mp-kv">
                    ${kv('First contact', n.firstMs != null ? esc(ad.fmtUtc(n.firstMs)) : '')}
                    ${kv('Last contact', n.lastMs != null ? esc(ad.fmtUtc(n.lastMs)) : '')}
                    ${kv('Channels', esc(n.channels.map(ch => ad.CHANNEL_LABEL[ch]).join(', ')))}
                    ${kv('Identifiers as stored', n.identifiers.map(i => `<span class="mp-mono">${esc(i)}</span>`).join('<br>'))}
                    ${kv('Names the tool recorded', esc(n.toolNames.join(', ')))}
                    ${kv('Saved contact', n.saved === true ? esc(n.contactName || '(no name)') : n.saved === false ? 'No match in the parsed contacts' : 'Contacts not parsed')}
                </table>
                <div class="mp-card-h mp-cnd-sub">Latest records${c.asOf != null ? ' up to the date' : ''}</div>
                ${recRows || '<div class="mp-sub">None up to this date.</div>'}
                <div class="mp-cnd-acts">
                    ${hasMsg ? `<button class="mp-btn" data-mp-act="cx-openrec" data-kind="message">💬 Open messages</button>` : ''}
                    ${hasCall ? `<button class="mp-btn" data-mp-act="cx-openrec" data-kind="call">📞 Open calls</button>` : ''}
                    ${n.saved && n.contactRid ? `<button class="mp-btn" data-mp-act="cx-opencontact">👤 Open contact</button>` : ''}
                </div>
                <div class="mp-notebox">
                    <label class="mp-sub">Tag <input type="text" class="mp-filter mp-cntagin" data-mp-cxtag maxlength="80" value="${esc(a.tag || '')}" placeholder="e.g. family, work, case lead"></label>
                    <textarea data-mp-cxcomment rows="3" maxlength="2000" placeholder="Comment">${esc(a.comment || '')}</textarea>
                    <div class="mp-noteacts"><button class="mp-btn mp-btn-accent" data-mp-act="cx-annsave" data-k="${esc(n.key)}">Save tag and comment</button></div>
                    <div class="mp-note-s">Kept in VIPER's investigator layer for this case, apart from the evidence.</div>
                </div>
            </div>`;
        },

        // ─── actions ────────────────────────────────────────────────────

        _cnToggle(key, field) {
            const c = this._cn;
            if (!c || !key) return;
            const n = c.model.byKey.get(key);
            const a = c.anns[key] || {};
            this.m.setContactAnn(c.ext, key, { [field]: !a[field] }, n ? n.label : '');
        },

        _cnOpenList(kind) {
            const c = this._cn;
            const n = c && c.sel && c.model.byKey.get(c.sel);
            if (!n) return;
            const ext = c.ext;
            this._openKind(kind);
            this.st.extId = ext.id;
            this.st.person = { key: n.key, label: n.label };
            this._paintMain();
        },

        _onInsExt(a) {
            if (a && a.type === 'cx-node') this._cnSelect(a.key);
        },

        _onClickExt(act, b, e) {
            if (!act || act.indexOf('cx-') !== 0) return prevClick.call(this, act, b, e);
            const c = this._cn;
            const k = b.getAttribute('data-k');
            switch (act) {
                case 'cx-open': {
                    const extId = b.getAttribute('data-ext');
                    if (!extId || !k) return;
                    this._cnKeep = this._cnKeep || new Map();
                    this._cnKeep.set(extId, Object.assign({}, this._cnKeep.get(extId) || {}, { sel: k }));
                    this.st.extId = extId; this.st.view = 'connections'; this.st.selId = null; this.st.filter = '';
                    this._saveState();
                    return this.refresh('open');
                }
                case 'cx-unflag': {
                    const ext = this.m.extraction(b.getAttribute('data-ext'));
                    if (ext && k) this.m.setContactAnn(ext, k, { flagged: false });
                    return;
                }
            }
            if (!c) return;
            switch (act) {
                case 'cx-mode': {
                    const p = this._cnPrefs();
                    p.mode = MODES.some(m => m[0] === b.getAttribute('data-mode')) ? b.getAttribute('data-mode') : 'graph';
                    this._cnSave();
                    c.main.querySelectorAll('[data-mp-act="cx-mode"]').forEach(x => x.classList.toggle('is-on', x.getAttribute('data-mode') === p.mode));
                    const body = c.main.querySelector('[data-mp-cnbody]');
                    if (body) body.setAttribute('data-mode', p.mode);
                    return this._cnApply(false);
                }
                case 'cx-sel': return this._cnSelect(k);
                case 'cx-flag': return this._cnToggle(k, 'flagged');
                case 'cx-pin': return this._cnToggle(k, 'pinned');
                case 'cx-annsave': {
                    const tag = this._q('[data-mp-cxtag]'), com = this._q('[data-mp-cxcomment]');
                    const n = c.model.byKey.get(k);
                    if (!n) return;
                    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                    const ok = this.m.setContactAnn(c.ext, k, { tag: tag ? tag.value : '', comment: com ? com.value : '' }, n.label);
                    if (ok && typeof root.viperToast === 'function') root.viperToast('Saved', 'success');
                    return;
                }
                case 'cx-tab':
                    c.dockTab = b.getAttribute('data-tab') === 'ins' ? 'ins' : 'contact';
                    return this._cnPaintSide();
                case 'cx-sort': {
                    const s = b.getAttribute('data-s');
                    if (c.sort.k === s) c.sort.dir = -c.sort.dir;
                    else c.sort = { k: s, dir: s === 'label' || s === 'rank' || s === 'first' ? 1 : -1 };
                    return this._cnPaintTable();
                }
                case 'cx-more': c.limit += TABLE_PAGE; return this._cnPaintTable();
                case 'cx-clear': {
                    const p = this._cnPrefs();
                    p.minVol = 1; p.savedOnly = false; p.multi = false;
                    this._cnSave();
                    this.st.filter = '';
                    const f = c.main.querySelector('[data-mp-filter]');
                    if (f) f.value = '';
                    return this._cnApply(true);
                }
                case 'cx-zoom': {
                    const z = b.getAttribute('data-z');
                    if (z === 'fit') { c.view = null; c.drag = new Map(); return this._cnPaintGraph(); }
                    return this._cnZoomAt(z === 'in' ? 1.25 : 0.8, 0, 0);
                }
                case 'cx-play': return this._cnPlay();
                case 'cx-step': return this._cnStep(Number(b.getAttribute('data-d')) || 1);
                case 'cx-end': this._cnPause(); c.idx = null; return this._cnApply(false);
                case 'cx-rec': {
                    const rec = c.model.records.get(b.getAttribute('data-rid'));
                    if (rec) return this.openRecord(c.ext, rec.kind, rec.recordId, '');
                    return;
                }
                case 'cx-openrec': return this._cnOpenList(b.getAttribute('data-kind') === 'call' ? 'call' : 'message');
                case 'cx-opencontact': {
                    const n = c.sel && c.model.byKey.get(c.sel);
                    if (n && n.contactRid) return this.openRecord(c.ext, 'contact', n.contactRid, '');
                    return;
                }
                default: return;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            const c = this._cn;
            const p = this._cnPrefs();
            if (!c || !t.matches || !t.matches('[data-mp-cxmin],[data-mp-cxsaved],[data-mp-cxmulti],[data-mp-cxspeed],[data-mp-cxwin],[data-mp-cxuntimed]')) return prevChange.call(this, e);
            if (t.matches('[data-mp-cxmin]')) { p.minVol = clamp(Math.floor(Number(t.value)) || 1, 1, 99999); t.value = String(p.minVol); }
            else if (t.matches('[data-mp-cxsaved]')) p.savedOnly = !!t.checked;
            else if (t.matches('[data-mp-cxmulti]')) p.multi = !!t.checked;
            else if (t.matches('[data-mp-cxspeed]')) {
                p.speed = SPEEDS.includes(Number(t.value)) ? Number(t.value) : 1;
                if (c.timer) { this._cnPause(); this._cnPlay(); }
            }
            else if (t.matches('[data-mp-cxwin]')) p.win = WINDOWS.some(w => w[0] === Number(t.value)) ? Number(t.value) : 0;
            else if (t.matches('[data-mp-cxuntimed]')) p.untimed = !!t.checked;
            this._cnSave();
            this._cnApply(false);
        },

        _onKeyConnections(e) {
            const c = this._cn;
            if (!c) return;
            const k = e.key;
            const bins = c.model.hist.bins.length;
            if (k === 'ArrowDown' || k === 'ArrowUp') {
                const order = c.order || [];
                if (!order.length) return;
                e.preventDefault();
                const i = c.sel ? order.indexOf(c.sel) : -1;
                const nx = i < 0 ? 0 : k === 'ArrowDown' ? Math.min(order.length - 1, i + 1) : Math.max(0, i - 1);
                return this._cnSelect(order[nx]);
            }
            if (k === 'ArrowLeft' || k === '[') { e.preventDefault(); return this._cnStep(-1); }
            if (k === 'ArrowRight' || k === ']') { e.preventDefault(); return this._cnStep(1); }
            if (k === ' ') { if (e.target && e.target.tagName === 'BUTTON') return; e.preventDefault(); return this._cnPlay(); }
            if (k === 'Home' && bins) { e.preventDefault(); this._cnPause(); c.idx = bins > 1 ? 0 : null; return this._cnApply(false); }
            if (k === 'End') { e.preventDefault(); this._cnPause(); c.idx = null; return this._cnApply(false); }
            if (k === '+' || k === '=') { e.preventDefault(); return this._cnZoomAt(1.25, 0, 0); }
            if (k === '-' || k === '_') { e.preventDefault(); return this._cnZoomAt(0.8, 0, 0); }
            if (k === '0') { e.preventDefault(); c.view = null; return this._cnPaintGraph(); }
            if (!c.sel) return;
            if (k === 'f' || k === 'F') { e.preventDefault(); return this._cnToggle(c.sel, 'flagged'); }
            if (k === 'p' || k === 'P') { e.preventDefault(); return this._cnToggle(c.sel, 'pinned'); }
            if (k === 'Enter') {
                const n = c.model.byKey.get(c.sel);
                if (!n) return;
                e.preventDefault();
                return this._cnOpenList(n.events.some(x => x.kind === 'message') ? 'message' : 'call');
            }
            if (k === 'Escape') { e.preventDefault(); return this._cnSelect(null, true); }
        },
    });

    UI.CONNECTIONS_PREF_KEY = PREF_KEY;
}(typeof window !== 'undefined' ? window : globalThis));
