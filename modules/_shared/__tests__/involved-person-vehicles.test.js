/**
 * Involved Persons get the same "Registered Vehicles" block as Suspects.
 *
 * Field request: "my suspect drives dad's car but nowhere to put vehicle
 * info". The car belongs to an involved person, so it is recorded there
 * with exactly the suspect vehicle fields (make/model, color, plate,
 * plate state, photo) and the Colorado DMV vehicle printout import.
 *
 * Source-shape checks against the shipping page plus live runs of the
 * render / remove functions pulled out of it. Run:
 *   node modules\_shared\__tests__\involved-person-vehicles.test.js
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
function section(t) { console.log('\n== ' + t + ' =='); }

/** Source of a top-level function in the page, by brace matching. */
function fnSource(name) {
    const re = new RegExp('\\n        (async )?function ' + name + '\\(');
    const m = re.exec(PAGE);
    if (!m) return '';
    const start = m.index + 1;
    const open = PAGE.indexOf('{', PAGE.indexOf(')', start));
    let depth = 0;
    for (let i = open; i < PAGE.length; i++) {
        const c = PAGE[i];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return PAGE.slice(start, i + 1); }
    }
    return '';
}

(async () => {
    section('page still parses');
    {
        const scriptStart = PAGE.lastIndexOf('<script>', PAGE.indexOf('const _S = ')) + '<script>'.length;
        const scriptEnd = PAGE.indexOf('</script>', scriptStart);
        let err = null;
        try { new vm.Script(PAGE.slice(scriptStart, scriptEnd), { filename: 'case-detail-main.js' }); }
        catch (e) { err = e; }
        check('main inline script compiles', !err, err && err.message);
    }

    section('wiring');
    const detail = fnSource('renderInvolvedPersonDetail');
    check('detail page renders the vehicles section',
        detail.includes('renderInvolvedPersonVehiclesSection(person, index)'));
    check('CO DMV vehicle printout knows the involved-person form',
        /involvedVehicleForm:\s*\{\s*plate:\s*'plateNumber'\s*\}/.test(PAGE));
    const add = fnSource('addInvolvedPersonVehicle');
    check('add modal offers the DMV printout import',
        add.includes("importCoVehiclePrintout('involvedVehicleForm')") && add.includes('id="involvedVehicleForm"'));
    for (const f of ['makeModel', 'color', 'plateNumber', 'photo']) {
        check('add modal has the suspect field ' + f, add.includes('name="' + f + '"'));
    }
    check('add modal has plate state picker', add.includes("_jurisdictionFormSelect('plateState'"));
    check('add saves through saveInvolvedPersons and repaints the tab',
        add.includes('saveInvolvedPersons()') && add.includes("renderTabContent('involvedPersons')"));
    check('photo picker is scoped to its own form (no page-wide name="photo" lookup)',
        add.includes("form.querySelector('input[name=\"photo\"]')") && !add.includes('document.querySelector'));

    const card = fnSource('renderInvolvedPersonCard');
    check('card shows a vehicle count', card.includes('Vehicles: ${person.vehicles.length}'));

    const pdf = fnSource('generateInvolvedPersonPDFHTML');
    check('PDF lists registered vehicles', pdf.includes('Registered Vehicles') && pdf.includes('_plateDisplay(v)'));

    const move = PAGE;
    const ipBranch = move.slice(move.indexOf("if (destTab === 'involvedPersons') {"),
        move.indexOf("if (destTab === 'missingpersons')"));
    check('moving a person INTO Involved Persons keeps their vehicles',
        ipBranch.includes('vehicles: person.vehicles || []'));

    section('render');
    const sandbox = {
        _S: 'src',
        _esc: null,
        _plateDisplay: null,
        _plateNum: null,
        renderFlockButton: (plate) => plate ? '<flock ' + plate + '>' : ''
    };
    vm.createContext(sandbox);
    vm.runInContext(fnSource('_esc') + '\n' + fnSource('_plateDisplay') + '\n' + fnSource('_plateNum') + '\n' +
        fnSource('renderInvolvedPersonVehiclesSection') +
        '\nthis._esc=_esc;this._plateDisplay=_plateDisplay;this._plateNum=_plateNum;' +
        'this.render=renderInvolvedPersonVehiclesSection;', sandbox);

    const empty = sandbox.render({}, 2);
    check('no vehicles says so', empty.includes('No registered vehicles'));
    check('add button targets this person', empty.includes('addInvolvedPersonVehicle(2)'));

    const html = sandbox.render({ vehicles: [
        { makeModel: 'Example Sedan', color: 'Blue', plateNumber: 'ABC123', plateState: 'CO', photo: '' },
        { makeModel: '<img onerror=x>', color: 'Red', plateNumber: 'XYZ9', plateState: '' }
    ] }, 4);
    check('make/model shown', html.includes('Example Sedan'));
    check('plate with state shown', html.includes('ABC123 (CO)'));
    check('plate lookup button offered', html.includes('<flock ABC123>'));
    check('remove targets person and vehicle', html.includes('removeInvolvedPersonVehicle(4, 1)'));
    check('typed text is escaped', html.includes('&lt;img onerror=x&gt;') && !html.includes('<img onerror'));

    section('remove');
    {
        const box = {
            involvedPersons: [{ name: 'A', vehicles: [{ makeModel: 'One' }, { makeModel: 'Two' }] }],
            saves: 0, renders: [], answer: true
        };
        vm.createContext(box);
        vm.runInContext(
            'function saveInvolvedPersons(){ saves++; }\n' +
            'function renderTabContent(t){ renders.push(t); }\n' +
            'async function viperConfirm(){ return answer; }\n' +
            fnSource('removeInvolvedPersonVehicle') + '\nthis.remove=removeInvolvedPersonVehicle;', box);
        box.answer = false;
        await box.remove(0, 0);
        check('cancel leaves the vehicle', box.involvedPersons[0].vehicles.length === 2 && box.saves === 0);
        box.answer = true;
        await box.remove(0, 0);
        check('confirm removes only that vehicle',
            box.involvedPersons[0].vehicles.length === 1 && box.involvedPersons[0].vehicles[0].makeModel === 'Two');
        check('remove saves and repaints', box.saves === 1 && box.renders[0] === 'involvedPersons');
        await box.remove(5, 0);
        check('missing person index is a no-op', box.saves === 1);
    }

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
