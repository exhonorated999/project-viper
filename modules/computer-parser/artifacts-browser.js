/**
 * Computer Parser — web history, downloads, searches, bookmarks, cookies and form data (Phase 4B, part 3). Used by artifacts.js:
 *
 *   const BR = require('./artifacts-browser').create({ push, F, FT, fsTime, yieldNow });
 *   await BR.readBrowsers(ctx)    // needs ctx.userHomes (readUsers), ctx.systemRoot (readSoftware), ctx.opt.scratch
 *
 * Chromium family (Chrome, Edge, Brave, Vivaldi, Chromium, Opera / Opera GX): <profile>\History (SQLite)
 * and <profile>\Bookmarks (JSON), <profile>\Network\Cookies (or the older <profile>\Cookies) and <profile>\Web Data.
 * Firefox: Profiles\<profile>\places.sqlite, cookies.sqlite and formhistory.sqlite.
 * A database is never opened on the image: it is copied with its -wal / -journal into the image's scratch
 * folder (scratch-db.js), opened read-only there and deleted after reading; the copies (SHA-256, size,
 * scratch path) are returned for the audit log.
 *
 * Record kinds: web_visit (one per visit row), web_download, web_search (Chromium keyword_search_terms),
 * web_bookmark, web_cookie, web_autofill (Chromium Web Data autofill; Firefox moz_formhistory).
 * cat = the browser (chrome, edge, brave, vivaldi, chromium, opera, firefox).
 * Cookie and form values are never put in a record, list, raw row or search text: they go to ctx.secrets
 * (like Wi-Fi key material) and are shown only through the logged reveal. Encrypted cookie values are kept
 * as stored (hex) and never decrypted. Saved passwords (Login Data, logins.json) are not read.
 * Times are kept as stored with their epoch: WebKit (microseconds since 1601-01-01, UTC), PRTime
 * (microseconds since 1970-01-01, UTC) and, for Firefox download end times, milliseconds since 1970.
 * Stored numbers (transition, visit type, state, danger type) are shown as stored; only the names
 * the browser itself documents are added. Nothing here decides anything about a site or a file.
 */
'use strict';

const DB_MAX = 256 * 1024 * 1024;
const JSON_MAX = 32 * 1024 * 1024;
const ZONE_MAX = 64 * 1024;
const PAGE = 5000;
const CAP = { visits: 100000, downloads: 20000, searches: 20000, bookmarks: 20000, cookies: 50000, autofill: 20000 };
const PROFILE_DIRS_MAX = 500;
const KINDS = ['web_visit', 'web_download', 'web_search', 'web_bookmark', 'web_cookie', 'web_autofill'];

const CHROMIUM = [
    { key: 'chrome', name: 'Chrome', rel: '\\AppData\\Local\\Google\\Chrome\\User Data' },
    { key: 'edge', name: 'Edge', rel: '\\AppData\\Local\\Microsoft\\Edge\\User Data' },
    { key: 'brave', name: 'Brave', rel: '\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data' },
    { key: 'vivaldi', name: 'Vivaldi', rel: '\\AppData\\Local\\Vivaldi\\User Data' },
    { key: 'chromium', name: 'Chromium', rel: '\\AppData\\Local\\Chromium\\User Data' },
    { key: 'opera', name: 'Opera', rel: '\\AppData\\Roaming\\Opera Software\\Opera Stable' },
    { key: 'opera', name: 'Opera GX', rel: '\\AppData\\Roaming\\Opera Software\\Opera GX Stable' },
];
const FIREFOX = { key: 'firefox', name: 'Firefox', rel: '\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles' };
const LOOKED = 'Chrome, Edge, Brave, Vivaldi, Chromium, Opera or Firefox profile';

// ─── times (kept as stored, with their epoch) ───────────────────────────
const WK_EPOCH_MS = 11644473600000;
const WK = 'UTC (WebKit time: microseconds since 1601-01-01)';
const PR = 'UTC (PRTime: microseconds since 1970-01-01)';
const UMS = 'UTC (milliseconds since 1970-01-01)';
const LO = Date.UTC(1990, 0), HI = Date.UTC(2200, 0);

function toBig(v) {
    if (typeof v === 'bigint') return v;
    if (typeof v === 'number' && isFinite(v)) return BigInt(Math.trunc(v));
    if (typeof v === 'string' && /^-?\d{1,20}$/.test(v.trim())) return BigInt(v.trim());
    return null;
}
/** → null (no value) | { zero: true, raw } | { raw, ms, iso, basis, basisLabel } (ms null when not a plausible time). */
function epochTime(v, divToMs, offsetMs, label, mulToMs) {
    const b = toBig(v);
    if (b == null) return null;
    if (b === 0n) return { zero: true, raw: '0' };
    const big = b * (mulToMs || 1n) / divToMs;
    const ms = big > 1000000000000000n || big < -1000000000000000n ? NaN : Number(big) - offsetMs;
    const ok = ms >= LO && ms <= HI;
    return ok ? { raw: b.toString(), ms, iso: new Date(ms).toISOString(), basis: 'utc', basisLabel: label } : { raw: b.toString(), ms: null, basis: 'utc', basisLabel: label };
}
const webkitTime = (v) => epochTime(v, 1000n, WK_EPOCH_MS, WK);
const prTime = (v) => epochTime(v, 1000n, 0, PR);
const unixMsTime = (v) => epochTime(v, 1n, 0, UMS);
const USEC = 'UTC (seconds since 1970-01-01)';
const unixSecTime = (v) => epochTime(v, 1n, 0, USEC, 1000n);
/** Firefox moz_cookies.expiry: seconds since 1970 in older versions, milliseconds in newer ones. Read by size; the basis says which. */
function ffExpiryTime(v) {
    const b = toBig(v);
    if (b == null || b === 0n) return epochTime(v, 1n, 0, USEC, 1000n);
    const big = b < 0n ? -b : b;
    return big >= 100000000000n
        ? epochTime(v, 1n, 0, 'UTC (milliseconds since 1970-01-01; read as milliseconds because the value is too large for seconds)')
        : epochTime(v, 1n, 0, 'UTC (seconds since 1970-01-01; read as seconds because the value is too small for milliseconds)', 1000n);
}
const timeOnly = (t) => (t && !t.zero ? t : null);

