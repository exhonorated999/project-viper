/**
 * Translation jobs + case translation service (main process).
 *
 * One worker: jobs run one after another. A job takes the messages the page
 * sends (recordId, original text, language to translate from), skips those
 * already translated with the same text and pack version, reuses earlier
 * results for identical text (cache key: text SHA-256 + language + pack
 * version + engine version), translates the rest in batches and saves every
 * few seconds. Stop keeps what is done; starting again continues (the cache
 * skips finished messages). A job that was running when VIPER closed is
 * shown as "interrupted" and can be continued.
 *
 * Errors are kept per message with the reason; the job continues.
 * Audit entries carry counts, languages, pack ids and the job id — never
 * message text or translations.
 *
 * Corrections: the investigator's English is stored next to the machine row
 * (append-only; revert adds an entry). The machine output is never changed.
 */
'use strict';

const WordDiff = require('./word-diff.js');

const BATCH = 16;
const SAVE_EVERY_MS = 3000;
const PROGRESS_EVERY_MS = 250;
const MAX_TEXT = 20000;

function createTranslationService(deps) {
    const d = deps || {};
    const store = d.store;
    const host = d.host;
    const packs = d.packManager;
    const engine = d.engine || {};
    const audit = d.audit || (() => {});
    const emit = d.emit || (() => {});
    const user = d.user || (() => 'unknown');
    const now = d.now || (() => Date.now());
    const batchSize = d.batchSize || BATCH;
    const saveEvery = d.saveEveryMs == null ? SAVE_EVERY_MS : d.saveEveryMs;
    const log = d.log || (() => {});

    const live = new Map();          // jobId -> job (queued or running)
    let chain = Promise.resolve();
    let seq = 0;

    const fail = (e) => ({ ok: false, error: String((e && e.message) || e), code: (e && e.code) || 'ERROR' });
    const iso = () => new Date(now()).toISOString();
    const extId = (noteKey) => store.keyHash(noteKey);

    async function readyPacks() {
        const r = await packs.list();
        const out = new Map();     // src -> { key, version, displayName, modelVersion }
        for (const p of r.packs || []) {
            if (!p.enabled || p.tgt !== 'en') continue;
            const cur = out.get(p.src);
            if (!cur || String(p.version).localeCompare(String(cur.version), undefined, { numeric: true }) > 0) {
                out.set(p.src, { key: p.key, version: p.version, displayName: p.displayName, modelVersion: p.modelVersion || null });
            }
        }
        return out;
    }

    function publicJob(j) {
        return { id: j.id, scope: j.scope, scopeLabel: j.scopeLabel || '', langs: j.langs, total: j.total, done: j.done,
                 reused: j.reused, skipped: j.skipped || 0, errors: j.errors, waiting: j.waiting || {}, state: j.state,
                 startedAt: j.startedAt, finishedAt: j.finishedAt || null, startedBy: j.startedBy, perLang: j.perLang || {} };
    }

    function corrOut(e) {
        return { id: e.id, text: e.revert ? null : e.text, reason: e.reason || '', by: e.by, at: e.at, revert: !!e.revert };
    }

    /** Row for the page. `corr` = current correction (or null); `corrHist` = every entry for this machine output. */
    function rowOut(r, doc, rid) {
        const o = { h: r.h, src: r.src, tgt: r.tgt, text: r.text, status: r.status, error: r.error || null, pack: r.pack,
                 packVersion: r.packVersion, modelVersion: r.modelVersion, engine: r.engine, engineVersion: r.engineVersion,
                 jobId: r.jobId, at: r.at, corr: null, corrHist: [], corrOther: 0 };
        if (doc && rid && store.correction) {
            const c = store.correction(doc, rid, r);
            if (c.cur) o.corr = Object.assign(corrOut(c.cur), { earlier: c.earlier.map(e => ({ by: e.by, at: e.at })) });
            o.corrHist = c.history.map(corrOut);
            o.corrOther = c.other;
        }
        return o;
    }
    const lastCorrAt = (doc, rid) => {
        const l = doc.corrections && doc.corrections[rid];
        return l && l.length ? String(l[l.length - 1].at) : '';
    };

    // ── case load ─────────────────────────────────────────────────────
    async function caseLoad(a) {
        try {
            const doc = store.load(a.caseNumber, a.noteKey);
            const cs = store.loadCase(a.caseNumber);
            let changed = false;
            for (const j of doc.jobs) {
                if ((j.state === 'running' || j.state === 'queued') && !live.has(j.id)) { j.state = 'interrupted'; changed = true; }
            }
            if (changed) { try { store.save(a.caseNumber, a.noteKey); } catch (_) {} }
            const rows = {};
            const since = typeof a.since === 'string' ? a.since : null;
            const stamp = iso();
            for (const rid of Object.keys(doc.rows)) {
                const c = store.current(doc, rid);
                if (c && (!since || String(c.at) >= since || lastCorrAt(doc, rid) >= since)) rows[rid] = rowOut(c, doc, rid);
            }
            const ready = await readyPacks();
            const jobs = doc.jobs.slice(-10).map(j => publicJob(live.get(j.id) || j));
            const running = jobs.filter(j => j.state === 'running' || j.state === 'queued').map(j => j.id);
            return {
                ok: true, rows, since: stamp, partial: !!since, confirm: doc.confirm, dismissed: doc.dismissed, overrides: doc.overrides,
                enabled: doc.enabled, caseEnabled: cs.enabled, jobs, running,
                packs: Object.fromEntries(ready),
                engine: { id: engine.id, version: engine.version, name: engine.name || engine.id },
            };
        } catch (e) { return fail(e); }
    }

    function hist(doc, ev) { doc.history.push(Object.assign({ by: user(), at: iso() }, ev)); }

    function confirm(a) {
        try {
            const langs = (Array.isArray(a.langs) ? a.langs : []).filter(l => typeof l === 'string' && l.length < 20).slice(0, 40);
            const doc = store.load(a.caseNumber, a.noteKey);
            doc.confirm = { langs, by: user(), at: iso() };
            doc.dismissed = null;
            hist(doc, { type: 'confirm', langs });
            store.save(a.caseNumber, a.noteKey);
            audit('TRANSLATION_LANGUAGES_CONFIRMED', { case_number: a.caseNumber, extraction: extId(a.noteKey), languages: langs,
                suggested: a.suggested || null, detector: a.detector || null, counts: a.counts || null });
            return { ok: true, confirm: doc.confirm };
        } catch (e) { return fail(e); }
    }

    function dismiss(a) {
        try {
            const doc = store.load(a.caseNumber, a.noteKey);
            doc.dismissed = { by: user(), at: iso() };
            hist(doc, { type: 'dismiss' });
            store.save(a.caseNumber, a.noteKey);
            audit('TRANSLATION_SUGGESTION_DISMISSED', { case_number: a.caseNumber, extraction: extId(a.noteKey) });
            return { ok: true };
        } catch (e) { return fail(e); }
    }

    function setOverride(a) {
        try {
            const scope = a.scope === 'thread' ? 'thread' : a.scope === 'msg' ? 'msg' : null;
            if (!scope || !a.ref || typeof a.ref !== 'string') return { ok: false, error: 'Invalid override.' };
            const lang = a.lang && typeof a.lang === 'string' && a.lang.length < 20 ? a.lang : null;
            const doc = store.load(a.caseNumber, a.noteKey);
            const prev = doc.overrides[scope][a.ref] || null;
            if (lang) doc.overrides[scope][a.ref] = lang; else delete doc.overrides[scope][a.ref];
            hist(doc, { type: 'override', scope, ref: a.ref, lang, prev });
            store.save(a.caseNumber, a.noteKey);
            audit('TRANSLATION_LANGUAGE_OVERRIDE', { case_number: a.caseNumber, extraction: extId(a.noteKey), scope, language: lang, previous: prev });
            return { ok: true, overrides: JSON.parse(JSON.stringify(doc.overrides)) };
        } catch (e) { return fail(e); }
    }

    function setEnabled(a) {
        try {
            const enabled = a.enabled === null ? null : !!a.enabled;
            let level;
            if (a.noteKey) {
                const doc = store.load(a.caseNumber, a.noteKey);
                doc.enabled = enabled;
                hist(doc, { type: 'enabled', enabled });
                store.save(a.caseNumber, a.noteKey);
                level = 'extraction';
            } else {
                const cs = store.loadCase(a.caseNumber);
                cs.enabled = enabled;
                cs.history.push({ type: 'enabled', enabled, by: user(), at: iso() });
                store.saveCase(a.caseNumber);
                level = 'case';
            }
            if (enabled === false) {
                for (const j of live.values()) {
                    if (j.caseNumber === a.caseNumber && (!a.noteKey || j.noteKey === a.noteKey)) j.cancel = 'switched-off';
                }
            }
            audit('TRANSLATION_SWITCHED', { case_number: a.caseNumber, extraction: a.noteKey ? extId(a.noteKey) : null, level, enabled });
            return { ok: true, enabled };
        } catch (e) { return fail(e); }
    }

    // ── investigator corrections ──────────────────────────────────────
    const MAX_REASON = 500;
    const okRid = (rid) => typeof rid === 'string' && rid.length > 0 && rid.length < 400;

    /** The current machine row the investigator is looking at; `h` guards against a re-translation in between. */
    function machineRow(doc, a) {
        const row = store.current(doc, a.rid);
        if (!row || row.status !== 'ok') return { error: { ok: false, code: 'NO_TRANSLATION', error: 'This message has no machine translation to correct.' } };
        if (typeof a.h === 'string' && a.h && a.h !== row.h) return { error: { ok: false, code: 'STALE', error: 'The original text or its translation changed. Close and open the message again.' } };
        return { row };
    }

    function correct(a) {
        try {
            if (!okRid(a.rid)) return { ok: false, code: 'BAD_INPUT', error: 'Invalid message.' };
            const text = typeof a.text === 'string' ? a.text.replace(/\r\n?/g, '\n').trim() : '';
            if (!text) return { ok: false, code: 'EMPTY', error: 'The corrected English is empty.' };
            if (text.length > MAX_TEXT) return { ok: false, code: 'TOO_LONG', error: 'The corrected English is too long.' };
            const reason = typeof a.reason === 'string' ? a.reason.trim().slice(0, MAX_REASON) : '';
            const doc = store.load(a.caseNumber, a.noteKey);
            const m = machineRow(doc, a);
            if (m.error) return m.error;
            const row = m.row;
            const before = store.correction(doc, a.rid, row);
            if (before.cur && before.cur.text === text && (before.cur.reason || '') === reason) return { ok: false, code: 'UNCHANGED', error: 'Nothing changed.' };
            const entry = store.addCorrection(doc, a.rid, {
                id: 'tc_' + now().toString(36) + '_' + (++seq).toString(36),
                h: row.h, src: row.src, machine: row.text, machineAt: row.at, pack: row.pack, packVersion: row.packVersion,
                text, reason, by: user(), at: iso(), revert: false,
            });
            hist(doc, { type: 'correct', ref: a.rid, id: entry.id });
            store.save(a.caseNumber, a.noteKey);
            const c = WordDiff.counts(WordDiff.diff(row.text, text));
            audit('TRANSLATION_CORRECTED', { case_number: a.caseNumber, extraction: extId(a.noteKey), correction_id: entry.id,
                language: row.src, pack: row.pack, reason_given: !!reason, words_removed: c.del, words_added: c.ins,
                earlier_corrections: before.earlier.length + (before.cur ? 1 : 0) });
            return { ok: true, row: rowOut(row, doc, a.rid) };
        } catch (e) { return fail(e); }
    }

    function revert(a) {
        try {
            if (!okRid(a.rid)) return { ok: false, code: 'BAD_INPUT', error: 'Invalid message.' };
            const reason = typeof a.reason === 'string' ? a.reason.trim().slice(0, MAX_REASON) : '';
            const doc = store.load(a.caseNumber, a.noteKey);
            const m = machineRow(doc, a);
            if (m.error) return m.error;
            const row = m.row;
            const before = store.correction(doc, a.rid, row);
            if (!before.cur) return { ok: false, code: 'NO_CORRECTION', error: 'This message has no correction to revert.' };
            const entry = store.addCorrection(doc, a.rid, {
                id: 'tc_' + now().toString(36) + '_' + (++seq).toString(36),
                h: row.h, src: row.src, machine: row.text, machineAt: row.at, pack: row.pack, packVersion: row.packVersion,
                text: null, reason, by: user(), at: iso(), revert: true, reverts: before.cur.id,
            });
            hist(doc, { type: 'revert', ref: a.rid, id: entry.id, reverts: before.cur.id });
            store.save(a.caseNumber, a.noteKey);
            audit('TRANSLATION_CORRECTION_REVERTED', { case_number: a.caseNumber, extraction: extId(a.noteKey), correction_id: entry.id,
                reverted_correction_id: before.cur.id, language: row.src, pack: row.pack, reason_given: !!reason });
            return { ok: true, row: rowOut(row, doc, a.rid) };
        } catch (e) { return fail(e); }
    }

    // ── view changes (module Original / English / Side by side, per conversation) ──
    const VIEW_MODES = ['orig', 'en', 'side'];
    function viewChanged(a) {
        try {
            const scope = a.scope === 'thread' ? 'thread' : 'module';
            const mode = VIEW_MODES.includes(a.mode) ? a.mode : (scope === 'thread' && !a.mode ? 'follow' : null);
            if (!mode) return { ok: false, code: 'BAD_INPUT', error: 'Invalid view.' };
            const prev = VIEW_MODES.includes(a.previous) ? a.previous : (a.previous ? null : 'follow');
            if (!store.safeCase(a.caseNumber)) return { ok: false, code: 'BAD_CASE', error: 'Invalid case number.' };
            // No thread key in the audit (may hold phone numbers).
            audit('TRANSLATION_VIEW_CHANGED', { case_number: a.caseNumber, extraction: a.noteKey ? extId(a.noteKey) : null,
                scope, mode, previous: prev });
            return { ok: true };
        } catch (e) { return fail(e); }
    }

    // ── jobs ──────────────────────────────────────────────────────────
    async function start(a) {
        try {
            const doc = store.load(a.caseNumber, a.noteKey);
            const cs = store.loadCase(a.caseNumber);
            if (doc.enabled === false || (doc.enabled == null && cs.enabled === false)) {
                return { ok: false, code: 'OFF', error: 'Translation is turned off for this extraction.' };
            }
            const ready = await readyPacks();
            const items = Array.isArray(a.items) ? a.items : [];
            const queue = [];
            const waiting = {};
            let skipped = 0;
            const seen = new Set();
            for (const it of items) {
                if (!it || typeof it.rid !== 'string' || typeof it.text !== 'string' || typeof it.lang !== 'string') continue;
                if (seen.has(it.rid) || !it.text.trim()) continue;
                seen.add(it.rid);
                const p = ready.get(it.lang);
                if (!p) { waiting[it.lang] = (waiting[it.lang] || 0) + 1; continue; }
                const text = it.text.length > MAX_TEXT ? it.text.slice(0, MAX_TEXT) : it.text;
                const h = store.textHash(text);
                const cur = store.current(doc, it.rid);
                if (cur && cur.status === 'ok' && cur.h === h && cur.src === it.lang && cur.packVersion === p.version && cur.engineVersion === engine.version) { skipped++; continue; }
                queue.push({ rid: it.rid, text, h, lang: it.lang });
            }
            const id = 'tj_' + now().toString(36) + '_' + (++seq).toString(36);
            const langs = Array.from(new Set(queue.map(q => q.lang)));
            const perLang = {};
            for (const q of queue) { const L = perLang[q.lang] || (perLang[q.lang] = { total: 0, done: 0 }); L.total++; }
            const job = {
                id, scope: a.scope === 'thread' || a.scope === 'message' ? a.scope : 'extraction', scopeLabel: String(a.scopeLabel || '').slice(0, 200),
                langs, packs: langs.map(l => ready.get(l).key), total: queue.length, done: 0, reused: 0, skipped, errors: 0, waiting, perLang,
                state: queue.length ? 'queued' : 'done', startedAt: iso(), startedBy: user(), finishedAt: queue.length ? null : iso(),
            };
            doc.jobs.push(publicJob(job));
            store.save(a.caseNumber, a.noteKey);
            audit('TRANSLATION_JOB_STARTED', { case_number: a.caseNumber, extraction: extId(a.noteKey), job_id: id, scope: job.scope,
                messages: queue.length, already_translated: skipped, waiting_for_pack: waiting, languages: langs, packs: job.packs,
                engine: engine.id + ' ' + engine.version });
            if (!queue.length) { emit(Object.assign({ caseNumber: a.caseNumber, noteKey: a.noteKey }, publicJob(job))); return { ok: true, job: publicJob(job) }; }
            const run = Object.assign(job, { caseNumber: a.caseNumber, noteKey: a.noteKey, queue, cancel: null });
            live.set(id, run);
            chain = chain.then(() => runJob(run, ready)).catch(e => {
                log('translation job: ' + (e && e.message));
                run.state = 'failed'; run.finishedAt = iso(); live.delete(run.id);
                emit(Object.assign({ caseNumber: run.caseNumber, noteKey: run.noteKey, error: String((e && e.message) || e) }, publicJob(run)));
                audit('TRANSLATION_JOB_STOPPED', { case_number: run.caseNumber, extraction: extId(run.noteKey), job_id: run.id, done: run.done, total: run.total, reason: 'failed: ' + ((e && e.code) || 'ERROR') });
            });
            return { ok: true, job: publicJob(job) };
        } catch (e) { return fail(e); }
    }

    function cancel(a) {
        const j = live.get(a && a.jobId);
        if (!j) return { ok: false, code: 'NOT_RUNNING', error: 'This job is not running.' };
        j.cancel = 'stopped';
        return { ok: true };
    }

    async function runJob(j, ready) {
        const doc = store.load(j.caseNumber, j.noteKey);
        const stored = doc.jobs.find(x => x.id === j.id);
        const sync = () => { if (stored && stored !== j) Object.assign(stored, publicJob(j)); };
        let lastSave = now(), lastEmit = 0;
        const progress = (force) => {
            const t = now();
            if (!force && t - lastEmit < PROGRESS_EVERY_MS) return;
            lastEmit = t;
            emit(Object.assign({ caseNumber: j.caseNumber, noteKey: j.noteKey }, publicJob(j)));
        };
        const persist = (force) => {
            if (!force && now() - lastSave < saveEvery) return;
            lastSave = now();
            sync();
            try { store.save(j.caseNumber, j.noteKey); } catch (e) { log('translation save: ' + e.message); }
        };
        j.state = 'running';
        progress(true);

        // Cache from rows already in this extraction's store.
        const cache = new Map();
        const ck = (h, src, pv) => h + '|' + src + '|' + pv + '|' + engine.version;
        for (const rid of Object.keys(doc.rows)) {
            for (const r of doc.rows[rid]) if (r.status === 'ok' && r.engineVersion === engine.version) cache.set(ck(r.h, r.src, r.packVersion), r.text);
        }
        const mkRow = (it, p, text, status, error) => ({
            h: it.h, src: it.lang, tgt: 'en', text: text == null ? null : text, status, error: error || null,
            engine: engine.id, engineVersion: engine.version, pack: p.key, packVersion: p.version, modelVersion: p.modelVersion || null,
            jobId: j.id, at: iso(),
        });

        for (const lang of j.langs) {
            if (j.cancel) break;
            const p = ready.get(lang);
            const L = j.perLang[lang];
            // Unique texts for this language.
            const groups = new Map();
            for (const it of j.queue) {
                if (it.lang !== lang) continue;
                const g = groups.get(it.h);
                if (g) g.items.push(it); else groups.set(it.h, { text: it.text, h: it.h, items: [it] });
            }
            const todo = [];
            for (const g of groups.values()) {
                const hit = cache.get(ck(g.h, lang, p.version));
                if (hit != null) {
                    for (const it of g.items) store.addRow(doc, it.rid, mkRow(it, p, hit, 'ok'));
                    j.done += g.items.length; j.reused += g.items.length; L.done += g.items.length;
                } else todo.push(g);
            }
            progress();
            let langDead = null;
            for (let i = 0; i < todo.length && !j.cancel; i += batchSize) {
                const batch = todo.slice(i, i + batchSize);
                let outs = null, batchErr = null;
                if (!langDead) {
                    try { outs = (await host.translate(batch.map(g => g.text), { src: lang, tgt: 'en' })).texts; }
                    catch (e) { batchErr = e; }
                }
                if (batchErr && batchErr.code === 'NO_PACK') langDead = batchErr;
                else if (batchErr && batch.length > 1) {
                    // One message may have broken the batch: try them one by one.
                    outs = [];
                    for (const g of batch) {
                        if (j.cancel) { outs = null; break; }
                        try { outs.push((await host.translate([g.text], { src: lang, tgt: 'en' })).texts[0]); }
                        catch (e) { outs.push(e); }
                    }
                    if (!outs) break;
                } else if (batchErr) outs = [batchErr];
                batch.forEach((g, k) => {
                    const o = outs ? outs[k] : langDead;
                    const isErr = o instanceof Error || typeof o !== 'string';
                    const reason = isErr ? String((o && o.message) || 'The engine returned no text.') : null;
                    for (const it of g.items) store.addRow(doc, it.rid, mkRow(it, p, isErr ? null : o, isErr ? 'error' : 'ok', reason));
                    if (!isErr) { cache.set(ck(g.h, lang, p.version), o); j.reused += g.items.length - 1; }
                    j.done += g.items.length; L.done += g.items.length;
                    if (isErr) j.errors += g.items.length;
                });
                progress();
                persist();
            }
        }
        j.state = j.cancel ? 'stopped' : 'done';
        j.finishedAt = iso();
        live.delete(j.id);
        persist(true);
        progress(true);
        audit(j.cancel ? 'TRANSLATION_JOB_STOPPED' : 'TRANSLATION_JOB_FINISHED', {
            case_number: j.caseNumber, extraction: extId(j.noteKey), job_id: j.id, done: j.done, total: j.total,
            reused: j.reused, errors: j.errors, reason: j.cancel || null,
        });
    }

    function running() { return Array.from(live.values()).map(publicJob); }
    function idle() { return chain; }

    return { caseLoad, confirm, dismiss, setOverride, setEnabled, correct, revert, viewChanged, start, cancel, running, idle };
}

module.exports = { createTranslationService, BATCH };
