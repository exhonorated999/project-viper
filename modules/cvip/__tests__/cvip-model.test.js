/**
 * NCMEC CVIP submission — the pure model (modules/cvip/cvip-model.js).
 * Synthetic people and cases only.
 */
const fs = require('fs');
const path = require('path');
const M = require(path.join(__dirname, '..', 'cvip-model.js'));

let passed = 0, failed = 0;
function ok(label, cond) {
    if (cond) { passed++; console.log('  PASS  ' + label); }
    else { failed++; console.log('  FAIL  ' + label); }
}
function section(name) { console.log('\n[' + name + ']'); }
const NOW = new Date('2026-12-18T15:00:00.000Z');
const OLD_TERM = Buffer.from('Y2hpbGQgcG9ybm9ncmFwaHk=', 'base64').toString();   // the retired wording, never written out
const has = (o, s) => JSON.stringify(o).toLowerCase().indexOf(String(s).toLowerCase()) >= 0;

/* ── synthetic case ─────────────────────────────────────────────── */
function raw(over) {
    return Object.assign({
        caseObj: { caseNumber: 'TEST-2026-0001', icac: true, locationOfOccurrence: '100 Sample St\nTestville, ZZ 99999',
            synopsis: 'Synthetic summary for tests.', cybertipNumber: '111' },
        victims: [
            { name: 'Quinby Testchild', dob: '2012-03-04', sex: 'F', race: 'W', addressCityStateZip: 'Testville ZZ 99998' },
            { name: 'Orrin Samplekid', dob: '2014-07-09', sex: 'M' }
        ],
        suspects: [
            { name: 'Adult Fakeperson', dob: '1980-01-01', sex: 'M', race: 'W',
                identifiers: [{ type: 'email', platform: 'Mailz', value: 'a@example.test' }, { type: 'ssn', value: '000-00-0000' }, { type: 'ip', value: '192.0.2.1' }] },
            { name: 'Young Minorfake', dob: '2011-05-05', sex: 'M' }
        ],
        cyberTips: [{ reportNumber: '222' }, { reportNumber: '111' }],
        devices: [{ id: 'dev1', makeModel: 'Acme Phone', modelNumber: 'AP-1', deviceCategory: 'Phone' }, { id: 'dev2', makeModel: 'Acme Laptop' }],
        profile: { userInfo: { officerName: 'Det. Example' }, agencyProfile: { agencyName: 'Sample PD', agencyAddress: '1 Test Plaza\nTestville ZZ 99999',
            affiantPhone: '555-0100', affiantEmail: 'det@example.test', affiantName: 'Other Name' } }
    }, over || {});
}
const SRC = M.sources(raw());
const by = 'Det. Example';

section('exports + gate');
ok('UMD sets globalThis.CvipModel', globalThis.CvipModel === M);
ok('available only when icac === true', M.available({ icac: true }) && !M.available({ icac: 'true' }) && !M.available({}) && !M.available(null) && !M.available({ icac: 1 }));
ok('cybertip-only case is not available', !M.available({ cybertipNumber: '1', icac: false }));
ok('store key', M.storeKey('c1') === 'cvipSubmissions_c1');
ok('form version', M.FORM_VERSION === 'May 2024');

section('wording');
{
    const src = fs.readFileSync(path.join(__dirname, '..', 'cvip-model.js'), 'utf8');
    ok('model source never has the retired wording', src.toLowerCase().indexOf(OLD_TERM) < 0);
    ok('initiation labels use CSAM', M.INITIATION.filter(o => /CSAM/.test(o.label)).length === 3);
    ok('no label has the retired wording', !has([M.INITIATION, M.FIELDS, M.APPS], OLD_TERM));
    ok('15 apps in form order', M.APPS.length === 15 && M.APPS[0].key === 'website' && M.APPS[14].key === 'livestream');
    ok('7 initiation boxes', M.INITIATION.length === 7);
    ok('every field has a section', M.FIELD_KEYS.every(k => M.SECTIONS.some(s => s.key === M.FIELDS[k].sec)));
}

