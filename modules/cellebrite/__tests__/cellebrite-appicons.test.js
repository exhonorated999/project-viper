/**
 * App icons for the Installed apps list — synthetic data only.
 *   - extractor targets (launcher icon cache, iOS AppIcon*.png)
 *   - Apple CgBI PNG → standard PNG (filters, BGRA, premultiplied alpha)
 *   - Android launcher caches (Samsung Icon.db, Launcher3 app_icons.db)
 *   - iOS bundle icons mapped to bundle ids through Info.plist
 *
 * Run under Electron (better-sqlite3):
 *   set ELECTRON_RUN_AS_NODE=1&& node_modules\electron\dist\electron.exe modules\cellebrite\__tests__\cellebrite-appicons.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const IC = require(path.join(ROOT, 'modules', 'cellebrite', 'app-icons'));
const X = require(path.join(ROOT, 'modules', 'cellebrite', 'cellebrite-extractor'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok  ', label); }
    else { failed++; console.log('  FAIL', label, extra !== undefined ? JSON.stringify(extra) : ''); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-appicons-test-'));
const SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(IC.crc32(td), 0);
    return Buffer.concat([len, td, crc]);
}
function ihdr(w, h) { const b = Buffer.alloc(13); b.writeUInt32BE(w, 0); b.writeUInt32BE(h, 4); b[8] = 8; b[9] = 6; return b; }

/** Standard RGBA PNG, filter 0 on every row. */
function encodePng(w, h, rgba) {
    const rows = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) rgba.copy(rows, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    return Buffer.concat([SIG, chunk('IHDR', ihdr(w, h)), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** Apple CgBI: BGRA, premultiplied, raw deflate, row filters as given. */
function encodeCgbi(w, h, rgba, filters) {
    const stride = w * 4;
    const px = Buffer.alloc(stride * h);
    for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i + 3];
        const pm = (c) => Math.round(c * a / 255);
        px[i] = pm(rgba[i + 2]); px[i + 1] = pm(rgba[i + 1]); px[i + 2] = pm(rgba[i]); px[i + 3] = a;
    }
    const out = Buffer.alloc((stride + 1) * h);
    for (let y = 0; y < h; y++) {
        const f = filters[y % filters.length];
        out[y * (stride + 1)] = f;
        for (let x = 0; x < stride; x++) {
            const cur = px[y * stride + x];
            const a = x >= 4 ? px[y * stride + x - 4] : 0;
            const b = y > 0 ? px[(y - 1) * stride + x] : 0;
            const c = (x >= 4 && y > 0) ? px[(y - 1) * stride + x - 4] : 0;
            let pred = 0;
            if (f === 1) pred = a; else if (f === 2) pred = b; else if (f === 3) pred = (a + b) >> 1;
            else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c); }
            out[y * (stride + 1) + 1 + x] = (cur - pred) & 0xFF;
        }
    }
    return Buffer.concat([SIG, chunk('CgBI', Buffer.from([0x50, 0x00, 0x20, 0x06])), chunk('IHDR', ihdr(w, h)),
        chunk('IDAT', zlib.deflateRawSync(out)), chunk('IEND', Buffer.alloc(0))]);
}

/** Decode a standard PNG written by cgbiToPng (filter 0 rows). */
function decodePng(buf) {
    let o = 8, w = 0, h = 0; const idat = []; const types = [];
    while (o < buf.length) {
        const len = buf.readUInt32BE(o), type = buf.slice(o + 4, o + 8).toString('latin1'), data = buf.slice(o + 8, o + 8 + len);
        const crc = buf.readUInt32BE(o + 8 + len);
        if (crc !== IC.crc32(buf.slice(o + 4, o + 8 + len))) return { error: 'crc ' + type };
        types.push(type);
        if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); }
        if (type === 'IDAT') idat.push(data);
        o += 12 + len;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const px = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
        if (raw[y * (w * 4 + 1)] !== 0) return { error: 'filter' };
        raw.copy(px, y * w * 4, y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1));
    }
    return { w, h, px, types };
}

