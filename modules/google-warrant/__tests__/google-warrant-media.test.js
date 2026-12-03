/**
 * Google Warrant — media outside Google Photos (synthetic data only).
 *
 *   node modules/google-warrant/__tests__/google-warrant-media.test.js
 *
 * Covers: content sniffing for files with no / odd extensions (Drive Docs,
 * Gemini ".gtraw" uploads, the CyberTip image), Google's "photo.png(1)"
 * duplicate names, Drive parts with any Resource name, per-product ZIPs the
 * officer already extracted to folders (plain and Field Security encrypted),
 * and the Photos & Media tab listing pictures / videos from every part.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const AdmZip = require(path.join(ROOT, 'node_modules', 'adm-zip'));
const P = require(path.join(ROOT, 'modules', 'google-warrant', 'google-warrant-parser.js'));

let pass = 0, fail = 0;
function ok(c, m) { if (c) pass++; else { fail++; console.log('FAIL', m); } }
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-media-'));

const BANNER = '****All information contained alongside this file within the ZIP container is Confidential and Proprietary****\nGoogle LLC\n';
const summary = (svc, res) => BANNER + 'Originating Identifier: subject@example.com [Google Account]\nResolved Identifier: 100000000001\n' +
    `Service: ${svc}\nResource: ${res}\nStart of date range: 2024-01-01\nEnd of date range: 2024-06-30\n`;
const JPEG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0]), Buffer.alloc(300, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(300, 3)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(300, 1)]);
const MKV = Buffer.concat([Buffer.from([0x1A, 0x45, 0xDF, 0xA3]), Buffer.alloc(300, 2)]);
const DOCX = (() => { const z = new AdmZip(); z.addFile('[Content_Types].xml', Buffer.from('<Types/>')); z.addFile('word/document.xml', Buffer.from('<w:document/>')); return z.toBuffer(); })();
const META = JSON.stringify({ title: 'x', createdTime: '2024-01-02T00:00:00Z' });

// Fake Field Security: "VIPENC" + XOR'd bytes.
const MAGIC = Buffer.from('VIPENC');
const security = {
    isUnlocked: () => true,
    isEncryptedBuffer: b => !!b && b.length >= 6 && b.subarray(0, 6).equals(MAGIC),
    decryptBuffer: b => Buffer.from(b.subarray(6)).map(x => x ^ 0x5A),
};
const encrypt = b => Buffer.concat([MAGIC, Buffer.from(b).map(x => x ^ 0x5A)]);

function partFiles(driveRes) {
    const gem = {};
    for (let i = 1; i <= 4; i++) gem[`My Activity/Gemini Apps/upload_${i}.gtraw`] = i % 2 ? JPEG : PNG;
    gem['My Activity/Gemini Apps/big.gtraw'] = MKV;
    gem['My Activity/Gemini Apps/MyActivity.html'] = '<html><body><div class="mdl-cell">Gemini Apps</div></body></html>';
    return {
        'part1.zip': Object.assign({ 'summary.txt': summary('My Activity', 'My Activity') }, gem),
        'part2.zip': {
            'summary.txt': summary('Drive', driveRes),
            'Drive/photo.png': PNG, 'Drive/photo.png(1)': PNG,
            'Drive/photo.json': META, 'Drive/photo.json(1)': META,
            'Drive/My Notes': DOCX,
            'Drive/FILM/clip.mp4': MP4, 'Drive/FILM/still.jpg': JPEG, 'Drive/FILM/clip.json': META,
        },
        'Google-CT-RPT-1.zip': { 'Google-CT-RPT-1.txt': 'Google-CT-RPT-1', 'image_1': JPEG },
        'part9.zip': { 'summary.txt': summary('Google Pay', 'Billing'), 'NoRecords.txt': 'There are no responsive records.' },
    };
}

/** Write a synthetic return; parts listed in `asDir` are written as extracted folders. */
function writeReturn(name, driveRes, asDir = [], enc = false) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [zipName, files] of Object.entries(partFiles(driveRes))) {
        if (asDir.includes(zipName)) {
            for (const [n, d] of Object.entries(files)) {
                const f = path.join(dir, zipName.replace(/\.zip$/, ''), ...n.split('/'));
                fs.mkdirSync(path.dirname(f), { recursive: true });
                const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
                fs.writeFileSync(f, enc ? encrypt(buf) : buf);
            }
        } else {
            const z = new AdmZip();
            for (const [n, d] of Object.entries(files)) z.addFile(n, Buffer.isBuffer(d) ? d : Buffer.from(d));
            z.writeZip(path.join(dir, zipName));
        }
    }
    return dir;
}

