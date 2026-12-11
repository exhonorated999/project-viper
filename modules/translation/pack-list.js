/**
 * The list of language packs this VIPER build accepts, and the translation
 * engine it ships with.
 *
 * This list is compiled into VIPER on purpose. A pack is accepted only when
 * its id, version and SHA-256 are here. VIPER never reads expected hashes from
 * a file beside the pack, from inside the pack, or from the download server.
 * Adding a language (or a new version of a pack) means a VIPER update that
 * adds a line here — run scripts/build-language-pack.js and paste what it
 * prints.
 *
 *   sha256          SHA-256 of the .vlpack file (checked on install)
 *   manifestSha256  SHA-256 of its manifest.json (checked every time an
 *                   installed or bundled pack is listed or loaded; the
 *                   manifest in turn holds the SHA-256 of every model file)
 *   bundled         true = shipped inside the installer (Included with VIPER)
 *   file            file name on the language-packs download release
 */
'use strict';

const ENGINE = Object.freeze({
    id: 'bergamot-wasm',
    version: '0.6.0',
    name: 'Bergamot translator (Mozilla Firefox Translations)',
    license: 'MPL-2.0',
    // Firefox's build of bergamot-translator v0.6.0 (revision eea6e5a8),
    // with Firefox's unmodified JavaScript glue. See engine/bergamot/moz.yaml.
    files: Object.freeze({
        wasm: { path: 'bergamot/bergamot-translator.wasm', sha256: 'a3a89d9ad0a4ed8f27bf3e403701b23f5709816f6376438503f2fa5b0182c2dc' },
        glue: { path: 'bergamot/bergamot-translator.js', sha256: 'faff1ef6285b0d26f01787776fd49299dfb756ecb9688aa990c250e66797b47d' },
    }),
});

// Packs are published as assets on the project's GitHub release "language-packs"
// (the same way the Whisper and OSINT engines are published). The download is a
// plain GET of the pack file: no case data, no identifiers.
const DOWNLOAD_BASE = 'https://github.com/exhonorated999/project-viper/releases/download/language-packs/';

const BUILTIN_PACKS = Object.freeze([
    Object.freeze({
        packId: 'zh-Hans-en', version: '1.0.0', displayName: 'Chinese (Simplified) → English',
        src: 'zh-Hans', tgt: 'en', modelVersion: '2.0', bundled: true,
        file: 'zh-Hans-en-1.0.0.vlpack', sizeBytes: 48998853,
        sha256: '2f125715362705df608975b0dec5f3064083ce2ca1e9cbf636030625518c2351',
        manifestSha256: '2d1da61838074a6211db11f03b65e6ddb7b4a2e24a41321a34b889e9f207dfce',
    }),
    Object.freeze({
        packId: 'zh-Hant-en', version: '1.0.0', displayName: 'Chinese (Traditional) → English',
        src: 'zh-Hant', tgt: 'en', modelVersion: '2.0', bundled: true,
        file: 'zh-Hant-en-1.0.0.vlpack', sizeBytes: 37271803,
        sha256: '72e1c8970585689c8c45125d7d98675e50899a378cd2324b7c83e2e772d2b8d0',
        manifestSha256: 'af6a25d66b4f92a017d9f65683e27b3ea16e811747bb3ddf1bfcab6226120216',
    }),
]);

module.exports = { ENGINE, DOWNLOAD_BASE, BUILTIN_PACKS };
