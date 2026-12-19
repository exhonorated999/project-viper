/**
 * modules/prosecution/intake-checklist-ui.js — the Intake / Discovery
 * Checklist card on a case's Prosecution tab.
 *
 *   window.ViperIntakeChecklistUI.mount(el, ctx)
 *     ctx: { caseNumber,
 *            get()          → the stored checklist or null (not added on this case)
 *            commit(next)   → saves it (null removes it); false when the save failed
 *            prefill()      → { defendants, agency, agencyCaseNumber, caseNumbers }
 *            toast(msg, kind), confirm(msg, opts) → Promise<boolean>,
 *            api            → window.electronAPI (prosecutionIntakePdf),
 *            tracker        → optional Discovery Tracker hooks:
 *              view()            → { summary (DTModel.summary) | null, notes (tracker DA notes) | undefined,
 *                                    viperPending (changes from the case's other tabs waiting for review) }
 *              edited(edit)      → a hand edit on this card ({ kind, id, value }); the host re-syncs the checklist
 *              open(view)        → opens the tracker ('case' | 'out' | 'review')
 *              drop(files)       → files dropped / chosen on the card's drop zone }
 *
 * renderCard(checklist, state) is pure (HTML string) so it loads under node for tests.
 * state = { open (default false: collapsed), tracker: view() result }.
 */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root && root.document) root.ViperIntakeChecklistUI = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    const IC = () => (root && root.ViperIntakeChecklist) || require('./intake-checklist.js');
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const INPUT = 'w-full px-2 py-1.5 bg-viper-dark border border-gray-600 rounded text-sm text-white focus:border-viper-cyan outline-none';
    const BTN = 'px-3 py-1.5 rounded-lg text-xs font-medium border transition disabled:opacity-50';

    // Collapsed by default. Open/closed survives re-renders of the tab for the rest of the session.
    const openState = {};

    function progressText(cl) {
        const p = IC().progress(cl);
        return `${p.done} of ${p.total} complete` + (p.requested ? ` · ${p.requested} requested` : '') + (p.open ? ` · ${p.open} open` : '');
    }

    function fmtWhen(iso) {
        const d = new Date(iso);
        if (isNaN(d)) return '';
        return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }

    function lastExportText(cl) {
        const x = cl && cl.lastExport;
        if (!x) return 'Not exported yet';
        return `Last exported ${fmtWhen(x.at)} → ${x.destination === 'case' ? 'case Forms folder' : 'saved copy'}: ${x.fileName}`;
    }

    function showDetail(v) {
        return !!v && (v.status === 'other' || v.status === 'requested' || !!v.detail);
    }

    function renderEmpty() {
        return `
            <div class="glass-card rounded-xl p-6" data-ic="card">
                <div class="flex flex-wrap items-center justify-between gap-3">
                    <div>
                        <h3 class="text-xl font-bold text-viper-cyan">Intake / Discovery Checklist</h3>
                        <p class="text-xs text-gray-500 mt-1">Optional. Track what has gone to the prosecutor and print a checklist for the DA packet.</p>
                    </div>
                    <button type="button" data-ic-act="add" class="px-4 py-2 rounded-lg text-sm font-medium bg-viper-cyan/20 text-viper-cyan border border-viper-cyan/40 hover:bg-viper-cyan/30 transition">+ Add Intake Checklist</button>
                </div>
            </div>`;
    }

    function renderSection(sec, cl) {
        const L = IC();
        const rows = sec.items.map(item => {
            if (sec.kind === 'check') {
                const on = !!cl.checks[item.id];
                return `
                    <label class="flex items-start gap-2 py-1 text-sm text-gray-200 cursor-pointer">
                        <input type="checkbox" data-ic-check="${esc(item.id)}" ${on ? 'checked' : ''} class="mt-0.5 accent-cyan-400">
                        <span>${esc(item.label)}</span>
                    </label>`;
            }
            const v = cl.statuses[item.id] || null;
            const st = v ? v.status : '';
            const tone = st === 'requested' ? 'border-amber-500/60 text-amber-200' : st ? 'border-viper-cyan/50 text-white' : 'border-gray-600 text-gray-400';
            const opts = [`<option value="" ${st ? '' : 'selected'}>—</option>`]
                .concat(L.STATUSES.map(s => `<option value="${s.id}" ${st === s.id ? 'selected' : ''}>${esc(s.label)}</option>`)).join('');
            return `
                <div class="py-1" data-ic-row="${esc(item.id)}">
                    <div class="flex items-center gap-2">
                        <span class="flex-1 text-sm text-gray-200">${esc(item.label)}</span>
                        <select data-ic-status="${esc(item.id)}" aria-label="${esc(item.label)} status" class="w-28 px-2 py-1 bg-viper-dark border rounded text-xs focus:border-viper-cyan outline-none ${tone}">${opts}</select>
                    </div>
                    <input type="text" data-ic-detail="${esc(item.id)}" maxlength="${L.LIMITS.detail}" value="${esc(v && v.detail ? v.detail : '')}"
                        placeholder="${st === 'requested' ? 'Requested from / when (optional)' : 'Details'}"
                        class="${showDetail(v) ? '' : 'hidden '}mt-1 w-full px-2 py-1 bg-viper-dark border border-gray-700 rounded text-xs text-gray-200 focus:border-viper-cyan outline-none">
                </div>`;
        }).join('');
        return `
            <div class="rounded-lg border border-gray-700 bg-viper-dark/30 p-3">
                <div class="text-xs font-semibold uppercase tracking-wide text-gray-400 mb-1">${esc(sec.title)}</div>
                ${rows}
            </div>`;
    }

    // ---- Discovery Tracker strip: drop zone + counts. t = tracker.view() result.
    const DT_ACCEPT = '.csv,.txt,.tsv,.pdf,.eml,.htm,.html';
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    function trackerSummaryText(s) {
        if (!s || (!s.items && !s.imports)) return 'No reports imported yet.';
        const parts = [`${s.discovered} of ${s.disc} discoverable ${s.disc === 1 ? 'item' : 'items'} discovered`];
        if (s.outstanding) parts.push(`${s.outstanding} outstanding`);
        if (s.officersMissing) parts.push(`${plural(s.officersMissing, 'officer report')} owed`);
        if (s.rmsMissing) parts.push(`${plural(s.rmsMissing, 'RMS supplement')} not on the DA Portal`);
        if (s.needCat) parts.push(`${s.needCat} to categorize`);
        return parts.join(' · ');
    }
    function renderTrackerStrip(t) {
        const s = t && t.summary;
        const last = s && s.lastImport ? fmtWhen(s.lastImport) : '';
        const meta = s ? [plural(s.imports, 'import'), plural(s.sources, 'source file') + ' kept in the case', last ? `last ${last}` : ''].filter(Boolean).join(' · ') : '';
        return `
            <div class="dt-strip mt-4 rounded-lg border border-viper-cyan/30 bg-viper-cyan/5 p-3" data-dt="strip">
                <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-semibold text-viper-cyan">Discovery Tracker</span>
                    <span data-dt="summary" class="text-xs text-gray-300">${esc(trackerSummaryText(s))}</span>
                    <span class="ml-auto flex flex-wrap gap-2">
                        <button type="button" data-dt-act="open" class="${BTN} bg-viper-cyan/20 text-viper-cyan border-viper-cyan/40 hover:bg-viper-cyan/30">Open Discovery Tracker</button>
                        <button type="button" data-dt-act="out" class="${BTN} bg-gray-700/40 text-gray-200 border-gray-600 hover:bg-gray-700/70">Outstanding (all cases)</button>
                    </span>
                </div>
                <div data-dt-drop class="dt-drop mt-2 rounded-lg border border-dashed border-gray-600 px-3 py-3 text-xs text-gray-400 flex flex-wrap items-center gap-2">
                    <span class="flex-1">Drop the Prosecution Report PDF, an Evidence.com or Laserfiche CSV, a DA Portal email or attachment-list PDF, or a Qtel PE List PDF here. You review every change before it is applied; the file is kept in the case folder.</span>
                    <button type="button" data-dt-act="choose" class="${BTN} bg-gray-700/40 text-gray-200 border-gray-600 hover:bg-gray-700/70">Choose files…</button>
                    <input type="file" data-dt-file multiple accept="${DT_ACCEPT}" class="hidden">
                </div>
                ${meta ? `<p data-dt="meta" class="mt-1 text-xs text-gray-500">${esc(meta)}</p>` : ''}
                ${t && t.viperPending > 0 ? `<p data-dt="viper" class="mt-1 text-xs text-gray-300 flex flex-wrap items-center gap-2"><span>VIPER case data: ${esc(plural(t.viperPending, 'change'))} to review (other tabs of this case that the DA should get).</span><button type="button" data-dt-act="review" class="${BTN} bg-viper-cyan/20 text-viper-cyan border-viper-cyan/40 hover:bg-viper-cyan/30">Review</button></p>` : ''}
            </div>`;
    }

    function renderCard(cl, state) {
        if (!cl) return renderEmpty();
        const L = IC();
        const open = !!(state && state.open);
        const tr = state && state.tracker ? state.tracker : null;
        const trackerNotes = tr && typeof tr.notes === 'string';
        // Collapsed: just the header (title, tracker counts, progress). Reports can still be dropped on it.
        const dropHead = !open && !!tr;
        const header = L.HEADER_FIELDS.map(f => `
            <label class="block ${f.id === 'defendants' ? 'md:col-span-2' : ''}">
                <span class="text-xs text-gray-400">${esc(f.label)}</span>
                <input type="text" data-ic-h="${esc(f.id)}" maxlength="${f.max}" value="${esc(cl.header[f.id])}" placeholder="${esc(f.hint)}" class="${INPUT} mt-1">
            </label>`).join('');
        const p = L.progress(cl);
        const headDrop = dropHead ? ' data-dt-drop title="Drop reports here to import them into the Discovery Tracker"' : '';
        const headCls = dropHead ? 'dt-drop-head ' : '';
        return `
            <div class="glass-card rounded-xl p-6" data-ic="card">
                <div class="${headCls}rounded-lg"${headDrop}>
                    <button type="button" data-ic-act="toggle" class="w-full flex flex-wrap items-center justify-between gap-3 text-left" aria-expanded="${open}" title="${open ? 'Collapse' : 'Expand'} the checklist">
                        <span class="flex items-center gap-2 min-w-0">
                            <span class="text-gray-400 text-base w-4 shrink-0">${open ? '▾' : '▸'}</span>
                            <span class="min-w-0">
                                <span class="block text-xl font-bold text-viper-cyan">Intake / Discovery Checklist</span>
                                ${dropHead ? `<span class="block text-xs text-gray-400 mt-0.5"><span class="text-viper-cyan">Discovery Tracker:</span> <span data-dt="summary">${esc(trackerSummaryText(tr.summary))}</span></span>` : ''}
                            </span>
                        </span>
                        <span data-ic="progress" class="text-xs px-2 py-1 rounded border ${p.requested ? 'border-amber-500/50 text-amber-200 bg-amber-500/10' : 'border-gray-600 text-gray-300'}">${esc(progressText(cl))}</span>
                    </button>
                </div>
                ${tr && open ? renderTrackerStrip(tr) : ''}
                <div data-ic="body" class="${open ? '' : 'hidden'} mt-4 space-y-4">
                    <div class="grid grid-cols-1 md:grid-cols-2 gap-3">${header}</div>
                    <p class="text-xs text-gray-500">Tick what has been provided. For the rest choose N/A, In File, Requested or Other.${tr ? ' The Discovery Tracker fills these in from imported reports. Your own changes are kept; choose — to hand a line back to the tracker.' : ''}</p>
                    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">${L.SECTIONS.map(s => renderSection(s, cl)).join('')}</div>
                    <div class="rounded-lg border border-gray-700 p-3 text-xs text-gray-400"><span class="font-semibold text-gray-300">Discovery.</span> ${esc(L.DISCOVERY_NOTE)}</div>
                    <label class="block">
                        <span class="text-xs text-gray-400">${trackerNotes ? 'Discovery notes for the DA (optional). The tracker adds its outstanding list below these on the printed checklist.' : 'Notes (optional)'}</span>
                        <textarea data-ic-notes rows="4" maxlength="${L.LIMITS.notes}" class="${INPUT} mt-1">${esc(trackerNotes ? tr.notes : cl.notes)}</textarea>
                    </label>
                    <div class="flex flex-wrap items-center gap-2">
                        <button type="button" data-ic-act="case" class="${BTN} bg-viper-cyan/20 text-viper-cyan border-viper-cyan/40 hover:bg-viper-cyan/30">Save PDF to case Forms</button>
                        <button type="button" data-ic-act="saveAs" class="${BTN} bg-gray-700/40 text-gray-200 border-gray-600 hover:bg-gray-700/70">Save as…</button>
                        <button type="button" data-ic-act="open" class="${BTN} bg-gray-700/40 text-gray-200 border-gray-600 hover:bg-gray-700/70">Open / Print</button>
                        <button type="button" data-ic-act="remove" class="${BTN} ml-auto text-gray-400 border-gray-700 hover:text-red-300 hover:border-red-500/50">Remove checklist</button>
                    </div>
                    <p data-ic="last" class="text-xs text-gray-500">${esc(lastExportText(cl))}</p>
                </div>
            </div>`;
    }

    function mount(el, ctx) {
        if (!el || !ctx) return;
        const L = IC();
        const key = String(ctx.caseNumber || '');
        const toast = (m, k) => { try { ctx.toast && ctx.toast(m, k); } catch (_) { /* ignore */ } };
        let busy = false;

        const tracker = ctx.tracker && typeof ctx.tracker.view === 'function' ? ctx.tracker : null;
        const trackerView = () => { if (!tracker) return null; try { return tracker.view() || null; } catch (_) { return null; } };
        const paint = () => { el.innerHTML = renderCard(ctx.get(), { open: openState[key] === true, tracker: trackerView() }); };
        // After an edit the tracker may change the summary; the fields keep what the user typed.
        const refreshStrip = () => {
            const t = trackerView();
            const se = el.querySelector('[data-dt="summary"]');
            if (se) se.textContent = trackerSummaryText(t && t.summary);
        };
        const tell = (edit) => {
            if (!tracker || typeof tracker.edited !== 'function') return;
            try { tracker.edited(edit); } catch (e) { toast('Discovery Tracker: ' + ((e && e.message) || e), 'error'); }
            const cur = ctx.get();
            if (cur) refreshProgress(cur);
            refreshStrip();
        };
        const refreshProgress = (cl) => {
            const pe = el.querySelector('[data-ic="progress"]');
            if (!pe) return;
            const p = L.progress(cl);
            pe.textContent = progressText(cl);
            pe.className = `text-xs px-2 py-1 rounded border ${p.requested ? 'border-amber-500/50 text-amber-200 bg-amber-500/10' : 'border-gray-600 text-gray-300'}`;
        };
        // Save one edit; the DOM already shows it, so only the summary is redrawn.
        const apply = (fn) => {
            const cur = ctx.get();
            if (!cur) { paint(); return null; }
            const next = fn(cur);
            if (!ctx.commit(next)) { paint(); return null; }
            refreshProgress(next);
            return next;
        };

        async function exportPdf(mode) {
            const cl = ctx.get();
            if (!cl || busy) return;
            const api = ctx.api;
            if (!api || typeof api.prosecutionIntakePdf !== 'function') { toast('PDF export needs the V.I.P.E.R. desktop app.', 'warning'); return; }
            busy = true;
            const btns = el.querySelectorAll('[data-ic-act="case"],[data-ic-act="saveAs"],[data-ic-act="open"]');
            btns.forEach(b => { b.disabled = true; });
            try {
                const r = await api.prosecutionIntakePdf({ caseNumber: ctx.caseNumber, checklist: cl, mode });
                if (!r || !r.success) { toast((r && r.error) || 'Could not create the checklist PDF.', 'error'); return; }
                if (r.canceled || r.opened) return;
                const latest = ctx.get();
                if (latest) {
                    const next = L.setLastExport(latest, { fileName: r.fileName, destination: r.destination });
                    if (ctx.commit(next)) {
                        const le = el.querySelector('[data-ic="last"]');
                        if (le) le.textContent = lastExportText(next);
                    }
                }
                toast(r.destination === 'case' ? `Saved to the case Forms folder: ${r.fileName}` : `Saved: ${r.fileName}`, 'success');
            } catch (e) {
                toast('Could not create the checklist PDF: ' + ((e && e.message) || e), 'error');
            } finally {
                busy = false;
                btns.forEach(b => { b.disabled = false; });
            }
        }

        el.onclick = async (ev) => {
            const d = ev.target.closest && ev.target.closest('[data-dt-act]');
            if (d && el.contains(d) && tracker) {
                const a = d.getAttribute('data-dt-act');
                if (a === 'choose') { const inp = el.querySelector('[data-dt-file]'); if (inp) inp.click(); }
                else if (typeof tracker.open === 'function') tracker.open(a === 'out' ? 'out' : a === 'review' ? 'review' : 'case');
                return;
            }
            const b = ev.target.closest && ev.target.closest('[data-ic-act]');
            if (!b || !el.contains(b)) return;
            const act = b.getAttribute('data-ic-act');
            if (act === 'add') {
                const cl = L.create(ctx.prefill ? ctx.prefill() : {});
                openState[key] = true;
                if (ctx.commit(cl)) paint();
            } else if (act === 'toggle') {
                openState[key] = openState[key] !== true;
                paint();
            } else if (act === 'remove') {
                const ok = ctx.confirm
                    ? await ctx.confirm('Remove the intake checklist from this case? PDFs already saved to the Forms folder are kept.', { danger: true, okText: 'Remove' })
                    : false;
                if (!ok) return;
                if (ctx.commit(null)) paint();
            } else if (act === 'case' || act === 'saveAs' || act === 'open') {
                exportPdf(act);
            }
        };

        el.onchange = (ev) => {
            const t = ev.target;
            if (!t || !t.getAttribute) return;
            if (t.hasAttribute('data-dt-file')) {
                const files = Array.from(t.files || []);
                t.value = '';
                if (files.length && tracker && typeof tracker.drop === 'function') tracker.drop(files);
                return;
            }
            let id;
            if ((id = t.getAttribute('data-ic-h'))) { if (apply(cl => L.setHeader(cl, id, t.value))) tell({ kind: 'header', id, value: t.value }); }
            else if ((id = t.getAttribute('data-ic-check'))) { if (apply(cl => L.setCheck(cl, id, !!t.checked))) tell({ kind: 'check', id, value: !!t.checked }); }
            else if ((id = t.getAttribute('data-ic-detail'))) { if (apply(cl => L.setDetail(cl, id, t.value))) tell({ kind: 'detail', id, value: t.value }); }
            else if (t.hasAttribute('data-ic-notes')) { if (apply(cl => L.setNotes(cl, t.value))) tell({ kind: 'notes', value: t.value }); }
            else if ((id = t.getAttribute('data-ic-status'))) {
                let next = apply(cl => L.setStatus(cl, id, t.value));
                if (!next) return;
                if (tracker) { tell({ kind: 'status', id, value: t.value }); next = ctx.get() || next; }
                // Redraw just this row (detail box + colours).
                const row = t.closest('[data-ic-row]');
                const sec = L.SECTIONS.find(s => s.items.some(i => i.id === id));
                if (row && sec) {
                    const tmp = (el.ownerDocument || root.document).createElement('div');
                    tmp.innerHTML = renderSection(Object.assign({}, sec, { items: sec.items.filter(i => i.id === id) }), next);
                    const fresh = tmp.querySelector('[data-ic-row]');
                    if (fresh) {
                        row.replaceWith(fresh);
                        const d = fresh.querySelector('[data-ic-detail]');
                        if (d && (t.value === 'other' || t.value === 'requested')) d.focus();
                    }
                }
            }
        };

        // Reports dropped on the tracker strip. Only that zone takes files; the rest of the card ignores drops.
        const zoneOf = (ev) => tracker && ev.target && ev.target.closest ? ev.target.closest('[data-dt-drop]') : null;
        const hasFiles = (ev) => !!(ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files'));
        el.ondragover = (ev) => {
            const z = zoneOf(ev);
            if (!z || !hasFiles(ev)) return;
            ev.preventDefault(); ev.stopPropagation();
            ev.dataTransfer.dropEffect = 'copy';
            z.classList.add('dt-drop-on');
        };
        el.ondragleave = (ev) => { const z = zoneOf(ev); if (z && !z.contains(ev.relatedTarget)) z.classList.remove('dt-drop-on'); };
        el.ondrop = (ev) => {
            const z = zoneOf(ev);
            if (!z) return;
            ev.preventDefault(); ev.stopPropagation();
            z.classList.remove('dt-drop-on');
            const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || []);
            if (files.length && typeof tracker.drop === 'function') tracker.drop(files);
        };

        paint();
        return { repaint: paint };
    }

    return { mount, renderCard, renderTrackerStrip, trackerSummaryText, progressText, lastExportText };
}));
