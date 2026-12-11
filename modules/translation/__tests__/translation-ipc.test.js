/**
 * Translation IPC wiring — fake ipcMain / shell / manager (no Electron).
 * Run: node modules\translation\__tests__\translation-ipc.test.js
 */
'use strict';
const { registerTranslationIpc, TEST_LINES } = require('../translation-ipc.js');
const PL = require('../pack-list.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

function setup(opts) {
    const handlers = {};
    const opened = [];
    const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const mgr = {
        rootDir: 'C:\\fake\\language-packs',
        list: async () => ({
            packs: [{ key: 'zh-Hans-en@1.0.0', src: 'zh-Hans', tgt: 'en', enabled: true, dir: 'C:\\secret\\dir', filePath: 'C:\\secret\\file.vlpack' }],
            available: [], catalog: [{ key: 'zh-Hans-en@1.0.0' }], summary: {}, engine: {},
        }),
    };
    const shell = Object.assign({ openExternal: async (u) => { opened.push(u); }, openPath: async () => '' }, (opts && opts.shell) || {});
    registerTranslationIpc(ipcMain, mgr, Object.assign({ shell, releasePage: PL.RELEASE_PAGE }, opts || {}, { shell }));
    return { handlers, opened };
}

(async () => {
    {
        const { handlers, opened } = setup();
        ok('handler registered', typeof handlers['translation-pack-open-download-page'] === 'function');
        const r = await handlers['translation-pack-open-download-page']({}, 'https://evil.example/');
        ok('opens only the compiled-in release page (args ignored)', r.ok && opened.length === 1 && opened[0] === PL.RELEASE_PAGE && r.url === PL.RELEASE_PAGE, { r, opened });
        const l = await handlers['translation-packs-list']();
        ok('list returns releasePage + catalog', l.ok && l.releasePage === PL.RELEASE_PAGE && Array.isArray(l.catalog) && l.catalog.length === 1);
        ok('list strips disk paths', !('dir' in l.packs[0]) && !('filePath' in l.packs[0]));
    }
    {
        const { handlers, opened } = setup({ releasePage: null });
        const r = await handlers['translation-pack-open-download-page']();
        ok('no release page → UNAVAILABLE, nothing opened', !r.ok && r.code === 'UNAVAILABLE' && opened.length === 0);
    }
    {
        const { handlers, opened } = setup({ releasePage: 'http://insecure.example/' });
        const r = await handlers['translation-pack-open-download-page']();
        ok('non-https release page refused', !r.ok && opened.length === 0);
    }
    {
        const { handlers } = setup({ shell: { openExternal: async () => { throw new Error('no browser'); } } });
        const r = await handlers['translation-pack-open-download-page']();
        ok('openExternal failure reported', !r.ok && /no browser/.test(r.error));
    }
    ok('every listed language has a test line', PL.BUILTIN_PACKS.every(b => typeof TEST_LINES[b.src] === 'string' && TEST_LINES[b.src].length > 0), PL.BUILTIN_PACKS.filter(b => !TEST_LINES[b.src]).map(b => b.src));

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crashed ' + (e && e.stack)); process.exit(1); });
