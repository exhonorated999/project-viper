/**
 * Translation in flagged-message reports: request checks, snapshot, HTML,
 * per-page legend/caveat, embedded Chinese fonts, and the electron-main
 * report handlers (lifted out of electron-main.js and run with a real
 * translation store in a temp folder). Example data only.
 * Run: node modules\translation\__tests__\translation-report.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createRequire } = require('module');
const TR = require('../translation-report.js');
const { createTranslationStore } = require('../translation-store.js');
const PL = require('../pack-list.js');

const REPO = path.join(__dirname, '..', '..', '..');
let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}
const sha = (t) => crypto.createHash('sha256').update(String(t), 'utf8').digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-trreport-'));

// ─── sanitizeRequest ───────────────────────────────────────────────────
ok('null request → null', TR.sanitizeRequest(null) === null);
ok('no noteKey → null', TR.sanitizeRequest({ sections: { sms: { items: { 1: {} } } } }) === null);
ok('no sections → null', TR.sanitizeRequest({ noteKey: 'cellebrite|x', sections: {} }) === null);
{
    const r = TR.sanitizeRequest({
        noteKey: 'cellebrite|x', layout: 'weird', pdf: 'yes', notes: false, createdBy: 'Det. Example',
        extraction: { label: 'Example phone', vendorLabel: 'Cellebrite', sourcePath: 'C:\\x\\EvidenceCollection.ufdx' },
        sections: {
            sms: { keyField: 'id', items: {
                1: { rid: 'message:1', lang: 'zh-Hans', langBy: 'det', state: 'ok', note: 'secret note', time: { display: '2026-01-02 03:04', basis: 'UTC' } },
                2: { rid: 'message:2', lang: '<script>', langBy: 'bogus', state: 'nope' },
            } },
            'bad id!': { items: { 1: {} } },
            calls: 'not an object',
        },
    });
    ok('layout defaults to side', r.layout === 'side');
    ok('pdf only when === true', r.pdf === false);
    ok('notes off strips the note', r.sections.sms.items[1].note === '');
    ok('bad lang → und', r.sections.sms.items[2].lang === 'und');
    ok('bad langBy → det', r.sections.sms.items[2].langBy === 'det');
    ok('bad state → none', r.sections.sms.items[2].state === 'none');
    ok('bad section ids dropped', Object.keys(r.sections).join() === 'sms');
    ok('extraction kept', r.extraction.vendorLabel === 'Cellebrite' && r.createdBy === 'Det. Example');
    const r2 = TR.sanitizeRequest({ noteKey: 'k', layout: 'stacked', pdf: true, engineLine: false, sections: { s: { keyField: 'a b', items: { x: { reason: 'r'.repeat(1000) } } } } });
    ok('stacked + pdf + engineLine off', r2.layout === 'stacked' && r2.pdf === true && r2.engineLine === false);
    ok('bad keyField → id', r2.sections.s.keyField === 'id');
    ok('reason clamped', r2.sections.s.items.x.reason.length === 300);
}

// ─── buildSnapshot ─────────────────────────────────────────────────────
function snapFixture(o) {
    const opts = o || {};
    const req = TR.sanitizeRequest({
        noteKey: 'cellebrite|x', layout: opts.layout || 'side', createdBy: 'Det. Example',
        extraction: { label: 'Example phone', vendorLabel: 'Cellebrite', sourcePath: 'C:\\x\\a.ufdx' },
        sections: { sms: { keyField: 'id', items: {
            1: { rid: 'message:1', lang: 'zh-Hans', langBy: 'det', state: 'ok', note: 'Check with translator', thread: 'Example thread', app: 'SMS', dir: 'Received',
                 time: { display: '2026-01-02 03:04:05', basis: 'UTC — stored by the reader' }, provenance: { vendorLabel: 'Cellebrite', sourcePath: 'C:\\x\\a.ufdx', locator: 'mmssms.db › sms › row 1' } },
            2: { rid: 'message:2', lang: 'es', langBy: 'thread', state: 'ok' },
            3: { rid: 'message:3', lang: 'en', langBy: 'det', state: 'en' },
            4: { rid: 'message:4', lang: 'ar', langBy: 'msg', state: 'pending' },
            6: { rid: 'message:6', lang: 'und', langBy: 'det', state: 'none', reason: 'no language assigned (too short)' },
            7: { rid: 'message:7', lang: 'zh-Hant', langBy: 'det', state: 'ok' },
        } } },
    });
    const items = [
        { id: 1, body: '你好，明天见' },
        { id: 2, body: 'hola amigo (edited)' },
        { id: 3, body: 'see you tomorrow' },
        { id: 4, body: 'مرحبا' },
        { id: 5, body: 'not sent by the renderer' },
        { id: 6, body: 'ok' },
        { id: 7, body: '明天見' },
    ];
    const rows = {
        'message:1': { h: sha('你好，明天见'), src: 'zh-Hans', text: 'Hello, see you tomorrow', status: 'ok', pack: 'zh-Hans-en@1.0.0', packVersion: '1.0.0', modelVersion: 'm1', engine: 'bergamot-wasm', engineVersion: '0.6.0', jobId: 'job-1', at: '2026-01-03T10:00:00.000Z' },
        'message:2': { h: sha('hola amigo'), src: 'es', text: 'hello friend', status: 'ok', pack: 'es-en@1.0.0', packVersion: '1.0.0' },
        'message:7': { h: sha('明天見'), src: 'zh-Hans', text: 'wrong src', status: 'ok', pack: 'zh-Hans-en@1.0.0' },
    };
    const doc = opts.noDoc ? null : { rows };
    return TR.buildSnapshot({
        req, sections: { sms: items }, textOf: (sid, it) => it.body, doc, loadError: opts.loadError,
        current: (d, rid) => d.rows[rid] || null, textHash: sha, packList: PL.BUILTIN_PACKS, engine: PL.ENGINE,
        langName: (l) => ({ 'zh-Hans': 'Chinese (Simplified)', es: 'Spanish', ar: 'Arabic', en: 'English', 'zh-Hant': 'Chinese (Traditional)' }[l] || l),
        now: '2026-01-04T00:00:00.000Z',
    });
}
const S = snapFixture();
const E = S.sections.sms;
ok('snapshot format + caveat', S.format === 'viper-translation-report' && S.caveat === TR.CAVEAT && S.asOf === '2026-01-04T00:00:00.000Z');
ok('entries aligned with items', E.length === 7);
ok('1: translated (hash matches)', E[0].state === 'ok' && E[0].text === 'Hello, see you tomorrow' && E[0].sourceSha256 === sha('你好，明天见'), E[0]);
ok('1: engine/pack/job carried', E[0].pack === 'zh-Hans-en@1.0.0' && E[0].jobId === 'job-1' && E[0].engineVersion === '0.6.0');
ok('1: note kept', E[0].note === 'Check with translator');
ok('2: text differs → not translated', E[1].state === 'none' && /differs/.test(E[1].reason), E[1]);
ok('3: English', E[2].state === 'en');
ok('4: pending reason', E[3].state === 'none' && /still running/.test(E[3].reason));
ok('5: not sent → none', E[4].state === 'none' && /no translation information/.test(E[4].reason));
ok('6: reason passed through', E[5].reason === 'no language assigned (too short)');
ok('7: translated from another language → not used', E[6].state === 'none');
ok('counts', S.counts.messages === 7 && S.counts.translated === 1 && S.counts.english === 1 && S.counts.notTranslated === 5 && S.counts.notes === 1, S.counts);
ok('packs: only used packs, with SHA-256 from the pack list', S.packs.length === 1 && S.packs[0].packId === 'zh-Hans-en'
    && S.packs[0].sha256 === PL.BUILTIN_PACKS.find(p => p.packId === 'zh-Hans-en').sha256 && /^[0-9a-f]{64}$/.test(S.packs[0].sha256), S.packs);
ok('engine in snapshot', S.engine && S.engine.id === PL.ENGINE.id);
{
    const L = snapFixture({ noDoc: true, loadError: 'Field Security was locked, so the translations could not be read' });
    ok('no doc → load error reason on every non-English message', L.sections.sms.filter(e => e.state === 'none' && /locked/.test(e.reason)).length === 4 && L.counts.translated === 0, L.sections.sms.map(e => e.reason));
}

// ─── messageHtml ───────────────────────────────────────────────────────
{
    const h = TR.messageHtml({ n: 1, entry: E[0], original: '你好，明天见', snap: S, head: { author: '+1 555 0100' } });
    ok('two columns, side layout', /tr-cols tr-side/.test(h) && /Original \(Chinese \(Simplified\)\)/.test(h) && />English</.test(h));
    ok('original has lang attr', /lang="zh-Hans" dir="auto"/.test(h));
    ok('boxed label', h.includes('<div class="tr-label">Machine translation · not certified</div>'));
    ok('engine line', /tr-engine">Bergamot 0\.6\.0 · pack zh-Hans-en 1\.0\.0 · model m1 · job job-1 · translated 2026-01-03 10:00:00 UTC/.test(h), h.match(/tr-engine[^<]*/));
    ok('header: number, dir, thread, app, time + basis', /#1/.test(h) && /Received/.test(h) && /Conversation: Example thread/.test(h) && /SMS/.test(h) && /2026-01-02 03:04:05 \(UTC — stored by the reader\)/.test(h));
    ok('provenance line', /Source: Cellebrite · C:\\x\\a\.ufdx · mmssms\.db › sms › row 1/.test(h));
    ok('note', /Investigator note:<\/b> Check with translator/.test(h));
    ok('language line', /Language: Chinese \(Simplified\) \(detected on this computer\)/.test(h));
    const st = TR.messageHtml({ n: 1, entry: E[0], original: 'x', snap: Object.assign({}, S, { layout: 'stacked', options: { engineLine: false, provenanceLine: false, notes: false } }) });
    ok('stacked + options off', /tr-cols tr-stacked/.test(st) && !/tr-engine/.test(st) && !/tr-prov/.test(st) && !/Investigator note/.test(st));
    const noProv = TR.messageHtml({ n: 2, entry: { state: 'none', lang: 'und', reason: 'r' }, original: 'y', snap: S });
    ok('missing provenance → "no value"', /Source: no value · no value · no value/.test(noProv) && /time: no value/.test(noProv));
    const en = TR.messageHtml({ n: 3, entry: E[2], original: 'see you tomorrow', snap: S });
    ok('English full width', /tr-full/.test(en) && /Language: English, no translation needed/.test(en) && !/tr-cols/.test(en));
    const none = TR.messageHtml({ n: 4, entry: E[3], original: 'مرحبا', snap: S });
    ok('not translated + reason', /Not translated · translation was still running/.test(none) && /lang="ar"/.test(none));
    const evil = TR.messageHtml({ n: 5, entry: Object.assign({}, E[0], { text: '<img src=x onerror=alert(1)> $& $1' }), original: '<script>alert(1)</script>', snap: S, head: { author: '<b>x</b>' } });
    ok('escapes original, translation and head', !/<script>/.test(evil) && !/<img /.test(evil) && /&lt;script&gt;/.test(evil) && /&lt;b&gt;x/.test(evil) && /\$&amp; \$1/.test(evil));
    const blank = TR.messageHtml({ n: 6, entry: null, original: '', snap: S });
    ok('no entry / no text handled', /\(no text\)/.test(blank) && /Not translated/.test(blank));
}

