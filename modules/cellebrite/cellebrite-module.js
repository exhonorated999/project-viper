/**
 * Cellebrite (Mobile Forensics) — Renderer orchestrator
 * ─────────────────────────────────────────────────────────────────────────
 * Pattern: mirrors DatapilotModule / DiscordWarrantModule.
 *
 * localStorage key: `cellebriteImport_${caseId}` → { imports: [ Import, ... ] }
 *
 * IMPORTANT — storage split:
 *   - localStorage holds the INDEX ONLY: { id, evidenceTag, deviceLabel,
 *     sourceMode, ufdxPath, bundleSize, createdAt, counts, flagged, status }.
 *   - Actual rows (contacts, sms, calls, ...) live on disk at
 *     cases/{caseNumber}/Cellebrite/{importId}/parsed/{surface}.json
 *     and are loaded lazily via electronAPI.cellebriteReadParsed.
 *
 * This is the only warrant module that breaks the "all data in localStorage"
 * convention — required because mmssms.db can yield 10MB+ JSON.
 */

class CellebriteModule {
    constructor(caseId, caseNumber, caseName) {
        this.caseId = String(caseId);
        this.caseNumber = String(caseNumber);
        this.caseName = caseName || caseNumber;
        this.containerId = null;
        this.data = { imports: [] };
        this.activeImportId = null;
        this.activeSubTab = 'device';
        this.ui = null;
        // Parsed-data cache: importId → { surface → data }
        this._parsedCache = new Map();
    }

    async init(containerId) {
        this.containerId = containerId;
        this.loadData();

        if (typeof CellebriteUI === 'function') {
            this.ui = new CellebriteUI(this);
        }
        if (typeof CellebriteCoach === 'function') {
            this.coach = new CellebriteCoach(this);
        }

        this.render();
    }

    // ─── Storage ─────────────────────────────────────────────────────────

    loadData() {
        try {
            const raw = localStorage.getItem(`cellebriteImport_${this.caseId}`);
            if (raw) {
                const parsed = JSON.parse(raw);
                this.data = parsed && typeof parsed === 'object' ? parsed : { imports: [] };
                if (!Array.isArray(this.data.imports)) this.data.imports = [];
            }
        } catch (e) {
            console.error('[Cellebrite] loadData error:', e);
            this.data = { imports: [] };
        }
        if (!this.activeImportId && this.data.imports.length) {
            this.activeImportId = this.data.imports[0].id;
        }
    }

    saveData() {
        try {
            localStorage.setItem(`cellebriteImport_${this.caseId}`, JSON.stringify(this.data));
        } catch (e) {
            console.error('[Cellebrite] saveData error:', e);
            if (typeof viperToast === 'function') {
                viperToast('Failed to save Cellebrite index: ' + e.message, 'error');
            }
        }
    }

    getActiveImport() {
        if (!this.activeImportId) return null;
        return this.data.imports.find(i => i.id === this.activeImportId) || null;
    }

    setActiveImport(id) {
        this.activeImportId = id;
        this.activeSubTab = 'device';
        this._parsedCache.delete(id); // force re-fetch on switch
        this.render();
    }

    setActiveSubTab(tab) {
        this.activeSubTab = tab;
        this.render();
    }

    // ─── Lazy parsed-data load (disk → memory) ───────────────────────────

    async loadSurface(importId, surface) {
        let bucket = this._parsedCache.get(importId);
        if (bucket && bucket[surface] !== undefined) return bucket[surface];

        if (!window.electronAPI || !window.electronAPI.cellebriteReadParsed) {
            return null;
        }
        const r = await window.electronAPI.cellebriteReadParsed({
            caseNumber: this.caseNumber,
            importId,
            surface
        });
        if (!r || !r.success) {
            // Surface locked-vault state — bubbles to the UI which renders
            // a "Field Security is locked" banner instead of an empty pane.
            if (r && r.locked) {
                this._lastLoadError = { locked: true, error: r.error || 'Field Security locked' };
                if (typeof viperToast === 'function') {
                    try { viperToast('Field Security is locked — unlock to view Cellebrite data', 'warning'); } catch (_) {}
                }
            } else if (r && r.error) {
                this._lastLoadError = { locked: false, error: r.error };
            }
            return null;
        }
        this._lastLoadError = null;

        // Imports made before Source Validation existed don't know where
        // their extracted databases are; the main process tells us.
        if (r.extractedDir) {
            const imp = ((this.data && this.data.imports) || []).find(i => i && i.id === importId);
            if (imp && !imp.extractedDir) { imp.extractedDir = r.extractedDir; try { this.saveData(); } catch (_) {} }
        }

        if (!bucket) { bucket = {}; this._parsedCache.set(importId, bucket); }
        bucket[surface] = r.data;
        return r.data;
    }

    // ─── Pick / scan / import flow ───────────────────────────────────────

    async pickBundle() {
        if (!window.electronAPI || !window.electronAPI.cellebritePickBundle) {
            if (typeof viperToast === 'function') {
                viperToast('Electron IPC unavailable', 'error');
            }
            return null;
        }
        const r = await window.electronAPI.cellebritePickBundle();
        if (!r || !r.success) {
            if (r && !r.cancelled && r.error && typeof viperToast === 'function') {
                viperToast(r.notRecognised ? r.error : ('Pick failed: ' + r.error), 'error');
            }
            return null;
        }
        return r; // Cellebrite { sourceTool, ufdxPath, parentDir, bundleSize } | GrayKey { sourceTool, sourcePath, detection, stagingBytes, freeBytes, bundleSize }
    }

    /**
     * Same answer as pickBundle() for a file that is already on the Evidence
     * tab — no dialog. Returns the raw IPC result (success / notRecognised /
     * missing / error) so the caller decides what to show; never toasts.
     */
    async inspectPath(filePath) {
        if (!window.electronAPI || !window.electronAPI.cellebriteInspectPath) {
            return { success: false, noIpc: true, error: 'Restart VIPER to look inside evidence files from this tab.' };
        }
        try {
            const r = await window.electronAPI.cellebriteInspectPath({ filePath: String(filePath || '') });
            return r || { success: false, error: 'No answer from VIPER.' };
        } catch (e) {
            const msg = (e && e.message) || String(e);
            // The window was reloaded after an update but VIPER itself was not
            // restarted, so the main process doesn't know this request yet.
            if (/No handler registered/i.test(msg)) {
                return { success: false, noIpc: true, error: 'Restart VIPER to import evidence files from this tab.' };
            }
            return { success: false, error: msg };
        }
    }

