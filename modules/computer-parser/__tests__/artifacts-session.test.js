/**
 * Computer Parser — Windows artifacts through the session, worker and IPC (synthetic data only).
 *
 *   node modules/computer-parser/__tests__/artifacts-session.test.js
 *
 * The image is a synthetic E01 of a FAT16 disk holding the example Windows files (_windows-disk.js).
 * Part A drives e01-session.js; part B goes through the real host, worker (forked) and IPC handlers.
 * better-sqlite3 is built for Electron's ABI, so under plain node this file re-runs itself with
 * ELECTRON_RUN_AS_NODE=1.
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
const A = require('../artifacts');
const { Session } = require('../e01-session');
const { createE01Host } = require('../e01-host');
const { createE01Store } = require('../e01-store');
const { registerE01Ipc } = require('../e01-ipc');
const { makeE01 } = require('./ewf-fixture');
const { makeWindowsDisk } = require('./_windows-disk');
const { makeMediaDisk } = require('./_media-image');
const { exampleBrowsers } = require('./_browser');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-art-'));
const WORKER = path.join(__dirname, '..', 'e01-worker.js');
const openImage = (p) => { const img = new E.EwfImage(p); return { size: img.mediaSize, read: (o, l) => img.read(o, l), close: () => img.close() }; };
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || 'ERR'; } };

(async () => {
    const BRW = exampleBrowsers(Database, TMP);
    const { disk, w } = makeWindowsDisk({ extraFiles: BRW.files });
    const X = w.expect;
    const e01 = makeE01(path.join(TMP, 'img'), 'win', disk);

    // ─── A: Session ─────────────────────────────────────────────────────
    const dbA = path.join(TMP, 'a', 'index.db');
    fs.mkdirSync(path.dirname(dbA), { recursive: true });
    let s = new Session({ imagePath: e01[0], dbPath: dbA, Database, fs, openImage, progressMs: 0 });
    ok(await codeOf(() => s.artifacts({})) === 'NOT_INDEXED', 'artifacts before the file list → NOT_INDEXED');
    ok(s.artifactsSummary().state === null && s.artifactsList({ kind: 'usb_device' }).ready === false, 'nothing read yet');
    await s.build({});
    ok(s.isReady(), 'file list built');
    const sysEntry = s.db.prepare("SELECT id FROM entries WHERE path = '\\Windows\\System32\\config\\SYSTEM'").get();
    ok(!!sysEntry, 'SYSTEM hive in the file list (long names)');

    const prog = [];
    const r1 = await s.artifacts({ imageId: 'img_example0000001', imageName: 'Example disk', onProgress: (p) => prog.push(p) });
    ok(!r1.already && r1.summary.state === 'done' && r1.summary.at, 'artifacts read', r1.summary.state);
    ok(prog.some((p) => p.phase === 'artifacts' && p.steps > 0), 'progress reported');
    const sm = s.artifactsSummary();
    for (const k of A.KINDS) ok(sm.kinds[k] && sm.kinds[k].state === 'read', 'kind read ' + k, sm.kinds[k]);
    ok(sm.windows.length === 1 && sm.windows[0].vol === 1, 'one Windows volume', sm.windows);
    ok(sm.counts.usb_device.all === 4 && sm.counts.usb_device.storage === 2 && sm.counts.usb_device.mtp === 1 && sm.counts.usb_device.other === 1, 'usb counts per filter', sm.counts.usb_device);
    ok(sm.counts.wifi_network.all >= 2 && sm.counts.os_account.all >= 3 && sm.counts.installed_program.all >= 3, 'other counts', sm.counts);
    ok(sm.sources.some((x) => x.name === 'SYSTEM' && x.status === 'read' && x.entryId === sysEntry.id), 'sources with entry ids');

    const us = s.artifactsList({ kind: 'usb_device', cat: 'storage' });
    const st = us.rows.find((r) => r.cols.serial === X.SERIAL);
    ok(us.total === 2 && us.rows.every((r) => r.cat === 'storage') && st, 'storage list', us.rows.map((r) => r.cols.serial));
    ok(st.prov.fullPath === '\\Windows\\System32\\config\\SYSTEM' && st.prov.entryId === sysEntry.id && st.prov.imageId === 'img_example0000001'
        && st.prov.imageName === 'Example disk' && st.prov.volumeIndex === 1 && st.prov.fileDeleted === false, 'E01 provenance', st.prov);
    ok(st.cols.first && st.cols.first.basis === 'local' && st.cols.last && st.cols.last.ms === X.T.lastArrival, 'times as stored with basis');
    ok(st.raw.length && st.raw.some((r) => r.key && r.values), 'raw key kept');
    ok(s.artifactsList({ kind: 'usb_device' }).total === 4, 'all usb');
    ok(s.artifactsList({ kind: 'usb_device', q: 'EXAMPLEBRAND' }).total === 1, 'search (any letter case)');
    ok(s.artifactsList({ kind: 'usb_device', q: '%' }).total === 0, 'LIKE wildcards are literal');
    const pg = s.artifactsList({ kind: 'usb_device', sort: 'title', limit: 2, offset: 2 });
    const allT = s.artifactsList({ kind: 'usb_device', sort: 'title' }).rows.map((r) => r.title);
    ok(pg.total === 4 && pg.rows.length === 2 && pg.rows[0].title === allT[2], 'paged by title', [pg.rows.map((r) => r.title), allT]);
    ok(JSON.stringify(allT) === JSON.stringify(allT.slice().sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))), 'title order');
    const byTime = s.artifactsList({ kind: 'usb_device', sort: 'time', desc: true }).rows;
    ok(byTime[byTime.length - 1].time === null || byTime.every((r, i) => i === 0 || A.sortMs(r.time) == null || A.sortMs(byTime[i - 1].time) >= A.sortMs(r.time)), 'time order (no time last)');
    ok(s.artifactsList({ kind: 'nothing' }).total === 0, 'unknown kind → none');

    // Phase 4B part 1 on a real (FAT) file system: counts per filter, $R link to the indexed entry
    ok(sm.counts.recent_file.recentdocs === 4 && sm.counts.recent_file.lnk === 6, 'recent file counts per filter', sm.counts.recent_file);
    const lnkRep = s.artifactsList({ kind: 'recent_file', cat: 'lnk', q: 'example report.lnk' }).rows[0];
    const onImg = lnkRep && lnkRep.fields.find((f) => f.label === 'Target on this image');
    ok(lnkRep && lnkRep.links && lnkRep.links.length === 2 && onImg && /still there/.test(String(onImg.value)), 'shortcut target matched by volume serial on the FAT disk', lnkRep && [lnkRep.links, onImg]);
    ok(lnkRep && lnkRep.cols.time && lnkRep.cols.time.basis === 'local' && lnkRep.cols.time.ms == null, 'FAT file time kept local, not converted', lnkRep && lnkRep.cols.time);
    ok(sm.counts.program_run.all === 5 && sm.counts.program_run.userassist === 3 && sm.counts.program_run.prefetch === 2 && sm.counts.recent_file.all === 15 && sm.counts.recent_file.jumplist === 5 && sm.counts.recent_file.lnk === 6 && sm.counts.recycled_file.all === 4 && sm.counts.recycled_file.present === 2 && sm.counts.recycled_file.gone === 1 && sm.counts.recycled_file.r_only === 1, 'activity counts', [sm.counts.program_run, sm.counts.recent_file, sm.counts.recycled_file]);
    const rEnt = s.db.prepare('SELECT id FROM entries WHERE path = ?').get(X.RB + '\\$REX01AB.docx');
    const rec1 = s.artifactsList({ kind: 'recycled_file', q: 'example report' }).rows[0];
    ok(rEnt && rec1 && rec1.links && rec1.links[0].entryId === rEnt.id && rec1.cols.deleted.ms === X.T.recycled1 && rec1.cols.user === 'ExampleUser', '$R link points at the indexed entry; user from SID', rec1 && [rec1.links, rec1.cols.user]);
    ok(s.artifactsList({ kind: 'program_run', cat: 'userassist', q: 'exampleapp.exe' }).total === 1 && s.artifactsList({ kind: 'program_run', q: X.uaStored.slice(-14) }).total === 1, 'UserAssist: search finds decoded and stored names');
    const pfApp = s.artifactsList({ kind: 'program_run', cat: 'prefetch', q: 'exampleapp.exe' }).rows;
    ok(pfApp.length === 1 && pfApp[0].cols.count === 3 && pfApp[0].cols.last && pfApp[0].cols.last.ms === X.PF_T.app[0], 'Prefetch record indexed on the FAT disk (count, last run)', pfApp[0] && pfApp[0].cols);

    // Phase 4B part 3: browser databases copied to <index folder>\scratch, read read-only, deleted
    ok(sm.counts.web_visit.all === 8 && sm.counts.web_visit.chrome === 4 && sm.counts.web_visit.firefox === 3 && sm.counts.web_download.all === 5 && sm.counts.web_search.all === 1 && sm.counts.web_bookmark.all === 4,
        'browser counts per filter', [sm.counts.web_visit, sm.counts.web_download, sm.counts.web_search, sm.counts.web_bookmark]);
    const scrDir = path.join(path.dirname(dbA), 'scratch');
    const histEnt = s.db.prepare('SELECT id FROM entries WHERE path = ?').get(BRW.expect.CH_HIST);
    ok(r1.scratch && r1.scratch.dir === scrDir && r1.scratch.copies.length === 9 && r1.scratch.copies.every((c) => c.deleted && path.dirname(c.path) === scrDir && /^[0-9a-f]{64}$/.test(c.sha256))
        && r1.scratch.copies.some((c) => c.part === 'wal') && r1.scratch.copies.some((c) => histEnt && c.entryId === histEnt.id && c.part === 'main'), 'scratch copies listed (hash, entry id, deleted)', r1.scratch);
    ok(fs.readdirSync(scrDir).length === 0, 'scratch folder empty after the read', fs.readdirSync(scrDir));
    const dlz = s.artifactsList({ kind: 'web_download', q: 'example-setup.zip' }).rows.find((r) => r.prov.recordLocator === 'downloads id 1');
    const savedEnt = s.db.prepare('SELECT id FROM entries WHERE path = ?').get(BRW.expect.SAVED);
    const zf = dlz && dlz.fields.find((f) => f.label === 'Zone.Identifier');
    ok(dlz && savedEnt && dlz.links[0].entryId === savedEnt.id && zf && /FAT16\) has no alternate data streams/.test(zf.value) && dlz.time.basis === 'utc', 'download on FAT: saved file linked, no streams, time UTC', dlz && [dlz.links, zf]);
    const wv = s.artifactsList({ kind: 'web_visit', q: 'example domain' });
    ok(wv.total >= 1 && wv.rows[0].prov.entryId === histEnt.id, 'web history search + provenance');
    const CV = BRW.expect.VALS;
    ok(sm.counts.web_cookie.all === 5 && sm.counts.web_cookie.chrome === 3 && sm.counts.web_cookie.firefox === 2 && sm.counts.web_autofill.all === 4, 'cookie / form counts per filter', [sm.counts.web_cookie, sm.counts.web_autofill]);
    const allJ = s.db.prepare('SELECT json || search FROM art_records').pluck().all().join('\n').toLowerCase();
    ok([CV.ckPlain, CV.ckSession, CV.acEmail, CV.ffSearch, CV.ffCk2].every((v) => !allJ.includes(v.toLowerCase())), 'cookie / form values not in records or search');
    ok(s.artifactsList({ kind: 'web_autofill', q: CV.acEmail }).total === 0 && s.artifactsList({ kind: 'web_cookie', q: 'example_pref' }).total === 1, 'search finds cookie names, never values');
    const ckp = s.artifactsList({ kind: 'web_cookie', cat: 'chrome', q: 'example_pref' }).rows[0];
    ok(ckp && ckp.hasSecret && s.artifactSecret(ckp.rid).text === CV.ckPlain, 'cookie value read back as stored');
    ok(s.artifactsLookup(CV.acEmail).length === 0, 'lookup never matches a hidden value');

    // key material never in records / search
    const allJson = s.db.prepare('SELECT json || search FROM art_records').pluck().all().join('\n');
    ok(!allJson.includes(X.keyMaterial), 'key material not in records or search');
    const home = s.artifactsList({ kind: 'wifi_network', q: 'examplehomewifi' }).rows[0];
    ok(home && home.hasSecret, 'wifi record has a stored key');
    ok(s.artifactSecret(home.rid).text === X.keyMaterial, 'secret as stored');
    ok(await codeOf(() => s.artifactSecret('0123456789abcdef01234567')) === 'NO_SECRET', 'no secret → NO_SECRET');

    ok(s.artifactsGet([st.rid, 'nope']).length === 1 && s.artifactsGet([st.rid])[0].rid === st.rid, 'get by stable id');
    const lk = s.artifactsLookup('  ' + X.SERIAL.toLowerCase() + ' ');
    ok(lk.length === 1 && lk[0].rid === st.rid && lk[0].labels.length >= 1, 'lookup by exact value (case ignored)', lk);
    ok(s.artifactsLookup(X.SERIAL.slice(0, 6)).length === 0, 'lookup is exact, not contains');
    ok(s.artifactsLookup('Stored · hidden').length === 0, 'secret field never matched');

    const ridsBefore = s.db.prepare('SELECT rid FROM art_records ORDER BY rid').pluck().all();
    const r2 = await s.artifacts({ imageId: 'img_example0000001' });
    ok(r2.already === true && r2.summary.state === 'done', 'second read → already');
    const r3 = await s.artifacts({ reread: true, imageId: 'img_example0000001' });
    ok(!r3.already && JSON.stringify(s.db.prepare('SELECT rid FROM art_records ORDER BY rid').pluck().all()) === JSON.stringify(ridsBefore), 're-read keeps the same ids');

    // a rebuild wipes the index; reading again gives the same stable ids
    await s.build({ rebuild: true });
    ok(s.artifactsSummary().state === null, 'rebuild wiped artifacts');
    await s.artifacts({ imageId: 'img_example0000001' });
    ok(JSON.stringify(s.db.prepare('SELECT rid FROM art_records ORDER BY rid').pluck().all()) === JSON.stringify(ridsBefore), 'same ids after a rebuild');
    ok(ridsBefore.length === new Set(ridsBefore).size && ridsBefore.length > 10, 'ids unique', ridsBefore.length);

    // image not reachable: nothing replaced
    s.close();
    const moved = e01[0] + '.away';
    fs.renameSync(e01[0], moved);
    s = new Session({ imagePath: e01[0], dbPath: dbA, Database, fs, openImage, progressMs: 0 });
    ok(await codeOf(() => s.artifacts({ reread: true })) === 'IMAGE_UNAVAILABLE', 'image gone → IMAGE_UNAVAILABLE');
    const sg = s.artifactsSummary();
    ok(sg.state === 'failed' && /could not be opened/i.test(sg.error) && sg.counts.usb_device.all === 4, 'earlier records kept, state failed', sg.state);
    s.close();
    fs.renameSync(moved, e01[0]);

    // a disk with no Windows folder
    {
        const md = makeMediaDisk().disk;
        const e2 = makeE01(path.join(TMP, 'img2'), 'media', md);
        const db2 = path.join(TMP, 'b', 'index.db');
        fs.mkdirSync(path.dirname(db2), { recursive: true });
        const s2 = new Session({ imagePath: e2[0], dbPath: db2, Database, fs, openImage, progressMs: 0 });
        await s2.build({});
        const rn = await s2.artifacts({});
        ok(rn.summary.state === 'done' && rn.summary.windows.length === 0 && rn.summary.kinds.usb_device.state === 'no_windows'
            && Object.keys(rn.summary.counts).length === 0, 'no Windows → no_windows, no records', rn.summary.kinds.usb_device);
        s2.close();
    }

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
    const host = createE01Host({ utilityProcess: fakeUP, workerPath: WORKER, idleMs: 60000, log: () => {} });
    const casesDir = path.join(TMP, 'cases');
    const store = createE01Store({ fs, path, crypto, casesDir, security: null, segmentExt: E.segmentExt });
    registerE01Ipc(ipcMain, { host, store, fs, path, dialog: null, getWindow: () => win, audit: (ev, d) => audits.push({ ev, d }),
        user: () => 'tester', machine: () => 'EXAMPLE-PC', appVersion: () => '0.0.0', casesDir: () => casesDir });
    const call = (ch, a) => handlers[ch]({}, a);
    const waitFor = (ch, pred) => new Promise((res, rej) => {
        const t0 = Date.now();
        const t = setInterval(() => {
            const d = sent.find((x) => x.ch === ch && pred(x.p));
            if (d) { clearInterval(t); res(d.p); } else if (Date.now() - t0 > 60000) { clearInterval(t); rej(new Error('timeout ' + ch)); }
        }, 20);
    });
    const CN = 'CASE-ART';
    try {
        const add = await call('e01-add', { caseNumber: CN, path: e01[0], label: 'Example Windows disk' });
        ok(add.ok, 'ipc add', add);
        const IM = { caseNumber: CN, imageId: add.image.id };
        ok((await call('e01-artifacts-start', IM)).code === 'NOT_INDEXED', 'artifacts before index');
        const s0 = await call('e01-artifacts-summary', IM);
        ok(s0.ok && s0.result === null && s0.job === null, 'summary before index');

        const ix = await call('e01-index-start', IM);
        await waitFor('e01-index-done', (p) => p.jobId === ix.jobId);
        const ad = await waitFor('e01-artifacts-done', (p) => p.imageId === IM.imageId);
        ok(ad.result === 'done' && ad.summary.kinds.usb_device.count === 4, 'artifacts read automatically after the file list', ad.result);
        ok(sent.some((x) => x.ch === 'e01-artifacts-progress' && x.p.jobId === ad.jobId), 'artifacts progress events');
        const au = audits.find((a) => a.ev === 'E01_ARTIFACTS_RESULT' && a.d.jobId === ad.jobId);
        ok(au && au.d.trigger === 'after-index' && au.d.result === 'done' && au.d.kinds.usb_device.count === 4 && au.d.windowsVolumes[0] === 1, 'artifacts audited', au && au.d);
        ok(au && !JSON.stringify(au.d).includes(X.SERIAL) && !JSON.stringify(au.d).includes('ExampleUser'), 'audit has counts only');
        ok(au && au.d.scratchCopies.length === 9 && au.d.scratchCopies.every((c) => c.deleted === true && c.sha256 && c.entryId && /scratch/.test(c.path)) && au.d.scratchCopiesMore === 0
            && !JSON.stringify(au.d).includes('History') && ad.scratch === undefined, 'audit lists the scratch copies (neutral paths, hashes); not sent to the window', au && au.d.scratchCopies);

        const sum = await call('e01-artifacts-summary', IM);
        ok(sum.ok && sum.result.state === 'done' && sum.result.counts.usb_device.all === 4 && sum.job === null, 'ipc summary');
        const li = await call('e01-artifacts-list', Object.assign({ kind: 'usb_device', cat: 'storage' }, IM));
        const lr = li.ok && li.result.rows.find((r) => r.cols.serial === X.SERIAL);
        ok(li.ok && li.result.total === 2 && lr && lr.prov.imageId === IM.imageId
            && lr.prov.imageName === 'Example Windows disk', 'ipc list with provenance', lr && lr.prov);
        const rid = lr.rid;
        const gt = await call('e01-artifacts-get', Object.assign({ rids: [rid, 42] }, IM));
        ok(gt.ok && gt.result.length === 1 && gt.result[0].rid === rid, 'ipc get');
        ok((await call('e01-artifacts-list', Object.assign({ kind: 'bogus' }, IM))).result.total === 0, 'ipc list unknown kind');

        const wl = await call('e01-artifacts-list', Object.assign({ kind: 'wifi_network', q: 'ExampleHomeWiFi' }, IM));
        const hr = wl.result.rows[0];
        const nA = audits.length;
        const sec = await call('e01-artifact-secret', Object.assign({ rid: hr.rid }, IM));
        ok(sec.ok && sec.text === X.keyMaterial && sec.by === 'tester' && sec.at, 'ipc secret as stored');
        const ra = audits.slice(nA).find((a) => a.ev === 'E01_WIFI_KEY_REVEALED');
        ok(ra && ra.d.recordId === hr.rid && ra.d.imageId === IM.imageId && !JSON.stringify(ra.d).includes(X.keyMaterial), 'reveal logged (ids only)', ra && ra.d);
        ok((await call('e01-artifact-secret', Object.assign({ rid: '../x' }, IM))).code === 'BAD_ID', 'bad record id refused');
        const nA3 = audits.length;
        const nb = await call('e01-artifact-secret', Object.assign({ rid: lr.rid }, IM));
        ok(!nb.ok && nb.code === 'NO_SECRET' && audits.length === nA3, 'record without a hidden value: refused, nothing logged', nb);
        ok((await call('e01-artifact-secret', Object.assign({ rid: '0123456789abcdef01234567' }, IM))).code === 'NO_SECRET' && audits.length === nA3, 'unknown record: refused, nothing logged');
        const cl = await call('e01-artifacts-list', Object.assign({ kind: 'web_cookie', cat: 'firefox', q: 'ff_sid' }, IM));
        const cr = cl.ok && cl.result.rows[0];
        ok(cr && cr.kind === 'web_cookie', 'ipc lists the new kinds', cl);
        const cs = await call('e01-artifact-secret', Object.assign({ rid: cr.rid }, IM));
        ok(cs.ok && cs.text === BRW.expect.VALS.ffCk2 && cs.kind === 'web_cookie', 'cookie value revealed as stored', cs.ok);
        const ca = audits.slice(nA3).filter((a) => /REVEALED/.test(a.ev));
        ok(ca.length === 1 && ca[0].ev === 'E01_ARTIFACT_VALUE_REVEALED' && ca[0].d.kind === 'web_cookie' && ca[0].d.recordId === cr.rid && ca[0].d.imageId === IM.imageId
            && !JSON.stringify(ca[0].d).includes(BRW.expect.VALS.ffCk2) && !JSON.stringify(ca[0].d).includes('ff_sid'), 'cookie reveal logged with kind, ids only', ca);

        const lk2 = await call('e01-artifacts-lookup', { caseNumber: CN, value: X.SERIAL });
        ok(lk2.ok && lk2.results.length === 1 && lk2.results[0].imageId === IM.imageId && lk2.results[0].rows[0].rid === rid, 'case-wide lookup', lk2);
        ok((await call('e01-artifacts-lookup', { caseNumber: CN, value: '  ' })).code === 'NO_VALUE', 'lookup needs a value');

        const nA2 = audits.filter((a) => a.ev === 'E01_ARTIFACTS_RESULT').length;
        const again = await call('e01-artifacts-start', IM);
        const agd = await waitFor('e01-artifacts-done', (p) => p.jobId === again.jobId);
        ok(agd.result === 'already_read' && audits.filter((a) => a.ev === 'E01_ARTIFACTS_RESULT').length === nA2, 'start again → already read, not audited');
        const rr = await call('e01-artifacts-start', Object.assign({ reread: true }, IM));
        const rrd = await waitFor('e01-artifacts-done', (p) => p.jobId === rr.jobId);
        ok(rrd.result === 'done' && audits.some((a) => a.ev === 'E01_ARTIFACTS_RESULT' && a.d.jobId === rr.jobId && a.d.trigger === 'reread'), 're-read audited');

        // rebuild: artifacts are read again; same stable ids
        const rb = await call('e01-index-start', Object.assign({ rebuild: true }, IM));
        ok(rb.ok, 'rebuild start', rb);
        await waitFor('e01-index-done', (p) => p.jobId === rb.jobId);
        const ad2 = await waitFor('e01-artifacts-done', (p) => p.imageId === IM.imageId && p.jobId !== ad.jobId && p.jobId !== again.jobId && p.jobId !== rr.jobId);
        ok(ad2.result === 'done', 'artifacts read again after a rebuild', ad2.result);
        const li2 = await call('e01-artifacts-list', Object.assign({ kind: 'usb_device', cat: 'storage' }, IM));
        ok(li2.result.rows[0].rid === rid, 'same id after rebuild');

        ok(host.netAttempts === 0 && (await host.status()).netAttempts === 0, 'no network attempts in the worker');
        const rm = await call('e01-remove', IM);
        ok(rm.ok, 'remove after jobs', rm);
    } catch (e) {
        ok(false, 'part B threw', String(e && e.stack || e));
    } finally {
        host.stop();
        for (const c of children) { try { c.kill(); } catch (_) {} }
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`artifacts-session: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed', e && e.stack || e); process.exit(1); });
