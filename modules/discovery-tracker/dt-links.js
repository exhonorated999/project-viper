/* Discovery Tracker — expected discovery from VIPER's own modules (SPEC §11). window.DTLinks / module.exports.
 *
 * Pure: no DOM, no storage. case-detail gathers a snapshot of the case's module data and
 * derive(snap) turns it into "expected" tracker records: things VIPER knows exist and that
 * should end up with the DA. The rules (§11.1):
 *   - a module never says Discovered. Expected records are To Do, Awaiting or Stored only;
 *     only a DA Portal / Evidence.com / PE List import moves an item to Discovered;
 *   - every record carries its origin { module, id, part, tab } so the tracker item links back
 *     to the VIPER record, and the VIPER record can show the item's discovery status;
 *   - nothing here is applied: dt-model's viperDiff compares these records with the tracker
 *     case, and the officer reviews them (uncheck = declined, never offered again).
 *
 * snap = { today, caseNo, warrants[], waDrafts[], returns: { googleWarrant[], metaWarrant[], … },
 *          cellebrite[], datapilot[], forensics[], evidence[], firearms[], suspects[], victims[],
 *          witnesses[], involved[], consents[], fieldwork[], rmsImports[], report, pcNarrative,
 *          cyberTips[], prosecution }
 * Every list is optional; anything malformed is skipped.
 */
