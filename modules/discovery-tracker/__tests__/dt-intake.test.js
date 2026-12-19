/* Discovery Tracker on the Intake / Discovery checklist. Run:  node modules/discovery-tracker/__tests__/dt-intake.test.js
 *
 * 1. The strip on the checklist card (intake-checklist-ui.js renderCard / trackerSummaryText).
 * 2. The case page glue (case-detail: _dtLoad … _mountIntakeChecklist), run against a fake localStorage.
 * 3. Wiring: script order, CSS rules for every dt-* class, audit event names, pdf.js loaded on demand.
 * All names and numbers are made up.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const D = require(path.join(__dirname, '..', 'dt-core.js'));
const V = require(path.join(__dirname, '..', 'dt-viper-adapter.js'));
const M = require(path.join(__dirname, '..', 'dt-model.js'));
const L = require(path.join(__dirname, '..', 'dt-links.js'));
const IC = require(path.join(ROOT, 'modules', 'prosecution', 'intake-checklist.js'));
const UI = require(path.join(ROOT, 'modules', 'prosecution', 'intake-checklist-ui.js'));
const CS = require(path.join(ROOT, 'modules', '_shared', 'case-stores.js'));

let pass = 0, fail = 0; const fails = [];
function t(name, fn) { try { fn(); pass++; } catch (e) { fail++; fails.push(`✗ ${name}\n    ${e.stack.split('\n').slice(0, 3).join('\n    ')}`); } }
const eq = (a, b, m) => { const A = JSON.stringify(a), B = JSON.stringify(b); if (A !== B) throw new Error(`${m || ''} expected ${B}, got ${A}`); };
const ok = (v, m) => { if (!v) throw new Error(m || 'expected true'); };

const CD = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(ROOT, 'modules', 'prosecution', 'intake-checklist-ui.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'dt-app.js'), 'utf8');
const STRIP_CSS = fs.readFileSync(path.join(__dirname, '..', 'dt-strip.css'), 'utf8');
const AUDIT_SRC = fs.readFileSync(path.join(ROOT, 'modules', 'audit-log.js'), 'utf8');

const CASE = '202500777';

// ==================================================================== 1. the strip
const SUM = { items: 9, disc: 7, discovered: 4, stored: 2, awaiting: 1, todo: 0, outstanding: 3, officersMissing: 1, rmsMissing: 2, needCat: 1, imports: 2, sources: 2, lastImport: '2026-12-01', manualLines: 0 };

t('summary text: nothing imported yet', () => {
  eq(UI.trackerSummaryText(null), 'No reports imported yet.');
  eq(UI.trackerSummaryText(Object.assign({}, SUM, { items: 0, imports: 0 })), 'No reports imported yet.');
});
t('summary text: counts, plural words, no verdicts', () => {
  const s = UI.trackerSummaryText(SUM);
  eq(s, '4 of 7 discoverable items discovered · 3 outstanding · 1 officer report owed · 2 RMS supplements not on the DA Portal · 1 to categorize');
  eq(UI.trackerSummaryText(Object.assign({}, SUM, { disc: 1, discovered: 1, outstanding: 0, officersMissing: 0, rmsMissing: 0, needCat: 0 })), '1 of 1 discoverable item discovered');
});
t('card without the tracker hooks has no strip (old behaviour)', () => {
  const cl = IC.create({});
  const h = UI.renderCard(cl, { open: true });
  ok(!h.includes('dt-strip')); ok(!h.includes('data-dt-drop'));
  ok(h.includes('Notes (optional)'));
});
t('card with a tracker shows the strip, drop zone, buttons and file input', () => {
  const cl = IC.create({});
  const h = UI.renderCard(cl, { open: true, tracker: { summary: SUM, notes: 'call DA' } });
  ok(h.includes('class="dt-strip')); ok(h.includes('data-dt-drop')); ok(h.includes('class="dt-drop'));
  ok(h.includes('data-dt-act="open"')); ok(h.includes('data-dt-act="out"')); ok(h.includes('data-dt-act="choose"'));
  ok(/<input type="file" data-dt-file multiple accept="\.csv,\.txt,\.tsv,\.pdf,\.eml,\.htm,\.html"/.test(h));
  ok(h.includes('2 imports · 2 source files kept in the case'));
  ok(h.includes('Discovery notes for the DA'));
  ok(h.includes('>call DA</textarea>'), 'tracker notes in the textarea');
});
t('strip shows before any tracker exists (summary null) so the first drop can make one', () => {
  const h = UI.renderCard(IC.create({}), { open: true, tracker: { summary: null } });
  ok(h.includes('No reports imported yet.')); ok(h.includes('data-dt-drop'));
  ok(!h.includes('data-dt="meta"'));
  ok(h.includes('Notes (optional)'), 'no tracker notes yet → checklist notes');
});
t('strip escapes what it prints', () => {
  const h = UI.renderCard(IC.create({}), { open: true, tracker: { summary: SUM, notes: '<b>x</b>' } });
  ok(!h.includes('<b>x</b>')); ok(h.includes('&lt;b&gt;x&lt;/b&gt;'));
});
t('collapsed card (the default) hides the strip but its header still takes dropped reports', () => {
  const h = UI.renderCard(IC.create({}), { open: false, tracker: { summary: SUM } });
  ok(!h.includes('class="dt-strip')); ok(!h.includes('data-dt-act="choose"'));
  ok(/class="dt-drop-head rounded-lg" data-dt-drop /.test(h), 'header is the drop zone');
  ok(h.includes('<span data-dt="summary">4 of 7 discoverable items discovered'), 'tracker counts in the header');
  ok(h.includes('aria-expanded="false"')); ok(/data-ic="body" class="hidden/.test(h));
  eq(UI.renderCard(IC.create({}), { tracker: { summary: SUM } }), h, 'no state → collapsed');
  ok(/\.dt-drop-head\.dt-drop-on/.test(STRIP_CSS));
});
t('expanded card shows the strip and no header drop zone', () => {
  const h = UI.renderCard(IC.create({}), { open: true, tracker: { summary: SUM } });
  ok(h.includes('class="dt-strip')); ok(!h.includes('dt-drop-head')); ok(h.includes('aria-expanded="true"'));
  ok((h.match(/data-dt="summary"/g) || []).length === 1, 'one summary element (refreshStrip updates it)');
});
t('mount: collapsed by default, header toggles, Add opens it', () => {
  ok(UI_SRC.includes('{ open: openState[key] === true, tracker: trackerView() }'));
  ok(UI_SRC.includes('openState[key] = openState[key] !== true;'));
  const addAt = UI_SRC.indexOf("if (act === 'add') {");
  ok(addAt > 0 && UI_SRC.slice(addAt, addAt + 250).includes('openState[key] = true;'), 'a new checklist opens expanded');
});
t('every dt-* class in the strip markup has a rule in dt-strip.css', () => {
  const classes = new Set();
  for (const m of UI_SRC.matchAll(/class="([^"]*)"/g)) m[1].split(/\s+/).forEach(c => { if (/^dt-/.test(c)) classes.add(c); });
  for (const m of UI_SRC.matchAll(/classList\.(?:add|remove|toggle)\('([^']+)'/g)) if (/^dt-/.test(m[1])) classes.add(m[1]);
  ok(classes.size >= 3, 'found ' + [...classes]);
  classes.forEach(c => ok(new RegExp('\\.' + c + '\\b').test(STRIP_CSS), 'no rule for .' + c));
  ok(/\.dt-host\b/.test(STRIP_CSS)); ok(/html\.dt-open/.test(STRIP_CSS));
});

// ==================================================================== 2. case page glue
function sliceBetween(src, a, b) {
  const i = src.indexOf(a); const j = src.indexOf(b, i);
  if (i < 0 || j < 0) throw new Error('markers not found: ' + a + ' / ' + b);
  return src.slice(i, j);
}
const GLUE = sliceBetween(CD, 'let _dtCache = null;', '// ── Submitted for prosecution');

function fakeStorage(init) {
  const m = new Map(Object.entries(init || {}));
  return {
    get length() { return m.size; },
    key: i => [...m.keys()][i] ?? null,
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: k => m.delete(k),
    _m: m,
  };
}
// A case page with just enough of itself to run the glue.
function page(opts) {
  const o = opts || {};
  const ls = fakeStorage(o.storage);
  const env = {
    localStorage: ls,
    currentCase: { id: 101, caseNumber: CASE, modules: ['prosecution'] },
    prosecutionData: o.prosecutionData || {},
    audits: [], toasts: [], mounted: [], opened: [], rendered: [],
    mem: o.mem || {},
    location: { href: '' },
  };
  const window = {
    DT: D, ViperDT: V, DTModel: M, ViperIntakeChecklist: IC, DTLinks: o.noLinks ? undefined : L, CaseStores: CS,
    ViperIntakeChecklistUI: { mount: (el, ctx) => { env.mounted.push(ctx); } },
    DTApp: o.noApp ? undefined : {
      open: (ctx, op) => { env.opened.push({ how: 'open', ctx, op }); },
      importFiles: (ctx, files) => { env.opened.push({ how: 'import', ctx, files }); },
    },
    electronAPI: { discoveryTracker: async req => ({ success: true, echo: req }) },
    location: env.location,
  };
  const document = { getElementById: () => null };
  const _lsParse = (k, fb) => { try { const r = ls.getItem(k); return r == null || r === '' ? fb : JSON.parse(r); } catch (_) { return fb; } };
  const _lsSetSafe = (k, v) => { if (o.failSave) return false; ls.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); return true; };
  const saveProsecutionData = () => { ls.setItem(`prosecution_${env.currentCase.id}`, JSON.stringify(env.prosecutionData)); };
  const audit = (event, data) => env.audits.push({ event, data });
  const showToast = (msg, kind) => env.toasts.push({ msg, kind });
  const viperConfirm = async () => true;
  const fn = new Function('window', 'document', 'localStorage', 'env', '_lsParse', '_lsSetSafe', 'saveProsecutionData', 'audit', 'showToast', 'viperConfirm',
    `let currentCase = env.currentCase; let prosecutionData = env.prosecutionData;
     const mem = env.mem; let caseWarrants = mem.warrants, caseEvidence = mem.evidence, caseForensicDevices = mem.forensics, caseFirearms = mem.firearms,
       caseSuspects = mem.suspects, caseVictims = mem.victims, caseWitnesses = mem.witnesses;
     let currentTab = 'overview';
     const renderTabContent = id => { env.rendered.push(id); currentTab = id; };
     const _esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
     const CSS = { escape: s => s };
     ${GLUE}
     return { _dtLoad, _dtSave, _dtSyncIntake, _dtListCases, _dtAppCtx, _dtIntakeHooks, _dtRefreshOnMount, _intakeChecklistCtx, _mountIntakeChecklist,
              _dtViperData, _dtViperPending, _dtChips, _dtShowOrigin, _dtAfterClose,
              setProsecution: v => { prosecutionData = v; }, getProsecution: () => prosecutionData, setTab: v => { currentTab = v; } };`);
  const api = fn(window, document, ls, env, _lsParse, _lsSetSafe, saveProsecutionData, audit, showToast, viperConfirm);
  return Object.assign(env, { api, window, ls, key: M.storeKey(101) });
}
const withChecklist = (extra) => ({ intakeChecklist: IC.create(Object.assign({ agency: 'Test PD', defendants: 'Hale, Corey' }, extra || {})) });
const stored = (p) => JSON.parse(p.ls.getItem(p.key));

t('no tracker yet: view() → summary null, nothing written', () => {
  const p = page({ prosecutionData: withChecklist() });
  const h = p.api._dtIntakeHooks(101);
  eq(h.view(), { summary: null });
  eq(p.ls.getItem(p.key), null);
});
t('ensure() makes the tracker from the case and the checklist, saves it, audits once', () => {
  const p = page({ prosecutionData: withChecklist(), storage: {
    suspects_101: JSON.stringify([{ name: 'Hale, Corey' }, { name: 'Ross, Dana' }]),
    victims_101: JSON.stringify([{ name: 'Brandt, Oliver' }]),
  } });
  const ctx = p.api._dtAppCtx(101);
  const c = ctx.ensure();
  eq(c.caseNo, CASE); eq(c.agency, 'Test PD');
  ok(c.defendants.includes('Hale, Corey') && c.defendants.includes('Ross, Dana'));
  eq(c.victims, ['Brandt, Oliver']);
  eq(stored(p).id, c.id);
  eq(p.audits.map(a => a.event), ['discovery_tracker_created']);
  eq(p.audits[0].data, { case_number: CASE });
  ok(ctx.ensure() === c, 'second call returns the same object');
  eq(p.audits.length, 1);
});
t('ensure() mirrors the tracker onto the checklist (defendants joined; agency case number kept)', () => {
  const p = page({ prosecutionData: withChecklist({ agencyCaseNumber: 'AC-1' }), storage: { suspects_101: JSON.stringify([{ name: 'Ross, Dana' }]) } });
  p.api._dtAppCtx(101).ensure();
  const cl = p.api.getProsecution().intakeChecklist;
  ok(/Ross, Dana/.test(cl.header.defendants), cl.header.defendants);
  eq(cl.header.agencyCaseNumber, 'AC-1');
  ok(p.ls.getItem('prosecution_101'), 'prosecution saved');
});
t('view() after create: DTModel.summary + DA notes from the checklist', () => {
  const p = page({ prosecutionData: withChecklist({ notes: 'call the DA' }) });
  p.prosecutionData.intakeChecklist.notes = 'call the DA';
  p.api._dtAppCtx(101).ensure();
  const v = p.api._dtIntakeHooks(101).view();
  ok(v.summary && typeof v.summary.disc === 'number');
  eq(v.notes, 'call the DA');
});
t('a ticked box on the checklist becomes a manual line in the tracker and is audited', () => {
  const p = page({ prosecutionData: withChecklist() });
  const c = p.api._dtAppCtx(101).ensure();
  const key = Object.keys(V.CHECKS)[0];
  const line = V.CHECKS[key];
  const auto = M.autoValue(c, line);
  p.api._dtIntakeHooks(101).edited({ kind: 'check', id: key, value: !auto });
  ok(c.lineOverrides[line] && c.lineOverrides[line].value === !auto, JSON.stringify(c.lineOverrides));
  eq(stored(p).lineOverrides[line].value, !auto);
  eq(p.api.getProsecution().intakeChecklist.checks[key] === true, !auto);
  const a = p.audits.find(x => x.event === 'discovery_tracker_item_updated');
  ok(a); eq(a.data, { case_number: CASE, kind: 'check', field: key });
});
t('an edit that changes nothing is not saved or audited', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.api._dtAppCtx(101).ensure();
  const before = p.ls.getItem(p.key);
  p.api._dtIntakeHooks(101).edited({ kind: 'header', id: 'agencyCaseNumber', value: 'X' });
  eq(p.ls.getItem(p.key), before);
  ok(!p.audits.some(x => x.event === 'discovery_tracker_item_updated'));
});
t('edits before any tracker exists do nothing (the checklist works on its own)', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.api._dtIntakeHooks(101).edited({ kind: 'notes', value: 'x' });
  eq(p.ls.getItem(p.key), null); eq(p.audits.length, 0);
});
t('notes typed on the card become the tracker DA notes; the checklist adds the outstanding list', () => {
  const p = page({ prosecutionData: withChecklist() });
  const c = p.api._dtAppCtx(101).ensure();
  p.api._dtIntakeHooks(101).edited({ kind: 'notes', value: 'Ask for the 911 call.' });
  eq(c.daNotes, 'Ask for the 911 call.');
  ok(p.api.getProsecution().intakeChecklist.notes.startsWith('Ask for the 911 call.'));
});
t('a failed tracker save throws (the tracker window shows "Not saved") and leaves the checklist alone', () => {
  const p = page({ prosecutionData: withChecklist(), failSave: true });
  const before = JSON.stringify(p.api.getProsecution().intakeChecklist);
  let threw = false;
  try { p.api._dtAppCtx(101).ensure(); } catch (e) { threw = /Could not save/.test(e.message); }
  ok(threw);
  eq(JSON.stringify(p.api.getProsecution().intakeChecklist), before);
  eq(p.audits.length, 0, 'no "created" audit for a tracker that was not saved');
});
t('save() refuses once another case is open', () => {
  const p = page({ prosecutionData: withChecklist() });
  const ctx = p.api._dtAppCtx(101);
  const c = ctx.ensure();
  p.currentCase.id = 102;
  let threw = false; try { ctx.save(c); } catch (e) { threw = true; }
  ok(threw);
});
t('removing the checklist keeps the tracker; nothing is mirrored while it is gone', () => {
  const p = page({ prosecutionData: withChecklist() });
  const c = p.api._dtAppCtx(101).ensure();
  delete p.api.getProsecution().intakeChecklist;
  eq(p.api._dtSyncIntake(c), false);
  ok(p.ls.getItem(p.key));
});
t('adding the checklist again on a case with a tracker starts from the tracker', () => {
  const p = page({ prosecutionData: withChecklist(), storage: { suspects_101: JSON.stringify([{ name: 'Ross, Dana' }]) } });
  p.api._dtAppCtx(101).ensure();
  const ctx = p.api._intakeChecklistCtx();
  ok(ctx.commit(null));
  ok(ctx.commit(IC.create({})));
  ok(/Ross, Dana/.test(ctx.get().header.defendants), ctx.get().header.defendants);
});
t('opening the checklist picks up suspects / victims added since (never removes)', () => {
  const p = page({ prosecutionData: withChecklist() });
  const c = p.api._dtAppCtx(101).ensure();
  p.ls.setItem('victims_101', JSON.stringify([{ name: 'Brandt, Oliver' }]));
  p.api._mountIntakeChecklist({ querySelector: () => ({}) });
  ok(c.victims.includes('Brandt, Oliver'));
  ok(stored(p).victims.includes('Brandt, Oliver'));
  p.ls.setItem('victims_101', JSON.stringify([]));
  p.api._mountIntakeChecklist({ querySelector: () => ({}) });
  ok(c.victims.includes('Brandt, Oliver'));
  eq(p.mounted.length, 2);
  ok(p.mounted[0].tracker && typeof p.mounted[0].tracker.drop === 'function');
});
t('Outstanding list: every tracked case, deleted cases left out, the open case is the live object', () => {
  const other = M.create({ caseNo: '202500999', snapshot: {}, intake: null, agency: '' });
  const gone = M.create({ caseNo: '202500111', snapshot: {}, intake: null, agency: '' });
  const p = page({ prosecutionData: withChecklist(), storage: {
    viperCases: JSON.stringify([{ id: 101, caseNumber: CASE }, { id: 102, caseNumber: '202500999' }]),
    discoveryTracker_102: JSON.stringify(other), discoveryTracker_103: JSON.stringify(gone), discoveryTracker_bad: '{oops',
  } });
  const c = p.api._dtAppCtx(101).ensure();
  const list = p.api._dtListCases(101);
  eq(list.map(x => x.caseNo).sort(), [CASE, '202500999'].sort());
  ok(list.includes(c));
});
t('gotoCase opens the other case on its Prosecution tab', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.api._dtAppCtx(101).gotoCase('2025/0999');
  eq(p.location.href, 'case-detail-with-analytics.html?case=2025%2F0999&tab=prosecution');
});
t('open / drop hand the same ctx to DTApp; no DTApp → no hooks', () => {
  const p = page({ prosecutionData: withChecklist() });
  const h = p.api._dtIntakeHooks(101);
  h.open('out'); h.drop(['f']);
  eq(p.opened.map(x => x.how), ['open', 'import']);
  eq(p.opened[0].op, { view: 'out' }); eq(p.opened[1].files, ['f']);
  eq(p.opened[0].ctx.caseNumber, CASE); eq(p.opened[0].ctx.caseId, 101);
  eq(page({ noApp: true }).api._dtIntakeHooks(101), null);
});
t('a DTApp error becomes a toast, not an exception', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.window.DTApp.open = () => { throw new Error('boom'); };
  p.api._dtIntakeHooks(101).open('case');
  eq(p.toasts.map(x => x.kind), ['error']); ok(/boom/.test(p.toasts[0].msg));
});
const asyncChecks = [];
t('api() goes to electronAPI.discoveryTracker', () => {
  const p = page({ prosecutionData: withChecklist() });
  const r = p.api._dtAppCtx(101).api({ op: 'readSource' });
  ok(r && typeof r.then === 'function');
  asyncChecks.push(r.then(x => { if (!(x && x.success === true && x.echo.op === 'readSource')) throw new Error('bad api result'); }));
});
t('api() without the desktop bridge resolves to a plain failure', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.window.electronAPI = null;
  asyncChecks.push(p.api._dtAppCtx(101).api({ op: 'readSource' }).then(x => { if (!(x && x.success === false && /desktop app/.test(x.error))) throw new Error('expected failure'); }));
});

// ==================================================================== 2b. VIPER case data (SPEC §11)
const W1 = { id: 7, type: 'search', issuedTo: 'Example Mobile LLC', referenceNumber: 'SW-1', dateSigned: '2026-11-01', hasWarrantFile: true, createdAt: '2026-11-01T10:00:00Z' };
t('viperData: Pattern-2 stores first, in-memory warrants / evidence / exams, imports unwrapped', () => {
  const p = page({
    prosecutionData: Object.assign(withChecklist(), { courtCaseNumber: '26CR0001' }),
    mem: { warrants: [W1], evidence: [{ id: 'e1', type: 'photo', description: 'Scene photos' }], forensics: [], suspects: [{ name: 'Old, Entry' }] },
    storage: {
      suspects_101: JSON.stringify([{ name: 'Hale, Corey' }]),
      googleWarrant_101: JSON.stringify({ imports: [{ id: 'g1' }] }),
      cellebriteImport_101: JSON.stringify({ imports: [{ id: 'c1', deviceLabel: 'Phone A' }] }),
      warrantAuthor_101: JSON.stringify({ drafts: [{ id: 'd1', status: 'draft' }] }),
      fieldwork_101: JSON.stringify([{ id: 'f1', preset: 'interview' }]),
      casePcNarrative_101: JSON.stringify({ body: 'PC text', updatedAt: '2026-11-02' }),
      viperCaseReports: JSON.stringify({ [CASE]: { content: '<p>x</p>', lastSaved: '2026-11-03' } }),
      viperCaseWarrants: JSON.stringify({ [CASE]: [{ id: 99 }] }),
    },
  });
  const s = p.api._dtViperData(101);
  eq(s.caseNo, CASE); ok(/^\d{4}-\d{2}-\d{2}$/.test(s.today));
  eq(s.warrants.map(w => w.id), [7], 'the in-memory list is what the page shows');
  eq(s.suspects.map(x => x.name), ['Hale, Corey'], 'Pattern-2 suspects first');
  eq(s.victims, []);
  eq(s.returns.googleWarrant.map(x => x.id), ['g1']); eq(s.returns.metaWarrant, []);
  eq(Object.keys(s.returns).sort(), ['discordWarrant', 'googleWarrant', 'kikWarrant', 'metaWarrant', 'snapchatWarrant', 'xWarrant'],
    'provider-return stores come from the CaseStores registry');
  eq(s.cellebrite.map(x => x.id), ['c1']); eq(s.datapilot, []);
  eq(s.waDrafts.length, 1); eq(s.fieldwork.length, 1);
  eq(s.pcNarrative.body, 'PC text'); eq(s.report.lastSaved, '2026-11-03');
  eq(s.prosecution.courtCaseNumber, '26CR0001');
  eq(s.evidence.map(e => e.id), ['e1']); eq(s.forensics, []);
});
t('view() counts VIPER changes waiting for review; looking applies nothing', () => {
  const p = page({ prosecutionData: withChecklist(), mem: { warrants: [W1] } });
  p.api._dtAppCtx(101).ensure();
  const before = p.ls.getItem(p.key);
  const v = p.api._dtIntakeHooks(101).view();
  ok(v.viperPending >= 1, String(v.viperPending));
  eq(p.ls.getItem(p.key), before);
  const q = page({ prosecutionData: withChecklist(), mem: { warrants: [W1] }, noLinks: true });
  q.api._dtAppCtx(101).ensure();
  eq(q.api._dtIntakeHooks(101).view().viperPending, 0);
});
t('chips: an applied VIPER item shows its discovery status on the record it came from (escaped)', () => {
  const p = page({ prosecutionData: withChecklist(), mem: { warrants: [Object.assign({}, W1, { issuedTo: 'A <b>"Co"</b>' })] } });
  const ctx = p.api._dtAppCtx(101);
  const c = ctx.ensure();
  eq(p.api._dtChips('warrants', 7), '', 'nothing until the officer has reviewed it');
  M.applyViper(c, M.viperDiff(c, L.derive(ctx.viperData())), {});
  ctx.save(c);
  const h = p.api._dtChips('warrants', 7);
  ok(h.includes('data-dt-org="warrants:7"'), h);
  ok(/class="dt-chip dt-chip-warn"/.test(h), 'a signed warrant on file is Stored, not sent');
  ok(h.includes('Warrant: Not sent to DA yet'), h);
  ok(!h.includes('<b>'), 'names are escaped');
  ok(/data-dt-item="[a-z0-9]+"/.test(h) && h.includes('_dtOpenItem(this.dataset.dtItem)'));
  ok(!/Discovered|dt-chip-ok/.test(h), 'a module never says Discovered');
  eq(p.api._dtChips('warrants', 8), '');
  eq(p.api._dtChips('evidence', 7), '');
});
t('the strip Review button opens the tracker straight into the VIPER review', () => {
  const p = page({ prosecutionData: withChecklist() });
  p.api._dtIntakeHooks(101).open('review');
  eq(p.opened[0].op, { view: 'case', review: true });
});
t('Show in VIPER opens the record\'s tab; closing the tracker repaints tabs that carry chips', () => {
  const p = page({ prosecutionData: withChecklist() });
  const ctx = p.api._dtAppCtx(101);
  ok(typeof ctx.viperData === 'function' && typeof ctx.showOrigin === 'function');
  ctx.showOrigin({ module: 'warrants', id: '7', part: 'doc', tab: 'warrants' });
  eq(p.rendered, ['warrants']);
  ctx.showOrigin(null); eq(p.rendered.length, 1);
  p.api.setTab('evidence'); ctx.onClose(); eq(p.rendered.slice(-1), ['evidence']);
  p.api.setTab('notes'); ctx.onClose(); eq(p.rendered.length, 2);
});
t('strip: a Review line only when VIPER has changes waiting', () => {
  const cl = IC.create({ agency: 'Test PD' });
  const on = UI.renderCard(cl, { open: true, tracker: { summary: SUM, viperPending: 3 } });
  ok(on.includes('data-dt-act="review"') && on.includes('3 changes to review'), 'review line');
  const off = UI.renderCard(cl, { open: true, tracker: { summary: SUM, viperPending: 0 } });
  ok(!off.includes('data-dt-act="review"'));
});
t('chips are on warrant cards, evidence rows, device exams and Mobile Parser extractions', () => {
  ok(CD.includes("${_dtChips('warrants', warrant.id)}"));
  ok(CD.includes("${_dtChips(item.type === 'sak' ? 'sak' : 'evidence', item.id)}"));
  ok(CD.includes("_dtChips('forensics', d.id)"));
  ok(CD.includes('discoveryChips: (engine, id) => _dtChips(engine, id)'));
  const MPUI = fs.readFileSync(path.join(ROOT, 'modules', 'mobile-parser', 'mp-ui.js'), 'utf8');
  ok(MPUI.includes('${this._discoveryChips(ext)}'));
  ['.dt-chips', '.dt-chips-h', '.dt-chip', '.dt-chip-ok', '.dt-chip-warn', '.dt-chip-wait', '.dt-chip-todo', '.dt-chip-na', '.dt-flash'].forEach(s => ok(STRIP_CSS.includes(s + ' '), 'no rule for ' + s));
  ok(/\.mp-disc \{/.test(fs.readFileSync(path.join(ROOT, 'modules', 'mobile-parser', 'mobile-parser.css'), 'utf8')));
});

// ==================================================================== 3. wiring
t('scripts: intake UI, then dt-core < dt-viper-adapter < dt-links < dt-model < dt-app; CSS linked', () => {
  const at = s => CD.indexOf(`<script src="${s}"></script>`);
  const order = ['modules/prosecution/intake-checklist-ui.js', 'modules/discovery-tracker/dt-core.js', 'modules/discovery-tracker/dt-viper-adapter.js',
    'modules/discovery-tracker/dt-links.js', 'modules/discovery-tracker/dt-model.js', 'modules/discovery-tracker/dt-app.js'].map(at);
  order.forEach((i, k) => ok(i > 0, 'missing script ' + k));
  for (let k = 1; k < order.length; k++) ok(order[k] > order[k - 1], 'order ' + k);
  ok(CD.includes('<link rel="stylesheet" href="modules/discovery-tracker/dt-strip.css">'));
});
t('pdf.js is not loaded with every case page; dt-app loads it on first PDF, files exist', () => {
  ok(!/<script src="libs\/pdfjs\//.test(CD));
  ok(APP_SRC.includes("loadScript('libs/pdfjs/pdf.min.js')")); ok(APP_SRC.includes("loadScript('libs/pdfjs/pdf.worker.min.js')"));
  ok(fs.existsSync(path.join(ROOT, 'libs', 'pdfjs', 'pdf.min.js'))); ok(fs.existsSync(path.join(ROOT, 'libs', 'pdfjs', 'pdf.worker.min.js')));
  ok(APP_SRC.includes('isEvalSupported: false'));
});
t('every audit event the case page and dt-app write is a known event type', () => {
  const names = new Set([...(GLUE + APP_SRC).matchAll(/audit\('([a-z_]+)'/gi)].map(m => m[1]));
  ok(names.size >= 3, [...names].join());
  names.forEach(n => ok(AUDIT_SRC.includes(`'${n}'`), 'not in EVENT_TYPES: ' + n));
});
t('dt-app does not audit what the main process already audits', () => {
  ok(!/discovery_tracker_source_(saved|opened|exported)|discovery_tracker_generated/.test(APP_SRC));
});
t('dt.css is loaded inside the tracker shadow root only', () => {
  ok(!CD.includes('href="modules/discovery-tracker/dt.css"'));
  ok(APP_SRC.includes('<link rel="stylesheet" href="modules/discovery-tracker/dt.css">'));
  ok(APP_SRC.includes("attachShadow({ mode: 'open' })"));
});
t('the tracker sits beside the V.I.P.E.R. menu and its menu button never covers the title', () => {
  ok(/HOST\.style\.left = left \+ 'px'/.test(APP_SRC));
  ok(APP_SRC.includes("getElementById('viperSidebarToggle')"));
  ok(/watchBounds\(true\)/.test(APP_SRC) && /watchBounds\(false\)/.test(APP_SRC), 'watch starts on open and stops on close');
  const css = fs.readFileSync(path.join(__dirname, '..', 'dt.css'), 'utf8');
  ok(/\.top \{[^}]*var\(--dt-lpad/.test(css));
  ok(/:host \{[^}]*contain: layout/.test(css), 'fixed windows stay inside the tracker area');
});
t('dt.css never sizes by the viewport (a zoomed body makes vh / vw taller than the window)', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'dt.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/var\(--dt-[hw], 100v[hw]\)/g, '');
  ok(!/\d(vh|vw)\b/.test(css), 'viewport unit in dt.css');
  ok(!/@media \((max|min)-width/.test(css), 'width rules use @container dt');
  ok(/\.modal \{[^}]*max-height: 100%/.test(css));
});
t('the tracker hooks are wired into the checklist ctx and mount refreshes from the case', () => {
  ok(GLUE.includes('tracker: _dtIntakeHooks(caseId),'));
  ok(GLUE.includes('if (_dtReady()) _dtRefreshOnMount(currentCase.id);'));
});
t('dt-app is offline: no fetch / XHR / remote URLs', () => {
  ok(!/\bfetch\(|XMLHttpRequest|https?:\/\//.test(APP_SRC.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')));
});

Promise.all(asyncChecks.map(p => p.then(() => { pass++; }, e => { fail++; fails.push('✗ async: ' + e.message); }))).then(() => {
  fails.forEach(f => console.log(f));
  console.log(`dt-intake: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
