/**
 * Mobile Parser — app records, by app and feature (pure logic)
 * ─────────────────────────────────────────────────────────────────────────
 * Groups App records (MobileParserAdapters, kind 'appdata') by the app that
 * kept them, and each app's records by what they are: web history,
 * searches, downloads, bookmarks, notes, maps, device activity, removal
 * records, conversations, other. Builds the models the App records views
 * draw (mp-apps.js):
 *
 *   appsModel      one card per app: features with counts, first / last time
 *   domainsModel   web history grouped by site (domain of the stored address)
 *   searchesModel  search words: stored by the app as searches, or read by
 *                  VIPER from a search page address (said which)
 *   notesModel     notes with folder, state, text as decoded
 *   mapsModel      Maps searches and history (directions, places)
 *   activityModel  device activity on a day timeline: app use intervals
 *                  (start and end as stored; duration = end minus start),
 *                  lock / screen / plugged in / battery, notifications
 *   chatModel      chat-like records grouped by a stored field (named)
 *
 * Rules: nothing is invented (a value not stored stays empty); every time
 * keeps its basis; no verdict words; the software flags nothing.
 * Pure functions, no DOM — window.MobileParserAppData and module.exports.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.MobileParserAppData = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const FEATURES = [
        { id: 'chat',     label: 'Conversations',   icon: '💬' },
        { id: 'browse',   label: 'History',         icon: '🌐' },
        { id: 'search',   label: 'Searches',        icon: '🔎' },
        { id: 'download', label: 'Downloads',       icon: '⬇️' },
        { id: 'bookmark', label: 'Bookmarks',       icon: '🔖' },
        { id: 'note',     label: 'Notes',           icon: '📝' },
        { id: 'maps',     label: 'Maps',            icon: '🗺️' },
        { id: 'activity', label: 'Device activity', icon: '⏱️' },
        { id: 'removal',  label: 'Removal records', icon: '🗑️' },
        { id: 'other',    label: 'Other records',   icon: '🧩' },
    ];
    const FEATURE = {};
    for (const f of FEATURES) FEATURE[f.id] = f;

    // Categories written by VIPER's Cellebrite / GrayKey app data reader.
    const CB_EXACT = {
        'web history': 'browse',
        'web history (search results page)': 'browse',
        'web history (address only, no visit row)': 'browse',
        'web search (search terms table)': 'search',
        'download': 'download',
        'bookmark': 'bookmark',
        'reading list': 'bookmark',
        'history removal record': 'removal',
    };
    // Device activity streams drawn in their own lanes.
    const LANES = {
        'App in use': 'use', 'App in focus': 'focus', 'Device lock state': 'lock', 'Screen backlight': 'screen',
        'Plugged in': 'plug', 'Battery level': 'battery', 'Notification': 'notif',
    };
    const STATE_LANES = [
        ['lock', 'Lock state'], ['screen', 'Screen'], ['plug', 'Plugged in'], ['battery', 'Battery'],
    ];
    // Message services that are the phone's own texting (not an app's records).
    const NATIVE_MSG = /^(sms|mms|sms\/mms|imessage|rcs|text|texts|message|messages)$/i;
    const NO_VALUE = /^(no value|not available\b.*|not recorded)$/i;
    const DEVICE_APP_ID = 'com.apple.coreduet';

    const str = (v) => (v == null ? '' : String(v));
    const trim = (v) => str(v).trim();
    const pad = (n) => (n < 10 ? '0' : '') + n;

    function timeOf(rec) {
        const t = rec && rec.time;
        const ms = t && typeof t.ms === 'number' ? t.ms : NaN;
        return isFinite(ms) && ms > 0 ? ms : null;
    }
    function isDp(rec) { return !!(rec && rec.provenance && rec.provenance.vendor === 'datapilot'); }

    /** First stored field whose label matches (empty / "no value" skipped). Multi-line values: first line. */
    function fieldVal(rec, re, whole) {
        for (const f of ((rec && rec.fields) || [])) {
            if (!f || !re.test(str(f[0]))) continue;
            const v = whole ? trim(f[1]) : trim(str(f[1]).split('\n')[0]);
            if (v && !NO_VALUE.test(v)) return v;
        }
        return '';
    }

    /** "45 s" · "12 min" · "1 h 05 min". */
    function fmtDur(ms) {
        if (ms == null || !isFinite(ms)) return '';
        const s = Math.max(0, Math.round(ms / 1000));
        if (s < 60) return `${s} s`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m} min`;
        return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
    }

    // ─── features + apps ────────────────────────────────────────────────

    /** What one record is. Message records (an app's chats) are 'chat'. */
    function featureOf(rec) {
        if (!rec) return 'other';
        if (rec.kind === 'message') return 'chat';
        const c = trim(rec.category).toLowerCase();
        if (CB_EXACT[c]) return CB_EXACT[c];
        if (c.indexOf('device activity:') === 0) return /removal record/.test(c) ? 'removal' : 'activity';
        if (/^note\b/.test(c)) return 'note';
        if (/^maps\b/.test(c)) return 'maps';
        // DataPilot groups (names vary by app): words in the group name, then the stored field names.
        if (c) {
            if (/delet|removal|tombstone/.test(c)) return 'removal';
            if (/bookmark|reading list|favou?rite/.test(c)) return 'bookmark';
            if (/download/.test(c)) return 'download';
            if (/search|quer(y|ies)|keyword/.test(c)) return 'search';
            if (/location|place|\bmaps?\b|direction|route|navigat|\btrips?\b/.test(c)) return 'maps';
            if (/\bnotes?\b/.test(c)) return 'note';
            if (/chat|message|conversation|thread|direct|inbox|comment/.test(c)) return 'chat';
            if (/histor|visit|brows|\bweb\b|\burls?\b/.test(c)) return 'browse';
            if (/usage|screen time|app activity|knowledge/.test(c)) return 'activity';
        }
        if (fieldVal(rec, /^(search(es)?|query|search term)$/i)) return 'search';
        if (fieldVal(rec, /^url$/i)) return 'browse';
        if (fieldVal(rec, /^(lat|latitude)$/i)) return 'maps';
        return 'other';
    }

    /** { key, name, id } — the app a record belongs to (bundle / package id when stored, else the name). */
    function appOf(rec) {
        const msg = rec && rec.kind === 'message';
        const name = trim(rec && rec.cells && (msg ? rec.cells.service : rec.cells.app));
        const id = trim(rec && rec.src && rec.src.appId);
        return { key: id ? 'id:' + id.toLowerCase() : 'name:' + name.toLowerCase(), name: name || id || 'No app recorded', id };
    }

    /** Message records from an app (not the phone's own SMS / iMessage). */
    function appMessage(rec) {
        if (!rec || rec.kind !== 'message') return false;
        const s = trim(rec.cells && rec.cells.service);
        return !!s && !NATIVE_MSG.test(s);
    }

    /**
     * App cards. records = App records; messages (optional) = Message
     * records, of which only app messages are taken (as Conversations).
     * { apps:[{key,name,id,total,counts,features,first,last,untimed,vendors,bases,recs,fromMessages,isDevice}],
     *   byKey, totals:{records, apps, byFeature, untimed, fromMessages, bases} }
     */
    function appsModel(records, messages) {
        const map = new Map();
        const totals = { records: 0, apps: 0, byFeature: {}, untimed: 0, fromMessages: 0, bases: [] };
        const bases = new Set();
        const add = (rec, feat, fromMsg) => {
            const a = appOf(rec);
            let x = map.get(a.key);
            if (!x) {
                x = { key: a.key, name: a.name, id: a.id, names: new Map(), total: 0, counts: {}, first: null, last: null, untimed: 0,
                      vendors: new Set(), bases: new Set(), recs: [], fromMessages: 0, isDevice: a.id === DEVICE_APP_ID };
                map.set(a.key, x);
            }
            x.names.set(a.name, (x.names.get(a.name) || 0) + 1);
            x.total++;
            x.counts[feat] = (x.counts[feat] || 0) + 1;
            x.recs.push(rec);
            if (fromMsg) { x.fromMessages++; totals.fromMessages++; }
            totals.records++;
            totals.byFeature[feat] = (totals.byFeature[feat] || 0) + 1;
            const t = timeOf(rec);
            if (t == null) { x.untimed++; totals.untimed++; }
            else {
                if (x.first == null || t < x.first) x.first = t;
                if (x.last == null || t > x.last) x.last = t;
                if (rec.time.basis) { x.bases.add(rec.time.basis); bases.add(rec.time.basis); }
            }
            if (rec.provenance && rec.provenance.vendor) x.vendors.add(rec.provenance.vendor);
        };
        for (const r of (records || [])) if (r) add(r, featureOf(r), false);
        for (const r of (messages || [])) if (appMessage(r)) add(r, 'chat', true);
        const apps = Array.from(map.values());
        for (const x of apps) {
            let best = '', bn = -1;
            for (const [nm, n] of x.names) if (n > bn) { best = nm; bn = n; }
            x.name = best || x.name;
            delete x.names;
            x.vendors = Array.from(x.vendors);
            x.bases = Array.from(x.bases);
            x.searchN = searchesModel(x.recs).length;
            x.features = FEATURES.filter(f => x.counts[f.id]).map(f => ({ id: f.id, label: f.label, icon: f.icon, n: x.counts[f.id] }));
        }
        apps.sort((a, b) => (b.total - a.total) || a.name.localeCompare(b.name));
        totals.apps = apps.length;
        totals.bases = Array.from(bases);
        return { apps, byKey: map, totals };
    }

    /**
     * Tabs for one app page, in FEATURES order. Searches also appear when
     * search words were read from web history addresses.
     */
    function tabsOf(app) {
        if (!app) return [];
        const out = [];
        for (const f of FEATURES) {
            if (f.id === 'search') {
                const n = app.searchN || 0;
                if (n || app.counts.search) out.push({ id: 'search', label: f.label, icon: f.icon, n, unit: n === 1 ? 'search' : 'searches' });
                continue;
            }
            if (app.counts[f.id]) out.push({ id: f.id, label: f.label, icon: f.icon, n: app.counts[f.id], unit: 'records' });
        }
        return out;
    }

    // ─── web history + searches ─────────────────────────────────────────

    /** Host of a stored web address, lower case, without "www." ('' when it has none). */
    function domainOf(url) {
        const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?(\[[^\]]+\]|[^/?#:]+)/i.exec(trim(url));
        if (!m) return '';
        return m[1].toLowerCase().replace(/^www\d?\./, '').replace(/\.$/, '');
    }
    function urlOf(rec) {
        if (!rec) return '';
        if (isDp(rec)) return fieldVal(rec, /^url$/i);
        return trim(rec.src && rec.src.url);
    }
    function titleOf(rec) {
        if (!rec) return '';
        if (isDp(rec)) return fieldVal(rec, /^title\d*$/i) || trim(rec.cells && rec.cells.title);
        return trim(rec.src && rec.src.title);
    }

    /** Counts of times in [from, to) split into n equal bins. */
    function histogram(times, from, to, n) {
        const bins = new Array(Math.max(1, n | 0)).fill(0);
        const span = to - from;
        if (!(span > 0)) { if (times.length) bins[bins.length - 1] = times.length; return bins; }
        for (const t of times) {
            if (t == null || t < from || t > to) continue;
            bins[Math.min(bins.length - 1, Math.floor((t - from) / span * bins.length))]++;
        }
        return bins;
    }

    /**
     * Web history by site. { domains:[{domain,n,first,last,untimed,times,recs,title}], noAddress:[recs], total }
     * Sites with the most records first; each site's records newest first.
     */
    function domainsModel(recs) {
        const map = new Map();
        const noAddress = [];
        let total = 0;
        for (const r of (recs || [])) {
            if (!r || featureOf(r) !== 'browse') continue;
            total++;
            const d = domainOf(urlOf(r));
            if (!d) { noAddress.push(r); continue; }
            let x = map.get(d);
            if (!x) { x = { domain: d, n: 0, first: null, last: null, untimed: 0, times: [], recs: [], titles: new Map() }; map.set(d, x); }
            x.n++;
            x.recs.push(r);
            const t = timeOf(r);
            if (t == null) x.untimed++;
            else {
                x.times.push(t);
                if (x.first == null || t < x.first) x.first = t;
                if (x.last == null || t > x.last) x.last = t;
            }
            const ti = titleOf(r);
            if (ti) x.titles.set(ti, (x.titles.get(ti) || 0) + 1);
        }
        const newest = (a, b) => ((timeOf(b) || 0) - (timeOf(a) || 0));
        const domains = Array.from(map.values()).map(x => {
            let title = '', tn = 0;
            for (const [k, n] of x.titles) if (n > tn) { title = k; tn = n; }
            x.recs.sort(newest);
            delete x.titles;
            return Object.assign(x, { title });
        }).sort((a, b) => (b.n - a.n) || a.domain.localeCompare(b.domain));
        noAddress.sort(newest);
        return { domains, noAddress, total };
    }

    /**
     * Search words of one record and where they came from:
     * { words, how: 'stored' | 'address' } or null.
     */
    function searchOf(rec) {
        const f = featureOf(rec);
        if (f === 'search') {
            const w = isDp(rec) ? (fieldVal(rec, /^(search(es)?|query|search term|search text|keyword|term)$/i) || trim(rec.cells && rec.cells.title))
                : (trim(rec.src && rec.src.title) || trim(rec.cells && rec.cells.title));
            return w ? { words: w, how: 'stored' } : null;
        }
        if (f === 'browse') {
            const w = isDp(rec) ? fieldVal(rec, /^(search(es)?|query|search term)$/i) : trim(rec.src && rec.src.text);
            return w ? { words: w, how: isDp(rec) ? 'stored' : 'address' } : null;
        }
        return null;
    }

    /**
     * Search words, one entry per phrase (case and spacing ignored), most
     * recent first. [{key, words, n, first, last, recs, how:['stored'|'address']}]
     */
    function searchesModel(recs) {
        const map = new Map();
        for (const r of (recs || [])) {
            const s = r && searchOf(r);
            if (!s) continue;
            const key = s.words.toLowerCase().replace(/\s+/g, ' ').trim();
            if (!key) continue;
            let x = map.get(key);
            if (!x) { x = { key, words: s.words, n: 0, first: null, last: null, recs: [], how: [] }; map.set(key, x); }
            x.n++;
            x.recs.push(r);
            if (x.how.indexOf(s.how) < 0) x.how.push(s.how);
            const t = timeOf(r);
            if (t != null) {
                if (x.first == null || t < x.first) x.first = t;
                if (x.last == null || t > x.last) x.last = t;
            }
        }
        return Array.from(map.values()).sort((a, b) => ((b.last || 0) - (a.last || 0)) || (b.n - a.n) || a.key.localeCompare(b.key));
    }

    // ─── notes ──────────────────────────────────────────────────────────

    function noteOf(rec) {
        const c = trim(rec.category).toLowerCase();
        let text = '', why = '';
        if (isDp(rec)) text = fieldVal(rec, /^(note|notes|body|text|content|snippet|description)$/i, true);
        else {
            const f = (rec.fields || []).find(x => x && x[0] === 'Note text');
            const v = f ? trim(f[1]) : '';
            if (v && !/^not available/i.test(v)) text = v;
            else { text = trim(rec.src && rec.src.text); why = v.replace(/^not available:?\s*/i, ''); }
        }
        const modIso = fieldVal(rec, /^Modified \(UTC\)$/);
        const mod = modIso ? Date.parse(modIso) : NaN;
        return {
            rec,
            title: isDp(rec) ? (fieldVal(rec, /^(title|subject|name)$/i) || trim(rec.cells && rec.cells.title)) : trim(rec.src && rec.src.title),
            text, why,
            folder: fieldVal(rec, /^Folder\b/i),
            locked: /locked/.test(c),
            marked: /marked for deletion|deleted/.test(c),
            pinned: fieldVal(rec, /^Pinned\b/) === '1',
            created: timeOf(rec),
            modified: isFinite(mod) ? mod : null,
        };
    }

    /** { notes (newest change first), folders:[{name,n}] } */
    function notesModel(recs) {
        const notes = (recs || []).filter(r => r && featureOf(r) === 'note').map(noteOf);
        const at = (n) => n.modified || n.created || 0;
        notes.sort((a, b) => at(b) - at(a));
        const fm = new Map();
        for (const n of notes) fm.set(n.folder, (fm.get(n.folder) || 0) + 1);
        const folders = Array.from(fm.entries()).map(([name, n]) => ({ name, n }))
            .sort((a, b) => (a.name === '' ? 1 : b.name === '' ? -1 : a.name.localeCompare(b.name)));
        return { notes, folders };
    }

    // ─── maps ───────────────────────────────────────────────────────────

    function mapsItemOf(rec) {
        const c = trim(rec.category);
        const type = /search/i.test(c) ? 'search' : /direction|route|transit|ride/i.test(c) ? 'directions' : /place|marked|guide|location/i.test(c) ? 'place' : 'other';
        const num = (v) => { const n = Number(v); return v !== '' && isFinite(n) ? n : null; };
        const lat = num(fieldVal(rec, /^(lat|latitude)\b/i)), lng = num(fieldVal(rec, /^(lon|lng|longitude)\b/i));
        const ok = lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
        return {
            rec, type, kind: c.replace(/^Maps (history: )?/i, '') || 'Maps record',
            title: trim(rec.cells && rec.cells.title),
            query: fieldVal(rec, /^Search text\b|^(search|query)$/i),
            shown: fieldVal(rec, /^Location shown\b|^(address|location)$/i),
            lat: ok ? lat : null, lng: ok ? lng : null,
            t: timeOf(rec),
        };
    }

    /** { searches, history, withCoords } — newest first. */
    function mapsModel(recs) {
        const items = (recs || []).filter(r => r && featureOf(r) === 'maps').map(mapsItemOf);
        items.sort((a, b) => (b.t || 0) - (a.t || 0));
        return { searches: items.filter(x => x.type === 'search'), history: items.filter(x => x.type !== 'search'), withCoords: items.filter(x => x.lat != null).length };
    }

    // ─── device activity ────────────────────────────────────────────────

    function activityItemOf(rec) {
        const label = trim(rec.category).replace(/^Device activity:\s*/i, '') || 'Activity';
        const t0 = timeOf(rec);
        let t1 = null;
        const endIso = fieldVal(rec, /^End \(UTC\)$/);
        if (endIso && t0 != null) { const e = Date.parse(endIso); if (isFinite(e) && e >= t0) t1 = e; }
        const vi = fieldVal(rec, /^Value integer\b/), vd = fieldVal(rec, /^Value number\b/);
        const a = appOf(rec);
        return { rec, t0, t1, label, lane: LANES[label] || 'other', app: a.name, appKey: a.key, value: vi !== '' ? vi : vd };
    }

    /**
     * Activity on a calendar. ck = clock (MobileParserGeo.clock): calendar
     * days and hours in that zone. App use = 'App in use' rows (or 'App in
     * focus' when no 'App in use' row exists). Rows of the same app that
     * overlap are counted once.
     * { items, untimed, bases, useLane, days:[{day, n, useMs, apps:Map}], ck }
     */
    function activityModel(recs, ck) {
        const items = [];
        let untimed = 0;
        const bases = new Set();
        for (const r of (recs || [])) {
            if (!r || featureOf(r) !== 'activity') continue;
            const it = activityItemOf(r);
            if (it.t0 == null) { untimed++; continue; }
            items.push(it);
            if (r.time && r.time.basis) bases.add(r.time.basis);
        }
        items.sort((a, b) => a.t0 - b.t0);
        const useLane = items.some(i => i.lane === 'use') ? 'use' : items.some(i => i.lane === 'focus') ? 'focus' : null;
        const days = new Map();
        const dayOf = (k) => { let d = days.get(k); if (!d) { d = { day: k, n: 0, useMs: 0, apps: new Map() }; days.set(k, d); } return d; };
        for (const it of items) {
            dayOf(ck.dayKey(it.t0)).n++;
            if (it.lane !== useLane || it.t1 == null || it.t1 <= it.t0) continue;
            let s = it.t0, guard = 0;
            while (s < it.t1 && guard++ < 400) {
                const k = ck.dayKey(s);
                const rg = ck.dayRange(k);
                if (!rg || rg[1] <= s) break;
                const e = Math.min(it.t1, rg[1]);
                const d = dayOf(k);
                let a = d.apps.get(it.appKey);
                if (!a) { a = { key: it.appKey, app: it.app, raw: [], iv: [], ms: 0, n: 0, ticks: [] }; d.apps.set(it.appKey, a); }
                a.raw.push([s, e]);
                a.n++;
                s = e;
            }
        }
        for (const d of days.values()) {
            for (const a of d.apps.values()) {
                a.raw.sort((x, y) => x[0] - y[0]);
                for (const [s, e] of a.raw) {
                    const last = a.iv[a.iv.length - 1];
                    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
                    else a.iv.push([s, e]);
                }
                delete a.raw;
                a.ms = a.iv.reduce((t, x) => t + (x[1] - x[0]), 0);
                d.useMs += a.ms;
            }
        }
        const list = Array.from(days.values()).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
        return { items, untimed, bases: Array.from(bases), useLane, days: list, ck };
    }

    /**
     * One calendar day. { day, from, to, n, apps (most time first, with merged
     * intervals and ticks for rows with no end), states:{lock,screen,plug,battery},
     * notif, other:[{label, list}] }. Intervals are clipped to the day.
     */
    function activityDay(model, day) {
        const ck = model && model.ck;
        const rg = ck && ck.dayRange(day);
        if (!rg) return null;
        const [from, to] = rg;
        const d = model.days.find(x => x.day === day);
        const apps = new Map();
        if (d) for (const a of d.apps.values()) apps.set(a.key, { key: a.key, app: a.app, iv: a.iv.slice(), ms: a.ms, n: a.n, ticks: [] });
        const states = { lock: [], screen: [], plug: [], battery: [] };
        const notif = [];
        const other = new Map();
        for (const it of model.items) {
            if (it.t0 >= to) break;
            const end = it.t1 != null ? it.t1 : it.t0;
            const inDay = it.t1 != null ? (it.t0 < to && end > from) || (it.t0 >= from && it.t0 < to) : (it.t0 >= from && it.t0 < to);
            if (!inDay) continue;
            const s = Math.max(from, it.t0), e = it.t1 != null ? Math.min(to, it.t1) : null;
            if (it.lane === model.useLane) {
                if (it.t1 == null || it.t1 <= it.t0) {
                    let a = apps.get(it.appKey);
                    if (!a) { a = { key: it.appKey, app: it.app, iv: [], ms: 0, n: 0, ticks: [] }; apps.set(it.appKey, a); }
                    a.ticks.push(it);
                }
            } else if (states[it.lane]) states[it.lane].push({ s, e, value: it.value, it });
            else if (it.lane === 'notif') notif.push({ s, e: null, it });
            else {
                if (!other.has(it.label)) other.set(it.label, []);
                other.get(it.label).push({ s, e, it });
            }
        }
        const appList = Array.from(apps.values()).sort((a, b) => (b.ms - a.ms) || ((b.n + b.ticks.length) - (a.n + a.ticks.length)) || a.app.localeCompare(b.app));
        return {
            day, from, to, n: d ? d.n : 0, useMs: d ? d.useMs : 0, apps: appList, states, notif,
            other: Array.from(other.entries()).map(([label, list]) => ({ label, list })).sort((a, b) => b.list.length - a.list.length),
        };
    }

    // ─── conversations (chat-like app records) ──────────────────────────

    const THREAD_TIERS = [
        /^(chat|chat name|chat id|thread|thread id|conversation|conversation id|conversation name|group name|room|channel)$/i,
        /^(counterparty|participants?|recipients?|partner)$/i,
        /^(from|sender|author|to|recipient|user ?name|account)$/i,
    ];

    /**
     * Chat-like App records grouped by one stored field, named in `field`
     * ('' when no such field is stored: one group). Oldest first inside.
     * { field, threads:[{key,label,n,first,last,recs}] }
     */
    function chatModel(recs) {
        const list = (recs || []).filter(r => r && r.kind !== 'message' && featureOf(r) === 'chat');
        let field = '';
        for (const re of THREAD_TIERS) {
            const tally = new Map();
            for (const r of list) for (const f of (r.fields || [])) if (f && re.test(str(f[0])) && trim(f[1])) tally.set(str(f[0]), (tally.get(str(f[0])) || 0) + 1);
            let best = '', bn = 0;
            for (const [k, n] of tally) if (n > bn) { best = k; bn = n; }
            if (best) { field = best; break; }
        }
        const map = new Map();
        for (const r of list) {
            let v = '';
            if (field) { const f = (r.fields || []).find(x => x && x[0] === field); v = f ? trim(str(f[1]).split('\n')[0]) : ''; }
            const key = v.toLowerCase();
            let t = map.get(key);
            if (!t) { t = { key, label: v, n: 0, first: null, last: null, recs: [] }; map.set(key, t); }
            t.n++;
            t.recs.push(r);
            const ms = timeOf(r);
            if (ms != null) {
                if (t.first == null || ms < t.first) t.first = ms;
                if (t.last == null || ms > t.last) t.last = ms;
            }
        }
        const threads = Array.from(map.values());
        for (const t of threads) t.recs.sort((a, b) => (timeOf(a) || 0) - (timeOf(b) || 0));
        threads.sort((a, b) => ((b.last || 0) - (a.last || 0)) || (b.n - a.n));
        return { field, threads };
    }

    /** Text, sender and direction of one chat-like App record, as stored. */
    function chatLineOf(rec) {
        const d = fieldVal(rec, /^(direction|type|status)$/i).toLowerCase();
        return {
            text: fieldVal(rec, /^(message|text|body|content|snippet|comment)$/i, true) || trim(rec.cells && rec.cells.title),
            from: fieldVal(rec, /^(from|sender|author)$/i),
            dir: /\b(out|outgoing|sent)\b/.test(d) ? 'out' : /\b(in|incoming|received)\b/.test(d) ? 'in' : '',
        };
    }

    return {
        FEATURES, FEATURE, LANES, STATE_LANES, DEVICE_APP_ID,
        featureOf, appOf, appMessage, appsModel, tabsOf, timeOf, fieldVal, fmtDur,
        domainOf, urlOf, titleOf, histogram, domainsModel, searchOf, searchesModel,
        noteOf, notesModel, mapsItemOf, mapsModel,
        activityItemOf, activityModel, activityDay,
        chatModel, chatLineOf,
    };
}));
