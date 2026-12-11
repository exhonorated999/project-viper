/**
 * Settings › Language packs page script — wiring only. Runs the script in a
 * vm with a tiny fake DOM and a fake electronAPI (no Electron, no packs).
 * Run: node modules\translation\__tests__\language-packs-settings.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

const SRC = fs.readFileSync(path.join(__dirname, '..', 'language-packs-settings.js'), 'utf8');

function makeEnv(listReply, overrides) {
    const calls = [];
    const store = {};
    const toasts = [];
    let progressCb = null;
    const mountEl = {
        innerHTML: '',
        listeners: {},
        addEventListener(t, f) { this.listeners[t] = f; },
        contains() { return true; },
        querySelector(sel) { return this.innerHTML.includes(sel.replace(/^\[|\]$/g, '').replace(/="(.*)"$/, '="$1"')) ? {} : null; },
    };
    const reply = () => JSON.parse(JSON.stringify(typeof listReply === 'function' ? listReply() : listReply));
    const api = Object.assign({
        translationPacksList: async () => { calls.push(['list']); return reply(); },
        translationPackInstallFile: async (o) => { calls.push(['install', o]); return { ok: true, message: 'Installed <b>x</b>' }; },
        translationPackReimport: async (k) => { calls.push(['reimport', k]); return { ok: true }; },
        translationPackDownload: async (k) => { calls.push(['download', k]); return { ok: false, code: 'OFFLINE', error: 'Could not reach the download server.', hint: 'No internet connection. Use "Install from file…" with zh-hant-en-2.0.vlpack.', url: 'https://example.invalid/x' }; },
        translationPackDownloadCancel: async (k) => { calls.push(['cancel', k]); return { ok: true }; },
        translationPackRemove: async (k) => { calls.push(['remove', k]); return { ok: true, message: 'Removed.' }; },
        translationPackRestore: async (k) => { calls.push(['restore', k]); return { ok: true }; },
        translationPackOpenFolder: async () => { calls.push(['open']); return { ok: true }; },
        translationPackOpenDownloadPage: async () => { calls.push(['open-page']); return { ok: true, url: 'https://example.invalid/x' }; },
        translationPackLicense: async (k) => { calls.push(['licence', k]); return { ok: true, key: k, displayName: 'Engine', license: 'MPL <2.0>', notice: '' }; },
        translationPackTest: async (k) => { calls.push(['test', k]); return { ok: true, input: '你好', output: 'Hello', ms: 5, netAttempts: 0 }; },
        translationSetEnabled: async (v) => { calls.push(['enabled', v]); return { ok: true }; },
        onTranslationPackProgress: (cb) => { progressCb = cb; return () => {}; },
    }, overrides || {});
    const window = {
        electronAPI: api,
        viperToast: (m, k) => toasts.push([m, k]),
        viperConfirm: async () => true,
        confirm: () => true,
    };
    const document = { readyState: 'complete', addEventListener() {}, getElementById: (id) => (id === 'languagePacksMount' ? mountEl : null) };
    const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    const ctx = { window, document, localStorage, console: { log() {} }, setTimeout, Date };
    vm.createContext(ctx);
    vm.runInContext(SRC, ctx, { filename: 'language-packs-settings.js' });
    return { ctx, window, mountEl, calls, store, toasts, progress: (m) => progressCb && progressCb(m), mod: window.ViperLanguagePacksSettings };
}

const tick = () => new Promise(r => setTimeout(r, 5));

const BASE = {
    ok: true, rootDir: 'X', downloading: [], canTest: false,
    engine: { id: 'bergamot-wasm', version: '0.6.0', name: 'Bergamot translator', license: 'MPL-2.0' },
    summary: { installed: 1, ready: 1, disabled: 1, available: 1 },
    packs: [
        { key: 'zh-hans-en@2.0', packId: 'zh-hans-en', version: '2.0', displayName: 'Chinese (Simplified) → English', src: 'zh-Hans', tgt: 'en', source: 'bundled', status: 'verified', statusText: 'Verified', enabled: true, verified: true, sizeBytes: 48998853, canRemove: true, licenses: ['CC-BY-SA-4.0'] },
        { key: 'failed:1:1', packId: 'evil', version: '9', displayName: 'Evil <script>', src: 'xx', tgt: 'en', source: 'file', fileName: 'evil<1>.vlpack', status: 'unknown', statusText: 'Not on the list', reason: 'Disabled — not on the list of language packs this VIPER build accepts.', enabled: false, verified: false, canReimport: true, canDismiss: true },
    ],
    available: [
        { key: 'zh-hant-en@2.0', packId: 'zh-hant-en', version: '2.0', displayName: 'Chinese (Traditional) → English', src: 'zh-Hant', tgt: 'en', file: 'zh-hant-en-2.0.vlpack', sizeBytes: 37271803, bundled: false, url: 'https://example.invalid/zh-hant-en-2.0.vlpack' },
    ],
    catalog: [
        { key: 'vi-en@1.0', packId: 'vi-en', version: '1.0', displayName: 'Vietnamese → English', src: 'vi', tgt: 'en', modelVersion: '1.0', file: 'vi-en-1.0.vlpack', sizeBytes: 20971520, bundled: false },
        { key: 'zh-hant-en@2.0', packId: 'zh-hant-en', version: '2.0', displayName: 'Chinese (Traditional) → English', src: 'zh-Hant', tgt: 'en', modelVersion: '2.0', file: 'zh-hant-en-2.0.vlpack', sizeBytes: 37271803, bundled: false },
        { key: 'zh-hans-en@2.0', packId: 'zh-hans-en', version: '2.0', displayName: 'Chinese (Simplified) → English', src: 'zh-Hans', tgt: 'en', modelVersion: '2.0', file: 'zh-hans-en-2.0.vlpack', sizeBytes: 48998853, bundled: true },
    ],
    releasePage: 'https://example.invalid/releases/tag/language-packs',
};

(async () => {
    // ── mount + render ───────────────────────────────────────────
    const e = makeEnv(BASE);
    ok('exports', e.mod && typeof e.mod.mount === 'function' && typeof e.mod.isEnabled === 'function');
    await tick();
    const html = e.mountEl.innerHTML;
    ok('listed on mount', e.calls.some(c => c[0] === 'list'));
    ok('translation off by default', e.mod.isEnabled() === false && /Off — messages show in their original language only/.test(html));
    ok('toggle unchecked', /data-lp-toggle\s+>/.test(html) || (/data-lp-toggle/.test(html) && !/data-lp-toggle checked/.test(html)));
    ok('no case data note', /No case data leaves the device/.test(html));
    ok('not certified note', /not a certified translation/.test(html) && /qualified human translator/.test(html));
    ok('bundled shows Included with VIPER', /Included with VIPER/.test(html));
    ok('verified shown', /Verified/.test(html) && /SHA-256 matches the list built into VIPER/.test(html));
    ok('size shown', /46\.7 MB/.test(html));
    ok('disabled reason shown', /not on the list of language packs this VIPER build accepts/.test(html));
    ok('pack names escaped', /Evil &lt;script&gt;/.test(html) && !/Evil <script>/.test(html) && /evil&lt;1&gt;\.vlpack/.test(html));
    ok('failed row has Re-import + Dismiss', /data-lp-act="reimport" data-key="failed:1:1"/.test(html) && /data-lp-act="dismiss" data-key="failed:1:1"/.test(html));
    ok('available row has Download', /data-lp-act="download" data-key="zh-hant-en@2.0"/.test(html));
    // ── catalog ──────────────────────────────────────────────────
    const rowIdx = (k) => html.indexOf(`data-lp-row="${k}"`);
    ok('catalog lists every language', rowIdx('vi-en@1.0') > 0 && rowIdx('zh-hant-en@2.0') > 0 && rowIdx('zh-hans-en@2.0') > 0);
    ok('catalog: bundled first, then by name', rowIdx('zh-hans-en@2.0') < rowIdx('zh-hant-en@2.0') && rowIdx('zh-hant-en@2.0') < rowIdx('vi-en@1.0'));
    const viRow = html.slice(rowIdx('vi-en@1.0'), html.indexOf('</tr>', rowIdx('vi-en@1.0')));
    ok('not-installed row says Not installed', /Not installed/.test(viRow) && /20\.0 MB/.test(viRow) && /vi-en-1\.0\.vlpack/.test(viRow));
    ok('no Download unless in available list', !/data-lp-act="download" data-key="vi-en@1.0"/.test(html));
    const hansRow = html.slice(rowIdx('zh-hans-en@2.0'), html.indexOf('</tr>', rowIdx('zh-hans-en@2.0')));
    ok('bundled row: Included + Turn off (not Remove)', /Included with VIPER/.test(hansRow) && />Turn off</.test(hansRow) && !/>Remove</.test(hansRow));
    ok('catalog count + filter box', /data-lp-filter/.test(html) && /3 of 3/.test(html));
    ok('tiles: Languages = catalog size', /text-white">3</.test(html) && /Can download/.test(html));
    ok('failed pack under Other packs', /Other packs \(not used\)/.test(html) && html.indexOf('Other packs') < rowIdx('failed:1:1'));
    ok('Get packs for an offline computer enabled', /data-lp-act="open-download-page"\s+title/.test(html) && /Get packs for an offline computer/.test(html));
    ok('Install from file + Open pack folder', /Install from file…/.test(html) && /Open pack folder/.test(html));
    ok('USB note', /USB drive/.test(html));
    ok('What VIPER checks', /What VIPER checks/.test(html) && /hash file shipped beside the pack is ignored/.test(html));
    ok('Licences list has engine', /Licences/.test(html) && /data-lp-act="licence" data-key="engine"/.test(html));
    ok('no Test button unless canTest', !/data-lp-act="test"/.test(html));

    // ── toggle ───────────────────────────────────────────────────
    await e.mountEl.listeners.change({ target: { checked: true, hasAttribute: (a) => a === 'data-lp-toggle' } });
    ok('toggle on stored', e.store.viperTranslationEnabled === 'true' && e.mod.isEnabled());
    ok('toggle audited via main', e.calls.some(c => c[0] === 'enabled' && c[1] === true));
    ok('toggle text on', /On — /.test(e.mountEl.innerHTML));
    await e.mountEl.listeners.change({ target: { checked: false, hasAttribute: (a) => a === 'data-lp-toggle' } });
    ok('toggle off stored', e.store.viperTranslationEnabled === 'false' && !e.mod.isEnabled());

    // ── actions ──────────────────────────────────────────────────
    await e.mod._onAction('download', 'zh-hant-en@2.0');
    ok('download called', e.calls.some(c => c[0] === 'download' && c[1] === 'zh-hant-en@2.0'));
    ok('offline hint shown', /Could not reach the download server/.test(e.mountEl.innerHTML) && /Install from file…&quot; with zh-hant-en-2\.0\.vlpack/.test(e.mountEl.innerHTML));
    ok('offline toast', e.toasts.some(t => t[1] === 'error'));

    await e.mod._onAction('install-file');
    ok('install-file called', e.calls.some(c => c[0] === 'install'));
    ok('toast escaped', e.toasts.some(t => /Installed &lt;b&gt;x&lt;\/b&gt;/.test(t[0])));

    await e.mod._onAction('remove', 'zh-hans-en@2.0');
    ok('remove (bundled = turn off) called after confirm', e.calls.some(c => c[0] === 'remove' && c[1] === 'zh-hans-en@2.0'));
    await e.mod._onAction('dismiss', 'failed:1:1');
    ok('dismiss uses remove', e.calls.filter(c => c[0] === 'remove').length === 2);
    await e.mod._onAction('reimport', 'failed:1:1');
    ok('reimport called', e.calls.some(c => c[0] === 'reimport'));
    await e.mod._onAction('open-folder');
    ok('open folder called', e.calls.some(c => c[0] === 'open'));
    await e.mod._onAction('open-download-page');
    ok('open download page called via main', e.calls.some(c => c[0] === 'open-page') && e.toasts.some(t => /download page/.test(t[0]) && t[1] === 'info'));
    e.mountEl.listeners.input({ target: { value: 'viet', hasAttribute: (a) => a === 'data-lp-filter' } });
    ok('filter narrows catalog', /1 of 3/.test(e.mountEl.innerHTML) && /data-lp-row="vi-en@1.0"/.test(e.mountEl.innerHTML) && !/data-lp-row="zh-hans-en@2.0"/.test(e.mountEl.innerHTML));
    ok('filter value kept + escaped', /value="viet"/.test(e.mountEl.innerHTML));
    e.mountEl.listeners.input({ target: { value: '', hasAttribute: (a) => a === 'data-lp-filter' } });
    ok('filter cleared', /3 of 3/.test(e.mountEl.innerHTML));
    await e.mod._onAction('licence', 'engine');
    ok('licence shown escaped', /MPL &lt;2\.0&gt;/.test(e.mountEl.innerHTML));
    await e.mod._onAction('licence', 'engine');
    ok('licence hides on second click', !/MPL &lt;2\.0&gt;/.test(e.mountEl.innerHTML));

    // Remove declined → no call.
    const e2 = makeEnv(BASE);
    e2.window.viperConfirm = async () => false;
    await tick();
    await e2.mod._onAction('remove', 'zh-hans-en@2.0');
    ok('remove declined → not called', !e2.calls.some(c => c[0] === 'remove'));

    // In use → Remove disabled.
    const inUse = JSON.parse(JSON.stringify(BASE)); inUse.packs[0].inUse = true;
    const e3 = makeEnv(inUse);
    await tick();
    ok('in-use pack: Remove disabled', /data-lp-act="remove" data-key="zh-hans-en@2.0" disabled/.test(e3.mountEl.innerHTML) && /in use/.test(e3.mountEl.innerHTML));

    // Download progress + cancel.
    let release;
    const e4 = makeEnv(BASE, { translationPackDownload: (k) => new Promise(r => { release = () => r({ ok: true, message: 'ok' }); }) });
    await tick();
    const p = e4.mod._onAction('download', 'zh-hant-en@2.0');
    await tick();
    e4.progress({ key: 'zh-hant-en@2.0', received: 1048576, total: 2097152 });
    ok('progress bar shown', /width:50%/.test(e4.mountEl.innerHTML) && /1\.0 MB \/ 2\.0 MB/.test(e4.mountEl.innerHTML));
    ok('cancel button shown', /data-lp-act="cancel"/.test(e4.mountEl.innerHTML));
    await e4.mod._onAction('cancel', 'zh-hant-en@2.0');
    ok('cancel called', e4.calls.some(c => c[0] === 'cancel'));
    release(); await p;
    ok('progress cleared after reply', !/data-lp-act="cancel"/.test(e4.mountEl.innerHTML));

    // Dev test button.
    const dev = JSON.parse(JSON.stringify(BASE)); dev.canTest = true;
    const e5 = makeEnv(dev);
    await tick();
    ok('Test button for ready pack only', /data-lp-act="test" data-key="zh-hans-en@2.0"/.test(e5.mountEl.innerHTML) && !/data-lp-act="test" data-key="failed/.test(e5.mountEl.innerHTML));
    await e5.mod._onAction('test', 'zh-hans-en@2.0');
    ok('test result shown with net attempts', /Hello/.test(e5.mountEl.innerHTML) && /network attempts: 0/.test(e5.mountEl.innerHTML));

    // List failure and no desktop API.
    const e6 = makeEnv({ ok: false, error: 'boom <x>' });
    await tick();
    ok('list error shown escaped', /boom &lt;x&gt;/.test(e6.mountEl.innerHTML) && /Try again/.test(e6.mountEl.innerHTML));
    const e7 = makeEnv(BASE, { translationPacksList: undefined });
    await tick();
    ok('no desktop API message', /need the VIPER desktop app/.test(e7.mountEl.innerHTML));

    // No release page → button disabled; missing API → error toast.
    const noPage = JSON.parse(JSON.stringify(BASE)); delete noPage.releasePage;
    const e8 = makeEnv(noPage, { translationPackOpenDownloadPage: undefined });
    await tick();
    ok('no release page → button disabled', /data-lp-act="open-download-page" disabled/.test(e8.mountEl.innerHTML));
    await e8.mod._onAction('open-download-page');
    ok('no open-page API → error toast', e8.toasts.some(t => t[1] === 'error'));

    // Catalog key with an installed failed row and no verified row → Other packs + catalog Status.
    const badCat = JSON.parse(JSON.stringify(BASE));
    badCat.packs.push({ key: 'vi-en@1.0', packId: 'vi-en', version: '1.0', displayName: 'Vietnamese → English', src: 'vi', tgt: 'en', source: 'download', status: 'failed', statusText: 'Hash mismatch', reason: 'Disabled — SHA-256 does not match.', enabled: false, verified: false, canReimport: true, canDismiss: true });
    const e9 = makeEnv(badCat);
    await tick();
    ok('failed catalog pack also listed under Other packs', (e9.mountEl.innerHTML.match(/data-lp-row="vi-en@1.0"/g) || []).length === 2 && /Hash mismatch/.test(e9.mountEl.innerHTML));

    // Nothing in the page script reaches the network itself.
    ok('no fetch/XHR in page script', !/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(SRC));

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crashed ' + (e && e.stack)); process.exit(1); });
