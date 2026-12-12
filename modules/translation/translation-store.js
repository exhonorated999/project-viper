/**
 * Translation store (main process) — per case, per extraction.
 *
 *   cases/<caseNumber>/Translations/<sha256(noteKey)[0..24]>.json
 *   cases/<caseNumber>/Translations/case.json      (case-level on/off)
 *
 * Kept apart from the evidence: message records are never written. Under
 * Field Security the files are encrypted (VIPENC) and a locked vault refuses
 * both read and write rather than falling back to plain text.
 *
 * Document:
 *   { format, v, noteKey, rows: { recordId: [row, …] },   // append; last = current
 *     confirm: { langs, by, at } | null, dismissed: { by, at } | null,
 *     overrides: { thread: { key: lang }, msg: { recordId: lang } },
 *     enabled: true | false | null,                        // extraction switch (null = case default)
 *     jobs: [ … last 50 … ], history: [ investigator events, append-only ],
 *     corrections: { recordId: [entry, …] } }             // investigator-owned, append-only
 *   row: { h, src, tgt, text, status: ok|error, error, engine, engineVersion,
 *          pack, packVersion, modelVersion, jobId, at }
 *   correction entry: { id, h, src, machine, machineAt, pack, packVersion, text, reason, by, at,
 *          revert: false } — or a revert { …, text: null, revert: true, reverts: id }.
 *          It applies to the machine row with the same h, src and machine text;
 *          a re-translation that changes the English leaves it in history only.
 */
'use strict';

const FORMAT = 'viper-translations';
const MAX_JOBS = 50;
const MAX_HISTORY = 2000;
const MAX_CORRECTIONS = 50;     // per record

