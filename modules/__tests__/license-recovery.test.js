/**
 * Getting out of a bad API key.
 *
 *  - "New user? Re-register" really forgets the old registration. It used to
 *    stay in the install marker and come back on the next launch.
 *  - Activating a license replaces an API key the server refuses, once.
 *  - Settings shows the API key box again when that was not enough.
 *
 * Runs the shipping code: the marker functions out of electron-main.js, the
 * activate function out of settings.html, storage-guard.js and licensing.js.
 *   node modules\__tests__\license-recovery.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const MAIN = read('electron-main.js');
const SETTINGS = read('settings.html');
const GUARD = read('modules/storage-guard.js');
const LIC = read('modules/licensing.js');

let pass = 0, fail = 0;
function ok(label, cond, detail) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (detail !== undefined ? '  -> ' + detail : '')); }
}
function between(src, a, b) {
    const s = src.indexOf(a), e = src.indexOf(b, s);
    if (s < 0 || e < 0) throw new Error('not found: ' + a);
    return src.slice(s, e);
}
function storage(init) {
    const store = Object.assign({}, init);
    return {
        store,
        get length() { return Object.keys(store).length; },
        key: i => Object.keys(store)[i] || null,
        getItem: k => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); },
        removeItem: k => { delete store[k]; },
    };
}
const quiet = { log() {}, warn() {}, error() {} };

/* ---- main process ---- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-lic-'));
let n = 0;
function mainProc(opts) {
    opts = opts || {};
    const file = path.join(tmp, 'm' + (++n) + '.json');
    const handlers = {};
    const box = {
        path, console: quiet, Buffer, JSON, Date,
        fs: Object.assign({}, fs, opts.locked ? { rmSync() { throw new Error('EBUSY'); } } : {}),
        INSTALL_MARKER_FILE: file,
        electron: { safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: s => Buffer.from('E' + s), decryptString: b => b.toString().slice(1),
        } },
        app: { getPath: () => opts.userData || path.join(tmp, 'ud') },
        ipcMain: { handle: (k, f) => { handlers[k] = f; } },
        storageHealth: { userDataPath: opts.userData || path.join(tmp, 'ud') },
        _atomicWriteFileSync: (f, s) => fs.writeFileSync(f, s),
    };
    vm.createContext(box);
    vm.runInContext(between(MAIN, 'function _readInstallMarker()', "ipcMain.handle('get-storage-paths'"), box);
    return { file, call: (k, p) => handlers[k](null, p) };
}
/** One launch of the dashboard: storage-guard wired to that main process. */
function renderer(main, ls) {
    const box = { localStorage: ls, console: quiet, setTimeout: () => 0, location: { reload() {} },
        document: { body: null, addEventListener() {}, getElementById: () => null } };
    box.window = box;
    box.electronAPI = {
        getStorageHealth: () => main.call('get-storage-health'),
        getInstallMarkerRegistration: () => main.call('get-install-marker-registration'),
        updateInstallMarker: p => main.call('update-install-marker', p),
    };
    vm.createContext(box);
    vm.runInContext(GUARD, box);
    return box.ViperStorageGuard;
}
const REG = { viper_registered_at: '2026-01-01T00:00:00.000Z', viper_api_key: 'old-bad-key',
    viper_customer_name: 'Sample User', viper_contact_email: 'user@example.invalid', viperTheme: 'dark', viperCases: '[{"id":1}]' };
const clearReg = ls => Object.keys(ls.store).filter(k => k.startsWith('viper_')).forEach(k => ls.removeItem(k));

/* ---- licensing.js against a pretend server ---- */
function licensing(ls, server) {
    const calls = [];
    const box = { URL, console: quiet, localStorage: ls, fetch: async (url, o) => {
        const c = { path: new URL(url).pathname, key: o && o.headers && o.headers['X-API-Key'], body: o && o.body && JSON.parse(o.body) };
        calls.push(c);
        const r = await server(c);
        return { ok: r[0] < 400, status: r[0], json: async () => r[1] };
    } };
    box.window = box;
    vm.createContext(box);
    vm.runInContext(LIC, box);
    return { L: box.ViperLicensing, calls, box };
}
const BAD = [401, { detail: 'Invalid or inactive API key' }];
const GOOD = [200, { valid: true, license_type: 'standard', expires_at: null }];
const attempt = async p => { try { await p; return null; } catch (e) { return e; } };

