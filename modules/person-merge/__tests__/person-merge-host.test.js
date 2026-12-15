/* Host wiring for "Merge with…" in case-detail-with-analytics.html:
 * the button/section on all four profiles, Move keeps noteUid, the merge
 * writes both tabs, relinks Case Notes, rolls back on a storage failure and
 * logs an allowlisted, name-free audit event. Synthetic data only. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
const PersonMerge = require('../person-merge.js');
const { EVENT_TYPES } = require('../../audit-log.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('PASS ' + msg); } else { fail++; console.log('FAIL ' + msg); } }
const count = (s, needle) => s.split(needle).length - 1;

// ---- static wiring ----
ok(html.includes('<script src="modules/person-merge/person-merge.js"></script>'), 'script tag present');
['suspects', 'victims', 'witnesses', 'involvedPersons'].forEach(r => {
    ok(html.includes("${_personMergeButton('" + r + "', index)}"), 'Merge button on ' + r);
    ok(html.includes("${_personMergedSection('" + r + "', index)}"), 'Merged Records section on ' + r);
});
ok(count(html, 'personMergedExtras(') === 5, 'PDF: helper + 4 person sections');
const vals = Object.values(EVENT_TYPES);
ok(vals.includes('person_merged'), 'EVENT_TYPES has person_merged');
ok(vals.includes('related_person_imported'), 'EVENT_TYPES has related_person_imported');
const rpi = html.slice(html.indexOf("audit('related_person_imported'"));
const rpiBody = rpi.slice(0, rpi.indexOf('});')).replace(/\/\/[^\n]*/g, '');
ok(!/\bname\s*:/.test(rpiBody), 'related_person_imported payload carries no name');
const pmAud = html.slice(html.indexOf("audit('person_merged'"));
const pmBody = pmAud.slice(0, pmAud.indexOf('});')).replace(/\/\/[^\n]*/g, '');
ok(pmBody.length > 0 && !/\bname\s*:/.test(pmBody), 'person_merged payload carries no name');

// ---- lift executeMovePerson + the merge block ----
const start = html.indexOf('        function executeMovePerson(');
const end = html.indexOf('// SUSPECTS TAB FUNCTIONALITY');
ok(start > 0 && end > start, 'lifted host block');
const block = html.slice(start, end);

const prelude = `
let suspects = [], victims = [], witnesses = [], involvedPersons = [], missingPersons = [];
let currentSuspectView = null, currentVictimView = null, currentWitnessView = null, currentInvolvedPersonView = null;
let caseNotes = [];
const _ld = (t) => JSON.parse(localStorage.getItem(t + '_' + currentCase.id) || '[]');
const _sv = (t, v) => localStorage.setItem(t + '_' + currentCase.id, JSON.stringify(v));
function loadSuspects() { suspects = _ld('suspects'); }
function loadVictims() { victims = _ld('victims'); }
function loadWitnesses() { witnesses = _ld('witnesses'); }
function loadInvolvedPersons() { involvedPersons = _ld('involvedPersons'); }
function saveSuspects() { _sv('suspects', suspects); }
function saveVictims() { _sv('victims', victims); }
function saveWitnesses() { _sv('witnesses', witnesses); }
function saveInvolvedPersons() { _sv('involvedPersons', involvedPersons); }
function _notePersonAccess(role) {
    switch (role) {
        case 'suspects': return { load: loadSuspects, save: saveSuspects, get: () => suspects };
        case 'victims': return { load: loadVictims, save: saveVictims, get: () => victims };
        case 'witnesses': return { load: loadWitnesses, save: saveWitnesses, get: () => witnesses };
        case 'involvedPersons': return { load: loadInvolvedPersons, save: saveInvolvedPersons, get: () => involvedPersons };
        default: return null;
    }
}
function _buildPersonRecordForTab(p, dest) { return { name: p.name, dob: p.dob, createdAt: 'x' }; }
function _notesForPersonUid(uid) { return caseNotes.filter(n => (n.assignedTo || []).some(a => a.uid === uid)); }
function _isLeWitness(w) { return !!(w && w.lawEnforcement); }
function _getNotes() { return caseNotes; }
`;
function makeEnv() {
    const store = new Map();
    const env = {
        toasts: [], audits: [], persistOk: true,
        localStorage: {
            getItem: k => store.has(k) ? store.get(k) : null,
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k)
        },
        store
    };
    const el = () => ({ remove() {}, set innerHTML(v) { env.lastHtml = v; }, get innerHTML() { return env.lastHtml; } });
    const sandbox = {
        console, JSON, Date, Math, Object, Array, String, Error,
        localStorage: env.localStorage,
        currentCase: { id: 'C1', caseNumber: 'T-0001' },
        PersonMerge,
        window: { PersonMerge, CaseLink: { invalidateIndex() { env.invalidated = (env.invalidated || 0) + 1; } } },
        document: {
            querySelector: () => null, querySelectorAll: () => [],
            getElementById: () => null, createElement: el, body: { appendChild() {} }
        },
        _esc: s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
        viperToast: (m, t) => env.toasts.push([t, m]),
        viperConfirm: async () => true,
        audit: (e, d) => env.audits.push([e, d]),
        renderTabs() {}, renderTabContent() {}, ensureCaseModule() {}, _touchCaseActivity() {},
        _noteApplyTitle(n, t) { n.title = t; },
        _persistCaseNotes: () => env.persistOk,
        _viewSuspectDocPopup() {}
    };
    vm.createContext(sandbox);
    vm.runInContext(prelude + block + '\n;this.__h = { executeMovePerson, _pmPick, _applyPersonMerge, _pmSwap, _pmChoose, _personMergeButton, loadAll: _pmLists, get notes() { return caseNotes; }, set notes(v) { caseNotes = v; }, get state() { return _pmState; } };', sandbox);
    env.h = sandbox.__h;
    env.get = t => JSON.parse(store.get(t + '_C1') || '[]');
    env.set = (t, v) => store.set(t + '_C1', JSON.stringify(v));
    return env;
}

