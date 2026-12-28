'use strict';
// Synthetic-only acceptance tests for warrant-production-path.js and the
// warrant file handlers wired around it (save-warrant-file,
// select-production-zip, resolve-warrant-path, delete-warrant-files plus the
// case-detail renderer blocks that call them — lifted by source slice).
// Uses fresh mkdtemp directories; removes only those directories at the end.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { productionDirectory } = require('../warrant-production-path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-wpp-'));
let passed = 0;
let skipped = 0;

function test(name, fn) {
    const root = fs.mkdtempSync(path.join(tmp, 'case-'));
    try {
        fn(root);
        passed++;
        console.log(`ok - ${name}`);
    } catch (e) {
        console.error(`not ok - ${name}: ${e.message}`);
        process.exitCode = 1;
    }
}

function entries(root) {
    return fs.existsSync(root) ? fs.readdirSync(root).sort() : [];
}

try {
    test('safe labels with traversal punctuation stay as one child of root', (root) => {
        const dir = productionDirectory(root, {
            warrantId: 'w-1', issuedTo: '../../etc:passwd*?', warrantType: 'Cloud\\..\\X|<>"',
        });
        assert.strictEqual(path.dirname(dir), root);
        const name = path.basename(dir);
        assert.ok(!/[\\/<>:"|?*]/.test(name), `unsafe chars in ${name}`);
        assert.ok(!name.endsWith('.') && !name.endsWith(' '));
        assert.ok(name.endsWith(' - w-1'));
        assert.ok(fs.statSync(dir).isDirectory());
    });

    test('long labels are truncated to 48 characters before the ID suffix', (root) => {
        const dir = productionDirectory(root, {
            warrantId: 'w2', issuedTo: 'A'.repeat(200), warrantType: 'B'.repeat(200),
        });
        const name = path.basename(dir);
        assert.strictEqual(name, `${'A'.repeat(48)} - ${'B'.repeat(48)} - w2`);
    });

    test('same labels with different IDs are isolated', (root) => {
        const a = productionDirectory(root, { warrantId: 'id-a', issuedTo: 'Acme', warrantType: 'Phone' });
        const b = productionDirectory(root, { warrantId: 'id-b', issuedTo: 'Acme', warrantType: 'Phone' });
        assert.notStrictEqual(a, b);
        assert.strictEqual(entries(root).length, 2);
    });

    test('folder is reused after entity/type label edit', (root) => {
        const first = productionDirectory(root, { warrantId: 'w1', issuedTo: 'Alpha', warrantType: 'Phone' });
        const again = productionDirectory(root, { warrantId: 'w1', issuedTo: 'Beta', warrantType: 'Cloud' });
        assert.strictEqual(again, first);
        assert.strictEqual(entries(root).length, 1);
        assert.ok(path.basename(first).startsWith('Alpha - Phone'));
    });

    test('missing labels fall back to Warrant / Production', (root) => {
        const dir = productionDirectory(root, { warrantId: 'w3' });
        assert.strictEqual(path.basename(dir), 'Warrant - Production - w3');
        const blank = productionDirectory(root, { warrantId: 'w4', issuedTo: '   ', warrantType: '. .' });
        assert.strictEqual(path.basename(blank), 'Warrant - Production - w4');
    });

    test('invalid IDs are rejected', (root) => {
        for (const bad of ['../x', 'a b', 'a/b', 'a\\b', 'x'.repeat(81), ' ', 'w;rm', 'w.1']) {
            assert.throws(() => productionDirectory(root, { warrantId: bad, issuedTo: 'A' }), /Invalid warrant ID/, bad);
        }
        assert.strictEqual(entries(root).length, 0);
    });

    test('no ID returns root and creates nothing', (root) => {
        assert.strictEqual(productionDirectory(root, { issuedTo: 'Acme', warrantType: 'Phone' }), root);
        assert.strictEqual(productionDirectory(root, { warrantId: '', issuedTo: 'Acme' }), root);
        assert.strictEqual(productionDirectory(root, { warrantId: null }), root);
        assert.strictEqual(entries(root).length, 0);
    });

    test('create=false resolves path without mkdir', (root) => {
        const dir = productionDirectory(root, { warrantId: 'w5', issuedTo: 'Acme', warrantType: 'Phone' }, false);
        assert.strictEqual(path.dirname(dir), root);
        assert.ok(!fs.existsSync(dir));
        assert.strictEqual(entries(root).length, 0);
    });

    test('create=false still finds an existing folder for the ID', (root) => {
        const made = productionDirectory(root, { warrantId: 'w6', issuedTo: 'Acme', warrantType: 'Phone' });
        const found = productionDirectory(root, { warrantId: 'w6', issuedTo: 'Other' }, false);
        assert.strictEqual(found, made);
    });

    test('existing flat legacy files are untouched', (root) => {
        const legacy = path.join(root, 'w7-old-production.zip');
        fs.writeFileSync(legacy, 'legacy-bytes');
        const before = fs.statSync(legacy).mtimeMs;
        const dir = productionDirectory(root, { warrantId: 'w7', issuedTo: 'Acme', warrantType: 'Phone' });
        assert.strictEqual(fs.readFileSync(legacy, 'utf8'), 'legacy-bytes');
        assert.strictEqual(fs.statSync(legacy).mtimeMs, before);
        assert.ok(fs.existsSync(dir));
        assert.deepStrictEqual(entries(root).sort(), ['w7-old-production.zip', path.basename(dir)].sort());
    });

    test('a plain file named like the production folder is not treated as a folder', (root) => {
        fs.writeFileSync(path.join(root, 'Acme - Phone - w8'), 'not a dir');
        assert.throws(() => productionDirectory(root, { warrantId: 'w8', issuedTo: 'Acme', warrantType: 'Phone' }));
    });

    test('symlinked production folder is rejected', (root) => {
        const target = fs.mkdtempSync(path.join(tmp, 'target-'));
        const link = path.join(root, 'Acme - Phone - w9');
        try {
            fs.symlinkSync(target, link, 'junction');
        } catch (e) {
            skipped++;
            console.log(`skip - symlink rejection (${e.code || e.message})`);
            return;
        }
        assert.throws(() => productionDirectory(root, { warrantId: 'w9', issuedTo: 'Acme', warrantType: 'Phone' }),
            /Invalid production directory/);
        assert.strictEqual(entries(target).length, 0);
    });
} finally {
    // Remove only the temp directory this test created.
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${skipped} skipped`);

// ═════════════════════════════════════════════════════════════════════════
//  Warrant file IPC handlers + renderer wiring (source-sliced, synthetic)
// ═════════════════════════════════════════════════════════════════════════

const REPO = path.join(__dirname, '..', '..', '..');
const MAIN = fs.readFileSync(path.join(REPO, 'electron-main.js'), 'utf8').replace(/\r\n/g, '\n');
const DETAIL = fs.readFileSync(path.join(REPO, 'case-detail-with-analytics.html'), 'utf8').replace(/\r\n/g, '\n');
const WPP_LIB = fs.readFileSync(path.join(REPO, 'modules', '_shared', 'warrant-production-path.js'), 'utf8');

// Slice from `startAnchor` up to (not including) `endAnchor`.
function slice(src, startAnchor, endAnchor, label, from) {
    const a = src.indexOf(startAnchor, from || 0);
    assert.ok(a !== -1, `anchor present: ${label} start`);
    const b = src.indexOf(endAnchor, a);
    assert.ok(b !== -1, `anchor present: ${label} end`);
    return src.slice(a, b);
}
// An IPC handler: from its ipcMain.handle line to the closing `});`.
function handler(name) {
    const start = `ipcMain.handle('${name}'`;
    const a = MAIN.indexOf(start);
    assert.ok(a !== -1, `the ${name} handler is still in electron-main.js`);
    const b = MAIN.indexOf('\n});', a);
    return MAIN.slice(a, b + 4);
}

const WPP_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-wpp-ipc-'));
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-wpp-ud-'));
const at = (...p) => path.join(WPP_TMP, ...p);
const mk = (full, body) => {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    return full;
};
const exists = (p) => fs.existsSync(p);

// A Field Security stub. Records what the handlers encrypted, and decrypts
// our own prefix so read-back checks can verify round trips.
const HDR = Buffer.from('VIPENC');
const securityStub = {
    unlocked: true,
    encrypted: [],
    isEnabled() { return true; },
    isUnlocked() { return this.unlocked; },
    encryptBuffer(b) { const out = Buffer.concat([HDR, b]); this.encrypted.push(out); return out; },
    isEncryptedBuffer(raw) { return raw.slice(0, HDR.length).equals(HDR); },
    decryptBuffer(raw) { return raw.slice(HDR.length); }
};
const quietConsole = { log() {}, error() {}, warn() {} };

// ─── Main-process sandbox: the four handlers lifted from electron-main.js ──
const HANDLERS = {};
const DIALOG_RESULT = { canceled: true, filePaths: [] };
const DIALOG_CALLS = [];
const RESTORE_FOCUS = [];
const mainEnv = {
    ipcMain: { handle: (name, fn) => { HANDLERS[name] = fn; } },
    dialog: { showOpenDialog: async (win) => { DIALOG_CALLS.push(win); return DIALOG_RESULT; } },
    mainWindow: { fake: true },
    restoreFocus: () => { RESTORE_FOCUS.push(1); },
    require: (m) => (m === './modules/_shared/warrant-production-path'
        ? require('../warrant-production-path')
        : require(m)),
    path, fs, console: quietConsole, process, os,
    casesDir: WPP_TMP,
    security: securityStub,
    Buffer, String, Array, Object, Error, Promise, Set, Map, JSON, Date, Number, Math,
    setTimeout, setImmediate
};
mainEnv.globalThis = mainEnv;
vm.createContext(mainEnv);
// Handlers get productionDirectory via mainEnv.require → the real module.
vm.runInContext([
    handler('save-warrant-file'),
    handler('select-production-zip'),
    handler('resolve-warrant-path'),
    handler('delete-warrant-files'),
].join('\n') + '\n', mainEnv);
const saveFile = HANDLERS['save-warrant-file'];
const selectZip = HANDLERS['select-production-zip'];
const resolvePath = HANDLERS['resolve-warrant-path'];
const deleteFiles = HANDLERS['delete-warrant-files'];
assert.strictEqual(typeof saveFile, 'function', 'save-warrant-file lifted');
assert.strictEqual(typeof selectZip, 'function', 'select-production-zip lifted');
assert.strictEqual(typeof resolvePath, 'function', 'resolve-warrant-path lifted');
assert.strictEqual(typeof deleteFiles, 'function', 'delete-warrant-files lifted');

// ─── Renderer sandbox: the warrant blocks lifted from the case page ───────
// handleFiles (folder/plain uploads), the ZIP branch, uploadCourtReturn and
// removeWarrantFile are each sliced so later edits to neighbours cannot
// silently break what these tests cover.
const HANDLE_FILES = slice(DETAIL,
    'const handleFiles = async (files) => {',
    "document.getElementById('prodUploadFolder').onclick", 'renderer handleFiles');
const ZIP_BRANCH = slice(DETAIL,
    "document.getElementById('prodUploadZip').onclick = async () => {",
    "document.getElementById('prodUploadFiles').onclick", 'renderer zip branch');
const COURT_RETURN = slice(DETAIL,
    'function uploadCourtReturn(warrantId) {',
    'async function viewWarrantFile(warrantId, fileType)', 'renderer court return');
const SAVE_SIGNED = slice(DETAIL,
    '// Save warrant PDF to disk if a new file was selected',
    'if (editingWarrantId) {', 'renderer signed save');
const REMOVE_FILE = slice(DETAIL,
    'async function removeWarrantFile(warrantId, fileType) {',
    'async function viewWarrantProduction(warrant)', 'renderer remove file');

// DOM shims for the bits the lifted code touches. getElementById('prodUploadZip')
// hands back a setter-catcher so the UNMODIFIED click assignment registers the
// real handler; uploadCourtReturn's hidden <input> is recorded so tests can
// fire onchange directly.
const DOCUMENT_SHIM = `
const document = {
    createElement: () => { const el = { setAttribute() {}, click() {} }; globalThis.__lastInput = el; return el; },
    getElementById: (id) => (id === 'prodUploadZip'
        ? { set onclick(fn) { globalThis.prodUploadZip_onclick = fn; } }
        : { remove() {} }),
    body: { appendChild() {} },
};
const modal = { remove() {} };
// In the page these slices close over uploadProduction's own parameters;
// here they are sandbox globals the tests set before driving the blocks.
var warrantId;
`;

const STORE = {};
const AUDITS = [], TOASTS = [], RENDERS = [], SAVED = [], DIALOG_ARGS = [];
const R = {
    currentCase: { caseNumber: '26-CASE', id: 'c1' },
    caseWarrants: [],
    currentTab: 'warrants',
    _lsParse: (k, d) => { try { return k in STORE ? JSON.parse(STORE[k]) : d; } catch (_) { return d; } },
    audit: (evt, payload) => { AUDITS.push({ evt, payload }); },
    viperToast: (msg, type) => { TOASTS.push({ msg, type }); },
    showToast: (msg, type) => { TOASTS.push({ msg, type }); },
    viperConfirm: async (msg, opts) => { R.confirmLog.push({ msg, opts }); return R.confirmAnswers.shift() !== false; },
    saveWarrantsToStorage: () => { SAVED.push(1); },
    renderTabContent: (t) => { RENDERS.push(t); },
    confirmLog: [],
    confirmAnswers: [],
    localStorage: { setItem: (k, v) => { STORE[k] = v; } },
    console: quietConsole,
    String, Array, Object, Error, Promise, Set, Map, JSON, Date, Number, Math, isNaN
};
R.globalThis = R;
vm.createContext(R);
vm.runInContext(`${DOCUMENT_SHIM}\n${HANDLE_FILES}\n${ZIP_BRANCH}\n${COURT_RETURN}\n${REMOVE_FILE}\n` +
    'globalThis.__pageUploadCourtReturn = uploadCourtReturn;', R);
// The signed-save slice sits inside a bigger async function; wrap it so it
// can be driven directly, the way the rest of the blocks are driven.
R.saveSignedWarrant = async (file, warrantId) => {
    R.__sigFile = file;
    R.__sigId = warrantId;
    return await vm.runInContext(`(async (warrantFile, targetWarrantId, editingWarrantId) => {
${SAVE_SIGNED}
return { savedFilePath, savedFileName };
})(globalThis.__sigFile, globalThis.__sigId, undefined)`, R, { filename: 'saveSignedWarrant.js' });
};
// Driver shims: prodUploadZip_onclick is captured by the DOM shim above;
// handleFiles is a local const in the page, so re-export it for the tests.
R.__runZip = (warrantId) => { R.warrantId = warrantId; return vm.runInContext('prodUploadZip_onclick(warrantId)', R); };
R.__runHandleFiles = (files) => { R.__filesArg = files; return vm.runInContext('__handleFilesRef(__filesArg)', R); };
vm.runInContext('globalThis.__handleFilesRef = handleFiles;', R);
// uploadCourtReturn is a page function: call the captured original, then
// return the hidden input its shim recorded so tests can fire onchange.
R.uploadCourtReturn = (warrantId) => { R.warrantId = warrantId; vm.runInContext('__pageUploadCourtReturn(warrantId)', R); return vm.runInContext('globalThis.__lastInput', R); };
const DELETE_CALLS = [];
R.window = { electronAPI: {
    saveWarrantFile: (args) => saveFile(null, args),
    selectProductionZip: (args) => { DIALOG_ARGS.push(args); return selectZip(null, args); },
    resolveWarrantPath: (args) => resolvePath(null, args),
    deleteWarrantFiles: (args) => { DELETE_CALLS.push(args); return deleteFiles(null, args); },
} };
const reset = () => { AUDITS.length = 0; TOASTS.length = 0; RENDERS.length = 0; SAVED.length = 0; R.confirmLog.length = 0; DIALOG_ARGS.length = 0; };

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; }
    else { fail++; console.error('  FAIL: ' + label); }
}
function eq(actual, expected, label) {
    ok(actual === expected, label + ' — got ' + JSON.stringify(actual) +
       ', expected ' + JSON.stringify(expected));
}
function deepEq(actual, expected, label) {
    try { assert.deepStrictEqual(actual, expected); ok(true, label); }
    catch (e) { ok(false, label + ' — ' + String(e.message).split('\n')[0]); }
}

const CN = '26-CASE';
const ProdRoot = at(CN, 'Warrants', 'Production');
const groupOf = (id, root) => productionDirectory(root || ProdRoot, { warrantId: id }, false);
const fakeFile = (name, arr, type) => ({ name, size: arr.length, type,
    arrayBuffer: async () => new Uint8Array(arr).buffer });

(async () => {
try {
    // ───────────────────────────────────────────────────────────────────────
    console.log('\n1. save-warrant-file groups Production files (plain bytes)');
    securityStub.unlocked = false;
    securityStub.encrypted.length = 0;
    const ID1 = '1730000000001';
    const p1 = await saveFile(null, { caseNumber: CN, subfolder: 'Production',
        fileName: 'Search Warrant.pdf', fileData: [65, 66, 67],
        warrantId: ID1, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const g1 = groupOf(ID1);
    eq(p1, path.join(g1, `${ID1}__Search Warrant.pdf`), 'plain save lands in the grouped folder with the id prefix');
    ok(exists(g1), 'the grouped folder is created on demand');
    eq(path.basename(g1), `Acme Labs - Phone - ${ID1}`, 'folder name uses the entity/type labels');
    eq(fs.readFileSync(p1, 'utf8'), 'ABC', 'plain bytes are written verbatim');
    eq(securityStub.encrypted.length, 0, 'and Field Security did not encrypt them');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n2. save-warrant-file encrypts when Field Security is unlocked');
    securityStub.unlocked = true;
    const encBefore = securityStub.encrypted.length;
    const p2 = await saveFile(null, { caseNumber: CN, subfolder: 'Production',
        fileName: 'Cloud Dump.pdf', fileData: [88, 89, 90],
        warrantId: '1730000000011', issuedTo: 'Acme Labs', warrantType: 'Cloud' });
    const raw2 = fs.readFileSync(p2);
    ok(raw2.slice(0, HDR.length).equals(HDR), 'the file on disk starts with the encryption header');
    eq(securityStub.encrypted.length, encBefore + 1, 'encryptBuffer was used exactly once');
    eq(securityStub.decryptBuffer(raw2).toString(), 'XYZ', 'and decrypts back to the original bytes');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n3. the signed-warrant renderer save is unchanged (flat Signed folder)');
    securityStub.unlocked = false;
    reset();
    const ID3 = 1730000000041; // renderer ids are Date.now() numbers
    const sig = await R.saveSignedWarrant(fakeFile('Signed Warrant.pdf', [83, 71, 78], 'application/pdf'), ID3);
    eq(sig.savedFilePath, at(CN, 'Warrants', 'Signed', `${ID3}__Signed Warrant.pdf`), 'signed PDF stays in the flat Signed folder');
    eq(sig.savedFileName, 'Signed Warrant.pdf', 'and the renderer keeps the user-facing name');
    eq(fs.readFileSync(sig.savedFilePath, 'utf8'), 'SGN', 'plain bytes on disk');
    ok(!exists(groupOf(ID3, at(CN, 'Warrants', 'Signed'))), 'no grouping folder is created for Signed');
    eq(SAVED.length, 0, 'this block alone persists nothing yet');
    eq(TOASTS.length, 0, 'and no error toast fired');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n4. select-production-zip copies chosen ZIPs into the grouped folder');
    const ID4 = '1730000000021';
    const zipA = mk(path.join(UD, 'src', 'batch one.zip'), 'ZIP-A-BYTES');
    const zipB = mk(path.join(UD, 'src', 'batch two.zip'), 'ZIP-B-BYTES');
    DIALOG_RESULT.canceled = false;
    DIALOG_RESULT.filePaths = [zipA, zipB];
    DIALOG_CALLS.length = 0;
    const focused = RESTORE_FOCUS.length;
    const picked = await selectZip(null, { caseNumber: CN, warrantId: ID4, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    deepEq(DIALOG_CALLS, [mainEnv.mainWindow], 'the dialog opens on the main window');
    eq(RESTORE_FOCUS.length, focused + 1, 'and focus is restored afterwards');
    eq(picked.files.length, 2, 'both ZIPs are reported');
    const g4 = groupOf(ID4);
    eq(picked.files[0].name, 'batch one.zip', 'the original names are kept');
    eq(picked.files[0].path, path.join(g4, `${ID4}__batch one.zip`), 'each lands in the grouped folder with the id prefix');
    eq(picked.files[0].size, 11, 'sizes are the source file sizes');
    eq(picked.files[0].type, 'application/zip', 'and the type is zip');
    eq(fs.readFileSync(picked.files[0].path, 'utf8'), 'ZIP-A-BYTES', 'bytes copied verbatim (Field Security off)');
    eq(fs.readFileSync(picked.files[1].path, 'utf8'), 'ZIP-B-BYTES', 'second ZIP too');

    DIALOG_RESULT.canceled = true;
    DIALOG_RESULT.filePaths = [];
    const canceled = await selectZip(null, { caseNumber: CN, warrantId: ID4, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    ok(canceled && Array.isArray(canceled.files) && canceled.files.length === 0,
        'a canceled dialog returns no files');
    eq(RESTORE_FOCUS.length, focused + 2, 'focus restored even on cancel');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n5. the renderer ZIP upload wires owner labels, storage, audit and evidence mirror');
    const WID = 1730000000031;
    R.caseWarrants = [{ id: WID, issuedTo: 'Acme Labs', type: 'Phone', hasProduction: false }];
    reset();
    DIALOG_RESULT.canceled = false;
    DIALOG_RESULT.filePaths = [zipA, zipB];
    DIALOG_ARGS.length = 0;
    await R.__runZip(WID);
    const zipArgs = DIALOG_ARGS[0];
    eq(zipArgs.caseNumber, CN, 'the renderer passes the case number');
    eq(zipArgs.warrantId, WID, 'the warrant id');
    eq(zipArgs.issuedTo, 'Acme Labs', 'the owner label');
    eq(zipArgs.warrantType, 'Phone', 'and the warrant type');
    const w = R.caseWarrants[0];
    eq(w.hasProduction, true, 'the warrant is marked as having production');
    eq(w.productionFileCount, 2, 'with the file count');
    eq(w.productionFiles.length, 2, 'and the saved file list');
    const g5 = productionDirectory(ProdRoot, { warrantId: WID }, false);
    eq(w.productionFiles[0].path, path.join(g5, `${WID}__batch one.zip`), 'paths point into the grouped folder');
    ok(exists(w.productionFiles[0].path), 'and the files really landed on disk');
    eq(AUDITS.length, 1, 'one audit was written');
    eq(AUDITS[0].evt, 'warrant_return_imported', 'naming the import');
    eq(AUDITS[0].payload.source, 'zip', 'from the ZIP path');
    eq(AUDITS[0].payload.file_count, 2, 'with the file count');
    eq(SAVED.length, 1, 'warrants were persisted');
    deepEq([...RENDERS], ['warrants'], 'and the warrants tab re-rendered');
    const ev = JSON.parse(STORE.viperCaseEvidence)[CN];
    eq(ev.length, 1, 'the production was mirrored to the evidence tab');
    eq(ev[0].warrantId, WID, 'under this warrant');
    eq(ev[0].tag, 'Warrant Production - Acme Labs', 'with the owner tag');
    eq(ev[0].fileCount, 2, 'and the file count');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n6. handleFiles saves each plain file through the same grouped save');
    reset();
    await R.__runHandleFiles([fakeFile('Report.pdf', [49, 50], 'application/pdf')]);
    eq(w.productionFileCount, 1, 'the count reflects the new upload');
    eq(w.productionFiles[0].path, path.join(g5, `${WID}__Report.pdf`), 'grouped save path');
    eq(fs.readFileSync(w.productionFiles[0].path, 'utf8'), '12', 'plain bytes on disk');
    eq(AUDITS[0].payload.source, 'folder', 'audited as the folder source');
    const ev2 = JSON.parse(STORE.viperCaseEvidence)[CN];
    eq(ev2.length, 1, 'the existing evidence entry was reused');
    eq(ev2[0].fileCount, 1, 'and updated, not duplicated');
    eq(ev2[0].files.length, 1, 'with the fresh file list');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n7. resolve-warrant-path still finds legacy flat files');
    const IDL = '1730000000042';
    const legacyPrefixed = mk(path.join(ProdRoot, `${IDL}__legacy.pdf`), 'legacy');
    const legacyBare = mk(path.join(ProdRoot, 'bare legacy.pdf'), 'bare');
    const legacySigned = mk(at(CN, 'Warrants', 'Signed', 'old signed.pdf'), 'oldsig');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'legacy.pdf', warrantId: IDL }),
        legacyPrefixed, 'id-prefixed flat file found');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'bare legacy.pdf' }),
        legacyBare, 'bare legacy filename found without an id');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Signed', fileName: 'old signed.pdf', warrantId: 'whatever' }),
        legacySigned, 'non-Production subfolders are never grouped');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n8. resolve-warrant-path checks the grouped folder first');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Search Warrant.pdf', warrantId: ID1 }),
        p1, 'the grouped file wins');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Not There.pdf', warrantId: ID1 }),
        null, 'a missing filename resolves to null');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'nothing.pdf', warrantId: 'no-such' }),
        null, 'and so does an unknown warrant');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n9. resolve-warrant-path never returns another warrant\u2019s file');
    const IDA = '1730000000051', IDB = '1730000000052';
    const anchorGrouped = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Anchor.pdf',
        fileData: [1], warrantId: IDA, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const gB = productionDirectory(ProdRoot, { warrantId: IDB, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const docB = path.join(gB, `${IDB}__Doc.pdf`);
    fs.writeFileSync(docB, 'B');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Doc.pdf', warrantId: IDA }),
        null, 'warrant A does not get warrant B\u2019s Doc.pdf');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Doc.pdf', warrantId: IDB }),
        docB, 'warrant B gets its own grouped file');
    eq(await resolvePath(null, { caseNumber: CN, subfolder: 'Production', fileName: 'Anchor.pdf', warrantId: IDA }),
        anchorGrouped, 'the grouped file is what comes back for its own warrant');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n10. delete-warrant-files sweeps flat + grouped owned files and nothing else');
    const IDDA = '1730000000061', IDDB = '1730000000062';
    const dA1 = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'a1.pdf',
        fileData: [1], warrantId: IDDA, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const dA2 = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'a2.pdf',
        fileData: [2], warrantId: IDDA, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const dB = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'b1.pdf',
        fileData: [3], warrantId: IDDB, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const flatOwned = mk(path.join(ProdRoot, `${IDDA}__old flat.pdf`), 'old');
    const unowned = mk(path.join(ProdRoot, 'unrelated.pdf'), 'un');
    const readme = mk(path.join(groupOf(IDDA), 'README.txt'), 'keep');
    const signedSibling = mk(at(CN, 'Warrants', 'Signed', `${IDDA}__signed.pdf`), 'sig');
    const res = await deleteFiles(null, { caseNumber: CN, subfolder: 'Production', warrantId: IDDA });
    eq(res.success, true, 'the sweep succeeds');
    deepEq(Array.from(res.deleted, (p) => path.basename(p)).sort(),
        [`${IDDA}__a1.pdf`, `${IDDA}__a2.pdf`, `${IDDA}__old flat.pdf`].sort(),
        'grouped and legacy flat owned files are all deleted');
    eq(res.skipped.length, 0, 'with nothing skipped');
    ok(!exists(dA1) && !exists(dA2) && !exists(flatOwned), 'the owned files are gone');
    ok(exists(dB), 'the sibling warrant\u2019s file survives');
    ok(exists(unowned), 'an unowned file in the same folder survives');
    ok(exists(readme), 'an unprefixed file inside the grouped folder survives');
    ok(exists(signedSibling), 'the same id in another subfolder survives');
    deepEq(entries(groupOf(IDDA)), ['README.txt'], 'the emptied group keeps only unowned files');

    const one = await deleteFiles(null, { filePath: unowned });
    deepEq(Array.from(one.deleted), [unowned], 'an explicit path is deleted');
    const outside = mk(path.join(UD, 'outside.bin'), 'nope');
    const rej = await deleteFiles(null, { filePath: outside });
    deepEq(Array.from(rej.skipped, (s) => s.reason), ['outside cases dir'], 'a path outside cases dir is refused');
    ok(exists(outside), 'and is left on disk');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n11. removeWarrantFile clears the reference and deletes owned files on disk');
    const IDRM = 1730000000071;
    const rp1 = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'r1.pdf',
        fileData: [1], warrantId: IDRM, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    const rp2 = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'r2.pdf',
        fileData: [2], warrantId: IDRM, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    R.caseWarrants = [{ id: IDRM, issuedTo: 'Acme Labs', type: 'Phone', hasProduction: true,
        productionFileCount: 2,
        productionFiles: [{ name: 'r1.pdf', path: rp1 }, { name: 'r2.pdf', path: rp2 }] }];
    reset();
    DELETE_CALLS.length = 0;
    R.confirmAnswers = [true, true];
    await R.removeWarrantFile(IDRM, 'production');
    eq(DELETE_CALLS.length, 1, 'one delete IPC was sent');
    const call = DELETE_CALLS[0];
    eq(call.caseNumber, CN, 'carrying the case number');
    eq(call.subfolder, 'Production', 'and subfolder');
    eq(call.warrantId, IDRM, 'and warrant id');
    deepEq(Array.from(call.filePaths), [rp1, rp2], 'and the recorded file paths');
    const wrm = R.caseWarrants[0];
    eq(wrm.hasProduction, false, 'the reference is cleared');
    eq(wrm.productionFiles.length, 0, 'along with the file list');
    eq(SAVED.length, 1, 'warrants persisted');
    eq(R.confirmLog.length, 2, 'both confirmations were asked');
    ok(R.confirmLog[1].opts.danger === true, 'the disk-delete question is marked dangerous');
    ok(TOASTS.some((t) => String(t.msg).includes('2 files deleted from disk')), 'and the toast names the deleted count');
    ok(!exists(rp1) && !exists(rp2), 'the files are really gone');

    console.log('\n12. removeWarrantFile keeps files on disk when the officer declines');
    const IDRM2 = 1730000000072;
    const rp3 = await saveFile(null, { caseNumber: CN, subfolder: 'Production', fileName: 'k1.pdf',
        fileData: [3], warrantId: IDRM2, issuedTo: 'Acme Labs', warrantType: 'Phone' });
    R.caseWarrants = [{ id: IDRM2, issuedTo: 'Acme Labs', type: 'Phone', hasProduction: true,
        productionFileCount: 1, productionFiles: [{ name: 'k1.pdf', path: rp3 }] }];
    reset();
    DELETE_CALLS.length = 0;
    R.confirmAnswers = [true, false];
    await R.removeWarrantFile(IDRM2, 'production');
    eq(DELETE_CALLS.length, 0, 'no delete IPC was sent');
    ok(exists(rp3), 'the file stays on disk');
    eq(R.caseWarrants[0].hasProduction, false, 'but the reference is still cleared');
    ok(TOASTS.some((t) => String(t.msg).includes('you can now re-upload')), 'with the keep-on-disk toast');

    console.log('\n13. removeWarrantFile does nothing when the first confirm is declined');
    R.caseWarrants = [{ id: IDRM2, issuedTo: 'Acme Labs', type: 'Phone', hasProduction: true,
        productionFileCount: 1, productionFiles: [{ name: 'k1.pdf', path: rp3 }] }];
    reset();
    DELETE_CALLS.length = 0;
    R.confirmAnswers = [false];
    await R.removeWarrantFile(IDRM2, 'production');
    eq(DELETE_CALLS.length, 0, 'no delete IPC');
    eq(R.caseWarrants[0].hasProduction, true, 'the reference is untouched');
    eq(SAVED.length, 0, 'and nothing was persisted');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n14. the court-return upload stays flat in CourtReturn');
    const IDCR = 1730000000081;
    R.caseWarrants = [{ id: IDCR, issuedTo: 'Acme Labs', type: 'Phone' }];
    reset();
    const crInput = R.uploadCourtReturn(IDCR);
    ok(crInput && typeof crInput.onchange === 'function', 'the upload drives a hidden input');
    await crInput.onchange({ target: { files: [fakeFile('Court Return.pdf', [1, 2, 3, 4, 5], 'application/pdf')] } });
    const wcr = R.caseWarrants[0];
    eq(wcr.hasCourtReturn, true, 'the warrant is marked as returned');
    eq(wcr.courtReturnFile.path, at(CN, 'Warrants', 'CourtReturn', `${IDCR}__Court Return.pdf`), 'saved flat in CourtReturn with the id prefix');
    eq(wcr.courtReturnFile.name, 'Court Return.pdf', 'with the original name');
    eq(fs.readFileSync(wcr.courtReturnFile.path, 'utf8'), '\u0001\u0002\u0003\u0004\u0005', 'plain bytes on disk');
    ok(SAVED.length >= 1 && RENDERS[RENDERS.length - 1] === 'warrants', 'persisted and re-rendered');

    // ───────────────────────────────────────────────────────────────────────
    console.log('\n15. an invalid warrant id is refused and writes nothing');
    const beforeEntries = entries(ProdRoot).length;
    try {
        await assert.rejects(() => saveFile(null, { caseNumber: CN, subfolder: 'Production',
            fileName: 'x.pdf', fileData: [1], warrantId: 'bad id', issuedTo: 'Acme Labs', warrantType: 'Phone' }),
            /Invalid warrant ID/, 'an invalid warrant id is refused');
        ok(true, 'an invalid warrant id is refused');
    } catch (e) { ok(false, 'an invalid warrant id is refused — ' + String(e.message).split('\n')[0]); }
    eq(entries(ProdRoot).length, beforeEntries, 'and writes nothing');

    console.log('\n16. preload and renderer stay wired to the real channels');
    const PRELOAD = fs.readFileSync(path.join(REPO, 'preload.js'), 'utf8').replace(/\r\n/g, '\n');
    ok(PRELOAD.includes("saveWarrantFile: (data) => ipcRenderer.invoke('save-warrant-file', data)"), 'saveWarrantFile mapped');
    ok(PRELOAD.includes("selectProductionZip: (data) => ipcRenderer.invoke('select-production-zip', data)"), 'selectProductionZip mapped');
    ok(PRELOAD.includes("resolveWarrantPath: (data) => ipcRenderer.invoke('resolve-warrant-path', data)"), 'resolveWarrantPath mapped');
    ok(PRELOAD.includes("deleteWarrantFiles: (opts) => ipcRenderer.invoke('delete-warrant-files', opts)"), 'deleteWarrantFiles mapped');
} finally {
    // Remove only the temp directories this test created.
    fs.rmSync(WPP_TMP, { recursive: true, force: true });
    fs.rmSync(UD, { recursive: true, force: true });
}

console.log(`\nWarrant IPC handlers: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
})();
