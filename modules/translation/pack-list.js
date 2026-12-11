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
// Page listing every pack file, for people fetching packs on another computer
// (Settings › Language packs › "Get packs for an offline computer").
const RELEASE_PAGE = 'https://github.com/exhonorated999/project-viper/releases/tag/language-packs';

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
    Object.freeze({
        packId: 'es-en', version: '1.0.0', displayName: 'Spanish → English',
        src: 'es', tgt: 'en', modelVersion: '2.0', bundled: true,
        file: 'es-en-1.0.0.vlpack', sizeBytes: 25710606,
        sha256: 'f5f6150699557fe3ebe7dfe9041fbdc52f478a3cd29cb72673cf75457d893526',
        manifestSha256: '5aec2850df99cd15441fb43ddd524b8fca6fd9c16ccd72ded5cac11780a678b9',
    }),
    Object.freeze({
        packId: 'ar-en', version: '1.0.0', displayName: 'Arabic → English',
        src: 'ar', tgt: 'en', modelVersion: '2.2', bundled: true,
        file: 'ar-en-1.0.0.vlpack', sizeBytes: 25367763,
        sha256: '5231fa84838243dc30f71f251d1cce70291d5df072706bbc04cd2b075c6c6767',
        manifestSha256: '1f9ff6beefccd6e2cf141e256feebf82a6fb35df16df96245eea03b7fbaf4d2d',
    }),
    // ── Download only (GitHub release "language-packs") ──
    Object.freeze({
        packId: 'vi-en', version: '1.0.0', displayName: 'Vietnamese → English',
        src: 'vi', tgt: 'en', modelVersion: '1.0', bundled: false,
        file: 'vi-en-1.0.0.vlpack', sizeBytes: 14940274,
        sha256: 'd6caa2f3bee584c99c4a8331bb0a1fea7e2abfef4094c01c9d023669cc5d7906',
        manifestSha256: '8b06329113448acfbeb8bac99785321c3c7469525275b8fe22b6ca34b2475bfa',
    }),
    Object.freeze({
        packId: 'ru-en', version: '1.0.0', displayName: 'Russian → English',
        src: 'ru', tgt: 'en', modelVersion: '2.1', bundled: false,
        file: 'ru-en-1.0.0.vlpack', sizeBytes: 24769373,
        sha256: '553fa39c07e1401eca40ff10be75ebd9441f05d22f71479eaf90d554c875222a',
        manifestSha256: '943446308bc34dea7d8411f659f351ba0726a53e1b439a5b9a8f7ca18f3cea0f',
    }),
    Object.freeze({
        packId: 'ko-en', version: '1.0.0', displayName: 'Korean → English',
        src: 'ko', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'ko-en-1.0.0.vlpack', sizeBytes: 47058188,
        sha256: '8ba31d666650fd04f30db27ce482a19f3265f1124a47e8a6b501c434ddf6c1da',
        manifestSha256: '5283e590bacd5bd5783d2755fb6ee85c20d1b172d1434c9e9b5d55b9ccd5c6a6',
    }),
    Object.freeze({
        packId: 'ja-en', version: '1.0.0', displayName: 'Japanese → English',
        src: 'ja', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'ja-en-1.0.0.vlpack', sizeBytes: 47451641,
        sha256: 'c7016b9bc1394582e0d67d2554fc8cfaea57f7a78559672dd4876623857a9bb3',
        manifestSha256: '738990a10507a8a1ba2af422c6e3ae705a9635c8ee94bccc6bb0f3cbaea75246',
    }),
    Object.freeze({
        packId: 'pt-en', version: '1.0.0', displayName: 'Portuguese → English',
        src: 'pt', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'pt-en-1.0.0.vlpack', sizeBytes: 24926313,
        sha256: '45559fa40032ebba0e6d1b4efa4519ea5c0653c39c09bcf95a923d4d37984f9b',
        manifestSha256: 'fef5bb66a538b3721e365bad1b67a3c2ca1f7ee11465a36b9007bb227ceb1e49',
    }),
    Object.freeze({
        packId: 'fr-en', version: '1.0.0', displayName: 'French → English',
        src: 'fr', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'fr-en-1.0.0.vlpack', sizeBytes: 25686807,
        sha256: '757b776993c1900e94145e4997bfbaa25c6108abb060cef3acd908ffe1a13387',
        manifestSha256: '051f6181c7d152b5f43446ff09b5ab9b0ad44349f1d882a54db2b28e4067b854',
    }),
    Object.freeze({
        packId: 'fa-en', version: '1.0.0', displayName: 'Persian (Farsi) → English',
        src: 'fa', tgt: 'en', modelVersion: '1.0', bundled: false,
        file: 'fa-en-1.0.0.vlpack', sizeBytes: 15204586,
        sha256: '429883f9d3f108bebcbe38b60ccc751a12641217491a12f5c827fe6c5a2e9806',
        manifestSha256: 'b31cfbb95dab733567e85832e4d78d597398722a8ba67203938d7ce4048b8db0',
    }),
    Object.freeze({
        packId: 'hi-en', version: '1.0.0', displayName: 'Hindi → English',
        src: 'hi', tgt: 'en', modelVersion: '1.0', bundled: false,
        file: 'hi-en-1.0.0.vlpack', sizeBytes: 15199044,
        sha256: 'eb8ab447c1827fffd2d8d4b098e349a85675fdf3ceb9997ad058a0835bd718ae',
        manifestSha256: '608fa598a112806fc4a490b8df52f76ae8f0814ee3099f5229ef44775a974cba',
    }),
    Object.freeze({
        packId: 'ur-en', version: '1.0.0', displayName: 'Urdu → English',
        src: 'ur', tgt: 'en', modelVersion: '2.1', bundled: false,
        file: 'ur-en-1.0.0.vlpack', sizeBytes: 24534492,
        sha256: '51c6440a5fd3121d6a0b709429891259b75058da6479839c1667e5ec83b024df',
        manifestSha256: 'cb8b5d0a9f30f7d26972a8399bebf55236726d91416dd76202d4b77e3f8b7b58',
    }),
    Object.freeze({
        packId: 'tl-en', version: '1.0.0', displayName: 'Tagalog → English',
        src: 'tl', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'tl-en-1.0.0.vlpack', sizeBytes: 25473058,
        sha256: 'b7f19a6dd1cdf6ac34871e4f7c913a28a87f537550cea9842e7ae2ca4ccd6500',
        manifestSha256: '3410cbbd6e9338fed9887a93c84ffbc79d1f42ac6699f58a74b8cbf506f88b99',
    }),
    Object.freeze({
        packId: 'uk-en', version: '1.0.0', displayName: 'Ukrainian → English',
        src: 'uk', tgt: 'en', modelVersion: '1.1', bundled: false,
        file: 'uk-en-1.0.0.vlpack', sizeBytes: 14619421,
        sha256: 'b6fd5d1ff7436c2d5afd2b45f493291dfb1a2208ab90397665c72b92948f71b0',
        manifestSha256: '99c6eb03fbc198c826ca7b5474fc19e74d057ae9c62721d50ba66c578d2b56ea',
    }),
    Object.freeze({
        packId: 'tr-en', version: '1.0.0', displayName: 'Turkish → English',
        src: 'tr', tgt: 'en', modelVersion: '1.0', bundled: false,
        file: 'tr-en-1.0.0.vlpack', sizeBytes: 14816318,
        sha256: '75525640bc6b5bff0243f2983073fa7dc726c1f36687198f420278adb1ac3518',
        manifestSha256: 'd1a3c3877641d460e1075f29d3f05e488ea3b42676890db977822a723966fa40',
    }),
    Object.freeze({
        packId: 'th-en', version: '1.0.0', displayName: 'Thai → English',
        src: 'th', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'th-en-1.0.0.vlpack', sizeBytes: 25058316,
        sha256: '9e6cc0f08ae2cdbcd33990a3c4058d51a27a26d24d1799b5907369292ce3c071',
        manifestSha256: 'ef1d907651ac722bd138eb06a795edb33cc44868d3593f6c129337963fe0dbbd',
    }),
    Object.freeze({
        packId: 'de-en', version: '1.0.0', displayName: 'German → English',
        src: 'de', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'de-en-1.0.0.vlpack', sizeBytes: 24714150,
        sha256: '4bfc19a51d3b7928bc7c55adb75c02c5f2d7d53fcfe862b4ebae4d536f1cd34e',
        manifestSha256: '8c509826f990886170c6a4b559e121b2d0bdd4053f7f0b00d2e79ab53cca9a34',
    }),
    Object.freeze({
        packId: 'it-en', version: '1.0.0', displayName: 'Italian → English',
        src: 'it', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'it-en-1.0.0.vlpack', sizeBytes: 25702257,
        sha256: '6a21a23db8cc5c54baed14b997488f79155bb0c948c88d734deeaf18dd6f71e8',
        manifestSha256: '0e7075c9dc1bae141811b45ef29e2fe2b3a4be960ce21eeedc83b36bf7ae000b',
    }),
    Object.freeze({
        packId: 'pl-en', version: '1.0.0', displayName: 'Polish → English',
        src: 'pl', tgt: 'en', modelVersion: '2.0', bundled: false,
        file: 'pl-en-1.0.0.vlpack', sizeBytes: 24894643,
        sha256: 'a85c957b9789babc67854102ae48d7ea3bb3c448fe0df999e7bd11aebcc4b3b6',
        manifestSha256: 'f78e54b6be474538c8e135959081a4f2bf8d0d34fa2097faa057fd91704afa24',
    }),
]);

module.exports = { ENGINE, DOWNLOAD_BASE, RELEASE_PAGE, BUILTIN_PACKS };
