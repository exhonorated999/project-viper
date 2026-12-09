/* Sexual assault kit tracking: rules, alerts, store and task sync (sak-core.js). Plain node. */
'use strict';
const path = require('path');
const S = require(path.join(__dirname, '..', 'sak-core.js'));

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
const R = S.DEFAULT_RULES;
const TODAY = '2026-03-01';

// ── dates ──
ok('addDays month roll', S.addDays('2026-01-25', 21) === '2026-02-15');
ok('addDays negative', S.addDays('2026-03-01', -60) === '2025-12-31');
ok('diffDays', S.diffDays('2026-03-10', '2026-03-01') === 9);
ok('ymd passthrough', S.ymd('2026-02-03') === '2026-02-03');
ok('ymd junk', S.ymd('nope') === '' && S.ymd(null) === '');

// ── normalize ──
const n0 = S.normalizeKit(null);
ok('normalize defaults', n0.status === 'unsubmitted' && n0.location === 'property' && n0.reportingOption === 'le' && n0.consentToTest === true);
ok('normalize bad enums', S.normalizeKit({ status: 'x', location: 'y', reportingOption: 'z' }).status === 'unsubmitted');
ok('normalize methods filtered', S.normalizeKit({ victim: { methods: ['email', 'pigeon'] } }).victim.methods.join() === 'email');
ok('kitRef cosak first', S.kitRef({ cosakNumber: 'CS-1', propertyBarcode: 'B1' }) === 'CoSAK CS-1');
ok('kitRef barcode', S.kitRef({ propertyBarcode: 'B1' }) === 'Kit B1');

// ── submit21 ──
let d = S.computeDeadlines({ dates: { agencyReceived: '2026-02-10' } }, R, TODAY);
let s21 = d.find(x => x.rule === 'submit21');
ok('submit21 due = received + 21', s21 && s21.due === '2026-03-03');
ok('submit21 due soon (2 days)', s21.state === 'dueSoon' && s21.daysLeft === 2);
d = S.computeDeadlines({ dates: { agencyReceived: '2026-01-01' } }, R, TODAY);
ok('submit21 overdue', d.find(x => x.rule === 'submit21').state === 'overdue');
d = S.computeDeadlines({ dates: { agencyReceived: '2026-01-01', labSubmitted: '2026-01-30' } }, R, TODAY);
s21 = d.find(x => x.rule === 'submit21');
ok('submit21 met late', s21.state === 'met' && s21.late === true && s21.metOn === '2026-01-30');
d = S.computeDeadlines({ dates: { agencyReceived: '2026-01-01', labSubmitted: '2026-01-10' } }, R, TODAY);
ok('submit21 met on time', d.find(x => x.rule === 'submit21').late === false);
ok('no consent: no submit rule', !S.computeDeadlines({ consentToTest: false, dates: { agencyReceived: '2026-02-10' } }, R, TODAY).some(x => x.rule === 'submit21'));
ok('medical report: no submit / 90-day', S.computeDeadlines({ reportingOption: 'medical', dates: { agencyReceived: '2026-02-10', labSubmitted: '2026-02-11' } }, R, TODAY).length === 0);
ok('anonymous report: none', S.computeDeadlines({ reportingOption: 'anonymous', dates: { agencyReceived: '2026-02-10' } }, R, TODAY).length === 0);

// ── notify90 rolling ──
const pending = { dates: { agencyReceived: '2025-12-10', labSubmitted: '2025-12-20' } };
let n90 = S.computeDeadlines(pending, R, TODAY).find(x => x.rule === 'notify90');
ok('notify90 from receipt', n90 && n90.due === '2026-03-10' && n90.state === 'dueSoon');
n90 = S.computeDeadlines(Object.assign({}, pending, { notifications: [{ at: '2026-02-20T15:00:00', kind: 'status90' }] }), R, TODAY).find(x => x.rule === 'notify90');
ok('notify90 rolls from last status update', n90.due === '2026-05-21' && n90.state === 'ok');
n90 = S.computeDeadlines(Object.assign({}, pending, { notifications: [{ at: '2026-02-20T15:00:00', kind: 'other' }] }), R, TODAY).find(x => x.rule === 'notify90');
ok('notify90 ignores "other" contacts', n90.due === '2026-03-10');
ok('notify90 stops once results are in', !S.computeDeadlines({ dates: { agencyReceived: '2025-12-10', labSubmitted: '2025-12-20', resultsReceived: '2026-02-01' } }, R, TODAY).some(x => x.rule === 'notify90'));
ok('notify90 not before lab submission', !S.computeDeadlines({ dates: { agencyReceived: '2025-12-10' } }, R, TODAY).some(x => x.rule === 'notify90'));
n90 = S.computeDeadlines(pending, Object.assign({}, R, { notifyDays: 30 }), TODAY).find(x => x.rule === 'notify90');
ok('rule numbers configurable', n90.due === '2026-01-09' && n90.state === 'overdue');

