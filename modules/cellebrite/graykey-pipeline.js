/**
 * GrayKey (Magnet) — import pipeline pieces used by cellebrite-main.js.
 * ─────────────────────────────────────────────────────────────────────────
 * A GrayKey import runs through the SAME engine as a Cellebrite import
 * (same storage, same parsed/{surface}.json shapes, same UI). This module
 * holds the parts that differ:
 *
 *   scanGrayKeyZip(innerZip, detection)   → runScan()-shaped scan object
 *   parseIosSurfaces(extractedFiles, opts) → every iOS surface in one go
 *   appsFromPackagesXml(file, pkgs)        → Android apps when there is no
 *                                            Cellebrite InstalledAppsList.txt
 *   mergeSecondaryMessages(primary, secondary, label)
 *                                          → second mmssms.db copy merged in
 *   enrichMediaWithPhotos(media, photos)   → Photos.sqlite dates / GPS / flags
 *   linkAttachmentsToMedia(messages, media)→ message attachments → mediaId
 *
 * Pure functions apart from reading the already-extracted files. Never throws.
 */

const fs = require('fs');
const path = require('path');

const Extractor = require('./cellebrite-extractor');

function _err(e) { return (e && e.message) ? e.message : String(e); }
function _read(p) { try { return p ? fs.readFileSync(p) : null; } catch (_) { return null; } }
function _file(extractedFiles, kind) { return (extractedFiles || []).find(f => f.kind === kind) || null; }
function _path(extractedFiles, kind) { const f = _file(extractedFiles, kind); return f ? f.destPath : null; }

/**
 * Scan a GrayKey file-system zip and return the same shape runScan() returns
 * for a Cellebrite bundle, so the rest of the import is shared.
 */
async function scanGrayKeyZip(innerZip, detection, opts = {}) {
    const det = detection || {};
    if (!innerZip || !fs.existsSync(innerZip)) return { success: false, error: 'GrayKey file-system zip not found' };
    let size = 0;
    try { size = fs.statSync(innerZip).size; } catch (_) {}
    const scan = await Extractor.scanZipTargets(innerZip, { security: opts.security || null });
    if (!scan.success) return { success: false, error: (scan.errors || [])[0] || 'could not read the GrayKey zip' };
    const zip = {
        name: path.basename(innerZip),
        path: innerZip,
        size,
        fileSystemName: 'GrayKey',
        entryCount: scan.entryCount,
        targets: scan.targets,
        dataDataPackages: scan.dataDataPackages,
        anyDataData: scan.anyDataData,
        errors: scan.errors,
    };
    const targetIndex = {};
    for (const t of zip.targets) {
        if (!targetIndex[t.kind]) targetIndex[t.kind] = [];
        targetIndex[t.kind].push({ zip: zip.name, path: t.path, size: t.size });
    }
    const targetSizeTotal = Object.values(targetIndex).flat().reduce((a, t) => a + (t.size || 0), 0);
    return {
        success: true,
        sourceTool: 'graykey',
        platform: det.platform || scan.platform || null,
        ufdxPath: null,
        parentDir: path.dirname(innerZip),
        bundleSize: size,
        ufdx: null,
        ufds: [],
        fileSystems: [],
        otherSiblings: [],
        zips: [zip],
        targetIndex,
        targetSizeTotal,
    };
}

/** The extraction block shown on the Device card for a GrayKey import. */
function grayKeyExtraction(det) {
    const d = det || {};
    const type = d.extractionType === 'bfu' ? 'Full file system (BFU)'
        : d.extractionType === 'full' ? 'Full file system' : 'File system';
    return {
        tool: 'GrayKey',
        version: null,
        date: null,
        examiner: null,
        caseNumber: null,
        evidenceNumber: null,
        type,
    };
}

/**
 * Parse every iOS surface from the files extractTargets() pulled out.
 * Returns { device, apps, contacts, calls, sms, accounts, wifi, locations,
 * photos } where each surface already has the parsed/{surface}.json shape.
 */
