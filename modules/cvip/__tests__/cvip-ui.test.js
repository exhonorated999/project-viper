/**
 * NCMEC CVIP submission — the Victims-tab UI (modules/cvip/cvip-ui.js), its CSS
 * and the case-detail wiring. No DOM (jsdom is not installed): the UI renders
 * into a fake element and the actions run against an in-memory store.
 * Synthetic people and cases only.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const M = require(path.join(__dirname, '..', 'cvip-model.js'));
require(path.join(__dirname, '..', 'cvip-ui.js'));
const UI = globalThis.CvipUI;

let passed = 0, failed = 0;
function ok(label, cond) {
    if (cond) { passed++; console.log('  PASS  ' + label); }
    else { failed++; console.log('  FAIL  ' + label); }
}
function section(name) { console.log('\n[' + name + ']'); }
const OLD_TERM = Buffer.from('Y2hpbGQgcG9ybm9ncmFwaHk=', 'base64').toString();   // the retired wording, never written out
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const UI_SRC = read('modules/cvip/cvip-ui.js');
const CSS = read('modules/cvip/cvip.css');
const PAGE = read('case-detail-with-analytics.html');
const AUDIT_SRC = read('modules/audit-log.js');
const VICTIM_WORDS = ['Quinby', 'Testchild', 'Orrin', 'Samplekid'];

/* ── synthetic case ─────────────────────────────────────────────── */
function raw() {
    return {
        caseObj: { id: 'case-ui-1', caseNumber: 'TEST-2026-0002', icac: true, locationOfOccurrence: '100 Sample St\nTestville, ZZ 99999',
            synopsis: 'Synthetic summary for tests.', cybertipNumber: '111', charges: 'Synthetic charge text' },
        victims: [
            { name: 'Quinby Testchild', dob: '2012-03-04', sex: 'F', race: 'W' },
            { name: 'Orrin Samplekid', dob: '2014-07-09', sex: 'M' }
        ],
        suspects: [{ name: 'Adult Fakeperson', dob: '1980-01-01', sex: 'M' }, { name: 'Young Minorfake', dob: '2011-05-05', sex: 'M' }],
        cyberTips: [{ reportNumber: '222' }],
        devices: [{ id: 'dev1', makeModel: 'Acme Phone', modelNumber: 'AP-1' }],
        profile: { userInfo: { officerName: 'Det. Example' }, agencyProfile: { agencyName: 'Sample PD', affiantEmail: 'det@example.test' } }
    };
}

/* ── fake page ctx + element ────────────────────────────────────── */
function makeEnv(opts) {
    const o = opts || {};
    const env = { store: {}, audits: [], toasts: [], confirms: [], pdfReqs: [], backs: 0, saveOk: true, confirmAnswer: true, pdfResult: null };
    const R = raw();
    env.ctx = {
        caseId: () => R.caseObj.id,
        caseNumber: () => R.caseObj.caseNumber,
        caseObj: () => R.caseObj,
        raw: () => R,
        user: () => 'Det. Example',
        load: (k, d) => (k in env.store ? JSON.parse(env.store[k]) : d),
        save: (k, v) => { if (!env.saveOk) return false; env.store[k] = JSON.stringify(v); return true; },
        audit: (e, d) => env.audits.push({ e, d: JSON.parse(JSON.stringify(d)) }),
        toast: (m, t) => env.toasts.push({ m, t }),
        confirm: (m, op) => { env.confirms.push({ m, op }); return Promise.resolve(env.confirmAnswer); },
        back: () => { env.backs++; },
        pdf: (req) => { env.pdfReqs.push(JSON.parse(JSON.stringify(req))); return Promise.resolve(env.pdfResult || { ok: true, fileName: 'CVIP-Submission_TEST-2026-0002_20261218.pdf', filePath: 'X:\\out\\a.pdf', sha256: 'ab'.repeat(32) }); }
    };
    env.el = {
        innerHTML: '', parentElement: null, __cvipWired: false, listeners: {},
        addEventListener(t, f) { this.listeners[t] = f; },
        querySelector(sel) { return sel === '#cvipSentDate' ? { value: o.sentDate == null ? '2026-12-18' : o.sentDate } : (sel === '#cvipSentNote' ? { value: 'synthetic note' } : null); },
        querySelectorAll() { return []; },
        contains() { return true; }
    };
    env.key = M.storeKey(R.caseObj.id);
    env.saved = () => JSON.parse(env.store[env.key] || '[]');
    return env;
}
const tick = () => new Promise(r => setTimeout(r, 0));
const fakeBtn = (attrs) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null) });

