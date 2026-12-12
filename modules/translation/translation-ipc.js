/**
 * Translation IPC (main process) — Settings › Language packs.
 *
 * Channels (all ipcMain.handle):
 *   translation-packs-list                 → { packs, available, catalog, summary, engine, rootDir, releasePage }
 *   translation-pack-install-file  {filePath?}  (file picker when no path)
 *   translation-pack-reimport      key     re-run install on the file a failed entry came from
 *   translation-pack-download      key     progress on 'translation-pack-progress'
 *   translation-pack-download-cancel key
 *   translation-pack-remove        key     IN_USE while a job uses it
 *   translation-pack-restore       key     bundled pack turned back on
 *   translation-pack-open-folder
 *   translation-pack-open-download-page   opens the language-packs release page in the browser
 *   translation-pack-license       key | 'engine'
 *   translation-set-enabled        bool    audit only (the setting lives in localStorage)
 *   translation-pack-test          key     developer builds only: translate one example line
 *
 * Paths on disk are not sent to the page except the pack folder (for "Open
 * pack folder").
 */
'use strict';

const TEST_LINES = {          // example text, one short line per language
    'zh-Hans': '你好，明天见。',
    'zh-Hant': '你好，明天見。',
    es: 'Hola, nos vemos mañana.',
    ar: 'مرحبا، أراك غدا.',
    vi: 'Xin chào, hẹn gặp lại ngày mai.',
    ru: 'Привет, увидимся завтра.',
    ko: '안녕하세요, 내일 봐요.',
    ja: 'こんにちは、また明日。',
    pt: 'Olá, até amanhã.',
    fr: 'Bonjour, à demain.',
    fa: 'سلام، فردا می‌بینمت.',
    hi: 'नमस्ते, कल मिलते हैं।',
    ur: 'ہیلو، کل ملتے ہیں۔',
    tl: 'Kumusta, kita tayo bukas.',
    uk: 'Привіт, побачимося завтра.',
    tr: 'Merhaba, yarın görüşürüz.',
    th: 'สวัสดี แล้วพบกันพรุ่งนี้',
    de: 'Hallo, bis morgen.',
    it: 'Ciao, a domani.',
    pl: 'Cześć, do zobaczenia jutro.',
};