// ── results ──
d = S.computeDeadlines({ dates: { agencyReceived: '2025-12-10', labSubmitted: '2025-12-20', labReceived: '2025-12-22', resultsReceived: '2026-02-25' } }, R, TODAY);
let rn = d.find(x => x.rule === 'resultsNotify');
ok('results notice due +14', rn && rn.due === '2026-03-11' && rn.state === 'dueSoon');
ok('lab180 met by results', d.find(x => x.rule === 'lab180').state === 'met' && d.find(x => x.rule === 'lab180').info === true);
d = S.computeDeadlines({ dates: { resultsReceived: '2026-02-25' }, notifications: [{ at: '2026-02-26T10:00:00', kind: 'results' }] }, R, TODAY);
ok('results notice met', d.find(x => x.rule === 'resultsNotify').state === 'met');
d = S.computeDeadlines({ dates: { resultsReceived: '2026-02-25' }, notifications: [{ at: '2026-02-20T10:00:00', kind: 'results' }] }, R, TODAY);
ok('results notice before results does not count', d.find(x => x.rule === 'resultsNotify').state !== 'met');

// ── lab180 ──
d = S.computeDeadlines({ dates: { labReceived: '2025-08-01' } }, R, TODAY);
ok('lab180 overdue but info', d.find(x => x.rule === 'lab180').state === 'overdue' && d.find(x => x.rule === 'lab180').info);
ok('info rule never next', S.nextDeadline(d) === null);

// ── destruction60 ──
const destr = { dates: { destructionEligible: '2026-04-20' }, victim: { notifyDestruction: true } };
d = S.computeDeadlines(destr, R, TODAY);
let d60 = d.find(x => x.rule === 'destruction60');
ok('destruction60 = eligible - 60', d60 && d60.due === '2026-02-19' && d60.state === 'overdue');
ok('destruction60 only when requested', !S.computeDeadlines({ dates: { destructionEligible: '2026-04-20' } }, R, TODAY).some(x => x.rule === 'destruction60'));
ok('destruction60 always (profile)', S.computeDeadlines({ dates: { destructionEligible: '2026-04-20' } }, Object.assign({}, R, { destructionAlways: true }), TODAY).some(x => x.rule === 'destruction60'));
ok('objection filed stops destruction notice', !S.computeDeadlines({ dates: { destructionEligible: '2026-04-20' }, victim: { notifyDestruction: true, objectionFiled: true } }, R, TODAY).some(x => x.rule === 'destruction60'));
d = S.computeDeadlines(Object.assign({}, destr, { notifications: [{ at: '2026-02-10T09:00:00', kind: 'destruction60' }] }), R, TODAY);
ok('destruction notice met', d.find(x => x.rule === 'destruction60').state === 'met');

// ── destroyed closes ──
d = S.computeDeadlines({ status: 'destroyed', dates: { agencyReceived: '2025-12-10', labSubmitted: '2025-12-20' } }, R, TODAY);
ok('destroyed closes open rules', d.every(x => x.state === 'met' || x.state === 'closed') && d.some(x => x.state === 'closed'));

