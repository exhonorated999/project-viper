/*
 * rap-sheet-parser — unit tests.
 *
 * Run: node modules\dmv\__tests__\rap-sheet-parser.test.js
 *
 * The fixtures are synthetic. Their LAYOUT follows the standard interstate
 * rap sheet: one printed from a records terminal (Nlets response, with the
 * terminal's page footers in the middle of the record), one with values
 * reported more than once, and one printed in capitals with wide columns,
 * aliases and a scars/marks/tattoos table. No name or number in them
 * belongs to anyone.
 */
const path = require('path');
const fs = require('fs');

const RAP = require(path.join(__dirname, '..', 'rap-sheet-parser.js'));
const FOX = require(path.join(__dirname, '..', 'co-openfox-parser.js'));
const TX = require(path.join(__dirname, '..', 'tx-dps-parser.js'));
const VEH = require(path.join(__dirname, '..', 'co-vehicle-parser.js'));

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (x !== undefined ? ' -> ' + JSON.stringify(x) : '')); } };
const FX = n => fs.readFileSync(path.join(__dirname, '..', 'fixtures', n), 'utf8').replace(/\r\n/g, '\n');

const NLETS = FX('rap-sheet-nlets.synthetic.txt');
const MULTI = FX('rap-sheet-multi.synthetic.txt');
const UPPER = FX('rap-sheet-upper.synthetic.txt');

/* ------------------------------------------------------------------ */
console.log('\n[recognising a rap sheet]');
ok('a terminal-printed record is recognised', RAP.detect(NLETS));
ok('a record with repeated values is recognised', RAP.detect(MULTI));
ok('a capitals, wide-column record is recognised', RAP.detect(UPPER));
ok('CRLF line ends are recognised', RAP.detect(NLETS.replace(/\n/g, '\r\n')));
ok('an empty page is not a rap sheet', !RAP.detect('') && !RAP.detect(null));
ok('the banner without an identification section is not enough',
    !RAP.detect('********************** CRIMINAL HISTORY RECORD ***********************\nnothing else'));
ok('a driver record is not a rap sheet', !RAP.detect([
    'Colorado Department of Revenue', 'OLN: 123456789 (CO)', 'DOB: 04/17/1982', 'Sex: F', 'Height: 504'].join('\n')));

console.log('\n[the other readers leave a rap sheet alone]');
[['Open Fox', FOX], ['Texas DPS', TX], ['Colorado vehicle', VEH]].forEach(([n, m]) => {
    ok(n + ' does not claim the terminal-printed record', !m.detect(NLETS));
    ok(n + ' does not claim the repeated-values record', !m.detect(MULTI));
    ok(n + ' does not claim the capitals record', !m.detect(UPPER));
});

/* ------------------------------------------------------------------ */
console.log('\n[a terminal-printed record]');
const a = RAP.parse(NLETS);
ok('it says it is a rap sheet', a.isRapSheet === true && a.format === 'rap-sheet');
ok('the name is kept exactly as printed', a.name === 'SAMPLE-TESTER, JORDAN Q', a.name);
ok('there are no aliases', Array.isArray(a.aliases) && a.aliases.length === 0, a.aliases);
ok('the date of birth is read', a.dob === '1990-01-15', a.dob);
ok('no second date of birth is invented', a.otherDobs.length === 0, a.otherDobs);
ok('sex is read', a.sex === 'Female', a.sex);
ok('race is read', a.race === 'White', a.race);
ok('height comes back in inches', a.height === '64', a.height);
ok('weight is the number without its date', a.weight === '131', a.weight);
ok('hair colour is read', a.hairColor === 'Blonde', a.hairColor);
ok('eye colour is read', a.eyeColor === 'Blue', a.eyeColor);
ok('the FBI number is read', a.fbiNumber === '123456AB7', a.fbiNumber);
ok('the state ID number is read', a.sid === 'GA9999999A', a.sid);
ok('the SID state comes from its prefix', a.sidState === 'GA', a.sidState);
ok('nothing after the identification section is read (height)', a.height !== '74');
ok('nothing after the identification section is read (DOB)', a.dob !== '1955-05-05');
ok('no SSN is invented', a.ssn === '' && a.ssns.length === 0, a.ssns);
ok('no address is invented', a.address === '' && a.addressCityStateZip === '');
ok('place of birth is not mistaken for a scar or mark', a.scarsMarksTattoos === '', a.scarsMarksTattoos);
const aCrlf = RAP.parse(NLETS.replace(/\n/g, '\r\n'));
ok('CRLF line ends give the same result', JSON.stringify(aCrlf) === JSON.stringify(a));

