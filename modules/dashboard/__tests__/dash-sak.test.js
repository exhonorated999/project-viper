/* Sexual assault kit deadlines on the dashboard: agenda merge (dash-data.js),
 * Kit Compliance widget body (dash-widgets.js) and layout definitions
 * (dash-layout.js). Plain node. */
'use strict';
const path = require('path');
const D = require(path.join(__dirname, '..', 'dash-data.js'));
const L = require(path.join(__dirname, '..', 'dash-layout.js'));
const S = require(path.join(__dirname, '..', '..', 'sak', 'sak-core.js'));
require(path.join(__dirname, '..', 'dash-widgets.js'));
const W = (typeof globalThis.ViperDashWidgets !== 'undefined' ? globalThis.ViperDashWidgets : null)
    || require(path.join(__dirname, '..', 'dash-widgets.js')).ViperDashWidgets;

let pass = 0, fail = 0;
function ok(label, cond) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label); }
}
function memStore(init) {
    const m = Object.assign({}, init || {});
    return {
        getItem: k => (k in m ? m[k] : null),
        setItem: (k, v) => { m[k] = String(v); },
        removeItem: k => { delete m[k]; },
        _m: m,
    };
}
const J = (st, k) => JSON.parse(st.getItem(k) || 'null');

// Synthetic values only.
const NOW = new Date(2026, 2, 1, 10, 0, 0); // 1 Mar 2026, local
const TODAY = '2026-03-01';
const CASES = [{ id: 501, caseNumber: 'SYN-100', status: 'active' }];
const TASKS = [
    { id: 1, title: 'Court', kind: 'court', date: '2026-03-02', caseId: 'SYN-100', completed: false },
    { id: 2, title: 'Call records desk', date: '2026-03-03', caseId: 'SYN-100', completed: false, priority: 'high' },
    { id: 3, title: 'Kit: Submit to lab', date: '2026-03-03', caseId: 'SYN-100', completed: false,
        sak: { kitId: 1, rule: 'submit21', due: '2026-03-03' } },
];
const KIT_ROW = {
    kind: 'kit', id: '1:submit21', date: '2026-03-03', days: 2, overdue: false,
    caseNumber: 'SYN-100', caseId: 501, evidenceId: 1, title: 'Submit to lab — CoSAK CS-TEST-01',
};
const byId = (items, id) => items.find(i => String(i.id) === String(id));

// ── agenda merge ──
{
    const items = D.agendaItems({ tasks: TASKS, cases: CASES, days: 7, now: NOW, kits: [KIT_ROW], include: { kits: true, tasks: true, court: true, warrants: false } });
    const kitRows = items.filter(i => i.kind === 'kit');
    ok('agenda: kit row present with kind kit', kitRows.length === 1 && kitRows[0].id === '1:submit21');
    ok('agenda: kit row keeps deadline, case and title', kitRows[0].days === 2 && kitRows[0].caseId === 501 && kitRows[0].caseNumber === 'SYN-100' && /Submit to lab/.test(kitRows[0].title));
    ok('agenda: kit-owned task (sak) skipped when kits on', !byId(items.filter(i => i.kind === 'task'), 3));
    ok('agenda: plain task still shown when kits on', !!byId(items.filter(i => i.kind === 'task'), 2));
    ok('agenda: court row still shown', items.some(i => i.kind === 'court' && i.id === 1));
    ok('agenda: kit row sorted by date with the rest', items.map(i => i.date.getTime()).every((t, i, a) => i === 0 || a[i - 1] <= t));
    ok('agenda: each kit deadline appears once', items.filter(i => /Submit to lab/.test(i.title) || i.kind === 'kit').length === 1);
}
{
    const items = D.agendaItems({ tasks: TASKS, cases: CASES, days: 7, now: NOW, kits: [KIT_ROW], include: { kits: false, tasks: true, court: true, warrants: false } });
    ok('agenda: kits flag off -> no kit rows', !items.some(i => i.kind === 'kit'));
    const t3 = byId(items.filter(i => i.kind === 'task'), 3);
    ok('agenda: kits flag off -> sak task shown as normal task', !!t3 && t3.kind === 'task' && t3.caseId === 501);
    ok('agenda: kits flag off -> all three tasks/courts present', items.length === 3);
}
{
    const items = D.agendaItems({ tasks: [], cases: CASES, days: 7, now: NOW, kits: [Object.assign({}, KIT_ROW, { days: 40, date: '2026-04-10' })], include: { kits: true } });
    ok('agenda: kit beyond the window excluded', items.length === 0);
    const od = D.agendaItems({ tasks: [], cases: CASES, days: 7, now: NOW, kits: [Object.assign({}, KIT_ROW, { days: -3, overdue: true, date: '2026-02-26' })], include: { kits: true } });
    ok('agenda: overdue kit kept and flagged', od.length === 1 && od[0].overdue === true && od[0].days === -3);
}