function parseIosSurfaces(extractedFiles, opts = {}) {
    // Required lazily: the parsers load better-sqlite3 on first use.
    const IosParser = require('./ios-parser');
    const IosDevice = require('./ios-device');
    const det = opts.detection || {};
    const out = {};

    // Device
    try {
        const r = IosDevice.buildIosDevice({
            systemVersion: _read(_path(extractedFiles, 'ios-sysversion')),
            dataArk: _read(_path(extractedFiles, 'ios-data-ark')),
            mobileGestalt: _read(_path(extractedFiles, 'ios-gestalt')),
            commcenter: _read(_path(extractedFiles, 'ios-commcenter')),
            commcenterDevice: _read(_path(extractedFiles, 'ios-commcenter-dev')),
        }, { deviceId: det.deviceId || '', extraction: grayKeyExtraction(det) });
        out.device = {
            device: r.device || { make: 'Apple', model: '', platform: 'ios', osName: 'iOS', imei: [], iccid: [] },
            extraction: r.extraction || grayKeyExtraction(det),
            buildProp: null,
            errors: r.errors || [],
        };
    } catch (e) {
        out.device = { device: { make: 'Apple', model: '', platform: 'ios', osName: 'iOS', imei: [], iccid: [] }, extraction: grayKeyExtraction(det), buildProp: null, errors: [_err(e)] };
    }

    // Apps — Info.plist / iTunesMetadata.plist pairs keyed by container GUID.
    try {
        const infoPlists = [];
        const itunesMetadata = [];
        for (const f of (extractedFiles || [])) {
            if (f.kind !== 'ios-app-info' && f.kind !== 'ios-app-meta') continue;
            const dir = path.basename(path.dirname(f.destPath));
            const buf = _read(f.destPath);
            if (!buf) continue;
            (f.kind === 'ios-app-info' ? infoPlists : itunesMetadata).push({ dir, buf });
        }
        const r = IosDevice.parseIosApps({ infoPlists, itunesMetadata, applicationStateDb: _path(extractedFiles, 'ios-appstate') });
        out.apps = { apps: r.apps || [], extras: r.extras || [], errors: r.errors || [] };
        if (!infoPlists.length) out.apps.errors.push('no app bundles found');
    } catch (e) { out.apps = { apps: [], extras: [], errors: [_err(e)] }; }

    // Contacts
    const ab = _path(extractedFiles, 'ios-addressbook');
    if (ab) {
        try {
            const r = IosParser.parseIosAddressBook(ab);
            out.contacts = { contacts: r.success ? (r.data || []) : [], errors: r.errors || [], source: 'AddressBook.sqlitedb' };
        } catch (e) { out.contacts = { contacts: [], errors: [_err(e)] }; }
    } else out.contacts = { contacts: [], errors: ['no AddressBook.sqlitedb found'] };

    // Calls
    const ch = _path(extractedFiles, 'ios-callhistory');
    if (ch) {
        try {
            const r = IosParser.parseIosCallHistory(ch);
            out.calls = { calls: r.success ? (r.data || []) : [], errors: r.errors || [], source: 'CallHistory.storedata' };
        } catch (e) { out.calls = { calls: [], errors: [_err(e)] }; }
    } else out.calls = { calls: [], errors: ['no CallHistory.storedata found'] };

    // Messages (iMessage / SMS / RCS)
    const sms = _path(extractedFiles, 'ios-sms');
    if (sms) {
        try {
            const r = IosParser.parseIosSmsDb(sms);
            const messages = r.success ? (r.data || []) : [];
            messages.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
            const threads = (r.threads || []).map(t => ({ ...t, source: t.source || 'sms.db' }));
            threads.sort((a, b) => (b.latestTimestamp || 0) - (a.latestTimestamp || 0));
            out.sms = { messages, threads, sources: r.success ? ['sms.db'] : [], errors: r.errors || [] };
        } catch (e) { out.sms = { messages: [], threads: [], sources: [], errors: [_err(e)] }; }
    } else out.sms = { messages: [], threads: [], sources: [], errors: ['no sms.db found'] };

    // Accounts (types and user names only — never credentials)
    const acc = _path(extractedFiles, 'ios-accounts');
    if (acc) {
        try {
            const r = IosDevice.parseIosAccounts(acc);
            const f = _file(extractedFiles, 'ios-accounts');
            out.accounts = { accounts: r.success ? (r.data || []) : [], errors: r.errors || [], sourcePath: f ? f.srcPath : '' };
        } catch (e) { out.accounts = { accounts: [], errors: [_err(e)] }; }
    } else out.accounts = { accounts: [], errors: ['no Accounts3.sqlite found'] };

    // Wi-Fi (known networks; iOS keeps passwords in the keychain, never read)
    try {
        const kn = _file(extractedFiles, 'ios-wifi-known');
        const lg = _file(extractedFiles, 'ios-wifi-legacy');
        const r = IosDevice.parseIosWifi({ knownNetworks: _read(kn && kn.destPath), legacy: _read(lg && lg.destPath) });
        out.wifi = { networks: r.success ? (r.data || []) : [], errors: r.errors || [], sourcePath: (kn || lg || {}).srcPath || '' };
    } catch (e) { out.wifi = { networks: [], errors: [_err(e)] }; }

    // Locations (Significant Locations cache + learned visits)
    try {
        const localDb = _path(extractedFiles, 'ios-routined-local');
        const cacheDb = _path(extractedFiles, 'ios-routined-cache');
        if (localDb || cacheDb) {
            const r = IosDevice.parseIosLocations({ localDb, cacheDb });
            out.locations = { points: r.points || [], visits: r.visits || [], errors: r.errors || [], capped: (r.points || []).length >= (IosDevice.LOCATION_CAP || Infinity) };
        } else out.locations = { points: [], visits: [], errors: ['no location databases found'] };
    } catch (e) { out.locations = { points: [], visits: [], errors: [_err(e)] }; }

    // Photos.sqlite (used to enrich the media index)
    const ph = _path(extractedFiles, 'ios-photos');
    if (ph) {
        try {
            const r = IosDevice.parsePhotosSqlite(ph);
            out.photos = { data: r.data || {}, errors: r.errors || [] };
        } catch (e) { out.photos = { data: {}, errors: [_err(e)] }; }
    } else out.photos = { data: {}, errors: [] };

    return out;
}

