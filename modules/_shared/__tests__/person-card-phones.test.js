/**
 * Every person card in a case lists that person's phone numbers, so a call
 * can be made without opening the record.
 *
 * Runs the real card renderers pulled out of the shipping page. Run:
 *   node modules\_shared\__tests__\person-card-phones.test.js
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

/** Source of a page function: from its header to its closing brace line. */
function fnSource(name) {
    const start = PAGE.indexOf('\n        function ' + name + '(');
    if (start < 0) throw new Error('not found: ' + name);
    const firstEol = PAGE.indexOf('\n', start + 1);
    const firstLine = PAGE.slice(start + 1, firstEol);
    if (/\}\s*$/.test(firstLine)) return firstLine;
    return PAGE.slice(start + 1, PAGE.indexOf('\n        }\n', start) + 10);
}

const CARDS = ['renderSuspectCard', 'renderVictimCard', 'renderWitnessCard',
    'renderInvolvedPersonCard', 'renderMissingPersonCard'];
const box = {};
vm.createContext(box);
vm.runInContext(
    'const _S = "src";\n' +
    'function _provAccent(){return "";} function _provChip(){return "";}\n' +
    'function _unverifiedNameChip(){return "";} function formatDate(d){return d;}\n' +
    'function _isLeWitness(){return false;}\n' +
    PAGE.match(/const PERSON_CARD_PHONE_MAX = \d+;/)[0] + '\n' +
    ['_esc', '_personCardPhoneList', '_personCardPhones'].concat(CARDS).map(fnSource).join('\n') + '\n' +
    'this.api = { ' + CARDS.join(', ') + ', list: _personCardPhoneList };', box);
const api = box.api;
const lines = (html) => (html.match(/data-card-phone>[^<]*/g) || []).map(s => s.slice('data-card-phone>'.length));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const ph = (value) => ({ type: 'phone', value });

const s = lines(api.renderSuspectCard({ name: 'S', identifiers: [ph('555-010-0001'), { type: 'email', value: 'a@example.com' }] }, 0));
check('suspect card shows the phone identifier only', same(s, ['Phone: 555-010-0001']), s.join());
check('suspect card ignores a phone field its page does not show',
    lines(api.renderSuspectCard({ phone: '555-010-0009', identifiers: [] }, 0)).length === 0);

[['victim', 'renderVictimCard'], ['witness', 'renderWitnessCard'], ['involved person', 'renderInvolvedPersonCard']].forEach(([who, fn]) => {
    const got = lines(api[fn]({ phone: '555-010-0002', phone2: '555-010-0003', identifiers: [ph('555-010-0004')] }, 0));
    check(who + ' card shows primary, secondary and identifier phones',
        same(got, ['Phone: 555-010-0002', 'Phone: 555-010-0003', 'Phone: 555-010-0004']), got.join());
});

const m = lines(api.renderMissingPersonCard({ cellPhone: '555-010-0005', homePhone: '555-010-0006' }, 0));
check('missing person card shows cell and home', same(m, ['Cell: 555-010-0005', 'Home: 555-010-0006']), m.join());

CARDS.forEach(fn => {
    const html = api[fn]({ name: 'X', employerPhone: '555-010-0007' }, 0);
    check(fn + ': no number, no phone line', lines(html).length === 0 && !html.includes('555-010-0007'));
});

check('same number in two formats is listed once',
    api.list({ phone: '(555) 010-0008', phone2: '+1 555-010-0008', identifiers: [ph('5550100008')] }, 'victim').length === 1);
check('joined numbers are split', api.list({ phone: '555-010-0001; 555-010-0002' }, 'victim').length === 2);
check('bad identifiers do not throw', api.list({ identifiers: [null, { type: 'phone' }] }, 'suspect').length === 0);

const many = api.renderSuspectCard({ identifiers: [1, 2, 3, 4, 5].map(n => ph('555-010-000' + n)) }, 0);
check('long lists stop at three and say how many more', lines(many).length === 3 && many.includes('+2 more numbers'));
check('phone text is escaped', !api.renderVictimCard({ phone: '<b>1</b>' }, 0).includes('<b>1'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
