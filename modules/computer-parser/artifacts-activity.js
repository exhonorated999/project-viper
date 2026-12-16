/**
 * Computer Parser — Tier 1 Windows activity artifacts (Phase 4B, part 1): Recycle Bin ($I / $R),
 * UserAssist and RecentDocs. Used by artifacts.js (readArtifacts), which hands in its helpers:
 *
 *   const ACT = require('./artifacts-activity').create({ push, F, FT, utcTime, rawKey, yieldNow });
 *   await ACT.readUserAssist(ctx); await ACT.readRecentDocs(ctx); await ACT.readRecycleBin(ctx, { windowsVolume })
 *
 * Record kinds: recycled_file, program_run (cat 'userassist'), recent_file (cat 'recentdocs').
 * Values are reported as stored, with the offset or key they came from. Times keep their basis:
 * $I deleted time, UserAssist last run and key last-written times are FILETIME (UTC).
 * Nothing here decides what a value means.
 */
'use strict';

const { filetime } = require('./regf');

const I_MAX = 64 * 1024;
const UA_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\UserAssist';
const RD_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\RecentDocs';
const UA_GUIDS = {
    '{cebff5cd-ace2-4f4f-9178-9926f41749ea}': 'Executable files',
    '{f4e57c4b-2036-45f0-a9ab-443bcfe33d9f}': 'Shortcut files',
    '{75048700-ef1f-11d0-9888-006097deacf9}': 'Programs (Windows XP / Vista layout)',
    '{5e6ab780-7743-11cf-a12b-00aa004ae837}': 'Internet Explorer toolbar (Windows XP / Vista layout)',
};
/** Known folder ids that commonly start UserAssist names (FOLDERID_* names from Windows). */
const KNOWN_FOLDERS = {
    '{1ac14e77-02e7-4e5d-b744-2eb1ae5198b7}': 'System32 (FOLDERID_System)',
    '{6d809377-6af0-444b-8957-a3773f02200e}': 'Program Files (FOLDERID_ProgramFilesX64)',
    '{7c5a40ef-a0fb-4bfc-874a-c0f2e0b9fa8e}': 'Program Files (x86) (FOLDERID_ProgramFilesX86)',
    '{f38bf404-1d43-42f2-9305-67de0b28fc23}': 'Windows (FOLDERID_Windows)',
    '{d65231b0-b2f1-4857-a4ce-a8e7c6ea7d27}': 'SysWOW64 (FOLDERID_SystemX86)',
    '{0139d44e-6afe-49f2-8690-3dafcae6ffb8}': 'Start Menu Programs, all users (FOLDERID_CommonPrograms)',
    '{a77f5d77-2e2b-44c3-a6a2-aba601054a51}': 'Start Menu Programs, this user (FOLDERID_Programs)',
    '{9e3995ab-1f9c-4f13-b827-48b24b6c7174}': 'User Pinned (FOLDERID_UserPinned)',
    '{b4bfcc3a-db2c-424c-b029-7fe99a87c641}': 'Desktop (FOLDERID_Desktop)',
    '{fdd39ad0-238f-46af-adb4-6c85480369c7}': 'Documents (FOLDERID_Documents)',
    '{374de290-123f-4565-9164-39c4925e467b}': 'Downloads (FOLDERID_Downloads)',
};

// ─── pure parsers ───────────────────────────────────────────────────────

/** ROT13 (letters only), as Windows encodes UserAssist value names. */
function rot13(s) {
    return String(s == null ? '' : s).replace(/[a-z]/gi, (c) => {
        const b = c <= 'Z' ? 65 : 97;
        return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b);
    });
}

function utf16z(buf, off, end) {
    const e = Math.min(end == null ? buf.length : end, buf.length);
    let i = off;
    for (; i + 1 < e; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) break;
    return { text: buf.toString('utf16le', off, i - ((i - off) % 2)), end: i + 2 };
}
const printable = (s) => !!s && !/[\u0000-\u001f\ufffd\ud800-\udfff]/.test(s);

