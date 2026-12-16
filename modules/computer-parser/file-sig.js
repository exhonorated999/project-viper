/**
 * Computer Parser — file type by signature (the first bytes of the content).
 *
 *   detect(buf)            → { sig, exts } | null      (buf = first ≥ 64 bytes)
 *   extensionFits(ext, d)  → true | false | null
 *
 * extensionFits is a plain fact for the "extension does not match signature"
 * column: true = the extension is one this type uses; false = it is not (or
 * the extension belongs to a type whose signature is missing); null = nothing
 * to compare (no extension, no known type, or a type/extension that does not
 * have a fixed signature). It is never a judgement about the file.
 */
'use strict';

const A = (s) => Buffer.from(s, 'latin1');
const H = (h) => Buffer.from(h.replace(/\s+/g, ''), 'hex');
const at = (b, off, sig) => b.length >= off + sig.length && b.compare(sig, 0, sig.length, off, off + sig.length) === 0;

const ZIP_EXTS = ['zip', 'docx', 'docm', 'dotx', 'xlsx', 'xlsm', 'xltx', 'pptx', 'pptm', 'potx', 'ppsx', 'odt', 'ods', 'odp', 'odg',
    'jar', 'apk', 'aab', 'ipa', 'epub', 'xpi', 'crx', 'kmz', 'vsdx', 'cbz', 'whl', 'nupkg', 'appx', 'msix', 'xps', 'oxps', '3mf', 'pages', 'numbers', 'key'];
const OLE_EXTS = ['doc', 'dot', 'xls', 'xlt', 'ppt', 'pps', 'pot', 'msg', 'msi', 'msp', 'vsd', 'pub', 'mpp', 'db', 'one', 'wps', 'sdc', 'sdw', 'hwp', 'ole', 'ost'];
const PE_EXTS = ['exe', 'dll', 'sys', 'ocx', 'cpl', 'scr', 'drv', 'efi', 'mui', 'com', 'ax', 'acm', 'tsp', 'winmd', 'node', 'pyd', 'mun', 'fon', 'bpl'];

