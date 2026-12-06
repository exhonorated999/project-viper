/**
 * Supervisor Link push reminder.
 *
 * recordPush() remembers when stats / caseStatus last went out;
 * pushReminder() returns a reminder once the oldest is past the threshold
 * (default 7 days, viperSupervisorPushReminderDays, off with
 * viperSupervisorPushReminder = 'false'). A device that never pushed gets
 * no reminder. Plus wiring checks for the push dialog, the Dashboard Alerts
 * card and Settings.
 *
 * Synthetic data only. The shipping files are run as-is.
 * Run: node modules\supervisor-link\__tests__\push-reminder.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(label, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + label); }
    else { fail++; console.log('  FAIL ' + label + (detail ? '  -> ' + detail : '')); }
}
function section(t) { console.log('\n== ' + t + ' =='); }

const ROOT = path.join(__dirname, '..', '..', '..');
const SUP = fs.readFileSync(path.join(__dirname, '..', 'supervisor-link-ui.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SETTINGS = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');

const DAY = 86400000;
const NOW = new Date('2026-06-15T12:00:00.000Z').getTime();
const ago = (d) => new Date(NOW - d * DAY).toISOString();

function makeStorage(obj) {
    const m = {};
    Object.keys(obj || {}).forEach(k => { m[k] = typeof obj[k] === 'string' ? obj[k] : JSON.stringify(obj[k]); });
    return {
        _m: m,
        getItem(k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
        setItem(k, v) { m[k] = String(v); },
        removeItem(k) { delete m[k]; },
    };
}

function load(data) {
    const events = [];
    const sb = {
        localStorage: makeStorage(data),
        addEventListener() {},
        dispatchEvent(e) { events.push(e); return true; },
        CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
        document: { readyState: 'complete', addEventListener() {}, createElement() { return {}; }, getElementById() { return null; } },
    };
    sb.window = sb;
    vm.createContext(sb);
    vm.runInContext(SUP, sb, { filename: 'supervisor-link-ui.js' });
    return { SL: sb.SupervisorLink, ls: sb.localStorage, events };
}

(function main() {
    section('exports');
    const a = load({});
    check('pushReminder exported', typeof a.SL.pushReminder === 'function');
    check('recordPush exported', typeof a.SL.recordPush === 'function');
    check('getLastPush exported', typeof a.SL.getLastPush === 'function');

    section('never pushed');
    check('no reminder without any push', a.SL.pushReminder(NOW) === null);

    section('recordPush');
    const b = load({});
    b.SL.recordPush(['stats', 'caseStatus'], 'Sgt Example', ago(3));
    const lp = JSON.parse(b.ls.getItem('viperSupervisorLastPush'));
    check('stats time stored', lp.stats === ago(3), lp.stats);
    check('caseStatus time stored', lp.caseStatus === ago(3), lp.caseStatus);
    check('supervisor name stored', lp.to === 'Sgt Example');
    check('event viper-supervisor-pushed fired', b.events.some(e => e.type === 'viper-supervisor-pushed'));
    check('3 days old: no reminder', b.SL.pushReminder(NOW) === null);
    const before = b.ls.getItem('viperSupervisorLastPush');
    b.SL.recordPush(['caseReview', 'opsPlan'], 'Someone', ago(0));
    check('caseReview/opsPlan pushes are not recorded', b.ls.getItem('viperSupervisorLastPush') === before);

    section('past the threshold');
    const c = load({ viperSupervisorLastPush: { stats: ago(8), caseStatus: ago(8), to: 'Sgt Example' } });
    const r = c.SL.pushReminder(NOW);
    check('reminder at 8 days', r !== null);
    check('days = 8', r && r.days === 8, r && String(r.days));
    check('threshold default 7', r && r.threshold === 7);
    check('both datasets stale', r && r.stale.length === 2);
    check('names the supervisor', r && r.to === 'Sgt Example');
    check('lastAt is the oldest push', r && r.lastAt === ago(8));
    check('exactly 7 days reminds', load({ viperSupervisorLastPush: { stats: ago(7) } }).SL.pushReminder(NOW) !== null);
    check('6 days does not', load({ viperSupervisorLastPush: { stats: ago(6) } }).SL.pushReminder(NOW) === null);

    section('one dataset stale');
    const d = load({ viperSupervisorLastPush: { stats: ago(10), caseStatus: ago(1) } });
    const rd = d.SL.pushReminder(NOW);
    check('reminds when stats is old', rd !== null);
    check('only stats listed as stale', rd && rd.stale.join() === 'stats', rd && rd.stale.join());
    check('days counts from the oldest', rd && rd.days === 10);
    const e = load({ viperSupervisorLastPush: { caseStatus: ago(2) } });
    check('only caseStatus ever pushed, 2 days: none', e.SL.pushReminder(NOW) === null);

    section('settings');
    check('reminder off → null',
        load({ viperSupervisorLastPush: { stats: ago(30) }, viperSupervisorPushReminder: 'false' }).SL.pushReminder(NOW) === null);
    check('"true" keeps it on',
        load({ viperSupervisorLastPush: { stats: ago(30) }, viperSupervisorPushReminder: 'true' }).SL.pushReminder(NOW) !== null);
    check('14-day setting: 8 days → none',
        load({ viperSupervisorLastPush: { stats: ago(8) }, viperSupervisorPushReminderDays: '14' }).SL.pushReminder(NOW) === null);
    const r14 = load({ viperSupervisorLastPush: { stats: ago(15) }, viperSupervisorPushReminderDays: '14' }).SL.pushReminder(NOW);
    check('14-day setting: 15 days → reminder', r14 && r14.threshold === 14);
    const rg = load({ viperSupervisorLastPush: { stats: ago(8) }, viperSupervisorPushReminderDays: 'abc' }).SL.pushReminder(NOW);
    check('garbage days → default 7', rg && rg.threshold === 7);
    check('garbage stored push → null', load({ viperSupervisorLastPush: 'not json' }).SL.pushReminder(NOW) === null);
    check('invalid date → null', load({ viperSupervisorLastPush: { stats: 'nope' } }).SL.pushReminder(NOW) === null);

    section('wiring');
    check('push dialog records successful pushes', /recordPush\(sent, target \? target\.name : ''\)/.test(SUP));
    check('partial pushes recorded on failure', /if \(sent\.length\) recordPush\(sent, ''\)/.test(SUP));
    const uwa = INDEX.slice(INDEX.indexOf('function updateWarrantAlerts()'));
    const uwaBody = uwa.slice(0, uwa.indexOf('function migrateExistingDataToCentralStorage'));
    check('Alerts card reads SupervisorLink.pushReminder', /SL\.pushReminder\(\)/.test(uwaBody));
    check('pushReminder guarded with typeof window', /typeof window !== 'undefined' \? window\.SupervisorLink/.test(uwaBody));
    check('reminder counted in totalAlerts', /\(pushReminder \? 1 : 0\)/.test(uwaBody));
    check('reminder card has Push now', /data-push-reminder[\s\S]*Push now/.test(uwaBody));
    check('dashboard listens for viper-supervisor-pushed', /addEventListener\('viper-supervisor-pushed'/.test(INDEX));
    check('settings has the reminder checkbox', SETTINGS.includes('id="supervisorPushReminderOn"'));
    check('settings has the days input', SETTINGS.includes('id="supervisorPushReminderDays"'));
    check('settings writes viperSupervisorPushReminderDays', SETTINGS.includes("'viperSupervisorPushReminderDays'"));

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
