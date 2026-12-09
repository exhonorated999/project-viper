/**
 * Cellebrite / GrayKey — app data (browser history, searches, bookmarks,
 * downloads; iOS device activity from knowledgeC, Notes, Maps history) read
 * from databases the extractor pulled out of the phone.
 *
 *   parseAppData(extractedFiles, opts) → { records, sources, errors }
 *
 * Read from COPIES: each database (with its -wal / -shm / -journal) is copied
 * to a private temp folder and opened there, so a pending journal can be
 * applied without changing VIPER's fingerprinted extracted/ files or the
 * evidence. Every stored time is kept as stored in `fields` next to the UTC
 * value VIPER computed from it. Nothing is inferred beyond what a column holds.
 *
 * Record shape (consumed by modules/mobile-parser/mp-adapters.js):
 *   { id, app, appId, category, title, url, text, timestamp (ms UTC|null),
 *     timeLabel, timeNote, fields:[[label, value, note]], member, table, rowid }
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let _bsqlite = null;
function _sqlite() {
    if (_bsqlite) return _bsqlite;
    _bsqlite = require('better-sqlite3');
    return _bsqlite;
}

const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000');
const CHROME_EPOCH_OFFSET_MS = 11644473600000; // 1601-01-01 → 1970-01-01
const APPLE_EPOCH_MS = 978307200000;           // 2001-01-01 in Unix ms
const ROW_CAP = 250000;                        // per table, per database

const CHROME_TIME_NOTE = 'As stored: microseconds since 1601-01-01 UTC (Chromium time)';
const APPLE_TIME_NOTE = 'As stored: seconds since 2001-01-01 UTC (Apple time)';

// Names for well-known browser packages. Anything else shows its package id.
const KNOWN_APPS = {
    'com.android.chrome': 'Chrome',
    'com.chrome.beta': 'Chrome Beta',
    'com.chrome.dev': 'Chrome Dev',
    'com.sec.android.app.sbrowser': 'Samsung Internet',
    'com.sec.android.app.sbrowser.beta': 'Samsung Internet Beta',
    'com.microsoft.emmx': 'Microsoft Edge',
    'com.brave.browser': 'Brave',
    'com.opera.browser': 'Opera',
    'com.vivaldi.browser': 'Vivaldi',
    'com.kiwibrowser.browser': 'Kiwi Browser',
    'com.google.chrome.ios': 'Chrome',
    'com.apple.mobilesafari': 'Safari',
};

// Chromium page-transition core types (transition & 0xFF).
const TRANSITIONS = {
    0: 'link', 1: 'typed in the address bar', 2: 'bookmark or suggestion', 3: 'automatic sub-frame',
    4: 'sub-frame chosen by the user', 5: 'generated (address bar suggestion)', 6: 'start page / automatic top level',
    7: 'form submitted', 8: 'reload', 9: 'keyword search', 10: 'keyword generated',
};
// Chromium DownloadState values as written to the downloads table.
const DOWNLOAD_STATES = { 0: 'in progress', 1: 'complete', 2: 'cancelled', 4: 'interrupted' };

// Search pages: host pattern → query parameter names.
const SEARCH_HOSTS = [
    [/(^|\.)google\.[a-z.]+$/, ['q']],
    [/(^|\.)bing\.com$/, ['q']],
    [/(^|\.)duckduckgo\.com$/, ['q']],
    [/(^|\.)search\.yahoo\.[a-z.]+$/, ['p', 'q']],
    [/(^|\.)yandex\.[a-z.]+$/, ['text']],
    [/(^|\.)baidu\.com$/, ['wd', 'word']],
    [/(^|\.)ecosia\.org$/, ['q']],
    [/(^|\.)startpage\.com$/, ['query', 'q']],
    [/(^|\.)search\.brave\.com$/, ['q']],
    [/(^|\.)youtube\.com$/, ['search_query']],
    [/(^|\.)amazon\.[a-z.]+$/, ['k']],
];

function _text(v) {
    if (v == null) return '';
    if (Buffer.isBuffer(v)) return v.toString('utf8').replace(/\0+$/, '').trim();
    return String(v).trim();
}
function _num(v) {
    if (v == null || v === '') return null;
    const n = typeof v === 'bigint' ? Number(v) : Number(v);
    return isFinite(n) ? n : null;
}
function _raw(v) { return v == null ? '' : String(v); }

function chromeMs(v) {
    const n = _num(v);
    if (n == null || n <= 0) return null;
    const ms = Math.round(n / 1000) - CHROME_EPOCH_OFFSET_MS;
    return ms > 0 ? ms : null;
}
function appleSecMs(v) {
    const n = _num(v);
    if (n == null || n === 0) return null;
    return Math.round(n * 1000) + APPLE_EPOCH_MS;
}

/** Words typed into a search engine, read from the page address. '' when none. */
function searchWordsOf(url) {
    const s = _text(url);
    if (!/^https?:\/\//i.test(s)) return '';
    let u;
    try { u = new URL(s); } catch (_) { return ''; }
    const host = u.hostname.toLowerCase();
    for (const [re, params] of SEARCH_HOSTS) {
        if (!re.test(host)) continue;
        if (/google\./.test(host) && !/^\/(search|webhp|m)?$/.test(u.pathname) && u.pathname !== '/') continue;
        for (const p of params) {
            const v = u.searchParams.get(p);
            if (v && v.trim()) return v.trim();
        }
    }
    return '';
}

function _tables(db) {
    return new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
}
function _cols(db, table) {
    return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(r => r.name));
}
function _sel(cols, alias, name, as) {
    return cols.has(name) ? `${alias}."${name}" AS "${as || name}"` : `NULL AS "${as || name}"`;
}

/**
 * Copy a database and its journals into a private temp folder, open the copy,
 * run fn(db), close, remove the copy. Returns fn's result or throws.
 */
