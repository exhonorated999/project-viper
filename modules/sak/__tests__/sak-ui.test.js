/* Sexual assault kit UI helpers (sak-ui.js): escaping, panel and badge markup, report privacy,
 * Outlook fallback, notice copy, delegated actions. Plain node, no DOM: window is stubbed. Synthetic data only. */
'use strict';
const path = require('path');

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
    };
}

const win = { location: { href: '' }, navigator: {} };
global.window = win;
const S = require(path.join(__dirname, '..', 'sak-core.js'));
const U = require(path.join(__dirname, '..', 'sak-ui.js'));
S.setStorage(memStore());

const T = S.ymd(new Date());
const back = (n) => S.addDays(T, -n);
const fwd = (n) => S.addDays(T, n);
const PII = ['Pat Example', 'pat@example.invalid', '555-0100'];

(async () => {
    // ── escaping ──
    ok('esc escapes markup and quotes', U.esc('<a href="x">&\'</a>') === '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
    ok('esc null safe', U.esc(null) === '');
    ok('ascii maps dashes and quotes', U.ascii('a\u2013b \u201Cq\u201D') === 'a-b "q"');
    ok('ascii strips other unicode', U.ascii('Jos\u00E9') === 'Jos?');

    // ── renderKitPanel: escaping, chips, buttons ──
    const hostile = {
        id: 101, type: 'sak',
        kit: {
            propertyBarcode: 'B-100', reportingOption: 'le', consentToTest: true,
            victim: { name: '<img src=x onerror=alert(1)>', phone: '555-0100', email: 'pat@example.invalid', methods: ['email'] },
            notes: '<script>alert(1)</script>',
            dates: { agencyReceived: back(30) },
        },
    };
    const panel = U.renderKitPanel(hostile, 'SYN-100');
    ok('panel escapes victim name', !panel.includes('<img') && panel.includes('&lt;img'));
    ok('panel escapes notes', !panel.includes('<script>') && panel.includes('&lt;script&gt;'));
    ok('panel shows overdue chip', panel.includes('data-sak-state="overdue"') && panel.includes('bg-red-500/15'));
    ok('panel has action buttons', ['edit', 'log', 'history', 'pdf', 'outlook', 'copy-email', 'notice'].every(a => panel.includes('data-sak-action="' + a + '"')));
    ok('panel carries case and id', panel.includes('data-sak-case="SYN-100"') && panel.includes('data-sak-id="101"'));
    ok('panel without victim has no contact box', !U.renderKitPanel({ id: 2, kit: { reportingOption: 'medical', consentToTest: false } }, 'SYN-100').includes('data-sak-section="victim"'));

    // ── deadlineBadge states ──
    const badge = (kit) => U.deadlineBadge(kit);
    ok('badge ok (20 days out)', badge({ reportingOption: 'le', consentToTest: true, dates: { agencyReceived: back(1) } }).includes('data-sak-state="ok"'));
    ok('badge dueSoon (within lead)', badge({ reportingOption: 'le', consentToTest: true, dates: { agencyReceived: back(10) } }).includes('data-sak-state="dueSoon"'));
    ok('badge overdue', badge({ reportingOption: 'le', consentToTest: true, dates: { agencyReceived: back(30) } }).includes('data-sak-state="overdue"'));
    ok('badge closed when destroyed', badge({ status: 'destroyed' }).includes('Closed'));
    ok('badge none when nothing open', badge({ reportingOption: 'medical', consentToTest: false }).includes('No open deadline'));
    const metBadge = badge({ reportingOption: 'le', consentToTest: true, dates: { agencyReceived: back(1), labSubmitted: T } });
    ok('badge skips met submit rule', !metBadge.includes('Submit kit to laboratory') && metBadge.includes('Victim status update'));

    // ── record and report: privacy and content ──
    const saved = S.saveKit('SYN-100', null, {
        propertyBarcode: 'B-100', status: 'received', location: 'property',
        victim: { name: PII[0], email: PII[1], phone: PII[2], methods: ['email'] },
        dates: { agencyReceived: back(30) },
    }, { by: 'tester', today: T });
    const KIT_ID = saved.id;

    const rows = U._reportRows({ today: T, days: 30 });
    const reportJson = JSON.stringify(rows.tables);
    ok('report has no victim name', !reportJson.includes(PII[0]));
    ok('report has no victim email', !reportJson.includes(PII[1]));
    ok('report has no victim phone', !reportJson.includes(PII[2]));
    ok('report lists the kit by case', reportJson.includes('SYN-100') && reportJson.includes('B-100'));
    ok('report shows overdue state', reportJson.includes('OVERDUE'));
    ok('report has three tables', rows.tables.length === 3);
    ok('report summary counts kits', rows.data.stats.kits === 1 && rows.data.stats.overdue >= 1);

    const record = U.recordTables(S.getKit('SYN-100', KIT_ID).kit, { caseNumber: 'SYN-100' }, S.getRules(), T);
    const victimSection = record.find(t => t.title.indexOf('Victim contact') === 0);
    ok('record keeps victim in its own section', !!victimSection && JSON.stringify(victimSection.rows).includes(PII[0]));
    ok('record victim section is not in deadlines', !record.find(t => t.title === 'Deadlines').rows.map(r => r.join('|')).join('').includes(PII[0]));
    const allCells = JSON.stringify(record);
    ok('record PDF text is ascii', !/[^\x00-\x7F]/.test(allCells));

    // ── Outlook opener ──
    let copied = null;
    win.navigator = { clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } } };
    win.ResourceHub = undefined;
    win.location.href = '';
    const r1 = await U.openOutlook({ email: PII[1], subject: 'Update on your kit', body: 'Hello' });
    ok('openOutlook falls back to mailto without ResourceHub', r1 === 'mailto');
    ok('openOutlook mailto has encoded subject and body', win.location.href === 'mailto:pat%40example.invalid?subject=Update%20on%20your%20kit&body=Hello');
    ok('openOutlook copies To, Subject, body', copied === 'To: ' + PII[1] + '\nSubject: Update on your kit\n\nHello');

    copied = null;
    win.location.href = '';
    await U.openOutlook({ email: PII[1] });
    ok('openOutlook email-only copies just the address', copied === PII[1]);

    let opened = [];
    win.ResourceHub = { openTab: (id) => { opened.push(id); return true; } };
    win.location.href = '';
    const r2 = await U.openOutlook({ email: PII[1], subject: 'S', body: 'B' });
    ok('openOutlook uses ResourceHub outlook tab', r2 === 'resource-hub' && opened.join() === 'outlook');
    ok('openOutlook leaves location alone when tab opens', win.location.href === '');

    win.ResourceHub = { openTab: () => false };
    win.location.href = '';
    const r3 = await U.openOutlook({ email: PII[1] });
    ok('openOutlook falls back when outlook tab is disabled', r3 === 'mailto' && win.location.href.indexOf('mailto:pat%40example.invalid') === 0);
    delete win.ResourceHub;

    // ── notice copy ──
    copied = null;
    const kitId = KIT_ID;
    const okNotice = await U.copyNotice('results', { caseNumber: 'SYN-100', evidenceId: kitId });
    ok('copyNotice copies subject then body', okNotice === true && copied.indexOf('Update on your evidence kit') === 0 && copied.indexOf('\n\n') > 0);

    // ── delegated click ──
    copied = null;
    const el = { getAttribute: (k) => ({ 'data-sak-action': 'copy-email', 'data-sak-email': PII[1] })[k] || null };
    U._onDocClick({ target: { closest: () => el } });
    await new Promise(r => setTimeout(r, 0));
    ok('delegated copy-email copies the address', copied === PII[1]);
    copied = null;
    U._onDocClick({ target: { closest: () => null } });
    await new Promise(r => setTimeout(r, 0));
    ok('delegated handler ignores clicks outside actions', copied === null);

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    if (fail) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exitCode = 1; });
