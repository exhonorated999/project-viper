/**
 * GrayKey (Magnet) phone-extraction source — detection + staging.
 *
 * A GrayKey export arrives in one of two shapes:
 *   - WRAPPER: an outer zip whose root holds `<id>_files_full.zip` (or
 *     `_files_bfu.zip`) plus sidecars — a `.sha256` file (Android) or a
 *     HashMyFiles-style `*Hashes*.txt` report (iOS) — and credential
 *     material (`*_keychain.plist`, `*_android_keystore.zip`).
 *   - DIRECT: the `*_files_full.zip` itself (entry names start with "/").
 *
 * Credential files are listed as WITHHELD and are NEVER opened or read.
 * Only the outer central directory and small text sidecars are read.
 *
 * stageGrayKey() turns either shape into a single file-system zip on disk
 * (stream-inflating the inner zip out of a wrapper, or copying / using a
 * direct zip in place) and hashes it on the way through so the result can be
 * compared with the GrayKey sidecar.
 *
 * Main process only. Never throws from detect/stage — returns {success:false}.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INNER_RE = /^(?:.*\/)?([^/]+?)_files_(full|bfu)\.zip$/i;
const WITHHELD_RE = /(keychain|keystore|passcode|password|memory|\.dmp$)/i;
const SIDECAR_MAX = 1024 * 1024;        // sidecars are tiny; never read more
const DETECT_SCAN_MAX = 2_000_000;      // central-directory entries to look at

function _StreamZip() { return require('node-stream-zip'); }

function _openZip(file) {
    const StreamZip = _StreamZip();
    return new Promise((resolve, reject) => {
        const zip = new StreamZip({ file, storeEntries: true, skipEntryNameValidation: true });
        zip.on('ready', () => resolve(zip));
        zip.on('error', reject);
    });
}

function _norm(name) {
    return String(name || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

// ─── sidecar parsing ─────────────────────────────────────────────────────

/** Decode a small text buffer that may be UTF-16LE/BE (with or without BOM). */
function decodeText(buf) {
    if (!buf || !buf.length) return '';
    if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.slice(2).toString('utf16le');
    if (buf[0] === 0xFE && buf[1] === 0xFF) {
        const sw = Buffer.from(buf.slice(2));
        sw.swap16 && sw.length % 2 === 0 && sw.swap16();
        return sw.toString('utf16le');
    }
    if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.slice(3).toString('utf8');
    // BOM-less UTF-16LE: many zero bytes at odd offsets.
    let zeros = 0;
    const n = Math.min(buf.length, 400);
    for (let i = 1; i < n; i += 2) if (buf[i] === 0) zeros++;
    if (n > 8 && zeros > n / 4) return buf.toString('utf16le');
    return buf.toString('utf8');
}

/** `<hex>` or `<hex>  filename` (sha256sum style). Returns lowercase hex or null. */
function parseSha256Sidecar(text) {
    const m = String(text || '').match(/\b([0-9a-fA-F]{64})\b/);
    return m ? m[1].toLowerCase() : null;
}

/**
 * HashMyFiles-style report: blocks separated by "=====" lines, each line
 * "Key   : value". Returns [{filename, md5, sha1, sha256, sha512, crc32, size}].
 */
function parseHashReport(text) {
    const out = [];
    const blocks = String(text || '').split(/^\s*={5,}\s*$/m);
    for (const b of blocks) {
        const rec = {};
        for (const line of b.split(/\r?\n/)) {
            const m = line.match(/^\s*([^:]+?)\s*:\s?(.*?)\s*$/);
            if (!m) continue;
            const k = m[1].toLowerCase().replace(/[^a-z0-9]/g, '');
            const v = m[2];
            if (k === 'filename') rec.filename = v;
            else if (k === 'md5') rec.md5 = v.toLowerCase();
            else if (k === 'sha1') rec.sha1 = v.toLowerCase();
            else if (k === 'sha256') rec.sha256 = v.toLowerCase();
            else if (k === 'sha512') rec.sha512 = v.toLowerCase();
            else if (k === 'crc32') rec.crc32 = v.toLowerCase();
            else if (k === 'filesize') {
                const n = Number(String(v).replace(/[^0-9]/g, ''));
                if (Number.isFinite(n) && String(v).match(/\d/)) rec.size = n;
            }
        }
        if (rec.filename && (rec.sha256 || rec.md5 || rec.sha1)) {
            for (const k of ['md5', 'sha1', 'sha256', 'sha512']) {
                if (rec[k] && !/^[0-9a-f]+$/.test(rec[k])) delete rec[k];
            }
            out.push(rec);
        }
    }
    return out;
}

