/**
 * E01 IPC (main process) — Computer Parser.
 *
 * Channels (ipcMain.handle):
 *   e01-pick        { folder? }            file (or folder) picker → { ok, path }
 *   e01-locate      { path }               the .E01 for a chosen file/folder, by names only (see e01-locate.js) → { ok, result }
 *   e01-find        { paths }              .E01 files at / under Evidence-tab paths → { found:[{ path, from, exists }] }
 *   e01-inspect     { path }               signature, segments, header, stored hashes, DataPilot record
 *   e01-add         { caseNumber, path, label }   re-inspects in the worker, then records it
 *   e01-list        { caseNumber }
 *   e01-open        { caseNumber, imageId }       image + segment re-check + verifications
 *   e01-verify      { caseNumber, imageId }       → { jobId }; events 'e01-progress', 'e01-verify-done'
 *   e01-verify-cancel { jobId }
 *   e01-verifications { caseNumber, imageId }
 *   e01-remove      { caseNumber, imageId }       marks removed; the image files are not touched
 *   e01-set-enabled bool                   audit only (the setting lives in localStorage)
 *   e01-jobs                               running verifications (to re-attach a page)
 *   e01-env         { caseNumber? }        where it runs, free space, network attempts
 *   e01-index-start { caseNumber, imageId, rebuild }  → { jobId }; events 'e01-index-progress', 'e01-index-done'
 *   e01-hash-start  { caseNumber, imageId, rebuild }  → { jobId }; events 'e01-hash-progress', 'e01-hash-done'
 *   e01-job-cancel  { jobId }              stops an index, hash or export job
 *   e01-fs-summary  { caseNumber, imageId }       index state, volumes, totals, hash counts, running jobs
 *   e01-fs-tree     { caseNumber, imageId, parentId }
 *   e01-fs-list     { caseNumber, imageId, parentId, offset, limit, sort, desc, showDeleted, streams, hideNsrl (true) }
 *   e01-fs-file     { caseNumber, imageId, entryId }
 *   e01-fs-resolve  { caseNumber, imageId, keys: [{ vol, key }] } → [{ vol, key, id|null }]
 *   e01-fs-read     { caseNumber, imageId, entryId, offset, length (≤ 4 MiB) }
 *   e01-export      { caseNumber, imageId, entryId }  Export copy (logged) → case export folder; event 'e01-export-progress'
 *   e01-exports     { caseNumber, imageId }       export records
 *   e01-derive-start { caseNumber, imageId }      hash match results + NSRL known + media list → { jobId };
 *                                                 events 'e01-derive-progress', 'e01-derive-done' (also starts after a finished hash run)
 *   e01-media-list  { caseNumber, imageId, filter: all|hits|gps|deleted|caches, type, hideNsrl, offset, limit }
 *   e01-media-info  { caseNumber, imageId, entryId }   hash match results, NSRL, EXIF, other paths with the same hash
 *   e01-contents-summary { caseNumber, imageId }  "What's on this drive": kinds of files, counts, years, clues
 *   e01-contents-list { caseNumber, imageId, cat, only: all|present|deleted|trash|mismatch, sort, desc, offset, limit, q }
 *   e01-media-reveal { caseNumber, imageId, mode: one|all|blur-off|blur-on, entryIds, count }   audit only
 *   e01-match-decision { caseNumber, imageId, entryId, vol, path, decision, setIds, md5, sha1 }  audit; → { by, at }
 *   e01-hs-list                                  hash-set library (app data): sets, NSRL lookup, running import
 *   e01-hs-pick     { kind: vics|list|nsrl }     file picker
 *   e01-hs-import   { kind, path, name?, category?, expectHash? } → { jobId }; events 'e01-hs-progress', 'e01-hs-done'
 *   e01-hs-remove   { setId } | { nsrl: true }
 *   e01-artifacts-start   { caseNumber, imageId, reread }  Windows artifacts → { jobId }; events 'e01-artifacts-progress',
 *                         'e01-artifacts-done' (also starts after every finished file-list build)
 *   e01-artifacts-summary { caseNumber, imageId }        state, kinds (read / not_found / error / no_windows), counts, sources
 *   e01-artifacts-list    { caseNumber, imageId, kind, cat, q, sort: seq|title|time, desc, offset, limit }
 *   e01-artifacts-get     { caseNumber, imageId, rids }
 *   e01-artifacts-lookup  { caseNumber, value }          exact value in every image of the case
 *   e01-artifact-secret   { caseNumber, imageId, rid }   a hidden stored value (Wi-Fi key material, cookie value, form
 *                         entry), logged before it is read
 *
 * Image bytes are read only in the worker. Nothing here writes beside the image.
 */
'use strict';

const { locate, findE01s } = require('./e01-locate.js');