// ─── corrections (unit) ────────────────────────────────────────────────
{
    const c = (machineText, text, extra) => Object.assign({ state: 'ok', machineText, text, corrected: { by: 'Det. A', at: '2026-02-01T01:02:03.000Z', reason: '', earlier: [] } }, extra || {});
    ok('correctionHtml: not corrected → empty', TR.correctionHtml(E[0], {}) === '');
    const same = TR.correctionHtml(c('Hello there', 'Hello there'), {});
    ok('correctionHtml: identical → "No word changes"', /No word changes/.test(same) && !/tr-del|tr-ins/.test(same));
    ok('correctionHtml: reason absent → "not given"', /Reason: not given · Machine output retained in VIPER\./.test(same));
    const d = TR.correctionHtml(c('meet at the old bridge', 'meet at the new bridge'), {});
    ok('correctionHtml: removed struck, added bold underlined, order', /<s class="tr-del">old<\/s>/.test(d) && /<b class="tr-ins"><u>new<\/u><\/b>/.test(d) && d.indexOf('tr-del') < d.indexOf('tr-ins'));
    ok('correctionHtml: diff off', !/tr-diff/.test(TR.correctionHtml(c('a b', 'a c'), { diff: false })));
    const ev = TR.correctionHtml(c('<x> a', '<y> a', { corrected: { by: '<b>', at: 'x', reason: '<i>', earlier: [{ by: 'P', at: '2026-01-01T00:00:00.000Z' }, { by: 'Q', at: '2026-01-02T00:00:00.000Z' }] } }), {});
    ok('correctionHtml: escapes words, user, reason', !/<x>|<y>|<b>|<i>/.test(ev) && /&lt;x&gt;/.test(ev) && /&lt;y&gt;/.test(ev));
    ok('correctionHtml: plural earlier line', /2 earlier corrections: P, 2026-01-01 00:00:00 UTC; Q, 2026-01-02 00:00:00 UTC/.test(ev));
    const legendOff = TR.legendText({ counts: { corrected: 0 } });
    const legendOn = TR.legendText({ counts: { corrected: 2 }, options: { diff: true } });
    ok('legend: corrected sentence only when corrections exist', !/corrected/.test(legendOff) && legendOn.includes(TR.LABEL_CORRECTED) && legendOn.includes(TR.DIFF_LEGEND));
    ok('legend: diff off drops diff sentence', !TR.legendText({ counts: { corrected: 1 }, options: { diff: false } }).includes(TR.DIFF_LEGEND));
    ok('sanitizeRequest: diff default on, false kept', TR.sanitizeRequest({ noteKey: 'k', sections: { s: { items: { 1: {} } } } }).diff === true
        && TR.sanitizeRequest({ noteKey: 'k', diff: false, sections: { s: { items: { 1: {} } } } }).diff === false);
}

