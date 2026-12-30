/**
 * modules/case-forms/aj-booking-ui.js — renderer + pure helpers.
 *
 * Apache Junction 9-page booking packet. Suspects only, off by default.
 * Settings turns it on (the backend repairs the copy the officer chose).
 * The popup lists every editable box of the packet, grouped by page. Only
 * trustworthy identity, case, officer and chosen-victim boxes are pre-filled;
 * everything else stays blank for the officer. Unknown checkboxes are never
 * guessed and are left out of the fill.
 *
 *   window.ViperAjBooking.showSettings(target)   mount the off-default toggle
 *   window.ViperAjBooking.refreshStatus()        → Promise<boolean>; backend is authoritative
 *   window.ViperAjBooking.button(listKey, index) → HTML ('' unless suspect and enabled)
 *   window.ViperAjBooking.open({ listKey, index, ctx })
 *   window.ViperAjBooking.setContext(ctx)        ctx (or a function returning it) for global openAjBooking(index)
 *
 * Page preview: window.electronAPI.ajBookingPage({ page }) (zero-based) → { success, dataBase64, width, height, boxes }.
 * Pages load lazily and are cached only in the open popup. The popup works without it.
 *
 * Under node only the pure helpers load (tests). Values are never logged or stored;
 * the only localStorage key is viperAjBookingEnabled.
 */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root && root.document) root.ViperAjBooking = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    const Sources = () => (root && root.ViperCaseFormSources) || require('./form-sources.js');

    const ENABLED_KEY = 'viperAjBookingEnabled';
    const EVENT = 'viper:aj-booking-status';
    const EDITABLE = ['text', 'checkbox', 'dropdown', 'list', 'radio'];
    // Only these prefixes are ever pre-filled, and only for names listed in the mapping.
    const TRUSTED_RE = /^(case|suspect|officer|victim)_/;

    // Printed page groups, from the packet itself. Pages 7–9 are not named further.
    const PAGE_LABELS = {
        1: 'Master entry',
        2: 'Victim / lawful representative',
        3: 'Booking record',
        4: 'Booking record',
        5: 'Court & supporting',
        6: 'Charging review',
        7: 'Supporting forms',
        8: 'Supporting forms',
        9: 'Supporting forms',
    };

    // Explicit labels for semantic names (text printed beside the box on the packet).
    const LABELS = {
        case_report_date: 'Report date', case_dr_number: 'DR number', case_arrest_number: 'Arrest number',
        case_offense_date: 'Offense date', case_offense_time: 'Offense time', case_offense_location: 'Offense location',
        case_arrest_date: 'Arrest date', case_arrest_time: 'Arrest time', case_arrest_location: 'Arrest location',
        case_related_report: 'Related report #',
        suspect_last_name: 'Last name', suspect_first_name: 'First name', suspect_middle_name: 'Middle name',
        suspect_age: 'Age', suspect_dob: 'DOB', suspect_sex: 'Sex', suspect_race: 'Race',
        suspect_height: 'Height', suspect_weight: 'Weight', suspect_hair: 'Hair color', suspect_eyes: 'Eye color',
        suspect_address: 'Address (street, city, state, zip)', suspect_ssn: 'SSN', suspect_gang_name: 'Gang name',
        officer_last_name: 'Officer last name', officer_phone: 'Officer phone',
        victim_name: 'Victim name', victim_gender: 'Victim sex', victim_birthdate: 'Victim birthdate',
        victim_address: 'Victim address', victim_city: 'Victim city', victim_state: 'Victim state',
        victim_zip: 'Victim zip', victim_phone: 'Victim phone',
        court_jurisdiction: 'Justice court / jurisdiction', court_court: 'Court', court_precinct: 'Precinct',
    };
    const CHARGE_RE = /^case_charge(\d)_(ars|cite|warrant|desc|bond_amount|cash_secure|felony|misdemeanor|counts)$/;
    const CHARGE_WORDS = {
        ars: 'ARS', cite: 'Cite #', warrant: 'Warrant #', desc: 'Description', bond_amount: 'Bond amount',
        cash_secure: 'Cash or secure', felony: 'Felony', misdemeanor: 'Misdemeanor', counts: 'Counts',
    };

    const str = (v) => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();

    /* ── Shared state (no DOM) ─────────────────────────────────────────── */

    let cached = false;   // last backend answer
    try { cached = !!root && !!root.localStorage && root.localStorage.getItem(ENABLED_KEY) === 'true'; } catch (_) { cached = false; }

    function setCached(on) {
        cached = !!on;
        try { if (root && root.localStorage) root.localStorage.setItem(ENABLED_KEY, cached ? 'true' : 'false'); } catch (_) { /* ignore */ }
    }

    function emit() {
        try {
            if (root && typeof root.dispatchEvent === 'function' && root.CustomEvent) {
                root.dispatchEvent(new root.CustomEvent(EVENT, { detail: { enabled: cached } }));
            }
        } catch (_) { /* ignore */ }
    }

    /* ── Pure helpers ──────────────────────────────────────────────────── */

    const fmtDate = (v) => { const S = Sources(); return S.parseDate(v) ? S.formatDate(v) : ''; };

    // The victim's own phone or identifier only: normPerson's agency-phone fallback is dropped.
    function identifierlessPhone(raw, normalized) {
        const agency = str(raw.agencyPhone);
        return agency && normalized.phone === agency ? '' : normalized.phone;
    }

    // "Det. Pat Sample" → "Sample"; "Sample" → "Sample"; "Smith Jr" stays "Smith Jr".
    function lastNameOf(full) {
        const sp = Sources().splitName(full);
        return sp.last || str(full);
    }

    function addressLine(p) {
        const city = [p.city, [p.state, p.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
        return [p.street, city].filter(Boolean).join(', ');
    }

    /**
     * Every mapped box and its value, from the people and case the officer chose.
     * name → { value, source }. Empty values are left out.
     *   o: { ctx, person (suspect record), officer (agency profile), victim (victim record), now }
     * Age is taken at the arrest date when the person record has one, else on `now`.
     */
    function mappedValues(o) {
        const S = Sources();
        const out = {};
        const put = (name, value, source) => { const v = str(value); if (v) out[name] = { value: v, source }; };
        const now = o.now || new Date();
        const ctx = o.ctx || {};
        const cur = ctx.currentCase || {};

        put('case_report_date', fmtDate(now), 'case');
        put('case_dr_number', ctx.caseNumber || cur.caseNumber, 'case');
        put('case_offense_date', fmtDate(cur.offenseDate), 'case');

        if (o.person) {
            const rec = o.person;
            const p = S.normPerson(rec);
            const arrest = S.parseDate(rec.arrestDate) ? rec.arrestDate : null;
            put('case_arrest_date', fmtDate(arrest), 'suspect');
            put('suspect_last_name', p.lastName, 'suspect');
            put('suspect_first_name', p.firstName, 'suspect');
            put('suspect_middle_name', p.middleName, 'suspect');
            put('suspect_dob', fmtDate(p.dob), 'suspect');
            put('suspect_age', S.ageOn(p.dob, arrest || now), 'suspect');
            put('suspect_sex', p.sex, 'suspect');
            put('suspect_race', p.race, 'suspect');
            put('suspect_height', p.height, 'suspect');
            put('suspect_weight', p.weight, 'suspect');
            put('suspect_hair', p.hair, 'suspect');
            put('suspect_eyes', p.eyes, 'suspect');
            put('suspect_address', addressLine(p), 'suspect');
        }

        if (o.officer) {
            const f = S.officerFrom(o.officer);
            put('officer_last_name', lastNameOf(f.name), 'officer');
            put('officer_phone', f.phone, 'officer');
        }

        if (o.victim) {
            const v = S.normPerson(o.victim);
            put('victim_name', v.fullName, 'victim');
            put('victim_gender', v.sex, 'victim');
            put('victim_birthdate', fmtDate(v.dob), 'victim');
            put('victim_address', v.street, 'victim');
            put('victim_city', v.city, 'victim');
            put('victim_state', v.state, 'victim');
            put('victim_zip', v.zip, 'victim');
            // normPerson falls back to the agency phone; never print that as the victim's number.
            const vPhone = str(o.victim.phone) || identifierlessPhone(o.victim, v);
            put('victim_phone', vPhone, 'victim');
        }
        return out;
    }

    /**
     * What the popup starts with. Only text boxes whose names are trusted and mapped.
     * Never a checkbox, never a charge, never a first victim.
     *   fields: inspect fields. opts: as mappedValues.
     * → { values: {name: string}, sources: {name: 'case'|'suspect'|'officer'|'victim'}, skipped: [mapped names absent from this packet] }
     */
    function buildDefaults(fields, opts) {
        const mapped = mappedValues(opts || {});
        const values = {}, sources = {}, present = new Set();
        (Array.isArray(fields) ? fields : []).forEach(f => {
            if (!f || !f.name) return;
            present.add(f.name);
            const m = mapped[f.name];
            if (!m || !TRUSTED_RE.test(f.name) || f.readOnly || f.type !== 'text') return;
            values[f.name] = m.value;
            sources[f.name] = m.source;
        });
        const skipped = Object.keys(mapped).filter(n => !present.has(n));
        return { values, sources, skipped };
    }

    /**
     * The values to send. Text: non-blank strings. Checkboxes: 'yes' → true,
     * 'no' → false, anything else (unknown) is omitted.
     */
    function fillValues(fields, state) {
        const out = {};
        (Array.isArray(fields) ? fields : []).forEach(f => {
            if (!f || f.readOnly || !EDITABLE.includes(f.type)) return;
            const raw = state ? state[f.name] : undefined;
            if (f.type === 'checkbox') {
                if (raw === 'yes') out[f.name] = true;
                else if (raw === 'no') out[f.name] = false;
                return;
            }
            if (typeof raw === 'string' && raw.trim()) out[f.name] = raw;
        });
        return out;
    }

    function isFilled(f, state) {
        const v = state ? state[f.name] : undefined;
        return v !== undefined && v !== null && String(v) !== '';
    }

    function pageLabel(page1) { return PAGE_LABELS[page1] || `Page ${page1}`; }

    function labelFor(name) {
        if (LABELS[name]) return LABELS[name];
        const c = CHARGE_RE.exec(name);
        return c ? `Charge ${c[1]} · ${CHARGE_WORDS[c[2]]}` : '';
    }

    /** How the popup shows one box: explicit label (exact), or the inspect heuristic (guess), or the raw name. */
    function describeField(f) {
        const boxes = f.boxes || f.widgets || [];
        const b = boxes[0] || {};
        const explicit = labelFor(f.name);
        const heur = str(f.label);
        return {
            title: explicit || heur || f.name,
            guess: !explicit && !!heur,
            raw: f.name,
            orig: f.originalName && f.originalName !== f.name ? f.originalName : '',
            where: `p${Number(f.page) + 1}` + (b.x != null ? ` · ${Math.round(b.x)},${Math.round(b.y)}` : ''),
            linked: boxes.length,
        };
    }

    /** Fields grouped by page (1-based page numbers), keeping the packet's reading order inside a page. */
    function groupByPage(fields) {
        const groups = new Map();
        (Array.isArray(fields) ? fields : []).slice().sort((a, b) => (Number(a.page) || 0) - (Number(b.page) || 0)).forEach(f => {
            const p = Number(f.page) || 0;
            if (!groups.has(p)) groups.set(p, { page: p + 1, label: pageLabel(p + 1), fields: [] });
            groups.get(p).fields.push(f);
        });
        return [...groups.values()].sort((a, b) => a.page - b.page);
    }

    /** The rows to show: search (name, raw name, title, page) and "only missing". */
    function matchFields(fields, state, opts) {
        const q = str(opts && opts.q).toLowerCase();
        const onlyMissing = !!(opts && opts.onlyMissing);
        return (Array.isArray(fields) ? fields : []).filter(f => {
            if (onlyMissing && isFilled(f, state)) return false;
            if (!q) return true;
            const d = describeField(f);
            return [f.name, f.originalName, d.title, pageLabel(Number(f.page) + 1), 'p' + (Number(f.page) + 1)]
                .join(' ').toLowerCase().includes(q);
        });
    }

    /* Page preview: pure checks on the backend reply and box geometry. No DOM. */

    const PAGE_COUNT = 9;   // the packet is 9 pages
    const B64_RE = /^[A-Za-z0-9+\/]+={0,2}$/;

    /** Validated page image, or null. Boxes keep only finite, positive geometry and string names. */
    function pageImage(r) {
        if (!r || r.success !== true || typeof r.dataBase64 !== 'string' || !B64_RE.test(r.dataBase64)) return null;
        const width = Number(r.width), height = Number(r.height);
        if (!(width > 0) || !(height > 0)) return null;
        const boxes = [];
        (Array.isArray(r.boxes) ? r.boxes : []).forEach(b => {
            if (!b || typeof b.name !== 'string' || !b.name) return;
            const x = Number(b.x), y = Number(b.y), w = Number(b.width), h = Number(b.height);
            if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return;
            boxes.push({ name: b.name, x, y, width: w, height: h });
        });
        return { src: 'data:image/png;base64,' + r.dataBase64, width, height, boxes };
    }

    /** A box as percentages of the page image (0–100), or null when its top-left is off the page. */
    function boxPct(b, width, height) {
        if (!b || !(width > 0) || !(height > 0)) return null;
        const left = b.x / width * 100, top = b.y / height * 100;
        const pw = b.width / width * 100, ph = b.height / height * 100;
        if (![left, top, pw, ph].every(Number.isFinite) || left < 0 || top < 0 || left >= 100 || top >= 100) return null;
        return { left, top, width: Math.min(pw, 100 - left), height: Math.min(ph, 100 - top) };
    }

    /* Suspect-only button. Shown only when the cached status says enabled. */
    function button(listKey, index) {
        const i = Number(index);
        if (listKey !== 'suspects' || !cached || !Number.isInteger(i) || i < 0) return '';
        return `<button type="button" onclick="openAjBooking(${i})" title="Fill the Apache Junction booking packet" class="px-4 py-2 bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500 rounded-lg text-sky-300 transition flex items-center gap-2">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/></svg>
            AJPD booking packet
        </button>`;
    }

    const helpers = {
        PAGE_LABELS, LABELS, TRUSTED_RE, EDITABLE, PAGE_COUNT,
        lastNameOf, addressLine, mappedValues, buildDefaults, fillValues, isFilled,
        pageLabel, labelFor, describeField, groupByPage, matchFields, button, pageImage, boxPct,
        _setCachedEnabled(on) { cached = !!on; },
    };
    if (!root || !root.document) return helpers;

    /* ── Renderer ──────────────────────────────────────────────────────── */

    const api = () => root.electronAPI || {};
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    let ctxSource = null;
    let M = null;      // open popup
    let SET = null;    // mounted settings

    function toast(msg, kind) {
        try { if (root.viperToast) return root.viperToast(msg, kind || 'info'); } catch (_) { /* ignore */ }
    }

    function storesOf(ctx) {
        try { return (ctx && ctx.getStores && ctx.getStores()) || {}; } catch (_) { return {}; }
    }

    function resolveCtx() {
        try { return typeof ctxSource === 'function' ? ctxSource() : (ctxSource || {}); } catch (_) { return {}; }
    }

    function readOfficer() {
        let raw = {};
        try { raw = JSON.parse(root.localStorage.getItem('viperAgencyProfile') || '{}') || {}; } catch (_) { raw = {}; }
        const AP = root.WarrantAuthorAgencyProfile;
        try { return AP && typeof AP.normalize === 'function' ? AP.normalize(raw) : raw; } catch (_) { return raw; }
    }

    /* Backend status → cache + event. Buttons listen for the event and re-render. */
    async function refreshStatus() {
        const fn = api().ajBookingStatus;
        if (typeof fn === 'function') {
            try {
                const r = await fn();
                if (r && r.success) setCached(!!r.enabled);
            } catch (_) { /* keep the cached answer */ }
        }
        emit();
        return cached;
    }

    /* ── Settings ──────────────────────────────────────────────────────── */

    function paintSettings() {
        if (!SET || !SET.el) return;
        const t = SET.el.querySelector('[data-ajs-toggle]');
        if (t) { t.checked = cached; t.disabled = SET.busy; }
        const st = SET.el.querySelector('[data-ajs-state]');
        if (st) st.textContent = cached ? 'On' : 'Off';
        const msg = SET.el.querySelector('[data-ajs-msg]');
        if (msg) {
            msg.className = `text-xs mt-2 ${SET.err ? 'text-red-300' : 'text-gray-400'}`;
            msg.textContent = SET.err || SET.msg || '';
        }
    }

    async function toggleSettings(want) {
        if (!SET || SET.busy) return;
        const mine = SET;
        SET.busy = true; SET.err = ''; SET.msg = want ? 'Choose your copy of the booking packet (PDF) once…' : '';
        paintSettings();
        let r = null, err = '';
        try {
            r = want ? await api().ajBookingEnable() : await api().ajBookingDisable();
        } catch (e) { err = String(e && e.message || e); }
        if (SET !== mine) return;
        SET.busy = false;
        if (err) SET.err = err;
        else if (r && r.canceled) SET.msg = 'Not turned on: no packet chosen.';
        else if (!r || !r.success) SET.err = (r && r.error) || 'Could not change the setting';
        else {
            setCached(!!r.enabled);
            emit();
            if (want && r.enabled) {
                const warn = Array.isArray(r.warnings) && r.warnings.length ? ` ${r.warnings.length} warning(s).` : '';
                SET.msg = `Packet ready: ${r.fieldCount || 0} boxes.${r.fixedTextRemoved ? ' Fixed page 5 sentence removed.' : ''}${warn}`;
            } else {
                SET.msg = 'Off. Filled forms already saved are kept.';
            }
        }
        paintSettings();
    }

    function showSettings(target) {
        const el = typeof target === 'string' ? root.document.getElementById(target) : target;
        if (!el) return;
        SET = { el, busy: false, msg: '', err: '' };
        el.innerHTML = `
            <div class="glass-card rounded-xl p-4" data-ajs-root>
                <div class="flex items-start justify-between gap-4">
                    <div class="min-w-0">
                        <h4 class="text-sm font-semibold text-white">Apache Junction booking packet</h4>
                        <p class="text-xs text-gray-400 mt-1">Off by default. When on, suspects get an "AJPD booking packet" button.
                            VIPER does not ship this packet. Choose your copy of the PDF once; VIPER repairs its own copy on this computer:
                            it removes the fixed example sentence on page 5 and splits shared generic boxes so each one fills independently.
                            Turning it off hides the button and keeps forms you already filled.</p>
                    </div>
                    <label class="flex items-center gap-2 text-xs text-gray-200 shrink-0 cursor-pointer">
                        <input type="checkbox" data-ajs-toggle class="w-4 h-4" aria-label="Use the Apache Junction booking packet">
                        <span data-ajs-state>Off</span>
                    </label>
                </div>
                <p data-ajs-msg class="text-xs mt-2 text-gray-400" role="status" aria-live="polite"></p>
            </div>`;
        if (!el.__ajsWired) {
            el.__ajsWired = true;
            el.addEventListener('change', (e) => {
                const t = e.target;
                if (t && t.matches && t.matches('[data-ajs-toggle]')) toggleSettings(!!t.checked);
            });
        }
        paintSettings();
        refreshStatus().then(paintSettings);
    }

    /* ── Popup ─────────────────────────────────────────────────────────── */

    function setContext(ctx) { ctxSource = ctx || null; }

    function close() {
        if (!M) return;
        try { root.document.removeEventListener('keydown', M.onKey); } catch (_) { /* ignore */ }
        try { M.el.remove(); } catch (_) { /* ignore */ }
        const back = M.returnFocus;
        M = null;
        try { if (back && back.focus && back.isConnected) back.focus(); } catch (_) { /* ignore */ }
    }

    const CTRL_SEL = 'button:not([disabled]), input:not([disabled]), select:not([disabled])';

    function trapTab(e) {
        const items = [...M.el.querySelectorAll(CTRL_SEL)];
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        const act = root.document.activeElement;
        if (e.shiftKey && (act === first || !M.el.contains(act))) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && (act === last || !M.el.contains(act))) { e.preventDefault(); first.focus(); }
    }

    function onKey(e) {
        if (!M) return;
        if (e.key === 'Escape') { if (!M.busy) { e.preventDefault(); close(); } return; }
        if (e.key === 'Tab') trapTab(e);
    }

    function rowHtml(f) {
        const d = describeField(f);
        const v = M.state[f.name] == null ? '' : M.state[f.name];
        const name = esc(f.name);
        let control;
        if (f.type === 'checkbox') {
            const opt = (val, text) => `<option value="${val}" ${v === val ? 'selected' : ''}>${text}</option>`;
            control = `<select data-aj-field="${name}" data-aj-tri aria-label="${esc(d.title)} (yes, no or unknown)" title="Unknown: left blank on the printed form. Not a confirmed Yes or No." class="w-full bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100">
                ${opt('', 'Unknown (blank on form)')}${opt('yes', 'Yes (checked)')}${opt('no', 'No (left unchecked)')}</select>`;
        } else if (f.type === 'dropdown' || f.type === 'list' || f.type === 'radio') {
            const opts = (Array.isArray(f.options) ? f.options : []).map(o => `<option value="${esc(o)}" ${v === o ? 'selected' : ''}>${esc(o)}</option>`).join('');
            control = `<select data-aj-field="${name}" aria-label="${esc(d.title)}" class="w-full bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100">
                <option value="">—</option>${opts}</select>`;
        } else {
            control = `<input type="text" data-aj-field="${name}" value="${esc(v)}" ${f.maxLength ? `maxlength="${Number(f.maxLength)}"` : ''} autocomplete="off" spellcheck="false" aria-label="${esc(d.title)}" class="w-full bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100 focus:border-viper-cyan focus:outline-none">`;
        }
        const guess = d.guess ? ' <span class="text-[10px] text-amber-300" title="Guessed from nearby text; check the PDF">≈ guess</span>' : '';
        const linked = d.linked > 1 ? ` · linked ×${d.linked}` : '';
        const orig = d.orig ? ` · from ${esc(d.orig)}` : '';
        return `<div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 items-center py-1.5 border-b border-gray-800/60">
            <div class="min-w-0">
                <div class="text-xs text-gray-100 truncate" title="${esc(d.title)}">${esc(d.title)}${guess}</div>
                <div class="text-[10px] text-gray-500 font-mono truncate" title="${name}">${name}${orig} · ${esc(d.where)}${linked}</div>
            </div>
            <div class="min-w-0">${control}</div>
        </div>`;
    }

    function paintCount() {
        if (!M || !M.el) return;
        const filled = M.fields.filter(f => isFilled(f, M.state)).length;
        const c = M.el.querySelector('[data-ajb-count]');
        if (c) c.textContent = `${filled} of ${M.fields.length} boxes filled`;
    }

    function paintBody() {
        if (!M || !M.el) return;
        const box = M.el.querySelector('[data-ajb-body]');
        if (!box) return;
        if (M.loading) { box.innerHTML = '<p class="text-sm text-gray-400">Reading the packet…</p>'; return; }
        if (!M.fields.length) { box.innerHTML = '<p class="text-sm text-gray-400">No editable boxes in this packet.</p>'; return; }
        const rows = matchFields(M.fields, M.state, { q: M.q, onlyMissing: M.onlyMissing });
        if (!rows.length) { box.innerHTML = '<p class="text-sm text-gray-400">No boxes match.</p>'; return; }
        box.innerHTML = groupByPage(rows).map(g => `
            <section class="mb-4" aria-label="Page ${g.page}">
                <h4 class="sticky top-0 bg-gray-900/90 backdrop-blur-sm text-[11px] uppercase tracking-wider text-viper-cyan py-1">Page ${g.page} · ${esc(g.label)} <span class="text-gray-500 normal-case">(${g.fields.length})</span></h4>
                ${g.fields.map(rowHtml).join('')}
            </section>`).join('');
    }

    function paintFooter() {
        if (!M || !M.el) return;
        const f = M.el.querySelector('[data-ajb-footer]');
        if (!f) return;
        const blocked = M.busy || M.loading || !M.fields.length;
        const canCase = !!M.caseNumber;
        const btn = (act, label, disabled, primary) => `<button type="button" data-ajb-act="${act}" ${disabled ? 'disabled' : ''}
            class="px-3 py-1.5 text-xs rounded-lg border disabled:opacity-50 ${primary ? 'bg-viper-cyan/20 hover:bg-viper-cyan/30 border-viper-cyan text-viper-cyan' : 'border-gray-600 text-gray-200 hover:bg-gray-700/40'}">${label}</button>`;
        f.innerHTML = `
            <span class="text-[11px] text-gray-500 mr-auto">Review the packet before use. Nothing is signed automatically.</span>
            ${btn('close', 'Cancel', M.busy, false)}
            ${btn('saveAs', 'Save PDF as…', blocked, false)}
            ${btn('case', canCase ? 'Save to case' : 'Save to case (no case open)', blocked || !canCase, false)}
            ${btn('open', 'Open PDF to review / print', blocked, true)}`;
    }

    function paintResult() {
        if (!M || !M.el) return;
        const box = M.el.querySelector('[data-ajb-result]');
        if (!box) return;
        const r = M.result;
        if (M.error) { box.innerHTML = `<p role="alert" class="text-xs text-red-300 mt-3">${esc(M.error)}</p>`; return; }
        if (!r) { box.innerHTML = ''; return; }
        if (r.canceled) { box.innerHTML = '<p class="text-xs text-gray-400 mt-3">Save cancelled.</p>'; return; }
        const done = r.mode === 'open' ? 'Opened for review and printing.'
            : r.mode === 'case' ? `Saved to the case: ${esc(r.fileName)}`
                : `Saved: ${esc(r.filePath)}`;
        const warns = r.warnings || [];
        const list = warns.slice(0, 50).map(w => `<li>${esc(w.field ? w.field + ': ' : '')}${esc(w.message || w.code || '')}</li>`).join('');
        box.innerHTML = `<div class="mt-3 text-xs text-gray-200">${done}
            ${warns.length ? `<details class="mt-1 text-amber-300"><summary class="cursor-pointer">${warns.length} warning${warns.length === 1 ? '' : 's'}</summary><ul class="mt-1 ml-4 list-disc text-gray-400">${list}</ul></details>` : ''}
        </div>`;
    }

    /* Page preview: the image of the current page with one overlay button per box of a known field. */
    function paintPreview() {
        if (!M || !M.el) return;
        const pane = M.el.querySelector('[data-ajb-preview]');
        if (!pane) return;
        const sel = pane.querySelector('[data-ajb-pv-page]');
        if (sel && sel.value !== String(M.page)) sel.value = String(M.page);
        pane.querySelectorAll('[data-ajb-pv-nav]').forEach(b => {
            const next = M.page + Number(b.getAttribute('data-ajb-pv-nav'));
            b.disabled = next < 0 || next >= PAGE_COUNT;
        });
        const stage = pane.querySelector('[data-ajb-pv-stage]');
        const msg = pane.querySelector('[data-ajb-pv-msg]');
        const status = pane.querySelector('[data-ajb-pv-status]');
        const entry = M.pages.get(M.page);
        const ready = entry && entry.status === 'ready' ? entry.image : null;
        if (status) status.textContent = ready ? `${ready.boxes.length} boxes on this page` : '';
        if (msg) {
            msg.textContent = ready ? ''
                : !entry ? (M.loading ? 'Reading the packet…' : M.error ? 'Page preview unavailable.' : `Loading page ${M.page + 1}…`)
                    : entry.status === 'loading' ? `Loading page ${M.page + 1}…` : entry.error;
        }
        if (!stage) return;
        if (!ready) { stage.textContent = ''; stage.removeAttribute('data-page'); return; }
        if (stage.getAttribute('data-page') !== String(M.page) || !stage.firstElementChild) {
            stage.textContent = '';
            const img = root.document.createElement('img');
            img.src = ready.src;   // data URL built from a validated base64 payload
            img.alt = `Booking packet page ${M.page + 1}, ${pageLabel(M.page + 1)}`;
            img.className = 'block w-full h-auto select-none';
            img.draggable = false;
            stage.appendChild(img);
            stage.setAttribute('data-page', String(M.page));
        }
        stage.querySelectorAll('[data-ajb-box]').forEach(n => n.remove());
        ready.boxes.forEach(b => {
            const f = M.byName.get(b.name);
            const pct = f ? boxPct(b, ready.width, ready.height) : null;
            if (!pct) return;
            const d = describeField(f);
            const on = b.name === M.focusName;
            const btn = root.document.createElement('button');
            btn.type = 'button';
            // Name goes in through setAttribute, never into markup.
            btn.setAttribute('data-ajb-box', b.name);
            btn.setAttribute('title', `${d.title} · ${d.raw}`);
            btn.setAttribute('aria-label', `${d.title}, field ${d.raw}`);
            btn.className = 'absolute rounded-[2px] border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-white '
                + (on ? 'border-2 border-viper-cyan bg-viper-cyan/25 z-10' : 'border-amber-300/60 bg-amber-300/5 hover:bg-amber-300/20');
            btn.style.left = pct.left + '%';
            btn.style.top = pct.top + '%';
            btn.style.width = pct.width + '%';
            btn.style.height = pct.height + '%';
            stage.appendChild(btn);
        });
    }

    function paintAll() { paintCount(); paintBody(); paintFooter(); paintResult(); paintPreview(); }

    function mountShell(victims) {
        const opt = (v, i) => `<option value="${i}">${esc(Sources().normPerson(v).fullName || `Victim ${i + 1}`)}</option>`;
        const pageOpts = Array.from({ length: PAGE_COUNT }, (_, i) => `<option value="${i}">Page ${i + 1} · ${esc(pageLabel(i + 1))}</option>`).join('');
        M.el = root.document.createElement('div');
        M.el.className = 'fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-50 p-4';
        M.el.setAttribute('data-ajb-modal', '');
        M.el.innerHTML = `
            <div class="glass-card rounded-xl p-5 max-w-7xl w-full max-h-[90vh] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="ajb-title">
                <div class="flex justify-between items-start gap-3 mb-3">
                    <div class="min-w-0">
                        <h3 id="ajb-title" class="text-xl font-bold text-white">AJPD booking packet</h3>
                        <p class="text-xs text-gray-400 truncate">for <span class="text-gray-200">${esc(M.name)}</span> (suspect)</p>
                    </div>
                    <button type="button" data-ajb-act="close" class="text-gray-400 hover:text-white text-xl leading-none px-1" aria-label="Close">×</button>
                </div>
                <div class="text-[11px] text-gray-400 space-y-1 mb-3">
                    <p>Pre-filled only from this case, the suspect, your agency profile and the victim you choose. Everything else is blank until you enter it. Unknown checkboxes are left blank on the printed form: not a confirmed Yes or No, and left out of the fill.</p>
                    <p>Not pre-filled: charges, offense and arrest locations, SSN, gang, alias, birthplace, court fields.</p>
                    <p><span class="text-amber-300">≈ guess</span> labels come from nearby text on the form. Check them against the source PDF; many pages have no extractable printed text.</p>
                </div>
                <div class="flex flex-wrap items-center gap-2 mb-2 text-[11px]">
                    <input type="search" data-ajb-q placeholder="Search name, label, page…" aria-label="Search packet fields" class="bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100 w-56">
                    <label class="flex items-center gap-1 text-gray-300"><input type="checkbox" data-ajb-missing class="w-3.5 h-3.5"> Only missing</label>
                    <label class="flex items-center gap-1 text-gray-300">Victim
                        <select data-ajb-victim class="bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100">
                            <option value="">None</option>${victims.map(opt).join('')}
                        </select>
                    </label>
                    <span data-ajb-count class="ml-auto text-gray-400"></span>
                </div>
                <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] gap-4 flex-1 min-h-0">
                    <div class="overflow-y-auto pr-1 min-h-0 max-h-[38vh] lg:max-h-none" data-ajb-body></div>
                    <aside class="flex flex-col gap-2 min-h-0 lg:border-l lg:border-gray-700/50 lg:pl-4" data-ajb-preview aria-label="Booking packet page">
                        <div class="flex flex-wrap items-center gap-2 text-[11px] text-gray-300">
                            <button type="button" data-ajb-pv-nav="-1" aria-label="Previous page" class="px-2 py-0.5 rounded border border-gray-600 hover:bg-gray-700/40 disabled:opacity-40 disabled:cursor-not-allowed">‹ Prev</button>
                            <label class="flex items-center gap-1">Page
                                <select data-ajb-pv-page aria-label="Packet page" class="bg-gray-900/60 border border-gray-700 rounded-md px-2 py-1 text-xs text-gray-100">${pageOpts}</select>
                            </label>
                            <button type="button" data-ajb-pv-nav="1" aria-label="Next page" class="px-2 py-0.5 rounded border border-gray-600 hover:bg-gray-700/40 disabled:opacity-40 disabled:cursor-not-allowed">Next ›</button>
                            <span data-ajb-pv-status class="ml-auto text-gray-500"></span>
                        </div>
                        <div class="flex-1 min-h-[14rem] overflow-auto rounded-lg border border-gray-800 bg-gray-950/70 p-2">
                            <div data-ajb-pv-stage class="relative mx-auto max-w-[740px]"></div>
                            <p data-ajb-pv-msg role="status" class="text-xs text-gray-400 p-2"></p>
                        </div>
                        <p class="text-[10px] text-gray-500">Click a box to jump to its field. Highlighted boxes belong to the field in focus.</p>
                    </aside>
                </div>
                <div data-ajb-result></div>
                <div class="flex flex-wrap items-center gap-2 pt-3 mt-3 border-t border-gray-700/50" data-ajb-footer></div>
            </div>`;
        M.el.addEventListener('click', onClick);
        M.el.addEventListener('input', onInput);
        M.el.addEventListener('change', onChange);
        M.el.addEventListener('focusin', onFocusIn);
        M.onKey = onKey;
        root.document.addEventListener('keydown', M.onKey);
        root.document.body.appendChild(M.el);
    }

    function onClick(e) {
        const t = e.target;
        if (!M || !t || !t.closest) return;
        // Preview controls are handled here and never reach run().
        const pv = t.closest('[data-ajb-box], [data-ajb-pv-nav]');
        if (pv) {
            if (pv.hasAttribute('data-ajb-box')) focusField(pv.getAttribute('data-ajb-box'));
            else gotoPage(M.page + Number(pv.getAttribute('data-ajb-pv-nav')));
            return;
        }
        const b = t.closest('[data-ajb-act]');
        if (!b || b.disabled) return;
        const act = b.getAttribute('data-ajb-act');
        if (act === 'close') { if (!M.busy) close(); return; }
        run(act);
    }

    function onInput(e) {
        const t = e.target;
        if (!M || !t) return;
        if (t.matches && t.matches('[data-ajb-q]')) { M.q = t.value; paintBody(); return; }
        const name = t.getAttribute && t.getAttribute('data-aj-field');
        if (name && t.type === 'text') { M.state[name] = t.value; paintCount(); }
    }

    function onChange(e) {
        const t = e.target;
        if (!M || !t || !t.matches) return;
        if (t.matches('[data-ajb-pv-page]')) { gotoPage(t.value); return; }
        if (t.matches('[data-ajb-missing]')) { M.onlyMissing = !!t.checked; paintBody(); paintCount(); return; }
        if (t.matches('[data-ajb-victim]')) { setVictim(t.value); paintBody(); paintCount(); return; }
        const name = t.getAttribute('data-aj-field');
        if (!name) return;
        M.state[name] = t.value;
        if (M.onlyMissing) paintBody();
        paintCount();
    }

    /* Focus in the left column: show that field's page and highlight its boxes. A box click sets pvFocus and keeps the page it was clicked on. */
    function onFocusIn(e) {
        const t = e.target;
        const name = t && t.getAttribute && t.getAttribute('data-aj-field');
        if (!M || !name || !M.byName.has(name)) return;
        M.focusName = name;
        if (M.pvFocus) { paintPreview(); return; }
        gotoPage(Number(M.byName.get(name).page) || 0);
    }

    /* Box click: clear filters that would hide the field, then focus and scroll it into view. */
    function focusField(name) {
        if (!M || !M.byName.has(name)) return;
        if (M.q || M.onlyMissing) {
            M.q = ''; M.onlyMissing = false;
            const q = M.el.querySelector('[data-ajb-q]'); if (q) q.value = '';
            const mi = M.el.querySelector('[data-ajb-missing]'); if (mi) mi.checked = false;
            paintBody(); paintCount();
        }
        const el = [...M.el.querySelectorAll('[data-aj-field]')].find(n => n.getAttribute('data-aj-field') === name);
        if (!el) return;
        M.pvFocus = name;
        try { el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } finally { M.pvFocus = ''; }
    }

    function gotoPage(p) {
        if (!M) return;
        const n = Math.max(0, Math.min(PAGE_COUNT - 1, Math.trunc(Number(p)) || 0));
        M.page = n;
        loadPage(n);
    }

    function fetchPage(p) {
        const fn = api().ajBookingPage;
        if (typeof fn !== 'function') return Promise.resolve({ image: null, error: 'Page preview is not available in this build.' });
        return Promise.resolve()
            .then(() => fn({ page: p }))
            .then(
                (r) => {
                    const image = pageImage(r);
                    return image ? { image, error: '' } : { image: null, error: String((r && r.error) || 'Could not render this page.') };
                },
                (e) => ({ image: null, error: String(e && e.message || e) }));
    }

    /* Lazy, cached in the open popup only. Failed pages are retried on the next visit. */
    async function loadPage(p) {
        if (!M) return;
        const token = M;
        let entry = M.pages.get(p);
        if (!entry || entry.status === 'error') {
            entry = { status: 'loading', image: null, error: '' };
            M.pages.set(p, entry);
            paintPreview();
            const res = await fetchPage(p);
            if (M !== token) return;   // popup closed or replaced: drop the reply
            entry.status = res.image ? 'ready' : 'error';
            entry.image = res.image;
            entry.error = res.error;
        }
        if (M === token && M.page === p) paintPreview();
    }

    /* Choosing a victim fills only victim_ boxes from that victim; "None" clears them. Never automatic. */
    function setVictim(idx) {
        const i = idx === '' || idx == null ? -1 : Number(idx);
        M.victim = Number.isInteger(i) && i >= 0 && M.victims[i] ? i : -1;
        const rec = M.victim >= 0 ? M.victims[M.victim] : null;
        const mapped = rec ? mappedValues({ victim: rec }) : {};
        M.fields.forEach(f => {
            if (!f.name.startsWith('victim_') || f.type !== 'text') return;
            M.state[f.name] = mapped[f.name] ? mapped[f.name].value : '';
        });
    }

    async function run(mode) {
        if (!M || M.busy || M.loading) return;
        if (!['open', 'saveAs', 'case'].includes(mode)) return;
        const token = M;
        const values = fillValues(M.fields, M.state);
        M.busy = true; M.error = ''; M.result = null;
        paintFooter(); paintResult();
        let r = null, err = '';
        try {
            r = await api().ajBookingFill({ values, mode, caseNumber: mode === 'case' ? M.caseNumber : '', nameHint: M.nameHint });
        } catch (e) { err = String(e && e.message || e); }
        if (M !== token) return;
        M.busy = false;
        if (err || !r || r.success === false) {
            M.error = err || (r && r.error) || 'Could not fill the packet';
        } else if (r.canceled) {
            M.result = { canceled: true };
        } else {
            M.result = {
                mode, fileName: r.fileName || '', filePath: r.filePath || '',
                warnings: (Array.isArray(r.warnings) ? r.warnings : []).filter(w => w && w.code !== 'missing'),
            };
        }
        paintFooter(); paintResult();
    }

    /**
     * Open the popup for one suspect. Snapshot M first: a late IPC reply for a
     * closed or replaced popup is dropped.
     *   opts: { listKey: 'suspects', index, ctx }
     */
    async function open(opts) {
        opts = opts || {};
        if (opts.listKey !== 'suspects') return;
        const index = Number(opts.index);
        const ctx = opts.ctx || resolveCtx();
        close();
        const stores = storesOf(ctx);
        const rec = (Array.isArray(stores.suspects) ? stores.suspects : [])[index];
        if (!rec) { toast('Could not find that suspect in the case', 'error'); return; }
        const p = Sources().normPerson(rec);
        M = {
            ctx, index, person: rec, name: p.fullName || 'this suspect',
            nameHint: [p.lastName, p.firstName].filter(Boolean).join(', '),
            caseNumber: str(ctx.caseNumber),
            victims: Array.isArray(stores.victims) ? stores.victims : [], victim: -1,
            fields: [], state: {}, sources: {}, skipped: [],
            q: '', onlyMissing: false, busy: false, loading: true, error: '', result: null,
            page: 0, pages: new Map(), byName: new Map(), focusName: '', pvFocus: '',
            returnFocus: root.document.activeElement,
        };
        const token = M;
        mountShell(M.victims);
        M.el.querySelector('[data-ajb-q]').focus();
        paintAll();

        if (!(await refreshStatus())) {
            if (M !== token) return;
            M.loading = false; M.error = 'The AJPD booking packet is off. Turn it on in Settings.';
            paintAll();
            return;
        }
        let r = null;
        try { r = await api().ajBookingInspect(); } catch (e) { r = { success: false, error: String(e && e.message || e) }; }
        if (M !== token) return;
        M.loading = false;
        if (!r || !r.success) { M.error = (r && r.error) || 'Could not read the booking packet'; paintAll(); return; }
        M.fields = (Array.isArray(r.fields) ? r.fields : []).filter(f => f && EDITABLE.includes(f.type) && !f.readOnly);
        M.byName = new Map(M.fields.map(f => [f.name, f]));
        const d = buildDefaults(M.fields, { ctx, person: rec, officer: readOfficer(), now: new Date() });
        M.state = Object.assign({}, d.values);
        M.sources = d.sources;
        M.skipped = d.skipped;
        paintAll();
        gotoPage(0);   // packet page 1 first
    }

    const ui = {
        refreshStatus, showSettings, open, setContext,
    };
    try {
        root.openAjBooking = (index) => open({ listKey: 'suspects', index, ctx: resolveCtx() });
    } catch (_) { /* ignore */ }

    return Object.assign({}, helpers, ui);
}));