function registerTranslationIpc(ipcMain, mgr, opts) {
    const o = opts || {};
    const host = o.host || null;
    const dialog = o.dialog;
    const shell = o.shell;
    const getWindow = o.getWindow || (() => null);
    const restoreFocus = o.restoreFocus || (() => {});
    const auditWrite = o.audit || (() => {});
    const isDev = typeof o.isDev === 'function' ? o.isDev : () => !!o.isDev;
    const engineLicense = o.engineLicense || (() => null);
    const releasePage = o.releasePage || null;
    const downloads = new Map();     // key -> AbortController

    const strip = (r) => {
        if (!r) return r;
        r.packs = r.packs.map(p => { const c = Object.assign({}, p); delete c.dir; delete c.filePath; return c; });
        return r;
    };
    const fail = (e) => ({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' });

    ipcMain.handle('translation-packs-list', async () => {
        try {
            const r = strip(await mgr.list());
            r.ok = true;
            r.rootDir = mgr.rootDir;
            r.downloading = [...downloads.keys()];
            r.canTest = isDev() && !!host;
            r.releasePage = releasePage;
            return r;
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-install-file', async (event, args) => {
        try {
            let filePath = args && args.filePath;
            if (!filePath) {
                const res = await dialog.showOpenDialog(getWindow() || undefined, {
                    title: 'Install a VIPER language pack',
                    properties: ['openFile'],
                    filters: [{ name: 'VIPER language pack', extensions: ['vlpack'] }],
                });
                restoreFocus();
                if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, code: 'CANCELLED' };
                filePath = res.filePaths[0];
            }
            return await mgr.installFromFile(filePath, { source: 'file' });
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-reimport', async (event, key) => {
        try {
            const { packs } = await mgr.list();
            const p = packs.find(x => x.key === key && x.canReimport && x.filePath);
            if (!p) return { ok: false, code: 'NOT_FOUND', error: 'The original file is not known — use "Install from file…".' };
            return await mgr.installFromFile(p.filePath, { source: 'file' });
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-download', async (event, key) => {
        if (downloads.has(key)) return { ok: false, code: 'BUSY', error: 'This pack is already downloading.' };
        const ac = new AbortController();
        downloads.set(key, ac);
        const sender = event.sender;
        let lastSent = 0;
        try {
            return await mgr.download(key, {
                signal: ac.signal,
                onProgress: ({ received, total }) => {
                    const t = Date.now();
                    if (t - lastSent < 200 && received !== total) return;
                    lastSent = t;
                    try { if (!sender.isDestroyed()) sender.send('translation-pack-progress', { key, received, total }); } catch (_) {}
                },
            });
        } catch (e) { return fail(e); }
        finally {
            downloads.delete(key);
            try { if (!sender.isDestroyed()) sender.send('translation-pack-progress', { key, done: true }); } catch (_) {}
        }
    });

    ipcMain.handle('translation-pack-download-cancel', async (event, key) => {
        const ac = downloads.get(key);
        if (ac) ac.abort();
        return { ok: !!ac };
    });

    ipcMain.handle('translation-pack-remove', async (event, key) => {
        try {
            const { packs } = await mgr.list();
            const p = packs.find(x => x.key === key);
            if (p && p.inUse) return { ok: false, code: 'IN_USE', error: 'This pack is being used by a translation job. Wait for it to finish (or cancel it), then remove the pack.' };
            if (host && p && (p.canRemove)) await host.unloadPack(key);
            return await mgr.remove(key);
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-restore', async (event, key) => {
        try { return await mgr.restore(key); } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-open-folder', async () => {
        try {
            require('fs').mkdirSync(mgr.rootDir, { recursive: true });
            const err = await shell.openPath(mgr.rootDir);
            return err ? { ok: false, error: err } : { ok: true };
        } catch (e) { return fail(e); }
    });

    // Opens the fixed release page (compiled-in constant) in the user's browser,
    // so packs can be fetched on another computer and carried over on USB.
    // Nothing from the page is passed through.
    ipcMain.handle('translation-pack-open-download-page', async () => {
        try {
            if (!/^https:\/\//.test(String(releasePage || ''))) return { ok: false, code: 'UNAVAILABLE', error: 'This build has no download page.' };
            await shell.openExternal(releasePage);
            return { ok: true, url: releasePage };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-pack-license', async (event, key) => {
        try {
            if (key === 'engine') { const l = engineLicense(); return l ? Object.assign({ ok: true }, l) : { ok: false, error: 'Engine licence not found.' }; }
            const r = await mgr.licenseText(key);
            return r ? Object.assign({ ok: true }, r) : { ok: false, code: 'NOT_FOUND', error: 'No such pack.' };
        } catch (e) { return fail(e); }
    });

    ipcMain.handle('translation-set-enabled', async (event, enabled) => {
        try { auditWrite('SETTINGS_CHANGED', { setting: 'translation_enabled', value: !!enabled }); } catch (_) {}
        return { ok: true, enabled: !!enabled };
    });

    ipcMain.handle('translation-pack-test', async (event, key) => {
        if (!isDev() || !host) return { ok: false, code: 'DEV_ONLY', error: 'Pack test is available in developer builds only.' };
        try {
            const { packs } = await mgr.list();
            const p = packs.find(x => x.key === key && x.enabled);
            if (!p) return { ok: false, code: 'NOT_FOUND', error: 'That pack is not ready.' };
            const line = TEST_LINES[p.src];
            if (!line) return { ok: false, code: 'NO_SAMPLE', error: 'No example line for ' + p.src + '.' };
            const t0 = Date.now();
            const r = await host.translate([line], { src: p.src, tgt: p.tgt });
            return { ok: true, input: line, output: r.texts[0], ms: Date.now() - t0, netAttempts: r.netAttempts, key: r.key };
        } catch (e) { return fail(e); }
    });
}

/**
 * Case translation channels (Mobile Parser message translation).
 *   translation-case-load    {caseNumber, noteKey}
 *   translation-confirm      {caseNumber, noteKey, langs, suggested, detector, counts}
 *   translation-dismiss      {caseNumber, noteKey}
 *   translation-override     {caseNumber, noteKey, scope:'thread'|'msg', ref, lang|null}
 *   translation-switch       {caseNumber, noteKey?, enabled:true|false|null}
 *   translation-job-start    {caseNumber, noteKey, scope, scopeLabel, items:[{rid,text,lang}]}
 *   translation-job-cancel   {jobId}
 *   translation-correct      {caseNumber, noteKey, rid, h, text, reason}
 *   translation-correction-revert {caseNumber, noteKey, rid, h, reason?}
 *   translation-view-changed {caseNumber, noteKey?, scope:'module'|'thread', mode, previous}
 *   push: 'translation-job-progress'  (job counts only — never text)
 */
function registerCaseTranslationIpc(ipcMain, service, opts) {
    const o = opts || {};
    const fail = (e) => ({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' });
    const arg = (a) => (a && typeof a === 'object' ? a : {});
    const needCase = (a) => typeof a.caseNumber === 'string' && a.caseNumber.length > 0;
    const needKey = (a) => typeof a.noteKey === 'string' && a.noteKey.length > 0 && a.noteKey.length < 4000;
    const bad = { ok: false, code: 'BAD_ARGS', error: 'Missing case or extraction.' };
    const wrap = (fn, wantKey) => async (event, raw) => {
        const a = arg(raw);
        if (!needCase(a) || (wantKey && !needKey(a))) return bad;
        try { return await fn(a); } catch (e) { return fail(e); }
    };
    ipcMain.handle('translation-case-load', wrap(a => service.caseLoad(a), true));
    ipcMain.handle('translation-confirm', wrap(a => service.confirm(a), true));
    ipcMain.handle('translation-dismiss', wrap(a => service.dismiss(a), true));
    ipcMain.handle('translation-override', wrap(a => service.setOverride(a), true));
    ipcMain.handle('translation-switch', wrap(a => service.setEnabled(Object.assign({}, a, { noteKey: needKey(a) ? a.noteKey : null })), false));
    ipcMain.handle('translation-job-start', wrap(a => service.start(a), true));
    ipcMain.handle('translation-correct', wrap(a => service.correct(a), true));
    ipcMain.handle('translation-correction-revert', wrap(a => service.revert(a), true));
    ipcMain.handle('translation-view-changed', wrap(a => service.viewChanged(Object.assign({}, a, { noteKey: needKey(a) ? a.noteKey : null })), false));
    ipcMain.handle('translation-job-cancel', async (event, raw) => {
        try { return service.cancel(arg(raw)); } catch (e) { return fail(e); }
    });
}

/** Sends job progress to the main window (counts only). */
function makeProgressEmitter(getWindow) {
    return (payload) => {
        try {
            const w = getWindow && getWindow();
            if (w && !w.isDestroyed() && w.webContents) w.webContents.send('translation-job-progress', payload);
        } catch (_) {}
    };
}

module.exports = { registerTranslationIpc, registerCaseTranslationIpc, makeProgressEmitter, TEST_LINES };
