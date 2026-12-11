/**
 * Bergamot WASM engine adapter — runs inside the translation worker
 * (Electron utilityProcess), never in a window.
 *
 * Engine: Firefox's build of bergamot-translator v0.6.0 with Firefox's
 * unmodified JavaScript glue (engine/bergamot/, see moz.yaml). The WASM binary
 * is handed to the glue directly, so the glue never fetches anything.
 *
 * EngineAdapter contract (other engines can be added behind it later):
 *   id, version
 *   init()                                   verify + start the engine
 *   load(pack)                               verify + load one language pack
 *   translateBatch(texts, { key })           → string[] (same order/length)
 *   unload(key?)                             free one model (or all)
 *
 * Every file is SHA-256 checked before it is used: the engine files against
 * the values compiled into VIPER (pack-list.js ENGINE), the pack manifest
 * against the expected hash the main process took from the built-in list, and
 * each model file against that manifest.
 */
'use strict';

const ALIGN = { model: 256, lex: 64, vocab: 64, srcvocab: 64, trgvocab: 64 };
const INITIAL_MEMORY = 40 * 1024 * 1024;

// Firefox's settings for these models (TranslationsEngine worker).
const MODEL_CONFIG = {
    'beam-size': '1',
    normalize: '1.0',
    'word-penalty': '0',
    'max-length-break': '128',
    'mini-batch-words': '1024',
    workspace: '128',
    'max-length-factor': '2.0',
    'skip-cost': 'true',
    'cpu-threads': '0',
    quiet: 'true',
    'quiet-translation': 'true',
    'gemm-precision': 'int8shiftAlphaAll',
    alignment: 'soft',
};

function configText(o) {
    const ind = '            ';
    let s = '\n';
    for (const [k, v] of Object.entries(o)) s += ind + k + ': ' + v + '\n';
    return s + ind;
}

class EngineError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

class BergamotWasmAdapter {
    /**
     * deps: { fs, path, crypto, engineDir, engineInfo (pack-list ENGINE), log,
     *         loadBergamotFactory? (tests: () => loadBergamot) }
     */
    constructor(deps) {
        const d = deps || {};
        this.fs = d.fs; this.path = d.path; this.crypto = d.crypto;
        this.engineDir = d.engineDir;
        this.info = d.engineInfo;
        this.log = d.log || (() => {});
        this.factory = d.loadBergamotFactory || null;
        this.id = this.info.id;
        this.version = this.info.version;
        this.b = null;
        this.svc = null;
        this.models = new Map();   // key -> { model, src, tgt, memories: [] }
    }

    _sha(buf) { return this.crypto.createHash('sha256').update(buf).digest('hex'); }

    _readChecked(abs, expected, label) {
        const buf = this.fs.readFileSync(abs);
        if (this._sha(buf) !== expected) throw new EngineError('HASH', label + ' does not match its expected SHA-256 — not loaded.');
        return buf;
    }

    _loadGlue() {
        if (this.factory) return this.factory();
        const gluePath = this.path.join(this.engineDir, this.info.files.glue.path);
        const src = this._readChecked(gluePath, this.info.files.glue.sha256, 'Translation engine (glue)').toString('utf8');
        // The glue is an Emscripten module that declares loadBergamot(); run it
        // unmodified and take that function.
        // eslint-disable-next-line no-new-func
        return new Function('require', 'module', 'exports', '__dirname', '__filename', src + '\nreturn loadBergamot;')(
            require, {}, {}, this.path.dirname(gluePath), gluePath);
    }

    async init() {
        if (this.b) return { id: this.id, version: this.version };
        const loadBergamot = this._loadGlue();
        const wasmBinary = this.factory
            ? Buffer.alloc(0)
            : this._readChecked(this.path.join(this.engineDir, this.info.files.wasm.path), this.info.files.wasm.sha256, 'Translation engine (WASM)');
        this.b = await new Promise((resolve, reject) => {
            let settled = false;
            const mod = loadBergamot({
                INITIAL_MEMORY,
                wasmBinary,
                print: (s) => this.log('[engine] ' + s),
                printErr: (s) => this.log('[engine] ' + s),
                onAbort: (e) => { if (!settled) { settled = true; reject(new EngineError('ENGINE', 'Translation engine stopped: ' + e)); } },
                onRuntimeInitialized: () => { Promise.resolve().then(() => { if (!settled) { settled = true; resolve(mod); } }); },
            });
        });
        this.svc = new this.b.BlockingService({ cacheSize: 0 });
        return { id: this.id, version: this.version };
    }

