/**
 * iOS phone-extraction parsers (GrayKey / full-file-system iOS images).
 * ─────────────────────────────────────────────────────────────────────────
 * Output shapes deliberately match the Android (Cellebrite) parsers so the
 * same UI renders both platforms:
 *   parseIosAccounts    → [{ id, name, type, typeLabel, description, previousName, hasPassword, createdAt, active }]
 *   parseIosWifi        → [{ ssid, bssid, bssidHistory, security, hidden, status, autoConnect, creationTime, lastConnected, creatorName, preSharedKeyPresent }]
 *   parseIosApps        → { apps, extras } shaped like cellebrite parseInstalledAppsList rows
 *   buildIosDevice      → { device, extraction, buildProp }
 *   parseIosLocations   → { points, visits }
 *   parsePhotosSqlite   → { 'private/var/mobile/Media/<dir>/<file>': { created, lat, lng, … } }
 *
 * Every export returns { success, …, errors } and never throws.
 * Credentials are never read (no ZACCOUNTPROPERTY, no Apple ID / e-mail).
 * SQLite is opened read-only; better-sqlite3 is required lazily.
 */
'use strict';

const fs = require('fs');
const { parsePlist, appleDate } = require('../_shared/plist');

const LOCATION_CAP = 200000;

let _bsqlite = null;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'latin1');
function _sqlite() {
    if (_bsqlite) return _bsqlite;
    _bsqlite = require('better-sqlite3');
    return _bsqlite;
}

// ─── helpers ───────────────────────────────────────────────────────────

function _errMsg(e) { return (e && e.message) ? e.message : String(e); }

/** Parse a plist Buffer (binary or XML). null on any failure. */
function _plist(buf) {
    if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return null;
    try { return parsePlist(buf).value; } catch (_) { return null; }
}

/** String from a plist value (Buffer → utf8). Empty/whitespace → null. */
function _str(v) {
    if (v == null) return null;
    let s = null;
    if (Buffer.isBuffer(v)) s = v.toString('utf8');
    else if (typeof v === 'string') s = v;
    else if (typeof v === 'number' || typeof v === 'boolean') s = String(v);
    if (s == null) return null;
    s = s.replace(/\0+$/, '').trim();
    return s ? s : null;
}

function _isDict(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v) && v.__date === undefined && v.__uid === undefined;
}

/** Walk a plist value (bounded depth) and return the first string matching re. */
function _findString(v, re, depth) {
    depth = depth || 0;
    if (depth > 5 || v == null) return null;
    if (typeof v === 'string') return re.test(v) ? v : null;
    if (Array.isArray(v)) {
        for (const x of v) { const r = _findString(x, re, depth + 1); if (r) return r; }
        return null;
    }
    if (_isDict(v)) {
        for (const k of Object.keys(v)) { const r = _findString(v[k], re, depth + 1); if (r) return r; }
    }
    return null;
}

/** Collect every string value under a key matching keyRe (bounded). */
function _collectByKey(v, keyRe, out, depth) {
    depth = depth || 0;
    if (depth > 4 || v == null) return out;
    if (Array.isArray(v)) { for (const x of v) _collectByKey(x, keyRe, out, depth + 1); return out; }
    if (!_isDict(v)) return out;
    for (const k of Object.keys(v)) {
        const val = v[k];
        if (keyRe.test(k)) {
            const items = Array.isArray(val) ? val : [val];
            for (const it of items) { const s = _str(it); if (s) out.push(s); }
        } else {
            _collectByKey(val, keyRe, out, depth + 1);
        }
    }
    return out;
}

function _uniq(arr) { return [...new Set(arr)]; }

/**
 * IMEIs from device-specific commcenter: under `imeis`, each entry is a
 * {first, second} pair where `second` is the 15-digit IMEI. Plain strings are
 * accepted too. `imei_svns` (2-digit software versions) is deliberately not read.
 */
