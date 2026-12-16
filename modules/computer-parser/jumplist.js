/**
 * Computer Parser — Windows Jump List parsing, pure JavaScript (no file system access).
 *
 *   parseAutomatic(buf)   // *.automaticDestinations-ms → { cfb, destList, items:[{ stream, entry, lnk, lnkBuf, problem }], problems }
 *   parseDestList(buf)    // the DestList stream → { version, count, pinned, lastEntry, entries:[…], problems }
 *   parseCustom(buf)      // *.customDestinations-ms → { items:[{ offset, end, lnk, lnkBuf, problem }], problems }
 *   appIdOf(fileName)     // the AppID part of a jump list file name, or null
 *
 * DestList layouts: version 1 (Windows 7 / 8) and versions 3 and 4 (Windows 10 / 11). Another version
 * is reported, not guessed at. Times are FILETIME (UTC) as stored. Values come back with their offsets.
 */
'use strict';

const { openCfb } = require('./cfb');
const { parseLnk, guidAt, uuidV1, LNK_CLSID } = require('./lnk');
const { filetime } = require('./regf');

const LNK_HEAD = (() => {
    const b = Buffer.alloc(20);
    b.writeUInt32LE(0x4C, 0);
    const h = LNK_CLSID.replace(/-/g, '');
    const g = Buffer.from(h, 'hex');
    b.writeUInt32LE(g.readUInt32BE(0), 4); b.writeUInt16LE(g.readUInt16BE(4), 8); b.writeUInt16LE(g.readUInt16BE(6), 10);
    g.copy(b, 12, 8, 16);
    return b;
})();
const CUSTOM_FOOTER = 0xBABFFBAB;
const MAX_ENTRIES = 10000;

function bad(msg) { const e = new Error(msg); e.code = 'BAD_JUMPLIST'; return e; }

function appIdOf(name) {
    const m = /^([0-9a-f]{16})\.(automatic|custom)Destinations-ms$/i.exec(String(name || ''));
    return m ? m[1].toLowerCase() : null;
}

function asciiz(b, s, e) {
    let z = s;
    while (z < e && b[z] !== 0) z++;
    return b.toString('latin1', s, z) || null;
}

/**
 * DestList stream → entries with offsets. A 0-byte DestList is an empty jump list.
 * opts.streams: Set of entry numbers that have a shortcut stream in the same file.
 */
