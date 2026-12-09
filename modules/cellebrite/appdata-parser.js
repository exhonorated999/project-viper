/**
 * Cellebrite / GrayKey — app data (browser history, searches, bookmarks,
 * downloads) read from databases the extractor pulled out of the phone.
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

// ─── entry point ────────────────────────────────────────────────────────

const CHROMIUM_SRC_RE = /^data\/data\/([^/]+)\/app_[^/]+\/([^/]+)\/History$/;
const IOS_CHROME_SRC_RE = /^private\/var\/mobile\/Containers\/Data\/Application\/([0-9A-Fa-f-]{36})\/Library\/Application Support\/Google\/Chrome\/([^/]+)\/History$/;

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
    _internal: { parseChromiumHistory, parseSafariHistory, parseSafariBookmarks, parseInstagramDirect },
};
