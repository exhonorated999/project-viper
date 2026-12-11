#!/usr/bin/env node
/**
 * Language pack builder (.vlpack) — run by the developer, never by VIPER.
 *
 *   node scripts/build-language-pack.js --src zh-Hans --model-version 2.0 --version 1.0.0 --out <dir>
 *        [--cache <dir>]       reuse already-downloaded model files (still hash-checked)
 *        [--records <file>]    use a saved Remote Settings record list instead of fetching it
 *        [--created <iso>]     fixed build time (makes the pack byte-for-byte repeatable)
 *
 * 1. Reads Mozilla's Remote Settings collection "translations-models" (the
 *    list Firefox itself uses) and picks the <src> → en records at the given
 *    model version.
 * 2. Downloads each file (or takes it from --cache) and checks its SHA-256
 *    against the hash Mozilla publishes for it. Any mismatch stops the build.
 * 3. Writes <out>/<packId>-<version>.vlpack: manifest.json, model/…, LICENSE
 *    (MPL-2.0, the licence of the models and the engine) and NOTICE.
 * 4. Prints the pack's SHA-256 and its manifest's SHA-256 — paste that line
 *    into modules/translation/pack-list.js. VIPER accepts no pack that is not
 *    listed there.
 *
 * The model files are put in the pack unchanged.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const F = require('../modules/translation/pack-format.js');

const BUILDER = { name: 'build-language-pack', version: '1.0.0' };
const RS = 'https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records';
const CDN = 'https://firefox-settings-attachments.cdn.mozilla.net/';
const MPL_PATH = path.join(__dirname, '..', 'modules', 'translation', 'engine', 'bergamot', 'LICENSE');
const NAMES = {
    'zh-Hans': 'Chinese (Simplified)', 'zh-Hant': 'Chinese (Traditional)', en: 'English',
    es: 'Spanish', ar: 'Arabic', vi: 'Vietnamese', ru: 'Russian', ko: 'Korean', ja: 'Japanese',
    pt: 'Portuguese', fr: 'French', fa: 'Persian (Farsi)', hi: 'Hindi', ur: 'Urdu', tl: 'Tagalog',
    uk: 'Ukrainian', tr: 'Turkish', th: 'Thai', de: 'German', it: 'Italian', pl: 'Polish',
};
const ENGINE_MIN = '0.6.0';
const FIXED_ZIP_TIME = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Build a .vlpack in memory.
 * opts: { src, tgt, version, displayName, modelName, modelVersion, architecture,
 *         engineId, engineMinVersion, licenses, licenseText, notice, createdAt,
 *         upstream: { source, records[] },
 *         files: [{ type, name, buf }] }   type = model | lex | vocab | srcvocab | trgvocab
 *         extra: [{ path, buf }]            (tests only — files outside the format)
 *         manifestPatch: fn(manifest)      (tests only)
 * Returns { buf, manifest, manifestBuf, sha256, manifestSha256 }.
 */
function buildPack(opts) {
    const o = opts || {};
    const packId = o.src + '-' + (o.tgt || 'en');
    const entries = [];
    const config = { files: {} };
    for (const f of o.files || []) {
        const p = 'model/' + f.name;
        entries.push({ path: p, buf: f.buf });
        config.files[f.type] = p;
    }
    entries.push({ path: 'LICENSE', buf: Buffer.from(o.licenseText || 'Mozilla Public License Version 2.0\n', 'utf8') });
    entries.push({ path: 'NOTICE', buf: Buffer.from(o.notice || 'Example notice.\n', 'utf8') });
    const manifest = {
        format: F.FORMAT,
        formatVersion: F.FORMAT_VERSION,
        packId,
        version: o.version || '1.0.0',
        displayName: o.displayName || packId,
        src: o.src,
        tgt: o.tgt || 'en',
        engine: { id: o.engineId || 'bergamot-wasm', minVersion: o.engineMinVersion || ENGINE_MIN },
        model: {
            name: o.modelName || 'Example model',
            version: o.modelVersion || '1.0',
            architecture: o.architecture || undefined,
            upstream: o.upstream || undefined,
        },
        licenses: o.licenses || ['MPL-2.0'],
        files: entries.map(e => ({ path: e.path, sha256: sha256(e.buf), size: e.buf.length })),
        config,
        createdAt: o.createdAt || new Date().toISOString(),
        builder: BUILDER,
    };
    if (typeof o.manifestPatch === 'function') o.manifestPatch(manifest);
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const zip = new AdmZip();
    const add = (p, buf) => { zip.addFile(p, buf); const e = zip.getEntry(p); if (e) e.header.time = FIXED_ZIP_TIME; };
    add('manifest.json', manifestBuf);
    for (const e of entries) add(e.path, e.buf);
    for (const e of o.extra || []) add(e.path, e.buf);
    const buf = zip.toBuffer();
    return { buf, manifest, manifestBuf, sha256: sha256(buf), manifestSha256: sha256(manifestBuf) };
}