function createTranslationStore(deps) {
    const d = deps || {};
    const fs = d.fs, path = d.path, crypto = d.crypto;
    const casesDir = typeof d.casesDir === 'function' ? d.casesDir : () => d.casesDir;
    const security = typeof d.security === 'function' ? d.security : () => d.security || null;
    const log = d.log || (() => {});
    const cache = new Map();    // file -> doc

    const err = (code, msg) => Object.assign(new Error(msg), { code });

    function safeCase(s) {
        if (!s || typeof s !== 'string' || s.length > 200) return null;
        if (s.indexOf('..') !== -1 || /[\\/:*?"<>|\0]/.test(s)) return null;
        return s;
    }
    function keyHash(noteKey) { return crypto.createHash('sha256').update(String(noteKey)).digest('hex').slice(0, 24); }
    function textHash(t) { return crypto.createHash('sha256').update(String(t == null ? '' : t), 'utf8').digest('hex'); }
    function dirFor(caseNumber) {
        const cn = safeCase(caseNumber);
        if (!cn) throw err('BAD_CASE', 'Invalid case number.');
        return path.join(casesDir(), cn, 'Translations');
    }
    function fileFor(caseNumber, noteKey) {
        if (!noteKey || typeof noteKey !== 'string') throw err('BAD_EXTRACTION', 'Invalid extraction.');
        return path.join(dirFor(caseNumber), keyHash(noteKey) + '.json');
    }

    function isEnc(buf) {
        return buf.length >= 6 && buf[0] === 0x56 && buf[1] === 0x49 && buf[2] === 0x50 && buf[3] === 0x45 && buf[4] === 0x4E && buf[5] === 0x43;
    }
    function readJson(file) {
        if (!fs.existsSync(file)) return null;
        let raw = fs.readFileSync(file);
        if (isEnc(raw)) {
            const sec = security();
            if (!sec || !sec.isUnlocked()) throw err('LOCKED', 'Translations are encrypted. Unlock Field Security to see them.');
            raw = sec.decryptBuffer(raw);
        }
        return JSON.parse(raw.toString('utf8'));
    }
    function writeJson(file, obj) {
        const sec = security();
        let buf = Buffer.from(JSON.stringify(obj), 'utf8');
        if (sec && sec.isEnabled()) {
            if (!sec.isUnlocked()) throw err('LOCKED', 'Field Security is locked. Unlock it to save translations.');
            buf = sec.encryptBuffer(buf);
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
    }

    function blank(noteKey) {
        return { format: FORMAT, v: 1, noteKey, rows: {}, confirm: null, dismissed: null,
                 overrides: { thread: {}, msg: {} }, enabled: null, jobs: [], history: [], corrections: {} };
    }

    function assertOpen() {
        const sec = security();
        if (sec && sec.isEnabled() && !sec.isUnlocked()) throw err('LOCKED', 'Field Security is locked. Unlock it to see or save translations.');
    }

    function load(caseNumber, noteKey) {
        assertOpen();
        const file = fileFor(caseNumber, noteKey);
        if (cache.has(file)) return cache.get(file);
        let doc = readJson(file);
        if (!doc || doc.format !== FORMAT) doc = blank(noteKey);
        doc.rows = doc.rows || {};
        doc.overrides = doc.overrides || { thread: {}, msg: {} };
        doc.overrides.thread = doc.overrides.thread || {};
        doc.overrides.msg = doc.overrides.msg || {};
        doc.jobs = doc.jobs || [];
        doc.history = doc.history || [];
        doc.corrections = doc.corrections && typeof doc.corrections === 'object' ? doc.corrections : {};
        cache.set(file, doc);
        return doc;
    }

    function save(caseNumber, noteKey) {
        const file = fileFor(caseNumber, noteKey);
        const doc = cache.get(file);
        if (!doc) return;
        if (doc.jobs.length > MAX_JOBS) doc.jobs = doc.jobs.slice(-MAX_JOBS);
        if (doc.history.length > MAX_HISTORY) doc.history = doc.history.slice(-MAX_HISTORY);
        writeJson(file, doc);
    }

    function current(doc, rid) {
        const list = doc.rows[rid];
        return list && list.length ? list[list.length - 1] : null;
    }

    /**
     * Add a row. The same translation again (same text hash, pack version and
     * output) replaces nothing; a different one is appended, so older rows stay
     * for history and for reports that used them.
     */
    function addRow(doc, rid, row) {
        const list = doc.rows[rid] || (doc.rows[rid] = []);
        const last = list[list.length - 1];
        if (last && last.status === 'error') list.pop();
        else if (last && last.h === row.h && last.src === row.src && last.packVersion === row.packVersion
            && last.text === row.text && last.status === row.status) return last;
        list.push(row);
        if (list.length > 10) list.splice(0, list.length - 10);
        return row;
    }

    // ── investigator corrections (append-only; latest applicable entry is current) ──
    /** Does a correction entry belong to this machine translation row? */
    function corrApplies(e, row) {
        return !!(e && row && e.h === row.h && e.src === row.src && e.machine === row.text);
    }

    /** Append a correction or revert entry for a record. Old entries are kept (capped). */
    function addCorrection(doc, rid, entry) {
        const list = doc.corrections[rid] || (doc.corrections[rid] = []);
        list.push(entry);
        if (list.length > MAX_CORRECTIONS) list.splice(0, list.length - MAX_CORRECTIONS);
        return entry;
    }

    /**
     * Corrections for the record's current machine translation:
     *   { cur: entry | null,              // latest, unless it was reverted
     *     earlier: [entry, …],            // older corrections of the same machine output
     *     history: [entry, …],            // every entry for this machine output, oldest first (incl. reverts)
     *     other: n }                      // entries made to an earlier machine translation
     */
    function correction(doc, rid, row) {
        const list = (doc && doc.corrections && doc.corrections[rid]) || [];
        if (!row || row.status !== 'ok' || !list.length) return { cur: null, earlier: [], history: [], other: list.length };
        const mine = list.filter(e => corrApplies(e, row));
        const last = mine[mine.length - 1];
        const cur = last && !last.revert ? last : null;
        const earlier = mine.filter(e => !e.revert && e !== cur);
        return { cur, earlier, history: mine, other: list.length - mine.length };
    }

    function caseFile(caseNumber) { return path.join(dirFor(caseNumber), 'case.json'); }
    function loadCase(caseNumber) {
        assertOpen();
        const f = caseFile(caseNumber);
        if (cache.has(f)) return cache.get(f);
        let c = null;
        try { c = readJson(f); } catch (e) { if (e.code === 'LOCKED') throw e; log('translation case.json: ' + e.message); }
        if (!c || typeof c !== 'object') c = { enabled: null, history: [] };
        c.history = c.history || [];
        cache.set(f, c);
        return c;
    }
    function saveCase(caseNumber) {
        const f = caseFile(caseNumber);
        const c = cache.get(f);
        if (c) writeJson(f, c);
    }

    /** Drop cached documents (after Field Security lock/unlock or a case move). */
    function clearCache() { cache.clear(); }

    return { load, save, current, addRow, addCorrection, correction, textHash, keyHash, fileFor, loadCase, saveCase, clearCache, safeCase };
}

module.exports = { createTranslationStore, FORMAT };
