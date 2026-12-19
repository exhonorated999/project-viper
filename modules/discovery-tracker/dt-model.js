/* Discovery Tracker — case model for VIPER (window.DTModel / module.exports).
 *
 * Pure functions, no DOM, no I/O. The tracking logic is a straight port of the
 * handoff's src/app.js model helpers (migrate, newItem, hist, setStatus,
 * displayName, addProof, applyImport, mergeEcomParts, setOverride, moveGroup,
 * markChecked). The rules themselves live in dt-core.js (window.DT) and the
 * VIPER field mapping in dt-viper-adapter.js (window.ViperDT); both are kept
 * identical to the v1.1.0 pack and are not edited here (the one exception: the
 * names and addresses in DT.DEFAULT_CONTACTS are blank in VIPER's copy).
 *
 * VIPER glue (below the port):
 *   - one tracker case per VIPER case, stored as discoveryTracker_<caseId>;
 *   - create() seeds it from the case (suspects / victims / RMS supplements)
 *     and from anything already typed on the Intake / Discovery checklist;
 *   - toIntake() writes the checklist the Prosecution tab shows and prints;
 *   - fromIntakeEdit() turns a hand edit on that checklist into a line
 *     override, so the tracker and the checklist never disagree.
 *
 * Where app.js shows a toast (the PE List cascade), the functions here take an
 * optional notify(message) callback instead.
 */
