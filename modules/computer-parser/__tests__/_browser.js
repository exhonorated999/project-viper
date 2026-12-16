/**
 * Computer Parser — shared test helper: synthetic browser databases (EXAMPLE DATA ONLY; example.com /
 * example.org / example.net addresses, user ExampleUser). Not a test file by itself.
 *
 *   const B = exampleBrowsers(Database, tmpDir)   // Database = better-sqlite3 (runs under Electron)
 *   B.files   { '\\Users\\ExampleUser\\...': Buffer }   History (+ -wal), Bookmarks, places.sqlite, a damaged History,
 *             Chrome Network\Cookies + Web Data, Firefox cookies.sqlite + formhistory.sqlite, and the saved download file
 *   B.deleted [{ path, buf }]                           files present only as deleted entries
 *   B.streams { path: { name, buf } }                    Zone.Identifier streams (for an NTFS fake source)
 *   B.expect  values the tests compare with
 */
'use strict';
const fs = require('fs');
const path = require('path');

const WK_EPOCH_MS = 11644473600000;
const wk = (ms, us) => BigInt(ms + WK_EPOCH_MS) * 1000n + BigInt(us || 0);
const pr = (ms, us) => BigInt(ms) * 1000n + BigInt(us || 0);
const HOME = '\\Users\\ExampleUser';
const CH = HOME + '\\AppData\\Local\\Google\\Chrome\\User Data';
const ED = HOME + '\\AppData\\Local\\Microsoft\\Edge\\User Data';
const FF = HOME + '\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\ab12cd34.default-release';

const T = {
    v1: Date.UTC(2025, 2, 1, 10, 0, 0), v2: Date.UTC(2025, 2, 2, 11, 30, 0), v3: Date.UTC(2025, 2, 3, 12, 0, 0), v4: Date.UTC(2025, 2, 4, 9, 15, 0),
    d5: Date.UTC(2025, 2, 5, 8, 0, 0), d6: Date.UTC(2025, 2, 6, 8, 0, 0), d7: Date.UTC(2025, 2, 7, 8, 0, 0),
    f1: Date.UTC(2025, 3, 1, 14, 0, 0), f2: Date.UTC(2025, 3, 2, 15, 0, 0), f3: Date.UTC(2025, 3, 3, 16, 0, 0),
    c1: Date.UTC(2025, 4, 1, 9, 0, 0), c2: Date.UTC(2025, 4, 2, 9, 0, 0), c3: Date.UTC(2025, 4, 3, 9, 0, 0), cx: Date.UTC(2026, 4, 1, 0, 0, 0),
    a1: Date.UTC(2025, 5, 1, 12, 0, 0), a2: Date.UTC(2025, 5, 9, 12, 0, 0),
};

const CHROME_SCHEMA = `
CREATE TABLE urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0 NOT NULL);
CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL);
CREATE TABLE keyword_search_terms (keyword_id INTEGER NOT NULL, url_id INTEGER NOT NULL, term LONGVARCHAR NOT NULL, normalized_term LONGVARCHAR NOT NULL);
CREATE TABLE downloads (id INTEGER PRIMARY KEY, guid VARCHAR NOT NULL, current_path LONGVARCHAR NOT NULL, target_path LONGVARCHAR NOT NULL, start_time INTEGER NOT NULL, received_bytes INTEGER NOT NULL, total_bytes INTEGER NOT NULL, state INTEGER NOT NULL, danger_type INTEGER NOT NULL, interrupt_reason INTEGER NOT NULL, hash BLOB NOT NULL, end_time INTEGER NOT NULL, opened INTEGER NOT NULL, last_access_time INTEGER NOT NULL, transient INTEGER NOT NULL, referrer VARCHAR NOT NULL, site_url VARCHAR NOT NULL, tab_url VARCHAR NOT NULL, tab_referrer_url VARCHAR NOT NULL, http_method VARCHAR NOT NULL, by_ext_id VARCHAR NOT NULL, by_ext_name VARCHAR NOT NULL, etag VARCHAR NOT NULL, last_modified VARCHAR NOT NULL, mime_type VARCHAR(255) NOT NULL, original_mime_type VARCHAR(255) NOT NULL);
CREATE TABLE downloads_url_chains (id INTEGER NOT NULL, chain_index INTEGER NOT NULL, url LONGVARCHAR NOT NULL, PRIMARY KEY (id, chain_index));`;

