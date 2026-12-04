/*
 * DMV printout dispatch — unit tests.
 *
 * Run: node modules\dmv\__tests__\dmv-dispatch.test.js
 *
 * WHY THIS EXISTS. The Texas reader is a module, but the decision to USE it
 * lives in the page, in parseDmvText().  A reader that works perfectly and
 * is never reached looks exactly like a reader that is broken.  This test
 * lifts the real dispatch out of case-detail-with-analytics.html — it does
 * not copy it — and drives it with a Texas printout, a California CAL-PHOTO
 * record and a Colorado DOR record, so that wiring Texas in cannot quietly
 * change what the other two states already do.
 */
const path = require('path');
const fs = require('fs');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const TX = require(path.join(__dirname, '..', 'tx-dps-parser.js'));
const FOX = require(path.join(__dirname, '..', 'co-openfox-parser.js'));
const RAP = require(path.join(__dirname, '..', 'rap-sheet-parser.js'));

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  PASS  ' + n); } else { fail++; console.log('  FAIL  ' + n + (x !== undefined ? ' -> ' + JSON.stringify(x) : '')); } };

// The page is CRLF on disk; normalise before matching any source anchor.
const PAGE = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8')
    .replace(/\r\n/g, '\n');

function lift(startAnchor, endAnchor, what) {
    const a = PAGE.indexOf(startAnchor);
    if (a < 0) throw new Error('could not find the start of ' + what + ' in the page');
    const b = PAGE.indexOf(endAnchor, a);
    if (b < 0) throw new Error('could not find the end of ' + what + ' in the page');
    return PAGE.slice(a, b);
}

const DMV_BLOCK = lift('const DMV_COLOR_MAP = {', 'async function importDmvPrintout(', 'the DMV printout readers');

const sandbox = {
    console, Math, JSON, parseInt, parseFloat, String, RegExp, Object, Array, Date, isNaN,
    TxDpsParser: TX,
    CoOpenFoxParser: FOX,
    RapSheetParser: RAP,
    showToast: function () {},
    _viewSuspectDocPopup: function () {}
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(DMV_BLOCK, sandbox);

const parseDmvText = sandbox.parseDmvText;
const detectDmvState = sandbox.detectDmvState;

ok('the page still defines parseDmvText', typeof parseDmvText === 'function');
ok('the page still defines detectDmvState', typeof detectDmvState === 'function');

/* ------------------------------------------------------------------ */
console.log('\n[a Texas printout reaches the Texas reader]');

const TXDOC = fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'tx-dps-printout.synthetic.txt'), 'utf8');

const t = parseDmvText(TXDOC);
ok('the name comes back whole', t.name === 'MARGARET OLIVE FENWICK', t.name);
ok('the name is not three lines of the page run together', !/\n/.test(t.name), t.name);
ok('the license number is the number, not the word "Number"', t.dlNumber === '41238876', t.dlNumber);
ok('the date of birth is read', t.dob === '1982-04-17', t.dob);
ok('the street line is separated from the city line',
    t.address === '1600 SAMPLEWOOD LN' && t.addressCityStateZip === 'CLEBURNE, TX 76099', t);
ok('height comes back in inches', t.height === '60', t.height);
ok('eye colour is tidied', t.eyeColor === 'Hazel', t.eyeColor);
ok('race is read', t.race === 'WHITE', t.race);
ok('the state is reported as Texas', detectDmvState(TXDOC) === 'TX', detectDmvState(TXDOC));
ok('enough was read for the host to offer the import', !!(t.name || t.dlNumber || t.dob));

/* ------------------------------------------------------------------ */
console.log('\n[California is untouched]');

const CAL = [
    'CAL-PHOTO',
    'IMAGE RECORD FOR:',
    'FENWICK MARGARET O',
    'D6074798',
    'EXPIRES: 10/10/2026CLASS: FSEX: F',
    'HAIR: BLKEYES: BRNHEIGHT: 504WEIGHT: 220',
    'DATE OF BIRTH: 10/10/1980',
    'ADDRESS: 918 S TEAKWOOD AVE, BLOOMINGTON, CA 92316'
].join('\n');

