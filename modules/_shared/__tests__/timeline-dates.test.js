/**
 * Case Timeline date safety.
 *
 * A case froze on open after a To Do was saved: the save rebuilt the
 * Overview timeline from ~30 imported RMS supplements, and one OCR'd report
 * date ("TUESDAY 121526", slashes lost) was read by the lenient Date parser
 * as the year 121526. The swimlane then drew one tick per year of a
 * 120,000-year span — hundreds of thousands of DOM nodes — and the renderer
 * hung every time the case opened.
 *
 * The functions are LIFTED out of case-detail-with-analytics.html (a copy is
 * the thing that drifts) and run in a vm sandbox. Synthetic data only.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0, failed = 0;
function ok(label, cond) {
    if (cond) { passed++; console.log('  PASS  ' + label); }
    else { failed++; console.log('  FAIL  ' + label); }
}
function section(name) { console.log('\n[' + name + ']'); }

const ROOT = path.join(__dirname, '..', '..', '..');
const HTML = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8')
    .replace(/\r\n/g, '\n');
const LINES = HTML.split('\n');

/** Lift a top-level block (function or const object) by brace matching. */
function lift(startRe, label) {
    const start = LINES.findIndex(l => startRe.test(l));
    if (start < 0) throw new Error('could not find ' + label);
    let depth = 0, opened = false;
    for (let i = start; i < LINES.length; i++) {
        depth += (LINES[i].match(/\{/g) || []).length;
        depth -= (LINES[i].match(/\}/g) || []).length;
        if (LINES[i].indexOf('{') >= 0) opened = true;
        if (opened && depth <= 0) return LINES.slice(start, i + 1).join('\n');
    }
    throw new Error('unbalanced braces lifting ' + label);
}
const fn = (name) => lift(new RegExp('^\\s*function ' + name + '\\s*\\('), name);

const minMaxLine = LINES.find(l => /const TL_MIN_YEAR\s*=/.test(l));
if (!minMaxLine) throw new Error('TL_MIN_YEAR not found');

const src = [
    minMaxLine,
    lift(/^\s*const TIMELINE_LANES\s*=/, 'TIMELINE_LANES'),
    lift(/^\s*const TIMELINE_CATEGORIES\s*=/, 'TIMELINE_CATEGORIES'),
    fn('_tlPlausibleTs'), fn('_tlIso'), fn('_tlRmsDateToISO'),
    fn('loadTimelineEvents'), fn('getFilteredTimelineEvents'), fn('renderSwimlane'),
    fn('_ovErrorCard'), fn('_ovSafeSection'),
    'this.api = { TL_MIN_YEAR, TL_MAX_YEAR, _tlPlausibleTs, _tlIso, _tlRmsDateToISO, loadTimelineEvents, getFilteredTimelineEvents, renderSwimlane, _ovErrorCard, _ovSafeSection, get timelineEvents() { return timelineEvents; } };'
].join('\n');

function makeEnv(store) {
    const data = Object.assign({}, store || {});
    const env = {
        console: { log() {}, warn() {}, error() {} },
        JSON, Object, Array, String, Number, Date, Math, RegExp, Set,
        window: {},
        localStorage: { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = String(v); }, removeItem: (k) => { delete data[k]; } },
        currentCase: { id: 5, caseNumber: 'TEST-1' },
        timelineEvents: [],
        timelineFilter: { lane: 'all', significance: 'all' },
        timelineZoom: 'full',
        selectedTimelineEvent: null,
        _esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        _lsParse(key, fallback) { try { const r = data[key]; return r == null ? fallback : JSON.parse(r); } catch (_) { return fallback; } },
    };
    vm.createContext(env);
    // `let` globals in the page; plain vars here so the lifted code sees them.
    vm.runInContext('var timelineEvents = []; var timelineFilter = { lane: "all", significance: "all" }; var timelineZoom = "full"; var selectedTimelineEvent = null;\n' + src, env);
    return env;
}

const E = makeEnv();
const A = E.api;

