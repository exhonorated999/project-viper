/**
 * Language Pack Manager (main process).
 *
 * Keeps track of translation language packs: the ones shipped inside the
 * installer ("Included with VIPER"), the ones installed from a file or
 * downloaded, and the ones that failed a check (listed, disabled, with the
 * reason).
 *
 * Install checks, in this order — a pack that fails any of them is never
 * loaded:
 *   1. zip structure    only manifest.json, LICENSE, NOTICE and model/<name>
 *   2. manifest schema  pack-format.validateManifest
 *   3. file hashes      every file's SHA-256 and size match the manifest
 *   4. built-in list    the pack file's SHA-256 (and its manifest's) match the
 *                       list compiled into VIPER (pack-list.js). Hashes are
 *                       never read from beside the pack, from inside it, or
 *                       from the download server.
 *   5. engine version   the pack's engine id/minVersion fit this VIPER
 *   6. register
 *
 * Installed and bundled packs are re-checked (manifest SHA-256 against the
 * built-in list, then every file's size and SHA-256) whenever they are listed
 * or loaded. The translation worker checks the hashes again before it loads
 * the model.
 *
 * Layout under rootDir (<userData>/language-packs):
 *   registry.json                 installed + failed entries, bundled packs the user disabled
 *   <packId>/<version>/…          extracted pack (manifest.json, model/…, LICENSE, NOTICE)
 *   .staging-<n>/                 extraction in progress (cleaned at start-up)
 *   .downloads/<file>.part        download in progress (cleaned at start-up)
 *
 * Everything is injected so the tests can run under plain node.
 */
'use strict';

const F = require('./pack-format.js');

const REGISTRY_SCHEMA = 1;
const MANIFEST_MAX_BYTES = 256 * 1024;
const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'OFFLINE']);

const STATUS_TEXT = {
    verified: 'Verified',
    mismatch: 'Hash mismatch',
    unknown: 'Not an approved pack',
    engine: 'Needs a newer VIPER',
    missing: 'Files missing',
    invalid: 'Not a valid pack',
    failed: 'Install failed',
};

class PackError extends Error {
    constructor(status, reason, extra) {
        super(reason);
        this.status = status;
        this.reason = reason;
        Object.assign(this, extra || {});
    }
}