// 4×3 picture: opaque colours, a fully transparent pixel, half-transparent white.
const W = 4, H = 3;
const RGBA = Buffer.alloc(W * H * 4);
for (let i = 0; i < W * H; i++) {
    RGBA[i * 4] = (i * 37) & 0xFF; RGBA[i * 4 + 1] = (i * 91 + 13) & 0xFF; RGBA[i * 4 + 2] = (255 - i * 19) & 0xFF; RGBA[i * 4 + 3] = 255;
}
RGBA.fill(0, 5 * 4, 6 * 4);                               // transparent
RGBA[7 * 4] = 255; RGBA[7 * 4 + 1] = 255; RGBA[7 * 4 + 2] = 255; RGBA[7 * 4 + 3] = 128;
const PLAIN = encodePng(W, H, RGBA);
const CGBI = encodeCgbi(W, H, RGBA, [1, 2, 4]);
const CGBI2 = encodeCgbi(W, H, RGBA, [3, 0, 1]);

// ── PNG / CgBI ──────────────────────────────────────────────────────────
ok('crc32 known value (IEND)', IC.crc32(Buffer.from('IEND', 'latin1')) === 0xAE426082);
ok('isPng / isCgbi', IC.isPng(PLAIN) && !IC.isCgbi(PLAIN) && IC.isCgbi(CGBI) && !IC.isPng(Buffer.from('nope')));
ok('standard PNG returned as is', IC.cgbiToPng(PLAIN) === PLAIN);
ok('not a PNG → null', IC.cgbiToPng(Buffer.from('not a png at all')) === null && IC.cgbiToPng(null) === null);
{
    const before = Buffer.from(CGBI);
    const out = IC.cgbiToPng(CGBI);
    const d = out ? decodePng(out) : { error: 'null' };
    ok('CgBI converted: valid chunks + CRCs, CgBI chunk gone', !d.error && d.types.join(',') === 'IHDR,IDAT,IEND' && d.w === W && d.h === H, d.error || d.types);
    ok('CgBI converted: pixels back to RGBA (sub / up / paeth rows)', d.px && d.px.equals(RGBA), d.px && [...d.px.slice(0, 8)]);
    ok('CgBI input buffer unchanged', CGBI.equals(before));
    const d2 = decodePng(IC.cgbiToPng(CGBI2));
    ok('CgBI converted: average / none rows', d2.px && d2.px.equals(RGBA));
    const broken = CGBI.slice(0, CGBI.length - 20);
    ok('damaged CgBI → null (never a made-up picture)', IC.cgbiToPng(broken) === null);
    const big = Buffer.concat([SIG, chunk('CgBI', Buffer.alloc(4)), chunk('IHDR', ihdr(5000, 5000)), chunk('IEND', Buffer.alloc(0))]);
    ok('oversized CgBI refused', IC.cgbiToPng(big) === null);
}

// ── extractor targets ───────────────────────────────────────────────────
{
    const s = X.matchTarget('Dump/data/data/com.sec.android.app.launcher/databases/Icon.db');
    ok('Samsung launcher Icon.db matched', s && s.kind === 'launcher-icons' && /appdata[\\/]android[\\/]launcher[\\/]com\.sec\.android\.app\.launcher[\\/]Icon\.db$/.test(s.destSubpath), s);
    const sw = X.matchTarget('data/data/com.sec.android.app.launcher/databases/Icon.db-wal');
    ok('Icon.db-wal rides along (same folder)', sw && sw.kind === 'launcher-icons' && path.dirname(sw.destSubpath) === path.dirname(s.destSubpath));
    const p = X.matchTarget('data/data/com.google.android.apps.nexuslauncher/databases/app_icons.db');
    ok('Pixel launcher app_icons.db matched', p && p.kind === 'launcher-icons');
    ok('other launcher databases not matched', X.matchTarget('data/data/com.sec.android.app.launcher/databases/OneUI.db') === null);
    const i = X.matchTarget('private/var/containers/Bundle/Application/0A1B2C3D-0000-4000-8000-00000000AAAA/Sample.app/AppIcon60x60@2x.png');
    ok('iOS AppIcon matched', i && i.kind === 'ios-app-icon' && /ios[\\/]apps[\\/]0A1B2C3D-0000-4000-8000-00000000AAAA[\\/]icons[\\/]AppIcon60x60@2x\.png$/.test(i.destSubpath), i);
    ok('other bundle pictures not matched', X.matchTarget('private/var/containers/Bundle/Application/0A1B2C3D-0000-4000-8000-00000000AAAA/Sample.app/Background.png') === null);
    ok('icon kinds are multi + extracted', X.MULTI_KINDS.has('launcher-icons') && X.MULTI_KINDS.has('ios-app-icon') && X.isExtractKind('launcher-icons') && X.isExtractKind('ios-app-icon'));
}