async function parse(input, label, extra = {}) {
    const media = path.join(TMP, 'media-' + label);
    fs.mkdirSync(media, { recursive: true });
    const r = await new P().parseOuterZip(input, Object.assign({ mediaRoot: media, inputName: label }, extra));
    return { r, media };
}

const driveByName = (r) => Object.fromEntries((r.driveFiles || []).filter(f => f._isFile).map(f => [f.name, f]));
const rawOther = (r) => {
    const out = {};
    for (const b of Object.values(r.rawSections || {})) for (const o of (b.other || [])) out[o.name.split('/').pop()] = o;
    return out;
};

function checkReturn(r, media, label) {
    const errs = (r._diagnostics && r._diagnostics.errors) || [];
    ok(errs.length === 0, `${label}: no errors ` + JSON.stringify(errs.map(e => e.error)));
    const d = driveByName(r);
    ok(d['photo.png'] && d['photo.png'].mimeType === 'image/png', `${label}: Drive photo.png is image/png`);
    ok(d['photo.png(1)'] && d['photo.png(1)'].mimeType === 'image/png', `${label}: Drive duplicate photo.png(1) is image/png`);
    ok(d['clip.mp4'] && d['clip.mp4'].mimeType === 'video/mp4', `${label}: Drive clip.mp4 is video/mp4`);
    ok(d['still.jpg'] && d['still.jpg'].mimeType === 'image/jpeg', `${label}: Drive still.jpg is image/jpeg`);
    ok(d['My Notes'] && /wordprocessingml/.test(d['My Notes'].mimeType), `${label}: extensionless Drive Doc sniffed as docx`);
    ok(!d['photo.json(1)'] && !d['photo.json'], `${label}: Drive JSON (incl. json(1)) is metadata, not a file`);
    ok((r.driveFiles || []).filter(f => !f._isFile).length === 3, `${label}: 3 Drive metadata records`);
    for (const f of Object.values(d)) ok(f.relPath && fs.existsSync(path.join(media, ...f.relPath.split('/'))), `${label}: ${f.name} copied to the case folder`);
    const o = rawOther(r);
    ok(o['upload_1.gtraw'] && o['upload_1.gtraw'].mimeType === 'image/jpeg', `${label}: Gemini upload_1.gtraw sniffed image/jpeg`);
    ok(o['upload_2.gtraw'] && o['upload_2.gtraw'].mimeType === 'image/png', `${label}: Gemini upload_2.gtraw sniffed image/png`);
    ok(o['big.gtraw'] && o['big.gtraw'].mimeType === 'video/x-matroska', `${label}: Gemini big.gtraw sniffed video/x-matroska`);
    ok(o['image_1'] && o['image_1'].mimeType === 'image/jpeg', `${label}: CyberTip extensionless image_1 sniffed image/jpeg`);
    return { d, o };
}

