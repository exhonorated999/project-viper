/**
 * Computer Parser — renderer module + UI (fake electronAPI, tiny fake DOM),
 * CSS coverage, wording guards and page wiring. Synthetic data only.
 *
 *   node modules\computer-parser\__tests__\cp-ui.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const CP = path.join(ROOT, 'modules', 'computer-parser');

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const tick = () => new Promise(r => setTimeout(r, 0));

// ─── tiny fake DOM ──────────────────────────────────────────────────────
// Elements keep innerHTML as a string; querySelector('[data-x...]') returns a
// child element when that attribute appears in the markup (one per selector).
class El {
    constructor(tag) { this.tag = tag || 'div'; this._html = ''; this._kids = new Map(); this._ls = {}; this.isConnected = true; this.style = {}; this.attrs = {}; this.className = ''; }
    get innerHTML() { return this._html; }
    set innerHTML(v) { this._html = String(v); this._kids.clear(); }
    querySelector(sel) {
        const m = /^\[([a-z0-9-]+)/.exec(sel) || /^([a-z]+)$/.exec(sel);
        if (!m) return null;
        const needle = sel.startsWith('[') ? m[1] : '<' + m[1];
        if (!this._html.includes(needle)) return null;
        if (!this._kids.has(sel)) this._kids.set(sel, new El());
        return this._kids.get(sel);
    }
    querySelectorAll(sel) { const k = this.querySelector(sel); return k ? [k] : []; }
    addEventListener(t, fn) { (this._ls[t] = this._ls[t] || []).push(fn); }
    setAttribute(k, v) { this.attrs[k] = v; }
    closest() { return null; }
    remove() { this.isConnected = false; }
    get parentElement() { return null; }
}
const host = new El();
const bodyKids = [];
globalThis.document = {
    getElementById: (id) => (id === 'cp-host' && host.isConnected ? host : null),
    addEventListener() {}, removeEventListener() {},
    createElement: (t) => new El(t),
    body: { appendChild: (n) => bodyKids.push(n) },
    activeElement: null,
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
const sess = new Map();
globalThis.sessionStorage = { getItem: k => (sess.has(k) ? sess.get(k) : null), setItem: (k, v) => sess.set(k, String(v)) };
const toasts = [];
globalThis.viperToast = (m, t) => toasts.push({ m, t });
const ls = new Map();
globalThis.localStorage = { getItem: k => (ls.has(k) ? ls.get(k) : null), setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k) };

const { ComputerParserUI, _internal: I } = require(path.join(CP, 'cp-ui.js'));
const FSH = require(path.join(CP, 'cp-fs.js'));
require(path.join(CP, 'cp-media.js'));
require(path.join(CP, 'cp-contents.js'));
require(path.join(CP, 'cp-viewer.js'));
const { ComputerParserModule } = require(path.join(CP, 'cp-module.js'));

// ─── synthetic data ─────────────────────────────────────────────────────
const SEG = (n, size) => ({ name: n, path: 'D:\\img\\' + n, sizeBytes: size, modifiedAt: '2026-01-02T03:04:05.000Z' });
function mkImage(id, label, extra) {
    return Object.assign({
        id, label, imageFormat: 'E01', firstSegmentPath: 'D:\\img\\DISK.E01', mediaSizeBytes: 4000000000,
        bytesPerSector: 512, chunkCount: 122071, chunkSize: 32768, compressionLevel: 1,
        segments: [SEG('DISK.E01', 2000000000), SEG('DISK.E02', 1500000000)],
        header: { caseNumber: 'TEST-0001', examiner: 'Examiner A', acquiredRaw: '2026 1 2 3 4 5', description: 'Synthetic drive' },
        headerDates: { acquiredRaw: { ms: Date.UTC(2026, 0, 2, 3, 4, 5), basis: 'local-unknown', basisLabel: 'clock of the acquiring computer; time zone not recorded' } },
        headerOther: { zz: 'odd' }, headerSource: 'header2', rawHeaderText: 'c\tn\ta\n<raw>',
        storedHashes: { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) },
        problems: [], readErrorRanges: [], reader: { name: 'viper-ewf', version: '1.0.0' },
        addedAt: '2026-02-01T10:00:00.000Z', addedBy: 'tester', addedOn: 'TESTPC', appVersion: '5.7.0',
        extraFiles: ['D:\\img\\dptData.db'],
    }, extra || {});
}
const DP = {
    found: true, dbPath: 'D:\\img\\dptData.db',
    app: { name: 'DataPilot', version: '1.0', mode: 'Field' }, acquisition: { name: 'Acq 1', date: '1/2/2026 3:04 AM' },
    e01Info: { caseNumber: 'TEST-0001', examiner: 'Examiner A' }, case: { caseName: 'Synthetic' },
    devices: [{ name: '\\\\.\\PHYSICALDRIVE1', model: 'Synthetic SSD', totalSizeBytes: 4000000000, partitions: [{ name: 'Partition 1', startingOffset: 1048576, sizeBytes: 3990000000, logicalDrives: [{ name: 'E:', fileSystem: 'FAT32', volumeName: 'TEST' }] }] }],
    segmentFiles: [{ name: 'DISK.E01', sizeBytes: 2000000000, md5: 'c'.repeat(32) }, { name: 'DISK.E02', sizeBytes: 1499999999 }],
    problems: [],
};

// ─── fake electronAPI ───────────────────────────────────────────────────
const calls = [];
let listImages = [];
const subs = { prog: [], done: [] };
let openResult = null;
let verifyResult = { ok: true, jobId: 'job_1' };
globalThis.electronAPI = {
    e01List: async (a) => { calls.push(['list', a]); return { ok: true, images: listImages.slice() }; },
    e01Jobs: async () => ({ ok: true, jobs: [] }),
    e01Open: async (a) => { calls.push(['open', a]); return openResult || { ok: false, code: 'NOT_FOUND', error: 'gone' }; },
    e01Env: async () => ({ ok: true, runsOn: 'TESTPC', process: 'E01 reader (utility process)', netAttempts: 0, freeBytes: 5e11, freeOn: 'C:\\' }),
    e01Verify: async (a) => { calls.push(['verify', a]); return verifyResult; },
    e01VerifyCancel: async (a) => { calls.push(['cancel', a]); return { ok: true }; },
    e01Remove: async (a) => { calls.push(['remove', a]); listImages = listImages.filter(x => x.id !== a.imageId); return { ok: true }; },
    e01Add: async (a) => { calls.push(['add', a]); if (/dup/i.test(a.path)) return { ok: false, code: 'DUPLICATE', error: 'Already added.', imageId: 'img_dup' }; const im = mkImage('img_new', a.label); listImages.push(im); return { ok: true, image: im }; },
    e01Pick: async () => ({ ok: true, path: 'D:\\img\\DISK.E01' }),
    e01Inspect: async () => ({ ok: true, result: { image: mkImage('x', 'x'), dataPilot: DP } }),
    onE01Progress: (fn) => { subs.prog.push(fn); return () => { subs.prog = subs.prog.filter(f => f !== fn); }; },
    onE01VerifyDone: (fn) => { subs.done.push(fn); return () => { subs.done = subs.done.filter(f => f !== fn); }; },
};

// ─── synthetic file system (two partitions: NTFS + FAT32, one BitLocker) ─
const U = (y, mo, d, h, mi, s) => Date.UTC(y, mo - 1, d, h, mi, s);
function mkZip() {
    const name = Buffer.from('word/document.xml');
    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE((10 << 11) | (20 << 5) | 15, 12); cd.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 2, 14);
    cd.writeUInt32LE(10, 20); cd.writeUInt32LE(25, 24); cd.writeUInt16LE(name.length, 28); name.copy(cd, 46);
    const head = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(26)]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(head.length, 16);
    return Buffer.concat([head, cd, eocd]);
}
const ZIPBYTES = mkZip();
const FS_SUMMARY = {
    meta: { state: 'ready', version: '3', finishedAt: '2026-03-01T00:00:00Z',
        layout: { scheme: 'GPT', sectorSize: 512, diskGuid: 'GUID-TEST', mediaSize: 4000000000, gaps: [{ startOffset: 0, lengthBytes: 1048576 }], problems: [] } },
    totals: { entries: 120, folders: 20, files: 90, streams: 3, deleted: 7, orphans: 2 },
    volumes: [
        { vol: 1, label: '', typeName: 'Basic data', startOffset: 1048576, lengthBytes: 2000000000, fileSystem: 'NTFS', status: 'readable', state: 'indexed', info: { timeBasis: 'utc', timeBasisLabel: 'NTFS stores times in UTC' }, problems: [], rootId: 1 },
        { vol: 2, label: 'DATA', typeName: 'Basic data', startOffset: 2001048576, lengthBytes: 1900000000, fileSystem: 'FAT32', status: 'readable', state: 'indexed', info: { timeBasis: 'local-unknown', timeBasisLabel: 'FAT stores the clock of the computer that wrote the file, with no time zone' }, problems: [], rootId: 100 },
        { vol: 3, label: '', typeName: 'Basic data', startOffset: 3901048576, lengthBytes: 98951424, fileSystem: null, status: 'encrypted', statusText: 'BitLocker encrypted — not read', state: 'not_read', problems: [], rootId: null },
    ],
    hashes: { files: 93, done: 93, complete: 85, recovered: 4, partial: 1, none: 3, encrypted: 0, error: 0, mismatches: 1, state: 'done' },
    upToDate: true,
};
let fsStatus = 'ready';
const ENT = {
    1: { id: 1, vol: 1, parent: null, name: '', path: '\\', isDir: true, kind: 'root', allocated: true },
    2: { id: 2, vol: 1, parent: 1, name: 'Users', path: '\\Users', isDir: true, allocated: true, childCount: 3, deletedCount: 1 },
    3: { id: 3, vol: 1, parent: 1, name: '$OrphanFiles', path: '\\$OrphanFiles', isDir: true, isVirtual: true, kind: 'orphans', allocated: true, childCount: 2 },
    10: { id: 10, vol: 1, parent: 1, name: 'report<1>.docx', path: '\\report<1>.docx', isDir: false, allocated: false, size: ZIPBYTES.length, entryRef: '42', seq: 3,
        modified: U(2026, 1, 2, 3, 4, 5), created: U(2025, 12, 31, 23, 0, 0), readable: 'partial', note: 'Deleted. 1 of 1 clusters not in use by other files — may still have been overwritten.',
        md5: 'f'.repeat(32), sha1: '9'.repeat(40), hashState: 'recovered', sig: 'zip', sigMatch: false, hasStreams: true, attrs: 0x20 },
    11: { id: 11, vol: 1, parent: 1, name: 'report<1>.docx:Zone.Identifier', path: '\\report<1>.docx:Zone.Identifier', isStream: true, size: 26, allocated: false, readable: 'all' },
    100: { id: 100, vol: 2, parent: null, name: '', path: '\\', isDir: true, kind: 'root', allocated: true },
    101: { id: 101, vol: 2, parent: 100, name: '_OTES.TXT', path: '\\_OTES.TXT', isDir: false, allocated: false, size: 12, entryRef: '3:64', modified: U(2024, 5, 6, 7, 8, 10), created: U(2024, 5, 6, 7, 8, 9), readable: 'all' },
};
ENT[10].rawTimes = { si: { modified: { raw: '0x01DC7B...', ms: ENT[10].modified }, created: { raw: '0x01DC7A...', ms: ENT[10].created } }, fn: { created: { raw: '0x01DC79...', ms: U(2025, 12, 30, 1, 2, 3) } } };
ENT[10].streamList = [ENT[11]];
ENT[101].rawTimes = { si: { modified: { raw: 'date 0x58c6 time 0x3905', ms: ENT[101].modified }, accessed: { raw: 'date 0x58c6', ms: U(2024, 5, 6, 0, 0, 0) } } };
let exportsList = [];
let fakeJobs = [];
const evSubs = {};
Object.assign(globalThis.electronAPI, {
    onE01Event: (ch, fn) => { (evSubs[ch] = evSubs[ch] || []).push(fn); return () => { evSubs[ch] = evSubs[ch].filter(f => f !== fn); }; },
    e01Find: async (a) => {
        calls.push(['find', a]);
        return { ok: true, found: [
            { path: 'E:\\ev\\DP-1\\FileSystem\\1\\DRIVE.E01', from: 'E:\\ev\\DP-1', exists: true },
            { path: 'F:\\gone\\OLD.E01', from: 'F:\\gone\\OLD.E01', exists: false },
            { path: 'D:\\img\\DISK.E01', from: 'D:\\img\\DISK.E01', exists: true },
        ] };
    },
    e01FsSummary: async (a) => {
        calls.push(['fs-summary', a]);
        const jobs = fakeJobs.filter(j => j.imageId === a.imageId);
        return fsStatus === 'none' ? { ok: true, exists: false, indexStatus: 'none', summary: null, jobs } : { ok: true, exists: true, indexStatus: fsStatus, summary: Object.assign({}, FS_SUMMARY, { upToDate: fsStatus !== 'outdated' }), jobs };
    },
    e01FsTree: async (a) => ({ ok: true, result: Object.values(ENT).filter(e => e.parent === a.parentId && e.isDir) }),
    e01FsList: async (a) => { calls.push(['fs-list', a]); const rows = Object.values(ENT).filter(e => e.parent === a.parentId && !e.isStream && (a.showDeleted !== false || e.allocated)); return { ok: true, result: { total: rows.length, rows } }; },
    e01FsFile: async (a) => (ENT[a.entryId] ? { ok: true, result: ENT[a.entryId] } : { ok: false, code: 'NO_ENTRY', error: 'This entry is not in the index.' }),
    e01FsRead: async (a) => { const b = a.entryId === 10 ? ZIPBYTES : Buffer.from('h\u0000i\u0000 \u0000t\u0000h\u0000e\u0000r\u0000e\u0000'); return { ok: true, result: { id: a.entryId, offset: a.offset, size: b.length, bytes: new Uint8Array(b.subarray(a.offset, a.offset + a.length)) } }; },
    e01Export: async (a) => { calls.push(['export', a]); const x = { id: 'exp_1', entryId: a.entryId, sourcePath: ENT[a.entryId].path, destination: 'C:\\cases\\C-1\\ComputerParser\\images\\img_1\\export\\P1_42_report.docx', fileName: 'P1_42_report.docx', sha256: 'e'.repeat(64), exportedAt: '2026-03-02T00:00:00Z' }; exportsList.push(x); return { ok: true, export: x }; },
    e01Exports: async () => ({ ok: true, exports: exportsList.slice() }),
    e01IndexStart: async (a) => { calls.push(['index-start', a]); fakeJobs.push({ imageId: a.imageId, kind: 'index', jobId: 'ij_1' }); return { ok: true, jobId: 'ij_1' }; },
    e01HashStart: async (a) => { calls.push(['hash-start', a]); fakeJobs.push({ imageId: a.imageId, kind: 'hash', jobId: 'hj_1' }); return { ok: true, jobId: 'hj_1' }; },
    e01JobCancel: async (a) => { calls.push(['job-cancel', a]); return { ok: true, cancelled: true }; },
    e01DeriveStart: async (a) => { calls.push(['derive-start', a]); if (deriveResult.ok) fakeJobs.push({ imageId: a.imageId, kind: 'derive', jobId: deriveResult.jobId }); return deriveResult; },
    e01MediaList: async (a) => { calls.push(['media-list', a]); return { ok: true, result: { total: 0, hiddenNsrl: 0, ready: true, rows: [] } }; },
    e01MediaInfo: async (a) => { calls.push(['media-info', a]); return { ok: true, result: { entry: ENT[a.entryId] || null, hits: [], nsrl: false, exif: null, alsoAt: null } }; },
    e01MediaReveal: async (a) => { calls.push(['media-reveal', a]); return { ok: true }; },
    e01MatchDecision: async (a) => { calls.push(['match-decision', a]); return decisionResult; },
    e01HsList: async () => { calls.push(['hs-list']); return { ok: true, sets: [], nsrl: null, stamp: 's1', job: hsListJob }; },
    e01HsPick: async (a) => { calls.push(['hs-pick', a]); return { ok: true, path: 'D:\\sets\\synthetic.json' }; },
    e01HsImport: async (a) => { calls.push(['hs-import', a]); return { ok: true, jobId: 'hs_1' }; },
    e01HsRemove: async (a) => { calls.push(['hs-remove', a]); return { ok: true, removed: a.nsrl ? 'nsrl' : a.setId }; },
    e01ContentsSummary: async (a) => { calls.push(['contents-summary', a]); return { ok: true, result: CONTENTS }; },
    e01ViewLog: async (a) => { calls.push(['view-log', a]); return viewLogResult; },
    e01PdfPage: async (a) => { calls.push(['pdf-page', a]); return pdfResult(a); },
    e01ContentsList: async (a) => {
        calls.push(['contents-list', a]);
        let rows = CROWS.filter(r => (a.cat === 'all' || r.cat === a.cat) && (a.only === 'noise' ? r.noise : !r.noise));
        if (a.only === 'deleted') rows = rows.filter(r => r.allocated === false);
        if (a.only === 'present') rows = rows.filter(r => r.allocated !== false);
        if (a.only === 'del-fits') rows = rows.filter(r => r.allocated === false && r.startsLike === true);
        if (a.only === 'del-nofit') rows = rows.filter(r => r.allocated === false && r.startsLike === false);
        if (a.only === 'noise') rows = rows.map(r => Object.assign({}, r, { setAside: true }));
        if (a.only === 'trash') rows = rows.filter(r => r.inTrash);
        if (a.q) rows = rows.filter(r => r.name.toLowerCase().includes(a.q.toLowerCase()));
        return { ok: true, result: { total: rows.length, rows: rows.slice(a.offset || 0, (a.offset || 0) + (a.limit || 100)) } };
    },
});
const CONTENTS = {
    files: 90, live: 83, deleted: 7, bytes: 5e8, liveBytes: 4.5e8, delBytes: 5e7, volBytes: 3.9e9, orphans: 2,
    noise: { n: 3, bytes: 7e10 },
    hashed: 90, mismatch: 1, noTime: 2, indexState: 'ready',
    cats: [
        { cat: 'documents', n: 12, del: 2, live: 10, bytes: 1e6, liveBytes: 8e5, delBytes: 2e5, delFits: 1, delNoFit: 1, oldest: U(2019, 3, 1, 0, 0, 0), newest: U(2025, 6, 1, 0, 0, 0),
            liveOldest: U(2019, 3, 1, 0, 0, 0), liveNewest: U(2025, 6, 1, 0, 0, 0), delOldest: U(2024, 1, 1, 0, 0, 0), delNewest: U(2024, 1, 1, 0, 0, 0) },
        { cat: 'pdf', n: 3, del: 0, live: 3, bytes: 3e5, liveBytes: 3e5, delBytes: 0, oldest: U(2024, 1, 1, 0, 0, 0), newest: U(2024, 2, 1, 0, 0, 0), liveOldest: U(2024, 1, 1, 0, 0, 0), liveNewest: U(2024, 2, 1, 0, 0, 0) },
        { cat: 'spreadsheets', n: 0, del: 0, live: 0, bytes: 0, oldest: null, newest: null },
        { cat: 'pictures', n: 40, del: 4, live: 36, bytes: 2e8, liveBytes: 1.9e8, delBytes: 1e7, delFits: 0, delNoFit: 4, oldest: U(2020, 1, 1, 0, 0, 0), newest: U(2025, 1, 1, 0, 0, 0) },
        { cat: 'videos', n: 2, del: 1, live: 1, bytes: 2.5e8, liveBytes: 2e8, delBytes: 5e7, oldest: U(2025, 1, 1, 0, 0, 0), newest: U(2025, 1, 1, 0, 0, 0) },
        { cat: 'archives', n: 1, del: 0, live: 1, bytes: 1e5, liveBytes: 1e5, oldest: null, newest: null },
        { cat: 'containers', n: 1, del: 0, live: 1, bytes: 4e7, liveBytes: 4e7, oldest: null, newest: null },
        { cat: 'programs', n: 5, del: 0, live: 5, bytes: 1e6, liveBytes: 1e6, oldest: null, newest: null },
        { cat: 'other', n: 26, del: 0, live: 26, bytes: 1e6, liveBytes: 1e6, oldest: null, newest: null },
    ],
    years: [{ y: '2019', n: 1, del: 0 }, { y: '2024', n: 5, del: 1 }, { y: '2025', n: 80, del: 6 }],
    trash: { n: 3, del: 1, bytes: 4096 },
    clues: [{ key: 'mac', names: ['.Spotlight-V100', '.fseventsd'] }, { key: 'camera', names: ['DCIM'] }],
    appleDouble: 4,
    topFolders: [{ id: 2, n: 30, del: 3, vol: 1, path: '\\Users<x>', name: 'Users', parent: 1, allocated: true }],
};
const CROWS = [
    { id: 10, vol: 1, parent: 1, name: 'report<1>.docx', ext: 'docx', path: '\\report<1>.docx', allocated: false, size: 300, modified: U(2026, 1, 2, 3, 4, 5), cat: 'documents', catBy: 'name', inTrash: false, sig: 'zip', sigMatch: false, startsLike: false, startsAs: 'zip' },
    { id: 12, vol: 1, parent: 2, name: 'notes.txt', ext: 'txt', path: '\\Users\\notes.txt', allocated: true, size: 20, modified: U(2025, 1, 2, 3, 4, 5), cat: 'documents', catBy: 'name', inTrash: true },
    { id: 13, vol: 2, parent: 100, name: 'NOEXT', path: '\\NOEXT', allocated: true, size: 20, modified: U(2025, 1, 2, 3, 4, 5), cat: 'pictures', catBy: 'content', inTrash: false },
    { id: 14, vol: 1, parent: 1, name: 'old.txt', ext: 'txt', path: '\\old.txt', allocated: false, size: 20, modified: U(2024, 1, 2, 3, 4, 5), cat: 'documents', catBy: 'name', inTrash: false, startsLike: true },
    { id: 15, vol: 1, parent: 3, name: '\u0001\ufffd.~', path: '\\$OrphanFiles\\\u0001\ufffd.~', allocated: false, size: 9e10, modified: null, cat: 'other', catBy: 'name', inTrash: false, noise: true },
];
let deriveResult = { ok: true, jobId: 'dj_1' };
let viewLogResult = { ok: true };
let pdfResult = (a) => ({ ok: true, result: { id: a.entryId, pages: 3, page: a.page, width: 100, height: 140, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } });
const blobUrls = { made: [], revoked: [] };
URL.createObjectURL = (b) => { const u = 'blob:test/' + (blobUrls.made.length + 1); blobUrls.made.push({ u, type: b && b.type, size: b && b.size }); return u; };
URL.revokeObjectURL = (u) => { blobUrls.revoked.push(u); };
let decisionResult = { ok: true, by: 'tester', at: '2026-03-03T00:00:00Z' };
let hsListJob = null;

(async () => {
    // ─── helpers ────────────────────────────────────────────────────────
    console.log('helpers');
    ok('fmtUtc ISO', I.fmtUtc('2026-01-02T03:04:05Z') === '2026-01-02 03:04:05 UTC', I.fmtUtc('2026-01-02T03:04:05Z'));
    ok('fmtUtc ms', I.fmtUtc(Date.UTC(2026, 11, 31, 23, 59, 58)) === '2026-12-31 23:59:58 UTC');
    ok('fmtUtc empty', I.fmtUtc(null) === '' && I.fmtUtc('') === '');
    ok('fmtUtc junk kept as is', I.fmtUtc('not a date') === 'not a date');
    ok('fmtBytes small', I.fmtBytes(512) === '512 bytes');
    ok('fmtBytes GB shows exact bytes', I.fmtBytes(4000000000) === '4.00 GB (4,000,000,000 bytes)', I.fmtBytes(4000000000));
    ok('fmtBytes null', I.fmtBytes(null) === '' && I.fmtBytes('x') === '');
    ok('shortBytes', I.shortBytes(1500000000) === '1.5 GB' && I.shortBytes(12) === '12 B');
    ok('segLabel', I.segLabel('DISK.E01') === 'E01' && I.segLabel('a.b.e0a') === 'E0A' && I.segLabel('') === '');
    ok('esc', I.esc('<a href="x">\'&') === '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');

    // ─── module ─────────────────────────────────────────────────────────
    console.log('module');
    const m0 = new ComputerParserModule('7', 'C-1', 'Case');
    await m0.init('cp-host', {});
    ok('empty: list called with caseNumber', calls.some(c => c[0] === 'list' && c[1].caseNumber === 'C-1'));
    ok('empty: UI mounted', host.innerHTML.includes('data-cp-shell'));
    await tick(); await tick();
    const main0 = host.querySelector('[data-cp-main]');
    ok('empty: empty state shown', main0 && main0.innerHTML.includes('No disk images in this case yet.'));
    ok('empty: says nothing is copied or written', main0.innerHTML.includes('Nothing is copied, and nothing is written'));
    const nav0 = host.querySelector('[data-cp-nav]');
    ok('nav: Activity group label', nav0.innerHTML.includes('Activity — What did they do?'));
    ok('nav: File system present', nav0.innerHTML.includes('📁 File system'));
    ok('nav: not-read-yet title, no counts without image', nav0.innerHTML.includes('Not read yet') && !nav0.innerHTML.includes('mp-count'));

    // second module on the same page drops the first one's listeners
    const evil = mkImage('img_1', 'Drive <img src=x onerror=alert(1)>');
    listImages = [evil];
    openResult = { ok: true, image: Object.assign({}, evil, { dataPilot: DP }), check: { ok: true, changes: [] }, verifications: [] };
    host.innerHTML = '';
    const m = new ComputerParserModule('7', 'C-1', 'Case');
    await m.init('cp-host', {});
    ok('one live module: old listeners dropped', subs.prog.length === 1 && subs.done.length === 1, { p: subs.prog.length, d: subs.done.length });
    await tick(); await tick(); await tick();
    const main = host.querySelector('[data-cp-main]');
    const H = main.innerHTML;
    ok('overview: opened image', calls.some(c => c[0] === 'open' && c[1].imageId === 'img_1'));
    ok('overview: label escaped', H.includes('Drive &lt;img src=x onerror=alert(1)&gt;') && !H.includes('<img src=x'));
    ok('picker: label escaped', !host.querySelector('[data-cp-picker]').innerHTML.includes('<img src=x'));
    ok('overview: verify card', H.includes('data-cp-verify="img_1"') && H.includes('Not verified yet') && H.includes('Verify now'));
    ok('overview: stored hashes shown', H.includes('a'.repeat(32)) && H.includes('b'.repeat(40)));
    ok('overview: header raw kept', H.includes('2026 1 2 3 4 5'));
    ok('overview: local-unknown read without UTC', H.includes('Read as 2026-01-02 03:04:05 — clock of the acquiring computer'), H.match(/Read as[^<]*/));
    ok('overview: other header value', H.includes('Other value &quot;zz&quot;'));
    ok('overview: raw header escaped', H.includes('&lt;raw&gt;'));
    ok('overview: segments listed', H.includes('<b>E01</b>') && H.includes('<b>E02</b>') && H.includes('2,000,000,000'));
    ok('segments: same size vs DataPilot', H.includes('cp-ok">same size'));
    ok('segments: differs vs DataPilot', H.includes('DataPilot recorded 1,499,999,999 bytes'));
    ok('segments: extra files named', H.includes('Also in the folder, not part of the image: dptData.db'));
    ok('DataPilot card', H.includes('Recorded by DataPilot') && H.includes('Synthetic SSD') && H.includes('FAT32'));
    ok('DataPilot: missing hash says not recorded', H.includes('not recorded'));
    ok('DataPilot: segment-hash caveat', H.includes('does not re-hash the segment files'));
    ok('no change banner when check ok', !H.includes('cp-alert'));
    const nav = host.querySelector('[data-cp-nav]');
    ok('nav: soon items with image', nav.innerHTML.includes('cp-soon') && nav.innerHTML.includes('mp-count'));
    await tick();
    const dock = host.querySelector('[data-cp-dock]');
    ok('dock: annotations footer', dock.innerHTML.includes('Brought forward by VIPER from parsed records. Nothing here is flagged. Only you flag.'));
    ok('dock: brought-forward slot', dock.innerHTML.includes('data-cp-bf="img_1"') && dock.innerHTML.includes('Plain facts from the parsed records'));
    const env = dock.querySelector('[data-cp-env]');
    ok('dock: env filled', env && env.innerHTML.includes('TESTPC') && env.innerHTML.includes('Network attempts'));

    // change banner
    const ui = m.ui;
    const ch = ui._changedHtml({ ok: false, checkedAt: '2026-03-01T00:00:00Z', changes: [{ kind: 'size', segment: 'DISK.E02', text: 'DISK.E02 <size> changed' }] });
    ok('change banner', ch.includes('cp-alert') && ch.includes('DISK.E02 &lt;size&gt; changed') && ch.includes('VIPER did not change any file'));

    // verify flow
    host.contains = () => true;   // _onClick checks root.contains
    await ui._onClick({ target: { closest: () => ({ getAttribute: () => 'verify', disabled: false }) } });
    ok('verify: called for image', calls.some(c => c[0] === 'verify' && c[1].imageId === 'img_1' && c[1].caseNumber === 'C-1'));
    ok('verify: job tracked', m.job('img_1') && m.job('img_1').jobId === 'job_1');
    const vh = ui._verifyHtml(m.opened('img_1'));
    ok('verify: running html', vh.includes('Verifying') && vh.includes('data-cp-prog="img_1"') && vh.includes('Stop') && !vh.includes('Verify now'));
    subs.prog[0]({ jobId: 'job_1', caseNumber: 'OTHER', imageId: 'img_1', done: 5, total: 10 });
    ok('progress: other case ignored', m.job('img_1').done === 0);
    subs.prog[0]({ jobId: 'job_1', caseNumber: 'C-1', imageId: 'img_1', done: 2000000000, total: 4000000000 });
    ok('progress: job updated', m.job('img_1').done === 2000000000);
    ok('progress text', ui._progText(2000000000, 4000000000) === '50% · 2.0 GB of 4.0 GB read', ui._progText(2000000000, 4000000000));
    const rec = { id: 'ver_1', result: 'mismatch', text: 'The MD5 computed <x> does not match', stored: { md5: 'a'.repeat(32), sha1: 'b'.repeat(40) }, computed: { md5: 'd'.repeat(32), sha1: 'b'.repeat(40) }, chunkErrors: [{ chunk: 3, segment: 'DISK.E01', offset: 99, message: 'bad <crc>' }], bytesRead: 4000000000, mediaSize: 4000000000, startedAt: '2026-03-01T00:00:00Z', endedAt: '2026-03-01T01:00:00Z', by: 'tester', machine: 'TESTPC', reader: { name: 'viper-ewf', version: '1.0.0' } };
    toasts.length = 0;
    subs.done[0]({ jobId: 'job_1', caseNumber: 'C-1', imageId: 'img_1', record: rec, saved: true });
    ok('done: job cleared', !m.job('img_1'));
    ok('done: record appended', m.opened('img_1').verifications.length === 1);
    ok('done: toast escaped', toasts.length === 1 && toasts[0].t === 'error' && toasts[0].m.includes('&lt;img') && toasts[0].m.includes('Mismatch'), toasts);
    const vh2 = ui._verifyHtml(m.opened('img_1'));
    ok('mismatch: badge', vh2.includes('cp-v-mismatch') && vh2.includes('>Mismatch<'));
    ok('mismatch: differing hash marked', /cp-diff">d{32}/.test(vh2));
    ok('mismatch: same SHA-1 not marked', !/cp-diff">b{40}/.test(vh2));
    ok('mismatch: text escaped', vh2.includes('computed &lt;x&gt;'));
    ok('chunk errors listed + escaped', vh2.includes('1 chunk(s) could not be read cleanly') && vh2.includes('bad &lt;crc&gt;'));
    ok('verify again button', vh2.includes('Verify again'));
    m.opened('img_1').verifications.push(Object.assign({}, rec, { id: 'ver_2', result: 'verified', text: 'ok' }));
    const vh3 = ui._verifyHtml(m.opened('img_1'));
    ok('history shown with 2', vh3.includes('All verifications (2)') && vh3.includes('cp-v-verified'));
    subs.done[0]({ jobId: 'job_x', caseNumber: 'C-1', imageId: 'img_1', record: rec, saved: false, error: 'disk full' });
    ok('done unsaved: not appended, toast says so', m.opened('img_1').verifications.length === 2 && toasts[toasts.length - 1].m.includes('could not be saved: disk full'));

    // BUSY re-attach
    verifyResult = { ok: false, code: 'BUSY', jobId: 'job_9', error: 'busy' };
    await m.verify('img_1');
    ok('BUSY re-attaches job', m.job('img_1') && m.job('img_1').jobId === 'job_9');
    await m.cancel('img_1');
    ok('cancel uses jobId', calls.some(c => c[0] === 'cancel' && c[1].jobId === 'job_9'));

    // no stored hash
    const nh = ui._verifyHtml({ image: mkImage('img_z', 'z', { storedHashes: {} }), verifications: [] });
    ok('no stored hash text', nh.includes('No hash is stored in this image.') && nh.includes('not stored'));

    // ─── add dialog ─────────────────────────────────────────────────────
    console.log('add dialog');
    ui.openAdd();
    const card = () => ui._modal.querySelector('[data-cp-addbody]');
    ok('add: pick step', card().innerHTML.includes('Choose .E01 file'));
    await ui._choose();
    ok('add: ready step', ui._add.step === 'ready' && card().innerHTML.includes('Add to case') && card().innerHTML.includes('data-cp-verifynow'));
    ok('add: label defaults from header', ui._add.label === 'Synthetic drive', ui._add.label);
    ok('add: DataPilot found', card().innerHTML.includes('Found: <span class="mp-mono mp-break">D:\\img\\dptData.db'));
    ok('add: segment chips', card().innerHTML.includes('cp-segchip') && card().innerHTML.includes('<b>E02</b>'));
    verifyResult = { ok: true, jobId: 'job_2' };
    await ui._doAdd();
    ok('add: added with label', calls.some(c => c[0] === 'add' && c[1].label === 'Synthetic drive' && c[1].caseNumber === 'C-1'));
    ok('add: verifying step', ui._add && ui._add.step === 'verifying' && card().innerHTML.includes('Stop verification') && card().innerHTML.includes('Close and keep working'));
    ok('add: new image selected', ui.st.imageId === 'img_new');
    subs.done[0]({ jobId: 'job_2', caseNumber: 'C-1', imageId: 'img_new', record: { result: 'verified', text: 'Both match.' }, saved: true });
    ok('add: done step', ui._add.step === 'done' && card().innerHTML.includes('cp-v-verified') && card().innerHTML.includes('Open the image'));
    ui._closeModal();
    ok('add: closed', !ui._modal && !ui._add);

    ui.openAdd();
    ui._add.path = 'D:\\dup\\DISK.E01';
    await ui._doAdd();
    ok('DUPLICATE: Open it', ui._add.step === 'error' && card().innerHTML.includes('Already in this case.') && card().innerHTML.includes('data-cp-m="open-dup" data-id="img_dup"'));
    const e1 = ui._addErrorHtml({ path: 'D:\\x<y>.bin', err: { code: 'NOT_EWF', message: 'Signature <bad>', signatureHex: '4d5a9000' } });
    ok('NOT_EWF error', e1.includes('This file is not an E01 image.') && e1.includes('Signature &lt;bad&gt;') && e1.includes('4d5a9000') && e1.includes('x&lt;y&gt;.bin'));
    const e2 = ui._addErrorHtml({ err: { code: 'MISSING_SEGMENT', message: 'DISK.E02 is missing' } });
    ok('MISSING_SEGMENT error + hint', e2.includes('A segment file is missing.') && e2.includes('Keep all segment files'));
    const e3 = ui._addErrorHtml({ err: { code: 'WHATEVER', message: 'x' } });
    ok('unknown error head', e3.includes('The image could not be read.'));
    ui._closeModal();

    globalThis.electronAPI.e01Inspect = async () => ({ ok: true, result: { path: 'p', detected: false, image: null, error: { code: 'NOT_EWF', message: 'nope' } } });
    ui.openAdd();
    await ui._choose();
    ok('inspect error → error step', ui._add.step === 'error' && card().innerHTML.includes('This file is not an E01 image.'));
    ui._closeModal();

    // ─── add: locate (folder / dptData.db / later segment / several / zip / none / missing)
    console.log('add: locate');
    const savedInspect = globalThis.electronAPI.e01Inspect, savedPick = globalThis.electronAPI.e01Pick;
    const inspected = [], picks = [];
    let locRes = null;
    globalThis.electronAPI.e01Inspect = async (a) => { inspected.push(a.path); return { ok: true, result: { image: mkImage('x', 'x'), dataPilot: DP } }; };
    globalThis.electronAPI.e01Pick = async (a) => { picks.push(a); return { ok: true, path: a && a.folder ? 'D:\\DP\\acq' : 'D:\\DP\\acq\\dptData.db' }; };
    globalThis.electronAPI.e01Locate = async (a) => locRes(a.path);
    const found1 = 'D:\\DP\\acq\\FileSystem\\1\\PHYSICALDRIVE1.E01';
    ui.openAdd();
    ok('locate: pick step offers a folder', card().innerHTML.includes('data-cp-m="choose-folder"') && card().innerHTML.includes('or the folder it is in'));
    locRes = (p) => ({ ok: true, result: { kind: 'found', found: [found1], chosen: p, from: 'folder' } });
    await ui._choose('', true);
    ok('locate: folder picker used', picks.length === 1 && picks[0] && picks[0].folder === true);
    ok('locate: folder → its one E01 inspected', inspected[inspected.length - 1] === found1 && ui._add.step === 'ready' && ui._add.path === found1);
    ok('locate: folder note', card().innerHTML.includes('Found in the folder you chose.') && card().innerHTML.includes('cp-locnote'));
    locRes = (p) => ({ ok: true, result: { kind: 'found', found: [found1], chosen: p, from: 'file' } });
    await ui._choose();
    ok('locate: file picker used', picks.length === 2 && !(picks[1] && picks[1].folder));
    ok('locate: dptData.db → E01 near it', ui._add.path === found1 && card().innerHTML.includes('dptData.db is not a disk image. This E01 was found near it.'));
    locRes = (p) => ({ ok: true, result: { kind: 'segment', path: 'D:\\i\\DISK.E01', chosen: p } });
    await ui._choose('D:\\i\\DISK.E02');
    ok('locate: later segment → first', inspected[inspected.length - 1] === 'D:\\i\\DISK.E01' && card().innerHTML.includes('You chose DISK.E02, a later segment of the image.'));
    locRes = (p) => ({ ok: true, result: { kind: 'found', found: ['D:\\a\\<1>.E01', 'D:\\b\\2.E01'], chosen: p, from: 'folder' } });
    const nIns = inspected.length;
    await ui._choose('D:\\x');
    const sevH = card().innerHTML;
    ok('locate: several → list, nothing guessed', ui._add.step === 'several' && inspected.length === nIns && sevH.includes('2 E01 images were found in the folder you chose.')
        && sevH.includes('data-cp-m="use" data-v="D:\\a\\&lt;1&gt;.E01"') && sevH.includes('cp-found-row'), sevH.slice(0, 300));
    locRes = (p) => ({ ok: true, result: { kind: 'e01', path: p } });
    await ui._onAddClick({ target: { closest: () => ({ getAttribute: (k) => (k === 'data-cp-m' ? 'use' : k === 'data-v' ? 'D:\\b\\2.E01' : null) }) } });
    ok('locate: several → use one', inspected[inspected.length - 1] === 'D:\\b\\2.E01' && ui._add.step === 'ready');
    locRes = (p) => ({ ok: true, result: { kind: 'zip', chosen: p } });
    await ui._choose('D:\\z\\acq.zip');
    ok('locate: zip → unzip first', ui._add.step === 'error' && card().innerHTML.includes('This is a zip file, not a disk image.') && card().innerHTML.includes('Unzip it first') && card().innerHTML.includes('acq.zip is a zip file.'));
    ok('locate: error offers a folder', card().innerHTML.includes('data-cp-m="choose-folder"'));
    locRes = (p) => ({ ok: true, result: { kind: 'none', chosen: p, from: 'folder' } });
    await ui._choose('D:\\empty');
    ok('locate: none', ui._add.step === 'error' && card().innerHTML.includes('No E01 image was found in that folder.') && card().innerHTML.includes('Folder: <span class="mp-mono">D:\\empty'));
    locRes = (p) => ({ ok: true, result: { kind: 'missing', chosen: p } });
    await ui._choose('D:\\gone');
    ok('locate: missing', ui._add.step === 'error' && card().innerHTML.includes('The file could not be found.'));
    locRes = () => ({ ok: false, error: 'boom' });
    await ui._choose('D:\\i\\RAW.E01');
    ok('locate: failure → inspects the chosen path', inspected[inspected.length - 1] === 'D:\\i\\RAW.E01' && ui._add.step === 'ready');
    ui._closeModal();
    delete globalThis.electronAPI.e01Locate;
    globalThis.electronAPI.e01Inspect = savedInspect; globalThis.electronAPI.e01Pick = savedPick;
    ok('add: build started after add (then hash)', calls.some(c => c[0] === 'index-start' && c[1].imageId === 'img_new' && c[1].rebuild === false));
    fakeJobs = [];

    // ─── file system ────────────────────────────────────────────────────
    console.log('file system');
    const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
    const fb = (act, attrs) => ({ getAttribute: (k) => (k === 'data-cp-act' ? act : (attrs && k in attrs ? attrs[k] : null)), disabled: false });
    const click = async (act, attrs) => { await ui._onClick({ target: { closest: () => fb(act, attrs) } }); await settle(); };
    globalThis.viperConfirm = async (msg, o) => { globalThis._confirm = { msg, o }; return true; };
    const mainF = host.querySelector('[data-cp-main]');
    const navF = () => host.querySelector('[data-cp-nav]').innerHTML;
    const bf = () => { const d = host.querySelector('[data-cp-dock]'); const s = d && d.querySelector('[data-cp-bf="img_1"]'); return s ? s.innerHTML : ''; };
    ui.st.imageId = 'img_1'; ui.st.view = 'overview';
    m._fsSum.clear();
    await ui._paintMain(); await settle();
    const tilesH = (mainF.querySelector('[data-cp-fsov="img_1"]') || {}).innerHTML || '';
    ok('tiles: files / deleted / flagged by you', tilesH.includes('>90<') && tilesH.includes('🗑 Deleted entries') && tilesH.includes('⚑ Flagged by you') && tilesH.includes('in 2 partition(s)'), tilesH.slice(0, 200));
    ok('nav: File system count = files + folders', navF().includes('data-view="fs"') && navF().includes('110'));
    ok('nav: your marks group', navF().includes('Your marks') && navF().includes('Only you mark entries') && navF().includes('⚑ Flagged'));
    const parseH = (mainF.querySelector('[data-cp-parse="img_1"]') || {}).innerHTML || '';
    ok('parse: built + hash again', parseH.includes('Built · 120 entries in 2 partition(s)') && parseH.includes('Build again') && parseH.includes('Hash again'), parseH.slice(0, 300));
    ok('parse: hash breakdown + signature line', parseH.includes('93 of 93 files and streams hashed') && parseH.includes('4 from deleted entries') && parseH.includes('1 file(s) have a file signature that differs'));
    ok('parse: activity lists what is read; sign-in events not read, said so', parseH.includes('Programs run (UserAssist and Prefetch)') && parseH.includes('web history, downloads') && parseH.includes('Sign-in events (Windows event logs) are not read in this version') && !parseH.includes('comes next'));
    const layH = (mainF.querySelector('[data-cp-layout="img_1"]') || {}).innerHTML || '';
    ok('layout: scheme + guid + gap + bitlocker', layH.includes('GPT partition table') && layH.includes('GUID-TEST') && layH.includes('Space outside the partitions') && layH.includes('BitLocker encrypted — not read'), layH.slice(0, 300));
    ok('layout: bar segments', layH.includes('cp-dseg cp-dseg-ntfs') && layH.includes('cp-dseg cp-dseg-fat') && layH.includes('cp-dseg cp-dseg-gap') && layH.includes('cp-dseg cp-dseg-enc'));
    ok('layout: label + start byte', layH.includes('“DATA”') && layH.includes('2,001,048,576'));
    ok('dock: deleted wording', bf().includes('Deleted entries') && bf().includes('may still have been overwritten') && !/not overwritten/i.test(bf()));
    ok('dock: orphans + time basis per partition', bf().includes('$OrphanFiles') && bf().includes('P1 NTFS: NTFS stores times in UTC') && bf().includes('P2 FAT32: FAT stores the clock'));
    ok('dock: push disabled with no flags', bf().includes('data-cp-act="fs-push" disabled') && bf().includes('Only you flag; VIPER does not.'));

    // File system view (NTFS root first)
    await click('view', { 'data-view': 'fs' });
    const treeH = () => (mainF.querySelector('[data-cp-tree]') || {}).innerHTML || '';
    const listH = () => (mainF.querySelector('[data-cp-list]') || {}).innerHTML || '';
    const detEl = () => mainF.querySelector('[data-cp-detail]');
    const detH = () => (detEl() || {}).innerHTML || '';
    const tabH = () => { const d = detEl(); const t = d && d.querySelector('[data-cp-tabbody]'); return t ? t.innerHTML : ''; };
    ok('fs: head + provenance chip', mainF.innerHTML.includes('📁 File system') && mainF.innerHTML.includes('cp-prov') && mainF.innerHTML.includes('E01 · Drive &lt;img'));
    ok('fs: no banner when idle', !mainF.innerHTML.includes('cp-fsbanner'));
    ok('fs: nothing chosen → list takes the space', mainF.innerHTML.includes('cp-fsright is-nosel'));
    ok('tree: partitions', treeH().includes('P1 · NTFS') && treeH().includes('P2 · FAT32 “DATA”'), treeH().slice(0, 300));
    ok('tree: BitLocker partition off', treeH().includes('cp-tnode-off') && treeH().includes('BitLocker encrypted — not read'));
    ok('tree: deleted badge + orphans virtual', treeH().includes('1 del') && treeH().includes('$OrphanFiles') && treeH().includes('cp-tnode-virt') && treeH().includes('Made by VIPER'));
    ok('list: listed root of P1, deleted shown', calls.some(c => c[0] === 'fs-list' && c[1].parentId === 1 && c[1].showDeleted === true && c[1].limit === 200));
    ok('list: name escaped', listH().includes('report&lt;1&gt;.docx') && !listH().includes('report<1>'));
    ok('list: chips', listH().includes('cp-chip-del') && listH().includes('Signature differs') && listH().includes('Has streams'));
    ok('list: time basis in headers', listH().includes('Modified ($SI, UTC)') && listH().includes('Created ($SI, UTC)') && listH().includes('MFT #'));
    ok('list: raw time in cell', listH().includes('<td class="cp-time">2026-01-02 03:04:05</td>'));
    ok('list: footer states basis + deleted meaning', listH().includes('3 of 3 entries shown.') && listH().includes('$STANDARD_INFORMATION times, in UTC') && listH().includes('MFT entry is marked not in use'));
    ok('list: root has no Up', listH().includes('data-cp-act="fs-up" disabled'));
    ok('detail: empty prompt', detH().includes('Choose an entry'));

    await ui._selectEntry(10); await settle();
    ok('detail: $SI UTC times', detH().includes('Modified ($SI)') && detH().includes('2026-01-02 03:04:05 UTC'));
    ok('detail: $FN created', detH().includes('Created ($FN)') && detH().includes('2025-12-30 01:02:03 UTC'));
    ok('detail: stream link', detH().includes('Zone.Identifier') && detH().includes('open stream'));
    ok('detail: provenance chip', detH().includes('E01 P1 \\report&lt;1&gt;.docx'));
    ok('detail: deleted caveat + content wording', detH().includes('it may still have been overwritten') && detH().includes('1 of 1 clusters not in use by other files'));
    ok('detail: signature + hash state', detH().includes('zip · differs from the extension') && detH().includes('f'.repeat(32)) && detH().includes('deleted entry (may still have been overwritten)'));
    ok('detail: MFT entry + sequence', detH().includes('42 (sequence 3)'));
    ok('detail: export button enabled', /data-cp-act="fs-export" data-id="10" (?!disabled)/.test(detH()) && detH().includes('Export copy (logged)'));
    ok('hex tab: bytes', tabH().includes('50 4b 03 04') && tabH().includes('Bytes 0–'), tabH().slice(0, 200));
    await click('fs-tab', { 'data-tab': 'zip' });
    ok('zip tab: listing', tabH().includes('word/document.xml') && tabH().includes('deflate') && tabH().includes('2026-01-02 10:20:30') && tabH().includes('1 of 1 item(s)'), tabH().slice(0, 300));
    ok('zip tab: nothing extracted', tabH().includes('Nothing inside was opened or extracted.'));
    await click('fs-tab', { 'data-tab': 'meta' });
    ok('meta tab: raw times + attributes', tabH().includes('$STANDARD_INFORMATION') && tabH().includes('$FILE_NAME') && tabH().includes('0x01DC7B...') && tabH().includes('0x0020 · archive'));

    // export (logged)
    toasts.length = 0;
    await click('fs-export', { 'data-id': '10' });
    ok('export: called with entry', calls.some(c => c[0] === 'export' && c[1].entryId === 10 && c[1].imageId === 'img_1' && c[1].caseNumber === 'C-1'));
    ok('export: toast says logged', toasts.some(t => t.m.includes('Logged in the case audit') && t.m.includes('P1_42_report.docx')), toasts);
    ok('export: shown in detail', detH().includes('Exported copies') && detH().includes('e'.repeat(64)));

    // flag + note (investigator only)
    await click('fs-flag', { 'data-id': '10' });
    ok('flag: counted', m.flagCount('img_1') === 1 && m.isFlagged('img_1', 10));
    const flagDoc = JSON.parse(ls.get('viperComputerParserFlags'))['C-1']['img_1'];
    ok('flag: snapshot keeps path + parent + vol', flagDoc.items['10'].path === '\\report<1>.docx' && flagDoc.items['10'].parent === 1 && flagDoc.items['10'].vol === 1 && !!flagDoc.items['10'].listedAt);
    ok('flag: list + detail repainted', listH().includes('cp-ib is-on') && detH().includes('Flagged by you'));
    ok('flag: nav count', /⚑ Flagged[\s\S]*?>1</.test(navF()));
    await click('fs-note', { 'data-id': '10' });
    const noteModal = ui._modal;
    ok('note: dialog', noteModal && noteModal.innerHTML.includes('Your note') && noteModal.innerHTML.includes('P1 \\report&lt;1&gt;.docx'));
    noteModal.querySelector('[data-cp-notetext]').value = '  My <note>  ';
    noteModal._ls.click[0]({ target: { closest: () => ({ getAttribute: () => 'save' }) } });
    await settle();
    ok('note: saved trimmed', m.noteOf('img_1', 10) === 'My <note>' && m.noteCount('img_1') === 1);
    ok('note: shown escaped in detail', detH().includes('My &lt;note&gt;') && detH().includes('Edit note'));

    // FAT partition: as-stored times
    await click('fs-open', { 'data-id': '100' });
    ok('fat list: as stored headers + dir entry', listH().includes('Modified (as stored)') && listH().includes('Dir entry') && listH().includes('3:64'), listH().slice(0, 300));
    ok('fat list: E5h deleted meaning', listH().includes('first byte E5h') && listH().includes('shown as &quot;_&quot;') && listH().includes('no time zone'));
    ok('fat list: up enabled? (root → disabled)', listH().includes('data-cp-act="fs-up" disabled'));
    await ui._selectEntry(101); await settle();
    ok('fat detail: as stored, date-only accessed', detH().includes('2024-05-06 07:08:10 (as stored)') && detH().includes('Accessed (date only)') && detH().includes('2024-05-06 (as stored)') && !detH().includes('($SI)'));
    ok('fat detail: deleted wording', detH().includes('Deleted (directory entry marked deleted)') && detH().includes('Directory entry'));
    ok('fat detail: meta still selected tab', tabH().includes('Directory entry') && tabH().includes('date 0x58c6 time 0x3905') && tabH().includes('FAT stores the clock'));
    await click('fs-tab', { 'data-tab': 'text' });
    ok('text tab: UTF-16LE read', tabH().includes('UTF-16LE') && tabH().includes('hi there') && tabH().includes('All of it'), tabH().slice(0, 200));
    await click('fs-flag', { 'data-id': '101' });
    ok('flag: second entry', m.flagCount('img_1') === 2);

    // show deleted off → reload without deleted
    ui._onChange({ target: { matches: (s) => s === '[data-cp-fsdel]', checked: false } });
    await settle();
    ok('show deleted off', calls.filter(c => c[0] === 'fs-list').pop()[1].showDeleted === false && listH().includes('deleted entries are hidden'));
    ui._onChange({ target: { matches: (s) => s === '[data-cp-fsdel]', checked: true } });
    await settle();

    // marks views
    await click('view', { 'data-view': 'flagged' });
    const mk = mainF.innerHTML;
    ok('marks: both entries with partitions', mk.includes('P1 \\report&lt;1&gt;.docx') && mk.includes('P2 \\_OTES.TXT') && mk.includes('2 entries'));
    ok('marks: per-partition time basis', mk.includes('2026-01-02 03:04:05 UTC') && mk.includes('2024-05-06 07:08:10 (as stored)'));
    ok('marks: note + goto + push', mk.includes('My &lt;note&gt;') && mk.includes('data-cp-act="fs-goto" data-id="101" data-parent="100"') && mk.includes('Push flagged to Evidence'));
    ok('marks: only you flag', mk.includes('VIPER does not flag anything'));
    await click('view', { 'data-view': 'notes' });
    ok('notes view', mainF.innerHTML.includes('✎ Your notes') && mainF.innerHTML.includes('1 entry') && mainF.innerHTML.includes('My &lt;note&gt;'));

    // push flagged → Evidence (WarrantFlags)
    let pushed = null;
    globalThis.WarrantFlags = { pushToEvidence: async (o) => {
        pushed = o;
        const r = await o.resolveFlags();
        pushed.rows = r.files; pushed.secs = o.getSectionConfigs(null, r); pushed.subj = o.getSubjectInfo(); pushed.bundle = await o.prepareBundle();
        return { success: true };
    } };
    globalThis._confirm = null;
    await click('fs-push');
    ok('push: confirm asked', globalThis._confirm && globalThis._confirm.msg.includes('Push 2 flagged entries'));
    ok('push: module + case', pushed && pushed.caseNumber === 'C-1' && pushed.moduleSlug === 'computer-parser' && pushed.evidenceKind === 'warrant-computer-parser');
    const r10 = pushed && pushed.rows.find(r => r.path === 'P1 \\report<1>.docx'), r101 = pushed && pushed.rows.find(r => r.path === 'P2 \\_OTES.TXT');
    ok('push: NTFS row in UTC', r10 && r10.modified === '2026-01-02 03:04:05 UTC' && r10.entry === '42-3' && r10.note === 'My <note>', r10);
    ok('push: NTFS row export + content', r10 && r10.exported.includes('P1_42_report.docx') && r10.content.includes('may still have been overwritten'));
    ok('push: FAT row as stored', r101 && r101.modified === '2024-05-06 07:08:10 (as stored, no time zone)' && r101.entry === '3:64', r101);
    ok('push: subject says only the investigator flags', pushed && /VIPER does not flag anything/.test(pushed.subj.Flags));
    ok('push: bundle has the exported copy', pushed && pushed.bundle.files.length === 1 && /P1_42_report\.docx$/.test(pushed.bundle.files[0].path));
    ok('push: section has 2 rows', pushed && pushed.secs[0].items.length === 2);

    // a mark whose entry is no longer listed (kept as 'o:vol|key' after a rebuild)
    {
        const d = m._flagsDoc('img_1');
        d.flagged.push('o:1|k-gone'); d.items['o:1|k-gone'] = { id: 77, vol: 1, key: 'k-gone', path: '\\gone<x>.txt', name: 'gone<x>.txt', size: 5, listedAt: '2026-03-01T00:00:00Z' };
        d.notes['o:1|k-gone'] = { text: 'old <n>', at: '2026-03-01T00:00:00Z' };
        m._flagsSave('img_1', d);
        const fileCalls = [];
        const savedFile = globalThis.electronAPI.e01FsFile;
        globalThis.electronAPI.e01FsFile = async (a) => { fileCalls.push(a.entryId); return savedFile(a); };
        await click('view', { 'data-view': 'flagged' });
        const g = mainF.innerHTML;
        ok('gone mark: listed with chip, no goto', g.includes('cp-chip-gone') && g.includes('Not in the current file list') && g.includes('P1 \\gone&lt;x&gt;.txt') && !g.includes('data-cp-act="fs-goto" data-id=""') && g.includes('old &lt;n&gt;'), g.slice(0, 400));
        ok('gone mark: buttons keyed by mark', g.includes('data-cp-act="fs-flag" data-mk="o:1|k-gone"') && g.includes('data-cp-act="fs-note" data-mk="o:1|k-gone"'));
        await click('fs-note', { 'data-mk': 'o:1|k-gone' });
        const gm = ui._modal;
        ok('gone mark: note dialog', gm && gm.innerHTML.includes('old &lt;n&gt;') && gm.innerHTML.includes('P1 \\gone&lt;x&gt;.txt'));
        gm.querySelector('[data-cp-notetext]').value = 'newer';
        gm._ls.click[0]({ target: { closest: () => ({ getAttribute: () => 'save' }) } });
        await settle();
        ok('gone mark: note saved on its key', m.markNote('img_1', 'o:1|k-gone') === 'newer');
        await click('fs-push');
        const rg = pushed && pushed.rows.find(r => r.path.startsWith('P1 \\gone<x>.txt'));
        ok('gone mark: report row says as listed', rg && rg.path.endsWith('(as listed when you marked it; not in the current file list)') && rg.note === 'newer' && rg.exported === '', rg);
        ok('gone mark: not read from the index', !fileCalls.includes(77) && !fileCalls.some(x => Number.isNaN(x)), fileCalls);
        ok('gone mark: export not matched by old id', pushed && pushed.bundle.files.length === 1);
        await click('fs-flag', { 'data-mk': 'o:1|k-gone' });
        await click('fs-note', { 'data-mk': 'o:1|k-gone' });
        ui._modal._ls.click[0]({ target: { closest: () => ({ getAttribute: () => 'del' }) } });
        await settle();
        const d2 = m._flagsDoc('img_1');
        ok('gone mark: unflag + delete note removes it', !d2.flagged.includes('o:1|k-gone') && !d2.notes['o:1|k-gone'] && !d2.items['o:1|k-gone'] && m.flagCount('img_1') === 2);
        globalThis.electronAPI.e01FsFile = savedFile;
    }

    // marks follow their entries after a rebuild (vol + key; ids change)
    {
        const resolveCalls = [];
        let resolveMap = {};
        let resolveFail = false;
        globalThis.electronAPI.e01FsResolve = async (a) => {
            resolveCalls.push(a);
            if (resolveFail) return { ok: false, code: 'NOT_INDEXED', error: 'x' };
            return { ok: true, result: a.keys.map(k => ({ vol: k.vol, key: k.key, id: resolveMap[`${k.vol}|${k.key}`] === undefined ? null : resolveMap[`${k.vol}|${k.key}`] })) };
        };
        const S = (st, fi) => ({ ok: true, indexStatus: 'ready', summary: { meta: { state: 'ready', startedAt: st, finishedAt: fi } } });
        const IM = 'img_sync';
        const at = '2026-03-01T00:00:00Z';
        m._flagsSave(IM, {
            flagged: ['5', '6', '7', '9', 'a:r1'],
            items: { 5: { id: 5, vol: 1, key: 'k5', path: '\\a' }, 6: { id: 6, vol: 1, key: 'k6', path: '\\b' }, 7: { id: 7, vol: 2, key: 'k7', path: '\\c' },
                8: { id: 8, vol: 1, key: 'k8', path: '\\d' }, 9: { id: 9, path: '\\legacy' }, 'a:r1': { rid: 'r1', kind: 'usb_device' } },
            notes: { 5: { text: 'n5', at }, 8: { text: 'n8', at } },
        });
        resolveMap = { '1|k5': 15, '2|k7': 7, '1|k8': 6 };
        const r1 = await m.syncMarks(IM, S('S1', 'F1'));
        const d1 = m._flagsDoc(IM);
        ok('sync: counts', r1.ok && r1.moved === 2 && r1.gone === 1, r1);
        ok('sync: asked by vol + key only', resolveCalls.length === 1 && resolveCalls[0].imageId === IM && resolveCalls[0].keys.length === 4 && resolveCalls[0].keys.every(k => typeof k.key === 'string' && k.key && Number.isInteger(k.vol)), resolveCalls[0]);
        ok('sync: renamed + kept', ['15', 'o:1|k6', '7', '9', 'a:r1'].every(k => d1.flagged.includes(k)) && d1.flagged.length === 5, d1.flagged);
        ok('sync: notes follow (8 → 6 while 6 moved away)', d1.notes['15'].text === 'n5' && d1.notes['6'].text === 'n8' && !d1.notes['5'] && !d1.notes['8'], d1.notes);
        ok('sync: copies keep path, id updated', d1.items['15'].id === 15 && d1.items['15'].path === '\\a' && d1.items['6'].key === 'k8' && d1.items['o:1|k6'].path === '\\b' && d1.items['9'].path === '\\legacy' && d1.items['a:r1'].rid === 'r1');
        ok('sync: build stamp kept', d1.indexAt === 'S1|F1');
        const gi = m.flaggedItems(IM).find(x => x.gone);
        ok('sync: gone item shape', gi && gi.id === null && gi.markKey === 'o:1|k6' && gi.path === '\\b' && m.isMarkFlagged(IM, 'o:1|k6'), gi);
        ok('sync: artifacts untouched', m.artFlaggedItems(IM).length === 1);
        const r2 = await m.syncMarks(IM, S('S1', 'F1'));
        ok('sync: same build is a no-op', r2.ok && r2.same && resolveCalls.length === 1);
        resolveMap = { '1|k5': 15, '1|k6': 20, '2|k7': 7, '1|k8': 6 };
        const r3 = await m.syncMarks(IM, S('S2', 'F2'));
        const d3 = m._flagsDoc(IM);
        ok('sync: gone mark comes back', r3.moved === 1 && r3.gone === 0 && d3.flagged.includes('20') && !d3.flagged.includes('o:1|k6') && d3.items['20'].id === 20 && !d3.items['o:1|k6'], d3.flagged);
        // two marks on one entry are merged
        m._flagsSave(IM, { flagged: ['o:1|k30'], items: { 30: { id: 30, vol: 1, key: 'k30', path: '\\e' }, 'o:1|k30': { id: 31, vol: 1, key: 'k30', path: '\\e' } },
            notes: { 30: { text: 'A', at: '2026-03-01T00:00:00Z' }, 'o:1|k30': { text: 'B', at: '2026-03-02T00:00:00Z' } }, indexAt: 'S2|F2' });
        resolveMap = { '1|k30': 30 };
        await m.syncMarks(IM, S('S3', 'F3'));
        const d4 = m._flagsDoc(IM);
        ok('sync: merge flag + both notes', d4.flagged.length === 1 && d4.flagged[0] === '30' && d4.notes['30'].text === 'A\n\nB' && d4.notes['30'].at === '2026-03-02T00:00:00Z' && Object.keys(d4.notes).length === 1, d4);
        resolveFail = true;
        const before = JSON.stringify(m._flagsDoc(IM));
        const r5 = await m.syncMarks(IM, S('S4', 'F4'));
        ok('sync: lookup failure leaves marks alone', !r5.ok && JSON.stringify(m._flagsDoc(IM)) === before);
        resolveFail = false;
        const r6 = await m.syncMarks(IM, { ok: true, indexStatus: 'building', summary: null });
        const r7 = await m.syncMarks(IM, { ok: true, indexStatus: 'ready', summary: { meta: { state: 'ready' } } });
        ok('sync: not ready / no stamp → nothing', r6.code === 'NOT_READY' && r7.code === 'NO_STAMP' && JSON.stringify(m._flagsDoc(IM)) === before);
        const p1 = m.syncMarks(IM, S('S5', 'F5')), p2 = m.syncMarks(IM, S('S5', 'F5'));
        ok('sync: one at a time per image', p1 === p2);
        await p1;
        const all = JSON.parse(ls.get('viperComputerParserFlags'));
        delete all['C-1'][IM];
        ls.set('viperComputerParserFlags', JSON.stringify(all));
    }

    // goto from marks → File system, FAT folder, entry selected
    await click('fs-goto', { 'data-id': '101', 'data-parent': '100' });
    ok('goto: fs view on FAT folder with entry', ui.st.view === 'fs' && listH().includes('_OTES.TXT') && detH().includes('P2 \\_OTES.TXT'));

    // rebuild → still parsing → progress → done
    fsStatus = 'building';
    await click('fs-build', { 'data-rebuild': '1' });
    ok('rebuild: confirmed + started with rebuild', globalThis._confirm.msg.includes('Build the file list again?') && calls.some(c => c[0] === 'index-start' && c[1].imageId === 'img_1' && c[1].rebuild === true));
    const ban = () => (mainF.querySelector('[data-cp-parse="img_1"]') || {}).innerHTML || '';
    ok('building: banner + still parsing + stop', mainF.innerHTML.includes('cp-fsbanner') && ban().includes('Still parsing') && ban().includes('data-cp-act="fs-stop" data-kind="index"'), ban().slice(0, 300));
    ok('building: nav shows …', navF().includes('…'));
    ok('one live module: fs event listeners', (evSubs['e01-index-progress'] || []).length === 1);
    evSubs['e01-index-progress'][0]({ caseNumber: 'C-1', imageId: 'img_1', jobId: 'ij_1', phase: 'walk', vol: 1, done: 50, total: 100 });
    await settle();
    ok('progress: partition + counts + bar', ban().includes('Partition 1 · reading entries · 50 of 100') && ban().includes('cp-pbar'));
    evSubs['e01-index-progress'][0]({ caseNumber: 'OTHER', imageId: 'img_1', jobId: 'ij_1', phase: 'walk', vol: 2, done: 1, total: 2 });
    await settle();
    ok('progress: other case ignored', ban().includes('50 of 100'));
    await click('fs-stop', { 'data-kind': 'index' });
    ok('stop: cancels the index job', calls.some(c => c[0] === 'job-cancel' && c[1].jobId === 'ij_1'));
    fsStatus = 'ready'; fakeJobs = [];
    toasts.length = 0;
    evSubs['e01-index-done'][0]({ caseNumber: 'C-1', imageId: 'img_1', jobId: 'ij_1', result: 'ready' });
    await settle();
    ok('done: toast', toasts.some(t => t.m === 'File list built.'), toasts);
    ok('done: banner gone, list back', !mainF.innerHTML.includes('cp-fsbanner') && listH().includes('report&lt;1&gt;.docx'));
    await click('fs-hash', { 'data-rebuild': '1' });
    ok('hash again: confirmed + started', globalThis._confirm.msg.includes('Hash every file again?') && calls.some(c => c[0] === 'hash-start' && c[1].rebuild === true));
    fakeJobs = [];
    toasts.length = 0;
    evSubs['e01-hash-done'][0]({ caseNumber: 'C-1', imageId: 'img_1', jobId: 'hj_1', result: 'done', files: 93 });
    await settle();
    ok('hash done: toast', toasts.some(t => t.m === 'Hashing finished: 93 file(s) hashed this time.'), toasts);

    // other index states
    fsStatus = 'outdated';
    const so = await ui._sum('img_1', true);
    ok('outdated: rebuild offered, no tiles', ui._parseHtml('img_1', so).includes('Built by an earlier version of VIPER') && ui._tilesHtml('img_1', so) === '');
    ok('outdated: nav count hidden', ui._navKey(so).startsWith('outdated'));
    await ui._paintMain(); await settle();
    ok('outdated: fs view asks to build', mainF.innerHTML.includes('Build the file list to browse this image.') && !mainF.innerHTML.includes('data-cp-tree'), mainF.innerHTML.slice(0, 600));
    fsStatus = 'none';
    const sn = await ui._sum('img_1', true);
    const pn = ui._parseHtml('img_1', sn);
    ok('none: build button + hashing waits', pn.includes('Build file list') && pn.includes('Hashing can start once the file list is built.'));
    ok('none: layout waits', ui._layoutHtml(sn, m.image('img_1')).includes('Shown once the file list is built'));
    fsStatus = 'stopped';
    ok('stopped: partial browse noted', ui._parseHtml('img_1', await ui._sum('img_1', true)).includes('2 partition(s) were read and can be browsed.'));
    fsStatus = 'ready';
    m._fsSum.clear();
    await ui._sum('img_1', true);

    // Evidence-tab candidates
    ls.set('viperCaseEvidence', JSON.stringify({ 'C-1': [
        { id: 'ev1', tag: 'E-001', type: 'datapilot', datapilot: { folderPath: 'E:\\ev\\DP-1' } },
        { id: 'ev2', sourcePath: 'F:\\gone\\OLD.E01' },
        { id: 'ev3', released: true, sourcePath: 'G:\\rel\\R.E01' },
        { id: 'ev4', metadata: { kind: 'warrant-computer-parser' }, sourcePath: 'H:\\rep\\X.E01' },
        { id: 'ev5', files: [{ path: 'D:\\img\\DISK.E01' }, { path: 'D:\\img\\notes.txt' }] },
    ], 'OTHER': [{ id: 'z', sourcePath: 'Z:\\z.E01' }] }));
    const cands = await m.evidenceCandidates();
    const fc = calls.filter(c => c[0] === 'find').pop();
    ok('cands: paths asked', fc && fc[1].paths.includes('E:\\ev\\DP-1') && fc[1].paths.includes('F:\\gone\\OLD.E01') && fc[1].paths.includes('D:\\img\\DISK.E01'), fc && fc[1]);
    ok('cands: released, flag reports, other cases, non-E01 files skipped', fc && !fc[1].paths.some(p => /R\.E01|X\.E01|z\.E01|notes\.txt/.test(p)));
    ok('cands: already-added image left out', cands.length === 2 && !cands.some(c => /DISK\.E01/.test(c.path)), cands);
    const cd = cands.find(c => c.name === 'DRIVE.E01');
    ok('cands: DataPilot folder → evidence + tag', cd && cd.exists && cd.evidenceId === 'ev1' && cd.tag === 'E-001');
    ok('cands: missing file marked', cands.some(c => c.name === 'OLD.E01' && !c.exists && c.evidenceId === 'ev2'));
    const cslot = new El();
    await ui._fillCands(cslot, 'act');
    ok('cands html: add buttons', cslot.innerHTML.includes('Found on the Evidence tab') && cslot.innerHTML.includes('data-cp-act="add-from" data-v="E:\\ev\\DP-1\\FileSystem\\1\\DRIVE.E01"'));
    ok('cands html: missing disabled + caveat', cslot.innerHTML.includes('Not found at this path now') && /data-v="F:\\gone\\OLD\.E01" disabled/.test(cslot.innerHTML) && cslot.innerHTML.includes('Only file names were looked at; no image was opened.'));
    const cslot2 = new El();
    await ui._fillCands(cslot2, 'm');
    ok('cands html: dialog mode', cslot2.innerHTML.includes('data-cp-m="use"'));
    ls.delete('viperCaseEvidence');

    // pure helpers
    const hd = FSH.hexDump(Uint8Array.from([0x41, 0x42, 0, 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]), 4096);
    ok('hexDump: offset, gap after 8, ascii', hd.split('\n')[0].startsWith('00001000  41 42 00 ff 01 02 03 04  05 06') && hd.split('\n')[0].endsWith('AB..............') && hd.split('\n')[1].startsWith('00001010  0d'), hd);
    ok('decodeText: utf-8 BOM', FSH.decodeText(Uint8Array.from([0xef, 0xbb, 0xbf, 0x68, 0x69])).text === 'hi' && FSH.decodeText(Uint8Array.from([0x68, 0x69])).enc === 'UTF-8');
    ok('decodeText: UTF-16BE BOM', FSH.decodeText(Uint8Array.from([0xfe, 0xff, 0, 0x68, 0, 0x69])).text === 'hi');
    ok('decodeText: control chars shown as ·', FSH.decodeText(Uint8Array.from([0x61, 1, 0x62])).text === 'a·b');
    const eo = FSH.ZIP.findEocd(new Uint8Array(ZIPBYTES));
    ok('zip: eocd', eo && eo.entries === 1 && eo.cdOffset === 30 && eo.cdSize === 63 && !eo.zip64, eo);
    const pc = FSH.ZIP.parseCentral(new Uint8Array(ZIPBYTES.subarray(30, 93)));
    ok('zip: central entry', pc.entries.length === 1 && pc.entries[0].name === 'word/document.xml' && pc.entries[0].size === 25 && pc.entries[0].csize === 10 && pc.entries[0].method === 8 && !pc.cut, pc);
    ok('zip: not a zip', FSH.ZIP.findEocd(new Uint8Array(100)) === null);
    ok('zip: cut listing flagged when bytes run out', FSH.ZIP.parseCentral(new Uint8Array(ZIPBYTES.subarray(30, 80))).cut === true);
    ok('zip: dos time as stored', FSH.ZIP.dosTime(0, 0) === '' && FSH.ZIP.dosTime(((2020 - 1980) << 9) | (12 << 5) | 31, (23 << 11) | (59 << 5) | 29) === '2020-12-31 23:59:58');
    ok('toU8: shapes', FSH.toU8({ data: [1, 2] }).length === 2 && FSH.toU8([1]).length === 1 && FSH.toU8(null).length === 0 && FSH.toU8(new ArrayBuffer(3)).length === 3);

    // ─── derive / media / hash-set library / match decisions (module) ───
    console.log('module: hash matches + media');
    const evs = [];
    m.onChange((why, d) => evs.push([why, d]));
    m._fsSum.set('img_1', { ok: true });
    let rd = await m.deriveStart('img_1');
    ok('derive: started with ids', rd.ok && calls.some(c => c[0] === 'derive-start' && c[1].caseNumber === 'C-1' && c[1].imageId === 'img_1'));
    ok('derive: job tracked, cache dropped, start event', m.fsJobs('img_1').derive && m.fsJobs('img_1').derive.jobId === 'dj_1' && !m.fsCached('img_1') && evs.some(e => e[0] === 'fs-progress' && e[1].kind === 'derive'), [m.fsJobs('img_1'), !!m.fsCached('img_1'), evs.map(e => e[0])]);
    ok('derive: one live listener', (evSubs['e01-derive-progress'] || []).length === 1 && (evSubs['e01-derive-done'] || []).length === 1);
    evSubs['e01-derive-progress'][0]({ caseNumber: 'C-1', imageId: 'img_1', jobId: 'dj_1', phase: 'compare', done: 5, total: 10 });
    ok('derive progress: kept', m.fsJobs('img_1').derive.p && m.fsJobs('img_1').derive.p.done === 5);
    evSubs['e01-derive-progress'][0]({ caseNumber: 'OTHER', imageId: 'img_1', jobId: 'dj_1', phase: 'compare', done: 9, total: 10 });
    ok('derive progress: other case ignored', m.fsJobs('img_1').derive.p.done === 5);
    m._fsSum.set('img_1', { ok: true });
    evs.length = 0;
    fakeJobs = [];
    evSubs['e01-derive-done'][0]({ caseNumber: 'C-1', imageId: 'img_1', jobId: 'dj_1', result: 'done' });
    ok('derive done: job gone, cache dropped, fs-done', !m.fsJobs('img_1').derive && !m.fsCached('img_1') && evs.some(e => e[0] === 'fs-done' && e[1].kind === 'derive'));
    await settle();
    deriveResult = { ok: false, code: 'BUSY', jobId: 'hj_9', error: 'busy' };
    fakeJobs = [{ imageId: 'img_1', kind: 'hash', jobId: 'hj_9' }];
    m._fsJobs.set('img_1', { hash: { jobId: 'hj_9', p: null } });
    evs.length = 0;
    rd = await m.deriveStart('img_1');
    ok('derive BUSY behind hash: no derive job, no error event', !m.fsJobs('img_1').derive && !evs.some(e => e[0] === 'error'), [m.fsJobs('img_1'), evs.map(e => e[0])]);
    fakeJobs = [];
    deriveResult = { ok: false, code: 'NO_INDEX', error: 'Build the file list first.' };
    m._fsJobs.set('img_1', {});
    rd = await m.deriveStart('img_1');
    ok('derive other failure: error event', evs.some(e => e[0] === 'error' && e[1].code === 'NO_INDEX'));
    deriveResult = { ok: true, jobId: 'dj_1' };
    m._fsJobs.set('img_1', {});

    await m.mediaList('img_1', { filter: 'hits', type: 'picture', offset: 0, limit: 60 });
    const ml = calls.filter(c => c[0] === 'media-list').pop();
    ok('mediaList: passes filter + ids', ml && ml[1].filter === 'hits' && ml[1].type === 'picture' && ml[1].imageId === 'img_1' && ml[1].limit === 60);
    await m.mediaInfo('img_1', 10);
    ok('mediaInfo: entryId', calls.some(c => c[0] === 'media-info' && c[1].entryId === 10));
    await m.mediaReveal('img_1', 'all', Array.from({ length: 250 }, (_, i) => i + 1), 250, 'pictures');
    const mr = calls.filter(c => c[0] === 'media-reveal').pop();
    ok('mediaReveal: ids capped at 200, count kept, view', mr && mr[1].entryIds.length === 200 && mr[1].count === 250 && mr[1].mode === 'all' && mr[1].view === 'pictures');
    await m.mediaReveal('img_1', 'one', ['10', 'x']);
    const mr1 = calls.filter(c => c[0] === 'media-reveal').pop();
    ok('mediaReveal: junk ids dropped, count defaults', mr1[1].entryIds.length === 1 && mr1[1].entryIds[0] === 10 && mr1[1].count === 1 && mr1[1].view === null);

    // hash-set library
    ok('hs: no job yet', m.hsJob() === null);
    const pk = await m.hsPick('vics');
    ok('hsPick: kind passed', pk.ok && calls.some(c => c[0] === 'hs-pick' && c[1].kind === 'vics'));
    evs.length = 0;
    const hi = await m.hsImport({ kind: 'vics', path: 'D:\\sets\\synthetic.json', name: 'Synthetic', category: 'cat', expectHash: 'a'.repeat(64), extra: 'dropped' });
    const hic = calls.filter(c => c[0] === 'hs-import').pop();
    ok('hsImport: only known fields sent', hi.ok && hic[1].kind === 'vics' && hic[1].name === 'Synthetic' && hic[1].expectHash === 'a'.repeat(64) && !('extra' in hic[1]) && !('caseNumber' in hic[1]));
    ok('hsImport: job + hs start event', m.hsJob() && m.hsJob().jobId === 'hs_1' && m.hsJob().sourceName === 'synthetic.json' && evs.some(e => e[0] === 'hs' && !e[1].done));
    ok('hs: one live listener each', (evSubs['e01-hs-progress'] || []).length === 1 && (evSubs['e01-hs-done'] || []).length === 1);
    evSubs['e01-hs-progress'][0]({ jobId: 'hs_1', setKind: 'vics', phase: 'read', done: 3, total: 9 });
    ok('hs progress: not case-filtered, merged', m.hsJob().p && m.hsJob().p.done === 3 && m.hsJob().sourceName === 'synthetic.json');
    await m.hsCancel();
    ok('hsCancel: cancels the hs job', calls.some(c => c[0] === 'job-cancel' && c[1].jobId === 'hs_1'));
    m._fsSum.set('img_1', { ok: true });
    evs.length = 0;
    evSubs['e01-hs-done'][0]({ jobId: 'hs_1', result: 'imported', setId: 'set_1' });
    ok('hs done imported: job cleared, summaries dropped, event', m.hsJob() === null && !m.fsCached('img_1') && evs.some(e => e[0] === 'hs' && e[1].done));
    m._fsSum.set('img_1', { ok: true });
    evSubs['e01-hs-done'][0]({ jobId: 'hs_2', result: 'cancelled' });
    ok('hs done cancelled: summaries kept', !!m.fsCached('img_1'));
    hsListJob = { jobId: 'hs_7', setKind: 'nsrl', sourceName: 'RDS.db', progress: { done: 1, total: 4 } };
    await m.hsList();
    ok('hsList: picks up a running import', m.hsJob() && m.hsJob().jobId === 'hs_7' && m.hsJob().p.total === 4);
    hsListJob = null;
    await m.hsList();
    ok('hsList: no job → cleared', m.hsJob() === null);
    evs.length = 0;
    const sumSentinel = { ok: true, sentinel: true };
    m._fsSum.set('img_1', sumSentinel);
    await m.hsRemove({ nsrl: true });
    // (the UI may re-read the summary right away; the old cached one must be gone)
    ok('hsRemove nsrl: arg + cache dropped + event', calls.some(c => c[0] === 'hs-remove' && c[1].nsrl === true && !('setId' in c[1])) && m.fsCached('img_1') !== sumSentinel && evs.some(e => e[0] === 'hs' && e[1].done));
    await m.hsRemove({ setId: 'set_1' });
    ok('hsRemove set: setId only', calls.some(c => c[0] === 'hs-remove' && c[1].setId === 'set_1' && !c[1].nsrl));

    // match decisions
    const HITS = [{ setId: 'set_1', setName: 'Synthetic set', setVersion: '2.0', importedAt: '2026-03-01T00:00:00Z', algos: ['md5'], categories: ['0'], mediaIds: ['m1'] },
        { setId: 'set_2', setName: 'List', setVersion: null, importedAt: '2026-03-01T00:00:00Z', algos: ['sha1'], categories: [null] }];
    const eHit = { id: 10, vol: 1, key: 'mft:42:3', path: '\\report<1>.docx', md5: 'F'.repeat(32), sha1: '9'.repeat(40) };
    ok('matchKey: vol|key|sha1 lower', ComputerParserModule.matchKey(eHit) === '1|mft:42:3|' + '9'.repeat(40));
    ok('matchKey: md5 when no sha1', ComputerParserModule.matchKey({ vol: 2, key: 'k', md5: 'AB' }) === '2|k|ab');
    ok('matchKey: null without hash / key / vol', ComputerParserModule.matchKey({ vol: 1, key: 'k' }) === null && ComputerParserModule.matchKey({ vol: 1, md5: 'a' }) === null && ComputerParserModule.matchKey({ key: 'k', md5: 'a' }) === null && ComputerParserModule.matchKey(null) === null);
    const nhD = await m.setDecision('img_1', { id: 5, vol: 1, key: 'x' }, 'confirmed', HITS);
    ok('setDecision: no hash → NO_HASH, nothing sent', nhD.code === 'NO_HASH' && !calls.some(c => c[0] === 'match-decision'));
    evs.length = 0;
    const flagsBefore = m.flagCount('img_1');
    const sd = await m.setDecision('img_1', eHit, 'confirmed', HITS);
    const mdc = calls.filter(c => c[0] === 'match-decision').pop();
    ok('setDecision: logged via main with sets + hashes', sd.ok && sd.by === 'tester' && mdc[1].decision === 'confirmed' && mdc[1].entryId === 10 && mdc[1].vol === 1 && mdc[1].setIds.join() === 'set_1,set_2' && mdc[1].sha1 === '9'.repeat(40));
    const stored = JSON.parse(ls.get('viperComputerParserMatchDecisions'));
    const sk = '1|mft:42:3|' + '9'.repeat(40);
    ok('setDecision: stored per case/image under stable key', stored['C-1'] && stored['C-1'].img_1 && stored['C-1'].img_1[sk] && stored['C-1'].img_1[sk].by === 'tester' && stored['C-1'].img_1[sk].at === '2026-03-03T00:00:00Z');
    ok('setDecision: sets copied without media ids', stored['C-1'].img_1[sk].sets.length === 2 && !('mediaIds' in stored['C-1'].img_1[sk].sets[0]) && stored['C-1'].img_1[sk].sets[1].categories[0] === null);
    ok('setDecision: decisions event', evs.some(e => e[0] === 'decisions' && e[1].imageId === 'img_1'));
    ok('setDecision: separate from flags (flag count unchanged)', m.flagCount('img_1') === flagsBefore, [m.flagCount('img_1'), flagsBefore]);
    const rebuilt = Object.assign({}, eHit, { id: 999 });
    ok('decision survives a rebuild (new id, same key + hash)', m.decisionOf('img_1', rebuilt) && m.decisionOf('img_1', rebuilt).decision === 'confirmed');
    ok('decision tied to content: other hash → none', m.decisionOf('img_1', Object.assign({}, eHit, { sha1: '8'.repeat(40) })) === null);
    await m.setDecision('img_1', { id: 11, vol: 2, key: 'fat:3:64', path: '\\B.JPG', md5: 'b'.repeat(32) }, 'not_confirmed', HITS.slice(0, 1));
    const dc = m.decisionCounts('img_1');
    ok('decisionCounts', dc.confirmed === 1 && dc.notConfirmed === 1, dc);
    ok('decisionItems: keys included', m.decisionItems('img_1').length === 2 && m.decisionItems('img_1').some(d => d.key === sk));
    const dt = ComputerParserModule.decisionText(m.decisionOf('img_1', eHit));
    ok('decisionText: who/when/sets/categories as stored', dt === 'Confirmed match by tester at 2026-03-03T00:00:00Z — hash match result in Synthetic set v2.0 (MD5; category "0"); List (SHA1; no category value)', dt);
    ok('decisionText: not confirmed / empty', ComputerParserModule.decisionText({ decision: 'not_confirmed', by: 'a', at: 't' }) === 'Not confirmed by a at t' && ComputerParserModule.decisionText(null) === '');
    ok('decisionText: no verdict words', !/suspicious|malicious|guilty|CSAM found|flagged by VIPER/i.test(dt));
    decisionResult = { ok: false, code: 'AUDIT_FAILED', error: 'Could not log.' };
    evs.length = 0;
    const fd = await m.setDecision('img_1', eHit, 'not_confirmed', HITS);
    ok('setDecision: main failure → nothing changed, error event', !fd.ok && m.decisionOf('img_1', eHit).decision === 'confirmed' && evs.some(e => e[0] === 'error' && e[1].code === 'AUDIT_FAILED'));
    decisionResult = { ok: true, by: 'tester', at: '2026-03-03T00:00:00Z' };
    await m.setDecision('img_1', eHit, 'cleared', HITS);
    ok('setDecision cleared: removed', m.decisionOf('img_1', eHit) === null && m.decisionCounts('img_1').confirmed === 0);
    ok('other case does not see decisions', new ComputerParserModule('9', 'C-9', 'Case').decisionItems('img_1').length === 0);
    ok('snap keeps key', ComputerParserModule.snap(eHit).key === 'mft:42:3');
    ls.delete('viperComputerParserMatchDecisions');

    // ─── pictures & video, hash matches, locations, library (UI) ────────
    console.log('media UI');
    const api = globalThis.electronAPI;
    const HIT = { setId: 'set_1', setName: 'Synthetic <set>', setKind: 'vics', setVersion: '2.0', importedAt: '2026-03-01T00:00:00Z', algos: ['md5', 'sha1'], categories: ['1', null] };
    const R1 = { id: 201, vol: 2, parent: 100, key: 'fat:5:32', name: 'IMG_0001.JPG', path: '\\IMG_0001.JPG', isDir: false, allocated: true, readable: 'all', size: 1000, sig: 'JPEG image',
        md5: '1'.repeat(32), sha1: '2'.repeat(40), modified: U(2025, 1, 2, 3, 4, 5), mediaType: 'picture', hits: 1, hitList: [HIT], nsrl: false,
        exif: { state: 'ok', make: 'SynthCam', model: 'X1', takenRaw: '2025:01:02 03:04:05', gpsLat: 39.5, gpsLon: -105.25, gpsRaw: [['GPSLatitude', [39, 30, 0]], ['GPSLatitudeRef', 'N'], ['GPSLongitude', [105, 15, 0]], ['GPSLongitudeRef', 'W']] } };
    const R2 = { id: 202, vol: 2, parent: 100, key: 'fat:6:32', name: 'clip<1>.mp4', path: '\\clip<1>.mp4', isDir: false, allocated: false, readable: 'partial', size: 5000, sig: 'MP4 video', mediaType: 'video', hits: 0, nsrl: false, exif: null };
    const R3 = { id: 203, vol: 2, parent: 100, key: 'fat:7:32', name: 'IMG_0002.HEIC', path: '\\IMG_0002.HEIC', isDir: false, allocated: true, readable: 'all', size: 2000, sig: 'HEIC/HEIF image', mediaType: 'picture', hits: 0, nsrl: false, exif: null, md5: '3'.repeat(32) };
    const R4 = { id: 204, vol: 2, parent: 100, key: 'fat:8:32', name: 'setup.png', path: '\\setup.png', isDir: false, allocated: true, readable: 'all', size: 300, sig: 'PNG image', mediaType: 'picture', hits: 0, nsrl: true, exif: null, md5: '4'.repeat(32) };
    const EXIF_FULL = { state: 'ok', gps: { lat: 39.5, lon: -105.25 }, groups: [
        { id: 'ifd0', label: 'IFD0', tags: [['Make', 'SynthCam'], ['Model', 'X1']] },
        { id: 'exif', label: 'EXIF', tags: [['DateTimeOriginal', '2025:01:02 03:04:05'], ['OffsetTimeOriginal', '-07:00']] },
        { id: 'gps', label: 'GPS', tags: [['GPSLatitude', [39, 30, 0]], ['GPSLatitudeRef', 'N'], ['GPSLongitude', [105, 15, 0]], ['GPSLongitudeRef', 'W']] }] };
    const MEDIA = { state: 'done', comparedAt: '2026-03-02T00:00:00Z', pictures: 2, videos: 1, hits: 1, nsrl: 4, gps: 1, deleted: 1, caches: 0,
        sets: [{ id: 'set_1', name: 'Synthetic <set>', version: '2.0', kind: 'vics', count: 3 }], current: true };
    let rebuiltIds = false;
    api.e01MediaList = async (a) => {
        calls.push(['media-list', a]);
        let rows = [R1, R2, R3, R4].map(r => (rebuiltIds && r.id === 201 ? Object.assign({}, r, { id: 301 }) : r));
        if (a.filter === 'hits') rows = rows.filter(r => r.hits);
        if (a.filter === 'gps') rows = rows.filter(r => r.exif && r.exif.gpsRaw);
        if (a.filter === 'caches') rows = rows.filter(r => /^thumbs\.db$/i.test(r.name));
        if (a.type) rows = rows.filter(r => r.mediaType === a.type);
        if (a.hideNsrl !== false) rows = rows.filter(r => !r.nsrl);
        return { ok: true, result: { total: rows.length, hiddenNsrl: a.hideNsrl !== false ? 4 : 0, ready: true, rows } };
    };
    api.e01MediaInfo = async (a) => {
        calls.push(['media-info', a]);
        const r = [R1, R2, R3, R4].find(x => x.id === a.entryId);
        if (!r) return { ok: false, code: 'NO_ENTRY', error: 'This entry is not in the index.' };
        const { hits, hitList, exif, mediaType, ...entry } = r;
        return { ok: true, result: { entry, hits: hitList || [], nsrl: !!r.nsrl, mediaType, exif: r.id === 201 ? EXIF_FULL : (mediaType === 'picture' ? { state: 'none' } : null),
            alsoAt: r.id === 201 ? { algo: 'sha1', count: 1, rows: [{ id: 205, vol: 2, path: '\\copy<2>.jpg', deleted: true }] } : null } };
    };
    const revealOk = api.e01MediaReveal;
    const reveals = () => calls.filter(c => c[0] === 'media-reveal');
    const lastOf = (k) => calls.filter(c => c[0] === k).pop();
    ui._mDraw = async () => 'data:image/jpeg;base64,QUFB';
    FS_SUMMARY.media = MEDIA;
    ls.delete('viperComputerParserMatchDecisions');
    sess.delete('viperComputerParserRevealAll');
    ls.delete('viperComputerParserBlur');
    m._fsSum.clear(); m._fsJobs.set('img_1', {}); fakeJobs = [];
    ui.st.view = 'overview';
    await ui._sum('img_1', true);
    ui._paintNav();
    await ui._paintMain(); await settle();
    ok('nav: media + places groups with counts', navF().includes('Media — What was shared?') && /Pictures &amp; video[\s\S]*?>3</.test(navF()) && /Hash matches[\s\S]*?>1</.test(navF()) && navF().includes('Places — Where was it?') && /Locations[\s\S]*?>1</.test(navF()), navF().slice(-900));
    const tilesM = (mainF.querySelector('[data-cp-fsov="img_1"]') || {}).innerHTML || '';
    ok('tiles: media row', tilesM.includes('cp-mtiles') && tilesM.includes('2 pictures · 1 videos · by file signature') && tilesM.includes('#️⃣ Hash match results') && tilesM.includes('for your review'), tilesM.slice(-600));
    const parseM = (mainF.querySelector('[data-cp-parse="img_1"]') || {}).innerHTML || '';
    ok('parse: compared row + library', parseM.includes('Compared 2026-03-02 00:00:00 UTC with 1 hash set(s) · 1 hash match result(s) · 2 pictures · 1 videos') && parseM.includes('data-cp-act="m-compare"') && parseM.includes('data-cp-act="m-lib"'), parseM.slice(-600));
    ok('brought forward: hash matches not flagged + NSRL hidden', bf().includes('1 file(s) have a hash that is in a hash set you imported') && bf().includes('VIPER does not flag them') && bf().includes('4 file(s) are in the NSRL you imported') && bf().includes('Previews stay hidden until you reveal them'));

    // media view
    const revBefore = reveals().length;
    await click('view', { 'data-view': 'media' });
    const gridEl = () => mainF.querySelector('[data-cp-mgrid]');
    const gridH = () => (gridEl() || {}).innerHTML || '';
    const toolsH = () => (mainF.querySelector('[data-cp-mtools]') || {}).innerHTML || '';
    const headT = () => (mainF.querySelector('[data-cp-mhead]') || {}).textContent || '';
    const dockEl = () => host.querySelector('[data-cp-dock]');
    const dockH = () => (dockEl() || {}).innerHTML || '';
    const ml0 = lastOf('media-list');
    ok('media: listed all, NSRL hidden, page 60', ml0 && ml0[1].filter === 'all' && ml0[1].hideNsrl === true && ml0[1].limit === 60 && ml0[1].offset === 0, ml0 && ml0[1]);
    ok('media: head + explain + sets as stored (escaped)', mainF.innerHTML.includes('🖼 Pictures &amp; video') && mainF.innerHTML.includes('brought forward for your review, not flagged') && mainF.innerHTML.includes('<b>Synthetic &lt;set&gt;</b> v2.0') && mainF.innerHTML.includes('(VICS, 3 hashes)'));
    ok('media: count line says NSRL hidden + previews hidden', headT() === '3 files · 4 NSRL-known files hidden · previews hidden until you reveal', headT());
    ok('media: tools', toolsH().includes('Show NSRL-known files (4 hidden)') && /data-cp-mblur checked/.test(toolsH()) && toolsH().includes('Reveal all (this session)'));
    ok('grid: pictures blurred with veil + reveal button', gridH().includes('cp-mt-img is-blur" data-cp-mtimg="201"') && gridH().includes('cp-mt-veil') && gridH().includes('data-cp-act="m-reveal" data-id="201"'));
    ok('grid: video has no preview, name escaped', gridH().includes('No preview is drawn in this version') && gridH().includes('clip&lt;1&gt;.mp4') && !gridH().includes('data-cp-act="m-reveal" data-id="202"'));
    ok('grid: HEIC says preview not available, no reveal', gridH().includes('Preview not available (HEIC)') && !gridH().includes('data-cp-act="m-reveal" data-id="203"'));
    ok('grid: hash match chip + deleted chip', gridH().includes('cp-chip-hit') && gridH().includes('>Hash match result<') && gridH().includes('cp-chip-del'));
    ok('grid: NSRL file hidden', !gridH().includes('setup.png'));
    ok('blurred previews are not logged', reveals().length === revBefore);
    const th = ui._mTh && ui._mTh.get('img_1|201');
    ok('thumbnail drawn in memory (data URI, not a file)', th && th.v && /^data:image\/jpeg;base64,/.test(th.v.url), th && th.v);
    await ui._paintMGrid(); await settle();
    ok('grid: thumbnail under the veil', gridH().includes('<img class="cp-mt-pic" src="data:image/jpeg;base64,QUFB"') && gridH().includes('cp-mt-img is-blur" data-cp-mtimg="201"'));

    // reveal one: logged first, unblurred only when logged
    api.e01MediaReveal = async (a) => { calls.push(['media-reveal', a]); return { ok: false, code: 'AUDIT_FAILED', error: 'Audit <locked>' }; };
    toasts.length = 0;
    await click('m-reveal', { 'data-id': '201' });
    ok('reveal fail: stays hidden + toast escaped', gridH().includes('data-cp-act="m-reveal" data-id="201"') && toasts.some(t => t.t === 'error' && t.m.includes('the preview stays hidden: Audit &lt;locked&gt;')), toasts);
    api.e01MediaReveal = revealOk;
    await click('m-reveal', { 'data-id': '201' });
    const rv1 = lastOf('media-reveal');
    ok('reveal one: logged (one, id, count 1, view)', rv1[1].mode === 'one' && rv1[1].entryIds.join() === '201' && rv1[1].count === 1 && rv1[1].view === 'media' && rv1[1].caseNumber === 'C-1', rv1[1]);
    ok('reveal one: unblurred, others still blurred', gridH().includes('cp-mt-img " data-cp-mtimg="201"') && !gridH().includes('data-cp-act="m-reveal" data-id="201"') && gridH().includes('cp-mt-img is-blur" data-cp-mtimg="203"'), gridH().slice(0, 700));

    // dock
    await click('m-sel', { 'data-id': '201' });
    ok('dock: media info read', lastOf('media-info')[1].entryId === 201);
    const D = dockH();
    ok('dock: hit box with category as stored', D.includes('cp-hit') && D.includes('<b>Synthetic &lt;set&gt;</b> v2.0') && D.includes('· VICS') && D.includes('Category as stored: “1”, <span class="mp-novalue">no category value stored</span>') && D.includes('Matched on: MD5 + SHA-1') && D.includes('Imported 2026-03-01 00:00:00 UTC'), D.slice(0, 1500));
    ok('dock: computed comparison line + decision buttons enabled', D.includes('This is a computed comparison, not a determination. Review the file and decide.') && /data-d="confirmed" >Confirm match/.test(D) && /data-d="not_confirmed" >Not confirmed/.test(D));
    ok('dock: EXIF as stored with offset + GPS decimal', D.includes('SynthCam X1') && D.includes('2025:01:02 03:04:05') && D.includes('with the offset it stores: -07:00') && D.includes('GPSLatitude 39 30 0') && D.includes('39.500000, -105.250000 (decimal, worked out by VIPER)'));
    ok('dock: also at + all EXIF values', D.includes('1 other path (same hash, SHA-1)') && D.includes('P2 \\copy&lt;2&gt;.jpg') && D.includes('All EXIF values read (8)'));
    ok('dock: FAT time basis + only you', D.includes('Times are as FAT stored them') && D.includes('Only you confirm a match or flag a file.') && D.includes('E01 P2 \\IMG_0001.JPG'));
    ok('dock: revealed preview (no blur), no reveal button', D.includes('cp-mprev " data-cp-mprev="201"') && !D.includes('👁 Reveal (logged)'));
    ok('dock: no verdict words', !/suspicious|malicious|CSAM found|flagged by VIPER|detected/i.test(D));

    // decisions (investigator only; logged; survive a re-parse)
    const flags0 = m.flagCount('img_1');
    const mdN = () => calls.filter(c => c[0] === 'match-decision').length;
    await click('m-decide', { 'data-d': 'confirmed' });
    const md1 = lastOf('match-decision');
    ok('decide: logged with entry + sets', md1[1].decision === 'confirmed' && md1[1].entryId === 201 && md1[1].setIds.join() === 'set_1' && md1[1].sha1 === '2'.repeat(40), md1[1]);
    ok('decide: stored + dock shows it', m.decisionOf('img_1', R1) && m.decisionOf('img_1', R1).decision === 'confirmed' && dockH().includes('Your decision: <b>Confirmed match</b> · tester') && /mp-btn is-on" data-cp-act="m-decide" data-d="confirmed"/.test(dockH()));
    ok('decide: grid chip yours', gridH().includes('cp-chip-mine') && gridH().includes('Yours: Confirmed match'));
    ok('decide: not a flag', m.flagCount('img_1') === flags0);
    const mdc0 = mdN();
    await click('m-decide', { 'data-d': 'confirmed' });
    ok('decide: same again does nothing', mdN() === mdc0);
    rebuiltIds = true;
    await click('view', { 'data-view': 'media' });
    ok('decision survives a re-parse (new entry id, same key + hash)', gridH().includes('data-id="301"') && gridH().includes('Yours: Confirmed match'), gridH().slice(0, 400));
    rebuiltIds = false;
    await click('view', { 'data-view': 'media' });
    await click('m-sel', { 'data-id': '201' });
    await click('m-decide', { 'data-d': 'not_confirmed' });
    ok('decide: not confirmed', lastOf('match-decision')[1].decision === 'not_confirmed' && dockH().includes('Your decision: <b>Not confirmed</b>'));
    await click('m-decide', { 'data-d': 'cleared' });
    ok('decide: cleared', lastOf('match-decision')[1].decision === 'cleared' && m.decisionOf('img_1', R1) === null && !dockH().includes('Your decision:'));
    await click('fs-flag', { 'data-id': '201' });
    ok('flag from the dock: yours, shown', m.isFlagged('img_1', 201) && dockH().includes('⚑ Flagged by you'));
    await click('fs-flag', { 'data-id': '201' });
    ok('unflag from the dock', !m.isFlagged('img_1', 201));
    await click('m-sel', { 'data-id': '202' });
    ok('dock video: no decision buttons, no preview note', !dockH().includes('Confirm match') && dockH().includes('No preview is drawn in this version') && dockH().includes('clip&lt;1&gt;.mp4') && dockH().includes('may still have been overwritten'));
    await click('m-unsel');
    ok('unselect: back to the image dock', ui._mS.sel === null && !dockH().includes('cp-mdock'));

    // reveal all (this session): confirm, then each picture logged
    globalThis._confirm = null;
    await click('m-revealall');
    const rva = lastOf('media-reveal');
    ok('reveal all: confirm asked', globalThis._confirm && globalThis._confirm.msg.includes('Reveal every preview for this session?') && globalThis._confirm.msg.includes('logged'));
    ok('reveal all: session flag + logged (all, only not yet logged)', sess.get('viperComputerParserRevealAll') === '1' && rva[1].mode === 'all' && rva[1].entryIds.join() === '203' && rva[1].count === 1, rva[1]);
    ok('reveal all: head + tools', headT().includes('previews shown (each one logged)') && toolsH().includes('Blur again') && !gridH().includes('is-blur'));
    await click('m-blurall');
    ok('blur again: logged blur-on, blurred, session flag off', lastOf('media-reveal')[1].mode === 'blur-on' && sess.get('viperComputerParserRevealAll') === '0' && gridH().includes('data-cp-act="m-reveal" data-id="201"') && gridH().includes('is-blur'));

    // Blur thumbnails toggle
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mblur]', checked: false } }); await settle();
    const rvb = lastOf('media-reveal');
    ok('blur off: setting kept + each picture logged (blur-off)', ls.get('viperComputerParserBlur') === '0' && rvb[1].mode === 'blur-off' && rvb[1].entryIds.join() === '201,203', rvb[1]);
    ok('blur off: shown + Blur again offered', !gridH().includes('is-blur') && toolsH().includes('Blur again') && !/data-cp-mblur checked/.test(toolsH()));
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mblur]', checked: true } }); await settle();
    ok('blur on: logged blur-on + blurred', ls.get('viperComputerParserBlur') === '1' && lastOf('media-reveal')[1].mode === 'blur-on' && gridH().includes('is-blur'));
    api.e01MediaReveal = async (a) => { calls.push(['media-reveal', a]); return { ok: false, error: 'no audit' }; };
    toasts.length = 0;
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mblur]', checked: false } }); await settle();
    ok('blur off but log fails: previews stay hidden', gridH().includes('is-blur') && gridH().includes('data-cp-act="m-reveal" data-id="201"') && toasts.some(t => t.t === 'error' && t.m.includes('previews stay hidden')), toasts);
    api.e01MediaReveal = revealOk;
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mblur]', checked: true } }); await settle();

    // NSRL toggle
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mnsrl]', checked: true } }); await settle();
    ok('show NSRL: reloaded without hiding', lastOf('media-list')[1].hideNsrl === false && gridH().includes('setup.png') && gridH().includes('cp-chip-nsrl') && !headT().includes('NSRL-known files hidden'), headT());
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-mnsrl]', checked: false } }); await settle();
    ok('hide NSRL again', lastOf('media-list')[1].hideNsrl === true && !gridH().includes('setup.png'));

    // filters
    await click('m-filter', { 'data-f': 'hits' });
    ok('filter hits → Hash matches view', ui.st.view === 'hits' && lastOf('media-list')[1].filter === 'hits' && mainF.innerHTML.includes('#️⃣ Hash matches') && headT().startsWith('1 files with a hash match result'), headT());
    await click('m-type', { 'data-t': 'video' });
    ok('type video: empty text is honest', lastOf('media-list')[1].type === 'video' && gridH().includes('No file&#39;s hash is in the hash sets compared.') && gridH().includes('4 NSRL-known file(s) are hidden.'), gridH());
    await click('m-type', { 'data-t': '' });
    await click('m-filter', { 'data-f': 'caches' });
    ok('caches filter: media view, honest empty text', ui.st.view === 'media' && gridH().includes('holds no Windows thumbnail cache by name'), gridH());

    // places
    await click('view', { 'data-view': 'places' });
    ok('places: gps filter + table as stored', lastOf('media-list')[1].filter === 'gps' && gridH().includes('cp-ltable') && gridH().includes('GPSLatitude 39 30 0') && gridH().includes('Original time (EXIF, as stored)') && gridH().includes('39.500000, -105.250000 (decimal, worked out by VIPER)') && gridH().includes('Copy coordinates'), gridH().slice(0, 500));
    ok('places: no map, offline said', mainF.innerHTML.includes('No map is drawn: VIPER does not go online.') && headT().startsWith('1 pictures with EXIF GPS values'));

    // detail rows in File system + open in Hash matches
    const dr = ui._detailRowsExt(Object.assign({}, R1, { hits: [HIT], nsrl: true }));
    const drHit = dr.find(r => r[0] === 'Hash match results');
    ok('detail rows: hit as stored + review link + NSRL', drHit && drHit[2] === 'html' && drHit[1].includes('<b>Synthetic &lt;set&gt;</b> v2.0 · MD5 + SHA-1 · category as stored: “1”') && drHit[1].includes('data-cp-act="m-open" data-id="201"') && dr.some(r => r[0] === 'NSRL'));
    await click('m-open', { 'data-id': '201' });
    ok('m-open: Hash matches view with the entry selected', ui.st.view === 'hits' && ui._mS.sel === 201 && lastOf('media-info')[1].entryId === 201 && dockH().includes('cp-hit'));

    // parse row states + compare
    const sNow = ui._sumNow('img_1');
    const withMedia = (md, st) => ({ ok: true, indexStatus: st || 'ready', summary: Object.assign({}, sNow.summary, { media: md }) });
    const drun = ui._deriveRowHtml('img_1', sNow, { derive: { p: { phase: 'compare', files: 5, filesTotal: 10 } } });
    ok('derive row: running + stop', drun.includes('Comparing with your hash sets · 5 of 10 files') && drun.includes('data-cp-act="fs-stop" data-kind="derive"') && drun.includes('nothing is marked'));
    const dold = ui._deriveRowHtml('img_1', withMedia(Object.assign({}, MEDIA, { current: false })), {});
    ok('derive row: library changed → compare again', dold.includes('The hash-set library changed after this comparison') && dold.includes('mp-btn mp-btn-accent" data-cp-act="m-compare">Compare again'));
    ok('brought forward: library changed noted', ui._broughtExt('img_1', withMedia(Object.assign({}, MEDIA, { current: false })).summary).some(x => x.includes('compare again to bring these up to date')));
    const dnot = ui._deriveRowHtml('img_1', withMedia(undefined), {});
    ok('derive row: not compared yet → Compare', dnot.includes('Not compared yet.') && dnot.includes('>Compare</button>'));
    ok('derive row: waits for the file list', ui._deriveRowHtml('img_1', withMedia(undefined, 'building'), {}).includes('Can start once the file list is built'));
    ok('tiles: not yet before comparing', ui._tilesHtml('img_1', withMedia(undefined)).includes('found after the files are hashed'));
    deriveResult = { ok: false, code: 'BUSY', jobId: 'hj_9', error: 'Another job <x> is running.' };
    fakeJobs = [{ imageId: 'img_1', kind: 'hash', jobId: 'hj_9' }];
    m._fsJobs.set('img_1', { hash: { jobId: 'hj_9', p: null } });
    toasts.length = 0;
    await click('m-compare');
    ok('compare BUSY: info toast escaped', toasts.some(t => t.t === 'info' && t.m === 'Another job &lt;x&gt; is running.'), toasts);
    deriveResult = { ok: true, jobId: 'dj_1' };
    fakeJobs = []; m._fsJobs.set('img_1', {}); m._fsSum.clear();
    await ui._sum('img_1', true);
    await click('m-compare');
    ok('compare: derive started', lastOf('derive-start')[1].imageId === 'img_1' && m.fsJobs('img_1').derive);
    ok('compare: media view shows the running row', ((mainF.querySelector('[data-cp-parse="img_1"]') || {}).innerHTML || '').includes('data-kind="derive"'));
    fakeJobs = []; m._fsJobs.set('img_1', {}); m._fsSum.clear();
    await ui._sum('img_1', true);
    toasts.length = 0;
    ui._toastDone({ kind: 'derive', imageId: 'img_1', out: { result: 'done', sets: 1, hitFiles: 1, pictures: 2, videos: 1 } }, m.image('img_1'));
    ui._toastDone({ kind: 'derive', imageId: 'img_1', out: { result: 'done', sets: 0, pictures: 0, videos: 0 } }, m.image('img_1'));
    ok('derive done toasts', toasts[0] && toasts[0].m === 'Compared with 1 hash set(s): 1 file(s) with a hash match result, for your review. Found 2 picture(s) and 1 video(s) by file signature.' && toasts[1].m.startsWith('No hash set is in the library yet.'), toasts);

    // File system: NSRL checkbox + chips
    const fsListOrig = api.e01FsList;
    api.e01FsList = async (a) => { const r = await fsListOrig(a); r.result.hiddenNsrl = a.hideNsrl !== false ? 2 : 0; r.result.rows = r.result.rows.map(e => (e.id === 10 || e.id === 101 ? Object.assign({}, e, { hits: 1, nsrl: true }) : e)); return r; };
    await click('view', { 'data-view': 'fs' });
    ok('fs: NSRL hidden by default, count + checkbox', lastOf('fs-list')[1].hideNsrl === true && /data-cp-fsnsrl checked/.test(listH()) && listH().includes('2 hidden here') && listH().includes('2 known software file(s) (NSRL) hidden.'), listH().slice(0, 600));
    ok('fs: hash match + NSRL chips', listH().includes('cp-chip-hit') && listH().includes('cp-chip-nsrl'));
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-fsnsrl]', checked: false } }); await settle();
    ok('fs: show NSRL reloads', lastOf('fs-list')[1].hideNsrl === false && !listH().includes('hidden here') && /data-cp-fsnsrl >|data-cp-fsnsrl  >/.test(listH()));
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-fsnsrl]', checked: true } }); await settle();
    api.e01FsList = fsListOrig;

    // hash-set library
    const hsListOrig = api.e01HsList;
    let libSets = [{ id: 'set_1', name: 'Synthetic <set>', version: '2.0', kind: 'vics', count: 3, sourceName: 'synthetic.json', importedAt: '2026-03-01T00:00:00Z', importedBy: 'tester', info: { alternativeHashes: 2 } },
        { id: 'set_2', name: 'List', kind: 'list', count: 2, category: 'cat <0>', importedAt: '2026-03-01T00:00:00Z' }];
    api.e01HsList = async () => { calls.push(['hs-list']); return { ok: true, sets: libSets, nsrl: { present: true, md5Count: 5, sha1Count: 5, sources: [{ name: 'RDS synthetic', version: '2026.03', importedAt: '2026-03-01T00:00:00Z' }] }, stamp: 's2', job: null }; };
    await click('m-lib');
    const lib = ui._modal;
    const libH = () => (ui._modal ? ui._modal.innerHTML : '');
    const hclick = async (w, attrs) => { await lib._ls.click[0]({ target: { closest: () => ({ getAttribute: (k) => (k === 'data-cp-h' ? w : (attrs && k in attrs ? attrs[k] : null)), disabled: false }) } }); await settle(); };
    ok('library: opened as a modal', lib && bodyKids.includes(lib) && lib.attrs['data-cp-modal'] === '');
    ok('library: where kept + PhotoDNA never compared + nothing sent', libH().includes('not in the case, and used for every case') && libH().includes('PhotoDNA are stored but never compared') && libH().includes('Nothing is sent anywhere.'));
    ok('library: sets escaped + categories as stored', libH().includes('<b>Synthetic &lt;set&gt;</b> v2.0') && libH().includes('2 alternative hash value(s) (e.g. PhotoDNA) stored, never compared') && libH().includes('per hash, as in the file') && libH().includes('“cat &lt;0&gt;”'));
    ok('library: NSRL counts + source', libH().includes('5 MD5 · 5 SHA-1 values from RDS synthetic 2026.03'));
    ok('library: import buttons, no export', libH().includes('data-cp-h="pick" data-k="vics"') && libH().includes('data-cp-h="pick" data-k="list"') && libH().includes('data-cp-h="pick" data-k="nsrl"') && libH().includes('There is no export back out of the library.'));
    await hclick('pick', { 'data-k': 'vics' });
    ok('pick vics: form with name, no category input', lastOf('hs-pick')[1].kind === 'vics' && libH().includes('Import VICS') && libH().includes('data-cp-hsname maxlength="120" value="synthetic.json"') && !libH().includes('data-cp-hscat') && libH().includes('kept exactly as stored for each hash'));
    lib.querySelector('[data-cp-hsexp]').value = 'xyz';
    toasts.length = 0;
    const hiN = calls.filter(c => c[0] === 'hs-import').length;
    await hclick('import');
    ok('import: bad expected SHA-256 refused', calls.filter(c => c[0] === 'hs-import').length === hiN && toasts.some(t => t.m.includes('64 hexadecimal characters')));
    lib.querySelector('[data-cp-hsexp]').value = 'A'.repeat(64);
    lib.querySelector('[data-cp-hsname]').value = '  My set  ';
    await hclick('import');
    const hic2 = lastOf('hs-import');
    ok('import: sent trimmed name + expected hash, no category', hic2[1].kind === 'vics' && hic2[1].name === 'My set' && hic2[1].expectHash === 'A'.repeat(64) && hic2[1].category === undefined && hic2[1].path === 'D:\\sets\\synthetic.json', hic2[1]);
    ok('import: job shown, import buttons hidden, remove disabled', libH().includes('Importing synthetic.json') && libH().includes('data-cp-h="cancel-job"') && !libH().includes('data-cp-h="pick"') && /data-cp-h="rm-set" data-id="set_1" disabled/.test(libH()));
    evSubs['e01-hs-progress'][0]({ jobId: 'hs_1', setKind: 'vics', phase: 'read', bytes: 50, bytesTotal: 100, records: 7 });
    await settle();
    ok('import progress: slot updated', ((lib.querySelector('[data-cp-hsjob]') || {}).innerHTML || '').includes('Reading · 50 B of 100 B · 7 hashes'), (lib.querySelector('[data-cp-hsjob]') || {}).innerHTML);
    toasts.length = 0;
    const hlN = calls.filter(c => c[0] === 'hs-list').length;
    evSubs['e01-hs-done'][0]({ jobId: 'hs_1', kind: 'hs-import', setKind: 'vics', caseNumber: null, imageId: null, result: 'imported', record: { name: 'My <set>', count: 3 } });
    await settle();
    ok('import done: toast escaped + library reread', toasts.some(t => t.t === 'success' && t.m === 'Hash set “My &lt;set&gt;” imported: 3 hashes. Compare again on each image to use it.') && calls.filter(c => c[0] === 'hs-list').length > hlN, toasts);
    ok('import done: buttons back', libH().includes('data-cp-h="pick" data-k="vics"') && !libH().includes('cancel-job'));
    await hclick('pick', { 'data-k': 'list' });
    ok('pick list: category input', libH().includes('Import hash list') && libH().includes('data-cp-hscat'));
    lib.querySelector('[data-cp-hscat]').value = ' 0 ';
    await hclick('import');
    ok('import list: category as typed (trimmed)', lastOf('hs-import')[1].kind === 'list' && lastOf('hs-import')[1].category === '0' && !lastOf('hs-import')[1].expectHash);
    toasts.length = 0;
    evSubs['e01-hs-done'][0]({ jobId: 'hs_1', kind: 'hs-import', setKind: 'list', result: 'cancelled' });
    await settle();
    ok('import stopped: info toast', toasts.some(t => t.t === 'info' && t.m === 'The import was stopped.'));
    evSubs['e01-hs-done'][0]({ jobId: 'hs_3', kind: 'hs-import', setKind: 'nsrl', result: 'imported', record: { addedMd5: 5, addedSha1: 4 } });
    await settle();
    ok('NSRL imported toast: file can be moved', toasts.some(t => t.m.includes('NSRL imported: 5 MD5 and 4 SHA-1 values') && t.m.includes('The RDS file can be moved now.')));
    evSubs['e01-hs-done'][0]({ jobId: 'hs_4', kind: 'hs-import', setKind: 'vics', result: 'error', error: 'Not a <VICS> file' });
    await settle();
    ok('import failed: error toast escaped', toasts.some(t => t.t === 'error' && t.m === 'The import did not finish: Not a &lt;VICS&gt; file'));
    await hclick('pick', { 'data-k': 'nsrl' });
    ok('pick NSRL: compact lookup note, no name', libH().includes('its own compact lookup') && libH().includes('can be moved after the import') && !libH().includes('data-cp-hsname'));
    await hclick('back');
    ok('back: form closed', !libH().includes('cp-hsform'));
    globalThis._confirm = null;
    toasts.length = 0;
    await hclick('rm-set', { 'data-id': 'set_1' });
    ok('remove set: confirm escaped + danger', globalThis._confirm && globalThis._confirm.msg.includes('the hash set “Synthetic &lt;set&gt;”') && globalThis._confirm.o.danger === true && globalThis._confirm.msg.includes('Your decisions are kept.'));
    ok('remove set: called + toast', lastOf('hs-remove')[1].setId === 'set_1' && toasts.some(t => t.m === 'Hash set “Synthetic &lt;set&gt;” removed from the library.'));
    await hclick('rm-nsrl');
    ok('remove NSRL', lastOf('hs-remove')[1].nsrl === true && toasts.some(t => t.m === 'NSRL removed from the library.'));
    await hclick('close');
    ok('library closed', !ui._modal);
    api.e01HsList = hsListOrig;

    // a rebuilt file list drops the in-memory previews and reveals
    ui._onFs('fs-done', { imageId: 'img_1', kind: 'index', out: { result: 'ready' } });
    await settle();
    ok('rebuild: thumbnails + reveals dropped from memory', ui._mTh === null && ui._mRev === null && ui._mS === null);
    FS_SUMMARY.media = undefined;
    delete FS_SUMMARY.media;
    m._fsSum.clear(); m._fsJobs.set('img_1', {}); fakeJobs = [];
    ls.delete('viperComputerParserMatchDecisions'); ls.delete('viperComputerParserBlur'); sess.delete('viperComputerParserRevealAll');

    // ─── what's on this drive ───────────────────────────────────────────
    console.log('contents');
    ui.st.imageId = 'img_1'; ui.st.view = 'overview';
    await ui._sum('img_1', true);
    ui._paintNav();
    await ui._paintMain(); await settle();
    ok('contents: nav item before File system, with file count', /data-view="contents"[\s\S]*?What(?:&#39;|')s on this drive[\s\S]*?>90</.test(navF()) && navF().indexOf('data-view="contents"') < navF().indexOf('data-view="fs"'), navF().slice(0, 700));
    const tilesC = (mainF.querySelector('[data-cp-fsov="img_1"]') || {}).innerHTML || '';
    ok('contents: overview banner button', tilesC.includes('cp-cbanner') && tilesC.includes('data-view="contents"'), tilesC.slice(0, 300));
    await click('view', { 'data-view': 'contents' });
    const cbody = () => (mainF.querySelector('[data-cp-cbody]') || {}).innerHTML || '';
    const chead = () => (mainF.querySelector('[data-cp-chead]') || {}).textContent || '';
    ok('contents: summary read for the image', calls.some(c => c[0] === 'contents-summary' && c[1].imageId === 'img_1' && c[1].caseNumber === 'C-1'));
    ok('contents: head counts', chead() === '83 in use · 7 deleted · ' + ComputerParserUI.helpers.shortBytes(5e8), chead());
    ok('contents: lead sentence (in use vs deleted, orphans, content check)', cbody().includes('This drive holds <b>83</b> files in use') && cbody().includes('<b>7</b> deleted files')
        && cbody().includes('2 of the deleted files were found in free space') && cbody().includes('<b>1</b> still start like their kind of file; <b>5</b> do not'), cbody().slice(0, 900));
    ok('contents: no reused-drive sentence when fewer deleted than in use', !cbody().includes('used again and again') && !cbody().includes('more than the'));
    const iLive = cbody().indexOf('cp-csec cp-csec-live'), iDel = cbody().indexOf('cp-csec cp-csec-del');
    ok('contents: two sections, files in use first, then deleted', iLive > 0 && iDel > iLive && cbody().includes('Files in use') && cbody().includes('Deleted files'));
    const liveH = cbody().slice(iLive, iDel), delH = cbody().slice(iDel);
    ok('contents: in-use cards count in-use files + years', /data-cat="documents" data-only="present"[\s\S]*?>10<[\s\S]*?Documents[\s\S]*?changed 2019 – 2025/.test(liveH) && /data-cat="pictures" data-only="present"[\s\S]*?>36</.test(liveH), liveH.slice(0, 900));
    ok('contents: deleted cards count deleted files + content check', /cp-ccat cp-ccat-del" data-cp-act="c-cat" data-cat="documents" data-only="deleted"[\s\S]*?>2<[\s\S]*?changed 2024[\s\S]*?1 still start like documents, <b class="cp-cdel">1 do not<\/b>/.test(delH)
        && /data-cat="pictures" data-only="deleted"[\s\S]*?>4<[\s\S]*?<b class="cp-cdel">4 do not<\/b>/.test(delH), delH.slice(0, 1200));
    ok('contents: kinds with nothing in a section are left out', !cbody().includes('data-cat="spreadsheets"') && !/data-cat="pdf" data-only="deleted"/.test(cbody()) && /data-cat="pdf" data-only="present"/.test(cbody()));
    ok('contents: list all in use / deleted', liveH.includes('data-cat="all" data-only="present">List all in use') && delH.includes('data-cat="all" data-only="deleted">List all deleted'));
    ok('contents: deleted section note', delH.includes('may still have been overwritten') && delH.includes('Each can be opened, with that warning'));
    ok('contents: set-aside line (random-looking entries)', cbody().includes('cp-cnoise') && cbody().includes('<b>3</b> deleted entries were set aside') && cbody().includes('data-only="noise"') && cbody().includes('still in the File system view'));
    ok('contents: worth a look (deleted, trash, containers, archives)', cbody().includes('data-only="deleted"') && cbody().includes('data-only="trash"') && cbody().includes('3</b> files are in a Recycle Bin') && cbody().includes('disk images or containers') && cbody().includes('compressed archives'));
    ok('contents: mismatch row after hashing', cbody().includes('data-only="mismatch"') && cbody().includes('does not look like their name says'));
    ok('contents: years bars clickable', cbody().includes('data-year="2025"') && cbody().includes('cp-cyr-fill') && cbody().includes('A year such as 1980'));
    ok('contents: folders escaped + open in File system', cbody().includes('\\Users&lt;x&gt;') && cbody().includes('data-cp-act="fs-goto" data-id="2" data-parent="2"'));
    ok('contents: clues are hedged', cbody().includes('macOS usually makes these') && cbody().includes('.Spotlight-V100') && cbody().includes('4 "._" file(s)') && cbody().includes('Clues only'));
    ok('contents: basis + time basis said', cbody().includes('Kinds come from the file name') && cbody().includes('may have been overwritten') && cbody().includes('Times are as each file system stores them'));
    ok('contents: no verdict words', !/suspicious|malicious|evidence of|illegal|CSAM|contraband|flagged by VIPER/i.test(cbody()));

    // open a kind
    await click('c-cat', { 'data-cat': 'documents' });
    const crows = () => { const b = mainF.querySelector('[data-cp-cbody]'); const r = b && b.querySelector('[data-cp-crows]'); return r ? r.innerHTML : ''; };
    const cl0 = calls.filter(c => c[0] === 'contents-list').pop();
    ok('list: asked for documents, page 100, path order', cl0 && cl0[1].cat === 'documents' && cl0[1].only === 'all' && cl0[1].limit === 100 && cl0[1].offset === 0 && cl0[1].sort === 'path' && cl0[1].desc === false, cl0 && cl0[1]);
    ok('list: tools + title', cbody().includes('data-cp-act="c-back"') && cbody().includes('📄 Documents') && cbody().includes('data-cp-cq') && cbody().includes('data-cp-csort'));
    ok('list: rows escaped, deleted + trash + signature chips', crows().includes('report&lt;1&gt;.docx') && !crows().includes('report<1>') && crows().includes('cp-chip-del') && crows().includes('Recycle Bin / Trash') && crows().includes('Content: zip'), crows().slice(0, 800));
    ok('list: row opens in File system', crows().includes('data-cp-act="fs-goto" data-id="12" data-parent="2"'));
    ok('list: content-check chips on deleted rows only', crows().includes('Doesn&#39;t start like .docx') && crows().includes('they look like zip') && crows().includes('Starts like .txt') && (crows().match(/Starts like|start like \./g) || []).length === 2, crows().slice(0, 1500));
    ok('list: View button for what the viewer can show (txt), none for .docx', crows().includes('cp-vbtn" data-cp-act="v-open" data-id="12"') && crows().includes('data-cp-act="v-open" data-id="14"') && !crows().includes('data-cp-act="v-open" data-id="10"'));
    ok('list: View button on a deleted file says so', /data-id="14" title="[^"]*Deleted: the content may belong to something else/.test(crows()));
    ok('list: no content-check seg unless deleted', !cbody().includes('data-only="del-fits"'));
    ok('list: NTFS time shown UTC', crows().includes('2026-01-02 03:04:05'));
    await click('c-only', { 'data-only': 'deleted' });
    const cl1 = calls.filter(c => c[0] === 'contents-list').pop();
    ok('list: deleted only', cl1[1].only === 'deleted' && crows().includes('report&lt;1&gt;.docx') && !crows().includes('notes.txt'));
    ok('list: deleted → content-check seg (Any / still starts / does not), Deleted stays on', cbody().includes('data-cp-act="c-only" data-only="del-fits"') && cbody().includes('data-only="del-nofit">Does not') && /class="is-on" data-cp-act="c-only" data-only="deleted">Deleted/.test(cbody()));
    await click('c-only', { 'data-only': 'del-nofit' });
    ok('list: deleted that do not start like their kind', calls.filter(c => c[0] === 'contents-list').pop()[1].only === 'del-nofit' && crows().includes('report&lt;1&gt;.docx') && !crows().includes('old.txt') && cbody().includes('does not start like its kind'));
    await click('c-only', { 'data-only': 'del-fits' });
    ok('list: deleted that still start like their kind', crows().includes('old.txt') && !crows().includes('report&lt;1&gt;') && cbody().includes('still starts like its kind'));
    await click('c-only', { 'data-only': 'deleted' });
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-csort]', value: 'size' } }); await settle();
    const cl2 = calls.filter(c => c[0] === 'contents-list').pop();
    ok('list: sort by size, biggest first', cl2[1].sort === 'size' && cl2[1].desc === true, cl2[1]);
    await ui._onChange({ target: { matches: (s) => s === '[data-cp-cq]', value: '  nomatch ' } }); await settle();
    ok('list: name search', calls.filter(c => c[0] === 'contents-list').pop()[1].q === 'nomatch' && crows().includes('No files match'));
    await click('c-back', {});
    ok('back to the summary', cbody().includes('This drive holds <b>83</b>') && !cbody().includes('data-cp-crows'));
    await click('c-cat', { 'data-cat': 'all', 'data-only': 'noise' });
    ok('set aside list: only those, chip, Show all, why', calls.filter(c => c[0] === 'contents-list').pop()[1].only === 'noise' && crows().includes('Set aside') && !crows().includes('notes.txt')
        && cbody().includes('data-only="all">Show all') && !cbody().includes('data-only="present"') && cbody().includes('set aside (look like random data)') && cbody().includes('Free space can hold bytes'));
    await click('c-back', {});
    await click('c-cat', { 'data-cat': 'all', 'data-year': '2025' });
    const cl3 = calls.filter(c => c[0] === 'contents-list').pop();
    ok('year bar: all files of 2025', cl3[1].cat === 'all' && cl3[1].year === 2025 && cbody().includes('last changed in 2025'), cl3[1]);
    await click('c-cat', { 'data-cat': 'pictures' });
    ok('pictures: link to the Pictures & video view + kind by content chip', cbody().includes('data-view="media"') && crows().includes('kind by content'));
    await click('fs-flag', { 'data-id': '13' });
    ok('flag from the list: yours', m.isFlagged('img_1', 13) && crows().includes('cp-ib is-on" data-cp-act="fs-flag" data-id="13"'));
    await click('fs-flag', { 'data-id': '13' });
    ok('unflag from the list', !m.isFlagged('img_1', 13));
    await click('fs-goto', { 'data-id': '13', 'data-parent': '100' });
    ok('show in File system: view + folder', ui.st.view === 'fs' && calls.some(c => c[0] === 'fs-list' && c[1].parentId === 100));
    ui._cS = null;

    // ─── in-app viewer ──────────────────────────────────────────────────
    console.log('viewer');
    const VW = ComputerParserUI.viewer;
    ok('viewKind: by extension', VW.viewKind({ ext: 'JPG' }).kind === 'picture' && VW.viewKind({ ext: 'mov' }).mime === 'video/mp4' && VW.viewKind({ ext: 'pdf' }).kind === 'pdf' && VW.viewKind({ ext: 'mp3' }).kind === 'audio' && VW.viewKind({ ext: 'html' }).kind === 'text');
    ok('viewKind: by signature only when the extension is missing/unknown', VW.viewKind({ ext: '', sig: 'PDF document' }).kind === 'pdf' && VW.viewKind({ ext: 'xyz', sig: 'PNG image' }).mime === 'image/png' && VW.viewKind({ ext: 'txt', sig: 'PNG image' }).kind === 'text');
    ok('viewKind: honest "cannot" for HEIC / AVI; nothing for folders', /HEIC pictures cannot be shown here/.test(VW.viewKind({ ext: 'heic' }).why) && VW.viewKind({ ext: 'heic' }).kind === null
        && /AVI videos cannot be played here/.test(VW.viewKind({ ext: 'avi' }).why) && VW.viewKind({ isDir: true, ext: 'jpg' }).kind === null && VW.viewKind({ ext: 'docx' }).kind === null);
    ok('viewKind: no content → nothing to show', VW.viewKind({ ext: 'jpg', readable: 'none' }).kind === null);
    ok('startsText: deleted only; facts', VW.startsText({ allocated: true, startsLike: true }) === '' && VW.startsText({ allocated: false, ext: 'PDF', startsLike: true }) === 'The first bytes read still look like a .pdf file.'
        && VW.startsText({ allocated: false, ext: 'pdf', startsLike: false, sig: 'JPEG image' }).includes('do not look like a .pdf file (they look like: JPEG image)'));
    Object.assign(ENT, {
        20: { id: 20, vol: 1, parent: 1, name: 'pic<1>.jpg', ext: 'jpg', path: '\\pic<1>.jpg', allocated: true, size: 16, readable: 'all' },
        21: { id: 21, vol: 1, parent: 1, name: 'doc.pdf', ext: 'pdf', path: '\\doc.pdf', allocated: false, size: 300, readable: 'partial', startsLike: false, sig: 'JPEG image' },
        22: { id: 22, vol: 1, parent: 1, name: 'page.html', ext: 'html', path: '\\page.html', allocated: true, size: 25, readable: 'all' },
        23: { id: 23, vol: 1, parent: 1, name: 'clip.avi', ext: 'avi', path: '\\clip.avi', allocated: true, size: 100, readable: 'all' },
        24: { id: 24, vol: 1, parent: 1, name: 'big.mp4', ext: 'mp4', path: '\\big.mp4', allocated: true, size: 3e8, readable: 'all' },
        25: { id: 25, vol: 1, parent: 1, name: 'p2.png', ext: 'png', path: '\\p2.png', allocated: true, size: 16, readable: 'all' },
        26: { id: 26, vol: 1, parent: 1, name: 'p3.png', ext: 'png', path: '\\p3.png', allocated: true, size: 16, readable: 'all' },
    });
    const readSaved = api.e01FsRead;
    api.e01FsRead = async (a) => { calls.push(['fs-read', a]); if (a.entryId === 22) { const b = Buffer.from('<script>alert(1)</script>'); return { ok: true, result: { bytes: new Uint8Array(b.subarray(a.offset, a.offset + a.length)) } }; } return readSaved(a); };
    const vEl = () => bodyKids[bodyKids.length - 1];
    const vCard = () => { const c = vEl() && vEl().querySelector('[data-cp-vbody]'); return c ? c.innerHTML : ''; };
    const vStage = () => { const c = vEl() && vEl().querySelector('[data-cp-vbody]'); const s = c && c.querySelector('[data-cp-vstage]'); return s ? s.innerHTML : ''; };
    const vAct = async (a, attrs) => { await ui._vClick({ target: { closest: () => ({ getAttribute: (k) => (k === 'data-cp-v' ? a : (attrs && attrs[k]) || null), disabled: false }) } }); await settle(); };
    const idxOf = (k, pred) => calls.findIndex(c => c[0] === k && pred(c[1]));
    ui.st.view = 'contents';

    // text: logged first, shown as text, never run
    await click('v-open', { 'data-id': '22' });
    const vl22 = idxOf('view-log', a => a.entryId === 22), rd22 = idxOf('fs-read', a => a.entryId === 22);
    ok('viewer: opening logged (ids + kind + deleted + view)', vl22 >= 0 && calls[vl22][1].kind === 'text' && calls[vl22][1].deleted === false && calls[vl22][1].view === 'contents' && calls[vl22][1].caseNumber === 'C-1' && calls[vl22][1].vol === 1, calls[vl22] && calls[vl22][1]);
    ok('viewer: logged BEFORE the content is read', rd22 > vl22);
    ok('viewer: overlay + provenance + memory-only line', vEl().className.includes('cp-vmodal') && vCard().includes('cp-prov') && vCard().includes('E01 P1 \\page.html') && vCard().includes('in memory only; nothing is written to disk'));
    ok('viewer: HTML shown as escaped text, never run', vStage().includes('cp-vtext') && vStage().includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !vStage().includes('<script>') && vStage().includes('nothing in it is run or opened'), vStage());
    ok('viewer: no deleted warning for a file in use', !vCard().includes('cp-vwarn'));
    await vAct('close');
    ok('viewer: close removes the overlay', vEl().isConnected === false && ui._vw == null);

    // picture: blurred until a logged reveal
    let mk0 = blobUrls.made.length;
    const c20 = calls.length;
    await click('v-open', { 'data-id': '20' });
    ok('viewer: picture read into memory as a Blob URL (jpeg)', blobUrls.made.length === mk0 + 1 && blobUrls.made[mk0].type === 'image/jpeg' && vStage().includes(blobUrls.made[mk0].u));
    ok('viewer: picture blurred, reveal offered, no reveal logged yet', vStage().includes('cp-vblur') && vStage().includes('data-cp-v="reveal"') && !calls.slice(c20).some(c => c[0] === 'media-reveal'));
    ok('viewer: name escaped', vCard().includes('pic&lt;1&gt;.jpg') && !vCard().includes('pic<1>'));
    await vAct('reveal');
    const rvV = calls.filter(c => c[0] === 'media-reveal').pop();
    ok('viewer: reveal logged (one, id, view viewer) then unblurred', rvV && rvV[1].mode === 'one' && rvV[1].entryIds.join() === '20' && rvV[1].view === 'viewer' && !vStage().includes('cp-vblur') && !vStage().includes('data-cp-v="reveal"'), rvV && rvV[1]);
    ok('viewer: reveal shared with Pictures & video', ui._mShown('img_1', 20));
    const url20 = blobUrls.made[mk0].u;
    await vAct('close');
    ok('viewer: Blob URL revoked on close', blobUrls.revoked.includes(url20));
    // reveal that cannot be logged stays blurred
    api.e01MediaReveal = async (a) => { calls.push(['media-reveal', a]); return { ok: false, error: 'audit locked' }; };
    await click('v-open', { 'data-id': '25' });
    await vAct('reveal');
    ok('viewer: reveal not logged → stays blurred + says so', vStage().includes('cp-vblur') && toasts.some(t => /could not be logged, so it stays blurred/.test(t.m)) && !ui._mShown('img_1', 25));
    api.e01MediaReveal = async (a) => { calls.push(['media-reveal', a]); return { ok: true }; };
    await vAct('close');
    // blur off: logged as blur-off for this file before it is shown
    ls.set('viperComputerParserBlur', '0');
    const c26 = calls.length;
    await click('v-open', { 'data-id': '26' });
    const bo = calls.findIndex((c, i) => i >= c26 && c[0] === 'media-reveal'), rd26 = calls.findIndex((c, i) => i >= c26 && c[0] === 'fs-read' && c[1].entryId === 26);
    ok('viewer: blur off → logged (blur-off, this file) before reading, shown unblurred', bo >= 0 && calls[bo][1].mode === 'blur-off' && calls[bo][1].entryIds.join() === '26' && calls[bo][1].view === 'viewer' && rd26 > bo && !vStage().includes('cp-vblur'), calls[bo] && calls[bo][1]);
    ls.delete('viperComputerParserBlur');
    await vAct('close');

    // log refused → nothing shown, nothing read
    viewLogResult = { ok: false, error: 'disk <full>' };
    await click('v-open', { 'data-id': '22' });
    ok('viewer: opening not logged → not shown, not read', vStage().includes('could not be logged, so the file is not shown') && vStage().includes('disk &lt;full&gt;') && calls.filter(c => c[0] === 'fs-read' && c[1].entryId === 22).length === 1);
    viewLogResult = { ok: true };
    await vAct('close');

    // deleted PDF: warning + content check + pages
    await click('v-open', { 'data-id': '21' });
    const pp0 = calls.filter(c => c[0] === 'pdf-page').pop();
    ok('viewer: PDF logged as deleted, page 1 drawn in the worker', calls.some(c => c[0] === 'view-log' && c[1].entryId === 21 && c[1].kind === 'pdf' && c[1].deleted === true) && pp0 && pp0[1].entryId === 21 && pp0[1].page === 0 && pp0[1].scale === 2, pp0 && pp0[1]);
    ok('viewer: deleted warning (may belong to something else; may still have been overwritten)', vCard().includes('cp-vwarn') && vCard().includes('may belong to something else') && vCard().includes('may still have been overwritten') && vCard().includes('cp-chip-del'));
    ok('viewer: content check line', vCard().includes('do not look like a .pdf file (they look like: JPEG image)'));
    ok('viewer: page image + nav', vStage().includes('cp-vpage') && vStage().includes('Page 1 of 3') && /data-d="-1" disabled/.test(vStage()) && blobUrls.made[blobUrls.made.length - 1].type === 'image/png');
    const pg1 = blobUrls.made[blobUrls.made.length - 1].u;
    await vAct('pg', { 'data-d': '1' });
    ok('viewer: next page', calls.filter(c => c[0] === 'pdf-page').pop()[1].page === 1 && vStage().includes('Page 2 of 3') && blobUrls.revoked.includes(pg1));
    pdfResult = () => ({ ok: false, code: 'PDF_PASSWORD', error: 'This PDF needs a password; VIPER does not open it.' });
    await vAct('pg', { 'data-d': '1' });
    ok('viewer: PDF error said, with the deleted caveat', vStage().includes('needs a password') && vStage().includes('may have been reused'));
    pdfResult = (a) => ({ ok: true, result: { id: a.entryId, pages: 3, page: a.page, width: 100, height: 140, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) } });
    await vAct('close');

    // cannot show / too big: said, not logged, not read
    const vlN = calls.filter(c => c[0] === 'view-log').length;
    await click('v-open', { 'data-id': '23' });
    ok('viewer: AVI → says it cannot play it here; nothing logged', vStage().includes('AVI videos cannot be played here') && calls.filter(c => c[0] === 'view-log').length === vlN);
    await vAct('close');
    await click('v-open', { 'data-id': '24' });
    ok('viewer: too big → not opened; nothing logged or read', vStage().includes('larger than 200 MB') && calls.filter(c => c[0] === 'view-log').length === vlN && !calls.some(c => c[0] === 'fs-read' && c[1].entryId === 24));
    await vAct('close');
    ok('viewer: no button for what it cannot show', ui._vBtnHtml(ENT[23]) === '' && ui._vBtnHtml(ENT[22]).includes('Open as text') && ui._vBtnHtml(ENT[21]).includes('Open PDF'));

    // show in File system
    await click('v-open', { 'data-id': '22' });
    await vAct('goto');
    ok('viewer: Show in File system closes + opens the folder', ui._vw == null && ui.st.view === 'fs' && calls.some(c => c[0] === 'fs-list' && c[1].parentId === 1));
    api.e01FsRead = readSaved;
    for (const k of [20, 21, 22, 23, 24, 25, 26]) delete ENT[k];

    // remove
    ui.st.view = 'overview';
    globalThis.viperConfirm = async (msg, o) => { globalThis._confirm = { msg, o }; return true; };
    ui.st.imageId = 'img_1';
    await ui._onClick({ target: { closest: () => ({ getAttribute: () => 'remove' }) } });
    ok('remove: confirm escaped + danger', globalThis._confirm && globalThis._confirm.msg.includes('&lt;img') && globalThis._confirm.o.danger === true);
    ok('remove: called', calls.some(c => c[0] === 'remove' && c[1].imageId === 'img_1'));
    ok('remove: gone from list', !m.image('img_1'));

    // load error
    const m2 = new ComputerParserModule('8', 'C-2', 'Case');
    globalThis.electronAPI.e01List = async () => ({ ok: false, code: 'LOCKED', error: 'locked' });
    host.innerHTML = '';
    await m2.init('cp-host', {});
    await tick();
    ok('LOCKED message', host.querySelector('[data-cp-main]').innerHTML.includes('Field Security is locked.'));

    // tab gone → listeners dropped
    host.isConnected = false;
    subs.prog.slice().forEach(f => f({ jobId: 'j', caseNumber: 'C-2', imageId: 'a', done: 1, total: 2 }));
    ok('tab gone: listeners dropped', subs.prog.length === 0 && subs.done.length === 0);

    // ─── CSS coverage ───────────────────────────────────────────────────
    console.log('css');
    const src = fs.readFileSync(path.join(CP, 'cp-ui.js'), 'utf8');
    const fsSrc = fs.readFileSync(path.join(CP, 'cp-fs.js'), 'utf8');
    const mediaSrc = fs.readFileSync(path.join(CP, 'cp-media.js'), 'utf8');
    const contSrc = fs.readFileSync(path.join(CP, 'cp-contents.js'), 'utf8');
    const viewSrc = fs.readFileSync(path.join(CP, 'cp-viewer.js'), 'utf8');
    const artSrc = fs.readFileSync(path.join(CP, 'cp-artifacts.js'), 'utf8');
    const bothSrc = src + '\n' + fsSrc + '\n' + mediaSrc + '\n' + contSrc + '\n' + viewSrc + '\n' + artSrc;
    const mpCss = fs.readFileSync(path.join(ROOT, 'modules', 'mobile-parser', 'mobile-parser.css'), 'utf8');
    const cpCss = fs.readFileSync(path.join(CP, 'computer-parser.css'), 'utf8');
    const used = new Set();
    for (const mm of bothSrc.matchAll(/class(?:Name)?\s*=\s*["'`]([^"'`]*)["'`]/g)) for (const c of mm[1].matchAll(/\b(?:mp|cp)-[a-z0-9-]+/g)) used.add(c[0]);
    for (const mm of bothSrc.matchAll(/'((?:mp|cp)-[a-z0-9-]+)'/g)) used.add(mm[1]);
    const missing = [...used].filter(c => !new RegExp('\\.' + c + '(?![\\w-])').test(c.startsWith('cp-') ? cpCss : mpCss));
    ok('every mp-/cp- class has a rule (' + used.size + ' classes)', missing.length === 0, missing);
    ok('cp css scoped vars', /\.cp-shell[^{]*\{[^}]*--cp-ok/.test(cpCss));

    // ─── wording ────────────────────────────────────────────────────────
    console.log('wording');
    const text = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'authentic', 'proves', 'child porn']) ok('no "' + w + '"', !new RegExp(w, 'i').test(text));
    ok('flag wording only in the annotations line', (text.replace(/'flags'/g, '').match(/flag/gi) || []).length === 2);
    ok('not-read-yet, never "none found"', !/none found|no files|no activity/i.test(text));
    const fsText = fsSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'authentic', 'proves', 'child porn', 'not overwritten', 'none found', 'no files', 'no activity', 'recoverable']) ok('cp-fs: no "' + w + '"', !new RegExp(w, 'i').test(fsText));
    ok('cp-fs: VIPER never flags (every "VIPER … flag" says it does not)', !/VIPER (?!does not)[^.<]{0,20}flag/i.test(fsText));
    ok('cp-fs: deleted content wording', fsText.includes('may still have been overwritten'));
    const modText = fs.readFileSync(path.join(CP, 'cp-module.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'not overwritten', 'none found', 'no files']) ok('cp-module: no "' + w + '"', !new RegExp(w, 'i').test(modText));
    const mediaText = mediaSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'authentic', 'proves', 'child porn', 'not overwritten', 'none found', 'no files', 'no activity', 'recoverable', 'flagged by VIPER', 'identified as', 'detected']) ok('cp-media: no "' + w + '"', !new RegExp(w, 'i').test(mediaText));
    ok('cp-media: VIPER never flags', !/VIPER (?!does not)[^.<]{0,20}flag/i.test(mediaText));
    ok('cp-media: "determination" only as "not a determination"', (mediaText.match(/determination/g) || []).length === (mediaText.match(/not a determination/g) || []).length);
    ok('cp-media: deleted content wording', mediaText.includes('may still have been overwritten'));
    ok('cp-media: explain + dock line', mediaText.includes('brought forward for your review, not flagged. Only you can confirm a match or flag a file. Category values are shown exactly as stored in the set.') && mediaText.includes('This is a computed comparison, not a determination. Review the file and decide.'));
    ok('cp-media: no network (no map tiles / urls)', !/https?:\/\//i.test(mediaText) && !/fetch\(/.test(mediaText));
    ok('cp-media: thumbnails never written (no storage of drawn previews)', !/localStorage\.setItem\([^)]*(url|thumb)/i.test(mediaText) && !/writeFile|saveFile/i.test(mediaText));
    const contText = contSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'proves', 'child porn', 'CSAM', 'contraband', 'illegal', 'not overwritten', 'none found', 'recoverable', 'flagged by VIPER', 'identified as', 'detected', 'evidence of']) ok('cp-contents: no "' + w + '"', !new RegExp(w, 'i').test(contText));
    ok('cp-contents: VIPER never flags / decides', !/VIPER (?!does not)[^.<]{0,20}(flag|decide)/i.test(contText) && contText.includes('It does not decide what matters to your case'));
    ok('cp-contents: deleted content wording', contText.includes('may still have been overwritten') && contText.includes('may have been overwritten'));
    ok('cp-contents: no network', !/https?:\/\//i.test(contText) && !/fetch\(/.test(contText));
    const viewText = viewSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'proves', 'child porn', 'CSAM', 'contraband', 'illegal', 'not overwritten', 'none found', 'recoverable', 'flagged by VIPER', 'identified as', 'detected', 'evidence of']) ok('cp-viewer: no "' + w + '"', !new RegExp(w, 'i').test(viewText));
    ok('cp-viewer: deleted wording', viewText.includes('may still have been overwritten') && viewText.includes('may belong to something else'));
    ok('cp-viewer: memory only (no disk, no storage, no network)', !/writeFile|saveFile|localStorage\.setItem|sessionStorage\.setItem|https?:\/\/|fetch\(/.test(viewText) && viewText.includes('URL.revokeObjectURL'));
    ok('cp-viewer: HTML never inserted raw (text always escaped)', /<pre class="cp-vtext">\$\{esc\(V\.text/.test(viewSrc) && !/<iframe/i.test(viewText));
    ok('cp-viewer: open buttons in the File system detail and the Pictures & video dock', fsSrc.includes('this._vBtnHtml(e,') && mediaSrc.includes('this._vBtnHtml(e)'));
    const artText = artSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const w of ['suspicious', 'malicious', 'guilty', 'incriminat', 'tamper', 'authentic', 'proves', 'child porn', 'CSAM', 'contraband', 'illegal', 'not overwritten', 'none found', 'no activity', 'recoverable', 'flagged by VIPER', 'identified as', 'detected', 'evidence of', 'decrypted']) ok('cp-artifacts: no "' + w + '"', !new RegExp(w === 'authentic' ? 'authentic(?!ation)' : w, 'i').test(artText));   // "Authentication" is the Wi-Fi profile's own field name
    ok('cp-artifacts: VIPER never flags / decides', !/VIPER (?!does not)[^.<]{0,20}(flag|decide)/i.test(artText) && artText.includes('VIPER does not decide what they mean'));
    ok('cp-artifacts: key material only on a logged reveal, never stored here', artText.includes("Reveal ${esc(f.reveal || 'key material')} (logged)") && !/localStorage\.setItem|sessionStorage\.setItem|writeFile|clipboard/.test(artText));
    ok('cp-artifacts: time basis stated', artText.includes('registry and shortcut times (FILETIME) are UTC') && artText.includes('not converted'));
    ok('cp-artifacts: no network', !/https?:\/\//i.test(artText) && !/fetch\(/.test(artText));
    ok('cp-ui: nav groups follow the mockup (Places / Wi-Fi; Installed programs under About)', src.includes("const PLACES = [['wifi'") && src.includes("['installed', '📦 Installed programs']") && src.includes('Places — Where has it been?'));

    // ─── page wiring ────────────────────────────────────────────────────
    console.log('wiring');
    const page = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
    const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
    const iMp = page.indexOf('modules/mobile-parser/mp-module.js'), iUi = page.indexOf('modules/computer-parser/cp-ui.js'), iFs = page.indexOf('modules/computer-parser/cp-fs.js'), iMod = page.indexOf('modules/computer-parser/cp-module.js');
    const iMedia = page.indexOf('modules/computer-parser/cp-media.js');
    const iCont = page.indexOf('modules/computer-parser/cp-contents.js');
    const iView = page.indexOf('modules/computer-parser/cp-viewer.js');
    const iArt = page.indexOf('modules/computer-parser/cp-artifacts.js');
    ok('scripts: mp-module < cp-ui < cp-fs < cp-media < cp-contents < cp-viewer < cp-artifacts < cp-module', iMp > 0 && iUi > iMp && iFs > iUi && iMedia > iFs && iCont > iMedia && iView > iCont && iArt > iView && iMod > iArt);
    ok('css linked after mobile-parser.css', page.indexOf('computer-parser.css') > page.indexOf('mobile-parser.css'));
    const caseNavSrc = fs.readFileSync(path.join(ROOT, 'modules/case-nav/case-nav.js'), 'utf8');
    ok('tab gated by setting', caseNavSrc.includes("id === 'computerParser' && g.e01 === false") && page.includes('e01 = !!_e01Enabled()'));
    ok('tab container id matches', page.includes('computer-parser-tab-container') && page.includes("init('computer-parser-tab-container'"));
    ok('setting on unless "false" (default on)', page.includes("localStorage.getItem('viperE01Enabled') !== 'false'") && !page.includes("getItem('viperE01Enabled') === 'true'"));
    ok('settings toggle', settings.includes('id="e01EnabledToggle"') && settings.includes("getItem('viperE01Enabled') !== 'false'") && settings.includes("setItem('viperE01Enabled', on ? 'true' : 'false')") && settings.includes('initE01Setting()'));
    ok('settings audits via e01SetEnabled', settings.includes('e01SetEnabled'));
    // Beta (5.8.0): badge on the bar and in the Add Module window (case-nav), in Settings and in the module header; no stale "preview" wording.
    ok('beta: registry entry + bar badge', /id: 'computerParser'[^\n]*gate: 'e01', beta: true/.test(caseNavSrc) && caseNavSrc.includes('<span class="cn-beta" title="Beta: please report problems">Beta</span>'));
    {
        const CN = require(path.join(ROOT, 'modules/case-nav/case-nav.js'));
        const g = { e01: true, mp: true };
        const bar = CN.barHtml(CN.barEntries(CN.activeIds(['computerParser'], g)), 'overview', { gates: g });
        const cards = CN.cardsHtml(CN.modalModel([], g), g);
        const row = cards.slice(cards.indexOf('data-cn-row="computerParser"'));
        ok('beta: bar tab and Add Module row both show Beta', /Computer Parser[^]*cn-beta/.test(bar) && /^[^]{0,1500}cn-beta/.test(row) && cards.includes('data-cn-row="computerParser"'));
        ok('beta: hidden from bar + picker when the setting is off', !CN.activeIds(['computerParser'], { e01: false }).length && !CN.cardsHtml(CN.modalModel([], { e01: false }), { e01: false }).includes('data-cn-row="computerParser"'));
    }
    ok('beta: settings card', settings.includes('Computer Parser (E01 disk images) <span') && settings.includes('This is a Beta') && !settings.includes('E01 disk images (preview)') && !settings.includes('come later'));
    ok('beta: off message names the new setting', page.includes('Turn on <strong>Computer Parser (E01 disk images)</strong>') && !page.includes('E01 disk images (preview)'));
    ok('beta: module header tag', /cp-preview"[^>]*>Beta<\/span>/.test(fs.readFileSync(path.join(ROOT, 'modules/computer-parser/cp-ui.js'), 'utf8')));
    const pre = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
    for (const fn of ['e01List', 'e01Open', 'e01Env', 'e01Verify', 'e01VerifyCancel', 'e01Remove', 'e01Add', 'e01Pick', 'e01Locate', 'e01Inspect', 'e01Jobs', 'onE01Progress', 'onE01VerifyDone', 'e01SetEnabled',
        'e01Find', 'e01FsSummary', 'e01FsTree', 'e01FsList', 'e01FsFile', 'e01FsResolve', 'e01FsRead', 'e01IndexStart', 'e01HashStart', 'e01JobCancel', 'e01Export', 'e01Exports', 'onE01Event',
        'e01DeriveStart', 'e01MediaList', 'e01MediaInfo', 'e01MediaReveal', 'e01MatchDecision', 'e01HsList', 'e01HsPick', 'e01HsImport', 'e01HsRemove', 'e01ContentsSummary', 'e01ContentsList', 'e01PdfPage', 'e01ViewLog',
        'e01ArtifactsStart', 'e01ArtifactsSummary', 'e01ArtifactsList', 'e01ArtifactsGet', 'e01ArtifactsLookup', 'e01ArtifactSecret']) ok('preload exposes ' + fn, new RegExp('\\b' + fn + '\\s*:').test(pre));
    ok('preload: artifact events allowed', pre.includes("'e01-artifacts-progress'") && pre.includes("'e01-artifacts-done'"));
    // Main-process audit writes only names listed in modules/audit-log.js (others are dropped silently).
    const ipcSrc = fs.readFileSync(path.join(ROOT, 'modules/computer-parser/e01-ipc.js'), 'utf8');
    const auditUsed = [...new Set((ipcSrc.match(/audit\(\s*'([A-Z0-9_]+)'/g) || []).map((x) => x.match(/'(.+)'/)[1]))];
    const { EVENT_TYPES } = require(path.join(ROOT, 'modules/audit-log.js'));
    const auditMissing = auditUsed.filter((n) => !EVENT_TYPES[n]);
    ok('audit: every e01-ipc event is allowlisted (' + auditUsed.length + ')', auditUsed.length >= 20 && auditMissing.length === 0, auditMissing.join(','));
    ok('audit: file viewed + reveals listed', ['E01_FILE_VIEWED', 'E01_ARTIFACTS_RESULT', 'E01_ARTIFACT_VALUE_REVEALED', 'E01_WIFI_KEY_REVEALED', 'E01_MEDIA_REVEALED'].every((n) => auditUsed.includes(n)));

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