    /**
     * Phone extractions sitting on this case's Evidence tab that have not
     * been imported here yet. Pure read of localStorage; nothing is opened.
     * Returns [{ evidenceId, path, tag, description, kind:'zip'|'ufdx',
     *            storageMode, linkedImportId }]
     */
    evidenceCandidates() {
        let list = [];
        try {
            const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}') || {};
            list = Array.isArray(all[this.caseNumber]) ? all[this.caseNumber] : [];
        } catch (_) { list = []; }
        const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();
        const imported = new Set();
        for (const imp of ((this.data && this.data.imports) || [])) {
            if (!imp) continue;
            for (const p of [imp.originalSourcePath, imp.originalUfdxPath, imp.ufdxPath, imp.sourcePath]) {
                if (p) imported.add(norm(p));
            }
        }
        const importIds = new Set(((this.data && this.data.imports) || []).map(i => i && i.id).filter(Boolean));
        const out = [];
        const seen = new Set();
        for (const ev of list) {
            if (!ev || ev.released) continue;
            const link = ev.cellebriteImport && ev.cellebriteImport.importId;
            if (link && importIds.has(link)) continue; // already imported and linked
            const paths = [];
            if (Array.isArray(ev.files)) for (const f of ev.files) if (f && f.path) paths.push(f.path);
            if (ev.sourcePath) paths.push(ev.sourcePath);
            if (ev.cellebriteImport) {
                for (const p of [ev.cellebriteImport.originalSourcePath, ev.cellebriteImport.originalUfdxPath]) if (p) paths.push(p);
            }
            for (const p of paths) {
                const s = String(p);
                const m = /\.(zip|ufdx)$/i.exec(s);
                if (!m) continue;
                const key = norm(s);
                if (imported.has(key) || seen.has(key)) continue;
                seen.add(key);
                out.push({
                    evidenceId: ev.id != null ? String(ev.id) : '',
                    type: ev.type || '',
                    path: s,
                    tag: ev.tag || ev.evidenceTag || '',
                    description: ev.description || '',
                    kind: m[1].toLowerCase(),
                    storageMode: ev.storageMode || (ev.referenceOnly ? 'reference' : 'copy'),
                    linkedImportId: link || null,
                });
            }
        }
        return out;
    }

    /**
     * Record on the Evidence item that it was imported here. Uses the case
     * page's helper (keeps its in-memory list in step); falls back to a
     * direct localStorage write when the helper is absent.
     */
    linkEvidence(evidenceId, imp) {
        if (!evidenceId || !imp) return false;
        const link = {
            importId: imp.id,
            sourceTool: imp.sourceTool || 'cellebrite',
            ufdxPath: imp.ufdxPath || null,
            originalUfdxPath: imp.originalUfdxPath || null,
            originalSourcePath: imp.originalSourcePath || null,
            platform: imp.platform || null,
            sourceMode: imp.sourceMode || null,
            deviceLabel: imp.deviceLabel || null,
        };
        try {
            if (typeof window !== 'undefined' && typeof window.viperLinkEvidenceToPhoneImport === 'function') {
                return !!window.viperLinkEvidenceToPhoneImport(evidenceId, link);
            }
        } catch (e) { console.warn('[Cellebrite] link helper failed:', e); }
        try {
            const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}') || {};
            const list = Array.isArray(all[this.caseNumber]) ? all[this.caseNumber] : [];
            const ev = list.find(e => e && String(e.id) === String(evidenceId));
            if (!ev) return false;
            ev.cellebriteImport = link;
            localStorage.setItem('viperCaseEvidence', JSON.stringify(all));
            return true;
        } catch (e) {
            console.warn('[Cellebrite] link evidence failed:', e);
            return false;
        }
    }

    async scanBundle(ufdxPath) {
        if (!window.electronAPI || !window.electronAPI.cellebriteScanBundle) return null;
        return window.electronAPI.cellebriteScanBundle({ ufdxPath });
    }

    /**
     * Full import orchestration. Caller must pass:
     *   picked          — return value of pickBundle()
     *   scan            — return value of scanBundle()
     *   sourceMode      — 'imported' | 'referenced'
     *   evidenceTag     — optional string label
     *   onProgress      — fn(payloadFromIPC)
     *
     * Returns the IPC import result (with importId, counts, error, cancelled).
     * On success, appends to localStorage index and triggers re-render.
     */
    async importBundle({ picked, scan, sourceMode = 'referenced', evidenceTag = null, stagingDir = null, onProgress = null }) {
        if (!window.electronAPI || !window.electronAPI.cellebriteImport) {
            if (typeof viperToast === 'function') viperToast('Electron IPC unavailable', 'error');
            return { success: false, error: 'no IPC' };
        }
        const isGrayKey = !!(picked && picked.sourceTool === 'graykey');
        if (!picked || (isGrayKey ? !picked.sourcePath : !picked.ufdxPath)) {
            return { success: false, error: 'no bundle picked' };
        }

        // Listen for progress events for the lifetime of this import.
        let progressUnsub = null;
        if (onProgress && window.electronAPI.onCellebriteImportProgress) {
            progressUnsub = window.electronAPI.onCellebriteImportProgress((payload) => {
                try { onProgress(payload); } catch (_) {}
            });
        }

        try {
            // GrayKey exports carry no device summary up front — the main
            // process reads the model from the extraction itself.
            const deviceLabel = isGrayKey ? null : (
                (scan && scan.ufds && scan.ufds[0] && scan.ufds[0].parsed && scan.ufds[0].parsed.data && scan.ufds[0].parsed.data.model)
                || (scan && scan.ufdx && scan.ufdx.toolName)
                || 'Unknown device');

            const r = await window.electronAPI.cellebriteImport(isGrayKey ? {
                sourceTool: 'graykey',
                sourcePath: picked.sourcePath,
                stagingDir: stagingDir || null,
                caseNumber: this.caseNumber,
                caseId: this.caseId,
                sourceMode,
                evidenceTag,
                deviceLabel: null,
            } : {
                ufdxPath: picked.ufdxPath,
                caseNumber: this.caseNumber,
                caseId: this.caseId,
                sourceMode,
                evidenceTag,
                deviceLabel,
            });
            if (r && r.success) {
                const platform = r.platform || r.manifest?.platform
                    || (isGrayKey ? (picked.detection && picked.detection.platform) : 'android') || null;
                const label = r.manifest?.deviceLabel || deviceLabel
                    || (platform === 'ios' ? 'iPhone' : platform === 'android' ? 'Android phone' : 'Unknown device');
                // Build the index entry.
                const entry = {
                    id: r.importId,
                    evidenceTag: evidenceTag || ((isGrayKey ? 'EVID-GK-' : 'EVID-CELL-') + r.importId.slice(-6)),
                    deviceLabel: label,
                    sourceTool: isGrayKey ? 'graykey' : 'cellebrite',
                    platform,
                    sourceMode,
                    ufdxPath: isGrayKey ? null : (r.manifest?.ufdxPath || picked.ufdxPath),
                    originalUfdxPath: isGrayKey ? null : picked.ufdxPath,
                    // (Not `sourcePath` — that name means "the extracted folder
                    // was moved here" to Source Validation.)
                    originalSourcePath: isGrayKey ? picked.sourcePath : null,
                    graykey: isGrayKey ? (r.graykey || r.manifest?.graykey || null) : null,
                    bundleSize: picked.bundleSize || 0,
                    fileSystemSize: isGrayKey ? ((r.graykey && r.graykey.innerSize) || (picked.detection && picked.detection.innerSize) || null) : null,
                    createdAt: r.manifest?.createdAt || new Date().toISOString(),
                    counts: r.counts || {},
                    status: 'imported',
                    flagged: {},
                    // Source Validation: the folder of databases VIPER reads,
                    // and the SHA-256 fingerprint taken before they were opened.
                    extractedDir: r.extractedDir || null,
                    sourceIntegrity: r.sourceIntegrity || null,
                };
                this.data.imports.unshift(entry);
                this.activeImportId = entry.id;
                this.activeSubTab = 'device';
                this._parsedCache.delete(entry.id);
                this.saveData();
            }
            return r;
        } catch (e) {
            console.error('[Cellebrite] importBundle error:', e);
            return { success: false, error: e.message };
        } finally {
            try { if (typeof progressUnsub === 'function') progressUnsub(); } catch (_) {}
        }
    }

    async deleteImport(importId) {
        if (!importId) return false;
        if (window.electronAPI && window.electronAPI.cellebriteDeleteImport) {
            try {
                await window.electronAPI.cellebriteDeleteImport({
                    caseNumber: this.caseNumber,
                    importId,
                });
            } catch (_) {}
        }
        this.data.imports = this.data.imports.filter(i => i.id !== importId);
        if (this.activeImportId === importId) {
            this.activeImportId = this.data.imports.length ? this.data.imports[0].id : null;
        }
        this._parsedCache.delete(importId);
        this.saveData();
        this.render();
        return true;
    }

    async cancelActiveImport(importId) {
        if (!importId || !window.electronAPI || !window.electronAPI.cellebriteCancelImport) return false;
        try { await window.electronAPI.cellebriteCancelImport({ importId }); return true; } catch { return false; }
    }

    // ─── WarrantFlags integration (active in Phase 1.3) ─────────────────
    // Surface here so UI can call without checking module phase.
    toggleFlag(section, key) {
        if (typeof WarrantFlags === 'undefined') return false;
        return WarrantFlags.toggle(this.getActiveImport(), section, key, () => this.saveData());
    }
    isFlagged(section, key) {
        if (typeof WarrantFlags === 'undefined') return false;
        return WarrantFlags.isFlagged(this.getActiveImport(), section, key);
    }
    flagCount() {
        if (typeof WarrantFlags === 'undefined') return 0;
        return WarrantFlags.count(this.getActiveImport());
    }
    flagCountFor(section) {
        if (typeof WarrantFlags === 'undefined') return 0;
        return WarrantFlags.countSection(this.getActiveImport(), section);
    }
    getAllFlags() {
        if (typeof WarrantFlags === 'undefined') return {};
        return WarrantFlags.all(this.getActiveImport());
    }
    clearFlags() {
        if (typeof WarrantFlags === 'undefined') return;
        WarrantFlags.clear(this.getActiveImport());
        this.saveData();
    }

    /**
     * Resolve flag keys → full data rows ready to write into the bundle.
     * Async because Cellebrite rows live on disk (lazy-loaded surface JSONs).
     * Also preloads `device` so `_buildSubjectInfo` (sync) sees the cached blob.
     */
    /**
     * Flag keys for iPhone location history. The parsed rows have no ids,
     * so a key is the time plus the rounded position — stable across loads.
     */
    static locVisitKey(v) {
        return `v:${v && v.start != null ? v.start : ''}:${(+v.lat).toFixed(5)},${(+v.lng).toFixed(5)}`;
    }
    static locPointKey(p) {
        return `p:${p && p.t != null ? p.t : ''}:${(+p.lat).toFixed(5)},${(+p.lng).toFixed(5)}`;
    }

    async _resolveFlagged(imp) {
        const f = (imp && imp.flagged) || {};
        const out = { contacts: [], calls: [], sms: [], accounts: [], wifi: [], apps: [], locations: [], media: [], appdata: [] };

        // Preload device for sync subject-info builder downstream.
        try { await this.loadSurface(imp.id, 'device'); } catch (_) {}

        if ((f.appdata || []).length) {
            const data = await this.loadSurface(imp.id, 'appdata');
            const set = new Set((f.appdata || []).map(String));
            const iso = (ms) => (typeof ms === 'number' && isFinite(ms) ? new Date(ms).toISOString() : '');
            for (const r of ((data && data.records) || [])) {
                if (!r || !set.has(String(r.id))) continue;
                out.appdata.push({
                    id: r.id,
                    app: r.app || '',
                    category: r.category || '',
                    title: r.title || '',
                    url: r.url || '',
                    time: iso(r.timestamp),
                    timeLabel: r.timeLabel || '',
                    location: r.member ? `${r.member} › ${r.table || 'table'} › row ${r.rowid}` : '',
                    member: r.member || '', table: r.table || '', rowid: r.rowid,
                });
            }
        }

        if ((f.apps || []).length) {
            const data = await this.loadSurface(imp.id, 'apps');
            const set = new Set((f.apps || []).map(String));
            const list = [...(((data && data.apps) || [])), ...(((data && data.extras) || []))];
            const seen = new Set();
            for (const a of list) {
                const pkg = a && a.packageName;
                if (!pkg || !set.has(String(pkg)) || seen.has(pkg)) continue;
                seen.add(pkg);
                out.apps.push({
                    packageName: pkg,
                    displayName: a.displayName || '',
                    version: a.version || '',
                    installedAt: a.installedAt || '',
                    updatedAt: a.updatedAt || '',
                    state: a.__extraOnDisk ? 'On disk only (not in the installed-apps list)'
                        : a.hasDataOnDisk ? 'Installed · app data on the phone' : 'Installed',
                });
            }
            out.apps.sort((a, b) => String(a.displayName || a.packageName).localeCompare(String(b.displayName || b.packageName)));
        }

        if ((f.locations || []).length) {
            const data = await this.loadSurface(imp.id, 'locations');
            const set = new Set((f.locations || []).map(String));
            const num = (v) => (typeof v === 'number' && isFinite(v)) ? v : null;
            const iso = (t) => (t == null || !isFinite(+t)) ? '' : new Date(+t).toISOString();
            for (const v of ((data && data.visits) || [])) {
                if (!v || num(v.lat) == null || num(v.lng) == null) continue;
                if (!set.has(CellebriteModule.locVisitKey(v))) continue;
                out.locations.push({
                    kind: 'Visit', time: iso(v.start), until: iso(v.end), place: v.place || '',
                    lat: (+v.lat).toFixed(6), lng: (+v.lng).toFixed(6), accuracy: '',
                    source: 'Local.sqlite (visits)', _t: +v.start || 0,
                });
            }
            for (const p of ((data && data.points) || [])) {
                if (!p || num(p.lat) == null || num(p.lng) == null) continue;
                if (!set.has(CellebriteModule.locPointKey(p))) continue;
                out.locations.push({
                    kind: 'Point', time: iso(p.t), until: '', place: '',
                    lat: (+p.lat).toFixed(6), lng: (+p.lng).toFixed(6),
                    accuracy: p.accuracy != null && isFinite(+p.accuracy) ? `${Math.round(+p.accuracy)} m` : '',
                    source: p.source || 'Cache.sqlite', _t: +p.t || 0,
                });
            }
            out.locations.sort((a, b) => a._t - b._t);
            for (const r of out.locations) {
                r.map = `https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lng}#map=17/${r.lat}/${r.lng}`;
                delete r._t;
            }
        }

        if ((f.contacts || []).length) {
            const data = await this.loadSurface(imp.id, 'contacts');
            const set = new Set((f.contacts || []).map(String));
            for (const c of ((data && data.contacts) || [])) {
                if (!set.has(String(c.id))) continue;
                out.contacts.push({
                    id: c.id,
                    displayName: c.displayName || '',
                    phones: (c.phones || []).map(p => `${p.type ? p.type + ': ' : ''}${p.number || ''}`).join('; '),
                    emails: (c.emails || []).map(e => `${e.type ? e.type + ': ' : ''}${e.address || ''}`).join('; '),
                    accountType: c.accountType || '',
                    starred: !!c.starred,
                });
            }
        }

        if ((f.calls || []).length) {
            const data = await this.loadSurface(imp.id, 'calls');
            const set = new Set((f.calls || []).map(String));
            for (const c of ((data && data.calls) || [])) {
                if (!set.has(String(c.id))) continue;
                out.calls.push({
                    id: c.id,
                    number: c.number || '',
                    contactName: c.contactName || '',
                    direction: c.direction || '',
                    type: c.type || '',
                    duration: c.duration || 0,
                    timestamp: c.timestamp || 0,
                    simSlot: c.simSlot || '',
                });
            }
            out.calls.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
        }

        if ((f.sms || []).length) {
            const data = await this.loadSurface(imp.id, 'sms');
            const set = new Set((f.sms || []).map(String));
            for (const m of ((data && data.messages) || [])) {
                if (!set.has(String(m.id))) continue;
                out.sms.push({
                    id: m.id,
                    threadId: m.threadId,
                    address: m.address || '',
                    contactName: m.contactName || '',
                    direction: m.direction || '',
                    kind: m.kind || 'sms',
                    timestamp: m.timestamp || 0,
                    body: m.body || m.subject || '',
                    attachmentCount: (m.attachments || []).length || 0,
                });
            }
            out.sms.sort((a, b) => (Number(a.timestamp) || 0) - (Number(b.timestamp) || 0));
        }

        if ((f.accounts || []).length) {
            const data = await this.loadSurface(imp.id, 'accounts');
            const set = new Set((f.accounts || []).map(String));
            for (const a of ((data && data.accounts) || [])) {
                if (!set.has(String(a.id))) continue;
                out.accounts.push({
                    id: a.id,
                    name: a.name || '',
                    type: a.type || '',
                    previousName: a.previousName || '',
                    hasPassword: !!a.hasPassword,
                });
            }
        }

        if ((f.wifi || []).length) {
            const data = await this.loadSurface(imp.id, 'wifi');
            const set = new Set((f.wifi || []).map(String));
            const keyOf = (n) => `${n.ssid || ''}::${n.bssid || ''}`;
            for (const n of ((data && data.networks) || [])) {
                if (!set.has(keyOf(n))) continue;
                out.wifi.push({
                    ssid: n.ssid || '',
                    bssid: n.bssid || '',
                    security: n.security || '',
                    hidden: n.hidden,
                    creationTime: n.creationTime,
                    creatorName: n.creatorName || '',
                    preSharedKeyPresent: !!n.preSharedKeyPresent,
                });
            }
        }

        if ((f.media || []).length) {
            const data = await this.loadSurface(imp.id, 'media');
            const set = new Set((f.media || []).map(String));
            for (const m of ((data && data.items) || [])) {
                if (!set.has(String(m.id))) continue;
                out.media.push({
                    id: m.id,
                    filename: m.filename || '',
                    category: m.category || '',
                    type: m.type || '',
                    mime: m.mime || '',
                    size: m.size || 0,
                    capturedAt: m.capturedAt || '',
                    gps: m.gps ? (() => { const la = +(m.gps.lat ?? m.gps.latitude), lo = +(m.gps.lon ?? m.gps.lng ?? m.gps.longitude); return (isFinite(la) && isFinite(lo)) ? `${la.toFixed(5)}, ${lo.toFixed(5)}` : ''; })() : '',
                    entryPath: m.entryPath || '',
                });
            }
            out.media.sort((a, b) => String(a.filename).localeCompare(String(b.filename)));
            await this._checkFlaggedMedia(imp, out.media);
        }

        return out;
    }

    /**
     * Read each flagged file back out of the phone dump and record its
     * SHA-256 and whether it still matches the dump's own checksum, so the
     * evidence report carries them. Sequential and capped: a check reads the
     * whole file (about a second for a large video).
     */
    async _checkFlaggedMedia(imp, rows) {
        const api = (typeof window !== 'undefined' && window.electronAPI) || null;
        const CAP = 100;
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            row.sha256 = '';
            row.dumpCheck = 'Not checked';
            if (!api || !api.cellebriteMediaVerify) continue;
            if (i >= CAP) { row.dumpCheck = `Not checked (only the first ${CAP} flagged files are checked; use 🔍 on the card)`; continue; }
            let r = null;
            try { r = await api.cellebriteMediaVerify({ caseNumber: this.caseNumber, importId: imp.id, mediaId: row.id }); } catch (_) {}
            row.dumpCheck = CellebriteModule._dumpCheckText(r);
            if (r && r.success && r.read) row.sha256 = r.read.sha256 || '';
        }
    }

    /** One plain-language line for the evidence report. */
    static _dumpCheckText(r) {
        if (!r || !r.success) return r && r.locked ? 'Not checked (VIPER was locked)' : 'Not checked' + (r && r.error ? ` (${r.error})` : '');
        const where = r.sourceZipName ? ` · ${r.sourceFolder}\\${r.sourceZipName}` : '';
        if (r.zipMissing) return 'Not checked (the phone dump was not on disk)';
        if (r.entryMissing) return 'NOT FOUND in the phone dump' + where;
        if (r.readError) return `Could not be read cleanly (${r.readError})` + where;
        const c = r.checks || {};
        if (!(c.sizeMatch && c.crcMatch)) return 'Does NOT match the phone dump' + where;
        if (c.importHadCrc && !c.sameAsImport) return 'Matches the dump, but the dump changed since import' + where;
        return 'Matches the phone dump (size + CRC-32)' + where + (r.thumbnail ? ' · Android thumbnail, not the original' : '');
    }

    _buildSubjectInfo(imp) {
        let dev = {}, ext = {};
        try {
            const bucket = this._parsedCache.get(imp.id);
            if (bucket && bucket.device) {
                dev = bucket.device.device || {};
                ext = bucket.device.extraction || {};
            }
        } catch (_) {}
        const ios = this._platformOf(imp) === 'ios';
        const gk = imp && imp.graykey;
        const info = {
            'Device':          [dev.make, dev.model].filter(Boolean).join(' ') || imp.deviceLabel || '',
        };
        if (ios) {
            info['iOS'] = [dev.osVersion, dev.osBuild ? '(' + dev.osBuild + ')' : ''].filter(Boolean).join(' ');
            if (dev.productType) info['Model Identifier'] = dev.productType;
            if (dev.deviceName) info['Device Name'] = dev.deviceName;
            if (dev.phoneNumber) info['Phone Number'] = dev.phoneNumber;
            info['UDID'] = dev.udid || (gk && gk.deviceId) || '';
            info['Serial'] = dev.serial || '';
        } else {
            info['Android'] = dev.androidVersion || '';
            info['Serial'] = dev.serial || '';
        }
        Object.assign(info, {
            'IMEI':            (dev.imei || []).join(', '),
            'ICCID':           (dev.iccid || []).join(', '),
            'Examiner':        ext.examiner || '',
            'Case Number':     ext.caseNumber || '',
            'Extraction Date': ext.date || imp.createdAt || '',
            'Extraction Tool': this._isGrayKey(imp) ? 'GrayKey' : (ext.tool || 'Cellebrite'),
            'Evidence Tag':    imp.evidenceTag || '',
            'Source File':     this._sourceFileOf(imp),
        });
        return info;
    }

    // ─── Source tool / platform ─────────────────────────────────────────
    _isGrayKey(imp) { return !!(imp && imp.sourceTool === 'graykey'); }

    /** 'ios' | 'android'. Cellebrite imports made before GrayKey support are Android. */
    _platformOf(imp) {
        if (imp && imp.platform) return imp.platform;
        try {
            const b = imp && this._parsedCache.get(imp.id);
            const p = b && b.device && b.device.device && b.device.device.platform;
            if (p) return p;
        } catch (_) {}
        return 'android';
    }

    /** The file the officer picked (.ufdx or GrayKey .zip). */
    _sourceFileOf(imp) {
        if (!imp) return '';
        if (this._isGrayKey(imp)) return imp.originalSourcePath || (imp.graykey && imp.graykey.sourcePath) || '';
        return imp.ufdxPath || '';
    }

    _buildSectionConfigs(imp, resolved) {
        return [
            {
                id: 'contacts',
                title: 'Contacts',
                icon: '👤',
                renderHint: 'table',
                columns: [
                    { label: 'Name',    field: 'displayName' },
                    { label: 'Phones',  field: 'phones',  type: 'mono' },
                    { label: 'Emails',  field: 'emails' },
                    { label: 'Account', field: 'accountType' },
                ],
                items: resolved.contacts,
                emptyText: 'No contacts flagged.',
            },
            {
                id: 'calls',
                title: 'Call Log',
                icon: '📞',
                renderHint: 'table',
                columns: [
                    { label: 'Number',   field: 'number',      type: 'mono' },
                    { label: 'Contact',  field: 'contactName' },
                    { label: 'Direction',field: 'direction' },
                    { label: 'Type',     field: 'type' },
                    { label: 'Duration', field: 'duration' },
                    { label: 'When',     field: 'timestamp',   type: 'date' },
                    { label: 'SIM',      field: 'simSlot' },
                ],
                items: resolved.calls,
                emptyText: 'No calls flagged.',
            },
            {
                id: 'sms',
                title: 'SMS / MMS',
                icon: '💬',
                renderHint: 'messages',
                columns: [
                    { label: 'Kind',      field: 'kind' },
                    { label: 'Direction', field: 'direction' },
                    { label: 'Address',   field: 'address',     type: 'mono' },
                    { label: 'Contact',   field: 'contactName' },
                    { label: 'Body',      field: 'body',        type: 'longtext' },
                    { label: 'Attachments', field: 'attachmentCount' },
                    { label: 'When',      field: 'timestamp',   type: 'date' },
                ],
                items: resolved.sms,
                emptyText: 'No messages flagged.',
            },
            {
                id: 'accounts',
                title: 'Accounts',
                icon: '🔑',
                renderHint: 'table',
                columns: [
                    { label: 'Name',          field: 'name' },
                    { label: 'Type',          field: 'type',         type: 'mono' },
                    { label: 'Previous Name', field: 'previousName' },
                    { label: 'Credential',    field: 'hasPassword' },
                ],
                items: resolved.accounts,
                emptyText: 'No accounts flagged.',
            },
            {
                id: 'wifi',
                title: 'Wi-Fi Networks',
                icon: '📶',
                renderHint: 'table',
                columns: [
                    { label: 'SSID',     field: 'ssid' },
                    { label: 'BSSID',    field: 'bssid',        type: 'mono' },
                    { label: 'Security', field: 'security' },
                    { label: 'Hidden',   field: 'hidden' },
                    { label: 'Creator',  field: 'creatorName' },
                    { label: 'Created',  field: 'creationTime', type: 'date' },
                    { label: 'PSK Present', field: 'preSharedKeyPresent' },
                ],
                items: resolved.wifi,
                emptyText: 'No Wi-Fi networks flagged.',
            },
            {
                id: 'apps',
                title: 'Apps',
                icon: '📦',
                renderHint: 'table',
                columns: [
                    { label: 'App',       field: 'displayName' },
                    { label: 'Package / Bundle ID', field: 'packageName', type: 'mono' },
                    { label: 'Version',   field: 'version' },
                    { label: 'Installed', field: 'installedAt', type: 'date' },
                    { label: 'Updated',   field: 'updatedAt',   type: 'date' },
                    { label: 'State',     field: 'state' },
                ],
                items: resolved.apps || [],
                emptyText: 'No apps flagged.',
            },
            {
                id: 'locations',
                title: 'Locations',
                icon: '📍',
                renderHint: 'table',
                columns: [
                    { label: 'Kind',      field: 'kind' },
                    { label: 'Time',      field: 'time',  type: 'date' },
                    { label: 'Left',      field: 'until', type: 'date' },
                    { label: 'Place',     field: 'place' },
                    { label: 'Latitude',  field: 'lat',   type: 'mono' },
                    { label: 'Longitude', field: 'lng',   type: 'mono' },
                    { label: 'Accuracy',  field: 'accuracy' },
                    { label: 'Recorded in', field: 'source' },
                    { label: 'Map',       field: 'map',   type: 'mono' },
                ],
                items: resolved.locations || [],
                emptyText: 'No locations flagged.',
            },
            {
                id: 'appdata',
                title: 'App Records',
                icon: '🧩',
                renderHint: 'table',
                columns: [
                    { label: 'App',       field: 'app' },
                    { label: 'Category',  field: 'category' },
                    { label: 'Title or value', field: 'title' },
                    { label: 'Address',   field: 'url',   type: 'mono' },
                    { label: 'Time (UTC)', field: 'time', type: 'date' },
                    { label: 'Time is',   field: 'timeLabel' },
                    { label: 'Recorded in', field: 'location', type: 'mono' },
                ],
                items: resolved.appdata || [],
                emptyText: 'No app records flagged.',
            },
            {
                id: 'media',
                title: 'Media',
                icon: '🖼️',
                // Gallery: preview thumbnail + details under each file.
                renderHint: 'gallery',
                columns: [
                    { label: 'Preview',  field: 'preview',    type: 'image' },
                    { label: 'Filename', field: 'filename' },
                    { label: 'Category', field: 'category' },
                    { label: 'Type',     field: 'type' },
                    { label: 'MIME',     field: 'mime',       type: 'mono' },
                    { label: 'Size',     field: 'size' },
                    { label: 'Captured', field: 'capturedAt', type: 'date' },
                    { label: 'GPS',      field: 'gps' },
                    { label: 'Path',     field: 'entryPath',  type: 'mono' },
                    { label: 'SHA-256',  field: 'sha256',     type: 'mono' },
                    { label: 'Checked against the phone dump', field: 'dumpCheck' },
                    { label: 'Copy in this evidence item', field: 'savedCopy' },
                ],
                items: resolved.media,
                emptyText: 'No media flagged.',
            },
        ];
    }

    /**
     * Before the report is written: copy each flagged picture/video out of
     * the phone dump into the bundle's media/ folder, and attach a small
     * preview to each row. A file that can't be copied keeps its row with
     * the reason in "Copy in this evidence item".
     */
    async _prepareFlagBundle({ imp, caseNumber, bundleId, resolved }) {
        const rows = (resolved && resolved.media) || [];
        if (!rows.length) return { files: [] };
        const api = (typeof window !== 'undefined' && window.electronAPI) || null;
        if (!api || !api.cellebriteCopyFlaggedMedia) {
            rows.forEach(r => { r.savedCopy = 'Not copied (desktop app required)'; });
            return { files: [] };
        }
        let res = null;
        try {
            res = await api.cellebriteCopyFlaggedMedia({ caseNumber, importId: imp.id, bundleId, mediaIds: rows.map(r => r.id) });
        } catch (e) { res = { success: false, error: e.message || String(e) }; }
        if (!res || !res.success) {
            const why = (res && res.error) || 'unknown error';
            if (res && res.noSpace) return { abort: true, error: why };
            rows.forEach(r => { r.savedCopy = `Not copied (${why})`; });
            return { files: [] };
        }
        const byId = new Map((res.files || []).map(f => [String(f.mediaId), f]));
        const skip = new Map((res.skipped || []).map(s => [String(s.mediaId), s]));
        for (const r of rows) {
            const f = byId.get(String(r.id));
            if (f) {
                r.savedCopy = f.relPath + (f.encrypted ? ' (encrypted with Field Security)' : '');
                if (!r.sha256) r.sha256 = f.sha256;
                else if (r.sha256 !== f.sha256) r.savedCopy += ' — WARNING: the copy\'s SHA-256 differs from the check above';
                if (f.thumb) r.preview = f.thumb;
                r.mimeType = f.mime || r.mime || '';
            } else {
                const s = skip.get(String(r.id));
                r.savedCopy = 'Not copied' + (s && s.reason ? ` — ${s.reason}` : '');
                r.mimeType = r.mime || '';
            }
        }
        return {
            files: (res.files || []).map(f => ({ name: f.name, path: f.path, size: f.size, type: f.mime, sha256: f.sha256 })),
        };
    }

    // ─── Source Validation ──────────────────────────────────────────────

    /**
     * Where the databases VIPER read are (the extracted folder inside the
     * case), and the fingerprint taken before they were opened. Imports made
     * before this version have neither — the viewer then says so.
     */
    _sourceSpec(imp) {
        imp = imp || this.getActiveImport();
        if (!imp) return null;
        const p = imp.sourcePath || imp.extractedDir || '';
        if (!p) return null;
        const si = imp.sourceIntegrity || null;
        const source = { path: p };
        if (si && Array.isArray(si.hashOnly) && si.hashOnly.length) source.hashOnly = si.hashOnly.slice();
        return { source, expected: si };
    }

    /**
     * What to look for in the phone's own databases for one record.
     * values[0] is the record itself (a message body, a number, a name); the
     * rest are details that should sit in the same row. `record` points at the
     * exact database row where the reader knows it (e.g. mmssms.db › sms ›
     * row 1234) so that row is shown first. Works for both the raw rows the
     * tables show and the trimmed rows used for an evidence push.
     */
    _citationFor(imp, sectionId, it) {
        const none = { values: [], labels: [], memberHints: [] };
        if (!it) return none;
        imp = imp || this.getActiveImport();
        const s = (v) => (v == null ? '' : String(v).trim());
        const pack = (pairs, hints, record) => {
            const seen = new Set();
            const values = [], labels = [];
            for (const [label, v] of pairs) {
                const t = s(v);
                if (t && !seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); values.push(t); labels.push(label); }
            }
            const out = { values, labels, memberHints: hints };
            if (record) out.record = record;
            return out;
        };
        const rowOf = (id, prefix) => {
            const t = s(id);
            const m = prefix ? t.match(new RegExp('^' + prefix + '(\\d+)$')) : t.match(/^(\d+)$/);
            return m ? Number(m[1]) : null;
        };
        const phonesOf = (v) => Array.isArray(v)
            ? v.map(p => s(p && (p.number != null ? p.number : p)))
            : s(v).split(';').map(x => x.replace(/^[^:]*:\s*/, '').trim());
        const emailsOf = (v) => Array.isArray(v)
            ? v.map(e => s(e && (e.address != null ? e.address : e)))
            : s(v).split(';').map(x => x.replace(/^[^:]*:\s*/, '').trim());

        if (sectionId === 'appdata') {
            const member = s(it.member);
            const base = member ? member.split('/').pop() : '';
            const rowid = it.rowid != null && isFinite(Number(it.rowid)) ? Number(it.rowid) : null;
            return pack([['Title or value', it.title], ['Address', it.url]], base ? [base] : [],
                (base && rowid != null) ? { member: base, table: s(it.table), rowid } : null);
        }

        if (this._platformOf(imp) === 'ios') return this._iosCitationFor(sectionId, it, { s, pack, rowOf, phonesOf, emailsOf });

        switch (sectionId) {
            case 'contacts': {
                const name = s(it.displayName) === '(no name)' ? '' : it.displayName;
                const pairs = [['Name', name]];
                phonesOf(it.phones).forEach(p => pairs.push(['Phone number', p]));
                emailsOf(it.emails).forEach(e => pairs.push(['Email', e]));
                const rowid = rowOf(it.id);
                return pack(pairs, ['contacts2.db'],
                    rowid != null ? { member: 'contacts2.db', table: 'raw_contacts', rowid } : null);
            }
            case 'calls': {
                let member = '';
                try {
                    const b = imp && this._parsedCache.get(imp.id);
                    member = (b && b.calls && b.calls.source) || '';
                } catch (_) { member = ''; }
                const rowid = rowOf(it.id);
                const rec = rowid != null ? { table: 'calls', rowid } : null;
                if (rec && member) rec.member = member;
                return pack([
                    ['Phone number', it.number],
                    ['Call time (raw)', it.timestamp ? String(it.timestamp) : ''],
                ], member ? [member] : ['calllog.db', 'contacts2.db'], rec);
            }
            case 'sms': {
                const id = s(it.id);
                const ts = Number(it.timestamp) || 0;
                // MMS / Google Messages text is stored one part per row and
                // joined with line breaks for display — search by one part.
                const firstPart = s(it.body).split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
                if (/^ig-\d+$/.test(id)) {
                    return pack([
                        ['Message text', firstPart],
                        // "Instagram user id N" is a VIPER label, not stored text.
                        ['Instagram user', /^Instagram user id /.test(s(it.address)) ? '' : it.address],
                    ], ['direct.db'], { member: 'direct.db', table: 'messages', rowid: rowOf(id, 'ig-') });
                }
                if (/^(sms|mms|rcs)-bg-\d+$/.test(id)) {
                    // Google Messages keeps the text in a separate parts table,
                    // so it is found by its words rather than by row number.
                    return pack([
                        ['Message text', firstPart],
                        ['Phone number', it.address],
                        ['Message time (raw)', ts ? String(ts) : ''],
                    ], ['bugle_db'], null);
                }
                if (/^mms-\d+$/.test(id)) {
                    return pack([
                        ['Message text', firstPart],
                        ['Phone number', it.address],
                        ['Message time (raw)', ts ? String(Math.floor(ts / 1000)) : ''],
                    ], ['mmssms.db'], null);
                }
                const rowid = rowOf(id, 'sms-');
                return pack([
                    ['Message text', it.body],
                    ['Phone number', it.address],
                    ['Message time (raw)', ts ? String(ts) : ''],
                ], ['mmssms.db'], rowid != null ? { member: 'mmssms.db', table: 'sms', rowid } : null);
            }
            case 'accounts': {
                const rowid = rowOf(it.id);
                return pack([
                    ['Account', it.name],
                    ['Account type', it.type],
                ], ['accounts_ce.db', 'accounts.db'], rowid != null ? { table: 'accounts', rowid } : null);
            }
            case 'wifi':
                return pack([
                    ['Network name (SSID)', it.ssid],
                    ['Router address (BSSID)', it.bssid],
                ], ['WifiConfigStore.xml'], null);
            default:
                // Media is indexed inside the phone's ZIPs and never extracted.
                return none;
        }
    }

    /**
     * iPhone (GrayKey) records. Apple stores times as seconds or
     * nanoseconds since 2001, so a raw time can't be searched as text — the
     * row number points at the record instead.
     */
    _iosCitationFor(sectionId, it, h) {
        const { s, pack, rowOf, phonesOf, emailsOf } = h;
        switch (sectionId) {
            case 'contacts': {
                const name = s(it.displayName) === '(no name)' ? '' : it.displayName;
                const pairs = [['Name', name]];
                phonesOf(it.phones).forEach(p => pairs.push(['Phone number', p]));
                emailsOf(it.emails).forEach(e => pairs.push(['Email', e]));
                const rowid = rowOf(it.id);
                return pack(pairs, ['AddressBook.sqlitedb'],
                    rowid != null ? { member: 'AddressBook.sqlitedb', table: 'ABPerson', rowid } : null);
            }
            case 'calls': {
                const rowid = rowOf(it.id);
                return pack([['Phone number', it.number]], ['CallHistory.storedata'],
                    rowid != null ? { member: 'CallHistory.storedata', table: 'ZCALLRECORD', rowid } : null);
            }
            case 'sms': {
                const rowid = rowOf(it.id, 'ios-');
                const firstPart = s(it.body).split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
                return pack([
                    ['Message text', firstPart],
                    ['Phone number / Apple ID', it.address],
                ], ['sms.db'], rowid != null ? { member: 'sms.db', table: 'message', rowid } : null);
            }
            case 'accounts': {
                const rowid = rowOf(it.id);
                return pack([
                    ['Account', it.name],
                    ['Account type', it.type],
                ], ['Accounts3.sqlite'], rowid != null ? { member: 'Accounts3.sqlite', table: 'ZACCOUNT', rowid } : null);
            }
            case 'wifi':
                return pack([
                    ['Network name (SSID)', it.ssid],
                    ['Router address (BSSID)', it.bssid],
                ], ['com.apple.wifi.known-networks.plist', 'com.apple.wifi.plist'], null);
            default:
                return { values: [], labels: [], memberHints: [] };
        }
    }

    /** The user pointed VIPER at the extracted folder's new location. */
    relocateSource(importId, newPath) {
        const imp = ((this.data && this.data.imports) || []).find(i => i && i.id === importId);
        if (!imp || !newPath) return;
        imp.sourcePath = newPath;
        this.saveData();
    }

    async pushFlagsToEvidence(extra) {
        if (typeof WarrantFlags === 'undefined') {
            return { success: false, error: 'WarrantFlags shared module not loaded' };
        }
        const active = this.getActiveImport();
        const gk = this._isGrayKey(active);
        return WarrantFlags.pushToEvidence({
            // Mobile Parser: translations of flagged messages (null = original only)
            translation:       (extra && extra.translation) || null,
            caseNumber:        this.caseNumber,
            caseId:            this.caseId,
            moduleSlug:        'cellebrite',
            moduleLabel:       gk ? 'GrayKey Extraction' : 'Cellebrite Extraction',
            moduleFolder:      'Cellebrite',
            bundlePrefix:      'CW',
            evidenceKind:      'warrant-cellebrite',
            iconEmoji:         '📱',
            getActiveImport:   () => this.getActiveImport(),
            resolveFlags:      (imp) => this._resolveFlagged(imp),
            getSubjectInfo:    (imp) => this._buildSubjectInfo(imp),
            getSourceFileName: (imp) => this._sourceFileOf(imp) || imp.deviceLabel || '',
            getSectionConfigs: (imp, resolved) => this._buildSectionConfigs(imp, resolved),
            // Source Validation: find each flagged item in the phone's own databases.
            getSourceSpec:     (imp) => this._sourceSpec(imp),
            getItemCitation:   (sectionId, item, imp) => this._citationFor(imp, sectionId, item),
            // Flagged pictures/videos are copied into the bundle itself.
            prepareBundle:     (ctx) => this._prepareFlagBundle(ctx),
        });
    }

    // ─── Render delegation ──────────────────────────────────────────────

    render() {
        if (this.ui && typeof this.ui.render === 'function') {
            this.ui.render();
            return;
        }
        // Fallback when UI hasn't loaded
        const root = document.getElementById(this.containerId);
        if (root) {
            root.innerHTML = `
                <div class="glass-card p-6 rounded-xl">
                    <div class="text-center text-red-400">
                        <p class="text-lg font-semibold mb-2">Cellebrite UI Not Loaded</p>
                        <p class="text-sm text-gray-400">cellebrite-ui.js failed to load.</p>
                    </div>
                </div>
            `;
        }
    }
}

window.CellebriteModule = CellebriteModule;