const c = parseDmvText(CAL);
ok('a CAL-PHOTO record still reads its name', c.name === 'Margaret O Fenwick', c.name);
ok('a CAL-PHOTO record still reads its license number', c.dlNumber === 'D6074798', c.dlNumber);
ok('a CAL-PHOTO record still reports California', c.dlState === 'CA', c.dlState);
ok('a CAL-PHOTO record still reads its date of birth', c.dob === '1980-10-10', c.dob);
ok('a CAL-PHOTO record still reads its height', c.height === '64', c.height);
ok('a CAL-PHOTO record still reads its hair colour', c.hairColor === 'Black', c.hairColor);
ok('a CAL-PHOTO record still reads its eye colour', c.eyeColor === 'Brown', c.eyeColor);
ok('a CAL-PHOTO record still splits its address',
    c.address === '918 S TEAKWOOD AVE' && c.addressCityStateZip === 'BLOOMINGTON, CA 92316', c);
ok('California is still detected as California', detectDmvState(CAL) === 'CA', detectDmvState(CAL));

/* ------------------------------------------------------------------ */
console.log('\n[Colorado is untouched]');

const CO = [
    'Colorado Department of Revenue',
    'CO__LICENSE_CATEGORY: R',
    'OLN: 123456789 (CO)',
    'DOB: 04/17/1982',
    'Sex: F',
    'Height: 504',
    'Weight: 140',
    'Hair: BRN',
    'Eye: HAZ',
    'MARGARET O FENWICK',
    '1600 SAMPLEWOOD LN',
    'CLEBURNE, CO 80014'
].join('\n');

const co = parseDmvText(CO);
ok('a Colorado record still reads its license number', co.dlNumber === '123456789', co.dlNumber);
ok('a Colorado record still reads its issuing state', co.dlState === 'CO', co.dlState);
ok('a Colorado record still reads its date of birth', co.dob === '1982-04-17', co.dob);
ok('a Colorado record still reads its height', co.height === '64', co.height);
ok('a Colorado record still reads its hair colour', co.hairColor === 'Brown', co.hairColor);
ok('a Colorado record still reads its address', co.address === '1600 SAMPLEWOOD LN', co.address);
ok('Colorado is still detected as Colorado', detectDmvState(CO) === 'CO', detectDmvState(CO));

/* ------------------------------------------------------------------ */
console.log('\n[a Colorado Open Fox driver return reaches the Open Fox reader]');

const FOXDOC = fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'co-openfox-dl.synthetic.txt'), 'utf8');

const f = parseDmvText(FOXDOC);
ok('it went through the Open Fox reader', f.format === 'co-openfox', f.format);
ok('the license number is the number, not the page heading', f.dlNumber === '99-123-4567', f.dlNumber);
ok('the name is read', f.name === 'MARGARET OLIVE FENWICK', f.name);
ok('the date of birth is the record\'s, not the query\'s', f.dob === '1982-04-17', f.dob);
ok('the street line is separated from the city line',
    f.address === '1600 SAMPLEWOOD LN APT 4' && f.addressCityStateZip === 'WESTMINSTER, CO 80031-1234', f);
ok('height comes back in inches', f.height === '69', f.height);
ok('weight comes back as a bare number', f.weight === '180', f.weight);
ok('eye colour is tidied', f.eyeColor === 'Hazel', f.eyeColor);
ok('hair colour is tidied', f.hairColor === 'Brown', f.hairColor);
ok('the state is reported as Colorado', detectDmvState(FOXDOC) === 'CO', detectDmvState(FOXDOC));
ok('the record carries Colorado as the issuing state', f.dlState === 'CO', f.dlState);
ok('Open Fox does not claim a Texas printout', !FOX.detect(TXDOC));
ok('Open Fox does not claim a CAL-PHOTO record', !FOX.detect(CAL));
ok('Open Fox does not claim the older Colorado DOR record', !FOX.detect(CO));
ok('the older Colorado DOR record still reads through the old path', parseDmvText(CO).format === undefined);

/* ------------------------------------------------------------------ */
console.log('\n[the Texas check cannot swallow the other states]');

ok('Texas does not claim a CAL-PHOTO record', detectDmvState(CAL) !== 'TX');
ok('Texas does not claim a Colorado record', detectDmvState(CO) !== 'TX');
ok('an unrecognised printout still reports no state', detectDmvState('nothing useful here') === '');

/* ------------------------------------------------------------------ */
console.log('\n[the page survives the Texas module not loading]');

// A script tag can fail. When it does, Texas simply stops being recognised
// — every other printout must still import exactly as before.
const alt = {
    console, Math, JSON, parseInt, parseFloat, String, RegExp, Object, Array, Date, isNaN,
    showToast: function () {}, _viewSuspectDocPopup: function () {}
};
alt.window = alt;
alt.globalThis = alt;
vm.createContext(alt);
vm.runInContext(DMV_BLOCK, alt);

