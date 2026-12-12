/**
 * Datapilot Module — Renderer (orchestrator class)
 *
 * Pattern: same as KikWarrantModule, GoogleWarrantModule.
 * Storage key: `datapilot_${caseId}`  →  { imports: [ DatapilotImport, ... ] }
 *
 * Each DatapilotImport contains the full parsed CSV data plus metadata:
 *   { id, fileName, folderPath, importedAt, deviceInfo, summary, contacts,
 *     messages, calls, calendar, apps, media, files, deleted, appDataIndex,
 *     photoExifByHash, stats, flagged: { contacts:[], messages:[], media:[], ... } }
 */

class DatapilotModule {
    constructor(caseId, caseNumber, caseName) {
        this.caseId = String(caseId);
        this.caseNumber = String(caseNumber);
        this.caseName = caseName || caseNumber;
        this.containerId = null;
        this.data = { imports: [] };
        this.activeImportId = null;
        this.activeTab = 'overview';
        this.ui = null;
        this.coach = null;
    }

    async init(containerId) {
        this.containerId = containerId;
        await this.loadData();

        // Lazy-construct UI + analytics
        if (typeof DatapilotUI === 'function') {
            this.ui = new DatapilotUI(this);
        }
        if (typeof DatapilotCoach === 'function') {
            this.coach = new DatapilotCoach(this);
        }

        this.render();

        // Auto-scan if we have no imports yet
        if (!this.data.imports || this.data.imports.length === 0) {
            this.autoScan().catch(err => console.warn('Auto-scan failed:', err));
        }
    }

    loadData() {
        // Legacy note: DataPilot data used to live entirely in
        // localStorage[`datapilot_${caseId}`].  A full extraction blows past
        // the browser's ~5 MB quota, so the full payload now lives on disk
        // (userData/datapilot-store/…) via IPC, and only a small metadata
        // index is kept in localStorage for synchronous readers (badge
        // counts, forensic-link pickers).  This method is async: init() and
        // any caller that needs the loaded data must await it.
        return this._loadDataAsync();
    }

    async _loadDataAsync() {
        let raw = null;

        // 1) Preferred source: on-disk store (Electron).
        try {
            if (window.electronAPI && window.electronAPI.datapilotLoadData) {
                const res = await window.electronAPI.datapilotLoadData({ caseId: this.caseId });
                if (res && res.success && res.data) raw = res.data;
            }
        } catch (e) {
            console.warn('Datapilot disk load failed, will try legacy localStorage:', e);
        }

        // 2) Migration: older builds stored the FULL blob in localStorage.
        //    If disk had nothing, adopt the legacy blob, persist it to disk,
        //    then shrink the localStorage entry down to the slim index.
        if (raw == null) {
            let legacy = null;
            try { legacy = localStorage.getItem(`datapilot_${this.caseId}`); } catch (_) {}
            if (legacy) {
                raw = legacy;
                try {
                    const parsedLegacy = JSON.parse(legacy);
                    if (parsedLegacy && typeof parsedLegacy === 'object') {
                        // Only migrate if it actually carries full data (heavy arrays),
                        // otherwise it's already just a slim index — leave it be.
                        const imps = Array.isArray(parsedLegacy.imports) ? parsedLegacy.imports : [];
                        const hasFull = imps.some(i => i && (Array.isArray(i.messages) || Array.isArray(i.contacts) || Array.isArray(i.media)));
                        if (hasFull && window.electronAPI && window.electronAPI.datapilotSaveData) {
                            await window.electronAPI.datapilotSaveData({ caseId: this.caseId, json: legacy });
                            // Replace the oversized entry with the slim index.
                            try { this._writeSlimIndex(parsedLegacy.imports || []); } catch (_) {}
                        }
                    }
                } catch (_) { /* fall through to parse below */ }
            }
        }

        try {
            if (raw) {
                const parsed = JSON.parse(raw);
                this.data = parsed && typeof parsed === 'object' ? parsed : { imports: [] };
                if (!Array.isArray(this.data.imports)) this.data.imports = [];
            } else {
                this.data = { imports: [] };
            }
        } catch (e) {
            console.error('Datapilot loadData parse error:', e);
            this.data = { imports: [] };
        }
        if (!this.activeImportId && this.data.imports.length) {
            this.activeImportId = this.data.imports[0].id;
        }
        this._repairStoredImports();
    }

    /**
     * Imports stored by builds before 5.4.2 read DataPilot's device-local
     * message/call times as UTC (shown hours off) and put the IMEI in Phone
     * Number. Correct them once, in place, and save. Resolved at call time —
     * never at load — so script order cannot silently disable it.
     */
    _repairStoredImports() {
        const T = (typeof window !== 'undefined' && window.DatapilotTime) || (typeof globalThis !== 'undefined' && globalThis.DatapilotTime);
        if (!T || typeof T.repairImport !== 'function') {
            console.warn('DatapilotTime not loaded — stored DataPilot times not corrected');
            return;
        }
        let changed = false;
        for (const imp of this.data.imports) {
            try { if (T.repairImport(imp)) changed = true; } catch (e) { console.warn('DataPilot import repair failed:', e); }
        }
        if (changed) {
            Promise.resolve(this.saveData()).catch(e => console.warn('DataPilot repair save failed:', e));
        }
    }

    /**
     * Build a metadata-only projection of the imports for localStorage.
     * Excludes the heavy arrays (messages, contacts, media, calls, calendar,
     * apps, files, deleted, appDataIndex, photoExifByHash, flagged, chats) so
     * the localStorage entry stays a few KB.  Keeps the small fields that
     * synchronous readers elsewhere in the app rely on (import count, device
     * info, stats, labels).
     */
    _slimImport(imp) {
        if (!imp || typeof imp !== 'object') return imp;
        return {
            id: imp.id,
            fileName: imp.fileName,
            folderPath: imp.folderPath,
            format: imp.format,
            importedAt: imp.importedAt,
            lastRescanAt: imp.lastRescanAt,
            label: imp.label,
            deviceName: imp.deviceName,
            folderName: imp.folderName,
            deviceInfo: imp.deviceInfo,
            stats: imp.stats,
        };
    }