(function (root, factory) {
  'use strict';
  const nodeReq = typeof module === 'object' && module && module.exports && typeof require === 'function';
  const D = root.DT || (nodeReq ? require('./dt-core.js') : null);
  const V = root.ViperDT || (nodeReq ? require('./dt-viper-adapter.js') : null);
  const api = factory(D, V, function () {
    if (root.ViperIntakeChecklist) return root.ViperIntakeChecklist;
    if (nodeReq) { try { return require('../prosecution/intake-checklist.js'); } catch (e) { return null; } }
    return null;
  });
  if (nodeReq) module.exports = api;
  root.DTModel = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (D, V, getIC) {
  'use strict';
  if (!D || !V) throw new Error('DTModel needs dt-core.js and dt-viper-adapter.js loaded first');

  const LINES = D.LINES;
  const today = D.todayISO, fmt = D.fmtDate;
  const SHORT = { todo: 'To Do', awaiting: 'Awaiting', stored: 'Stored', discovered: 'Discovered' };
  const SCHEMA = 8;
  const STORE_PREFIX = 'discoveryTracker_';
  const SOURCE_DIR = 'Discovery Imports';
  // Files in one batch are applied in this order so later files see earlier ones
  // (e.g. the Portal confirmation matches the Laserfiche docs imported alongside it).
  // Qtel goes last, so a PE List the Portal shows as sent can be offered as "this is the list that was sent".
  const IMPORT_ORDER = Object.freeze({ lf: 0, ecom: 1, portal: 2, qtel: 3 });

  // ------------------------------------------------------------------ model helpers (port of app.js)
  function migrate(c) {
    c.schema = c.schema || 1;
    c.defendants = c.defendants || []; c.victims = c.victims || []; c.checks = c.checks || {}; c.rmsResolved = c.rmsResolved || {}; c.items = c.items || []; c.officers = c.officers || [];
    c.lineOverrides = c.lineOverrides || {}; c.imports = c.imports || []; c.status = c.status || 'open';
    c.daNotes = c.daNotes || ''; c.agency = c.agency || ''; c.assistAgency = c.assistAgency || ''; c.assistCaseNos = c.assistCaseNos || '';
    c.genPrefs = Object.assign({ forms: ['I'], perDef: false, blankNA: true, pending: true }, c.genPrefs || {});
    c.items.forEach(i => { i.loc = i.loc || {}; i.dates = i.dates || {}; i.locked = i.locked || {}; i.meta = i.meta || {}; i.history = i.history || []; i.cls = i.cls || 'disc'; i.status = i.status || 'todo'; });
    c.officers.forEach(o => { if (o.expected === undefined) o.expected = true; if (o.doneManual === undefined) o.doneManual = null; if (o.sentManual === undefined) o.sentManual = null; });
    // Work product was removed from the tracker. Anything already marked that way stays out of the counts as N/A.
    c.items.forEach(i => {
      if (i.line !== 'wp' && i.cls !== 'wp') return;
      i.cls = 'na'; i.locked.cls = true; if (i.line === 'wp') { i.line = 'other_docs'; i.locked.line = true; }
      hist(i, 'Work product category removed; kept as N/A');
    });
    c.imports.forEach(e => { if (!e.id) e.id = D.uid(); });
    // Re-sort items imported before newer categories existed (never touches items moved by hand).
    c.items.forEach(i => {
      if (i.locked.line) return;
      const src = i.meta.portalFile ? i.meta.portalFile.replace(/\.pdf$/i, '') : i.name;
      if (/^snapshot_\d{4}_/i.test(src) && i.line !== 'mugshots') {
        i.line = 'mugshots'; if (!i.locked.name) i.name = D.prettyName(src);
        hist(i, 'Recognized as a mug shot');
      } else if (i.source === 'ecom' && i.meta.fileType === 'video' && i.line === 'other_digital') {
        i.line = 'video';
        if (i.group) i.group = i.group.replace('|other_digital|', '|video|');
        if (i.groupLabel) i.groupLabel = i.groupLabel.replace(/^Other digital evidence/, 'Video');
      } else if (i.line === 'unsorted') {
        const g = D.categorize(src.replace(/^\d{6,}\s+/, '')); if (g !== 'unsorted') i.line = g;
      } else if (!LINES[i.line]) i.line = 'unsorted';
    });
    // Schema 2, one time only: Physician Statements used to be sorted into Medical records; they are the SBI form.
    if (c.schema < 2) {
      c.items.forEach(i => {
        if (i.locked.line || i.line !== 'med_records') return;
        const src = i.meta.portalFile ? i.meta.portalFile.replace(/\.pdf$/i, '') : i.name;
        if (D.categorize(src.replace(/^\d{6,}\s+/, '')) !== 'sbi') return;
        i.line = 'sbi';
        if (i.group) i.group = i.group.replace('|med_records|', '|sbi|');
        if (i.groupLabel) i.groupLabel = i.groupLabel.replace(/^Medical records/, 'SBI form');
        hist(i, 'Moved: Medical records → SBI form(s) (Physician Statement)');
      });
      c.schema = 2;
    }
    // Schema 3, one time only: N/A became the default for lines with no items.
    if (c.schema < 3) { c.genPrefs.blankNA = true; c.schema = 3; }
    // Schema 4, one time only: Evidence.com's "Owner Badge ID" is the employee ID. The badge number is the RMS number.
    // Moves only 5+ digit numbers on officers with Evidence.com items; anything else was typed by hand and stays.
    if (c.schema < 4) {
      c.officers.forEach(o => {
        if (!o.employeeId && /^\d{5,}$/.test(o.badge || '') && c.items.some(i => i.officer === o.id && i.source === 'ecom')) { o.employeeId = o.badge; o.badge = ''; }
        if (!o.badge && o.rmsNo) o.badge = o.rmsNo;
      });
      c.schema = 4;
    }
    c.officers.forEach(o => { if (o.employeeId === undefined) o.employeeId = ''; });
    // Schema 5, one time only: Other digital evidence gained subcategories.
    if (c.schema < 5) {
      c.items.forEach(i => {
        if (i.locked.line || i.line !== 'other_digital') return;
        let g = D.categorize(i.name.replace(/^\d{6,}\s+/, ''));
        if (!(LINES[g] && LINES[g].into === 'other_digital')) { if (i.source === 'ecom' && i.meta.fileType === 'audio') g = 'audio'; else return; }
        i.line = g;
        if (i.group) i.group = i.group.replace('|other_digital|', '|' + g + '|');
        if (i.groupLabel) i.groupLabel = i.groupLabel.replace(/^Other digital evidence/, LINES[g].label.replace(/\s*\(.*$/, ''));
        hist(i, `Moved: Other digital evidence → ${LINES[g].label}`);
      });
      c.schema = 5;
    }
    // Schema 6, one time only (v1.0.3): Laserfiche/Portal naming rules, the prosecution packet, consents, vehicle
    // impound/towing, and the DA Portal as the only proof a Laserfiche file was sent. Items moved by hand are left alone.
    if (c.schema < 6) {
      const ppl = { defendants: c.defendants, victims: c.victims };
      // Evidence.com's "Unassigned, Unassigned" owner is no one: drop it from the roster
      const ghosts = new Set(c.officers.filter(o => /^unassigned$/i.test(o.last || '')).map(o => o.id));
      if (ghosts.size) { c.officers = c.officers.filter(o => !ghosts.has(o.id)); c.items.forEach(i => { if (ghosts.has(i.officer)) i.officer = null; }); }
      c.items.forEach(i => {
        const src = (i.meta.portalFile || i.name).replace(/\.pdf$/i, '');
        const rest = src.replace(/^\d{6,}[\s_]+/, '');
        if (!i.locked.line) {
          let to = null;
          if (/^rms:aa\d/.test(i.key || '') && i.line === 'reports') to = 'pros_custody';
          else if (String(i.key || '').startsWith('rms:tow') && i.line !== 'vehicle') {
            to = 'vehicle';
            if (!i.locked.name && /^Initial report – /.test(i.name)) i.name = i.name.replace(/^Initial report/, 'Tow report ' + i.key.slice(4).replace(/\.0$/, '').toUpperCase());
          } else if (i.source === 'lf' || i.source === 'portal') {
            const g = D.categorize(rest);
            // interviews only move when the case's names say whose they are
            to = D.INT_LINES.includes(i.line) ? D.personLine(rest, '', ppl) : D.interviewLine(g, rest, '', ppl);
          } else if (i.source === 'ecom' && D.INT_LINES.includes(i.line)) {
            to = D.personLine(i.name, (i.groupLabel || '').replace(/^Interview – /, ''), ppl);
          }
          if (to && to !== i.line && LINES[to]) { hist(i, `Moved: ${LINES[i.line] ? LINES[i.line].label : i.line} → ${LINES[to].label} (updated naming rules)`); i.line = to; }
        }
        if (D.notDiscoverable(rest) && i.cls === 'disc' && !i.locked.cls) { i.cls = 'na'; hist(i, 'Case disposition: Laserfiche only, never discovered → N/A'); }
        // Laserfiche "Uploaded to DA" alone no longer counts: only a Portal import does.
        const onPortal = i.history.some(h => /DA Portal/.test(h.m)) || (i.proof || []).some(p => { const e = c.imports.find(x => x.id === p.imp); return e && e.type === 'portal'; });
        if (i.loc.lf && i.status === 'discovered' && !i.locked.status && i.source === 'lf' && !onPortal) {
          i.status = 'stored'; i.loc.portal = false; delete i.dates.discovered;
          hist(i, 'Laserfiche says Uploaded to DA, but no DA Portal import shows it yet → Stored (the Portal decides)');
        }
      });
      c.schema = 6;
    }
    // Schema 7, one time only (v1.0.6): Laserfiche keys saved before "SUPP DOCS 12345" was stripped. Records drops
    // that suffix when it files a document out of "To Be Worked", so the filed copy came in as a second item.
    // Re-key them, and fold each such duplicate into the older item (it has the history and any manual changes).
    if (c.schema < 7) {
      const byKey = new Map(), drop = new Set();
      c.items.forEach(i => {
        if (!i.key || !i.key.startsWith('lf:')) return;
        const k = D.normKey(i.key);
        const keep = byKey.get(k);
        if (!keep) { if (k !== i.key) i.key = k; byKey.set(k, i); return; }
        mergeDup(keep, i); drop.add(i);
      });
      if (drop.size) c.items = c.items.filter(i => !drop.has(i));
      c.schema = 7;
    }
    // Schema 8, one time only (v1.1.0): Warrant Custody, jail logs and the Jeffco misdemeanor intake form have their own
    // places in the packet ("Warrant Custody" used to be sorted as a search warrant).
    if (c.schema < 8) {
      c.items.forEach(i => {
        if (i.locked.line || i.source === 'ecom') return;
        const src = (i.meta.portalFile || i.name).replace(/\.pdf$/i, '');
        const g = D.categorize(src.replace(/^\d{6,}[\s_]+/, ''));
        if (['pros_custody', 'pros_detention', 'pros_misd_intake'].includes(g) && i.line !== g && !/summons|bond/i.test(src)) {
          hist(i, `Moved: ${LINES[i.line] ? LINES[i.line].label : i.line} → ${LINES[g].label} (filing checklist)`); i.line = g;
        }
      });
      c.schema = 8;
    }
    c.filing = Object.assign({ county: '', type: '', juvenile: false, unit: '', felony: null, evidence: { physical: null, digital: null }, people: {}, req: {}, notified: null, dispatchReq: null, m1: false, fromReport: null }, c.filing || {});
    c.filing.evidence = Object.assign({ physical: null, digital: null }, c.filing.evidence || {});
    // Expected discovery from VIPER modules (SPEC §11): what was declined, links the officer said were wrong, the refresh log,
    // and the court facts from the Prosecution tab.
    const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
    c.viperDeclined = plain(c.viperDeclined) ? c.viperDeclined : {};
    c.viperNoLink = plain(c.viperNoLink) ? c.viperNoLink : {};
    c.viperLog = Array.isArray(c.viperLog) ? c.viperLog : [];
    c.viper = Object.assign({ courtCaseNo: '', daName: '', next: null }, plain(c.viper) ? c.viper : {});
    c.items.forEach(i => { if (i.origins !== undefined && !Array.isArray(i.origins)) delete i.origins; });
    return c;
  }
  // Fold item b (a later copy of the same document) into item a.
  function mergeDup(a, b) {
    const RANK = { todo: 0, awaiting: 1, stored: 2, discovered: 3 };
    Object.keys(b.loc || {}).forEach(k => { if (b.loc[k]) a.loc[k] = true; });
    Object.keys(b.dates || {}).forEach(k => { if (b.dates[k] && (!a.dates[k] || b.dates[k] < a.dates[k])) a.dates[k] = b.dates[k]; });
    if (!a.locked.status && RANK[b.status] > RANK[a.status]) a.status = b.status;
    if (!a.locked.cls && b.locked.cls) { a.cls = b.cls; a.locked.cls = true; }
    if (!a.locked.line && b.locked.line) { a.line = b.line; a.locked.line = true; }
    // b came from the later import, so its Laserfiche/Portal details are the current ones
    a.meta = Object.assign({}, a.meta, b.meta);
    if (!a.locked.name && b.locked.name) { a.name = b.name; a.locked.name = true; }
    else if (!a.locked.name && D.normName(a.name) === D.normName(b.name)) a.name = b.name;
    if (!a.officer && b.officer) a.officer = b.officer;
    if (b.notes && b.notes !== a.notes) a.notes = a.notes ? a.notes + '\n' + b.notes : b.notes;
    a.proof = (a.proof || []).concat((b.proof || []).filter(p => !(a.proof || []).some(x => x.imp === p.imp)));
    a.history = a.history.concat(b.history || []).sort((x, y) => String(x.d).localeCompare(String(y.d))).slice(-59);
    hist(a, 'Merged with a duplicate entry (Laserfiche dropped “SUPP DOCS” when Records filed it)');
  }
  function newItem(p) {
    return {
      id: D.uid(), name: p.name || 'Untitled', line: p.line || 'unsorted', cls: p.cls || 'disc',
      status: p.status || 'todo', dates: p.dates || {}, loc: p.loc || {}, source: p.source || 'manual', key: p.key || null,
      group: p.group || null, groupLabel: p.groupLabel || '', officer: p.officer || null, meta: p.meta || {}, notes: p.notes || '',
      locked: {}, history: [], created: new Date().toISOString(),
    };
  }
  function hist(it, m, d) { it.history.push({ d: d || today(), m }); if (it.history.length > 60) it.history.shift(); }
  // notify(message) replaces app.js's toast for the PE List cascade.
  function setStatus(c, it, st, date, why, notify) {
    if (it.status === st) return false;
    const from = it.status; it.status = st;
    if (!it.dates[st]) it.dates[st] = date || today();
    hist(it, `${SHORT[from]} → ${SHORT[st]}${why ? ' · ' + why : ''}`, date);
    if (st === 'discovered' && it.line === 'pe_list' && (it.meta.barcodes || []).length) {
      const set = new Set(it.meta.barcodes.map(b => 'qtel:' + b)); let n = 0;
      c.items.forEach(x => {
        if (set.has(x.key) && x.status !== 'discovered') {
          const f = x.status; x.status = 'discovered'; x.dates.discovered = x.dates.discovered || it.dates.discovered; x.loc.portal = true;
          hist(x, `${SHORT[f]} → Discovered · on PE List sent to DA`, it.dates.discovered); n++;
        }
      });
      if (n && typeof notify === 'function') notify(`${n} property item${n > 1 ? 's' : ''} marked Discovered via the PE List`);
    }
    return true;
  }
  const caseDigits = c => D.digits(c.caseNo);
  function displayName(c, it) {
    const cd = caseDigits(c);
    let n = it.name || '';
    if (cd && n.startsWith(c.caseNo + ' ')) n = n.slice(c.caseNo.length + 1);
    else if (cd && n.startsWith(cd + ' ')) n = n.slice(cd.length + 1);
    return n;
  }
  function addProof(it, entry, rec) {
    if (rec.status !== 'discovered') return;
    it.proof = it.proof || [];
    if (it.proof.some(p => p.imp === entry.id)) return;
    it.proof.push({ imp: entry.id, date: rec.date || '' });
  }
  function mergeEcomParts(list) {
    const parts = list.filter(p => !p.error && p.type === 'ecom');
    parts.forEach(p => { const m = /\((\d+)\s*-\s*(\d+)\)/.exec(p.fileName || ''); p.range = m ? [+m[1], +m[2]] : null; });
    let merged = parts;
    if (parts.length > 1 && parts.every(p => p.range)) {
      parts.sort((a, b) => a.range[0] - b.range[0]);
      const first = parts[0], seen = new Set();
      const all = { ...first, records: [], fileName: parts.map(p => p.fileName).join(' + '), srcFiles: parts.flatMap(p => p.srcFiles || []), label: `Evidence.com export (${parts.length} parts)`, range: [first.range[0], parts[parts.length - 1].range[1]] };
      parts.forEach(p => p.records.forEach(r => { if (!seen.has(r.key)) { seen.add(r.key); all.records.push(r); } }));
      all.hasTo = parts.every(p => p.hasTo); all.hasOn = parts.some(p => p.hasOn);
      all.gap = parts.some((p, k) => k && p.range[0] !== parts[k - 1].range[1] + 1);
      merged = [all];
    }
    merged.forEach(p => { p.partial = !!p.range && (p.range[0] > 1 || !!p.gap); });
    return list.filter(p => !parts.includes(p)).concat(merged);
  }
  const byImportOrder = (a, b) => (IMPORT_ORDER[a.type] ?? 9) - (IMPORT_ORDER[b.type] ?? 9);

  /* R = { p: parsed file, diff: D.diffImport(c, p), skipLines: {lineId: true}, skipUpd: Set of records,
   *       files: [source records], peTrack, peUploaded, peSentAs, notify } */
  function applyImport(c, R) {
    const p = R.p, d = R.diff, now = today(); let nNew = 0, nUpd = 0;
    const skipLines = R.skipLines || {}, skipUpd = R.skipUpd || new Set();
    const q = p.type === 'qtel' ? D.qtelCompare(c, p) : null;   // before anything below changes the case
    const entry = { id: D.uid(), date: new Date().toISOString(), type: p.type, label: p.label, file: p.fileName, records: p.records.length, files: R.files || [] };
    const offFor = o => {
      if (!o || !o.last) return null;
      // prefer an exact first-name match, then any that can be the same person (Rob/Robert, Bill/William)
      const cands = c.officers.filter(x => D.sameOfficer(x, o));
      let off = cands.find(x => String(x.first || '').toLowerCase() === String(o.first || '').toLowerCase()) || cands[0];
      if (!off) {
        off = { id: D.uid(), last: o.last, first: o.first || '', badge: o.rmsNo || '', employeeId: o.employeeId || '', rmsNo: o.rmsNo || '', assignment: o.rank || '', expected: true, inWitness: false, doneManual: null, sentManual: null };
        c.officers.push(off);
      } else {
        if (!off.badge && o.rmsNo) off.badge = o.rmsNo;
        if (!off.employeeId && o.employeeId) off.employeeId = o.employeeId;
        if (!off.rmsNo && o.rmsNo) off.rmsNo = o.rmsNo;
        if (!off.assignment && o.rank) off.assignment = o.rank;
        if ((o.first || '').length > (off.first || '').length && !/\./.test(o.first)) off.first = o.first;
        if (/\./.test(off.first || '') && o.first && !/\./.test(o.first)) off.first = o.first;
      }
      return off;
    };
    for (const ch of d.changes) {
      const r = ch.rec;
      if (ch.kind === 'new') {
        if (skipLines[r.line]) continue;
        const it = newItem({ name: r.name, line: r.line, cls: r.cls, source: r.source, key: r.key, group: r.group, groupLabel: r.groupLabel, loc: Object.assign({}, r.loc), meta: Object.assign({}, r.meta), status: r.status });
        if (r.cls === 'na') { it.locked.cls = true; hist(it, r.gone ? `Evidence.com status “${r.meta.ecomStatus}” → N/A` : 'Not discoverable (kept for reference) → N/A', now); }
        if (r.catOk) { it.catOk = true; it.locked.line = true; }
        // a later file of an interview that was moved by hand follows the rest of its group
        const sib = r.group && D.INT_LINES.includes(r.line) ? c.items.find(x => x.group === r.group && x.locked.line && D.INT_LINES.includes(x.line)) : null;
        if (sib) { it.line = sib.line; it.locked.line = true; }
        addProof(it, entry, r);
        if (r.storedDate) it.dates.stored = r.storedDate;
        if (r.status === 'discovered') it.dates.discovered = r.date || now;
        if (r.status === 'awaiting') it.dates.awaiting = now;
        if (r.status === 'stored' && !it.dates.stored) it.dates.stored = now;
        const off = offFor(r.officer); if (off) it.officer = off.id;
        hist(it, `Imported from ${p.label} (${SHORT[r.status]})`, now);
        c.items.push(it); nNew++;
      } else {
        const it = ch.item;
        if (skipUpd.has(r)) continue;
        // an item VIPER expected, now found in this file: the file owns it from here on (the VIPER link stays)
        if (ch.linked) {
          hist(it, `Found in ${p.label}: ${r.name}`, now);
          it.source = r.source || p.type;
          if (!it.group && r.group) { it.group = r.group; it.groupLabel = r.groupLabel || ''; }
        }
        if (ch.status) setStatus(c, it, ch.status.to, r.date || now, p.label, R.notify);
        ch.loc.forEach(k => { it.loc[k] = true; });
        if (ch.attachKey) it.key = r.key;
        if (r.gone && it.cls === 'disc' && !it.locked.cls) { it.cls = 'na'; hist(it, `Evidence.com status “${r.meta.ecomStatus}” → N/A`, now); nUpd++; }
        Object.assign(it.meta, r.meta);
        const off = offFor(r.officer); if (off && !it.officer) it.officer = off.id;
        if (ch.status || ch.loc.length || ch.attachKey) nUpd++;
      }
    }
    p.records.forEach(r => offFor(r.officer));
    (d.dates || []).forEach(m => {
      if (skipUpd.has(m.rec)) return;
      hist(m.item, `Discovered date ${fmt(m.item.dates.discovered)} → ${fmt(m.rec.date)} · Evidence.com Shared On`, m.rec.date);
      m.item.dates.discovered = m.rec.date; nUpd++;
    });
    if (p.type === 'ecom') (d.matched || []).forEach(m => { ['sharedTo', 'sharedOn'].forEach(k => { if (m.rec.meta[k]) m.item.meta[k] = m.rec.meta[k]; }); });
    // Laserfiche fields can change with nothing else changing (Records flips "Uploaded to DA" No → Yes):
    // diffImport counts those files as unchanged, so refresh them on every matched file
    if (p.type === 'lf') (d.matched || []).forEach(m => {
      if (skipUpd.has(m.rec)) return;
      const was = String(m.item.meta.lfUploaded || ''), now2 = String(m.rec.meta.lfUploaded || '');
      if (was !== now2) { hist(m.item, `Laserfiche “Uploaded to DA” ${was || '—'} → ${now2 || '—'}`, now); nUpd++; }
      // matched an older key that still had the "To Be Worked" SUPP DOCS suffix: take the filed name and key
      if (m.item.key !== m.rec.key && D.normKey(m.item.key) === m.rec.key) {
        m.item.key = m.rec.key;
        if (!m.item.locked.name && m.item.name !== m.rec.name) { hist(m.item, `Renamed in Laserfiche: “${m.item.name}” → “${m.rec.name}”`, now); m.item.name = m.rec.name; }
      }
      ['lfUploaded', 'lfPath', 'pages'].forEach(k => { m.item.meta[k] = m.rec.meta[k]; });
    });
    (d.matched || []).forEach(m => { if (!skipUpd.has(m.rec)) addProof(m.item, entry, m.rec); });
    if (q && p.records.length) {
      const printed = fmt(p.printed || now);
      // details that changed in Qtel since the item was imported (a name edited by hand is kept)
      q.changed.forEach(x => {
        const it = x.item, old = it.meta.desc != null ? it.meta.desc : it.name;
        hist(it, 'Changed in Qtel: ' + x.diffs.map(f => `${f.label} “${f.from}” → “${f.to}”`).join('; '), now);
        if (String(it.name).trim().toUpperCase() === String(old).trim().toUpperCase()) it.name = x.rec.name;
        Object.assign(it.meta, x.rec.meta); nUpd++;
      });
      const keys = new Map(p.records.map(r => [r.key, r]));
      c.items.forEach(it => {
        if (!it.key || !it.key.startsWith('qtel:')) return;
        const r = keys.get(it.key);
        if (r && it.meta.desc == null) it.meta.desc = r.meta.desc;
        if (r && r.meta.qty) it.meta.qty = r.meta.qty;   // clears a print time an older import stuck on the last row
        // never sent, and gone from Qtel: nothing left to send
        if (!r && it.cls === 'disc' && it.status !== 'discovered') { it.cls = 'na'; hist(it, `No longer on the Qtel list printed ${printed} → N/A`, now); nUpd++; }
      });
      c.checks.qtel = { date: now };
      const barcodes = p.records.map(r => r.meta.barcode);
      // "This is the list the Portal shows as sent": its items become the starting point, dated when the Portal got it.
      // matched by Portal file name: the review's preview and the real apply give new items different ids
      const sentAs = R.peSentAs && c.items.find(i => i.line === 'pe_list' && D.normName(i.meta.portalFile || i.name) === R.peSentAs);
      if (sentAs) {
        const d = sentAs.dates.discovered || now;
        sentAs.meta.barcodes = [...new Set((sentAs.meta.barcodes || []).concat(barcodes))];
        if (p.printed) sentAs.meta.qtelPrinted = p.printed;
        hist(sentAs, `Matched to the Qtel list printed ${printed} (${barcodes.length} items)`, now);
        const set = new Set(barcodes.map(b => 'qtel:' + b));
        c.items.forEach(x => {
          if (!set.has(x.key) || x.status === 'discovered') return;
          const f = x.status; x.status = 'discovered'; x.dates.discovered = d; x.loc.portal = true; x.cls = 'disc';
          hist(x, `${SHORT[f]} → Discovered · on the PE List sent to the DA ${fmt(d)}`, now); nUpd++;
        });
        q.unsent.forEach(x => { x.cls = 'na'; hist(x, `Replaced by the PE List sent ${fmt(d)} → N/A`, now); });
        c.imports.push(Object.assign(entry, { added: nNew, updated: nUpd }));
        return { nNew, nUpd, entry };
      }
      const track = R.peTrack !== undefined ? R.peTrack : q.verdict === 'first' || q.verdict === 'upload';
      const key = 'qtel-list:' + (p.printed || now) + ':' + D.digits(p.caseNo);
      let list = c.items.find(i => i.key === key);
      if (!list) {
        list = newItem({ name: `Property Evidence List (Qtel) — printed ${printed}`, line: 'pe_list', source: 'qtel', key, status: 'stored', cls: track ? 'disc' : 'na', loc: { qtel: true }, meta: { barcodes } });
        list.dates.stored = p.printed || now; hist(list, `Imported from ${p.fileName}`, now); c.items.push(list); nNew++;
      } else { list.meta.barcodes = [...new Set((list.meta.barcodes || []).concat(barcodes))]; if (track) list.cls = 'disc'; }
      if (!track && !R.peUploaded) hist(list, q.verdict === 'same' || q.verdict === 'removed' ? 'Compared with what was already sent: no upload needed → N/A' : 'Not tracked for upload → N/A', now);
      if (track || R.peUploaded) q.unsent.filter(x => x !== list).forEach(x => { x.cls = 'na'; hist(x, `Replaced by the PE List printed ${printed} → N/A`, now); nUpd++; });
      if (R.peUploaded) { list.cls = 'disc'; list.loc.portal = true; setStatus(c, list, 'discovered', now, 'PE List uploaded to Portal', R.notify); }
    }
    c.imports.push(Object.assign(entry, { added: nNew, updated: nUpd }));
    return { nNew, nUpd, entry };
  }
  // v: 'auto', 'true'/'false' (checkbox lines), or a form option ('' = leave at "Choose an item.")
  function setOverride(c, id, v) {
    const prev = c.lineOverrides[id] || {};
    if (v === 'auto') delete c.lineOverrides[id];
    else c.lineOverrides[id] = { value: LINES[id].type === 'check' ? v === 'true' : v, text: prev.text || '' };
  }
  function groupList(c, g) { return c.items.filter(i => i.group === g); }
  function moveGroup(c, g, line) {
    groupList(c, g).forEach(i => { if (i.line !== line) hist(i, `Moved: ${LINES[i.line] ? LINES[i.line].label : i.line} → ${LINES[line].label}`); i.line = line; i.locked.line = true; i.catOk = true; });
  }
  // rmsHighest: the "Highest supplement # in RMS" box (app.js reads it from the DOM; here the caller passes it).
  function markChecked(c, k, rmsHighest) {
    c.checks[k] = Object.assign({}, c.checks[k], { date: today() });
    if (k === 'rms' && rmsHighest !== undefined && rmsHighest !== null && rmsHighest !== '') c.checks.rms.highest = Math.max(0, Math.min(999, parseInt(rmsHighest, 10) || 0));
  }
  // Qtel / Evidence.com "Not applicable" by hand (app.js setCheckNA). RMS can never be N/A (core checkNA).
  function setCheckNA(c, k, on) {
    if (k === 'rms') return;
    c.checks[k] = Object.assign({}, c.checks[k]);
    if (on) c.checks[k].na = today(); else delete c.checks[k].na;
  }

  // ------------------------------------------------------------------ filing (v1.1.0: Filing Checklist, who to tell)
  const filingSet = c => !!(c.filing && c.filing.county && c.filing.type);
  function filingSummary(c) {
    const f = c.filing || {};
    return [(D.COUNTIES.find(x => x[0] === f.county) || [])[1], D.typeLabel(f.type), f.juvenile ? 'Juvenile' : '', f.unit ? (D.UNITS.find(x => x[0] === f.unit) || [])[1] : ''].filter(Boolean).join(' · ');
  }
  /** A change from the Filing details form. k = county | type | unit | juvenile | m1 | physical | digital; v = value or checked. */
  function setFiling(c, k, v) {
    const f = c.filing;
    if (k === 'juvenile' || k === 'm1') f[k] = !!v;
    else if (k === 'physical' || k === 'digital') f.evidence[k] = v === 'yes' || v === true ? true : v === 'no' || v === false ? false : null;
    else if (k === 'county' || k === 'type' || k === 'unit') f[k] = String(v || '');
  }
  function setPerson(c, d, field, v) {
    if (field !== 'dob' && field !== 'school') return;
    c.filing.people[d] = Object.assign({}, c.filing.people[d], { [field]: field === 'school' ? String(v || '').trim() : String(v || '') });
  }
  /** Mark a requirement Done / N/A by hand ('' = undo). */
  function setReq(c, id, v) {
    if (v === 'done' || v === 'na') c.filing.req[id] = v; else delete c.filing.req[id];
  }
  // Contacts: the user's saved names/addresses on top of DT.DEFAULT_CONTACTS (blank in VIPER's copy).
  // saved = { contacts: {key: {name, to}}, templates: {}, me: {} }
  function mailContacts(saved) {
    const s = (saved && saved.contacts) || {}, K = {};
    Object.keys(D.DEFAULT_CONTACTS).forEach(k => { K[k] = Object.assign({}, D.DEFAULT_CONTACTS[k], s[k] || {}); });
    return K;
  }
  const mailTemplates = saved => Object.assign({}, D.DEFAULT_TEMPLATES, (saved && saved.templates) || {});
  /** One contact field edited (settings editor). Returns the new saved object; a value equal to the default is dropped. */
  function editContact(saved, key, field, value) {
    const out = { contacts: Object.assign({}, (saved || {}).contacts), templates: Object.assign({}, (saved || {}).templates), me: Object.assign({}, (saved || {}).me) };
    const base = D.DEFAULT_CONTACTS[key];
    if (!base || (field !== 'name' && field !== 'to')) return out;
    const cur = Object.assign({ name: base.name, to: base.to }, out.contacts[key] || {}, { [field]: String(value || '').trim() });
    if (cur.name === base.name && cur.to === base.to) delete out.contacts[key]; else out.contacts[key] = { name: cur.name, to: cur.to };
    return out;
  }
  function editTemplate(saved, key, value) {
    const out = { contacts: Object.assign({}, (saved || {}).contacts), templates: Object.assign({}, (saved || {}).templates), me: Object.assign({}, (saved || {}).me) };
    if (!(key in D.DEFAULT_TEMPLATES)) return out;
    if (value === D.DEFAULT_TEMPLATES[key]) delete out.templates[key]; else out.templates[key] = String(value == null ? '' : value);
    return out;
  }
  /** The draft for 'da' (notifyPlan) or 'dispatch' (dispatchEmail, plus the M-1 redaction note). */
  function mailDraft(c, kind, saved) {
    const K = mailContacts(saved);
    if (kind === 'da') {
      const plan = D.notifyPlan(c, K);
      if (plan.mode !== 'email') return { plan, m: null };
      return { plan, m: { to: plan.to || '', subject: plan.subject, body: plan.body } };
    }
    const m = D.dispatchEmail(c, K, mailTemplates(saved));
    if (c.filing && c.filing.m1) m.body = m.body.replace(/\n\nThank you,?\s*$/, '') + '\n\nThis case involves an M-1 (mental health hold), so it needs to go through Records for redaction before it is shared.\n\nThank you,';
    m.to = m.to || '';
    return { plan: null, m };
  }
  /** The draft was opened in the mail program (nothing is sent by the app). kind 'da' | 'dispatch'. */
  function recordEmail(c, kind, to) {
    const rec = { date: today(), to: String(to || '') };
    if (kind === 'da') c.filing.notified = rec; else c.filing.dispatchReq = rec;
    const entry = { id: D.uid(), date: new Date().toISOString(), type: 'email', label: kind === 'da' ? 'DA emailed' : 'Dispatch asked for 911 / CAD / radio', file: '', result: `To ${rec.to}` };
    c.imports.push(entry);
    return entry;
  }

  // ------------------------------------------------------------------ Prosecution Report → filing details (app.js prosReportModal)
  // "Testerman, Jordan" is "Testerman, Jordan Vale" is "Jordan Testerman": same last name, and first names that agree
  function samePerson(a, b) {
    const parts = s => { s = String(s || '').trim().toLowerCase(); const m = /^([^,]+),\s*(.*)$/.exec(s); if (m) return [m[1].trim(), m[2].split(/\s+/)[0] || '']; const w = s.split(/\s+/); return [w[w.length - 1] || '', w.length > 1 ? w[0] : '']; };
    const [la, fa] = parts(a), [lb, fb] = parts(b);
    return !!la && la === lb && (!fa || !fb || fa === fb || fa.startsWith(fb) || fb.startsWith(fa));
  }
  const pname = n => String(n || '').trim();
  const hasPerson = (list, n) => list.some(x => samePerson(x, n));
  /** Reports whose case number differs from this case (nothing is filled in unless the user says so). */
  function prosReportMismatch(c, reports) {
    return reports.filter(r => r.caseNo && caseDigits(c) && D.digits(r.caseNo) !== caseDigits(c));
  }
  /** What the reports would fill in: [[label, from, to]]. The first report decides the filing. */
  function prosReportChanges(c, reports) {
    const f = c.filing, p = reports[0];
    const evTxt = v => (v === true ? 'Yes' : v === false ? 'No' : 'Not stated');
    const ch = [];
    const set = (label, from, to) => { if (to !== '' && to != null && String(from) !== String(to)) ch.push([label, from, to]); };
    set('County', f.county ? (D.COUNTIES.find(x => x[0] === f.county) || [])[1] : '', p.county ? (D.COUNTIES.find(x => x[0] === p.county) || [])[1] : '');
    set('Filing type', D.typeLabel(f.type), D.typeLabel(p.ftype));
    set('Juvenile', f.juvenile ? 'Yes' : 'No', p.ageAtOffense == null ? '' : p.juvenile ? 'Yes' : 'No');
    set('Physical evidence (Qtel)', evTxt(f.evidence.physical), p.evidence.physical == null ? '' : evTxt(p.evidence.physical));
    set('Digital evidence (Evidence.com)', evTxt(f.evidence.digital), p.evidence.digital == null ? '' : evTxt(p.evidence.digital));
    reports.forEach(r => {
      const d = pname(r.defendant.name); if (!d) return;
      if (!hasPerson(c.defendants, d)) ch.push(['Defendant', '', d]);
      const key = c.defendants.find(x => samePerson(x, d)) || d;
      set(`DOB · ${d}`, fmt((f.people[key] || {}).dob || ''), fmt(r.defendant.dob));
    });
    const vics = [...new Set(reports.flatMap(r => r.victims.map(v => pname(v.name))))].filter(v => v && !hasPerson(c.victims, v));
    if (vics.length) ch.push(['Victims', '', vics.join('; ')]);
    return ch;
  }
  /** Fill in c.filing, defendants and victims from the reports. Never creates an item or marks anything Discovered.
   *  files = kept source records. Returns the history entry (type 'prosreport'). */
  function applyProsReport(c, reports, files) {
    const f = c.filing, p = reports[0];
    const ch = prosReportChanges(c, reports).length;
    if (p.county) f.county = p.county;
    if (p.ftype) f.type = p.ftype;
    if (p.ageAtOffense != null) f.juvenile = p.juvenile;
    if (p.charges.length) f.felony = p.felony;
    if (p.evidence.physical != null) f.evidence.physical = p.evidence.physical;
    if (p.evidence.digital != null) f.evidence.digital = p.evidence.digital;
    reports.forEach(r => {
      const d = pname(r.defendant.name); if (!d) return;
      if (!hasPerson(c.defendants, d)) c.defendants.push(d);
      const key = c.defendants.find(x => hasPerson([x], d)) || d;
      f.people[key] = Object.assign({}, f.people[key], r.defendant.dob ? { dob: r.defendant.dob } : {});
      r.victims.forEach(v => { const n = pname(v.name); if (n && !hasPerson(c.victims, n)) c.victims.push(n); });
    });
    f.fromReport = { file: reports.map(r => r.fileName).join(', '), date: today(), filingType: p.filingTypeRaw, officer: p.officer, charges: p.charges, evidenceText: p.evidenceText };
    const entry = { id: D.uid(), date: new Date().toISOString(), type: 'prosreport', label: 'Prosecution Report read', file: reports.map(r => r.fileName).join(', '), files: files || [], result: ch ? `Filled in ${ch} detail${ch > 1 ? 's' : ''}` : 'Already matched' };
    c.imports.push(entry);
    return entry;
  }

  // ------------------------------------------------------------------ Jeffco Misdemeanor Intake Form (app.js jeffcoFormModal)
  const JEFFCO_ME = ['officer', 'phone', 'email', 'supName', 'supEmail', 'alt1', 'alt1Email', 'alt2', 'alt2Email'];
  /** Starting values for the form: the officer's remembered details, the last charges typed, else the report's. */
  function jeffcoStart(c, savedMe) {
    const f = c.filing, rep = f.fromReport || {};
    const me = Object.assign(Object.fromEntries(JEFFCO_ME.map(k => [k, ''])), savedMe || {});
    if (!me.officer && rep.officer) me.officer = rep.officer;
    const prev = f.misdForm || {};
    const charges = prev.charges && prev.charges.some(Boolean) ? prev.charges.slice() : (rep.charges || []).map(D.chargeLine);
    const extra = charges.slice(8);
    while (charges.length < 8) charges.push('');
    return { me, charges: charges.slice(0, 8), extra, contact: Object.assign({ yes: true, phone: false, email: true }, prev.contact || {}), fromReport: !!(rep.charges && rep.charges.length) };
  }
  /** PDF field name → text for one defendant. */
  function jeffcoValues(c, d, me, charges) {
    const values = {};
    Object.entries(D.JEFFCO_FIELDS).forEach(([k, field]) => { values[field] = k === 'caseNo' ? c.caseNo : k === 'defendant' ? d : String((me || {})[k] || '').trim(); });
    (charges || []).slice(0, 8).forEach((v, i) => { values[`Charge ${i + 1}`] = String(v || '').trim(); });
    return values;
  }
  function jeffcoFileName(c, d, several) {
    const last = several ? ' - ' + (String(d || '').split(/[,\s]+/)[0] || 'defendant') : '';
    return safeName(`${c.caseNo} DOCS_OTHER Jeffco Misdemeanor Intake Form${last}.pdf`);
  }
  /** After the forms were saved: remember the charges/contact choice and log it (type 'generate'). */
  function recordJeffco(c, st, names) {
    c.filing.misdForm = { charges: st.charges.slice(), contact: Object.assign({}, st.contact) };
    const entry = { id: D.uid(), date: new Date().toISOString(), type: 'generate', label: 'Jeffco Misdemeanor Intake Form filled', file: names.join(', '), result: `${st.charges.filter(x => String(x || '').trim()).length} charge(s)` };
    c.imports.push(entry);
    return entry;
  }

  // ------------------------------------------------------------------ retained source files (proof of discovery)
  // Kept in the case folder: cases/<case#>/Discovery Imports/<saved>_<id4>_<name>. Main writes and reads them.
  const safeName = s => String(s || 'file').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/[. ]+$/, '').slice(-110) || 'file';
  function sourceFileName(rec) { return `${String(rec.saved || '').slice(0, 19).replace(/[:T]/g, '-')}_${String(rec.id || '').slice(0, 4)}_${safeName(rec.name)}`; }
  function allSources(c) { const out = []; (c.imports || []).forEach(e => (e.files || []).forEach(x => out.push(x))); return out; }
  function findSource(c, id) { return allSources(c).find(x => x.id === id) || null; }
  // The same bytes imported twice keep one copy (app.js Sources.keep).
  function sourceBySha(c, sha) { return (sha && allSources(c).find(x => x.sha === sha && x.path)) || null; }
  function sourceRecord(meta) {
    return { id: D.uid(), name: String(meta.name || 'file'), size: +meta.size || 0, sha: String(meta.sha || ''), modified: meta.modified || '', saved: meta.saved || new Date().toISOString() };
  }

  // ------------------------------------------------------------------ VIPER glue
  const storeKey = caseId => STORE_PREFIX + String(caseId == null ? '' : caseId);
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const splitNames = s => String(s || '').split(';').map(x => x.trim()).filter(Boolean);
  function addNames(list, names) {
    let n = 0;
    names.forEach(x => { if (!list.some(y => y.toLowerCase() === x.toLowerCase())) { list.push(x); n++; } });
    return n;
  }
  const blankNA = c => !c.genPrefs || c.genPrefs.blankNA !== false;
  // What the checklist shows for a line when nothing was set by hand (N/A for an empty line, like the printed form).
  function autoValue(c, lineId) {
    const r = D.computeLine(c, lineId);
    if (LINES[lineId].type === 'check') return !!r.auto;
    return r.auto || (blankNA(c) ? 'N/A' : '');
  }
  // Back to automatic; a typed explanation is kept.
  function toAuto(c, lineId) {
    const ov = c.lineOverrides[lineId];
    if (!ov) return;
    if (ov.text) c.lineOverrides[lineId] = { value: null, text: ov.text };
    else delete c.lineOverrides[lineId];
  }
  function setManual(c, lineId, value) {
    const prev = c.lineOverrides[lineId] || {};
    c.lineOverrides[lineId] = { value, text: prev.text || '' };
  }

  /** A new tracker case for a VIPER case.
   *  opts = { caseNo, snapshot: { moduleData: { suspects, victims, rmsImports } }, intake (existing checklist), agency } */
  function create(opts) {
    const o = opts || {};
    const intake = isObj(o.intake) ? o.intake : null;
    const h = intake && isObj(intake.header) ? intake.header : {};
    const ppl = V.peopleFromViper(o.snapshot || {});
    const defendants = splitNames(h.defendants); addNames(defendants, ppl.defendants);
    const c = migrate({
      id: D.uid(), schema: SCHEMA, created: new Date().toISOString(), caseNo: String(o.caseNo || '').trim(),
      defendants, victims: ppl.victims.slice(),
      agency: String(h.agency || o.agency || '').trim(), assistAgency: String(h.assistingAgencies || '').trim(), assistCaseNos: String(h.caseNumbers || '').trim(),
      daNotes: intake && typeof intake.notes === 'string' ? intake.notes : '',
    });
    V.applyKnownSupps(c, V.suppsFromViper(o.snapshot || {}, c.caseNo));
    // Anything already set by hand on the checklist is kept as a manual line; a value the tracker would show anyway is left automatic.
    const ov = V.overridesFromViperIntake(intake);
    Object.keys(ov).forEach(id => {
      if (!LINES[id]) return;
      const want = ov[id].value;
      if (want === autoValue(c, id)) { if (ov[id].text) c.lineOverrides[id] = { value: null, text: ov[id].text }; }
      else c.lineOverrides[id] = { value: want, text: ov[id].text || '' };
    });
    return c;
  }

  /** New suspects / victims / RMS supplements added to the VIPER case since the tracker was made. Never removes anything. */
  function refreshFromViper(c, snapshot) {
    const before = JSON.stringify([c.defendants, c.victims, c.checks.rms || null]);
    const ppl = V.peopleFromViper(snapshot || {});
    addNames(c.defendants, ppl.defendants);
    addNames(c.victims, ppl.victims);
    V.applyKnownSupps(c, V.suppsFromViper(snapshot || {}, c.caseNo));
    return JSON.stringify([c.defendants, c.victims, c.checks.rms || null]) !== before;
  }

  const sameIntake = (a, b) => {
    const strip = x => JSON.stringify(Object.assign({}, x, { updatedAt: null }));
    return strip(a) === strip(b);
  };
  /** The Intake / Discovery checklist as the tracker says it is. Keeps VIPER-only fields from `existing`
   *  (createdAt, lastExport) and a hand-typed agency case number. updatedAt only moves when something changed. */
  function toIntake(c, existing) {
    const prev = isObj(existing) ? existing : {};
    const ph = isObj(prev.header) ? prev.header : {};
    let out = V.toViperIntake(D, c, prev, { blankNA: blankNA(c) });
    if (String(ph.agencyCaseNumber || '').trim()) out.header.agencyCaseNumber = ph.agencyCaseNumber;
    const IC = getIC();
    if (IC) out = IC.normalize(out);
    if (prev.updatedAt && IC && sameIntake(out, IC.normalize(prev))) out.updatedAt = prev.updatedAt;
    else if (prev.updatedAt && !IC && sameIntake(out, prev)) out.updatedAt = prev.updatedAt;
    return out;
  }

  /** A hand edit on VIPER's checklist → the tracker. Returns true when the tracker changed.
   *  edit = { kind: 'header', id: field, value }
   *       | { kind: 'check', id: VIPER check key, value: bool }
   *       | { kind: 'status', id: VIPER status key, value: 'na'|'in_file'|'requested'|'other'|'' }   ('' = back to automatic)
   *       | { kind: 'detail', id: VIPER status key, value: text }
   *       | { kind: 'notes', value: text }   (the investigator's own notes; the outstanding list is added on top) */
  function fromIntakeEdit(c, edit) {
    const e = edit || {};
    const before = JSON.stringify([c.defendants, c.agency, c.assistAgency, c.assistCaseNos, c.daNotes, c.lineOverrides]);
    if (e.kind === 'header') {
      const v = String(e.value == null ? '' : e.value).trim();
      if (e.id === 'defendants') c.defendants = splitNames(v);
      else if (e.id === 'agency') c.agency = v;
      else if (e.id === 'assistingAgencies') c.assistAgency = v;
      else if (e.id === 'caseNumbers') c.assistCaseNos = v;
    } else if (e.kind === 'check') {
      const line = V.CHECKS[e.id];
      if (line) { const want = !!e.value; if (want === autoValue(c, line)) toAuto(c, line); else setManual(c, line, want); }
    } else if (e.kind === 'status') {
      const line = V.STATUSES[e.id];
      if (line) {
        const dd = V.TO_DD[e.value];
        if (!dd || dd === autoValue(c, line)) toAuto(c, line); else setManual(c, line, dd);
      }
    } else if (e.kind === 'detail') {
      const line = V.STATUSES[e.id];
      if (line) {
        const text = String(e.value == null ? '' : e.value).trim();
        const ov = c.lineOverrides[line];
        if (ov) { ov.text = text; if (!text && (ov.value === null || ov.value === undefined)) delete c.lineOverrides[line]; }
        else if (text) c.lineOverrides[line] = { value: null, text };
      }
    } else if (e.kind === 'notes') {
      c.daNotes = String(e.value == null ? '' : e.value);
    }
    return JSON.stringify([c.defendants, c.agency, c.assistAgency, c.assistCaseNos, c.daNotes, c.lineOverrides]) !== before;
  }

  /** Is this checklist line set by hand in the tracker? (VIPER key → { manual, value, auto }) */
  function lineState(c, viperKey) {
    const line = V.CHECKS[viperKey] || V.STATUSES[viperKey];
    if (!line) return null;
    const r = D.computeLine(c, line);
    return { line, manual: r.manual, value: r.value, auto: autoValue(c, line), total: r.total, disc: r.disc, done: r.done, out: r.out };
  }

  /** Counts for the strip on the Intake card. */
  function summary(c) {
    const s = D.caseStats(c);
    const imports = (c.imports || []).filter(e => !D.NOT_IMPORTS.includes(e.type));
    const last = imports.map(e => String(e.date || '')).sort().pop() || '';
    return {
      items: s.items, disc: s.disc, discovered: s.discovered, stored: s.stored, awaiting: s.awaiting, todo: s.todo,
      outstanding: s.disc - s.discovered, officersMissing: s.officersMissing, rmsMissing: s.rmsMissing, needCat: s.needCat,
      imports: imports.length, sources: allSources(c).length, lastImport: last,
      manualLines: Object.keys(c.lineOverrides || {}).filter(id => { const ov = c.lineOverrides[id]; return ov && ov.value !== null && ov.value !== undefined && ov.value !== 'auto'; }).length,
    };
  }

  // ------------------------------------------------------------------ expected discovery from VIPER modules (SPEC §11)
  // dt-links.js derives records from the case's modules; these functions compare them with the tracker case.
  // A module never marks anything Discovered, never touches a locked field, and a declined record is never offered again.
  const RANK = D.STATUS_RANK;
  const VIPER_LOG_MAX = 30;
  const originKey = o => `viper:${o.module}:${o.id}:${o.part}`;
  const originsOf = it => (Array.isArray(it.origins) ? it.origins : []);
  const recOrigins = r => [r.origin].concat(r.extra || []);
  const nrm = v => String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const offKey = o => `officer:${String(o.last || '').trim().toLowerCase()}|${String(o.first || '').trim().toLowerCase()}`;
  const updKey = u => `upd:${u.rec.key}:${u.status ? u.status.to : ''}:${u.cls ? u.cls.to : ''}:${u.name ? nrm(u.name.to).slice(0, 40) : ''}`;
  // same checklist line, or the same family (a sub line and its parent, or two sub lines of one parent)
  function sameFamily(a, b) {
    if (a === b) return true;
    const A = LINES[a], B = LINES[b]; if (!A || !B) return false;
    return A.into === b || B.into === a || (!!A.into && A.into === B.into);
  }
  function originMap(c) {
    const m = new Map();
    c.items.forEach(it => originsOf(it).forEach(o => { if (!m.has(originKey(o))) m.set(originKey(o), it); }));
    return m;
  }
  const itemText = i => nrm([i.name, (i.meta || {}).portalFile, (i.meta || {}).desc, (i.meta || {}).serial, (i.meta || {}).title, i.key].filter(Boolean).join(' '));
  // Does the item carry one of the record's identifiers? barcode / serial anywhere; a reference number only within the line family.
  function hintHit(hints, line, it) {
    const H = hints || {}, text = itemText(it), bc = nrm((it.meta || {}).barcode), qk = String(it.key || '').startsWith('qtel:') ? nrm(it.key.slice(5)) : '';
    for (const b of H.barcodes || []) if (b === bc || b === qk || (b.length >= 6 && text.includes(b))) return 'barcode ' + b;
    for (const s of H.serials || []) if (s.length >= 5 && text.includes(s)) return 'serial ' + s;
    for (const r of H.refs || []) if (r.length >= 5 && sameFamily(it.line, line) && text.includes(r)) return 'number ' + r;
    return null;
  }
  // Fields VIPER refreshes without asking (they explain the item; nothing the officer set).
  function quietMeta(it, r) {
    const was = JSON.stringify([it.meta.viperWhy, it.meta.viperHints, it.meta.viperOverdue]);
    it.meta.viperWhy = r.why; it.meta.viperHints = r.hints;
    if (r.meta && r.meta.overdue) it.meta.viperOverdue = r.meta.overdue; else delete it.meta.viperOverdue;
    return JSON.stringify([it.meta.viperWhy, it.meta.viperHints, it.meta.viperOverdue]) !== was;
  }
  function viperUpdate(c, it, r) {
    const lk = it.locked || {}, own = it.source === 'viper';
    const u = { rec: r, item: it, status: null, cls: null, name: null, origins: [] };
    if (RANK[r.status] > RANK[it.status] && !lk.status) u.status = { from: it.status, to: r.status };
    if (own && !lk.cls) {
      if (r.cls === 'na' && it.cls === 'disc') u.cls = { from: 'disc', to: 'na' };
      else if (r.cls === 'disc' && it.cls === 'na' && it.meta.viperNa) u.cls = { from: 'na', to: 'disc' };
    }
    if (own && !lk.name && r.name && r.name !== it.name) u.name = { from: it.name, to: r.name };
    const have = new Set(originsOf(it).map(originKey));
    recOrigins(r).forEach(o => { if (!have.has(originKey(o))) u.origins.push(o); });
    if (!u.status && !u.cls && !u.name && !u.origins.length) return null;
    if (!u.status && !u.cls && !u.name) return u;   // only a new link (e.g. a parsed return): nothing to decline
    return c.viperDeclined[updKey(u)] ? (u.origins.length ? Object.assign(u, { status: null, cls: null, name: null }) : null) : u;
  }

  /** Compare dt-links derive() output with the tracker case.
   *  → { news[rec], updates[{rec,item,status,cls,name,origins}], links[{rec,item,why}], declined[rec], quiet[{rec,item}],
   *      officers[{last,first,rmsNo}], info[{report,desc,serial}], court: {courtCaseNo,daName,next}|null (when it changed), pending } */
  function viperDiff(c, derived) {
    const dv = derived || {}, recs = Array.isArray(dv.recs) ? dv.recs : [];
    const byOrigin = originMap(c), used = new Set();
    const news = [], updates = [], links = [], declined = [], quiet = [];
    for (const r of recs) {
      let it = null;
      for (const o of recOrigins(r)) { it = byOrigin.get(originKey(o)); if (it) break; }
      if (it) {
        used.add(it.id); quiet.push({ rec: r, item: it });
        const u = viperUpdate(c, it, r); if (u) updates.push(u);
        continue;
      }
      if (c.viperDeclined[r.key]) { declined.push(r); continue; }
      // something an import already brought in (an Evidence.com file with the phone's barcode, a Qtel item, a Laserfiche warrant)
      const no = new Set(c.viperNoLink[r.key] || []);
      let why = null;
      const hit = c.items.find(i => !used.has(i.id) && !originsOf(i).length && i.source !== 'viper' && !no.has(i.id) && (why = hintHit(r.hints, r.line, i)));
      if (hit) { used.add(hit.id); links.push({ rec: r, item: hit, why }); continue; }
      news.push(r);
    }
    const officers = [];
    (Array.isArray(dv.officers) ? dv.officers : []).forEach(o => {
      if (!o || !o.last || c.viperDeclined[offKey(o)]) return;
      if (c.officers.some(x => D.sameOfficer(x, o)) || officers.some(x => D.sameOfficer(x, o))) return;
      officers.push(o);
    });
    // property in the RMS report that the last Qtel list doesn't show (information only)
    const info = [];
    if (c.checks.qtel) {
      const pe = c.items.filter(i => i.line === 'pe_items').map(itemText);
      (Array.isArray(dv.rmsProperty) ? dv.rmsProperty : []).forEach(p => { const sn = nrm(p.serial); if (sn.length >= 5 && !pe.some(t => t.includes(sn))) info.push(p); });
    }
    const ct = dv.court && typeof dv.court === 'object' ? dv.court : null;
    const court = ct && JSON.stringify([ct.courtCaseNo || '', ct.daName || '', ct.next || null]) !== JSON.stringify([c.viper.courtCaseNo, c.viper.daName, c.viper.next]) ? ct : null;
    const pending = news.length + updates.filter(u => u.status || u.cls || u.name).length + links.length + officers.length;
    return { news, updates, links, declined, quiet, officers, info, court, pending };
  }

  /** Court facts from the Prosecution tab (header only; not reviewed). Returns true when something changed. */
  function setCourt(c, court) {
    const ct = court || {};
    const next = ct.next && ct.next.date ? { date: String(ct.next.date), time: String(ct.next.time || ''), type: String(ct.next.type || ''), courtroom: String(ct.next.courtroom || '') } : null;
    const was = JSON.stringify(c.viper);
    c.viper = { courtCaseNo: String(ct.courtCaseNo || ''), daName: String(ct.daName || ''), next };
    return JSON.stringify(c.viper) !== was;
  }

  /** Without review: link records to items that already carry them (e.g. a second parsed return) and refresh the
   *  "why" text. Returns true when the case changed. */
  function viperTouch(c, diff) {
    let ch = false;
    (diff.quiet || []).forEach(q => { if (quietMeta(q.item, q.rec)) ch = true; });
    (diff.updates || []).forEach(u => {
      if (u.status || u.cls || u.name || !u.origins.length) return;
      u.item.origins = originsOf(u.item).concat(u.origins); ch = true;
    });
    if (diff.court) ch = setCourt(c, diff.court) || ch;
    return ch;
  }

  /** Apply the officer's review. Everything is keyed by record key (rec.key); officers by offKey.
   *  opts = { skip: Set (new records not wanted → declined), skipUpd: Set, skipLinks: Set, skipOfficers: Set, notify } */
  function applyViper(c, diff, opts) {
    const o = opts || {}, now = today();
    const skip = o.skip || new Set(), skipUpd = o.skipUpd || new Set(), skipLinks = o.skipLinks || new Set(), skipOff = o.skipOfficers || new Set();
    const n = { added: 0, updated: 0, linked: 0, declined: 0, officers: 0 };
    viperTouch(c, diff);
    diff.news.forEach(r => {
      if (skip.has(r.key)) { c.viperDeclined[r.key] = { d: now, name: r.name, src: r.src || '' }; n.declined++; return; }
      const it = newItem({ name: r.name, line: r.line, cls: r.cls, status: r.status, source: 'viper', notes: r.notes, meta: Object.assign({}, r.meta) });
      delete it.meta.overdue;
      quietMeta(it, r);
      it.origins = recOrigins(r).map(x => Object.assign({}, x));
      it.catOk = true;   // the line comes from what VIPER knows the record is
      it.dates[r.status] = r.date || now;
      hist(it, `Expected from VIPER · ${r.src || r.module} (${SHORT[r.status]})${r.why ? ' · ' + r.why : ''}`, now);
      c.items.push(it); n.added++;
    });
    diff.updates.forEach(u => {
      if (!u.status && !u.cls && !u.name) return;   // link-only: done by viperTouch
      if (skipUpd.has(u.rec.key)) { c.viperDeclined[updKey(u)] = { d: now, name: u.rec.name, src: u.rec.src || '' }; return; }
      const it = u.item, src = 'VIPER · ' + (u.rec.src || u.rec.module);
      if (u.status) setStatus(c, it, u.status.to, u.rec.date || now, src, o.notify);
      if (u.cls) {
        it.cls = u.cls.to;
        if (u.cls.to === 'na') it.meta.viperNa = true; else delete it.meta.viperNa;
        hist(it, u.cls.to === 'na' ? `${u.rec.why || 'Not discoverable in VIPER'} → N/A` : 'Discoverable again in VIPER → Discoverable', now);
      }
      if (u.name) { hist(it, `Renamed in VIPER: “${it.name}” → “${u.name.to}”`, now); it.name = u.name.to; }
      if (u.origins.length) it.origins = originsOf(it).concat(u.origins);
      n.updated++;
    });
    diff.links.forEach(l => {
      const it = l.item, r = l.rec;
      if (skipLinks.has(r.key)) { const a = c.viperNoLink[r.key] = c.viperNoLink[r.key] || []; if (!a.includes(it.id)) a.push(it.id); return; }
      it.origins = originsOf(it).concat(recOrigins(r).map(x => Object.assign({}, x)));
      quietMeta(it, r);
      hist(it, `Linked to VIPER · ${r.src || r.module}: ${r.name} (same ${l.why})`, now);
      if (RANK[r.status] > RANK[it.status] && !(it.locked || {}).status) setStatus(c, it, r.status, r.date || now, 'VIPER · ' + (r.src || r.module), o.notify);
      n.linked++;
    });
    diff.officers.forEach(x => {
      if (skipOff.has(offKey(x))) { c.viperDeclined[offKey(x)] = { d: now, name: `${x.last}, ${x.first}`.replace(/, $/, ''), src: 'RMS Import' }; n.declined++; return; }
      if (c.officers.some(y => D.sameOfficer(y, x))) return;
      c.officers.push({ id: D.uid(), last: x.last, first: x.first || '', badge: x.rmsNo || '', employeeId: x.employeeId || '', rmsNo: x.rmsNo || '', assignment: '', expected: true, inWitness: false, doneManual: null, sentManual: null });
      n.officers++;
    });
    if (n.added || n.updated || n.linked || n.declined || n.officers) {
      c.viperLog.push(Object.assign({ date: new Date().toISOString() }, n));
      if (c.viperLog.length > VIPER_LOG_MAX) c.viperLog.splice(0, c.viperLog.length - VIPER_LOG_MAX);
    }
    return n;
  }

  /** Offer declined records again (all, or the given keys). Also forgets "not the same thing" link answers. */
  function undecline(c, keys) {
    const ks = keys ? [].concat(keys) : Object.keys(c.viperDeclined);
    ks.forEach(k => { delete c.viperDeclined[k]; delete c.viperNoLink[k]; });
    if (!keys) c.viperNoLink = {};
    return ks.length;
  }
  /** Deleting an item VIPER expected: its records count as declined, so the next refresh doesn't bring it back. */
  function forgetItem(c, it) {
    const now = today();
    originsOf(it).forEach(o => { c.viperDeclined[originKey(o)] = { d: now, name: it.name, src: o.module }; });
  }

  // An import record that is the thing VIPER expected (same barcode / serial / number, or the only expected item on a
  // one-of-a-kind line). Discovered and N/A items are never filled.
  const SINGLE_LINES = ['pros_report', 'witness_list'];
  function expectedFor(c, rec, used) {
    const cands = c.items.filter(i => i.source === 'viper' && originsOf(i).length && !used.has(i.id) && i.status !== 'discovered' && i.cls === 'disc');
    if (!cands.length) return null;
    const probe = { name: rec.matchName || rec.name, key: rec.key, line: rec.line, meta: rec.meta || {} };
    const hit = cands.find(i => hintHit(i.meta.viperHints, i.line, probe));
    if (hit) return hit;
    if (SINGLE_LINES.includes(rec.line)) { const on = cands.filter(i => i.line === rec.line); if (on.length === 1) return on[0]; }
    return null;
  }
  /** D.diffImport, plus: a 'new' record that fills an item VIPER expected becomes an update of that item (kind 'update',
   *  linked: true). opts.noLink = Set of records the officer said are not the expected item. d.linked lists them. */
  function diffImport(c, p, opts) {
    const d = D.diffImport(c, p);
    const noLink = (opts && opts.noLink) || new Set();
    const used = new Set(d.matched.map(m => m.item.id));
    d.linked = [];
    d.changes = d.changes.map(ch => {
      if (ch.kind !== 'new' || noLink.has(ch.rec)) return ch;
      const it = expectedFor(c, ch.rec, used);
      if (!it) return ch;
      used.add(it.id);
      const r = ch.rec, lk = it.locked || {};
      const up = { kind: 'update', rec: r, item: it, status: null, loc: [], attachKey: !!r.key, regress: false, gone: false, linked: true };
      if (RANK[r.status] > RANK[it.status] && !lk.status) up.status = { from: it.status, to: r.status };
      Object.keys(r.loc || {}).forEach(k => { if (r.loc[k] && !(it.loc || {})[k]) up.loc.push(k); });
      d.matched.push({ item: it, rec: r });
      d.linked.push({ item: it, rec: r });
      return up;
    });
    return d;
  }

  /** For the VIPER pages: 'module:id' → [{ item, part }] (one entry per item part that links back). */
  function originIndex(c) {
    const m = new Map();
    c.items.forEach(it => originsOf(it).forEach(o => {
      const k = `${o.module}:${o.id}`;
      if (!m.has(k)) m.set(k, []);
      if (!m.get(k).some(x => x.item === it)) m.get(k).push({ item: it, part: o.part });
    }));
    return m;
  }
  /** Discovery status of one item, as the VIPER pages show it. tone = ok | warn | wait | todo | na */
  function chip(it) {
    const loc = it.loc || {}, d = it.dates || {};
    if (it.cls !== 'disc') return { tone: 'na', text: 'Not for discovery (N/A)' };
    if (it.status === 'discovered') return { tone: 'ok', text: `${loc.portal ? 'On DA Portal' : loc.ecom ? 'Shared to DA in Evidence.com' : 'Sent to DA'}${d.discovered ? ' ' + fmt(d.discovered) : ''}` };
    if (it.status === 'stored') return { tone: 'warn', text: loc.ecom ? 'In Evidence.com, not shared to DA' : loc.lf ? 'In Laserfiche, not on DA Portal' : loc.qtel ? 'In Qtel, not on a PE List sent to DA' : 'Not sent to DA yet' };
    if (it.status === 'awaiting') return { tone: 'wait', text: 'Awaiting (requested)' };
    return { tone: 'todo', text: 'To Do for discovery' };
  }

  return Object.freeze({
    SCHEMA, SHORT, IMPORT_ORDER, STORE_PREFIX, SOURCE_DIR,
    migrate, newItem, hist, setStatus, displayName, addProof, mergeEcomParts, byImportOrder, applyImport,
    setOverride, groupList, moveGroup, markChecked, setCheckNA, mergeDup,
    filingSet, filingSummary, setFiling, setPerson, setReq, mailContacts, mailTemplates, editContact, editTemplate, mailDraft, recordEmail,
    samePerson, prosReportMismatch, prosReportChanges, applyProsReport,
    JEFFCO_ME, jeffcoStart, jeffcoValues, jeffcoFileName, recordJeffco,
    safeName, sourceFileName, allSources, findSource, sourceBySha, sourceRecord,
    storeKey, create, refreshFromViper, toIntake, fromIntakeEdit, lineState, autoValue, summary,
    originKey, offKey, sameFamily, viperDiff, viperTouch, applyViper, setCourt, undecline, forgetItem, diffImport, originIndex, chip,
  });
}));