ok('detectDmvState does not throw without the Texas module',
    (function () { try { alt.detectDmvState(TXDOC); return true; } catch (e) { return false; } })());
ok('parseDmvText does not throw without the Texas module',
    (function () { try { alt.parseDmvText(TXDOC); return true; } catch (e) { return false; } })());
ok('California still works without the Texas module',
    alt.parseDmvText(CAL).dlNumber === 'D6074798');
ok('Colorado still works without the Texas module',
    alt.parseDmvText(CO).dlNumber === '123456789');
ok('parseDmvText does not throw without the Open Fox module',
    (function () { try { alt.parseDmvText(FOXDOC); return true; } catch (e) { return false; } })());
ok('detectDmvState does not throw without the Open Fox module',
    (function () { try { alt.detectDmvState(FOXDOC); return true; } catch (e) { return false; } })());

/* ------------------------------------------------------------------ */
console.log('\n[the page is wired to the module]');

const RAW = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
ok('the Texas reader is loaded by the page',
    RAW.indexOf('modules/dmv/tx-dps-parser.js') >= 0);
ok('the Texas reader is loaded synchronously, like the other parsers',
    /<script src="modules\/dmv\/tx-dps-parser\.js"><\/script>/.test(RAW));
ok('the Open Fox reader is loaded synchronously by the page',
    /<script src="modules\/dmv\/co-openfox-parser\.js"><\/script>/.test(RAW));
ok('race is offered on the import preview',
    RAW.indexOf('fields.push(`<b>Race:</b> ${parsed.race}`)') >= 0);
ok('race is filled on all four person tabs',
    (RAW.match(/if \(parsed\.race && !\w+\.race\)/g) || []).length === 4,
    (RAW.match(/if \(parsed\.race && !\w+\.race\)/g) || []).length);
ok('race is carried onto a newly created person on all four tabs',
    (RAW.match(/race: parsed\.race \|\| ''/g) || []).length === 4,
    (RAW.match(/race: parsed\.race \|\| ''/g) || []).length);
ok('a state ID card is called out on all four tabs',
    (RAW.match(/parsed\.dlClass === 'ID'/g) || []).length === 4,
    (RAW.match(/parsed\.dlClass === 'ID'/g) || []).length);
ok('all four person importers read the PDF through _extractDmvPdf',
    (PAGE.match(/const pdfResult = await _extractDmvPdf\(filePath\);/g) || []).length === 4,
    (PAGE.match(/const pdfResult = await _extractDmvPdf\(filePath\);/g) || []).length);
ok('all four person importers prefer the merged OCR read',
    (PAGE.match(/const parsed = pdfResult\.dmvParsed \|\| parseDmvText\(pdfResult\.text\);/g) || []).length === 4,
    (PAGE.match(/const parsed = pdfResult\.dmvParsed \|\| parseDmvText\(pdfResult\.text\);/g) || []).length);

/* ------------------------------------------------------------------ */
console.log('\n[a criminal history record (rap sheet) imports like a DMV printout]');

const FX = n => fs.readFileSync(path.join(__dirname, '..', 'fixtures', n), 'utf8');
const RAPDOC = FX('rap-sheet-nlets.synthetic.txt');
const RAPMULTI = FX('rap-sheet-multi.synthetic.txt');

const rp = parseDmvText(RAPDOC);
ok('a rap sheet reaches the rap sheet reader', rp && rp.isRapSheet === true && rp.format === 'rap-sheet', rp && rp.format);
ok('the name comes through for the importers', rp.name === 'SAMPLE-TESTER, JORDAN Q', rp.name);
ok('the date of birth comes through', rp.dob === '1990-01-15', rp.dob);
ok('the FBI number and SID come through', rp.fbiNumber === '123456AB7' && rp.sid === 'GA9999999A', [rp.fbiNumber, rp.sid]);
ok('Texas does not claim a rap sheet', detectDmvState(RAPDOC) !== 'TX');
ok('the rap sheet reader does not claim a Texas printout', !RAP.detect(TXDOC));
ok('the rap sheet reader does not claim a CAL-PHOTO record', !RAP.detect(CAL));
ok('the rap sheet reader does not claim a Colorado DOR record', !RAP.detect(CO));
ok('the rap sheet reader does not claim an Open Fox record', !RAP.detect(FOXDOC));
ok('Texas still reads through the Texas reader', !parseDmvText(TXDOC).isRapSheet);
ok('Open Fox still reads through the Open Fox reader', !parseDmvText(FOXDOC).isRapSheet);
ok('parseDmvText does not throw without the rap sheet module',
    (function () { try { alt.parseDmvText(RAPDOC); return true; } catch (e) { return false; } })());
