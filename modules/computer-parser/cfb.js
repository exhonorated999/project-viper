/**
 * Computer Parser — read-only OLE Compound File (MS-CFB) reader, pure JavaScript. Used for Jump Lists
 * (*.automaticDestinations-ms). Works on a Buffer already read from the image; never writes.
 *
 *   const cfb = openCfb(buf);            // throws code BAD_CFB when the header or directory cannot be read
 *   cfb.entries                          // [{ id, name, type, typeName, path, start, size, created, modified, offset }]
 *   cfb.streams()                        // stream entries only
 *   cfb.find('DestList')                 // stream by name (any letter case), or null
 *   cfb.read(entry, cap)                 // Buffer of the stream (throws BAD_CFB on a broken sector chain)
 *   cfb.problems                         // [text] — parts that could not be read (the rest still is)
 *
 * Every chain walk is bounded and cycle-checked; nothing is guessed.
 */
'use strict';

const { filetime } = require('./regf');

const SIG = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const ENDOFCHAIN = 0xFFFFFFFE, FREESECT = 0xFFFFFFFF, MAXREG = 0xFFFFFFFA, NOSTREAM = 0xFFFFFFFF;
const TYPES = { 0: 'unused', 1: 'storage', 2: 'stream', 5: 'root' };
const STREAM_CAP = 64 * 1024 * 1024;

function bad(msg) { const e = new Error(msg); e.code = 'BAD_CFB'; return e; }