/**
 * Android apps from data/system/packages.xml (plain or ABX), cross-checked
 * against the /data/data packages seen in the zip. Returns
 * { apps, extras, errors, source } or null when the file is unusable.
 */
function appsFromPackagesXml(file, dataDataPackages, Parser) {
    if (!file) return null;
    try {
        const AndroidPackages = require('./android-packages');
        const buf = fs.readFileSync(file);
        const r = AndroidPackages.parsePackagesXml(buf);
        if (!r.success || !(r.apps || []).length) return { apps: [], extras: [], errors: (r.errors || []).concat(['packages.xml listed no apps']), source: 'packages.xml' };
        const apps = r.apps.slice().sort((a, b) => String(a.packageName).localeCompare(String(b.packageName)));
        const cross = Parser && Parser.crossCheckAppsWithDataDir
            ? Parser.crossCheckAppsWithDataDir(apps, dataDataPackages || [])
            : { apps, extras: [] };
        return { apps: cross.apps, extras: cross.extras, errors: r.errors || [], source: 'packages.xml' };
    } catch (e) {
        return { apps: [], extras: [], errors: ['packages.xml: ' + _err(e)], source: 'packages.xml' };
    }
}

function _normAddr(s) { return String(s || '').replace(/[\s()\-]/g, '').replace(/^\+?1?(?=\d{10}$)/, '').replace(/^\+/, ''); }

/**
 * Merge messages parsed from a SECOND copy of the same SMS database (Samsung
 * keeps mmssms.db under both data/data and data/user_de; the two differ).
 * The two copies number their threads independently, so a secondary thread
 * is mapped onto the primary thread with the same address set, or given a
 * fresh id. Message ids from the secondary copy are prefixed so they never
 * collide. Duplicates are removed later by the caller's dedupe.
 */
function mergeSecondaryMessages(primary, secondary, label) {
    const tag = label || 'ce';
    const pMsgs = (primary && primary.messages) || [];
    const pThreads = (primary && primary.threads) || [];
    const sMsgs = (secondary && secondary.data) || [];
    const sThreads = (secondary && secondary.threads) || [];
    const keyOf = (addrs) => [...new Set((addrs || []).map(_normAddr).filter(Boolean))].sort().join('|');

    const byKey = new Map();
    let maxTid = 0;
    for (const t of pThreads) {
        if (typeof t.threadId === 'number' && t.threadId > maxTid) maxTid = t.threadId;
        const k = keyOf(t.addresses && t.addresses.length ? t.addresses : [t.address]);
        if (k && !byKey.has(k)) byKey.set(k, t.threadId);
    }
    for (const m of pMsgs) if (typeof m.threadId === 'number' && m.threadId > maxTid) maxTid = m.threadId;

    const tidMap = new Map();
    const newThreads = [];
    let next = Math.max(maxTid, 0) + 1000000;
    for (const t of sThreads) {
        if (t.threadId == null) continue;
        const k = keyOf(t.addresses && t.addresses.length ? t.addresses : [t.address]);
        if (k && byKey.has(k)) { tidMap.set(t.threadId, byKey.get(k)); continue; }
        const nid = next++;
        tidMap.set(t.threadId, nid);
        newThreads.push({ ...t, id: 't-' + nid, threadId: nid, source: secondary.sourceLabel || ('mmssms.db (' + tag + ')') });
        if (k) byKey.set(k, nid);
    }
    const messages = sMsgs.map(m => ({
        ...m,
        id: tag + '-' + m.id,
        threadId: m.threadId != null && tidMap.has(m.threadId) ? tidMap.get(m.threadId) : m.threadId,
        source: m.source || secondary.sourceLabel || ('mmssms.db (' + tag + ')'),
    }));
    return { messages, threads: newThreads };
}

