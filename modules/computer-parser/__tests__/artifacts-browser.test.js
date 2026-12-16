/**
 * Computer Parser — web history, downloads, searches, bookmarks, cookies and form data: artifacts-browser.js + scratch-db.js
 * on a synthetic Windows partition (synthetic data only).
 *
 *   node modules/computer-parser/__tests__/artifacts-browser.test.js
 *
 * better-sqlite3 is built for Electron's ABI, so under plain node this file re-runs itself with
 * ELECTRON_RUN_AS_NODE=1.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
let Database;
try {
    Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    new Database(':memory:').close();
} catch (e) {
    if (!process.versions.electron) {
        const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
        const r = cp.spawnSync(exe, [__filename], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'inherit' });
        process.exit(r.status == null ? 2 : r.status);
    }
    throw e;
}

const A = require('../artifacts');
const BRM = require('../artifacts-browser');
const { createScratch, scratchInfo } = require('../scratch-db');
const W = require('./_windows');
const { exampleBrowsers } = require('./_browser');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 600) : ''); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-br-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const field = (r, label) => r && r.fields.find((f) => f.label === label);
const val = (r, label) => { const f = field(r, label); return f ? f.value : undefined; };

/** In-memory source (artifacts-jumplist.test.js shape) + deleted entries + alternate data streams. */
function fakeSrc(vols, meta, streams) {
    let id = 0;
    const byPath = new Map();
    const kids = new Map();
    const strm = new Map();
    const dirOf = (vol, p) => {
        const have = (byPath.get(vol + '|' + p.toLowerCase()) || []).find((e) => e.isDir && e.allocated);
        return have || add(vol, { path: p, dir: true });
    };
    function add(vol, o) {
        const p = o.path;
        const parent = p ? dirOf(vol, p.slice(0, p.lastIndexOf('\\'))) : null;
        const e = { id: ++id, vol, path: p, name: p.split('\\').pop(), isDir: !!o.dir, size: o.buf ? o.buf.length : 0, allocated: o.allocated !== false,
            entryRef: String(500 + id), created: Date.UTC(2025, 0, 1), modified: Date.UTC(2025, 0, 2), _buf: o.buf || null };
        const k = vol + '|' + p.toLowerCase();
        if (!byPath.has(k)) byPath.set(k, []);
        byPath.get(k).push(e);
        if (parent) { if (!kids.has(parent.id)) kids.set(parent.id, []); kids.get(parent.id).push(e); }
        return e;
    }
    const vlist = [];
    for (const [vol, list] of Object.entries(vols)) {
        const n = Number(vol);
        vlist.push(Object.assign({ vol: n, label: 'P' + n, fileSystem: 'NTFS', serial: null, timeBasis: 'utc' }, (meta || {})[n] || {}));
        dirOf(n, '');
        for (const o of list) add(n, o);
        for (const [p, s] of Object.entries((streams || {})[n] || {})) {
            const owner = (byPath.get(n + '|' + p.toLowerCase()) || [])[0];
            if (!owner) continue;
            const se = { id: ++id, vol: n, path: owner.path + ':' + s.name.split(':').pop(), name: s.name, isDir: false, size: s.buf.length, allocated: true, isStream: true, _buf: s.buf };
            if (!strm.has(owner.id)) strm.set(owner.id, []);
            strm.get(owner.id).push(se);
        }
    }
    const reads = [];
    return {
        reads,
        volumes: () => vlist,
        find: (vol, p) => { const l = byPath.get(vol + '|' + p.toLowerCase()) || []; return l.find((e) => e.allocated) || l[0] || null; },
        children: (e) => (kids.get(e.id) || []).slice(),
        streams: (e) => (strm.get(e.id) || []).slice(),
        readAll: async (e, cap) => {
            if (e.size > cap) throw Object.assign(new Error('too big'), { code: 'TOO_BIG' });
            reads.push(e.path);
            return e._buf;
        },
    };
}
const listOf = (w, b, extra) => Object.entries(Object.assign({}, w.files, b ? b.files : {})).map(([p, buf]) => ({ path: p, buf }))
    .concat(w.dirs.map((d) => ({ path: d, dir: true })), b ? b.deleted.map((d) => ({ path: d.path, buf: d.buf, allocated: false })) : [], extra || []);
const scratchDir = (n) => path.join(TMP, 'img' + n, 'scratch');
const ours = (dir) => { try { return fs.readdirSync(dir); } catch (_) { return []; } };