section('sources');
ok('case number', SRC.case.caseNumber === 'TEST-2026-0001');
ok('location one line', SRC.case.location === '100 Sample St, Testville, ZZ 99999');
ok('zip from location', SRC.case.zip === '99999');
ok('profile name order (officerName first)', SRC.profile.name === 'Det. Example');
ok('profile falls back to affiantName', M.sources(raw({ profile: { agencyProfile: { affiantName: 'Aff Name' } } })).profile.name === 'Aff Name');
ok('profile falls back to customer name', M.sources(raw({ profile: { customerName: 'Cust' } })).profile.name === 'Cust');
ok('tips de-duplicated', SRC.tips.join(',') === '222,111');
ok('victims fingerprint', SRC.victims[0].ref.fingerprint === 'quinby testchild|20120304');
ok('victim zip', SRC.victims[0].currentZip === '99998');
ok('R4 excludes ssn, formats email + ip', SRC.suspects[0].accountsAndIps === 'Email (Mailz): a@example.test; IP: 192.0.2.1');
ok('devices make/model', SRC.devices[0].make === 'Acme Phone' && SRC.devices[0].model === 'AP-1' && SRC.devices[1].model === '');

section('dates + ages');
ok('parse ISO', M.parseDate('2020-02-29').iso === '2020-02-29');
ok('parse M/D/YYYY', M.parseDate('3/4/2012').iso === '2012-03-04');
ok('reject 2/30', M.parseDate('2021-02-30') === null);
ok('reject year 1800', M.parseDate('1800-01-01') === null);
ok('fmtDate MM/DD/YYYY', M.fmtDate('2012-03-04') === '03/04/2012');
ok('fmtDate keeps junk as typed', M.fmtDate('spring') === 'spring');
ok('ageAt before birthday', M.ageAt('2012-03-04', '2020-03-03') === 7);
ok('ageAt on birthday', M.ageAt('2012-03-04', '2020-03-04') === 8);
ok('age range single', M.ageRange('2012-03-04', '2020-04-01', '2020-05-01') === '8');
ok('age range span uses en dash', M.ageRange('2012-03-04', '2020-01-01', '2021-06-01') === '7\u20139');
ok('age range only from', M.ageRange('2012-03-04', '2020-04-01', '') === '8');
ok('age range no dates = empty', M.ageRange('2012-03-04', '', '') === '');
ok('age range no dob = empty', M.ageRange('', '2020-01-01', '2021-01-01') === '');
ok('age range reversed = empty', M.ageRange('2012-03-04', '2021-01-01', '2020-01-01') === '');
ok('age range before birth = empty', M.ageRange('2012-03-04', '2010-01-01', '2011-01-01') === '');
ok('age range junk date = empty', M.ageRange('2012-03-04', 'soon', '2021-01-01') === '');
ok('zip / whole / email checks', M.isZip('12345') && M.isZip('12345-6789') && !M.isZip('1234') && M.isWhole('12') && !M.isWhole('1.5') && M.isEmail('a@b.co') && !M.isEmail('a@b'));