/**
 * A Recycle Bin $I record. → { version, size, deleted: {raw, ms, iso}, path, pathOffset, pathChars } ;
 * throws with .code BAD_I when it is not one.
 *   v1 (Vista – 8.1): 0 version=1 · 8 size · 16 FILETIME · 24 path (520 bytes, UTF-16)
 *   v2 (10 and later): 0 version=2 · 8 size · 16 FILETIME · 24 path length (chars incl. end) · 28 path
 */
function parseRecycleI(buf) {
    const bad = (m) => Object.assign(new Error(m), { code: 'BAD_I' });
    if (!Buffer.isBuffer(buf) || buf.length < 24) throw bad('Too short to be a $I record (' + (buf ? buf.length : 0) + ' bytes).');
    const version = Number(buf.readBigUInt64LE(0));
    const size = buf.readBigUInt64LE(8);
    const deleted = filetime(buf, 16);
    let path, pathOffset, pathChars = null;
    if (version === 1) {
        if (buf.length < 26) throw bad('The $I record ends before the path.');
        pathOffset = 24;
        path = utf16z(buf, 24, 24 + 520).text;
    } else if (version === 2) {
        if (buf.length < 30) throw bad('The $I record ends before the path.');
        pathChars = buf.readUInt32LE(24);
        pathOffset = 28;
        if (!pathChars || 28 + pathChars * 2 > buf.length + 2) throw bad(`The path length in the $I record (${pathChars} characters) does not fit the file.`);
        path = utf16z(buf, 28, 28 + pathChars * 2).text;
    } else throw bad(`Not a $I record VIPER knows (version value ${version}).`);
    return { version, size: size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size) : size.toString(), deleted, path, pathOffset, pathChars };
}

/**
 * UserAssist value data. → { format, runCount, focusCount, focusMs, lastRun: {raw, ms, iso} | null, session }
 *   Windows 7 and later (72 bytes): 4 run count · 8 focus count · 12 focus time (ms) · 60 last run FILETIME
 *   Windows XP / Vista (16 bytes):  0 session · 4 run count · 8 last run FILETIME
 */
function parseUserAssistData(buf) {
    if (!Buffer.isBuffer(buf)) return { format: 'unknown', bytes: 0 };
    if (buf.length >= 68) {
        return { format: 'win7', bytes: buf.length, session: buf.readUInt32LE(0), runCount: buf.readUInt32LE(4), focusCount: buf.readUInt32LE(8), focusMs: buf.readUInt32LE(12), lastRun: filetime(buf, 60), offsets: { runCount: 4, focusCount: 8, focusMs: 12, lastRun: 60 } };
    }
    if (buf.length === 16) {
        return { format: 'xp', bytes: 16, session: buf.readUInt32LE(0), runCount: buf.readUInt32LE(4), focusCount: null, focusMs: null, lastRun: filetime(buf, 8), offsets: { runCount: 4, lastRun: 8 } };
    }
    return { format: 'unknown', bytes: buf.length };
}

/** MRUListEx: uint32 positions, ended by 0xFFFFFFFF. → [valueNumber, ...] */
function parseMruListEx(buf) {
    const out = [];
    if (!Buffer.isBuffer(buf)) return out;
    for (let o = 0; o + 4 <= buf.length; o += 4) {
        const v = buf.readUInt32LE(o);
        if (v === 0xFFFFFFFF) break;
        out.push(v);
    }
    return out;
}

/** Long-name offset inside a 0xBEEF0004 extension block, by its version. */
function beef0004NameOffset(version) {
    if (version >= 9) return 46;
    if (version === 8) return 42;
    if (version === 7) return 38;
    if (version >= 3) return 20;
    return null;
}

/**
 * A file-entry shell item (class 0x30–0x3F). → { type, size, attributes, shortName, longName, extVersion } | null
 */
