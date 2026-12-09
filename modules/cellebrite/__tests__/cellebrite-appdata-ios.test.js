/**
 * Cellebrite / GrayKey — iOS app data: knowledgeC (device activity),
 * Notes (NoteStore.sqlite), Maps history (MapsSync).
 *
 * Synthetic databases built in a temp folder. Made-up bundle ids, words and
 * places. No real phone data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\electron\dist\electron.exe modules\cellebrite\__tests__\cellebrite-appdata-ios.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const AD = require(path.join(ROOT, 'modules', 'cellebrite', 'appdata-parser'));
const X = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-extractor'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const VERDICT = /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-appdata-ios-test-'));
const AP = (ms) => (ms - 978307200000) / 1000;      // Unix ms → Apple seconds
const T1 = Date.UTC(2026, 0, 2, 3, 4, 5);
const T2 = Date.UTC(2026, 0, 3, 10, 0, 0);
const G1 = '0A1B2C3D-0000-4000-8000-00000000AAAA';
const G2 = '0A1B2C3D-0000-4000-8000-00000000BBBB';
const fval = (rec, re) => { const f = rec && rec.fields.find(x => re.test(x[0])); return f ? f[1] : undefined; };

// ── extractor targets ───────────────────────────────────────────────────
{
    const k = X.matchTarget('private/var/mobile/Library/CoreDuet/Knowledge/knowledgeC.db');
    ok('knowledgeC matched', k && k.kind === 'ios-knowledgec', k);
    const kw = X.matchTarget('/private/var/mobile/Library/CoreDuet/Knowledge/knowledgeC.db-wal');
    ok('knowledgeC wal matched', kw && kw.kind === 'ios-knowledgec-wal' && path.dirname(kw.destSubpath) === path.dirname(k.destSubpath));
    const n = X.matchTarget(`private/var/mobile/Containers/Shared/AppGroup/${G1}/NoteStore.sqlite`);
    ok('NoteStore (AppGroup) matched', n && n.kind === 'ios-notes' && new RegExp(`notes[\\\\/]${G1}[\\\\/]NoteStore\\.sqlite$`).test(n.destSubpath), n && n.destSubpath);
    const nw = X.matchTarget(`private/var/mobile/Containers/Shared/AppGroup/${G1}/NoteStore.sqlite-wal`);
    ok('NoteStore wal rides along', nw && nw.kind === 'ios-notes' && path.dirname(nw.destSubpath) === path.dirname(n.destSubpath));
    const nl = X.matchTarget('private/var/mobile/Library/Notes/NoteStore.sqlite');
    ok('NoteStore (Library/Notes) matched', nl && nl.kind === 'ios-notes' && /notes[\\/]Library[\\/]NoteStore\.sqlite$/.test(nl.destSubpath));
    const m = X.matchTarget(`private/var/mobile/Containers/Shared/AppGroup/${G2}/Maps/MapsSync_0.0.1`);
    ok('MapsSync matched', m && m.kind === 'ios-maps-sync' && /maps[\\/].*MapsSync_0\.0\.1$/.test(m.destSubpath), m && m.destSubpath);
    const ms = X.matchTarget(`private/var/mobile/Containers/Shared/AppGroup/${G2}/Maps/MapsSync_0.0.1-shm`);
    ok('MapsSync shm rides along', ms && ms.kind === 'ios-maps-sync' && path.dirname(ms.destSubpath) === path.dirname(m.destSubpath));
    ok('other AppGroup files not matched', X.matchTarget(`private/var/mobile/Containers/Shared/AppGroup/${G2}/Maps/Other.db`) === null);
    ok('kinds are multi + extracted', X.MULTI_KINDS.has('ios-notes') && X.MULTI_KINDS.has('ios-maps-sync') &&
        X.isExtractKind('ios-notes') && X.isExtractKind('ios-maps-sync') && X.isExtractKind('ios-knowledgec'));
}

// ── synthetic knowledgeC ────────────────────────────────────────────────
const D = path.join(TMP, 'extracted'); fs.mkdirSync(D, { recursive: true });
const kcPath = path.join(D, 'knowledgeC.db');
{
    const db = new Sqlite(kcPath);
    db.exec(`CREATE TABLE ZOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INT, ZSTREAMNAME TEXT, ZSTARTDATE REAL, ZENDDATE REAL, ZCREATIONDATE REAL,
                ZSECONDSFROMGMT INT, ZVALUESTRING TEXT, ZVALUEINTEGER INT, ZVALUEDOUBLE REAL, ZSTRUCTUREDMETADATA INT, ZSOURCE INT);
             CREATE TABLE ZSOURCE (Z_PK INTEGER PRIMARY KEY, ZBUNDLEID TEXT, ZITEMID TEXT, ZGROUPID TEXT);
             CREATE TABLE ZSTRUCTUREDMETADATA (Z_PK INTEGER PRIMARY KEY, Z_ENT INT, Z_OPT INT, ZMETADATAHASH INT,
                Z_DKDIGITALHEALTHMETADATAKEY__WEBDOMAIN TEXT, Z_DKDIGITALHEALTHMETADATAKEY__WEBPAGEURL TEXT,
                Z_DKINTENTMETADATAKEY__INTENTCLASS TEXT, Z_DKINTENTMETADATAKEY__INTENTVERB TEXT, Z_DKINTENTMETADATAKEY__SERIALIZEDINTERACTION BLOB,
                Z_DKNOTIFICATIONUSAGEMETADATAKEY__BUNDLEID TEXT, Z_DKTOMBSTONEMETADATAKEY__EVENTSTREAMNAME TEXT,
                Z_DKAPPLICATIONACTIVITYMETADATAKEY__CONTENTDESCRIPTION TEXT);`);
    db.prepare('INSERT INTO ZSOURCE VALUES (1, ?, ?, NULL)').run('com.example.chat', 'item-1');
    const sm = db.prepare('INSERT INTO ZSTRUCTUREDMETADATA (Z_PK, ZMETADATAHASH, Z_DKDIGITALHEALTHMETADATAKEY__WEBDOMAIN, Z_DKDIGITALHEALTHMETADATAKEY__WEBPAGEURL, Z_DKINTENTMETADATAKEY__INTENTCLASS, Z_DKINTENTMETADATAKEY__INTENTVERB, Z_DKINTENTMETADATAKEY__SERIALIZEDINTERACTION, Z_DKNOTIFICATIONUSAGEMETADATAKEY__BUNDLEID, Z_DKTOMBSTONEMETADATAKEY__EVENTSTREAMNAME, Z_DKAPPLICATIONACTIVITYMETADATAKEY__CONTENTDESCRIPTION) VALUES (?,?,?,?,?,?,?,?,?,?)');
    sm.run(1, 99, 'example.invalid', 'https://example.invalid/page', null, null, null, null, null, null);
    sm.run(2, 99, null, null, 'INSendMessageIntent', 'SendMessage', Buffer.from([1, 2, 3, 4, 5]), null, null, null);
    sm.run(3, 99, null, null, null, null, null, 'com.example.chat', null, null);
    sm.run(4, 99, null, null, null, null, null, null, '/app/usage', null);
    sm.run(5, 99, null, null, null, null, null, null, null, 'Synthetic page heading');
    const o = db.prepare('INSERT INTO ZOBJECT VALUES (?,1,?,?,?,?,?,?,?,?,?,?)');
    o.run(1, '/app/usage', AP(T1), AP(T1 + 300000), AP(T1 + 301000), -18000, 'com.example.chat', null, null, null, null);
    o.run(2, '/app/webUsage', AP(T2), AP(T2 + 60000), AP(T2), -18000, 'com.apple.mobilesafari', null, null, 1, null);
    o.run(3, '/app/intents', AP(T2), AP(T2), AP(T2), -18000, 'abcdefgh', null, null, 2, 1);
    o.run(4, '/notification/usage', AP(T2), AP(T2), AP(T2), -18000, 'Receive', null, null, 3, null);
    o.run(5, '/device/isLocked', AP(T2), AP(T2 + 5000), AP(T2), -18000, null, 1, null, null, null);
    o.run(6, '/event/tombstone', AP(T2), AP(T2), AP(T2), -18000, 'x-uuid', null, null, 4, null);
    o.run(7, '/knowledge-sync-addition-window/ABC', AP(T2), AP(T2), AP(T2), -18000, 'sync', null, null, null, null);
    o.run(8, '/made/upStream', AP(T2), null, AP(T2), 3600, 'abc', null, null, null, null);
    o.run(9, '/app/usage', -63114076800, -63114076800, AP(T2), -18000, 'com.example.chat', null, null, null, null);
    o.run(10, '/app/activity', AP(T2), AP(T2), AP(T2), -18000, 'com.example.notes', null, null, 5, null);
    db.close();
}

// ── synthetic NoteStore ─────────────────────────────────────────────────
const pbVar = (n) => { const b = []; do { let x = n & 0x7f; n = Math.floor(n / 128); if (n) x |= 0x80; b.push(x); } while (n); return Buffer.from(b); };
const pbLen = (no, buf) => Buffer.concat([pbVar(no * 8 + 2), pbVar(buf.length), buf]);
const pbInt = (no, v) => Buffer.concat([pbVar(no * 8), pbVar(v)]);
const noteBlob = (text) => zlib.gzipSync(Buffer.concat([pbInt(1, 0), pbLen(2, Buffer.concat([pbInt(2, 0), pbLen(3, Buffer.concat([pbLen(2, Buffer.from(text, 'utf8')), pbInt(5, 7)]))]))]));
const nsDir = path.join(D, 'appdata', 'ios', 'notes', G1); fs.mkdirSync(nsDir, { recursive: true });
const nsPath = path.join(nsDir, 'NoteStore.sqlite');
const LONG = 'w'.repeat(50010);
{
    const db = new Sqlite(nsPath);
    db.exec(`CREATE TABLE Z_PRIMARYKEY (Z_ENT INT, Z_NAME TEXT, Z_SUPER INT, Z_MAX INT);
             CREATE TABLE ZICCLOUDSYNCINGOBJECT (Z_PK INTEGER PRIMARY KEY, Z_ENT INT, ZTITLE1 TEXT, ZSNIPPET TEXT, ZFOLDER INT,
                ZISPASSWORDPROTECTED INT, ZMARKEDFORDELETION INT, ZIDENTIFIER TEXT, ZISPINNED INT,
                ZCREATIONDATE3 REAL, ZCREATIONDATE1 REAL, ZMODIFICATIONDATE1 REAL, ZTITLE2 TEXT);
             CREATE TABLE ZICNOTEDATA (Z_PK INTEGER PRIMARY KEY, ZNOTE INT, ZCRYPTOINITIALIZATIONVECTOR BLOB, ZCRYPTOTAG BLOB, ZDATA BLOB);`);
    db.prepare('INSERT INTO Z_PRIMARYKEY VALUES (11, ?, 0, 0), (14, ?, 0, 0)').run('ICNote', 'ICFolder');
    const o = db.prepare('INSERT INTO ZICCLOUDSYNCINGOBJECT VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    o.run(1, 14, null, null, null, 0, 0, 'F-1', 0, null, null, null, 'Errands');
    o.run(2, 11, 'Shopping', 'milk', 1, 0, 0, 'N-2', 1, AP(T1), null, AP(T2), null);
    o.run(3, 11, 'Private', null, 1, 1, 0, 'N-3', 0, AP(T1), null, AP(T1), null);
    o.run(4, 11, 'Broken', null, null, 0, 1, 'N-4', 0, null, AP(T2), null, null);
    o.run(5, 11, null, 'just a snippet', null, 0, 0, 'N-5', 0, null, null, null, null);
    o.run(6, 11, 'Long one', null, null, 0, 0, 'N-6', 0, AP(T1), null, null, null);
    const d = db.prepare('INSERT INTO ZICNOTEDATA (Z_PK, ZNOTE, ZCRYPTOTAG, ZDATA) VALUES (?,?,?,?)');
    d.run(1, 2, null, noteBlob('Shopping\nmilk, bread — ünïcode'));
    d.run(2, 3, Buffer.from([9, 9, 9]), Buffer.from([1, 2, 3, 4]));
    d.run(3, 4, null, zlib.gzipSync(Buffer.from([0x0f, 0x01, 0x02])));
    d.run(4, 6, null, noteBlob(LONG));
    db.close();
}

// ── synthetic MapsSync ──────────────────────────────────────────────────
const mpDir = path.join(D, 'appdata', 'ios', 'maps', G2); fs.mkdirSync(mpDir, { recursive: true });
const mpPath = path.join(mpDir, 'MapsSync_0.0.1');
{
    const db = new Sqlite(mpPath);
    db.exec(`CREATE TABLE Z_PRIMARYKEY (Z_ENT INT, Z_NAME TEXT, Z_SUPER INT, Z_MAX INT);
             CREATE TABLE ZHISTORYITEM (Z_PK INTEGER PRIMARY KEY, Z_ENT INT, ZQUERY TEXT, ZLOCATIONDISPLAY TEXT, ZCUSTOMNAME TEXT,
                ZCREATETIME REAL, ZMODIFICATIONTIME REAL, ZLATITUDE REAL, ZLONGITUDE REAL, ZNAVIGATIONINTERRUPTED INT,
                ZMAPITEMSTORAGE BLOB, ZROUTEREQUESTSTORAGE BLOB);
             CREATE TABLE ZFAVORITEITEM (Z_PK INTEGER PRIMARY KEY, ZCUSTOMNAME TEXT);
             INSERT INTO ZFAVORITEITEM VALUES (1, 'Home');`);
    db.prepare('INSERT INTO Z_PRIMARYKEY VALUES (15,?,13,0),(19,?,13,0),(21,?,13,0)').run('HistoryDirectionsItem', 'HistoryPlaceItem', 'HistorySearchItem');
    const h = db.prepare('INSERT INTO ZHISTORYITEM VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
    h.run(1, 21, 'coffee beans', 'Springfield', null, AP(T1), AP(T1), 39.5, -104.9, null, null, null);
    h.run(2, 19, null, null, null, AP(T2), AP(T2), 0, 0, null, Buffer.alloc(40), null);
    h.run(3, 15, null, null, null, AP(T2), AP(T2), null, null, 0, null, Buffer.alloc(12));
    h.run(4, 99, null, null, null, AP(T2), null, null, null, null, null, null);
    db.close();
}

const files = [
    { kind: 'ios-knowledgec', srcPath: 'private/var/mobile/Library/CoreDuet/Knowledge/knowledgeC.db', destPath: kcPath },
    { kind: 'ios-notes', srcPath: `private/var/mobile/Containers/Shared/AppGroup/${G1}/NoteStore.sqlite`, destPath: nsPath },
    { kind: 'ios-notes', srcPath: `private/var/mobile/Containers/Shared/AppGroup/${G1}/NoteStore.sqlite-wal`, destPath: nsPath + '-wal' },
    { kind: 'ios-maps-sync', srcPath: `private/var/mobile/Containers/Shared/AppGroup/${G2}/Maps/MapsSync_0.0.1`, destPath: mpPath },
];
const srcs = AD.sourcesOf(files, { appNames: { 'com.example.chat': 'Example Chat' } });
ok('sources: knowledgeC, notes, maps (journal skipped)', srcs.map(s => s.type).join() === 'knowledgec,notes,maps', srcs.map(s => s.type));

const stat = (p) => { const s = fs.statSync(p); return s.size + ':' + s.mtimeMs; };
const before = [kcPath, nsPath, mpPath].map(stat);
const res = AD.parseAppData(files, { appNames: { 'com.example.chat': 'Example Chat' } });
const by = (id) => res.records.find(r => r.id === id);
ok('extracted databases unchanged (read from copies)', [kcPath, nsPath, mpPath].map(stat).join() === before.join());
ok('all three sources read', res.sources.every(s => s.read), res.sources);

// knowledgeC
{
    const u = by('knowledgec:ZOBJECT:1');
    ok('kc: app usage row', u && u.category === 'Device activity: App in use' && u.app === 'Example Chat' && u.appId === 'com.example.chat', u && [u.category, u.app]);
    ok('kc: start converted', u && u.timestamp === T1 && u.timeLabel === 'Start');
    ok('kc: duration 300 s', fval(u, /^Duration/) === '300 s');
    ok('kc: offset label', /-18000 s \(UTC-05:00\)/.test(fval(u, /ZSECONDSFROMGMT/)) && /UTC-05:00/.test(u.timeNote));
    ok('kc: start as stored kept', fval(u, /ZSTARTDATE/) === String(AP(T1)));
    const w = by('knowledgec:ZOBJECT:2');
    ok('kc: web usage domain + address', w && w.title === 'example.invalid' && w.url === 'https://example.invalid/page' && w.appId === 'com.apple.mobilesafari');
    ok('kc: metadata field labelled with column', /^Web domain \(ZSTRUCTUREDMETADATA\.Z_DKDIGITALHEALTHMETADATAKEY__WEBDOMAIN\)$/.test(w.fields.find(f => /Web domain/.test(f[0]))[0]));
    const i = by('knowledgec:ZOBJECT:3');
    ok('kc: intent title + app from ZSOURCE', i && i.title === 'INSendMessageIntent SendMessage' && i.appId === 'com.example.chat', i && [i.title, i.appId]);
    ok('kc: blob metadata not decoded', /^binary value, 5 bytes \(not decoded\)$/.test(fval(i, /SERIALIZEDINTERACTION/)));
    ok('kc: source bundle field', fval(i, /ZSOURCE\.ZBUNDLEID/) === 'com.example.chat' && fval(i, /ZSOURCE\.ZITEMID/) === 'item-1');
    const n = by('knowledgec:ZOBJECT:4');
    ok('kc: notification app from metadata bundle id', n && n.appId === 'com.example.chat' && n.title === 'Example Chat: Receive');
    const l = by('knowledgec:ZOBJECT:5');
    ok('kc: lock value as stored with reading note', l && /^Value 1 \(/.test(l.title) && /generally read as locked/.test(l.fields.find(f => /ZVALUEINTEGER/.test(f[0]))[2]));
    ok('kc: no bundle → knowledgeC label', l && l.app === 'knowledgeC (device activity)' && l.appId === 'com.apple.coreduet');
    const t = by('knowledgec:ZOBJECT:6');
    ok('kc: tombstone', t && t.title === 'Removal record for /app/usage' && t.category === 'Device activity: knowledgeC removal record');
    ok('kc: sync rows skipped + noted', !by('knowledgec:ZOBJECT:7') && res.errors.some(e => /1 sync bookkeeping row/.test(e)));
    const x = by('knowledgec:ZOBJECT:8');
    ok('kc: unknown stream kept generically', x && x.category === 'Device activity: knowledgeC stream /made/upStream' && x.title === 'abc');
    ok('kc: missing end → not available', fval(x, /^Duration/) === 'not available' && fval(x, /^End \(UTC\)/) === 'no value');
    const p = by('knowledgec:ZOBJECT:9');
    ok('kc: placeholder pre-1970 start not converted', p && p.timestamp === null && /before 1970/.test(fval(p, /^Start note/)));
    const a = by('knowledgec:ZOBJECT:10');
    ok('kc: activity content description as text; unnamed app shows id', a && a.text === 'Synthetic page heading' && a.app === 'com.example.notes');
    const ks = res.sources.find(s => s.type === 'knowledgec');
    ok('kc: counts', ks && ks.counts.events === 9 && ks.counts.syncRows === 1, ks && ks.counts);
}

// Notes
{
    const s = by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:2`);
    ok('notes: decoded body', s && s.text === 'Shopping\nmilk, bread — ünïcode' && fval(s, /^Note text$/) === s.text, s && s.text);
    ok('notes: title, folder, category', s && s.title === 'Shopping' && fval(s, /^Folder/) === 'Errands' && s.category === 'Note');
    ok('notes: created from ZCREATIONDATE3', s && s.timestamp === T1 && /ZCREATIONDATE3/.test(s.fields.find(f => /^Created/.test(f[0]))[0]));
    ok('notes: modified UTC', fval(s, /^Modified \(UTC\)/) === new Date(T2).toISOString());
    ok('notes: folder rows not listed', !by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:1`));
    const p = by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:3`);
    ok('notes: locked note not read', p && p.category === 'Note (locked)' && /^not available: locked note/.test(fval(p, /^Note text$/)));
    const b = by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:4`);
    ok('notes: undecodable data said so', b && /^not available: note data could not be decoded/.test(fval(b, /^Note text$/)), b && fval(b, /^Note text$/));
    ok('notes: marked for deletion category', b && b.category === 'Note (marked for deletion)');
    ok('notes: created falls back to ZCREATIONDATE1', b && b.timestamp === T2 && /ZCREATIONDATE1/.test(b.fields.find(f => /^Created/.test(f[0]))[0]));
    const n = by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:5`);
    ok('notes: no data row → snippet as title, honest text', n && n.title === 'just a snippet' && /^not available: no note data stored/.test(fval(n, /^Note text$/)) && n.timestamp === null);
    ok('notes: no date → no value', fval(n, /^Created/) === 'no value');
    const L = by(`notes/${G1}:ZICCLOUDSYNCINGOBJECT:6`);
    ok('notes: long text capped with note', L && L.text.length === 50000 && /first 50000 of 50010/.test(L.fields.find(f => f[0] === 'Note text')[2]));
    const ns = res.sources.find(s => s.type === 'notes');
    ok('notes: counts', ns && ns.counts.notes === 5 && ns.counts.locked === 1, ns && ns.counts);
    ok('noteTextOf: empty', AD._internal.noteTextOf(null).text === null);
    ok('noteTextOf: plain (not gzipped) protobuf', AD._internal.noteTextOf(zlib.gunzipSync(noteBlob('plain'))).text === 'plain');
}

// Maps
{
    const s = by(`maps/${G2}:ZHISTORYITEM:1`);
    ok('maps: search item', s && s.category === 'Maps search' && s.title === 'coffee beans' && s.text === 'Springfield' && s.timestamp === T1);
    ok('maps: coordinates', fval(s, /^Latitude/) === '39.5' && fval(s, /^Longitude/) === '-104.9');
    const p = by(`maps/${G2}:ZHISTORYITEM:2`);
    ok('maps: place blob not decoded, 0/0 → no value', p && p.category === 'Maps history: place' && /stored as binary \(not decoded\)/.test(p.title) && fval(p, /^Latitude/) === 'no value');
    ok('maps: blob size', fval(p, /ZMAPITEMSTORAGE/) === 'binary value, 40 bytes (not decoded)');
    const d = by(`maps/${G2}:ZHISTORYITEM:3`);
    ok('maps: directions', d && d.category === 'Maps history: directions' && /Route request/.test(d.title));
    const u = by(`maps/${G2}:ZHISTORYITEM:4`);
    ok('maps: unknown entity kept', u && /entity 99/.test(u.category) && /not available \(Z_ENT 99\)/.test(fval(u, /^Entity/)));
    ok('maps: favorites not parsed noted', res.errors.some(e => /1 row\(s\) in ZFAVORITEITEM not parsed/.test(e)));
}

// Damaged / missing
{
    const bad = path.join(D, 'bad.db'); fs.writeFileSync(bad, 'not sqlite at all, just text');
    const r = AD.parseAppData([{ kind: 'ios-knowledgec', srcPath: 'private/var/mobile/Library/CoreDuet/Knowledge/knowledgeC.db', destPath: bad }]);
    ok('unreadable knowledgeC → source not read, error', r.sources[0] && r.sources[0].read === false && /not a readable SQLite/.test(r.errors[0]));
    const empty = path.join(D, 'empty.sqlite');
    const e = new Sqlite(empty); e.exec('CREATE TABLE other (a)'); e.close();
    const r2 = AD.parseAppData([{ kind: 'ios-notes', srcPath: 'private/var/mobile/Library/Notes/NoteStore.sqlite', destPath: empty }]);
    ok('older/unknown Notes schema said so', r2.records.length === 0 && /older Notes database VIPER does not read/.test(r2.errors[0]));
}

ok('no verdict words in labels, notes or categories', !res.records.some(r => VERDICT.test(r.category + ' ' + (r.timeNote || '')) ||
    r.fields.some(f => VERDICT.test(String(f[0]) + ' ' + String(f[2] || '')))) && !res.errors.some(e => VERDICT.test(e)));

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
