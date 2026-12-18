/**
 * modules/cvip/cvip-model.js — NCMEC CVIP "Newly Identified Child Victim
 * Submission" (May 2024 form) for ICAC cases. Pure logic, no DOM, no storage:
 * the Victims tab UI (cvip-ui.js) and the PDF printer (cvip-pdf.js, main
 * process) both use it.
 *
 *   available(case)            only cases explicitly marked ICAC (icac === true)
 *   sources(raw)               case data → the values a submission may copy
 *   create / duplicate / ...   submission records and their history
 *   setField / rows / pull     edits, pickers, "Pull latest from case"
 *   check(sub)                 pre-export check: blocking / brought forward / information
 *   printable(sub)             what the PDF prints (Child # only, never a victim name)
 *
 * A submission is a COPY. Nothing here writes to Victims, Suspects, Case Info,
 * Forensics or the profile. Victims appear only as "Child N"; a victim's name
 * lives only in the internal link (victimRef.fingerprint = normalized
 * name|YYYYMMDD, the same identity CaseStores uses) and is used only to look
 * for that name in the submission's own text.
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.CvipModel = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var FORM_VERSION = 'May 2024';
    var STORE_PREFIX = 'cvipSubmissions_';

    /* ── option lists (official order and wording; CSAM where the form had older wording) ── */
    var MEDIA_SUBMITTED = [
        { key: 'cd', label: 'CD' }, { key: 'dvd', label: 'DVD' }, { key: 'hardcopies', label: 'hard copies' },
        { key: 'vhs', label: 'VHS' }, { key: 'harddrive', label: 'hard drive' },
        { key: 'thumbdrive', label: 'thumbdrive' }, { key: 'bluray', label: 'Blu-Ray' }
    ];
    var MEDIA_TYPES = [
        { key: 'camera_phone', label: 'Camera Phone' }, { key: 'digital_photos', label: 'Digital Photos' },
        { key: 'digital_videos', label: 'Digital Videos' }, { key: 'magazine', label: 'Magazine' },
        { key: 'videotape', label: 'Videotape' }, { key: 'webcam', label: 'Web cam' },
        { key: 'polaroid', label: 'Polaroid' }
    ];
    var RP_FLAGS = [
        { key: 'human_trafficker', label: 'Human Trafficker' },
        { key: 'rso', label: 'Registered Sex Offender' }
    ];
    var APPS = [
        { key: 'website', label: 'Website' }, { key: 'email', label: 'Email' }, { key: 'im', label: 'Instant Message' },
        { key: 'cell', label: 'Cell Phone' }, { key: 'sns', label: 'Social Network Site (SNS)' }, { key: 'gaming', label: 'Online Gaming' },
        { key: 'chat', label: 'Chat Room' }, { key: 'p2p', label: 'Peer to Peer' }, { key: 'newsgroup', label: 'Newsgroup' },
        { key: 'ftp', label: 'File Transfer Protocol (FTP)' }, { key: 'webcam', label: 'Webcam' }, { key: 'irc', label: 'Internet Relay Chat (IRC)' },
        { key: 'tor', label: 'TOR' }, { key: 'cloud', label: 'Cloud' }, { key: 'livestream', label: 'Livestream' }
    ];
    var CHARGES = [
        { key: 'possession', label: 'Possession' }, { key: 'distribution', label: 'Distribution' },
        { key: 'production', label: 'Production' }, { key: 'contact', label: 'Contact Offense' },
        { key: 'extortion', label: 'Extortion' }, { key: 'receipt', label: 'Receipt' }
    ];
    var INITIATION = [
        { key: 'cybertip', label: 'CyberTipline Report' },
        { key: 'trading', label: 'Online CSAM Trading Investigation' },
        { key: 'undercover', label: 'Undercover CSAM Investigation' },
        { key: 'other_criminal', label: 'Other Criminal Investigation (e.g. fraud)' },
        { key: 'third_csam', label: 'Third Party Reporting of CSAM Offense (distribution or collection)' },
        { key: 'third_handson', label: 'Third Party Reporting of Hands-On Sexual Abuse (including production)' },
        { key: 'disclosure', label: 'Child Disclosure of Hands-On Sexual Abuse (including production)' }
    ];
    var YESNO = [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }];
    var PREFERRED = [{ key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' }];
    var LISTSERV = [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }, { key: 'already', label: 'Already subscribed' }];
    var SERVES_AS = [{ key: 'secondary', label: 'Secondary' }, { key: 'alternate', label: 'Alternate' }];

    var SECTIONS = [
        { key: 'sub', label: 'Submission Information' },
        { key: 'poc', label: 'Point of Contact Information' },
        { key: 'case', label: 'Case Information' },
        { key: 'rp', label: 'Reported Person Information' },
        { key: 'child', label: 'Child Victim Information' },
        { key: 'interpol', label: 'Interpol permission' },
        { key: 'summary', label: 'Brief Case Summary' },
        { key: 'survivors', label: 'Services for Survivors' },
        { key: 'additional', label: 'Additional Information' }
    ];

    /* Every scalar field / checkbox group on the form (spec section 7 ids). */
    var FIELDS = {
        S1: { sec: 'sub', kind: 'whole', label: '# of images submitted' },
        S2: { sec: 'sub', kind: 'whole', label: '# of videos submitted' },
        S3: { sec: 'sub', kind: 'media', label: 'Type and Number of Media' },
        S4: { sec: 'sub', kind: 'text', label: 'Operation, if applicable' },
        S5: { sec: 'sub', kind: 'date', label: 'Date Media Seized by Law Enforcement' },
        S6: { sec: 'sub', kind: 'choice', options: YESNO, label: 'Does this submission contain Possible GAI (Generative Artificial Intelligence) Files?' },
        S7: { sec: 'sub', kind: 'whole', label: 'If yes, # of GAI files submitted' },
        P1: { sec: 'poc', kind: 'text', label: 'Primary Point of Contact: Name', auto: 'profile' },
        P2: { sec: 'poc', kind: 'text', label: 'Primary Point of Contact: Agency', auto: 'profile' },
        P3: { sec: 'poc', kind: 'text', label: 'Primary Point of Contact: Mailing Address', auto: 'profile' },
        P4: { sec: 'poc', kind: 'text', label: 'Primary Point of Contact: Phone Number', auto: 'profile' },
        P5: { sec: 'poc', kind: 'text', label: 'Primary Point of Contact: Email Address', auto: 'profile' },
        P6: { sec: 'poc', kind: 'choice', options: PREFERRED, label: 'Primary Point of Contact: Preferred method of contact?' },
        P7: { sec: 'poc', kind: 'choice', options: LISTSERV, label: 'Primary Point of Contact: CVIP listserv' },
        C1: { sec: 'case', kind: 'text', label: 'Case Number', auto: 'case' },
        C2: { sec: 'case', kind: 'text', label: 'Jurisdiction of production of files', auto: 'case' },
        C3: { sec: 'case', kind: 'zip', label: 'Zip code of jurisdiction of production', auto: 'case' },
        C4: { sec: 'case', kind: 'date', label: 'Date identified by LEA' },
        C5: { sec: 'case', kind: 'whole', label: 'Number of child victims' },
        C6: { sec: 'case', kind: 'range', label: 'Date range of when media was produced' },
        C7: { sec: 'case', kind: 'whole', label: 'Approximate number of media files in series' },
        C8: { sec: 'case', kind: 'checks', options: MEDIA_TYPES, label: 'Media type' },
        C9: { sec: 'case', kind: 'text', label: 'Known related CyberTipline/Technical Assistance reports', auto: 'cybertips' },
        I1: { sec: 'interpol', kind: 'choice', options: YESNO, label: 'Permission for certain case information to be submitted to Interpol' },
        B1: { sec: 'summary', kind: 'textarea', label: 'Brief Case Summary', auto: 'case' },
        F1: { sec: 'survivors', kind: 'choice', options: YESNO, label: 'Permission to be contacted by NCMEC regarding further resources for the victim\'s family' },
        F3: { sec: 'survivors', kind: 'contact', parts: ['name', 'agency', 'phone', 'email'], label: 'Victim Specialist Information' },
        F4: { sec: 'survivors', kind: 'contact', parts: ['name', 'phone', 'email'], label: 'Child Advocacy Center Information' },
        A1: { sec: 'additional', kind: 'checks', options: RP_FLAGS, label: 'Check all that apply to the reported person' },
        A2: { sec: 'additional', kind: 'choice', options: YESNO, label: 'Confirmed or believed distribution of these files?' },
        A3: { sec: 'additional', kind: 'apps', options: APPS, label: 'Applications used by the suspect to acquire/distribute files' },
        A4: { sec: 'additional', kind: 'choice', options: YESNO, label: 'Files of the victim currently posted on public websites?' },
        A5: { sec: 'additional', kind: 'textarea', label: 'If so yes, please list URLs' },
        A6: { sec: 'additional', kind: 'checks', options: CHARGES, label: 'Current Pending Charges' },
        A8: { sec: 'additional', kind: 'checks', options: INITIATION, label: 'How was the Case Initiated?', auto: 'cybertips' },
        A9: { sec: 'additional', kind: 'text', label: 'CyberTipline Report: CT #s', auto: 'cybertips' },
        A10: { sec: 'additional', kind: 'choice', options: YESNO, label: 'Does this case have any nexus to the United States Mail system?' }
    };
    var FIELD_KEYS = Object.keys(FIELDS);
    var SOURCE_NOTE = {
        victims: 'From Victims tab', 'case': 'From Case Info', suspects: 'From Suspects',
        profile: 'From your VIPER profile', forensics: 'From Forensics', cybertips: 'From CyberTips / Case Info'
    };
    var EDITED_NOTE = 'Edited in this submission';
    var CHANGED_NOTE = 'Changed in case since this submission was filled';
    var JUVENILE_NOTE = 'Name left off: CVIP does not maintain names for juvenile Reported Persons.';
    var SELF_PRODUCTION_LABEL = 'Self-Production case \u2014 child created media on their own volition';
    var GAI_REMINDER = 'When possible, please include this content in a separate folder from other submitted images/videos';
    var HARD_DRIVE_REMINDER = 'If you are submitting a hard drive, please do so in an antistatic bag.';
    var R4_EXCLUDED = { ssn: 1, dl: 1, fbi: 1, sid: 1 };
    var IDENT_LABEL = { email: 'Email', phone: 'Phone', username: 'Username', ip: 'IP' };

    /* ── small helpers ─────────────────────────────────────────────── */
    function str(v) { return v == null ? '' : String(v); }
    function trim(v) { return str(v).trim(); }
    function arr(v) { return Array.isArray(v) ? v : []; }
    function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
    function same(a, b) { return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b); }
    function norm(v) { return trim(v).toLowerCase().replace(/\s+/g, ' '); }
    function isoNow(now) { return (now instanceof Date ? now : new Date()).toISOString(); }
    function pad2(n) { return ('0' + n).slice(-2); }
    function localYmd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }

    var _seq = 0;
    function newId(prefix, now) {
        _seq = (_seq + 1) % 1679616;
        var t = (now instanceof Date ? now : new Date()).getTime().toString(36);
        return prefix + t + _seq.toString(36) + Math.floor(Math.random() * 1679616).toString(36);
    }

    /* Dates: stored ISO (YYYY-MM-DD) when VIPER can read them; anything else
     * is kept as typed (and brought forward as not a valid date). */
    function parseDate(v) {
        var s = trim(v);
        if (!s) return null;
        var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
        var y, mo, d;
        if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
        else {
            m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
            if (!m) return null;
            y = +m[3]; mo = +m[1]; d = +m[2];
        }
        if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1900 || y > 2200) return null;
        var dt = new Date(Date.UTC(y, mo - 1, d));
        if (dt.getUTCMonth() !== mo - 1) return null;
        return { y: y, m: mo, d: d, iso: y + '-' + pad2(mo) + '-' + pad2(d) };
    }
    function toIso(v) { var p = parseDate(v); return p ? p.iso : trim(v); }
    function fmtDate(v) { var p = parseDate(v); return p ? pad2(p.m) + '/' + pad2(p.d) + '/' + p.y : trim(v); }
    function cmpDate(a, b) { return a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0; }
    /** Full years from dob to at (the birthday not yet reached that year = one less). */
    function ageAt(dob, at) {
        var D = typeof dob === 'object' && dob && dob.iso ? dob : parseDate(dob);
        var A = typeof at === 'object' && at && at.iso ? at : parseDate(at);
        if (!D || !A || cmpDate(D, A) > 0) return null;
        var age = A.y - D.y;
        if (A.m < D.m || (A.m === D.m && A.d < D.d)) age--;
        return age;
    }
    /** Age range when media was produced (spec 8.1 rule 5). '' when it cannot be worked out. */
    function ageRange(dob, from, to) {
        var D = parseDate(dob), F = parseDate(from), T = parseDate(to);
        if (!D) return '';
        if (trim(from) && !F) return '';
        if (trim(to) && !T) return '';
        if (!F && !T) return '';
        if (F && T && cmpDate(F, T) > 0) return '';
        var first = F || T, last = T || F;
        if (cmpDate(D, first) > 0) return '';
        var a = ageAt(D, first), b = ageAt(D, last);
        if (a == null || b == null) return '';
        return a === b ? String(a) : a + '\u2013' + b;
    }
    function isWhole(v) { return /^\d+$/.test(trim(v)); }
    function isZip(v) { return /^\d{5}(-\d{4})?$/.test(trim(v)); }
    function isEmail(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trim(v)); }
    function zipFrom(text) {
        var m = str(text).match(/\b\d{5}(?:-\d{4})?\b/g);
        return m ? m[m.length - 1] : '';
    }
    function fingerprint(name, dob) {
        var n = norm(name), d = parseDate(dob);
        var dd = d ? d.iso.replace(/-/g, '') : str(dob).replace(/\D+/g, '').slice(0, 8);
        return (n || dd) ? n + '|' + dd : '';
    }
    function refName(ref) { return ref && ref.fingerprint ? str(ref.fingerprint).split('|')[0] : ''; }

    /* ── ICAC gate + storage key ───────────────────────────────────── */
    function available(c) { return !!(c && typeof c === 'object' && c.icac === true); }
    function storeKey(caseId) { return STORE_PREFIX + str(caseId); }

    /* ── case data → copyable values ─────────────────────────────────
     * raw: { caseObj, victims, suspects, cyberTips, devices,
     *        profile: { userInfo, agencyProfile, customerName, agency } }
     */
    function oneLine(v) { return str(v).split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean).join(', '); }
    function sources(raw) {
        raw = raw || {};
        var c = raw.caseObj || {};
        var pr = raw.profile || {};
        var ui = pr.userInfo || {}, ap = pr.agencyProfile || {};
        var tips = [], seen = {};
        function addTip(n) { n = trim(n); if (n && !seen[n]) { seen[n] = true; tips.push(n); } }
        arr(raw.cyberTips).forEach(function (t) { if (t) addTip(t.reportNumber || t.tipNumber); });
        addTip(c.cybertipNumber);
        return {
            'case': {
                caseNumber: trim(c.caseNumber),
                location: oneLine(c.locationOfOccurrence),
                zip: zipFrom(c.locationOfOccurrence),
                synopsis: trim(c.synopsis)
            },
            profile: {
                name: trim(ui.officerName) || trim(ap.affiantName) || trim(pr.customerName),
                agency: trim(ap.agencyName) || trim(ui.agencyName) || trim(pr.agency),
                address: oneLine(ap.agencyAddress),
                phone: trim(ap.affiantPhone),
                email: trim(ap.affiantEmail)
            },
            tips: tips,
            victims: arr(raw.victims).filter(Boolean).map(function (v) {
                return {
                    ref: { fingerprint: fingerprint(v.name, v.dob) },
                    label: trim(v.name) || '(no name)',
                    dob: toIso(v.dob), gender: trim(v.sex || v.gender),
                    ethnicity: trim(v.ethnicity || v.race),
                    currentZip: zipFrom(v.addressCityStateZip || v.address)
                };
            }).filter(function (v) { return v.ref.fingerprint; }),
            suspects: arr(raw.suspects).filter(Boolean).map(function (s) {
                return {
                    ref: { fingerprint: fingerprint(s.name, s.dob) },
                    label: trim(s.name) || '(no name)',
                    name: trim(s.name), dob: toIso(s.dob), gender: trim(s.sex || s.gender),
                    ethnicity: trim(s.ethnicity || s.race),
                    accountsAndIps: arr(s.identifiers).filter(function (i) {
                        return i && trim(i.value) && !R4_EXCLUDED[norm(i.type)];
                    }).map(function (i) {
                        var t = IDENT_LABEL[norm(i.type)] || trim(i.type) || 'Other';
                        return t + (trim(i.platform) ? ' (' + trim(i.platform) + ')' : '') + ': ' + trim(i.value);
                    }).join('; ')
                };
            }).filter(function (s) { return s.ref.fingerprint; }),
            devices: arr(raw.devices).filter(function (d) { return d && d.id != null; }).map(function (d) {
                return {
                    ref: { id: str(d.id) },
                    label: [trim(d.makeModel), trim(d.modelNumber), trim(d.deviceCategory)].filter(Boolean).join(' \u00b7 ') || 'Device',
                    make: trim(d.makeModel), model: trim(d.modelNumber)
                };
            })
        };
    }

    /* The case value each auto field copies (spec section 7). */
    function autoValue(key, src) {
        src = src || {};
        var p = src.profile || {}, c = src['case'] || {}, tips = arr(src.tips);
        switch (key) {
            case 'P1': return p.name || '';
            case 'P2': return p.agency || '';
            case 'P3': return p.address || '';
            case 'P4': return p.phone || '';
            case 'P5': return p.email || '';
            case 'C1': return c.caseNumber || '';
            case 'C2': return c.location || '';
            case 'C3': return c.zip || '';
            case 'B1': return c.synopsis || '';
            case 'C9': return tips.join(', ');
            case 'A8': return tips.length ? ['cybertip'] : [];
            case 'A9': return tips.join(', ');
        }
        return undefined;
    }

    function blankValue(kind) {
        switch (kind) {
            case 'checks': return [];
            case 'media': return { ticked: [], counts: {}, other: '' };
            case 'apps': return { ticked: [], other: '' };
            case 'range': return { from: '', to: '' };
            case 'contact': return { name: '', agency: '', phone: '', email: '' };
        }
        return '';
    }
    function blankField(key, now) {
        var f = FIELDS[key];
        return { value: blankValue(f.kind), source: f.auto || 'manual', sourceValue: null, edited: false, filledAt: isoNow(now) };
    }
    function blankPoc() {
        return { name: '', agency: '', mailingAddress: '', phone: '', email: '', preferred: null, servesAs: null, listserv: null };
    }

    /* Repair a stored record so every field and list exists (older records, hand edits). */
    function normalize(sub) {
        var s = (sub && typeof sub === 'object') ? sub : {};
        s.id = str(s.id) || newId('cvip_');
        s.number = Math.max(1, parseInt(s.number, 10) || 1);
        s.type = s.type === 'supplemental' ? 'supplemental' : 'original';
        s.supplementsId = s.supplementsId ? str(s.supplementsId) : null;
        s.label = str(s.label);
        s.status = ['draft', 'exported', 'submitted'].indexOf(s.status) >= 0 ? s.status : 'draft';
        s.submittedDate = s.submittedDate ? str(s.submittedDate) : null;
        s.submittedNote = str(s.submittedNote);
        s.formVersion = FORM_VERSION;
        s.selfProduction = !!s.selfProduction;
        s.selfProductionKept = s.selfProductionKept && typeof s.selfProductionKept === 'object' ? s.selfProductionKept : null;
        s.victims = arr(s.victims).filter(Boolean);
        s.reportedPersons = arr(s.reportedPersons).filter(Boolean);
        s.devices = arr(s.devices).filter(Boolean);
        s.additionalPocs = arr(s.additionalPocs).filter(Boolean).map(function (p) { return Object.assign(blankPoc(), p); });
        [s.victims, s.reportedPersons, s.devices].forEach(function (list) {
            list.forEach(function (r) {
                if (!r.rowId) r.rowId = newId('r');
                if (!r.src || typeof r.src !== 'object') r.src = {};
                if (!r.edited || typeof r.edited !== 'object') r.edited = {};
            });
        });
        s.fields = (s.fields && typeof s.fields === 'object') ? s.fields : {};
        FIELD_KEYS.forEach(function (k) {
            var f = s.fields[k];
            if (!f || typeof f !== 'object' || !('value' in f)) s.fields[k] = blankField(k);
            else {
                var b = blankValue(FIELDS[k].kind);
                if (Array.isArray(b) && !Array.isArray(f.value)) f.value = [];
                else if (b && typeof b === 'object' && !Array.isArray(b)) f.value = Object.assign(b, f.value && typeof f.value === 'object' ? f.value : {});
                if (!f.source) f.source = FIELDS[k].auto || 'manual';
            }
        });
        s.history = arr(s.history).filter(Boolean);
        s.exports = arr(s.exports).filter(Boolean);
        s.createdAt = str(s.createdAt) || isoNow();
        s.updatedAt = str(s.updatedAt) || s.createdAt;
        s.createdBy = str(s.createdBy);
        return s;
    }
    function normalizeList(list) {
        return arr(list).filter(function (x) { return x && typeof x === 'object'; }).map(normalize);
    }

    function nextNumber(list) {
        return arr(list).reduce(function (m, s) { return Math.max(m, parseInt(s && s.number, 10) || 0); }, 0) + 1;
    }
    function byNumber(list, n) { return arr(list).filter(function (s) { return s.number === n; })[0] || null; }
    function byId(list, id) { return arr(list).filter(function (s) { return s.id === id; })[0] || null; }
    function addHistory(sub, action, detail, opts, extra) {
        var o = opts || {};
        var h = { at: isoNow(o.now), by: str(o.by), action: action, detail: str(detail) };
        if (extra) Object.keys(extra).forEach(function (k) { if (extra[k] != null) h[k] = extra[k]; });
        sub.history.push(h);
        return h;
    }

    /* ── create / duplicate / status ──────────────────────────────── */
    function fill(sub, src, now) {
        FIELD_KEYS.forEach(function (k) {
            if (!FIELDS[k].auto) return;
            var v = autoValue(k, src);
            sub.fields[k] = { value: clone(v), source: FIELDS[k].auto, sourceValue: clone(v), edited: false, filledAt: isoNow(now) };
        });
        return sub;
    }
    function create(src, opts) {
        var o = opts || {};
        var list = arr(o.list);
        var sub = normalize({
            id: newId('cvip_', o.now), number: nextNumber(list), type: 'original', status: 'draft',
            createdAt: isoNow(o.now), updatedAt: isoNow(o.now), createdBy: str(o.by)
        });
        FIELD_KEYS.forEach(function (k) { sub.fields[k] = blankField(k, o.now); });
        fill(sub, src, o.now);
        // A new submission may start with the contact choices of the case's most recent one.
        var last = list.slice().sort(function (a, b) { return (b.number || 0) - (a.number || 0); })[0];
        if (last && last.fields) {
            ['P6', 'P7'].forEach(function (k) {
                var f = last.fields[k];
                if (f && f.value) sub.fields[k].value = f.value;
            });
        }
        syncCount(sub);
        addHistory(sub, 'created', 'Created #' + sub.number, o);
        return sub;
    }
    function duplicate(list, from, opts) {
        var o = opts || {};
        var s = normalize(clone(from));
        s.id = newId('cvip_', o.now);
        s.number = nextNumber(list);
        s.status = 'draft';
        s.submittedDate = null;
        s.submittedNote = '';
        s.createdAt = s.updatedAt = isoNow(o.now);
        s.createdBy = str(o.by);
        s.exports = [];
        s.history = [];
        if (o.supplemental) {
            s.type = 'supplemental';
            s.supplementsId = from.id;
            addHistory(s, 'duplicated', 'Supplemental to #' + from.number + ' (copy of #' + from.number + ')', o);
        } else {
            addHistory(s, 'duplicated', 'Copy of #' + from.number, o);
        }
        return s;
    }
    function canDelete(sub) { return !!sub && sub.status === 'draft'; }
    function remove(list, id) { return arr(list).filter(function (s) { return s.id !== id; }); }

    function touched(sub, opts) {
        var o = opts || {};
        sub.updatedAt = isoNow(o.now);
        var detail = 'Edited';
        if (sub.status !== 'draft') {
            var last = (sub.exports[sub.exports.length - 1] || {}).at;
            detail = 'Edited after export' + (last ? ' on ' + fmtDate(last.slice(0, 10)) : '');
        }
        addHistory(sub, 'updated', detail, o);
        return sub;
    }
    function recordExport(sub, info, opts) {
        var o = opts || {};
        var i = info || {};
        var kind = i.kind === 'printed' ? 'printed' : 'exported';
        var at = isoNow(o.now);
        var e = { at: at, kind: kind, fileName: str(i.fileName), pdfSha256: str(i.pdfSha256) };
        sub.exports.push(e);
        if (sub.status === 'draft') sub.status = 'exported';
        var detail = (kind === 'printed' ? 'Opened for printing' : 'Exported PDF') +
            (i.exportAnyway ? ' (Export anyway: ' + i.exportAnyway + ' item' + (i.exportAnyway === 1 ? '' : 's') + ' brought forward)' : '');
        addHistory(sub, kind, detail, o, { fileName: e.fileName || null, pdfSha256: e.pdfSha256 || null });
        return sub;
    }
    function markSubmitted(sub, date, note, opts) {
        var d = toIso(date);
        if (!parseDate(d)) return false;
        sub.status = 'submitted';
        sub.submittedDate = d;
        sub.submittedNote = str(note);
        addHistory(sub, 'marked_submitted', 'Marked submitted (sent ' + fmtDate(d) + ')', opts);
        return true;
    }
    function undoSubmitted(sub, opts) {
        if (sub.status !== 'submitted') return false;
        sub.status = 'exported';
        sub.submittedDate = null;
        addHistory(sub, 'undo_submitted', 'Undo submitted', opts);
        return true;
    }
    function lastExport(sub) { return (sub && sub.exports && sub.exports[sub.exports.length - 1]) || null; }

    function listRows(list) {
        var all = arr(list);
        return all.slice().sort(function (a, b) { return b.number - a.number; }).map(function (s) {
            var sup = s.supplementsId ? byId(all, s.supplementsId) : null;
            return {
                id: s.id, number: s.number,
                label: trim(s.label) || trim(s.fields && s.fields.S4 && s.fields.S4.value),
                type: s.type, supplementsNumber: sup ? sup.number : null,
                status: s.status, submittedDate: s.submittedDate,
                children: s.victims.length, updatedAt: s.updatedAt, lastExport: lastExport(s),
                canDelete: canDelete(s)
            };
        });
    }

    /* ── editing ───────────────────────────────────────────────────── */
    function setField(sub, key, value) {
        var def = FIELDS[key];
        if (!def) return false;
        var f = sub.fields[key];
        f.value = clone(value);
        if (f.source !== 'manual') f.edited = !same(f.value, f.sourceValue);
        if (key === 'S6' && value !== 'yes') sub.fields.S7.value = '';
        if (key === 'C5') f.edited = trim(value) !== '' && trim(value) !== String(sub.victims.length || '');
        if (key === 'C6') recalcAges(sub, false);
        return true;
    }
    function useCaseValue(sub, key, src) {
        var f = sub.fields[key];
        if (!f || !FIELDS[key].auto) return false;
        var v = autoValue(key, src);
        f.value = clone(v); f.sourceValue = clone(v); f.edited = false; f.filledAt = isoNow();
        return true;
    }
    /** Keep the submission's edited value and stop showing the case change. */
    function keepSubmissionValue(sub, key, src) {
        var f = sub.fields[key];
        if (!f || !FIELDS[key].auto) return false;
        f.sourceValue = clone(autoValue(key, src));
        f.edited = !same(f.value, f.sourceValue);
        return true;
    }
    function syncCount(sub) {
        var f = sub.fields.C5;
        if (!f.edited) f.value = sub.victims.length ? String(sub.victims.length) : '';
    }

    /* rows ---------------------------------------------------------------- */
    var ROW_LISTS = { victims: 1, reportedPersons: 1, devices: 1 };
    var ROW_SRC_KEYS = {
        victims: ['dob', 'gender', 'ethnicity', 'currentZip'],
        reportedPersons: ['dob', 'gender', 'ethnicity', 'accountsAndIps'],
        devices: ['make', 'model']
    };
    function childRow(v, sub) {
        var r = {
            rowId: newId('r'), victimRef: v ? { fingerprint: v.ref.fingerprint } : null,
            dob: v ? v.dob : '', gender: v ? v.gender : '', ethnicity: v ? v.ethnicity : '',
            ageRange: '', ageRangeEdited: false, correspondingFiles: '', currentZip: v ? v.currentZip : '',
            src: {}, edited: {}
        };
        if (v) ROW_SRC_KEYS.victims.forEach(function (k) { r.src[k] = v[k]; });
        if (sub) r.ageRange = ageRange(r.dob, sub.fields.C6.value.from, sub.fields.C6.value.to);
        return r;
    }
    function personRow(s, asOf) {
        var r = {
            rowId: newId('r'), suspectRef: s ? { fingerprint: s.ref.fingerprint } : null,
            name: s ? s.name : '', gender: s ? s.gender : '', dob: s ? s.dob : '', juvenile: false,
            ethnicity: s ? s.ethnicity : '', accountsAndIps: s ? s.accountsAndIps : '', relationship: '',
            src: {}, edited: {}
        };
        if (s) ROW_SRC_KEYS.reportedPersons.forEach(function (k) { r.src[k] = s[k]; });
        if (isJuvenile(r, asOf)) r.name = '';
        return r;
    }
    function deviceRow(d) {
        var r = { rowId: newId('r'), deviceRef: d ? { id: d.ref.id } : null, make: d ? d.make : '', model: d ? d.model : '', src: {}, edited: {} };
        if (d) ROW_SRC_KEYS.devices.forEach(function (k) { r.src[k] = d[k]; });
        return r;
    }
    function refOf(list, row) {
        if (list === 'victims') return row.victimRef && row.victimRef.fingerprint ? 'v:' + row.victimRef.fingerprint : '';
        if (list === 'reportedPersons') return row.suspectRef && row.suspectRef.fingerprint ? 's:' + row.suspectRef.fingerprint : '';
        return row.deviceRef && row.deviceRef.id ? 'd:' + row.deviceRef.id : '';
    }
    function srcRef(list, rec) {
        if (list === 'victims') return 'v:' + rec.ref.fingerprint;
        if (list === 'reportedPersons') return 's:' + rec.ref.fingerprint;
        return 'd:' + rec.ref.id;
    }
    var SRC_LIST = { victims: 'victims', reportedPersons: 'suspects', devices: 'devices' };
    function findSource(src, list, row) {
        var key = refOf(list, row);
        if (!key) return null;
        return arr(src && src[SRC_LIST[list]]).filter(function (r) { return srcRef(list, r) === key; })[0] || null;
    }
    /** Is this case record already a row of the submission? */
    function isPicked(sub, list, rec) {
        var key = srcRef(list, rec);
        return sub[list].some(function (r) { return refOf(list, r) === key; });
    }
    function pick(sub, list, rec, on, opts) {
        if (!ROW_LISTS[list] || !rec) return false;
        var key = srcRef(list, rec);
        var idx = -1;
        sub[list].forEach(function (r, i) { if (refOf(list, r) === key) idx = i; });
        if (on && idx < 0) {
            if (list === 'reportedPersons' && sub.selfProduction) return false;
            sub[list].push(list === 'victims' ? childRow(rec, sub) : list === 'reportedPersons' ? personRow(rec, asOfOf(sub, opts)) : deviceRow(rec));
        } else if (!on && idx >= 0) {
            sub[list].splice(idx, 1);
        } else return false;
        if (list === 'victims') syncCount(sub);
        return true;
    }
    function addManualRow(sub, list, opts) {
        if (!ROW_LISTS[list]) return null;
        if (list === 'reportedPersons' && sub.selfProduction) return null;
        var r = list === 'victims' ? childRow(null, sub) : list === 'reportedPersons' ? personRow(null, asOfOf(sub, opts)) : deviceRow(null);
        sub[list].push(r);
        if (list === 'victims') syncCount(sub);
        return r;
    }
    function removeRow(sub, list, rowId) {
        if (!ROW_LISTS[list]) return false;
        var n = sub[list].length;
        sub[list] = sub[list].filter(function (r) { return r.rowId !== rowId; });
        if (list === 'victims') syncCount(sub);
        return sub[list].length !== n;
    }
    function moveRow(sub, list, rowId, delta) {
        var rows = sub[list];
        var i = -1;
        rows.forEach(function (r, j) { if (r.rowId === rowId) i = j; });
        var j = i + delta;
        if (i < 0 || j < 0 || j >= rows.length) return false;
        var t = rows[i]; rows[i] = rows[j]; rows[j] = t;
        return true;
    }
    function findRow(sub, list, rowId) { return arr(sub[list]).filter(function (r) { return r.rowId === rowId; })[0] || null; }
    function setRowValue(sub, list, rowId, key, value) {
        var r = findRow(sub, list, rowId);
        if (!r) return false;
        if (list === 'victims' && key === 'childNumber') return false;          // Child # is locked
        var v = (key === 'juvenile') ? !!value : str(value);
        if (key === 'dob') v = toIso(v);
        r[key] = v;
        if (Object.prototype.hasOwnProperty.call(r.src, key)) r.edited[key] = !same(v, r.src[key]);
        if (list === 'reportedPersons' && key === 'name') r.edited.name = true;
        if (list === 'victims') {
            if (key === 'ageRange') r.ageRangeEdited = true;
            if (key === 'dob' && !r.ageRangeEdited) r.ageRange = ageRange(r.dob, sub.fields.C6.value.from, sub.fields.C6.value.to);
        }
        return true;
    }
    function recalcAges(sub, force, rowId) {
        var c6 = sub.fields.C6.value || {};
        sub.victims.forEach(function (r) {
            if (rowId && r.rowId !== rowId) return;
            if (force) r.ageRangeEdited = false;
            if (!r.ageRangeEdited) r.ageRange = ageRange(r.dob, c6.from, c6.to);
        });
    }
    function childLabel(i) { return 'Child ' + (i + 1); }

    /* juvenile reported persons ------------------------------------------ */
    function asOfOf(sub, opts) {
        if (opts && opts.asOf) return toIso(opts.asOf);
        return sub && sub.createdAt ? str(sub.createdAt).slice(0, 10) : localYmd(new Date());
    }
    /** Under 18 by DOB as of the submission date; with no readable DOB, the detective's checkbox. */
    function isJuvenile(row, asOf) {
        var a = ageAt(row && row.dob, asOf || localYmd(new Date()));
        if (a != null) return a < 18;
        return !!(row && row.juvenile);
    }
    function juvenileByDob(row) { return !!parseDate(row && row.dob); }

    /* self-production ------------------------------------------------------ */
    function setSelfProduction(sub, on) {
        on = !!on;
        if (on === sub.selfProduction) return false;
        if (on) {
            sub.selfProductionKept = { reportedPersons: clone(sub.reportedPersons), A1: clone(sub.fields.A1.value) };
            sub.reportedPersons = [];
            sub.fields.A1.value = [];
        } else {
            var k = sub.selfProductionKept || {};
            if (Array.isArray(k.reportedPersons)) sub.reportedPersons = k.reportedPersons;
            if (Array.isArray(k.A1)) sub.fields.A1.value = k.A1;
            sub.selfProductionKept = null;
        }
        sub.selfProduction = on;
        return true;
    }

    /* reminders ----------------------------------------------------------- */
    function hardDriveMentioned(sub) {
        var v = sub.fields.S3.value || {};
        return arr(v.ticked).indexOf('harddrive') >= 0 || /hard\s*-?\s*drive/i.test(str(v.other));
    }
    function gaiReminder(sub) { return sub.fields.S6.value === 'yes'; }

    /* ── "Pull latest from case" (spec 5.5) ───────────────────────── */
    function changes(sub, src) {
        var out = [];
        FIELD_KEYS.forEach(function (k) {
            if (!FIELDS[k].auto) return;
            var f = sub.fields[k];
            var cur = autoValue(k, src);
            if (!same(cur, f.sourceValue)) {
                out.push({ kind: 'field', key: k, label: FIELDS[k].label, current: cur, sourceValue: f.sourceValue, value: f.value, edited: !!f.edited });
            }
        });
        Object.keys(ROW_LISTS).forEach(function (list) {
            sub[list].forEach(function (r, i) {
                if (!refOf(list, r)) return;
                var rec = findSource(src, list, r);
                var where = list === 'victims' ? childLabel(i) : list === 'reportedPersons' ? 'Reported Person ' + (i + 1) : 'Device ' + (i + 1);
                if (!rec) { out.push({ kind: 'gone', list: list, rowId: r.rowId, where: where }); return; }
                ROW_SRC_KEYS[list].forEach(function (k) {
                    if (!same(rec[k], r.src[k])) {
                        out.push({ kind: 'row', list: list, rowId: r.rowId, key: k, where: where, current: rec[k], sourceValue: r.src[k], value: r[k], edited: !!r.edited[k] });
                    }
                });
            });
        });
        return out;
    }
    function newRecords(sub, src) {
        var out = {};
        Object.keys(ROW_LISTS).forEach(function (list) {
            out[list] = arr(src && src[SRC_LIST[list]]).filter(function (rec) { return !isPicked(sub, list, rec); }).length;
        });
        return out;
    }
    function pullLatest(sub, src, opts) {
        var ch = changes(sub, src);
        var applied = 0, kept = 0, gone = 0;
        ch.forEach(function (c) {
            if (c.kind === 'gone') { gone++; return; }
            if (c.edited) { kept++; return; }
            if (c.kind === 'field') {
                var f = sub.fields[c.key];
                f.value = clone(c.current); f.sourceValue = clone(c.current); f.edited = false; f.filledAt = isoNow(opts && opts.now);
            } else {
                var r = findRow(sub, c.list, c.rowId);
                r[c.key] = c.current; r.src[c.key] = c.current; r.edited[c.key] = false;
                if (c.list === 'victims' && c.key === 'dob' && !r.ageRangeEdited) recalcAges(sub, false, r.rowId);
                if (c.list === 'reportedPersons' && isJuvenile(r, asOfOf(sub, opts)) && !r.edited.name) r.name = '';
            }
            applied++;
        });
        if (ch.length) {
            addHistory(sub, 'refreshed', 'Pulled latest from case: ' + applied + ' updated, ' + kept + ' edited kept' + (gone ? ', ' + gone + ' no longer in the case' : ''), opts);
        }
        return { applied: applied, kept: kept, gone: gone, changes: ch };
    }
    function useCaseRowValue(sub, list, rowId, key, src) {
        var r = findRow(sub, list, rowId);
        var rec = r && findSource(src, list, r);
        if (!rec) return false;
        r[key] = rec[key]; r.src[key] = rec[key]; r.edited[key] = false;
        if (list === 'victims' && key === 'dob') recalcAges(sub, false, rowId);
        return true;
    }
    function keepSubmissionRowValue(sub, list, rowId, key, src) {
        var r = findRow(sub, list, rowId);
        var rec = r && findSource(src, list, r);
        if (!rec) return false;
        r.src[key] = rec[key];
        r.edited[key] = !same(r[key], rec[key]);
        return true;
    }

    /* ── name check (spec 8.1 rule 3, 8.2 rule 3) ─────────────────── */
    function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
    function nameParts(n) { return norm(str(n).replace(/[,.;]+/g, ' ')).split(' ').filter(function (p) { return p.length >= 2; }); }
    function wordsRe(words) {
        return new RegExp('(^|[^\\p{L}\\p{N}])' + words.map(escRe).join('[\\s,.]+') + '(?=$|[^\\p{L}\\p{N}])', 'iu');
    }
    function fullForms(parts) {
        if (parts.length < 2) return [];
        var f = parts[0], l = parts[parts.length - 1];
        var forms = [parts, parts.slice().reverse(), [f, l], [l, f]];
        var seen = {};
        return forms.filter(function (x) { var k = x.join(' '); if (seen[k]) return false; seen[k] = true; return true; });
    }
    /** Every printable piece of text in the submission, with where it lives. */
    function printableTexts(sub) {
        var out = [];
        function add(goto, label, text) { if (trim(text)) out.push({ goto: goto, label: label, text: str(text) }); }
        ['S1', 'S2', 'S4', 'S5', 'S7', 'P1', 'P2', 'P3', 'P4', 'P5', 'C1', 'C2', 'C3', 'C4', 'C5', 'C7', 'C9', 'B1', 'A5', 'A9'].forEach(function (k) {
            add('f:' + k, FIELDS[k].label, sub.fields[k].value);
        });
        add('f:S3', FIELDS.S3.label, sub.fields.S3.value.other);
        add('f:A3', 'Applications: Other', sub.fields.A3.value.other);
        ['F3', 'F4'].forEach(function (k) {
            FIELDS[k].parts.forEach(function (p) { add('f:' + k, FIELDS[k].label, sub.fields[k].value[p]); });
        });
        sub.additionalPocs.forEach(function (p, i) {
            ['name', 'agency', 'mailingAddress', 'phone', 'email'].forEach(function (k) {
                add('poc:' + i, 'Additional Point of Contact' + (i ? ' (' + (i + 1) + ')' : ''), p[k]);
            });
        });
        sub.victims.forEach(function (r, i) {
            ['dob', 'gender', 'ethnicity', 'ageRange', 'correspondingFiles', 'currentZip'].forEach(function (k) {
                add('row:victims:' + r.rowId, childLabel(i) + (k === 'correspondingFiles' ? ' corresponding files/folder names' : ''), r[k]);
            });
        });
        if (!sub.selfProduction) {
            sub.reportedPersons.forEach(function (r, i) {
                ['name', 'gender', 'dob', 'ethnicity', 'accountsAndIps', 'relationship'].forEach(function (k) {
                    add('row:reportedPersons:' + r.rowId, 'Reported Person ' + (i + 1) + (k === 'relationship' ? ' relationship' : ''), r[k]);
                });
            });
        }
        sub.devices.forEach(function (r, i) {
            add('row:devices:' + r.rowId, 'Device ' + (i + 1), r.make);
            add('row:devices:' + r.rowId, 'Device ' + (i + 1), r.model);
        });
        return out;
    }
    function nameCheck(sub, opts) {
        var blocking = [], forward = [];
        var texts = printableTexts(sub);
        var seen = {};
        function push(list, item) { var k = item.code + '|' + item.goto + '|' + item.text; if (!seen[k]) { seen[k] = true; list.push(item); } }
        sub.victims.forEach(function (r, i) {
            var parts = nameParts(refName(r.victimRef));
            if (!parts.length) return;
            var fulls = fullForms(parts).map(wordsRe);
            var singles = parts.map(function (p) { return wordsRe([p]); });
            texts.forEach(function (t) {
                if (fulls.some(function (re) { return re.test(t.text); })) {
                    push(blocking, { code: 'victim-name-full', sec: secOf(t.goto, sub), goto: t.goto,
                        text: 'The name of the victim linked to ' + childLabel(i) + ' appears in ' + t.label });
                } else if (singles.some(function (re) { return re.test(t.text); })) {
                    push(forward, { code: 'victim-name-part', sec: secOf(t.goto, sub), goto: t.goto,
                        text: 'A first or last name of the victim linked to ' + childLabel(i) + ' appears in ' + t.label });
                }
            });
        });
        if (!sub.selfProduction) {
            var asOf = asOfOf(sub, opts);
            sub.reportedPersons.forEach(function (r, i) {
                if (!isJuvenile(r, asOf)) return;
                var where = 'Reported Person ' + (i + 1);
                if (trim(r.name)) {
                    push(blocking, { code: 'juvenile-name', sec: 'rp', goto: 'row:reportedPersons:' + r.rowId,
                        text: 'A name is typed in the juvenile Reported Person row (' + where + ')' });
                }
                var parts = nameParts(refName(r.suspectRef));
                if (parts.length < 2) return;
                var fulls = fullForms(parts).map(wordsRe);
                texts.forEach(function (t) {
                    if (t.goto === 'row:reportedPersons:' + r.rowId && t.text === r.name) return;
                    if (fulls.some(function (re) { return re.test(t.text); })) {
                        push(forward, { code: 'juvenile-name-text', sec: secOf(t.goto, sub), goto: t.goto,
                            text: 'The name of the juvenile ' + where + ' appears in ' + t.label });
                    }
                });
            });
        }
        return { blocking: blocking, forward: forward };
    }
    function secOf(goto, sub) {
        var g = str(goto);
        if (g.indexOf('f:') === 0) return (FIELDS[g.slice(2)] || {}).sec || 'sub';
        if (g.indexOf('poc:') === 0) return 'poc';
        if (g.indexOf('row:victims') === 0) return 'child';
        if (g.indexOf('row:reportedPersons') === 0) return 'rp';
        if (g.indexOf('row:devices') === 0) return 'additional';
        return 'sub';
    }

    /* ── pre-export check (spec 8.6) ──────────────────────────────── */
    function check(sub, opts) {
        var o = opts || {};
        var F = sub.fields;
        var v = function (k) { return F[k].value; };
        var fwd = [], info = [];
        function bf(code, key, text, goto) {
            fwd.push({ code: code, sec: secOf(goto || 'f:' + key, sub), goto: goto || 'f:' + key, text: text });
        }
        function empty(k) { var x = v(k); return Array.isArray(x) ? !x.length : !trim(x); }
        function needAnswer(k, label) { if (!trim(v(k))) bf('unanswered', k, (label || FIELDS[k].label) + ' is not answered'); }
        function wholeOk(k) { if (trim(v(k)) && !isWhole(v(k))) bf('not-whole', k, FIELDS[k].label + ' is not a whole number'); }
        function dateOk(k, val, label) { if (trim(val) && !parseDate(val)) bf('bad-date', k, (label || FIELDS[k].label) + ' is not a valid date'); }

        // Submission Information
        if (empty('S1') && empty('S2')) bf('empty', 'S1', '# of images submitted and # of videos submitted are both empty');
        wholeOk('S1'); wholeOk('S2'); wholeOk('C7');
        dateOk('S5', v('S5'));
        needAnswer('S6', 'The GAI question');
        if (v('S6') === 'yes' && (!trim(v('S7')) || +trim(v('S7')) === 0)) bf('gai-count', 'S7', 'GAI is Yes and # of GAI files submitted is empty or 0');
        else if (v('S6') === 'yes') wholeOk('S7');
        if (v('S6') === 'no' && trim(v('S7'))) bf('gai-count', 'S7', 'GAI is No and # of GAI files submitted is filled');

        // Point of Contact
        ['P1', 'P2', 'P3'].forEach(function (k) { if (empty(k)) bf('empty', k, FIELDS[k].label + ' is empty'); });
        if (empty('P4') && v('P6') === 'phone') bf('empty', 'P4', 'Preferred method is Phone and the phone number is empty');
        if (empty('P5') && v('P6') === 'email') bf('empty', 'P5', 'Preferred method is Email and the email address is empty');
        if (!empty('P5') && !isEmail(v('P5'))) bf('bad-email', 'P5', 'Primary Point of Contact email address does not look like an email address');
        needAnswer('P6', 'Primary Point of Contact preferred method of contact');
        needAnswer('P7', 'Primary Point of Contact CVIP listserv question');
        sub.additionalPocs.forEach(function (p, i) {
            var any = ['agency', 'mailingAddress', 'phone', 'email'].some(function (k) { return trim(p[k]); }) || p.preferred || p.servesAs || p.listserv;
            var label = 'Additional Point of Contact' + (i ? ' (' + (i + 1) + ')' : '');
            if (any && !trim(p.name)) bf('poc-no-name', null, label + ' has details but no name', 'poc:' + i);
            if (trim(p.email) && !isEmail(p.email)) bf('bad-email', null, label + ' email address does not look like an email address', 'poc:' + i);
        });

        // Case Information
        if (empty('C1')) bf('empty', 'C1', 'Case Number is empty');
        if (empty('C2')) bf('empty', 'C2', 'Jurisdiction of production of files is empty');
        if (trim(v('C3')) && !isZip(v('C3'))) bf('bad-zip', 'C3', 'Zip code of jurisdiction of production is not a 5-digit or ZIP+4 code');
        if (empty('C4')) bf('empty', 'C4', 'Date identified by LEA is empty');
        dateOk('C4', v('C4'));
        wholeOk('C5');
        var n = sub.victims.length;
        if ((trim(v('C5')) || n) && String(parseInt(trim(v('C5')), 10) || 0) !== String(n)) {
            bf('count', 'C5', 'Number of child victims (' + (trim(v('C5')) || 'empty') + ') differs from the ' + n + ' child row' + (n === 1 ? '' : 's'));
        }
        var c6 = v('C6') || {};
        dateOk('C6', c6.from, 'Date range "from"');
        dateOk('C6', c6.to, 'Date range "to"');
        if (parseDate(c6.from) && parseDate(c6.to) && cmpDate(parseDate(c6.from), parseDate(c6.to)) > 0) bf('range-order', 'C6', 'Date range "from" is after "to"');
        if (!trim(c6.from) && !trim(c6.to) && sub.victims.some(function (r) { return trim(r.dob); })) bf('empty', 'C6', 'Date range of when media was produced is empty while a child row has a DOB');
        if (empty('C8')) bf('empty', 'C8', 'No media type is ticked');

        // Reported Person
        if (sub.selfProduction) info.push({ code: 'self-production', sec: 'rp', goto: 'sec:rp', text: 'Self-Production is on; Reported Person section will print blank' });
        else sub.reportedPersons.forEach(function (r, i) {
            if (trim(r.dob) && !parseDate(r.dob)) bf('bad-date', null, 'Reported Person ' + (i + 1) + ' DOB is not a valid date', 'row:reportedPersons:' + r.rowId);
        });

        // Child Victim Information
        sub.victims.forEach(function (r, i) {
            var g = 'row:victims:' + r.rowId;
            if (!trim(r.dob)) bf('empty', null, childLabel(i) + ' DOB is empty', g);
            else if (!parseDate(r.dob)) bf('bad-date', null, childLabel(i) + ' DOB is not a valid date', g);
            if (!trim(r.ageRange)) bf('age-range', null, childLabel(i) + ' age range could not be worked out (DOB or production dates missing) and is empty', g);
            if (trim(r.currentZip) && !isZip(r.currentZip)) bf('bad-zip', null, childLabel(i) + ' current zip code is not a 5-digit or ZIP+4 code', g);
        });

        needAnswer('I1', 'Interpol permission');
        if (empty('B1')) bf('empty', 'B1', 'Brief Case Summary is empty');
        needAnswer('F1', 'Permission to be contacted regarding resources for the victim\'s family');

        // Additional Information
        needAnswer('A2', 'The distribution question');
        var a3 = v('A3') || {};
        var apps = arr(a3.ticked).filter(function (k) { return k !== 'other'; });
        if (v('A2') === 'yes' && !apps.length && arr(a3.ticked).indexOf('other') < 0) bf('apps', 'A3', 'Distribution is Yes and no application is ticked');
        if (arr(a3.ticked).indexOf('other') >= 0 && !trim(a3.other)) bf('other-empty', 'A3', 'Applications "Other" is ticked and the write-in is empty');
        needAnswer('A4', 'The public websites question');
        if (v('A4') === 'yes' && empty('A5')) bf('urls', 'A5', 'Public websites is Yes and no URL is listed');
        if (empty('A8')) bf('empty', 'A8', 'No "How was the Case Initiated?" box is ticked');
        if (arr(v('A8')).indexOf('cybertip') >= 0 && empty('A9')) bf('ct-empty', 'A9', 'CyberTipline Report is ticked and CT #s are empty');
        needAnswer('A10', 'The United States Mail nexus question');

        var names = nameCheck(sub, o);
        names.forward.forEach(function (x) { fwd.push(x); });

        if (o.src) {
            var ch = changes(sub, o.src);
            if (ch.length) info.push({ code: 'case-changed', sec: null, goto: 'pull', text: ch.length + ' value' + (ch.length === 1 ? '' : 's') + ' changed in the case since this submission was filled (Pull latest from case to review)' });
        }
        return { blocking: names.blocking, forward: fwd, info: info };
    }
    function countsBySection(result) {
        var out = {};
        arr(result && result.blocking).concat(arr(result && result.forward)).forEach(function (x) {
            if (x.sec) out[x.sec] = (out[x.sec] || 0) + 1;
        });
        return out;
    }

    /* ── what the PDF prints (spec section 10.3) ──────────────────── */
    function labelsOf(options, keys) {
        var set = arr(keys);
        return options.filter(function (o) { return set.indexOf(o.key) >= 0; }).map(function (o) { return o.key; });
    }
    function mediaLine(v) {
        v = v || {};
        var parts = MEDIA_SUBMITTED.filter(function (m) { return arr(v.ticked).indexOf(m.key) >= 0; }).map(function (m) {
            var c = trim(v.counts && v.counts[m.key]);
            return (c ? c + ' ' : '') + m.label;
        });
        if (trim(v.other)) parts.push(trim(v.other));
        return parts.join('; ');
    }
    function printable(sub, opts) {
        var F = sub.fields;
        var v = function (k) { return F[k].value; };
        var t = function (k) { return trim(v(k)); };
        var asOf = asOfOf(sub, opts);
        var a3 = v('A3') || {};
        var otherTicked = arr(a3.ticked).indexOf('other') >= 0 || !!trim(a3.other);
        return {
            formVersion: FORM_VERSION,
            submission: {
                images: t('S1'), videos: t('S2'), media: mediaLine(v('S3')), operation: t('S4'),
                dateSeized: fmtDate(v('S5')), gai: t('S6'), gaiCount: v('S6') === 'yes' ? t('S7') : ''
            },
            primary: { name: t('P1'), agency: t('P2'), address: t('P3'), phone: t('P4'), email: t('P5'), preferred: t('P6'), listserv: t('P7') },
            additional: sub.additionalPocs.filter(function (p) {
                return ['name', 'agency', 'mailingAddress', 'phone', 'email'].some(function (k) { return trim(p[k]); }) || p.preferred || p.servesAs || p.listserv;
            }).map(function (p) {
                return { name: trim(p.name), agency: trim(p.agency), address: trim(p.mailingAddress), phone: trim(p.phone), email: trim(p.email),
                    preferred: str(p.preferred), servesAs: str(p.servesAs), listserv: str(p.listserv) };
            }),
            caseInfo: {
                caseNumber: t('C1'), jurisdiction: t('C2'), zip: t('C3'), dateIdentified: fmtDate(v('C4')),
                childCount: t('C5'), rangeFrom: fmtDate((v('C6') || {}).from), rangeTo: fmtDate((v('C6') || {}).to),
                approxFiles: t('C7'), media: labelsOf(MEDIA_TYPES, v('C8')), reports: t('C9')
            },
            reportedPersons: sub.selfProduction ? [] : sub.reportedPersons.map(function (r) {
                var juv = isJuvenile(r, asOf);
                return {
                    nameGender: juv ? trim(r.gender) : [trim(r.name), trim(r.gender)].filter(Boolean).join(', '),
                    dob: fmtDate(r.dob), ethnicity: trim(r.ethnicity), accounts: trim(r.accountsAndIps), relationship: trim(r.relationship)
                };
            }),
            children: sub.victims.map(function (r, i) {
                return { label: childLabel(i), dob: fmtDate(r.dob), gender: trim(r.gender), ethnicity: trim(r.ethnicity),
                    ageRange: trim(r.ageRange), files: trim(r.correspondingFiles), zip: trim(r.currentZip) };
            }),
            interpol: t('I1'), summary: t('B1'), familyContact: t('F1'),
            victimSpecialist: { name: trim(v('F3').name), agency: trim(v('F3').agency), phone: trim(v('F3').phone), email: trim(v('F3').email) },
            cac: { name: trim(v('F4').name), phone: trim(v('F4').phone), email: trim(v('F4').email) },
            additionalInfo: {
                reportedPerson: sub.selfProduction ? [] : labelsOf(RP_FLAGS, v('A1')),
                distribution: t('A2'),
                apps: labelsOf(APPS, a3.ticked), otherTicked: otherTicked, other: trim(a3.other),
                publicSites: t('A4'), urls: v('A4') === 'yes' ? t('A5') : '',
                charges: labelsOf(CHARGES, v('A6')),
                devices: sub.devices.map(function (d) { return { make: trim(d.make), model: trim(d.model) }; }),
                initiation: labelsOf(INITIATION, v('A8')),
                ctNumbers: arr(v('A8')).indexOf('cybertip') >= 0 ? t('A9') : '',
                mail: t('A10')
            }
        };
    }

    /* ── file name (spec 10.5): never a name or a Child # label ───── */
    function cleanCaseNumber(cn) {
        return trim(cn).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'Case';
    }
    function fileName(caseNumber, date, number, multi) {
        var d = date instanceof Date ? date : new Date();
        return 'CVIP-Submission_' + cleanCaseNumber(caseNumber) + (multi ? '_S' + (parseInt(number, 10) || 1) : '') + '_' + localYmd(d) + '.pdf';
    }
    /** "x.pdf" → "x_2.pdf", "x_3.pdf", ... while exists(name) says it is taken. */
    function uniqueName(name, exists) {
        if (!exists(name)) return name;
        var stem = name.replace(/\.pdf$/i, '');
        for (var i = 2; i < 1000; i++) { var c = stem + '_' + i + '.pdf'; if (!exists(c)) return c; }
        return stem + '_' + Date.now() + '.pdf';
    }

    return {
        FORM_VERSION: FORM_VERSION, STORE_PREFIX: STORE_PREFIX,
        MEDIA_SUBMITTED: MEDIA_SUBMITTED, MEDIA_TYPES: MEDIA_TYPES, RP_FLAGS: RP_FLAGS, APPS: APPS, CHARGES: CHARGES,
        INITIATION: INITIATION, YESNO: YESNO, PREFERRED: PREFERRED, LISTSERV: LISTSERV, SERVES_AS: SERVES_AS,
        SECTIONS: SECTIONS, FIELDS: FIELDS, FIELD_KEYS: FIELD_KEYS, SOURCE_NOTE: SOURCE_NOTE,
        EDITED_NOTE: EDITED_NOTE, CHANGED_NOTE: CHANGED_NOTE, JUVENILE_NOTE: JUVENILE_NOTE,
        SELF_PRODUCTION_LABEL: SELF_PRODUCTION_LABEL, GAI_REMINDER: GAI_REMINDER, HARD_DRIVE_REMINDER: HARD_DRIVE_REMINDER,
        available: available, storeKey: storeKey, sources: sources, autoValue: autoValue,
        normalize: normalize, normalizeList: normalizeList, nextNumber: nextNumber, byId: byId, byNumber: byNumber,
        create: create, duplicate: duplicate, canDelete: canDelete, remove: remove, touched: touched,
        recordExport: recordExport, markSubmitted: markSubmitted, undoSubmitted: undoSubmitted, lastExport: lastExport,
        listRows: listRows, addHistory: addHistory, blankPoc: blankPoc,
        setField: setField, useCaseValue: useCaseValue, keepSubmissionValue: keepSubmissionValue, syncCount: syncCount,
        pick: pick, isPicked: isPicked, addManualRow: addManualRow, removeRow: removeRow, moveRow: moveRow, findRow: findRow,
        setRowValue: setRowValue, recalcAges: recalcAges, childLabel: childLabel, findSource: findSource,
        isJuvenile: isJuvenile, juvenileByDob: juvenileByDob, setSelfProduction: setSelfProduction,
        hardDriveMentioned: hardDriveMentioned, gaiReminder: gaiReminder,
        changes: changes, newRecords: newRecords, pullLatest: pullLatest, useCaseRowValue: useCaseRowValue, keepSubmissionRowValue: keepSubmissionRowValue,
        printableTexts: printableTexts, nameCheck: nameCheck, check: check, countsBySection: countsBySection,
        printable: printable, mediaLine: mediaLine, fileName: fileName, uniqueName: uniqueName, cleanCaseNumber: cleanCaseNumber,
        parseDate: parseDate, toIso: toIso, fmtDate: fmtDate, ageAt: ageAt, ageRange: ageRange,
        isWhole: isWhole, isZip: isZip, isEmail: isEmail, zipFrom: zipFrom, fingerprint: fingerprint, asOfOf: asOfOf
    };
}));
