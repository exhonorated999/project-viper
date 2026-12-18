/* Discovery Tracker — case model for VIPER (window.DTModel / module.exports).
 *
 * Pure functions, no DOM, no I/O. The tracking logic is a straight port of the
 * handoff's src/app.js model helpers (migrate, newItem, hist, setStatus,
 * displayName, addProof, applyImport, mergeEcomParts, setOverride, moveGroup,
 * markChecked). The rules themselves live in dt-core.js (window.DT) and the
 * VIPER field mapping in dt-viper-adapter.js (window.ViperDT); both are kept
 * byte-identical to the handoff and are not edited here.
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
  const SCHEMA = 6;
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
    return c;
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
    const imports = (c.imports || []).filter(e => e.type !== 'generate');
    const last = imports.map(e => String(e.date || '')).sort().pop() || '';
    return {
      items: s.items, disc: s.disc, discovered: s.discovered, stored: s.stored, awaiting: s.awaiting, todo: s.todo,
      outstanding: s.disc - s.discovered, officersMissing: s.officersMissing, rmsMissing: s.rmsMissing, needCat: s.needCat,
      imports: imports.length, sources: allSources(c).length, lastImport: last,
      manualLines: Object.keys(c.lineOverrides || {}).filter(id => { const ov = c.lineOverrides[id]; return ov && ov.value !== null && ov.value !== undefined && ov.value !== 'auto'; }).length,
    };
  }

  return Object.freeze({
    SCHEMA, SHORT, IMPORT_ORDER, STORE_PREFIX, SOURCE_DIR,
    migrate, newItem, hist, setStatus, displayName, addProof, mergeEcomParts, byImportOrder, applyImport,
    setOverride, groupList, moveGroup, markChecked,
    safeName, sourceFileName, allSources, findSource, sourceBySha, sourceRecord,
    storeKey, create, refreshFromViper, toIntake, fromIntakeEdit, lineState, autoValue, summary,
  });
}));
