/**
 * Cellebrite — Selective ZIP extraction
 * ─────────────────────────────────────────────────────────────────────────
 * Phase 1.2 — REAL implementation.
 *
 * Backed by modules/_shared/zip-reader.js which handles ZIP64 + streaming
 * from disk so the 48GB Pixel Fold dump never gets read into memory.
 *
 * Public surface:
 *   TARGET_FILES                  — declarative list of paths we care about
 *   matchTarget(entryPath)        — returns {kind, path} or null
 *   scanZipTargets(zipPath)       — walk central directory, NO extraction
 *   extractTargets(opts)          — selectively pull matched entries to disk
 *
 *   normalizeZipPath(p)           — internal helper exported for tests
 */

const fs = require('fs');
const path = require('path');
const { openZip } = require('../_shared/zip-reader');

// ─── Target list ────────────────────────────────────────────────────────
// Phase 1.2 ships: Device + Apps + Contacts → buildProp, contacts2 (+wal/shm).
// Other surfaces are still listed so Phase 1.3 picks them up automatically
// once the parsers land.
//
// IMPORTANT — wrapper prefixes:
//   Real Cellebrite zips wrap everything under a "Dump/" top-level segment
//   (per .ufd `ZIPLogicalPath=Dump`). We strip that wrapper in
//   normalizeZipPath() so the paths below remain AOSP-canonical.
//
// Each entry may declare `paths` (array of alternates) instead of a single
// `path` to handle Android-version drift (e.g. Wi-Fi store moved under
// apexdata/ in Android 13+; SMS DB lives in both data/data and data/user_de
// on modern Pixels).
const TARGET_FILES = [
    { kind: 'buildProp',     match: 'exact',  paths: ['system/build.prop'] },
    // Modern Android splits the properties across partitions; the system
    // copy often lacks ro.product.model. Read these only to fill gaps.
    { kind: 'buildProp-vendor',  match: 'exact', paths: ['vendor/build.prop'] },
    { kind: 'buildProp-product', match: 'exact', paths: ['product/etc/build.prop', 'product/build.prop'] },
    { kind: 'buildProp-odm',     match: 'exact', paths: ['odm/etc/build.prop', 'vendor/odm/etc/build.prop'] },

    // Samsung keeps contacts + call log in its own provider package
    // (com.samsung.android.providers.contacts) — listed as an alternate.
    { kind: 'contacts2',     match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/contacts2.db', 'data/data/com.samsung.android.providers.contacts/databases/contacts2.db'] },
    { kind: 'contacts2-wal', match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/contacts2.db-wal', 'data/data/com.samsung.android.providers.contacts/databases/contacts2.db-wal'] },
    { kind: 'contacts2-shm', match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/contacts2.db-shm', 'data/data/com.samsung.android.providers.contacts/databases/contacts2.db-shm'] },

    // Call log: lives in a separate calllog.db on Android 12+ (com.android.providers.contacts
    // owns BOTH contacts2.db and calllog.db). Legacy AOSP also had a `calls` table inside
    // contacts2.db itself, so parser falls back to contacts2.db when calllog.db is absent.
    { kind: 'calllog',       match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/calllog.db', 'data/data/com.samsung.android.providers.contacts/databases/calllog.db'] },
    { kind: 'calllog-wal',   match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/calllog.db-wal', 'data/data/com.samsung.android.providers.contacts/databases/calllog.db-wal'] },
    { kind: 'calllog-shm',   match: 'exact',  paths: ['data/data/com.android.providers.contacts/databases/calllog.db-shm', 'data/data/com.samsung.android.providers.contacts/databases/calllog.db-shm'] },

    // mmssms.db appears at BOTH data/user_de and data/data on modern phones,
    // and the two copies can hold DIFFERENT messages. Both are extracted
    // (mmssms = user_de, mmssms-ce = data/data) and both are parsed; the
    // import collapses duplicates.
    { kind: 'mmssms',        match: 'exact',  paths: ['data/user_de/0/com.android.providers.telephony/databases/mmssms.db'] },
    { kind: 'mmssms-wal',    match: 'exact',  paths: ['data/user_de/0/com.android.providers.telephony/databases/mmssms.db-wal'] },
    { kind: 'mmssms-shm',    match: 'exact',  paths: ['data/user_de/0/com.android.providers.telephony/databases/mmssms.db-shm'] },
    { kind: 'mmssms-ce',     match: 'exact',  paths: ['data/data/com.android.providers.telephony/databases/mmssms.db'] },
    { kind: 'mmssms-ce-wal', match: 'exact',  paths: ['data/data/com.android.providers.telephony/databases/mmssms.db-wal'] },
    { kind: 'mmssms-ce-shm', match: 'exact',  paths: ['data/data/com.android.providers.telephony/databases/mmssms.db-shm'] },

    // Installed packages (plain XML, or ABX binary XML on Android 12+). Used
    // when there is no Cellebrite InstalledAppsList.txt (GrayKey dumps).
    { kind: 'packagesXml',   match: 'exact',  paths: ['data/system/packages.xml'] },

    // Google Messages — bugle_db (Pixel & stock Android). Holds SMS, MMS, AND RCS.
    // On modern Android the package lives in BOTH data/user_de and data/data; prefer user_de.
    { kind: 'bugle',         match: 'exact',  paths: [
        'data/user_de/0/com.google.android.apps.messaging/databases/bugle_db',
        'data/data/com.google.android.apps.messaging/databases/bugle_db',
    ] },
    { kind: 'bugle-wal',     match: 'exact',  paths: [
        'data/user_de/0/com.google.android.apps.messaging/databases/bugle_db-wal',
        'data/data/com.google.android.apps.messaging/databases/bugle_db-wal',
    ] },
    { kind: 'bugle-shm',     match: 'exact',  paths: [
        'data/user_de/0/com.google.android.apps.messaging/databases/bugle_db-shm',
        'data/data/com.google.android.apps.messaging/databases/bugle_db-shm',
    ] },

    { kind: 'accounts-ce',   match: 'exact',  paths: ['data/system_ce/0/accounts_ce.db'] },
    { kind: 'accounts-de',   match: 'exact',  paths: [
        'data/system_de/0/accounts_de.db',     // Android 13+
        'data/system/users/0/accounts.db',     // legacy
    ] },

    // Wi-Fi config store: under apexdata/ on Android 13+, under wifi/ on older.
    { kind: 'wifi-store',    match: 'exact',  paths: [
        'data/misc/apexdata/com.android.wifi/WifiConfigStore.xml',
        'data/misc_ce/0/apexdata/com.android.wifi/WifiConfigStore.xml',
        'data/misc/wifi/WifiConfigStore.xml',
    ] },
    { kind: 'wifi-soft',     match: 'exact',  paths: [
        'data/misc/apexdata/com.android.wifi/WifiConfigStoreSoftAp.xml',
        'data/misc/wifi/softap.conf',
    ] },

    // Chromium-based browsers (Chrome, Samsung Internet, Edge, Brave …):
    // History database + journals, one per app and profile.
    { kind: 'browser-history', match: 'regex', multi: true,
      re: /^data\/data\/([^/]+)\/(app_chrome|app_sbrowser)\/(Default|Profile \d+)\/History(-wal|-shm|-journal)?$/,
      dest: (m) => path.join('appdata', 'android', m[1], m[3].replace(/\s+/g, '_'), 'History' + (m[4] || '')) },

    // Instagram direct messages.
    ...['', '-wal', '-shm', '-journal'].map(sfx => ({ kind: 'instagram-direct' + sfx, match: 'exact',
        paths: ['data/data/com.instagram.android/databases/direct.db' + sfx] })),

    // Launcher icon cache (app icons for the Installed apps list):
    // Samsung One UI Icon.db, Launcher3 / Pixel app_icons.db.
    { kind: 'launcher-icons', match: 'regex', multi: true,
      re: /^data\/data\/([^/]*launcher[^/]*)\/databases\/(Icon\.db|app_icons\.db)(-wal|-shm|-journal)?$/i,
      dest: (m) => path.join('appdata', 'android', 'launcher', m[1], m[2] + (m[3] || '')) },

    { kind: 'mms-parts',     match: 'prefix', paths: [
        'data/user_de/0/com.android.providers.telephony/app_parts/',
        'data/data/com.android.providers.telephony/app_parts/',
    ] },

    // ── iOS (GrayKey full file system) ────────────────────────────────
    // Paths are after normalizeZipPath (leading "/" stripped). Each SQLite
    // database is pulled with its -wal / -shm so recent rows are read.
    ...iosDb('ios-sms',          'private/var/mobile/Library/SMS/sms.db'),
    ...iosDb('ios-addressbook',  'private/var/mobile/Library/AddressBook/AddressBook.sqlitedb'),
    ...iosDb('ios-callhistory',  'private/var/mobile/Library/CallHistoryDB/CallHistory.storedata'),
    ...iosDb('ios-accounts',     'private/var/mobile/Library/Accounts/Accounts3.sqlite'),
    ...iosDb('ios-photos',       'private/var/mobile/Media/PhotoData/Photos.sqlite'),
    ...iosDb('ios-appstate',     'private/var/mobile/Library/FrontBoard/applicationState.db'),
    ...iosDb('ios-routined-local', 'private/var/mobile/Library/Caches/com.apple.routined/Local.sqlite'),
    ...iosDb('ios-routined-cache', 'private/var/mobile/Library/Caches/com.apple.routined/Cache.sqlite'),
    ...iosDb('ios-safari-history',   'private/var/mobile/Library/Safari/History.db'),
    ...iosDb('ios-safari-bookmarks', 'private/var/mobile/Library/Safari/Bookmarks.db'),
    { kind: 'ios-chrome-history', match: 'regex', multi: true,
      re: /^private\/var\/mobile\/Containers\/Data\/Application\/([0-9A-Fa-f-]{36})\/Library\/Application Support\/Google\/Chrome\/(Default|Profile \d+)\/History(-wal|-shm|-journal)?$/,
      dest: (m) => path.join('appdata', 'ios', m[1], m[2].replace(/\s+/g, '_'), 'History' + (m[3] || '')) },
    // Device activity (CoreDuet knowledge store), Notes, Maps history.
    ...iosDb('ios-knowledgec', 'private/var/mobile/Library/CoreDuet/Knowledge/knowledgeC.db'),
    { kind: 'ios-notes', match: 'regex', multi: true,
      re: /^private\/var\/mobile\/(?:Containers\/Shared\/AppGroup\/([0-9A-Fa-f-]{36})|Library\/Notes)\/NoteStore\.sqlite(-wal|-shm|-journal)?$/,
      dest: (m) => path.join('appdata', 'ios', 'notes', m[1] || 'Library', 'NoteStore.sqlite' + (m[2] || '')) },
    { kind: 'ios-maps-sync', match: 'regex', multi: true,
      re: /^private\/var\/mobile\/Containers\/Shared\/AppGroup\/([0-9A-Fa-f-]{36})\/Maps\/(MapsSync_[0-9.]+)(-wal|-shm|-journal)?$/,
      dest: (m) => path.join('appdata', 'ios', 'maps', m[1], m[2] + (m[3] || '')) },
    { kind: 'ios-wifi-known',    match: 'exact', paths: ['private/var/preferences/com.apple.wifi.known-networks.plist'] },
    { kind: 'ios-wifi-legacy',   match: 'exact', paths: ['private/var/preferences/SystemConfiguration/com.apple.wifi.plist'] },
    { kind: 'ios-sysversion',    match: 'exact', paths: ['System/Library/CoreServices/SystemVersion.plist'] },
    { kind: 'ios-data-ark',      match: 'exact', paths: ['private/var/root/Library/Lockdown/data_ark.plist'] },
    { kind: 'ios-commcenter',    match: 'exact', paths: ['private/var/wireless/Library/Preferences/com.apple.commcenter.plist'] },
    { kind: 'ios-commcenter-dev', match: 'exact', paths: ['private/var/wireless/Library/Preferences/com.apple.commcenter.device_specific_nobackup.plist'] },
    { kind: 'ios-gestalt',       match: 'regex', re: /^private\/var\/containers\/Shared\/SystemGroup\/[^/]+\/Library\/Caches\/com\.apple\.MobileGestalt\.plist$/,
      dest: () => 'ios/com.apple.MobileGestalt.plist' },
    // App bundles: one Info.plist + iTunesMetadata.plist per container.
    { kind: 'ios-app-info',      match: 'regex', multi: true, re: /^private\/var\/containers\/Bundle\/Application\/([0-9A-Fa-f-]{36})\/[^/]+\.app\/Info\.plist$/,
      dest: (m) => path.join('ios', 'apps', m[1], 'Info.plist') },
    { kind: 'ios-app-meta',      match: 'regex', multi: true, re: /^private\/var\/containers\/Bundle\/Application\/([0-9A-Fa-f-]{36})\/iTunesMetadata\.plist$/,
      dest: (m) => path.join('ios', 'apps', m[1], 'iTunesMetadata.plist') },
    // App icons inside each bundle (Xcode-generated AppIcon*.png).
    { kind: 'ios-app-icon',      match: 'regex', multi: true, re: /^private\/var\/containers\/Bundle\/Application\/([0-9A-Fa-f-]{36})\/[^/]+\.app\/(AppIcon[^/]*\.png)$/,
      dest: (m) => path.join('ios', 'apps', m[1], 'icons', m[2]) },
];

function iosDb(kind, p) {
    return ['', '-wal', '-shm'].map(sfx => ({ kind: kind + sfx, match: 'exact', paths: [p + sfx] }));
}

// Kinds that can match MANY entries (kept as a list, never deduped).
const MULTI_KINDS = new Set(['mms-parts', 'ios-app-info', 'ios-app-meta', 'browser-history', 'ios-chrome-history', 'launcher-icons', 'ios-app-icon', 'ios-notes', 'ios-maps-sync']);

// Filename used inside extracted/ for each kind. For 'mms-parts' prefix
// matches we preserve the relative path under 'mms_parts/'.
const KIND_TO_DEST = {
    'buildProp':     'build.prop',
    'contacts2':     'contacts2.db',
    'contacts2-wal': 'contacts2.db-wal',
    'contacts2-shm': 'contacts2.db-shm',
    'calllog':       'calllog.db',
    'calllog-wal':   'calllog.db-wal',
    'calllog-shm':   'calllog.db-shm',
    'mmssms':        'mmssms.db',
    'mmssms-wal':    'mmssms.db-wal',
    'mmssms-shm':    'mmssms.db-shm',
    'bugle':         'bugle_db',
    'bugle-wal':     'bugle_db-wal',
    'bugle-shm':     'bugle_db-shm',
    'accounts-ce':   'accounts_ce.db',
    'accounts-de':   'accounts.db',
    'wifi-store':    'WifiConfigStore.xml',
    'wifi-soft':     'softap.conf',
    'buildProp-vendor':  path.join('props', 'vendor.build.prop'),
    'buildProp-product': path.join('props', 'product.build.prop'),
    'buildProp-odm':     path.join('props', 'odm.build.prop'),
    'mmssms-ce':     path.join('ce', 'mmssms.db'),
    'mmssms-ce-wal': path.join('ce', 'mmssms.db-wal'),
    'mmssms-ce-shm': path.join('ce', 'mmssms.db-shm'),
    'packagesXml':   'packages.xml',
    'instagram-direct':         path.join('appdata', 'android', 'com.instagram.android', 'direct.db'),
    'instagram-direct-wal':     path.join('appdata', 'android', 'com.instagram.android', 'direct.db-wal'),
    'instagram-direct-shm':     path.join('appdata', 'android', 'com.instagram.android', 'direct.db-shm'),
    'instagram-direct-journal': path.join('appdata', 'android', 'com.instagram.android', 'direct.db-journal'),
    // 'mms-parts' → handled specially in destForEntry()
    // iOS kinds → ios/<basename of the matched path> (see _destFor)
};

function _destFor(kind, norm) {
    if (KIND_TO_DEST[kind]) return KIND_TO_DEST[kind];
    if (kind.startsWith('ios-')) return path.join('ios', norm.split('/').pop());
    return null;
}

// Kinds that we always extract in Phase 1.2 (rest deferred to 1.3+).
const PHASE_1_2_KINDS = new Set([
    'buildProp',
    'contacts2', 'contacts2-wal', 'contacts2-shm',
    'calllog', 'calllog-wal', 'calllog-shm',
    // Phase 1.3 surfaces — we extract DBs eagerly so 1.3 only adds parsers,
    // no re-extraction needed. (Selective extract is cheap; SQLite reads
    // are the expensive part.)
    'mmssms', 'mmssms-wal', 'mmssms-shm',
    'mmssms-ce', 'mmssms-ce-wal', 'mmssms-ce-shm',
    'buildProp-vendor', 'buildProp-product', 'buildProp-odm',
    'packagesXml',
    'bugle', 'bugle-wal', 'bugle-shm',
    'accounts-ce', 'accounts-de',
    'wifi-store', 'wifi-soft',
    'browser-history',
    'launcher-icons',
    'instagram-direct', 'instagram-direct-wal', 'instagram-direct-shm', 'instagram-direct-journal',
    // MMS parts deferred — those are binary blobs and Phase 1.2 doesn't
    // render SMS yet. Toggleable via opts.includeMmsParts.
]);

function normalizeZipPath(p, roots) {
    let s = String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
    // Strip a single leading wrapper segment if it's a known Cellebrite root.
    // Real UFED bundles wrap everything under "Dump/" per .ufd ZIPLogicalPath.
    // Also tolerate uppercase variants and "ROOT/" seen in some older formats,
    // and "filesystem1/" used by some GrayKey / iOS full file system exports.
    // `roots` (from detectZipRoots) maps a filesystemN wrapper to its mount
    // point, e.g. Cellebrite iOS full file system: filesystem2 = /private/var.
    const m = s.match(/^([^/]+)\/(.*)$/);
    if (m) {
        const seg = m[1].toLowerCase();
        if (seg === 'dump' || seg === 'root' || seg === 'physical' || seg === 'logical' || /^filesystem\d+$/.test(seg)) {
            s = m[2].replace(/^\/+/, '');
            if (roots && roots[seg] && s) s = roots[seg] + s;
        }
    }
    return s;
}

/**
 * Cellebrite iOS full file system zips split the phone into partitions:
 * filesystem1/ = the system volume (/), filesystem2/ = the data volume
 * mounted at /private/var (mobile/, containers/, root/, db/ ...). Work out
 * which filesystemN wrapper is the data volume so its entries normalize to
 * private/var/... like every other iOS source. Returns { filesystemN: prefix }.
 */
function detectZipRoots(names) {
    const data = new Set();
    const hasPrivate = new Set();
    for (const raw of names || []) {
        const n = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const m = /^(filesystem\d+)\/(.*)$/i.exec(n);
        if (!m) continue;
        const seg = m[1].toLowerCase();
        const rest = m[2];
        if (rest.startsWith('private/var/')) hasPrivate.add(seg);
        else if (rest.startsWith('mobile/Library/') || rest.startsWith('mobile/Containers/') || rest.startsWith('containers/Bundle/')) data.add(seg);
    }
    const roots = {};
    for (const seg of data) if (!hasPrivate.has(seg)) roots[seg] = 'private/var/';
    return roots;
}

function _entryNames(entries) {
    return (entries || []).map(e => e.entryName || e._name || '');
}

const WITHHELD_PATH_RE = /(^extra\/)|keychain|keystore|passcode/i;

// Every iOS kind is extracted (they are small, and only read once).
function isExtractKind(kind) {
    return PHASE_1_2_KINDS.has(kind) || String(kind).startsWith('ios-');
}

let _exactIndex = null;
function _exact() {
    if (_exactIndex) return _exactIndex;
    _exactIndex = new Map();
    for (const t of TARGET_FILES) {
        if (t.match !== 'exact') continue;
        const paths = t.paths || (t.path ? [t.path] : []);
        paths.forEach((p, i) => { if (!_exactIndex.has(p)) _exactIndex.set(p, { kind: t.kind, pathIndex: i }); });
    }
    return _exactIndex;
}

/**
 * Decide if a zip entry matches one of our targets. Returns {kind, path,
 * destSubpath, pathIndex} or null. destSubpath is relative to the extracted/
 * root. pathIndex is the position of the matched alternate in the kind's
 * `paths` array — lower = more preferred (used for dedup).
 */
function matchTarget(entryPath, roots) {
    const norm = normalizeZipPath(entryPath, roots);
    // Credentials are never opened: Cellebrite's extra/KeychainDump and any
    // keychain / keystore / passcode file stay inside the zip.
    if (WITHHELD_PATH_RE.test(norm)) return null;
    const hit = _exact().get(norm);
    if (hit) return { kind: hit.kind, path: norm, destSubpath: _destFor(hit.kind, norm), pathIndex: hit.pathIndex };
    for (const t of TARGET_FILES) {
        if (t.match === 'regex') {
            const m = t.re.exec(norm);
            if (m) return { kind: t.kind, path: norm, destSubpath: t.dest(m), pathIndex: 0 };
            continue;
        }
        if (t.match !== 'prefix') continue;
        const paths = t.paths || (t.path ? [t.path] : []);
        for (let i = 0; i < paths.length; i++) {
            const p = paths[i];
            if (norm.startsWith(p) && !norm.endsWith('/')) {
                const rel = norm.slice(p.length);
                return { kind: t.kind, path: norm, destSubpath: path.join('mms_parts', rel), pathIndex: i };
            }
        }
    }
    return null;
}

/**
 * Walk a zip's central directory and report which targets are present.
 * Does NOT extract anything. Used by scan-bundle.
 *
 * Returns:
 *   {
 *     success: true,
 *     entryCount: 12345,
 *     targets: [{kind, path, size}],
 *     anyDataData: true,            // saw at least one /data/data/* entry
 *     dataDataPackages: ['com.android.chrome', ...],
 *     errors: []
 *   }
 */
async function scanZipTargets(zipPath, opts = {}) {
    const security = opts.security || null;
    let reader = null;
    try {
        reader = await openZip(zipPath, { security, absoluteNames: true });
        const entries = reader.getEntries();
        // Per-kind best match (lowest pathIndex). Other matches recorded as alternates.
        const bestByKind = new Map(); // kind → {kind, path, destSubpath, size, pathIndex}
        const altsByKind = new Map(); // kind → [{path, size}, ...]
        const prefixHits = [];        // mms-parts / iOS app bundle entries (kept as-is)
        const pkgSet = new Set();
        let anyDataData = false;
        let iosHits = 0, androidHits = 0;
        const roots = detectZipRoots(_entryNames(entries));

        for (const e of entries) {
            const norm = normalizeZipPath(e.entryName || e._name, roots);
            if (iosHits + androidHits < 50) {
                if (norm.startsWith('private/var/mobile/')) iosHits++;
                else if (norm.startsWith('data/data/') || norm === 'system/build.prop') androidHits++;
            }
            const m = matchTarget(norm);
            if (m) {
                const rec = { kind: m.kind, path: m.path, destSubpath: m.destSubpath, size: e.size || 0, pathIndex: m.pathIndex };
                if (MULTI_KINDS.has(m.kind)) {
                    prefixHits.push(rec);
                } else {
                    const cur = bestByKind.get(m.kind);
                    if (!cur || m.pathIndex < cur.pathIndex) {
                        if (cur) {
                            const arr = altsByKind.get(m.kind) || [];
                            arr.push({ path: cur.path, size: cur.size });
                            altsByKind.set(m.kind, arr);
                        }
                        bestByKind.set(m.kind, rec);
                    } else {
                        const arr = altsByKind.get(m.kind) || [];
                        arr.push({ path: m.path, size: e.size || 0 });
                        altsByKind.set(m.kind, arr);
                    }
                }
            }
            // Detect /data/data/<pkg>/ packages for app cross-check.
            // Note: prefix is post-Dump/-strip (normalizeZipPath).
            if (norm.startsWith('data/data/')) {
                anyDataData = true;
                const rest = norm.slice('data/data/'.length);
                const slash = rest.indexOf('/');
                if (slash > 0) {
                    const pkg = rest.slice(0, slash);
                    if (pkg && !pkg.includes(' ')) pkgSet.add(pkg);
                }
            }
        }

        const targets = [...bestByKind.values()].map(t => {
            const alts = altsByKind.get(t.kind);
            return alts && alts.length ? { ...t, alternates: alts } : t;
        }).concat(prefixHits);

        return {
            success: true,
            entryCount: entries.length,
            targets,
            anyDataData,
            dataDataPackages: [...pkgSet].sort(),
            platform: iosHits > androidHits ? 'ios' : (androidHits > 0 ? 'android' : null),
            errors: [],
        };
    } catch (e) {
        return {
            success: false,
            entryCount: 0,
            targets: [],
            anyDataData: false,
            dataDataPackages: [],
            errors: [e.message || String(e)],
        };
    } finally {
        if (reader) { try { reader.close(); } catch (_) {} }
    }
}

/**
 * Selectively extract matched targets from `zipPath` into `outDir`.
 *
 * opts:
 *   zipPath:        absolute path to FileSystem NN/*.zip
 *   outDir:         absolute path where files land (typically extracted/)
 *   security:       optional VIPER security helper (for VIPENC'd zips)
 *   includeMmsParts: boolean (default false)
 *   onProgress:     fn({stage, current, total, label, entry}) → void
 *   isCancelled:    fn() → boolean — polled between entries
 *
 * Returns:
 *   {
 *     success: true,
 *     extracted: [{kind, srcPath, destPath, size}],
 *     skipped:   [{kind, path, reason}],
 *     errors:    [{kind, path, error}],
 *     cancelled: false
 *   }
 */
async function extractTargets(opts) {
    const {
        zipPath,
        outDir,
        security = null,
        includeMmsParts = false,
        onProgress = null,
        isCancelled = null,
    } = opts;

    if (!zipPath || !fs.existsSync(zipPath)) {
        return { success: false, extracted: [], skipped: [], errors: [{ kind: 'init', path: zipPath, error: 'zipPath does not exist' }], cancelled: false };
    }
    fs.mkdirSync(outDir, { recursive: true });

    let reader = null;
    const extracted = [];
    const skipped = [];
    const errors = [];
    let cancelled = false;

    try {
        reader = await openZip(zipPath, { security, absoluteNames: true });
        const entries = reader.getEntries();

        // First pass: find matched targets we actually want.
        // For 'exact' targets, dedupe by kind — keep the entry with the
        // lowest pathIndex (most-preferred alternate) so the canonical
        // destSubpath isn't overwritten by a less-preferred copy.
        const bestByKind = new Map(); // kind → {entry, match, size}
        const queue = [];               // prefix-match (mms-parts) entries
        const roots = detectZipRoots(_entryNames(entries));
        for (const e of entries) {
            const norm = normalizeZipPath(e.entryName || e._name, roots);
            const m = matchTarget(norm);
            if (!m) continue;
            if (!isExtractKind(m.kind) && !(includeMmsParts && m.kind === 'mms-parts')) {
                skipped.push({ kind: m.kind, path: norm, reason: 'phase-deferred' });
                continue;
            }
            if (MULTI_KINDS.has(m.kind)) {
                queue.push({ entry: e, match: m, size: e.size || 0 });
                continue;
            }
            const cur = bestByKind.get(m.kind);
            if (!cur || m.pathIndex < cur.match.pathIndex) {
                if (cur) {
                    skipped.push({ kind: cur.match.kind, path: cur.match.path, reason: 'superseded-by-preferred-alternate' });
                }
                bestByKind.set(m.kind, { entry: e, match: m, size: e.size || 0 });
            } else {
                skipped.push({ kind: m.kind, path: norm, reason: 'superseded-by-preferred-alternate' });
            }
        }
        // A -wal/-shm journal only belongs to the database in the same
        // directory. If the preferred db came from one alternate package and
        // the journal from another, SQLite would replay the wrong log — drop it.
        for (const [kind, hit] of [...bestByKind.entries()]) {
            const jm = /^(.*)-(wal|shm)$/.exec(kind);
            if (!jm) continue;
            const base = bestByKind.get(jm[1]);
            const sameDir = base && path.posix.dirname(base.match.path) === path.posix.dirname(hit.match.path);
            if (!sameDir) {
                bestByKind.delete(kind);
                skipped.push({ kind, path: hit.match.path, reason: base ? 'journal-dir-mismatch' : 'journal-without-db' });
            }
        }
        // Order: deduped exact-match targets first (deterministic by kind),
        // then prefix-match queue (mms-parts).
        const dedupedQueue = [...bestByKind.values(), ...queue];
        const total = dedupedQueue.length;
        if (onProgress) onProgress({ stage: 'extracting', current: 0, total, label: `${total} target file(s) found` });

        for (let i = 0; i < dedupedQueue.length; i++) {
            if (isCancelled && isCancelled()) { cancelled = true; break; }
            const { entry, match, size } = dedupedQueue[i];
            const destPath = path.join(outDir, match.destSubpath);
            const relDest = path.relative(outDir, destPath);
            if (!relDest || relDest.startsWith('..') || path.isAbsolute(relDest)) {
                skipped.push({ kind: match.kind, path: match.path, reason: 'unsafe-destination' });
                continue;
            }
            try {
                fs.mkdirSync(path.dirname(destPath), { recursive: true });
                await reader.extractEntryToFile(entry, destPath);
                extracted.push({
                    kind: match.kind,
                    srcPath: match.path,
                    destPath,
                    size,
                });
                if (onProgress) {
                    onProgress({
                        stage: 'extracting',
                        current: i + 1,
                        total,
                        label: match.destSubpath,
                        entry: match.path,
                    });
                }
            } catch (e) {
                errors.push({ kind: match.kind, path: match.path, error: e.message || String(e) });
            }
        }

        return {
            success: !cancelled && errors.length === 0,
            extracted,
            skipped,
            errors,
            cancelled,
        };
    } catch (e) {
        return {
            success: false,
            extracted,
            skipped,
            errors: [{ kind: 'open', path: zipPath, error: e.message || String(e) }],
            cancelled,
        };
    } finally {
        if (reader) { try { reader.close(); } catch (_) {} }
    }
}

// ─── MEDIA INDEX (Phase 1.4 — additive, NEVER extracts to disk) ─────────
//
// We do NOT add media to TARGET_FILES because that would double disk usage
// for a 44 GB UFDR. Instead we walk the zip's central directory and record
// (zipPath, entryPath, size, mtime, crc32) for every media-shaped entry.
// Renderer reads bytes on demand via cellebrite-media-read IPC.
//
// Categorization is path-driven (cheap) — see categorizeByPath().

const MEDIA_PREFIXES = [
    // Primary user storage on modern Android (single-user UFDR)
    { category: 'camera',     prefix: 'data/media/0/DCIM/' },
    { category: 'screenshot', prefix: 'data/media/0/Pictures/Screenshots/' },
    { category: 'screenshot', prefix: 'data/media/0/DCIM/Screenshots/' },
    { category: 'picture',    prefix: 'data/media/0/Pictures/' },
    { category: 'movie',      prefix: 'data/media/0/Movies/' },
    { category: 'download',   prefix: 'data/media/0/Download/' },
    { category: 'recording',  prefix: 'data/media/0/Recordings/' },
    { category: 'recording',  prefix: 'data/media/0/Music/Recordings/' },
    { category: 'voice',      prefix: 'data/media/0/Audio/' },
    // Legacy paths (pre-scoped-storage)
    { category: 'camera',     prefix: 'storage/emulated/0/DCIM/' },
    { category: 'picture',    prefix: 'storage/emulated/0/Pictures/' },
    { category: 'movie',      prefix: 'storage/emulated/0/Movies/' },
    { category: 'download',   prefix: 'storage/emulated/0/Download/' },
    // iOS (GrayKey full file system). Paths are normalized without the
    // leading "/".
    { category: 'camera',     prefix: 'private/var/mobile/Media/DCIM/' },
    { category: 'picture',    prefix: 'private/var/mobile/Media/PhotoData/Mutations/' },
    // iCloud Photos: originals synced down to the phone live here, not in
    // DCIM (Photos.sqlite ZDIRECTORY "PhotoData/CPLAssets/groupNNN").
    { category: 'camera',     prefix: 'private/var/mobile/Media/PhotoData/CPLAssets/' },
    { category: 'attachment', prefix: 'private/var/mobile/Library/SMS/Attachments/' },
    { category: 'recording',  prefix: 'private/var/mobile/Media/Recordings/' },
    { category: 'voice',      prefix: 'private/var/mobile/Library/Voicemail/' },
];

// Extension → MIME and high-level type for routing in the UI.
const MEDIA_EXTS = {
    // images
    jpg:  { mime: 'image/jpeg',  type: 'image' },
    jpeg: { mime: 'image/jpeg',  type: 'image' },
    png:  { mime: 'image/png',   type: 'image' },
    webp: { mime: 'image/webp',  type: 'image' },
    gif:  { mime: 'image/gif',   type: 'image' },
    heic: { mime: 'image/heic',  type: 'image' },
    heif: { mime: 'image/heif',  type: 'image' },
    bmp:  { mime: 'image/bmp',   type: 'image' },
    // videos
    mp4:  { mime: 'video/mp4',          type: 'video' },
    m4v:  { mime: 'video/x-m4v',        type: 'video' },
    mov:  { mime: 'video/quicktime',    type: 'video' },
    '3gp':{ mime: 'video/3gpp',         type: 'video' },
    mkv:  { mime: 'video/x-matroska',   type: 'video' },
    webm: { mime: 'video/webm',         type: 'video' },
    avi:  { mime: 'video/x-msvideo',    type: 'video' },
    // audio
    mp3:  { mime: 'audio/mpeg',         type: 'audio' },
    m4a:  { mime: 'audio/mp4',          type: 'audio' },
    aac:  { mime: 'audio/aac',          type: 'audio' },
    wav:  { mime: 'audio/wav',          type: 'audio' },
    ogg:  { mime: 'audio/ogg',          type: 'audio' },
    amr:  { mime: 'audio/amr',          type: 'audio' },
    flac: { mime: 'audio/flac',         type: 'audio' },
    opus: { mime: 'audio/opus',         type: 'audio' },
};

function extOf(p) {
    const m = String(p || '').match(/\.([A-Za-z0-9]+)$/);
    return m ? m[1].toLowerCase() : '';
}

/**
 * Decide if an entry path is a media file we want to surface. Returns
 * {category, mime, type, ext, normPath} or null.
 *
 * Categorization is the longest-prefix match against MEDIA_PREFIXES so
 * "Pictures/Screenshots/" wins over plain "Pictures/".
 */
function matchMedia(entryPath, roots) {
    const norm = normalizeZipPath(entryPath, roots);
    if (!norm || norm.endsWith('/')) return null;
    const ext = extOf(norm);
    const mt = MEDIA_EXTS[ext];
    if (!mt) return null;

    let bestPrefixLen = -1;
    let bestCategory = null;
    for (const mp of MEDIA_PREFIXES) {
        if (norm.startsWith(mp.prefix) && mp.prefix.length > bestPrefixLen) {
            bestPrefixLen = mp.prefix.length;
            bestCategory = mp.category;
        }
    }
    if (!bestCategory) return null;
    return { category: bestCategory, mime: mt.mime, type: mt.type, ext, normPath: norm };
}

/**
 * Walk a zip's central directory and collect media entries WITHOUT
 * extracting. Cheap — read-only metadata. Returns:
 *   {
 *     success: true,
 *     count: 1234,
 *     totalBytes: 12345678,
 *     items: [{
 *       category, mime, type, ext,
 *       entryPath,    // canonical normalized path inside the inner zip
 *       rawEntryName, // EXACT zip entry name (preserves wrapper) — needed for re-open
 *       size,
 *       mtime,        // ms epoch (from zip mtime)
 *       crc32,
 *     }, ...],
 *     errors: []
 *   }
 *
 * Items are returned in central-directory order. Caller is responsible for
 * stable ordering / id assignment.
 */
async function indexMediaInZip(zipPath, opts = {}) {
    const security = opts.security || null;
    let reader = null;
    try {
        if (!zipPath || !fs.existsSync(zipPath)) {
            return { success: false, count: 0, totalBytes: 0, items: [], errors: [`zipPath does not exist: ${zipPath}`] };
        }
        reader = await openZip(zipPath, { security, absoluteNames: true });
        const entries = reader.getEntries();
        let items = [];
        let totalBytes = 0;
        const roots = detectZipRoots(_entryNames(entries));
        for (const e of entries) {
            const raw = e.entryName || e._name || '';
            const m = matchMedia(raw, roots);
            if (!m) continue;
            const sz = e.size || 0;
            items.push({
                category: m.category,
                mime: m.mime,
                type: m.type,
                ext: m.ext,
                entryPath: m.normPath,
                rawEntryName: raw,
                size: sz,
                mtime: e.time ? new Date(e.time).getTime() : null,
                crc32: e.crc != null ? (e.crc >>> 0) : null,
            });
            totalBytes += sz;
        }
        // Full file system exports (GrayKey) hold the same user storage under
        // both data/media/0/ and storage/emulated/0/. Keep one copy.
        const DATA_MEDIA = 'data/media/0/';
        const LEGACY = 'storage/emulated/0/';
        if (items.some(it => it.entryPath.startsWith(DATA_MEDIA))) {
            const have = new Set(items.filter(it => it.entryPath.startsWith(DATA_MEDIA)).map(it => it.entryPath.slice(DATA_MEDIA.length)));
            const before = items.length;
            items = items.filter(it => !(it.entryPath.startsWith(LEGACY) && have.has(it.entryPath.slice(LEGACY.length))));
            if (items.length !== before) totalBytes = items.reduce((s, it) => s + (it.size || 0), 0);
        }
        return { success: true, count: items.length, totalBytes, items, errors: [] };
    } catch (e) {
        return { success: false, count: 0, totalBytes: 0, items: [], errors: [e.message || String(e)] };
    } finally {
        if (reader) { try { reader.close(); } catch (_) {} }
    }
}

module.exports = {
    TARGET_FILES,
    KIND_TO_DEST,
    PHASE_1_2_KINDS,
    matchTarget,
    scanZipTargets,
    extractTargets,
    normalizeZipPath,
    detectZipRoots,
    MULTI_KINDS,
    isExtractKind,
    // Phase 1.4 — media
    MEDIA_PREFIXES,
    MEDIA_EXTS,
    matchMedia,
    indexMediaInZip,
};