section('create + numbering');
let list = [];
const s1 = M.create(SRC, { list, by, now: NOW });
list.push(s1);
ok('number 1, draft, original', s1.number === 1 && s1.status === 'draft' && s1.type === 'original');
ok('auto P1..P5', s1.fields.P1.value === 'Det. Example' && s1.fields.P2.value === 'Sample PD' && s1.fields.P3.value === '1 Test Plaza, Testville ZZ 99999' && s1.fields.P4.value === '555-0100' && s1.fields.P5.value === 'det@example.test');
ok('auto C1..C3, B1', s1.fields.C1.value === 'TEST-2026-0001' && s1.fields.C3.value === '99999' && s1.fields.B1.value === 'Synthetic summary for tests.');
ok('auto C9 / A9 tips', s1.fields.C9.value === '222, 111' && s1.fields.A9.value === '222, 111');
ok('auto A8 ticks CyberTipline Report', JSON.stringify(s1.fields.A8.value) === '["cybertip"]');
ok('no tips → A8 empty', M.create(M.sources(raw({ cyberTips: [], caseObj: { caseNumber: 'X', icac: true } })), {}).fields.A8.value.length === 0);
ok('manual fields blank + manual source', s1.fields.S1.value === '' && s1.fields.S1.source === 'manual' && s1.fields.P1.source === 'profile');
ok('sources recorded', s1.fields.C1.sourceValue === 'TEST-2026-0001' && s1.fields.C1.edited === false);
ok('history created', s1.history.length === 1 && s1.history[0].action === 'created' && s1.history[0].by === by);
ok('no children → C5 empty', s1.fields.C5.value === '');
M.setField(s1, 'P6', 'email'); M.setField(s1, 'P7', 'already');
const s2 = M.create(SRC, { list, by, now: NOW });
list.push(s2);
ok('second is #2', s2.number === 2);
ok('P6/P7 carried from latest', s2.fields.P6.value === 'email' && s2.fields.P7.value === 'already');
ok('nextNumber after delete keeps max+1', M.nextNumber([{ number: 1 }, { number: 5 }]) === 6);
ok('byNumber / byId', M.byNumber(list, 2) === s2 && M.byId(list, s1.id) === s1);

section('duplicate / supplemental');
{
    const d = M.duplicate(list, s1, { by, now: NOW });
    ok('copy gets next number, draft, new id', d.number === 3 && d.status === 'draft' && d.id !== s1.id);
    ok('copy history', d.history.length === 1 && d.history[0].detail === 'Copy of #1');
    ok('copy exports cleared', d.exports.length === 0);
    ok('copy does not share field objects', (M.setField(d, 'S4', 'Op X'), s1.fields.S4.value === ''));
    const sp = M.duplicate(list, s1, { by, now: NOW, supplemental: true });
    ok('supplemental type + link', sp.type === 'supplemental' && sp.supplementsId === s1.id);
    ok('supplemental history', sp.history[0].detail === 'Supplemental to #1 (copy of #1)');
    const rows = M.listRows(list.concat([sp]));
    ok('list rows newest first', rows[0].number === 3 && rows[0].supplementsNumber === 1);
}

section('status + delete + history');
{
    const s = M.create(SRC, { list: [], by, now: NOW });
    ok('draft can delete', M.canDelete(s));
    M.touched(s, { by, now: NOW });
    ok('touched draft = Edited', s.history[s.history.length - 1].detail === 'Edited');
    M.recordExport(s, { kind: 'exported', fileName: 'CVIP-Submission_X_2026-12-18.pdf', pdfSha256: 'ab'.repeat(32) }, { by, now: NOW });
    ok('export → exported', s.status === 'exported' && M.lastExport(s).fileName === 'CVIP-Submission_X_2026-12-18.pdf');
    ok('export history has file + hash', s.history[s.history.length - 1].fileName && s.history[s.history.length - 1].pdfSha256.length === 64);
    ok('exported cannot delete', !M.canDelete(s));
    M.touched(s, { by, now: NOW });
    ok('edit after export says so', /^Edited after export on 12\/18\/2026$/.test(s.history[s.history.length - 1].detail));
    M.recordExport(s, { kind: 'printed', exportAnyway: 2 }, { by, now: NOW });
    ok('printed + export anyway count', /Opened for printing \(Export anyway: 2 items brought forward\)/.test(s.history[s.history.length - 1].detail));
    ok('mark submitted needs a real date', M.markSubmitted(s, 'whenever', '', {}) === false && s.status === 'exported');
    ok('mark submitted', M.markSubmitted(s, '12/18/2026', 'via portal', { by }) && s.status === 'submitted' && s.submittedDate === '2026-12-18');
    ok('submitted history', /Marked submitted \(sent 12\/18\/2026\)/.test(s.history[s.history.length - 1].detail));
    ok('undo submitted', M.undoSubmitted(s, { by }) && s.status === 'exported' && s.submittedDate === null);
    ok('undo again = false', !M.undoSubmitted(s, {}));
    ok('remove', M.remove([s, s1], s.id).length === 1);
}

