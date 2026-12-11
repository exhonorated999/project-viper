/**
 * Language pack file format (.vlpack) — shared by the Pack Manager (main
 * process), the pack-builder script and the tests.
 *
 * A .vlpack is a zip holding:
 *   manifest.json   pack id, version, languages, engine, model, licences and
 *                   the SHA-256 and size of every other file in the pack
 *   model/…         model, vocabulary and lexical shortlist files, unchanged
 *                   from upstream
 *   LICENSE         licence text (MPL-2.0 for the Mozilla models)
 *   NOTICE          upstream attribution
 *
 * The pack file itself is accepted only when its SHA-256 is in the list
 * compiled into VIPER (pack-list.js). Nothing in this file reads that list.
 * Schema: vlpack-manifest.schema.json (kept in step with validateManifest).
 */
'use strict';

const FORMAT = 'vlpack';
const FORMAT_VERSION = 1;
const PACK_EXT = '.vlpack';

const ID_RE = /^[a-z]{2,3}(-[A-Za-z]{4})?-[a-z]{2,3}(-[A-Za-z]{4})?$/;   // zh-Hans-en
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z]{4})?(-[A-Z]{2})?$/;              // BCP-47 subset: zh, zh-Hans, pt-BR
const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,3}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MODEL_FILE_RE = /^model\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const ROOT_FILES = ['LICENSE', 'NOTICE'];
const FILE_TYPES = ['model', 'lex', 'vocab', 'srcvocab', 'trgvocab'];
const MAX_FILES = 40;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB uncompressed

/** Compare dotted versions numerically. Returns -1, 0 or 1. */
function compareVersions(a, b) {
    const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

/** A path inside the pack that is allowed: manifest.json, LICENSE, NOTICE or model/<name>. */
function isAllowedPath(p) {
    const s = String(p || '');
    if (s === 'manifest.json' || ROOT_FILES.includes(s)) return true;
    if (s.includes('..') || s.includes('\\') || s.startsWith('/')) return false;
    return MODEL_FILE_RE.test(s);
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= (max || 200);

/**
 * Check a parsed manifest. Returns { ok: true } or { ok: false, error }.
 * The error text is shown to the investigator as the reason a pack is disabled.
 */
function validateManifest(m) {
    const bad = (why) => ({ ok: false, error: 'manifest.json: ' + why });
    if (!isObj(m)) return bad('not a JSON object');
    if (m.format !== FORMAT) return bad('format must be "vlpack"');
    if (m.formatVersion !== FORMAT_VERSION) return bad('formatVersion ' + JSON.stringify(m.formatVersion) + ' is not supported (expected ' + FORMAT_VERSION + ')');
    if (!isStr(m.packId, 40) || !ID_RE.test(m.packId)) return bad('packId is missing or not in the form src-tgt (for example zh-Hans-en)');
    if (!isStr(m.version, 20) || !VERSION_RE.test(m.version)) return bad('version is missing or not a dotted number');
    if (!isStr(m.displayName, 120)) return bad('displayName is missing');
    if (!isStr(m.src, 20) || !LANG_RE.test(m.src)) return bad('src is not a language tag');
    if (!isStr(m.tgt, 20) || !LANG_RE.test(m.tgt)) return bad('tgt is not a language tag');
    if (m.packId !== m.src + '-' + m.tgt) return bad('packId must equal src-tgt');
    if (!isObj(m.engine) || !isStr(m.engine.id, 40) || !isStr(m.engine.minVersion, 20) || !VERSION_RE.test(m.engine.minVersion)) return bad('engine.id and engine.minVersion are required');
    if (!isObj(m.model) || !isStr(m.model.name, 200) || !isStr(m.model.version, 20)) return bad('model.name and model.version are required');
    if (m.model.upstream != null && !isObj(m.model.upstream)) return bad('model.upstream must be an object');
    if (!Array.isArray(m.licenses) || !m.licenses.length || !m.licenses.every(l => isStr(l, 40))) return bad('licenses must list at least one licence id');
    if (!Array.isArray(m.files) || !m.files.length) return bad('files list is empty');
    if (m.files.length > MAX_FILES) return bad('too many files');
    const seen = new Set();
    let total = 0;
    for (const f of m.files) {
        if (!isObj(f) || !isStr(f.path, 140)) return bad('a files entry has no path');
        if (f.path === 'manifest.json' || !isAllowedPath(f.path)) return bad('file path not allowed: ' + f.path);
        if (seen.has(f.path)) return bad('file listed twice: ' + f.path);
        seen.add(f.path);
        if (!SHA_RE.test(String(f.sha256 || ''))) return bad('file has no SHA-256: ' + f.path);
        if (!Number.isSafeInteger(f.size) || f.size < 0) return bad('file has no size: ' + f.path);
        total += f.size;
    }
    if (total > MAX_TOTAL_BYTES) return bad('pack is larger than 1 GB');
    for (const r of ROOT_FILES) if (!seen.has(r)) return bad(r + ' is required');
    if (!isObj(m.config) || !isObj(m.config.files)) return bad('config.files is required');
    const types = Object.keys(m.config.files);
    if (!types.includes('model')) return bad('config.files.model is required');
    if (!types.includes('vocab') && !(types.includes('srcvocab') && types.includes('trgvocab'))) return bad('config.files needs vocab, or srcvocab and trgvocab');
    for (const t of types) {
        if (!FILE_TYPES.includes(t)) return bad('config.files has an unknown type: ' + t);
        if (!seen.has(m.config.files[t])) return bad('config.files.' + t + ' is not in the files list');
    }
    if (m.createdAt != null && !isStr(m.createdAt, 40)) return bad('createdAt must be text');
    return { ok: true };
}

/** "zh-Hans-en@2.0.0" — the key used for registry entries and in-use tracking. */
function packKey(packId, version) { return String(packId) + '@' + String(version); }

module.exports = {
    FORMAT, FORMAT_VERSION, PACK_EXT, FILE_TYPES, ROOT_FILES, MAX_TOTAL_BYTES,
    compareVersions, isAllowedPath, validateManifest, packKey,
};