// Each: [label, test(buf) → bool, exts]
const SIGS = [
    ['JPEG image', (b) => at(b, 0, H('FFD8FF')), ['jpg', 'jpeg', 'jpe', 'jfif']],
    ['PNG image', (b) => at(b, 0, H('89504E470D0A1A0A')), ['png']],
    ['GIF image', (b) => at(b, 0, A('GIF87a')) || at(b, 0, A('GIF89a')), ['gif']],
    ['BMP image', (b) => at(b, 0, A('BM')) && b.length >= 14 && b.readUInt32LE(6) === 0 && b.readUInt32LE(10) < 0x10000, ['bmp', 'dib']],
    ['TIFF image', (b) => at(b, 0, H('49492A00')) || at(b, 0, H('4D4D002A')), ['tif', 'tiff', 'cr2', 'nef', 'arw', 'dng', 'orf', 'rw2', 'pef', 'srw']],
    ['WebP image', (b) => at(b, 0, A('RIFF')) && at(b, 8, A('WEBP')), ['webp']],
    ['WAV audio', (b) => at(b, 0, A('RIFF')) && at(b, 8, A('WAVE')), ['wav']],
    ['AVI video', (b) => at(b, 0, A('RIFF')) && at(b, 8, A('AVI ')), ['avi']],
    ['HEIC/HEIF image', (b) => at(b, 4, A('ftyp')) && ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1', 'hevc', 'avif'].includes(b.toString('latin1', 8, 12)), ['heic', 'heif', 'hif', 'avif']],
    ['QuickTime video', (b) => at(b, 4, A('ftypqt  ')) || at(b, 4, A('moov')) || at(b, 4, A('mdat')) || at(b, 4, A('wide')), ['mov', 'qt', 'mp4', 'm4v']],
    ['MP4 media', (b) => at(b, 4, A('ftyp')), ['mp4', 'm4v', 'm4a', 'm4b', 'm4p', 'mov', '3gp', '3g2', 'f4v', 'aac']],
    ['PDF document', (b) => at(b, 0, A('%PDF-')), ['pdf', 'ai']],
    ['ZIP archive (also Office and many app files)', (b) => at(b, 0, H('504B0304')) || at(b, 0, H('504B0506')) || at(b, 0, H('504B0708')), ZIP_EXTS],
    ['OLE compound file (older Office, Outlook .msg, installers)', (b) => at(b, 0, H('D0CF11E0A1B11AE1')), OLE_EXTS],
    ['RAR archive', (b) => at(b, 0, A('Rar!\x1a\x07')), ['rar']],
    ['7-Zip archive', (b) => at(b, 0, H('377ABCAF271C')), ['7z']],
    ['GZIP archive', (b) => at(b, 0, H('1F8B08')), ['gz', 'tgz', 'gzip']],
    ['BZIP2 archive', (b) => at(b, 0, A('BZh')) && b.length > 3 && b[3] >= 0x31 && b[3] <= 0x39, ['bz2', 'tbz2']],
    ['XZ archive', (b) => at(b, 0, H('FD377A585A00')), ['xz', 'txz']],
    ['Cabinet archive', (b) => at(b, 0, A('MSCF')), ['cab', 'msu']],
    ['Windows executable', (b) => at(b, 0, A('MZ')), PE_EXTS],
    ['ELF executable', (b) => at(b, 0, H('7F454C46')), ['so', 'elf', 'o', 'ko', 'bin']],
    ['SQLite database', (b) => at(b, 0, A('SQLite format 3\0')), ['sqlite', 'sqlite3', 'db', 'db3', 'sqlitedb', 'sqlite-wal']],
    ['Windows registry hive', (b) => at(b, 0, A('regf')), ['dat', 'hiv', 'hve']],
    ['Windows event log', (b) => at(b, 0, A('ElfFile\0')), ['evtx']],
    ['Windows shortcut', (b) => at(b, 0, H('4C000000 01140200 00000000 C0000000 00000046')), ['lnk']],
    ['Windows prefetch', (b) => at(b, 4, A('SCCA')) || at(b, 0, H('4D414D04')), ['pf']],
    ['Outlook data file', (b) => at(b, 0, A('!BDN')), ['pst', 'ost']],
    ['MP3 audio', (b) => at(b, 0, A('ID3')), ['mp3']],
    ['Ogg media', (b) => at(b, 0, A('OggS')), ['ogg', 'oga', 'ogv', 'opus', 'spx']],
    ['FLAC audio', (b) => at(b, 0, A('fLaC')), ['flac']],
    ['Matroska/WebM video', (b) => at(b, 0, H('1A45DFA3')), ['mkv', 'webm', 'mka', 'mk3d']],
    ['Windows Media file', (b) => at(b, 0, H('3026B2758E66CF11')), ['wmv', 'wma', 'asf']],
    ['RTF document', (b) => at(b, 0, A('{\\rtf')), ['rtf', 'doc']],
    ['E01 disk image', (b) => at(b, 0, H('455646090D0AFF00')), ['e01', 'ex01', 's01']],
    ['VHDX disk image', (b) => at(b, 0, A('vhdxfile')), ['vhdx']],
    ['VMDK disk image', (b) => at(b, 0, A('KDMV')), ['vmdk']],
    ['vCard', (b) => at(b, 0, A('BEGIN:VCARD')), ['vcf', 'vcard']],
    ['iCalendar', (b) => at(b, 0, A('BEGIN:VCALENDAR')), ['ics', 'ical', 'ifb']],
    ['Apple property list (binary)', (b) => at(b, 0, A('bplist0')), ['plist', 'bplist']],
];

// Extensions whose files often have no fixed first bytes (or several
// unrelated formats share the extension): never reported as not fitting
// just because no signature was found.
const LOOSE = new Set(['dat', 'db', 'com', 'mp3', 'aac', 'hiv', 'hve', 'sys', 'bin', 'o', 'tbz2', 'txz', 'ole', 'mov', 'qt', 'doc', 'one', 'plist', 'sqlite-wal', 'ost', 'ai', 'pf']);
const KNOWN = new Set();
for (const s of SIGS) for (const x of s[2]) KNOWN.add(x);

function detect(buf) {
    if (!buf || !buf.length) return null;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    for (const [sig, test, exts] of SIGS) {
        try { if (test(b)) return { sig, exts }; } catch (_) {}
    }
    return null;
}

function extensionFits(ext, d, size) {
    const x = ext ? String(ext).toLowerCase() : '';
    if (!x) return null;
    if (d) return d.exts.includes(x);
    if (KNOWN.has(x) && !LOOSE.has(x) && (size == null || size >= 16)) return false;
    return null;
}

const BY_LABEL = new Map(SIGS.map((s) => [s[0], s[2]]));
/**
 * extensionFits from a stored signature label (as kept in the index) instead of bytes.
 * null when the extension has no known signature (nothing to compare with).
 */
function fitsLabel(ext, label, size) {
    if (!KNOWN.has(ext ? String(ext).toLowerCase() : '')) return null;
    const exts = label ? BY_LABEL.get(label) : null;
    return extensionFits(ext, exts ? { sig: label, exts } : null, size);
}

module.exports = { detect, extensionFits, fitsLabel, SIGS };
