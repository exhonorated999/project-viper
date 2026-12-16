/**
 * Computer Parser — Tier 1 Windows artifacts from the registry and related files (Phase 4A).
 *
 *   const out = await readArtifacts(src, { imageId, imageName, parsedAt, shouldCancel, onProgress, scratch })
 *   → { windows: [{ vol, label }], records: [...], secrets: { rid: text }, sources: [...], kinds: { kind: { state, count, reason } },
 *       scratch: [{ path, part, sha256, size, entryId, deleted }] }   (database copies made in the scratch folder)
 *   scratch: scratch-db.js createScratch(); without it browser databases are listed as not read.
 *
 * src (provided by the session, or a fake in tests):
 *   src.volumes()                 → [{ vol, label, fileSystem, serial ('XXXX-XXXX'), timeBasis ('utc' | 'local-unknown') }]
 *   src.find(vol, path)           → entry | null   (case-insensitive, '\\'-separated, from the volume root;
 *                                                    an allocated entry is preferred over a deleted one)
 *   src.children(entry)           → [entry]        (files and folders, no streams / virtual entries)
 *   src.streams(entry)            → [entry]        (optional: NTFS alternate data streams, name 'file:stream')
 *   await src.readAll(entry, cap) → Buffer         (throws with .code TOO_BIG / NO_CONTENT / IMAGE_UNAVAILABLE)
 *   entry: { id, vol, path, name, size, allocated, isDir, entryRef, created, modified }
 *
 * Record kinds: system_info, os_account, installed_program, usb_device, wifi_network, and (artifacts-activity.js)
 * program_run, recent_file, recycled_file; program_run also from Prefetch files (artifacts-prefetch.js);
 * recent_file also from shortcut files (artifacts-recent.js) and jump
 * lists (artifacts-jumplist.js); web_visit, web_download, web_search, web_bookmark, web_cookie, web_autofill
 * (artifacts-browser.js).
 * Every record: { rid, kind, vol, title, cat, cols, time, fields, raw, prov, notes, hasSecret, search }.
 *   fields  [{ label, value, time, src, note }]   friendly value + where it came from (key\value, file line)
 *   raw     [{ hive, path, key, lastWritten, values: [{ name, type, text }] } | { file, path, line, text }]
 *   prov    E01 provenance (spec 7.2): image, volume, fullPath, entryId/entryRef, recordLocator, fileDeleted,
 *           parser, parsedAt, dirty (hive changes left in its transaction logs, not applied)
 *   rid     stable id (spec 7.3): sha1(imageId | volume | full path or merge key | locator | kind)
 * Times are kept as stored with their basis: FILETIME / Unix seconds are UTC; setupapi.dev.log and the
 * NetworkList SYSTEMTIME values are the computer's local time (never converted here).
 *
 * Nothing here decides anything about a record: values are reported as stored, with their source.
 * Wi-Fi key material and browser cookie / form values are kept apart (secrets) and are never put in a record,
 * list or search text; they are shown only through a logged reveal.
 */
'use strict';

const crypto = require('crypto');
const { openHive, filetime, filetimeFromBig } = require('./regf');

const PARSER = { name: 'VIPER Windows registry artifacts', version: '1.6' };
const HIVE_MAX = 768 * 1024 * 1024;
const LOG_MAX = 128 * 1024 * 1024;
const XML_MAX = 1024 * 1024;
const KINDS = ['system_info', 'os_account', 'installed_program', 'usb_device', 'wifi_network', 'program_run', 'recent_file', 'recycled_file',
    'web_visit', 'web_download', 'web_search', 'web_bookmark', 'web_cookie', 'web_autofill'];
const KIND_SOURCES = {
    system_info: ['SYSTEM', 'SOFTWARE'],
    os_account: ['SAM', 'SOFTWARE', 'Users folder'],
    installed_program: ['SOFTWARE', 'NTUSER.DAT'],
    usb_device: ['SYSTEM', 'NTUSER.DAT', 'setupapi.dev.log'],
    wifi_network: ['WLAN profiles', 'SOFTWARE'],
    program_run: ['UserAssist', 'Prefetch'],
    recent_file: ['RecentDocs', 'Shortcut files', 'Jump lists'],
    recycled_file: ['Recycle Bin'],
    web_visit: ['Browser history'],
    web_download: ['Browser history'],
    web_search: ['Browser history'],
    web_bookmark: ['Browser history', 'Bookmarks file'],
    web_cookie: ['Browser cookies'],
    web_autofill: ['Browser form data'],
};
// The sources a kind cannot be listed without (USB devices come from SYSTEM; the others only add to it).
const KIND_PRIMARY = {
    system_info: ['SYSTEM', 'SOFTWARE'],
    os_account: ['SAM', 'SOFTWARE', 'Users folder'],
    installed_program: ['SOFTWARE', 'NTUSER.DAT'],
    usb_device: ['SYSTEM'],
    wifi_network: ['WLAN profiles', 'SOFTWARE'],
    program_run: ['UserAssist', 'Prefetch'],
    recent_file: ['RecentDocs', 'Shortcut files', 'Jump lists'],
    recycled_file: ['Recycle Bin'],
    web_visit: ['Browser history'],
    web_download: ['Browser history'],
    web_search: ['Browser history'],
    web_bookmark: ['Browser history', 'Bookmarks file'],
    web_cookie: ['Browser cookies'],
    web_autofill: ['Browser form data'],
};
// What "not found" says was looked for, when the source names alone would not say it.
const BROWSERS_LOOKED = 'a browser profile (Chrome, Edge, Brave, Vivaldi, Chromium or Opera History; Firefox places.sqlite) in the Windows user folders';
const KIND_LOOKED = { program_run: 'UserAssist in a user\'s NTUSER.DAT, or Prefetch files in \\Windows\\Prefetch',
    web_visit: BROWSERS_LOOKED, web_download: BROWSERS_LOOKED, web_search: 'a Chromium-family History database (Chrome, Edge, Brave, Vivaldi, Chromium or Opera) in the Windows user folders', web_bookmark: 'a Chromium-family Bookmarks file or a Firefox places.sqlite in the Windows user folders',
    web_cookie: 'a Chromium-family Cookies database (Network\\Cookies) or a Firefox cookies.sqlite in the Windows user folders',
    web_autofill: 'a Chromium-family Web Data database or a Firefox formhistory.sqlite in the Windows user folders' };
const CONFIG = '\\Windows\\System32\\config\\';
const DEV_PROPS = '{83da6326-97a6-4088-9453-a1923f573b29}';
const DIRTY_NOTE = 'This hive had changes still in its transaction logs (.LOG1/.LOG2). VIPER did not apply them, so values may be older than what Windows last saw.';
const SKIP_USER_DIRS = new Set(['public', 'default', 'default user', 'all users', 'defaultapppool']);

const yieldNow = () => new Promise((r) => setImmediate(r));
const ridOf = (imageId, vol, where, locator, kind) =>
    crypto.createHash('sha1').update(JSON.stringify([String(imageId || ''), vol, String(where || '').toLowerCase(), String(locator || '').toLowerCase(), kind])).digest('hex').slice(0, 24);