// ── store & tasks ──
const st = memStore({
    viperCases: JSON.stringify([{ id: 501, caseNumber: 'SYN-100', status: 'active' }, { id: 502, caseNumber: 'SYN-200', status: 'closed' }]),
    viperCaseEvidence: JSON.stringify({ 'SYN-100': [{ id: 1, type: 'photo', description: 'x' }] }),
    viperTasks: JSON.stringify([{ id: 9, title: 'Court', caseId: null, completed: false }]),
    viperCurrentUser: JSON.stringify({ username: 'det.sample' }),
});
S.setStorage(st);
ok('currentUser', S.currentUser() === 'det.sample');

const item = S.saveKit('SYN-100', null, {
    cosakNumber: 'CS-TEST-01', propertyBarcode: 'PB-0001', facility: 'Sample Medical Center',
    status: 'received', dates: { collected: '2026-02-08', agencyReceived: '2026-02-10' },
    victim: { name: 'Pat Example', email: 'pat@example.invalid', phone: '555-0100', methods: ['email'] },
}, { today: TODAY });
let ev = J(st, 'viperCaseEvidence')['SYN-100'];
ok('kit saved beside other evidence', ev.length === 2 && ev[1].type === 'sak' && ev[1].tag === 'PB-0001');
ok('kit description generated', /CoSAK CS-TEST-01/.test(ev[1].description));
ok('created history entry', ev[1].kit.history.length === 1 && ev[1].kit.history[0].field === 'created' && ev[1].kit.history[0].by === 'det.sample');
let tasks = J(st, 'viperTasks');
let kt = tasks.filter(t => t.sak);
ok('one submit task created', kt.length === 1 && kt[0].sak.rule === 'submit21' && kt[0].date === '2026-03-03' && kt[0].caseId === 'SYN-100' && kt[0].priority === 'high');
ok('existing tasks kept', tasks.some(t => t.id === 9));

// re-sync is idempotent
S.syncTasks('SYN-100', ev[1], { today: TODAY });
ok('sync idempotent', J(st, 'viperTasks').filter(t => t.sak).length === 1);

// date edit moves the open task
S.saveKit('SYN-100', item.id, { dates: { agencyReceived: '2026-02-12' } }, { today: TODAY });
kt = J(st, 'viperTasks').filter(t => t.sak);
ok('date edit moves task, no duplicate', kt.length === 1 && kt[0].date === '2026-03-05' && kt[0].sak.due === '2026-03-05');
ev = J(st, 'viperCaseEvidence')['SYN-100'];
ok('date change in history', ev[1].kit.history.some(h => h.field === 'dates.agencyReceived' && h.from === '2026-02-10' && h.to === '2026-02-12'));

// lab submission meets submit21 and opens notify90
S.saveKit('SYN-100', item.id, { status: 'submitted', location: 'toLab', dates: { labSubmitted: '2026-02-20' } }, { today: TODAY });
kt = J(st, 'viperTasks').filter(t => t.sak);
ok('submit task completed', kt.find(t => t.sak.rule === 'submit21').completed === true);
let t90 = kt.filter(t => t.sak.rule === 'notify90');
ok('90-day task created', t90.length === 1 && t90[0].date === '2026-05-13' && !t90[0].completed);
ev = J(st, 'viperCaseEvidence')['SYN-100'];
ok('status + location history', ev[1].kit.history.some(h => h.field === 'status' && h.to === 'Submitted to Laboratory') && ev[1].kit.history.some(h => h.field === 'location' && h.to === 'In Transit to Lab'));
ok('evidence location mirrors kit', ev[1].location === 'In Transit to Lab');

// logging a 90-day update completes the task and starts the next cycle
const rec = S.logNotification('SYN-100', item.id, { at: '2026-04-30T14:00:00', method: 'email', outcome: 'sent', kind: 'status90', note: 'Sent update' }, { today: '2026-04-30' });
kt = J(st, 'viperTasks').filter(t => t.sak && t.sak.rule === 'notify90');
ok('log completes open 90-day task', kt.find(t => t.sak.due === '2026-05-13').completed === true && kt.find(t => t.sak.due === '2026-05-13').completedBy === 'det.sample');
ok('next 90-day task created', kt.some(t => !t.completed && t.sak.due === S.addDays(S.ymd(rec.at), 90)));
ev = J(st, 'viperCaseEvidence')['SYN-100'];
ok('notification stored', ev[1].kit.notifications.length === 1 && ev[1].kit.notifications[0].method === 'email' && ev[1].kit.notifications[0].auto === false);
ok('bad method rejected', S.logNotification('SYN-100', item.id, { method: 'fax', kind: 'other' }, { today: '2026-04-30' }).method === '');