function withDbCopy(dbPath, fn) {
    if (!dbPath || !fs.existsSync(dbPath)) throw new Error('database file missing');
    const fd = fs.openSync(dbPath, 'r');
    try {
        const head = Buffer.alloc(SQLITE_MAGIC.length);
        fs.readSync(fd, head, 0, head.length, 0);
        if (!head.equals(SQLITE_MAGIC)) throw new Error('not a readable SQLite database (encrypted or damaged)');
    } finally { fs.closeSync(fd); }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-appdata-'));
    const copy = path.join(dir, path.basename(dbPath));
    let db = null;
    try {
        fs.copyFileSync(dbPath, copy);
        for (const sfx of ['-wal', '-shm', '-journal']) {
            if (fs.existsSync(dbPath + sfx)) fs.copyFileSync(dbPath + sfx, copy + sfx);
        }
        const Sqlite = _sqlite();
        // Read-write on the COPY so SQLite can apply a pending journal.
        db = new Sqlite(copy, { fileMustExist: true });
        return fn(db);
    } finally {
        if (db) { try { db.close(); } catch (_) {} }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
}

function _cap(rows, label, errors) {
    if (rows.length > ROW_CAP) {
        errors.push(`${label}: ${rows.length} rows, only the first ${ROW_CAP} were read`);
        return rows.slice(0, ROW_CAP);
    }
    return rows;
}

// ─── Chromium (Chrome, Samsung Internet, Edge, Brave …) ─────────────────

function parseChromiumHistory(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const base = { app: src.app, appId: src.appId, member: src.member };
    const idp = src.idPrefix;
    const profileField = src.profile ? [['Browser profile', src.profile, 'folder name inside the app']] : [];
    const counts = { visits: 0, addressOnly: 0, searches: 0, downloads: 0 };

    if (t.has('urls') && t.has('visits')) {
        const uc = _cols(db, 'urls'), vc = _cols(db, 'visits');
        const rows = _cap(db.prepare(`SELECT v.rowid AS rid, ${_sel(vc, 'v', 'visit_time')}, ${_sel(vc, 'v', 'transition')},
                ${_sel(vc, 'v', 'visit_duration')}, ${_sel(vc, 'v', 'from_visit')}, ${_sel(vc, 'v', 'url', 'url_id')},
                ${_sel(uc, 'u', 'url')}, ${_sel(uc, 'u', 'title')}, ${_sel(uc, 'u', 'visit_count')}, ${_sel(uc, 'u', 'typed_count')}
            FROM visits v LEFT JOIN urls u ON u.id = v.url ORDER BY v.rowid`).all(), `${src.member} visits`, errors);
        for (const r of rows) {
            const url = _text(r.url), words = searchWordsOf(url);
            const tr = _num(r.transition);
            const core = tr == null ? null : (tr & 0xFF);
            const fields = profileField.concat([
                ['Address (urls.url)', url],
                ['Page title (urls.title)', _text(r.title)],
                ['Visit time (visits.visit_time)', _raw(r.visit_time), CHROME_TIME_NOTE],
                ['How the page was reached (visits.transition)', tr == null ? '' : `${TRANSITIONS[core] || 'type ' + core} (core type ${core}; stored value ${tr})`, 'Chromium page-transition code'],
                ['Time on page (visits.visit_duration)', _raw(r.visit_duration), 'As stored: microseconds; 0 means not recorded'],
                ['Came from visit (visits.from_visit)', _raw(r.from_visit), 'row id of the visit before this one; 0 means none'],
                ['Times visited (urls.visit_count)', _raw(r.visit_count)],
                ['Times typed (urls.typed_count)', _raw(r.typed_count)],
            ]);
            if (words) fields.push(['Search words in the address', words, 'read by VIPER from the search page address']);
            out.push(Object.assign({}, base, {
                id: `${idp}:visits:${r.rid}`, category: words ? 'Web history (search results page)' : 'Web history',
                title: _text(r.title), url, text: words, timestamp: chromeMs(r.visit_time), timeLabel: 'Visit time',
                fields, table: 'visits', rowid: r.rid,
            }));
        }
        counts.visits = rows.length;
        // Addresses the browser still lists without any visit row.
        const orphan = _cap(db.prepare(`SELECT u.rowid AS rid, ${_sel(uc, 'u', 'url')}, ${_sel(uc, 'u', 'title')}, ${_sel(uc, 'u', 'last_visit_time')},
                ${_sel(uc, 'u', 'visit_count')}, ${_sel(uc, 'u', 'typed_count')}, ${_sel(uc, 'u', 'hidden')}
            FROM urls u WHERE NOT EXISTS (SELECT 1 FROM visits v WHERE v.url = u.id) ORDER BY u.rowid`).all(), `${src.member} urls`, errors);
        for (const r of orphan) {
            const url = _text(r.url);
            out.push(Object.assign({}, base, {
                id: `${idp}:urls:${r.rid}`, category: 'Web history (address only, no visit row)',
                title: _text(r.title), url, text: searchWordsOf(url), timestamp: chromeMs(r.last_visit_time), timeLabel: 'Last visit time',
                fields: profileField.concat([
                    ['Address (urls.url)', url],
                    ['Page title (urls.title)', _text(r.title)],
                    ['Last visit time (urls.last_visit_time)', _raw(r.last_visit_time), CHROME_TIME_NOTE],
                    ['Times visited (urls.visit_count)', _raw(r.visit_count)],
                    ['Times typed (urls.typed_count)', _raw(r.typed_count)],
                    ['Hidden (urls.hidden)', _raw(r.hidden)],
                ]),
                table: 'urls', rowid: r.rid,
            }));
        }
        counts.addressOnly = orphan.length;
    } else {
        errors.push(`${src.member}: no urls/visits tables`);
    }

    if (t.has('keyword_search_terms')) {
        const kc = _cols(db, 'keyword_search_terms');
        const uc = t.has('urls') ? _cols(db, 'urls') : new Set();
        const join = t.has('urls') ? 'LEFT JOIN urls u ON u.id = k.url_id' : '';
        const rows = _cap(db.prepare(`SELECT k.rowid AS rid, ${_sel(kc, 'k', 'term')}, ${_sel(kc, 'k', 'normalized_term')},
                ${_sel(kc, 'k', 'url_id')}, ${_sel(kc, 'k', 'keyword_id')},
                ${t.has('urls') ? _sel(uc, 'u', 'url') : 'NULL AS url'}, ${t.has('urls') ? _sel(uc, 'u', 'title') : 'NULL AS title'},
                ${t.has('urls') ? _sel(uc, 'u', 'last_visit_time') : 'NULL AS last_visit_time'}
            FROM keyword_search_terms k ${join} ORDER BY k.rowid`).all(), `${src.member} keyword_search_terms`, errors);
        for (const r of rows) {
            const term = _text(r.term), url = _text(r.url);
            out.push(Object.assign({}, base, {
                id: `${idp}:keyword_search_terms:${r.rid}`, category: 'Web search (search terms table)',
                title: term, url, text: '', timestamp: chromeMs(r.last_visit_time), timeLabel: 'Last visit time of the results page',
                timeNote: 'Chromium stores no time on the search itself. This is the results page\'s urls.last_visit_time, converted to UTC by VIPER',
                fields: profileField.concat([
                    ['Search words (keyword_search_terms.term)', term],
                    ['Normalized words (keyword_search_terms.normalized_term)', _text(r.normalized_term)],
                    ['Results page address (urls.url)', url],
                    ['Results page title (urls.title)', _text(r.title)],
                    ['Results page row (keyword_search_terms.url_id)', _raw(r.url_id)],
                    ['Last visit time of the results page (urls.last_visit_time)', _raw(r.last_visit_time), CHROME_TIME_NOTE],
                ]),
                table: 'keyword_search_terms', rowid: r.rid,
            }));
        }
        counts.searches = rows.length;
    }

    if (t.has('downloads')) {
        const dc = _cols(db, 'downloads');
        const chain = t.has('downloads_url_chains')
            ? db.prepare(`SELECT url FROM downloads_url_chains WHERE id = ? ORDER BY chain_index`) : null;
        const rows = _cap(db.prepare(`SELECT d.rowid AS rid, ${['id', 'target_path', 'current_path', 'start_time', 'end_time', 'received_bytes',
            'total_bytes', 'state', 'tab_url', 'referrer', 'site_url', 'mime_type', 'opened'].map(c => _sel(dc, 'd', c)).join(', ')}
            FROM downloads d ORDER BY d.rowid`).all(), `${src.member} downloads`, errors);
        for (const r of rows) {
            let urls = [];
            try { urls = chain && r.id != null ? chain.all(r.id).map(x => _text(x.url)).filter(Boolean) : []; } catch (_) { urls = []; }
            const target = _text(r.target_path) || _text(r.current_path);
            const st = _num(r.state);
            const url = urls[urls.length - 1] || _text(r.tab_url);
            out.push(Object.assign({}, base, {
                id: `${idp}:downloads:${r.rid}`, category: 'Download',
                title: target ? target.split(/[\\/]/).pop() : '', url, text: target, timestamp: chromeMs(r.start_time), timeLabel: 'Download start time',
                fields: profileField.concat([
                    ['Saved as (downloads.target_path)', _text(r.target_path)],
                    ['Current path (downloads.current_path)', _text(r.current_path)],
                    ['Downloaded from (downloads_url_chains)', urls.join(' → ')],
                    ['Page it was started from (downloads.tab_url)', _text(r.tab_url)],
                    ['Referrer (downloads.referrer)', _text(r.referrer)],
                    ['Site (downloads.site_url)', _text(r.site_url)],
                    ['File type (downloads.mime_type)', _text(r.mime_type)],
                    ['Bytes received / total', `${_raw(r.received_bytes)} / ${_raw(r.total_bytes)}`],
                    ['State (downloads.state)', st == null ? '' : `${DOWNLOAD_STATES[st] || 'code ' + st} (stored value ${st})`, 'Chromium download state code'],
                    ['Opened (downloads.opened)', _raw(r.opened)],
                    ['Start time (downloads.start_time)', _raw(r.start_time), CHROME_TIME_NOTE],
                    ['End time (downloads.end_time)', _raw(r.end_time), CHROME_TIME_NOTE],
                ]),
                table: 'downloads', rowid: r.rid,
            }));
        }
        counts.downloads = rows.length;
    }
    return { records: out, counts };
}

// ─── Safari (iOS) ───────────────────────────────────────────────────────

function parseSafariHistory(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const base = { app: src.app, appId: src.appId, member: src.member };
    const counts = { visits: 0, addressOnly: 0, cleared: 0 };
    if (!t.has('history_items') || !t.has('history_visits')) {
        errors.push(`${src.member}: no history_items/history_visits tables`);
        return { records: out, counts };
    }
    const ic = _cols(db, 'history_items'), vc = _cols(db, 'history_visits');
    const rows = _cap(db.prepare(`SELECT v.rowid AS rid, ${['visit_time', 'title', 'load_successful', 'http_non_get', 'synthesized',
        'redirect_source', 'redirect_destination', 'origin'].map(c => _sel(vc, 'v', c)).join(', ')}, ${_sel(vc, 'v', 'history_item', 'item_id')},
        ${_sel(ic, 'i', 'url')}, ${_sel(ic, 'i', 'visit_count')}
        FROM history_visits v LEFT JOIN history_items i ON i.id = v.history_item ORDER BY v.rowid`).all(), `${src.member} history_visits`, errors);
    for (const r of rows) {
        const url = _text(r.url), words = searchWordsOf(url);
        const fields = [
            ['Address (history_items.url)', url],
            ['Page title (history_visits.title)', _text(r.title)],
            ['Visit time (history_visits.visit_time)', _raw(r.visit_time), APPLE_TIME_NOTE],
            ['Page loaded (history_visits.load_successful)', _raw(r.load_successful), '1 = loaded, 0 = did not load'],
            ['Redirected from visit (history_visits.redirect_source)', _raw(r.redirect_source)],
            ['Redirected to visit (history_visits.redirect_destination)', _raw(r.redirect_destination)],
            ['Origin (history_visits.origin)', _raw(r.origin), 'As stored. Apple does not document this value; 0 is generally read as this device and 1 as a visit synced from another device'],
            ['Times visited (history_items.visit_count)', _raw(r.visit_count)],
        ];
        if (words) fields.push(['Search words in the address', words, 'read by VIPER from the search page address']);
        out.push(Object.assign({}, base, {
            id: `${src.idPrefix}:history_visits:${r.rid}`, category: words ? 'Web history (search results page)' : 'Web history',
            title: _text(r.title), url, text: words, timestamp: appleSecMs(r.visit_time), timeLabel: 'Visit time',
            fields, table: 'history_visits', rowid: r.rid,
        }));
    }
    counts.visits = rows.length;
    const orphan = _cap(db.prepare(`SELECT i.rowid AS rid, ${_sel(ic, 'i', 'url')}, ${_sel(ic, 'i', 'visit_count')}
        FROM history_items i WHERE NOT EXISTS (SELECT 1 FROM history_visits v WHERE v.history_item = i.id) ORDER BY i.rowid`).all(),
        `${src.member} history_items`, errors);
    for (const r of orphan) {
        const url = _text(r.url);
        out.push(Object.assign({}, base, {
            id: `${src.idPrefix}:history_items:${r.rid}`, category: 'Web history (address only, no visit row)',
            title: '', url, text: searchWordsOf(url), timestamp: null, timeLabel: '',
            fields: [['Address (history_items.url)', url], ['Times visited (history_items.visit_count)', _raw(r.visit_count)]],
            table: 'history_items', rowid: r.rid,
        }));
    }
    counts.addressOnly = orphan.length;
    if (t.has('history_tombstones')) {
        const tc = _cols(db, 'history_tombstones');
        const rows2 = _cap(db.prepare(`SELECT rowid AS rid, ${['start_time', 'end_time', 'url'].map(c => _sel(tc, 'history_tombstones', c)).join(', ')}
            FROM history_tombstones ORDER BY rowid`).all(), `${src.member} history_tombstones`, errors);
        for (const r of rows2) {
            const url = _text(r.url);
            out.push(Object.assign({}, base, {
                id: `${src.idPrefix}:history_tombstones:${r.rid}`, category: 'History removal record',
                title: url || '(all addresses in the time range)', url, text: '', timestamp: appleSecMs(r.start_time), timeLabel: 'Range start',
                timeNote: 'Start of the time range this removal record covers, converted to UTC by VIPER',
                fields: [
                    ['What this is', 'A row in history_tombstones. Safari writes these when history is removed.'],
                    ['Address (history_tombstones.url)', url || 'no value'],
                    ['Range start (history_tombstones.start_time)', _raw(r.start_time), APPLE_TIME_NOTE],
                    ['Range end (history_tombstones.end_time)', _raw(r.end_time), APPLE_TIME_NOTE],
                    ['Range end (UTC)', appleSecMs(r.end_time) != null ? new Date(appleSecMs(r.end_time)).toISOString() : 'no value', 'converted by VIPER'],
                ],
                table: 'history_tombstones', rowid: r.rid,
            }));
        }
        counts.cleared = rows2.length;
    }
    return { records: out, counts };
}

function parseSafariBookmarks(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const counts = { bookmarks: 0 };
    if (!t.has('bookmarks')) { errors.push(`${src.member}: no bookmarks table`); return { records: out, counts }; }
    const c = _cols(db, 'bookmarks');
    const all = db.prepare(`SELECT rowid AS rid, ${['id', 'type', 'title', 'url', 'parent', 'deleted', 'hidden', 'last_modified', 'added']
        .map(x => _sel(c, 'bookmarks', x)).join(', ')} FROM bookmarks ORDER BY rowid`).all();
    const byId = new Map(all.map(r => [r.id, r]));
    const folderPath = (r) => {
        const names = [];
        let p = byId.get(r.parent), guard = 0;
        while (p && guard++ < 50) { if (_text(p.title)) names.unshift(_text(p.title)); p = byId.get(p.parent); }
        return names;
    };
    const rows = _cap(all.filter(r => _text(r.url)), `${src.member} bookmarks`, errors);
    for (const r of rows) {
        const folders = folderPath(r);
        const reading = folders.some(f => /^com\.apple\.ReadingList$/i.test(f));
        const lm = _num(r.last_modified);
        out.push({
            app: src.app, appId: src.appId, member: src.member,
            id: `${src.idPrefix}:bookmarks:${r.rid}`, category: reading ? 'Reading List' : 'Bookmark',
            title: _text(r.title), url: _text(r.url), text: '', timestamp: lm ? appleSecMs(lm) : null, timeLabel: 'Last modified',
            fields: [
                ['Title (bookmarks.title)', _text(r.title)],
                ['Address (bookmarks.url)', _text(r.url)],
                ['Folder', folders.join(' › ') || 'no value'],
                ['Last modified (bookmarks.last_modified)', _raw(r.last_modified), APPLE_TIME_NOTE],
                ['Deleted (bookmarks.deleted)', _raw(r.deleted)],
                ['Hidden (bookmarks.hidden)', _raw(r.hidden)],
            ],
            table: 'bookmarks', rowid: r.rid,
        });
    }
    counts.bookmarks = rows.length;
    return { records: out, counts };
}

// ─── Instagram direct messages (Android direct.db) ──────────────────────

function _json(v) {
    const s = _text(v);
    if (!s || (s[0] !== '{' && s[0] !== '[')) return null;
    try { return JSON.parse(s); } catch (_) { return null; }
}
function _idStr(v) {
    if (v == null || v === '') return '';
    return String(v).trim();
}
/** Instagram times: microseconds since 1970 (direct.db), tolerating ms or s. */
function igMs(v) {
    const n = _num(v);
    if (n == null || n <= 0) return null;
    if (n > 1e14) return Math.round(n / 1000);
    if (n > 1e11) return Math.round(n);
    return Math.round(n * 1000);
}
function _igUnit(v) {
    const n = _num(v);
    if (n == null || n <= 0) return 'no value';
    return n > 1e14 ? 'microseconds since 1970-01-01 UTC' : n > 1e11 ? 'milliseconds since 1970-01-01 UTC' : 'seconds since 1970-01-01 UTC';
}
/** Stored content that is not plain text: link text / description, never invented. */
function _igContent(j) {
    if (!j || typeof j !== 'object') return '';
    const link = j.link || null;
    if (link) {
        const t = _text(link.text);
        const u = link.link_context && _text(link.link_context.link_url);
        return [t, u && u !== t ? u : ''].filter(Boolean).join(' ');
    }
    for (const k of ['action_log', 'video_call_event', 'placeholder']) {
        if (j[k] && _text(j[k].description || j[k].message || j[k].title)) return _text(j[k].description || j[k].message || j[k].title);
    }
    if (j.reel_share && _text(j.reel_share.text)) return _text(j.reel_share.text);
    return '';
}

/**
 * Messages from Instagram's direct.db, shaped like the other Android
 * message sources (sms surface). Direction is read from the stored ids:
 * the sender id in the message JSON equals the account id the row is stored
 * under → sent by this account.
 */
function parseInstagramDirect(db, src, errors) {
    const t = _tables(db);
    const messages = [], threads = [];
    if (!t.has('messages')) { errors.push(`${src.member}: no messages table`); return { messages, threads }; }
    const users = new Map();           // id → { username, fullName }
    const threadInfo = new Map();      // thread_id → { title, userIds }
    if (t.has('threads')) {
        const tc = _cols(db, 'threads');
        const rows = db.prepare(`SELECT ${['thread_id', 'recipient_ids', 'thread_info', 'last_activity_time'].map(c => _sel(tc, 'threads', c)).join(', ')} FROM threads`).all();
        for (const r of rows) {
            const info = _json(r.thread_info) || {};
            const list = [].concat(info.users || [], info.recipients || [], info.inviter ? [info.inviter] : []);
            const ids = [];
            for (const u of list) {
                if (!u || typeof u !== 'object') continue;
                const id = _idStr(u.pk != null ? u.pk : (u.id != null ? u.id : (u.pk_id != null ? u.pk_id : u.user_id)));
                if (!id) continue;
                if (!users.has(id) || !users.get(id).username) users.set(id, { username: _text(u.username), fullName: _text(u.full_name) });
                if (!ids.includes(id)) ids.push(id);
            }
            threadInfo.set(_idStr(r.thread_id), { title: _text(info.thread_title), userIds: ids, recipientIds: _text(r.recipient_ids) });
        }
    }
    const mc = _cols(db, 'messages');
    const rows = _cap(db.prepare(`SELECT m.rowid AS rid, ${['user_id', 'server_item_id', 'client_item_id', 'thread_id', 'recipient_ids',
        'timestamp', 'message_type', 'text', 'message'].map(c => _sel(mc, 'm', c)).join(', ')} FROM messages m ORDER BY m.rowid`).all(),
        `${src.member} messages`, errors);
    const nameOf = (id) => { const u = users.get(id); return u ? (u.username || u.fullName || '') : ''; };
    const label = (id) => nameOf(id) || (id ? `Instagram user id ${id}` : '');
    const byThread = new Map();
    for (const r of rows) {
        const j = _json(r.message) || {};
        const owner = _idStr(r.user_id);
        const sender = _idStr(j.user_id != null ? j.user_id : (j.sender_id != null ? j.sender_id : j.senderId));
        const direction = sender && owner ? (sender === owner ? 'out' : 'in') : '';
        const tid = _idStr(r.thread_id) || _idStr(j.thread_id);
        const ti = threadInfo.get(tid) || { title: '', userIds: [] };
        const others = ti.userIds.filter(id => id !== owner);
        const otherId = direction === 'in' ? sender : (others[0] || '');
        const text = _text(r.text) || _text(j.text);
        const content = text ? '' : _igContent(j);
        const type = _text(r.message_type) || _text(j.item_type);
        const ms = igMs(r.timestamp != null ? r.timestamp : j.timestamp);
        const rawTs = r.timestamp != null ? r.timestamp : j.timestamp;
        const msg = {
            id: `ig-${r.rid}`,
            kind: 'instagram',
            source: 'direct.db',
            app: 'Instagram', appId: 'com.instagram.android',
            threadId: tid ? 'ig:' + tid : null,
            threadName: ti.title,
            address: label(otherId),
            addresses: (direction === 'in' ? [sender] : others).filter(Boolean).map(label),
            fromAddress: direction === 'in' ? label(sender) : '',
            toAddresses: direction === 'out' ? others.map(label) : [],
            senderName: direction === 'in' ? ((users.get(sender) || {}).fullName || '') : '',
            contactName: otherId ? ((users.get(otherId) || {}).fullName || '') : '',
            personKey: otherId ? 'instagram:' + otherId : '',
            direction,
            timestamp: ms,
            body: text || content,
            contentType: type,
            subject: '',
            attachments: [],
            member: src.member, table: 'messages', rowid: r.rid,
            fields: [
                ['Chat (threads.thread_info › thread_title)', ti.title || 'no value'],
                ['Message type (messages.message_type)', type || 'no value'],
                ['Sender id (message JSON › user_id)', sender || 'no value'],
                ['Account id the row is stored under (messages.user_id)', owner || 'no value'],
                ['Direction basis', direction ? 'sender id compared with the account id above' : 'not available (an id is missing)'],
                ['Text source', text ? 'messages.text / message JSON › text' : (content ? 'message JSON (link or description; no text stored)' : 'no text stored')],
                ['Time (messages.timestamp)', _raw(rawTs), 'As stored: ' + _igUnit(rawTs)],
                ['Server item id (messages.server_item_id)', _idStr(r.server_item_id) || 'no value'],
            ],
        };
        messages.push(msg);
        if (tid) {
            const th = byThread.get(tid) || { id: 't-ig:' + tid, threadId: 'ig:' + tid, name: ti.title, addresses: [], messageCount: 0, latestTimestamp: null, source: 'direct.db' };
            th.messageCount++;
            if (ms != null && (th.latestTimestamp == null || ms > th.latestTimestamp)) th.latestTimestamp = ms;
            for (const a of msg.addresses) if (a && !th.addresses.includes(a)) th.addresses.push(a);
            byThread.set(tid, th);
        }
    }
    for (const th of byThread.values()) threads.push(th);
    return { messages, threads };
}

/** Instagram direct.db from the extractor list → { messages, threads, errors, read }. */
function parseInstagramFiles(extractedFiles) {
    const f = (extractedFiles || []).find(x => x && x.kind === 'instagram-direct' && x.destPath);
    if (!f) return { messages: [], threads: [], errors: [], read: false, found: false };
    const errors = [];
    const src = { member: String(f.srcPath || 'direct.db') };
    try {
        const r = withDbCopy(f.destPath, (db) => parseInstagramDirect(db, src, errors));
        return { messages: r.messages, threads: r.threads, errors, read: true, found: true };
    } catch (e) {
        errors.push(`direct.db: ${e.message || String(e)}`);
        return { messages: [], threads: [], errors, read: false, found: true };
    }
}

// ─── knowledgeC (iOS CoreDuet device activity) ──────────────────────────

// Stream → [category label, where the app id is read from].
const KC_STREAMS = {
    '/app/usage': ['App in use', 'value'],
    '/app/inFocus': ['App in focus', 'value'],
    '/app/activity': ['App activity', 'value'],
    '/app/webUsage': ['Web usage (Screen Time)', 'value'],
    '/app/install': ['App install or removal', 'value'],
    '/app/intents': ['App intent', 'source'],
    '/app/relevantShortcuts': ['App shortcut', 'value'],
    '/notification/usage': ['Notification', 'meta'],
    '/device/isLocked': ['Device lock state', ''],
    '/display/isBacklit': ['Screen backlight', ''],
    '/device/isPluggedIn': ['Plugged in', ''],
    '/device/batteryPercentage': ['Battery level', ''],
    '/safari/history': ['Safari page (knowledgeC)', 'source'],
    '/media/nowPlaying': ['Now playing', 'source'],
    '/bluetooth/isConnected': ['Bluetooth connection', ''],
    '/audio/outputRoute': ['Audio output route', ''],
    '/event/tombstone': ['knowledgeC removal record', ''],
    '/discoverability/signals': ['Discoverability signal', 'source'],
};
const KC_VALUE_NOTES = {
    '/device/isLocked': 'As stored. 1 is generally read as locked, 0 as unlocked',
    '/display/isBacklit': 'As stored. 1 is generally read as screen on, 0 as screen off',
    '/device/isPluggedIn': 'As stored. 1 is generally read as plugged in, 0 as not plugged in',
    '/bluetooth/isConnected': 'As stored. 1 is generally read as connected, 0 as disconnected',
};
// Structured-metadata key (text after "__") → label. Others keep the column name.
const KC_META_LABELS = {
    WEBDOMAIN: 'Web domain', WEBPAGEURL: 'Web page address', CONTENTDESCRIPTION: 'Content description',
    ACTIVITYTYPE: 'Activity type', ITEMIDENTIFIER: 'Item identifier', ITEMRELATEDUNIQUEIDENTIFIER: 'Related item identifier',
    USERACTIVITYREQUIREDSTRING: 'Activity string', USERACTIVITYUUID: 'Activity UUID', SUGGESTEDINVOCATIONPHRASE: 'Suggested phrase',
    INTENTCLASS: 'Intent class', INTENTVERB: 'Intent verb', DIRECTION: 'Intent direction', INTENTHANDLINGSTATUS: 'Intent handling status',
    INTENTTYPE: 'Intent type', DONATEDBYSIRI: 'Donated by Siri', DERIVEDINTENTIDENTIFIER: 'Derived intent identifier',
    INTERACTIONIDENTIFIER: 'Interaction identifier', RELATEDCONTACTIDENTIFIERS: 'Related contact identifiers',
    BUNDLEID: 'Bundle id', IDENTIFIER: 'Identifier', EVENTSTREAMNAME: 'Stream the removal covers',
    USAGETYPE: 'Usage type', ISUSAGETRUSTED: 'Usage trusted', ISINSTALL: 'Is install',
    TITLE: 'Title', ARTIST: 'Artist', ALBUM: 'Album', GENRE: 'Genre', DURATION: 'Duration', PLAYING: 'Playing',
    NAME: 'Name', ADDRESS: 'Address', DEVICETYPE: 'Device type', PRODUCTID: 'Product id', PORTNAME: 'Port name', PORTTYPE: 'Port type',
};
const KC_SKIP_META = new Set(['Z_PK', 'Z_ENT', 'Z_OPT', 'ZMETADATAHASH']);
const BUNDLE_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){2,}$/;