// ── end to end: SakCore kit -> SakCore.agendaItems -> D.agendaItems ──
{
    const st = memStore({
        viperCases: JSON.stringify(CASES),
        viperCaseEvidence: JSON.stringify({}),
        viperTasks: JSON.stringify([]),
        viperCurrentUser: JSON.stringify({ username: 'det.sample' }),
    });
    S.setStorage(st);
    S.saveKit('SYN-100', null, {
        cosakNumber: 'CS-TEST-01', propertyBarcode: 'PB-0001', status: 'received',
        dates: { collected: '2026-02-08', agencyReceived: '2026-02-10' },
        victim: { name: 'Pat Example', email: 'pat@example.invalid', phone: '555-0100', methods: ['email'] },
    }, { today: TODAY });
    const rows = S.agendaItems({ today: TODAY, days: 7 });
    ok('e2e: SakCore.agendaItems yields the submit deadline', rows.length === 1 && rows[0].kind === 'kit' && rows[0].days === 2);
    const tasks = J(st, 'viperTasks');
    ok('e2e: kit To Do created with sak tag', tasks.filter(t => t.sak).length === 1);

    const on = D.agendaItems({ tasks, cases: J(st, 'viperCases'), days: 7, now: NOW, kits: rows, include: { kits: true, tasks: true, court: true, warrants: true } });
    ok('e2e: merged agenda has one kit row and no kit task', on.filter(i => i.kind === 'kit').length === 1 && on.filter(i => i.kind === 'task').length === 0);
    ok('e2e: kit row links to the case id', on.find(i => i.kind === 'kit').caseId === 501);

    const off = D.agendaItems({ tasks, cases: J(st, 'viperCases'), days: 7, now: NOW, kits: rows, include: { kits: false, tasks: true, court: true, warrants: true } });
    const kitTask = tasks.find(t => t.sak);
    ok('e2e: kits flag off -> kit To Do shown as a normal task', off.filter(i => i.kind === 'kit').length === 0 && off.some(i => i.kind === 'task' && String(i.id) === String(kitTask.id)));
    S.setStorage(memStore());
}

// ── sakComplianceHtml ──
const STATS = { kits: 3, open: 2, overdue: 1, dueWithin: 2, awaitingResults: 1, notifiedThisMonth: 4, destroyed: 0, days: 30 };
const ALERT = {
    caseNumber: 'SYN-100', caseId: 501, evidenceId: 1, kitRef: 'CoSAK CS-TEST-01', lab: 'Sample Lab',
    rule: 'notify90', label: 'Victim status notice', kind: 'status90', due: '2026-03-10',
    daysLeft: 9, state: 'dueSoon', taskDone: false,
    victim: { name: 'Pat Example', email: 'pat@example.invalid', phone: '555-0100', methods: ['email'] },
};