function parseDestList(b, opts) {
    if (!Buffer.isBuffer(b)) throw bad('No DestList data.');
    if (b.length === 0) return { version: null, count: 0, pinned: 0, lastEntry: null, actions: null, entries: [], problems: [], notes: [], layout: null, empty: true };
    if (b.length < 32) throw bad('The DestList stream is too short to hold its 32-byte header.');
    const version = b.readUInt32LE(0);
    const out = {
        version, count: b.readUInt32LE(4), pinned: b.readUInt32LE(8),
        lastEntry: b.readUInt32LE(16), actions: Number(b.readBigUInt64LE(24)),
        entries: [], problems: [], notes: [], layout: version === 1 ? 1 : version >= 2 && version <= 64 ? 3 : null,
    };
    if (!out.layout) { out.problems.push(`DestList version ${version} is not one VIPER reads; its entries were not read.`); return out; }
    if (version > 4) out.notes.push(`DestList version ${version} is newer than the versions publicly documented (1 to 4). VIPER read it with the entry layout of version 2 and later.`);
    const fixed = out.layout === 1 ? 114 : 130;
    const streams = opts && opts.streams;   // Set of entry numbers that have a shortcut stream (used to find the next entry after extra data)
    const plausible = (q) => {
        if (q + 130 + 4 > b.length) return false;
        const en = b.readUInt32LE(q + 88);
        if (streams ? !streams.has(en) : (en === 0 || (out.lastEntry && en > out.lastEntry))) return false;
        const t = filetime(b, q + 100);
        // real DestLists hold entries whose last-used FILETIME is exactly zero; accept that, but no other out-of-range value
        const zero = t && t.raw === '0x0000000000000000';
        if (!zero && (!t || t.ms == null || t.ms < Date.UTC(1990, 0) || t.ms > Date.UTC(2200, 0))) return false;
        const pin = b.readInt32LE(q + 108);
        if (pin < -1 || pin > 100000) return false;
        const L = b.readUInt16LE(q + 128);
        if (!L || q + 130 + L * 2 + 4 > b.length) return false;
        return b.toString('utf16le', q + 130, q + 130 + L * 2).indexOf('\0') < 0;
    };
    let p = 32;
    while (p < b.length && out.entries.length < Math.min(out.count, MAX_ENTRIES)) {
        if (p + fixed > b.length) { out.problems.push(`DestList entry ${out.entries.length + 1} at offset ${p} runs past the end of the stream.`); break; }
        const lenAt = out.layout === 1 ? p + 112 : p + 128;
        const chars = b.readUInt16LE(lenAt);
        const pathAt = lenAt + 2;
        const pathEnd = pathAt + chars * 2;
        let end = pathEnd + (out.layout === 3 ? 4 : 0);
        if (end > b.length) { out.problems.push(`The path of DestList entry ${out.entries.length + 1} at offset ${p} runs past the end of the stream.`); break; }
        let extra = null, lost = false;
        if (out.layout === 3 && b.readUInt32LE(pathEnd) !== 0) {
            // version 6 and later: some entries carry more data after the path; its layout is not documented
            const isLast = out.entries.length + 1 >= out.count;
            let next = null;
            if (!isLast) for (let q = end; q + 134 <= b.length && q < end + 4 * 1024 * 1024; q++) if (plausible(q)) { next = q; break; }
            const stop = next != null ? next : isLast ? b.length : null;
            if (stop == null) lost = true;
            else if (stop !== end) { extra = { offset: pathEnd, size: stop - pathEnd, first: b.readUInt32LE(pathEnd) }; end = stop; }
        }
        const fileId = guidAt(b, p + 24), birthFile = guidAt(b, p + 56);
        out.entries.push({
            offset: p, end, extra,
            checksum: b.subarray(p, p + 8).toString('hex').toUpperCase(),
            volumeId: guidAt(b, p + 8), fileId, birthVolumeId: guidAt(b, p + 40), birthFileId: birthFile,
            fileUuid: uuidV1(fileId), birthUuid: uuidV1(birthFile),
            host: asciiz(b, p + 72, p + 88),
            entryNumber: b.readUInt32LE(p + 88),
            lastUsed: filetime(b, p + 100),
            pin: b.readInt32LE(p + 108),
            count: out.layout === 3 ? b.readUInt32LE(p + 116) : null,
            path: b.toString('utf16le', pathAt, pathEnd),
            pathOffset: pathAt,
        });
        if (lost) { out.problems.push(`DestList entry ${out.entries.length} at offset ${p} has more data after its path, and VIPER could not find where the next entry starts; the rest of the DestList was not read.`); break; }
        p = end;
    }
    if (out.entries.length < out.count && !out.problems.length) out.problems.push(`The DestList header lists ${out.count} entries; ${out.entries.length} were read.`);
    const nx = out.entries.filter((e) => e.extra).length;
    if (nx) out.notes.push(`${nx} DestList ${nx === 1 ? 'entry has' : 'entries have'} more data after the path. Its layout is not publicly documented; VIPER skipped it (it is in the raw entry) and found the next entry by checking its entry number, time, pin value and path.`);
    return out;
}

/**
 * *.automaticDestinations-ms → DestList + one shortcut per hex-numbered stream. Throws only when the compound
 * file cannot be opened. problems = parts that could not be read; notes = facts about the file (no DestList,
 * streams VIPER does not read, a newer DestList version).
 */