// ─── decorate ──────────────────────────────────────────────────────────
{
    const base = '<!DOCTYPE html><html><head><title>t</title></head><body>\n<h1>Report</h1>\n<!--viper-translation-summary-->\n<p>cost $& $1 $$</p>\n</body></html>';
    const fonts = { faces: [{ id: 'sc', name: 'Noto Sans SC' }], css: '\n@font-face { font-family: "VIPER Noto Sans SC"; src: url(data:font/otf;base64,AAAA) }', note: 'Fonts note.' };
    const out = TR.decorate(base, S, fonts, '<!--viper-translation-summary-->');
    ok('style injected in head', out.indexOf('<style>') < out.indexOf('</head>') && /@font-face/.test(out) && /"VIPER Noto Sans SC"/.test(out));
    ok('summary before the marker, after the h1', out.indexOf('<h2>Translation</h2>') > out.indexOf('<h1>Report') && out.indexOf('<h2>Translation</h2>') < out.indexOf('<!--viper-translation-summary-->'));
    ok('print: heading kept with the summary, summary may split, items do not', /\.tr-sumwrap > h2 \{ break-after: avoid; \}/.test(out) && /\.tr-item \{ break-inside: avoid; \}/.test(out) && /\.tr-summary, table\.tr-page \{ break-inside: auto; \}/.test(out));
    ok('summary has caveat, packs with SHA-256, as-of', /tr-caveat-box/.test(out) && out.includes(S.packs[0].sha256) && /Translations as of/.test(out) && /2026-01-04 00:00:00 UTC/.test(out));
    ok('legend repeats (thead), caveat repeats (tfoot)', /<table class="tr-page"><thead><tr><td class="tr-page-cell"><div class="tr-legend">Original: the message as recorded \(left column\)/.test(out)
        && /<tfoot><tr><td class="tr-page-cell"><div class="tr-foot">Machine translation for investigative use only/.test(out));
    ok('font note in footer', /tr-fontnote">Fonts note\./.test(out));
    ok('$ patterns kept', out.includes('cost $& $1 $$'));
    ok('wrapper closed before </body>', /<\/td><\/tr><\/tbody><\/table>\n<\/body><\/html>$/.test(out));
    const noMarker = TR.decorate('<html><head></head><body class="x"><p>a</p></body></html>', S, null, '<!--nope-->');
    ok('no marker → summary at top of body', noMarker.indexOf('<h2>Translation</h2>') > noMarker.indexOf('<tbody><tr><td class="tr-page-cell">')
        && noMarker.indexOf('<h2>Translation</h2>') < noMarker.indexOf('<p>a</p>') && noMarker.indexOf('<tbody>') > noMarker.indexOf('<body class="x">'));
    ok('null snap → unchanged', TR.decorate(base, null, fonts) === base);
    const stacked = TR.decorate(base, Object.assign({}, S, { layout: 'stacked' }), null);
    ok('stacked legend wording', /\(top\)/.test(stacked) && /\(below\)/.test(stacked));
    ok('caveat text exact', TR.CAVEAT === 'Machine translation for investigative use only; not a certified translation. A certified translation by a qualified translator is required before this content is relied on in court.');
}

// ─── fonts ─────────────────────────────────────────────────────────────
const FONTS_DIR = path.join(REPO, 'modules', 'translation', 'report-fonts');
const WASM = path.join(REPO, 'node_modules', 'harfbuzzjs', 'dist', 'harfbuzz-subset.wasm');
{
    for (const f of TR.FONTS) {
        const buf = fs.readFileSync(path.join(FONTS_DIR, f.file));
        ok(`${f.file} matches pinned SHA-256`, crypto.createHash('sha256').update(buf).digest('hex') === f.sha256);
    }
    ok('license file present', /SIL OPEN FONT LICENSE/i.test(fs.readFileSync(path.join(FONTS_DIR, 'LICENSE-OFL.txt'), 'utf8')));
    const sc = TR.cmapRanges(fs.readFileSync(path.join(FONTS_DIR, TR.FONTS[0].file)));
    ok('SC covers 中 and kana', TR.covers(sc, 0x4E2D) && TR.covers(sc, 0x3042));
    ok('SC does not cover Hangul 한', !TR.covers(sc, 0xD55C));
    ok('needsCjk', TR.needsCjk(0x4E2D) && TR.needsCjk(0xD55C) && !TR.needsCjk(0x41) && !TR.needsCjk(0x0627));
    ok('cjkCodePoints unique', TR.cjkCodePoints('中中文 abc').length === 2);
    ok('textForFonts drops data URLs', TR.textForFonts('a "data:image/png;base64,' + 'A'.repeat(300) + '" 中').indexOf('AAAA') < 0);

    const F = TR.createReportFonts({ fs, path, crypto, fontsDir: FONTS_DIR, wasmPath: WASM });
    const t0 = Date.now();
    const r = F.embed('你好，明天见 こんにちは 한국 abc');
    ok('embed: SC face, small subset', r.faces.length >= 1 && r.faces[0].id === 'sc' && r.faces[0].bytes < 200000, r.faces);
    ok('embed: css is a data: font', /@font-face \{ font-family: "VIPER Noto Sans SC"; src: url\(data:font\/otf;base64,[A-Za-z0-9+/=]+\) format\("opentype"\)/.test(r.css));
    ok('embed: Hangul counted as missing', r.missing.includes(0xD55C) && r.missing.length === 2, r.missing);
    ok('embed: note states the missing count', /2 characters are not in the embedded font/.test(r.note), r.note);
    ok('embed: fast', Date.now() - t0 < 5000);
    const sub = Buffer.from(r.css.match(/base64,([A-Za-z0-9+/=]+)/)[1], 'base64');
    const subR = TR.cmapRanges(sub);
    ok('subset keeps the wanted characters', TR.covers(subR, 0x4F60) && TR.covers(subR, 0x3053) && !TR.covers(subR, 0x9F8D));
    const tr = F.embed('明天見 你好', { traditional: true });
    ok('traditional: TC first, both fonts embedded', tr.faces.map(f => f.id).join() === 'tc,sc', tr.faces);
    ok('no CJK → nothing embedded', F.embed('hello مرحبا').faces.length === 0);

    const badDir = path.join(tmp, 'badfonts');
    fs.mkdirSync(badDir, { recursive: true });
    for (const f of TR.FONTS) fs.writeFileSync(path.join(badDir, f.file), 'not the font');
    const bad = TR.createReportFonts({ fs, path, crypto, fontsDir: badDir, wasmPath: WASM }).embed('中文');
    ok('font hash mismatch → not used, stated', bad.faces.length === 0 && bad.errors.length === 2 && /does not match the SHA-256/.test(bad.note) && bad.missing.length === 2, bad.note);
}

// ─── electron-main handlers (lifted out and run here) ───────────────────
const MAIN = fs.readFileSync(path.join(REPO, 'electron-main.js'), 'utf8').replace(/\r\n/g, '\n');
function slice(startMark, endMark) {
    const a = MAIN.indexOf(startMark);
    if (a < 0) throw new Error('not found in electron-main.js: ' + startMark);
    const b = MAIN.indexOf(endMark, a);
    if (b < 0) throw new Error('end not found for ' + startMark);
    return MAIN.slice(a, b + endMark.length);
}
const SRC = [
    slice('let _trReportFontsSvc = null;', '\n}\n\n\n/**').replace(/\/\*\*$/, ''),
    slice('function _warrantMsgText(', '\n}\n'),
    slice('function _buildWarrantReportHtml(', '\n}\n'),
    slice('function _buildDatapilotReportHtml(', '\n}\n'),
    slice("ipcMain.handle('warrant-export-flags-bundle'", '\n});\n'),
    slice("ipcMain.handle('datapilot-export-flags-bundle'", '\n});\n'),
].join('\n');
ok('handlers pass translation through', /translation = null\n    \} = payload/.test(slice("ipcMain.handle('warrant-export-flags-bundle'", '\n});\n'))
    && /translation = null\n    \} = payload/.test(slice("ipcMain.handle('datapilot-export-flags-bundle'", '\n});\n')));
