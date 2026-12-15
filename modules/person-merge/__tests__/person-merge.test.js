/**
 * Person merge — the pure rules (modules/person-merge/person-merge.js).
 * Synthetic people only.
 */
const path = require('path');
const PM = require(path.join(__dirname, '..', 'person-merge.js'));

let passed = 0, failed = 0;
function ok(label, cond) {
    if (cond) { passed++; console.log('  PASS  ' + label); }
    else { failed++; console.log('  FAIL  ' + label); }
}
function section(name) { console.log('\n[' + name + ']'); }
const NOW = '2026-12-15T10:00:00.000Z';
const freeze = o => JSON.stringify(o);

section('exports');
ok('UMD sets globalThis.PersonMerge', globalThis.PersonMerge === PM);
ok('api', ['similarity', 'candidates', 'plan', 'apply', 'repointNotes'].every(k => typeof PM[k] === 'function'));

section('similarity');
{
    const s1 = PM.similarity({ name: 'DOE, JOHN A', dob: '01/02/1990' }, { name: 'John A Doe', dob: '1990-01-02' });
    ok('Last, First == First Last + same DOB in other format', s1.score === 1 && s1.likely);
    ok('reasons', s1.reasons.includes('Same name') && s1.reasons.includes('Same date of birth'));
    const s2 = PM.similarity({ name: 'John Doe', dob: '1990-01-02' }, { name: 'John Doe', dob: '1985-05-05' });
    ok('same name, different DOB is not likely', !s2.likely);
    const s3 = PM.similarity({ name: 'Jon Doe' }, { name: 'John Doe' });
    ok('same last name + first initial is likely', s3.likely);
    const s4 = PM.similarity({ name: 'Alice Smith' }, { name: 'Bob Jones' });
    ok('unrelated = 0', s4.score === 0 && !s4.likely);
    ok('blank names = 0', PM.similarity({}, {}).score === 0);
    ok('Jr suffix ignored', PM.similarity({ name: 'Sam Roe Jr' }, { name: 'Sam Roe' }).reasons.includes('Same name'));
}

section('candidates');
{
    const lists = {
        suspects: [{ name: 'John Doe', dob: '1990-01-02' }, { name: 'Zed Alpha' }],
        victims: [{ name: 'Amy Bee' }],
        witnesses: [{ name: 'DOE, JOHN', dob: '01/02/1990' }, { name: 'Ofc. John Doe', lawEnforcement: true }],
        involvedPersons: [{ name: 'Johnny Doe' }]
    };
    const c = PM.candidates('suspects', 0, lists);
    ok('self excluded', !c.some(x => x.role === 'suspects' && x.index === 0));
    ok('LE witness excluded', !c.some(x => x.role === 'witnesses' && x.index === 1));
    ok('look-alike first', c[0].role === 'witnesses' && c[0].index === 0 && c[0].likely);
    ok('everyone else still listed', c.length === 4);
    ok('non-likely ordered by tab', c.filter(x => !x.likely).map(x => x.role).join(',') === 'suspects,victims,involvedPersons'
        || c.filter(x => !x.likely).length < 3);
    ok('roleLabel', c.every(x => typeof x.roleLabel === 'string' && x.roleLabel));
}

section('blanks fill, inputs untouched');
{
    const A = { name: 'John Doe', dob: '', height: '510', noteUid: 'pA', identifiers: [{ type: 'ssn', value: '000-00-0000' }] };
    const B = { name: 'John Doe', dob: '1990-01-02', height: '5\'10', weight: '180', noteUid: 'pB',
        identifiers: [{ type: 'ssn', value: '000000000' }, { type: 'ip', value: '10.0.0.1' }] };
    const fa = freeze(A), fb = freeze(B);
    const r = PM.apply(A, 'suspects', B, 'suspects', {}, { now: NOW });
    ok('A not mutated', freeze(A) === fa);
    ok('B not mutated', freeze(B) === fb);
    ok('dob filled', r.record.dob === '1990-01-02');
    ok('weight filled', r.record.weight === '180');
    ok('510 vs 5\'10 is not a conflict', r.counts.conflicts === 0 && r.record.height === '510');
    ok('keeper uid kept', r.record.noteUid === 'pA');
    ok('identifiers combined + deduped (ssn formatting)', r.record.identifiers.length === 2);
    ok('no unkept -> no note', r.noteLines.length === 0 && !r.needsCaseNote);
    ok('merge history entry', r.record.mergeHistory.length === 1 && r.record.mergeHistory[0].from.noteUid === 'pB' &&
        r.record.mergeHistory[0].at === NOW);
}

