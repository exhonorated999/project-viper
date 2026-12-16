/**
 * Computer Parser — shared test helper: a small synthetic disk with pictures,
 * a video and other files for the media / hash-set tests. Every byte is made
 * up here (example data only): the "camera" is ExampleCam and the GPS point
 * is a made-up place. Not a test file by itself.
 *
 * 4 MiB MBR disk, one FAT16 partition at LBA 2048. Root folder:
 *   PHOTO1.JPG   JPEG with EXIF (Make, Model, DateTimeOriginal, GPS)
 *   PICS\COPY.JPG  the same bytes as PHOTO1.JPG (same hash, other path)
 *   PIC.PNG      PNG (no EXIF)
 *   CLIP.AVI     AVI video
 *   SONG.M4A     MP4 container with an audio extension (not listed as video)
 *   KNOWN.DLL    "known software" (put in the test NSRL)
 *   OLD.JPG      deleted JPEG, clusters free (recovered)
 *   THUMBS.DB    thumbnail cache (found by name)
 *   NOTE.TXT     text
 */
'use strict';
const { MiB, mbrEntry, buildFat, sn, dent } = require('./_fat-image');

const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const rat = (...pairs) => Buffer.concat(pairs.map(([n, d]) => Buffer.concat([u32(n), u32(d)])));
const ascii = (s) => Buffer.from(s + '\0', 'latin1');

/** One little-endian TIFF IFD at `start`; values > 4 bytes go right after it. entries: [tag, type, count, valueBuf]. */
function ifd(start, entries) {
    const n = entries.length;
    let dataOff = start + 2 + 12 * n + 4;
    const head = [u16(n)], data = [];
    for (const [tag, type, count, val] of entries) {
        head.push(u16(tag), u16(type), u32(count));
        if (val.length <= 4) { const v = Buffer.alloc(4); val.copy(v); head.push(v); }
        else {
            head.push(u32(dataOff));
            const padded = val.length % 2 ? Buffer.concat([val, Buffer.alloc(1)]) : val;
            data.push(padded); dataOff += padded.length;
        }
    }
    head.push(u32(0));
    return Buffer.concat(head.concat(data));
}

/** JPEG with an EXIF block: ExampleCam / Example Model 1 / 2024:05:06 10:30:20 / 39°44'0" N 104°59'0" W (made up). */
function exifJpeg(extra) {
    const ifd0Entries = (exifPtr, gpsPtr) => [
        [0x010F, 2, 11, ascii('ExampleCam')],
        [0x0110, 2, 16, ascii('Example Model 1')],
        [0x8769, 4, 1, u32(exifPtr)],
        [0x8825, 4, 1, u32(gpsPtr)],
    ];
    const size0 = ifd(8, ifd0Entries(0, 0)).length;
    const exifStart = 8 + size0;
    const exifEntries = [[0x9003, 2, 20, ascii('2024:05:06 10:30:20')]];
    const exifBuf = ifd(exifStart, exifEntries);
    const gpsStart = exifStart + exifBuf.length;
    const gpsBuf = ifd(gpsStart, [
        [0x0001, 2, 2, ascii('N')],
        [0x0002, 5, 3, rat([39, 1], [44, 1], [0, 1])],
        [0x0003, 2, 2, ascii('W')],
        [0x0004, 5, 3, rat([104, 1], [59, 1], [0, 1])],
    ]);
    const tiff = Buffer.concat([Buffer.from('II*\0', 'latin1'), u32(8), ifd(8, ifd0Entries(exifStart, gpsStart)), exifBuf, gpsBuf]);
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
    const app1 = Buffer.concat([Buffer.from([0xFF, 0xE1]), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
    return Buffer.concat([Buffer.from([0xFF, 0xD8]), app1, Buffer.from(extra || 'example picture data', 'latin1'), Buffer.from([0xFF, 0xD9])]);
}
const plainJpeg = (s) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]), Buffer.from('JFIF\0' + s, 'latin1'), Buffer.from([0xFF, 0xD9])]);
const PNG = Buffer.concat([Buffer.from('89504E470D0A1A0A0000000D49484452', 'hex'), Buffer.from('example png data', 'latin1')]);
const AVI = Buffer.concat([Buffer.from('RIFF', 'latin1'), u32(100), Buffer.from('AVI LIST example video data', 'latin1')]);
const M4A = Buffer.concat([u32(0x18), Buffer.from('ftypM4A \0\0\0\0M4A mp42isom example audio', 'latin1')]);
const DLL = Buffer.concat([Buffer.from('MZ', 'latin1'), Buffer.from(' example known software file '.repeat(4), 'latin1')]);
const THUMBS = Buffer.from('example thumbnail cache bytes', 'latin1');
const NOTE = Buffer.from('example note\r\n', 'latin1');

function makeMediaDisk() {
    const f = buildFat('FAT16', 5000);       // ≥ 4085 clusters, or it reads as FAT12
    const { buf, setFat, cOff, rootOff, EOF } = f;
    const photo = exifJpeg();
    const files = {
        'PHOTO1.JPG': photo, 'COPY.JPG': photo, 'PIC.PNG': PNG, 'CLIP.AVI': AVI, 'SONG.M4A': M4A,
        'KNOWN.DLL': DLL, 'OLD.JPG': plainJpeg('deleted example'), 'THUMBS.DB': THUMBS, 'NOTE.TXT': NOTE,
    };
    let next = 3;
    const place = (b) => {
        const n = Math.max(1, Math.ceil(b.length / 512));
        const first = next;
        for (let i = 0; i < n; i++) b.subarray(i * 512, (i + 1) * 512).copy(buf, cOff(first + i));
        return { first, n };
    };
    const chain = (p) => { for (let i = 0; i < p.n; i++) setFat(p.first + i, i === p.n - 1 ? EOF : p.first + i + 1); };
    let s = 0; const slot = () => rootOff + 32 * s++;
    dent(buf, slot(), 'MEDIAVOL   ', 0x08, 0, 0);
    for (const name of ['PHOTO1.JPG', 'PIC.PNG', 'CLIP.AVI', 'SONG.M4A', 'KNOWN.DLL', 'THUMBS.DB', 'NOTE.TXT', 'OLD.JPG']) {
        const b = files[name];
        const p = place(b); next += p.n;
        const [base, ext] = name.split('.');
        if (name === 'OLD.JPG') dent(buf, slot(), sn(base, ext), 0x20, p.first, b.length, { deleted: true });
        else { chain(p); dent(buf, slot(), sn(base, ext), 0x20, p.first, b.length); }
    }
    // PICS folder with COPY.JPG
    const dirCl = next++;
    setFat(dirCl, EOF);
    dent(buf, slot(), sn('PICS'), 0x10, dirCl, 0);
    const cp = place(files['COPY.JPG']); next += cp.n; chain(cp);
    let k = 0; const ds = () => cOff(dirCl) + 32 * k++;
    dent(buf, ds(), '.          ', 0x10, dirCl, 0);
    dent(buf, ds(), '..         ', 0x10, 0, 0);
    dent(buf, ds(), sn('COPY', 'JPG'), 0x20, cp.first, files['COPY.JPG'].length);

    const LBA = 2048;
    const disk = Buffer.alloc(4 * MiB);
    f.buf.copy(disk, LBA * 512);
    mbrEntry(disk, 0, 0, 0x80, 0x06, LBA, f.buf.length / 512);
    return { disk, files };
}

module.exports = { makeMediaDisk, exifJpeg };