ok('without the module a rap sheet is not mistaken for one',
    !(alt.parseDmvText(RAPDOC) || {}).isRapSheet);

console.log('\n[rap sheet preview and apply helpers]');
const prevDriver = sandbox._rapSheetPreview(parseDmvText(CAL), 'suspect');
ok('a driver record gets no rap sheet preview lines', prevDriver.fields.length === 0 && prevDriver.notes === '');
const pv = sandbox._rapSheetPreview(rp, 'suspect');
ok('the preview shows the FBI number', pv.fields.some(f => f.indexOf('FBI #') >= 0 && f.indexOf('123456AB7') >= 0), pv.fields);
ok('the preview shows the SID', pv.fields.some(f => f.indexOf('SID') >= 0 && f.indexOf('GA9999999A') >= 0), pv.fields);
ok('the suspect preview says the PDF is attached', pv.notes.indexOf('attached under Criminal History') >= 0);
ok('a victim preview says the PDF is not kept', sandbox._rapSheetPreview(rp, 'victim').notes.indexOf('not kept') >= 0);
const rm = parseDmvText(RAPMULTI);
const pm = sandbox._rapSheetPreview(rm, 'witness');
ok('aliases are listed as not imported', rm.aliases.length > 0 && pm.notes.indexOf('Also known as (not imported)') >= 0);
ok('SSNs are masked in the preview', pm.fields.some(f => f.indexOf('***-**-1111') >= 0) && pm.fields.join('').indexOf('111-11-1111') < 0, pm.fields);
const pmS = sandbox._rapSheetPreview(rm, 'suspect');
ok('the suspect preview only lists SSNs past the first', pmS.fields.some(f => f.indexOf('Other SSN') >= 0 && f.indexOf('1111') < 0), pmS.fields);
ok('scars and marks are not previewed for a witness', !pm.fields.some(f => f.indexOf('Scars/marks') >= 0));

const susp = { name: 'x', identifiers: [{ type: 'fbi', value: '123456-ab7', platform: 'typed' }] };
const FILE = { fileName: 'rap.pdf', fileSize: 10, fileType: 'application/pdf', fileData: 'data:x' };
sandbox._applyRapSheet(susp, rp, FILE, 'suspect');
ok('an FBI number already on file is not added twice', susp.identifiers.filter(i => i.type === 'fbi').length === 1, susp.identifiers);
ok('the SID is added with its state', susp.identifiers.some(i => i.type === 'sid' && i.value === 'GA9999999A' && /Criminal History/.test(i.platform)), susp.identifiers);
ok('the PDF is attached as the suspect\'s rap sheet', susp.rapSheet && susp.rapSheet.fileName === 'rap.pdf' && !!susp.rapSheet.importedAt);
sandbox._applyRapSheet(susp, rp, FILE, 'suspect');
ok('applying twice adds nothing new', susp.identifiers.filter(i => i.type === 'sid').length === 1);
const keep = { rapSheet: { fileName: 'older.pdf' } };
sandbox._applyRapSheet(keep, rp, FILE, 'suspect');
ok('an existing rap sheet is never replaced', keep.rapSheet.fileName === 'older.pdf');
const wit = {};
sandbox._applyRapSheet(wit, rm, FILE, 'witness');
ok('a witness gets the identifiers', wit.identifiers.some(i => i.type === 'fbi') && wit.identifiers.filter(i => i.type === 'ssn').length === rm.ssns.length, wit.identifiers);
ok('a witness gets no rap sheet attachment', !wit.rapSheet);
const drv = { identifiers: [] };
sandbox._applyRapSheet(drv, parseDmvText(CAL), FILE, 'suspect');
ok('a driver record is left alone by the rap sheet apply', drv.identifiers.length === 0 && !drv.rapSheet);

console.log('\n[rap sheet wiring in the page]');
ok('the rap sheet reader is loaded synchronously by the page',
    /<script src="modules\/dmv\/rap-sheet-parser\.js"><\/script>/.test(RAW));
ok('all four importers build the rap sheet preview',
    ['suspect', 'victim', 'witness', 'involved'].every(k => PAGE.indexOf(`_rapSheetPreview(parsed, '${k}')`) >= 0));
ok('all four importers apply the rap sheet extras',
    ['suspect', 'victim', 'witness', 'involved'].every(k => new RegExp(`_applyRapSheet\\([^)]*'${k}'\\)`).test(PAGE)));
