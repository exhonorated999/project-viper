/**
 * Computer Parser — Windows artifacts renderer (cp-artifacts.js + the module's
 * artifact API, marks and report section). Fake electronAPI, tiny fake DOM,
 * synthetic records only.
 *
 *   node modules\computer-parser\__tests__\cp-artifacts.test.js
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const CP = path.join(ROOT, 'modules', 'computer-parser');

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}
const tick = () => new Promise(r => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };

// ─── tiny fake DOM (same as cp-ui.test.js) ──────────────────────────────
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
host.contains = () => true;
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
const clip = [];
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { clip.push(t); } } }, configurable: true, writable: true });
let confirmAnswer = true;
globalThis.viperConfirm = async (msg, o) => { globalThis._confirm = { msg, o }; return confirmAnswer; };

require(path.join(CP, 'cp-ui.js'));
require(path.join(CP, 'cp-fs.js'));
require(path.join(CP, 'cp-media.js'));
require(path.join(CP, 'cp-contents.js'));
require(path.join(CP, 'cp-viewer.js'));
const ART_UI = require(path.join(CP, 'cp-ui.js')).ComputerParserUI;
require(path.join(CP, 'cp-artifacts.js'));
const { ComputerParserModule } = require(path.join(CP, 'cp-module.js'));

// ─── synthetic data ─────────────────────────────────────────────────────
const U = (y, mo, d, h, mi, s) => Date.UTC(y, mo - 1, d, h, mi, s);
function mkImage(id, label) {
    return {
        id, label, imageFormat: 'E01', firstSegmentPath: 'D:\\img\\' + id + '.E01', mediaSizeBytes: 4000000000, bytesPerSector: 512,
        segments: [{ name: id + '.E01', path: 'D:\\img\\' + id + '.E01', sizeBytes: 2000000000 }], header: {}, headerDates: {}, storedHashes: {},
        problems: [], readErrorRanges: [], reader: { name: 'viper-ewf', version: '1.0.0' }, addedAt: '2026-02-01T10:00:00.000Z', addedBy: 'tester',
    };
}
const IMAGES = [mkImage('img_1', 'Drive A'), mkImage('img_2', 'Drive B'), mkImage('img_3', 'Drive C')];
const utcT = (ms, raw) => ({ raw, ms, iso: new Date(ms).toISOString(), basis: 'utc', basisLabel: 'registry FILETIME (UTC)' });
const locT = (display, raw) => ({ raw, ms: null, naiveMs: 0, display, basis: 'local', basisLabel: 'local time of the computer, as stored (not converted)' });
const SYSTEM = '\\Windows\\System32\\config\\SYSTEM';
const PROV = (o) => Object.assign({ imageId: 'img_1', imageName: 'Drive A', volumeIndex: 1, volumeLabel: 'OS', fullPath: SYSTEM, entryId: 20, entryRef: '77',
    recordLocator: 'ControlSet001\\Enum\\USBSTOR\\Disk&Ven_Syn', fileDeleted: false, parser: { name: 'viper-artifacts', version: '1.0.0' }, parsedAt: '2026-03-05T00:00:00Z', dirty: false }, o || {});
const FIRST = locT('2025-01-02 03:04:05', '2025/01/02 03:04:05.678');
const LAST = utcT(U(2025, 2, 3, 4, 5, 6), '0x01DB7600AABBCCDD');
const SECRET = '01000000D08C9DDF<SECRETKEY>';
const RECS = [
    { rid: 'r_usb1', kind: 'usb_device', vol: 1, title: 'Syn <Stick>', cat: 'storage', seq: 1,
        cols: { device: 'Syn <Stick>', serial: 'SER<1>&X', first: FIRST, last: LAST, drive: 'E:', user: null },
        fields: [{ label: 'Device', value: 'Syn <Stick>', src: 'FriendlyName' }, { label: 'Serial', value: 'SER<1>&X', src: 'USBSTOR key name' },
            { label: 'First connected', time: FIRST, src: 'setupapi.dev.log line 12' }, { label: 'Last connected', time: LAST, src: 'Properties\\0066' },
            { label: 'User', value: null, src: null }],
        raw: [{ hive: 'SYSTEM', path: SYSTEM, key: 'ControlSet001\\Enum\\USBSTOR\\Disk&Ven_Syn', lastWritten: { raw: '0x01DB7600AABBCCDD', ms: U(2025, 2, 3, 4, 5, 6) }, values: [{ name: 'FriendlyName', type: 'REG_SZ', text: 'Syn <Stick>' }] },
            { file: 'setupapi.dev.log', path: '\\Windows\\INF\\setupapi.dev.log', line: 12, text: '>>>  [Device Install <syn>]' }],
        prov: PROV({ dirty: true, alsoFrom: '\\Windows\\INF\\setupapi.dev.log' }), notes: ['Two <notes> here'], hasSecret: false },
    { rid: 'r_usb2', kind: 'usb_device', vol: 1, title: 'Syn Phone', cat: 'mtp', seq: 2,
        cols: { device: 'Syn Phone', serial: null, first: null, last: { raw: '0xFFFF', ms: null, basis: 'utc', basisLabel: 'registry FILETIME (UTC)' }, drive: null, user: 'alice' },
        fields: [{ label: 'Device', value: 'Syn Phone', src: 'FriendlyName' }],
        raw: [{ hive: 'SYSTEM', path: SYSTEM, key: 'ControlSet001\\Enum\\WPDBUSENUM\\X', lastWritten: null, values: [] }],
        prov: PROV({ entryId: null, entryRef: null, recordLocator: null, parsedAt: null }), notes: [], hasSecret: false },
    { rid: 'r_wifi1', kind: 'wifi_network', vol: 1, title: 'Home<Net>', cat: 'wireless', seq: 3,
        cols: { name: 'Home<Net>', auth: 'WPA2PSK', first: null, last: locT('2025-05-05 10:00:00', '2025-05-05 10:00:00.000'), type: 'Wireless' },
        fields: [{ label: 'Network name', value: 'Home<Net>', src: 'SSIDConfig/SSID/name' }, { label: 'Key material', value: 'Stored · hidden', secret: true, src: 'sharedKey/keyMaterial' }],
        raw: [{ file: 'WLAN profile', path: '\\ProgramData\\Microsoft\\Wlansvc\\Profiles\\Interfaces\\{G}\\{P}.xml', line: null, text: '<WLANProfile><keyMaterial>[hidden]</keyMaterial></WLANProfile>' }],
        prov: PROV({ fullPath: '\\ProgramData\\Microsoft\\Wlansvc\\Profiles\\Interfaces\\{G}\\{P}.xml', entryId: 30, entryRef: '88', fileDeleted: true, recordLocator: 'WLANProfile' }), notes: [], hasSecret: true },
    { rid: 'r_sys1', kind: 'system_info', vol: 1, title: 'Computer name', cat: 'system', seq: 4, cols: { name: 'Computer name', value: 'SYN-PC', time: null, hive: 'SYSTEM' },
        fields: [{ label: 'Computer name', value: 'SYN-PC', src: 'ComputerName\\ComputerName' }], raw: [], prov: PROV({ recordLocator: 'ComputerName' }), notes: [], hasSecret: false },
    { rid: 'r_sys2', kind: 'system_info', vol: 1, title: 'Product name', cat: 'system', seq: 5, cols: { name: 'Product name', value: 'Windows 10 Pro', time: null, hive: 'SOFTWARE' },
        fields: [{ label: 'Product name', value: 'Windows 10 Pro', src: 'CurrentVersion\\ProductName' }], raw: [], prov: PROV({ fullPath: '\\Windows\\System32\\config\\SOFTWARE' }), notes: [], hasSecret: false },
    { rid: 'r_sys3', kind: 'system_info', vol: 1, title: 'Install time', cat: 'system', seq: 6, cols: { name: 'Install time', value: '1600000000', time: utcT(1600000000000, '1600000000'), hive: 'SOFTWARE' },
        fields: [{ label: 'Install time', value: '1600000000', src: 'CurrentVersion\\InstallDate' }], raw: [], prov: PROV({ fullPath: '\\Windows\\System32\\config\\SOFTWARE' }), notes: [], hasSecret: false },
    { rid: 'r_b1', kind: 'usb_device', vol: 2, title: 'Syn Stick on <B>', cat: 'storage', seq: 1, cols: { device: 'Syn Stick on <B>', serial: 'SER<1>&X' },
        fields: [{ label: 'Serial', value: 'SER<1>&X', src: 'USBSTOR key name' }], raw: [], prov: PROV({ imageId: 'img_2', imageName: 'Drive B', volumeIndex: 2 }), notes: [], hasSecret: false },
];
const SUM_READ = (o) => Object.assign({
    state: 'done', at: '2026-03-05T00:00:00Z', error: null, windows: [{ vol: 1, label: 'OS' }],
    sources: [
        { vol: 1, name: 'SYSTEM', path: SYSTEM, kinds: ['usb_device', 'system_info'], status: 'read', entryId: 20, dirty: true, deleted: false },
        { vol: 1, name: 'setupapi.dev.log', path: '\\Windows\\INF\\setupapi.dev.log', kinds: ['usb_device'], status: 'not_found', reason: 'Not on this partition <x>' },
        { vol: 1, name: 'SAM', path: '\\Windows\\System32\\config\\SAM', kinds: ['os_account'], status: 'error', reason: 'Bad hive header <hbin>' },
    ],
    kinds: {
        usb_device: { state: 'read', count: 2 }, wifi_network: { state: 'read', count: 1 }, system_info: { state: 'read', count: 3 },
        os_account: { state: 'error', count: 0, reason: 'SAM could not be read <x>' },
        installed_program: { state: 'not_found', count: 0, reason: 'No Uninstall keys were found in SOFTWARE.' },
    },
    parser: { name: 'viper-artifacts', version: '1.0.0' },
    counts: { usb_device: { all: 2, storage: 1, mtp: 1, other: 0 }, wifi_network: { all: 1, wireless: 1, other: 0 }, system_info: { all: 3, system: 3 } },
}, o || {});
const artSums = {
    img_1: { ok: true, result: SUM_READ() },
    img_2: { ok: true, result: SUM_READ({ windows: [{ vol: 2, label: '' }], counts: { usb_device: { all: 1, storage: 1 } }, kinds: { usb_device: { state: 'read', count: 1 } } }) },
    img_3: { ok: true, result: { state: null, at: null, error: null, windows: [], sources: [], kinds: {}, parser: null, counts: {} } },
};
const artJobNow = {};
let listCap = null;
const goneRids = new Set();
const LOOK = (value) => ({ ok: true, value, results: [
    { imageId: 'img_1', label: 'Drive A', rows: [{ rid: 'r_usb1', kind: 'usb_device', title: 'Syn <Stick>', vol: 1, labels: ['Serial'] }] },
    { imageId: 'img_2', label: 'Drive B', rows: [{ rid: 'r_b1', kind: 'usb_device', title: 'Syn Stick on <B>', vol: 2, labels: ['Serial', 'Device'] }] },
], skipped: [{ imageId: 'img_3', label: 'Drive C', reason: 'no_index' }] });
let lookResult = LOOK;
let secretResult = (a) => ({ ok: true, rid: a.rid, text: SECRET, by: 'tester', at: '2026-03-06T00:00:00Z' });
let jobN = 10;

const FS_SUMMARY = {
    meta: { state: 'ready', version: '3', finishedAt: '2026-03-01T00:00:00Z', layout: { scheme: 'MBR', sectorSize: 512, mediaSize: 4000000000, gaps: [], problems: [] } },
    totals: { entries: 40, folders: 10, files: 30, streams: 0, deleted: 0, orphans: 0 },
    volumes: [{ vol: 1, label: 'OS', typeName: 'NTFS', startOffset: 1048576, lengthBytes: 3990000000, fileSystem: 'NTFS', status: 'readable', state: 'indexed', info: { timeBasis: 'utc', timeBasisLabel: 'NTFS stores times in UTC' }, problems: [], rootId: 1 }],
    hashes: { files: 30, done: 30, complete: 30, recovered: 0, partial: 0, none: 0, encrypted: 0, error: 0, mismatches: 0, state: 'done' },
    upToDate: true,
};
const ENT = {
    1: { id: 1, vol: 1, parent: null, name: '', path: '\\', isDir: true, kind: 'root', allocated: true },
    5: { id: 5, vol: 1, parent: 1, name: 'config', path: '\\Windows\\System32\\config', isDir: true, allocated: true },
    20: { id: 20, vol: 1, parent: 5, name: 'SYSTEM', path: SYSTEM, isDir: false, allocated: true, size: 4096, entryRef: '77', readable: 'all' },
};

const calls = [];
const evSubs = {};
const fsIndexJob = {};   // imageId → index jobId the backend reports as running
const fire = (ch, p) => { for (const f of (evSubs[ch] || []).slice()) f(p); };
globalThis.electronAPI = {
    e01List: async () => ({ ok: true, images: IMAGES.slice() }),
    e01Jobs: async () => ({ ok: true, jobs: [] }),
    e01Open: async (a) => ({ ok: true, image: IMAGES.find(x => x.id === a.imageId), check: { ok: true, changes: [] }, verifications: [] }),
    e01Env: async () => ({ ok: true, runsOn: 'TESTPC', process: 'E01 reader', netAttempts: 0 }),
    onE01Progress: () => () => {},
    onE01VerifyDone: () => () => {},
    onE01Event: (ch, fn) => { (evSubs[ch] = evSubs[ch] || []).push(fn); return () => { evSubs[ch] = evSubs[ch].filter(f => f !== fn); }; },
    e01FsSummary: async (a) => ({ ok: true, exists: true, indexStatus: fsIndexJob[a.imageId] ? 'building' : 'ready', summary: FS_SUMMARY, jobs: fsIndexJob[a.imageId] ? [{ kind: 'index', jobId: fsIndexJob[a.imageId] }] : [] }),
    e01FsTree: async (a) => ({ ok: true, result: Object.values(ENT).filter(e => e.parent === a.parentId && e.isDir) }),
    e01FsList: async (a) => { const rows = Object.values(ENT).filter(e => e.parent === a.parentId); return { ok: true, result: { total: rows.length, rows } }; },
    e01FsFile: async (a) => { calls.push(['fs-file', a]); return ENT[a.entryId] ? { ok: true, result: ENT[a.entryId] } : { ok: false, code: 'NO_ENTRY', error: 'This entry is not in the index.' }; },
    e01FsRead: async (a) => ({ ok: true, result: { id: a.entryId, offset: 0, size: 2, bytes: new Uint8Array([0x72, 0x65]) } }),
    e01Exports: async () => ({ ok: true, exports: [] }),
    e01JobCancel: async (a) => { calls.push(['job-cancel', a]); return { ok: true, cancelled: true }; },
    e01HsList: async () => ({ ok: true, sets: [], nsrl: null, stamp: 's1', job: null }),
    e01MediaList: async () => ({ ok: true, result: { total: 0, hiddenNsrl: 0, ready: true, rows: [] } }),
    e01ContentsSummary: async () => ({ ok: false, error: 'not in this test' }),
    // Windows artifacts
    e01ArtifactsSummary: async (a) => { calls.push(['art-summary', a]); const s = artSums[a.imageId]; return Object.assign({}, s, { job: artJobNow[a.imageId] || null }); },
    e01ArtifactsStart: async (a) => { calls.push(['art-start', a]); const jobId = 'aj_' + (++jobN); artJobNow[a.imageId] = { jobId, progress: null }; return { ok: true, jobId }; },
    e01ArtifactsList: async (a) => {
        calls.push(['art-list', a]);
        let rows = RECS.filter(r => r.prov.imageId === a.imageId && r.kind === a.kind && (a.cat === 'all' || !a.cat || r.cat === a.cat) && !goneRids.has(r.rid));
        if (a.q) rows = rows.filter(r => JSON.stringify(r.cols).toLowerCase().includes(a.q.toLowerCase()));
        const total = rows.length;
        rows = rows.slice(a.offset || 0, (a.offset || 0) + (listCap || a.limit || 200));
        return { ok: true, result: { total, rows, ready: true } };
    },
    e01ArtifactsGet: async (a) => { calls.push(['art-get', a]); return { ok: true, result: RECS.filter(r => r.prov.imageId === a.imageId && a.rids.includes(r.rid) && !goneRids.has(r.rid)) }; },
    e01ArtifactsLookup: async (a) => { calls.push(['art-lookup', a]); return lookResult(a.value); },
    e01ArtifactSecret: async (a) => { calls.push(['art-secret', a]); return secretResult(a); },
};

(async () => {
    const m = new ComputerParserModule('7', 'C-1', 'Case');
    await m.init('cp-host', {});
    await settle();
    const ui = m.ui;
    const main = host.querySelector('[data-cp-main]');
    const navH = () => host.querySelector('[data-cp-nav]').innerHTML;
    const navItem = (kind) => { const x = new RegExp('<button[^>]*data-view="art:' + kind + '"[\\s\\S]*?</button>').exec(navH()); return x ? x[0] : ''; };
    const fb = (act, attrs) => ({ getAttribute: (k) => (k === 'data-cp-act' ? act : (attrs && k in attrs ? attrs[k] : null)), disabled: false });
    const click = async (act, attrs) => { await ui._onClick({ target: { closest: () => fb(act, attrs) } }); await settle(); };
    const change = async (sel, value) => { await ui._onChange({ target: { matches: (s) => s === sel, value } }); await settle(); };
    const rowsH = () => (main.querySelector('[data-cp-arows]') || {}).innerHTML || '';
    const detH = () => (main.querySelector('[data-cp-adetail]') || {}).innerHTML || '';
    const dockH = () => { const d = host.querySelector('[data-cp-dock]'); const s = d && d.querySelector('[data-cp-artdock]'); return s ? s.innerHTML : ''; };
    const lastCall = (k) => { const c = calls.filter(x => x[0] === k).pop(); return c ? c[1] : null; };
    const count = (k) => calls.filter(x => x[0] === k).length;

    // ─── nav ────────────────────────────────────────────────────────────
    console.log('nav');
    // The newest image (img_3: file list built, artifacts never read) opens first → read once by itself, quietly.
    const auto0 = calls.filter(c => c[0] === 'art-start');
    ok('auto-start: unread image read once, not a re-read, not "mine"', auto0.length === 1 && auto0[0][1].imageId === 'img_3' && auto0[0][1].reread === false && m.artJob('img_3') && m.artJob('img_3').mine === false, auto0);
    ok('auto-start: no toast', toasts.length === 0);
    artJobNow.img_3 = null;
    await m.artSummary('img_3', true);
    await settle();
    ok('auto-start: not again for the same image', calls.filter(c => c[0] === 'art-start').length === 1);
    calls.length = 0;
    ui.st.imageId = 'img_1'; ui.st.view = 'overview';
    ui._paintNav(); await settle();
    ok('image chosen', ui.st.imageId === 'img_1' && ui.st.view === 'overview');
    ok('summary asked with case + image', calls.some(c => c[0] === 'art-summary' && c[1].caseNumber === 'C-1' && c[1].imageId === 'img_1'));
    ok('no read started for an image already read', count('art-start') === 0);
    const usbN = navItem('usb_device'), wifiN = navItem('wifi_network'), sysN = navItem('system_info'), usrN = navItem('os_account'), insN = navItem('installed_program');
    ok('nav: USB count', usbN.includes('🔌 USB devices') && usbN.includes('<span class="mp-count">2</span>') && !usbN.includes('cp-nav-muted') && !usbN.includes('disabled'), usbN);
    ok('nav: Wi-Fi count', wifiN.includes('📶 Wi-Fi networks') && wifiN.includes('<span class="mp-count">1</span>'));
    ok('nav: Windows count', sysN.includes('<span class="mp-count">3</span>'));
    ok('nav: Users read error → muted "not read" with the reason', usrN.includes('cp-nav-muted') && usrN.includes('>not read<') && usrN.includes('SAM could not be read &lt;x&gt;'), usrN);
    ok('nav: Installed programs not found → muted with what was looked for', insN.includes('cp-nav-muted') && insN.includes('>not found<') && insN.includes('No Uninstall keys were found in SOFTWARE.'), insN);
    const H0 = navH();
    const iUsb = H0.indexOf('art:usb_device'), iPl = H0.indexOf('Places — Where has it been?'), iWifi = H0.indexOf('art:wifi_network'), iAb = H0.indexOf('About this computer'), iSys = H0.indexOf('art:system_info'), iUsr = H0.indexOf('art:os_account'), iIns = H0.indexOf('art:installed_program');
    ok('nav: USB under Activity, Wi-Fi under Places, Windows/Users/Installed under About', iUsb > 0 && iUsb < iPl && iPl < iWifi && iWifi < iAb && iAb < iSys && iSys < iUsr && iUsr < iIns, [iUsb, iPl, iWifi, iAb, iSys, iUsr, iIns]);
    ok('nav: still-to-come Activity items stay disabled', /data-cp-nav="logons"[^>]*disabled/.test(H0.replace(/\s+/g, ' ')) && !/data-cp-nav="web"/.test(H0) && H0.includes('cp-soon'));
    const logonsN = (/<button[^>]*data-cp-nav="logons"[\s\S]*?<\/button>/.exec(H0) || [''])[0];
    ok('nav: Sign-ins says event logs are not read in this version and points to Users', logonsN.includes('Sign-in events come from the Windows event logs') && logonsN.includes('are under Users') && !H0.includes('comes next'), logonsN);
    ok('nav: Web history / Downloads are artifact views (not read in this fake summary → muted)', H0.includes('art:web_visit') && H0.includes('art:web_download') && H0.indexOf('art:web_visit') < H0.indexOf('art:web_download') && navItem('web_visit').includes('cp-nav-muted'), navItem('web_visit'));
    ok('nav: Programs run / Recent files / Recycle Bin are artifact views (not read in this fake summary → muted, not disabled)', ['program_run', 'recent_file', 'recycled_file'].every(k => H0.includes('art:' + k)) && !H0.includes('data-cp-nav="programs"') && H0.indexOf('art:program_run') < H0.indexOf('art:recent_file') && H0.indexOf('art:recent_file') < H0.indexOf('art:recycled_file') && H0.indexOf('art:recycled_file') < iUsb, [H0.indexOf('art:program_run'), H0.indexOf('art:recycled_file'), iUsb]);

    // ─── overview card ──────────────────────────────────────────────────
    console.log('overview card');
    await ui._paintMain(); await settle();
    const card = () => (main.querySelector('[data-cp-artcard="img_1"]') || {}).innerHTML || '';
    ok('card: heading + where Windows was found', card().includes('Windows artifacts (registry and related files)') && card().includes('Windows found on P1 (OS)') && card().includes('viper-artifacts 1.0.0'), card().slice(0, 300));
    ok('card: counts per kind', card().includes('2 devices') && card().includes('1 network') && card().includes('3 items'));
    ok('card: not found + error say why', card().includes('No Uninstall keys were found in SOFTWARE.') && card().includes('cp-err">SAM could not be read &lt;x&gt;'));
    ok('card: sources looked for, escaped', card().includes('Sources VIPER looked for (3)') && card().includes('Not found') && card().includes('Could not be read') && card().includes('Bad hive header &lt;hbin&gt;') && card().includes('changes not applied'));
    ok('card: open links + re-read', card().includes('data-cp-act="view" data-view="art:usb_device"') && card().includes('data-cp-act="a-read" data-reread="1"'));

    // ─── USB list ───────────────────────────────────────────────────────
    console.log('usb list');
    await click('view', { 'data-view': 'art:usb_device' });
    const M = () => main.innerHTML;
    ok('view: head with count + what it is built from', M().includes('🔌 USB devices') && M().includes('2 devices · built from SYSTEM, NTUSER.DAT and setupapi.dev.log') && M().includes('E01 · Drive A'), M().slice(0, 400));
    ok('view: re-read button', M().includes('data-cp-act="a-read" data-reread="1"'));
    ok('view: filter chips with counts', M().includes('data-cat="storage"') && M().includes('MTP / phone <span class="cp-acount">1</span>') && M().includes('Other <span class="cp-acount">0</span>'));
    ok('view: basis caveat', M().includes('registry and shortcut times (FILETIME) are UTC') && M().includes('VIPER does not decide what they mean'));
    const lc = lastCall('art-list');
    ok('list: asked for this kind, first page', lc && lc.kind === 'usb_device' && lc.cat === 'all' && lc.offset === 0 && lc.limit === 200 && lc.imageId === 'img_1', lc);
    ok('list: values escaped as stored', rowsH().includes('Syn &lt;Stick&gt;') && rowsH().includes('SER&lt;1&gt;&amp;X') && !rowsH().includes('<Stick>'));
    ok('list: local time marked local, UTC marked UTC', rowsH().includes('2025-01-02 03:04:05 (local)') && rowsH().includes('2025-02-03 04:05:06 UTC'));
    ok('list: raw kept when not a date', rowsH().includes('raw 0xFFFF') && rowsH().includes('not read as a date'));
    ok('list: missing value says no value', rowsH().includes('mp-novalue">no value'));
    ok('list: footer', (main.querySelector('[data-cp-afoot]') || {}).textContent === '2 of 2 shown');
    ok('detail: prompt before a choice', detH().includes('Choose a row'));
    ok('dock: case-wide lookup slot', host.querySelector('[data-cp-dock]').innerHTML.includes('Also in this case') && host.querySelector('[data-cp-dock]').innerHTML.includes('Phone extractions are not searched') && host.querySelector('[data-cp-dock]').innerHTML.includes('Choose a row, or ⌕'));

    // ─── preview ────────────────────────────────────────────────────────
    console.log('preview');
    await click('a-sel', { 'data-rid': 'r_usb1' });
    ok('select: row marked', rowsH().includes('cp-row is-sel" data-cp-act="a-sel" data-rid="r_usb1"'));
    ok('preview: title + hive-changes chip', detH().includes('Syn &lt;Stick&gt;') && detH().includes('hive changes not applied') && !detH().includes('source deleted'));
    ok('preview: how VIPER built this row (field → source)', detH().includes('How VIPER built this row') && detH().includes('USBSTOR key name') && detH().includes('setupapi.dev.log line 12'));
    ok('preview: times with basis', detH().includes('2025-01-02 03:04:05 (local time, as stored)') && detH().includes('local time of the computer, as stored (not converted)') && detH().includes('2025-02-03 04:05:06 UTC') && detH().includes('raw 0x01DB7600AABBCCDD'));
    ok('preview: missing value + missing source say no value', /<th>User<\/th><td><span class="mp-novalue">no value<\/span><\/td>\s*<td><span class="mp-mono mp-break"><span class="mp-novalue">no value/.test(detH()));
    ok('preview: record notes', detH().includes('Two &lt;notes&gt; here'));
    ok('preview: raw registry key', detH().includes('Registry key (raw, read-only)') && detH().includes('SYSTEM · ControlSet001\\Enum\\USBSTOR\\Disk&amp;Ven_Syn') && detH().includes('key last written 2025-02-03 04:05:06 UTC') && detH().includes('REG_SZ'));
    ok('preview: raw log line', detH().includes('setupapi.dev.log (raw, read-only)') && detH().includes('line 12') && detH().includes('&gt;&gt;&gt;  [Device Install &lt;syn&gt;]'));
    ok('preview: open hive in File system', detH().includes('data-cp-act="a-openfs" data-id="20" >Open hive in File system'));
    ok('preview: provenance chip collapsed', detH().includes('E01 P1 …\\config\\SYSTEM') && !detH().includes('Copy path'));
    ok('preview: ⌕ beside plain values only', detH().includes('data-cp-act="a-look" data-v="SER&lt;1&gt;&amp;X"') && !detH().includes('data-v="Stored'));
    ok('lookup: started from the serial', lastCall('art-lookup') && lastCall('art-lookup').value === 'SER<1>&X' && lastCall('art-lookup').caseNumber === 'C-1');
    ok('dock: same record left out, other image listed', !dockH().includes('data-rid="r_usb1"') && dockH().includes('data-cp-act="a-goto" data-img="img_2" data-kind="usb_device" data-rid="r_b1"') && dockH().includes('USB devices · Syn Stick on &lt;B&gt;'), dockH());
    ok('dock: what was searched + skipped', dockH().includes('Searched 2 of 3 disk images.') && dockH().includes('Not searched: Drive C (file list not built).') && dockH().includes('same value in: Serial, Device'));

    await click('a-prov');
    ok('prov: expanded parts', detH().includes('cp-provx') && detH().includes('<th>Image</th><td>Drive A') && detH().includes('P1 · OS') && detH().includes('<th>Entry</th><td>77') && detH().includes('Also from') && detH().includes('viper-artifacts 1.0.0') && detH().includes('2026-03-05 00:00:00 UTC'));
    ok('prov: exact Copy path', detH().includes('data-cp-act="copy" data-v="P1 \\Windows\\System32\\config\\SYSTEM"'));
    await click('copy', { 'data-v': 'P1 \\Windows\\System32\\config\\SYSTEM' });
    ok('copy: exact path on the clipboard', clip[clip.length - 1] === 'P1 \\Windows\\System32\\config\\SYSTEM');
    await click('a-sel', { 'data-rid': 'r_usb2' });
    ok('prov: stays open; missing parts say no value', detH().includes('cp-provx') && /<th>Entry<\/th><td><span class="mp-novalue">no value/.test(detH()) && /<th>Read at<\/th><td><span class="mp-novalue">no value/.test(detH()));
    ok('preview: no entry → open in File system disabled', detH().includes('data-cp-act="a-openfs" data-id="" disabled'));
    ok('preview: key with no values', detH().includes('This key has no values.') && detH().includes('key last written <span class="mp-novalue">no value'));
    ok('lookup: no serial → device name not used, dock cleared', dockH().includes('Choose a row, or ⌕'));
    lookResult = (v) => ({ ok: true, value: v, results: [], skipped: [] });
    await click('a-look', { 'data-v': 'Syn Phone' });
    ok('lookup: exact value from ⌕', lastCall('art-lookup').value === 'Syn Phone' && dockH().includes('“Syn Phone”') && dockH().includes('No other record in this case has this exact value. Searched 3 of 3 disk images.'), dockH());
    lookResult = () => ({ ok: false, error: 'Lookup <failed>' });
    await click('a-look', { 'data-v': 'x' });
    ok('lookup: failure shown escaped', dockH().includes('Lookup &lt;failed&gt;'));
    lookResult = LOOK;
    await click('a-prov');

    // filters / sort / search / paging
    await click('a-cat', { 'data-cat': 'storage' });
    ok('filter: storage', lastCall('art-list').cat === 'storage' && rowsH().includes('Syn &lt;Stick&gt;') && !rowsH().includes('Syn Phone') && M().includes('class="is-on" data-cp-act="a-cat" data-cat="storage"'));
    await click('a-cat', { 'data-cat': 'other' });
    ok('filter: empty group says 0', rowsH().includes('0 devices in this group.'));
    await click('a-cat', { 'data-cat': 'all' });
    await change('[data-cp-asort]', 'time');
    ok('sort: by time, newest first', lastCall('art-list').sort === 'time' && lastCall('art-list').desc === true);
    await click('a-dir');
    ok('sort: reversed', lastCall('art-list').desc === false);
    await change('[data-cp-aq]', '  zzz  ');
    ok('search: trimmed, none', lastCall('art-list').q === 'zzz' && rowsH().includes('No devices contain “zzz”.'));
    await change('[data-cp-aq]', '');
    listCap = 1;
    await click('a-cat', { 'data-cat': 'all' });
    ok('paging: show more', rowsH().includes('Show more (1 left)') && (main.querySelector('[data-cp-afoot]') || {}).textContent === '1 of 2 shown');
    await click('a-more');
    ok('paging: next page appended', lastCall('art-list').offset === 1 && !rowsH().includes('Show more') && (main.querySelector('[data-cp-afoot]') || {}).textContent === '2 of 2 shown');
    listCap = null;

    // ─── marks (stable ids) ─────────────────────────────────────────────
    console.log('marks');
    await click('a-sel', { 'data-rid': 'r_usb1' });
    await click('a-flag', { 'data-rid': 'r_usb1' });
    ok('flag: keyed by stable id', m.isArtFlagged('img_1', 'r_usb1') && m.flagCount('img_1') === 1 && m.flaggedItems('img_1').length === 0 && m.artFlaggedItems('img_1').length === 1);
    const doc = JSON.parse(ls.get('viperComputerParserFlags'))['C-1']['img_1'];
    ok('flag: stored as a:<rid> with a copy of the record', doc.flagged[0] === 'a:r_usb1' && doc.items['a:r_usb1'].title === 'Syn <Stick>' && doc.items['a:r_usb1'].prov.fullPath === SYSTEM && !!doc.items['a:r_usb1'].listedAt && !('raw' in doc.items['a:r_usb1']));
    ok('flag: row + preview repainted', rowsH().includes('cp-ib is-on" data-cp-act="a-flag" data-rid="r_usb1"') && detH().includes('⚑ Remove your flag'));
    ok('flag: nav ⚑ total', /⚑ Flagged[\s\S]*?>1</.test(navH()));
    await click('a-note', { 'data-rid': 'r_usb1' });
    const modal = ui._modal;
    ok('note: dialog names the record', modal && modal.innerHTML.includes('USB devices · Syn &lt;Stick&gt;'));
    modal.querySelector('[data-cp-notetext]').value = '  seen <here>  ';
    modal._ls.click[0]({ target: { closest: () => ({ getAttribute: () => 'save' }) } });
    await settle();
    ok('note: saved on the record', m.artNoteOf('img_1', 'r_usb1') === 'seen <here>' && m.noteCount('img_1') === 1 && m.notedItems('img_1').length === 0 && m.artNotedItems('img_1').length === 1);
    ok('note: shown escaped in preview', detH().includes('Your note: seen &lt;here&gt;'));

    // ─── Wi-Fi + key material ───────────────────────────────────────────
    console.log('wi-fi');
    await click('view', { 'data-view': 'art:wifi_network' });
    ok('wifi: head', M().includes('📶 Wi-Fi networks') && M().includes('1 network · built from the WLAN profile files and SOFTWARE (NetworkList)'));
    ok('wifi: local time', rowsH().includes('2025-05-05 10:00:00 (local)'));
    await click('a-sel', { 'data-rid': 'r_wifi1' });
    ok('wifi: key hidden, reveal button', detH().includes('Stored · hidden') && detH().includes('data-cp-act="a-secret" data-rid="r_wifi1"') && detH().includes('Reveal key material (logged)') && !detH().includes('SECRETKEY'));
    ok('wifi: deleted source chip + open source', detH().includes('source deleted') && detH().includes('Open source in File system'));
    ok('wifi: lookup by network name', lastCall('art-lookup').value === 'Home<Net>');
    confirmAnswer = false;
    await click('a-secret', { 'data-rid': 'r_wifi1' });
    ok('secret: cancelled → not read', count('art-secret') === 0 && !detH().includes('SECRETKEY'));
    confirmAnswer = true;
    await click('a-secret', { 'data-rid': 'r_wifi1' });
    ok('secret: confirm says logged, as stored, not decrypted (title escaped)', globalThis._confirm.msg.includes('Home&lt;Net&gt;') && globalThis._confirm.msg.includes('VIPER does not decrypt') && globalThis._confirm.msg.includes('audit log') && globalThis._confirm.o.okText === 'Reveal (logged)');
    ok('secret: read through the logged call', lastCall('art-secret') && lastCall('art-secret').rid === 'r_wifi1' && lastCall('art-secret').caseNumber === 'C-1');
    ok('secret: shown escaped, with who + when', detH().includes('cp-asecret') && detH().includes('01000000D08C9DDF&lt;SECRETKEY&gt;') && detH().includes('Revealed by tester at 2026-03-06 00:00:00 UTC'));
    const stored = [...ls.values(), ...sess.values()].join('\n');
    ok('secret: never kept in storage', !stored.includes('SECRETKEY'));
    await click('a-hide');
    ok('secret: hide', !detH().includes('SECRETKEY') && detH().includes('Reveal key material (logged)'));
    await click('a-secret', { 'data-rid': 'r_wifi1' });
    await click('view', { 'data-view': 'art:usb_device' });
    await click('view', { 'data-view': 'art:wifi_network' });
    await click('a-sel', { 'data-rid': 'r_wifi1' });
    ok('secret: gone after leaving the view', !detH().includes('SECRETKEY'));
    secretResult = () => ({ ok: false, error: 'No key <stored>' });
    toasts.length = 0;
    await click('a-secret', { 'data-rid': 'r_wifi1' });
    ok('secret: failure toast', toasts.some(t => t.t === 'error' && t.m === 'No key &lt;stored&gt;'), toasts);

    // system info (no filters) + kind states
    await click('view', { 'data-view': 'art:system_info' });
    ok('windows: list without filter chips', M().includes('🖥️ Windows') && !M().includes('data-cp-act="a-cat"') && rowsH().includes('Windows 10 Pro') && rowsH().includes('2020-09-13 12:26:40 UTC'));
    await click('view', { 'data-view': 'art:installed_program' });
    ok('installed: not found says what was looked for + sources', M().includes('No Uninstall keys were found in SOFTWARE.') && !M().includes('data-cp-arows'));
    await click('view', { 'data-view': 'art:os_account' });
    ok('users: read error + sources open + re-read', M().includes('cp-errbox">SAM could not be read &lt;x&gt;') && M().includes('<details class="cp-asrc" open>') && M().includes('\\Windows\\System32\\config\\SAM') && M().includes('data-cp-act="a-read" data-reread="1"'));
    ok('users: muted nav item stays visible while open', navItem('os_account').includes('is-active'));

    // ─── your marks view + push ─────────────────────────────────────────
    console.log('marks view + push');
    m.toggleFlag('img_1', { id: 20, vol: 1, parent: 5, name: 'SYSTEM', path: SYSTEM, allocated: true, size: 4096, entryRef: '77' });
    await click('view', { 'data-view': 'flagged' });
    const am = () => (main.querySelector('[data-cp-artmarks]') || {}).innerHTML || '';
    ok('marks: totals include records', M().includes('2 entries') && M().includes('<div class="cp-sec">Files and folders</div>') && M().includes('data-cp-act="fs-push" >'), M().slice(0, 600));
    ok('marks: records listed', am().includes('Windows artifacts') && am().includes('USB devices') && am().includes('Syn &lt;Stick&gt;') && am().includes('P1 \\Windows\\System32\\config\\SYSTEM') && am().includes('seen &lt;here&gt;') && am().includes('data-cp-act="a-goto" data-img="img_1" data-kind="usb_device" data-rid="r_usb1"'));
    await click('view', { 'data-view': 'notes' });
    ok('notes view: record only; no "no notes" text', am().includes('Syn &lt;Stick&gt;') && M().includes('1 entry') && !M().includes('You have not written a note'));
    m.toggleFlag('img_1', { id: 20 });
    await click('view', { 'data-view': 'flagged' });
    ok('marks: only records → no files table, push still on', !M().includes('cp-sec">Files and folders') && !M().includes('You have not flagged any entry') && M().includes('data-cp-act="fs-push" >') && am().includes('Syn &lt;Stick&gt;'));

    let pushed = null;
    globalThis.WarrantFlags = { pushToEvidence: async (o) => {
        pushed = o;
        const r = await o.resolveFlags();
        pushed.res = r; pushed.secs = o.getSectionConfigs(null, r); pushed.subj = o.getSubjectInfo(); pushed.bundle = await o.prepareBundle();
        return { success: true };
    } };
    await click('fs-push');
    ok('push: confirm counts the record', globalThis._confirm && /Push 1 flagged/.test(globalThis._confirm.msg), globalThis._confirm && globalThis._confirm.msg);
    ok('push: flagged split files / records', pushed && pushed.res.files.length === 0 && pushed.res.records.length === 1);
    ok('push: only the records section', pushed && pushed.secs.length === 1 && pushed.secs[0].id === 'records' && pushed.secs[0].title === 'Windows artifacts (registry and related files)' && pushed.secs[0].columns.some(c => c.field === 'locator'));
    const rr = pushed && pushed.res.records[0];
    ok('push: record row as stored', rr && rr.kind === 'USB device' && rr.record === 'Syn <Stick>' && rr.details.includes('Serial: SER<1>&X') && rr.note === 'seen <here>', rr);
    ok('push: times keep their basis', rr && rr.times.includes('First connected: 2025-01-02 03:04:05 (local time of the computer, as stored)') && rr.times.includes('Last connected: 2025-02-03 04:05:06 UTC'));
    ok('push: source, locator, parser', rr && rr.source.startsWith('P1 \\Windows\\System32\\config\\SYSTEM; also \\Windows\\INF\\setupapi.dev.log') && rr.source.includes('transaction logs that were not applied') && rr.locator === 'ControlSet001\\Enum\\USBSTOR\\Disk&Ven_Syn' && rr.parser.startsWith('viper-artifacts 1.0.0'));
    ok('push: re-read by stable id', lastCall('art-get') && lastCall('art-get').rids.includes('r_usb1'));
    ok('push: subject states artifact time basis; only you flag', pushed && pushed.subj.Times.includes('registry FILETIMEs are UTC') && /VIPER does not flag anything/.test(pushed.subj.Flags));
    goneRids.add('r_usb1');
    const gone = await m._artReportRows('img_1', ['a:r_usb1'], m._flagsDoc('img_1'));
    ok('report: record gone after a re-read → kept copy, said so', gone[0].record === 'Syn <Stick> (as listed when you marked it; not in the current read)' && gone[0].details.includes('Serial: SER<1>&X') && gone[0].note === 'seen <here>');

    // goto a gone record
    await click('a-goto', { 'data-img': 'img_1', 'data-kind': 'usb_device', 'data-rid': 'r_usb1' });
    ok('goto: art view, gone record explained', ui.st.view === 'art:usb_device' && detH().includes('This record is not in the current read of this image'), detH());
    goneRids.clear();
    await click('a-goto', { 'data-img': 'img_1', 'data-kind': 'usb_device', 'data-rid': 'r_usb2' });
    ok('goto: record selected', detH().includes('Syn Phone') && rowsH().includes('is-sel" data-cp-act="a-sel" data-rid="r_usb2"'));
    await click('a-goto', { 'data-img': 'img_9', 'data-kind': 'usb_device', 'data-rid': 'x' });
    ok('goto: unknown image ignored', ui.st.imageId === 'img_1');

    // open the source in the File system
    await click('a-sel', { 'data-rid': 'r_usb1' });
    ui._aS.rec = Object.assign({}, ui._aS.rec, { links: [{ label: 'Open $R in <File system>', entryId: 21 }, { label: 'no id', entryId: null }] });
    ui._aPaintDetail();
    ok('preview: extra links → Open-in-File-system buttons (escaped; no id → left out)', detH().includes('data-cp-act="a-openfs" data-id="21">Open $R in &lt;File system&gt;</button>') && !detH().includes('no id'), detH().slice(-900));
    await click('a-openfs', { 'data-id': '20' });
    const T = ui._fs('img_1');
    ok('open in File system: folder + entry', ui.st.view === 'fs' && T.folder === 5 && T.sel === 20 && lastCall('fs-file').entryId === 20, { v: ui.st.view, f: T.folder, s: T.sel });

    // goto another image from the lookup dock
    await click('a-goto', { 'data-img': 'img_2', 'data-kind': 'usb_device', 'data-rid': 'r_b1' });
    ok('goto other image: switched + record shown', ui.st.imageId === 'img_2' && ui.st.view === 'art:usb_device' && detH().includes('Syn Stick on &lt;B&gt;') && M().includes('E01 · Drive B'));
    ui.st.imageId = 'img_1'; ui.st.view = 'art:usb_device';
    ui._paintNav(); await ui._paintMain(); await settle();

    // ─── reads: progress, stop, re-read, toasts ─────────────────────────
    console.log('reads');
    artJobNow.img_1 = { jobId: 'aj_9', progress: null };
    fire('e01-artifacts-progress', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'aj_9', phase: 'artifacts', step: 2, steps: 5, what: 'SYSTEM', vol: 1 });
    await settle();
    ok('progress: nav shows …', navItem('usb_device').includes('<span class="mp-count">…</span>'));
    ok('progress: list kept, step + Stop shown, no re-read', M().includes('Reading: step 2 of 5 (SYSTEM, P1)') && M().includes('data-cp-act="a-stop"') && !M().includes('data-reread') && M().includes('data-cp-arows'), M().slice(0, 500));
    const nSum = count('art-summary');
    fire('e01-artifacts-progress', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'aj_9', phase: 'artifacts', step: 3, steps: 5, what: 'SOFTWARE', vol: 1 });
    await settle();
    ok('progress: later steps only update the text', count('art-summary') === nSum && main.querySelector('[data-cp-aprog]').textContent === 'Reading: step 3 of 5 (SOFTWARE, P1)');
    fire('e01-artifacts-progress', { caseNumber: 'OTHER', imageId: 'img_1', jobId: 'aj_9', step: 4, steps: 5 });
    await settle();
    ok('progress: other case ignored', m.artJob('img_1').p.step === 3);
    await click('a-stop');
    ok('stop: cancels the job', lastCall('job-cancel') && lastCall('job-cancel').jobId === 'aj_9');
    artJobNow.img_1 = null;
    toasts.length = 0;
    fire('e01-artifacts-done', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'aj_9', result: 'stopped' });
    await settle();
    ok('stopped: info toast, earlier records kept', toasts.some(t => t.t === 'info' && t.m.includes('was stopped')) && M().includes('data-reread="1"') && !M().includes('a-stop'));

    confirmAnswer = false;
    await click('a-read', { 'data-reread': '1' });
    ok('re-read: cancelled → nothing started', count('art-start') === 0);
    confirmAnswer = true;
    await click('a-read', { 'data-reread': '1' });
    ok('re-read: confirm says marks stay', globalThis._confirm.msg.includes('Your flags and notes stay with their records') && globalThis._confirm.o.okText === 'Re-read');
    const st1 = lastCall('art-start');
    ok('re-read: started with reread', st1 && st1.reread === true && st1.imageId === 'img_1' && m.artJob('img_1') && m.artJob('img_1').mine === true);
    ok('re-read: view shows it is reading', M().includes('data-cp-act="a-stop"'));
    const jid = m.artJob('img_1').jobId;
    artJobNow.img_1 = null;
    toasts.length = 0;
    fire('e01-artifacts-done', { caseNumber: 'C-1', imageId: 'img_1', jobId: jid, result: 'done', summary: { windows: [{ vol: 1 }], counts: { usb_device: { all: 2 }, wifi_network: { all: 1 } } } });
    await settle();
    ok('done (started here): success toast with counts', toasts.some(t => t.t === 'success' && t.m === 'Windows artifacts read: 2 usb devices, 1 wi-fi networks.'), toasts);
    ok('done: list back', rowsH().includes('Syn &lt;Stick&gt;') && !M().includes('a-stop'));
    toasts.length = 0;
    fire('e01-artifacts-done', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'aj_x', result: 'done', summary: { windows: [{ vol: 1 }], counts: {} } });
    fire('e01-artifacts-done', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'aj_y', result: 'already_read' });
    await settle();
    ok('done (not started here) / already read: no toast', toasts.length === 0, toasts);
    fire('e01-artifacts-done', { caseNumber: 'C-1', imageId: 'img_2', jobId: 'aj_z', result: 'error', error: 'Disk <gone>' });
    await settle();
    ok('error on another image: toast names the image', toasts.some(t => t.t === 'error' && t.m === 'Drive B: Windows artifacts could not be read: Disk &lt;gone&gt;'), toasts);

    // auto-start already covered at init (img_3)

    // file list rebuilt → artifacts wait for it, then refresh
    const nS2 = count('art-summary');
    fsIndexJob.img_1 = 'ij_1';
    fire('e01-index-progress', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'ij_1', phase: 'start' });
    await settle();
    ok('index start: summary asked again, view waits', count('art-summary') > nS2 && M().includes('The file list is being built.') && navItem('usb_device').includes('…'), [count('art-summary'), nS2, m.fsJobs('img_1')]);
    delete fsIndexJob.img_1;
    fire('e01-index-done', { caseNumber: 'C-1', imageId: 'img_1', jobId: 'ij_1', result: 'ready' });
    await settle();
    ok('index done: list back', rowsH().includes('Syn &lt;Stick&gt;'));

    // ─── web views: group switcher, empty browsers hidden, downloads ───
    console.log('web views');
    const WT = utcT(U(2025, 3, 4, 5, 6, 7), '13385000000000000');
    RECS.push(
        { rid: 'r_wv1', kind: 'web_visit', vol: 1, title: 'Page <one>', cat: 'chrome', seq: 1, cols: { title: 'Page <one>', url: 'https://example.com/a?b=<c>', time: WT, browser: 'Chrome', profile: 'Default', user: 'alice' },
            fields: [{ label: 'URL', value: 'https://example.com/a?b=<c>', src: 'urls.url' }], raw: [], prov: PROV({ recordLocator: 'visits id 1' }), notes: [], hasSecret: false },
        { rid: 'r_wv2', kind: 'web_visit', vol: 1, title: 'Page two', cat: 'firefox', seq: 2, cols: { title: 'Page two', url: 'https://example.org/', time: WT, browser: 'Firefox', profile: 'abc.default', user: 'alice' },
            fields: [], raw: [], prov: PROV({ recordLocator: 'moz_historyvisits id 1' }), notes: [], hasSecret: false },
        { rid: 'r_ws1', kind: 'web_search', vol: 1, title: 'syn term', cat: 'chrome', seq: 1, cols: { term: 'syn term', url: 'https://search.example/?q=syn', time: WT, browser: 'Chrome', profile: 'Default', user: 'alice' },
            fields: [], raw: [], prov: PROV({ recordLocator: 'keyword_search_terms url_id 9' }), notes: [], hasSecret: false },
        { rid: 'r_wd1', kind: 'web_download', vol: 1, title: 'file<1>.zip', cat: 'chrome', seq: 1, cols: { name: 'file<1>.zip', url: 'https://example.com/f.zip', path: 'C:\\Users\\alice\\Downloads\\file<1>.zip', time: WT, size: '1234', onImage: 'Found <here>', browser: 'Chrome', user: 'alice' },
            fields: [], raw: [], prov: PROV({ recordLocator: 'downloads id 1' }), notes: [], hasSecret: false });
    const WEB_SUM = SUM_READ();
    Object.assign(WEB_SUM.kinds, { web_visit: { state: 'read', count: 2 }, web_search: { state: 'read', count: 1 }, web_bookmark: { state: 'read', count: 0 }, web_download: { state: 'read', count: 1 } });
    Object.assign(WEB_SUM.counts, { web_visit: { all: 2, chrome: 1, firefox: 1 }, web_search: { all: 1, chrome: 1 }, web_bookmark: { all: 0 }, web_download: { all: 1, chrome: 1 } });
    artSums.img_1 = { ok: true, result: WEB_SUM };
    await ui._aRefresh('img_1'); ui._paintNav(); await settle();
    await click('view', { 'data-view': 'art:web_visit' });
    const grp = (/<div class="mp-seg cp-agroup">[\s\S]*?<\/div>/.exec(M()) || [''])[0];
    ok('web: group switcher with counts, visits on', grp.includes('class="is-on" data-cp-act="view" data-view="art:web_visit">Visits <span class="cp-acount">2</span>')
        && grp.includes('data-view="art:web_search">Searches <span class="cp-acount">1</span>') && grp.includes('data-view="art:web_bookmark">Bookmarks <span class="cp-acount">0</span>'), grp);
    ok('web: only browsers with records get a filter', M().includes('data-cat="chrome"') && M().includes('data-cat="firefox"') && !M().includes('data-cat="edge"') && !M().includes('data-cat="opera"'));
    ok('web: rows escaped, both browsers', rowsH().includes('Page &lt;one&gt;') && rowsH().includes('Page two') && !rowsH().includes('<one>'), rowsH().slice(0, 300));
    await click('view', { 'data-view': 'art:web_search' });
    ok('web: switch to searches', M().includes('class="is-on" data-cp-act="view" data-view="art:web_search"') && rowsH().includes('syn term') && !M().includes('data-cat="firefox"'));
    await click('view', { 'data-view': 'art:web_download' });
    ok('web: downloads have no group switcher, saved-file column shown', !M().includes('cp-agroup') && M().includes('Saved file on the image') && rowsH().includes('Found &lt;here&gt;') && rowsH().includes('file&lt;1&gt;.zip'), M().slice(0, 400));
    ok('web: nav counts', navItem('web_visit').includes('<span class="mp-count">2</span>') && navItem('web_download').includes('<span class="mp-count">1</span>'), [navItem('web_visit'), navItem('web_download')]);
    // cookies: value hidden, reveal says "value", confirm is the generic (not Wi-Fi) text
    RECS.push({ rid: 'r_ck1', kind: 'web_cookie', vol: 1, title: 'sid · .example<x>.com', cat: 'chrome', seq: 1,
        cols: { host: '.example<x>.com', name: 'sid', path: '/', time: WT, expires: WT, last: null, browser: 'Chrome', profile: 'Default', user: 'alice' },
        fields: [{ label: 'Host', value: '.example<x>.com', src: 'Network\\Cookies › cookies rowid 1 › host_key' },
            { label: 'Value', value: 'Stored · hidden', src: 'Network\\Cookies › cookies rowid 1 › value', secret: true, reveal: 'value', note: 'Stored unencrypted.' }],
        raw: [], prov: PROV({ recordLocator: 'cookies rowid 1' }), notes: [], hasSecret: true });
    Object.assign(WEB_SUM.kinds, { web_cookie: { state: 'read', count: 1 }, web_autofill: { state: 'read', count: 0 } });
    Object.assign(WEB_SUM.counts, { web_cookie: { all: 1, chrome: 1 }, web_autofill: { all: 0 } });
    await ui._aRefresh('img_1'); ui._paintNav(); await settle();
    await click('view', { 'data-view': 'art:web_cookie' });
    const grp2 = (/<div class="mp-seg cp-agroup">[\s\S]*?<\/div>/.exec(M()) || [''])[0];
    ok('cookies: in the web group with Form data', grp2.includes('class="is-on" data-cp-act="view" data-view="art:web_cookie">Cookies <span class="cp-acount">1</span>') && grp2.includes('data-view="art:web_autofill">Form data <span class="cp-acount">0</span>'), grp2);
    ok('cookies: row escaped, no value column', rowsH().includes('.example&lt;x&gt;.com') && rowsH().includes('Cookie name') && !rowsH().includes('Stored · hidden'), rowsH());
    await click('a-sel', { 'data-rid': 'r_ck1' });
    ok('cookies: value hidden, reveal button says value', detH().includes('Reveal value (logged)') && !detH().includes('Reveal key material') && detH().includes('data-cp-act="a-secret" data-rid="r_ck1"'));
    secretResult = (a) => ({ ok: true, rid: a.rid, text: 'COOKIE<VAL>', kind: 'web_cookie', by: 'tester', at: '2026-03-06T00:00:00Z' });
    confirmAnswer = true;
    await click('a-secret', { 'data-rid': 'r_ck1' });
    ok('cookies: generic confirm (stored value, not decrypted, value not logged)', globalThis._confirm.msg.includes('Reveal the stored value for') && globalThis._confirm.msg.includes('sid · .example&lt;x&gt;.com') && globalThis._confirm.msg.includes('does not decrypt') && globalThis._confirm.msg.includes('(not the value)') && !globalThis._confirm.msg.includes('key material'), globalThis._confirm.msg);
    ok('cookies: revealed escaped through the logged call', lastCall('art-secret').rid === 'r_ck1' && detH().includes('COOKIE&lt;VAL&gt;'));
    secretResult = () => ({ ok: false });
    toasts.length = 0;
    await click('a-hide');
    await click('a-secret', { 'data-rid': 'r_ck1' });
    ok('cookies: generic failure toast', toasts.some(t => t.t === 'error' && t.m === 'The stored value could not be read.'), toasts);
    RECS.pop();
    artSums.img_1 = { ok: true, result: SUM_READ() };
    ui.st.view = 'art:usb_device';
    await ui._aRefresh('img_1'); ui._paintNav(); await ui._paintMain(); await settle();

    // ─── states ─────────────────────────────────────────────────────────
    console.log('states');
    const setSum = async (s, view) => { artSums.img_1 = s; ui.st.view = view; await ui._aRefresh('img_1'); await ui._paintMain(); await settle(); };
    const PART = SUM_READ({ sources: SUM_READ().sources.concat([{ vol: 1, name: 'NTUSER.DAT', path: '\\Users\\a\\NTUSER.DAT', user: 'a', kinds: ['usb_device'], status: 'error', reason: 'Truncated <hive>' }]) });
    await setSum({ ok: true, result: PART }, 'overview');
    ok('partial: card count + "1 source could not be read", sources details open', card().includes('2 devices <span class="cp-err">· 1 source could not be read</span>') && /<details class="cp-asrc" open>/.test(card()) && card().includes('Truncated &lt;hive&gt;'), card().slice(0, 1500));
    ok('partial: kinds with no error source get no note', !card().includes('3 items <span class="cp-err">'));
    await setSum({ ok: true, result: PART }, 'art:usb_device');
    ok('partial: list says which sources failed, records still listed', M().includes('cp-apartial">1 source for this list could not be read; the records below are from the sources that could.') && M().includes('Truncated &lt;hive&gt;') && M().includes('NTUSER.DAT (a)') && !M().includes('Bad hive header') && rowsH().includes('Syn &lt;Stick&gt;'), M().slice(0, 800));
    await setSum({ ok: true, result: SUM_READ() }, 'art:usb_device');
    ok('partial: no caveat when every source for the list was read', !M().includes('cp-apartial'));
    const NW = { state: 'done', at: '2026-03-05T00:00:00Z', windows: [], sources: [], parser: { name: 'viper-artifacts', version: '1.0.0' }, counts: {},
        kinds: Object.fromEntries(['usb_device', 'wifi_network', 'os_account', 'installed_program', 'system_info'].map(k => [k, { state: 'no_windows', count: 0, reason: 'No Windows folder was found on this image.' }])) };
    await setSum({ ok: true, result: NW }, 'overview');
    ok('no Windows: artifact nav items hidden, Places + Activity groups gone (Sign-ins hidden too)', !navH().includes('data-view="art:') && !navH().includes('Places — Where has it been?') && !navH().includes('Activity — What did they do?') && !navH().includes('data-cp-nav="logons"'), navH().slice(0, 200));
    ok('no Windows: card says so', card().includes('No Windows folder (\\Windows\\System32) was found on any partition VIPER could read') && card().includes('data-reread="1"'));
    const OLD = Object.assign({}, NW, { windows: [{ vol: 1, label: 'OS' }], counts: { usb_device: { all: 1, storage: 1 } }, kinds: { usb_device: { state: 'read', count: 1, reason: null, problems: [] } } });
    await setSum({ ok: true, result: OLD }, 'overview');
    ok('older read: a part it did not read → muted "not read", says to re-read', navItem('program_run').includes('cp-nav-muted') && navItem('program_run').includes('>not read<') && navItem('program_run').includes('earlier version of VIPER') && navItem('usb_device').includes('<span class="mp-count">1</span>'), navItem('program_run'));
    await setSum({ ok: true, result: NW }, 'overview');
    await setSum({ ok: true, result: NW }, 'art:usb_device');
    ok('no Windows: open view explains + item shown muted while open', M().includes('VIPER looked for \\Windows\\System32 on every partition') && navItem('usb_device').includes('cp-nav-muted'));
    await setSum({ ok: true, result: null }, 'art:usb_device');
    ok('no file list: says build first', M().includes('has not been built yet') && M().includes('data-cp-act="view" data-view="fs"') && navItem('wifi_network').includes('Build the file list first'));
    await setSum({ ok: false, error: 'Index <locked>' }, 'art:usb_device');
    ok('error: shown escaped', M().includes('cp-errbox">Index &lt;locked&gt;') && navItem('usb_device').includes('cp-nav-muted'), [M().slice(0, 300)]);
    const nSt = count('art-start');
    await setSum({ ok: true, result: { state: 'stopped', error: 'cut <short>', windows: [], sources: [], kinds: {}, counts: {} } }, 'art:usb_device');
    ok('unread (stopped): read button, reason, no auto-start', M().includes('Not read yet. The last read did not finish: cut &lt;short&gt;') && M().includes('data-cp-act="a-read">Read Windows artifacts') && count('art-start') === nSt);
    await click('a-read');
    ok('read: started without re-read', count('art-start') === nSt + 1 && lastCall('art-start').reread === false);
    artJobNow.img_1 = null;
    await setSum({ ok: true, result: SUM_READ({ state: 'failed', error: 'Out <of> memory' }) }, 'art:usb_device');
    ok('failed with earlier records: banner + list', M().includes('The last read did not finish: Out &lt;of&gt; memory') && M().includes('from the read before it') && rowsH().includes('Syn &lt;Stick&gt;'));

    // ─── static helpers ─────────────────────────────────────────────────
    console.log('helpers');
    ok('artTimeText: utc / local / raw', ComputerParserModule.artTimeText(LAST) === '2025-02-03 04:05:06 UTC' && ComputerParserModule.artTimeText(FIRST) === '2025-01-02 03:04:05 (local time of the computer, as stored)'
        && ComputerParserModule.artTimeText({ raw: '0xFF', basis: 'utc', ms: null }) === 'raw value 0xFF (not read as a date)' && ComputerParserModule.artTimeText(null) === '');
    const snap = ComputerParserModule.artSnap(RECS[2]);
    ok('artSnap: no raw, no key material', !('raw' in snap) && !JSON.stringify(snap).includes('SECRETKEY') && snap.fields[1].value === 'Stored · hidden');
    ok('helpers exported', ART_UI.artHelpers && ART_UI.artHelpers.NAV.wifi === 'wifi_network' && ART_UI.artHelpers.NAV.recycle === 'recycled_file' && ART_UI.artHelpers.NAV.web === 'web_visit' && ART_UI.artHelpers.NAV.downloads === 'web_download' && Object.keys(ART_UI.artHelpers.KIND).length === 14);
    const PRK = ART_UI.artHelpers && ART_UI.artHelpers.KIND.program_run;
    ok('programs run: UserAssist + Prefetch filters; built-from and note mention Prefetch', PRK && JSON.stringify(PRK.cats) === JSON.stringify([['all', 'All'], ['userassist', 'UserAssist'], ['prefetch', 'Prefetch']])
        && /Prefetch/.test(PRK.from) && /Prefetch files are per computer/.test(PRK.note) && PRK.cols[0][1] === 'Program', PRK && [PRK.cats, PRK.from]);

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
