/**
 * Mobile Parser — media gallery (mixin for MobileParserUI)
 * ─────────────────────────────────────────────────────────────────────────
 * Media opens as a gallery: tiles grouped by day, sorted by the date taken
 * (EXIF) or the file's modified date, newest or oldest first, with a
 * Photos / Videos / Other switch. One click selects a tile and shows the
 * file and its EXIF in the dock; double-click (or Enter, or View large)
 * opens the large viewer.
 *
 * Rules: Blur thumbnails is the investigator's choice (off by default;
 * when on, pictures stay blurred until revealed); dates are shown as stored; items
 * without the chosen date go last, never guessed; every tile carries its
 * source chip; evidence is read-only.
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

    const MODE_KEY = 'viperMobileParserMediaMode';      // 'table' = table; anything else = gallery
    const BLUR_KEY = 'viperMobileParserBlur';           // '1' = on; anything else = off (the default)
    const REVEAL_ALL_KEY = 'viperMobileParserRevealAll'; // sessionStorage: '1' = revealed for this session
    const GAL_KEY = 'viperMobileParserGallery';         // { by, dir, type, size }
    const SIZES = { s: 112, m: 160, l: 220 };
    const GAP = 8, PAD = 8, HEAD = 30, CAP = 36;
    const THUMB_CONCURRENCY = 4;
    const UI_THUMB_CAP = 800;
    const TYPE_ICON = { photo: '🖼️', video: '🎞️', audio: '🎵', other: '📄' };
    const TYPES = [['all', 'All', 'Every media file'], ['photo', 'Photos', 'Pictures'], ['video', 'Videos', 'Videos'], ['other', 'Other', 'Audio and other files']];

    const plural = (n, one, many) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;

    Object.assign(UI.prototype, {

        // ─── preferences ────────────────────────────────────────────────

        _mediaMode() { try { return localStorage.getItem(MODE_KEY) === 'table' ? 'table' : 'gallery'; } catch (_) { return 'gallery'; } },
        _isGallery() { return this.st.view === 'list' && this.st.kind === 'media' && this._mediaMode() === 'gallery'; },
        _blurOn() { try { return localStorage.getItem(BLUR_KEY) === '1'; } catch (_) { return false; } },
        _revealAll() { try { return sessionStorage.getItem(REVEAL_ALL_KEY) === '1'; } catch (_) { return false; } },
        _gst() {
            if (!this._gs) {
                let s = {};
                try { s = JSON.parse(localStorage.getItem(GAL_KEY) || '{}') || {}; } catch (_) { s = {}; }
                const ad = A();
                this._gs = {
                    by: ad && ad.GALLERY_BY[s.by] ? s.by : 'best',
                    dir: s.dir === 'asc' ? 'asc' : 'desc',
                    type: ['all', 'photo', 'video', 'other'].includes(s.type) ? s.type : 'all',
                    size: SIZES[s.size] ? s.size : 'm',
                };
            }
            return this._gs;
        },
        _gsave() { try { localStorage.setItem(GAL_KEY, JSON.stringify(this._gst())); } catch (_) {} },
        _gkey(rid) { return (this._listExt ? this._listExt.id : '') + '|' + rid; },
        _gShown(rid) {
            if (!this._blurOn() || this._revealAll()) return true;
            return !!(this._gRevealed && this._gRevealed.has(this._gkey(rid)));
        },

        _galSegHtml() {
            const g = this._mediaMode() === 'gallery';
            return `<span class="mp-seg" title="How media is shown">
                <button class="${g ? 'is-on' : ''}" data-mp-act="mediamode" data-mode="gallery">▦ Gallery</button><button class="${g ? '' : 'is-on'}" data-mp-act="mediamode" data-mode="table">☰ Table</button></span>`;
        },

        // ─── paint ──────────────────────────────────────────────────────

        async _paintGallery(main, ext, tok) {
            const ad = A();
            this._closeViewer(true);
            if (this._gRO) { try { this._gRO.disconnect(); } catch (_) {} this._gRO = null; }
            main.innerHTML = `
                <div class="mp-listwrap">
                    <div class="mp-listhead">
                        <h2>🖼️ Media</h2>
                        <span class="mp-sub" data-mp-listcount>Loading…</span>
                        ${this._galSegHtml()}
                        <input type="text" class="mp-filter" data-mp-filter placeholder="Filter by name, path or type" value="${esc(this.st.filter)}" autocomplete="off" spellcheck="false">
                        ${this._chipsHtml()}
                    </div>
                    <div class="mp-gtools" data-mp-gtools></div>
                    <div class="mp-gal" data-mp-gscroll tabindex="-1"><div class="mp-gcanvas" data-mp-gcanvas></div></div>
                </div>`;
            this._galOn = false;
            this._gl = null;
            this._gRange = '';
            this._gThumb = new Map();
            this._gQ = []; this._gPending = new Set(); this._gActive = 0; this._gVis = new Set();
            this._gRevealed = this._gRevealed || new Set();
            this._paintDock([], 'Reading…');
            const res = await this.m.loadRecords(ext, 'media');
            if (tok !== this._paintTok) return;
            this._res = res;
            this._all = res.records || [];
            this._rows = this._all;
            this._listExt = ext;
            this._listKind = 'media';
            this._noteMap = null;
            this._gByRid = new Map(this._all.map(r => [r.recordId, r]));
            if (res.state !== 'imported') {
                const text = res.state === 'error' ? (res.error || 'The list could not be read.') : ad.emptyStateText('media', res.state);
                main.querySelector('[data-mp-listcount]').textContent = res.state === 'not-parsed' ? 'not parsed' : res.state === 'zero' ? '0 returned' : '';
                main.querySelector('[data-mp-gcanvas]').innerHTML = `<div class="mp-emptylist">${esc(text)}</div>`;
                this._rows = [];
                this._insCards = ad.insightsFor('media', [], ext, res.notes);
                this._paintDock(this._insCards);
                return;
            }
            this._insCards = ad.insightsFor('media', this._all, ext, res.notes);
            this._galOn = true;
            const sc = main.querySelector('[data-mp-gscroll]');
            if (sc) {
                sc.addEventListener('scroll', () => {
                    if (this._graf) return;
                    this._graf = requestAnimationFrame(() => { this._graf = null; this._paintGalleryRows(); });
                });
                sc.addEventListener('dblclick', (e) => {
                    const t = e.target.closest && e.target.closest('[data-mp-gt]');
                    if (t && !e.target.closest('button')) this._openViewer(t.getAttribute('data-mp-gt'));
                });
                if (typeof ResizeObserver === 'function') {
                    let lastW = sc.clientWidth;
                    this._gRO = new ResizeObserver(() => {
                        if (!sc.isConnected) { try { this._gRO.disconnect(); } catch (_) {} return; }
                        if (sc.clientWidth === lastW) return;
                        lastW = sc.clientWidth;
                        this._galRelayout();
                    });
                    this._gRO.observe(sc);
                }
            }
            this._applyGalleryFilter();
            this._paintDock(this._insCards);
        },

        _applyGalleryFilter(keepScroll) {
            if (!this._galOn) return;
            const ad = A();
            const gs = this._gst();
            const pk = this.st.person && this.st.person.key;
            const day = this.st.day;
            const pre = (pk || day) ? this._all.filter(r => (!pk || r.personKey === pk) && (!day || ad.dayOf(r) === day)) : this._all;
            const o = ad.galleryOrder(pre, { by: gs.by, dir: gs.dir, type: gs.type, q: this.st.filter.trim() });
            this._gorder = o;
            const rows = [];
            for (const g of o.groups) for (const it of g.items) rows.push(it.r);
            this._rows = rows;
            const cnt = this._q('[data-mp-listcount]');
            if (cnt) cnt.textContent = o.shown === this._all.length
                ? plural(this._all.length, 'file', 'files')
                : `${o.shown.toLocaleString()} of ${plural(this._all.length, 'file', 'files')}`;
            this._paintGalTools();
            if (this.st.selId && !rows.some(r => r.recordId === this.st.selId)) this.st.selId = null;
            this._galLayout();
            const sc = this._q('[data-mp-gscroll]');
            if (sc && !keepScroll) {
                const p = this.st.selId && this._gl && this._gl.pos.get(this.st.selId);
                sc.scrollTop = p ? Math.max(0, this._gl.blocks[p.b].y - HEAD - PAD) : 0;
            }
            this._paintGalleryRows(true);
            if (this._isGallery()) this._paintDock(this._insCards, this._dockLead);
        },

        _paintGalTools() {
            const el = this._q('[data-mp-gtools]');
            if (!el || !this._gorder) return;
            const ad = A();
            const gs = this._gst();
            const c = this._gorder.counts;
            const blur = this._blurOn(), all = this._revealAll();
            el.innerHTML = `
                <span class="mp-seg" title="Which files">${TYPES.map(([k, l, t]) =>
                    `<button class="${gs.type === k ? 'is-on' : ''}" data-mp-act="gtype" data-type="${k}" title="${esc(t)}">${l} <b>${Number(c[k] || 0).toLocaleString()}</b></button>`).join('')}</span>
                <label class="mp-glabel">Sort by
                    <select class="mp-select" data-mp-gby title="Which date puts the files in order">
                        ${Object.keys(ad.GALLERY_BY).map(k => `<option value="${k}" ${gs.by === k ? 'selected' : ''}>${esc(ad.GALLERY_BY[k])}</option>`).join('')}
                    </select></label>
                <button class="mp-btn" data-mp-act="gdir" title="Change the order">${gs.dir === 'asc' ? '↑ Oldest first' : '↓ Newest first'}</button>
                <span class="mp-seg" title="Tile size">${['s', 'm', 'l'].map(k =>
                    `<button class="${gs.size === k ? 'is-on' : ''}" data-mp-act="gsize" data-size="${k}">${k.toUpperCase()}</button>`).join('')}</span>
                <span class="mp-spacer"></span>
                <label class="mp-glabel" title="When ticked, pictures and video stills stay blurred until you reveal them (remembered on this computer)"><input type="checkbox" data-mp-gblur ${blur ? 'checked' : ''}> Blur thumbnails</label>
                <button class="mp-btn" data-mp-act="grevealall" ${blur ? '' : 'disabled'} title="Show every thumbnail unblurred until VIPER is closed">${all ? 'Blur again' : 'Reveal all (this session)'}</button>
                <div class="mp-gnote mp-sub">Days follow the chosen date as stored in the record (a date stored with a time zone is grouped by its UTC day).
                    ${this._gorder.undated ? `${plural(this._gorder.undated, 'file has', 'files have')} no ${gs.by === 'taken' ? 'date taken' : gs.by === 'modified' ? 'modified date' : 'date taken or modified date'} and ${this._gorder.undated === 1 ? 'is' : 'are'} listed last.` : ''}</div>`;
        },

        // ─── layout (virtualised: day headers + rows of tiles) ──────────

        _galLayout() {
            const sc = this._q('[data-mp-gscroll]');
            const cv = this._q('[data-mp-gcanvas]');
            if (!sc || !cv || !this._gorder) { this._gl = null; return; }
            const W = Math.max(120, (sc.clientWidth || 800) - 2 * PAD);
            const T = SIZES[this._gst().size] || SIZES.m;
            const cols = Math.max(1, Math.floor((W + GAP) / (T + GAP)));
            const tw = Math.floor((W - (cols - 1) * GAP) / cols);
            const th = tw + CAP;
            const blocks = [];
            const pos = new Map();
            let y = PAD;
            for (const g of this._gorder.groups) {
                blocks.push({ head: true, y, h: HEAD, label: g.label, n: g.items.length, undated: !g.key });
                y += HEAD;
                for (let i = 0; i < g.items.length; i += cols) {
                    const items = g.items.slice(i, i + cols);
                    items.forEach((it, c) => pos.set(it.r.recordId, { b: blocks.length, c }));
                    blocks.push({ y, h: th, items });
                    y += th + GAP;
                }
            }
            this._gl = { cols, tw, th, blocks, pos, height: y + PAD };
            cv.style.height = this._gl.height + 'px';
            if (!this._gorder.shown) {
                cv.style.height = '';
                cv.innerHTML = `<div class="mp-emptylist">${this._all.length ? 'No file matches the filter.' : 'No media files.'}</div>`;
            }
        },

        _galRelayout() {
            const sc = this._q('[data-mp-gscroll]');
            if (!sc || !this._gl) return;
            // Keep the first visible tile in view.
            const anchorB = this._gl.blocks.find(b => b.y + b.h >= sc.scrollTop && !b.head);
            const anchor = anchorB && anchorB.items[0] && anchorB.items[0].r.recordId;
            this._galLayout();
            const p = (this.st.selId && this._gl && this._gl.pos.get(this.st.selId)) || (anchor && this._gl && this._gl.pos.get(anchor));
            if (p) sc.scrollTop = Math.max(0, this._gl.blocks[p.b].y - (this.st.selId ? HEAD + PAD : 0));
            this._paintGalleryRows(true);
        },

        _paintGalleryRows(force) {
            const sc = this._q('[data-mp-gscroll]');
            const cv = this._q('[data-mp-gcanvas]');
            const L = this._gl;
            if (!sc || !cv || !L || !this._galOn || !this._gorder || !this._gorder.shown) return;
            const top = sc.scrollTop - 300, bot = sc.scrollTop + (sc.clientHeight || 600) + 300;
            const bl = L.blocks;
            let lo = 0, hi = bl.length - 1, first = bl.length;
            while (lo <= hi) { const mid = (lo + hi) >> 1; if (bl[mid].y + bl[mid].h >= top) { first = mid; hi = mid - 1; } else lo = mid + 1; }
            let last = first;
            while (last < bl.length && bl[last].y <= bot) last++;
            const range = `${first}-${last}`;
            if (!force && range === this._gRange) return;
            this._gRange = range;
            const ext = this._listExt;
            const notes = this._notesFor(ext);
            const vis = new Set();
            let h = '';
            for (let i = first; i < last; i++) {
                const b = bl[i];
                if (b.head) {
                    h += `<div class="mp-gh ${b.undated ? 'is-undated' : ''}" style="top:${b.y}px">${esc(b.label)} <span class="mp-sub">· ${plural(b.n, 'file', 'files')}</span></div>`;
                    continue;
                }
                b.items.forEach((it, c) => {
                    vis.add(it.r.recordId);
                    h += this._tileHtml(it, PAD + c * (L.tw + GAP), b.y, L.tw, L.th, ext, notes);
                });
            }
            cv.innerHTML = h;
            this._gVis = vis;
            this._gEnqueue([...vis]);
        },

        _tileHtml(it, x, y, w, hgt, ext, notes) {
            const r = it.r;
            const g = r.gallery || {};
            const rid = r.recordId;
            const fl = this.m.isFlagged(ext, r);
            const nt = notes.has(rid);
            const shown = this._gShown(rid);
            const res = this._gThumb.get(this._gkey(rid));
            const when = it.basis === 'taken' ? g.takenText : it.basis === 'modified' ? g.modifiedText : '';
            const basis = it.basis === 'taken' ? 'taken' : it.basis === 'modified' ? 'modified' : '';
            const name = (r.cells && r.cells.name) || '';
            const hasPic = !!(res && res.url);
            return `<div class="mp-gt ${rid === this.st.selId ? 'is-sel' : ''} ${fl ? 'is-flag' : ''}" data-mp-act="gsel" data-mp-gt="${esc(rid)}" data-rid="${esc(rid)}"
                    style="left:${x}px;top:${y}px;width:${w}px;height:${hgt}px" title="${esc(name)}">
                <div class="mp-gt-img ${hasPic && !shown ? 'is-blur' : ''}" data-mp-gimg style="height:${w}px">${this._gImgHtml(res, g.type)}</div>
                <span class="mp-gt-chip">${this._chip(r.provenance.vendor, r.provenance.vendorLabel)}</span>
                ${g.type === 'video' ? '<span class="mp-gt-play" title="Video">▶</span>' : ''}
                ${nt ? '<span class="mp-gt-note" title="You wrote a note">📝</span>' : ''}
                <button class="mp-ico mp-gt-flag" data-mp-act="gflag" data-rid="${esc(rid)}" title="${fl ? 'Unflag' : 'Flag'} (F)">${fl ? '🚩' : '⚐'}</button>
                ${hasPic && !shown ? `<button class="mp-ico mp-gt-eye" data-mp-act="greveal" data-rid="${esc(rid)}" title="Reveal this picture">👁</button>` : ''}
                <div class="mp-gt-cap">
                    <span class="mp-gt-when">${when ? esc(when) : '<span class="mp-novalue">no date</span>'}</span>
                    <span class="mp-gt-basis">${basis ? esc(basis) : esc(name)}</span>
                </div>
            </div>`;
        },

        _gImgHtml(res, type) {
            if (res && res.url) return `<img src="${esc(res.url)}" alt="" draggable="false">`;
            const icon = TYPE_ICON[(res && res.icon) || type] || TYPE_ICON.other;
            return `<span class="mp-gt-icon" ${res && res.note ? `title="${esc(res.note)}"` : ''}>${icon}</span>${res ? '' : '<span class="mp-gt-wait"></span>'}`;
        },

        // ─── thumbnails (small queue; only what is on screen) ───────────

        _gEnqueue(rids) {
            const ext = this._listExt;
            if (!ext) return;
            for (const rid of rids) {
                const key = this._gkey(rid);
                if (this._gThumb.has(key) || this._gPending.has(key)) continue;
                this._gPending.add(key);
                this._gQ.push({ key, rid, ext });
            }
            this._gPump();
        },

        _gPump() {
            while (this._gActive < THUMB_CONCURRENCY && this._gQ.length) {
                const job = this._gQ.shift();
                const rec = this._gByRid && this._gByRid.get(job.rid);
                if (!rec || job.ext !== this._listExt || !this._gVis.has(job.rid)) { this._gPending.delete(job.key); continue; }
                this._gActive++;
                const thumbs = this._gThumb;
                Promise.resolve(this.m.mediaThumb(job.ext, rec))
                    .then((res) => {
                        if (thumbs !== this._gThumb) return;
                        thumbs.set(job.key, res || { note: 'No preview.' });
                        while (thumbs.size > UI_THUMB_CAP) thumbs.delete(thumbs.keys().next().value);
                        this._gFillTile(job.rid);
                    })
                    .catch(() => {})
                    .finally(() => { this._gActive--; this._gPending.delete(job.key); this._gPump(); });
            }
        },

        _gFillTile(rid) {
            if (!this._galOn) return;
            const res = this._gThumb.get(this._gkey(rid));
            const tile = this._q(`[data-mp-gt="${cssEsc(rid)}"]`);
            const rec = this._gByRid && this._gByRid.get(rid);
            if (tile && rec) {
                // Redraw just this tile in place.
                const L = this._gl;
                const p = L && L.pos.get(rid);
                if (p) {
                    const b = L.blocks[p.b];
                    const it = b.items[p.c];
                    const tmp = document.createElement('div');
                    tmp.innerHTML = this._tileHtml(it, PAD + p.c * (L.tw + GAP), b.y, L.tw, L.th, this._listExt, this._notesFor(this._listExt));
                    if (tmp.firstElementChild) tile.replaceWith(tmp.firstElementChild);
                }
            }
            if (rid === this.st.selId) {
                const slot = this._q('[data-mp-gdimg]');
                if (slot) this._gFillPreview(slot, rec, res);
            }
        },

        // ─── selection + the dock (file, EXIF, source) ──────────────────

        _gselect(rid, focusNote) {
            if (!this._gByRid || !this._gByRid.has(rid)) return;
            this.st.selId = rid;
            this.st.dockTab = 'rec';
            const sc = this._q('[data-mp-gscroll]');
            const p = this._gl && this._gl.pos.get(rid);
            if (sc && p) {
                const b = this._gl.blocks[p.b];
                if (b.y < sc.scrollTop + 4) sc.scrollTop = Math.max(0, b.y - HEAD - PAD);
                else if (b.y + b.h > sc.scrollTop + sc.clientHeight) sc.scrollTop = b.y + b.h - sc.clientHeight + PAD;
            }
            this._paintGalleryRows(true);
            this._paintDock(this._insCards, this._dockLead);
            if (focusNote) { const ta = this._q('[data-mp-note-text]'); if (ta) ta.focus(); }
        },

        /** Media block for the record view in gallery mode (filled by _fillGalDetail). */
        _galDetailMedia(rec) {
            const g = rec.gallery || {};
            const shown = this._gShown(rec.recordId);
            const rid = esc(rec.recordId);
            const dates = [];
            if (g.takenText) dates.push([g.takenLabel || 'Taken', g.takenText]);
            if (g.modifiedText) dates.push([g.modifiedLabel || 'Modified', g.modifiedText]);
            return `<div class="mp-gd">
                    <div class="mp-gd-img" data-mp-gdimg data-shown="${shown ? '1' : '0'}">${this._gImgHtml(null, g.type)}</div>
                    <div class="mp-gd-acts">
                        <button class="mp-btn" data-mp-act="greveal" data-rid="${rid}" data-mp-gdreveal hidden>👁 Reveal</button>
                        <button class="mp-btn mp-btn-accent" data-mp-act="gview" data-rid="${rid}" title="Enter or double-click">${g.type === 'video' ? '▶ Play' : '⤢ View large'}</button>
                    </div>
                    ${dates.length ? this._kv(dates.map(d => [d[0], d[1]])) : '<div class="mp-sub">No date taken or modified date was recorded for this file.</div>'}
                    ${g.takenText && g.takenNote ? `<div class="mp-sub mp-gd-note">${esc(g.takenNote)}</div>` : ''}
                </div>
                <div class="mp-exif" data-mp-exif><div class="mp-exif-h">EXIF</div><span class="mp-sub">Reading…</span></div>`;
        },

        async _fillGalDetail(d, rec) {
            const ext = this._listExt;
            const slot = d.querySelector('[data-mp-gdimg]');
            const key = this._gkey(rec.recordId);
            if (slot) {
                const have = this._gThumb && this._gThumb.get(key);
                if (have) this._gFillPreview(slot, rec, have);
                else Promise.resolve(this.m.mediaThumb(ext, rec)).then((res) => {
                    if (slot.isConnected && this._sel() === rec) this._gFillPreview(slot, rec, res);
                }).catch(() => {});
            }
            const ex = d.querySelector('[data-mp-exif]');
            if (!ex) return;
            let x;
            try { x = await this.m.mediaExif(ext, rec); } catch (e) { x = { state: 'error', reason: 'Could not read EXIF: ' + ((e && e.message) || e) }; }
            if (!ex.isConnected || this._sel() !== rec) return;
            ex.innerHTML = this._exifHtml(x);
        },

        _gFillPreview(slot, rec, res) {
            if (!slot || !rec) return;
            const shown = this._gShown(rec.recordId);
            slot.innerHTML = this._gImgHtml(res, (rec.gallery || {}).type);
            slot.classList.toggle('is-blur', !!(res && res.url) && !shown);
            const btn = slot.parentElement && slot.parentElement.querySelector('[data-mp-gdreveal]');
            if (btn) btn.hidden = !(res && res.url) || shown;
            if (res && res.note && !res.url) slot.insertAdjacentHTML('beforeend', `<div class="mp-sub mp-gd-why">${esc(res.note)}</div>`);
        },

        _exifHtml(x) {
            const head = (extra) => `<div class="mp-exif-h">EXIF${extra ? ` <span class="mp-sub">${esc(extra)}</span>` : ''}</div>`;
            if (!x) return head() + '<div class="mp-sub">Not available.</div>';
            const word = { none: 'No EXIF tags', 'not-parsed': 'Not parsed', locked: 'Locked', error: 'Could not read', unavailable: 'Not available' };
            if (x.state !== 'read') {
                const retry = x.state === 'locked' || x.state === 'error' ? ' <button class="mp-link" data-mp-act="gexif-retry">Try again</button>' : '';
                return head(x.sourceLabel) + `<div class="mp-exif-state"><b>${esc(word[x.state] || 'Not available')}.</b> <span class="mp-sub">${esc(x.reason || '')}</span>${retry}</div>`;
            }
            const gps = x.gps ? `${x.gps.lat.toFixed(6)}, ${x.gps.lon.toFixed(6)}` : '';
            const groups = (x.groups || []).map(g => `<details class="mp-how"><summary>${esc(g.label)} (${(g.tags || []).length})</summary>
                ${this._kv((g.tags || []).map(t => [t[0], t[1]]))}</details>`).join('');
            return head(x.sourceLabel)
                + this._kv((x.summary || []).map(([l, v, n]) => [l, v, '', n]))
                + (gps ? `<div class="mp-exif-gps"><button class="mp-link" data-mp-act="gcopy" data-v="${esc(gps)}">Copy coordinates</button></div>` : '')
                + (x.truncated ? `<div class="mp-sub mp-caveat">VIPER read the first ${esc(this._mb(x.bytesRead))} of this file. Tags stored after that point are not listed.</div>` : '')
                + `<div class="mp-exif-all"><div class="mp-sub">All tags as stored (${Number(x.tagCount || 0).toLocaleString()})</div>${groups}</div>`;
        },

        _mb(n) { n = Number(n) || 0; return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; },

        // ─── the large viewer ───────────────────────────────────────────

        _openViewer(rid) {
            const i = this._rows.findIndex(r => r.recordId === rid);
            if (i < 0) return;
            const shell = this._q('[data-mp-shell]');
            if (!shell) return;
            // Opening a file is a deliberate act: that file is revealed.
            this._gRevealed.add(this._gkey(rid));
            if (!this._viewer) {
                const v = document.createElement('div');
                v.className = 'mp-viewer';
                v.setAttribute('data-mp-viewer', '');
                v.innerHTML = `
                    <div class="mp-viewer-bar" data-mp-vbar></div>
                    <div class="mp-viewer-body">
                        <div class="mp-viewer-stage">
                            <button class="mp-viewer-nav is-prev" data-mp-act="vprev" title="Previous (←)">‹</button>
                            <div class="mp-viewer-media" data-mp-vmedia></div>
                            <button class="mp-viewer-nav is-next" data-mp-act="vnext" title="Next (→)">›</button>
                        </div>
                        <aside class="mp-viewer-side" data-mp-vside></aside>
                    </div>
                    <div class="mp-viewer-foot">Read-only view of the file inside the extraction. ← → move · F flag · N note · R reveal · Esc close</div>`;
                shell.appendChild(v);
                this._viewer = { el: v, tok: 0, url: null };
            }
            this._viewer.i = i;
            this.st.selId = rid;
            this._paintViewer();
        },

        _paintViewer() {
            const V = this._viewer;
            if (!V) return;
            const rec = this._rows[V.i];
            if (!rec) return this._closeViewer();
            const ext = this._listExt;
            const g = rec.gallery || {};
            const fl = this.m.isFlagged(ext, rec);
            const shown = this._gShown(rec.recordId);
            const when = g.takenText ? `${g.takenText} (taken)` : g.modifiedText ? `${g.modifiedText} (modified)` : 'no date';
            V.el.querySelector('[data-mp-vbar]').innerHTML = `
                ${this._chip(rec.provenance.vendor, rec.provenance.vendorLabel)}
                <b class="mp-grow mp-break">${esc((rec.cells && rec.cells.name) || '')}</b>
                <span class="mp-sub">${(V.i + 1).toLocaleString()} of ${this._rows.length.toLocaleString()} · ${esc(when)}</span>
                ${shown ? '' : '<button class="mp-btn" data-mp-act="vreveal">👁 Reveal (R)</button>'}
                <button class="mp-btn ${fl ? 'is-on' : ''}" data-mp-act="vflag" title="F">${fl ? '🚩 Flagged' : '⚐ Flag'}</button>
                <button class="mp-btn" data-mp-act="vnote" title="N">✎ Note</button>
                <button class="mp-x" data-mp-act="vclose" title="Close (Esc)">×</button>`;
            const prev = V.el.querySelector('[data-mp-act="vprev"]'), next = V.el.querySelector('[data-mp-act="vnext"]');
            if (prev) prev.disabled = V.i <= 0;
            if (next) next.disabled = V.i >= this._rows.length - 1;
            const media = V.el.querySelector('[data-mp-vmedia]');
            media.classList.toggle('is-blur', !shown);
            if (V.rid !== rec.recordId) {
                V.rid = rec.recordId;
                this._viewerLoad(rec);
                const side = V.el.querySelector('[data-mp-vside]');
                side.innerHTML = '<div class="mp-exif"><div class="mp-exif-h">EXIF</div><span class="mp-sub">Reading…</span></div>';
                const tok = V.tok;
                Promise.resolve(this.m.mediaExif(ext, rec)).then((x) => {
                    if (this._viewer === V && V.tok === tok && side.isConnected) side.innerHTML = `<div class="mp-exif">${this._exifHtml(x)}</div>`;
                }).catch(() => {});
            }
        },

        async _viewerLoad(rec) {
            const V = this._viewer;
            const tok = ++V.tok;
            this._viewerRevoke();
            const media = V.el.querySelector('[data-mp-vmedia]');
            media.innerHTML = '<span class="mp-sub">Reading…</span>';
            let r;
            try { r = await this.m.mediaView(this._listExt, rec); } catch (e) { r = { note: 'Could not read the file: ' + ((e && e.message) || e) }; }
            if (this._viewer !== V || V.tok !== tok) { if (r && r.revoke && r.url) { try { URL.revokeObjectURL(r.url); } catch (_) {} } return; }
            if (r && r.url) {
                if (r.revoke) V.url = r.url;
                media.innerHTML = r.kind === 'video'
                    ? `<video src="${esc(r.url)}" controls preload="metadata"></video>`
                    : `<img src="${esc(r.url)}" alt="${esc((rec.cells && rec.cells.name) || '')}" draggable="false">`;
            } else {
                media.innerHTML = `<div class="mp-viewer-note">${TYPE_ICON[(rec.gallery || {}).type] || TYPE_ICON.other}<div>${esc((r && r.note) || 'Nothing to show.')}</div></div>`;
            }
        },

        _viewerRevoke() {
            const V = this._viewer;
            if (V && V.url) { try { URL.revokeObjectURL(V.url); } catch (_) {} V.url = null; }
        },

        _viewerMove(d) {
            const V = this._viewer;
            if (!V) return;
            const i = Math.max(0, Math.min(this._rows.length - 1, V.i + d));
            if (i === V.i) return;
            V.i = i;
            this.st.selId = this._rows[i].recordId;
            this._paintViewer();
        },

        _closeViewer(quiet) {
            const V = this._viewer;
            if (!V) return;
            this._viewer = null;
            V.tok++;
            const vid = V.el.querySelector('video');
            if (vid) { try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch (_) {} }
            if (V.url) { try { URL.revokeObjectURL(V.url); } catch (_) {} }
            V.el.remove();
            if (!quiet && this._galOn && this._isGallery()) this._gselect(this.st.selId);
        },

        // ─── events (called from MobileParserUI) ────────────────────────

        _onClickExt(act, b) {
            const rid = b.getAttribute('data-rid');
            switch (act) {
                case 'mediamode': {
                    const mode = b.getAttribute('data-mode') === 'table' ? 'table' : 'gallery';
                    try { localStorage.setItem(MODE_KEY, mode); } catch (_) {}
                    return this._paintMain();
                }
                case 'gsel': return this._gselect(rid);
                case 'gflag': {
                    const r = this._gByRid && this._gByRid.get(rid);
                    if (!r) return;
                    this.st.selId = r.recordId; this.st.dockTab = 'rec';
                    this.m.toggleFlag(this._listExt, r);
                    return;
                }
                case 'greveal': {
                    if (rid) this._gRevealed.add(this._gkey(rid));
                    this._paintGalleryRows(true);
                    if (rid === this.st.selId) this._paintDock(this._insCards, this._dockLead);
                    return;
                }
                case 'grevealall': {
                    try { sessionStorage.setItem(REVEAL_ALL_KEY, this._revealAll() ? '0' : '1'); } catch (_) {}
                    if (!this._revealAll() && this._gRevealed) this._gRevealed.clear();
                    this._paintGalTools(); this._paintGalleryRows(true);
                    return this._paintDock(this._insCards, this._dockLead);
                }
                case 'gtype': this._gst().type = b.getAttribute('data-type') || 'all'; this._gsave(); return this._applyGalleryFilter();
                case 'gdir': { const gs = this._gst(); gs.dir = gs.dir === 'asc' ? 'desc' : 'asc'; this._gsave(); return this._applyGalleryFilter(); }
                case 'gsize': this._gst().size = SIZES[b.getAttribute('data-size')] ? b.getAttribute('data-size') : 'm'; this._gsave(); return this._galRelayout();
                case 'gview': return this._openViewer(rid || this.st.selId);
                case 'gexif-retry': {
                    if (this._viewer) { this._viewer.rid = null; return this._paintViewer(); }
                    return this._paintDock(this._insCards, this._dockLead);
                }
                case 'gcopy': {
                    const v = b.getAttribute('data-v') || '';
                    try { navigator.clipboard.writeText(v).then(() => { if (typeof root.viperToast === 'function') root.viperToast('Coordinates copied', 'success'); }, () => {}); } catch (_) {}
                    return;
                }
                case 'vclose': return this._closeViewer();
                case 'vprev': return this._viewerMove(-1);
                case 'vnext': return this._viewerMove(1);
                case 'vreveal': { const r = this._rows[this._viewer ? this._viewer.i : -1]; if (r) { this._gRevealed.add(this._gkey(r.recordId)); this._paintViewer(); this._paintGalleryRows(true); } return; }
                case 'vflag': { const r = this._rows[this._viewer ? this._viewer.i : -1]; if (r) this.m.toggleFlag(this._listExt, r); return; }
                case 'vnote': { const r = this._rows[this._viewer ? this._viewer.i : -1]; this._closeViewer(); if (r) this._gselect(r.recordId, true); return; }
                default: return;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            if (t.matches('[data-mp-gby]')) { this._gst().by = t.value; this._gsave(); this._applyGalleryFilter(); return; }
            if (t.matches('[data-mp-gblur]')) {
                try { localStorage.setItem(BLUR_KEY, t.checked ? '1' : '0'); } catch (_) {}
                this._paintGalTools(); this._paintGalleryRows(true);
                this._paintDock(this._insCards, this._dockLead);
            }
        },

        /** Keys in gallery mode. Returns true when the key was used. */
        _onKeyGallery(e) {
            const k = e.key;
            if (this._viewer) {
                const r = this._rows[this._viewer.i];
                if (k === 'Escape') { e.preventDefault(); this._closeViewer(); return true; }
                if (k === 'ArrowLeft') { e.preventDefault(); this._viewerMove(-1); return true; }
                if (k === 'ArrowRight') { e.preventDefault(); this._viewerMove(1); return true; }
                if ((k === 'f' || k === 'F') && r) { e.preventDefault(); this.m.toggleFlag(this._listExt, r); return true; }
                if ((k === 'r' || k === 'R') && r) { e.preventDefault(); this._gRevealed.add(this._gkey(r.recordId)); this._paintViewer(); this._paintGalleryRows(true); return true; }
                if ((k === 'n' || k === 'N') && r) { e.preventDefault(); this._closeViewer(); this._gselect(r.recordId, true); return true; }
                return true;
            }
            if (!this._galOn || !this._rows.length) return false;
            const L = this._gl;
            const sel = this.st.selId;
            const p = sel && L ? L.pos.get(sel) : null;
            const at = (b, c) => { const bl = L.blocks[b]; return bl && !bl.head ? bl.items[Math.min(c, bl.items.length - 1)] : null; };
            const rowFrom = (b, step, c) => { for (let j = b + step; j >= 0 && j < L.blocks.length; j += step) { const it = at(j, c); if (it) return it; } return null; };
            let next = null;
            if (k === 'ArrowRight' || k === 'ArrowLeft' || k === 'ArrowDown' || k === 'ArrowUp') {
                e.preventDefault();
                if (!p) next = { r: this._rows[0] };
                else if (k === 'ArrowRight' || k === 'ArrowLeft') {
                    const i = this._rows.findIndex(r => r.recordId === sel) + (k === 'ArrowRight' ? 1 : -1);
                    if (i >= 0 && i < this._rows.length) next = { r: this._rows[i] };
                } else next = rowFrom(p.b, k === 'ArrowDown' ? 1 : -1, p.c);
                if (next) this._gselect(next.r.recordId);
                return true;
            }
            if (!sel) return false;
            const rec = this._gByRid.get(sel);
            if (k === 'Enter') { e.preventDefault(); this._openViewer(sel); return true; }
            if ((k === 'f' || k === 'F') && rec) { e.preventDefault(); this.m.toggleFlag(this._listExt, rec); return true; }
            if (k === 'n' || k === 'N') { e.preventDefault(); const ta = this._q('[data-mp-note-text]'); if (ta) ta.focus(); return true; }
            if (k === 'Escape') { this.st.selId = null; this._paintGalleryRows(true); this._paintDock(this._insCards, this._dockLead); return true; }
            return false;
        },

        /** After a flag or note change: redraw tiles, dock and the viewer bar. */
        _galLocal() {
            if (!this._galOn) return;
            this._paintGalleryRows(true);
            this._paintDock(this._insCards, this._dockLead);
            if (this._viewer) this._paintViewer();
        },
    });

    UI.MEDIA_MODE_KEY = MODE_KEY;
    UI.BLUR_KEY = BLUR_KEY;
}(typeof window !== 'undefined' ? window : globalThis));