// ── Android launcher caches ─────────────────────────────────────────────
const stat = (p) => { const s = fs.statSync(p); return s.size + ':' + s.mtimeMs; };
const AND = path.join(TMP, 'extracted', 'appdata', 'android', 'launcher');
const samsung = path.join(AND, 'com.sec.android.app.launcher', 'Icon.db');
const pixel = path.join(AND, 'com.google.android.apps.nexuslauncher', 'app_icons.db');
fs.mkdirSync(path.dirname(samsung), { recursive: true });
fs.mkdirSync(path.dirname(pixel), { recursive: true });
const PNG_A = PLAIN, PNG_B = encodePng(1, 1, Buffer.from([1, 2, 3, 255]));
{
    const db = new Sqlite(samsung);
    db.exec('CREATE TABLE icon (component_name TEXT, profile_id INTEGER, last_updated INTEGER, icon BLOB, label TEXT)');
    const ins = db.prepare('INSERT INTO icon (component_name, profile_id, icon, label) VALUES (?,?,?,?)');
    ins.run('com.example.alpha/com.example.alpha.Main', 0, PNG_A, 'Alpha');
    ins.run('com.example.alpha/com.example.alpha.Second', 0, PNG_B, 'Alpha 2');      // second component: first kept
    ins.run('com.example.work/.Main', 10, PNG_B, 'Work copy');                          // work profile first …
    ins.run('ComponentInfo{com.example.work/.Main}', 0, PNG_A, 'Work');                  // … main profile replaces it
    ins.run('com.example.junk/.Main', 0, Buffer.from('not a picture'), 'Junk');          // not a PNG → skipped
    ins.run('bad name with spaces/.X', 0, PNG_A, 'Bad');                                 // not a package → skipped
    db.close();
    const pdb = new Sqlite(pixel);
    pdb.exec('CREATE TABLE icons (componentName TEXT, profileId INTEGER, icon BLOB, label TEXT)');
    pdb.prepare('INSERT INTO icons VALUES (?,?,?,?)').run('com.example.alpha/.Main', 0, PNG_B, 'Alpha (pixel)');
    pdb.prepare('INSERT INTO icons VALUES (?,?,?,?)').run('com.example.pixel/.Main', 0, PNG_B, 'Pixel only');
    pdb.close();
}
ok('component → package', IC.packageOfComponent('ComponentInfo{com.a.b/com.a.b.C}') === 'com.a.b' && IC.packageOfComponent('com.a/.X') === 'com.a' && IC.packageOfComponent('') === '' && IC.packageOfComponent('a b/c') === '');