(async () => {
    // ── helpers ─────────────────────────────────────────────────────────
    {
        const t = BRM.webkitTime(13385000000123456n);
        ok(t && t.raw === '13385000000123456' && t.basis === 'utc' && /WebKit/.test(t.basisLabel) && t.ms === 13385000000123 - 11644473600000, 'webkitTime keeps the raw value', t);
        ok(BRM.webkitTime(0n).zero === true && BRM.webkitTime(null) === null && BRM.webkitTime(5n).ms === null, 'webkitTime: zero / null / implausible');
        ok(BRM.prTime(1700000000000000n).iso === new Date(1700000000000).toISOString() && /PRTime/.test(BRM.prTime(1n).basisLabel), 'prTime');
        ok(BRM.unixMsTime(1700000000000).ms === 1700000000000 && /milliseconds/.test(BRM.unixMsTime(1700000000000).basisLabel), 'unixMsTime');
        ok(BRM.transitionText(0x30000001) === 'Typed (core type 1); qualifiers: Chain start, Chain end · stored 0x30000001', 'transition text', BRM.transitionText(0x30000001));
        ok(/^Core type not in Chromium's list \(core type 77\) · stored 0x0000004D$/.test(BRM.transitionText(77)), 'unknown core type shown as stored', BRM.transitionText(77));
        ok(BRM.fileUriToPath('file:///C:/Users/ExampleUser/Downloads/example%20ff.zip') === 'C:\\Users\\ExampleUser\\Downloads\\example ff.zip' && BRM.fileUriToPath('https://x') === null, 'file URI → path');
        const us = BRM.unixSecTime(1700000000);
        ok(us.ms === 1700000000000 && us.raw === '1700000000' && /seconds since 1970/.test(us.basisLabel) && BRM.unixSecTime(0).zero === true, 'unixSecTime', us);
        const em = BRM.ffExpiryTime(1700000000000), es = BRM.ffExpiryTime(1700000000);
        ok(em.ms === 1700000000000 && /read as milliseconds/.test(em.basisLabel) && es.ms === 1700000000000 && /read as seconds/.test(es.basisLabel), 'ffExpiryTime: ms vs seconds by size', [em, es]);
        ok(BRM.ffExpiryTime(99999999999999999n).ms === null && BRM.ffExpiryTime(null) === null, 'ffExpiryTime: implausible / null');
        const ht = BRM.hiddenRowText('t', { a: 'shown', value: 'SECRET-X', b: Buffer.from('abc'), enc: Buffer.from('v10zz'), e2: '' }, ['value', 'enc', 'e2']);
        ok(!ht.includes('SECRET-X') && /value = \(hidden; use Reveal value\)/.test(ht) && /enc = \(5 bytes, hidden; use Reveal value\)/.test(ht) && /e2 = ""/.test(ht) && /a = "shown"/.test(ht) && /b = x'616263'/.test(ht), 'hiddenRowText hides only the value columns', ht);
    }

    // ── scratch-db: a hot journal is skipped, the copy removed ──────────
    {
        const f = path.join(TMP, 'hot.db');
        const db = new Database(f);
        db.exec("CREATE TABLE t(x); INSERT INTO t VALUES ('example')");
        db.close();
        const journal = Buffer.concat([Buffer.from('d9d505f920a163d7', 'hex'), Buffer.alloc(504)]);
        const dir = path.join(TMP, 'hot-scratch');
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'db7.sqlite-shm'), 'left over');
        fs.writeFileSync(path.join(dir, 'keep.txt'), 'not ours');
        const S = createScratch({ dir, Database });
        ok(S.clear() === 1 && ours(dir).join() === 'keep.txt', 'clear() removes only its own files');
        const h = S.open({ main: { buf: fs.readFileSync(f), entry: { id: 11 } }, journal: { buf: journal, entry: { id: 12 } } });
        ok(h.journalSkipped === true && h.db.prepare('SELECT x FROM t').pluck().get() === 'example', 'hot journal: read without it', h.journalSkipped);
        ok(h.copies.length === 2 && h.copies[1].part === 'journal' && h.copies[1].deleted === true && h.copies[1].sha256 === sha(journal) && h.copies[0].entryId === 11, 'journal copy hashed and removed', h.copies);
        h.close();
        ok(ours(dir).join() === 'keep.txt' && h.copies[0].deleted === true, 'close() removes the copy');
        let code = null;
        try { S.open({ main: { buf: Buffer.alloc(2048, 0x41), entry: { id: 13 } } }); } catch (x) { code = x.code || 'ERR'; }
        ok(code && ours(dir).join() === 'keep.txt' && S.copies[2].deleted === true, 'a damaged database: error, copy removed', code);
        const info = scratchInfo(S, 1);
        ok(info.copies.length === 3 && info.copies.every((c) => c.deleted) && info.leftoverRemoved === 1 && info.more === 0, 'scratchInfo', info);
        let noDir = null;
        try { createScratch({ dir: null, Database }).open({ main: { buf: Buffer.alloc(10) } }); } catch (x) { noDir = x.code; }
        ok(noDir === 'NO_SCRATCH', 'no folder → NO_SCRATCH');
    }

    // ── full read ───────────────────────────────────────────────────────
    const w = W.exampleWindows({ noLnk: true });
    const b = exampleBrowsers(Database, TMP);
    const X = b.expect;
    const SD1 = scratchDir(1);
    const S1 = createScratch({ dir: SD1, Database });
    const src = fakeSrc({ 3: listOf(w, b) }, null, { 3: b.streams });
    const out = await A.readArtifacts(src, { imageId: 'img_br', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z', scratch: S1 });
    const of = (k) => out.records.filter((r) => r.kind === k);
    const V = of('web_visit'), D = of('web_download'), Q = of('web_search'), B = of('web_bookmark'), CK = of('web_cookie'), AF = of('web_autofill');
    ok(Number(A.PARSER.version) >= 1.5, 'parser version 1.5 or later', A.PARSER);
    ok(V.length === 8 && D.length === 5 && Q.length === 1 && B.length === 4, 'counts: 8 visits, 5 downloads, 1 search, 4 bookmarks', [V.length, D.length, Q.length, B.length]);
    ok(CK.length === 5 && AF.length === 4, 'counts: 5 cookies, 4 form entries', [CK.length, AF.length]);
    ok(['web_visit', 'web_download', 'web_search', 'web_bookmark', 'web_cookie', 'web_autofill'].every((k) => out.kinds[k].state === 'read'), 'all six kinds read', out.kinds);
    ok(out.kinds.web_visit.problems.length === 1 && /could not be read/.test(out.kinds.web_visit.problems[0]) && out.kinds.web_bookmark.problems.length === 0 && out.kinds.web_cookie.problems.length === 0, 'damaged Profile 2 is a problem for history kinds only', out.kinds.web_visit.problems);
    ok(ours(SD1).length === 0, 'scratch folder empty after the read', ours(SD1));
    const cpy = out.scratch;
    const chMain = cpy.find((c) => c.part === 'main' && c.sha256 === sha(b.files[X.CH_HIST]));
    const chWal = cpy.find((c) => c.part === 'wal');
    ok(cpy.length === 9 && cpy.every((c) => c.deleted) && chMain && chWal && chWal.sha256 === sha(b.files[X.CH_HIST + '-wal']) && chWal.entryId === src.find(3, X.CH_HIST + '-wal').id,
        'copies: Chrome main + wal, damaged, Edge, Firefox, 2 cookie + 2 form databases; hashed; all deleted', cpy.map((c) => [c.part, c.deleted, c.size]));
    ok([X.CH_CK, X.CH_WD, X.FF_CK, X.FF_FH].every((p) => cpy.some((c) => c.part === 'main' && c.sha256 === sha(b.files[p]) && c.entryId === src.find(3, p).id)), 'cookie / form database copies hashed with their entry ids');
    ok(cpy.every((c) => /^db\d+\.sqlite(-wal|-journal)?$/.test(path.basename(c.path)) && path.dirname(c.path) === SD1), 'copies have neutral names in the scratch folder');
    ok(src.reads.filter((p) => p === X.CH_HIST).length === 1 && src.reads.filter((p) => p === X.CH_BM).length === 1, 'History and Bookmarks read once each');

    // sources
    const srcs = out.sources.filter((s) => s.name === 'Browser history' || s.name === 'Bookmarks file');
    const chLog = srcs.find((s) => s.path === X.CH_HIST && s.status === 'read');
    ok(chLog && chLog.browser === 'Chrome' && chLog.user === 'ExampleUser' &&
        /^4 visits \(1 URL has no visit row and is not listed\), 4 downloads, 1 search\. Copied with its -wal file to the scratch folder/.test(chLog.reason) && /History-wal SHA-256 [0-9a-f]{64}/.test(chLog.reason),
        'Chrome log reason', chLog && chLog.reason);
    const edLog = srcs.find((s) => s.path === X.ED_HIST);
    ok(edLog && edLog.status === 'read' && /^1 visit, no downloads table, no keyword_search_terms table\. Copied to the scratch folder/.test(edLog.reason), 'Edge log: older layout', edLog && edLog.reason);
    const badLog = srcs.find((s) => s.path === X.CH_BAD);
    ok(badLog && badLog.status === 'error' && badLog.reason, 'damaged History: error source', badLog);
    const ffLog = srcs.find((s) => s.path === X.FF_PLACES);
    ok(ffLog && ffLog.status === 'read' && ffLog.browser === 'Firefox' && /^3 visits, 1 download, 2 bookmarks, searches are not kept in places\.sqlite/.test(ffLog.reason) && !ffLog.kinds.includes('web_search'), 'Firefox log', ffLog && ffLog.reason);
    const bmLog = srcs.find((s) => s.path === X.CH_BM);
    ok(bmLog && bmLog.status === 'read' && bmLog.reason === '2 bookmarks' && bmLog.kinds.join() === 'web_bookmark', 'Bookmarks file log', bmLog);
    const nfLog = srcs.find((s) => s.user === 'example.domain');
    ok(nfLog && nfLog.status === 'not_found' && /No Chrome, Edge, Brave, Vivaldi, Chromium, Opera or Firefox profile was found under \\Users\\example\.domain\\AppData/.test(nfLog.reason), 'a user with no browser: not found', nfLog);

    // Chrome visit 1
    const v1 = V.find((r) => r.prov.recordLocator === 'visits id 1' && r.cat === 'chrome');
    ok(v1 && v1.time && v1.time.raw === X.V1_RAW && v1.time.iso === new Date(X.T.v1 + 123).toISOString() && /WebKit/.test(v1.time.basisLabel), 'visit 1: WebKit time kept raw', v1 && v1.time);
    ok(val(v1, 'URL') === 'https://www.example.com/' && val(v1, 'Page title') === 'Example Domain' && v1.title === 'Example Domain', 'visit 1: URL + title');
    ok(val(v1, 'Transition') === 'Typed (core type 1); qualifiers: Chain start, Chain end · stored 0x30000001' && /Chromium's own/.test(field(v1, 'Transition').note), 'visit 1: transition');
    ok(val(v1, 'Visit duration (as stored)') === '5.000 s (stored as 5000000 microseconds)', 'visit 1: duration', val(v1, 'Visit duration (as stored)'));
    ok(field(v1, 'Visit time').src === 'History › visits id 1 › visit_time' && val(v1, 'Visit count (this URL)') === '2' && val(v1, 'Typed count (this URL)') === '1', 'visit 1: sources + counts', field(v1, 'Visit time'));
    ok(val(v1, 'Browser') === 'Chrome' && val(v1, 'Profile') === 'Default' && val(v1, 'User') === 'ExampleUser · S-1-5-21-1111-2222-3333-1001', 'visit 1: who', [val(v1, 'Profile'), val(v1, 'User')]);
    ok(v1.cols.url === 'https://www.example.com/' && v1.cols.browser === 'Chrome' && v1.cols.time === v1.time && v1.prov.fullPath === X.CH_HIST && v1.prov.entryId === src.find(3, X.CH_HIST).id, 'visit 1: cols + provenance');
    ok(v1.raw.length === 2 && /^visits\nid = 1\n/.test(v1.raw[0].text) && /visit_time = 13/.test(v1.raw[0].text) && /\(read-only copy\)/.test(v1.raw[0].file), 'visit 1: raw rows', v1.raw);
    ok(v1.links.length === 1 && v1.links[0].entryId === src.find(3, X.CH_HIST).id, 'visit 1: link to the database');
    const v2 = V.find((r) => r.prov.recordLocator === 'visits id 2' && r.cat === 'chrome');
    ok(val(v2, 'From visit id') === '1' && !field(v2, 'Visit duration (as stored)') && val(v2, 'Transition').startsWith('Link (core type 0)'), 'visit 2: from visit, no duration');
    const v4 = V.find((r) => r.prov.recordLocator === 'visits id 4' && r.cat === 'chrome');
    ok(v4 && val(v4, 'URL') === 'https://downloads.example.net/files/example-setup.zip' && v4.time.ms === X.T.v4, 'visit 4 (only in the -wal) is read', v4 && v4.fields);
    ok(V.filter((r) => r.cat === 'chrome')[0].prov.recordLocator === 'visits id 4', 'visits newest first');
    ok(!V.some((r) => /never-visited/.test(r.cols.url || '')), 'URL with no visit is not listed as a visit');

    // Chrome downloads
    const d1 = D.find((r) => r.prov.recordLocator === 'downloads id 1');
    ok(d1 && d1.title === 'example-setup.zip' && d1.cols.onImage === 'Yes' && d1.cols.size === 2048 && d1.cols.url === 'https://downloads.example.net/files/example-setup.zip', 'download 1: columns', d1 && d1.cols);
    ok(val(d1, 'Download URL (last in the chain)') === 'https://downloads.example.net/files/example-setup.zip' && val(d1, 'First URL in the chain') === 'https://www.example.net/get' &&
        val(d1, 'URL chain (as stored, in order)') === 'https://www.example.net/get → https://www.example.net/redirect → https://downloads.example.net/files/example-setup.zip', 'download 1: URL chain');
    ok(val(d1, 'Saved file on the image') === 'On the image (partition 3)' && val(d1, 'Zone.Identifier ZoneId') === 'Internet (3)' && val(d1, 'Zone.Identifier HostUrl') === 'https://downloads.example.net/files/example-setup.zip' &&
        val(d1, 'Zone.Identifier ReferrerUrl') === 'https://www.example.net/', 'download 1: saved file + Zone.Identifier', d1.fields.map((f) => [f.label, f.value]));
    const savedE = src.find(3, X.SAVED);
    ok(d1.links.length === 2 && d1.links[0].entryId === savedE.id && /saved file/.test(d1.links[0].label) && d1.links[1].entryId === src.find(3, X.CH_HIST).id, 'download 1: links', d1.links);
    ok(d1.raw.some((r) => r.file === 'Zone.Identifier stream' && /ZoneId=3/.test(r.text)) && d1.raw.some((r) => /downloads_url_chains/.test(r.file)), 'download 1: raw incl. Zone.Identifier');
    ok(val(d1, 'Opened') === 'Yes (1)' && val(d1, 'State') === 'Complete (1)' && field(d1, 'Last opened').time.ms === X.T.d5 && field(d1, 'End time').time.ms === X.T.v4 + 3000, 'download 1: opened, state, times');
    ok(val(d1, 'Danger type (as stored)') === '0' && /does not interpret/.test(field(d1, 'Danger type (as stored)').note), 'download 1: danger type as stored with note');
    ok(val(d1, 'MIME type') === 'application/zip' && !field(d1, 'Original MIME type') && val(d1, 'Tab URL') === 'https://www.example.net/get', 'download 1: MIME + tab URL');
    const d2 = D.find((r) => r.prov.recordLocator === 'downloads id 2');
    ok(d2 && d2.cols.onImage === 'Not found' && val(d2, 'Saved file on the image') === 'Not found at this path on partition 3.' && val(d2, 'State') === 'Cancelled (2)' && val(d2, 'Interrupt reason (as stored)') === '40' && !field(d2, 'Zone.Identifier ZoneId'), 'download 2: not found, cancelled');
    ok(field(d2, 'End time').value === 'Not recorded (0)', 'download 2: zero end time = not recorded', field(d2, 'End time'));
    const d3 = D.find((r) => r.prov.recordLocator === 'downloads id 3');
    ok(d3 && d3.cols.onImage === 'Not looked up' && /^Not looked up: saved to drive D:\. VIPER looks up only paths on the Windows drive \(C:, partition 3\)/.test(val(d3, 'Saved file on the image')), 'download 3: other drive', val(d3, 'Saved file on the image'));
    const d4 = D.find((r) => r.prov.recordLocator === 'downloads id 4');
    ok(d4 && d4.cols.onImage === 'Deleted entry' && /Only a deleted entry/.test(val(d4, 'Saved file on the image')) && /deleted entry/.test(d4.links[0].label), 'download 4: deleted entry', d4 && d4.links);
    ok(D.filter((r) => r.cat === 'chrome').map((r) => r.prov.recordLocator).join() === 'downloads id 3,downloads id 2,downloads id 4,downloads id 1', 'downloads newest first (start time)');

    // Chrome search
    const q = Q[0];
    ok(q.title === 'example query' && q.prov.recordLocator === 'keyword_search_terms url_id 2 keyword_id 2' && q.time.ms === X.T.v3 && q.notes[0] === 'Chromium stores no time for a search term. The time shown is when the search results page (this URL) was last visited, from urls.last_visit_time.', 'search: term, locator, time note', q);
    ok(val(q, 'Search results URL') === 'https://www.example.org/search?q=example+query' && !field(q, 'Normalized term (as stored)') && /does not read Web Data/.test(field(q, 'Keyword id (as stored)').note), 'search: fields');

    // Bookmarks
    const bx = B.find((r) => r.cat === 'chrome' && r.title === 'Example Org');
    ok(bx && val(bx, 'Folder') === 'Bookmarks bar › Work' && bx.cols.folder === 'Bookmarks bar › Work' && bx.time.ms === X.T.v2 && field(bx, 'Last used').time.ms === X.T.v3 && bx.prov.recordLocator === 'bookmark id 7 00000000-0000-4000-8000-000000000007', 'Chrome bookmark in a folder', bx && bx.fields);
    const bd = B.find((r) => r.cat === 'chrome' && r.title === 'Example Domain');
    ok(bd && val(bd, 'Folder') === 'Bookmarks bar' && field(bd, 'Last used').value === 'Not recorded (0)' && bd.raw[0].file === 'Bookmarks (JSON)' && bd.links[0].entryId === src.find(3, X.CH_BM).id, 'Chrome bookmark at the bar');
    const fb6 = B.find((r) => r.prov.recordLocator === 'moz_bookmarks id 6');
    const fb8 = B.find((r) => r.prov.recordLocator === 'moz_bookmarks id 8');
    ok(fb6 && val(fb6, 'Folder') === 'Bookmarks toolbar' && fb6.cols.url === 'https://www.example.com/ff' && fb8 && val(fb8, 'Folder') === 'Bookmarks menu › Reading', 'Firefox bookmark folders', [fb6 && fb6.cols, fb8 && fb8.cols]);
    ok(!B.some((r) => r.prov.recordLocator === 'moz_bookmarks id 10'), 'Firefox tag entry skipped');

    // Firefox visits + download
    const f1 = V.find((r) => r.prov.recordLocator === 'moz_historyvisits id 1');
    ok(f1 && f1.time.raw === X.F1_RAW && f1.time.iso === new Date(X.T.f1 + 654).toISOString() && /PRTime/.test(f1.time.basisLabel) && f1.cat === 'firefox', 'Firefox visit: PRTime raw', f1 && f1.time);
    ok(val(f1, 'Visit type') === 'Typed (2)' && val(f1, 'Typed (this URL)') === 'Yes (1)' && val(f1, 'Profile') === 'ab12cd34.default-release' && field(f1, 'Visit time').src === 'places.sqlite › moz_historyvisits id 1 › visit_date', 'Firefox visit: type, typed, profile');
    ok(val(V.find((r) => r.prov.recordLocator === 'moz_historyvisits id 2'), 'Visit type') === 'Download (7)', 'Firefox visit type 7');
    const fd = D.find((r) => r.cat === 'firefox');
    ok(fd && fd.prov.recordLocator === 'moz_annos downloads place_id 2' && fd.title === 'example ff.zip' && val(fd, 'Saved to') === 'C:\\Users\\ExampleUser\\Downloads\\example ff.zip' &&
        val(fd, 'Saved to (file URI as stored)') === 'file:///C:/Users/ExampleUser/Downloads/example%20ff.zip', 'Firefox download: path from the file URI', fd && fd.fields.map((f) => [f.label, f.value]));
    ok(val(fd, 'State') === 'Finished (1)' && val(fd, 'File size (bytes)') === '4096' && field(fd, 'End time').time.ms === X.T.f2 + 4000 && /milliseconds since 1970/.test(field(fd, 'End time').time.basisLabel) && fd.cols.onImage === 'Not found', 'Firefox download: metadata');
    ok(fd.time.ms === X.T.f2 && /annotations/.test(fd.notes[0]), 'Firefox download: start = annotation added');

    // Edge
    const ev = V.find((r) => r.cat === 'edge');
    ok(ev && val(ev, 'Profile') === 'Profile 1' && val(ev, 'Transition') === 'Typed (core type 1) · stored 0x00000001' && !field(ev, 'Visit duration (as stored)'), 'Edge visit (older layout)', ev && ev.fields);

    // Cookies + form data: names listed, values only in out.secrets
    const VALS = X.VALS;
    const ckLogs = out.sources.filter((s) => s.name === 'Browser cookies'), afLogs = out.sources.filter((s) => s.name === 'Browser form data');
    const ckCh = ckLogs.find((s) => s.path === X.CH_CK), afCh = afLogs.find((s) => s.path === X.CH_WD);
    ok(ckLogs.length === 2 && ckCh && ckCh.status === 'read' && ckCh.browser === 'Chrome' && /^3 cookies\. Copied to the scratch folder/.test(ckCh.reason) && ckCh.kinds.join() === 'web_cookie', 'Chrome cookies log', ckLogs);
    ok(afLogs.length === 2 && afCh && afCh.status === 'read' && /^2 form entries, saved addresses, payment cards and search engine names in Web Data are not read\./.test(afCh.reason), 'Chrome Web Data log', afCh && afCh.reason);
    const ckFf = ckLogs.find((s) => s.path === X.FF_CK), afFf = afLogs.find((s) => s.path === X.FF_FH);
    ok(ckFf && ckFf.browser === 'Firefox' && /^2 cookies/.test(ckFf.reason) && afFf && /^2 form entries/.test(afFf.reason), 'Firefox cookie + form logs', [ckFf, afFf]);
    const cpl = CK.find((r) => r.cols.name === 'example_pref' && r.cat === 'chrome');
    ok(cpl && cpl.title === 'example_pref · .example.com' && cpl.hasSecret && out.secrets[cpl.rid] === VALS.ckPlain && cpl.prov.recordLocator === 'cookies rowid 1' && cpl.prov.fullPath === X.CH_CK, 'Chrome cookie: plain value kept apart', cpl && [cpl.title, cpl.prov]);
    const cplV = field(cpl, 'Value');
    ok(cplV.value === 'Stored · hidden' && cplV.secret === true && cplV.reveal === 'value' && cplV.src === 'Network\\Cookies › cookies rowid 1 › value' && /unencrypted/.test(cplV.note), 'Chrome cookie: value field hidden', cplV);
    ok(val(cpl, 'Host') === '.example.com' && val(cpl, 'Secure') === 'Yes (1)' && val(cpl, 'HttpOnly') === 'No (0)' && val(cpl, 'Persistent') === 'Yes (1)' && val(cpl, 'SameSite (as stored)') === '1' &&
        field(cpl, 'Created').time.ms === X.T.c1 && field(cpl, 'Expires').time.ms === X.T.cx && field(cpl, 'Last accessed').time.ms === X.T.c2 && cpl.cols.expires.ms === X.T.cx && cpl.time.ms === X.T.c1, 'Chrome cookie: fields + times', cpl.fields.map((f) => [f.label, f.value]));
    ok(/value = \(hidden; use Reveal value\)/.test(cpl.raw[0].text) && /encrypted_value = x''/.test(cpl.raw[0].text) && cpl.links[0].entryId === src.find(3, X.CH_CK).id, 'Chrome cookie: raw row hides the value; link to the database', cpl.raw[0].text);
    const cen = CK.find((r) => r.cols.name === 'example_sid');
    const cenV = field(cen, 'Value');
    ok(cen && out.secrets[cen.rid] === VALS.ckEnc.toString('hex').toUpperCase() && cenV.value === 'Stored encrypted · hidden (19 bytes)' && /start with "v10"/.test(cenV.note) && /does not decrypt/.test(cenV.note) && /› encrypted_value$/.test(cenV.src), 'Chrome cookie: encrypted value as hex secret, not decrypted', cenV);
    ok(/encrypted_value = \(19 bytes, hidden; use Reveal value\)/.test(cen.raw[0].text), 'encrypted bytes hidden in raw', cen.raw[0].text);
    const cse = CK.find((r) => r.cols.name === 'example_session');
    ok(cse && val(cse, 'Expires') === 'No expiry stored (has_expires = 0): a session cookie' && cse.cols.expires === null && val(cse, 'Persistent') === 'No (0)' && val(cse, 'SameSite (as stored)') === '-1', 'Chrome session cookie', cse && cse.fields.map((f) => [f.label, f.value]));
    ok(CK.filter((r) => r.cat === 'chrome').map((r) => r.cols.name).join() === 'example_session,example_sid,example_pref', 'Chrome cookies newest first');
    const fc1 = CK.find((r) => r.prov.recordLocator === 'moz_cookies id 1'), fc2 = CK.find((r) => r.prov.recordLocator === 'moz_cookies id 2');
    ok(fc1 && fc1.cat === 'firefox' && out.secrets[fc1.rid] === VALS.ffCk1 && field(fc1, 'Expires').time.ms === X.T.cx && /read as milliseconds/.test(field(fc1, 'Expires').time.basisLabel) && field(fc1, 'Created').time.ms === X.T.f1, 'Firefox cookie: expiry in ms', fc1 && field(fc1, 'Expires'));
    ok(fc2 && out.secrets[fc2.rid] === VALS.ffCk2 && field(fc2, 'Expires').time.ms === X.T.cx && /read as seconds/.test(field(fc2, 'Expires').time.basisLabel) && val(fc2, 'Origin attributes (as stored)') === '^userContextId=2' && val(fc2, 'HttpOnly') === 'Yes (1)', 'Firefox cookie: expiry in seconds, origin attributes', fc2 && fc2.fields.map((f) => [f.label, f.value]));
    const aem = AF.find((r) => r.title === 'email');
    ok(aem && aem.cat === 'chrome' && out.secrets[aem.rid] === VALS.acEmail && aem.hasSecret && val(aem, 'Times used') === '3' && field(aem, 'First used').time.ms === X.T.a1 && field(aem, 'Last used').time.ms === X.T.a2 &&
        /seconds since 1970/.test(field(aem, 'Last used').time.basisLabel) && aem.cols.count === 3 && aem.time.ms === X.T.a2 && /^autofill rowid \d+$/.test(aem.prov.recordLocator), 'Chrome form entry', aem && aem.fields.map((f) => [f.label, f.value]));
    ok(/value = \(hidden; use Reveal value\)/.test(aem.raw[0].text) && /value_lower = \(hidden; use Reveal value\)/.test(aem.raw[0].text) && /site the form was on is not stored/.test(field(aem, 'Field name').note), 'form entry: raw hides value + value_lower', aem.raw[0].text);
    ok(AF.filter((r) => r.cat === 'chrome').map((r) => r.title).join() === 'email,comment', 'form entries most recently used first');
    const fsb = AF.find((r) => r.title === 'searchbar-history');
    ok(fsb && fsb.cat === 'firefox' && out.secrets[fsb.rid] === VALS.ffSearch && /search bar/.test(field(fsb, 'Field name').note) && val(fsb, 'GUID') === 'GGGGGGGGGGG1' && field(fsb, 'Last used').time.ms === X.T.f3 && fsb.prov.recordLocator === 'moz_formhistory id 1', 'Firefox search bar entry under form data, value hidden', fsb && fsb.fields.map((f) => [f.label, f.value]));
    ok(!Q.some((r) => r.cat === 'firefox'), 'Firefox search bar text is not listed as a search');
    const secretVals = [VALS.ckPlain, VALS.ckSession, VALS.ckEnc.toString('hex').toUpperCase(), VALS.ckEnc.toString('hex'), VALS.acEmail, VALS.acText, VALS.ffCk1, VALS.ffCk2, VALS.ffSearch, VALS.ffUser];
    const recJson = JSON.stringify(out.records).toLowerCase();
    ok(secretVals.every((s) => !recJson.includes(s.toLowerCase())), 'no cookie / form value in any record (fields, cols, raw, search)');
    ok(Object.keys(out.secrets).length >= 10 && CK.concat(AF).every((r) => r.hasSecret === !!out.secrets[r.rid]), 'every cookie / form record with a value has hasSecret + a secret');

    // searchable + no BigInt leaks into stored JSON
    ok(v1.search.includes('example domain') && D.every((r) => r.search.length > 0), 'records searchable');
    let json = null;
    try { json = JSON.stringify(out.records); } catch (x) { json = null; }
    ok(json != null, 'records serialize to JSON (no BigInt left)');

    // stable ids
    const S2 = createScratch({ dir: scratchDir(2), Database });
    const out2 = await A.readArtifacts(fakeSrc({ 3: listOf(w, b) }, null, { 3: b.streams }), { imageId: 'img_br', imageName: 'EX-0000.E01', parsedAt: '2026-02-01T00:00:00Z', scratch: S2 });
    const ids = (o) => o.records.filter((r) => /^web_/.test(r.kind)).map((r) => r.rid).sort().join();
    ok(ids(out) === ids(out2) && new Set(out.records.map((r) => r.rid)).size === out.records.length, 'stable, unique ids across reads');

    // no scratch folder: history not read, bookmarks still read
    const out3 = await A.readArtifacts(fakeSrc({ 3: listOf(w, b) }, null, { 3: b.streams }), { imageId: 'img_br', parsedAt: '2026-01-01T00:00:00Z' });
    ok(out3.kinds.web_visit.state === 'error' && /No scratch folder/.test(out3.kinds.web_visit.reason) && out3.kinds.web_bookmark.state === 'read' && out3.records.filter((r) => r.kind === 'web_bookmark').length === 2 && out3.scratch.length === 0,
        'no scratch: history error, Chrome Bookmarks read', [out3.kinds.web_visit, out3.kinds.web_bookmark.state]);
    ok(out3.kinds.web_cookie.state === 'error' && out3.kinds.web_autofill.state === 'error' && !out3.records.some((r) => r.kind === 'web_cookie' || r.kind === 'web_autofill'), 'no scratch: cookies / form data not read (error)', [out3.kinds.web_cookie, out3.kinds.web_autofill]);

    // FAT partition: the saved file has no alternate data streams
    const S4 = createScratch({ dir: scratchDir(4), Database });
    const out4 = await A.readArtifacts(fakeSrc({ 3: listOf(w, b) }, { 3: { fileSystem: 'FAT32', timeBasis: 'local' } }, { 3: b.streams }), { imageId: 'img_br', parsedAt: '2026-01-01T00:00:00Z', scratch: S4 });
    const d1f = out4.records.find((r) => r.kind === 'web_download' && r.prov.recordLocator === 'downloads id 1');
    ok(d1f && /has no alternate data streams/.test(val(d1f, 'Zone.Identifier')) && /FAT32/.test(val(d1f, 'Zone.Identifier')) && d1f.time.basis === 'utc', 'FAT: no streams; browser times stay UTC', d1f && val(d1f, 'Zone.Identifier'));

    // a hot journal next to a History database (Brave)
    {
        const f = path.join(TMP, 'brave.db');
        const db = new Database(f);
        db.exec('CREATE TABLE urls(id INTEGER PRIMARY KEY, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER, typed_count INTEGER, last_visit_time INTEGER, hidden INTEGER); CREATE TABLE visits(id INTEGER PRIMARY KEY, url INTEGER, visit_time INTEGER, from_visit INTEGER, transition INTEGER);');
        db.prepare('INSERT INTO urls VALUES (1, ?, ?, 1, 0, ?, 0)').run('https://brave.example.com/', 'Brave Example', X.wk(X.T.v1));
        db.prepare('INSERT INTO visits VALUES (1, 1, ?, 0, 0)').run(X.wk(X.T.v1));
        db.close();
        const BRV = X.HOME + '\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\History';
        const files = [{ path: BRV, buf: fs.readFileSync(f) }, { path: BRV + '-journal', buf: Buffer.concat([Buffer.from('d9d505f920a163d7', 'hex'), Buffer.alloc(504)]) }];
        const BRCK = X.HOME + '\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Profile 3\\Cookies';    // older location, profile with nothing else
        files.push({ path: BRCK, buf: b.files[X.CH_CK] });
        const S5 = createScratch({ dir: scratchDir(5), Database });
        const out5 = await A.readArtifacts(fakeSrc({ 3: listOf(w, null, files) }), { imageId: 'img_br', parsedAt: '2026-01-01T00:00:00Z', scratch: S5 });
        const bv = out5.records.filter((r) => r.kind === 'web_visit');
        ok(bv.length === 1 && bv[0].cat === 'brave' && bv[0].notes.some((n) => /rollback journal/.test(n)), 'Brave: read without the hot journal, with a note', bv.map((r) => r.notes));
        const jc = out5.scratch.find((c) => c.part === 'journal');
        ok(jc && jc.deleted && ours(scratchDir(5)).length === 0, 'journal copy hashed and removed');
        ok(out5.kinds.web_bookmark.state === 'not_found' && out5.kinds.web_search.state === 'read', 'Brave without Bookmarks: bookmarks not found; searches read (0)', [out5.kinds.web_bookmark, out5.kinds.web_search]);
        const bc = out5.records.filter((r) => r.kind === 'web_cookie');
        ok(bc.length === 3 && bc.every((r) => r.cat === 'brave' && val(r, 'Profile') === 'Profile 3') && field(bc.find((r) => r.cols.name === 'example_pref'), 'Value').src === 'Cookies › cookies rowid 1 › value'
            && out5.kinds.web_cookie.state === 'read' && out5.kinds.web_autofill.state === 'not_found', 'Brave: Cookies at the older location in a profile with nothing else', bc.map((r) => [r.cat, r.cols.name]));
        const p3 = out5.sources.find((s) => s.name === 'Browser history' && /Profile 3/.test(s.path));
        ok(p3 && p3.status === 'not_found' && p3.reason === 'Brave profile "Profile 3" has no History database.', 'Profile 3: no History said plainly', p3);
    }

    // no browsers at all
    const out6 = await A.readArtifacts(fakeSrc({ 3: listOf(w, null) }), { imageId: 'img_br', parsedAt: '2026-01-01T00:00:00Z', scratch: createScratch({ dir: scratchDir(6), Database }) });
    ok(['web_visit', 'web_download', 'web_search', 'web_bookmark', 'web_cookie', 'web_autofill'].every((k) => out6.kinds[k].state === 'not_found' && out6.kinds[k].count === 0), 'no browsers: all not found', out6.kinds.web_visit);
    ok(/Chromium-family Cookies database \(Network\\Cookies\) or a Firefox cookies\.sqlite/.test(out6.kinds.web_cookie.reason) && /Chromium-family Web Data database or a Firefox formhistory\.sqlite/.test(out6.kinds.web_autofill.reason), 'cookie / form not-found reasons', [out6.kinds.web_cookie.reason, out6.kinds.web_autofill.reason]);
    ok(/^Not found on this image: a browser profile \(Chrome, Edge/.test(out6.kinds.web_visit.reason) && /Chromium-family Bookmarks file or a Firefox places\.sqlite/.test(out6.kinds.web_bookmark.reason), 'not-found reasons name what was looked for', [out6.kinds.web_visit.reason, out6.kinds.web_bookmark.reason]);

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`artifacts-browser: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed', e && e.stack || e); try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} process.exit(1); });