// alerts
let al = S.listAlerts({ today: '2026-07-25' });
ok('alert when next 90-day update is near', al.length === 1 && al[0].rule === 'notify90' && al[0].state === 'dueSoon' && al[0].kind === 'status90');
ok('alert carries contact', al[0].victim.name === 'Pat Example' && al[0].victim.email === 'pat@example.invalid');
ok('alert carries kit details', al[0].kitRef === 'CoSAK CS-TEST-01' && al[0].statusLabel === 'Submitted to Laboratory' && al[0].caseId === 501);

// task ticked done without a log: alert stays, flagged
let all = J(st, 'viperTasks');
const openT = all.find(t => t.sak && t.sak.rule === 'notify90' && !t.completed);
openT.completed = true; st.setItem('viperTasks', JSON.stringify(all));
al = S.listAlerts({ today: '2026-08-05' });
ok('ticked-done task keeps the alert (overdue) with taskDone', al.length === 1 && al[0].state === 'overdue' && al[0].taskDone === true);
S.syncTasks('SYN-100', J(st, 'viperCaseEvidence')['SYN-100'][1], { today: '2026-08-05' });
ok('sync does not reopen a ticked task', J(st, 'viperTasks').filter(t => t.sak && t.sak.rule === 'notify90' && !t.completed).length === 0);

// closed cases still alert
S.saveKit('SYN-200', null, { cosakNumber: 'CS-TEST-02', dates: { agencyReceived: '2026-07-20' } }, { today: '2026-08-05' });
al = S.listAlerts({ today: '2026-08-05' });
ok('closed case kit alerts', al.some(a => a.caseNumber === 'SYN-200' && a.rule === 'submit21'));
ok('overdue sorted first', al[0].state === 'overdue');

// agenda + stats
const ag = S.agendaItems({ today: '2026-08-05', days: 14 });
ok('agenda has kit rows', ag.some(a => a.kind === 'kit' && a.caseNumber === 'SYN-200') && ag.some(a => a.overdue));
const cs = S.complianceStats({ today: '2026-08-05', days: 30 });
ok('stats counts', cs.kits === 2 && cs.overdue === 1 && cs.awaitingResults === 1 && cs.dueWithin >= 1);

// supervisor: no PII
const sk = S.supervisorKits('SYN-100', { today: '2026-08-05' });
const wire = JSON.stringify(sk);
ok('supervisor kit present', sk.length === 1 && sk[0].kitRef === 'CoSAK CS-TEST-01' && sk[0].notificationCount === 2);
ok('supervisor payload has no victim contact', !/Pat Example|pat@example|555-0100/.test(wire));
ok('supervisor payload has no facility or notes', !/Sample Medical Center|Sent update/.test(wire));
const acts = S.activityEvents(J(st, 'viperCaseEvidence')['SYN-100'][1]);
ok('activity labels curated', acts.some(a => a.action === 'Kit submitted to lab') && acts.some(a => a.action === 'Victim notified (90-day)') && !/Sent update/.test(JSON.stringify(acts)));

// delete removes open tasks only
const sid = J(st, 'viperCaseEvidence')['SYN-200'][0].id;
S.removeKitTasks(sid);
ok('remove kit tasks', !J(st, 'viperTasks').some(t => t.sak && String(t.sak.kitId) === String(sid)));
ok('completed tasks of other kit kept', J(st, 'viperTasks').some(t => t.sak && String(t.sak.kitId) === String(item.id) && t.completed));

// persist hook
let hooked = null;
S.setPersistHook((cn, list) => { hooked = { cn, n: list.length }; st.setItem('viperCaseEvidence', JSON.stringify(Object.assign(J(st, 'viperCaseEvidence'), { [cn]: list }))); return true; });
S.saveKit('SYN-100', item.id, { location: 'atLab' }, { today: '2026-08-05' });
ok('persist hook used', hooked && hooked.cn === 'SYN-100' && hooked.n === 2);
S.setPersistHook(null);

