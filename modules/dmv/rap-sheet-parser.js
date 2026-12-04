/*
 * rap-sheet-parser.js — read the IDENTIFICATION section of a criminal
 * history record ("rap sheet") into the same person shape the DMV printout
 * readers produce, so a rap sheet can be dropped on a person tab exactly
 * like a driver record.
 *
 * WHY THIS EXISTS
 * ---------------
 * Some people have no driver record at all but do have a criminal history.
 * The officer already has the rap sheet printed to PDF; without this they
 * retype the name, date of birth and description from it, and the FBI and
 * state ID numbers go nowhere.
 *
 * THE FORMAT
 * ----------
 * State repositories answer an interstate (Nlets / III) record request in
 * the standard rap sheet layout agreed by the Joint Task Force on Rap Sheet
 * Standardization. Every state prints the same banners and labels; only
 * the letter case and the spacing differ. The identification section is
 * a run of LABEL rows, each followed by one or more VALUE rows:
 *
 *      *************************** IDENTIFICATION ***************************
 *      Subject Name(s)
 *      SAMPLE, PERSON QUINN (2019-04-02)
 *      SAMPLE, PQ (AKA)
 *      Subject Description
 *      FBI Number State Id Number
 *      123456AB7 XX1234567A
 *      Social Security Number
 *      000000000 (2019-04-02)
 *      Sex Race
 *      Male (2019-04-02) White (2019-04-02)
 *      Height Weight Date of Birth
 *      5'10" (2019-04-02) 154 (2015-01-01) 1980-01-01 (2015-01-01)
 *      168 (2019-04-02) 1981-02-02 (2019-04-02)      <- a second report
 *      Hair Color Eye Color
 *      Brown (2019-04-02) Hazel (2019-04-02)
 *      Place of Birth
 *      SOMEWHERE (2019-04-02)
 *      ************************** CRIMINAL HISTORY **************************
 *
 * A value may carry the date it was reported in brackets. When a field was
 * reported more than once the later rows only hold the columns that were
 * reported again, so a row is read left to right, each column trying its
 * own value shape and being skipped when the text in front of it is not
 * that shape ("168" is not a height, so it is the weight).
 *
 * WHICH VALUE IS KEPT
 * -------------------
 *  - Description (sex, race, height, weight, hair, eyes): the most recently
 *    reported value, or the first one when none is dated.
 *  - Date of birth: the FIRST one listed. Every other date of birth on the
 *    record is handed back in `otherDobs` so the import preview can show
 *    them — the importer never silently picks between two birthdays.
 *  - Name: the first name that is not marked (AKA). Names are kept exactly
 *    as printed ("LAST, FIRST MIDDLE"), like every other VIPER DMV reader.
 *  - FBI and state ID numbers: from the identification section; when it
 *    has none, from the request echoed at the top of the record.
 *
 * Nothing here writes anything. The host shows the officer what was read
 * and asks before filling any field, and only ever fills a blank one.
 */