const FF_SCHEMA = `
CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, rev_host LONGVARCHAR, visit_count INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0 NOT NULL, typed INTEGER DEFAULT 0 NOT NULL, frecency INTEGER DEFAULT -1 NOT NULL, last_visit_date INTEGER, guid TEXT, foreign_count INTEGER DEFAULT 0 NOT NULL, url_hash INTEGER DEFAULT 0 NOT NULL);
CREATE TABLE moz_historyvisits (id INTEGER PRIMARY KEY, from_visit INTEGER, place_id INTEGER, visit_date INTEGER, visit_type INTEGER, session INTEGER);
CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER DEFAULT NULL, parent INTEGER, position INTEGER, title LONGVARCHAR, keyword_id INTEGER, folder_type TEXT, dateAdded INTEGER, lastModified INTEGER, guid TEXT, syncStatus INTEGER NOT NULL DEFAULT 0, syncChangeCounter INTEGER NOT NULL DEFAULT 1);
CREATE TABLE moz_anno_attributes (id INTEGER PRIMARY KEY, name VARCHAR(32) UNIQUE NOT NULL);
CREATE TABLE moz_annos (id INTEGER PRIMARY KEY, place_id INTEGER NOT NULL, anno_attribute_id INTEGER, content LONGVARCHAR, flags INTEGER DEFAULT 0, expiration INTEGER DEFAULT 0, type INTEGER DEFAULT 0, dateAdded INTEGER DEFAULT 0, lastModified INTEGER DEFAULT 0);`;