function _imeiValues(ccd) {
    const out = [];
    if (!_isDict(ccd)) return out;
    for (const k of Object.keys(ccd)) {
        if (!/^imeis?$/i.test(k)) continue;
        const items = Array.isArray(ccd[k]) ? ccd[k] : [ccd[k]];
        for (const it of items) {
            const candidates = _isDict(it) ? Object.values(it) : [it];
            for (const c of candidates) {
                const s = _str(c);
                if (s && /^\d{14,16}$/.test(s)) out.push(s);
            }
        }
    }
    return out;
}

/** Open a SQLite file read-only. Returns { db } or { error }. */
function _openRo(sqlitePath) {
    if (!sqlitePath || !fs.existsSync(sqlitePath)) return { error: 'db path missing: ' + (sqlitePath || '(none)') };
    try {
        const fd = fs.openSync(sqlitePath, 'r');
        const head = Buffer.alloc(16);
        const n = fs.readSync(fd, head, 0, 16, 0);
        fs.closeSync(fd);
        if (n < 16 || !head.equals(SQLITE_MAGIC)) return { error: 'db is encrypted or corrupt (no SQLite magic): ' + sqlitePath };
    } catch (e) {
        return { error: 'cannot read db: ' + _errMsg(e) };
    }
    try {
        const Sqlite = _sqlite();
        return { db: new Sqlite(sqlitePath, { readonly: true, fileMustExist: true }) };
    } catch (e) {
        return { error: 'cannot open db: ' + _errMsg(e) };
    }
}