function createPackManager(deps) {
    const d = deps || {};
    const fs = d.fs, path = d.path, crypto = d.crypto, StreamZip = d.StreamZip;
    const rootDir = d.rootDir;
    const bundledDir = d.bundledDir || null;
    const builtinList = (d.builtinList || []).slice();
    const engine = d.engine || { id: 'bergamot-wasm', version: '0.0.0' };
    const now = d.now || (() => new Date());
    const userName = typeof d.user === 'function' ? d.user : () => (d.user || 'unknown');
    const audit = typeof d.audit === 'function' ? d.audit : () => {};
    const downloader = d.download || null;           // async (url, dest, { onProgress, signal, maxBytes }) => void
    const downloadBase = d.downloadBase || '';
    const log = d.log || (() => {});

    const registryPath = path.join(rootDir, 'registry.json');
    const hashCache = new Map();      // abs file path -> { size, mtimeMs, sha256 }
    const inUse = new Map();          // key -> count
    const reportedFailures = new Set();
    let lock = Promise.resolve();
    let stagingSeq = 0;

    // ── small helpers ─────────────────────────────────────────────
    const sha256Buf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const builtinFor = (packId, version) => builtinList.find(b => b.packId === packId && b.version === version) || null;
    const nowIso = () => now().toISOString();

    function serialize(fn) {
        const run = lock.then(fn, fn);
        lock = run.catch(() => {});
        return run;
    }

    function inside(base, p) {
        const rel = path.relative(path.resolve(base), path.resolve(p));
        return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    }

    function sha256File(file) {
        return new Promise((resolve, reject) => {
            const h = crypto.createHash('sha256');
            let size = 0;
            const s = fs.createReadStream(file);
            s.on('data', (c) => { size += c.length; h.update(c); });
            s.on('error', reject);
            s.on('end', () => resolve({ sha256: h.digest('hex'), size }));
        });
    }

    async function cachedFileHash(file) {
        const st = fs.statSync(file);
        const c = hashCache.get(file);
        if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c;
        const r = await sha256File(file);
        const v = { size: st.size, mtimeMs: st.mtimeMs, sha256: r.sha256 };
        hashCache.set(file, v);
        return v;
    }

    function readRegistry() {
        try {
            const j = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
            if (j && Array.isArray(j.packs)) {
                return { schema: REGISTRY_SCHEMA, packs: j.packs, bundledDisabled: (j.bundledDisabled && typeof j.bundledDisabled === 'object') ? j.bundledDisabled : {} };
            }
        } catch (_) { /* missing or unreadable → empty */ }
        return { schema: REGISTRY_SCHEMA, packs: [], bundledDisabled: {} };
    }

    function writeRegistry(reg) {
        fs.mkdirSync(rootDir, { recursive: true });
        const tmp = registryPath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), 'utf8');
        fs.renameSync(tmp, registryPath);
    }

    function rmInsideRoot(p) {
        if (!p || !inside(rootDir, p)) throw new Error('Refusing to delete outside the language pack folder: ' + p);
        fs.rmSync(p, { recursive: true, force: true });
    }

    function engineProblem(manifest) {
        const e = manifest && manifest.engine;
        if (!e || e.id !== engine.id) {
            return 'Disabled — this pack is for translation engine "' + (e && e.id) + '"; this VIPER has "' + engine.id + '".';
        }
        if (F.compareVersions(engine.version, e.minVersion) < 0) {
            return 'Disabled — this pack needs translation engine ' + e.minVersion + ' or later; this VIPER has ' + engine.version + '. Update VIPER, then try again.';
        }
        return null;
    }

    const unknownReason = (packId, version) =>
        'Disabled — ' + (packId ? packId + ' ' + (version || '') : 'this pack') +
        ' is not on the list of language packs this VIPER build accepts. VIPER only uses packs whose SHA-256 is built into it.';
    const mismatchPackReason = 'Disabled — the pack file\'s SHA-256 does not match the one built into VIPER. The file may be damaged or changed. Download it again or install a fresh copy.';

    // ── verify an extracted folder (bundled or installed) ─────────
    async function verifyFolder(dir, packId, version) {
        const b = builtinFor(packId, version);
        const manifestPath = path.join(dir, 'manifest.json');
        if (!fs.existsSync(manifestPath)) throw new PackError('missing', 'Disabled — pack files are missing (manifest.json). Remove the pack and install it again.');
        const mbuf = fs.readFileSync(manifestPath);
        let manifest;
        try { manifest = JSON.parse(mbuf.toString('utf8')); } catch (_) { throw new PackError('invalid', 'Disabled — manifest.json is not valid JSON.'); }
        if (!b) throw new PackError('unknown', unknownReason(packId, version), { manifest });
        if (sha256Buf(mbuf) !== b.manifestSha256) {
            throw new PackError('mismatch', 'Disabled — manifest.json does not match the SHA-256 built into VIPER. The pack may have been changed. Remove it and install it again.', { manifest });
        }
        const v = F.validateManifest(manifest);
        if (!v.ok) throw new PackError('invalid', 'Disabled — not a valid language pack: ' + v.error, { manifest });
        if (manifest.packId !== packId || manifest.version !== version) {
            throw new PackError('invalid', 'Disabled — the pack folder does not match its manifest (' + manifest.packId + ' ' + manifest.version + ').', { manifest });
        }
        for (const f of manifest.files) {
            const abs = path.join(dir, ...f.path.split('/'));
            if (!inside(dir, abs) || !fs.existsSync(abs)) throw new PackError('missing', 'Disabled — pack files are missing (' + f.path + '). Remove the pack and install it again.', { manifest });
            const h = await cachedFileHash(abs);
            if (h.size !== f.size || h.sha256 !== f.sha256) {
                throw new PackError('mismatch', 'Disabled — ' + f.path + ' does not match the SHA-256 listed in the pack. The pack may have been changed. Remove it and install it again.', { manifest });
            }
        }
        const ep = engineProblem(manifest);
        if (ep) throw new PackError('engine', ep, { manifest });
        return { manifest, manifestSha256: b.manifestSha256, builtin: b };
    }

    function reportFailure(key, status, reason, extra) {
        const sig = key + '|' + status + '|' + reason;
        if (reportedFailures.has(sig)) return;
        reportedFailures.add(sig);
        try { audit('TRANSLATION_PACK_CHECK_FAILED', Object.assign({ pack: key, status, reason }, extra || {})); } catch (_) {}
    }

    function sumSize(manifest) {
        return (manifest && Array.isArray(manifest.files)) ? manifest.files.reduce((a, f) => a + (f.size || 0), 0) : 0;
    }

    function rowFrom(base, manifest, b) {
        const m = manifest || {};
        const bb = b || {};
        return Object.assign({
            packId: m.packId || bb.packId || base.packId || null,
            version: m.version || bb.version || base.version || null,
            displayName: m.displayName || bb.displayName || base.displayName || base.fileName || 'Language pack',
            src: m.src || bb.src || base.src || null,
            tgt: m.tgt || bb.tgt || base.tgt || null,
            modelName: (m.model && m.model.name) || null,
            modelVersion: (m.model && m.model.version) || bb.modelVersion || null,
            licenses: Array.isArray(m.licenses) ? m.licenses.slice() : [],
            sizeBytes: sumSize(m) || base.sizeBytes || 0,
        }, base);
    }

    // ── list ──────────────────────────────────────────────────────
    async function list() {
        const reg = readRegistry();
        const rows = [];

        if (bundledDir) {
            for (const b of builtinList.filter(x => x.bundled)) {
                const key = F.packKey(b.packId, b.version);
                const dir = path.join(bundledDir, b.packId, b.version);
                if (!fs.existsSync(dir)) continue;
                const disabledByUser = !!reg.bundledDisabled[key];
                let status = 'verified', reason = null, manifest = null;
                try { manifest = (await verifyFolder(dir, b.packId, b.version)).manifest; }
                catch (e) { status = e.status || 'failed'; reason = e.reason || e.message; manifest = e.manifest || null; reportFailure(key, status, reason, { source: 'bundled' }); }
                rows.push(rowFrom({
                    key, source: 'bundled', status, reason, disabledByUser,
                    enabled: status === 'verified' && !disabledByUser,
                    packSha256: b.sha256, manifestSha256: b.manifestSha256,
                    installedAt: null, installedBy: null, dir,
                    canRemove: !disabledByUser, canRestore: disabledByUser, canReimport: false, canDismiss: false,
                }, manifest, b));
            }
        }

        for (const p of reg.packs) {
            if (p.status !== 'installed') {
                rows.push(rowFrom({
                    key: p.key, source: p.source || 'file', status: p.status, reason: p.reason,
                    disabledByUser: false, enabled: false,
                    packSha256: p.packSha256 || null, manifestSha256: p.manifestSha256 || null,
                    installedAt: p.installedAt || null, installedBy: p.installedBy || null,
                    fileName: p.fileName || null, filePath: p.filePath || null,
                    canRemove: false, canRestore: false, canReimport: !!p.filePath, canDismiss: true,
                }, null, { packId: p.packId, version: p.version, displayName: p.displayName }));
                continue;
            }
            const dir = path.join(rootDir, p.packId, p.version);
            let status = 'verified', reason = null, manifest = null;
            try { manifest = (await verifyFolder(dir, p.packId, p.version)).manifest; }
            catch (e) { status = e.status || 'failed'; reason = e.reason || e.message; manifest = e.manifest || null; reportFailure(p.key, status, reason, { source: p.source }); }
            rows.push(rowFrom({
                key: p.key, source: p.source, status, reason, disabledByUser: false,
                enabled: status === 'verified',
                packSha256: p.packSha256, manifestSha256: p.manifestSha256,
                installedAt: p.installedAt, installedBy: p.installedBy, fileName: p.fileName || null, dir,
                canRemove: true, canRestore: false, canReimport: false, canDismiss: false,
            }, manifest, builtinFor(p.packId, p.version)));
        }

        for (const r of rows) {
            r.statusText = STATUS_TEXT[r.status] || r.status;
            r.inUse = (inUse.get(r.key) || 0) > 0;
            r.verified = r.status === 'verified';
        }

        const haveVerified = new Set(rows.filter(r => r.verified).map(r => r.key));
        const available = builtinList
            .filter(b => !haveVerified.has(F.packKey(b.packId, b.version)))
            .map(b => ({
                key: F.packKey(b.packId, b.version), packId: b.packId, version: b.version,
                displayName: b.displayName, src: b.src, tgt: b.tgt, modelVersion: b.modelVersion,
                file: b.file, sizeBytes: b.sizeBytes, bundled: !!b.bundled,
                url: downloadBase ? downloadBase + b.file : null,
            }));

        const summary = {
            installed: rows.filter(r => r.status !== 'failed' && (r.source === 'bundled' || r.canRemove)).length,
            ready: rows.filter(r => r.enabled).length,
            disabled: rows.filter(r => !r.enabled).length,
            available: available.length,
        };
        // Every pack this build accepts (the language catalog shown in Settings).
        const catalog = builtinList.map(b => ({
            key: F.packKey(b.packId, b.version), packId: b.packId, version: b.version,
            displayName: b.displayName, src: b.src, tgt: b.tgt, modelVersion: b.modelVersion,
            file: b.file, sizeBytes: b.sizeBytes, bundled: !!b.bundled,
        }));
        return { packs: rows, available, catalog, summary, engine: { id: engine.id, version: engine.version, name: engine.name || engine.id, license: engine.license || null } };
    }

    // ── install ───────────────────────────────────────────────────
    async function extractAndCheck(file, stagingDir) {
        let zip;
        try { zip = new StreamZip.async({ file, storeEntries: true }); }
        catch (e) { throw new PackError('invalid', 'Disabled — not a valid language pack: the file is not a zip.'); }
        try {
            let entries;
            try { entries = await zip.entries(); }
            catch (_) { throw new PackError('invalid', 'Disabled — not a valid language pack: the file is not a zip or is damaged.'); }

            // 1. zip structure
            const names = [];
            for (const e of Object.values(entries)) {
                if (e.isDirectory) {
                    if (e.name !== 'model/') throw new PackError('invalid', 'Disabled — not a valid language pack: unexpected folder ' + e.name);
                    continue;
                }
                if (e.encrypted) throw new PackError('invalid', 'Disabled — not a valid language pack: encrypted entry ' + e.name);
                if (!F.isAllowedPath(e.name)) throw new PackError('invalid', 'Disabled — not a valid language pack: file not allowed in a pack: ' + e.name);
                names.push(e.name);
            }
            if (!names.includes('manifest.json')) throw new PackError('invalid', 'Disabled — not a valid language pack: manifest.json is missing.');

            // 2. manifest schema
            const me = entries['manifest.json'];
            if (me.size > MANIFEST_MAX_BYTES) throw new PackError('invalid', 'Disabled — not a valid language pack: manifest.json is too large.');
            const mbuf = await zip.entryData('manifest.json');
            let manifest;
            try { manifest = JSON.parse(mbuf.toString('utf8')); }
            catch (_) { throw new PackError('invalid', 'Disabled — not a valid language pack: manifest.json is not valid JSON.'); }
            const v = F.validateManifest(manifest);
            if (!v.ok) throw new PackError('invalid', 'Disabled — not a valid language pack: ' + v.error, { manifest });
            const listed = new Set(manifest.files.map(f => f.path));
            for (const n of names) {
                if (n !== 'manifest.json' && !listed.has(n)) throw new PackError('invalid', 'Disabled — not a valid language pack: ' + n + ' is not listed in manifest.json.', { manifest });
            }
            for (const f of manifest.files) {
                if (!entries[f.path]) throw new PackError('invalid', 'Disabled — not a valid language pack: ' + f.path + ' is listed but not in the pack.', { manifest });
                if (entries[f.path].size !== f.size) throw new PackError('mismatch', 'Disabled — ' + f.path + ' does not match the size listed in the pack. The pack may have been changed.', { manifest });
            }

            // 3. file hashes (extract to staging while hashing)
            fs.mkdirSync(path.join(stagingDir, 'model'), { recursive: true });
            fs.writeFileSync(path.join(stagingDir, 'manifest.json'), mbuf);
            for (const f of manifest.files) {
                const out = path.join(stagingDir, ...f.path.split('/'));
                if (!inside(stagingDir, out)) throw new PackError('invalid', 'Disabled — not a valid language pack: file path not allowed: ' + f.path, { manifest });
                const got = await streamEntry(zip, f.path, out, f.size);
                if (got.size !== f.size || got.sha256 !== f.sha256) {
                    throw new PackError('mismatch', 'Disabled — ' + f.path + ' does not match the SHA-256 listed in the pack. The pack may have been changed.', { manifest });
                }
            }
            return { manifest, manifestSha256: sha256Buf(mbuf) };
        } finally {
            try { await zip.close(); } catch (_) {}
        }
    }

    async function streamEntry(zip, name, out, expectedSize) {
        const rs = await zip.stream(name);
        return new Promise((resolve, reject) => {
            const h = crypto.createHash('sha256');
            const ws = fs.createWriteStream(out);
            let size = 0, failed = false;
            const fail = (e) => { if (failed) return; failed = true; try { rs.destroy(); } catch (_) {} try { ws.destroy(); } catch (_) {} reject(e); };
            rs.on('data', (c) => {
                size += c.length;
                if (size > expectedSize) return fail(new PackError('mismatch', 'Disabled — ' + name + ' is larger than listed in the pack.'));
                h.update(c);
                if (!ws.write(c)) { rs.pause(); ws.once('drain', () => rs.resume()); }
            });
            rs.on('error', (e) => fail(new PackError('invalid', 'Disabled — not a valid language pack: could not read ' + name + ' (' + e.message + ').')));
            ws.on('error', (e) => fail(new PackError('failed', 'Install failed — could not write ' + name + ' (' + e.message + ').')));
            rs.on('end', () => { if (failed) return; ws.end(() => resolve({ size, sha256: h.digest('hex') })); });
        });
    }

    function installFromFile(file, opts) {
        const o = opts || {};
        return serialize(async () => {
            const source = o.source === 'download' ? 'download' : 'file';
            const fileName = o.fileName || path.basename(String(file || ''));
            const who = userName();
            const when = nowIso();
            if (!file || !fs.existsSync(file)) {
                return { ok: false, status: 'failed', error: 'The pack file was not found: ' + fileName };
            }
            fs.mkdirSync(rootDir, { recursive: true });
            const stagingDir = path.join(rootDir, '.staging-' + Date.now() + '-' + (++stagingSeq));
            let manifest = null;
            try {
                const whole = await sha256File(file);
                const r = await extractAndCheck(file, stagingDir);
                manifest = r.manifest;
                // 4. built-in list (the only source of expected hashes)
                const b = builtinFor(manifest.packId, manifest.version);
                if (!b) throw new PackError('unknown', unknownReason(manifest.packId, manifest.version), { manifest });
                if (whole.sha256 !== b.sha256) throw new PackError('mismatch', mismatchPackReason, { manifest, packSha256: whole.sha256 });
                if (r.manifestSha256 !== b.manifestSha256) throw new PackError('mismatch', mismatchPackReason, { manifest, packSha256: whole.sha256 });
                // 5. engine version
                const ep = engineProblem(manifest);
                if (ep) throw new PackError('engine', ep, { manifest, packSha256: whole.sha256 });

                const key = F.packKey(manifest.packId, manifest.version);
                // Already shipped with VIPER and fine → nothing to copy.
                if (b.bundled && bundledDir) {
                    const bdir = path.join(bundledDir, b.packId, b.version);
                    if (fs.existsSync(bdir)) {
                        try {
                            await verifyFolder(bdir, b.packId, b.version);
                            const reg0 = readRegistry();
                            const wasDisabled = !!reg0.bundledDisabled[key];
                            delete reg0.bundledDisabled[key];
                            reg0.packs = reg0.packs.filter(p => !(p.status !== 'installed' && p.packId === b.packId && p.version === b.version));
                            writeRegistry(reg0);
                            rmInsideRoot(stagingDir);
                            if (wasDisabled) audit('TRANSLATION_PACK_RESTORED', { pack: key, source: 'bundled', via: source });
                            return { ok: true, key, already: true, message: b.displayName + ' ' + b.version + ' is already included with VIPER' + (wasDisabled ? ' — it has been turned back on.' : '.') };
                        } catch (_) { /* bundled copy is damaged → install this one */ }
                    }
                }

                // 6. register
                const dest = path.join(rootDir, manifest.packId, manifest.version);
                if (!inside(rootDir, dest)) throw new PackError('invalid', 'Disabled — not a valid language pack: bad pack id.');
                if ((inUse.get(key) || 0) > 0) throw new PackError('failed', 'This pack is being used by a translation job. Wait for it to finish, then install again.', { code: 'IN_USE' });
                if (fs.existsSync(dest)) rmInsideRoot(dest);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.renameSync(stagingDir, dest);
                const reg = readRegistry();
                reg.packs = reg.packs.filter(p => p.key !== key && !(p.status !== 'installed' && (p.packId === manifest.packId && p.version === manifest.version || p.filePath === file)));
                const entry = {
                    key, status: 'installed', packId: manifest.packId, version: manifest.version,
                    displayName: manifest.displayName, src: manifest.src, tgt: manifest.tgt,
                    packSha256: whole.sha256, manifestSha256: r.manifestSha256,
                    sizeBytes: sumSize(manifest), source, fileName, installedAt: when, installedBy: who,
                };
                reg.packs.push(entry);
                writeRegistry(reg);
                audit('TRANSLATION_PACK_INSTALLED', {
                    pack: key, source, file_name: fileName, size_bytes: whole.size,
                    pack_sha256: whole.sha256, model_version: manifest.model.version,
                });
                return { ok: true, key, message: manifest.displayName + ' ' + manifest.version + ' installed and verified.' };
            } catch (e) {
                try { if (fs.existsSync(stagingDir)) rmInsideRoot(stagingDir); } catch (_) {}
                const status = e instanceof PackError ? e.status : 'failed';
                const reason = e instanceof PackError ? e.reason : ('Install failed — ' + (e && e.message));
                const m = (e && e.manifest) || manifest || {};
                const key = 'failed:' + Date.now() + ':' + (++stagingSeq);
                const reg = readRegistry();
                reg.packs = reg.packs.filter(p => !(p.status !== 'installed' && p.filePath && p.filePath === file));
                reg.packs.push({
                    key, status, reason, packId: m.packId || null, version: m.version || null,
                    displayName: m.displayName || null, source, fileName,
                    filePath: source === 'file' ? file : null,
                    packSha256: e.packSha256 || null, installedAt: when, installedBy: who,
                });
                writeRegistry(reg);
                audit('TRANSLATION_PACK_CHECK_FAILED', {
                    pack: m.packId ? F.packKey(m.packId, m.version) : null, source, file_name: fileName, status, reason,
                });
                return { ok: false, key, status, error: reason, code: e.code || null };
            }
        });
    }

    // ── download ──────────────────────────────────────────────────
    function offlineHint(b) {
        const url = downloadBase + b.file;
        return 'No internet connection. On a computer with internet, download ' + b.file + ' from ' + url +
            ', copy it to this computer (USB drive or network share), then use "Install from file…".';
    }

    async function download(key, opts) {
        const o = opts || {};
        const b = builtinList.find(x => F.packKey(x.packId, x.version) === key);
        if (!b) return { ok: false, code: 'UNKNOWN', error: 'VIPER has no download for ' + key + '.' };
        if (!downloader || !downloadBase) return { ok: false, code: 'UNAVAILABLE', error: 'Download is not available in this build. Use "Install from file…".' };
        const dlDir = path.join(rootDir, '.downloads');
        fs.mkdirSync(dlDir, { recursive: true });
        const part = path.join(dlDir, b.file + '.part');
        const done = path.join(dlDir, b.file);
        const url = downloadBase + b.file;
        try {
            try { fs.rmSync(part, { force: true }); } catch (_) {}
            await downloader(url, part, {
                onProgress: o.onProgress, signal: o.signal,
                maxBytes: (b.sizeBytes || 0) > 0 ? b.sizeBytes + 1024 * 1024 : 2 * F.MAX_TOTAL_BYTES,
            });
            try { fs.rmSync(done, { force: true }); } catch (_) {}
            fs.renameSync(part, done);
        } catch (e) {
            try { fs.rmSync(part, { force: true }); } catch (_) {}
            const cancelled = !!(o.signal && o.signal.aborted) || (e && e.code === 'CANCELLED');
            const offline = !cancelled && e && NETWORK_CODES.has(e.code);
            const res = cancelled
                ? { ok: false, code: 'CANCELLED', error: 'Download cancelled.' }
                : offline
                    ? { ok: false, code: 'OFFLINE', error: 'Could not reach the download server.', hint: offlineHint(b), url }
                    : { ok: false, code: 'FAILED', error: 'Download failed: ' + ((e && e.message) || 'unknown error') + '.', hint: offlineHint(b).replace(/^No internet connection\. /, ''), url };
            try { audit('TRANSLATION_PACK_DOWNLOAD_FAILED', { pack: key, url, code: res.code, error: (e && (e.code || e.message)) || null }); } catch (_) {}
            return res;
        }
        // Same checks as any other pack.
        const r = await installFromFile(done, { source: 'download', fileName: b.file });
        try { fs.rmSync(done, { force: true }); } catch (_) {}
        return r;
    }

    // ── remove / restore / dismiss ────────────────────────────────
    function remove(key) {
        return serialize(async () => {
            if ((inUse.get(key) || 0) > 0) {
                return { ok: false, code: 'IN_USE', error: 'This pack is being used by a translation job. Wait for it to finish (or cancel it), then remove the pack.' };
            }
            const reg = readRegistry();
            const p = reg.packs.find(x => x.key === key);
            if (p && p.status !== 'installed') {
                reg.packs = reg.packs.filter(x => x.key !== key);
                writeRegistry(reg);
                audit('TRANSLATION_PACK_REMOVED', { pack: p.packId ? F.packKey(p.packId, p.version) : null, action: 'dismissed', status: p.status, file_name: p.fileName || null });
                return { ok: true, message: 'Removed from the list.' };
            }
            if (p) {
                const dir = path.join(rootDir, p.packId, p.version);
                if (fs.existsSync(dir)) rmInsideRoot(dir);
                const parent = path.join(rootDir, p.packId);
                try { if (fs.existsSync(parent) && !fs.readdirSync(parent).length) fs.rmdirSync(parent); } catch (_) {}
                for (const k of [...hashCache.keys()]) if (k.startsWith(dir)) hashCache.delete(k);
                reg.packs = reg.packs.filter(x => x.key !== key);
                writeRegistry(reg);
                audit('TRANSLATION_PACK_REMOVED', { pack: key, action: 'deleted', source: p.source });
                return { ok: true, message: (p.displayName || key) + ' removed.' };
            }
            const b = builtinList.find(x => x.bundled && F.packKey(x.packId, x.version) === key);
            if (b && bundledDir && fs.existsSync(path.join(bundledDir, b.packId, b.version))) {
                reg.bundledDisabled[key] = true;
                writeRegistry(reg);
                audit('TRANSLATION_PACK_REMOVED', { pack: key, action: 'disabled', source: 'bundled' });
                return { ok: true, message: b.displayName + ' turned off. It is included with VIPER, so it stays on disk — use Restore to turn it back on.' };
            }
            return { ok: false, code: 'NOT_FOUND', error: 'No such pack: ' + key };
        });
    }

    function restore(key) {
        return serialize(async () => {
            const reg = readRegistry();
            if (!reg.bundledDisabled[key]) return { ok: false, code: 'NOT_FOUND', error: 'Nothing to restore for ' + key + '.' };
            delete reg.bundledDisabled[key];
            writeRegistry(reg);
            audit('TRANSLATION_PACK_RESTORED', { pack: key, source: 'bundled' });
            return { ok: true, message: 'Turned back on.' };
        });
    }

    // ── load support ──────────────────────────────────────────────
    /**
     * The verified, enabled pack for src → tgt (highest version; an installed
     * copy wins a tie with the bundled one). Returns what the worker needs:
     * absolute file paths, the manifest, and the expected manifest SHA-256
     * from the built-in list (the worker re-checks everything).
     */
    async function resolveForLoad(src, tgt) {
        const { packs } = await list();
        const cands = packs.filter(p => p.enabled && p.src === src && p.tgt === tgt)
            .sort((a, b) => F.compareVersions(b.version, a.version) || (a.source === 'bundled') - (b.source === 'bundled'));
        const p = cands[0];
        if (!p) return null;
        const manifest = JSON.parse(fs.readFileSync(path.join(p.dir, 'manifest.json'), 'utf8'));
        const b = builtinFor(p.packId, p.version);
        const files = {};
        for (const [type, rel] of Object.entries(manifest.config.files)) files[type] = path.join(p.dir, ...rel.split('/'));
        const hashes = {};
        for (const f of manifest.files) hashes[f.path] = f.sha256;
        return {
            key: p.key, packId: p.packId, version: p.version, src: p.src, tgt: p.tgt, dir: p.dir,
            expectedManifestSha256: b.manifestSha256, manifestPath: path.join(p.dir, 'manifest.json'),
            config: manifest.config, files, hashes, modelVersion: manifest.model.version,
        };
    }

    function markInUse(key) { inUse.set(key, (inUse.get(key) || 0) + 1); }
    function release(key) {
        const n = (inUse.get(key) || 0) - 1;
        if (n > 0) inUse.set(key, n); else inUse.delete(key);
    }

    async function languages() {
        const { packs } = await list();
        const seen = new Map();
        for (const p of packs) if (p.enabled) seen.set(p.src + '>' + p.tgt, { src: p.src, tgt: p.tgt, displayName: p.displayName, key: p.key });
        return [...seen.values()];
    }

    /** LICENSE + NOTICE text of a verified pack (for the Licenses area). */
    async function licenseText(key) {
        const { packs } = await list();
        const p = packs.find(x => x.key === key && x.dir);
        if (!p) return null;
        const read = (n) => { try { return fs.readFileSync(path.join(p.dir, n), 'utf8'); } catch (_) { return ''; } };
        return { key, displayName: p.displayName, licenses: p.licenses, license: read('LICENSE'), notice: read('NOTICE') };
    }

    function init() {
        try {
            fs.mkdirSync(rootDir, { recursive: true });
            for (const n of fs.readdirSync(rootDir)) {
                if (n.startsWith('.staging-')) { try { rmInsideRoot(path.join(rootDir, n)); } catch (_) {} }
            }
            const dl = path.join(rootDir, '.downloads');
            if (fs.existsSync(dl)) for (const n of fs.readdirSync(dl)) { try { fs.rmSync(path.join(dl, n), { force: true }); } catch (_) {} }
        } catch (e) { log('language packs init: ' + e.message); }
    }

    return {
        init, list, installFromFile, download, remove, restore, resolveForLoad,
        markInUse, release, languages, licenseText,
        get rootDir() { return rootDir; }, get bundledDir() { return bundledDir; },
    };
}

module.exports = { createPackManager, PackError, STATUS_TEXT, NETWORK_CODES };