// ── iOS bundles ─────────────────────────────────────────────────────────
const plist = (id) => Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleName</key><string>Sample</string></dict></plist>`);
const G1 = '11111111-0000-4000-8000-000000000001', G2 = '22222222-0000-4000-8000-000000000002', G3 = '33333333-0000-4000-8000-000000000003';
const IOS = path.join(TMP, 'extracted', 'ios', 'apps');
const iosFiles = [];
function iosFile(guid, kind, name, buf) {
    const dir = kind === 'ios-app-icon' ? path.join(IOS, guid, 'icons') : path.join(IOS, guid);
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    fs.writeFileSync(p, buf);
    iosFiles.push({ kind, destPath: p, srcPath: `private/var/containers/Bundle/Application/${guid}/Sample.app/${name}` });
    return p;
}
iosFile(G1, 'ios-app-info', 'Info.plist', plist('com.example.ios.one'));
iosFile(G1, 'ios-app-icon', 'AppIcon76x76@2x~ipad.png', PLAIN);
const g1icon = iosFile(G1, 'ios-app-icon', 'AppIcon60x60@2x.png', CGBI);
iosFile(G2, 'ios-app-info', 'Info.plist', plist('com.example.ios.two'));
iosFile(G2, 'ios-app-icon', 'AppIcon60x60@2x.png', Buffer.from('broken'));
iosFile(G3, 'ios-app-icon', 'AppIcon60x60@2x.png', PLAIN);                    // no Info.plist

const files = [
    { kind: 'launcher-icons', destPath: samsung, srcPath: 'data/data/com.sec.android.app.launcher/databases/Icon.db' },
    { kind: 'launcher-icons', destPath: samsung + '-wal', srcPath: 'data/data/com.sec.android.app.launcher/databases/Icon.db-wal' },
    { kind: 'launcher-icons', destPath: pixel, srcPath: 'data/data/com.google.android.apps.nexuslauncher/databases/app_icons.db' },
].concat(iosFiles);
const before = [samsung, pixel, g1icon].map(stat);
let shrinkCalls = 0;
const res = IC.parseAppIcons(files, { shrink: (b) => { shrinkCalls++; return b; } });
const icon = (id) => res.icons[id];
const px = (id) => { const ic = icon(id); return ic ? decodePng(Buffer.from(ic.dataUri.split(',')[1], 'base64')) : {}; };

ok('launcher: first component per package', icon('com.example.alpha') && icon('com.example.alpha').rowid === 1 && px('com.example.alpha').w === W);
ok('launcher: main profile replaces a work-profile row', icon('com.example.work') && icon('com.example.work').rowid === 4);
ok('launcher: not-a-PNG and bad names skipped', !icon('com.example.junk') && !Object.keys(res.icons).some(k => / /.test(k)));
ok('launcher: Launcher3 schema read (icons / componentName), first cache wins for a package', icon('com.example.pixel') && icon('com.example.pixel').table === 'icons' && icon('com.example.alpha').table === 'icon');
ok('launcher: source on each icon', /Icon\.db › icon › row 1, profile 0/.test(icon('com.example.alpha').note) && icon('com.example.alpha').member === 'data/data/com.sec.android.app.launcher/databases/Icon.db');
ok('launcher: journals not read as sources', res.sources.filter(s => s.type === 'launcher').length === 2 && res.sources.every(s => !/-wal$/.test(s.member)));
ok('iOS: CgBI icon converted and linked through Info.plist', icon('com.example.ios.one') && px('com.example.ios.one').px && px('com.example.ios.one').px.equals(RGBA));
ok('iOS: 60x60@2x preferred over the iPad icon', icon('com.example.ios.one').file === 'AppIcon60x60@2x.png' && /converted to a standard PNG for display, the file is unchanged/.test(icon('com.example.ios.one').note));
ok('iOS: broken icon → no icon + a note', !icon('com.example.ios.two') && res.errors.some(e => /com\.example\.ios\.two .*not a PNG VIPER can convert/.test(e)));
ok('iOS: no Info.plist → icon not linked to any app', Object.keys(res.icons).length === 4 && res.errors.some(e => e.includes(G3) && /not linked/.test(e)));
ok('shrink hook used for every kept icon', shrinkCalls === 4, shrinkCalls);
ok('evidence copies unchanged', [samsung, pixel, g1icon].map(stat).join() === before.join() && !fs.existsSync(samsung + '-journal'));
const VERDICT = /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i;
ok('no verdict words', !Object.values(res.icons).some(i => VERDICT.test(i.note)) && !res.errors.some(e => VERDICT.test(e)));
ok('nothing in the list → empty result', (() => { const r = IC.parseAppIcons([]); return Object.keys(r.icons).length === 0 && r.sources.length === 0; })());
{
    const junk = path.join(TMP, 'junk.db'); fs.writeFileSync(junk, 'not sqlite');
    const r = IC.parseAppIcons([{ kind: 'launcher-icons', destPath: junk, srcPath: 'data/data/x.launcher/databases/Icon.db' }]);
    ok('unreadable launcher cache: not read, error kept', r.sources[0].read === false && r.errors.length === 1);
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
