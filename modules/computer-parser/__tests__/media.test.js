/**
 * Computer Parser — hash match results, NSRL known files, pictures & video.
 *
 *   node modules/computer-parser/__tests__/media.test.js
 *
 * Part A drives e01-session.js on the synthetic media disk (_media-image)
 * with a hash-set library in a temp folder. Part B goes through the real
 * host, worker (forked) and IPC handlers with a synthetic E01 of that disk.
 * Every hash set here is made up from the example bytes in _media-image.
 * better-sqlite3 is built for Electron's ABI, so under plain node this file
 * re-runs itself with ELECTRON_RUN_AS_NODE=1.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
let Database;
try {
    Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    new Database(':memory:').close();
} catch (e) {
    if (!process.versions.electron) {
        const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
        const r = cp.spawnSync(exe, [__filename], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'inherit' });
        process.exit(r.status == null ? 2 : r.status);
    }
    throw e;
}

const E = require('../ewf-reader');
const { bufferSource } = require('../volumes');
const { Session, mediaType } = require('../e01-session');
const { createLibrary } = require('../hashsets');
const { createE01Host } = require('../e01-host');
const { createE01Store } = require('../e01-store');
const { registerE01Ipc } = require('../e01-ipc');
const { makeE01 } = require('./ewf-fixture');
const { makeMediaDisk } = require('./_media-image');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-e01-media-'));
const H = (algo, b) => crypto.createHash(algo).update(b).digest('hex');
const md5 = (b) => H('md5', b), sha1 = (b) => H('sha1', b), sha256 = (b) => H('sha256', b);
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || 'ERR'; } };
const WORKER = path.join(__dirname, '..', 'e01-worker.js');
const write = (name, text) => { const p = path.join(TMP, name); fs.writeFileSync(p, text); return p; };

const { disk, files } = makeMediaDisk();
const PHOTO = files['PHOTO1.JPG'], DLL = files['KNOWN.DLL'], NOTE = files['NOTE.TXT'], PNG = files['PIC.PNG'];

/** A made-up VICS 2.0 file: PHOTO1.JPG by MD5 with category value "0"; PIC.PNG by SHA-1 with no category. */
function vicsFile(name) {
    return write(name, JSON.stringify({
        '@odata.context': 'http://github.com/ICMEC/ProjectVic/DataModels/2.0.xml/$metadata#Cases',
        value: [{ Media: [
            { MediaID: 'ex-1', Category: 0, MD5: md5(PHOTO).toUpperCase(), AlternativeHashes: [{ HashName: 'PhotoDNA', HashValue: 'RXhhbXBsZQ==' }] },
            { MediaID: 'ex-2', SHA1: sha1(PNG) },
            { MediaID: 'ex-3', Category: 2, MD5: md5('example not on the disk') },
        ] }],
    }));
}
/** A made-up RDSv3-shaped SQLite file with KNOWN.DLL and NOTE.TXT. */
function rdsFile(name) {
    const p = path.join(TMP, name);
    const d = new Database(p);
    d.exec('CREATE TABLE FILE (sha256 TEXT, sha1 TEXT, md5 TEXT, crc32 TEXT, file_name TEXT, file_size INTEGER, package_id INTEGER)');
    const ins = d.prepare('INSERT INTO FILE VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const b of [DLL, NOTE]) ins.run(sha256(b).toUpperCase(), sha1(b).toUpperCase(), md5(b).toUpperCase(), '00000000', 'example.dll', b.length, 1);
    d.exec("CREATE TABLE VERSION (version TEXT, build_set TEXT, build_date TEXT, release_date TEXT, description TEXT); INSERT INTO VERSION VALUES ('2099.01.1', 'Example', '2099-01-01', '2099-01-02', 'example data');");
    d.close();
    return p;
}

(async () => {
    ok(mediaType('MP4 media', 'm4a') === null && mediaType('MP4 media', 'mp4') === 'video' && mediaType('JPEG image', 'txt') === 'picture'
        && mediaType('Ogg media', 'ogg') === null && mediaType('Ogg media', 'ogv') === 'video' && mediaType(null, 'jpg') === null,
        'mediaType: by signature; audio extensions of shared containers left out');

    // ─── A: Session + library ───────────────────────────────────────────
    const libDir = path.join(TMP, 'lib');
    const lib = createLibrary({ Database, fs, path, dir: libDir });
    const sv = await lib.importVics(vicsFile('example-vics.json'), { by: 'tester' });
    const sl = await lib.importList(write('example-list.txt', sha1(NOTE) + '\r\n'), { name: 'Example list', category: 'Example label' });
    await lib.importNsrl(rdsFile('example-rds.db'), { by: 'tester' });

    const dbA = path.join(TMP, 'a', 'index.db');
    fs.mkdirSync(path.dirname(dbA), { recursive: true });
    let opened = 0;
    const openImage = () => { opened++; const src = bufferSource(disk); return { size: src.size, read: (o, l) => src.read(o, l), close: () => {} }; };
    const s = new Session({ imagePath: path.join(TMP, 'example.E01'), dbPath: dbA, Database, fs, openImage, progressMs: 0 });
    await s.build({});
    ok(s.mediaList({}).ready === false && s.summary().media.state === null, 'no media list before the comparison');
    ok(await codeOf(() => new Session({ imagePath: 'x', dbPath: path.join(TMP, 'a', 'none-index.db'), Database, fs, openImage }).derive({})) === 'NOT_INDEXED', 'derive before build refused');
    await s.hash({});
    const id = (name) => s.db.prepare('SELECT id FROM entries WHERE name = ? AND is_stream = 0').pluck().get(name);
    const ePhoto = id('PHOTO1.JPG'), eCopy = id('COPY.JPG'), eDll = id('KNOWN.DLL'), eNote = id('NOTE.TXT'), ePng = id('PIC.PNG');
    const eM4a = id('SONG.M4A'), eAvi = id('CLIP.AVI'), eThumbs = id('THUMBS.DB');
    const eOld = s.db.prepare("SELECT id FROM entries WHERE allocated = 0 AND ext = 'jpg' AND is_dir = 0").pluck().get();
    ok(ePhoto && eCopy && eDll && eNote && ePng && eM4a && eAvi && eThumbs && eOld, 'example files indexed', [ePhoto, eCopy, eDll, eNote, ePng, eM4a, eAvi, eThumbs, eOld]);
    ok(s.file(eOld).hashState === 'recovered', 'deleted picture hashed as recovered', s.file(eOld).hashState);

    const dp = [];
    const d1 = await s.derive({ lib, onProgress: (p) => dp.push(p) });
    ok(d1.compared >= 9 && d1.sets === 2 && d1.nsrlPresent === true, 'derive: compared every hashed file with 2 sets + NSRL', d1);
    ok(d1.hitFiles === 4 && d1.nsrlFiles === 2, 'derive: 4 files with hash match results (PHOTO1, COPY, PNG, NOTE); 2 NSRL known', d1);
    ok(d1.pictures === 4 && d1.videos === 1 && d1.gps === 2, 'derive: 4 pictures (incl. deleted), 1 video, 2 with GPS', d1);
    ok(dp.some(p => p.phase === 'compare') && dp.some(p => p.phase === 'media'), 'derive progress phases');

    const hp = s.file(ePhoto);
    ok(hp.hits.length === 1 && hp.hits[0].setId === sv.id && hp.hits[0].algos.join() === 'md5', 'PHOTO1: hash match by MD5 in the VICS set', hp.hits);
    ok(JSON.stringify(hp.hits[0].categories) === '["0"]' && JSON.stringify(hp.hits[0].mediaIds) === '["ex-1"]', 'category value shown exactly as stored ("0")', hp.hits[0]);
    ok(hp.hits[0].setName === 'example-vics.json' && hp.hits[0].setVersion === '2.0', 'hit carries set name + version', hp.hits[0]);
    const hpng = s.file(ePng).hits[0];
    ok(hpng && hpng.algos.join() === 'sha1' && JSON.stringify(hpng.categories) === '[null]', 'PNG: SHA-1 hit; no category → null (not made up)', hpng);
    const hn = s.file(eNote);
    ok(hn.hits.length === 1 && hn.hits[0].setId === sl.id && JSON.stringify(hn.hits[0].categories) === '["Example label"]' && hn.nsrl === 'md5,sha1', 'NOTE: list hit with its label, also NSRL known', hn);
    ok(s.file(eDll).nsrl === 'md5,sha1' && s.file(eDll).hits.length === 0, 'DLL: NSRL known, no hit');
    const cols = s.db.prepare('PRAGMA table_info(hs_hit)').all().map(c => c.name);
    ok(!cols.some(c => /flag|confirm|decision|verdict/i.test(c)), 'nothing flagged or decided by the software', cols);

    // file list: NSRL hidden by default with a count; a file with a hit is never hidden
    const root = s.summary().volumes[0].rootId;
    const l1 = s.list(root, { limit: 100 });
    ok(l1.hiddenNsrl === 1 && !l1.rows.some(r => r.id === eDll), 'list: NSRL known file hidden, count 1', l1.hiddenNsrl);
    ok(l1.rows.some(r => r.id === eNote && r.hits === 1 && r.nsrl), 'list: NSRL file with a hash match result still shown');
    ok(l1.rows.find(r => r.id === ePhoto).hits === 1, 'list rows carry hits');
    const l2 = s.list(root, { limit: 100, hideNsrl: false });
    ok(l2.rows.some(r => r.id === eDll && r.nsrl === 'md5,sha1') && l2.total === l1.total + 1 && l2.hiddenNsrl === 0, 'list: shown when asked');

    // media list
    const m1 = s.mediaList({});
    ok(m1.ready && m1.total === 5 && m1.hiddenNsrl === 0, 'media: 4 pictures + 1 video', m1.total);
    ok(m1.rows[0].hits > 0 && m1.rows.slice(0, 3).every(r => r.hits > 0), 'media: hash match results first', m1.rows.map(r => [r.name, r.hits]));
    ok(!m1.rows.some(r => r.id === eM4a), 'media: M4A (audio) not listed as video');
    const rp = m1.rows.find(r => r.id === ePhoto);
    ok(rp.exif && rp.exif.make === 'ExampleCam' && rp.exif.model === 'Example Model 1' && rp.exif.takenRaw === '2024:05:06 10:30:20', 'media: EXIF make/model/taken as stored', rp.exif);
    ok(Math.abs(rp.exif.gpsLat - 39.7333) < 0.001 && Math.abs(rp.exif.gpsLon + 104.9833) < 0.001 && Array.isArray(rp.exif.gpsRaw), 'media: GPS decimal + raw tags', rp.exif);
    ok(rp.hitList && rp.hitList[0].setId === sv.id, 'media: hit list on rows with hits');
    ok(m1.rows.find(r => r.id === eAvi).mediaType === 'video' && m1.rows.find(r => r.id === eAvi).exif === null, 'media: video row, no EXIF');
    ok(s.mediaList({ type: 'video' }).total === 1 && s.mediaList({ type: 'picture' }).total === 4, 'media: type filter');
    const mg = s.mediaList({ filter: 'gps' });
    ok(mg.total === 2 && mg.rows.every(r => r.exif.gpsRaw), 'media: GPS filter (PHOTO1 + COPY)');
    const md = s.mediaList({ filter: 'deleted' });
    ok(md.total === 1 && md.rows[0].id === eOld && md.rows[0].deleted !== false, 'media: deleted filter', md.rows[0]);
    const mh = s.mediaList({ filter: 'hits' });
    ok(mh.total === 4 && mh.rows.some(r => r.id === eNote && r.mediaType === null), 'media: hits filter lists every file with a hit (any type)', mh.total);
    const mhn = s.mediaList({ filter: 'hits', hideNsrl: true });
    ok(mhn.total === 4 && mhn.hiddenNsrl === 0, 'media: hit + NSRL never hidden');
    const mc = s.mediaList({ filter: 'caches' });
    ok(mc.total === 1 && mc.rows[0].id === eThumbs, 'media: thumbnail cache found by name', mc.rows.map(r => r.name));
    ok(s.mediaList({ limit: 2, offset: 4 }).rows.length === 1, 'media: paging');
    // the worker's paused versions give the same answers
    {
        const strip = (x) => JSON.stringify(x);
        let same = true;
        for (const o of [{}, { filter: 'gps' }, { filter: 'deleted' }, { filter: 'hits' }, { filter: 'caches' }, { type: 'video' }, { hideNsrl: false }, { limit: 2, offset: 2 }]) {
            if (strip(await s.mediaListAsync(o)) !== strip(s.mediaList(o))) { same = false; console.log('  differs for', JSON.stringify(o)); }
        }
        ok(same, 'mediaListAsync = mediaList');
        const pg = await s.mediaListAsync({ limit: 2, offset: 2 });     // second page from the kept order
        ok(pg.total === 5 && pg.rows.length === 2 && strip(pg.rows) === strip(s.mediaList({ limit: 2, offset: 2 }).rows), 'mediaListAsync: later page from the kept order');
        ok(strip(await s.summaryAsync(lib.stamp())) === strip(s.summary(lib.stamp())), 'summaryAsync = summary');
        ok(strip(await s.contentsSummaryAsync()) === strip(s.contentsSummary()), 'contentsSummaryAsync = contentsSummary');
        ok(strip(await s.contentsListAsync({ q: 'photo' })) === strip(s.contentsList({ q: 'photo' })), 'contentsListAsync = contentsList');
        // a newer list replaces one still under way
        const p1 = s.contentsListAsync({ q: 'a', sort: 'size' });
        const p2 = s.contentsListAsync({ q: 'b', sort: 'size' });
        const c1 = await p1.then(() => null, (e) => e.code);
        await p2;
        ok(c1 === 'SUPERSEDED', 'a newer list replaces one under way', c1);
    }

    // dock info
    const mi = await s.mediaInfo(ePhoto);
    ok(mi.mediaType === 'picture' && mi.hits.length === 1 && mi.nsrl === null, 'info: type + hits');
    ok(mi.alsoAt.count === 1 && mi.alsoAt.rows[0].id === eCopy && /PICS/.test(mi.alsoAt.rows[0].path) && mi.alsoAt.algo === 'sha1', 'info: also at (same hash)', mi.alsoAt);
    ok(mi.exif && mi.exif.groups.some(g => g.id === 'ifd0') && mi.exif.gps && Math.abs(mi.exif.gps.lat - 39.7333) < 0.001, 'info: full EXIF', mi.exif && mi.exif.state);
    const mv = await s.mediaInfo(eAvi);
    ok(mv.mediaType === 'video' && mv.exif === null && mv.alsoAt.count === 0, 'info: video');
    ok(await codeOf(() => s.mediaInfo(999999)) === 'NO_ENTRY', 'info: unknown entry');

    // summary + library stamp
    let sm = s.summary(lib.stamp()).media;
    ok(sm.state === 'done' && sm.current === true && sm.hits === 4 && sm.nsrl === 2 && sm.caches === 1 && sm.deleted === 1 && sm.sets.length === 2, 'summary media (current)', sm);
    const sl2 = await lib.importList(write('example-list2.txt', md5(DLL) + '\n'), { name: 'Example list 2' });
    sm = s.summary(lib.stamp()).media;
    ok(sm.current === false, 'summary: library changed → comparison not current');

    // compare again: hit sets redone; media rows kept (incremental)
    const dp2 = [];
    const d2 = await s.derive({ lib, onProgress: (p) => dp2.push(p) });
    ok(d2.hitFiles === 5 && d2.sets === 3 && s.file(eDll).hits[0].setId === sl2.id, 'derive again: new set compared', d2);
    ok(!dp2.some(p => p.phase === 'media' && p.files > 0) && d2.pictures === 4, 'derive again: media rows kept, none re-read');
    const l3 = s.list(root, { limit: 100 });
    ok(l3.hiddenNsrl === 0 && l3.rows.some(r => r.id === eDll), 'list: DLL now has a hit → no longer hidden');
    lib.removeSet(sl2.id);
    const d3 = await s.derive({ lib });
    ok(d3.hitFiles === 4 && s.file(eDll).hits.length === 0, 'removed set → hit gone after compare');

    // stop
    ok(await codeOf(() => s.derive({ lib, shouldCancel: () => true })) === 'CANCELLED' && s.metaValue('deriveState') === 'stopped', 'derive cancel');
    await s.derive({ lib });

    // no library: media list still built, no hits
    const dbN = path.join(TMP, 'n', 'index.db');
    fs.mkdirSync(path.dirname(dbN), { recursive: true });
    const sN = new Session({ imagePath: 'x', dbPath: dbN, Database, fs, openImage, progressMs: 0 });
    await sN.build({}); await sN.hash({});
    const dN = await sN.derive({});
    ok(dN.compared === 0 && dN.sets === 0 && !dN.nsrlPresent && dN.hitFiles === 0 && dN.pictures === 4, 'no library: media list only', dN);
    ok(sN.list(sN.summary().volumes[0].rootId, {}).hiddenNsrl === 0, 'no library: nothing hidden');
    sN.close();

    // decisions are keyed by vol + key + hash: same after a re-parse
    const keyOf = (ss, eid) => { const r = ss.db.prepare('SELECT vol, key, sha1, md5 FROM entries WHERE id = ?').get(eid); return `${r.vol}|${r.key}|${r.sha1 || r.md5}`; };
    const k1 = keyOf(s, ePhoto);
    await s.build({ rebuild: true });
    ok(s.mediaList({}).total === 0 || !s._hasDerived(), 'rebuild: derived layer starts empty');
    await s.hash({});
    await s.derive({ lib });
    const ePhoto2 = id('PHOTO1.JPG');
    ok(keyOf(s, ePhoto2) === k1 && s.file(ePhoto2).hits.length === 1, 're-parse: same decision key + hit again', [k1, keyOf(s, ePhoto2)]);
    // hash rebuild clears the derived layer
    await s.hash({ rebuild: true });
    ok(s.summary().media.pictures === 0 && s.summary().media.hits === 0 && s.metaValue('compareStamp') === null, 'hash rebuild clears the derived layer');
    s.close();
    lib.close();
    ok(opened >= 1, 'image opened via openImage');

    // ─── B: host + worker + IPC ─────────────────────────────────────────
    const e01 = makeE01(path.join(TMP, 'img'), 'media', disk);
    const children = [];
    const fakeUP = {
        fork(p, args) {
            const c = cp.fork(p, args || [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
            children.push(c);
            return { postMessage: (m) => c.send(m), on: (ev, fn) => c.on(ev, fn), kill: () => c.kill(), stdout: c.stdout, stderr: c.stderr };
        },
    };
    const handlers = {};
    const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const audits = [], sent = [];
    const win = { isDestroyed: () => false, webContents: { send: (ch, p) => sent.push({ ch, p }) } };
    const host = createE01Host({ utilityProcess: fakeUP, workerPath: WORKER, idleMs: 60000, log: () => {} });
    const casesDir = path.join(TMP, 'cases');
    const hsDir = path.join(TMP, 'userData', 'ComputerParser', 'hashsets');
    const store = createE01Store({ fs, path, crypto, casesDir, security: null, segmentExt: E.segmentExt });
    registerE01Ipc(ipcMain, { host, store, fs, path, dialog: null, getWindow: () => win, audit: (ev, d) => audits.push({ ev, d }),
        user: () => 'tester', machine: () => 'EXAMPLE-PC', appVersion: () => '0.0.0', casesDir: () => casesDir, hashsetsDir: () => hsDir });
    const call = (ch, a) => handlers[ch]({}, a);
    const waitWhere = (ch, pred) => new Promise((res, rej) => {
        const t0 = Date.now();
        const t = setInterval(() => {
            const d = sent.find(x => x.ch === ch && pred(x.p));
            if (d) { clearInterval(t); res(d.p); } else if (Date.now() - t0 > 60000) { clearInterval(t); rej(new Error('timeout ' + ch)); }
        }, 20);
    });
    const waitFor = (ch, jobId) => waitWhere(ch, (p) => p.jobId === jobId);
    const CN = 'CASE-M';
    try {
        const hl0 = await call('e01-hs-list');
        ok(hl0.ok && hl0.sets.length === 0 && hl0.nsrl.present === false && hl0.job === null, 'ipc: empty library', hl0);
        ok((await call('e01-hs-import', { kind: 'zip', path: 'x' })).code === 'BAD_KIND', 'ipc: bad kind');
        ok((await call('e01-hs-import', { kind: 'vics' })).code === 'NO_FILE', 'ipc: no file');

        const vPath = vicsFile('ipc-vics.json');
        const i1 = await call('e01-hs-import', { kind: 'vics', path: vPath, name: 'Example VICS' });
        const i1b = await call('e01-hs-import', { kind: 'list', path: vPath, name: 'x' });
        const rmBusy = await call('e01-hs-remove', { setId: 1 });
        ok(i1.ok && i1b.code === 'BUSY' && rmBusy.code === 'BUSY', 'ipc: one import at a time; remove refused while importing', [i1b.code, rmBusy.code]);
        const i1d = await waitFor('e01-hs-done', i1.jobId);
        ok(i1d.result === 'imported' && i1d.record.count === 3 && i1d.record.name === 'Example VICS', 'ipc: VICS imported', i1d);
        const a1 = audits.find(a => a.ev === 'E01_HASHSET_IMPORT_RESULT' && a.d.jobId === i1.jobId);
        ok(a1 && a1.d.result === 'imported' && a1.d.count === 3 && a1.d.sourceSha256 === sha256(fs.readFileSync(vPath)) && a1.d.version === '2.0', 'ipc: import audited', a1 && a1.d);
        ok(a1 && !JSON.stringify(a1.d).includes(md5(PHOTO)) && !JSON.stringify(a1.d).toLowerCase().includes(md5(PHOTO)), 'ipc: no hash values in the audit');
        const i2 = await call('e01-hs-import', { kind: 'nsrl', path: rdsFile('ipc-rds.db'), expectHash: 'nothex' });
        const i2d = await waitFor('e01-hs-done', i2.jobId);
        ok(i2d.result !== 'imported' && i2d.code === 'BAD_HASH', 'ipc: NSRL bad published hash refused', i2d);
        const i3 = await call('e01-hs-import', { kind: 'nsrl', path: path.join(TMP, 'ipc-rds.db') });
        const i3d = await waitFor('e01-hs-done', i3.jobId);
        ok(i3d.result === 'imported' && i3d.record.rows === 2, 'ipc: NSRL imported', i3d);
        const a3 = audits.find(a => a.ev === 'E01_HASHSET_IMPORT_RESULT' && a.d.jobId === i3.jobId);
        ok(a3 && a3.d.name === 'NSRL' && a3.d.count.rows === 2 && a3.d.publishedHashChecked === null, 'ipc: NSRL import audited', a3 && a3.d);
        const i4 = await call('e01-hs-import', { kind: 'list', path: write('ipc-list.txt', sha1(NOTE) + '\n'), name: 'Example list', category: 'Example label' });
        await waitFor('e01-hs-done', i4.jobId);
        const hl1 = await call('e01-hs-list');
        ok(hl1.sets.length === 2 && hl1.nsrl.present && hl1.nsrl.md5Count === 2 && hl1.stamp, 'ipc: library listed', hl1);
        ok(sent.some(x => x.ch === 'e01-hs-progress' && x.p.jobId === i1.jobId), 'ipc: import progress events');
        ok(fs.existsSync(path.join(hsDir, 'library.db')) && fs.existsSync(path.join(hsDir, 'nsrl.db')), 'library kept in the app-data folder');

        const add = await call('e01-add', { caseNumber: CN, path: e01[0], label: 'Example media disk' });
        ok(add.ok, 'ipc add', add);
        const IM = { caseNumber: CN, imageId: add.image.id };
        ok((await call('e01-derive-start', IM)).code === 'NOT_INDEXED', 'derive before index');
        const ix = await call('e01-index-start', IM);
        await waitFor('e01-index-done', ix.jobId);
        const ml0 = await call('e01-media-list', IM);
        ok(ml0.ok && ml0.result.ready === false, 'media list before the comparison: not ready', ml0);

        const hs = await call('e01-hash-start', IM);
        await waitFor('e01-hash-done', hs.jobId);
        const dd = await waitWhere('e01-derive-done', (p) => p.caseNumber === CN && p.imageId === add.image.id);
        ok(dd.result === 'done' && dd.hitFiles === 4 && dd.nsrlFiles === 2 && dd.pictures === 4 && dd.videos === 1, 'comparison follows a finished hash run', dd);
        const ca = audits.find(a => a.ev === 'E01_COMPARE_RESULT' && a.d.jobId === dd.jobId);
        ok(ca && ca.d.trigger === 'after-hash' && ca.d.hitFiles === 4 && ca.d.sets === 2 && ca.d.nsrlPresent === true, 'comparison audited (counts only)', ca && ca.d);
        ok(sent.some(x => x.ch === 'e01-derive-progress' && x.p.jobId === dd.jobId), 'derive progress events');

        const sum = await call('e01-fs-summary', IM);
        ok(sum.ok && sum.summary.media.state === 'done' && sum.summary.media.current === true && sum.summary.media.hits === 4, 'summary: media + current', sum.summary && sum.summary.media);
        const ml = await call('e01-media-list', Object.assign({ filter: 'bogus', limit: 50 }, IM));
        ok(ml.ok && ml.result.total === 5 && ml.result.rows[0].hits > 0, 'ipc media list (bad filter → all)', ml.result && ml.result.total);
        const photo = ml.result.rows.find(r => r.name === 'PHOTO1.JPG');
        ok(photo && photo.exif.make === 'ExampleCam' && JSON.stringify(photo.hitList[0].categories) === '["0"]', 'ipc: EXIF + category as stored');
        const mhits = await call('e01-media-list', Object.assign({ filter: 'hits' }, IM));
        ok(mhits.result.total === 4, 'ipc: hits filter');
        const info = await call('e01-media-info', Object.assign({ entryId: photo.id }, IM));
        ok(info.ok && info.result.alsoAt.count === 1 && info.result.exif && info.result.exif.gps, 'ipc media info', info.result && info.result.alsoAt);
        const root = sum.summary.volumes[0].rootId;
        const fl = await call('e01-fs-list', Object.assign({ parentId: root }, IM));
        const fl2 = await call('e01-fs-list', Object.assign({ parentId: root, hideNsrl: false }, IM));
        ok(fl.result.hiddenNsrl === 1 && !fl.result.rows.some(r => r.name === 'KNOWN.DLL') && fl2.result.rows.some(r => r.name === 'KNOWN.DLL'), 'ipc: NSRL hidden by default with count; toggle shows it');

        // busy rules
        const dv = await call('e01-derive-start', IM);
        const dv2 = await call('e01-derive-start', IM);
        const ibusy = await call('e01-hs-import', { kind: 'list', path: path.join(TMP, 'ipc-list.txt'), name: 'y' });
        const hbusy = await call('e01-hash-start', IM);
        ok(dv.ok && dv2.code === 'BUSY' && dv2.jobId === dv.jobId && ibusy.code === 'BUSY' && hbusy.code === 'BUSY', 'busy: one comparison; no import or hash while it runs', [dv2.code, ibusy.code, hbusy.code]);
        const dvd = await waitFor('e01-derive-done', dv.jobId);
        ok(dvd.result === 'done' && audits.some(a => a.ev === 'E01_COMPARE_RESULT' && a.d.jobId === dv.jobId && a.d.trigger === 'user'), 'user comparison audited');

        // reveal + decision: audit only
        ok((await call('e01-media-reveal', Object.assign({ mode: 'peek' }, IM))).code === 'BAD_MODE', 'reveal: bad mode');
        const rv = await call('e01-media-reveal', Object.assign({ mode: 'one', entryIds: [photo.id], view: 'pictures' }, IM));
        const ra = await call('e01-media-reveal', Object.assign({ mode: 'all', entryIds: ml.result.rows.map(r => r.id), count: 5 }, IM));
        ok(rv.ok && ra.ok && audits.some(a => a.ev === 'E01_MEDIA_REVEALED' && a.d.mode === 'one' && a.d.entryIds[0] === photo.id && a.d.count === 1 && a.d.view === 'pictures')
            && audits.some(a => a.ev === 'E01_MEDIA_REVEALED' && a.d.mode === 'all' && a.d.count === 5), 'reveals audited');
        ok((await call('e01-match-decision', Object.assign({ decision: 'match' }, IM))).code === 'BAD_DECISION', 'decision: bad value');
        const dc = await call('e01-match-decision', Object.assign({ decision: 'confirmed', entryId: photo.id, vol: photo.vol, path: photo.path, setIds: [1, 'x'], md5: photo.md5.toUpperCase(), sha1: 'nothex' }, IM));
        const dca = audits.find(a => a.ev === 'E01_MATCH_DECISION');
        ok(dc.ok && dc.by === 'tester' && /^\d{4}-/.test(dc.at), 'decision returns who + when', dc);
        ok(dca && dca.d.decision === 'confirmed' && dca.d.md5 === photo.md5 && dca.d.sha1 === null && JSON.stringify(dca.d.setIds) === '[1]' && dca.d.path === photo.path, 'decision audited', dca && dca.d);
        ok(!audits.some(a => /FLAG/.test(a.ev)), 'no flag written by the software');

        // remove a set → comparison no longer current; NSRL removal
        const setId = hl1.sets.find(x => x.kind === 'list').id;
        const rm = await call('e01-hs-remove', { setId });
        ok(rm.ok && audits.some(a => a.ev === 'E01_HASHSET_REMOVED' && a.d.setId === setId && a.d.name === 'Example list'), 'set removed + audited');
        const sum2 = await call('e01-fs-summary', IM);
        ok(sum2.summary.media.current === false, 'summary: not current after a set was removed');
        const rn = await call('e01-hs-remove', { nsrl: true });
        ok(rn.ok && !fs.existsSync(path.join(hsDir, 'nsrl.db')) && audits.some(a => a.ev === 'E01_HASHSET_REMOVED' && a.d.setKind === 'nsrl'), 'NSRL lookup removed + audited');
        ok((await call('e01-hs-remove', { setId: 9999 })).code === 'NO_SET', 'remove unknown set');
        const dv3 = await call('e01-derive-start', IM);
        const dv3d = await waitFor('e01-derive-done', dv3.jobId);
        ok(dv3d.hitFiles === 3 && dv3d.nsrlFiles === 0 && !dv3d.nsrlPresent, 'compare after removals', dv3d);
        const fl3 = await call('e01-fs-list', Object.assign({ parentId: root }, IM));
        ok(fl3.result.hiddenNsrl === 0 && fl3.result.rows.some(r => r.name === 'KNOWN.DLL'), 'nothing hidden without NSRL');

        ok(!fs.readdirSync(path.dirname(e01[0])).some(n => /index|\.db|thumb/i.test(n)), 'nothing written beside the image');
        ok(host.netAttempts === 0 && (await host.status()).netAttempts === 0, 'no network attempts in the worker');
        const rmi = await call('e01-remove', IM);
        ok(rmi.ok, 'remove image after jobs', rmi);
    } catch (e) {
        ok(false, 'part B threw', String(e && e.stack || e));
    } finally {
        host.stop();
        for (const c of children) { try { c.kill(); } catch (_) {} }
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`media: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed', e && e.stack || e); process.exit(1); });