ok('a rap sheet is never stored as a DMV printout',
    (PAGE.match(/const isRap = !!parsed\.isRapSheet;/g) || []).length === 4,
    (PAGE.match(/const isRap = !!parsed\.isRapSheet;/g) || []).length);
ok('the drop zone offers rap sheets on all four person tabs',
    (PAGE.match(/label: 'DMV or rap sheet PDF'/g) || []).length === 4);

console.log('\n[FBI number and state ID identifier types]');
ok('FBI Number is offered in all four identifier lists',
    (PAGE.match(/<option value="fbi"[^>]*>FBI Number<\/option>/g) || []).length === 4,
    (PAGE.match(/<option value="fbi"[^>]*>FBI Number<\/option>/g) || []).length);
ok('State ID is offered in all four identifier lists',
    (PAGE.match(/<option value="sid"[^>]*>State ID \(SID\)<\/option>/g) || []).length === 4,
    (PAGE.match(/<option value="sid"[^>]*>State ID \(SID\)<\/option>/g) || []).length);
ok('both identifier colour maps know fbi and sid',
    (PAGE.match(/const typeColors = \{[^}]*fbi: '[^']+'[^}]*sid: '[^']+'/g) || []).length === 2);
ok('both identifier icon maps know fbi and sid',
    (PAGE.match(/const typeIcons = \{[^}]*fbi: '[^']+'[^}]*sid: '[^']+'/g) || []).length === 2);

/* ------------------------------------------------------------------ */
console.log('\n[an OCR-only Texas page gets a second, column-mode read]');

const OCR_TXT = FX('tx-dps-search-results-ocr.synthetic.txt');
const P4_TXT = FX('tx-dps-search-results-psm4.synthetic.txt');
const SR_TXT = FX('tx-dps-search-results.synthetic.txt');

function withApi(api) {
    sandbox.electronAPI = api;
    return sandbox._extractDmvPdf('C:\\x\\sample.pdf');
}

(async function () {
    ok('the page defines _extractDmvPdf', typeof sandbox._extractDmvPdf === 'function');

    let calls = [];
    let r = await withApi({
        extractPdfText: async () => ({ text: OCR_TXT, ocr: true, fileName: 'sample.pdf' }),
        ocrPdfPagesSparse: async (f, pages, psm) => { calls.push([pages, psm]); return { ok: true, pages: { '1': P4_TXT } }; }
    });
    ok('the second read asks for page 1 in PSM 4', calls.length === 1 && calls[0][0][0] === 1 && calls[0][1] === '4', calls);
    ok('the merged read is handed back', !!(r && r.dmvParsed), r && Object.keys(r));
    ok('merged: class and sex come from the second read', r.dmvParsed.dlClass === 'C' && r.dmvParsed.sex === 'M', r.dmvParsed);
    ok('merged: ethnicity comes from the first read', r.dmvParsed.ethnicity === 'UNKNOWN', r.dmvParsed.ethnicity);
    ok('the original text and file name are kept', r.text === OCR_TXT && r.fileName === 'sample.pdf');

    calls = [];
    r = await withApi({
        extractPdfText: async () => ({ text: SR_TXT, fileName: 'sample.pdf' }),
        ocrPdfPagesSparse: async () => { calls.push(1); return { ok: true, pages: {} }; }
    });
    ok('a page with a real text layer gets no second read', calls.length === 0 && !r.dmvParsed, calls);

    calls = [];
    r = await withApi({
        extractPdfText: async () => ({ text: 'CAL-PHOTO IMAGE RECORD FOR:\nAWAD RANIA T', ocr: true }),
        ocrPdfPagesSparse: async () => { calls.push(1); return { ok: true, pages: {} }; }
    });
    ok('an OCR\'d page from another state gets no second read', calls.length === 0 && !r.dmvParsed, calls);

    r = await withApi({
        extractPdfText: async () => ({ text: OCR_TXT, ocr: true }),
        ocrPdfPagesSparse: async () => { throw new Error('ocr failed'); }
    });
    ok('a failing second read falls back to the first read', !!r && r.text === OCR_TXT && !r.dmvParsed);

    r = await withApi({
        extractPdfText: async () => ({ text: OCR_TXT, ocr: true }),
        ocrPdfPagesSparse: async () => ({ ok: false, pages: {} })
    });
    ok('an empty second read falls back to the first read', !!r && !r.dmvParsed);

    r = await withApi({ extractPdfText: async () => null });
    ok('nothing extracted gives nothing back', r === null);

    console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
    process.exit(fail ? 1 : 0);
})();
