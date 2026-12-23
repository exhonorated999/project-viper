/**
 * "Move to…" keeps a person's phone numbers and e-mails.
 *
 * A suspect has no phone / e-mail boxes, so a victim, witness or involved
 * person moved to Suspects used to lose theirs. They now become identifiers.
 *
 * Runs the real move code pulled out of the shipping page. Run:
 *   node modules\_shared\__tests__\person-move-contacts.test.js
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
    else { fail++; console.log('  FAIL ' + label + (detail ? '  -> ' + detail : '')); }
}
function fnSource(name) {
    const start = PAGE.indexOf('\n        function ' + name + '(');
    if (start < 0) throw new Error('not found: ' + name);
    return PAGE.slice(start + 1, PAGE.indexOf('\n        }\n', start) + 10);
}

const TABS = { suspects: 'Suspect', victims: 'Victim', witnesses: 'Witness', involvedPersons: 'InvolvedPerson' };
const PLURAL = { suspects: 'Suspects', victims: 'Victims', witnesses: 'Witnesses', involvedPersons: 'InvolvedPersons' };
const box = { document: { querySelector: () => null }, viperToast() {}, renderTabs() {}, renderTabContent() {}, ensureCaseModule() {},
    _pmSetView() {}, _esc: s => String(s), currentCase: { id: 'C1' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
vm.createContext(box);
vm.runInContext(
    Object.keys(TABS).map(t =>
        `var ${t} = []; var current${TABS[t]}View = null; function load${PLURAL[t]}(){} function save${PLURAL[t]}(){}`).join('\n') + '\n' +
    ['_notePersonAccess', '_suspectIdentifiersFrom', '_buildPersonRecordForTab', 'executeMovePerson', '_keepOnMove'].map(fnSource).join('\n'), box);

function move(from, to, rec) {
    Object.keys(TABS).forEach(t => { box[t] = []; });
    box[from].push(rec);
    box.executeMovePerson(from, 0, to);
    return { rec: box[to][0], left: box[from].length };
}
const vals = (rec, type) => rec.identifiers.filter(i => i.type === type).map(i => i.value).join();

['victims', 'witnesses', 'involvedPersons'].forEach(from => {
    const src = { name: 'Test Person', phone: '555-010-0001', phone2: '555-010-0002',
        email: 'a@example.com', email2: 'b@example.com', identifiers: [{ type: 'username', value: 'tester' }] };
    const srcIdents = src.identifiers;
    const r = move(from, 'suspects', src);
    check(from + ' -> suspects: moved', r.left === 0 && r.rec.name === 'Test Person');
    check(from + ' -> suspects: both phones kept', vals(r.rec, 'phone') === '555-010-0001,555-010-0002', vals(r.rec, 'phone'));
    check(from + ' -> suspects: both e-mails kept', vals(r.rec, 'email') === 'a@example.com,b@example.com');
    check(from + ' -> suspects: existing identifiers kept first', r.rec.identifiers[0].value === 'tester');
    check(from + ' -> suspects: source list not altered', srcIdents.length === 1);
});

{
    const { rec } = move('victims', 'suspects', { phone: '(555) 010-0001', phone2: '1-555-010-0001', email: 'A@Example.com',
        identifiers: [{ type: 'phone', value: '5550100001', carrier: 'X' }, { type: 'email', value: 'a@example.com' }] });
    check('values already under Identifiers are not repeated', rec.identifiers.length === 2 && rec.identifiers[0].carrier === 'X');
}
check('no contact details gives an empty list', move('witnesses', 'suspects', { name: 'X' }).rec.identifiers.length === 0);
{
    const back = move('suspects', 'victims', { identifiers: [{ type: 'phone', value: '555-010-0003' }] }).rec;
    check('suspect -> victims: identifiers travel', vals(back, 'phone') === '555-010-0003');
    const vw = move('victims', 'witnesses', { phone: '555-010-0004', phone2: '555-010-0005', email: 'c@example.com', email2: 'd@example.com' }).rec;
    check('victims -> witnesses: contact boxes unchanged',
        vw.phone === '555-010-0004' && vw.phone2 === '555-010-0005' && vw.email === 'c@example.com' && vw.email2 === 'd@example.com' && !vw.identifiers);
}

// Copying from a related case uses the same builder.
const build = box._buildPersonRecordForTab;
check('related-case missing person -> suspect keeps cell and home',
    vals(build({ cellPhone: '555-010-0006', homePhone: '555-010-0007' }, 'suspects', 'missingpersons'), 'phone') === '555-010-0006,555-010-0007');
check('suspect -> suspect copy does not revive a number removed from Identifiers',
    build({ phone: '555-010-0008', identifiers: [] }, 'suspects', 'suspects').identifiers.length === 0);
check('related-case import passes the source role',
    PAGE.includes('_buildPersonRecordForTab(source, destTab, _CL_ROLE_TO_TAB[sp.theirRole])'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