// settings
ok('rules default', S.getRules().submitDays === 21);
S.saveRules({ submitDays: '30', notifyDays: -5, destructionAlways: true });
ok('rules saved & validated', S.getRules().submitDays === 30 && S.getRules().notifyDays === 90 && S.getRules().destructionAlways === true);
ok('labs default', S.getLabs().length === 3);
ok('labs dedupe', S.saveLabs(['Lab A', 'lab a', ' ', 'Lab B']).length === 2);

// notice template
const nt = S.noticeTemplate('status90', { status: 'atLab', victim: { name: 'Pat Example' } }, { caseNumber: 'SYN-100', officer: 'Det. Sample' });
ok('notice template', /Hello Pat Example/.test(nt.body) && /At Laboratory/.test(nt.body) && /SYN-100/.test(nt.subject) && /Det\. Sample/.test(nt.body));
ok('destruction template mentions objection', /object/.test(S.noticeTemplate('destruction60', { dates: { destructionEligible: '2026-09-01' } }).body));

// ── return from lab date ──
ok('returned status fills labReturned', S.STATUS_DATE.returned === 'labReturned');
ok('labReturned is a date field', S.DATE_FIELDS.some(f => f.v === 'labReturned' && /Returned from laboratory/.test(f.l)));
ok('labReturned normalized', S.normalizeKit({ dates: { labReturned: '2026-05-02' } }).dates.labReturned === '2026-05-02');

// ── disposition ──
const nd = S.normalizeKit({});
ok('disposition defaults to open', nd.disposition.state === 'open' && nd.disposition.date === '' && nd.disposition.reason === '');
ok('open disposition drops stray date/reason', S.normalizeKit({ disposition: { state: 'open', date: '2026-01-01', reason: 'x' } }).disposition.date === '');
ok('bad disposition state -> open', S.normalizeKit({ disposition: { state: 'closedish' } }).disposition.state === 'open');
ok('kitState', S.kitState(S.normalizeKit({ disposition: { state: 'dispositioned' } })) === 'dispositioned'
    && S.kitState(S.normalizeKit({ status: 'destroyed' })) === 'destroyed'
    && S.kitState(S.normalizeKit({})) === 'open');
const dd = S.computeDeadlines({ dates: { agencyReceived: '2026-01-01' }, disposition: { state: 'dispositioned', date: '2026-02-01' } }, R, TODAY);
ok('dispositioned kit has no open deadlines', !dd.some(x => !x.info && (x.state === 'overdue' || x.state === 'dueSoon' || x.state === 'ok')));

const st2 = memStore({
    viperCases: JSON.stringify([{ id: 701, caseNumber: 'SYN-700' }, { id: 702, caseNumber: 'SYN-800' }]),
    viperCaseEvidence: JSON.stringify({}),
    viperTasks: JSON.stringify([]),
    viperCurrentUser: JSON.stringify({ username: 'det.sample' }),
});
S.setStorage(st2);
const kA = S.saveKit('SYN-700', null, {
    cosakNumber: 'CS-OPEN-1', lab: 'Lab A', status: 'submitted',
    dates: { agencyReceived: '2026-02-01', labSubmitted: '2026-02-10' },
    victim: { name: 'Pat Example', phone: '555-0100' },
}, { today: TODAY });
const kB = S.saveKit('SYN-800', null, {
    cosakNumber: 'CS-DISP-1', lab: 'Lab B', status: 'submitted',
    dates: { agencyReceived: '2026-02-01', labSubmitted: '2026-02-12' },
    victim: { name: 'Pat Example' },
}, { today: TODAY });
ok('open kit has an open task', J(st2, 'viperTasks').some(t => t.sak && String(t.sak.kitId) === String(kB.id) && !t.completed));
S.saveKit('SYN-800', kB.id, { disposition: { state: 'dispositioned', date: '2026-02-20', reason: 'Case closed - synthetic' } }, { today: TODAY });
const bTasks = J(st2, 'viperTasks').filter(t => t.sak && String(t.sak.kitId) === String(kB.id));
ok('dispositioning completes its tasks', bTasks.length > 0 && bTasks.every(t => t.completed && t.completedBy === 'VIPER (kit dispositioned)'));
ok('other kit tasks untouched', J(st2, 'viperTasks').some(t => t.sak && String(t.sak.kitId) === String(kA.id) && !t.completed));
const kBsaved = J(st2, 'viperCaseEvidence')['SYN-800'][0].kit;
ok('disposition history', kBsaved.history.some(h => h.field === 'disposition' && h.from === 'Open' && h.to === 'Dispositioned')
    && kBsaved.history.some(h => h.field === 'disposition.date' && h.to === '2026-02-20'));
