'use strict';
// Large-evidence copy helpers (modules/_shared/evidence-copy.js).
// Synthetic files only. Sizes are kept small but span several 8 MB chunks so
// the streaming, progress and cancel paths are really exercised.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const EC = require('../evidence-copy.js');

let pass = 0, fail = 0;
function ok(c, m) { if (c) { pass++; } else { fail++; console.error('  FAIL: ' + m); } }
function eq(a, b, m) { ok(a === b, m + ' (got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b) + ')'); }
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-evcopy-'));
function mk(p, buf) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); return p; }

(async () => {
    // ── 1. streamCopy: multi-chunk, byte-identical, monotonic progress ──
    console.log('1. streamCopy');
    {
        const size = EC.CHUNK_BYTES * 3 + 12345;          // > 3 chunks
        const src = mk(path.join(TMP, 'src', 'big.bin'), crypto.randomBytes(size));
        const old = new Date('2024-03-04T05:06:07Z');
        fs.utimesSync(src, old, old);
        const dest = path.join(TMP, 'dest', 'deep', 'er', 'big.bin');
        const seen = [];
        const r = await EC.streamCopy(src, dest, { onProgress: (d, t) => seen.push([d, t]) });
        eq(r.bytes, size, 'every byte copied');
        eq(r.size, size, 'size reported');
        eq(sha(dest), sha(src), 'the copy is byte-identical');
        ok(!fs.existsSync(dest + EC.PART_SUFFIX), 'no partial left after success');
        ok(seen.length >= 3, 'progress reported per chunk (' + seen.length + ' events)');
        ok(seen.every((s, i) => i === 0 || s[0] >= seen[i - 1][0]), 'progress never goes backwards');
        eq(seen[seen.length - 1][0], size, 'progress ends at the full size');
        ok(seen.every(s => s[1] === size), 'progress carries the total');
        ok(Math.abs(fs.statSync(dest).mtimeMs - old.getTime()) < 2000, 'the modified time of the source is kept');

        // Overwrite an existing destination.
        const small = mk(path.join(TMP, 'src', 'small.txt'), Buffer.from('new contents'));
        mk(path.join(TMP, 'dest', 'small.txt'), Buffer.from('old contents that are longer'));
        await EC.streamCopy(small, path.join(TMP, 'dest', 'small.txt'));
        eq(fs.readFileSync(path.join(TMP, 'dest', 'small.txt'), 'utf8'), 'new contents', 'an existing file is replaced cleanly');

        // Empty file.
        const empty = mk(path.join(TMP, 'src', 'empty.dat'), Buffer.alloc(0));
        const er = await EC.streamCopy(empty, path.join(TMP, 'dest', 'empty.dat'));
        eq(er.bytes, 0, 'an empty file copies');
        ok(fs.existsSync(path.join(TMP, 'dest', 'empty.dat')), 'and exists at the destination');

        // Missing source.
        let e = null;
        try { await EC.streamCopy(path.join(TMP, 'nope.bin'), path.join(TMP, 'dest', 'nope.bin')); } catch (x) { e = x; }
        ok(e && e.code === 'ENOENT', 'a missing source is an error');
        ok(!fs.existsSync(path.join(TMP, 'dest', 'nope.bin')), 'and creates nothing');
    }

    // ── 2. Cancel: mid-copy abort leaves nothing behind ──
    console.log('2. cancel');
    {
        const size = EC.CHUNK_BYTES * 6;
        const src = mk(path.join(TMP, 'src', 'cancel.bin'), crypto.randomBytes(size));
        const dest = path.join(TMP, 'dest', 'cancel.bin');
        const ac = EC.beginJob('J1');
        let e = null;
        try {
            await EC.streamCopy(src, dest, {
                signal: ac.signal,
                onProgress: (d) => { if (d >= EC.CHUNK_BYTES) EC.cancelJob('J1'); }
            });
        } catch (x) { e = x; }
        EC.endJob('J1');
        ok(e && e.code === 'COPY_CANCELLED', 'a cancelled copy throws COPY_CANCELLED');
        ok(e && /^COPY_CANCELLED:/.test(e.message), 'with a recognisable message prefix');
        ok(!fs.existsSync(dest), 'no destination file after cancel');
        ok(!fs.existsSync(dest + EC.PART_SUFFIX), 'and no partial file');

        ok(EC.isCancelled('J1'), 'the job stays cancelled');
        let e2 = null;
        try { EC.beginJob('J1'); } catch (x) { e2 = x; }
        ok(e2 && e2.code === 'COPY_CANCELLED', 'the next file of a cancelled job is refused');
        EC.clearJob('J1');
        ok(!EC.isCancelled('J1'), 'clearJob forgets it');
        ok(EC.beginJob('J1') && true, 'and the id can be used again'); EC.endJob('J1');

        // Already-aborted signal: refused before anything is opened.
        const ac2 = new AbortController(); ac2.abort();
        let e3 = null;
        try { await EC.streamCopy(src, path.join(TMP, 'dest', 'pre.bin'), { signal: ac2.signal }); } catch (x) { e3 = x; }
        ok(e3 && e3.code === 'COPY_CANCELLED', 'an aborted signal refuses up front');
        ok(!fs.existsSync(path.join(TMP, 'dest', 'pre.bin')), 'and creates nothing');

        eq(EC.cancelJob(null), false, 'cancel without a job id is a no-op');
        ok(EC.beginJob(undefined) instanceof AbortController, 'a copy without a job id still gets a controller');
        ok(!EC.isCancelled(undefined), 'and is never "cancelled"');
        for (let i = 0; i < 260; i++) EC.cancelJob('bulk' + i);
        ok(!EC.isCancelled('bulk0') && EC.isCancelled('bulk259'), 'the cancelled-id list is bounded');
    }

    // ── 3. listFolder: shape, order, unreadable ──
    console.log('3. listFolder');
    {
        const root = path.join(TMP, 'Extraction');
        mk(path.join(root, 'report.html'), Buffer.from('rrrrr'));
        mk(path.join(root, 'files', 'Image', 'a.jpg'), Buffer.alloc(25));
        mk(path.join(root, 'files', 'Image', 'b.jpg'), Buffer.alloc(7));
        mk(path.join(root, 'files', 'Video', 'c.mp4'), Buffer.alloc(3));
        for (let i = 0; i < 70; i++) mk(path.join(root, 'many', 'f' + String(i).padStart(3, '0') + '.txt'), Buffer.from('x'));
        const ticks = [];
        const r = await EC.listFolder(root, { onProgress: (p, force) => ticks.push([p.files, p.bytes, force]), concurrency: 8 });
        eq(r.folderName, 'Extraction', 'folder name');
        eq(r.folderPath, root, 'folder path');
        eq(r.files.length, 74, 'every file, recursively');
        const a = r.files.find(f => f.name === 'a.jpg');
        eq(a && a.relativePath, 'files/Image/a.jpg', 'relative path uses /');
        eq(a && a.path, path.join(root, 'files', 'Image', 'a.jpg'), 'absolute path');
        eq(a && a.size, 25, 'size');
        eq(JSON.stringify(r.unreadable), '[]', 'nothing unreadable');
        const many = r.files.filter(f => f.relativePath.startsWith('many/')).map(f => f.name);
        eq(many.join(','), many.slice().sort().join(','), 'directory order kept despite parallel stat');
        ok(ticks.length > 0 && ticks[ticks.length - 1][2] === true, 'a final forced progress tick');
        eq(ticks[ticks.length - 1][0], 74, 'progress counts files');
        eq(ticks[ticks.length - 1][1], 5 + 25 + 7 + 3 + 70, 'progress counts bytes');

        const miss = await EC.listFolder(path.join(TMP, 'does-not-exist'));
        eq(miss.files.length, 0, 'a missing folder lists nothing');
        eq(miss.unreadable[0], '.', 'and reports itself unreadable');
    }

    // ── 4. Free space, space check, progress sender ──
    console.log('4. free space / ensureSpace / progressSender');
    {
        const free = await EC.freeBytes(TMP);
        ok(free === null || (typeof free === 'number' && free > 0), 'freeBytes is a positive number (or null when unknown)');
        const freeDeep = await EC.freeBytes(path.join(TMP, 'not', 'yet', 'made'));
        ok(freeDeep === null || freeDeep > 0, 'a folder that does not exist yet uses its nearest parent');
        if (free != null) {
            ok((await EC.ensureSpace(TMP, 1024)) > 0, 'a small copy fits');
            let e = null;
            try { await EC.ensureSpace(TMP, free * 4 + 1e15); } catch (x) { e = x; }
            ok(e && e.code === 'DISK_FULL', 'a copy larger than the drive is refused up front');
            ok(e && /Reference only — do not copy/.test(e.message), 'and points at Reference only');
        }
        eq(await EC.ensureSpace(TMP, 0), null, 'nothing to copy is never refused');

        const sent = [];
        const ev = { sender: { isDestroyed: () => false, send: (ch, p) => sent.push([ch, p]) } };
        const send = EC.progressSender(ev, 'chan', { jobId: 'x' }, 10000);
        send({ a: 1 }); send({ a: 2 }); send({ a: 3 }, true);
        eq(sent.length, 2, 'throttled, but forced events always go');
        eq(sent[0][0], 'chan', 'on the given channel');
        eq(sent[1][1].jobId + ':' + sent[1][1].a, 'x:3', 'with the base fields merged in');
        const gone = EC.progressSender({ sender: { isDestroyed: () => true, send: () => { throw new Error('dead'); } } }, 'c');
        gone({}, true);
        EC.progressSender(null, 'c')({}, true);
        ok(true, 'a closed or missing window is ignored');
    }

    // ── 5. The progress window in the case page (lifted, fake DOM) ──
    console.log('5. case page progress window');
    {
        const vm = require('vm');
        const html = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'case-detail-with-analytics.html'), 'utf8');
        const a = html.indexOf('const _evCopyUI = (() => {');
        const b = html.indexOf('window._evCopyUI = _evCopyUI;', a);
        ok(a > 0 && b > a, 'the progress helper is in the case page');
        ['uploadProgressTitle', 'uploadProgressDetail', 'uploadProgressFile', 'uploadCancelBtn'].forEach(id =>
            ok(html.includes('id="' + id + '"'), 'the progress window has #' + id));
        const els = {};
        const el = (id) => els[id] || (els[id] = {
            id, textContent: '', title: '', style: {}, disabled: false, onclick: null, _cls: new Set(id === 'uploadCancelBtn' ? ['hidden'] : []),
            get classList() { const s = this._cls; return { add: (c) => s.add(c), remove: (c) => s.delete(c), toggle: (c, on) => (on ? s.add(c) : s.delete(c)), contains: (c) => s.has(c) }; }
        });
        const calls = [];
        const ctx = {
            document: { getElementById: el },
            window: { electronAPI: { cancelEvidenceCopy: (id) => calls.push(['cancel', id]), clearEvidenceCopy: (id) => calls.push(['clear', id]) } },
            formatFileSize: (n) => (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB',
            Date, Math, String, Number, Object, isFinite, setTimeout, clearTimeout,
        };
        vm.createContext(ctx);
        vm.runInContext(html.slice(a, b) + '\nthis._ui = _evCopyUI;', ctx);
        const ui = ctx._ui;
        const id = ui.start({ title: 'Copying Evidence', status: 'Copying 1 file…' });
        ok(/^evc_/.test(id) && ui.jobId === id, 'start returns a job id');
        ok(el('uploadProgressModal')._cls.has('show'), 'the window opens');
        ok(!el('uploadCancelBtn')._cls.has('hidden'), 'with a Cancel button');
        const GB = 1024 * 1024 * 1024;
        ui.bytes(0, 200 * GB, { file: 'phone.zip' });
        eq(el('uploadProgressPercent').textContent, '0%', 'starts at 0%');
        eq(el('uploadProgressFile').textContent, 'phone.zip', 'shows the file being copied');
        // Pretend 2 seconds passed and 1 GB was copied.
        const realNow = Date.now; let fake = realNow() + 2000; ctx.Date.now = () => fake;
        try {
            ui.bytes(1 * GB, 200 * GB, {});
            eq(el('uploadProgressPercent').textContent, '0%', 'percent is floored (never 100% early)');
            ok(/1\.0 GB of 200\.0 GB/.test(el('uploadProgressDetail').textContent), 'bytes done of total');
            ok(/0\.5 GB\/s/.test(el('uploadProgressDetail').textContent), 'speed');
            ok(/about 7 min left/.test(el('uploadProgressDetail').textContent), 'time left (' + el('uploadProgressDetail').textContent + ')');
            fake += 1000;
            ui.bytes(100 * GB, 200 * GB, {});
            eq(el('uploadProgressBar').style.width, '50%', 'the bar follows bytes inside a single file');
        } finally { ctx.Date.now = realNow; }
        el('uploadCancelBtn').onclick();
        ok(calls.some(c => c[0] === 'cancel' && c[1] === id), 'Cancel asks the main process to stop this job');
        ok(el('uploadCancelBtn').disabled, 'and disables itself');
        ok(ui.wasCancelled(new Error('anything')), 'the job knows it was cancelled');
        eq(ui.end(), true, 'end reports the cancel');
        ok(!el('uploadProgressModal')._cls.has('show'), 'and closes the window');
        ok(calls.some(c => c[0] === 'clear' && c[1] === id), 'and clears the job in the main process');
        ok(ui.wasCancelled(new Error("Error invoking remote method 'copy-evidence-file': Error: COPY_CANCELLED: The copy was cancelled.")), 'a COPY_CANCELLED error is recognised');
        eq(ui.cleanError(new Error("Error invoking remote method 'copy-evidence-file': Error: DISK_FULL: The case drive ran out")), 'The case drive ran out', 'error prefixes are stripped for the toast');
        eq(ui.cleanError(new Error('TOO_LARGE_TO_ENCRYPT: "x" is 3 GB')), '"x" is 3 GB', 'TOO_LARGE_TO_ENCRYPT prefix stripped');
        ui.start({});
        eq(ui.end(), false, 'a finished copy is not reported as cancelled');
        // Folder scan before any copy: shown only after a short delay, closed when done.
        ui.scan({ phase: 'start' });
        ui.scan({ phase: 'done' });
        ok(!el('uploadProgressModal')._cls.has('show'), 'a quick folder read never flashes the window');
        ui.scan({ phase: 'start' });
        await new Promise(r => setTimeout(r, 500));
        ok(el('uploadProgressModal')._cls.has('show') && el('uploadProgressTitle').textContent === 'Reading Folder', 'a slow folder read shows "Reading Folder"');
        ui.scan({ phase: 'scan', files: 12345, bytes: 3 * GB });
        ok(/12,345 files found/.test(el('uploadStatusText').textContent), 'with a running file count');
        ok(el('uploadCancelBtn')._cls.has('hidden'), 'no Cancel while only reading');
        ui.scan({ phase: 'done' });
        ok(!el('uploadProgressModal')._cls.has('show'), 'and closes when the read is done');
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`evidence-copy: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('UNCAUGHT', e); process.exit(1); });
