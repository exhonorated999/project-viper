/**
 * Computer Parser — index / hash / browse / export jobs.
 *
 *   node modules/computer-parser/__tests__/e01-jobs.test.js
 *
 * Part A drives e01-session.js directly; part B goes through the real host,
 * worker (forked) and IPC handlers with a real store in a temp folder. The
 * image is a synthetic E01 (ewf-fixture) of the shared example disk
 * (_disk-image: FAT16 + NTFS). better-sqlite3 is built for Electron's ABI, so
 * under plain node this file re-runs itself with ELECTRON_RUN_AS_NODE=1.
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

const idx = require('../e01-index');
const E = require('../ewf-reader');
const { bufferSource } = require('../volumes');
const { Session, READ_MAX } = require('../e01-session');
const { createE01Host } = require('../e01-host');
const { createE01Store } = require('../e01-store');
const { registerE01Ipc } = require('../e01-ipc');
const { makeE01 } = require('./ewf-fixture');
const { disk } = require('./_disk-image');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-e01-jobs-'));
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const WORKER = path.join(__dirname, '..', 'e01-worker.js');
const openImage = (p) => { const img = new E.EwfImage(p); return { size: img.mediaSize, read: (o, l) => img.read(o, l), close: () => img.close() }; };
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || 'ERR'; } };
const byPath = (db, vol, p) => db.prepare('SELECT id FROM entries WHERE vol = ? AND path = ?').get(vol, p).id;

(async () => {
    const e01 = makeE01(path.join(TMP, 'img'), 'disk', disk);

    // expected hashes from an in-memory index of the raw disk
    const mdb = new Database(':memory:');
    await idx.buildIndex(mdb, bufferSource(disk), {});
    const mrd = new idx.ImageReader(bufferSource(disk), mdb);
    const expect = new Map();
    for (const r of mdb.prepare('SELECT id, vol, key, size, readable FROM entries WHERE is_dir = 0 AND is_virtual = 0').all()) {
        const rd = r.readable || 'all';
        const k = r.vol + '|' + r.key;
        if (rd === 'none' || rd === 'encrypted') { expect.set(k, { state: rd, md5: null }); continue; }
        let b = null;
        try { b = mrd.read(r.id, 0, r.size); } catch (_) {}
        if (!b || b.length !== r.size) { expect.set(k, { state: 'error', md5: null }); continue; }
        expect.set(k, { state: rd === 'all' ? 'complete' : rd === 'partial' ? 'partial' : 'recovered', md5: md5(b), sha1: sha1(b) });
    }
    const expectStates = [...expect.values()].map(x => x.state);
    ok(expectStates.includes('complete') && expectStates.includes('recovered') && expectStates.includes('none') && expectStates.includes('encrypted'),
        'example disk covers complete/recovered/none/encrypted', [...new Set(expectStates)]);

    // ─── A: Session ─────────────────────────────────────────────────────
    const dbA = path.join(TMP, 'a', 'index.db');
    fs.mkdirSync(path.dirname(dbA), { recursive: true });
    let s = new Session({ imagePath: e01[0], dbPath: dbA, Database, fs, openImage, progressMs: 0 });
    ok(s.summary() === null, 'no summary before build');
    ok(await codeOf(() => s.hash({})) === 'NOT_INDEXED', 'hash before build refused');
    ok(await codeOf(() => s.build({ shouldCancel: () => true })) === 'CANCELLED', 'build cancel');
    ok(s.state().state === 'stopped', 'stopped build recorded', s.state());

    const prog = [], ready = [];
    const b1 = await s.build({ onProgress: (p) => prog.push(p), onVolume: (v) => ready.push(v) });
    ok(!b1.already && b1.summary.meta.state === 'ready', 'build after a stopped one starts over and finishes', b1.summary.meta);
    ok(ready.join(',') === '1,1,2', 'volume-ready callbacks', ready);
    ok(prog.length > 0 && prog.every(p => p.phase), 'build progress', prog.length);
    ok(b1.summary.totals.files === mdb.prepare('SELECT COUNT(*) AS n FROM entries WHERE is_dir = 0 AND is_stream = 0 AND is_virtual = 0').get().n, 'same file count as raw-disk index');
    const b2 = await s.build({});
    ok(b2.already, 'second build: already built');

    const hp = [];
    const h1 = await s.hash({ onProgress: (p) => hp.push(p) });
    ok(h1.files === expect.size && h1.filesTotal === expect.size && h1.alreadyHashed === 0, 'hash: every file and stream', [h1.files, expect.size]);
    ok(h1.bytes === h1.bytesTotal, 'hash: bytes progress reaches total', [h1.bytes, h1.bytesTotal]);
    ok(hp.length && hp[hp.length - 1].files === h1.files && hp.every(p => p.phase === 'hash'), 'hash progress');
    const rowsA = s.db.prepare('SELECT vol, key, hash_state, md5, sha1, sig_match FROM entries WHERE is_dir = 0 AND is_virtual = 0').all();
    let bad = [];
    for (const r of rowsA) {
        const x = expect.get(r.vol + '|' + r.key);
        if (!x || x.state !== r.hash_state || x.md5 !== r.md5 || (x.sha1 && x.sha1 !== r.sha1)) bad.push([r.key, r.hash_state, x && x.state]);
    }
    ok(bad.length === 0, 'hash state + MD5 + SHA-1 match a direct read of every file', bad.slice(0, 5));
    ok(h1.counts.encrypted >= 1 && h1.counts.none >= 1 && h1.counts.recovered >= 1, 'hash counts', h1.counts);
    ok(h1.mismatches === rowsA.filter(r => r.sig_match === 0).length, 'mismatch count = rows marked');
    ok(rowsA.filter(r => r.hash_state !== 'complete' && r.sig_match != null).length === 0,
        'extension vs signature never compared for recovered/partial content');
    ok(s.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind = 'unalloc-chunk' AND hash_state IS NOT NULL").get().n === 0, 'unallocated pieces not hashed');
    ok(s.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE is_stream = 1 AND hash_state = 'complete'").get().n >= 1, 'streams hashed');
    const helloId = byPath(s.db, 2, '\\Hello World.txt');
    ok(s.file(helloId).md5 === md5(Buffer.from('Hello NTFS\n')), 'hello MD5');
    const efs = s.file(byPath(s.db, 2, '\\secret.efs'));
    ok(efs.hashState === 'encrypted' && efs.md5 === null, 'EFS not hashed');
    const sum = s.summary();
    ok(sum.hashes.done === expect.size && sum.hashes.state === 'done', 'summary hash counts', sum.hashes);

    const h2 = await s.hash({});
    ok(h2.files === 0 && h2.alreadyHashed === expect.size, 'hash again: nothing left to do', h2);
    let seen = 0;
    const hc = await (async () => { try { await s.hash({ rebuild: true, onProgress: () => { seen++; }, shouldCancel: () => seen >= 3 }); return null; } catch (e) { return e; } })();
    ok(hc && hc.code === 'CANCELLED' && hc.hashed.files < expect.size && s.metaValue('hashState') === 'stopped', 'hash cancel', hc && hc.hashed);
    const h3 = await s.hash({});
    ok(h3.alreadyHashed === hc.hashed.files && h3.files === expect.size - hc.hashed.files, 'hash carries on after stop', [h3.alreadyHashed, h3.files]);

    // extension vs signature: compared for complete content only
    const pick = (st) => s.db.prepare("SELECT id, ext FROM entries WHERE hash_state = ? AND size >= 16 AND is_stream = 0 AND (sig IS NULL OR sig <> 'JPEG image') ORDER BY id LIMIT 1").get(st);
    const pc = pick('complete'), pr = pick('recovered');
    ok(pc && pr, 'have a complete and a recovered file to relabel');
    if (pc && pr) {
        const setExt = s.db.prepare('UPDATE entries SET ext = ? WHERE id = ?');
        setExt.run('jpg', pc.id); setExt.run('jpg', pr.id);
        const hj = await s.hash({ rebuild: true });
        const sm = (id) => s.db.prepare('SELECT sig_match FROM entries WHERE id = ?').get(id).sig_match;
        ok(sm(pc.id) === 0 && hj.mismatches >= 1, 'complete .jpg without JPEG signature → does not fit');
        ok(sm(pr.id) === null, 'recovered .jpg → not comparable (bytes there may be something else)');
        setExt.run(pc.ext, pc.id); setExt.run(pr.ext, pr.id);
        await s.hash({ rebuild: true });
    }

    // browse + read
    const v2 = s.summary().volumes.find(v => v.vol === 2);
    ok(s.tree(v2.rootId).some(r => r.name === 'Docs'), 'tree');
    ok(s.list(v2.rootId, { limit: 5 }).rows.length === 5, 'list page');
    const rd = s.read(helloId, 0, 100);
    ok(Buffer.from(rd.bytes).toString() === 'Hello NTFS\n' && rd.size === 11, 'read');
    const bigId = byPath(s.db, 2, '\\$MFT');
    ok(s.read(bigId, 0, READ_MAX * 3).bytes.length <= READ_MAX, 'read capped at 4 MiB');
    ok(s.file(byPath(s.db, 2, '\\big.bin')).streamList.length === 1, 'file() lists streams');
    ok(await codeOf(() => s.file(999999)) === 'NO_ENTRY', 'unknown entry');

    // in-app viewer: PDF pages drawn in memory
    ok(await codeOf(() => s.pdfPage(helloId, 0, 1)) === 'NOT_PDF', 'pdfPage: text content is not opened as a PDF');
    ok(await codeOf(() => s.pdfPage(efs.id, 0, 1)) === 'NO_CONTENT', 'pdfPage: no readable content');
    ok(await codeOf(() => s.pdfPage(v2.rootId, 0, 1)) === 'IS_FOLDER', 'pdfPage: folder');
    ok(await codeOf(() => s.pdfPage(999999, 0, 1)) === 'NO_ENTRY', 'pdfPage: unknown entry');
    {
        const pdf = Buffer.from('%PDF-1.4\n1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n2 0 obj <</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>> endobj\n'
            + '3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>> endobj\n4 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 100 300]>> endobj\n'
            + 'trailer <</Root 1 0 R>>\n%%EOF\n');
        const realSize = s.file(helloId).size;
        const realReader = s.reader;
        s.db.prepare('UPDATE entries SET size = ? WHERE id = ?').run(pdf.length, helloId);
        let reads = 0;
        s._reader = { read: (id, off, len) => { reads++; return pdf.subarray(off, off + len); } };
        const p0 = await s.pdfPage(helloId, 0, 1);
        ok(p0.pages === 2 && p0.page === 0 && p0.width === 200 && p0.height === 100, 'pdfPage: page 1 size at scale 1', { p: p0.pages, w: p0.width, h: p0.height });
        ok(Buffer.from(p0.bytes).subarray(1, 4).toString() === 'PNG', 'pdfPage: PNG bytes');
        const r1 = reads;
        const p1 = await s.pdfPage(helloId, 7, 2);
        ok(p1.page === 1 && p1.width === 200 && p1.height === 600 && reads === r1, 'pdfPage: page clamped; same file kept open (not read again)', { pg: p1.page, w: p1.width, h: p1.height, reads });
        const p2 = await s.pdfPage(helloId, 1, 99);
        ok(p2.height <= 4000 && p2.height >= 899, 'pdfPage: scale capped', p2.height);
        s._closePdf();
        s._reader = realReader;
        s.db.prepare('UPDATE entries SET size = ? WHERE id = ?').run(realSize, helloId);
        ok(s._pdf === null, 'pdfPage: closed');
    }

    // stable locator → current id (marks follow entries after a rebuild)
    const helloLoc = s.db.prepare('SELECT vol, key FROM entries WHERE id = ?').get(helloId);
    {
        const rs = s.resolve([{ vol: helloLoc.vol, key: helloLoc.key }, { vol: 2, key: 'no-such-key' }, { vol: 'x', key: 'k' }, null, { vol: 2, key: '' }]);
        ok(rs.length === 5 && rs[0].id === helloId && rs.slice(1).every(r => r.id === null), 'resolve by vol + key', rs);
        ok(s.resolve('junk').length === 0 && s.resolve([]).length === 0, 'resolve: not a list → nothing');
    }

    // export
    const out = path.join(TMP, 'out');
    fs.mkdirSync(out);
    const ex = await s.exportTo(helloId, path.join(out, 'hello.txt'));
    ok(fs.readFileSync(path.join(out, 'hello.txt')).toString() === 'Hello NTFS\n' && ex.md5 === md5(Buffer.from('Hello NTFS\n')) && ex.sha256 && ex.bytes === 11, 'export copy + hashes', ex);
    ok(await codeOf(() => s.exportTo(helloId, path.join(out, 'hello.txt'))) === 'EEXIST', 'export never overwrites');
    ok(await codeOf(() => s.exportTo(v2.rootId, path.join(out, 'root'))) === 'IS_FOLDER', 'folder export refused');
    ok(await codeOf(() => s.exportTo(efs.id, path.join(out, 'efs'))) === 'NO_CONTENT', 'no-content export refused');
    ok(await codeOf(() => s.exportTo(helloId, path.join(out, 'stop.txt'), { shouldCancel: () => true })) === 'CANCELLED' && !fs.existsSync(path.join(out, 'stop.txt')), 'stopped export removed');

    // image not connected: browsing works, content does not
    s.close();
    s = new Session({ imagePath: path.join(TMP, 'missing', 'gone.E01'), dbPath: dbA, Database, fs, openImage });
    ok(s.list(v2.rootId, {}).total > 0, 'browse without the image');
    ok(await codeOf(() => s.read(helloId, 0, 10)) === 'IMAGE_UNAVAILABLE', 'content needs the image');
    s.close();
    s = new Session({ imagePath: e01[0], dbPath: dbA, Database, fs, openImage });
    const rb = await s.build({ rebuild: true });
    ok(!rb.already && s.summary().hashes.done === 0, 'rebuild starts a fresh index');
    ok(s.resolve([helloLoc])[0].id === byPath(s.db, 2, '\\Hello World.txt'), 'resolve after a rebuild finds the same entry');
    // stale index from an older version is replaced
    s.setMeta('version', '0');
    ok(!s.isReady(), 'other index version is not ready');
    const rv = await s.build({});
    ok(!rv.already && s.isReady(), 'old-version index rebuilt');
    s.close();

    // ─── B: host + worker + IPC ─────────────────────────────────────────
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
    const logs = [];
    const host = createE01Host({ utilityProcess: fakeUP, workerPath: WORKER, idleMs: 60000, log: (m) => logs.push(m) });
    const casesDir = path.join(TMP, 'cases');
    const store = createE01Store({ fs, path, crypto, casesDir, security: null, segmentExt: E.segmentExt });
    registerE01Ipc(ipcMain, { host, store, fs, path, dialog: null, getWindow: () => win, audit: (ev, d) => audits.push({ ev, d }),
        user: () => 'tester', machine: () => 'EXAMPLE-PC', appVersion: () => '0.0.0', casesDir: () => casesDir });
    const call = (ch, a) => handlers[ch]({}, a);
    const waitFor = (ch, jobId) => new Promise((res, rej) => {
        const t0 = Date.now();
        const t = setInterval(() => {
            const d = sent.find(x => x.ch === ch && x.p.jobId === jobId);
            if (d) { clearInterval(t); res(d.p); } else if (Date.now() - t0 > 60000) { clearInterval(t); rej(new Error('timeout ' + ch)); }
        }, 20);
    });
    const CN = 'CASE-J';
    try {
        const add = await call('e01-add', { caseNumber: CN, path: e01[0], label: 'Example disk' });
        ok(add.ok, 'ipc add', add);
        const IM = { caseNumber: CN, imageId: add.image.id };
        const s0 = await call('e01-fs-summary', IM);
        ok(s0.ok && !s0.exists && s0.indexStatus === 'none', 'summary before index', s0);
        ok((await call('e01-fs-list', Object.assign({ parentId: 1 }, IM))).code === 'NOT_INDEXED', 'list before index');
        ok((await call('e01-hash-start', IM)).code === 'NOT_INDEXED', 'hash before index');

        const st = await call('e01-index-start', IM);
        const again = await call('e01-index-start', IM);
        ok(st.ok && st.jobId && !again.ok && again.code === 'BUSY' && again.jobId === st.jobId, 'index start; second start BUSY', again);
        const hBusy = await call('e01-hash-start', IM);
        ok(!hBusy.ok && (hBusy.code === 'BUSY' || hBusy.code === 'NOT_INDEXED'), 'hash refused while building', hBusy);
        const rmBusy = await call('e01-remove', IM);
        ok(!rmBusy.ok && rmBusy.code === 'BUSY', 'remove refused while building');
        const jl = await call('e01-jobs');
        ok(jl.jobs.some(j => j.jobId === st.jobId && j.kind === 'index'), 'index job listed with kind');
        const done = await waitFor('e01-index-done', st.jobId);
        ok(done.result === 'ready' && done.summary.totals.files === b1.summary.totals.files, 'index done event', done.result);
        ok(sent.some(x => x.ch === 'e01-index-progress' && x.p.jobId === st.jobId && x.p.phase === 'volume-ready'), 'volume-ready progress event');
        ok(audits.some(a => a.ev === 'E01_INDEX_STARTED' && a.d.jobId === st.jobId) &&
           audits.some(a => a.ev === 'E01_INDEX_RESULT' && a.d.result === 'ready' && a.d.totals && a.d.volumes.length === 2), 'index audited');
        const dbPath = store.indexPath(CN, add.image.id);
        ok(fs.existsSync(dbPath) && dbPath.startsWith(path.join(casesDir, CN, 'ComputerParser', 'images', add.image.id)), 'index in the case folder');
        ok(!fs.readdirSync(path.dirname(e01[0])).some(n => /index|\.db/.test(n)), 'nothing written beside the image');

        const s1 = await call('e01-fs-summary', IM);
        ok(s1.ok && s1.exists && s1.indexStatus === 'ready' && s1.summary.hashes.done === 0, 'summary ready', s1.indexStatus);
        const vol2 = s1.summary.volumes.find(v => v.vol === 2);
        const tr = await call('e01-fs-tree', Object.assign({ parentId: vol2.rootId }, IM));
        ok(tr.ok && tr.result.some(r => r.name === 'Docs'), 'ipc tree');
        const ls = await call('e01-fs-list', Object.assign({ parentId: vol2.rootId, sort: 'size', desc: true, limit: 3 }, IM));
        ok(ls.ok && ls.result.rows.length === 3 && ls.result.total > 3, 'ipc list paged');
        const hello = (await call('e01-fs-list', Object.assign({ parentId: vol2.rootId, limit: 1000 }, IM))).result.rows.find(r => r.name === 'Hello World.txt');
        const fi = await call('e01-fs-file', Object.assign({ entryId: hello.id }, IM));
        ok(fi.ok && fi.result.path === '\\Hello World.txt' && fi.result.rawTimes, 'ipc file');
        const rz = await call('e01-fs-resolve', Object.assign({ keys: [{ vol: hello.vol, key: hello.key }, { vol: 2, key: 'x'.repeat(201) }, { vol: 2 }, 'junk', { vol: 2, key: 'nope' }] }, IM));
        ok(rz.ok && rz.result.length === 2 && rz.result[0].id === hello.id && rz.result[1].id === null, 'ipc resolve: bad keys dropped, missing → null', rz);
        const rr = await call('e01-fs-read', Object.assign({ entryId: hello.id, offset: 6, length: 4 }, IM));
        ok(rr.ok && Buffer.isBuffer(rr.result.bytes) && rr.result.bytes.toString() === 'NTFS', 'ipc read', rr.result && rr.result.bytes);
        const st2 = await call('e01-index-start', IM);
        const done2 = await waitFor('e01-index-done', st2.jobId);
        ok(done2.result === 'already_built', 'index again: already built');

        const hs = await call('e01-hash-start', IM);
        ok(hs.ok, 'hash start', hs);
        const hd = await waitFor('e01-hash-done', hs.jobId);
        ok(hd.result === 'done' && hd.files === expect.size && hd.counts.complete >= 1, 'hash done event', hd);
        ok(sent.some(x => x.ch === 'e01-hash-progress' && x.p.jobId === hs.jobId), 'hash progress event');
        const ha = audits.find(a => a.ev === 'E01_HASH_RESULT' && a.d.jobId === hs.jobId);
        ok(ha && ha.d.files === expect.size && ha.d.counts && !('md5' in ha.d), 'hash audited (counts only)', ha && ha.d);
        const s2 = await call('e01-fs-summary', IM);
        ok(s2.summary.hashes.done === expect.size, 'summary after hashing');

        const ex1 = await call('e01-export', Object.assign({ entryId: hello.id }, IM));
        const expDir = store.exportDir(CN, add.image.id);
        ok(ex1.ok && ex1.export.fileName === 'P2_16_Hello World.txt' && fs.readFileSync(path.join(expDir, ex1.export.fileName)).toString() === 'Hello NTFS\n', 'export copy named by locator', ex1);
        ok(ex1.export.md5 === md5(Buffer.from('Hello NTFS\n')) && ex1.export.sourcePath === '\\Hello World.txt' && ex1.export.by === 'tester' && ex1.export.exportedAt, 'export record');
        ok(audits.some(a => a.ev === 'E01_FILE_EXPORTED' && a.d.exportId === ex1.export.id && a.d.destination && a.d.md5 && a.d.sourcePath), 'export audited');
        const ex2 = await call('e01-export', Object.assign({ entryId: hello.id }, IM));
        ok(ex2.ok && ex2.export.fileName === 'P2_16_Hello World (2).txt', 'second export does not overwrite', ex2.export && ex2.export.fileName);
        const exl = await call('e01-exports', IM);
        ok(exl.ok && exl.exports.length === 2, 'export records listed');
        ok((await call('e01-export', Object.assign({ entryId: vol2.rootId }, IM))).code === 'IS_FOLDER', 'ipc export folder refused');
        ok((await call('e01-job-cancel', { jobId: 'nope' })).code === 'NO_JOB', 'cancel unknown job');

        // index made by another index version → 'outdated' (browse needs a rebuild)
        {
            const dbx = new Database(dbPath);
            const v0 = dbx.prepare("SELECT v FROM meta WHERE k = 'version'").get().v;
            dbx.prepare("UPDATE meta SET v = '0' WHERE k = 'version'").run();
            const so = await call('e01-fs-summary', IM);
            dbx.prepare("UPDATE meta SET v = ? WHERE k = 'version'").run(v0);
            dbx.close();
            ok(so.ok && so.indexStatus === 'outdated' && so.summary.upToDate === false, 'other index version → outdated', so.indexStatus);
            const sb = await call('e01-fs-summary', IM);
            ok(sb.indexStatus === 'ready' && sb.summary.upToDate === true, 'same version → ready');
        }

        // E01s on the Evidence tab: files and folders (DataPilot FileSystem\<id>\*.E01)
        {
            const evd = path.join(TMP, 'evid');
            const dpDir = path.join(evd, 'DP-1', 'FileSystem', '1234');
            fs.mkdirSync(dpDir, { recursive: true });
            fs.writeFileSync(path.join(dpDir, 'DRIVE.E01'), 'x');
            fs.writeFileSync(path.join(dpDir, 'DRIVE.E02'), 'x');
            fs.mkdirSync(path.join(evd, 'DP-1', 'node_modules'), { recursive: true });
            fs.writeFileSync(path.join(evd, 'DP-1', 'node_modules', 'skip.E01'), 'x');
            const lone = path.join(evd, 'LONE.e01');
            fs.writeFileSync(lone, 'x');
            const gone = path.join(evd, 'gone', 'MISSING.E01');
            const fd = await call('e01-find', { paths: [path.join(evd, 'DP-1'), lone, gone, path.join(evd, 'no-such-folder'), 42] });
            const fp = (fd.found || []).map(f => f.path);
            ok(fd.ok && fp.includes(path.join(dpDir, 'DRIVE.E01')) && !fp.some(p => /\.E02$/i.test(p)), 'find: E01 inside a DataPilot folder (first segment only)', fd);
            ok(!fp.some(p => /skip\.E01$/.test(p)), 'find: node_modules skipped');
            ok(fd.found.some(f => f.path === lone && f.exists === true) && fd.found.some(f => f.path === gone && f.exists === false), 'find: .E01 files reported with exists');
            ok(fd.found.find(f => f.path === path.join(dpDir, 'DRIVE.E01')).from === path.join(evd, 'DP-1'), 'find: from = the evidence path');
            ok(fd.found.length === 3, 'find: missing folder and junk skipped', fd.found.length);
        }

        ok(host.netAttempts === 0 && (await host.status()).netAttempts === 0, 'no network attempts in the worker');
        const rm = await call('e01-remove', IM);
        ok(rm.ok, 'remove after jobs');
        ok((await call('e01-fs-list', Object.assign({ parentId: vol2.rootId }, IM))).code === 'REMOVED', 'removed image not browsable');
    } catch (e) {
        ok(false, 'part B threw', String(e && e.stack || e));
    } finally {
        host.stop();
        for (const c of children) { try { c.kill(); } catch (_) {} }
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`e01-jobs: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed', e && e.stack || e); process.exit(1); });