function _gmtLabel(sec) {
    const n = _num(sec);
    if (n == null) return 'no value';
    const sign = n < 0 ? '-' : '+', a = Math.abs(n);
    return `UTC${sign}${String(Math.floor(a / 3600)).padStart(2, '0')}:${String(Math.floor((a % 3600) / 60)).padStart(2, '0')}`;
}
/** Apple seconds → ms, but values before 1970 (placeholder dates) are left unconverted. */
function _kcMs(v) {
    const n = _num(v);
    if (n == null || n === 0 || n < -APPLE_EPOCH_MS / 1000) return null;
    return appleSecMs(n);
}
function _metaValue(v) {
    if (v == null) return null;
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `binary value, ${v.length} bytes (not decoded)`;
    return _raw(v);
}

function parseKnowledgeC(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const counts = { events: 0, syncRows: 0 };
    if (!t.has('ZOBJECT')) { errors.push(`${src.member}: no ZOBJECT table`); return { records: out, counts }; }
    const oc = _cols(db, 'ZOBJECT');
    const hasSrc = t.has('ZSOURCE') && oc.has('ZSOURCE');
    const sc = hasSrc ? _cols(db, 'ZSOURCE') : new Set();
    const metaStmt = (t.has('ZSTRUCTUREDMETADATA') && oc.has('ZSTRUCTUREDMETADATA'))
        ? db.prepare('SELECT * FROM ZSTRUCTUREDMETADATA WHERE Z_PK = ?') : null;
    const sel = ['ZSTREAMNAME', 'ZSTARTDATE', 'ZENDDATE', 'ZCREATIONDATE', 'ZSECONDSFROMGMT', 'ZVALUESTRING', 'ZVALUEINTEGER', 'ZVALUEDOUBLE', 'ZSTRUCTUREDMETADATA']
        .map(c => _sel(oc, 'o', c)).join(', ');
    const srcSel = hasSrc ? `, ${_sel(sc, 's', 'ZBUNDLEID', 'SRC_BUNDLE')}, ${_sel(sc, 's', 'ZITEMID', 'SRC_ITEM')}, ${_sel(sc, 's', 'ZGROUPID', 'SRC_GROUP')}` : '';
    const join = hasSrc ? 'LEFT JOIN ZSOURCE s ON s.Z_PK = o.ZSOURCE' : '';
    const all = db.prepare(`SELECT o.rowid AS rid, ${sel}${srcSel} FROM ZOBJECT o ${join} ORDER BY o.rowid`).all();
    const isSync = (r) => /^\/knowledge-sync-/.test(_text(r.ZSTREAMNAME));
    const kept = all.filter(r => !isSync(r));
    counts.syncRows = all.length - kept.length;
    const rows = _cap(kept, `${src.member} ZOBJECT`, errors);
    if (counts.syncRows) errors.push(`${src.member}: ${counts.syncRows} sync bookkeeping row(s) (/knowledge-sync-…) were not listed`);
    for (const r of rows) {
        const stream = _text(r.ZSTREAMNAME);
        const def = KC_STREAMS[stream] || null;
        const meta = {};
        const metaFields = [];
        if (metaStmt && r.ZSTRUCTUREDMETADATA != null) {
            const m = metaStmt.get(r.ZSTRUCTUREDMETADATA);
            if (m) for (const [k, v] of Object.entries(m)) {
                if (KC_SKIP_META.has(k)) continue;
                const val = _metaValue(v);
                if (val == null || val === '') continue;
                const key = k.includes('__') ? k.split('__').pop() : k;
                meta[key] = val;
                metaFields.push([`${KC_META_LABELS[key] || key} (ZSTRUCTUREDMETADATA.${k})`, val]);
            }
        }
        const vs = _text(r.ZVALUESTRING);
        let bundle = '';
        if (def && def[1] === 'value' && BUNDLE_RE.test(vs)) bundle = vs;
        else if (def && def[1] === 'meta' && meta.BUNDLEID) bundle = meta.BUNDLEID;
        if (!bundle && BUNDLE_RE.test(_text(r.SRC_BUNDLE))) bundle = _text(r.SRC_BUNDLE);
        const appName = bundle ? src.nameOf(bundle) : '';
        const start = _kcMs(r.ZSTARTDATE), end = _kcMs(r.ZENDDATE);
        const dur = start != null && end != null && end >= start ? Math.round((end - start) / 1000) : null;
        const label = def ? def[0] : `knowledgeC stream ${stream || '(no stream name)'}`;
        let title = '', url = '', text = '';
        if (stream === '/app/webUsage') { title = meta.WEBDOMAIN || appName; url = meta.WEBPAGEURL || ''; }
        else if (stream === '/safari/history') { url = vs; title = vs; }
        else if (stream === '/event/tombstone') title = meta.EVENTSTREAMNAME ? `Removal record for ${meta.EVENTSTREAMNAME}` : 'Removal record';
        else if (stream === '/app/intents') title = [meta.INTENTCLASS, meta.INTENTVERB].filter(Boolean).join(' ') || appName;
        else if (stream === '/notification/usage') title = vs ? `${appName || 'Notification'}: ${vs}` : appName;
        else if (bundle && vs === bundle) title = appName;
        else if (vs) title = vs;
        else if (r.ZVALUEINTEGER != null) title = `Value ${_raw(r.ZVALUEINTEGER)}${KC_VALUE_NOTES[stream] ? ' (' + KC_VALUE_NOTES[stream].replace(/^As stored\. /, '') + ')' : ''}`;
        else if (r.ZVALUEDOUBLE != null) title = `Value ${_raw(r.ZVALUEDOUBLE)}`;
        if (!title) title = appName || label;
        text = meta.CONTENTDESCRIPTION || meta.USERACTIVITYREQUIREDSTRING || '';
        const fields = [
            ['Stream (ZOBJECT.ZSTREAMNAME)', stream || 'no value'],
            ['Start (ZOBJECT.ZSTARTDATE)', _raw(r.ZSTARTDATE), APPLE_TIME_NOTE],
            ['End (ZOBJECT.ZENDDATE)', _raw(r.ZENDDATE), APPLE_TIME_NOTE],
            ['End (UTC)', end != null ? new Date(end).toISOString() : 'no value', 'converted by VIPER'],
            ['Duration', dur != null ? `${dur} s` : 'not available', 'end minus start, computed by VIPER'],
            ['Offset from UTC recorded with the row (ZOBJECT.ZSECONDSFROMGMT)', r.ZSECONDSFROMGMT == null ? 'no value' : `${_raw(r.ZSECONDSFROMGMT)} s (${_gmtLabel(r.ZSECONDSFROMGMT)})`],
            ['Value string (ZOBJECT.ZVALUESTRING)', vs || 'no value'],
            ['Value integer (ZOBJECT.ZVALUEINTEGER)', r.ZVALUEINTEGER == null ? 'no value' : _raw(r.ZVALUEINTEGER), KC_VALUE_NOTES[stream] || ''],
            ['Value number (ZOBJECT.ZVALUEDOUBLE)', r.ZVALUEDOUBLE == null ? 'no value' : _raw(r.ZVALUEDOUBLE)],
            ['Row written (ZOBJECT.ZCREATIONDATE)', _raw(r.ZCREATIONDATE), APPLE_TIME_NOTE],
        ];
        if (hasSrc) {
            fields.push(['Source bundle id (ZSOURCE.ZBUNDLEID)', _text(r.SRC_BUNDLE) || 'no value']);
            if (_text(r.SRC_ITEM)) fields.push(['Source item id (ZSOURCE.ZITEMID)', _text(r.SRC_ITEM)]);
            if (_text(r.SRC_GROUP)) fields.push(['Source group id (ZSOURCE.ZGROUPID)', _text(r.SRC_GROUP)]);
        }
        for (const f of metaFields) fields.push(f);
        if (_num(r.ZSTARTDATE) != null && start == null) fields.push(['Start note', 'The stored start is before 1970 (a placeholder date); VIPER did not convert it']);
        out.push({
            app: appName || 'knowledgeC (device activity)', appId: bundle || 'com.apple.coreduet', member: src.member,
            id: `${src.idPrefix}:ZOBJECT:${r.rid}`, category: `Device activity: ${label}`,
            title, url, text, timestamp: start, timeLabel: 'Start',
            timeNote: `Start converted to UTC by VIPER. The row records an offset of ${_gmtLabel(r.ZSECONDSFROMGMT)} for the device's local time`,
            fields, table: 'ZOBJECT', rowid: r.rid,
        });
    }
    counts.events = rows.length;
    return { records: out, counts };
}