section('normalize');
{
    const n = M.normalize({ number: 'x', status: 'weird', fields: { S3: { value: 'bad' }, C8: { value: 'bad' } } });
    ok('repairs number/status', n.number === 1 && n.status === 'draft');
    ok('repairs object field', typeof n.fields.S3.value === 'object' && Array.isArray(n.fields.S3.value.ticked));
    ok('repairs array field', Array.isArray(n.fields.C8.value));
    ok('every field exists', M.FIELD_KEYS.every(k => n.fields[k] && 'value' in n.fields[k]));
    ok('normalizeList drops junk', M.normalizeList([null, 5, {}]).length === 1);
}

section('children rows');
const s = M.create(SRC, { list: [], by, now: NOW });
M.setField(s, 'C6', { from: '2020-04-01', to: '2021-06-01' });
ok('pick victim', M.pick(s, 'victims', SRC.victims[0], true));
ok('pick twice = false', !M.pick(s, 'victims', SRC.victims[0], true));
M.pick(s, 'victims', SRC.victims[1], true);
ok('isPicked', M.isPicked(s, 'victims', SRC.victims[1]));
ok('C5 follows rows', s.fields.C5.value === '2');
ok('child row copies dob/gender/zip', s.victims[0].dob === '2012-03-04' && s.victims[0].gender === 'F' && s.victims[0].currentZip === '99998');
ok('child row has no name field', !('name' in s.victims[0]));
ok('age range computed', s.victims[0].ageRange === '8\u20139' && s.victims[1].ageRange === '5\u20136');
ok('Child # locked', !M.setRowValue(s, 'victims', s.victims[0].rowId, 'childNumber', '9'));
M.setRowValue(s, 'victims', s.victims[1].rowId, 'ageRange', '5');
ok('typed age range kept on recalc', (M.setField(s, 'C6', { from: '2020-01-01', to: '2020-02-01' }), s.victims[1].ageRange === '5' && s.victims[0].ageRange === '7'));
M.recalcAges(s, true, s.victims[1].rowId);
ok('force recalc one row', s.victims[1].ageRange === '5' && s.victims[1].ageRangeEdited === false);
M.setRowValue(s, 'victims', s.victims[0].rowId, 'gender', 'Female');
ok('row edit marks edited', s.victims[0].edited.gender === true);
const manual = M.addManualRow(s, 'victims');
ok('manual row', manual && !manual.victimRef && s.fields.C5.value === '3');
ok('moveRow', M.moveRow(s, 'victims', manual.rowId, -1) && s.victims[1] === manual && !M.moveRow(s, 'victims', s.victims[0].rowId, -1));
ok('removeRow', M.removeRow(s, 'victims', manual.rowId) && s.fields.C5.value === '2');
M.setField(s, 'C5', '4');
ok('typed C5 is edited and stays', s.fields.C5.edited && (M.addManualRow(s, 'victims'), s.fields.C5.value === '4'));
M.removeRow(s, 'victims', s.victims[2].rowId);
ok('C5 typed = rows → not edited', (M.setField(s, 'C5', '2'), !s.fields.C5.edited));
ok('childLabel', M.childLabel(0) === 'Child 1');