/* ------------------------------------------------------------------ */
console.log('\n[a record with values reported more than once]');
const b = RAP.parse(MULTI);
ok('the dated name loses its date', b.name === 'EXAMPLE, ROBIN WALLACE', b.name);
ok('(AKA) names become aliases', JSON.stringify(b.aliases) === JSON.stringify(['EXAMPLE, ROB', 'EXAMPLE, ROBIN WALLACE JR']), b.aliases);
ok('the FIRST date of birth is the one filled', b.dob === '1961-06-17', b.dob);
ok('the other date of birth is handed back, not dropped', JSON.stringify(b.otherDobs) === '["1962-07-16"]', b.otherDobs);
ok('the latest weight is kept ("168" is not a height)', b.weight === '168', b.weight);
ok('height is read', b.height === '70', b.height);
ok('the latest hair colour is kept', b.hairColor === 'Grey', b.hairColor);
ok('eye colour is read', b.eyeColor === 'Hazel', b.eyeColor);
ok('sex and race lose their dates', b.sex === 'Male' && b.race === 'White', [b.sex, b.race]);
ok('both SSNs are handed back, formatted', JSON.stringify(b.ssns) === '["111-11-1111","222-22-2222"]', b.ssns);
ok('the first SSN is the SSN', b.ssn === '111-11-1111', b.ssn);
ok('sex offender / DOC numbers are not read as FBI or SID', b.fbiNumber === '98765XY4' && b.sid === 'GA1111111E', [b.fbiNumber, b.sid]);
ok('miscellaneous information does not leak into any field',
    !/MSO|FELON/.test(JSON.stringify(b)), JSON.stringify(b));

/* ------------------------------------------------------------------ */
console.log('\n[a capitals, wide-column record]');
const c = RAP.parse(UPPER);
ok('the name is the first one not marked AKA', c.name === 'PLACEHOLDER, CASEY LEE', c.name);
ok('a first-name-only alias keeps its name, not its comma', c.aliases[0] === 'CJ', c.aliases);
ok('an alias that is just the name again is dropped', c.aliases.length === 2 && c.aliases[1] === 'PLACEHOLDER, CASEY LEE JR', c.aliases);
ok('FBI number is read', c.fbiNumber === '555555CC5', c.fbiNumber);
ok('an all-digit state ID number is read', c.sid === '7654321', c.sid);
ok('no SID state is guessed for an all-digit SID', c.sidState === '', c.sidState);
ok('SSN is read', c.ssn === '333-33-3333', c.ssn);
ok('capitals become title case', c.sex === 'Male' && c.race === 'Black' && c.hairColor === 'Black' && c.eyeColor === 'Brown', c);
ok('skin tone is read', c.skinTone === 'Unknown', c.skinTone);
ok('6\'00" is 72 inches', c.height === '72', c.height);
ok('weight is read', c.weight === '260', c.weight);
ok('the first date of birth is filled', c.dob === '1982-01-02', c.dob);
ok('the other two are handed back', JSON.stringify(c.otherDobs) === '["1982-01-12","1985-01-12"]', c.otherDobs);
ok('scars, marks and tattoos are read, header row left out',
    c.scarsMarksTattoos === 'TAT R ARM TATTOO, NAME; TAT L ARM TATTOO, STAR; SC L CHK', c.scarsMarksTattoos);

