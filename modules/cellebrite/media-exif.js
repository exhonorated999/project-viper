/**
 * Media EXIF reader (main process, read-only)
 * ─────────────────────────────────────────────────────────────────────────
 * Reads the EXIF tags of ONE picture when the investigator opens it in the
 * Mobile Parser gallery. Values are kept exactly as stored in the file
 * (no time-zone revival, no value translation). The only derived value is
 * the decimal GPS pair, which the UI labels as worked out by VIPER.
 *
 * Returns { state: 'read'|'none'|'error', groups:[{id,label,tags:[[name,value]]}],
 *           gps:{lat,lon}|null, truncated, bytesRead, error? }
 */

let exifr = null;
try { exifr = require('exifr'); } catch (_) { exifr = null; }

const READ_CAP = 4 * 1024 * 1024;     // bytes read from the start of the file
const PARSE_TIMEOUT_MS = 3000;
const MAX_VALUE_CHARS = 300;

const PICTURE_EXT = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'heic', 'heif', 'png', 'tif', 'tiff', 'webp', 'avif', 'dng']);
const PICTURE_MIME = /^image\/(jpe?g|pjpeg|heic|heif|png|tiff|webp|avif|x-adobe-dng)$/i;

const GROUP_LABELS = {
    ifd0: 'Main image (IFD0)',
    exif: 'Camera settings and dates (Exif IFD)',
    gps: 'GPS as stored',
    interop: 'Interoperability',
};
const GROUP_ORDER = ['ifd0', 'exif', 'gps', 'interop'];
// Keys exifr adds by computing them; they are not tags in the file.
const COMPUTED_KEYS = new Set(['latitude', 'longitude']);

function extOf(name) {
    const s = String(name || '');
    const i = s.lastIndexOf('.');
    return i >= 0 ? s.slice(i + 1).toLowerCase() : '';
}

/** Can this media item carry EXIF that VIPER reads? (pictures only) */
function canRead(item) {
    if (!item) return false;
    const mime = String(item.mime || '').trim();
    if (mime && PICTURE_MIME.test(mime)) return true;
    const ext = String(item.ext || extOf(item.filename || item.rawEntryName || item.entryPath)).replace(/^\./, '').toLowerCase();
    if (PICTURE_EXT.has(ext)) return true;
    return false;
}

function valueText(v) {
    if (v == null) return '';
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `(binary, ${v.length} bytes)`;
    if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
    if (Array.isArray(v)) {
        if (v.length > 64 && v.every(x => typeof x === 'number')) return `(binary, ${v.length} values)`;
        return v.map(valueText).join(', ');
    }
    if (typeof v === 'object') {
        try { return JSON.stringify(v); } catch (_) { return String(v); }
    }
    let s = String(v).replace(/\u0000+$/g, '').trim();
    if (s.length > MAX_VALUE_CHARS) s = s.slice(0, MAX_VALUE_CHARS) + ` … (${s.length} characters, cut for display)`;
    return s;
}

function dmsToDecimal(dms, ref) {
    let d;
    if (Array.isArray(dms)) {
        const [a, b, c] = dms.map(Number);
        if (![a, b || 0, c || 0].every(isFinite)) return null;
        d = a + (b || 0) / 60 + (c || 0) / 3600;
    } else if (typeof dms === 'number' && isFinite(dms)) {
        d = dms;
    } else return null;
    const r = String(ref || '').trim().toUpperCase();
    if (r === 'S' || r === 'W') d = -d;
    return d;
}

/**
 * Parse EXIF tags from the given bytes.
 * @param {Buffer} buf
 * @param {{truncated?: boolean}} opts
 */
async function readTags(buf, opts = {}) {
    const truncated = !!opts.truncated;
    const bytesRead = Buffer.isBuffer(buf) ? buf.length : 0;
    const base = { truncated, bytesRead };
    if (!exifr) return { ...base, state: 'error', error: 'The EXIF reader is not available in this build.', groups: [], gps: null };
    if (!bytesRead) return { ...base, state: 'none', groups: [], gps: null };
    const parseOpts = {
        tiff: true, ifd0: true, exif: true, gps: true, interop: true,
        ifd1: false, xmp: false, icc: false, iptc: false, jfif: false, ihdr: false, makerNote: false,
        userComment: true, mergeOutput: false,
        translateKeys: true, translateValues: false, reviveValues: false, sanitize: true,
    };
    let raw = null, err = null, timer = null;
    try {
        raw = await Promise.race([
            exifr.parse(buf, parseOpts),
            new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), PARSE_TIMEOUT_MS); }),
        ]);
    } catch (e) { err = e; } finally { if (timer) clearTimeout(timer); }
    if (err) {
        const msg = String(err && err.message || err);
        if (/timeout/i.test(msg)) return { ...base, state: 'error', error: 'The EXIF reader took too long on this file and was stopped.', groups: [], gps: null };
        // exifr throws on formats it does not know or on cut-off data: no tags found.
        if (/unknown file format|invalid|out of range|offset/i.test(msg)) return { ...base, state: 'none', groups: [], gps: null };
        return { ...base, state: 'error', error: 'The EXIF reader could not read this file: ' + msg.slice(0, 200), groups: [], gps: null };
    }
    if (!raw || typeof raw !== 'object') return { ...base, state: 'none', groups: [], gps: null };

    const groups = [];
    // Only real tag blocks; exifr also returns its own `errors` list etc.
    for (const id of GROUP_ORDER) {
        const block = raw[id];
        if (!block || typeof block !== 'object' || Buffer.isBuffer(block)) continue;
        const tags = [];
        for (const name of Object.keys(block)) {
            if (COMPUTED_KEYS.has(name)) continue;
            const v = valueText(block[name]);
            if (v === '') continue;
            tags.push([name, v]);
        }
        if (tags.length) groups.push({ id, label: GROUP_LABELS[id] || id, tags });
    }

    let gps = null;
    const g = raw.gps;
    if (g && typeof g === 'object') {
        const lat = dmsToDecimal(g.GPSLatitude, g.GPSLatitudeRef);
        const lon = dmsToDecimal(g.GPSLongitude, g.GPSLongitudeRef);
        if (lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) gps = { lat, lon };
    }
    return { ...base, state: groups.length ? 'read' : 'none', groups, gps };
}

module.exports = { READ_CAP, PARSE_TIMEOUT_MS, canRead, readTags, dmsToDecimal, valueText };
