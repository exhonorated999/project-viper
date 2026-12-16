/**
 * Computer Parser — Recent files from Jump Lists (Phase 4B, part 2). Used by artifacts.js:
 *
 *   const JL = require('./artifacts-jumplist').create({ push, F, FT, utcTime, fsTime, yieldNow, REC });
 *   await JL.readJumpLists(ctx)    // needs ctx.userHomes (readUsers) and ctx.allVols (serials)
 *
 * Record kind recent_file, cat 'jumplist'. One record per item:
 *   AutomaticDestinations — one per DestList entry (with its shortcut stream), plus any shortcut stream
 *                           no DestList entry refers to;
 *   CustomDestinations    — one per shortcut found in the file.
 * DestList values (path, last-used FILETIME, pin state, count, machine name, ids) are shown as stored
 * with their offsets. The AppID comes from the file name and is not translated to a program name.
 */
'use strict';

const { parseAutomatic, parseCustom, appIdOf } = require('./jumplist');
const { hexDump } = require('./artifacts-activity');
const { baseName } = require('./artifacts-recent');

const JL_MAX = 32 * 1024 * 1024;
const PER_FOLDER = 5000;
const RECENT = '\\AppData\\Roaming\\Microsoft\\Windows\\Recent';
const JL_FOLDERS = [
    { rel: RECENT + '\\AutomaticDestinations', label: 'AutomaticDestinations', kind: 'automatic', re: /\.automaticDestinations-ms$/i },
    { rel: RECENT + '\\CustomDestinations', label: 'CustomDestinations', kind: 'custom', re: /\.customDestinations-ms$/i },
];
const APPID_NOTE = 'Windows names a jump list file after the AppID of the program it belongs to. VIPER shows the AppID as stored and does not translate it to a program name.';
const DL_BASIS = 'UTC (FILETIME, as recorded in the DestList)';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function create(H) {
    const { push, F, FT, utcTime, fsTime, yieldNow, REC } = H;
    const ftTime = (t, how) => (t && t.ms != null ? utcTime(t, how) : null);
    const userText = (home) => home.user + (home.sid ? ' · ' + home.sid : '');

    function fileFields(ctx, k, home, folder, appId, opt) {
        return [
            opt && opt.skipFile ? null : F('Jump list file', k.path + (k.allocated ? '' : ' (deleted entry)'), 'File system'),
            F('Jump list type', folder.kind === 'automatic' ? 'Automatic destinations (Windows writes it)' : 'Custom destinations (the program writes it)', 'Folder ' + folder.label),
            F('AppID (from the file name)', appId || 'The file name is not in the form Windows uses', k.name, { note: APPID_NOTE }),
            FT('Jump list file created', fsTime(ctx, k.created), k.path + ' (file system)'),
            FT('Jump list file modified', fsTime(ctx, k.modified), k.path + ' (file system)'),
            F('User', userText(home), home.rel + ' (profile folder)'),
        ].filter((f) => f && (f.value != null || f.time || f.note));
    }

    function destFields(e, dl, atD) {
        const lu = ftTime(e.lastUsed, DL_BASIS);
        const zero = e.lastUsed && /^0x0+$/.test(e.lastUsed.raw || '') ? 'Not recorded (0)' : e.lastUsed && e.lastUsed.ms == null ? 'Raw value ' + e.lastUsed.raw + ' is not a time VIPER can read' : null;
        const out = [
            F('Path (DestList)', e.path, atD(e.pathOffset)),
            FT('Last used (DestList)', lu, atD(e.offset + 100), zero ? { note: zero } : null),
            F('Entry number', `${e.entryNumber} (stream "${e.entryNumber.toString(16)}")`, atD(e.offset + 88)),
            F('Pinned', e.pin === -1 ? 'No (-1)' : `Yes, pin position ${e.pin} (as stored)`, atD(e.offset + 108)),
            e.count != null ? F('Count (as stored)', e.count, atD(e.offset + 116), { note: 'DestList version 3 and later store this number for each entry. VIPER shows it as stored.' }) : null,
            F('Machine name (DestList)', e.host, atD(e.offset + 72)),
            F('Volume id (DestList)', e.volumeId, atD(e.offset + 8)),
            F('File id (DestList)', e.fileId, atD(e.offset + 24)),
            e.birthVolumeId && e.birthVolumeId !== e.volumeId ? F('Birth volume id (DestList)', e.birthVolumeId, atD(e.offset + 40)) : null,
            e.birthFileId && e.birthFileId !== e.fileId ? F('Birth file id (DestList)', e.birthFileId, atD(e.offset + 56)) : null,
        ];
        const u = e.fileUuid;
        if (u) {
            out.push(FT('File id time (UUID version 1, DestList)', u.ms != null ? { raw: u.raw, ms: u.ms, iso: u.iso, basis: 'utc', basisLabel: 'UTC (UUID version 1 time)' } : null, atD(e.offset + 24),
                { note: u.ms != null ? 'The time stored in the file id when link tracking created it.' : 'Raw value ' + u.raw + ' is not a time VIPER can read' }));
            out.push(F('File id node (as stored, DestList)', u.node, atD(e.offset + 34), { note: 'The node part of a version 1 UUID. Windows fills it from a network adapter address or a random value.' }));
        }
        out.push(F('DestList version', dl.version, atD(0), dl.version > 4 ? { note: 'Newer than the publicly documented versions (1 to 4); read with the entry layout of version 2 and later.' } : null));
        if (e.extra) out.push(F('More data after the path (not read)', `${e.extra.size.toLocaleString('en-US')} bytes`, atD(e.extra.offset), { note: 'Newer DestList versions store more data after the path of some entries. Its layout is not publicly documented; VIPER does not read it. The start of it is in the raw DestList entry.' }));
        return out.filter((f) => f && (f.value != null || f.time || f.note));
    }

    async function readJumpLists(ctx) {
        const src = ctx.src;
        let total = 0;
        for (const home of ctx.userHomes || []) {
            const recent = src.find(ctx.vol, home.rel + RECENT);
            if (!recent || !recent.isDir) continue;   // no Recent folder: logged by the shortcut step (Windows XP has no jump lists)
            for (const folder of JL_FOLDERS) {
                const dpath = home.rel + folder.rel;
                const dir = src.find(ctx.vol, dpath);
                if (!dir || !dir.isDir) {
                    ctx.sources.push({ vol: ctx.vol, name: 'Jump lists', user: home.user, path: dpath, kinds: ['recent_file'], status: 'not_found', reason: 'Not found at ' + dpath, entryId: null, dirty: false, deleted: false });
                    continue;
                }
                const log = { vol: ctx.vol, name: 'Jump lists', user: home.user, path: dir.path, kinds: ['recent_file'], status: 'read', reason: null, entryId: dir.id, dirty: false, deleted: !dir.allocated };
                ctx.sources.push(log);
                const files = [];
                for (const e of src.children(dir)) {
                    if (files.length >= PER_FOLDER) break;
                    if (!e.isDir && folder.re.test(e.name)) files.push(e);
                }
                files.sort((a, b) => (b.allocated ? 1 : 0) - (a.allocated ? 1 : 0));
                const seen = new Set();
                const problems = [];
                let nFiles = 0, nItems = 0, badDeleted = 0, partly = 0;
                const auto = folder.kind === 'automatic';
                for (const k of files) {
                    ctx.cancel && ctx.cancel();
                    let buf = null, J = null, perr = null;
                    try { buf = await src.readAll(k, JL_MAX); J = auto ? parseAutomatic(buf) : parseCustom(buf); } catch (x) { perr = (x && x.message) || String(x); }
                    if (perr && !k.allocated) { badDeleted++; continue; }
                    const lc = k.path.toLowerCase();
                    const dupTag = seen.has(lc) ? ' (' + (k.allocated ? '' : 'deleted ') + 'entry ' + (k.entryRef || k.id) + ')' : '';
                    seen.add(lc);
                    const appId = appIdOf(k.name);
                    const srcObj = { entry: k, path: k.path, hive: null };
                    const source = 'Jump list · ' + (appId || k.name);
                    const fmod = fsTime(ctx, k.modified);
                    nFiles++;
                    if (perr) {
                        problems.push(k.path + ': ' + perr);
                        push(ctx, 'recent_file', srcObj, k.path, 'jump list' + dupTag, {
                            title: k.name, cat: 'jumplist',
                            cols: { name: k.name, path: null, time: fmod, source, user: home.user },
                            time: fmod,
                            fields: [F('Jump list file', 'Could not be read: ' + perr, k.path)].concat(fileFields(ctx, k, home, folder, appId, { skipFile: true })),
                            raw: buf ? [{ file: 'Jump list file', path: k.path, line: null, text: hexDump(buf, 2048) }] : [],
                        });
                        nItems++;
                        continue;
                    }
                    if (J.problems.length) partly++;
                    const fileNotes = J.problems.map((p) => 'Part of this jump list could not be read: ' + p).concat(J.notes || []);
                    const atD = (o) => `${k.path} › DestList offset ${o}`;
                    for (const it of J.items) {
                        const l = it.lnk, e = it.entry || null;
                        const sname = it.stream ? it.stream.name : null;
                        const locator = (auto ? (e ? 'jump list entry ' + e.entryNumber : 'jump list stream ' + sname) : 'jump list item at offset ' + it.offset) + dupTag;
                        const atL = auto
                            ? (o) => `${k.path} › stream "${sname}"` + (o != null ? ` offset ${o}` : '')
                            : (o) => `${k.path} offset ${it.offset + (o || 0)}`;
                        const where = l ? REC.targetOnImage(ctx, l) : null;
                        const tpath = (l && l.target ? l.target.path : null) || (e ? e.path : null) || null;
                        const name = baseName(tpath) || (sname != null ? 'stream ' + sname : 'item at offset ' + it.offset);
                        const time = auto ? (e ? ftTime(e.lastUsed, DL_BASIS) : null) : fmod;
                        const fields = [];
                        if (e) fields.push(...destFields(e, J.destList, atD));
                        if (l) fields.push(...REC.lnkFields(l, k, where, ctx, home, folder, { at: atL, embedded: true }));
                        else if (it.problem) fields.push(F('Shortcut', 'Could not be read: ' + it.problem, atL(null)));
                        else if (auto && !it.stream) fields.push(F('Shortcut', `No stream "${e.entryNumber.toString(16)}" in this file`, k.path));
                        fields.push(...fileFields(ctx, k, home, folder, appId));
                        const notes = [];
                        if (auto && !e) notes.push('No DestList entry refers to this stream, so it has no last-used time or pin state.');
                        if (!auto) notes.push('A custom jump list does not store a time for each item; the time shown is when the jump list file was last modified (file system time).');
                        if (l) notes.push(...l.problems.map((p) => 'Part of this shortcut could not be read: ' + p));
                        notes.push(...fileNotes);
                        const raw = [];
                        if (e && J.destListBuf) raw.push({ file: 'DestList entry', path: atD(e.offset), line: null, text: hexDump(J.destListBuf.subarray(e.offset, e.end), 1024) });
                        if (it.lnkBuf) raw.push({ file: auto ? `Shortcut stream "${sname}"` : 'Shortcut at offset ' + it.offset, path: k.path, line: null, text: hexDump(it.lnkBuf, 2048) });
                        const rec = push(ctx, 'recent_file', srcObj, k.path, locator, {
                            title: name, cat: 'jumplist',
                            cols: { name, path: tpath, time, source, user: home.user },
                            time, fields, raw, notes,
                        });
                        rec.links = [{ label: 'Open the jump list file in File system', entryId: k.id }];
                        if (where && where.entry) rec.links.unshift({ label: 'Open the target in File system', entryId: where.entry.id });
                        nItems++;
                        total++;
                        if (total % 200 === 0) await yieldNow();
                    }
                }
                log.reason = `${plural(nFiles, 'file', 'files')}, ${plural(nItems, 'item', 'items')}` + (files.length >= PER_FOLDER ? ` (the first ${PER_FOLDER} files only)` : '')
                    + (partly ? `; ${plural(partly, 'file was', 'files were')} only partly read (the reason is on each item)` : '')
                    + (badDeleted ? `; ${plural(badDeleted, 'deleted entry', 'deleted entries')} could not be read as a jump list and ${badDeleted === 1 ? 'was' : 'were'} skipped` : '');
                if (problems.length) ctx.sources.push({ vol: ctx.vol, name: 'Jump lists', user: home.user, path: dir.path, kinds: ['recent_file'], status: 'error', reason: problems.slice(0, 20).join('; '), entryId: dir.id, dirty: false, deleted: false });
            }
        }
    }
    readJumpLists.label = 'Jump lists';

    return { readJumpLists };
}

module.exports = { create, JL_FOLDERS, JL_MAX };