function registerE01Ipc(ipcMain, deps) {
    const d = deps || {};
    const host = d.host, store = d.store;
    const fs = d.fs, path = d.path;
    const dialog = d.dialog;
    const getWindow = d.getWindow || (() => null);
    const restoreFocus = d.restoreFocus || (() => {});
    const audit = d.audit || (() => {});
    const user = d.user || (() => 'unknown');
    const machine = d.machine || (() => null);
    const appVersion = d.appVersion || (() => null);
    const casesDir = d.casesDir || (() => null);
    const hashsetsDir = d.hashsetsDir || (() => null);
    const newJobId = d.newJobId || (() => 'job_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    const jobs = new Map();      // jobId -> { jobId, caseNumber, imageId, done, total, startedAt }
    const artEnds = new Map();   // artifacts jobId -> promise that settles when the job has ended

    const fail = (e) => ({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' });
    function emit(channel, payload) {
        try { const w = getWindow(); if (w && !w.isDestroyed() && w.webContents) w.webContents.send(channel, payload); } catch (_) {}
    }
    const meta = () => ({ by: user(), machine: machine(), appVersion: appVersion() });

    ipcMain.handle('e01-pick', async (event, args) => {
        try {
            const folder = !!(args && args.folder);
            const res = await dialog.showOpenDialog(getWindow() || undefined, folder ? {
                title: 'Choose the folder that holds the E01 (for example a DataPilot extraction)',
                properties: ['openDirectory'],
            } : {
                title: 'Add a disk image (E01)',
                properties: ['openFile'],
                filters: [{ name: 'E01 disk image (first segment)', extensions: ['E01', 'e01'] }, { name: 'All files', extensions: ['*'] }],
            });
            restoreFocus();
            if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, code: 'CANCELLED' };
            return { ok: true, path: res.filePaths[0] };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-locate', async (event, args) => {
        try {
            const p = args && args.path;
            if (!p || typeof p !== 'string') return { ok: false, code: 'BAD_PATH', error: 'No file given.' };
            return { ok: true, result: locate(p, fs) };
        } catch (e) { return fail(e); }
    });

    /**
     * Where E01 images sit among paths recorded on the case's Evidence tab:
     * a path ending in .E01 is checked as is; a folder (e.g. a DataPilot
     * extraction) is searched a few levels down (FileSystem\<id>\*.E01).
     * Names only — nothing is opened or written.
     */
    ipcMain.handle('e01-find', async (event, args) => {
        try {
            const inPaths = Array.isArray(args && args.paths) ? args.paths.filter(p => typeof p === 'string' && p).slice(0, 40) : [];
            const out = [];
            const seen = new Set();
            const push = (p, from, exists) => {
                const k = path.resolve(p).toLowerCase();
                if (seen.has(k)) return;
                seen.add(k);
                out.push({ path: path.resolve(p), from, exists });
            };
            for (const p of inPaths) {
                if (/\.e01$/i.test(p)) { let ex = false; try { ex = fs.statSync(p).isFile(); } catch (_) {} push(p, p, ex); continue; }
                let st = null;
                try { st = fs.statSync(p); } catch (_) { st = null; }
                if (!st || !st.isDirectory()) continue;
                for (const full of findE01s(p, fs)) { if (out.length >= 50) break; push(full, p, true); }
            }
            return { ok: true, found: out };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-inspect', async (event, args) => {
        try {
            const p = args && args.path;
            if (!p || typeof p !== 'string') return { ok: false, code: 'BAD_PATH', error: 'No file given.' };
            const r = await host.inspect(path.resolve(p));
            return { ok: true, result: r, net: host.netAttempts };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-add', async (event, args) => {
        try {
            const a = args || {};
            if (!store.safeCase(a.caseNumber)) return { ok: false, code: 'BAD_CASE', error: 'Open a case first.' };
            const r = await host.inspect(path.resolve(String(a.path || '')));
            if (!r.image) return Object.assign({ ok: false, result: r }, r.error ? { code: r.error.code, error: r.error.message } : { code: 'NOT_EWF', error: 'This file is not an E01 image.' });
            const doc = store.addImage(a.caseNumber, r.image, Object.assign(meta(), { label: a.label, dataPilot: r.dataPilot }));
            audit('E01_IMAGE_ADDED', {
                caseNumber: a.caseNumber, imageId: doc.id, firstSegment: path.basename(doc.firstSegmentPath),
                segments: doc.segments.length, mediaSizeBytes: doc.mediaSizeBytes,
                storedHashes: Object.keys(doc.storedHashes || {}).filter(k => doc.storedHashes[k]),
                dataPilot: !!doc.dataPilot,
            });
            return { ok: true, image: doc };
        } catch (e) { return Object.assign(fail(e), e.imageId ? { imageId: e.imageId } : {}); }
    });

    ipcMain.handle('e01-list', async (event, args) => {
        try { return { ok: true, images: store.listImages(args && args.caseNumber) }; }
        catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-open', async (event, args) => {
        try {
            const a = args || {};
            const image = store.getImage(a.caseNumber, a.imageId);
            const check = store.recheck(image);
            const verifs = store.verifications(a.caseNumber, a.imageId);
            audit('E01_IMAGE_OPENED', { caseNumber: a.caseNumber, imageId: image.id, segmentsUnchanged: check.ok });
            if (!check.ok) {
                audit('E01_IMAGE_CHANGED', { caseNumber: a.caseNumber, imageId: image.id,
                    changes: check.changes.map(c => ({ kind: c.kind, segment: c.segment, was: c.was, now: c.now })) });
            }
            return { ok: true, image, check, verifications: verifs };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-verifications', async (event, args) => {
        try { return { ok: true, verifications: store.verifications(args && args.caseNumber, args && args.imageId) }; }
        catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-verify', async (event, args) => {
        try {
            const a = args || {};
            const image = store.getImage(a.caseNumber, a.imageId);
            if (image.removedAt) return { ok: false, code: 'REMOVED', error: 'This image was removed from the case.' };
            for (const j of jobs.values()) {
                if (j.kind === 'verify' && j.caseNumber === a.caseNumber && j.imageId === a.imageId) return { ok: false, code: 'BUSY', error: 'Verification is already running for this image.', jobId: j.jobId };
            }
            const jobId = newJobId();
            const job = { jobId, kind: 'verify', caseNumber: a.caseNumber, imageId: image.id, done: 0, total: image.mediaSizeBytes || 0, startedAt: new Date().toISOString() };
            jobs.set(jobId, job);
            audit('E01_VERIFY_STARTED', { caseNumber: a.caseNumber, imageId: image.id, jobId });
            const m = meta();
            host.verify(image.firstSegmentPath, jobId, (pr) => {
                job.done = pr.done; job.total = pr.total;
                emit('e01-progress', { jobId, caseNumber: a.caseNumber, imageId: image.id, done: pr.done, total: pr.total });
            }).then((res) => res, (e) => ({
                // the worker stopped or could not open the image: nothing was verified
                result: e && e.code === 'WORKER_EXIT' || e && e.code === 'STOPPED' ? 'not_completed' : 'failed',
                text: e && (e.code === 'WORKER_EXIT' || e.code === 'STOPPED')
                    ? 'Not completed. The E01 reader stopped before all media was read. This is not a verification result. Run verification again to start over.'
                    : 'Failed. VIPER could not finish reading the media: ' + String((e && e.message) || e),
                computed: {}, stored: Object.assign({}, image.storedHashes || {}), mismatched: [], chunkErrors: [],
                bytesRead: job.done, mediaSize: job.total, startedAt: job.startedAt, endedAt: new Date().toISOString(),
                errorCode: (e && e.code) || 'ERROR',
            })).then((res) => {
                let rec = null, error = null;
                try { rec = store.addVerification(a.caseNumber, image.id, res, Object.assign({ jobId }, m)); }
                catch (e) { error = String((e && e.message) || e); }
                jobs.delete(jobId);
                audit('E01_VERIFY_RESULT', {
                    caseNumber: a.caseNumber, imageId: image.id, jobId, verificationId: rec ? rec.id : null,
                    result: res.result, mismatched: res.mismatched || [], bytesRead: res.bytesRead, mediaSize: res.mediaSize,
                    chunkErrors: (res.chunkErrors || []).length, recordSaved: !!rec,
                });
                emit('e01-verify-done', { jobId, caseNumber: a.caseNumber, imageId: image.id, record: rec || res, saved: !!rec, error });
            });
            return { ok: true, jobId };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-verify-cancel', async (event, args) => {
        try {
            const jobId = args && args.jobId;
            if (!jobs.has(jobId)) return { ok: false, code: 'NO_JOB', error: 'That verification is not running.' };
            const r = await host.cancel(jobId);
            return { ok: true, cancelled: !!(r && r.cancelled) };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-remove', async (event, args) => {
        try {
            const a = args || {};
            for (const j of jobs.values()) if (j.caseNumber === a.caseNumber && j.imageId === a.imageId) return { ok: false, code: 'BUSY', error: j.kind === 'verify' ? 'Stop verification first.' : 'Stop the running job for this image first.' };
            const doc = store.removeImage(a.caseNumber, a.imageId, user());
            try { await host.closeIndex(store.indexPath(a.caseNumber, doc.id)); } catch (_) {}
            audit('E01_IMAGE_REMOVED', { caseNumber: a.caseNumber, imageId: doc.id });
            return { ok: true, image: doc };
        } catch (e) { return fail(e); }
    });

    // ── file-system index ──────────────────────────────────────────────
    const stopCodes = new Set(['WORKER_EXIT', 'STOPPED']);
    function liveImage(a) {
        const image = store.getImage(a.caseNumber, a.imageId);
        if (image.removedAt) throw Object.assign(new Error('This image was removed from the case.'), { code: 'REMOVED' });
        return image;
    }
    const jobFor = (caseNumber, imageId, kinds) => [...jobs.values()].find(j => j.caseNumber === caseNumber && j.imageId === imageId && kinds.includes(j.kind));
    function indexed(a) {
        const image = liveImage(a);
        const dbPath = store.indexPath(a.caseNumber, image.id);
        if (!fs.existsSync(dbPath)) throw Object.assign(new Error('The file list has not been built for this image yet.'), { code: 'NOT_INDEXED' });
        return { image, dbPath };
    }
    const endResult = (e) => (e && e.code === 'CANCELLED' ? 'stopped' : e && stopCodes.has(e.code) ? 'not_completed' : 'failed');

    ipcMain.handle('e01-index-start', async (event, args) => {
        try {
            const a = args || {};
            const image = liveImage(a);
            // A rebuild wipes the artifacts anyway: a read still running is stopped first.
            const art = jobFor(a.caseNumber, image.id, ['artifacts']);
            if (art) { try { await host.cancel(art.jobId); } catch (_) {} await (artEnds.get(art.jobId) || Promise.resolve()); }
            const busy = jobFor(a.caseNumber, image.id, ['index', 'hash', 'derive', 'artifacts']);
            if (busy) return { ok: false, code: 'BUSY', jobId: busy.jobId, error: busy.kind === 'index' ? 'The file list is already being built for this image.' : busy.kind === 'artifacts' ? 'Windows artifacts are being read for this image. Try again when that ends.' : busy.kind === 'derive' ? 'The hash set comparison is running for this image. Stop that first.' : 'Files are being hashed for this image. Stop that first.' };
            const dbPath = store.indexPath(a.caseNumber, image.id);
            fs.mkdirSync(path.dirname(dbPath), { recursive: true });
            const jobId = newJobId();
            const ids = { jobId, caseNumber: a.caseNumber, imageId: image.id };
            const job = Object.assign({ kind: 'index', progress: null, volumesReady: [], startedAt: new Date().toISOString() }, ids);
            jobs.set(jobId, job);
            audit('E01_INDEX_STARTED', Object.assign({ rebuild: !!a.rebuild }, ids));
            host.index(image.firstSegmentPath, dbPath, jobId, { rebuild: !!a.rebuild }, (p) => {
                if (p && p.phase === 'volume-ready') job.volumesReady.push(p.vol); else job.progress = p;
                emit('e01-index-progress', Object.assign({}, ids, p));
            }).then((r) => ({ result: r.already ? 'already_built' : 'ready', summary: r.summary }),
                (e) => ({ result: endResult(e), error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' }))
            .then((out) => {
                jobs.delete(jobId);
                const s = out.summary;
                audit('E01_INDEX_RESULT', Object.assign({}, ids, {
                    result: out.result, errorCode: out.code || null, totals: s ? s.totals : null,
                    volumes: s ? s.volumes.map(v => ({ vol: v.vol, fileSystem: v.fileSystem, state: v.state })) : null,
                }));
                emit('e01-index-done', Object.assign({}, ids, out));
                // Windows artifacts are read right after the file list (a rebuild wiped the earlier ones).
                if (out.result === 'ready' || out.result === 'already_built') {
                    try { startArtifacts(a.caseNumber, image, dbPath, 'after-index', false); } catch (_) {}
                }
            });
            return { ok: true, jobId };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-hash-start', async (event, args) => {
        try {
            const a = args || {};
            const { image, dbPath } = indexed(a);
            const busy = jobFor(a.caseNumber, image.id, ['index', 'hash', 'derive']);
            if (busy) return { ok: false, code: 'BUSY', jobId: busy.jobId, error: busy.kind === 'hash' ? 'Files are already being hashed for this image.' : busy.kind === 'derive' ? 'The hash set comparison is running for this image. Hash files when it ends.' : 'The file list is still being built. Hash files when it is finished.' };
            const s = await host.fsOp('fs-summary', image.firstSegmentPath, dbPath, {});
            if (!s || s.meta.state !== 'ready') return { ok: false, code: 'NOT_INDEXED', error: 'The file list is not complete. Build it first.' };
            const jobId = newJobId();
            const ids = { jobId, caseNumber: a.caseNumber, imageId: image.id };
            const job = Object.assign({ kind: 'hash', progress: null, startedAt: new Date().toISOString() }, ids);
            jobs.set(jobId, job);
            audit('E01_HASH_STARTED', Object.assign({ rebuild: !!a.rebuild }, ids));
            host.hash(image.firstSegmentPath, dbPath, jobId, { rebuild: !!a.rebuild }, (p) => {
                job.progress = p;
                emit('e01-hash-progress', Object.assign({}, ids, p));
            }).then((r) => Object.assign({ result: 'done' }, r),
                (e) => Object.assign({ result: endResult(e), error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' }, (e && e.hashed) || {}))
            .then((out) => {
                jobs.delete(jobId);
                audit('E01_HASH_RESULT', Object.assign({}, ids, {
                    result: out.result, errorCode: out.code || null, files: out.files || 0, bytes: out.bytes || 0,
                    filesTotal: out.filesTotal == null ? null : out.filesTotal, counts: out.counts || null,
                    extensionMismatches: out.mismatches || 0,
                }));
                emit('e01-hash-done', Object.assign({}, ids, out));
                // Hash match results + media list follow a finished hash run.
                if (out.result === 'done') { try { startDerive(a.caseNumber, image, dbPath, 'after-hash'); } catch (_) {} }
            });
            return { ok: true, jobId };
        } catch (e) { return fail(e); }
    });

    // ── derived layer: hash match results, NSRL known, media list ─────
    /** Start the comparison + media list for one image. Throws BUSY when another job runs on it. */
    function startDerive(caseNumber, image, dbPath, why) {
        const busy = jobFor(caseNumber, image.id, ['index', 'hash', 'derive']);
        if (busy) throw Object.assign(new Error(busy.kind === 'derive' ? 'The comparison is already running for this image.' : 'Another job is running for this image. Compare when it ends.'), { code: 'BUSY', jobId: busy.jobId });
        if (hsJob()) throw Object.assign(new Error('A hash-set import is running. Compare when it ends.'), { code: 'BUSY' });
        const jobId = newJobId();
        const ids = { jobId, caseNumber, imageId: image.id };
        const job = Object.assign({ kind: 'derive', progress: null, startedAt: new Date().toISOString() }, ids);
        jobs.set(jobId, job);
        host.derive(image.firstSegmentPath, dbPath, hashsetsDir(), jobId, (p) => {
            job.progress = p;
            emit('e01-derive-progress', Object.assign({}, ids, p));
        }).then((r) => Object.assign({ result: 'done' }, r),
            (e) => ({ result: endResult(e), error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' }))
        .then((out) => {
            jobs.delete(jobId);
            audit('E01_COMPARE_RESULT', Object.assign({}, ids, {
                trigger: why || 'user', result: out.result, errorCode: out.code || null,
                compared: out.compared || 0, sets: out.sets || 0, nsrlPresent: !!out.nsrlPresent,
                hitFiles: out.hitFiles || 0, nsrlFiles: out.nsrlFiles || 0, pictures: out.pictures || 0, videos: out.videos || 0,
            }));
            emit('e01-derive-done', Object.assign({}, ids, out));
        });
        return jobId;
    }

    ipcMain.handle('e01-derive-start', async (event, args) => {
        try {
            const a = args || {};
            const { image, dbPath } = indexed(a);
            const jobId = startDerive(a.caseNumber, image, dbPath, 'user');
            return { ok: true, jobId };
        } catch (e) { return Object.assign(fail(e), e && e.jobId ? { jobId: e.jobId } : {}); }
    });

    // ── Windows artifacts (registry and related files) ────────────────
    /** Start reading the artifacts of one image. Throws BUSY when its file list is being built or they are being read. */
    function startArtifacts(caseNumber, image, dbPath, why, reread) {
        const busy = jobFor(caseNumber, image.id, ['index', 'artifacts']);
        if (busy) throw Object.assign(new Error(busy.kind === 'artifacts' ? 'Windows artifacts are already being read for this image.' : 'The file list is being built. Artifacts are read when it is finished.'), { code: 'BUSY', jobId: busy.jobId });
        const jobId = newJobId();
        const ids = { jobId, caseNumber, imageId: image.id };
        const job = Object.assign({ kind: 'artifacts', progress: null, startedAt: new Date().toISOString() }, ids);
        jobs.set(jobId, job);
        const imageName = image.label || path.basename(String(image.firstSegmentPath || ''));
        const ended = host.artifacts(image.firstSegmentPath, dbPath, jobId, { reread: !!reread, imageId: image.id, imageName }, (p) => {
            job.progress = p;
            emit('e01-artifacts-progress', Object.assign({}, ids, p));
        }).then((r) => ({ result: r.already ? 'already_read' : 'done', summary: r.summary, scratch: r.scratch || null }),
            (e) => ({ result: endResult(e), error: String((e && e.message) || e), code: (e && e.code) || 'ERROR', scratch: (e && e.scratch) || null }))
        .then((out) => {
            jobs.delete(jobId);
            artEnds.delete(jobId);
            const scratch = out.scratch;
            delete out.scratch;
            if (out.result !== 'already_read') {
                const s = out.summary;
                const kinds = {};
                if (s) for (const k of Object.keys(s.kinds || {})) kinds[k] = { state: s.kinds[k].state, count: s.kinds[k].count };
                // Database copies made in the image's scratch folder: scratch path, image entry id, SHA-256, size, deleted
                // (no file names from the image: the copies have neutral names).
                const copies = scratch && Array.isArray(scratch.copies) ? scratch.copies.map((c) => ({ path: c.path, part: c.part, entryId: c.entryId, sha256: c.sha256, size: c.size, deleted: !!c.deleted })) : [];
                audit('E01_ARTIFACTS_RESULT', Object.assign({}, ids, {
                    trigger: why || 'user', result: out.result, errorCode: out.code || null, kinds,
                    windowsVolumes: s ? (s.windows || []).map((w) => w.vol) : null,
                    scratchCopies: copies, scratchCopiesMore: (scratch && scratch.more) || 0, scratchLeftoverRemoved: (scratch && scratch.leftoverRemoved) || 0,
                }));
            }
            emit('e01-artifacts-done', Object.assign({}, ids, out));
        });
        artEnds.set(jobId, ended);
        return jobId;
    }

    ipcMain.handle('e01-artifacts-start', async (event, args) => {
        try {
            const a = args || {};
            const { image, dbPath } = indexed(a);
            const jobId = startArtifacts(a.caseNumber, image, dbPath, a.reread ? 'reread' : 'user', !!a.reread);
            return { ok: true, jobId };
        } catch (e) { return Object.assign(fail(e), e && e.jobId ? { jobId: e.jobId } : {}); }
    });

    ipcMain.handle('e01-artifacts-summary', async (event, args) => {
        try {
            const a = args || {};
            const image = liveImage(a);
            const dbPath = store.indexPath(a.caseNumber, image.id);
            const j = jobFor(a.caseNumber, image.id, ['artifacts']);
            const job = j ? Object.assign({}, j) : null;
            if (!fs.existsSync(dbPath)) return { ok: true, result: null, job };
            return { ok: true, result: await host.fsOp('artifacts-summary', image.firstSegmentPath, dbPath, {}), job };
        } catch (e) { return fail(e); }
    });

    // Any record kind name (the query is parameterised; an unknown kind lists nothing). A fixed list here fell
    // behind artifacts.js KINDS once, which left the newer kinds unlisted in the app.
    const ART_KIND_RE = /^[a-z][a-z_]{0,39}$/;
    const ART_SORTS = ['seq', 'title', 'time'];
    fsHandler('e01-artifacts-list', 'artifacts-list', (a) => ({ opts: {
        kind: typeof a.kind === 'string' && ART_KIND_RE.test(a.kind) ? a.kind : 'none', cat: typeof a.cat === 'string' ? a.cat.slice(0, 40) : 'all',
        q: typeof a.q === 'string' ? a.q.slice(0, 200) : '', sort: ART_SORTS.includes(a.sort) ? a.sort : 'seq', desc: !!a.desc,
        offset: a.offset | 0, limit: a.limit | 0 } }));
    fsHandler('e01-artifacts-get', 'artifacts-get', (a) => ({ rids: Array.isArray(a.rids) ? a.rids.filter((r) => typeof r === 'string').slice(0, 500) : [] }));

    /**
     * Case-wide lookup: the same value (exact; letter case and spaces at the ends ignored) in the
     * Windows artifacts of every image in this case. → { results: [{ imageId, label, rows }], skipped }
     */
    ipcMain.handle('e01-artifacts-lookup', async (event, args) => {
        try {
            const a = args || {};
            if (!store.safeCase(a.caseNumber)) return { ok: false, code: 'BAD_CASE', error: 'Open a case first.' };
            const value = typeof a.value === 'string' ? a.value.trim().slice(0, 500) : '';
            if (!value) return { ok: false, code: 'NO_VALUE', error: 'No value given.' };
            const results = [], skipped = [];
            for (const image of store.listImages(a.caseNumber) || []) {
                if (!image || image.removedAt) continue;
                const dbPath = store.indexPath(a.caseNumber, image.id);
                if (!fs.existsSync(dbPath)) { skipped.push({ imageId: image.id, label: image.label || null, reason: 'no_index' }); continue; }
                try {
                    const rows = await host.fsOp('artifacts-lookup', image.firstSegmentPath, dbPath, { value });
                    if (rows && rows.length) results.push({ imageId: image.id, label: image.label || path.basename(String(image.firstSegmentPath || '')), rows });
                } catch (e) { skipped.push({ imageId: image.id, label: image.label || null, reason: (e && e.code) || 'ERROR' }); }
            }
            return { ok: true, value, results, skipped };
        } catch (e) { return fail(e); }
    });

    /**
     * Logged click-to-reveal of a hidden stored value: Wi-Fi key material, a browser cookie value or a form
     * entry (as stored; never decrypted). The reveal is written to the audit log (ids and kind only) before
     * the value is read. A record that does not exist is refused without a log line.
     */
    ipcMain.handle('e01-artifact-secret', async (event, args) => {
        try {
            const a = args || {};
            const { image, dbPath } = indexed(a);
            const rid = typeof a.rid === 'string' && /^[0-9a-f]{8,64}$/i.test(a.rid) ? a.rid.toLowerCase() : null;
            if (!rid) return { ok: false, code: 'BAD_ID', error: 'Unknown record.' };
            const recs = await host.fsOp('artifacts-get', image.firstSegmentPath, dbPath, { rids: [rid] });
            const rec = Array.isArray(recs) && recs[0];
            if (!rec || !rec.hasSecret) return { ok: false, code: 'NO_SECRET', error: 'No hidden value is stored for this record.' };
            const kind = typeof rec.kind === 'string' ? rec.kind.slice(0, 40) : 'unknown';
            if (kind === 'wifi_network') audit('E01_WIFI_KEY_REVEALED', { caseNumber: a.caseNumber, imageId: image.id, recordId: rid });
            else audit('E01_ARTIFACT_VALUE_REVEALED', { caseNumber: a.caseNumber, imageId: image.id, recordId: rid, kind });
            const r = await host.fsOp('artifact-secret', image.firstSegmentPath, dbPath, { rid });
            return { ok: true, rid: r.rid, text: r.text, kind, by: user(), at: new Date().toISOString() };
        } catch (e) { return fail(e); }
    });

    // ── hash-set library (one per computer, app data) ─────────────────
    const hsJob = () => [...jobs.values()].find(j => j.kind === 'hs-import');
    const HS_FILTERS = {
        vics: { title: 'Import a VICS hash set (JSON)', filters: [{ name: 'VICS JSON', extensions: ['json'] }, { name: 'All files', extensions: ['*'] }] },
        list: { title: 'Import a hash list (MD5 / SHA-1, one per line)', filters: [{ name: 'Hash lists', extensions: ['txt', 'csv', 'md5', 'sha1', 'hash', 'lst'] }, { name: 'All files', extensions: ['*'] }] },
        nsrl: { title: 'Import an NSRL RDSv3 file', filters: [{ name: 'NSRL RDSv3 (SQLite)', extensions: ['db', 'sqlite', 'sqlite3'] }, { name: 'All files', extensions: ['*'] }] },
    };
    ipcMain.handle('e01-hs-list', async () => {
        try {
            const r = await host.hsList(hashsetsDir());
            const j = hsJob();
            return { ok: true, sets: r.sets, nsrl: r.nsrl, stamp: r.stamp, job: j ? Object.assign({}, j) : null };
        } catch (e) { return fail(e); }
    });
    ipcMain.handle('e01-hs-pick', async (event, args) => {
        try {
            const f = HS_FILTERS[args && args.kind];
            if (!f) return { ok: false, code: 'BAD_KIND', error: 'Unknown hash-set type.' };
            const res = await dialog.showOpenDialog(getWindow() || undefined, { title: f.title, properties: ['openFile'], filters: f.filters });
            restoreFocus();
            if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, code: 'CANCELLED' };
            const p = res.filePaths[0];
            let size = null;
            try { size = fs.statSync(p).size; } catch (_) {}
            return { ok: true, path: p, name: path.basename(p), size };
        } catch (e) { return fail(e); }
    });
    ipcMain.handle('e01-hs-import', async (event, args) => {
        try {
            const a = args || {};
            if (!HS_FILTERS[a.kind]) return { ok: false, code: 'BAD_KIND', error: 'Unknown hash-set type.' };
            if (!a.path || typeof a.path !== 'string') return { ok: false, code: 'NO_FILE', error: 'Choose a file first.' };
            const busy = hsJob() || [...jobs.values()].find(j => j.kind === 'derive');
            if (busy) return { ok: false, code: 'BUSY', jobId: busy.jobId, error: busy.kind === 'derive' ? 'A comparison is running. Import when it ends.' : 'Another hash-set import is running.' };
            const jobId = newJobId();
            const ids = { jobId, kind: 'hs-import', setKind: a.kind, caseNumber: null, imageId: null };
            const job = Object.assign({ progress: null, sourceName: path.basename(a.path), startedAt: new Date().toISOString() }, ids);
            jobs.set(jobId, job);
            const payload = {
                kind: a.kind, file: path.resolve(a.path), by: user(),
                name: typeof a.name === 'string' ? a.name.slice(0, 200) : undefined,
                category: typeof a.category === 'string' ? a.category.slice(0, 200) : undefined,
                expectHash: typeof a.expectHash === 'string' && a.expectHash.trim() ? a.expectHash.trim() : undefined,
            };
            host.hsImport(hashsetsDir(), payload, jobId, (p) => {
                job.progress = p;
                emit('e01-hs-progress', Object.assign({}, ids, p));
            }).then((r) => ({ result: 'imported', record: r }),
                (e) => ({ result: endResult(e), error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' }))
            .then((out) => {
                jobs.delete(jobId);
                const r = out.record || {};
                audit('E01_HASHSET_IMPORT_RESULT', {
                    jobId, setKind: a.kind, result: out.result, errorCode: out.code || null,
                    setId: r.id || null, name: a.kind === 'nsrl' ? 'NSRL' : (r.name || payload.name || null),
                    count: a.kind === 'nsrl' ? { rows: r.rows || 0, md5Added: r.addedMd5 || 0, sha1Added: r.addedSha1 || 0 } : (r.count || 0),
                    sourceName: path.basename(a.path), sourceSha256: r.sourceSha256 || r.sha256 || null,
                    version: r.version || null,
                    publishedHashChecked: a.kind === 'nsrl' ? (r.checkedAgainst || null) : null,
                });
                emit('e01-hs-done', Object.assign({}, ids, out));
            });
            return { ok: true, jobId };
        } catch (e) { return fail(e); }
    });
    ipcMain.handle('e01-hs-remove', async (event, args) => {
        try {
            const a = args || {};
            if (hsJob()) return { ok: false, code: 'BUSY', error: 'A hash-set import is running.' };
            const r = await host.hsRemove(hashsetsDir(), a.nsrl ? { nsrl: true } : { setId: Number(a.setId) });
            if (a.nsrl) audit('E01_HASHSET_REMOVED', { setKind: 'nsrl', name: 'NSRL', sources: (r.nsrl && r.nsrl.sources || []).map(s => s.name) });
            else audit('E01_HASHSET_REMOVED', { setKind: r.set.kind, setId: r.set.id, name: r.set.name, count: r.set.count, sourceSha256: r.set.sourceSha256 });
            return { ok: true, removed: r };
        } catch (e) { return fail(e); }
    });

    /** Stop a running index, hash or export job (verification has e01-verify-cancel). */
    ipcMain.handle('e01-job-cancel', async (event, args) => {
        try {
            const jobId = args && args.jobId;
            if (!jobs.has(jobId)) return { ok: false, code: 'NO_JOB', error: 'That job is not running.' };
            const r = await host.cancel(jobId);
            return { ok: true, cancelled: !!(r && r.cancelled) };
        } catch (e) { return fail(e); }
    });

    /**
     * Index state for the Overview / File system pages. indexStatus:
     * none | building | ready | outdated (made by another index version) | stopped | failed |
     * not_completed (worker stopped mid-build).
     */
    ipcMain.handle('e01-fs-summary', async (event, args) => {
        try {
            const a = args || {};
            const image = liveImage(a);
            const dbPath = store.indexPath(a.caseNumber, image.id);
            const running = [...jobs.values()].filter(j => j.caseNumber === a.caseNumber && j.imageId === image.id).map(j => Object.assign({}, j));
            const building = running.some(j => j.kind === 'index');
            if (!fs.existsSync(dbPath)) return { ok: true, exists: false, indexStatus: building ? 'building' : 'none', summary: null, jobs: running };
            const summary = await host.fsOp('fs-summary', image.firstSegmentPath, dbPath, { libDir: hashsetsDir() });
            const st = summary && summary.meta.state;
            const indexStatus = building ? 'building' : st === 'ready' ? (summary.upToDate === false ? 'outdated' : 'ready')
                : st === 'stopped' ? 'stopped' : st === 'failed' ? 'failed' : st ? 'not_completed' : 'none';
            return { ok: true, exists: true, indexStatus, summary, jobs: running };
        } catch (e) { return fail(e); }
    });

    function fsHandler(channel, op, payload) {
        ipcMain.handle(channel, async (event, args) => {
            try {
                const a = args || {};
                const { image, dbPath } = indexed(a);
                const r = await host.fsOp(op, image.firstSegmentPath, dbPath, payload(a));
                return { ok: true, result: r };
            } catch (e) { return fail(e); }
        });
    }
    const num = (v) => (v == null || v === '' ? null : Number(v));
    fsHandler('e01-fs-tree', 'fs-tree', (a) => ({ parentId: num(a.parentId) }));
    fsHandler('e01-fs-list', 'fs-list', (a) => ({ parentId: num(a.parentId), opts: {
        offset: a.offset | 0, limit: a.limit | 0, sort: typeof a.sort === 'string' ? a.sort : 'name', desc: !!a.desc,
        showDeleted: a.showDeleted !== false, streams: !!a.streams, hideNsrl: a.hideNsrl !== false } }));
    fsHandler('e01-fs-file', 'fs-file', (a) => ({ entryId: num(a.entryId) }));
    // Investigator marks on files keep vol + key; this maps them to the ids of the current file list.
    fsHandler('e01-fs-resolve', 'fs-resolve', (a) => ({ keys: (Array.isArray(a.keys) ? a.keys : []).slice(0, 5000)
        .filter(k => k && Number.isInteger(Number(k.vol)) && typeof k.key === 'string' && k.key.length > 0 && k.key.length <= 200)
        .map(k => ({ vol: Number(k.vol), key: k.key })) }));
    fsHandler('e01-fs-read', 'fs-read', (a) => ({ entryId: num(a.entryId), offset: Math.max(0, Number(a.offset) || 0), length: Math.max(0, Number(a.length) || 0) }));
    const FILTERS = ['all', 'hits', 'gps', 'deleted', 'caches'];
    fsHandler('e01-media-list', 'media-list', (a) => ({ opts: {
        filter: FILTERS.includes(a.filter) ? a.filter : 'all', type: a.type === 'picture' || a.type === 'video' ? a.type : null,
        hideNsrl: a.hideNsrl !== false, offset: a.offset | 0, limit: a.limit | 0 } }));
    fsHandler('e01-media-info', 'media-info', (a) => ({ entryId: num(a.entryId) }));
    // "What's on this drive": kinds of files, counts, clues (contents.js); list per kind.
    const CONTENT_ONLY = ['all', 'present', 'deleted', 'trash', 'mismatch', 'noise', 'del-fits', 'del-nofit'];
    const CONTENT_SORTS = ['path', 'name', 'size', 'modified', 'created'];
    fsHandler('e01-contents-summary', 'contents-summary', () => ({}));
    fsHandler('e01-contents-list', 'contents-list', (a) => ({ opts: {
        cat: typeof a.cat === 'string' ? a.cat.slice(0, 40) : 'all', only: CONTENT_ONLY.includes(a.only) ? a.only : 'all',
        sort: CONTENT_SORTS.includes(a.sort) ? a.sort : 'path', desc: !!a.desc, offset: a.offset | 0, limit: a.limit | 0,
        year: Number.isInteger(Number(a.year)) && Number(a.year) > 0 ? Number(a.year) : null,
        q: typeof a.q === 'string' ? a.q.slice(0, 200) : '' } }));
    // In-app viewer: one PDF page drawn in the worker (bytes held in memory; nothing written).
    fsHandler('e01-pdf-page', 'pdf-page', (a) => ({ entryId: num(a.entryId), page: Math.max(0, Number(a.page) | 0), scale: Math.min(3, Math.max(0.25, Number(a.scale) || 1.5)) }));

    /**
     * A file was opened in the in-app viewer. Logged only (ids and kind;
     * never names or content). Pictures and videos are also logged as a
     * reveal (e01-media-reveal) before they are unblurred.
     */
    const VIEW_KINDS = ['picture', 'video', 'audio', 'pdf', 'text', 'other'];
    ipcMain.handle('e01-view-log', async (event, args) => {
        try {
            const a = args || {};
            liveImage(a);
            audit('E01_FILE_VIEWED', {
                caseNumber: a.caseNumber, imageId: a.imageId, entryId: num(a.entryId), vol: num(a.vol),
                kind: VIEW_KINDS.includes(a.kind) ? a.kind : 'other', deleted: !!a.deleted,
                view: typeof a.view === 'string' ? a.view.slice(0, 40) : null,
            });
            return { ok: true };
        } catch (e) { return fail(e); }
    });

    /**
     * A preview was revealed (one file, or reveal-all / blur on-off for this
     * session). Logged only; the previews themselves are drawn in the page
     * from bytes held in memory and never written to disk.
     */
    const REVEAL_MODES = ['one', 'all', 'blur-off', 'blur-on'];
    ipcMain.handle('e01-media-reveal', async (event, args) => {
        try {
            const a = args || {};
            if (!REVEAL_MODES.includes(a.mode)) return { ok: false, code: 'BAD_MODE', error: 'Unknown reveal type.' };
            liveImage(a);
            const ids = Array.isArray(a.entryIds) ? a.entryIds.map(Number).filter(Number.isFinite).slice(0, 200) : [];
            audit('E01_MEDIA_REVEALED', { caseNumber: a.caseNumber, imageId: a.imageId, mode: a.mode, entryIds: ids, count: Number(a.count) || ids.length, view: typeof a.view === 'string' ? a.view.slice(0, 40) : null });
            return { ok: true };
        } catch (e) { return fail(e); }
    });

    /**
     * Investigator decision on a hash match result (Confirm match / Not
     * confirmed / cleared). Stored by the page (investigator layer); this
     * logs it and returns who and when, from the main process.
     */
    const DECISIONS = ['confirmed', 'not_confirmed', 'cleared'];
    ipcMain.handle('e01-match-decision', async (event, args) => {
        try {
            const a = args || {};
            if (!DECISIONS.includes(a.decision)) return { ok: false, code: 'BAD_DECISION', error: 'Unknown decision.' };
            liveImage(a);
            const hex = (v, n) => (typeof v === 'string' && new RegExp('^[0-9a-f]{' + n + '}$', 'i').test(v) ? v.toLowerCase() : null);
            const by = user(), at = new Date().toISOString();
            audit('E01_MATCH_DECISION', {
                caseNumber: a.caseNumber, imageId: a.imageId, entryId: num(a.entryId), vol: num(a.vol),
                path: typeof a.path === 'string' ? a.path.slice(0, 1000) : null, decision: a.decision,
                setIds: Array.isArray(a.setIds) ? a.setIds.map(Number).filter(Number.isFinite).slice(0, 50) : [],
                md5: hex(a.md5, 32), sha1: hex(a.sha1, 40),
            });
            return { ok: true, by, at };
        } catch (e) { return fail(e); }
    });

    /**
     * Export copy (logged): copies one entry's content into the image's case
     * export folder, named with its source locator; records and audits the
     * source path, destination, size and hashes.
     */
    ipcMain.handle('e01-export', async (event, args) => {
        let jobId = null;
        try {
            const a = args || {};
            const { image, dbPath } = indexed(a);
            store.assertOpen();
            const entry = await host.fsOp('fs-file', image.firstSegmentPath, dbPath, { entryId: num(a.entryId) });
            const dir = store.exportDir(a.caseNumber, image.id);
            fs.mkdirSync(dir, { recursive: true });
            const fileName = store.exportName(a.caseNumber, image.id, entry);
            const dest = path.join(dir, fileName);
            jobId = newJobId();
            const ids = { jobId, caseNumber: a.caseNumber, imageId: image.id };
            jobs.set(jobId, Object.assign({ kind: 'export', entryId: entry.id, startedAt: new Date().toISOString() }, ids));
            const r = await host.exportEntry(image.firstSegmentPath, dbPath, entry.id, dest, jobId, (p) => emit('e01-export-progress', Object.assign({}, ids, p)));
            const m = meta();
            const rec = store.addExport(a.caseNumber, image.id, {
                entryId: entry.id, vol: entry.vol, entryRef: entry.entryRef, sourcePath: entry.path, sourceName: entry.name,
                allocated: entry.allocated, readable: entry.readable, note: entry.note || null, isStream: entry.isStream,
                size: entry.size, bytes: r.bytes, md5: r.md5, sha1: r.sha1, sha256: r.sha256,
                destination: dest, fileName, imageLabel: image.label, firstSegment: path.basename(image.firstSegmentPath),
                exportedAt: new Date().toISOString(), by: m.by, machine: m.machine, appVersion: m.appVersion,
            });
            audit('E01_FILE_EXPORTED', {
                caseNumber: a.caseNumber, imageId: image.id, exportId: rec.id, entryId: entry.id, vol: entry.vol, entryRef: entry.entryRef,
                sourcePath: entry.path, allocated: entry.allocated, readable: entry.readable, destination: dest,
                bytes: r.bytes, md5: r.md5, sha1: r.sha1, sha256: r.sha256,
            });
            return { ok: true, export: rec };
        } catch (e) { return fail(e); }
        finally { if (jobId) jobs.delete(jobId); }
    });

    ipcMain.handle('e01-exports', async (event, args) => {
        try { return { ok: true, exports: store.exportsOf(args && args.caseNumber, args && args.imageId) }; }
        catch (e) { return fail(e); }
    });

    ipcMain.handle('e01-set-enabled', async (event, on) => {
        audit('E01_SETTING_CHANGED', { enabled: !!on });
        return { ok: true };
    });

    ipcMain.handle('e01-jobs', async () => ({ ok: true, jobs: [...jobs.values()].map(j => Object.assign({}, j)) }));

    ipcMain.handle('e01-env', async (event, args) => {
        const out = { ok: true, runsOn: machine(), process: 'separate VIPER process (no network)', netAttempts: host.netAttempts, freeBytes: null, freeOn: null };
        try {
            const dir = casesDir();
            if (dir && fs.statfsSync) {
                const s = fs.statfsSync(dir);
                out.freeBytes = Number(s.bavail) * Number(s.bsize);
                out.freeOn = path.parse(path.resolve(dir)).root;
            }
        } catch (_) {}
        return out;
    });

    return { jobs };
}

module.exports = { registerE01Ipc };