ok('PDF goes through the shared PDF queue', /_pdfChain\.then\(job, job\)/.test(SRC) && /_pdfChain = run\.catch/.test(SRC));

function makeMain(security, pdfResult) {
    const handlers = {};
    const pdfCalls = [];
    const casesDir = path.join(tmp, 'cases');
    const store = createTranslationStore({ fs, path, crypto, casesDir: () => casesDir, security: () => security });
    const fakePdf = async (o) => { pdfCalls.push(o); return pdfResult || { success: true, base64: Buffer.from('%PDF-1.7 example').toString('base64') }; };
    const factory = new Function('fs', 'path', 'crypto', 'require', '__dirname', '_translation', '_doSaveHtmlAsPdf', 'casesDir', 'security', 'ipcMain', 'console',
        'let _pdfChain = Promise.resolve();\n' + SRC + '\nreturn {};');
    const quiet = { log() {}, error() {}, warn() {} };
    factory(fs, path, crypto, createRequire(path.join(REPO, 'electron-main.js')), REPO, { store }, fakePdf, casesDir, security,
        { handle: (n, fn) => { handlers[n] = fn; } }, quiet);
    return { handlers, pdfCalls, store, casesDir };
}

const SEC_LOCKED = { isEnabled: () => true, isUnlocked: () => false, isEncryptedBuffer: () => false };
const CASE = 'TEST-2026-001';
const NOTE_KEY = 'cellebrite|c:/example/evidencecollection.ufdx';
const SMS_CFG = { id: 'sms', title: 'SMS / MMS', icon: '', renderHint: 'messages', columns: [
    { label: 'Kind', field: 'kind' }, { label: 'Direction', field: 'direction' }, { label: 'Address', field: 'address', type: 'mono' },
    { label: 'Contact', field: 'contactName' }, { label: 'Body', field: 'body', type: 'longtext' },
    { label: 'Attachments', field: 'attachmentCount' }, { label: 'When', field: 'timestamp', type: 'date' }] };