function _findReportRecord(records, innerName) {
    const want = String(innerName || '').toLowerCase();
    return records.find(r => String(r.filename || '').toLowerCase() === want)
        || records.find(r => String(r.filename || '').toLowerCase().endsWith('/' + want) || String(r.filename || '').toLowerCase().endsWith('\\' + want))
        || null;
}

// ─── detection ───────────────────────────────────────────────────────────

function _platformFromNames(names) {
    let ios = 0, android = 0;
    let i = 0;
    for (const raw of names) {
        if (++i > DETECT_SCAN_MAX) break;
        const n = _norm(raw).replace(/^filesystem\d+\//i, '');
        if (n.startsWith('private/var/mobile/') || n.startsWith('private/var/containers/')) ios++;
        else if (n.startsWith('data/data/') || n === 'system/build.prop' || n.startsWith('data/system/')) android++;
        if (ios > 20 || android > 20) break;
    }
    if (ios > android) return 'ios';
    if (android > ios) return 'android';
    return null;
}

/**
 * Inspect a picked .zip. Returns
 *   { success, isGrayKey, kind:'wrapper'|'direct', platform:'ios'|'android'|null,
 *     deviceId, extractionType:'full'|'bfu'|null, innerName, innerSize,
 *     innerCompressedSize, outerSize, expected:{sha256?,md5?,sha1?,size?,source}|null,
 *     withheld:[names], otherFiles:[names] }
 * Never opens credential entries.
 */
async function detectGrayKey(zipPath) {
    let zip = null;
    try {
        if (!zipPath || !fs.existsSync(zipPath)) return { success: false, error: 'file does not exist' };
        const outerSize = fs.statSync(zipPath).size;
        zip = await _openZip(zipPath);
        const entries = Object.values(zip.entries());
        const files = entries.filter(e => !e.isDirectory);

        // Wrapper: a *_files_full|bfu.zip near the root (depth ≤ 1).
        const inner = files.find(e => {
            const n = _norm(e.name);
            return n.split('/').length <= 2 && INNER_RE.test(n);
        });
        if (inner) {
            const innerName = _norm(inner.name);
            const m = innerName.match(INNER_RE);
            const withheld = [];
            const otherFiles = [];
            let platform = null;
            let expected = null;
            for (const e of files) {
                const n = _norm(e.name);
                if (e === inner) continue;
                const base = n.split('/').pop();
                if (/keychain/i.test(base)) platform = platform || 'ios';
                if (/android_keystore/i.test(base)) platform = platform || 'android';
                if (WITHHELD_RE.test(base)) { withheld.push(n); continue; }
                otherFiles.push(n);
            }
            // Sidecars (small text only).
            const shaEntry = files.find(e => _norm(e.name).toLowerCase() === (innerName + '.sha256').toLowerCase())
                || files.find(e => /\.sha256$/i.test(e.name) && e.size <= SIDECAR_MAX && !WITHHELD_RE.test(e.name));
            if (shaEntry && shaEntry.size <= SIDECAR_MAX) {
                const hex = parseSha256Sidecar(decodeText(zip.entryDataSync(shaEntry.name)));
                if (hex) expected = { sha256: hex, source: 'sidecar', file: _norm(shaEntry.name) };
            }
            if (!expected) {
                const reports = files.filter(e => /\.txt$/i.test(e.name) && e.size <= SIDECAR_MAX && /hash/i.test(_norm(e.name).split('/').pop()) && !WITHHELD_RE.test(e.name));
                for (const r of reports) {
                    const rec = _findReportRecord(parseHashReport(decodeText(zip.entryDataSync(r.name))), innerName.split('/').pop());
                    if (rec) {
                        expected = { source: 'report', file: _norm(r.name) };
                        for (const k of ['sha256', 'md5', 'sha1', 'size']) if (rec[k] != null) expected[k] = rec[k];
                        break;
                    }
                }
            }
            return {
                success: true, isGrayKey: true, kind: 'wrapper', platform,
                deviceId: m ? m[1] : null,
                extractionType: m ? m[2].toLowerCase() : null,
                innerName, innerEntryName: inner.name,
                innerSize: inner.size, innerCompressedSize: inner.compressedSize,
                innerMethod: inner.method,
                outerSize, expected, withheld, otherFiles,
            };
        }

        // Direct: the file-system zip itself.
        const platform = _platformFromNames(files.map(e => e.name));
        if (!platform) {
            return { success: true, isGrayKey: false, reason: 'not a recognised phone file-system zip' };
        }
        const base = path.basename(zipPath);
        const m = base.match(INNER_RE);
        let expected = null;
        const sidecarPath = zipPath + '.sha256';
        try {
            if (fs.existsSync(sidecarPath) && fs.statSync(sidecarPath).size <= SIDECAR_MAX) {
                const hex = parseSha256Sidecar(decodeText(fs.readFileSync(sidecarPath)));
                if (hex) expected = { sha256: hex, source: 'sidecar', file: path.basename(sidecarPath) };
            }
        } catch (_) { /* best effort */ }
        if (!expected) {
            try {
                const dir = path.dirname(zipPath);
                for (const f of fs.readdirSync(dir)) {
                    if (!/hash/i.test(f) || !/\.txt$/i.test(f)) continue;
                    const fp = path.join(dir, f);
                    if (fs.statSync(fp).size > SIDECAR_MAX) continue;
                    const rec = _findReportRecord(parseHashReport(decodeText(fs.readFileSync(fp))), base);
                    if (rec) {
                        expected = { source: 'report', file: f };
                        for (const k of ['sha256', 'md5', 'sha1', 'size']) if (rec[k] != null) expected[k] = rec[k];
                        break;
                    }
                }
            } catch (_) { /* best effort */ }
        }
        return {
            success: true, isGrayKey: true, kind: 'direct', platform,
            namedLikeGrayKey: !!m,
            deviceId: m ? m[1] : null,
            extractionType: m ? m[2].toLowerCase() : null,
            innerName: base, innerEntryName: null,
            innerSize: outerSize, innerCompressedSize: outerSize,
            outerSize, expected, withheld: [], otherFiles: [],
            entryCount: files.length,
        };
    } catch (e) {
        return { success: false, error: e.message || String(e) };
    } finally {
        if (zip) { try { zip.close(); } catch (_) {} }
    }
}

// ─── staging ─────────────────────────────────────────────────────────────

function compareHashes(actual, expected) {
    if (!expected) return { match: null, compared: null };
    if (expected.sha256 && actual.sha256) return { match: expected.sha256 === actual.sha256, compared: 'sha256' };
    if (expected.md5 && actual.md5) return { match: expected.md5 === actual.md5, compared: 'md5' };
    return { match: null, compared: null };
}

/**
 * Pipe a readable into `dest` (or nowhere when dest is null), hashing with
 * SHA-256 + MD5. Resolves {bytes, sha256, md5, cancelled}.
 */
function _hashPipe(rs, dest, { total, onProgress, isCancelled } = {}) {
    return new Promise((resolve, reject) => {
        const sha = crypto.createHash('sha256');
        const md5 = crypto.createHash('md5');
        let bytes = 0;
        let lastTick = 0;
        let done = false;
        let ws = null;
        if (dest) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            ws = fs.createWriteStream(dest);
        }
        const finish = (err, res) => {
            if (done) return;
            done = true;
            if (err) reject(err); else resolve(res);
        };
        const cancel = () => {
            try { rs.destroy(); } catch (_) {}
            if (ws) {
                ws.destroy();
                ws.on('close', () => { try { fs.unlinkSync(dest); } catch (_) {} finish(null, { cancelled: true, bytes }); });
                setTimeout(() => { try { fs.unlinkSync(dest); } catch (_) {} finish(null, { cancelled: true, bytes }); }, 2000);
            } else {
                finish(null, { cancelled: true, bytes });
            }
        };
        rs.on('data', (chunk) => {
            if (done) return;
            if (isCancelled && isCancelled()) { cancel(); return; }
            sha.update(chunk);
            md5.update(chunk);
            bytes += chunk.length;
            if (ws && !ws.write(chunk)) {
                rs.pause();
                ws.once('drain', () => rs.resume());
            }
            const now = Date.now();
            if (onProgress && now - lastTick > 250) {
                lastTick = now;
                try { onProgress({ current: bytes, total: total || 0 }); } catch (_) {}
            }
        });
        rs.on('error', (e) => { if (ws) ws.destroy(); finish(e); });
        rs.on('end', () => {
            if (done) return;
            const res = { cancelled: false, bytes, sha256: sha.digest('hex'), md5: md5.digest('hex') };
            if (onProgress) { try { onProgress({ current: bytes, total: total || bytes }); } catch (_) {} }
            if (!ws) return finish(null, res);
            ws.end(() => finish(null, res));
        });
        if (ws) ws.on('error', (e) => { try { rs.destroy(); } catch (_) {} finish(e); });
    });
}

