/**
 * Computer Parser — Windows Prefetch (Phase 4B, step 4): \Windows\Prefetch\*.pf, live and deleted entries.
 * Used by artifacts.js (readArtifacts), which hands in its helpers:
 *
 *   const PF = require('./artifacts-prefetch').create({ push, F, FT, utcTime, fsTime, num, yieldNow });
 *   await PF.readPrefetch(ctx)      // ctx.system (SYSTEM hive, for EnablePrefetcher) and ctx.allVols (serials) are used when present
 *
 * Record kind program_run, cat 'prefetch'. Values are as stored (prefetch.js), each with the offset it came from;
 * run times are FILETIME (UTC). The program file is looked up on this image only through the volume serial stored
 * in the Prefetch file; nothing is assumed when no partition has that serial.
 */
'use strict';

const { parsePrefetch, pfNameParts } = require('./prefetch');
const { hexDump } = require('./artifacts-activity');

const PF_DIR = '\\Windows\\Prefetch';
const PF_READ_MAX = 16 * 1024 * 1024;
const PF_FILES_MAX = 4096;
const RAW_FILES_MAX = 1000;
const PF_PARAMS = 'Control\\Session Manager\\Memory Management\\PrefetchParameters';
const ENABLE_TEXT = { 0: 'off', 1: 'program start-up only', 2: 'boot only', 3: 'program start-up and boot' };