// ─── Apple Notes (NoteStore.sqlite) ─────────────────────────────────────

const NOTE_TEXT_CAP = 50000;

/** Minimal protobuf walk: [[fieldNo, wireType, value]]; throws on malformed input. */
function _pb(buf) {
    const out = [];
    let i = 0;
    const varint = () => {
        let v = 0, mul = 1, b;
        do {
            if (i >= buf.length) throw new Error('truncated varint');
            b = buf[i++];
            v += (b & 0x7f) * mul;
            mul *= 128;
            if (mul > 2 ** 63) throw new Error('varint too long');
        } while (b & 0x80);
        return v;
    };
    while (i < buf.length) {
        const key = varint();
        const no = Math.floor(key / 8), wt = key % 8;
        if (wt === 0) out.push([no, wt, varint()]);
        else if (wt === 1) { if (i + 8 > buf.length) throw new Error('truncated'); out.push([no, wt, buf.subarray(i, i + 8)]); i += 8; }
        else if (wt === 2) { const n = varint(); if (i + n > buf.length) throw new Error('truncated'); out.push([no, wt, buf.subarray(i, i + n)]); i += n; }
        else if (wt === 5) { if (i + 4 > buf.length) throw new Error('truncated'); out.push([no, wt, buf.subarray(i, i + 4)]); i += 4; }
        else throw new Error('unsupported wire type ' + wt);
    }
    return out;
}
function _pbGet(buf, no) {
    const f = _pb(buf).find(x => x[0] === no && x[1] === 2);
    return f ? f[2] : null;
}
/** Note text from ZICNOTEDATA.ZDATA (gzip → NoteStoreProto › Document(2) › Note(3) › note_text(2)). */
function noteTextOf(zdata) {
    if (!zdata || !zdata.length) return { text: null, why: 'no note data stored' };
    let buf = Buffer.from(zdata);
    try {
        if (buf[0] === 0x1f && buf[1] === 0x8b) buf = require('zlib').gunzipSync(buf);
    } catch (e) { return { text: null, why: 'note data could not be unzipped' }; }
    try {
        const doc = _pbGet(buf, 2);
        const note = doc && _pbGet(doc, 3);
        const txt = note && _pbGet(note, 2);
        if (!txt) return { text: null, why: 'no note text found in the stored note data' };
        return { text: txt.toString('utf8'), why: '' };
    } catch (e) {
        return { text: null, why: 'note data could not be decoded (' + (e.message || e) + ')' };
    }
}

