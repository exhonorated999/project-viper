/*
 * person-merge.js — folding a duplicate person record into another one.
 *
 * The same person often lands on a case twice: once from an RMS import and
 * once typed by hand, or as a Witness in one report and an Involved Person
 * in the next. This module decides WHAT a merge does; the case screen owns
 * the dialogs and the storage.
 *
 * Rules this module exists to enforce:
 *
 * 1. Nothing is lost silently. A blank on the surviving record is filled.
 *    Two different values are a CONFLICT the officer resolves. A value the
 *    officer chooses not to keep is written into the record's merge history
 *    AND handed back as note text, so it stays readable on the profile.
 *
 * 2. Phones, e-mails, addresses and pictures can be kept side by side —
 *    one person can have two numbers. Lists (identifiers, vehicles,
 *    firearms, history, photos) are combined and de-duplicated.
 *
 * 3. The software never decides that two records are the same person. The
 *    look-alike ranking only orders the picker; the officer picks.
 *
 * 4. Pure. No DOM, no storage, no clock unless one is passed in. The inputs
 *    are never modified.
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    /* Assign to BOTH — see provenance.js. In VIPER's renderer `module` is
     * defined, so an else-branch would leave window.PersonMerge undefined. */
    if (root) root.PersonMerge = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    var ROLES = ['suspects', 'victims', 'witnesses', 'involvedPersons'];
    var ROLE_LABEL = {
        suspects: 'Suspect', victims: 'Victim',
        witnesses: 'Witness', involvedPersons: 'Involved Person'
    };

    var LABELS = {
        name: 'Name', dob: 'Date of birth', sex: 'Sex', race: 'Race',
        height: 'Height', weight: 'Weight', hairColor: 'Hair', eyeColor: 'Eyes',
        dlNumber: "Driver's license #", dlState: 'DL state',
        scarsMarksTattoos: 'Scars / marks / tattoos',
        employerName: 'Employer', occupation: 'Occupation',
        employerAddress: 'Employer address', employerPhone: 'Employer phone',
        role: 'Role', relationship: 'Relationship',
        arrestDate: 'Arrest date', arrested: 'Arrested',
        phones: 'Phone', emails: 'E-mail', address: 'Address',
        photo: 'Photo', residencePhoto: 'Residence photo',
        statement: 'Statement', notes: 'Notes'
    };

    var COMMON = ['name', 'dob', 'sex', 'race', 'height', 'weight', 'hairColor', 'eyeColor', 'dlNumber', 'dlState'];
    var EMPLOY = ['employerName', 'occupation', 'employerAddress', 'employerPhone'];
    /* The single-value fields each profile actually SHOWS. A value the
     * surviving role has no field for goes to the notes rather than being
     * parked on the record where nobody would see it. */
    var ROLE_SCALARS = {
        suspects: COMMON.concat(['scarsMarksTattoos'], EMPLOY),
        victims: COMMON.concat(EMPLOY),
        witnesses: COMMON.concat(EMPLOY),
        involvedPersons: COMMON.concat(['scarsMarksTattoos', 'role', 'relationship'])
    };
    var ALL_SCALARS = uniq(COMMON.concat(['scarsMarksTattoos'], EMPLOY, ['role', 'relationship']));
    // "Keep both" on these joins the two texts.
    var JOINABLE = { scarsMarksTattoos: '; ' };
    // Where a profile keeps free text. Suspects and victims have none, so
    // their leftovers become a Case Note filed against the person.
    var NARRATIVE = { witnesses: 'statement', involvedPersons: 'notes' };

    var LISTS = [
        { field: 'identifiers', label: 'Identifiers', roles: ROLES },
        { field: 'vehicles', label: 'Vehicles', roles: ['suspects', 'victims', 'involvedPersons'] },
        { field: 'firearms', label: 'Firearms', roles: ['suspects'] },
        { field: 'criminalHistory', label: 'Criminal history', roles: ['suspects'] },
        { field: 'injuryPhotos', label: 'Injury photos', roles: ['victims'] },
        { field: 'propertyPhotos', label: 'Property photos', roles: ['victims'] }
    ];
    var DOCS = [
        { field: 'dmvPrintout', label: 'DMV printout', roles: ROLES },
        { field: 'rapSheet', label: 'Rap sheet', roles: ['suspects'] },
        { field: 'firearmsDoc', label: 'Firearms document', roles: ['suspects'] }
    ];

    // Keys with their own handling below; never copied generically.
    var HANDLED = {};
    ALL_SCALARS.concat([
        'noteUid', 'rmsKey', 'rmsSource', 'rmsRole', 'rmsSourcePage', 'nameUnverified',
        'lawEnforcement', 'firstName', 'lastName', 'id', '_prov',
        'mergeHistory', 'mergedRms', 'otherAddresses', 'otherPhotos', 'otherDocuments',
        'address', 'addressCityStateZip', 'addressGeo', 'photo', 'residencePhoto',
        'phone', 'phone2', 'email', 'email2', 'statement', 'notes',
        'arrested', 'arrestDate', 'handsOnOffender'
    ]).forEach(function (k) { HANDLED[k] = true; });
    LISTS.concat(DOCS).forEach(function (d) { HANDLED[d.field] = true; });

    /* ── small helpers ─────────────────────────────────────────────── */

    function uniq(a) { var s = {}, o = []; a.forEach(function (x) { if (!s[x]) { s[x] = 1; o.push(x); } }); return o; }
    function str(v) { return v == null ? '' : String(v); }
    function isBlank(v) {
        if (v == null) return true;
        if (typeof v === 'string') return !v.trim();
        if (Array.isArray(v)) return v.length === 0;
        if (typeof v === 'object') return Object.keys(v).length === 0;
        if (typeof v === 'boolean') return v === false;
        return false;
    }
    function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
    function stable(v) {
        if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
        if (v && typeof v === 'object') {
            return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]); }).join(',') + '}';
        }
        return JSON.stringify(v === undefined ? null : v);
    }
    function loose(v) { return str(v).toLowerCase().replace(/[^a-z0-9]/g, ''); }
    function phoneKey(v) {
        var d = str(v).replace(/\D/g, '');
        if (d.length === 11 && d.charAt(0) === '1') d = d.slice(1);
        return d || loose(v);
    }
    function emailKey(v) { return str(v).trim().toLowerCase(); }

    /* Dates of birth arrive as 1990-01-02, 01/02/1990, 1/2/90… */
    function dobKey(v) {
        var s = str(v).trim(), m;
        if ((m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s))) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
        if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(s))) {
            var y = m[3];
            if (y.length === 2) y = (Number(y) > 30 ? '19' : '20') + y;
            return y + '-' + pad(m[1]) + '-' + pad(m[2]);
        }
        return loose(s);
    }
    function pad(n) { n = String(Number(n)); return n.length < 2 ? '0' + n : n; }

    var SUFFIX = { jr: 1, sr: 1, ii: 1, iii: 1, iv: 1 };
    /* "DOE, JOHN A" and "John A Doe" are the same tokens. */
    function nameTokens(n) {
        var s = str(n).toLowerCase().trim();
        var c = s.indexOf(',');
        if (c !== -1) s = s.slice(c + 1) + ' ' + s.slice(0, c);
        return s.replace(/[^a-z0-9\s'-]/g, ' ').replace(/['-]/g, '').split(/\s+/)
            .filter(function (t) { return t && !SUFFIX[t]; });
    }
    function nameKey(n) { return nameTokens(n).slice().sort().join(' '); }

    function sameValue(field, a, b) {
        if (field === 'dob') return dobKey(a) === dobKey(b);
        if (field === 'name') return nameKey(a) === nameKey(b);
        if (field === 'employerPhone') return phoneKey(a) === phoneKey(b);
        return loose(a) === loose(b) || str(a).trim().toLowerCase() === str(b).trim().toLowerCase();
    }

    function addrText(rec) {
        return [str(rec && rec.address).trim(), str(rec && rec.addressCityStateZip).trim()].filter(Boolean).join(', ');
    }
    function addrKey(a) { return loose([str(a && a.address), str(a && a.addressCityStateZip)].join(' ')); }

    function personPhones(rec, role) {
        if (role === 'suspects') return [];
        return uniqBy([rec.phone, rec.phone2].map(str).filter(function (v) { return v.trim(); }), phoneKey);
    }
    function personEmails(rec, role) {
        if (role === 'suspects') return [];
        return uniqBy([rec.email, rec.email2].map(str).filter(function (v) { return v.trim(); }), emailKey);
    }
    function uniqBy(list, keyFn) {
        var seen = {}, out = [];
        list.forEach(function (v) { var k = keyFn(v); if (k && !seen[k]) { seen[k] = 1; out.push(v); } });
        return out;
    }

    function identKey(it) {
        if (!it || typeof it !== 'object') return stable(it);
        var t = str(it.type).toLowerCase();
        var v = t === 'phone' ? phoneKey(it.value) : t === 'email' ? emailKey(it.value) : loose(it.value);
        return t + '|' + v;
    }
    function vehicleKey(it) {
        if (!it || typeof it !== 'object') return stable(it);
        var vin = loose(it.vin || it.VIN);
        if (vin) return 'vin|' + vin;
        var plate = loose(it.plate || it.licensePlate || it.tag || it.plateNumber);
        if (plate) return 'plate|' + plate + '|' + loose(it.state || it.plateState);
        return stable(it);
    }
    function firearmKey(it) {
        if (!it || typeof it !== 'object') return stable(it);
        var sn = loose(it.serialNumber || it.serial);
        return sn ? 'sn|' + sn : stable(it);
    }
    var LIST_KEY = { identifiers: identKey, vehicles: vehicleKey, firearms: firearmKey };

    function combineList(field, a, b) {
        var keyFn = LIST_KEY[field] || stable;
        var out = [], seen = {}, added = 0;
        (Array.isArray(a) ? a : []).forEach(function (it) { var k = keyFn(it); seen[k] = 1; out.push(clone(it)); });
        (Array.isArray(b) ? b : []).forEach(function (it) {
            var k = keyFn(it);
            if (seen[k]) return;
            seen[k] = 1; out.push(clone(it)); added++;
        });
        return { list: out, added: added };
    }

    function display(field, v) {
        if (field === 'arrested') return v ? 'Yes' : 'No';
        return str(v).trim();
    }

    /* ── look-alikes for the picker ────────────────────────────────── */

    /** 0..1 — how much two records LOOK like the same person. Orders the
     *  picker only; never used to merge anything on its own. */
    function similarity(a, b) {
        a = a || {}; b = b || {};
        var ta = nameTokens(a.name), tb = nameTokens(b.name);
        var score = 0, reasons = [];
        if (ta.length && tb.length) {
            if (nameKey(a.name) === nameKey(b.name)) { score = 0.7; reasons.push('Same name'); }
            else {
                var setB = {}; tb.forEach(function (t) { setB[t] = 1; });
                var common = ta.filter(function (t) { return setB[t]; }).length;
                score = 0.6 * common / Math.max(ta.length, tb.length);
                var lastA = ta[ta.length - 1], lastB = tb[tb.length - 1];
                if (lastA === lastB && ta[0].charAt(0) === tb[0].charAt(0)) score = Math.max(score, 0.5);
                if (score >= 0.3) reasons.push('Similar name');
            }
        }
        var da = str(a.dob).trim(), db = str(b.dob).trim();
        if (da && db) {
            if (dobKey(da) === dobKey(db)) { score += 0.3; reasons.push('Same date of birth'); }
            else score -= 0.3;
        }
        score = Math.max(0, Math.min(1, score));
        return { score: Math.round(score * 100) / 100, reasons: reasons, likely: score >= 0.5 };
    }

    /**
     * Every other person on the case, look-alikes first.
     * lists: { suspects: [...], victims: [...], ... }
     * Law-enforcement witnesses are not offered — an officer listed as a
     * witness is never the same record as a civilian party.
     */
    function candidates(role, index, lists) {
        var self = lists && lists[role] ? lists[role][index] : null;
        var out = [];
        ROLES.forEach(function (r, ri) {
            var list = (lists && lists[r]) || [];
            list.forEach(function (p, i) {
                if (!p || (r === role && i === index)) return;
                if (r === 'witnesses' && p.lawEnforcement) return;
                var s = similarity(self, p);
                out.push({ role: r, roleLabel: ROLE_LABEL[r], index: i, name: str(p.name), dob: str(p.dob),
                    score: s.score, reasons: s.reasons, likely: s.likely, _ri: ri });
            });
        });
        out.sort(function (x, y) {
            if (x.likely !== y.likely) return x.likely ? -1 : 1;
            if (x.likely && x.score !== y.score) return y.score - x.score;
            if (x._ri !== y._ri) return x._ri - y._ri;
            return x.name.localeCompare(y.name);
        });
        out.forEach(function (c) { delete c._ri; });
        return out;
    }

    /* ── the merge itself ──────────────────────────────────────────── */

    function rmsSnap(rec) {
        if (!rec || !(rec.rmsSource || rec.rmsKey)) return null;
        return { rmsSource: str(rec.rmsSource), rmsKey: str(rec.rmsKey), name: str(rec.name),
            dob: str(rec.dob), address: str(rec.address), rmsSourcePage: str(rec.rmsSourcePage) };
    }

    /*
     * One pass that both DESCRIBES the merge (for the preview) and BUILDS
     * the result, so the preview can never promise something apply does not
     * do. A = the record that survives, B = the duplicate.
     *
     * choices: { <field>: 'a' | 'b' | 'both' } for each conflict.
     */
    function compute(A, roleA, B, roleB, choices, opts) {
        A = A || {}; B = B || {}; choices = choices || {}; opts = opts || {};
        var rec = clone(A);
        var desc = { fills: [], conflicts: [], toNote: [], lists: [], docs: [], hidden: [], other: 0 };
        var unkept = [];       // { field, label, value, picture? }
        var otherFields = {};  // B's values for keys with no handling, when A already had one
        var scalarsA = ROLE_SCALARS[roleA] || COMMON;
        var bLabel = ROLE_LABEL[roleB] || 'record';

        function pick(c) {
            var ch = choices[c.field];
            if (ch !== 'a' && ch !== 'b' && !(ch === 'both' && c.both)) ch = c.def;
            c.choice = ch;
            return ch;
        }

        /* single values */
        ALL_SCALARS.forEach(function (f) {
            var a = A[f], b = B[f];
            if (isBlank(b)) return;
            var label = LABELS[f] || f;
            if (scalarsA.indexOf(f) === -1) {
                // The surviving profile has no such field.
                desc.toNote.push({ field: f, label: label, value: display(f, b) });
                unkept.push({ field: f, label: label, value: display(f, b) });
                return;
            }
            if (isBlank(a)) {
                rec[f] = clone(b);
                if (f === 'name') rec.nameUnverified = !!B.nameUnverified;
                desc.fills.push({ field: f, label: label, value: display(f, b) });
                return;
            }
            if (sameValue(f, a, b)) {
                if (f === 'name' && A.nameUnverified && !B.nameUnverified) rec.nameUnverified = false;
                return;
            }
            var c = { field: f, label: label, a: display(f, a), b: display(f, b), both: !!JOINABLE[f], def: 'a' };
            var ch = pick(c);
            desc.conflicts.push(c);
            if (ch === 'b') {
                rec[f] = clone(b);
                if (f === 'name') rec.nameUnverified = !!B.nameUnverified;
                unkept.push({ field: f, label: label, value: display(f, a) });
            } else if (ch === 'both') {
                rec[f] = str(a).trim() + JOINABLE[f] + str(b).trim();
            } else {
                unkept.push({ field: f, label: label, value: display(f, b) });
            }
        });

        /* arrest */
        if (B.arrested) {
            if (roleA !== 'suspects') {
                var txt = 'Yes' + (str(B.arrestDate).trim() ? ' (' + str(B.arrestDate).trim() + ')' : '');
                desc.toNote.push({ field: 'arrested', label: LABELS.arrested, value: txt });
                unkept.push({ field: 'arrested', label: LABELS.arrested, value: txt });
            } else if (!A.arrested) {
                rec.arrested = true;
                rec.arrestDate = str(B.arrestDate);
                desc.fills.push({ field: 'arrested', label: LABELS.arrested,
                    value: 'Yes' + (rec.arrestDate ? ' (' + rec.arrestDate + ')' : '') });
            } else if (str(B.arrestDate).trim()) {
                if (!str(A.arrestDate).trim()) {
                    rec.arrestDate = str(B.arrestDate);
                    desc.fills.push({ field: 'arrestDate', label: LABELS.arrestDate, value: rec.arrestDate });
                } else if (!sameValue('arrestDate', A.arrestDate, B.arrestDate)) {
                    var ca = { field: 'arrestDate', label: LABELS.arrestDate, a: str(A.arrestDate), b: str(B.arrestDate), both: false, def: 'a' };
                    desc.conflicts.push(ca);
                    if (pick(ca) === 'b') { rec.arrestDate = str(B.arrestDate); unkept.push({ field: 'arrestDate', label: ca.label, value: ca.a }); }
                    else unkept.push({ field: 'arrestDate', label: ca.label, value: ca.b });
                }
            }
        }
        if (B.handsOnOffender === true && A.handsOnOffender !== true && roleA === 'suspects') rec.handsOnOffender = true;

        /* phones and e-mails */
        var idents = combineList('identifiers', A.identifiers, B.identifiers);
        var extraIdents = [];
        [['phones', personPhones, phoneKey, ['phone', 'phone2'], 'phone'],
         ['emails', personEmails, emailKey, ['email', 'email2'], 'email']].forEach(function (spec) {
            var field = spec[0], getter = spec[1], keyFn = spec[2], slots = spec[3], itype = spec[4];
            var label = LABELS[field];
            var bVals = roleB === 'suspects' ? [] : getter(B, roleB);
            if (!bVals.length) return;
            if (roleA === 'suspects') {
                // A suspect keeps numbers and addresses as identifiers.
                bVals.forEach(function (v) { extraIdents.push({ type: itype, value: v, provider: '' }); });
                return;
            }
            var aVals = getter(A, roleA);
            var aKeys = aVals.map(keyFn);
            var newB = bVals.filter(function (v) { return aKeys.indexOf(keyFn(v)) === -1; });
            if (!newB.length) return;
            var finalVals;
            if (!aVals.length) {
                finalVals = bVals;
                desc.fills.push({ field: field, label: label, value: bVals.join(', ') });
            } else {
                var c = { field: field, label: label, a: aVals.join(', '), b: bVals.join(', '), both: true, def: 'both' };
                var ch = pick(c);
                desc.conflicts.push(c);
                if (ch === 'a') {
                    finalVals = aVals;
                    newB.forEach(function (v) { unkept.push({ field: field, label: label, value: v }); });
                } else if (ch === 'b') {
                    finalVals = bVals;
                    var bKeys = bVals.map(keyFn);
                    aVals.filter(function (v) { return bKeys.indexOf(keyFn(v)) === -1; })
                        .forEach(function (v) { unkept.push({ field: field, label: label, value: v }); });
                } else {
                    finalVals = aVals.concat(newB);
                }
            }
            slots.forEach(function (s, i) { rec[s] = finalVals[i] || ''; });
            finalVals.slice(slots.length).forEach(function (v) { extraIdents.push({ type: itype, value: v, provider: '' }); });
        });
        var idAll = combineList('identifiers', idents.list, extraIdents);
        // A number already sitting in a phone/e-mail slot is not repeated as an identifier.
        if (roleA !== 'suspects') {
            var slotKeys = {};
            [rec.phone, rec.phone2].forEach(function (v) { if (str(v).trim()) slotKeys['phone|' + phoneKey(v)] = 1; });
            [rec.email, rec.email2].forEach(function (v) { if (str(v).trim()) slotKeys['email|' + emailKey(v)] = 1; });
            var origA = {};
            (Array.isArray(A.identifiers) ? A.identifiers : []).forEach(function (it) { origA[identKey(it)] = 1; });
            idAll.list = idAll.list.filter(function (it) { var k = identKey(it); return origA[k] || !slotKeys[k]; });
        }
        var idAdded = idAll.list.length - (Array.isArray(A.identifiers) ? A.identifiers.length : 0);
        if (idAll.list.length || A.identifiers) rec.identifiers = idAll.list;
        if (idAdded > 0 || (Array.isArray(A.identifiers) && A.identifiers.length)) {
            desc.lists.push({ field: 'identifiers', label: 'Identifiers', keeper: (A.identifiers || []).length, added: Math.max(0, idAdded), visible: true });
        }

        /* address */
        var aAddr = addrText(A), bAddr = addrText(B);
        var others = combineList('otherAddresses', A.otherAddresses, B.otherAddresses).list;
        if (bAddr) {
            var bEntry = { address: str(B.address), addressCityStateZip: str(B.addressCityStateZip) };
            if (B.addressGeo) bEntry.addressGeo = clone(B.addressGeo);
            if (!aAddr) {
                rec.address = str(B.address); rec.addressCityStateZip = str(B.addressCityStateZip);
                if (B.addressGeo) rec.addressGeo = clone(B.addressGeo); else delete rec.addressGeo;
                desc.fills.push({ field: 'address', label: LABELS.address, value: bAddr });
            } else if (addrKey(A) !== addrKey(B)) {
                var cad = { field: 'address', label: LABELS.address, a: aAddr, b: bAddr, both: true, def: 'both' };
                var chad = pick(cad);
                desc.conflicts.push(cad);
                if (chad === 'b') {
                    rec.address = bEntry.address; rec.addressCityStateZip = bEntry.addressCityStateZip;
                    if (B.addressGeo) rec.addressGeo = clone(B.addressGeo); else delete rec.addressGeo;
                    unkept.push({ field: 'address', label: LABELS.address, value: aAddr });
                } else if (chad === 'both') {
                    others.push(bEntry);
                } else {
                    unkept.push({ field: 'address', label: LABELS.address, value: bAddr });
                }
            }
        }
        // Never list the primary address again under "other addresses".
        var primaryKey = addrKey(rec);
        var seenAddr = {};
        others = others.filter(function (o) {
            var k = addrKey(o);
            if (!k || k === primaryKey || seenAddr[k]) return false;
            seenAddr[k] = 1; return true;
        });
        if (others.length) rec.otherAddresses = others; else delete rec.otherAddresses;

        /* pictures */
        var photos = combineList('otherPhotos', A.otherPhotos, B.otherPhotos).list;
        [['photo', 'photo'], ['residencePhoto', 'residence']].forEach(function (p) {
            var f = p[0], kind = p[1], a = str(A[f]), b = str(B[f]);
            if (!b) return;
            if (!a) { rec[f] = b; desc.fills.push({ field: f, label: LABELS[f], value: '(picture)', picture: b }); return; }
            if (a === b) return;
            var cp = { field: f, label: LABELS[f], a: '(picture)', b: '(picture)', aPicture: a, bPicture: b, both: true, def: 'both' };
            var chp = pick(cp);
            desc.conflicts.push(cp);
            if (chp === 'b') { rec[f] = b; unkept.push({ field: f, label: LABELS[f], value: a, picture: true }); }
            else if (chp === 'both') photos.push({ src: b, kind: kind });
            else unkept.push({ field: f, label: LABELS[f], value: b, picture: true });
        });
        var seenPic = {};
        photos = photos.filter(function (ph) {
            if (!ph || !ph.src || ph.src === rec.photo || ph.src === rec.residencePhoto || seenPic[ph.src]) return false;
            seenPic[ph.src] = 1; return true;
        });
        if (photos.length) rec.otherPhotos = photos; else delete rec.otherPhotos;

        /* lists */
        LISTS.forEach(function (L) {
            if (L.field === 'identifiers') return;
            if (isBlank(A[L.field]) && isBlank(B[L.field])) return;
            var r = combineList(L.field, A[L.field], B[L.field]);
            rec[L.field] = r.list;
            var vis = L.roles.indexOf(roleA) !== -1;
            desc.lists.push({ field: L.field, label: L.label, keeper: (A[L.field] || []).length, added: r.added, visible: vis });
            if (!vis && r.list.length) desc.hidden.push({ field: L.field, label: L.label, count: r.list.length });
        });

        /* documents (DMV printout, rap sheet, firearms document) */
        var docs = combineList('otherDocuments', A.otherDocuments, B.otherDocuments).list;
        DOCS.forEach(function (D) {
            var b = B[D.field];
            if (isBlank(b)) return;
            var a = A[D.field];
            var shows = D.roles.indexOf(roleA) !== -1;
            if (shows && isBlank(a)) { rec[D.field] = clone(b); desc.docs.push({ field: D.field, label: D.label, action: 'fill' }); return; }
            if (!isBlank(a) && stable(a) === stable(b)) return;
            docs.push({ kind: D.field, label: D.label, doc: clone(b) });
            desc.docs.push({ field: D.field, label: D.label, action: 'other' });
        });
        var seenDoc = {};
        docs = docs.filter(function (d) { var k = stable(d); if (seenDoc[k]) return false; seenDoc[k] = 1; return true; });
        if (docs.length) rec.otherDocuments = docs; else delete rec.otherDocuments;

        /* anything else on B the case screen added over the years */
        Object.keys(B).forEach(function (k) {
            if (HANDLED[k] || isBlank(B[k])) return;
            if (isBlank(A[k])) { rec[k] = clone(B[k]); desc.other++; return; }
            if (stable(A[k]) !== stable(B[k])) otherFields[k] = clone(B[k]);
        });

        /* free text: statements and notes always combine */
        var narr = NARRATIVE[roleA];
        var bText = str(B.statement).trim() || str(B.notes).trim();
        if (roleB === 'involvedPersons') bText = str(B.notes).trim() || str(B.statement).trim();
        if (roleB === 'witnesses') bText = str(B.statement).trim() || str(B.notes).trim();
        if (bText) {
            var bTextLabel = roleB === 'witnesses' ? LABELS.statement : LABELS.notes;
            if (narr) {
                var aText = str(A[narr]).trim();
                if (aText.indexOf(bText) === -1) {
                    rec[narr] = aText ? aText + '\n\n' + bTextLabel + ' from merged record (' + bLabel + '):\n' + bText : bText;
                    desc.fills.push({ field: narr, label: LABELS[narr], value: aText ? 'Combined' : bText, combined: !!aText });
                }
            } else {
                desc.toNote.push({ field: 'narrative', label: bTextLabel, value: bText });
                unkept.push({ field: 'narrative', label: bTextLabel, value: bText });
            }
        }

        /* RMS identity: a re-import must recognise the merged-away record */
        var rms = [];
        (A.mergedRms || []).concat([rmsSnap(A)], B.mergedRms || [], [rmsSnap(B)]).forEach(function (m) {
            if (m && !rms.some(function (x) { return stable(x) === stable(m); })) rms.push(clone(m));
        });
        if (rms.length) rec.mergedRms = rms;

        /* the note text for what was not kept */
        var when = opts.now || new Date().toISOString();
        var header = 'Merged with a duplicate record of ' + (str(B.name).trim() || 'an unnamed person') +
            ' (' + bLabel + ') on ' + when.slice(0, 10) + '. Not kept on this profile:';
        var noteLines = unkept.map(function (u) {
            return u.label + ': ' + (u.picture ? '(picture — saved in the merge history on this profile)' : u.value);
        });
        if (narr && noteLines.length) {
            rec[narr] = (str(rec[narr]).trim() ? str(rec[narr]).trim() + '\n\n' : '') +
                '[' + header + ']\n' + noteLines.map(function (l) { return '- ' + l; }).join('\n');
        }

        /* the visible history */
        var entry = {
            at: when,
            from: { role: roleB, roleLabel: bLabel, name: str(B.name), dob: str(B.dob), noteUid: str(B.noteUid) },
            keptRole: roleA,
            unkept: unkept.map(function (u) { var o = { field: u.field, label: u.label, value: u.value }; if (u.picture) o.picture = true; return o; }),
            filled: desc.fills.length,
            conflicts: desc.conflicts.length
        };
        if (Object.keys(otherFields).length) entry.otherFields = otherFields;
        rec.mergeHistory = (Array.isArray(A.mergeHistory) ? clone(A.mergeHistory) : [])
            .concat(Array.isArray(B.mergeHistory) ? clone(B.mergeHistory) : [], [entry]);

        var listAdded = desc.lists.reduce(function (n, l) { return n + l.added; }, 0);
        return {
            record: rec,
            describe: desc,
            unkept: unkept,
            noteHeader: header,
            noteLines: noteLines,
            // A Case Note is only needed where the profile has nowhere to put the text.
            needsCaseNote: !narr && noteLines.length > 0,
            counts: { filled: desc.fills.length, conflicts: desc.conflicts.length, listAdded: listAdded,
                unkept: unkept.length, hidden: desc.hidden.length, docs: desc.docs.length }
        };
    }

    function plan(A, roleA, B, roleB, choices) {
        var r = compute(A, roleA, B, roleB, choices, { now: '1970-01-01T00:00:00.000Z' });
        return { keeperRole: roleA, dupRole: roleB, describe: r.describe, counts: r.counts, unkept: r.unkept };
    }

    function apply(A, roleA, B, roleB, choices, opts) {
        if (ROLES.indexOf(roleA) === -1 || ROLES.indexOf(roleB) === -1) throw new Error('Unknown role');
        if (!A || !B || A === B) throw new Error('Two different records are needed');
        return compute(A, roleA, B, roleB, choices, opts);
    }

    /** Case Notes links: every note filed against the duplicate now points
     *  at the survivor, once. Returns the number of notes changed. */
    function repointNotes(notes, dupUid, keeperLink) {
        if (!dupUid || !keeperLink || !keeperLink.uid || !Array.isArray(notes)) return 0;
        var n = 0;
        notes.forEach(function (note) {
            if (!note || !Array.isArray(note.assignedTo)) return;
            if (!note.assignedTo.some(function (a) { return a && a.uid === dupUid; })) return;
            var out = [], has = false;
            note.assignedTo.forEach(function (a) {
                if (!a) return;
                if (a.uid === dupUid || a.uid === keeperLink.uid) {
                    if (has) return;
                    has = true;
                    out.push({ uid: keeperLink.uid, role: keeperLink.role, name: keeperLink.name || '' });
                    return;
                }
                out.push(a);
            });
            note.assignedTo = out;
            n++;
        });
        return n;
    }

    return {
        ROLES: ROLES, ROLE_LABEL: ROLE_LABEL, LABELS: LABELS,
        similarity: similarity, candidates: candidates,
        plan: plan, apply: apply, repointNotes: repointNotes,
        _internal: { dobKey: dobKey, nameKey: nameKey, phoneKey: phoneKey, combineList: combineList, addrKey: addrKey }
    };
}));