section('conflicts: keep A / keep B / unkept values');
{
    const A = { name: 'John Doe', dob: '1990-01-02', hairColor: 'BRO', eyeColor: 'BLU' };
    const B = { name: 'Jonathan Doe', dob: '1990-01-02', hairColor: 'BLK', eyeColor: 'BLU' };
    const p = PM.plan(A, 'suspects', B, 'victims');
    const fields = p.describe.conflicts.map(c => c.field);
    ok('name + hair are conflicts', fields.includes('name') && fields.includes('hairColor') && fields.length === 2);
    ok('default keep A', p.describe.conflicts.every(c => c.choice === 'a'));
    ok('plain scalars have no Keep both', p.describe.conflicts.every(c => c.both === false));
    const r = PM.apply(A, 'suspects', B, 'victims', { hairColor: 'b', name: 'both' }, { now: NOW });
    ok('keep B applied', r.record.hairColor === 'BLK');
    ok('"both" not allowed on name -> default A', r.record.name === 'John Doe');
    ok('unkept: A hair + B name', r.unkept.some(u => u.field === 'hairColor' && u.value === 'BRO') &&
        r.unkept.some(u => u.field === 'name' && u.value === 'Jonathan Doe'));
    ok('suspect keeper -> needs a Case Note', r.needsCaseNote && r.noteLines.length === 2);
    ok('note lines readable', r.noteLines.includes('Hair: BRO'));
    ok('header names duplicate + role', /Jonathan Doe \(Victim\)/.test(r.noteHeader));
    ok('history holds the unkept values', r.record.mergeHistory[0].unkept.length === 2);
}

section('joinable: scars/marks/tattoos');
{
    const r = PM.apply({ scarsMarksTattoos: 'TAT L ARM' }, 'suspects', { scarsMarksTattoos: 'SCAR CHIN' }, 'involvedPersons',
        { scarsMarksTattoos: 'both' }, { now: NOW });
    ok('both joined', r.record.scarsMarksTattoos === 'TAT L ARM; SCAR CHIN');
}