// ─── times ──────────────────────────────────────────────────────────────
function utcTime(ft, how) {
    if (!ft || ft.ms == null) return ft && ft.raw ? { raw: ft.raw, ms: null, basis: 'utc', basisLabel: how || 'UTC' } : null;
    return { raw: ft.raw, ms: ft.ms, iso: ft.iso, basis: 'utc', basisLabel: how || 'UTC' };
}
function unixTime(sec) {
    if (typeof sec !== 'number' || !sec) return null;
    const ms = sec * 1000;
    return { raw: String(sec), ms, iso: new Date(ms).toISOString(), basis: 'utc', basisLabel: 'UTC (Unix seconds)' };
}
const pad = (n, w) => String(n).padStart(w || 2, '0');
/** Local wall-clock time as stored (not converted). naiveMs is for ordering only. */
function localTime(raw, y, mo, d, h, mi, s, ms, tzName, how) {
    if (!(y > 1600 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return raw ? { raw, ms: null, basis: 'local', basisLabel: how || 'local time' } : null;
    return {
        raw, ms: null, naiveMs: Date.UTC(y, mo - 1, d, h, mi, s, ms || 0),
        display: `${y}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(s)}`,
        basis: 'local',
        basisLabel: (how || 'local time of the computer, as stored') + (tzName ? ` (time zone setting: ${tzName})` : ''),
    };
}
function systemTime(buf, tzName, how) {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    const f = [0, 2, 6, 8, 10, 12, 14].map((o) => buf.readUInt16LE(o));   // year, month, (dow), day, hour, min, sec, ms
    const raw = buf.subarray(0, 16).toString('hex').toUpperCase();
    return localTime(raw, f[0], f[1], f[2], f[3], f[4], f[5], f[6], tzName, how);
}
const sortMs = (t) => (t ? (t.ms != null ? t.ms : (t.naiveMs != null ? t.naiveMs : null)) : null);
/**
 * A file system time (entry created / modified, ms) with the partition's time basis: NTFS stores UTC;
 * FAT / exFAT store the computer's clock with no time zone (kept as a local time, never converted).
 */
function fsTime(ctx, ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || !ms) return null;
    const v = ctx.volInfo || {};
    const basis = v.timeBasis || (/ntfs/i.test(v.fileSystem || '') ? 'utc' : null);
    if (basis === 'utc') return { raw: String(ms), ms, iso: new Date(ms).toISOString(), basis: 'utc', basisLabel: 'UTC (file system time)' };
    const d = new Date(ms);
    if (isNaN(d.getTime())) return null;
    return {
        raw: String(ms), ms: null, naiveMs: ms, display: d.toISOString().slice(0, 19).replace('T', ' '), basis: basis ? 'local' : 'unknown',
        basisLabel: basis ? `local time of the computer, as stored by the file system (${v.fileSystem || 'not NTFS'}; no time zone stored)` : 'file system time; basis not known',
    };
}

// ─── raw value text (for the read-only raw key box) ─────────────────────
function rawText(v) {
    if (!v) return '';
    if (v.error) return '(could not be read: ' + v.error + ')';
    const val = v.value;
    if (v.type === 4 || v.type === 5) return val == null ? '(empty)' : `${val} (0x${(val >>> 0).toString(16).toUpperCase().padStart(8, '0')})`;
    if (v.type === 11) return String(val);
    if (typeof val === 'string') return JSON.stringify(val);
    if (Array.isArray(val)) return val.map((x) => JSON.stringify(x)).join(', ');
    const b = v.data || Buffer.alloc(0);
    if (v.type === 0x10 && b.length === 8) {   // DEVPROP_TYPE_FILETIME
        const t = filetime(b, 0);
        return t.raw + (t.iso ? ' (FILETIME ' + t.iso.replace('T', ' ').replace(/\.\d+Z$/, ' UTC') + ')' : ' (FILETIME)');
    }
    const hex = b.subarray(0, 256).toString('hex').toUpperCase().replace(/(..)/g, '$1 ').trim();
    return (hex || '(empty)') + (b.length > 256 ? ` … (${b.length} bytes)` : '');
}
function rawKey(hiveName, hivePath, key, valueNames) {
    if (!key) return null;
    const vals = key.values().filter((v) => !valueNames || valueNames.some((n) => n.toLowerCase() === v.name.toLowerCase()));
    return {
        hive: hiveName, path: hivePath, key: key.path, lastWritten: key.lastWritten,
        values: vals.map((v) => ({ name: v.name || '(default)', type: v.typeName === '0x10' ? 'FILETIME (0x10)' : v.typeName, text: rawText(v) })),
    };
}
const str = (k, n) => {
    if (!k) return null;
    const v = k.get(n);
    if (typeof v === 'number') return String(v);
    // Some text values (for example SAM InternetUserName) are stored as REG_BINARY UTF-16
    if (Buffer.isBuffer(v) && v.length >= 2 && v.length % 2 === 0 && v[1] === 0) { const t = v.toString('utf16le').replace(/\0+$/, '').trim(); return t || null; }
    return typeof v === 'string' ? v.trim() || null : null;
};
const num = (k, n) => { if (!k) return null; const v = k.get(n); return typeof v === 'number' ? v : null; };
const int32 = (n) => (typeof n === 'number' ? (n | 0) : null);
const stripInf = (s) => (s && s.startsWith('@') && s.includes(';') ? s.slice(s.lastIndexOf(';') + 1) : s);

/** Property FILETIME under Properties\{83da…}\00NN (Windows 8+) or \000000NN\00000000 Data (Windows 7). */
function devPropTime(inst, code) {
    const p = inst && inst.subkey('Properties');
    const g = p && p.subkey(DEV_PROPS);
    if (!g) return null;
    const k8 = g.subkey('00' + code);
    if (k8) { const v = k8.value(''); if (v && v.data && v.data.length === 8) return { key: k8, value: v, ft: filetime(v.data, 0) }; }
    const k7 = g.subkey('000000' + code);
    const k7b = k7 && k7.subkey('00000000');
    if (k7b) { const v = k7b.value('Data'); if (v && v.data && v.data.length === 8) return { key: k7b, value: v, ft: filetime(v.data, 0) }; }
    return null;
}

// ─── setupapi.dev.log ───────────────────────────────────────────────────
/** → Map(instanceLower → { instance, raw, time parts, line }) — the first section for each device instance. */
function parseSetupapi(text) {
    const out = new Map();
    const lines = text.split(/\r?\n/);
    const head = /^>>>\s+\[Device Install[^\]]*?-\s+(.+?)\]\s*$/i;
    const start = /^>>>\s+Section start (\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/i;
    for (let i = 0; i < lines.length; i++) {
        const m = head.exec(lines[i]);
        if (!m) continue;
        const inst = m[1].trim();
        const s = i + 1 < lines.length ? start.exec(lines[i + 1]) : null;
        const lc = inst.toLowerCase();
        if (out.has(lc) || !s) continue;
        out.set(lc, {
            instance: inst, line: i + 2, header: lines[i].trim(), startLine: lines[i + 1].trim(),
            raw: lines[i + 1].trim().replace(/^>>>\s+Section start\s+/i, ''),
            parts: s.slice(1, 8).map((x) => (x == null ? 0 : Number(x))),
        });
    }
    return out;
}

// ─── WLAN profile XML ───────────────────────────────────────────────────
const xmlUnesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function tag(xml, name, scope) {
    const src = scope == null ? xml : scope;
    const m = new RegExp('<(?:\\w+:)?' + name + '\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?' + name + '>', 'i').exec(src);
    return m ? m[1] : null;
}
function parseWlanXml(text) {
    const t = (n, s) => { const v = tag(text, n, s); return v == null ? null : xmlUnesc(v.trim()); };
    const ssidBlock = tag(text, 'SSID') || '';
    const hex = t('hex', ssidBlock);
    let ssid = t('name', ssidBlock);
    if (!ssid && hex && /^[0-9a-f]+$/i.test(hex)) ssid = Buffer.from(hex, 'hex').toString('utf8');
    const shared = tag(text, 'sharedKey') || '';
    return {
        name: t('name'), ssid, ssidHex: hex,
        connectionType: t('connectionType'), connectionMode: t('connectionMode'),
        authentication: t('authentication'), encryption: t('encryption'),
        keyType: shared ? t('keyType', shared) : null,
        keyProtected: shared ? t('protected', shared) : null,
        keyMaterial: shared ? t('keyMaterial', shared) : null,
        nonBroadcast: t('nonBroadcast'),
    };
}

// ─── SAM ────────────────────────────────────────────────────────────────
const ACB = [[0x0001, 'Account disabled'], [0x0002, 'Home directory required'], [0x0004, 'Password not required'],
    [0x0008, 'Temporary duplicate account'], [0x0010, 'Normal user account'], [0x0020, 'MNS logon account'],
    [0x0040, 'Interdomain trust account'], [0x0080, 'Workstation trust account'], [0x0100, 'Server trust account'],
    [0x0200, 'Password does not expire'], [0x0400, 'Account auto-locked']];
function samF(b) {
    if (!Buffer.isBuffer(b) || b.length < 68) return null;
    return {
        lastLogon: filetime(b, 8), pwdSet: filetime(b, 24), expires: filetime(b, 32), lastFailed: filetime(b, 40),
        rid: b.readUInt32LE(48), acb: b.readUInt16LE(56), failedCount: b.readUInt16LE(64), logonCount: b.length >= 68 ? b.readUInt16LE(66) : null,
    };
}
function samV(b) {
    if (!Buffer.isBuffer(b) || b.length < 0xCC) return null;
    const s = (o) => {
        const off = b.readUInt32LE(o) + 0xCC, len = b.readUInt32LE(o + 4);
        if (!len || off + len > b.length || len > 4096) return null;
        return b.toString('utf16le', off, off + len - (len % 2)) || null;
    };
    return { name: s(0x0C), fullName: s(0x18), comment: s(0x24) };
}
function machineSid(accountV) {
    if (!Buffer.isBuffer(accountV) || accountV.length < 12) return null;
    const o = accountV.length - 12;
    return `S-1-5-21-${accountV.readUInt32LE(o)}-${accountV.readUInt32LE(o + 4)}-${accountV.readUInt32LE(o + 8)}`;
}
const WELL_KNOWN = { 'S-1-5-18': 'Local System', 'S-1-5-19': 'Local Service', 'S-1-5-20': 'Network Service' };

// ─── the reader ─────────────────────────────────────────────────────────
async function readArtifacts(src, o) {
    const opt = o || {};
    const parsedAt = opt.parsedAt || new Date().toISOString();
    const cancel = () => { if (opt.shouldCancel && opt.shouldCancel()) throw Object.assign(new Error('Stopped by the user.'), { code: 'CANCELLED' }); };
    const progress = (p) => { if (opt.onProgress) try { opt.onProgress(p); } catch (_) {} };
    const records = [], secrets = {}, sources = [], windows = [];
    const vols = (src.volumes() || []).slice();
    let step = 0;

    const steps = [readSystem, readSoftware, readSam, readUsers, ACT.readUserAssist, PF.readPrefetch, REC.readLnk, JL.readJumpLists, ACT.readRecentDocs, BR.readBrowsers, readSetupapi, readWlan, finishUsb];
    const total = vols.length * (steps.length + 1);
    for (const v of vols) {
        cancel();
        const sys32 = src.find(v.vol, '\\Windows\\System32');
        if (!sys32 || !sys32.isDir) continue;
        const win = { vol: v.vol, label: v.label || ('Partition ' + v.vol) };
        windows.push(win);
        const ctx = { src, opt, parsedAt, vol: v.vol, volLabel: win.label, volInfo: v, allVols: vols, records, secrets, sources, tzName: null, users: [], cancel };

        for (const fn of steps) {
            progress({ phase: 'artifacts', step: ++step, steps: total, vol: v.vol, what: fn.label });
            await fn(ctx);
            await yieldNow();
            cancel();
        }
    }
    // Recycle Bin: every partition (a data partition has its own), once Windows was found somewhere.
    if (windows.length) {
        const sidNames = new Map();
        for (const r of records) {
            if (r.kind !== 'os_account' || !r.cols || typeof r.cols.sid !== 'string' || !/^S-1-/i.test(r.cols.sid) || !r.cols.name) continue;
            const k = r.cols.sid.toUpperCase();
            const fromSam = /SAM/.test(r.prov.fullPath || '');
            if (!sidNames.has(k) || fromSam) sidNames.set(k, { name: r.cols.name, src: fromSam ? 'SAM (user name for this SID)' : 'SOFTWARE ProfileList (profile folder for this SID)' });
        }
        for (const v of vols) {
            cancel();
            const isWin = windows.some((w) => w.vol === v.vol);
            progress({ phase: 'artifacts', step: ++step, steps: total, vol: v.vol, what: ACT.readRecycleBin.label });
            const ctx = { src, opt, parsedAt, vol: v.vol, volLabel: v.label || ('Partition ' + v.vol), volInfo: v, allVols: vols, records, secrets, sources, sidNames, cancel };
            await ACT.readRecycleBin(ctx, { windowsVolume: isWin });
            await yieldNow();
        }
    }

    const kinds = {};
    for (const k of KINDS) {
        const count = records.filter((r) => r.kind === k).length;
        const want = KIND_SOURCES[k];
        const prim = KIND_PRIMARY[k];
        const all = sources.filter((s) => s.kinds.includes(k));
        const used = all.filter((s) => prim.includes(s.name));
        const read = used.filter((s) => s.status === 'read');
        let state, reason = null;
        if (!windows.length) { state = 'no_windows'; reason = 'No Windows folder was found on this image.'; }
        else if (read.length) state = 'read';
        else if (used.some((s) => s.status === 'error')) {
            state = 'error';
            reason = used.filter((s) => s.status === 'error').map((s) => `${s.name}: ${s.reason}`).join('; ');
        } else {
            state = 'not_found';
            reason = 'Not found on this image: ' + (KIND_LOOKED[k] || want.join(', ')) + '.';
        }
        const problems = all.filter((s) => s.status === 'error').map((s) => `${s.name}${s.user ? ' (' + s.user + ')' : ''} could not be read: ${s.reason}`);
        kinds[k] = { state, count, reason, problems };
    }
    return { windows, records, secrets, sources, kinds, parser: PARSER, parsedAt, scratch: opt.scratch ? opt.scratch.copies.slice() : [] };
}

/** Find + read + open one hive. Logs the attempt. → { hive, entry, path } | null */
async function openSource(ctx, name, path, kinds) {
    const log = { vol: ctx.vol, name, path, kinds, status: 'not_found', reason: null, entryId: null, dirty: false, deleted: false };
    ctx.sources.push(log);
    const e = ctx.src.find(ctx.vol, path);
    if (!e || e.isDir) { log.reason = 'Not found at ' + path; return null; }
    log.entryId = e.id; log.deleted = !e.allocated;
    try {
        const buf = await ctx.src.readAll(e, HIVE_MAX);
        const hive = openHive(buf);
        hive.root();
        log.status = 'read';
        log.dirty = hive.header.dirty;
        if (!e.allocated) log.reason = 'Read from a deleted entry.';
        return { hive, entry: e, path, name, log };
    } catch (x) {
        log.status = 'error';
        log.reason = (x && x.message) || String(x);
        return null;
    }
}

function baseProv(ctx, srcObj, locator) {
    const e = srcObj.entry;
    return {
        imageId: ctx.opt.imageId || null, imageName: ctx.opt.imageName || null,
        volumeIndex: ctx.vol, volumeLabel: ctx.volLabel,
        fullPath: srcObj.path, entryId: e ? e.id : null, entryRef: e ? e.entryRef || null : null,
        recordLocator: locator, fileDeleted: e ? !e.allocated : false,
        parser: PARSER, parsedAt: ctx.parsedAt, dirty: !!(srcObj.hive && srcObj.hive.header.dirty),
    };
}

function push(ctx, kind, srcObj, where, locator, r) {
    const rec = Object.assign({
        rid: ridOf(ctx.opt.imageId, ctx.vol, where, locator, kind), kind, vol: ctx.vol,
        title: '', cat: null, cols: {}, time: null, fields: [], raw: [], notes: [], hasSecret: false,
        prov: baseProv(ctx, srcObj, locator),
    }, r);
    if (rec.prov.dirty && !rec.notes.includes(DIRTY_NOTE)) rec.notes.push(DIRTY_NOTE);
    rec.raw = rec.raw.filter(Boolean);
    rec.search = [rec.title].concat(rec.fields.map((f) => (f.value == null ? '' : String(f.value))), Object.values(rec.cols).map((c) => (c && typeof c === 'object' ? '' : c == null ? '' : String(c))))
        .join(' ').toLowerCase().slice(0, 4000);
    ctx.records.push(rec);
    return rec;
}
const F = (label, value, src, extra) => Object.assign({ label, value: value == null || value === '' ? null : String(value), src: src || null }, extra || {});
const FT = (label, time, src, extra) => Object.assign({ label, value: null, time: time || null, src: src || null }, extra || {});
// Recycle Bin, UserAssist, RecentDocs, shortcut files (Phase 4B)
const ACT = require('./artifacts-activity').create({ push, F, FT, utcTime, fsTime, rawKey, yieldNow });
const REC = require('./artifacts-recent').create({ push, F, FT, utcTime, fsTime, yieldNow });
const JL = require('./artifacts-jumplist').create({ push, F, FT, utcTime, fsTime, yieldNow, REC });
const BR = require('./artifacts-browser').create({ push, F, FT, fsTime, yieldNow });
const PF = require('./artifacts-prefetch').create({ push, F, FT, utcTime, fsTime, num, yieldNow });

// ─── SYSTEM ─────────────────────────────────────────────────────────────
async function readSystem(ctx) {
    const s = await openSource(ctx, 'SYSTEM', CONFIG + 'SYSTEM', ['system_info', 'usb_device']);
    ctx.system = s;
    if (!s) return;
    const h = s.hive;
    const sel = h.key('Select');
    const cur = num(sel, 'Current');
    let ccsName = cur ? 'ControlSet' + pad(cur, 3) : null;
    if (!ccsName || !h.key(ccsName)) {
        ccsName = h.key('ControlSet001') ? 'ControlSet001' : null;
        s.log.reason = (s.log.reason ? s.log.reason + ' ' : '') + (cur ? `Select\\Current points to a missing control set; ${ccsName || 'none'} used.` : `Select\\Current not found; ${ccsName || 'no control set'} used.`);
    }
    ctx.ccs = ccsName;
    const ccs = ccsName ? h.key(ccsName) : null;
    const where = s.path;
    const sysRec = (label, keyPath, valueName, f, extra) => {
        const key = keyPath ? h.key(keyPath) : null;
        if (!key) return null;
        const v = key.value(valueName);
        if (!v) return null;
        const locator = keyPath + '\\' + (valueName || '(default)');
        const field = f(v, key);
        if (!field) return null;
        return push(ctx, 'system_info', s, where, locator, Object.assign({
            title: label, cat: 'system',
            cols: { name: label, value: field.value, time: field.time || null, hive: 'SYSTEM' },
            time: field.time || null,
            fields: [Object.assign({ label }, field, { src: 'SYSTEM\\' + locator })],
            raw: [rawKey('SYSTEM', s.path, key, [valueName])],
        }, extra || {}));
    };
    if (ccsName) {
        sysRec('Current control set', 'Select', 'Current', (v) => ({ value: `${ccsName} (Select\\Current = ${v.value})` }));
        sysRec('Computer name', ccsName + '\\Control\\ComputerName\\ComputerName', 'ComputerName', (v) => (typeof v.value === 'string' ? { value: v.value } : null));
        const tzPath = ccsName + '\\Control\\TimeZoneInformation';
        const tz = h.key(tzPath);
        if (tz) {
            ctx.tzName = str(tz, 'TimeZoneKeyName') || str(tz, 'StandardName');
            const bias = int32(num(tz, 'Bias')), active = int32(num(tz, 'ActiveTimeBias'));
            const off = (m) => { if (m == null) return ''; const t = -m, sgn = t < 0 ? '−' : '+', a = Math.abs(t); return `UTC${sgn}${Math.floor(a / 60)}:${pad(a % 60)}`; };
            const name = str(tz, 'TimeZoneKeyName') ? 'TimeZoneKeyName' : 'StandardName';
            sysRec('Time zone setting', tzPath, name, (v) => ({
                value: String(v.value) + (bias != null ? ` · Bias ${bias} min (${off(bias)} standard)` : '') + (active != null ? ` · ActiveTimeBias ${active} min (${off(active)} when last written)` : ''),
            }), { raw: [rawKey('SYSTEM', s.path, tz, [name, 'Bias', 'ActiveTimeBias', 'DaylightBias', 'StandardName', 'DaylightName', 'DynamicDaylightTimeDisabled'])] });
        }
        sysRec('Last shutdown time', ccsName + '\\Control\\Windows', 'ShutdownTime', (v) => (v.data && v.data.length === 8
            ? { time: utcTime(filetime(v.data, 0), 'UTC (FILETIME)'), value: null } : null));
    }
    // USB from SYSTEM: kept in ctx.usb, turned into records by finishUsb (after NTUSER + setupapi)
    ctx.usb = [];
    if (!ccs) return;
    const enumUsbstor = h.key(ccsName + '\\Enum\\USBSTOR');
    const enumUsb = h.key(ccsName + '\\Enum\\USB');
    const usbBySerial = new Map(), usbByContainer = new Map(), usbAll = [];
    if (enumUsb) {
        for (const dev of enumUsb.subkeys()) {
            if (/^ROOT_HUB/i.test(dev.name) || /&MI_[0-9A-F]{2}/i.test(dev.name)) continue;
            const m = /VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(dev.name);
            for (const inst of dev.subkeys()) {
                const u = { devKey: dev, inst, vid: m ? m[1].toUpperCase() : null, pid: m ? m[2].toUpperCase() : null, instance: 'USB\\' + dev.name + '\\' + inst.name, used: false };
                usbAll.push(u);
                usbBySerial.set(inst.name.toLowerCase(), u);
                const c = str(inst, 'ContainerID'); if (c) usbByContainer.set(c.toLowerCase(), u);
            }
        }
    }
    const mounted = [];
    const md = h.key('MountedDevices');
    if (md) {
        for (const v of md.values()) {
            const d = v.data || Buffer.alloc(0);
            if (d.length < 8) continue;
            const txt = d.toString('utf16le');
            if (!/^[_\\]\?\?[_\\]/.test(txt)) continue;
            const m = /USBSTOR#([^#]+)#([^#]+)#/i.exec(txt);
            mounted.push({ name: v.name, text: txt.replace(/\0+$/, ''), usbstor: m ? ('USBSTOR\\' + m[1] + '\\' + m[2]).toLowerCase() : null, value: v });
        }
    }
    ctx.mounted = { key: md, list: mounted };
    if (enumUsbstor) {
        for (const dev of enumUsbstor.subkeys()) {
            for (const inst of dev.subkeys()) {
                const instance = 'USBSTOR\\' + dev.name + '\\' + inst.name;
                const serialBare = inst.name.replace(/&\d+$/, '');
                const cont = str(inst, 'ContainerID');
                const u = (cont && usbByContainer.get(cont.toLowerCase())) || usbBySerial.get(serialBare.toLowerCase()) || null;
                if (u) u.used = true;
                ctx.usb.push({ cat: 'storage', devKey: dev, inst, instance, serial: inst.name, usb: u });
            }
        }
    }
    for (const u of usbAll) {
        if (u.used) continue;
        const svc = (str(u.inst, 'Service') || '').toLowerCase();
        const compat = [].concat(u.inst.get('CompatibleIDs') || []).join(' ').toLowerCase();
        if (svc === 'usbhub' || svc === 'usbhub3' || /usb\\class_09/.test(compat)) continue;   // hubs
        const mtp = /wpd|mtp/.test(svc) || /usb\\ms_comp_mtp|usb\\class_06/.test(compat) || /mtp|wpd/i.test(str(u.inst, 'Mfg') || '');
        ctx.usb.push({ cat: mtp ? 'mtp' : 'other', devKey: u.devKey, inst: u.inst, instance: u.instance, serial: u.inst.name, usb: u, usbOnly: true });
    }
}
readSystem.label = 'SYSTEM';

// ─── SOFTWARE ───────────────────────────────────────────────────────────
async function readSoftware(ctx) {
    const s = await openSource(ctx, 'SOFTWARE', CONFIG + 'SOFTWARE', ['system_info', 'os_account', 'installed_program', 'wifi_network']);
    ctx.software = s;
    if (!s) return;
    const h = s.hive;
    const cvPath = 'Microsoft\\Windows NT\\CurrentVersion';
    const cv = h.key(cvPath);
    if (cv) {
        const build = str(cv, 'CurrentBuild') || str(cv, 'CurrentBuildNumber');
        const one = (label, name, f, notes) => {
            const v = cv.value(name);
            if (!v || v.error) return;
            const field = f ? f(v) : (typeof v.value === 'string' && v.value.trim() ? { value: v.value.trim() } : null);
            if (!field) return;
            const locator = cvPath + '\\' + name;
            push(ctx, 'system_info', s, s.path, locator, {
                title: label, cat: 'system', cols: { name: label, value: field.value, time: field.time || null, hive: 'SOFTWARE' }, time: field.time || null,
                fields: [Object.assign({ label }, field, { src: 'SOFTWARE\\' + locator })],
                raw: [rawKey('SOFTWARE', s.path, cv, [name])], notes: notes || [],
            });
        };
        const pn = str(cv, 'ProductName');
        one('Product name', 'ProductName', null,
            pn && /windows 10/i.test(pn) && Number(build) >= 22000
                ? [`Windows 11 keeps "Windows 10" in ProductName. CurrentBuild ${build} is a Windows 11 build (22000 and later).`] : []);
        one('Edition', 'EditionID');
        one('Display version', 'DisplayVersion');
        if (!str(cv, 'DisplayVersion')) one('Release id', 'ReleaseId');
        one('Build', build && cv.value('CurrentBuild') ? 'CurrentBuild' : 'CurrentBuildNumber', (v) => {
            const ubr = num(cv, 'UBR');
            return { value: String(v.value) + (ubr != null ? '.' + ubr + ' (UBR ' + ubr + ')' : '') };
        });
        one('Registered owner', 'RegisteredOwner');
        one('Registered organization', 'RegisteredOrganization');
        one('Install date', 'InstallDate', (v) => (typeof v.value === 'number' && v.value ? { value: null, time: unixTime(v.value) } : null));
        one('Install time', 'InstallTime', (v) => (v.data && v.data.length === 8 ? { value: null, time: utcTime(filetimeFromBig(v.data.readBigUInt64LE(0)), 'UTC (FILETIME)') } : null));
        one('System root', 'SystemRoot');
        ctx.systemRoot = str(cv, 'SystemRoot') || null;    // its drive letter is the Windows partition's (browser download paths)
    }
    // ProfileList (accounts are built in readSam, which runs next)
    const plPath = cvPath + '\\ProfileList';
    const pl = h.key(plPath);
    ctx.profiles = [];
    if (pl) {
        for (const k of pl.subkeys()) {
            if (!/^S-\d-/i.test(k.name)) continue;
            const img = str(k, 'ProfileImagePath');
            ctx.profiles.push({ sid: k.name.replace(/\.bak$/i, ''), bak: /\.bak$/i.test(k.name), key: k, keyPath: plPath + '\\' + k.name, path: img, rel: profileRel(img) });
        }
    }
    // Installed programs (both views)
    for (const [view, base] of [['64-bit', 'Microsoft\\Windows\\CurrentVersion\\Uninstall'], ['32-bit', 'WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall']]) {
        const u = h.key(base);
        if (u) for (const k of u.subkeys()) programRecord(ctx, s, 'SOFTWARE', base, k, view, null);
    }
    // NetworkList profiles (Wi-Fi + other networks), merged with WLAN XML in readWlan
    ctx.netProfiles = [];
    const nlPath = cvPath + '\\NetworkList';
    const nl = h.key(nlPath + '\\Profiles');
    const sigs = new Map();
    for (const grp of ['Managed', 'Unmanaged']) {
        const g = h.key(nlPath + '\\Signatures\\' + grp);
        if (g) for (const k of g.subkeys()) { const pg = str(k, 'ProfileGuid'); if (pg) sigs.set(pg.toLowerCase(), { key: k, keyPath: nlPath + '\\Signatures\\' + grp + '\\' + k.name }); }
    }
    if (nl) {
        for (const k of nl.subkeys()) {
            ctx.netProfiles.push({ guid: k.name, key: k, keyPath: nlPath + '\\Profiles\\' + k.name, name: str(k, 'ProfileName'), nameType: num(k, 'NameType'), sig: sigs.get(k.name.toLowerCase()) || null });
        }
    }
}
readSoftware.label = 'SOFTWARE';

function profileRel(p) {
    if (!p) return null;
    let x = String(p).replace(/\//g, '\\');
    x = x.replace(/^%systemdrive%/i, '').replace(/^[a-z]:/i, '');
    if (/^%/.test(x)) return null;
    return x.startsWith('\\') ? x : '\\' + x;
}

function programRecord(ctx, s, hiveName, base, k, view, user) {
    const name = str(k, 'DisplayName');
    const locator = base + '\\' + k.name;
    const ver = str(k, 'DisplayVersion'), pub = str(k, 'Publisher'), inst = str(k, 'InstallDate');
    const size = num(k, 'EstimatedSize');
    const src = (n) => hiveName + '\\' + locator + '\\' + n;
    const fields = [
        F('Name', name || k.name, name ? src('DisplayName') : hiveName + '\\' + locator + ' (key name; no DisplayName value)'),
        F('Version', ver, ver && src('DisplayVersion')),
        F('Publisher', pub, pub && src('Publisher')),
        F('Install date (as stored)', inst, inst && src('InstallDate')),
        F('Install location', str(k, 'InstallLocation'), src('InstallLocation')),
        F('Uninstall command', str(k, 'UninstallString'), src('UninstallString')),
        F('Estimated size', size != null ? `${size} KB (as stored)` : null, src('EstimatedSize')),
        F('System component', num(k, 'SystemComponent') === 1 ? 'Yes (SystemComponent = 1)' : null, src('SystemComponent')),
        F('Listed in', view + (user ? ' · user ' + user : '') + ' Uninstall key', hiveName + '\\' + base),
        FT('Key last written', utcTime(k.lastWritten, 'UTC (key last-written time)'), hiveName + '\\' + locator),
    ].filter((f) => f.value != null || f.time);
    push(ctx, 'installed_program', s, s.path, locator, {
        title: name || k.name, cat: user ? 'user' : view === '32-bit' ? 'x86' : 'x64',
        cols: { name: name || k.name, nameFromKey: !name, version: ver, publisher: pub, installed: inst, view: user ? 'User: ' + user : view, written: utcTime(k.lastWritten, 'UTC (key last-written time)') },
        time: utcTime(k.lastWritten, 'UTC (key last-written time)'),
        fields, raw: [rawKey(hiveName, s.path, k)],
    });
}

// ─── SAM + profiles → os_account ────────────────────────────────────────
async function readSam(ctx) {
    const s = await openSource(ctx, 'SAM', CONFIG + 'SAM', ['os_account']);
    const profiles = ctx.profiles || [];
    const matched = new Set();
    const userDirs = (() => {
        const users = ctx.src.find(ctx.vol, '\\Users');
        ctx.sources.push({ vol: ctx.vol, name: 'Users folder', path: '\\Users', kinds: ['os_account'], status: users && users.isDir ? 'read' : 'not_found', reason: users && users.isDir ? null : 'Not found at \\Users', entryId: users ? users.id : null, dirty: false, deleted: false });
        if (!users || !users.isDir) return [];
        return ctx.src.children(users).filter((e) => e.isDir && !SKIP_USER_DIRS.has(e.name.toLowerCase()));
    })();
    ctx.userDirs = userDirs;
    const dirFor = (rel) => rel && userDirs.find((d) => d.path.toLowerCase() === rel.toLowerCase());
    const profFields = (p) => {
        const out = [];
        if (!p) return out;
        const src = 'SOFTWARE\\' + p.keyPath;
        out.push(F('SID', p.sid, 'SOFTWARE\\' + p.keyPath + ' (key name)'));
        out.push(F('Profile path', p.path, src + '\\ProfileImagePath'));
        const d = dirFor(p.rel);
        out.push(F('Profile folder', d ? d.path + (d.allocated ? '' : ' (deleted entry)') : (p.rel ? 'not found in the file list at ' + p.rel : null), d ? 'File system' : null));
        const lo = p.key.value('LocalProfileLoadTimeLow'), hi = p.key.value('LocalProfileLoadTimeHigh');
        if (lo && hi && typeof lo.value === 'number' && typeof hi.value === 'number') {
            out.push(FT('Profile last loaded', utcTime(filetimeFromBig((BigInt(hi.value) << 32n) | BigInt(lo.value)), 'UTC (FILETIME)'), src + '\\LocalProfileLoadTimeHigh + Low'));
        }
        out.push(FT('ProfileList key last written', utcTime(p.key.lastWritten, 'UTC (key last-written time)'), src));
        if (p.bak) out.push(F('Note', 'Key name ends in .bak (as stored)', src));
        return out;
    };
    if (s) {
        const h = s.hive;
        const acct = h.key('SAM\\Domains\\Account');
        const msid = acct ? machineSid((acct.value('V') || {}).data) : null;
        const usersKey = h.key('SAM\\Domains\\Account\\Users');
        const names = new Map();
        const nk = usersKey && usersKey.subkey('Names');
        if (nk) for (const k of nk.subkeys()) { const dv = k.value(''); if (dv) names.set(dv.type, k); }
        for (const k of usersKey ? usersKey.subkeys() : []) {
            if (!/^[0-9A-F]{8}$/i.test(k.name)) continue;
            const rid = parseInt(k.name, 16);
            const f = samF((k.value('F') || {}).data);
            const vv = samV((k.value('V') || {}).data);
            const name = (vv && vv.name) || (names.get(rid) ? names.get(rid).name : null);
            const sid = msid ? msid + '-' + rid : null;
            const prof = sid ? profiles.find((p) => p.sid.toUpperCase() === sid.toUpperCase()) : null;
            if (prof) matched.add(prof);
            const loc = 'SAM\\Domains\\Account\\Users\\' + k.name;
            const fsrc = 'SAM\\' + loc + '\\F';
            const flags = f ? ACB.filter(([b]) => f.acb & b).map(([, t]) => t) : [];
            const fields = [
                F('User name', name, vv && vv.name ? 'SAM\\' + loc + '\\V' : names.get(rid) ? 'SAM\\' + loc.replace(k.name, 'Names\\' + name) : null),
                F('Full name', vv && vv.fullName, 'SAM\\' + loc + '\\V'),
                F('Comment', vv && vv.comment, 'SAM\\' + loc + '\\V'),
                F('RID', `${rid} (0x${k.name.toUpperCase()})`, 'SAM\\' + loc + ' (key name)'),
                F('Microsoft account (as stored)', str(k, 'InternetUserName'), 'SAM\\' + loc + '\\InternetUserName'),
                F('Account flags', f ? `${flags.join(', ') || 'none'} (0x${f.acb.toString(16).toUpperCase().padStart(4, '0')})` : null, fsrc + ' offset 56'),
                f ? FT('Last logon', utcTime(f.lastLogon, 'UTC (FILETIME)'), fsrc + ' offset 8', { note: f.lastLogon.ms == null ? 'Not recorded (0)' : null }) : null,
                f ? F('Logon count (as stored)', f.logonCount, fsrc + ' offset 66') : null,
                f ? FT('Password last set', utcTime(f.pwdSet, 'UTC (FILETIME)'), fsrc + ' offset 24') : null,
                f ? FT('Last failed logon', utcTime(f.lastFailed, 'UTC (FILETIME)'), fsrc + ' offset 40') : null,
                f ? F('Failed logon count (as stored)', f.failedCount, fsrc + ' offset 64') : null,
                f && f.expires.ms != null ? FT('Account expires', utcTime(f.expires, 'UTC (FILETIME)'), fsrc + ' offset 32') : null,
            ].filter(Boolean).concat(profFields(prof)).filter((x) => x.value != null || x.time);
            push(ctx, 'os_account', s, s.path, loc, {
                title: name || ('RID ' + rid), cat: 'local',
                cols: { name: name || ('RID ' + rid), sid: sid || ('RID ' + rid), profile: prof ? prof.path : null, lastLogon: f ? utcTime(f.lastLogon, 'UTC (FILETIME)') : null, logons: f ? f.logonCount : null, type: 'Local (SAM)' },
                time: f ? utcTime(f.lastLogon, 'UTC (FILETIME)') : null,
                fields,
                raw: [rawKey('SAM', s.path, k, ['F', 'V', 'InternetUserName']), prof && ctx.software ? rawKey('SOFTWARE', ctx.software.path, prof.key) : null],
            });
        }
    }
    // Profiles with no SAM account (domain / Microsoft-linked / service profiles, or SAM not read)
    const sw = ctx.software;
    if (sw) {
        for (const p of profiles) {
            if (matched.has(p)) continue;
            matched.add(p);
            const well = WELL_KNOWN[p.sid.toUpperCase()];
            const folder = p.rel ? p.rel.split('\\').filter(Boolean).pop() : null;
            push(ctx, 'os_account', sw, sw.path, p.keyPath, {
                title: well || folder || p.sid, cat: well ? 'service' : 'profile',
                cols: { name: well || folder || p.sid, sid: p.sid, profile: p.path, lastLogon: null, logons: null, type: well ? 'Built-in service profile' : (s ? 'Profile only (no SAM account with this SID)' : 'Profile (SAM not read)') },
                time: null, fields: profFields(p).filter((x) => x.value != null || x.time),
                raw: [rawKey('SOFTWARE', sw.path, p.key)],
            });
        }
    }
    // Profile folders with no ProfileList entry
    const known = new Set(profiles.map((p) => (p.rel || '').toLowerCase()));
    for (const d of userDirs) {
        if (known.has(d.path.toLowerCase())) continue;
        push(ctx, 'os_account', { entry: d, path: d.path, hive: null }, d.path, 'folder', {
            title: d.name, cat: 'folder',
            cols: { name: d.name, sid: null, profile: d.path, lastLogon: null, logons: null, type: 'Profile folder only (no ProfileList entry)' },
            fields: [F('Profile folder', d.path + (d.allocated ? '' : ' (deleted entry)'), 'File system'),
                d.created ? FT('Folder created', { raw: String(d.created), ms: d.created, iso: new Date(d.created).toISOString(), basis: 'utc', basisLabel: 'UTC (file system time)' }, 'File system') : null].filter(Boolean),
        });
    }
}
readSam.label = 'SAM';

// ─── NTUSER.DAT per profile ─────────────────────────────────────────────
async function readUsers(ctx) {
    const seen = new Set();
    const list = [];
    for (const p of ctx.profiles || []) if (p.rel && !WELL_KNOWN[p.sid.toUpperCase()]) list.push({ rel: p.rel, sid: p.sid });
    for (const d of ctx.userDirs || []) list.push({ rel: d.path, sid: null });
    ctx.ntuser = [];
    ctx.userHomes = [];
    for (const u of list) {
        const lc = u.rel.toLowerCase();
        if (seen.has(lc)) continue;
        seen.add(lc);
        const user = u.rel.split('\\').filter(Boolean).pop();
        const sid = u.sid || ((ctx.profiles || []).find((p) => (p.rel || '').toLowerCase() === lc) || {}).sid || null;
        ctx.userHomes.push({ rel: u.rel, user, sid });
        const path = u.rel + '\\NTUSER.DAT';
        if (!ctx.src.find(ctx.vol, path)) {
            ctx.sources.push({ vol: ctx.vol, name: 'NTUSER.DAT', user, path, kinds: ['installed_program', 'usb_device'], status: 'not_found', reason: 'Not found at ' + path, entryId: null, dirty: false, deleted: false });
            continue;
        }
        const s = await openSource(ctx, 'NTUSER.DAT', path, ['installed_program', 'usb_device']);
        if (!s) continue;
        s.log.user = user;
        s.user = user; s.sid = sid;
        ctx.ntuser.push(s);
        const base = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
        const un = s.hive.key(base);
        if (un) for (const k of un.subkeys()) programRecord(ctx, s, 'NTUSER.DAT', base, k, 'user', user);
        const mpPath = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\MountPoints2';
        const mp = s.hive.key(mpPath);
        s.mountPoints = mp ? mp.subkeys().filter((k) => /^\{[0-9a-f-]{36}\}$/i.test(k.name)).map((k) => ({ guid: k.name.toLowerCase(), key: k, keyPath: mpPath + '\\' + k.name })) : [];
        await yieldNow();
    }
}
readUsers.label = 'NTUSER.DAT';

// ─── setupapi.dev.log ───────────────────────────────────────────────────
async function readSetupapi(ctx) {
    ctx.setupapi = new Map();
    const inf = ctx.src.find(ctx.vol, '\\Windows\\INF');
    const files = inf && inf.isDir ? ctx.src.children(inf).filter((e) => !e.isDir && /^setupapi\.dev(\.\d+_\d+)?\.log$/i.test(e.name)) : [];
    if (!files.length) {
        ctx.sources.push({ vol: ctx.vol, name: 'setupapi.dev.log', path: '\\Windows\\INF\\setupapi.dev.log', kinds: ['usb_device'], status: 'not_found', reason: 'Not found at \\Windows\\INF\\setupapi.dev.log', entryId: null, dirty: false, deleted: false });
        return;
    }
    files.sort((a, b) => (a.allocated === b.allocated ? 0 : a.allocated ? -1 : 1));
    for (const e of files) {
        const log = { vol: ctx.vol, name: 'setupapi.dev.log', path: e.path, kinds: ['usb_device'], status: 'read', reason: e.allocated ? null : 'Read from a deleted entry.', entryId: e.id, dirty: false, deleted: !e.allocated };
        ctx.sources.push(log);
        try {
            const buf = await ctx.src.readAll(e, LOG_MAX);
            const text = buf[0] === 0xFF && buf[1] === 0xFE ? buf.toString('utf16le', 2) : buf.toString('utf8');
            for (const [lc, x] of parseSetupapi(text)) {
                const prev = ctx.setupapi.get(lc);
                const t = localTime(x.raw, ...x.parts, ctx.tzName, 'local time in setupapi.dev.log');
                if (!prev || (t && prev.time && t.naiveMs < prev.time.naiveMs)) ctx.setupapi.set(lc, Object.assign(x, { time: t, entry: e }));
            }
        } catch (x) { log.status = 'error'; log.reason = (x && x.message) || String(x); }
        await yieldNow();
    }
}
readSetupapi.label = 'setupapi.dev.log';

// ─── USB records (SYSTEM + NTUSER MountPoints2 + setupapi) ──────────────
async function finishUsb(ctx) {
    const s = ctx.system;
    if (!s || !ctx.usb) return;
    const ccs = ctx.ccs;
    const mounted = (ctx.mounted && ctx.mounted.list) || [];
    for (const d of ctx.usb) {
        const inst = d.inst;
        const base = ccs + '\\Enum\\' + d.instance;
        const fields = [], raw = [];
        const ven = /Ven_([^&]*)/i.exec(d.devKey.name), prod = /Prod_([^&]*)/i.exec(d.devKey.name);
        const friendly = str(inst, 'FriendlyName') || (d.usb && str(d.usb.inst, 'FriendlyName'));
        const desc = stripInf(str(inst, 'DeviceDesc')) || (d.usb && stripInf(str(d.usb.inst, 'DeviceDesc')));
        const title = friendly || desc || [ven && ven[1], prod && prod[1]].filter(Boolean).join(' ') || d.devKey.name;
        fields.push(F('Device name', title, friendly ? 'SYSTEM\\' + base + '\\FriendlyName' : desc ? 'SYSTEM\\' + base + '\\DeviceDesc' : 'SYSTEM\\' + base + ' (key name)'));
        if (d.cat === 'storage') fields.push(F('Vendor / product', [ven && 'Ven_' + ven[1], prod && 'Prod_' + prod[1]].filter(Boolean).join('&') || d.devKey.name, 'SYSTEM\\' + ccs + '\\Enum\\USBSTOR\\' + d.devKey.name + ' (key name)'));
        if (d.usb && d.usb.vid) fields.push(F('USB vendor / product id', `VID_${d.usb.vid} PID_${d.usb.pid}`, 'SYSTEM\\' + ccs + '\\Enum\\USB\\' + d.usb.devKey.name + ' (key name)'));
        const noSerial = d.serial.length > 1 && d.serial[1] === '&';
        fields.push(F('Serial (as stored)', d.serial, 'SYSTEM\\' + base + ' (key name)',
            noSerial ? { note: 'The "&" as the second character means Windows made this id because the device reported no serial number.' } : null));
        const svc = str(inst, 'Service'); if (svc) fields.push(F('Service (driver)', svc, 'SYSTEM\\' + base + '\\Service'));
        // times
        const setup = ctx.setupapi && (ctx.setupapi.get(d.instance.toLowerCase()) || (d.usb && ctx.setupapi.get(d.usb.instance.toLowerCase())));
        const props = {};
        for (const [code, label] of [['64', 'Install date (0064)'], ['65', 'First install date (0065)'], ['66', 'Last arrival date (0066)'], ['67', 'Last removal date (0067)']]) {
            let p = devPropTime(inst, code), from = base;
            if (!p && d.usb && !d.usbOnly) { p = devPropTime(d.usb.inst, code); from = ccs + '\\Enum\\' + d.usb.instance; }
            if (p) { props[code] = { t: utcTime(p.ft, 'UTC (FILETIME)'), src: 'SYSTEM\\' + from + '\\Properties\\' + DEV_PROPS + '\\00' + code, key: p.key }; }
        }
        let first = null, firstSrc = null;
        if (setup && setup.time) { first = setup.time; firstSrc = `${setup.entry.path} line ${setup.line - 1} section start (local time in log)`; }
        else if (props['65'] && props['65'].t) { first = props['65'].t; firstSrc = props['65'].src + ' (UTC)'; }
        const last = props['66'] ? props['66'].t : null;
        const lastSrc = props['66'] ? props['66'].src + ' (UTC)' : null;
        fields.push(FT('First connected', first, firstSrc, first ? null : { note: 'Not found in setupapi.dev.log or property 0065' }));
        fields.push(FT('Last connected', last, lastSrc, last ? null : { note: 'Property 0066 not found' }));
        for (const code of ['64', '65', '66', '67']) if (props[code]) fields.push(FT({ 64: 'Install date (0064)', 65: 'First install date (0065)', 66: 'Last arrival date (0066)', 67: 'Last removal date (0067)' }[code], props[code].t, props[code].src));
        if (setup) fields.push(FT('setupapi.dev.log section start', setup.time, `${setup.entry.path} line ${setup.line - 1}`));
        // drive letter + volume GUIDs from MountedDevices
        const mine = d.cat === 'storage' ? mounted.filter((m) => m.usbstor && m.usbstor === d.instance.toLowerCase()) : [];
        const letters = mine.filter((m) => /^\\DosDevices\\[A-Z]:$/i.test(m.name)).map((m) => m.name.slice(-2).toUpperCase());
        const guids = mine.map((m) => /Volume(\{[0-9a-f-]{36}\})/i.exec(m.name)).filter(Boolean).map((m) => m[1].toLowerCase());
        if (letters.length) fields.push(F('Drive letter (last assigned, as stored)', letters.join(', '), 'SYSTEM\\MountedDevices\\' + mine.filter((m) => /^\\DosDevices/i.test(m.name)).map((m) => m.name).join(', ')));
        if (guids.length) fields.push(F('Volume GUID', guids.join(', '), 'SYSTEM\\MountedDevices\\\\??\\Volume{…}'));
        // users (NTUSER MountPoints2)
        const users = [];
        for (const nt of ctx.ntuser || []) {
            for (const mp of nt.mountPoints || []) {
                if (!guids.includes(mp.guid)) continue;
                users.push(nt.user);
                fields.push(F('User (from NTUSER.DAT)', nt.user + (nt.sid ? ' · ' + nt.sid : ''), nt.path + ' · ' + mp.keyPath));
                fields.push(FT(`MountPoints2 key last written (${nt.user})`, utcTime(mp.key.lastWritten, 'UTC (key last-written time)'), nt.path + ' · ' + mp.keyPath));
                raw.push(rawKey('NTUSER.DAT', nt.path, mp.key));
            }
        }
        raw.unshift(rawKey('SYSTEM', s.path, inst));
        for (const code of ['64', '65', '66', '67']) if (props[code]) raw.push(rawKey('SYSTEM', s.path, props[code].key));
        if (d.usb && !d.usbOnly) raw.push(rawKey('SYSTEM', s.path, d.usb.inst));
        if (mine.length && ctx.mounted.key) raw.push(rawKey('SYSTEM', s.path, ctx.mounted.key, mine.map((m) => m.name)));
        if (setup) raw.push({ file: 'setupapi.dev.log', path: setup.entry.path, line: setup.line - 1, text: setup.header + '\n' + setup.startLine });
        fields.push(FT('Device key last written', utcTime(inst.lastWritten, 'UTC (key last-written time)'), 'SYSTEM\\' + base));
        push(ctx, 'usb_device', s, 'usb', d.instance, {
            title, cat: d.cat,
            cols: { device: title, serial: d.serial, first, last, drive: letters.join(', ') || null, user: users.join(', ') || null },
            time: last || first || null,
            fields: fields.filter((f) => f.value != null || f.time || f.note), raw,
        });
    }
}
finishUsb.label = 'USB devices';

// ─── Wi-Fi: WLAN profile XML + NetworkList ──────────────────────────────
async function readWlan(ctx) {
    const base = '\\ProgramData\\Microsoft\\Wlansvc\\Profiles\\Interfaces';
    const dir = ctx.src.find(ctx.vol, base);
    const xmls = [];
    if (dir && dir.isDir) {
        for (const iface of ctx.src.children(dir)) {
            if (!iface.isDir) continue;
            for (const f of ctx.src.children(iface)) if (!f.isDir && /\.xml$/i.test(f.name)) xmls.push({ iface: iface.name, entry: f });
        }
    }
    const log = { vol: ctx.vol, name: 'WLAN profiles', path: base, kinds: ['wifi_network'], status: dir && dir.isDir ? 'read' : 'not_found', reason: dir && dir.isDir ? `${xmls.length} profile file(s)` : 'Not found at ' + base, entryId: dir ? dir.id : null, dirty: false, deleted: false };
    ctx.sources.push(log);
    const byName = new Map();
    for (const x of xmls) {
        try {
            const buf = await ctx.src.readAll(x.entry, XML_MAX);
            const text = buf[0] === 0xFF && buf[1] === 0xFE ? buf.toString('utf16le', 2) : buf.toString('utf8').replace(/^\uFEFF/, '');
            const p = parseWlanXml(text);
            const name = p.name || p.ssid || x.entry.name.replace(/\.xml$/i, '');
            const lc = name.toLowerCase();
            const prev = byName.get(lc);
            if (!prev || (!prev.entry.allocated && x.entry.allocated)) byName.set(lc, Object.assign(x, { p, name, text }));
        } catch (e) {
            log.reason = (log.reason ? log.reason + '; ' : '') + x.entry.path + ': ' + ((e && e.message) || e);
        }
    }
    const nets = ctx.netProfiles || [];
    const usedNet = new Set();
    const sw = ctx.software;
    const tz = ctx.tzName;
    const netFields = (n) => {
        if (!n) return [];
        const src = 'SOFTWARE\\' + n.keyPath;
        const typeTxt = n.nameType === 0x47 ? 'Wireless (NameType 0x47)' : n.nameType === 0x06 ? 'Wired (NameType 0x06)' : n.nameType === 0x17 ? 'Mobile broadband (NameType 0x17)' : n.nameType != null ? `NameType 0x${n.nameType.toString(16).toUpperCase()}` : null;
        const out = [
            F('Profile name (NetworkList)', n.name, src + '\\ProfileName'),
            F('Network type', typeTxt, src + '\\NameType'),
            F('Description', str(n.key, 'Description'), src + '\\Description'),
            FT('First connected', systemTime((n.key.value('DateCreated') || {}).data, tz, 'local time of the computer (SYSTEMTIME, as stored)'), src + '\\DateCreated (local time)'),
            FT('Last connected', systemTime((n.key.value('DateLastConnected') || {}).data, tz, 'local time of the computer (SYSTEMTIME, as stored)'), src + '\\DateLastConnected (local time)'),
        ];
        if (n.sig) {
            const mac = n.sig.key.value('DefaultGatewayMac');
            const ssrc = 'SOFTWARE\\' + n.sig.keyPath;
            if (mac && mac.data && mac.data.length >= 6) out.push(F('Default gateway MAC (as stored)', [...mac.data.subarray(0, 6)].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(':'), ssrc + '\\DefaultGatewayMac'));
            out.push(F('DNS suffix', str(n.sig.key, 'DnsSuffix'), ssrc + '\\DnsSuffix'));
        }
        return out;
    };
    const mk = (x, n) => {
        const p = x ? x.p : null;
        const name = x ? x.name : n.name || n.guid;
        const fields = [F('Network name (SSID)', p ? p.ssid || name : n.name, p ? x.entry.path + ' <SSID>' : 'SOFTWARE\\' + n.keyPath + '\\ProfileName')];
        let secret = null;
        if (p) {
            const fsrc = x.entry.path;
            fields.push(F('SSID (hex, as stored)', p.ssidHex, fsrc + ' <hex>'));
            fields.push(F('Authentication', p.authentication, fsrc + ' <authentication>'));
            fields.push(F('Encryption', p.encryption, fsrc + ' <encryption>'));
            fields.push(F('Connection mode', p.connectionMode, fsrc + ' <connectionMode>'));
            fields.push(F('Hidden network (nonBroadcast)', p.nonBroadcast, fsrc + ' <nonBroadcast>'));
            fields.push(F('Interface', x.iface, fsrc));
            if (p.keyMaterial) {
                secret = p.keyMaterial;
                const prot = String(p.keyProtected).toLowerCase() === 'true';
                fields.push(F('Key material', 'Stored · hidden', fsrc + ' <keyMaterial>', {
                    secret: true,
                    note: prot ? `Stored protected (protected = true): encrypted by Windows (DPAPI). VIPER shows it as stored and does not decrypt it. Key type: ${p.keyType || 'no value'}.`
                        : `Stored unprotected (protected = ${p.keyProtected || 'no value'}). Key type: ${p.keyType || 'no value'}.`,
                }));
            } else if (p.keyType) fields.push(F('Key material', 'Not stored in this profile', fsrc));
            if (x.entry.created) fields.push(FT('Profile file created', { raw: String(x.entry.created), ms: x.entry.created, iso: new Date(x.entry.created).toISOString(), basis: 'utc', basisLabel: 'UTC (file system time)' }, fsrc + ' (file system)'));
            if (x.entry.modified) fields.push(FT('Profile file modified', { raw: String(x.entry.modified), ms: x.entry.modified, iso: new Date(x.entry.modified).toISOString(), basis: 'utc', basisLabel: 'UTC (file system time)' }, fsrc + ' (file system)'));
        }
        const nf = netFields(n);
        const all = fields.concat(nf).filter((f) => f.value != null || f.time);
        const first = all.find((f) => f.label === 'First connected');
        const last = all.find((f) => f.label === 'Last connected');
        const raw = [];
        if (x) raw.push({ file: 'WLAN profile', path: x.entry.path, line: null, text: x.text.replace(/<keyMaterial>[\s\S]*?<\/keyMaterial>/i, '<keyMaterial>(hidden — use Reveal key material)</keyMaterial>').slice(0, 8000) });
        if (n && sw) { raw.push(rawKey('SOFTWARE', sw.path, n.key)); if (n.sig) raw.push(rawKey('SOFTWARE', sw.path, n.sig.key)); }
        const srcObj = x ? { entry: x.entry, path: x.entry.path, hive: null } : sw;
        const typeCat = p ? 'wireless' : n && n.nameType === 0x47 ? 'wireless' : 'other';
        const rec = push(ctx, 'wifi_network', srcObj, 'wifi', name, {
            title: name, cat: typeCat,
            cols: { name, auth: p ? p.authentication : null, first: first ? first.time : null, last: last ? last.time : null, type: typeCat === 'wireless' ? 'Wireless' : (nf[1] && nf[1].value) || 'Other' },
            time: last ? last.time : first ? first.time : null,
            fields: all, raw, hasSecret: !!secret,
        });
        if (n && sw && x) rec.prov.alsoFrom = sw.path + ' · ' + n.keyPath;
        if (secret) ctx.secrets[rec.rid] = secret;
    };
    for (const x of byName.values()) {
        const n = nets.find((k) => !usedNet.has(k) && k.name && k.name.toLowerCase() === x.name.toLowerCase());
        if (n) usedNet.add(n);
        mk(x, n || null);
    }
    for (const n of nets) if (!usedNet.has(n)) mk(null, n);
}
readWlan.label = 'Wi-Fi profiles';

module.exports = {
    readArtifacts, parseSetupapi, parseWlanXml, samF, samV, machineSid, profileRel, rawText, sortMs, ridOf,
    PARSER, KINDS, KIND_SOURCES, DIRTY_NOTE,
};