function parseNoteStore(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const counts = { notes: 0, locked: 0, noText: 0 };
    if (!t.has('ZICCLOUDSYNCINGOBJECT') || !t.has('Z_PRIMARYKEY')) {
        errors.push(`${src.member}: no ZICCLOUDSYNCINGOBJECT / Z_PRIMARYKEY tables (an older Notes database VIPER does not read)`);
        return { records: out, counts };
    }
    const ents = new Map(db.prepare('SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY').all().map(r => [_text(r.Z_NAME), r.Z_ENT]));
    if (!ents.has('ICNote')) { errors.push(`${src.member}: no ICNote entity in Z_PRIMARYKEY`); return { records: out, counts }; }
    const c = _cols(db, 'ZICCLOUDSYNCINGOBJECT');
    const createdCols = ['ZCREATIONDATE3', 'ZCREATIONDATE1', 'ZCREATIONDATE'].filter(n => c.has(n));
    const modifiedCols = ['ZMODIFICATIONDATE1', 'ZMODIFICATIONDATE'].filter(n => c.has(n));
    const hasData = t.has('ZICNOTEDATA');
    const dc = hasData ? _cols(db, 'ZICNOTEDATA') : new Set();
    const cols = ['ZTITLE1', 'ZSNIPPET', 'ZFOLDER', 'ZISPASSWORDPROTECTED', 'ZMARKEDFORDELETION', 'ZIDENTIFIER', 'ZISPINNED'].map(x => _sel(c, 'n', x));
    for (const x of createdCols.concat(modifiedCols)) cols.push(`n."${x}" AS "D_${x}"`);
    cols.push(c.has('ZFOLDER') && c.has('ZTITLE2') ? 'f."ZTITLE2" AS FOLDER_TITLE' : 'NULL AS FOLDER_TITLE');
    cols.push(hasData && dc.has('ZDATA') ? 'd."ZDATA" AS ZDATA' : 'NULL AS ZDATA', hasData && dc.has('ZCRYPTOTAG') ? 'd."ZCRYPTOTAG" AS CRYPTOTAG' : 'NULL AS CRYPTOTAG');
    const joins = (c.has('ZFOLDER') ? ' LEFT JOIN ZICCLOUDSYNCINGOBJECT f ON f.Z_PK = n.ZFOLDER' : '')
        + (hasData && dc.has('ZNOTE') ? ' LEFT JOIN ZICNOTEDATA d ON d.ZNOTE = n.Z_PK' : '');
    const rows = _cap(db.prepare(`SELECT n.rowid AS rid, ${cols.join(', ')} FROM ZICCLOUDSYNCINGOBJECT n${joins} WHERE n.Z_ENT = ? ORDER BY n.rowid`).all(ents.get('ICNote')),
        `${src.member} notes`, errors);
    for (const r of rows) {
        const locked = _num(r.ZISPASSWORDPROTECTED) === 1 || (r.CRYPTOTAG != null && r.CRYPTOTAG.length > 0);
        const body = locked ? { text: null, why: 'locked note: the stored note data is encrypted and was not read' } : noteTextOf(r.ZDATA);
        let txt = body.text;
        let capNote = '';
        if (txt && txt.length > NOTE_TEXT_CAP) { capNote = `first ${NOTE_TEXT_CAP} of ${txt.length} characters shown`; txt = txt.slice(0, NOTE_TEXT_CAP); }
        if (locked) counts.locked++;
        if (!body.text) counts.noText++;
        const marked = _num(r.ZMARKEDFORDELETION) === 1;
        const firstOf = (list) => { const k = list.find(x => r['D_' + x] != null && _num(r['D_' + x]) !== 0); return k ? [k, r['D_' + k]] : [null, null]; };
        const [created, CREATED] = firstOf(createdCols);
        const [modified, MODIFIED] = firstOf(modifiedCols);
        const fields = [
            ['Title (ZICCLOUDSYNCINGOBJECT.ZTITLE1)', _text(r.ZTITLE1) || 'no value'],
            ['Folder (folder row ZTITLE2)', _text(r.FOLDER_TITLE) || 'no value'],
            ['Note text', txt != null ? txt : `not available: ${body.why}`, txt != null ? ('decoded by VIPER from ZICNOTEDATA.ZDATA (gzip + protobuf)' + (capNote ? '; ' + capNote : '')) : ''],
            ['Snippet (ZICCLOUDSYNCINGOBJECT.ZSNIPPET)', _text(r.ZSNIPPET) || 'no value'],
            [`Created (ZICCLOUDSYNCINGOBJECT.${created || 'creation date'})`, created ? _raw(CREATED) : 'no value', created ? APPLE_TIME_NOTE : ''],
            [`Modified (ZICCLOUDSYNCINGOBJECT.${modified || 'modification date'})`, modified ? _raw(MODIFIED) : 'no value', modified ? APPLE_TIME_NOTE : ''],
            ['Modified (UTC)', appleSecMs(MODIFIED) != null ? new Date(appleSecMs(MODIFIED)).toISOString() : 'no value', 'converted by VIPER'],
            ['Password protected (ZISPASSWORDPROTECTED)', _raw(r.ZISPASSWORDPROTECTED) || 'no value'],
            ['Marked for deletion (ZMARKEDFORDELETION)', _raw(r.ZMARKEDFORDELETION) || 'no value', 'As stored. 1 is generally read as moved to Recently Deleted or pending removal'],
            ['Pinned (ZISPINNED)', _raw(r.ZISPINNED) || 'no value'],
            ['Note identifier (ZIDENTIFIER)', _text(r.ZIDENTIFIER) || 'no value'],
        ];
        out.push({
            app: 'Notes', appId: 'com.apple.mobilenotes', member: src.member,
            id: `${src.idPrefix}:ZICCLOUDSYNCINGOBJECT:${r.rid}`,
            category: locked ? 'Note (locked)' : (marked ? 'Note (marked for deletion)' : 'Note'),
            title: _text(r.ZTITLE1) || _text(r.ZSNIPPET), url: '', text: txt || _text(r.ZSNIPPET),
            timestamp: appleSecMs(CREATED), timeLabel: 'Created', fields, table: 'ZICCLOUDSYNCINGOBJECT', rowid: r.rid,
        });
    }
    counts.notes = rows.length;
    return { records: out, counts };
}

