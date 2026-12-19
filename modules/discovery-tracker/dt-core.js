/* Discovery Tracker — core logic (pure functions; also loadable in Node for testing) */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- checklist definition
  // [id, label, type ('check'|'dd'|'app'), forms ('I' intake, 'F' FCU), docx label key (normalized prefix)]
  const SECTIONS = [
    { id: 'general', title: 'General Requirements', lines: [
      ['witness_list', 'Witness list (parent/guardian info, DOBs, addresses)', 'check', 'IF', 'witnesslist'],
      ['pros_report', 'Prosecution Report / Case Summary', 'check', 'IF', 'prosecutionreport'],
      // the rest of the prosecution packet: not part of the report itself, but required with it
      ['pros_custody', 'Custody forms (Custody Report, Initial Arrest)', 'sub', 'IF', '', 'pros_report'],
      ['pros_detention', 'Detention / jail log', 'sub', 'IF', '', 'pros_report'],
      ['pros_prints', 'Fingerprints', 'sub', 'IF', '', 'pros_report'],
      ['pros_dnd', 'DO NOT DISCOVER sheet (1st JD: DA only)', 'sub', 'IF', '', 'pros_report'],
      ['pros_misd_intake', 'Jeffco Misdemeanor Intake Form', 'sub', 'IF', '', 'pros_report'],
      ['ncic', 'NCIC / CCIC', 'check', 'IF', 'ncicccic'],
      ['affidavit', 'Affidavit (warrantless arrest or arrest warrant)', 'check', 'IF', 'affidavitinsupport'],
      ['confirm_id', 'Confirmatory ID', 'check', 'IF', 'confirmatoryid'],
    ] },
    { id: 'reports', title: 'Police Reports and Video', lines: [
      ['bwc', 'Body worn camera footage uploaded', 'check', 'IF', 'bodyworncamera'],
      ['reports', 'RMS Reports', 'check', 'IF', 'reportselectronically', null, 'Reports electronically shared'],
      ['rep_dfe', 'DFE report(s)', 'sub', 'IF', '', 'reports'],
      ['rep_outside_le', 'Outside LE agency report(s)', 'sub', 'IF', '', 'reports'],
      ['rep_dhs', 'DHS report(s)', 'sub', 'IF', '', 'reports'],
      ['rep_outside_other', 'Outside other report(s)', 'sub', 'IF', '', 'reports'],
    ] },
    { id: 'interviews', title: 'Interviews / Statements', lines: [
      ['victim_int', 'Victim interview(s)', 'dd', 'IF', 'victiminterview'],
      ['witness_int', 'Witness interview(s)', 'track', 'IF', ''],
      ['def_int', 'Defendant interview', 'dd', 'IF', 'defendantinterview'],
      ['codef_int', 'Co-def interview(s)', 'dd', 'IF', 'codefinterview'],
      ['forensic_int', 'Forensic interview(s)', 'dd', 'IF', 'forensicinterview'],
      ['written_stmt', 'Written statement(s)', 'dd', 'IF', 'writtenstatement'],
      ['miranda', 'Miranda waiver(s)', 'dd', 'IF', 'mirandawaiver'],
    ] },
    { id: 'misc', title: 'Miscellaneous', lines: [
      ['proof_value', 'Proof of value (theft, criminal mischief, etc.)', 'dd', 'IF', 'proofofvalue'],
      ['court_orders', 'Court orders', 'dd', 'I', 'courtorders'],
      ['search_warrants', 'Search warrants', 'dd', 'I', 'searchwarrants'],
      ['consent', 'Consent to search form(s)', 'track', 'I', ''],
      ['prior_conv', 'Prior convictions', 'dd', 'IF', 'priorconvictions'],
    ] },
    { id: 'otherle', title: 'Other Law Enforcement', lines: [
      ['orig_theft', 'Original report of theft', 'dd', 'IF', 'originalreportoftheft'],
      ['assist_agency', 'Assisting agency reports and electronic discovery', 'dd', 'IF', 'assistingagencyreports'],
      ['prior_reports', 'Prior reports / calls for service', 'dd', 'IF', 'priorreports'],
    ] },
    { id: 'digital', title: 'Digital Evidence', lines: [
      ['photos', 'Photos', 'dd', 'IF', 'photos'],
      ['mugshots', 'Mug shots / booking photos', 'sub', 'IF', '', 'photos'],
      ['surveillance', 'Surveillance video', 'dd', 'IF', 'surveillancevideo'],
      ['video', 'Video (cell phone, other video)', 'sub', 'IF', '', 'other_digital'],
      ['call911', '911 call', 'dd', 'IF', '911call'],
      ['cad', 'CAD report', 'dd', 'IF', 'cadreport'],
      ['radio', 'Radio traffic', 'dd', 'IF', 'radiotraffic'],
      ['other_digital', 'Other digital evidence (phone extractions, CDRs, etc.)', 'dd', 'IF', 'otherdigitalevidence'],
      ['rec_calls', 'Recorded phone calls', 'sub', 'IF', '', 'other_digital'],
      ['jail_calls', 'Jail calls / visits / messages', 'sub', 'IF', '', 'other_digital'],
      ['phone_ext', 'Phone / tablet extractions', 'sub', 'IF', '', 'other_digital'],
      ['cdr', 'CDRs / call detail records', 'sub', 'IF', '', 'other_digital'],
      ['tower', 'Cell tower / location / geofence data', 'sub', 'IF', '', 'other_digital'],
      ['gps', 'GPS / ankle monitor / tracker data', 'sub', 'IF', '', 'other_digital'],
      ['social', 'Social media records', 'sub', 'IF', '', 'other_digital'],
      ['cloud', 'Cloud / email account returns', 'sub', 'IF', '', 'other_digital'],
      ['messages', 'Text messages / emails / screenshots', 'sub', 'IF', '', 'other_digital'],
      ['computer', 'Computer / storage media forensics', 'sub', 'IF', '', 'other_digital'],
      ['vehicle_data', 'Vehicle data (EDR, infotainment)', 'sub', 'IF', '', 'other_digital'],
      ['lpr', 'License plate reader data', 'sub', 'IF', '', 'other_digital'],
      ['drone', 'Drone footage', 'sub', 'IF', '', 'other_digital'],
      ['smart_dev', 'Smart home / wearable / IoT data', 'sub', 'IF', '', 'other_digital'],
      ['isp_records', 'Internet provider / IP records', 'sub', 'IF', '', 'other_digital'],
      ['digital_fin', 'Payment app / cryptocurrency records', 'sub', 'IF', '', 'other_digital'],
      ['audio', 'Other audio recordings', 'sub', 'IF', '', 'other_digital'],
    ] },
    { id: 'medical', title: 'Medical Records', lines: [
      ['med_release', 'Medical release(s)', 'dd', 'I', 'medicalrelease'],
      ['sbi', 'SBI form(s)', 'dd', 'I', 'sbiform'],
      ['med_records', 'Medical records', 'dd', 'I', 'medicalrecords'],
      ['sane', 'FNE/SANE report and photos', 'dd', 'I', 'fnesane'],
    ] },
    { id: 'expert', title: 'Expert / Scientific Reports', lines: [
      ['csi', 'CSI reports', 'dd', 'I', 'csireports'],
      ['blood_breath', 'Blood/breath test', 'dd', 'I', 'bloodbreath'],
      ['drug_test', 'Drug test results', 'dd', 'I', 'drugtest'],
      ['other_forensic', 'Other forensic tests (DNA, firearms, fingerprints, etc.)', 'dd', 'I', 'otherforensic'],
      ['coroner', 'Coroner / autopsy report(s)', 'track', 'I', ''],
    ] },
    { id: 'financial', title: 'Financial Crimes Records', lines: [
      ['bank_stmts', 'All bank statements and returns', 'dd', 'F', 'allbankstatements'],
      ['coa', 'Certificates of Authenticity of all returns', 'dd', 'F', 'certificatesofauthenticity'],
      ['records_aff', 'All records affidavits and warrants signed', 'dd', 'F', 'allrecordsaffidavits'],
      ['business_records', 'Any victim/defendant business records', 'dd', 'F', 'anyvictimdefendantbusiness'],
      ['civil_case', 'Civil case(s) records', 'dd', 'F', 'civilcase'],
      ['dossier_dmv', 'Certified dossier or DMV with photo', 'dd', 'F', 'certifieddossier'],
    ] },
    { id: 'physical', title: 'Physical Evidence (Qtel / PE List)', app: true, lines: [
      ['pe_list', 'Property Evidence List (PDF to Portal)', 'app', '', ''],
      ['pe_items', 'Property items', 'app', '', ''],
    ] },
    { id: 'other', title: 'Other Documents (not on checklist)', app: true, lines: [
      ['vehicle', 'Vehicle impound / towing', 'app', '', ''],
      ['other_docs', 'Other documents', 'app', '', ''],
      ['unsorted', 'Unsorted — needs a category', 'app', '', ''],
    ] },
  ];

  const LINES = {};
  SECTIONS.forEach(s => s.lines.forEach(l => {
    LINES[l[0]] = { id: l[0], label: l[1], type: l[2], forms: l[3], key: l[4], into: l[5] || null, formLabel: l[6] || l[1], section: s.id, sectionTitle: s.title };
  }));
  // 'sub' lines aren't on the DA form; their items count toward the parent ('into') line.
  const CHILDREN = {};
  Object.values(LINES).forEach(L => { if (L.into) (CHILDREN[L.into] = CHILDREN[L.into] || []).push(L.id); });
  const isFormLine = L => L.type === 'check' || L.type === 'dd';

  const DD_VALUES = ['In File', 'Requested', 'N/A', 'Other (specify below)'];
  const STATUSES = ['todo', 'awaiting', 'stored', 'discovered'];
  const STATUS_LABEL = { todo: 'To Do', awaiting: 'Requested / Awaiting', stored: 'Stored', discovered: 'Discovered' };
  const STATUS_RANK = { todo: 0, awaiting: 1, stored: 2, discovered: 3 };

  // ---------------------------------------------------------------- auto-categorize by name
  // Order matters: first match wins.
  // Names are lower-cased, "_" → space, and a trailing RMS "SUPP DOCS 12345" is removed before matching.
  const CATEGORY_RULES = [
    [/(^|\D)\d{10}[ -]\d{8}[ -]\d{6}\b/, 'rec_calls'], // phone recorder files: name_phone_date_time.m4a
    [/do not discover/, 'pros_dnd'],                  // 1st JD packet sheet: goes to the DA, not on to the defense
    [/^snapshot \d{4} \d{1,2} \d{1,2}\b|mug ?shots?|booking photo/, 'mugshots'],
    [/discovery checklist/, 'other_docs'],
    [/^docs? email\b|^email\b/, 'other_docs'],
    // an RMS report saved without its report name ("Case 202500777 - 10082026"): the user says which report it is
    [/^case \d{6,}(\s*-\s*\d{6,8})?$/, 'reports'],
    // custody: a Custody Report, or the RMS Initial Arrest (AA…) made when someone is physically taken into custody
    // a request for something (lab request, records request email, SBI request fax) is correspondence, not the thing itself
    [/\brequest(s|ed)?\b/, 'other_docs'],
    [/autopsy|coroner|medical examiner|\bome\b|death certificate/, 'coroner'],
    [/probable cause/, 'affidavit'],                  // PC statement = the warrantless-arrest affidavit
    [/custody report|warrant custody|^initial arrest\b|\barrest aa\d/, 'pros_custody'],
    [/detention log|jail log/, 'pros_detention'],
    [/misd\w* intake/, 'pros_misd_intake'],          // Jeffco's misdemeanor intake form (warrants)
    [/^fingerprints\b(?!.*(comparison|latent|exam))/, 'pros_prints'],
    [/case dispo/, 'other_docs'],                     // final disposition from the DA after a plea: Laserfiche only, never discovered
    [/evidence list|\bpe list\b|property evidence list/, 'pe_list'],
    // inventory / evidence receipts are search warrant addendums listing what was taken
    [/inventory (receipt|return)|evidence receipt|warrant return/, 'search_warrants'],
    // CCIC entries for impounded guns
    [/validated impound/, 'ncic'],
    [/^vehicle (impound|notice|hold|release|tow)|impound|\btow(ing|ed)?\b|hold or release/, 'vehicle'],
    [/consent/, 'consent'],
    [/witness list/, 'witness_list'],
    [/\bdfe\b|digital forensic (exam|examination|report)/, 'rep_dfe'],
    [/prosrep|prosec+ution rep|pros rep|case summary|case filing/, 'pros_report'],
    [/records? affidavit|business records affidavit/, 'records_aff'],
    [/certificates? of authenticity|\bcoa\b/, 'coa'],
    [/\bbank\b|account statement/, 'bank_stmts'],
    [/\bcivil\b/, 'civil_case'],
    [/dossier/, 'dossier_dmv'],
    [/ccic|ncic|criminal history|rap sheet|\bhist\b|\bdor\b|\bdmv\b/, 'ncic'],
    [/court order/, 'court_orders'],
    // file names often put the type first ("Warrants_Arrest Hale, Corey")
    [/arrest warrant|warrants? arrest|warrant for arrest/, 'affidavit'],
    [/affidavit.*(production|search|application|prtt|gps|tracker|records)|(search|production).*affidavit|warrants? (search|affidavit)/, 'search_warrants'],
    [/affidavit/, 'affidavit'],
    [/confirmatory|line ?up|photo array|show ?up/, 'confirm_id'],
    [/latent|fingerprint comparison|\bdna\b|firearm|ballistic|nibin|crime lab|\bcbi\b|\betrace\b|\batf\b/, 'other_forensic'],
    // another agency's report ("Docs_Other LE Agency …"); an "FI" there is a field interview card
    [/\ble agency\b|(outside|other|outside of|another) (le|law enforcement|police|agency|pd)\b.*report|(outside|other) agency|\bpd report|police department report/, 'rep_outside_le'],
    [/\bsummons\b|\bbond\b/, 'pros_custody'],         // after the LE agency rule: another agency's summons is their report
    [/\b(crash|accident|traffic) report\b/, 'reports'],
    [/\bpawn\b|leads ?online/, 'other_digital'],
    [/forensic interview|ralston|\bcac\b/, 'forensic_int'],
    [/co-?def/, 'codef_int'],
    [/(suspect|defendant)\b.*interview|interview.*\b(suspect|defendant)/, 'def_int'],
    [/victim.*interview|interview.*victim/, 'victim_int'],
    // anyone else's interview is a witness interview unless the case's victim/defendant names say otherwise
    [/interview|proffer/, 'witness_int'],
    [/body ?worn|\bbwc\b|body ?cam|axon body|in-?car|dash ?cam|fleet/, 'bwc'],
    [/\bdhs\b|human services|\bcps\b|child protective|child welfare|adult protective/, 'rep_dhs'],
    [/(outside|third[- ]party|external) report/, 'rep_outside_other'],
    [/supp(lement)?\b|incident report|arrest report|initial incident|initial report|\bsupp\b/, 'reports'],
    [/advisement|miranda|waiver/, 'miranda'],
    [/medical (records? )?release|hipaa|release form/, 'med_release'],
    [/physician'?s?'? statement/, 'sbi'], // the Physician Statement is the SBI form
    [/physician|medical record|hospital|\bems\b|ambulance|discharge|^docs? medical\b|trip sheet|nfirs/, 'med_records'],
    [/\bsbi\b|serious bodily/, 'sbi'],
    [/\bsane\b|\bfne\b|sexual assault (nurse|exam)/, 'sane'],
    [/statement/, 'written_stmt'],
    [/proof of value|receipt|estimate|invoice|valuation/, 'proof_value'],
    [/court order|protection order|restraining|\bmpo\b|\btpo\b/, 'court_orders'],
    [/warrant|production order/, 'search_warrants'],
    [/conviction/, 'prior_conv'],
    [/original report|theft report/, 'orig_theft'],
    [/assisting agency|sheriff|\bso report/, 'assist_agency'],
    [/prior (reports?|calls?)|calls? for service|\bcfs\b/, 'prior_reports'],
    [/(^|\D)911(?!\d)/, 'call911'],
    [/\bcad\b/, 'cad'],
    [/radio|dispatch audio/, 'radio'],
    [/surveillance|\bdvr\b|security (video|footage)|cctv|doorbell/, 'surveillance'],
    [/\bcsi\b|crime scene|lab report/, 'csi'],
    [/blood|breath|intoxilyzer|\bbac\b|toxicology|\btox\b/, 'blood_breath'],
    [/drug test|field test|\bnik\b/, 'drug_test'],
    [/jail (calls?|visits?|messages?|mail)|inmate (calls?|phone)|securus|\bgtl\b|viapath|telmate/, 'jail_calls'],
    [/(recorded|phone|telephone|pretext|controlled|consensual) (phone )?calls?\b|call recording|voice ?mail/, 'rec_calls'],
    [/\bcdrs?\b|call detail|toll records/, 'cdr'],
    [/cell ?site|cell tower|tower dump|\btower\b|geo ?fence|timing advance|location (data|history)|\bping(s|ed)?\b/, 'tower'],
    [/(laptop|computer|hard ?drive|thumb ?drive|\busb\b|\bsd card\b).*(extract|image|forensic|exam)|ftk|encase|axiom/, 'computer'],
    [/infotainment|\bberla\b|\bedr\b|\bcdr tool\b|airbag module|event data recorder/, 'vehicle_data'],
    [/extraction|cellebrite|gray ?key|\bufed\b|\bufdr\b|phone (dump|download)/, 'phone_ext'],
    [/\bgps\b|ankle monitor|\btracker\b/, 'gps'],
    [/\blpr\b|\balpr\b|flock|license plate reader|\bread [0-9a-f]{8}-[0-9a-f]{4}-/, 'lpr'],
    [/\bdrone\b|\buas\b|^dji \d/, 'drone'],
    [/facebook|instagram|snap ?chat|tik ?tok|twitter|social media|\bmeta (return|records)|discord|whatsapp/, 'social'],
    [/\bmaps?\b/, 'other_docs'],
    [/google|icloud|gmail|apple (return|records)|one ?drive|drop ?box|cloud/, 'cloud'],
    [/alexa|smart ?(watch|home|speaker)|fitbit|apple watch|\bnest\b/, 'smart_dev'],
    [/\bip (address|records?|logs?)|comcast|xfinity|centurylink|\bisp\b/, 'isp_records'],
    [/cash ?app|venmo|zelle|paypal|bitcoin|crypto|coinbase/, 'digital_fin'],
    [/text messages?|\btexts\b|text conversation|\bsms\b|screen ?shots?/, 'messages'],
    [/cell ?phone video|phone video|\bvideo\b|\.mp4$|\.mov$/, 'video'],
    [/photo|\.jpe?g$|\.png$|\.heic$|picture/, 'photos'],
    [/phone|return/, 'other_digital'],
    [/\bdv case|booking/, 'other_docs'],
  ];

  // RMS mug shots arrive as snapshot_YYYY_MM_DD_HH_MM_SS — give them a readable name.
  const SNAP_RE = /^snapshot_(\d{4})_(\d{1,2})_(\d{1,2})_(\d{1,2})_(\d{2})_(\d{2})/i;
  function prettyName(base) {
    const m = SNAP_RE.exec(base || '');
    return m ? `Mug shot ${+m[2]}/${+m[3]}/${m[1]} ${m[4].padStart(2, '0')}:${m[5]}:${m[6]}` : base;
  }

  function ruleLine(n) {
    for (const [re, line] of CATEGORY_RULES) if (re.test(n)) return line;
    return 'unsorted';
  }
  // Laserfiche names are "<case#> <TEMPLATE>_<Subtype> <description>". "Docs_Other" only says the template had no
  // better choice, so the description decides; Other documents only when it names nothing known.
  function categorize(name) {
    let n = String(name || '').toLowerCase().replace(/[_*]+/g, ' ').replace(/\s+/g, ' ').trim()
      .replace(/\.(pdf|docx?|xlsx?|zip|7z)$/, '')
      .replace(/\s*\bsupp docs\b\s*\d*/g, ' ').replace(/\s+/g, ' ').trim();    // RMS "supporting document" attachment number
    n = n.replace(/^\d{6,} /, '');
    const other = /^docs? other\b/.test(n);
    if (other) n = n.replace(/^docs? other\b\s*/, '');
    const line = ruleLine(n);
    return other && line === 'unsorted' ? 'other_docs' : line;
  }
  // Files that are kept for reference but never discovered.
  const NOT_DISC_RE = /case dispo/i;
  const notDiscoverable = name => NOT_DISC_RE.test(String(name || '').replace(/_/g, ' '));

  // ---------------------------------------------------------------- fuzzy category check
  // Single words and phrases that point at one category; compared allowing small typos.
  const VOCAB = [['ncic', 'ncic'], ['ccic', 'ncic'], ['criminal history', 'ncic'], ['rap sheet', 'ncic'], ['affidavit', 'affidavit'], ['warrantless arrest', 'affidavit'],
    ['arrest warrant', 'affidavit'], ['search warrant', 'search_warrants'], ['production order', 'search_warrants'], ['witness list', 'witness_list'],
    ['prosecution report', 'pros_report'], ['case summary', 'pros_report'], ['confirmatory', 'confirm_id'], ['lineup', 'confirm_id'], ['photo array', 'confirm_id'],
    ['victim interview', 'victim_int'], ['witness interview', 'witness_int'], ['suspect interview', 'def_int'], ['defendant interview', 'def_int'], ['forensic interview', 'forensic_int'], ['interview', 'witness_int'],
    ['written statement', 'written_stmt'], ['statement', 'written_stmt'], ['miranda', 'miranda'], ['advisement', 'miranda'], ['waiver', 'miranda'],
    ['medical release', 'med_release'], ['hipaa', 'med_release'], ['physician statement', 'sbi'], ['serious bodily', 'sbi'], ['medical records', 'med_records'], ['hospital', 'med_records'],
    ['supplement', 'reports'], ['incident report', 'reports'], ['arrest report', 'reports'], ['proof of value', 'proof_value'], ['receipt', 'proof_value'], ['estimate', 'proof_value'], ['invoice', 'proof_value'],
    ['court order', 'court_orders'], ['protection order', 'court_orders'], ['restraining', 'court_orders'], ['conviction', 'prior_conv'], ['calls for service', 'prior_reports'],
    ['surveillance', 'surveillance'], ['radio traffic', 'radio'], ['mugshot', 'mugshots'], ['booking photo', 'mugshots'], ['photos', 'photos'], ['body worn', 'bwc'],
    ['evidence list', 'pe_list'], ['toxicology', 'blood_breath'], ['intoxilyzer', 'blood_breath'], ['fingerprint comparison', 'other_forensic'], ['firearms', 'other_forensic'], ['ballistics', 'other_forensic'],
    ['crime scene', 'csi'], ['lab report', 'csi'], ['bank statement', 'bank_stmts'], ['certificate of authenticity', 'coa'], ['records affidavit', 'records_aff'], ['dossier', 'dossier_dmv'],
    ['extraction', 'phone_ext'], ['cellebrite', 'phone_ext'], ['call detail', 'cdr'], ['jail calls', 'jail_calls'], ['recorded call', 'rec_calls'], ['phone call', 'rec_calls'], ['facebook', 'social'], ['instagram', 'social'], ['snapchat', 'social'], ['geofence', 'tower'],
    ['dfe', 'rep_dfe'], ['digital forensic', 'rep_dfe'], ['dhs', 'rep_dhs'], ['human services', 'rep_dhs'], ['child protective', 'rep_dhs'], ['outside agency', 'rep_outside_le'], ['third party report', 'rep_outside_other']];
  // edit distance counting a swapped pair of letters as one edit
  function editDist(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
    return d[a.length][b.length];
  }
  const stem = w => (w.length > 4 ? w.replace(/s$/, '') : w);
  function wordClose(w, v) {
    w = stem(w); v = stem(v);
    if (w === v) return 0;
    if (v.length < 4 || w[0] !== v[0] && v.length < 6) return -1;
    const d = editDist(w, v);
    return d <= (v.length >= 8 ? 2 : 1) ? d : -1;
  }
  // [{line, exact}] best first: whole vocabulary phrases found in the name, typos allowed
  function suggestLines(name) {
    const ws = String(name || '').toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '').split(/[^a-z0-9]+/).filter(w => w && !/^\d+$/.test(w));
    const hits = [];
    for (const [term, line] of VOCAB) {
      const t = term.split(' ');
      for (let i = 0; i + t.length <= ws.length; i++) {
        let sum = 0;
        for (let k = 0; k < t.length && sum >= 0; k++) { const d = wordClose(ws[i + k], t[k]); sum = d < 0 ? -1 : sum + d; }
        if (sum >= 0) hits.push({ line, d: sum, from: i, n: t.length });
      }
    }
    // a longer phrase beats a shorter one inside it ("search warrant" over "warrant")
    const kept = hits.filter(h => !hits.some(o => o !== h && o.n > h.n && o.from <= h.from && o.from + o.n >= h.from + h.n));
    kept.sort((a, b) => a.d - b.d || b.n - a.n);
    const out = []; kept.forEach(h => { if (!out.some(o => o.line === h.line)) out.push({ line: h.line, exact: h.d === 0 }); });
    return out;
  }
  // null when the category looks right; otherwise { why, options: [lineId…] }
  function checkCategory(name, line) {
    // "Docs_Other", "PHOTOS_OTHER", "DOR_Other": the Laserfiche template's catch-all, not the user saying "other"
    const n = String(name || '').replace(/^\d{6,}[ _]+/, '').replace(/^[a-z]+_other\b[ _]*/i, '');
    if (/^docs?[ _]+email\b|discovery checklist|^email\b|\brequest(s|ed)?\b/i.test(n.replace(/_/g, ' '))) return null;   // requests are correspondence on purpose
    const sug = suggestLines(n);
    const other = /(^|[^a-z])other([^a-z]|$)/i.test(n);
    const opts = sug.map(s => s.line).filter(l => LINES[l]);
    const alt = opts.filter(l => l !== line);
    if (line === 'unsorted') return { why: opts.length ? 'The name is close to a known category.' : 'No category recognized from the name.', options: opts };
    const rule = categorize(n.replace(/^docs?[ _]+other[ _]+/i, ''));
    if (line === 'other_docs' || line === 'other_digital') {
      if (rule !== line && rule !== 'unsorted' && rule !== 'other_docs' && !alt.includes(rule)) alt.unshift(rule);
      return alt.length ? { why: 'Filed under Other, but the name suggests a category.', options: alt } : null;
    }
    if (other && opts.length) return { why: 'The name says “Other” but also names a category.', options: [line].concat(alt.filter(l => l !== line)) };
    // the name spells out a different category than the one chosen
    const strong = sug.filter(s => s.exact && s.line !== line && LINES[s.line] && !related(s.line, line)).map(s => s.line);
    if (strong.length) return { why: 'The name points to more than one category.', options: [line].concat(strong) };
    return null;
  }
  // generic words that don't contradict a more specific category
  const INT_LINES = ['victim_int', 'witness_int', 'def_int', 'codef_int', 'forensic_int'];
  function related(a, b) {
    if (INT_LINES.includes(a) && INT_LINES.includes(b)) return true;
    // a warrant, order or consent names what it's for ("… Facebook Instagram PRTT", "… Affidavit and Application")
    if (['search_warrants', 'court_orders', 'affidavit', 'consent'].includes(b)) return true;
    if (a === 'proof_value' && ['search_warrants', 'vehicle'].includes(b)) return true; // inventory / towing "receipt"
    if (a === 'csi' && b === 'other_forensic') return true;                            // "DNA Lab Report"
    if (a === 'other_forensic' && b === 'ncic') return true;                           // "Validated Impounded … Firearms"
    if (a === 'photos' && b === 'ncic') return true;                                   // "DMV Photo"
    if (a === 'affidavit' && b === 'records_aff') return true;
    if (a === 'med_records' && b === 'med_release') return true; // "Medical Records Release" is a release
    if (a === 'proof_value' && b === 'pe_list') return true;     // property "receipt"
    if (a === 'written_stmt' && ['sbi', 'bank_stmts'].includes(b)) return true;
    if (a === 'photos' && ['mugshots', 'sane', 'csi', 'confirm_id'].includes(b)) return true;
    // report subcategories: a DFE report names what was examined; a DHS report can describe interviews
    const REP = ['reports', 'rep_dfe', 'rep_outside_le', 'rep_dhs', 'rep_outside_other'];
    if (REP.includes(a) && REP.includes(b)) return true;
    if (b === 'rep_dfe' && (a === 'other_digital' || (LINES[a] && LINES[a].into === 'other_digital'))) return true;
    if (b === 'rep_dhs' && (INT_LINES.includes(a) || a === 'written_stmt')) return true;
    return false;
  }
  const UNNAMED_RMS = /^case \d{6,}(\s*-\s*\d{6,8})?$/i;
  function itemCheck(c, i) {
    if (i.catOk || (i.cls && i.cls !== 'disc') || (i.locked && i.locked.line)) return null;
    if (i.source === 'rms' || i.source === 'qtel' || i.line === 'pe_items') return null;
    if (i.source === 'ecom' && (/image/i.test((i.meta || {}).fileType || '') || ['bwc', 'photos', 'surveillance', 'video'].includes(i.line) || INT_LINES.includes(i.line))) return null;
    const src = i.meta && i.meta.portalFile && i.source === 'portal' ? i.meta.portalFile : i.name;
    if (SNAP_RE.test(src)) return null;
    if (i.line === 'reports' && UNNAMED_RMS.test(String(i.name || '').replace(/\.pdf$/i, '').trim()))
      return { why: 'An RMS report saved without its report name. Rename it to the report it is (e.g. “Supplement .045 – Last, First”), then keep it here.', options: ['reports'], rename: true };
    return checkCategory(src, i.line);
  }

  // ---------------------------------------------------------------- Evidence.com: everything vs. the share list
  const col = (r, res) => { const k = Object.keys(r).find(h => res.some(re => re.test(h))); return k ? r[k] : ''; };
  const ecomId = r => col(r, [/^evidence id$/i, /^evidenceid$/i, /^evidence guid$/i]);
  const real = v => (v && v.trim() && v.trim() !== '-' ? v.trim() : '');
  // A District Attorney's office (any judicial district). Not a city/county attorney or the Attorney General.
  const isDA = s => /district attorney|judicial district|\bd\.?a\.?(?:'s)?\b/i.test(s || '') && !/city attorney|county attorney|attorney general|municipal|public defender/i.test(s || '');
  const titleKey = t => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  /** shareText null = use the "Shared To" column of the full export on its own. */
  function compareEcom(allText, shareText, opts) {
    const parsed = parseEcom(allText, opts);
    const rep = { parsed, total: parsed.records.length, shared: [], notShared: [], disagree: [], onlyInShare: [], ambiguous: [], otherRecipient: [], otherCase: 0, noRecipient: false, shareRows: 0 };
    if (!parsed.records.length) throw new Error('the full evidence list has no “Evidence ID” rows');
    if (shareText == null) {
      if (!parsed.hasTo) { rep.unknown = true; return rep; }
      parsed.records.forEach(r => (r.status === 'discovered' ? rep.shared : rep.notShared).push(r));
      return rep;
    }
    const rows = parseDelimited(shareText);
    if (!rows.length) throw new Error('the share list is empty');
    const byId = new Map(parsed.records.map(r => [r.key.slice(5).toLowerCase(), r]));
    const byTitle = new Map(); parsed.records.forEach(r => { const k = titleKey(r.name); byTitle.set(k, (byTitle.get(k) || []).concat(r)); });
    const hit = new Set(); let sawTo = false, usable = 0;
    for (const r of rows) {
      const id = real(ecomId(r)), title = real(col(r, [/^title$/i, /^evidence title$/i, /^name$/i, /^file ?name$/i]));
      if (!id && !title) continue;
      usable++;
      const cn = real(col(r, [/^id$/i, /^case (id|number|#)$/i]));
      if (cn && parsed.caseNo && /^[\d\-]{6,}$/.test(cn) && digits(cn) !== digits(parsed.caseNo)) { rep.otherCase++; continue; }
      const to = real(col(r, [/^shared to$/i, /^shared with$/i, /^recipients?( agency)?$/i, /^partner agency$/i, /^agency$/i]));
      let m = null;
      if (id) m = byId.get(id.toLowerCase()) || null;
      else { const c = byTitle.get(titleKey(title)) || []; if (c.length > 1) { rep.ambiguous.push(title); continue; } m = c[0] || null; }
      if (to) { sawTo = true; if (!isDA(to)) { rep.otherRecipient.push(title || id); continue; } }
      if (!m) { rep.onlyInShare.push(title || id); continue; }
      hit.add(m);
      const d = real(col(r, SHARED_ON));
      if (d) { m.date = shareDate(d); m.meta.sharedOn = d; parsed.hasOn = true; }
    }
    if (!usable) throw new Error('the share list has no Evidence ID or Title column');
    rep.shareRows = usable; rep.noRecipient = !sawTo;
    parsed.records.forEach(r => {
      const says = r.status === 'discovered';
      r.shareUnknown = false;
      if (hit.has(r)) { r.status = 'discovered'; rep.shared.push(r); }
      else {
        if (says) rep.disagree.push(r); // left Stored: the share list is the stricter source
        r.status = 'stored'; rep.notShared.push(r);
      }
    });
    return rep;
  }

  // ---------------------------------------------------------------- small utils
  const pad = n => String(n).padStart(2, '0');
  function todayISO() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function fmtDate(iso) { if (!iso) return ''; const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso); return m ? `${+m[2]}/${+m[3]}/${m[1]}` : iso; }
  function usToISO(s) { const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s || ''); return m ? `${m[3]}-${pad(m[1])}-${pad(m[2])}` : ''; }
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function ecomDateToISO(s) { const m = /(\d{1,2}) (\w{3})\w* (\d{4})/.exec(s || ''); return m && MONTHS[m[2].toLowerCase()] ? `${m[3]}-${pad(MONTHS[m[2].toLowerCase()])}-${pad(m[1])}` : ''; }
  const digits = s => String(s || '').replace(/\D/g, '');
  // RMS adds "SUPP DOCS 12345" to a file it sends; the Laserfiche copy doesn't have it
  const noSupp = s => String(s || '').replace(/[_\s]+supp[_\s]+docs[_\s]*\d*/ig, '');
  function normName(s) { return noSupp(String(s || '').toLowerCase().replace(/\.pdf$/i, '')).replace(/[_\s]+/g, ' ').trim(); }
  // A Laserfiche key as today's parser builds it. Keys saved by older versions can still hold "supp docs 75211"
  // (the "To Be Worked" name), which Records drops when it files the document.
  function normKey(k) { return /^lf:/.test(k || '') ? 'lf:' + normName(k.slice(3)) : k; }
  function looseKey(s, caseNo) {
    let n = noSupp(String(s || '').toLowerCase().replace(/\.pdf$/i, ''));
    const cd = digits(caseNo); if (cd) n = n.split(cd).join(' ');
    return n.replace(/[^a-z0-9]/g, '');
  }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }
  function titleName(s) { return String(s || '').trim().toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()); }

  // ---------------------------------------------------------------- text decoding (Laserfiche exports are UTF-16)
  function decodeBytes(u8) {
    if (u8[0] === 0xFF && u8[1] === 0xFE) return new TextDecoder('utf-16le').decode(u8.subarray(2));
    if (u8[0] === 0xFE && u8[1] === 0xFF) return new TextDecoder('utf-16be').decode(u8.subarray(2));
    if (u8.length > 3 && u8[1] === 0 && u8[3] === 0) return new TextDecoder('utf-16le').decode(u8);
    return new TextDecoder('utf-8').decode(u8);
  }

  // ---------------------------------------------------------------- CSV
  function parseDelimited(text) {
    text = String(text || '').replace(/^﻿/, '');
    const first = text.split(/\r?\n/, 1)[0] || '';
    const delim = (first.split('\t').length > first.split(',').length) ? '\t' : ',';
    const rows = []; let row = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
        else f += c;
      } else if (c === '"' && f === '') q = true;
      else if (c === delim) { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(f); f = ''; if (row.some(v => v !== '')) rows.push(row); row = [];
      } else f += c;
    }
    row.push(f); if (row.some(v => v !== '')) rows.push(row);
    if (!rows.length) return [];
    const hdr = rows[0].map(h => h.trim());
    return rows.slice(1).map(r => { const o = {}; hdr.forEach((h, i) => o[h] = (r[i] || '').trim()); return o; });
  }

  // ---------------------------------------------------------------- detect
  function detectText(name, text) {
    const head = String(text).slice(0, 4000);
    if (/Evidence ID/i.test(head.split(/\r?\n/, 1)[0]) && /Title|File Type|Shared To/i.test(head.split(/\r?\n/, 1)[0])) return 'ecom'; // share columns are optional
    if (/Uploaded to DA/i.test(head) && /Template Name|Path/i.test(head)) return 'lf';
    if (/CASE ATTACHMENT LIST/i.test(text) && /Date Sent To DA/i.test(text)) return 'portallist';
    if (/Prosecution Report/i.test(head) && /Case Filing Information/i.test(head) && /Filing Type/i.test(head)) return 'prosreport';
    if (/successfully sent to the DA|Attachment Count/i.test(text)) return 'portal';
    if (/Evidence List/i.test(text) && /Barcode/i.test(text)) return 'qtel';
    return null;
  }

  // ---------------------------------------------------------------- whose interview is it?
  // people: { defendants: [...], victims: [...] } as typed on the case ("Last, First" or "First Last").
  // "Ortega Salas, Mateo" → first "mateo", last ["ortega", "salas"]; "Mateo Ortega Salas" → last ["salas"]
  function splitName(d) {
    const s = String(d || '').toLowerCase();
    const ws = x => x.split(/[^a-z']+/).filter(w => w.length > 1);
    if (s.includes(',')) {
      const [l, f] = s.split(',', 2), last = ws(l), first = ws(f || '');
      if (!first.length) return last.length ? { first: last[0], last: [] } : null;
      return { first: first[0], last };
    }
    const w = ws(s);
    if (!w.length) return null;
    return w.length === 1 ? { first: w[0], last: [] } : { first: w[0], last: [w[w.length - 1]] };
  }
  /** 'def_int' | 'victim_int' | null. Needs first AND last name (family members share last names); a lone
   *  first name in the interviewee field counts only when one listed person has it. */
  function personLine(text, iv, people) {
    const P = [].concat((people && people.defendants || []).map(d => ['def_int', splitName(d)]), (people && people.victims || []).map(v => ['victim_int', splitName(v)])).filter(x => x[1]);
    if (!P.length) return null;
    const words = s => String(s || '').toLowerCase().split(/[^a-z']+/).filter(Boolean);
    const all = new Set(words(text + ' ' + (iv || '')));
    const full = P.filter(([, n]) => all.has(n.first) && n.last.every(l => all.has(l)));
    if (full.length) return full[0][0];
    const ivw = words(iv);
    if (ivw.length === 1) {
      const byFirst = P.filter(([, n]) => n.first === ivw[0]);
      if (byFirst.length === 1) return byFirst[0][0];
    }
    return null;
  }
  // Re-file an interview by whose it is. Forensic and co-defendant interviews are left alone.
  function interviewLine(line, text, iv, people) {
    if (!INT_LINES.includes(line) || line === 'forensic_int' || line === 'codef_int') return line;
    return personLine(text, iv, people) || line;
  }

  // ---------------------------------------------------------------- Evidence.com CSV
  function ecomLine(r, people) {
    const title = r['Title'] || '';
    const ft = (r['File Type'] || '').toLowerCase();
    const src = (r['Source'] || '').toLowerCase();
    const devStr = [r['cameraType'], src, r['Device Home'], r['cameraMountPosition']].join(' ').toLowerCase();
    const iv = (r['Interviewee'] || '').trim();
    if ((iv && iv !== '-') || src === 'interview') {
      const ivName = iv === '-' ? '' : iv;
      const who = personLine(title, ivName, people);
      if (who) return who;
      if (/jail|suspect|defendant/i.test(title)) return 'def_int';
      const g = categorize(title + ' ' + ivName + ' interview');
      return g === 'forensic_int' || g === 'codef_int' || g === 'victim_int' ? g : 'witness_int';
    }
    if (ft === 'video' && /axonbody|body|bwc|fleet|in-?car|flex/.test(devStr)) return 'bwc';
    if (/citizen/.test(src) && (ft === 'video' || ft === 'image')) return ft === 'video' ? 'surveillance' : 'photos';
    let line = categorize(title);
    if (src === 'axonapp' && ft === 'image') return 'photos';
    if (line === 'unsorted') {
      if (ft === 'image') line = 'photos';
      else if (ft === 'document') line = 'other_docs';
      else if (ft === 'video') line = 'video';
      else if (ft === 'audio') line = 'audio';
      else line = 'other_digital';
    }
    return line;
  }
  // The DA this tracker fills checklists for. Shares that reached only another DA's office still count, but are flagged.
  const HOME_DA = /\b17th\b/i;
  const HOME_DA_NAME = 'Colorado 17th Judicial District Attorney\'s Office';
  // "Colorado 17th Judicial District Attorney's Office, 1st Judicial District (CO) Attorney's Office" → the DA offices in it
  function daOffices(to) {
    return String(to || '').split(/\s*[,;]\s*(?=[A-Z0-9])/).map(s => s.trim()).filter(s => s && isDA(s));
  }
  // Share columns only appear in an export when the user made them visible in Evidence.com.
  const SHARED_TO = [/^shared (to|with)$/i], SHARED_ON = [/^shared on$/i, /^date shared$/i, /^shared? date$/i];
  // One date -> ISO. Several different dates (shared more than once) -> '' because which one was the DA can't be known.
  function shareDate(v) {
    const found = new Set();
    for (const m of String(v || '').match(/\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2} [A-Za-z]{3,9} \d{4}|[A-Za-z]{3,9} \d{1,2}, \d{4}/g) || []) {
      const us = /^([A-Za-z]{3,9}) (\d{1,2}), (\d{4})$/.exec(m);
      const iso = /^\d{4}-/.test(m) ? m : usToISO(m) || ecomDateToISO(us ? `${us[2]} ${us[1]} ${us[3]}` : m);
      if (iso) found.add(iso);
    }
    return found.size === 1 ? [...found][0] : '';
  }
  function parseEcom(text, opts) {
    const rows = parseDelimited(text);
    const heads = Object.keys(rows[0] || {});
    const hasTo = heads.some(h => SHARED_TO.some(x => x.test(h))), hasOn = heads.some(h => SHARED_ON.some(x => x.test(h)));
    const people = { defendants: (opts && opts.defendants) || [], victims: (opts && opts.victims) || [] };
    const out = []; let caseNo = '';
    for (const r of rows) {
      const id = r['Evidence ID']; if (!id) continue;
      caseNo = caseNo || r['ID'];
      const to = real(col(r, SHARED_TO)), on = real(col(r, SHARED_ON));
      // Any DA's office counts as discovered; which offices is kept so a share that skipped this DA is visible.
      const offices = daOffices(to);
      // deleted or queued for deletion in Evidence.com: can't be (or stay) discovered, so it's flagged, not counted
      const gone = /delet|purg|destroy/i.test(r['Status'] || '');
      const shared = offices.length > 0 && !gone;
      const otherDA = shared && !offices.some(o => HOME_DA.test(o));
      const line = ecomLine(r, people);
      // "Unassigned, Unassigned" = no owner in Evidence.com: not an officer
      const noOwner = /^unassigned$/i.test((r['Owner Last Name'] || '').trim());
      const last = noOwner ? '' : (r['Owner Last Name'] || '').trim(), first = noOwner ? '' : (r['Owner First Name'] || '').trim();
      const iv = (r['Interviewee'] || '').trim();
      const isIv = /_int$/.test(line) && iv && iv !== '-';
      const short = line === 'photos' ? 'Photos' : line === 'bwc' ? 'BWC' : LINES[line].label.replace(/\s*\(.*$/, '');
      out.push({
        key: 'ecom:' + id, name: r['Title'] || id, line, source: 'ecom',
        status: shared ? 'discovered' : 'stored',
        storedDate: ecomDateToISO(r['Uploaded on']), date: shared ? shareDate(on) : '',
        shareUnknown: !hasTo, otherDA, ...(gone ? { cls: 'na', gone: true } : {}),
        loc: { ecom: true },
        group: isIv ? `ecom|${line}|iv|${iv.toLowerCase()}` : `ecom|${line}|${last.toLowerCase()}|${first.toLowerCase()}`,
        groupLabel: isIv ? `Interview – ${iv}` : `${short} – ${last ? last + (first ? ', ' + first : '') : 'no owner'}`,
        officer: last ? { last, first, employeeId: r['Owner Badge ID'] || '', /* Evidence.com calls it a badge; it's the employee ID */ rank: /unassigned/i.test(r['Owner Rank']) ? '' : (r['Owner Rank'] || '') } : null,
        meta: { ecomCase: (r['ID'] || '').trim(), fileType: r['File Type'], recorded: r['Recorded on'], duration: r['Duration'] && r['Duration'] !== '-' ? r['Duration'] : '', ...(hasTo ? { sharedTo: to } : {}), ...(hasOn ? { sharedOn: on } : {}), ecomStatus: r['Status'], ecomCategory: r['Category'] },
      });
    }
    return { type: 'ecom', label: 'Evidence.com export', caseNo, hasTo, hasOn, records: out };
  }

  // ---------------------------------------------------------------- Laserfiche CSV
  // "Uploaded to DA" is set by Records and can be wrong; the DA Portal is the authority. So Laserfiche never marks
  // anything Discovered: a file is Stored (or Awaiting while Records is still working it) until a Portal import shows it.
  // Records search requests ("PD Search" template, \Search Requests\ folder) aren't case documents and are skipped.
  function parseLF(text, opts) {
    const rows = parseDelimited(text);
    const people = opts || {};
    const byKey = new Map(), prefixes = {};
    let skipped = 0;
    for (const r of rows) {
      const name = (r['Name'] || '').trim(); if (!name) continue;
      const path = r['Path'] || '';
      if (/^pd search$/i.test((r['Template Name'] || '').trim()) || /\\search requests\\/i.test(path + '\\')) { skipped++; continue; }
      const m = /^(\d{6,})[\s_]+(.*)$/.exec(name);
      if (m) prefixes[m[1]] = (prefixes[m[1]] || 0) + 1;
      const rest = m ? m[2] : name;
      const up = (r['Uploaded to DA'] || '').trim();
      const status = !up || /^_+$/.test(up) || /to be worked/i.test(path) ? 'awaiting' : 'stored';
      const key = 'lf:' + normName(name);
      const clean = name.replace(/\.pdf$/i, '').replace(/\s{2,}/g, ' ');
      const rec = {
        key, name: clean, line: interviewLine(categorize(rest), rest, '', people), source: 'lf', status,
        cls: notDiscoverable(rest) ? 'na' : 'disc',
        storedDate: usToISO(r['Creation Date']), date: '',
        loc: { lf: true },
        meta: { pages: r['Page Count'] || '', lfPath: path, lfUploaded: up },
      };
      const prev = byKey.get(key);
      if (prev) { // duplicate entry in Laserfiche (e.g., blank re-scan) — keep the one with pages
        prev.meta.duplicates = (prev.meta.duplicates || 1) + 1;
        if (!prev.meta.pages && rec.meta.pages) { rec.meta.duplicates = prev.meta.duplicates; byKey.set(key, rec); }
      } else byKey.set(key, rec);
    }
    // the case number most file names start with (a few may name a related case)
    const caseNo = Object.entries(prefixes).sort((a, b) => b[1] - a[1])[0];
    const records = [...byKey.values()];
    flagOtherCase(records, caseNo ? caseNo[0] : '');
    return { type: 'lf', label: 'Laserfiche export', caseNo: caseNo ? caseNo[0] : '', skipped, records };
  }

  // A file whose name carries a different case number: imported, but flagged so the user can check it belongs.
  function flagOtherCase(records, caseNo) {
    const cd = digits(caseNo); if (!cd) return;
    records.forEach(r => {
      const nm = r.meta.portalFile || r.name;
      const m = /^(?:case\s+)?(\d{9,10})\b/i.exec(String(nm).trim());
      if (m && m[1] !== cd) r.meta.otherCase = m[1];
      // an RMS report numbered under another case (a related case's supplement sent on this one)
      const k = /^rms:(\d{9,10})\./.exec(r.key || '');
      if (k && k[1] !== cd) r.meta.otherCase = k[1];
    });
  }

  // ---------------------------------------------------------------- Portal confirmation (PDF text or pasted email)
  // "Supplement Incident 202500777.045 Keller, Dana 154000", "Initial Other Event TOW202500900.0 …", and any other RMS
  // report type ("Supplement Citation …", "Initial Accident …"): the event number is the token with digits and a .N suffix.
  const RMS_RE = /^(Initial|Supplement)\s+([A-Za-z]+(?: [A-Za-z]+)?)\s+([A-Za-z]*\d[\w\-]*(?:\.\d+[A-Za-z]?)?)\s+(?:(\d{1,2}_\d{1,2}_\d{4})\s+)?([A-Za-z'.\- ]+?),\s*([A-Za-z'.\- ]+?)\s+(\d{2,6})$/i;
  // One Portal filename (+ date sent) -> import record. Shared by the confirmation email and the Case Attachment List.
  function portalRecord(fn, date, people) {
    fn = fn.replace(/\s+/g, ' ').trim();
    const base = fn.replace(/\.pdf$/i, '').trim();
    const rm = RMS_RE.exec(base);
    if (rm) {
      const isPros = /prosrep/i.test(rm[3]);
      const isArrest = /arrest/i.test(rm[2]);
      const isTow = /^tow/i.test(rm[3]);          // a tow/impound event, not a report on the case
      const supp = (/\.(\d+)$/.exec(rm[3]) || [])[1];
      const last = rm[5].trim(), first = rm[6].trim();
      const ev = rm[3].replace(/\.0$/, '');
      const name = isTow ? `Tow report ${ev} – ${last}, ${first}`
        : isPros ? `Prosecution report ${ev} – ${last}, ${first}`
          : isArrest ? `Arrest report ${ev} – ${last}, ${first}`
            : rm[1].toLowerCase() === 'initial' ? `Initial report – ${last}, ${first}`
              : `Supplement .${supp} – ${last}, ${first}`;
      // RMS "Initial Arrest AA…" = the custody report for someone physically taken into custody (prosecution packet)
      const isCustody = isArrest && /^aa\d/i.test(rm[3]);
      return { key: 'rms:' + rm[3].toLowerCase(), name, matchName: base, line: isTow ? 'vehicle' : isPros ? 'pros_report' : isCustody ? 'pros_custody' : 'reports', source: 'rms', status: 'discovered', date, loc: { portal: true }, officer: { last, first, rmsNo: rm[7] }, meta: { portalFile: fn, rmsKey: 'rms:' + rm[3].toLowerCase() } };
    }
    const rest = base.replace(/^\d{6,}[\s_]+/, '');
    return { key: null, name: prettyName(base), matchName: base, line: interviewLine(categorize(rest), rest, '', people), source: 'portal', status: 'discovered', date, loc: { portal: true }, meta: { portalFile: fn } };
  }
  const PORTAL_EXT = 'pdf|docx?|xlsx?|csv|txt|rtf|jpe?g|png|gif|tiff?|bmp|heic|mp4|mov|avi|wmv|m4v|mkv|mp3|wav|m4a|wma|zip|7z|msg|eml|html?';
  // The Portal lists some files twice. The same name sent on the same date is one file; on different dates, two.
  function dedupePortal(recs) {
    const seen = new Map(), out = [];
    recs.forEach(r => {
      const k = (r.key || normName(r.meta.portalFile)) + '|' + r.date;
      if (seen.has(k)) { seen.get(k).meta.listedTwice = true; return; }
      seen.set(k, r); out.push(r);
    });
    return out;
  }
  function parsePortalText(text, people) {
    let t = String(text || '').replace(/\s+/g, ' ');
    const cm = /Case Number:\s*([\w\-]+)/i.exec(t);
    const caseNo = cm ? cm[1] : '';
    const ai = t.search(/Attachment Count:\s*\d+/i);
    // A forwarded email has several "Sent:" lines; the DA's confirmation is the last one before the attachment table.
    const head = ai >= 0 ? t.slice(0, ai) : t;
    const sents = [...head.matchAll(/Sent:\s*\w+,\s*(\w+ \d{1,2}, \d{4})/gi)];
    let sentISO = '';
    if (sents.length) { const d = new Date(sents[sents.length - 1][1]); if (!isNaN(d)) sentISO = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
    const cnt = /Attachment Count:\s*(\d+)/i.exec(t);
    if (ai >= 0) t = t.slice(ai).replace(/^Attachment Count:\s*\d+/i, '');
    t = t.replace(/(\b\d{1,3}\s+)?Filename\s+Description\s+Date\b/gi, ' ');
    // file name (any common extension), an optional Description (no file extension in it), then the date sent
    const re = new RegExp(`\\s*(.+?\\.(?:${PORTAL_EXT}))\\s+((?:(?!\\.(?:${PORTAL_EXT})\\b).){0,160}?)\\s*(\\d{1,2}/\\d{1,2}/\\d{4})`, 'gi');
    const out = []; let m, rows = 0;
    while ((m = re.exec(t))) {
      rows++;
      let fn = m[1].trim().replace(/^\d{1,3}\s+(?=\D)/, '');
      const desc = m[2].trim();
      if (/system generated/i.test(desc) || /^attachment_list/i.test(fn)) continue;
      const rec = portalRecord(fn, usToISO(m[3]) || sentISO, people);
      if (desc) rec.meta.portalDesc = desc;
      out.push(rec);
    }
    const records = dedupePortal(out);
    flagOtherCase(records, caseNo);
    // the email states how many files it lists; fewer read means some names weren't recognized
    const expected = cnt ? +cnt[1] : null;
    return { type: 'portal', label: 'DA Portal confirmation', caseNo, sentDate: sentISO, records, listedTwice: out.length - records.length, expected, rowsRead: rows };
  }

  // ---------------------------------------------------------------- Portal "CASE ATTACHMENT LIST" PDF (pdf.js positioned items)
  // Cumulative list of everything sent to the DA, with the date each file was sent.
  // File names wrap inside narrow table cells — sometimes mid-word — so cells are rebuilt by position.
  function parseAttachmentListPages(pages, people) {
    const all = pages.map(p => p.items.map(i => i.str).join(' ')).join(' ').replace(/\s+/g, ' ');
    const cm = /Case\s*#\s*:\s*([\w\-]+)/i.exec(all);
    const sm = /Date Sent To DA\s*:\s*(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(all);
    const sentISO = sm ? usToISO(sm[1]) : '';
    let cols = null; const out = [];
    for (const pg of pages) {
      const items = pg.items.filter(i => i.str && i.str.trim());
      const hFile = items.find(i => /^FILE NAME$/i.test(i.str.trim()));
      const hDesc = items.find(i => /^DESCRIPTION$/i.test(i.str.trim()));
      const hDate = items.find(i => /^DATE$/i.test(i.str.trim()));
      if (hFile && hDesc && hDate) cols = { file: hFile.x, desc: hDesc.x, date: hDate.x, top: hFile.y };
      if (!cols) continue;
      const top = hFile ? cols.top - 2 : 1e9;
      const dates = items.filter(i => /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(i.str.trim()) && i.x >= cols.date - 6 && i.y < top).sort((a, b) => b.y - a.y);
      dates.forEach((d, k) => {
        const hi = d.y + 6, lo = k + 1 < dates.length ? dates[k + 1].y + 6 : -1e9;
        const band = items.filter(i => i.y <= hi && i.y > lo && i !== d);
        const fileLines = band.filter(i => i.x < cols.desc - 4 && i.x >= cols.file - 8).sort((a, b) => b.y - a.y || a.x - b.x);
        const desc = band.filter(i => i.x >= cols.desc - 4 && i.x < cols.date - 6).map(i => i.str.trim()).join(' ');
        if (!fileLines.length) return;
        // A line with no spaces that fills the cell was hard-wrapped mid-word: join without a space.
        const maxW = Math.max(...fileLines.map(i => i.w || 0));
        let fn = '';
        fileLines.forEach((ln, j) => {
          const s = ln.str.trim();
          if (j === 0) { fn = s; return; }
          const prev = fileLines[j - 1];
          const hardWrap = !/\s/.test(prev.str.trim()) && (prev.w || 0) >= maxW * 0.85 && maxW > 0
            && !/^\d{1,2}_\d{1,2}_\d{4}(\s|$)/.test(s)      // RMS report date starts a new word
            && !/^[A-Za-z][A-Za-z'\-]+,/.test(s);            // "Lastname," starts a new word
          fn += (hardWrap ? '' : ' ') + s;
        });
        if (/system generated/i.test(desc) || /^attachment_list/i.test(fn)) return;
        out.push(portalRecord(fn, usToISO(d.str) || sentISO, people));
      });
    }
    const records = dedupePortal(out);
    flagOtherCase(records, cm ? cm[1] : '');
    return { type: 'portal', label: 'DA Portal attachment list', caseNo: cm ? cm[1] : '', sentDate: sentISO, records, listedTwice: out.length - records.length };
  }

  // ---------------------------------------------------------------- Qtel Property Evidence List (pdf.js positioned items)
  // pages: [{ items: [{str, x, y, w}] }]   (y = PDF user space, larger = higher on page)
  function parseQtelPages(pages) {
    const all = pages.map(p => p.items.map(i => i.str).join(' ')).join(' ');
    const cm = /CASE\s*#:\s*([\w\-]+)/i.exec(all);
    const caseNo = cm ? cm[1] : '';
    const pm = /(\d{1,2}\/\d{1,2}\/\d{4})\s+\d{1,2}:\d{2}:\d{2}\s*[AP]M/i.exec(all);
    const printed = pm ? usToISO(pm[1]) : '';
    const recs = [];
    let rowsSeen = 0;
    for (const pg of pages) {
      // drop the footer ("Page 1 of 1", print date and time - which can come as separate pieces)
      const items = pg.items.filter(i => i.str && i.str.trim() && !/^Page \d+ of \d+$/i.test(i.str.trim()) && !/^\d{1,2}\/\d{1,2}\/\d{4}(\s+\d{1,2}:\d{2}.*)?$/.test(i.str.trim()) && !/^\d{1,2}:\d{2}(:\d{2})?\s*[AP]M$/i.test(i.str.trim()));
      const find = s => items.find(i => i.str.trim().toLowerCase() === s);
      const hBar = find('barcode'), hDesc = find('description');
      if (!hBar || !hDesc) continue;
      const hMoney = items.find(i => /^money/i.test(i.str.trim()));
      const hMake = find('make'), hModel = find('model'), hSer = items.find(i => /^serial/i.test(i.str.trim())), hQty = find('qty');
      const ctr = i => i.x + (i.w || 0) / 2;
      const descEnd = hMoney ? hMoney.x - 2 : (hMake ? hMake.x - 30 : 1e9);
      // barcodes are 8 digits today; accept other lengths rather than drop a row
      const bars = items.filter(i => /^\d{5,12}$/.test(i.str.trim()) && i.y < hBar.y - 2 && Math.abs(ctr(i) - ctr(hBar)) < 45).sort((a, b) => b.y - a.y);
      // every row starts with a category letter; more letters than barcodes means a row was missed
      rowsSeen += items.filter(i => /^[ESFN]$/.test(i.str.trim()) && i.x < hBar.x && i.y < hBar.y - 2).length;
      const hUnit = find('unit');
      const valueCols = [['money', hMoney], ['make', hMake], ['model', hModel], ['serial', hSer], ['qty', hQty], ['unit', hUnit]].filter(c => c[1]);
      bars.forEach((b, idx) => {
        const top = b.y + 4, bottom = idx + 1 < bars.length ? bars[idx + 1].y + 4 : -1e9;
        const inRow = items.filter(i => i.y <= top && i.y > bottom && i !== b && i.y > 30);
        const desc = inRow.filter(i => i.x >= hDesc.x - 4 && i.x < descEnd).sort((a, c) => c.y - a.y || a.x - c.x).map(i => i.str.trim()).join(' ').replace(/\s+/g, ' ').trim();
        const cat = (inRow.find(i => /^[ESFN]$/.test(i.str.trim()) && i.x < hBar.x) || {}).str || '';
        const meta = { barcode: b.str.trim(), qtelCat: cat.trim(), desc };
        for (const it of inRow) {
          if (it.x < descEnd) continue;
          let best = null, bd = 1e9;
          for (const [k, h] of valueCols) { const d = Math.abs(ctr(it) - ctr(h)); if (d < bd) { bd = d; best = k; } }
          if (best && bd < 80) meta[best] = ((meta[best] ? meta[best] + ' ' : '') + it.str.trim()).trim();
        }
        recs.push({ key: 'qtel:' + meta.barcode, name: desc || ('Item ' + meta.barcode), line: 'pe_items', source: 'qtel', status: 'stored', date: '', loc: { qtel: true }, meta });
      });
    }
    return { type: 'qtel', label: 'Qtel Property Evidence List', caseNo, printed, records: recs, unread: Math.max(0, rowsSeen - recs.length) };
  }

  // Compare a new Qtel list with the PE Lists already sent to the DA Portal: does it need uploading again?
  // verdict: 'first' (nothing sent yet) | 'upload' (new or changed items) | 'removed' (only items dropped off) | 'same'
  const QTEL_FIELDS = [['desc', 'description'], ['qtelCat', 'category'], ['money', 'money'], ['make', 'make'], ['model', 'model'], ['serial', 'serial #'], ['qty', 'qty'], ['unit', 'unit']];
  const normQ = (v, k) => {
    let s = String(v == null ? '' : v);
    // lists imported before v1.0.2 could have the footer's print date/time stuck on the last row's qty
    if (k === 'qty') s = s.replace(/\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2}:\d{2}(:\d{2})?\s*[AP]M/gi, '').replace(/[a-z]+/gi, ''); // lists before v1.0.3 put the unit in qty
    return s.toUpperCase().replace(/\s+/g, ' ').trim();
  };
  function qtelCompare(c, parsed) {
    const lists = c.items.filter(i => i.line === 'pe_list' && (i.meta.barcodes || []).length);
    const sentLists = lists.filter(i => i.status === 'discovered').sort((a, b) => String(b.dates.discovered || '').localeCompare(String(a.dates.discovered || '')));
    const sent = new Set(sentLists.flatMap(l => l.meta.barcodes));
    c.items.forEach(i => { if (i.status === 'discovered' && i.key && i.key.startsWith('qtel:')) sent.add(i.key.slice(5)); });
    const byKey = new Map(c.items.filter(i => i.key && i.key.startsWith('qtel:')).map(i => [i.key, i]));
    const added = [], changed = [];
    for (const r of parsed.records) {
      const bc = r.meta.barcode;
      if (!sent.has(bc)) { added.push(r); continue; }
      const it = byKey.get(r.key); if (!it) continue;
      const diffs = [];
      for (const [k, label] of QTEL_FIELDS) {
        const was = k === 'desc' ? (it.meta.desc != null ? it.meta.desc : it.name) : it.meta[k];
        if (was == null && k !== 'desc') continue;          // field not captured before
        if (normQ(was, k) !== normQ(r.meta[k], k)) diffs.push({ label, from: String(was || ''), to: String(r.meta[k] || '') });
      }
      if (diffs.length) changed.push({ rec: r, item: it, diffs });
    }
    const now = new Set(parsed.records.map(r => r.meta.barcode));
    // "no longer on Qtel" is judged against the latest list the DA has, so an item dropped from an
    // upload doesn't keep coming back
    const base = sentLists[0] ? sentLists[0].meta.barcodes : [...sent];
    const removed = base.filter(b => !now.has(b)).map(b => byKey.get('qtel:' + b) || { name: 'Item ' + b, meta: { barcode: b } });
    const verdict = !sent.size ? 'first' : added.length || changed.length ? 'upload' : removed.length ? 'removed' : 'same';
    const unsent = lists.filter(i => i.status !== 'discovered' && i.cls === 'disc');
    // PE Lists the Portal shows as sent whose contents the app doesn't know (no Qtel list was matched to them)
    const portalLists = c.items.filter(i => i.line === 'pe_list' && i.status === 'discovered' && !(i.meta.barcodes || []).length && i.loc && i.loc.portal)
      .sort((a, b) => String(b.dates.discovered || '').localeCompare(String(a.dates.discovered || '')));
    return { verdict, added, changed, removed, lastSent: sentLists[0] || null, sentCount: sent.size, unsent, portalLists };
  }

  // ---------------------------------------------------------------- RMS Prosecution Report → filing details
  // The Prosecution Report (the case packet's cover sheet) gives the filing type and court, the defendant and DOB,
  // the charges and their class, the victims, and what evidence there is. It prefills the case's filing details.
  // It never marks anything Discovered: only the Portal does that.
  function pdfRows(pages) {
    const out = [];
    pages.forEach((pg, pn) => {
      const rows = [];
      pg.items.forEach(i => {
        const s = String(i.str || '').trim(); if (!s) return;
        let r = rows.find(r => Math.abs(r.y - i.y) <= 2);
        if (!r) rows.push(r = { y: i.y, page: pn, cells: [] });
        r.cells.push({ s, x: i.x });
      });
      rows.sort((a, b) => b.y - a.y).forEach(r => { r.cells.sort((a, b) => a.x - b.x); r.text = r.cells.map(c => c.s).join(' '); out.push(r); });
    });
    return out;
  }
  const DATE_RE = /(\d{1,2})\/(\d{1,2})\/(\d{4})/;
  const PR_SECTIONS = [[/^case filing information$/i, 'filing'], [/^incident information$/i, 'incident'], [/^incident location$/i, 'location'], [/^defendant information$/i, 'defendant'],
    [/^charges \(\d+\)$/i, 'charges'], [/^victims$/i, 'victims'], [/^case synopsis$/i, 'synopsis'], [/^witnesses$/i, 'witnesses'], [/employee witnesses$/i, 'employees'], [/^evidence$/i, 'evidence']];
  // what the report's Evidence section says exists: true / false / null (not said)
  function evidenceFlags(text) {
    const s = String(text || '').toLowerCase();
    if (/^\s*(none|n\/a|no evidence)\b/.test(s)) return { physical: false, digital: false };
    const physical = /no (custodial|physical)|no property/.test(s) ? false : /custodial|evidence list|property|physical/.test(s) ? true : null;
    const digital = /no digital/.test(s) ? false : /digital|evidence\.com/.test(s) ? true : null;
    return { physical, digital };
  }
  // age in whole years on a date (ISO strings)
  function ageOn(dobISO, onISO) {
    const a = /^(\d{4})-(\d{2})-(\d{2})/.exec(dobISO || ''), b = /^(\d{4})-(\d{2})-(\d{2})/.exec(onISO || ''); if (!a || !b) return null;
    let y = +b[1] - +a[1]; if (+b[2] < +a[2] || (+b[2] === +a[2] && +b[3] < +a[3])) y--; return y;
  }
  const SVU_RE = /sex(ual)? (assault|contact|exploitation|offense)|incest|indecent exposure|child (sexual|pornography)|unlawful sexual|internet (luring|sexual)/i;
  function parseProsReportPages(pages) {
    const all = pdfRows(pages);
    const txt = all.map(r => r.text).join('\n');
    const cont = /^Filing Type:\s*(.+)$/im.exec(txt);                 // continuation pages: "Return - Adams County"
    const wpd = /WPD Case Number\s*:?\s*:?\s*([\d-]+)/i.exec(txt);
    // skip the footer and the header repeated on each continuation page
    const rows = all.filter(r => !/^Page \d+ of \d+$/i.test(r.text) && !/Prosecution Report\s*-\s*Continued/i.test(r.text) && !/^(Defendant|Filing Type):/i.test(r.text) && !/^WPD Case Number/i.test(r.text));
    const near = (cells, x) => cells.reduce((best, c) => (!best || Math.abs(c.x - x) < Math.abs(best.x - x) ? c : best), null);
    const valueUnder = (hdrIdx, label) => {
      const h = rows[hdrIdx], v = rows[hdrIdx + 1]; if (!h || !v) return '';
      const hc = h.cells.find(c => c.s.toLowerCase() === label.toLowerCase()); if (!hc) return '';
      // each value belongs to the header it sits closest to
      const mine = v.cells.filter(c => near(h.cells, c.x) === hc);
      return mine.map(c => c.s).join(' ').trim();
    };
    const hdr = re => rows.findIndex(r => re.test(r.text));
    const fi = hdr(/Filing Type .*Case Number/i);
    const filingTypeRaw = (fi >= 0 ? valueUnder(fi, 'Filing Type') : '') || (cont ? cont[1].split(/\s+-\s+/)[0] : '');
    const filingDate = fi >= 0 ? usToISO(valueUnder(fi, 'Date Of Filing')) : '';
    const officer = fi >= 0 ? valueUnder(fi, 'Filing Officer/Detective') : '';
    const caseNo = (fi >= 0 ? valueUnder(fi, 'Case Number') : '') || (wpd ? wpd[1] : '');
    const cm = (cont && /(\w+)\s+County/i.exec(cont[1])) || /^(\w+)\s+County Court$/im.exec(txt) || /\((\w+)\s+County\)/i.exec(txt);
    const countyName = cm ? titleName(cm[1]) : '';
    const county = /^adams$/i.test(countyName) ? 'adams' : /^jeff/i.test(countyName) ? 'jeffco' : '';
    const ii = hdr(/Date Reported .*Occurred From/i);
    let occurred = '';
    if (ii >= 0 && rows[ii + 1]) {
      const h = rows[ii].cells.find(c => /^occurred from$/i.test(c.s));
      const dates = rows[ii + 1].cells.filter(c => DATE_RE.test(c.s));
      const d = h ? near(dates, h.x) : dates[1] || dates[0];
      occurred = d ? usToISO(DATE_RE.exec(d.s)[0]) : '';
    }
    const di = hdr(/^Defendant Name .*Date Of Birth/i);
    const defendant = { name: '', dob: '', age: null };
    if (di >= 0 && rows[di + 1]) {
      const dobH = rows[di].cells.find(c => /^date of birth$/i.test(c.s));
      const v = rows[di + 1].cells;
      defendant.name = v.filter(c => !dobH || c.x < dobH.x - 10).map(c => c.s).join(' ').trim();
      const d = v.find(c => DATE_RE.test(c.s)); defendant.dob = d ? usToISO(DATE_RE.exec(d.s)[0]) : '';
      const ageH = rows[di].cells.find(c => /^age$/i.test(c.s)); const a = ageH && near(v.filter(c => /^\d{1,3}$/.test(c.s)), ageH.x);
      defendant.age = a ? +a.s : null;
    }
    // walk the sections
    const charges = [], victims = [], witnesses = [], evid = [], syn = [];
    let sec = '', expect = '';
    for (const r of rows) {
      const s = PR_SECTIONS.find(([re]) => r.cells.length === 1 && re.test(r.text));
      if (s) { sec = s[1]; expect = ''; continue; }
      const first = r.cells[0];
      if (sec === 'charges') {
        if (/^\d{1,2}-\d{1,2}(\.\d+)?-\d{3}/.test(first.s)) { charges.push({ statute: first.s, desc: r.cells.slice(1).map(c => c.s).join(' '), cls: '', dv: null }); continue; }
        const ch = charges[charges.length - 1]; if (!ch) continue;
        const k = r.cells.findIndex(c => /^severity\/class$/i.test(c.s)); if (k >= 0 && r.cells[k + 1]) ch.cls = r.cells[k + 1].s;
        const d = r.cells.findIndex(c => /domestic violence\?$/i.test(c.s)); if (d >= 0 && r.cells[d + 1]) ch.dv = /^yes$/i.test(r.cells[d + 1].s);
      } else if (sec === 'victims') {
        if (/^victim name$/i.test(first.s)) { expect = 'victim'; continue; }
        if (/^victim organization name$/i.test(first.s)) { expect = 'org'; continue; }
        if (/date of birth/i.test(r.text) && first.x > 100) continue;            // the DOB/Age/Race labels
        if (expect === 'victim' && first.x < 100) { victims.push({ name: first.s, dob: '' }); expect = 'vdob'; continue; }
        if (expect === 'org') { expect = ''; continue; }
        if (expect === 'vdob') { const d = r.cells.find(c => DATE_RE.test(c.s)); if (d) { victims[victims.length - 1].dob = usToISO(DATE_RE.exec(d.s)[0]); expect = ''; } }
      } else if (sec === 'witnesses') {
        if (/^witness #\d+$/i.test(first.s)) { expect = 'witness'; continue; }
        if (expect === 'witness') { witnesses.push({ name: first.s, comment: '' }); expect = ''; continue; }
        const k = r.cells.findIndex(c => /^witness comments:?$/i.test(c.s));
        if (k >= 0 && witnesses.length) witnesses[witnesses.length - 1].comment = r.cells.slice(k + 1).map(c => c.s).join(' ');
      } else if (sec === 'evidence') evid.push(r.text);
      else if (sec === 'synopsis') syn.push(r.text);
    }
    const evidenceText = evid.join(' ').replace(/\s+/g, ' ').trim();
    const felony = charges.some(c => /felony/i.test(c.cls));
    const misdemeanor = !felony && charges.some(c => /misd|^m\d|\/m\d/i.test(c.cls));
    const ftype = /return/i.test(filingTypeRaw) ? 'return' : /warrant/i.test(filingTypeRaw) ? (felony ? 'fwarrant' : charges.length ? 'mwarrant' : '') : '';
    const age = defendant.dob ? ageOn(defendant.dob, occurred || filingDate || todayISO()) : defendant.age;
    return {
      type: 'prosreport', label: 'Prosecution Report', records: [],
      caseNo, filingTypeRaw, filingDate, officer, county, countyName, ftype, felony, misdemeanor, occurred,
      defendant, juvenile: age != null && age < 18, ageAtOffense: age, charges, victims, witnesses,
      evidenceText, evidence: evidenceFlags(evidenceText), synopsis: syn.join(' ').replace(/\s+/g, ' ').trim(),
      suggestUnit: charges.some(c => SVU_RE.test(c.desc)) ? 'svu' : '',
    };
  }

  // ---------------------------------------------------------------- filing: what each county DA needs, and who to tell
  // From the department's Filing Checklist (VI. Checklist). c.filing = { county, type, juvenile, unit, evidence: {physical, digital},
  // people: {<defendant>: {dob, school}}, req: {<requirement id>: 'done'|'na'}, notified: {date, to}, dispatchReq: {date}, m1, fromReport }
  const COUNTIES = [['adams', 'Adams (17th JD)'], ['jeffco', 'Jefferson (1st JD)']];
  const FILING_TYPES = [['return', 'Return (in custody)'], ['fwarrant', 'Felony warrant'], ['mwarrant', 'Misdemeanor warrant']];
  const UNITS = [['', 'General'], ['cvu', 'CVU'], ['svu', 'SVU'], ['drug', 'Drug Trafficking / Economic Crimes']];
  // Editable in Settings (saved as Settings\contacts.json), so a changed address needs no new version.
  const DEFAULT_CONTACTS = {
    adams_felony: { label: 'Adams: felony intake (appointments)', name: '', to: '' },
    adams_misdwarrant: { label: 'Adams: misdemeanor warrants', name: '', to: '' },
    adams_cvu: { label: 'Adams: CVU', name: '', to: '' },
    adams_svu: { label: 'Adams: SVU', name: '', to: '' },
    adams_drug: { label: 'Adams: Drug Trafficking / Economic Crimes', name: '', to: '' },
    adams_juvenile: { label: 'Adams: Juvenile Division', name: '', to: '' },
    jeffco_intake: { label: 'Jeffco: intake scheduling', name: '', to: '' },
    jeffco_cvu: { label: 'Jeffco: CVU', name: '', to: '' },
    jeffco_juvenile: { label: 'Jeffco: Juvenile', name: '', to: '' },
    dispatch: { label: 'Dispatch: 911 / CAD / radio requests', name: '', to: '' },
  };
  const DEFAULT_TEMPLATES = {
    dispatchSubject: '{case}',
    dispatchBody: 'Can you please update CAD/radio/call for this case to Evidence.com?\n\nThank you,',
  };
  const typeLabel = t => (FILING_TYPES.find(x => x[0] === t) || [, ''])[1];
  // "Testerman, Jordan Vale" → "Jordan Vale Testerman"
  const firstLast = n => { const m = /^([^,]+),\s*(.+)$/.exec(String(n || '').trim()); return m ? `${m[2]} ${m[1]}` : String(n || '').trim(); };

  // Who the DA wants to hear from, and how. mode: 'email' | 'none' (Portal only) | 'unknown' (filing details not set)
  function notifyPlan(c, K) {
    K = K || DEFAULT_CONTACTS;
    const f = c.filing || {};
    if (!f.county || !f.type) return { mode: 'unknown', why: 'Set the county and filing type to see who to notify.' };
    const contact = k => Object.assign({ key: k }, DEFAULT_CONTACTS[k] || {}, K[k] || {});
    const unitKey = f.unit && (K[`${f.county}_${f.unit}`] || DEFAULT_CONTACTS[`${f.county}_${f.unit}`]) ? `${f.county}_${f.unit}` : '';
    let key, purpose;
    const notes = [];
    if (f.juvenile) { key = `${f.county}_juvenile`; purpose = 'notify'; }
    else if (unitKey) { key = unitKey; purpose = f.type === 'return' || (f.county === 'adams' && f.type === 'fwarrant') ? 'appointment' : 'notify'; }
    else if (f.county === 'adams') { key = f.type === 'mwarrant' ? 'adams_misdwarrant' : 'adams_felony'; purpose = f.type === 'mwarrant' ? 'notify' : 'appointment'; }
    else if (f.type === 'return') { key = 'jeffco_intake'; purpose = 'appointment'; }
    else return { mode: 'none', why: 'Jeffco warrants: put everything on the DA Portal. No notification needed.' + (f.unit && f.unit !== 'cvu' ? ' (Only CVU has its own Jeffco contact.)' : '') };
    const who = contact(key);
    const defs = (c.defendants || []).length ? c.defendants : [''];
    const people = f.people || {};
    const need = [];
    const lines = defs.map(d => {
      const p = people[d] || {};
      if (!d) need.push('defendant name');
      if (!p.dob) need.push(`DOB${defs.length > 1 ? ` for ${d}` : ''}`);
      const out = [`Defendant: ${firstLast(d) || '[name]'}`, `DOB: ${p.dob ? fmtDate(p.dob) : '[DOB]'}`];
      if (f.juvenile && f.county === 'adams') { if (!p.school) need.push(`school enrollment${defs.length > 1 ? ` for ${d}` : ''}`); out.push(`School enrollment: ${p.school || '[school]'}`); }
      return out.join('\n');
    });
    const caseNo = c.caseNo || '[case #]';
    const what = `${f.juvenile ? 'Juvenile ' : ''}${typeLabel(f.type).replace(/^./, s => (f.juvenile ? s.toLowerCase() : s))}`;
    const subject = `${purpose === 'appointment' ? 'Filing appointment request' : 'Case on the DA Portal'}: ${caseNo} - ${defs.filter(Boolean).map(firstLast).join(', ') || '[defendant]'}`;
    const body = [
      purpose === 'appointment' ? 'I would like to make an appointment to file the following case.' : 'Everything for the following case is up on the DA Portal.',
      '', lines.join('\n\n'), `Agency case number: ${caseNo}`, `Filing: ${what}`, '', 'Thank you,',
    ].join('\n');
    return { mode: 'email', key, who, to: who.to, purpose, subject, body, need, notes };
  }
  function dispatchEmail(c, K, T) {
    const who = Object.assign({}, DEFAULT_CONTACTS.dispatch, (K || {}).dispatch || {});
    const t = Object.assign({}, DEFAULT_TEMPLATES, T || {});
    const fill = s => String(s || '').replace(/\{case\}/g, c.caseNo || '');
    return { to: who.to, subject: fill(t.dispatchSubject), body: fill(t.dispatchBody) };
  }
  function mailtoUrl(m) {
    const to = String(m.to || '').split(/[;,]\s*/).map(s => s.trim()).filter(Boolean).join(';');
    const q = [['subject', m.subject], ['body', m.body]].filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%0A/g, '%0D%0A')}`).join('&');
    return `mailto:${to}${q ? '?' + q : ''}`;
  }

  // ---------------------------------------------------------------- Jeffco Misdemeanor Intake Form (fillable PDF)
  // One charge per line: "18-3-208 Reckless Endangerment (M2, DV)". The form asks for the statute and any aggravators.
  function chargeLine(ch) {
    const cls = String(ch.cls || '').split('/').pop().trim();
    const tags = [cls, ch.dv ? 'DV' : ''].filter(Boolean).join(', ');
    return `${ch.statute || ''} ${ch.desc || ''}`.replace(/\s+/g, ' ').trim() + (tags ? ` (${tags})` : '');
  }
  const JEFFCO_FIELDS = { caseNo: 'Agency Case Number', defendant: 'Defendant Name', officer: 'Detective', phone: 'Phone Number', email: 'Email Address',
    supName: 'Supervisor Name', supEmail: 'Supervisor Email', alt1: 'Alternative Contact 1', alt1Email: 'Alternative Contact Email 1', alt2: 'Alternative Contact 2', alt2Email: 'Alternative Contact Email 2' };
  // Helvetica advance widths (1/1000 em) for ASCII 32-126
  const HELV_W = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
  const helvWidth = s => [...s].reduce((w, ch) => { const k = ch.charCodeAt(0); return w + (k >= 32 && k <= 126 ? HELV_W[k - 32] : 556); }, 0) / 1000;
  // pdf.js writes each filled text field's appearance as "/Helv 14.51 Tf … (text) Tj", sized to the field's height only
  // (it can't measure the form's Helvetica). Shrink each to fit its width, writing the new size in the same number of
  // bytes so no offset in the file moves. Only the part pdf.js appended (from 'from') is touched.
  function fitPdfFieldText(bytes, from, maxSize) {
    const out = bytes.slice();
    let s = ''; for (let i = from; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, Math.min(out.length, i + 0x8000)));
    // never let one match run from one object (or stream) into the next
    const re = /\/BBox \[\s*0 0 ([\d.]+) ([\d.]+)\s*\](?:(?!endobj)[^])*?stream\r?\n\/Tx BMC q (?:(?!endstream)[^])*?BT \/\S+ ([\d.]+) Tf (?:(?!endstream)[^])*?\(((?:\\.|[^\\)])*)\) Tj/g;
    let m, n = 0;
    while ((m = re.exec(s))) {
      const width = +m[1], size = +m[3];
      const text = m[4].replace(/\\([()\\])/g, '$1');
      const w1 = helvWidth(text);
      let want = Math.min(size, maxSize || size, w1 ? (width - 4) / w1 : size);
      want = Math.max(4, Math.floor(want * 100) / 100);
      if (want >= size) continue;
      const len = m[3].length;
      let txt = want.toFixed(2); while (txt.length > len && txt.includes('.')) txt = txt.slice(0, -1).replace(/\.$/, '');
      if (txt.length > len) continue;
      txt = txt.padEnd(len, ' ');
      const at = from + m.index + m[0].lastIndexOf(m[3] + ' Tf');
      for (let k = 0; k < len; k++) out[at + k] = txt.charCodeAt(k);
      n++;
    }
    return { bytes: out, resized: n };
  }

  // What this filing needs. state: 'done' | 'partial' (some not on the Portal yet) | 'missing' | 'requested' | 'na'
  function filingRequirements(c) {
    const f = c.filing || {}, ev = f.evidence || {}, man = f.req || {};
    if (!f.type) return [];
    const disc = list => list.filter(i => i.cls === 'disc');
    const byItems = (list, emptyWhy) => {
      const d = disc(list); if (!d.length) return { state: 'missing', items: [], detail: emptyWhy || '' };
      const out = d.filter(i => i.status !== 'discovered');
      return { state: out.length ? 'partial' : 'done', items: d, detail: out.length ? `${out.length} of ${d.length} not on the Portal yet` : '' };
    };
    const onL = id => c.items.filter(i => i.line === id);
    const named = re => c.items.filter(i => re.test(String(i.name || '').replace(/_/g, ' ')) || re.test(String((i.meta || {}).portalFile || '').replace(/_/g, ' ')));
    const custody = () => onL('pros_custody').filter(i => !/summons/i.test(i.name || ''));
    const R = [];
    const add = (id, label, where, st, opt) => R.push(Object.assign({ id, label, where, items: [], detail: '' }, st, opt || {}));
    add('pros_report', 'Prosecution Report (cover sheet, synopsis, witness list, evidence list)', 'RMS case packet', byItems(onL('pros_report'), 'Not on the Portal yet'));
    // Qtel list: only when there's property
    const qtelItems = c.items.filter(i => (i.loc || {}).qtel);
    if (ev.physical === false && !qtelItems.length) add('qtel', 'Qtel evidence list', 'if applicable', { state: 'na', detail: 'Prosecution Report: no custodial items' });
    else {
      const lists = onL('pe_list'), items = disc(onL('pe_items'));
      const unsent = items.filter(i => i.status !== 'discovered');
      const sent = lists.some(i => i.status === 'discovered');
      const st = !qtelItems.length ? { state: 'missing', detail: ev.physical ? 'The Prosecution Report lists custodial items. Import the Qtel list.' : 'If property was booked, import the Qtel list.' }
        : unsent.length ? { state: 'partial', detail: `${unsent.length} item${unsent.length > 1 ? 's' : ''} not on a PE List sent to the Portal` }
        : sent || !items.length ? { state: sent ? 'done' : 'partial', detail: sent ? '' : 'PE List not on the Portal yet' } : { state: 'done' };
      add('qtel', 'Qtel evidence list', 'if applicable', Object.assign({ items: lists }, st));
    }
    const ecomItems = c.items.filter(i => (i.loc || {}).ecom);
    if (ev.digital === false && !ecomItems.length) add('ecom', 'Evidence.com case shared with the DA', 'if applicable', { state: 'na', detail: 'Prosecution Report: no digital evidence' });
    else add('ecom', 'Evidence.com case shared with the DA', 'if applicable', byItems(ecomItems, ev.digital ? 'The Prosecution Report says there is digital evidence. Import the Evidence.com export.' : 'If there is digital evidence, import the Evidence.com export.'));
    const rc = rmsSuppCheck(c), reps = byItems(onL('reports'));
    if (rc.open.length) { reps.state = reps.state === 'missing' ? 'missing' : 'partial'; reps.detail = [reps.detail, `RMS ${rc.open.map(m => m.label).join(', ')} not on the Portal`].filter(Boolean).join('; '); }
    add('reports', 'All incident and supplemental reports', 'RMS', reps);
    add('ncic', 'Criminal history (NCIC/CCIC)', 'Laserfiche', byItems(lineItems(c, 'ncic')));
    // 911 / radio / CAD: Dispatch puts them in Evidence.com when asked
    const disp = byItems(['call911', 'radio', 'cad'].flatMap(id => lineItems(c, id)));
    const have = ['call911', 'cad', 'radio'].filter(id => disc(lineItems(c, id)).length).map(id => ({ call911: '911', cad: 'CAD', radio: 'radio' })[id]);
    if (disp.state === 'missing' && f.dispatchReq) Object.assign(disp, { state: 'requested', detail: `Requested from Dispatch ${fmtDate(f.dispatchReq.date)}` });
    else if (have.length && have.length < 3) disp.detail = [disp.detail, `Have: ${have.join(', ')}`].filter(Boolean).join('; ');
    if (f.m1) disp.detail = [disp.detail, 'M-1 (mental health hold): Records must redact it before it is shared'].filter(Boolean).join('; ');
    add('dispatch', '911 call, radio traffic, CAD notes', 'Dispatch → Evidence.com', disp, { dispatch: true });
    const lf = disc(c.items.filter(i => (i.loc || {}).lf));
    add('lf', 'Supporting documents in Laserfiche', 'Laserfiche', lf.length ? byItems(lf) : { state: 'missing', detail: 'No Laserfiche export imported yet' });
    // by filing type
    if (f.type === 'return') {
      add('custody', 'Custody', 'Case packet', byItems(custody()));
      add('affidavit', 'Warrantless arrest affidavit', 'Laserfiche', byItems(onL('affidavit')));
      add('prints', 'Fingerprints', 'Laserfiche', byItems(onL('pros_prints')));
      add('jail_log', 'Jail log', 'Laserfiche', byItems(onL('pros_detention')));
    } else {
      add('custody', 'Warrant Custody', 'RMS (not the case packet)', byItems(custody()));
      if (f.type === 'mwarrant' && !f.juvenile) add('summons', 'Summons for warrant purposes', 'RMS', byItems(named(/\bsummons\b/i)));
      add('affidavit', 'Arrest warrant affidavit', 'Word template', byItems(onL('affidavit')));
    }
    if (f.county === 'jeffco') {
      if (f.type === 'mwarrant') add('misd_intake', 'Jeffco Misdemeanor Intake Form', 'Jeffco', byItems(lineItems(c, 'pros_misd_intake')));
      else add('dnd', 'Do Not Discover sheet', 'Jeffco', byItems(onL('pros_dnd')));
    }
    // a hand-marked requirement wins (things the app can't see)
    R.forEach(r => { if (man[r.id] === 'done' || man[r.id] === 'na') { r.auto = r.state; r.state = man[r.id]; r.manual = true; } });
    return R;
  }

  // ---------------------------------------------------------------- roll-up
  // One recording can be both body camera and one or more interviews. 'line' is where it is filed; 'also' lists the other lines it counts on.
  const DUAL_LINES = ['bwc'].concat(INT_LINES);
  const shortLine = id => (id === 'bwc' ? 'BWC' : LINES[id] ? LINES[id].label.replace(/\s*\(.*$/, '') : id);
  function alsoOf(i) { return DUAL_LINES.includes(i.line) ? (i.also || []).filter(l => l !== i.line && DUAL_LINES.includes(l)) : []; }
  const onLine = (i, id) => i.line === id || alsoOf(i).includes(id);
  // recorded on body camera: filed or counted there, or imported from Evidence.com as a body camera video and since moved
  const onBwc = i => onLine(i, 'bwc') || String(i.group || '').startsWith('ecom|bwc|');
  function lineItems(c, lineId) { return c.items.filter(i => onLine(i, lineId)); }
  // Dispatch often exports 911 and radio as one file ("911 CALLS RADIO"); it lives on the 911 line and also counts as radio.
  const alsoRadio = i => i.line === 'call911' && /\bradio\b/i.test(String(i.name || '').replace(/_/g, ' '));
  function computeLine(c, lineId) {
    const L = LINES[lineId];
    const items = lineItems(c, lineId);
    // a form line's value also counts items on its 'sub' lines (e.g. Mug shots → Photos)
    const kids = (CHILDREN[lineId] || []).flatMap(k => lineItems(c, k));
    const shared = lineId === 'radio' ? c.items.filter(i => i.cls === 'disc' && alsoRadio(i)) : [];
    const disc = items.concat(kids, shared).filter(i => i.cls === 'disc');
    const done = disc.filter(i => i.status === 'discovered').length;
    const out = disc.length - done;
    let auto;
    if (L.type === 'check') auto = disc.length > 0 && out === 0;
    else if (L.type === 'dd') auto = disc.length === 0 ? '' : out === 0 ? 'In File' : 'Requested';
    else auto = null;
    // The rest of the packet (custody forms, detention log, fingerprints…) counts toward the line, but
    // it isn't the Prosecution Report: without the report itself the line isn't in.
    if (lineId === 'pros_report' && !items.some(i => i.cls === 'disc')) auto = false;
    // The witness list is part of the Prosecution Report, so a discovered report (or a hand-checked line) satisfies it.
    let via = null;
    if (lineId === 'witness_list') {
      const p = computeLine(c, 'pros_report');
      // the report itself, not the rest of the packet (custody forms, fingerprints…)
      const repDone = p.items.some(i => i.cls === 'disc' && i.status === 'discovered');
      if (p.manual ? p.value === true : repDone) { via = 'pros_report'; auto = true; }
    }
    const ov =(c.lineOverrides || {})[lineId];
    let value = auto, manual = false;
    if (ov && ov.value !== undefined && ov.value !== null && ov.value !== 'auto') { value = ov.value; manual = true; }
    return { value, auto, manual, via, other: ov && ov.text || '', items, total: items.length, disc: disc.length, done, out, kids: kids.length, shared: shared.length };
  }

  function caseStats(c) {
    const disc = c.items.filter(i => i.cls === 'disc');
    const s = { items: c.items.length, disc: disc.length, discovered: 0, stored: 0, awaiting: 0, todo: 0, };
    disc.forEach(i => s[i.status]++);
    const off = officerStatus(c);
    s.officersMissing = off.filter(o => o.expected && !o.sent).length;
    s.officers = off.length;
    s.bwcNoReport = off.filter(o => o.bwcNoReport).length;
    s.needCat = c.items.filter(i => itemCheck(c, i)).length;
    s.rmsMissing = rmsSuppCheck(c).open.length;
    return s;
  }

  // last name + first initial: "Sampler, Rob" (Evidence.com) == "Sampler, Robert" (RMS); "Mockler, John S." == "Mockler, John"
  function officerKey(o) { return (String(o.last || '').trim() + '|' + String(o.first || '').trim().charAt(0)).toLowerCase(); }
  // Same officer across systems: same last name, and first names that can be the same person.
  // "Rob"/"Robert" (prefix), "Bill"/"William" (nickname), "M. Scott"/"Scott" (middle name used), "Steve M."/"Steve" (initial added).
  // "Mark"/"Michael" share an initial but are two people.
  const NICK = [['william', 'bill', 'will', 'billy', 'liam'], ['robert', 'rob', 'bob', 'bobby', 'robbie'], ['richard', 'rick', 'rich', 'dick', 'ricky'], ['michael', 'mike', 'mick'],
    ['james', 'jim', 'jimmy', 'jamie'], ['thomas', 'tom', 'tommy'], ['joseph', 'joe', 'joey'], ['john', 'jack', 'johnny', 'jon'], ['christopher', 'chris'], ['matthew', 'matt'],
    ['nicholas', 'nick'], ['anthony', 'tony'], ['steven', 'stephen', 'steve'], ['daniel', 'dan', 'danny'], ['david', 'dave'], ['edward', 'ed', 'eddie', 'ted'],
    ['elizabeth', 'liz', 'beth', 'betsy', 'eliza'], ['katherine', 'catherine', 'kathryn', 'kate', 'katie', 'kathy', 'cathy'], ['margaret', 'maggie', 'peggy', 'meg'],
    ['jennifer', 'jen', 'jenny'], ['samantha', 'sam'], ['samuel', 'sam'], ['alexander', 'alex'], ['alexandra', 'alex'], ['andrew', 'andy', 'drew'], ['benjamin', 'ben'],
    ['charles', 'charlie', 'chuck'], ['gregory', 'greg'], ['jeffrey', 'jeff'], ['joshua', 'josh'], ['kenneth', 'ken', 'kenny'], ['lawrence', 'larry'], ['patrick', 'pat'],
    ['patricia', 'pat', 'patty', 'trish'], ['raymond', 'ray'], ['ronald', 'ron'], ['timothy', 'tim'], ['zachary', 'zach', 'zac', 'zack'], ['nathaniel', 'nate', 'nathan'],
    ['jacob', 'jake'], ['gerald', 'jerry'], ['douglas', 'doug'], ['frederick', 'fred'], ['donald', 'don'], ['victoria', 'vicky', 'tori'], ['rebecca', 'becky'], ['susan', 'sue']];
  const nameWords = s => String(s || '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  function firstNamesMatch(a, b) {
    const A = nameWords(a), B = nameWords(b);
    if (!A.length || !B.length) return true;                      // nothing to contradict
    // "M. Scott" / "Milton": a leading initial that fits the other's first name (goes by the middle name)
    if ((A[0].length === 1 || B[0].length === 1) && A[0][0] === B[0][0]) return true;
    const full = w => w.length > 1;
    const same = (x, y) => x === y || (full(x) && full(y) && (x.startsWith(y) || y.startsWith(x))) || NICK.some(g => g.includes(x) && g.includes(y))
      || (!full(x) || !full(y)) && x[0] === y[0];
    // any given name of one fits any of the other ("M. Scott" ~ "Scott", "Steve M." ~ "Steven")
    const Af = A.filter(full), Bf = B.filter(full);
    if (Af.length && Bf.length) return Af.some(x => Bf.some(y => same(x, y)));
    return A.some(x => B.some(y => same(x, y)));
  }
  function sameOfficer(a, b) {
    const la = String(a.last || '').trim().toLowerCase(), lb = String(b.last || '').trim().toLowerCase();
    return !!la && la === lb && firstNamesMatch(a.first, b.first);
  }
  function officerStatus(c) {
    return (c.officers || []).map(o => {
      // RMS reports, incl. tow reports filed under Vehicle impound / towing
      const reps = c.items.filter(i => i.officer === o.id && (i.line === 'reports' || i.line === 'pros_report' || !!rmsKeyOf(i)) && i.cls === 'disc');
      // body cam tagged in Evidence.com with another case # (a related case, another agency's) doesn't call for a supp here
      const cd = digits(c.caseNo);
      const onThisCase = i => !(i.meta && i.meta.ecomCase) || !cd || digits(i.meta.ecomCase) === cd;
      const allBwc = c.items.filter(i => i.officer === o.id && i.cls === 'disc' && onBwc(i));
      const bwc = allBwc.filter(onThisCase);
      const autoDone = reps.length > 0;
      const autoSent = autoDone && reps.every(i => i.status === 'discovered');
      const done = o.doneManual != null ? o.doneManual : autoDone;
      const sent = o.sentManual != null ? o.sentManual : autoSent;
      return Object.assign({}, o, { reports: reps, bwc, bwcOther: allBwc.length - bwc.length, autoDone, autoSent, done, sent, bwcNoReport: !!o.expected && bwc.length > 0 && !done });
    });
  }

  // ---------------------------------------------------------------- outstanding work (dashboard)
  const STEPS = {
    ecom: 'Share with DA in Evidence.com', lf: 'In Laserfiche, not on DA Portal: possible missing discovery', qtel: 'Send PE List to DA Portal', send: 'Send to DA',
    rms: 'Check RMS for a missing supplement',
    wait: 'Requested: waiting to receive', work: 'Finish in Laserfiche', todo: 'Request or obtain', write: 'Get officer report', cat: 'Choose a category',
  };
  function stepFor(i) {
    const loc = i.loc || {};
    if (i.status === 'todo') return 'todo';
    if (i.status === 'awaiting') return loc.lf ? 'work' : 'wait';
    return loc.qtel ? 'qtel' : loc.ecom ? 'ecom' : loc.lf ? 'lf' : 'send';
  }
  // Heading for a grouped file shown on its own ("BWC – Last, First"). '' when the file was moved to a line its group heading doesn't describe.
  function soloLabel(i) {
    if (!i.group || !i.groupLabel) return '';
    const from = i.group.split('|')[1];
    return onLine(i, from) || (/^Interview – /.test(i.groupLabel) && INT_LINES.includes(from) && INT_LINES.includes(i.line)) ? i.groupLabel : '';
  }
  // One row per thing to do. Files in the same group, status and step share a row (n = number of files).
  // kind: 'item' | 'report' (officer report owed, no item yet) | 'line' (form line set to Requested by hand, nothing pending on it) | 'cat'
  function outstanding(c) {
    const rows = [], by = new Map();
    c.items.forEach(i => {
      if (i.cls === 'disc' && i.status !== 'discovered') {
        const step = stepFor(i), g = i.group || (i.line === 'pe_items' ? 'line:pe_items' : null);
        const key = g ? `${g}|${i.status}|${step}` : i.id;
        const since = (i.dates || {})[i.status] || String(i.created || '').slice(0, 10);
        let r = by.get(key);
        if (!r) {
          r = { kind: 'item', status: i.status, step, n: 0, id: i.id, item: i, group: i.group || null, line: i.line, also: [], since: '', label: '' };
          by.set(key, r); rows.push(r);
        }
        r.n++; alsoOf(i).forEach(l => { if (!r.also.includes(l)) r.also.push(l); });
        if (since && (!r.since || since < r.since)) r.since = since;
      }
      if (itemCheck(c, i)) rows.push({ kind: 'cat', status: 'cat', step: 'cat', n: 1, id: i.id, item: i, group: null, line: i.line, since: '', label: '' });
    });
    by.forEach(r => { r.label = r.n === 1 ? soloLabel(r.item) : r.group ? r.item.groupLabel || 'Group' : LINES[r.line].label; });
    officerStatus(c).forEach(o => {
      // a written report that is tracked and not sent is already a row above
      if (!o.expected || o.sent || o.reports.some(i => i.status !== 'discovered')) return;
      // body cam on this case but no supplement on the Portal: likely a supp sitting in RMS (or never written)
      const bwcGap = o.bwcNoReport && !o.done;
      rows.push({ kind: 'report', status: 'report', step: bwcGap ? 'rms' : o.done ? 'send' : 'write', n: 1, id: o.id, line: 'reports', since: '', bwc: o.bwcNoReport ? o.bwc.length : 0,
        label: `${o.last}${o.first ? ', ' + o.first : ''}: ${bwcGap ? 'body cam, but no supplement on the DA Portal' : o.done ? 'report written, not sent' : 'no report'}` });
    });
    // RMS supplement numbers not on the Portal (the item, if one exists, is already a row above)
    rmsSuppCheck(c).open.filter(m => !m.item).forEach(m => rows.push({ kind: 'rmsgap', status: 'report', step: 'rms', n: 1, id: String(m.n), line: 'reports', since: '',
      label: `${m.n === 0 ? 'Initial report (.000)' : 'Supplement ' + m.label}: not on the DA Portal` }));
    Object.values(LINES).forEach(L => {
      if (!isFormLine(L)) return;
      const r = computeLine(c, L.id);
      if (r.manual && r.value === 'Requested' && !r.out) rows.push({ kind: 'line', status: 'awaiting', step: 'wait', n: 1, id: L.id, line: L.id, since: '', label: `${L.label}: line set to Requested` });
    });
    return rows;
  }

  // ---------------------------------------------------------------- merge / diff
  function findMatch(c, rec, caseNo, used) {
    if (rec.key) { const k = c.items.find(i => i.key === rec.key) || c.items.find(i => !used.has(i.id) && i.key && normKey(i.key) === normKey(rec.key)); if (k) return k; }
    const nm = normName(rec.matchName || rec.name), lk = looseKey(rec.matchName || rec.name, caseNo);
    // an RMS report can also be in Laserfiche (key lf:…): match it by name and give it the RMS key
    const cand = c.items.filter(i => !used.has(i.id) && (!rec.key || !i.key || rec.source === 'portal' || (rec.source === 'rms' && String(i.key).startsWith('lf:'))));
    let m = cand.find(i => normName(i.name) === nm || (i.meta && i.meta.portalFile && normName(i.meta.portalFile) === nm));
    if (!m && lk.length > 3) m = cand.find(i => looseKey(i.name, caseNo) === lk);
    // A PE List on the Portal is the newest unsent Qtel list printed on or before the day it was sent.
    if (!m && rec.line === 'pe_list' && rec.source === 'portal') {
      m = c.items.filter(i => i.line === 'pe_list' && i.status !== 'discovered' && !used.has(i.id) && (i.meta.barcodes || []).length
        && (!rec.date || !(i.dates || {}).stored || i.dates.stored <= rec.date))
        .sort((a, b) => String((b.dates || {}).stored || b.created || '').localeCompare(String((a.dates || {}).stored || a.created || '')))[0];
    }
    return m || null;
  }

  function diffImport(c, parsed) {
    const changes = [], matched = []; const used = new Set(); let unchanged = 0;
    const caseNo = c.caseNo;
    for (const rec of parsed.records) {
      const it = findMatch(c, rec, caseNo, used);
      if (!it) { changes.push({ kind: 'new', rec }); continue; }
      used.add(it.id); matched.push({ item: it, rec });
      const locked = it.locked || {};
      const ch = { kind: 'update', rec, item: it, status: null, loc: [], attachKey: false, regress: false };
      if (STATUS_RANK[rec.status] > STATUS_RANK[it.status]) {
        if (!locked.status) ch.status = { from: it.status, to: rec.status };
      } else if (STATUS_RANK[rec.status] < STATUS_RANK[it.status] && parsed.type === 'ecom' && !rec.shareUnknown && it.status === 'discovered' && rec.status !== 'discovered') {
        ch.regress = true;
      }
      for (const k of Object.keys(rec.loc || {})) if (rec.loc[k] && !(it.loc || {})[k]) ch.loc.push(k);
      if (rec.key && !it.key) ch.attachKey = true;
      ch.gone = !!rec.gone && it.cls === 'disc' && !locked.cls;   // deleted in Evidence.com since the last import
      if (ch.status || ch.loc.length || ch.attachKey || ch.regress || ch.gone) changes.push(ch); else unchanged++;
    }
    // A "Shared On" date replaces a date the tracker had to assume (the import day), never one set by hand.
    const dates = parsed.type !== 'ecom' ? [] : matched.filter(m => m.rec.status === 'discovered' && m.rec.date && m.item.status === 'discovered'
      && m.item.dates.discovered !== m.rec.date && !(m.item.locked || {}).date && !(m.item.locked || {}).status
      && (m.item.history || []).some(h => h.d === m.item.dates.discovered && /Evidence\.com/.test(h.m)));
    const missing = [];
    if ((parsed.type === 'ecom' && !parsed.partial) || parsed.type === 'lf' || parsed.type === 'qtel') {
      const keys = new Set(parsed.records.map(r => normKey(r.key)));
      const prefix = { ecom: 'ecom:', lf: 'lf:', qtel: 'qtel:' }[parsed.type];
      c.items.forEach(i => { if (i.key && i.key.startsWith(prefix) && !keys.has(normKey(i.key))) missing.push(i); });
    }
    const newOfficers = [];
    const have = (c.officers || []).slice();
    for (const rec of parsed.records) {
      if (!rec.officer || have.some(o => sameOfficer(o, rec.officer))) continue;
      have.push(rec.officer); newOfficers.push(rec.officer);
    }
    return { changes, matched, dates, unchanged, missing, newOfficers };
  }

  // ---------------------------------------------------------------- DOCX fill (string-level XML edit)
  const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const textOf = x => (x.match(/<w:t(?:\s[^>]*)?>[^<]*<\/w:t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join('').replace(/&amp;/g, '&');
  const normLabel = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const KEY_LIST = Object.values(LINES).filter(l => l.key).sort((a, b) => b.key.length - a.key.length);

  function firstRPr(p) { const m = /<w:r(?:\s[^>]*)?>\s*(<w:rPr>[\s\S]*?<\/w:rPr>)/.exec(p); return m ? m[1] : ''; }
  function run(rpr, text, extra) { return `<w:r>${rpr}${extra || ''}<w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`; }
  const tabRun = rpr => `<w:r>${rpr}<w:tab/></w:r>`;
  function underline(rpr) { return rpr ? rpr.replace('</w:rPr>', '<w:u w:val="single"/></w:rPr>') : '<w:rPr><w:u w:val="single"/></w:rPr>'; }
  function replaceRuns(p, runs) {
    const open = /^<w:p(?:\s[^>]*)?>/.exec(p)[0];
    const ppr = (/<w:pPr>[\s\S]*?<\/w:pPr>/.exec(p) || [''])[0];
    const bm = (p.match(/<w:bookmark(Start|End)[^>]*\/>/g) || []).join('');
    return open + ppr + bm + runs + '</w:p>';
  }

  /**
   * opts: { values: {lineId: true/false | 'In File'|...|''}, header: {defendants, agency, caseNo, assist, assistNos}, notes: [lines] }
   */
  function fillChecklistXml(xml, opts) {
    const mapped = [], unmapped = [];
    const H = opts.header || {};
    let notesDone = false;
    let out = xml.replace(/<w:p(?=[\s>])[\s\S]*?<\/w:p>/g, p => {
      const outside = p.replace(/<w:sdt>[\s\S]*?<\/w:sdt>/g, '');
      const label = textOf(outside).trim();
      const nl = normLabel(label);
      // ---- header lines
      if (/^DEFENDANT\(S\):/i.test(label)) {
        const r = firstRPr(p);
        return replaceRuns(p, run(r, 'DEFENDANT(S):  ') + run(underline(r), H.defendants || ' '));
      }
      if (/^AGENCY:/i.test(label) && /CASE/i.test(label)) {
        const r = firstRPr(p);
        const ag = H.agency || '';
        const tabs = Math.max(1, 6 - Math.floor(ag.length / 9));
        return replaceRuns(p, run(r, 'AGENCY: ') + run(underline(r), ag || '______________') + tabRun(r).repeat(tabs) +
          run(r, 'AGENCY CASE NUMBER: ') + run(underline(r), H.caseNo || '______________________'));
      }
      if (/^ASSISTING AGENCY:/i.test(label) && !/<w:sdt>/.test(p)) {
        const r = firstRPr(p);
        const as = H.assist || '';
        return replaceRuns(p, run(r, 'ASSISTING AGENCY: ') + run(underline(r), as || '_____________') + tabRun(r).repeat(as.length > 14 ? 1 : 2) +
          run(r, 'CASE NUMBER(S): ') + run(underline(r), H.assistNos || '___________________________'));
      }
      if (/^DISCOVERY NOTES FOR DA/i.test(label)) {
        notesDone = true;
        return p + notesParas(p, opts.notes || []);
      }
      if (!/<w:sdt>/.test(p)) return p;
      const L = KEY_LIST.find(l => nl.startsWith(l.key));
      if (!L) { unmapped.push(label); return p; }
      mapped.push(L.id);
      const v = opts.values ? opts.values[L.id] : undefined;
      return p.replace(/<w:sdt>[\s\S]*?<\/w:sdt>/g, sdt => {
        if (/<w14:checkbox>/.test(sdt)) {
          const on = !!v;
          return sdt.replace(/<w14:checked w14:val="[01]"\/>/, `<w14:checked w14:val="${on ? 1 : 0}"/>`)
            .replace(/(<w:sdtContent>[\s\S]*?<w:t(?:\s[^>]*)?>)[☐☒]/, `$1${on ? '☒' : '☐'}`);
        }
        if (/<w:dropDownList>/.test(sdt)) {
          const val = typeof v === 'string' ? v : '';
          const pr = /<w:sdtPr>[\s\S]*?<\/w:sdtPr>/.exec(sdt)[0];
          let npr = pr.replace(/<w:showingPlcHdr\/>/g, '');
          let content;
          if (!val) {
            npr = npr.replace('<w:dropDownList>', '<w:showingPlcHdr/><w:dropDownList>');
            content = '<w:r><w:rPr><w:rStyle w:val="PlaceholderText"/></w:rPr><w:t>Choose an item.</w:t></w:r>';
          } else {
            content = `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/></w:rPr><w:t xml:space="preserve">${xmlEsc(val)}</w:t></w:r>`;
          }
          return sdt.replace(pr, npr).replace(/<w:sdtContent>[\s\S]*?<\/w:sdtContent>/, `<w:sdtContent>${content}</w:sdtContent>`);
        }
        return sdt;
      });
    });
    const notes = opts.notes || [];
    if (!notesDone && notes.length) {
      const idx = out.lastIndexOf('<w:sectPr');
      const para = '<w:p><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:b/></w:rPr><w:t>DISCOVERY NOTES FOR DA:</w:t></w:r></w:p>';
      out = out.slice(0, idx) + '<w:p/>' + para + notesParas('', notes) + out.slice(idx);
    }
    return { xml: out, mapped, unmapped };
  }
  function notesParas(p, lines) {
    return lines.map(l => `<w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/></w:rPr><w:t xml:space="preserve">${xmlEsc(l)}</w:t></w:r></w:p>`).join('');
  }

  function checklistValues(c, form) {
    const vals = {};
    Object.values(LINES).forEach(L => {
      if (!isFormLine(L)) return;
      vals[L.id] = computeLine(c, L.id).value;
    });
    return vals;
  }

  function notesFor(c, form, includePending) {
    const lines = [];
    String(c.daNotes || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach(s => lines.push(s));
    Object.values(LINES).forEach(L => {
      if (!isFormLine(L) || !L.forms.includes(form)) return;
      const r = computeLine(c, L.id);
      if (r.value === 'Other (specify below)' && r.other) lines.push(`${L.formLabel}: ${r.other}`);
    });
    if (includePending) {
      const pend = c.items.filter(i => i.cls === 'disc' && i.status !== 'discovered' && LINES[i.line] && LINES[i.line].type !== 'app' && LINES[i.line].forms.includes(form));
      if (pend.length) {
        lines.push('Outstanding / to be provided as received:');
        const seen = new Set();
        pend.forEach(i => {
          const also = alsoOf(i);
          const label = (i.group && i.groupLabel ? i.groupLabel : i.name).replace(/^\d{6,}\s+/, '') + (also.length ? ` (${[i.line].concat(also).map(shortLine).join(' / ')})` : '');
          if (seen.has(label)) return; seen.add(label);
          lines.push(`  • ${label} (${STATUS_LABEL[i.status]})`);
        });
      }
    }
    return lines;
  }

  // ---------------------------------------------------------------- Laserfiche vs. DA Portal (the Portal is the authority)
  // notUpdated: on the Portal, but Laserfiche "Uploaded to DA" still says No/NA (Records didn't update it).
  // missing: in Laserfiche, discoverable, not on the Portal (possible missing discovery). saidYes: of those, LF says Yes.
  function lfPortalCheck(c) {
    const lf = c.items.filter(i => i.loc && i.loc.lf);
    const notUpdated = lf.filter(i => i.loc.portal && i.status === 'discovered' && /^n/i.test(String((i.meta || {}).lfUploaded || '')));
    const missing = lf.filter(i => i.cls === 'disc' && i.status !== 'discovered' && !i.loc.portal);
    const saidYes = missing.filter(i => /^y/i.test(String((i.meta || {}).lfUploaded || '')));
    // Renamed in Laserfiche after it went to the Portal? Suggest the closest Portal-only file (the user confirms).
    const portalOnly = c.items.filter(i => i.loc && i.loc.portal && !i.loc.lf && i.status === 'discovered' && i.source !== 'ecom');
    const suggest = new Map();
    missing.forEach(i => {
      let best = null, bs = 0;
      portalOnly.forEach(p => {
        // it can't have been sent before it existed in Laserfiche
        if (i.dates && i.dates.stored && p.dates && p.dates.discovered && p.dates.discovered < i.dates.stored) return;
        const s = nameSimilarity(i.name, p.meta.portalFile || p.name, c.caseNo);
        const need = p.line === i.line ? 0.6 : 0.8;
        if (s >= need && s > bs) { bs = s; best = p; }
      });
      if (best) suggest.set(i.id, best);
    });
    return { notUpdated, missing, saidYes, suggest };
  }
  // 0..1: how alike two file names are, ignoring the case #, extension, "(2)" copies, template prefixes and punctuation
  function nameSimilarity(a, b, caseNo) {
    const cd = digits(caseNo);
    const toks = s => {
      let n = noSupp(String(s || '').toLowerCase()).replace(/\.(pdf|docx?|xlsx?|jpe?g|png)$/, '').replace(/\(\d+\)/g, ' ');
      if (cd) n = n.split(cd).join(' ');
      return new Set(n.split(/[^a-z0-9]+/).filter(w => w && !['docs', 'doc', 'other', 'the', 'and', 'of', 'for', 'to', 'a'].includes(w)));
    };
    const A = toks(a), B = toks(b); if (!A.size || !B.size) return 0;
    let both = 0; A.forEach(w => { if (B.has(w)) both++; });
    // "LE Agency" and "LE Agency (2)" are two different files that Laserfiche numbered, not a rename
    const copy = s => (/\((\d+)\)/.exec(String(s)) || [, '1'])[1];
    if (both === A.size && both === B.size && copy(a) !== copy(b)) return 0;
    if (both < 2) return 0;
    const jac = both / (A.size + B.size - both);
    // A rename adds or drops words on one side ("Signed", a name, "SUPP DOCS"); words missing on both sides means
    // two different documents ("Consent … Leo Park" vs "Consent … Ava Cole"), so only near-identical counts.
    const subset = both === Math.min(A.size, B.size);
    return subset && both >= 3 ? Math.max(0.9, jac) : jac;
  }
  // ---------------------------------------------------------------- RMS supplements (RMS can't export a list)
  // Supplements are numbered .001, .002… on the case. Any number missing below the highest one on the Portal, or above
  // it up to the highest the user saw in RMS (c.checks.rms.highest), may be a report that never went to the DA.
  // c.rmsResolved[n] = 'void' (doesn't exist / voided in RMS) or 'na' (not discoverable) clears a number.
  // the RMS report key of an item: its own key, or meta.rmsKey when the item came from Laserfiche first
  const rmsKeyOf = i => (/^rms:/.test(i.key || '') ? i.key : (i.meta && i.meta.rmsKey) || '');
  function rmsSuppCheck(c) {
    const cd = digits(c.caseNo), sent = new Map();
    let initial = null;
    (c.items || []).forEach(i => {
      let m = /^rms:(\d+)\.(\d+)[a-z]?$/.exec(rmsKeyOf(i));      // ".004a" is part of supplement .004
      // an unnamed RMS report the user renamed ("Supplement .098 – Last, First") counts as that supplement
      if (!m && i.line === 'reports') { const r = /^supplement\s+\.?(\d{1,3})\b/i.exec(i.name || ''); if (r) m = [null, cd, r[1]]; }
      if (!m || m[1] !== cd) return;
      const n = +m[2];
      if (n === 0) { if (!initial || i.status === 'discovered') initial = i; return; }
      if (i.status === 'discovered' || !sent.has(n)) sent.set(n, i);
    });
    const onPortal = [...sent.keys()].filter(n => sent.get(n).status === 'discovered');
    const maxSent = onPortal.length ? Math.max(...onPortal) : 0;
    const rms = (c.checks && c.checks.rms) || {};
    // rms.known: supplement numbers known to exist in RMS (e.g. from VIPER's RMS imports); rms.highest: typed by the user
    const known = (rms.known || []).map(Number).filter(n => n > 0);
    const highest = Math.max(maxSent, +rms.highest || 0, ...known, 0);
    const res = c.rmsResolved || {};
    const missing = [];
    // the Initial report (.000) has to go too once any supplement has
    if (highest > 0 && !(initial && (initial.status === 'discovered' || initial.cls !== 'disc')))
      missing.push({ n: 0, label: '.000', item: initial, above: false, resolved: res['0'] || '' });
    for (let n = 1; n <= highest; n++) {
      const it = sent.get(n);
      if (it && it.status === 'discovered') continue;
      if (it && it.cls !== 'disc') continue;
      const r = res[String(n)];
      missing.push({ n, label: '.' + String(n).padStart(3, '0'), item: it || null, above: n > maxSent, resolved: r || '' });
    }
    return { maxSent, highest, checked: rms.date || '', open: missing.filter(m => !m.resolved), resolved: missing.filter(m => m.resolved) };
  }
  // Manual checks the app can't do itself. Stale = never done, or done before the newest import.
  const CHECKS = [['qtel', 'Qtel'], ['rms', 'RMS'], ['ecom', 'Evidence.com']];
  // A check that doesn't apply: marked so by hand, or the Prosecution Report says there's no such evidence
  // (and none has turned up since). Returns the reason, or ''.
  function checkNA(c, k) {
    if (((c.checks || {})[k] || {}).na) return 'Marked not applicable';
    const ev = (c.filing || {}).evidence || {};
    if (k === 'qtel' && ev.physical === false && !(c.items || []).some(i => (i.loc || {}).qtel)) return 'Prosecution Report: no custodial items';
    if (k === 'ecom' && ev.digital === false && !(c.items || []).some(i => (i.loc || {}).ecom)) return 'Prosecution Report: no digital evidence';
    return '';
  }
  // records that aren't imports of case files don't make a check stale
  const NOT_IMPORTS = ['generate', 'prosreport', 'email'];
  function staleChecks(c) {
    const lastImp = (c.imports || []).filter(e => !NOT_IMPORTS.includes(e.type)).map(e => String(e.date || '').slice(0, 10)).sort().pop() || '';
    return CHECKS.filter(([k]) => { if (checkNA(c, k)) return false; const d = ((c.checks || {})[k] || {}).date; return !d || (lastImp && d < lastImp); }).map(([k]) => k);
  }

  // Evidence.com items that reached only a DA office other than this tracker's (e.g. the 1st JD).
  const otherDAOnly = i => i.source === 'ecom' && i.status === 'discovered' && !!(i.meta || {}).sharedTo
    && daOffices(i.meta.sharedTo).length > 0 && !daOffices(i.meta.sharedTo).some(o => HOME_DA.test(o));

  const API = {
    SECTIONS, LINES, DD_VALUES, STATUSES, STATUS_LABEL, STATUS_RANK, CATEGORY_RULES,
    CHILDREN, isFormLine, prettyName, categorize, todayISO, fmtDate, usToISO, ecomDateToISO, digits, normName, looseKey, uid, titleName,
    normKey, parseDelimited, detectText, decodeBytes, parseEcom, parseLF, parsePortalText, parseAttachmentListPages, parseQtelPages, qtelCompare,
    parseProsReportPages, evidenceFlags, ageOn, COUNTIES, FILING_TYPES, UNITS, DEFAULT_CONTACTS, DEFAULT_TEMPLATES, typeLabel, firstLast, notifyPlan, dispatchEmail, mailtoUrl, filingRequirements, checkNA, NOT_IMPORTS, chargeLine, JEFFCO_FIELDS, helvWidth, fitPdfFieldText,
    shareDate, INT_LINES, interviewLine, personLine, notDiscoverable, lfPortalCheck, nameSimilarity, rmsSuppCheck, staleChecks, CHECKS, otherDAOnly, daOffices, HOME_DA_NAME, UNNAMED_RMS, editDist, suggestLines, checkCategory, itemCheck, compareEcom,
    computeLine, caseStats, outstanding, soloLabel, DUAL_LINES, shortLine, alsoOf, onLine, onBwc, STEPS, officerKey, sameOfficer, officerStatus, diffImport, fillChecklistXml, checklistValues, notesFor, xmlEsc,
  };
  root.DT = API;
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
})(typeof window !== 'undefined' ? window : globalThis);
