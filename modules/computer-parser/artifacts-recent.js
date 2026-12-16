/**
 * Computer Parser — Recent files from shortcut (.lnk) files (Phase 4B, part 2). Used by artifacts.js:
 *
 *   const REC = require('./artifacts-recent').create({ push, F, FT, utcTime, fsTime, yieldNow });
 *   await REC.readLnk(ctx)     // needs ctx.userHomes (from readUsers) and ctx.allVols (serials)
 *
 * Record kind recent_file, cat 'lnk'. Each record keeps the shortcut's own values as stored (with the
 * byte offset they came from) and its file system times (with the partition's time basis). Target times
 * in the shortcut are FILETIME (UTC). Whether the target is on this image is looked up by the volume
 * serial stored in the shortcut; nothing is assumed when no partition has that serial.
 * ctx.recentLnk (user|shortcut name → target) lets RecentDocs show the full path.
 * Nothing here decides what a value means.
 */
'use strict';

const { parseLnk } = require('./lnk');
const { hexDump, KNOWN_FOLDERS } = require('./artifacts-activity');

const LNK_MAX = 1024 * 1024;
const PER_FOLDER = 20000;
/** Folders under each user's profile folder that hold shortcuts. */
const LNK_FOLDERS = [
    { rel: '\\AppData\\Roaming\\Microsoft\\Windows\\Recent', label: 'Recent', depth: 0, logMissing: true, recent: true },
    { rel: '\\AppData\\Roaming\\Microsoft\\Office\\Recent', label: 'Office Recent', depth: 0 },
    { rel: '\\Desktop', label: 'Desktop', depth: 0 },
    { rel: '\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', label: 'Start Menu', depth: 4 },
    { rel: '\\Recent', label: 'Recent (Windows XP)', depth: 0, recent: true },
];

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const baseName = (p) => (p ? String(p).split('\\').filter(Boolean).pop() || p : null);