// ─── Apple Maps history (MapsSync) ──────────────────────────────────────

const MAPS_CATEGORIES = {
    HistorySearchItem: 'Maps search',
    HistoryPlaceItem: 'Maps history: place',
    HistoryDirectionsItem: 'Maps history: directions',
    HistoryEvDirectionsItem: 'Maps history: directions (EV)',
    HistoryMultiPointRoute: 'Maps history: multi-stop route',
    HistoryMarkedLocation: 'Maps history: marked location',
    HistoryTransitItem: 'Maps history: transit line',
    HistoryCuratedCollection: 'Maps history: guide',
    HistoryRideShareItem: 'Maps history: ride share',
};

function parseMapsSync(db, src, errors) {
    const out = [];
    const t = _tables(db);
    const counts = { history: 0 };
    if (!t.has('ZHISTORYITEM')) { errors.push(`${src.member}: no ZHISTORYITEM table`); return { records: out, counts }; }
    const ents = t.has('Z_PRIMARYKEY') ? new Map(db.prepare('SELECT Z_ENT, Z_NAME FROM Z_PRIMARYKEY').all().map(r => [r.Z_ENT, _text(r.Z_NAME)])) : new Map();
    const c = _cols(db, 'ZHISTORYITEM');
    const sel = ['Z_ENT', 'ZQUERY', 'ZLOCATIONDISPLAY', 'ZCUSTOMNAME', 'ZCREATETIME', 'ZMODIFICATIONTIME', 'ZLATITUDE', 'ZLONGITUDE',
        'ZNAVIGATIONINTERRUPTED', 'ZMAPITEMSTORAGE', 'ZROUTEREQUESTSTORAGE'].map(x => _sel(c, 'h', x)).join(', ');
    const rows = _cap(db.prepare(`SELECT h.rowid AS rid, ${sel} FROM ZHISTORYITEM h ORDER BY h.rowid`).all(), `${src.member} ZHISTORYITEM`, errors);
    const blob = (v) => (v && v.length) ? `binary value, ${v.length} bytes (not decoded)` : 'no value';
    for (const r of rows) {
        const ent = ents.get(r.Z_ENT) || '';
        const cat = MAPS_CATEGORIES[ent] || `Maps history item (${ent || 'entity ' + _raw(r.Z_ENT)})`;
        const lat = _num(r.ZLATITUDE), lon = _num(r.ZLONGITUDE);
        const hasLL = lat != null && lon != null && !(lat === 0 && lon === 0);
        const q = _text(r.ZQUERY), disp = _text(r.ZLOCATIONDISPLAY), name = _text(r.ZCUSTOMNAME);
        const binTitle = (r.ZMAPITEMSTORAGE && r.ZMAPITEMSTORAGE.length) ? 'Place details stored as binary (not decoded)'
            : ((r.ZROUTEREQUESTSTORAGE && r.ZROUTEREQUESTSTORAGE.length) ? 'Route request stored as binary (not decoded)' : '');
        out.push({
            app: 'Maps', appId: 'com.apple.Maps', member: src.member,
            id: `${src.idPrefix}:ZHISTORYITEM:${r.rid}`, category: cat,
            title: q || name || disp || binTitle || (hasLL ? `${lat}, ${lon}` : ''), url: '', text: q && disp ? disp : '',
            timestamp: appleSecMs(r.ZCREATETIME), timeLabel: 'Created',
            fields: [
                ['Entity (Z_PRIMARYKEY.Z_NAME for ZHISTORYITEM.Z_ENT)', ent || `not available (Z_ENT ${_raw(r.Z_ENT)})`],
                ['Search text (ZQUERY)', q || 'no value'],
                ['Location shown (ZLOCATIONDISPLAY)', disp || 'no value'],
                ['Custom name (ZCUSTOMNAME)', name || 'no value'],
                ['Latitude (ZLATITUDE)', hasLL ? _raw(r.ZLATITUDE) : 'no value'],
                ['Longitude (ZLONGITUDE)', hasLL ? _raw(r.ZLONGITUDE) : 'no value'],
                ['Created (ZCREATETIME)', _raw(r.ZCREATETIME), APPLE_TIME_NOTE],
                ['Modified (ZMODIFICATIONTIME)', _raw(r.ZMODIFICATIONTIME), APPLE_TIME_NOTE],
                ['Navigation interrupted (ZNAVIGATIONINTERRUPTED)', _raw(r.ZNAVIGATIONINTERRUPTED) || 'no value'],
                ['Place details (ZMAPITEMSTORAGE)', blob(r.ZMAPITEMSTORAGE)],
                ['Route request (ZROUTEREQUESTSTORAGE)', blob(r.ZROUTEREQUESTSTORAGE)],
            ],
            table: 'ZHISTORYITEM', rowid: r.rid,
        });
    }
    counts.history = rows.length;
    for (const tb of ['ZFAVORITEITEM', 'ZCOLLECTIONITEM']) {
        if (!t.has(tb)) continue;
        const n = db.prepare(`SELECT COUNT(*) AS n FROM "${tb}"`).get().n;
        if (n) errors.push(`${src.member}: ${n} row(s) in ${tb} not parsed`);
    }
    return { records: out, counts };
}

