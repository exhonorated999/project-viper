'use strict';
/**
 * Large-evidence copy helpers (main process).
 *
 * Phone extractions and carrier returns run from a few GB to 200+ GB. Every
 * helper here is built for that:
 *   - streamCopy   streams in 8 MB chunks — no 2 GiB Buffer limit
 *                  (ERR_FS_FILE_TOO_LARGE), flat memory, and it never blocks
 *                  the main process, so the window keeps painting.
 *                  Writes to "<dest>.viperpart" and renames on success, so a
 *                  cancelled / failed copy never leaves a truncated file that
 *                  looks real. Keeps the source's modified time.
 *   - listFolder   asynchronous recursive listing (same result shape as the
 *                  old synchronous walk) — a 500,000-file extraction no longer
 *                  freezes the app while it is read.
 *   - freeBytes    free space on the drive that holds a path.
 *   - jobs         cancel support: the renderer passes a jobId with each copy
 *                  and can cancel it while it runs.
 *   - progressSender  throttled progress events to the calling window.
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const CHUNK_BYTES = 8 * 1024 * 1024;
const PART_SUFFIX = '.viperpart';
const PROGRESS_MS = 150;

function cancelledError() {
    const e = new Error('COPY_CANCELLED: The copy was cancelled.');
    e.code = 'COPY_CANCELLED';
    return e;
}

function diskFullError(dest) {
    const e = new Error('DISK_FULL: The case drive ran out of space while copying "' + path.basename(dest) +
        '". Free up space, or choose "Reference only — do not copy" for evidence this size.');
    e.code = 'DISK_FULL';
    return e;
}

// ── Cancel registry ──────────────────────────────────────────────────────
// A job may span several copy calls (one per file). Cancelling marks the job
// so the NEXT call refuses too, and aborts the copy running now.
const _jobs = new Map();       // jobId -> AbortController (copy running now)
const _cancelled = new Set();  // jobIds cancelled (sticky until cleared)

function beginJob(jobId) {
    const ac = new AbortController();
    if (jobId == null || jobId === '') return ac;
    const id = String(jobId);
    if (_cancelled.has(id)) throw cancelledError();
    _jobs.set(id, ac);
    return ac;
}
function endJob(jobId) {
    if (jobId == null || jobId === '') return;
    _jobs.delete(String(jobId));
}
function cancelJob(jobId) {
    if (jobId == null || jobId === '') return false;
    const id = String(jobId);
    _cancelled.add(id);
    // Bounded: cancelled ids are only needed for the job's lifetime.
    if (_cancelled.size > 200) _cancelled.delete(_cancelled.values().next().value);
    const ac = _jobs.get(id);
    if (ac) { try { ac.abort(); } catch (_) {} }
    return true;
}
function clearJob(jobId) {
    if (jobId == null || jobId === '') return;
    _cancelled.delete(String(jobId));
    _jobs.delete(String(jobId));
}
function isCancelled(jobId) {
    return jobId != null && jobId !== '' && _cancelled.has(String(jobId));
}

// ── Throttled progress to the window that asked ──────────────────────────
function progressSender(event, channel, base, ms) {
    const sender = event && event.sender;
    const every = ms == null ? PROGRESS_MS : ms;
    let last = 0;
    return function send(payload, force) {
        const now = Date.now();
        if (!force && now - last < every) return;
        last = now;
        try {
            if (sender && !(sender.isDestroyed && sender.isDestroyed())) {
                sender.send(channel, Object.assign({}, base || {}, payload || {}));
            }
        } catch (_) { /* window went away mid-copy */ }
    };
}

// ── Streamed copy ────────────────────────────────────────────────────────
async function streamCopy(src, dest, opts) {
    const o = opts || {};
    const signal = o.signal;
    if (signal && signal.aborted) throw cancelledError();
    const st = await fs.promises.stat(src);
    const total = st.size;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const part = dest + PART_SUFFIX;
    let done = 0;
    const counter = new Transform({
        transform(chunk, _enc, cb) {
            done += chunk.length;
            if (o.onProgress) { try { o.onProgress(done, total); } catch (_) {} }
            cb(null, chunk);
        }
    });
    const ws = fs.createWriteStream(part, { highWaterMark: CHUNK_BYTES });
    try {
        const streams = [fs.createReadStream(src, { highWaterMark: CHUNK_BYTES }), counter, ws];
        if (signal) await pipeline(...streams, { signal });
        else await pipeline(...streams);
        await fs.promises.rename(part, dest);
    } catch (e) {
        // Windows will not delete a file that is still open: wait for the
        // write stream to let go of the partial before removing it.
        await new Promise((r) => {
            if (ws.closed || ws.destroyed && ws.fd == null) return r();
            ws.once('close', r);
            setTimeout(r, 3000);
        });
        try { await fs.promises.unlink(part); } catch (_) {}
        if (signal && signal.aborted) throw cancelledError();
        if (e && e.code === 'ENOSPC') throw diskFullError(dest);
        throw e;
    }
    if (o.preserveTimes !== false) {
        try { await fs.promises.utimes(dest, st.atime, st.mtime); } catch (_) {}
    }
    return { bytes: done, size: total };
}