function parseFileShellItem(item) {
    if (!Buffer.isBuffer(item) || item.length < 16) return null;
    const type = item[2];
    if ((type & 0x70) !== 0x30) return null;
    const unicode = !!(type & 0x04);
    const size = item.readUInt32LE(4);
    const attributes = item.readUInt16LE(12);
    let p = 14, shortName;
    if (unicode) { const s = utf16z(item, p); shortName = s.text; p = s.end; }
    else {
        let e = p;
        while (e < item.length && item[e] !== 0) e++;
        shortName = item.toString('latin1', p, e);
        p = e + 1;
    }
    if (p % 2) p++;
    let longName = null, extVersion = null;
    if (p + 8 <= item.length) {
        const extSize = item.readUInt16LE(p);
        const ver = item.readUInt16LE(p + 2);
        const sig = item.readUInt32LE(p + 4);
        if (sig === 0xBEEF0004 && extSize >= 8 && p + extSize <= item.length) {
            extVersion = ver;
            const off = beef0004NameOffset(ver);
            if (off != null && off < extSize) {
                const s = utf16z(item, p + off, p + extSize).text;
                if (printable(s)) longName = s;
            }
        }
    }
    return { type, size, attributes, shortName: printable(shortName) ? shortName : null, longName, extVersion };
}

/**
 * One RecentDocs value: a UTF-16 name, then a shell item list (usually one file item for the shortcut
 * Windows made in Recent). → { name, shortcut, shortcutShort, extVersion, nameEnd }
 */
function parseRecentDocsValue(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 2) return { name: null, shortcut: null, shortcutShort: null };
    const n = utf16z(buf, 0);
    const out = { name: n.text || null, shortcut: null, shortcutShort: null, extVersion: null, nameEnd: n.end };
    let p = n.end;
    if (p + 2 <= buf.length) {
        const isz = buf.readUInt16LE(p);
        if (isz >= 16 && p + isz <= buf.length) {
            const it = parseFileShellItem(buf.subarray(p, p + isz));
            if (it) { out.shortcut = it.longName; out.shortcutShort = it.shortName; out.extVersion = it.extVersion; }
        }
    }
    return out;
}

/** Hex + text dump for the raw box (read-only). */
function hexDump(buf, max) {
    const b = buf.subarray(0, Math.min(buf.length, max || 1024));
    const lines = [];
    for (let o = 0; o < b.length; o += 16) {
        const row = b.subarray(o, o + 16);
        const hex = [...row].map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(' ');
        const txt = [...row].map((x) => (x >= 0x20 && x < 0x7F ? String.fromCharCode(x) : '.')).join('');
        lines.push(o.toString(16).toUpperCase().padStart(8, '0') + '  ' + hex.padEnd(47) + '  ' + txt);
    }
    if (buf.length > b.length) lines.push(`… (${buf.length} bytes in all)`);
    return lines.join('\n');
}