// ─── entry point ────────────────────────────────────────────────────────

const CHROMIUM_SRC_RE = /^data\/data\/([^/]+)\/app_[^/]+\/([^/]+)\/History$/;
const IOS_CHROME_SRC_RE = /^private\/var\/mobile\/Containers\/Data\/Application\/([0-9A-Fa-f-]{36})\/Library\/Application Support\/Google\/Chrome\/([^/]+)\/History$/;
const IOS_NOTES_SRC_RE = /\/NoteStore\.sqlite$/;
const IOS_MAPS_SRC_RE = /\/Maps\/MapsSync_[0-9.]+$/;

/** Databases this parser reads, from the extractor's file list. */
function sourcesOf(extractedFiles, opts = {}) {
    const nameOf = (id) => (opts.appNames && opts.appNames[id]) || KNOWN_APPS[id] || id;
    const out = [];
    for (const f of (extractedFiles || [])) {
        if (!f || !f.destPath) continue;
        const sp = String(f.srcPath || '');
        if (f.kind === 'browser-history') {
            const m = CHROMIUM_SRC_RE.exec(sp);
            if (!m) continue; // journals ride along with their database
            out.push({ type: 'chromium', app: nameOf(m[1]), appId: m[1], profile: m[2], member: sp, path: f.destPath, idPrefix: `${m[1]}/${m[2]}` });
        } else if (f.kind === 'ios-chrome-history') {
            const m = IOS_CHROME_SRC_RE.exec(sp);
            if (!m) continue;
            out.push({ type: 'chromium', app: 'Chrome', appId: 'com.google.chrome.ios', profile: m[2], container: m[1], member: sp, path: f.destPath, idPrefix: `ios-chrome/${m[1]}/${m[2]}` });
        } else if (f.kind === 'ios-safari-history') {
            out.push({ type: 'safari-history', app: 'Safari', appId: 'com.apple.mobilesafari', member: sp, path: f.destPath, idPrefix: 'safari' });
        } else if (f.kind === 'ios-safari-bookmarks') {
            out.push({ type: 'safari-bookmarks', app: 'Safari', appId: 'com.apple.mobilesafari', member: sp, path: f.destPath, idPrefix: 'safari' });
        } else if (f.kind === 'ios-knowledgec') {
            out.push({ type: 'knowledgec', app: 'knowledgeC (device activity)', appId: 'com.apple.coreduet', member: sp, path: f.destPath, idPrefix: 'knowledgec', nameOf });
        } else if (f.kind === 'ios-notes') {
            if (!IOS_NOTES_SRC_RE.test(sp)) continue;
            const g = /AppGroup\/([0-9A-Fa-f-]{36})\//.exec(sp);
            out.push({ type: 'notes', app: 'Notes', appId: 'com.apple.mobilenotes', member: sp, path: f.destPath, idPrefix: `notes/${g ? g[1] : 'Library'}` });
        } else if (f.kind === 'ios-maps-sync') {
            if (!IOS_MAPS_SRC_RE.test(sp)) continue;
            const g = /AppGroup\/([0-9A-Fa-f-]{36})\//.exec(sp);
            out.push({ type: 'maps', app: 'Maps', appId: 'com.apple.Maps', member: sp, path: f.destPath, idPrefix: `maps/${g ? g[1] : 'x'}` });
        }
    }
    return out;
}