(function (root, factory) {
    'use strict';
    var api = factory();
    // Assign to BOTH. `module` exists in VIPER's renderer, so a single-branch
    // UMD would take the CommonJS arm and leave the global undefined.
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.RapSheetParser = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    // Label text (lower case, single spaces) -> field key. Labels VIPER does
    // not use are still listed, so that their rows are recognised as labels
    // and their values are never mistaken for someone else's.
    var LABELS = {
        'subject name(s)': 'names', 'subject names': 'names', 'subject name': 'names', 'name(s)': 'names',
        'subject description': 'hdr', 'registered sex offender': 'hdr',
        'fbi number': 'fbi', 'fbi no.': 'fbi', 'fbi no': 'fbi', 'fbi #': 'fbi',
        'state id number': 'sid', 'state identification number': 'sid', 'state id': 'sid', 'sid number': 'sid', 'sid': 'sid',
        'social security number': 'ssn', 'social security numbers': 'ssn', 'ssn': 'ssn',
        'sex': 'sex', 'gender': 'sex',
        'race': 'race', 'skin tone': 'skin', 'ethnicity': 'other',
        'height': 'height', 'weight': 'weight', 'date of birth': 'dob', 'dates of birth': 'dob', 'age': 'other',
        'hair color': 'hair', 'hair colour': 'hair', 'eye color': 'eye', 'eye colour': 'eye',
        'place of birth': 'rest', 'citizenship': 'rest', 'country of citizenship': 'rest',
        'scars, marks, and tattoos': 'smt', 'scars, marks and tattoos': 'smt', 'scars, marks, tattoos': 'smt',
        'scars marks and tattoos': 'smt', 'scars marks tattoos': 'smt', 'scars, marks, and tattoos (smt)': 'smt',
        'code': 'smthdr', 'description, comments, and images': 'smthdr', 'description, comments and images': 'smthdr',
        'description': 'smthdr',
        "driver's license number": 'dl', 'driver license number': 'dl', "operator's license number": 'dl',
        'operator license number': 'dl', 'drivers license number': 'dl',
        'sex offender number': 'other', 'doc number': 'other', 'correctional id number': 'other',
        'miscellaneous number': 'other', 'miscellaneous numbers': 'other', 'other number': 'other',
        'other numbers': 'other', 'fingerprint pattern': 'other', 'fingerprint class': 'other',
        'fingerprint classification': 'other', 'photo': 'other', 'photo available': 'other',
        'miscellaneous information': 'rest', 'caution': 'rest', 'caution information': 'rest'
    };
    var LABEL_KEYS = Object.keys(LABELS).sort(function (a, b) { return b.length - a.length; });

    function _vocab(list) {
        return list.slice().sort(function (a, b) { return b.length - a.length; })
            .map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'); })
            .join('|');
    }
    var RACE = _vocab(['american indian or alaskan native', 'american indian or alaska native',
        'asian or pacific islander', 'native hawaiian or other pacific islander', 'black or african american',
        'white', 'black', 'asian', 'indian', 'hispanic', 'unknown', 'other']);
    var HAIR = _vocab(['blond or strawberry', 'gray or partially gray', 'grey or partially grey', 'red or auburn',
        'unknown or completely bald', 'black', 'brown', 'blond', 'blonde', 'red', 'auburn', 'gray', 'grey',
        'white', 'sandy', 'bald', 'blue', 'green', 'orange', 'pink', 'purple', 'strawberry', 'unknown']);
    var EYE = _vocab(['multicolored', 'black', 'blue', 'brown', 'gray', 'grey', 'green', 'hazel', 'maroon',
        'pink', 'unknown']);
    var SKIN = _vocab(['dark brown', 'light brown', 'medium brown', 'albino', 'black', 'dark', 'fair', 'light',
        'medium', 'olive', 'ruddy', 'sallow', 'yellow', 'unknown']);
    var SEX = _vocab(['male', 'female', 'unknown', 'm', 'f', 'x', 'u']);
    var WORD = "[A-Za-z][A-Za-z'\\-]*";

    // Value shapes per field. `loose` is used only on the first value row
    // under a label row, where an unlisted word is still the value.
    var SHAPES = {
        fbi: { strict: '(?=[A-Z]*\\d)[A-Z0-9]{4,10}' },
        sid: { strict: '(?=[A-Z\\-]*\\d)[A-Z0-9][A-Z0-9\\-]{2,15}' },
        ssn: { strict: '\\d{3}-?\\d{2}-?\\d{4}' },
        dl: { strict: '(?=[A-Z*\\-]*\\d)[A-Z0-9*\\-]{4,20}' },
        sex: { strict: SEX },
        race: { strict: RACE, loose: WORD },
        skin: { strict: SKIN, loose: WORD },
        hair: { strict: HAIR, loose: WORD },
        eye: { strict: EYE, loose: WORD },
        height: { strict: '\\d\\s*[\'\u2019\u2032]\\s*\\d{1,2}\\s*(?:"|\u201D|\u2033|\'\')?|[3-7](?:0\\d|1[01])' },
        weight: { strict: '\\d{2,3}' },
        dob: { strict: '\\d{4}-\\d{2}-\\d{2}|\\d{4}\\/\\d{2}\\/\\d{2}|\\d{1,2}\\/\\d{1,2}\\/\\d{4}' },
        other: { strict: '\\S+' }
    };
    var AS_OF = '(?:\\s*\\((\\d{4}-\\d{2}-\\d{2})\\))?';

    var STATES = ('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM '
        + 'NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR GU VI AS MP').split(' ');

    function _trim(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
    function _norm(s) { return _trim(s).toLowerCase(); }

    function _title(s) {
        return _trim(s).toLowerCase().replace(/(^|[\s\-\/])([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); })
            .replace(/\b(Or|And)\b/g, function (w) { return w.toLowerCase(); });
    }

    /*
     * Is this a rap sheet? The banner alone is not enough (a narrative could
     * quote it); it must also have the identification banner.
     */
    function detect(text) {
        var t = String(text || '');
        if (!/\*{3,}\s*IDENTIFICATION\s*\*{3,}/i.test(t)) return false;
        return /CRIMINAL\s+HISTORY\s+RECORD/i.test(t)
            || /rap\s+sheet\s+was\s+produced/i.test(t)
            || /\*{3,}\s*CRIMINAL\s+HISTORY\s*\*{3,}/i.test(t);
    }

    // A line made only of known labels -> their keys, else null.
    function labelRow(line) {
        var s = _norm(line);
        if (!s) return null;
        var keys = [];
        var pos = 0;
        while (pos < s.length) {
            var found = null;
            for (var i = 0; i < LABEL_KEYS.length; i++) {
                var L = LABEL_KEYS[i];
                if (s.substr(pos, L.length) === L && (pos + L.length === s.length || s.charAt(pos + L.length) === ' ')) {
                    found = L; break;
                }
            }
            if (!found) return null;
            keys.push(LABELS[found]);
            pos += found.length;
            while (s.charAt(pos) === ' ') pos++;
        }
        return keys.length ? keys : null;
    }

    // "Date of Birth 1980-01-01" — one label with its value on the same line.
    function inlinePair(line) {
        var s = _trim(line);
        var low = s.toLowerCase();
        for (var i = 0; i < LABEL_KEYS.length; i++) {
            var L = LABEL_KEYS[i];
            if (low.indexOf(L + ' ') !== 0) continue;
            var key = LABELS[L];
            var rest = s.slice(L.length).trim();
            if (!rest || labelRow(rest)) return null;
            if (key === 'names' || key === 'smt' || key === 'smthdr' || key === 'hdr') return null;
            if (key === 'rest') return { key: key, values: [{ v: rest, asOf: '' }] };
            var r = readRow(rest, [key], true);
            if (r.rest) return null;
            return r.found.length ? { key: key, values: r.found } : null;
        }
        return null;
    }

    /*
     * Read one value row against the label row's columns, left to right.
     * A column whose shape is not at the front of the text is skipped
     * (that field was not reported again on this row).
     */
    function readRow(line, keys, strict) {
        var rest = _trim(line);
        var found = [];
        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            if (key === 'hdr' || key === 'smthdr') continue;
            if (key === 'rest') {
                if (rest) { found.push({ key: key, v: rest, asOf: '' }); rest = ''; }
                continue;
            }
            var shape = SHAPES[key] || SHAPES.other;
            var alts = [shape.strict];
            if (!strict && shape.loose) alts.push(shape.loose);
            for (var a = 0; a < alts.length; a++) {
                var re = new RegExp('^(' + alts[a] + ')' + AS_OF + '(?=\\s|$)', 'i');
                var m = re.exec(rest);
                if (m) {
                    found.push({ key: key, v: _trim(m[1]), asOf: m[2] || '' });
                    rest = rest.slice(m[0].length).trim();
                    break;
                }
            }
        }
        return { found: found, rest: rest };
    }

    function _isNoise(line) {
        return /^Page\s+\d+\s+of\s+\d+$/i.test(line) || /Printed\s+By:/i.test(line);
    }

    // The lines of the IDENTIFICATION section (footer lines removed).
    function sectionLines(text) {
        var lines = String(text || '').split(/\r?\n/).map(_trim);
        var start = -1;
        for (var i = 0; i < lines.length; i++) {
            if (/^\*{3,}\s*IDENTIFICATION\s*\*{3,}$/i.test(lines[i])) { start = i + 1; break; }
        }
        if (start < 0) return [];
        var out = [];
        for (var j = start; j < lines.length; j++) {
            var l = lines[j];
            if (/^\*{3,}.*\*{3,}$/.test(l) || /^={5,}/.test(l)) break;
            if (!l || _isNoise(l)) continue;
            out.push(l);
        }
        return out;
    }

    // Read the section into { key: [{v, asOf, order}] } plus names and SMT rows.
    function readSection(text) {
        var lines = sectionLines(text);
        var vals = {};
        var names = [];
        var smt = [];
        var order = 0;
        var cur = null;       // current label row keys
        var rowNo = 0;        // value rows read under it
        var inSmt = false;
        var add = function (f) {
            if (!vals[f.key]) vals[f.key] = [];
            vals[f.key].push({ v: f.v, asOf: f.asOf || '', order: order++ });
        };
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var keys = labelRow(line);
            if (keys) {
                if (keys.indexOf('smthdr') >= 0 && inSmt) continue;
                cur = keys; rowNo = 0;
                inSmt = keys.indexOf('smt') >= 0;
                continue;
            }
            if (!inSmt && cur && cur[0] !== 'names') {
                var pair = rowNo === 0 && cur.length && cur.every(function (k) { return k === 'hdr'; }) ? inlinePair(line) : null;
                if (!pair && rowNo > 0) pair = inlinePair(line);
                if (pair) {
                    pair.values.forEach(function (f) { add({ key: pair.key, v: f.v, asOf: f.asOf }); });
                    continue;
                }
            }
            if (!cur) {
                var p0 = inlinePair(line);
                if (p0) p0.values.forEach(function (f) { add({ key: p0.key, v: f.v, asOf: f.asOf }); });
                continue;
            }
            if (cur[0] === 'names') { names.push(line); rowNo++; continue; }
            if (inSmt) { smt.push(line); rowNo++; continue; }
            if (cur.every(function (k) { return k === 'hdr'; })) continue;
            var r = readRow(line, cur, rowNo > 0);
            if (rowNo > 0 && r.rest) { rowNo++; continue; }   // not a continuation row
            r.found.forEach(add);
            rowNo++;
        }
        return { vals: vals, names: names, smt: smt };
    }

    // Latest-dated value, or the first when none is dated.
    function _latest(list) {
        if (!list || !list.length) return '';
        var best = null;
        list.forEach(function (x) {
            if (!x.asOf) return;
            if (!best || x.asOf > best.asOf) best = x;
        });
        return (best || list[0]).v;
    }

    function parseHeight(s) {
        var t = _trim(s);
        var m = /^(\d)\s*['\u2019\u2032]\s*(\d{1,2})/.exec(t);
        if (m) return String(parseInt(m[1], 10) * 12 + parseInt(m[2], 10));
        m = /^([3-7])(\d{2})$/.exec(t);
        if (m && parseInt(m[2], 10) < 12) return String(parseInt(m[1], 10) * 12 + parseInt(m[2], 10));
        return '';
    }

    function parseDate(s) {
        var t = _trim(s);
        var m = /^(\d{4})[-\/](\d{2})[-\/](\d{2})$/.exec(t);
        if (m) return m[1] + '-' + m[2] + '-' + m[3];
        m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
        if (m) return m[3] + '-' + ('0' + m[1]).slice(-2) + '-' + ('0' + m[2]).slice(-2);
        return '';
    }

    function parseSsn(s) {
        var d = String(s || '').replace(/\D/g, '');
        if (d.length !== 9 || /^0{9}$/.test(d)) return '';
        return d.slice(0, 3) + '-' + d.slice(3, 5) + '-' + d.slice(5);
    }

    // "SAMPLE, PERSON Q (AKA)" / "... (2019-04-02)" -> { name, aka }
    function cleanName(line) {
        var s = _trim(line);
        var aka = false;
        for (;;) {
            var m = /\s*\(([^()]*)\)\s*$/.exec(s);
            if (!m) break;
            if (/^\s*a\.?k\.?a\.?\s*$/i.test(m[1])) aka = true;
            else if (!/^\s*\d{4}-\d{2}-\d{2}\s*$/.test(m[1])) break;
            s = s.slice(0, m.index).trim();
        }
        s = s.replace(/^,\s*/, '').trim();
        return { name: s, aka: aka };
    }

    function _uniq(list) {
        var seen = {};
        return list.filter(function (x) {
            var k = String(x).toUpperCase().replace(/\s+/g, ' ');
            if (!x || seen[k]) return false;
            seen[k] = true;
            return true;
        });
    }

    // The request echoed at the top ("FBI Number …", "State Id Number …"),
    // and the "Summary:QR: FBI=…" line of a terminal printout.
    function readRequest(text) {
        var lines = String(text || '').split(/\r?\n/).map(_trim);
        var out = { fbi: '', sid: '', sidState: '', oriState: '' };
        for (var i = 0; i < lines.length; i++) {
            var l = lines[i];
            if (/^\*{3,}\s*IDENTIFICATION/i.test(l)) break;
            var m;
            if (!out.fbi && (m = /^FBI\s+(?:Number|No\.?)\s*[:#]?\s*((?=[A-Z]*\d)[A-Z0-9]{4,10})\b/i.exec(l))) out.fbi = m[1].toUpperCase();
            if (!out.sid && (m = /^State\s+Id(?:entification)?\s+Number\s*[:#]?\s*((?=[A-Z\-]*\d)[A-Z0-9][A-Z0-9\-]{2,15})(?:\s*\(([A-Z]{2})\))?/i.exec(l))) {
                out.sid = m[1].toUpperCase();
                if (m[2]) out.sidState = m[2].toUpperCase();
            }
            if (!out.fbi && (m = /\bFBI\s*=\s*((?=[A-Z]*\d)[A-Z0-9]{4,10})\b/i.exec(l))) out.fbi = m[1].toUpperCase();
            if (!out.oriState && (m = /\bSource\s+ORI\s*:\s*([A-Z]{2})[A-Z0-9]{3,}/i.exec(l))) out.oriState = m[1].toUpperCase();
        }
        return out;
    }

    function sidStateOf(sid, req) {
        if (!sid) return '';
        var m = /^([A-Z]{2})(?=[A-Z0-9\-]*\d)/.exec(sid || '');
        if (m && STATES.indexOf(m[1]) >= 0) return m[1];
        if (req.sidState) return req.sidState;
        return req.oriState && STATES.indexOf(req.oriState) >= 0 ? req.oriState : '';
    }

    /*
     * Parse into the person shape the DMV importers already use, plus the
     * rap-sheet-only keys (fbiNumber, sid, sidState, ssns, aliases,
     * otherDobs, scarsMarksTattoos). Every key is present; a field that was
     * not on the record comes back as '' (or []).
     */
    function parse(text) {
        var sec = readSection(text);
        var v = sec.vals;
        var req = readRequest(text);

        var names = sec.names.map(cleanName).filter(function (n) { return n.name; });
        var primary = names.filter(function (n) { return !n.aka; })[0] || names[0] || null;
        var aliases = _uniq(names.filter(function (n) { return n !== primary; }).map(function (n) { return n.name; }))
            .filter(function (n) { return !primary || n.toUpperCase() !== primary.name.toUpperCase(); });

        // FBI / SID: a lone value under "FBI Number State Id Number" is
        // whichever one it looks like.
        var fbi = (v.fbi && v.fbi[0] && v.fbi[0].v.toUpperCase()) || '';
        var sid = (v.sid && v.sid[0] && v.sid[0].v.toUpperCase()) || '';
        if (fbi && !sid && /^[A-Z]{2}\d/.test(fbi) && STATES.indexOf(fbi.slice(0, 2)) >= 0
            && (!req.fbi || req.fbi !== fbi) && (req.sid === fbi || !req.sid)) {
            sid = fbi; fbi = '';
        }
        if (!fbi) fbi = req.fbi;
        if (!sid) sid = req.sid;

        var dobs = _uniq((v.dob || []).map(function (x) { return parseDate(x.v); }).filter(Boolean));
        var ssns = _uniq((v.ssn || []).map(function (x) { return parseSsn(x.v); }).filter(Boolean));
        var sexRaw = _latest(v.sex);
        var sex = /^[mfxu]$/i.test(sexRaw) ? sexRaw.toUpperCase() : _title(sexRaw);

        return {
            format: 'rap-sheet',
            isRapSheet: true,
            name: primary ? primary.name : '',
            aliases: aliases,
            dob: dobs[0] || '',
            otherDobs: dobs.slice(1),
            sex: sex,
            race: _title(_latest(v.race)),
            skinTone: _title(_latest(v.skin)),
            height: parseHeight(_latest(v.height)),
            weight: (_latest(v.weight) || '').replace(/^0+/, ''),
            hairColor: _title(_latest(v.hair)),
            eyeColor: _title(_latest(v.eye)),
            scarsMarksTattoos: _uniq(sec.smt).join('; '),
            fbiNumber: fbi,
            sid: sid,
            sidState: sidStateOf(sid, req),
            ssns: ssns,
            ssn: ssns[0] || '',
            dlNumber: (v.dl && v.dl[0] && v.dl[0].v.toUpperCase()) || '',
            dlState: '',
            address: '',
            addressCityStateZip: ''
        };
    }

    return {
        detect: detect,
        parse: parse,
        labelRow: labelRow,
        readRow: readRow,
        readSection: readSection,
        readRequest: readRequest,
        cleanName: cleanName,
        parseHeight: parseHeight,
        parseDate: parseDate,
        parseSsn: parseSsn
    };
}));