function dl(id, o) {
    return Object.assign({
        id, guid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`, current_path: o.target, target_path: o.target, start_time: 0n, received_bytes: 0, total_bytes: 0,
        state: 1, danger_type: 0, interrupt_reason: 0, hash: Buffer.alloc(0), end_time: 0n, opened: 0, last_access_time: 0n, transient: 0,
        referrer: '', site_url: '', tab_url: '', tab_referrer_url: '', http_method: 'GET', by_ext_id: '', by_ext_name: '', etag: '', last_modified: '', mime_type: '', original_mime_type: '',
    }, o);
}

function exampleBrowsers(Database, tmpDir) {
    const dir = fs.mkdtempSync(path.join(tmpDir, 'brfx-'));
    const files = {};

    // Chrome, profile Default: WAL mode; visit 4, its URL and download 1 are only in the -wal file.
    {
        const f = path.join(dir, 'chrome.db');
        const db = new Database(f);
        db.pragma('journal_mode = WAL');
        db.pragma('wal_autocheckpoint = 0');
        db.exec(CHROME_SCHEMA);
        const U = db.prepare('INSERT INTO urls (id, url, title, visit_count, typed_count, last_visit_time, hidden) VALUES (?, ?, ?, ?, ?, ?, ?)');
        const V = db.prepare('INSERT INTO visits (id, url, visit_time, from_visit, transition, segment_id, visit_duration) VALUES (?, ?, ?, ?, ?, 0, ?)');
        const D = db.prepare(`INSERT INTO downloads VALUES (@id, @guid, @current_path, @target_path, @start_time, @received_bytes, @total_bytes, @state, @danger_type, @interrupt_reason, @hash, @end_time, @opened, @last_access_time, @transient, @referrer, @site_url, @tab_url, @tab_referrer_url, @http_method, @by_ext_id, @by_ext_name, @etag, @last_modified, @mime_type, @original_mime_type)`);
        const C = db.prepare('INSERT INTO downloads_url_chains VALUES (?, ?, ?)');
        U.run(1, 'https://www.example.com/', 'Example Domain', 2, 1, wk(T.v2), 0);
        U.run(2, 'https://www.example.org/search?q=example+query', 'example query - Example Search', 1, 0, wk(T.v3), 0);
        U.run(4, 'https://www.example.com/never-visited', 'Never visited', 0, 0, 0n, 1);
        V.run(1, 1, wk(T.v1, 123456), 0, 0x30000001, 5000000);
        V.run(2, 1, wk(T.v2), 1, 0, 0);
        V.run(3, 2, wk(T.v3), 0, 0x30000009, 0);
        db.prepare('INSERT INTO keyword_search_terms VALUES (2, 2, ?, ?)').run('example query', 'example query');
        D.run(dl(2, { target: 'C:\\Users\\ExampleUser\\Downloads\\gone.pdf', start_time: wk(T.d6), state: 2, received_bytes: 100, total_bytes: 9000, interrupt_reason: 40, mime_type: 'application/pdf' }));
        C.run(2, 0, 'https://www.example.net/gone.pdf');
        D.run(dl(3, { target: 'D:\\Saved\\other.txt', start_time: wk(T.d7), received_bytes: 10, total_bytes: 10, mime_type: 'text/plain' }));
        C.run(3, 0, 'https://www.example.net/other.txt');
        D.run(dl(4, { target: 'C:\\Users\\ExampleUser\\Downloads\\old.txt', start_time: wk(T.d5), received_bytes: 5, total_bytes: 5 }));
        C.run(4, 0, 'https://www.example.net/old.txt');
        db.pragma('wal_checkpoint(TRUNCATE)');
        // after the checkpoint: only in the -wal
        U.run(3, 'https://downloads.example.net/files/example-setup.zip', '', 1, 0, wk(T.v4), 0);
        V.run(4, 3, wk(T.v4), 0, 0x30000000, 0);
        D.run(dl(1, { target: 'C:\\Users\\ExampleUser\\Downloads\\example-setup.zip', start_time: wk(T.v4), end_time: wk(T.v4 + 3000), received_bytes: 2048, total_bytes: 2048,
            opened: 1, last_access_time: wk(T.d5), referrer: 'https://www.example.net/', tab_url: 'https://www.example.net/get', mime_type: 'application/zip', original_mime_type: 'application/zip' }));
        C.run(1, 0, 'https://www.example.net/get');
        C.run(1, 1, 'https://www.example.net/redirect');
        C.run(1, 2, 'https://downloads.example.net/files/example-setup.zip');
        files[CH + '\\Default\\History'] = fs.readFileSync(f);
        files[CH + '\\Default\\History-wal'] = fs.readFileSync(f + '-wal');
        db.close();
    }
    files[CH + '\\Default\\Bookmarks'] = Buffer.from(JSON.stringify({
        checksum: '00000000000000000000000000000000',
        roots: {
            bookmark_bar: { children: [
                { date_added: String(wk(T.v1)), date_last_used: '0', guid: '00000000-0000-4000-8000-000000000005', id: '5', name: 'Example Domain', type: 'url', url: 'https://www.example.com/' },
                { children: [{ date_added: String(wk(T.v2)), date_last_used: String(wk(T.v3)), guid: '00000000-0000-4000-8000-000000000007', id: '7', name: 'Example Org', type: 'url', url: 'https://www.example.org/' }],
                    date_added: String(wk(T.v1)), guid: '00000000-0000-4000-8000-000000000006', id: '6', name: 'Work', type: 'folder' },
            ], id: '1', name: 'Bookmarks bar', type: 'folder' },
            other: { children: [], id: '2', name: 'Other bookmarks', type: 'folder' },
            synced: { children: [], id: '3', name: 'Mobile bookmarks', type: 'folder' },
        },
        version: 1,
    }, null, 3), 'utf8');
    files[CH + '\\Profile 2\\History'] = Buffer.alloc(4096, 0x41);    // damaged: not a database

    // Edge, Profile 1: an older layout (no visit_duration, no downloads / search tables), rollback-journal mode.
    {
        const f = path.join(dir, 'edge.db');
        const db = new Database(f);
        db.exec(`CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER);
                 CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, from_visit INTEGER, transition INTEGER);`);
        db.prepare('INSERT INTO urls VALUES (1, ?, ?, 1, 0, ?, 0)').run('https://edge.example.com/', 'Edge Example', wk(T.v2));
        db.prepare('INSERT INTO visits VALUES (1, 1, ?, 0, 1)').run(wk(T.v2));
        db.close();
        files[ED + '\\Profile 1\\History'] = fs.readFileSync(f);
    }

    // Firefox
    {
        const f = path.join(dir, 'places.db');
        const db = new Database(f);
        db.exec(FF_SCHEMA);
        const P = db.prepare('INSERT INTO moz_places (id, url, title, visit_count, typed, last_visit_date, guid) VALUES (?, ?, ?, ?, ?, ?, ?)');
        P.run(1, 'https://www.example.com/ff', 'Example FF', 2, 1, pr(T.f3), 'AAAAAAAAAAA1');
        P.run(2, 'https://downloads.example.net/files/example-ff.zip', null, 1, 0, pr(T.f2), 'AAAAAAAAAAA2');
        P.run(3, 'https://www.example.org/tagged', 'Tagged Example', 0, 0, null, 'AAAAAAAAAAA3');
        const HV = db.prepare('INSERT INTO moz_historyvisits VALUES (?, ?, ?, ?, ?, 0)');
        HV.run(1, 0, 1, pr(T.f1, 654321), 2);
        HV.run(2, 0, 2, pr(T.f2), 7);
        HV.run(3, 1, 1, pr(T.f3), 1);
        const BM = db.prepare('INSERT INTO moz_bookmarks (id, type, fk, parent, position, title, dateAdded, lastModified, guid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
        BM.run(1, 2, null, 0, 0, '', pr(T.f1), pr(T.f1), 'root________');
        BM.run(2, 2, null, 1, 0, 'menu', pr(T.f1), pr(T.f1), 'menu________');
        BM.run(3, 2, null, 1, 1, 'toolbar', pr(T.f1), pr(T.f1), 'toolbar_____');
        BM.run(4, 2, null, 1, 2, 'tags', pr(T.f1), pr(T.f1), 'tags________');
        BM.run(5, 2, null, 1, 3, 'unfiled', pr(T.f1), pr(T.f1), 'unfiled_____');
        BM.run(6, 1, 1, 3, 0, 'Example FF bookmark', pr(T.f1), pr(T.f2), 'BBBBBBBBBBB6');
        BM.run(7, 2, null, 2, 0, 'Reading', pr(T.f1), pr(T.f1), 'BBBBBBBBBBB7');
        BM.run(8, 1, 3, 7, 0, 'Tagged Example', pr(T.f2), pr(T.f2), 'BBBBBBBBBBB8');
        BM.run(9, 2, null, 4, 0, 'exampletag', pr(T.f2), pr(T.f2), 'BBBBBBBBBBB9');
        BM.run(10, 1, 3, 9, 0, null, pr(T.f2), pr(T.f2), 'BBBBBBBBBB10');
        db.exec("INSERT INTO moz_anno_attributes VALUES (1, 'downloads/destinationFileURI'), (2, 'downloads/metaData'), (3, 'downloads/destinationFileName')");
        const AN = db.prepare('INSERT INTO moz_annos (id, place_id, anno_attribute_id, content, dateAdded, lastModified) VALUES (?, ?, ?, ?, ?, ?)');
        AN.run(1, 2, 1, 'file:///C:/Users/ExampleUser/Downloads/example%20ff.zip', pr(T.f2), pr(T.f2));
        AN.run(2, 2, 2, JSON.stringify({ state: 1, endTime: T.f2 + 4000, fileSize: 4096 }), pr(T.f2), pr(T.f2));
        AN.run(3, 2, 3, 'example ff.zip', pr(T.f2), pr(T.f2));
        db.close();
        files[FF + '\\places.sqlite'] = fs.readFileSync(f);
    }

    // Cookies and form data (values are example strings the tests look for in secrets only).
    const VALS = { ckPlain: 'EXAMPLE-COOKIE-VALUE-PLAIN', ckSession: 'EXAMPLE-COOKIE-VALUE-SESSION', ckEnc: Buffer.concat([Buffer.from('v10', 'latin1'), Buffer.alloc(16, 0xAB)]),
        acEmail: 'someone@example.com', acText: 'example form text', ffCk1: 'EXAMPLE-FF-COOKIE-1', ffCk2: 'EXAMPLE-FF-COOKIE-2', ffSearch: 'example ff search words', ffUser: 'exampleformuser' };
    {
        const f = path.join(dir, 'cookies.db');
        const db = new Database(f);
        db.exec(`CREATE TABLE cookies(creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL,
            path TEXT NOT NULL, expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL, is_httponly INTEGER NOT NULL, last_access_utc INTEGER NOT NULL, has_expires INTEGER NOT NULL,
            is_persistent INTEGER NOT NULL, priority INTEGER NOT NULL, samesite INTEGER NOT NULL, source_scheme INTEGER NOT NULL, source_port INTEGER NOT NULL, last_update_utc INTEGER NOT NULL);`);
        const K = db.prepare('INSERT INTO cookies VALUES (?, ?, \'\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 2, 443, ?)');
        K.run(wk(T.c1), '.example.com', 'example_pref', VALS.ckPlain, Buffer.alloc(0), '/', wk(T.cx), 1, 0, wk(T.c2), 1, 1, 1, wk(T.c1));
        K.run(wk(T.c2), 'www.example.org', 'example_sid', '', VALS.ckEnc, '/account', wk(T.cx), 1, 1, wk(T.c3), 1, 1, 0, wk(T.c2));
        K.run(wk(T.c3), 'example.net', 'example_session', VALS.ckSession, Buffer.alloc(0), '/', 0n, 0, 0, wk(T.c3), 0, 0, -1, wk(T.c3));
        db.close();
        files[CH + '\\Default\\Network\\Cookies'] = fs.readFileSync(f);
    }
    {
        const f = path.join(dir, 'webdata.db');
        const db = new Database(f);
        db.exec(`CREATE TABLE autofill (name VARCHAR, value VARCHAR, value_lower VARCHAR, date_created INTEGER DEFAULT 0, date_last_used INTEGER DEFAULT 0, count INTEGER DEFAULT 1, PRIMARY KEY (name, value));
                 CREATE TABLE keywords (id INTEGER PRIMARY KEY, short_name VARCHAR NOT NULL, keyword VARCHAR NOT NULL);`);
        const AF = db.prepare('INSERT INTO autofill VALUES (?, ?, ?, ?, ?, ?)');
        AF.run('email', VALS.acEmail, VALS.acEmail.toLowerCase(), Math.floor(T.a1 / 1000), Math.floor(T.a2 / 1000), 3);
        AF.run('comment', VALS.acText, VALS.acText.toLowerCase(), Math.floor(T.a1 / 1000), Math.floor(T.a1 / 1000), 1);
        db.prepare("INSERT INTO keywords VALUES (2, 'Example Search', 'example.org')").run();
        db.close();
        files[CH + '\\Default\\Web Data'] = fs.readFileSync(f);
    }
    {
        const f = path.join(dir, 'ffcookies.db');
        const db = new Database(f);
        db.exec(`CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, lastAccessed INTEGER,
            creationTime INTEGER, isSecure INTEGER, isHttpOnly INTEGER, inBrowserElement INTEGER DEFAULT 0, sameSite INTEGER DEFAULT 0, rawSameSite INTEGER DEFAULT 0, schemeMap INTEGER DEFAULT 0);`);
        const FC = db.prepare('INSERT INTO moz_cookies (id, originAttributes, name, value, host, path, expiry, lastAccessed, creationTime, isSecure, isHttpOnly, sameSite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        FC.run(1, '', 'ff_pref', VALS.ffCk1, '.example.com', '/', T.cx, pr(T.f2), pr(T.f1), 1, 0, 1);              // expiry in milliseconds (newer Firefox)
        FC.run(2, '^userContextId=2', 'ff_sid', VALS.ffCk2, 'www.example.org', '/', Math.floor(T.cx / 1000), pr(T.f3), pr(T.f2), 0, 1, 0);   // seconds (older)
        db.close();
        files[FF + '\\cookies.sqlite'] = fs.readFileSync(f);
    }
    {
        const f = path.join(dir, 'formhistory.db');
        const db = new Database(f);
        db.exec('CREATE TABLE moz_formhistory (id INTEGER PRIMARY KEY, fieldname TEXT NOT NULL, value TEXT NOT NULL, timesUsed INTEGER, firstUsed INTEGER, lastUsed INTEGER, guid TEXT);');
        const FH = db.prepare('INSERT INTO moz_formhistory VALUES (?, ?, ?, ?, ?, ?, ?)');
        FH.run(1, 'searchbar-history', VALS.ffSearch, 2, pr(T.f1), pr(T.f3), 'GGGGGGGGGGG1');
        FH.run(2, 'username', VALS.ffUser, 1, pr(T.f2), pr(T.f2), 'GGGGGGGGGGG2');
        db.close();
        files[FF + '\\formhistory.sqlite'] = fs.readFileSync(f);
    }

    const SAVED = HOME + '\\Downloads\\example-setup.zip';
    files[SAVED] = Buffer.from('PK\u0003\u0004 example data only', 'latin1');
    const zone = '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=https://www.example.net/\r\nHostUrl=https://downloads.example.net/files/example-setup.zip\r\n';
    return {
        files,
        deleted: [{ path: HOME + '\\Downloads\\old.txt', buf: Buffer.from('old example', 'latin1') }],
        streams: { [SAVED]: { name: 'example-setup.zip:Zone.Identifier', buf: Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(zone, 'utf16le')]) } },
        expect: {
            T, wk, pr, HOME, SAVED,
            CH_HIST: CH + '\\Default\\History', CH_BM: CH + '\\Default\\Bookmarks', CH_BAD: CH + '\\Profile 2\\History',
            ED_HIST: ED + '\\Profile 1\\History', FF_PLACES: FF + '\\places.sqlite',
            CH_CK: CH + '\\Default\\Network\\Cookies', CH_WD: CH + '\\Default\\Web Data', FF_CK: FF + '\\cookies.sqlite', FF_FH: FF + '\\formhistory.sqlite', VALS,
            V1_RAW: String(wk(T.v1, 123456)), F1_RAW: String(pr(T.f1, 654321)),
        },
    };
}

module.exports = { exampleBrowsers };