function openCfb(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 512) throw bad('Too short to be a compound file (' + (buf ? buf.length : 0) + ' bytes).');
    if (!buf.subarray(0, 8).equals(SIG)) throw bad('Not a compound file: the signature at offset 0 is not D0 CF 11 E0 A1 B1 1A E1.');
    const major = buf.readUInt16LE(0x1A);
    const shift = buf.readUInt16LE(0x1E);
    const miniShift = buf.readUInt16LE(0x20);
    if (!((major === 3 && shift === 9) || (major === 4 && shift === 12))) throw bad(`Compound file version ${major} with sector shift ${shift} is not one VIPER reads.`);
    if (miniShift !== 6) throw bad(`Mini sector shift ${miniShift} is not one VIPER reads.`);
    const ss = 1 << shift;
    const header = {
        major, minor: buf.readUInt16LE(0x18), sectorSize: ss, miniSectorSize: 64,
        numFat: buf.readUInt32LE(0x2C), firstDir: buf.readUInt32LE(0x30), cutoff: buf.readUInt32LE(0x38),
        firstMiniFat: buf.readUInt32LE(0x3C), numMiniFat: buf.readUInt32LE(0x40),
        firstDifat: buf.readUInt32LE(0x44), numDifat: buf.readUInt32LE(0x48),
    };
    if (header.cutoff !== 4096) throw bad(`Mini stream cutoff ${header.cutoff} is not the 4096 the format sets.`);
    const problems = [];
    const nSectors = Math.floor((buf.length - ss) / ss) + ((buf.length - ss) % ss ? 1 : 0);
    const secOff = (n) => (n + 1) * ss;
    const sector = (n) => {
        if (n > MAXREG || n >= nSectors) throw bad(`Sector ${n} is past the end of the file.`);
        const o = secOff(n);
        return buf.subarray(o, Math.min(o + ss, buf.length));
    };

    // FAT sector numbers: 109 in the header, then the DIFAT chain
    const fatSecs = [];
    for (let i = 0; i < 109 && fatSecs.length < header.numFat; i++) {
        const s = buf.readUInt32LE(0x4C + i * 4);
        if (s === FREESECT) break;
        fatSecs.push(s);
    }
    let d = header.firstDifat, guard = 0;
    const seenDifat = new Set();
    while (fatSecs.length < header.numFat && d <= MAXREG && guard++ < header.numDifat + 1) {
        if (seenDifat.has(d)) { problems.push('The DIFAT sector chain loops.'); break; }
        seenDifat.add(d);
        let sec;
        try { sec = sector(d); } catch (x) { problems.push('A DIFAT sector is past the end of the file.'); break; }
        const per = ss / 4 - 1;
        for (let i = 0; i < per && fatSecs.length < header.numFat; i++) {
            const s = sec.readUInt32LE(i * 4);
            if (s === FREESECT) continue;
            fatSecs.push(s);
        }
        d = sec.readUInt32LE(ss - 4);
    }
    if (fatSecs.length < header.numFat) problems.push(`The header lists ${header.numFat} FAT sectors; ${fatSecs.length} were found.`);
    const fat = new Uint32Array(fatSecs.length * (ss / 4));
    fatSecs.forEach((s, i) => {
        let sec;
        try { sec = sector(s); } catch (x) { problems.push(`FAT sector ${s} is past the end of the file.`); fat.fill(FREESECT, i * (ss / 4), (i + 1) * (ss / 4)); return; }
        for (let j = 0; j < ss / 4; j++) fat[i * (ss / 4) + j] = j * 4 + 4 <= sec.length ? sec.readUInt32LE(j * 4) : FREESECT;
    });

    /** Sector numbers of a chain (bounded, cycle-checked). */
    function chain(start, table, limit, what) {
        const out = [];
        const seen = new Set();
        let s = start;
        while (s !== ENDOFCHAIN) {
            if (s > MAXREG) throw bad(`The ${what} chain has a free or special sector where a data sector should be.`);
            if (s >= table.length) throw bad(`The ${what} chain points past the end of its table.`);
            if (seen.has(s)) throw bad(`The ${what} chain loops.`);
            if (out.length >= limit) throw bad(`The ${what} chain is longer than the size it should have.`);
            seen.add(s);
            out.push(s);
            s = table[s];
        }
        return out;
    }
    const maxSectors = nSectors + 1;
    const readChain = (start, size) => {
        const secs = chain(start, fat, maxSectors, 'sector');
        const parts = secs.map((s) => sector(s));
        const all = Buffer.concat(parts);
        if (size != null && all.length < size) throw bad(`The sector chain holds ${all.length} bytes; the stream size is ${size}.`);
        return size != null ? all.subarray(0, size) : all;
    };

    // directory
    let dirBuf;
    try { dirBuf = readChain(header.firstDir, null); } catch (x) { throw bad('The directory could not be read: ' + x.message); }
    const entries = [];
    for (let i = 0; i * 128 + 128 <= dirBuf.length; i++) {
        const o = i * 128;
        const type = dirBuf[o + 0x42];
        const nl = dirBuf.readUInt16LE(o + 0x40);
        const name = nl >= 2 && nl <= 64 ? dirBuf.toString('utf16le', o, o + nl - 2) : '';
        const sizeLo = dirBuf.readUInt32LE(o + 0x78), sizeHi = dirBuf.readUInt32LE(o + 0x7C);
        entries.push({
            id: i, name, type, typeName: TYPES[type] || 'unknown (' + type + ')',
            left: dirBuf.readUInt32LE(o + 0x44), right: dirBuf.readUInt32LE(o + 0x48), child: dirBuf.readUInt32LE(o + 0x4C),
            created: filetime(dirBuf, o + 0x64), modified: filetime(dirBuf, o + 0x6C),
            start: dirBuf.readUInt32LE(o + 0x74), size: major === 3 ? sizeLo : sizeHi * 0x100000000 + sizeLo,
            path: null, offset: o,
        });
    }
    const root = entries[0];
    if (!root || root.type !== 5) throw bad('The first directory entry is not the root entry.');
    root.path = '';

    // paths: walk the sibling trees under each storage (bounded, cycle-checked)
    const visited = new Set([0]);
    const stack = [[root, '']];
    while (stack.length) {
        const [parent, base] = stack.pop();
        const todo = [parent.child];
        while (todo.length) {
            const id = todo.pop();
            if (id === NOSTREAM) continue;
            const e = entries[id];
            if (!e || visited.has(id)) { problems.push(`Directory entry ${id} is ${e ? 'reached twice' : 'past the end of the directory'}.`); continue; }
            visited.add(id);
            e.path = base ? base + '/' + e.name : e.name;
            todo.push(e.left, e.right);
            if (e.type === 1) stack.push([e, e.path]);
        }
    }
    const unreached = entries.filter((e) => e.type === 2 && e.path == null).length;
    if (unreached) problems.push(`${unreached} stream entr${unreached === 1 ? 'y is' : 'ies are'} not linked from the directory tree and ${unreached === 1 ? 'was' : 'were'} not read.`);

    // mini stream + mini FAT (read lazily)
    let mini = null;
    function miniParts() {
        if (mini) return mini;
        const ms = root.size ? readChain(root.start, root.size) : Buffer.alloc(0);
        const mfBuf = header.numMiniFat ? readChain(header.firstMiniFat, null) : Buffer.alloc(0);
        const mf = new Uint32Array(Math.floor(mfBuf.length / 4));
        for (let i = 0; i < mf.length; i++) mf[i] = mfBuf.readUInt32LE(i * 4);
        mini = { ms, mf };
        return mini;
    }

    function read(e, cap) {
        if (!e || e.type !== 2) throw bad('Not a stream.');
        const limit = cap || STREAM_CAP;
        if (e.size > limit) throw bad(`Stream ${e.name} is ${e.size} bytes, over the ${limit} byte limit.`);
        if (e.size === 0) return Buffer.alloc(0);
        if (e.size < header.cutoff) {
            const { ms, mf } = miniParts();
            const secs = chain(e.start, mf, Math.ceil(e.size / 64) + 1, 'mini sector');
            const parts = secs.map((s) => {
                if ((s + 1) * 64 > ms.length) throw bad(`Mini sector ${s} is past the end of the mini stream.`);
                return ms.subarray(s * 64, s * 64 + 64);
            });
            const all = Buffer.concat(parts);
            if (all.length < e.size) throw bad(`The mini sector chain holds ${all.length} bytes; the stream size is ${e.size}.`);
            return all.subarray(0, e.size);
        }
        return readChain(e.start, e.size);
    }

    const live = entries.filter((e) => e.path != null && e.id !== 0);
    return {
        header, entries: live, problems,
        streams: () => live.filter((e) => e.type === 2),
        find: (name) => live.find((e) => e.type === 2 && e.name.toLowerCase() === String(name).toLowerCase()) || null,
        read,
    };
}

module.exports = { openCfb, SIG, ENDOFCHAIN, FREESECT, NOSTREAM };
