/**
 * Settings › Language packs.
 *
 * Contents: the translation on/off switch (localStorage viperTranslationEnabled,
 * off by default), and the catalog of every language this VIPER build accepts,
 * each shown as Included / Installed / Download. Packs that failed a check or
 * are not on the list appear under "Other packs" with the reason. Also:
 * "Install from file…" and "Get packs for an offline computer" (opens the
 * release page in the browser), plus licences.
 *
 * Every check happens in the main process (modules/translation/pack-manager.js);
 * this page only shows what main reports. Mounts into #languagePacksMount.
 */
(function () {
    'use strict';

    const LS_ENABLED = 'viperTranslationEnabled';
    const state = {
        data: null,          // last translation-packs-list reply
        busy: {},            // key | '__file' -> true while an action runs
        progress: {},        // key -> { received, total }
        errors: {},          // key -> { error, hint, url }
        tests: {},           // key -> test result (developer builds)
        licence: null,       // { key, displayName, licenses, license, notice } on view
        filter: '',
    };
    let mountEl = null;
    let unsubscribe = null;

    const api = () => (typeof window !== 'undefined' && window.electronAPI) || {};
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const toast = (msg, kind) => {
        // viperToast renders HTML.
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
    const BTN_DL = 'px-2.5 py-1 text-xs rounded border border-viper-cyan/60 text-viper-cyan hover:bg-viper-cyan/10 disabled:opacity-50';
    const BTN_DANGER = 'px-2.5 py-1 text-xs rounded border border-red-700/60 text-red-300 hover:bg-red-900/30 disabled:opacity-50';

    async function refresh() {
        const fn = api().translationPacksList;
        if (typeof fn !== 'function') { state.data = { ok: false, error: 'Language packs need the VIPER desktop app.' }; render(); return; }
        try {
            const r = await fn();
            state.data = r || { ok: false, error: 'No reply.' };
            if (r && r.ok) {
                for (const k of (r.downloading || [])) if (!state.progress[k]) state.progress[k] = { received: 0, total: 0 };
            }
        } catch (e) {
            state.data = { ok: false, error: String((e && e.message) || e) };
        }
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

    function tilesHtml(s, total) {
        const tile = (label, n, cls) => `
            <div class="bg-viper-dark/50 border border-gray-700/50 rounded-lg px-3 py-2">
                <div class="text-lg font-semibold ${cls}">${esc(n)}</div>
                <div class="text-[11px] uppercase tracking-wider text-gray-500">${esc(label)}</div>
            </div>`;
        return `<div class="grid grid-cols-4 gap-2 mt-4">
            ${tile('Languages', total || 0, 'text-white')}
            ${tile('Ready', s.ready || 0, 'text-green-400')}
            ${tile('Disabled', s.disabled || 0, (s.disabled ? 'text-amber-400' : 'text-gray-400'))}
            ${tile('Can download', s.available || 0, 'text-viper-cyan')}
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

    function progressHtml(key) {
        const pr = state.progress[key];
        const pct = pr.total ? Math.min(100, Math.round(pr.received * 100 / pr.total)) : 0;
        return `
        <div class="flex items-center gap-2 justify-end">
            <div class="w-28 h-1.5 bg-gray-700 rounded overflow-hidden"><div class="h-full bg-viper-cyan" style="width:${pct}%"></div></div>
            <span class="text-[11px] text-gray-400 w-24 text-right">${pr.total ? esc(fmtSize(pr.received)) + ' / ' + esc(fmtSize(pr.total)) : 'Starting…'}</span>
            <button class="${BTN}" data-lp-act="cancel" data-key="${esc(key)}">Cancel</button>
        </div>`;
    }

    function packActions(p) {
        const k = esc(p.key);
        const busy = !!state.busy[p.key];
        const acts = [];
        if (state.data && state.data.canTest && p.enabled) acts.push(`<button class="${BTN}" data-lp-act="test" data-key="${k}" ${busy ? 'disabled' : ''} title="Developer builds only">Test</button>`);
        if (p.canReimport) acts.push(`<button class="${BTN}" data-lp-act="reimport" data-key="${k}" ${busy ? 'disabled' : ''}>Re-import</button>`);
        if (p.canRestore) acts.push(`<button class="${BTN}" data-lp-act="restore" data-key="${k}" ${busy ? 'disabled' : ''}>Restore</button>`);
        if (p.canDismiss) acts.push(`<button class="${BTN}" data-lp-act="dismiss" data-key="${k}" ${busy ? 'disabled' : ''}>Dismiss</button>`);
        if (p.canRemove) acts.push(`<button class="${BTN_DANGER}" data-lp-act="remove" data-key="${k}" ${busy || p.inUse ? 'disabled' : ''} ${p.inUse ? 'title="In use by a translation job"' : ''}>${p.source === 'bundled' ? 'Turn off' : 'Remove'}</button>`);
        return acts;
    }

    function extraLinesHtml(key, cols) {
        let out = '';
        const t = state.tests[key];
        if (t) {
            out += `<tr><td colspan="${cols}" class="pb-2 text-xs ${t.ok ? 'text-gray-300' : 'text-red-300'}">${t.ok
                ? `Test: ${esc(t.input)} → <span class="text-white">${esc(t.output)}</span> <span class="text-gray-500">(${esc(t.ms)} ms, network attempts: ${esc(t.netAttempts)})</span>`
                : 'Test failed: ' + esc(t.error)}</td></tr>`;
        }
        const err = state.errors[key];
        if (err) {
            out += `<tr><td colspan="${cols}" class="pb-2">
                <div class="text-xs text-red-300">${esc(err.error)}</div>
                ${err.hint ? `<div class="text-xs text-gray-400 mt-0.5">${esc(err.hint)}</div>` : ''}
            </td></tr>`;
        }
        return out;
    }

    // One catalog row: c = entry from the built-in list, p = its installed row (if any).
    function catalogRowHtml(c, p, canDownload) {
        const k = esc(c.key);
        let status;
        if (p) {
            const who = [p.installedBy ? 'by ' + p.installedBy : '', fmtWhen(p.installedAt)].filter(Boolean).join(' · ');
            status = `<div class="text-gray-300">${esc(SOURCE_TEXT[p.source] || p.source || '')}</div>${integrityHtml(p)}`
                + (who && p.source !== 'bundled' ? `<div class="text-[11px] text-gray-500 mt-0.5">Installed ${esc(who)}</div>` : '');
        } else {
            status = `<span class="text-gray-500">Not installed</span>`;
        }
        let right;
        if (state.progress[c.key]) right = progressHtml(c.key);
        else {
            const acts = p ? packActions(p) : [];
            if (canDownload) acts.push(`<button class="${BTN_DL}" data-lp-act="download" data-key="${k}">Download</button>`);
            right = `<div class="flex gap-1.5 justify-end flex-wrap">${acts.join('')}</div>`;
        }
        return `
        <tr class="border-t border-gray-700/50 align-top" data-lp-row="${k}">
            <td class="py-2 pr-3">
                <div class="text-white">${esc(c.displayName || c.packId)}</div>
                <div class="text-[11px] text-gray-500">${langPair(c)}${c.modelVersion ? ' · model ' + esc(c.modelVersion) : ''} · <span title="File name on the download page">${esc(c.file || '')}</span>${p && p.inUse ? ' · <span class="text-viper-cyan">in use</span>' : ''}</div>
            </td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(c.version || '')}</td>
            <td class="py-2 pr-3 text-gray-300 whitespace-nowrap">${esc(fmtSize(c.sizeBytes))}</td>
            <td class="py-2 pr-3">${status}</td>
            <td class="py-2 text-right whitespace-nowrap">${right}</td>
        </tr>${extraLinesHtml(c.key, 5)}`;
    }

    function catalogHtml(d) {
        const catalog = (d.catalog || []).slice();
        const packs = d.packs || [];
        const availKeys = new Set((d.available || []).map(a => a.key));
        // A bundled or verified row wins over an older failed one for the same key.
        const rowFor = (key) => {
            const rows = packs.filter(p => p.key === key);
            return rows.find(p => p.verified) || rows.find(p => p.source === 'bundled') || rows[0] || null;
        };
        catalog.sort((a, b) => (b.bundled - a.bundled) || String(a.displayName).localeCompare(String(b.displayName)));
        const q = state.filter.trim().toLowerCase();
        const shown = q ? catalog.filter(c => (c.displayName + ' ' + c.src + ' ' + c.file).toLowerCase().includes(q)) : catalog;
        if (!catalog.length) return `<p class="text-xs text-gray-500 mt-2">This VIPER build lists no language packs.</p>`;
        return `
        <div class="flex items-center gap-2 mt-2">
            <input type="text" data-lp-filter value="${esc(state.filter)}" placeholder="Filter languages" class="w-56 px-2 py-1 bg-viper-card border border-gray-600 rounded text-gray-200 text-xs focus:border-viper-purple outline-none">
            <span class="text-[11px] text-gray-500">${shown.length} of ${catalog.length}</span>
        </div>
        <table class="w-full text-xs mt-2">
            <thead><tr class="text-left text-[11px] uppercase tracking-wider text-gray-500">
                <th class="pb-1 pr-3 font-medium">Language</th><th class="pb-1 pr-3 font-medium">Version</th>
                <th class="pb-1 pr-3 font-medium">Size</th><th class="pb-1 pr-3 font-medium">Status</th><th class="pb-1"></th>
            </tr></thead>
            <tbody>${shown.map(c => catalogRowHtml(c, rowFor(c.key), availKeys.has(c.key))).join('')}</tbody>
        </table>`;
    }

    // Failed installs and packs that are not on this build's list.
    function otherHtml(d) {
        const keys = new Set((d.catalog || []).map(c => c.key));
        const other = (d.packs || []).filter(p => !keys.has(p.key) || p.status === 'failed');
        if (!other.length) return '';
        const rows = other.map(p => `
        <tr class="border-t border-gray-700/50 align-top" data-lp-row="${esc(p.key)}">
            <td class="py-2 pr-3">
                <div class="text-white">${esc(p.displayName || p.packId || p.key)}</div>
                <div class="text-[11px] text-gray-500">${langPair(p)}${p.version ? ' · ' + esc(p.version) : ''}${p.fileName ? ' · <span class="break-all">' + esc(p.fileName) + '</span>' : ''}</div>
            </td>
            <td class="py-2 pr-3">${integrityHtml(p)}</td>
            <td class="py-2 text-right whitespace-nowrap"><div class="flex gap-1.5 justify-end flex-wrap">${packActions(p).join('')}</div></td>
        </tr>${extraLinesHtml(p.key, 3)}`).join('');
        return `
        <h4 class="text-sm font-medium text-amber-300 mt-5">Other packs (not used)</h4>
        <table class="w-full text-xs mt-2"><tbody>${rows}</tbody></table>`;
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
        // Keep focus/caret in the filter box across re-renders.
        const fEl = mountEl.querySelector && mountEl.querySelector('[data-lp-filter]');
        const hadFocus = !!(fEl && typeof document !== 'undefined' && document.activeElement === fEl);
        mountEl.innerHTML = `
        ${toggleHtml()}
        ${tilesHtml(d.summary || {}, (d.catalog || []).length)}
        <div class="flex flex-wrap gap-2 mt-4">
            <button class="${BTN_PRIMARY}" data-lp-act="install-file" ${state.busy.__file ? 'disabled' : ''}>${state.busy.__file ? 'Checking…' : 'Install from file…'}</button>
            <button class="${BTN}" data-lp-act="open-download-page" ${d.releasePage ? '' : 'disabled'} title="Opens the language pack download page in your web browser">Get packs for an offline computer</button>
            <button class="${BTN}" data-lp-act="open-folder">Open pack folder</button>
            <button class="${BTN}" data-lp-act="refresh">Refresh</button>
        </div>

        <h4 class="text-sm font-medium text-white mt-5">Languages</h4>
        <p class="text-xs text-gray-500 mt-1">Every language this VIPER version can translate into English. Download adds a language on this computer.</p>
        ${catalogHtml(d)}
        ${otherHtml(d)}

        <details class="mt-4">
            <summary class="text-xs text-gray-400 cursor-pointer hover:text-gray-300">What VIPER checks</summary>
            <ul class="text-xs text-gray-400 mt-2 list-disc pl-5 space-y-1">
                <li>The pack file's SHA-256 must match the value built into this VIPER version. A hash file shipped beside the pack is ignored.</li>
                <li>Every file inside the pack must match its listed size and SHA-256. Packs are checked again each time they are listed or loaded.</li>
                <li>The pack must be made for this translation engine (${esc(d.engine ? d.engine.name + ' ' + d.engine.version : 'unknown')}).</li>
                <li>Packs that fail any check stay listed as disabled, with the reason. Install, remove and failed checks are written to the audit log.</li>
                <li>New languages are added by VIPER updates; a pack that is not on this version's list is not used.</li>
            </ul>
        </details>
        <p class="text-xs text-gray-500 mt-3">No internet on this machine? Click “Get packs for an offline computer” on a computer with internet (or open the download page there), download the .vlpack file named in the list above, copy it over on a USB drive, then use “Install from file…”. VIPER runs the same checks either way.</p>
        ${licencesHtml(d)}`;
        if (hadFocus) {
            const n = mountEl.querySelector('[data-lp-filter]');
            if (n) { try { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } catch (_) { /* ignore */ } }
        }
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
            case 'open-download-page': {
                const fn = a.translationPackOpenDownloadPage;
                const r = typeof fn === 'function' ? await fn() : { ok: false, error: 'Not available.' };
                if (r && r.ok) toast('Opened the language pack download page in your browser.', 'info');
                else toast((r && r.error) || 'Could not open the download page.', 'error');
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
                const p = ((state.data && state.data.packs) || []).find(x => x.key === key && x.canRemove);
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

    function onInput(ev) {
        const t = ev.target;
        if (!t || !t.hasAttribute || !t.hasAttribute('data-lp-filter')) return;
        state.filter = String(t.value || '');
        render();
    }

    function onProgress(m) {
        if (!m || !m.key || m.done) return;   // the download call's own reply finishes the row
        state.progress[m.key] = { received: m.received || 0, total: m.total || 0 };
        render();
    }

    function mount(el) {
        mountEl = el || (typeof document !== 'undefined' && document.getElementById('languagePacksMount'));
        if (!mountEl) return false;
        mountEl.addEventListener('click', onClick);
        mountEl.addEventListener('change', onChange);
        mountEl.addEventListener('input', onInput);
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