function stripPickers(html) {
    let out = '', i = 0;
    const open = '<div class="cvip-picker">';
    for (;;) {
        const s = html.indexOf(open, i);
        if (s < 0) { out += html.slice(i); break; }
        out += html.slice(i, s);
        let depth = 0, j = s;
        const re = /<div\b|<\/div>/g;
        re.lastIndex = s;
        let m;
        while ((m = re.exec(html))) {
            depth += m[0] === '</div>' ? -1 : 1;
            if (depth === 0) { j = re.lastIndex; break; }
        }
        i = j;
    }
    return out;
}
const classesIn = (html) => {
    const set = new Set();
    html.replace(/class="([^"]*)"/g, (_, c) => { c.split(/\s+/).forEach(x => { if (/^cvip-/.test(x)) set.add(x); }); return ''; });
    return set;
};
const allHtml = [];

(async function main() {
    section('exports');
    ok('CvipUI on globalThis', !!UI && typeof UI.open === 'function' && typeof UI.mount === 'function');
    ok('public API', ['open', 'isOpen', 'mount', 'leave', 'flush'].every(k => typeof UI[k] === 'function'));

    section('list view');
    const env = makeEnv();
    UI.open(env.ctx);
    ok('isOpen for this case', UI.isOpen('case-ui-1') && !UI.isOpen('other'));
    UI.mount(env.el, env.ctx);
    ok('wires click/input/change once', ['click', 'input', 'change'].every(t => typeof env.el.listeners[t] === 'function') && !env.el.listeners.keydown);
    ok('empty list text', /No CVIP submissions yet\./.test(env.el.innerHTML));
    ok('list has New + Back to Victims', /data-act="new"/.test(env.el.innerHTML) && /Back to Victims/.test(env.el.innerHTML));
    allHtml.push(env.el.innerHTML);

    section('create');
    UI._actions['new']();
    let list = env.saved();
    ok('new submission saved', list.length === 1 && list[0].number === 1);
    ok('audit cvip_created', env.audits.length === 1 && env.audits[0].e === 'cvip_created' && env.audits[0].d.submission === 1 && env.audits[0].d.caseNumber === 'TEST-2026-0002');
    ok('editor shown', /cvip-editor/.test(env.el.innerHTML) && /CVIP submission #1/.test(env.el.innerHTML));
    ok('every section rendered', M.SECTIONS.every(s => env.el.innerHTML.indexOf('id="cvip-sec-' + s.key + '"') >= 0));
    ok('nav has one button per section', (env.el.innerHTML.match(/class="cvip-nav-item"/g) || []).length === M.SECTIONS.length);
    ok('auto values come from the case', /value="TEST-2026-0002"/.test(env.el.innerHTML) && /value="Det\. Example"/.test(env.el.innerHTML));
    ok('A9 CT # rendered after the cybertip checkbox', env.el.innerHTML.indexOf('data-opt="cybertip"') < env.el.innerHTML.indexOf('data-goto="f:A9"'));
    ok('A6 shows case charges as reference only', /Case charges \(reference only\): Synthetic charge text/.test(env.el.innerHTML));
    ok('S7 disabled until GAI is Yes', /data-goto="f:S7"/.test(env.el.innerHTML) && /cvip-field cvip-disabled" data-goto="f:S7"/.test(env.el.innerHTML));
    allHtml.push(env.el.innerHTML);

    section('pickers + names');
    const st = UI._state;
    let sub = M.byId(st.list, st.editId);
    const src = M.sources(raw());
    M.pick(sub, 'victims', src.victims[0], true, {});
    M.pick(sub, 'victims', src.victims[1], true, {});
    M.pick(sub, 'reportedPersons', src.suspects[0], true, {});
    M.pick(sub, 'devices', src.devices[0], true, {});
    UI._actions['modal-close']();               // re-render
    const ed = env.el.innerHTML;
    allHtml.push(ed);
    ok('victim names shown in the picker', /Quinby Testchild/.test(ed));
    ok('child rows labelled Child 1 / Child 2', /cvip-childno">Child 1</.test(ed) && /cvip-childno">Child 2</.test(ed));
    const outside = stripPickers(ed);
    ok('no victim name outside the pickers', VICTIM_WORDS.every(w => outside.indexOf(w) < 0));
    ok('picker strip removed only pickers', /cvip-editor/.test(outside) && !/cvip-picker/.test(outside));
    ok('C5 follows child rows', sub.fields.C5.value === '2');

    section('typing + leave');
    M.setField(sub, 'S4', 'Operation Synthetic');
    st.dirty = true;
    UI.flush();
    ok('flush saves pending edits', env.saved()[0].fields.S4.value === 'Operation Synthetic');
    ok('flush writes one cvip_updated', env.audits.filter(a => a.e === 'cvip_updated').length === 1);
    M.setField(sub, 'S1', '12');
    st.dirty = true;
    env.saveOk = false;
    UI.flush();
    ok('failed save keeps the edit dirty', st.dirty === true);
    env.saveOk = true;
    UI.flush();
    ok('retry saves', env.saved()[0].fields.S1.value === '12' && st.dirty === false);

    section('modals');
    UI._actions.check();
    let h = env.el.innerHTML;
    allHtml.push(h);
    ok('check modal is a dialog', /class="cvip-modal" role="dialog" aria-modal="true"/.test(h));
    ok('check modal: brought forward section', /Brought forward \(\d+\)/.test(h));
    ok('check modal has Go to field', /data-act="goto"/.test(h));
    UI._actions.pull();
    allHtml.push(env.el.innerHTML);
    ok('pull modal renders', /Pull latest from case/.test(env.el.innerHTML));
    UI._actions.history(sub);
    allHtml.push(env.el.innerHTML);
    ok('history modal lists entries', /History \u2014 submission #1/.test(env.el.innerHTML));
    UI._actions['modal-close']();

    section('blocking stops output');
    M.setField(sub, 'B1', 'Summary naming Quinby Testchild.');
    st.dirty = true;
    const reqs0 = env.pdfReqs.length;
    UI._actions['export'](sub);
    await tick();
    ok('no pdf request while blocking', env.pdfReqs.length === reqs0);
    ok('check modal opened with blocking item', st.modal && st.modal.kind === 'check' && /Blocking/.test(env.el.innerHTML));
    ok('no Export anyway while blocking', !/data-act="output-go"/.test(env.el.innerHTML));
    ok('blocking message names Child 1, not the victim', /linked to Child 1/.test(env.el.innerHTML));
    ok('namebar shows the blocking count', /1 blocking item/.test(env.el.innerHTML));
    UI._actions['output-go'](sub, fakeBtn({ 'data-intent': 'export', 'data-n': '0' }));
    await tick();
    ok('output-go refuses while blocking', env.pdfReqs.length === reqs0);
    M.setField(sub, 'B1', 'Synthetic summary for tests.');
    st.dirty = true;
    UI._actions['modal-close']();

    section('preview');
    UI._actions.preview();
    await tick();
    ok('preview asks main for mode preview', env.pdfReqs.length === reqs0 + 1 && env.pdfReqs[env.pdfReqs.length - 1].mode === 'preview');
    ok('preview records nothing', M.lastExport(M.byId(st.list, sub.id)) == null && sub.status === 'draft');
    ok('preview audits nothing', !env.audits.some(a => a.e === 'cvip_exported' || a.e === 'cvip_printed'));

    section('export');
    UI._actions['export'](sub);
    await tick();
    ok('brought-forward items open the check first', st.modal && st.modal.kind === 'check' && /Export anyway/.test(env.el.innerHTML));
    const n0 = env.pdfReqs.length;
    UI._actions['output-go'](sub, fakeBtn({ 'data-intent': 'export', 'data-n': '3' }));
    await tick(); await tick();
    const req = env.pdfReqs[n0];
    ok('export asks for saveAs', req && req.mode === 'saveAs' && req.caseNumber === 'TEST-2026-0002' && req.multi === false);
    ok('request carries the submission', req && req.submission && req.submission.id === sub.id);
    sub = M.byId(st.list, sub.id);
    ok('status exported', sub.status === 'exported');
    const exp = env.audits.filter(a => a.e === 'cvip_exported');
    ok('audit cvip_exported with file + hash + anyway', exp.length === 1 && exp[0].d.fileName && exp[0].d.sha256 === 'ab'.repeat(32) && exp[0].d.exportAnyway === 3);
    ok('saved modal with Open file / Open folder', st.modal && st.modal.kind === 'saved' && /reveal-open/.test(env.el.innerHTML) && /reveal-show/.test(env.el.innerHTML));
    allHtml.push(env.el.innerHTML);
    UI._actions['reveal-show']();
    await tick();
    const rv = env.pdfReqs[env.pdfReqs.length - 1];
    ok('reveal asks main with the saved path', rv.mode === 'reveal' && rv.action === 'show' && rv.filePath === 'X:\\out\\a.pdf');
    ok('export persisted', env.saved()[0].status === 'exported');

    section('print');
    UI._actions['output-go'](sub, fakeBtn({ 'data-intent': 'print', 'data-n': '1' }));
    await tick(); await tick();
    ok('print asks main for mode print', env.pdfReqs[env.pdfReqs.length - 1].mode === 'print');
    ok('print explains VIPER does not print directly', env.toasts.some(t => /does not print directly/.test(t.m)));
    ok('audit cvip_printed', env.audits.some(a => a.e === 'cvip_printed'));

    section('canceled + failed pdf');
    const hist0 = M.byId(st.list, sub.id).history.length;
    env.pdfResult = { canceled: true };
    UI._actions['output-go'](sub, fakeBtn({ 'data-intent': 'export', 'data-n': '0' }));
    await tick(); await tick();
    ok('canceled Save As records nothing', M.byId(st.list, sub.id).history.length === hist0);
    env.pdfResult = { ok: false, error: 'Synthetic failure <b>' };
    UI._actions['output-go'](sub, fakeBtn({ 'data-intent': 'export', 'data-n': '0' }));
    await tick(); await tick();
    ok('failure toasts (escaped) and records nothing', env.toasts.some(t => /Synthetic failure &lt;b&gt;/.test(t.m)) && M.byId(st.list, sub.id).history.length === hist0);
    env.pdfResult = null;

    section('submitted');
    UI._actions.submitted(sub);
    allHtml.push(env.el.innerHTML);
    ok('submitted modal has a date', /id="cvipSentDate"/.test(env.el.innerHTML));
    UI._actions['submitted-go'](sub);
    ok('status submitted', M.byId(st.list, sub.id).status === 'submitted' && env.saved()[0].status === 'submitted');
    ok('audit cvip_submitted', env.audits.some(a => a.e === 'cvip_submitted' && a.d.submittedDate));
    UI._actions.unsubmit(sub);
    await tick();
    ok('undo submitted asks first', env.confirms.length === 1);
    ok('undo returns to exported', M.byId(st.list, sub.id).status === 'exported' && env.audits.some(a => a.e === 'cvip_unsubmitted'));

    section('duplicate + delete');
    UI._actions.dup(sub);
    ok('duplicate is #2', st.list.length === 2 && M.byId(st.list, st.editId).number === 2);
    ok('audit cvip_duplicated', env.audits.some(a => a.e === 'cvip_duplicated' && a.d.from === 1));
    UI._actions.supp(sub);
    const supp = M.byId(st.list, st.editId);
    ok('supplemental is #3 and points at #1', supp.number === 3 && supp.type === 'supplemental' && supp.supplementsId === sub.id);
    allHtml.push(env.el.innerHTML);
    UI._actions['back-list']();
    h = env.el.innerHTML;
    allHtml.push(h);
    ok('list shows 3 rows', (h.match(/class="cvip-num"/g) || []).length === 3);
    ok('exported row has no Delete', !new RegExp('data-act="delete" data-id="' + sub.id + '"').test(h));
    ok('draft row has Delete', new RegExp('data-act="delete" data-id="' + supp.id + '"').test(h));
    env.confirmAnswer = false;
    UI._actions['delete'](supp);
    await tick();
    ok('delete canceled keeps the draft', st.list.length === 3);
    env.confirmAnswer = true;
    UI._actions['delete'](supp);
    await tick();
    ok('delete removes the draft', st.list.length === 2 && env.saved().length === 2);
    ok('audit cvip_deleted', env.audits.some(a => a.e === 'cvip_deleted' && a.d.submission === 3));
    UI._actions['delete'](sub);
    await tick();
    ok('exported submission cannot be deleted', st.list.length === 2);
    ok('confirm messages are escaped text', env.confirms.every(c => !/</.test(c.m)));

    section('no names leave the editor');
    ok('no audit carries a victim name', VICTIM_WORDS.every(w => JSON.stringify(env.audits).indexOf(w) < 0));
    ok('no toast carries a victim name', VICTIM_WORDS.every(w => JSON.stringify(env.toasts).indexOf(w) < 0));
    ok('history has no victim name', VICTIM_WORDS.every(w => JSON.stringify(env.saved().map(s => s.history)).indexOf(w) < 0));
    ok('no rendered view shows a victim name outside the pickers', allHtml.every(x => VICTIM_WORDS.every(w => stripPickers(x).indexOf(w) < 0)));
    ok('no rendered view has the retired wording', allHtml.every(x => x.toLowerCase().indexOf(OLD_TERM) < 0));

    section('back + leave');
    UI._actions.back();
    ok('Back to Victims closes and calls ctx.back', env.backs === 1 && !UI.isOpen('case-ui-1'));
    UI.open(env.ctx);
    UI.leave();
    ok('leave closes', !UI.isOpen('case-ui-1'));
    UI.leave();
    ok('leave twice is harmless', true);
    const env2 = makeEnv();
    UI.open(env2.ctx);
    UI.mount(env2.el, env2.ctx);
    ok('re-open loads the list from storage', /No CVIP submissions yet/.test(env2.el.innerHTML));
    UI.leave();

    section('rules: source');
    ok('no keyboard handlers or shortcuts', !/keydown|keyup|keypress|accesskey/i.test(UI_SRC));
    ok('offline: no URLs in UI or CSS', !/https?:\/\//.test(UI_SRC) && !/https?:\/\//.test(CSS));
    ok('UI source never has the retired wording', UI_SRC.toLowerCase().indexOf(OLD_TERM) < 0 && CSS.toLowerCase().indexOf(OLD_TERM) < 0);
    ok('no direct storage in the UI', !/localStorage/.test(UI_SRC));
    ok('no innerHTML of unescaped toast (toast escapes)', /ctx\(\)\.toast\(esc\(msg\)/.test(UI_SRC));
    ok('no verdict words in UI text', !/\b(suspicious|guilty|confirmed victim|verified identity)\b/i.test(UI_SRC));
    const auditVals = Array.from(new Set((UI_SRC.match(/'cvip_[a-z]+'/g) || []).map(s => s.slice(1, -1))));
    ok('UI uses 9 audit events', auditVals.length === 9);
    ok('every UI audit event is allowlisted in audit-log.js', auditVals.every(v => AUDIT_SRC.indexOf("'" + v + "'") >= 0));

    section('rules: CSS');
    const used = new Set();
    allHtml.forEach(x => classesIn(x).forEach(c => used.add(c)));
    used.add('cvip-flash');
    classesIn(PAGE).forEach(c => used.add(c));
    // classes built dynamically in the UI source
    ['cvip-chip-draft', 'cvip-chip-exported', 'cvip-chip-submitted', 'cvip-lvl-block', 'cvip-lvl-fwd', 'cvip-lvl-info',
        'cvip-note-edited', 'cvip-note-changed', 'cvip-reminder', 'cvip-gone', 'cvip-row-note', 'cvip-toggle', 'cvip-poc', 'cvip-poc-head',
        'cvip-range', 'cvip-grid', 'cvip-media-row', 'cvip-count', 'cvip-checks-3', 'cvip-empty', 'cvip-link', 'cvip-btn-danger'].forEach(c => used.add(c));
    const missing = Array.from(used).filter(c => !new RegExp('\\.' + c.replace(/-/g, '\\-') + '(?![a-z0-9-])').test(CSS));
    ok('every cvip-* class has a CSS rule' + (missing.length ? ' (missing: ' + missing.join(', ') + ')' : ''), missing.length === 0);
    ok('rendered views use 40+ cvip classes', used.size >= 40);
    ok('dark tokens from --sk-/--vp-', /--cv-acc:\s*var\(--sk-accent,\s*rgb\(var\(--vp-cyan\)\)\)/.test(CSS));
    ok('light-mode overrides', /body\.light-mode \.cvip-root/.test(CSS) && /var\(--lm-accent\)/.test(CSS));
    const z = +((CSS.match(/\.cvip-modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/) || [])[1] || 0);
    ok('modal above case-nav menus, below viper-confirm', z > 1100 && z < 99998);
    ok('sticky action bar', /\.cvip-bar\s*\{[^}]*position:\s*sticky/.test(CSS));
    ok('no hard-coded hex colours outside fallbacks', (CSS.match(/#[0-9a-f]{3,6}\b/gi) || []).length <= 3);

    section('page wiring');
    const iModel = PAGE.indexOf('<script src="modules/cvip/cvip-model.js"></script>');
    const iUi = PAGE.indexOf('<script src="modules/cvip/cvip-ui.js"></script>');
    ok('scripts loaded, model first', iModel > 0 && iUi > iModel);
    ok('stylesheet linked', PAGE.indexOf('<link rel="stylesheet" href="modules/cvip/cvip.css">') > 0);
    const rv0 = PAGE.indexOf('function renderVictimsTab()');
    const rvBody = PAGE.slice(rv0, PAGE.indexOf('No Victims Added', rv0));
    ok('Victims header shows the CVIP button', /\$\{_cvipButton\(\)\}/.test(rvBody));
    const vd0 = PAGE.indexOf('function renderVictimDetail(index)');
    const vdBody = PAGE.slice(vd0, PAGE.indexOf('Personal Information', vd0));
    ok('each victim page shows the CVIP button too', vd0 > 0 && /\$\{_cvipButton\(\)\}/.test(vdBody));
    const cb0 = PAGE.indexOf('function _cvipButton()');
    const cbBody = PAGE.slice(cb0, PAGE.indexOf('function _cvipOpen()', cb0));
    ok('button helper gated by _cvipAvailable', cb0 > 0 && /if \(!_cvipAvailable\(\)\) return '';\s*return `<button onclick="_cvipOpen\(\)" class="cvip-open-btn/.test(cbBody));
    ok('button text CVIP Submissions', /CVIP Submissions\s*<\/button>/.test(cbBody));
    const rt0 = PAGE.indexOf('function renderTabContent(tabId)');
    const rtBody = PAGE.slice(rt0, PAGE.indexOf("tabId === 'witnesses'", rt0));
    const iLeave = rtBody.indexOf("if (currentTab === 'victims' && tabId !== 'victims')");
    ok('leave hook runs before currentTab changes', iLeave > 0 && iLeave < rtBody.indexOf('currentTab = tabId;'));
    ok('victims branch mounts CVIP when open', /CvipUI\.isOpen\(currentCase\.id\)\)\s*\{\s*contentDiv\.innerHTML = '<div id="cvipMount"><\/div>';\s*CvipUI\.mount\(document\.getElementById\('cvipMount'\), _cvipCtx\(\)\);/.test(rtBody));
    ok('victims branch gated by _cvipAvailable', /window\.CvipUI && _cvipAvailable\(\) && CvipUI\.isOpen/.test(rtBody));
    const bu = PAGE.indexOf("window.addEventListener('beforeunload', function(e) {");
    ok('beforeunload flushes CVIP', bu > 0 && PAGE.slice(bu, bu + 900).indexOf('CvipUI.flush()') > 0);

    section('page glue (run in a sandbox)');
    const g0 = PAGE.indexOf('function _cvipAvailable()');
    const gEndMark = PAGE.indexOf('function _cvipOpen()', g0);
    const gEnd = /\r?\n {8}\}\r?\n/g;
    gEnd.lastIndex = gEndMark;
    const gm = gEnd.exec(PAGE);
    const g1 = gm ? gm.index + gm[0].length : -1;
    const glue = PAGE.slice(g0, g1);
    ok('glue block found', g0 > 0 && gEndMark > g0 && glue.length > 500);
    ok('glue never writes storage directly', !/localStorage\.setItem/.test(glue));
    ok('glue saves through _lsSetSafe', /save: \(key, value, label\) => _lsSetSafe\(key, value, label\)/.test(glue));
    const LS = {
        viperUserInfo: JSON.stringify({ officerName: 'Det. Example' }),
        viperAgencyProfile: JSON.stringify({ agencyName: 'Sample PD' }),
        viper_customer_name: 'Cust', viper_agency: 'Agency Str',
        'victims_c9': JSON.stringify([{ name: 'Quinby Testchild', dob: '2012-03-04' }]),
        'suspects_c9': JSON.stringify([]), 'cyberTips_c9': JSON.stringify([{ reportNumber: '5' }]),
        viperCaseForensicDevices: JSON.stringify({ 'TEST-9': [{ id: 'd1', makeModel: 'Acme' }] })
    };
    const calls = { render: [], saved: [], audit: [], pdf: [] };
    const sandbox = {
        window: { CvipModel: M, CvipUI: { open: () => calls.render.push('open'), leave: () => {} }, electronAPI: { cvipPdf: (r) => { calls.pdf.push(r); return Promise.resolve({ ok: true }); } } },
        CvipModel: M,
        CvipUI: { open: () => calls.render.push('open'), leave: () => {} },
        localStorage: { getItem: (k) => (k in LS ? LS[k] : null) },
        currentCase: { id: 'c9', caseNumber: 'TEST-9', icac: true },
        caseForensicDevices: [],
        _lsParse: (k, d) => (k in LS ? JSON.parse(LS[k]) : d),
        _lsSetSafe: (k, v, l) => { calls.saved.push([k, l]); return true; },
        audit: (e, d) => calls.audit.push(e),
        viperToast: () => {}, viperConfirm: () => Promise.resolve(true),
        renderTabContent: (id) => calls.render.push(id)
    };
    vm.createContext(sandbox);
    vm.runInContext(glue + '\nthis._cvipAvailable = _cvipAvailable; this._cvipCtx = _cvipCtx; this._cvipOpen = _cvipOpen;', sandbox);
    ok('available for icac === true', sandbox._cvipAvailable() === true);
    sandbox.currentCase.icac = 'true';
    ok('not available for icac "true"', sandbox._cvipAvailable() === false);
    sandbox._cvipOpen();
    ok('_cvipOpen does nothing for a non-ICAC case', calls.render.length === 0);
    sandbox.currentCase.icac = true;
    sandbox._cvipOpen();
    ok('_cvipOpen opens CVIP then renders Victims', calls.render.join(',') === 'open,victims');
    const c = sandbox._cvipCtx();
    const r = c.raw();
    ok('ctx raw: victims / tips from the case keys', r.victims.length === 1 && r.cyberTips[0].reportNumber === '5');
    ok('ctx raw: devices fall back to stored forensic devices', r.devices.length === 1 && r.devices[0].makeModel === 'Acme');
    ok('ctx raw: profile parts', r.profile.userInfo.officerName === 'Det. Example' && r.profile.customerName === 'Cust' && r.profile.agency === 'Agency Str');
    ok('ctx user = officer name', c.user() === 'Det. Example');
    ok('ctx case id + number', c.caseId() === 'c9' && c.caseNumber() === 'TEST-9');
    ok('ctx save → _lsSetSafe', c.save('cvipSubmissions_c9', [], 'CVIP submissions') === true && calls.saved[0][0] === 'cvipSubmissions_c9');
    await c.pdf({ mode: 'preview', submission: { id: 'x', fn: undefined } });
    ok('ctx pdf → electronAPI.cvipPdf with a plain copy', calls.pdf.length === 1 && calls.pdf[0].mode === 'preview' && !('fn' in calls.pdf[0].submission));
    c.back();
    ok('ctx back renders Victims', calls.render[calls.render.length - 1] === 'victims');
    const s2 = M.sources(r);
    ok('page sources feed the model', s2.profile.name === 'Det. Example' && s2.tips.join(',') === '5' && s2.devices[0].make === 'Acme');

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('  FAIL  crashed: ' + (e && e.stack || e)); process.exit(1); });