section('RMS report dates');
const thisYear = new Date().getFullYear();
const okDate = (raw, y, m, d) => {
    const iso = A._tlRmsDateToISO(raw);
    const dt = iso && new Date(iso);
    return !!dt && dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
};
ok('MM/DD/YYYY', okDate('12/05/2025', 2025, 12, 5));
ok('MM-DD-YYYY', okDate('12-05-2025', 2025, 12, 5));
ok('weekday prefix with time ("Friday - 12/05/2025 14:30")', okDate('Friday - 12/05/2025 14:30', 2025, 12, 5));
ok('YYYY-MM-DD', okDate('2025-12-05', 2025, 12, 5));
ok('YYYY-MM-DDThh:mm keeps the time', (() => { const d = new Date(A._tlRmsDateToISO('2025-12-05T14:30')); return d.getHours() === 14 && d.getMinutes() === 30; })());
ok('OCR lost the slashes ("TUESDAY 121526") → null, not the year 121526', A._tlRmsDateToISO('TUESDAY 121526') === null);
ok('"Thu 12 15 202612" → null', A._tlRmsDateToISO('Thu 12 15 202612') === null);
ok('"T 150000" → null', A._tlRmsDateToISO('T 150000') === null);
ok('year 0026 → null', A._tlRmsDateToISO('12/15/0026') === null);
ok('year 9999 → null', A._tlRmsDateToISO('12/15/9999') === null);
ok('next year still allowed (report dated just after New Year)', A._tlRmsDateToISO('01/01/' + (thisYear + 1)) !== null);
ok('two years ahead → null', A._tlRmsDateToISO('01/01/' + (thisYear + 2)) === null);
ok('five-digit year "12/15/20261" → null (no partial match)', A._tlRmsDateToISO('12/15/20261') === null);
ok('02/31 → null', A._tlRmsDateToISO('02/31/2025') === null);
ok('month 13 → null', A._tlRmsDateToISO('13/01/2025') === null);
ok('"Time 1430" → null (was read as the year 1430)', A._tlRmsDateToISO('Time 1430') === null);
ok('"Officer T. Smith 12/15" → null (was read as 2001)', A._tlRmsDateToISO('Officer T. Smith 12/15') === null);
ok('N/A, empty, null, number → null', [A._tlRmsDateToISO('N/A'), A._tlRmsDateToISO(''), A._tlRmsDateToISO(null), A._tlRmsDateToISO(20261215)].every(v => v === null));

section('plausible timestamps');
ok('normal ISO ok', A._tlPlausibleTs('2026-12-15T08:00:00.000Z'));
ok('+121526 rejected', !A._tlPlausibleTs('+121526-01-01T08:00:00.000Z'));
ok('year 26 rejected', !A._tlPlausibleTs('0026-12-15T08:00:00.000Z'));
ok('garbage rejected', !A._tlPlausibleTs('not a date') && !A._tlPlausibleTs(null) && !A._tlPlausibleTs(''));
ok('_tlIso never throws on bad input', A._tlIso(undefined) === null && A._tlIso('x') === null && A._tlIso(8.64e15 + 1) === null);
ok('_tlIso passes a good value', A._tlIso('2026-12-15T08:00:00.000Z') === '2026-12-15T08:00:00.000Z');

section('stored timeline from an older build');
const E2 = makeEnv({
    timelineEvents_5: JSON.stringify([
        { id: 'a', timestamp: '+121526-01-01T08:00:00.000Z', title: 'bad rms', lane: 'incident', sourceType: 'auto:rms' },
        { id: 'b', timestamp: '2026-12-10T08:00:00.000Z', title: 'good', lane: 'incident', sourceType: 'auto:rms' },
        { id: 'c', timestamp: 'nonsense', title: 'bad task', lane: 'investigation', sourceType: 'auto:task' },
        { id: 'm', timestamp: '+121526-01-01T08:00:00.000Z', title: 'manual', lane: 'incident', sourceType: 'manual' },
        null, 7,
    ]),
});
E2.api.loadTimelineEvents();
const ids = E2.api.timelineEvents.map(e => e.id).join(',');
ok('auto events with unusable dates dropped on load; good + manual kept (' + ids + ')', ids === 'b,m');
const E3 = makeEnv({ timelineEvents_5: '{"not":"an array"}' });
E3.api.loadTimelineEvents();
ok('non-array store → empty list', Array.isArray(E3.api.timelineEvents) && E3.api.timelineEvents.length === 0);

