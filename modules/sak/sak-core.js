/**
 * Sexual assault kit (SANE / CoSAK) tracking — rules, store and task sync.
 *
 * A kit is an evidence item in viperCaseEvidence[caseNumber] with
 * `type: 'sak'` and a `kit` object (see normalizeKit). This module owns:
 *
 *   - the statutory deadline rules (computeDeadlines), which are pure and
 *     take an explicit `today` so they can be tested;
 *   - the alert list the dashboard, the Kit Compliance widget, the Agenda
 *     and Supervisor Link all read (listAlerts);
 *   - the store: saving a kit, logging a victim notification, keeping the
 *     kit's To Do items in `viperTasks` in step with its deadlines;
 *   - open / dispositioned: a dispositioned (or destroyed) kit owes nothing,
 *     so its deadlines close and its reminders stop (findKits lists them).
 *
 * Default numbers follow Colorado (submit within 21 days of receipt, victim
 * update at least every 90 days while results are pending, notice 60 days
 * before destruction, lab analysis within 180 days). Every number can be
 * changed in Settings (viperSakRules) for agencies under other rules.
 *
 * Nothing here sends anything to a victim. Notifications are made by the
 * user (Outlook in the Resource Hub, phone, letter) and logged here.
 *
 * UMD: window.SakCore in the app, module.exports under node tests.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.SakCore = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
    'use strict';

    // ── vocabularies ───────────────────────────────────────────────

    const STATUSES = [
        { v: 'unsubmitted', l: 'Unsubmitted' },
        { v: 'received', l: 'Received by Law Enforcement' },
        { v: 'submitted', l: 'Submitted to Laboratory' },
        { v: 'atLab', l: 'At Laboratory' },
        { v: 'inAnalysis', l: 'In Analysis' },
        { v: 'complete', l: 'Analysis Complete' },
        { v: 'returned', l: 'Returned from Laboratory' },
        { v: 'scheduledDestruction', l: 'Scheduled for Destruction' },
        { v: 'destroyed', l: 'Destroyed' },
    ];
    /** Picking one of these statuses offers to fill the matching date. */
    const STATUS_DATE = {
        received: 'agencyReceived',
        submitted: 'labSubmitted',
        atLab: 'labReceived',
        complete: 'resultsReceived',
        returned: 'labReturned',
        destroyed: 'destroyed',
    };
    /**
     * Open vs dispositioned. A dispositioned kit has no open deadlines and no
     * notification reminders; setting it back to Open resumes them.
     */
    const DISPOSITIONS = [
        { v: 'open', l: 'Open' },
        { v: 'dispositioned', l: 'Dispositioned' },
    ];
    /** Kit finder filters. 'closed' = dispositioned or destroyed. */
    const KIT_FILTERS = [
        { v: 'open', l: 'Open kits' },
        { v: 'closed', l: 'Dispositioned or destroyed' },
        { v: 'all', l: 'All kits' },
    ];
    const KIT_STATE_LABEL = { open: 'Open', dispositioned: 'Dispositioned', destroyed: 'Destroyed' };
    const LOCATIONS = [
        { v: 'property', l: 'Property & Evidence' },
        { v: 'toLab', l: 'In Transit to Lab' },
        { v: 'atLab', l: 'At Lab' },
        { v: 'toProperty', l: 'In Transit to Property & Evidence' },
        { v: 'destroyed', l: 'Destroyed' },
    ];
    const REPORTING = [
        { v: 'le', l: 'Law enforcement report' },
        { v: 'medical', l: 'Medical report (kit not tested)' },
        { v: 'anonymous', l: 'Anonymous report' },
    ];
    const METHODS = [
        { v: 'call', l: 'Phone call' },
        { v: 'text', l: 'Text message' },
        { v: 'email', l: 'Email' },
        { v: 'inPerson', l: 'In person' },
        { v: 'letter', l: 'Letter' },
    ];
    const OUTCOMES = [
        { v: 'reached', l: 'Reached victim' },
        { v: 'leftMessage', l: 'Left message' },
        { v: 'noAnswer', l: 'No answer' },
        { v: 'sent', l: 'Sent' },
        { v: 'notRecorded', l: 'Not recorded' },
    ];
    const KINDS = [
        { v: 'status90', l: 'Status update (90-day)' },
        { v: 'results', l: 'Results notice' },
        { v: 'destruction60', l: 'Destruction notice (60-day)' },
        { v: 'other', l: 'Other contact' },
    ];
    const DATE_FIELDS = [
        { v: 'collected', l: 'Kit collected' },
        { v: 'agencyReceived', l: 'Received by agency' },
        { v: 'evidenceSubmitted', l: 'Submitted to Property & Evidence' },
        { v: 'labSubmitted', l: 'Submitted to laboratory' },
        { v: 'labReceived', l: 'Received by laboratory' },
        { v: 'resultsReceived', l: 'Results received' },
        { v: 'labReturned', l: 'Returned from laboratory' },
        { v: 'destructionEligible', l: 'Eligible for destruction' },
        { v: 'destroyed', l: 'Destroyed' },
    ];
    const DEFAULT_LABS = [
        'CBI Forensic Laboratory - Denver',
        'CBI Forensic Laboratory - Grand Junction',
        'CBI Forensic Laboratory - Pueblo',
    ];
    const DEFAULT_RULES = Object.freeze({
        submitDays: 21,
        notifyDays: 90,
        resultsDays: 14,
        destructionNoticeDays: 60,
        labDays: 180,
        leadDays: 14,
        destructionAlways: false,
    });
    const RULE_LABELS = {
        submit21: 'Submit kit to laboratory',
        notify90: 'Victim status update',
        resultsNotify: 'Notify victim of results',
        lab180: 'Laboratory analysis due',
        destruction60: 'Destruction notice to victim',
    };
    /** Which notification kind satisfies which rule. */
    const KIND_RULE = { status90: 'notify90', results: 'resultsNotify', destruction60: 'destruction60' };

    const RULES_KEY = 'viperSakRules';
    const LABS_KEY = 'viperSakLabs';
    const EVIDENCE_KEY = 'viperCaseEvidence';
    const TASKS_KEY = 'viperTasks';
    const CASES_KEY = 'viperCases';
    const EVENT = 'viper-sak-changed';

    function label(list, v) {
        const hit = list.find(x => x.v === v);
        return hit ? hit.l : (v ? String(v) : '');
    }

    // ── dates (all date-only values are 'YYYY-MM-DD', local) ─────────

    const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

    function pad(n) { return (n < 10 ? '0' : '') + n; }

    /** Local calendar date of a Date, ISO string or 'YYYY-MM-DD'. '' if none. */
    function ymd(v) {
        if (v == null || v === '') return '';
        if (typeof v === 'string') {
            const s = v.trim();
            if (YMD.test(s)) return s;
            if (YMD.test(s.slice(0, 10)) && s.length === 10) return s.slice(0, 10);
        }
        const d = v instanceof Date ? v : new Date(v);
        if (isNaN(d.getTime())) return '';
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    }

    function dayNum(s) {
        const m = YMD.exec(s || '');
        if (!m) return NaN;
        return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000);
    }

    function addDays(s, n) {
        const d = dayNum(s);
        if (isNaN(d)) return '';
        const t = new Date((d + n) * 86400000);
        return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate());
    }

    function diffDays(a, b) { return dayNum(a) - dayNum(b); }

    // ── storage (injectable for tests) ──────────────────────────────

    let storage = (typeof localStorage !== 'undefined') ? localStorage : null;
    let persistHook = null;

    function setStorage(s) { storage = s; }
    /**
     * The case-detail page owns its in-memory evidence list and provenance
     * stamping. When it registers a hook, kit writes for its case go through
     * the page (hook returns true) instead of straight to storage.
     */
    function setPersistHook(fn) { persistHook = typeof fn === 'function' ? fn : null; }

    function readJSON(key, fallback) {
        try {
            const raw = storage && storage.getItem(key);
            if (!raw) return fallback;
            const v = JSON.parse(raw);
            return v == null ? fallback : v;
        } catch (_) { return fallback; }
    }
    function writeJSON(key, v) { if (storage) storage.setItem(key, JSON.stringify(v)); }

    function emit(detail) {
        try {
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
                window.dispatchEvent(new CustomEvent(EVENT, { detail: detail || {} }));
            }
        } catch (_) { /* no window under node */ }
    }

    function getRules() {
        const saved = readJSON(RULES_KEY, {}) || {};
        const out = Object.assign({}, DEFAULT_RULES);
        Object.keys(DEFAULT_RULES).forEach(k => {
            if (!(k in saved)) return;
            if (typeof DEFAULT_RULES[k] === 'boolean') out[k] = saved[k] === true;
            else {
                const n = parseInt(saved[k], 10);
                if (Number.isFinite(n) && n >= 0 && n <= 3650) out[k] = n;
            }
        });
        return out;
    }
    function saveRules(r) {
        const clean = {};
        Object.keys(DEFAULT_RULES).forEach(k => {
            if (!r || !(k in r)) return;
            if (typeof DEFAULT_RULES[k] === 'boolean') clean[k] = r[k] === true;
            else {
                const n = parseInt(r[k], 10);
                if (Number.isFinite(n) && n >= 0 && n <= 3650) clean[k] = n;
            }
        });
        writeJSON(RULES_KEY, clean);
        emit({ rules: true });
        return getRules();
    }
    function getLabs() {
        const saved = readJSON(LABS_KEY, null);
        if (!Array.isArray(saved)) return DEFAULT_LABS.slice();
        return saved.map(s => String(s || '').trim()).filter(Boolean);
    }
    function saveLabs(list) {
        const seen = new Set();
        const clean = (Array.isArray(list) ? list : [])
            .map(s => String(s || '').trim().slice(0, 120))
            .filter(s => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
        writeJSON(LABS_KEY, clean);
        emit({ labs: true });
        return clean;
    }

    function currentUser() {
        const cu = readJSON('viperCurrentUser', null) || {};
        const ui = readJSON('viperUserInfo', {}) || {};
        let name = '';
        try { name = (storage && storage.getItem('viper_customer_name')) || ''; } catch (_) {}
        return String(cu.username || cu.name || ui.officerName || name || '').trim();
    }

    // ── kit shape ───────────────────────────────────────────────────

    function str(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 200); }

    function normalizeKit(k) {
        k = k && typeof k === 'object' ? k : {};
        const d = k.dates && typeof k.dates === 'object' ? k.dates : {};
        const v = k.victim && typeof k.victim === 'object' ? k.victim : {};
        const dates = {};
        DATE_FIELDS.forEach(f => { dates[f.v] = ymd(d[f.v]); });
        const dp = k.disposition && typeof k.disposition === 'object' ? k.disposition : {};
        const dispositioned = dp.state === 'dispositioned';
        return {
            propertyBarcode: str(k.propertyBarcode, 80),
            cosakNumber: str(k.cosakNumber, 80),
            labCaseNumber: str(k.labCaseNumber, 80),
            lab: str(k.lab, 120),
            facility: str(k.facility, 160),
            reportingOption: REPORTING.some(r => r.v === k.reportingOption) ? k.reportingOption : 'le',
            consentToTest: k.consentToTest !== false,
            status: STATUSES.some(s => s.v === k.status) ? k.status : 'unsubmitted',
            location: LOCATIONS.some(s => s.v === k.location) ? k.location : 'property',
            dates,
            victim: {
                name: str(v.name, 120),
                phone: str(v.phone, 40),
                email: str(v.email, 160),
                methods: (Array.isArray(v.methods) ? v.methods : []).filter(m => METHODS.some(x => x.v === m)),
                notifyDestruction: v.notifyDestruction === true,
                objectionFiled: v.objectionFiled === true,
            },
            // Date and reason only mean something while dispositioned.
            disposition: {
                state: dispositioned ? 'dispositioned' : 'open',
                date: dispositioned ? ymd(dp.date) : '',
                reason: dispositioned ? str(dp.reason, 300) : '',
            },
            notes: str(k.notes, 4000),
            history: Array.isArray(k.history) ? k.history.filter(h => h && typeof h === 'object') : [],
            notifications: Array.isArray(k.notifications) ? k.notifications.filter(n => n && typeof n === 'object') : [],
        };
    }

    function kitRef(kit) {
        kit = kit || {};
        if (kit.cosakNumber) return 'CoSAK ' + kit.cosakNumber;
        if (kit.propertyBarcode) return 'Kit ' + kit.propertyBarcode;
        if (kit.labCaseNumber) return 'Lab ' + kit.labCaseNumber;
        return 'Sexual assault kit';
    }

    function isSak(item) { return !!(item && item.type === 'sak'); }

    /** 'dispositioned' | 'destroyed' | 'open' for an already-normalized kit. */
    function kitState(kit) {
        if (kit.disposition && kit.disposition.state === 'dispositioned') return 'dispositioned';
        if (kit.status === 'destroyed' || (kit.dates && kit.dates.destroyed)) return 'destroyed';
        return 'open';
    }

    // ── rules ───────────────────────────────────────────────────────

    function latestNotification(kit, kinds) {
        let best = null;
        (kit.notifications || []).forEach(n => {
            if (!n || (kinds && kinds.indexOf(n.kind) === -1)) return;
            const d = ymd(n.at);
            if (!d) return;
            if (!best || d > best.date) best = { date: d, n };
        });
        return best;
    }

    function stateFor(due, today, lead) {
        const left = diffDays(due, today);
        if (left < 0) return { state: 'overdue', daysLeft: left };
        if (left <= lead) return { state: 'dueSoon', daysLeft: left };
        return { state: 'ok', daysLeft: left };
    }

    /**
     * Deadlines for one kit as of `today` ('YYYY-MM-DD' or Date).
     * Each: { rule, label, due, state: ok|dueSoon|overdue|met|closed,
     *         daysLeft, metOn, late, info }
     * `info` rules (the lab's 180 days) never become tasks or alerts.
     */
    function computeDeadlines(kitIn, rulesIn, todayIn) {
        const kit = normalizeKit(kitIn);
        const rules = Object.assign({}, DEFAULT_RULES, rulesIn || {});
        const today = ymd(todayIn || new Date());
        const d = kit.dates;
        const lead = rules.leadDays;
        const tested = kit.reportingOption === 'le' && kit.consentToTest;
        const destroyed = kit.status === 'destroyed' || !!d.destroyed;
        // Dispositioned or destroyed: nothing is owed any more.
        const closed = destroyed || kit.disposition.state === 'dispositioned';
        const out = [];

        const add = (rule, due, metOn, extra) => {
            if (!due) return;
            const row = Object.assign({ rule, label: RULE_LABELS[rule], due, metOn: metOn || '', late: false, info: false }, extra || {});
            if (metOn) {
                row.state = 'met';
                row.daysLeft = diffDays(due, today);
                row.late = metOn > due;
            } else if (closed) {
                row.state = 'closed';
                row.daysLeft = diffDays(due, today);
            } else {
                Object.assign(row, stateFor(due, today, lead));
            }
            out.push(row);
        };

        // 1. Submit to the lab within N days of the agency receiving it.
        if (tested && d.agencyReceived) {
            add('submit21', addDays(d.agencyReceived, rules.submitDays), d.labSubmitted);
        }

        // 2. Rolling victim update while results are pending.
        if (tested && d.labSubmitted && !d.resultsReceived) {
            const last = latestNotification(kit, ['status90']);
            const base = last && last.date > (d.agencyReceived || '') ? last.date : (d.agencyReceived || d.labSubmitted);
            add('notify90', addDays(base, rules.notifyDays), '', { lastNotified: last ? last.date : '' });
        }

        // 3. Results notice once results are in.
        if (d.resultsReceived) {
            const told = (kit.notifications || []).filter(n => n && n.kind === 'results' && ymd(n.at) >= d.resultsReceived)
                .map(n => ymd(n.at)).sort()[0] || '';
            add('resultsNotify', addDays(d.resultsReceived, rules.resultsDays), told);
        }

        // 4. The lab's own deadline — shown, never alerted.
        if (d.labReceived) {
            add('lab180', addDays(d.labReceived, rules.labDays), d.resultsReceived, { info: true });
        }

        // 5. Notice before destruction.
        if (d.destructionEligible && (kit.victim.notifyDestruction || rules.destructionAlways) && !kit.victim.objectionFiled) {
            const told = latestNotification(kit, ['destruction60']);
            add('destruction60', addDays(d.destructionEligible, -rules.destructionNoticeDays), told ? told.date : '');
        }

        return out;
    }

    function isOpen(dl) { return dl && !dl.info && (dl.state === 'ok' || dl.state === 'dueSoon' || dl.state === 'overdue'); }

    /** Earliest open (non-info) deadline, or null. */
    function nextDeadline(deadlines) {
        return (deadlines || []).filter(isOpen).sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0))[0] || null;
    }

    function kitSummary(kitIn, rules, today) {
        const kit = normalizeKit(kitIn);
        const dls = computeDeadlines(kit, rules, today);
        const last = latestNotification(kit, null);
        const state = kitState(kit);
        return {
            ref: kitRef(kit),
            state,
            stateLabel: KIT_STATE_LABEL[state],
            dispositionDate: kit.disposition.date,
            deadlines: dls,
            next: nextDeadline(dls),
            overdue: dls.filter(x => isOpen(x) && x.state === 'overdue').length,
            dueSoon: dls.filter(x => isOpen(x) && x.state === 'dueSoon').length,
            awaitingResults: !!(kit.dates.labSubmitted && !kit.dates.resultsReceived && state === 'open'),
            destroyed: kit.status === 'destroyed' || !!kit.dates.destroyed,
            lastNotified: last ? { date: last.date, method: last.n.method || '', kind: last.n.kind || '' } : null,
            notificationCount: (kit.notifications || []).length,
        };
    }

    // ── reading kits ────────────────────────────────────────────────

    function caseIndex(cases) {
        const byNum = {};
        (Array.isArray(cases) ? cases : []).forEach(c => { if (c && c.caseNumber != null) byNum[String(c.caseNumber)] = c; });
        return byNum;
    }

    /** Every kit: [{ caseNumber, caseId, caseRecord, item, kit }] */
    function allKits(opts) {
        opts = opts || {};
        const evidence = opts.evidence || readJSON(EVIDENCE_KEY, {}) || {};
        const byNum = caseIndex(opts.cases || readJSON(CASES_KEY, []));
        const out = [];
        Object.keys(evidence).forEach(cn => {
            const list = evidence[cn];
            if (!Array.isArray(list)) return;
            list.forEach(item => {
                if (!isSak(item)) return;
                const c = byNum[cn] || null;
                out.push({ caseNumber: cn, caseId: c ? c.id : null, caseRecord: c, item, kit: normalizeKit(item.kit) });
            });
        });
        return out;
    }

    function findTask(tasks, kitId, rule, due) {
        return (tasks || []).find(t => t && t.sak && String(t.sak.kitId) === String(kitId) && t.sak.rule === rule && (!due || t.sak.due === due)) || null;
    }

    /**
     * Overdue and due-soon obligations across every kit, overdue first.
     * Closed cases are included: the obligation outlives the case.
     */
    function listAlerts(opts) {
        opts = opts || {};
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        const tasks = opts.tasks || readJSON(TASKS_KEY, []);
        const out = [];
        allKits(opts).forEach(k => {
            computeDeadlines(k.kit, rules, today).forEach(dl => {
                if (!isOpen(dl) || dl.state === 'ok') return;
                const t = findTask(tasks, k.item.id, dl.rule, dl.due);
                out.push({
                    key: String(k.item.id) + ':' + dl.rule + ':' + dl.due,
                    caseNumber: k.caseNumber,
                    caseId: k.caseId,
                    evidenceId: k.item.id,
                    kitRef: kitRef(k.kit),
                    cosakNumber: k.kit.cosakNumber,
                    propertyBarcode: k.kit.propertyBarcode,
                    labCaseNumber: k.kit.labCaseNumber,
                    lab: k.kit.lab,
                    status: k.kit.status,
                    statusLabel: label(STATUSES, k.kit.status),
                    location: k.kit.location,
                    locationLabel: label(LOCATIONS, k.kit.location),
                    rule: dl.rule,
                    label: dl.label,
                    kind: ruleKind(dl.rule),
                    due: dl.due,
                    daysLeft: dl.daysLeft,
                    state: dl.state,
                    taskDone: !!(t && t.completed),
                    victim: {
                        name: k.kit.victim.name,
                        email: k.kit.victim.email,
                        phone: k.kit.victim.phone,
                        methods: k.kit.victim.methods.slice(),
                    },
                });
            });
        });
        out.sort((a, b) => (a.state === b.state ? 0 : a.state === 'overdue' ? -1 : 1) || (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
        return out;
    }

    /** Notification kind that satisfies a rule ('' for submit21 / lab180). */
    function ruleKind(rule) {
        const k = Object.keys(KIND_RULE).find(x => KIND_RULE[x] === rule);
        return k || '';
    }

    /** Agenda rows for the next `days` days (and anything overdue). */
    function agendaItems(opts) {
        opts = opts || {};
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        const days = opts.days || 7;
        const out = [];
        allKits(opts).forEach(k => {
            computeDeadlines(k.kit, rules, today).forEach(dl => {
                if (!isOpen(dl)) return;
                if (dl.daysLeft > days) return;
                out.push({
                    kind: 'kit', id: String(k.item.id) + ':' + dl.rule,
                    date: dl.due, days: dl.daysLeft, overdue: dl.daysLeft < 0,
                    caseNumber: k.caseNumber, caseId: k.caseId,
                    evidenceId: k.item.id,
                    title: dl.label + ' — ' + kitRef(k.kit),
                });
            });
        });
        return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    }

    // ── compliance figures (widget / reports) ───────────────────────

    function complianceStats(opts) {
        opts = opts || {};
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        const win = opts.days || rules.leadDays;
        const monthStart = today.slice(0, 8) + '01';
        const s = { kits: 0, open: 0, dispositioned: 0, withDeadline: 0, overdue: 0, dueWithin: 0, awaitingResults: 0, notifiedThisMonth: 0, destroyed: 0, days: win };
        allKits(opts).forEach(k => {
            s.kits++;
            const sum = kitSummary(k.kit, rules, today);
            if (sum.destroyed) s.destroyed++;
            // open = not dispositioned and not destroyed (the kits still owed reminders)
            if (sum.state === 'open') s.open++;
            if (sum.state === 'dispositioned') s.dispositioned++;
            if (sum.deadlines.some(isOpen)) s.withDeadline++;
            s.overdue += sum.overdue;
            s.dueWithin += sum.deadlines.filter(x => isOpen(x) && x.daysLeft >= 0 && x.daysLeft <= win).length;
            if (sum.awaitingResults) s.awaitingResults++;
            s.notifiedThisMonth += k.kit.notifications.filter(n => { const d = ymd(n.at); return d >= monthStart && d <= today; }).length;
        });
        return s;
    }

    // ── kit finder ──────────────────────────────────────────────────

    /**
     * Search kits across every case. opts.filter: 'open' (default) |
     * 'closed' (dispositioned or destroyed) | 'all'. opts.q matches case
     * number, kit identifiers, laboratory and status. Victim details are
     * neither searched nor returned. Open kits first, then by next due date.
     */
    function findKits(opts) {
        opts = opts || {};
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        const filter = KIT_FILTERS.some(f => f.v === opts.filter) ? opts.filter : 'open';
        const terms = String(opts.q || '').toLowerCase().split(/\s+/).filter(Boolean);
        const out = [];
        allKits(opts).forEach(k => {
            const sum = kitSummary(k.kit, rules, today);
            if (filter === 'open' && sum.state !== 'open') return;
            if (filter === 'closed' && sum.state === 'open') return;
            const kit = k.kit;
            const statusLabel = label(STATUSES, kit.status);
            if (terms.length) {
                const hay = [k.caseNumber, sum.ref, kit.cosakNumber, kit.propertyBarcode, kit.labCaseNumber, kit.lab, statusLabel, sum.stateLabel]
                    .join(' ').toLowerCase();
                if (!terms.every(t => hay.indexOf(t) !== -1)) return;
            }
            out.push({
                caseNumber: k.caseNumber,
                caseId: k.caseId,
                evidenceId: k.item.id,
                kitRef: sum.ref,
                cosakNumber: kit.cosakNumber,
                propertyBarcode: kit.propertyBarcode,
                labCaseNumber: kit.labCaseNumber,
                lab: kit.lab,
                status: kit.status,
                statusLabel,
                locationLabel: label(LOCATIONS, kit.location),
                state: sum.state,
                stateLabel: sum.stateLabel,
                dispositionDate: sum.dispositionDate,
                next: sum.next ? { rule: sum.next.rule, label: sum.next.label, due: sum.next.due, state: sum.next.state, daysLeft: sum.next.daysLeft } : null,
                overdue: sum.overdue,
                awaitingResults: sum.awaitingResults,
                lastContact: sum.lastNotified ? sum.lastNotified.date : '',
            });
        });
        const rank = (r) => (r.state === 'open' ? 0 : 1);
        out.sort((a, b) => (rank(a) - rank(b))
            || ((a.next ? a.next.due : '9999') < (b.next ? b.next.due : '9999') ? -1 : (a.next ? a.next.due : '9999') > (b.next ? b.next.due : '9999') ? 1 : 0)
            || (a.caseNumber < b.caseNumber ? -1 : a.caseNumber > b.caseNumber ? 1 : 0));
        return out;
    }

    // ── Supervisor Link (PII-free) ──────────────────────────────────

    /**
     * What a supervisor may see about a case's kits: identifiers, status,
     * dates, deadline states and notification counts. NEVER the victim's
     * name, phone, email, the notes, the facility or notification notes.
     */
    function supervisorKits(caseNumber, opts) {
        opts = opts || {};
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        return allKits(opts).filter(k => k.caseNumber === String(caseNumber)).map(k => {
            const sum = kitSummary(k.kit, rules, today);
            const d = k.kit.dates;
            const c = k.caseRecord || {};
            const assigned = ymd(c.dateAssigned);
            return {
                kitRef: kitRef(k.kit),
                dateAdded: ymd(k.item.dateAdded || k.item.createdAt) || undefined,
                caseCreated: ymd(c.createdAt) || assigned || undefined,
                cosakNumber: k.kit.cosakNumber || undefined,
                propertyBarcode: k.kit.propertyBarcode || undefined,
                lab: k.kit.lab || undefined,
                status: label(STATUSES, k.kit.status),
                location: label(LOCATIONS, k.kit.location),
                reporting: label(REPORTING, k.kit.reportingOption),
                dates: {
                    collected: d.collected || undefined,
                    agencyReceived: d.agencyReceived || undefined,
                    evidenceSubmitted: d.evidenceSubmitted || undefined,
                    labSubmitted: d.labSubmitted || undefined,
                    labReceived: d.labReceived || undefined,
                    resultsReceived: d.resultsReceived || undefined,
                    labReturned: d.labReturned || undefined,
                    destructionEligible: d.destructionEligible || undefined,
                    destroyed: d.destroyed || undefined,
                },
                // State and date only - never the free-text reason.
                disposition: { state: sum.stateLabel, date: sum.dispositionDate || undefined },
                deadlines: sum.deadlines.map(x => ({ rule: x.rule, label: x.label, due: x.due, state: x.state, late: x.late || undefined, info: x.info || undefined })),
                next: sum.next ? { rule: sum.next.rule, label: sum.next.label, due: sum.next.due, state: sum.next.state } : undefined,
                overdue: sum.overdue,
                lastNotified: sum.lastNotified ? { date: sum.lastNotified.date, method: label(METHODS, sum.lastNotified.method) } : undefined,
                notificationCount: sum.notificationCount,
                // Labels only — never the note or who was reached.
                notifications: k.kit.notifications.map(n => ({
                    date: ymd(n.at) || undefined,
                    kind: label(KINDS, n.kind),
                    method: label(METHODS, n.method) || undefined,
                    outcome: label(OUTCOMES, n.outcome) || undefined,
                })).sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))),
            };
        });
    }

    /**
     * Curated activity labels for the supervisor's case activity feed.
     * [{ date (ISO), action, significance }] — no free text.
     */
    function activityEvents(item) {
        if (!isSak(item)) return [];
        const kit = normalizeKit(item.kit);
        const out = [];
        const iso = (s) => { const d = ymd(s); return d ? d + 'T12:00:00.000Z' : ''; };
        const push = (date, action, sig) => { if (date) out.push({ date, action, significance: sig || 'supporting' }); };
        push(iso(kit.dates.agencyReceived), 'Kit received', 'major');
        push(iso(kit.dates.labSubmitted), 'Kit submitted to lab', 'major');
        push(iso(kit.dates.labReceived), 'Kit received by lab');
        push(iso(kit.dates.resultsReceived), 'Kit results received', 'major');
        push(iso(kit.dates.labReturned), 'Kit returned from lab');
        push(iso(kit.dates.destroyed), 'Kit destroyed', 'major');
        if (kit.disposition.state === 'dispositioned') push(iso(kit.disposition.date), 'Kit dispositioned', 'major');
        kit.notifications.forEach(n => {
            const at = n.at ? new Date(n.at) : null;
            const date = at && !isNaN(at.getTime()) ? at.toISOString() : '';
            const what = n.kind === 'status90' ? 'Victim notified (90-day)'
                : n.kind === 'results' ? 'Victim notified (results)'
                    : n.kind === 'destruction60' ? 'Destruction notice sent' : 'Victim contacted';
            push(date, what);
        });
        return out;
    }

    // ── writes ──────────────────────────────────────────────────────

    function newId() { return Date.now() * 1000 + Math.floor(Math.random() * 1000); }

    function writeCaseEvidence(caseNumber, list) {
        if (persistHook && persistHook(String(caseNumber), list) === true) return;
        const all = readJSON(EVIDENCE_KEY, {}) || {};
        all[caseNumber] = list;
        writeJSON(EVIDENCE_KEY, all);
    }

    function readCaseEvidence(caseNumber) {
        const all = readJSON(EVIDENCE_KEY, {}) || {};
        return Array.isArray(all[caseNumber]) ? all[caseNumber].slice() : [];
    }

    function getKit(caseNumber, evidenceId) {
        const it = readCaseEvidence(caseNumber).find(e => e && String(e.id) === String(evidenceId) && isSak(e));
        return it ? { item: it, kit: normalizeKit(it.kit) } : null;
    }

    function describe(kit) {
        const bits = [kitRef(kit)];
        if (kit.facility) bits.push('collected at ' + kit.facility);
        if (kit.dates.collected) bits.push('on ' + kit.dates.collected);
        return 'Sexual assault evidence kit — ' + bits.join(', ');
    }

    /**
     * Create or update a kit. `fields` is a (partial) kit; for an update the
     * existing kit is merged with it. Status / location / date changes are
     * appended to history. Returns the saved evidence item.
     */
    function saveKit(caseNumber, evidenceId, fields, opts) {
        opts = opts || {};
        caseNumber = String(caseNumber);
        const by = opts.by != null ? opts.by : currentUser();
        const now = (opts.now ? new Date(opts.now) : new Date()).toISOString();
        const list = readCaseEvidence(caseNumber);
        const idx = evidenceId == null ? -1 : list.findIndex(e => e && String(e.id) === String(evidenceId));
        const prevItem = idx >= 0 ? list[idx] : null;
        const prev = prevItem ? normalizeKit(prevItem.kit) : null;

        const merged = prev ? JSON.parse(JSON.stringify(prev)) : normalizeKit({});
        fields = fields || {};
        Object.keys(fields).forEach(k => {
            if (k === 'dates' || k === 'victim' || k === 'disposition') merged[k] = Object.assign({}, merged[k], fields[k] || {});
            else if (k !== 'history' && k !== 'notifications') merged[k] = fields[k];
        });
        const kit = normalizeKit(merged);
        kit.history = prev ? prev.history.slice() : [];
        kit.notifications = prev ? prev.notifications.slice() : [];

        const track = (field, from, to, lbl) => {
            if (from === to) return;
            kit.history.push({ at: now, by, field, from: from || '', to: to || '', label: lbl || field });
        };
        if (prev) {
            track('status', label(STATUSES, prev.status), label(STATUSES, kit.status), 'Status');
            track('location', label(LOCATIONS, prev.location), label(LOCATIONS, kit.location), 'Location');
            DATE_FIELDS.forEach(f => track('dates.' + f.v, prev.dates[f.v], kit.dates[f.v], f.l));
            track('disposition', label(DISPOSITIONS, prev.disposition.state), label(DISPOSITIONS, kit.disposition.state), 'Disposition');
            track('disposition.date', prev.disposition.date, kit.disposition.date, 'Disposition date');
            track('disposition.reason', prev.disposition.reason, kit.disposition.reason, 'Disposition reason');
        } else {
            kit.history.push({ at: now, by, field: 'created', from: '', to: label(STATUSES, kit.status), label: 'Kit added' });
        }

        const item = prevItem ? Object.assign({}, prevItem) : {
            id: newId(),
            type: 'sak',
            dateAdded: now,
            files: [],
            fileCount: 0,
        };
        item.type = 'sak';
        item.kit = kit;
        item.tag = kit.propertyBarcode || item.tag || '';
        if (!prevItem || !item.description || item.descriptionAuto) {
            item.description = describe(kit);
            item.descriptionAuto = true;
        }
        item.location = label(LOCATIONS, kit.location);
        item.lastModified = now;

        if (idx >= 0) list[idx] = item; else list.push(item);
        writeCaseEvidence(caseNumber, list);
        syncTasks(caseNumber, item, { today: opts.today, by, silent: true });
        emit({ caseNumber, evidenceId: item.id, action: prevItem ? 'updated' : 'created' });
        return item;
    }

    /**
     * Record a victim notification. entry: { at, method, outcome, kind, note }
     * Completes the matching To Do and lets the next cycle start.
     */
    function logNotification(caseNumber, evidenceId, entry, opts) {
        opts = opts || {};
        caseNumber = String(caseNumber);
        const list = readCaseEvidence(caseNumber);
        const idx = list.findIndex(e => e && String(e.id) === String(evidenceId) && isSak(e));
        if (idx < 0) throw new Error('Kit not found');
        const item = Object.assign({}, list[idx]);
        const kit = normalizeKit(item.kit);
        entry = entry || {};
        const at = entry.at ? new Date(entry.at) : new Date();
        const rec = {
            id: newId(),
            at: isNaN(at.getTime()) ? new Date().toISOString() : at.toISOString(),
            method: METHODS.some(m => m.v === entry.method) ? entry.method : '',
            outcome: OUTCOMES.some(m => m.v === entry.outcome) ? entry.outcome : 'notRecorded',
            kind: KINDS.some(m => m.v === entry.kind) ? entry.kind : 'other',
            note: str(entry.note, 2000),
            by: entry.by != null ? str(entry.by, 120) : currentUser(),
            loggedAt: new Date().toISOString(),
            auto: false,
        };
        kit.notifications.push(rec);
        item.kit = kit;
        item.lastModified = rec.loggedAt;
        list[idx] = item;
        writeCaseEvidence(caseNumber, list);

        // The open task this contact answers is done — by whoever logged it.
        const rule = KIND_RULE[rec.kind];
        if (rule) {
            const tasks = readJSON(TASKS_KEY, []);
            let changed = false;
            tasks.forEach(t => {
                if (t && t.sak && String(t.sak.kitId) === String(item.id) && t.sak.rule === rule && !t.completed) {
                    t.completed = true;
                    t.completedAt = rec.loggedAt;
                    t.completedBy = rec.by || '';
                    t.sak.notificationId = rec.id;
                    changed = true;
                }
            });
            if (changed) writeJSON(TASKS_KEY, tasks);
        }
        syncTasks(caseNumber, item, { today: opts.today, silent: true });
        emit({ caseNumber, evidenceId: item.id, action: 'notified', notificationId: rec.id });
        return rec;
    }

    function taskTitle(dl, kit) { return dl.label + ' — ' + kitRef(kit); }

    /** completedBy on tasks VIPER closed because the kit was dispositioned. */
    const DISPO_BY = 'VIPER (kit dispositioned)';

    function taskNotes(dl, kit) {
        const lines = ['Sexual assault kit deadline (added by VIPER). Due ' + dl.due + '.'];
        if (dl.rule === 'notify90' || dl.rule === 'resultsNotify' || dl.rule === 'destruction60') {
            lines.push('Contact the victim, then use Log notification on the kit (Evidence tab or dashboard alert).');
        }
        if (dl.rule === 'submit21') lines.push('Set the lab submission date on the kit when it goes to the lab.');
        return lines.join('\n');
    }

    /**
     * Keep exactly one open task per open (non-info) deadline of this kit.
     * Tasks carry `sak: { kitId, rule, due }`. Date edits move the open task;
     * met or closed rules complete it. A task the user ticked done for the
     * same due date is left alone (the alert keeps asking for the log).
     */
    function syncTasks(caseNumber, item, opts) {
        opts = opts || {};
        if (!isSak(item)) return false;
        const rules = opts.rules || getRules();
        const today = ymd(opts.today || new Date());
        const kit = normalizeKit(item.kit);
        const dls = computeDeadlines(kit, rules, today).filter(x => !x.info);
        const tasks = readJSON(TASKS_KEY, []);
        const kitId = String(item.id);
        const now = new Date().toISOString();
        let changed = false;

        const mine = tasks.filter(t => t && t.sak && String(t.sak.kitId) === kitId);
        const openRules = new Set();

        dls.forEach(dl => {
            const ruleTasks = mine.filter(t => t.sak.rule === dl.rule);
            if (!isOpen(dl)) return;
            openRules.add(dl.rule);
            const exact = ruleTasks.find(t => t.sak.due === dl.due);
            if (exact) {
                // VIPER closed it only because the kit was dispositioned; the
                // kit is open again, so the reminder is owed again.
                if (exact.completed && exact.completedBy === DISPO_BY) {
                    exact.completed = false;
                    exact.completedAt = null;
                    delete exact.completedBy;
                    exact.updatedAt = now;
                    changed = true;
                }
                if (!exact.completed && exact.title !== taskTitle(dl, kit)) { exact.title = taskTitle(dl, kit); changed = true; }
                // other open tasks for this rule are stale duplicates
                ruleTasks.forEach(t => {
                    if (t !== exact && !t.completed) { t.completed = true; t.completedAt = now; t.completedBy = 'VIPER (deadline moved)'; changed = true; }
                });
                return;
            }
            const open = ruleTasks.find(t => !t.completed);
            if (open) {
                open.sak.due = dl.due;
                open.date = dl.due;
                open.title = taskTitle(dl, kit);
                open.notes = open.description = taskNotes(dl, kit);
                open.updatedAt = now;
                changed = true;
                return;
            }
            tasks.push({
                id: newId(),
                caseId: String(caseNumber),
                title: taskTitle(dl, kit),
                description: taskNotes(dl, kit),
                notes: taskNotes(dl, kit),
                date: dl.due,
                time: '',
                priority: 'high',
                completed: false,
                completedAt: null,
                createdAt: now,
                sak: { kitId, rule: dl.rule, due: dl.due },
            });
            changed = true;
        });

        // Rules that are met, closed or no longer apply: finish their open tasks.
        const why = kit.disposition.state === 'dispositioned' ? DISPO_BY : 'VIPER (requirement met)';
        mine.forEach(t => {
            if (t.completed || openRules.has(t.sak.rule)) return;
            t.completed = true;
            t.completedAt = now;
            t.completedBy = why;
            changed = true;
        });

        if (changed) writeJSON(TASKS_KEY, tasks);
        if (changed && !opts.silent) emit({ caseNumber: String(caseNumber), evidenceId: item.id, action: 'tasks' });
        return changed;
    }

    /** Re-sync every kit (dashboard load): rolls cycles forward as dates pass. */
    function syncAll(opts) {
        let changed = false;
        allKits(opts).forEach(k => { if (syncTasks(k.caseNumber, k.item, Object.assign({}, opts, { silent: true }))) changed = true; });
        if (changed) emit({ action: 'tasks' });
        return changed;
    }

    /** Evidence item deleted: drop its open tasks, keep completed ones as history. */
    function removeKitTasks(evidenceId) {
        const tasks = readJSON(TASKS_KEY, []);
        const keep = tasks.filter(t => !(t && t.sak && String(t.sak.kitId) === String(evidenceId) && !t.completed));
        if (keep.length === tasks.length) return false;
        writeJSON(TASKS_KEY, keep);
        emit({ evidenceId, action: 'removed' });
        return true;
    }

    // ── notice template (copied to the clipboard by the UI) ─────────

    function noticeTemplate(kind, kitIn, opts) {
        const kit = normalizeKit(kitIn);
        opts = opts || {};
        const agency = opts.agency || 'our agency';
        const officer = opts.officer || '';
        const caseNumber = opts.caseNumber || '';
        const greet = kit.victim.name ? 'Hello ' + kit.victim.name + ',' : 'Hello,';
        const ref = caseNumber ? ' (case ' + caseNumber + ')' : '';
        let subject, body;
        const statusLine = 'The current status of the evidence kit is: ' + label(STATUSES, kit.status) + '.';
        if (kind === 'results') {
            subject = 'Update on your evidence kit' + ref;
            body = 'The laboratory has completed its analysis of your sexual assault evidence kit. Please contact me so we can talk about the results and next steps.';
        } else if (kind === 'destruction60') {
            subject = 'Notice about your evidence kit' + ref;
            body = 'This is your notice that the sexual assault evidence kit in your case' +
                (kit.dates.destructionEligible ? ' will be eligible for destruction on ' + kit.dates.destructionEligible : ' will soon be eligible for destruction') +
                '. You have the right to object and ask that it be kept longer. Please contact me before that date if you want to object.';
        } else {
            subject = 'Update on your evidence kit' + ref;
            body = 'This is a scheduled update on your sexual assault evidence kit. ' + statusLine +
                ' Laboratory results have not been received yet. I will update you again when there is news, and at least every ' +
                (opts.notifyDays || DEFAULT_RULES.notifyDays) + ' days.';
        }
        const sign = ['', 'If you have questions, please contact me.', '', officer, agency].filter((s, i) => i < 3 || s).join('\n');
        return { subject, body: greet + '\n\n' + body + '\n' + sign };
    }

    return {
        // vocab
        STATUSES, LOCATIONS, REPORTING, METHODS, OUTCOMES, KINDS, DATE_FIELDS, STATUS_DATE,
        DISPOSITIONS, KIT_FILTERS, KIT_STATE_LABEL,
        DEFAULT_LABS, DEFAULT_RULES, RULE_LABELS, KIND_RULE, EVENT, label,
        // dates
        ymd, addDays, diffDays,
        // settings
        setStorage, setPersistHook, getRules, saveRules, getLabs, saveLabs, currentUser,
        // kit
        normalizeKit, kitRef, isSak, kitState, ruleKind,
        // rules
        computeDeadlines, nextDeadline, kitSummary, isOpen,
        // reads
        allKits, getKit, listAlerts, agendaItems, complianceStats, findKits, supervisorKits, activityEvents,
        // writes
        saveKit, logNotification, syncTasks, syncAll, removeKitTasks,
        noticeTemplate,
    };
});
