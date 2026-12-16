/**
 * Computer Parser — pictures & video, hash match results, locations, and the
 * hash-set library (mixin on ComputerParserUI; load after cp-fs.js, before
 * cp-module.js).
 *
 * Rules: a hash match result is a computed comparison brought forward for the
 * investigator's review — VIPER never flags it; only the investigator confirms
 * a match or flags a file. Category values are shown exactly as stored in the
 * set. Previews are blurred until revealed and every reveal is logged in the
 * case audit. Thumbnails are drawn in memory only and never written to disk.
 * EXIF times are shown as stored (no time zone unless the picture stores an
 * offset). No network: no map is drawn.
 */
(function (root) {
    'use strict';

    const UI = root.ComputerParserUI;
    if (!UI) return;
    const H = UI.helpers || {};
    const { esc, fmtUtc, fmtBytes, shortBytes } = H;
    const toU8 = (UI.fsHelpers && UI.fsHelpers.toU8) || ((b) => b);

    const n = (v) => Number(v || 0).toLocaleString('en-US');
    const PAGE = 60;
    const READ_PIECE = 4 * 1024 * 1024;
    const THUMB_MAX = 32 * 1024 * 1024;
    const THUMB_PX = 360;
    const CACHE_MAX = 400;
    const BLUR_KEY = 'viperComputerParserBlur';
    const ALL_KEY = 'viperComputerParserRevealAll';
    const MVIEWS = { media: 'all', hits: 'hits', places: 'gps' };
    const MIME = { 'JPEG image': 'image/jpeg', 'PNG image': 'image/png', 'GIF image': 'image/gif', 'BMP image': 'image/bmp', 'WebP image': 'image/webp' };
    const NOPREV = { 'HEIC/HEIF image': 'HEIC', 'TIFF image': 'TIFF' };
    const CACHE_RE = /^(thumbcache_.*|ehthumbs.*|iconcache.*)\.db$|^thumbs\.db$/i;
    const FILTERS = [['all', 'All media (hash match results first)'], ['hits', 'Hash matches'], ['gps', 'Has EXIF GPS'], ['deleted', 'Deleted'], ['caches', 'Thumbnail caches']];
    const KIND = { vics: 'VICS', list: 'hash list', nsrl: 'NSRL' };
    const EXPLAIN = 'Hash match results are computed comparisons against hash sets you imported. They are brought forward for your review, not flagged. Only you can confirm a match or flag a file. Category values are shown exactly as stored in the set.';
    const DOCK_LINE = 'This is a computed comparison, not a determination. Review the file and decide.';
    const DEC = { confirmed: 'Confirmed match', not_confirmed: 'Not confirmed' };

    const algoText = (a) => (a || []).map(x => (x === 'sha1' ? 'SHA-1' : String(x).toUpperCase())).join(' + ');
    const catHtml = (cats) => {
        const c = Array.isArray(cats) ? cats : [];
        if (!c.length) return '<span class="mp-novalue">no category value stored</span>';
        return c.map(x => (x == null ? '<span class="mp-novalue">no category value stored</span>' : `“${esc(String(x))}”`)).join(', ');
    };
    const valText = (v) => (v == null ? '' : Array.isArray(v) ? v.map(valText).join(' ') : typeof v === 'object' ? JSON.stringify(v) : String(v));

    const prev = {
        nav: UI.prototype._fsNavHtml, navKey: UI.prototype._navKey, view: UI.prototype._paintView, tiles: UI.prototype._tilesHtml,
        toast: UI.prototype._toastDone, onFs: UI.prototype._onFs, entryFor: UI.prototype._entryFor,
        click: UI.prototype._onClickExt, change: UI.prototype._onChangeExt,
    };

    Object.assign(UI.prototype, {

        // ── state ───────────────────────────────────────────────────────

        _mSets() {
            if (!this._mRev) { this._mRev = new Set(); this._mLogged = new Set(); this._mTh = new Map(); }
        },
        _mKey(id, eid) { return id + '|' + eid; },
        _mBlurOn() { try { return localStorage.getItem(BLUR_KEY) !== '0'; } catch (_) { return true; } },
        _mAllOn() { try { return sessionStorage.getItem(ALL_KEY) === '1'; } catch (_) { return false; } },
        _mBulk() { return !this._mBlurOn() || this._mAllOn(); },
        /** Shown unblurred only after its reveal was logged. */
        _mShown(id, eid) {
            this._mSets();
            const k = this._mKey(id, eid);
            return this._mRev.has(k) || (this._mBulk() && this._mLogged.has(k));
        },
        _mst(id, view) {
            let M = this._mS;
            if (!M || M.imageId !== id) {
                M = this._mS = { imageId: id, view: null, filter: 'all', type: '', showNsrl: false, rows: [], total: 0, hiddenNsrl: 0,
                    ready: true, err: null, tok: 0, loading: false, sel: null, info: null, infoErr: null, img: null };
            }
            if (view && M.view !== view) { M.view = view; M.filter = MVIEWS[view] || 'all'; M.rows = []; M.total = 0; }
            return M;
        },
        _mMd(id) {
            const s = this._sumNow(id);
            return (s && s.ok && s.summary && s.summary.media) || null;
        },

        // ── nav, tiles, brought forward, parse row ─────────────────────

        _fsNavHtml(item, im) {
            let h = prev.nav.call(this, item, im);
            const md = im ? this._mMd(im.id) : null;
            const js = im ? this.m.fsJobs(im.id) : {};
            const done = md && md.state === 'done';
            const c = (v) => (!im ? null : done ? n(v) : js.derive ? '…' : '—');
            const v = this.st.view;
            h += `<div class="mp-nav-group"><div class="mp-nav-glabel">Media — What was shared?</div><div class="mp-nav-hint">Pictures, video, hash match results</div>
                ${item('data-cp-act="view" data-view="media"', '🖼 Pictures &amp; video', c(md && (md.pictures + md.videos)), 'Pictures and videos found by file signature', v === 'media', !im)}
                ${item('data-cp-act="view" data-view="hits"', '#️⃣ Hash matches', c(md && md.hits), 'Files whose hash is in a hash set you imported, for your review', v === 'hits', !im)}
            </div>
            <div class="mp-nav-group"><div class="mp-nav-glabel">Places — Where was it?</div><div class="mp-nav-hint">Location values stored in pictures</div>
                ${item('data-cp-act="view" data-view="places"', '📍 Locations', c(md && md.gps), 'Pictures that hold EXIF GPS values', v === 'places', !im)}
            </div>`;
            return h;
        },

        _navKey(s) {
            const md = s && s.ok && s.summary && s.summary.media;
            return prev.navKey.call(this, s) + '|' + (md ? [md.state, md.pictures, md.videos, md.hits, md.gps, md.current].join(',') : '');
        },

        _tilesHtml(id, s) {
            const base = prev.tiles.call(this, id, s);
            if (!base) return base;
            const md = s && s.ok && s.summary && s.summary.media;
            const tile = (val, label, sub, attrs, dim) => `<button class="mp-tile ${dim ? 'is-dim' : ''}" ${attrs}>
                <div class="mp-tile-n">${esc(val)}</div><div class="mp-tile-l">${esc(label)}</div>${sub ? `<div class="mp-tile-s">${esc(sub)}</div>` : ''}</button>`;
            const done = md && md.state === 'done';
            const mv = 'data-cp-act="view" data-view="media"';
            if (!done) return base + `<div class="mp-tiles cp-mtiles">${tile('Not yet', '🖼 Pictures & video', 'found after the files are hashed', mv, true)}</div>`;
            return base + `<div class="mp-tiles cp-mtiles">
                ${tile(n(md.pictures + md.videos), '🖼 Pictures & video', `${n(md.pictures)} pictures · ${n(md.videos)} videos · by file signature`, mv, !(md.pictures + md.videos))}
                ${tile(n(md.hits), '#️⃣ Hash match results', 'for your review', 'data-cp-act="view" data-view="hits"', !md.hits)}
                ${tile(n(md.gps), '📍 EXIF GPS', 'pictures with location values', 'data-cp-act="view" data-view="places"', !md.gps)}
            </div>`;
        },

        _broughtExt(id, sm) {
            const md = sm && sm.media;
            const out = [];
            if (!md || md.state !== 'done') return out;
            const ins = (t, x, link) => `<div class="mp-ins"><div class="mp-ins-t">${esc(t)}</div><div class="mp-ins-x">${x}</div>${link || ''}</div>`;
            const go = (v, l) => `<button class="mp-link" data-cp-act="view" data-view="${v}">${esc(l)}</button>`;
            const sets = (md.sets || []).length;
            const dc = this.m.decisionCounts(id);
            let t = md.hits ? `${n(md.hits)} file(s) have a hash that is in a hash set you imported. Computed comparisons brought forward for your review; VIPER does not flag them.`
                : sets ? `No file's hash is in the ${n(sets)} hash set(s) compared.` : 'No hash set was compared. Import sets in the Hash-set library.';
            if (dc.confirmed || dc.notConfirmed) t += ` Your decisions: ${n(dc.confirmed)} confirmed match · ${n(dc.notConfirmed)} not confirmed.`;
            if (md.current === false) t += ' The hash-set library changed after the last comparison; compare again to bring these up to date.';
            out.push(ins('Hash match results', esc(t), md.hits ? go('hits', 'Review hash matches') : ''));
            if (md.nsrl) out.push(ins('Known software (NSRL)', esc(`${n(md.nsrl)} file(s) are in the NSRL you imported (known software files). Lists hide them unless you choose to show them.`)));
            out.push(ins('Pictures & video', esc(`${n(md.pictures)} picture(s) and ${n(md.videos)} video(s) found by file signature${md.gps ? `; ${n(md.gps)} picture(s) hold EXIF GPS values` : ''}. Previews stay hidden until you reveal them.`), go('media', 'Open')));
            return out;
        },

        _deriveRowHtml(id, s, js) {
            const ok = s && s.ok;
            const sm = ok ? s.summary : null;
            const md = sm && sm.media;
            const x = (sm && sm.hashes) || {};
            const name = 'Hash match results · pictures & video';
            const lib = '<button class="mp-btn mp-btn-quiet" data-cp-act="m-lib">Hash-set library</button>';
            if (js.derive) {
                const p = js.derive.p || {};
                const txt = p.preparing ? 'Preparing the hash lookups' : p.phase === 'compare' ? `Comparing with your hash sets · ${n(p.files)} of ${n(p.filesTotal)} files`
                    : p.phase === 'media' ? `Finding pictures and videos, reading EXIF · ${n(p.files)} of ${n(p.filesTotal)}` : 'Starting…';
                return this._prow('cp-pdot-run', name, txt, 'Runs in a separate process. Computed comparisons for your review; nothing is marked.',
                    `<button class="mp-btn" data-cp-act="fs-stop" data-kind="derive">Stop</button>${lib}`, this._pbar(p.files, p.filesTotal));
            }
            if (!ok || s.indexStatus !== 'ready') return this._prow('cp-pdot-none', name, 'Can start once the file list is built and the files are hashed.', '', lib);
            if (md && md.state === 'done') {
                const sets = (md.sets || []).length;
                const txt = `Compared${md.comparedAt ? ' ' + fmtUtc(md.comparedAt) : ''} with ${n(sets)} hash set(s) · ${n(md.hits)} hash match result(s) · ${n(md.pictures)} pictures · ${n(md.videos)} videos`;
                if (md.current === false) {
                    return this._prow('cp-pdot-warn', name, txt, 'The hash-set library changed after this comparison. Compare again to bring the results up to date.',
                        `<button class="mp-btn mp-btn-accent" data-cp-act="m-compare">Compare again</button>${lib}`);
                }
                return this._prow('cp-pdot-ok', name, txt, '', `<button class="mp-btn mp-btn-quiet" data-cp-act="m-compare">Compare again</button>${lib}`);
            }
            if (md && (md.state === 'stopped' || md.state === 'failed' || md.state === 'running')) {
                const why = md.state === 'stopped' ? 'Stopped before it finished.' : md.state === 'failed' ? 'The last comparison did not succeed.' : 'The last comparison did not finish (VIPER or the reader stopped).';
                return this._prow('cp-pdot-warn', name, why, '', `<button class="mp-btn mp-btn-accent" data-cp-act="m-compare">Compare again</button>${lib}`);
            }
            if (x.done) {
                return this._prow('cp-pdot-none', name, 'Not compared yet. Compares file hashes with your hash-set library and finds pictures and videos by file signature.',
                    'Runs by itself after hashing.', `<button class="mp-btn mp-btn-accent" data-cp-act="m-compare">Compare</button>${lib}`);
            }
            return this._prow('cp-pdot-none', name, 'Can start once the files are hashed. Runs by itself after hashing.', '', lib);
        },

        _detailRowsExt(e) {
            const rows = [];
            const hits = Array.isArray(e.hits) ? e.hits : [];
            if (hits.length) {
                rows.push(['Hash match results', hits.map(h => `<div><b>${esc(h.setName || 'set ' + h.setId)}</b>${h.setVersion ? ' v' + esc(h.setVersion) : ''} · ${esc(algoText(h.algos))} · category as stored: ${catHtml(h.categories)}</div>`).join('')
                    + `<div class="mp-sub">${esc(DOCK_LINE)} <button class="mp-link" data-cp-act="m-open" data-id="${esc(e.id)}">Review in Hash matches</button></div>`, 'html']);
            }
            if (e.nsrl) rows.push(['NSRL', 'known software file (NSRL)']);
            const d = this.m.decisionOf(this.st.imageId, e);
            if (d) rows.push(['Your match decision', `${DEC[d.decision] || d.decision} · ${d.by || ''} · ${fmtUtc(d.at)}`]);
            return rows;
        },

        // ── view ────────────────────────────────────────────────────────

        _paintView(main, o, tok) {
            if (MVIEWS[this.st.view]) {
                this._paintDock(o.image);
                return this._paintMedia(main, o.image, tok);
            }
            return prev.view.call(this, main, o, tok);
        },

        async _paintMedia(main, d, tok) {
            const id = d.id, v = this.st.view;
            const M = this._mst(id, v);
            M.img = d;
            main.innerHTML = '<div class="mp-pane"><div class="mp-sub">Opening…</div></div>';
            const s = await this._sum(id);
            if (tok !== this._paintTok || !main.isConnected) return;
            const title = v === 'places' ? '📍 Locations' : v === 'hits' ? '#️⃣ Hash matches' : '🖼 Pictures &amp; video';
            const head = `<div class="cp-fshead"><h2>${title}</h2><span class="mp-sub" data-cp-mhead></span>
                <div class="mp-spacer"></div><span class="mp-chip cp-prov" title="Where these come from">E01 · ${esc(d.label)}</span></div>`;
            if (!s || !s.ok) {
                main.innerHTML = `<div class="mp-pane">${head}<div class="cp-errbox">${esc((s && s.error) || 'The file list could not be opened.')}</div></div>`;
                return;
            }
            const md = s.summary && s.summary.media;
            const js = this.m.fsJobs(id);
            const busy = js.index || js.hash || js.derive || s.indexStatus === 'building';
            const derived = md && md.state != null && s.indexStatus === 'ready';
            const card = busy || !md || md.state !== 'done' || md.current === false;
            if (!derived) {
                main.innerHTML = `<div class="mp-pane">${head}<div class="mp-card" data-cp-parse="${esc(id)}"></div>
                    <div class="mp-caveat">Pictures and videos are found by file signature after the files are hashed; file hashes are compared with your hash-set library at the same time. It runs by itself after hashing.</div></div>`;
                return this._paintParse(id);
            }
            const sets = (md.sets || []);
            const setsLine = sets.length
                ? `Compared with: ${sets.map(x => `<b>${esc(x.name || 'set ' + x.id)}</b>${x.version ? ' v' + esc(x.version) : ''} <span class="mp-sub">(${esc(KIND[x.kind] || x.kind || '')}, ${n(x.count)} hashes)</span>`).join(' · ')}${md.comparedAt ? ` <span class="mp-sub">· ${esc(fmtUtc(md.comparedAt))}</span>` : ''}`
                : 'No hash set was compared. Import VICS JSON or MD5 / SHA-1 lists in the Hash-set library, then compare again.';
            const places = v === 'places';
            main.innerHTML = `<div class="cp-media">${head}
                ${card ? `<div class="mp-card cp-fsbanner" data-cp-parse="${esc(id)}"></div>` : ''}
                ${places ? '<div class="cp-mexplain">Pictures whose EXIF holds GPS values, as stored in each picture. No map is drawn: VIPER does not go online. The decimal values are worked out by VIPER from the stored degrees, minutes and seconds.</div>'
                    : `<div class="cp-mexplain">${esc(EXPLAIN)}</div>
                <div class="cp-msets"><span class="cp-grow">${setsLine}</span><button class="mp-btn mp-btn-quiet" data-cp-act="m-lib">Hash-set library</button></div>`}
                <div class="cp-mtools" data-cp-mtools></div>
                <div class="cp-mscroll"><div class="${places ? 'cp-mplaces' : 'cp-mgrid'}" data-cp-mgrid></div><div class="cp-more" data-cp-mmore></div></div>
                <div class="mp-caveat">Pictures and videos are found by file signature (the first bytes), not by the extension. Previews are drawn in memory from the image and never saved; each reveal is logged in the case audit. EXIF times are shown as stored in the picture.</div>
            </div>`;
            if (card) this._paintParse(id);
            this._paintMTools();
            await this._loadMedia(false);
            if (this._mS === M && M.sel != null) this._mSelect(M.sel, true);
        },

        async _loadMedia(append) {
            const M = this._mS;
            if (!M) return;
            const tok = ++M.tok;
            if (!append) { M.rows = []; M.loading = true; this._paintMGrid(); }
            let r;
            try {
                r = await this.m.mediaList(M.imageId, { filter: M.filter, type: M.type || undefined, hideNsrl: !M.showNsrl, offset: append ? M.rows.length : 0, limit: PAGE });
            } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (this._mS !== M || tok !== M.tok) return;
            M.loading = false;
            if (!r || !r.ok) M.err = (r && r.error) || 'The list could not be read.';
            else {
                const x = r.result || {};
                M.err = null;
                M.total = Number(x.total) || 0;
                M.hiddenNsrl = Number(x.hiddenNsrl) || 0;
                M.ready = x.ready !== false;
                M.rows = append ? M.rows.concat(x.rows || []) : (x.rows || []);
            }
            await this._mBulkLog();
            if (this._mS !== M || tok !== M.tok) return;
            this._paintMHead();
            this._paintMTools();
            this._paintMGrid();
        },

        /** Bulk reveal (blur off or reveal all): log each picture before it is shown unblurred. */
        async _mBulkLog() {
            const M = this._mS;
            if (!M || !this._mBulk()) return true;
            this._mSets();
            const ids = M.rows.filter(r => r.mediaType === 'picture' && !this._mLogged.has(this._mKey(M.imageId, r.id))).map(r => r.id);
            for (let i = 0; i < ids.length; i += 200) {
                const part = ids.slice(i, i + 200);
                let r;
                try { r = await this.m.mediaReveal(M.imageId, this._mAllOn() ? 'all' : 'blur-off', part, part.length, M.view); }
                catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
                if (!r || !r.ok) { this._toast('The reveal could not be logged, so previews stay hidden: ' + ((r && r.error) || 'unknown error'), 'error'); return false; }
                for (const x of part) this._mLogged.add(this._mKey(M.imageId, x));
            }
            return true;
        },

        _paintMHead() {
            const M = this._mS;
            const el = this._qm('[data-cp-mhead]');
            if (!M || !el) return;
            const hid = !M.showNsrl ? ` · ${n(M.hiddenNsrl)} NSRL-known files hidden` : '';
            const prevTxt = this._mBulk() ? 'previews shown (each one logged)' : 'previews hidden until you reveal';
            if (M.view === 'places') el.textContent = `${n(M.total)} pictures with EXIF GPS values${hid}`;
            else if (M.view === 'hits') el.textContent = `${n(M.total)} files with a hash match result · ${prevTxt}`;
            else el.textContent = `${n(M.total)} files${hid} · ${prevTxt}`;
        },

        _paintMTools() {
            const M = this._mS;
            const el = this._qm('[data-cp-mtools]');
            if (!M || !el) return;
            const seg = (act, attr, cur, list) => `<div class="mp-seg">${list.map(([k, l]) => `<button class="${cur === k ? 'is-on' : ''}" data-cp-act="${act}" data-${attr}="${k}">${esc(l)}</button>`).join('')}</div>`;
            let h = '';
            if (M.view !== 'places') {
                h += seg('m-filter', 'f', M.filter, FILTERS);
                if (M.filter !== 'caches') h += seg('m-type', 't', M.type, [['', 'All types'], ['picture', 'Pictures'], ['video', 'Videos']]);
            }
            h += `<label class="cp-check cp-check-inline"><input type="checkbox" data-cp-mnsrl ${M.showNsrl ? 'checked' : ''}> Show NSRL-known files${!M.showNsrl && M.hiddenNsrl ? ` (${n(M.hiddenNsrl)} hidden)` : ''}</label>`;
            h += `<label class="cp-check cp-check-inline" title="Blurred previews are not logged; a preview you reveal is"><input type="checkbox" data-cp-mblur ${this._mBlurOn() ? 'checked' : ''}> Blur thumbnails</label>`;
            h += this._mAllOn() || !this._mBlurOn()
                ? '<button class="mp-btn mp-btn-quiet" data-cp-act="m-blurall">Blur again</button>'
                : '<button class="mp-btn mp-btn-quiet" data-cp-act="m-revealall" title="Show every preview for this session; each one is logged">👁 Reveal all (this session)</button>';
            el.innerHTML = h;
        },

        _mEmptyText(M) {
            const md = this._mMd(M.imageId) || {};
            const hid = !M.showNsrl && M.hiddenNsrl ? ` ${n(M.hiddenNsrl)} NSRL-known file(s) are hidden.` : '';
            if (M.filter === 'hits') return ((md.sets || []).length ? 'No file\'s hash is in the hash sets compared.' : 'No hash set was compared. Import one in the Hash-set library, then compare again.') + hid;
            if (M.filter === 'caches') return 'The file list holds no Windows thumbnail cache by name (thumbcache_*.db, Thumbs.db, ehthumbs*.db, iconcache*.db).' + hid;
            if (M.filter === 'gps') return 'No picture holds EXIF GPS values that VIPER read.' + hid;
            if (M.filter === 'deleted') return 'No picture or video found by file signature is in a deleted entry.' + hid;
            return `The file list holds no ${M.type === 'video' ? 'videos' : M.type === 'picture' ? 'pictures' : 'pictures or videos'} found by file signature.${hid}`;
        },

        _paintMGrid() {
            const M = this._mS;
            const grid = this._qm('[data-cp-mgrid]');
            if (!M || !grid) return;
            const more = this._qm('[data-cp-mmore]');
            if (more) more.innerHTML = M.rows.length < M.total ? `<button class="mp-btn" data-cp-act="m-more">Show ${n(Math.min(PAGE, M.total - M.rows.length))} more</button>` : '';
            if (M.err) { grid.innerHTML = `<div class="cp-errbox">${esc(M.err)}</div>`; return; }
            if (M.loading && !M.rows.length) { grid.innerHTML = '<div class="mp-sub cp-pad">Reading…</div>'; return; }
            if (!M.ready) { grid.innerHTML = '<div class="mp-sub cp-pad">Not compared yet. Compare on the Overview, or wait for it to run after hashing.</div>'; return; }
            if (!M.rows.length) { grid.innerHTML = `<div class="mp-sub cp-pad">${esc(this._mEmptyText(M))}</div>`; return; }
            if (M.view === 'places') { grid.innerHTML = this._mPlacesHtml(M); return; }
            grid.innerHTML = M.rows.map(r => this._mTile(M, r)).join('');
            for (const r of M.rows) if (!this._mWhyNot(r)) this._mGet(M.imageId, r).then(() => this._mFill(M.imageId, r));
        },

        _mChips(id, e, hitN) {
            const chip = (cls, label, title) => `<span class="cp-chip ${cls}" title="${esc(title)}">${esc(label)}</span>`;
            const c = [];
            if (hitN) c.push(chip('cp-chip-hit', 'Hash match result', 'A computed comparison for your review, not a determination'));
            if (e.allocated === false) c.push(chip('cp-chip-del', 'Deleted', 'In a deleted entry; content may still have been overwritten'));
            if (e.exif && e.exif.gpsRaw) c.push(chip('cp-chip-info', 'EXIF GPS', 'The picture stores GPS values'));
            if (e.nsrl) c.push(chip('cp-chip-nsrl', 'NSRL', 'known software file (NSRL)'));
            const d = this.m.decisionOf(id, e);
            if (d) c.push(chip('cp-chip-mine', 'Yours: ' + (DEC[d.decision] || d.decision), `Your decision, ${d.by || ''} ${fmtUtc(d.at)}`));
            if (this.m.isFlagged(id, e.id)) c.push(chip('cp-chip-mine', '⚑ Flagged by you', 'Your flag'));
            return c.join('');
        },

        _mTile(M, r) {
            const id = M.imageId;
            const pic = r.mediaType === 'picture';
            const shown = this._mShown(id, r.id);
            const hitN = Array.isArray(r.hits) ? r.hits.length : Number(r.hits) || 0;
            return `<div class="cp-mt ${M.sel === r.id ? 'is-sel' : ''} ${hitN ? 'cp-mt-hit' : ''}" data-cp-act="m-sel" data-id="${esc(r.id)}">
                <div class="cp-mt-img ${pic && !shown ? 'is-blur' : ''}" data-cp-mtimg="${esc(r.id)}">${this._mImgHtml(id, r, shown)}</div>
                ${pic && !shown && !this._mWhyNot(r) ? `<button class="cp-mt-eye" data-cp-act="m-reveal" data-id="${esc(r.id)}" title="Reveal this preview (logged)">👁</button>` : ''}
                <div class="cp-mt-name mp-break" title="${esc(`P${r.vol} ${r.path || ''}`)}">${esc(r.name || '(no name)')}</div>
                <div class="cp-mt-sub">P${esc(r.vol)} · ${esc(shortBytes(r.size || 0))}${r.sig ? ' · ' + esc(r.sig) : ''}</div>
                <div class="cp-mt-chips">${this._mChips(id, r, hitN)}</div>
            </div>`;
        },

        /** Why no preview can be drawn (null = it can). */
        _mWhyNot(r) {
            if (r.mediaType === 'video') return { icon: '🎞', note: 'Video. No preview is drawn in this version; export a copy (logged) to play it.' };
            if (r.mediaType !== 'picture') {
                if (CACHE_RE.test(r.name || '')) return { icon: '🗂', note: 'Windows thumbnail cache. Listed by name; its contents are not read in this version.' };
                return { icon: '📄', note: `${r.sig ? r.sig + '. ' : ''}Not a picture or video by its file signature; no preview.` };
            }
            if (NOPREV[r.sig]) return { icon: '🖼', note: `Preview not available (${NOPREV[r.sig]})` };
            if (!MIME[r.sig]) return { icon: '🖼', note: 'Preview not available for this format.' };
            if (r.readable === 'none') return { icon: '🖼', note: 'None of the content can be read.' };
            if (r.readable === 'encrypted') return { icon: '🔒', note: 'Encrypted by the file system (EFS); not read.' };
            if (!r.size) return { icon: '🖼', note: 'The file system records a size of 0 bytes.' };
            if (r.size > THUMB_MAX) return { icon: '🖼', note: 'Larger than 32 MB: no quick preview. Export a copy (logged) to view it.' };
            return null;
        },

        _mImgHtml(id, r, shown) {
            const why = this._mWhyNot(r);
            const ic = (x) => `<div class="cp-mt-icon"><span>${esc(x.icon)}</span><span class="cp-mt-note">${esc(x.note)}</span></div>`;
            if (why) return ic(why);
            this._mSets();
            const c = this._mTh.get(this._mKey(id, r.id));
            const v = c && c.v;
            let h;
            if (!c || c.v === undefined) h = '<div class="cp-mt-icon"><span>…</span></div>';
            else if (v && v.url) h = `<img class="cp-mt-pic" src="${esc(v.url)}" alt="">`;
            else h = ic(v || { icon: '🖼', note: 'No preview.' });
            if (!shown) h += '<div class="cp-mt-veil">Preview hidden · 👁 to reveal (logged)</div>';
            return h;
        },

        _mFill(id, r) {
            const M = this._mS;
            if (!M || M.imageId !== id) return;
            const shown = this._mShown(id, r.id);
            const grid = this._qm('[data-cp-mgrid]');
            const t = grid && grid.querySelector(`[data-cp-mtimg="${r.id}"]`);
            if (t) t.innerHTML = this._mImgHtml(id, r, shown);
            const dock = this._q('[data-cp-dock]');
            const p = dock && dock.querySelector(`[data-cp-mprev="${r.id}"]`);
            if (p) p.innerHTML = this._mImgHtml(id, r, shown);
        },

        // ── thumbnails (memory only) ────────────────────────────────────

        _mGet(id, r) {
            this._mSets();
            const k = this._mKey(id, r.id);
            const c = this._mTh.get(k);
            if (c) return c.p;
            const ent = { p: null, v: undefined };
            ent.p = this._mLimit(() => {
                const M = this._mS;
                const wanted = M && M.imageId === id && (M.sel === r.id || M.rows.some(x => x.id === r.id));
                return wanted ? this._mLoad(id, r) : Promise.resolve(null);
            }).then((v) => {
                if (v == null) { this._mTh.delete(k); return null; }
                ent.v = v;
                return v;
            });
            this._mTh.set(k, ent);
            while (this._mTh.size > CACHE_MAX) this._mTh.delete(this._mTh.keys().next().value);
            return ent.p;
        },

        _mLimit(fn) {
            const q = this._mQ || (this._mQ = { n: 0, list: [] });
            return new Promise((resolve) => {
                const run = async () => {
                    q.n++;
                    let v;
                    try { v = await fn(); } catch (e) { v = { icon: '⚠', note: 'The picture could not be read: ' + ((e && e.message) || e) }; }
                    q.n--;
                    resolve(v);
                    const nx = q.list.shift();
                    if (nx) nx();
                };
                if (q.n < 3) run(); else q.list.push(run);
            });
        },

        async _mLoad(id, r) {
            const why = this._mWhyNot(r);
            if (why) return why;
            const parts = [];
            let off = 0, total = 0;
            while (off < r.size) {
                const res = await this.m.fsRead(id, r.id, off, Math.min(READ_PIECE, r.size - off));
                if (!res || !res.ok) return { icon: '⚠', note: (res && res.error) || 'The picture could not be read.' };
                const u = toU8(res.result && res.result.bytes);
                if (!u.length) break;
                parts.push(u); off += u.length; total += u.length;
            }
            const all = new Uint8Array(total);
            let p = 0;
            for (const u of parts) { all.set(u, p); p += u.length; }
            const url = await this._mDraw(all, MIME[r.sig]);
            return url ? { url } : { icon: '🖼', note: 'VIPER could not draw this picture. The content may be damaged, or partly overwritten if the entry is deleted.' };
        },

        /** Bytes → small JPEG data URI (≤360 px), drawn in memory. null when it cannot be drawn. */
        _mDraw(u8, mime) {
            if (typeof Image === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL || typeof document === 'undefined') return Promise.resolve(null);
            return new Promise((resolve) => {
                const url = URL.createObjectURL(new Blob([u8], { type: mime || 'image/jpeg' }));
                const done = (v) => { try { URL.revokeObjectURL(url); } catch (_) {} resolve(v); };
                const img = new Image();
                img.onload = () => {
                    try {
                        const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
                        const sc = Math.min(1, THUMB_PX / Math.max(w, h));
                        const c = document.createElement('canvas');
                        c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
                        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                        done(c.toDataURL('image/jpeg', 0.82));
                    } catch (_) { done(null); }
                };
                img.onerror = () => done(null);
                img.src = url;
            });
        },

        // ── places ──────────────────────────────────────────────────────

        _mPlacesHtml(M) {
            const rows = M.rows.map(r => {
                const x = r.exif || {};
                const raw = (x.gpsRaw || []).map(([k, v]) => `${k} ${valText(v)}`).join('; ');
                const dec = x.gpsLat != null && x.gpsLon != null ? `${Number(x.gpsLat).toFixed(6)}, ${Number(x.gpsLon).toFixed(6)}` : '';
                return `<tr class="cp-row ${M.sel === r.id ? 'is-sel' : ''}" data-cp-act="m-sel" data-id="${esc(r.id)}">
                    <td class="cp-name"><span class="mp-mono mp-break">P${esc(r.vol)} ${esc(r.path || r.name || '')}</span> ${this._mChips(M.imageId, r, Number(r.hits) || 0)}</td>
                    <td>${esc([x.make, x.model].filter(Boolean).join(' ')) || '<span class="mp-novalue">no value</span>'}</td>
                    <td class="cp-time">${x.takenRaw ? esc(valText(x.takenRaw)) : '<span class="mp-novalue">no value</span>'}</td>
                    <td><span class="mp-mono mp-break">${esc(raw)}</span>${dec ? `<div class="mp-sub">${esc(dec)} (decimal, worked out by VIPER)</div>` : ''}</td>
                    <td class="cp-acts">${dec ? `<button class="mp-link" data-cp-act="m-copy" data-v="${esc(dec)}">Copy coordinates</button>` : ''}</td>
                </tr>`;
            }).join('');
            return `<table class="cp-table cp-ltable"><thead><tr><th>Partition + path</th><th>Camera (EXIF)</th><th>Original time (EXIF, as stored)</th><th>GPS (as stored)</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
        },

        // ── dock ────────────────────────────────────────────────────────

        async _mSelect(eid, keep) {
            const M = this._mS;
            if (!M) return;
            const k = Number(eid);
            if (!keep || !M.info || !M.info.entry || M.info.entry.id !== k) { M.info = null; M.infoErr = null; }
            M.sel = k;
            this._paintMGrid();
            this._paintMDock();
            let r;
            try { r = await this.m.mediaInfo(M.imageId, k); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (this._mS !== M || M.sel !== k) return;
            if (!r || !r.ok || !r.result || !r.result.entry) M.infoErr = (r && r.error) || 'This entry could not be read from the index.';
            else { M.info = r.result; M.infoErr = null; }
            this._paintMDock();
        },

        _mEntry() {
            const M = this._mS;
            if (!M || M.sel == null) return null;
            const row = M.rows.find(x => x.id === M.sel) || null;
            const info = M.info && M.info.entry && M.info.entry.id === M.sel ? M.info : null;
            if (!info) return row;
            return Object.assign({}, row || {}, info.entry, { mediaType: info.mediaType || (row && row.mediaType) || null, exif: row ? row.exif : null });
        },
        _mHits() {
            const M = this._mS;
            if (!M) return [];
            if (M.info && M.info.entry && M.info.entry.id === M.sel) return M.info.hits || [];
            const row = M.rows.find(x => x.id === M.sel);
            return (row && row.hitList) || [];
        },

        _paintMDock() {
            const M = this._mS;
            const dock = this._q('[data-cp-dock]');
            if (!M || !dock || !MVIEWS[this.st.view]) return;
            if (M.sel == null) return this._paintDock(M.img || this._img());
            const id = M.imageId;
            const e = this._mEntry();
            if (!e) {
                dock.innerHTML = `<div class="cp-mdock">${M.infoErr ? `<div class="cp-errbox">${esc(M.infoErr)}</div>` : '<div class="mp-sub">Reading…</div>'}
                    <button class="mp-link" data-cp-act="m-unsel">Close</button></div>`;
                return;
            }
            const info = M.info && M.info.entry && M.info.entry.id === M.sel ? M.info : null;
            const hits = this._mHits();
            const pic = e.mediaType === 'picture';
            const shown = this._mShown(id, e.id);
            const key = this.m.constructor && this.m.constructor.matchKey ? this.m.constructor.matchKey(e) : null;
            const dec = this.m.decisionOf(id, e);
            const flagged = this.m.isFlagged(id, e.id), note = this.m.noteOf(id, e.id);
            const utc = this._isUtc(id, e.vol), fat = this._isFat(id, e.vol);
            const noContent = e.isDir || e.readable === 'none' || e.readable === 'encrypted';
            const hitBoxes = hits.map(h => `<div class="cp-hit"><div class="cp-hit-h">Hash match result</div>
                <div><b>${esc(h.setName || 'set ' + h.setId)}</b>${h.setVersion ? ' v' + esc(h.setVersion) : ''} <span class="mp-sub">· ${esc(KIND[h.setKind] || h.setKind || '')}</span></div>
                <div class="mp-sub">Imported ${esc(fmtUtc(h.importedAt))}</div>
                <div>Category as stored: ${catHtml(h.categories)}</div>
                <div>Matched on: ${esc(algoText(h.algos))}</div></div>`).join('');
            const decHtml = hits.length || dec ? `
                ${hits.length ? `<div class="cp-mline">${esc(DOCK_LINE)}</div>` : ''}
                <div class="cp-mdec">
                    <button class="mp-btn ${dec && dec.decision === 'confirmed' ? 'is-on' : ''}" data-cp-act="m-decide" data-d="confirmed" ${key ? '' : 'disabled'}>Confirm match</button>
                    <button class="mp-btn ${dec && dec.decision === 'not_confirmed' ? 'is-on' : ''}" data-cp-act="m-decide" data-d="not_confirmed" ${key ? '' : 'disabled'}>Not confirmed</button>
                    <button class="mp-btn ${flagged ? 'is-on' : ''}" data-cp-act="fs-flag" data-id="${esc(e.id)}">⚑ ${flagged ? 'Flagged by you' : 'Flag'}</button>
                </div>
                ${dec ? `<div class="mp-sub">Your decision: <b>${esc(DEC[dec.decision] || dec.decision)}</b> · ${esc(dec.by || '')} · ${esc(fmtUtc(dec.at))} <button class="mp-link" data-cp-act="m-decide" data-d="cleared">Clear</button></div>` : ''}
                ${key ? '' : '<div class="mp-sub">This file has no hash, so a decision cannot be kept for it.</div>'}` : '';
            // EXIF (full when read; else the brief from the list)
            const ex = info && info.exif;
            const tag = (g, k) => { const grp = ex && (ex.groups || []).find(x => x.id === g); const t = grp && grp.tags.find(p => p[0] === k); return t ? valText(t[1]) : ''; };
            const brief = e.exif || {};
            const make = ex ? [tag('ifd0', 'Make'), tag('ifd0', 'Model')].filter(Boolean).join(' ') : [brief.make, brief.model].filter(Boolean).join(' ');
            const taken = ex ? tag('exif', 'DateTimeOriginal') : valText(brief.takenRaw);
            const offs = ex ? tag('exif', 'OffsetTimeOriginal') : '';
            const gpsTags = ex ? (((ex.groups || []).find(x => x.id === 'gps') || {}).tags || []).filter(p => /^GPS(Latitude|Longitude|Altitude)(Ref)?$/.test(p[0])) : (brief.gpsRaw || []);
            const gll = ex ? ex.gps : (brief.gpsLat != null ? { lat: brief.gpsLat, lon: brief.gpsLon } : null);
            const rows = [
                ['Path', `P${e.vol} ${e.path || ''}`, 'mono'],
                ['State', e.allocated === false ? 'Deleted. Content is read from where the entry says it was; it may still have been overwritten.' : 'In use'],
                ['Size', fmtBytes(e.size)],
                ['File signature', e.sig || ''],
                ['Modified', this._t(e.modified, utc)],
                ['Created', this._t(e.created, utc)],
                ['MD5', e.md5 || '', 'mono'], ['SHA-1', e.sha1 || '', 'mono'],
            ];
            if (pic) {
                if (ex && ex.state === 'none') rows.push(['EXIF', 'The picture holds no EXIF block VIPER could read.']);
                else if (ex && ex.state === 'error') rows.push(['EXIF', ex.error || 'The EXIF could not be read.']);
                else {
                    rows.push(['Camera (EXIF)', make]);
                    rows.push(['Original time (EXIF)', taken, '', taken ? (offs ? `As stored in the picture, with the offset it stores: ${offs}` : 'As stored in the picture. No time zone is recorded with it.') : '']);
                    if (gpsTags.length) rows.push(['GPS (EXIF)', `<span class="mp-mono mp-break">${esc(gpsTags.map(([k, v]) => `${k} ${valText(v)}`).join('; '))}</span>${gll && gll.lat != null ? `<div class="mp-sub">${esc(Number(gll.lat).toFixed(6) + ', ' + Number(gll.lon).toFixed(6))} (decimal, worked out by VIPER)</div>` : ''}`, 'html']);
                    if (ex && ex.truncated) rows.push(['EXIF read', 'From the first 4 MiB of the picture only.']);
                }
            }
            const al = info && info.alsoAt;
            if (al && al.count) {
                rows.push(['Also at', `<div>${esc(n(al.count))} other path${al.count === 1 ? '' : 's'} (same hash${al.algo ? ', ' + (al.algo === 'sha1' ? 'SHA-1' : 'MD5') : ''})</div>`
                    + al.rows.map(x => `<div><button class="mp-link mp-break" data-cp-act="m-sel" data-id="${esc(x.id)}">P${esc(x.vol)} ${esc(x.path || '')}</button>${x.deleted ? ' <span class="cp-chip cp-chip-del">Deleted</span>' : ''}</div>`).join('')
                    + (al.count > al.rows.length ? `<div class="mp-sub">First ${n(al.rows.length)} shown.</div>` : ''), 'html']);
            }
            if (e.nsrl) rows.push(['NSRL', 'known software file (NSRL)']);
            if (note) rows.push(['Your note', note]);
            const allTags = ex && (ex.groups || []).some(g => (g.tags || []).length)
                ? `<details class="mp-how"><summary>All EXIF values read (${n((ex.groups || []).reduce((a, g) => a + (g.tags || []).length, 0))})</summary>
                    <table class="cp-table">${(ex.groups || []).map(g => `<tr><th colspan="2">${esc(g.label || g.id)}</th></tr>${(g.tags || []).map(([k, v]) => `<tr><td class="mp-mono">${esc(k)}</td><td class="mp-break">${esc(valText(v))}</td></tr>`).join('')}`).join('')}</table></details>` : '';
            dock.innerHTML = `<div class="cp-mdock">
                <div class="cp-dhead"><div class="cp-dname">${pic ? '🖼' : e.mediaType === 'video' ? '🎞' : '📄'} <b class="mp-break">${esc(e.name || '(no name)')}</b> ${this._mChips(id, e, hits.length)}</div>
                    <button class="mp-x" data-cp-act="m-unsel" title="Close">×</button></div>
                <div class="cp-mprev ${pic && !shown ? 'is-blur' : ''}" data-cp-mprev="${esc(e.id)}">${this._mImgHtml(id, e, shown)}</div>
                ${pic && !shown && !this._mWhyNot(e) ? `<button class="mp-btn" data-cp-act="m-reveal" data-id="${esc(e.id)}" data-where="dock">👁 Reveal (logged)</button>` : ''}
                ${hitBoxes}
                ${decHtml}
                ${M.infoErr ? `<div class="cp-errbox">${esc(M.infoErr)}</div>` : !info ? '<div class="mp-sub">Reading details…</div>' : ''}
                ${this._kv(rows)}
                ${allTags}
                <div class="cp-actions">
                    ${this._vBtnHtml ? this._vBtnHtml(e) : ''}
                    ${hits.length ? '' : `<button class="mp-btn ${flagged ? 'is-on' : ''}" data-cp-act="fs-flag" data-id="${esc(e.id)}">⚑ ${flagged ? 'Flagged by you' : 'Flag'}</button>`}
                    <button class="mp-btn" data-cp-act="fs-note" data-id="${esc(e.id)}">✎ ${note ? 'Edit note' : 'Note'}</button>
                    <button class="mp-btn" data-cp-act="fs-goto" data-id="${esc(e.id)}" data-parent="${esc(e.parent == null ? '' : e.parent)}">Show in File system</button>
                    <button class="mp-btn" data-cp-act="fs-export" data-id="${esc(e.id)}" ${noContent ? 'disabled' : ''}>Export copy (logged)</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="copy" data-v="${esc(`P${e.vol} ${e.path || ''}`)}">Copy path</button>
                </div>
                <span class="mp-chip cp-prov" title="Where this came from: image · partition · path">E01 P${esc(e.vol)} ${esc(e.path || '')}</span>
                <div class="mp-dock-foot">${fat ? 'Times are as FAT stored them, with no time zone.' : 'Times are $STANDARD_INFORMATION times, in UTC.'} Only you confirm a match or flag a file.</div>
            </div>`;
            if (pic && !this._mWhyNot(e)) this._mGet(id, e).then(() => this._mFill(id, e));
        },

        // ── hash-set library ────────────────────────────────────────────

        async _openHsLib() {
            this._closeModal();
            const ov = document.createElement('div');
            ov.className = 'mp-modal';
            ov.setAttribute('data-cp-modal', '');
            document.body.appendChild(ov);
            this._modal = ov;
            this._hsM = { el: ov, form: null, list: null, err: null };
            ov.addEventListener('click', (ev) => this._hsClick(ev));
            this._hsPaint();
            await this._hsReload();
        },
        _hsOpen() { return !!(this._hsM && this._modal && this._modal === this._hsM.el); },
        async _hsReload() {
            const S = this._hsM;
            let r;
            try { r = await this.m.hsList(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (this._hsM !== S) return;
            if (!r || !r.ok) S.err = (r && r.error) || 'The hash-set library could not be read.';
            else { S.err = null; S.list = r; }
            this._hsPaint();
        },
        _hsJobHtml() {
            const j = this.m.hsJob();
            if (!j) return '';
            const p = j.p || {};
            let txt = 'Starting…', bar = '';
            if (p.phase === 'check') { txt = `Checking the file's SHA-256 · ${shortBytes(p.bytes || 0)} of ${shortBytes(p.bytesTotal || 0)}`; bar = this._pbar(p.bytes, p.bytesTotal); }
            else if (p.phase === 'nsrl') { txt = `Reading the NSRL · ${n(p.rows)} of ${n(p.rowsTotal)} rows`; bar = this._pbar(p.rows, p.rowsTotal); }
            else if (p.bytesTotal) { txt = `Reading · ${shortBytes(p.bytes || 0)} of ${shortBytes(p.bytesTotal)} · ${n(p.records)} hashes`; bar = this._pbar(p.bytes, p.bytesTotal); }
            return `<div class="cp-hsjob"><div><b>Importing ${esc(j.sourceName || KIND[j.setKind] || '')}</b> <span class="mp-sub">${esc(txt)}</span></div>${bar}
                <div class="cp-actions"><button class="mp-btn" data-cp-h="cancel-job">Cancel import</button></div></div>`;
        },
        _hsPaint() {
            const S = this._hsM;
            if (!this._hsOpen()) return;
            const L = S.list;
            const job = this.m.hsJob();
            const sets = (L && L.sets) || [];
            const ns = L && L.nsrl;
            let body;
            if (S.err) body = `<div class="cp-errbox">${esc(S.err)}</div>`;
            else if (!L) body = '<div class="mp-sub">Reading the library…</div>';
            else {
                const alt = (x) => (x.info && x.info.alternativeHashes ? ` · ${n(x.info.alternativeHashes)} alternative hash value(s) (e.g. PhotoDNA) stored, never compared` : '');
                body = `<div class="cp-sec">Hash sets</div>
                    ${sets.length ? `<table class="cp-table"><thead><tr><th>Name</th><th>Type</th><th class="cp-num">Hashes</th><th>Category (as stored)</th><th>Imported</th><th></th></tr></thead><tbody>
                        ${sets.map(x => `<tr><td><b>${esc(x.name || '')}</b>${x.version ? ' v' + esc(x.version) : ''}<div class="mp-sub mp-break">${esc(x.sourceName || '')}${alt(x)}</div></td>
                            <td>${esc(KIND[x.kind] || x.kind || '')}</td><td class="cp-num">${n(x.count)}</td>
                            <td>${x.kind === 'list' ? (x.category ? `“${esc(x.category)}”` : '<span class="mp-novalue">no category value</span>') : '<span class="mp-sub">per hash, as in the file</span>'}</td>
                            <td class="cp-time">${esc(fmtUtc(x.importedAt))}${x.importedBy ? `<div class="mp-sub">${esc(x.importedBy)}</div>` : ''}</td>
                            <td><button class="mp-link" data-cp-h="rm-set" data-id="${esc(x.id)}" ${job ? 'disabled' : ''}>Remove</button></td></tr>`).join('')}
                    </tbody></table>` : '<div class="mp-sub">No hash set imported yet.</div>'}
                    <div class="cp-sec">Known software (NSRL)</div>
                    ${ns && ns.present ? `<div class="cp-msets"><span class="cp-grow">${n(ns.md5Count)} MD5 · ${n(ns.sha1Count)} SHA-1 values${(ns.sources || []).length ? ` from ${(ns.sources || []).map(s => `${esc(s.name || '')}${s.version ? ' ' + esc(s.version) : ''} <span class="mp-sub">(${esc(fmtUtc(s.importedAt))})</span>`).join(', ')}` : ''}</span>
                        <button class="mp-link" data-cp-h="rm-nsrl" ${job ? 'disabled' : ''}>Remove</button></div>`
                        : '<div class="mp-sub">No NSRL imported. Files in the NSRL (known software) are hidden from lists once one is imported.</div>'}`;
            }
            const F = S.form;
            const form = F ? `<div class="cp-hsform">
                    <div class="cp-sec">Import ${esc(KIND[F.kind] || F.kind)}</div>
                    <div class="mp-sub mp-mono mp-break">${esc(F.path)}${F.size != null ? ' · ' + esc(shortBytes(F.size)) : ''}</div>
                    ${F.kind === 'nsrl' ? '<div class="mp-sub">VIPER reads the MD5 and SHA-1 values into its own compact lookup. The RDS file can be moved after the import.</div>' : `
                    <label class="cp-field">Name shown for this set<input class="cp-input" data-cp-hsname maxlength="120" value="${esc(F.name || '')}"></label>
                    ${F.kind === 'list' ? '<label class="cp-field">Category value for every hash in this list (optional; shown exactly as you type it)<input class="cp-input" data-cp-hscat maxlength="120"></label>' : '<div class="mp-sub">Category values are kept exactly as stored for each hash in the file.</div>'}`}
                    <label class="cp-field">Expected SHA-256 of the file (optional; the import stops if it differs)<input class="cp-input mp-mono" data-cp-hsexp maxlength="64"></label>
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-h="import">Import</button><button class="mp-btn mp-btn-quiet" data-cp-h="back">Cancel</button></div>
                </div>` : '';
            S.el.innerHTML = `<div class="mp-modal-card glass-card cp-hslib" role="dialog" aria-label="Hash-set library">
                <div class="mp-modal-h"><h3>#️⃣ Hash-set library</h3><button class="mp-x" data-cp-h="close" title="Close (Esc)">×</button></div>
                <div class="mp-sub">Kept in VIPER's data folder on this computer, not in the case, and used for every case. Only MD5 and SHA-1 values are compared. Alternative hashes such as PhotoDNA are stored but never compared. Nothing is sent anywhere.</div>
                <div data-cp-hsjob>${this._hsJobHtml()}</div>
                ${body}
                ${form || (job ? '' : `<div class="cp-sec">Import</div><div class="cp-actions">
                    <button class="mp-btn" data-cp-h="pick" data-k="vics">VICS JSON (1.x / 2.0)…</button>
                    <button class="mp-btn" data-cp-h="pick" data-k="list">MD5 / SHA-1 list…</button>
                    <button class="mp-btn" data-cp-h="pick" data-k="nsrl">NSRL RDSv3 (SQLite)…</button></div>
                    <div class="mp-caveat">After an import or a removal, compare again on each computer image to bring its hash match results up to date. There is no export back out of the library.</div>`)}
            </div>`;
        },
        async _hsClick(ev) {
            const S = this._hsM;
            if (!S) return;
            if (ev.target === S.el) return this._closeModal();
            const b = ev.target.closest && ev.target.closest('[data-cp-h]');
            if (!b) return;
            const w = b.getAttribute('data-cp-h');
            const val = (sel) => { const x = S.el.querySelector(sel); return x && x.value != null ? String(x.value).trim() : ''; };
            switch (w) {
                case 'close': return this._closeModal();
                case 'back': S.form = null; return this._hsPaint();
                case 'pick': {
                    const kind = b.getAttribute('data-k');
                    const r = await this.m.hsPick(kind);
                    if (this._hsM !== S) return;
                    if (!r || !r.ok) { if (r && r.code !== 'CANCELLED') this._toast(r.error || 'The file could not be chosen.', 'error'); return; }
                    S.form = { kind, path: r.path, name: r.name || String(r.path || '').split(/[\\/]/).pop(), size: r.size };
                    return this._hsPaint();
                }
                case 'import': {
                    const F = S.form;
                    if (!F) return;
                    const exp = val('[data-cp-hsexp]');
                    if (exp && !/^[0-9a-f]{64}$/i.test(exp)) return this._toast('The expected SHA-256 must be 64 hexadecimal characters.', 'error');
                    b.disabled = true;
                    const r = await this.m.hsImport({ kind: F.kind, path: F.path, name: F.kind === 'nsrl' ? undefined : (val('[data-cp-hsname]') || F.name),
                        category: F.kind === 'list' ? (val('[data-cp-hscat]') || undefined) : undefined, expectHash: exp || undefined });
                    if (this._hsM !== S) return;
                    if (!r || !r.ok) { this._toast((r && r.error) || 'The import could not be started.', 'error'); b.disabled = false; return; }
                    S.form = null;
                    return this._hsPaint();
                }
                case 'cancel-job': b.disabled = true; await this.m.hsCancel(); return;
                case 'rm-set': case 'rm-nsrl': {
                    const L = S.list || {};
                    const x = w === 'rm-set' ? (L.sets || []).find(s => String(s.id) === b.getAttribute('data-id')) : null;
                    if (w === 'rm-set' && !x) return;
                    const what = x ? `the hash set “${esc(x.name || '')}”` : 'the NSRL';
                    if (typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm(`Remove ${what} from the hash-set library?<br><br>It is removed for every case on this computer. Hash match results already worked out stay until you compare again. Your decisions are kept.`, { okText: 'Remove', danger: true });
                        if (!ok) return;
                    }
                    const r = await this.m.hsRemove(x ? { setId: x.id } : { nsrl: true });
                    if (!r || !r.ok) return this._toast((r && r.error) || 'It could not be removed.', 'error');
                    this._toast(x ? `Hash set “${x.name || ''}” removed from the library.` : 'NSRL removed from the library.', 'success');
                    return this._hsOpen() ? this._hsReload() : undefined;
                }
                default:
            }
        },
        _onHs(d) {
            const p = d.p || {};
            if (this._hsOpen()) {
                if (!d.done) {
                    const slot = this._hsM.el.querySelector('[data-cp-hsjob]');
                    if (slot && p.phase !== 'start') slot.innerHTML = this._hsJobHtml();
                    else this._hsPaint();
                }
            }
            if (!d.done) return;
            if (p.result === 'imported') {
                const rec = p.record || {};
                if (p.setKind === 'nsrl') this._toast(`NSRL imported: ${n(rec.addedMd5)} MD5 and ${n(rec.addedSha1)} SHA-1 values added to VIPER's lookup. The RDS file can be moved now. Compare again on each image to use it.`, 'success');
                else this._toast(`Hash set “${rec.name || ''}” imported: ${n(rec.count)} hashes. Compare again on each image to use it.`, 'success');
            } else if (p.result === 'cancelled' || p.result === 'stopped') this._toast('The import was stopped.', 'info');
            else if (p.result) this._toast('The import did not finish: ' + (p.error || p.result), 'error');
            if (this._hsOpen()) this._hsReload();
            const im = this._img();
            if (im) {
                const r = this._afterFsChange(im.id, false);
                if (MVIEWS[this.st.view]) Promise.resolve(r).then(() => { if (this._alive() && MVIEWS[this.st.view]) this._paintMain(); });
            }
        },

        // ── events ──────────────────────────────────────────────────────

        _toastDone(d, im) {
            if (d.kind !== 'derive') return prev.toast.call(this, d, im);
            const o = d.out || {};
            const lab = im && im.id === d.imageId ? '' : ((this.m.image(d.imageId) || {}).label || 'Disk image') + ': ';
            if (o.result === 'done') {
                return this._toast(`${lab}${o.sets ? `Compared with ${n(o.sets)} hash set(s): ${n(o.hitFiles)} file(s) with a hash match result, for your review.` : 'No hash set is in the library yet.'} Found ${n(o.pictures)} picture(s) and ${n(o.videos)} video(s) by file signature.`, 'success');
            }
            if (o.result === 'stopped' || o.result === 'cancelled') return this._toast(lab + 'Comparing was stopped. Compare again to finish.', 'info');
            return this._toast(lab + 'Comparing did not finish: ' + (o.error || o.result || 'unknown error'), 'error');
        },

        _onFs(why, d) {
            if (why === 'hs') return this._onHs(d);
            const im = this._img();
            const mine = im && d.imageId === im.id;
            if (why === 'decisions') {
                this._paintNav();
                if (!mine) return;
                if (MVIEWS[this.st.view]) { this._paintMGrid(); this._paintMDock(); }
                else if (this.st.view === 'fs' && this._paintDetail) this._paintDetail();
                return this._fillBrought(im.id);
            }
            if (why === 'fs-done' && mine && d.kind === 'index') { this._mTh = null; this._mRev = null; this._mLogged = null; this._mS = null; }
            const r = prev.onFs.call(this, why, d);
            if (!mine || !MVIEWS[this.st.view]) return r;
            if (why === 'flags') { this._paintMGrid(); this._paintMDock(); return r; }
            if (d.kind === 'export') return r;
            const p = d.p || {};
            if (why === 'fs-done' || (why === 'fs-progress' && p.phase === 'start')) {
                return Promise.resolve(r).then(() => { if (this._alive() && MVIEWS[this.st.view] && this.st.imageId === im.id) this._paintMain(); });
            }
            return r;
        },

        _entryFor(eid) {
            const r = prev.entryFor.call(this, eid);
            if (r) return r;
            const M = this._mS;
            if (!M || M.imageId !== this.st.imageId) return null;
            const k = Number(eid);
            if (M.info && M.info.entry && M.info.entry.id === k) return M.info.entry;
            return M.rows.find(x => x.id === k) || null;
        },

        async _onClickExt(b, act, im, e) {
            const M = this._mS && im && this._mS.imageId === im.id ? this._mS : null;
            const idOf = () => Number(b.getAttribute('data-id'));
            switch (act) {
                case 'm-lib': return this._openHsLib();
                case 'm-compare': {
                    if (!im) return;
                    b.disabled = true;
                    const r = await this.m.deriveStart(im.id);
                    if (r && !r.ok && r.code === 'BUSY') { this._toast(r.error || 'Another job is running on this image. Compare again when it finishes.', 'info'); b.disabled = false; }
                    else if (!r || !r.ok) b.disabled = false;
                    return;
                }
                case 'm-filter': {
                    if (!M) return;
                    const f = b.getAttribute('data-f') || 'all';
                    const v = f === 'hits' ? 'hits' : 'media';
                    M.filter = f; M.view = v; M.sel = null; M.info = null;
                    if (f === 'caches') M.type = '';
                    if (this.st.view !== v) { this.st.view = v; this._paintNav(); return this._paintMain(); }
                    this._paintMTools();
                    this._paintMDock();
                    return this._loadMedia(false);
                }
                case 'm-type': {
                    if (!M) return;
                    M.type = b.getAttribute('data-t') || '';
                    this._paintMTools();
                    return this._loadMedia(false);
                }
                case 'm-more': b.disabled = true; return M ? this._loadMedia(true) : undefined;
                case 'm-sel': return M ? this._mSelect(idOf()) : undefined;
                case 'm-unsel': if (!M) return; M.sel = null; M.info = null; this._paintMGrid(); return this._paintMDock();
                case 'm-open': {
                    if (!im) return;
                    const T = this._mst(im.id, 'hits');
                    T.sel = idOf(); T.info = null;
                    this.st.view = 'hits';
                    this._paintNav();
                    return this._paintMain();
                }
                case 'm-reveal': {
                    if (!M) return;
                    const k = idOf();
                    b.disabled = true;
                    let r;
                    try { r = await this.m.mediaReveal(im.id, 'one', [k], 1, M.view); } catch (x) { r = { ok: false, error: String((x && x.message) || x) }; }
                    if (!r || !r.ok) { this._toast('The reveal could not be logged, so the preview stays hidden: ' + ((r && r.error) || 'unknown error'), 'error'); b.disabled = false; return; }
                    this._mSets();
                    this._mRev.add(this._mKey(im.id, k)); this._mLogged.add(this._mKey(im.id, k));
                    this._paintMGrid();
                    return this._paintMDock();
                }
                case 'm-revealall': {
                    if (!M) return;
                    if (typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm('Reveal every preview for this session?<br><br>Previews stay unblurred until you close VIPER or choose Blur again. Each preview shown is logged in the case audit.', { okText: 'Reveal all' });
                        if (!ok) return;
                    }
                    try { sessionStorage.setItem(ALL_KEY, '1'); } catch (_) {}
                    await this._mBulkLog();
                    this._paintMHead(); this._paintMTools(); this._paintMGrid();
                    return this._paintMDock();
                }
                case 'm-decide': {
                    if (!M) return;
                    const ent = this._mEntry();
                    if (!ent) return;
                    const d = b.getAttribute('data-d');
                    if (d !== 'confirmed' && d !== 'not_confirmed' && d !== 'cleared') return;
                    const cur = this.m.decisionOf(im.id, ent);
                    if (d !== 'cleared' && cur && cur.decision === d) return;
                    b.disabled = true;
                    const r = await this.m.setDecision(im.id, ent, d, this._mHits());
                    if (r && !r.ok && r.code === 'NO_HASH') this._toast(r.error, 'info');
                    if (!r || !r.ok) b.disabled = false;
                    return;
                }
                case 'm-blurall': return M ? this._mBlurAgain(M) : undefined;
                case 'm-copy': {
                    try { await navigator.clipboard.writeText(b.getAttribute('data-v') || ''); this._toast('Coordinates copied', 'success'); } catch (_) {}
                    return;
                }
                default:
                    return prev.click ? prev.click.call(this, b, act, im, e) : undefined;
            }
        },

        async _mBlurAgain(M, keepSetting) {
            try { sessionStorage.setItem(ALL_KEY, '0'); } catch (_) {}
            if (!keepSetting) { try { localStorage.setItem(BLUR_KEY, '1'); } catch (_) {} }
            this._mSets();
            for (const k of [...this._mRev]) if (k.startsWith(M.imageId + '|')) this._mRev.delete(k);
            for (const k of [...this._mLogged]) if (k.startsWith(M.imageId + '|')) this._mLogged.delete(k);
            try { await this.m.mediaReveal(M.imageId, 'blur-on', [], 0, M.view); } catch (_) {}
            this._paintMHead(); this._paintMTools(); this._paintMGrid();
            return this._paintMDock();
        },

        async _onChangeExt(e) {
            const t = e.target;
            const M = this._mS;
            if (t && t.matches && t.matches('[data-cp-mblur]')) {
                if (!M) return;
                if (t.checked) return this._mBlurAgain(M);
                try { localStorage.setItem(BLUR_KEY, '0'); } catch (_) {}
                await this._mBulkLog();
                this._paintMHead(); this._paintMTools(); this._paintMGrid();
                return this._paintMDock();
            }
            if (t && t.matches && t.matches('[data-cp-mnsrl]')) {
                if (!M) return;
                M.showNsrl = !!t.checked;
                return this._loadMedia(false);
            }
            if (prev.change) return prev.change.call(this, e);
        },
    });
})(typeof window !== 'undefined' ? window : globalThis);
