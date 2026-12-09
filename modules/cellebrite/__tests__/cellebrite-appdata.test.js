/**
 * Cellebrite / GrayKey — app data (browser history, searches, bookmarks,
 * downloads): extractor targets, parser, and evidence-push wiring.
 *
 * Synthetic databases built in a temp folder. Addresses use .invalid /
 * example domains and made-up words. No real phone data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\electron\dist\electron.exe modules\cellebrite\__tests__\cellebrite-appdata.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const AD = require(path.join(ROOT, 'modules', 'cellebrite', 'appdata-parser'));
const X = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-extractor'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-appdata-test-'));
const CH = (ms) => (ms + 11644473600000) * 1000;   // Unix ms → Chromium µs
const AP = (ms) => (ms - 978307200000) / 1000;      // Unix ms → Apple seconds
const T1 = Date.UTC(2026, 0, 2, 3, 4, 5);
const T2 = Date.UTC(2026, 0, 3, 10, 0, 0);

// ── extractor targets ───────────────────────────────────────────────────
{
    const a = X.matchTarget('Dump/data/data/com.android.chrome/app_chrome/Default/History');
    ok('chrome History matched', a && a.kind === 'browser-history', a);
    ok('chrome dest under appdata/android/<pkg>/Default', a && a.destSubpath.split(path.sep).join('/') === 'appdata/android/com.android.chrome/Default/History', a && a.destSubpath);
    const j = X.matchTarget('data/data/com.android.chrome/app_chrome/Default/History-journal');
    ok('chrome journal rides along (same folder)', j && j.kind === 'browser-history' && path.dirname(j.destSubpath) === path.dirname(a.destSubpath) && /History-journal$/.test(j.destSubpath));
    const s = X.matchTarget('data/data/com.sec.android.app.sbrowser/app_sbrowser/Default/History');
    ok('Samsung Internet History matched', s && s.kind === 'browser-history' && /com\.sec\.android\.app\.sbrowser/.test(s.destSubpath));
    const p = X.matchTarget('data/data/com.brave.browser/app_chrome/Profile 1/History-wal');
    ok('other Chromium package + Profile N matched (space removed in dest)', p && p.kind === 'browser-history' && /Profile_1[\\/]History-wal$/.test(p.destSubpath), p && p.destSubpath);
    ok('Cookies not matched', X.matchTarget('data/data/com.android.chrome/app_chrome/Default/Cookies') === null);
    ok('History in an unrelated folder not matched', X.matchTarget('data/data/com.android.chrome/files/History') === null);
    const sh = X.matchTarget('private/var/mobile/Library/Safari/History.db');
    ok('Safari History.db matched', sh && sh.kind === 'ios-safari-history');
    const sw = X.matchTarget('private/var/mobile/Library/Safari/History.db-wal');
    ok('Safari History.db-wal matched', sw && sw.kind === 'ios-safari-history-wal');
    const sb = X.matchTarget('private/var/mobile/Library/Safari/Bookmarks.db');
    ok('Safari Bookmarks.db matched', sb && sb.kind === 'ios-safari-bookmarks');
    const ic = X.matchTarget('private/var/mobile/Containers/Data/Application/0A1B2C3D-0000-4000-8000-00000000AAAA/Library/Application Support/Google/Chrome/Default/History');
    ok('iOS Chrome History matched', ic && ic.kind === 'ios-chrome-history' && /appdata[\\/]ios[\\/]0A1B2C3D/.test(ic.destSubpath));
    ok('browser kinds are multi', X.MULTI_KINDS.has('browser-history') && X.MULTI_KINDS.has('ios-chrome-history'));
    ok('browser kinds are extracted', X.isExtractKind('browser-history') && X.isExtractKind('ios-chrome-history') && X.isExtractKind('ios-safari-history'));
    const ig = X.matchTarget('Dump/data/data/com.instagram.android/databases/direct.db');
    ok('Instagram direct.db matched', ig && ig.kind === 'instagram-direct' && /appdata[\\/]android[\\/]com\.instagram\.android[\\/]direct\.db$/.test(ig.destSubpath), ig);
    const igw = X.matchTarget('data/data/com.instagram.android/databases/direct.db-wal');
    ok('Instagram direct.db-wal rides along (same folder)', igw && igw.kind === 'instagram-direct-wal' && path.dirname(igw.destSubpath) === path.dirname(ig.destSubpath));
    ok('Instagram kinds are extracted', X.isExtractKind('instagram-direct') && X.isExtractKind('instagram-direct-wal') && X.isExtractKind('instagram-direct-journal'));
    ok('other Instagram databases not matched', X.matchTarget('data/data/com.instagram.android/databases/other.db') === null);
}

// ── helpers ─────────────────────────────────────────────────────────────
ok('chromeMs converts', AD.chromeMs(CH(T1)) === T1);
ok('chromeMs 0 → null', AD.chromeMs(0) === null && AD.chromeMs(null) === null);
ok('appleSecMs converts', AD.appleSecMs(AP(T2)) === T2);
ok('search words: google', AD.searchWordsOf('https://www.google.com/search?q=blue+widget&oq=x') === 'blue widget');
ok('search words: bing', AD.searchWordsOf('https://www.bing.com/search?q=red%20lamp') === 'red lamp');
ok('search words: duckduckgo', AD.searchWordsOf('https://duckduckgo.com/?q=green+chair') === 'green chair');
ok('search words: youtube', AD.searchWordsOf('https://m.youtube.com/results?search_query=synthetic+clip') === 'synthetic clip');
ok('search words: google maps path ignored', AD.searchWordsOf('https://www.google.com/maps/place?q=x') === '');
ok('search words: ordinary page none', AD.searchWordsOf('https://example.invalid/page?q=x') === '');
ok('search words: junk none', AD.searchWordsOf('not a url') === '' && AD.searchWordsOf(null) === '');

// ── synthetic Chromium History (WAL left un-checkpointed) ───────────────
const SRC = path.join(TMP, 'src'); fs.mkdirSync(SRC);
const EXT = path.join(TMP, 'extracted', 'appdata', 'android', 'com.android.chrome', 'Default'); fs.mkdirSync(EXT, { recursive: true });
const chromeDb = path.join(SRC, 'History');
let live = new Sqlite(chromeDb);
live.pragma('journal_mode = WAL');
live.pragma('wal_autocheckpoint = 0');
live.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER);
CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, from_visit INTEGER, transition INTEGER, visit_duration INTEGER);
CREATE TABLE keyword_search_terms(keyword_id INTEGER, url_id INTEGER, term TEXT, normalized_term TEXT);
CREATE TABLE downloads(id INTEGER PRIMARY KEY, guid TEXT, current_path TEXT, target_path TEXT, start_time INTEGER, received_bytes INTEGER, total_bytes INTEGER, state INTEGER, end_time INTEGER, opened INTEGER, referrer TEXT, site_url TEXT, tab_url TEXT, mime_type TEXT);
CREATE TABLE downloads_url_chains(id INTEGER, chain_index INTEGER, url TEXT);`);
const iu = live.prepare('INSERT INTO urls VALUES (?,?,?,?,?,?,0)');
iu.run(1, 'https://example.invalid/article', 'Synthetic Article', 1, 0, CH(T1));
iu.run(2, 'https://www.google.com/search?q=blue+widget', 'blue widget - Google Search', 1, 0, CH(T2));
iu.run(3, 'https://typed.example.invalid/', 'Never visited', 0, 1, 0);
live.prepare('INSERT INTO visits VALUES (?,?,?,?,?,?)').run(10, 1, CH(T1), 0, 805306369, 2500000);
live.prepare('INSERT INTO visits VALUES (?,?,?,?,?,?)').run(11, 2, CH(T2), 10, 0, 0);
live.prepare('INSERT INTO keyword_search_terms VALUES (2, 2, ?, ?)').run('Blue Widget', 'blue widget');
live.prepare(`INSERT INTO downloads(id, guid, current_path, target_path, start_time, received_bytes, total_bytes, state, end_time, opened, tab_url, mime_type)
    VALUES (5, 'g', '/storage/emulated/0/Download/file.pdf', '/storage/emulated/0/Download/file.pdf', ?, 100, 100, 1, ?, 0, 'https://example.invalid/dl', 'application/pdf')`).run(CH(T1), CH(T1 + 1000));
live.prepare('INSERT INTO downloads_url_chains VALUES (5, 0, ?)').run('https://example.invalid/redirect');
live.prepare('INSERT INTO downloads_url_chains VALUES (5, 1, ?)').run('https://cdn.example.invalid/file.pdf');
// Copy while the writer is open: the rows live only in -wal.
fs.copyFileSync(chromeDb, path.join(EXT, 'History'));
fs.copyFileSync(chromeDb + '-wal', path.join(EXT, 'History-wal'));
ok('fixture: rows are in the WAL, not the main file', fs.statSync(path.join(EXT, 'History-wal')).size > 0);
live.close();

// ── synthetic Safari History + Bookmarks ────────────────────────────────
const IOS = path.join(TMP, 'extracted', 'ios'); fs.mkdirSync(IOS, { recursive: true });
{
    const db = new Sqlite(path.join(IOS, 'History.db'));
    db.exec(`CREATE TABLE history_items(id INTEGER PRIMARY KEY, url TEXT, domain_expansion TEXT, visit_count INTEGER);
CREATE TABLE history_visits(id INTEGER PRIMARY KEY, history_item INTEGER, visit_time REAL, title TEXT, load_successful INTEGER, http_non_get INTEGER, synthesized INTEGER, redirect_source INTEGER, redirect_destination INTEGER, origin INTEGER);
CREATE TABLE history_tombstones(id INTEGER PRIMARY KEY, start_time REAL, end_time REAL, url TEXT, generation INTEGER);`);
    db.prepare('INSERT INTO history_items VALUES (1, ?, NULL, 2)').run('https://duckduckgo.com/?q=green+chair');
    db.prepare('INSERT INTO history_items VALUES (2, ?, NULL, 1)').run('https://example.invalid/orphan');
    db.prepare('INSERT INTO history_visits VALUES (7, 1, ?, ?, 1, 0, 0, NULL, NULL, 0)').run(AP(T2), 'green chair at DuckDuckGo');
    db.prepare('INSERT INTO history_tombstones VALUES (1, ?, ?, NULL, 1)').run(AP(T1), AP(T2));
    db.close();
    const b = new Sqlite(path.join(IOS, 'Bookmarks.db'));
    b.exec(`CREATE TABLE bookmarks(id INTEGER PRIMARY KEY, special_id INTEGER, parent INTEGER, type INTEGER, title TEXT, url TEXT, num_children INTEGER, deleted INTEGER, hidden INTEGER, last_modified REAL, added INTEGER);`);
    b.prepare('INSERT INTO bookmarks VALUES (0, 0, NULL, 1, ?, NULL, 2, 0, 0, NULL, 1)').run('');
    b.prepare('INSERT INTO bookmarks VALUES (1, 0, 0, 1, ?, NULL, 1, 0, 0, NULL, 1)').run('Favorites');
    b.prepare('INSERT INTO bookmarks VALUES (2, 0, 0, 1, ?, NULL, 1, 0, 0, NULL, 1)').run('com.apple.ReadingList');
    b.prepare('INSERT INTO bookmarks VALUES (3, 0, 1, 0, ?, ?, 0, 0, 0, ?, 1)').run('Synthetic Site', 'https://example.invalid/', AP(T1));
    b.prepare('INSERT INTO bookmarks VALUES (4, 0, 2, 0, ?, ?, 0, 0, 0, NULL, 1)').run('Read later', 'https://example.invalid/later');
    b.close();
}
fs.writeFileSync(path.join(IOS, 'NotSqlite.db'), 'this is not a database');

const files = [
    { kind: 'browser-history', srcPath: 'data/data/com.android.chrome/app_chrome/Default/History', destPath: path.join(EXT, 'History') },
    { kind: 'browser-history', srcPath: 'data/data/com.android.chrome/app_chrome/Default/History-wal', destPath: path.join(EXT, 'History-wal') },
    { kind: 'ios-safari-history', srcPath: 'private/var/mobile/Library/Safari/History.db', destPath: path.join(IOS, 'History.db') },
    { kind: 'ios-safari-bookmarks', srcPath: 'private/var/mobile/Library/Safari/Bookmarks.db', destPath: path.join(IOS, 'Bookmarks.db') },
    { kind: 'browser-history', srcPath: 'data/data/com.example.browser/app_chrome/Default/History', destPath: path.join(IOS, 'NotSqlite.db') },
    { kind: 'contacts2', srcPath: 'data/data/x/contacts2.db', destPath: path.join(IOS, 'NotSqlite.db') },
];
const srcs = AD.sourcesOf(files, { appNames: { 'com.example.browser': 'Example Browser' } });
ok('sourcesOf: journals and other kinds skipped', srcs.length === 4, srcs.map(s => s.member));
ok('sourcesOf: known package name', srcs[0].app === 'Chrome' && srcs[0].profile === 'Default');
ok('sourcesOf: app name from the apps list', srcs[3].app === 'Example Browser');

const stat = (p) => { const s = fs.statSync(p); return s.size + ':' + s.mtimeMs; };
const before = files.map(f => stat(f.destPath));
const res = AD.parseAppData(files, { appNames: { 'com.example.browser': 'Example Browser' } });
const by = (id) => res.records.find(r => r.id === id);

ok('extracted files untouched (read from a copy)', files.every((f, i) => stat(f.destPath) === before[i]));
ok('extracted -wal kept (not checkpointed into the original)', fs.existsSync(path.join(EXT, 'History-wal')));
ok('temp copies removed', !fs.readdirSync(os.tmpdir()).some(n => n.startsWith('viper-appdata-') && fs.existsSync(path.join(os.tmpdir(), n, 'History'))));

const v10 = by('com.android.chrome/Default:visits:10');
ok('chrome visit read from the WAL', !!v10);
ok('chrome visit fields', v10 && v10.app === 'Chrome' && v10.appId === 'com.android.chrome' && v10.category === 'Web history' && v10.title === 'Synthetic Article' && v10.url === 'https://example.invalid/article', v10);
ok('chrome visit time UTC', v10 && v10.timestamp === T1 && v10.timeLabel === 'Visit time');
ok('chrome visit raw time kept as stored', v10 && v10.fields.some(f => /visits\.visit_time/.test(f[0]) && f[1] === String(CH(T1)) && /1601/.test(f[2])));
ok('chrome transition decoded with stored value', v10 && v10.fields.some(f => /transition/.test(f[0]) && /typed in the address bar/.test(f[1]) && /805306369/.test(f[1])));
ok('chrome visit locator', v10 && v10.member === 'data/data/com.android.chrome/app_chrome/Default/History' && v10.table === 'visits' && v10.rowid === 10);
const v11 = by('com.android.chrome/Default:visits:11');
ok('search results page labelled, words in text', v11 && v11.category === 'Web history (search results page)' && v11.text === 'blue widget' && v11.fields.some(f => f[0] === 'Search words in the address'));
const u3 = by('com.android.chrome/Default:urls:3');
ok('address with no visit row kept', u3 && /address only/.test(u3.category) && u3.timestamp === null && u3.table === 'urls');
ok('urls with visits not duplicated', !by('com.android.chrome/Default:urls:1'));
const k = res.records.find(r => r.table === 'keyword_search_terms');
ok('search term record', k && k.category === 'Web search (search terms table)' && k.title === 'Blue Widget' && k.url === 'https://www.google.com/search?q=blue+widget');
ok('search term time basis stated', k && k.timestamp === T2 && /no time on the search itself/.test(k.timeNote) && /results page/.test(k.timeLabel));
const d = by('com.android.chrome/Default:downloads:5');
ok('download record', d && d.category === 'Download' && d.title === 'file.pdf' && d.url === 'https://cdn.example.invalid/file.pdf' && d.timestamp === T1);
ok('download chain + state', d && d.fields.some(f => /url_chains/.test(f[0]) && f[1] === 'https://example.invalid/redirect → https://cdn.example.invalid/file.pdf')
    && d.fields.some(f => /downloads\.state/.test(f[0]) && /complete \(stored value 1\)/.test(f[1])));

const sv = by('safari:history_visits:7');
ok('safari visit', sv && sv.app === 'Safari' && sv.appId === 'com.apple.mobilesafari' && sv.timestamp === T2 && sv.title === 'green chair at DuckDuckGo');
ok('safari search words', sv && sv.category === 'Web history (search results page)' && sv.text === 'green chair');
ok('safari raw Apple time kept', sv && sv.fields.some(f => /visit_time/.test(f[0]) && /2001/.test(f[2]) && Number(f[1]) === AP(T2)));
ok('safari origin stated as stored, not interpreted as fact', sv && sv.fields.some(f => /origin/.test(f[0]) && /does not document/.test(f[2])));
ok('safari orphan item', by('safari:history_items:2') && by('safari:history_items:2').timestamp === null);
const tb = by('safari:history_tombstones:1');
ok('safari removal record', tb && tb.category === 'History removal record' && tb.timestamp === T1 && tb.fields.some(f => /Range end \(UTC\)/.test(f[0]) && f[1] === new Date(T2).toISOString()));
const bm = by('safari:bookmarks:3'), rl = by('safari:bookmarks:4');
ok('bookmark with folder', bm && bm.category === 'Bookmark' && bm.fields.some(f => f[0] === 'Folder' && f[1] === 'Favorites') && bm.timestamp === T1);
ok('reading list item', rl && rl.category === 'Reading List' && rl.timestamp === null);
ok('bookmark folders not listed as records', !by('safari:bookmarks:1') && !by('safari:bookmarks:2'));

const bad = res.sources.find(s => s.app === 'Example Browser');
ok('non-SQLite file: source not read, error recorded', bad && bad.read === false && /not a readable SQLite/.test(bad.errors[0]));
ok('errors surfaced at top level', res.errors.some(e => /not a readable SQLite/.test(e)));
ok('source counts', res.sources[0].counts.visits === 2 && res.sources[0].counts.searches === 1 && res.sources[0].counts.downloads === 1 && res.sources[0].counts.addressOnly === 1);
ok('ids unique', new Set(res.records.map(r => r.id)).size === res.records.length);

const VERDICT = /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i;
ok('no verdict words in any label or note', !res.records.some(r => r.fields.some(f => VERDICT.test(String(f[0]) + ' ' + String(f[2] || ''))) || VERDICT.test(r.category + ' ' + (r.timeNote || ''))));

// ── Instagram direct.db (synthetic) ─────────────────────────────────────
const IGT = Date.UTC(2026, 1, 4, 5, 6, 7);
let ig = null;
{
    ok('igMs: µs / ms / s', AD.igMs(IGT * 1000) === IGT && AD.igMs(IGT) === IGT && AD.igMs(IGT / 1000) === IGT);
    ok('igMs: 0 / null → null', AD.igMs(0) === null && AD.igMs(null) === null && AD.igMs('x') === null);
    const IGD = path.join(TMP, 'extracted', 'appdata', 'android', 'com.instagram.android'); fs.mkdirSync(IGD, { recursive: true });
    const igDb = path.join(IGD, 'direct.db');
    const db = new Sqlite(igDb);
    db.exec(`CREATE TABLE threads (_id INTEGER PRIMARY KEY, user_id TEXT, thread_id TEXT, recipient_ids TEXT, last_activity_time INTEGER, thread_info TEXT);
             CREATE TABLE messages (_id INTEGER PRIMARY KEY, user_id TEXT, server_item_id TEXT, client_item_id TEXT, thread_id TEXT, recipient_ids TEXT, timestamp INTEGER, message_type TEXT, text TEXT, message TEXT);`);
    const it = db.prepare('INSERT INTO threads (user_id, thread_id, recipient_ids, last_activity_time, thread_info) VALUES (?,?,?,?,?)');
    it.run('1000', 'TA', '2000', IGT * 1000, JSON.stringify({ users: [{ pk: 2000, username: 'synthetic_friend', full_name: 'Synthetic Friend' }] }));
    it.run('1000', 'TB', '2000,3000', IGT * 1000, JSON.stringify({ thread_title: 'Synthetic Group', users: [{ pk: '2000', username: 'synthetic_friend' }, { id: '3000' }] }));
    const im = db.prepare('INSERT INTO messages (_id, user_id, server_item_id, thread_id, timestamp, message_type, text, message) VALUES (?,?,?,?,?,?,?,?)');
    im.run(1, '1000', 'S1', 'TA', IGT * 1000, 'text', 'hello synthetic', JSON.stringify({ user_id: 1000 }));
    im.run(2, '1000', 'S2', 'TA', IGT + 1000, 'text', null, JSON.stringify({ user_id: '2000', text: 'reply from json' }));
    im.run(3, '1000', null, 'TA', IGT * 1000 + 2000000, 'link', null, JSON.stringify({ user_id: 2000, link: { text: 'see this', link_context: { link_url: 'https://example.invalid/x' } } }));
    im.run(4, '1000', 'S4', 'TB', IGT * 1000 + 3000000, 'media_share', null, JSON.stringify({ user_id: 3000 }));
    im.run(5, '1000', 'S5', 'TB', IGT * 1000 + 4000000, 'text', 'no sender stored', JSON.stringify({}));
    db.close();
    const igFiles = [{ kind: 'instagram-direct', srcPath: 'data/data/com.instagram.android/databases/direct.db', destPath: igDb }];
    const igBefore = stat(igDb);
    ig = AD.parseInstagramFiles(igFiles);
    ok('Instagram read, 5 messages, 2 threads', ig.read && ig.found && ig.messages.length === 5 && ig.threads.length === 2, { read: ig.read, n: ig.messages.length, t: ig.threads.length, e: ig.errors });
    ok('Instagram file unchanged', stat(igDb) === igBefore && !fs.existsSync(igDb + '-journal'));
    const m = (n) => ig.messages.find(x => x.id === 'ig-' + n) || {};
    ok('sent: direction out, to the other user by username', m(1).direction === 'out' && m(1).address === 'synthetic_friend' && m(1).toAddresses[0] === 'synthetic_friend' && m(1).body === 'hello synthetic');
    ok('received: direction in, text from message JSON, ms time tolerated', m(2).direction === 'in' && m(2).body === 'reply from json' && m(2).timestamp === IGT + 1000 && m(2).senderName === 'Synthetic Friend');
    ok('time in µs converted', m(1).timestamp === IGT);
    ok('link: text + url from stored JSON', m(3).body === 'see this https://example.invalid/x' && m(3).contentType === 'link');
    ok('person key uses the stored user id', m(1).personKey === 'instagram:2000' && m(2).personKey === 'instagram:2000');
    ok('no username → id label, never invented', m(4).address === 'Instagram user id 3000' && m(4).body === '' && m(4).contentType === 'media_share');
    ok('group thread title kept', m(4).threadName === 'Synthetic Group' && m(4).threadId === 'ig:TB');
    ok('missing sender id → direction not available', m(5).direction === '' && m(5).fields.some(f => /^Direction basis/.test(f[0]) && /not available/.test(f[1])));
    ok('missing server id → "no value"', m(3).fields.some(f => /^Server item id/.test(f[0]) && f[1] === 'no value'));
    ok('stored time kept with its unit', m(1).fields.some(f => /^Time \(messages\.timestamp\)/.test(f[0]) && f[1] === String(IGT * 1000) && /microseconds/.test(f[2])));
    ok('locator fields', m(4).table === 'messages' && m(4).rowid === 4 && /direct\.db$/.test(m(4).member));
    const ta = ig.threads.find(t => t.threadId === 'ig:TA') || {};
    ok('thread: count + latest + address', ta.messageCount === 3 && ta.latestTimestamp === IGT + 2000 && ta.addresses.includes('synthetic_friend'));
    ok('Instagram: no verdict words', !ig.messages.some(x => x.fields.some(f => VERDICT.test(String(f[0]) + ' ' + String(f[1]) + ' ' + String(f[2] || '')))));
    ok('no direct.db in list → not found', AD.parseInstagramFiles([]).found === false);
    const junk = path.join(IGD, 'junk.db'); fs.writeFileSync(junk, 'not sqlite at all');
    const jr = AD.parseInstagramFiles([{ kind: 'instagram-direct', srcPath: 'x/direct.db', destPath: junk }]);
    ok('non-SQLite direct.db: not read, error recorded', jr.found && !jr.read && jr.messages.length === 0 && jr.errors.length === 1);
}

// ── evidence push wiring (CellebriteModule) ─────────────────────────────
{
    const win = {
        console, Date, Number, Math, JSON, Map, Set, Promise, setTimeout, clearTimeout,
        viperToast() {}, alert() {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-module.js'), 'utf8'), win);
    const mod = new win.CellebriteModule('c-1', 'T-1', 'Test');
    const imp = { id: 'imp-1', sourceTool: 'graykey', platform: 'android', flagged: { appdata: [v10.id, 'missing-id'] } };
    mod._parsedCache.set(imp.id, { device: { device: {} }, appdata: { records: res.records } });
    mod.loadSurface = async (id, s) => (mod._parsedCache.get(id) || {})[s] ?? null;
    mod._resolveFlagged(imp).then((out) => {
        ok('resolveFlagged: flagged app record only', out.appdata.length === 1 && out.appdata[0].id === v10.id, out.appdata);
        const row = out.appdata[0] || {};
        ok('resolveFlagged: row fields', row.app === 'Chrome' && row.time === new Date(T1).toISOString() && /History › visits › row 10$/.test(row.location));
        const cfg = mod._buildSectionConfigs(imp, out).find(c => c.id === 'appdata');
        ok('section config present', cfg && cfg.items.length === 1 && cfg.columns.some(c => c.field === 'url'));
        const cite = mod._citationFor(imp, 'appdata', row);
        ok('citation points at the History row', cite.record && cite.record.member === 'History' && cite.record.table === 'visits' && cite.record.rowid === 10 && cite.values[0] === 'Synthetic Article', cite);
        const iosCite = mod._citationFor({ id: 'i', platform: 'ios', sourceTool: 'graykey' }, 'appdata', { title: 't', member: 'private/var/mobile/Library/Safari/History.db', table: 'history_visits', rowid: 7 });
        ok('citation on iOS uses the same path', iosCite.record && iosCite.record.member === 'History.db' && iosCite.record.rowid === 7);
        const igCite = mod._citationFor(imp, 'sms', ig.messages.find(x => x.id === 'ig-1'));
        ok('Instagram citation: direct.db › messages › row', igCite.record && igCite.record.member === 'direct.db' && igCite.record.table === 'messages' && igCite.record.rowid === 1 && igCite.values.includes('hello synthetic') && igCite.values.includes('synthetic_friend'), igCite);
        const igCite4 = mod._citationFor(imp, 'sms', ig.messages.find(x => x.id === 'ig-4'));
        ok('Instagram citation: VIPER id label not used as a search value', !igCite4.values.some(v => /Instagram user id/.test(v)) && igCite4.record.rowid === 4);
        finish();
    }).catch((e) => { ok('resolveFlagged threw', false, e && e.message); finish(); });
}

function finish() {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
}
