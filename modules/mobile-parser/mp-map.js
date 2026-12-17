/**
 * Mobile Parser — location map (mixin for MobileParserUI)
 * ─────────────────────────────────────────────────────────────────────────
 * Locations open as a map (Table is the switch). Same filter, flags and
 * notes as the table. Five tools:
 *   Places         groups of records the phone kept returning to, numbered
 *                  (never named), with days / nights / hours / weekdays.
 *   Where at a time  the records before and after a moment you choose, and
 *                  the gaps. No position is estimated between records.
 *   Near a spot    passes through a circle you draw (arrive / leave are the
 *                  first and last record times inside, with the records
 *                  just before and after).
 *   Day replay     one calendar day played back; the marker stays at the
 *                  last record at or before the slider time.
 *   Layers         photos at the GPS stored in the file; messages and calls
 *                  drawn at the nearest location record in time, marked
 *                  Estimated, with the gap.
 *
 * Rules: every time says its clock; honest absence (gaps are shown, never
 * filled); the software sets no flags (flag buttons name the count and are
 * pressed by the investigator); evidence is read-only. Pure logic lives in
 * mp-geo.js (tested without a DOM).
 */
(function (root) {
    'use strict';
    const UI = root.MobileParserUI;
    if (!UI) return;
    const A = () => root.MobileParserAdapters;
    const G = () => root.MobileParserGeo;

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const MODE_KEY = 'viperMobileParserLocMode';   // 'table' = table; anything else = map
    const PREF_KEY = 'viperMobileParserMap';       // tool + settings (no positions, no times)
    const MIN = 60000, HOUR = 3600000;
    const TOOLS = [
        ['places', 'Places', 'Places the phone kept returning to'],
        ['when', 'Where at a time', 'What the records show around a time you choose'],
        ['near', 'Near a spot', 'Times the records put the phone inside a circle you draw'],
        ['day', 'Day replay', 'Play back one day of location records'],
        ['layers', 'Layers', 'Photos with GPS, and messages and calls at the nearest location record'],
    ];
    const RADII = [25, 50, 100, 150, 250, 500, 1000, 2000];
    const PLACE_R = [50, 100, 200, 500];
    const WINS = [15, 30, 60, 180];
    const SPEEDS = [[1, '1 min per second'], [5, '5 min per second'], [15, '15 min per second'], [60, '1 hour per second']];
    const LGAPS = [5, 15, 30, 60];
    const SORTS = [['days', 'Days seen'], ['nights', 'Nights seen (00:00–05:59)'], ['dwell', 'Time in visits'], ['records', 'Records'], ['first', 'First seen']];
    const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const BUCKETS = 16;
    const HIT_PX = 7;
    const DAY_GAP = 30 * MIN;
    const MAP_PLACES = 100;
    const LIST_CAP = 400;
    const KIND_ICON = { message: '💬', call: '📞', media: '🖼️' };
    const KIND_WORD = { message: 'Message', call: 'Call', media: 'Photo' };

    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
    const hueOf = (b) => Math.round((220 + (b / (BUCKETS - 1)) * 170) % 360);
    const colOf = (b) => `hsl(${hueOf(b)}, 85%, 58%)`;
    const ll = (lat, lng) => `${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}`;
    const wrapLng = (x) => { let v = ((x + 180) % 360 + 360) % 360 - 180; if (v === -180 && x > 0) v = 180; return v; };

    /** First index i with arr[i].t >= ms. */
    function lowerBound(arr, ms) {
        let lo = 0, hi = arr.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].t < ms) lo = mid + 1; else hi = mid; }
        return lo;
    }
    function rangeOf(arr, from, to) {
        const out = [];
        for (let i = lowerBound(arr, from); i < arr.length && arr[i].t < to; i++) out.push(arr[i]);
        return out;
    }

    /** GPS stored with a media file, or null. 0,0 is reported separately (a placeholder, not a place). */
    function photoGps(r) {
        const g = r && r.src && r.src.gps;
        if (!g || typeof g !== 'object') return null;
        const la = +(g.lat != null ? g.lat : g.latitude);
        const lo = +(g.lon != null ? g.lon : (g.lng != null ? g.lng : g.longitude));
        if (!isFinite(la) || !isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return null;
        if (la === 0 && lo === 0) return { zero: true };
        return { lat: la, lng: lo };
    }

    const prevClick = UI.prototype._onClickExt;
    const prevChange = UI.prototype._onChangeExt;
    const prevSel = UI.prototype._sel;
    const PICK_THUMBS = 40;

    Object.assign(UI.prototype, {

        // ─── mode + preferences ─────────────────────────────────────────

        _locMode() { try { return localStorage.getItem(MODE_KEY) === 'table' ? 'table' : 'map'; } catch (_) { return 'map'; } },
        _isMap() { return this.st.view === 'list' && this.st.kind === 'location' && this._locMode() === 'map'; },

        _mapSegHtml() {
            const m = this._locMode() === 'map';
            return `<span class="mp-seg" title="How locations are shown">
                <button class="${m ? 'is-on' : ''}" data-mp-act="locmode" data-mode="map">🗺️ Map</button><button class="${m ? '' : 'is-on'}" data-mp-act="locmode" data-mode="table">☰ Table</button></span>`;
        },

        _mpst() {
            if (!this._mp) {
                let s = {};
                try { s = JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (_) { s = {}; }
                const L0 = s.layers || {};
                this._mp = {
                    tool: TOOLS.some(t => t[0] === s.tool) ? s.tool : 'places',
                    zone: typeof s.zone === 'string' && s.zone ? s.zone : 'UTC',
                    maxAcc: [50, 100, 500].includes(+s.maxAcc) ? +s.maxAcc : 0,
                    radius: PLACE_R.includes(+s.radius) ? +s.radius : 100,
                    sort: SORTS.some(x => x[0] === s.sort) ? s.sort : 'days',
                    win: WINS.includes(+s.win) ? +s.win : 30,
                    spotR: RADII.includes(+s.spotR) ? +s.spotR : 150,
                    overlap: s.overlap === true,
                    layers: { photos: !!L0.photos, msgs: !!L0.msgs, calls: !!L0.calls },
                    lgap: LGAPS.includes(+s.lgap) ? +s.lgap : 15,
                    speed: SPEEDS.some(x => x[0] === +s.speed) ? +s.speed : 5,
                    extId: null, place: null, whenMs: null, spot: null, from: '', to: '', day: null, dayT: null, view: null, pick: null, pass: null,
                };
            }
            return this._mp;
        },
        _mpSave() {
            const p = this._mpst();
            try {
                localStorage.setItem(PREF_KEY, JSON.stringify({ tool: p.tool, zone: p.zone, maxAcc: p.maxAcc, radius: p.radius, sort: p.sort, win: p.win,
                    spotR: p.spotR, overlap: p.overlap, layers: p.layers, lgap: p.lgap, speed: p.speed }));
            } catch (_) {}
        },

        /** Clock choices. cur = the zone in use (default: the map's own setting). */
        _zoneOptions(tz, cur) {
            const p = { zone: typeof cur === 'string' && cur ? cur : this._mpst().zone };
            let local = '';
            try { local = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { local = ''; }
            let all = [];
            try { all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []; } catch (_) { all = []; }
            let done = false;
            const opt = (v, label) => {
                const on = !done && v === p.zone;
                if (on) done = true;
                return `<option value="${esc(v)}" ${on ? 'selected' : ''}>${esc(label)}</option>`;
            };
            let h = opt('UTC', 'UTC');
            if (tz && tz.zone) h += opt(tz.zone, `Phone setting · ${tz.zone}`);
            if (local && local !== 'UTC' && (!tz || local !== tz.zone)) h += opt(local, `This computer · ${local}`);
            if (p.zone !== 'UTC' && (!tz || p.zone !== tz.zone) && p.zone !== local && !all.includes(p.zone)) h += opt(p.zone, p.zone);
            if (all.length) h += `<optgroup label="Every time zone">${all.filter(z => z !== 'UTC').map(z => opt(z, z)).join('')}</optgroup>`;
            return h;
        },

        // ─── paint ──────────────────────────────────────────────────────

        async _paintMap(main, ext, tok) {
            const ad = A();
            const p = this._mpst();
            this._closeViewer(true);
            this._mSideClear();
            if (p.extId !== ext.id) {
                Object.assign(p, { extId: ext.id, place: null, whenMs: null, spot: null, from: '', to: '', day: null, dayT: null, view: null, pick: null, pass: null });
                this._mLayData = null;
            }
            main.innerHTML = `
                <div class="mp-listwrap mp-mapwrap">
                    <div class="mp-listhead">
                        <h2>📍 Locations</h2>
                        <span class="mp-sub" data-mp-listcount>Loading…</span>
                        ${this._mapSegHtml()}
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter by time, place or source" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                        ${this._chipsHtml()}
                    </div>
                    <div class="mp-mtools">
                        <span class="mp-seg mp-mtabs">${TOOLS.map(t => `<button class="mp-mtab ${p.tool === t[0] ? 'is-on' : ''}" data-mp-act="geo-tool" data-tool="${t[0]}" title="${esc(t[2])}">${esc(t[1])}</button>`).join('')}</span>
                        <span class="mp-grow"></span>
                        <label class="mp-mopt" title="Clock used for every time on the map, the places and the replay">Clock
                            <select class="mp-msel" data-mp-geo="zone">${this._zoneOptions(null)}</select></label>
                        <label class="mp-mopt" title="Leave out records whose recorded accuracy is wider than this. Records with no accuracy are always shown.">Accuracy
                            <select class="mp-msel" data-mp-geo="acc">${[[0, 'Any'], [50, '≤ 50 m'], [100, '≤ 100 m'], [500, '≤ 500 m']].map(([v, l]) => `<option value="${v}" ${p.maxAcc === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
                        <button class="mp-btn" data-mp-act="geo-fit" title="Zoom to every record shown">Fit all</button>
                    </div>
                    <div class="mp-mbody">
                        <div class="mp-mmap" data-mp-mmap><div class="mp-mnomap">Reading…</div></div>
                        <div class="mp-mpanel" data-mp-mpanel></div>
                    </div>
                </div>`;
            this._g = null;
            this._mTz = null;
            this._paintDock([], 'Reading…');
            const res = await this.m.loadRecords(ext, 'location');
            if (tok !== this._paintTok) return;
            this._res = res;
            this._all = res.records || [];
            this._rows = this._all;
            this._listExt = ext;
            this._listKind = 'location';
            this._noteMap = null;
            const mapEl = main.querySelector('[data-mp-mmap]');
            if (res.state !== 'imported') {
                const text = res.state === 'error' ? (res.error || 'The list could not be read.') : ad.emptyStateText('location', res.state);
                main.querySelector('[data-mp-listcount]').textContent = res.state === 'not-parsed' ? 'not parsed' : res.state === 'zero' ? '0 returned' : '';
                mapEl.innerHTML = `<div class="mp-emptylist">${esc(text)}</div>`;
                this._rows = [];
                this._insCards = ad.insightsFor('location', [], ext, res.notes);
                this._paintDock(this._insCards);
                return;
            }
            try { this._mTz = await this.m.deviceTimeZone(ext); } catch (_) { this._mTz = null; }
            if (tok !== this._paintTok) return;
            const zs = main.querySelector('[data-mp-geo="zone"]');
            if (zs) zs.innerHTML = this._zoneOptions(this._mTz);
            if (!G()) { mapEl.innerHTML = '<div class="mp-emptylist">The map could not start. The Table view lists every record.</div>'; return; }
            const Lf = root.L;
            if (!Lf || typeof Lf.map !== 'function') {
                mapEl.innerHTML = '<div class="mp-mnomap">The map library did not load, so only the panel is shown. The Table view lists every record.</div>';
            } else {
                this._mapBuild(mapEl);
            }
            this._mapApply(!!(p.view && this._map));
        },

        _mapBuild(el) {
            const Lf = root.L;
            const p = this._mpst();
            el.innerHTML = '';
            const map = Lf.map(el, { zoomControl: true, attributionControl: true, worldCopyJump: false, minZoom: 2, maxZoom: 19, keyboard: false });
            const url = (root.VIPER_BASEMAP && root.VIPER_BASEMAP.dark) || 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png';
            Lf.tileLayer(url, { attribution: (root.VIPER_BASEMAP && root.VIPER_BASEMAP.attribution) || '&copy; OpenStreetMap &copy; CARTO', subdomains: 'abcd', maxZoom: 19 }).addTo(map);
            if (p.view && p.view.c) map.setView(p.view.c, p.view.z || 12);
            else map.setView([20, 0], 2);
            this._map = map;
            const cs = getComputedStyle(this.root || document.body);
            this._mAccent = (cs.getPropertyValue('--mp-accent') || '').trim() || '#22d3ee';
            // Dots: one canvas in its own pane (above lines and circles, below pins).
            map.createPane('mpDots');
            const pane = map.getPane('mpDots');
            pane.style.zIndex = 450;
            pane.style.pointerEvents = 'none';
            const cv = document.createElement('canvas');
            cv.className = 'mp-mcanvas';
            pane.appendChild(cv);
            this._mCv = cv;
            this._mOver = Lf.layerGroup().addTo(map);
            this._mSelLayer = Lf.layerGroup().addTo(map);
            const cluster = (r) => (typeof Lf.markerClusterGroup === 'function' ? Lf.markerClusterGroup({ showCoverageOnHover: false, maxClusterRadius: r, spiderfyOnMaxZoom: true }) : Lf.layerGroup());
            this._mPhGrp = cluster(36).addTo(map);
            this._mEstGrp = cluster(30).addTo(map);
            const legend = Lf.control({ position: 'bottomleft' });
            legend.onAdd = () => { const d = Lf.DomUtil.create('div', 'mp-mlegend'); Lf.DomEvent.disableClickPropagation(d); return d; };
            legend.addTo(map);
            this._mLegendEl = legend.getContainer();
            map.on('zoomstart', () => { if (this._mCv) this._mCv.style.visibility = 'hidden'; });
            map.on('moveend zoomend resize viewreset', () => this._mDrawSoon());
            map.on('click', (e) => this._mClick(e));
            map.on('mousemove', (e) => this._mHover(e));
            map.on('mouseout', () => { el.title = ''; });
            if (typeof ResizeObserver === 'function') {
                this._mRO = new ResizeObserver(() => {
                    if (!el.isConnected) { try { this._mRO.disconnect(); } catch (_) {} return; }
                    if (this._map) this._map.invalidateSize({ pan: false });
                });
                this._mRO.observe(el);
            }
        },

        _mapStop() {
            this._mSideClear();
            if (this._mPlayT) { clearInterval(this._mPlayT); this._mPlayT = null; }
            if (this._mRO) { try { this._mRO.disconnect(); } catch (_) {} this._mRO = null; }
            if (this._mRaf) { cancelAnimationFrame(this._mRaf); this._mRaf = null; }
            if (this._map) {
                try { if (this._mp) this._mp.view = { c: this._map.getCenter(), z: this._map.getZoom() }; } catch (_) {}
                try { this._map.remove(); } catch (_) {}
            }
            this._map = null;
            this._mCv = null; this._mOver = null; this._mSelLayer = null; this._mPhGrp = null; this._mEstGrp = null; this._mLegendEl = null;
            this._mHit = null; this._mPast = null; this._mNow = null;
            this._g = null;
            this._mLayTok = (this._mLayTok || 0) + 1;
        },

        // ─── data ───────────────────────────────────────────────────────

        /** Filter (text + day chip) → rows → points, index and clock. */
        _mapApply(keepView) {
            if (!this._listExt || !G()) return;
            const ad = A();
            const q = (this.st.filter || '').trim().toLowerCase();
            const day = this.st.day;
            this._rows = this._all.filter(r => (!q || r.search.indexOf(q) >= 0) && (!day || ad.dayOf(r) === day));
            const cnt = this._q('[data-mp-listcount]');
            if (cnt) cnt.textContent = this._rows.length === this._all.length
                ? `${this._all.length.toLocaleString()} record${this._all.length === 1 ? '' : 's'}`
                : `${this._rows.length.toLocaleString()} of ${this._all.length.toLocaleString()}`;
            this._mapCompute();
            if (this.st.selId && !this._g.byRid.has(this.st.selId)) this.st.selId = null;
            this._insCards = this._mapInsights();
            this._mLegend();
            this._mRefreshTool(false);
            this._mSelCircle();
            this._mLayersDraw();
            if (!keepView) this._mFit(false);
            else this._mDraw();
            this._paintDock(this._insCards, this._mLead());
        },

        _mapCompute() {
            const geo = G();
            const p = this._mpst();
            const ck = geo.clock(p.zone);
            const tp = geo.toPoints(this._rows, { maxAcc: p.maxAcc || null });
            const pts = tp.pts;
            const ix = geo.index(pts);
            let tMin = null, tMax = null;
            for (const x of ix.timed) {
                if (tMin == null || x.t < tMin) tMin = x.t;
                const e = geo.endOf(x);
                if (tMax == null || e > tMax) tMax = e;
            }
            const crs = root.L && root.L.CRS && root.L.CRS.EPSG3857;
            const span = (tMax - tMin) || 1;
            for (const x of pts) {
                if (crs) { const pp = crs.latLngToPoint(root.L.latLng(x.lat, x.lng), 0); x.px = pp.x; x.py = pp.y; }
                x.b = x.t == null ? -1 : Math.min(BUCKETS - 1, Math.floor(((x.t - tMin) / span) * BUCKETS));
            }
            this._g = { pts, ix, ck, tMin, tMax, accDropped: tp.accDropped, noAcc: tp.noAcc, visits: tp.visits,
                        untimed: pts.length - ix.timed.length, byRid: new Map(pts.map(x => [x.rid, x])), pl: null, plR: null, pidx: null };
            this._mFl = this.m.flagSet(this._listExt, 'locations');
        },

        _mPlaces() {
            const g = this._g;
            const p = this._mpst();
            if (!g.pl || g.plR !== p.radius) {
                g.pl = G().places(g.pts, { radius: p.radius, minRecords: 3, clock: g.ck });
                g.plR = p.radius;
                g.pidx = G().placeIndex(g.pl.places);
            }
            return g.pl;
        },

        _mIsFlagged(x) { return !!(this._mFl && x.rec.flag && this._mFl.has(String(x.rec.flag.key))); },

        /** Messages, calls and photos for the layers and the time lists (cached per extraction). */
        _mOtherData() {
            const ext = this._listExt;
            if (!ext) return Promise.resolve(null);
            if (this._mLayData && this._mLayData.key === ext.id) return this._mLayData.p;
            const p = (async () => {
                const out = { photos: [], zeroGps: 0, timed: [], noTime: { message: 0, call: 0 }, total: { message: 0, call: 0, media: 0 }, states: {} };
                for (const kind of ['message', 'call', 'media']) {
                    let res;
                    try { res = await this.m.loadRecords(ext, kind); } catch (_) { res = { state: 'error', records: [] }; }
                    out.states[kind] = res.state;
                    for (const r of (res.records || [])) {
                        out.total[kind]++;
                        if (kind === 'media') {
                            const gp = photoGps(r);
                            const ca = r.src && r.src.capturedAt;
                            const t = typeof ca === 'number' && isFinite(ca) ? ca : null;
                            if (gp && gp.zero) out.zeroGps++;
                            else if (gp) out.photos.push({ rec: r, lat: gp.lat, lng: gp.lng, t });
                            if (t != null) out.timed.push({ rec: r, kind, t });
                            continue;
                        }
                        const tm = r.time;
                        const t = tm && tm.basis === 'utc' && typeof tm.ms === 'number' && isFinite(tm.ms) ? tm.ms : null;
                        if (t == null) { out.noTime[kind]++; continue; }
                        out.timed.push({ rec: r, kind, t });
                    }
                }
                out.timed.sort((a, b) => a.t - b.t);
                return out;
            })();
            this._mLayData = { key: ext.id, p };
            return p;
        },

        _mOtherLine(o) {
            const r = o.rec;
            if (o.kind === 'message') return `${r.person || 'No name or number'}${r.cells.dir ? ' · ' + r.cells.dir : ''}: ${r.cells.preview || '(no text)'}`;
            if (o.kind === 'call') return [r.person || 'No name or number', r.cells.dir, r.cells.duration].filter(Boolean).join(' · ');
            return r.cells.name || 'Media file';
        },

        // ─── drawing ────────────────────────────────────────────────────

        _mDrawSoon() {
            if (this._mRaf) return;
            this._mRaf = requestAnimationFrame(() => { this._mRaf = null; this._mDraw(); });
        },

        _mDraw() {
            const map = this._map, cv = this._mCv, g = this._g;
            if (!map || !cv || !g) return;
            const Lf = root.L;
            const size = map.getSize();
            const dpr = root.devicePixelRatio || 1;
            if (cv.width !== Math.round(size.x * dpr) || cv.height !== Math.round(size.y * dpr)) {
                cv.width = Math.round(size.x * dpr); cv.height = Math.round(size.y * dpr);
                cv.style.width = size.x + 'px'; cv.style.height = size.y + 'px';
            }
            const tl = map.containerPointToLayerPoint([0, 0]);
            Lf.DomUtil.setPosition(cv, tl);
            cv.style.visibility = 'visible';
            const ctx = cv.getContext('2d');
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, size.x, size.y);
            const z = map.getZoom();
            const scale = map.options.crs.scale(z) / map.options.crs.scale(0);
            const origin = map.getPixelOrigin();
            const ox = origin.x + tl.x, oy = origin.y + tl.y;
            const W = size.x, H = size.y, M = 12;
            const n = g.pts.length;
            const xs = new Float32Array(n), ys = new Float32Array(n), idx = new Int32Array(n);
            const lists = Array.from({ length: BUCKETS + 1 }, () => []);
            let k = 0;
            for (const x of g.pts) {
                if (x.px == null) continue;
                const cx = x.px * scale - ox, cy = x.py * scale - oy;
                if (cx < -M || cy < -M || cx > W + M || cy > H + M) continue;
                xs[k] = cx; ys[k] = cy; idx[k] = x.i;
                lists[x.b + 1].push(k);
                k++;
            }
            this._mHit = { xs, ys, idx, n: k };
            const hi = this._mHi;
            const pass = (want) => {
                for (let b = 0; b <= BUCKETS; b++) {
                    const L0 = lists[b];
                    if (!L0.length) continue;
                    ctx.fillStyle = b === 0 ? '#8a8f98' : colOf(b - 1);
                    ctx.beginPath();
                    let any = false;
                    for (const j of L0) {
                        const x = g.pts[idx[j]];
                        if ((!hi || hi.has(x.rid)) !== want) continue;
                        const r = x.visit ? 5.5 : 3.2;
                        ctx.moveTo(xs[j] + r, ys[j]);
                        ctx.arc(xs[j], ys[j], r, 0, Math.PI * 2);
                        any = true;
                    }
                    if (any) ctx.fill();
                }
            };
            if (hi) { ctx.globalAlpha = 0.16; pass(false); }
            ctx.globalAlpha = 1;
            pass(true);
            // Visit outlines, flag rings, selection.
            ctx.lineWidth = 1.2;
            ctx.strokeStyle = 'rgba(255,255,255,0.85)';
            ctx.beginPath();
            for (let j = 0; j < k; j++) {
                const x = g.pts[idx[j]];
                if (!x.visit || (hi && !hi.has(x.rid))) continue;
                ctx.moveTo(xs[j] + 5.5, ys[j]); ctx.arc(xs[j], ys[j], 5.5, 0, Math.PI * 2);
            }
            ctx.stroke();
            if (this._mFl && this._mFl.size) {
                ctx.lineWidth = 2;
                ctx.strokeStyle = '#ef4444';
                ctx.beginPath();
                for (let j = 0; j < k; j++) {
                    const x = g.pts[idx[j]];
                    if (!this._mIsFlagged(x)) continue;
                    const r = (x.visit ? 5.5 : 3.2) + 3;
                    ctx.moveTo(xs[j] + r, ys[j]); ctx.arc(xs[j], ys[j], r, 0, Math.PI * 2);
                }
                ctx.stroke();
            }
            const sel = this.st.selId && g.byRid.get(this.st.selId);
            if (sel && sel.px != null) {
                const cx = sel.px * scale - ox, cy = sel.py * scale - oy;
                const r = (sel.visit ? 5.5 : 3.2) + 6;
                ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(0,0,0,0.6)';
                ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
                ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff';
                ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
            }
        },

        _mLegend() {
            const el = this._mLegendEl, g = this._g;
            if (!el || !g) return;
            const grad = `linear-gradient(90deg, ${[0, 4, 8, 12, 15].map(colOf).join(', ')})`;
            el.innerHTML = g.tMin != null ? `
                <div class="mp-mlegend-row"><span>${esc(g.ck.fmt(g.tMin))}</span><span class="mp-mgrad" style="background:${grad}"></span><span>${esc(g.ck.fmt(g.tMax))}</span></div>
                <div class="mp-mlegend-row mp-sub">Colour = time (${esc(g.ck.label)}) · large dot = visit · red ring = your flag${g.untimed ? ' · grey = no time recorded' : ''}</div>`
                : '<div class="mp-mlegend-row mp-sub">No record on the map has a time. Grey dots = no time recorded.</div>';
        },

        _mSelCircle() {
            const lay = this._mSelLayer, g = this._g;
            if (!lay || !g) return;
            lay.clearLayers();
            const x = this.st.selId && g.byRid.get(this.st.selId);
            if (x && x.acc != null && x.acc > 0) {
                root.L.circle([x.lat, x.lng], { radius: x.acc, color: '#ffffff', weight: 1, dashArray: '4 4', fillOpacity: 0.05, interactive: false }).addTo(lay);
            }
        },

        _mIcon(cls, html, w, h) {
            const W = w || 22, H = h || 22;
            return root.L.divIcon({ className: cls, html, iconSize: [W, H], iconAnchor: [W / 2, H / 2] });
        },

        _mFit(all) {
            const map = this._map, g = this._g;
            if (!map || !g || !g.pts.length) return;
            const n = g.pts.length;
            const lats = g.pts.map(x => x.lat).sort((a, b) => a - b);
            const lngs = g.pts.map(x => x.lng).sort((a, b) => a - b);
            const lo = (!all && n > 50) ? Math.floor(n * 0.01) : 0;
            const hi = (!all && n > 50) ? Math.ceil(n * 0.99) - 1 : n - 1;
            this._mFitBounds([[lats[lo], lngs[lo]], [lats[hi], lngs[hi]]]);
        },

        _mFitBounds(b, maxZoom) {
            const map = this._map;
            if (!map || !b) return;
            const [[a1, o1], [a2, o2]] = b;
            if (Math.abs(a1 - a2) < 1e-6 && Math.abs(o1 - o2) < 1e-6) map.setView([a1, o1], Math.min(maxZoom || 17, 16));
            else map.fitBounds(b, { padding: [36, 36], maxZoom: maxZoom || 17 });
            this._mDrawSoon();
        },

        _mFitHi(extra) {
            const g = this._g;
            if (!this._map || !g) return;
            const list = [];
            if (this._mHi) for (const rid of this._mHi) { const x = g.byRid.get(rid); if (x) list.push([x.lat, x.lng]); }
            for (const e of (extra || [])) list.push(e);
            if (!list.length) return;
            let a1 = 90, a2 = -90, o1 = 180, o2 = -180;
            for (const [a, o] of list) { a1 = Math.min(a1, a); a2 = Math.max(a2, a); o1 = Math.min(o1, o); o2 = Math.max(o2, o); }
            this._mFitBounds([[a1, o1], [a2, o2]]);
        },

        _mHitAt(cp) {
            const h = this._mHit, g = this._g;
            if (!h || !g) return null;
            const hi = this._mHi;
            let best = -1, bd = HIT_PX * HIT_PX, bestHi = false;
            for (let j = 0; j < h.n; j++) {
                const dx = h.xs[j] - cp.x, dy = h.ys[j] - cp.y;
                const d = dx * dx + dy * dy;
                if (d > HIT_PX * HIT_PX) continue;
                const isHi = !hi || hi.has(g.pts[h.idx[j]].rid);
                if (bestHi && !isHi) continue;
                if ((isHi && !bestHi) || d <= bd) { best = j; bd = d; bestHi = isHi; }
            }
            return best >= 0 ? g.pts[h.idx[best]] : null;
        },

        _mTip(x) {
            const ck = this._g.ck;
            return `${x.t != null ? ck.fmt(x.t, true) + ' (' + ck.label + ')' : 'No time recorded'} · ${x.visit ? 'Visit' : 'Point'}${x.acc != null ? ' · accuracy ' + Math.round(x.acc) + ' m' : ''}${this._mIsFlagged(x) ? ' · flagged' : ''}`;
        },

        _mClick(e) {
            const p = this._mpst();
            const hit = this._mHitAt(e.containerPoint);
            if (hit) return this._mSelect(hit.rid, false);
            if (p.tool === 'near') {
                p.spot = { lat: +e.latlng.lat.toFixed(6), lng: +wrapLng(e.latlng.lng).toFixed(6) };
                p.pass = null;
                this._mRefreshTool(false);
            }
        },

        _mHover(e) {
            const cp = e.containerPoint;
            if (this._mHovRaf) return;
            this._mHovRaf = requestAnimationFrame(() => {
                this._mHovRaf = null;
                if (!this._map) return;
                const hit = this._mHitAt(cp);
                const el = this._map.getContainer();
                el.style.cursor = hit ? 'pointer' : (this._mpst().tool === 'near' ? 'crosshair' : '');
                el.title = hit ? this._mTip(hit) : '';
            });
        },

        _mSelect(rid, pan) {
            const g = this._g;
            const x = g && g.byRid.get(rid);
            if (!x) return;
            if (this._mSideClear() && this._mpst().pick) this._mPanel(true);
            this.st.selId = rid;
            this.st.dockTab = 'rec';
            this._mSelCircle();
            if (pan && this._map && !this._map.getBounds().pad(-0.15).contains([x.lat, x.lng])) this._map.panTo([x.lat, x.lng]);
            this._mDraw();
            this._paintDock(this._insCards, this._mLead());
        },

        _mLead() {
            const g = this._g;
            if (!g) return '';
            return `${plural(g.pts.length, 'record', 'records')} on the map · times in ${g.ck.label}`;
        },

        // ─── tools: overlays ────────────────────────────────────────────

        _mRefreshTool(fit) {
            this._mOverlay();
            this._mPanel(false);
            this._mDraw();
            if (fit) this._mFitHi(this._mFitExtra());
        },

        _mFitExtra() {
            const p = this._mpst();
            if (p.tool === 'near' && p.spot) {
                const d = p.spotR / 111320;
                return [[p.spot.lat - d, p.spot.lng - d / Math.max(0.2, Math.cos(p.spot.lat * Math.PI / 180))],
                        [p.spot.lat + d, p.spot.lng + d / Math.max(0.2, Math.cos(p.spot.lat * Math.PI / 180))]];
            }
            return [];
        },

        /** Compute the active tool's result and draw its overlay. Sets the highlight set. */
        _mOverlay() {
            const g = this._g;
            if (!g) return;
            const geo = G(), p = this._mpst(), Lf = root.L;
            const over = this._mOver;
            if (over) over.clearLayers();
            this._mPast = null; this._mNow = null;
            this._mHi = null;
            const acc = this._mAccent || '#22d3ee';
            if (p.tool === 'places') {
                const pl = this._mPlaces();
                const sel = p.place ? pl.places.find(x => x.id === p.place) : null;
                if (p.place && !sel) p.place = null;
                if (over) {
                    const marked = this._mSortedPlaces().slice(0, MAP_PLACES);
                    if (sel && marked.indexOf(sel) < 0) marked.push(sel);
                    for (const x of marked) {
                        Lf.circle([x.lat, x.lng], { radius: x.r, color: x === sel ? '#ffffff' : acc, weight: x === sel ? 2 : 1, fillOpacity: 0.07, interactive: false }).addTo(over);
                        Lf.marker([x.lat, x.lng], { icon: this._mIcon('mp-mpin', `<span class="mp-mpin-n ${x === sel ? 'is-on' : ''}">${x.id}</span>`, 24, 24), title: `Place ${x.id}`, keyboard: false })
                            .on('click', () => this._mPlaceSel(x.id)).addTo(over);
                    }
                }
                if (sel) this._mHi = new Set(sel.members.map(m => m.rid));
            } else if (p.tool === 'when') {
                this._mWhen = p.whenMs != null ? geo.whereAt(g.ix, p.whenMs, p.win * MIN) : null;
                const w = this._mWhen;
                if (w) {
                    const keep = [w.before, w.after].concat(w.inVisit).filter(Boolean);
                    this._mHi = new Set(keep.map(x => x.rid));
                    if (over) {
                        if (w.before && w.after) Lf.polyline([[w.before.lat, w.before.lng], [w.after.lat, w.after.lng]], { color: '#e5e7eb', weight: 2, dashArray: '6 6', interactive: false }).addTo(over);
                        if (w.before) Lf.marker([w.before.lat, w.before.lng], { icon: this._mIcon('mp-mwhen', 'Before', 54, 18), keyboard: false, zIndexOffset: 500 }).on('click', () => this._mSelect(w.before.rid)).addTo(over);
                        if (w.after) Lf.marker([w.after.lat, w.after.lng], { icon: this._mIcon('mp-mwhen', 'After', 54, 18), keyboard: false, zIndexOffset: 500 }).on('click', () => this._mSelect(w.after.rid)).addTo(over);
                        for (const v of w.inVisit) if (v.acc) Lf.circle([v.lat, v.lng], { radius: v.acc, color: acc, weight: 1, fillOpacity: 0.08, interactive: false }).addTo(over);
                    }
                }
            } else if (p.tool === 'near') {
                this._mNear = null;
                if (p.spot) {
                    const ck = g.ck;
                    const fr = p.from ? ck.dayRange(p.from) : null, to = p.to ? ck.dayRange(p.to) : null;
                    const nr = geo.near(g.pts, p.spot.lat, p.spot.lng, p.spotR, { splitMs: HOUR, overlap: p.overlap, from: fr ? fr[0] : null, to: to ? to[1] : null });
                    this._mNear = nr;
                    if (p.pass != null && !nr.passes[p.pass]) p.pass = null;
                    const hi = new Set();
                    const show = p.pass != null ? [nr.passes[p.pass]] : nr.passes;
                    for (const ps of show) for (const x of ps.recs) hi.add(x.rid);
                    if (p.pass != null) { const ps = nr.passes[p.pass]; if (ps.before) hi.add(ps.before.rid); if (ps.after) hi.add(ps.after.rid); }
                    this._mHi = hi;
                    if (over) {
                        Lf.circle([p.spot.lat, p.spot.lng], { radius: p.spotR, color: '#fbbf24', weight: 2, dashArray: '5 5', fillOpacity: 0.06, interactive: false }).addTo(over);
                        Lf.marker([p.spot.lat, p.spot.lng], { icon: this._mIcon('mp-mspot', '✛', 24, 24), draggable: true, keyboard: false, title: 'Drag to move the spot', zIndexOffset: 800 })
                            .on('dragend', (ev) => {
                                const q = ev.target.getLatLng();
                                p.spot = { lat: +q.lat.toFixed(6), lng: +wrapLng(q.lng).toFixed(6) };
                                p.pass = null;
                                this._mRefreshTool(false);
                            }).addTo(over);
                        if (p.pass != null) {
                            const ps = nr.passes[p.pass];
                            const first = ps.recs[0], last = ps.recs[ps.recs.length - 1];
                            if (ps.before) {
                                Lf.polyline([[ps.before.lat, ps.before.lng], [first.lat, first.lng]], { color: '#e5e7eb', weight: 2, dashArray: '6 6', interactive: false }).addTo(over);
                                Lf.marker([ps.before.lat, ps.before.lng], { icon: this._mIcon('mp-mwhen', 'Before', 54, 18), keyboard: false }).on('click', () => this._mSelect(ps.before.rid)).addTo(over);
                            }
                            if (ps.after) {
                                Lf.polyline([[last.lat, last.lng], [ps.after.lat, ps.after.lng]], { color: '#e5e7eb', weight: 2, dashArray: '6 6', interactive: false }).addTo(over);
                                Lf.marker([ps.after.lat, ps.after.lng], { icon: this._mIcon('mp-mwhen', 'After', 54, 18), keyboard: false }).on('click', () => this._mSelect(ps.after.rid)).addTo(over);
                            }
                        }
                    }
                }
            } else if (p.tool === 'day') {
                this._mDays = geo.daysOf(g.pts, g.ck);
                if (!p.day || !this._mDays.some(d => d.day === p.day)) { p.day = this._mDays.length ? this._mDays[this._mDays.length - 1].day : null; p.dayT = null; }
                const tr = p.day ? geo.dayTrack(g.pts, p.day, g.ck, DAY_GAP) : null;
                this._mTrack = tr;
                if (tr) {
                    if (p.dayT == null || p.dayT < tr.from || p.dayT >= tr.to) p.dayT = tr.pts.length ? Math.max(tr.from, tr.pts[0].t) : tr.from;
                    this._mHi = new Set(tr.pts.map(x => x.rid));
                    if (over) {
                        const segs = [], gaps = [];
                        let cur = [];
                        for (const lg of tr.legs) {
                            if (lg.gap) { if (cur.length > 1) segs.push(cur); cur = []; gaps.push([[lg.a.lat, lg.a.lng], [lg.b.lat, lg.b.lng]]); continue; }
                            if (!cur.length) cur.push([lg.a.lat, lg.a.lng]);
                            cur.push([lg.b.lat, lg.b.lng]);
                        }
                        if (cur.length > 1) segs.push(cur);
                        if (segs.length) Lf.polyline(segs, { color: '#94a3b8', weight: 2, opacity: 0.55, interactive: false }).addTo(over);
                        if (gaps.length) Lf.polyline(gaps, { color: '#94a3b8', weight: 2, opacity: 0.8, dashArray: '2 8', interactive: false }).addTo(over);
                        this._mPast = Lf.polyline([], { color: acc, weight: 3.5, opacity: 0.95, interactive: false }).addTo(over);
                        this._mNow = Lf.marker([0, 0], { icon: this._mIcon('mp-mnow', '', 18, 18), keyboard: false, interactive: false, zIndexOffset: 900 });
                    }
                }
            }
        },

        _mReplayPaint(fromSlider) {
            const p = this._mpst(), tr = this._mTrack, g = this._g;
            if (!tr || !g) return;
            const geo = G();
            const ms = p.dayT;
            const pos = geo.positionAt(tr.pts, ms);
            if (this._mPast) {
                const segs = [];
                let cur = [];
                for (const lg of tr.legs) {
                    if (lg.b.t > ms) break;
                    if (lg.gap) { if (cur.length > 1) segs.push(cur); cur = []; continue; }
                    if (!cur.length) cur.push([lg.a.lat, lg.a.lng]);
                    cur.push([lg.b.lat, lg.b.lng]);
                }
                if (cur.length > 1) segs.push(cur);
                this._mPast.setLatLngs(segs);
            }
            if (this._mNow && this._mOver) {
                if (pos) { this._mNow.setLatLng([pos.lat, pos.lng]); if (!this._mOver.hasLayer(this._mNow)) this._mNow.addTo(this._mOver); }
                else if (this._mOver.hasLayer(this._mNow)) this._mOver.removeLayer(this._mNow);
            }
            const sl = this._q('[data-mp-mslider]');
            if (sl && !fromSlider) sl.value = String(Math.round((ms - tr.from) / MIN));
            const rd = this._q('[data-mp-mread]');
            if (rd) {
                const ck = g.ck;
                let h = `<div class="mp-mstat"><b>${esc(ck.fmt(ms))}</b> <span class="mp-sub">${esc(ck.label)}</span></div>`;
                if (!pos) h += '<div class="mp-mnote">No location record yet on this day at this time.</div>';
                else {
                    const end = geo.endOf(pos);
                    if (pos.visit && pos.end != null && pos.end >= ms) {
                        h += `<div>Inside a recorded visit: ${esc(ck.fmt(pos.t))} → ${esc(ck.fmt(pos.end))} · ${esc(ll(pos.lat, pos.lng))}</div>`;
                    } else {
                        const since = ms - end;
                        h += `<div>Last record: ${esc(ck.fmt(end, true))}${since >= MIN ? ` (${esc(G().fmtSpan(since))} earlier)` : ''} · ${esc(ll(pos.lat, pos.lng))}${pos.acc != null ? ` · accuracy ${Math.round(pos.acc)} m` : ''}</div>`;
                        if (since > DAY_GAP) h += `<div class="mp-mnote">No location record for ${esc(G().fmtSpan(since))}. The marker stays at the last record; the records do not show where the phone went.</div>`;
                    }
                }
                rd.innerHTML = h;
            }
        },

        _mPlay(on) {
            const p = this._mpst();
            const want = on == null ? !this._mPlayT : !!on;
            if (this._mPlayT) { clearInterval(this._mPlayT); this._mPlayT = null; }
            if (want && this._mTrack) {
                const tr = this._mTrack;
                if (p.dayT >= tr.to - MIN) p.dayT = tr.from;
                this._mPlayT = setInterval(() => {
                    if (!this._mTrack || !this._isMap() || this._mpst().tool !== 'day') { this._mPlay(false); return; }
                    p.dayT = Math.min(this._mTrack.to - MIN, p.dayT + (p.speed * MIN) / 10);
                    this._mReplayPaint(false);
                    if (p.dayT >= this._mTrack.to - MIN) this._mPlay(false);
                }, 100);
            }
            const b = this._q('[data-mp-mplaybtn]');
            if (b) b.textContent = this._mPlayT ? '❚❚ Pause' : '▶ Play';
        },

        _mStep(dir) {
            const g = this._g, p = this._mpst();
            if (!g) return;
            if (p.tool === 'day' && this._mTrack && this._mTrack.pts.length) {
                this._mPlay(false);
                const list = this._mTrack.pts;
                let i = -1;
                for (let j = 0; j < list.length; j++) { if (list[j].t <= p.dayT) i = j; else break; }
                const at = i >= 0 && list[i].t === p.dayT;
                const j = dir > 0 ? i + 1 : (at ? i - 1 : i);
                const x = list[Math.max(0, Math.min(list.length - 1, j))];
                p.dayT = Math.max(this._mTrack.from, x.t);
                this._mReplayPaint(false);
                return this._mSelect(x.rid, true);
            }
            const T = g.ix.timed;
            if (!T.length) return;
            const cur = this.st.selId && g.byRid.get(this.st.selId);
            let i = cur ? T.indexOf(cur) : -1;
            i = i < 0 ? (dir > 0 ? 0 : T.length - 1) : Math.max(0, Math.min(T.length - 1, i + dir));
            this._mSelect(T[i].rid, true);
        },

        // ─── layers ─────────────────────────────────────────────────────

        async _mLayersDraw() {
            const p = this._mpst();
            const tok = this._mLayTok = (this._mLayTok || 0) + 1;
            if (this._mPhGrp) this._mPhGrp.clearLayers();
            if (this._mEstGrp) this._mEstGrp.clearLayers();
            this._mPh = new Map(); this._mEst = new Map();
            const L0 = p.layers;
            if (!L0.photos && !L0.msgs && !L0.calls) { this._mLayStat = null; this._mLayStatPaint(); return; }
            this._mLayStat = { loading: true };
            this._mLayStatPaint();
            let d = null;
            try { d = await this._mOtherData(); } catch (_) { d = null; }
            if (tok !== this._mLayTok || !this._g) return;
            const g = this._g, geo = G(), Lf = root.L;
            const stat = { photos: 0, zeroGps: d ? d.zeroGps : 0, media: d ? d.total.media : 0, kinds: {} };
            if (d && L0.photos) {
                for (const ph of d.photos) {
                    const key = ll(ph.lat, ph.lng);
                    let grp = this._mPh.get(key);
                    if (!grp) { grp = { key, lat: ph.lat, lng: ph.lng, items: [] }; this._mPh.set(key, grp); }
                    grp.items.push(ph);
                    stat.photos++;
                }
                if (this._mPhGrp) for (const grp of this._mPh.values()) {
                    Lf.marker([grp.lat, grp.lng], { icon: this._mIcon('mp-mph', `🖼️${grp.items.length > 1 ? `<b>${grp.items.length}</b>` : ''}`, 34, 22), keyboard: false, title: `${plural(grp.items.length, 'photo', 'photos')} (GPS stored in the file)` })
                        .on('click', () => {
                            p.pick = { type: 'photo', key: grp.key };
                            const first = grp.items[0].rec;
                            this._mSideSet({ kind: 'media', rid: first.recordId, rec: first }, false);
                        }).addTo(this._mPhGrp);
                }
            }
            const gap = p.lgap * MIN;
            for (const [kind, on] of [['message', L0.msgs], ['call', L0.calls]]) {
                if (!on || !d) continue;
                const s = { total: d.total[kind], noTime: d.noTime[kind], placed: 0, far: 0, state: d.states[kind] };
                for (const o of d.timed) {
                    if (o.kind !== kind) continue;
                    const na = geo.nearestAt(g.ix, o.t, gap);
                    if (!na.pt) { s.far++; continue; }
                    let grp = this._mEst.get(na.pt.rid);
                    if (!grp) { grp = { pt: na.pt, items: [] }; this._mEst.set(na.pt.rid, grp); }
                    grp.items.push({ o, gap: na.gap, side: na.side });
                    s.placed++;
                }
                stat.kinds[kind] = s;
            }
            if (this._mEstGrp) for (const grp of this._mEst.values()) {
                const nm = grp.items.filter(x => x.o.kind === 'message').length, nc = grp.items.length - nm;
                const html = `${nm ? `💬<b>${nm}</b>` : ''}${nc ? `📞<b>${nc}</b>` : ''}`;
                Lf.marker([grp.pt.lat, grp.pt.lng], { icon: this._mIcon('mp-mest', html, nm && nc ? 66 : 40, 22), keyboard: false, title: 'Estimated: drawn at the nearest location record in time' })
                    .on('click', () => { p.pick = { type: 'est', rid: grp.pt.rid }; this._mPanel(false); }).addTo(this._mEstGrp);
            }
            this._mLayStat = stat;
            this._mLayStatPaint();
            if (p.pick) this._mPanel(true);
        },

        _mLayStatPaint() {
            const el = this._q('[data-mp-mlstat]');
            if (!el) return;
            const s = this._mLayStat, p = this._mpst();
            if (!s) { el.innerHTML = '<div class="mp-sub">No layer is on.</div>'; return; }
            if (s.loading) { el.innerHTML = '<div class="mp-sub">Reading messages, calls and media…</div>'; return; }
            const rows = [];
            if (p.layers.photos) rows.push(`🖼️ ${plural(s.photos, 'media file', 'media files')} of ${s.media.toLocaleString()} carry GPS in the file${s.zeroGps ? `; ${s.zeroGps.toLocaleString()} more record 0, 0 and are left off the map` : ''}.`);
            for (const kind of ['message', 'call']) {
                const k = s.kinds[kind];
                if (!k) continue;
                const word = kind === 'message' ? ['message', 'messages'] : ['call', 'calls'];
                if (k.state === 'not-parsed') { rows.push(`${KIND_ICON[kind]} ${word[1][0].toUpperCase() + word[1].slice(1)} were not parsed for this extraction.`); continue; }
                rows.push(`${KIND_ICON[kind]} Placed ${k.placed.toLocaleString()} of ${plural(k.total, word[0], word[1])}. ${k.far.toLocaleString()} had no location record within ${p.lgap} min; ${k.noTime.toLocaleString()} had no UTC time.`);
            }
            el.innerHTML = rows.map(r => `<div class="mp-mstat">${esc(r)}</div>`).join('');
        },

        // ─── panel ──────────────────────────────────────────────────────

        _mPanel(keep) {
            const el = this._q('[data-mp-mpanel]');
            if (!el || !this._g) return;
            const top = keep ? el.scrollTop : 0;
            const p = this._mpst();
            const tok = this._mPanelTok = (this._mPanelTok || 0) + 1;
            let h = this._mPickHtml();
            if (p.tool === 'places') h += this._mPlacesHtml();
            else if (p.tool === 'when') h += this._mWhenHtml();
            else if (p.tool === 'near') h += this._mNearHtml();
            else if (p.tool === 'day') h += this._mDayHtml();
            else h += this._mLayersHtml();
            el.innerHTML = h;
            el.scrollTop = top;
            if (p.tool === 'day' && this._mTrack) {
                const sl = el.querySelector('[data-mp-mslider]');
                if (sl) sl.addEventListener('input', () => {
                    this._mPlay(false);
                    p.dayT = this._mTrack.from + (+sl.value) * MIN;
                    this._mReplayPaint(true);
                });
                this._mReplayPaint(false);
                this._mFillDayList(tok);
            }
            if (p.tool === 'when' && this._mWhen) this._mFillOthers(tok);
            if (p.tool === 'layers') this._mLayStatPaint();
            if (p.pick && p.pick.type === 'photo') this._mFillThumbs(el, tok);
        },

        _mClockLine() {
            const ck = this._g.ck;
            return `<div class="mp-sub mp-mclock">Times in ${esc(ck.label)}${ck.isUtc ? ' (as stored)' : ' (converted from the stored UTC)'}.</div>`;
        },

        _mRecRow(x, tag, extra) {
            const ck = this._g.ck;
            const time = x.t != null ? ck.fmt(x.t, true) + (x.visit && x.end != null ? ' → ' + ck.fmt(x.end, true) : '') : 'No time recorded';
            return `<button class="mp-mrow ${x.rid === this.st.selId ? 'is-sel' : ''}" data-mp-act="geo-sel" data-rid="${esc(x.rid)}">
                ${tag ? `<span class="mp-mtag">${esc(tag)}</span>` : ''}
                <span class="mp-mrow-t">${esc(time)}${extra ? ` · ${esc(extra)}` : ''}<br><span class="mp-sub">${x.visit ? 'Visit' : 'Point'} · ${esc(ll(x.lat, x.lng))}${x.acc != null ? ` · accuracy ${Math.round(x.acc)} m` : ''}${this._mIsFlagged(x) ? ' · 🚩' : ''}</span></span></button>`;
        },

        _mOtherRow(o, ref) {
            const ck = this._g.ck;
            const fmtS = G().fmtSpan;
            let rel = '';
            if (ref != null) {
                const d = o.t - ref;
                rel = Math.abs(d) < MIN ? ' · same minute' : ` · ${fmtS(Math.abs(d))} ${d < 0 ? 'before' : 'after'}`;
            }
            const on = this._mSide && this._mSide.rid === o.rec.recordId;
            return `<button class="mp-mrow ${on ? 'is-sel' : ''}" data-mp-act="geo-show" data-kind="${esc(o.kind)}" data-rid="${esc(o.rec.recordId)}" title="Show it in the panel on the right">
                <span class="mp-mtag">${KIND_ICON[o.kind]} ${esc(this._mKindWord(o.rec))}</span>
                <span class="mp-mrow-t">${esc(ck.fmt(o.t, true))}${esc(rel)}<br><span class="mp-sub">${esc(this._mOtherLine(o))}</span></span></button>`;
        },

        _mHist(vals, labels, titleFn) {
            const mx = Math.max(1, ...vals);
            return `<div class="mp-mhist">${vals.map((v, i) => `<span class="mp-mhbar" title="${esc(titleFn(i, v))}"><i style="height:${Math.round((v / mx) * 100)}%"></i><em>${esc(labels[i])}</em></span>`).join('')}</div>`;
        },

        _mSortedPlaces() {
            const pl = this._mPlaces(), p = this._mpst();
            const list = pl.places.slice();
            const f = { days: (a, b) => b.days - a.days, nights: (a, b) => b.nights - a.nights, dwell: (a, b) => b.dwellMs - a.dwellMs,
                        records: (a, b) => b.n - a.n, first: (a, b) => (a.first == null ? Infinity : a.first) - (b.first == null ? Infinity : b.first) }[p.sort];
            list.sort((a, b) => f(a, b) || (a.id - b.id));
            return list;
        },

        _mPlaceSel(id) {
            const p = this._mpst();
            if (p.tool !== 'places') { p.tool = 'places'; this._mpSave(); this._mTabs(); }
            p.place = id || null;
            this._mRefreshTool(!!id);
            if (!id) this._mFit(false);
        },

        _mPlacesHtml() {
            const p = this._mpst(), g = this._g, ck = g.ck, geo = G();
            const pl = this._mPlaces();
            const sel = p.place ? pl.places.find(x => x.id === p.place) : null;
            const how = `<details class="mp-how"><summary>How computed</summary><div>Records are put on a grid of ${esc(geo.fmtDist(pl.radius))} cells. The busiest cell and its 8 neighbours form a place, then the next busiest free cell. Groups with fewer than ${pl.minRecords} records and no visit are left out (${pl.unplaced.toLocaleString()} records). Places are numbered by record count (1 = most) and are never named. Hours count each clock hour (${esc(ck.label)}) with a record or inside a visit, once per day. A night is a calendar day with a record or a visit between 00:00 and 05:59.</div></details>`;
            if (sel) {
                const fl = sel.members.filter(x => this._mIsFlagged(x)).length;
                const visits = sel.members.filter(x => x.visit).length;
                const hours = Array.from({ length: 24 }, (_, i) => (i % 3 === 0 ? String(i).padStart(2, '0') : ''));
                return `<div class="mp-msec">
                    <div class="mp-mhead"><button class="mp-link" data-mp-act="geo-place" data-n="0">← All places</button><b>Place ${sel.id}</b></div>
                    ${this._mClockLine()}
                    ${this._kv([
                        ['Centre', ll(sel.lat, sel.lng)],
                        ['Spread', `90% of its records are within ${geo.fmtDist(sel.r)} of the centre`],
                        ['Records', `${sel.n.toLocaleString()}${sel.visits ? ` (${plural(sel.visits, 'visit', 'visits')})` : ''}`],
                        ['Time in visits', sel.visits ? geo.fmtSpan(sel.dwellMs) : 'No visit recorded here'],
                        ['First record', sel.first != null ? ck.fmt(sel.first) : 'No time recorded'],
                        ['Last record', sel.last != null ? ck.fmt(sel.last) : 'No time recorded'],
                        ['Days with a record', sel.days.toLocaleString()],
                        ['Nights (00:00–05:59)', sel.nights.toLocaleString()],
                    ])}
                    <div class="mp-mh">Hour of day (${esc(ck.label)})</div>
                    ${this._mHist(sel.hours, hours, (i, v) => `${String(i).padStart(2, '0')}:00–${String(i).padStart(2, '0')}:59 · ${v} day${v === 1 ? '' : 's'} with a record`)}
                    <div class="mp-mh">Day of week</div>
                    ${this._mHist(sel.weekdays, WEEKDAYS, (i, v) => `${WEEKDAYS[i]} · ${v} day${v === 1 ? '' : 's'} with a record`)}
                    ${sel.dayList.length ? `<div class="mp-mh">Days (replay one)</div><div class="mp-mdays">${sel.dayList.slice(-120).map(d => `<button class="mp-mchip" data-mp-act="geo-day-go" data-day="${esc(d)}">${esc(d)}</button>`).join('')}${sel.dayList.length > 120 ? `<span class="mp-sub">Latest 120 of ${sel.dayList.length.toLocaleString()} shown.</span>` : ''}</div>` : ''}
                    <div class="mp-mbtns">
                        ${visits ? `<button class="mp-btn" data-mp-act="geo-flag-place" data-n="${sel.id}" data-what="visits">Flag the ${plural(visits, 'visit', 'visits')} here</button>` : ''}
                        <button class="mp-btn" data-mp-act="geo-flag-place" data-n="${sel.id}" data-what="all">Flag all ${plural(sel.n, 'record', 'records')} here</button>
                        ${fl ? `<button class="mp-link" data-mp-act="geo-unflag-place" data-n="${sel.id}">Remove the ${fl.toLocaleString()} flag${fl === 1 ? '' : 's'} here</button>` : ''}
                        <button class="mp-btn" data-mp-act="geo-spot-place" data-n="${sel.id}" title="Open Near a spot with this place as the circle">Use as spot</button>
                    </div>
                    ${how}
                </div>`;
            }
            const list = this._mSortedPlaces();
            return `<div class="mp-msec">
                <div class="mp-mrowf">
                    <label class="mp-mopt">Radius <select class="mp-msel" data-mp-geo="radius">${PLACE_R.map(r => `<option value="${r}" ${p.radius === r ? 'selected' : ''}>${r} m</option>`).join('')}</select></label>
                    <label class="mp-mopt">Sort <select class="mp-msel" data-mp-geo="sort">${SORTS.map(([v, l]) => `<option value="${v}" ${p.sort === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
                </div>
                ${this._mClockLine()}
                ${list.length ? `<div class="mp-sub">${plural(list.length, 'place', 'places')}. Numbered by record count; the software does not name places.${list.length > MAP_PLACES ? ` The first ${MAP_PLACES} in this order are marked on the map.` : ''}</div>` : `<div class="mp-mnote">No group of ${pl.minRecords} or more records within ${esc(geo.fmtDist(pl.radius))}. Try a wider radius.</div>`}
                <div class="mp-mlist">${list.slice(0, LIST_CAP).map(x => { const hx = Math.max(1, ...x.hours); return `
                    <button class="mp-mrow" data-mp-act="geo-place" data-n="${x.id}">
                        <span class="mp-mnum">${x.id}</span>
                        <span class="mp-mrow-t"><b>${plural(x.days, 'day', 'days')}</b> · ${plural(x.nights, 'night', 'nights')} · ${plural(x.n, 'record', 'records')}${x.visits ? ` · ${esc(geo.fmtSpan(x.dwellMs))} in visits` : ''}
                            <br><span class="mp-sub">${x.first != null ? `${esc(ck.fmt(x.first))} → ${esc(ck.fmt(x.last))}` : 'No time recorded'}</span></span>
                        <span class="mp-mspark" title="Hour of day, 00 to 23">${x.hours.map(v => `<i style="height:${Math.round((v / hx) * 100)}%"></i>`).join('')}</span>
                    </button>`; }).join('')}</div>
                ${list.length > LIST_CAP ? `<div class="mp-sub">${LIST_CAP} of ${list.length.toLocaleString()} listed.</div>` : ''}
                ${how}
            </div>`;
        },

        _mWhenHtml() {
            const p = this._mpst(), g = this._g, ck = g.ck, geo = G();
            const w = this._mWhen;
            const sel = this.st.selId && g.byRid.get(this.st.selId);
            let res = '';
            if (!g.ix.timed.length) res = '<div class="mp-mnote">No record on the map has a time.</div>';
            else if (!w) res = '<div class="mp-sub">Choose a date and time.</div>';
            else {
                const parts = [];
                if (w.inVisit.length) parts.push(`<div class="mp-mstat">Inside ${plural(w.inVisit.length, 'recorded visit', 'recorded visits')} at this time.</div>${w.inVisit.map(v => this._mRecRow(v, 'Visit')).join('')}`);
                parts.push(w.before ? this._mRecRow(w.before, 'Before', w.gapBefore < MIN ? 'same minute' : `${geo.fmtSpan(w.gapBefore)} earlier`) : '<div class="mp-mnote">No location record before this time.</div>');
                parts.push(w.after ? this._mRecRow(w.after, 'After', w.gapAfter < MIN ? 'same minute' : `${geo.fmtSpan(w.gapAfter)} later`) : '<div class="mp-mnote">No location record after this time.</div>');
                parts.push(w.within
                    ? `<div class="mp-mstat">A location record falls within ±${p.win} min of this time.</div>`
                    : `<div class="mp-mnote">No location record within ±${p.win} min of this time. The records do not show where the phone was at this moment; the nearest records are shown.</div>`);
                if (w.before && w.after) parts.push(`<div class="mp-sub">The records before and after are ${esc(geo.fmtDist(w.between))} apart and ${esc(geo.fmtSpan(Math.max(0, w.betweenMs)))} apart in time. VIPER does not estimate a position between records.</div>`);
                parts.push(`<div class="mp-mh">Other records within ±${p.win} min</div><div data-mp-mothers><div class="mp-sub">Reading messages, calls and photos…</div></div>`);
                res = parts.join('');
            }
            return `<div class="mp-msec">
                <div class="mp-mrowf">
                    <input type="datetime-local" class="mp-minput" data-mp-geo="when" value="${p.whenMs != null ? esc(ck.toInput(p.whenMs)) : ''}" title="Date and time in ${esc(ck.label)}">
                    <label class="mp-mopt">± <select class="mp-msel" data-mp-geo="win">${WINS.map(v => `<option value="${v}" ${p.win === v ? 'selected' : ''}>${v < 60 ? v + ' min' : v / 60 + ' h'}</option>`).join('')}</select></label>
                </div>
                ${this._mClockLine()}
                <div class="mp-mbtns"><button class="mp-btn" data-mp-act="geo-when-sel" ${sel && sel.t != null ? '' : 'disabled'}>Use the selected record's time</button></div>
                ${g.tMin != null ? `<div class="mp-sub">Records on the map run from ${esc(ck.fmt(g.tMin))} to ${esc(ck.fmt(g.tMax))}.</div>` : ''}
                ${res}
                <details class="mp-how"><summary>How computed</summary><div>Before = the latest record (or end of a visit) at or before the time; After = the first record at or after it. Distances are straight lines between the recorded positions. The window only decides whether a record counts as near in time; it moves nothing.</div></details>
            </div>`;
        },

        async _mFillOthers(tok) {
            const slot = this._q('[data-mp-mothers]');
            const w = this._mWhen, p = this._mpst();
            if (!slot || !w) return;
            let d = null;
            try { d = await this._mOtherData(); } catch (_) { d = null; }
            if (tok !== this._mPanelTok || !slot.isConnected) return;
            if (!d) { slot.innerHTML = '<div class="mp-sub">Messages, calls and media could not be read.</div>'; return; }
            const win = p.win * MIN;
            const list = rangeOf(d.timed, w.ms - win, w.ms + win + 1);
            const photoNote = list.some(o => o.kind === 'media') ? '<div class="mp-sub">Photo times come from the import index (the captured date, converted with the importing computer\'s time zone). Check the EXIF in Media.</div>' : '';
            slot.innerHTML = list.length
                ? list.slice(0, 200).map(o => this._mOtherRow(o, w.ms)).join('') + (list.length > 200 ? `<div class="mp-sub">200 of ${list.length.toLocaleString()} listed.</div>` : '') + photoNote
                : '<div class="mp-sub">0 messages, calls or timed photos in this window.</div>';
        },

        _mNearHtml() {
            const p = this._mpst(), g = this._g, ck = g.ck, geo = G();
            const nr = this._mNear;
            const sel = this.st.selId && g.byRid.get(this.st.selId);
            let res = '';
            if (!p.spot) res = '<div class="mp-sub">Click the map to set the spot.</div>';
            else if (nr) {
                const parts = [];
                const inside = new Set();
                for (const ps of nr.passes) for (const x of ps.recs) inside.add(x);
                const fl = Array.from(inside).filter(x => this._mIsFlagged(x)).length;
                const dated = p.from || p.to;
                parts.push(nr.passes.length
                    ? `<div class="mp-mstat"><b>${plural(nr.passes.length, 'pass', 'passes')}</b> · ${plural(nr.inside, 'record', 'records')} inside ${esc(geo.fmtDist(nr.radius))}${dated ? ' in these dates' : ''}</div>`
                    : `<div class="mp-mnote">No timed location record inside ${esc(geo.fmtDist(nr.radius))} of this spot${dated ? ' in these dates' : ''}. That is not the same as the phone never being there: only recorded positions are checked.</div>`);
                if (nr.untimedInside) parts.push(`<div class="mp-sub">${plural(nr.untimedInside, 'record', 'records')} inside have no time and are not in a pass.</div>`);
                if (nr.overlapOnly) parts.push(`<div class="mp-sub">${plural(nr.overlapOnly, 'more record is', 'more records are')} outside the circle, but the recorded accuracy circle reaches it. Tick the box to count them.</div>`);
                if (inside.size) parts.push(`<div class="mp-mbtns"><button class="mp-btn" data-mp-act="geo-flag-near">Flag these ${plural(inside.size, 'record', 'records')}</button>${fl ? `<button class="mp-link" data-mp-act="geo-unflag-near">Remove the ${fl.toLocaleString()} flag${fl === 1 ? '' : 's'}</button>` : ''}</div>`);
                parts.push(`<div class="mp-mlist">${nr.passes.slice(0, LIST_CAP).map((ps, i) => {
                    const span = ps.leave - ps.arrive;
                    const same = ck.dayKey(ps.arrive) === ck.dayKey(ps.leave);
                    const on = p.pass === i;
                    let more = '';
                    if (on) {
                        const line = (x, word, ms) => x
                            ? this._mRecRow(x, word, `${geo.fmtDist(geo.dist(p.spot.lat, p.spot.lng, x.lat, x.lng))} from the spot · ${geo.fmtSpan(Math.max(0, ms))} ${word === 'Before' ? 'before the first record inside' : 'after the last record inside'}`)
                            : `<div class="mp-sub">No location record ${word === 'Before' ? 'before' : 'after'} this pass.</div>`;
                        const pr = ps.recs;
                        more = `<div class="mp-mpass-d">
                            ${line(ps.before, 'Before', ps.before ? ps.arrive - geo.endOf(ps.before) : 0)}
                            ${line(ps.after, 'After', ps.after ? ps.after.t - ps.leave : 0)}
                            <div class="mp-mbtns"><button class="mp-btn" data-mp-act="geo-flag-pass" data-n="${i}">Flag the ${plural(pr.length, 'record', 'records')} in this pass</button></div>
                            ${pr.slice(0, 60).map(x => this._mRecRow(x, '', `${geo.fmtDist(geo.dist(p.spot.lat, p.spot.lng, x.lat, x.lng))} from the spot`)).join('')}
                            ${pr.length > 60 ? `<div class="mp-sub">60 of ${pr.length.toLocaleString()} listed.</div>` : ''}
                        </div>`;
                    }
                    return `<div class="mp-mpass ${on ? 'is-on' : ''}">
                        <button class="mp-mrow" data-mp-act="geo-pass" data-n="${i}">
                            <span class="mp-mnum">${i + 1}</span>
                            <span class="mp-mrow-t"><b>${esc(ck.fmt(ps.arrive))}${span >= MIN ? ` → ${esc(same ? ck.hm(ps.leave) : ck.fmt(ps.leave))}` : ''}</b> · ${span >= MIN ? esc(geo.fmtSpan(span)) + ' between first and last record' : 'one moment'}
                                <br><span class="mp-sub">${plural(ps.recs.length, 'record', 'records')} · closest ${esc(geo.fmtDist(ps.minDist))}${ps.overlapOnly ? ` · ${ps.overlapOnly} by accuracy only` : ''}</span></span>
                        </button>${more}</div>`;
                }).join('')}</div>`);
                if (nr.passes.length > LIST_CAP) parts.push(`<div class="mp-sub">${LIST_CAP} of ${nr.passes.length.toLocaleString()} passes listed.</div>`);
                res = parts.join('');
            }
            return `<div class="mp-msec">
                <div class="mp-sub">Click the map to set the spot, drag the ✛ to move it, or type a position.</div>
                <div class="mp-mrowf">
                    <input type="text" class="mp-minput" data-mp-geo="spot" placeholder="latitude, longitude" value="${p.spot ? esc(p.spot.lat.toFixed(6) + ', ' + p.spot.lng.toFixed(6)) : ''}" spellcheck="false" autocomplete="off">
                    <label class="mp-mopt">Radius <select class="mp-msel" data-mp-geo="spotr">${RADII.map(r => `<option value="${r}" ${p.spotR === r ? 'selected' : ''}>${esc(geo.fmtDist(r))}</option>`).join('')}</select></label>
                </div>
                <div class="mp-mrowf">
                    <label class="mp-mopt">From <input type="date" class="mp-minput" data-mp-geo="from" value="${esc(p.from)}"></label>
                    <label class="mp-mopt">To <input type="date" class="mp-minput" data-mp-geo="to" value="${esc(p.to)}"></label>
                </div>
                <label class="mp-mchk"><input type="checkbox" data-mp-geo="overlap" ${p.overlap ? 'checked' : ''}> Also count records whose accuracy circle reaches the spot</label>
                <div class="mp-mbtns">
                    <button class="mp-btn" data-mp-act="geo-spot-sel" ${sel ? '' : 'disabled'}>Use the selected record</button>
                    ${p.spot ? '<button class="mp-link" data-mp-act="geo-spot-clear">Clear the spot</button>' : ''}
                </div>
                ${this._mClockLine()}
                ${res}
                <details class="mp-how"><summary>How computed</summary><div>A pass is a run of timed records inside the circle. It ends at the first record outside, or when two records inside are more than 1 hour apart. Arrive and leave are the first and last record times inside the circle, not the moments the phone crossed it. Before and After are the records just outside the pass. Dates are calendar days in ${esc(ck.label)}. Distances are straight lines from the spot to the recorded position.</div></details>
            </div>`;
        },

        _mDayHtml() {
            const p = this._mpst(), g = this._g, ck = g.ck, geo = G();
            const days = this._mDays || [];
            const tr = this._mTrack;
            if (!days.length || !tr) return `<div class="mp-msec">${this._mClockLine()}<div class="mp-mnote">No timed location record to replay.</div></div>`;
            const i = days.findIndex(d => d.day === p.day);
            const max = Math.round((tr.to - tr.from) / MIN);
            return `<div class="mp-msec">
                <div class="mp-mrowf">
                    <button class="mp-btn" data-mp-act="geo-day-prev" ${i <= 0 ? 'disabled' : ''} title="Previous day with records">◀</button>
                    <select class="mp-msel mp-grow" data-mp-geo="day">${days.map(d => `<option value="${esc(d.day)}" ${d.day === p.day ? 'selected' : ''}>${esc(d.day)} · ${plural(d.n, 'record', 'records')}</option>`).join('')}</select>
                    <button class="mp-btn" data-mp-act="geo-day-next" ${i >= days.length - 1 ? 'disabled' : ''} title="Next day with records">▶</button>
                </div>
                ${this._mClockLine()}
                <div class="mp-mplay">
                    <button class="mp-btn mp-btn-accent" data-mp-act="geo-play" data-mp-mplaybtn title="Space">${this._mPlayT ? '❚❚ Pause' : '▶ Play'}</button>
                    <select class="mp-msel" data-mp-geo="speed">${SPEEDS.map(([v, l]) => `<option value="${v}" ${p.speed === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
                </div>
                <input type="range" class="mp-mslider" data-mp-mslider min="0" max="${max}" step="1" value="${Math.round((p.dayT - tr.from) / MIN)}" title="Time of day (← → step between records)">
                <div class="mp-mslider-l"><span>00:00</span><span>12:00</span><span>24:00</span></div>
                <div class="mp-mread" data-mp-mread></div>
                <div class="mp-mstat">${plural(tr.pts.length, 'record', 'records')} · ${esc(geo.fmtDist(tr.distM))} along straight lines between records (not a route) · ${plural(tr.gaps.length, 'stretch', 'stretches')} over 30 min with no record</div>
                ${tr.gaps.length ? `<div class="mp-mh">Stretches with no location record</div>${tr.gaps.slice(0, 40).map(x => `<button class="mp-mrow" data-mp-act="geo-dayt" data-t="${x.from}">
                    <span class="mp-mtag">Gap</span><span class="mp-mrow-t">${esc(ck.hm(x.from))} → ${esc(x.edge === 'end' ? '24:00' : ck.hm(x.to))} · ${esc(geo.fmtSpan(x.ms))}${x.d != null && x.a && x.b ? ` · ${esc(geo.fmtDist(x.d))} between the records either side` : ''}</span></button>`).join('')}` : ''}
                <div class="mp-mh">The day in order</div>
                <div class="mp-mlist" data-mp-mdaylist><div class="mp-sub">Reading…</div></div>
                <details class="mp-how"><summary>How computed</summary><div>The day is the calendar day in ${esc(ck.label)}. The marker sits at the last record at or before the slider time; it does not move between records. Solid lines join records less than 30 minutes apart; dotted lines mark longer stretches with no record. Lines are straight between recorded positions, not the path taken.</div></details>
            </div>`;
        },

        async _mFillDayList(tok) {
            const slot = this._q('[data-mp-mdaylist]');
            const tr = this._mTrack;
            if (!slot || !tr) return;
            const ck = this._g.ck;
            let d = null;
            try { d = await this._mOtherData(); } catch (_) { d = null; }
            if (tok !== this._mPanelTok || !slot.isConnected) return;
            const items = tr.pts.map(x => ({ t: x.t, x }));
            if (d) for (const o of rangeOf(d.timed, tr.from, tr.to)) items.push({ t: o.t, o });
            items.sort((a, b) => a.t - b.t);
            const rows = items.slice(0, LIST_CAP).map(it => {
                if (it.x) {
                    const x = it.x;
                    const tm = ck.dayKey(x.t) === tr.day ? ck.hm(x.t) : ck.fmt(x.t);
                    return `<button class="mp-mrow ${x.rid === this.st.selId ? 'is-sel' : ''}" data-mp-act="geo-dayt" data-t="${Math.max(tr.from, x.t)}" data-rid="${esc(x.rid)}">
                        <span class="mp-mtag">📍 ${x.visit ? 'Visit' : 'Point'}</span><span class="mp-mrow-t">${esc(tm)}${x.visit && x.end != null ? ' → ' + esc(ck.dayKey(x.end) === tr.day ? ck.hm(x.end) : ck.fmt(x.end)) : ''} · ${esc(ll(x.lat, x.lng))}${this._mIsFlagged(x) ? ' · 🚩' : ''}</span></button>`;
                }
                return this._mOtherRow(it.o, null);
            }).join('');
            slot.innerHTML = rows + (items.length > LIST_CAP ? `<div class="mp-sub">${LIST_CAP} of ${items.length.toLocaleString()} listed.</div>` : '')
                + (d ? '' : '<div class="mp-sub">Messages, calls and media could not be read.</div>');
        },

        _mLayersHtml() {
            const p = this._mpst();
            const L0 = p.layers;
            return `<div class="mp-msec">
                <label class="mp-mchk"><input type="checkbox" data-mp-geo="lay-photos" ${L0.photos ? 'checked' : ''}> 🖼️ Photos at the GPS stored in the file</label>
                <label class="mp-mchk"><input type="checkbox" data-mp-geo="lay-msgs" ${L0.msgs ? 'checked' : ''}> 💬 Messages at the nearest location record (estimated)</label>
                <label class="mp-mchk"><input type="checkbox" data-mp-geo="lay-calls" ${L0.calls ? 'checked' : ''}> 📞 Calls at the nearest location record (estimated)</label>
                <label class="mp-mopt">Only when a location record is within <select class="mp-msel" data-mp-geo="lgap">${LGAPS.map(v => `<option value="${v}" ${p.lgap === v ? 'selected' : ''}>${v} min</option>`).join('')}</select></label>
                <div data-mp-mlstat></div>
                <div class="mp-mnote">Messages and calls have no position of their own. Each one is drawn at the location record nearest in time (within the limit) with a dashed outline, and the time gap is listed when you click it. Photos are drawn at the GPS position stored in the file. Click a marker or a listed item to see it in the panel on the right without leaving the map.</div>
                ${this._mClockLine()}
                <details class="mp-how"><summary>How computed</summary><div>For each message or call with a UTC time, the location record nearest in time is used: one inside a visit at that moment first, otherwise the closer of the records just before and just after. If that record is further away in time than the limit, the item is not placed. Only the location records shown on the map (filter and accuracy apply) are used.</div></details>
            </div>`;
        },

        _mPickHtml() {
            const p = this._mpst(), g = this._g;
            const pk = p.pick;
            if (!pk) return '';
            const ck = g.ck, geo = G();
            const close = '<button class="mp-x" data-mp-act="geo-pick-close" title="Close (Esc)">×</button>';
            if (pk.type === 'photo') {
                const grp = this._mPh && this._mPh.get(pk.key);
                if (!grp) return '';
                const vids = grp.items.filter(ph => this._mKindWord(ph.rec) === 'Video').length;
                const head = vids === grp.items.length ? plural(vids, 'video', 'videos') : vids ? `${plural(grp.items.length, 'media file', 'media files')}` : plural(grp.items.length, 'photo', 'photos');
                return `<div class="mp-msec mp-mpick">
                    <div class="mp-mhead"><b>${head} at ${esc(grp.key)}</b>${close}</div>
                    <div class="mp-sub">Position = GPS stored in the file. Click one to see it in the panel on the right${typeof this._blurOn === 'function' && this._blurOn() ? ' (Blur thumbnails is on: pictures stay blurred until you reveal them)' : ''}.</div>
                    ${grp.items.slice(0, 100).map((ph, i) => {
                        const on = this._mSide && this._mSide.rid === ph.rec.recordId;
                        const word = this._mKindWord(ph.rec);
                        return `<button class="mp-mrow ${on ? 'is-sel' : ''}" data-mp-act="geo-show" data-kind="media" data-rid="${esc(ph.rec.recordId)}">
                        ${i < PICK_THUMBS ? `<span class="mp-mthumb" data-mp-mthumb="${esc(ph.rec.recordId)}">${word === 'Video' ? '🎞️' : '🖼️'}</span>` : `<span class="mp-mtag">${word === 'Video' ? '🎞️' : '🖼️'} ${word}</span>`}<span class="mp-mrow-t">${esc(ph.rec.cells.name || 'Media file')}<br><span class="mp-sub">${ph.t != null ? `Captured ${esc(ck.fmt(ph.t))} (import index)` : (ph.rec.cells.created ? `Captured ${esc(ph.rec.cells.created)} (as stored)` : 'No captured date')}</span></span></button>`;
                    }).join('')}
                    ${grp.items.length > 100 ? `<div class="mp-sub">100 of ${grp.items.length.toLocaleString()} listed.</div>` : ''}
                </div>`;
            }
            const grp = this._mEst && this._mEst.get(pk.rid);
            if (!grp) return '';
            const x = grp.pt;
            const items = grp.items.slice().sort((a, b) => a.o.t - b.o.t);
            return `<div class="mp-msec mp-mpick">
                <div class="mp-mhead"><b>Estimated position: ${plural(items.length, 'item', 'items')}</b>${close}</div>
                <div class="mp-sub">These have no position of their own. They are drawn at this location record, the nearest in time:</div>
                ${this._mRecRow(x, 'Location')}
                ${items.slice(0, 150).map(it => {
                    const gapTxt = it.gap < MIN ? 'inside the record\'s time' : `${geo.fmtSpan(it.gap)} ${it.side === 'before' ? 'after' : 'before'} the location record`;
                    const on = this._mSide && this._mSide.rid === it.o.rec.recordId;
                    return `<button class="mp-mrow ${on ? 'is-sel' : ''}" data-mp-act="geo-show" data-kind="${esc(it.o.kind)}" data-rid="${esc(it.o.rec.recordId)}" title="Show it in the panel on the right">
                        <span class="mp-mtag">${KIND_ICON[it.o.kind]} ${esc(KIND_WORD[it.o.kind])}</span>
                        <span class="mp-mrow-t">${esc(ck.fmt(it.o.t, true))} · ${esc(gapTxt)}<br><span class="mp-sub">${esc(this._mOtherLine(it.o))}</span></span></button>`;
                }).join('')}
                ${items.length > 150 ? `<div class="mp-sub">150 of ${items.length.toLocaleString()} listed.</div>` : ''}
            </div>`;
        },

        _mTabs() {
            const p = this._mpst();
            for (const b of (this.root ? this.root.querySelectorAll('[data-mp-act="geo-tool"]') : [])) b.classList.toggle('is-on', b.getAttribute('data-tool') === p.tool);
        },

        _mToolSet(tool) {
            const p = this._mpst();
            if (!TOOLS.some(t => t[0] === tool)) return;
            this._mPlay(false);
            p.tool = tool;
            this._mpSave();
            this._mTabs();
            this._mRefreshTool(tool === 'day' || (tool === 'places' && !!p.place) || (tool === 'near' && !!p.spot) || (tool === 'when' && p.whenMs != null));
        },

        // ─── insights + record detail ───────────────────────────────────

        _mapInsights() {
            const ad = A(), g = this._g, geo = G(), p = this._mpst();
            const ck = g.ck;
            const base = ad.insightsFor('location', this._all, this._listExt, this._res && this._res.notes) || [];
            const cards = [];
            const pl = this._mPlaces();
            const top = pl.places[0];
            cards.push({
                id: 'geo-places', title: 'Places the phone returned to',
                text: top ? `${plural(pl.places.length, 'place', 'places')} with ${pl.minRecords} or more records close together (${geo.fmtDist(pl.radius)} grid). Place 1 has the most records (${top.n.toLocaleString()}), on ${plural(top.days, 'day', 'days')}. Places are numbered, not named.`
                    : `No group of ${pl.minRecords} or more records within ${geo.fmtDist(pl.radius)}.`,
                how: `Records are put on a grid of ${geo.fmtDist(pl.radius)} cells; the busiest cell and its 8 neighbours form a place, then the next busiest free cell. Days and nights are calendar days in ${ck.label}; a night is a day with a record or a visit between 00:00 and 05:59.`,
                action: top ? { type: 'geo-tool', tool: 'places', label: 'Show places' } : null,
            });
            const gp = geo.gapsOf(g.pts, 6 * HOUR, 3);
            if (gp.total) cards.push({
                id: 'geo-gaps', title: 'Longest stretches with no location record',
                text: gp.gaps.map(x => `${geo.fmtSpan(x.ms)} from ${ck.fmt(x.from)} to ${ck.fmt(x.to)}`).join('; ') + `. ${plural(gp.total, 'stretch', 'stretches')} of 6 hours or more in all (${ck.label}).`,
                how: 'Time between one record (or the end of a visit) and the next, when longer than 6 hours. A stretch with no record means the extraction holds no location for that time; it does not show where the phone was or whether it was on.',
                action: { type: 'geo-day', day: ck.dayKey(gp.gaps[0].from), label: 'Replay the day it starts' },
            });
            const shown = g.pts.length;
            const withAcc = shown - g.noAcc;
            const wide = g.pts.filter(x => x.acc != null && x.acc > 100).length;
            cards.push({
                id: 'geo-acc', title: 'Accuracy',
                text: `${withAcc.toLocaleString()} of ${plural(shown, 'record', 'records')} on the map carry an accuracy radius; ${wide.toLocaleString()} of them are wider than 100 m.${p.maxAcc ? ` ${plural(g.accDropped, 'record is', 'records are')} hidden by the accuracy setting (≤ ${p.maxAcc} m).` : ''}`,
                how: 'Accuracy is the radius the phone recorded with each position. The selected record shows it as a dashed circle. Records with no accuracy are always shown.',
                action: p.maxAcc ? { type: 'geo-acc', v: 0, label: 'Show every record' } : (wide ? { type: 'geo-acc', v: 100, label: 'Show only records within 100 m' } : null),
            });
            if (g.untimed) cards.push({
                id: 'geo-untimed', title: 'Records with no time',
                text: `${plural(g.untimed, 'record has', 'records have')} no time. They are drawn grey and are left out of Where at a time, Near a spot passes and Day replay.`,
                how: 'Counted from the records shown on the map.',
            });
            cards.push({
                id: 'geo-clock', title: 'Clock',
                text: `Times on the map are shown in ${ck.label}. The extraction stores location times as UTC. ${this._mTz ? `The phone's time zone setting is ${this._mTz.zone}.` : 'The phone\'s time zone setting is not recorded in this import.'}`,
                how: `${this._mTz ? this._mTz.source + '. ' : ''}Daylight saving follows the computer's time zone rules for the chosen zone. A time zone setting is the setting when the extraction was made; the phone may have been in another zone at other times.`,
            });
            return base.concat(cards);
        },

        _onInsGeo(a) {
            const p = this._mpst();
            if (a.type === 'geo-tool') return this._mToolSet(a.tool);
            if (a.type === 'geo-day') { p.day = a.day; p.dayT = null; return this._mToolSet('day'); }
            if (a.type === 'geo-acc') {
                p.maxAcc = +a.v || 0;
                this._mpSave();
                const s = this._q('[data-mp-geo="acc"]');
                if (s) s.value = String(p.maxAcc);
                return this._mapApply(true);
            }
        },

        _locDetailExt(rec) {
            const g = this._g;
            if (!g || !this._isMap()) return '';
            const x = g.byRid.get(rec.recordId);
            if (!x) return '<div class="mp-mloc mp-sub">Not on the map with the current accuracy setting.</div>';
            const geo = G(), ck = g.ck;
            const pl = this._mPlaces();
            const place = g.pidx && g.pidx.get(x.rid);
            const T = g.ix.timed;
            const i = x.t != null ? T.indexOf(x) : -1;
            const prev = i > 0 ? T[i - 1] : null, next = i >= 0 && i + 1 < T.length ? T[i + 1] : null;
            const rel = (o, word) => {
                if (!o) return `<div class="mp-sub">No ${word} record.</div>`;
                const ms = word === 'previous' ? x.t - geo.endOf(o) : o.t - geo.endOf(x);
                return `<button class="mp-mrow" data-mp-act="geo-sel" data-rid="${esc(o.rid)}" data-pan="1"><span class="mp-mtag">${word === 'previous' ? '‹ Previous' : 'Next ›'}</span>
                    <span class="mp-mrow-t">${esc(ck.fmt(o.t, true))}<br><span class="mp-sub">${esc(geo.fmtSpan(Math.max(0, ms)))} ${word === 'previous' ? 'before' : 'after'} · ${esc(geo.fmtDist(geo.dist(x.lat, x.lng, o.lat, o.lng)))} away</span></span></button>`;
            };
            return `<div class="mp-mloc">
                ${x.t != null ? `<div class="mp-sub">${esc(ck.fmt(x.t, true))}${x.end != null ? ' → ' + esc(ck.fmt(x.end, true)) : ''} in ${esc(ck.label)}</div>` : ''}
                ${place ? `<div><button class="mp-link" data-mp-act="geo-place" data-n="${place.id}">Place ${place.id}</button> <span class="mp-sub">(${plural(place.days, 'day', 'days')}, ${geo.fmtDist(pl.radius)} grid)</span></div>` : ''}
                ${x.t != null ? rel(prev, 'previous') + rel(next, 'next') : ''}
                <div class="mp-mbtns">
                    ${x.t != null ? '<button class="mp-btn" data-mp-act="geo-when-sel">Where at this time</button>' : ''}
                    ${x.t != null ? '<button class="mp-btn" data-mp-act="geo-day-sel">Replay this day</button>' : ''}
                    <button class="mp-btn" data-mp-act="geo-spot-sel">Use as spot</button>
                </div>
            </div>`;
        },

        // ─── a photo, video, message or call shown in the dock ──────────
        // Picked from a map marker or a listed item. The map stays on screen;
        // the dock's record tab shows the file (picture or playable video),
        // its EXIF, flag, note and source. "Open in …" still leaves for the list.

        _mKindWord(rec) {
            if (!rec) return '';
            if (rec.kind === 'media') return rec.gallery && rec.gallery.type === 'video' ? 'Video' : (rec.gallery && rec.gallery.type && rec.gallery.type !== 'photo' ? 'File' : 'Photo');
            return KIND_WORD[rec.kind] || (A().KINDS[rec.kind] || {}).one || 'Record';
        },

        _mapRecWord() { return this._mSide && this._isMap() ? this._mKindWord(this._mSide.rec) : 'Location'; },

        _sel() {
            if (this._mSide && this._isMap()) return this._mSide.rec;
            return prevSel.call(this);
        },

        async _mShow(kind, rid) {
            const ext = this._listExt;
            if (!ext || !rid || !A().KINDS[kind]) return;
            let res = null;
            try { res = await this.m.loadRecords(ext, kind); } catch (_) { res = null; }
            const rec = res && (res.records || []).find(r => r.recordId === rid);
            if (ext !== this._listExt || !this._isMap()) return;
            if (!rec) {
                if (typeof root.viperToast === 'function') root.viperToast('This record could not be read from the extraction.', 'info');
                return;
            }
            this._mPlay(false);
            this._mSideSet({ kind, rid, rec });
        },

        _mSideSet(side, keepPanel) {
            if (!this._mSide || !side || this._mSide.rid !== side.rid) this._mMediaDrop();
            this._mSide = side || null;
            this.st.dockTab = 'rec';
            // The investigator asked to see it: open the drawer if it was closed.
            if (side && UI.DOCK_KEY) { try { localStorage.removeItem(UI.DOCK_KEY); } catch (_) {} }
            this._mPanel(keepPanel !== false);
            this._paintDock(this._insCards, this._mLead());
        },

        /** Drop the dock's photo/video/message. Returns true when one was shown. */
        _mSideClear() {
            const had = !!this._mSide;
            this._mMediaDrop();
            this._mSide = null;
            return had;
        },

        _mEstOf(rid) {
            for (const grp of (this._mEst ? this._mEst.values() : [])) {
                const it = grp.items.find(x => x.o.rec.recordId === rid);
                if (it) return { grp, it };
            }
            return null;
        },

        _sideBarHtml(rec) {
            const s = this._mSide;
            if (!s || s.rec !== rec || !this._isMap()) return '';
            const back = this.st.selId && this._g && this._g.byRid.has(this.st.selId) ? '‹ Back to the location' : '× Close';
            const K = A().KINDS[rec.kind] || {};
            return `<div class="mp-mside-bar">
                <button class="mp-link" data-mp-act="geo-side-close" title="Esc">${back}</button>
                <span class="mp-grow"></span>
                <button class="mp-link" data-mp-act="geo-open" data-kind="${esc(rec.kind)}" data-rid="${esc(rec.recordId)}" title="Leave the map and open it in ${esc(K.label || 'its list')}">Open in ${esc(K.label || 'its list')} ↗</button>
            </div>`;
        },

        _sideHtml(rec) {
            const s = this._mSide;
            if (!s || s.rec !== rec || !this._isMap()) return '';
            const parts = [];
            const gp = rec.kind === 'media' ? photoGps(rec) : null;
            const est = this._mEstOf(rec.recordId);
            if (gp && !gp.zero) parts.push(`<div class="mp-sub mp-mside-where">On the map at the GPS stored in the file (${esc(ll(gp.lat, gp.lng))}).</div>`);
            else if (est && this._g) {
                const geo = G();
                const gapTxt = est.it.gap < MIN ? 'inside the record\'s time' : `${geo.fmtSpan(est.it.gap)} ${est.it.side === 'before' ? 'after' : 'before'} the location record`;
                parts.push(`<div class="mp-sub mp-mside-where">Estimated position: it has no position of its own and is drawn at the location record nearest in time (${esc(gapTxt)}).</div>`);
            } else if (rec.kind === 'media' && gp && gp.zero) parts.push('<div class="mp-sub mp-mside-where">The file records 0, 0 as its GPS, so it is not on the map.</div>');
            else parts.push('<div class="mp-sub mp-mside-where">Picked from the map panel.</div>');
            if (rec.kind === 'media') {
                const g = rec.gallery || {};
                const dates = [];
                if (g.takenText) dates.push([g.takenLabel || 'Taken', g.takenText]);
                if (g.modifiedText) dates.push([g.modifiedLabel || 'Modified', g.modifiedText]);
                const viewable = g.type === 'photo' || g.type === 'video';
                parts.push(`<div class="mp-gd mp-mside">
                    ${viewable ? `<div class="mp-gd-img mp-mside-media" data-mp-mmedia><span class="mp-sub">Reading…</span></div>
                    <div class="mp-gd-acts">
                        <button class="mp-btn" data-mp-act="geo-side-reveal" data-mp-mreveal hidden>👁 Reveal</button>
                        <button class="mp-btn" data-mp-act="geo-side-big" data-mp-mbigbtn hidden title="Show it larger over the map">⤢ Larger</button>
                    </div>` : '<div class="mp-sub">VIPER shows pictures and plays videos here. Open it in Media to see this file.</div>'}
                    ${dates.length ? this._kv(dates) : '<div class="mp-sub">No date taken or modified date was recorded for this file.</div>'}
                    ${g.takenText && g.takenNote ? `<div class="mp-sub mp-gd-note">${esc(g.takenNote)}</div>` : ''}
                </div>
                <div class="mp-exif" data-mp-exif><div class="mp-exif-h">EXIF</div><span class="mp-sub">Reading…</span></div>`);
            }
            return parts.join('');
        },

        _sideFill(d, rec) {
            const s = this._mSide;
            if (!s || s.rec !== rec || rec.kind !== 'media') return;
            const slot = d.querySelector('[data-mp-mmedia]');
            if (slot) this._mMediaInto(slot, rec);
            const ex = d.querySelector('[data-mp-exif]');
            if (!ex) return;
            Promise.resolve(this.m.mediaExif(this._listExt, rec))
                .catch(e => ({ state: 'error', reason: 'Could not read EXIF: ' + ((e && e.message) || e) }))
                .then((x) => { if (ex.isConnected && this._mSide && this._mSide.rec === rec) ex.innerHTML = this._exifHtml(x); });
        },

        _mShownNow(rec) { return typeof this._gShown === 'function' ? this._gShown(rec.recordId) : true; },

        /** Put the picture/video into the dock slot. Read once per pick; repaints reuse the element (a playing video keeps playing). */
        _mMediaInto(slot, rec) {
            const parent = slot.parentElement;
            const btnR = parent && parent.querySelector('[data-mp-mreveal]');
            const btnB = parent && parent.querySelector('[data-mp-mbigbtn]');
            const shown = this._mShownNow(rec);
            let M = this._mMedia;
            if (!M || M.rid !== rec.recordId) {
                this._mMediaDrop();
                M = this._mMedia = { rid: rec.recordId, node: null, url: null, note: null, kind: null };
                const ext = this._listExt;
                Promise.resolve(this.m.mediaView(ext, rec))
                    .catch(e => ({ note: 'Could not read the file: ' + ((e && e.message) || e) }))
                    .then((r) => {
                        if (this._mMedia !== M) { if (r && r.revoke && r.url) { try { URL.revokeObjectURL(r.url); } catch (_) {} } return; }
                        if (r && r.url && typeof document !== 'undefined') {
                            if (r.revoke) M.url = r.url;
                            M.kind = r.kind === 'video' ? 'video' : 'image';
                            const el = document.createElement(M.kind === 'video' ? 'video' : 'img');
                            if (M.kind === 'video') { el.controls = true; el.preload = 'metadata'; }
                            else { el.alt = (rec.cells && rec.cells.name) || ''; el.draggable = false; }
                            el.src = r.url;
                            M.node = el;
                        } else M.note = (r && r.note) || 'Nothing to show.';
                        const cur = this._q('[data-mp-mmedia]');
                        if (cur) this._mMediaInto(cur, rec);
                    });
            }
            const has = !!M.node;
            if (slot.classList) slot.classList.toggle('is-blur', has && !shown && !this._mBigEl);
            if (btnR) btnR.hidden = !has || shown;
            if (btnB) btnB.hidden = !has || !!this._mBigEl;
            if (this._mBigEl && has) { slot.innerHTML = '<span class="mp-sub">Shown larger over the map. <button class="mp-link" data-mp-act="geo-side-small">Back here</button></span>'; return; }
            if (has) { if (M.node.parentNode !== slot) { slot.innerHTML = ''; slot.appendChild(M.node); } return; }
            slot.innerHTML = M.note
                ? `<span class="mp-gt-icon">${M.kind === 'video' || (rec.gallery || {}).type === 'video' ? '🎞️' : '🖼️'}</span><div class="mp-sub mp-gd-why">${esc(M.note)}</div>`
                : '<span class="mp-sub">Reading…</span>';
        },

        _mMediaDrop() {
            const M = this._mMedia;
            this._mMedia = null;
            if (this._mBigEl) { try { this._mBigEl.remove(); } catch (_) {} this._mBigEl = null; }
            if (!M) return;
            if (M.node && M.kind === 'video') { try { M.node.pause(); M.node.removeAttribute('src'); M.node.load(); } catch (_) {} }
            if (M.node && M.node.parentNode) { try { M.node.parentNode.removeChild(M.node); } catch (_) {} }
            if (M.url) { try { URL.revokeObjectURL(M.url); } catch (_) {} }
        },

        /** Larger view over the map (same screen; the element moves, so a video keeps playing). */
        _mBigOpen() {
            const M = this._mMedia, s = this._mSide;
            const host = this._q('[data-mp-mmap]');
            if (!M || !M.node || !s || !host || typeof document === 'undefined') return;
            if (!this._mBigEl) {
                const el = document.createElement('div');
                el.className = 'mp-mbig';
                el.setAttribute('data-mp-mbig', '');
                el.innerHTML = `<div class="mp-mbig-bar">${this._chip(s.rec.provenance.vendor, s.rec.provenance.vendorLabel)}
                    <b class="mp-grow mp-break">${esc((s.rec.cells && s.rec.cells.name) || '')}</b>
                    <button class="mp-btn" data-mp-act="geo-side-reveal" data-mp-mbigreveal>👁 Reveal</button>
                    <button class="mp-x" data-mp-act="geo-side-small" title="Back to the panel (Esc)">×</button></div>
                    <div class="mp-mbig-media" data-mp-mbigmedia></div>
                    <div class="mp-mbig-foot">Read-only view of the file inside the extraction. Esc returns it to the panel.</div>`;
                ['click', 'dblclick', 'mousedown', 'wheel', 'contextmenu'].forEach(t => el.addEventListener(t, (e) => e.stopPropagation()));
                host.appendChild(el);
                this._mBigEl = el;
            }
            this._mBigPaint();
            const slot = this._q('[data-mp-mmedia]');
            if (slot) this._mMediaInto(slot, s.rec);
        },

        _mBigPaint() {
            const el = this._mBigEl, M = this._mMedia, s = this._mSide;
            if (!el || !M || !M.node || !s) return;
            const box = el.querySelector('[data-mp-mbigmedia]');
            const shown = this._mShownNow(s.rec);
            box.classList.toggle('is-blur', !shown);
            const rb = el.querySelector('[data-mp-mbigreveal]');
            if (rb) rb.hidden = shown;
            if (M.node.parentNode !== box) { box.innerHTML = ''; box.appendChild(M.node); }
        },

        _mBigClose() {
            const el = this._mBigEl;
            if (!el) return;
            this._mBigEl = null;
            const s = this._mSide;
            const slot = this._q('[data-mp-mmedia]');
            if (s && slot) this._mMediaInto(slot, s.rec);   // moves the element back first
            try { el.remove(); } catch (_) {}
        },

        /** Small pictures in the photo list of a picked marker (first PICK_THUMBS). */
        _mFillThumbs(el, tok) {
            const p = this._mpst();
            const grp = p.pick && this._mPh && this._mPh.get(p.pick.key);
            if (!grp || !el || typeof el.querySelectorAll !== 'function') return;
            const by = new Map(grp.items.slice(0, PICK_THUMBS).map(ph => [ph.rec.recordId, ph.rec]));
            const ext = this._listExt;
            for (const slot of el.querySelectorAll('[data-mp-mthumb]')) {
                const rec = by.get(slot.getAttribute('data-mp-mthumb'));
                if (!rec || !this.m.mediaThumb) continue;
                Promise.resolve(this.m.mediaThumb(ext, rec)).then((res) => {
                    if (tok !== this._mPanelTok || !slot.isConnected) return;
                    if (res && res.url) {
                        slot.innerHTML = `<img src="${esc(res.url)}" alt="" draggable="false">`;
                        if (slot.classList) slot.classList.toggle('is-blur', !this._mShownNow(rec));
                    } else if (res && res.note) slot.title = res.note;
                }).catch(() => {});
            }
        },

        // ─── flags (the investigator presses these) ─────────────────────

        _mSetFlags(pts, on) {
            const recs = pts.map(x => x.rec);
            const n = this.m.setFlags(this._listExt, recs, on);
            if (typeof root.viperToast === 'function') root.viperToast(n ? `${on ? 'Flagged' : 'Removed the flag from'} ${plural(n, 'record', 'records')}` : (on ? 'Already flagged' : 'Nothing to remove'), n ? 'success' : 'info');
        },

        // ─── refresh hooks ──────────────────────────────────────────────

        _mapLocal() {
            if (!this._g || !this._listExt) return;
            this._mFl = this.m.flagSet(this._listExt, 'locations');
            this._mDraw();
            this._mPanel(true);
            this._paintDetail();
        },

        // ─── events ─────────────────────────────────────────────────────

        _onClickExt(act, b, e) {
            if (!act || (act !== 'locmode' && act.indexOf('geo-') !== 0)) return prevClick.call(this, act, b, e);
            if (act === 'locmode') {
                const mode = b.getAttribute('data-mode') === 'table' ? 'table' : 'map';
                try { localStorage.setItem(MODE_KEY, mode); } catch (_) {}
                if (mode === 'map' && this.st.selId) this.st.dockTab = 'rec';
                return this._paintMain();
            }
            if (!this._g) return;
            const p = this._mpst(), g = this._g;
            const n = Number(b.getAttribute('data-n'));
            const sel = this.st.selId && g.byRid.get(this.st.selId);
            switch (act) {
                case 'geo-tool': return this._mToolSet(b.getAttribute('data-tool'));
                case 'geo-fit': return this._mFit(true);
                case 'geo-place': return this._mPlaceSel(n || null);
                case 'geo-flag-place': case 'geo-unflag-place': {
                    const pl = this._mPlaces().places.find(x => x.id === n);
                    if (!pl) return;
                    const list = act === 'geo-unflag-place' ? pl.members : b.getAttribute('data-what') === 'visits' ? pl.members.filter(x => x.visit) : pl.members;
                    return this._mSetFlags(list, act === 'geo-flag-place');
                }
                case 'geo-spot-place': {
                    const pl = this._mPlaces().places.find(x => x.id === n);
                    if (!pl) return;
                    p.spot = { lat: +pl.lat.toFixed(6), lng: +pl.lng.toFixed(6) };
                    p.spotR = RADII.find(r => r >= pl.r) || RADII[RADII.length - 1];
                    p.pass = null;
                    return this._mToolSet('near');
                }
                case 'geo-day-go': p.day = b.getAttribute('data-day'); p.dayT = null; return this._mToolSet('day');
                case 'geo-day-sel': if (sel && sel.t != null) { p.day = g.ck.dayKey(sel.t); p.dayT = sel.t; return this._mToolSet('day'); } return;
                case 'geo-sel': return this._mSelect(b.getAttribute('data-rid'), true);
                case 'geo-open': {
                    const kind = b.getAttribute('data-kind');
                    if (!A().KINDS[kind]) return;
                    this._mPlay(false);
                    return this.openRecord(this._listExt, kind, b.getAttribute('data-rid'), '');
                }
                case 'geo-show': return this._mShow(b.getAttribute('data-kind'), b.getAttribute('data-rid'));
                case 'geo-side-close': {
                    this._mSideClear();
                    if (p.pick) this._mPanel(true);
                    return this._paintDock(this._insCards, this._mLead());
                }
                case 'geo-side-reveal': {
                    const s = this._mSide;
                    if (!s || !this._gkey) return;
                    (this._gRevealed = this._gRevealed || new Set()).add(this._gkey(s.rid));
                    const slot = this._q('[data-mp-mmedia]');
                    if (slot) this._mMediaInto(slot, s.rec);
                    if (this._mBigEl) this._mBigPaint();
                    if (p.pick) this._mPanel(true);
                    return;
                }
                case 'geo-side-big': return this._mBigOpen();
                case 'geo-side-small': return this._mBigClose();
                case 'geo-when-sel':
                    if (!sel || sel.t == null) return;
                    p.whenMs = sel.t;
                    if (p.tool !== 'when') return this._mToolSet('when');
                    return this._mRefreshTool(true);
                case 'geo-spot-sel':
                    if (!sel) return;
                    p.spot = { lat: +sel.lat.toFixed(6), lng: +sel.lng.toFixed(6) };
                    p.pass = null;
                    if (p.tool !== 'near') return this._mToolSet('near');
                    return this._mRefreshTool(true);
                case 'geo-spot-clear': p.spot = null; p.pass = null; return this._mRefreshTool(false);
                case 'geo-pass': p.pass = p.pass === n ? null : n; return this._mRefreshTool(true);
                case 'geo-flag-near': case 'geo-unflag-near': {
                    const nr = this._mNear;
                    if (!nr) return;
                    const list = [];
                    for (const ps of nr.passes) for (const x of ps.recs) list.push(x);
                    return this._mSetFlags(list, act === 'geo-flag-near');
                }
                case 'geo-flag-pass': {
                    const ps = this._mNear && this._mNear.passes[n];
                    if (ps) this._mSetFlags(ps.recs, true);
                    return;
                }
                case 'geo-day-prev': case 'geo-day-next': {
                    const days = this._mDays || [];
                    const i = days.findIndex(d => d.day === p.day);
                    const j = act === 'geo-day-prev' ? i - 1 : i + 1;
                    if (j < 0 || j >= days.length) return;
                    this._mPlay(false);
                    p.day = days[j].day; p.dayT = null;
                    return this._mRefreshTool(true);
                }
                case 'geo-play': return this._mPlay();
                case 'geo-dayt': {
                    const t = Number(b.getAttribute('data-t'));
                    if (!isFinite(t)) return;
                    this._mPlay(false);
                    p.dayT = t;
                    this._mReplayPaint(false);
                    const rid = b.getAttribute('data-rid');
                    if (rid) this._mSelect(rid, true);
                    return;
                }
                case 'geo-pick-close': p.pick = null; return this._mPanel(true);
                default: return;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            const k = t && t.getAttribute && t.getAttribute('data-mp-geo');
            if (!k || !this._isMap() || !this._g) return prevChange.call(this, e);
            const p = this._mpst();
            const v = t.value;
            switch (k) {
                case 'zone': p.zone = v || 'UTC'; this._mpSave(); return this._mapApply(true);
                case 'acc': p.maxAcc = +v || 0; this._mpSave(); return this._mapApply(true);
                case 'radius':
                    p.radius = +v || 100; p.place = null; this._mpSave();
                    this._insCards = this._mapInsights();
                    this._mRefreshTool(false);
                    return this._paintDock(this._insCards, this._mLead());
                case 'sort': p.sort = v; this._mpSave(); return this._mRefreshTool(false);
                case 'when': p.whenMs = this._g.ck.parseLocal(v); return this._mRefreshTool(p.whenMs != null);
                case 'win': p.win = +v || 30; this._mpSave(); return this._mRefreshTool(false);
                case 'spot': {
                    const m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(v);
                    if (!m || Math.abs(+m[1]) > 90 || Math.abs(+m[2]) > 180) {
                        if (v.trim() && typeof root.viperToast === 'function') root.viperToast('Type the position as latitude, longitude (for example 39.7392, -104.9903).', 'info');
                        return;
                    }
                    p.spot = { lat: +m[1], lng: +m[2] }; p.pass = null;
                    return this._mRefreshTool(true);
                }
                case 'spotr': p.spotR = +v || 150; p.pass = null; this._mpSave(); return this._mRefreshTool(true);
                case 'from': p.from = v; p.pass = null; return this._mRefreshTool(false);
                case 'to': p.to = v; p.pass = null; return this._mRefreshTool(false);
                case 'overlap': p.overlap = !!t.checked; p.pass = null; this._mpSave(); return this._mRefreshTool(false);
                case 'day': this._mPlay(false); p.day = v; p.dayT = null; return this._mRefreshTool(true);
                case 'speed': p.speed = +v || 5; this._mpSave(); return;
                case 'lay-photos': case 'lay-msgs': case 'lay-calls':
                    p.layers[{ 'lay-photos': 'photos', 'lay-msgs': 'msgs', 'lay-calls': 'calls' }[k]] = !!t.checked;
                    this._mpSave();
                    return this._mLayersDraw();
                case 'lgap': p.lgap = +v || 15; this._mpSave(); return this._mLayersDraw();
                default: return;
            }
        },

        _onKeyMap(e) {
            const p = this._mpst();
            const k = e.key;
            if (!this._g) return false;
            if (p.tool === 'day' && (k === ' ' || k === 'Spacebar')) { e.preventDefault(); this._mPlay(); return true; }
            if (k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); this._mStep(k === 'ArrowRight' ? 1 : -1); return true; }
            if (k === 'Escape') {
                this._mPlay(false);
                if (this._mBigEl) { this._mBigClose(); return true; }
                if (this._mSide) { this._mSideClear(); if (p.pick) this._mPanel(true); this._paintDock(this._insCards, this._mLead()); return true; }
                if (p.pick) { p.pick = null; this._mPanel(true); return true; }
                this.st.selId = null;
                this._mSelCircle(); this._mDraw();
                this._paintDock(this._insCards, this._mLead());
                return true;
            }
            const r = this._sel();
            if (!r) return false;
            if (k === 'f' || k === 'F') { e.preventDefault(); this.m.toggleFlag(this._listExt, r); return true; }
            if (k === 'n' || k === 'N') {
                e.preventDefault();
                this.st.dockTab = 'rec';
                this._paintDock(this._insCards, this._mLead());
                const ta = this._q('[data-mp-note-text]');
                if (ta) ta.focus();
                return true;
            }
            return false;
        },
    });

    UI.LOC_MODE_KEY = MODE_KEY;
}(typeof window !== 'undefined' ? window : globalThis));