section('swimlane stays bounded');
const evs = [];
for (let i = 0; i < 90; i++) evs.push({ id: 'e' + i, timestamp: new Date(Date.UTC(2026, 11, 1 + (i % 14), 8)).toISOString(), title: 'Event ' + i, lane: ['incident', 'investigation', 'forensics'][i % 3], category: 'rms', significance: i % 2 ? 'major' : 'supporting' });
// A manual event in the wrong century, a numeric title, an invalid timestamp.
evs.push({ id: 'far', timestamp: '+121526-01-01T08:00:00.000Z', title: 42, lane: 'incident', category: 'custom', significance: 'major', sourceType: 'manual' });
evs.push({ id: 'inv', timestamp: 'nope', title: 'bad', lane: 'incident', category: 'custom', significance: 'major', sourceType: 'manual' });
vm.runInContext('timelineEvents = ' + JSON.stringify(evs) + ';', E);
const filtered = A.getFilteredTimelineEvents();
ok('invalid timestamp filtered out of the render list', filtered.length === 91 && !filtered.some(e => e.id === 'inv'));
let html = '', threw = null;
const t0 = Date.now();
try { html = A.renderSwimlane(filtered); } catch (e) { threw = e; }
const ms = Date.now() - t0;
ok('renders a 120,000-year span without throwing (numeric title too)', !threw);
const tickCount = (html.match(/border-gray-800\/40/g) || []).length;
ok('grid ticks capped (' + tickCount + ' across all lanes)', tickCount > 0 && tickCount <= 64 * 4);
ok('output small (' + Math.round(html.length / 1024) + ' KB)', html.length < 400000);
ok('fast (' + ms + ' ms)', ms < 2000);
const normal = A.renderSwimlane(filtered.filter(e => e.id !== 'far'));
const nTicks = (normal.match(/border-gray-800\/40/g) || []).length;
ok('normal two-week span unchanged: ~8 ticks per lane (' + nTicks + ')', nTicks >= 3 * 3 && nTicks <= 3 * 12);
// Exactly a 20-year span: whole-year steps, about 8 ticks.
const span = A.renderSwimlane([
    { id: 'x1', timestamp: '2006-01-01T00:00:00.000Z', title: 'a', lane: 'incident', category: 'rms', significance: 'major' },
    { id: 'x2', timestamp: '2026-01-01T00:00:00.000Z', title: 'b', lane: 'incident', category: 'rms', significance: 'major' },
]);
const sTicks = (span.match(/border-gray-800\/40/g) || []).length;
ok('20-year span uses multi-year steps (' + sTicks + ' ticks, was 20)', sTicks >= 4 && sTicks <= 10);

section('Overview section guard');
const card = A._ovSafeSection('Case Timeline', () => { throw new Error('boom <b>'); });
ok('a throwing section becomes an error card', /could not be shown/.test(card) && /Case Timeline/.test(card));
ok('error text escaped', card.indexOf('<b>') < 0 && card.indexOf('&lt;b&gt;') >= 0);
ok('a working section passes through', A._ovSafeSection('X', () => '<p>fine</p>') === '<p>fine</p>');

section('page wiring');
const rtc = fn('renderTabContent');
ok('renderTabContent wraps the Overview render in try/catch', /if \(tabId === 'overview'\) \{\s*try \{\s*contentDiv\.innerHTML = renderOverviewTab\(\);/.test(rtc) && /_ovErrorCard\('The Overview'/.test(rtc));
ok('Overview timeline goes through _ovSafeSection', /id="timelineSectionHost">\$\{_ovSafeSection\('Case Timeline', renderTimelineSection\)\}/.test(HTML));
const gen = fn('generateAutoTimelineEvents');
ok('auto events filtered through _tlPlausibleTs before saving', /_tlPlausibleTs\(evt\.timestamp\)/.test(gen));
ok('RMS dates parsed by the strict parser', /return _tlRmsDateToISO\(raw\);/.test(gen));
ok('narrative fallback no longer calls toISOString on importedAt unguarded', !/rmsTs \|\| new Date\(r\.importedAt\)\.toISOString\(\)/.test(gen));
ok('tick loop has a hard cap', /t <= maxT && ticks\.length < 64/.test(fn('renderSwimlane')));

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