    _writeSlimIndex(imports) {
        const slim = { imports: (imports || []).map(i => this._slimImport(i)), _diskBacked: true };
        try {
            localStorage.setItem(`datapilot_${this.caseId}`, JSON.stringify(slim));
        } catch (e) {
            // Even the slim index shouldn't overflow, but never let it break a save.
            console.warn('Datapilot slim-index write failed:', e);
            try { localStorage.removeItem(`datapilot_${this.caseId}`); } catch (_) {}
        }
    }

    async saveData() {
        const json = JSON.stringify(this.data);

        // Primary: on-disk store (no size cap).
        if (window.electronAPI && window.electronAPI.datapilotSaveData) {
            try {
                const res = await window.electronAPI.datapilotSaveData({ caseId: this.caseId, json });
                if (res && res.success) {
                    // Keep a tiny back-compat index in localStorage for sync readers.
                    this._writeSlimIndex(this.data.imports);
                    return;
                }
                throw new Error((res && res.error) || 'disk save failed');
            } catch (e) {
                console.error('Datapilot disk save error:', e);
                if (typeof showToast === 'function') {
                    showToast('Failed to save Datapilot data to disk: ' + e.message, 'error');
                }
                return;
            }
        }

        // Fallback (non-Electron / API missing): localStorage. May hit quota.
        try {
            localStorage.setItem(`datapilot_${this.caseId}`, json);
        } catch (e) {
            console.error('Datapilot saveData error:', e);
            if (typeof showToast === 'function') {
                showToast('Failed to save Datapilot data: ' + e.message, 'error');
            }
        }
    }

    getActiveImport() {
        if (!this.activeImportId) return null;
        return this.data.imports.find(i => i.id === this.activeImportId) || null;
    }

    setActiveImport(id) {
        this.activeImportId = id;
        this.activeTab = 'overview';
        this.render();
    }

    setActiveTab(tab) {
        this.activeTab = tab;
        this.render();
    }

    // ─── Scan / Pick / Import ───────────────────────────────────────────

    /**
     * Find Datapilot extractions across THREE sources, merged + deduped:
     *   1. On-disk scan of the case folder (cases/{caseNumber}/Evidence/...)
     *   2. Reference-only entries stored in `viperCaseEvidence` localStorage
     *      (these point at folders OUTSIDE the case dir — typically still on
     *      a USB drive or the analyst's working folder).
     *   3. Already-imported entries in this module's own `data.imports`
     *      (so the user can re-locate one if the renderer state was wiped).
     *
     * Each candidate is { name, path, parent, format, source }.
     * `source` is one of 'disk' | 'evidence' | 'imported' for badge labeling.
     * Paths that no longer exist (USB unplugged, folder moved) are tagged
     * `missing: true` so the UI can render a warning instead of letting the
     * user click an unimportable row.
     */
    async autoScan() {
        if (!window.electronAPI || !window.electronAPI.datapilotScan) return;
        const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        const seen = new Map(); // normPath -> candidate
        const addCandidate = (cand) => {
            if (!cand || !cand.path) return;
            const key = norm(cand.path);
            if (!seen.has(key)) { seen.set(key, cand); return; }
            // Prefer disk-source over others if same path appears twice
            const prev = seen.get(key);
            const rank = { disk: 3, evidence: 2, imported: 1 };
            if ((rank[cand.source] || 0) > (rank[prev.source] || 0)) seen.set(key, cand);
        };

        // 1) On-disk scan
        try {
            const res = await window.electronAPI.datapilotScan({ caseNumber: this.caseNumber });
            if (res && res.success && Array.isArray(res.folders)) {
                for (const f of res.folders) {
                    addCandidate({
                        name: f.name,
                        path: f.path,
                        parent: f.parent,
                        format: f.format || 'csv',
                        source: 'disk'
                    });
                }
            }
        } catch (e) { console.warn('autoScan disk:', e); }

        // 2) Evidence module references (works even if folder is on a USB drive)
        try {
            const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}');
            const list = Array.isArray(all[this.caseNumber]) ? all[this.caseNumber] : [];
            for (const ev of list) {
                if (ev && ev.type === 'datapilot' && ev.datapilot && ev.datapilot.folderPath) {
                    const dp = ev.datapilot;
                    const p = dp.folderPath;
                    addCandidate({
                        name: ev.tag || dp.folderName || (p.split(/[\\/]/).pop() || 'Datapilot'),
                        path: p,
                        parent: p.replace(/[\\/][^\\/]+$/, ''),
                        format: dp.format || 'csv',
                        source: 'evidence',
                        referenceOnly: !!dp.referenceOnly,
                        evidenceTag: ev.tag,
                        evidenceId: ev.id
                    });
                }
            }
        } catch (e) { console.warn('autoScan evidence:', e); }

        // 3) Existing imports (re-locate after data wipe)
        try {
            for (const imp of (this.data.imports || [])) {
                if (imp && imp.folderPath) {
                    addCandidate({
                        name: imp.fileName || (imp.folderPath.split(/[\\/]/).pop() || 'Datapilot'),
                        path: imp.folderPath,
                        parent: imp.folderPath.replace(/[\\/][^\\/]+$/, ''),
                        format: imp.format || 'csv',
                        source: 'imported'
                    });
                }
            }
        } catch (_) {}