section('reported persons + juvenile');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.pick(r, 'reportedPersons', SRC.suspects[0], true);
    M.pick(r, 'reportedPersons', SRC.suspects[1], true);
    ok('adult keeps name', r.reportedPersons[0].name === 'Adult Fakeperson');
    ok('adult accounts copied', r.reportedPersons[0].accountsAndIps.indexOf('a@example.test') >= 0);
    ok('juvenile by DOB has name left off', r.reportedPersons[1].name === '');
    ok('isJuvenile by DOB', M.isJuvenile(r.reportedPersons[1], '2026-12-18') && !M.isJuvenile(r.reportedPersons[0], '2026-12-18'));
    ok('DOB wins over checkbox', !M.isJuvenile({ dob: '1980-01-01', juvenile: true }, '2026-12-18'));
    ok('no DOB uses checkbox', M.isJuvenile({ dob: '', juvenile: true }, '2026-12-18') && !M.isJuvenile({ dob: '' }, '2026-12-18'));
    ok('juvenileByDob', M.juvenileByDob(r.reportedPersons[1]) && !M.juvenileByDob({ dob: 'x' }));
    ok('asOf = submission created date', M.asOfOf(r) === '2026-12-18');
    const p = M.printable(r);
    ok('printable juvenile = gender only', p.reportedPersons[1].nameGender === 'M');
    ok('printable adult = name, gender', p.reportedPersons[0].nameGender === 'Adult Fakeperson, M');
    M.setRowValue(r, 'reportedPersons', r.reportedPersons[1].rowId, 'name', 'Typed Name');
    const c = M.check(r);
    ok('name typed in juvenile row blocks', c.blocking.some(x => x.code === 'juvenile-name' && x.goto === 'row:reportedPersons:' + r.reportedPersons[1].rowId));
    ok('juvenile block message has no name', !has(c.blocking, 'Typed Name') && !has(c.blocking, 'Minorfake'));
    ok('printable still leaves juvenile name off', M.printable(r).reportedPersons[1].nameGender === 'M');
    M.setRowValue(r, 'reportedPersons', r.reportedPersons[1].rowId, 'name', '');
    M.setField(r, 'B1', 'Contact with Young Minorfake was made.');
    const c2 = M.check(r);
    ok('juvenile full name in text brought forward', c2.forward.some(x => x.code === 'juvenile-name-text' && x.goto === 'f:B1'));
    ok('juvenile text message has no name', !has(c2.forward, 'Minorfake'));
    const m = M.addManualRow(r, 'reportedPersons');
    M.setRowValue(r, 'reportedPersons', m.rowId, 'juvenile', 1);
    ok('manual juvenile checkbox', m.juvenile === true && M.isJuvenile(m, '2026-12-18'));
}

section('self-production');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.pick(r, 'reportedPersons', SRC.suspects[0], true);
    M.setField(r, 'A1', ['rso']);
    ok('turn on', M.setSelfProduction(r, true) && r.reportedPersons.length === 0 && r.fields.A1.value.length === 0);
    ok('cannot add RP while on', !M.pick(r, 'reportedPersons', SRC.suspects[0], true) && M.addManualRow(r, 'reportedPersons') === null);
    ok('printable RP blank', M.printable(r).reportedPersons.length === 0 && M.printable(r).additionalInfo.reportedPerson.length === 0);
    ok('info item', M.check(r).info.some(x => x.code === 'self-production'));
    ok('turn on twice = false', !M.setSelfProduction(r, true));
    ok('turn off restores', M.setSelfProduction(r, false) && r.reportedPersons.length === 1 && r.fields.A1.value[0] === 'rso' && r.selfProductionKept === null);
    ok('label', /Self-Production/.test(M.SELF_PRODUCTION_LABEL));
}

section('GAI + hard drive reminders');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.setField(r, 'S6', 'yes'); M.setField(r, 'S7', '0');
    ok('gai reminder', M.gaiReminder(r));
    ok('GAI yes + 0 brought forward', M.check(r).forward.some(x => x.code === 'gai-count'));
    M.setField(r, 'S7', '3');
    ok('GAI yes + 3 fine', !M.check(r).forward.some(x => x.code === 'gai-count'));
    M.setField(r, 'S6', 'no');
    ok('GAI no clears count', r.fields.S7.value === '' && !M.gaiReminder(r));
    ok('hard drive not mentioned', !M.hardDriveMentioned(r));
    M.setField(r, 'S3', { ticked: ['harddrive'], counts: { harddrive: '1' }, other: '' });
    ok('hard drive ticked', M.hardDriveMentioned(r));
    M.setField(r, 'S3', { ticked: [], counts: {}, other: 'one external hard-drive' });
    ok('hard drive typed', M.hardDriveMentioned(r));
    ok('media line', M.mediaLine({ ticked: ['dvd', 'harddrive'], counts: { dvd: '2', harddrive: '1' }, other: 'SD card' }) === '2 DVD; 1 hard drive; SD card');
}

