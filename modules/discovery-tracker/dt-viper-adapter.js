/* VIPER ⇄ Discovery Tracker adapter.
 *
 * Pure functions, no I/O. Load next to ../src/core.js:
 *   const D = require('../src/core.js');
 *   const V = require('./viper-adapter.js');
 *
 * VIPER shapes used here were read from a VIPER 5.6.15 case snapshot (cases/<case#>/.case-snapshot.json):
 *   moduleData.suspects[] / victims[] / involvedPersons[]   { name: "Last, First Middle", role, rmsRole, … }
 *   moduleData.rmsImports[]                                  { reportNumber, reportType, supplementNo, fileName,
 *                                                              narratives[{officer, badge, text}], personsInvolved[{involvement, name}] }
 *   moduleData.prosecution.intakeChecklist                   { header, checks{…:bool}, statuses{…:{status, detail}}, notes }
 *   (sharedData.viperCaseProsecution mirrors moduleData.prosecution)
 * If VIPER's field names change, only this file needs updating.
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------ checklist keys
  // VIPER intakeChecklist key → Discovery Tracker line id (src/core.js SECTIONS). Intake form only; VIPER has no FCU form yet.
  const CHECKS = {
    witnessList: 'witness_list', caseSummary: 'pros_report', criminalHistory: 'ncic', arrestAffidavit: 'affidavit',
    confirmatoryId: 'confirm_id', bodyCamUploaded: 'bwc', reportsShared: 'reports',
  };
  const STATUSES = {
    victimInterview: 'victim_int', defendantInterview: 'def_int', codefInterview: 'codef_int', forensicInterview: 'forensic_int',
    writtenStatements: 'written_stmt', mirandaWaivers: 'miranda', proofOfValue: 'proof_value', courtOrders: 'court_orders',
    searchWarrants: 'search_warrants', priorConvictions: 'prior_conv', originalTheftReport: 'orig_theft',
    assistingAgencyReports: 'assist_agency', priorReports: 'prior_reports', photos: 'photos', surveillanceVideo: 'surveillance',
    call911: 'call911', cadReport: 'cad', radioTraffic: 'radio', otherDigital: 'other_digital', medicalReleases: 'med_release',
    sbiForms: 'sbi', medicalRecords: 'med_records', saneReport: 'sane', csiReports: 'csi', bloodBreath: 'blood_breath',
    drugTests: 'drug_test', otherForensic: 'other_forensic',
  };
  // VIPER status value ⇄ the DA form's dropdown text (core.js DD_VALUES)
  const TO_DD = { in_file: 'In File', requested: 'Requested', na: 'N/A', other: 'Other (specify below)' };
  const FROM_DD = { 'In File': 'in_file', Requested: 'requested', 'N/A': 'na', 'Other (specify below)': 'other' };

  /** Discovery Tracker case → VIPER intakeChecklist. Values come from the tracked items (computeLine), including manual
   *  overrides. Keeps VIPER-only fields (createdAt, lastExport) from `existing`. Lines with no items print N/A (blankNA). */
  function toViperIntake(D, c, existing, opts) {
    const blankNA = !opts || opts.blankNA !== false;
    const prev = existing || {};
    const checks = {}, statuses = {};
    Object.entries(CHECKS).forEach(([k, id]) => { checks[k] = !!D.computeLine(c, id).value; });
    Object.entries(STATUSES).forEach(([k, id]) => {
      const r = D.computeLine(c, id);
      const v = r.value || (blankNA && !r.manual ? 'N/A' : '');
      const s = { status: FROM_DD[v] || '' };
      if (r.other) s.detail = r.other;       // VIPER allows a note on any status, not just Other
      statuses[k] = s;
    });
    return Object.assign({}, prev, {
      version: prev.version || 1,
      updatedAt: new Date().toISOString(),
      header: Object.assign({}, prev.header, {
        defendants: (c.defendants || []).join('; '),
        agency: c.agency || (prev.header || {}).agency || '',
        agencyCaseNumber: c.caseNo,
        assistingAgencies: c.assistAgency || '',
        caseNumbers: c.assistCaseNos || '',
      }),
      checks, statuses,
      notes: D.notesFor(c, 'I', true).join('\n'),
    });
  }

  /** VIPER intakeChecklist (filled by hand) → Discovery Tracker lineOverrides, so nothing typed into VIPER is lost.
   *  Only non-empty values become overrides; everything else stays automatic. */
  function overridesFromViperIntake(intake) {
    const ov = {};
    if (!intake) return ov;
    Object.entries(CHECKS).forEach(([k, id]) => { if (intake.checks && typeof intake.checks[k] === 'boolean') ov[id] = { value: intake.checks[k], text: '' }; });
    Object.entries(STATUSES).forEach(([k, id]) => {
      const s = intake.statuses && intake.statuses[k];
      if (s && TO_DD[s.status]) ov[id] = { value: TO_DD[s.status], text: s.detail || '' };
    });
    return ov;
  }

  // ------------------------------------------------------------------ people (interview sorting)
  /** Defendants and victims for D.parseEcom / parseLF / parsePortalText (opts.defendants / opts.victims).
   *  Suspects → defendants; victims module + RMS persons whose involvement says victim → victims. */
  function peopleFromViper(snapshot) {
    const md = (snapshot && snapshot.moduleData) || {};
    const names = list => (list || []).map(p => String(p && p.name || '').trim()).filter(Boolean);
    const defendants = names(md.suspects);
    const victims = names(md.victims);
    (md.rmsImports || []).forEach(r => (r.personsInvolved || []).forEach(p => {
      const inv = String(p.involvement || '').toLowerCase(), n = String(p.name || '').trim();
      if (!n) return;
      if (/victim/.test(inv) && !victims.includes(n)) victims.push(n);
      if (/suspect|arrest|defendant/.test(inv) && !defendants.includes(n)) defendants.push(n);
    }));
    return { defendants, victims };
  }

  // ------------------------------------------------------------------ RMS supplements (the list RMS can't export)
  /** Supplements VIPER has imported from RMS for this case: [{ n, officer, badge, fileName, reportType }].
   *  Feeds core rmsSuppCheck via c.checks.rms.known, so every supplement VIPER knows about is checked against the Portal. */
  function suppsFromViper(snapshot, caseNo) {
    const cd = String(caseNo || '').replace(/\D/g, '');
    const out = [];
    ((snapshot && snapshot.moduleData && snapshot.moduleData.rmsImports) || []).forEach(r => {
      if (cd && String(r.reportNumber || '').replace(/\D/g, '') !== cd) return;   // another case's report
      const isSupp = /supp/i.test(r.reportType || '');
      const n = parseInt(String(r.supplementNo || '').replace(/^\D*/, ''), 10);
      const nar = (r.narratives || [])[0] || {};
      out.push({ n: isSupp && !isNaN(n) ? n : isSupp ? null : 0, officer: nar.officer || '', badge: nar.badge || '', fileName: r.fileName || '', reportType: r.reportType || '' });
    });
    return out;
  }
  /** Put VIPER's known supplements on a Discovery Tracker case before computing checks. */
  function applyKnownSupps(c, supps) {
    const known = supps.filter(s => s.n != null && s.n > 0).map(s => s.n);
    c.checks = c.checks || {};
    c.checks.rms = Object.assign({}, c.checks.rms, { known: [...new Set(known)].sort((a, b) => a - b), viperUnnumbered: supps.filter(s => s.n == null).length });
    return c;
  }

  const API = { CHECKS, STATUSES, TO_DD, FROM_DD, toViperIntake, overridesFromViperIntake, peopleFromViper, suppsFromViper, applyKnownSupps };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.ViperDT = API;
})(typeof window !== 'undefined' ? window : globalThis);