/* ------------------------------------------------------------------ */
console.log('\n[falling back to the request at the top]');
const noIds = NLETS.replace('FBI Number State Id Number \n123456AB7 GA9999999A\n', '');
const d = RAP.parse(noIds);
ok('(fixture) the identification numbers were removed', noIds.indexOf('123456AB7 GA9999999A') < 0);
ok('the FBI number comes from the request', d.fbiNumber === '123456AB7', d.fbiNumber);
ok('the SID comes from the request', d.sid === 'GA9999999A', d.sid);

const onlySummary = noIds.replace('FBI Number 123456AB7\n', '').replace('State Id Number GA9999999A ()\n', '');
const e = RAP.parse(onlySummary);
ok('the FBI number comes from the Summary line', e.fbiNumber === '123456AB7', e.fbiNumber);
ok('no SID is invented', e.sid === '' && e.sidState === '', [e.sid, e.sidState]);

const loneSid = NLETS.replace('123456AB7 GA9999999A\n', 'GA9999999A\n');
const f = RAP.parse(loneSid);
ok('a lone value that is the requested SID is the SID', f.sid === 'GA9999999A', f.sid);
ok('the FBI number still comes from the request', f.fbiNumber === '123456AB7', f.fbiNumber);

/* ------------------------------------------------------------------ */
console.log('\n[label / value pairs on one line]');
const inline = [
    '********************** CRIMINAL HISTORY RECORD ***********************',
    '*************************** IDENTIFICATION ***************************',
    'Subject Name(s)',
    'INLINE, TERRY',
    'Subject Description',
    'FBI Number 4444DD44',
    'State Id Number CO00012345',
    'Date of Birth 1975-03-04',
    'Sex Female',
    '************************** CRIMINAL HISTORY **************************'
].join('\n');
const g = RAP.parse(inline);
ok('inline FBI number', g.fbiNumber === '4444DD44', g.fbiNumber);
ok('inline SID with its state', g.sid === 'CO00012345' && g.sidState === 'CO', [g.sid, g.sidState]);
ok('inline date of birth', g.dob === '1975-03-04', g.dob);
ok('inline sex', g.sex === 'Female', g.sex);
ok('inline name', g.name === 'INLINE, TERRY', g.name);

/* ------------------------------------------------------------------ */
console.log('\n[helpers]');
ok('label row: Sex Offender Number is not Sex', JSON.stringify(RAP.labelRow('Sex Offender Number DOC Number')) === '["other","other"]');
ok('label row: wide spacing', JSON.stringify(RAP.labelRow('HAIR COLOR              EYE COLOR   ')) === '["hair","eye"]');
ok('label row: a value line is not a label row', RAP.labelRow('Male Black') === null);
ok('height 5\u201907\u201D (curly quotes)', RAP.parseHeight('5\u201907\u201D') === '67');
ok('height 600', RAP.parseHeight('600') === '72');
ok('height 168 is not a height', RAP.parseHeight('168') === '');
ok('date mm/dd/yyyy', RAP.parseDate('3/4/1975') === '1975-03-04');
ok('an all-zero SSN is no SSN', RAP.parseSsn('000000000') === '');
ok('every key is present on an empty parse', (function () {
    const z = RAP.parse('');
    return ['name', 'dob', 'sex', 'race', 'height', 'weight', 'hairColor', 'eyeColor', 'fbiNumber', 'sid', 'sidState', 'ssn', 'dlNumber']
        .every(k => z[k] === '') && Array.isArray(z.aliases) && Array.isArray(z.ssns) && Array.isArray(z.otherDobs);
})());

/* ------------------------------------------------------------------ */
console.log('\n[module shape]');
const src = fs.readFileSync(path.join(__dirname, '..', 'rap-sheet-parser.js'), 'utf8');
ok('it sets a global for the page and module.exports for tests',
    /root\.RapSheetParser = api/.test(src) && /module\.exports = api/.test(src));

console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
