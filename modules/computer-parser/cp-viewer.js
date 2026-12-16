/**
 * Computer Parser — in-app viewer (mixin on ComputerParserUI; load after
 * cp-contents.js, before cp-module.js).
 *
 * Opens one file straight from the image inside VIPER: pictures, videos,
 * audio, PDFs (pages drawn in the worker) and plain text. The content is held
 * in memory only (Blob URLs, revoked on close); nothing is written to disk.
 *
 * Rules: every opening is logged first (E01_FILE_VIEWED); pictures and
 * videos stay blurred until a reveal is logged (E01_MEDIA_REVEALED), the same
 * as the Pictures & videos view and sharing its reveal state. Deleted files
 * can be opened, with a warning that the content was read from where the
 * file used to be and may belong to something else — it may still have been
 * overwritten. HTML is shown as text, never run.
 */
(function (root) {
    'use strict';

    const UI = root.ComputerParserUI;
    if (!UI) return;
    const H = UI.helpers || {};
    const { esc, fmtBytes } = H;
    const FSH = UI.fsHelpers || {};
    const toU8 = FSH.toU8 || ((b) => b);
    const decodeText = FSH.decodeText || ((u8) => ({ text: new TextDecoder('utf-8').decode(u8), enc: 'UTF-8' }));

    const PIECE = 4 * 1024 * 1024;
    const MAX = { picture: 64 * 1024 * 1024, video: 200 * 1024 * 1024, audio: 100 * 1024 * 1024 };
    const TEXT_MAX = 2 * 1024 * 1024;
    const PDF_SCALE = 2;
    const mb = (b) => Math.round(b / 1048576) + ' MB';

    const SIG_PIC = { 'JPEG image': 'image/jpeg', 'PNG image': 'image/png', 'GIF image': 'image/gif', 'BMP image': 'image/bmp', 'WebP image': 'image/webp' };
    const EXT_PIC = { jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', dib: 'image/bmp', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon' };
    const NO_PIC = 'heic heif hif tif tiff cr2 cr3 nef arw dng orf rw2 raf pef srw psd'.split(' ');
    const SIG_NO_PIC = { 'HEIC/HEIF image': 'HEIC', 'TIFF image': 'TIFF' };
    const EXT_VID = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', qt: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg' };
    const SIG_VID = { 'MP4 media': 'video/mp4', 'QuickTime video': 'video/mp4', 'Matroska/WebM video': 'video/webm' };
    const NO_VID = 'avi wmv asf mkv 3gp 3g2 mpg mpeg mpe m2v mts m2ts vob flv f4v'.split(' ');
    const EXT_AUD = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', m4b: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac' };
    const EXT_TEXT = ('txt text log csv tsv md json xml html htm mht mhtml ini cfg conf yml yaml rtf eml url webloc js css ps1 bat cmd sh vbs py sql reg nfo srt vtt').split(' ');
    const LABEL = { picture: 'Open picture', video: 'Play video', audio: 'Play audio', pdf: 'Open PDF', text: 'Open as text' };

    /**
     * What the viewer can do with one entry. By extension first; by file
     * signature only when the extension is missing or unknown (as the
     * "What's on this drive" kinds).
     * → { kind: picture|video|audio|pdf|text|null, mime, why }
     */
    function viewKind(e) {
        if (!e || e.isDir || e.isVirtual) return { kind: null, why: '' };
        if (e.readable === 'none' || e.readable === 'encrypted') return { kind: null, why: e.note || 'There is no readable content to show.' };
        const x = String(e.ext || '').toLowerCase();
        const sig = e.sig || '';
        if (x === 'pdf') return { kind: 'pdf' };
        if (EXT_PIC[x]) return { kind: 'picture', mime: SIG_PIC[sig] || EXT_PIC[x] };
        if (NO_PIC.includes(x)) return { kind: null, why: `${x.toUpperCase()} pictures cannot be shown here. Use Export copy (logged) and open the copy.` };
        if (EXT_VID[x]) return { kind: 'video', mime: EXT_VID[x] };
        if (NO_VID.includes(x)) return { kind: null, why: `${x.toUpperCase()} videos cannot be played here. Use Export copy (logged) and open the copy.` };
        if (EXT_AUD[x]) return { kind: 'audio', mime: EXT_AUD[x] };
        if (EXT_TEXT.includes(x)) return { kind: 'text' };
        if (sig === 'PDF document') return { kind: 'pdf' };
        if (SIG_PIC[sig]) return { kind: 'picture', mime: SIG_PIC[sig] };
        if (SIG_NO_PIC[sig]) return { kind: null, why: `${SIG_NO_PIC[sig]} pictures cannot be shown here. Use Export copy (logged) and open the copy.` };
        if (SIG_VID[sig]) return { kind: 'video', mime: SIG_VID[sig] };
        return { kind: null, why: '' };
    }

    /** The content-check line for a deleted file (a fact about the first bytes read; nothing more). */
    function startsText(e) {
        if (!e || e.allocated !== false || e.startsLike == null) return '';
        const x = e.ext ? '.' + String(e.ext).toLowerCase() : 'this kind of';
        if (e.startsLike) return `The first bytes read still look like a ${x} file.`;
        return `The first bytes read do not look like a ${x} file${e.sig ? ` (they look like: ${e.sig})` : ''}. What is shown may be something else.`;
    }

    const prev = { click: UI.prototype._onClickExt, closeModal: UI.prototype._closeModal };

    Object.assign(UI.prototype, {

        /** "Open" button for a row / detail pane; '' when the viewer cannot show it. */
        _vBtnHtml(e, cls) {
            const v = viewKind(e);
            if (!v.kind) return '';
            const del = e.allocated === false;
            return `<button class="${cls || 'mp-btn'} cp-vbtn" data-cp-act="v-open" data-id="${esc(e.id)}" title="Open inside VIPER from the image (memory only; logged)${del ? '. Deleted: the content may belong to something else.' : ''}">${esc(LABEL[v.kind])}</button>`;
        },

        _vClose() {
            const V = this._vw;
            if (!V) return;
            V.tok++;
            this._vw = null;
            if (V.url) { try { URL.revokeObjectURL(V.url); } catch (_) {} }
            if (V.el) {
                const media = V.el.querySelector && V.el.querySelector('video, audio');
                if (media) { try { media.pause(); media.removeAttribute('src'); media.load(); } catch (_) {} }
                try { V.el.remove(); } catch (_) {}
            }
            if (this._vKey) { document.removeEventListener('keydown', this._vKey); this._vKey = null; }
        },

        _closeModal() {
            this._vClose();
            return prev.closeModal ? prev.closeModal.call(this) : undefined;
        },

        async _vOpen(imageId, entryId, from) {
            this._vClose();
            const V = this._vw = { imageId, entryId: Number(entryId), from: from || this.st.view || null, tok: 0, entry: null, kind: null, mime: null,
                why: '', err: null, loading: 'Reading…', url: null, text: null, enc: null, page: 0, pages: 0, w: 0, h: 0, el: null };
            const ov = document.createElement('div');
            ov.className = 'mp-modal cp-vmodal';
            ov.setAttribute('data-cp-viewer', '');
            ov.innerHTML = '<div class="mp-modal-card glass-card cp-vcard" role="dialog" aria-label="Viewer" data-cp-vbody></div>';
            document.body.appendChild(ov);
            V.el = ov;
            ov.addEventListener('click', (e) => this._vClick(e));
            this._vKey = (e) => { if (e.key === 'Escape' && this._vw === V) { e.preventDefault(); this._vClose(); } };
            document.addEventListener('keydown', this._vKey);
            this._vPaint();
            const tok = V.tok;
            const live = () => this._vw === V && V.tok === tok;
            let r;
            try { r = await this.m.fsFile(imageId, V.entryId); } catch (x) { r = { ok: false, error: String((x && x.message) || x) }; }
            if (!live()) return;
            if (!r || !r.ok || !r.result) { V.err = (r && r.error) || 'This entry could not be read from the index.'; V.loading = null; return this._vPaint(); }
            const e = V.entry = r.result;
            const k = viewKind(e);
            V.kind = k.kind; V.mime = k.mime || null; V.why = k.why || '';
            if (!V.kind) { V.loading = null; return this._vPaint(); }
            if (MAX[V.kind] && e.size > MAX[V.kind]) {
                const cap = MAX[V.kind];
                V.kind = null; V.loading = null;
                V.why = `This file is larger than ${mb(cap)} and is not opened here, so nothing large is held in memory. Use Export copy (logged).`;
                return this._vPaint();
            }
            // Logged before anything is shown.
            let lg;
            try { lg = await this.m.viewLog(imageId, e, V.kind, V.from); } catch (x) { lg = { ok: false, error: String((x && x.message) || x) }; }
            if (!live()) return;
            if (!lg || !lg.ok) { V.err = 'The opening could not be logged, so the file is not shown: ' + ((lg && lg.error) || 'unknown error'); V.loading = null; return this._vPaint(); }
            if (V.kind === 'pdf') return this._vPdf(0);
            if (V.kind === 'picture' || V.kind === 'video') await this._vBulkReveal(V);
            if (!live()) return;
            const want = V.kind === 'text' ? Math.min(e.size, TEXT_MAX) : e.size;
            const u8 = await this._vRead(V, want);
            if (!live() || !u8) return;
            if (V.kind === 'text') {
                const d = decodeText(u8);
                V.text = d.text; V.enc = d.enc;
            } else {
                V.url = URL.createObjectURL(new Blob([u8], { type: V.mime || 'application/octet-stream' }));
            }
            V.loading = null;
            this._vPaint();
        },

        /** Whole content (up to want bytes) in 4 MiB pieces; null (with V.err set) on failure. */
        async _vRead(V, want) {
            const tok = V.tok;
            const parts = [];
            let off = 0;
            while (off < want) {
                if (V.kind !== 'text' && want > PIECE * 4) { V.loading = `Reading… ${mb(off)} of ${mb(want)}`; this._vPaintBody(); }
                let res;
                try { res = await this.m.fsRead(V.imageId, V.entryId, off, Math.min(PIECE, want - off)); } catch (x) { res = { ok: false, error: String((x && x.message) || x) }; }
                if (this._vw !== V || V.tok !== tok) return null;
                if (!res || !res.ok) { V.err = (res && res.error) || 'The content could not be read.'; V.loading = null; this._vPaint(); return null; }
                const u = toU8(res.result && res.result.bytes);
                if (!u.length) break;
                parts.push(u); off += u.length;
            }
            const all = new Uint8Array(off);
            let p = 0;
            for (const u of parts) { all.set(u, p); p += u.length; }
            return all;
        },

        _vShown(V) {
            if (typeof this._mShown === 'function') return this._mShown(V.imageId, V.entryId);
            return !!V.revealed;
        },

        /** Blur off or "reveal all" for this session: log this one, then it may be shown. */
        async _vBulkReveal(V) {
            if (typeof this._mBulk !== 'function' || !this._mBulk() || this._vShown(V)) return;
            let r;
            try { r = await this.m.mediaReveal(V.imageId, this._mAllOn() ? 'all' : 'blur-off', [V.entryId], 1, 'viewer'); } catch (_) { r = null; }
            if (r && r.ok) { this._mSets(); this._mLogged.add(this._mKey(V.imageId, V.entryId)); }
        },

        async _vReveal(b) {
            const V = this._vw;
            if (!V) return;
            if (b) b.disabled = true;
            let r;
            try { r = await this.m.mediaReveal(V.imageId, 'one', [V.entryId], 1, 'viewer'); } catch (x) { r = { ok: false, error: String((x && x.message) || x) }; }
            if (this._vw !== V) return;
            if (!r || !r.ok) { this._toast('The reveal could not be logged, so it stays blurred: ' + ((r && r.error) || 'unknown error'), 'error'); if (b) b.disabled = false; return; }
            if (typeof this._mSets === 'function') { this._mSets(); const k = this._mKey(V.imageId, V.entryId); this._mRev.add(k); this._mLogged.add(k); }
            V.revealed = true;
            this._vPaintBody();
            // the grid / dock behind may show the same file
            if (typeof this._paintMGrid === 'function' && this._mS && this._mS.imageId === V.imageId) { try { this._paintMGrid(); this._paintMDock(); } catch (_) {} }
        },

        async _vPdf(page) {
            const V = this._vw;
            if (!V) return;
            const tok = V.tok;
            V.loading = V.pages ? `Drawing page ${page + 1} of ${V.pages}…` : 'Opening the PDF…';
            this._vPaintBody();
            let r;
            try { r = await this.m.pdfPage(V.imageId, V.entryId, page, PDF_SCALE); } catch (x) { r = { ok: false, error: String((x && x.message) || x) }; }
            if (this._vw !== V || V.tok !== tok) return;
            V.loading = null;
            if (!r || !r.ok || !r.result) {
                V.err = (r && r.error) || 'The PDF could not be opened.';
                if (V.entry && V.entry.allocated === false) V.err += ' The space this deleted file used may have been reused.';
                return this._vPaint();
            }
            const p = r.result;
            if (V.url) { try { URL.revokeObjectURL(V.url); } catch (_) {} }
            V.url = URL.createObjectURL(new Blob([toU8(p.bytes)], { type: 'image/png' }));
            V.page = p.page; V.pages = p.pages; V.w = p.width; V.h = p.height;
            this._vPaint();
        },

        _vClick(e) {
            const V = this._vw;
            if (!V) return;
            if (e.target === V.el) return this._vClose();
            const b = e.target.closest && e.target.closest('[data-cp-v]');
            if (!b) return;
            const a = b.getAttribute('data-cp-v');
            if (a === 'close') return this._vClose();
            if (a === 'reveal') return this._vReveal(b);
            if (a === 'pg' && V.kind === 'pdf' && !V.loading) {
                const to = V.page + Number(b.getAttribute('data-d') || 0);
                if (to >= 0 && to < V.pages) return this._vPdf(to);
            }
            if (a === 'goto' && V.entry) {
                const ent = V.entry, imId = V.imageId;
                this._vClose();
                if (typeof this._fs !== 'function' || this.st.imageId !== imId) return;
                const T = this._fs(imId);
                if (ent.parent != null) { T.folder = Number(ent.parent); T.folderEntry = (T.byId && T.byId.get(T.folder)) || null; }
                T.sel = ent.id; T.entry = null; T.entryErr = null; T.hexOff = 0; T.rows = [];
                this.st.view = 'fs';
                this._paintNav();
                return this._paintMain();
            }
        },

        _vPaint() {
            const V = this._vw;
            const card = V && V.el && V.el.querySelector('[data-cp-vbody]');
            if (!card) return;
            const e = V.entry;
            const name = e ? (e.name || '(no name)') : 'Reading…';
            const del = e && e.allocated === false;
            const head = `<div class="mp-modal-h cp-vhead">
                    <h3 class="mp-break">${esc(name)}</h3>
                    ${del ? '<span class="cp-chip cp-chip-del">Deleted</span>' : ''}
                    <div class="mp-spacer"></div>
                    <button class="mp-x" data-cp-v="close" title="Close (Esc)">×</button>
                </div>`;
            const meta = e ? `<div class="cp-vmeta">
                    <span class="mp-chip cp-prov" title="Where this came from: image · partition · path">E01 P${esc(e.vol)} ${esc(e.path || '')}</span>
                    <span class="mp-sub">${esc(fmtBytes ? fmtBytes(e.size) : String(e.size))}</span>
                </div>` : '';
            const st = startsText(e);
            const warn = del ? `<div class="mp-caveat cp-vwarn"><b>Deleted file.</b> VIPER read this content from where the file used to be. That space may have been reused, so what is shown may belong to something else; it may still have been overwritten.${st ? `<div class="cp-vstarts">${esc(st)}</div>` : ''}</div>` : '';
            const foot = `<div class="cp-vfoot mp-sub">Shown from the image, in memory only; nothing is written to disk. Opening is logged in the case audit.
                ${e ? '<button class="mp-link" data-cp-v="goto">Show in File system</button>' : ''}</div>`;
            card.innerHTML = `${head}${meta}${warn}<div class="cp-vstage" data-cp-vstage></div>${foot}`;
            this._vPaintBody();
        },

        _vPaintBody() {
            const V = this._vw;
            const card = V && V.el && V.el.querySelector('[data-cp-vbody]');
            const slot = card && card.querySelector('[data-cp-vstage]');
            if (!slot) return;
            if (V.err) { slot.innerHTML = `<div class="cp-errbox">${esc(V.err)}</div>`; return; }
            if (V.entry && !V.kind) {
                slot.innerHTML = `<div class="cp-vnone mp-sub">${esc(V.why || 'VIPER cannot show this kind of file here. The File system view shows its bytes (Hex and Text tabs); Export copy (logged) makes a copy.')}</div>`;
                return;
            }
            if (V.loading) { slot.innerHTML = `<div class="cp-vnone mp-sub">${esc(V.loading)}</div>`; return; }
            const failDraw = V.entry && V.entry.allocated === false
                ? 'VIPER could not show this. The content read from where the deleted file used to be does not form a file of this kind; that space may have been reused.'
                : 'VIPER could not show this. The content may be damaged or in a format this viewer does not support. Use Export copy (logged) to open it elsewhere.';
            if (V.kind === 'text') {
                const cut = V.entry && V.entry.size > TEXT_MAX ? `<div class="mp-sub">Showing the first ${esc(mb(TEXT_MAX))} of ${esc(fmtBytes ? fmtBytes(V.entry.size) : V.entry.size)}.</div>` : '';
                slot.innerHTML = `<div class="mp-sub">Shown as plain text (${esc(V.enc || 'UTF-8')}); nothing in it is run or opened.</div>${cut}<pre class="cp-vtext">${esc(V.text || '')}</pre>`;
                return;
            }
            if (V.kind === 'pdf') {
                const nav = V.pages > 1 ? `<div class="cp-vpgnav">
                        <button class="mp-btn" data-cp-v="pg" data-d="-1" ${V.page <= 0 ? 'disabled' : ''}>‹ Previous</button>
                        <span>Page ${esc(V.page + 1)} of ${esc(V.pages)}</span>
                        <button class="mp-btn" data-cp-v="pg" data-d="1" ${V.page >= V.pages - 1 ? 'disabled' : ''}>Next ›</button>
                    </div>` : `<div class="cp-vpgnav"><span>Page 1 of 1</span></div>`;
                slot.innerHTML = `${nav}<div class="cp-vscroll"><img class="cp-vpage" alt="Page ${esc(V.page + 1)}" src="${esc(V.url || '')}"></div>`;
                return;
            }
            if (V.kind === 'audio') {
                slot.innerHTML = `<audio class="cp-vaudio" controls preload="metadata" src="${esc(V.url || '')}"></audio>`;
                const a = slot.querySelector('audio');
                if (a) a.onerror = () => { if (this._vw === V) slot.innerHTML = `<div class="cp-errbox">${esc(failDraw)}</div>`; };
                return;
            }
            const shown = this._vShown(V);
            const veil = shown ? '' : `<div class="cp-vveil">
                    <div>${V.kind === 'video' ? 'Video' : 'Picture'} blurred.</div>
                    <button class="mp-btn mp-btn-accent" data-cp-v="reveal">Reveal (logged)</button>
                    <div class="mp-sub">Revealing is logged in the case audit before it is shown.</div>
                </div>`;
            const media = V.kind === 'video'
                ? `<video class="cp-vmedia ${shown ? '' : 'cp-vblur'}" ${shown ? 'controls' : 'muted'} preload="metadata" src="${esc(V.url || '')}"></video>`
                : `<img class="cp-vmedia ${shown ? '' : 'cp-vblur'}" alt="" src="${esc(V.url || '')}">`;
            slot.innerHTML = `<div class="cp-vmediabox">${media}${veil}</div>`;
            const el = slot.querySelector('img, video');
            if (el) el.onerror = () => { if (this._vw === V) slot.innerHTML = `<div class="cp-errbox">${esc(failDraw)}</div>`; };
        },

        async _onClickExt(b, act, im, e) {
            if (act === 'v-open') {
                if (!im) return;
                return this._vOpen(im.id, Number(b.getAttribute('data-id')), this.st.view);
            }
            return prev.click ? prev.click.call(this, b, act, im, e) : undefined;
        },
    });

    UI.viewer = { viewKind, startsText, MAX, TEXT_MAX };
})(typeof window !== 'undefined' ? window : globalThis);
