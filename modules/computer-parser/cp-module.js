/**
 * Computer Parser — renderer module (state + main-process calls)
 * ─────────────────────────────────────────────────────────────────────────
 * Holds the disk images recorded in this case, the one that is open, and
 * any verification running for them. Every image byte is read in the
 * separate E01 reader process; this file only talks to it through
 * window.electronAPI (e01-* channels, see modules/computer-parser/e01-ipc.js).
 *
 * Events to listeners (onChange): 'load', 'open', 'added', 'removed',
 * 'progress' (detail { imageId, done, total }), 'verify-done'
 * (detail { imageId, record, saved, error }), 'error',
 * 'fs-progress' (detail { imageId, kind: 'index'|'hash'|'derive'|'export', p }),
 * 'fs-done' (detail { imageId, kind, out }), 'flags' (detail { imageId }),
 * 'hs' (detail { p, done }: hash-set library import progress / end, or a
 * set removed), 'decisions' (detail { imageId }), 'art-progress' (detail
 * { imageId, p }) and 'art-done' (detail { imageId, out, mine }) for the
 * Windows artifacts (registry and related files) read after every file list.
 *
 * Flags and notes are the investigator's own marks. They live in
 * localStorage viperComputerParserFlags[caseNumber][imageId] with a copy of
 * the entry as it was listed, and go to the Evidence tab only when the
 * investigator pushes them (WarrantFlags.pushToEvidence). File marks are
 * keyed by the entry's index id; after each (re)build of the file list they
 * are moved to the entry's new id by volume + key (syncMarks), and a mark
 * whose entry is no longer listed is kept as 'o:vol|key' with its copy.
 * Marks on Windows
 * artifact records are keyed 'a:' + the record's stable id, so they survive
 * a re-read and a rebuild of the file list.
 *
 * Match decisions (Confirm match / Not confirmed) are the investigator's
 * review of a computed hash match result, kept apart from flags in
 * localStorage viperComputerParserMatchDecisions[caseNumber][imageId]
 * keyed by `vol|key|sha1-or-md5`, so they survive a rebuild of the index
 * (entry ids do not). Each one is audit-logged by the main process, which
 * also supplies who and when.
 */
