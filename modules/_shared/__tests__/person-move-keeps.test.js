/**
 * "Move to…" keeps everything on a person's record.
 *
 * A move deletes the old record, so a field the new page has no box for used
 * to be lost: a victim's injuries and photos, a witness's statement, a
 * suspect's firearms and criminal history, anyone's vehicles.
 *
 * Runs the real move code pulled out of the shipping page. Synthetic data.
 *   node modules\_shared\__tests__\person-move-keeps.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const PAGE = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8')
    .replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function check(label, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + label); }
    else { fail++; console.log('  FAIL ' + label + (detail !== undefined ? '  -> ' + detail : '')); }
}
function fnSource(name) {
    let start = PAGE.indexOf('\n        function ' + name + '(');
    if (start < 0) start = PAGE.indexOf('\n        async function ' + name + '(');
    if (start < 0) throw new Error('not found: ' + name);
    const eol = PAGE.indexOf('\n', start + 1);
    const line = PAGE.slice(start + 1, eol);
    if (/\}\s*$/.test(line)) return line + '\n';
    return PAGE.slice(start + 1, PAGE.indexOf('\n        }\n', start) + 11);
}

const TABS = { suspects: 'Suspects', victims: 'Victims', witnesses: 'Witnesses', involvedPersons: 'InvolvedPersons' };
const NAMES = Object.keys(TABS);

function env() {
    const store = {};
    const e = { store, toasts: [], failKey: null, confirm: true, opened: [] };
    const box = {
        console: { log() {}, warn() {}, error() {} },
        currentCase: { id: 'C1', caseNumber: 'T-1' },
        isEditingInline: false,
        localStorage: {
            getItem: k => (k in store ? store[k] : null),
            setItem: (k, v) => {
                if (e.failKey === k) { e.failKey = null; throw new Error('QuotaExceededError'); }
                store[k] = String(v);
            },
            removeItem: k => { delete store[k]; },
        },
        document: { querySelector: () => null },
        viperToast: (m, t) => e.toasts.push([t, m]),
        viperConfirm: async () => e.confirm,
        renderTabs() {}, renderTabContent() {}, ensureCaseModule() {}, _pmSetView() {},
        formatDate: d => 'D:' + d,
        viewPhotoModal: (u, d) => e.opened.push(['photo', u, d]),
        _viewSuspectDocPopup: d => e.opened.push(['doc', d.fileName]),
    };
    vm.createContext(box);
    vm.runInContext(
        NAMES.map(t => `let ${t} = [];
function load${TABS[t]}() { ${t} = JSON.parse(localStorage.getItem('${t}_' + currentCase.id) || '[]'); }
function save${TABS[t]}() { localStorage.setItem('${t}_' + currentCase.id, JSON.stringify(${t})); }`).join('\n') + `
let missingPersons = []; function loadMissingPersons() {} function saveMissingPersons() {}
` + ['_esc', '_isLeWitness', '_plateDisplay', '_notePersonAccess', '_suspectIdentifiersFrom', '_buildPersonRecordForTab',
        'executeMovePerson', '_keepOnMove', '_personKeptItems', '_personKeptSection', '_personKeptRemove',
        '_personKeptPhoto', '_personKeptDoc'].map(fnSource).join('\n'), box);
    e.box = box;
    e.get = t => JSON.parse(store[t + '_C1'] || '[]');
    e.set = (t, list) => { store[t + '_C1'] = JSON.stringify(list); box['load' + TABS[t]](); };
    e.move = (from, to, i) => { box.executeMovePerson(from, i || 0, to); const l = e.get(to); return l[l.length - 1]; };
    e.items = (rec, role) => box._personKeptItems(rec, role).map(d => d.f);
    return e;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const VICTIM = {
    name: 'Test Victim', dob: '1990-01-01', phone: '555-010-0001', injuryDescription: 'Bruised arm',
    injuryPhotos: [{ url: 'data:image/png;base64,AA', description: 'Arm' }],
    propertyDescription: 'Broken window', propertyPhotos: [{ url: 'data:image/png;base64,BB', description: '' }],
    vehicles: [{ makeModel: 'Test Sedan', color: 'Blue', plateNumber: 'TEST1', plateState: 'CO' }], noteUid: 'pV',
};
const SUSPECT = {
    name: 'Test Suspect', firearms: [{ makeModel: 'Test Pistol', calibre: '9mm', serialNumber: 'SN1' }],
    criminalHistory: [{ date: '2020-01-01', offense: 'Test offense', caseNumber: 'X1', sentence: 'Test', notes: 'n' }],
    rapSheet: { fileName: 'rap.pdf', data: 'x' }, firearmsDoc: { fileName: 'guns.pdf', data: 'y' },
    vehicles: [{ makeModel: 'Test Truck' }], identifiers: [{ type: 'phone', value: '555-010-0009' }],
    arrested: true, arrestDate: '2021-02-03', handsOnOffender: true,
};

console.log('What each move used to lose');
['suspects', 'witnesses', 'involvedPersons'].forEach(to => {
    const e = env(); e.set('victims', [VICTIM]);
    const r = e.move('victims', to);
    check('victims -> ' + to + ': taken off the old list', e.get('victims').length === 0 && e.get(to).length === 1);
    ['injuryDescription', 'injuryPhotos', 'propertyDescription', 'propertyPhotos', 'vehicles', 'noteUid'].forEach(f =>
        check('victims -> ' + to + ': ' + f, same(r[f], VICTIM[f]), JSON.stringify(r[f])));
    const it = e.items(r, to);
    check('victims -> ' + to + ': injuries and property shown under Other Details',
        ['injuryDescription', 'injuryPhotos', 'propertyDescription', 'propertyPhotos'].every(f => it.includes(f)));
    check('victims -> ' + to + ': vehicles listed there only when the page has no vehicle box',
        it.includes('vehicles') === (to === 'witnesses'));
    const back = e.move(to, 'victims');
    check('victims -> ' + to + ' -> victims: injuries and property back in their boxes',
        ['injuryDescription', 'injuryPhotos', 'propertyDescription', 'propertyPhotos', 'vehicles', 'noteUid'].every(f => same(back[f], VICTIM[f])) &&
        !e.items(back, 'victims').some(f => /injury|property|vehicles/.test(f)));
});
['victims', 'witnesses', 'involvedPersons'].forEach(to => {
    const e = env(); e.set('suspects', [SUSPECT]);
    const r = e.move('suspects', to);
    const F = ['firearms', 'criminalHistory', 'rapSheet', 'firearmsDoc', 'vehicles', 'arrested', 'arrestDate', 'handsOnOffender'];
    F.forEach(f => check('suspects -> ' + to + ': ' + f, same(r[f], SUSPECT[f]), JSON.stringify(r[f])));
    const it = e.items(r, to);
    check('suspects -> ' + to + ': shown under Other Details',
        ['firearms', 'criminalHistory', 'rapSheet', 'firearmsDoc', 'arrested', 'handsOnOffender'].every(f => it.includes(f)));
    const back = e.move(to, 'suspects');
    check('suspects -> ' + to + ' -> suspects: all back', F.concat('identifiers').every(f => same(back[f], SUSPECT[f])));
    check('suspects -> ' + to + ' -> suspects: nothing left under Other Details', e.items(back, 'suspects').length === 0, e.items(back, 'suspects').join());
});

console.log('Statement and notes');
{
    const e = env(); e.set('witnesses', [{ name: 'W', statement: 'Saw a blue car' }]);
    const r = e.move('witnesses', 'suspects');
    check('witness -> suspects: statement kept and shown', r.statement === 'Saw a blue car' && e.items(r, 'suspects').includes('statement'));
    check('witness -> suspects -> witnesses: statement back', e.move('suspects', 'witnesses').statement === 'Saw a blue car');
}
{
    const e = env(); e.set('involvedPersons', [{ name: 'I', notes: 'Neighbour', role: 'Reporting party', rmsRole: 'OTHER', relationship: 'Friend' }]);
    const r = e.move('involvedPersons', 'suspects');
    check('involved -> suspects: notes, role and relationship kept and shown', r.notes === 'Neighbour' && r.role === 'Reporting party' &&
        ['notes', 'role', 'relationship'].every(f => e.items(r, 'suspects').includes(f)));
    const back = e.move('suspects', 'involvedPersons');
    check('involved -> suspects -> involved: typed role wins over the RMS role',
        back.role === 'Reporting party' && back.rmsRole === 'OTHER' && back.notes === 'Neighbour');
}
{
    const e = env(); e.set('witnesses', [{ name: 'W', statement: 'Only text' }]);
    const r = e.move('witnesses', 'involvedPersons');
    check('witness -> involved: statement becomes the notes, not repeated', r.notes === 'Only text' && !r.statement && e.items(r, 'involvedPersons').length === 0);
}
{
    const e = env(); e.set('suspects', [{ name: 'S', statement: 'AAA', notes: 'BBB' }]);
    const r = e.move('suspects', 'witnesses');
    check('both a statement and notes: joined in the one box', r.statement === 'Statement:\nAAA\n\nNotes:\nBBB', r.statement);
    const r2 = e.move('witnesses', 'involvedPersons');
    check('moving on does not join them twice', r2.notes === 'Statement:\nAAA\n\nNotes:\nBBB', r2.notes);
}

console.log('Law-enforcement witness');
{
    const e = env();
    e.set('witnesses', [{ name: 'Test Officer', lawEnforcement: true, badgeNumber: 'B1', agency: 'Example PD', testimony: 'Scene' }]);
    const r = e.move('witnesses', 'victims');
    check('officer moved out: not flagged as an LE witness there', !r.lawEnforcement && r.wasLeWitness === true);
    check('officer moved out: badge and agency shown', ['badgeNumber', 'agency', 'testimony'].every(f => e.items(r, 'victims').includes(f)));
    const back = e.move('victims', 'witnesses');
    check('officer moved back: flag, badge and agency restored',
        back.lawEnforcement === true && back.badgeNumber === 'B1' && back.agency === 'Example PD' && !back.wasLeWitness);
}

console.log('A save that fails');
['witnesses_C1', 'victims_C1'].forEach(k => {
    const e = env();
    e.set('victims', [VICTIM, { name: 'Second' }]); e.set('witnesses', [{ name: 'Already here' }]);
    const before = JSON.stringify([e.get('victims'), e.get('witnesses')]);
    e.failKey = k;
    e.move('victims', 'witnesses');
    check(k + ' fails: both lists as they were', JSON.stringify([e.get('victims'), e.get('witnesses')]) === before);
    check(k + ' fails: in memory too', vm.runInContext('victims.length === 2 && witnesses.length === 1', e.box));
    check(k + ' fails: says so, no success message', e.toasts.length === 1 && e.toasts[0][0] === 'error');
});
{
    const e = env(); e.set('victims', [VICTIM]);
    e.failKey = 'suspects_C1';
    e.move('victims', 'suspects');
    check('destination list did not exist: still does not', !('suspects_C1' in e.store) && e.get('victims').length === 1);
}

console.log('Copying from a related case is not a move');
{
    const b = env().box._buildPersonRecordForTab;
    const v = b(VICTIM, 'victims', 'victims');
    check('injuries and property are not copied', !v.injuryDescription && !v.injuryPhotos.length && !v.propertyDescription && !v.propertyPhotos.length);
    check('injuries do not reach a suspect copy either', !('injuryDescription' in b(VICTIM, 'suspects', 'victims')));
    check('only the move calls the carry-over', PAGE.split('_keepOnMove(').length - 1 === 2);
}

console.log('Other Details card');
{
    const e = env();
    e.set('suspects', [{ name: 'Plain', firearms: [], notes: '  ' }]);
    check('nothing to show gives no card', e.box._personKeptSection('suspects', 0) === '');
    check('missing person gives no card', e.box._personKeptSection('suspects', 9) === '');
    const X = '<img src=x onerror=1>"\'';
    e.set('witnesses', [{ name: 'W', injuryDescription: X, injuryPhotos: [{ url: 'data:x"' + X, description: X }],
        vehicles: [{ makeModel: X, plateNumber: X }], firearms: [{ makeModel: X }], criminalHistory: [{ offense: X }], rapSheet: { fileName: X } }]);
    const h = e.box._personKeptSection('witnesses', 0);
    check('card is drawn', h.includes('data-person-kept') && h.includes('Injury description') && h.includes('Rap sheet'));
    check('everything typed is escaped', !h.includes('<img src=x'));
    e.box.isEditingInline = true;
    check('no Remove buttons while editing', !e.box._personKeptSection('witnesses', 0).includes('_personKeptRemove'));
    e.box.isEditingInline = false;
    e.box._personKeptDoc('witnesses', 0, 'rapSheet');
    check('document opens', e.opened.some(o => o[0] === 'doc'));
    ['suspects', 'victims', 'witnesses', 'involvedPersons'].forEach(r =>
        check('card is on the ' + r + ' page', PAGE.includes("${_personKeptSection('" + r + "', index)}")));
}

(async () => {
    const e = env();
    e.set('victims', [{ name: 'V', firearms: [{ makeModel: 'A' }, { makeModel: 'B' }], arrested: true, arrestDate: '2021-01-01', injuryDescription: 'keep' }]);
    e.confirm = false;
    await e.box._personKeptRemove('victims', 0, 'firearms', 0);
    check('Remove: cancel changes nothing', e.get('victims')[0].firearms.length === 2);
    e.confirm = true;
    await e.box._personKeptRemove('victims', 0, 'firearms', 0);
    check('Remove: only the chosen one', same(e.get('victims')[0].firearms, [{ makeModel: 'B' }]));
    await e.box._personKeptRemove('victims', 0, 'arrested');
    check('Remove: arrest takes its date', !('arrested' in e.get('victims')[0]) && !('arrestDate' in e.get('victims')[0]));
    await e.box._personKeptRemove('victims', 0, 'injuryDescription');
    check('Remove: cannot touch a field the page has a box for', e.get('victims')[0].injuryDescription === 'keep');

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
