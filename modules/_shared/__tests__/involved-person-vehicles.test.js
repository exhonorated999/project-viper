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
    const fields = fnSource('_vehFormFields');
    check('add modal uses the shared vehicle fields', add.includes("_vehFormFields(existing, 'viper-green')"));
    for (const f of ['makeModel', 'color', 'plateNumber']) {
        check('shared vehicle fields include ' + f, fields.includes('name="' + f + '"'));
    }
    check('add modal has the photo box', add.includes('name="photo"'));
    check('shared vehicle fields have plate state picker', fields.includes("_jurisdictionFormSelect('plateState'"));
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
        fnSource('_vehEditButton') + '\n' +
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
    check('edit targets person and vehicle', html.includes('addInvolvedPersonVehicle(4, 1)') && html.includes('title="Edit vehicle"'));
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

    section('edit (suspects, victims, involved persons)');
    {
        const sus = fnSource('addVehicle'), vic = fnSource('addVictimVehicle');
        check('suspect add/edit takes a vehicle index', sus.includes('function addVehicle(suspectIndex, vIndex)'));
        check('victim add/edit takes a vehicle index', vic.includes('function addVictimVehicle(victimIndex, vIndex)'));
        check('IP add/edit takes a vehicle index', add.includes('function addInvolvedPersonVehicle(personIndex, vIndex)'));
        for (const [n, src] of [['suspect', sus], ['victim', vic], ['IP', add]]) {
            check(n + ' modal prefills from the existing vehicle', src.includes('_vehFormFields(existing,'));
            check(n + ' modal saves through _vehSaveInto', src.includes('_vehSaveInto(') && !src.includes('.push({'));
            check(n + ' modal titles Edit vs Add', src.includes("existing ? 'Edit Vehicle' : 'Add Vehicle'"));
        }
        check('suspect list has an edit button', PAGE.includes('_vehEditButton(`addVehicle(${index}, ${vIndex})`)'));
        check('victim list has an edit button', PAGE.includes('_vehEditButton(`addVictimVehicle(${index}, ${vIndex})`)'));

        const box = {};
        vm.createContext(box);
        vm.runInContext(fnSource('_esc') + '\n' + fnSource('_plateNum') + '\n' +
            'function _jurisdictionFormSelect(n, v){ return "<sel " + n + "=" + v + ">"; }\n' +
            fnSource('_vehFormFields') + '\n' + fnSource('_vehSaveInto') +
            '\nthis.fields=_vehFormFields;this.save=_vehSaveInto;', box);
        const fd = (o) => ({ get: (k) => (k in o ? o[k] : null) });

        const pre = box.fields({ makeModel: 'Old "Car"', color: 'Grey', licensePlate: 'LP1', plateState: 'WY' }, 'viper-cyan');
        check('edit form prefills make/model (escaped)', pre.includes('value="Old &quot;Car&quot;"'));
        check('edit form prefills plate from older licensePlate field', pre.includes('value="LP1"'));
        check('edit form prefills plate state', pre.includes('<sel plateState=WY>'));
        const blank = box.fields(null, 'viper-green');
        check('add form starts blank', blank.includes('name="makeModel" placeholder="Make/Model" required value=""'));

        const list = [{ makeModel: 'A', color: 'Red', plate: 'OLD1', licensePlate: 'OLD1', vin: 'VIN123', year: '2010' },
                      { makeModel: 'B' }];
        box.save(list, 0, fd({ makeModel: 'A2', color: 'Blue', plateNumber: 'NEW1', plateState: 'CO', photo: '' }));
        check('edit replaces in place (no new row)', list.length === 2 && list[0].makeModel === 'A2' && list[1].makeModel === 'B');
        check('edit updates plate and state', list[0].plateNumber === 'NEW1' && list[0].plateState === 'CO');
        check('edit drops old plate aliases', !('plate' in list[0]) && !('licensePlate' in list[0]));
        check('edit keeps fields the form does not show (VIN, year)', list[0].vin === 'VIN123' && list[0].year === '2010');
        box.save(list, null, fd({ makeModel: 'C', color: 'Black', plateNumber: 'P3', photo: '' }));
        check('add appends', list.length === 3 && list[2].makeModel === 'C' && list[2].plateState === '');
        box.save(list, 9, fd({ makeModel: 'D', color: 'W', plateNumber: 'P4', photo: '' }));
        check('stale index appends instead of writing a hole', list.length === 4 && list[3].makeModel === 'D');
    }

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})();
