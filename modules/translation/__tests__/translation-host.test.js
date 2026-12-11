/**
 * Translation host — fake utilityProcess (no Electron, no engine).
 * Run: node modules\translation\__tests__\translation-host.test.js
 */
'use strict';
const { EventEmitter } = require('events');
const { createTranslationHost } = require('../translation-host.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

// Fake worker: answers every op on the next tick; kill() emits 'exit' later (like a real process).
function fakeUtility(opts) {
    const o = opts || {};
    const children = [];
    return {
        children,
        fork() {
            const c = new EventEmitter();
            c.killed = false;
            c.postMessage = (m) => {
                if (o.silent) return;
                setTimeout(() => {
                    if (c.killed) return;
                    const result = m.op === 'translate' ? { texts: m.texts.map(t => 'EN:' + t), ms: 1 }
                        : m.op === 'status' ? { loaded: [], rssBytes: 0, netAttempts: [] } : {};
                    c.emit('message', { id: m.id, ok: true, result, net: 0 });
                }, o.respondDelay || 0);
            };
            c.kill = () => { c.killed = true; setTimeout(() => c.emit('exit', 0), o.exitDelay || 20); };
            children.push(c);
            return c;
        },
    };
}

function fakePacks() {
    const inUse = new Map();
    return {
        inUse,
        resolveForLoad: async (src, tgt) => (src === 'none' ? null : { key: src + '-' + tgt + '@1', src, tgt, version: '1', modelVersion: 'm1', manifestPath: 'x', expectedManifestSha256: 'y' }),
        markInUse: (k) => inUse.set(k, (inUse.get(k) || 0) + 1),
        release: (k) => inUse.set(k, (inUse.get(k) || 1) - 1),
    };
}

const wait = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
    {
        const up = fakeUtility({ respondDelay: 15, exitDelay: 5 });   // old worker exits while the new one is busy
        const packs = fakePacks();
        const host = createTranslationHost({ utilityProcess: up, workerPath: 'w.js', engineDir: 'e', engineInfo: {}, packManager: packs, idleMs: 60000 });
        const r = await host.translate(['hola'], { src: 'es', tgt: 'en' });
        ok('translate works', r.texts[0] === 'EN:hola' && r.key === 'es-en@1' && r.packVersion === '1');
        ok('pack released after request', packs.inUse.get('es-en@1') === 0);

        // Regression: stop() then an immediate request. The old child's late 'exit'
        // must not fail the new child's requests.
        host.stop();
        const r2 = await host.translate(['ciao'], { src: 'it', tgt: 'en' }).catch(e => e);
        ok('request right after stop() succeeds on a new worker', r2 && r2.texts && r2.texts[0] === 'EN:ciao', r2 && r2.message);
        await wait(40);   // old child's exit has fired by now
        const r3 = await host.translate(['hallo'], { src: 'de', tgt: 'en' }).catch(e => e);
        ok('new worker still used after old exit', r3 && r3.texts && r3.texts[0] === 'EN:hallo' && up.children.length === 2, { n: up.children.length, e: r3 && r3.message });
        ok('host reports running', host.running === true);

        // Unexpected exit of the current child fails its pending requests and clears it.
        host.stop();
        const up2opts = { silent: true };
        const up2 = fakeUtility(up2opts);
        const host2 = createTranslationHost({ utilityProcess: up2, workerPath: 'w.js', engineDir: 'e', engineInfo: {}, packManager: fakePacks(), idleMs: 60000 });
        const pend = host2.translate(['x'], { src: 'fr', tgt: 'en' }).catch(e => e);
        await wait(5);
        up2.children[0].killed = true;
        up2.children[0].emit('exit', 3);
        const e = await pend;
        ok('crash of current worker fails pending with EXITED', e instanceof Error && e.code === 'EXITED' && /exit 3/.test(e.message), e && e.message);
        ok('crash clears child', host2.running === false);
        up2opts.silent = false;
        const r4 = await host2.translate(['y'], { src: 'fr', tgt: 'en' });
        ok('next request starts a fresh worker', r4.texts[0] === 'EN:y' && up2.children.length === 2);
        host2.stop();
    }
    {
        const host = createTranslationHost({ utilityProcess: fakeUtility(), workerPath: 'w.js', engineDir: 'e', engineInfo: {}, packManager: fakePacks() });
        const e = await host.translate(['x'], { src: 'none', tgt: 'en' }).catch(err => err);
        ok('no pack → NO_PACK, no worker started', e && e.code === 'NO_PACK' && host.running === false);
    }
    {
        // stop() while a request is pending fails it with STOPPED.
        const up = fakeUtility({ silent: true });
        const host = createTranslationHost({ utilityProcess: up, workerPath: 'w.js', engineDir: 'e', engineInfo: {}, packManager: fakePacks() });
        const pend = host.translate(['x'], { src: 'es', tgt: 'en' }).catch(err => err);
        await wait(5);
        host.stop();
        const e = await pend;
        ok('stop() fails pending with STOPPED', e && e.code === 'STOPPED');
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crashed ' + (e && e.stack)); process.exit(1); });