/**
 * Refresh thread counts / latest snippet from the final (deduped) message
 * list, and drop threads that ended up with no messages. Only threads and
 * messages whose `source` passes `inFamily` are touched — other stores
 * (bugle_db) number their threads differently and pass through unchanged.
 */
function recountThreads(threads, messages, inFamily) {
    const fam = typeof inFamily === 'function' ? inFamily : () => true;
    const byTid = new Map();
    for (const m of messages || []) {
        if (m.threadId == null || !fam(m.source || '')) continue;
        const k = String(m.threadId);
        let s = byTid.get(k);
        if (!s) { s = { count: 0, latest: null, snippet: '', att: false }; byTid.set(k, s); }
        s.count++;
        if (s.latest == null || (m.timestamp || 0) > s.latest) { s.latest = m.timestamp || 0; s.snippet = String(m.body || m.subject || '').slice(0, 120); }
        if (m.attachments && m.attachments.length) s.att = true;
    }
    const out = [];
    const seen = new Set();
    for (const t of threads || []) {
        if (t.threadId == null || !fam(t.source || '')) { out.push(t); continue; }
        const k = String(t.threadId);
        const s = byTid.get(k);
        if (!s || seen.has(k)) continue;
        seen.add(k);
        out.push({ ...t, messageCount: s.count, latestTimestamp: s.latest, latestSnippet: s.snippet, hasAttachments: s.att || !!t.hasAttachments });
    }
    return out;
}

/**
 * Photos.sqlite → media items: the date the picture was taken, where, and
 * whether it was deleted (Recently Deleted) or hidden. EXIF values win when
 * the file had them; Photos fills the gaps.
 */
function enrichMediaWithPhotos(mediaResult, photosData) {
    const data = photosData || {};
    const keys = Object.keys(data);
    if (!mediaResult || !Array.isArray(mediaResult.items) || !keys.length) return 0;
    const lc = new Map(keys.map(k => [k.toLowerCase(), k]));
    let n = 0;
    for (const it of mediaResult.items) {
        const k = data[it.entryPath] ? it.entryPath : lc.get(String(it.entryPath || '').toLowerCase());
        const p = k ? data[k] : null;
        if (!p) continue;
        n++;
        if (!it.capturedAt && p.created) it.capturedAt = new Date(p.created).toISOString();
        if (!it.gps && p.lat != null && p.lng != null) it.gps = { lat: p.lat, lon: p.lng };
        if (!it.width && p.width) it.width = p.width;
        if (!it.height && p.height) it.height = p.height;
        if (p.trashed) it.trashed = true;
        if (p.hidden) it.hidden = true;
        if (p.favorite) it.favorite = true;
        it.photosLibrary = true;
    }
    return n;
}

/** Point message attachments at the media item holding the same file. */
function linkAttachmentsToMedia(messages, mediaResult) {
    const items = (mediaResult && mediaResult.items) || [];
    if (!items.length) return 0;
    const byPath = new Map();
    for (const it of items) if (it.entryPath) byPath.set(String(it.entryPath).toLowerCase(), it.id);
    let n = 0;
    for (const m of messages || []) {
        for (const a of (m.attachments || [])) {
            const p = String(a.dataPath || '').replace(/^\/+/, '').toLowerCase();
            const id = p && byPath.get(p);
            if (id) { a.mediaId = id; n++; }
        }
    }
    return n;
}

module.exports = {
    scanGrayKeyZip,
    grayKeyExtraction,
    parseIosSurfaces,
    appsFromPackagesXml,
    mergeSecondaryMessages,
    recountThreads,
    enrichMediaWithPhotos,
    linkAttachmentsToMedia,
};