const CALLS_CFG = { id: 'calls', title: 'Call Log', renderHint: 'table', columns: [{ label: 'Number', field: 'number' }] };
const SMS = [
    { id: 11, direction: 'incoming', address: '+1 555 0100', body: '你好，明天见', timestamp: '2026-01-02T03:04:05Z' },
    { id: 12, direction: 'outgoing', address: '+1 555 0100', body: 'see you <tomorrow> $&', timestamp: '2026-01-02T03:05:05Z' },
    { id: 13, direction: 'incoming', address: '+1 555 0101', body: '明天見', timestamp: '2026-01-02T03:06:05Z' },
];
const trReq = (pdf) => ({
    noteKey: NOTE_KEY, layout: 'side', pdf: !!pdf, createdBy: 'Det. Example',
    extraction: { label: 'Example phone', vendorLabel: 'Cellebrite', sourcePath: 'C:\\example\\EvidenceCollection.ufdx' },
    sections: { sms: { keyField: 'id', items: {
        11: { rid: 'message:11', lang: 'zh-Hans', langBy: 'det', state: 'ok', provenance: { vendorLabel: 'Cellebrite', sourcePath: 'C:\\example\\EvidenceCollection.ufdx', locator: 'mmssms.db › sms › row 11' } },
        12: { rid: 'message:12', lang: 'en', langBy: 'det', state: 'en' },
        13: { rid: 'message:13', lang: 'zh-Hant', langBy: 'thread', state: 'ok' },
    } } },
});
const warrantPayload = (translation, bundleId) => ({
    caseNumber: CASE, bundleId, moduleSlug: 'cellebrite', moduleLabel: 'Cellebrite Extraction', moduleFolder: 'Cellebrite', bundleLabel: 'CW-001',
    sourceFileName: 'EvidenceCollection.ufdx', subjectInfo: { Device: 'Example' },
    sectionConfigs: [SMS_CFG, CALLS_CFG], sections: { sms: SMS, calls: [{ number: '+1 555 0102' }] },
    generatedAt: '2026-01-05T00:00:00.000Z', ...(translation ? { translation } : {}),
});

