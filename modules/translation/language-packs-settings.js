/**
 * Settings › Language packs.
 *
 * The translation on/off switch (localStorage viperTranslationEnabled, off by
 * default), the installed packs with where each came from and its integrity
 * status, the packs that can be downloaded, "Install from file…" for
 * machines without internet, and licences.
 *
 * Every check happens in the main process (modules/translation/pack-manager.js);
 * this page only shows what main reports. Mounts into #languagePacksMount.
 */
(function () {
    'use strict';

    const LS_ENABLED = 'viperTranslationEnabled';
    const state = {
        data: null,          // last translation-packs-list reply
        loading: false,
        busy: {},            // key | '__file' -> true while an action runs
        progress: {},        // key -> { received, total }
        errors: {},          // key -> { error, hint, url }
        tests: {},           // key -> test result (developer builds)
        licence: null,       // { key, displayName, licenses, license, notice } on view
    };
    let mountEl = null;
    let unsubscribe = null;

    const api = () => (typeof window !== 'undefined' && window.electronAPI) || {};
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const toast = (msg, kind) => {
        try { if (window.viperToast) return window.viperToast(esc(msg), kind || 'info'); } catch (_) { /* fall through */ }
        try { console.log('[language-packs]', msg); } catch (_) { /* ignore */ }
    };
    const confirmBox = async (msg, opts) => {
        try { if (window.viperConfirm) return await window.viperConfirm(esc(msg).replace(/\n/g, '<br>'), opts); } catch (_) { /* fall through */ }
        return window.confirm(msg);
    };

    function isEnabled() {
        try { return localStorage.getItem(LS_ENABLED) === 'true'; } catch (_) { return false; }
    }

    const SOURCE_TEXT = { bundled: 'Included with VIPER', download: 'Downloaded', file: 'From file' };

    function fmtSize(n) {
        if (!n && n !== 0) return '';
        if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
        return Math.max(1, Math.round(n / 1024)) + ' KB';
    }
    function fmtWhen(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        return isNaN(d) ? '' : d.toLocaleString();
    }
    function langPair(p) {
        return esc(p.src || '?') + ' → ' + esc(p.tgt || '?');
    }

    const BTN = 'px-2.5 py-1 text-xs rounded border border-gray-600 text-gray-300 hover:bg-gray-700/40 disabled:opacity-50';
    const BTN_PRIMARY = 'px-3 py-1.5 text-xs rounded bg-viper-purple/80 hover:bg-viper-purple text-white disabled:opacity-50';
    const BTN_DANGER = 'px-2.5 py-1 text-xs rounded border border-red-700/60 text-red-300 hover:bg-red-900/30 disabled:opacity-50';

    async function refresh() {
        const fn = api().translationPacksList;
        if (typeof fn !== 'function') { state.data = { ok: false, error: 'Language packs need the VIPER desktop app.' }; render(); return; }
        state.loading = true;
        try {
            const r = await fn();
            state.data = r || { ok: false, error: 'No reply.' };
            if (r && r.ok) {
                for (const k of (r.downloading || [])) if (!state.progress[k]) state.progress[k] = { received: 0, total: 0 };
            }
        } catch (e) {
            state.data = { ok: false, error: String((e && e.message) || e) };
        }
        state.loading = false;
        render();
    }

    // ── render ───────────────────────────────────────────────────
    function toggleHtml() {
        const on = isEnabled();
        return `
        <div class="flex items-start justify-between gap-4">
            <div>
                <div class="text-sm font-medium text-white">Translate foreign-language messages</div>
                <p class="text-xs text-gray-400 mt-1">${on
                    ? 'On — Mobile Parser can show a machine translation next to the original text.'
                    : 'Off — messages show in their original language only.'}</p>
            </div>
            <label class="relative inline-flex items-center cursor-pointer flex-shrink-0" title="Translation on/off">
                <input type="checkbox" class="sr-only peer" data-lp-toggle ${on ? 'checked' : ''} aria-label="Translate foreign-language messages">
                <div class="w-11 h-6 bg-gray-600 rounded-full peer peer-checked:bg-viper-purple transition-colors"></div>
                <div class="absolute left-0.5 top-0.5 w-5 h-5 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
            </label>
        </div>
        <p class="text-xs text-gray-400 mt-3 bg-viper-dark/50 border border-gray-700/50 rounded px-3 py-2">
            Translation runs on this computer. No case data leaves the device — downloading a pack only fetches the pack file.
            <br><span class="text-amber-300/90">Machine translation is an investigative aid, not a certified translation.</span>
            Have anything you rely on confirmed by a qualified human translator.
        </p>`;
    }

    function tilesHtml(s) {
        const tile = (label, n, cls) => `
            <div class="bg-viper-dark/50 border border-gray-700/50 rounded-lg px-3 py-2">
                <div class="text-lg font-semibold ${cls}">${esc(n)}</div>
                <div class="text-[11px] uppercase tracking-wider text-gray-500">${esc(label)}</div>
            </div>`;
        return `<div class="grid grid-cols-4 gap-2 mt-4">
            ${tile('Installed', s.installed || 0, 'text-white')}
            ${tile('Ready', s.ready || 0, 'text-green-400')}
            ${tile('Disabled', s.disabled || 0, (s.disabled ? 'text-amber-400' : 'text-gray-400'))}
            ${tile('Available', s.available || 0, 'text-viper-cyan')}
        </div>`;
    }

    function integrityHtml(p) {
        if (p.verified && p.enabled) {
            return `<span class="text-green-400">✓ Verified</span><div class="text-[11px] text-gray-500">SHA-256 matches the list built into VIPER</div>`;
        }
        if (p.verified && p.disabledByUser) {
            return `<span class="text-gray-400">Turned off</span><div class="text-[11px] text-gray-500">Verified — use Restore to turn it back on</div>`;
        }
        return `<span class="text-amber-400">${esc(p.statusText || 'Disabled')}</span><div class="text-[11px] text-amber-300/80 mt-0.5">${esc(p.reason || '')}</div>`;
    }

    function packRowHtml(p) {
        const k = esc(p.key);
        const busy = !!state.busy[p.key];
        const acts = [];
        if (state.data && state.data.canTest && p.enabled) acts.push(`<button class="${BTN}" data-lp-act="test" data-key="${k}" ${busy ? 'disabled' : ''} title="Developer builds only">Test</button>`);
        if (p.canReimport) acts.push(`<button class="${BTN}" data-lp-act="reimport" data-key="${k}" ${busy ? 'disabled' : ''}>Re-import</button>`);
        if (p.canRestore) acts.push(`<button class="${BTN}" data-lp-act="restore" data-key="${k}" ${busy ? 'disabled' : ''}>Restore</button>`);
        if (p.canDismiss) acts.push(`<button class="${BTN}" data-lp-act="dismiss" data-key="${k}" ${busy ? 'disabled' : ''}>Dismiss</button>`);
        if (p.canRemove) acts.push(`<button class="${BTN_DANGER}" data-lp-act="remove" data-key="${k}" ${busy || p.inUse ? 'disabled' : ''} ${p.inUse ? 'title="In use by a translation job"' : ''}>Remove</button>`);
        const who = [p.installedBy ? 'by ' + p.installedBy : '', fmtWhen(p.installedAt)].filter(Boolean).join(' · ');
        const t = state.tests[p.key];
        const testLine = t ? `<tr><td colspan="6" class="pb-2 text-xs ${t.ok ? 'text-gray-300' : 'text-red-300'}">${t.ok
            ? `Test: ${esc(t.input)} → <span class="text-white">${esc(t.output)}</span> <span class="text-gray-500">(${esc(t.ms)} ms, network attempts: ${esc(t.netAttempts)})</span>`
            : 'Test failed: ' + esc(t.error)}</td></tr>` : '';
        return `
        <tr class="border-t border-gray-700/50 align-top" data-lp-row="${k}">
            <td class="py-2 pr-3">
                <div class="text-white">${esc(p.displayName || p.packId || p.key)}</div>
                <div class="text-[11px] text-gray-500">${langPair(p)}${p.modelVersion ? ' · model ' + esc(p.modelVersion) : ''}${p.inUse ? ' · <span class="text-viper-cyan">in use</span>' : ''}</div>
            </td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(SOURCE_TEXT[p.source] || p.source || '')}${p.fileName && p.source !== 'bundled' ? `<div class="text-[11px] text-gray-500 break-all">${esc(p.fileName)}</div>` : ''}</td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(p.version || '')}</td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(fmtSize(p.sizeBytes))}</td>
            <td class="py-2 pr-3">${integrityHtml(p)}${who && p.source !== 'bundled' ? `<div class="text-[11px] text-gray-500 mt-0.5">Installed ${esc(who)}</div>` : ''}</td>
            <td class="py-2 text-right whitespace-nowrap"><div class="flex gap-1.5 justify-end flex-wrap">${acts.join('')}</div></td>
        </tr>${testLine}`;
    }

    function installedHtml(packs) {
        if (!packs.length) return `<p class="text-xs text-gray-500 mt-2">No language packs installed.</p>`;
        return `
        <table class="w-full text-xs mt-2">
            <thead><tr class="text-left text-[11px] uppercase tracking-wider text-gray-500">
                <th class="pb-1 pr-3 font-medium">Pack</th><th class="pb-1 pr-3 font-medium">Source</th>
                <th class="pb-1 pr-3 font-medium">Version</th><th class="pb-1 pr-3 font-medium">Size</th>
                <th class="pb-1 pr-3 font-medium">Integrity</th><th class="pb-1"></th>
            </tr></thead>
            <tbody>${packs.map(packRowHtml).join('')}</tbody>
        </table>`;
    }

    function availableRowHtml(a) {
        const k = esc(a.key);
        const pr = state.progress[a.key];
        const err = state.errors[a.key];
        let right;
        if (pr) {
            const pct = pr.total ? Math.min(100, Math.round(pr.received * 100 / pr.total)) : 0;
            right = `
            <div class="flex items-center gap-2 justify-end">
                <div class="w-32 h-1.5 bg-gray-700 rounded overflow-hidden"><div class="h-full bg-viper-cyan" style="width:${pct}%"></div></div>
                <span class="text-[11px] text-gray-400 w-24 text-right">${pr.total ? esc(fmtSize(pr.received)) + ' / ' + esc(fmtSize(pr.total)) : 'Starting…'}</span>
                <button class="${BTN}" data-lp-act="cancel" data-key="${k}">Cancel</button>
            </div>`;
        } else {
            right = `<button class="${BTN}" data-lp-act="download" data-key="${k}" ${a.url ? '' : 'disabled title="No download address in this build"'}>Download</button>`;
        }
        const errLine = err ? `
            <tr><td colspan="4" class="pb-2">
                <div class="text-xs text-red-300">${esc(err.error)}</div>
                ${err.hint ? `<div class="text-xs text-gray-400 mt-0.5">${esc(err.hint)}</div>` : ''}
            </td></tr>` : '';
        return `
        <tr class="border-t border-gray-700/50 align-top" data-lp-avail="${k}">
            <td class="py-2 pr-3"><div class="text-white">${esc(a.displayName || a.packId)}</div>
                <div class="text-[11px] text-gray-500">${langPair(a)} · ${esc(a.file || '')}${a.bundled ? ' · normally included with VIPER' : ''}</div></td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(a.version || '')}</td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(fmtSize(a.sizeBytes))}</td>
            <td class="py-2 text-right whitespace-nowrap">${right}</td>
        </tr>${errLine}`;
    }

    function availableHtml(avail) {
        if (!avail.length) return `<p class="text-xs text-gray-500 mt-2">Every pack this VIPER build accepts is installed.</p>`;
        return `
        <table class="w-full text-xs mt-2"><tbody>${avail.map(availableRowHtml).join('')}</tbody></table>`;
    }

    function licencesHtml(d) {
        const rows = [{ key: 'engine', displayName: (d.engine && (d.engine.name + ' ' + d.engine.version)) || 'Translation engine', licenses: d.engine && d.engine.license ? [d.engine.license] : [] }]
            .concat((d.packs || []).filter(p => p.status !== 'failed' && p.status !== 'missing'));
        const list = rows.map(r => `
            <li class="flex items-center justify-between gap-2 py-1">
                <span class="text-gray-300">${esc(r.displayName || r.key)} <span class="text-gray-500">${esc((r.licenses || []).join(', '))}</span></span>
                <button class="${BTN}" data-lp-act="licence" data-key="${esc(r.key)}">${state.licence && state.licence.key === r.key ? 'Hide' : 'View'}</button>
            </li>`).join('');
        const l = state.licence;
        const body = l ? `
            <div class="mt-2 border border-gray-700/50 rounded bg-viper-dark/60">
                <div class="px-3 py-1.5 text-xs text-gray-400 border-b border-gray-700/50">${esc(l.displayName || l.key)}</div>
                <pre class="text-[11px] text-gray-300 whitespace-pre-wrap max-h-64 overflow-auto px-3 py-2">${esc(l.license || '(no licence file)')}${l.notice ? '\n\n' + esc(l.notice) : ''}</pre>
            </div>` : '';
        return `
        <details class="mt-4" ${l ? 'open' : ''}>
            <summary class="text-xs text-gray-400 cursor-pointer hover:text-gray-300">Licences</summary>
            <ul class="text-xs mt-2">${list}</ul>${body}
        </details>`;
    }

    function render() {
        if (!mountEl) return;
        const d = state.data;
        if (!d) { mountEl.innerHTML = toggleHtml() + `<p class="text-xs text-gray-500 mt-4">Loading language packs…</p>`; return; }
        if (!d.ok) {
            mountEl.innerHTML = toggleHtml() + `<p class="text-xs text-red-300 mt-4">Could not list language packs: ${esc(d.error || 'unknown error')}</p>
                <button class="${BTN} mt-2" data-lp-act="refresh">Try again</button>`;
            return;
        }
        const packs = d.packs || [];
        const avail = d.available || [];
        mountEl.innerHTML = `
        ${toggleHtml()}
        ${tilesHtml(d.summary || {})}
        <div class="flex flex-wrap gap-2 mt-4">
            <button class="${BTN_PRIMARY}" data-lp-act="install-file" ${state.busy.__file ? 'disabled' : ''}>${state.busy.__file ? 'Checking…' : 'Install from file…'}</button>
            <button class="${BTN}" data-lp-act="open-folder">Open pack folder</button>
            <button class="${BTN}" data-lp-act="refresh">Refresh</button>
        </div>

        <h4 class="text-sm font-medium text-white mt-5">Installed</h4>
        ${installedHtml(packs)}

        <h4 class="text-sm font-medium text-white mt-5">Available packs</h4>
        ${availableHtml(avail)}

        <details class="mt-4">
            <summary class="text-xs text-gray-400 cursor-pointer hover:text-gray-300">What VIPER checks</summary>
            <ul class="text-xs text-gray-400 mt-2 list-disc pl-5 space-y-1">
                <li>The pack file's SHA-256 must match the value built into this VIPER version. A hash file shipped beside the pack is ignored.</li>
                <li>Every file inside the pack must match its listed size and SHA-256. Packs are checked again each time they are listed or loaded.</li>
                <li>The pack must be made for this translation engine (${esc(d.engine ? d.engine.name + ' ' + d.engine.version : 'unknown')}).</li>
                <li>Packs that fail any check stay listed as disabled, with the reason. Install, remove and failed checks are written to the audit log.</li>
            </ul>
        </details>
        <p class="text-xs text-gray-500 mt-3">No internet on this machine? Download the .vlpack file on another computer, copy it over on a USB drive, then use “Install from file…”. VIPER runs the same checks either way.</p>
        ${licencesHtml(d)}`;
    }

    // ── actions ──────────────────────────────────────────────────
    async function run(key, fn) {
        if (state.busy[key]) return null;
        state.busy[key] = true; render();
        try { return await fn(); }
        catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
        finally { delete state.busy[key]; }
    }

    function report(r, okFallback) {
        if (!r) return;
        if (r.ok) toast(r.message || okFallback || 'Done.', 'success');
        else if (r.code !== 'CANCELLED') toast(r.error || 'Failed.', 'error');
    }

    async function onAction(act, key) {
        const a = api();
        switch (act) {
            case 'refresh': return refresh();
            case 'install-file': {
                const r = await run('__file', () => a.translationPackInstallFile({}));
                report(r, 'Pack installed.');
                return refresh();
            }
            case 'open-folder': {
                const r = await a.translationPackOpenFolder();
                if (r && !r.ok) toast(r.error || 'Could not open the pack folder.', 'error');
                return;
            }
            case 'reimport': {
                const r = await run(key, () => a.translationPackReimport(key));
                report(r, 'Pack installed.');
                return refresh();
            }
            case 'restore': {
                const r = await run(key, () => a.translationPackRestore(key));
                report(r, 'Turned back on.');
                return refresh();
            }
            case 'dismiss': {
                const r = await run(key, () => a.translationPackRemove(key));
                report(r, 'Removed from the list.');
                return refresh();
            }
            case 'remove': {
                const p = ((state.data && state.data.packs) || []).find(x => x.key === key);
                const name = p ? (p.displayName + ' ' + p.version) : key;
                const msg = p && p.source === 'bundled'
                    ? `Turn off ${name}?\n\nIt is included with VIPER, so it stays on disk. You can turn it back on with Restore.`
                    : `Remove ${name}?\n\nThe pack files are deleted from this computer. Existing translations in cases are kept.`;
                if (!(await confirmBox(msg, { okText: p && p.source === 'bundled' ? 'Turn off' : 'Remove', danger: true }))) return;
                const r = await run(key, () => a.translationPackRemove(key));
                report(r, 'Removed.');
                return refresh();
            }
            case 'download': {
                delete state.errors[key];
                state.progress[key] = { received: 0, total: 0 };
                render();
                let r;
                try { r = await a.translationPackDownload(key); }
                catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
                delete state.progress[key];
                if (r && !r.ok && r.code !== 'CANCELLED') state.errors[key] = { error: r.error || 'Download failed.', hint: r.hint || '', url: r.url || '' };
                if (r && r.code === 'CANCELLED') toast('Download cancelled.', 'info');
                else report(r, 'Pack downloaded and verified.');
                return refresh();
            }
            case 'cancel': {
                try { await a.translationPackDownloadCancel(key); } catch (_) { /* ignore */ }
                return;
            }
            case 'licence': {
                if (state.licence && state.licence.key === key) { state.licence = null; return render(); }
                const r = await a.translationPackLicense(key);
                if (!r || !r.ok) { toast((r && r.error) || 'Licence not found.', 'error'); return; }
                state.licence = r;
                return render();
            }
            case 'test': {
                const r = await run(key, () => a.translationPackTest(key));
                state.tests[key] = r || { ok: false, error: 'No reply.' };
                return render();
            }
            default: return;
        }
    }

    function onClick(ev) {
        const b = ev.target && ev.target.closest ? ev.target.closest('[data-lp-act]') : null;
        if (!b || !mountEl || !mountEl.contains(b) || b.disabled) return;
        ev.preventDefault();
        onAction(b.getAttribute('data-lp-act'), b.getAttribute('data-key'));
    }

    async function onChange(ev) {
        const t = ev.target;
        if (!t || !t.hasAttribute || !t.hasAttribute('data-lp-toggle')) return;
        const on = !!t.checked;
        try { localStorage.setItem(LS_ENABLED, on ? 'true' : 'false'); } catch (_) { /* ignore */ }
        try { const fn = api().translationSetEnabled; if (typeof fn === 'function') await fn(on); } catch (_) { /* ignore */ }
        render();
    }

    function onProgress(m) {
        if (!m || !m.key) return;
        if (m.done) return;   // the download call's own reply finishes the row
        state.progress[m.key] = { received: m.received || 0, total: m.total || 0 };
        const row = mountEl && mountEl.querySelector ? mountEl.querySelector(`[data-lp-avail="${String(m.key).replace(/["\\]/g, '')}"]`) : null;
        if (row) render();
    }

    function mount(el) {
        mountEl = el || (typeof document !== 'undefined' && document.getElementById('languagePacksMount'));
        if (!mountEl) return false;
        mountEl.addEventListener('click', onClick);
        mountEl.addEventListener('change', onChange);
        const sub = api().onTranslationPackProgress;
        if (typeof sub === 'function' && !unsubscribe) unsubscribe = sub(onProgress);
        render();
        refresh();
        return true;
    }

    const exported = { mount, refresh, isEnabled, _state: state, _render: render, _onAction: onAction };
    if (typeof window !== 'undefined') {
        window.ViperLanguagePacksSettings = exported;
        if (typeof document !== 'undefined' && document.addEventListener) {
            if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => mount());
            else mount();
        }
    }
})();