section('pull latest');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.pick(r, 'victims', SRC.victims[0], true);
    M.pick(r, 'devices', SRC.devices[0], true);
    M.setField(r, 'C2', 'Edited jurisdiction');
    ok('edited flag', r.fields.C2.edited === true);
    ok('no changes yet', M.changes(r, SRC).length === 0);
    const raw2 = raw();
    raw2.caseObj.locationOfOccurrence = '200 Other Rd, Elsewhere ZZ 88888';
    raw2.caseObj.caseNumber = 'TEST-2026-0002';
    raw2.victims[0].sex = 'Female';
    raw2.devices = [raw2.devices[1]];
    const SRC2 = M.sources(raw2);
    const ch = M.changes(r, SRC2);
    ok('changes found (C1, C2, C3, row gender, device gone)', ch.some(c => c.key === 'C1') && ch.some(c => c.key === 'C2' && c.edited) && ch.some(c => c.key === 'C3') &&
        ch.some(c => c.kind === 'row' && c.key === 'gender') && ch.some(c => c.kind === 'gone' && c.list === 'devices'));
    ok('check info points to pull', M.check(r, { src: SRC2 }).info.some(x => x.code === 'case-changed' && x.goto === 'pull'));
    const res = M.pullLatest(r, SRC2, { by, now: NOW });
    ok('pull applies unedited', r.fields.C1.value === 'TEST-2026-0002' && r.fields.C3.value === '88888' && r.victims[0].gender === 'Female');
    ok('pull keeps edited', r.fields.C2.value === 'Edited jurisdiction' && res.kept === 1);
    ok('pull gone count + row kept', res.gone === 1 && r.devices.length === 1);
    ok('refreshed history', /^Pulled latest from case: \d+ updated, 1 edited kept, 1 no longer in the case$/.test(r.history[r.history.length - 1].detail));
    ok('use case value', M.useCaseValue(r, 'C2', SRC2) && r.fields.C2.value === '200 Other Rd, Elsewhere ZZ 88888' && !r.fields.C2.edited);
    M.setField(r, 'C1', 'Mine');
    ok('keep submission value', M.keepSubmissionValue(r, 'C1', SRC2) && r.fields.C1.value === 'Mine' && r.fields.C1.edited);
    ok('new records counted', M.newRecords(r, SRC2).victims === 1);
    M.setRowValue(r, 'victims', r.victims[0].rowId, 'dob', '2012-03-05');
    const raw3 = raw(); raw3.victims[0].dob = '2012-03-06';
    const SRC3 = M.sources(raw3);
    ok('dob change on renamed fingerprint = gone (identity is name|dob)', M.changes(r, SRC3).some(c => c.kind === 'gone' && c.list === 'victims'));
    ok('case records never written', raw2.victims[0].name === 'Quinby Testchild' && SRC2.victims[0].gender === 'Female');
}