function arg(name, def) {
    const i = process.argv.indexOf('--' + name);
    return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

async function getBuf(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return Buffer.from(await r.arrayBuffer());
}

async function main() {
    const src = arg('src');
    const tgt = arg('tgt', 'en');
    const modelVersion = arg('model-version');
    const version = arg('version', '1.0.0');
    const out = arg('out');
    const cache = arg('cache');
    if (!src || !modelVersion || !out) {
        console.error('usage: node scripts/build-language-pack.js --src zh-Hans --model-version 2.0 --version 1.0.0 --out <dir> [--cache <dir>] [--records <file>] [--created <iso>]');
        process.exit(2);
    }
    const recFile = arg('records');
    const all = recFile ? JSON.parse(fs.readFileSync(recFile, 'utf8')) : JSON.parse((await getBuf(RS)).toString('utf8')).data;
    const list = (Array.isArray(all) ? all : all.data || []).filter(r =>
        r && r.fromLang === src && r.toLang === tgt && r.version === modelVersion &&
        // Skip Android-only records (filter "OS == 'Android'"); desktop records
        // say "OS != 'Android' || ..." and must be kept.
        !/OS\s*==\s*['"]Android['"]/i.test(String(r.filter_expression || '')));
    const byType = {};
    for (const r of list) {
        if (byType[r.fileType]) throw new Error('More than one ' + r.fileType + ' record for ' + src + ' ' + modelVersion + ' — check the record list.');
        byType[r.fileType] = r;
    }
    if (!byType.model) throw new Error('No model record for ' + src + '→' + tgt + ' version ' + modelVersion + '.');
    const files = [];
    const records = [];
    for (const type of F.FILE_TYPES) {
        const r = byType[type];
        if (!r) continue;
        const name = r.attachment && r.attachment.filename || r.name;
        const want = String(r.attachment && r.attachment.hash || '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('Record ' + r.id + ' has no SHA-256.');
        let buf = null;
        const cached = cache ? path.join(cache, name) : null;
        if (cached && fs.existsSync(cached)) buf = fs.readFileSync(cached);
        else buf = await getBuf(CDN + r.attachment.location);
        const got = sha256(buf);
        if (got !== want) throw new Error(name + ': SHA-256 ' + got + ' does not match the upstream hash ' + want + '. Stopping.');
        console.log('ok  ' + type.padEnd(9) + name + '  ' + buf.length + ' bytes  upstream hash matches');
        files.push({ type, name, buf });
        records.push({ id: r.id, name, fileType: type, sha256: want });
    }
    const licenseText = fs.readFileSync(MPL_PATH, 'utf8');
    if (!/Mozilla Public License,? Version 2\.0/i.test(licenseText)) throw new Error('LICENSE source is not the MPL-2.0 text: ' + MPL_PATH);
    const displayName = (NAMES[src] || src) + ' → ' + (NAMES[tgt] || tgt);
    const arch = /2\.1/.test(modelVersion) ? 'base-memory' : 'base';
    const notice = [
        displayName + ' language pack for V.I.P.E.R.',
        '',
        'Model: Mozilla Firefox Translations ' + src + ' → ' + tgt + ', model version ' + modelVersion + ' (' + arch + ').',
        'The model files in model/ are unchanged from upstream. Each was checked against the SHA-256',
        'published in Mozilla Remote Settings (collection translations-models) when this pack was built.',
        '',
        'Copyright Mozilla Foundation and contributors. Licensed under the Mozilla Public License 2.0;',
        'see LICENSE. Source and training code: https://github.com/mozilla/translations',
        '',
        'Upstream records:',
        ...records.map(r => '  ' + r.fileType + '  ' + r.name + '  record ' + r.id + '  sha256 ' + r.sha256),
        '',
    ].join('\n');
    const pack = buildPack({
        src, tgt, version, displayName, files, licenseText, notice,
        modelName: 'Mozilla Firefox Translations ' + src + '-' + tgt, modelVersion, architecture: arch,
        upstream: { source: 'Mozilla Remote Settings: translations-models', records },
        createdAt: arg('created') || new Date().toISOString(),
    });
    const check = F.validateManifest(pack.manifest);
    if (!check.ok) throw new Error(check.error);
    fs.mkdirSync(out, { recursive: true });
    const file = pack.manifest.packId + '-' + version + F.PACK_EXT;
    fs.writeFileSync(path.join(out, file), pack.buf);
    console.log('\nwrote ' + path.join(out, file) + '  (' + pack.buf.length + ' bytes)');
    console.log('pack-list.js entry:');
    console.log(JSON.stringify({
        packId: pack.manifest.packId, version, displayName, src, tgt, modelVersion,
        file, sizeBytes: pack.buf.length, sha256: pack.sha256, manifestSha256: pack.manifestSha256,
    }));
}

if (require.main === module) {
    main().catch((e) => { console.error('FAILED: ' + (e && e.message || e)); process.exit(1); });
}

module.exports = { buildPack };
