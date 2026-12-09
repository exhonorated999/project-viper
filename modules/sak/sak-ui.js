/**
 * modules/sak/sak-ui.js — sexual assault kit dialogs, the kit panel on the
 * Evidence tab, the deadline badge on evidence cards, Outlook / notice helpers
 * and the two compliance PDFs.
 *
 *   window.SakUI (browser, after sak-core.js and jspdf)
 *   module.exports under node (tests)
 *
 * Nothing here sends a message. Notices are copied to the clipboard; the officer
 * sends them (Outlook in the Resource Hub, phone, letter) and logs the contact
 * with openLogDialog so the deadline clock restarts.
 *
 * Record PDFs carry victim contact in their own section. The agency-wide
 * compliance report carries no victim names or contact details.
 */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.SakUI = api;
}(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
    'use strict';

    const C = () => {
        if (root && root.SakCore) return root.SakCore;
        return require('./sak-core.js');
    };

    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const INPUT = 'w-full px-2 py-1.5 bg-viper-dark border border-gray-600 rounded text-sm text-white focus:border-viper-cyan outline-none';
    const LABEL = 'block text-xs text-gray-400 mb-1';
    const BTN = 'px-3 py-1.5 rounded-lg text-xs font-medium border transition disabled:opacity-50';
    const BTN_CYAN = BTN + ' bg-viper-cyan/20 text-viper-cyan border-viper-cyan/40 hover:bg-viper-cyan/30';
    const BTN_GREY = BTN + ' bg-gray-700/40 text-gray-200 border-gray-600 hover:bg-gray-700/70';
    const OTHER = '__other__';

    const STATE_CLS = {
        overdue: 'bg-red-500/15 text-red-300 border-red-500/50',
        dueSoon: 'bg-amber-500/15 text-amber-200 border-amber-500/50',
        ok: 'bg-viper-cyan/10 text-viper-cyan border-viper-cyan/30',
        met: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
        closed: 'bg-gray-700/40 text-gray-300 border-gray-600',
    };
    const STATE_WORD = { overdue: 'OVERDUE', dueSoon: 'Due soon', ok: 'On track', met: 'Met', closed: 'Closed' };

    // ── small helpers ───────────────────────────────────────────────

    /** PDF-safe text: the built-in jsPDF fonts mangle unicode, so map the common cases. */
    function ascii(s) {
        return String(s == null ? '' : s)
            .replace(/[\u2010-\u2015\u2212]/g, '-')
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201C\u201D]/g, '"')
            .replace(/\u2026/g, '...')
            .replace(/[^\x20-\x7E\n]/g, '?');
    }
    const cell = (s) => ascii(s == null || s === '' ? '-' : s);
    const pad = (n) => (n < 10 ? '0' : '') + n;
    const today = () => C().ymd(new Date());
    const pluralDays = (n) => n + ' day' + (Math.abs(n) === 1 ? '' : 's');

    function agencyName() {
        try { return (root && root.localStorage && root.localStorage.getItem('viper_agency')) || ''; } catch (_) { return ''; }
    }

    function fmtWhen(iso) {
        const d = new Date(iso);
        return isNaN(d.getTime()) ? String(iso || '') : d.toLocaleString();
    }

    function localDateTimeValue(d) {
        return C().ymd(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function fileSafe(s) {
        return String(s == null ? '' : s).replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'kit';
    }

    function toast(msg, kind) {
        try {
            if (root && typeof root.viperToast === 'function') root.viperToast(esc(msg), kind || 'info');
        } catch (_) { /* no toast host */ }
    }

    /** Clipboard with a textarea fallback. Resolves true when the text was copied. */
    function copyText(text) {
        const s = String(text == null ? '' : text);
        const nav = root && root.navigator;
        if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
            return Promise.resolve(nav.clipboard.writeText(s)).then(() => true, () => fallbackCopy(s));
        }
        return Promise.resolve(fallbackCopy(s));
    }
    function fallbackCopy(s) {
        try {
            const doc = root && root.document;
            if (!doc || !doc.body) return false;
            const ta = doc.createElement('textarea');
            ta.value = s;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            doc.body.appendChild(ta);
            ta.select();
            const ok = typeof doc.execCommand === 'function' && doc.execCommand('copy');
            ta.parentNode.removeChild(ta);
            return !!ok;
        } catch (_) { return false; }
    }

    // ── deadline chips (shared by badge, panel and kit dialog) ──────

    function chipClass(dl) {
        if (dl.info) return STATE_CLS.closed;
        return STATE_CLS[dl.state] || STATE_CLS.closed;
    }

    function dueText(dl) {
        if (dl.info) return 'lab limit ' + dl.due;
        if (dl.state === 'met') return 'met ' + dl.metOn + (dl.late ? ' (late)' : '');
        if (dl.state === 'closed') return 'closed';
        if (dl.daysLeft < 0) return pluralDays(-dl.daysLeft) + ' overdue';
        if (dl.daysLeft === 0) return 'due today';
        return pluralDays(dl.daysLeft) + ' left';
    }

    function chipHtml(dl) {
        return '<span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-[11px] ' + chipClass(dl) + '"' +
            ' data-sak-state="' + esc(dl.info ? 'info' : dl.state) + '" title="' + esc(dl.label + ' - due ' + dl.due) + '">' +
            '<span class="font-semibold">' + esc(dl.label) + '</span>' +
            '<span class="opacity-80">' + esc(dl.due) + '</span>' +
            '<span class="opacity-90">' + esc(dueText(dl)) + '</span></span>';
    }

    /** Small badge for an evidence card: next open deadline, or a closed/none note. */
    function deadlineBadge(kitIn) {
        const S = C();
        const kit = S.normalizeKit(kitIn);
        const next = S.nextDeadline(S.computeDeadlines(kit, S.getRules(), today()));
        if (!next) {
            const st = S.kitState(kit);
            const txt = st === 'dispositioned' ? 'Dispositioned' + (kit.disposition.date ? ' ' + kit.disposition.date : '')
                : st === 'destroyed' ? 'Closed' : 'No open deadline';
            return '<div class="mt-2"><span class="inline-flex px-2 py-0.5 rounded border text-[11px] ' + STATE_CLS.closed + '">' + txt + '</span></div>';
        }
        return '<div class="mt-2">' + chipHtml(next) + '</div>';
    }

    // ── kit panel (case-detail inline view) ─────────────────────────

    function row(k, v) {
        if (v == null || v === '') return '';
        return '<div><dt class="text-[11px] uppercase tracking-wide text-gray-500">' + esc(k) + '</dt>' +
            '<dd class="text-sm text-gray-100 break-words">' + esc(v) + '</dd></div>';
    }

    function sectionTitle(t) {
        return '<h5 class="text-[11px] font-semibold uppercase tracking-wide text-gray-400 mb-2">' + esc(t) + '</h5>';
    }

    /** HTML for the case-detail kit view. Buttons use data-sak-action (see installDelegation). */
    function renderKitPanel(item, caseNumber) {
        const S = C();
        const kit = S.normalizeKit(item && item.kit);
        const now = today();
        const sum = S.kitSummary(kit, S.getRules(), now);
        const cn = esc(caseNumber);
        const id = esc(item && item.id);
        const nextKind = sum.next ? (S.ruleKind(sum.next.rule) || 'status90') : 'status90';
        const v = kit.victim;
        const hasVictim = !!(v.name || v.phone || v.email || v.methods.length || v.notifyDestruction || v.objectionFiled);
        const act = (action, text, extra) =>
            '<button type="button" data-sak-action="' + action + '" data-sak-case="' + cn + '" data-sak-id="' + id + '"' +
            (extra || '') + ' class="' + BTN_GREY + '">' + esc(text) + '</button>';
        const dateRows = S.DATE_FIELDS.map(f => row(f.l, kit.dates[f.v])).join('');
        const lastContact = sum.lastNotified
            ? 'Last victim contact ' + sum.lastNotified.date + (sum.lastNotified.method ? ' by ' + S.label(S.METHODS, sum.lastNotified.method) : '') + '.'
            : 'No victim contact logged yet.';

        const victimBox = hasVictim ? `
            <section class="rounded-lg border border-gray-700 bg-viper-dark/40 p-3" data-sak-section="victim">
                <div class="flex items-center justify-between gap-2 mb-2">
                    ${sectionTitle('Victim contact')}
                    ${v.email ? '<button type="button" data-sak-action="copy-email" data-sak-email="' + esc(v.email) + '" class="' + BTN_GREY + '">Copy email</button>' : ''}
                </div>
                <dl class="grid grid-cols-2 gap-x-4 gap-y-2">
                    ${row('Name', v.name)}${row('Phone', v.phone)}${row('Email', v.email)}
                    ${row('Preferred contact', v.methods.map(m => S.label(S.METHODS, m)).join(', '))}
                </dl>
                ${v.notifyDestruction ? '<p class="mt-2 text-xs text-gray-300">Victim asked to be told before destruction.</p>' : ''}
                ${v.objectionFiled ? '<p class="mt-1 text-xs text-amber-300">Objection to destruction filed.</p>' : ''}
            </section>` : '<p class="text-xs text-gray-500">No victim contact recorded. Add it with Edit kit.</p>';

        return `
        <div class="space-y-4" data-sak-panel="${id}" data-sak-case="${cn}">
            <div>
                <div class="text-lg font-bold text-viper-cyan break-words">${esc(S.kitRef(kit))}</div>
                <div class="mt-1 flex flex-wrap gap-1.5 text-xs">
                    <span class="px-2 py-0.5 rounded border border-gray-600 text-gray-200">${esc(S.label(S.STATUSES, kit.status))}</span>
                    <span class="px-2 py-0.5 rounded border border-gray-600 text-gray-300">${esc(S.label(S.LOCATIONS, kit.location))}</span>
                    <span class="px-2 py-0.5 rounded border border-gray-600 text-gray-300">${esc(S.label(S.REPORTING, kit.reportingOption))}</span>
                    <span data-sak-disposition="${esc(sum.state)}" class="px-2 py-0.5 rounded border ${sum.state === 'open' ? 'border-viper-cyan/40 text-viper-cyan' : 'border-gray-600 text-gray-300'}">${esc(sum.stateLabel + (sum.dispositionDate ? ' ' + sum.dispositionDate : ''))}</span>
                </div>
            </div>

            <div class="flex flex-wrap gap-2">
                ${act('edit', 'Edit kit')}
                ${act('status', 'Update status')}
                ${act('log', 'Log notification', ' data-sak-kind="' + esc(nextKind) + '"')}
                ${act('notice', 'Copy notice', ' data-sak-kind="' + esc(nextKind) + '"')}
                ${act('history', 'History')}
                ${act('pdf', 'Compliance PDF')}
                ${act('outlook', 'Open Outlook', ' data-sak-email="' + esc(v.email) + '"')}
            </div>

            <div>
                ${sectionTitle('Deadlines')}
                <div class="flex flex-wrap gap-1.5">
                    ${sum.deadlines.length ? sum.deadlines.map(chipHtml).join('') : '<span class="text-xs text-gray-500">No deadlines yet. Enter the agency and lab dates.</span>'}
                </div>
                ${sum.state === 'dispositioned' ? '<p class="mt-2 text-xs text-gray-400">Kit dispositioned: no deadlines or notification reminders. Set it back to Open with Edit kit to resume them.</p>' : ''}
                <p class="mt-2 text-xs text-gray-500">${esc(lastContact)}${sum.awaitingResults ? ' Awaiting lab results.' : ''}</p>
            </div>

            ${victimBox}

            <div>
                ${sectionTitle('Kit details')}
                <dl class="grid grid-cols-2 gap-x-4 gap-y-2">
                    ${row('CoSAK number', kit.cosakNumber)}
                    ${row('Property barcode', kit.propertyBarcode)}
                    ${row('Lab case number', kit.labCaseNumber)}
                    ${row('Laboratory', kit.lab)}
                    ${row('Medical facility', kit.facility)}
                    ${row('Consent to testing', kit.consentToTest ? 'Yes' : 'No')}
                    ${dateRows}
                    ${row('Disposition', sum.stateLabel)}
                    ${row('Disposition date', kit.disposition.date)}
                    ${row('Disposition reason', kit.disposition.reason)}
                </dl>
                ${kit.notes ? '<div class="mt-3"><div class="text-[11px] uppercase tracking-wide text-gray-500">Notes</div><p class="whitespace-pre-wrap text-sm text-gray-200">' + esc(kit.notes) + '</p></div>' : ''}
            </div>

            <p class="text-[11px] text-gray-500">Notices are sent outside VIPER. Log each contact so the victim-update clock restarts.</p>
        </div>`;
    }

    // ── modal scaffolding ───────────────────────────────────────────

    let activeModal = null;

    function closeModal() {
        if (activeModal && activeModal.parentNode) activeModal.parentNode.removeChild(activeModal);
        activeModal = null;
    }

    function openModal(title, bodyHtml, footerHtml, width) {
        closeModal();
        const doc = root.document;
        const wrap = doc.createElement('div');
        wrap.setAttribute('data-sak-modal', '');
        wrap.className = 'fixed inset-0 bg-black/70 flex items-center justify-center p-4';
        wrap.style.zIndex = '9500';
        wrap.innerHTML = `
            <div role="dialog" aria-modal="true" aria-labelledby="sakModalTitle"
                 class="glass-card w-full ${width || 'max-w-2xl'} flex flex-col rounded-xl border border-viper-cyan/30 shadow-2xl"
                 style="max-height:92vh">
                <div class="flex items-center justify-between gap-3 px-5 py-3 border-b border-gray-700">
                    <h3 id="sakModalTitle" class="text-lg font-bold text-viper-cyan">${esc(title)}</h3>
                    <button type="button" data-sak-close class="p-1 rounded text-gray-400 hover:text-white" aria-label="Close">&times;</button>
                </div>
                <div class="flex-1 overflow-y-auto px-5 py-4" data-sak-body>${bodyHtml}</div>
                ${footerHtml ? '<div class="px-5 py-3 border-t border-gray-700 flex flex-wrap items-center justify-end gap-2" data-sak-footer>' + footerHtml + '</div>' : ''}
            </div>`;
        doc.body.appendChild(wrap);
        activeModal = wrap;
        wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeModal(); } });
        wrap.querySelector('[data-sak-close]').addEventListener('click', closeModal);
        return wrap;
    }

    const field = (label, control) => '<label class="block"><span class="' + LABEL + '">' + esc(label) + '</span>' + control + '</label>';
    const options = (list, cur, blank) => (blank != null ? ['<option value="">' + esc(blank) + '</option>'] : [])
        .concat(list.map(o => '<option value="' + esc(o.v) + '"' + (o.v === cur ? ' selected' : '') + '>' + esc(o.l) + '</option>'))
        .join('');
    const selectHtml = (name, list, cur, blank) => '<select data-f="' + name + '" class="' + INPUT + '">' + options(list, cur, blank) + '</select>';
    const textHtml = (name, val, extra) => '<input type="text" data-f="' + name + '" value="' + esc(val) + '" class="' + INPUT + '"' + (extra || '') + '>';

    // ── kit dialog ──────────────────────────────────────────────────

    function kitFormHtml(kit, victims, labs) {
        const S = C();
        const labIsOther = !!kit.lab && labs.indexOf(kit.lab) < 0;
        const labCur = labIsOther ? OTHER : kit.lab;
        const labChoices = labs.map(l => ({ v: l, l })).concat([{ v: OTHER, l: 'Other...' }]);
        const pick = victims && victims.length ? field('Fill from Victims tab',
            '<select data-f="victimPick" class="' + INPUT + '">' + ['<option value="">Choose a victim...</option>']
                .concat(victims.map((v, i) => '<option value="' + i + '">' + esc(v.name || 'Unnamed victim') + (v.phone ? ' - ' + esc(v.phone) : '') + '</option>'))
                .join('') + '</select>') : '';
        const methods = S.METHODS.map(m => '<label class="inline-flex items-center gap-1.5 text-sm text-gray-200">' +
            '<input type="checkbox" data-f="method" value="' + esc(m.v) + '"' + (kit.victim.methods.indexOf(m.v) >= 0 ? ' checked' : '') + ' class="accent-cyan-400"> ' + esc(m.l) + '</label>').join('');
        const dates = S.DATE_FIELDS.map(f => field(f.l, '<input type="date" data-f="' + f.v + '" value="' + esc(kit.dates[f.v]) + '" class="' + INPUT + '">')).join('');
        const check = (name, label, on) => '<label class="inline-flex items-center gap-2 text-sm text-gray-200">' +
            '<input type="checkbox" data-f="' + name + '"' + (on ? ' checked' : '') + ' class="accent-cyan-400"> ' + esc(label) + '</label>';
        const dispo = kit.disposition.state === 'dispositioned';

        return `
        <form data-sak-form class="space-y-4" novalidate>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <fieldset class="rounded-lg border border-gray-700 p-3 space-y-3">
                    <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Identifiers</legend>
                    ${field('Property barcode', textHtml('propertyBarcode', kit.propertyBarcode, ' maxlength="80"'))}
                    ${field('CoSAK number', textHtml('cosakNumber', kit.cosakNumber, ' maxlength="80"'))}
                    ${field('Lab case number', textHtml('labCaseNumber', kit.labCaseNumber, ' maxlength="80"'))}
                </fieldset>

                <fieldset class="rounded-lg border border-gray-700 p-3 space-y-3">
                    <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Laboratory and reporting</legend>
                    ${field('Laboratory', '<select data-f="lab" class="' + INPUT + '">' + ['<option value="">Choose...</option>']
                        .concat(labChoices.map(o => '<option value="' + esc(o.v) + '"' + (labCur === o.v ? ' selected' : '') + '>' + esc(o.l) + '</option>')).join('') + '</select>')}
                    <input type="text" data-f="labOther" value="${esc(labIsOther ? kit.lab : '')}" placeholder="Laboratory name"
                        class="${INPUT} ${labCur === OTHER ? '' : 'hidden'}" maxlength="120">
                    ${field('Medical facility', textHtml('facility', kit.facility, ' maxlength="160"'))}
                    ${field('Reporting option', selectHtml('reportingOption', S.REPORTING, kit.reportingOption))}
                    ${check('consentToTest', 'Victim consented to testing', kit.consentToTest)}
                </fieldset>

                <fieldset class="rounded-lg border border-gray-700 p-3 space-y-3">
                    <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Status and location</legend>
                    ${field('Status', selectHtml('status', S.STATUSES, kit.status))}
                    ${field('Location', selectHtml('location', S.LOCATIONS, kit.location))}
                </fieldset>

                <fieldset class="rounded-lg border border-gray-700 p-3 space-y-3">
                    <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Victim</legend>
                    ${pick}
                    ${field('Name', textHtml('victimName', kit.victim.name, ' maxlength="120"'))}
                    <div class="grid grid-cols-2 gap-3">
                        ${field('Phone', textHtml('victimPhone', kit.victim.phone, ' maxlength="40"'))}
                        ${field('Email', textHtml('victimEmail', kit.victim.email, ' maxlength="160"'))}
                    </div>
                    <div>
                        <span class="${LABEL}">Preferred contact</span>
                        <div class="flex flex-wrap gap-x-4 gap-y-1">${methods}</div>
                    </div>
                    ${check('notifyDestruction', 'Victim requested destruction notice', kit.victim.notifyDestruction)}
                    ${check('objectionFiled', 'Objection to destruction filed', kit.victim.objectionFiled)}
                </fieldset>
            </div>

            <fieldset class="rounded-lg border border-gray-700 p-3">
                <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Dates</legend>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">${dates}</div>
                <p class="mt-2 text-[11px] text-gray-500">Enter the date each step actually happened - past dates are fine. History keeps every change (the old date, the new date, who changed it and when).</p>
            </fieldset>

            <fieldset class="rounded-lg border border-gray-700 p-3" data-sak-dispo>
                <legend class="px-1 text-xs font-semibold uppercase tracking-wide text-gray-400">Disposition</legend>
                <div class="grid grid-cols-1 sm:grid-cols-4 gap-3">
                    ${field('Kit is', selectHtml('dispositionState', S.DISPOSITIONS, kit.disposition.state))}
                    ${field('Disposition date', '<input type="date" data-f="dispositionDate" value="' + esc(kit.disposition.date) + '" class="' + INPUT + '"' + (dispo ? '' : ' disabled') + '>')}
                    <div class="sm:col-span-2">${field('Reason', textHtml('dispositionReason', kit.disposition.reason, ' maxlength="300" placeholder="e.g. case adjudicated"' + (dispo ? '' : ' disabled')))}</div>
                </div>
                <p class="mt-2 text-[11px] text-gray-500">A dispositioned kit has no deadlines and no notification reminders. Set it back to Open to resume them.</p>
            </fieldset>

            <label class="block">
                <span class="${LABEL}">Notes</span>
                <textarea data-f="notes" rows="3" maxlength="4000" class="${INPUT}">${esc(kit.notes)}</textarea>
            </label>

            <div data-sak-preview></div>
        </form>`;
    }

    /** Read the dialog back into the fields object saveKit expects. */
    function readKitForm(form) {
        const q = (n) => form.querySelector('[data-f="' + n + '"]');
        const v = (n) => { const el = q(n); return el ? el.value : ''; };
        const on = (n) => { const el = q(n); return !!(el && el.checked); };
        const labSel = v('lab');
        const dates = {};
        C().DATE_FIELDS.forEach(f => { dates[f.v] = v(f.v); });
        const methods = Array.prototype.slice.call(form.querySelectorAll('[data-f="method"]:checked')).map(el => el.value);
        return {
            propertyBarcode: v('propertyBarcode'),
            cosakNumber: v('cosakNumber'),
            labCaseNumber: v('labCaseNumber'),
            lab: labSel === OTHER ? v('labOther') : labSel,
            facility: v('facility'),
            reportingOption: v('reportingOption'),
            consentToTest: on('consentToTest'),
            status: v('status'),
            location: v('location'),
            dates,
            victim: {
                name: v('victimName'),
                phone: v('victimPhone'),
                email: v('victimEmail'),
                methods,
                notifyDestruction: on('notifyDestruction'),
                objectionFiled: on('objectionFiled'),
            },
            disposition: {
                state: v('dispositionState') === 'dispositioned' ? 'dispositioned' : 'open',
                date: v('dispositionDate'),
                reason: v('dispositionReason'),
            },
            notes: v('notes'),
        };
    }

    function renderPreview(el, fields) {
        const S = C();
        const dls = S.computeDeadlines(S.normalizeKit(fields), S.getRules(), today());
        el.innerHTML = '<div class="rounded-lg border border-gray-700 bg-viper-dark/40 p-3">' +
            sectionTitle('Deadlines as entered') +
            '<div class="flex flex-wrap gap-1.5">' +
            (dls.length ? dls.map(chipHtml).join('') : '<span class="text-xs text-gray-500">Enter the dates to see the deadlines.</span>') +
            '</div></div>';
    }

    /**
     * Full kit form. victims: [{ name, phone, email }] for the "Fill from Victims tab" picker.
     * onSaved(item) runs after a successful save.
     */
    function openKitDialog(opts) {
        opts = opts || {};
        const S = C();
        if (!root || !root.document) return null;
        const caseNumber = String(opts.caseNumber == null ? '' : opts.caseNumber);
        if (!caseNumber) { toast('Open a case before adding a kit', 'error'); return null; }
        const evidenceId = opts.evidenceId != null && opts.evidenceId !== '' ? opts.evidenceId : null;
        const existing = evidenceId != null ? S.getKit(caseNumber, evidenceId) : null;
        if (evidenceId != null && !existing) { toast('Kit not found', 'error'); return null; }
        const kit = existing ? existing.kit : S.normalizeKit({});
        const labs = S.getLabs();
        const victims = Array.isArray(opts.victims) ? opts.victims : [];

        const modal = openModal(
            existing ? 'Edit sexual assault kit' : 'New sexual assault kit',
            '<p class="text-xs text-gray-500 mb-3">Case ' + esc(caseNumber) + '. Only the fields you fill are kept. Synthetic examples only in tests.</p>' +
            kitFormHtml(kit, victims, labs),
            '<button type="button" data-sak-cancel class="' + BTN_GREY + '">Cancel</button>' +
            '<button type="button" data-sak-save class="' + BTN_CYAN + '">Save kit</button>',
            'max-w-4xl'
        );
        const form = modal.querySelector('[data-sak-form]');
        const preview = modal.querySelector('[data-sak-preview]');
        const q = (n) => form.querySelector('[data-f="' + n + '"]');
        const refresh = () => renderPreview(preview, readKitForm(form));

        form.addEventListener('submit', (e) => e.preventDefault());
        form.addEventListener('input', refresh);
        form.addEventListener('change', refresh);

        // Picking a status fills its date with today (if empty). Editable afterwards.
        q('status').addEventListener('change', (e) => {
            const dateField = S.STATUS_DATE[e.target.value];
            const d = dateField ? q(dateField) : null;
            if (d && !d.value) d.value = today();
            refresh();
        });
        // Dispositioning fills today's date (if empty, editable); Open clears and locks the date and reason.
        q('dispositionState').addEventListener('change', (e) => {
            const on = e.target.value === 'dispositioned';
            const dd = q('dispositionDate');
            const rr = q('dispositionReason');
            dd.disabled = !on;
            rr.disabled = !on;
            if (on && !dd.value) dd.value = today();
            if (!on) { dd.value = ''; rr.value = ''; }
            refresh();
        });
        q('lab').addEventListener('change', (e) => {
            const other = q('labOther');
            other.classList.toggle('hidden', e.target.value !== OTHER);
            if (e.target.value === OTHER) other.focus();
        });
        const pick = q('victimPick');
        if (pick) {
            pick.addEventListener('change', () => {
                const vic = victims[parseInt(pick.value, 10)];
                if (!vic) return;
                q('victimName').value = vic.name || '';
                q('victimPhone').value = vic.phone || '';
                q('victimEmail').value = vic.email || '';
                refresh();
            });
        }

        modal.querySelector('[data-sak-cancel]').addEventListener('click', closeModal);
        modal.querySelector('[data-sak-save]').addEventListener('click', () => {
            try {
                const item = S.saveKit(caseNumber, evidenceId, readKitForm(form), { by: S.currentUser() });
                closeModal();
                toast('Kit saved', 'success');
                if (typeof opts.onSaved === 'function') opts.onSaved(item);
            } catch (err) {
                toast('Could not save the kit: ' + (err && err.message ? err.message : err), 'error');
            }
        });

        refresh();
        const first = q('propertyBarcode');
        if (first) first.focus();
        return modal;
    }

    // ── log notification dialog ─────────────────────────────────────

    /** Record a victim contact. opts.kind preselects the kind (status90, results, destruction60, other). */
    function openLogDialog(opts) {
        opts = opts || {};
        const S = C();
        if (!root || !root.document) return null;
        const caseNumber = String(opts.caseNumber == null ? '' : opts.caseNumber);
        const got = S.getKit(caseNumber, opts.evidenceId);
        if (!got) { toast('Kit not found', 'error'); return null; }
        const kind = S.KINDS.some(k => k.v === opts.kind) ? opts.kind : 'status90';

        const modal = openModal(
            'Log victim notification',
            '<form data-sak-form class="space-y-4" novalidate>' +
            '<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">' +
            field('When', '<input type="datetime-local" data-f="at" value="' + esc(localDateTimeValue(new Date())) + '" class="' + INPUT + '">') +
            field('Kind', selectHtml('kind', S.KINDS, kind)) +
            field('Method', selectHtml('method', S.METHODS, 'call')) +
            field('Outcome', selectHtml('outcome', S.OUTCOMES, 'reached')) +
            '</div>' +
            field('Note (what was said or left; keep it short)', '<textarea data-f="note" rows="3" maxlength="2000" class="' + INPUT + '"></textarea>') +
            '<p class="text-xs text-gray-500">A status update or a results / destruction notice completes its open To Do and starts the next cycle. Other contacts are recorded only.</p>' +
            '</form>',
            '<button type="button" data-sak-cancel class="' + BTN_GREY + '">Cancel</button>' +
            '<button type="button" data-sak-save class="' + BTN_CYAN + '">Log contact</button>'
        );
        const form = modal.querySelector('[data-sak-form]');
        const q = (n) => form.querySelector('[data-f="' + n + '"]');
        form.addEventListener('submit', (e) => e.preventDefault());
        modal.querySelector('[data-sak-cancel]').addEventListener('click', closeModal);
        modal.querySelector('[data-sak-save]').addEventListener('click', () => {
            const when = new Date(q('at').value);
            if (!q('at').value || isNaN(when.getTime())) { toast('Enter when the contact happened', 'error'); return; }
            if (when.getTime() > Date.now() + 60000) { toast('That time is in the future', 'error'); return; }
            try {
                const rec = S.logNotification(caseNumber, opts.evidenceId, {
                    at: when.toISOString(),
                    kind: q('kind').value,
                    method: q('method').value,
                    outcome: q('outcome').value,
                    note: q('note').value,
                });
                closeModal();
                toast('Contact logged', 'success');
                if (typeof opts.onSaved === 'function') opts.onSaved(rec);
            } catch (err) {
                toast('Could not log the contact: ' + (err && err.message ? err.message : err), 'error');
            }
        });
        const first = q('at');
        if (first) first.focus();
        return modal;
    }

    // ── history dialog ──────────────────────────────────────────────

    function tableHtml(head, rows, empty) {
        const th = head.map(h => '<th class="text-left font-semibold text-gray-400 px-2 py-1.5 border-b border-gray-700 whitespace-nowrap">' + esc(h) + '</th>').join('');
        const body = rows.length
            ? rows.map(r => '<tr class="border-b border-gray-800 align-top">' + r.map(c => '<td class="px-2 py-1.5 text-gray-200 break-words">' + esc(c) + '</td>').join('') + '</tr>').join('')
            : '<tr><td colspan="' + head.length + '" class="px-2 py-3 text-gray-500">' + esc(empty) + '</td></tr>';
        return '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr>' + th + '</tr></thead><tbody>' + body + '</tbody></table></div>';
    }

    function openHistoryDialog(opts) {
        opts = opts || {};
        const S = C();
        if (!root || !root.document) return null;
        const got = S.getKit(String(opts.caseNumber == null ? '' : opts.caseNumber), opts.evidenceId);
        if (!got) { toast('Kit not found', 'error'); return null; }
        const kit = got.kit;
        const changes = kit.history.slice().reverse().map(h => [fmtWhen(h.at), h.label || h.field || '', h.from || '', h.to || '', h.by || '']);
        const notes = kit.notifications.slice().sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).map(n => [
            fmtWhen(n.at), S.label(S.KINDS, n.kind), S.label(S.METHODS, n.method), S.label(S.OUTCOMES, n.outcome), n.by || '', n.note || '',
        ]);
        const body = '<h4 class="text-sm font-semibold text-gray-200 mb-2">Victim notifications</h4>' +
            tableHtml(['When', 'Kind', 'Method', 'Outcome', 'By', 'Note'], notes, 'No victim contact logged yet.') +
            '<h4 class="text-sm font-semibold text-gray-200 mt-5 mb-2">Status, date and disposition changes</h4>' +
            '<p class="text-[11px] text-gray-500 mb-2">"When entered" is when the change was made in VIPER. For a date field, From and To are the milestone dates themselves, so a back-dated entry shows here with the date it was given.</p>' +
            tableHtml(['When entered', 'Change', 'From', 'To', 'By'], changes, 'No changes recorded yet.');
        const modal = openModal(S.kitRef(kit) + ' - history', body, '<button type="button" data-sak-cancel class="' + BTN_GREY + '">Close</button>', 'max-w-4xl');
        modal.querySelector('[data-sak-cancel]').addEventListener('click', closeModal);
        return modal;
    }

    // ── Outlook / notices ───────────────────────────────────────────

    /**
     * Copy the email to the clipboard and open the Outlook tab in the Resource Hub.
     * If the Hub or its Outlook tab is unavailable, fall back to a mailto: link.
     * Returns a promise that resolves to 'resource-hub' or 'mailto'.
     */
    function openOutlook(opts) {
        opts = opts || {};
        const email = String(opts.email || '').trim();
        const subject = String(opts.subject || '').trim();
        const body = String(opts.body || '');
        let text = email;
        if (subject || body) {
            const head = [email ? 'To: ' + email : '', subject ? 'Subject: ' + subject : ''].filter(Boolean).join('\n');
            text = (head ? head + '\n\n' : '') + body;
        }
        const rh = root && root.ResourceHub;
        const opened = !!(rh && typeof rh.openTab === 'function' && rh.openTab('outlook'));
        return copyText(text).then((ok) => {
            if (opened) {
                toast(ok ? 'Email copied - paste into Outlook' : 'Open Outlook and paste by hand', ok ? 'success' : 'warning');
                return 'resource-hub';
            }
            const q = [];
            if (subject) q.push('subject=' + encodeURIComponent(subject));
            if (body) q.push('body=' + encodeURIComponent(body));
            if (root && root.location) root.location.href = 'mailto:' + encodeURIComponent(email) + (q.length ? '?' + q.join('&') : '');
            return 'mailto';
        });
    }

    /** Copy a notice (subject, blank line, body) for the chosen kind. */
    function copyNotice(kind, opts) {
        const S = C();
        opts = opts || {};
        const got = S.getKit(String(opts.caseNumber == null ? '' : opts.caseNumber), opts.evidenceId);
        if (!got) { toast('Kit not found', 'error'); return Promise.resolve(false); }
        const tpl = S.noticeTemplate(kind || 'status90', got.kit, {
            agency: agencyName(),
            officer: S.currentUser(),
            caseNumber: opts.caseNumber,
            notifyDays: S.getRules().notifyDays,
        });
        return copyText(tpl.subject + '\n\n' + tpl.body).then((ok) => {
            toast(ok ? 'Notice copied - paste it into your email or letter' : 'Could not copy the notice', ok ? 'success' : 'error');
            return ok;
        });
    }

    // ── PDF tables (pure) ───────────────────────────────────────────

    function stateWord(dl) {
        if (dl.info) return 'Lab limit (info)';
        return STATE_WORD[dl.state] || dl.state;
    }

    /** Sections of the one-kit Compliance Record. Victim contact is its own section. */
    function recordTables(kitIn, meta, rulesIn, nowIn) {
        const S = C();
        meta = meta || {};
        const kit = S.normalizeKit(kitIn);
        const dls = S.computeDeadlines(kit, rulesIn || S.getRules(), nowIn || today());
        const v = kit.victim;
        const pairs = (list) => list.map(r => [cell(r[0]), cell(r[1])]);
        return [
            { title: 'Kit details', head: ['Item', 'Detail'], rows: pairs([
                ['Case number', meta.caseNumber],
                ['Kit reference', S.kitRef(kit)],
                ['CoSAK number', kit.cosakNumber],
                ['Property barcode', kit.propertyBarcode],
                ['Lab case number', kit.labCaseNumber],
                ['Laboratory', kit.lab],
                ['Medical facility', kit.facility],
                ['Reporting option', S.label(S.REPORTING, kit.reportingOption)],
                ['Consent to testing', kit.consentToTest ? 'Yes' : 'No'],
                ['Status', S.label(S.STATUSES, kit.status)],
                ['Location', S.label(S.LOCATIONS, kit.location)],
                ['Disposition', S.KIT_STATE_LABEL[S.kitState(kit)]],
                ['Disposition date', kit.disposition.date],
                ['Disposition reason', kit.disposition.reason],
            ]) },
            { title: 'Dates', head: ['Milestone', 'Date'], rows: S.DATE_FIELDS.map(f => [cell(f.l), cell(kit.dates[f.v])]) },
            { title: 'Victim contact (confidential)', head: ['Item', 'Detail'], rows: pairs([
                ['Name', v.name],
                ['Phone', v.phone],
                ['Email', v.email],
                ['Preferred contact', v.methods.map(m => S.label(S.METHODS, m)).join(', ')],
                ['Destruction notice requested', v.notifyDestruction ? 'Yes' : 'No'],
                ['Objection to destruction filed', v.objectionFiled ? 'Yes' : 'No'],
            ]) },
            { title: 'Deadlines', head: ['Requirement', 'Due', 'Status', 'Met on', 'Timeliness', 'Days left'], rows: dls.map(dl => {
                const open = dl.state === 'ok' || dl.state === 'dueSoon' || dl.state === 'overdue';
                return [
                    cell(dl.label), cell(dl.due), cell(stateWord(dl)), cell(dl.metOn),
                    cell(dl.state === 'met' ? (dl.late ? 'Late' : 'On time') : ''),
                    cell(open && !dl.info ? dl.daysLeft : ''),
                ];
            }) },
            { title: 'Victim notifications', head: ['When', 'Kind', 'Method', 'Outcome', 'By', 'Note'],
                rows: kit.notifications.slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map(n => [
                    cell(fmtWhen(n.at)), cell(S.label(S.KINDS, n.kind)), cell(S.label(S.METHODS, n.method)),
                    cell(S.label(S.OUTCOMES, n.outcome)), cell(n.by), cell(n.note),
                ]) },
            { title: 'History', head: ['When', 'Change', 'From', 'To', 'By'],
                rows: kit.history.map(h => [cell(fmtWhen(h.at)), cell(h.label || h.field), cell(h.from), cell(h.to), cell(h.by)]) },
        ];
    }

    /**
     * Agency-wide data for the compliance report. Victim names, phones and emails
     * are never copied into it.
     */
    function reportData(opts) {
        const S = C();
        opts = opts || {};
        const rules = opts.rules || S.getRules();
        const now = S.ymd(opts.today || new Date());
        const days = opts.days || 30;
        const stats = S.complianceStats({ rules, today: now, days });
        const alerts = S.listAlerts({ rules, today: now }).map(a => ({
            caseNumber: a.caseNumber, kitRef: a.kitRef, lab: a.lab, status: a.statusLabel,
            rule: a.label, due: a.due, state: a.state, daysLeft: a.daysLeft,
        }));
        const kits = S.allKits().map(k => {
            const sum = S.kitSummary(k.kit, rules, now);
            const d = k.kit.dates;
            return {
                caseNumber: k.caseNumber, kitRef: sum.ref, status: S.label(S.STATUSES, k.kit.status),
                location: S.label(S.LOCATIONS, k.kit.location), received: d.agencyReceived, submitted: d.labSubmitted,
                results: d.resultsReceived, lastContact: sum.lastNotified ? sum.lastNotified.date : '', overdue: sum.overdue,
                disposition: sum.stateLabel + (sum.dispositionDate ? ' ' + sum.dispositionDate : ''), open: sum.state === 'open',
            };
        }).sort((a, b) => ((a.open ? 0 : 1) - (b.open ? 0 : 1)) || (b.overdue - a.overdue) || (a.caseNumber < b.caseNumber ? -1 : a.caseNumber > b.caseNumber ? 1 : 0));
        return { generated: now, days, stats, alerts, kits };
    }

    /** Tables for the agency-wide report. Pure: tests check this, not the PDF. */
    function reportTables(data) {
        const s = data.stats;
        return [
            { title: 'Summary', head: ['Measure', 'Count'], rows: [
                ['Kits on file', s.kits],
                ['Open kits (not dispositioned or destroyed)', s.open],
                ['Kits dispositioned', s.dispositioned || 0],
                ['Kits with an open deadline', s.withDeadline != null ? s.withDeadline : s.open],
                ['Overdue deadlines', s.overdue],
                ['Deadlines due in the next ' + data.days + ' days', s.dueWithin],
                ['Kits awaiting lab results', s.awaitingResults],
                ['Victim contacts logged this month', s.notifiedThisMonth],
                ['Kits destroyed', s.destroyed],
            ].map(r => [cell(r[0]), cell(r[1])]) },
            { title: 'Open deadlines (overdue first)', head: ['Case', 'Kit', 'Laboratory', 'Status', 'Requirement', 'Due', 'State', 'Days left'],
                rows: data.alerts.map(a => [cell(a.caseNumber), cell(a.kitRef), cell(a.lab), cell(a.status), cell(a.rule), cell(a.due),
                    cell(a.state === 'overdue' ? 'OVERDUE' : 'Due soon'), cell(a.daysLeft)]) },
            { title: 'All kits (open first, then overdue)', head: ['Case', 'Kit', 'Status', 'Disposition', 'Location', 'Received', 'Submitted', 'Results', 'Last contact', 'Overdue'],
                rows: data.kits.map(k => [cell(k.caseNumber), cell(k.kitRef), cell(k.status), cell(k.disposition), cell(k.location), cell(k.received),
                    cell(k.submitted), cell(k.results), cell(k.lastContact), cell(k.overdue)]) },
        ];
    }

    /** Pure data behind the PDFs: { data, tables } for the report, or { tables } for a record. */
    function _reportRows(opts) {
        const data = reportData(opts);
        return { data, tables: reportTables(data) };
    }

    // ── PDF drawing ─────────────────────────────────────────────────

    function drawPdf(doc, heading, metaLines, tables, footerNote) {
        const M = 40;
        let y = 44;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(15);
        doc.setTextColor(20, 30, 40);
        doc.text(ascii(heading), M, y);
        y += 16;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(9);
        doc.setTextColor(70, 70, 70);
        metaLines.filter(Boolean).forEach(line => { doc.text(ascii(line), M, y); y += 12; });
        y += 6;
        tables.forEach(t => {
            if (y > 700) { doc.addPage(); y = 44; }
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(11);
            doc.setTextColor(20, 30, 40);
            doc.text(ascii(t.title), M, y + 4);
            y += 12;
            const head = t.head.map(h => ascii(h));
            const rows = t.rows.length ? t.rows : [['None'].concat(new Array(head.length - 1).fill(''))];
            doc.autoTable({
                startY: y,
                head: [head],
                body: rows,
                margin: { left: M, right: M, bottom: 40 },
                theme: 'grid',
                styles: { fontSize: 8, cellPadding: 3, overflow: 'linebreak' },
                headStyles: { fillColor: [22, 52, 66], textColor: 255 },
            });
            y = doc.lastAutoTable.finalY + 18;
        });
        const n = doc.getNumberOfPages();
        for (let i = 1; i <= n; i++) {
            doc.setPage(i);
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(7.5);
            doc.setTextColor(120, 120, 120);
            doc.text(ascii(footerNote + '  |  page ' + i + ' of ' + n), M, 770);
        }
    }

    function newDoc() {
        const J = root && root.jspdf && root.jspdf.jsPDF;
        if (!J) { toast('PDF library not loaded - restart VIPER', 'error'); return null; }
        return new J({ unit: 'pt', format: 'letter' });
    }

    /** One-kit Compliance Record (includes victim contact, in its own section). */
    function complianceRecordPdf(opts) {
        const S = C();
        opts = opts || {};
        const caseNumber = String(opts.caseNumber == null ? '' : opts.caseNumber);
        const got = S.getKit(caseNumber, opts.evidenceId);
        if (!got) { toast('Kit not found', 'error'); return false; }
        const doc = newDoc();
        if (!doc) return false;
        const now = today();
        const by = S.currentUser();
        const kit = got.kit;
        const agency = agencyName();
        const tables = recordTables(kit, { caseNumber }, S.getRules(), now);
        drawPdf(doc, 'VIPER Sexual Assault Kit Compliance Record', [
            agency ? 'Agency: ' + agency : '',
            'Case: ' + caseNumber,
            'Kit: ' + S.kitRef(kit),
            'Generated ' + now + (by ? ' by ' + by : ''),
        ], tables, 'VIPER - Compliance record - contains victim information');
        doc.save('SAK_Compliance_' + fileSafe(caseNumber) + '_' + fileSafe(S.kitRef(kit)) + '.pdf');
        return true;
    }

    /** Agency-wide Kit Compliance Report. No victim names or contact details. */
    function complianceReportPdf(opts) {
        opts = opts || {};
        const doc = newDoc();
        if (!doc) return false;
        const rows = _reportRows(opts);
        const agency = agencyName();
        drawPdf(doc, 'VIPER Sexual Assault Kit Compliance Report', [
            agency ? 'Agency: ' + agency : '',
            'Generated ' + rows.data.generated,
            'Deadline window: next ' + rows.data.days + ' days',
            'Case numbers and kit identifiers only. No victim names or contact details.',
        ], rows.tables, 'VIPER - Compliance report - no victim information');
        doc.save('SAK_Compliance_Report_' + rows.data.generated + '.pdf');
        return true;
    }

    // ── kit finder ──────────────────────────────────────────────────

    function finderDue(n) {
        if (!n) return '';
        if (n.state === 'overdue') return pluralDays(-n.daysLeft) + ' overdue';
        if (n.daysLeft === 0) return 'due today';
        return pluralDays(n.daysLeft) + ' left';
    }

    /** Rows of the kit finder table (pure; rows from SakCore.findKits). */
    function finderRowsHtml(rows) {
        if (!rows.length) return '<tr><td colspan="7" class="px-2 py-3 text-gray-500">No kits match.</td></tr>';
        return rows.map(r => {
            const link = r.caseId != null && r.caseId !== '';
            const next = r.next
                ? '<span class="inline-flex px-1.5 py-0.5 rounded border text-[11px] ' + (STATE_CLS[r.next.state] || STATE_CLS.closed) + '">' +
                    esc(r.next.label + ' - ' + r.next.due + ' (' + finderDue(r.next) + ')') + '</span>'
                : '<span class="text-gray-500">' + esc(r.state === 'open' ? 'No open deadline' : 'None (closed)') + '</span>';
            return '<tr class="border-b border-gray-800 align-top' + (link ? ' cursor-pointer hover:bg-gray-800/60' : '') + '"' +
                (link ? ' data-sak-find-case="' + esc(r.caseId) + '" tabindex="0" title="Open case ' + esc(r.caseNumber) + '"' : ' title="That case is no longer in VIPER"') + '>' +
                '<td class="px-2 py-1.5 text-gray-100 whitespace-nowrap">' + esc(r.caseNumber) + '</td>' +
                '<td class="px-2 py-1.5 text-gray-200">' + esc(r.kitRef) + (r.lab ? '<div class="text-[11px] text-gray-500">' + esc(r.lab) + '</div>' : '') + '</td>' +
                '<td class="px-2 py-1.5 text-gray-200">' + esc(r.statusLabel) + '</td>' +
                '<td class="px-2 py-1.5 text-gray-200 whitespace-nowrap">' + esc(r.stateLabel + (r.dispositionDate ? ' ' + r.dispositionDate : '')) + '</td>' +
                '<td class="px-2 py-1.5">' + next + '</td>' +
                '<td class="px-2 py-1.5 text-gray-200 whitespace-nowrap">' + esc(r.lastContact || 'none logged') + '</td>' +
                '<td class="px-2 py-1.5 text-gray-200">' + esc(r.overdue || '') + '</td>' +
                '</tr>';
        }).join('');
    }

    /**
     * Search kits across all cases: Open / Dispositioned or destroyed / All, plus
     * free text (case number, CoSAK, barcode, lab case number, lab, status).
     * opts.openCase(caseId) opens a case when a row is clicked.
     */
    function openKitFinder(opts) {
        opts = opts || {};
        const S = C();
        if (!root || !root.document) return null;
        const filterOpts = S.KIT_FILTERS.map(f => '<option value="' + esc(f.v) + '"' + (f.v === (opts.filter || 'open') ? ' selected' : '') + '>' + esc(f.l) + '</option>').join('');
        const body = `
            <div class="flex flex-wrap items-end gap-3 mb-3">
                <label class="block"><span class="${LABEL}">Show</span><select data-sak-find-filter class="${INPUT}">${filterOpts}</select></label>
                <label class="block flex-1 min-w-[220px]"><span class="${LABEL}">Search</span>
                    <input type="search" data-sak-find-q class="${INPUT}" placeholder="Case number, CoSAK, barcode, lab case number, lab or status"></label>
            </div>
            <p class="text-xs text-gray-400 mb-2" data-sak-find-count></p>
            <div class="overflow-x-auto"><table class="w-full text-xs">
                <thead><tr>${['Case', 'Kit', 'Status', 'Disposition', 'Next deadline', 'Last victim contact', 'Overdue']
                    .map(h => '<th class="text-left font-semibold text-gray-400 px-2 py-1.5 border-b border-gray-700 whitespace-nowrap">' + esc(h) + '</th>').join('')}</tr></thead>
                <tbody data-sak-find-rows></tbody>
            </table></div>
            <p class="mt-3 text-[11px] text-gray-500">Open = not dispositioned and not destroyed; these are the kits that can still owe deadlines and victim notifications. Victim names and contact details are not shown here.</p>`;
        const modal = openModal('Find sexual assault kits', body, '<button type="button" data-sak-cancel class="' + BTN_GREY + '">Close</button>', 'max-w-5xl');
        const sel = modal.querySelector('[data-sak-find-filter]');
        const qEl = modal.querySelector('[data-sak-find-q]');
        const tbody = modal.querySelector('[data-sak-find-rows]');
        const count = modal.querySelector('[data-sak-find-count]');
        const draw = () => {
            const rows = S.findKits({ filter: sel.value, q: qEl.value });
            tbody.innerHTML = finderRowsHtml(rows);
            const f = S.KIT_FILTERS.find(x => x.v === sel.value);
            count.textContent = rows.length + ' kit' + (rows.length === 1 ? '' : 's') + ' - ' + (f ? f.l : '') + (qEl.value.trim() ? ' matching "' + qEl.value.trim() + '"' : '');
        };
        const go = (tr) => {
            const id = tr && tr.getAttribute('data-sak-find-case');
            if (!id) return;
            if (typeof opts.openCase === 'function') { closeModal(); opts.openCase(id); }
            else toast('Open the case from All Cases', 'warning');
        };
        sel.addEventListener('change', draw);
        qEl.addEventListener('input', draw);
        tbody.addEventListener('click', (e) => go(e.target && e.target.closest ? e.target.closest('[data-sak-find-case]') : null));
        tbody.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(e.target && e.target.closest ? e.target.closest('[data-sak-find-case]') : null); });
        modal.querySelector('[data-sak-cancel]').addEventListener('click', closeModal);
        draw();
        qEl.focus();
        return modal;
    }

    // ── delegated actions for innerHTML panels ──────────────────────

    function onDocClick(e) {
        const target = e && e.target;
        const el = target && typeof target.closest === 'function' ? target.closest('[data-sak-action]') : null;
        if (!el) return;
        const action = el.getAttribute('data-sak-action');
        const caseNumber = el.getAttribute('data-sak-case') || '';
        const evidenceId = el.getAttribute('data-sak-id') || null;
        const kind = el.getAttribute('data-sak-kind') || '';
        switch (action) {
            case 'edit':
            case 'status':
                openKitDialog({ caseNumber, evidenceId });
                break;
            case 'log':
                openLogDialog({ caseNumber, evidenceId, kind });
                break;
            case 'history':
                openHistoryDialog({ caseNumber, evidenceId });
                break;
            case 'pdf':
                complianceRecordPdf({ caseNumber, evidenceId });
                break;
            case 'notice':
                copyNotice(kind || 'status90', { caseNumber, evidenceId });
                break;
            case 'outlook':
                openOutlook({ email: el.getAttribute('data-sak-email') || '' });
                break;
            case 'copy-email': {
                const addr = el.getAttribute('data-sak-email') || '';
                copyText(addr).then(ok => toast(ok ? 'Email copied' : 'Could not copy the email', ok ? 'success' : 'error'));
                break;
            }
            default:
                break;
        }
    }

    let delegated = false;
    function installDelegation() {
        if (delegated || !root || !root.document || typeof root.document.addEventListener !== 'function') return;
        delegated = true;
        root.document.addEventListener('click', onDocClick);
    }
    installDelegation();

    return {
        openKitDialog,
        openLogDialog,
        openHistoryDialog,
        openOutlook,
        copyNotice,
        complianceRecordPdf,
        complianceReportPdf,
        openKitFinder,
        renderKitPanel,
        deadlineBadge,
        // pure helpers (tests)
        esc,
        ascii,
        copyText,
        closeModal,
        recordTables,
        reportData,
        finderRowsHtml,
        _reportRows,
        _onDocClick: onDocClick,
    };
}));
