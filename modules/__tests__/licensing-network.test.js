/**
 * Registration / activation when the licensing server cannot be reached.
 * A blocked network made fetch() reject with a bare "Failed to fetch",
 * which is what the registration screen showed. It must now say the
 * server could not be reached and what to do, and store nothing.
 * Run: node modules\__tests__\licensing-network.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(label, cond) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}

const SRC = fs.readFileSync(path.join(__dirname, '..', 'licensing.js'), 'utf8');

function load(fetchImpl) {
    const store = {};
    const sandbox = {
        URL,
        console,
        localStorage: {
            getItem: k => (k in store ? store[k] : null),
            setItem: (k, v) => { store[k] = String(v); },
            removeItem: k => { delete store[k]; },
        },
        fetch: fetchImpl,
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox, { filename: 'licensing.js' });
    return { L: sandbox.ViperLicensing, store };
}

(async () => {
    const blocked = async () => { throw new TypeError('Failed to fetch'); };

    {
        const { L, store } = load(blocked);
        let err = null;
        try { await L.registerDemo({ name: 'Sample User', email: 'user@example.invalid', agency: 'Example Agency' }); }
        catch (e) { err = e; }
        ok('register rejects when the server is unreachable', !!err);
        ok('message is not the bare "Failed to fetch"', err && err.message !== 'Failed to fetch');
        ok('message says the licensing server could not be reached', err && /could not reach the licensing server/.test(err.message));
        ok('message names the host to allow', err && err.message.includes('railway.app'));
        ok('message tells them what to do', err && /firewall|IT staff/.test(err.message));
        ok('error is marked as a network error', err && err.network === true);
        ok('nothing stored on failure', Object.keys(store).length === 0);
    }
    {
        const { L, store } = load(blocked);
        store['viper_api_key'] = 'k';
        let err = null;
        try { await L.activateLicense('SYN-KEY'); } catch (e) { err = e; }
        ok('activation gives the same message', err && /could not reach the licensing server/.test(err.message));
    }
    {
        // Server reachable but refuses: keep the server's own message.
        const refusing = async () => ({ ok: false, json: async () => ({ detail: 'Email already used' }) });
        const { L } = load(refusing);
        let err = null;
        try { await L.registerDemo({ name: 'A', email: 'a@example.invalid' }); } catch (e) { err = e; }
        ok('server refusal keeps its own detail', err && err.message === 'Email already used' && !err.network);
    }
    {
        const good = async () => ({ ok: true, json: async () => ({ api_key: 'synthetic-key' }) });
        const { L, store } = load(good);
        await L.registerDemo({ name: 'A', email: 'a@example.invalid' });
        ok('success still stores registration', !!store['viper_registered_at'] && store['viper_api_key'] === 'synthetic-key');
    }

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    if (fail) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
