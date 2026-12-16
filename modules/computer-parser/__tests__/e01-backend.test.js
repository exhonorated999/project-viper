/**
 * Computer Parser — worker, host, store, DataPilot bundle and IPC.
 * Synthetic example images only (ewf-fixture.js, system temp folder, deleted
 * afterwards). The worker runs in a child process (process.send fallback) so
 * the test needs plain Node only.
 * Run: node modules\computer-parser\__tests__\e01-backend.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const E = require('../ewf-reader.js');
const DP = require('../datapilot-bundle.js');
const { createE01Host } = require('../e01-host.js');
const { createE01Store } = require('../e01-store.js');
const { registerE01Ipc } = require('../e01-ipc.js');
const { makeE01, exampleMedia } = require('./ewf-fixture.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-e01-be-'));
const dir = (n) => { const d = path.join(ROOT, n); fs.mkdirSync(d, { recursive: true }); return d; };
const WORKER = path.join(__dirname, '..', 'e01-worker.js');
const fileMd5 = (p) => crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex');

// utilityProcess stand-in: a forked Node child talking over process.send
const children = [];
const fakeUP = {
    fork(p, args) {
        const c = cp.fork(p, args || [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        children.push(c);
        return { postMessage: (m) => c.send(m), on: (ev, fn) => c.on(ev, fn), kill: () => c.kill(), stdout: c.stdout, stderr: c.stderr };
    },
};

// Field Security stand-in (VIPENC prefix + xor; tests only)
function fakeSecurity() {
    const s = { enabled: false, unlocked: true };
    s.isEnabled = () => s.enabled; s.isUnlocked = () => s.unlocked;
    s.encryptBuffer = (b) => Buffer.concat([Buffer.from('VIPENC'), Buffer.from(b.map(x => x ^ 0x5a))]);
    s.decryptBuffer = (b) => Buffer.from(b.slice(6).map(x => x ^ 0x5a));
    return s;
}

// fake better-sqlite3 db for DataPilot
function fakeDb(tables) {
    return {
        prepare(sql) {
            return {
                all() {
                    if (/sqlite_master/.test(sql)) return Object.keys(tables).map(name => ({ name }));
                    if (/FROM Files/.test(sql)) return (tables.Files || []).filter(r => r.FileType === 'PhysicalImage');
                    return [];
                },
                get() {
                    if (/AcquisitionSummary/.test(sql)) return (tables.AcquisitionSummary || [])[0];
                    if (/DeviceInfoSummary/.test(sql)) return (tables.DeviceInfoSummary || [])[0];
                    return undefined;
                },
            };
        },
        close() { this.closed = true; },
    };
}
const EXAMPLE_SUMMARY = {
    AppName: 'EXAMPLE Acquirer', AppVersion: '1.0.0', AcquisitionMode: 'ExternalDevices',
    FilterInfo: { AcquisitionTypeSummary: 'External Drive Physical Image - E01' },
    AcquisitionInfo: { AcquisitionName: 'example-acq', AcquisitionDate: '2026-01-02T03:04:05', UserInfo: { UserName: 'Example User' },
                       MD5HashCalculated: 'ABCDEF', E01Info: { CaseNumber: 'EX-1', Description: 'example', EvidenceNumber: '7', Examiner: 'Example Examiner', Notes: '' } },
    CaseInfo: { CaseNumber: 'EX-1', CaseName: 'example case', CaseDescription: '', Department: '', CreatedDate: '2026-01-01T00:00:00', UserInfo: { UserName: 'Example User' } },
};
const EXAMPLE_DEVICE = [{ Name: 'PHYSICALDRIVE1', Model: 'Example USB Disk', Caption: 'Example USB Disk', InterfaceType: 'USB', SerialNumber: '0000',
    TotalSize: 1048576, BytesPerSector: '512', ExternalDeviceProperties: { MediaType: 'Removable Media' },
    Partitions: [{ Name: 'Disk #1, Partition #0', StartingOffset: '1048576', Size: '1000', BlockSize: '512', NumberOfBlocks: '2',
        LogicalDrives: [{ Name: 'D:', FileSystem: 'FAT32', VolumeName: 'example', VolumeSerialNumber: '0000-0000', Size: '900', FreeSpace: '800',
            ExternalDeviceProperties: { Description: 'Removable Disk' } }] }] }];

(async () => {
    // ── DataPilot bundle ──
    {
        const acq = dir('dp-acq');
        const seg = path.join(acq, 'FileSystem', '0000');
        fs.mkdirSync(seg, { recursive: true });
        fs.mkdirSync(path.join(acq, 'DPData'), { recursive: true });
        fs.writeFileSync(path.join(acq, 'DPData', 'dptData.db'), 'x');
        ok('findBundle: DPData/dptData.db two levels up', (DP.findBundle(path.join(seg, 'PHYSICALDRIVE1.E01')) || {}).dbPath === path.join(acq, 'DPData', 'dptData.db'));
        fs.writeFileSync(path.join(acq, 'dptData.db'), 'x');
        ok('findBundle: root dptData.db preferred', DP.findBundle(path.join(seg, 'PHYSICALDRIVE1.E01')).dbPath === path.join(acq, 'dptData.db'));
        ok('findBundle: none → null', DP.findBundle(path.join(dir('lonely'), 'a.E01')) === null);
        let opened = null;
        const db = fakeDb({
            AcquisitionSummary: [{ Summary: JSON.stringify(EXAMPLE_SUMMARY) }],
            DeviceInfoSummary: [{ ExternalDeviceInfo: JSON.stringify(EXAMPLE_DEVICE) }],
            Files: [{ FileType: 'PhysicalImage', Name: 'PHYSICALDRIVE1.E02', Path: 'FileSystem\\0000\\PHYSICALDRIVE1.E02', Size: 20, MD5: 'AA', SHA256: 'BB', SHA3: 'CC', LastModifiedUtc: 'x' },
                    { FileType: 'PhysicalImage', Name: 'PHYSICALDRIVE1.E01', Path: 'FileSystem\\0000\\PHYSICALDRIVE1.E01', Size: 10, MD5: 'DD', SHA256: null, SHA3: '', LastModifiedUtc: 'y' },
                    { FileType: 'Other', Name: 'report.html' }],
        });
        const r = DP.readBundle(path.join(acq, 'dptData.db'), (buf) => { opened = buf; return db; });
        ok('readBundle: db opened from an in-memory copy (Buffer)', Buffer.isBuffer(opened));
        ok('readBundle: closes the db', db.closed === true);
        ok('readBundle: app + acquisition as stored', r.app.name === 'EXAMPLE Acquirer' && r.app.acquisitionType === 'External Drive Physical Image - E01' && r.acquisition.md5Calculated === 'ABCDEF', r);
        ok('readBundle: E01 info + case', r.e01Info.examiner === 'Example Examiner' && r.e01Info.notes === null && r.case.caseName === 'example case');
        ok('readBundle: device, partition, logical drive', r.devices.length === 1 && r.devices[0].partitions[0].startingOffset === 1048576 && r.devices[0].partitions[0].logicalDrives[0].fileSystem === 'FAT32' && r.devices[0].mediaType === 'Removable Media');
        ok('readBundle: segment files only, sorted, hashes lower-case, empty → null', r.segmentFiles.length === 2 && r.segmentFiles[0].name === 'PHYSICALDRIVE1.E01' && r.segmentFiles[1].md5 === 'aa' && r.segmentFiles[0].sha256 === null && r.segmentFiles[0].sha3 === null, r.segmentFiles);
        const bad = DP.readBundle(path.join(acq, 'dptData.db'), () => fakeDb({ AcquisitionSummary: [{ Summary: '{not json' }] }));
        ok('readBundle: unreadable JSON → problem listed, no throw', bad.found && bad.problems.length >= 1 && bad.app === null);
        const nodb = DP.readBundle(path.join(acq, 'dptData.db'), () => { throw new Error('nope'); });
        ok('readBundle: open failure → problem listed', nodb.problems.some(p => /could not be opened/.test(p)));
        const cmp = DP.compareSegments(r.segmentFiles, [{ name: 'physicaldrive1.e01', sizeBytes: 10 }, { name: 'PHYSICALDRIVE1.E02', sizeBytes: 21 }]);
        ok('compareSegments: same size / size differs', cmp[0].state === 'same_size' && cmp[1].state === 'size_differs', cmp);
        ok('compareSegments: missing', DP.compareSegments(r.segmentFiles, [])[0].state === 'missing');
        const hdr = Buffer.alloc(120); hdr.write('SQLite format 3\0', 0, 'latin1'); hdr[18] = 2; hdr[19] = 2;
        const mc = DP.memoryCopy(hdr);
        ok('memoryCopy: WAL flag cleared on the copy only', mc[18] === 1 && mc[19] === 1 && hdr[18] === 2 && hdr[19] === 2);
        fs.writeFileSync(path.join(acq, 'dptData.db-wal'), 'pending');
        const wal = DP.readBundle(path.join(acq, 'dptData.db'), () => fakeDb({}));
        ok('readBundle: a -wal file beside the db is reported', wal.problems.some(p => /-wal file/.test(p)));
    }

    // ── fixtures ──
    const media = exampleMedia(600);
    const dOne = dir('one');
    const [pOne] = makeE01(dOne, 'EX-ONE', media, { chunkSize: 32768 });
    const dMulti = dir('multi');
    const multi = makeE01(dMulti, 'EX-MULTI', media, { chunkSize: 4096, chunksPerSegment: 30 });
    const dNo = dir('nohash');
    const [pNo] = makeE01(dNo, 'EX-NO', media, { md5: false, sha1: false, digest: false });
    const dBad = dir('mismatch');
    const [pBad] = makeE01(dBad, 'EX-BAD', media, { md5: 'ffffffffffffffffffffffffffffffff' });
    const dBig = dir('big');
    const [pBig] = makeE01(dBig, 'EX-BIG', exampleMedia(4000), { chunkSize: 512, compress: 'none' });
    const notE01 = path.join(dir('txt'), 'notes.E01'); fs.writeFileSync(notE01, 'just some text, not an image');
    const dGap = dir('gap');
    const gap = makeE01(dGap, 'EX-GAP', media, { chunkSize: 4096, chunksPerSegment: 25 });
    fs.unlinkSync(gap[1]);
    const before = fileMd5(multi[0]) + fileMd5(multi[multi.length - 1]);

    // ── host + worker ──
    const logs = [];
    const host = createE01Host({ utilityProcess: fakeUP, workerPath: WORKER, log: (m) => logs.push(m), idleMs: 60000 });
    {
        const r = await host.inspect(pOne);
        ok('inspect: E01 detected, header as stored', r.detected.format === 'E01' && r.image && r.image.header.caseNumber === 'EXAMPLE-0001' && r.image.mediaSizeBytes === media.length, r.error);
        ok('inspect: stored MD5 + SHA-1 reported', r.image.storedHashes.md5 && r.image.storedHashes.sha1);
        ok('inspect: header date raw + calculated', r.image.headerDates && r.image.headerDates.acquiredRaw && r.image.headerDates.acquiredRaw.ms === 1700000000000, r.image.headerDates);
        ok('inspect: no DataPilot bundle → found false', r.dataPilot && r.dataPilot.found === false);
        const m = await host.inspect(multi[0]);
        ok('inspect: segment set listed in order', m.image.segments.length === multi.length && m.image.segments.every((s, i) => s.number === i + 1), m.image && m.image.segments.length);
        const n = await host.inspect(notE01);
        ok('inspect: not an E01 → NOT_EWF with first bytes', n.image === null && n.error.code === 'NOT_EWF' && /^6a75737420736f6d/.test(n.error.signatureHex || ''), n.error);
        const g = await host.inspect(gap[0]);
        ok('inspect: missing segment named', g.image === null && g.error.code === 'MISSING_SEGMENT', g.error);
        const none = await host.inspect(path.join(ROOT, 'nope.E01'));
        ok('inspect: missing file → NO_FILE', none.error && none.error.code === 'NO_FILE', none.error);
    }
    {
        const prog = [];
        const v = await host.verify(multi[0], 'job_a', (p) => prog.push(p));
        ok('verify: Verified (MD5 + SHA-1)', v.result === 'verified' && v.computed.md5 === crypto.createHash('md5').update(media).digest('hex'), v);
        ok('verify: progress ends at total bytes', prog.length >= 1 && prog[prog.length - 1].done === media.length && prog[prog.length - 1].total === media.length, prog.slice(-2));
        const nh = await host.verify(pNo, 'job_b');
        ok('verify: no stored hash → no_stored_hash, hashes computed', nh.result === 'no_stored_hash' && nh.computed.md5 && nh.computed.sha1);
        const bad = await host.verify(pBad, 'job_c');
        ok('verify: mismatch names MD5', bad.result === 'mismatch' && bad.mismatched.join() === 'MD5' && /does not match/.test(bad.text));
    }
    {
        // cancel during a verification (batchChunks 1 → yields after every chunk)
        let sentCancel = false, cancelReply = null;
        const p = host._send('verify', { path: pBig, jobId: 'job_cancel', batchChunks: 1 }, {
            onProgress: () => { if (!sentCancel) { sentCancel = true; host.cancel('job_cancel').then(r => { cancelReply = r; }); } },
        });
        const v = await p;
        ok('cancel: result Not completed, not a verification result', v.result === 'not_completed' && /not a verification result/.test(v.text) && v.bytesRead < v.mediaSize, { r: v.result, b: v.bytesRead });
        await new Promise(r => setTimeout(r, 50));
        ok('cancel: worker acknowledged', cancelReply && cancelReply.cancelled === true, cancelReply);
        const st = await host.status();
        ok('status: no running jobs after cancel', st.running && st.jobs.length === 0, st);
    }
    {
        const st = await host.status();
        ok('no network: worker recorded 0 network attempts', st.netAttempts === 0 && host.netAttempts === 0, st);
        const after = fileMd5(multi[0]) + fileMd5(multi[multi.length - 1]);
        ok('read-only: segment files unchanged after inspect + verify', after === before);
        ok('read-only: nothing new written beside the image', fs.readdirSync(dMulti).length === multi.length, fs.readdirSync(dMulti));
    }
    {
        // a crash fails the running job with WORKER_EXIT; next request starts a fresh worker
        const p = host._send('verify', { path: pBig, jobId: 'job_crash', batchChunks: 1 }, {
            onProgress: () => { const c = children[children.length - 1]; if (!c.killed) c.kill(); },
        });
        let code = null;
        try { await p; } catch (e) { code = e.code; }
        ok('crash: running job rejected with WORKER_EXIT', code === 'WORKER_EXIT', code);
        const r = await host.inspect(pOne);
        ok('crash: next request starts a new worker', r.image && children.length === 2, children.length);
    }
    {
        // probe: every network path refused inside the worker (run last; raises the count)
        const pr = await host._send('net-probe', {}, { timeoutMs: 10000 });
        const st = await host.status();
        ok('no network: probe calls all refused and counted', pr.tried === pr.refused && pr.refused === 4 && st.netAttempts === 4, { pr, n: st.netAttempts });
    }
    host.stop();

    // ── store ──
    const sec = fakeSecurity();
    let clock = Date.UTC(2026, 0, 1);
    const store = createE01Store({ fs, path, crypto, casesDir: dir('cases'), security: () => sec, segmentExt: E.segmentExt, now: () => new Date(clock += 1000) });
    const infoOf = (p) => { const img = new E.EwfImage(p); try { return img.info(); } finally { img.close(); } };
    const dStore = dir('store-img');
    const sImg = makeE01(dStore, 'EX-STORE', media, { chunkSize: 4096, chunksPerSegment: 30 });
    {
        ok('store: bad case refused', (() => { try { store.listImages('../x'); return false; } catch (e) { return e.code === 'BAD_CASE'; } })());
        ok('store: empty case → []', store.listImages('CASE-A').length === 0);
        const doc = store.addImage('CASE-A', infoOf(sImg[0]), { label: 'Example disk', by: 'tester', machine: 'EXAMPLE-PC', appVersion: '0.0.0', dataPilot: { found: false } });
        ok('store: added with id, segments, header, who/where', /^img_[a-f0-9]{16}$/.test(doc.id) && doc.segments.length === sImg.length && doc.addedBy === 'tester' && doc.addedOn === 'EXAMPLE-PC' && doc.header.caseNumber === 'EXAMPLE-0001' && doc.dataPilot === null);
        ok('store: image path referenced, nothing copied', doc.firstSegmentPath === path.resolve(sImg[0]) && !fs.readdirSync(path.join(ROOT, 'cases', 'CASE-A', 'ComputerParser', 'images', doc.id)).some(n => /\.E\d\d$/i.test(n)));
        let dup = null; try { store.addImage('CASE-A', infoOf(sImg[0]), {}); } catch (e) { dup = e; }
        ok('store: same image twice → DUPLICATE with the existing id', dup && dup.code === 'DUPLICATE' && dup.imageId === doc.id);
        ok('store: listed', store.listImages('CASE-A').map(x => x.id).join() === doc.id);
        ok('store: unchanged segments → recheck ok', store.recheck(doc).ok === true, store.recheck(doc));
        // segment changes (on a copy of the doc pointing at the same files)
        const lastSeg = sImg[sImg.length - 1];
        const lastName = path.basename(lastSeg);
        const was = fs.statSync(lastSeg).size;
        const fakeStat = (p) => { const st = fs.statSync(p); return path.basename(p) === lastName ? { size: st.size + 10, mtime: st.mtime } : st; };
        const rc = store.recheck(doc, fakeStat);
        const L = path.extname(lastName).slice(1).toUpperCase();
        ok('store: size change worded exactly', !rc.ok && rc.changes[0].kind === 'size' && rc.changes[0].text === 'Segment ' + L + ' changed size since it was added (was ' + was + ' bytes, now ' + (was + 10) + ').', rc.changes);
        const rcM = store.recheck(doc, (p) => { if (path.basename(p) === lastName) throw new Error('ENOENT'); return fs.statSync(p); });
        ok('store: missing segment named', rcM.changes.some(c => c.kind === 'missing' && c.segment === lastName));
        const nextName = 'EX-STORE.' + E.segmentExt(sImg.length + 1);
        const rcA = store.recheck(doc, (p) => path.basename(p) === nextName ? { size: 5, mtime: new Date() } : fs.statSync(p));
        ok('store: a segment added later is noticed', rcA.changes.some(c => c.kind === 'added' && c.segment === nextName));
        const rcT = store.recheck(doc, (p) => { const st = fs.statSync(p); return path.basename(p) === lastName ? { size: st.size, mtime: new Date(0) } : st; });
        ok('store: modified time change reported', rcT.changes.some(c => c.kind === 'modified'));

        const v1 = store.addVerification('CASE-A', doc.id, { result: 'verified', text: 'x', startedAt: '2026-01-01T00:00:01Z', endedAt: '2026-01-01T00:00:02Z' }, { by: 'tester', machine: 'EXAMPLE-PC', appVersion: '0.0.0', jobId: 'j1' });
        const v2 = store.addVerification('CASE-A', doc.id, { result: 'not_completed', text: 'y', startedAt: '2026-01-01T00:00:03Z', endedAt: '2026-01-01T00:00:04Z' }, { by: 'tester' });
        const vs = store.verifications('CASE-A', doc.id);
        ok('store: verification records kept, oldest first', vs.length === 2 && vs[0].id === v1.id && vs[1].id === v2.id && vs[0].machine === 'EXAMPLE-PC' && vs[0].jobId === 'j1');
        const vfile = path.join(ROOT, 'cases', 'CASE-A', 'ComputerParser', 'images', doc.id, 'verifications', v1.id + '.json');
        let wx = null; try { fs.writeFileSync(vfile, 'x', { flag: 'wx' }); } catch (e) { wx = e.code; }
        ok('store: verification written once (exists → wx refuses)', wx === 'EEXIST');
        ok('store: verification for unknown image refused', (() => { try { store.addVerification('CASE-A', 'img_0000000000000000', {}, {}); return false; } catch (e) { return e.code === 'NO_IMAGE'; } })());

        // encryption + lock
        sec.enabled = true;
        const enc = store.addImage('CASE-B', infoOf(pOne), { by: 'tester' });
        const raw = fs.readFileSync(path.join(ROOT, 'cases', 'CASE-B', 'ComputerParser', 'images', enc.id, 'image.json'));
        ok('store: under Field Security the record is encrypted (VIPENC)', raw.slice(0, 6).toString() === 'VIPENC' && raw.indexOf('EXAMPLE-0001') === -1);
        ok('store: encrypted record reads back', store.getImage('CASE-B', enc.id).header.caseNumber === 'EXAMPLE-0001');
        sec.unlocked = false;
        ok('store: locked vault refuses list', (() => { try { store.listImages('CASE-B'); return false; } catch (e) { return e.code === 'LOCKED'; } })());
        sec.unlocked = true; sec.enabled = false;

        const rm = store.removeImage('CASE-A', doc.id, 'tester');
        ok('store: remove marks removed (who/when), image files untouched', rm.removedAt && rm.removedBy === 'tester' && fs.existsSync(sImg[0]));
        ok('store: removed image hidden from list, kept with includeRemoved', store.listImages('CASE-A').length === 0 && store.listImages('CASE-A', { includeRemoved: true }).length === 1);
        ok('store: verifications kept after remove', store.verifications('CASE-A', doc.id).length === 2);
        const again = store.addImage('CASE-A', infoOf(sImg[0]), { by: 'tester' });
        ok('store: can add again after remove (new id)', again.id !== doc.id);
    }

    // ── IPC (fake ipcMain, real host + worker, real store) ──
    {
        const handlers = {};
        const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
        const audits = [], sent = [];
        const win = { isDestroyed: () => false, webContents: { send: (ch, p) => sent.push({ ch, p }) } };
        const host2 = createE01Host({ utilityProcess: fakeUP, workerPath: WORKER, idleMs: 60000 });
        const store2 = createE01Store({ fs, path, crypto, casesDir: dir('cases2'), security: null, segmentExt: E.segmentExt });
        registerE01Ipc(ipcMain, { host: host2, store: store2, fs, path, dialog: null, getWindow: () => win, audit: (ev, d) => audits.push({ ev, d }),
            user: () => 'tester', machine: () => 'EXAMPLE-PC', appVersion: () => '0.0.0', casesDir: () => path.join(ROOT, 'cases2') });
        const call = (ch, a) => handlers[ch]({}, a);
        const ins = await call('e01-inspect', { path: multi[0] });
        ok('ipc inspect: ok + result', ins.ok && ins.result.image && ins.net === 0);
        const badCase = await call('e01-add', { caseNumber: '', path: multi[0] });
        ok('ipc add: no case → BAD_CASE', !badCase.ok && badCase.code === 'BAD_CASE');
        const notImg = await call('e01-add', { caseNumber: 'CASE-I', path: notE01 });
        ok('ipc add: not an image → NOT_EWF, nothing recorded', !notImg.ok && notImg.code === 'NOT_EWF' && store2.listImages('CASE-I').length === 0);
        const add = await call('e01-add', { caseNumber: 'CASE-I', path: multi[0], label: 'Example' });
        ok('ipc add: recorded + audited (no contents)', add.ok && audits.some(a => a.ev === 'E01_IMAGE_ADDED' && a.d.imageId === add.image.id && a.d.segments === multi.length));
        const dupe = await call('e01-add', { caseNumber: 'CASE-I', path: multi[0] });
        ok('ipc add: duplicate refused with id', !dupe.ok && dupe.code === 'DUPLICATE' && dupe.imageId === add.image.id);
        const open = await call('e01-open', { caseNumber: 'CASE-I', imageId: add.image.id });
        ok('ipc open: re-check ok + audited', open.ok && open.check.ok && audits.some(a => a.ev === 'E01_IMAGE_OPENED') && !audits.some(a => a.ev === 'E01_IMAGE_CHANGED'));
        const done = new Promise(res => { const t = setInterval(() => { const d = sent.find(s => s.ch === 'e01-verify-done'); if (d) { clearInterval(t); res(d.p); } }, 20); });
        const vr = await call('e01-verify', { caseNumber: 'CASE-I', imageId: add.image.id });
        const busy = await call('e01-verify', { caseNumber: 'CASE-I', imageId: add.image.id });
        ok('ipc verify: job id; second start while running → BUSY', vr.ok && vr.jobId && !busy.ok && busy.code === 'BUSY');
        const jobs = await call('e01-jobs');
        ok('ipc jobs: running job listed', jobs.jobs.some(j => j.jobId === vr.jobId));
        const dn = await done;
        ok('ipc verify: done event with saved record', dn.saved && dn.record.result === 'verified' && /^ver_/.test(dn.record.id) && dn.record.by === 'tester' && dn.record.machine === 'EXAMPLE-PC');
        ok('ipc verify: progress events sent', sent.some(s => s.ch === 'e01-progress' && s.p.jobId === vr.jobId));
        ok('ipc verify: started + result audited', audits.some(a => a.ev === 'E01_VERIFY_STARTED' && a.d.jobId === vr.jobId) && audits.some(a => a.ev === 'E01_VERIFY_RESULT' && a.d.result === 'verified' && a.d.recordSaved));
        const vlist = await call('e01-verifications', { caseNumber: 'CASE-I', imageId: add.image.id });
        ok('ipc verifications: one record', vlist.ok && vlist.verifications.length === 1);
        const env = await call('e01-env', {});
        ok('ipc env: machine, free space, network attempts', env.runsOn === 'EXAMPLE-PC' && (env.freeBytes === null || env.freeBytes > 0) && env.netAttempts === 0, env);
        const nc = await call('e01-verify-cancel', { jobId: 'job_none' });
        ok('ipc cancel: unknown job → NO_JOB', !nc.ok && nc.code === 'NO_JOB');
        const rm = await call('e01-remove', { caseNumber: 'CASE-I', imageId: add.image.id });
        ok('ipc remove: marked + audited', rm.ok && rm.image.removedAt && audits.some(a => a.ev === 'E01_IMAGE_REMOVED'));
        const se = await call('e01-set-enabled', true);
        ok('ipc set-enabled: audited', se.ok && audits.some(a => a.ev === 'E01_SETTING_CHANGED' && a.d.enabled === true));
        ok('ipc audit: no audit entry carries header text or hashes of content', !JSON.stringify(audits).includes('EXAMPLE-0001'));
        host2.stop();
    }

    for (const c of children) try { c.kill(); } catch (_) {}
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); for (const c of children) try { c.kill(); } catch (_) {} process.exit(1); });
