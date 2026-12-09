/**
 * Mobile Parser — adapters
 * ─────────────────────────────────────────────────────────────────────────
 * Turns what the two phone engines store into one record shape, so one
 * list, one source preview and one Flagged page serve all three tools:
 *
 *   Cellebrite UFED (.ufdx)  ┐ CellebriteModule (rows on disk, per surface)
 *   GrayKey / Magnet (.zip)  ┘
 *   DataPilot (CSV / DPX)      DatapilotModule (rows in memory)
 *
 * Pure functions, no DOM, no IPC — loaded in the renderer
 * (window.MobileParserAdapters) and in Node tests (module.exports).
 *
 * Rules kept here:
 *   - Nothing is invented. A value the tool did not store stays empty and
 *     is shown as "no value"; a kind the importer never read is "not
 *     parsed" (count null), which is different from "0 returned".
 *   - Times are shown exactly as the tool stored them, with the basis
 *     named. Anything VIPER worked out (a contact name matched by number,
 *     a converted time) says so.
 *   - The software never judges. Insights are counts with links.
 *
 * Record shape:
 *   { recordId, kind, cells:{col:value}, time:{raw,display,ms,basis,basisLabel}|null,
 *     fields:[[label,value,note?]], raw:{...as stored}, person, personKey,
 *     provenance:{vendor,vendorLabel,chip,sourcePath,extractedPath,locator,member,table,rowid,hints},
 *     flag:{section,key}, search, threadKey?, media?:{...},
 *     src: the engine's own row object (not copied; used for its Source button) }
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.MobileParserAdapters = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const VENDORS = {
        cellebrite: { label: 'Cellebrite', chip: 'CB' },
        graykey:    { label: 'GrayKey (Magnet)', chip: 'GK' },
        datapilot:  { label: 'DataPilot', chip: 'DP' },
    };

    // Left-nav groups, in the order of the layout.
    const GROUPS = [
        { id: 'people',         label: 'People',            hint: 'who is in this phone?',     kinds: ['contact'] },
        { id: 'communications', label: 'Communications',    hint: 'who did they talk to?',     kinds: ['message', 'call'] },
        { id: 'places',         label: 'Places',            hint: 'where were they?',          kinds: ['location', 'wifi'] },
        { id: 'media',          label: 'Media',             hint: 'what pictures and video?',  kinds: ['media'] },
        { id: 'apps',           label: 'App data',          hint: 'what did the apps keep?',   kinds: ['appdata'] },
        { id: 'device',         label: 'Device & accounts', hint: 'what is this device?',      kinds: ['account', 'app'] },
    ];

    // cb / dp = where each engine keeps the kind; *Flag = the engine's flag section.
    const KINDS = {
        contact:  { label: 'Contacts',       one: 'contact',      many: 'contacts',      group: 'people',         cb: 'contacts',  cbFlag: 'contacts',  dp: 'contacts',     dpFlag: 'contacts' },
        message:  { label: 'Messages',       one: 'message',      many: 'messages',      group: 'communications', cb: 'sms',       cbFlag: 'sms',       dp: 'messages',     dpFlag: 'messages' },
        call:     { label: 'Calls',          one: 'call',         many: 'calls',         group: 'communications', cb: 'calls',     cbFlag: 'calls',     dp: 'calls',        dpFlag: 'calls' },
        location: { label: 'Locations',      one: 'location',     many: 'locations',     group: 'places',         cb: 'locations', cbFlag: 'locations', dp: null,           dpFlag: null },
        wifi:     { label: 'Wi-Fi networks', one: 'Wi-Fi network', many: 'Wi-Fi networks', group: 'places',     cb: 'wifi',      cbFlag: 'wifi',      dp: 'wifiNetworks', dpFlag: 'wifiNetworks' },
        media:    { label: 'Photos & media', one: 'media file',   many: 'media files',   group: 'media',          cb: 'media',     cbFlag: 'media',     dp: 'media',        dpFlag: 'media' },
        appdata:  { label: 'App records',    one: 'app record',   many: 'app records',   group: 'apps',           cb: 'appdata',   cbFlag: 'appdata',   dp: 'appRecords',   dpFlag: 'appRecords' },
        account:  { label: 'Accounts',       one: 'account',      many: 'accounts',      group: 'device',         cb: 'accounts',  cbFlag: 'accounts',  dp: null,           dpFlag: null },
        app:      { label: 'Installed apps', one: 'app',          many: 'apps',          group: 'device',         cb: 'apps',      cbFlag: 'apps',      dp: 'apps',         dpFlag: 'apps' },
    };
    const KIND_ORDER = ['contact', 'message', 'call', 'location', 'wifi', 'media', 'appdata', 'account', 'app'];
    const TIMED_KINDS = ['message', 'call', 'location', 'appdata'];

    // List columns per kind (the Source chip is always added last by the UI).
    const COLUMNS = {
        message:  [['when', 'When'], ['dir', 'Dir'], ['person', 'Person'], ['service', 'App'], ['preview', 'Preview']],
        call:     [['when', 'When'], ['dir', 'Dir'], ['person', 'Person'], ['duration', 'Duration']],
        contact:  [['name', 'Name'], ['identifiers', 'Identifiers'], ['accounts', 'Accounts']],
        location: [['when', 'When'], ['lat', 'Lat'], ['lon', 'Lon'], ['accuracy', 'Accuracy'], ['label', 'Label']],
        wifi:     [['ssid', 'SSID'], ['bssid', 'BSSID'], ['security', 'Security'], ['lastSeen', 'Last seen']],
        media:    [['name', 'Name'], ['type', 'Type'], ['created', 'Created'], ['size', 'Size']],
        appdata:  [['when', 'When'], ['app', 'App'], ['category', 'Category'], ['title', 'Title or value'], ['detail', 'Detail']],
        app:      [['name', 'Name'], ['pkg', 'Package or bundle id'], ['version', 'Version']],
        account:  [['service', 'Service'], ['account', 'Account name']],
    };

    // Words the software must never use about a record (BUILD-SPEC §7.1).
    const VERDICT_WORDS = ['suspicious', 'unusual', 'abnormal', 'anomaly', 'anomalies', 'alert', 'red flag', 'flagged by'];

    // ─── small helpers ──────────────────────────────────────────────────
    const str = (v) => (v == null ? '' : String(v));
    const trim = (v) => str(v).trim();
    const baseName = (p) => trim(p).split(/[\\/]/).pop() || '';
    const normPath = (p) => trim(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    const pad = (n) => (n < 10 ? '0' : '') + n;

    function fmtUtc(ms) {
        const n = Number(ms);
        if (!isFinite(n) || n <= 0) return '';
        const d = new Date(n);
        if (isNaN(d.getTime())) return '';
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
    }

    function fmtBytes(n) {
        const v = Number(n);
        if (!isFinite(v) || v < 0) return '';
        if (v < 1024) return `${v} B`;
        const u = ['KB', 'MB', 'GB', 'TB'];
        let x = v / 1024, i = 0;
        while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
        return `${x.toFixed(x < 10 ? 1 : 0)} ${u[i]}`;
    }

    function fmtDuration(sec) {
        if (sec == null || sec === '') return '';
        const s = Number(sec);
        if (!isFinite(s) || s < 0) return '';
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = Math.floor(s % 60);
        return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
    }

    /** A UTC instant stored by VIPER's own reader (Cellebrite / GrayKey surfaces). */
    function utcTime(ms) {
        const n = Number(ms);
        if (!isFinite(n) || n <= 0) return null;
        return { raw: n, display: fmtUtc(n), ms: n, basis: 'utc',
                 basisLabel: 'UTC — stored by VIPER\'s reader as milliseconds since 1970' };
    }

    /** DataPilot keeps the phone's own wall-clock text; VIPER derives the instant. */
    function deviceLocalTime(raw, iso) {
        const r = trim(raw);
        const t = iso ? Date.parse(iso) : NaN;
        if (!r && !isFinite(t)) return null;
        return { raw: r, display: r, ms: isFinite(t) ? t : null, basis: 'device-local',
                 basisLabel: 'Device local time, as stored by DataPilot (no zone in the value)',
                 derivedUtc: isFinite(t) ? fmtUtc(t) : '' };
    }

    /** A time whose form is unknown: shown as stored, never converted. */
    function asStoredTime(v) {
        if (v == null || v === '') return null;
        if (typeof v === 'number') return utcTime(v);
        const s = trim(v);
        if (!s) return null;
        return { raw: s, display: s, ms: null, basis: 'as-stored', basisLabel: 'As stored by the tool (basis not recorded)' };
    }

    function normDir(v) {
        const s = trim(v).toLowerCase();
        if (!s) return '';
        if (/^(out|sent|send|outgoing|outbound|dialed|dialled)/.test(s)) return 'out';
        if (/^(in|recv|received|incoming|inbound)/.test(s)) return 'in';
        if (/^missed/.test(s)) return 'missed';
        return s;
    }
    const DIR_LABEL = { out: '→ out', in: '← in', missed: '✕ missed' };
    const dirLabel = (d) => DIR_LABEL[d] || d;

    /** Last 10 digits — the same matching rule DataPilot's own views use. */
    const phoneKey = (v) => str(v).replace(/[^\d]/g, '').slice(-10);
    function personKeyOf(v) {
        const s = trim(v);
        if (!s) return '';
        const k = phoneKey(s);
        return k.length >= 7 ? 'tel:' + k : 'id:' + s.toLowerCase();
    }

    function preview(text, n) {
        const s = str(text).replace(/\s+/g, ' ').trim();
        return s.length > n ? s.slice(0, n - 1) + '…' : s;
    }

    /** Raw fields as stored, trimmed for display (no huge blobs). */
    function rawOf(obj, skip) {
        const out = {};
        if (!obj || typeof obj !== 'object') return out;
        for (const k of Object.keys(obj)) {
            if (k.startsWith('_') || (skip && skip.includes(k))) continue;
            const v = obj[k];
            if (v == null || v === '') { out[k] = v; continue; }
            if (typeof v === 'object') {
                let s;
                try { s = JSON.stringify(v); } catch (_) { s = String(v); }
                out[k] = s.length > 600 ? s.slice(0, 599) + '…' : s;
            } else {
                const s = String(v);
                out[k] = s.length > 600 ? s.slice(0, 599) + '…' : s;
            }
        }
        return out;
    }

    function searchText(cells, extra) {
        return (Object.keys(cells).map(k => str(cells[k])).join(' ') + ' ' + str(extra)).toLowerCase();
    }

    // ─── extraction summaries ───────────────────────────────────────────

    function summarizeCellebrite(imp) {
        if (!imp || !imp.id) return null;
        const vendor = imp.sourceTool === 'graykey' ? 'graykey' : 'cellebrite';
        const c = imp.counts || {};
        const n = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
        const counts = {
            contact: n(c.contacts), message: n(c.sms), call: n(c.calls), location: n(c.locations),
            wifi: n(c.wifi), media: n(c.media), appdata: n(c.appdata), account: n(c.accounts), app: n(c.apps),
        };
        const sourcePath = vendor === 'graykey'
            ? (imp.originalSourcePath || (imp.graykey && imp.graykey.sourcePath) || '')
            : (imp.originalUfdxPath || imp.ufdxPath || '');
        const label = trim(imp.deviceLabel) || baseName(sourcePath) || 'Phone extraction';
        return {
            id: 'cb:' + imp.id, engine: 'cellebrite', engineImportId: imp.id,
            vendor, vendorLabel: VENDORS[vendor].label, chip: VENDORS[vendor].chip,
            platform: imp.platform || (vendor === 'cellebrite' ? 'android' : ''),
            platformBasis: imp.platform ? 'recorded at import' : 'Cellebrite imports read by VIPER are Android file systems',
            label, importedAt: imp.createdAt || null, status: imp.status || '',
            counts, sourcePath, extractedPath: imp.sourcePath || imp.extractedDir || '',
            sourceMode: imp.sourceMode || '', evidenceTag: imp.evidenceTag || '',
            noteKey: vendor + '|' + (normPath(sourcePath) || imp.id),
        };
    }

    function summarizeDatapilot(imp) {
        if (!imp || !imp.id) return null;
        const st = imp.stats || {};
        const len = (arr, statKey) => Array.isArray(arr) ? arr.length
            : (typeof st[statKey] === 'number' ? st[statKey] : null);
        const dpx = imp.format === 'dpx';
        const counts = {
            contact: len(imp.contacts, 'contacts'),
            message: len(imp.messages, 'messages'),
            call: len(imp.calls, 'calls'),
            location: null,                          // DataPilot has no location table
            wifi: dpx ? len(imp.wifiNetworks, 'wifiNetworks') : null, // CSV exports carry no Wi-Fi list
            media: Array.isArray(imp.media) ? imp.media.length
                : ((typeof st.photos === 'number' || typeof st.videos === 'number') ? (st.photos || 0) + (st.videos || 0) : null),
            account: null,                           // no accounts table in either format
            appdata: dpx ? len(imp.appRecords, 'appRecords') : null, // DPX app data entities; CSV exports carry none VIPER reads
            app: len(imp.apps, 'apps'),
        };
        const di = imp.deviceInfo || {};
        const devName = [trim(di.make), trim(di.model)].filter(Boolean).join(' ');
        const sourcePath = imp.sourcePath || imp.folderPath || '';
        const label = trim(imp.label) || trim(imp.deviceName) || devName || trim(imp.fileName) || baseName(sourcePath) || 'DataPilot export';
        return {
            id: 'dp:' + imp.id, engine: 'datapilot', engineImportId: imp.id,
            vendor: 'datapilot', vendorLabel: VENDORS.datapilot.label, chip: VENDORS.datapilot.chip,
            platform: '', platformBasis: 'DataPilot does not record the platform in a field VIPER reads',
            label, importedAt: imp.importedAt || null, status: '', format: dpx ? 'DPX' : 'CSV',
            counts, sourcePath, extractedPath: imp.folderPath || '',
            sourceMode: 'referenced', evidenceTag: '',
            noteKey: 'datapilot|' + (normPath(imp.folderPath || sourcePath) || imp.id),
        };
    }

    /** 'imported' | 'zero' | 'not-parsed' for one kind of one extraction. */
    function coverage(summary, kind) {
        const n = summary && summary.counts ? summary.counts[kind] : null;
        if (n == null) return { state: 'not-parsed', count: null };
        if (n === 0) return { state: 'zero', count: 0 };
        return { state: 'imported', count: n };
    }

    function emptyStateText(kind, state) {
        const k = KINDS[kind] || { label: kind };
        if (state === 'not-parsed') return `The importer did not parse ${k.label} for this extraction.`;
        return `No ${k.label} records were imported. The parser returned none. This does not mean the device had none.`;
    }

    // ─── Cellebrite / GrayKey records ───────────────────────────────────

    function _cbLocator(cite, fallbackHints) {
        const r = cite && cite.record;
        const hints = (cite && cite.memberHints && cite.memberHints.length) ? cite.memberHints : (fallbackHints || []);
        if (r && r.rowid != null) {
            const member = r.member || hints[0] || '';
            return { locator: `${member ? member + ' › ' : ''}${r.table || 'table'} › row ${r.rowid}`, member, table: r.table || '', rowid: r.rowid, hints };
        }
        if (hints.length) return { locator: `${hints.join(' or ')} (row not recorded by the reader)`, member: hints[0], table: '', rowid: null, hints };
        return { locator: 'Exact location not recorded by the reader', member: '', table: '', rowid: null, hints: [] };
    }

    function cellebriteRecords(kind, data, ctx) {
        ctx = ctx || {};
        const sum = ctx.summary || {};
        const cite = typeof ctx.citationFor === 'function' ? ctx.citationFor : () => null;
        const prov = (loc) => Object.assign({
            vendor: sum.vendor || 'cellebrite', vendorLabel: sum.vendorLabel || 'Cellebrite', chip: sum.chip || 'CB',
            sourcePath: sum.sourcePath || '', extractedPath: sum.extractedPath || '',
        }, loc);
        const out = [];
        if (!data) return out;

        if (kind === 'contact') {
            for (const c of (data.contacts || [])) {
                if (!c) continue;
                const name = trim(c.displayName) === '(no name)' ? '' : trim(c.displayName);
                const phones = (c.phones || []).map(p => trim(p && p.number != null ? p.number : p)).filter(Boolean);
                const emails = (c.emails || []).map(e => trim(e && e.address != null ? e.address : e)).filter(Boolean);
                const cells = { name, identifiers: phones.concat(emails).join(', '), accounts: [c.accountType, c.accountName].map(trim).filter(Boolean).join(' · ') };
                out.push({
                    recordId: 'contact:' + c.id, kind, cells, time: null, src: c,
                    fields: [['Name', name], ['Phone numbers', phones.join(', ')], ['Email addresses', emails.join(', ')],
                             ['Account type', trim(c.accountType)], ['Account name', trim(c.accountName)], ['Starred', c.starred ? 'Yes' : '']],
                    raw: rawOf(c), person: name || phones[0] || emails[0] || '', personKey: personKeyOf(phones[0] || emails[0] || name),
                    provenance: prov(_cbLocator(cite('contacts', c))),
                    flag: { section: 'contacts', key: String(c.id) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'message') {
            for (const m of (data.messages || [])) {
                if (!m) continue;
                const time = utcTime(m.timestamp);
                const dir = normDir(m.direction);
                const body = str(m.body || m.subject);
                const att = (m.attachments || []).length;
                const person = trim(m.contactName) || trim(m.address);
                const service = trim(m.app) || trim(m.kind).toUpperCase();
                const shown = body ? preview(body, 140) : (trim(m.contentType) ? `(${trim(m.contentType)}, no text stored)` : '');
                const cells = { when: time ? time.display : '', dir: dirLabel(dir), person, service,
                                preview: shown + (att ? ` [${att} attachment${att === 1 ? '' : 's'}]` : '') };
                const pKey = trim(m.personKey) || personKeyOf(m.address || m.contactName);
                const fields = [['Direction', dirLabel(dir)], ['Address', trim(m.address)], ['Contact name', trim(m.contactName)],
                             ['Type', trim(m.kind)], ['Subject', trim(m.subject)], ['Text', body], ['Attachments', att ? String(att) : '']];
                for (const f of (Array.isArray(m.fields) ? m.fields : [])) if (Array.isArray(f)) fields.push([str(f[0]), trim(f[1]), str(f[2] || '')]);
                if (time && Array.isArray(m.fields)) fields.push(['Time (UTC)', time.display, 'Converted to UTC by VIPER from the value stored in the database (shown above, as stored)']);
                out.push({
                    recordId: 'message:' + m.id, kind, cells, time, src: m, threadKey: m.threadId != null ? 'thread:' + m.threadId : pKey,
                    text: body, dir, attachments: att, threadTitle: trim(m.app) ? trim(m.threadName) : '',
                    fields,
                    raw: rawOf(m, ['fields']), person, personKey: pKey,
                    provenance: prov(_cbLocator(cite('sms', m), m.source ? [m.source] : [])),
                    flag: { section: 'sms', key: String(m.id) },
                    search: searchText(cells, body),
                });
            }
        } else if (kind === 'call') {
            for (const c of (data.calls || [])) {
                if (!c) continue;
                const time = utcTime(c.timestamp);
                const dir = normDir(c.direction || c.type);
                const person = trim(c.contactName) || trim(c.number);
                const cells = { when: time ? time.display : '', dir: dirLabel(dir), person, duration: fmtDuration(c.duration) };
                out.push({
                    recordId: 'call:' + c.id, kind, cells, time, src: c,
                    fields: [['Direction', dirLabel(dir)], ['Call type', trim(c.type)], ['Number', trim(c.number)], ['Contact name', trim(c.contactName)],
                             ['Duration (seconds, as stored)', c.duration == null ? '' : String(c.duration)], ['SIM slot', trim(c.simSlot)]],
                    raw: rawOf(c), person, personKey: personKeyOf(c.number || c.contactName),
                    provenance: prov(_cbLocator(cite('calls', c), data.source ? [data.source] : [])),
                    flag: { section: 'calls', key: String(c.id) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'account') {
            for (const a of (data.accounts || [])) {
                if (!a) continue;
                const cells = { service: trim(a.type), account: trim(a.name) };
                out.push({
                    recordId: 'account:' + a.id, kind, cells, time: null, src: a,
                    fields: [['Service', trim(a.type)], ['Account name', trim(a.name)], ['Previous name', trim(a.previousName)]],
                    raw: rawOf(a), person: trim(a.name), personKey: personKeyOf(a.name),
                    provenance: prov(_cbLocator(cite('accounts', a))),
                    flag: { section: 'accounts', key: String(a.id) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'wifi') {
            for (const w of (data.networks || [])) {
                if (!w) continue;
                const key = `${w.ssid || ''}::${w.bssid || ''}`;
                const seen = w.lastConnected != null ? w.lastConnected : w.lastSeen;
                const t = typeof seen === 'number' ? utcTime(seen) : asStoredTime(seen);
                const cells = { ssid: trim(w.ssid), bssid: trim(w.bssid), security: trim(w.security), lastSeen: t ? t.display : '' };
                out.push({
                    recordId: 'wifi:' + key, kind, cells, time: null, src: w,
                    fields: [['SSID', trim(w.ssid)], ['BSSID', trim(w.bssid)], ['Security', trim(w.security)],
                             ['Hidden network', w.hidden === true ? 'Yes' : w.hidden === false ? 'No' : ''],
                             ['Password stored', w.preSharedKeyPresent === true ? 'A password is stored (not shown)' : ''],
                             ['Added by', trim(w.creatorName)]],
                    raw: rawOf(w, ['preSharedKey', 'password']), person: '', personKey: '',
                    provenance: prov(_cbLocator(cite('wifi', w))),
                    flag: { section: 'wifi', key },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'location') {
            const num = (v) => (typeof v === 'number' && isFinite(v) ? v : (v != null && v !== '' && isFinite(+v) ? +v : null));
            const push = (o, isVisit) => {
                const lat = num(o.lat), lng = num(o.lng != null ? o.lng : o.lon);
                if (lat == null || lng == null) return;
                const t0 = isVisit ? o.start : o.t;
                const time = utcTime(t0);
                const key = isVisit
                    ? `v:${o.start != null ? o.start : ''}:${lat.toFixed(5)},${lng.toFixed(5)}`
                    : `p:${o.t != null ? o.t : ''}:${lat.toFixed(5)},${lng.toFixed(5)}`;
                const label = isVisit ? ('Visit' + (trim(o.place) ? ' · ' + trim(o.place) : '')) : 'Point';
                const acc = num(o.accuracy);
                const cells = { when: time ? time.display : '', lat: lat.toFixed(6), lon: lng.toFixed(6), accuracy: acc != null ? `${Math.round(acc)} m` : '', label };
                const until = isVisit ? utcTime(o.end) : null;
                const src = isVisit ? 'Local.sqlite (visits)' : (trim(o.source) || '');
                out.push({
                    recordId: 'location:' + key, kind, cells, time, src: o,
                    fields: [['Kind', isVisit ? 'Visit' : 'Point'], ['Latitude', lat.toFixed(6)], ['Longitude', lng.toFixed(6)],
                             ['Accuracy', cells.accuracy], ['Place', isVisit ? trim(o.place) : ''], ['Until', until ? until.display : '']],
                    raw: rawOf(o), person: '', personKey: '',
                    provenance: prov(src ? { locator: `${src} (row not recorded by the reader)`, member: src, table: '', rowid: null, hints: [src] } : _cbLocator(null)),
                    flag: { section: 'locations', key },
                    search: searchText(cells),
                });
            };
            for (const v of (data.visits || [])) if (v) push(v, true);
            for (const p of (data.points || [])) if (p) push(p, false);
        } else if (kind === 'media') {
            for (const m of (data.items || [])) {
                if (!m) continue;
                const created = typeof m.capturedAt === 'number' ? utcTime(m.capturedAt) : asStoredTime(m.capturedAt);
                const modified = typeof m.mtime === 'number' ? utcTime(m.mtime) : asStoredTime(m.mtime);
                const cells = { name: trim(m.filename), type: [trim(m.type), trim(m.category)].filter(Boolean).join(' · '),
                                created: created ? created.display : '', size: fmtBytes(m.size) };
                const la = m.gps ? +(m.gps.lat != null ? m.gps.lat : m.gps.latitude) : NaN;
                const lo = m.gps ? +(m.gps.lon != null ? m.gps.lon : (m.gps.lng != null ? m.gps.lng : m.gps.longitude)) : NaN;
                const zip = baseName(m.sourceZip);
                const entry = trim(m.entryPath || m.rawEntryName);
                out.push({
                    recordId: 'media:' + m.id, kind, cells, time: null, src: m,
                    fields: [['File name', trim(m.filename)], ['Type', trim(m.type)], ['Category', trim(m.category)], ['MIME type', trim(m.mime)],
                             ['Size (bytes, as stored)', m.size == null ? '' : String(m.size)], ['Captured', created ? created.display : ''],
                             ['Modified', modified ? modified.display : ''],
                             ['GPS in the file', isFinite(la) && isFinite(lo) ? `${la.toFixed(5)}, ${lo.toFixed(5)}` : '']],
                    raw: rawOf(m), person: '', personKey: '',
                    provenance: prov(entry ? { locator: `${zip ? zip + ' › ' : ''}${entry}`, member: entry, table: '', rowid: null, hints: [] } : _cbLocator(null)),
                    flag: { section: 'media', key: String(m.id) },
                    media: { engine: 'cellebrite', mediaId: m.id, isImage: /^image\//i.test(str(m.mime)) || /^(image|photo)$/i.test(str(m.type)) },
                    gallery: galleryOf({ type: m.type, mime: m.mime, name: m.filename,
                        taken: m.capturedAt, takenLabel: 'Captured (import index)',
                        takenNote: 'The captured date comes from VIPER\'s import index, converted with the importing computer\'s time zone. The EXIF panel below shows the value stored in the file.',
                        modified: m.mtime, modifiedLabel: 'File modified (as recorded in the dump)', width: m.width, height: m.height }),
                    search: searchText(cells, entry),
                });
            }
        } else if (kind === 'app') {
            const seen = new Set();
            const list = [].concat(data.apps || [], data.extras || []);
            for (const a of list) {
                const pkg = a && trim(a.packageName);
                if (!pkg || seen.has(pkg)) continue;
                seen.add(pkg);
                const inst = typeof a.installedAt === 'number' ? utcTime(a.installedAt) : asStoredTime(a.installedAt);
                const state = a.__extraOnDisk ? 'On disk only (not in the installed-apps list)' : (a.hasDataOnDisk ? 'Installed · app data on the phone' : 'Installed');
                const cells = { name: trim(a.displayName) || pkg, pkg, version: trim(a.version) };
                const src = trim(data.source);
                out.push({
                    recordId: 'app:' + pkg, kind, cells, time: null, src: a,
                    fields: [['Name', trim(a.displayName)], ['Package or bundle id', pkg], ['Version', trim(a.version)],
                             ['Installed', inst ? inst.display : ''], ['State', state]],
                    raw: rawOf(a), person: '', personKey: '',
                    provenance: prov(src ? { locator: `${src} (row not recorded by the reader)`, member: src, table: '', rowid: null, hints: [src] } : _cbLocator(null)),
                    flag: { section: 'apps', key: pkg },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'appdata') {
            for (const r of (data.records || [])) {
                if (!r || r.id == null || r.id === '') continue;
                const time = utcTime(r.timestamp);
                const title = trim(r.title), url = trim(r.url), text = trim(r.text);
                const head = title || url || text;
                const detail = head === title && url ? url : (text && text !== head ? text : '');
                const cells = { when: time ? time.display : '', app: trim(r.app), category: trim(r.category), title: preview(head, 200), detail: preview(detail, 200) };
                const fields = [['App', trim(r.app)], ['Package or bundle id', trim(r.appId)], ['Category', trim(r.category)]];
                for (const f of (Array.isArray(r.fields) ? r.fields : [])) if (Array.isArray(f)) fields.push([str(f[0]), trim(f[1]), str(f[2] || '')]);
                if (time) fields.push([(trim(r.timeLabel) || 'Time') + ' (UTC)', time.display, trim(r.timeNote) || 'Converted to UTC by VIPER from the value stored in the database (shown above, as stored)']);
                const member = trim(r.member);
                const loc = (member || r.table) ? _cbLocator({ record: { member, table: trim(r.table), rowid: r.rowid != null ? r.rowid : null }, memberHints: member ? [member] : [] })
                    : _cbLocator(null);
                out.push({
                    recordId: 'appdata:' + r.id, kind, cells, time, src: r,
                    category: trim(r.category),
                    fields, raw: rawOf(r, ['fields']), person: '', personKey: '',
                    provenance: prov(loc),
                    flag: { section: 'appdata', key: String(r.id) },
                    search: searchText(cells, text + ' ' + url + ' ' + trim(r.appId)),
                });
            }
        }
        return out;
    }

    /** Importer notes for one Cellebrite surface (its `errors`), as given. */
    function cellebriteNotes(kind, data) {
        if (!data || !Array.isArray(data.errors)) return [];
        return data.errors.map(e => trim(typeof e === 'string' ? e : (e && (e.message || e.error)) || JSON.stringify(e))).filter(Boolean)
            .map(text => ({ kind, text }));
    }

    // ─── DataPilot records ──────────────────────────────────────────────

    function _dpContactIndex(imp) {
        const map = new Map();
        for (const c of ((imp && imp.contacts) || [])) {
            for (const p of (c.phones || [])) {
                const k = phoneKey(p && p.number != null ? p.number : p);
                if (k && !map.has(k)) map.set(k, trim(c.name));
            }
        }
        return map;
    }

    function datapilotRecords(kind, imp, ctx) {
        ctx = ctx || {};
        const sum = ctx.summary || summarizeDatapilot(imp) || {};
        const cite = typeof ctx.citationFor === 'function' ? ctx.citationFor : () => null;
        const out = [];
        if (!imp) return out;
        const dpx = imp.format === 'dpx';
        const prov = (section, rec) => {
            const c = cite(section, rec) || {};
            const hints = (c.memberHints && c.memberHints.length) ? c.memberHints : [];
            const no = rec && rec.no != null ? ` · DataPilot record no. ${rec.no}` : '';
            return {
                vendor: 'datapilot', vendorLabel: 'DataPilot', chip: 'DP',
                sourcePath: sum.sourcePath || '', extractedPath: sum.extractedPath || '',
                locator: (hints.length ? hints.join(' or ') : (dpx ? 'dptData.db' : 'DataPilot export')) + no,
                member: hints[0] || '', table: '', rowid: null, hints,
                citeValues: (c.values || []).map((v, i) => [(c.labels || [])[i] || '', v]),
            };
        };
        const byPhone = (kind === 'message' || kind === 'call') ? _dpContactIndex(imp) : null;
        const matched = (addr) => (byPhone && phoneKey(addr)) ? (byPhone.get(phoneKey(addr)) || '') : '';

        if (kind === 'contact') {
            for (const c of (imp.contacts || [])) {
                if (!c) continue;
                const phones = (c.phones || []).map(p => trim(p && p.number != null ? p.number : p)).filter(Boolean);
                const emails = (c.emails || []).map(e => trim(e && e.address != null ? e.address : e)).filter(Boolean);
                const cells = { name: trim(c.name), identifiers: phones.concat(emails).join(', '), accounts: [c.accountType, c.accountName].map(trim).filter(Boolean).join(' · ') };
                out.push({
                    recordId: 'contact:' + (trim(c.uuid) || c.no), kind, cells, time: null, src: c,
                    fields: [['Name', trim(c.name)], ['Phone numbers', phones.join(', ')], ['Email addresses', emails.join(', ')],
                             ['Account type', trim(c.accountType)], ['Account name', trim(c.accountName)], ['Deleted (as marked by DataPilot)', c.deleted ? 'Yes' : '']],
                    raw: rawOf(c), person: trim(c.name) || phones[0] || '', personKey: personKeyOf(phones[0] || emails[0] || c.name),
                    provenance: prov('contacts', c),
                    flag: { section: 'contacts', key: String(c.no) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'message') {
            for (const m of (imp.messages || [])) {
                if (!m) continue;
                const time = deviceLocalTime(m.timestamp, m.timestampIso);
                const dir = normDir(m.direction);
                const name = matched(m.address);
                const body = str(m.text || m.subject);
                const att = (m.attachments || []).length;
                const person = name || trim(m.address);
                const cells = { when: time ? time.display : '', dir: dirLabel(dir === 'unknown' ? '' : dir), person,
                                service: trim(m.app || m.service), preview: preview(body, 140) + (att ? ` [${att} attachment${att === 1 ? '' : 's'}]` : '') };
                out.push({
                    recordId: 'message:' + (trim(m.uid) || m.no), kind, cells, time, src: m,
                    threadKey: m.chatUuid ? 'chat:' + m.chatUuid : personKeyOf(m.address),
                    threadTitle: trim(m.chatTitle),
                    text: body, dir: dir === 'unknown' ? '' : dir, attachments: att,
                    fields: [['Direction', dirLabel(dir)], ['Address', trim(m.address)],
                             ['Contact name', name, name ? 'matched by VIPER on the last 10 digits of the number' : ''],
                             ['Chat (as named by DataPilot)', trim(m.chatTitle)], ['Chat style', trim(m.chatStyle)],
                             ['Subject', trim(m.subject)], ['Text', body], ['Read', m.isRead === true ? 'Yes' : m.isRead === false ? 'No' : ''],
                             ['Deleted (as marked by DataPilot)', m.isDeleted ? 'Yes' : ''], ['Attachments', att ? String(att) : '']],
                    raw: rawOf(m), person, personKey: personKeyOf(m.address),
                    provenance: prov('messages', m),
                    flag: { section: 'messages', key: trim(m.uid) },
                    search: searchText(cells, body + ' ' + str(m.address)),
                });
            }
        } else if (kind === 'call') {
            for (const c of (imp.calls || [])) {
                if (!c) continue;
                const time = deviceLocalTime(c.timestamp, c.timestampIso);
                const dir = normDir(c.direction);
                const name = trim(c.name) || matched(c.number);
                const person = name || trim(c.number);
                const cells = { when: time ? time.display : '', dir: dirLabel(dir === 'unknown' ? '' : dir), person, duration: fmtDuration(c.duration) };
                out.push({
                    recordId: 'call:' + (trim(c.uid) || c.no), kind, cells, time, src: c,
                    fields: [['Direction', dirLabel(dir)], ['Number', trim(c.number)],
                             ['Contact name', name, !trim(c.name) && name ? 'matched by VIPER on the last 10 digits of the number' : ''],
                             ['Duration (seconds, as stored)', c.duration == null ? '' : String(c.duration)], ['Provider', trim(c.provider)],
                             ['Deleted (as marked by DataPilot)', c.isDeleted ? 'Yes' : '']],
                    raw: rawOf(c), person, personKey: personKeyOf(c.number || c.name),
                    provenance: prov('calls', c),
                    flag: { section: 'calls', key: String(c.no) },
                    search: searchText(cells, c.number),
                });
            }
        } else if (kind === 'wifi') {
            for (const w of (imp.wifiNetworks || [])) {
                if (!w) continue;
                const f = w.fields || {};
                const last = f['Last joined (device time)'] || f['Updated at (device time)'] || '';
                const cells = { ssid: trim(w.ssid), bssid: trim(w.bssid), security: trim(f['Security']), lastSeen: trim(last) };
                const fields = [['SSID', trim(w.ssid)], ['BSSID', trim(w.bssid)], ['List', trim(w.list)]];
                for (const k of Object.keys(f)) if (k !== 'List') fields.push([k, trim(f[k])]);
                out.push({
                    recordId: 'wifi:' + (trim(w.uid) || w.no), kind, cells, time: null, src: w,
                    fields, raw: rawOf(w), person: '', personKey: '',
                    provenance: prov('wifiNetworks', w),
                    flag: { section: 'wifiNetworks', key: trim(w.uid) || String(w.no) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'media') {
            const exIdx = (imp.photoExifByHash && typeof imp.photoExifByHash === 'object') ? imp.photoExifByHash : {};
            const exOf = (m) => {
                for (const h of [m.exifHash, m.sha256, m.sha3]) { const k = trim(h).toLowerCase(); if (k && exIdx[k]) return exIdx[k]; }
                return null;
            };
            for (const m of (imp.media || [])) {
                if (!m) continue;
                const ex = exOf(m);
                const created = asStoredTime(m.dateTaken || m.lastModified);
                const cells = { name: trim(m.fileName), type: trim(m.mediaType || m.kind), created: created ? created.display : '', size: fmtBytes(m.sizeBytes) };
                const rel = trim(m.previewPath || m.fileSystemPath);
                const isImage = m.mediaType === 'photo' || m.mediaType === 'thumbnail';
                out.push({
                    recordId: 'media:' + (trim(m.sha256) || m.no), kind, cells, time: null, src: m,
                    fields: [['File name', trim(m.fileName)], ['Type', trim(m.mediaType)], ['Path on the phone', trim(m.sourcePath || m.fileSystemPath)],
                             ['Size (bytes, as stored)', m.sizeBytes == null ? '' : String(m.sizeBytes)], ['Date taken (as stored)', trim(m.dateTaken)],
                             ['Last modified (as stored)', trim(m.lastModified)], ['SHA-256', trim(m.sha256)], ['MD5', trim(m.md5)],
                             ['Deleted (as marked by DataPilot)', m.isDeleted ? 'Yes' : '']],
                    raw: rawOf(m), person: '', personKey: '',
                    provenance: prov('media', m),
                    flag: { section: 'media', key: trim(m.sha256) || String(m.no) },
                    media: { engine: 'datapilot', relPath: isImage ? rel : '', isImage: isImage && !!rel,
                             thumbPath: isImage ? rel : (/\.(jpe?g|png|gif|webp|bmp)$/i.test(trim(m.previewPath)) ? trim(m.previewPath) : ''),
                             filePath: trim(m.fileSystemPath) },
                    gallery: galleryOf({ type: m.mediaType || m.kind, name: m.fileName,
                        taken: (ex && (ex.imageTakenDate || ex.dateTaken)) || m.dateTaken || '', takenLabel: 'Date taken (as listed by DataPilot)',
                        modified: m.lastModified, modifiedLabel: 'Last modified (as listed by DataPilot)',
                        dimension: ex && ex.dimension, exifDp: ex }),
                    search: searchText(cells, m.sha256),
                });
            }
        } else if (kind === 'app') {
            for (const a of (imp.apps || [])) {
                if (!a) continue;
                const cells = { name: trim(a.displayName) || trim(a.appId), pkg: trim(a.appId), version: trim(a.version) };
                out.push({
                    recordId: 'app:' + (trim(a.appId) || a.no), kind, cells, time: null, src: a,
                    fields: [['Name', trim(a.displayName)], ['Package or bundle id', trim(a.appId)], ['Version', trim(a.version)],
                             ['Private (as marked by DataPilot)', a.isPrivate ? 'Yes' : '']],
                    raw: rawOf(a, ['iconPath']), person: '', personKey: '',
                    provenance: prov('apps', a),
                    flag: { section: 'apps', key: String(a.no) },
                    search: searchText(cells),
                });
            }
        } else if (kind === 'appdata') {
            for (const r of (imp.appRecords || [])) {
                if (!r) continue;
                const f = (r.fields && typeof r.fields === 'object') ? r.fields : {};
                const keys = Object.keys(f);
                const tk = trim(r._timeKey);
                const rawT = tk ? str(f[tk]).split('\n')[0].trim() : '';
                let time = null;
                if (r.time) {
                    const ms = Date.parse(r.time);
                    if (/\(UTC\)/i.test(tk) || !rawT) {
                        time = isFinite(ms) ? utcTime(ms) : null;
                        if (time) {
                            time.raw = rawT || r.time;
                            time.basisLabel = /\(UTC\)/i.test(tk) ? 'UTC — DataPilot marks this field "(UTC)"' : 'UTC — worked out by VIPER\'s DataPilot reader from the device-local time';
                        }
                    } else time = deviceLocalTime(rawT, r.time);
                }
                const title = dpAppRecordTitle(r);
                const urlKey = keys.find(k => /^url$/i.test(k) && trim(f[k]));
                const url = urlKey ? str(f[urlKey]).split('\n')[0].trim() : '';
                const firstOther = keys.map(k => str(f[k]).split('\n')[0].trim())
                    .find(x => x && x !== title && x !== rawT && !/^\d+$/.test(x) && !/^Local Path:/i.test(x)) || '';
                const detail = url && url !== title ? url : firstOther;
                const cells = { when: time ? time.display : '', app: trim(r.app), category: trim(r.group), title: preview(title, 200), detail: preview(detail, 200) };
                const fields = [['App', trim(r.app)], ['Category (DataPilot group)', trim(r.group)]];
                for (const k of keys) fields.push([k, str(f[k]), k === tk ? 'the time VIPER uses for this record' : '']);
                out.push({
                    recordId: 'appdata:' + (trim(r.uid) || r.no), kind, cells, time, src: r,
                    category: trim(r.group),
                    fields, raw: rawOf(r, ['fields']), person: '', personKey: '',
                    provenance: prov('appRecords', r),
                    flag: { section: 'appRecords', key: trim(r.uid) || String(r.no) },
                    search: searchText(cells, keys.map(k => str(f[k])).join(' ')),
                });
            }
        }
        return out;
    }

    /** The line that names a DataPilot app data record (same order as DataPilot's own Artifacts view). */
    function dpAppRecordTitle(r) {
        const f = (r && r.fields) || {};
        const keys = Object.keys(f);
        const pick = (re) => { const k = keys.find(x => re.test(x) && str(f[x]).trim()); return k ? str(f[k]) : ''; };
        const v = pick(/^title\d*$/i) || pick(/^(search|query)$/i) || pick(/^url$/i) || pick(/^snippet$/i) ||
            pick(/^(note|counterparty|username|name|account)$/i) ||
            (f.Latitude && f.Longitude ? f.Latitude + ', ' + f.Longitude : '') ||
            keys.map(k => str(f[k])).find(x => x && !/^\d+$/.test(x) && !/^Local Path:/i.test(x)) || '';
        return str(v).split('\n')[0].trim().slice(0, 160) || ((r && r.group) || 'App record');
    }

    // ─── device summary ─────────────────────────────────────────────────

    const FIELD_LABELS = {
        make: 'Make', model: 'Model', serial: 'Serial', imei: 'IMEI', iccid: 'ICCID', androidVersion: 'Android version',
        iosVersion: 'iOS version', osVersion: 'OS version', buildFingerprint: 'Build fingerprint', fbeStatus: 'File-based encryption',
        securityPatch: 'Security patch', chipset: 'Chipset', platform: 'Platform', carrier: 'Carrier', firmware: 'Firmware',
        clockUtc: 'Device clock (UTC)', clockLocal: 'Device clock (local)', timeZone: 'Time zone', phoneNumber: 'Phone number',
        deviceName: 'Device name', productType: 'Product type', udid: 'UDID', ecid: 'ECID', mdn: 'MDN',
        tool: 'Extraction tool', version: 'Tool version', date: 'Extraction date', examiner: 'Examiner',
        caseNumber: 'Case number (in the extraction)', evidenceNumber: 'Evidence number (in the extraction)', type: 'Extraction type',
    };
    const humanize = (k) => FIELD_LABELS[k] || String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());

    function _flatFields(obj, prefix) {
        const out = [];
        if (!obj || typeof obj !== 'object') return out;
        for (const k of Object.keys(obj)) {
            if (k.startsWith('_')) continue;
            const v = obj[k];
            let s;
            if (v == null || v === '' || v === 'unknown') s = '';
            else if (Array.isArray(v)) s = v.map(x => (x && typeof x === 'object') ? JSON.stringify(x) : str(x)).filter(Boolean).join(', ');
            else if (typeof v === 'object') continue;
            else s = str(v).trim();
            out.push({ label: (prefix ? prefix + ' ' : '') + humanize(k), value: s, state: s ? 'value' : (v === 'unknown' ? 'not available' : 'no value') });
        }
        return out;
    }

    /** Device fields; each says 'value', 'no value' or 'not available'. */
    function deviceFields(summary, src) {
        if (!summary) return [];
        if (summary.engine === 'cellebrite') {
            const d = (src && src.device) || {};
            return _flatFields(d).concat(_flatFields((src && src.extraction) || {}));
        }
        return _flatFields(src || {});
    }

    // ─── activity + insights ────────────────────────────────────────────

    /** Calendar day of a record, in the basis it was stored in. */
    function dayOf(rec) {
        const t = rec && rec.time;
        if (!t) return '';
        if (t.basis === 'utc' && t.ms) return fmtUtc(t.ms).slice(0, 10);
        const s = str(t.raw);
        let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
        if (m) return `${m[1]}-${m[2]}-${m[3]}`;
        return '';
    }

    /** { days:[{day, counts:{kind:n}, total}], untimed, basis } sorted by day. */
    function activityByDay(recordsByKind) {
        const map = new Map();
        let untimed = 0;
        const bases = new Set();
        for (const kind of Object.keys(recordsByKind || {})) {
            for (const r of (recordsByKind[kind] || [])) {
                const d = dayOf(r);
                if (!d) { untimed++; continue; }
                bases.add(r.time.basis);
                let b = map.get(d);
                if (!b) { b = { day: d, counts: {}, total: 0 }; map.set(d, b); }
                b.counts[kind] = (b.counts[kind] || 0) + 1;
                b.total++;
            }
        }
        const days = Array.from(map.values()).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
        return { days, untimed, bases: Array.from(bases) };
    }

    function basisWords(bases) {
        const b = bases || [];
        if (!b.length) return 'no usable times';
        if (b.length > 1) return 'mixed bases (UTC and device local)';
        return b[0] === 'utc' ? 'UTC days' : b[0] === 'device-local' ? 'device-local days, as stored' : 'days as stored';
    }

    /**
     * Neutral annotations for one list. Each: { id, title, text, how, action }
     * where action is { type:'person', personKey, label } or { type:'all' }.
     * Templates follow BUILD-SPEC §7.2 (starter catalog); no thresholds.
     */
    function insightsFor(kind, records, summary, notes) {
        const out = [];
        const K = KINDS[kind];
        if (!K) return out;
        const n = (records || []).length;
        const cov = coverage(summary, kind);
        if (cov.state === 'not-parsed') {
            out.push({ id: 'coverage', title: 'Coverage', text: emptyStateText(kind, 'not-parsed') + ' That is not the same as no such data on the device.',
                       how: 'From the kinds the importer for this extraction reads.', action: null });
            return out;
        }
        if (!n) {
            out.push({ id: 'coverage', title: 'Coverage', text: `0 ${K.many} were parsed from this extraction. That is not the same as no ${K.many} on the device.`,
                       how: 'Count of records the importer returned.', action: null });
        }
        if (n && TIMED_KINDS.includes(kind)) {
            const act = activityByDay({ [kind]: records });
            if (act.days.length) {
                const first = act.days[0].day, last = act.days[act.days.length - 1].day;
                const counted = n - act.untimed;
                out.push({
                    id: 'span', title: 'Activity span',
                    text: `${counted} ${counted === 1 ? K.one : K.many} across ${act.days.length} day${act.days.length === 1 ? '' : 's'} (${first} to ${last}).`
                        + (act.untimed ? ` ${act.untimed} ${act.untimed === 1 ? 'has' : 'have'} no usable time and ${act.untimed === 1 ? 'is' : 'are'} not counted.` : ''),
                    how: `Count of records and the first and last calendar day, in ${basisWords(act.bases)}.`,
                    action: { type: 'all', label: `Open all ${n}` },
                });
            }
        }
        if (n && (kind === 'message' || kind === 'call')) {
            const counts = new Map();
            for (const r of records) {
                if (!r.personKey) continue;
                const c = counts.get(r.personKey) || { n: 0, label: r.person };
                c.n++;
                if (!c.label && r.person) c.label = r.person;
                counts.set(r.personKey, c);
            }
            let best = null, bestKey = '';
            for (const [k, v] of counts) if (!best || v.n > best.n) { best = v; bestKey = k; }
            if (best && best.n > 1) {
                out.push({
                    id: 'top', title: 'Most frequent contact',
                    text: `${best.label || 'One identifier'} appears in ${best.n} of ${n} ${K.many}.`,
                    how: 'Count by identifier (last 10 digits of a number, or the address as stored) among the records in this list.',
                    action: { type: 'person', personKey: bestKey, label: `Open these ${best.n}` },
                });
            }
        }
        const kn = (notes || []).filter(x => x.kind === kind);
        if (kn.length) {
            out.push({ id: 'notes', title: 'Import note', text: `${kn.length} importer note${kn.length === 1 ? '' : 's'} for ${K.label}: ` + kn.map(x => x.text).slice(0, 3).join(' · '),
                       how: 'Text recorded by the importer, as given.', action: null });
        }
        return out;
    }

    /** Overview annotations: coverage across all kinds. */
    function overviewInsights(summary) {
        const out = [];
        if (!summary) return out;
        const notParsed = KIND_ORDER.filter(k => coverage(summary, k).state === 'not-parsed').map(k => KINDS[k].label);
        const zero = KIND_ORDER.filter(k => coverage(summary, k).state === 'zero').map(k => KINDS[k].label);
        if (zero.length) out.push({ id: 'zero', title: 'Coverage', text: `0 records were parsed for ${zero.join(', ')}. That is not the same as none on the device.`, how: 'Counts recorded at import.', action: null });
        if (notParsed.length) out.push({ id: 'np', title: 'Coverage', text: `The importer for this extraction does not read ${notParsed.join(', ')}.`, how: 'Kinds the importer reads for this vendor and format.', action: null });
        return out;
    }

    /** Columns that are empty in every row (hidden, with a Show control). */
    function emptyColumns(kind, records) {
        const cols = COLUMNS[kind] || [];
        if (!records || !records.length) return [];
        return cols.map(c => c[0]).filter(key => !records.some(r => trim(r.cells && r.cells[key])));
    }

    /** Message order inside a conversation: time, then the stored value, then import order. */
    function messageOrder(list) {
        const ix = new Map(list.map((r, i) => [r, i]));
        const ms = (r) => (r.time && typeof r.time.ms === 'number' && isFinite(r.time.ms) ? r.time.ms : null);
        return list.slice().sort((a, b) => {
            const x = ms(a), y = ms(b);
            if (x != null && y != null && x !== y) return x - y;
            if ((x == null) !== (y == null)) return x == null ? 1 : -1;
            const ra = str(a.time && a.time.raw), rb = str(b.time && b.time.raw);
            if (ra !== rb) return ra < rb ? -1 : 1;
            return ix.get(a) - ix.get(b);
        });
    }

    /**
     * Group message records into conversations by the tool's thread id (or the
     * other party when the tool recorded no thread). Newest conversation first.
     * Each: { key, label, people, count, records (oldest first), last }.
     */
    function threadsOf(records) {
        const map = new Map();
        for (const r of (records || [])) {
            if (!r || r.kind !== 'message') continue;
            const key = r.threadKey || (r.personKey ? r.personKey : 'none:');
            let t = map.get(key);
            if (!t) { t = { key, records: [] }; map.set(key, t); }
            t.records.push(r);
        }
        const out = [];
        for (const t of map.values()) {
            t.records = messageOrder(t.records);
            // One entry per person (same number in different formats is one person); shown in its most used form.
            const tally = new Map();
            for (const r of t.records) {
                const p = trim(r.person);
                if (!p) continue;
                const k = r.personKey || 'name:' + p.toLowerCase();
                let e = tally.get(k);
                if (!e) { e = { n: 0, forms: new Map() }; tally.set(k, e); }
                e.n++;
                e.forms.set(p, (e.forms.get(p) || 0) + 1);
            }
            t.people = Array.from(tally.values()).sort((a, b) => b.n - a.n)
                .map(e => Array.from(e.forms.entries()).sort((a, b) => b[1] - a[1])[0][0]);
            const peopleLabel = t.people.length > 3 ? `${t.people.slice(0, 3).join(', ')} +${t.people.length - 3}`
                : t.people.length ? t.people.join(', ') : '';
            // The tool's own chat name (DataPilot group chats) leads when it recorded one.
            const titled = t.records.find(r => trim(r.threadTitle));
            t.title = titled ? trim(titled.threadTitle) : '';
            t.label = t.title || peopleLabel || '(no address recorded)';
            t.count = t.records.length;
            t.last = t.records[t.records.length - 1];
            out.push(t);
        }
        const lastMs = (t) => (t.last && t.last.time && typeof t.last.time.ms === 'number' ? t.last.time.ms : -Infinity);
        out.sort((a, b) => (lastMs(b) - lastMs(a)) || (b.count - a.count) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
        return out;
    }

    // ─── media gallery ──────────────────────────────────────────────────

    /** photo | video | audio | other, from the stored type, MIME type or file name. */
    function mediaTypeOf(type, mime, name) {
        const t = trim(type).toLowerCase(), m = trim(mime).toLowerCase();
        const e = (trim(name).toLowerCase().match(/\.([a-z0-9]{2,5})$/) || [])[1] || '';
        if (/^(image|photo|picture|thumbnail)$/.test(t) || /^image\//.test(m)) return 'photo';
        if (/^video$/.test(t) || /^video\//.test(m)) return 'video';
        if (/^audio$/.test(t) || /^audio\//.test(m)) return 'audio';
        if (!t && !m) {
            if (/^(jpe?g|png|gif|webp|bmp|heic|heif|tiff?|dng|avif)$/.test(e)) return 'photo';
            if (/^(mp4|m4v|mov|avi|mkv|webm|3gp)$/.test(e)) return 'video';
            if (/^(mp3|m4a|wav|aac|ogg|flac|opus|amr)$/.test(e)) return 'audio';
        }
        return 'other';
    }

    /**
     * Milliseconds used ONLY to put media in order. A number is an instant; an
     * ISO value with a zone is read as such; a value with no zone is compared
     * as written (its clock digits), never shifted. Unreadable → null.
     */
    function sortableMs(v) {
        if (v == null || v === '') return null;
        if (typeof v === 'number') return isFinite(v) && v > 0 ? v : null;
        const s = trim(v);
        let m = /^(\d{4})[-:/](\d{1,2})[-:/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
        if (m) {
            if (m[7]) { const t = Date.parse(s.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3').replace(' ', 'T')); return isFinite(t) ? t : null; }
            const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
            return isFinite(t) && +m[2] >= 1 && +m[2] <= 12 ? t : null;
        }
        m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i.exec(s);
        if (m) {
            let h = +(m[4] || 0);
            if (m[7]) { const pm = /pm/i.test(m[7]); if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12; }
            const t = Date.UTC(+m[3], +m[1] - 1, +m[2], h, +(m[5] || 0), +(m[6] || 0));
            return isFinite(t) && +m[1] >= 1 && +m[1] <= 12 ? t : null;
        }
        return null;
    }

    /** Gallery facts for one media record (no new values — only what was stored). */
    function galleryOf(o) {
        const tm = sortableMs(o.taken), mm = sortableMs(o.modified);
        const show = (v) => (v == null || v === '' ? '' : typeof v === 'number' ? fmtUtc(v) : trim(v));
        return {
            type: mediaTypeOf(o.type, o.mime, o.name),
            takenMs: tm, takenText: tm == null ? '' : show(o.taken), takenLabel: o.takenLabel || 'Taken', takenNote: trim(o.takenNote),
            modifiedMs: mm, modifiedText: mm == null ? '' : show(o.modified), modifiedLabel: o.modifiedLabel || 'Modified',
            width: Number(o.width) > 0 ? Number(o.width) : null, height: Number(o.height) > 0 ? Number(o.height) : null,
            dimension: trim(o.dimension),
            exifDp: o.exifDp || null,
        };
    }

    const GALLERY_TYPES = ['all', 'photo', 'video', 'other'];
    const GALLERY_BY = { best: 'Taken, else file modified', taken: 'Date taken (EXIF)', modified: 'File modified' };
    const galleryDay = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };

    /**
     * Order media for the gallery.
     *   opts: { by: best|taken|modified, dir: desc|asc, type: all|photo|video|other, q }
     * → { groups:[{ key, label, items:[{ r, ms, basis }] }], counts:{all,photo,video,other}, shown, undated }
     * Items without the chosen date go last in their own group, by name — never guessed.
     */
    function galleryOrder(records, opts) {
        const o = opts || {};
        const by = GALLERY_BY[o.by] ? o.by : 'best';
        const dir = o.dir === 'asc' ? 1 : -1;
        const type = GALLERY_TYPES.includes(o.type) ? o.type : 'all';
        const q = trim(o.q).toLowerCase();
        const counts = { all: 0, photo: 0, video: 0, other: 0 };
        const dated = [], undated = [];
        const nameOf = (r) => trim(r.cells && r.cells.name).toLowerCase();
        (records || []).forEach((r, i) => {
            const g = r && r.gallery;
            if (!g) return;
            if (q && str(r.search).indexOf(q) < 0) return;
            const t = g.type === 'photo' || g.type === 'video' ? g.type : 'other';
            counts.all++; counts[t]++;
            if (type !== 'all' && t !== type) return;
            let ms = null, basis = '';
            if (by !== 'modified' && g.takenMs != null) { ms = g.takenMs; basis = 'taken'; }
            else if (by !== 'taken' && g.modifiedMs != null) { ms = g.modifiedMs; basis = 'modified'; }
            (ms == null ? undated : dated).push({ r, ms, basis, i });
        });
        const byName = (a, b) => (nameOf(a.r) < nameOf(b.r) ? -1 : nameOf(a.r) > nameOf(b.r) ? 1 : a.i - b.i);
        dated.sort((a, b) => ((a.ms - b.ms) * dir) || byName(a, b));
        undated.sort(byName);
        const groups = [];
        for (const it of dated) {
            const key = galleryDay(it.ms);
            const last = groups[groups.length - 1];
            if (last && last.key === key) last.items.push(it);
            else groups.push({ key, label: key, items: [it] });
        }
        if (undated.length) {
            groups.push({ key: '', items: undated,
                label: by === 'taken' ? 'No date taken recorded' : by === 'modified' ? 'No modified date recorded' : 'No date taken or modified recorded' });
        }
        return { groups, counts, shown: dated.length + undated.length, undated: undated.length, by, dir: dir === 1 ? 'asc' : 'desc', type };
    }

    // ─── EXIF (shown when the investigator opens a picture) ─────────────

    const EXIF_SUMMARY = [
        // [label, tag names in order of preference, always shown]
        ['Date taken (DateTimeOriginal)', ['DateTimeOriginal'], true],
        ['Time zone offset (OffsetTimeOriginal)', ['OffsetTimeOriginal', 'OffsetTime'], false],
        ['Digitized (CreateDate)', ['CreateDate', 'DateTimeDigitized'], false],
        ['Changed in the file (ModifyDate)', ['ModifyDate', 'DateTime'], false],
        ['Camera make', ['Make'], true],
        ['Camera model', ['Model'], true],
        ['Pixel size', null, true],
        ['Lens', ['LensModel'], false],
        ['Software', ['Software'], false],
        ['Orientation (stored code)', ['Orientation'], false],
        ['Exposure time', ['ExposureTime'], false],
        ['F-number', ['FNumber'], false],
        ['ISO', ['ISO', 'ISOSpeedRatings'], false],
        ['Focal length', ['FocalLength'], false],
    ];

    /** Read result from the file (main process) → one shape for the UI. */
    function exifFromFile(res) {
        if (!res) return { state: 'error', reason: 'No answer from the reader.' };
        if (res.success === false) return { state: res.locked ? 'locked' : 'error', reason: res.error || 'The file could not be read.' };
        if (res.state === 'not-parsed') return { state: 'not-parsed', reason: res.reason || 'Not parsed for this file type.' };
        if (res.state === 'error') return { state: 'error', reason: res.error || 'The EXIF reader could not read this file.' };
        const groups = Array.isArray(res.groups) ? res.groups : [];
        const find = (names) => {
            for (const n of names) for (const g of groups) for (const t of (g.tags || [])) if (t[0] === n && trim(t[1])) return trim(t[1]);
            return '';
        };
        const w = find(['ExifImageWidth', 'ImageWidth', 'PixelXDimension']), h = find(['ExifImageHeight', 'ImageHeight', 'PixelYDimension']);
        const summary = [];
        for (const [label, names, always] of EXIF_SUMMARY) {
            const v = names ? find(names) : (w && h ? `${w} × ${h}` : '');
            if (v || always) summary.push([label, v]);
        }
        const gps = res.gps && isFinite(+res.gps.lat) && isFinite(+res.gps.lon) ? { lat: +res.gps.lat, lon: +res.gps.lon } : null;
        summary.push(['GPS (decimal degrees)', gps ? `${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}` : '',
            gps ? 'Worked out by VIPER from the degrees, minutes and seconds stored in the file' : '']);
        const tagCount = groups.reduce((n, g) => n + (g.tags || []).length, 0);
        return {
            state: tagCount ? 'read' : 'none', source: 'file',
            sourceLabel: 'Read from the file inside the extraction (read-only)', summary, groups, gps, tagCount,
            truncated: !!res.truncated, bytesRead: Number(res.bytesRead) || 0,
            reason: tagCount ? '' : (res.truncated ? `No EXIF tags were found in the first ${fmtBytes(res.bytesRead)} of the file.` : 'No EXIF tags were found in this file.'),
        };
    }

    /** DataPilot's own EXIF listing (PhotoExif CSV, or DPX tables) → the same shape. */
    function exifFromDataPilot(ex) {
        if (!ex || typeof ex !== 'object') return { state: 'none', source: 'datapilot', summary: [], groups: [], reason: 'DataPilot did not list EXIF for this file.' };
        const raw = ex.raw && typeof ex.raw === 'object' ? ex.raw : null;
        const tags = raw ? Object.keys(raw).map(k => [k, str(raw[k])])
            : Object.keys(ex).filter(k => k !== 'gps' && ex[k] != null && typeof ex[k] !== 'object').map(k => [k, str(ex[k])]);
        const gps = ex.gps && isFinite(+ex.gps.lat) && isFinite(+(ex.gps.lon != null ? ex.gps.lon : ex.gps.lng))
            ? { lat: +ex.gps.lat, lon: +(ex.gps.lon != null ? ex.gps.lon : ex.gps.lng) } : null;
        const summary = [
            ['Date taken', trim(ex.imageTakenDate || ex.dateTaken)],
            ['Camera make', trim(ex.make)],
            ['Camera model', trim(ex.model)],
            ['Pixel size', trim(ex.dimension)],
        ];
        if (trim(ex.software)) summary.push(['Software', trim(ex.software)]);
        if (trim(ex.orientation)) summary.push(['Orientation', trim(ex.orientation)]);
        summary.push(['GPS (decimal degrees)', gps ? `${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}` : '',
            gps ? (raw ? 'Converted to decimal by VIPER from the degrees DataPilot listed' : 'As listed by DataPilot') : '']);
        return {
            state: tags.length || gps ? 'read' : 'none', source: 'datapilot',
            sourceLabel: raw ? 'As listed by DataPilot (PhotoExif report)' : 'As listed by DataPilot (DPX EXIF tables)',
            summary, gps, tagCount: tags.length,
            groups: tags.length ? [{ id: 'datapilot', label: 'As listed by DataPilot', tags }] : [],
            reason: tags.length || gps ? '' : 'DataPilot listed no EXIF values for this file.',
        };
    }

    // ─── connections (hub graph over calls and messages) ────────────────

    const CHANNELS = ['calls', 'sms_mms', 'chat'];
    const CHANNEL_LABEL = { calls: 'Calls', sms_mms: 'SMS / MMS', chat: 'Chat apps' };
    const DAY_MS = 86400000;
    const emptyCounts = () => ({ calls: { in: 0, out: 0, other: 0 }, sms_mms: { in: 0, out: 0, other: 0 }, chat: { in: 0, out: 0, other: 0 } });
    const chTotal = (c) => (c ? c.in + c.out + c.other : 0);

    /** calls | sms_mms | chat. A message whose service is not SMS or MMS is chat; no service recorded → SMS / MMS. */
    function channelOf(rec) {
        if (!rec) return '';
        if (rec.kind === 'call') return 'calls';
        const s = trim(rec.cells && rec.cells.service).toLowerCase();
        return !s || /^(sms|mms|sms\s*\/\s*mms|text)$/.test(s) ? 'sms_mms' : 'chat';
    }

    /** The number or address as the tool stored it on the record. */
    function identifierOf(rec) {
        const s = (rec && rec.src) || {};
        const v = rec && rec.kind === 'call' ? s.number : s.address;
        return trim(v) || trim(rec && rec.person);
    }

    /** Saved contacts by identifier key: every phone number and e-mail of every contact record. */
    function contactIndex(contacts) {
        const map = new Map();
        for (const c of (contacts || [])) {
            if (!c) continue;
            const s = c.src || {};
            const ids = [];
            for (const p of (s.phones || [])) ids.push(trim(p && p.number != null ? p.number : p));
            for (const e of (s.emails || [])) ids.push(trim(e && e.address != null ? e.address : e));
            const name = trim(c.cells && c.cells.name);
            for (const id of ids) {
                const k = personKeyOf(id);
                if (!k) continue;
                const hit = map.get(k);
                if (hit) { if (!hit.rids.includes(c.recordId)) hit.rids.push(c.recordId); if (!hit.name && name) hit.name = name; }
                else map.set(k, { name, rid: c.recordId, rids: [c.recordId] });
            }
        }
        return map;
    }

    function histogramOf(nodes, minMs, maxMs) {
        if (minMs == null) return { bin: 0, start: null, bins: [], unit: '' };
        const d0 = Math.floor(minMs / DAY_MS), d1 = Math.floor(maxMs / DAY_MS);
        const span = d1 - d0 + 1;
        const bin = span <= 400 ? 1 : span <= 2800 ? 7 : 30;
        const bins = new Array(Math.floor((d1 - d0) / bin) + 1).fill(0);
        for (const n of nodes) for (const e of n.events) if (e.ms != null) bins[Math.floor((Math.floor(e.ms / DAY_MS) - d0) / bin)]++;
        return { bin, start: d0 * DAY_MS, bins, unit: bin === 1 ? 'day' : `${bin} days` };
    }

    /**
     * One node per identifier (BUILD-SPEC ConnectionNode) from call and message
     * records; saved = an identifier of a contact record has the same key.
     *   by: { call:[], message:[], contact:[] | undefined (contacts not parsed) }
     * Keys are the list's person keys: the last 10 digits of a number, else the
     * address as stored (lower case). Nothing else is merged.
     */
    function connectionsModel(by) {
        by = by || {};
        const contactsParsed = Array.isArray(by.contact);
        const idx = contactIndex(by.contact);
        const nodes = new Map();
        const records = new Map();
        let noId = 0, untimed = 0, timed = 0, minMs = null, maxMs = null;
        const bases = new Set();
        for (const kind of ['call', 'message']) {
            for (const r of (by[kind] || [])) {
                if (!r) continue;
                const key = r.personKey;
                if (!key) { noId++; continue; }
                const ident = identifierOf(r);
                let n = nodes.get(key);
                if (!n) {
                    const c = idx.get(key) || null;
                    n = { key, identifier: ident, identifiers: [], toolNames: [], saved: contactsParsed ? !!c : null,
                          contactName: c ? c.name : '', contactRid: c ? c.rid : '', contactRids: c ? c.rids.slice() : [],
                          events: [], whole: emptyCounts(), wholeTotal: 0, timed: 0, untimed: 0, firstMs: null, lastMs: null };
                    nodes.set(key, n);
                }
                if (ident && !n.identifiers.includes(ident) && n.identifiers.length < 8) n.identifiers.push(ident);
                const tn = trim(r.person) && trim(r.person) !== ident ? trim(r.person) : '';
                if (tn && !n.toolNames.includes(tn) && n.toolNames.length < 4) n.toolNames.push(tn);
                const ms = r.time && typeof r.time.ms === 'number' && isFinite(r.time.ms) && r.time.ms > 0 ? r.time.ms : null;
                const ch = channelOf(r);
                const dir = r.dir === 'in' || r.dir === 'out' ? r.dir : 'other';
                n.events.push({ ms, ch, dir, rid: r.recordId, kind });
                records.set(r.recordId, r);
                n.whole[ch][dir]++; n.wholeTotal++;
                if (ms == null) { n.untimed++; untimed++; continue; }
                timed++;
                if (r.time.basis) bases.add(r.time.basis);
                if (n.firstMs == null || ms < n.firstMs) n.firstMs = ms;
                if (n.lastMs == null || ms > n.lastMs) n.lastMs = ms;
                if (minMs == null || ms < minMs) minMs = ms;
                if (maxMs == null || ms > maxMs) maxMs = ms;
            }
        }
        const list = Array.from(nodes.values());
        for (const n of list) {
            n.events.sort((a, b) => (a.ms == null ? (b.ms == null ? 0 : 1) : b.ms == null ? -1 : a.ms - b.ms));
            n.timed = n.events.length - n.untimed;
            n.channels = CHANNELS.filter(c => chTotal(n.whole[c]) > 0);
            n.label = n.saved && n.contactName ? n.contactName : (n.identifier || n.key.replace(/^(tel|id):/, ''));
        }
        list.sort((a, b) => b.wholeTotal - a.wholeTotal || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        list.forEach((n, i) => { n.rank = i; });
        return { nodes: list, byKey: nodes, records, timed, untimed, noId, minMs, maxMs, bases: Array.from(bases),
                 contactsParsed, savedCount: list.filter(n => n.saved).length, hist: histogramOf(list, minMs, maxMs) };
    }

    /** Count of timed events with ms <= x (events sorted, timed first). */
    function _upTo(evs, nTimed, x) {
        let lo = 0, hi = nTimed;
        while (lo < hi) { const m = (lo + hi) >> 1; if (evs[m].ms <= x) lo = m + 1; else hi = m; }
        return lo;
    }

    /**
     * Counts per identifier through an as-of instant.
     *   opts: { asOf: ms | null (= whole extraction), windowDays: 0 (cumulative) | n (trailing), includeUntimed }
     * → { rows:[{ n, counts, total, mix, first, last, later, quiet }], shown, possible, asOf, from }
     *   later = first timed contact is after the as-of instant; quiet = earlier contact but none in the window.
     */
    function connectionsAt(model, opts) {
        const o = opts || {};
        const asOf = o.asOf == null ? Infinity : o.asOf;
        const from = o.windowDays > 0 && isFinite(asOf) ? asOf - o.windowDays * DAY_MS : -Infinity;
        const rows = [];
        let shown = 0;
        for (const n of (model ? model.nodes : [])) {
            const hi = _upTo(n.events, n.timed, asOf);
            const lo = from === -Infinity ? 0 : _upTo(n.events, n.timed, from);
            const counts = emptyCounts();
            let total = 0;
            for (let i = lo; i < hi; i++) { const e = n.events[i]; counts[e.ch][e.dir]++; total++; }
            const first = hi > lo ? n.events[lo].ms : null, last = hi > lo ? n.events[hi - 1].ms : null;
            if (o.includeUntimed) for (let i = n.timed; i < n.events.length; i++) { const e = n.events[i]; counts[e.ch][e.dir]++; total++; }
            shown += total;
            rows.push({ n, counts, total, first, last,
                        mix: { calls: chTotal(counts.calls), sms_mms: chTotal(counts.sms_mms), chat: chTotal(counts.chat) },
                        later: n.firstMs != null && n.firstMs > asOf, quiet: total === 0 && n.firstMs != null && n.firstMs <= asOf });
        }
        const possible = model ? model.timed + (o.includeUntimed ? model.untimed : 0) : 0;
        return { rows, shown, possible, asOf: isFinite(asOf) ? asOf : null, from: isFinite(from) ? from : null };
    }

    /** Graph and table filters. They hide; they never remove data. Pinned rows always pass. */
    function connectionsFilter(rows, f) {
        f = f || {};
        const q = trim(f.q).toLowerCase();
        const pins = f.pinned || new Set();
        const min = Math.max(1, Number(f.minVolume) || 1);
        const visible = [];
        let hidden = 0;
        for (const r of (rows || [])) {
            const n = r.n;
            const pass = pins.has(n.key) || (n.wholeTotal >= min && (!f.savedOnly || n.saved === true) && (!f.multi || n.channels.length >= 2)
                && (!q || n.label.toLowerCase().includes(q) || n.identifiers.some(i => i.toLowerCase().includes(q)) || n.toolNames.some(t => t.toLowerCase().includes(q))));
            if (pass) visible.push(r); else hidden++;
        }
        return { visible, hidden };
    }

    /** Monday-start UTC week index of an instant. */
    const weekOf = (ms) => Math.floor((Math.floor(ms / DAY_MS) + 3) / 7);
    const weekStartMs = (w) => (w * 7 - 3) * DAY_MS;

    /** Weekly event counts for one node from week(fromMs) to week(toMs) (at most maxWeeks, the latest kept). */
    function weeklyOf(node, fromMs, toMs, maxWeeks) {
        if (!node || fromMs == null || toMs == null || toMs < fromMs) return { weeks: [], cut: 0 };
        let w0 = weekOf(fromMs);
        const w1 = weekOf(toMs);
        let cut = 0;
        if (maxWeeks && w1 - w0 + 1 > maxWeeks) { cut = w1 - w0 + 1 - maxWeeks; w0 = w1 - maxWeeks + 1; }
        const weeks = [];
        for (let w = w0; w <= w1; w++) weeks.push({ weekStart: fmtUtc(weekStartMs(w)).slice(0, 10), startMs: weekStartMs(w), count: 0 });
        for (let i = 0; i < node.timed; i++) {
            const w = weekOf(node.events[i].ms);
            if (w >= w0 && w <= w1) weeks[w - w0].count++;
        }
        return { weeks, cut };
    }

    /** Time basis words for the play bar. */
    function connectionsBasis(bases) {
        const b = bases || [];
        if (!b.length) return 'time basis unknown';
        if (b.length === 1 && b[0] === 'utc') return 'UTC, as stored by VIPER\'s reader';
        if (b.length === 1 && b[0] === 'device-local') return 'placed by the UTC instant VIPER worked out from DataPilot\'s device-local time';
        return 'mixed: UTC, and UTC worked out from device-local time';
    }

    /** Neutral annotations for the Connections screen (BUILD-SPEC §7 style: count + link). */
    function connectionsInsights(model) {
        const out = [];
        if (!model) return out;
        const n = model.nodes.length;
        if (!n) return out;
        const events = model.timed + model.untimed;
        out.push({ id: 'ids', title: 'Identifiers', action: null,
            text: `${n.toLocaleString()} identifier${n === 1 ? '' : 's'} across ${events.toLocaleString()} call and message record${events === 1 ? '' : 's'}.`
                + (model.contactsParsed ? ` ${model.savedCount.toLocaleString()} match a saved contact.` : ' Contacts were not parsed, so saved or not is unknown.'),
            how: 'One identifier per number (last 10 digits) or address as stored. A saved contact matches when one of its numbers or e-mail addresses has the same key. Nothing else is merged.' });
        const top = model.nodes[0];
        if (top && top.wholeTotal > 1) {
            const parts = CHANNELS.filter(c => chTotal(top.whole[c])).map(c => `${CHANNEL_LABEL[c]} ${chTotal(top.whole[c])}`);
            out.push({ id: 'top', title: 'Most records', text: `${top.label}: ${top.wholeTotal} records (${parts.join(', ')}).`,
                how: 'Count of call and message records per identifier over the whole extraction.',
                action: { type: 'cx-node', key: top.key, label: 'Select in the graph' } });
        }
        if (model.untimed) out.push({ id: 'untimed', title: 'No usable time', action: null,
            text: `${model.untimed.toLocaleString()} record${model.untimed === 1 ? ' has' : 's have'} no usable time and ${model.untimed === 1 ? 'is' : 'are'} not placed on the play bar.`,
            how: 'Records whose stored time VIPER could not read as an instant. They can be included with "Always include them".' });
        if (model.noId) out.push({ id: 'noid', title: 'No identifier', action: null,
            text: `${model.noId.toLocaleString()} record${model.noId === 1 ? ' has' : 's have'} no number or address and ${model.noId === 1 ? 'is' : 'are'} not drawn.`,
            how: 'Calls and messages with an empty number or address field.' });
        return out;
    }

    return {
        CHANNELS, CHANNEL_LABEL, channelOf, contactIndex, connectionsModel, connectionsAt, connectionsFilter, weeklyOf, connectionsBasis, connectionsInsights,
        VENDORS, GROUPS, KINDS, KIND_ORDER, TIMED_KINDS, COLUMNS, VERDICT_WORDS,
        mediaTypeOf, sortableMs, galleryOf, galleryOrder, GALLERY_BY, exifFromFile, exifFromDataPilot,
        fmtUtc, fmtBytes, fmtDuration, utcTime, deviceLocalTime, asStoredTime, normDir, dirLabel, personKeyOf, phoneKey,
        summarizeCellebrite, summarizeDatapilot, coverage, emptyStateText,
        cellebriteRecords, cellebriteNotes, datapilotRecords, deviceFields,
        dayOf, activityByDay, basisWords, insightsFor, overviewInsights, emptyColumns,
        messageOrder, threadsOf,
    };
}));