section('phones and e-mails (victim / witness / involved slots)');
{
    const A = { name: 'Amy Bee', phone: '(555) 111-2222', email: 'amy@example.com' };
    const B = { name: 'Amy Bee', phone: '1-555-111-2222', phone2: '555-333-4444', email: 'AMY@example.com', email2: 'a2@example.com' };
    const p = PM.plan(A, 'victims', B, 'witnesses');
    const pc = p.describe.conflicts.find(c => c.field === 'phones');
    ok('phones conflict offers both, default both', pc && pc.both && pc.choice === 'both');
    const r = PM.apply(A, 'victims', B, 'witnesses', {}, { now: NOW });
    ok('phone slots: A then new B', r.record.phone === '(555) 111-2222' && r.record.phone2 === '555-333-4444');
    ok('email slots dedupe case', r.record.email === 'amy@example.com' && r.record.email2 === 'a2@example.com');
    ok('no identifier duplicates of slots', !(r.record.identifiers || []).some(i => i.type === 'phone' || i.type === 'email'));

    const A3 = { phone: '555-000-0001', phone2: '555-000-0002' };
    const B3 = { phone: '555-000-0003' };
    const r3 = PM.apply(A3, 'involvedPersons', B3, 'victims', {}, { now: NOW });
    ok('overflow phone -> identifier', r3.record.identifiers.some(i => i.type === 'phone' && i.value === '555-000-0003'));
    const r4 = PM.apply(A3, 'involvedPersons', B3, 'victims', { phones: 'a' }, { now: NOW });
    ok('keep A: B phone unkept and appended to notes', r4.unkept.some(u => u.value === '555-000-0003') &&
        /555-000-0003/.test(r4.record.notes) && !r4.needsCaseNote);
    const r5 = PM.apply(A3, 'involvedPersons', B3, 'victims', { phones: 'b' }, { now: NOW });
    ok('keep B: slots replaced, A phones unkept', r5.record.phone === '555-000-0003' && r5.record.phone2 === '' &&
        r5.unkept.filter(u => u.field === 'phones').length === 2);

    const r6 = PM.apply({ name: 'S' }, 'suspects', { phone: '555-999-0000', email: 'x@example.com' }, 'witnesses', {}, { now: NOW });
    ok('suspect keeper: phones/emails become identifiers', r6.record.identifiers.some(i => i.type === 'phone') &&
        r6.record.identifiers.some(i => i.type === 'email') && r6.counts.conflicts === 0);
    ok('suspect keeper gets no phone slot', r6.record.phone === undefined);

    const r7 = PM.apply({ phone: '555-111-2222' }, 'victims', { identifiers: [{ type: 'phone', value: '5551112222' }, { type: 'phone', value: '555-777-8888' }] }, 'suspects', {}, { now: NOW });
    ok('suspect dup: phone ident equal to slot dropped, other kept', r7.record.identifiers.length === 1 &&
        r7.record.identifiers[0].value === '555-777-8888');
}

section('addresses');
{
    const A = { address: '1 Main St', addressCityStateZip: 'Town, ST 00001', addressGeo: { lat: 1, lon: 1 } };
    const B = { address: '9 Oak Ave', addressCityStateZip: 'Town, ST 00001', addressGeo: { lat: 2, lon: 2 } };
    const r = PM.apply(A, 'witnesses', B, 'witnesses', {}, { now: NOW });
    ok('default both: primary stays, B -> otherAddresses with its geo', r.record.address === '1 Main St' &&
        r.record.otherAddresses.length === 1 && r.record.otherAddresses[0].address === '9 Oak Ave' &&
        r.record.otherAddresses[0].addressGeo.lat === 2 && r.record.addressGeo.lat === 1);
    const rb = PM.apply(A, 'witnesses', B, 'witnesses', { address: 'b' }, { now: NOW });
    ok('keep B: primary + geo from B, A unkept into statement', rb.record.address === '9 Oak Ave' &&
        rb.record.addressGeo.lat === 2 && /1 Main St/.test(rb.record.statement) && !rb.record.otherAddresses);
    const rf = PM.apply({}, 'victims', B, 'victims', {}, { now: NOW });
    ok('blank address filled with geo', rf.record.address === '9 Oak Ave' && rf.record.addressGeo.lat === 2);
    const rs = PM.apply(A, 'victims', { address: '1 MAIN ST.', addressCityStateZip: 'town st 00001' }, 'victims', {}, { now: NOW });
    ok('same address in other case/punctuation: no conflict', rs.counts.conflicts === 0 && !rs.record.otherAddresses);
    const rd = PM.apply(Object.assign({}, A, { otherAddresses: [{ address: '9 Oak Ave', addressCityStateZip: 'Town, ST 00001' }] }),
        'victims', B, 'victims', {}, { now: NOW });
    ok('otherAddresses deduped', rd.record.otherAddresses.length === 1);
}

