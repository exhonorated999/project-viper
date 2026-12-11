#!/usr/bin/env node
/**
 * Put the bundled language packs into build/language-packs/ before packaging
 * (electron-builder copies that folder to resources/language-packs).
 *
 *   node scripts/fetch-language-packs.js                 download from the language-packs release
 *   node scripts/fetch-language-packs.js --from <dir>    use .vlpack files already on disk
 *
 * Each pack goes through exactly the checks VIPER runs on install (zip
 * structure, manifest, file hashes, the SHA-256 compiled into pack-list.js,
 * engine version) and ends up extracted at
 * build/language-packs/<packId>/<version>/. Packs already there and intact
 * are left alone.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const StreamZip = require('node-stream-zip');
const { createPackManager } = require('../modules/translation/pack-manager.js');
const { makeDownloader } = require('../modules/translation/pack-download.js');
const { ENGINE, DOWNLOAD_BASE, BUILTIN_PACKS } = require('../modules/translation/pack-list.js');

const OUT = path.join(__dirname, '..', 'build', 'language-packs');

function arg(name) {
    const i = process.argv.indexOf('--' + name);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

(async () => {
    const from = arg('from');
    const bundled = BUILTIN_PACKS.filter(b => b.bundled);
    fs.mkdirSync(OUT, { recursive: true });

    // Already there and intact?
    const check = createPackManager({ fs, path, crypto, StreamZip, rootDir: path.join(OUT, '.check'), bundledDir: OUT, builtinList: BUILTIN_PACKS, engine: ENGINE });
    const have = new Set((await check.list()).packs.filter(p => p.source === 'bundled' && p.status === 'verified').map(p => p.key));
    try { fs.rmSync(path.join(OUT, '.check'), { recursive: true, force: true }); } catch (_) {}

    const mgr = createPackManager({
        fs, path, crypto, StreamZip, rootDir: OUT, bundledDir: null, builtinList: BUILTIN_PACKS, engine: ENGINE,
        user: () => 'build', download: makeDownloader({}), downloadBase: DOWNLOAD_BASE,
        audit: () => {}, log: (m) => console.log(m),
    });
    mgr.init();

    let failed = 0;
    for (const b of bundled) {
        const key = b.packId + '@' + b.version;
        if (have.has(key)) { console.log('ok   ' + key + '  already in build/language-packs'); continue; }
        let r;
        if (from) {
            const f = path.join(from, b.file);
            if (!fs.existsSync(f)) { console.log('FAIL ' + key + '  not found: ' + f); failed++; continue; }
            r = await mgr.installFromFile(f, { source: 'file' });
        } else {
            let last = 0;
            r = await mgr.download(key, { onProgress: ({ received, total }) => {
                const pct = total ? Math.floor(received * 100 / total) : 0;
                if (pct >= last + 10) { last = pct; process.stdout.write('  ' + key + ' ' + pct + '%\n'); }
            } });
        }
        if (r.ok) console.log('ok   ' + key + '  ' + (r.message || ''));
        else { console.log('FAIL ' + key + '  ' + (r.error || r.code) + (r.hint ? '\n     ' + r.hint : '')); failed++; }
    }
    // The registry is for installed packs on a user's machine, not for the bundle.
    for (const n of ['registry.json', '.downloads']) { try { fs.rmSync(path.join(OUT, n), { recursive: true, force: true }); } catch (_) {} }
    console.log(failed ? 'LANGUAGE-PACKS-FAILED ' + failed : 'LANGUAGE-PACKS-OK');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