function _hasTable(db, name) {
    try {
        return !!db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?`).get(name);
    } catch (_) { return false; }
}

function _cols(db, table) {
    try { return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(r => r.name)); }
    catch (_) { return new Set(); }
}

/** `tbl."COL" AS alias` when the column exists, else `NULL AS alias` (schema drift never throws). */
function _ref(cols, tbl, name, alias) {
    return cols.has(name) ? `${tbl}."${name}" AS ${alias || name}` : `NULL AS ${alias || name}`;
}

function _num(v) { return (typeof v === 'number' && isFinite(v)) ? v : null; }

// ─── Accounts (Accounts3.sqlite) ───────────────────────────────────────

function parseIosAccounts(sqlitePath) {
    const errors = [];
    const opened = _openRo(sqlitePath);
    if (opened.error) return { success: false, data: [], errors: [opened.error] };
    const db = opened.db;
    try {
        if (!_hasTable(db, 'ZACCOUNT')) return { success: true, data: [], errors: ['no ZACCOUNT table'] };
        const ac = _cols(db, 'ZACCOUNT');
        const tc = _hasTable(db, 'ZACCOUNTTYPE') ? _cols(db, 'ZACCOUNTTYPE') : new Set();
        const hasType = _hasTable(db, 'ZACCOUNTTYPE') && ac.has('ZACCOUNTTYPE');
        const sql = `SELECT a.Z_PK AS id,
                ${_ref(ac, 'a', 'ZUSERNAME')},
                ${_ref(ac, 'a', 'ZACCOUNTDESCRIPTION')},
                ${_ref(ac, 'a', 'ZDATE')},
                ${_ref(ac, 'a', 'ZACTIVE')},
                ${hasType ? _ref(tc, 't', 'ZIDENTIFIER', 'type') : 'NULL AS type'},
                ${hasType ? _ref(tc, 't', 'ZACCOUNTTYPEDESCRIPTION', 'typeLabel') : 'NULL AS typeLabel'}
            FROM ZACCOUNT a
            ${hasType ? 'LEFT JOIN ZACCOUNTTYPE t ON t.Z_PK = a.ZACCOUNTTYPE' : ''}`;
        const rows = db.prepare(sql).all();
        const out = rows.map(r => {
            const name = _str(r.ZUSERNAME) || _str(r.ZACCOUNTDESCRIPTION) || '';
            return {
                id: String(r.id),
                name,
                type: _str(r.type) || '',
                typeLabel: _str(r.typeLabel) || '',
                description: _str(r.ZACCOUNTDESCRIPTION) || '',
                previousName: '',
                hasPassword: false,
                createdAt: appleDate(r.ZDATE),
                active: r.ZACTIVE === 1 || r.ZACTIVE === true,
            };
        });
        out.sort((a, b) => (a.type || '').localeCompare(b.type || '') || (a.name || '').localeCompare(b.name || ''));
        return { success: true, data: out, errors };
    } catch (e) {
        return { success: false, data: [], errors: [_errMsg(e)] };
    } finally {
        try { db.close(); } catch (_) {}
    }
}

// ─── Wi-Fi (known-networks plist + legacy com.apple.wifi.plist) ─────────

const _SECURITY_MODE = { 0: 'NONE', 1: 'WEP', 2: 'WPA_PSK', 3: 'WPA_EAP', 4: 'SAE' };

function _securityLabel(v) {
    if (Array.isArray(v)) v = v.length ? v[0] : null;
    if (typeof v === 'number') return _SECURITY_MODE[v] || 'SECURITY_MODE_' + v;
    const s = _str(v);
    return s || 'UNKNOWN';
}

function _maxMs(list) {
    const vals = list.filter(v => v != null);
    return vals.length ? Math.max(...vals) : null;
}

function _knownNetworkRows(kn) {
    const out = [];
    for (const key of Object.keys(kn)) {
        const n = kn[key];
        if (!_isDict(n)) continue;
        const ssid = _str(n.SSID) || (key.startsWith('wifi.network.ssid.') ? key.slice('wifi.network.ssid.'.length) : '');
        if (!ssid) continue;
        const bssList = Array.isArray(n.BSSList) ? n.BSSList : [];
        const bssids = [];
        for (const b of bssList) {
            if (!_isDict(b)) continue;
            const bs = _str(b.BSSID) || _str(b.LEAKY_AP_BSSID);
            if (bs && !bssids.includes(bs)) bssids.push(bs);
        }
        const joined = [appleDate(n.JoinedBySystemAt), appleDate(n.JoinedByUserAt)];
        out.push({
            ssid,
            bssid: bssids[0] || '',
            bssidHistory: bssids,
            security: _securityLabel(n.SupportedSecurityTypes),
            hidden: typeof n.Hidden === 'boolean' ? n.Hidden : null,
            status: '',
            autoConnect: typeof n.AutoJoinDisabled === 'boolean' ? !n.AutoJoinDisabled : null,
            creationTime: appleDate(n.AddedAt),
            lastConnected: _maxMs(joined),
            creatorName: '',
            preSharedKeyPresent: false,
        });
    }
    return out;
}

function _legacyNetworkRows(lw) {
    const out = [];
    // The legacy store keeps its known-network array under a version-dependent key.
    const list = Object.keys(lw).map(k => lw[k]).find(v => Array.isArray(v) && v.some(x => _isDict(x) && x.SSID_STR !== undefined));
    if (!list) return out;
    for (const n of list) {
        if (!_isDict(n)) continue;
        const ssid = _str(n.SSID_STR);
        if (!ssid) continue;
        const bssid = _str(n.BSSID) || '';
        out.push({
            ssid,
            bssid,
            bssidHistory: bssid ? [bssid] : [],
            security: _securityLabel(n.SecurityMode),
            hidden: typeof n.Hidden === 'boolean' ? n.Hidden : null,
            status: '',
            autoConnect: null,
            creationTime: appleDate(n.AddedAt),
            lastConnected: appleDate(n.lastJoined),
            creatorName: '',
            preSharedKeyPresent: false,
        });
    }
    return out;
}

/**
 * @param {{knownNetworks: Buffer|null, legacy: Buffer|null}} inputs
 * Known-networks entries win over legacy entries with the same SSID.
 */
function parseIosWifi(inputs) {
    const errors = [];
    try {
        const inp = inputs || {};
        const kn = _plist(inp.knownNetworks);
        const lw = _plist(inp.legacy);
        if (!kn && !lw) return { success: true, data: [], errors: ['no wifi plists supplied'] };
        const bySsid = new Map();
        if (kn && _isDict(kn)) for (const r of _knownNetworkRows(kn)) bySsid.set(r.ssid, r);
        else if (inp.knownNetworks) errors.push('known-networks plist unreadable');
        if (lw && _isDict(lw)) for (const r of _legacyNetworkRows(lw)) if (!bySsid.has(r.ssid)) bySsid.set(r.ssid, r);
        else if (inp.legacy) errors.push('legacy wifi plist unreadable');
        const data = [...bySsid.values()].sort((a, b) => a.ssid.localeCompare(b.ssid));
        return { success: true, data, errors };
    } catch (e) {
        return { success: false, data: [], errors: [_errMsg(e)] };
    }
}

// ─── Apps (Info.plist + iTunesMetadata + applicationState.db) ──────────

function parseIosApps(input) {
    const errors = [];
    const infoPlists = Array.isArray((input || {}).infoPlists) ? input.infoPlists : [];
    const itunes = Array.isArray((input || {}).itunesMetadata) ? input.itunesMetadata : [];
    try {
        const metaByDir = new Map();
        for (const m of itunes) {
            const v = _plist(m && m.buf);
            if (!_isDict(v)) continue;
            const dl = _isDict(v['com.apple.iTunesStore.downloadInfo']) ? v['com.apple.iTunesStore.downloadInfo'] : {};
            // Only the purchase date is kept. accountInfo (Apple ID, DSID, e-mail) is never read.
            metaByDir.set(m.dir, { purchaseDate: appleDate(dl.purchaseDate !== undefined ? dl.purchaseDate : v.purchaseDate) });
        }
        const apps = [];
        const seen = new Set();
        for (const ip of infoPlists) {
            const v = _plist(ip && ip.buf);
            if (!_isDict(v)) { errors.push('unreadable Info.plist: ' + ((ip && ip.dir) || '?')); continue; }
            const pkg = _str(v.CFBundleIdentifier);
            if (!pkg || seen.has(pkg)) continue;
            seen.add(pkg);
            const meta = metaByDir.get(ip.dir);
            const name = _str(v.CFBundleDisplayName) || _str(v.CFBundleName) || pkg;
            apps.push({
                packageName: pkg,
                displayName: name,
                version: _str(v.CFBundleShortVersionString) || _str(v.CFBundleVersion) || '',
                installedAt: null,
                updatedAt: null,
                hasDataOnDisk: true,
                dataPath: '',
                purchaseDate: meta ? meta.purchaseDate : null,
                appleIdHash: null,
                installer: meta ? 'App Store' : '',
            });
        }
        const extras = [];
        if (input && input.applicationStateDb) {
            const opened = _openRo(input.applicationStateDb);
            if (opened.error) errors.push(opened.error);
            else {
                const db = opened.db;
                try {
                    if (!_hasTable(db, 'application_identifier_tab')) errors.push('no application_identifier_tab');
                    else {
                        const cols = _cols(db, 'application_identifier_tab');
                        if (!cols.has('application_identifier')) errors.push('application_identifier column missing');
                        else {
                            const rows = db.prepare('SELECT DISTINCT application_identifier AS pkg FROM application_identifier_tab').all();
                            for (const r of rows) {
                                const pkg = _str(r.pkg);
                                if (!pkg || seen.has(pkg)) continue;
                                seen.add(pkg);
                                extras.push({
                                    packageName: pkg,
                                    displayName: pkg,
                                    version: '',
                                    installedAt: '',
                                    updatedAt: '',
                                    hasDataOnDisk: true,
                                    dataPath: '',
                                    __extraOnDisk: true,
                                });
                            }
                        }
                    }
                } catch (e) {
                    errors.push(_errMsg(e));
                } finally {
                    try { db.close(); } catch (_) {}
                }
            }
        }
        apps.sort((a, b) => a.packageName.localeCompare(b.packageName));
        return { success: true, apps, extras, errors };
    } catch (e) {
        return { success: false, apps: [], extras: [], errors: [_errMsg(e)] };
    }
}

// ─── Device identity (SystemVersion, data_ark, MobileGestalt, commcenter) ─

// productType → marketing name. iPhone 11 through iPhone 16 families.
const IOS_PRODUCT_NAMES = {
    'iPhone12,1': 'iPhone 11',
    'iPhone12,3': 'iPhone 11 Pro',
    'iPhone12,5': 'iPhone 11 Pro Max',
    'iPhone12,8': 'iPhone SE (2nd gen)',
    'iPhone13,1': 'iPhone 12 mini',
    'iPhone13,2': 'iPhone 12',
    'iPhone13,3': 'iPhone 12 Pro',
    'iPhone13,4': 'iPhone 12 Pro Max',
    'iPhone14,2': 'iPhone 13 Pro',
    'iPhone14,3': 'iPhone 13 Pro Max',
    'iPhone14,4': 'iPhone 13 mini',
    'iPhone14,5': 'iPhone 13',
    'iPhone14,6': 'iPhone SE (3rd gen)',
    'iPhone14,7': 'iPhone 14',
    'iPhone14,8': 'iPhone 14 Plus',
    'iPhone15,2': 'iPhone 14 Pro',
    'iPhone15,3': 'iPhone 14 Pro Max',
    'iPhone15,4': 'iPhone 15',
    'iPhone15,5': 'iPhone 15 Plus',
    'iPhone16,1': 'iPhone 15 Pro',
    'iPhone16,2': 'iPhone 15 Pro Max',
    'iPhone17,1': 'iPhone 16 Pro',
    'iPhone17,2': 'iPhone 16 Pro Max',
    'iPhone17,3': 'iPhone 16',
    'iPhone17,4': 'iPhone 16 Plus',
    'iPhone17,5': 'iPhone 16e',
};

const _PRODUCT_TYPE_RE = /^iPhone\d+,\d+$/;

function buildIosDevice(inputs, opts) {
    const errors = [];
    try {
        const i = inputs || {};
        const o = opts || {};
        const sv = _plist(i.systemVersion);
        const ark = _plist(i.dataArk);
        const mg = _plist(i.mobileGestalt);
        const cc = _plist(i.commcenter);
        const ccd = _plist(i.commcenterDevice);

        const productType = (mg && _findString(mg, _PRODUCT_TYPE_RE)) || '';
        const osVersion = _isDict(sv) ? (_str(sv.ProductVersion) || '') : '';
        const osBuild = _isDict(sv) ? (_str(sv.ProductBuildVersion) || '') : '';
        const deviceName = _isDict(ark) ? (_str(ark['-DeviceName']) || '') : '';
        const timeZone = _isDict(ark) ? (_str(ark['-TimeZone']) || '') : '';

        const iccid = _uniq(_collectByKey(cc, /iccid/i, [], 0).filter(s => /^\d{18,22}$/.test(s)));
        const phoneSources = [];
        if (_isDict(cc)) phoneSources.push(_str(cc.PhoneNumber));
        phoneSources.push(_collectByKey(cc, /^PhoneNumber$/i, [], 0)[0]);
        if (_isDict(ccd)) phoneSources.push(_str(ccd.ReportedPhoneNumber));
        const phoneNumber = phoneSources.find(Boolean) || '';

        const imei = _uniq(_imeiValues(ccd));

        if (!productType) errors.push('productType not found in MobileGestalt');
        if (!osVersion) errors.push('SystemVersion.plist missing or unreadable');

        return {
            success: true,
            device: {
                make: 'Apple',
                model: IOS_PRODUCT_NAMES[productType] || productType || '',
                productType,
                serial: '',
                udid: o.deviceId || '',
                imei,
                iccid,
                phoneNumber,
                osName: 'iOS',
                osVersion,
                osBuild,
                androidVersion: null,
                platform: 'ios',
                deviceName,
                timeZone,
            },
            extraction: o.extraction || null,
            buildProp: null,
            errors,
        };
    } catch (e) {
        return { success: false, device: null, extraction: null, buildProp: null, errors: [_errMsg(e)] };
    }
}

// ─── Locations (Cache.sqlite points, Local.sqlite visits) ──────────────

function parseIosLocations(input) {
    const errors = [];
    const points = [];
    const visits = [];
    const cachePath = (input || {}).cacheDb;
    const localPath = (input || {}).localDb;
    try {
        if (cachePath) {
            const opened = _openRo(cachePath);
            if (opened.error) errors.push(opened.error);
            else {
                const db = opened.db;
                try {
                    if (!_hasTable(db, 'ZRTCLLOCATIONMO')) errors.push('Cache.sqlite: no ZRTCLLOCATIONMO');
                    else {
                        const c = _cols(db, 'ZRTCLLOCATIONMO');
                        if (!c.has('ZLATITUDE') || !c.has('ZLONGITUDE') || !c.has('ZTIMESTAMP')) errors.push('Cache.sqlite: ZRTCLLOCATIONMO missing coordinate/time columns');
                        else {
                            const rows = db.prepare(`SELECT ZLATITUDE AS lat, ZLONGITUDE AS lng, ZTIMESTAMP AS ts,
                                    ${c.has('ZHORIZONTALACCURACY') ? 'ZHORIZONTALACCURACY' : 'NULL'} AS acc
                                FROM ZRTCLLOCATIONMO
                                WHERE ZLATITUDE IS NOT NULL AND ZLONGITUDE IS NOT NULL
                                ORDER BY ZTIMESTAMP LIMIT ${LOCATION_CAP}`).all();
                            for (const r of rows) {
                                const t = appleDate(r.ts);
                                if (t == null || _num(r.lat) == null || _num(r.lng) == null) continue;
                                points.push({ lat: r.lat, lng: r.lng, t, accuracy: _num(r.acc), source: 'Cache.sqlite' });
                            }
                        }
                    }
                } catch (e) { errors.push('Cache.sqlite: ' + _errMsg(e)); }
                finally { try { db.close(); } catch (_) {} }
            }
        }
        if (localPath) {
            const opened = _openRo(localPath);
            if (opened.error) errors.push(opened.error);
            else {
                const db = opened.db;
                try {
                    if (!_hasTable(db, 'ZRTLEARNEDLOCATIONOFINTERESTVISITMO')) errors.push('Local.sqlite: no visit table');
                    else {
                        const v = _cols(db, 'ZRTLEARNEDLOCATIONOFINTERESTVISITMO');
                        const hasLoi = _hasTable(db, 'ZRTLEARNEDLOCATIONOFINTERESTMO');
                        const l = hasLoi ? _cols(db, 'ZRTLEARNEDLOCATIONOFINTERESTMO') : new Set();
                        const join = hasLoi && v.has('ZLOCATIONOFINTEREST');
                        const rows = db.prepare(`SELECT
                                ${_ref(v, 'v', 'ZLOCATIONLATITUDE', 'vlat')},
                                ${_ref(v, 'v', 'ZLOCATIONLONGITUDE', 'vlng')},
                                ${_ref(v, 'v', 'ZENTRYDATE', 'entry')},
                                ${_ref(v, 'v', 'ZEXITDATE', 'exit')},
                                ${join && l.has('ZLOCATIONLATITUDE') ? 'l."ZLOCATIONLATITUDE" AS llat' : 'NULL AS llat'},
                                ${join && l.has('ZLOCATIONLONGITUDE') ? 'l."ZLOCATIONLONGITUDE" AS llng' : 'NULL AS llng'},
                                ${join && l.has('ZPLACECUSTOMLABEL') ? 'l."ZPLACECUSTOMLABEL" AS place' : 'NULL AS place'}
                            FROM ZRTLEARNEDLOCATIONOFINTERESTVISITMO v
                            ${join ? 'LEFT JOIN ZRTLEARNEDLOCATIONOFINTERESTMO l ON l.Z_PK = v.ZLOCATIONOFINTEREST' : ''}
                            ORDER BY v.ZENTRYDATE LIMIT ${LOCATION_CAP}`).all();
                        for (const r of rows) {
                            const lat = _num(r.vlat) != null ? r.vlat : _num(r.llat);
                            const lng = _num(r.vlng) != null ? r.vlng : _num(r.llng);
                            if (lat == null || lng == null) continue;
                            visits.push({
                                lat, lng,
                                start: appleDate(r.entry),
                                end: appleDate(r.exit),
                                place: _str(r.place) || '',
                                source: 'Local.sqlite',
                            });
                        }
                    }
                } catch (e) { errors.push('Local.sqlite: ' + _errMsg(e)); }
                finally { try { db.close(); } catch (_) {} }
            }
        }
        if (!cachePath && !localPath) errors.push('no location databases supplied');
        return { success: true, points, visits, errors };
    } catch (e) {
        return { success: false, points: [], visits: [], errors: [_errMsg(e)] };
    }
}

// ─── Photos (Photos.sqlite) ────────────────────────────────────────────

function _gpsOrNull(lat, lng) {
    if (_num(lat) == null || _num(lng) == null) return { lat: null, lng: null };
    if (lat === -180 || lng === -180 || (lat === 0 && lng === 0)) return { lat: null, lng: null };
    return { lat, lng };
}

function parsePhotosSqlite(sqlitePath) {
    const errors = [];
    const opened = _openRo(sqlitePath);
    if (opened.error) return { success: false, data: {}, errors: [opened.error] };
    const db = opened.db;
    try {
        const table = _hasTable(db, 'ZASSET') ? 'ZASSET' : _hasTable(db, 'ZGENERICASSET') ? 'ZGENERICASSET' : null;
        if (!table) return { success: true, data: {}, errors: ['no ZASSET/ZGENERICASSET table'] };
        const a = _cols(db, table);
        if (!a.has('ZDIRECTORY') || !a.has('ZFILENAME')) return { success: false, data: {}, errors: [table + ' missing ZDIRECTORY/ZFILENAME'] };
        const hasAdd = _hasTable(db, 'ZADDITIONALASSETATTRIBUTES');
        const add = hasAdd ? _cols(db, 'ZADDITIONALASSETATTRIBUTES') : new Set();
        const joinAdd = hasAdd && add.has('ZASSET') && add.has('ZORIGINALWIDTH');
        const rows = db.prepare(`SELECT
                a.ZDIRECTORY AS dir, a.ZFILENAME AS fname,
                ${_ref(a, 'a', 'ZDATECREATED', 'created')},
                ${_ref(a, 'a', 'ZLATITUDE', 'lat')},
                ${_ref(a, 'a', 'ZLONGITUDE', 'lng')},
                ${_ref(a, 'a', 'ZTRASHEDSTATE', 'trashed')},
                ${_ref(a, 'a', 'ZHIDDEN', 'hidden')},
                ${_ref(a, 'a', 'ZFAVORITE', 'fav')},
                ${a.has('ZWIDTH') ? 'a."ZWIDTH"' : 'NULL'} AS w,
                ${a.has('ZHEIGHT') ? 'a."ZHEIGHT"' : 'NULL'} AS h
                ${joinAdd ? ', aa."ZORIGINALWIDTH" AS ow, aa."ZORIGINALHEIGHT" AS oh' : ', NULL AS ow, NULL AS oh'}
            FROM ${table} a
            ${joinAdd ? `LEFT JOIN ZADDITIONALASSETATTRIBUTES aa ON aa.ZASSET = a.Z_PK` : ''}`).all();
        const data = {};
        for (const r of rows) {
            const dir = _str(r.dir), file = _str(r.fname);
            if (!dir || !file) continue;
            const key = 'private/var/mobile/Media/' + dir + '/' + file;
            const gps = _gpsOrNull(r.lat, r.lng);
            data[key] = {
                created: appleDate(r.created),
                lat: gps.lat,
                lng: gps.lng,
                trashed: r.trashed === 1,
                hidden: r.hidden === 1,
                favorite: r.fav === 1,
                width: _num(r.w) != null ? r.w : _num(r.ow),
                height: _num(r.h) != null ? r.h : _num(r.oh),
            };
        }
        return { success: true, data, errors };
    } catch (e) {
        return { success: false, data: {}, errors: [_errMsg(e)] };
    } finally {
        try { db.close(); } catch (_) {}
    }
}

module.exports = {
    parseIosAccounts,
    parseIosWifi,
    parseIosApps,
    buildIosDevice,
    parseIosLocations,
    parsePhotosSqlite,
    IOS_PRODUCT_NAMES,
    LOCATION_CAP,
};