function parseAppData(extractedFiles, opts = {}) {
    const records = [], errors = [], sources = [];
    for (const src of sourcesOf(extractedFiles, opts)) {
        const errs = [];
        let res = null;
        try {
            res = withDbCopy(src.path, (db) => {
                if (src.type === 'chromium') return parseChromiumHistory(db, src, errs);
                if (src.type === 'safari-history') return parseSafariHistory(db, src, errs);
                if (src.type === 'knowledgec') return parseKnowledgeC(db, src, errs);
                if (src.type === 'notes') return parseNoteStore(db, src, errs);
                if (src.type === 'maps') return parseMapsSync(db, src, errs);
                return parseSafariBookmarks(db, src, errs);
            });
        } catch (e) {
            errs.push(`${src.member}: ${e.message || String(e)}`);
        }
        if (res) for (const r of res.records) records.push(r);
        sources.push({ type: src.type, app: src.app, appId: src.appId, profile: src.profile || '', member: src.member,
            read: !!res, counts: res ? res.counts : null, errors: errs });
        for (const e of errs) errors.push(e);
    }
    return { records, sources, errors };
}

module.exports = {
    parseAppData,
    parseInstagramFiles,
    igMs,
    sourcesOf,
    searchWordsOf,
    chromeMs,
    appleSecMs,
    withDbCopy,
    KNOWN_APPS,
    _internal: { parseChromiumHistory, parseSafariHistory, parseSafariBookmarks, parseInstagramDirect, parseKnowledgeC, parseNoteStore, parseMapsSync, noteTextOf, _pb },
};