        // Verify each path is currently reachable (USB may be unplugged).
        // Use the lightweight exists-check, not the full tree-walk.
        const candidates = Array.from(seen.values());
        if (window.electronAPI && window.electronAPI.datapilotFolderExists) {
            await Promise.all(candidates.map(async c => {
                try {
                    const r = await window.electronAPI.datapilotFolderExists({ folderPath: c.path });
                    if (!r || !r.success) return; // inconclusive — leave as not-missing
                    c.missing = !r.exists;
                    c.isDatapilot = !!r.isDatapilot;
                } catch (_) { /* leave missing flag alone */ }
            }));
        }

        if (candidates.length) {
            this._renderScanResult(candidates);
        }
    }

    async pickFolder() {
        if (!window.electronAPI || !window.electronAPI.datapilotPickFolder) {
            this._showError('Datapilot module requires the desktop app');
            return;
        }
        try {
            const res = await window.electronAPI.datapilotPickFolder();
            if (!res) return; // canceled
            if (!res.success) {
                this._showError(res.error || 'Could not select folder');
                return;
            }
            // Multiple Datapilot exports found below the picked folder — let the user choose.
            if (res.multipleFound && Array.isArray(res.candidates) && res.candidates.length) {
                const pick = await this._promptDatapilotCandidate(res.candidates);
                if (!pick) return; // canceled
                await this.importFolder(pick.path, pick.name);
                return;
            }
            await this.importFolder(res.path, res.name);
        } catch (e) {
            this._showError(e.message);
        }
    }

    /**
     * Show a small modal letting the user pick which Datapilot export to import
     * when the picker found multiple candidates beneath their selected folder.
     * Returns the chosen candidate ({path, name, format}) or null on cancel.
     */
    _promptDatapilotCandidate(candidates) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.className = 'modal active';
            overlay.style.cssText = 'display:flex;align-items:center;justify-content:center;z-index:9999;';
            const fmtBadge = (f) => {
                const cls = f === 'dpx' ? 'dp-badge-dpx' : 'dp-badge-csv';
                return `<span class="dp-badge ${cls}" style="font-size:10px;padding:2px 6px;border-radius:4px;background:${f==='dpx'?'rgba(0,229,255,0.15)':'rgba(160,160,160,0.15)'};color:${f==='dpx'?'#00e5ff':'#aaa'};margin-left:8px;text-transform:uppercase;font-weight:700;">${f}</span>`;
            };
            const rows = candidates.map((c, i) => `
                <div class="dp-cand-row" data-idx="${i}" style="padding:12px;border:1px solid rgba(255,255,255,0.08);border-radius:6px;margin-bottom:8px;cursor:pointer;background:rgba(255,255,255,0.02);">
                    <div style="font-weight:600;color:#fff;">${this._esc(c.name)}${fmtBadge(c.format)}</div>
                    <div style="font-size:11px;color:#888;margin-top:4px;font-family:monospace;word-break:break-all;">${this._esc(c.parent || '')}</div>
                </div>
            `).join('');
            overlay.innerHTML = `
                <div class="modal-content" style="max-width:640px;width:90%;background:#1B1C20;border:1px solid rgba(0,229,255,0.2);">
                    <div class="modal-header" style="padding:16px;border-bottom:1px solid rgba(255,255,255,0.08);">
                        <h3 style="margin:0;color:#00e5ff;">Multiple Datapilot Exports Found</h3>
                    </div>
                    <div class="modal-body" style="padding:16px;max-height:60vh;overflow-y:auto;">
                        <p style="color:#aaa;margin:0 0 12px 0;font-size:13px;">Select which export to import:</p>
                        ${rows}
                    </div>
                    <div class="modal-footer" style="padding:12px 16px;border-top:1px solid rgba(255,255,255,0.08);text-align:right;">
                        <button class="btn btn-secondary" data-action="cancel">Cancel</button>
                    </div>
                </div>
            `;
            document.body.appendChild(overlay);
            const cleanup = (val) => { try { overlay.remove(); } catch (_) {} resolve(val); };
            overlay.querySelectorAll('.dp-cand-row').forEach(el => {
                el.addEventListener('click', () => {
                    const idx = parseInt(el.dataset.idx, 10);
                    cleanup(candidates[idx]);
                });
            });
            overlay.querySelector('[data-action="cancel"]').addEventListener('click', () => cleanup(null));
            overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(null); });
        });
    }

    async importFolder(folderPath, displayName) {
        this._showProgress(`Parsing ${displayName || 'Datapilot folder'}…`);
        try {
            const res = await window.electronAPI.datapilotImport({ folderPath });
            if (!res || !res.success) {
                this._showError((res && res.error) || 'Import failed');
                return;
            }
            const data = res.data;
            const id = `dp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            const imp = {
                id,
                fileName: displayName || folderPath.split(/[\\/]/).pop(),
                folderPath,
                format: data.format || 'csv',
                timeFixVersion: data.timeFixVersion || 0,   // 0 → repairImport corrects it on next load
                importedAt: new Date().toISOString(),
                deviceInfo: data.deviceInfo,
                summary: data.summary,
                contacts: data.contacts,
                messages: data.messages,
                chats: data.chats || [],          // DPX-only — empty for CSV
                calls: data.calls,
                calendar: data.calendar,
                apps: data.apps,
                media: data.media,
                files: data.files,
                deleted: data.deleted,
                appDataIndex: data.appDataIndex,
                photoExifByHash: data.photoExifByHash,
                stats: data.stats,
                dpxPaths: data.dpxPaths || null,  // DPX-only
                sourceIntegrity: data.sourceIntegrity || null,   // fingerprint of the files VIPER read
                flagged: { contacts: [], messages: [], calls: [], calendar: [], apps: [], media: [], files: [] },
            };
            this.data.imports.push(imp);
            this.activeImportId = id;
            this.activeTab = 'overview';
            this.saveData();
            if (typeof showToast === 'function') {
                const fmtLabel = (data.format || 'csv').toUpperCase();
                showToast(`Imported Datapilot ${fmtLabel} — ${data.stats.contacts} contacts, ${data.stats.messages} messages, ${data.stats.photos + data.stats.videos} media`, 'success');
            }
            this.render();
        } catch (e) {
            this._showError(e.message);
        }
    }

    /**
     * Re-parse the same folder for the active import in-place.  Preserves
     * the import's id, flags, and any user state — only the parsed data
     * arrays are replaced.  Useful when the parser ships fixes (e.g. new
     * CSV sources) and the user doesn't want to lose their flags.
     */
    async rescanActiveImport() {
        const imp = this.getActiveImport();
        if (!imp) return;
        if (!imp.folderPath) {
            if (typeof showToast === 'function') showToast('No folder path stored on this import — re-import manually', 'error');
            return;
        }
        this._showProgress(`Re-scanning ${imp.fileName}…`);
        try {
            const res = await window.electronAPI.datapilotImport({ folderPath: imp.folderPath });
            if (!res || !res.success) {
                this._showError((res && res.error) || 'Re-scan failed');
                return;
            }
            const data = res.data;
            // Preserve id, fileName, importedAt, flags. Replace parsed arrays.
            imp.deviceInfo = data.deviceInfo;
            imp.timeFixVersion = data.timeFixVersion || 0;
            imp.summary = data.summary;
            imp.contacts = data.contacts;
            imp.messages = data.messages;
            if (Array.isArray(data.chats)) imp.chats = data.chats;
            imp.calls = data.calls;
            imp.calendar = data.calendar;
            imp.apps = data.apps;
            imp.media = data.media;
            imp.files = data.files;
            imp.deleted = data.deleted;
            imp.appDataIndex = data.appDataIndex;
            imp.photoExifByHash = data.photoExifByHash;
            imp.stats = data.stats;
            // The fingerprint stays the one taken at first import, so a folder
            // that has changed since still shows as changed. An import made
            // before fingerprints existed gets one now.
            if (!imp.sourceIntegrity && data.sourceIntegrity) imp.sourceIntegrity = data.sourceIntegrity;
            imp.lastRescanAt = new Date().toISOString();
            // Drop stale flag keys that no longer exist after re-parse
            if (imp.flagged) {
                const liveSha = new Set();
                for (const m of (imp.media || [])) {
                    if (m.sha256) liveSha.add(m.sha256);
                    if (m.sha3) liveSha.add(m.sha3);
                }
                if (Array.isArray(imp.flagged.media)) {
                    imp.flagged.media = imp.flagged.media.filter(k => liveSha.has(k) || /^[0-9]+$/.test(k));
                }
            }
            this.saveData();
            // Re-scan keeps the same id, so render()'s id-change cache buster
            // won't fire — invalidate UI caches manually so new media items
            // appear in Artifacts and Comms views.
            if (this.ui) {
                this.ui._allArtifactsCache = null;
                this.ui._contactIndexCache = null;
                if (this.ui._videoThumbCache) this.ui._videoThumbCache.clear();
            }
            if (typeof showToast === 'function') {
                showToast(`Re-scanned — ${data.stats.contacts} contacts, ${data.stats.messages} messages, ${data.stats.photos + data.stats.videos} media`, 'success');
            }
            this.render();
        } catch (e) {
            this._showError(e.message);
        }
    }

    async deleteImport(importId) {
        if (typeof viperConfirm === 'function') {
            const ok = await viperConfirm('Remove this Datapilot import from the case?', { danger: true, okText: 'Remove' });
            if (!ok) return;
        } else if (!confirm('Remove this Datapilot import?')) return;
        this.data.imports = this.data.imports.filter(i => i.id !== importId);
        if (this.activeImportId === importId) {
            this.activeImportId = this.data.imports.length ? this.data.imports[0].id : null;
        }
        this.saveData();
        this.render();
    }

    // ─── Flag-as-evidence ───────────────────────────────────────────────

    /**
     * Toggle a flag on a record within an import.
     * Section is the data array name (contacts|messages|media|...)
     * Key is a stable identifier (uid for messages, sha256 for media, no for contacts).
     */
    toggleFlag(section, key) {
        const imp = this.getActiveImport();
        if (!imp) return false;
        if (!imp.flagged) imp.flagged = {};
        if (!imp.flagged[section]) imp.flagged[section] = [];
        const idx = imp.flagged[section].indexOf(key);
        if (idx >= 0) {
            imp.flagged[section].splice(idx, 1);
        } else {
            imp.flagged[section].push(key);
        }
        if (this._flagSets) this._flagSets.delete(imp.flagged[section]);
        this.saveData();
        return idx < 0; // returns true if newly flagged
    }

    /**
     * Flag (on=true) or unflag many records at once — e.g. a whole
     * conversation. `bySection` is { messages: [uid…], calls: [no…], … }.
     * One save for the lot. Returns how many flags actually changed.
     */
    setFlags(bySection, on) {
        const imp = this.getActiveImport();
        if (!imp || !bySection || typeof bySection !== 'object') return 0;
        if (!imp.flagged) imp.flagged = {};
        let changed = 0;
        for (const section of Object.keys(bySection)) {
            const keys = Array.isArray(bySection[section]) ? bySection[section] : [];
            const arr = Array.isArray(imp.flagged[section]) ? imp.flagged[section] : [];
            if (this._flagSets) this._flagSets.delete(arr);
            if (on) {
                const have = new Set(arr);
                for (const raw of keys) {
                    const k = raw == null ? '' : String(raw);
                    if (!k || have.has(k)) continue;
                    have.add(k);
                    arr.push(k);
                    changed++;
                }
                imp.flagged[section] = arr;
            } else {
                const drop = new Set(keys.map(k => String(k)));
                const kept = arr.filter(k => !drop.has(String(k)));
                changed += arr.length - kept.length;
                imp.flagged[section] = kept;
            }
        }
        if (changed) this.saveData();
        return changed;
    }

    isFlagged(section, key) {
        const imp = this.getActiveImport();
        const arr = imp && imp.flagged && imp.flagged[section];
        if (!Array.isArray(arr)) return false;
        // A whole flagged conversation can be thousands of keys, checked once
        // per bubble — look up in a Set, not by scanning the array.
        if (!this._flagSets) this._flagSets = new WeakMap();
        let set = this._flagSets.get(arr);
        if (!set) { set = new Set(arr); this._flagSets.set(arr, set); }
        return set.has(key);
    }

    flagCount() {
        const imp = this.getActiveImport();
        if (!imp || !imp.flagged) return 0;
        let n = 0;
        for (const k of Object.keys(imp.flagged)) n += (imp.flagged[k] || []).length;
        return n;
    }

    // ── Source Validation (🔍 Source) ──────────────────────────────────────

    /**
     * The files a Datapilot export is read from, for an import made before
     * VIPER recorded which ones it fingerprinted. Missing names are skipped.
     */
    _defaultHashOnly(imp) {
        if (imp && imp.format === 'dpx') return ['dptData.db'];
        return [
            'Summary_CaseAndAcquisitionInformation.csv', 'Summary_AcquisitionSummary.csv', 'Summary_ActivityTrail.csv',
            'DeviceInfo.csv', 'Contacts.csv', 'Applications.csv', 'OtherImageFiles1.csv', 'CameraImageFile1.csv',
            'ThumbnailImageFiles1.csv', 'VideoFiles1.csv', 'AudioFiles1.csv', 'Files1.csv', 'DatabaseFiles1.csv',
            'TextFiles1.csv', 'CompressedFiles1.csv', 'DeletedData.csv', 'AppData.csv',
            'AppData/com.android.providers.telephony_Correspondence.csv',
            'DeletedData/calllog_db.csv', 'DeletedData/calendar_db.csv',
        ];
    }

    /** Where the original export is, and the fingerprint taken at import. */
    _sourceSpec(imp) {
        imp = imp || this.getActiveImport();
        if (!imp) return null;
        const si = imp.sourceIntegrity || null;
        const only = si && Array.isArray(si.hashOnly) && si.hashOnly.length ? si.hashOnly.slice() : this._defaultHashOnly(imp);
        return { source: { path: imp.sourcePath || imp.folderPath || '', hashOnly: only }, expected: si };
    }

    /**
     * What to look for in the original for one record: values[0] is the
     * record's own ID where Datapilot wrote one, the rest are details that
     * should sit beside it. Only values Datapilot stored as-is are used — a
     * value with quotes or line breaks is written escaped in a CSV and would
     * not be found letter for letter.
     */
    _citationFor(sectionId, rec) {
        if (!rec) return { values: [], memberHints: [] };
        const imp = this.getActiveImport();
        const dpx = !!(imp && imp.format === 'dpx');
        const db = ['dptData.db'];
        const plain = (v) => {
            const s = v == null ? '' : String(v).trim();
            return s && s.length <= 160 && !/["\u0000-\u001f]/.test(s) ? s : '';
        };
        // pairs = [[label, value], …]; labels travel with the values so a
        // record missing its ID is not shown with the wrong caption.
        const pack = (pairs, hints) => {
            const seen = new Set();
            const values = [], labels = [];
            for (const [label, v] of pairs) {
                const s = plain(v);
                if (s && !seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); values.push(s); labels.push(label); }
            }
            return { values, labels, memberHints: hints };
        };
        switch (sectionId) {
            case 'messages':
                return pack([['Message ID', String(rec.uid || '').replace(/^(wa_|wam_)/, '')], ['Message text', rec.text],
                    ['Timestamp', rec.timestamp], ['Number', rec.address]], dpx ? db : ['telephony_Correspondence']);
            case 'calls':
                if (dpx || rec.uid) {
                    return pack([['Call ID', String(rec.uid || '').replace(/^wacall_/, '')], ['Timestamp', rec.timestamp], ['Number', rec.number]], db);
                }
                return pack([['Call record', rec.deletedData]], ['calllog_db']);
            case 'media':
                return pack([['SHA-256', rec.sha256], ['File name', rec.fileName], ['SHA3', rec.sha3]],
                    dpx ? db : ['ImageFile', 'VideoFiles', 'AudioFiles']);
            case 'files':
                return pack([['SHA-256', rec.sha256], ['File name', rec.fileName], ['SHA3', rec.sha3]], dpx ? db : ['Files1']);
            case 'apps':
                return pack([['App ID', rec.appId], ['App name', rec.displayName], ['Version', rec.version]], dpx ? db : ['Applications.csv']);
            case 'deleted':
                return pack([['Deleted record', rec.label], ['Details', rec.info]], dpx ? db : ['DeletedData.csv']);
            default:
                return { values: [], labels: [], memberHints: [] };
        }
    }

    /** Point VIPER at the export after it has been moved. */
    relocateSource(importId, newPath) {
        const imp = (this.data.imports || []).find(i => i && i.id === importId);
        if (!imp || !newPath) return;
        imp.sourcePath = newPath;   // folderPath still identifies the import
        this.saveData();
    }

    /**
     * Push all flagged items into the case Evidence module as a self-contained
     * bundle. Writes original media + thumbnails + structured report.json +
     * DA-ready report.html into cases/<caseNumber>/Evidence/Datapilot/<bundleId>/
     * so the case can be exported to a DA without VIPER access.
     */
    async pushFlagsToEvidence(extra) {
        const imp = this.getActiveImport();
        if (!imp) return;
        const total = this.flagCount();
        if (total === 0) {
            if (typeof showToast === 'function') showToast('No items flagged yet', 'info');
            return;
        }
        if (!window.electronAPI || !window.electronAPI.datapilotExportFlagsBundle) {
            this._showError('Bundle export requires the desktop app');
            return;
        }
        try {
            this._showProgress(`Building flag bundle (${total} item${total === 1 ? '' : 's'})…`);

            // 1. Resolve flagged keys → full data objects (needed by IPC)
            const resolved = this._resolveFlagged(imp);

            // 2. Generate thumbnails for flagged media in renderer (canvas).
            //    Saves the main process from needing sharp/ffmpeg.
            const thumbsByKey = await this._generateThumbnailsForFlaggedMedia(resolved.media);

            // 3. Identify the next DP-NNN label
            const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}');
            const list = all[this.caseNumber] || [];
            const dpCount = list.filter(e => e && e.metadata && e.metadata.kind === 'datapilot').length + 1;
            const dpLabel = 'DP-' + String(dpCount).padStart(3, '0');
            const bundleId = `dp_${Date.now()}`;
            const generatedAt = new Date().toISOString();

            // 4. IPC: copy media, write thumbs, report.json + report.html
            this._showProgress(`Writing bundle to case folder…`);
            const res = await window.electronAPI.datapilotExportFlagsBundle({
                caseNumber: this.caseNumber,
                bundleId,
                dpLabel,
                folderPath:  imp.folderPath,
                fileName:    imp.fileName,
                deviceInfo:  imp.deviceInfo || {},
                summary:     imp.summary || {},
                resolved,
                thumbsByKey,
                generatedAt,
                // Mobile Parser: translations of flagged messages (absent = original only)
                ...(extra && extra.translation ? { translation: extra.translation } : {})
            });

            if (!res || !res.success) {
                this._showError('Failed to build bundle: ' + (res && res.error ? res.error : 'unknown'));
                return;
            }

            // 5. Build the Evidence record. Files include the report.html
            //    plus all copied media originals so they appear in DA Export.
            const reportHtmlEntry = {
                name: 'report.html',
                path: res.reportHtmlPath,
                size: 0,    // unknown — not critical
                type: 'text/html'
            };
            // Translated reports can also be made as a PDF (same HTML).
            const pdfEntries = res.reportPdfPath
                ? [{ name: 'report.pdf', path: res.reportPdfPath, size: 0, type: 'application/pdf' }] : [];
            if (res.pdfError && typeof showToast === 'function') {
                showToast('The PDF could not be made: ' + String(res.pdfError).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) + '. The HTML report was saved.', 'error');
            }
            const ev = {
                id: Date.now(),
                tag: `Datapilot Report — ${imp.fileName} (${dpLabel})`,
                type: 'digital',
                description: `${total} flagged item${total === 1 ? '' : 's'} from Datapilot import. ` +
                             `Bundle includes ${resolved.messages.length} message(s), ` +
                             `${resolved.calls.length} call(s), ` +
                             `${resolved.media.length} media file(s), ` +
                             `${resolved.contacts.length} contact(s).`,
                fileCount: (res.mediaFiles || []).length + 1 + pdfEntries.length,
                totalSize: res.totalSize || 0,
                files: [reportHtmlEntry, ...pdfEntries, ...(res.mediaFiles || [])],
                source: 'Datapilot Module',
                collectedDate: generatedAt.split('T')[0],
                createdAt: generatedAt,
                dateAdded: generatedAt,
                metadata: {
                    kind: 'datapilot',
                    bundleId,
                    bundlePath: res.bundlePath,
                    reportJsonPath: res.reportJsonPath,
                    reportHtmlPath: res.reportHtmlPath,
                    ...(res.reportPdfPath ? { reportPdfPath: res.reportPdfPath } : {}),
                    ...(res.translation ? { translation: res.translation } : {}),
                    dpLabel,
                    fileName: imp.fileName,
                    deviceInfo: imp.deviceInfo || {},
                    flagCount: total,
                    counts: {
                        messages: resolved.messages.length,
                        calls:    resolved.calls.length,
                        contacts: resolved.contacts.length,
                        media:    resolved.media.length
                    }
                }
            };
            list.push(ev);
            all[this.caseNumber] = list;
            localStorage.setItem('viperCaseEvidence', JSON.stringify(all));

            // Refresh in-memory caseEvidence + re-render Evidence tab if visible.
            try {
                if (typeof window !== 'undefined' && typeof window.refreshCaseEvidenceFromStorage === 'function') {
                    window.refreshCaseEvidenceFromStorage();
                }
            } catch (_) { /* non-fatal */ }

            if (typeof showToast === 'function') {
                showToast(`Pushed ${total} flagged item(s) to Evidence as ${dpLabel}`, 'success');
            }
        } catch (e) {
            this._showError('Failed to push to evidence: ' + e.message);
        }
    }

    /**
     * Resolve flag keys into full data objects ready to write to disk.
     * Returns { messages, calls, contacts, media } with all the fields the
     * report viewer/HTML need.
     */
    _resolveFlagged(imp) {
        const f = imp.flagged || {};
        const out = { messages: [], calls: [], contacts: [], media: [] };
        const contactByPhone = new Map();
        for (const c of (imp.contacts || [])) {
            for (const p of (c.phones || [])) {
                const key = String(p).replace(/[^\d+]/g, '').replace(/^\+/, '');
                const last10 = key.slice(-10);
                if (last10) contactByPhone.set(last10, c);
            }
        }
        const lookupContactName = (addr) => {
            if (!addr) return '';
            const last10 = String(addr).replace(/[^\d+]/g, '').replace(/^\+/, '').slice(-10);
            const c = contactByPhone.get(last10);
            return c ? c.name : '';
        };

        // One pass per section to index records by flag key. A flagged
        // conversation is thousands of keys against 100k+ messages — a
        // per-key .find() here froze the Evidence push.
        const indexBy = (list, keyOf) => {
            const map = new Map();
            for (const x of (list || [])) {
                if (!x) continue;
                const k = keyOf(x);
                if (k !== '' && k != null && !map.has(k)) map.set(k, x);
            }
            return map;
        };
        const msgByUid    = indexBy(imp.messages, x => x.uid);
        const callByNo    = indexBy(imp.calls,    x => String(x.no));
        const contactByNo = indexBy(imp.contacts, x => String(x.no));
        const mediaBySha  = indexBy(imp.media,    x => x.sha256 || '');
        const mediaByNo   = indexBy(imp.media,    x => String(x.no));

        // Messages
        for (const k of (f.messages || [])) {
            const m = msgByUid.get(k);
            if (!m) continue;
            out.messages.push({
                uid: m.uid,
                timestamp: m.timestamp,
                timestampIso: m.timestampIso,
                type: m.type,
                direction: m.direction,
                address: m.address,
                contactName: lookupContactName(m.address),
                text: m.text || ''
            });
        }
        // Sort messages by timestamp ascending (chronological reads better)
        out.messages.sort((a, b) => {
            const da = a.timestampIso ? new Date(a.timestampIso).getTime() : 0;
            const db = b.timestampIso ? new Date(b.timestampIso).getTime() : 0;
            return da - db;
        });

        // Calls
        for (const k of (f.calls || [])) {
            const c = callByNo.get(String(k));
            if (!c) continue;
            out.calls.push({
                no: c.no,
                direction: c.direction || '',
                address: c.address || c.number || '',
                contactName: lookupContactName(c.address || c.number || ''),
                timestamp: c.timestamp || '',
                timestampIso: c.timestampIso || '',
                duration: c.duration || '',
                summary: c.summary || c.deletedData || ''
            });
        }

        // Contacts
        for (const k of (f.contacts || [])) {
            const c = contactByNo.get(String(k));
            if (!c) continue;
            out.contacts.push({
                no: c.no,
                name: c.name || '',
                phones: c.phones || [],
                emails: c.emails || [],
                notes: c.notes || '',
                organizations: c.organizations || ''
            });
        }

        // Media — enrich with EXIF GPS + relative path needed by the IPC
        const exifIdx = imp.photoExifByHash || {};
        for (const k of (f.media || [])) {
            // Flag key is sha256 (preferred) or String(no)
            let m = k ? mediaBySha.get(k) : undefined;
            if (!m) m = mediaByNo.get(String(k));
            if (!m) continue;
            const exif = m.exifHash ? exifIdx[m.exifHash] : null;
            const gps = exif && exif.gps;
            out.media.push({
                sha:   (m.sha256 || m.sha3 || '').toLowerCase(),
                sha256: m.sha256 || '',
                sha3:  m.sha3 || '',
                no:    m.no,
                fileName:     m.fileName || '',
                relativePath: m.fileSystemPath || '',  // arg to datapilot-read-media
                previewPath:  m.previewPath || '',
                mediaType:    m.mediaType,
                lastModified: m.lastModified || '',
                sizeBytes:    m.sizeBytes || 0,
                lat: gps && typeof gps.lat === 'number' ? gps.lat : null,
                lng: gps && typeof gps.lng === 'number' ? gps.lng : null
            });
        }

        return out;
    }

    /**
     * Generate JPEG thumbnails (~360px wide) for a list of flagged media
     * items via canvas. Returns { [sha]: 'data:image/jpeg;base64,...' }.
     * Skips audio. Uses a small concurrency cap so a 100-flag bundle doesn't
     * stall the renderer.
     */
    async _generateThumbnailsForFlaggedMedia(mediaList) {
        const out = {};
        const ui = this.ui;
        const items = (mediaList || []).filter(m => m && m.relativePath && m.mediaType !== 'audio');
        if (!items.length || !ui) return out;

        const CONCURRENCY = 3;
        let idx = 0;

        const worker = async () => {
            while (idx < items.length) {
                const my = idx++;
                const m = items[my];
                try {
                    // Prefer cached video thumb (already generated for the artifacts grid)
                    if (m.mediaType === 'video' && ui._videoThumbCache && ui._videoThumbCache.has(m.sha)) {
                        out[m.sha] = ui._videoThumbCache.get(m.sha);
                        continue;
                    }
                    // Get a viper-media:// URL we can load into <img>/<video>
                    const relPath = m.previewPath || m.relativePath;
                    const r = await window.electronAPI.datapilotGetMediaUrl({
                        folderPath: this.getActiveImport().folderPath,
                        relativePath: relPath
                    });
                    if (!r || !r.success || !r.fileUrl) continue;

                    let dataUrl = null;
                    if (m.mediaType === 'video') {
                        dataUrl = await ui._captureVideoFrame(r.fileUrl);
                    } else {
                        // photo / thumbnail / unknown — load into <img>, downscale
                        dataUrl = await this._captureImageThumb(r.fileUrl);
                    }
                    if (dataUrl) out[m.sha] = dataUrl;
                } catch (_) { /* skip — non-fatal */ }
                // Progress nudge every ~5 items so the toast doesn't go silent
                if (my % 5 === 0) {
                    this._showProgress(`Building thumbnails (${my + 1}/${items.length})…`);
                }
            }
        };

        const workers = [];
        for (let i = 0; i < CONCURRENCY; i++) workers.push(worker());
        await Promise.all(workers);
        return out;
    }

    /**
     * Load an image URL into a hidden <img>, downscale to ≤320px wide on a
     * canvas, return a JPEG dataURL. Used for photo thumbnails when pushing
     * a flag bundle (the artifact grid uses the original image element so
     * it doesn't need a separate thumb cache).
     */
    _captureImageThumb(url) {
        return new Promise((resolve) => {
            const img = new Image();
            let settled = false;
            const finish = (val) => { if (settled) return; settled = true; resolve(val); };
            const TIMEOUT = 8000;
            const timer = setTimeout(() => finish(null), TIMEOUT);
            img.onload = () => {
                try {
                    const w = img.naturalWidth, h = img.naturalHeight;
                    if (!w || !h) { clearTimeout(timer); return finish(null); }
                    const maxW = 320;
                    const scale = w > maxW ? maxW / w : 1;
                    const cw = Math.max(1, Math.floor(w * scale));
                    const ch = Math.max(1, Math.floor(h * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = cw; canvas.height = ch;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, cw, ch);
                    clearTimeout(timer);
                    finish(canvas.toDataURL('image/jpeg', 0.75));
                } catch (_) {
                    clearTimeout(timer);
                    finish(null);
                }
            };
            img.onerror = () => { clearTimeout(timer); finish(null); };
            img.src = url;
        });
    }

    _buildFlagsSummary(imp) {
        const lines = [`Datapilot Import: ${imp.fileName}`,
                       `Device: ${imp.deviceInfo ? `${imp.deviceInfo.make} ${imp.deviceInfo.model} (${imp.deviceInfo.phoneNumber || 'no number'})` : 'Unknown'}`,
                       `Imported: ${imp.importedAt}`,
                       ''];
        const f = imp.flagged || {};
        if (f.contacts && f.contacts.length) {
            lines.push(`# Flagged Contacts (${f.contacts.length})`);
            for (const k of f.contacts) {
                const c = imp.contacts.find(x => String(x.no) === String(k));
                if (c) lines.push(` • ${c.name || '(no name)'} — ${(c.phones || []).join(', ')}`);
            }
            lines.push('');
        }
        if (f.messages && f.messages.length) {
            lines.push(`# Flagged Messages (${f.messages.length})`);
            for (const k of f.messages) {
                const m = imp.messages.find(x => x.uid === k);
                if (m) lines.push(` • [${m.timestamp}] ${m.direction.toUpperCase()} ${m.address}: ${(m.text || '').replace(/\s+/g, ' ').slice(0, 120)}`);
            }
            lines.push('');
        }
        if (f.media && f.media.length) {
            lines.push(`# Flagged Media (${f.media.length})`);
            for (const k of f.media) {
                const med = imp.media.find(x => x.sha256 === k);
                if (med) lines.push(` • ${med.fileName} (${med.mediaType}, ${med.lastModified || 'unknown'})`);
            }
            lines.push('');
        }
        if (f.calls && f.calls.length) {
            lines.push(`# Flagged Calls (${f.calls.length})`);
            for (const k of f.calls) {
                const c = imp.calls.find(x => String(x.no) === String(k));
                if (c) lines.push(` • Row #${c.no}: ${c.deletedData}`);
            }
        }
        return lines.join('\n');
    }

    // ─── Read media (from Datapilot folder on disk) ─────────────────────

    async readMedia(relativePath) {
        const imp = this.getActiveImport();
        if (!imp || !relativePath) return null;
        try {
            const res = await window.electronAPI.datapilotReadMedia({
                folderPath: imp.folderPath,
                relativePath
            });
            if (res && res.success) {
                return `data:${res.mimeType};base64,${res.data}`;
            }
            // Surface why the read failed so missing-thumbnail bugs are diagnosable
            if (res && res.error) {
                if (!this._readMediaErrLogged) {
                    console.warn('[Datapilot] readMedia first failure:',
                        'folderPath=', imp.folderPath,
                        'relativePath=', relativePath,
                        'error=', res.error);
                    this._readMediaErrLogged = true;
                }
            }
            return null;
        } catch (e) {
            console.warn('readMedia error:', e);
            return null;
        }
    }

    /**
     * Return a streamable file:// URL — for videos/audio/large files.
     * Avoids the base64 round-trip used by readMedia(). Decrypts to temp
     * when Field Security is on.
     */
    async getMediaUrl(relativePath) {
        const imp = this.getActiveImport();
        if (!imp || !relativePath) return null;
        try {
            const res = await window.electronAPI.datapilotGetMediaUrl({
                folderPath: imp.folderPath,
                relativePath
            });
            if (res && res.success) return res.fileUrl;
            return null;
        } catch (e) {
            console.warn('getMediaUrl error:', e);
            return null;
        }
    }

    // ─── Render ─────────────────────────────────────────────────────────

    render() {
        const root = document.getElementById(this.containerId);
        if (!root) return;
        if (!this.ui) {
            root.innerHTML = '<div class="text-red-400 p-6">Datapilot UI failed to load</div>';
            return;
        }
        this.ui.render(root);
        // Render coach drawer overlay
        if (this.coach) this.coach.render(root);
    }

    _renderScanResult(folders) {
        const usable = folders.filter(f => !f.missing).length;
        const missing = folders.length - usable;
        if (typeof showToast === 'function') {
            const msg = missing > 0
                ? `Found ${folders.length} Datapilot extraction${folders.length === 1 ? '' : 's'} (${missing} unreachable — check USB / paths)`
                : `Found ${folders.length} Datapilot extraction${folders.length === 1 ? '' : 's'} for this case`;
            showToast(msg, missing > 0 ? 'warning' : 'info');
        }
        this.scannedFolders = folders;
        this.render();
    }

    _showError(msg) {
        if (typeof showToast === 'function') showToast(msg, 'error');
        else console.error('Datapilot:', msg);
    }

    _showProgress(msg) {
        if (typeof showToast === 'function') showToast(msg, 'info');
    }

    _esc(s) {
        if (s === null || s === undefined) return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }
}

// Expose globally for case-detail-with-analytics.html
if (typeof window !== 'undefined') {
    window.DatapilotModule = DatapilotModule;
}
