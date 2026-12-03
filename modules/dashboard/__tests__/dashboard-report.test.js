/**
 * dashboard-report.test.js — plain node, no Electron needed.
 *
 *   node modules/dashboard/__tests__/dashboard-report.test.js
 *
 * The dashboard PDF report ("Generate Report") and every stat card run on
 * one metric engine in index.html. A user asked for the last three days and
 * got last month's figures: the custom range only changed the printed label
 * and every number was all-time. This test LIFTS the shipping engine out of
 * index.html (a copied block is the thing that drifts), feeds it synthetic
 * cases spread over two months, and checks that a report window counts only
 * what happened inside it — by the dates the officer typed (Date Assigned,
 * Date Closed, date signed / seized / recovered / arrested), local days,
 * end day inclusive, assists kept out of case-level counts.
 *
 * Synthetic data only.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function ok(cond, label) {
    if (cond) { pass++; }
    else { fail++; console.error('  FAIL: ' + label); }
}
function eq(actual, expected, label) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    ok(a === e, label + ' — got ' + a + ', expected ' + e);
}

const REPO = path.join(__dirname, '..', '..', '..');
const INDEX = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const DETAIL = fs.readFileSync(path.join(REPO, 'case-detail-with-analytics.html'), 'utf8').replace(/\r\n/g, '\n');
const SLINK = fs.readFileSync(path.join(REPO, 'modules', 'supervisor-link', 'supervisor-link-ui.js'), 'utf8').replace(/\r\n/g, '\n');

function slice(src, startAnchor, endAnchor, label) {
    const a = src.indexOf(startAnchor);
    ok(a !== -1, 'anchor present: ' + label + ' start');
    const b = src.indexOf(endAnchor, a + startAnchor.length);
    ok(b !== -1, 'anchor present: ' + label + ' end');
    return (a === -1 || b === -1) ? '' : src.slice(a, b);
}

// ── Lift the engine ─────────────────────────────────────────────────────
const ENGINE = [
    slice(INDEX, '// Warrants written in the active metric period', '\n    </script>', 'metrics + custom metrics'),
    slice(INDEX, '// ═══ Assist cases and the statistics line', 'function getCurrentMonthName()', 'getters'),
    slice(INDEX, '// ── Metric period windows', 'function updateCaseAnalytics(', 'period + case buckets'),
    slice(INDEX, 'function _recomputeDeviceMetrics()', '// Fresh, numeric { key -> number } snapshot', 'devices + compute'),
    slice(INDEX, '// ═══ Dashboard report period', '// Report Generation', 'report period'),
].join('\n');

const STORE = {};
const localStorage = {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(STORE, k) ? STORE[k] : null),
    setItem: (k, v) => { STORE[k] = String(v); },
    removeItem: (k) => { delete STORE[k]; },
};
const put = (k, v) => { STORE[k] = JSON.stringify(v); };

let CM_DEFS = [];
let CM_DATA = {};
let CM_THROW = false;
const env = {
    localStorage, JSON, Math, Array, Object, String, Number, Set, Date, Boolean, isNaN, parseFloat, parseInt,
    console: { log() {}, warn() {}, error() {} },
    cardPreferences: { 1: 'new_cases_assigned', 2: 'arrests', 3: 'money_seized', 4: 'narcotics_seized' },
    quickStatsPreferences: ['open_cases', 'cases_closed', 'arrests', 'narcotics_seized'],
    getCustomMetricDefs: () => CM_DEFS,
    getCaseMetricsData: (id) => { if (CM_THROW) throw new Error('boom'); return CM_DATA[id] || {}; },
};
env.window = env;
env.globalThis = env;
vm.createContext(env);
vm.runInContext(ENGINE + '\n;globalThis.__dm = dashboardMetrics; globalThis.__ml = metricLabels;', env);
const run = (code) => vm.runInContext(code, env);

ok(typeof env.viperReportWindow === 'function', 'viperReportWindow lifted');
ok(typeof env.viperReportFigures === 'function', 'viperReportFigures lifted');
ok(typeof env.viperComputeAllMetrics === 'function', 'viperComputeAllMetrics lifted');

// ═════════════════════════════════════════════════════════════════════════
console.log('\n1. Report windows (local calendar days, end day inclusive)');
{
    const W = env.viperReportWindow;
    const r = W('range', '2026-11-28', '2026-11-30');
    ok(!r.error, 'a 3-day range is valid');
    eq(r.start.getTime(), new Date(2026, 10, 28).getTime(), 'starts at local midnight of the start day');
    eq(r.end.getTime(), new Date(2026, 11, 1).getTime(), 'ends (exclusive) at local midnight AFTER the end day');
    eq(r.days, 3, '3 days');
    ok(/\(3 days\)$/.test(r.label), 'label says 3 days: ' + r.label);
    ok(/Nov 28, 2026 - Nov 30, 2026/.test(r.label), 'label shows both days: ' + r.label);
    ok(/^[\x20-\x7E]+$/.test(r.label), 'label is plain ASCII for the PDF fonts');
    eq(r.fileTag, '2026-11-28_to_2026-11-30', 'file name carries the period');

    const one = W('range', '2026-11-30', '2026-11-30');
    eq(one.days, 1, 'single day range');
    eq(one.fileTag, '2026-11-30', 'single-day file tag');
    ok(/\(1 day\)$/.test(one.label), 'singular day');

    ok(!!W('range', '2026-11-30', '2026-11-28').error, 'reversed range is rejected');
    ok(!!W('range', '', '2026-11-28').error, 'missing start is rejected');
    ok(!!W('range', '2026-11-28', '').error, 'missing end is rejected');
    ok(!!W('range', '2026-02-30', '2026-03-02').error, 'impossible date is rejected');
    ok(!!W('range', '11/28/2026', '2026-11-30').error, 'non-ISO text is rejected');

    // DST: Mar 8 2026 is the US spring-forward day; still 3 calendar days.
    eq(W('range', '2026-03-07', '2026-03-09').days, 3, 'DST week still counts calendar days');

    const NOW = new Date(2026, 10, 15, 22, 30);
    const m = W('month', '', '', NOW);
    eq([m.start.getTime(), m.end.getTime()], [new Date(2026, 10, 1).getTime(), new Date(2026, 11, 1).getTime()], 'this month');
    eq(m.fileTag, '2026-11-01_to_2026-11-30', 'month file tag');
    eq(W('current', '', '', NOW).fileTag, '2026-11-01_to_2026-11-30', "old 'current' value = this month");
    eq(W('quarter', '', '', NOW).fileTag, '2026-10-01_to_2026-12-31', 'this quarter');
    eq(W('year', '', '', NOW).fileTag, '2026-01-01_to_2026-12-31', 'this year');
    ok(!/December 2025/.test(W('month', '', '', NOW).label), 'no stale hard-coded month');
}

// ═════════════════════════════════════════════════════════════════════════
console.log('\n2. Report figures: a 3-day window counts only those 3 days');
{
    put('viperCases', [
        { id: 'c1', caseNumber: 'T-1', status: 'active', dateAssigned: '2026-11-29', createdAt: '2026-11-29T15:00:00' },
        // Edited inside the window — must NOT drag its custom flag into it.
        { id: 'c2', caseNumber: 'T-2', status: 'closed', dateAssigned: '2026-11-05', createdAt: '2026-11-05T09:00:00',
          dateClosed: '2026-11-30', lastUpdated: '2026-11-29T10:00:00', lastModified: '2026-11-29T10:00:00' },
        { id: 'c3', caseNumber: 'T-3', status: 'closed-arrest', dateAssigned: '2026-10-10', createdAt: '2026-10-10T09:00:00',
          dateClosed: '2026-11-10' },
        { id: 'c4', caseNumber: 'T-4', status: 'active', caseRole: 'assist', dateAssigned: '2026-11-29', createdAt: '2026-11-29T09:00:00' },
        { id: 'c5', caseNumber: 'T-5', status: 'inactive', dateAssigned: '2026-11-30', createdAt: '2026-11-30T09:00:00', dateClosed: '2026-11-30' },
        // No Date Assigned: falls back to createdAt, read in LOCAL time.
        { id: 'c6', caseNumber: 'T-6', status: 'active', createdAt: new Date(2026, 10, 30, 23, 30).toISOString() },
        // The day after the window.
        { id: 'c7', caseNumber: 'T-7', status: 'active', dateAssigned: '2026-12-01', createdAt: '2026-12-01T08:00:00' },
        null,
    ]);
    // The shared maps are keyed by CASE NUMBER (CaseStores pattern 1), as
    // case-detail writes them.
    put('viperCaseWarrants', {
        'T-1': [
            { type: 'Search', dateSigned: '2026-11-28', createdAt: '2026-12-01T10:00:00' }, // signed in window, logged later
            { type: 'Preservation', createdAt: '2026-11-29T09:00:00' },                     // no sign date: logged date
        ],
        'T-3': [{ type: 'Search', dateSigned: '2026-10-01', createdAt: '2026-11-29T09:00:00' }], // back-entered old warrant
        cX: 'not-an-array',
    });
    put('viperCaseMoney', {
        'T-1': [{ totalValue: '500', createdAt: '2026-11-29T10:00:00' }],
        'T-2': [{ totalValue: '1000', createdAt: '2026-11-02T10:00:00' }],
        'T-4': [{ totalValue: '250', createdAt: '2026-11-30T12:00:00' }, null], // assist work product counts
    });
    put('viperCaseFirearms', { 'T-1': [{ createdAt: '2026-11-28T08:00:00' }, null], 'T-2': [{ createdAt: '2026-11-03T08:00:00' }] });
    put('viperCaseNarcotics', {
        'T-2': [{ amount: '2', unit: 'lbs', dateSeized: '2026-11-28', createdAt: '2026-12-01T09:00:00' }],
        'T-3': [{ amount: '500', unit: 'grams', dateSeized: '2026-10-20', createdAt: '2026-11-29T09:00:00' }],
        // No date of its own: falls back to the case (looked up by number).
        'T-7': [{ amount: '3', unit: 'pills' }],
    });
    // Recovered vehicles carry ONLY recoveryDate.
    put('recoveredVehicles_c3', [{ makeModel: 'Sedan', recoveryDate: '2026-11-29' }]);
    put('recoveredVehicles_c2', [{ makeModel: 'Truck', recoveryDate: '2026-11-02' }]);
    put('suspects_c1', [{ arrested: true, arrestDate: '2026-11-29' }]);
    put('suspects_c3', [{ arrested: true, arrestDate: '2026-11-10' }]);
    put('missingpersons_c1', [{ located: true, dateLocated: '2026-11-30' }, { located: false }]);
    put('cargo_c2', [
        { estimatedValue: '100', quantity: 2, createdAt: '2026-11-01T00:00:00', recovered: true, recoveryDate: '2026-11-29' },
        { estimatedValue: '50', valueType: 'total', createdAt: '2026-11-29T10:00:00', recovered: false },
    ]);
    put('viperCaseForensicDevices', {
        'T-1': [
            null,
            { acquisitionDate: '2026-11-30', tool: 'cellebrite', deviceCategory: 'phone', reviewed: false },
            { acquisitionDate: '2026-11-01', tool: 'other', deviceCategory: 'drive', reviewed: true },
        ],
    });
    put('viperCustomStatuses', []);
    CM_DEFS = [
        { id: 'm1', type: 'checkbox', name: 'Flagged', icon: '\u{1F525}' },
        { id: 'm2', type: 'date', name: 'Court date' },
        { id: 'm3', type: 'counter', name: 'Interviews' },
    ];
    CM_DATA = {
        c1: { m1: true, m2: '2026-11-29', m3: '2' },
        c2: { m1: true, m2: '2026-11-15', m3: '5' },
        c4: { m1: true, m3: '9' }, // assist: case-level custom flags stay out
    };

    const win = env.viperReportWindow('range', '2026-11-28', '2026-11-30');
    const F = env.viperReportFigures(win);
    const p = (k) => F[k] && F[k].period;
    const a = (k) => F[k] && F[k].allTime;

    eq(p('new_cases_assigned'), 3, 'cases assigned in window (c1, c5, c6; not the assist, not Dec 1)');
    eq(a('new_cases_assigned'), 6, 'cases assigned all time (no assists)');
    eq(p('cases_closed'), 1, 'closed in window by Date Closed (c2), not by the edit date');
    eq(a('cases_closed'), 2, 'closed all time');
    eq(p('closed_with_arrest'), 0, 'c3 closed on Nov 10 — outside');
    eq(p('open_cases'), null, 'open cases is point-in-time (no period figure)');
    eq(a('open_cases'), 3, 'open now: c1, c6, c7');
    eq(a('inactive_cases'), 1, 'inactive now');
    eq(p('assist_cases'), 1, 'assist shown separately');
    eq(p('warrants_written'), 2, 'warrants by date signed (else logged); back-entered October warrant excluded');
    eq(a('warrants_written'), 3, 'warrants all time (malformed entry skipped, no crash)');
    eq(p('money_seized'), '$750', 'money in window incl. assist work product');
    eq(a('money_seized'), '$1,750', 'money all time');
    eq(p('recovered_guns'), 1, 'firearms in window');
    eq(p('narcotics_seized'), { kg: 0, lbs: 2, pills: 0 }, 'narcotics by Date Seized, not by entry date');
    eq(p('recovered_vehicles'), 1, 'vehicle recovered in window on an October case');
    eq(a('recovered_vehicles'), 2, 'vehicles all time');
    eq(p('arrests'), 1, 'arrests in window');
    eq(a('arrests'), 2, 'arrests all time');
    eq(p('located_missing'), 1, 'located in window');
    eq(p('cargo_recovered'), '$200', 'cargo recovered by its Recovery Date');
    eq(p('cargo_loss'), '$50', 'cargo loss = still-unrecovered value logged in window');
    eq(a('cargo_loss'), '$50', 'cargo loss all time');
    eq(p('devices_examined'), 1, 'devices acquired in window');
    eq(a('devices_examined'), 2, 'devices all time');
    eq(a('devices_pending_review'), 1, 'pending review is point-in-time');
    eq(p('custom_m1'), 1, 'custom flag: cases assigned in window (c1) — the edit to c2 does not count');
    eq(a('custom_m1'), 2, 'custom flag all time, assist excluded');
    eq(p('custom_m2'), 1, 'custom date: the stored date inside the window');
    eq(p('custom_m3'), 2, 'custom counter sums cases assigned in window');
    eq(F._casesAssigned, { period: 3, allTime: 6 }, 'custom-metric denominators');

    eq(run('_metricPeriod'), null, 'dashboard month window handed back');
    // The live dashboard numbers are back to "this month" — nothing above is in it.
    eq(run('__dm.money_seized.monthly'), run('getMonthlyMoneySeized()'), 'dashboard monthly figures recomputed after the report');

    // Rows the PDF prints.
    const rows = env.viperReportMetricRows(['open_cases', 'money_seized', 'narcotics_seized', 'custom_m1', 'no_such_metric'], F);
    eq(rows, [
        ['Open Cases', '-', '3'],
        ['Money Seized', '$750', '$1,750'],
        ['Narcotics Seized', '2.00 lbs', '0.50 kg  |  2.00 lbs  |  3 pills'],
        ['Flagged', '1', '2'],
    ], 'report rows: period next to all time, unknown keys skipped, icon stripped');

    // A single day.
    const day = env.viperReportFigures(env.viperReportWindow('range', '2026-12-01', '2026-12-01'));
    eq(day.new_cases_assigned.period, 1, 'Dec 1 alone: just c7');
    eq(day.warrants_written.period, 0, 'warrant logged Dec 1 but signed Nov 28 is not a Dec 1 warrant');
    eq(day.narcotics_seized.period, { kg: 0, lbs: 0, pills: 3 }, 'undated seizure on case T-7 dated by that case (map keyed by case number)');

    // A failure inside the engine still hands the dashboard back its month.
    CM_THROW = true;
    let threw = false;
    try { env.viperReportFigures(win); } catch (_) { threw = true; }
    CM_THROW = false;
    ok(threw, 'engine failure surfaces to the caller');
    eq(run('_metricPeriod'), null, 'and the month window is still restored');
}

// ═════════════════════════════════════════════════════════════════════════
console.log('\n3. Source invariants');
{
    const GEN = slice(INDEX, 'function generateReport()', 'function addSectionHeader(', 'generateReport');
    ok(!/dashboardMetrics\[[^\]]+\]\.value/.test(GEN), 'generateReport no longer prints raw all-time values');
    ok(/viperReportFigures\(win\)/.test(GEN), 'generateReport computes figures for the window');
    ok(/win\.error/.test(GEN), 'generateReport refuses a bad range');
    ok(/win\.fileTag/.test(GEN), 'file name carries the period');
    ok(!/December 2025/.test(INDEX), 'no hard-coded "December 2025" left in index.html');
    ok(!/toISOString\(\)\.split\('T'\)\[0\]/.test(INDEX), 'no UTC "today" in index.html');
    ok(!/toISOString\(\)\.slice\(0, ?10\)/.test(INDEX), 'no UTC slice(0,10) "today" in index.html');
    ok(!/dateClosed = new Date\(\)\.toISOString/.test(DETAIL), 'case page stamps Date Closed as a local day');
    ok((DETAIL.match(/dateClosed = _todayLocalDate\(\)/g) || []).length === 2, 'both closure paths use the local day');
    ok(/value="\$\{_todayLocalDate\(\)\}"/.test(DETAIL), 'Date Located defaults to the local day');
    ok(/name="reportPeriod" value="month"/.test(INDEX) && /name="reportPeriod" value="quarter"/.test(INDEX) &&
       /name="reportPeriod" value="year"/.test(INDEX) && /name="reportPeriod" value="range"/.test(INDEX),
       'report modal offers month / quarter / year / custom range');
}

// ═════════════════════════════════════════════════════════════════════════
console.log('\n4. Supervisor Link headline matches the dashboard');
{
    const HELP = slice(SLINK, '// ── Domain helpers', '// ── Case notes (OPT-IN)', 'slink helpers');
    const SNAP = slice(SLINK, 'function buildStatsSnapshot()', '// ── Case activity redactor', 'buildStatsSnapshot');
    const S2 = {};
    const ls2 = { getItem: (k) => (Object.prototype.hasOwnProperty.call(S2, k) ? S2[k] : null) };
    const senv = {
        localStorage: ls2, JSON, Math, Array, Object, String, Number, Set, Date, Boolean, parseInt,
        console: { log() {}, warn() {}, error() {} },
        getIdentity: () => ({ name: 'Test Officer', badge: '0' }),
        lsJSON: (k, d) => { try { const v = JSON.parse(ls2.getItem(k)); return v == null ? d : v; } catch (_) { return d; } },
    };
    senv.window = senv;
    vm.createContext(senv);
    vm.runInContext(HELP + '\n' + SNAP + '\n;globalThis.__snap = buildStatsSnapshot;', senv);
    S2.viperCustomStatuses = JSON.stringify([
        { id: 'cs_da', label: 'DA Declined', category: 'other' },
        { id: 'cs_fu', label: 'Follow-up', category: 'active' },
    ]);
    S2.viperCases = JSON.stringify([
        { id: 1, status: 'active' },
        { id: 2, status: 'closed' },
        { id: 3, status: 'closed-arrest' },
        { id: 4, status: 'transferred' },
        { id: 5, status: 'inactive' },
        { id: 6, status: 'cs_da' },
        { id: 7, status: 'cs_fu' },
        { id: 8, status: 'active', caseRole: 'assist' },
        { id: 9, status: 'closed', caseRole: 'assist' },
    ]);
    const snap = senv.__snap();
    const h = {};
    snap.body.headline.forEach((x) => { h[x.label] = x.value; });
    eq(h['Total Cases'], 7, 'assists left out of the headline');
    eq(h['Open'], 2, 'open = active + custom active (transferred / inactive are not open)');
    eq(h['Closed'], 3, 'closed = closed + closed-arrest + custom closure');
    eq(h['Clearance %'], '43%', 'clearance on own cases');
    ok(snap.body.byStatus.some((x) => x.label === 'DA Declined'), 'custom status shown by its name');
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