{
    const empty = W.sakComplianceHtml({ stats: { kits: 0 }, alerts: [], days: 30, showContact: true, uid: 'u1' });
    ok('compliance: empty state text when no kits', empty.includes('No sexual assault kits tracked'));
    ok('compliance: empty state has no stat tiles', !empty.includes('vd-sak-tiles'));
    ok('compliance: empty state keeps the gear button', empty.includes('data-uid="u1"'));
    ok('compliance: missing stats treated as empty', W.sakComplianceHtml({ days: 30, alerts: [] }).includes('No sexual assault kits tracked'));
}
{
    const html = W.sakComplianceHtml({ stats: STATS, alerts: [], days: 30, showContact: true, uid: 'u1' });
    const tile = (n, cap) => new RegExp('vd-sak-num">' + n + '</div><div class="vd-sak-cap">' + cap + '<').test(html);
    ok('compliance: open kits tile', tile(2, 'Open kits'));
    ok('compliance: overdue tile', tile(1, 'Overdue'));
    ok('compliance: due-in tile uses window days', tile(2, 'Due in 30d'));
    ok('compliance: awaiting results tile', tile(1, 'Awaiting results'));
    ok('compliance: notified this month tile', tile(4, 'Notified this month'));
    ok('compliance: overdue tile flagged when >0', /vd-sak-tile is-warn"><div class="vd-sak-num">1</.test(html));
    ok('compliance: zero overdue not flagged', /vd-sak-tile"><div class="vd-sak-num">0<\/div><div class="vd-sak-cap">Overdue/.test(
        W.sakComplianceHtml({ stats: Object.assign({}, STATS, { overdue: 0 }), alerts: [], days: 30, uid: 'u1' })));
    ok('compliance: no alerts -> nothing due text', html.includes('Nothing due in the next 30 days.'));
    ok('compliance: footer has the PDF button with days', html.includes('data-vd-act="sakpdf" data-days="30"'));
    ok('compliance: footer has the Find kits button', html.includes('data-vd-act="sakfind"') && html.includes('Find kits'));
}
{
    const fs = require('fs');
    const app = fs.readFileSync(require('path').join(__dirname, '..', 'dash-app.js'), 'utf8');
    ok('app: sakfind opens the kit finder with an openCase hook', /case 'sakfind'[\s\S]{0,300}SakUI\.openKitFinder\(\{\s*openCase/.test(app));
}
{
    const html = W.sakComplianceHtml({ stats: STATS, alerts: [ALERT], days: 30, showContact: true, uid: 'u1' });
    ok('compliance: alert row links to the case', html.includes('data-vd-act="sakopen" data-case="501"'));
    ok('compliance: alert row shows due text', html.includes('due in 9 days'));
    ok('compliance: contact shown when showContact on', html.includes('Pat Example') && html.includes('pat@example.invalid'));
    const hidden = W.sakComplianceHtml({ stats: STATS, alerts: [ALERT], days: 30, showContact: false, uid: 'u1' });
    ok('compliance: showContact off hides victim name', !hidden.includes('Pat Example'));
    ok('compliance: showContact off hides victim email', !hidden.includes('pat@example.invalid'));
    ok('compliance: showContact off hides the contact line', !hidden.includes('vd-sak-contact') && !hidden.includes('Victim name not recorded'));
    ok('compliance: showContact off still shows the case row', hidden.includes('Case SYN-100'));
}
{
    const od = Object.assign({}, ALERT, { state: 'overdue', daysLeft: -3, taskDone: true });
    const html = W.sakComplianceHtml({ stats: STATS, alerts: [od], days: 30, showContact: true, uid: 'u1' });
    ok('compliance: overdue row flagged', html.includes('vd-sak-row is-overdue'));
    ok('compliance: overdue text', html.includes('3 days overdue'));
    ok('compliance: ticked-not-logged flag', html.includes('To Do ticked — not logged'));
    const today = W.sakComplianceHtml({ stats: STATS, alerts: [Object.assign({}, ALERT, { daysLeft: 0 })], days: 30, uid: 'u1' });
    ok('compliance: due today text', today.includes('due today'));
    const one = W.sakComplianceHtml({ stats: STATS, alerts: [Object.assign({}, ALERT, { daysLeft: 1 })], days: 30, uid: 'u1' });
    ok('compliance: singular day text', one.includes('due in 1 day') && !one.includes('due in 1 days'));
}
{
    const evil = Object.assign({}, ALERT, {
        caseNumber: '<img src=x onerror=alert(1)>', caseId: '"><script>x</script>',
        victim: { name: '<b>Pat</b>', email: '"x"@example.invalid' }, label: '<i>label</i>',
    });
    const html = W.sakComplianceHtml({ stats: STATS, alerts: [evil], days: 30, showContact: true, uid: 'u1' });
    ok('compliance: case number escaped', !html.includes('<img src=x') && html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    ok('compliance: victim name escaped', !html.includes('<b>Pat</b>') && html.includes('&lt;b&gt;Pat&lt;/b&gt;'));
    ok('compliance: label escaped', !html.includes('<i>label</i>'));
    ok('compliance: case id attribute escaped', !html.includes('"><script>') && html.includes('&quot;&gt;&lt;script&gt;'));
    ok('compliance: email quotes escaped', !html.includes('"x"@example.invalid') && html.includes('&quot;x&quot;@example.invalid'));
}
{
    const many = [];
    for (let i = 0; i < 15; i++) many.push(Object.assign({}, ALERT, { caseNumber: 'SYN-' + (100 + i), caseId: 600 + i }));
    const html = W.sakComplianceHtml({ stats: STATS, alerts: many, days: 30, showContact: false, uid: 'u1' });
    ok('compliance: rows capped at 12 with overflow line', (html.match(/vd-sak-row/g) || []).length === 12 && html.includes('+3 more'));
}
{
    const noCase = Object.assign({}, ALERT, { caseId: null });
    const html = W.sakComplianceHtml({ stats: STATS, alerts: [noCase], days: 30, uid: 'u1' });
    ok('compliance: alert without case id is not a link', !html.includes('sakopen'));
}

// ── layout definitions ──
{
    const t = L.TYPES.sakCompliance;
    ok('layout: sakCompliance registered', !!t && L.TYPE_ORDER.includes('sakCompliance'));
    ok('layout: sakCompliance in Deadlines group', t && t.group === 'Deadlines');
    ok('layout: sakCompliance is a multi widget (not panel)', t && !!t.multi && !t.panel);
    const d = L.defaultCfg('sakCompliance');
    ok('layout: sakCompliance days default 30', d.days === 30);
    ok('layout: sakCompliance showContact default on', d.showContact === true);
    ok('layout: sakCompliance days choices 14/30/60', JSON.stringify(t.cfg.days.v) === '[14,30,60]');
    ok('layout: sakCompliance default cfg survives sanitize', JSON.stringify(L.sanitizeCfg('sakCompliance', d)) === JSON.stringify(d));
    ok('layout: agenda kits flag default on', L.TYPES.agenda.cfg.kits.t === 'bool' && L.TYPES.agenda.cfg.kits.d === true);
    ok('layout: agenda defaultCfg includes kits true', L.defaultCfg('agenda').kits === true);
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