    /**
     * pack: { key, src, tgt, manifestPath, expectedManifestSha256, files: { type: absPath } }
     */
    async load(pack) {
        if (!this.b) await this.init();
        if (this.models.has(pack.key)) return { key: pack.key, cached: true };
        const mbuf = this.fs.readFileSync(pack.manifestPath);
        if (!pack.expectedManifestSha256 || this._sha(mbuf) !== pack.expectedManifestSha256) {
            throw new EngineError('HASH', 'Language pack ' + pack.key + ': manifest.json does not match the SHA-256 built into VIPER — not loaded.');
        }
        const manifest = JSON.parse(mbuf.toString('utf8'));
        const byPath = new Map(manifest.files.map(f => [f.path, f]));
        const dir = this.path.dirname(pack.manifestPath);
        const memories = [];
        const aligned = {};
        try {
            for (const [type, rel] of Object.entries(manifest.config.files)) {
                const entry = byPath.get(rel);
                if (!entry || !ALIGN[type]) throw new EngineError('PACK', 'Language pack ' + pack.key + ': ' + type + ' file is not listed — not loaded.');
                const abs = this.path.join(dir, ...rel.split('/'));
                const buf = this._readChecked(abs, entry.sha256, 'Language pack ' + pack.key + ': ' + rel);
                const am = new this.b.AlignedMemory(buf.byteLength, ALIGN[type]);
                am.getByteArrayView().set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
                memories.push(am);
                aligned[type] = am;
            }
            const vocabs = new this.b.AlignedMemoryList();
            if (aligned.vocab) vocabs.push_back(aligned.vocab);
            else { vocabs.push_back(aligned.srcvocab); vocabs.push_back(aligned.trgvocab); }
            // Source language must be the script-specific tag (zh-Hans / zh-Hant).
            const model = new this.b.TranslationModel(manifest.src, manifest.tgt, configText(MODEL_CONFIG),
                aligned.model, aligned.lex || null, vocabs, null);
            this.models.set(pack.key, { model, src: manifest.src, tgt: manifest.tgt, memories, vocabs });
            return { key: pack.key, cached: false };
        } catch (e) {
            for (const m of memories) { try { m.delete && m.delete(); } catch (_) {} }
            throw e;
        }
    }

    translateBatch(texts, opts) {
        const key = opts && opts.key;
        const m = this.models.get(key);
        if (!m) throw new EngineError('NOT_LOADED', 'Language pack ' + key + ' is not loaded.');
        const list = Array.isArray(texts) ? texts.map(t => (t == null ? '' : String(t))) : [];
        const out = new Array(list.length).fill('');
        const idx = [];
        for (let i = 0; i < list.length; i++) if (list[i].trim()) idx.push(i);
        if (!idx.length) return out;
        const msgs = new this.b.VectorString();
        const ropts = new this.b.VectorResponseOptions();
        try {
            for (const i of idx) { msgs.push_back(list[i]); ropts.push_back({ qualityScores: false, alignment: false, html: false }); }
            const r = this.svc.translate(m.model, msgs, ropts);
            try {
                if (r.size() !== idx.length) throw new EngineError('ENGINE', 'Translation engine returned ' + r.size() + ' results for ' + idx.length + ' texts.');
                for (let j = 0; j < idx.length; j++) out[idx[j]] = r.get(j).getTranslatedText();
            } finally { try { r.delete && r.delete(); } catch (_) {} }
        } finally {
            try { msgs.delete(); } catch (_) {}
            try { ropts.delete(); } catch (_) {}
        }
        return out;
    }

    unload(key) {
        const keys = key ? [key] : [...this.models.keys()];
        for (const k of keys) {
            const m = this.models.get(k);
            if (!m) continue;
            try { m.model.delete && m.model.delete(); } catch (_) {}
            try { m.vocabs && m.vocabs.delete && m.vocabs.delete(); } catch (_) {}
            for (const am of m.memories) { try { am.delete && am.delete(); } catch (_) {} }
            this.models.delete(k);
        }
        return { unloaded: keys };
    }

    loadedKeys() { return [...this.models.keys()]; }
}

module.exports = { BergamotWasmAdapter, EngineError, MODEL_CONFIG, configText };