/** A known-folder id at the start of a UserAssist name → { guid, folder } | null */
function knownFolderOf(name) {
    const m = /^(\{[0-9a-f-]{36}\})/i.exec(String(name || ''));
    if (!m) return null;
    return { guid: m[1], folder: KNOWN_FOLDERS[m[1].toLowerCase()] || null };
}
function fmtDuration(ms) {
    const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}m ${s % 60}s`;
}

// ─── readers (bound to artifacts.js helpers) ────────────────────────────

function create(H) {
    const { push, F, FT, utcTime, fsTime, rawKey, yieldNow } = H;
    const ftTime = (t) => (t && t.ms != null ? utcTime(t, 'UTC (FILETIME)') : null);
    const zeroNote = (t) => (t && t.raw && /^0x0+$/.test(t.raw) ? 'Not recorded (0)' : t && t.raw && t.ms == null ? 'Raw value ' + t.raw + ' is not a time VIPER can read' : null);

    /** For users whose NTUSER.DAT was not read, say so for this source too. */
    function userGaps(ctx, name, keyPath, kinds) {
        for (const s of ctx.sources.slice()) {
            if (s.vol !== ctx.vol || s.name !== 'NTUSER.DAT' || s.status === 'read') continue;
            ctx.sources.push({ vol: ctx.vol, name, user: s.user || (s.path || '').split('\\').filter(Boolean).slice(-2, -1)[0] || null,
                path: s.path + ' · ' + keyPath, kinds, status: s.status, reason: 'NTUSER.DAT ' + (s.status === 'error' ? 'could not be read: ' : '') + (s.reason || ''),
                entryId: s.entryId, dirty: false, deleted: !!s.deleted });
        }
    }
    function userLog(ctx, nt, name, keyPath, kinds, found, reason) {
        const log = { vol: ctx.vol, name, user: nt.user, path: nt.path + ' · ' + keyPath, kinds, status: found ? 'read' : 'not_found',
            reason: reason || (found ? null : 'Key not found in ' + nt.path + ': ' + keyPath), entryId: nt.entry.id, dirty: !!nt.hive.header.dirty, deleted: !nt.entry.allocated };
        ctx.sources.push(log);
        return log;
    }

    // ── UserAssist ──────────────────────────────────────────────────────
    async function readUserAssist(ctx) {
        userGaps(ctx, 'UserAssist', UA_PATH, ['program_run']);
        for (const nt of ctx.ntuser || []) {
            const ua = nt.hive.key(UA_PATH);
            let n = 0;
            const log = userLog(ctx, nt, 'UserAssist', UA_PATH, ['program_run'], !!ua);
            if (!ua) continue;
            for (const g of ua.subkeys()) {
                const cnt = g.subkey('Count');
                if (!cnt) continue;
                const what = UA_GUIDS[g.name.toLowerCase()] || null;
                const keyPath = UA_PATH + '\\' + g.name + '\\Count';
                for (const v of cnt.values()) {
                    const stored = v.name || '';
                    const decoded = rot13(stored);
                    if (/^UEME_CTL/i.test(decoded)) continue;   // session / control values, not programs
                    const d = parseUserAssistData(v.data);
                    const src = 'NTUSER.DAT\\' + keyPath + '\\' + stored;
                    const kf = knownFolderOf(decoded);
                    const last = d.lastRun ? ftTime(d.lastRun) : null;
                    const fields = [
                        F('Program (decoded)', decoded, src + ' (value name, ROT13-decoded)'),
                        F('Name as stored (ROT13)', stored, src + ' (value name)'),
                        kf ? F('Known folder id', kf.guid + (kf.folder ? ' = ' + kf.folder : ' (not one VIPER lists)'), src + ' (start of the decoded name)') : null,
                        F('Run count (as stored)', d.runCount, d.runCount != null ? src + ' offset ' + d.offsets.runCount : null,
                            d.format === 'xp' ? { note: 'Older (16-byte) layout. Windows XP-era counts are documented as starting at 5; shown as stored, not adjusted.' } : null),
                        F('Focus count (as stored)', d.focusCount, d.focusCount != null ? src + ' offset 8' : null),
                        F('Focus time (as stored)', d.focusMs != null ? `${fmtDuration(d.focusMs)} (${d.focusMs} ms)` : null, d.focusMs != null ? src + ' offset 12' : null),
                        d.lastRun ? FT('Last run', last, src + ' offset ' + d.offsets.lastRun, { note: last ? null : zeroNote(d.lastRun) }) : null,
                        F('Data layout', d.format === 'win7' ? `Windows 7 and later (${d.bytes} bytes)` : d.format === 'xp' ? 'Windows XP / Vista (16 bytes)' : `Not a layout VIPER reads (${d.bytes} bytes); see the raw value`, src),
                        F('UserAssist group', g.name + (what ? ' = ' + what : ''), 'NTUSER.DAT\\' + UA_PATH + '\\' + g.name + ' (key name)'),
                        F('User', nt.user + (nt.sid ? ' · ' + nt.sid : ''), nt.path),
                        FT('Count key last written', utcTime(cnt.lastWritten, 'UTC (key last-written time)'), 'NTUSER.DAT\\' + keyPath),
                    ].filter((f) => f && (f.value != null || f.time || f.note));
                    push(ctx, 'program_run', nt, nt.path, keyPath + '\\' + stored, {
                        title: decoded, cat: 'userassist',
                        cols: { program: decoded, count: d.runCount != null ? d.runCount : null, last, source: 'UserAssist' + (what ? ' · ' + what : ''), user: nt.user },
                        time: last, fields, raw: [rawKey('NTUSER.DAT', nt.path, cnt, [stored])],
                    });
                    n++;
                }
            }
            log.reason = `${n} entr${n === 1 ? 'y' : 'ies'}`;
            await yieldNow();
        }
    }
    readUserAssist.label = 'UserAssist';

    // ── RecentDocs ──────────────────────────────────────────────────────
    async function readRecentDocs(ctx) {
        userGaps(ctx, 'RecentDocs', RD_PATH, ['recent_file']);
        for (const nt of ctx.ntuser || []) {
            const rd = nt.hive.key(RD_PATH);
            const log = userLog(ctx, nt, 'RecentDocs', RD_PATH, ['recent_file'], !!rd);
            if (!rd) continue;
            const listOf = (key) => {
                const order = parseMruListEx((key.value('MRUListEx') || {}).data);
                const out = [];
                for (const v of key.values()) {
                    if (!/^\d+$/.test(v.name) || !Buffer.isBuffer(v.data)) continue;
                    const num = Number(v.name);
                    const pos = order.indexOf(num);
                    out.push({ v, num, pos: pos < 0 ? null : pos, p: parseRecentDocsValue(v.data) });
                }
                return out;
            };
            const rootItems = listOf(rd);
            const subs = rd.subkeys().map((k) => ({ key: k, items: listOf(k) }));
            const lwRoot = utcTime(rd.lastWritten, 'UTC (key last-written time)');
            const make = (it, key, keyPath, alsoIn) => {
                const src = 'NTUSER.DAT\\' + keyPath + '\\' + it.v.name;
                const lw = utcTime(key.lastWritten, 'UTC (key last-written time)');
                const zero = alsoIn.find((a) => a.pos === 0);
                const time = it.pos === 0 ? lw : zero ? zero.lw : null;
                const isRoot = keyPath === RD_PATH;
                const sc = it.p.shortcut && ctx.recentLnk ? ctx.recentLnk.get(String(nt.user || '').toLowerCase() + '|' + it.p.shortcut.toLowerCase()) : null;
                const fields = [
                    F('Name (as stored)', it.p.name, src + ' (UTF-16 text at the start)'),
                    sc ? F('Full path (from the shortcut in Recent)', sc.target || 'The shortcut has no target path VIPER reads', sc.path + (sc.from ? ' (' + sc.from + ')' : ''),
                        { note: 'Matched by the shortcut name. Windows reuses a shortcut name for items with the same name, so the shortcut may be newer than this entry.' }) : null,
                    F('Shortcut name', it.p.shortcut || it.p.shortcutShort, src + ' (shell item' + (it.p.shortcut ? ', extension block 0xBEEF0004 v' + it.p.extVersion : ', short name') + ')'),
                    it.p.shortcut && it.p.shortcutShort && it.p.shortcutShort !== it.p.shortcut ? F('Shortcut short name', it.p.shortcutShort, src + ' (shell item)') : null,
                    F('Position in this list', it.pos != null ? `${it.pos} (0 = most recent)` : 'Not in MRUListEx', 'NTUSER.DAT\\' + keyPath + '\\MRUListEx'),
                    F('Value number', it.v.name, src),
                    ...alsoIn.map((a) => F('Also listed under ' + a.key.name, a.pos != null ? `position ${a.pos}` : 'not in its MRUListEx', 'NTUSER.DAT\\' + RD_PATH + '\\' + a.key.name + '\\' + a.v.name)),
                    FT(isRoot ? 'RecentDocs key last written' : key.name + ' key last written', lw, 'NTUSER.DAT\\' + keyPath,
                        { note: it.pos === 0 ? 'This entry is at position 0 (the most recent) in this key.' : 'Applies to the entry at position 0 of this key, not necessarily this one.' }),
                    ...alsoIn.map((a) => FT(a.key.name + ' key last written', a.lw, 'NTUSER.DAT\\' + RD_PATH + '\\' + a.key.name,
                        { note: a.pos === 0 ? 'This entry is at position 0 (the most recent) in this key.' : 'Applies to the entry at position 0 of this key, not necessarily this one.' })),
                    !isRoot ? FT('RecentDocs key last written', lwRoot, 'NTUSER.DAT\\' + RD_PATH, { note: 'Not listed in the main RecentDocs key; this time applies to its position 0 entry.' }) : null,
                    F('User', nt.user + (nt.sid ? ' · ' + nt.sid : ''), nt.path),
                ].filter((f) => f && (f.value != null || f.time));
                const ext = isRoot ? (alsoIn[0] ? alsoIn[0].key.name : null) : key.name;
                const raw = [rawKey('NTUSER.DAT', nt.path, key, [it.v.name, 'MRUListEx'])].concat(alsoIn.map((a) => rawKey('NTUSER.DAT', nt.path, a.key, [a.v.name, 'MRUListEx'])));
                const rec = push(ctx, 'recent_file', nt, nt.path, keyPath + '\\' + it.v.name, {
                    title: it.p.name || '(no name stored)', cat: 'recentdocs',
                    cols: { name: it.p.name, path: sc ? sc.target : null, time, source: 'RecentDocs' + (ext ? ' · ' + ext : '') + (it.pos != null ? ' · position ' + it.pos : ''), user: nt.user },
                    time, fields, raw,
                });
                if (sc) {
                    rec.links = [{ label: 'Open the shortcut in File system', entryId: sc.entryId }];
                    if (sc.targetEntryId != null) rec.links.unshift({ label: 'Open the target in File system', entryId: sc.targetEntryId });
                }
            };
            let n = 0;
            for (const it of rootItems) {
                const alsoIn = [];
                for (const s of subs) {
                    const m = s.items.find((x) => !x.matched && x.v.data.equals(it.v.data));
                    if (m) { m.matched = true; alsoIn.push({ key: s.key, v: m.v, pos: m.pos, lw: utcTime(s.key.lastWritten, 'UTC (key last-written time)') }); }
                }
                make(it, rd, RD_PATH, alsoIn);
                n++;
            }
            for (const s of subs) for (const it of s.items) if (!it.matched) { make(it, s.key, RD_PATH + '\\' + s.key.name, []); n++; }
            log.reason = `${n} entr${n === 1 ? 'y' : 'ies'}`;
            await yieldNow();
        }
    }
    readRecentDocs.label = 'RecentDocs';

    // ── Recycle Bin ($Recycle.Bin\<SID>\$I* / $R*) ─────────────────────
    async function readRecycleBin(ctx, o) {
        const opt = o || {};
        const src = ctx.src;
        const base = src.find(ctx.vol, '\\$Recycle.Bin');
        const xp = src.find(ctx.vol, '\\RECYCLER');
        if (xp && xp.isDir) {
            ctx.sources.push({ vol: ctx.vol, name: 'Recycle Bin (Windows XP)', path: xp.path, kinds: ['recycled_file'], status: 'error',
                reason: 'Windows XP-style Recycle Bin (RECYCLER, INFO2) found. This version of VIPER does not read it; open the folder in the File system.', entryId: xp.id, dirty: false, deleted: !xp.allocated });
        }
        if (!base || !base.isDir) {
            if (opt.windowsVolume) ctx.sources.push({ vol: ctx.vol, name: 'Recycle Bin', path: '\\$Recycle.Bin', kinds: ['recycled_file'], status: 'not_found', reason: 'Not found at \\$Recycle.Bin', entryId: null, dirty: false, deleted: false });
            return;
        }
        const log = { vol: ctx.vol, name: 'Recycle Bin', path: base.path, kinds: ['recycled_file'], status: 'read', reason: null, entryId: base.id, dirty: false, deleted: !base.allocated };
        ctx.sources.push(log);
        const names = ctx.sidNames || new Map();
        let nI = 0, nR = 0, nSid = 0, problems = [];
        for (const sd of src.children(base)) {
            if (!sd.isDir) continue;
            nSid++;
            const sid = sd.name;
            const who = names.get(sid.toUpperCase()) || null;
            const userTxt = who ? who.name : (/^S-1-/i.test(sid) ? sid : sid + ' (folder name)');
            const kids = src.children(sd);
            const rByName = new Map();
            for (const k of kids) if (/^\$R/i.test(k.name)) { const lc = k.name.toLowerCase(); if (!rByName.has(lc)) rByName.set(lc, []); rByName.get(lc).push(k); }
            const usedR = new Set();
            const seenI = new Set();
            // allocated entries first, so a live $I keeps the plain locator when a deleted one shares its name
            const iList = kids.filter((k) => !k.isDir && /^\$I/i.test(k.name)).sort((a, b) => (b.allocated ? 1 : 0) - (a.allocated ? 1 : 0));
            for (const k of iList) {
                ctx.cancel && ctx.cancel();
                const lcI = k.name.toLowerCase();
                const locator = seenI.has(lcI) ? k.name + ' (' + (k.allocated ? '' : 'deleted ') + 'entry ' + (k.entryRef || k.id) + ')' : k.name;
                seenI.add(lcI);
                const rName = '$R' + k.name.slice(2);
                const rs = rByName.get(rName.toLowerCase()) || [];
                const r = rs.find((x) => x.allocated) || rs[0] || null;
                if (r) usedR.add(r);
                let p = null, perr = null, buf = null;
                try { buf = await src.readAll(k, I_MAX); p = parseRecycleI(buf); } catch (x) { perr = (x && x.message) || String(x); }
                const isrc = k.path;
                const rState = r ? (r.isDir ? (r.allocated ? 'folder, still there' : 'folder, deleted entry') : (r.allocated ? 'still there' : 'deleted entry')) : 'not found';
                const del = p ? ftTime(p.deleted) : null;
                const fields = p ? [
                    F('Original path (as stored)', p.path, isrc + ' offset ' + p.pathOffset + (p.pathChars != null ? ` (${p.pathChars} characters, from offset 24)` : '')),
                    FT('Deleted', del, isrc + ' offset 16', { note: del ? null : zeroNote(p.deleted) }),
                    F('Size (as stored)', typeof p.size === 'number' ? `${p.size.toLocaleString('en-US')} bytes` : p.size + ' bytes', isrc + ' offset 8'),
                    F('$I layout', p.version === 2 ? 'Version 2 (Windows 10 and later)' : 'Version 1 (Windows Vista to 8.1)', isrc + ' offset 0'),
                ] : [F('$I record', 'Could not be read: ' + perr, isrc)];
                fields.push(F('User folder (SID)', sid, sd.path + ' (folder name)'));
                if (who) fields.push(F('User', who.name, who.src));
                fields.push(F('$R file', `${r ? r.path : sd.path + '\\' + rName} (${rState})`, r ? 'File system' : 'File system (looked for ' + rName + ')'));
                if (r && !r.isDir) fields.push(F('$R size (file system)', `${Number(r.size || 0).toLocaleString('en-US')} bytes`, r.path));
                if (k.modified) fields.push(FT('$I file modified', fsTime(ctx, k.modified), isrc + ' (file system)'));
                const name = p && p.path ? p.path.split('\\').filter(Boolean).pop() || p.path : k.name;
                const rec = push(ctx, 'recycled_file', { entry: k, path: k.path, hive: null }, k.path, locator, {
                    title: name, cat: r && r.allocated ? 'present' : 'gone',
                    cols: { name, path: p ? p.path : null, deleted: del, size: p && typeof p.size === 'number' ? p.size : null, user: userTxt, r: r ? (r.allocated ? '$R still there' : '$R deleted entry') : '$R not found' },
                    time: del, fields,
                    raw: buf ? [{ file: '$I record', path: k.path, line: null, text: hexDump(buf, 1024) }] : [],
                    notes: perr ? [] : (r ? [] : ['No $R file with this name was found in this folder, so only the $I record is left.']),
                });
                if (r) { rec.prov.alsoFrom = r.path + (r.allocated ? '' : ' (deleted entry)'); rec.links = [{ label: 'Open $R in File system', entryId: r.id }]; }
                if (perr) problems.push(k.path + ': ' + perr);
                nI++;
                if (nI % 200 === 0) await yieldNow();
            }
            const seenR = new Set();
            for (const [, list] of rByName) {
                for (const r of list) {
                    if (usedR.has(r) || list.some((x) => usedR.has(x))) continue;
                    const lcR = r.name.toLowerCase();
                    const locator = seenR.has(lcR) ? 'R-only ' + r.name + ' (entry ' + (r.entryRef || r.id) + ')' : 'R-only ' + r.name;
                    seenR.add(lcR);
                    push(ctx, 'recycled_file', { entry: r, path: r.path, hive: null }, r.path, locator, {
                        title: r.name, cat: 'r_only',
                        cols: { name: r.name, path: null, deleted: null, size: r.isDir ? null : Number(r.size || 0), user: userTxt, r: r.allocated ? '$R only' : '$R only (deleted entry)' },
                        time: null,
                        fields: [
                            F('$R ' + (r.isDir ? 'folder' : 'file'), r.path + (r.allocated ? '' : ' (deleted entry)'), 'File system'),
                            r.isDir ? null : F('Size (file system)', `${Number(r.size || 0).toLocaleString('en-US')} bytes`, r.path),
                            F('User folder (SID)', sid, sd.path + ' (folder name)'),
                            who ? F('User', who.name, who.src) : null,
                            r.modified ? FT('$R modified', fsTime(ctx, r.modified), r.path + ' (file system)') : null,
                        ].filter(Boolean),
                        notes: ['No $I record was found for this item, so its original path and deleted time are not known.'],
                    });
                    nR++;
                }
            }
        }
        log.reason = `${nI} $I record(s)${nR ? `, ${nR} $R item(s) with no $I` : ''} in ${nSid} user folder(s)` + (problems.length ? `; ${problems.length} could not be read` : '');
        if (problems.length) ctx.sources.push({ vol: ctx.vol, name: 'Recycle Bin', path: base.path, kinds: ['recycled_file'], status: 'error', reason: problems.slice(0, 20).join('; '), entryId: base.id, dirty: false, deleted: false });
    }
    readRecycleBin.label = 'Recycle Bin';

    return { readUserAssist, readRecentDocs, readRecycleBin };
}

module.exports = {
    create, rot13, parseRecycleI, parseUserAssistData, parseMruListEx, parseFileShellItem, parseRecentDocsValue,
    beef0004NameOffset, hexDump, knownFolderOf, UA_PATH, RD_PATH, UA_GUIDS, KNOWN_FOLDERS,
};