function create(H) {
    const { push, F, FT, utcTime, fsTime, num, yieldNow } = H;
    const ftTime = (t) => (t && t.ms != null ? utcTime(t, 'UTC (FILETIME)') : null);

    /** EnablePrefetcher from SYSTEM, as stored → { text, src } | null */
    function enableSetting(ctx) {
        const s = ctx.system;
        if (!s || !ctx.ccs) return null;
        const keyPath = ctx.ccs + '\\' + PF_PARAMS;
        const v = num(s.hive.key(keyPath), 'EnablePrefetcher');
        if (v == null) return { text: 'EnablePrefetcher is not set in SYSTEM', src: 'SYSTEM\\' + keyPath };
        return { text: `EnablePrefetcher = ${v}` + (ENABLE_TEXT[v] ? ` (${ENABLE_TEXT[v]}, as Microsoft documents the values)` : ''), src: 'SYSTEM\\' + keyPath + '\\EnablePrefetcher' };
    }

    /** The files referenced that have the program's name (the executable name stores at most 29 characters). */
    function programCandidates(r) {
        const exe = String(r.exeName || '').toUpperCase();
        if (!exe) return [];
        const truncated = exe.length >= 29;
        return r.files.filter((f) => {
            const last = String(f.name || '').split('\\').pop().toUpperCase();
            return last === exe || (truncated && last.startsWith(exe));
        });
    }

    /** Where a referenced path is on this image, by the serial of the volume it starts with. */
    function onImage(ctx, r, name) {
        const up = String(name || '').toUpperCase();
        const vol = r.volumes.find((v) => v.devicePath && up.startsWith(v.devicePath.toUpperCase() + '\\'));
        if (!vol) return { text: 'The path does not start with a volume listed in this Prefetch file', src: 'Volume information in the Prefetch file' };
        const rel = name.slice(vol.devicePath.length);
        const vols = (ctx.allVols || []).filter((v) => v.serial && String(v.serial).toUpperCase() === vol.serialText);
        if (!vols.length) return { text: `No partition on this image has volume serial ${vol.serialText}`, src: 'Volume serial in the Prefetch file, compared with each partition' };
        const v = vols[0];
        const where = `P${v.vol}${v.label && v.label !== 'P' + v.vol ? ' (' + v.label + ')' : ''}`;
        const also = vols.length > 1 ? ` (${vols.length} partitions have this serial; the first was used)` : '';
        const e = ctx.src.find(v.vol, rel);
        if (!e) return { text: `Not found at ${rel} on ${where}, the partition with serial ${vol.serialText}${also}`, src: 'File system' };
        return { text: `${e.path} on ${where} (${e.allocated ? 'still there' : 'deleted entry'})${also}`, src: 'File system (partition with serial ' + vol.serialText + ')', entry: e };
    }

    async function readPrefetch(ctx) {
        const src = ctx.src;
        const dir = src.find(ctx.vol, PF_DIR);
        const en = enableSetting(ctx);
        if (!dir || !dir.isDir) {
            ctx.sources.push({ vol: ctx.vol, name: 'Prefetch', path: PF_DIR, kinds: ['program_run'], status: 'not_found',
                reason: 'Not found at ' + PF_DIR + (en ? '. ' + en.text + ' (' + en.src + ').' : ''), entryId: null, dirty: false, deleted: false });
            return;
        }
        const log = { vol: ctx.vol, name: 'Prefetch', path: dir.path, kinds: ['program_run'], status: 'read', reason: null, entryId: dir.id, dirty: false, deleted: !dir.allocated };
        ctx.sources.push(log);
        // live entries first, so a live file keeps the plain locator when a deleted entry has the same name
        const all = src.children(dir).filter((k) => !k.isDir && /\.pf$/i.test(k.name)).sort((a, b) => (b.allocated ? 1 : 0) - (a.allocated ? 1 : 0));
        const list = all.slice(0, PF_FILES_MAX);
        const seen = new Set();
        const problems = [];
        let n = 0, nDel = 0, delBad = 0;
        for (const k of list) {
            ctx.cancel && ctx.cancel();
            let r = null, buf = null;
            try { buf = await src.readAll(k, PF_READ_MAX); r = parsePrefetch(buf); } catch (x) {
                if (k.allocated) problems.push(k.path + ': ' + ((x && x.message) || String(x)));
                else delBad++;
                continue;
            }
            const lc = k.name.toLowerCase();
            const locator = seen.has(lc) ? k.name + ' (' + (k.allocated ? '' : 'deleted ') + 'entry ' + (k.entryRef || k.id) + ')' : k.name;
            seen.add(lc);
            const at = (off) => k.path + (r.compressed ? ' (decompressed data)' : '') + ' offset ' + off;
            const cands = programCandidates(r);
            const prog = cands[0] || null;
            const place = prog ? onImage(ctx, r, prog.name) : null;
            const np = pfNameParts(k.name);
            const last = r.lastRuns.length ? ftTime(r.lastRuns[0].ft) : null;
            const fields = [
                F('Executable name (as stored)', r.exeName, at(16), r.exeName && r.exeName.length >= 29 ? { note: 'The Prefetch header keeps at most 29 characters of the name.' } : null),
                prog ? F('Program path (as stored)', prog.name, k.path + ' (files referenced: the entry with the executable name)',
                    cands.length > 1 ? { note: `${cands.length} files referenced have this name; the first is shown. All are in the raw box.` } : null) : F('Program path', 'No file referenced has the executable name', k.path + ' (files referenced)'),
                place ? F('Program file on this image', place.text, place.src) : null,
                F('Run count (as stored)', r.runCount, r.runCount != null ? at(r.runCountOffset) : null),
            ];
            r.lastRuns.forEach((x, i) => {
                const t = ftTime(x.ft);
                fields.push(FT(i === 0 ? 'Last run' : 'Earlier run (slot ' + x.slot + ')', t, at(x.offset), t ? null : { note: 'Raw value ' + x.ft.raw + ' is not a time VIPER can read' }));
            });
            if (!r.lastRuns.length) fields.push(F('Run times', r.info && r.info.size ? 'None stored (all zero)' : 'Not read (unknown layout)', r.info && r.info.size ? at(84 + 44) : k.path));
            fields.push(
                F('Prefetch hash (header)', r.hashHex, at(76), np && np.hash !== r.hashHex ? { note: `The file name has ${np.hash}, not the hash in the header.` } : null),
                F('Format version', `${r.version} (${r.versionLabel})` + (r.layout ? ' · read as ' + r.layout : ''), at(0)),
                F('Compression', r.compressed ? `MAM, Xpress Huffman (${r.data.length.toLocaleString('en-US')} bytes decompressed${r.mam.hasChecksum ? '; checksum stored ' + r.mam.checksum + ', not checked' : ''})` : 'Not compressed', k.path + ' offset 0'),
                F('Files referenced', r.filesTotal.toLocaleString('en-US') + (r.filesTotal > RAW_FILES_MAX ? ` (first ${RAW_FILES_MAX.toLocaleString('en-US')} in the raw box)` : ' (listed in the raw box)'), at(r.info.namesOffset != null ? r.info.namesOffset : 100)),
            );
            r.volumes.forEach((v) => {
                fields.push(F(`Volume ${v.index}`, `${v.devicePath == null ? '(path not read)' : v.devicePath} · serial ${v.serialText} · ${v.dirsTotal} folder(s) referenced`, at(v.offset)));
                const ct = ftTime(v.created);
                if (ct) fields.push(FT(`Volume ${v.index} created`, ct, at(v.offset + 8)));
            });
            if (r.headerFlags & 1) fields.push(F('Header flags', '0x' + r.headerFlags.toString(16).toUpperCase().padStart(8, '0') + ' (0x01 is documented as a boot Prefetch file)', at(80)));
            if (k.created) fields.push(FT('Prefetch file created', fsTime(ctx, k.created), k.path + ' (file system)'));
            if (k.modified) fields.push(FT('Prefetch file modified', fsTime(ctx, k.modified), k.path + ' (file system)'));
            const notes = r.problems.slice();
            if (r.version <= 23 && r.info && r.info.size) notes.push('This format version stores only the last run time.');
            const files = r.files.slice(0, RAW_FILES_MAX).map((f) => f.name + (f.ref ? `  [MFT entry ${f.ref.entry}, sequence ${f.ref.seq}]` : ''));
            if (r.filesTotal > files.length) files.push(`… ${(r.filesTotal - files.length).toLocaleString('en-US')} more not listed`);
            const dirs = [];
            for (const v of r.volumes) for (const d of v.dirs) dirs.push(d);
            const rec = push(ctx, 'program_run', { entry: k, path: k.path, hive: null }, k.path, locator, {
                title: r.exeName || k.name, cat: 'prefetch',
                cols: { program: prog ? prog.name : r.exeName, count: r.runCount, last, source: 'Prefetch' + (k.allocated ? '' : ' (deleted entry)'), user: null },
                time: last, fields: fields.filter((f) => f && (f.value != null || f.time || f.note)), notes,
                raw: [
                    { file: 'Prefetch header and file information' + (r.compressed ? ' (decompressed)' : ''), path: k.path, line: null, text: hexDump(r.data, 84 + (r.info.size || 0)) },
                    files.length ? { file: 'Files referenced', path: k.path, line: null, text: files.join('\n') } : null,
                    dirs.length ? { file: 'Folders referenced', path: k.path, line: null, text: dirs.join('\n') } : null,
                ],
            });
            if (place && place.entry) rec.links = [{ label: 'Open the program file in File system', entryId: place.entry.id }];
            n++;
            if (!k.allocated) nDel++;
            if (n % 50 === 0) await yieldNow();
        }
        const parts = [`${n} Prefetch file(s) read` + (nDel ? ` (${nDel} from deleted entries)` : '')];
        if (all.length > list.length) parts.push(`only the first ${PF_FILES_MAX} of ${all.length} were read`);
        if (delBad) parts.push(`${delBad} deleted entr${delBad === 1 ? 'y' : 'ies'} could not be read as Prefetch files (the content may have been reused)`);
        if (problems.length) parts.push(`${problems.length} could not be read`);
        if (!all.length) parts[0] = 'The folder has no .pf files' + (en ? '. ' + en.text + ' (' + en.src + ')' : '');
        log.reason = parts.join('; ');
        if (problems.length) ctx.sources.push({ vol: ctx.vol, name: 'Prefetch', path: dir.path, kinds: ['program_run'], status: 'error', reason: problems.slice(0, 20).join('; '), entryId: dir.id, dirty: false, deleted: false });
    }
    readPrefetch.label = 'Prefetch';

    return { readPrefetch, programCandidates };
}

module.exports = { create, PF_DIR, PF_FILES_MAX, RAW_FILES_MAX, ENABLE_TEXT };
