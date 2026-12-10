/**
 * Address verification + GPS fallback (Ops Plan maps).
 *
 * Field report: Ops Plan route maps could not place listed addresses.
 * Causes found: the hospital imported from Settings reads
 * "Name — Address — Phone" and the phone number went to the lookup;
 * OpenStreetMap does not match unit numbers ("Apt 3"); and there was no
 * way to enter GPS. Covers modules/_shared/address-geo.js, the people /
 * Ops Plan wiring in the case page, and the Settings hospital/briefing.
 * All addresses here are synthetic. Run:
 *   node modules\_shared\__tests__\address-geo.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const G = require(path.join(ROOT, 'modules', '_shared', 'address-geo.js'));
const PAGE = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8').replace(/\r\n/g, '\n');
const SETTINGS = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function check(label, cond, detail) {
    if (cond) { pass++; console.log('  ok   ' + label); }
    else { fail++; console.log('  FAIL ' + label + (detail ? '  -> ' + detail : '')); }
}
function section(t) { console.log('\n== ' + t + ' =='); }

function fnSource(src, name, indent) {
    const re = new RegExp('\\n' + (indent || '        ') + '(async )?function ' + name + '\\(');
    const m = re.exec(src);
    if (!m) return '';
    const start = m.index + 1;
    const open = src.indexOf('{', src.indexOf(')', start));
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        const c = src[i];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
    }
    return '';
}

function fakeFetch(responses, log) {
    let i = 0;
    return async (url) => {
        log && log.push(decodeURIComponent(url.split('&q=')[1] || ''));
        const r = responses[Math.min(i++, responses.length - 1)];
        if (r instanceof Error) throw r;
        return { ok: r.status ? r.status < 400 : true, status: r.status || 200, json: async () => r.body };
    };
}

const HIT = { body: [{ lat: '39.100000', lon: '-104.900000', display_name: '100, Synthetic Avenue, Example City, ST' }] };
const MISS = { body: [] };

(async () => {
    section('coordinates typed as text');
    check('"lat, lng"', JSON.stringify(G.parseCoords('39.1, -104.9')) === '{"lat":39.1,"lng":-104.9}');
    check('space separated, in brackets', !!G.parseCoords('(39.10000 -104.90000)'));
    check('street numbers are not coordinates', G.parseCoords('12 45') === null && G.parseCoords('100 Synthetic Ave') === null);
    check('out of range rejected', G.parseCoords('95.1, -104.9') === null && G.parseCoords('39.1, -190.5') === null);

    section('cleaning');
    check('phone number removed', G.cleanAddress('100 Synthetic Ave, Example City, ST \u2014 (555) 010-0199') === '100 Synthetic Ave, Example City, ST');
    check('labelled phone removed', G.cleanAddress('100 Synthetic Ave Phone: 555-010-0199') === '100 Synthetic Ave');
    check('ZIP+4 shortened', G.cleanAddress('100 Synthetic Ave, Example City, ST 80000-1234') === '100 Synthetic Ave, Example City, ST 80000');
    check('coordinates left alone', G.cleanAddress('39.1234567891, -104.9876543210') === '39.1234567891, -104.9876543210');
    check('unit found', G.unitOf('100 Synthetic Ave Apt 3, Example City') === 'Apt 3');
    check('# unit found', G.unitOf('100 Synthetic Ave #4B, Example City') === '#4B');
    check('suite stripped', G.stripUnit('100 Synthetic Ave Suite 200, Example City') === '100 Synthetic Ave, Example City');
    check('"Lot Rd" is a street, not a unit', G.unitOf('55 Lot Rd, Example City') === '');
    check('state code FL is not a unit', G.unitOf('12 Synthetic St, Example City, FL 33000') === '');

    section('Ops Plan "Name — Address — Phone"');
    check('hospital from Settings -> address only',
        G.opsFieldAddress('Example Medical Center \u2014 100 Synthetic Ave, Example City, ST \u2014 (555) 010-0199') === '100 Synthetic Ave, Example City, ST');
    check('briefing from Settings -> address only', G.opsFieldAddress('Briefing Room A \u2014 200 Sample Rd') === '200 Sample Rd');
    check('plain address unchanged', G.opsFieldAddress('100 Synthetic Ave, Example City') === '100 Synthetic Ave, Example City');
    check('name only -> name (still searchable)', G.opsFieldAddress('Example Medical Center') === 'Example Medical Center');

    section('queries');
    const q = G.queriesFor('100 Synthetic Ave Apt 3, Example City, ST');
    check('two tries when a unit is present', q.length === 2 && q[1].relaxed && q[1].unit === 'Apt 3' && !/Apt/.test(q[1].q));
    check('one try without a unit', G.queriesFor('100 Synthetic Ave, Example City').length === 1);

    section('lookup');
    {
        const log = [];
        G._resetRateLimit();
        const r = await G.lookup('100 Synthetic Ave Apt 3, Example City, ST \u2014 (555) 010-0199', { fetch: fakeFetch([MISS, HIT], log), gapMs: 0 });
        check('retries without the unit and matches', r.ok && r.relaxed && r.droppedUnit === 'Apt 3' && r.source === 'osm', JSON.stringify(r));
        check('phone never sent to the lookup', log.every(s => !/555/.test(s)), JSON.stringify(log));
        check('matched name returned', r.matched.includes('Synthetic Avenue'));
    }
    {
        let called = false;
        const r = await G.lookup('39.1, -104.9', { fetch: async () => { called = true; }, gapMs: 0 });
        check('typed coordinates used directly (no network)', r.ok && !called && r.source === 'manual' && r.lat === 39.1);
    }
    {
        const r = await G.lookup('Nowhere Synthetic', { fetch: fakeFetch([MISS]), gapMs: 0 });
        check('not found -> tells the user to enter GPS / drop a pin', !r.ok && /GPS/.test(r.error) && /pin/.test(r.error));
    }
    {
        const r = await G.lookup('100 Synthetic Ave', { fetch: fakeFetch([{ status: 429, body: [] }]), gapMs: 0 });
        check('rate limit explained', !r.ok && /limiting/.test(r.error));
        const n = await G.lookup('100 Synthetic Ave', { fetch: fakeFetch([new TypeError('Failed to fetch')]), gapMs: 0 });
        check('network failure explained', !n.ok && n.network && /connection/i.test(n.error));
        const e = await G.lookup('   ', { fetch: fakeFetch([HIT]), gapMs: 0 });
        check('empty address refused', !e.ok);
    }

    section('saved positions + provenance');
    const geo = { lat: 39.1, lng: -104.9, source: 'pin', matched: '', forText: '100 Synthetic Ave, Example City' };
    check('valid', G.isValid(geo) && !G.isValid({ lat: '', lng: 1 }) && !G.isValid({ lat: null, lng: null }) && !G.isValid(null));
    check('same address (case / punctuation) is current', !G.isStale(geo, '100 synthetic ave  example city'));
    check('edited address is out of date', G.isStale(geo, '101 Synthetic Ave, Example City'));
    check('pin labelled as placed by user', G.describe(geo, geo.forText).label === 'Map pin placed by user');
    check('manual labelled as manual', G.describe(Object.assign({}, geo, { source: 'manual' }), geo.forText).label === 'Manual GPS coordinates');
    check('OSM labelled as a match', G.describe(Object.assign({}, geo, { source: 'osm' }), geo.forText).label === 'OpenStreetMap match');
    check('nothing saved -> not verified', G.describe(null, 'x').state === 'none');
    check('stale described', G.describe(geo, 'other').state === 'stale');
    const chip = G.chipHTML(Object.assign({}, geo, { source: 'osm', matched: '<b>x</b>' }), geo.forText);
    check('chip escapes the matched name', chip.includes('&lt;b&gt;') && !chip.includes('<b>x'));
    const words = /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i;
    const modSrc = fs.readFileSync(path.join(ROOT, 'modules', '_shared', 'address-geo.js'), 'utf8');
    check('no verdict wording in the module', !words.test(modSrc));

    section('case page: wiring');
    {
        const scriptStart = PAGE.lastIndexOf('<script>', PAGE.indexOf('const _S = ')) + '<script>'.length;
        const scriptEnd = PAGE.indexOf('</script>', scriptStart);
        let err = null;
        try { new vm.Script(PAGE.slice(scriptStart, scriptEnd), { filename: 'case-detail-main.js' }); }
        catch (e) { err = e; }
        check('main inline script compiles', !err, err && err.message);
    }
    check('module loaded by the page', PAGE.includes('<script src="modules/_shared/address-geo.js"></script>'));
    check('geocodeAddress goes through the shared lookup', fnSource(PAGE, 'geocodeAddress').includes('ViperAddressGeo.lookup(address)'));
    check('suspect card has the verify row', PAGE.includes("_addrGeoRow('suspect', index, suspect)"));
    check('victim card has the verify row', PAGE.includes("_addrGeoRow('victim', index, victim)"));
    check('involved person card has the verify row', PAGE.includes("_addrGeoRow('other', index, person)"));
    const vpa = fnSource(PAGE, 'verifyPersonAddress');
    check('verify saves addressGeo through the person accessor',
        vpa.includes('_osintPersonCtx(kind, index)') && vpa.includes('rec.addressGeo = geo') && vpa.includes('ctx.save()'));
    check('involved person edit merges (keeps vehicles / identifiers / position)',
        PAGE.includes('involvedPersons[editIndex] = Object.assign({}, involvedPersons[editIndex], personData);') &&
        !PAGE.includes('involvedPersons[editIndex] = personData;'));

    const gen = fnSource(PAGE, 'generateOpsRoutes');
    check('routes use saved positions first', ["_opsResolve('location')", "_opsResolve('briefing')", "_opsResolve('hospital')"].every(s => gen.includes(s)));
    check('routes no longer send raw field text to the geocoder', !/geocodeAddress\(/.test(gen));
    check('not-found map offers Verify / GPS', fnSource(PAGE, '_opsNotFoundHTML').includes("verifyOpsAddress('${key}')"));
    const form = PAGE.slice(PAGE.indexOf('id="ops_location"') - 200, PAGE.indexOf('id="ops_hospital"') + 1200);
    check('Ops form: Verify on all three fields', ["verifyOpsAddress('location')", "verifyOpsAddress('briefing')", "verifyOpsAddress('hospital')"].every(s => form.includes(s)));
    check('Ops form: Pick from case person', form.includes('pickOpsLocationFromPerson()'));
    const imp = fnSource(PAGE, 'importTemplatesIntoForm');
    check('Import from Settings brings the positions', imp.includes('t.hospitalGeo') && imp.includes('t.briefingGeo') && imp.includes('saveCurrentOpsPlan()'));
    check('report prints GPS for location / briefing / hospital',
        ["_opsReportGps(d, 'location'", "_opsReportGps(d, 'briefing'", "_opsReportGps(d, 'hospital'"].every(s => PAGE.includes(s)));

    section('case page: Ops resolve (live)');
    {
        const calls = [];
        const fields = { ops_location: '', ops_briefingLocation: '', ops_hospital: '' };
        const sb = {
            ViperAddressGeo: G,
            opsPlanData: null,
            document: { getElementById: id => (id in fields ? { value: fields[id] } : null) },
            geocodeAddress: async (t) => { calls.push(t); return t.includes('Nowhere') ? null : { lat: 1.5, lng: 2.5, source: 'osm' }; },
            _lastGeocodeError: 'OpenStreetMap could not find this address.'
        };
        sb.window = sb;
        vm.createContext(sb);
        vm.runInContext(
            "const _OPS_GEO_FIELD = { location: 'ops_location', briefing: 'ops_briefingLocation', hospital: 'ops_hospital' };\n" +
            fnSource(PAGE, '_opsGeoText') + '\n' + fnSource(PAGE, '_opsGeoGet') + '\n' + fnSource(PAGE, '_opsSetGeo') + '\n' +
            fnSource(PAGE, '_opsResolve') + '\n' + fnSource(PAGE, '_opsReportGps') +
            '\nthis.resolve=_opsResolve;this.setGeo=_opsSetGeo;this.text=_opsGeoText;this.gps=_opsReportGps;' +
            'this.getData=()=>opsPlanData;', sb);

        fields.ops_hospital = 'Example Medical Center \u2014 100 Synthetic Ave, Example City \u2014 (555) 010-0199';
        const h = await sb.resolve('hospital');
        check('hospital lookup gets the address without name / phone', calls[0] === '100 Synthetic Ave, Example City' && h.lat === 1.5, JSON.stringify(calls));

        sb.setGeo('hospital', { lat: 39.1, lng: -104.9, source: 'osm', forText: '100 Synthetic Ave, Example City' });
        const h2 = await sb.resolve('hospital');
        check('saved Settings position used (no lookup)', h2.saved && h2.lat === 39.1 && calls.length === 1);

        fields.ops_hospital = 'Example Medical Center \u2014 900 Other Rd \u2014 (555) 010-0199';
        await sb.resolve('hospital');
        check('edited address -> saved position ignored, looked up again', calls.length === 2 && calls[1] === '900 Other Rd');

        fields.ops_location = '39.2, -104.8';
        const l = await sb.resolve('location');
        check('typed coordinates reach the lookup as coordinates', calls[2] === '39.2, -104.8' && !!l);

        fields.ops_briefingLocation = 'Nowhere Synthetic';
        const b = await sb.resolve('briefing');
        check('not found returns the reason', b && b.error && /could not find/.test(b.error));

        const d = { geo: { hospital: { lat: 39.1, lng: -104.9, source: 'pin', forText: '100 Synthetic Ave' } } };
        check('report GPS line names the source', sb.gps(d, 'hospital', 'X \u2014 100 Synthetic Ave').includes('Map pin placed by user'));
        check('report omits an out-of-date position', sb.gps(d, 'hospital', 'X \u2014 5 Elsewhere St') === '');
    }

    section('settings page');
    const csp = (SETTINGS.match(/Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';
    check('CSP allows the OpenStreetMap lookup', /connect-src[^;]*https:\/\/nominatim\.openstreetmap\.org/.test(csp));
    check('CSP allows map tiles', /img-src[^;]*https:\/\/\*\.tile\.openstreetmap\.org/.test(csp));
    check('Leaflet + module loaded', SETTINGS.includes('src="libs/leaflet.js"') && SETTINGS.includes('src="modules/_shared/address-geo.js"'));
    check('Verify buttons for hospital and briefing',
        SETTINGS.includes("verifyOpsTemplateAddress('hospital')") && SETTINGS.includes("verifyOpsTemplateAddress('briefing')"));
    const got = fnSource(SETTINGS, 'getOpsTemplates', '    ');
    check('saving the form keeps the positions', got.includes('prev.hospitalGeo') && got.includes('prev.briefingGeo'));
    check('positions shown on load', fnSource(SETTINGS, 'loadOpsTemplates', '    ').includes('renderOpsTemplateGeo()'));

    console.log('\n' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
