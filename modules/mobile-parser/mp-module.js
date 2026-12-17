/**
 * Mobile Parser — module
 * ─────────────────────────────────────────────────────────────────────────
 * One tab for every phone extraction on a case: Cellebrite UFED, GrayKey
 * (Magnet) and DataPilot. It does not parse anything itself. The two
 * existing engines (CellebriteModule, DatapilotModule) still import, store
 * and flag; they run in hidden hosts inside this tab, so their import
 * windows, Evidence-tab handoffs and flag bundles work exactly as before.
 * The "classic view" button shows an engine's own screens.
 *
 * Investigator notes are a separate layer: localStorage
 * `mobileParserNotes_<caseId>`, keyed by the extraction's source file and
 * the record's stable id, so they survive a re-import and are never written
 * into the evidence. Notes whose record is gone are kept and listed.
 */
(function (root) {
    'use strict';
    const A = () => root.MobileParserAdapters;

    class MobileParserModule {
        constructor(caseId, caseNumber, caseName) {
            this.caseId = String(caseId);
            this.caseNumber = String(caseNumber);
            this.caseName = caseName || caseNumber;
            this.containerId = null;
            this.ui = null;
            this.opts = {};
            this._cache = new Map();      // `${extId}|${kind}` → { sig, result }
            this._sigs = new Map();       // extId → counts signature
            this._enginesReady = { cellebrite: false, datapilot: false };
            this._listeners = new Set();
        }

        async init(containerId, opts) {
            this.containerId = containerId;
            this.opts = opts || {};
            if (typeof root.MobileParserUI === 'function') this.ui = new root.MobileParserUI(this);
            if (this.ui) this.ui.mount();
            this._startEngines();
        }

        // ─── engines ────────────────────────────────────────────────────

        cb() {
            const m = root.cellebriteModule;
            return m && String(m.caseId) === this.caseId ? m : null;
        }
        dp() {
            const m = root.datapilotModule;
            return m && String(m.caseId) === this.caseId ? m : null;
        }
        engine(name) { return name === 'cellebrite' ? this.cb() : name === 'datapilot' ? this.dp() : null; }
        engineReady(name) { return !!this._enginesReady[name]; }

        _startEngines() {
            try { if (typeof this.opts.startEngines === 'function') this.opts.startEngines(); }
            catch (e) { console.error('[MobileParser] engine start failed:', e); }
            const started = Date.now();
            const tick = () => {
                if (!this._alive()) return;
                let changed = false;
                for (const name of ['cellebrite', 'datapilot']) {
                    const m = this.engine(name);
                    if (!this._enginesReady[name] && m && m.ui) {
                        this._hook(m);
                        this._enginesReady[name] = true;
                        changed = true;
                    }
                }
                if (changed) this._changed('engines');
                const done = this._enginesReady.cellebrite && this._enginesReady.datapilot;
                if (!done && Date.now() - started < 20000) setTimeout(tick, 150);
                else if (!done) this._changed('engines-timeout');
            };
            tick();
        }

        _alive() {
            const el = typeof document !== 'undefined' && document.getElementById(this.containerId);
            return !!(el && el.isConnected);
        }

        /** Refresh this tab whenever an engine re-renders (import, delete, rescan). */
        _hook(m) {
            if (m.__mpHooked === this) return;
            const orig = m.__mpOrigRender || m.render.bind(m);
            m.__mpOrigRender = orig;
            m.__mpHooked = this;
            const self = this;
            m.render = function () {
                const r = orig.apply(this, arguments);
                try { if (self._alive()) self._changed('engine'); } catch (_) {}
                return r;
            };
        }

        onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
        _changed(why) {
            clearTimeout(this._chTimer);
            this._chTimer = setTimeout(() => {
                this._dropStale();
                for (const fn of this._listeners) { try { fn(why); } catch (e) { console.error(e); } }
            }, 40);
        }

        /** Imports the engines know about, as one list. */
        extractions() {
            const out = [];
            const ad = A();
            const cbm = this.cb(), dpm = this.dp();
            for (const imp of ((cbm && cbm.data && cbm.data.imports) || [])) {
                const s = ad.summarizeCellebrite(imp);
                if (s) out.push(s);
            }
            for (const imp of ((dpm && dpm.data && dpm.data.imports) || [])) {
                const s = ad.summarizeDatapilot(imp);
                if (s) out.push(s);
            }
            out.sort((a, b) => String(a.importedAt || '').localeCompare(String(b.importedAt || '')));
            return out;
        }
        extraction(id) { return this.extractions().find(e => e.id === id) || null; }

        _impFor(ext) {
            const m = ext && this.engine(ext.engine);
            return (m && m.data && (m.data.imports || []).find(i => i && i.id === ext.engineImportId)) || null;
        }

        /** Point the engine at this import without re-rendering it. */
        _activate(ext) {
            const m = ext && this.engine(ext.engine);
            if (m) m.activeImportId = ext.engineImportId;
            return m;
        }

        _dropStale() {
            const live = new Map(this.extractions().map(e => [e.id, JSON.stringify(e.counts) + '|' + (e.importedAt || '')]));
            for (const [id, sig] of this._sigs) {
                if (live.get(id) !== sig) {
                    this._sigs.delete(id);
                    for (const k of Array.from(this._cache.keys())) if (k.startsWith(id + '|')) this._cache.delete(k);
                }
            }
        }

        // ─── records ────────────────────────────────────────────────────

        /**
         * { state: 'imported'|'zero'|'not-parsed'|'error', records, notes, error? }
         * Cached per extraction + kind until the import changes.
         */
        async loadRecords(ext, kind) {
            const ad = A();
            const K = ad.KINDS[kind];
            if (!ext || !K) return { state: 'error', records: [], notes: [], error: 'Unknown list' };
            const cov = ad.coverage(ext, kind);
            if (cov.state === 'not-parsed') return { state: 'not-parsed', records: [], notes: [] };
            const key = ext.id + '|' + kind;
            const hit = this._cache.get(key);
            if (hit) return hit;
            const p = this._load(ext, kind, cov).then(r => {
                if (r.state === 'error') this._cache.delete(key);
                return r;
            });
            this._cache.set(key, p);
            this._sigs.set(ext.id, JSON.stringify(ext.counts) + '|' + (ext.importedAt || ''));
            return p;
        }

        async _load(ext, kind, cov) {
            const ad = A();
            const K = ad.KINDS[kind];
            const imp = this._impFor(ext);
            if (!imp) return { state: 'error', records: [], notes: [], error: 'This extraction is no longer loaded.' };
            try {
                if (ext.engine === 'cellebrite') {
                    const cbm = this.cb();
                    const data = await cbm.loadSurface(imp.id, K.cb);
                    if (data == null) {
                        const le = cbm._lastLoadError || {};
                        return { state: 'error', records: [], notes: [], locked: !!le.locked,
                                 error: le.locked ? 'Field Security is locked. Unlock it to read this extraction.' : (le.error || 'The parsed data for this extraction could not be read.') };
                    }
                    const citationFor = (s, it) => { try { return cbm._citationFor(imp, s, it); } catch (_) { return null; } };
                    const records = ad.cellebriteRecords(kind, data, { summary: ext, citationFor });
                    return { state: records.length ? 'imported' : 'zero', records, notes: ad.cellebriteNotes(kind, data) };
                }
                const dpm = this._activate(ext);
                const citationFor = (s, r) => { try { return dpm._citationFor(s, r); } catch (_) { return null; } };
                const records = ad.datapilotRecords(kind, imp, { summary: ext, citationFor });
                return { state: records.length ? 'imported' : 'zero', records, notes: [] };
            } catch (e) {
                console.error('[MobileParser] load failed:', e);
                return { state: 'error', records: [], notes: [], error: (e && e.message) || String(e) };
            }
        }

        /** Device facts for the Overview: [{label, value, state}]. */
        async deviceFields(ext) {
            const ad = A();
            if (!ext) return [];
            if (ext.engine === 'cellebrite') {
                const cbm = this.cb();
                let src = null;
                try { src = cbm ? await cbm.loadSurface(ext.engineImportId, 'device') : null; } catch (_) { src = null; }
                return src ? ad.deviceFields(ext, src) : null;
            }
            const imp = this._impFor(ext);
            return imp ? ad.deviceFields(ext, imp.deviceInfo || {}) : null;
        }

        // ─── flags (stored by each engine on its own import) ────────────

        isFlagged(ext, rec) {
            const imp = this._impFor(ext);
            const arr = imp && imp.flagged && rec && rec.flag && imp.flagged[rec.flag.section];
            return Array.isArray(arr) && arr.indexOf(String(rec.flag.key)) >= 0;
        }

        /** Flag keys of one engine section, as a Set (for painting long lists). */
        flagSet(ext, section) {
            const imp = this._impFor(ext);
            const arr = imp && imp.flagged && imp.flagged[section];
            return new Set(Array.isArray(arr) ? arr.map(String) : []);
        }

        toggleFlag(ext, rec) {
            if (!rec || !rec.flag || !rec.flag.key) return null;
            const m = this._activate(ext);
            if (!m || typeof m.toggleFlag !== 'function') return null;
            const on = m.toggleFlag(rec.flag.section, String(rec.flag.key));
            this._emitLocal();
            return on;
        }

        /**
         * Flag (on = true) or unflag many records with one save. Only the
         * investigator calls this (a button naming the count). Returns how
         * many flags changed.
         */
        setFlags(ext, recs, on) {
            const imp = this._impFor(ext);
            const m = this._activate(ext);
            if (!imp || !m || typeof m.saveData !== 'function') return 0;
            if (!imp.flagged || typeof imp.flagged !== 'object') imp.flagged = {};
            const bySec = new Map();
            for (const rec of (recs || [])) {
                if (!rec || !rec.flag || rec.flag.key == null || rec.flag.key === '') continue;
                if (!bySec.has(rec.flag.section)) bySec.set(rec.flag.section, []);
                bySec.get(rec.flag.section).push(String(rec.flag.key));
            }
            let n = 0;
            for (const [sec, keys] of bySec) {
                const arr = Array.isArray(imp.flagged[sec]) ? imp.flagged[sec] : (imp.flagged[sec] = []);
                const have = new Set(arr.map(String));
                if (m._flagSets) m._flagSets.delete(arr);
                if (on) {
                    for (const k of keys) if (!have.has(k)) { arr.push(k); have.add(k); n++; }
                } else {
                    const drop = new Set(keys.filter(k => have.has(k)));
                    if (drop.size) { n += drop.size; imp.flagged[sec] = arr.filter(k => !drop.has(String(k))); }
                }
            }
            if (n) { m.saveData(); this._emitLocal(); }
            return n;
        }

        /** The phone's own time zone where the extraction records one: { zone, source } or null. */
        async deviceTimeZone(ext) {
            if (!ext || ext.engine !== 'cellebrite') return null;
            const cbm = this.cb();
            let src = null;
            try { src = cbm ? await cbm.loadSurface(ext.engineImportId, 'device') : null; } catch (_) { src = null; }
            const z = src && src.device ? String(src.device.timeZone || '').trim() : '';
            if (!z) return null;
            try { new Intl.DateTimeFormat('en-US', { timeZone: z }); } catch (_) { return null; }
            return { zone: z, source: 'Time zone setting recorded in the extraction' };
        }

        flagCount(ext) {
            const imp = this._impFor(ext);
            if (!imp || !imp.flagged) return 0;
            let n = 0;
            for (const k of Object.keys(imp.flagged)) n += Array.isArray(imp.flagged[k]) ? imp.flagged[k].length : 0;
            return n;
        }
        totalFlags() { return this.extractions().reduce((n, e) => n + this.flagCount(e), 0); }

        /** Kind for an engine flag section, or null (shown in the classic view only). */
        kindForSection(ext, section) {
            const ad = A();
            const field = ext.engine === 'cellebrite' ? 'cbFlag' : 'dpFlag';
            return ad.KIND_ORDER.find(k => ad.KINDS[k][field] === section) || null;
        }

        /**
         * Everything flagged on one extraction, resolved to records where the
         * record is still there. Flags whose record is gone are kept and
         * returned as orphans; sections this tab does not list are counted.
         */
        async flaggedFor(ext) {
            const imp = this._impFor(ext);
            const out = { found: [], orphans: [], otherSections: [] };
            if (!imp || !imp.flagged) return out;
            for (const section of Object.keys(imp.flagged)) {
                const keys = (imp.flagged[section] || []).map(String);
                if (!keys.length) continue;
                const kind = this.kindForSection(ext, section);
                if (!kind) { out.otherSections.push({ section, count: keys.length }); continue; }
                const res = await this.loadRecords(ext, kind);
                const byKey = new Map();
                for (const r of res.records) if (r.flag && r.flag.section === section) byKey.set(String(r.flag.key), r);
                for (const k of keys) {
                    const r = byKey.get(k);
                    if (r) out.found.push(r);
                    else out.orphans.push({ kind, section, key: k, why: res.state === 'error' ? (res.error || 'could not read the list') : 'record not found in this import' });
                }
            }
            return out;
        }

        async pushFlagged(ext, extra) {
            const m = this._activate(ext);
            if (!m || typeof m.pushFlagsToEvidence !== 'function') return { success: false, error: 'Not available' };
            if (!this.flagCount(ext)) return { success: false, error: 'Nothing is flagged on this extraction.' };
            const r = await m.pushFlagsToEvidence(extra && extra.translation ? { translation: extra.translation } : undefined);
            this._emitLocal();
            return r || { success: true };
        }

        // ─── investigator notes (separate layer, survives re-import) ────

        _notesKey() { return `mobileParserNotes_${this.caseId}`; }
        _readNotes() {
            try {
                const v = JSON.parse(localStorage.getItem(this._notesKey()) || 'null');
                if (v && typeof v === 'object' && v.notes && typeof v.notes === 'object') return v;
            } catch (_) {}
            return { version: 1, notes: {} };
        }
        _writeNotes(v) {
            try { localStorage.setItem(this._notesKey(), JSON.stringify(v)); return true; }
            catch (e) {
                console.error('[MobileParser] notes save failed:', e);
                if (typeof root.viperToast === 'function') root.viperToast('Could not save the note: ' + e.message, 'error');
                return false;
            }
        }
        getNote(ext, rec) {
            if (!ext || !rec) return null;
            const all = this._readNotes().notes[ext.noteKey];
            return (all && all[rec.recordId]) || null;
        }
        setNote(ext, rec, text) {
            if (!ext || !rec) return false;
            const v = this._readNotes();
            const t = String(text == null ? '' : text).trim();
            const bucket = v.notes[ext.noteKey] || (v.notes[ext.noteKey] = {});
            if (!t) delete bucket[rec.recordId];
            else {
                const ad = A();
                const cols = ad.COLUMNS[rec.kind] || [];
                bucket[rec.recordId] = {
                    text: t, updatedAt: new Date().toISOString(), kind: rec.kind,
                    summary: cols.map(c => String((rec.cells && rec.cells[c[0]]) || '')).filter(Boolean).join(' · ').slice(0, 300),
                    extractionLabel: ext.label, vendor: ext.vendor,
                    provenance: { chip: rec.provenance.chip, locator: rec.provenance.locator, sourcePath: rec.provenance.sourcePath },
                };
            }
            if (!Object.keys(bucket).length) delete v.notes[ext.noteKey];
            const ok = this._writeNotes(v);
            this._emitLocal();
            return ok;
        }
        /** [{noteKey, recordId, ext|null, ...note}] — ext null = extraction not loaded (orphaned). */
        allNotes() {
            const v = this._readNotes();
            const exts = this.extractions();
            const out = [];
            for (const nk of Object.keys(v.notes)) {
                const ext = exts.find(e => e.noteKey === nk) || null;
                for (const rid of Object.keys(v.notes[nk] || {})) out.push(Object.assign({ noteKey: nk, recordId: rid, ext }, v.notes[nk][rid]));
            }
            out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
            return out;
        }
        noteCount() { return this.allNotes().length; }

        // ─── contact annotations (Connections: pin, tag, comment, flag) ─
        // Investigator layer, apart from the evidence; keyed by the extraction's
        // noteKey + identifier key, so it survives a re-import.

        _annKey() { return `mobileParserContacts_${this.caseId}`; }
        _readAnn() {
            try {
                const v = JSON.parse(localStorage.getItem(this._annKey()) || 'null');
                if (v && typeof v === 'object' && v.ann && typeof v.ann === 'object') return v;
            } catch (_) {}
            return { version: 1, ann: {} };
        }
        contactAnns(ext) {
            if (!ext) return {};
            return Object.assign({}, this._readAnn().ann[ext.noteKey] || {});
        }
        contactAnn(ext, key) { return (ext && key && this.contactAnns(ext)[key]) || null; }
        /** patch: { pinned?, flagged?, tag?, comment? } plus label (kept so the entry reads on its own). */
        setContactAnn(ext, key, patch, label) {
            if (!ext || !key) return false;
            const v = this._readAnn();
            const bucket = v.ann[ext.noteKey] || (v.ann[ext.noteKey] = {});
            const cur = Object.assign({ pinned: false, flagged: false, tag: '', comment: '' }, bucket[key] || {});
            const p = patch || {};
            if ('pinned' in p) cur.pinned = !!p.pinned;
            if ('flagged' in p) { cur.flagged = !!p.flagged; cur.flaggedAt = cur.flagged ? new Date().toISOString() : ''; }
            if ('tag' in p) cur.tag = String(p.tag == null ? '' : p.tag).trim().slice(0, 80);
            if ('comment' in p) cur.comment = String(p.comment == null ? '' : p.comment).trim().slice(0, 2000);
            if (label) cur.label = String(label).slice(0, 200);
            cur.extractionLabel = ext.label;
            cur.updatedAt = new Date().toISOString();
            if (!cur.pinned && !cur.flagged && !cur.tag && !cur.comment) delete bucket[key];
            else bucket[key] = cur;
            if (!Object.keys(bucket).length) delete v.ann[ext.noteKey];
            let ok = true;
            try { localStorage.setItem(this._annKey(), JSON.stringify(v)); }
            catch (e) {
                ok = false;
                console.error('[MobileParser] contact annotation save failed:', e);
                if (typeof root.viperToast === 'function') root.viperToast('Could not save: ' + e.message, 'error');
            }
            this._emitLocal();
            return ok;
        }
        /** [{ ext, key, ...annotation }] for contacts the investigator flagged, on every loaded extraction. */
        flaggedContacts() {
            const v = this._readAnn();
            const out = [];
            for (const ext of this.extractions()) {
                const b = v.ann[ext.noteKey] || {};
                for (const k of Object.keys(b)) if (b[k] && b[k].flagged) out.push(Object.assign({ ext, key: k }, b[k]));
            }
            return out;
        }

        _emitLocal() { for (const fn of this._listeners) { try { fn('local'); } catch (e) { console.error(e); } } }

        // ─── media (shown only when the investigator asks) ──────────────

        async mediaPreview(ext, rec) {
            const md = rec && rec.media;
            if (!md) return { note: 'No preview for this record.' };
            if (!md.isImage) return { note: 'Only pictures are previewed here. Use the classic view to play or save this file.' };
            if (md.engine === 'cellebrite') {
                const it = rec.src || {};
                if (/heic|heif/i.test(String(it.mime || '') + ' ' + String(it.filename || ''))) {
                    return { note: 'HEIC picture. VIPER cannot show this format; open it in the classic view to save the original.' };
                }
                if ((Number(it.size) || 0) > 8 * 1024 * 1024) return { note: 'Too large for an inline preview. Open it in the classic view.' };
                const api = root.electronAPI;
                if (!api || !api.cellebriteMediaRead) return { note: 'Previews need the desktop app.' };
                const r = await api.cellebriteMediaRead({ caseNumber: this.caseNumber, importId: ext.engineImportId, mediaId: md.mediaId });
                if (!r || !r.success || !r.buffer) return { note: 'Could not read the picture: ' + ((r && r.error) || 'unknown error') };
                const bin = atob(r.buffer);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                return { url: URL.createObjectURL(new Blob([bytes], { type: r.mime || it.mime || 'image/jpeg' })), revoke: true };
            }
            const dpm = this._activate(ext);
            if (!dpm || !md.relPath) return { note: 'DataPilot did not record a picture file for this record.' };
            const url = await dpm.readMedia(md.relPath);
            return url ? { url } : { note: 'Could not read the picture from the DataPilot folder.' };
        }

        // ─── gallery: thumbnails, EXIF, the large viewer ────────────────

        _galCache(name) {
            this._gc = this._gc || {};
            return this._gc[name] || (this._gc[name] = new Map());
        }
        _galRemember(map, key, val, cap) {
            map.set(key, val);
            while (map.size > cap) map.delete(map.keys().next().value);
            return val;
        }

        /**
         * Icon for an Installed apps row: { url, note } or { none } (reason, never invented). Cached.
         * appIconNow() returns the value once it has been read (sync), else undefined.
         */
        appIcon(ext, rec) {
            const key = ext.id + '|' + rec.recordId;
            const map = this._galCache('icon');
            if (map.has(key)) return map.get(key);
            const done = this._galCache('iconDone');
            const p = this._iconFor(ext, rec)
                .catch(e => ({ none: 'Could not read the icon: ' + ((e && e.message) || e), retry: true }))
                .then(v => { if (v && v.retry) map.delete(key); else this._galRemember(done, key, v, 3000); return v; });
            return this._galRemember(map, key, p, 3000);
        }
        appIconNow(ext, rec) {
            const done = this._galCache('iconDone');
            return done.get(ext.id + '|' + rec.recordId);
        }

        async _iconFor(ext, rec) {
            const it = rec.src || {};
            if (ext.engine === 'cellebrite') {
                const cbm = this.cb();
                if (!cbm) return { none: 'not available' };
                const data = await cbm.loadSurface(ext.engineImportId, 'appicons');
                if (data == null) {
                    const le = cbm._lastLoadError;
                    if (le && le.locked) return { none: 'Field Security is locked.', retry: true };
                    if (le && le.error) return { none: 'Could not read the icons: ' + le.error, retry: true };
                    return { none: 'Icons were not read for this import (it was imported before VIPER read app icons; import it again to read them)' };
                }
                const id = String(it.packageName || it.bundleId || (rec.cells && rec.cells.pkg) || '');
                const ic = data.icons && Object.prototype.hasOwnProperty.call(data.icons, id) ? data.icons[id] : null;
                return ic && ic.dataUri ? { url: ic.dataUri, note: ic.note || '' } : { none: 'No icon for this app in the extraction' };
            }
            const rel = String(it.iconPath || '').trim();
            if (!rel) return { none: 'DataPilot did not record an icon for this app' };
            const dpm = this._activate(ext);
            const url = dpm ? await dpm.readMedia(rel) : null;
            return url ? { url, note: 'DataPilot icon file ' + rel } : { none: 'The DataPilot icon file could not be read (' + rel + ')' };
        }

        /** A small picture for a gallery tile: { url } or { note, icon }. Cached. */
        mediaThumb(ext, rec) {
            const key = ext.id + '|' + rec.recordId;
            const map = this._galCache('thumb');
            if (map.has(key)) { const v = map.get(key); map.delete(key); map.set(key, v); return v; }
            const p = this._thumbFor(ext, rec).catch(e => ({ note: 'Could not read: ' + ((e && e.message) || e), retry: true }));
            p.then(v => { if (v && v.retry && map.get(key) === p) map.delete(key); });
            return this._galRemember(map, key, p, 600);
        }

        async _thumbFor(ext, rec) {
            const md = rec.media || {};
            const g = rec.gallery || {};
            const it = rec.src || {};
            const name = String(it.filename || it.fileName || (rec.cells && rec.cells.name) || '');
            if (g.type === 'video') return this._videoStill(ext, rec);
            if (g.type === 'audio') return { icon: 'audio', note: 'Audio file' };
            if (g.type !== 'photo') return { icon: 'file', note: 'Not a picture' };
            if (/heic|heif/i.test(String(it.mime || '') + ' ' + name)) return { icon: 'photo', note: 'HEIC picture. VIPER cannot draw this format; its EXIF can still be read.' };
            if (md.engine === 'cellebrite') {
                const api = root.electronAPI;
                const q = { caseNumber: this.caseNumber, importId: ext.engineImportId, mediaId: md.mediaId };
                if (api && api.cellebriteMediaThumb) {
                    const r = await api.cellebriteMediaThumb(q);
                    if (r && r.success && r.dataUri) return { url: r.dataUri };
                    if (r && r.locked) return { icon: 'photo', note: 'Field Security is locked.', retry: true };
                    return { icon: 'photo', note: (r && r.error) || 'No preview.' };
                }
                if (!api || !api.cellebriteMediaRead) return { icon: 'photo', note: 'Previews need the desktop app.' };
                if ((Number(it.size) || 0) > 8 * 1024 * 1024) return { icon: 'photo', note: 'Too large for a quick preview. Open it to view.' };
                const r = await api.cellebriteMediaRead(q);
                if (!r || !r.success || !r.buffer) return { icon: 'photo', note: (r && r.error) || 'No preview.' };
                return { url: await this._shrink(`data:${r.mime || it.mime || 'image/jpeg'};base64,${r.buffer}`) };
            }
            const dpm = this._activate(ext);
            const rel = md.thumbPath || md.relPath;
            if (!dpm || !rel) return { icon: 'photo', note: 'DataPilot did not record a picture file for this record.' };
            const url = await dpm.readMedia(rel);
            return url ? { url: await this._shrink(url) } : { icon: 'photo', note: 'Could not read the picture from the DataPilot folder.' };
        }

        /** Downscale a data URI to a ≤360 px JPEG so the gallery holds small images only. */
        _shrink(dataUri, max) {
            const M = max || 360;
            if (typeof document === 'undefined' || typeof Image === 'undefined') return Promise.resolve(dataUri);
            return new Promise((resolve) => {
                const img = new Image();
                img.onload = () => {
                    try {
                        const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
                        const s = Math.min(1, M / Math.max(w, h));
                        if (s >= 1 && dataUri.length < 200000) return resolve(dataUri);
                        const c = document.createElement('canvas');
                        c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
                        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                        resolve(c.toDataURL('image/jpeg', 0.82));
                    } catch (_) { resolve(dataUri); }
                };
                img.onerror = () => resolve(null);
                img.src = dataUri;
            });
        }

        /**
         * A still for a video tile: one frame drawn from the file (about 1 s in), as a
         * ≤360 px JPEG. Videos are read one at a time; large files and formats this
         * computer cannot play keep the video icon with the reason.
         */
        _videoStill(ext, rec) {
            const it = rec.src || {};
            const md = rec.media || {};
            const icon = (note) => ({ icon: 'video', note });
            if (typeof document === 'undefined' || typeof URL === 'undefined') return Promise.resolve(icon('Video. Open it to play.'));
            if (md.engine === 'cellebrite' && (Number(it.size) || 0) > 32 * 1048576) return Promise.resolve(icon('Large video: no still is drawn for the tile. Open it to play.'));
            const run = async () => {
                let r;
                try { r = await this.mediaView(ext, rec); } catch (e) { r = { note: 'Could not read: ' + ((e && e.message) || e) }; }
                if (!r || !r.url) return icon((r && r.note) || 'Video. Open it to play.');
                const still = await this._frameOf(r.url);
                if (r.revoke) { try { URL.revokeObjectURL(r.url); } catch (_) {} }
                return still ? { url: still, still: true } : icon('Video. VIPER could not draw a still from it (this computer may not play its format). Open it to try playing it.');
            };
            const p = (this._vsChain || Promise.resolve()).then(run, run);
            this._vsChain = p.catch(() => {});
            return p;
        }

        _frameOf(url) {
            return new Promise((resolve) => {
                const v = document.createElement('video');
                let done = false;
                const fin = (val) => {
                    if (done) return;
                    done = true;
                    clearTimeout(to);
                    try { v.removeAttribute('src'); v.load(); } catch (_) {}
                    resolve(val);
                };
                const to = setTimeout(() => fin(null), 10000);
                const draw = () => {
                    try {
                        const w = v.videoWidth, h = v.videoHeight;
                        if (!w || !h) return fin(null);
                        const s = Math.min(1, 360 / Math.max(w, h));
                        const c = document.createElement('canvas');
                        c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
                        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
                        fin(c.toDataURL('image/jpeg', 0.8));
                    } catch (_) { fin(null); }
                };
                v.muted = true;
                v.preload = 'auto';
                v.onloadeddata = () => {
                    const d = v.duration;
                    const at = isFinite(d) && d > 0 ? Math.min(1, d / 10) : 0;
                    if (at < 0.05) return draw();
                    v.onseeked = draw;
                    try { v.currentTime = at; } catch (_) { draw(); }
                };
                v.onerror = () => fin(null);
                v.src = url;
            });
        }

        /**
         * EXIF for one media record, in the adapters' shape. Cellebrite/GrayKey:
         * read from the file inside the dump (main process). DataPilot: its own
         * EXIF listing. Locked / errors are not cached.
         */
        async mediaExif(ext, rec) {
            const ad = A();
            const md = (rec && rec.media) || {};
            if (md.engine === 'datapilot') return ad.exifFromDataPilot(rec.gallery && rec.gallery.exifDp);
            const api = root.electronAPI;
            if (!api || !api.cellebriteMediaExif) {
                return { state: 'unavailable', summary: [], groups: [],
                         reason: 'EXIF tags are read by a part of VIPER that starts with the app. Restart VIPER to read them from the file.' };
            }
            const key = ext.id + '|' + rec.recordId;
            const map = this._galCache('exif');
            if (map.has(key)) return map.get(key);
            const res = await api.cellebriteMediaExif({ caseNumber: this.caseNumber, importId: ext.engineImportId, mediaId: md.mediaId });
            const out = ad.exifFromFile(res);
            if (out.state !== 'locked' && out.state !== 'error') this._galRemember(map, key, out, 300);
            return out;
        }

        /**
         * Full-size picture or a playable video for the large viewer:
         * { url, kind: 'image'|'video', revoke } or { note }. Read-only.
         */
        async mediaView(ext, rec) {
            const md = (rec && rec.media) || {};
            const g = (rec && rec.gallery) || {};
            const it = (rec && rec.src) || {};
            const name = String(it.filename || it.fileName || '');
            const MB = (n) => (n / 1048576).toFixed(1) + ' MB';
            if (g.type !== 'photo' && g.type !== 'video') return { note: 'VIPER shows pictures and plays videos here. Use the classic view to save this file.' };
            if (g.type === 'photo' && /heic|heif/i.test(String(it.mime || '') + ' ' + name)) return { note: 'HEIC picture. VIPER cannot draw this format. Its EXIF is listed on the right.' };
            if (md.engine === 'cellebrite') {
                const api = root.electronAPI;
                if (!api || !api.cellebriteMediaRead) return { note: 'Viewing needs the desktop app.' };
                const cap = g.type === 'video' ? 64 * 1048576 : 40 * 1048576;
                const size = Number(it.size) || 0;
                if (size > cap) return { note: `Too large to open here (${MB(size)}). Use the classic view to save an exact copy.` };
                const r = await api.cellebriteMediaRead({ caseNumber: this.caseNumber, importId: ext.engineImportId, mediaId: md.mediaId });
                if (!r || !r.success || !r.buffer) return { note: 'Could not read the file: ' + ((r && r.error) || 'unknown error') };
                const bin = atob(r.buffer);
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                const type = r.mime || it.mime || (g.type === 'video' ? 'video/mp4' : 'image/jpeg');
                return { url: URL.createObjectURL(new Blob([bytes], { type })), kind: g.type === 'video' ? 'video' : 'image', revoke: true };
            }
            const dpm = this._activate(ext);
            if (!dpm) return { note: 'DataPilot is not loaded.' };
            if (g.type === 'video') {
                const rel = md.filePath;
                const url = rel && typeof dpm.getMediaUrl === 'function' ? await dpm.getMediaUrl(rel) : null;
                return url ? { url, kind: 'video' } : { note: 'DataPilot did not record a playable file for this video.' };
            }
            const rel = md.filePath || md.relPath;
            const url = rel ? await dpm.readMedia(rel) : null;
            return url ? { url, kind: 'image' } : { note: 'Could not read the picture from the DataPilot folder.' };
        }

        // ─── the engine's own Source Validation button ──────────────────

        sourceButtonHtml(ext, rec) {
            const m = this._activate(ext);
            if (!m || !m.ui || typeof m.ui._srcBtn !== 'function' || !rec || !rec.src) return '';
            try { return m.ui._srcBtn(rec.flag.section, rec.src) || ''; } catch (_) { return ''; }
        }

        // ─── adding extractions ─────────────────────────────────────────

        _ensure(moduleId) {
            try { if (typeof this.opts.ensureModule === 'function') this.opts.ensureModule(moduleId); } catch (_) {}
        }

        async addPhoneFile() {
            const cbm = this.cb();
            if (!cbm || !cbm.ui) return { success: false, error: 'The phone-extraction importer is still starting.' };
            this._ensure('cellebrite');
            return cbm.ui.onImportClick();
        }

        async addDataPilotFolder() {
            const dpm = this.dp();
            if (!dpm) return { success: false, error: 'The DataPilot importer is still starting.' };
            this._ensure('datapilot');
            return dpm.pickFolder();
        }

        /** Phone files on the Evidence tab and DataPilot folders found for the case, not yet loaded. */
        async evidenceCandidates() {
            const out = [];
            const cbm = this.cb();
            if (cbm && cbm.ui && typeof cbm.evidenceCandidates === 'function') {
                let cands = [];
                try { cands = (cbm.evidenceCandidates() || []).slice(0, 20); } catch (_) { cands = []; }
                const pairs = [];
                for (const c of cands) {
                    let r = null;
                    try { r = await cbm.ui._inspectCandidate(c); } catch (e) { r = { success: false, error: e.message }; }
                    pairs.push({ c, r });
                }
                let rows = [];
                try { rows = cbm.ui._evidenceFoundRows(pairs); } catch (_) { rows = []; }
                for (const row of rows) {
                    const r = row.r || {};
                    const det = r.detection || {};
                    const gk = r.sourceTool === 'graykey';
                    out.push({
                        engine: 'cellebrite', path: row.c.path, evidenceId: row.c.evidenceId, tag: row.c.tag || '',
                        name: String(row.c.path).split(/[\\/]/).pop(), ok: !!row.ok,
                        vendor: gk ? 'graykey' : 'cellebrite',
                        detail: row.ok ? (gk ? `GrayKey · ${det.platform === 'ios' ? 'iOS' : 'Android'}` : 'Cellebrite') : (r.missing ? 'The file is not where it was added from.' : (r.noIpc ? 'Restart VIPER to import from the Evidence tab.' : ('Could not read it: ' + (r.error || 'unknown error')))),
                    });
                }
            }
            const dpm = this.dp();
            if (dpm) {
                const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
                const have = new Set(((dpm.data && dpm.data.imports) || []).map(i => norm(i.folderPath)));
                for (const f of (dpm.scannedFolders || [])) {
                    if (!f || f.source === 'imported' || have.has(norm(f.path))) continue;
                    out.push({ engine: 'datapilot', vendor: 'datapilot', path: f.path, name: f.name || String(f.path).split(/[\\/]/).pop(),
                               ok: !f.missing, detail: f.missing ? 'The folder is not reachable (drive unplugged or moved).' : `DataPilot · ${String(f.format || 'csv').toUpperCase()}` });
                }
            }
            return out;
        }

        async importCandidate(c) {
            if (!c) return null;
            if (c.engine === 'cellebrite') {
                const cbm = this.cb();
                if (!cbm || !cbm.ui) return null;
                this._ensure('cellebrite');
                return cbm.ui.importFromEvidence(c.path, c.evidenceId);
            }
            const dpm = this.dp();
            if (!dpm) return null;
            this._ensure('datapilot');
            return dpm.importFolder(c.path, c.name);
        }
    }

    root.MobileParserModule = MobileParserModule;
    if (typeof module === 'object' && module && module.exports) module.exports = MobileParserModule;
}(typeof window !== 'undefined' ? window : globalThis));