function parseAutomatic(buf) {
    const cfb = openCfb(buf);
    const out = { cfb, destList: null, destListEntry: null, destListBuf: null, items: [], problems: cfb.problems.slice(), notes: [], otherStreams: [] };
    const dl = cfb.find('DestList');
    out.destListEntry = dl;
    const byName = new Map();
    for (const s of cfb.streams()) {
        if (s.name.toLowerCase() === 'destlist') continue;
        const key = /^[0-9a-f]{1,8}$/i.test(s.name) && !s.path.includes('/') ? parseInt(s.name, 16).toString(16) : null;
        if (key != null && !byName.has(key)) byName.set(key, s);
        else out.otherStreams.push(s.path);
    }
    if (!dl) out.notes.push('This file has no DestList stream, so its items have no last-used time or pin state.');
    else {
        try {
            out.destListBuf = cfb.read(dl);
            out.destList = parseDestList(out.destListBuf, { streams: new Set([...byName.keys()].map((k) => parseInt(k, 16))) });
            out.problems.push(...out.destList.problems);
            out.notes.push(...out.destList.notes);
        } catch (x) { out.problems.push('DestList could not be read: ' + ((x && x.message) || x)); }
    }
    if (out.otherStreams.length) out.notes.push('Streams VIPER does not read: ' + out.otherStreams.slice(0, 10).join(', ') + (out.otherStreams.length > 10 ? ` and ${out.otherStreams.length - 10} more` : '') + '.');
    const used = new Set();
    const one = (stream, entry) => {
        const it = { stream, entry, lnk: null, lnkBuf: null, problem: null };
        if (stream) {
            try { it.lnkBuf = cfb.read(stream); it.lnk = parseLnk(it.lnkBuf); } catch (x) { it.problem = (x && x.message) || String(x); }
        }
        out.items.push(it);
    };
    for (const e of (out.destList ? out.destList.entries : [])) {
        const name = e.entryNumber.toString(16);
        const s = byName.get(name) || null;
        if (s && !used.has(name)) { used.add(name); one(s, e); } else one(null, e);
    }
    const dle = out.destList ? out.destList.entries.length : 0;
    if (out.destList && out.destList.version > 4 && dle && used.size < dle / 2) {
        out.problems.push(`Only ${used.size} of ${dle} DestList entries point at a shortcut stream in this file; the version ${out.destList.version} layout may differ from the one VIPER used.`);
    }
    for (const [name, s] of byName) if (!used.has(name)) one(s, null);
    return out;
}

/** *.customDestinations-ms → every embedded shortcut, found by its header. */
function parseCustom(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 12) throw bad('Too short to be a custom destinations file.');
    const out = { version: buf.readUInt32LE(0), items: [], problems: [], footer: null };
    const offs = [];
    let i = buf.indexOf(LNK_HEAD, 0);
    while (i >= 0 && offs.length < MAX_ENTRIES) { offs.push(i); i = buf.indexOf(LNK_HEAD, i + 4); }
    if (buf.length >= 4 && buf.readUInt32LE(buf.length - 4) === CUSTOM_FOOTER) out.footer = buf.length - 4;
    else out.problems.push('The file does not end with the custom destinations footer (AB FB BF BA); it may be cut short.');
    offs.forEach((o, k) => {
        const stop = k + 1 < offs.length ? offs[k + 1] : out.footer != null ? out.footer : buf.length;
        const slice = buf.subarray(o, stop);
        const it = { offset: o, end: stop, lnk: null, lnkBuf: null, problem: null };
        try { it.lnk = parseLnk(slice); it.lnkBuf = slice.subarray(0, it.lnk.end || slice.length); } catch (x) { it.problem = (x && x.message) || String(x); it.lnkBuf = slice; }
        out.items.push(it);
    });
    if (!offs.length) out.problems.push('No shortcut was found in this file.');
    return out;
}

module.exports = { parseAutomatic, parseDestList, parseCustom, appIdOf, LNK_HEAD, CUSTOM_FOOTER };