(function (root, factory) {
  'use strict';
  const nodeReq = typeof module === 'object' && module && module.exports && typeof require === 'function';
  const D = root.DT || (nodeReq ? require('./dt-core.js') : null);
  const api = factory(D);
  if (nodeReq) module.exports = api;
  root.DTLinks = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (D) {
  'use strict';
  if (!D) throw new Error('DTLinks needs dt-core.js loaded first');

  // module id → [label shown in the review, case tab that shows it]
  const MODULES = Object.freeze({
    warrants: ['Warrants', 'warrants'],
    warrantAuthor: ['Warrant Author', 'warrantAuthor'],
    googleWarrant: ['Google returns', 'googleWarrant'],
    metaWarrant: ['META returns', 'metaWarrant'],
    kikWarrant: ['KIK returns', 'kikWarrant'],
    snapchatWarrant: ['Snapchat returns', 'snapchatWarrant'],
    xWarrant: ['X / Twitter returns', 'xWarrant'],
    discordWarrant: ['Discord returns', 'discordWarrant'],
    cellebrite: ['Phone extractions', 'mobileParser'],
    datapilot: ['DataPilot', 'mobileParser'],
    forensics: ['Device Exams', 'forensics'],
    evidence: ['Evidence', 'evidence'],
    sak: ['Sexual assault kits', 'evidence'],
    firearms: ['Firearms', 'firearms'],
    consentSearch: ['Consent Search', 'consentSearch'],
    fieldwork: ['Field Work', 'fieldwork'],
    people: ['Victims / witnesses', 'witnesses'],
    suspects: ['Suspects', 'suspects'],
    rmsImport: ['RMS Import', 'rmsImport'],
    reports: ['Reports / PC narrative', 'reports'],
    cyberTips: ['Cyber Tips', 'cyberTips'],
  });
  const RETURN_LINES = Object.freeze({ googleWarrant: 'cloud', metaWarrant: 'social', kikWarrant: 'social', snapchatWarrant: 'social', xWarrant: 'social', discordWarrant: 'social' });
  const RETURN_NAMES = Object.freeze({ googleWarrant: 'Google', metaWarrant: 'META', kikWarrant: 'KIK', snapchatWarrant: 'Snapchat', xWarrant: 'X / Twitter', discordWarrant: 'Discord' });

  const s = v => (v == null ? '' : String(v)).trim();
  const arr = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : []);
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const day = v => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(s(v)); return m ? m[1] : ''; };
  const norm = v => s(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const idOf = (x, i) => s(x.id) || ('#' + i);
  const fmt = v => (v ? D.fmtDate(v) : '');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const clip = (v, n) => { const t = s(v).replace(/\s+/g, ' '); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  const personName = p => s(p.name) || [s(p.firstName), s(p.lastName)].filter(Boolean).join(' ');
  const nameKey = v => s(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  // Who a provider is → the checklist line its records belong on. The description wins over the provider
  // (a carrier's tower dump is tower data, not a CDR).
  const BY_DESC = [
    [/\b(tower|geo-?fence|cell ?site|location history|timing advance|pc ?ma?p|nelos|area search)\b/i, 'tower'],
    [/\b(cdr|call detail|toll|call records?|subscriber.{0,20}(phone|number))\b/i, 'cdr'],
    [/\b(ip (address|logs?|records?)|ip subscriber|isp)\b/i, 'isp_records'],
  ];
  const BY_PROVIDER = [
    [/\b(google|gmail|youtube|apple|icloud|microsoft|outlook|hotmail|yahoo|dropbox|onedrive|box\.com|proton)\b/i, 'cloud'],
    [/\b(meta|facebook|instagram|whatsapp|snap(chat)?|kik|tiktok|bytedance|twitter|x corp|discord|reddit|telegram|tumblr|pinterest|linkedin|grindr|tinder|bumble|roblox|omegle|mediaLab|wickr|signal|threads)\b/i, 'social'],
    [/\b(comcast|xfinity|charter|spectrum|centurylink|lumen|cox|frontier|windstream|mediacom|altice|optimum|rcn|starlink)\b/i, 'isp_records'],
    [/\b(t-?mobile|verizon|at&t|at ?& ?t|sprint|us ?cellular|cricket|metro ?pcs|boost|tracfone|straight talk|mint mobile|visible|google fi)\b/i, 'cdr'],
    [/\b(paypal|venmo|cash ?app|block,? inc|square|coinbase|zelle|binance|kraken|gemini|crypto|bitcoin|western union|moneygram|green dot|chime)\b/i, 'digital_fin'],
    [/\b(bank|credit union|chase|wells fargo|citi(bank)?|capital one|us bank|u\.s\. bank|pnc|truist|td bank|navy federal|usaa|discover|american express|amex)\b/i, 'bank_stmts'],
  ];
  function productionLine(text, type) {
    const t = s(text);
    for (const [re, line] of BY_DESC) if (re.test(t)) return line;
    for (const [re, line] of BY_PROVIDER) if (re.test(t)) return line;
    if (type === 'prtt') return 'cdr';
    return null;
  }
  const DEVICE_RE = /\b(phones?|cell(ular)?|iphone|android|smartphone|devices?|computers?|laptops?|tablets?|ipad|desktop|hard ?drive|usb|thumb ?drive|sd card|storage)\b/i;
  const SURV_RE = /\b(surveillance|cctv|security (camera|video|footage)|dvr|nvr|ring (camera|doorbell)|doorbell)\b/i;

  const WARRANT_TYPE = {
    search: ['Search warrant', 'search_warrants'], arrest: ['Arrest warrant + affidavit', 'affidavit'],
    'court-order': ['Court order', 'court_orders'], subpoena: ['Subpoena', 'court_orders'], prtt: ['Pen register / trap & trace order', 'court_orders'],
    other: ['Warrant', 'search_warrants'],
  };

  function derive(snapIn) {
    const snap = obj(snapIn);
    const today = day(snap.today) || D.todayISO();
    const recs = [], seen = new Set();
    const add = (module, id, part, r, tab) => {
      const key = `viper:${module}:${id}:${part}`;
      if (seen.has(key) || !D.LINES[r.line]) return null;
      seen.add(key);
      const rec = {
        key, module, src: MODULES[module][0], origin: { module, id: String(id), part, tab: tab || MODULES[module][1] }, extra: [],
        name: clip(r.name, 160), line: r.line, cls: r.cls === 'na' ? 'na' : 'disc',
        status: ['todo', 'awaiting', 'stored'].includes(r.status) ? r.status : 'todo',   // never Discovered
        date: day(r.date), why: s(r.why), notes: s(r.notes), meta: Object.assign({}, r.meta || {}),
        hints: { refs: (r.refs || []).map(norm).filter(x => x.length >= 3), barcodes: (r.barcodes || []).map(norm).filter(x => x.length >= 3), serials: (r.serials || []).map(norm).filter(x => x.length >= 4) },
      };
      recs.push(rec);
      return rec;
    };

    // ---------------------------------------------------------------- Warrants
    const warrants = arr(snap.warrants);
    const claimed = new Set();   // warrant production parts already filled by a parsed provider return
    const wProd = [];            // [{ w, id, line, rec }]
    warrants.forEach((w, i) => {
      const type = s(w.type).toLowerCase();
      if (type === 'preservation') return;   // a preservation request produces nothing to discover
      const T = WARRANT_TYPE[type] || WARRANT_TYPE.other;
      const id = idOf(w, i), to = s(w.issuedTo), ref = s(w.referenceNumber);
      const label = `${T[0]}${to ? ' — ' + clip(to, 60) : ''}${ref ? ' (#' + ref + ')' : ''}`;
      const signed = !!(day(w.dateSigned) || w.hasWarrantFile);
      add('warrants', id, 'doc', {
        name: label, line: T[1], status: signed ? 'stored' : 'todo', date: day(w.dateSigned) || day(w.createdAt),
        why: signed ? (w.hasWarrantFile ? 'Signed warrant on file in VIPER' : 'Signed ' + fmt(day(w.dateSigned))) : 'Not signed yet',
        refs: [ref],
      });
      const served = !!day(w.dateServed);
      if (served && ['search', 'court-order', 'other'].includes(type)) {
        const filed = !!(w.hasCourtReturn || w.closedOut);
        add('warrants', id, 'return', {
          name: `Return / inventory — ${clip(to || ref || T[0], 60)}`, line: T[1] === 'affidavit' ? 'search_warrants' : T[1],
          status: filed ? 'stored' : 'todo', date: filed ? (day(w.closedOutDate) || day(w.dateServed)) : day(w.dateServed),
          why: filed ? 'Return filed with the court (VIPER)' : `Served ${fmt(day(w.dateServed))}; no court return on file${day(w.courtReturnDate) ? ' (due ' + fmt(day(w.courtReturnDate)) + ')' : ''}`,
          refs: [ref],
        });
      }
      const nFiles = +w.productionFileCount || (Array.isArray(w.productionFiles) ? w.productionFiles.length : 0);
      const received = !!(w.hasProduction || w.returnReceived || nFiles > 0);
      let line = productionLine(`${s(w.description)} ${to}`, type);
      if (!line && received) line = 'other_digital';
      if (!line || type === 'arrest') return;
      const due = day(w.dueDate);
      const rec = add('warrants', id, 'production', {
        name: `Production (records) — ${clip(to || ref || T[0], 60)}`, line,
        status: received ? 'stored' : served ? 'awaiting' : 'todo',
        date: received ? (day(w.returnReceivedDate) || day(w.returnReceivedAt)) : served ? day(w.dateServed) : '',
        why: received ? `Records received${nFiles ? ' (' + plural(nFiles, 'file') + ')' : ''}` : served ? `Served ${fmt(day(w.dateServed))}${due ? '; due ' + fmt(due) : ''}` : 'Warrant not served yet',
        notes: received ? '' : 'To be provided when received',
        meta: due && !received && due < today ? { overdue: due } : {},
        refs: [ref],
      });
      if (rec) wProd.push({ w, id, line, rec, received });
    });

    // ---------------------------------------------------------------- Warrant Author drafts not entered as a warrant
    const refsSeen = new Set(warrants.map(w => norm(w.referenceNumber)).filter(Boolean));
    arr(snap.waDrafts).forEach((d, i) => {
      const st = s(d.status).toLowerCase();
      if (!st || st === 'draft') return;
      const sw = s(d.swNumber);
      if (sw && refsSeen.has(norm(sw))) return;   // the Warrants entry above covers it
      const id = idOf(d, i);
      const esp = /esp/.test(s(d.type).toLowerCase()) || arr(d.addendums).some(a => s(a.providerKey));
      const what = esp ? 'ESP search warrant' : /residential/.test(s(d.type)) ? 'Residential search warrant' : 'Search warrant';
      const lbl = `${what}${sw ? ' SW ' + sw : ''}`;
      add('warrantAuthor', id, 'doc', { name: `${lbl} (Warrant Author)`, line: 'search_warrants', status: 'stored', date: day(d.updatedAt) || day(d.createdAt), why: `Finalized in Warrant Author (${st.replace(/-/g, ' ')})`, refs: [sw] });
      const served = ['served', 'partial-return', 'fully-returned'].includes(st);
      if (served && !esp) add('warrantAuthor', id, 'return', { name: `Return / inventory — ${lbl}`, line: 'search_warrants', status: 'todo', why: 'Served; return not tracked in VIPER', refs: [sw] });
      if (!esp) return;
      const ads = arr(d.addendums).filter(a => s(a.providerKey));
      (ads.length ? ads : [{ providerKey: '' }]).forEach((a, k) => {
        const prov = s(a.providerKey);
        const line = productionLine(prov) || 'other_digital';
        const done = st === 'fully-returned';
        const rec = add('warrantAuthor', id, 'production:' + (s(a.id) || k), {
          name: `Production (records) — ${prov ? prov.charAt(0).toUpperCase() + prov.slice(1) : 'provider'}${sw ? ' · SW ' + sw : ''}`, line,
          status: done ? 'stored' : served ? 'awaiting' : 'todo',
          why: done ? 'All returns received (Warrant Author)' : st === 'partial-return' ? 'Partly returned' : served ? 'Served; records not received' : 'Not served yet',
          notes: done ? '' : 'To be provided when received', refs: [sw],
        });
        if (rec) wProd.push({ w: { issuedTo: prov }, id, line, rec, received: done });
      });
    });

    // ---------------------------------------------------------------- Parsed provider returns (Google, META, …)
    const returns = obj(snap.returns);
    Object.keys(RETURN_LINES).forEach(mod => {
      arr(returns[mod]).forEach((imp, i) => {
        const id = idOf(imp, i), prov = RETURN_NAMES[mod];
        const acct = s(imp.accountEmail) || s(imp.accountId) || s(imp.username) || s(imp.targetUsername) || s(imp.account) || s(imp.fileName);
        // fill the first production part of a warrant to this provider that hasn't received anything yet
        const re = new RegExp('\\b' + prov.split(' ')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
        const hit = wProd.find(p => !claimed.has(p.rec.key) && !p.received && re.test(s(p.w.issuedTo)));
        if (hit) {
          claimed.add(hit.rec.key);
          hit.rec.status = 'stored'; hit.rec.date = day(imp.importedAt); hit.rec.notes = '';
          hit.rec.why = `${prov} return parsed in VIPER${acct ? ' (' + clip(acct, 60) + ')' : ''}`; delete hit.rec.meta.overdue;
          hit.rec.extra.push({ module: mod, id: String(id), part: 'return', tab: MODULES[mod][1] });
          return;
        }
        add(mod, id, 'return', {
          name: `${prov} account return${acct ? ' — ' + clip(acct, 60) : ''}`, line: RETURN_LINES[mod], status: 'stored',
          date: day(imp.importedAt), why: `${prov} return parsed in VIPER`,
        });
      });
    });

    // ---------------------------------------------------------------- Phone extractions + device exams
    const exams = arr(snap.forensics);
    const examFor = new Map();   // 'cellebrite:<id>' → exam
    exams.forEach(x => { const r = s(x.linkedImportRef); if (/^(cellebrite|datapilot|evidence):/.test(r)) examFor.set(r, x); });
    const extTags = new Set();
    const dfe = (mod, id, dev, exam) => {
      const has = !!(exam && exam.hasReportFile);
      add(mod, id, 'dfe', {
        name: `DFE report — ${dev}`, line: 'rep_dfe', status: has ? 'stored' : 'todo', date: has ? day(exam.lastModified) : '',
        why: has ? 'Exam report attached in Device Exams' : exam ? 'Device exam logged; no report attached' : 'No exam report in VIPER yet',
        serials: exam ? [exam.serialNumber, exam.imei] : [],
      });
    };
    [['cellebrite', arr(snap.cellebrite)], ['datapilot', arr(snap.datapilot)]].forEach(([mod, list]) => {
      list.forEach((imp, i) => {
        if (/^(failed|error|cancel)/i.test(s(imp.status))) return;
        const id = idOf(imp, i), tag = s(imp.evidenceTag);
        const di = obj(imp.deviceInfo);
        const dev = clip(s(imp.deviceLabel) || s(imp.label) || s(imp.deviceName) || [s(di.make), s(di.model)].join(' ').trim() || s(imp.fileName) || 'device', 60);
        const tool = mod === 'datapilot' ? 'DataPilot' : s(imp.sourceTool).toLowerCase() === 'graykey' ? 'GrayKey' : 'Cellebrite';
        if (tag) extTags.add(norm(tag));
        add(mod, id, 'extraction', {
          name: `Phone extraction — ${dev}${tag ? ' (' + clip(tag, 30) + ')' : ''}`, line: 'phone_ext', status: 'stored',
          date: day(imp.createdAt) || day(imp.importedAt), why: `${tool} extraction in VIPER`, barcodes: [tag],
        });
        dfe(mod, id, dev, examFor.get(`${mod}:${s(imp.id)}`) || examFor.get(`${mod}:${i}`));
      });
    });
    exams.forEach((x, i) => {
      const ref = s(x.linkedImportRef);
      if (/^(cellebrite|datapilot):/.test(ref) && recs.some(r => r.key === `viper:${ref}:dfe`)) return;   // shown with its extraction
      const id = idOf(x, i);
      const cat = s(x.deviceCategory).toLowerCase();
      const dev = clip(s(x.makeModel) || cat || 'device', 60) + (s(x.subjectName) ? ` (${clip(x.subjectName, 40)})` : '');
      add('forensics', id, 'extraction', {
        name: `${/computer|laptop|desktop|drive|usb|storage/.test(cat) ? 'Device exam' : 'Device extraction'} — ${dev}`,
        line: /computer|laptop|desktop|drive|usb|storage|server/.test(cat) ? 'computer' : 'phone_ext', status: 'stored',
        date: day(x.acquisitionDate) || day(x.createdAt), why: `Logged in Device Exams${s(x.tool) ? ' (' + clip(x.tool, 30) + ')' : ''}`,
        serials: [x.serialNumber, x.imei],
      });
      dfe('forensics', id, dev, x);
    });

    // ---------------------------------------------------------------- Evidence (and sexual assault kits)
    const EXT_TYPES = ['cellebrite', 'datapilot', 'graykeyextraction'];
    arr(snap.evidence).forEach((e, i) => {
      const id = idOf(e, i), type = s(e.type).toLowerCase(), tag = s(e.tag);
      const desc = clip(s(e.description) || type || 'item', 80);
      const label = `${desc}${tag ? ' (' + clip(tag, 30) + ')' : ''}`;
      const na = e.discoverable === false;
      const files = arr(e.files).map(f => s(f.name) || s(f.fileName) || s(f.originalName)).filter(Boolean);
      if (type === 'sak') {
        const k = obj(e.kit), dt = obj(k.dates), bc = s(k.propertyBarcode);
        const ref = s(k.cosakNumber) ? 'CoSAK ' + s(k.cosakNumber) : bc ? 'kit ' + bc : 'kit ' + (tag || desc);
        add('sak', id, 'kit', { name: `Sexual assault kit — ${ref}`, line: 'pe_items', status: 'stored', date: day(dt.agencyReceived) || day(dt.collected), why: 'Tracked in VIPER (Evidence → sexual assault kit)', barcodes: [bc, tag], refs: [k.cosakNumber] });
        add('sak', id, 'sane', { name: `FNE/SANE report — ${ref}`, line: 'sane', status: 'todo', why: `Exam${s(k.facility) ? ' at ' + clip(k.facility, 60) : ''}; report not in VIPER`, refs: [k.cosakNumber] });
        if (s(k.reportingOption || 'le') !== 'le') return;   // medical / anonymous report: the kit is not tested
        const res = day(dt.resultsReceived), sub = day(dt.labSubmitted);
        if (!res && !sub) return;
        add('sak', id, 'lab', {
          name: `Lab results — ${ref}${s(k.lab) ? ' (' + clip(k.lab, 40) + ')' : ''}`, line: 'other_forensic',
          status: res ? 'stored' : 'awaiting', date: res || sub,
          why: res ? `Results received ${fmt(res)}` : `Submitted to the lab ${fmt(sub)}; results pending`,
          notes: res ? '' : 'Lab results pending; to be provided when received', refs: [k.labCaseNumber, k.cosakNumber],
        });
        return;
      }
      if (EXT_TYPES.includes(type) && tag && extTags.has(norm(tag))) return;   // the extraction above is the same thing
      const why = na ? 'Marked not discoverable in VIPER' : 'In VIPER Evidence';
      const notes = e.csamSensitive ? 'Contains CSAM: make available for inspection; never share copies' : '';
      const e01 = files.filter(f => /\.e0?1$/i.test(f));
      let line;
      if (e01.length) line = 'computer';
      else if (EXT_TYPES.includes(type)) line = 'phone_ext';
      else if (type === 'photo') line = 'photos';
      else if (type === 'video') line = SURV_RE.test(desc) ? 'surveillance' : 'video';
      else if (type === 'audio') line = 'audio';
      else if (type === 'warrantreturn') line = productionLine(desc) || 'other_digital';
      else { line = D.categorize(desc); if (line === 'unsorted' && files.length) line = D.categorize(files[0].replace(/\.[^.]+$/, '')); if (line === 'unsorted') line = 'other_docs'; }
      add('evidence', id, 'item', { name: label, line, cls: na ? 'na' : 'disc', status: 'stored', date: day(e.createdAt), why, notes, barcodes: [tag], meta: na ? { viperNa: true } : {} });
      if (e01.length && !na) add('evidence', id, 'dfe', { name: `DFE report — ${desc}`, line: 'rep_dfe', status: 'todo', why: 'Computer image in VIPER; no exam report yet', barcodes: [tag] });
    });

    // ---------------------------------------------------------------- Firearms (one per gun: by serial number)
    const guns = new Map();
    arr(snap.firearms).forEach((f, i) => {
      const sn = s(f.serialNumber), k = norm(sn) || 'id:' + idOf(f, i);
      if (!guns.has(k)) guns.set(k, { id: norm(sn) ? 'sn-' + norm(sn) : idOf(f, i), what: [s(f.make), s(f.model)].join(' ').trim() || s(f.type) || 'firearm', cal: s(f.caliber), sn, from: '' });
    });
    arr(snap.suspects).forEach(p => arr(p.firearms).forEach(f => {
      const sn = s(f.serialNumber), k = norm(sn);
      if (!k || guns.has(k)) return;   // without a serial there is nothing to tie it to
      guns.set(k, { id: 'sn-' + k, what: s(f.makeModel) || 'firearm', cal: s(f.calibre || f.caliber), sn, from: personName(p) });
    }));
    guns.forEach(g => {
      const lbl = `${clip(g.what, 50)}${g.cal ? ' ' + clip(g.cal, 15) : ''}${g.sn ? ' SN ' + clip(g.sn, 30) : ''}`;
      const why = g.from ? `Listed on suspect ${clip(g.from, 40)}; uncheck if it was not seized` : 'In VIPER Firearms';
      add('firearms', g.id, 'tests', { name: `Firearm tests (NIBIN / trace / test fire) — ${lbl}`, line: 'other_forensic', status: 'todo', why, serials: [g.sn] }, g.from ? 'suspects' : undefined);
      add('firearms', g.id, 'ccic', { name: `CCIC Validated Impounded — ${lbl}`, line: 'ncic', status: 'todo', why, serials: [g.sn] }, g.from ? 'suspects' : undefined);
    });

    // ---------------------------------------------------------------- Consent searches
    const anyExtraction = recs.some(r => r.line === 'phone_ext' || r.line === 'computer');
    arr(snap.consents).forEach((cs, i) => {
      if (cs.consentGiven === false) return;
      const id = idOf(cs, i), who = clip(cs.consentingParty, 50) || 'unknown party', when = day(cs.dateTime);
      const verbal = s(cs.consentType).toLowerCase() === 'verbal';
      const hasForm = Array.isArray(cs.attachedFiles) && cs.attachedFiles.length > 0;
      add('consentSearch', id, 'form', {
        name: `${verbal ? 'Verbal consent (no form)' : 'Consent to search form'} — ${who}${when ? ' ' + fmt(when) : ''}`, line: 'consent',
        cls: verbal ? 'na' : 'disc', status: hasForm ? 'stored' : 'todo', date: when,
        why: verbal ? 'Verbal consent: no form to discover' : hasForm ? 'Signed form attached in VIPER' : 'No signed form attached in VIPER',
        meta: verbal ? { viperNa: true } : {},
      });
      if (DEVICE_RE.test(`${s(cs.scopeOfSearch)} ${s(cs.itemsFound)}`) && !anyExtraction) {
        add('consentSearch', id, 'extraction', { name: `Extraction expected from consent — ${who}`, line: 'phone_ext', status: 'todo', date: when, why: 'Consent covers a device; no extraction in VIPER yet' });
      }
    });

    // ---------------------------------------------------------------- Field work
    arr(snap.fieldwork).forEach((f, i) => {
      const id = idOf(f, i), preset = s(f.preset).toLowerCase(), fl = obj(f.fields), when = day(f.occurredAt) || day(f.timestamp);
      const who = clip(s(fl.personInterviewed) || s(fl.subject), 50);
      const label = s(f.presetLabel) || preset || 'Field work';
      const media = arr(f.media);
      if (preset === 'interview' || preset === 'knock-and-talk') {
        add('fieldwork', id, 'interview', { name: `${label}${who ? ' — ' + who : ''}${when ? ' ' + fmt(when) : ''}`, line: 'witness_int', status: 'stored', date: when, why: `Logged in Field Work${media.length ? ' with ' + plural(media.length, 'file') : ''}` });
      }
      const kinds = {};
      media.forEach(m => { const k = ['photo', 'video', 'audio'].includes(s(m.kind)) ? s(m.kind) : 'document'; (kinds[k] = kinds[k] || []).push(m); });
      Object.keys(kinds).forEach(k => {
        if ((preset === 'interview' || preset === 'knock-and-talk') && k === 'audio') return;   // the interview item above
        const list = kinds[k], na = list.every(m => m.discoverable === false);
        const line = k === 'photo' ? 'photos' : k === 'video' ? (preset === 'surveillance' || SURV_RE.test(s(f.notes)) ? 'surveillance' : 'video') : k === 'audio' ? 'audio' : 'other_docs';
        add('fieldwork', id, 'media:' + k, {
          name: `${label} ${k === 'document' ? 'documents' : k === 'photo' ? 'photos' : k}${who ? ' — ' + who : ''}${when ? ' ' + fmt(when) : ''} (${list.length})`,
          line, cls: na ? 'na' : 'disc', status: 'stored', date: when, why: na ? 'Marked not discoverable in Field Work' : `${plural(list.length, 'file')} in Field Work`, meta: na ? { viperNa: true } : {},
        });
      });
    });

    // ---------------------------------------------------------------- People
    const ppl = [['victims', arr(snap.victims)], ['witnesses', arr(snap.witnesses)], ['involvedPersons', arr(snap.involved)]];
    ppl.forEach(([tab, list]) => list.forEach(p => {
      const nm = personName(p);
      if (!nm || !s(p.statement) || tab === 'involvedPersons') return;
      add('people', nameKey(nm), 'statement', { name: `Written statement — ${clip(nm, 60)}`, line: 'written_stmt', status: 'stored', why: `Statement recorded in VIPER (${tab === 'victims' ? 'Victims' : 'Witnesses'})` }, tab);
    }));
    const nPeople = ppl.reduce((n, [, l]) => n + l.filter(p => personName(p)).length, 0);
    if (nPeople) add('people', 'all', 'witness_list', { name: 'Witness list (from VIPER)', line: 'witness_list', status: 'todo', why: `${plural(nPeople, 'person')} in VIPER; use Witness list to make it`, meta: { count: nPeople } });

    // ---------------------------------------------------------------- Suspects
    arr(snap.suspects).forEach(p => {
      const nm = personName(p); if (!nm) return;
      const k = nameKey(nm);
      const rap = obj(p.rapSheet);
      if (s(rap.fileName) || s(rap.filePath) || s(rap.path)) add('suspects', k, 'ncic', { name: `Criminal history (NCIC / CCIC) — ${clip(nm, 60)}`, line: 'ncic', status: 'stored', why: 'Rap sheet on file in VIPER' });
      const nh = arr(p.criminalHistory).length;
      if (nh) add('suspects', k, 'priors', { name: `Prior convictions — ${clip(nm, 60)}`, line: 'prior_conv', status: 'todo', why: `${nh} criminal history ${nh === 1 ? 'entry' : 'entries'} in VIPER; certified copies must be requested` });
    });

    // ---------------------------------------------------------------- RMS (digital evidence listed in reports; officers)
    const officers = [], rmsProperty = [];
    arr(snap.rmsImports).forEach((r, i) => {
      const rn = s(r.reportNumber) || s(r.fileName) || '#' + i;
      arr(r.narratives).forEach(n => {
        const o = splitOfficer(n.officer, n.badge);
        if (o && !officers.some(x => D.sameOfficer(x, o))) officers.push(o);
      });
      arr(r.digital).forEach(g => {
        const desc = clip(s(g.description) || s(g.phoneNumber), 80); if (!desc) return;
        const cat = D.categorize(desc);
        const line = cat !== 'unsorted' && D.LINES[cat] && D.LINES[cat].section === 'digital' ? cat : 'other_digital';
        add('rmsImport', nameKey(rn) + '|' + nameKey(desc).slice(0, 60), 'digital', { name: `${desc} (RMS ${clip(rn, 30)})`, line, status: 'stored', date: day(r.reportDate), why: 'Listed as digital evidence in the RMS report' });
      });
      arr(r.property).forEach(p => {
        const sn = s(p.serial) || s(p.serialNumber);
        rmsProperty.push({ report: rn, desc: clip([s(p.description), s(p.make), s(p.model)].filter(Boolean).join(' '), 80), serial: sn });
      });
    });

    // ---------------------------------------------------------------- Reports / PC narrative
    const rep = obj(snap.report);
    if (s(String(rep.content || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' '))) {
      add('reports', 'report', 'pros_report', { name: 'Case report (VIPER Reports)', line: 'pros_report', status: 'stored', date: day(rep.lastSaved), why: 'Written in VIPER Reports' });
    }
    const pc = obj(snap.pcNarrative);
    if (s(pc.body)) add('reports', 'pc', 'affidavit', { name: 'Probable cause affidavit (VIPER PC narrative)', line: 'affidavit', status: 'stored', date: day(pc.updatedAt), why: 'Case probable cause written in VIPER (uncheck if no arrest affidavit was made from it)' }, 'warrantAuthor');

    // ---------------------------------------------------------------- CyberTips
    const ispWarrant = recs.some(r => r.line === 'isp_records' && r.module !== 'cyberTips');
    arr(snap.cyberTips).forEach((t, i) => {
      const rn = s(t.reportNumber), id = rn || idOf(t, i);
      const esp = clip(s(obj(t.esp).name) || s(t.esp), 40);
      add('cyberTips', id, 'report', { name: `NCMEC CyberTip ${rn ? '#' + rn : clip(t.fileName, 40)}${esp ? ' (' + esp + ')' : ''}`, line: 'other_digital', status: 'stored', date: day(t.receivedDate), why: 'CyberTip report in VIPER', refs: [rn] });
      const files = Array.isArray(t.uploadedFiles) ? t.uploadedFiles : [];
      if (files.length) {
        add('cyberTips', id, 'files', {
          name: `${rn ? 'CyberTip #' + rn : 'CyberTip'} reported files (${files.length}) — inspection only`, line: 'other_digital', cls: 'na', status: 'stored', date: day(t.receivedDate),
          why: 'Contraband files: made available for inspection, never sent', notes: 'Contraband files: make available for inspection; never share copies', meta: { viperNa: true },
        });
      }
      const ips = new Set();
      files.forEach(f => [].concat(f && f.sourceIps || [], f && f.ip || []).forEach(x => { if (s(x)) ips.add(s(x)); }));
      [].concat(t.ips || [], t.ipAddresses || []).forEach(x => { if (s(x)) ips.add(s(typeof x === 'object' ? x.ip : x)); });
      const tipRef = rn ? 'CyberTip #' + rn : 'CyberTip';
      if (ips.size && !ispWarrant) add('cyberTips', id, 'isp', { name: `ISP subscriber records — ${tipRef} (${ips.size} IP address${ips.size === 1 ? '' : 'es'})`, line: 'isp_records', status: 'todo', why: 'IP addresses in the tip; no ISP warrant or order in VIPER' });
    });

    // ---------------------------------------------------------------- Prosecution (header facts, not items)
    const pr = obj(snap.prosecution);
    const next = arr(pr.courtDates).map(d => ({ date: day(d.date), time: s(d.time), type: s(d.type), courtroom: s(d.courtroom) })).filter(d => d.date && d.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0] || null;
    const courtCaseNo = s(pr.courtCaseNumber), daName = s(pr.daAssigned);

    return { recs, officers, rmsProperty, court: { courtCaseNo, daName, next } };
  }

  // "SMITH, JOHN" / "John Smith" / "Ofc. J. Smith" → { last, first, rmsNo }
  function splitOfficer(raw, badge) {
    let t = s(raw).replace(/^(ofc|officer|det|detective|sgt|sergeant|cpl|corporal|lt|lieutenant|deputy|dep|agent|tpr|trooper)\.?\s+/i, '').replace(/\s+\d{2,}$/, '').trim();
    if (!t || /[0-9]/.test(t) || t.length > 60) return null;
    const tc = w => w.replace(/\b([a-z])([a-z']*)/gi, (m, a, b) => a.toUpperCase() + b.toLowerCase());
    let last, first;
    if (t.includes(',')) { [last, first] = t.split(',').map(x => x.trim()); }
    else { const w = t.split(/\s+/); last = w.pop(); first = w.join(' '); }
    if (!last) return null;
    return { last: tc(last), first: tc(first || ''), rmsNo: s(badge).slice(0, 12), employeeId: '' };
  }

  /** Rows for the witness list the DA form asks for (parent/guardian info, DOBs, addresses). Suspects are left out. */
  function witnessList(snapIn, officers) {
    const snap = obj(snapIn);
    const today = day(snap.today) || D.todayISO();
    const rows = [];
    const age = dob => {
      const d = day(dob); if (!d) return null;
      const [y, m, dd] = d.split('-').map(Number), [ty, tm, td] = today.split('-').map(Number);
      return ty - y - ((tm < m || (tm === m && td < dd)) ? 1 : 0);
    };
    [['Victim', arr(snap.victims)], ['Witness', arr(snap.witnesses)], ['Involved person', arr(snap.involved)]].forEach(([role, list]) => list.forEach(p => {
      const name = personName(p); if (!name) return;
      const a = age(p.dob);
      rows.push({
        role, name, dob: day(p.dob), age: a, juvenile: a != null && a < 18,
        address: [s(p.address), s(p.addressCityStateZip)].filter(Boolean).join(', '),
        phone: s(p.phone), guardian: s(p.guardian) || s(p.parentGuardian) || '',
      });
    }));
    arr(officers).forEach(o => {
      if (o.inWitness === false && o.expected === false) return;
      const name = [s(o.first), s(o.last)].filter(Boolean).join(' ');
      if (name) rows.push({ role: 'Officer', name, dob: '', age: null, juvenile: false, address: '', phone: '', guardian: '', badge: s(o.badge) || s(o.rmsNo) });
    });
    return rows;
  }

  const moduleLabel = m => (MODULES[m] ? MODULES[m][0] : m);
  const moduleTab = m => (MODULES[m] ? MODULES[m][1] : null);

  return Object.freeze({ MODULES, derive, witnessList, splitOfficer, productionLine, moduleLabel, moduleTab, norm });
}));
