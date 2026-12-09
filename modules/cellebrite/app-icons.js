/**
 * App icons for the Installed apps list.
 *
 *   Android — the launcher's icon cache (Samsung One UI Icon.db `icon`,
 *             Launcher3 / Pixel app_icons.db `icons`): one PNG per
 *             launcher component, keyed by package.
 *   iOS     — AppIcon*.png inside each app bundle
 *             (Bundle/Application/<GUID>/<App>.app), mapped to the bundle
 *             id through the same bundle's Info.plist. Apple stores most of
 *             these in its "CgBI" PNG variant, which browsers cannot draw;
 *             VIPER converts a COPY to a standard PNG for display only.
 *
 * Every icon records where it came from. Nothing is invented: an app with
 * no icon in the extraction gets no icon.
 *
 * Output (parsed/appicons.json):
 *   { version: 1,
 *     icons: { [packageOrBundleId]: { dataUri, member, table?, rowid?, file?, note } },
 *     sources: [{ type, member, read, count, errors }],
 *     errors: [] }
 */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ICON_MAX_BYTES = 256 * 1024;      // a single icon file / blob larger than this is skipped
const ICON_MAX_SIDE = 1024;             // CgBI conversion refuses anything larger
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

function _err(e) { return (e && e.message) ? e.message : String(e); }

// ─── PNG helpers ────────────────────────────────────────────────────────

let _crcTable = null;
function crc32(buf) {
    if (!_crcTable) {
        _crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
            _crcTable[n] = c >>> 0;
        }
    }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = _crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function _chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
}

function isPng(buf) {
    return Buffer.isBuffer(buf) && buf.length > 8 && buf.slice(0, 8).equals(PNG_SIG);
}

/** [{type, data}] or null when the chunk structure is broken. */
function _chunks(buf) {
    const out = [];
    let o = 8;
    while (o + 8 <= buf.length) {
        const len = buf.readUInt32BE(o);
        const type = buf.slice(o + 4, o + 8).toString('latin1');
        if (o + 12 + len > buf.length) return null;
        out.push({ type, data: buf.slice(o + 8, o + 8 + len) });
        o += 12 + len;
        if (type === 'IEND') break;
    }
    return out;
}

function isCgbi(buf) {
    return isPng(buf) && buf.length > 16 && buf.slice(12, 16).toString('latin1') === 'CgBI';
}

/**
 * Apple CgBI PNG → standard PNG (new buffer; input untouched).
 * CgBI: raw deflate (no zlib header), BGRA byte order, premultiplied alpha.
 * Returns the input when it is already a standard PNG, null when it cannot
 * be converted (unsupported layout or damaged data).
 */
function cgbiToPng(buf) {
    if (!isPng(buf)) return null;
    if (!isCgbi(buf)) return buf;
    const chunks = _chunks(buf);
    if (!chunks) return null;
    const ihdr = chunks.find(c => c.type === 'IHDR');
    if (!ihdr || ihdr.data.length < 13) return null;
    const w = ihdr.data.readUInt32BE(0), h = ihdr.data.readUInt32BE(4);
    const depth = ihdr.data[8], ctype = ihdr.data[9], interlace = ihdr.data[12];
    if (!w || !h || w > ICON_MAX_SIDE || h > ICON_MAX_SIDE) return null;
    if (depth !== 8 || (ctype !== 6 && ctype !== 2) || interlace !== 0) return null;
    const bpp = ctype === 6 ? 4 : 3;
    const stride = w * bpp;
    let raw;
    try {
        raw = zlib.inflateRawSync(Buffer.concat(chunks.filter(c => c.type === 'IDAT').map(c => c.data)));
    } catch (_) { return null; }
    if (raw.length < (stride + 1) * h) return null;
    // Undo the per-row filters.
    const px = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
        const f = raw[y * (stride + 1)];
        const src = y * (stride + 1) + 1;
        const dst = y * stride;
        for (let x = 0; x < stride; x++) {
            const cur = raw[src + x];
            const a = x >= bpp ? px[dst + x - bpp] : 0;
            const b = y > 0 ? px[dst - stride + x] : 0;
            const c = (x >= bpp && y > 0) ? px[dst - stride + x - bpp] : 0;
            let v;
            switch (f) {
                case 0: v = cur; break;
                case 1: v = cur + a; break;
                case 2: v = cur + b; break;
                case 3: v = cur + ((a + b) >> 1); break;
                case 4: {
                    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                    v = cur + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c));
                    break;
                }
                default: return null;
            }
            px[dst + x] = v & 0xFF;
        }
    }
    // BGRA → RGBA, undo premultiplied alpha.
    for (let i = 0; i < px.length; i += bpp) {
        const bl = px[i]; px[i] = px[i + 2]; px[i + 2] = bl;
        if (bpp === 4) {
            const al = px[i + 3];
            if (al > 0 && al < 255) {
                for (let k = 0; k < 3; k++) px[i + k] = Math.min(255, Math.round(px[i + k] * 255 / al));
            }
        }
    }
    const rows = Buffer.alloc((stride + 1) * h);
    for (let y = 0; y < h; y++) px.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    const hdr = Buffer.from(ihdr.data.slice(0, 13));
    return Buffer.concat([PNG_SIG, _chunk('IHDR', hdr), _chunk('IDAT', zlib.deflateSync(rows)), _chunk('IEND', Buffer.alloc(0))]);
}