// ── Asynchronous folder listing ──────────────────────────────────────────
// Same shape and order as the old synchronous walk:
//   { folderName, folderPath, files: [{ name, path, relativePath, size }], unreadable }
// Files inside one folder are stat'ed in parallel batches; the listing order
// (directory order, depth first) is kept.
async function listFolder(dirPath, opts) {
    const o = opts || {};
    const batch = o.concurrency || 32;
    const files = [];
    const unreadable = [];
    let bytes = 0;
    const report = (force) => { if (o.onProgress) { try { o.onProgress({ files: files.length, bytes }, !!force); } catch (_) {} } };

    const walk = async (dir, rel) => {
        let entries;
        try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
        catch (_) { unreadable.push(rel || '.'); return; }
        const sizes = new Array(entries.length);
        const toStat = [];
        entries.forEach((ent, i) => { if (!ent.isDirectory()) toStat.push(i); });
        for (let k = 0; k < toStat.length; k += batch) {
            await Promise.all(toStat.slice(k, k + batch).map(async (i) => {
                try { sizes[i] = (await fs.promises.stat(path.join(dir, entries[i].name))).size; }
                catch (_) { sizes[i] = null; }
            }));
        }
        for (let i = 0; i < entries.length; i++) {
            const ent = entries[i];
            const full = path.join(dir, ent.name);
            const relPath = rel ? rel + '/' + ent.name : ent.name;
            if (ent.isDirectory()) {
                await walk(full, relPath);
            } else if (sizes[i] == null) {
                unreadable.push(relPath);
            } else {
                files.push({ name: ent.name, path: full, relativePath: relPath, size: sizes[i] });
                bytes += sizes[i];
            }
        }
        report(false);
    };
    await walk(dirPath, '');
    report(true);
    return { folderName: path.basename(dirPath), folderPath: dirPath, files, unreadable };
}

// ── Free space ───────────────────────────────────────────────────────────
// Free bytes on the drive holding `p` (or its nearest existing parent).
// null when the platform cannot tell.
async function freeBytes(p) {
    if (!fs.promises.statfs) return null;
    let d = path.resolve(String(p || '.'));
    for (;;) {
        try {
            const s = await fs.promises.statfs(d);
            return Number(s.bavail) * Number(s.bsize);
        } catch (_) {
            const up = path.dirname(d);
            if (up === d) return null;
            d = up;
        }
    }
}

// Refuse up front when the drive holding `dir` cannot take `needBytes` (plus
// a small margin). Unknown free space (null) never blocks.
const SPACE_MARGIN_BYTES = 256 * 1024 * 1024;
function _gb(n) {
    const g = n / (1024 * 1024 * 1024);
    return g >= 1 ? g.toFixed(1) + ' GB' : Math.max(1, Math.round(n / (1024 * 1024))) + ' MB';
}
async function ensureSpace(dir, needBytes) {
    const need = Number(needBytes) || 0;
    if (need <= 0) return null;
    const free = await freeBytes(dir);
    if (free != null && need + SPACE_MARGIN_BYTES > free) {
        const e = new Error('DISK_FULL: This evidence is ' + _gb(need) + ' but the case drive only has ' + _gb(free) +
            ' free. Nothing was copied. Free up space, or choose "Reference only — do not copy" so VIPER reads it where it is.');
        e.code = 'DISK_FULL';
        throw e;
    }
    return free;
}

module.exports = {
    CHUNK_BYTES, PART_SUFFIX,
    cancelledError,
    streamCopy, listFolder, freeBytes, ensureSpace, SPACE_MARGIN_BYTES,
    beginJob, endJob, cancelJob, clearJob, isCancelled,
    progressSender,
};