// ─── stored values ──────────────────────────────────────────────────────
const num = (v) => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : v == null ? null : Number(v));
const txt = (v) => (v == null ? null : typeof v === 'string' ? v : Buffer.isBuffer(v) ? null : String(v));
const plural = (n, one, many) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
function valText(v) {
    if (v == null) return 'NULL';
    if (typeof v === 'bigint' || typeof v === 'number') return String(v);
    if (Buffer.isBuffer(v)) return `x'${v.subarray(0, 64).toString('hex').toUpperCase()}'${v.length > 64 ? ` … (${v.length} bytes)` : ''}`;
    const s = String(v);
    return JSON.stringify(s.length > 2000 ? s.slice(0, 2000) + '…' : s);
}
const rowText = (table, row) => `${table}\n` + Object.keys(row).map((k) => `${k} = ${valText(row[k])}`).join('\n');
/** rowText with the value columns hidden (they are only shown through the logged reveal). */
function hiddenRowText(table, row, hide) {
    const h = {};
    for (const k of Object.keys(row)) {
        const v = row[k];
        const empty = v == null || (Buffer.isBuffer(v) ? v.length === 0 : String(v) === '');
        h[k] = hide.includes(k) && !empty ? { hidden: Buffer.isBuffer(v) ? `(${v.length} bytes, hidden; use Reveal value)` : '(hidden; use Reveal value)' } : v;
    }
    return `${table}\n` + Object.keys(h).map((k) => `${k} = ${h[k] && h[k].hidden ? h[k].hidden : valText(h[k])}`).join('\n');
}
const HIDDEN = 'Stored · hidden';
const COOKIE_ENC_NOTE = 'Chromium-family browsers keep the value encrypted (AES, with a key protected by Windows DPAPI in the profile\'s Local State file). VIPER shows the bytes as stored, in hex, and does not decrypt them.';
const FORM_NOTE = 'Text typed into a web form field with this name, which the browser saved to suggest again. The site the form was on is not stored with it.';
/** Columns of a table ('' when it is not there). */
function columns(db, table) {
    try { return db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name); } catch (_) { return []; }
}
const sel = (cols, alias) => cols.map((c) => `${alias}."${c}" AS "${alias}__${c}"`).join(', ');
function split(row) {
    const out = {};
    for (const k of Object.keys(row)) {
        const i = k.indexOf('__');
        const a = k.slice(0, i), c = k.slice(i + 2);
        (out[a] || (out[a] = {}))[c] = row[k];
    }
    return out;
}
const baseName = (p) => { const s = String(p || '').replace(/[\\/]+$/, ''); return s.slice(Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')) + 1) || s; };
/** Firefox destinationFileURI → a Windows path (file:///C:/a%20b → C:\a b). */
function fileUriToPath(u) {
    const m = /^file:\/\/\/?(.*)$/i.exec(String(u || ''));
    if (!m) return null;
    let p;
    try { p = decodeURIComponent(m[1]); } catch (_) { p = m[1]; }
    return /^[A-Za-z]:\//.test(p) ? p.replace(/\//g, '\\') : p;
}

// Chromium PageTransition (core type in the low byte; qualifier bits above it), names as Chromium documents them.
const CORE = ['Link', 'Typed', 'Auto bookmark', 'Auto subframe', 'Manual subframe', 'Generated', 'Auto toplevel', 'Form submit', 'Reload', 'Keyword', 'Keyword generated'];
const QUAL = [[0x00800000, 'Forward / back'], [0x01000000, 'From address bar'], [0x02000000, 'Home page'], [0x04000000, 'From API'],
    [0x10000000, 'Chain start'], [0x20000000, 'Chain end'], [0x40000000, 'Client redirect'], [0x80000000, 'Server redirect']];
function transitionText(v) {
    const t = num(v);
    if (t == null) return null;
    const u = t >>> 0, core = u & 0xFF;
    const q = QUAL.filter(([b]) => (u & b) >>> 0).map(([, l]) => l);
    return `${CORE[core] || 'Core type not in Chromium\'s list'} (core type ${core})${q.length ? '; qualifiers: ' + q.join(', ') : ''} · stored 0x${u.toString(16).toUpperCase().padStart(8, '0')}`;
}
const FF_VISIT = { 1: 'Link', 2: 'Typed', 3: 'Bookmark', 4: 'Embed', 5: 'Permanent redirect', 6: 'Temporary redirect', 7: 'Download', 8: 'Framed link', 9: 'Reload' };
const CR_STATE = { 0: 'In progress', 1: 'Complete', 2: 'Cancelled', 3: 'Interrupted (older value)', 4: 'Interrupted' };
const FF_STATE = { 0: 'In progress', 1: 'Finished', 2: 'Failed', 3: 'Cancelled', 4: 'Paused' };
const ZONES = { 0: 'Local computer', 1: 'Local intranet', 2: 'Trusted sites', 3: 'Internet', 4: 'Restricted sites' };
const named = (v, map) => { const n = num(v); return n == null ? null : map[n] ? `${map[n]} (${n})` : `${n} (as stored)`; };
const DANGER_NOTE = 'Chromium stores a number from its own list here. VIPER shows the number as stored and does not interpret it.';
const SEARCH_TIME_NOTE = 'Chromium stores no time for a search term. The time shown is when the search results page (this URL) was last visited, from urls.last_visit_time.';

function create(H) {
    const { push, F, FT } = H;
    const yieldNow = H.yieldNow || (() => new Promise((r) => setImmediate(r)));

    /** A time field: "Not recorded (0)" for a zero, the raw value when it is not a plausible time. */
    function TF(label, t, src) {
        if (!t) return null;
        if (t.zero) return F(label, 'Not recorded (0)', src);
        return FT(label, t, src, t.ms == null ? { note: `Raw value ${t.raw} is not a time VIPER can read (${t.basisLabel}).` } : null);
    }
    const clean = (list) => list.filter((f) => f && (f.value != null || f.time || f.note));
    const who = (P) => [F('Browser', P.browser, P.where), F('Profile', P.profile, P.dir), F('User', P.user + (P.sid ? ' · ' + P.sid : ''), P.home + ' (profile folder)')];

    // ── saved file on the image ─────────────────────────────────────────
    function lookupSaved(ctx, p) {
        const m = /^([A-Za-z]):\\(.+)$/.exec(String(p || ''));
        if (!m) return { state: 'other', text: 'Not a local drive path; not looked up.' };
        const drive = m[1].toUpperCase();
        const sys = (/^([A-Za-z]):/.exec(ctx.systemRoot || '') || [])[1];
        if (!sys) return { state: 'nodrive', text: 'Not looked up: the Windows drive letter is not known (SOFTWARE SystemRoot was not read).' };
        if (drive !== sys.toUpperCase()) return { state: 'otherdrive', text: `Not looked up: saved to drive ${drive}:. VIPER looks up only paths on the Windows drive (${sys.toUpperCase()}:, partition ${ctx.vol}); which partition was ${drive}: on this computer is not known.` };
        const e = ctx.src.find(ctx.vol, '\\' + m[2]);
        if (!e || e.isDir) return { state: 'notfound', text: `Not found at this path on partition ${ctx.vol}.` };
        return { state: e.allocated ? 'present' : 'deleted', entry: e, text: e.allocated ? `On the image (partition ${ctx.vol})` : `Only a deleted entry is at this path (partition ${ctx.vol})` };
    }
    /** Zone.Identifier stream of a saved file → { fields, raw } | { fields } with the reason it is absent. */
    async function zoneOf(ctx, e) {
        const src = `${e.path}:Zone.Identifier`;
        const fsName = (ctx.volInfo && ctx.volInfo.fileSystem) || '';
        if (!/ntfs/i.test(fsName)) return { fields: [F('Zone.Identifier', `None: the file system of partition ${ctx.vol} (${fsName || 'not known'}) has no alternate data streams.`, e.path)] };
        if (!ctx.src.streams) return { fields: [F('Zone.Identifier', 'Not read (streams are not listed by this reader).', e.path)] };
        const st = (ctx.src.streams(e) || []).find((s) => /:Zone\.Identifier$/i.test(s.name || ''));
        if (!st) return { fields: [F('Zone.Identifier', 'No Zone.Identifier stream on the saved file.', e.path)] };
        let buf;
        try { buf = await ctx.src.readAll(st, ZONE_MAX); } catch (x) { return { fields: [F('Zone.Identifier', 'Could not be read: ' + ((x && x.message) || x), src)] }; }
        const text = buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE ? buf.subarray(2).toString('utf16le') : buf.toString('utf8').replace(/^\uFEFF/, '');
        const kv = {};
        for (const line of text.split(/\r?\n/)) { const i = line.indexOf('='); if (i > 0) kv[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
        return {
            fields: clean([
                F('Zone.Identifier ZoneId', kv.zoneid != null ? named(kv.zoneid, ZONES) : 'No ZoneId line', src, { note: 'The URL security zone Windows recorded when the file was saved (0 local computer, 1 intranet, 2 trusted sites, 3 Internet, 4 restricted sites).' }),
                F('Zone.Identifier ReferrerUrl', kv.referrerurl, src),
                F('Zone.Identifier HostUrl', kv.hosturl, src),
            ]),
            raw: { file: 'Zone.Identifier stream', path: src, line: null, text: text.slice(0, 4000) },
            entry: st,
        };
    }
    async function savedFields(ctx, label, p) {
        const out = { fields: [], raw: [], links: [], state: null };
        if (!p) return out;
        const L = lookupSaved(ctx, p);
        out.state = L.state;
        out.fields.push(F(label, L.text, L.entry ? L.entry.path : p));
        if (L.entry) {
            out.links.push({ label: L.state === 'deleted' ? 'Open the deleted entry in File system' : 'Open the saved file in File system', entryId: L.entry.id });
            const z = await zoneOf(ctx, L.entry);
            out.fields.push(...z.fields);
            if (z.raw) out.raw.push(z.raw);
        }
        return out;
    }

    // ── one database, copied to scratch ─────────────────────────────────
    async function openCopy(ctx, mainE) {
        const src = ctx.src;
        const parts = { main: { buf: await src.readAll(mainE, DB_MAX), entry: mainE }, wal: null, journal: null };
        const notes = [];
        for (const [part, suffix] of [['wal', '-wal'], ['journal', '-journal']]) {
            const e = src.find(ctx.vol, mainE.path + suffix);
            if (!e || e.isDir || !e.size) continue;
            if (!e.allocated) { notes.push(`Only a deleted ${suffix} entry is next to it; it was not used.`); continue; }
            try { parts[part] = { buf: await src.readAll(e, DB_MAX), entry: e }; } catch (x) { notes.push(`The ${suffix} file could not be read (${(x && x.message) || x}); the database was read without it.`); }
        }
        if (!ctx.opt.scratch) throw Object.assign(new Error('No scratch folder is available, so the database was not copied or read.'), { code: 'NO_SCRATCH' });
        const h = ctx.opt.scratch.open(parts);
        h.db.defaultSafeIntegers(true);
        if (h.journalSkipped) notes.push('A rollback journal (-journal) holding an unfinished change was next to it. Applying it needs a write, so VIPER read the database without it.');
        const hashes = h.copies.map((c) => `${c.part === 'main' ? baseName(mainE.path) : baseName(mainE.path) + (c.part === 'wal' ? '-wal' : '-journal')} SHA-256 ${c.sha256}`);
        const used = h.copies.filter((c) => c.part !== 'main' && !(c.part === 'journal' && h.journalSkipped)).map((c) => (c.part === 'wal' ? '-wal' : '-journal'));
        return { h, db: h.db, notes, hashes, used };
    }
    const copyText = (C) => `Copied${C.used.length ? ' with its ' + C.used.join(' and ') + ' file' : ''} to the scratch folder and read read-only there; the copy was deleted after reading (${C.hashes.join('; ')}).`;

    /** Pages of rows. */
    async function* pages(ctx, db, sql, total, cap) {
        const st = db.prepare(sql + ' LIMIT ? OFFSET ?');
        for (let off = 0; off < Math.min(total, cap); off += PAGE) {
            ctx.cancel && ctx.cancel();
            const rows = st.all(Math.min(PAGE, cap - off), off);
            if (!rows.length) break;
            yield rows;
            await yieldNow();
        }
    }
    const count = (db, t) => { try { return num(db.prepare(`SELECT count(*) FROM "${t}"`).pluck().get()); } catch (_) { return 0; } };
    const capText = (n, total, cap, one, many) => (total > cap ? `${plural(cap, one, many)} of ${total.toLocaleString('en-US')} (the most recent only)` : plural(n, one, many));
    function finish(ctx, log, parts, C, problems) {
        log.reason = `${parts.join(', ')}. ${copyText(C)}${C.notes.length ? ' ' + C.notes.join(' ') : ''}${problems.length ? ' Not read: ' + problems.join('; ') + '.' : ''}`;
        if (problems.length) ctx.sources.push(Object.assign({}, log, { status: 'error', reason: problems.join('; ') }));
    }

    // ── Chromium ────────────────────────────────────────────────────────
    async function chromiumHistory(ctx, P, histE, log) {
        const C = await openCopy(ctx, histE);
        const db = C.db;
        const parts = [], problems = [];
        const at = (t, id, col) => `${P.dbName} › ${t}${id != null ? ' id ' + id : ''}${col ? ' › ' + col : ''}`;
        const srcObj = { entry: histE, path: histE.path, hive: null };
        try {
            const vc = columns(db, 'visits'), uc = columns(db, 'urls');
            // visits
            if (vc.includes('visit_time') && uc.includes('url')) {
                const total = count(db, 'visits');
                let n = 0;
                const sql = `SELECT ${sel(vc, 'v')}, ${sel(uc, 'u')} FROM visits v LEFT JOIN urls u ON u.id = v.url ORDER BY v.visit_time DESC, v.id DESC`;
                try {
                    for await (const rows of pages(ctx, db, sql, total, CAP.visits)) {
                        for (const row of rows) {
                            const { v, u } = split(row);
                            const vid = num(v.id), uid = num(v.url);
                            const t = webkitTime(v.visit_time);
                            const url = txt(u.url), title = txt(u.title);
                            const dur = num(v.visit_duration);
                            const fields = clean([
                                F('URL', url || (u.id == null ? `No urls row for url id ${uid}` : null), at('urls', uid, 'url')),
                                F('Page title', title, at('urls', uid, 'title')),
                                TF('Visit time', t, at('visits', vid, 'visit_time')),
                                F('Transition', transitionText(v.transition), at('visits', vid, 'transition'), { note: 'The core type and qualifier names are Chromium\'s own (PageTransition). VIPER shows them with the stored number.' }),
                                dur ? F('Visit duration (as stored)', `${(dur / 1e6).toFixed(3)} s (stored as ${dur} microseconds)`, at('visits', vid, 'visit_duration')) : null,
                                num(v.from_visit) ? F('From visit id', num(v.from_visit), at('visits', vid, 'from_visit')) : null,
                                F('Visit count (this URL)', num(u.visit_count), at('urls', uid, 'visit_count')),
                                F('Typed count (this URL)', num(u.typed_count), at('urls', uid, 'typed_count')),
                                TF('Last visit (this URL)', webkitTime(u.last_visit_time), at('urls', uid, 'last_visit_time')),
                                num(u.hidden) ? F('Hidden (this URL)', `Yes (${num(u.hidden)})`, at('urls', uid, 'hidden')) : null,
                                ...who(P),
                            ]);
                            const time = timeOnly(t);
                            const rec = push(ctx, 'web_visit', srcObj, histE.path, 'visits id ' + vid, {
                                title: title || url || 'Visit ' + vid, cat: P.key,
                                cols: { url, title, time, browser: P.browser, profile: P.profile, user: P.user },
                                time, fields,
                                raw: [{ file: P.dbName + ' (read-only copy) · visits', path: histE.path, line: null, text: rowText('visits', v) },
                                    u.id != null ? { file: P.dbName + ' (read-only copy) · urls', path: histE.path, line: null, text: rowText('urls', u) } : null],
                                notes: C.notes.slice(),
                            });
                            rec.links = [{ label: `Open the ${P.dbName} database in File system`, entryId: histE.id }];
                            n++;
                        }
                    }
                    const orphan = num(db.prepare('SELECT count(*) FROM urls u WHERE NOT EXISTS (SELECT 1 FROM visits v WHERE v.url = u.id)').pluck().get());
                    parts.push(capText(n, total, CAP.visits, 'visit', 'visits') + (orphan ? ` (${plural(orphan, 'URL has', 'URLs have')} no visit row and ${orphan === 1 ? 'is' : 'are'} not listed)` : ''));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('visits: ' + ((x && x.message) || x)); }
            } else problems.push('visits: the visits / urls tables are not there');

            // downloads
            const dc = columns(db, 'downloads');
            if (dc.length) {
                const total = count(db, 'downloads');
                const chainQ = columns(db, 'downloads_url_chains').length ? db.prepare('SELECT chain_index, url FROM downloads_url_chains WHERE id = ? ORDER BY chain_index') : null;
                let n = 0;
                try {
                    for await (const rows of pages(ctx, db, `SELECT * FROM downloads ORDER BY ${dc.includes('start_time') ? 'start_time DESC, ' : ''}id DESC`, total, CAP.downloads)) {
                        for (const d of rows) {
                            const id = num(d.id);
                            const chain = chainQ ? chainQ.all(d.id).map((r) => txt(r.url)) : [];
                            const target = txt(d.target_path) || null, current = txt(d.current_path) || null;
                            const url = chain.length ? chain[chain.length - 1] : txt(d.url);
                            const saved = await savedFields(ctx, 'Saved file on the image', target || current);
                            const start = webkitTime(d.start_time);
                            const recv = num(d.received_bytes), tot = num(d.total_bytes);
                            const fields = clean([
                                F('Download URL' + (chain.length > 1 ? ' (last in the chain)' : ''), url, chain.length ? at('downloads_url_chains', id, 'url') : at('downloads', id, 'url')),
                                chain.length > 1 ? F('First URL in the chain', chain[0], at('downloads_url_chains', id, 'chain_index 0')) : null,
                                chain.length > 2 ? F('URL chain (as stored, in order)', chain.join(' → '), at('downloads_url_chains', id)) : null,
                                F('Saved to (target path)', target, at('downloads', id, 'target_path')),
                                current && current !== target ? F('Current path', current, at('downloads', id, 'current_path')) : null,
                                ...saved.fields,
                                TF('Start time', start, at('downloads', id, 'start_time')),
                                TF('End time', webkitTime(d.end_time), at('downloads', id, 'end_time')),
                                TF('Last opened', webkitTime(d.last_access_time), at('downloads', id, 'last_access_time')),
                                F('Received bytes', recv, at('downloads', id, 'received_bytes')),
                                F('Total bytes', tot, at('downloads', id, 'total_bytes')),
                                F('State', named(d.state, CR_STATE), at('downloads', id, 'state')),
                                num(d.interrupt_reason) ? F('Interrupt reason (as stored)', num(d.interrupt_reason), at('downloads', id, 'interrupt_reason')) : null,
                                d.danger_type != null ? F('Danger type (as stored)', num(d.danger_type), at('downloads', id, 'danger_type'), { note: DANGER_NOTE }) : null,
                                d.opened != null ? F('Opened', num(d.opened) ? `Yes (${num(d.opened)})` : 'No (0)', at('downloads', id, 'opened')) : null,
                                F('MIME type', txt(d.mime_type), at('downloads', id, 'mime_type')),
                                txt(d.original_mime_type) && txt(d.original_mime_type) !== txt(d.mime_type) ? F('Original MIME type', txt(d.original_mime_type), at('downloads', id, 'original_mime_type')) : null,
                                F('Referrer', txt(d.referrer), at('downloads', id, 'referrer')),
                                F('Site URL', txt(d.site_url), at('downloads', id, 'site_url')),
                                F('Tab URL', txt(d.tab_url), at('downloads', id, 'tab_url')),
                                F('Tab referrer URL', txt(d.tab_referrer_url), at('downloads', id, 'tab_referrer_url')),
                                F('GUID', txt(d.guid), at('downloads', id, 'guid')),
                                ...who(P),
                            ]);
                            const time = timeOnly(start);
                            const name = baseName(target || current || '') || url || 'Download ' + id;
                            const rec = push(ctx, 'web_download', srcObj, histE.path, 'downloads id ' + id, {
                                title: name, cat: P.key,
                                cols: { name, url, path: target || current, time, size: tot || recv, onImage: saved.state ? ({ present: 'Yes', deleted: 'Deleted entry', notfound: 'Not found' })[saved.state] || 'Not looked up' : null, browser: P.browser, user: P.user },
                                time, fields,
                                raw: [{ file: P.dbName + ' (read-only copy) · downloads', path: histE.path, line: null, text: rowText('downloads', d) },
                                    chain.length ? { file: P.dbName + ' (read-only copy) · downloads_url_chains', path: histE.path, line: null, text: chain.map((c, i) => `${i} = ${valText(c)}`).join('\n') } : null].concat(saved.raw),
                                notes: C.notes.slice(),
                            });
                            rec.links = saved.links.concat([{ label: `Open the ${P.dbName} database in File system`, entryId: histE.id }]);
                            n++;
                        }
                    }
                    parts.push(capText(n, total, CAP.downloads, 'download', 'downloads'));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('downloads: ' + ((x && x.message) || x)); }
            } else parts.push('no downloads table');

            // searches
            const kc = columns(db, 'keyword_search_terms');
            if (kc.length) {
                const total = count(db, 'keyword_search_terms');
                let n = 0;
                try {
                    const sql = `SELECT ${sel(kc, 'k')}, ${sel(uc, 'u')} FROM keyword_search_terms k LEFT JOIN urls u ON u.id = k.url_id ORDER BY u.last_visit_time DESC, k.url_id DESC`;
                    for await (const rows of pages(ctx, db, sql, total, CAP.searches)) {
                        for (const row of rows) {
                            const { k, u } = split(row);
                            const uid = num(k.url_id), kid = num(k.keyword_id);
                            const term = txt(k.term);
                            const t = webkitTime(u.last_visit_time);
                            const loc = `keyword_search_terms url_id ${uid} keyword_id ${kid}`;
                            const fields = clean([
                                F('Search term', term, `${P.dbName} › ${loc} › term`),
                                txt(k.normalized_term) && txt(k.normalized_term) !== term ? F('Normalized term (as stored)', txt(k.normalized_term), `${P.dbName} › ${loc} › normalized_term`) : null,
                                F('Search results URL', txt(u.url), at('urls', uid, 'url')),
                                TF('Search results page last visited', t, at('urls', uid, 'last_visit_time')),
                                F('Keyword id (as stored)', kid, `${P.dbName} › ${loc}`, { note: 'The search engine entry in the profile\'s Web Data database; VIPER does not read Web Data, so the engine is not named.' }),
                                ...who(P),
                            ]);
                            const time = timeOnly(t);
                            const rec = push(ctx, 'web_search', srcObj, histE.path, loc, {
                                title: term || '(empty term)', cat: P.key,
                                cols: { term, url: txt(u.url), time, browser: P.browser, profile: P.profile, user: P.user },
                                time, fields,
                                raw: [{ file: P.dbName + ' (read-only copy) · keyword_search_terms', path: histE.path, line: null, text: rowText('keyword_search_terms', k) },
                                    u.id != null ? { file: P.dbName + ' (read-only copy) · urls', path: histE.path, line: null, text: rowText('urls', u) } : null],
                                notes: [SEARCH_TIME_NOTE].concat(C.notes),
                            });
                            rec.links = [{ label: `Open the ${P.dbName} database in File system`, entryId: histE.id }];
                            n++;
                        }
                    }
                    parts.push(capText(n, total, CAP.searches, 'search', 'searches'));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('searches: ' + ((x && x.message) || x)); }
            } else parts.push('no keyword_search_terms table');
        } finally { C.h.close(); }
        finish(ctx, log, parts, C, problems);
    }

    const CR_ROOTS = { bookmark_bar: 'Bookmarks bar', other: 'Other bookmarks', synced: 'Mobile bookmarks' };
    async function chromiumBookmarks(ctx, P, e) {
        const log = { vol: ctx.vol, name: 'Bookmarks file', user: P.user, path: e.path, kinds: ['web_bookmark'], status: 'read', reason: null, entryId: e.id, dirty: false, deleted: !e.allocated };
        ctx.sources.push(log);
        let J;
        try { J = JSON.parse((await ctx.src.readAll(e, JSON_MAX)).toString('utf8').replace(/^\uFEFF/, '')); } catch (x) {
            if (x && x.code === 'CANCELLED') throw x;
            log.status = 'error'; log.reason = (x && x.message) || String(x); return;
        }
        const srcObj = { entry: e, path: e.path, hive: null };
        let n = 0, more = 0;
        const walk = async (node, folder) => {
            if (!node || typeof node !== 'object') return;
            if (node.type === 'url') {
                if (n >= CAP.bookmarks) { more++; return; }
                const id = txt(node.id);
                const at = (k) => `Bookmarks › id ${id} › ${k}`;
                const added = webkitTime(node.date_added);
                const { children, meta_info, ...flat } = node;   // eslint-disable-line no-unused-vars
                const fields = clean([
                    F('URL', txt(node.url), at('url')),
                    F('Name', txt(node.name), at('name')),
                    F('Folder', folder.join(' › '), 'Bookmarks › folder names'),
                    TF('Added', added, at('date_added')),
                    TF('Last used', webkitTime(node.date_last_used), at('date_last_used')),
                    F('GUID', txt(node.guid), at('guid')),
                    ...who(P),
                ]);
                const time = timeOnly(added);
                const rec = push(ctx, 'web_bookmark', srcObj, e.path, 'bookmark id ' + id + (node.guid ? ' ' + node.guid : ''), {
                    title: txt(node.name) || txt(node.url) || 'Bookmark ' + id, cat: P.key,
                    cols: { name: txt(node.name), url: txt(node.url), folder: folder.join(' › '), time, browser: P.browser, user: P.user },
                    time, fields,
                    raw: [{ file: 'Bookmarks (JSON)', path: e.path, line: null, text: JSON.stringify(flat, null, 1).slice(0, 4000) }],
                });
                rec.links = [{ label: 'Open the Bookmarks file in File system', entryId: e.id }];
                n++;
                if (n % 500 === 0) await yieldNow();
                return;
            }
            for (const c of Array.isArray(node.children) ? node.children : []) await walk(c, folder.concat(c && c.type === 'folder' ? [txt(c.name) || '(no name)'] : []));
        };
        const roots = (J && J.roots) || {};
        for (const k of Object.keys(roots)) {
            if (!roots[k] || typeof roots[k] !== 'object' || !Array.isArray(roots[k].children)) continue;
            await walk(roots[k], [CR_ROOTS[k] || txt(roots[k].name) || k]);
        }
        log.reason = plural(n, 'bookmark', 'bookmarks') + (more ? ` (the first ${CAP.bookmarks.toLocaleString('en-US')} only; ${more.toLocaleString('en-US')} more not listed)` : '');
    }

    // ── cookies and form data (values only through the logged reveal) ──
    const flag = (v) => (v == null ? null : num(v) ? `Yes (${num(v)})` : 'No (0)');
    /** One database copied to scratch, with its own source log. fn(C, parts, problems). */
    async function withDb(ctx, P, e, name, kinds, fn) {
        const log = { vol: ctx.vol, name, user: P.user, path: e.path, kinds, status: 'read', reason: null, entryId: e.id, dirty: false, deleted: !e.allocated, browser: P.browser };
        ctx.sources.push(log);
        try {
            const C = await openCopy(ctx, e);
            const parts = [], problems = [];
            try { await fn(C, parts, problems); } finally { C.h.close(); }
            finish(ctx, log, parts, C, problems);
        } catch (x) {
            if (x && x.code === 'CANCELLED') throw x;
            log.status = 'error'; log.reason = (x && x.message) || String(x);
        }
    }
    /** A hidden value field + the secret text kept apart. */
    function secretField(src, plain, enc) {
        if (plain) return { secret: plain, field: F('Value', HIDDEN, src, { secret: true, reveal: 'value', note: 'Stored unencrypted. The reveal shows it exactly as stored.' }) };
        if (enc && enc.length) {
            const pre = enc.subarray(0, 3).toString('latin1');
            return { secret: enc.toString('hex').toUpperCase(), field: F('Value', `Stored encrypted · hidden (${enc.length} bytes)`, src.replace(/value$/, 'encrypted_value'),
                { secret: true, reveal: 'value', note: (/^v\d\d$/.test(pre) ? `The stored bytes start with "${pre}". ` : '') + COOKIE_ENC_NOTE }) };
        }
        return { secret: null, field: F('Value', 'No value stored', src) };
    }
    function pushSecret(ctx, kind, srcObj, e, locator, r, secret) {
        const rec = push(ctx, kind, srcObj, e.path, locator, Object.assign(r, { hasSecret: !!secret }));
        if (secret) ctx.secrets[rec.rid] = secret;
        return rec;
    }

    async function chromiumCookies(ctx, P, e) {
        await withDb(ctx, P, e, 'Browser cookies', ['web_cookie'], async (C, parts, problems) => {
            const db = C.db;
            const cc = columns(db, 'cookies');
            if (!cc.includes('host_key') || !cc.includes('name')) { problems.push('cookies: the cookies table is not there'); return; }
            const at = (id, col) => `${P.dbName} › cookies rowid ${id}${col ? ' › ' + col : ''}`;
            const srcObj = { entry: e, path: e.path, hive: null };
            const total = count(db, 'cookies');
            let n = 0;
            try {
                const sql = `SELECT rowid AS "__rowid", * FROM cookies ORDER BY ${cc.includes('creation_utc') ? 'creation_utc DESC, ' : ''}rowid DESC`;
                for await (const rows of pages(ctx, db, sql, total, CAP.cookies)) {
                    for (const row of rows) {
                        const { __rowid, ...c } = row;
                        const id = num(__rowid);
                        const host = txt(c.host_key), name = txt(c.name);
                        const S = secretField(at(id, 'value'), txt(c.value) || '', Buffer.isBuffer(c.encrypted_value) ? c.encrypted_value : null);
                        const created = webkitTime(c.creation_utc), last = webkitTime(c.last_access_utc), exp = webkitTime(c.expires_utc);
                        const session = c.has_expires != null && num(c.has_expires) === 0;
                        const secCol = c.is_secure !== undefined ? 'is_secure' : 'secure', hoCol = c.is_httponly !== undefined ? 'is_httponly' : 'httponly';
                        const fields = clean([
                            F('Host', host, at(id, 'host_key')),
                            F('Name', name, at(id, 'name')),
                            S.field,
                            F('Path', txt(c.path), at(id, 'path')),
                            TF('Created', created, at(id, 'creation_utc')),
                            session ? F('Expires', 'No expiry stored (has_expires = 0): a session cookie', at(id, 'has_expires')) : TF('Expires', exp, at(id, 'expires_utc')),
                            TF('Last accessed', last, at(id, 'last_access_utc')),
                            c.last_update_utc !== undefined ? TF('Last updated', webkitTime(c.last_update_utc), at(id, 'last_update_utc')) : null,
                            F('Secure', flag(c[secCol]), at(id, secCol)),
                            F('HttpOnly', flag(c[hoCol]), at(id, hoCol)),
                            F('Persistent', flag(c.is_persistent), at(id, 'is_persistent')),
                            c.samesite != null ? F('SameSite (as stored)', num(c.samesite), at(id, 'samesite')) : null,
                            txt(c.top_frame_site_key) ? F('Top frame site key', txt(c.top_frame_site_key), at(id, 'top_frame_site_key')) : null,
                            ...who(P),
                        ]);
                        const time = timeOnly(created);
                        const rec = pushSecret(ctx, 'web_cookie', srcObj, e, 'cookies rowid ' + id, {
                            title: `${name || '(no name)'} · ${host || '(no host)'}`, cat: P.key,
                            cols: { host, name, path: txt(c.path), time, expires: session ? null : timeOnly(exp), last: timeOnly(last), browser: P.browser, profile: P.profile, user: P.user },
                            time, fields,
                            raw: [{ file: P.dbName + ' (read-only copy) · cookies', path: e.path, line: null, text: hiddenRowText('cookies', c, ['value', 'encrypted_value']) }],
                            notes: C.notes.slice(),
                        }, S.secret);
                        rec.links = [{ label: `Open the ${P.dbName} database in File system`, entryId: e.id }];
                        n++;
                    }
                }
                parts.push(capText(n, total, CAP.cookies, 'cookie', 'cookies'));
            } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('cookies: ' + ((x && x.message) || x)); }
        });
    }

    async function chromiumWebData(ctx, P, e) {
        await withDb(ctx, P, e, 'Browser form data', ['web_autofill'], async (C, parts, problems) => {
            const db = C.db;
            const ac = columns(db, 'autofill');
            if (!ac.includes('name') || !ac.includes('value')) { problems.push('form entries: the autofill table is not there'); return; }
            const at = (id, col) => `Web Data › autofill rowid ${id}${col ? ' › ' + col : ''}`;
            const srcObj = { entry: e, path: e.path, hive: null };
            const total = count(db, 'autofill');
            let n = 0;
            try {
                const sql = `SELECT rowid AS "__rowid", * FROM autofill ORDER BY ${ac.includes('date_last_used') ? 'date_last_used DESC, ' : ''}rowid DESC`;
                for await (const rows of pages(ctx, db, sql, total, CAP.autofill)) {
                    for (const row of rows) {
                        const { __rowid, ...a } = row;
                        const id = num(__rowid);
                        const name = txt(a.name);
                        const S = secretField(at(id, 'value'), txt(a.value) || '', null);
                        const first = unixSecTime(a.date_created), last = unixSecTime(a.date_last_used);
                        const fields = clean([
                            F('Field name', name, at(id, 'name'), { note: FORM_NOTE }),
                            S.field,
                            TF('First used', first, at(id, 'date_created')),
                            TF('Last used', last, at(id, 'date_last_used')),
                            F('Times used', num(a.count), at(id, 'count')),
                            ...who(P),
                        ]);
                        const time = timeOnly(last) || timeOnly(first);
                        const rec = pushSecret(ctx, 'web_autofill', srcObj, e, 'autofill rowid ' + id, {
                            title: name || '(no field name)', cat: P.key,
                            cols: { name, time: timeOnly(last), first: timeOnly(first), count: num(a.count), browser: P.browser, profile: P.profile, user: P.user },
                            time, fields,
                            raw: [{ file: 'Web Data (read-only copy) · autofill', path: e.path, line: null, text: hiddenRowText('autofill', a, ['value', 'value_lower']) }],
                            notes: C.notes.slice(),
                        }, S.secret);
                        rec.links = [{ label: 'Open the Web Data database in File system', entryId: e.id }];
                        n++;
                    }
                }
                parts.push(capText(n, total, CAP.autofill, 'form entry', 'form entries'));
            } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('form entries: ' + ((x && x.message) || x)); }
            parts.push('saved addresses, payment cards and search engine names in Web Data are not read');
        });
    }

    async function firefoxCookies(ctx, P, e) {
        await withDb(ctx, P, e, 'Browser cookies', ['web_cookie'], async (C, parts, problems) => {
            const db = C.db;
            const cc = columns(db, 'moz_cookies');
            if (!cc.includes('host') || !cc.includes('name')) { problems.push('cookies: the moz_cookies table is not there'); return; }
            const at = (id, col) => `cookies.sqlite › moz_cookies id ${id}${col ? ' › ' + col : ''}`;
            const srcObj = { entry: e, path: e.path, hive: null };
            const total = count(db, 'moz_cookies');
            let n = 0;
            try {
                const sql = `SELECT * FROM moz_cookies ORDER BY ${cc.includes('creationTime') ? 'creationTime DESC, ' : ''}id DESC`;
                for await (const rows of pages(ctx, db, sql, total, CAP.cookies)) {
                    for (const c of rows) {
                        const id = num(c.id);
                        const host = txt(c.host), name = txt(c.name);
                        const S = secretField(at(id, 'value'), txt(c.value) || '', null);
                        const created = prTime(c.creationTime), last = prTime(c.lastAccessed), exp = ffExpiryTime(c.expiry);
                        const fields = clean([
                            F('Host', host, at(id, 'host')),
                            F('Name', name, at(id, 'name')),
                            S.field,
                            F('Path', txt(c.path), at(id, 'path')),
                            TF('Created', created, at(id, 'creationTime')),
                            TF('Expires', exp, at(id, 'expiry')),
                            TF('Last accessed', last, at(id, 'lastAccessed')),
                            F('Secure', flag(c.isSecure), at(id, 'isSecure')),
                            F('HttpOnly', flag(c.isHttpOnly), at(id, 'isHttpOnly')),
                            c.sameSite != null ? F('SameSite (as stored)', num(c.sameSite), at(id, 'sameSite')) : null,
                            txt(c.originAttributes) ? F('Origin attributes (as stored)', txt(c.originAttributes), at(id, 'originAttributes'), { note: 'Firefox records the container, private-window or partition state here in its own format.' }) : null,
                            ...who(P),
                        ]);
                        const time = timeOnly(created);
                        const rec = pushSecret(ctx, 'web_cookie', srcObj, e, 'moz_cookies id ' + id, {
                            title: `${name || '(no name)'} · ${host || '(no host)'}`, cat: P.key,
                            cols: { host, name, path: txt(c.path), time, expires: timeOnly(exp), last: timeOnly(last), browser: P.browser, profile: P.profile, user: P.user },
                            time, fields,
                            raw: [{ file: 'cookies.sqlite (read-only copy) · moz_cookies', path: e.path, line: null, text: hiddenRowText('moz_cookies', c, ['value']) }],
                            notes: C.notes.slice(),
                        }, S.secret);
                        rec.links = [{ label: 'Open the cookies.sqlite database in File system', entryId: e.id }];
                        n++;
                    }
                }
                parts.push(capText(n, total, CAP.cookies, 'cookie', 'cookies'));
            } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('cookies: ' + ((x && x.message) || x)); }
        });
    }

    async function firefoxFormHistory(ctx, P, e) {
        await withDb(ctx, P, e, 'Browser form data', ['web_autofill'], async (C, parts, problems) => {
            const db = C.db;
            const fc = columns(db, 'moz_formhistory');
            if (!fc.includes('fieldname') || !fc.includes('value')) { problems.push('form entries: the moz_formhistory table is not there'); return; }
            const at = (id, col) => `formhistory.sqlite › moz_formhistory id ${id}${col ? ' › ' + col : ''}`;
            const srcObj = { entry: e, path: e.path, hive: null };
            const total = count(db, 'moz_formhistory');
            let n = 0;
            try {
                const sql = `SELECT * FROM moz_formhistory ORDER BY ${fc.includes('lastUsed') ? 'lastUsed DESC, ' : ''}id DESC`;
                for await (const rows of pages(ctx, db, sql, total, CAP.autofill)) {
                    for (const a of rows) {
                        const id = num(a.id);
                        const name = txt(a.fieldname);
                        const S = secretField(at(id, 'value'), txt(a.value) || '', null);
                        const first = prTime(a.firstUsed), last = prTime(a.lastUsed);
                        const fields = clean([
                            F('Field name', name, at(id, 'fieldname'), { note: name === 'searchbar-history' ? 'Firefox keeps text typed into its search bar under this field name.' : FORM_NOTE }),
                            S.field,
                            TF('First used', first, at(id, 'firstUsed')),
                            TF('Last used', last, at(id, 'lastUsed')),
                            F('Times used', num(a.timesUsed), at(id, 'timesUsed')),
                            F('GUID', txt(a.guid), at(id, 'guid')),
                            ...who(P),
                        ]);
                        const time = timeOnly(last) || timeOnly(first);
                        const rec = pushSecret(ctx, 'web_autofill', srcObj, e, 'moz_formhistory id ' + id, {
                            title: name || '(no field name)', cat: P.key,
                            cols: { name, time: timeOnly(last), first: timeOnly(first), count: num(a.timesUsed), browser: P.browser, profile: P.profile, user: P.user },
                            time, fields,
                            raw: [{ file: 'formhistory.sqlite (read-only copy) · moz_formhistory', path: e.path, line: null, text: hiddenRowText('moz_formhistory', a, ['value']) }],
                            notes: C.notes.slice(),
                        }, S.secret);
                        rec.links = [{ label: 'Open the formhistory.sqlite database in File system', entryId: e.id }];
                        n++;
                    }
                }
                parts.push(capText(n, total, CAP.autofill, 'form entry', 'form entries'));
            } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('form entries: ' + ((x && x.message) || x)); }
        });
    }

    async function readChromium(ctx, home, B) {
        const base = ctx.src.find(ctx.vol, home.rel + B.rel);
        if (!base || !base.isDir) return 0;
        const cands = [base].concat(ctx.src.children(base).filter((d) => d.isDir).slice(0, PROFILE_DIRS_MAX));
        let found = 0;
        for (const dir of cands) {
            const hist = ctx.src.find(ctx.vol, dir.path + '\\History');
            const bm = ctx.src.find(ctx.vol, dir.path + '\\Bookmarks');
            const histOk = hist && !hist.isDir, bmOk = bm && !bm.isDir;
            const cookies = ['Network\\Cookies', 'Cookies'].map((rel) => ({ rel, e: ctx.src.find(ctx.vol, dir.path + '\\' + rel) })).filter((x) => x.e && !x.e.isDir);
            const wd = ctx.src.find(ctx.vol, dir.path + '\\Web Data');
            const wdOk = wd && !wd.isDir;
            if (!histOk && !bmOk && !cookies.length && !wdOk) continue;
            found++;
            const P = { key: B.key, browser: B.name, profile: dir === base ? baseName(base.path) : dir.name, user: home.user, sid: home.sid, home: home.rel, where: B.name + ' (profile folder ' + baseName(base.path) + ')', dir: dir.path, dbName: 'History' };
            if (histOk) {
                const log = { vol: ctx.vol, name: 'Browser history', user: home.user, path: hist.path, kinds: KINDS.slice(0, 3), status: 'read', reason: null, entryId: hist.id, dirty: false, deleted: !hist.allocated, browser: B.name };
                ctx.sources.push(log);
                try { await chromiumHistory(ctx, P, hist, log); } catch (x) {
                    if (x && x.code === 'CANCELLED') throw x;
                    log.status = 'error'; log.reason = (x && x.message) || String(x);
                }
            } else {
                ctx.sources.push({ vol: ctx.vol, name: 'Browser history', user: home.user, path: dir.path + '\\History', kinds: KINDS.slice(0, 3), status: 'not_found', reason: bmOk ? `${B.name} profile "${P.profile}" has a Bookmarks file but no History database.` : `${B.name} profile "${P.profile}" has no History database.`, entryId: dir.id, dirty: false, deleted: false, browser: B.name });
            }
            if (bmOk) await chromiumBookmarks(ctx, P, bm);
            for (const ck of cookies) await chromiumCookies(ctx, Object.assign({}, P, { dbName: ck.rel }), ck.e);
            if (wdOk) await chromiumWebData(ctx, Object.assign({}, P, { dbName: 'Web Data' }), wd);
            await yieldNow();
        }
        return found;
    }

    // ── Firefox ─────────────────────────────────────────────────────────
    const FF_ROOTS = { 'menu________': 'Bookmarks menu', 'toolbar_____': 'Bookmarks toolbar', 'unfiled_____': 'Other bookmarks', 'mobile______': 'Mobile bookmarks' };

    async function firefoxPlaces(ctx, P, e, log) {
        const C = await openCopy(ctx, e);
        const db = C.db;
        const parts = [], problems = [];
        const at = (t, id, col) => `places.sqlite › ${t}${id != null ? ' id ' + id : ''}${col ? ' › ' + col : ''}`;
        const srcObj = { entry: e, path: e.path, hive: null };
        try {
            const vc = columns(db, 'moz_historyvisits'), pc = columns(db, 'moz_places');
            if (vc.includes('visit_date') && pc.includes('url')) {
                const total = count(db, 'moz_historyvisits');
                let n = 0;
                try {
                    const sql = `SELECT ${sel(vc, 'v')}, ${sel(pc, 'p')} FROM moz_historyvisits v LEFT JOIN moz_places p ON p.id = v.place_id ORDER BY v.visit_date DESC, v.id DESC`;
                    for await (const rows of pages(ctx, db, sql, total, CAP.visits)) {
                        for (const row of rows) {
                            const { v, p } = split(row);
                            const vid = num(v.id), pid = num(v.place_id);
                            const t = prTime(v.visit_date);
                            const url = txt(p.url), title = txt(p.title);
                            const fields = clean([
                                F('URL', url || (p.id == null ? `No moz_places row for place id ${pid}` : null), at('moz_places', pid, 'url')),
                                F('Page title', title, at('moz_places', pid, 'title')),
                                TF('Visit time', t, at('moz_historyvisits', vid, 'visit_date')),
                                F('Visit type', named(v.visit_type, FF_VISIT), at('moz_historyvisits', vid, 'visit_type'), { note: 'The visit type names are Firefox\'s own. VIPER shows them with the stored number.' }),
                                num(v.from_visit) ? F('From visit id', num(v.from_visit), at('moz_historyvisits', vid, 'from_visit')) : null,
                                F('Visit count (this URL)', num(p.visit_count), at('moz_places', pid, 'visit_count')),
                                p.typed != null ? F('Typed (this URL)', num(p.typed) ? `Yes (${num(p.typed)})` : 'No (0)', at('moz_places', pid, 'typed')) : null,
                                TF('Last visit (this URL)', prTime(p.last_visit_date), at('moz_places', pid, 'last_visit_date')),
                                num(p.hidden) ? F('Hidden (this URL)', `Yes (${num(p.hidden)})`, at('moz_places', pid, 'hidden')) : null,
                                ...who(P),
                            ]);
                            const time = timeOnly(t);
                            const rec = push(ctx, 'web_visit', srcObj, e.path, 'moz_historyvisits id ' + vid, {
                                title: title || url || 'Visit ' + vid, cat: P.key,
                                cols: { url, title, time, browser: P.browser, profile: P.profile, user: P.user },
                                time, fields,
                                raw: [{ file: 'places.sqlite (read-only copy) · moz_historyvisits', path: e.path, line: null, text: rowText('moz_historyvisits', v) },
                                    p.id != null ? { file: 'places.sqlite (read-only copy) · moz_places', path: e.path, line: null, text: rowText('moz_places', p) } : null],
                                notes: C.notes.slice(),
                            });
                            rec.links = [{ label: 'Open the places.sqlite database in File system', entryId: e.id }];
                            n++;
                        }
                    }
                    parts.push(capText(n, total, CAP.visits, 'visit', 'visits'));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('visits: ' + ((x && x.message) || x)); }
            } else problems.push('visits: the moz_historyvisits / moz_places tables are not there');

            // downloads (annotations on the download URL's place)
            if (columns(db, 'moz_annos').length && columns(db, 'moz_anno_attributes').length) {
                let n = 0;
                try {
                    const rows = db.prepare(`SELECT a.id AS aid, a.place_id, n.name, a.content, a.dateAdded, a.lastModified FROM moz_annos a JOIN moz_anno_attributes n ON n.id = a.anno_attribute_id
                        WHERE n.name IN ('downloads/destinationFileURI', 'downloads/destinationFileName', 'downloads/metaData') ORDER BY a.place_id`).all();
                    const by = new Map();
                    for (const r of rows) { const k = num(r.place_id); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
                    const placeQ = pc.length ? db.prepare(`SELECT ${sel(pc, 'p')} FROM moz_places p WHERE p.id = ?`) : null;
                    const list = [...by.entries()].map(([pid, as]) => ({ pid, as, dest: as.find((a) => a.name === 'downloads/destinationFileURI') }))
                        .sort((a, b) => (num(b.dest && b.dest.dateAdded) || 0) - (num(a.dest && a.dest.dateAdded) || 0));
                    for (const D of list.slice(0, CAP.downloads)) {
                        ctx.cancel && ctx.cancel();
                        const p = placeQ ? (split(placeQ.get(D.pid) || {}).p || {}) : {};
                        const meta = D.as.find((a) => a.name === 'downloads/metaData');
                        const fname = D.as.find((a) => a.name === 'downloads/destinationFileName');
                        let M = null, merr = null;
                        if (meta) { try { M = JSON.parse(txt(meta.content) || ''); } catch (x) { merr = (x && x.message) || String(x); } }
                        const uri = D.dest ? txt(D.dest.content) : null;
                        const target = fileUriToPath(uri);
                        const saved = await savedFields(ctx, 'Saved file on the image', target);
                        const start = D.dest ? prTime(D.dest.dateAdded) : null;
                        const url = txt(p.url);
                        const aAt = (a) => `places.sqlite › moz_annos id ${num(a.aid)} (${a.name})`;
                        const fields = clean([
                            F('Download URL', url, at('moz_places', D.pid, 'url')),
                            F('Saved to', target, D.dest ? aAt(D.dest) : null),
                            uri && uri !== target ? F('Saved to (file URI as stored)', uri, aAt(D.dest)) : null,
                            fname ? F('File name (as stored)', txt(fname.content), aAt(fname)) : null,
                            ...saved.fields,
                            TF('Start time (annotation added)', start, D.dest ? aAt(D.dest) + ' › dateAdded' : null),
                            M && M.endTime != null ? TF('End time', unixMsTime(M.endTime), aAt(meta) + ' › endTime') : null,
                            M && M.fileSize != null ? F('File size (bytes)', num(M.fileSize), aAt(meta) + ' › fileSize') : null,
                            M && M.state != null ? F('State', named(M.state, FF_STATE), aAt(meta) + ' › state', { note: 'The state names are Firefox\'s own; a number without a name is shown as stored.' }) : null,
                            M && M.deleted != null ? F('Deleted (as stored in the metadata)', String(M.deleted), aAt(meta) + ' › deleted') : null,
                            merr ? F('Download metadata', 'Could not be read as JSON: ' + merr, aAt(meta)) : null,
                            F('Page title', txt(p.title), at('moz_places', D.pid, 'title')),
                            ...who(P),
                        ]);
                        const time = timeOnly(start);
                        const name = baseName(target || '') || (fname && txt(fname.content)) || url || 'Download';
                        const rec = push(ctx, 'web_download', srcObj, e.path, 'moz_annos downloads place_id ' + D.pid, {
                            title: name, cat: P.key,
                            cols: { name, url, path: target, time, size: M && M.fileSize != null ? num(M.fileSize) : null, onImage: saved.state ? ({ present: 'Yes', deleted: 'Deleted entry', notfound: 'Not found' })[saved.state] || 'Not looked up' : null, browser: P.browser, user: P.user },
                            time, fields,
                            raw: [{ file: 'places.sqlite (read-only copy) · moz_annos', path: e.path, line: null, text: D.as.map((a) => rowText('moz_annos', a)).join('\n\n') },
                                p.id != null ? { file: 'places.sqlite (read-only copy) · moz_places', path: e.path, line: null, text: rowText('moz_places', p) } : null].concat(saved.raw),
                            notes: ['Firefox keeps a download as annotations on the place (URL) it came from; the start time is when the destination annotation was added.'].concat(C.notes),
                        });
                        rec.links = saved.links.concat([{ label: 'Open the places.sqlite database in File system', entryId: e.id }]);
                        n++;
                        if (n % 200 === 0) await yieldNow();
                    }
                    parts.push(list.length > CAP.downloads ? `${plural(CAP.downloads, 'download', 'downloads')} of ${list.length.toLocaleString('en-US')} (the most recent only)` : plural(n, 'download', 'downloads'));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('downloads: ' + ((x && x.message) || x)); }
            } else parts.push('no download annotations (moz_annos)');

            // bookmarks
            const bc = columns(db, 'moz_bookmarks');
            if (bc.length) {
                let n = 0, more = 0;
                try {
                    const all = db.prepare(`SELECT ${sel(bc, 'b')}, p.url AS "x__url" FROM moz_bookmarks b LEFT JOIN moz_places p ON p.id = b.fk ORDER BY b.id`).all().map(split);
                    const byId = new Map(all.map((r) => [num(r.b.id), r.b]));
                    const pathOf = (b) => {
                        const names = [];
                        let cur = byId.get(num(b.parent)), guard = 0;
                        while (cur && guard++ < 100) {
                            const g = txt(cur.guid);
                            if (g === 'tags________') return null;    // a tag, not a bookmark
                            if (g === 'root________') break;
                            names.unshift(FF_ROOTS[g] || txt(cur.title) || '(no name)');
                            cur = byId.get(num(cur.parent));
                        }
                        return names;
                    };
                    for (const { b, x } of all) {
                        if (num(b.type) !== 1) continue;
                        const folder = pathOf(b);
                        if (!folder) continue;
                        if (n >= CAP.bookmarks) { more++; continue; }
                        const id = num(b.id);
                        const added = prTime(b.dateAdded);
                        const fields = clean([
                            F('URL', txt(x.url), at('moz_places', num(b.fk), 'url')),
                            F('Name', txt(b.title), at('moz_bookmarks', id, 'title')),
                            F('Folder', folder.join(' › '), 'places.sqlite › moz_bookmarks › parent folders'),
                            TF('Added', added, at('moz_bookmarks', id, 'dateAdded')),
                            TF('Last modified', prTime(b.lastModified), at('moz_bookmarks', id, 'lastModified')),
                            F('GUID', txt(b.guid), at('moz_bookmarks', id, 'guid')),
                            ...who(P),
                        ]);
                        const time = timeOnly(added);
                        const rec = push(ctx, 'web_bookmark', srcObj, e.path, 'moz_bookmarks id ' + id, {
                            title: txt(b.title) || txt(x.url) || 'Bookmark ' + id, cat: P.key,
                            cols: { name: txt(b.title), url: txt(x.url), folder: folder.join(' › '), time, browser: P.browser, user: P.user },
                            time, fields,
                            raw: [{ file: 'places.sqlite (read-only copy) · moz_bookmarks', path: e.path, line: null, text: rowText('moz_bookmarks', b) }],
                            notes: C.notes.slice(),
                        });
                        rec.links = [{ label: 'Open the places.sqlite database in File system', entryId: e.id }];
                        n++;
                        if (n % 500 === 0) await yieldNow();
                    }
                    parts.push(plural(n, 'bookmark', 'bookmarks') + (more ? ` (the first ${CAP.bookmarks.toLocaleString('en-US')} only; ${more.toLocaleString('en-US')} more not listed)` : ''));
                } catch (x) { if (x && x.code === 'CANCELLED') throw x; problems.push('bookmarks: ' + ((x && x.message) || x)); }
            }
            parts.push('searches are not kept in places.sqlite (search bar text is in formhistory.sqlite, listed under Form data)');
        } finally { C.h.close(); }
        finish(ctx, log, parts, C, problems);
    }

    async function readFirefox(ctx, home) {
        const base = ctx.src.find(ctx.vol, home.rel + FIREFOX.rel);
        if (!base || !base.isDir) return 0;
        let found = 0;
        for (const dir of ctx.src.children(base).filter((d) => d.isDir).slice(0, PROFILE_DIRS_MAX)) {
            const file = (n) => { const x = ctx.src.find(ctx.vol, dir.path + '\\' + n); return x && !x.isDir ? x : null; };
            const e = file('places.sqlite'), ck = file('cookies.sqlite'), fh = file('formhistory.sqlite');
            if (!e && !ck && !fh) continue;
            found++;
            const P = { key: 'firefox', browser: 'Firefox', profile: dir.name, user: home.user, sid: home.sid, home: home.rel, where: 'Firefox (Profiles folder)', dir: dir.path, dbName: 'places.sqlite' };
            if (e) {
                const log = { vol: ctx.vol, name: 'Browser history', user: home.user, path: e.path, kinds: ['web_visit', 'web_download', 'web_bookmark'], status: 'read', reason: null, entryId: e.id, dirty: false, deleted: !e.allocated, browser: 'Firefox' };
                ctx.sources.push(log);
                try { await firefoxPlaces(ctx, P, e, log); } catch (x) {
                    if (x && x.code === 'CANCELLED') throw x;
                    log.status = 'error'; log.reason = (x && x.message) || String(x);
                }
            }
            if (ck) await firefoxCookies(ctx, Object.assign({}, P, { dbName: 'cookies.sqlite' }), ck);
            if (fh) await firefoxFormHistory(ctx, Object.assign({}, P, { dbName: 'formhistory.sqlite' }), fh);
            await yieldNow();
        }
        return found;
    }

    async function readBrowsers(ctx) {
        for (const home of ctx.userHomes || []) {
            ctx.cancel && ctx.cancel();
            let found = 0;
            for (const B of CHROMIUM) found += await readChromium(ctx, home, B);
            found += await readFirefox(ctx, home);
            if (!found) {
                ctx.sources.push({ vol: ctx.vol, name: 'Browser history', user: home.user, path: home.rel + '\\AppData', kinds: KINDS.slice(), status: 'not_found',
                    reason: `No ${LOOKED} was found under ${home.rel}\\AppData.`, entryId: null, dirty: false, deleted: false });
            }
        }
    }
    readBrowsers.label = 'Browsers';

    return { readBrowsers, lookupSaved };
}

module.exports = { create, KINDS, CHROMIUM, FIREFOX, LOOKED, webkitTime, prTime, unixMsTime, unixSecTime, ffExpiryTime, transitionText, fileUriToPath, hiddenRowText };