// Move keeps noteUid + merge extras
{
    const e = makeEnv();
    e.set('victims', [{ name: 'Test Person', dob: '2000-01-01', noteUid: 'pAAA', rmsKey: 'k1', otherAddresses: [{ address: '1 Test St' }] }]);
    e.h.loadAll();
    e.h.executeMovePerson('victims', 0, 'witnesses');
    const w = e.get('witnesses')[0] || {};
    ok(e.get('victims').length === 0, 'move: removed from source');
    ok(w.noteUid === 'pAAA', 'move: noteUid travels');
    ok(w.rmsKey === 'k1', 'move: rmsKey travels');
    ok(Array.isArray(w.otherAddresses) && w.otherAddresses.length === 1, 'move: merge extras travel');
}

// Cross-tab merge: suspect keeps, victim folded in
{
    const e = makeEnv();
    e.set('suspects', [{ name: 'Sample Person', dob: '1990-02-03', noteUid: 'pKEEP' }]);
    e.set('victims', [{ name: 'Sample Person', dob: '1990-02-03', noteUid: 'pDUP', dlNumber: 'D123', address: '9 Fake Rd', phone: '555-0100' }]);
    e.h.notes = [{ id: 1, contentHtml: '<p>x</p>', assignedTo: [{ uid: 'pDUP', role: 'victims', name: 'Sample Person' }] }];
    e.h._pmPick('suspects', 0, 'victims', 0);
    ok(!!e.h.state, 'pick: state set');
    e.h._applyPersonMerge();
    const s = e.get('suspects');
    ok(s.length === 1 && e.get('victims').length === 0, 'merge: dup deleted, keeper stays');
    ok(s[0].dlNumber === 'D123' && s[0].address === '9 Fake Rd', 'merge: blanks filled');
    ok(s[0].noteUid === 'pKEEP', 'merge: keeper uid kept');
    ok((s[0].identifiers || []).some(i => i.type === 'phone'), 'merge: suspect gets phone as identifier');
    ok(Array.isArray(s[0].mergeHistory) && s[0].mergeHistory.length === 1, 'merge: history entry');
    ok(e.h.notes[0].assignedTo[0].uid === 'pKEEP' && e.h.notes[0].assignedTo[0].role === 'suspects', 'merge: note relinked');
    const a = e.audits.find(x => x[0] === 'person_merged');
    ok(!!a && a[1].notes_relinked === 1 && a[1].kept_role === 'suspects', 'merge: audit logged');
    ok(a && !JSON.stringify(a[1]).includes('Sample Person'), 'merge: audit has no name');
    ok(e.invalidated > 0, 'merge: CaseLink index invalidated');
}

// Same-tab merge, dup before keeper → keeper index shifts; unkept → Case Note for suspects
{
    const e = makeEnv();
    e.set('suspects', [{ name: 'Dup One', dob: '1980-01-01', height: '5-10' }, { name: 'Dup One', dob: '1980-01-01', height: '6-01' }]);
    e.h._pmPick('suspects', 1, 'suspects', 0);
    e.h._applyPersonMerge();
    const s = e.get('suspects');
    ok(s.length === 1 && s[0].height === '6-01', 'same-tab: keeper wins conflict by default');
    ok(e.h.notes.length === 1 && /Merged/.test(e.h.notes[0].title || ''), 'same-tab: Case Note for unkept value');
    ok(!!s[0].noteUid && e.h.notes[0].assignedTo[0].uid === s[0].noteUid, 'same-tab: Case Note assigned to keeper');
}

// Stale preview aborts
{
    const e = makeEnv();
    e.set('witnesses', [{ name: 'W A' }, { name: 'W A', phone: '555-0101' }]);
    e.h._pmPick('witnesses', 0, 'witnesses', 1);
    e.set('witnesses', [{ name: 'W A', dob: '2001-01-01' }, { name: 'W A', phone: '555-0101' }]);
    e.h._applyPersonMerge();
    ok(e.get('witnesses').length === 2, 'stale: nothing merged');
    ok(e.toasts.some(t => t[0] === 'error'), 'stale: error toast');
}

// Notes storage full → full rollback
{
    const e = makeEnv();
    e.set('witnesses', [{ name: 'W B', noteUid: 'pK' }]);
    e.set('involvedPersons', [{ name: 'W B', noteUid: 'pD', dob: '1999-09-09' }]);
    e.h.notes = [{ id: 2, assignedTo: [{ uid: 'pD', role: 'involvedPersons', name: 'W B' }] }];
    e.persistOk = false;
    e.h._pmPick('witnesses', 0, 'involvedPersons', 0);
    e.h._applyPersonMerge();
    ok(e.get('witnesses').length === 1 && !e.get('witnesses')[0].dob, 'rollback: keeper restored');
    ok(e.get('involvedPersons').length === 1, 'rollback: dup restored');
    ok(e.h.notes[0].assignedTo[0].uid === 'pD', 'rollback: note link restored');
    ok(!e.audits.some(x => x[0] === 'person_merged'), 'rollback: no audit');
}

// LE witnesses get no button
{
    const e = makeEnv();
    e.set('witnesses', [{ name: 'Officer', lawEnforcement: true }, { name: 'Civilian' }]);
    e.h.loadAll();
    ok(e.h._personMergeButton('witnesses', 0) === '', 'LE witness: no Merge button');
    ok(/Merge with/.test(e.h._personMergeButton('witnesses', 1)), 'civilian witness: Merge button');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