/** Hash a file in place (referenced mode). */
async function hashFile(file, opts = {}) {
    const total = fs.statSync(file).size;
    const rs = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
    return _hashPipe(rs, null, { total, ...opts });
}

/**
 * Produce the file-system zip on disk.
 *   wrapper            → stream-inflate the inner zip into destDir
 *   direct + imported  → hashed streamed copy into destDir
 *   direct + referenced→ use in place, hash it
 * Returns {success, innerPath, staged, bytes, hash:{sha256, md5, expected, match, compared, source}, cancelled?}.
 */
async function stageGrayKey({ src, detection, destDir, sourceMode = 'imported', onProgress, isCancelled } = {}) {
    try {
        const det = detection || await detectGrayKey(src);
        if (!det || !det.success || !det.isGrayKey) return { success: false, error: (det && (det.error || det.reason)) || 'not a GrayKey extraction' };
        const expected = det.expected || null;
        const pack = (r, innerPath, staged) => {
            if (r.cancelled) return { success: false, cancelled: true, bytes: r.bytes };
            const cmp = compareHashes(r, expected);
            const sizeOk = det.innerSize ? r.bytes === det.innerSize : null;
            return {
                success: true, innerPath, staged, bytes: r.bytes, sizeOk,
                hash: { sha256: r.sha256, md5: r.md5, expected, match: cmp.match, compared: cmp.compared, source: expected ? expected.source : null },
            };
        };

        if (det.kind === 'wrapper') {
            if (!destDir) return { success: false, error: 'destDir required to unpack a GrayKey wrapper' };
            const dest = path.join(destDir, path.basename(det.innerName));
            const zip = await _openZip(src);
            let stopped = false;
            try {
                const rs = await new Promise((resolve, reject) => {
                    zip.stream(det.innerEntryName, (err, stm) => err ? reject(err) : resolve(stm));
                });
                const r = await _hashPipe(rs, dest, { total: det.innerSize, onProgress, isCancelled });
                stopped = !!r.cancelled;
                return pack(r, dest, true);
            } finally {
                // After a cancel the raw entry reader inside node-stream-zip may
                // still have a read in flight; closing the fd under it emits an
                // unhandled EBADF. Give it a moment before closing.
                if (stopped) {
                    const t = setTimeout(() => { try { zip.close(); } catch (_) {} }, 1500);
                    if (t.unref) t.unref();
                } else {
                    try { zip.close(); } catch (_) {}
                }
            }
        }

        if (sourceMode === 'imported') {
            if (!destDir) return { success: false, error: 'destDir required for imported mode' };
            const dest = path.join(destDir, path.basename(src));
            const rs = fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 });
            const r = await _hashPipe(rs, dest, { total: det.innerSize, onProgress, isCancelled });
            return pack(r, dest, true);
        }

        const r = await hashFile(src, { onProgress, isCancelled });
        return pack(r, src, false);
    } catch (e) {
        return { success: false, error: e.message || String(e) };
    }
}

/** Bytes the staging step will write to the case drive. */
function stagingBytesNeeded(det, sourceMode) {
    if (!det || !det.isGrayKey) return 0;
    if (det.kind === 'wrapper') return det.innerSize || 0;
    return sourceMode === 'imported' ? (det.innerSize || 0) : 0;
}

module.exports = {
    detectGrayKey,
    stageGrayKey,
    hashFile,
    stagingBytesNeeded,
    compareHashes,
    parseSha256Sidecar,
    parseHashReport,
    decodeText,
    INNER_RE,
};