function _uri(buf) { return 'data:image/png;base64,' + buf.toString('base64'); }

// ─── Android launcher icon cache ────────────────────────────────────────

/** Package from a stored component name: "pkg/cls" or "ComponentInfo{pkg/cls}". */
function packageOfComponent(v) {
    const s = String(v == null ? '' : v).trim().replace(/^ComponentInfo\{/, '').replace(/\}$/, '');
    const pkg = s.split('/')[0].trim();
    return /^[A-Za-z0-9_.]+$/.test(pkg) ? pkg : '';
}

function readLauncherIcons(db, member, out, src) {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const table = tables.has('icon') ? 'icon' : tables.has('icons') ? 'icons' : '';
    if (!table) { src.errors.push(`${member}: no icon table`); return; }
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
    const comp = cols.has('component_name') ? 'component_name' : cols.has('componentName') ? 'componentName' : '';
    const prof = cols.has('profile_id') ? 'profile_id' : cols.has('profileId') ? 'profileId' : '';
    if (!comp || !cols.has('icon')) { src.errors.push(`${member}: ${table} has no component / icon column`); return; }
    const rows = db.prepare(`SELECT rowid AS rid, "${comp}" AS comp, ${prof ? `"${prof}"` : 'NULL'} AS prof, icon FROM "${table}" ORDER BY rowid`).all();
    for (const r of rows) {
        const pkg = packageOfComponent(r.comp);
        if (!pkg) continue;
        const buf = Buffer.isBuffer(r.icon) ? r.icon : null;
        if (!buf || !isPng(buf) || buf.length > ICON_MAX_BYTES) continue;
        const prev = out[pkg];
        // First row per package; a main-profile (0) row replaces a work-profile one.
        if (prev && !(prev._prof != null && Number(prev._prof) !== 0 && Number(r.prof) === 0)) continue;
        out[pkg] = {
            dataUri: _uri(buf), member, table, rowid: r.rid,
            note: `Launcher icon cache (${path.basename(member)} › ${table} › row ${r.rid}${r.prof != null ? `, profile ${r.prof}` : ''})`,
            _prof: r.prof,
        };
        if (!prev) src.count++;
    }
}

// ─── iOS bundle icons ───────────────────────────────────────────────────

/** Lower = preferred. AppIcon60x60@2x (120 px) is the usual home-screen icon. */
function _iosRank(name) {
    const n = String(name).toLowerCase();
    if (/60x60@2x/.test(n)) return 0;
    if (/76x76@2x/.test(n)) return 1;
    if (/60x60@3x/.test(n)) return 2;
    if (/~ipad/.test(n)) return 4;
    return 3;
}

function _bundleIdOf(infoPlistPath) {
    try {
        const { parsePlist } = require('../_shared/plist');
        const v = parsePlist(fs.readFileSync(infoPlistPath)).value;
        const id = v && v.CFBundleIdentifier;
        return typeof id === 'string' ? id.trim() : '';
    } catch (_) { return ''; }
}

// ─── entry point ────────────────────────────────────────────────────────

/**
 * extractedFiles: the extractor's list ({kind, srcPath, destPath}).
 * opts.shrink(buf) → smaller PNG buffer (optional; Electron nativeImage).
 */