function create(H) {
    const { push, F, FT, utcTime, fsTime, yieldNow } = H;
    const ftTime = (t) => (t && t.ms != null ? utcTime(t, 'UTC (FILETIME, as recorded in the shortcut)') : null);
    const zeroNote = (t) => (t && t.raw && /^0x0+$/.test(t.raw) ? 'Not recorded (0)' : t && t.raw && t.ms == null ? 'Raw value ' + t.raw + ' is not a time VIPER can read' : null);

    /** Shortcut files in a folder (and its subfolders up to depth). */
    function lnkFiles(src, dir, depth, out, cancel) {
        for (const e of src.children(dir)) {
            if (out.length >= PER_FOLDER) return;
            if (e.isDir) { if (depth > 0) lnkFiles(src, e, depth - 1, out, cancel); continue; }
            if (/\.lnk$/i.test(e.name)) out.push(e);
        }
        cancel && cancel();
    }

    /** Where the target is on this image, by the volume serial in the shortcut. */
    function targetOnImage(ctx, l) {
        const L = l.linkInfo;
        const serial = L && L.volume ? L.volume.serial : null;
        const p = l.target && l.target.path;
        if (!serial || !p || !/^[A-Za-z]:\\/.test(p)) return null;
        const vols = (ctx.allVols || []).filter((v) => v.serial && String(v.serial).toUpperCase() === serial);
        if (!vols.length) return { text: `No partition on this image has volume serial ${serial}`, src: 'Volume serial in the shortcut, compared with each partition' };
        const v = vols[0];
        const rel = p.slice(2);
        const e = ctx.src.find(v.vol, rel);
        const where = `P${v.vol}${v.label && v.label !== 'P' + v.vol ? ' (' + v.label + ')' : ''}`;
        const also = vols.length > 1 ? ` (${vols.length} partitions have this serial; the first was used)` : '';
        if (!e) return { text: `Not found at ${rel} on ${where}, the partition with serial ${serial}${also}`, src: 'File system', vol: v.vol };
        return { text: `${e.path} on ${where} (${e.allocated ? 'still there' : 'deleted entry'})${also}`, src: 'File system (partition with serial ' + serial + ')', entry: e, vol: v.vol };
    }

    /** opt.at(offset) → source text for an embedded shortcut; opt.embedded leaves out the shortcut-file rows. */
    function lnkFields(l, k, where, ctx, home, folder, opt) {
        const at = opt && opt.at ? opt.at : (o) => (o != null ? `${k.path} offset ${o}` : k.path);
        const L = l.linkInfo || {};
        const vol = L.volume;
        const tr = l.extra && l.extra.tracker;
        const kf = l.extra && l.extra.knownFolder;
        const kfName = kf && kf.guid ? KNOWN_FOLDERS['{' + kf.guid + '}'] : null;
        const tc = ftTime(l.created), tm = ftTime(l.modified), ta = ftTime(l.accessed);
        const F2 = [];
        F2.push(F('Target path', l.target ? l.target.path : null, l.target ? at(l.target.offset) + ' (' + l.target.from + ')' : null));
        if (!l.target) F2.push(F('Target path', 'Not stored in a part of the shortcut VIPER reads', k.path));
        if (l.idList && l.idList.path && (!l.target || l.idList.path !== l.target.path)) F2.push(F('Target (ID list)', l.idList.path, at(l.idList.offset) + ' (shell items' + (l.idList.partial ? ', partly read' : '') + ')'));
        if (where) F2.push(F('Target on this image', where.text, where.src));
        F2.push(FT('Target created', tc, at(28), { note: tc ? null : zeroNote(l.created) }));
        F2.push(FT('Target modified', tm, at(44), { note: tm ? null : zeroNote(l.modified) }));
        F2.push(FT('Target accessed', ta, at(36), { note: ta ? null : zeroNote(l.accessed) }));
        F2.push(F('Target size (as stored)', l.fileSize != null ? `${l.fileSize.toLocaleString('en-US')} bytes` : null, at(52), l.fileSize === 0 ? { note: 'Zero is also stored for folders and for targets over 4 GB.' } : null));
        F2.push(F('Target attributes', l.attributeNames && l.attributeNames.length ? `${l.attributeNames.join(', ')} (0x${l.attributes.toString(16).toUpperCase().padStart(8, '0')})` : null, at(24)));
        if (vol) {
            F2.push(F('Drive type', vol.driveTypeName, at(vol.offset + 4)));
            F2.push(F('Volume serial', vol.serial, at(vol.serialOffset)));
            F2.push(F('Volume label', vol.label || '(empty)', vol.labelOffset != null ? at(vol.labelOffset) : at(vol.offset)));
        }
        if (L.net) {
            F2.push(F('Network share', L.net.netName, at(L.net.offset)));
            if (L.net.deviceName) F2.push(F('Mapped drive', L.net.deviceName, at(L.net.offset)));
        }
        F2.push(F('Working folder', l.strings.workingDir, at(l.off.workingDir)));
        F2.push(F('Arguments', l.strings.arguments, at(l.off.arguments)));
        F2.push(F('Relative path', l.strings.relativePath, at(l.off.relativePath)));
        F2.push(F('Description', l.strings.name, at(l.off.name)));
        F2.push(F('Icon', l.strings.iconLocation, at(l.off.iconLocation)));
        if (l.extra && l.extra.envTarget && l.extra.envTarget.text && (!l.target || l.target.path !== l.extra.envTarget.text)) F2.push(F('Environment path (not expanded)', l.extra.envTarget.text, at(l.extra.envTarget.offset)));
        if (tr) {
            F2.push(F('Machine name (link tracking)', tr.machineId, at(tr.offset + 16)));
            F2.push(F('Volume id (link tracking)', tr.volumeId, at(tr.offset + 32)));
            F2.push(F('File id (link tracking)', tr.fileId, at(tr.offset + 48)));
            if (tr.birthVolumeId && tr.birthVolumeId !== tr.volumeId) F2.push(F('Birth volume id', tr.birthVolumeId, at(tr.offset + 64)));
            if (tr.birthFileId && tr.birthFileId !== tr.fileId) F2.push(F('Birth file id', tr.birthFileId, at(tr.offset + 80)));
            const u = tr.fileUuid;
            if (u) {
                F2.push(FT('File id time (UUID version 1)', u.ms != null ? { raw: u.raw, ms: u.ms, iso: u.iso, basis: 'utc', basisLabel: 'UTC (UUID version 1 time)' } : null, at(tr.offset + 48),
                    { note: u.ms != null ? 'The time stored in the file id when link tracking created it.' : 'Raw value ' + u.raw + ' is not a time VIPER can read' }));
                F2.push(F('File id node (as stored)', u.node, at(tr.offset + 58), { note: 'The node part of a version 1 UUID. Windows fills it from a network adapter address or a random value.' }));
            }
        }
        if (kf && kf.guid) F2.push(F('Known folder id', '{' + kf.guid + '}' + (kfName ? ' = ' + kfName : ' (not one VIPER lists)'), at(kf.offset)));
        if (l.extra && l.extra.blocks.length) F2.push(F('Extra data blocks', l.extra.blocks.map((b) => b.name || '0x' + b.signature.toString(16).toUpperCase()).join(', '), at(l.extra.blocks[0].offset)));
        if (!(opt && opt.embedded)) {
            F2.push(F('Shortcut file', k.path + (k.allocated ? '' : ' (deleted entry)'), 'File system'));
            F2.push(F('Folder', folder.label, 'File system'));
            F2.push(FT('Shortcut file created', fsTime(ctx, k.created), k.path + ' (file system)'));
            F2.push(FT('Shortcut file modified', fsTime(ctx, k.modified), k.path + ' (file system)', folder.recent ? { note: 'Windows rewrites a shortcut in Recent each time the item is opened from Explorer.' } : null));
            F2.push(F('User', home.user + (home.sid ? ' · ' + home.sid : ''), home.rel + ' (profile folder)'));
        }
        F2.push(F('Shortcut flags', l.flagNames.join(', ') || 'none', at(20)));
        F2.push(F('Show command', l.showName, at(60)));
        return F2.filter((f) => f && (f.value != null || f.time || f.note));
    }

    async function readLnk(ctx) {
        const src = ctx.src;
        ctx.recentLnk = ctx.recentLnk || new Map();
        let total = 0;
        for (const home of ctx.userHomes || []) {
            for (const folder of LNK_FOLDERS) {
                const dpath = home.rel + folder.rel;
                const dir = src.find(ctx.vol, dpath);
                if (!dir || !dir.isDir) {
                    // log a missing Recent folder (unless this is a Windows XP profile with \Recent)
                    if (folder.logMissing && !src.find(ctx.vol, home.rel + '\\Recent')) {
                        ctx.sources.push({ vol: ctx.vol, name: 'Shortcut files', user: home.user, path: dpath, kinds: ['recent_file'], status: 'not_found', reason: 'Not found at ' + dpath, entryId: null, dirty: false, deleted: false });
                    }
                    continue;
                }
                const log = { vol: ctx.vol, name: 'Shortcut files', user: home.user, path: dir.path, kinds: ['recent_file'], status: 'read', reason: null, entryId: dir.id, dirty: false, deleted: !dir.allocated };
                ctx.sources.push(log);
                const files = [];
                lnkFiles(src, dir, folder.depth, files, ctx.cancel);
                files.sort((a, b) => (b.allocated ? 1 : 0) - (a.allocated ? 1 : 0));
                const seen = new Set();
                let n = 0, badDeleted = 0;
                const problems = [];
                for (const k of files) {
                    ctx.cancel && ctx.cancel();
                    let buf = null, l = null, perr = null;
                    try { buf = await src.readAll(k, LNK_MAX); l = parseLnk(buf); } catch (x) { perr = (x && x.message) || String(x); }
                    if (perr && !k.allocated) { badDeleted++; continue; }
                    const lc = k.path.toLowerCase();
                    const locator = seen.has(lc) ? 'shortcut (' + (k.allocated ? '' : 'deleted ') + 'entry ' + (k.entryRef || k.id) + ')' : 'shortcut';
                    seen.add(lc);
                    const srcObj = { entry: k, path: k.path, hive: null };
                    const source = 'Shortcut · ' + folder.label;
                    const mod = fsTime(ctx, k.modified);
                    if (perr) {
                        problems.push(k.path + ': ' + perr);
                        push(ctx, 'recent_file', srcObj, k.path, locator, {
                            title: k.name, cat: 'lnk',
                            cols: { name: k.name, path: null, time: mod, source, user: home.user },
                            time: mod,
                            fields: [F('Shortcut file', 'Could not be read: ' + perr, k.path), F('Folder', folder.label, 'File system'),
                                FT('Shortcut file modified', mod, k.path + ' (file system)'), F('User', home.user + (home.sid ? ' · ' + home.sid : ''), home.rel + ' (profile folder)')].filter((f) => f.value != null || f.time),
                            raw: buf ? [{ file: 'Shortcut file', path: k.path, line: null, text: hexDump(buf, 2048) }] : [],
                        });
                        n++;
                        continue;
                    }
                    const where = targetOnImage(ctx, l);
                    const tpath = l.target ? l.target.path : null;
                    const name = baseName(tpath) || k.name.replace(/\.lnk$/i, '');
                    const notes = l.problems.map((p) => 'Part of this shortcut could not be read: ' + p);
                    const rec = push(ctx, 'recent_file', srcObj, k.path, locator, {
                        title: name, cat: 'lnk',
                        cols: { name, path: tpath, time: mod, source, user: home.user },
                        time: mod,
                        fields: lnkFields(l, k, where, ctx, home, folder),
                        raw: [{ file: 'Shortcut file', path: k.path, line: null, text: hexDump(buf, 2048) }],
                        notes,
                    });
                    rec.links = [{ label: 'Open the shortcut in File system', entryId: k.id }];
                    if (where && where.entry) rec.links.unshift({ label: 'Open the target in File system', entryId: where.entry.id });
                    if (folder.recent && k.allocated) {
                        const key = String(home.user || '').toLowerCase() + '|' + k.name.toLowerCase();
                        if (!ctx.recentLnk.has(key)) ctx.recentLnk.set(key, { target: tpath, from: l.target ? l.target.from : null, path: k.path, entryId: k.id, targetEntryId: where && where.entry ? where.entry.id : null });
                    }
                    n++;
                    total++;
                    if (total % 200 === 0) await yieldNow();
                }
                log.reason = plural(n, 'shortcut', 'shortcuts') + (files.length >= PER_FOLDER ? ` (the first ${PER_FOLDER} files only)` : '')
                    + (badDeleted ? `; ${plural(badDeleted, 'deleted entry', 'deleted entries')} named .lnk could not be read as a shortcut and ${badDeleted === 1 ? 'was' : 'were'} skipped` : '');
                if (problems.length) ctx.sources.push({ vol: ctx.vol, name: 'Shortcut files', user: home.user, path: dir.path, kinds: ['recent_file'], status: 'error', reason: problems.slice(0, 20).join('; '), entryId: dir.id, dirty: false, deleted: false });
            }
        }
    }
    readLnk.label = 'Shortcut files';

    return { readLnk, targetOnImage, lnkFields };
}

module.exports = { create, LNK_FOLDERS, LNK_MAX, baseName };
