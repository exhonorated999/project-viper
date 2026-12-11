/**
 * Language Pack Manager — install checks, built-in hash list, bundled packs,
 * remove/restore, in-use blocking, download (same checks + offline hint).
 * Synthetic packs only (tiny fake model files); no network.
 * Run: node modules\translation\__tests__\pack-manager.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const StreamZip = require('node-stream-zip');
const AdmZip = require('adm-zip');
const F = require('../pack-format.js');
const { createPackManager } = require('../pack-manager.js');
const { makeDownloader } = require('../pack-download.js');
const { buildPack } = require('../../../scripts/build-language-pack.js');
const realList = require('../pack-list.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'vlpack-test-'));
const ENGINE = { id: 'bergamot-wasm', version: '0.6.0', name: 'Example engine', license: 'MPL-2.0' };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function pack(src, extra) {
    return buildPack(Object.assign({
        src, tgt: 'en', version: '1.0.0', displayName: 'Example ' + src,
        modelName: 'Example model', modelVersion: '2.0', createdAt: '2026-01-01T00:00:00.000Z',
        files: [
            { type: 'model', name: 'model.bin', buf: Buffer.from('example model bytes for ' + src) },
            { type: 'lex', name: 'lex.bin', buf: Buffer.from('example lex') },
            { type: 'vocab', name: 'vocab.spm', buf: Buffer.from('example vocab') },
        ],
    }, extra || {}));
}
const entryOf = (p, bundled) => ({
    packId: p.manifest.packId, version: p.manifest.version, displayName: p.manifest.displayName,
    src: p.manifest.src, tgt: p.manifest.tgt, modelVersion: '2.0', bundled: !!bundled,
    file: p.manifest.packId + '-' + p.manifest.version + '.vlpack', sizeBytes: p.buf.length,
    sha256: p.sha256, manifestSha256: p.manifestSha256,
});

let dirSeq = 0;
function setup(list, opts) {
    const o = opts || {};
    const base = path.join(TMP, 'm' + (++dirSeq));
    const events = [];
    const mgr = createPackManager({
        fs, path, crypto, StreamZip,
        rootDir: path.join(base, 'language-packs'),
        bundledDir: o.bundledDir || null,
        builtinList: list, engine: o.engine || ENGINE,
        user: () => 'example.user', now: () => new Date('2026-12-11T10:00:00Z'),
        audit: (ev, data) => events.push({ ev, data }),
        download: o.download || null, downloadBase: o.downloadBase || '',
    });
    mgr.init();
    return { mgr, events, base };
}
function writeFile(name, buf) { const p = path.join(TMP, name); fs.writeFileSync(p, buf); return p; }
function extractTo(p, dir) { new AdmZip(p.buf).extractAllTo(dir, true); }

(async () => {
    // ── format ──
    const good = pack('zh-Hans');
    ok('format: built manifest validates', F.validateManifest(good.manifest).ok);
    ok('format: bad pack id rejected', !F.validateManifest(Object.assign({}, good.manifest, { packId: 'xx' })).ok);
    ok('format: zip-slip path not allowed', !F.isAllowedPath('../evil') && !F.isAllowedPath('model/../x') && !F.isAllowedPath('model/sub/x') && F.isAllowedPath('model/a.bin'));
    ok('format: builder is deterministic', pack('zh-Hans').sha256 === good.sha256);
    ok('format: real pack list has no placeholder hashes', realList.BUILTIN_PACKS.every(b => /^[0-9a-f]{64}$/.test(b.sha256) && !/^0+$/.test(b.sha256) && /^[0-9a-f]{64}$/.test(b.manifestSha256) && b.sizeBytes > 0));
    {
        const keys = realList.BUILTIN_PACKS.map(b => b.packId + '@' + b.version);
        ok('pack list: unique keys + files', new Set(keys).size === keys.length && new Set(realList.BUILTIN_PACKS.map(b => b.file)).size === keys.length);
        ok('pack list: bundled = zh-Hans, zh-Hant, es, ar', realList.BUILTIN_PACKS.filter(b => b.bundled).map(b => b.src).sort().join(',') === 'ar,es,zh-Hans,zh-Hant');
        ok('pack list: all target English', realList.BUILTIN_PACKS.every(b => b.tgt === 'en'));
        ok('pack list: release page is the https language-packs tag', /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/tag\/language-packs$/.test(realList.RELEASE_PAGE) && realList.DOWNLOAD_BASE.startsWith('https://'));
    }

    // ── valid install from file ──
    {
        const { mgr, events, base } = setup([entryOf(good)]);
        const f = writeFile('good.vlpack', good.buf);
        const r = await mgr.installFromFile(f, { source: 'file' });
        ok('install: valid pack installs', r.ok, r);
        const l = await mgr.list();
        const p = l.packs.find(x => x.key === 'zh-Hans-en@1.0.0');
        ok('install: listed verified + enabled', p && p.status === 'verified' && p.enabled && p.statusText === 'Verified', p);
        ok('install: shows version, size, who, when', p && p.version === '1.0.0' && p.sizeBytes > 0 && p.installedBy === 'example.user' && p.installedAt === '2026-12-11T10:00:00.000Z' && p.source === 'file');
        ok('install: audit installed with hash', events.some(e => e.ev === 'TRANSLATION_PACK_INSTALLED' && e.data.pack === 'zh-Hans-en@1.0.0' && e.data.pack_sha256 === good.sha256));
        ok('install: files extracted under rootDir', fs.existsSync(path.join(base, 'language-packs', 'zh-Hans-en', '1.0.0', 'model', 'model.bin')));
        ok('install: no staging dir left', !fs.readdirSync(path.join(base, 'language-packs')).some(n => n.startsWith('.staging-')));
        ok('install: nothing available to download now', l.available.length === 0);
        ok('list: catalog has every built-in entry (no hashes/urls leaked)', Array.isArray(l.catalog) && l.catalog.length === 1 && l.catalog[0].key === 'zh-Hans-en@1.0.0' && l.catalog[0].file && l.catalog[0].sizeBytes > 0 && !('sha256' in l.catalog[0]) && !('url' in l.catalog[0]), l.catalog);

        const res = await mgr.resolveForLoad('zh-Hans', 'en');
        ok('load: resolves files + expected manifest hash from the built-in list', res && res.expectedManifestSha256 === good.manifestSha256 && fs.existsSync(res.files.model) && fs.existsSync(res.files.vocab) && res.hashes['model/model.bin'] === sha(Buffer.from('example model bytes for zh-Hans')), res);
        ok('load: no pack for another language', (await mgr.resolveForLoad('ja', 'en')) === null);

        // persisted
        const mgr2 = createPackManager({ fs, path, crypto, StreamZip, rootDir: path.join(base, 'language-packs'), builtinList: [entryOf(good)], engine: ENGINE });
        ok('registry: survives restart', (await mgr2.list()).packs.some(x => x.key === 'zh-Hans-en@1.0.0' && x.enabled));

        // tampered after install (file on disk changed)
        fs.writeFileSync(path.join(base, 'language-packs', 'zh-Hans-en', '1.0.0', 'model', 'model.bin'), Buffer.from('example model bytes for zh-HanX'));
        const l2 = await mgr.list();
        const p2 = l2.packs.find(x => x.key === 'zh-Hans-en@1.0.0');
        ok('installed tamper: listed as mismatch + disabled', p2 && p2.status === 'mismatch' && !p2.enabled && /model\/model\.bin/.test(p2.reason), p2);
        ok('installed tamper: not loadable', (await mgr.resolveForLoad('zh-Hans', 'en')) === null);
        ok('installed tamper: check failure audited once', events.filter(e => e.ev === 'TRANSLATION_PACK_CHECK_FAILED').length === 1 && (await mgr.list(), events.filter(e => e.ev === 'TRANSLATION_PACK_CHECK_FAILED').length === 1));
        ok('installed tamper: pack becomes available to download again', l2.available.some(a => a.key === 'zh-Hans-en@1.0.0'));
    }

    // ── tampered pack file (consistent manifest, different bytes) ──
    {
        const tampered = pack('zh-Hans', { files: [
            { type: 'model', name: 'model.bin', buf: Buffer.from('EXAMPLE MODEL BYTES CHANGED') },
            { type: 'lex', name: 'lex.bin', buf: Buffer.from('example lex') },
            { type: 'vocab', name: 'vocab.spm', buf: Buffer.from('example vocab') },
        ] });
        const { mgr, events, base } = setup([entryOf(good)]);
        const f = writeFile('tampered.vlpack', tampered.buf);
        // A hash file and a "pack list" beside the pack must be ignored.
        fs.writeFileSync(f + '.sha256', tampered.sha256 + '  tampered.vlpack\n');
        fs.writeFileSync(path.join(TMP, 'pack-list.json'), JSON.stringify([entryOf(tampered)]));
        fs.writeFileSync(path.join(TMP, 'SHA256SUMS'), tampered.sha256 + '  tampered.vlpack\n');
        const r = await mgr.installFromFile(f, { source: 'file' });
        ok('tampered: rejected with mismatch', !r.ok && r.status === 'mismatch' && /does not match the one built into VIPER/.test(r.error), r);
        ok('tampered: hash files beside the pack ignored', !r.ok);
        const l = await mgr.list();
        const p = l.packs.find(x => x.status === 'mismatch');
        ok('tampered: listed disabled with reason + re-import', p && !p.enabled && p.reason && p.canReimport && p.canDismiss && p.fileName === 'tampered.vlpack', p);
        ok('tampered: nothing extracted', !fs.existsSync(path.join(base, 'language-packs', 'zh-Hans-en')));
        ok('tampered: audited', events.some(e => e.ev === 'TRANSLATION_PACK_CHECK_FAILED' && e.data.status === 'mismatch'));
        // dismiss
        const d = await mgr.remove(p.key);
        ok('dismiss: failed entry removed', d.ok && !(await mgr.list()).packs.some(x => x.key === p.key));
        // re-import good file at same path replaces the failed entry
        await mgr.installFromFile(f, { source: 'file' });
        fs.writeFileSync(f, good.buf);
        const r2 = await mgr.installFromFile(f, { source: 'file' });
        const l2 = await mgr.list();
        ok('re-import: good copy verifies and replaces the failed entry', r2.ok && l2.packs.length === 1 && l2.packs[0].enabled, l2.packs);
    }

    // ── file inside the pack changed but manifest left as it was ──
    {
        const t2 = pack('zh-Hans', { files: [
            { type: 'model', name: 'model.bin', buf: Buffer.from('example model bytes for zh-HanX') },   // same size, other bytes
            { type: 'lex', name: 'lex.bin', buf: Buffer.from('example lex') },
            { type: 'vocab', name: 'vocab.spm', buf: Buffer.from('example vocab') },
        ], manifestPatch: (m) => { m.files[0].sha256 = good.manifest.files[0].sha256; } });
        const { mgr } = setup([entryOf(good)]);
        const r = await mgr.installFromFile(writeFile('t2.vlpack', t2.buf));
        ok('file hash: changed model file → mismatch naming the file', !r.ok && r.status === 'mismatch' && /model\/model\.bin/.test(r.error), r);
    }

    // ── unknown pack ──
    {
        const ja = pack('ja');
        const { mgr } = setup([entryOf(good)]);
        const r = await mgr.installFromFile(writeFile('ja.vlpack', ja.buf));
        ok('unknown: not on built-in list → unknown', !r.ok && r.status === 'unknown' && /not on the list/.test(r.error), r);
        const p = (await mgr.list()).packs[0];
        ok('unknown: listed disabled with reason', p && p.status === 'unknown' && !p.enabled && p.packId === 'ja-en');
    }

    // ── wrong engine version / id ──
    {
        const newer = pack('zh-Hans', { engineMinVersion: '9.0.0' });
        const { mgr } = setup([entryOf(newer)]);
        const r = await mgr.installFromFile(writeFile('newer.vlpack', newer.buf));
        ok('engine: newer engine required → disabled', !r.ok && r.status === 'engine' && /9\.0\.0/.test(r.error), r);
        const other = pack('zh-Hans', { engineId: 'other-engine' });
        const s2 = setup([entryOf(other)]);
        const r2 = await s2.mgr.installFromFile(writeFile('other.vlpack', other.buf));
        ok('engine: other engine id → disabled', !r2.ok && r2.status === 'engine', r2);
    }

    // ── structure ──
    {
        const { mgr } = setup([entryOf(good)]);
        const r = await mgr.installFromFile(writeFile('notzip.vlpack', Buffer.from('this is not a zip')));
        ok('structure: not a zip → invalid', !r.ok && r.status === 'invalid', r);
        const extra = pack('zh-Hans', { extra: [{ path: 'run.bat', buf: Buffer.from('echo example') }] });
        const r2 = await mgr.installFromFile(writeFile('extra.vlpack', extra.buf));
        ok('structure: unexpected file → invalid', !r2.ok && r2.status === 'invalid' && /run\.bat/.test(r2.error), r2);
        const unlisted = pack('zh-Hans', { extra: [{ path: 'model/unlisted.bin', buf: Buffer.from('x') }] });
        const r3 = await mgr.installFromFile(writeFile('unlisted.vlpack', unlisted.buf));
        ok('structure: model file not in manifest → invalid', !r3.ok && r3.status === 'invalid', r3);
        const nolic = pack('zh-Hans', { manifestPatch: (m) => { m.licenses = []; } });
        const r4 = await mgr.installFromFile(writeFile('nolic.vlpack', nolic.buf));
        ok('structure: manifest schema failure → invalid', !r4.ok && r4.status === 'invalid' && /licen/.test(r4.error), r4);
        const r5 = await mgr.installFromFile(path.join(TMP, 'does-not-exist.vlpack'));
        ok('structure: missing file → error, no crash', !r5.ok);
    }

    // ── remove during a job ──
    {
        const { mgr, events, base } = setup([entryOf(good)]);
        await mgr.installFromFile(writeFile('good2.vlpack', good.buf));
        mgr.markInUse('zh-Hans-en@1.0.0');
        const r = await mgr.remove('zh-Hans-en@1.0.0');
        ok('in use: remove blocked', !r.ok && r.code === 'IN_USE', r);
        ok('in use: list shows inUse', (await mgr.list()).packs[0].inUse === true);
        mgr.release('zh-Hans-en@1.0.0');
        const r2 = await mgr.remove('zh-Hans-en@1.0.0');
        ok('in use: remove after release works', r2.ok && !fs.existsSync(path.join(base, 'language-packs', 'zh-Hans-en', '1.0.0')), r2);
        ok('remove: audited with user via audit layer', events.some(e => e.ev === 'TRANSLATION_PACK_REMOVED' && e.data.pack === 'zh-Hans-en@1.0.0' && e.data.action === 'deleted'));
        ok('remove: gone from list', (await mgr.list()).packs.length === 0);
    }

    // ── bundled packs ──
    {
        const hant = pack('zh-Hant');
        const bundledDir = path.join(TMP, 'bundled');
        extractTo(good, path.join(bundledDir, 'zh-Hans-en', '1.0.0'));
        extractTo(hant, path.join(bundledDir, 'zh-Hant-en', '1.0.0'));
        const { mgr, events } = setup([entryOf(good, true), entryOf(hant, true)], { bundledDir });
        let l = await mgr.list();
        ok('bundled: both ready with no download', l.packs.length === 2 && l.packs.every(p => p.source === 'bundled' && p.enabled && p.status === 'verified'), l.packs);
        ok('bundled: nothing to download', l.available.length === 0 && l.summary.ready === 2);
        const r = await mgr.remove('zh-Hant-en@1.0.0');
        l = await mgr.list();
        const h = l.packs.find(p => p.key === 'zh-Hant-en@1.0.0');
        ok('bundled: remove turns it off, offers restore', r.ok && h.disabledByUser && !h.enabled && h.canRestore && !h.canRemove);
        ok('bundled: files stay on disk', fs.existsSync(path.join(bundledDir, 'zh-Hant-en', '1.0.0', 'manifest.json')));
        ok('bundled: off → not loadable', (await mgr.resolveForLoad('zh-Hant', 'en')) === null);
        const rs = await mgr.restore('zh-Hant-en@1.0.0');
        ok('bundled: restore turns it on', rs.ok && (await mgr.list()).packs.find(p => p.key === 'zh-Hant-en@1.0.0').enabled);
        ok('bundled: removal + restore audited', events.some(e => e.ev === 'TRANSLATION_PACK_REMOVED' && e.data.action === 'disabled') && events.some(e => e.ev === 'TRANSLATION_PACK_RESTORED'));
        const again = await mgr.installFromFile(writeFile('good3.vlpack', good.buf));
        ok('bundled: installing the same pack says already included', again.ok && again.already, again);
        fs.appendFileSync(path.join(bundledDir, 'zh-Hant-en', '1.0.0', 'model', 'vocab.spm'), 'x');
        const t = (await mgr.list()).packs.find(p => p.key === 'zh-Hant-en@1.0.0');
        ok('bundled: tampered bundled file → mismatch, disabled', t.status === 'mismatch' && !t.enabled, t);
        fs.writeFileSync(path.join(bundledDir, 'zh-Hant-en', '1.0.0', 'manifest.json'), JSON.stringify(Object.assign({}, hant.manifest, { displayName: 'changed' })));
        const t2 = (await mgr.list()).packs.find(p => p.key === 'zh-Hant-en@1.0.0');
        ok('bundled: changed manifest → mismatch vs built-in list', t2.status === 'mismatch' && /manifest\.json/.test(t2.reason), t2);
    }

    // ── download: same checks, offline hint ──
    {
        const tampered = pack('zh-Hans', { displayName: 'changed name' });
        let serve = tampered.buf, urls = [];
        const fake = async (url, dest, o) => { urls.push(url); o.onProgress && o.onProgress({ received: serve.length, total: serve.length }); fs.writeFileSync(dest, serve); };
        const { mgr, events, base } = setup([entryOf(good)], { download: fake, downloadBase: 'https://example.invalid/releases/download/language-packs/' });
        const r = await mgr.download('zh-Hans-en@1.0.0');
        ok('download: tampered download → mismatch (same checks)', !r.ok && r.status === 'mismatch', r);
        ok('download: url is base + file name only', urls[0] === 'https://example.invalid/releases/download/language-packs/zh-Hans-en-1.0.0.vlpack');
        const failed = (await mgr.list()).packs.find(p => p.status === 'mismatch');
        ok('download: failed download listed with source download, no re-import path', failed && failed.source === 'download' && !failed.canReimport, failed);
        serve = good.buf;
        const r2 = await mgr.download('zh-Hans-en@1.0.0');
        const p = (await mgr.list()).packs.find(x => x.key === 'zh-Hans-en@1.0.0');
        ok('download: good download verifies', r2.ok && p && p.enabled && p.source === 'download', r2);
        ok('download: temp files cleaned', fs.readdirSync(path.join(base, 'language-packs', '.downloads')).length === 0);
        ok('download: unknown key refused', (await mgr.download('xx-en@1.0.0')).code === 'UNKNOWN');

        const offline = async () => { const e = new Error('getaddrinfo ENOTFOUND example.invalid'); e.code = 'ENOTFOUND'; throw e; };
        const s2 = setup([entryOf(good)], { download: offline, downloadBase: 'https://example.invalid/dl/' });
        const r3 = await s2.mgr.download('zh-Hans-en@1.0.0');
        ok('offline: OFFLINE code', !r3.ok && r3.code === 'OFFLINE', r3);
        ok('offline: hint says Install from file and names the file + url', /Install from file/.test(r3.hint) && /zh-Hans-en-1\.0\.0\.vlpack/.test(r3.hint) && /https:\/\/example\.invalid\/dl\//.test(r3.hint), r3.hint);
        ok('offline: audited', s2.events.some(e => e.ev === 'TRANSLATION_PACK_DOWNLOAD_FAILED' && e.data.code === 'OFFLINE'));
        ok('offline: nothing listed as installed', (await s2.mgr.list()).packs.length === 0);

        const ac = new AbortController();
        const slow = (url, dest, o) => new Promise((_, rej) => { o.signal.addEventListener('abort', () => { const e = new Error('cancelled'); e.code = 'CANCELLED'; rej(e); }); });
        const s3 = setup([entryOf(good)], { download: slow, downloadBase: 'https://example.invalid/dl/' });
        const pr = s3.mgr.download('zh-Hans-en@1.0.0', { signal: ac.signal });
        ac.abort();
        ok('download: cancel', (await pr).code === 'CANCELLED');
        const s4 = setup([entryOf(good)]);
        ok('download: no downloader → install-from-file message', (await s4.mgr.download('zh-Hans-en@1.0.0')).code === 'UNAVAILABLE');
    }

    // ── downloader (no real network: stubbed https) ──
    {
        const { EventEmitter } = require('events');
        const offlineHttps = { get: () => { const req = new EventEmitter(); req.setTimeout = () => {}; req.destroy = () => {}; setImmediate(() => { const e = new Error('getaddrinfo ENOTFOUND'); e.code = 'ENOTFOUND'; req.emit('error', e); }); return req; } };
        const dl = makeDownloader({ https: offlineHttps, fs });
        let code = null;
        try { await dl('https://example.invalid/x.vlpack', path.join(TMP, 'x.part'), {}); } catch (e) { code = e.code; }
        ok('downloader: keeps ENOTFOUND code', code === 'ENOTFOUND', code);
        let code2 = null;
        try { await dl('http://example.invalid/x.vlpack', path.join(TMP, 'x.part'), {}); } catch (e) { code2 = e.code; }
        ok('downloader: refuses http', code2 === 'FAILED');
        let seenHeaders = null;
        const capHttps = { get: (u, o) => { seenHeaders = o.headers; const req = new EventEmitter(); req.setTimeout = () => {}; req.destroy = () => {}; setImmediate(() => { const e = new Error('x'); e.code = 'ECONNREFUSED'; req.emit('error', e); }); return req; } };
        try { await makeDownloader({ https: capHttps, fs })('https://example.invalid/x.vlpack', path.join(TMP, 'x.part'), {}); } catch (_) {}
        ok('downloader: sends no identifiers (generic UA, no cookie/auth)', seenHeaders && seenHeaders['User-Agent'] === 'VIPER-language-packs' && !Object.keys(seenHeaders).some(k => /cookie|authorization|license|x-/i.test(k)), seenHeaders);
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