ok('back-dated lab return kept with history', (() => {
    S.saveKit('SYN-700', kA.id, { status: 'returned', dates: { labReturned: '2026-02-25' } }, { today: TODAY });
    const k = J(st2, 'viperCaseEvidence')['SYN-700'][0].kit;
    return k.dates.labReturned === '2026-02-25' && k.history.some(h => h.field === 'dates.labReturned' && h.to === '2026-02-25');
})());

// finder
let fk = S.findKits({ today: TODAY });
ok('finder default = open kits only', fk.length === 1 && fk[0].cosakNumber === 'CS-OPEN-1' && fk[0].state === 'open' && fk[0].caseId === 701);
fk = S.findKits({ today: TODAY, filter: 'closed' });
ok('finder closed', fk.length === 1 && fk[0].cosakNumber === 'CS-DISP-1' && fk[0].stateLabel === 'Dispositioned' && fk[0].dispositionDate === '2026-02-20');
fk = S.findKits({ today: TODAY, filter: 'all' });
ok('finder all, open first', fk.length === 2 && fk[0].state === 'open' && fk[1].state === 'dispositioned');
ok('finder search by kit number', S.findKits({ today: TODAY, filter: 'all', q: 'cs-disp' }).length === 1);
ok('finder search by case number', S.findKits({ today: TODAY, filter: 'all', q: 'syn-700' })[0].cosakNumber === 'CS-OPEN-1');
ok('finder does not search victim name', S.findKits({ today: TODAY, filter: 'all', q: 'Pat' }).length === 0);
ok('finder rows carry no victim data', !/Pat Example|555-0100|synthetic/.test(JSON.stringify(S.findKits({ today: TODAY, filter: 'all' }))));
ok('finder bad filter -> open', S.findKits({ today: TODAY, filter: 'bogus' }).length === 1);

// stats
const cs2 = S.complianceStats({ today: TODAY });
ok('stats open/dispositioned', cs2.kits === 2 && cs2.open === 1 && cs2.dispositioned === 1);
ok('stats withDeadline excludes dispositioned', cs2.withDeadline <= 1);

// supervisor
const skD = S.supervisorKits('SYN-800', { today: TODAY });
ok('supervisor gets disposition state + date', skD[0].disposition.state === 'Dispositioned' && skD[0].disposition.date === '2026-02-20');
ok('supervisor never gets disposition reason', !/synthetic|Case closed/.test(JSON.stringify(skD)));
ok('supervisor gets labReturned', S.supervisorKits('SYN-700', { today: TODAY })[0].dates.labReturned === '2026-02-25');
ok('activity has dispositioned + returned', (() => {
    const evB = J(st2, 'viperCaseEvidence');
    return S.activityEvents(evB['SYN-800'][0]).some(a => a.action === 'Kit dispositioned')
        && S.activityEvents(evB['SYN-700'][0]).some(a => a.action === 'Kit returned from lab');
})());

// reopen resumes reminders
S.saveKit('SYN-800', kB.id, { disposition: { state: 'open' } }, { today: TODAY });
const kBre = J(st2, 'viperCaseEvidence')['SYN-800'][0].kit;
ok('reopen clears date and reason', kBre.disposition.state === 'open' && kBre.disposition.date === '' && kBre.disposition.reason === '');
ok('reopen brings back an open task', J(st2, 'viperTasks').some(t => t.sak && String(t.sak.kitId) === String(kB.id) && !t.completed));
ok('reopen does not duplicate tasks', J(st2, 'viperTasks').filter(t => t.sak && String(t.sak.kitId) === String(kB.id) && !t.completed).length === 1);

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exit(1);