(function (root) {
    'use strict';

    const ART = 'a:';   // marks on artifact records are keyed 'a:' + stable record id
    const isArt = (k) => String(k).startsWith(ART);
    // File marks are keyed by the entry's index id, with a copy that keeps vol + key (stable).
    // After a rebuild they are moved to the new id; one whose entry is gone is kept as 'o:vol|key'.
    const GONE = 'o:';
    const isGone = (k) => String(k).startsWith(GONE);
    const ART_KIND = { usb_device: 'USB device', wifi_network: 'Wi-Fi network', os_account: 'User account', installed_program: 'Installed program', system_info: 'Windows (system)' };

    class ComputerParserModule {
        constructor(caseId, caseNumber, caseName) {
            this.caseId = String(caseId);
            this.caseNumber = String(caseNumber);
            this.caseName = caseName || this.caseNumber;
            this.containerId = null;
            this.opts = {};
            this.ui = null;
            this.loadError = null;     // { code, error } when the list could not be read
            this._images = [];
            this._opened = new Map();  // imageId -> { image, check, verifications }
            this._jobs = new Map();    // imageId -> { jobId, done, total, startedAt }
            this._fsJobs = new Map();  // imageId -> { index: { jobId, p }, hash: { jobId, p }, derive: { jobId, p } }
            this._hsJob = null;        // running hash-set import { jobId, setKind, sourceName?, p }
            this._fsSum = new Map();   // imageId -> last e01-fs-summary reply
            this._after = new Map();   // imageId -> { hash: true } (hash files when the list is built)
            this._artSum = new Map();  // imageId -> last e01-artifacts-summary reply
            this._artJobs = new Map(); // imageId -> { jobId, p, mine } (Windows artifacts being read)
            this._artPend = new Map(); // imageId -> summary request in flight
            this._artAuto = new Set(); // images whose unread artifacts were started from here once
            this._syncing = new Map(); // imageId -> file-mark sync in flight (see syncMarks)
            this._listeners = [];
            this._unsubs = [];
        }

        api() { return root.electronAPI || null; }

        async init(containerId, opts) {
            this.containerId = containerId;
            this.opts = opts || {};
            // One live module per page: drop the listeners of a previous one.
            if (typeof root.__cpUnsub === 'function') { try { root.__cpUnsub(); } catch (_) {} }
            this._subscribe();
            root.__cpUnsub = () => this.dispose();
            await this.reload();
            if (root.ComputerParserUI) {
                this.ui = new root.ComputerParserUI(this);
                this.ui.mount();
            }
            return this;
        }

        _subscribe() {
            const api = this.api();
            if (!api) return;
            if (api.onE01Progress) {
                this._unsubs.push(api.onE01Progress((p) => {
                    if (!p || p.caseNumber !== this.caseNumber || !this._live()) return;
                    const j = this._jobs.get(p.imageId) || { jobId: p.jobId, startedAt: null };
                    j.jobId = p.jobId; j.done = p.done; j.total = p.total;
                    this._jobs.set(p.imageId, j);
                    this._emit('progress', { imageId: p.imageId, done: p.done, total: p.total });
                }));
            }
            if (api.onE01VerifyDone) {
                this._unsubs.push(api.onE01VerifyDone((d) => {
                    if (!d || d.caseNumber !== this.caseNumber || !this._live()) return;
                    this._jobs.delete(d.imageId);
                    const o = this._opened.get(d.imageId);
                    if (o && d.saved && d.record) o.verifications = (o.verifications || []).concat([d.record]);
                    this._emit('verify-done', { imageId: d.imageId, record: d.record || null, saved: !!d.saved, error: d.error || null });
                }));
            }
            if (api.onE01Event) {
                const on = (ch, kind, done) => this._unsubs.push(api.onE01Event(ch, (p) => {
                    if (!p || p.caseNumber !== this.caseNumber || !this._live()) return;
                    if (kind === 'export') return this._emit('fs-progress', { imageId: p.imageId, kind, p });
                    if (kind === 'index' && (done || p.phase === 'start')) this._artSum.delete(p.imageId);   // a (re)build replaces the artifacts
                    const js = this._fsJobs.get(p.imageId) || {};
                    if (done) {
                        delete js[kind];
                        this._fsJobs.set(p.imageId, js);
                        this._fsSum.delete(p.imageId);
                        const after = this._after.get(p.imageId);
                        if (kind === 'index' && (p.result === 'ready' || p.result === 'already_built')) this.syncMarks(p.imageId, p.summary ? { ok: true, indexStatus: 'ready', summary: p.summary } : null);
                        if (kind === 'index' && after && after.hash && (p.result === 'ready' || p.result === 'already_built')) {
                            this._after.delete(p.imageId);
                            this.hashStart(p.imageId);
                        } else if (kind === 'index' && p.result !== 'ready' && p.result !== 'already_built') this._after.delete(p.imageId);
                        return this._emit('fs-done', { imageId: p.imageId, kind, out: p });
                    }
                    js[kind] = { jobId: p.jobId, p };
                    this._fsJobs.set(p.imageId, js);
                    this._emit('fs-progress', { imageId: p.imageId, kind, p });
                }));
                on('e01-index-progress', 'index', false);
                on('e01-index-done', 'index', true);
                on('e01-hash-progress', 'hash', false);
                on('e01-hash-done', 'hash', true);
                on('e01-derive-progress', 'derive', false);
                on('e01-derive-done', 'derive', true);
                on('e01-export-progress', 'export', false);
                // Windows artifacts (registry and related files) of one image.
                const onArt = (ch, done) => this._unsubs.push(api.onE01Event(ch, (p) => {
                    if (!p || p.caseNumber !== this.caseNumber || !this._live()) return;
                    const was = this._artJobs.get(p.imageId);
                    const mine = !!(was && was.jobId === p.jobId && was.mine);
                    if (done) {
                        this._artJobs.delete(p.imageId);
                        this._artSum.delete(p.imageId);
                        return this._emit('art-done', { imageId: p.imageId, out: p, mine });
                    }
                    this._artJobs.set(p.imageId, { jobId: p.jobId, p, mine });
                    this._emit('art-progress', { imageId: p.imageId, p });
                }));
                onArt('e01-artifacts-progress', false);
                onArt('e01-artifacts-done', true);
                // The hash-set library is not tied to a case: every open module hears it.
                const onHs = (ch, done) => this._unsubs.push(api.onE01Event(ch, (p) => {
                    if (!p || !this._live()) return;
                    if (done) {
                        this._hsJob = null;
                        if (p.result === 'imported') this._fsSum.clear();   // comparison no longer current
                    } else this._hsJob = Object.assign({}, this._hsJob || {}, { jobId: p.jobId, setKind: p.setKind, p });
                    this._emit('hs', { p, done });
                }));
                onHs('e01-hs-progress', false);
                onHs('e01-hs-done', true);
            }
        }

        /** False once the tab is gone; listeners are dropped then. */
        _live() {
            if (typeof document === 'undefined' || !this.containerId) return true;
            const el = document.getElementById(this.containerId);
            if (el && el.isConnected) return true;
            this.dispose();
            return false;
        }

        dispose() {
            for (const u of this._unsubs) { try { if (typeof u === 'function') u(); } catch (_) {} }
            this._unsubs = [];
        }

        onChange(fn) { if (typeof fn === 'function') this._listeners.push(fn); }
        _emit(why, detail) { for (const fn of this._listeners) { try { fn(why, detail); } catch (e) { console.error('[ComputerParser]', e); } } }

        // ─── reads ──────────────────────────────────────────────────────

        images() { return this._images.slice(); }
        image(id) { return this._images.find(x => x.id === id) || null; }
        opened(id) { return this._opened.get(id) || null; }
        job(id) { return this._jobs.get(id) || null; }

        async reload() {
            const api = this.api();
            this.loadError = null;
            if (!api || !api.e01List) { this.loadError = { code: 'NO_API', error: 'The E01 reader is not available in this window.' }; this._images = []; return this._images; }
            const r = await api.e01List({ caseNumber: this.caseNumber });
            if (r && r.ok) this._images = r.images || [];
            else { this._images = []; this.loadError = { code: (r && r.code) || 'ERROR', error: (r && r.error) || 'The disk image list could not be read.' }; }
            if (api.e01Jobs) {
                try {
                    const j = await api.e01Jobs();
                    if (j && j.ok) for (const x of j.jobs || []) {
                        if (x.kind === 'hs-import') { this._hsJob = { jobId: x.jobId, setKind: x.setKind, sourceName: x.sourceName, p: x.progress || null }; continue; }
                        if (x.caseNumber !== this.caseNumber) continue;
                        if (!x.kind || x.kind === 'verify') this._jobs.set(x.imageId, { jobId: x.jobId, done: x.done, total: x.total, startedAt: x.startedAt });
                        else if (x.kind === 'index' || x.kind === 'hash' || x.kind === 'derive') {
                            const js = this._fsJobs.get(x.imageId) || {};
                            js[x.kind] = { jobId: x.jobId, p: x.progress || null };
                            this._fsJobs.set(x.imageId, js);
                        }
                    }
                } catch (_) {}
            }
            return this._images;
        }

        /** Opens an image: re-checks its segments and reads its verifications (audited once per open). */
        async open(id, force) {
            if (!force && this._opened.has(id)) return this._opened.get(id);
            const api = this.api();
            if (!api || !api.e01Open) return null;
            const r = await api.e01Open({ caseNumber: this.caseNumber, imageId: id });
            if (!r || !r.ok) { this._emit('error', { code: r && r.code, error: r && r.error }); return null; }
            const o = { image: r.image, check: r.check, verifications: r.verifications || [] };
            this._opened.set(id, o);
            return o;
        }

        async env() {
            const api = this.api();
            if (!api || !api.e01Env) return null;
            try { return await api.e01Env({ caseNumber: this.caseNumber }); } catch (_) { return null; }
        }

        // ─── actions ────────────────────────────────────────────────────

        async pick(folder) {
            const api = this.api();
            if (!api || !api.e01Pick) return { ok: false, code: 'NO_API', error: 'The E01 reader is not available in this window.' };
            return api.e01Pick(folder ? { folder: true } : {});
        }

        /** The .E01 for a chosen file or folder (names only). Older main process: treat the path as the E01. */
        async locate(p) {
            const api = this.api();
            if (!api || !api.e01Locate) return { ok: true, result: { kind: 'e01', path: p } };
            return api.e01Locate({ path: p });
        }

        async inspect(p) {
            const api = this.api();
            if (!api || !api.e01Inspect) return { ok: false, code: 'NO_API', error: 'The E01 reader is not available in this window.' };
            return api.e01Inspect({ path: p });
        }

        async add(p, label) {
            const api = this.api();
            if (!api || !api.e01Add) return { ok: false, code: 'NO_API', error: 'The E01 reader is not available in this window.' };
            const r = await api.e01Add({ caseNumber: this.caseNumber, path: p, label });
            if (r && r.ok) { await this.reload(); this._emit('added', { imageId: r.image.id }); }
            return r;
        }

        async verify(id) {
            const api = this.api();
            if (!api || !api.e01Verify) return { ok: false, code: 'NO_API', error: 'The E01 reader is not available in this window.' };
            const im = this.image(id);
            const r = await api.e01Verify({ caseNumber: this.caseNumber, imageId: id });
            if (r && r.ok) {
                this._jobs.set(id, { jobId: r.jobId, done: 0, total: (im && im.mediaSizeBytes) || 0, startedAt: new Date().toISOString() });
                this._emit('progress', { imageId: id, done: 0, total: (im && im.mediaSizeBytes) || 0 });
            } else if (r && r.code === 'BUSY' && r.jobId && !this._jobs.has(id)) {
                this._jobs.set(id, { jobId: r.jobId, done: 0, total: (im && im.mediaSizeBytes) || 0, startedAt: null });
            }
            return r;
        }

        async cancel(id) {
            const api = this.api();
            const j = this._jobs.get(id);
            if (!api || !api.e01VerifyCancel || !j) return { ok: false, code: 'NO_JOB' };
            return api.e01VerifyCancel({ jobId: j.jobId });
        }

        async remove(id) {
            const api = this.api();
            if (!api || !api.e01Remove) return { ok: false, code: 'NO_API' };
            const r = await api.e01Remove({ caseNumber: this.caseNumber, imageId: id });
            if (r && r.ok) { this._opened.delete(id); await this.reload(); this._emit('removed', { imageId: id }); }
            return r;
        }

        // ─── Evidence tab ───────────────────────────────────────────────

        _evidenceList() {
            try {
                const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}') || {};
                return Array.isArray(all[this.caseNumber]) ? all[this.caseNumber] : [];
            } catch (_) { return []; }
        }

        /**
         * E01 images on this case's Evidence tab (a .E01 file, or a folder such
         * as a DataPilot extraction with FileSystem\<id>\*.E01) not added here yet.
         * Released evidence is skipped. → [{ path, name, exists, evidenceId, tag }]
         */
        async evidenceCandidates() {
            const api = this.api();
            if (!api || !api.e01Find) return [];
            const owner = new Map();
            const paths = [];
            const add = (p, ev) => {
                if (!p || typeof p !== 'string') return;
                const k = p.toLowerCase();
                if (owner.has(k)) return;
                owner.set(k, ev);
                paths.push(p);
            };
            for (const ev of this._evidenceList()) {
                if (!ev || ev.released) continue;
                if (ev.metadata && /^warrant-/.test(String(ev.metadata.kind || ''))) continue; // flag reports
                if (Array.isArray(ev.files)) for (const f of ev.files) if (f && f.path && (/\.e01$/i.test(f.path) || ev.type === 'datapilot')) add(f.path, ev);
                if (ev.sourcePath) add(ev.sourcePath, ev);
                if (ev.datapilot && ev.datapilot.folderPath) add(ev.datapilot.folderPath, ev);
            }
            if (!paths.length) return [];
            let r = null;
            try { r = await api.e01Find({ paths: paths.slice(0, 40) }); } catch (_) { r = null; }
            if (!r || !r.ok) return [];
            const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();
            const have = new Set(this._images.map(x => norm(x.firstSegmentPath)));
            const out = [];
            for (const f of r.found || []) {
                if (have.has(norm(f.path))) continue;
                const ev = owner.get(String(f.from || '').toLowerCase()) || {};
                out.push({ path: f.path, name: String(f.path).split(/[\\/]/).pop(), exists: !!f.exists,
                    evidenceId: ev.id != null ? String(ev.id) : '', tag: ev.tag || ev.evidenceTag || '', from: f.from });
            }
            return out;
        }

        // ─── file-system index ──────────────────────────────────────────

        fsJobs(id) { return this._fsJobs.get(id) || {}; }
        fsCached(id) { return this._fsSum.get(id) || null; }
        _ids(id, extra) { return Object.assign({ caseNumber: this.caseNumber, imageId: id }, extra || {}); }
        _noApi() { return { ok: false, code: 'NO_API', error: 'The E01 reader is not available in this window.' }; }

        /** Index state, volumes, totals and hash counts (cached until a job ends). */
        async fsSummary(id, force) {
            if (!force && this._fsSum.has(id)) return this._fsSum.get(id);
            const api = this.api();
            if (!api || !api.e01FsSummary) return this._noApi();
            const r = await api.e01FsSummary(this._ids(id));
            if (r && r.ok) {
                const js = {};
                for (const j of r.jobs || []) if (j.kind === 'index' || j.kind === 'hash' || j.kind === 'derive') js[j.kind] = { jobId: j.jobId, p: j.progress || null };
                const prev = this._fsJobs.get(id) || {};
                for (const k of ['index', 'hash', 'derive']) if (js[k] && prev[k] && prev[k].p) js[k].p = prev[k].p;
                this._fsJobs.set(id, js);
                if (r.indexStatus === 'ready' && !js.hash && !js.derive) this._fsSum.set(id, r);
                else this._fsSum.delete(id);
                if (r.indexStatus === 'ready' && !js.index) this.syncMarks(id, r);   // fire and forget; a no-op for the same build
            }
            return r;
        }

        async indexStart(id, opts) {
            const api = this.api();
            if (!api || !api.e01IndexStart) return this._noApi();
            const o = opts || {};
            if (o.thenHash) this._after.set(id, { hash: true });
            const r = await api.e01IndexStart(this._ids(id, { rebuild: !!o.rebuild }));
            if (r && (r.ok || r.code === 'BUSY') && r.jobId) {
                const js = this._fsJobs.get(id) || {};
                if (r.ok || !js.hash) js.index = js.index && js.index.jobId === r.jobId ? js.index : { jobId: r.jobId, p: null };
                this._fsJobs.set(id, js);
                this._fsSum.delete(id);
                if (r.ok) this._emit('fs-progress', { imageId: id, kind: 'index', p: { phase: 'start' } });
            } else this._after.delete(id);
            return r;
        }

        async hashStart(id, opts) {
            const api = this.api();
            if (!api || !api.e01HashStart) return this._noApi();
            const r = await api.e01HashStart(this._ids(id, { rebuild: !!(opts && opts.rebuild) }));
            if (r && r.ok && r.jobId) {
                const js = this._fsJobs.get(id) || {};
                js.hash = { jobId: r.jobId, p: null };
                this._fsJobs.set(id, js);
                this._fsSum.delete(id);
                this._emit('fs-progress', { imageId: id, kind: 'hash', p: { phase: 'start' } });
            } else if (r && !r.ok) this._emit('error', { code: r.code, error: r.error });
            return r;
        }

        async jobCancel(id, kind) {
            const api = this.api();
            const j = (this._fsJobs.get(id) || {})[kind];
            if (kind === 'index') this._after.delete(id);
            if (!api || !api.e01JobCancel || !j) return { ok: false, code: 'NO_JOB' };
            return api.e01JobCancel({ jobId: j.jobId });
        }

        async _fs(fn, id, extra) {
            const api = this.api();
            if (!api || !api[fn]) return this._noApi();
            try { return await api[fn](this._ids(id, extra)); } catch (e) { return { ok: false, code: 'ERROR', error: String((e && e.message) || e) }; }
        }
        fsTree(id, parentId) { return this._fs('e01FsTree', id, { parentId }); }
        fsList(id, parentId, o) { return this._fs('e01FsList', id, Object.assign({ parentId }, o || {})); }
        fsFile(id, entryId) { return this._fs('e01FsFile', id, { entryId }); }
        fsRead(id, entryId, offset, length) { return this._fs('e01FsRead', id, { entryId, offset, length }); }
        exportsOf(id) { return this._fs('e01Exports', id); }
        async exportEntry(id, entryId) {
            const r = await this._fs('e01Export', id, { entryId });
            if (r && r.ok) this._emit('fs-done', { imageId: id, kind: 'export', out: r.export });
            return r;
        }

        // ─── hash match results + media (computed; never flags) ─────────

        /** Compare with the hash-set library again and add new pictures / videos. Also runs by itself after a hash run. */
        async deriveStart(id) {
            const api = this.api();
            if (!api || !api.e01DeriveStart) return this._noApi();
            const r = await api.e01DeriveStart(this._ids(id));
            if (r && (r.ok || r.code === 'BUSY') && r.jobId) {
                const js = this._fsJobs.get(id) || {};
                const kindBusy = js.index && js.index.jobId === r.jobId ? 'index' : js.hash && js.hash.jobId === r.jobId ? 'hash' : 'derive';
                if (kindBusy === 'derive') js.derive = js.derive && js.derive.jobId === r.jobId ? js.derive : { jobId: r.jobId, p: null };
                this._fsJobs.set(id, js);
                this._fsSum.delete(id);
                if (r.ok) this._emit('fs-progress', { imageId: id, kind: 'derive', p: { phase: 'start' } });
            }
            if (r && !r.ok && r.code !== 'BUSY') this._emit('error', { code: r.code, error: r.error });
            return r;
        }
        /** o: { filter: all|hits|gps|deleted|caches, type: picture|video, hideNsrl (true), offset, limit } */
        mediaList(id, o) { return this._fs('e01MediaList', id, o || {}); }
        mediaInfo(id, entryId) { return this._fs('e01MediaInfo', id, { entryId }); }
        /** "What's on this drive": kinds of files, counts, years, clues (counts only; nothing is decided). */
        contentsSummary(id) { return this._fs('e01ContentsSummary', id); }
        /** o: { cat, only: all|present|deleted|trash|mismatch|noise|del-fits|del-nofit, sort: path|name|size|modified|created, desc, offset, limit, q } */
        contentsList(id, o) { return this._fs('e01ContentsList', id, o || {}); }
        /** In-app viewer: one PDF page (0-based) drawn in the worker → { pages, page, width, height, bytes (PNG) }. Memory only. */
        pdfPage(id, entryId, page, scale) { return this._fs('e01PdfPage', id, { entryId, page: page | 0, scale: scale || 1.5 }); }
        /** Log that a file was opened in the in-app viewer (ids and kind only). */
        viewLog(id, entry, kind, view) {
            const e = entry || {};
            return this._fs('e01ViewLog', id, { entryId: e.id, vol: e.vol, kind, deleted: e.allocated === false, view: view || null });
        }
        /** Log a reveal (mode one|all|blur-off|blur-on). The preview is drawn from bytes held in memory only. */
        mediaReveal(id, mode, entryIds, count, view) {
            const ids = (entryIds || []).map(Number).filter(Number.isFinite);
            return this._fs('e01MediaReveal', id, { mode, entryIds: ids.slice(0, 200), count: count == null ? ids.length : count, view: view || null });
        }

        // ─── Windows artifacts (registry and related files; read as stored) ──

        artCached(id) { return this._artSum.get(id) || null; }
        artJob(id) { return this._artJobs.get(id) || null; }
        /**
         * { ok, result: summary | null (no file list yet), job }. Cached until a read or a build ends.
         * A built list whose artifacts were never read (an index from an earlier version), or a read
         * cut short when VIPER closed, is read once by itself from here.
         */
        async artSummary(id, force) {
            if (!force && this._artSum.has(id)) return this._artSum.get(id);
            if (this._artPend.has(id)) return this._artPend.get(id);
            const p = (async () => {
                const api = this.api();
                if (!api || !api.e01ArtifactsSummary) return this._noApi();
                let r;
                try { r = await api.e01ArtifactsSummary(this._ids(id)); } catch (e) { r = { ok: false, code: 'ERROR', error: String((e && e.message) || e) }; }
                if (!r || !r.ok) { this._artSum.delete(id); return r; }   // never fall back to an older summary
                const was = this._artJobs.get(id);
                if (r.job) this._artJobs.set(id, { jobId: r.job.jobId, p: (was && was.jobId === r.job.jobId && was.p) || r.job.progress || null, mine: !!(was && was.jobId === r.job.jobId && was.mine) });
                else this._artJobs.delete(id);
                this._artSum.set(id, r);
                const st = r.result ? r.result.state : undefined;
                const fsBusy = this.fsJobs(id).index;
                if (r.result && !r.job && !fsBusy && (st == null || st === 'running') && !this._artAuto.has(id)) {
                    this._artAuto.add(id);
                    this.artifactsStart(id, false, true);
                }
                return r;
            })();
            this._artPend.set(id, p);
            try { return await p; } finally { this._artPend.delete(id); }
        }
        /** Read the artifacts (reread: read again even if already read by this version). quiet: no error event. */
        async artifactsStart(id, reread, quiet) {
            const api = this.api();
            if (!api || !api.e01ArtifactsStart) return this._noApi();
            let r;
            try { r = await api.e01ArtifactsStart(this._ids(id, { reread: !!reread })); } catch (e) { r = { ok: false, code: 'ERROR', error: String((e && e.message) || e) }; }
            if (r && r.ok && r.jobId) {
                this._artJobs.set(id, { jobId: r.jobId, p: null, mine: !quiet });
                this._artSum.delete(id);
                this._emit('art-progress', { imageId: id, p: { phase: 'start' } });
            }
            return r;
        }
        async artCancel(id) {
            const api = this.api();
            const j = this._artJobs.get(id);
            if (!api || !api.e01JobCancel || !j) return { ok: false, code: 'NO_JOB' };
            return api.e01JobCancel({ jobId: j.jobId });
        }
        /** o: { kind, cat, q, sort: seq|title|time, desc, offset, limit } → { total, rows, ready } */
        artifactsList(id, o) { return this._fs('e01ArtifactsList', id, o || {}); }
        /** Records by stable id → [record] (unknown ids left out). */
        artifactsGet(id, rids) { return this._fs('e01ArtifactsGet', id, { rids: (rids || []).map(String) }); }
        /** Stored Wi-Fi key material (as stored; never decrypted). Logged by the main process before it is read. */
        artifactSecret(id, rid) { return this._fs('e01ArtifactSecret', id, { rid: String(rid || '') }); }
        /** Exact value (letter case and spaces at the ends ignored) in the artifacts of every image in this case. */
        async artifactsLookup(value) {
            const api = this.api();
            if (!api || !api.e01ArtifactsLookup) return this._noApi();
            try { return await api.e01ArtifactsLookup({ caseNumber: this.caseNumber, value: String(value == null ? '' : value) }); }
            catch (e) { return { ok: false, code: 'ERROR', error: String((e && e.message) || e) }; }
        }

        // ─── hash-set library (one per computer; not in the case) ──────

        hsJob() { return this._hsJob; }
        async hsList() {
            const api = this.api();
            if (!api || !api.e01HsList) return this._noApi();
            try {
                const r = await api.e01HsList();
                if (r && r.ok) this._hsJob = r.job ? { jobId: r.job.jobId, setKind: r.job.setKind, sourceName: r.job.sourceName, p: r.job.progress || (this._hsJob && this._hsJob.p) || null } : null;
                return r;
            } catch (e) { return { ok: false, code: 'ERROR', error: String((e && e.message) || e) }; }
        }
        async hsPick(kind) {
            const api = this.api();
            if (!api || !api.e01HsPick) return this._noApi();
            return api.e01HsPick({ kind });
        }
        /** o: { kind: vics|list|nsrl, path, name?, category?, expectHash? } */
        async hsImport(o) {
            const api = this.api();
            if (!api || !api.e01HsImport) return this._noApi();
            const a = o || {};
            const r = await api.e01HsImport({ kind: a.kind, path: a.path, name: a.name, category: a.category, expectHash: a.expectHash });
            if (r && r.ok && r.jobId) {
                this._hsJob = { jobId: r.jobId, setKind: a.kind, sourceName: String(a.path || '').split(/[\\/]/).pop(), p: null };
                this._emit('hs', { p: { jobId: r.jobId, setKind: a.kind, phase: 'start' }, done: false });
            }
            return r;
        }
        async hsCancel() {
            const api = this.api();
            if (!api || !api.e01JobCancel || !this._hsJob) return { ok: false, code: 'NO_JOB' };
            return api.e01JobCancel({ jobId: this._hsJob.jobId });
        }
        /** o: { setId } or { nsrl: true } */
        async hsRemove(o) {
            const api = this.api();
            if (!api || !api.e01HsRemove) return this._noApi();
            const r = await api.e01HsRemove(o && o.nsrl ? { nsrl: true } : { setId: o && o.setId });
            if (r && r.ok) { this._fsSum.clear(); this._emit('hs', { p: { removed: r.removed }, done: true }); }
            return r;
        }

        // ─── flags + notes (the investigator's own marks) ──────────────

        _flagsAll() {
            try { return JSON.parse(localStorage.getItem('viperComputerParserFlags') || '{}') || {}; } catch (_) { return {}; }
        }
        _flagsDoc(id) {
            const all = this._flagsAll();
            const c = all[this.caseNumber] || {};
            const d = c[id] || {};
            return { flagged: Array.isArray(d.flagged) ? d.flagged.map(String) : [], items: d.items || {}, notes: d.notes || {}, ...(d.indexAt ? { indexAt: d.indexAt } : {}) };
        }
        _flagsSave(id, doc, quiet) {
            const all = this._flagsAll();
            if (!all[this.caseNumber] || typeof all[this.caseNumber] !== 'object') all[this.caseNumber] = {};
            all[this.caseNumber][id] = doc;
            try { localStorage.setItem('viperComputerParserFlags', JSON.stringify(all)); } catch (e) { this._emit('error', { error: 'Your marks could not be saved: ' + (e && e.message || e) }); }
            if (!quiet) this._emit('flags', { imageId: id });
        }
        /** Copy of the entry as listed (what the report shows if the index changes later). */
        static snap(e) {
            const keep = ['id', 'vol', 'parent', 'name', 'path', 'size', 'isDir', 'isStream', 'isVirtual', 'kind', 'allocated', 'orphan', 'parentDeleted',
                'entryRef', 'seq', 'created', 'modified', 'accessed', 'changed', 'readable', 'note', 'md5', 'sha1', 'hashState', 'sig', 'sigMatch', 'shortName', 'key'];
            const o = {};
            for (const k of keep) if (e && e[k] !== undefined) o[k] = e[k];
            o.listedAt = new Date().toISOString();
            return o;
        }
        isFlagged(id, entryId) { return this._flagsDoc(id).flagged.includes(String(entryId)); }
        /** Totals: file entries and artifact records together. */
        flagCount(id) { return this._flagsDoc(id).flagged.length; }
        noteOf(id, entryId) { const n = this._flagsDoc(id).notes[String(entryId)]; return n ? n.text : ''; }
        noteCount(id) { return Object.keys(this._flagsDoc(id).notes).length; }
        /** File entries only (artifact records are keyed 'a:' + record id). Gone entries: id null, gone true, markKey. */
        flaggedItems(id) { const d = this._flagsDoc(id); return d.flagged.filter(k => !isArt(k)).map(k => this._fileItem(d, k)); }
        notedItems(id) { const d = this._flagsDoc(id); return Object.keys(d.notes).filter(k => !isArt(k)).map(k => Object.assign(this._fileItem(d, k), { noteText: d.notes[k].text, noteAt: d.notes[k].at })); }
        _fileItem(d, k) {
            if (isGone(k)) return Object.assign({}, d.items[k] || {}, { id: null, gone: true, markKey: k });
            return Object.assign({}, d.items[k] || { id: Number(k) });
        }
        /** Marks by their stored key (used for entries no longer in the file list). */
        markNote(id, k) { const n = this._flagsDoc(id).notes[String(k)]; return n ? n.text : ''; }
        isMarkFlagged(id, k) { return this._flagsDoc(id).flagged.includes(String(k)); }
        toggleMarkKey(id, k) { const kk = String(k); return this._toggleMark(id, kk, () => Object.assign({}, this._flagsDoc(id).items[kk] || {})); }
        setMarkNote(id, k, text) { this._noteMark(id, String(k), () => ({}), text); }

        /**
         * After a (re)build of the file list, move every file mark to its entry's current id, found
         * by volume + key (stable). A mark whose entry is no longer listed is kept as 'o:vol|key' with
         * its copy, never dropped, and comes back if a later build lists the entry again. Runs once
         * per build (doc.indexAt = the build's start time). Two marks on the same entry are merged.
         */
        syncMarks(id, sum) {
            if (this._syncing.has(id)) return this._syncing.get(id);
            const p = this._syncMarks(id, sum).catch((e) => ({ ok: false, code: 'ERROR', error: String((e && e.message) || e) }))
                .then((r) => { this._syncing.delete(id); return r; });
            this._syncing.set(id, p);
            return p;
        }
        async _syncMarks(id, sum) {
            const r = sum && sum.ok ? sum : await this.fsSummary(id);
            if (!r || !r.ok || r.indexStatus !== 'ready') return { ok: false, code: 'NOT_READY' };
            const meta = (r.summary && r.summary.meta) || {};
            if (meta.state && meta.state !== 'ready') return { ok: false, code: 'NOT_READY' };
            const stamp = meta.startedAt || meta.finishedAt ? `${meta.startedAt || ''}|${meta.finishedAt || ''}` : '';
            if (!stamp) return { ok: false, code: 'NO_STAMP' };
            const d0 = this._flagsDoc(id);
            if (d0.indexAt === stamp) return { ok: true, moved: 0, gone: 0, same: true };
            const fileKeys = (d) => Array.from(new Set(d.flagged.concat(Object.keys(d.notes)))).filter(k => !isArt(k));
            const loc = (it) => it && it.vol != null && it.key != null && String(it.key) !== '' ? { vol: Number(it.vol), key: String(it.key) } : null;
            const ask = new Map();
            for (const k of fileKeys(d0)) { const l = loc(d0.items[k]); if (l) ask.set(`${l.vol}|${l.key}`, l); }
            let found = null;
            if (ask.size) {
                const res = await this._fs('e01FsResolve', id, { keys: Array.from(ask.values()) });
                if (!res || !res.ok || !Array.isArray(res.result)) return { ok: false, code: (res && res.code) || 'ERROR', error: res && res.error };
                found = new Map(res.result.map(x => [`${x.vol}|${x.key}`, x.id]));
            }
            // Re-read: the investigator may have changed marks while the lookup ran.
            const d = this._flagsDoc(id);
            const out = { flagged: [], items: {}, notes: {}, indexAt: stamp };
            const put = (nk, k, newId) => {
                const fl = d.flagged.includes(k), nt = d.notes[k];
                if (fl && !out.flagged.includes(nk)) out.flagged.push(nk);
                if (nt) {
                    const was = out.notes[nk];
                    out.notes[nk] = !was ? nt : was.text === nt.text ? was
                        : { text: (was.text + '\n\n' + nt.text).slice(0, 4000), at: String(nt.at || '') > String(was.at || '') ? nt.at : was.at };
                }
                if (!out.items[nk] && d.items[k]) out.items[nk] = newId === undefined ? d.items[k] : Object.assign({}, d.items[k], { id: newId });
            };
            let moved = 0, gone = 0;
            const plan = [], seen = new Set();
            for (const k of fileKeys(d).concat(d.flagged.filter(isArt), Object.keys(d.notes).filter(isArt))) {
                if (seen.has(k)) continue;
                seen.add(k);
                const l = !isArt(k) && found ? loc(d.items[k]) : null;
                if (!l || !found.has(`${l.vol}|${l.key}`)) { plan.push({ k, nk: k }); continue; }   // not asked (artifact, no locator, or marked during the lookup)
                const nid = found.get(`${l.vol}|${l.key}`);
                plan.push({ k, nk: nid == null ? `${GONE}${l.vol}|${l.key}` : String(nid), nid });
            }
            // Marks that stay put first, so they win when two marks land on one entry (their notes are joined).
            for (const p of plan.filter(p => p.nk === p.k).concat(plan.filter(p => p.nk !== p.k))) {
                if (p.nk !== p.k) { if (p.nid == null) gone++; else moved++; }
                put(p.nk, p.k, p.nid == null ? undefined : p.nid);
            }
            this._flagsSave(id, out, !moved && !gone);
            return { ok: true, moved, gone };
        }
        /** Turn a flag on/off for one entry. Returns true when it is now flagged. */
        toggleFlag(id, entry) { return this._toggleMark(id, String(entry.id), () => ComputerParserModule.snap(entry)); }
        setNote(id, entry, text) { this._noteMark(id, String(entry.id), () => ComputerParserModule.snap(entry), text); }
        _toggleMark(id, k, snap) {
            const d = this._flagsDoc(id);
            const i = d.flagged.indexOf(k);
            if (i >= 0) { d.flagged.splice(i, 1); if (!d.notes[k]) delete d.items[k]; }
            else { d.flagged.push(k); d.items[k] = snap(); }
            this._flagsSave(id, d);
            return i < 0;
        }
        _noteMark(id, k, snap, text) {
            const d = this._flagsDoc(id);
            const t = String(text || '').trim().slice(0, 4000);
            if (t) { d.notes[k] = { text: t, at: new Date().toISOString() }; d.items[k] = d.items[k] || snap(); }
            else { delete d.notes[k]; if (!d.flagged.includes(k)) delete d.items[k]; }
            this._flagsSave(id, d);
        }

        // Artifact records (stable ids, so marks survive a re-read and a rebuild).
        /** Copy of the record as shown (key material is never in a record). */
        static artSnap(r) {
            const p = (r && r.prov) || {};
            return {
                rid: r.rid, kind: r.kind, vol: r.vol, title: r.title || '', cat: r.cat || null,
                fields: (r.fields || []).slice(0, 60).map(f => ({ label: f.label, value: f.value == null ? null : f.value, time: f.time || null, src: f.src || null })),
                prov: { volumeLabel: p.volumeLabel || null, fullPath: p.fullPath || null, entryId: p.entryId == null ? null : p.entryId, entryRef: p.entryRef || null,
                    recordLocator: p.recordLocator || null, fileDeleted: !!p.fileDeleted, dirty: !!p.dirty, alsoFrom: p.alsoFrom || null,
                    parser: p.parser || null, parsedAt: p.parsedAt || null },
                listedAt: new Date().toISOString(),
            };
        }
        isArtFlagged(id, rid) { return this._flagsDoc(id).flagged.includes(ART + rid); }
        artNoteOf(id, rid) { const n = this._flagsDoc(id).notes[ART + rid]; return n ? n.text : ''; }
        artFlaggedItems(id) { const d = this._flagsDoc(id); return d.flagged.filter(isArt).map(k => Object.assign({ rid: k.slice(ART.length) }, d.items[k] || {})); }
        artNotedItems(id) { const d = this._flagsDoc(id); return Object.keys(d.notes).filter(isArt).map(k => Object.assign({ rid: k.slice(ART.length) }, d.items[k] || {}, { noteText: d.notes[k].text, noteAt: d.notes[k].at })); }
        toggleArtFlag(id, rec) { return this._toggleMark(id, ART + rec.rid, () => ComputerParserModule.artSnap(rec)); }
        setArtNote(id, rec, text) { this._noteMark(id, ART + rec.rid, () => ComputerParserModule.artSnap(rec), text); }

        // ─── match decisions (investigator review of a hash match result) ──

        /** Stable key: volume + locator in the volume + content hash. null when the entry has no hash. */
        static matchKey(e) {
            if (!e || e.vol == null || e.key == null) return null;
            const h = e.sha1 || e.md5;
            return h ? `${e.vol}|${e.key}|${String(h).toLowerCase()}` : null;
        }
        _decAll() {
            try { return JSON.parse(localStorage.getItem('viperComputerParserMatchDecisions') || '{}') || {}; } catch (_) { return {}; }
        }
        _decDoc(id) {
            const c = this._decAll()[this.caseNumber] || {};
            const d = c[id];
            return d && typeof d === 'object' ? d : {};
        }
        /** { decision: 'confirmed'|'not_confirmed', by, at, path, vol, md5, sha1, sets } or null. */
        decisionOf(id, entry) {
            const k = ComputerParserModule.matchKey(entry);
            return k ? this._decDoc(id)[k] || null : null;
        }
        decisionCounts(id) {
            const out = { confirmed: 0, notConfirmed: 0 };
            for (const v of Object.values(this._decDoc(id))) {
                if (v && v.decision === 'confirmed') out.confirmed++;
                else if (v && v.decision === 'not_confirmed') out.notConfirmed++;
            }
            return out;
        }
        decisionItems(id) { return Object.entries(this._decDoc(id)).map(([k, v]) => Object.assign({ key: k }, v)); }
        /** Plain text for reports: the decision, the sets and category values as stored, who and when. */
        static decisionText(d) {
            if (!d || !d.decision) return '';
            const what = d.decision === 'confirmed' ? 'Confirmed match' : d.decision === 'not_confirmed' ? 'Not confirmed' : String(d.decision);
            const sets = (d.sets || []).map(s => {
                const cats = (s.categories || []).map(c => (c == null ? 'no category value' : 'category "' + c + '"'));
                return `${s.setName || 'set ' + s.setId}${s.setVersion ? ' v' + s.setVersion : ''} (${(s.algos || []).join(' + ').toUpperCase()}${cats.length ? '; ' + cats.join(', ') : ''})`;
            });
            return `${what} by ${d.by || 'unknown'} at ${d.at || 'unknown time'}${sets.length ? ' — hash match result in ' + sets.join('; ') : ''}`;
        }
        /**
         * Record Confirm match / Not confirmed (or 'cleared') for one entry. The
         * main process logs it and returns who and when; nothing is stored if
         * that fails. hits = the hash match results shown at the time.
         */
        async setDecision(id, entry, decision, hits) {
            const k = ComputerParserModule.matchKey(entry);
            if (!k) return { ok: false, code: 'NO_HASH', error: 'This file has no hash, so a match decision cannot be kept for it.' };
            const sets = (hits || []).map(h => ({ setId: h.setId, setName: h.setName || null, setVersion: h.setVersion || null, importedAt: h.importedAt || null,
                algos: (h.algos || []).slice(), categories: (h.categories || []).slice() }));
            const r = await this._fs('e01MatchDecision', id, { decision, entryId: entry.id, vol: entry.vol, path: entry.path || null,
                setIds: sets.map(s => s.setId), md5: entry.md5 || null, sha1: entry.sha1 || null });
            if (!r || !r.ok) { this._emit('error', { code: r && r.code, error: (r && r.error) || 'The decision could not be recorded.' }); return r; }
            const all = this._decAll();
            if (!all[this.caseNumber] || typeof all[this.caseNumber] !== 'object') all[this.caseNumber] = {};
            const doc = all[this.caseNumber][id] && typeof all[this.caseNumber][id] === 'object' ? all[this.caseNumber][id] : {};
            if (decision === 'cleared') delete doc[k];
            else doc[k] = { decision, by: r.by, at: r.at, path: entry.path || null, vol: entry.vol, md5: entry.md5 || null, sha1: entry.sha1 || null, sets };
            all[this.caseNumber][id] = doc;
            try { localStorage.setItem('viperComputerParserMatchDecisions', JSON.stringify(all)); }
            catch (e) { this._emit('error', { error: 'Your decision was logged but could not be saved here: ' + (e && e.message || e) }); return { ok: false, code: 'SAVE_FAILED' }; }
            this._emit('decisions', { imageId: id });
            return { ok: true, by: r.by, at: r.at };
        }

        /** A stored artifact time as text with its basis (UTC, or the computer's local time as stored). */
        static artTimeText(t) {
            if (!t) return '';
            if (t.basis === 'utc' && t.ms != null) {
                const d = new Date(Number(t.ms));
                if (!isNaN(d.getTime())) return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '') + ' UTC';
            }
            if (t.basis === 'local' && t.display) return t.display + ' (local time of the computer, as stored)';
            return t.raw != null ? `raw value ${t.raw} (not read as a date)` : '';
        }

        /** Report rows for flagged artifact records: read again by stable id; the copy kept when marked otherwise. */
        async _artReportRows(id, keys, d) {
            if (!keys.length) return [];
            const g = await this.artifactsGet(id, keys.map(k => k.slice(ART.length)));
            const fresh = new Map(((g && g.ok && Array.isArray(g.result)) ? g.result : []).map(r => [r.rid, r]));
            return keys.map(k => {
                const rid = k.slice(ART.length);
                const live = fresh.has(rid);
                const r = live ? fresh.get(rid) : (d.items[k] || { rid });
                const p = r.prov || {};
                const fields = r.fields || [];
                return {
                    kind: ART_KIND[r.kind] || r.kind || '',
                    record: (r.title || rid) + (live ? '' : ' (as listed when you marked it; not in the current read)'),
                    details: fields.filter(f => f.value != null).map(f => `${f.label}: ${f.value}`).join('; '),
                    times: fields.filter(f => f.time).map(f => `${f.label}: ${ComputerParserModule.artTimeText(f.time)}`).join('; '),
                    source: `P${r.vol == null ? '?' : r.vol} ${p.fullPath || ''}` + (p.fileDeleted ? ' (deleted entry)' : '') + (p.alsoFrom ? '; also ' + p.alsoFrom : '')
                        + (p.dirty ? '; the hive had changes in its transaction logs that were not applied' : ''),
                    locator: p.recordLocator || '',
                    parser: p.parser ? `${p.parser.name || ''} ${p.parser.version || ''}`.trim() + (p.parsedAt ? ', ' + p.parsedAt : '') : '',
                    note: d.notes[k] ? d.notes[k].text : '',
                };
            });
        }

        /** Flagged entries → a report on the Evidence tab (WarrantFlags). */
        async pushFlagsToEvidence(id) {
            const WF = root.WarrantFlags;
            if (!WF) return { success: false, error: 'The flag report module is not loaded.' };
            const im = this.image(id);
            if (!im) return { success: false, error: 'Choose a disk image first.' };
            await this.syncMarks(id);   // file marks follow their entries after a rebuild
            const d = this._flagsDoc(id);
            const fileKeys = d.flagged.filter(k => !isArt(k));
            const artKeys = d.flagged.filter(isArt);
            const imp = { id, fileName: im.label, flagged: { files: fileKeys.slice(), records: artKeys.slice() } };
            let exports = [];
            const basis = new Map(); // vol → 'utc' | 'local-unknown'
            // An export copy belongs to a marked entry by partition + path (+ MFT entry when both have it); ids change on a rebuild.
            const expOf = (x, e, k) => {
                if (!e || !e.path) return !isGone(k) && String(x.entryId) === k;
                if (x.sourcePath !== e.path) return false;
                if (x.vol != null && e.vol != null && Number(x.vol) !== Number(e.vol)) return false;
                return x.entryRef == null || e.entryRef == null || String(x.entryRef) === String(e.entryRef);
            };
            const fmt = (v, vol) => {
                if (v == null || v === '') return '';
                const t = new Date(v);
                if (isNaN(t)) return String(v);
                const s = t.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
                return basis.get(Number(vol)) === 'utc' ? s + ' UTC' : s + ' (as stored, no time zone)';
            };
            return WF.pushToEvidence({
                caseNumber: this.caseNumber, caseId: this.caseId,
                moduleSlug: 'computer-parser', moduleLabel: 'Computer Parser', moduleFolder: 'ComputerParser',
                bundlePrefix: 'CP', evidenceKind: 'warrant-computer-parser', iconEmoji: '💽',
                getActiveImport: () => imp,
                resolveFlags: async () => {
                    const ex = await this.exportsOf(id);
                    exports = (ex && ex.ok && ex.exports) || [];
                    const sm = await this.fsSummary(id);
                    for (const v of (sm && sm.ok && sm.summary && sm.summary.volumes) || []) basis.set(Number(v.vol), (v.info && v.info.timeBasis) || '');
                    const rows = [];
                    for (const k of fileKeys) {
                        const gone = isGone(k);
                        let e = d.items[k] || { id: Number(k) };
                        if (!gone) {
                            const f = await this.fsFile(id, Number(k));
                            if (f && f.ok && f.result && (!e.path || f.result.path === e.path)) e = Object.assign({}, e, f.result);
                        }
                        const exp = exports.filter(x => expOf(x, e, k));
                        const note = d.notes[k];
                        rows.push({
                            path: `P${e.vol || '?'} ${e.path || e.name || ''}` + (gone ? ' (as listed when you marked it; not in the current file list)' : ''),
                            state: e.isVirtual ? 'Virtual (made by VIPER)' : e.allocated === false ? 'Deleted (entry marked unallocated)' : 'In use',
                            size: e.size != null ? Number(e.size).toLocaleString('en-US') : '',
                            modified: fmt(e.modified, e.vol), created: fmt(e.created, e.vol),
                            entry: e.entryRef != null ? String(e.entryRef) + (e.seq != null ? '-' + e.seq : '') : '',
                            md5: e.md5 || '', sha1: e.sha1 || '',
                            hashState: e.hashState || 'not hashed',
                            content: e.note || (e.readable === 'all' ? 'Readable' : e.readable || ''),
                            exported: exp.map(x => `${x.destination} (SHA-256 ${x.sha256})`).join('; '),
                            matchReview: ComputerParserModule.decisionText(this.decisionOf(id, e)),
                            note: note ? note.text : '',
                        });
                    }
                    return { files: rows, records: await this._artReportRows(id, artKeys, d) };
                },
                getSubjectInfo: () => {
                    const st = im.storedHashes || {};
                    return {
                        'Disk image': im.label, 'First segment': im.firstSegmentPath, 'Media size (bytes)': im.mediaSizeBytes != null ? Number(im.mediaSizeBytes).toLocaleString('en-US') : '',
                        'MD5 stored in the image': st.md5 || 'not stored', 'SHA-1 stored in the image': st.sha1 || 'not stored',
                        'Times': 'File-system times as stored ($STANDARD_INFORMATION on NTFS). NTFS times are UTC and are marked UTC. FAT stores the clock of the computer that wrote the file with no time zone; those are marked "as stored, no time zone".'
                            + (artKeys.length ? ' Windows artifact times are as stored with their basis beside each one: registry FILETIMEs are UTC; setupapi.dev.log and NetworkList dates are the computer\'s local time, not converted.' : ''),
                        'Flags': 'Chosen by the investigator. VIPER does not flag anything.',
                    };
                },
                getSourceFileName: () => im.firstSegmentPath ? String(im.firstSegmentPath).split(/[\\/]/).pop() : im.label,
                getSectionConfigs: (_imp, resolved) => [(fileKeys.length || !artKeys.length) ? {
                    id: 'files', title: 'Files and folders', icon: '📁', renderHint: 'table',
                    columns: [
                        { label: 'Path (partition + path)', field: 'path', type: 'mono' },
                        { label: 'State', field: 'state' },
                        { label: 'Size (bytes)', field: 'size' },
                        { label: 'Modified', field: 'modified' },
                        { label: 'Created', field: 'created' },
                        { label: 'Entry #', field: 'entry', type: 'mono' },
                        { label: 'MD5', field: 'md5', type: 'mono' },
                        { label: 'SHA-1', field: 'sha1', type: 'mono' },
                        { label: 'Hash', field: 'hashState' },
                        { label: 'Content', field: 'content' },
                        { label: 'Export copy', field: 'exported', type: 'mono' },
                        { label: 'Hash match review (yours)', field: 'matchReview' },
                        { label: 'Your note', field: 'note' },
                    ],
                    items: resolved.files || [],
                    emptyText: 'You have not flagged any entry in this image.',
                } : null, artKeys.length ? {
                    id: 'records', title: 'Windows artifacts (registry and related files)', icon: '🗝', renderHint: 'table',
                    columns: [
                        { label: 'Kind', field: 'kind' },
                        { label: 'Record', field: 'record' },
                        { label: 'Details (as stored)', field: 'details' },
                        { label: 'Times (as stored, basis stated)', field: 'times' },
                        { label: 'Source (partition + path)', field: 'source', type: 'mono' },
                        { label: 'Where in the source', field: 'locator', type: 'mono' },
                        { label: 'Read by', field: 'parser' },
                        { label: 'Your note', field: 'note' },
                    ],
                    items: resolved.records || [],
                    emptyText: 'You have not flagged any Windows artifact in this image.',
                } : null].filter(Boolean),
                prepareBundle: async () => {
                    const files = [];
                    for (const k of fileKeys) {
                        const it = d.items[k] || {};
                        for (const x of exports) if (expOf(x, it, k)) files.push({ name: x.fileName, path: x.destination, size: x.bytes, sha256: x.sha256 });
                    }
                    return { files };
                },
            });
        }
    }

    root.ComputerParserModule = ComputerParserModule;
    if (typeof module !== 'undefined' && module.exports) module.exports = { ComputerParserModule };
})(typeof window !== 'undefined' ? window : globalThis);
