/**
 * Media EXIF reader — the tags shown when a picture is opened in the
 * Mobile Parser gallery.
 *
 *   - values come back exactly as stored (dates are NOT shifted by the
 *     machine's time zone, codes are NOT translated);
 *   - the decimal GPS pair is worked out from the stored D/M/S + reference;
 *   - exifr's own computed latitude/longitude are not listed as tags;
 *   - files with no EXIF say "none", never invent values;
 *   - only pictures are read; videos are "not parsed";
 *   - the IPC reads at most READ_CAP bytes out of the dump, by id only;
 *   - the media.json index is cached, but an encrypted index stays behind
 *     the Field Security lock.
 *
 * Synthetic picture only — no real phone data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\media-exif.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..', '..');
const JSZip = require(path.join(ROOT, 'node_modules', 'jszip'));
const MX = require(path.join(ROOT, 'modules', 'cellebrite', 'media-exif'));
const CbMain = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-main'));
const I = CbMain._internals;

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

// ── A tiny little-endian TIFF/EXIF block built by hand ─────────────────
// entries: {tag, type: 2 ASCII | 3 SHORT | 4 LONG | 5 RATIONAL, value, ptr?: ifdIndex}
function buildTiff(ifds) {
    const SZ = { 2: 1, 3: 2, 4: 4, 5: 4 };   // RATIONAL: value lists num,den pairs → 4 bytes per number
    const bytesOf = (e) => e.type === 2 ? Buffer.byteLength(e.value, 'latin1') + 1
        : (Array.isArray(e.value) ? e.value.length : 1) * SZ[e.type];
    const dataSize = (ifd) => ifd.reduce((n, e) => { const b = bytesOf(e); return n + (b > 4 ? b + (b % 2) : 0); }, 0);
    const offs = []; let off = 8;
    for (const ifd of ifds) { offs.push(off); off += 2 + 12 * ifd.length + 4 + dataSize(ifd); }
    const buf = Buffer.alloc(off);
    buf.write('II', 0, 'latin1'); buf.writeUInt16LE(42, 2); buf.writeUInt32LE(8, 4);
    ifds.forEach((ifd, i) => {
        let p = offs[i];
        let data = p + 2 + 12 * ifd.length + 4;
        buf.writeUInt16LE(ifd.length, p); p += 2;
        for (const e of ifd) {
            const vals = e.ptr != null ? [offs[e.ptr]] : (Array.isArray(e.value) ? e.value : [e.value]);
            const n = e.type === 2 ? bytesOf(e) : (e.type === 5 ? vals.length / 2 : vals.length);
            buf.writeUInt16LE(e.tag, p); buf.writeUInt16LE(e.type, p + 2); buf.writeUInt32LE(n, p + 4);
            const b = bytesOf(e.ptr != null ? { type: 4, value: 0 } : e);
            let w = p + 8;
            if (b > 4) { buf.writeUInt32LE(data, p + 8); w = data; data += b + (b % 2); }
            if (e.type === 2) buf.write(e.value + '\0', w, 'latin1');
            else for (const v of vals) {
                if (e.type === 3) { buf.writeUInt16LE(v, w); w += 2; }
                else { buf.writeUInt32LE(v, w); w += 4; }
            }
            p += 12;
        }
        buf.writeUInt32LE(0, p);
    });
    return buf;
}
function jpegWith(tiff) {
    const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const len = Buffer.alloc(2); len.writeUInt16BE(app1Body.length + 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), len, app1Body, Buffer.from([0xff, 0xd9])]);
}

const TIFF = buildTiff([
    [   // IFD0
        { tag: 0x010f, type: 2, value: 'Acme' },
        { tag: 0x0110, type: 2, value: 'Phone X' },
        { tag: 0x0112, type: 3, value: 6 },
        { tag: 0x0132, type: 2, value: '2024:03:06 08:00:00' },
        { tag: 0x8769, type: 4, ptr: 1 },
        { tag: 0x8825, type: 4, ptr: 2 },
    ],
    [   // Exif IFD
        { tag: 0x9003, type: 2, value: '2024:03:05 14:22:10' },
        { tag: 0x9011, type: 2, value: '-07:00' },
        { tag: 0x829d, type: 5, value: [18, 10] },
    ],
    [   // GPS IFD: 39° 30' 36" N, 104° 45' 0" W
        { tag: 0x0001, type: 2, value: 'N' },
        { tag: 0x0002, type: 5, value: [39, 1, 30, 1, 36, 1] },
        { tag: 0x0003, type: 2, value: 'W' },
        { tag: 0x0004, type: 5, value: [104, 1, 45, 1, 0, 1] },
    ],
]);
const JPEG = jpegWith(TIFF);
const tagOf = (res, name) => { for (const g of res.groups || []) for (const t of g.tags) if (t[0] === name) return t[1]; return undefined; };

(async () => {
    console.log('\n[which files are read]');
    ok('a JPEG by MIME type', MX.canRead({ mime: 'image/jpeg' }));
    ok('a HEIC by extension when there is no MIME', MX.canRead({ filename: 'IMG_0001.HEIC' }));
    ok('a PNG by extension', MX.canRead({ filename: 'a.png' }));
    ok('a video is not read', !MX.canRead({ mime: 'video/mp4', filename: 'a.mp4' }));
    ok('a .mov with no MIME is not read', !MX.canRead({ filename: 'clip.mov' }));
    ok('nothing at all is not read', !MX.canRead(null) && !MX.canRead({}));
    ok('the read cap is 4 MB', MX.READ_CAP === 4 * 1024 * 1024);

    console.log('\n[tags, as stored]');
    const r = await MX.readTags(JPEG, { truncated: false });
    ok('state is read', r.state === 'read', r);
    ok('camera make and model', tagOf(r, 'Make') === 'Acme' && tagOf(r, 'Model') === 'Phone X', r.groups);
    ok('DateTimeOriginal is the exact stored text (no time-zone shift)', tagOf(r, 'DateTimeOriginal') === '2024:03:05 14:22:10', tagOf(r, 'DateTimeOriginal'));
    ok('OffsetTimeOriginal kept', tagOf(r, 'OffsetTimeOriginal') === '-07:00');
    ok('ModifyDate kept as stored', tagOf(r, 'ModifyDate') === '2024:03:06 08:00:00');
    ok('Orientation is the stored code, not translated', tagOf(r, 'Orientation') === '6', tagOf(r, 'Orientation'));
    ok('groups are labelled, main image first', r.groups[0].id === 'ifd0' && /IFD0/.test(r.groups[0].label));
    ok('GPS as stored is listed (reference letters)', tagOf(r, 'GPSLatitudeRef') === 'N' && tagOf(r, 'GPSLongitudeRef') === 'W');
    ok("exifr's computed latitude/longitude are not listed as tags", tagOf(r, 'latitude') === undefined && tagOf(r, 'longitude') === undefined);
    ok('decimal GPS worked out from D/M/S + ref', r.gps && Math.abs(r.gps.lat - 39.51) < 1e-9 && Math.abs(r.gps.lon + 104.75) < 1e-9, r.gps);
    ok('bytesRead / truncated reported', r.bytesRead === JPEG.length && r.truncated === false);

    console.log('\n[honest absence]');
    const none = await MX.readTags(Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(500, 7), Buffer.from([0xff, 0xd9])]));
    ok('a JPEG with no EXIF: none, no tags, no GPS', none.state === 'none' && none.groups.length === 0 && none.gps === null, none);
    const junk = await MX.readTags(Buffer.from('this is not a picture at all'));
    ok('bytes that are not a picture: none (or a reader error), never invented tags', (junk.state === 'none' || junk.state === 'error') && junk.groups.length === 0, junk);
    const empty = await MX.readTags(Buffer.alloc(0));
    ok('no bytes: none', empty.state === 'none');
    const cut = await MX.readTags(JPEG.subarray(0, 20), { truncated: true });
    ok('a cut-off file reports truncated, and invents nothing', cut.truncated === true && cut.groups.length === 0, cut);

    console.log('\n[helpers]');
    ok('S and W are negative', MX.dmsToDecimal([10, 30, 0], 'S') === -10.5 && MX.dmsToDecimal([1, 0, 0], 'w') === -1);
    ok('bad D/M/S gives null', MX.dmsToDecimal(['x'], 'N') === null && MX.dmsToDecimal(null) === null);
    ok('binary is described, not dumped', MX.valueText(Buffer.alloc(12)) === '(binary, 12 bytes)');
    ok('very long values are cut and say so', /cut for display/.test(MX.valueText('a'.repeat(400))) && MX.valueText('a'.repeat(400)).startsWith('a'.repeat(300)));
    ok('trailing NULs trimmed', MX.valueText('Acme\0\0') === 'Acme');

    console.log('\n[the IPC handler + media.json cache]');
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-mx-'));
    const oldCwd = process.cwd();
    const BIG = Buffer.concat([JPEG.subarray(0, JPEG.length - 2), Buffer.alloc(MX.READ_CAP + 200000, 0x41), Buffer.from([0xff, 0xd9])]);
    const z = new JSZip();
    z.file('Dump/DCIM/IMG_0001.jpg', JPEG, { compression: 'DEFLATE' });
    z.file('Dump/DCIM/IMG_0002.jpg', BIG, { compression: 'DEFLATE' });
    z.file('Dump/DCIM/VID_0001.mp4', Buffer.alloc(3000, 1), { compression: 'STORE' });
    const zipPath = path.join(work, 'Phone.zip');
    fs.writeFileSync(zipPath, await z.generateAsync({ type: 'nodebuffer' }));
    const it = (id, name, extra) => Object.assign({ id, type: 'image', mime: 'image/jpeg', filename: path.basename(name), rawEntryName: name, entryPath: name, sourceZip: zipPath }, extra);
    const items = [
        it('m_a', 'Dump/DCIM/IMG_0001.jpg', { size: JPEG.length }),
        it('m_b', 'Dump/DCIM/IMG_0002.jpg', { size: BIG.length }),
        it('m_v', 'Dump/DCIM/VID_0001.mp4', { type: 'video', mime: 'video/mp4', size: 3000 }),
    ];
    process.chdir(work);
    try {
        const impDir = path.join('cases', 'T-1', 'Cellebrite', 'cb_1');
        fs.mkdirSync(path.join(impDir, 'parsed'), { recursive: true });
        const mj = path.join(impDir, 'parsed', 'media.json');
        fs.writeFileSync(mj, JSON.stringify({ items }));
        const H = {};
        CbMain.registerIpc({ handle: (name, fn) => { H[name] = fn; } });
        ok('the EXIF handler is registered', typeof H['cellebrite-media-exif'] === 'function');
        const q = (mediaId) => H['cellebrite-media-exif']({}, { caseNumber: 'T-1', importId: 'cb_1', mediaId });
        const a = await q('m_a');
        ok('a picture: tags read from the dump', a.success && a.state === 'read' && tagOf(a, 'DateTimeOriginal') === '2024:03:05 14:22:10' && a.truncated === false, a);
        const b = await q('m_b');
        ok('a large picture: only the first 4 MB are read, and it says so', b.success && b.bytesRead === MX.READ_CAP && b.truncated === true && tagOf(b, 'Make') === 'Acme', { s: b.state, n: b.bytesRead, t: b.truncated });
        const v = await q('m_v');
        ok('a video: not parsed, with a reason', v.success && v.state === 'not-parsed' && /pictures only/.test(v.reason), v);
        const u = await q('nope');
        ok('an unknown id is refused', u.success === false && /not found/.test(u.error));
        const nobody = await H['cellebrite-media-exif']({}, {});
        ok('no ids: refused', nobody.success === false);

        // Cache: a second lookup does not re-read the file.
        const realRead = fs.readFileSync;
        let reads = 0;
        fs.readFileSync = function (p, ...rest) { if (String(p).endsWith('media.json')) reads++; return realRead.call(fs, p, ...rest); };
        try {
            I._mediaIndexCache.clear();
            I._loadMediaItem('T-1', 'cb_1', 'm_a'); I._loadMediaItem('T-1', 'cb_1', 'm_b'); I._loadMediaItem('T-1', 'cb_1', 'm_v');
            ok('three lookups read media.json once', reads === 1, reads);
            fs.writeFileSync(mj, JSON.stringify({ items: items.slice(0, 1).concat([it('m_new', 'Dump/DCIM/IMG_0001.jpg', { size: JPEG.length })]) }));
            fs.utimesSync(mj, new Date(), new Date(Date.now() + 4000));
            const fresh = I._loadMediaItem('T-1', 'cb_1', 'm_new');
            ok('a changed media.json is read again', fresh.ok && reads === 2, reads);
        } finally { fs.readFileSync = realRead; }

        // Encrypted index: cached copy is not served while Field Security is locked.
        let unlocked = true;
        I.setSecurityManager({ isUnlocked: () => unlocked, decryptBuffer: (buf) => buf.subarray(6) });
        try {
            fs.writeFileSync(mj, Buffer.concat([Buffer.from('VIPENC'), Buffer.from(JSON.stringify({ items }))]));
            fs.utimesSync(mj, new Date(), new Date(Date.now() + 8000));
            const e1 = I._loadMediaItem('T-1', 'cb_1', 'm_a');
            ok('encrypted index readable while unlocked', e1.ok);
            unlocked = false;
            const e2 = I._loadMediaItem('T-1', 'cb_1', 'm_a');
            ok('…and refused (locked) from the cache once locked', !e2.ok && e2.locked === true, e2);
            const e3 = await q('m_a');
            ok('the EXIF handler reports locked', e3.success === false && e3.locked === true);
        } finally { I.setSecurityManager(null); }

        let many = 0;
        for (let i = 0; i < 4; i++) {
            const d = path.join('cases', 'T-1', 'Cellebrite', 'cb_x' + i, 'parsed');
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, 'media.json'), JSON.stringify({ items }));
            if (I._loadMediaItem('T-1', 'cb_x' + i, 'm_a').ok) many++;
        }
        ok('the cache holds at most two indexes', many === 4 && I._mediaIndexCache.size === 2, I._mediaIndexCache.size);
    } finally {
        I._closeDumpReaders();
        process.chdir(oldCwd);
        await new Promise(r => setTimeout(r, 30));
        try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {}
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