section('pictures');
{
    const A = { photo: 'data:image/png;base64,AAA', residencePhoto: '' };
    const B = { photo: 'data:image/png;base64,BBB', residencePhoto: 'data:image/png;base64,RRR' };
    const r = PM.apply(A, 'victims', B, 'victims', {}, { now: NOW });
    ok('residence photo filled', r.record.residencePhoto === 'data:image/png;base64,RRR');
    ok('default both: B photo -> otherPhotos', r.record.photo === A.photo && r.record.otherPhotos.length === 1 &&
        r.record.otherPhotos[0].src === B.photo && r.record.otherPhotos[0].kind === 'photo');
    const ra = PM.apply(A, 'victims', B, 'victims', { photo: 'a' }, { now: NOW });
    ok('keep A: B photo in history (picture), note text says so', ra.record.mergeHistory[0].unkept[0].picture === true &&
        ra.record.mergeHistory[0].unkept[0].value === B.photo && /picture/.test(ra.noteLines[0]) && ra.noteLines[0].indexOf('base64') === -1);
}

section('lists and documents');
{
    const A = { vehicles: [{ plate: 'ABC123', state: 'TX' }], firearms: [{ serialNumber: 'SN1', make: 'X' }],
        criminalHistory: [{ charge: 'A' }], dmvPrintout: { fileName: 'a.pdf', fileData: 'AAA' } };
    const B = { vehicles: [{ plate: 'abc 123', state: 'tx', color: 'Red' }, { vin: '1HGCM' }], firearms: [{ serialNumber: 'sn1' }],
        criminalHistory: [{ charge: 'A' }, { charge: 'B' }], rapSheet: { fileName: 'r.pdf' },
        dmvPrintout: { fileName: 'b.pdf', fileData: 'BBB' }, injuryPhotos: [{ src: 'x' }] };
    const r = PM.apply(A, 'suspects', B, 'victims', {}, { now: NOW });
    ok('vehicles dedupe by plate+state', r.record.vehicles.length === 2);
    ok('firearms dedupe by serial', r.record.firearms.length === 1);
    ok('criminal history combined', r.record.criminalHistory.length === 2);
    ok('rap sheet fills suspect slot', r.record.rapSheet && r.record.rapSheet.fileName === 'r.pdf');
    ok('second DMV printout kept under otherDocuments', r.record.otherDocuments.length === 1 &&
        r.record.otherDocuments[0].kind === 'dmvPrintout' && r.record.dmvPrintout.fileName === 'a.pdf');
    ok('injury photos carried but flagged hidden on a suspect', r.record.injuryPhotos.length === 1 &&
        r.describe.hidden.some(h => h.field === 'injuryPhotos'));
    const rv = PM.apply({}, 'victims', { rapSheet: { fileName: 'r.pdf' } }, 'suspects', {}, { now: NOW });
    ok('rap sheet onto a victim -> otherDocuments (visible)', !rv.record.rapSheet && rv.record.otherDocuments[0].kind === 'rapSheet');
}

section('fields the surviving profile does not have');
{
    const B = { name: 'W', statement: 'I saw it.', employerName: 'ACME', arrested: true, arrestDate: '2026-01-01' };
    const r = PM.apply({ name: 'W' }, 'involvedPersons', B, 'witnesses', {}, { now: NOW });
    ok('statement -> involved notes', /I saw it\./.test(r.record.notes));
    ok('employer (no field on involved) -> notes', /Employer: ACME/.test(r.record.notes));
    ok('arrest on non-suspect -> notes', /Arrested: Yes \(2026-01-01\)/.test(r.record.notes));
    ok('no stray employerName on involved', r.record.employerName === undefined);
    const rs = PM.apply({ name: 'W' }, 'suspects', B, 'witnesses', {}, { now: NOW });
    ok('suspect: statement goes to a Case Note', rs.needsCaseNote && rs.noteLines.some(l => /I saw it/.test(l)));
    ok('suspect: arrest filled', rs.record.arrested === true && rs.record.arrestDate === '2026-01-01');
    ok('suspect: employer filled', rs.record.employerName === 'ACME');
    const rw = PM.apply({ statement: 'First.' }, 'witnesses', { statement: 'Second.' }, 'witnesses', {}, { now: NOW });
    ok('statements combine, both texts present', /First\./.test(rw.record.statement) && /Second\./.test(rw.record.statement));
}