(async () => {
    // ═══ 1. Name / byte helpers ═══
    {
        ok(P.baseName('photo.png(1)') === 'photo.png' && P.baseName('a (12)') === 'a' && P.baseName('x.jpg') === 'x.jpg', 'baseName strips "(n)" duplicate markers');
        ok(P.extOf('Drive/photo.PNG(1)') === 'png' && P.extOf('My Notes') === '' && P.extOf('.hidden') === '', 'extOf ignores "(n)" and dot-files');
        ok(P.mimeFromName('a.png(1)') === 'image/png' && P.mimeFromName('b.MOV') === 'video/quicktime' && P.mimeFromName('c.gtraw') === null && P.mimeFromName('noext') === null, 'mimeFromName');
        const S = P.sniffMimeBuffer;
        ok(S(JPEG) === 'image/jpeg' && S(PNG) === 'image/png' && S(Buffer.from('GIF89a....')) === 'image/gif', 'sniff jpeg / png / gif');
        ok(S(MP4) === 'video/mp4' && S(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(8)])) === 'video/quicktime', 'sniff mp4 / mov');
        ok(S(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(8)])) === 'image/heic', 'sniff heic');
        ok(S(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(8)])) === 'audio/mp4', 'sniff m4a');
        ok(S(MKV) === 'video/x-matroska' && S(Buffer.concat([MKV.subarray(0, 4), Buffer.from('....webm'), Buffer.alloc(20)])) === 'video/webm', 'sniff mkv / webm');
        ok(S(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])) === 'image/webp', 'sniff webp');
        ok(S(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')])) === 'audio/wav', 'sniff wav');
        ok(S(Buffer.from('ID3\x03\x00\x00\x00')) === 'audio/mpeg' && S(Buffer.from([0xFF, 0xFB, 0x90, 0x00])) === 'audio/mpeg', 'sniff mp3 (ID3 + frame sync)');
        ok(S(Buffer.from('OggS\x00\x02')) === 'audio/ogg' && S(Buffer.from('%PDF-1.7')) === 'application/pdf', 'sniff ogg / pdf');
        const bmp = Buffer.alloc(64); bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(40, 14);
        ok(S(bmp) === 'image/bmp', 'sniff bmp');
        ok(S(DOCX) === P.mimeFromName('a.docx'), 'sniff docx (Office ZIP)');
        const plainZip = (() => { const z = new AdmZip(); z.addFile('a.txt', Buffer.from('hi')); return z.toBuffer(); })();
        ok(S(plainZip) === 'application/zip', 'sniff plain zip');
        ok(S(Buffer.from('just some text here')) === null && S(Buffer.from('ab')) === null && S(null) === null, 'text / short / null → null');
        ok(P.fileMime('x.png(1)', null) === 'image/png', 'fileMime trusts the name first');
        const tmpF = path.join(TMP, 'noext'); fs.writeFileSync(tmpF, JPEG);
        ok(P.fileMime('noext', tmpF) === 'image/jpeg' && P.fileMime('noext', path.join(TMP, 'missing')) === 'application/octet-stream', 'fileMime sniffs, else octet-stream');
    }

    // ═══ 2. ZIP parts; Drive Resource names other than "Drive Files" ═══
    for (const res of ['Drive Files', 'Content']) {
        const dir = writeReturn('zip-' + res.replace(/\W/g, ''), res);
        const { r, media } = await parse(dir, 'zip' + res.replace(/\W/g, ''));
        checkReturn(r, media, `zip/${res}`);
    }

    // ═══ 3. Extracted per-product folders ═══
    {
        const dir = writeReturn('dirs', 'Drive Files', ['part1.zip', 'part2.zip']);
        ok(P.FolderReader.isExtractedPart(path.join(dir, 'part2')) && !P.FolderReader.isExtractedPart(dir), 'isExtractedPart: part folder yes, return folder (has ZIPs) no');
        ok(!P.FolderReader.isExtractedPart(path.join(dir, 'part2', 'Drive')), 'isExtractedPart: a sub-folder with no summary is not a part');
        const ents = new P.FolderReader(dir).getEntries();
        const dirEnts = ents.filter(e => e._dir).map(e => e.entryName).sort();
        ok(dirEnts.join() === 'part1,part2', 'folder import lists extracted parts as single entries');
        ok(!ents.some(e => /photo\.png/.test(e.entryName)), 'files inside an extracted part are not listed loose');
        const { r, media } = await parse(dir, 'dirs');
        checkReturn(r, media, 'extracted folders');

        // The officer picks one extracted part folder directly.
        const one = await parse(path.join(dir, 'part2'), 'onepart');
        const d1 = driveByName(one.r);
        ok(d1['photo.png(1)'] && d1['photo.png(1)'].mimeType === 'image/png' && d1['My Notes'], 'picking one extracted part folder reads it as that part');

        // A list of picks: one ZIP + one extracted folder.
        const lst = await parse([path.join(dir, 'Google-CT-RPT-1.zip'), path.join(dir, 'part1')], 'list');
        const ol = rawOther(lst.r);
        ok(ol['image_1'] && ol['image_1'].mimeType === 'image/jpeg' && ol['upload_1.gtraw'] && ol['upload_1.gtraw'].mimeType === 'image/jpeg', 'file list: ZIP + extracted folder both read');
        const fl = new P.FileListReader([path.join(dir, 'part2')]).getEntries();
        ok(fl.length === 1 && fl[0]._dir && fl[0].entryName === 'part2', 'FileListReader: a picked part folder is one entry named after the folder');

        // DirPartReader lists every file with "/" names.
        const dp = new P.DirPartReader(path.join(dir, 'part2')).getEntries().map(e => e.entryName).sort();
        ok(dp.includes('Drive/FILM/clip.mp4') && dp.includes('summary.txt') && dp.includes('Drive/photo.png(1)'), 'DirPartReader walks the whole part with relative names');
    }

    // ═══ 4. Extracted folders copied with Field Security (encrypted files) ═══
    {
        const dir = writeReturn('enc', 'Drive Files', ['part2.zip'], true);
        ok(!P.FolderReader.isExtractedPart(path.join(dir, 'part2')), 'encrypted part: not detected without the key');
        ok(P.FolderReader.isExtractedPart(path.join(dir, 'part2'), security), 'encrypted part: detected when unlocked');
        const { r, media } = await parse(dir, 'enc', { security });
        const d = driveByName(r);
        ok(d['photo.png(1)'] && d['photo.png(1)'].mimeType === 'image/png', 'encrypted part: Drive duplicate read as image/png');
        ok(d['My Notes'] && /wordprocessingml/.test(d['My Notes'].mimeType), 'encrypted part: extensionless Doc sniffed after decrypting');
        const saved = d['still.jpg'] && path.join(media, ...d['still.jpg'].relPath.split('/'));
        ok(saved && fs.existsSync(saved) && fs.readFileSync(saved).equals(JPEG), 'encrypted part: copied file is decrypted');
    }

    // ═══ 5. Photos & Media tab: every picture / video of the return ═══
    {
        const flagsSrc = fs.readFileSync(path.join(ROOT, 'modules', '_shared', 'warrant-flags.js'), 'utf8');
        const modSrc = fs.readFileSync(path.join(ROOT, 'modules', 'google-warrant', 'google-warrant-module.js'), 'utf8');
        const uiSrc = fs.readFileSync(path.join(ROOT, 'modules', 'google-warrant', 'google-warrant-ui.js'), 'utf8');
        const makeEl = (id) => ({ id, innerHTML: '', textContent: '', style: {}, value: '',
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [], appendChild() {}, remove() {}, addEventListener() {}, setAttribute() {} });
        const store = new Map();
        const sb = {
            console, JSON, Math, Date, Object, Array, String, Number, Set, Map, Promise, Error, RegExp, isNaN, isFinite, parseInt, parseFloat,
            setTimeout: () => 0, clearTimeout() {},
            localStorage: { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
            document: { readyState: 'complete', getElementById: () => null, querySelectorAll: () => [], createElement: () => makeEl('x'), addEventListener() {}, removeEventListener() {}, body: { appendChild() {} } },
            viperToast() {},
            electronAPI: {},
        };
        sb.window = sb; sb.globalThis = sb;
        vm.createContext(sb);
        vm.runInContext(flagsSrc, sb, { filename: 'warrant-flags.js' });
        vm.runInContext(modSrc, sb, { filename: 'google-warrant-module.js' });
        vm.runInContext(uiSrc, sb, { filename: 'google-warrant-ui.js' });
        const UI = sb.window.GoogleWarrantUI;

        ok(UI.mediaMime({ name: 'photo.png(1)', mimeType: 'application/octet-stream' }) === 'image/png', 'mediaMime guesses png(1) on older octet-stream records');
        ok(UI.mediaMime({ filename: 'Drive/a.MOV' }) === 'video/quicktime' && UI.mediaMime({ name: 'x.jpg', mimeType: 'application/pdf' }) === 'application/pdf', 'mediaMime: guesses only when no type; keeps a real type');
        ok(UI.mediaMime({ name: 'noext', mimeType: 'application/octet-stream' }) === 'application/octet-stream', 'mediaMime: unknown stays unknown');

        // A record shaped like an import from the parser above (and an older one).
        const imp = {
            id: 'm1', fileName: 'ret', accountEmail: 'subject@example.com', emails: [], locationRecords: [],
            photos: [
                { filename: 'IMG_1.jpg', relPath: 'GooglePhotos/IMG_1.jpg', mimeType: 'image/jpeg', isMedia: true, size: 2048, category: 'GooglePhotos.PhotoResourceLegal', bundle: 'part15' },
                { filename: 'IMG_1.json', relPath: 'GooglePhotos/IMG_1.json', mimeType: 'application/json', isMedia: false },
                { filename: 'lost.jpg', isMedia: true, stub: true },
            ],
            driveFiles: [
                { _isFile: true, name: 'photo.png', mimeType: 'image/png', size: 300, relPath: 'Drive.Files/photo.png' },
                { _isFile: true, name: 'photo.png(1)', mimeType: 'application/octet-stream', size: 300, relPath: 'Drive.Files/photo.png(1)' },
                { _isFile: true, name: 'clip.mp4', mimeType: 'video/mp4', size: 300, relPath: 'Drive.Files/clip.mp4' },
                { _isFile: true, name: 'My Notes', mimeType: 'application/octet-stream', size: 300, relPath: 'Drive.Files/My Notes' },
                { _isFile: true, name: 'unsaved.jpg', mimeType: 'image/jpeg', size: 1, relPath: null, stub: true },
                { title: 'meta only' },
            ],
            rawSections: {
                'MyActivity.MyActivity': { html: [], csv: [], json: [], other: [
                    { name: 'My Activity/Gemini Apps/upload_1.gtraw', size: 300, relPath: 'MyActivity.MyActivity/upload_1.gtraw', mimeType: 'image/jpeg' },
                    { name: 'My Activity/Gemini Apps/big.gtraw', size: 300, relPath: 'MyActivity.MyActivity/big.gtraw', mimeType: 'video/x-matroska' },
                    { name: 'notes.txt', size: 3, relPath: 'MyActivity.MyActivity/notes.txt', mimeType: 'text/plain', text: 'abc' },
                    { name: 'lost.bin', size: 1, relPath: null },
                ] },
                'CyberTip.Report': { html: [], csv: [], json: [], other: [
                    { name: 'image_1', size: 300, relPath: 'CyberTip.Report/image_1', mimeType: 'image/jpeg' },
                    { name: 'dup.jpg', size: 300, relPath: 'Drive.Files/photo.png', mimeType: 'image/png' },
                ] },
            },
        };
        const items = UI.mediaItems(imp);
        const rels = items.map(p => p.relPath);
        ok(items.length === 7, 'mediaItems: 1 Photos + 3 Drive + 2 Gemini + 1 CyberTip = 7 (got ' + items.length + ': ' + rels.join(', ') + ')');
        ok(rels.includes('Drive.Files/photo.png(1)') && !rels.includes('Drive.Files/My Notes'), 'mediaItems: png(1) in, Drive Doc out');
        ok(rels.includes('MyActivity.MyActivity/upload_1.gtraw') && rels.includes('MyActivity.MyActivity/big.gtraw') && rels.includes('CyberTip.Report/image_1'), 'mediaItems: Gemini uploads + CyberTip image in');
        ok(!rels.includes('MyActivity.MyActivity/notes.txt') && !rels.some(r => !r), 'mediaItems: text and unsaved files skipped');
        ok(rels.filter(r => r === 'Drive.Files/photo.png').length === 1, 'mediaItems: a file is listed once');
        ok(items.find(p => p.relPath === 'Drive.Files/photo.png(1)').mimeType === 'image/png', 'mediaItems: guessed type carried on the item');
        ok(UI.mediaItems({}).length === 0 && UI.mediaItems(null).length === 0, 'mediaItems: empty / null record');

        const m = new sb.window.GoogleWarrantModule('c1', 'CASE-1', 'Case');
        const ui = new UI('cont', m);
        m.ui = ui; sb.googleWarrantUI = ui;
        m.imports = [imp];

        const nav = ui._renderNav(imp);
        ok(/data-section="photos"[\s\S]*?Photos &amp; Media|data-section="photos"[\s\S]*?Photos & Media/.test(nav), 'nav shows Photos & Media');
        const badge = /data-section="photos"[\s\S]*?gwp-nav-badge">([\d,]+)</.exec(nav);
        ok(badge && badge[1] === '8', 'Photos & Media count = 7 media + 1 not-extracted (got ' + (badge && badge[1]) + ')');
        ok(/data-section="photos"/.test(ui._renderNav({ id: 'x', emails: [], locationRecords: [], driveFiles: [{ _isFile: true, name: 'a.jpg', mimeType: 'image/jpeg', relPath: 'Drive.Files/a.jpg' }] })), 'Photos & Media tab shows for a Drive-only return');

        const ph = ui._renderPhotos(imp);
        for (const rel of ['GooglePhotos/IMG_1.jpg', 'Drive.Files/photo.png(1)', 'Drive.Files/clip.mp4', 'MyActivity.MyActivity/upload_1.gtraw', 'CyberTip.Report/image_1'])
            ok(ph.includes(`gwp-photo-thumb" data-rel="${rel}"`), 'Photos & Media tile for ' + rel);
        ok(/data-rel="Drive\.Files\/clip\.mp4" data-video="1"/.test(ph) && /data-rel="MyActivity\.MyActivity\/big\.gtraw" data-video="1"/.test(ph), 'videos marked as video');
        ok(/gwp-count-badge">7</.test(ph), 'Photos & Media header count 7');
        ok(/data-filter="Drive"/.test(ph) && /data-filter="CyberTip\.Report"/.test(ph) && /data-filter="MyActivity\.MyActivity"/.test(ph), 'filter chips per source');
        ok(/From: part15 \(1\)/.test(ph) && !/undefined/.test(ph), 'bundle line lists only items with a bundle');
        ok(ui._currentPhotos.length === 7, 'lightbox list = the media list');

        const lists = ui._driveLists(imp);
        const names = (a) => (a || []).map(f => f.name);
        ok(lists && names(lists.image).includes('photo.png(1)') && names(lists.image).includes('photo.png'), '_driveLists: png(1) is an image');
        ok(lists && names(lists.video).includes('clip.mp4') && !names(lists.image).includes('My Notes'), '_driveLists: video + Doc not an image');
        ok(ui._driveAsPhotos(lists.image).find(p => p.filename === 'photo.png(1)').mimeType === 'image/png', 'Drive lightbox list carries the guessed type');

        const files = ui._renderFiles(imp);
        ok(/data-rel="Drive\.Files\/photo\.png\(1\)"/.test(files), 'Files tab shows png(1) as a picture');
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`google-warrant-media: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
