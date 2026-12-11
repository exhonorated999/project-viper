/**
 * Bergamot adapter + translation host — hash checks before load, batch order,
 * blank lines, unload, in-use marking. Uses a fake Bergamot module and a fake
 * utilityProcess (no WASM, no models, no network). The real engine is
 * exercised by the developer smoke test (see translation-smoke notes).
 * Run: node modules\translation\__tests__\bergamot-adapter.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const AdmZip = require('adm-zip');
const { BergamotWasmAdapter, configText, MODEL_CONFIG } = require('../engine/bergamot-adapter.js');
const { createTranslationHost } = require('../translation-host.js');
const { buildPack } = require('../../../scripts/build-language-pack.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bergamot-test-'));
const ENGINE = { id: 'bergamot-wasm', version: '0.6.0', files: { wasm: { path: 'x.wasm', sha256: '0'.repeat(64) }, glue: { path: 'x.js', sha256: '0'.repeat(64) } } };

// Fake Bergamot: "translates" by tagging the text; records what it was given.
function fakeFactory(rec) {
    return () => (opts) => {
        class AlignedMemory { constructor(n, a) { this.n = n; this.a = a; this.view = new Uint8Array(n); rec.aligned.push(a); } getByteArrayView() { return this.view; } delete() { rec.deleted++; } }
        class Vec { constructor() { this.items = []; } push_back(x) { this.items.push(x); } size() { return this.items.length; } get(i) { return this.items[i]; } delete() {} }
        const mod = {
            AlignedMemory, AlignedMemoryList: Vec, VectorString: Vec, VectorResponseOptions: Vec,
            TranslationModel: class { constructor(src, tgt, cfg, model, lex, vocabs) { rec.models.push({ src, tgt, cfg, hasLex: !!lex, vocabs: vocabs.size() }); } delete() { rec.modelDeleted++; } },
            BlockingService: class {
                translate(model, msgs) { rec.calls.push(msgs.items.slice()); const out = new Vec(); for (const t of msgs.items) out.push_back({ getTranslatedText: () => '[en] ' + t }); return out; }
            },
        };
        setTimeout(() => opts.onRuntimeInitialized(), 0);
        return mod;
    };
}

function install(p) {
    const dir = path.join(TMP, p.manifest.packId, p.manifest.version);
    new AdmZip(p.buf).extractAllTo(dir, true);
    return { key: p.manifest.packId + '@' + p.manifest.version, src: p.manifest.src, tgt: 'en', manifestPath: path.join(dir, 'manifest.json'), expectedManifestSha256: p.manifestSha256, dir };
}

(async () => {
    ok('config: Firefox settings, indented key: value lines', /\n {12}beam-size: 1\n/.test(configText(MODEL_CONFIG)) && /gemm-precision: int8shiftAlphaAll/.test(configText(MODEL_CONFIG)));

    const hans = buildPack({ src: 'zh-Hans', version: '1.0.0', modelVersion: '2.0', createdAt: '2026-01-01T00:00:00.000Z', files: [
        { type: 'model', name: 'model.bin', buf: Buffer.from('example model') },
        { type: 'lex', name: 'lex.bin', buf: Buffer.from('example lex') },
        { type: 'vocab', name: 'vocab.spm', buf: Buffer.from('example vocab') },
    ] });
    const hant = buildPack({ src: 'zh-Hant', version: '1.0.0', modelVersion: '2.0', createdAt: '2026-01-01T00:00:00.000Z', files: [
        { type: 'model', name: 'model.bin', buf: Buffer.from('example model t') },
        { type: 'lex', name: 'lex.bin', buf: Buffer.from('example lex t') },
        { type: 'srcvocab', name: 'srcvocab.spm', buf: Buffer.from('example src vocab') },
        { type: 'trgvocab', name: 'trgvocab.spm', buf: Buffer.from('example trg vocab') },
    ] });
    const pHans = install(hans), pHant = install(hant);

    const rec = { aligned: [], models: [], calls: [], deleted: 0, modelDeleted: 0 };
    const a = new BergamotWasmAdapter({ fs, path, crypto, engineDir: TMP, engineInfo: ENGINE, loadBergamotFactory: fakeFactory(rec) });
    await a.init();
    await a.load(pHans);
    ok('load: model created with script-specific source tag', rec.models[0] && rec.models[0].src === 'zh-Hans' && rec.models[0].tgt === 'en' && rec.models[0].hasLex && rec.models[0].vocabs === 1, rec.models);
    ok('load: model aligned 256, others 64', rec.aligned.includes(256) && rec.aligned.filter(x => x === 64).length === 2);
    await a.load(pHant);
    ok('load: zh-Hant uses src+trg vocab', rec.models[1] && rec.models[1].src === 'zh-Hant' && rec.models[1].vocabs === 2);
    ok('load: second load of same pack is cached', (await a.load(pHans)).cached === true && rec.models.length === 2);

    const out = a.translateBatch(['你好', '', '  ', '明天见', null], { key: pHans.key });
    ok('translate: order + length kept, blank lines not sent', out.length === 5 && out[0] === '[en] 你好' && out[1] === '' && out[2] === '' && out[3] === '[en] 明天见' && out[4] === '', out);
    ok('translate: only non-blank texts reach the engine', JSON.stringify(rec.calls[rec.calls.length - 1]) === JSON.stringify(['你好', '明天见']));
    let nl = null; try { a.translateBatch(['x'], { key: 'nope@1' }); } catch (e) { nl = e.code; }
    ok('translate: unloaded key refused', nl === 'NOT_LOADED');

    a.unload(pHans.key);
    ok('unload: model freed', rec.modelDeleted === 1 && a.loadedKeys().join() === pHant.key);

    // Hash checks before load
    const bad1 = Object.assign({}, pHans, { expectedManifestSha256: 'f'.repeat(64) });
    let c1 = null; try { await a.load(bad1); } catch (e) { c1 = e; }
    ok('hash: manifest not matching built-in value → not loaded', c1 && c1.code === 'HASH' && /manifest\.json/.test(c1.message), c1 && c1.message);
    const bad2 = Object.assign({}, pHans, { expectedManifestSha256: undefined });
    let c2 = null; try { await a.load(bad2); } catch (e) { c2 = e; }
    ok('hash: no expected manifest hash → not loaded', c2 && c2.code === 'HASH');
    fs.writeFileSync(path.join(pHans.dir, 'model', 'model.bin'), 'example modeX');
    let c3 = null; try { await a.load(pHans); } catch (e) { c3 = e; }
    ok('hash: changed model file → not loaded', c3 && c3.code === 'HASH' && /model\/model\.bin/.test(c3.message), c3 && c3.message);

    // Engine files are checked when the real glue is used.
    const real = new BergamotWasmAdapter({ fs, path, crypto, engineDir: TMP, engineInfo: Object.assign({}, ENGINE, { files: { glue: { path: 'glue.js', sha256: '0'.repeat(64) }, wasm: ENGINE.files.wasm } }) });
    fs.writeFileSync(path.join(TMP, 'glue.js'), 'function loadBergamot(){}');
    let c4 = null; try { await real.init(); } catch (e) { c4 = e; }
    ok('hash: engine glue not matching compiled-in value → not started', c4 && c4.code === 'HASH');

    // Vendored engine files match pack-list ENGINE
    const PL = require('../pack-list.js');
    const engDir = path.join(__dirname, '..', 'engine');
    const shaF = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    ok('vendored: WASM matches pack-list hash', shaF(path.join(engDir, PL.ENGINE.files.wasm.path)) === PL.ENGINE.files.wasm.sha256);
    ok('vendored: glue matches pack-list hash', shaF(path.join(engDir, PL.ENGINE.files.glue.path)) === PL.ENGINE.files.glue.sha256);

    // ── host with a fake utilityProcess ──
    {
        const forks = [];
        const fakeUtility = {
            fork: (p, args, o) => {
                const c = new EventEmitter();
                c.sent = [];
                c.killed = false;
                c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 0)); };
                c.postMessage = (m) => {
                    c.sent.push(m);
                    setImmediate(() => {
                        if (m.op === 'translate') c.emit('message', { id: m.id, ok: true, result: { texts: m.texts.map(t => '[en] ' + t), ms: 1 }, net: 0 });
                        else c.emit('message', { id: m.id, ok: true, result: {}, net: 0 });
                    });
                };
                forks.push({ p, o, c });
                return c;
            },
        };
        const inUseLog = [];
        const packs = {
            resolveForLoad: async (src) => src === 'zh-Hans' ? { key: 'zh-Hans-en@1.0.0', src: 'zh-Hans', tgt: 'en', version: '1.0.0', modelVersion: '2.0', manifestPath: 'm', expectedManifestSha256: 'a'.repeat(64) } : null,
            markInUse: (k) => inUseLog.push('+' + k), release: (k) => inUseLog.push('-' + k),
        };
        const host = createTranslationHost({ utilityProcess: fakeUtility, workerPath: 'worker.js', engineDir: 'eng', engineInfo: ENGINE, packManager: packs, idleMs: 50 });
        const r = await host.translate(['你好'], { src: 'zh-Hans' });
        ok('host: translates via worker', r.texts[0] === '[en] 你好' && r.key === 'zh-Hans-en@1.0.0' && r.netAttempts === 0, r);
        ok('host: init → load → translate', forks.length === 1 && forks[0].c.sent.map(m => m.op).join() === 'init,load,translate');
        ok('host: load sends paths + expected hash only', !('hashes' in forks[0].c.sent[1].pack) && forks[0].c.sent[1].pack.expectedManifestSha256 === 'a'.repeat(64));
        await host.translate(['明天见'], { src: 'zh-Hans' });
        ok('host: model stays loaded between requests', forks[0].c.sent.map(m => m.op).join() === 'init,load,translate,translate');
        ok('host: pack marked in use during request and released', inUseLog.join() === '+zh-Hans-en@1.0.0,-zh-Hans-en@1.0.0,+zh-Hans-en@1.0.0,-zh-Hans-en@1.0.0');
        let np = null; try { await host.translate(['x'], { src: 'ja' }); } catch (e) { np = e.code; }
        ok('host: no pack → NO_PACK', np === 'NO_PACK');
        await new Promise(r2 => setTimeout(r2, 120));
        ok('host: worker stopped when idle', forks[0].c.killed && !host.running);
        await host.translate(['再见'], { src: 'zh-Hans' });
        ok('host: restarts after idle stop', forks.length === 2 && forks[1].c.sent.map(m => m.op).join() === 'init,load,translate');
        host.stop();
    }

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
