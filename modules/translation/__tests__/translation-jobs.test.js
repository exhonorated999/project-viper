/**
 * Translation store + jobs — real files in a temp folder, fake engine. Example data only.
 * Run: node modules\translation\__tests__\translation-jobs.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createTranslationStore } = require('../translation-store.js');
const { createTranslationService } = require('../translation-jobs.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-trjobs-'));
const ENGINE = { id: 'bergamot', version: '0.6.0', name: 'Bergamot' };

function fakePacks(list) {
    return { list: async () => ({ packs: list || [
        { key: 'zh-Hans-en@1.0.0', src: 'zh-Hans', tgt: 'en', version: '1.0.0', enabled: true, displayName: 'Chinese (Simplified) → English', modelVersion: '2.0' },
        { key: 'es-en@1.0.0', src: 'es', tgt: 'en', version: '1.0.0', enabled: true, displayName: 'Spanish → English', modelVersion: '2.0' },
        { key: 'ru-en@1.0.0', src: 'ru', tgt: 'en', version: '1.0.0', enabled: false, displayName: 'Russian → English' },
    ] }) };
}
function fakeHost(o) {
    const opts = o || {};
    const h = {
        calls: [], texts: [],
        async translate(texts, { src }) {
            h.calls.push({ n: texts.length, src });
            h.texts.push(...texts);
            if (opts.delay) await wait(opts.delay);
            if (opts.failText && texts.includes(opts.failText)) throw Object.assign(new Error('engine could not translate'), { code: 'ENGINE' });
            if (opts.noPack && src === opts.noPack) throw Object.assign(new Error('No verified language pack'), { code: 'NO_PACK' });
            return { texts: texts.map(t => 'EN(' + src + '):' + t) };
        },
    };
    return h;
}
function fakeSecurity(state) {
    const key = crypto.randomBytes(32);
    return {
        isEnabled: () => state.enabled, isUnlocked: () => state.unlocked,
        encryptBuffer(buf) {
            const iv = crypto.randomBytes(12);
            const c = crypto.createCipheriv('aes-256-gcm', key, iv);
            const enc = Buffer.concat([c.update(buf), c.final()]);
            return Buffer.concat([Buffer.from('VIPENC'), iv, c.getAuthTag(), enc]);
        },
        decryptBuffer(buf) {
            const iv = buf.subarray(6, 18), tag = buf.subarray(18, 34);
            const dd = crypto.createDecipheriv('aes-256-gcm', key, iv);
            dd.setAuthTag(tag);
            return Buffer.concat([dd.update(buf.subarray(34)), dd.final()]);
        },
    };
}
function mk(opts) {
    const o = opts || {};
    const events = [], progress = [];
    const store = createTranslationStore({ fs, path, crypto, casesDir: () => o.dir || tmp, security: () => o.security || null });
    const host = o.host || fakeHost();
    const svc = createTranslationService({
        store, host, packManager: o.packs || fakePacks(), engine: ENGINE, batchSize: o.batch || 2, saveEveryMs: 0,
        audit: (ev, data) => events.push({ ev, data }), emit: (p) => progress.push(p), user: () => 'tester',
    });
    return { store, host, svc, events, progress };
}
const NK = 'cellebrite|c:/example/phone.ufdx';
const items = [
    { rid: 'message:1', text: '我们明天见', lang: 'zh-Hans' },
    { rid: 'message:2', text: '好的好的', lang: 'zh-Hans' },
    { rid: 'message:3', text: '好的好的', lang: 'zh-Hans' },          // identical text → translated once
    { rid: 'message:4', text: 'nos vemos mañana', lang: 'es' },
    { rid: 'message:5', text: 'Привет, увидимся', lang: 'ru' },      // pack disabled → waits
    { rid: 'message:6', text: 'que tal', lang: 'es' },
];

(async () => {
    {
        const { svc, host, events, progress, store } = mk();
        const r = await svc.start({ caseNumber: 'CASE-1', noteKey: NK, scope: 'extraction', items });
        ok('start ok, 5 queued, ru waits', r.ok && r.job.total === 5 && r.job.waiting.ru === 1, r);
        await svc.idle();
        ok('identical text translated once', host.texts.filter(t => t === '好的好的').length === 1, host.texts);
        ok('batches no larger than batch size', host.calls.every(c => c.n <= 2), host.calls);
        const last = progress[progress.length - 1];
        ok('final progress: done 5/5, reused 1, state done', last.state === 'done' && last.done === 5 && last.total === 5 && last.reused === 1, last);
        const cl = await svc.caseLoad({ caseNumber: 'CASE-1', noteKey: NK });
        ok('caseLoad returns rows with provenance', cl.ok && cl.rows['message:1'].text === 'EN(zh-Hans):我们明天见' && cl.rows['message:1'].pack === 'zh-Hans-en@1.0.0' && cl.rows['message:1'].engine === 'bergamot' && cl.rows['message:1'].engineVersion === '0.6.0', cl.rows['message:1']);
        ok('caseLoad: identical text row reused', cl.rows['message:3'].text === 'EN(zh-Hans):好的好的');
        const inc = await svc.caseLoad({ caseNumber: 'CASE-1', noteKey: NK, since: cl.since });
        const inc2 = await svc.caseLoad({ caseNumber: 'CASE-1', noteKey: NK, since: '1970-01-01T00:00:00.000Z' });
        ok('caseLoad since: only newer rows, stamp returned', inc.ok && inc.partial && typeof cl.since === 'string'
            && Object.keys(inc.rows).length <= 5 && Object.keys(inc2.rows).length === 5, [Object.keys(inc.rows).length, Object.keys(inc2.rows).length]);
        ok('caseLoad: no row for the waiting language', !cl.rows['message:5']);
        ok('caseLoad lists ready packs only', cl.packs['zh-Hans'] && cl.packs.es && !cl.packs.ru, Object.keys(cl.packs));
        ok('audit started + finished, no text in audit', events.some(e => e.ev === 'TRANSLATION_JOB_STARTED') && events.some(e => e.ev === 'TRANSLATION_JOB_FINISHED')
            && !JSON.stringify(events).includes('我们') && !JSON.stringify(events).includes('mañana'));
        const file = store.fileFor('CASE-1', NK);
        ok('file sits in cases/<case>/Translations and is not named after the path', file.startsWith(path.join(tmp, 'CASE-1', 'Translations')) && !file.includes('ufdx'));
        ok('job saved without the message texts', !JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')).jobs).includes('我们'));

        // Second run: nothing to do (already translated, same pack).
        host.texts.length = 0;
        const r2 = await svc.start({ caseNumber: 'CASE-1', noteKey: NK, scope: 'extraction', items });
        await svc.idle();
        ok('re-run: everything skipped, engine not called', r2.ok && r2.job.total === 0 && r2.job.skipped === 5 && host.texts.length === 0, r2.job);

        // Text changed for one message → re-translated; old row kept as history.
        const changed = items.map(i => i.rid === 'message:4' ? Object.assign({}, i, { text: 'nos vemos el lunes' }) : i);
        const r3 = await svc.start({ caseNumber: 'CASE-1', noteKey: NK, scope: 'extraction', items: changed });
        await svc.idle();
        ok('changed text re-queued only that message', r3.job.total === 1 && host.texts.length === 1, r3.job);
        const doc = store.load('CASE-1', NK);
        ok('old row kept, new row current', doc.rows['message:4'].length === 2 && store.current(doc, 'message:4').text === 'EN(es):nos vemos el lunes');
    }
    {
        // Cancel keeps finished rows; continue picks up the rest.
        const host = fakeHost({ delay: 30 });
        const { svc, events } = mk({ host, batch: 1 });
        const many = Array.from({ length: 10 }, (_, i) => ({ rid: 'message:' + i, text: '第' + i + '条消息', lang: 'zh-Hans' }));
        const r = await svc.start({ caseNumber: 'CASE-2', noteKey: NK, scope: 'extraction', items: many });
        await wait(75);
        ok('cancel accepted', svc.cancel({ jobId: r.job.id }).ok);
        await svc.idle();
        const cl = await svc.caseLoad({ caseNumber: 'CASE-2', noteKey: NK });
        const n = Object.keys(cl.rows).length;
        ok('cancel keeps finished rows (some, not all)', n > 0 && n < 10, n);
        ok('job state stopped + audited', cl.jobs[cl.jobs.length - 1].state === 'stopped' && events.some(e => e.ev === 'TRANSLATION_JOB_STOPPED'));
        host.texts.length = 0;
        const r2 = await svc.start({ caseNumber: 'CASE-2', noteKey: NK, scope: 'extraction', items: many });
        await svc.idle();
        ok('continue translates only the rest, no duplicates', r2.job.total === 10 - n && host.texts.length === 10 - n, { total: r2.job.total, n, sent: host.texts.length });
        const cl2 = await svc.caseLoad({ caseNumber: 'CASE-2', noteKey: NK });
        ok('all 10 translated after continue', Object.keys(cl2.rows).length === 10);
    }
    {
        // Interrupted job (VIPER closed mid-job) shows as interrupted; rows saved so far are kept.
        const { store } = mk();
        const doc = store.load('CASE-3', NK);
        doc.jobs.push({ id: 'tj_old', state: 'running', total: 4, done: 2, langs: ['zh-Hans'] });
        store.addRow(doc, 'message:1', { h: store.textHash('我们明天见'), src: 'zh-Hans', tgt: 'en', text: 'See you tomorrow', status: 'ok', engine: 'bergamot', engineVersion: '0.6.0', pack: 'zh-Hans-en@1.0.0', packVersion: '1.0.0' });
        store.save('CASE-3', NK);
        const { svc, host } = mk();       // fresh service = after a restart
        const cl = await svc.caseLoad({ caseNumber: 'CASE-3', noteKey: NK });
        ok('running job from before a restart → interrupted', cl.jobs[0].state === 'interrupted', cl.jobs);
        const r = await svc.start({ caseNumber: 'CASE-3', noteKey: NK, scope: 'extraction', items: items.slice(0, 2) });
        await svc.idle();
        ok('resume after restart: saved message not translated again', r.job.total === 1 && r.job.skipped === 1 && !host.texts.includes('我们明天见'), r.job);
    }
    {
        // Per-message errors: one bad text does not stop the job.
        const host = fakeHost({ failText: 'BAD' });
        const { svc } = mk({ host, batch: 4 });
        const its = [{ rid: 'a', text: 'uno dos', lang: 'es' }, { rid: 'b', text: 'BAD', lang: 'es' }, { rid: 'c', text: 'tres', lang: 'es' }];
        const r = await svc.start({ caseNumber: 'CASE-4', noteKey: NK, items: its });
        await svc.idle();
        const cl = await svc.caseLoad({ caseNumber: 'CASE-4', noteKey: NK });
        ok('bad message recorded as error with reason, others ok', cl.rows.b.status === 'error' && /could not/.test(cl.rows.b.error) && cl.rows.a.status === 'ok' && cl.rows.c.status === 'ok', cl.rows);
        ok('job counts 1 error', cl.jobs[cl.jobs.length - 1].errors === 1, cl.jobs);
        // Error rows are retried on the next run.
        const r2 = await svc.start({ caseNumber: 'CASE-4', noteKey: NK, items: its });
        await svc.idle();
        ok('error rows retried next time', r2.job.total === 1, r2.job);
        void r;
    }
    {
        // Pack gone mid-job (NO_PACK): remaining messages of that language get the reason, job ends.
        const { svc } = mk({ host: fakeHost({ noPack: 'es' }) });
        await svc.start({ caseNumber: 'CASE-5', noteKey: NK, items: [{ rid: 'x', text: 'hola amigo', lang: 'es' }, { rid: 'y', text: 'que tal', lang: 'es' }, { rid: 'z', text: 'adios', lang: 'es' }] });
        await svc.idle();
        const cl = await svc.caseLoad({ caseNumber: 'CASE-5', noteKey: NK });
        ok('NO_PACK → every message error with the reason', ['x', 'y', 'z'].every(k => cl.rows[k].status === 'error' && /No verified/.test(cl.rows[k].error)), cl.rows);
    }
    {
        // Confirm / dismiss / override / on-off are stored and audited.
        const { svc, events } = mk();
        const c = svc.confirm({ caseNumber: 'CASE-6', noteKey: NK, langs: ['zh-Hans', 'es'], counts: { 'zh-Hans': 3 } });
        ok('confirm stored', c.ok && c.confirm.langs.join() === 'zh-Hans,es' && c.confirm.by === 'tester');
        const o = svc.setOverride({ caseNumber: 'CASE-6', noteKey: NK, scope: 'thread', ref: 'thread-key-1', lang: 'zh-Hant' });
        ok('thread override stored', o.ok && o.overrides.thread['thread-key-1'] === 'zh-Hant');
        const o2 = svc.setOverride({ caseNumber: 'CASE-6', noteKey: NK, scope: 'msg', ref: 'message:9', lang: 'es' });
        const o3 = svc.setOverride({ caseNumber: 'CASE-6', noteKey: NK, scope: 'msg', ref: 'message:9', lang: null });
        ok('message override set then cleared', o2.overrides.msg['message:9'] === 'es' && !o3.overrides.msg['message:9']);
        ok('override audit has no thread key (may hold phone numbers)', events.filter(e => e.ev === 'TRANSLATION_LANGUAGE_OVERRIDE').every(e => !JSON.stringify(e.data).includes('thread-key-1')));
        const off = svc.setEnabled({ caseNumber: 'CASE-6', noteKey: NK, enabled: false });
        const st = await svc.start({ caseNumber: 'CASE-6', noteKey: NK, items });
        ok('extraction off → jobs refused', off.ok && st.ok === false && st.code === 'OFF', st);
        svc.setEnabled({ caseNumber: 'CASE-6', noteKey: NK, enabled: null });
        svc.setEnabled({ caseNumber: 'CASE-6', enabled: false });
        const st2 = await svc.start({ caseNumber: 'CASE-6', noteKey: NK, items });
        ok('case off (extraction default) → jobs refused', st2.code === 'OFF');
        svc.setEnabled({ caseNumber: 'CASE-6', noteKey: NK, enabled: true });
        const st3 = await svc.start({ caseNumber: 'CASE-6', noteKey: NK, items });
        await svc.idle();
        ok('extraction on overrides case off', st3.ok, st3);
        ok('switch audited both ways', events.filter(e => e.ev === 'TRANSLATION_SWITCHED').length === 4);
        const d = svc.dismiss({ caseNumber: 'CASE-6', noteKey: NK });
        const cl = await svc.caseLoad({ caseNumber: 'CASE-6', noteKey: NK });
        ok('dismiss stored + audited', d.ok && cl.dismissed && cl.dismissed.by === 'tester' && events.some(e => e.ev === 'TRANSLATION_SUGGESTION_DISMISSED'));
        ok('confirm audited', events.some(e => e.ev === 'TRANSLATION_LANGUAGES_CONFIRMED' && e.data.languages.length === 2));
    }
    {
        // Turning translation off stops a running job.
        const { svc } = mk({ host: fakeHost({ delay: 30 }), batch: 1 });
        const many = Array.from({ length: 8 }, (_, i) => ({ rid: 'm' + i, text: '消息' + i + '号', lang: 'zh-Hans' }));
        await svc.start({ caseNumber: 'CASE-7', noteKey: NK, items: many });
        await wait(50);
        svc.setEnabled({ caseNumber: 'CASE-7', noteKey: NK, enabled: false });
        await svc.idle();
        const cl = await svc.caseLoad({ caseNumber: 'CASE-7', noteKey: NK });
        ok('switching off stops the running job, keeps rows', cl.jobs[cl.jobs.length - 1].state === 'stopped' && Object.keys(cl.rows).length < 8);
    }
    {
        // Field Security: encrypted on disk; locked → refuses read and write.
        const sst = { enabled: true, unlocked: true };
        const sec = fakeSecurity(sst);
        const dir = path.join(tmp, 'sec');
        const { svc, store } = mk({ security: sec, dir });
        await svc.start({ caseNumber: 'CASE-8', noteKey: NK, items: items.slice(0, 1) });
        await svc.idle();
        const raw = fs.readFileSync(store.fileFor('CASE-8', NK));
        ok('encrypted on disk (VIPENC), no plain text', raw.slice(0, 6).toString() === 'VIPENC' && !raw.toString('utf8').includes('tomorrow') && !raw.toString('utf8').includes('EN('));
        sst.unlocked = false;
        const cl = await svc.caseLoad({ caseNumber: 'CASE-8', noteKey: NK });
        ok('locked → caseLoad refused with LOCKED (even from cache)', cl.ok === false && cl.code === 'LOCKED', cl);
        const c = svc.confirm({ caseNumber: 'CASE-8', noteKey: NK, langs: ['es'] });
        ok('locked → confirm refused', c.ok === false && c.code === 'LOCKED');
        sst.unlocked = true;
        store.clearCache();
        const cl2 = await svc.caseLoad({ caseNumber: 'CASE-8', noteKey: NK });
        ok('unlocked → decrypts', cl2.ok && cl2.rows['message:1'].text === 'EN(zh-Hans):我们明天见');
    }
    {
        // Corrections: append-only, machine output kept, revert, audit without text.
        const { svc, events, store } = mk();
        await svc.start({ caseNumber: 'CASE-10', noteKey: NK, items: items.slice(0, 4) });
        await svc.idle();
        const cl0 = await svc.caseLoad({ caseNumber: 'CASE-10', noteKey: NK });
        const m1 = cl0.rows['message:1'];
        ok('no correction yet', m1.corr === null && m1.corrHist.length === 0 && m1.corrOther === 0, m1);
        const c1 = svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: m1.h, text: '  See you tomorrow  ', reason: 'Investigator reading' });
        ok('correct ok, text trimmed, machine kept', c1.ok && c1.row.corr.text === 'See you tomorrow' && c1.row.text === m1.text && c1.row.corr.by === 'tester' && c1.row.corr.reason === 'Investigator reading', c1);
        const dup = svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: m1.h, text: 'See you tomorrow', reason: 'Investigator reading' });
        ok('same text + reason again → UNCHANGED', dup.ok === false && dup.code === 'UNCHANGED', dup);
        const inc = await svc.caseLoad({ caseNumber: 'CASE-10', noteKey: NK, since: cl0.since });
        ok('caseLoad since returns the corrected row (row itself older)', inc.rows['message:1'] && inc.rows['message:1'].corr, Object.keys(inc.rows));
        const c2 = svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: m1.h, text: 'See you tomorrow, then.' });
        ok('second correction current, earlier listed, no reason ok', c2.ok && c2.row.corr.text === 'See you tomorrow, then.' && c2.row.corr.reason === ''
            && c2.row.corr.earlier.length === 1 && c2.row.corr.earlier[0].by === 'tester' && c2.row.corrHist.length === 2, c2.row);
        const st = svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: 'deadbeef', text: 'x' });
        ok('stale hash → STALE', st.ok === false && st.code === 'STALE', st);
        ok('no machine row → NO_TRANSLATION', svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:404', text: 'x' }).code === 'NO_TRANSLATION');
        ok('empty → EMPTY', svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', text: '   ' }).code === 'EMPTY');
        ok('too long → TOO_LONG', svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', text: 'a'.repeat(20001) }).code === 'TOO_LONG');
        ok('bad rid → BAD_INPUT', svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 5, text: 'a' }).code === 'BAD_INPUT');
        const rv = svc.revert({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: m1.h });
        ok('revert → machine again, history keeps all 3 entries', rv.ok && rv.row.corr === null && rv.row.corrHist.length === 3 && rv.row.corrHist[2].revert === true && rv.row.corrHist[2].text === null, rv.row);
        ok('revert twice → NO_CORRECTION', svc.revert({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1' }).code === 'NO_CORRECTION');
        const c3 = svc.correct({ caseNumber: 'CASE-10', noteKey: NK, rid: 'message:1', h: m1.h, text: 'See you tomorrow' });
        ok('correct after revert → current again; earlier = 2 (reverted ones stay in history)', c3.ok && c3.row.corr.text === 'See you tomorrow' && c3.row.corr.earlier.length === 2 && c3.row.corrHist.length === 4, c3.row);
        const ce = events.filter(e => e.ev === 'TRANSLATION_CORRECTED');
        const re = events.filter(e => e.ev === 'TRANSLATION_CORRECTION_REVERTED');
        ok('corrections + revert audited', ce.length === 3 && re.length === 1 && ce[0].data.reason_given === true && ce[1].data.reason_given === false
            && ce[0].data.language === 'zh-Hans' && ce[0].data.pack === 'zh-Hans-en@1.0.0' && re[0].data.reverted_correction_id === c2.row.corr.id, [ce, re]);
        ok('audit word counts', ce[1].data.words_added >= 1 && typeof ce[1].data.words_removed === 'number', ce[1].data);
        const aj = JSON.stringify(events);
        ok('audit has no correction text, reason or record id', !aj.includes('tomorrow') && !aj.includes('Investigator reading') && !aj.includes('message:1') && !aj.includes('我们'));
        // Corrections stored apart from the machine rows; machine row unchanged.
        const doc = store.load('CASE-10', NK);
        ok('stored append-only list, machine row untouched', doc.corrections['message:1'].length === 4 && store.current(doc, 'message:1').text === m1.text);
        ok('history records correct + revert', doc.history.filter(h => h.type === 'correct').length === 3 && doc.history.filter(h => h.type === 'revert').length === 1);
        // Survives reload from disk.
        store.clearCache();
        const cl2 = await svc.caseLoad({ caseNumber: 'CASE-10', noteKey: NK });
        ok('correction survives reload', cl2.rows['message:1'].corr && cl2.rows['message:1'].corr.text === 'See you tomorrow');
        // Re-translation with a different original text → correction does not apply to the new machine output.
        const changed = [{ rid: 'message:1', text: '我们后天见', lang: 'zh-Hans' }];
        await svc.start({ caseNumber: 'CASE-10', noteKey: NK, items: changed });
        await svc.idle();
        const cl3 = await svc.caseLoad({ caseNumber: 'CASE-10', noteKey: NK });
        ok('new machine output → no current correction, older ones counted as other', cl3.rows['message:1'].corr === null && cl3.rows['message:1'].corrOther === 4, cl3.rows['message:1']);
        // View changes: audited, no thread key.
        const v1 = svc.viewChanged({ caseNumber: 'CASE-10', noteKey: NK, scope: 'module', mode: 'en', previous: 'side' });
        const v2 = svc.viewChanged({ caseNumber: 'CASE-10', noteKey: NK, scope: 'thread', mode: '', previous: 'orig', ref: 'thread-key-55' });
        const v3 = svc.viewChanged({ caseNumber: 'CASE-10', noteKey: NK, scope: 'module', mode: 'weird' });
        const v4 = svc.viewChanged({ caseNumber: '../x', scope: 'module', mode: 'en' });
        const ve = events.filter(e => e.ev === 'TRANSLATION_VIEW_CHANGED');
        ok('view changes audited (module + thread follow)', v1.ok && v2.ok && ve.length === 2 && ve[0].data.mode === 'en' && ve[0].data.previous === 'side'
            && ve[0].data.scope === 'module' && ve[1].data.scope === 'thread' && ve[1].data.mode === 'follow' && ve[1].data.previous === 'orig', ve);
        ok('bad view / bad case refused', v3.ok === false && v4.ok === false && v4.code === 'BAD_CASE');
        ok('view audit has no thread key', !JSON.stringify(ve).includes('thread-key-55'));
    }
    {
        // Corrections under Field Security: encrypted; locked → refused.
        const sst = { enabled: true, unlocked: true };
        const dir = path.join(tmp, 'sec2');
        const { svc, store } = mk({ security: fakeSecurity(sst), dir });
        await svc.start({ caseNumber: 'CASE-11', noteKey: NK, items: items.slice(3, 4) });
        await svc.idle();
        const r = svc.correct({ caseNumber: 'CASE-11', noteKey: NK, rid: 'message:4', text: 'See you tomorrow, friend' });
        const raw = fs.readFileSync(store.fileFor('CASE-11', NK));
        ok('correction encrypted on disk', r.ok && raw.slice(0, 6).toString() === 'VIPENC' && !raw.toString('utf8').includes('friend'));
        sst.unlocked = false;
        ok('locked → correct refused', svc.correct({ caseNumber: 'CASE-11', noteKey: NK, rid: 'message:4', text: 'x' }).code === 'LOCKED');
        ok('locked → revert refused', svc.revert({ caseNumber: 'CASE-11', noteKey: NK, rid: 'message:4' }).code === 'LOCKED');
    }
    {
        // Bad input.
        const { svc } = mk();
        const r = await svc.caseLoad({ caseNumber: '../etc', noteKey: NK });
        ok('path traversal case number refused', r.ok === false && r.code === 'BAD_CASE', r);
        const r2 = await svc.caseLoad({ caseNumber: 'A\\B', noteKey: NK });
        ok('backslash case number refused', r2.ok === false);
        const r3 = await svc.start({ caseNumber: 'CASE-9', noteKey: NK, items: [{ rid: 'a', text: '   ', lang: 'es' }, { rid: 5, text: 'x', lang: 'es' }, null] });
        ok('blank / malformed items ignored', r3.ok && r3.job.total === 0, r3);
        ok('cancel unknown job → NOT_RUNNING', svc.cancel({ jobId: 'nope' }).code === 'NOT_RUNNING');
    }

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL crashed ' + (e && e.stack)); process.exit(1); });