function parseAppIcons(extractedFiles, opts = {}) {
    const AD = require('./appdata-parser');
    const files = Array.isArray(extractedFiles) ? extractedFiles : [];
    const icons = {};
    const sources = [];
    const errors = [];
    const shrink = typeof opts.shrink === 'function' ? opts.shrink : null;
    const small = (buf) => { if (!shrink) return buf; try { const s = shrink(buf); return isPng(s) ? s : buf; } catch (_) { return buf; } };

    // Android launcher caches.
    for (const f of files) {
        if (!f || f.kind !== 'launcher-icons' || !f.destPath) continue;
        if (/-(wal|shm|journal)$/i.test(f.destPath)) continue;
        const member = String(f.srcPath || path.basename(f.destPath));
        const src = { type: 'launcher', member, read: false, count: 0, errors: [] };
        const found = {};
        try {
            AD.withDbCopy(f.destPath, (db) => readLauncherIcons(db, member, found, src));
            src.read = true;
        } catch (e) { src.errors.push(`${path.basename(member)}: ${_err(e)}`); }
        for (const [pkg, ic] of Object.entries(found)) {
            if (icons[pkg]) continue;
            delete ic._prof;
            const b = small(Buffer.from(ic.dataUri.slice(ic.dataUri.indexOf(',') + 1), 'base64'));
            ic.dataUri = _uri(b);
            icons[pkg] = ic;
        }
        sources.push(src);
        errors.push(...src.errors);
    }

    // iOS bundle icons, grouped by container GUID.
    const byGuid = new Map();
    const infoByGuid = new Map();
    for (const f of files) {
        if (!f || !f.destPath) continue;
        const m = /Bundle\/Application\/([0-9A-Fa-f-]{36})\//.exec(String(f.srcPath || '').replace(/\\/g, '/'));
        if (!m) continue;
        if (f.kind === 'ios-app-icon') {
            const list = byGuid.get(m[1]) || [];
            list.push(f);
            byGuid.set(m[1], list);
        } else if (f.kind === 'ios-app-info') infoByGuid.set(m[1], f.destPath);
    }
    if (byGuid.size) {
        const src = { type: 'ios-bundle', member: 'Bundle/Application/<container>/<App>.app/AppIcon*.png', read: true, count: 0, errors: [] };
        for (const [guid, list] of byGuid) {
            const info = infoByGuid.get(guid);
            const bid = info ? _bundleIdOf(info) : '';
            if (!bid) { src.errors.push(`container ${guid}: no readable Info.plist, icon not linked to an app`); continue; }
            if (icons[bid]) continue;
            const ranked = list.map(f => {
                let size = 0; try { size = fs.statSync(f.destPath).size; } catch (_) {}
                return { f, name: path.basename(String(f.srcPath || f.destPath)), size };
            }).filter(x => x.size > 0 && x.size <= ICON_MAX_BYTES)
              .sort((a, b) => (_iosRank(a.name) - _iosRank(b.name)) || (a.size - b.size));
            let done = false;
            for (const c of ranked) {
                let buf;
                try { buf = fs.readFileSync(c.f.destPath); } catch (e) { src.errors.push(`${c.name}: ${_err(e)}`); continue; }
                const was = isCgbi(buf);
                const png = cgbiToPng(buf);
                if (!png) { src.errors.push(`${bid} ${c.name}: not a PNG VIPER can convert`); continue; }
                icons[bid] = {
                    dataUri: _uri(small(png)),
                    member: String(c.f.srcPath || c.name).replace(/\\/g, '/'),
                    file: c.name,
                    note: was
                        ? `App bundle icon ${c.name} (Apple CgBI PNG; a copy was converted to a standard PNG for display, the file is unchanged)`
                        : `App bundle icon ${c.name}`,
                };
                src.count++;
                done = true;
                break;
            }
            if (!done && !ranked.length) src.errors.push(`${bid}: no AppIcon file within the size limit`);
        }
        sources.push(src);
        errors.push(...src.errors);
    }

    return { version: 1, icons, sources, errors };
}

module.exports = { parseAppIcons, cgbiToPng, isCgbi, isPng, crc32, packageOfComponent, _internal: { readLauncherIcons, _iosRank } };