section('name check (victims)');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.pick(r, 'victims', SRC.victims[0], true);
    M.setField(r, 'B1', 'Images of Testchild, Quinby were found.');
    let c = M.check(r);
    ok('reversed full name blocks', c.blocking.some(x => x.code === 'victim-name-full' && x.goto === 'f:B1'));
    ok('block message names Child 1, not the victim', c.blocking.every(x => !has(x, 'Quinby') && !has(x, 'Testchild')) && has(c.blocking, 'Child 1'));
    M.setField(r, 'B1', 'QUINBY TESTCHILD');
    ok('case-insensitive', M.check(r).blocking.length === 1);
    M.setField(r, 'B1', 'Talked to Quinby about it.');
    c = M.check(r);
    ok('single name brought forward, not blocking', c.blocking.length === 0 && c.forward.some(x => x.code === 'victim-name-part'));
    M.setField(r, 'B1', 'Quinbyville is a place.');
    ok('word boundary', !M.check(r).forward.some(x => x.code === 'victim-name-part'));
    M.setField(r, 'B1', '');
    r.victims[0].correspondingFiles = 'folder/quinby_testchild';
    ok('underscore joined is not a full match', !M.check(r).blocking.length);
    r.victims[0].correspondingFiles = 'Quinby Testchild set';
    ok('name in corresponding files blocks with row goto', M.check(r).blocking.some(x => x.goto === 'row:victims:' + r.victims[0].rowId));
    r.victims[0].correspondingFiles = '';
    r.additionalPocs.push(Object.assign(M.blankPoc(), { name: 'Quinby Testchild' }));
    ok('name in additional POC blocks', M.check(r).blocking.some(x => x.goto === 'poc:0' && x.sec === 'poc'));
    ok('counts by section', M.countsBySection(M.check(r)).poc >= 1);
}

section('pre-export check rules');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    const codes = () => M.check(r).forward.map(x => x.code + ':' + x.goto);
    let c = codes();
    ok('images+videos empty', c.indexOf('empty:f:S1') >= 0);
    ok('unanswered GAI / I1 / F1 / A2 / A4 / A10 / P6 / P7', ['S6', 'I1', 'F1', 'A2', 'A4', 'A10', 'P6', 'P7'].every(k => c.indexOf('unanswered:f:' + k) >= 0));
    ok('date identified empty', c.indexOf('empty:f:C4') >= 0);
    ok('no media type', c.indexOf('empty:f:C8') >= 0);
    ok('auto A8 satisfies initiation', c.indexOf('empty:f:A8') < 0 && c.indexOf('ct-empty:f:A9') < 0);
    M.setField(r, 'S1', '1.5'); M.setField(r, 'C3', '123'); M.setField(r, 'C4', '13/45/2020'); M.setField(r, 'P5', 'nope');
    c = codes();
    ok('not whole / bad zip / bad date / bad email', c.indexOf('not-whole:f:S1') >= 0 && c.indexOf('bad-zip:f:C3') >= 0 && c.indexOf('bad-date:f:C4') >= 0 && c.indexOf('bad-email:f:P5') >= 0);
    M.setField(r, 'C6', { from: '2021-01-01', to: '2020-01-01' });
    ok('range order', codes().indexOf('range-order:f:C6') >= 0);
    M.setField(r, 'C5', '3');
    ok('count differs', codes().indexOf('count:f:C5') >= 0);
    M.setField(r, 'A2', 'yes');
    ok('distribution yes, no app', codes().indexOf('apps:f:A3') >= 0);
    M.setField(r, 'A3', { ticked: ['other'], other: '' });
    ok('other ticked empty', codes().indexOf('other-empty:f:A3') >= 0 && codes().indexOf('apps:f:A3') < 0);
    M.setField(r, 'A4', 'yes');
    ok('public yes, no url', codes().indexOf('urls:f:A5') >= 0);
    M.setField(r, 'A9', '');
    ok('cybertip ticked, no CT #', codes().indexOf('ct-empty:f:A9') >= 0);
    M.setField(r, 'P6', 'phone'); M.setField(r, 'P4', '');
    ok('preferred phone, no phone', codes().indexOf('empty:f:P4') >= 0);
    r.additionalPocs.push(Object.assign(M.blankPoc(), { agency: 'X', email: 'bad' }));
    c = codes();
    ok('additional POC no name + bad email', c.indexOf('poc-no-name:poc:0') >= 0 && c.indexOf('bad-email:poc:0') >= 0);
    M.addManualRow(r, 'victims');
    c = codes();
    ok('child dob empty + age range', c.some(x => /^empty:row:victims:/.test(x)) && c.some(x => /^age-range:row:victims:/.test(x)));
    ok('every item has section + text', M.check(r).forward.every(x => x.sec && x.text && x.goto));
    ok('no blocking without names', M.check(r).blocking.length === 0);
}