(async () => {
    /* Re-register */
    {
        const main = mainProc(), ls = storage(REG);
        await renderer(main, ls).markHealthy();
        ok('marker holds the registration', (await main.call('get-install-marker-registration')).api_key === 'old-bad-key');

        // A write that was lost is still repaired.
        clearReg(ls);
        const r1 = await renderer(main, ls).run();
        ok('lost registration is still restored', r1.verdict === 'ok' && ls.store.viper_api_key === 'old-bad-key');

        // The deliberate reset.
        clearReg(ls);
        await renderer(main, ls).forget();
        ok('Re-register removes the marker', !fs.existsSync(main.file));
        const r2 = await renderer(main, ls).run();
        ok('next launch asks to register', r2.verdict === 'new-install', r2.verdict);
        ok('the old API key does not come back', !('viper_api_key' in ls.store) && !('viper_registered_at' in ls.store));
        ok('cases and settings untouched', ls.store.viperCases === REG.viperCases && ls.store.viperTheme === 'dark');

        ls.setItem('viper_registered_at', '2026-02-02T00:00:00.000Z'); ls.setItem('viper_api_key', 'new-key');
        await renderer(main, ls).markHealthy();
        ok('registering again records the new key', (await main.call('get-install-marker-registration')).api_key === 'new-key');
    }
    {
        const main = mainProc({ locked: true }), ls = storage(REG);
        await renderer(main, ls).markHealthy();
        clearReg(ls);
        await renderer(main, ls).forget();
        const r = await renderer(main, ls).run();
        ok('marker file locked: still nothing restored', r.verdict === 'new-install' && !('viper_api_key' in ls.store), r.verdict);
    }
    {
        const main = mainProc({ userData: path.join(tmp, 'mine') });
        fs.writeFileSync(main.file, JSON.stringify({ registration: { registered_at: 'x' }, userDataPath: path.join(tmp, 'other') }));
        await main.call('update-install-marker', { registration: null, caseCount: 0 });
        ok("another VIPER's marker is left alone", fs.existsSync(main.file));
    }
    {
        const main = mainProc(), ls = storage(REG);
        await renderer(main, ls).markHealthy();
        await main.call('update-install-marker', { caseCount: 4 });
        ok('an update without a registration keeps the stored one', (await main.call('get-install-marker-registration')).api_key === 'old-bad-key');
    }

    /* Activation */
    {
        const ls = storage(REG);
        const { L, calls } = licensing(ls, c => c.path === '/api/register' ? [200, { api_key: 'fresh' }] : c.key === 'fresh' ? GOOD : BAD);
        const e = await attempt(L.activateLicense('SYN-KEY'));
        ok('bad API key: replaced and activated', !e && ls.store.viper_license_key === 'SYN-KEY' && ls.store.viper_api_key === 'fresh', e && e.message);
        ok('three calls, same license key both times', calls.map(c => c.path).join() === '/api/license/activate,/api/register,/api/license/activate' &&
            calls[2].body.license_key === 'SYN-KEY' && calls[1].body.contact_email === 'user@example.invalid');
    }
    {
        const { L, calls } = licensing(storage(REG), () => GOOD);
        ok('good API key: one call, not re-registered', !(await attempt(L.activateLicense('K'))) && calls.length === 1);
    }
    {
        const ls = storage(REG);
        const { L, calls } = licensing(ls, () => [200, { valid: false, message: 'Invalid license key' }]);
        const e = await attempt(L.activateLicense('K'));
        ok('wrong license key: own message, API key not rotated', e && e.message === 'Invalid license key' && calls.length === 1 && !e.badApiKey);
        ok('wrong license key: nothing stored', !ls.store.viper_license_key);
    }
    {
        const { L, calls } = licensing(storage(REG), c => c.path === '/api/register' ? [200, { api_key: 'fresh' }] : BAD);
        const e = await attempt(L.activateLicense('K'));
        ok('still refused: stops after one retry and is marked', e && e.badApiKey === true && calls.length === 3);
    }
    {
        const ls = storage(Object.assign({}, REG)); delete ls.store.viper_contact_email;
        const { L } = licensing(ls, () => BAD);
        const e = await attempt(L.activateLicense('K'));
        ok('no e-mail on file: says the license key was not checked', e && e.badApiKey && /license key was not checked/.test(e.message), e && e.message);
    }
    {
        const { L } = licensing(storage(REG), c => { if (c.path === '/api/register') throw new TypeError('Failed to fetch'); return BAD; });
        const e = await attempt(L.activateLicense('K'));
        ok('network drops during the refresh: network message', e && e.network === true && /could not reach the licensing server/.test(e.message));
    }

    /* Settings page */
    {
        const ls = storage(REG); delete ls.store.viper_contact_email;
        const els = {};
        const { box, calls } = licensing(ls, c => c.key === 'typed-key' ? GOOD : BAD);
        box.document = { getElementById: id => els[id] || (els[id] = { value: '', style: {}, textContent: '' }) };
        box.initLicenseUI = () => {};
        vm.runInContext(between(SETTINGS, 'async function doActivateLicense()', '/* ---------- Auto-Update'), box);
        const $ = box.document.getElementById;
        $('licApiKeyRow').style.display = 'none'; $('licKeyInput').value = 'SYN-KEY';
        await box.doActivateLicense();
        ok('Settings: API key box comes back when the stored one is refused', $('licApiKeyRow').style.display === 'block');
        ok('Settings: says so', /enter it above/.test($('licActivateMsg').textContent) && !$('licActivateBtn').disabled);
        $('licApiKeyInput').value = ' typed-key ';
        await box.doActivateLicense();
        ok('Settings: typed API key replaces the stored one', ls.store.viper_api_key === 'typed-key' && calls[calls.length - 1].key === 'typed-key');
        ok('Settings: license activated', ls.store.viper_license_key === 'SYN-KEY');
    }

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