(async () => {
    const M = makeMain(null);
    // A translation row as translation-jobs writes it.
    const doc = M.store.load(CASE, NOTE_KEY);
    M.store.addRow(doc, 'message:11', { h: M.store.textHash('你好，明天见'), src: 'zh-Hans', tgt: 'en', text: 'Hello, see you tomorrow', status: 'ok',
        pack: 'zh-Hans-en@1.0.0', packVersion: '1.0.0', modelVersion: 'm1', engine: 'bergamot-wasm', engineVersion: '0.6.0', jobId: 'job-7', at: '2026-01-03T10:00:00.000Z' });
    M.store.addRow(doc, 'message:13', { h: M.store.textHash('明天見'), src: 'zh-Hant', tgt: 'en', text: 'See you tomorrow', status: 'ok',
        pack: 'zh-Hant-en@1.0.0', packVersion: '1.0.0', engine: 'bergamot-wasm', engineVersion: '0.6.0', jobId: 'job-8', at: '2026-01-03T10:01:00.000Z' });
    M.store.save(CASE, NOTE_KEY);

    // Original only (translation off) — unchanged report.
    const r0 = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(null, 'cw_off'));
    const h0 = fs.readFileSync(r0.reportHtmlPath, 'utf8');
    const j0 = JSON.parse(fs.readFileSync(r0.reportJsonPath, 'utf8'));
    ok('off: success, no pdf', r0.success && !r0.reportPdfPath && !r0.translation);
    ok('off: original only, no translation markup', !/tr-page|tr-item|Machine translation/.test(h0) && /你好，明天见/.test(h0) && !j0.translation);

    // Translation on, HTML.
    const r1 = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(false), 'cw_html'));
    const h1 = fs.readFileSync(r1.reportHtmlPath, 'utf8');
    const j1 = JSON.parse(fs.readFileSync(r1.reportJsonPath, 'utf8'));
    ok('on: success, counts returned', r1.success && r1.translation && r1.translation.translated === 2 && r1.translation.english === 1, r1);
    ok('on: no pdf unless asked', !r1.reportPdfPath && M.pdfCalls.length === 0);
    ok('on: report.json has the snapshot aligned with items', j1.translation && j1.translation.sections.sms.length === 3 && j1.translation.sections.sms[0].text === 'Hello, see you tomorrow' && j1.translation.sections.sms[1].state === 'en');
    ok('on: snapshot records the embedded fonts', j1.translation.fonts && j1.translation.fonts.embedded.length === 2 && j1.translation.fonts.missingCharacters === 0, j1.translation.fonts);
    ok('on: packs with SHA-256 in report.json', j1.translation.packs.map(p => p.packId).join() === 'zh-Hans-en,zh-Hant-en' && j1.translation.packs.every(p => /^[0-9a-f]{64}$/.test(p.sha256)));
    ok('on: bilingual items with label', (h1.match(/class="msg tr-item"/g) || []).length === 3 && /Hello, see you tomorrow/.test(h1) && /Machine translation · not certified/.test(h1));
    ok('on: original always shown', /你好，明天见/.test(h1) && /明天見/.test(h1) && /see you &lt;tomorrow&gt; \$&amp;/.test(h1));
    ok('on: provenance + header', /Source: Cellebrite · C:\\example\\EvidenceCollection\.ufdx · mmssms\.db › sms › row 11/.test(h1) && /#1/.test(h1) && /\+1 555 0100/.test(h1));
    ok('on: summary sits before the sections', h1.indexOf('<h2>Translation</h2>') > 0 && h1.indexOf('<h2>Translation</h2>') < h1.indexOf('SMS / MMS <span class="count">'));
    ok('on: legend + caveat wrap every page', /<thead><tr><td class="tr-page-cell"><div class="tr-legend">/.test(h1) && /<tfoot><tr><td class="tr-page-cell"><div class="tr-foot">Machine translation for investigative use only/.test(h1));
    ok('on: Chinese fonts embedded (SC + TC for Traditional)', /font-family: "VIPER Noto Sans SC"; src: url\(data:font\/otf;base64,/.test(h1) && /font-family: "VIPER Noto Sans TC"; src: url\(data:font\/otf;base64,/.test(h1) && /\[lang="zh-Hant"\]/.test(h1));
    ok('on: other sections unchanged', /Call Log/.test(h1) && /\+1 555 0102/.test(h1));

    // Text changed since translation → not used.
    const changed = warrantPayload(trReq(false), 'cw_changed');
    changed.sections.sms = [Object.assign({}, SMS[0], { body: '你好，明天见!' }), SMS[1], SMS[2]];
    const r2 = await M.handlers['warrant-export-flags-bundle']({}, changed);
    const j2 = JSON.parse(fs.readFileSync(r2.reportJsonPath, 'utf8'));
    ok('changed text → not translated, stated', j2.translation.sections.sms[0].state === 'none' && /differs/.test(j2.translation.sections.sms[0].reason) && !/Hello, see you tomorrow/.test(fs.readFileSync(r2.reportHtmlPath, 'utf8')));

    // PDF.
    const r3 = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(true), 'cw_pdf'));
    ok('pdf: written next to the html', r3.success && r3.reportPdfPath && path.basename(r3.reportPdfPath) === 'report.pdf' && fs.readFileSync(r3.reportPdfPath, 'utf8').startsWith('%PDF'));
    ok('pdf: made from the same HTML', M.pdfCalls.length === 1 && M.pdfCalls[0].html === fs.readFileSync(r3.reportHtmlPath, 'utf8') && M.pdfCalls[0].returnBase64 === true);
    ok('pdf: footer label on every page', M.pdfCalls[0].options && M.pdfCalls[0].options.footerText === TR.LABEL);
    const MF = makeMain(null, { success: false, error: 'render failed' });
    const r4 = await MF.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(true), 'cw_pdffail'));
    ok('pdf failure: html still saved, error returned', r4.success && !r4.reportPdfPath && r4.pdfError === 'render failed' && fs.existsSync(r4.reportHtmlPath));

    // Investigator correction → corrected English, label, word diff, machine text kept in report.json.
    {
        const d = M.store.load(CASE, NOTE_KEY);
        const base = { h: M.store.textHash('你好，明天见'), src: 'zh-Hans', machine: 'Hello, see you tomorrow', revert: false };
        M.store.addCorrection(d, 'message:11', Object.assign({ id: 'tc_1', text: 'Hi, see you tomorrow', reason: '', by: 'Det. Earlier', at: '2026-01-04T08:00:00.000Z' }, base));
        M.store.addCorrection(d, 'message:11', Object.assign({ id: 'tc_2', text: 'Hello, see you tomorrow night', reason: 'context: <evening>', by: 'Det. Example', at: '2026-01-04T09:00:00.000Z' }, base));
        M.store.save(CASE, NOTE_KEY);
        const rc = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(false), 'cw_corr'));
        const hc = fs.readFileSync(rc.reportHtmlPath, 'utf8');
        const jc = JSON.parse(fs.readFileSync(rc.reportJsonPath, 'utf8'));
        const e0 = jc.translation.sections.sms[0];
        ok('corr: report.json keeps both texts', e0.text === 'Hello, see you tomorrow night' && e0.machineText === 'Hello, see you tomorrow' && e0.corrected && e0.corrected.id === 'tc_2' && e0.corrected.earlier.length === 1, e0);
        ok('corr: counts.corrected', jc.translation.counts.corrected === 1 && jc.translation.counts.translated === 2, jc.translation.counts);
        ok('corr: double-bordered corrected label', hc.includes('<div class="tr-label tr-label-corr">Machine translation, corrected by investigator · not certified</div>'));
        ok('corr: diff shows added word', /Change from machine output/.test(hc) && /<b class="tr-ins"><u>night<\/u><\/b>/.test(hc));
        ok('corr: corrected-by line, reason escaped', hc.includes('Corrected by Det. Example · 2026-01-04 09:00:00 UTC · Reason: context: &lt;evening&gt; · Machine output retained in VIPER.'));
        ok('corr: earlier corrections line', hc.includes('1 earlier correction: Det. Earlier, 2026-01-04 08:00:00 UTC'));
        ok('corr: legend explains the diff', hc.includes(TR.DIFF_LEGEND) && /English corrected by an investigator is marked/.test(hc));
        ok('corr: summary count', /\(1 corrected by an investigator\)/.test(hc));
        const noDiff = trReq(false); noDiff.diff = false;
        const rn = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(noDiff, 'cw_corr_nodiff'));
        const hn = fs.readFileSync(rn.reportHtmlPath, 'utf8');
        ok('corr: diff option off → no diff, no diff legend, line kept', !/Change from machine output/.test(hn) && !hn.includes(TR.DIFF_LEGEND) && /Corrected by Det\. Example/.test(hn));
        // Revert → machine output again.
        M.store.addCorrection(d, 'message:11', Object.assign({ id: 'tc_3', text: null, reverts: 'tc_2', reason: '', by: 'Det. Example', at: '2026-01-04T10:00:00.000Z' }, base, { revert: true }));
        M.store.save(CASE, NOTE_KEY);
        const rr = await M.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(false), 'cw_corr_rev'));
        const jr = JSON.parse(fs.readFileSync(rr.reportJsonPath, 'utf8'));
        const hr = fs.readFileSync(rr.reportHtmlPath, 'utf8');
        ok('corr: after revert → machine English, plain label', jr.translation.sections.sms[0].text === 'Hello, see you tomorrow' && !jr.translation.sections.sms[0].corrected && jr.translation.counts.corrected === 0 && !/class="tr-label tr-label-corr"/.test(hr) && !/Change from machine output/.test(hr), { e: jr.translation.sections.sms[0], c: jr.translation.counts });
        ok('corr: earlier report keeps its snapshot', JSON.parse(fs.readFileSync(rc.reportJsonPath, 'utf8')).translation.sections.sms[0].text === 'Hello, see you tomorrow night');
    }

    // Field Security locked → stated per message, nothing invented.
    const ML = makeMain(SEC_LOCKED);
    const r5 = await ML.handlers['warrant-export-flags-bundle']({}, warrantPayload(trReq(false), 'cw_locked'));
    const j5 = JSON.parse(fs.readFileSync(r5.reportJsonPath, 'utf8'));
    ok('locked: report made, translations not read, reason stated', r5.success && j5.translation.counts.translated === 0 && /Field Security was locked/.test(j5.translation.sections.sms[0].reason));

    // DataPilot handler.
    const dpFolder = path.join(tmp, 'dp');
    fs.mkdirSync(dpFolder, { recursive: true });
    const DP_KEY = 'datapilot|c:/example/dp';
    const d2 = M.store.load(CASE, DP_KEY);
    M.store.addRow(d2, 'message:u-1', { h: M.store.textHash('hola amigo'), src: 'es', tgt: 'en', text: 'hello friend', status: 'ok', pack: 'es-en@1.0.0', packVersion: '1.0.0', engine: 'bergamot-wasm', engineVersion: '0.6.0', jobId: 'job-9', at: '2026-01-03T11:00:00.000Z' });
    M.store.save(CASE, DP_KEY);
    const dpPayload = (translation, bundleId) => ({
        caseNumber: CASE, bundleId, dpLabel: 'DP-001', folderPath: dpFolder, fileName: 'export',
        resolved: { messages: [{ uid: 'u-1 ', direction: 'incoming', address: '+1 555 0103', text: 'hola amigo', timestampIso: '2026-01-02T00:00:00Z' }], calls: [], contacts: [], media: [] },
        generatedAt: '2026-01-05T00:00:00.000Z', ...(translation ? { translation } : {}),
    });
    const d0 = await M.handlers['datapilot-export-flags-bundle']({}, dpPayload(null, 'dp_off'));
    ok('dp off: original only', d0.success && !/tr-item|Machine translation/.test(fs.readFileSync(d0.reportHtmlPath, 'utf8')));
    const dReq = { noteKey: DP_KEY, pdf: true, extraction: { label: 'Example DP', vendorLabel: 'DataPilot' },
        sections: { messages: { keyField: 'uid', items: { 'u-1': { rid: 'message:u-1', lang: 'es', langBy: 'det', state: 'ok' } } } } };
    const d1 = await M.handlers['datapilot-export-flags-bundle']({}, dpPayload(dReq, 'dp_on'));
    const dh = fs.readFileSync(d1.reportHtmlPath, 'utf8');
    const dj = JSON.parse(fs.readFileSync(d1.reportJsonPath, 'utf8'));
    ok('dp on: translated (uid trimmed), pdf made', d1.success && d1.reportPdfPath && dj.translation.sections.messages[0].state === 'ok' && /hello friend/.test(dh) && /RECEIVED/.test(dh), d1);
    ok('dp on: summary before Flagged Messages; no CJK → no font embedded', dh.indexOf('<h2>Translation</h2>') < dh.indexOf('Flagged Messages') && !/@font-face/.test(dh));

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