section('printable');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.setField(r, 'C6', { from: '2020-04-01', to: '2021-06-01' });
    M.pick(r, 'victims', SRC.victims[0], true);
    M.pick(r, 'victims', SRC.victims[1], true);
    M.pick(r, 'devices', SRC.devices[0], true);
    M.setField(r, 'S5', '2026-11-02'); M.setField(r, 'S6', 'no'); M.setField(r, 'C4', '2026-12-01');
    M.setField(r, 'C8', ['webcam', 'digital_photos']);
    M.setField(r, 'A3', { ticked: ['tor', 'email'], other: '' });
    M.setField(r, 'A5', 'http://example.test');
    M.setField(r, 'A6', ['receipt', 'possession']);
    const p = M.printable(r);
    ok('children are Child N only', p.children.map(c => c.label).join(',') === 'Child 1,Child 2');
    ok('no victim name anywhere in printable', !has(p, 'Quinby') && !has(p, 'Testchild') && !has(p, 'Orrin') && !has(p, 'Samplekid'));
    ok('dates MM/DD/YYYY', p.submission.dateSeized === '11/02/2026' && p.caseInfo.dateIdentified === '12/01/2026' && p.children[0].dob === '03/04/2012');
    ok('child count + range', p.caseInfo.childCount === '2' && p.caseInfo.rangeFrom === '04/01/2020');
    ok('checks in form order', p.caseInfo.media.join(',') === 'digital_photos,webcam' && p.additionalInfo.apps.join(',') === 'email,tor' && p.additionalInfo.charges.join(',') === 'possession,receipt');
    ok('URLs only when public = yes', p.additionalInfo.urls === '');
    ok('CT #s when cybertip ticked', p.additionalInfo.ctNumbers === '222, 111');
    M.setField(r, 'A8', ['trading']);
    ok('CT #s dropped when not ticked', M.printable(r).additionalInfo.ctNumbers === '');
    ok('devices', p.additionalInfo.devices.length === 1 && p.additionalInfo.devices[0].make === 'Acme Phone');
    ok('gai count blank when no', p.submission.gaiCount === '');
    ok('empty additional POCs filtered', p.additional.length === 0 && (r.additionalPocs.push(M.blankPoc()), M.printable(r).additional.length === 0));
    ok('printable has no retired wording', !has(p, OLD_TERM));
}

section('history has no victim names');
{
    const r = M.create(SRC, { list: [], by, now: NOW });
    M.pick(r, 'victims', SRC.victims[0], true);
    M.touched(r, { by, now: NOW });
    M.recordExport(r, { fileName: M.fileName('TEST-2026-0001', NOW, 1, false) }, { by, now: NOW });
    M.pullLatest(r, M.sources(raw({ victims: [] })), { by, now: NOW });
    ok('history clean', !has(r.history, 'Quinby') && !has(r.history, 'Testchild'));
}

section('file names');
ok('single', M.fileName('TEST-2026-0001', new Date(2026, 11, 18), 1, false) === 'CVIP-Submission_TEST-2026-0001_2026-12-18.pdf');
ok('multi adds _S<n>', M.fileName('TEST 1', new Date(2026, 11, 18), 2, true) === 'CVIP-Submission_TEST_1_S2_2026-12-18.pdf');
ok('cleans bad chars', M.cleanCaseNumber('A/B:C*D') === 'A_B_C_D' && M.cleanCaseNumber('') === 'Case');
ok('unique name', M.uniqueName('x.pdf', n => n === 'x.pdf' || n === 'x_2.pdf') === 'x_3.pdf' && M.uniqueName('y.pdf', () => false) === 'y.pdf');

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
