/**
 * Computer Parser — UI
 * ─────────────────────────────────────────────────────────────────────────
 * Same look as Mobile Parser (mp-* classes): header (image picker · Add disk
 * image), left nav (Overview · File system · "Activity — What did they do?"),
 * main pane, and a dock on the right.
 *
 * This file reads the image container: segments, the acquisition header as
 * stored, the hashes stored at acquisition, verification, and the DataPilot
 * acquisition record when one sits next to the image. The file system
 * (overview tiles, disk layout, file list build / hashing, tree / list /
 * detail, the investigator's marks) is added by cp-fs.js. Activity is shown
 * as "not read yet" — never as "none on the computer".
 *
 * Rules: values exactly as stored, with the time basis stated; nothing is
 * flagged by the software; no verdict words; the image is never written.
 */
(function (root) {
    'use strict';

    const esc = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const pad2 = (n) => String(n).padStart(2, '0');
    function ymdhms(d) {
        return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
    }
    /** ISO string or ms → "YYYY-MM-DD HH:MM:SS UTC" ('' when unknown). */
    function fmtUtc(v) {
        if (v == null || v === '') return '';
        const d = new Date(typeof v === 'number' ? v : Date.parse(v));
        return isNaN(d.getTime()) ? String(v) : ymdhms(d) + ' UTC';
    }
    function fmtBytes(n) {
        if (n == null || !isFinite(Number(n))) return '';
        n = Number(n);
        const u = [['TB', 1e12], ['GB', 1e9], ['MB', 1e6], ['KB', 1e3]];
        let h = n + ' bytes';
        for (const [l, f] of u) if (n >= f) { h = (n / f).toFixed(n / f >= 100 ? 0 : 2) + ' ' + l; break; }
        return n >= 1000 ? `${h} (${n.toLocaleString('en-US')} bytes)` : h;
    }
    function shortBytes(n) {
        if (n == null || !isFinite(Number(n))) return '';
        n = Number(n);
        for (const [l, f] of [['TB', 1e12], ['GB', 1e9], ['MB', 1e6], ['KB', 1e3]]) if (n >= f) return (n / f).toFixed(n / f >= 100 ? 0 : 1) + ' ' + l;
        return n + ' B';
    }
    const segLabel = (name) => { const m = /\.([^.]+)$/.exec(String(name || '')); return m ? m[1].toUpperCase() : String(name || ''); };
    const baseName = (p) => String(p || '').split(/[\\/]/).pop();

    /** Header fields in display order (labels match ewf-reader HEADER_LABELS). */
    const HEADER_ROWS = [
        ['caseNumber', 'Case number'], ['evidenceNumber', 'Evidence number'], ['examiner', 'Examiner'],
        ['description', 'Description'], ['notes', 'Notes'], ['model', 'Model'], ['serial', 'Serial number'],
        ['deviceLabel', 'Device label'], ['acqSoftwareVersion', 'Acquisition software version'],
        ['platform', 'Acquisition platform'], ['acquiredRaw', 'Acquired'], ['systemDateRaw', 'System date'],
    ];

    const RESULT = {
        verified: { label: 'Verified', cls: 'cp-v-verified', toast: 'success' },
        mismatch: { label: 'Mismatch', cls: 'cp-v-mismatch', toast: 'error' },
        no_stored_hash: { label: 'No stored hash', cls: 'cp-v-nohash', toast: 'info' },
        not_completed: { label: 'Not completed', cls: 'cp-v-notdone', toast: 'info' },
        failed: { label: 'Failed', cls: 'cp-v-failed', toast: 'error' },
    };

    const ERR_HEAD = {
        NO_FILE: 'The file could not be found.',
        UNREADABLE: 'The file could not be opened.',
        NOT_EWF: 'This file is not an E01 image.',
        UNSUPPORTED: 'This image uses a format VIPER does not read yet.',
        MISSING_SEGMENT: 'A segment file is missing.',
        BAD_SEGMENT: 'A segment file is damaged or does not belong to this image.',
        NO_VOLUME: 'The image does not record how large the media is.',
        NO_TABLE: 'The image has no chunk table VIPER can read.',
        CHUNK: 'Part of the image could not be read.',
        BAD_PATH: 'No file was chosen.',
        ZIP: 'This is a zip file, not a disk image.',
        NO_E01: 'No E01 image was found in that folder.',
    };

    /** Nav items that this build does not read yet (shown, disabled, "not read yet"). */
    const NOT_YET = 'Not read yet. Choose an image and build its file list; VIPER then reads this part.';
    const ACTIVITY = [
        ['programs', '▶️ Programs run'], ['files', '📄 Recent files'], ['recycle', '🗑️ Recycle Bin'], ['web', '🌐 Web history'], ['downloads', '⬇️ Downloads'],
        ['usb', '🔌 USB devices'], ['logons', '🔐 Sign-ins'],
    ];
    const ABOUT = [['system', '🖥️ Windows'], ['users', '👤 Users'], ['installed', '📦 Installed programs']];
    const PLACES = [['wifi', '📶 Wi-Fi networks']];

    class ComputerParserUI {
        constructor(module) {
            this.m = module;
            this.root = null;
            this.st = this._loadState();
            this._paintTok = 0;
            this._modal = null;
            this._add = null;
            this._onKey = this._onKey.bind(this);
        }

        // ─── state ──────────────────────────────────────────────────────

        _stateKey() { return `computerParserView_${this.m.caseId}`; }
        _loadState() {
            let s = {};
            try { s = JSON.parse(sessionStorage.getItem(this._stateKey()) || '{}') || {}; } catch (_) { s = {}; }
            return { imageId: s.imageId || null, view: 'overview' };
        }
        _saveState() { try { sessionStorage.setItem(this._stateKey(), JSON.stringify({ imageId: this.st.imageId })); } catch (_) {} }
        _q(sel) { return this.root ? this.root.querySelector(sel) : null; }
        _img() { return this.st.imageId ? this.m.image(this.st.imageId) : null; }

        // ─── mount ──────────────────────────────────────────────────────

        mount() {
            const el = document.getElementById(this.m.containerId);
            if (!el) return;
            this.root = el;
            el.innerHTML = `
                <div class="mp-shell cp-shell" data-cp-shell>
                    <div class="mp-head">
                        <div class="mp-title">💽 Computer Parser</div>
                        <div data-cp-picker></div>
                        <button class="mp-btn mp-btn-accent" data-cp-act="add" title="Add an E01 disk image (choose the first segment, .E01)">+ Add disk image</button>
                        <div class="mp-spacer"></div>
                        <span class="mp-tag cp-preview" title="Beta: results may be incomplete. Check important findings in your forensic tool and please report problems. Images are read where they are and never changed.">Beta</span>
                    </div>
                    <div class="mp-body" data-cp-body>
                        <nav class="mp-nav" data-cp-nav></nav>
                        <section class="mp-main" data-cp-main></section>
                        <aside class="mp-dock" data-cp-dock></aside>
                    </div>
                </div>`;
            el.addEventListener('click', (e) => this._onClick(e));
            el.addEventListener('change', (e) => this._onChange(e));
            document.addEventListener('keydown', this._onKey);
            this._onResize = () => { if (this._alive()) this._fit(); };
            window.addEventListener('resize', this._onResize);
            this.m.onChange((why, d) => this._onModule(why, d));
            this.refresh('mount');
            this._fit(true);
            // The tab may still be laying out at mount: fit again once it settles,
            // and whenever the scrolling area changes size (not only on window resize).
            if (typeof root.requestAnimationFrame === 'function') root.requestAnimationFrame(() => { if (this._alive()) this._fit(); });
            setTimeout(() => { if (this._alive()) this._fit(); }, 250);
            const sc = el.closest && el.closest('.overflow-y-auto');
            if (sc && typeof root.ResizeObserver === 'function') {
                this._ro = new root.ResizeObserver(() => { if (this._alive()) this._fit(); });
                this._ro.observe(sc);
            }
        }

        /** Fill the tab area (same rule as Mobile Parser). */
        _fit(scroll) {
            const sh = this._q('[data-cp-shell]');
            if (!sh || !sh.isConnected) return;
            const tabs = document.getElementById('caseTabs');
            const bar = tabs && tabs.closest('.border-b');
            const sc = this.root.closest('.overflow-y-auto');
            if (!bar || !sc) return;
            const host = this.root.parentElement;
            const cs = host && root.getComputedStyle ? root.getComputedStyle(host) : null;
            const pad = cs ? (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) : 0;
            const h = Math.max(520, Math.floor(sc.clientHeight - bar.offsetHeight - pad)) + 'px';
            if (sh.style.height !== h) sh.style.height = h;
            if (scroll) {
                const d = bar.getBoundingClientRect().top - sc.getBoundingClientRect().top;
                if (d > 0) sc.scrollTop += d;
            }
        }

        _alive() {
            if (this.root && this.root.isConnected) return true;
            document.removeEventListener('keydown', this._onKey);
            if (this._onResize) window.removeEventListener('resize', this._onResize);
            if (this._ro) { try { this._ro.disconnect(); } catch (_) { /* gone */ } this._ro = null; }
            this._closeModal();
            return false;
        }

        _toast(msg, type) { if (typeof root.viperToast === 'function') root.viperToast(esc(msg), type || 'info'); }

        // ─── module events ──────────────────────────────────────────────

        _onModule(why, d) {
            if (!this._alive()) return;
            if (why === 'progress') return this._onProgress(d || {});
            if (why === 'verify-done') return this._onVerifyDone(d || {});
            if (why === 'error') { if (d && d.error) this._toast(d.error, 'error'); return; }
            if ((why === 'fs-progress' || why === 'fs-done' || why === 'flags' || why === 'hs' || why === 'decisions') && this._onFs) return this._onFs(why, d || {});
            if (why === 'art-progress' || why === 'art-done') return this._onArt ? this._onArt(why, d || {}) : undefined;
            if (why === 'added' && d && d.imageId) { this.st.imageId = d.imageId; this._saveState(); }
            this.refresh(why);
        }

        _onProgress(d) {
            const nodes = [];
            if (this.root) nodes.push(...this.root.querySelectorAll(`[data-cp-prog="${d.imageId}"]`));
            if (this._modal) nodes.push(...this._modal.querySelectorAll(`[data-cp-prog="${d.imageId}"]`));
            if (!nodes.length && d.imageId === this.st.imageId) return this._paintVerifyCard();
            for (const n of nodes) this._setProg(n, d.done, d.total);
        }

        _setProg(n, done, total) {
            const p = n.querySelector('progress');
            if (p) { p.max = total || 1; p.value = Math.min(done || 0, total || 0); }
            const t = n.querySelector('[data-cp-progt]');
            if (t) t.textContent = this._progText(done, total);
        }

        _progText(done, total) {
            const pct = total ? Math.floor((done / total) * 100) : 0;
            return `${pct}% · ${shortBytes(done || 0)} of ${shortBytes(total || 0)} read`;
        }

        _onVerifyDone(d) {
            const im = this.m.image(d.imageId);
            const rec = d.record || {};
            const R = RESULT[rec.result] || { label: rec.result || 'Finished', toast: 'info' };
            this._toast(`${im ? im.label : 'Disk image'}: ${R.label}.${d.saved ? '' : ' The result could not be saved: ' + (d.error || 'unknown error')}`, R.toast);
            if (d.imageId === this.st.imageId) this._paintVerifyCard();
            if (this._add && this._add.imageId === d.imageId && this._add.step === 'verifying') {
                this._add.step = 'done'; this._add.record = rec; this._add.saved = d.saved; this._add.saveError = d.error;
                this._paintAdd();
            }
        }

        // ─── refresh ────────────────────────────────────────────────────

        refresh(why) {
            if (!this._alive()) return;
            const imgs = this.m.images();
            if (!imgs.find(x => x.id === this.st.imageId)) this.st.imageId = imgs.length ? imgs[imgs.length - 1].id : null;
            this._saveState();
            this._paintHead(imgs);
            this._paintNav();
            this._paintMain(why);
        }

        _paintHead(imgs) {
            const picker = this._q('[data-cp-picker]');
            if (!picker || (picker.querySelector('select') && document.activeElement === picker.querySelector('select'))) return;
            picker.innerHTML = imgs.length ? `
                <select class="mp-select" data-cp-img title="Disk image shown">
                    ${imgs.map(x => `<option value="${esc(x.id)}" ${x.id === this.st.imageId ? 'selected' : ''}>${esc(x.label)} · ${esc(shortBytes(x.mediaSizeBytes))}</option>`).join('')}
                </select>` : '';
        }

        _paintNav() {
            const nav = this._q('[data-cp-nav]');
            if (!nav) return;
            const im = this._img();
            const item = (attrs, label, count, title, active, disabled) => `
                <button class="mp-nav-item ${active ? 'is-active' : ''} ${disabled && im ? 'cp-soon' : ''}" ${attrs} ${disabled ? 'disabled' : ''} ${title ? `title="${esc(title)}"` : ''}>
                    <span class="mp-nav-l">${label}</span>${count != null ? `<span class="mp-count">${esc(count)}</span>` : ''}
                </button>`;
            let h = item('data-cp-act="view" data-view="overview"', 'Overview', null, 'The image, its acquisition record and verification', this.st.view === 'overview', !im);
            h += this._fsNavHtml ? this._fsNavHtml(item, im) : item('data-cp-nav="filesystem"', '📁 File system', im ? '—' : null, NOT_YET, false, true);
            // Each item: a hook may paint it (null = not read yet, '' = hidden); a group with nothing left is left out.
            const group = (label, hint, list) => {
                let g = '';
                for (const [k, l] of list) {
                    const x = this._artNavItem ? this._artNavItem(k, l, item, im) : null;
                    g += x == null ? item(`data-cp-nav="${k}"`, l, im ? '—' : null, NOT_YET, false, true) : x;
                }
                return g ? `<div class="mp-nav-group"><div class="mp-nav-glabel">${label}</div><div class="mp-nav-hint">${hint}</div>${g}</div>` : '';
            };
            h += group('Activity — What did they do?', 'Programs, recent files, Recycle Bin, web, USB, sign-ins', ACTIVITY);
            h += group('Places — Where has it been?', 'Wi-Fi networks', PLACES);
            h += group('About this computer', 'Windows version, user accounts, installed programs', ABOUT);
            if (this._marksNavHtml) h += this._marksNavHtml(item, im);
            nav.innerHTML = h;
        }

        async _paintMain() {
            const main = this._q('[data-cp-main]');
            if (!main) return;
            const tok = ++this._paintTok;
            if (this.m.loadError) return this._paintLoadError(main);
            const im = this._img();
            if (!im) return this._paintEmpty(main);
            main.innerHTML = '<div class="mp-pane"><div class="mp-sub">Opening the image record and checking its segment files…</div></div>';
            const o = await this.m.open(im.id);
            if (tok !== this._paintTok || !main.isConnected) return;
            if (!o) { main.innerHTML = '<div class="mp-pane"><div class="mp-sub">This image record could not be opened.</div></div>'; return; }
            if (this.st.view !== 'overview' && this._paintView) return this._paintView(main, o, tok);
            this._paintOverview(main, o, tok);
        }

        _paintLoadError(main) {
            const e = this.m.loadError || {};
            main.innerHTML = `
                <div class="mp-empty">
                    <div class="mp-empty-icon">💽</div>
                    <h2>${e.code === 'LOCKED' ? 'Field Security is locked.' : 'The disk images for this case could not be read.'}</h2>
                    <p class="mp-sub">${esc(e.code === 'LOCKED' ? 'Unlock Field Security, then try again.' : e.error || '')}</p>
                    <button class="mp-btn mp-btn-accent mp-btn-lg" data-cp-act="reload">Try again</button>
                </div>`;
            this._paintDock(null);
        }

        _paintEmpty(main) {
            main.innerHTML = `
                <div class="mp-empty">
                    <div class="mp-empty-icon">💽</div>
                    <h2>No disk images in this case yet.</h2>
                    <p class="mp-sub">Add an E01 image of a computer drive (for example from DataPilot). Choose the first segment (.E01), or the folder it is in (for example the DataPilot extraction folder); the other segments (.E02, .E03 …) are found beside the .E01.</p>
                    <button class="mp-btn mp-btn-accent mp-btn-lg" data-cp-act="add">+ Add disk image</button>
                    <p class="mp-sub">VIPER reads the image where it is. Nothing is copied, and nothing is written to the image or beside it.</p>
                    <div data-cp-cands></div>
                </div>`;
            this._paintDock(null);
            if (this._fillCands) this._fillCands(main.querySelector('[data-cp-cands]'), 'act');
        }

        // ─── overview ───────────────────────────────────────────────────

        _paintOverview(main, o, tok) {
            const d = o.image;
            const added = fmtUtc(d.addedAt);
            const segs = d.segments || [];
            main.innerHTML = `
                <div class="mp-pane">
                    <div class="mp-ov-head">
                        <h2>💽 ${esc(d.label)}</h2>
                        <div class="mp-sub">${esc(d.imageFormat || 'E01')} · ${segs.length} segment${segs.length === 1 ? '' : 's'} · ${esc(shortBytes(d.mediaSizeBytes))}${added ? ' · added ' + esc(added) : ''}${d.addedBy ? ' by ' + esc(d.addedBy) : ''}</div>
                        <div class="mp-spacer"></div>
                        <button class="mp-btn mp-btn-quiet" data-cp-act="remove" title="Remove this image from the case. The image files are not touched.">Remove from case</button>
                    </div>
                    ${this._changedHtml(o.check)}
                    <div data-cp-fsov="${esc(d.id)}"></div>
                    <div class="mp-ov-grid">
                        <div class="mp-card mp-span2" data-cp-verify="${esc(d.id)}">${this._verifyHtml(o)}</div>
                        <div class="mp-card mp-span2" data-cp-parse="${esc(d.id)}"></div>
                        ${this._fillArtCard ? `<div class="mp-card mp-span2" data-cp-artcard="${esc(d.id)}"></div>` : ''}
                        <div class="mp-card mp-span2" data-cp-layout="${esc(d.id)}"></div>
                        <div class="mp-card"><div class="mp-card-h">Image</div>${this._imageKv(d)}</div>
                        <div class="mp-card"><div class="mp-card-h">Acquisition header (as stored in the image)</div>${this._headerKv(d)}</div>
                        <div class="mp-card mp-span2"><div class="mp-card-h">Segment files</div>${this._segmentsHtml(d)}</div>
                        ${d.dataPilot ? `<div class="mp-card mp-span2"><div class="mp-card-h">Recorded by DataPilot</div>${this._dataPilotHtml(d.dataPilot, d)}</div>` : ''}
                    </div>
                </div>`;
            this._paintDock(d);
            if (this._fillFsOverview) this._fillFsOverview(d.id, tok);
            void tok;
        }

        _changedHtml(check) {
            if (!check || check.ok) return '';
            return `<div class="cp-alert" role="status">
                <b>The segment files are not the same as when this image was added.</b>
                <ul>${(check.changes || []).map(c => `<li>${esc(c.text)}</li>`).join('')}</ul>
                <div class="mp-sub">VIPER did not change any file. Run verification to check the media against the hashes stored in the image.${check.checkedAt ? ' Checked ' + esc(fmtUtc(check.checkedAt)) + '.' : ''}</div>
            </div>`;
        }

        _kv(rows) {
            return `<table class="mp-kv">${rows.map(([l, v, kind, note]) => {
                const s = v == null ? '' : String(v);
                let cell = s ? esc(s) : '<span class="mp-novalue">no value</span>';
                if (s && kind === 'mono') cell = `<span class="mp-mono mp-break">${esc(s)}</span>`;
                if (s && kind === 'path') {
                    cell = `<span class="mp-mono mp-break">${esc(s)}</span>
                        <span class="mp-pathacts"><button class="mp-link" data-cp-act="copy" data-v="${esc(s)}">Copy path</button>
                        <button class="mp-link" data-cp-act="reveal" data-v="${esc(s)}">Show in folder</button></span>`;
                }
                if (kind === 'html') cell = v;
                return `<tr><th>${esc(l)}</th><td>${cell}${note ? `<div class="mp-note-s">${esc(note)}</div>` : ''}</td></tr>`;
            }).join('')}</table>`;
        }

        _imageKv(d) {
            const probs = (d.problems || []);
            const errs = (d.readErrorRanges || []);
            return this._kv([
                ['First segment', d.firstSegmentPath, 'path'],
                ['Format', d.imageFormat],
                ['Media size', fmtBytes(d.mediaSizeBytes)],
                ['Bytes per sector', d.bytesPerSector],
                ['Chunks', d.chunkCount != null ? `${Number(d.chunkCount).toLocaleString('en-US')} × ${fmtBytes(d.chunkSize)}` : ''],
                ['Compression level', d.compressionLevel != null ? String(d.compressionLevel) : ''],
                ['Read errors recorded at acquisition', errs.length ? `${errs.length} range(s)` : 'None recorded in the image'],
                ['DataPilot record', d.dataPilot ? 'Found next to the image (shown below)' : 'Not found next to the image'],
                ['Read by', d.reader ? `${d.reader.name} ${d.reader.version}` : ''],
                ['Added on computer', d.addedOn],
                ['Added with', d.appVersion ? 'VIPER ' + d.appVersion : ''],
                ['Notes from the reader', probs.length ? `<ul class="cp-list">${probs.map(p => `<li>${esc(typeof p === 'string' ? p : (p.message || JSON.stringify(p)))}</li>`).join('')}</ul>` : '<span class="mp-novalue">none</span>', 'html'],
            ]);
        }

        _headerKv(d) {
            const h = d.header || {};
            const dates = d.headerDates || {};
            const rows = [];
            for (const [k, l] of HEADER_ROWS) {
                const raw = h[k];
                if (raw == null || raw === '') continue;
                const dt = dates[k];
                if (dt && dt.ms != null) {
                    const calc = dt.basis === 'utc' ? fmtUtc(dt.ms) : ymdhms(new Date(dt.ms));
                    rows.push([l, `<span class="mp-mono">${esc(raw)}</span><div class="mp-note-s">Read as ${esc(calc)} — ${esc(dt.basisLabel || dt.basis)}</div>`, 'html']);
                } else rows.push([l, raw]);
            }
            for (const [k, v] of Object.entries(d.headerOther || {})) rows.push([`Other value "${k}"`, v, 'mono']);
            if (!rows.length) return '<div class="mp-sub">The image stores no acquisition header values.</div>';
            return `${this._kv(rows)}
                <div class="mp-caveat">Values exactly as the acquisition tool stored them${d.headerSource ? ` (from the ${esc(d.headerSource)} section)` : ''}. VIPER did not change them.</div>
                ${d.rawHeaderText ? `<details class="mp-how"><summary>Raw header text</summary><pre class="cp-pre">${esc(d.rawHeaderText)}</pre></details>` : ''}`;
        }

        _segmentsHtml(d) {
            const segs = d.segments || [];
            const dpFiles = (d.dataPilot && d.dataPilot.segmentFiles) || [];
            const dpBy = new Map(dpFiles.map(f => [String(f.name || '').toLowerCase(), f]));
            const rows = segs.map(s => {
                const f = dpBy.get(String(s.name || '').toLowerCase());
                let dp = '';
                if (d.dataPilot) {
                    if (!f) dp = '<span class="mp-novalue">not in the DataPilot record</span>';
                    else if (Number(f.sizeBytes) === Number(s.sizeBytes)) dp = '<span class="cp-ok">same size</span>';
                    else dp = `<span class="cp-diff">DataPilot recorded ${esc(Number(f.sizeBytes).toLocaleString('en-US'))} bytes</span>`;
                }
                return `<tr><td><b>${esc(segLabel(s.name))}</b> <span class="mp-sub mp-break">${esc(s.name)}</span></td>
                    <td class="cp-num">${esc(Number(s.sizeBytes).toLocaleString('en-US'))}</td>
                    <td>${esc(fmtUtc(s.modifiedAt))}</td>${d.dataPilot ? `<td>${dp}</td>` : ''}</tr>`;
            }).join('');
            return `<table class="cp-table">
                <thead><tr><th>Segment</th><th class="cp-num">Size (bytes)</th><th>File modified (UTC)</th>${d.dataPilot ? '<th>Compared with DataPilot</th>' : ''}</tr></thead>
                <tbody>${rows}</tbody></table>
                ${(d.extraFiles || []).length ? `<div class="mp-caveat">Also in the folder, not part of the image: ${esc(d.extraFiles.map(baseName).join(', '))}</div>` : ''}
                <div class="mp-caveat">Sizes and modified times were recorded when the image was added and are checked again each time it is opened.</div>`;
        }

        _dataPilotHtml(dp, d) {
            const a = dp.app || {}, q = dp.acquisition || {}, e = dp.e01Info || {}, c = dp.case || {};
            const devs = dp.devices || [];
            const files = dp.segmentFiles || [];
            const devHtml = devs.map(v => `
                <div class="cp-dev">
                    <div class="cp-dev-h">${esc(v.model || v.caption || v.name || 'Device')}</div>
                    ${this._kv([
                        ['Device', v.name, 'mono'], ['Caption', v.caption], ['Interface', v.interfaceType], ['Media type', v.mediaType],
                        ['Serial number', v.serialNumber, 'mono'], ['Size', fmtBytes(v.totalSizeBytes)], ['Bytes per sector', v.bytesPerSector],
                    ])}
                    ${(v.partitions || []).map(p => `
                        <div class="cp-part">
                            <div><b>${esc(p.name || 'Partition')}</b> <span class="mp-sub">starts at byte ${esc(p.startingOffset != null ? Number(p.startingOffset).toLocaleString('en-US') : '?')} · ${esc(fmtBytes(p.sizeBytes))}</span></div>
                            ${(p.logicalDrives || []).map(ld => `<div class="mp-sub">Drive ${esc(ld.name || '')} · ${esc(ld.fileSystem || 'file system not recorded')}${ld.volumeName ? ' · “' + esc(ld.volumeName) + '”' : ''}${ld.volumeSerialNumber ? ' · serial ' + esc(ld.volumeSerialNumber) : ''}${ld.freeSpaceBytes != null ? ' · ' + esc(shortBytes(ld.freeSpaceBytes)) + ' free of ' + esc(shortBytes(ld.sizeBytes)) : ''}</div>`).join('')}
                        </div>`).join('')}
                </div>`).join('');
            const fileRows = files.map(f => `<tr>
                <td><b>${esc(segLabel(f.name))}</b></td>
                <td class="cp-num">${esc(f.sizeBytes != null ? Number(f.sizeBytes).toLocaleString('en-US') : '')}</td>
                <td><span class="mp-mono mp-break">${f.md5 ? esc(f.md5) : '<span class="mp-novalue">not recorded</span>'}</span></td>
                <td><span class="mp-mono mp-break">${f.sha256 ? esc(f.sha256) : '<span class="mp-novalue">not recorded</span>'}</span></td></tr>`).join('');
            return `
                <div class="cp-cols">
                    <div>
                        <div class="cp-sec">Acquisition</div>
                        ${this._kv([
                            ['Tool', [a.name, a.version].filter(Boolean).join(' ')], ['Mode', a.mode], ['Acquisition type', a.acquisitionType],
                            ['Acquisition name', q.name], ['Acquisition date (as recorded)', q.date], ['Acquired by', q.userName],
                            ['“MD5 calculated” setting (as recorded)', q.md5Calculated], ['Comments', q.comments],
                        ])}
                    </div>
                    <div>
                        <div class="cp-sec">Case details entered in DataPilot</div>
                        ${this._kv([
                            ['Case number', e.caseNumber || c.caseNumber], ['Case name', c.caseName], ['Evidence number', e.evidenceNumber],
                            ['Examiner', e.examiner || c.userName], ['Department', c.department], ['Description', e.description || c.description],
                            ['Notes', e.notes], ['Case created (as recorded)', c.createdDate],
                        ])}
                    </div>
                </div>
                ${devs.length ? `<div class="cp-sec">Drive that was imaged</div>${devHtml}` : ''}
                ${files.length ? `<div class="cp-sec">Segment file hashes recorded by DataPilot</div>
                    <table class="cp-table"><thead><tr><th>Segment</th><th class="cp-num">Size (bytes)</th><th>MD5</th><th>SHA-256</th></tr></thead><tbody>${fileRows}</tbody></table>
                    <div class="mp-caveat">These are hashes of the segment files as DataPilot wrote them. VIPER's verification checks the media inside the image against the hashes stored in the image; it does not re-hash the segment files.</div>` : ''}
                ${(dp.problems || []).length ? `<div class="cp-sec">Notes from reading the DataPilot record</div><ul class="cp-list">${dp.problems.map(p => `<li>${esc(typeof p === 'string' ? p : (p.message || JSON.stringify(p)))}</li>`).join('')}</ul>` : ''}
                ${this._kv([['Read from', dp.dbPath, 'path']])}
                <div class="mp-caveat">Shown as recorded by DataPilot in its database next to the image. VIPER read a copy in memory and did not change it.</div>`;
            void d;
        }

        // ─── verification ───────────────────────────────────────────────

        _paintVerifyCard() {
            const im = this._img();
            if (!im) return;
            const card = this._q(`[data-cp-verify="${im.id}"]`);
            const o = this.m.opened(im.id);
            if (card && o) card.innerHTML = this._verifyHtml(o);
        }

        _progHtml(id, j) {
            return `<div class="cp-prog" data-cp-prog="${esc(id)}">
                <progress max="${Number(j.total) || 1}" value="${Math.min(Number(j.done) || 0, Number(j.total) || 0)}"></progress>
                <span class="cp-progt" data-cp-progt>${esc(this._progText(j.done, j.total))}</span>
            </div>`;
        }

        _hashRows(stored, computed) {
            const algs = [['md5', 'MD5'], ['sha1', 'SHA-1']];
            return `<table class="cp-table cp-hashes"><thead><tr><th></th><th>Stored in the image at acquisition</th><th>Computed by VIPER</th></tr></thead><tbody>
                ${algs.map(([k, l]) => {
                    const s = stored && stored[k], c = computed && computed[k];
                    const same = s && c ? s === c : null;
                    return `<tr><th>${l}</th>
                        <td><span class="mp-mono mp-break">${s ? esc(s) : '<span class="mp-novalue">not stored</span>'}</span></td>
                        <td><span class="mp-mono mp-break ${same === false ? 'cp-diff' : ''}">${c ? esc(c) : '<span class="mp-novalue">not computed</span>'}</span></td></tr>`;
                }).join('')}</tbody></table>`;
        }

        _verifyHtml(o) {
            const d = o.image;
            const j = this.m.job(d.id);
            const vs = o.verifications || [];
            const last = vs.length ? vs[vs.length - 1] : null;
            const st = d.storedHashes || {};
            const storedTxt = st.md5 && st.sha1 ? 'MD5 and SHA-1 are stored in this image.' : st.md5 ? 'An MD5 is stored in this image (no SHA-1).' : st.sha1 ? 'A SHA-1 is stored in this image (no MD5).' : 'No hash is stored in this image.';
            let body = '';
            if (j) {
                body = `<div class="cp-vrow"><span class="cp-v cp-v-run">Verifying</span><span class="mp-sub">Reading every byte of the media in a separate process. You can keep working.</span></div>
                    <div class="cp-vrow">${this._progHtml(d.id, j)}<button class="mp-btn" data-cp-act="cancel">Stop</button></div>`;
            } else if (last) {
                const R = RESULT[last.result] || { label: last.result, cls: '' };
                body = `<div class="cp-vrow"><span class="cp-v ${R.cls}">${esc(R.label)}</span><span class="mp-break">${esc(last.text || '')}</span></div>
                    ${this._hashRows(last.stored || st, last.computed)}
                    <div class="mp-caveat">${esc(fmtUtc(last.endedAt || last.startedAt))}${last.by ? ' · by ' + esc(last.by) : ''}${last.machine ? ' on ' + esc(last.machine) : ''}${last.bytesRead != null ? ' · ' + esc(Number(last.bytesRead).toLocaleString('en-US')) + ' of ' + esc(Number(last.mediaSize).toLocaleString('en-US')) + ' bytes read' : ''}${last.reader ? ' · ' + esc(last.reader.name + ' ' + last.reader.version) : ''}</div>
                    ${(last.chunkErrors || []).length ? `<details class="mp-how"><summary>${last.chunkErrors.length} chunk(s) could not be read cleanly</summary><ul class="cp-list">${last.chunkErrors.slice(0, 50).map(c => `<li>Chunk ${esc(c.chunk)}${c.segment ? ' in ' + esc(c.segment) : ''}${c.offset != null ? ' at byte ' + esc(c.offset) : ''}: ${esc(c.message)}</li>`).join('')}</ul></details>` : ''}`;
            } else {
                body = `<div class="cp-vrow"><span class="cp-v cp-v-none">Not verified yet</span><span class="mp-sub">${esc(storedTxt)} Verification reads every byte of the media and compares MD5 and SHA-1 with the stored values.</span></div>
                    ${this._hashRows(st, null)}`;
            }
            const hist = vs.length > 1 ? `<details class="mp-how"><summary>All verifications (${vs.length})</summary>
                <table class="cp-table"><thead><tr><th>Finished (UTC)</th><th>Result</th><th>By</th><th>Computer</th></tr></thead><tbody>
                ${vs.slice().reverse().map(v => `<tr><td>${esc(fmtUtc(v.endedAt || v.startedAt))}</td><td>${esc((RESULT[v.result] || { label: v.result }).label)}</td><td>${esc(v.by || '')}</td><td>${esc(v.machine || '')}</td></tr>`).join('')}
                </tbody></table></details>` : '';
            return `<div class="mp-card-h">Verification</div>
                ${body}
                ${j ? '' : `<div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-act="verify" title="Read every byte of the media and compare MD5 / SHA-1 with the values stored in the image">${last ? 'Verify again' : 'Verify now'}</button></div>`}
                ${hist}`;
        }

        // ─── dock ───────────────────────────────────────────────────────

        _paintDock(d) {
            const dock = this._q('[data-cp-dock]');
            if (!dock) return;
            const cards = [];
            if (d) {
                cards.push({ t: 'Read where it is', x: 'The image is not copied into the case. VIPER never writes to the image files or beside them.' });
                const st = d.storedHashes || {};
                cards.push({ t: 'Stored hashes', x: st.md5 && st.sha1 ? 'MD5 and SHA-1 stored at acquisition.' : st.md5 ? 'MD5 stored at acquisition (no SHA-1).' : st.sha1 ? 'SHA-1 stored at acquisition (no MD5).' : 'No hash is stored in this image.' });
                cards.push({ t: 'DataPilot record', x: d.dataPilot ? 'Found next to the image (dptData.db).' : 'Not found next to the image.' });
            }
            dock.innerHTML = `
                ${this._dockExtHtml ? this._dockExtHtml(d) : ''}
                ${d ? `<div class="mp-dock-h">Brought forward</div>
                <div class="mp-dock-lead">Plain facts from the parsed records, each with a link to where it came from.</div>
                <div data-cp-bf="${esc(d.id)}"></div>` : ''}
                <div class="mp-dock-h">Where it runs</div>
                <div class="mp-ins" data-cp-env><div class="mp-ins-x">Checking…</div></div>
                ${cards.length ? '<div class="mp-dock-h">This image</div>' : ''}
                ${cards.map(c => `<div class="mp-ins"><div class="mp-ins-t">${esc(c.t)}</div><div class="mp-ins-x">${esc(c.x)}</div></div>`).join('')}
                <div class="mp-dock-foot">Brought forward by VIPER from parsed records. Nothing here is flagged. Only you flag.</div>`;
            this._fillEnv(dock.querySelector('[data-cp-env]'));
            if (d && this._fillBrought) this._fillBrought(d.id);
        }

        async _fillEnv(slot) {
            if (!slot) return;
            const e = await this.m.env();
            if (!slot.isConnected) return;
            if (!e || !e.ok) { slot.innerHTML = '<div class="mp-ins-x">Not available.</div>'; return; }
            slot.innerHTML = `<table class="mp-kv cp-env">
                <tr><th>Computer</th><td>${e.runsOn ? esc(e.runsOn) : '<span class="mp-novalue">no value</span>'}</td></tr>
                <tr><th>Reader</th><td>${esc(e.process || '')}</td></tr>
                <tr><th>Network attempts</th><td>${esc(String(e.netAttempts == null ? 0 : e.netAttempts))}</td></tr>
                <tr><th>Free space</th><td>${e.freeBytes != null ? esc(shortBytes(e.freeBytes)) + (e.freeOn ? ' on ' + esc(e.freeOn) : '') : '<span class="mp-novalue">no value</span>'}</td></tr>
            </table>`;
        }

        // ─── add dialog ─────────────────────────────────────────────────

        openAdd(path) {
            this._closeModal();
            this._add = { step: 'pick', verifyNow: true, buildNow: true, hashNow: true };
            const ov = document.createElement('div');
            ov.className = 'mp-modal';
            ov.setAttribute('data-cp-modal', '');
            ov.innerHTML = '<div class="mp-modal-card glass-card cp-addcard" role="dialog" aria-label="Add disk image" data-cp-addbody></div>';
            document.body.appendChild(ov);
            this._modal = ov;
            ov.addEventListener('click', (e) => this._onAddClick(e));
            this._paintAdd();
            if (path) this._choose(path);
        }

        _paintAdd() {
            const ov = this._modal;
            const a = this._add;
            if (!ov || !a) return;
            const card = ov.querySelector('[data-cp-addbody]');
            if (!card) return;
            const head = `<div class="mp-modal-h"><h3>Add disk image</h3><button class="mp-x" data-cp-m="close" title="Close (Esc)">×</button></div>`;
            let body = '';
            if (a.step === 'pick') {
                body = `<p class="mp-sub">Choose the first segment of the image (.E01), or the folder it is in (for example a DataPilot extraction folder). The other segments (.E02, .E03 …) must be in the same folder as the .E01.</p>
                    <p class="mp-sub">VIPER reads the image where it is. Nothing is copied, and nothing is written to the image or beside it.</p>
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent mp-btn-lg" data-cp-m="choose">Choose .E01 file…</button><button class="mp-btn mp-btn-lg" data-cp-m="choose-folder">Choose a folder…</button></div>
                    <div data-cp-addcands></div>`;
            } else if (a.step === 'reading') {
                body = `${a.note ? `<p class="mp-sub mp-break">${esc(a.note)}</p>` : ''}<p class="mp-sub mp-break">Reading <span class="mp-mono">${esc(a.path)}</span>…</p>`;
            } else if (a.step === 'several') {
                body = this._addSeveralHtml(a);
            } else if (a.step === 'error') {
                body = this._addErrorHtml(a);
            } else if (a.step === 'ready' || a.step === 'adding') {
                body = this._addReadyHtml(a);
            } else if (a.step === 'verifying') {
                const j = this.m.job(a.imageId) || { done: 0, total: a.total || 0 };
                body = `<p><b>Added to the case.</b> Verifying now: reading every byte of the media and comparing MD5 / SHA-1 with the values stored in the image.</p>
                    ${this._progHtml(a.imageId, j)}
                    <p class="mp-sub">This runs in a separate process. You can close this window and keep working; the result appears on the image's overview.</p>
                    <div class="cp-actions"><button class="mp-btn" data-cp-m="stop">Stop verification</button><button class="mp-btn mp-btn-accent" data-cp-m="close">Close and keep working</button></div>`;
            } else if (a.step === 'done') {
                const r = a.record || {};
                const R = RESULT[r.result] || { label: r.result || 'Finished', cls: '' };
                body = `<p><b>Added to the case.</b></p>
                    <div class="cp-vrow"><span class="cp-v ${R.cls}">${esc(R.label)}</span><span class="mp-break">${esc(r.text || '')}</span></div>
                    ${a.saved === false ? `<p class="cp-err">The verification result could not be saved: ${esc(a.saveError || 'unknown error')}</p>` : ''}
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-m="close">Open the image</button></div>`;
            }
            card.innerHTML = head + body;
            const lab = card.querySelector('[data-cp-label]');
            if (lab) lab.addEventListener('input', () => { a.label = lab.value; });
            const vn = card.querySelector('[data-cp-verifynow]');
            if (vn) vn.addEventListener('change', () => { a.verifyNow = !!vn.checked; });
            const bn = card.querySelector('[data-cp-buildnow]');
            if (bn) bn.addEventListener('change', () => { a.buildNow = !!bn.checked; this._paintAdd(); });
            const hn = card.querySelector('[data-cp-hashnow]');
            if (hn) hn.addEventListener('change', () => { a.hashNow = !!hn.checked; });
            if (a.step === 'pick' && this._fillCands) this._fillCands(card.querySelector('[data-cp-addcands]'), 'm');
        }

        _addErrorHtml(a) {
            const e = a.err || {};
            const hint = e.code === 'MISSING_SEGMENT' ? 'Keep all segment files (.E01, .E02, …) together in one folder, then choose the .E01 again.'
                : e.code === 'NOT_EWF' ? 'Choose the first segment of an EnCase / E01 image, or the folder it is in. Ex01 and L01 files are not read in this version.'
                : e.code === 'ZIP' ? 'VIPER does not read inside zip files. Unzip it first, then choose the unzipped folder or the .E01 inside it.'
                : e.code === 'NO_E01' ? 'VIPER looked up to four folders down for a file ending in .E01. Choose the folder that holds the image, or the .E01 itself.'
                : '';
            return `<div class="cp-errbox">
                    <div class="cp-err-h">${esc(ERR_HEAD[e.code] || (e.code === 'DUPLICATE' ? 'Already in this case.' : 'The image could not be read.'))}</div>
                    <div class="mp-break">${esc(e.message || '')}</div>
                    ${e.signatureHex ? `<div class="mp-sub">First bytes of the file: <span class="mp-mono">${esc(e.signatureHex)}</span></div>` : ''}
                    ${hint ? `<div class="mp-sub">${esc(hint)}</div>` : ''}
                </div>
                ${a.note ? `<p class="mp-sub mp-break">${esc(a.note)}</p>` : ''}
                ${a.path ? `<p class="mp-sub mp-break">${e.code === 'NO_E01' ? 'Folder' : 'File'}: <span class="mp-mono">${esc(a.path)}</span></p>` : ''}
                <div class="cp-actions">
                    ${e.code === 'DUPLICATE' && e.imageId ? `<button class="mp-btn mp-btn-accent" data-cp-m="open-dup" data-id="${esc(e.imageId)}">Open it</button>` : ''}
                    <button class="mp-btn ${e.code === 'DUPLICATE' ? '' : 'mp-btn-accent'}" data-cp-m="choose">Choose another file…</button>
                    <button class="mp-btn" data-cp-m="choose-folder">Choose a folder…</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-m="close">Cancel</button>
                </div>`;
        }

        /** More than one .E01 in the chosen folder: the user picks one (nothing is guessed). */
        _addSeveralHtml(a) {
            const found = a.found || [];
            const under = a.foundFrom === 'file' ? 'near the file you chose' : 'in the folder you chose';
            return `<p class="mp-sub">${esc(found.length + ' E01 images were found ' + under + '. Choose the one to add.')}</p>
                <p class="mp-sub mp-break"><span class="mp-mono">${esc(a.path || '')}</span></p>
                <ul class="cp-list cp-found">${found.map(f => `<li class="cp-found-row"><span class="mp-mono mp-break">${esc(f)}</span><button class="mp-btn" data-cp-m="use" data-v="${esc(f)}">Use this</button></li>`).join('')}</ul>
                ${found.length >= 50 ? '<p class="mp-sub">Only the first 50 are listed. Choose a folder closer to the image to see the rest.</p>' : ''}
                <div class="cp-actions">
                    <button class="mp-btn" data-cp-m="choose">Choose .E01 file…</button>
                    <button class="mp-btn" data-cp-m="choose-folder">Choose a folder…</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-m="close">Cancel</button>
                </div>`;
        }

        _addReadyHtml(a) {
            const r = a.res || {};
            const im = r.image || {};
            const h = im.header || {};
            const st = im.storedHashes || {};
            const dp = r.dataPilot || {};
            const segs = im.segments || [];
            if (a.label == null) a.label = h.evidenceNumber || h.description || baseName(im.firstSegmentPath || a.path);
            const hdrRows = [];
            for (const [k, l] of HEADER_ROWS) {
                if (h[k] == null || h[k] === '') continue;
                const dt = (im.headerDates || {})[k];
                if (dt && dt.ms != null) {
                    const calc = dt.basis === 'utc' ? fmtUtc(dt.ms) : ymdhms(new Date(dt.ms));
                    hdrRows.push([l, `<span class="mp-mono">${esc(h[k])}</span><div class="mp-note-s">Read as ${esc(calc)} — ${esc(dt.basisLabel || dt.basis)}</div>`, 'html']);
                } else hdrRows.push([l, h[k]]);
            }
            const busy = a.step === 'adding';
            return `
                ${a.note ? `<p class="mp-sub mp-break cp-locnote">${esc(a.note)}</p>` : ''}
                <p class="mp-sub mp-break"><span class="mp-mono">${esc(im.firstSegmentPath || a.path)}</span></p>
                <div class="cp-segchips">${segs.map(s => `<span class="cp-segchip" title="${esc(s.name)} · ${esc(Number(s.sizeBytes).toLocaleString('en-US'))} bytes"><b>${esc(segLabel(s.name))}</b> ${esc(shortBytes(s.sizeBytes))}</span>`).join('')}</div>
                ${this._kv([
                    ['Media size', fmtBytes(im.mediaSizeBytes)],
                    ['Bytes per sector', im.bytesPerSector],
                    ['Stored hashes', st.md5 || st.sha1 ? `${st.md5 ? '<div>MD5 <span class="mp-mono mp-break">' + esc(st.md5) + '</span></div>' : ''}${st.sha1 ? '<div>SHA-1 <span class="mp-mono mp-break">' + esc(st.sha1) + '</span></div>' : ''}` : '<span class="mp-novalue">No hash is stored in this image. VIPER can still compute MD5 and SHA-1, but there is nothing to compare them with.</span>', 'html'],
                    ['DataPilot record', dp.found ? `Found: <span class="mp-mono mp-break">${esc(dp.dbPath || '')}</span>` : 'Not found next to the image', 'html'],
                ])}
                ${hdrRows.length ? `<div class="cp-sec">Acquisition header (as stored)</div>${this._kv(hdrRows)}` : '<p class="mp-sub">The image stores no acquisition header values.</p>'}
                ${(im.problems || []).length ? `<div class="cp-sec">Notes from the reader</div><ul class="cp-list">${im.problems.map(p => `<li>${esc(typeof p === 'string' ? p : (p.message || JSON.stringify(p)))}</li>`).join('')}</ul>` : ''}
                ${(dp.problems || []).length ? `<div class="cp-sec">Notes from the DataPilot record</div><ul class="cp-list">${dp.problems.map(p => `<li>${esc(typeof p === 'string' ? p : (p.message || JSON.stringify(p)))}</li>`).join('')}</ul>` : ''}
                <label class="cp-field"><span>Name in this case</span><input type="text" class="cp-input" data-cp-label maxlength="200" value="${esc(a.label)}" ${busy ? 'disabled' : ''}></label>
                <label class="cp-check"><input type="checkbox" data-cp-verifynow ${a.verifyNow ? 'checked' : ''} ${busy ? 'disabled' : ''}> Verify now (reads every byte; you can keep working)</label>
                <label class="cp-check"><input type="checkbox" data-cp-buildnow ${a.buildNow ? 'checked' : ''} ${busy ? 'disabled' : ''}> Build the file list now (partitions, folders, files, deleted entries)</label>
                <label class="cp-check cp-check-sub"><input type="checkbox" data-cp-hashnow ${a.hashNow && a.buildNow ? 'checked' : ''} ${busy || !a.buildNow ? 'disabled' : ''}> Then hash every file (MD5, SHA-1, file signature)</label>
                <div class="cp-actions">
                    <button class="mp-btn mp-btn-accent" data-cp-m="add" ${busy ? 'disabled' : ''}>${busy ? 'Adding…' : 'Add to case'}</button>
                    <button class="mp-btn" data-cp-m="choose" ${busy ? 'disabled' : ''}>Choose a different file…</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-m="close">Cancel</button>
                </div>`;
        }

        async _onAddClick(e) {
            const ov = this._modal;
            const a = this._add;
            if (!ov || !a) return;
            if (e.target === ov) { if (a.step !== 'adding') this._closeModal(); return; }
            const b = e.target.closest && e.target.closest('[data-cp-m],[data-cp-act]');
            if (!b) return;
            if (b.getAttribute('data-cp-act') === 'copy' || b.getAttribute('data-cp-act') === 'reveal') return this._pathAct(b);
            const what = b.getAttribute('data-cp-m');
            if (what === 'close') return this._closeModal();
            if (what === 'choose') return this._choose();
            if (what === 'choose-folder') return this._choose('', true);
            if (what === 'use') return this._choose(b.getAttribute('data-v') || '');
            if (what === 'open-dup') { this.st.imageId = b.getAttribute('data-id'); this._saveState(); this._closeModal(); return this.refresh('select'); }
            if (what === 'stop') { await this.m.cancel(a.imageId); return; }
            if (what === 'add') return this._doAdd();
        }

        async _choose(given, folder) {
            const a = this._add;
            const r = given ? { ok: true, path: given } : await this.m.pick(!!folder);
            if (!this._modal || this._add !== a) return;
            if (!r || !r.ok) {
                if (r && r.code !== 'CANCELLED' && r.error) { a.step = 'error'; a.err = { code: r.code, message: r.error }; this._paintAdd(); }
                return;
            }
            a.path = r.path; a.step = 'reading'; a.res = null; a.err = null; a.label = null; a.note = null; a.found = null;
            this._paintAdd();
            // Which file is the image? (names only — a folder, dptData.db, a later segment, a .zip …)
            let loc = null;
            try { loc = await this.m.locate(r.path); } catch (_) { loc = null; }
            if (!this._modal || this._add !== a) return;
            const L = loc && loc.ok && loc.result ? loc.result : { kind: 'e01', path: r.path };
            const fileName = baseName(r.path);
            let target = null;
            if (L.kind === 'e01') target = L.path || r.path;
            else if (L.kind === 'segment') { target = L.path; a.note = `You chose ${fileName}, a later segment of the image. VIPER reads the image from its first segment, ${baseName(L.path)}.`; }
            else if (L.kind === 'found' && (L.found || []).length === 1) {
                target = L.found[0];
                a.note = L.from === 'file' ? `${fileName} is not a disk image. This E01 was found near it.` : 'Found in the folder you chose.';
            } else if (L.kind === 'found') {
                a.step = 'several'; a.found = L.found.slice(0, 50); a.foundFrom = L.from;
                return this._paintAdd();
            } else if (L.kind === 'zip') {
                a.step = 'error'; a.err = { code: 'ZIP', message: fileName + ' is a zip file.' };
                return this._paintAdd();
            } else if (L.kind === 'none') {
                a.step = 'error'; a.err = { code: 'NO_E01', message: 'No file ending in .E01 is in this folder or the folders under it.' };
                return this._paintAdd();
            } else if (L.kind === 'missing') {
                a.step = 'error'; a.err = { code: 'NO_FILE', message: 'Nothing was found at this path. It may have been moved, or the drive is not connected.' };
                return this._paintAdd();
            } else target = r.path;
            a.path = target;
            this._paintAdd();
            let res = null;
            try { res = await this.m.inspect(target); } catch (err) { res = { ok: false, error: String(err && err.message || err) }; }
            if (!this._modal || this._add !== a) return;
            if (!res || !res.ok) { a.step = 'error'; a.err = { code: res && res.code, message: (res && res.error) || 'The image could not be read.' }; }
            else if (res.result && res.result.image && !res.result.error) { a.step = 'ready'; a.res = res.result; }
            else { a.step = 'error'; a.err = (res.result && res.result.error) || { code: 'NOT_EWF', message: 'This file is not an E01 image.' }; }
            this._paintAdd();
        }

        async _doAdd() {
            const a = this._add;
            a.step = 'adding';
            this._paintAdd();
            const label = String(a.label || '').trim() || baseName(a.path);
            let r = null;
            try { r = await this.m.add(a.path, label); } catch (err) { r = { ok: false, error: String(err && err.message || err) }; }
            if (this._add !== a) return;
            if (!r || !r.ok) {
                a.step = 'error';
                a.err = { code: r && r.code, message: (r && r.error) || 'The image could not be added.', imageId: r && r.imageId };
                if (this._modal) this._paintAdd();
                return;
            }
            a.imageId = r.image.id; a.total = r.image.mediaSizeBytes;
            if (a.buildNow) {
                const ix = await this.m.indexStart(r.image.id, { thenHash: !!a.hashNow });
                if (!ix || !ix.ok) this._toast((ix && ix.error) || 'The file list could not be started.', 'error');
            }
            if (this._add !== a) return;
            if (!a.verifyNow) return this._closeModal();
            const v = await this.m.verify(r.image.id);
            if (this._add !== a) return;
            if (!v || !v.ok) { this._toast((v && v.error) || 'Verification could not start.', 'error'); return this._closeModal(); }
            a.step = 'verifying';
            if (this._modal) this._paintAdd();
            this._paintVerifyCard();
        }

        _closeModal() {
            if (this._modal) { try { this._modal.remove(); } catch (_) {} this._modal = null; }
            this._add = null;
        }

        // ─── events ─────────────────────────────────────────────────────

        async _pathAct(b) {
            const act = b.getAttribute('data-cp-act');
            const v = b.getAttribute('data-v') || '';
            if (act === 'copy') {
                try { await navigator.clipboard.writeText(v); this._toast('Path copied', 'success'); } catch (_) {}
            } else {
                const api = root.electronAPI;
                if (api && api.showItemInFolder) { try { await api.showItemInFolder(v); } catch (_) {} }
            }
        }

        async _onClick(e) {
            const b = e.target.closest && e.target.closest('[data-cp-act]');
            if (!b || !this.root.contains(b)) return;
            const act = b.getAttribute('data-cp-act');
            const im = this._img();
            switch (act) {
                case 'add': return this.openAdd();
                case 'view': this.st.view = b.getAttribute('data-view') || 'overview'; this._paintNav(); return this._paintMain();
                case 'reload': await this.m.reload(); return this.refresh('load');
                case 'copy': case 'reveal': return this._pathAct(b);
                case 'verify': {
                    if (!im) return;
                    b.disabled = true;
                    const r = await this.m.verify(im.id);
                    if (!r || !r.ok) { this._toast((r && r.error) || 'Verification could not start.', 'error'); b.disabled = false; }
                    return this._paintVerifyCard();
                }
                case 'cancel': {
                    if (!im) return;
                    b.disabled = true;
                    await this.m.cancel(im.id);
                    return;
                }
                case 'remove': {
                    if (!im) return;
                    const msg = `Remove “${esc(im.label)}” from this case?<br><br>The image files are not touched. The record of when it was added and verified stays in the case folder.`;
                    const ok = typeof root.viperConfirm === 'function' ? await root.viperConfirm(msg, { okText: 'Remove', danger: true }) : true;
                    if (!ok) return;
                    const r = await this.m.remove(im.id);
                    if (!r || !r.ok) this._toast((r && r.error) || 'The image could not be removed.', 'error');
                    return;
                }
                default:
                    if (this._onClickExt) return this._onClickExt(b, act, im, e);
            }
        }

        _onChange(e) {
            const t = e.target;
            if (t && t.matches && t.matches('[data-cp-img]')) {
                this.st.imageId = t.value;
                this.st.view = 'overview';
                this._saveState();
                this._paintNav();
                this._paintMain();
                this._paintHead(this.m.images());
                return;
            }
            if (this._onChangeExt) this._onChangeExt(e);
        }

        _onKey(e) {
            if (!this._alive()) return;
            if (e.key === 'Escape' && this._modal && !(this._add && this._add.step === 'adding')) { e.preventDefault(); this._closeModal(); }
        }
    }

    ComputerParserUI.helpers = { esc, fmtUtc, fmtBytes, shortBytes, ymdhms, baseName, NOT_YET };
    root.ComputerParserUI = ComputerParserUI;
    if (typeof module !== 'undefined' && module.exports) module.exports = { ComputerParserUI, _internal: { fmtUtc, fmtBytes, shortBytes, segLabel, esc } };
})(typeof window !== 'undefined' ? window : globalThis);
