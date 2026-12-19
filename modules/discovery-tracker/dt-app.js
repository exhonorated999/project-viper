/* Discovery Tracker — UI (adapted for V.I.P.E.R.)
 * Runs inside a shadow root on the case page (DTApp.open(ctx)), so its ids and styles never meet the page's.
 * Rules, parsers and the case model are shared: DT (dt-core.js), ViperDT (dt-viper-adapter.js), DTModel (dt-model.js). */
(function () {
  'use strict';
  const D = window.DT;
  const DM = window.DTModel;   // (M is the open modal, as in the handoff)
  const LINES = D.LINES, SECTIONS = D.SECTIONS;
  let HOST = null, ROOT = null;
  const $ = (s, el) => (el || ROOT).querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const today = D.todayISO, fmt = D.fmtDate;
  const ICON = { todo: '○', awaiting: '◔', stored: '◑', discovered: '●' };
  const SHORT = { todo: 'To Do', awaiting: 'Awaiting', stored: 'Stored', discovered: 'Discovered' };
  const LOCS = [['ecom', 'E.com', 'Evidence.com'], ['lf', 'LF', 'Laserfiche'], ['portal', 'Portal', 'DA Portal'], ['qtel', 'Qtel', 'Qtel / PE List']];
  const CLS = [['disc', 'Discoverable'], ['na', 'N/A']];
  const ASSIGN = ['', 'Patrol', 'Sergeant', 'Detective', 'Criminalist / CSI', 'Dispatch / Records', 'DA Investigator', 'Other agency', 'Other'];
  const SUGGEST = ['Mug shot', 'Cell phone video', 'Scene photos', 'Vehicle photos', 'Autopsy photos', 'Autopsy report', 'Processing photos', 'Booking photo', '911 call', 'CAD notes', 'Radio traffic',
    'Body worn camera', 'In-car video', 'Drone video', 'Surveillance video', 'Arrest warrant', 'Search warrant', 'Search warrant return', 'GPS warrant', 'CDR warrant',
    'CDR return', 'Phone extraction', 'Jail calls', 'Jail visits', 'Written statement', 'Miranda advisement waiver', 'Consent to search', 'Cell phone consent to search',
    'Fingerprints', 'CCIC/NCIC criminal history', 'DMV record', 'Lab report', 'DNA report', 'Latent print report', 'Medical records', 'Medical release', 'SANE report',
    'Victim interview', 'Suspect interview', 'Witness interview', 'Forensic interview', 'Witness list', 'Prosecution report', 'Arrest report', 'Tow report',
    'Property Evidence List', 'Bank statements', 'Certificate of authenticity', 'Records affidavit', 'Proof of value', 'Protection order', 'Recorded phone call', 'Social media records', 'Drone footage'];

  // ------------------------------------------------------------------ view preferences and the user's contacts (never case data)
  const LS = {
    get(k, d) { try { const v = localStorage.getItem('viperDT.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('viperDT.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
  };

  // ------------------------------------------------------------------ VIPER host
  // The case page passes a ctx to DTApp.open(). Case data lives in the case's discoveryTracker_<caseId> store;
  // source files are written to the case folder by the main process (window.electronAPI.discoveryTracker).
  let CTX = null;
  async function callApi(req) {
    if (!CTX || typeof CTX.api !== 'function') throw new Error('Discovery Tracker storage is not available');
    const r = await CTX.api(req);
    if (!r || r.success === false) throw new Error((r && r.error) || 'request failed');
    return r;
  }
  const toB64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = b => { const s = atob(b); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; };
  async function sha256Hex(buf) {
    const h = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const Store = {
    async save(c) {
      c.updated = new Date().toISOString();
      if (!CTX || typeof CTX.save !== 'function') throw new Error('not attached to a case');
      await CTX.save(c);
      return 'case';
    },
  };

  // ------------------------------------------------------------------ model helpers (shared with the case page: DTModel)
  const migrate = c => DM.migrate(c);
  const newItem = p => DM.newItem(p);
  const hist = (it, m, d) => DM.hist(it, m, d);
  const setStatus = (c, it, st, date, why) => DM.setStatus(c, it, st, date, why, toast);
  const displayName = (c, it) => DM.displayName(c, it);
  const caseDigits = c => D.digits(c.caseNo);
  // A file names another case unless its number is this case's agency # or its court case # (from the Prosecution tab).
  const otherCaseNo = (c, no) => { const d = D.digits(no || ''); return !!d && !!caseDigits(c) && d !== caseDigits(c) && d !== D.digits((c.viper && c.viper.courtCaseNo) || ''); };
  const findItem = id => S.cur && S.cur.items.find(i => i.id === id);
  const officerName = o => o ? `${o.last}${o.first ? ', ' + o.first : ''}` : '';

  // ------------------------------------------------------------------ state
  const S = {
    ready: false, cases: [], cur: null, view: 'case', tab: 'checklist', sel: null, filter: 'all', q: '',
    outQ: '', outTile: 'all', outScope: 'open', outGroup: LS.get('outGroup', 'case'), outMore: {}, open: {}, openG: {}, openB: {}, hideEmpty: LS.get('hideEmpty', false), groupBy: LS.get('groupBy', 'checklist'),
    dirty: false, saving: false, saveErr: '', lastSaved: null, savedWhere: '', vdiff: null,
    // DA / Dispatch contacts, email wording and the officer's form details, saved on this computer: { contacts: {key: {name, to}}, templates: {}, me: {} }
    mail: (m => ({ contacts: (m && m.contacts) || {}, templates: (m && m.templates) || {}, me: (m && m.me) || {} }))(LS.get('mail', null)), filOpen: null,
  };

  // ------------------------------------------------------------------ save
  let saveTimer = null;
  function touch(rerender) {
    if (!S.cur) return;
    S.dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(flush, 450);
    if (rerender === false) renderSave(); else render();
  }
  async function flush() {
    if (!S.cur || !S.dirty) return;
    const c = S.cur; S.dirty = false; S.saving = true; renderSave();
    try {
      S.savedWhere = await Store.save(c);
      S.saveErr = ''; S.lastSaved = new Date();
    } catch (e) {
      // Kept dirty so the next edit, the retry below, or a click on the warning saves it again.
      console.error(e); S.saveErr = String(e && e.message || e); S.dirty = true;
      clearTimeout(saveTimer); saveTimer = setTimeout(flush, 5000);
    }
    if (!S.cases.includes(c)) { const i = S.cases.findIndex(x => x.id === c.id); if (i >= 0) S.cases[i] = c; else S.cases.push(c); }
    S.saving = false; renderSave();
  }
  // The case store is localStorage, so flush() writes synchronously before its first await.
  window.addEventListener('beforeunload', () => { if (S.dirty) flush(); });

  function saveText() {
    if (S.saveErr) return `<span class="err" data-act="retrySave" style="cursor:pointer" title="${esc(S.saveErr)}">⚠ Not saved — click to retry</span>`;
    if (S.saving) return 'Saving…';
    if (S.dirty) return 'Unsaved changes';
    if (S.lastSaved) return `Saved ${S.lastSaved.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    return '';
  }
  function renderSave() { const el = $('#save'); if (el) { el.innerHTML = saveText(); el.className = 'save' + (S.saveErr ? ' err' : ''); } }

  // ------------------------------------------------------------------ toasts / downloads
  let toastMuted = false;
  function toast(msg, err) {
    if (toastMuted) return;
    const t = document.createElement('div'); t.className = 'toast' + (err ? ' err' : ''); t.textContent = msg;
    $('#toasts').appendChild(t); setTimeout(() => t.remove(), err ? 6000 : 3400);
  }
  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    ROOT.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }

  // ------------------------------------------------------------------ icons
  const SVG = {
    check: '<svg viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5l3 3 6-7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    sun: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    auto: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg>',
    gear: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    caret: '<svg width="12" height="12" viewBox="0 0 12 12"><path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  // ------------------------------------------------------------------ render core
  function captureFocus(root) {
    const a = ROOT.activeElement;
    if (!a || !a.id || !root.contains(a)) return null;
    let s = null, e = null; try { s = a.selectionStart; e = a.selectionEnd; } catch (x) { /* n/a */ }
    return { id: a.id, s, e };
  }
  function restoreFocus(f) {
    if (!f) return; const el = ROOT.getElementById(f.id); if (!el) return;
    el.focus({ preventScroll: true }); try { if (f.s != null) el.setSelectionRange(f.s, f.e); } catch (x) { /* n/a */ }
  }
  function render() {
    if (!ROOT) return;
    const app = $('#app');
    const f = captureFocus(app);
    const det = $('.detail'); const dScroll = det ? det.scrollTop : 0; const selKey = JSON.stringify(S.sel);
    let html = topBar();
    if (!S.ready) html += '<div class="boot">Loading…</div>';
    else if (S.view === 'out') html += outstandingView();
    else if (S.cur) html += caseView();
    else html += `<div class="wrap"><div class="card setup"><h1>No case is open</h1><p class="muted">Open a case's Prosecution tab to use its Discovery Tracker.</p></div></div>`;
    app.innerHTML = html;
    restoreFocus(f);
    const det2 = $('.detail'); if (det2 && render._sel === selKey) det2.scrollTop = dScroll;
    render._sel = selKey;
  }

  function topBar() {
    const c = S.cur;
    return `<header class="top">
      <div class="brand" data-act="home" title="This case's discovery"><span class="brand-mark">${SVG.check.replace('<svg', '<svg style="color:#fff"')}</span><span>Discovery Tracker</span></div>
      ${c ? `<div class="crumb"><b class="mono">${esc(c.caseNo)}</b><span class="faint">${esc(c.defendants.join('; '))}</span></div>` : ''}
      <div class="top-r">
        <span id="save" class="save${S.saveErr ? ' err' : ''}">${saveText()}</span>
        <div class="seg">${[['case', 'This case'], ['out', 'Outstanding (all cases)']].map(([v, l]) => `<button class="${S.view === v ? 'on' : ''}" data-act="view" data-v="${v}">${l}</button>`).join('')}</div>
        <button class="btn ghost" data-act="close" title="Back to the Prosecution tab (Esc)">✕ Close</button>
      </div></header>`;
  }

  // ------------------------------------------------------------------ outstanding (every case with a tracker)
  const OUT_TILES = [['all', 'All outstanding', ''], ['todo', 'To do', ICON.todo], ['awaiting', 'Awaiting', ICON.awaiting], ['stored', 'Stored, not shared', ICON.stored], ['report', 'Officer reports owed', '!'], ['cat', 'To categorize', '?']];
  let outCache = new WeakMap(); // cases can only change while one is open, so ACT.home resets this
  function outRows(c) { if (!outCache.has(c)) outCache.set(c, D.outstanding(c)); return outCache.get(c); }
  const ageDays = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return null; const n = new Date(); return Math.max(0, Math.round((Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) - Date.UTC(+m[1], m[2] - 1, +m[3])) / 864e5)); };
  function outstandingView() {
    const q = S.outQ.trim().toLowerCase();
    let all = S.cases.filter(c => S.outScope === 'all' || (c.status || 'open') === 'open').flatMap(c => outRows(c).map(r => ({ c, r, label: r.label || displayName(c, r.item), sub: r.kind === 'item' && r.n === 1 && r.label ? displayName(c, r.item) : '' })));
    if (q) all = all.filter(x => [x.c.caseNo, x.c.defendants.join(' '), x.label, x.sub, LINES[x.r.line] && LINES[x.r.line].label, (x.r.also || []).map(l => LINES[l].label).join(' '), D.STEPS[x.r.step]].join(' ').toLowerCase().includes(q));
    // categorizing is housekeeping (the item may already be discovered), so it stays out of the total
    const inTile = (x, t) => (t === 'all' ? x.r.status !== 'cat' : x.r.status === t);
    const tiles = OUT_TILES.map(([t, l, ic]) => {
      const m = all.filter(x => inTile(x, t)), n = m.reduce((s, x) => s + x.r.n, 0), cs = new Set(m.map(x => x.c)).size;
      return `<button class="card tile ${S.outTile === t ? 'on' : ''}" data-act="outTile" data-v="${t}" aria-pressed="${S.outTile === t}"><span class="tile-l">${ic ? `<span class="st st-${t}">${ic}</span> ` : ''}${l}</span><b>${n}</b><span class="faint">${n ? `in ${cs} case${cs > 1 ? 's' : ''}` : 'none'}</span></button>`;
    }).join('');
    const byStep = S.outGroup === 'step', groups = new Map();
    all.filter(x => inTile(x, S.outTile)).forEach(x => { const k = byStep ? x.r.step : x.c.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); });
    const oldest = list => list.reduce((m, x) => (x.r.since && x.r.since < m ? x.r.since : m), '9999');
    const order = [...groups.entries()];
    if (byStep) { const ks = Object.keys(D.STEPS); order.sort((a, b) => ks.indexOf(a[0]) - ks.indexOf(b[0])); }
    else order.sort((a, b) => oldest(a[1]).localeCompare(oldest(b[1])) || String(a[1][0].c.caseNo).localeCompare(String(b[1][0].c.caseNo)));
    const secs = order.map(([k, list]) => {
      list.sort((a, b) => (a.r.since || '9999').localeCompare(b.r.since || '9999') || a.label.localeCompare(b.label, undefined, { numeric: true }));
      const n = list.reduce((s, x) => s + x.r.n, 0), c = list[0].c, key = (byStep ? 's:' : 'c:') + k, more = S.outMore[key] ? list.length : 15;
      const rows = list.slice(0, more).map(x => {
        const r = x.r, age = ageDays(r.since), t = OUT_TILES.find(o => o[0] === r.status);
        return `<tr class="or" data-act="outOpen" data-case="${esc(x.c.id)}" data-kind="${r.kind}" data-id="${esc(r.id)}" data-g="${r.n > 1 ? esc(r.group || 'line:' + r.line) : ''}">
          ${byStep ? `<td class="or-case"><span class="mono">${esc(x.c.caseNo)}</span><div class="faint">${esc(x.c.defendants.join('; '))}</div></td>` : ''}
          <td class="or-nm"><a href="#">${esc(x.label)}</a>${x.sub ? ` <span class="faint">${esc(x.sub)}</span>` : ''}${r.n > 1 ? `<span class="cnt">${r.n} files</span>` : ''}${r.bwc ? `<span class="chip danger">⚠ ${r.bwc} BWC</span>` : ''}${r.kind === 'item' && D.INT_LINES.includes(r.line) && D.onBwc(r.item) ? '<span class="badge also">On BWC</span>' : ''}${(r.also || []).filter(l => !(l === 'bwc' && D.INT_LINES.includes(r.line))).map(l => `<span class="badge also">+ ${esc(D.shortLine(l))}</span>`).join('')}${LINES[r.line] && r.kind !== 'line' && LINES[r.line].label !== x.label ? `<div class="faint">${esc(LINES[r.line].label.replace(/\s*\(.*$/, ''))}</div>` : ''}</td>
          <td class="or-st"><span class="st st-${r.status}">${t[2]}</span> ${SHORT[r.status] || t[1]}</td>
          ${byStep ? '' : `<td class="or-step">${esc(D.STEPS[r.step])}</td>`}
          <td class="or-age">${age == null ? '<span class="faint">—</span>' : `${age} day${age === 1 ? '' : 's'}<div class="faint">since ${shortDate(r.since)}</div>`}</td></tr>`;
      }).join('');
      const title = byStep ? `<h2>${esc(D.STEPS[k])}</h2>` : `<a href="#" class="cno" data-act="openCase" data-id="${esc(c.id)}">${esc(c.caseNo)}</a><span>${esc(c.defendants.join('; ') || 'No defendant listed')}</span>${c.status === 'closed' ? '<span class="pill closed">Closed</span>' : ''}`;
      return `<section class="card sec"><div class="sec-h">${title}<span class="grow"></span><span class="ln-count">${n} outstanding</span></div>
        <div class="tbl-wrap"><table class="tbl otbl"><thead><tr>${byStep ? '<th class="or-case">Case</th>' : ''}<th>What</th><th class="or-st">Status</th>${byStep ? '' : '<th class="or-step">Next step</th>'}<th class="or-age" title="Days in its current status. For stored items this counts from the upload or scan date. Grouped files show the oldest.">Age</th></tr></thead><tbody>${rows}</tbody></table></div>
        ${list.length > 15 ? `<button class="btn ghost sm or-more" data-act="outMore" data-id="${esc(key)}">${S.outMore[key] ? 'Show fewer' : `Show ${list.length - 15} more`}</button>` : ''}</section>`;
    }).join('');
    const seg = (act, cur, opts) => `<div class="seg">${opts.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" data-act="${act}" data-v="${v}">${l}</button>`).join('')}</div>`;
    const none = !S.cases.length ? ['No tracked cases yet', 'A case shows up here once a report has been dropped on its Intake / Discovery checklist.'] : q ? ['Nothing matches', 'Try a different search or filter.'] : ['Nothing outstanding here', 'No tracked items match this filter. Checklist lines with no items on them are not counted.'];
    return `<div class="wrap">
      <div class="lib-head"><h2 class="out-title">Outstanding across cases</h2><span class="grow"></span>
        <input type="search" id="f-outq" placeholder="Search case, defendant or item" value="${esc(S.outQ)}">
        ${seg('outScope', S.outScope, [['open', 'Open cases'], ['all', 'All cases']])}${seg('outGroup', S.outGroup, [['case', 'By case'], ['step', 'By next step']])}</div>
      <div class="tiles">${tiles}</div>
      <div class="sections">${secs || `<div class="card empty"><h2>${none[0]}</h2><p>${none[1]}</p></div>`}</div></div>`;
  }
  function openOutstanding(el) {
    const { kind, id, g } = el.dataset, cid = el.dataset.case;
    if (!S.cur || S.cur.id !== cid) { openCase(cid); return; }   // another case: the case page navigates there
    S.view = 'case';
    if (kind === 'report') { S.tab = 'officers'; render(); return; }
    if (kind === 'rmsgap') { S.tab = 'checklist'; S.sel = null; render(); return; }   // the case overview has the RMS check
    if (kind === 'item' && !g || kind === 'cat') { ACT.goItem({ dataset: { id } }); return; }
    const line = kind === 'line' ? id : g.startsWith('line:') ? g.slice(5) : null;
    if (line) { S.sel = { t: 'line', id: line }; S.open[line] = true; }
    else { const it = findItem(id); if (it) S.open[it.line] = true; S.openG[g] = true; S.sel = { t: 'group', g }; }
    render();
    const r = ROOT.querySelector('.sections .sel'); if (r) r.scrollIntoView({ block: 'center' });
  }

  // ------------------------------------------------------------------ case view
  function caseView() {
    const c = S.cur; const st = D.caseStats(c);
    const pct = n => st.disc ? (100 * n / st.disc).toFixed(1) : 0;
    const head = `<section class="card ch">
      <div class="ch-id"><div class="lbl">Agency case #</div><div class="cno">${esc(c.caseNo)}</div>
        <div class="seg" style="margin-top:8px">${[['open', 'Open'], ['closed', 'Closed']].map(([v, l]) => `<button class="${c.status === v ? 'on' : ''}" data-act="caseStatus" data-v="${v}">${l}</button>`).join('')}</div></div>
      <div class="ch-fields">
        <label class="f wide">Defendant(s)<div class="defs">${c.defendants.map((d, i) => `<span class="chip">${esc(d)}<button data-act="rmDef" data-i="${i}" title="Remove">✕</button></span>`).join('')}
          <input type="text" id="f-def-new" placeholder="${c.defendants.length ? 'Add another…' : 'Type a name, press Enter'}"></div></label>
        <label class="f wide" title="Used to sort interviews: a listed victim's interview is a Victim interview; anyone not listed as a victim or defendant is a Witness interview.">Victim(s)<div class="defs">${c.victims.map((d, i) => `<span class="chip">${esc(d)}<button data-act="rmVic" data-i="${i}" title="Remove">✕</button></span>`).join('')}
          <input type="text" id="f-vic-new" placeholder="${c.victims.length ? 'Add another…' : 'Type a name, press Enter'}"></div></label>
        <label class="f">Agency<input type="text" id="f-agency" data-cf="agency" value="${esc(c.agency)}"></label>
        <label class="f" title="The V.I.P.E.R. case number. Change it on the case itself.">Agency case #<input type="text" id="f-caseNo" value="${esc(c.caseNo)}" readonly></label>
        ${courtFields(c)}
        <label class="f">Assisting agency<input type="text" id="f-assist" data-cf="assistAgency" value="${esc(c.assistAgency)}"></label>
        <label class="f">Assisting case #(s)<input type="text" id="f-assistNos" data-cf="assistCaseNos" value="${esc(c.assistCaseNos)}"></label>
        <details class="notes" ${c.daNotes ? 'open' : ''}><summary>Discovery notes for DA (printed on the checklist)</summary>
          <textarea id="f-notes" data-cf="daNotes" rows="3" placeholder="e.g. Lab results pending with CBI; will supplement when received.">${esc(c.daNotes)}</textarea></details>
      </div>
      <div class="ch-prog">
        <div class="big"><b>${st.discovered}</b> of ${st.disc} discoverable items discovered</div>
        <div class="bar"><span class="b-ok" style="width:${pct(st.discovered)}%"></span><span class="b-st" style="width:${pct(st.stored)}%"></span><span class="b-aw" style="width:${pct(st.awaiting + st.todo)}%"></span></div>
        <div class="chips">
          ${st.stored ? `<span class="chip warn" data-act="filter" data-v="out" style="cursor:pointer">◑ ${st.stored} stored, not shared</span>` : ''}
          ${st.awaiting + st.todo ? `<span class="chip info" data-act="filter" data-v="out" style="cursor:pointer">◔ ${st.awaiting + st.todo} awaiting / to do</span>` : ''}
          ${st.officersMissing ? `<span class="chip danger" data-act="tab" data-t="officers" style="cursor:pointer">${st.officersMissing} officer report${st.officersMissing > 1 ? 's' : ''} outstanding</span>` : ''}
          ${st.bwcNoReport ? `<span class="chip danger" data-act="tab" data-t="officers" style="cursor:pointer">⚠ ${st.bwcNoReport} with BWC, no supp on Portal</span>` : ''}
          ${st.rmsMissing ? `<span class="chip danger" data-act="closeSel" style="cursor:pointer" title="See Discovery checks on the case overview">${st.rmsMissing} RMS supplement${st.rmsMissing > 1 ? 's' : ''} not on Portal</span>` : ''}
          ${st.needCat ? `<span class="chip warn" data-act="showCats" style="cursor:pointer">? ${st.needCat} to categorize</span>` : ''}
          ${st.disc && st.discovered === st.disc ? '<span class="chip ok">● All discovered</span>' : ''}
        </div>
      </div>
    </section>`;
    const tabs = `<div class="tabs">
      <button class="${S.tab === 'checklist' ? 'on' : ''}" data-act="tab" data-t="checklist">Checklist</button>
      <button class="${S.tab === 'officers' ? 'on' : ''}" data-act="tab" data-t="officers">Officers<span class="n">${c.officers.length || ''}</span></button>
      <button class="${S.tab === 'history' ? 'on' : ''}" data-act="tab" data-t="history">History</button></div>`;
    const tb = `<div class="tb">${tabs}
      ${S.tab === 'checklist' ? `<div class="seg" title="Group items by">${[['checklist', 'By checklist'], ['location', 'By location']].map(([v, l]) => `<button class="${S.groupBy === v ? 'on' : ''}" data-act="groupBy" data-v="${v}">${l}</button>`).join('')}</div>
        <input type="search" id="f-q" placeholder="Search items   ( / )" value="${esc(S.q)}">
        <div class="seg">${[['all', 'All'], ['out', 'Outstanding'], ['na', 'N/A']].map(([v, l]) => `<button class="${S.filter === v ? 'on' : ''}" data-act="filter" data-v="${v}">${l}</button>`).join('')}</div>
        ${S.groupBy === 'checklist' ? `<label class="chk"><input type="checkbox" id="f-hideEmpty" ${S.hideEmpty ? 'checked' : ''}> Hide empty lines</label>` : ''}` : ''}
      <span class="grow"></span>
      <button class="btn" data-act="import" title="Import exports (or drag & drop files here)  ( I )">⇪ Import…</button>
      <button class="btn" data-act="addItem" title="Add item  ( N )">+ Add item</button>
      <button class="btn primary" data-act="generate">Generate checklist</button></div>`;
    let body;
    if (S.tab === 'officers') body = officersView(c);
    else if (S.tab === 'history') body = historyView(c);
    else body = `<div class="split"><div class="sections">${S.groupBy === 'location' ? locationView(c) : sectionsView(c)}</div>${detailView(c)}</div>`;
    return `<div class="wrap">${head}${viperBar()}${tb}${body}</div>`;
  }
  // Court facts from the Prosecution tab (read-only here).
  function courtFields(c) {
    const v = c.viper || {}, n = v.next;
    const ro = (id, l, val) => `<label class="f vro" title="From the case's Prosecution tab. Change it there.">${l}<input type="text" id="${id}" value="${esc(val)}" readonly></label>`;
    return (v.courtCaseNo ? ro('f-court', 'Court case #', v.courtCaseNo) : '') + (v.daName ? ro('f-da', 'Assigned DA', v.daName) : '')
      + (n && n.date ? ro('f-next', 'Next court date', [fmt(n.date), n.time, n.type, n.courtroom ? 'Courtroom ' + n.courtroom : ''].filter(Boolean).join(' · ')) : '');
  }
  // "VIPER case data: 3 new expected items · Review" whenever the case's modules have something the tracker hasn't seen.
  function viperBar() {
    const d = S.vdiff; if (!d || !d.pending) return '';
    const ups = d.updates.filter(u => u.status || u.cls || u.name).length;
    const parts = [d.news.length && `${d.news.length} new expected item${d.news.length > 1 ? 's' : ''}`, ups && `${ups} update${ups > 1 ? 's' : ''}`,
      d.links.length && `${d.links.length} match${d.links.length > 1 ? 'es' : ''} with imported items`, d.officers.length && `${d.officers.length} officer${d.officers.length > 1 ? 's' : ''}`].filter(Boolean);
    return `<div class="card vbar"><span class="vbar-i">V</span><span class="grow"><b>VIPER case data:</b> ${esc(parts.join(' · '))}<div class="faint">From this case's other VIPER tabs. Nothing is added until you review it.</div></span>
      <button class="btn primary" data-act="viperReview">Review</button></div>`;
  }

  function formTag(forms) {
    if (forms === 'IF') return '';
    if (forms === 'I') return '<span class="form-tag i" title="Appears on the Intake checklist only">Intake</span>';
    if (forms === 'F') return '<span class="form-tag f" title="Appears on the FCU checklist only">FCU</span>';
    return '';
  }
  function secTag(sec) {
    if (sec.app) return '<span class="form-tag">Tracking only</span>';
    const f = new Set(sec.lines.map(l => l[3]));
    if (f.size === 1 && f.has('IF')) return '<span class="form-tag">Both forms</span>';
    if (f.size === 1 && f.has('I')) return '<span class="form-tag i">Intake only</span>';
    if (f.size === 1 && f.has('F')) return '<span class="form-tag f">FCU only</span>';
    return '';
  }
  function valChip(L, r) {
    if (L.type === 'app' || L.type === 'track') return '';
    if (L.type === 'sub') return `<span class="val v-blank" title="Counts toward ${esc(LINES[L.into].label)} on the DA checklist">→ ${esc(LINES[L.into].label.replace(/\s*\(.*$/, ''))}</span>`;
    const pin = r.manual ? '<span class="pin" title="Set manually">📌</span>' : '';
    if (L.type === 'check') return r.value ? `<span class="val v-chk">☒ Yes${pin}</span>` : `<span class="val v-unchk">☐${pin}</span>`;
    const v = r.value;
    if (!v) return `<span class="val v-blank" title="Blank on the checklist">—${pin}</span>`;
    const cls = v === 'In File' ? 'v-in' : v === 'Requested' ? 'v-req' : v === 'N/A' ? 'v-na' : 'v-oth';
    return `<span class="val ${cls}">${esc(v === 'Other (specify below)' ? 'Other' : v)}${pin}</span>`;
  }
  const statusSort = (a, b) => D.STATUS_RANK[a.status] - D.STATUS_RANK[b.status] || (a.cls === b.cls ? 0 : a.cls === 'disc' ? -1 : 1) || a.name.localeCompare(b.name, undefined, { numeric: true });

  // Location buckets mirror the old folder structure. Each item lands in the first bucket it matches.
  const BUCKETS = [
    ['qtel', 'Qtel / Physical evidence', 'Property items and PE Lists. Discovered once the PE List reaches the Portal.', i => i.loc.qtel],
    ['ecom', 'Evidence.com', 'Digital evidence. Discovered once shared to the DA.', i => i.loc.ecom],
    ['lfportal', 'Laserfiche + Portal', 'Scanned into Laserfiche and on the DA Portal.', i => i.loc.lf && i.loc.portal],
    ['lf', 'Laserfiche only', 'In Laserfiche but not on the DA Portal yet.', i => i.loc.lf],
    ['portal', 'Portal only', 'On the DA Portal but not in Laserfiche (RMS reports, direct uploads).', i => i.loc.portal],
    ['none', 'Not in any system yet', 'Items with no location marked: still to obtain, upload or scan.', () => true],
  ];
  function bucketOf(it) { return BUCKETS.find(b => b[3](it))[0]; }
  // display order matches the old folder layout; matching priority (above) stays separate
  const BUCKET_ORDER = ['ecom', 'lfportal', 'lf', 'portal', 'qtel', 'none'];
  const bucketsInOrder = () => BUCKET_ORDER.map(id => BUCKETS.find(b => b[0] === id));
  function filterItems(items) {
    const q = S.q.trim().toLowerCase();
    if (S.filter === 'out') items = items.filter(i => i.cls === 'disc' && i.status !== 'discovered');
    if (S.filter === 'na') items = items.filter(i => i.cls !== 'disc');
    if (q) items = items.filter(i => [i.name, i.groupLabel, i.notes, i.meta.barcode, i.meta.serial, LINES[i.line] && LINES[i.line].label].concat(D.alsoOf(i).map(l => LINES[l].label)).join(' ').toLowerCase().includes(q));
    return items;
  }
  function locationView(c) {
    const filtering = S.filter !== 'all' || !!S.q.trim();
    const all = {}; c.items.forEach(i => { (all[bucketOf(i)] = all[bucketOf(i)] || []).push(i); });
    const out = bucketsInOrder().map(([id, title, hint]) => {
      const base = all[id] || [];
      const items = filterItems(base);
      if (!items.length) return '';
      const disc = base.filter(i => i.cls === 'disc'), o = disc.filter(i => i.status !== 'discovered').length;
      const open = S.openB[id] !== undefined ? S.openB[id] : true;
      return `<section class="card sec"><div class="sec-h" data-act="toggleBucket" data-id="${id}" style="cursor:pointer">
          <button class="caret ${open ? 'open' : ''}" aria-label="Expand">${SVG.caret}</button><h2>${esc(title)}</h2><span class="grow"></span>
          <span class="ln-count">${base.length} item${base.length > 1 ? 's' : ''}${o ? ` · <span class="o">${o} not discovered</span>` : disc.length ? ' · all discovered' : ''}</span></div>
        ${open ? `<div class="faint" style="font-size:12px;padding:6px 14px 0">${esc(hint)}</div><div class="items" style="padding:4px 0 8px 8px">${itemsView(c, items, true)}</div>` : ''}</section>`;
    }).join('');
    return out || `<div class="card empty"><h2>Nothing matches</h2><p>${filtering ? 'Try a different search or filter.' : 'No items yet. Import your exports or add items.'}</p></div>`;
  }

  function sectionsView(c) {
    const q = S.q.trim().toLowerCase();
    const filtering = S.filter !== 'all' || !!q;
    const out = [];
    for (const sec of SECTIONS) {
      const rows = [], uniq = new Set();
      for (const l of sec.lines) {
        const L = LINES[l[0]]; const r = D.computeLine(c, L.id);
        let items = r.items;
        if (S.filter === 'out') items = items.filter(i => i.cls === 'disc' && i.status !== 'discovered');
        if (S.filter === 'na') items = items.filter(i => i.cls !== 'disc');
        if (q) items = items.filter(i => [i.name, i.groupLabel, i.notes, i.meta.barcode, i.meta.serial].join(' ').toLowerCase().includes(q));
        if (filtering && !items.length) continue;
        if (!filtering && S.hideEmpty && !r.total && !r.manual && !r.value) continue;
        if (!filtering && L.into === 'other_digital' && L.id !== 'video' && !r.total && !S.showSubs) continue;
        r.items.forEach(i => uniq.add(i));
        rows.push(lineView(c, L, r, items, filtering));
      }
      if (!rows.length) continue;
      const n = uniq.size, o = [...uniq].filter(i => i.cls === 'disc' && i.status !== 'discovered').length;
      out.push(`<section class="card sec"><div class="sec-h"><h2>${esc(sec.title)}</h2>${secTag(sec)}<span class="grow"></span>
        <span class="ln-count">${n ? `${n} item${n > 1 ? 's' : ''}` : ''}${o ? ` · <span class="o">${o} outstanding</span>` : ''}</span></div>${rows.join('')}</section>`);
    }
    if (!out.length) return `<div class="card empty"><h2>Nothing matches</h2><p>${S.filter === 'out' ? 'No outstanding items — everything discoverable has been discovered.' : 'Try a different search.'}</p></div>`;
    return out.join('');
  }

  function lineView(c, L, r, items, filtering) {
    const open = filtering || (S.open[L.id] !== undefined ? S.open[L.id] : r.total > 0);
    const sel = S.sel && S.sel.t === 'line' && S.sel.id === L.id;
    let count = '';
    if (r.total) {
      const own = r.items, oDisc = own.filter(i => i.cls === 'disc'), oDone = oDisc.filter(i => i.status === 'discovered').length, oOut = oDisc.length - oDone;
      if (D.isFormLine(L)) count = oDisc.length ? `${oDone}/${oDisc.length} discovered` : '';
      else count = `${own.length} item${own.length > 1 ? 's' : ''}${oOut ? ` · <span class="o">${oOut} outstanding</span>` : ''}`;
      const onB = D.INT_LINES.includes(L.id) ? own.filter(D.onBwc).length : 0;
      if (onB) count = `${onB} on BWC${count ? ' · ' + count : ''}`;
      if (own.length - oDisc.length) count += `${count ? ' · ' : ''}${own.length - oDisc.length} N/A`;
    }
    const hint = L.id === 'other_digital' ? `<button class="btn ghost sm" data-act="showSubs">${S.showSubs ? 'Hide empty subcategories' : 'Show all subcategories'}</button>` : L.into ? `<span class="faint" style="font-size:12px">counts as ${esc(LINES[L.into].label.replace(/\s*\(.*$/, ''))}</span>`
      : L.formLabel !== L.label && D.isFormLine(L) ? `<span class="faint" style="font-size:12px">on form: “${esc(L.formLabel)}”</span>` : '';
    return `<div class="ln ${r.total || r.value ? '' : 'ln-empty'} ${sel ? 'sel' : ''}">
      <div class="ln-h" data-act="selLine" data-id="${L.id}">
        <button class="caret ${open ? 'open' : ''} ${r.total ? '' : 'none'}" data-act="toggleLine" data-id="${L.id}" aria-label="Expand">${SVG.caret}</button>
        <span class="ln-label">${L.into ? '<span class="faint">↳ </span>' : ''}${esc(L.label)} ${formTag(L.forms)} ${hint}</span>
        <span class="ln-count">${count}</span>${valChip(L, r)}
      </div>
      ${open && items.length ? `<div class="items">${itemsView(c, items, false, L.id)}</div>` : ''}
    </div>`;
  }

  function itemsView(c, items, showLine, lineId) {
    const groups = new Map(); const order = [];
    items.slice().sort(statusSort).forEach(it => {
      // a file filed elsewhere that also counts here stays out of its group, so group actions don't reach files on the other line
      if (it.group && (!lineId || it.line === lineId || it.group.split('|')[1] === lineId)) { if (!groups.has(it.group)) { groups.set(it.group, []); order.push({ g: it.group }); } groups.get(it.group).push(it); }
      else order.push({ it });
    });
    const grpRows = [], solo = [];
    order.forEach(o => {
      if (o.it) solo.push(itemRow(c, o.it, showLine, o.it.group ? D.soloLabel(o.it) : '', lineId));
      else { const list = groups.get(o.g); const lone = list.length === 1 ? D.soloLabel(list[0]) : ''; if (lone) grpRows.push([lone, itemRow(c, list[0], showLine, lone, lineId)]); else if (list.length === 1) solo.push(itemRow(c, list[0], showLine, '', lineId)); else grpRows.push([list[0].groupLabel || 'Group', groupRow(c, o.g, list, lineId)]); }
    });
    grpRows.sort((a, b) => a[0].localeCompare(b[0]));
    return grpRows.map(g => g[1]).join('') + solo.join('');
  }
  function locChips(it) { return LOCS.filter(([k]) => it.loc[k]).map(([, s, l]) => `<span class="loc" title="${l}">${s}</span>`).join(''); }
  function shortDate(iso) { if (!iso) return ''; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso); return m ? `${+m[2]}/${+m[3]}/${m[1].slice(2)}` : iso; }
  function itemRow(c, it, showLine, head, lineId) {
    const others = [it.line].concat(D.alsoOf(it)).filter(l => l !== (lineId || it.line));
    const intBwc = D.INT_LINES.includes(lineId || it.line) && D.onBwc(it);
    const sel = S.sel && S.sel.t === 'item' && S.sel.id === it.id;
    const date = it.status === 'discovered' ? it.dates.discovered : it.dates[it.status];
    return `<div class="it ${sel ? 'sel' : ''} ${it.cls}" data-act="selItem" data-id="${it.id}">
      <span class="st st-${it.status}" title="${D.STATUS_LABEL[it.status]}">${ICON[it.status]}</span>
      <span class="nm" title="${esc(head ? `${head}: ${it.name}` : it.name)}">${head ? `<b style="font-weight:600">${esc(head)}</b> <span class="faint" style="font-size:12px">${esc(displayName(c, it))}</span>` : esc(displayName(c, it))}${it.cls === 'na' ? '<span class="badge na">N/A</span>' : ''}${intBwc ? '<span class="badge also" title="This interview was recorded on body worn camera">On BWC</span>' : ''}${others.filter(l => !(intBwc && l === 'bwc')).map(l => `<span class="badge also" title="Also counts as ${esc(LINES[l].label)}">+ ${esc(D.shortLine(l))}</span>`).join('')}${showLine && LINES[it.line] ? `<span class="faint" style="font-size:12px"> · ${esc(LINES[it.line].label)}</span>` : ''}</span>
      <span class="locs">${locChips(it)}</span>
      <span class="dt" title="${esc(SHORT[it.status])} ${esc(fmt(date))}">${shortDate(date)}</span></div>`;
  }
  function aggStatus(list) {
    const disc = list.filter(i => i.cls === 'disc'); const base = disc.length ? disc : list;
    const d = base.filter(i => i.status === 'discovered').length;
    if (d === base.length) return 'discovered';
    if (base.some(i => i.status === 'stored') || d) return 'stored';
    if (base.some(i => i.status === 'awaiting')) return 'awaiting';
    return 'todo';
  }
  function groupRow(c, g, list, lineId) {
    const sel = S.sel && S.sel.t === 'group' && S.sel.g === g;
    const open = !!S.openG[g];
    const disc = list.filter(i => i.cls === 'disc'); const d = disc.filter(i => i.status === 'discovered').length;
    const st = aggStatus(list);
    const locs = {}; list.forEach(i => LOCS.forEach(([k]) => { if (i.loc[k]) locs[k] = 1; }));
    const shown = list.slice(0, 250);
    return `<div class="it grp ${sel ? 'sel' : ''}" data-act="selGroup" data-g="${esc(g)}">
      <button class="caret ${open ? 'open' : ''}" data-act="toggleGroup" data-g="${esc(g)}" aria-label="Expand group">${SVG.caret}</button>
      <span class="nm"><span class="st st-${st}">${ICON[st]}</span> <b>${esc(list[0].groupLabel || 'Group')}</b><span class="cnt">${list.length} files</span></span>
      <span class="locs">${locChips({ loc: locs })}</span>
      <span class="dt">${disc.length ? (d === disc.length ? 'all shared' : `${d}/${disc.length} shared`) : ''}</span></div>
      ${open ? `<div class="grp-items">${shown.map(i => itemRow(c, i, false, '', lineId)).join('')}${list.length > shown.length ? `<div class="more">+ ${list.length - shown.length} more — select the group to see all</div>` : ''}</div>` : ''}`;
  }

  // ------------------------------------------------------------------ detail panel
  function lineOptions(sel) {
    return SECTIONS.map(s => `<optgroup label="${esc(s.title)}">${s.lines.map(l => `<option value="${l[0]}" ${l[0] === sel ? 'selected' : ''}>${esc(l[1])}${l[3] === 'I' ? ' (Intake)' : l[3] === 'F' ? ' (FCU)' : ''}</option>`).join('')}</optgroup>`).join('');
  }
  function officerOptions(c, sel) {
    return `<option value="">—</option>` + c.officers.slice().sort((a, b) => a.last.localeCompare(b.last)).map(o => `<option value="${o.id}" ${o.id === sel ? 'selected' : ''}>${esc(officerName(o))}</option>`).join('');
  }
  function detailView(c) {
    const s = S.sel;
    if (s && s.t === 'item') { const it = findItem(s.id); if (it) return itemPanel(c, it); }
    if (s && s.t === 'group') { const list = c.items.filter(i => i.group === s.g); if (list.length) return groupPanel(c, s.g, list); }
    if (s && s.t === 'line' && LINES[s.id]) return linePanel(c, LINES[s.id]);
    return summaryPanel(c);
  }
  const META_LABELS = { barcode: 'Barcode', qtelCat: 'Qtel category', money: 'Money total', unit: 'Unit', otherCase: 'Names case #', make: 'Make', model: 'Model', serial: 'Serial #', qty: 'Qty', fileType: 'File type', recorded: 'Recorded', duration: 'Duration',
    sharedTo: 'Shared to', sharedOn: 'Shared on', ecomStatus: 'E.com status', ecomCategory: 'E.com category', pages: 'Pages', lfPath: 'Laserfiche path', lfUploaded: 'LF "Uploaded to DA"', portalFile: 'Portal file', duplicates: 'Copies in Laserfiche' };
  const SRC = { manual: 'Manual', ecom: 'Evidence.com', lf: 'Laserfiche', portal: 'DA Portal', rms: 'RMS report', qtel: 'Qtel', viper: 'VIPER case data' };
  const PART = { doc: 'warrant', return: 'return', production: 'records', extraction: 'extraction', kit: 'kit', sane: 'SANE report', lab: 'lab report', item: 'item', dfe: 'exam report', tests: 'tests', ccic: 'CCIC',
    form: 'consent form', interview: 'interview', statement: 'statement', witness_list: 'witness list', ncic: 'criminal history', priors: 'priors', pros_report: 'report', affidavit: 'PC affidavit', report: 'report', files: 'reported files', isp: 'ISP records' };
  // Where the item came from in VIPER (the modules that expect it), with a way back.
  function originsView(it) {
    const os = Array.isArray(it.origins) ? it.origins : [], L = window.DTLinks;
    if (!os.length) return '';
    const can = !!(CTX && typeof CTX.showOrigin === 'function');
    return `<div class="d-sec"><h3>From VIPER</h3>
      ${it.meta.viperWhy ? `<div class="faint vwhy">${esc(it.meta.viperWhy)}</div>` : ''}
      ${it.meta.viperOverdue && it.status !== 'discovered' ? `<div class="warnbox">The return was due ${esc(fmt(it.meta.viperOverdue))} and VIPER shows nothing received.</div>` : ''}
      ${os.map((o, k) => `<div class="vorg"><span class="grow">${esc(L ? L.moduleLabel(o.module) : o.module)}${PART[o.part] ? ` <span class="faint">· ${esc(PART[o.part])}</span>` : ''}</span>${can ? `<button class="btn sm" data-act="showOrigin" data-id="${it.id}" data-i="${k}" title="Open it on the case page (closes the tracker)">Show in VIPER</button>` : ''}</div>`).join('')}
      ${os.some(o => o.part === 'witness_list') && CTX && typeof CTX.viperData === 'function' ? `<div class="vorg"><span class="grow faint">Victims, witnesses and involved persons from the case, plus the Officers tab. Juveniles show a parent / guardian.</span><button class="btn sm" data-act="witnessList" data-id="${it.id}" data-mode="open" title="Open a copy to read; nothing is saved">Preview</button><button class="btn sm primary" data-act="witnessList" data-id="${it.id}" data-mode="case" title="Save the PDF to the case (Forms) and mark this item Stored">Make witness list</button></div>` : ''}</div>`;
  }

  function itemPanel(c, it) {
    const meta = Object.entries(it.meta).filter(([k, v]) => META_LABELS[k] && v !== '' && v != null).map(([k, v]) => `<dt>${META_LABELS[k]}</dt><dd>${esc(v)}</dd>`).join('')
      + ((it.meta.barcodes || []).length ? `<dt>Items on list</dt><dd>${it.meta.barcodes.length}</dd>` : '');
    const qcat = { E: 'Evidence', S: 'Safekeeping', F: 'Found', N: 'Non-evidence' };
    return `<aside class="card detail">
      <div class="d-h"><div class="grow"><div class="kicker">${esc(SRC[it.source] || 'Item')}${D.INT_LINES.some(l => D.onLine(it, l)) && D.onBwc(it) ? ' · Interview on BWC' : ''}${it.meta.qtelCat ? ' · ' + (qcat[it.meta.qtelCat] || it.meta.qtelCat) : ''}</div><div class="title">${esc(displayName(c, it))}</div></div>
        <button class="btn ghost icon" data-act="closeSel" title="Close (Esc)">✕</button></div>
      <label class="f">Name<input type="text" id="d-name" data-if="name" value="${esc(it.name)}"></label>
      ${catPrompt(c, it)}
      ${itemWarnings(c, it)}
      ${D.INT_LINES.includes(it.line) ? intSwitch(it.line, 'setInt') : ''}
      <label class="f">Checklist line<select id="d-line" data-if="line">${lineOptions(it.line)}</select></label>
      ${alsoView([it], 'd')}
      <div class="d-sec"><h3>Classification</h3><div class="seg">${CLS.map(([v, l]) => `<button class="${it.cls === v ? 'on' : ''}" data-act="setCls" data-v="${v}">${l}</button>`).join('')}</div></div>
      <div class="d-sec"><h3>Status</h3><div class="stepper">${D.STATUSES.map(s => {
        const cur = it.status === s, done = D.STATUS_RANK[s] < D.STATUS_RANK[it.status];
        return `<button class="step ${cur ? 'cur' : ''} ${done ? 'done' : ''} st-${s}" data-act="setStatus" data-v="${s}"><span class="st st-${s}">${ICON[s]}</span><span class="s-l">${SHORT[s]}</span><span class="s-d">${shortDate(it.dates[s])}</span></button>`;
      }).join('')}</div>
        <label class="f">${SHORT[it.status]} date<input type="date" id="d-date" data-if="date" value="${esc(it.dates[it.status] || '')}"></label></div>
      <div class="d-sec"><h3>Where it lives</h3><div class="locgrid">${LOCS.map(([k, , l]) => `<label class="chk"><input type="checkbox" id="d-loc-${k}" data-if="loc:${k}" ${it.loc[k] ? 'checked' : ''}> ${l}</label>`).join('')}</div></div>
      ${proofView(c, it)}
      ${originsView(it)}
      <label class="f">Officer / owner<select id="d-off" data-if="officer">${officerOptions(c, it.officer)}</select></label>
      <label class="f">Notes<textarea id="d-notes" data-if="notes" rows="3" placeholder="Anything worth remembering about this item">${esc(it.notes)}</textarea></label>
      ${meta ? `<div class="d-sec"><h3>Details</h3><dl class="kv">${meta}</dl></div>` : ''}
      ${it.group ? `<div class="row"><span class="faint">In group <b>${esc(it.groupLabel)}</b></span><span class="grow"></span><button class="btn sm" data-act="selGroupOf" data-id="${it.id}">Open group</button></div>` : ''}
      ${it.history.length ? `<div class="d-sec"><h3>History</h3><div class="hist">${it.history.slice().reverse().map(h => `<div><span>${fmt(h.d)}</span><span>${esc(h.m)}</span></div>`).join('')}</div></div>` : ''}
      <div class="row"><span class="grow"></span><button class="btn sm danger" data-act="delItem" data-id="${it.id}">Delete item</button></div>
    </aside>`;
  }

  // ------------------------------------------------------------------ manual discovery checks (Qtel, RMS, Evidence.com)
  const CHECK_TEXT = {
    qtel: 'Qtel: any physical items added since the last PE List went to the Portal? (A new Qtel import compares it for you.)',
    rms: 'RMS: every supplement on the case is on the DA Portal. RMS reports aren\'t in Laserfiche, so only a look at RMS catches a new one.',
    ecom: 'Evidence.com: no evidence for this case outside the case folder (loose evidence), and nothing in the case left out of the share.',
  };
  function checkLine(c, k, stale, act) {
    const d = (c.checks[k] || {}).date;
    const na = D.checkNA(c, k), byHand = !!(c.checks[k] || {}).na;
    const ev = c.filing.evidence;
    const hint = k === 'qtel' && ev.physical && !c.items.some(i => i.loc.qtel) ? 'The Prosecution Report lists custodial items, but no Qtel list has been imported.'
      : k === 'ecom' && ev.digital && !c.items.some(i => i.loc.ecom) ? 'The Prosecution Report says there is digital evidence, but no Evidence.com export has been imported.' : '';
    if (na) return `<div class="chkline na" style="display:flex;gap:8px;align-items:flex-start;margin:6px 0">
      <span class="st faint">–</span><span class="grow faint" style="font-size:12.5px">${esc(CHECK_TEXT[k].split(':')[0])}: not applicable<div>${esc(na)}${byHand ? ` · <a href="#" data-${act}="checkNA" data-k="${k}" data-v="">undo</a>` : ''}</div></span></div>`;
    return `<div class="chkline ${stale ? 'stale' : ''}" style="display:flex;gap:8px;align-items:flex-start;margin:6px 0">
      <span class="st ${stale ? 'st-awaiting' : 'st-discovered'}">${stale ? '!' : ICON.discovered}</span>
      <span class="grow" style="font-size:12.5px">${esc(CHECK_TEXT[k])}<div class="faint">${d ? `Checked ${fmt(d)}${stale ? ': before the latest import' : ''}` : 'Never checked'}</div>
        ${hint ? `<div style="color:var(--warn);font-size:12px">${esc(hint)}</div>` : ''}
        ${k === 'rms' ? `<label class="faint" style="font-size:12px">Highest supplement # in RMS: <input type="number" min="0" max="999" id="${act === 'mact' ? 'g' : 'c'}-rms-high" data-rmshigh="1" value="${esc((c.checks.rms || {}).highest || '')}" style="width:70px" placeholder=".0__"></label>` : ''}</span>
      <span style="display:flex;flex-direction:column;gap:4px"><button class="btn sm" data-${act}="checkDone" data-k="${k}">Checked today</button>
        ${k !== 'rms' ? `<button class="btn sm ghost" data-${act}="checkNA" data-k="${k}" data-v="1" title="This case has no ${k === 'qtel' ? 'property in Qtel' : 'Evidence.com evidence'}">Not applicable</button>` : ''}</span></div>`;
  }

  // ------------------------------------------------------------------ filing (v1.1.0: Filing Checklist, who to tell)
  // Contacts and email wording are saved on this computer (localStorage viperDT.mail). VIPER ships them blank.
  const contacts = () => DM.mailContacts(S.mail);
  function saveMail(next) {
    S.mail = { contacts: next.contacts || {}, templates: next.templates || {}, me: next.me || {} };
    LS.set('mail', S.mail);
  }
  const REQ_ICON = { done: ['st-discovered', ICON.discovered], partial: ['st-stored', ICON.stored], requested: ['st-awaiting', ICON.awaiting], missing: ['st-todo', ICON.todo], na: ['faint', '–'] };
  const filingSet = c => DM.filingSet(c);
  const filingSummary = c => DM.filingSummary(c);
  function filingFields(c) {
    const f = c.filing;
    const opt = (v, cur, l) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`;
    const tri = cur => [['', 'Not known'], ['yes', 'Yes'], ['no', 'No']].map(([v, l]) => opt(v, cur === true ? 'yes' : cur === false ? 'no' : '', l)).join('');
    return `<div class="fil-grid">
      <label class="f">County<select data-fl="county">${opt('', f.county, 'Choose…')}${D.COUNTIES.map(([v, l]) => opt(v, f.county, l)).join('')}</select></label>
      <label class="f">Filing<select data-fl="type">${opt('', f.type, 'Choose…')}${D.FILING_TYPES.map(([v, l]) => opt(v, f.type, l)).join('')}</select></label>
      <label class="f">DA unit<select data-fl="unit">${D.UNITS.map(([v, l]) => opt(v, f.unit, l)).join('')}</select></label>
      <label class="chk" style="align-self:end"><input type="checkbox" data-fl="juvenile" ${f.juvenile ? 'checked' : ''}> Juvenile</label>
      <label class="f">Property booked (Qtel)<select data-fl="physical">${tri(f.evidence.physical)}</select></label>
      <label class="f">Digital evidence (Evidence.com)<select data-fl="digital">${tri(f.evidence.digital)}</select></label>
      ${c.defendants.map(d => `<label class="f">DOB · ${esc(d)}<input type="date" data-fdob="${esc(d)}" value="${esc((f.people[d] || {}).dob || '')}"></label>
        ${f.juvenile && f.county === 'adams' ? `<label class="f">School · ${esc(d)}<input type="text" data-fschool="${esc(d)}" value="${esc((f.people[d] || {}).school || '')}" placeholder="School enrollment"></label>` : '<span></span>'}`).join('')}
    </div>`;
  }
  function reqRow(c, r) {
    const [cls, ic] = REQ_ICON[r.state] || REQ_ICON.missing;
    return `<div class="req"><span class="st ${cls}">${ic}</span><span class="grow"><b>${esc(r.label)}</b> <span class="faint">${esc(r.where)}</span>
        ${r.detail ? `<div class="faint">${esc(r.detail)}</div>` : ''}
        ${r.manual ? `<div class="faint">Marked ${r.state === 'na' ? 'N/A' : 'done'} by hand · <a href="#" data-act="reqSet" data-id="${esc(r.id)}" data-v="">undo</a></div>` : ''}
        ${r.dispatch && r.state !== 'done' && r.state !== 'na' ? `<div class="row" style="margin-top:4px"><button class="btn sm" data-act="mailDispatch">${c.filing.dispatchReq ? 'Email Dispatch again…' : 'Email Dispatch…'}</button>
          <label class="chk faint" style="font-size:12px" title="Anything related to an M-1 (mental health hold) goes through Records for redaction before it's shared"><input type="checkbox" data-fl="m1" ${c.filing.m1 ? 'checked' : ''}> Involves an M-1 (mental health hold)</label></div>` : ''}
        ${r.id === 'misd_intake' ? '<div class="row" style="margin-top:4px"><button class="btn sm" data-act="jeffcoForm">Fill in the form…</button></div>' : ''}</span>
      ${!r.manual && r.state !== 'done' && r.state !== 'na' ? `<span class="req-b"><button class="btn sm ghost" data-act="reqSet" data-id="${esc(r.id)}" data-v="done" title="It's done, in a way the app can't see">Done</button><button class="btn sm ghost" data-act="reqSet" data-id="${esc(r.id)}" data-v="na" title="Doesn't apply to this case">N/A</button></span>` : ''}</div>`;
  }
  function notifyRow(c) {
    const f = c.filing, plan = D.notifyPlan(c, contacts());
    if (plan.mode === 'unknown') return '';
    if (plan.mode === 'none') return `<div class="req"><span class="st faint">–</span><span class="grow"><b>Notify the DA</b><div class="faint">${esc(plan.why)}</div></span></div>`;
    const addr = plan.to ? esc(plan.to) : '<span style="color:var(--warn)">No address set</span> · <a href="#" data-act="contacts">Contacts…</a>';
    return `<div class="req"><span class="st ${f.notified ? 'st-discovered' : 'st-todo'}">${f.notified ? ICON.discovered : ICON.todo}</span>
      <span class="grow"><b>${plan.purpose === 'appointment' ? 'Email the DA for an appointment' : 'Email the DA'}</b> <span class="faint">${esc(plan.who.label)}${plan.who.name ? ' · ' + esc(plan.who.name) : ''}</span>
        <div class="faint">${f.notified ? `Emailed ${esc(fmt(f.notified.date))} · <a href="#" data-act="unNotify">undo</a>` : addr}${plan.need.length && !f.notified ? ` · <span style="color:var(--warn)">needs ${esc(plan.need.join(', '))}</span>` : ''}</div>
        ${plan.notes.map(n => `<div style="color:var(--warn);font-size:12px">${esc(n)}</div>`).join('')}</span>
      <span class="req-b"><button class="btn sm${f.notified ? ' ghost' : ' primary'}" data-act="mailDA">Email DA…</button></span></div>`;
  }
  function filingBox(c) {
    const f = c.filing, set = filingSet(c);
    const reqs = set ? D.filingRequirements(c) : [];
    const open = reqs.filter(r => r.state !== 'done' && r.state !== 'na');
    const editOpen = S.filOpen != null ? S.filOpen : !set;
    return `<div class="d-sec fil"><h3>Filing${set ? ` <span class="faint" style="font-weight:500;text-transform:none;letter-spacing:0">${esc(filingSummary(c))}</span>` : ''}</h3>
      ${!set ? '<div class="explain">Drop the <b>Prosecution Report</b> PDF on this case to fill this in, or set the county and filing type here.</div>' : ''}
      ${f.fromReport ? `<div class="faint" style="font-size:12px">Filled in from the Prosecution Report on ${esc(fmt(f.fromReport.date))}</div>` : ''}
      <details class="fil-edit" ${editOpen ? 'open' : ''}><summary data-act="filEdit">${set ? 'Change filing details' : 'Filing details'}</summary>${filingFields(c)}</details>
      ${set ? `<div class="reqs">${reqs.map(r => reqRow(c, r)).join('')}${notifyRow(c)}</div>
        ${open.length ? `<div class="faint" style="font-size:12px">${open.length} of ${reqs.length} still needed for the filing</div>` : '<div class="okbox">Everything this filing needs is in.</div>'}` : ''}
      <div class="row" style="margin-top:4px"><span class="grow"></span><a href="#" class="faint" style="font-size:12px" data-act="contacts">DA and Dispatch contacts…</a></div>
    </div><div class="sep"></div>`;
  }
  // In the Generate window: what the filing still needs (from the Filing Checklist). Generating is still allowed.
  function genFiling(c) {
    if (!filingSet(c)) return '<div class="warnbox">The filing details (county and filing type) aren\'t set, so the app can\'t check this case against the Filing Checklist. Drop the Prosecution Report on the case, or set them on the case overview.</div>';
    const open = D.filingRequirements(c).filter(r => r.state !== 'done' && r.state !== 'na');
    if (!open.length) return '';
    return `<div class="warnbox"><b>Still needed for a ${esc(filingSummary(c))} filing:</b>${open.map(r => `<div>${(REQ_ICON[r.state] || REQ_ICON.missing)[1]} ${esc(r.label)}${r.detail ? ` <span class="faint">(${esc(r.detail)})</span>` : ''}</div>`).join('')}</div>`;
  }
  // ------------------------------------------------------------------ email drafts (never sent by VIPER: the officer presses Send)
  async function openMail(m, kind) {
    await callApi({ op: 'openMail', caseNumber: CTX.caseNumber, kind, url: D.mailtoUrl(m) });
  }
  function mailModal(kind) {
    const c = S.cur;
    const { plan, m } = DM.mailDraft(c, kind, S.mail);
    if (!m) { toast(plan && plan.why ? plan.why : 'No email is needed for this filing'); return; }
    const st = { busy: false };
    openModal({
      title: kind === 'da' ? (plan.purpose === 'appointment' ? 'Email the DA for an appointment' : 'Email the DA') : 'Ask Dispatch for 911 / CAD / radio',
      body: () => `${kind === 'da' && plan.need.length ? `<div class="warnbox">Still needed: ${esc(plan.need.join(', '))}. Fill ${plan.need.length > 1 ? 'them' : 'it'} in on the case overview, or type ${plan.need.length > 1 ? 'them' : 'it'} into the email.</div>` : ''}
        ${kind === 'da' ? plan.notes.map(n => `<div class="warnbox">${esc(n)}</div>`).join('') : ''}
        ${!m.to.trim() ? '<div class="warnbox">No address is set for this contact. Type it below, or add it once under <a href="#" data-mact="contacts">Contacts…</a> so it is filled in next time.</div>' : ''}
        <label class="f">To<input type="text" id="m-to" value="${esc(m.to)}"></label>
        <label class="f">Subject<input type="text" id="m-subject" value="${esc(m.subject)}"></label>
        <label class="f">Message<textarea id="m-body" rows="11">${esc(m.body)}</textarea></label>
        <div class="faint" style="font-size:12px">Opens a draft in your mail program so you can check it and press Send. VIPER never sends it. Addresses and wording are under Contacts.</div>`,
      foot: () => `<span class="grow"></span><button class="btn" data-mact="close">Cancel</button><button class="btn primary" data-mact="open">Open in mail program</button>`,
      onInput: e => { const k = { 'm-to': 'to', 'm-subject': 'subject', 'm-body': 'body' }[e.target.id]; if (k) m[k] = e.target.value; },
      act: {
        contacts: (el, e) => { if (e && e.preventDefault) e.preventDefault(); contactsModal(); },
        open: async () => {
          if (st.busy) return; st.busy = true;
          try {
            await openMail(m, kind);
            DM.recordEmail(c, kind, m.to);
            closeModal(); touch(); toast('Draft opened in your mail program. Press Send there.');
          } catch (e) { console.error(e); toast('Could not open the mail program: ' + (e.message || e), true); }
          finally { st.busy = false; }
        },
      },
    });
  }
  // DA / Dispatch contacts and the Dispatch email wording. Saved on this computer only; VIPER ships them blank.
  function contactsModal() {
    const T = () => DM.mailTemplates(S.mail);
    openModal({
      title: 'DA and Dispatch contacts', wide: true,
      body: () => `<div class="explain">Who gets the “Email DA” and “Email Dispatch” drafts. Enter each address once; they are saved on this computer and used for every case.</div>
        <table class="tbl contacts"><thead><tr><th>Who</th><th>Name(s)</th><th>Email (separate several with ;)</th></tr></thead><tbody>
        ${Object.entries(contacts()).map(([k, v]) => `<tr><td>${esc(v.label)}</td><td><input type="text" data-ck="${esc(k)}" data-cf2="name" aria-label="${esc(v.label)} name" value="${esc(v.name || '')}"></td><td><input type="text" data-ck="${esc(k)}" data-cf2="to" aria-label="${esc(v.label)} email" value="${esc(v.to || '')}"></td></tr>`).join('')}
        </tbody></table>
        <label class="f">Dispatch email subject <span class="faint">({case} = the case number)</span><input type="text" data-tk="dispatchSubject" value="${esc(T().dispatchSubject)}"></label>
        <label class="f">Dispatch email message<textarea data-tk="dispatchBody" rows="4">${esc(T().dispatchBody)}</textarea></label>`,
      foot: () => `<button class="btn ghost" data-mact="reset">Clear contacts and reset wording</button><span class="grow"></span><button class="btn primary" data-mact="close">Done</button>`,
      onChange: e => {
        const t = e.target;
        if (t.dataset.ck) saveMail(DM.editContact(S.mail, t.dataset.ck, t.dataset.cf2, t.value));
        else if (t.dataset.tk) saveMail(DM.editTemplate(S.mail, t.dataset.tk, t.value));
        else return;
        if (S.view === 'case') render();
      },
      act: {
        reset: async () => {
          if (!(await ask('Clear every DA and Dispatch contact and put the Dispatch email wording back to the default?', { danger: true, okText: 'Clear' }))) return;
          saveMail({ contacts: {}, templates: {}, me: S.mail.me }); drawModal(); if (S.view === 'case') render();
        },
      },
    });
  }
  // ------------------------------------------------------------------ Jeffco Misdemeanor Intake Form (fillable PDF, filled by the main process)
  function jeffcoFormModal() {
    const c = S.cur, rep = c.filing.fromReport || {};
    const s0 = DM.jeffcoStart(c, S.mail.me);
    const st = { me: s0.me, charges: s0.charges, contact: s0.contact, remember: true, busy: false };
    const defs = c.defendants.length ? c.defendants : [''];
    const inp = (key, label, val, ph) => `<label class="f">${esc(label)}<input type="text" data-jf="${key}" value="${esc(val)}" placeholder="${esc(ph || '')}"></label>`;
    const go = async mode => {
      if (st.busy) return; st.busy = true;
      try {
        const docs = defs.map(d => ({ form: 'J', fileName: DM.jeffcoFileName(c, d, defs.length > 1), pdf: { values: DM.jeffcoValues(c, d, st.me, st.charges), contact: Object.assign({}, st.contact) } }));
        const r = await callApi({ op: 'generate', caseNumber: CTX.caseNumber, mode, docs });
        if (r.canceled) return;
        (r.files || []).forEach(f => { if (f.unmapped && f.unmapped.length) console.warn('Jeffco form fields not found:', f.unmapped); });
        if (st.remember) saveMail({ contacts: S.mail.contacts, templates: S.mail.templates, me: Object.fromEntries(DM.JEFFCO_ME.map(k => [k, String(st.me[k] || '').trim()])) });
        if (mode !== 'open') DM.recordJeffco(c, st, r.files.map(f => f.fileName));
        else c.filing.misdForm = { charges: st.charges.slice(), contact: Object.assign({}, st.contact) };
        closeModal(); touch();
        const n = r.files.length, what = n > 1 ? `${n} forms` : 'Form';
        toast(mode === 'open' ? `${what} opened` : mode === 'case' ? `${what} saved to the case (Forms)` : `${what} saved`);
      } catch (e) { console.error(e); toast('Could not fill the form: ' + (e.message || e), true); }
      finally { st.busy = false; }
    };
    openModal({
      title: 'Jeffco Misdemeanor Intake Form', wide: true,
      body: () => `<div class="explain">Jeffco's misdemeanor warrant charging request (*DO NOT DISCOVER*: it goes to the DA, not the defense). ${defs.length > 1 ? `One form per defendant: ${esc(defs.join(' · '))}.` : `Defendant: <b>${esc(defs[0] || 'none listed')}</b>.`} Case ${esc(c.caseNo)}.</div>
        <div class="fgrid">
          ${inp('me.officer', 'Filing officer', st.me.officer, 'Name and badge #')}${inp('me.phone', 'Phone number', st.me.phone)}
          ${inp('me.email', 'Email address', st.me.email)}<span></span>
          ${inp('me.supName', 'Supervisor name', st.me.supName)}${inp('me.supEmail', 'Supervisor email', st.me.supEmail)}
          ${inp('me.alt1', 'Alternate contact #1', st.me.alt1)}${inp('me.alt1Email', 'Email', st.me.alt1Email)}
          ${inp('me.alt2', 'Alternate contact #2', st.me.alt2)}${inp('me.alt2Email', 'Email', st.me.alt2Email)}
        </div>
        <label class="chk"><input type="checkbox" data-jk="remember" ${st.remember ? 'checked' : ''}> Remember my details on this computer for next time</label>
        <div class="d-sec"><h3>Recommended charges for filing</h3>
          <div class="faint" style="font-size:12px">List the statute and any aggravators. ${rep.charges && rep.charges.length ? 'Filled in from the Prosecution Report.' : 'Drop the Prosecution Report on the case to fill these in.'}</div>
          ${st.charges.map((v, i) => `<label class="f">${i + 1}.<input type="text" data-jf="charge.${i}" value="${esc(v)}"></label>`).join('')}
          ${s0.extra.length ? `<div class="warnbox">The report has ${s0.extra.length + 8} charges and the form has 8 lines. Not included: ${esc(s0.extra.join(' · '))}</div>` : ''}</div>
        <div class="d-sec"><h3>Contact by the Intake DDA if their filing decision is different</h3>
          <div class="row"><label class="chk"><input type="radio" name="jyes" data-jk="yes" value="1" ${st.contact.yes ? 'checked' : ''}> Yes, at the above:</label>
            <label class="chk"><input type="checkbox" data-jk="phone" ${st.contact.phone ? 'checked' : ''} ${st.contact.yes ? '' : 'disabled'}> phone number</label>
            <label class="chk"><input type="checkbox" data-jk="email" ${st.contact.email ? 'checked' : ''} ${st.contact.yes ? '' : 'disabled'}> email address</label></div>
          <label class="chk"><input type="radio" name="jyes" data-jk="yes" value="0" ${st.contact.yes ? '' : 'checked'}> No, I defer to the assigned DDA.</label></div>`,
      foot: () => `<span class="grow faint">Fills the fillable PDF. Upload it with the case.</span><button class="btn" data-mact="close">Cancel</button><button class="btn" data-mact="go" data-mode="open" title="Opens a temporary copy; nothing is kept">Open</button><button class="btn" data-mact="go" data-mode="folder">Save to folder…</button><button class="btn primary" data-mact="go" data-mode="case">Save to case</button>`,
      onInput: e => {
        const k = e.target.dataset.jf; if (!k) return;
        const [a, b] = k.split('.');
        if (a === 'me') st.me[b] = e.target.value; else st.charges[+b] = e.target.value;
      },
      onChange: e => {
        const k = e.target.dataset.jk; if (!k) return;
        if (k === 'yes') st.contact.yes = e.target.value === '1';
        else if (k === 'remember') st.remember = e.target.checked;
        else st.contact[k] = e.target.checked;
        drawModal();
      },
      act: { go: el => go(el.dataset.mode || 'case') },
    });
  }
  function markChecked(c, k) {
    const el = k === 'rms' ? ROOT.querySelector('[data-rmshigh]') : null;
    DM.markChecked(c, k, el ? el.value : undefined);
  }
  // In the Generate window: checks never done or done before the latest import, plus RMS gaps. Generating is still allowed.
  function genChecks(c) {
    const stale = D.staleChecks(c), rc = D.rmsSuppCheck(c);
    if (!stale.length && !rc.open.length) return '';
    return `<div class="warnbox"><b>Before sending this checklist, confirm discovery is complete.</b>
      ${stale.map(k => checkLine(c, k, true, 'mact')).join('')}
      ${rc.open.length ? `<div style="margin-top:6px"><b>RMS supplement${rc.open.length > 1 ? 's' : ''} not on the DA Portal:</b> ${rc.open.map(m => m.label).join(', ')}. Resolve on the case overview.</div>` : ''}</div>`;
  }
  function checksBox(c) {
    const stale = new Set(D.staleChecks(c));
    const rc = D.rmsSuppCheck(c);
    const gaps = rc.open.length ? `<div class="warnbox" style="margin-top:6px"><b>${rc.open.length} RMS supplement${rc.open.length > 1 ? 's' : ''} not on the DA Portal.</b> The Portal has supplements up to .${String(rc.maxSent).padStart(3, '0')}${rc.highest > rc.maxSent ? `; RMS has up to .${String(rc.highest).padStart(3, '0')}` : ''}. Send each one, or mark it if it doesn't exist.
        ${rc.open.map(m => `<div class="row" style="margin-top:4px;flex-wrap:wrap"><span class="grow">${m.n === 0 ? 'Initial report' : 'Supplement'} <b>${m.label}</b>${m.item ? ` <span class="faint">${esc(SHORT[m.item.status])}</span>` : ''}</span>
          <button class="btn sm ghost" data-act="rmsResolve" data-n="${m.n}" data-v="void">Doesn't exist / voided</button><button class="btn sm ghost" data-act="rmsResolve" data-n="${m.n}" data-v="na" title="Exists, but is not discoverable">N/A</button></div>`).join('')}</div>` : '';
    const done = rc.resolved.length ? `<div class="faint" style="font-size:12px">Marked in RMS: ${rc.resolved.map(m => `${m.label} ${m.resolved === 'void' ? 'voided' : 'N/A'} <a href="#" data-act="rmsResolve" data-n="${m.n}" data-v="">undo</a>`).join(' · ')}</div>` : '';
    return `<div class="d-sec"><h3>Discovery checks</h3>${D.CHECKS.map(([k]) => checkLine(c, k, stale.has(k), 'act')).join('')}${gaps}${bwcWarning(c)}${done}</div><div class="sep"></div>`;
  }

  function itemWarnings(c, it) {
    const w = [];
    if (it.meta.otherCase && it.meta.otherCase !== caseDigits(c)) w.push(`The file name is for case <b>${esc(it.meta.otherCase)}</b>, not ${esc(c.caseNo)}. Check it belongs to this case.`);
    if (D.otherDAOnly(it)) w.push(`Shared only with ${esc(D.daOffices(it.meta.sharedTo).join(', '))}, not the ${esc(D.HOME_DA_NAME)}. It counts as Discovered.`);
    const up = String(it.meta.lfUploaded || '');
    if (it.loc.lf && it.loc.portal && it.status === 'discovered' && /^n/i.test(up)) w.push(`On the DA Portal, but Laserfiche still says “Uploaded to DA = ${esc(up)}”. Ask Records to update Laserfiche.`);
    else if (it.loc.lf && !it.loc.portal && it.cls === 'disc' && it.status !== 'discovered') {
      const p = D.lfPortalCheck(c).suggest.get(it.id);
      w.push(`In Laserfiche${/^y/i.test(up) ? ' (marked “Uploaded to DA = Yes”)' : ''} but not on any DA Portal import: possible missing discovery. Send it, or mark it N/A if it never goes to the DA.`
        + (p ? `<div style="margin-top:6px">Maybe renamed after it was sent: on the Portal as <b>${esc(displayName(c, p))}</b>, sent ${fmt(p.dates.discovered)}.<div class="row" style="margin-top:4px"><button class="btn sm" data-act="sameFile" data-id="${it.id}" data-p="${p.id}">Same file: mark sent</button></div></div>` : ''));
    }
    return w.map(x => `<div class="warnbox">${x}</div>`).join('');
  }

  function groupPanel(c, g, list) {
    const disc = list.filter(i => i.cls === 'disc'); const d = disc.filter(i => i.status === 'discovered').length;
    const lines = [...new Set(list.map(i => i.line))];
    const cnt = {}; list.forEach(i => { cnt[i.status] = (cnt[i.status] || 0) + 1; });
    return `<aside class="card detail">
      <div class="d-h"><div class="grow"><div class="kicker">Group · ${list.length} files</div><div class="title">${esc(list[0].groupLabel || 'Group')}</div></div>
        <button class="btn ghost icon" data-act="closeSel" title="Close (Esc)">✕</button></div>
      <div class="chips">${D.STATUSES.filter(s => cnt[s]).map(s => `<span class="chip ${s === 'discovered' ? 'ok' : s === 'stored' ? 'warn' : s === 'awaiting' ? 'info' : ''}">${ICON[s]} ${cnt[s]} ${SHORT[s].toLowerCase()}</span>`).join('')}</div>
      ${lines.length === 1 && D.INT_LINES.includes(lines[0]) ? intSwitch(lines[0], 'gInt') : ''}
      <label class="f">Checklist line (moves every file in the group)<select id="g-line" data-gf="line">${lines.length > 1 ? '<option value="">(mixed)</option>' : ''}${lineOptions(lines.length === 1 ? lines[0] : '')}</select></label>
      ${alsoView(list, 'g')}
      <div class="d-sec"><h3>Set classification for all</h3><div class="seg">${CLS.map(([v, l]) => `<button class="${list.every(i => i.cls === v) ? 'on' : ''}" data-act="gCls" data-v="${v}">${l}</button>`).join('')}</div></div>
      <div class="d-sec"><h3>Set status for all</h3><div class="row">${D.STATUSES.map(s => `<button class="btn sm" data-act="gStatus" data-v="${s}"><span class="st st-${s}">${ICON[s]}</span> ${SHORT[s]}</button>`).join('')}</div></div>
      <div class="d-sec"><h3>Files</h3><div class="members">${list.slice().sort(statusSort).map(i => itemRow(c, i)).join('')}</div></div>
      <div class="row"><span class="faint" style="font-size:12px">${d} of ${disc.length} discoverable files discovered</span><span class="grow"></span><button class="btn sm" data-act="ungroup">Ungroup</button></div>
    </aside>`;
  }

  function linePanel(c, L) {
    const r = D.computeLine(c, L.id);
    const ov = c.lineOverrides[L.id];
    let opts = [], cur = ov && ov.value != null ? String(ov.value) : 'auto';
    if (L.type === 'check') opts = [['auto', `Auto (${r.auto ? '☒' : '☐'})`], ['true', '☒ Checked'], ['false', '☐ Unchecked']];
    else if (L.type === 'dd') opts = [['auto', `Auto (${r.auto || 'blank'})`], ...D.DD_VALUES.map(v => [v, v === 'Other (specify below)' ? 'Other' : v]), ['', 'Blank']];
    let explain = '';
    if (D.isFormLine(L)) {
      explain = r.via ? `Included in the <b>${esc(LINES[r.via].label)}</b> → <b>☒ checked</b>.${r.out ? ` ${r.out} separate item${r.out > 1 ? 's' : ''} on this line still outstanding.` : ''}`
        : r.disc === 0 ? 'No discoverable items on this line yet, ' + (L.type === 'check' ? 'so it will be left unchecked.' : c.genPrefs.blankNA ? 'so it will print as <b>N/A</b>. If you are waiting on something, choose <b>Requested</b> or add the item.' : 'so it will be left at "Choose an item."')
        : `${r.done} of ${r.disc} discoverable item${r.disc > 1 ? 's' : ''} discovered → <b>${L.type === 'check' ? (r.auto ? '☒ checked' : '☐ unchecked') : r.auto}</b>.`;
      if (r.kids) explain += ` Includes ${r.kids} item${r.kids > 1 ? 's' : ''} from ${(D.CHILDREN[L.id] || []).filter(k => c.items.some(i => i.line === k)).map(k => LINES[k].label).join(', ')}.`;
      if (r.shared) explain += ` Includes ${r.shared} combined 911/radio file${r.shared > 1 ? 's' : ''} from the 911 call line.`;
      const bwcN = D.INT_LINES.includes(L.id) ? r.items.filter(D.onBwc).length : 0;
      if (bwcN) explain += ` <b>${bwcN} recorded on BWC.</b>`;
      const alsoN = r.items.filter(i => i.line !== L.id).length;
      if (alsoN) explain += ` Includes ${alsoN} file${alsoN > 1 ? 's' : ''} filed on another line that also count${alsoN > 1 ? '' : 's'} here.`;
      const wpN = r.items.filter(i => i.cls !== 'disc').length;
      if (wpN) explain += ` ${wpN} N/A item${wpN > 1 ? 's are' : ' is'} ignored.`;
      if (r.manual) explain += ' <b>Overridden manually.</b>';
    } else if (L.into) {
      explain = `Not a separate line on the DA form. Items here count toward <b>${esc(LINES[L.into].label)}</b> when the checklist is filled in.`;
    }
    const formsTxt = L.into ? `Counts as “${LINES[L.into].formLabel}” on the DA form`
      : !D.isFormLine(L) ? (L.type === 'track' ? 'The DA form has no line for this. Outstanding items are listed in the DA notes.' : 'Tracking only — not on the DA checklist')
        : (L.formLabel !== L.label ? `On the form as “${L.formLabel}” · ` : '') + (L.forms === 'IF' ? 'Intake & FCU checklists' : L.forms === 'I' ? 'Intake checklist only' : 'FCU checklist only');
    return `<aside class="card detail">
      <div class="d-h"><div class="grow"><div class="kicker">${esc(L.sectionTitle)}</div><div class="title">${esc(L.label)}</div><div class="faint" style="font-size:12px">${formsTxt}</div></div>
        <button class="btn ghost icon" data-act="closeSel" title="Close (Esc)">✕</button></div>
      ${explain && !D.isFormLine(L) ? `<div class="explain">${explain}</div>` : ''}
      ${D.isFormLine(L) ? `<div class="explain">${explain}</div>
        <div class="d-sec"><h3>Checklist value</h3><div class="seg" style="flex-wrap:wrap">${opts.map(([v, l]) => `<button class="${cur === v ? 'on' : ''}" data-act="setOv" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div>
        ${r.value === 'Other (specify below)' ? `<label class="f">Explanation (printed in the DA notes)<input type="text" id="d-other" data-lf="other" value="${esc(r.other)}"></label>` : ''}</div>` : ''}
      <div class="d-sec"><h3>Add to this line</h3><div class="add-inline"><input type="text" id="d-quick" placeholder="Item name, then Enter"><button class="btn sm" data-act="quickAdd">Add</button><button class="btn sm ghost" data-act="addItem" data-line="${L.id}">More…</button></div></div>
      ${r.total ? `<div class="d-sec"><h3>Items (${r.total})</h3><div class="members">${r.items.slice().sort(statusSort).slice(0, 400).map(i => itemRow(c, i, false, '', L.id)).join('')}</div></div>` : ''}
    </aside>`;
  }

  function summaryPanel(c) {
    const disc = c.items.filter(i => i.cls === 'disc');
    const need = disc.filter(i => i.status !== 'discovered');
    const seen = new Set(); const rows = [];
    need.sort(statusSort).forEach(i => {
      if (i.group) { if (seen.has(i.group)) return; seen.add(i.group); const g = need.filter(x => x.group === i.group); if (g.length > 1) { rows.push(`<div class="it" data-act="selGroup" data-g="${esc(i.group)}"><span class="st st-${i.status}">${ICON[i.status]}</span><span class="nm"><b>${esc(i.groupLabel)}</b> <span class="faint">(${g.length})</span></span><span></span><span class="dt">${SHORT[i.status]}</span></div>`); return; } }
      rows.push(`<div class="it" data-act="selItem" data-id="${i.id}"><span class="st st-${i.status}">${ICON[i.status]}</span><span class="nm">${esc(displayName(c, i))}</span><span class="locs">${locChips(i)}</span><span class="dt">${SHORT[i.status]}</span></div>`);
    });
    return `<aside class="card detail">
      <div class="d-h"><div class="grow"><div class="kicker">Case overview</div><div class="title">Where things are</div></div></div>
      ${filingBox(c)}
      ${checksBox(c)}
      ${lfPortalBox(c, D.lfPortalCheck(c), false)}
      ${(() => { const n = c.items.filter(D.otherDAOnly).length; return n ? `<div class="explain">${n} Evidence.com item${n > 1 ? 's were' : ' was'} shared only with another DA's office, not the ${esc(D.HOME_DA_NAME)}. ${n > 1 ? 'They count' : 'It counts'} as Discovered.</div>` : ''; })()}
      ${needsCatView(c)}
      <div class="members">${bucketsInOrder().map(([id, title]) => {
        const list = c.items.filter(i => bucketOf(i) === id); if (!list.length) return '';
        const o = list.filter(i => i.cls === 'disc' && i.status !== 'discovered').length;
        return `<div class="it" data-act="showBucket" data-id="${id}" title="Show ${esc(title)}"><span class="st ${o ? 'st-stored' : 'st-discovered'}">${o ? ICON.stored : ICON.discovered}</span>
          <span class="nm">${esc(title)}</span><span class="locs"></span><span class="dt">${list.length}${o ? ` · <b style="color:var(--warn)">${o} pending</b>` : ''}</span></div>`;
      }).join('')}</div>
      <div class="sep"></div>
      <div class="d-sec"><h3>Needs attention (${need.length})</h3>
        ${rows.length ? `<div class="members">${rows.slice(0, 200).join('')}</div>` : '<div class="okbox">Everything discoverable has been discovered.</div>'}</div>
      <div class="sep"></div>
      <div class="d-sec"><h3>Tips</h3><div class="faint" style="font-size:12.5px;display:flex;flex-direction:column;gap:5px">
        <div>Drag the Prosecution Report PDF, Evidence.com / Laserfiche CSVs, the Portal confirmation PDF, or a Qtel PE List PDF anywhere on this page to import.</div>
        <div>Click a checklist line to override its value (e.g. <b>N/A</b>) or add items to it.</div>
        <div><span class="kbd">N</span> add item · <span class="kbd">I</span> import · <span class="kbd">/</span> search · <span class="kbd">Esc</span> close</div>
        <div><span class="st st-todo">○</span> To Do · <span class="st st-awaiting">◔</span> Awaiting · <span class="st st-stored">◑</span> Stored · <span class="st st-discovered">●</span> Discovered</div>
      </div></div>
    </aside>`;
  }

  // ------------------------------------------------------------------ officers & history tabs
  function officersView(c) {
    const offs = D.officerStatus(c).sort((a, b) => (a.expected && !a.sent ? 0 : 1) - (b.expected && !b.sent ? 0 : 1) || a.last.localeCompare(b.last));
    const exp = offs.filter(o => o.expected), sent = exp.filter(o => o.sent).length;
    const tri = (o, f, auto) => `<select id="o-${f}-${o.id}" data-of="${f}" data-id="${o.id}">
      <option value="" ${o[f] == null ? 'selected' : ''}>Auto (${auto ? 'Yes' : 'No'})</option><option value="yes" ${o[f] === true ? 'selected' : ''}>Yes</option><option value="no" ${o[f] === false ? 'selected' : ''}>No</option></select>`;
    const rows = offs.map(o => `<tr>
      <td><div class="row" style="flex-wrap:nowrap"><input type="text" id="o-last-${o.id}" data-of="last" data-id="${o.id}" value="${esc(o.last)}" style="width:120px" placeholder="Last"><input type="text" id="o-first-${o.id}" data-of="first" data-id="${o.id}" value="${esc(o.first)}" style="width:100px" placeholder="First"></div></td>
      <td><input type="text" id="o-badge-${o.id}" data-of="badge" data-id="${o.id}" value="${esc(o.badge || '')}" style="width:80px"></td>
      <td><input type="text" id="o-emp-${o.id}" data-of="employeeId" data-id="${o.id}" value="${esc(o.employeeId || '')}" style="width:80px"></td>
      <td><select id="o-asg-${o.id}" data-of="assignment" data-id="${o.id}">${(ASSIGN.includes(o.assignment) ? ASSIGN : ASSIGN.concat([o.assignment])).map(a => `<option ${a === o.assignment ? 'selected' : ''} value="${esc(a)}">${esc(a || '—')}</option>`).join('')}</select></td>
      <td style="text-align:center"><input type="checkbox" data-of="expected" data-id="${o.id}" ${o.expected ? 'checked' : ''}></td>
      <td>${tri(o, 'doneManual', o.autoDone)}</td>
      <td>${tri(o, 'sentManual', o.autoSent)}</td>
      <td style="text-align:center"><input type="checkbox" data-of="inWitness" data-id="${o.id}" ${o.inWitness ? 'checked' : ''}></td>
      <td>${o.expected ? (o.sent ? '<span class="yes">● Sent</span>' : o.done ? '<span class="no">◑ Not sent</span>' : `<span class="no">○ Missing${o.bwcNoReport ? ` · ⚠ ${o.bwc.length} BWC` : ''}</span>`) : '<span class="faint">n/a</span>'}
        ${o.reports.map(r => `<span class="chip" data-act="goItem" data-id="${r.id}" style="cursor:pointer;margin-left:4px" title="${esc(r.name)}">${esc(r.meta && r.meta.portalFile ? (r.name.split('–')[0].trim()) : 'Report')}</span>`).join('')}</td>
      <td><button class="btn ghost sm" data-act="delOfficer" data-id="${o.id}" title="Remove">✕</button></td></tr>`).join('');
    return `${bwcWarning(c)}<div class="card" style="padding:12px 14px;margin-bottom:12px" ><div class="row"><div class="grow">
        <b>${sent} of ${exp.length}</b> expected officer reports sent to the DA.
        <span class="faint">Officers are added automatically from Evidence.com uploads and RMS supplements on the Portal confirmation. Uncheck “Report expected” for anyone who doesn't owe a report (e.g. dispatch or records).</span></div></div></div>
      <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Officer</th><th>Badge</th><th>Employee ID</th><th>Assignment</th><th>Report expected</th><th>Report written</th><th>Sent to DA</th><th>In witness list</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="10" class="faint" style="padding:16px">No officers yet — import an Evidence.com export or Portal confirmation, or add one below.</td></tr>'}
      <tr><td><div class="row" style="flex-wrap:nowrap"><input type="text" id="o-new-last" placeholder="Last name" style="width:120px"><input type="text" id="o-new-first" placeholder="First" style="width:100px"></div></td>
        <td><input type="text" id="o-new-badge" placeholder="Badge" style="width:80px"></td>
        <td><input type="text" id="o-new-emp" placeholder="Employee ID" style="width:80px"></td>
        <td><select id="o-new-asg">${ASSIGN.map(a => `<option value="${esc(a)}">${esc(a || '—')}</option>`).join('')}</select></td>
        <td colspan="6"><button class="btn sm" data-act="addOfficer">+ Add officer</button></td></tr></tbody></table></div>`;
  }

  function historyView(c) {
    const ev = c.imports.slice().reverse();
    const vl = (c.viperLog || []).slice().reverse(), nDecl = Object.keys(c.viperDeclined || {}).length;
    const vcard = vl.length || nDecl || (S.vdiff && S.vdiff.pending) ? `<div class="card vhist"><div class="row"><b class="grow">VIPER case data</b>
        ${nDecl ? `<span class="faint">${nDecl} declined</span><button class="btn sm ghost" data-act="viperUndecline" title="Offer the declined records again in the next review">Offer declined again</button>` : ''}
        <button class="btn sm" data-act="viperReview">Review now</button></div>
        ${vl.length ? `<table class="tbl"><tbody>${vl.slice(0, 10).map(x => `<tr><td>${new Date(x.date).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td><td>${x.added || 0} added · ${(x.updated || 0) + (x.linked || 0)} updated${x.officers ? ` · ${x.officers} officer${x.officers > 1 ? 's' : ''}` : ''}${x.declined ? ` · ${x.declined} declined` : ''}</td></tr>`).join('')}</tbody></table>` : ''}</div>` : '';
    return `${vcard}<div class="card tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>File</th><th>Result</th></tr></thead><tbody>
      ${ev.length ? ev.map(e => `<tr><td>${new Date(e.date).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</td><td>${esc(e.label)}</td><td class="faint">${srcLinks(e) || esc(e.file || '')}${!D.NOT_IMPORTS.includes(e.type) && !(e.files || []).length ? ` <button class="btn ghost sm" data-act="attach" data-id="${e.id}" title="Keep a copy of the original file as proof">Attach file…</button>` : ''}</td>
        <td>${D.NOT_IMPORTS.includes(e.type) ? esc(e.result || '') : `${e.added || 0} added · ${e.updated || 0} updated <span class="faint">(${e.records || 0} rows)</span>`}</td></tr>`).join('')
        : '<tr><td colspan="4" class="faint" style="padding:16px">No imports or generated checklists yet.</td></tr>'}
    </tbody></table></div>`;
  }

  // ------------------------------------------------------------------ retained source files (proof of discovery)
  // The exact bytes imported are kept in the case folder: cases/<case#>/Discovery Imports/ (written by the main process).
  const Sources = {
    sha: sha256Hex,
    async keep(c, f) {
      const buf = await f.arrayBuffer();
      const sha = await this.sha(buf);
      const dup = DM.sourceBySha(c, sha); if (dup) return Object.assign({}, dup);
      const rec = DM.sourceRecord({ name: f.name, size: buf.byteLength, sha, modified: f.lastModified ? new Date(f.lastModified).toISOString() : '' });
      try {
        const r = await callApi({ op: 'saveSource', caseNumber: CTX.caseNumber, rec: { id: rec.id, name: rec.name, saved: rec.saved, sha }, dataBase64: toB64(buf) });
        if (r.sha && r.sha !== sha) throw new Error('the saved copy does not match the file');
        rec.path = r.path; rec.fileName = r.fileName;
      } catch (e) { throw new Error(`could not save a copy of ${f.name} (${e.message || e})`); }
      return rec;
    },
    async read(rec) {
      if (!rec.path) throw new Error('no copy of this file was kept. Attach the original again on the History tab');
      const r = await callApi({ op: 'readSource', caseNumber: CTX.caseNumber, fileName: rec.path[1], sha: rec.sha || '' });
      return fromB64(r.dataBase64);
    },
  };
  const findSource = id => DM.findSource(S.cur, id);
  async function openSource(id, save) {
    const rec = findSource(id); if (!rec) return;
    if (!rec.path) { toast(`${rec.name}: no copy of this file was kept. Attach the original again on the History tab.`, true); return; }
    try {
      const r = await callApi({ op: 'openSource', caseNumber: CTX.caseNumber, fileName: rec.path[1], sha: rec.sha || '', name: rec.name, action: save ? 'saveAs' : 'open' });
      if (r.canceled) return;
      if (save) toast('Copy saved');
    } catch (e) { toast(`${rec.name}: ${e.message || e}`, true); }
  }
  const srcLinks = e => (e.files || []).map(x => `<div><a href="#" data-act="srcOpen" data-id="${x.id}" title="Open the kept copy · SHA-256 ${esc(x.sha || 'not available')}">${esc(x.name)}</a> <button class="btn ghost sm" data-act="srcSave" data-id="${x.id}" title="Save a copy">Save to…</button>${x.path ? '' : '<span class="faint"> not kept</span>'}${x.attached ? `<span class="faint"> attached ${fmt(x.attached)}</span>` : ''}</div>`).join('');
  const entryOf = (c, id) => c.imports.find(e => e.id === id);
  const addProof = (it, entry, rec) => DM.addProof(it, entry, rec);
  function proofView(c, it) {
    const rows = (it.proof || []).map(p => ({ p, e: entryOf(c, p.imp) })).filter(x => x.e);
    const when = x => {
      const seen = new Date(x.e.date).toLocaleDateString();
      return x.e.type === 'portal' ? (x.p.date ? `Sent to DA ${fmt(x.p.date)}` : `Listed as sent, imported ${seen}`)
        : x.e.type === 'ecom' ? (x.p.date ? `Shared ${fmt(x.p.date)}` : `Listed as shared, imported ${seen}`)
          : `Listed as uploaded, imported ${seen}`;
    };
    if (!rows.length) return it.status === 'discovered' ? '<div class="d-sec"><h3>Proof of discovery</h3><div class="faint" style="font-size:12px">No source file kept for this item yet. Re-import the file, or attach the original on the History tab.</div></div>' : '';
    return `<div class="d-sec"><h3>Proof of discovery</h3>${rows.map(x => `<div style="font-size:12.5px"><b>${when(x)}</b> <span class="faint">${esc(x.e.label)}</span>${srcLinks(x.e) || '<div class="faint">Source file not kept. Attach it on the History tab.</div>'}</div>`).join('')}</div>`;
  }
  function attachSource(id) {
    const c = S.cur, entry = entryOf(c, id); if (!entry) return;
    const inp = document.createElement('input'); inp.type = 'file';
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      try {
        const p = await parseFile(f);
        if (p.type !== entry.type) throw new Error(`that is not a ${entry.label} file`);
        if (otherCaseNo(c, p.caseNo)) throw new Error(`that file is for case ${p.caseNo}`);
        if ((f.name !== entry.file || p.records.length !== entry.records) && !(await ask(`The original import was “${esc(entry.file)}” (${entry.records} rows). This is “${esc(f.name)}” (${p.records.length} rows). Attach it anyway?`, { okText: 'Attach' }))) return;
        const rec = await Sources.keep(c, f); rec.attached = today();
        entry.files = (entry.files || []).concat(rec);
        const d = D.diffImport(c, p); d.matched.forEach(m => addProof(m.item, entry, m.rec));
        saveCase(c); toast('Source file attached');
      } catch (e) { toast('Could not attach: ' + (e.message || e), true); }
    };
    inp.click();
  }
  function saveCase(c) { if (S.cur === c) touch(); else Store.save(c).catch(e => toast('Could not save: ' + (e.message || e), true)); }
  // Confirmations use the case page's dialog (message is HTML: callers escape).
  async function ask(html, opts) {
    if (CTX && typeof CTX.confirm === 'function') { try { return !!(await CTX.confirm(html, opts || {})); } catch (e) { return false; } }
    return false;
  }

  // ------------------------------------------------------------------ category prompts + BWC / report check
  function catChoices(chk, attrs) {
    return `<select ${attrs}><option value="">Choose a category…</option>${chk.options.length ? `<optgroup label="Suggested">${chk.options.map(l => `<option value="${l}">${esc(LINES[l].label)}</option>`).join('')}</optgroup>` : ''}${lineOptions('')}</select>`;
  }
  function setItemLine(c, it, line) {
    const from = it.line; it.line = line; it.locked.line = true; it.catOk = true;
    if (from !== line) { hist(it, `Moved: ${LINES[from] ? LINES[from].label : from} → ${LINES[line].label}`); if (it.group && !D.INT_LINES.includes(line)) it.group = null; }
    else hist(it, `Category confirmed: ${LINES[line].label}`);
    S.open[line] = true;
  }
  function catPrompt(c, it) {
    const chk = D.itemCheck(c, it); if (!chk) return '';
    return `<div class="warnbox"><b>Check the category.</b> ${esc(chk.why)}<div class="row" style="margin-top:6px;flex-wrap:wrap">${chk.options.slice(0, 4).map(l => `<button class="btn sm" data-act="catSet" data-id="${it.id}" data-l="${l}">${l === it.line ? 'Keep ' : ''}${esc(LINES[l].label)}</button>`).join('')}${chk.options.includes(it.line) ? '' : `<button class="btn sm ghost" data-act="catSet" data-id="${it.id}" data-l="${it.line}">Keep ${esc(LINES[it.line].label)}</button>`}</div></div>`;
  }
  const intSwitch = (line, act) => `<div class="d-sec"><h3>Interview of</h3><div class="seg" style="flex-wrap:wrap">${[['victim_int', 'Victim'], ['witness_int', 'Witness'], ['def_int', 'Suspect / defendant'], ['codef_int', 'Co-defendant'], ['forensic_int', 'Forensic']].map(([v, l]) => `<button class="${line === v ? 'on' : ''}" data-act="${act}" data-v="${v}">${l}</button>`).join('')}</div></div>`;
  // "Also counts as": one recording on both the body camera line and interview line(s)
  function alsoView(list, pre) {
    if (!list.every(i => D.DUAL_LINES.includes(i.line))) return '';
    const filed = [...new Set(list.map(i => i.line))];
    const opts = D.DUAL_LINES.filter(l => !(filed.length === 1 && filed[0] === l));
    const hint = list.length > 1 ? `Applies to all ${list.length} files in the group. For one video, open that file instead.` : 'Same file, same status, counted on each line checked.';
    return `<div class="d-sec"><h3>Also counts as</h3><div class="locgrid">${opts.map(l => { const n = list.filter(i => D.onLine(i, l)).length;
      return `<label class="chk"><input type="checkbox" id="${pre}-also-${l}" data-also="${l}" ${n === list.length ? 'checked' : ''}> ${esc(l === 'bwc' ? 'Body worn camera' : D.shortLine(l))}${n && n < list.length ? ` <span class="faint">(${n} of ${list.length})</span>` : ''}</label>`; }).join('')}</div><div class="faint" style="font-size:12px">${hint}</div></div>`;
  }
  function setAlso(list, line, on) {
    let skipped = 0;
    list.forEach(i => {
      if (!D.DUAL_LINES.includes(i.line)) return;
      if (i.line === line) { if (!on) skipped++; return; } // it's filed there; unchecking can't remove it
      if (D.onLine(i, line) === on) return;
      i.also = (i.also || []).filter(l => l !== line).concat(on ? [line] : []);
      hist(i, `${on ? 'Also counts as' : 'No longer counts as'} ${LINES[line].label}`);
    });
    if (on) S.open[line] = true;
    if (skipped) toast(`${skipped} file${skipped > 1 ? 's are' : ' is'} filed on that line and stayed there`);
  }
  // Every officer with body cam on this case should have a supplement. One with BWC and none on the Portal points to a
  // supp still in RMS (RMS reports never pass through Laserfiche) or one never written.
  function bwcWarning(c) {
    const all = D.officerStatus(c), miss = all.filter(o => o.bwcNoReport);
    const cd = caseDigits(c);
    const noOwner = c.items.filter(i => i.source === 'ecom' && i.cls === 'disc' && D.onBwc(i) && !i.officer && (!i.meta.ecomCase || D.digits(i.meta.ecomCase) === cd));
    if (!miss.length && !noOwner.length) return '';
    // a near-miss spelling of the same officer (same first initial), not a different person who shares a last name
    const ini = o => String(o.first || '').trim().charAt(0).toLowerCase();
    const near = o => all.find(x => x.id !== o.id && x.done && D.editDist(x.last.toLowerCase(), o.last.toLowerCase()) <= 1 && (!ini(x) || !ini(o) || ini(x) === ini(o)));
    return `<div class="warnbox">${miss.length ? `<b>Body cam but no supplement on the DA Portal: possible missing supplement (${miss.length} officer${miss.length > 1 ? 's' : ''}).</b> Check RMS for each one's supplement and send it.
      ${miss.map(o => { const n = near(o); return `<div>${esc(officerName(o))} <span class="faint">${o.bwc.length} BWC video${o.bwc.length > 1 ? 's' : ''} on this case${n ? `. A report is listed under ${esc(officerName(n))}; same person?` : ''}</span></div>`; }).join('')}
      <div class="faint" style="font-size:12px">Only body cam tagged with this case # counts. If no report is owed, uncheck “Report expected” on the Officers tab.</div>` : ''}
      ${noOwner.length ? `<div${miss.length ? ' style="margin-top:6px"' : ''}><b>${noOwner.length} BWC video${noOwner.length > 1 ? 's have' : ' has'} no owner in Evidence.com</b>, so ${noOwner.length > 1 ? 'they' : 'it'} can't be matched to a supplement. Check who recorded ${noOwner.length > 1 ? 'them' : 'it'}.</div>` : ''}</div>`;
  }
  function needsCatView(c) {
    const list = c.items.filter(i => D.itemCheck(c, i)); if (!list.length) return '';
    return `<div class="d-sec"><h3>Check category (${list.length})</h3><div class="members">${list.slice(0, 100).map(i => `<div class="it" data-act="goItem" data-id="${i.id}"><span class="st st-awaiting">?</span><span class="nm">${esc(displayName(c, i))}</span><span class="locs"></span><span class="dt">${esc(LINES[i.line].label.replace(/\s*\(.*$/, ''))}</span></div>`).join('')}</div></div><div class="sep"></div>`;
  }

  // ------------------------------------------------------------------ Evidence.com: everything vs. share list
  function shareTip(p) {
    const how = 'In Evidence.com, make the <b>Shared To</b> column visible in the search results, then export again.';
    if (p.hasTo === false && p.records.some(r => r.shareUnknown)) return `<div class="warnbox"><b>This export has no Shared To column, so it can't show what was shared with the DA.</b> New items come in as Stored, and items already Discovered are left alone. ${how}</div>`;
    const shared = p.records.filter(r => r.status === 'discovered'), dated = shared.filter(r => r.date).length;
    if (!shared.length || dated === shared.length) return '';
    return p.hasOn ? `<div class="explain">${shared.length - dated} shared item${shared.length - dated > 1 ? 's have' : ' has'} no single readable Shared On date. If newly discovered, they are dated today.</div>`
      : `<div class="explain">Evidence.com doesn't include Shared On in its exports. Newly discovered items are dated today, and this file proves only that they were shared as of the export.</div>`;
  }
  function compareModal() {
    const c = S.cur, st = { all: null, share: null, rep: null, err: '', daOk: false };
    async function run() {
      st.rep = null; st.err = ''; st.daOk = false;
      try {
        if (st.all) {
          const rd = async f => D.decodeBytes(new Uint8Array(await f.arrayBuffer()));
          st.rep = D.compareEcom(await rd(st.all), st.share ? await rd(st.share) : null, { defendants: c.defendants, victims: c.victims });
          if (st.rep.parsed.caseNo && D.digits(st.rep.parsed.caseNo) !== caseDigits(c)) throw new Error(`the full list is for case ${st.rep.parsed.caseNo}, not ${c.caseNo}`);
        }
      } catch (e) { st.rep = null; st.err = e.message || String(e); }
      if (M === def) drawModal();
    }
    const pick = k => { const i = document.createElement('input'); i.type = 'file'; i.accept = '.csv,.txt,.tsv'; i.onchange = () => { if (i.files[0]) { st[k] = i.files[0]; run(); } }; i.click(); };
    const list = (title, names, cls) => names.length ? `<div class="${cls}"><b>${names.length} ${title}</b><div style="max-height:180px;overflow:auto;font-size:12.5px">${names.slice(0, 500).map(n => `<div>${esc(n)}</div>`).join('')}</div></div>` : '';
    const nm = r => `${r.name}${r.officer ? ' · ' + officerName(r.officer) : ''}${r.meta.recorded && r.meta.recorded !== '-' ? ' · ' + r.meta.recorded : ''}`;
    const def = {
      title: 'Compare Evidence.com with the share list', wide: true,
      body: () => {
        const r = st.rep;
        return `<div class="faint">Choose the CSV of everything in Evidence.com for this case, then the CSV of what was shared with the DA. Without a share list, the “Shared To” column in the full export is used.</div>
          <div class="row"><button class="btn" data-mact="pickAll">1. All evidence CSV…</button><span class="grow">${st.all ? esc(st.all.name) : '<span class="faint">not chosen</span>'}</span></div>
          <div class="row"><button class="btn" data-mact="pickShare">2. Share list CSV…</button><span class="grow">${st.share ? esc(st.share.name) : '<span class="faint">optional</span>'}</span>${st.share ? '<button class="btn sm ghost" data-mact="noShare">Remove</button>' : ''}</div>
          ${st.err ? `<div class="warnbox">Couldn't compare: ${esc(st.err)}</div>` : ''}
          ${r && r.unknown ? shareTip(r.parsed) : r ? `${shareTip(r.parsed)}<div class="chips"><span class="chip">${r.total} in Evidence.com</span><span class="chip ok">${r.shared.length} shared</span><span class="chip ${r.notShared.length ? 'warn' : ''}">${r.notShared.length} not shared</span></div>
            ${r.notShared.length ? list('in Evidence.com but not shared', r.notShared.map(nm), 'warnbox') : '<div class="okbox">Everything in the full list is shared. If that search was filtered to shared evidence, unshared files would not appear here.</div>'}
            ${list('not on the share list, although the full export says shared to the DA', r.disagree.map(nm), 'warnbox')}
            ${list('on the share list but not in the full list', r.onlyInShare, 'warnbox')}
            ${list('on the share list only by a title that several files use, so they could not be matched', r.ambiguous, 'warnbox')}
            ${list('shared with someone other than the DA (not counted)', r.otherRecipient, 'explain')}
            ${r.otherCase ? `<div class="explain">${r.otherCase} share list rows are for another case and were skipped.</div>` : ''}
            ${st.share && r.noRecipient ? `<label class="chk"><input type="checkbox" data-daok="1" ${st.daOk ? 'checked' : ''}> This share list doesn't name the recipient. I confirm it is the list shared with the DA.</label>` : ''}` : ''}`;
      },
      foot: () => `${st.rep && st.rep.notShared.length ? '<button class="btn" data-mact="csv">Save not-shared list (.csv)</button>' : ''}<span class="grow"></span><button class="btn" data-mact="close">Close</button><button class="btn primary" data-mact="go" ${st.rep && !st.rep.unknown && (!st.share || !st.rep.noRecipient || st.daOk) ? '' : 'disabled'}>Update this case…</button>`,
      onChange: e => { if (e.target.dataset.daok) { st.daOk = e.target.checked; drawModal(); } },
      act: {
        pickAll: () => pick('all'), pickShare: () => pick('share'), noShare: () => { st.share = null; run(); },
        csv: () => {
          const q = v => { v = String(v == null ? '' : v); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
          const rows = [['Evidence ID', 'Title', 'Owner', 'Recorded', 'File type']].concat(st.rep.notShared.map(r => [r.key.slice(5), r.name, officerName(r.officer), r.meta.recorded, r.meta.fileType]));
          download(new Blob(['﻿' + rows.map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' }), `${safeName(c.caseNo)} not shared.csv`);
        },
        go: () => {
          const p = st.rep.parsed; p.fileName = st.all.name + (st.share ? ' + ' + st.share.name : '');
          p.srcFiles = st.share ? [st.all, st.share] : [st.all];
          if (st.share) p.label = 'Evidence.com vs. share list';
          importReview([p]);
        },
      },
    };
    openModal(def);
  }

  // ------------------------------------------------------------------ modal framework
  let M = null;
  function openModal(def) { M = def; drawModal(); if (def.onMount) setTimeout(def.onMount, 0); }
  function drawModal() {
    const root = $('#modal-root');
    if (!M) { root.innerHTML = ''; return; }
    const f = captureFocus(root);
    const lst = root.querySelector('.imp-scroll'); const sc = lst ? lst.scrollTop : 0;
    root.innerHTML = `<div class="mbg"><div class="modal ${M.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(M.title)}">
      <div class="m-h"><h2>${esc(M.title)}</h2><button class="btn ghost icon" data-mact="close" aria-label="Close">✕</button></div>
      <div class="m-b imp-scroll">${M.body()}</div><div class="m-f">${M.foot()}</div></div></div>`;
    restoreFocus(f);
    const l2 = root.querySelector('.imp-scroll'); if (l2) l2.scrollTop = sc;
  }
  function closeModal() { M = null; drawModal(); }
  function bindModalRoot() {
    $('#modal-root').addEventListener('click', e => {
      const el = e.target.closest('[data-mact]'); if (!el || !M) return;
      const a = el.dataset.mact;
      if (a === 'close') { closeModal(); return; }
      if (M.act && M.act[a]) M.act[a](el, e);
    });
    $('#modal-root').addEventListener('input', e => { if (M && M.onInput) M.onInput(e); });
    $('#modal-root').addEventListener('change', e => { if (M && M.onChange) M.onChange(e); });
  }
  const safeName = s => DM.safeName(s);

  // ------------------------------------------------------------------ add item modal
  function addItemModal(lineId) {
    const st = { mode: 'single', name: '', line: lineId || 'unsorted', lineTouched: !!lineId, cls: 'disc', status: 'todo', loc: {}, officer: '', notes: '', bulk: '', bulkRows: [], added: 0 };
    const c = S.cur;
    openModal({
      title: 'Add items',
      wide: st.mode === 'bulk',
      body: () => `<div class="seg"><button class="${st.mode === 'single' ? 'on' : ''}" data-mact="mode" data-v="single">One item</button><button class="${st.mode === 'bulk' ? 'on' : ''}" data-mact="mode" data-v="bulk">Paste a list</button></div>
        ${st.mode === 'single' ? `<div class="fgrid">
          <label class="f full">Name<input type="text" id="a-name" list="a-sugg" value="${esc(st.name)}" placeholder="e.g. Scene photos, GPS warrant, Jail calls" autocomplete="off"></label>
          <datalist id="a-sugg">${SUGGEST.map(s => `<option value="${esc(s)}">`).join('')}</datalist>
          <label class="f">Checklist line <span class="faint">${st.lineTouched ? '' : '— suggested from the name'}</span><select id="a-line">${lineOptions(st.line)}</select></label>
          <label class="f">Status<select id="a-status">${D.STATUSES.map(s => `<option value="${s}" ${st.status === s ? 'selected' : ''}>${D.STATUS_LABEL[s]}</option>`).join('')}</select></label>
          <div class="f full"><span>Classification</span><div class="seg">${CLS.map(([v, l]) => `<button class="${st.cls === v ? 'on' : ''}" data-mact="cls" data-v="${v}">${l}</button>`).join('')}</div></div>
          <div class="f full"><span>Where it lives</span><div class="row">${LOCS.map(([k, , l]) => `<label class="chk"><input type="checkbox" id="a-loc-${k}" data-loc="${k}" ${st.loc[k] ? 'checked' : ''}> ${l}</label>`).join('')}</div></div>
          <label class="f">Officer / owner<select id="a-off">${officerOptions(c, st.officer)}</select></label>
          <label class="f">Notes<input type="text" id="a-notes" value="${esc(st.notes)}"></label></div>
          ${st.added ? `<div class="okbox">${st.added} item${st.added > 1 ? 's' : ''} added. Keep going, or close when done.</div>` : ''}`
        : `<label class="f">One item per line<textarea id="a-bulk" rows="7" placeholder="Rogers supp&#10;Neighbor canvass photos&#10;GPS warrant&#10;Sheryl CDR return">${esc(st.bulk)}</textarea></label>
          <div class="row"><label class="f">Status for all<select id="a-bstatus">${D.STATUSES.map(s => `<option value="${s}" ${st.status === s ? 'selected' : ''}>${D.STATUS_LABEL[s]}</option>`).join('')}</select></label></div>
          ${st.bulkRows.length ? `<div class="imp-list">${st.bulkRows.map((r, i) => `<div class="imp-row" style="grid-template-columns:minmax(0,1fr) 280px"><span class="nm">${esc(r.name)}</span><select data-bi="${i}">${lineOptions(r.line)}</select></div>`).join('')}</div>` : ''}`}`,
      foot: () => st.mode === 'single'
        ? `<span class="faint grow">Enter adds and keeps this open</span><button class="btn" data-mact="close">Close</button><button class="btn" data-mact="addClose">Add & close</button><button class="btn primary" data-mact="add">Add</button>`
        : `<span class="grow"></span><button class="btn" data-mact="close">Cancel</button><button class="btn primary" data-mact="addBulk" ${st.bulkRows.length ? '' : 'disabled'}>Add ${st.bulkRows.length || ''} items</button>`,
      onMount: () => { const n = $('#a-name') || $('#a-bulk'); if (n) n.focus(); },
      onInput: e => {
        const t = e.target;
        if (t.id === 'a-name') {
          st.name = t.value;
          if (!st.lineTouched) {
            const g = D.categorize(t.value); st.line = g; const sel = $('#a-line'); if (sel) sel.value = g;
          }
        } else if (t.id === 'a-notes') st.notes = t.value;
        else if (t.id === 'a-bulk') {
          st.bulk = t.value;
          st.bulkRows = t.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(n => ({ name: n, line: D.categorize(n) }));
          clearTimeout(st.tm); st.tm = setTimeout(drawModal, 250);
        }
      },
      onChange: e => {
        const t = e.target;
        if (t.id === 'a-line') { st.line = t.value; st.lineTouched = true; drawModal(); }
        else if (t.id === 'a-status' || t.id === 'a-bstatus') st.status = t.value;
        else if (t.id === 'a-off') st.officer = t.value;
        else if (t.dataset.loc) st.loc[t.dataset.loc] = t.checked;
        else if (t.dataset.bi) st.bulkRows[+t.dataset.bi].line = t.value;
      },
      act: {
        mode: el => { st.mode = el.dataset.v; M.wide = st.mode === 'bulk'; drawModal(); setTimeout(M.onMount, 0); },
        cls: el => { st.cls = el.dataset.v; st.clsTouched = true; drawModal(); },
        add: () => addOne(false), addClose: () => addOne(true),
        addBulk: () => {
          st.bulkRows.forEach(r => { const it = newItem({ name: r.name, line: r.line, status: st.status }); it.dates[st.status] = today(); hist(it, `Added (${SHORT[st.status]})`); c.items.push(it); });
          toast(`${st.bulkRows.length} items added`); closeModal(); touch();
        },
      },
      enter: () => { if (st.mode === 'single') addOne(false); },
    });
    function addOne(close) {
      const name = st.name.trim(); if (!name) { toast('Enter a name', true); return; }
      const it = newItem({ name, line: st.line, cls: st.cls, status: st.status, loc: Object.assign({}, st.loc), officer: st.officer || null, notes: st.notes });
      it.dates[st.status] = today(); hist(it, `Added (${SHORT[st.status]})`);
      c.items.push(it); st.added++; S.open[st.line] = true;
      st.name = ''; st.notes = ''; st.clsTouched = false;
      st.cls = 'disc'; if (!lineId) st.lineTouched = false;
      if (close) { closeModal(); S.sel = { t: 'item', id: it.id }; } else drawModal();
      touch(); if (!close) setTimeout(() => { const n = $('#a-name'); if (n) n.focus(); }, 0);
    }
  }

  // ------------------------------------------------------------------ import
  // pdf.js (libs/pdfjs) is loaded the first time a PDF is read, not with every case page.
  // The worker script runs on this thread (pdfjsWorker global), so no Worker / blob URL is needed.
  let pdfLoading = null;
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.onload = () => res(); s.onerror = () => rej(new Error('PDF reader failed to load'));
      document.head.appendChild(s);
    });
  }
  async function pdfLib() {
    if (!(window.pdfjsLib && window.pdfjsWorker)) {
      if (!pdfLoading) {
        pdfLoading = (window.pdfjsLib ? Promise.resolve() : loadScript('libs/pdfjs/pdf.min.js'))
          .then(() => window.pdfjsWorker ? null : loadScript('libs/pdfjs/pdf.worker.min.js'))
          .catch(e => { pdfLoading = null; throw e; });
      }
      await pdfLoading;
    }
    return window.pdfjsLib;
  }
  async function pdfPages(buf) {
    const lib = await pdfLib();
    if (!lib) throw new Error('PDF reader failed to load');
    const doc = await lib.getDocument({ data: buf, isEvalSupported: false }).promise;
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const pg = await doc.getPage(n); const tc = await pg.getTextContent();
      pages.push({ items: tc.items.filter(i => 'str' in i).map(i => ({ str: i.str, x: i.transform[4], y: i.transform[5], w: i.width })) });
    }
    return pages;
  }
  function htmlToText(t) {
    if (/=\r?\n/.test(t) || /=3D/i.test(t)) t = t.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16)));
    t = t.replace(/<\/(td|th)>/gi, ' </$1>').replace(/<br\s*\/?>|<\/(p|div|tr)>/gi, '\n');
    const doc = new DOMParser().parseFromString(t, 'text/html');
    return doc.body ? doc.body.textContent : t;
  }
  // the case's defendants and victims, used to sort interviews
  const people = () => ({ defendants: S.cur.defendants, victims: S.cur.victims });
  async function parseFile(f) {
    const buf = new Uint8Array(await f.arrayBuffer());
    const isPdf = buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
    if (isPdf) {
      const pages = await pdfPages(buf);
      const text = pages.map(p => p.items.map(i => i.str).join(' ')).join(' ');
      const type = D.detectText(f.name, text);
      if (type === 'prosreport') return Object.assign(D.parseProsReportPages(pages), { fileName: f.name });
      if (type === 'portallist') return Object.assign(D.parseAttachmentListPages(pages, people()), { fileName: f.name });
      if (type === 'portal') return Object.assign(D.parsePortalText(text, people()), { fileName: f.name });
      if (type === 'qtel') return Object.assign(D.parseQtelPages(pages), { fileName: f.name });
      if (!text.trim()) throw new Error('this PDF has no readable text (scanned image?)');
      throw new Error('PDF not recognized as a Prosecution Report, Portal confirmation, Portal attachment list, or Qtel Evidence List');
    }
    let text = D.decodeBytes(buf);
    if (/\.(eml|mht|html?)$/i.test(f.name) || /<html[\s>]/i.test(text.slice(0, 5000))) text = htmlToText(text);
    const type = D.detectText(f.name, text);
    if (type === 'ecom') return Object.assign(D.parseEcom(text, people()), { fileName: f.name });
    if (type === 'lf') return Object.assign(D.parseLF(text, people()), { fileName: f.name });
    if (type === 'portal') return Object.assign(D.parsePortalText(text, people()), { fileName: f.name });
    if (/\.msg$/i.test(f.name)) throw new Error('Outlook .msg files can\'t be read — print the email to PDF, or use "Paste email text"');
    throw new Error('file not recognized (expected an Evidence.com CSV, Laserfiche CSV, Portal confirmation, or Qtel PE List)');
  }

  async function startImport(files) {
    if (!S.cur || !files.length) return;
    toast(`Reading ${files.length} file${files.length > 1 ? 's' : ''}…`);
    const out = [];
    for (const f of files) {
      try { out.push(Object.assign(await parseFile(f), { srcFiles: [f] })); } catch (e) { console.error(e); out.push({ error: e.message || String(e), fileName: f.name }); }
    }
    // A Prosecution Report fills in the filing details (its own window); everything else goes through the import review.
    const reports = out.filter(p => p.type === 'prosreport'), rest = out.filter(p => p.type !== 'prosreport');
    const next = () => { if (rest.length) importReview(mergeEcomParts(rest)); };
    if (reports.length) prosReportModal(reports, next, rest.length); else next();
  }

  // ------------------------------------------------------------------ Prosecution Report → filing details
  // Fills in county, filing type, juvenile, evidence, defendants (+DOB) and victims. Never creates items or marks anything Discovered.
  function prosReportModal(reports, then, more) {
    const c = S.cur, f = c.filing, p = reports[0];
    const mism = DM.prosReportMismatch(c, reports);
    const st = { apply: !mism.length, busy: false };
    openModal({
      title: 'Prosecution Report', wide: true,
      body: () => {
        const ch = DM.prosReportChanges(c, reports);
        return `${mism.length ? `<div class="warnbox">This report is for case <b>${esc(mism[0].caseNo)}</b>, but this case is <b>${esc(c.caseNo)}</b>. Nothing is filled in unless you check the box below.</div>
            <label class="chk"><input type="checkbox" data-pk="apply" ${st.apply ? 'checked' : ''}> Use it anyway</label>` : ''}
          ${reports.map(r => `<div class="explain"><b>${esc(r.filingTypeRaw || 'Filing type not found')}${r.countyName ? ` · ${esc(r.countyName)} County` : ''}</b> · case ${esc(r.caseNo || '?')}${r.filingDate ? ` · filed ${esc(fmt(r.filingDate))}` : ''}${r.officer ? ` by ${esc(r.officer)}` : ''}
            <div>Defendant: <b>${esc(r.defendant.name || '?')}</b>${r.defendant.dob ? `, DOB ${esc(fmt(r.defendant.dob))}` : ''}${r.ageAtOffense != null ? ` (${r.ageAtOffense} at the offense)` : ''}</div>
            <div>${r.charges.length} charge${r.charges.length === 1 ? '' : 's'}${r.charges.length ? `: ${esc(r.charges.map(x => `${x.desc} (${x.cls || '?'})`).slice(0, 6).join(' · '))}${r.charges.length > 6 ? ' …' : ''}` : ''}</div>
            <div>Evidence: ${esc(r.evidenceText || 'not stated')}</div>
            ${r.witnesses.length ? `<div>${r.witnesses.length} civilian witness${r.witnesses.length > 1 ? 'es' : ''} listed (the report's witness list counts for the checklist's Witness List line once the report is on the Portal)</div>` : ''}</div>`).join('')}
          ${!p.ftype && p.filingTypeRaw ? `<div class="warnbox">Filing type “${esc(p.filingTypeRaw)}” isn't one the Filing Checklist covers. Set it by hand on the case overview.</div>` : ''}
          ${p.suggestUnit && !f.unit ? `<div class="explain">The charges look like an <b>${esc(String(p.suggestUnit).toUpperCase())}</b> case. The unit decides which DA contact to use; set it on the case overview if so.</div>` : ''}
          <div class="d-sec"><h3>Fills in</h3>${ch.length ? `<table class="tbl"><tbody>${ch.map(([l, a, b]) => `<tr><td>${esc(l)}</td><td class="faint">${a ? esc(a) : '—'}</td><td>→ <b>${esc(b)}</b></td></tr>`).join('')}</tbody></table>` : '<div class="okbox">The case already matches this report.</div>'}</div>
          <div class="faint" style="font-size:12px">The report itself is tracked from the Portal and Laserfiche imports; this only fills in the filing details. You can change any of them on the case overview.</div>`;
      },
      foot: () => `<span class="grow faint">${more ? `Then: review ${more} other file${more > 1 ? 's' : ''}` : ''}</span><button class="btn" data-mact="skip">Skip</button><button class="btn primary" data-mact="apply" ${st.apply ? '' : 'disabled'}>Fill in</button>`,
      onChange: e => { if (e.target.dataset.pk === 'apply') { st.apply = e.target.checked; drawModal(); } },
      act: {
        skip: () => { closeModal(); then(); },
        apply: async () => {
          if (st.busy || !st.apply) return; st.busy = true;
          const files = [], lost = [];
          for (const r of reports) for (const file of r.srcFiles || []) { try { files.push(await Sources.keep(c, file)); } catch (e) { console.error(e); lost.push(file.name); } }
          DM.applyProsReport(c, reports, files);
          closeModal(); saveCase(c); flush(); toast('Filing details filled in from the Prosecution Report');
          if (CTX && CTX.audit) CTX.audit('discovery_tracker_imported', { case_number: CTX.caseNumber, type: 'prosreport', records: reports.length, files: files.map(x => ({ file: x.path ? x.path[1] : x.name, sha256: x.sha || '' })) });
          if (lost.length) toast(`Filled in, but no copy could be kept of: ${lost.join(', ')}.`, true);
          then();
        },
      },
    });
  }
  // Evidence.com names exports by row range: "Evidence Search Results (1001-1638).csv". Parts dropped together become one
  // import; a part that doesn't start at row 1 (or parts with a gap) is partial, so nothing is reported missing from it.
  const mergeEcomParts = list => DM.mergeEcomParts(list);

  // Files in one batch are applied in this order so later files see earlier ones
  // (e.g. the Portal confirmation matches the Laserfiche docs imported alongside it).
  // Qtel goes last, so a PE List the Portal shows as sent can be offered as "this is the list that was sent".
  const IMPORT_ORDER = DM.IMPORT_ORDER;
  function importReview(results) {
    const c = S.cur; let busy = false, check = null;
    const R = results.slice().sort((a, b) => (a.error ? 9 : IMPORT_ORDER[a.type]) - (b.error ? 9 : IMPORT_ORDER[b.type])).map(p => {
      if (p.error) return { p };
      const mism = otherCaseNo(c, p.caseNo);
      return { p, diff: null, include: !mism, mism, skipLines: {}, skipUpd: new Set(), noLink: new Set(), peUploaded: false };
    });
    // Preview each file's diff against a scratch copy that already has the earlier (included) files applied.
    function recompute() {
      const sim = migrate(JSON.parse(JSON.stringify(c)));
      toastMuted = true;
      try {
        R.forEach(r => {
          if (r.p.error) return;
          r.diff = DM.diffImport(sim, r.p, { noLink: r.noLink });
          if (r.p.type === 'qtel') {
            r.cmp = D.qtelCompare(sim, r.p);
            if (r.peTrack === undefined) r.peTrack = r.cmp.verdict === 'first' || r.cmp.verdict === 'upload';
          }
          if (r.include) applyImport(sim, r);
        });
        check = R.some(r => r.include && (r.p.type === 'lf' || r.p.type === 'portal')) ? D.lfPortalCheck(sim) : null;
      } finally { toastMuted = false; }
    }
    recompute();
    const LBL = id => LINES[id] ? LINES[id].label : id;
    const asked = new Set();
    function block(r, i) {
      if (r.p.error) return `<div class="imp"><div class="imp-h"><b>${esc(r.p.fileName)}</b></div><div class="imp-b"><div class="warnbox">Couldn't import: ${esc(r.p.error)}</div></div></div>`;
      const { p, diff } = r;
      const news = diff.changes.filter(x => x.kind === 'new'); const ups = diff.changes.filter(x => x.kind === 'update' && (x.status || x.loc.length || x.attachKey));
      const regress = diff.changes.filter(x => x.regress);
      const byLine = {}; news.forEach(x => { (byLine[x.rec.line] = byLine[x.rec.line] || []).push(x.rec); });
      const statusUps = ups.filter(x => x.status && !x.linked);
      const linked = diff.changes.filter(x => x.linked), unlinked = p.records.filter(x => r.noLink.has(x));
      return `<div class="imp"><div class="imp-h">
          <label class="chk"><input type="checkbox" data-ri="${i}" data-rk="include" ${r.include ? 'checked' : ''}> <b>${esc(p.label)}</b></label>
          <span class="faint">${esc(p.fileName)}${p.caseNo ? ` · case ${esc(p.caseNo)}` : ''}</span><span class="grow"></span>
          <span class="chip accent">${news.length} new</span><span class="chip ${statusUps.length ? 'ok' : ''}">${statusUps.length} status update${statusUps.length === 1 ? '' : 's'}</span><span class="chip">${diff.unchanged + ups.filter(x => !x.linked && !x.status).length} already up to date</span>${linked.length ? `<span class="chip ok">${linked.length} fill${linked.length === 1 ? 's' : ''} expected</span>` : ''}</div>
        <div class="imp-b">
          ${r.mism ? `<div class="warnbox">This file is for case <b>${esc(p.caseNo)}</b>, but this case is <b>${esc(c.caseNo)}</b>. It's unchecked so it won't be imported by mistake.</div>` : ''}
          ${p.type === 'qtel' ? qtelBox(r, i) : ''}
          ${news.length ? `<div><b>New items by checklist line</b> <span class="faint">— uncheck any you don't want</span></div>
            <div class="imp-list">${Object.entries(byLine).sort((a, b) => b[1].length - a[1].length).map(([ln, recs]) => `<div class="imp-row">
              <input type="checkbox" data-ri="${i}" data-rk="line" data-l="${ln}" ${r.skipLines[ln] ? '' : 'checked'}>
              <span class="nm"><b>${esc(LBL(ln))}</b> — ${recs.length} item${recs.length > 1 ? 's' : ''}: <span class="faint">${esc(recs.slice(0, 4).map(x => x.groupLabel && recs.length > 4 ? x.groupLabel : displayName(c, x)).filter((v, k, a) => a.indexOf(v) === k).join(' · '))}${recs.length > 4 ? ' …' : ''}</span></span>
              <span class="faint">${D.STATUS_LABEL[recs[0].status]}</span></div>`).join('')}</div>` : ''}
          ${linked.length || unlinked.length ? `<div><b>Fills items VIPER expected</b> <span class="faint">— uncheck any that are not the same thing (it comes in as a new item instead)</span></div>
            <div class="imp-list">${linked.map(x => `<div class="imp-row">
              <input type="checkbox" data-ri="${i}" data-rk="link" data-rec="${p.records.indexOf(x.rec)}" checked>
              <span class="nm">${esc(displayName(c, x.rec))} <span class="faint">→ ${esc(displayName(c, x.item))}</span></span>
              <span>${x.status ? `<span class="st st-${x.status.from}">${ICON[x.status.from]}</span> ${SHORT[x.status.from]} → <span class="st st-${x.status.to}">${ICON[x.status.to]}</span> ${SHORT[x.status.to]}` : '<span class="faint">status unchanged</span>'}</span></div>`).join('')}
              ${unlinked.map(x => `<div class="imp-row">
              <input type="checkbox" data-ri="${i}" data-rk="link" data-rec="${p.records.indexOf(x)}">
              <span class="nm faint">${esc(displayName(c, x))} <span>(new item; check to match it with what VIPER expected)</span></span><span></span></div>`).join('')}</div>` : ''}
          ${statusUps.length ? `<div><b>Status updates</b></div><div class="imp-list">${statusUps.map(x => `<div class="imp-row">
              <input type="checkbox" data-ri="${i}" data-rk="upd" data-rec="${p.records.indexOf(x.rec)}" ${r.skipUpd.has(x.rec) ? '' : 'checked'}>
              <span class="nm">${esc(displayName(c, x.item))}</span><span><span class="st st-${x.status.from}">${ICON[x.status.from]}</span> ${SHORT[x.status.from]} → <span class="st st-${x.status.to}">${ICON[x.status.to]}</span> ${SHORT[x.status.to]}</span></div>`).join('')}</div>` : ''}
          ${regress.length ? `<div class="warnbox">${regress.length} item${regress.length > 1 ? 's are' : ' is'} marked Discovered here but Evidence.com shows ${regress.length > 1 ? 'them' : 'it'} not shared to the DA: ${esc(regress.slice(0, 5).map(x => displayName(c, x.item)).join(', '))}${regress.length > 5 ? '…' : ''}. Statuses were left alone — check the share.</div>` : ''}
          ${diff.missing.length && p.type !== 'qtel' ? `<div class="warnbox">${diff.missing.length} item${diff.missing.length > 1 ? 's' : ''} from an earlier ${esc(p.label)} ${diff.missing.length > 1 ? 'are' : 'is'} not in this file (deleted or renamed?): ${esc(diff.missing.slice(0, 5).map(x => displayName(c, x)).join(', '))}${diff.missing.length > 5 ? '…' : ''}</div>` : ''}
          ${(() => { const q = news.map(x => x.rec).filter(x => asked.has(x) || D.itemCheck(c, x)); q.forEach(x => asked.add(x)); return q.length ? `<div class="warnbox"><b>Check these categories</b> <span class="faint">(or leave them and decide later)</span>${q.slice(0, 100).map(x => { const chk = D.itemCheck(c, Object.assign({}, x, { catOk: false })) || { why: '', options: [] }; return `<div class="imp-row" style="grid-template-columns:minmax(0,1fr) 280px"><span class="nm" title="${esc(chk.why)}">${esc(displayName(c, x))} <span class="faint">${x.catOk ? 'set to' : 'now'}: ${esc(LBL(x.line))}</span></span>${catChoices(chk, `data-ri="${i}" data-rk="cat" data-rec="${p.records.indexOf(x)}"`)}</div>`; }).join('')}</div>` : ''; })()}
          ${diff.newOfficers.length ? `<div class="faint">Adds ${diff.newOfficers.length} officer${diff.newOfficers.length > 1 ? 's' : ''} to the roster: ${esc(diff.newOfficers.map(officerName).join(' · '))}</div>` : ''}
          ${p.type === 'ecom' ? shareTip(p) : ''}
          ${diff.dates.length ? `<div><b>${diff.dates.length} discovered date${diff.dates.length > 1 ? 's' : ''}</b> will change from the import day to the Evidence.com Shared On date.</div>` : ''}
          ${p.type === 'lf' ? `<div class="faint" style="font-size:12px">The DA Portal decides what was sent: Laserfiche files come in as Stored (blank or in “_TO BE WORKED” → Awaiting records) until a Portal import shows them.${p.skipped ? ` ${p.skipped} records search request${p.skipped > 1 ? 's were' : ' was'} skipped.` : ''}</div>` : ''}
          ${p.listedTwice ? `<div class="faint" style="font-size:12px">${p.listedTwice} file${p.listedTwice > 1 ? 's are' : ' is'} listed twice on the Portal with the same date; each is imported once.</div>` : ''}
          ${otherCaseBox(p)}
          ${p.partial ? `<div class="explain">This is ${p.gap ? 'an Evidence.com export with rows missing between its parts' : `part of a larger Evidence.com export (rows ${p.range[0]}–${p.range[1]})`}. Nothing is reported as missing from it. Drop all the parts together to check the whole case.</div>` : ''}
          ${p.unread ? `<div class="warnbox"><b>${p.unread} row${p.unread > 1 ? 's' : ''} on this list had no readable barcode</b> and ${p.unread > 1 ? 'were' : 'was'} not imported. Compare the PDF with the items below.</div>` : ''}
          ${p.expected != null && p.rowsRead < p.expected ? `<div class="warnbox"><b>The email lists ${p.expected} attachments, but only ${p.rowsRead} could be read.</b> Some file names weren't recognized. Compare the email with the items below, or import the Portal's Case Attachment List instead.</div>` : ''}
          ${(() => { const g = p.records.filter(r => r.gone); return g.length ? `<div class="warnbox"><b>${g.length} item${g.length > 1 ? 's are' : ' is'} deleted or queued for deletion in Evidence.com.</b> ${g.length > 1 ? 'They' : 'It'} can't be discovered and won't count; check this is intended.<div class="faint" style="font-size:12px">${esc(g.slice(0, 8).map(r => `${r.name} (${r.meta.ecomStatus})`).join(' · '))}${g.length > 8 ? ' …' : ''}</div></div>` : ''; })()}
          ${p.type === 'ecom' ? otherDABox(p) : ''}
          ${!news.length && !ups.length && !linked.length && !diff.missing.length && !diff.dates.length ? '<div class="okbox">Everything in this file is already up to date.</div>' : ''}
        </div></div>`;
    }
    openModal({
      title: 'Review import', wide: true,
      body: () => R.map(block).join('') + (check ? lfPortalBox(c, check, true) : ''),
      foot: () => `<span class="grow faint">Nothing changes until you apply.</span><button class="btn" data-mact="close">Cancel</button><button class="btn primary" data-mact="apply" ${R.some(r => r.include) ? '' : 'disabled'}>Apply import</button>`,
      onChange: e => {
        const t = e.target; if (t.dataset.ri == null) return; const r = R[+t.dataset.ri];
        if (t.dataset.rk === 'include') r.include = t.checked;
        if (t.dataset.rk === 'line') r.skipLines[t.dataset.l] = !t.checked;
        if (t.dataset.rk === 'upd') { const rec = r.p.records[+t.dataset.rec]; if (t.checked) r.skipUpd.delete(rec); else r.skipUpd.add(rec); }
        if (t.dataset.rk === 'link') { const rec = r.p.records[+t.dataset.rec]; if (t.checked) r.noLink.delete(rec); else r.noLink.add(rec); }
        if (t.dataset.rk === 'cat' && t.value) { const rec = r.p.records[+t.dataset.rec]; if (rec.line !== t.value) rec.group = null; rec.line = t.value; rec.catOk = true; }
        if (t.dataset.rk === 'pe') r.peUploaded = t.checked;
        if (t.dataset.rk === 'petrack') r.peTrack = t.checked;
        if (t.dataset.rk === 'pesentas') { r.peSentAs = t.value || null; if (r.peSentAs) r.peTrack = false; }
        recompute(); drawModal();
      },
      act: {
        apply: async () => {
          if (busy) return; busy = true;
          const lost = [];
          for (const r of R) {
            if (!r.include || r.p.error) continue;
            r.files = [];
            for (const f of r.p.srcFiles || []) { try { r.files.push(await Sources.keep(c, f)); } catch (e) { console.error(e); lost.push(f.name); } }
          }
          let n = 0, u = 0;
          // re-diff against the live case in order, so each file sees the ones applied before it
          R.forEach(r => { if (r.include && !r.p.error) { r.diff = DM.diffImport(c, r.p, { noLink: r.noLink }); r.notify = toast; const x = applyImport(c, r); r.notify = null; n += x.nNew; u += x.nUpd; } });
          viperRefresh();
          closeModal(); saveCase(c); flush(); toast(`Import applied — ${n} new, ${u} updated`);
          if (CTX && CTX.audit) R.forEach(r => {
            if (!r.include || r.p.error) return;
            CTX.audit('discovery_tracker_imported', { case_number: CTX.caseNumber, type: r.p.type, records: r.p.records.length, files: (r.files || []).map(x => ({ file: x.path ? x.path[1] : x.name, sha256: x.sha || '' })) });
          });
          if (lost.length) toast(`Imported, but no copy could be kept of: ${lost.join(', ')}. Use Attach file on the History tab.`, true);
        },
      },
    });
  }

  // ------------------------------------------------------------------ VIPER case data (other tabs of this case → expected items)
  // dt-links.js reads the case's modules (ctx.viperData()); DTModel compares them with the tracker. Nothing is added without a review,
  // nothing is ever marked Discovered, and anything the officer unchecks is declined for good (History tab can offer it again).
  function viperDerive() {
    if (!S.cur || !CTX || typeof CTX.viperData !== 'function' || !window.DTLinks) return null;
    try { return window.DTLinks.derive(CTX.viperData() || {}); } catch (e) { console.error('[DT] VIPER case data', e); return null; }
  }
  function viperRefresh() {
    S.vdiff = null;
    const c = S.cur, dv = viperDerive(); if (!c || !dv) return null;
    let d = DM.viperDiff(c, dv);
    if (DM.viperTouch(c, d)) { d = DM.viperDiff(c, dv); S.dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(flush, 450); }
    S.vdiff = d;
    return d;
  }
  function viperReview() {
    const c = S.cur; if (!c) return;
    let d = viperRefresh();
    if (!d) { toast('VIPER case data is not available here', true); return; }
    const st = { skip: new Set(), skipUpd: new Set(), skipLinks: new Set(), skipOff: new Set(), busy: false };
    const RANK = s => D.STATUS_RANK[s] || 0;
    const LBL = id => LINES[id] ? LINES[id].label.replace(/\s*\(.*$/, '') : id;
    const stTxt = s => `<span class="st st-${s}">${ICON[s]}</span> ${SHORT[s]}`;
    const box = (kind, key, on) => `<input type="checkbox" data-vk="${kind}" data-k="${esc(key)}" ${on ? 'checked' : ''}>`;
    function body() {
      const reviewUps = d.updates.filter(u => u.status || u.cls || u.name);
      const bySrc = new Map(); d.news.forEach(r => { const k = r.src || r.module; if (!bySrc.has(k)) bySrc.set(k, []); bySrc.get(k).push(r); });
      const groups = [...bySrc.entries()].map(([src, recs]) => {
        const on = recs.filter(r => !st.skip.has(r.key)).length;
        return `<div class="imp"><div class="imp-h"><label class="chk"><input type="checkbox" data-vk="grp" data-k="${esc(src)}" ${on === recs.length ? 'checked' : ''}> <b>${esc(src)}</b></label><span class="grow"></span><span class="chip accent">${on} of ${recs.length}</span></div>
          <div class="imp-b"><div class="imp-list">${recs.map(r => `<div class="imp-row vrow">${box('new', r.key, !st.skip.has(r.key))}
            <span class="nm"><b>${esc(r.name)}</b> <span class="faint">${esc(LBL(r.line))}${r.cls === 'na' ? ' · N/A' : ''}</span>${r.why ? `<div class="faint vwhy">${esc(r.why)}</div>` : ''}</span>
            <span>${stTxt(r.status)}</span></div>`).join('')}</div></div></div>`;
      }).join('');
      const ups = reviewUps.length ? `<div class="imp"><div class="imp-h"><b>Changes to items VIPER expected earlier</b><span class="grow"></span><span class="chip ok">${reviewUps.length}</span></div><div class="imp-b"><div class="imp-list">${reviewUps.map(u => `<div class="imp-row vrow">${box('upd', u.rec.key, !st.skipUpd.has(u.rec.key))}
          <span class="nm"><b>${esc(displayName(c, u.item))}</b> <span class="faint">${esc(u.rec.src || '')}</span>${u.name ? `<div class="faint">Renamed in VIPER → “${esc(u.name.to)}”</div>` : ''}${u.cls ? `<div class="faint">${u.cls.to === 'na' ? `Not for discovery (N/A)${u.rec.why ? ': ' + esc(u.rec.why) : ''}` : 'Discoverable again'}</div>` : ''}</span>
          <span>${u.status ? `${stTxt(u.status.from)} → ${stTxt(u.status.to)}` : ''}</span></div>`).join('')}</div></div></div>` : '';
      const links = d.links.length ? `<div class="imp"><div class="imp-h"><b>Already imported</b> <span class="faint">— VIPER's record looks like an item the tracker already has. Uncheck if they're not the same thing.</span></div><div class="imp-b"><div class="imp-list">${d.links.map(l => `<div class="imp-row vrow">${box('link', l.rec.key, !st.skipLinks.has(l.rec.key))}
          <span class="nm"><b>${esc(l.rec.name)}</b> <span class="faint">${esc(l.rec.src || '')}</span><div class="faint">→ ${esc(displayName(c, l.item))} (same ${esc(l.why)})</div></span>
          <span>${RANK(l.rec.status) > RANK(l.item.status) && !(l.item.locked || {}).status ? `${stTxt(l.item.status)} → ${stTxt(l.rec.status)}` : '<span class="faint">linked only</span>'}</span></div>`).join('')}</div></div></div>` : '';
      const offs = d.officers.length ? `<div class="imp"><div class="imp-h"><b>Officers from the RMS import</b> <span class="faint">— added to the Officers tab as owing a report</span></div><div class="imp-b"><div class="imp-list">${d.officers.map(o => `<div class="imp-row vrow">${box('off', DM.offKey(o), !st.skipOff.has(DM.offKey(o)))}
          <span class="nm"><b>${esc(officerName(o))}</b>${o.rmsNo ? ` <span class="faint">#${esc(o.rmsNo)}</span>` : ''}</span><span></span></div>`).join('')}</div></div></div>` : '';
      const info = d.info.length ? `<div class="explain"><b>${d.info.length} propert${d.info.length > 1 ? 'ies' : 'y'} in the RMS report ${d.info.length > 1 ? 'are' : 'is'} not on the last Qtel list.</b> Check Qtel before the next PE List goes to the DA.
          <div class="faint" style="font-size:12px">${esc(d.info.slice(0, 8).map(p => [p.desc, p.serial && 'serial ' + p.serial].filter(Boolean).join(', ')).join(' · '))}${d.info.length > 8 ? ' …' : ''}</div></div>` : '';
      const nDecl = Object.keys(c.viperDeclined).length;
      const decl = nDecl ? `<div class="faint vdecl">${nDecl} record${nDecl > 1 ? 's were' : ' was'} declined earlier and ${nDecl > 1 ? 'are' : 'is'} not offered. <a href="#" data-mact="undecline">Offer ${nDecl > 1 ? 'them' : 'it'} again</a></div>` : '';
      const none = !d.pending ? '<div class="okbox">Nothing new from this case\'s VIPER tabs. Everything VIPER knows about is already on the tracker.</div>' : '';
      return `${none}<div class="explain">Expected items come in as <b>To Do</b>, <b>Awaiting</b> or <b>Stored</b>, never Discovered: the imports from Evidence.com, Laserfiche, the DA Portal and Qtel show what reached the DA. <b>Unchecked items are declined and not offered again.</b></div>
        ${groups}${ups}${links}${offs}${info}${decl}`;
    }
    const counts = () => {
      const n = d.news.filter(r => !st.skip.has(r.key)).length, x = d.news.length - n + d.officers.filter(o => st.skipOff.has(DM.offKey(o))).length;
      return { n, x };
    };
    openModal({
      title: 'Review VIPER case data', wide: true,
      body,
      foot: () => { const k = counts(); return `<span class="grow faint">${d.pending ? `Adds ${k.n} item${k.n === 1 ? '' : 's'}${k.x ? ` · declines ${k.x}` : ''}` : ''}</span><button class="btn" data-mact="close">${d.pending ? 'Later' : 'Close'}</button>${d.pending ? '<button class="btn primary" data-mact="apply">Apply</button>' : ''}`; },
      onChange: e => {
        const t = e.target, k = t.dataset.k, kind = t.dataset.vk; if (!kind) return;
        const set = { new: st.skip, upd: st.skipUpd, link: st.skipLinks, off: st.skipOff }[kind];
        if (set) { if (t.checked) set.delete(k); else set.add(k); }
        if (kind === 'grp') d.news.filter(r => (r.src || r.module) === k).forEach(r => { if (t.checked) st.skip.delete(r.key); else st.skip.add(r.key); });
        drawModal();
      },
      act: {
        undecline: (el, e) => {
          if (e && e.preventDefault) e.preventDefault();
          DM.undecline(c); d = viperRefresh() || d; touch(); drawModal();
        },
        apply: () => {
          if (st.busy) return; st.busy = true;
          toastMuted = true;
          let n;
          try { n = DM.applyViper(c, d, { skip: st.skip, skipUpd: st.skipUpd, skipLinks: st.skipLinks, skipOfficers: st.skipOff }); } finally { toastMuted = false; }
          closeModal(); viperRefresh(); saveCase(c); flush();
          toast(`VIPER case data: ${n.added} added · ${n.updated + n.linked} updated${n.officers ? ` · ${n.officers} officer${n.officers > 1 ? 's' : ''}` : ''}${n.declined ? ` · ${n.declined} declined` : ''}`);
          if (CTX && CTX.audit) CTX.audit('discovery_tracker_imported', { case_number: CTX.caseNumber, type: 'viper', records: d.news.length + d.updates.length + d.links.length + d.officers.length, added: n.added, updated: n.updated, linked: n.linked, declined: n.declined, officers: n.officers });
        },
      },
    });
  }

  // Files whose names carry a different case number (e.g. "Case 202500778 - 12152025" on 202500777's Portal list).
  function otherCaseBox(p) {
    const recs = p.records.filter(r => r.meta && r.meta.otherCase); if (!recs.length) return '';
    return `<div class="warnbox"><b>${recs.length} file${recs.length > 1 ? 's name' : ' names'} a different case number.</b> ${recs.length > 1 ? 'They are' : 'It is'} imported, but check ${recs.length > 1 ? 'they belong' : 'it belongs'} to this case:${recs.slice(0, 10).map(r => `<div>${esc(r.meta.portalFile || r.name)} <span class="faint">case ${esc(r.meta.otherCase)}</span></div>`).join('')}</div>`;
  }
  // Evidence.com shares that reached a DA's office, but not this one (any DA still counts as discovered).
  function otherDABox(p) {
    const recs = p.records.filter(r => r.otherDA); if (!recs.length) return '';
    const by = {}; recs.forEach(r => D.daOffices(r.meta.sharedTo).forEach(o => { by[o] = (by[o] || 0) + 1; }));
    return `<div class="warnbox"><b>${recs.length} item${recs.length > 1 ? 's were' : ' was'} shared only with ${Object.keys(by).length > 1 ? 'other DA offices' : esc(Object.keys(by)[0])}, not the ${esc(D.HOME_DA_NAME)}.</b> They count as Discovered and are marked on each item.
      <div class="faint" style="font-size:12px">${esc(recs.slice(0, 6).map(r => r.name).join(' · '))}${recs.length > 6 ? ' …' : ''}</div></div>`;
  }
  // Laserfiche vs. the DA Portal. The Portal is the authority.
  function lfPortalBox(c, chk, review) {
    // in the import review: names only; on the case overview: clickable rows
    const names = list => review
      ? `<div class="faint" style="font-size:12px">${esc(list.slice(0, 8).map(i => displayName(c, i)).join(' · '))}${list.length > 8 ? ` … and ${list.length - 8} more` : ''}</div>`
      : `<div class="members" style="max-height:260px;overflow:auto">${list.slice(0, 200).map(i => { const p = chk.suggest && chk.suggest.get(i.id);
        return `<div class="it" data-act="goItem" data-id="${i.id}"><span class="st st-${i.status}">${ICON[i.status]}</span><span class="nm">${esc(displayName(c, i))}${p ? `<div class="faint" style="font-size:11.5px">Maybe renamed; on the Portal as “${esc(displayName(c, p))}” (${fmt(p.dates.discovered)})</div>` : ''}</span><span class="locs"></span><span class="dt">LF: ${esc(i.meta.lfUploaded || '—')}</span></div>`; }).join('')}</div>`;
    let h = '';
    if (chk.missing.length) h += `<div class="warnbox"><b>${chk.missing.length} Laserfiche file${chk.missing.length > 1 ? 's are' : ' is'} not on the DA Portal: possible missing discovery.</b>${chk.saidYes.length ? ` ${chk.saidYes.length} of them say “Uploaded to DA = Yes” in Laserfiche.` : ''} Send ${chk.missing.length > 1 ? 'them' : 'it'}, or mark ${chk.missing.length > 1 ? 'any that never go to the DA' : 'it'} N/A.${names(chk.missing)}</div>`;
    if (chk.notUpdated.length) h += `<div class="warnbox"><b>${chk.notUpdated.length} file${chk.notUpdated.length > 1 ? 's are' : ' is'} on the DA Portal, but Laserfiche still says “Uploaded to DA = No/NA”.</b> Ask Records to update Laserfiche.${names(chk.notUpdated)}</div>`;
    return h;
  }

  // The "do I need to upload this PE List again?" panel in the import review.
  function qtelBox(r, i) {
    const c = S.cur, p = r.p, key = 'qtel-list:' + (p.printed || today()) + ':' + D.digits(p.caseNo);
    const q = r.cmp && Object.assign({}, r.cmp, { unsent: r.cmp.unsent.filter(x => x.key !== key) }); if (!q) return '';
    const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    const last = q.lastSent ? ` The latest list sent was on ${fmt(q.lastSent.dates.discovered)}.` : '';
    const lst = (arr, f) => `<ul class="qlist">${arr.slice(0, 15).map(x => `<li>${f(x)}</li>`).join('')}${arr.length > 15 ? `<li class="faint">…and ${arr.length - 15} more</li>` : ''}</ul>`;
    const nm = x => `<span class="mono">${esc(x.meta.barcode)}</span> ${esc(x.meta.desc || x.name)}`;
    const pl = q.portalLists || [];
    if (q.verdict === 'first' && pl.length) {
      // The Portal shows PE Lists were sent, but not what was on them.
      const opts = pl.map(x => `<option value="${esc(D.normName(x.meta.portalFile || x.name))}" ${r.peSentAs === D.normName(x.meta.portalFile || x.name) ? 'selected' : ''}>Yes: this is “${esc(displayName(c, x))}”, sent ${fmt(x.dates.discovered)}</option>`).join('');
      return `<div class="warnbox"><b>The DA Portal shows ${pl.length} PE List${pl.length > 1 ? 's' : ''} sent (latest ${fmt(pl[0].dates.discovered)}), but not which items ${pl.length > 1 ? 'were' : 'was'} on ${pl.length > 1 ? 'them' : 'it'}.</b>
          If this file is the list that went to the Portal (from Laserfiche), say so below. It becomes the starting point, and the next Qtel list you import shows what's new since.
          Otherwise, compare this list with the latest one sent; any item added to Qtel since then means a new PE List must go to the Portal.</div>
        <label class="f">Is this the list that was sent?<select data-ri="${i}" data-rk="pesentas"><option value="">No: this is the current Qtel list${r.peSentAs ? '' : ' (selected)'}</option>${opts}</select></label>
        ${r.peSentAs ? '' : `<label class="chk"><input type="checkbox" data-ri="${i}" data-rk="petrack" ${r.peTrack ? 'checked' : ''}> Add “Send PE List to DA Portal” to Outstanding for this list</label>`}`;
    }
    const head = {
      first: `<div class="warnbox"><b>Upload needed.</b> No PE List has been sent to the DA Portal for this case yet.</div>`,
      upload: `<div class="warnbox"><b>Upload needed.</b> Compared with the ${n(q.sentCount, 'item')} already sent to the DA: ${[q.added.length && n(q.added.length, 'new item'), q.changed.length && n(q.changed.length, 'changed item')].filter(Boolean).join(' and ')}.${last}</div>`,
      removed: `<div class="okbox"><b>No new upload needed.</b> Nothing is new or changed since what was sent, but ${n(q.removed.length, 'item')} from the sent list${q.removed.length === 1 ? ' is' : 's are'} no longer on Qtel (released, returned or disposed?). Upload it anyway if the DA should have the current list.${last}</div>`,
      same: `<div class="okbox"><b>No upload needed.</b> All ${n(p.records.length, 'item')} on this list ${p.records.length === 1 ? 'was' : 'were'} already sent to the DA, with the same details.${last}</div>`,
    }[q.verdict];
    return head
      + (q.verdict !== 'first' && q.added.length ? `<div><b>New since the last upload</b>${lst(q.added, nm)}</div>` : '')
      + (q.changed.length ? `<div><b>Changed in Qtel</b>${lst(q.changed, x => `${nm(x.rec)} <span class="faint">— ${esc(x.diffs.map(d => `${d.label}: “${d.from}” → “${d.to}”`).join('; '))}</span>`)}</div>` : '')
      + (q.removed.length ? `<div><b>Sent before, no longer on Qtel</b>${lst(q.removed, nm)}</div>` : '')
      + (q.unsent.length ? `<div class="faint" style="font-size:12px">Replaces the earlier list${q.unsent.length > 1 ? 's' : ''} you hadn't sent yet (${esc(q.unsent.map(x => fmt(x.dates.stored)).join(', '))}). ${q.unsent.length > 1 ? 'They' : 'It'} will be marked N/A.</div>` : '')
      + `<label class="chk"><input type="checkbox" data-ri="${i}" data-rk="petrack" ${r.peTrack ? 'checked' : ''}> Add “Send PE List to DA Portal” to Outstanding for this list</label>
         <label class="chk"><input type="checkbox" data-ri="${i}" data-rk="pe" ${r.peUploaded ? 'checked' : ''}> I've already uploaded this list to the DA Portal — mark its ${p.records.length} items Discovered</label>`;
  }

  // Applying an import is shared with the case page (DTModel.applyImport). R.notify, when set, shows the PE List cascade.
  const applyImport = (c, R) => DM.applyImport(c, R);

  function pastePortalModal() {
    const st = { text: '' };
    openModal({
      title: 'Paste Portal confirmation email',
      body: () => `<div class="faint">Open the “Case Number … has been successfully sent to the DA” email, select all (Ctrl+A), copy, and paste it here.</div>
        <textarea id="p-text" rows="10" style="width:100%">${esc(st.text)}</textarea>`,
      foot: () => `<span class="grow"></span><button class="btn" data-mact="close">Cancel</button><button class="btn primary" data-mact="go">Review</button>`,
      onInput: e => { if (e.target.id === 'p-text') st.text = e.target.value; },
      onMount: () => $('#p-text') && $('#p-text').focus(),
      act: { go: () => { const p = D.parsePortalText(st.text, people()); if (!p.records.length) { toast('No attachments found in that text', true); return; } p.fileName = 'pasted email'; p.srcFiles = [new File([st.text], 'Portal confirmation (pasted email).txt', { type: 'text/plain' })]; importReview([p]); } },
    });
  }
  function importMenu() {
    openModal({
      title: 'Import',
      body: () => `<div class="faint">Choose one or more exports — or just drag them onto the case page. The file type is detected automatically.</div>
        <div class="dlist" style="display:grid;gap:8px;grid-template-columns:1fr 1fr">
          ${[['Prosecution Report', 'RMS Prosecution Report (.pdf) — fills in the county, filing type, DOB, victims and evidence'], ['Evidence.com', 'Evidence search results (.csv) — shared-to-DA status, owners, file types'], ['Laserfiche', 'Report export (.csv) — “Uploaded to DA” column'], ['DA Portal', 'Case Attachment List PDF (everything sent, with dates) or the confirmation email printed to PDF'], ['Qtel', 'Property Evidence List (.pdf) — tells you whether it needs uploading to the Portal again']].map(([a, b]) => `<div class="card" style="padding:10px 12px;box-shadow:none"><b>${a}</b><div class="faint" style="font-size:12px">${b}</div></div>`).join('')}
        </div>`,
      foot: () => `<button class="btn ghost" data-mact="paste">Paste email text instead…</button><button class="btn ghost" data-mact="compare">Compare Evidence.com vs. share list…</button><span class="grow"></span><button class="btn" data-mact="close">Cancel</button><button class="btn primary" data-mact="choose">Choose files…</button>`,
      act: { choose: () => { closeModal(); $('#file-import').click(); }, paste: () => { pastePortalModal(); }, compare: () => compareModal() },
    });
  }

  // ------------------------------------------------------------------ generate checklist
  function generateModal() {
    const c = S.cur; const g = c.genPrefs;
    const values = () => {
      const v = D.checklistValues(c);
      if (g.blankNA) Object.keys(v).forEach(k => { if (LINES[k].type === 'dd' && !v[k] && !D.computeLine(c, k).manual) v[k] = 'N/A'; });
      return v;
    };
    openModal({
      title: 'Generate DA discovery checklist', wide: true,
      body: () => {
        const v = values(); const form = g.forms[0] || 'I';
        const pend = c.items.filter(i => i.cls === 'disc' && i.status !== 'discovered' && LINES[i.line].type !== 'app').length;
        const onForms = L => D.isFormLine(L) && g.forms.some(f => L.forms.includes(f));
        const opt = (val, cur, text) => `<option value="${esc(val)}" ${val === cur ? 'selected' : ''}>${esc(text)}</option>`;
        const row = L => {
          const r = D.computeLine(c, L.id); const cur = r.manual ? String(r.value) : 'auto';
          const opts = L.type === 'check'
            ? opt('auto', cur, `Auto: ${r.auto ? '☒ Checked' : '☐ Unchecked'}`) + opt('true', cur, '☒ Checked') + opt('false', cur, '☐ Unchecked')
            : opt('auto', cur, `Auto: ${r.auto || (g.blankNA ? 'N/A' : 'Choose an item.')}`) + D.DD_VALUES.map(x => opt(x, cur, x)).join('') + opt('', cur, 'Choose an item. (leave blank)');
          return `<div class="gl"><label for="gl-${L.id}">${esc(L.formLabel)} ${g.forms.length > 1 ? formTag(L.forms) : ''}</label>
            <select id="gl-${L.id}" data-gl="${L.id}" class="${r.manual ? 'set' : ''}">${opts}</select>
            ${r.value === 'Other (specify below)' ? `<input type="text" id="go-${L.id}" data-go="${L.id}" value="${esc(r.other)}" aria-label="Explanation for ${esc(L.formLabel)}" placeholder="Specify (printed in the DA notes)">` : ''}</div>`;
        };
        const prev = SECTIONS.filter(s => !s.app).map(s => { const ls = s.lines.map(l => LINES[l[0]]).filter(onForms); return ls.length ? `<div class="sh">${esc(s.title)}</div>` + ls.map(row).join('') : ''; }).join('');
        const noText = Object.values(LINES).filter(L => onForms(L) && v[L.id] === 'Other (specify below)' && !D.computeLine(c, L.id).other.trim());
        return `<div class="fgrid">
          <div class="f"><span>Checklist form(s)</span><div class="row">
            <label class="chk"><input type="checkbox" data-gk="I" ${g.forms.includes('I') ? 'checked' : ''}> Intake</label>
            <label class="chk"><input type="checkbox" data-gk="F" ${g.forms.includes('F') ? 'checked' : ''}> FCU Intake</label></div></div>
          ${c.defendants.length > 1 ? `<div class="f"><span>Defendants</span><div class="seg"><button class="${!g.perDef ? 'on' : ''}" data-mact="perDef" data-v="0">One checklist, all listed</button><button class="${g.perDef ? 'on' : ''}" data-mact="perDef" data-v="1">One per defendant</button></div></div>` : '<div></div>'}
          <label class="chk"><input type="checkbox" data-gk="blankNA" ${g.blankNA ? 'checked' : ''}> Mark lines with no items as “N/A”</label>
          <label class="chk"><input type="checkbox" data-gk="pending" ${g.pending ? 'checked' : ''}> List outstanding items in the DA notes ${pend ? `<span class="chip warn">${pend}</span>` : ''}</label>
        </div>
        ${c.filing.county === 'jeffco' ? `<div class="explain">Jefferson County (1st JD) has no discovery checklist form right now. This makes the 17th JD form; only send it if the Jeffco DA asks for one.
          ${c.filing.type === 'mwarrant' ? '<div class="row" style="margin-top:6px"><span class="grow">Misdemeanor warrant: Jeffco wants its own intake form.</span><button class="btn sm" data-mact="jeffcoForm">Fill in the Jeffco Misdemeanor Intake Form…</button></div>' : ''}</div>` : ''}
        ${genChecks(c)}
        ${genFiling(c)}
        ${bwcWarning(c)}
        ${!c.defendants.length ? '<div class="warnbox">No defendant is listed on this case — the DEFENDANT(S) line will be blank.</div>' : ''}
        <div class="d-sec"><h3>Checklist lines — ${g.forms.map(f => (f === 'I' ? 'Intake' : 'FCU')).join(' + ') || 'choose a form'}</h3>
          <div class="faint" style="font-size:12px">Auto follows your tracked items. Anything you pick here is saved with the case, and stays until you set it back to Auto.</div><div class="prev">${prev}</div>
          ${noText.length ? `<div class="warnbox">“Other” needs an explanation: ${esc(noText.map(L => L.formLabel).join(', '))}</div>` : ''}
        ${(() => { const n = D.notesFor(c, form, g.pending); return n.length ? `<div class="explain" style="white-space:pre-wrap"><b>Discovery notes for DA:</b>\n${esc(n.join('\n'))}</div>` : ''; })()}</div>`;
      },
      foot: () => `<span class="grow faint">Fills the county's Word form. Saved to the case's Forms folder, or a folder you choose.</span><button class="btn" data-mact="close">Cancel</button><button class="btn" data-mact="go" data-mode="open" ${g.forms.length ? '' : 'disabled'} title="Opens a temporary copy in Word; nothing is kept">Open in Word</button><button class="btn" data-mact="go" data-mode="folder" ${g.forms.length ? '' : 'disabled'}>Save to folder…</button><button class="btn primary" data-mact="go" data-mode="case" ${g.forms.length ? '' : 'disabled'}>Save to case</button>`,
      onInput: e => {
        const id = e.target.dataset.go; if (!id || !c.lineOverrides[id]) return;
        c.lineOverrides[id].text = e.target.value; touch(false); drawModal();
      },
      onChange: e => {
        if (e.target.dataset.rmshigh) { c.checks.rms = Object.assign({}, c.checks.rms, { highest: Math.max(0, Math.min(999, parseInt(e.target.value, 10) || 0)) }); touch(false); drawModal(); return; }
        const gl = e.target.dataset.gl;
        if (gl) { setOverride(c, gl, e.target.value); touch(); drawModal(); const o = ROOT.getElementById('go-' + gl); if (o) o.focus(); return; }
        const k = e.target.dataset.gk; if (!k) return;
        if (k === 'I' || k === 'F') { g.forms = g.forms.filter(f => f !== k); if (e.target.checked) g.forms.push(k); g.forms.sort((a, b) => (a === 'I' ? -1 : 1)); }
        else g[k] = e.target.checked;
        touch(false); drawModal();
      },
      act: {
        perDef: el => { g.perDef = el.dataset.v === '1'; touch(false); drawModal(); },
        checkDone: el => { markChecked(c, el.dataset.k); touch(false); drawModal(); },
        checkNA: (el, e) => { if (e && e.preventDefault) e.preventDefault(); DM.setCheckNA(c, el.dataset.k, !!el.dataset.v); touch(false); drawModal(); },
        jeffcoForm: () => jeffcoFormModal(),
        go: async el => {
          if (genBusy) return; genBusy = true;
          try {
            const mode = el.dataset.mode || 'case';
            const r = await generateDocs(c, g, values(), mode);
            if (!r) return;   // folder picker cancelled
            closeModal(); touch();
            const n = r.files.length;
            toast(mode === 'open' ? `${n} checklist${n > 1 ? 's' : ''} opened in Word` : mode === 'case' ? `${n} checklist${n > 1 ? 's' : ''} saved to the case (Forms)` : `${n} checklist${n > 1 ? 's' : ''} saved`);
          } catch (e) { console.error(e); toast('Could not generate: ' + (e.message || e), true); }
          finally { genBusy = false; }
        },
      },
    });
  }
  let genBusy = false;
  // The main process fills the county .docx (dt-ipc 'generate'); the names follow the handoff's.
  async function generateDocs(c, g, values, mode) {
    const defs = c.defendants.length ? c.defendants : [''];
    const sets = g.perDef && defs.length > 1 ? defs.map(d => [d]) : [defs];
    const docs = [];
    for (const form of g.forms) {
      for (const set of sets) {
        const who = sets.length > 1 ? ' - ' + (set[0].split(/[,\s]+/)[0] || 'defendant') : '';
        const name = `${c.caseNo} DOCS_OTHER Discovery Checklist ${form === 'I' ? 'Intake' : 'FCU'}${who}.docx`.replace(/[\\/:*?"<>|]+/g, '_');
        docs.push({
          form, fileName: name,
          fill: { values, notes: D.notesFor(c, form, g.pending), header: { defendants: set.join('; '), agency: c.agency, caseNo: c.caseNo, assist: c.assistAgency, assistNos: c.assistCaseNos } },
        });
      }
    }
    const r = await callApi({ op: 'generate', caseNumber: CTX.caseNumber, mode, docs });
    if (r.canceled) return null;
    (r.files || []).forEach(f => { if (f.unmapped && f.unmapped.length) console.warn('Unrecognized checklist lines:', f.unmapped); });
    if (mode !== 'open') {
      const where = mode === 'case' ? 'saved to the case (Forms)' : 'saved to a folder';
      c.imports.push({ id: D.uid(), date: new Date().toISOString(), type: 'generate', label: 'Checklist generated', file: r.files.map(f => f.fileName).join(', '), result: `${g.forms.map(f => (f === 'I' ? 'Intake' : 'FCU')).join(' + ')}${g.pending ? ', with outstanding list' : ''}; ${where}` });
    }
    return r;
  }

  // Witness list (§11): victims, witnesses and involved persons from the case's tabs + the Officers tab, as a PDF.
  // Saving it to the case (Forms) moves the witness list item to Stored; it never says Discovered.
  let wlBusy = false;
  async function makeWitnessList(it, mode) {
    const c = S.cur;
    if (!c || wlBusy) return;
    if (!CTX || typeof CTX.viperData !== 'function' || !window.DTLinks) { toast('VIPER case data is not available here', true); return; }
    const rows = window.DTLinks.witnessList(CTX.viperData() || {}, c.officers);
    if (!rows.length) { toast('There is nobody for the witness list yet', true); return; }
    const list = { caseNo: c.caseNo, courtCaseNo: (c.viper && c.viper.courtCaseNo) || '', defendants: c.defendants.join('; '), prepared: fmt(today()), rows };
    const fileName = `${c.caseNo} Witness List.pdf`.replace(/[\\/:*?"<>|]+/g, '_');
    wlBusy = true;
    try {
      const r = await callApi({ op: 'generate', caseNumber: CTX.caseNumber, mode, docs: [{ form: 'W', fileName, list }] });
      if (!r || r.canceled || mode === 'open') return;
      const saved = (r.files || []).map(f => f.fileName).join(', ');
      c.imports.push({ id: D.uid(), date: new Date().toISOString(), type: 'generate', label: 'Witness list made', file: saved, result: `${rows.length} ${rows.length === 1 ? 'person' : 'people'}; ${mode === 'case' ? 'saved to the case (Forms)' : 'saved to a folder'}` });
      if (it && c.items.includes(it) && (D.STATUS_RANK[it.status] || 0) < (D.STATUS_RANK.stored || 0)) setStatus(c, it, 'stored', today(), 'Witness list made in VIPER');
      touch();
      toast(`Witness list saved: ${saved}`);
    } catch (e) {
      toast('Witness list: ' + ((e && e.message) || e), true);
    } finally { wlBusy = false; }
  }

  // ------------------------------------------------------------------ actions
  // Another case's tracker opens on that case's page.
  function openCase(id) {
    if (S.cur && S.cur.id === id) { S.view = 'case'; S.sel = null; render(); return; }
    const c = S.cases.find(x => x.id === id); if (!c || !CTX || typeof CTX.gotoCase !== 'function') return;
    if (S.dirty) flush();
    CTX.gotoCase(c.caseNo);
  }
  function addPerson(id, list) {
    const el = $('#' + id); if (!el) return; const v = el.value.trim(); if (!v) return;
    v.split(';').map(s => s.trim()).filter(Boolean).forEach(d => S.cur[list].push(d));
    el.value = ''; touch();
    setTimeout(() => { const n = $('#' + id); if (n) n.focus(); }, 0);
  }
  const addDefendant = () => addPerson('f-def-new', 'defendants');
  const addVictim = () => addPerson('f-vic-new', 'victims');
  function quickAdd() {
    const el = $('#d-quick'); if (!el || !S.sel || S.sel.t !== 'line') return;
    const name = el.value.trim(); if (!name) return;
    const it = newItem({ name, line: S.sel.id, status: 'todo' }); it.dates.todo = today(); hist(it, 'Added (To Do)');
    S.cur.items.push(it); S.open[S.sel.id] = true; touch();
    setTimeout(() => { const n = $('#d-quick'); if (n) n.focus(); }, 0);
  }
  function addOfficer() {
    const last = ($('#o-new-last') || {}).value || ''; if (!last.trim()) { toast('Enter a last name', true); return; }
    S.cur.officers.push({ id: D.uid(), last: last.trim(), first: ($('#o-new-first').value || '').trim(), badge: ($('#o-new-badge').value || '').trim(), employeeId: ($('#o-new-emp').value || '').trim(), rmsNo: '', assignment: $('#o-new-asg').value, expected: true, inWitness: false, doneManual: null, sentManual: null });
    touch(); setTimeout(() => { const n = $('#o-new-last'); if (n) n.focus(); }, 0);
  }
  // v: 'auto', 'true'/'false' (checkbox lines), or a form option ('' = leave at "Choose an item.")
  const setOverride = (c, id, v) => DM.setOverride(c, id, v);
  const moveGroup = (g, line) => DM.moveGroup(S.cur, g, line);
  const groupList = g => DM.groupList(S.cur, g);

  const ACT = {
    home: () => { S.view = 'case'; S.sel = null; render(); },
    view: el => { if (el.dataset.v === 'out') { flush(); refreshCases(); } S.view = el.dataset.v === 'out' ? 'out' : 'case'; render(); },
    close: () => close(),
    outTile: el => { S.outTile = el.dataset.v; render(); },
    outScope: el => { S.outScope = el.dataset.v; render(); },
    outGroup: el => { S.outGroup = el.dataset.v; LS.set('outGroup', S.outGroup); render(); },
    outMore: el => { S.outMore[el.dataset.id] = !S.outMore[el.dataset.id]; render(); },
    outOpen: el => openOutstanding(el),
    retrySave: () => { S.dirty = true; flush(); },
    openCase: el => openCase(el.dataset.id),
    tab: el => { S.tab = el.dataset.t; render(); },
    filter: el => { S.filter = el.dataset.v; S.tab = 'checklist'; render(); },
    import: () => importMenu(),
    addItem: el => addItemModal(el.dataset.line || (S.sel && S.sel.t === 'line' ? S.sel.id : null)),
    generate: () => generateModal(),
    toggleLine: el => { const id = el.dataset.id; const r = D.computeLine(S.cur, id); const cur = S.open[id] !== undefined ? S.open[id] : r.total > 0; S.open[id] = !cur; render(); },
    selLine: el => { S.sel = { t: 'line', id: el.dataset.id }; render(); },
    selItem: el => { S.sel = { t: 'item', id: el.dataset.id }; render(); },
    selGroup: el => { S.sel = { t: 'group', g: el.dataset.g }; render(); },
    selGroupOf: el => { const it = findItem(el.dataset.id); if (it) { S.sel = { t: 'group', g: it.group }; render(); } },
    groupBy: el => { S.groupBy = el.dataset.v; LS.set('groupBy', S.groupBy); S.tab = 'checklist'; render(); },
    toggleBucket: el => { const id = el.dataset.id; S.openB[id] = !(S.openB[id] !== undefined ? S.openB[id] : true); render(); },
    showBucket: el => { S.groupBy = 'location'; LS.set('groupBy', 'location'); S.tab = 'checklist'; BUCKETS.forEach(b => { S.openB[b[0]] = b[0] === el.dataset.id; }); render(); },
    toggleGroup: el => { S.openG[el.dataset.g] = !S.openG[el.dataset.g]; render(); },
    closeSel: () => { S.sel = null; render(); },
    goItem: el => { const it = findItem(el.dataset.id); if (!it) return; S.view = 'case'; S.tab = 'checklist'; S.filter = 'all'; S.q = ''; S.open[it.line] = true; if (it.group) S.openG[it.group] = true; S.sel = { t: 'item', id: it.id }; render(); const r = ROOT.querySelector(`.it[data-id="${it.id}"]`); if (r) r.scrollIntoView({ block: 'center' }); },
    setCls: el => { const it = findItem(S.sel.id); if (!it) return; it.cls = el.dataset.v; it.locked.cls = true; hist(it, `Marked ${CLS.find(x => x[0] === it.cls)[1]}`); touch(); },
    setStatus: el => { const it = findItem(S.sel.id); if (!it) return; if (setStatus(S.cur, it, el.dataset.v, today(), 'manual')) { it.locked.status = true; touch(); } },
    delItem: async el => { const it = findItem(el.dataset.id); if (!it || !(await ask(`Delete “${esc(displayName(S.cur, it))}”?${Array.isArray(it.origins) && it.origins.length ? ' VIPER will not offer it again (History tab can undo that).' : ''}`, { danger: true, okText: 'Delete' }))) return; DM.forgetItem(S.cur, it); S.cur.items = S.cur.items.filter(i => i !== it); S.sel = null; viperRefresh(); touch(); },
    viperReview: (el, e) => { if (e && e.preventDefault) e.preventDefault(); viperReview(); },
    viperUndecline: async () => { if (!(await ask('Offer every declined VIPER record again in the next review?', { okText: 'Offer again' }))) return; DM.undecline(S.cur); viperRefresh(); touch(); },
    witnessList: el => makeWitnessList(findItem(el.dataset.id), el.dataset.mode === 'open' ? 'open' : 'case'),
    showOrigin: el => {
      const it = findItem(el.dataset.id), o = it && (it.origins || [])[+el.dataset.i];
      if (!o || !CTX || typeof CTX.showOrigin !== 'function') return;
      flush(); close();
      try { CTX.showOrigin(Object.assign({}, o)); } catch (x) { console.error(x); }
    },
    setOv: el => {
      setOverride(S.cur, S.sel.id, el.dataset.v);
      touch();
    },
    quickAdd: () => quickAdd(),
    gCls: el => { groupList(S.sel.g).forEach(i => { i.cls = el.dataset.v; i.locked.cls = true; }); touch(); },
    gStatus: el => { groupList(S.sel.g).forEach(i => { if (setStatus(S.cur, i, el.dataset.v, today(), 'set for group')) i.locked.status = true; }); touch(); },
    ungroup: () => { groupList(S.sel.g).forEach(i => { i.group = null; }); S.sel = null; touch(); },
    rmDef: el => { S.cur.defendants.splice(+el.dataset.i, 1); touch(); },
    rmVic: el => { S.cur.victims.splice(+el.dataset.i, 1); touch(); },
    checkDone: el => { markChecked(S.cur, el.dataset.k); touch(); },
    checkNA: (el, e) => { if (e && e.preventDefault) e.preventDefault(); DM.setCheckNA(S.cur, el.dataset.k, !!el.dataset.v); touch(); },
    // filing (v1.1.0)
    filEdit: (el, e) => { if (e && e.preventDefault) e.preventDefault(); S.filOpen = !(S.filOpen != null ? S.filOpen : !filingSet(S.cur)); render(); },
    reqSet: (el, e) => { if (e && e.preventDefault) e.preventDefault(); DM.setReq(S.cur, el.dataset.id, el.dataset.v); touch(); },
    mailDA: () => mailModal('da'),
    mailDispatch: () => mailModal('dispatch'),
    unNotify: (el, e) => { if (e && e.preventDefault) e.preventDefault(); S.cur.filing.notified = null; touch(); },
    jeffcoForm: () => jeffcoFormModal(),
    contacts: (el, e) => { if (e && e.preventDefault) e.preventDefault(); contactsModal(); },
    // a Laserfiche file renamed after it went to the Portal: fold the Portal entry into it
    sameFile: el => {
      const c = S.cur, it = findItem(el.dataset.id), p = findItem(el.dataset.p); if (!it || !p) return;
      const d = p.dates.discovered || today();
      it.loc.portal = true; it.meta.portalFile = p.meta.portalFile || p.name;
      it.proof = (it.proof || []).concat(p.proof || []);
      setStatus(c, it, 'discovered', d, `same file as “${displayName(c, p)}” on the DA Portal (renamed in Laserfiche)`);
      it.dates.discovered = d; it.locked.status = true;
      c.items = c.items.filter(x => x !== p);
      touch();
    },
    rmsResolve: (el, e) => { if (e && e.preventDefault) e.preventDefault(); const c = S.cur; if (el.dataset.v) c.rmsResolved[el.dataset.n] = el.dataset.v; else delete c.rmsResolved[el.dataset.n]; touch(); },
    caseStatus: el => { S.cur.status = el.dataset.v; touch(); },
    delOfficer: async el => { const o = S.cur.officers.find(x => x.id === el.dataset.id); if (!o || !(await ask(`Remove ${esc(officerName(o))} from the roster?`, { danger: true, okText: 'Remove' }))) return; S.cur.officers = S.cur.officers.filter(x => x !== o); S.cur.items.forEach(i => { if (i.officer === o.id) i.officer = null; }); touch(); },
    addOfficer: () => addOfficer(),
    showSubs: () => { S.showSubs = !S.showSubs; render(); },
    showCats: () => { S.tab = 'checklist'; S.sel = null; render(); },
    catSet: el => { const it = findItem(el.dataset.id); if (it) { setItemLine(S.cur, it, el.dataset.l); touch(); } },
    setInt: el => { const it = findItem(S.sel.id); if (it && it.line !== el.dataset.v) { setItemLine(S.cur, it, el.dataset.v); touch(); } },
    gInt: el => { moveGroup(S.sel.g, el.dataset.v); S.open[el.dataset.v] = true; touch(); },
    srcOpen: el => openSource(el.dataset.id, false),
    srcSave: el => openSource(el.dataset.id, true),
    attach: el => attachSource(el.dataset.id),
  };

  function bindRoot() {
  ROOT.addEventListener('click', e => {
    if (e.target.closest('#modal-root')) return;
    const el = e.target.closest('[data-act]'); if (!el) return;
    const fn = ACT[el.dataset.act]; if (!fn) return;
    if (el.tagName === 'A' || e.target.closest('a[href="#"]')) e.preventDefault();
    fn(el, e);
  });

  ROOT.addEventListener('input', e => {
    if (e.target.closest('#modal-root')) return;
    const t = e.target, c = S.cur;
    if (t.id === 'f-outq') { S.outQ = t.value; render(); return; }
    if (!c) return;
    if (t.id === 'f-q') { S.q = t.value; render(); return; }
    if (t.dataset.cf) { c[t.dataset.cf] = t.value; touch(false); return; }
    if (t.dataset.if === 'name' || t.dataset.if === 'notes') { const it = findItem(S.sel && S.sel.id); if (it) { it[t.dataset.if] = t.value; if (t.dataset.if === 'name') it.locked.name = true; touch(false); } return; }
    if (t.dataset.lf === 'other') { const ov = c.lineOverrides[S.sel.id]; if (ov) { ov.text = t.value; touch(false); } return; }
    if (t.dataset.of && t.type === 'text') { const o = c.officers.find(x => x.id === t.dataset.id); if (o) { o[t.dataset.of] = t.value; touch(false); } }
  });

  ROOT.addEventListener('change', e => {
    if (e.target.closest('#modal-root')) return;
    const t = e.target, c = S.cur;
    if (t.id === 'file-import') { const fs = [...t.files]; t.value = ''; startImport(fs); return; }
    if (t.id === 'f-hideEmpty') { S.hideEmpty = t.checked; LS.set('hideEmpty', S.hideEmpty); render(); return; }
    if (!c) return;
    if (t.id === 'f-def-new') { addDefendant(); return; }
    if (t.id === 'f-vic-new') { addVictim(); return; }
    if (t.dataset.rmshigh) { c.checks.rms = Object.assign({}, c.checks.rms, { highest: t.value === '' ? 0 : Math.max(0, Math.min(999, parseInt(t.value, 10) || 0)) }); touch(); return; }
    if (t.dataset.cf) { render(); return; }
    if (t.dataset.fl) { DM.setFiling(c, t.dataset.fl, t.type === 'checkbox' ? t.checked : t.value); touch(); return; }
    if (t.dataset.fdob != null) { DM.setPerson(c, t.dataset.fdob, 'dob', t.value); touch(); return; }
    if (t.dataset.fschool != null) { DM.setPerson(c, t.dataset.fschool, 'school', t.value); touch(); return; }
    const it = S.sel && S.sel.t === 'item' ? findItem(S.sel.id) : null;
    if (t.dataset.also && S.sel) { const list = it ? [it] : S.sel.t === 'group' ? groupList(S.sel.g) : []; if (list.length) { setAlso(list, t.dataset.also, t.checked); touch(); } return; }
    if (t.dataset.if && it) {
      const f = t.dataset.if;
      if (f === 'line') { const from = it.line; it.line = t.value; it.locked.line = true; it.catOk = true; hist(it, `Moved: ${LINES[from] ? LINES[from].label : from} → ${LINES[it.line].label}`); S.open[it.line] = true; }
      else if (f === 'date') { it.locked.date = true; if (t.value) it.dates[it.status] = t.value; else delete it.dates[it.status]; }
      else if (f.startsWith('loc:')) it.loc[f.slice(4)] = t.checked;
      else if (f === 'officer') it.officer = t.value || null;
      touch(); return;
    }
    if (t.dataset.gf === 'line' && S.sel && S.sel.t === 'group' && t.value) { moveGroup(S.sel.g, t.value); S.open[t.value] = true; touch(); return; }
    if (t.dataset.of) {
      const o = c.officers.find(x => x.id === t.dataset.id); if (!o) return;
      const f = t.dataset.of;
      if (t.type === 'checkbox') o[f] = t.checked;
      else if (f === 'doneManual' || f === 'sentManual') o[f] = t.value === '' ? null : t.value === 'yes';
      else o[f] = t.value;
      touch();
    }
  });

  // Keys reach the host from inside the shadow root; the case page never sees them while the tracker is open.
  HOST.addEventListener('keydown', e => {
    e.stopPropagation();
    if (document.querySelector('.viper-confirm-backdrop')) return;   // the page's confirm dialog owns the keyboard
    const a = ROOT.activeElement; const typing = a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
    if (e.key === 'Escape') { e.preventDefault(); if (M) closeModal(); else if (S.sel) { S.sel = null; render(); } else close(); return; }
    if (M) {
      if (e.key === 'Enter' && a && a.tagName === 'INPUT' && a.type === 'text' && M.enter) { e.preventDefault(); M.enter(); }
      return;
    }
    if (e.key === 'Enter' && a) {
      if (a.id === 'f-def-new') { e.preventDefault(); addDefendant(); return; }
      if (a.id === 'f-vic-new') { e.preventDefault(); addVictim(); return; }
      if (a.id === 'd-quick') { e.preventDefault(); quickAdd(); return; }
      if (a.id && a.id.startsWith('o-new-')) { e.preventDefault(); addOfficer(); return; }
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || S.view !== 'case' || !S.cur) return;
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); ACT.addItem({ dataset: {} }); }
    else if (e.key === 'i' || e.key === 'I') { e.preventDefault(); importMenu(); }
    else if (e.key === '/') { e.preventDefault(); if (S.tab !== 'checklist') { S.tab = 'checklist'; render(); } const q = $('#f-q'); if (q) q.focus(); }
  });

  // drag & drop (onto the tracker; the Intake card has its own drop zone that calls DTApp.importFiles)
  let dragDepth = 0;
  const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  HOST.addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); e.stopPropagation(); dragDepth++; if (S.view === 'case' && S.cur) $('#drop').classList.add('on'); });
  HOST.addEventListener('dragleave', e => { e.stopPropagation(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop').classList.remove('on'); });
  HOST.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); e.stopPropagation(); } });
  HOST.addEventListener('drop', e => {
    e.preventDefault(); e.stopPropagation(); dragDepth = 0; $('#drop').classList.remove('on');
    const files = [...(e.dataTransfer ? e.dataTransfer.files : [])]; if (!files.length || M) return;
    if (S.cur) { S.view = 'case'; startImport(files); }
  });
  }

  // ------------------------------------------------------------------ V.I.P.E.R. overlay
  const DROP_TEXT = 'Prosecution Report PDF · Evidence.com CSV · Laserfiche CSV · DA Portal email or attachment-list PDF · Qtel PE List PDF';
  function build() {
    HOST = document.createElement('div');
    HOST.id = 'viperDiscoveryTracker';
    HOST.className = 'dt-host';
    HOST.style.cssText = 'position:fixed;inset:0;z-index:9500;display:none;';
    ROOT = HOST.attachShadow({ mode: 'open' });
    ROOT.innerHTML = `<link rel="stylesheet" href="modules/discovery-tracker/dt.css">
      <div class="dt-root" tabindex="-1" role="dialog" aria-modal="true" aria-label="Discovery Tracker">
        <div id="app"><div class="boot">Loading Discovery Tracker…</div></div>
        <div id="modal-root"></div>
        <div id="toasts" aria-live="polite"></div>
        <div id="drop" class="drop"><div class="drop-inner"><div class="drop-icon">⇪</div><div>Drop exports to import</div><div class="muted">${esc(DROP_TEXT)}</div></div></div>
        <input type="file" id="file-import" multiple accept=".csv,.txt,.tsv,.pdf,.eml,.htm,.html" hidden>
      </div>`;
    document.body.appendChild(HOST);
    bindRoot();
    bindModalRoot();
  }
  function syncTheme() { if (HOST) HOST.setAttribute('data-theme', document.body.classList.contains('light-mode') ? 'light' : 'dark'); }
  // The tracker fills the content area: V.I.P.E.R.'s left menu stays visible and usable, and its
  // show / hide button (#viperSidebarToggle, which floats above everything) keeps working. The
  // top bar is padded so that button never covers the tracker's title.
  let boundsObs = null;
  const sidebarEl = () => document.getElementById('appSidebar') || document.querySelector('.w-64.glass-card');
  function syncBounds() {
    if (!HOST) return;
    // CSS pixels of <body> throughout (the sidebar, its button and this host all sit in the same zoomed body),
    // so no getBoundingClientRect: in a zoomed body that reports a different scale.
    const sb = sidebarEl();
    const left = sb && sb.offsetWidth > 0 ? sb.offsetLeft + sb.offsetWidth : 0;
    HOST.style.left = left + 'px';
    let pad = 0;
    const tg = document.getElementById('viperSidebarToggle');
    if (tg) {
      const cs = getComputedStyle(tg);
      const tl = parseFloat(cs.left), tt = parseFloat(cs.top);
      if (cs.display !== 'none' && cs.position === 'fixed' && isFinite(tl) && isFinite(tt) && tt < 52) {
        const tr = tl + tg.offsetWidth;
        if (tr > left) pad = Math.ceil(tr - left) + 12;
      }
    }
    if (pad) HOST.style.setProperty('--dt-lpad', pad + 'px'); else HOST.style.removeProperty('--dt-lpad');
    HOST.style.setProperty('--dt-h', HOST.clientHeight + 'px');
    HOST.style.setProperty('--dt-w', HOST.clientWidth + 'px');
  }
  function watchBounds(on) {
    if (boundsObs) { boundsObs.forEach(f => f()); boundsObs = null; }
    if (!on) return;
    const offs = [];
    const onResize = () => syncBounds();
    window.addEventListener('resize', onResize); offs.push(() => window.removeEventListener('resize', onResize));
    // The menu and its button animate; measure again when they settle.
    const onEnd = e => { const t = e.target; if (t && (t.id === 'viperSidebarToggle' || t === sidebarEl())) syncBounds(); };
    document.addEventListener('transitionend', onEnd, true); offs.push(() => document.removeEventListener('transitionend', onEnd, true));
    const sb = sidebarEl();
    if (sb && typeof ResizeObserver === 'function') { const ro = new ResizeObserver(onResize); ro.observe(sb); offs.push(() => ro.disconnect()); }
    if (typeof MutationObserver === 'function') {
      // Collapse / expand is a body class; the sidebar animates its width, so sync again when that ends.
      const mo = new MutationObserver(() => { syncBounds(); setTimeout(syncBounds, 300); });
      mo.observe(document.body, { attributes: true, attributeFilter: ['class'] }); offs.push(() => mo.disconnect());
    }
    boundsObs = offs;
    syncBounds();
  }
  // Every case with a tracker, for the Outstanding view. Other cases are read-only copies.
  function refreshCases() {
    let list = [];
    try { list = (CTX && typeof CTX.listCases === 'function' ? CTX.listCases() : []) || []; } catch (e) { console.warn(e); }
    const cur = S.cur;
    S.cases = list.filter(c => c && (!cur || c.id !== cur.id)).map(c => { try { return migrate(c); } catch (e) { return null; } }).filter(Boolean);
    if (cur) S.cases.push(cur);
    outCache = new WeakMap();
  }
  // ctx: { caseId, caseNumber, ensure() → case (creates it), save(c), listCases(), gotoCase(caseNumber),
  //        audit(ev, data), confirm(html, opts), api(req), onClose(),
  //        viperData() → dt-links snapshot of the case's other tabs (optional), showOrigin(origin) (optional) }
  function open(ctx, opts) {
    if (!D || !DM) throw new Error('Discovery Tracker failed to load');
    if (!HOST) build();
    if (CTX && CTX.caseId !== ctx.caseId) { if (S.dirty) flush(); S.cur = null; }
    CTX = ctx;
    const c = ctx.ensure();
    if (!c) throw new Error('No case is open');
    if (S.cur !== c) {
      S.cur = c; S.sel = null; S.open = {}; S.openG = {}; S.tab = 'checklist'; S.q = ''; S.filter = 'all';
      S.dirty = false; S.saveErr = ''; S.lastSaved = null;
    }
    S.view = opts && opts.view === 'out' ? 'out' : 'case';
    refreshCases();
    viperRefresh();
    // opened from a VIPER page's discovery chip: show that item
    const want = opts && opts.item ? findItem(opts.item) : null;
    if (want) { S.view = 'case'; S.tab = 'checklist'; S.filter = 'all'; S.q = ''; S.open[want.line] = true; if (want.group) S.openG[want.group] = true; S.sel = { t: 'item', id: want.id }; }
    S.ready = true;
    syncTheme();
    HOST.style.display = 'block';
    watchBounds(true);
    document.documentElement.classList.add('dt-open');
    render();
    const r = ROOT.querySelector('.dt-root'); if (r) r.focus({ preventScroll: true });
    if (want) { const row = ROOT.querySelector(`.it[data-id="${want.id}"]`); if (row) row.scrollIntoView({ block: 'center' }); }
    if (opts && opts.review && S.vdiff && S.vdiff.pending) viperReview();
    return true;
  }
  function close() {
    if (!HOST || HOST.style.display === 'none') return;
    if (S.dirty) flush();
    M = null; drawModal();
    HOST.style.display = 'none';
    watchBounds(false);
    document.documentElement.classList.remove('dt-open');
    const cb = CTX && CTX.onClose; if (typeof cb === 'function') { try { cb(); } catch (e) { console.error(e); } }
  }
  const isOpen = () => !!HOST && HOST.style.display !== 'none';
  // Files dropped on the Intake card: open the tracker and start the same import review.
  function importFiles(ctx, files) {
    const list = [...(files || [])];
    open(ctx);
    if (list.length) startImport(list);
  }
  window.DTApp = { open, close, isOpen, importFiles, _test: { S, Sources, render, importReview, startImport, compareModal, applyImport, parseFile, generateDocs, migrate, prosReportModal, mailModal, contactsModal, jeffcoFormModal, filingBox, viperReview, viperRefresh, makeWitnessList, getModal: () => M } };
})();