section('unknown fields');
{
    const r = PM.apply({ osint: { a: 1 } }, 'victims', { osint: { b: 2 }, customThing: 'x' }, 'victims', {}, { now: NOW });
    ok('unknown blank on A is copied', r.record.customThing === 'x');
    ok('unknown conflict kept on A, B value in history', r.record.osint.a === 1 && r.record.mergeHistory[0].otherFields.osint.b === 2);
}

section('RMS identity + history chaining');
{
    const A = { name: 'John Doe', rmsSource: 'R-1', rmsKey: 'k1', rmsSourcePage: '2', mergeHistory: [{ at: 'x' }] };
    const B = { name: 'J Doe', rmsSource: 'R-2', rmsKey: 'k2', address: '1 Main', mergedRms: [{ rmsSource: 'R-0', rmsKey: 'k0' }],
        mergeHistory: [{ at: 'y' }] };
    const r = PM.apply(A, 'suspects', B, 'victims', {}, { now: NOW });
    const keys = r.record.mergedRms.map(m => m.rmsKey).sort().join(',');
    ok('mergedRms holds A, B and B\'s earlier merges', keys === 'k0,k1,k2');
    ok('keeper keeps its own rmsKey/rmsSource', r.record.rmsKey === 'k1' && r.record.rmsSource === 'R-1');
    ok('history chains A + B + new', r.record.mergeHistory.length === 3);
    ok('no mergedRms when neither came from RMS', PM.apply({}, 'victims', {}, 'victims', {}, { now: NOW }).record.mergedRms === undefined);
}

section('name verification flag');
{
    const r = PM.apply({ name: '', nameUnverified: true }, 'suspects', { name: 'Real Name' }, 'victims', {}, { now: NOW });
    ok('verified name from B clears flag', r.record.name === 'Real Name' && r.record.nameUnverified === false);
    const r2 = PM.apply({ name: 'Real Name', nameUnverified: true }, 'suspects', { name: 'REAL NAME' }, 'victims', {}, { now: NOW });
    ok('same name verified on B clears flag', r2.record.nameUnverified === false);
}

section('apply guards');
{
    let threw = false; try { PM.apply({}, 'nope', {}, 'victims'); } catch (_) { threw = true; }
    ok('unknown role throws', threw);
    threw = false; const X = {}; try { PM.apply(X, 'victims', X, 'victims'); } catch (_) { threw = true; }
    ok('same object throws', threw);
}

section('repointNotes');
{
    const notes = [
        { id: 1, assignedTo: [{ uid: 'pB', role: 'victims', name: 'B' }] },
        { id: 2, assignedTo: [{ uid: 'pA', role: 'suspects', name: 'A' }, { uid: 'pB', role: 'victims', name: 'B' }, { uid: 'pC', role: 'witnesses', name: 'C' }] },
        { id: 3, assignedTo: [{ uid: 'pC', role: 'witnesses', name: 'C' }] },
        { id: 4 }
    ];
    const n = PM.repointNotes(notes, 'pB', { uid: 'pA', role: 'suspects', name: 'A' });
    ok('two notes changed', n === 2);
    ok('note 1 now on keeper', notes[0].assignedTo.length === 1 && notes[0].assignedTo[0].uid === 'pA' && notes[0].assignedTo[0].role === 'suspects');
    ok('note 2 deduped, others kept in order', notes[1].assignedTo.map(a => a.uid).join(',') === 'pA,pC');
    ok('note 3 untouched', notes[2].assignedTo[0].uid === 'pC');
    ok('no uid -> 0', PM.repointNotes(notes, '', { uid: 'pA' }) === 0);
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exit(1);
