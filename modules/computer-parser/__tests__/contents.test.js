/**
 * Computer Parser — "What's on this drive" (contents.js): kinds, counts,
 * deleted, years, Recycle Bin / Trash, clues, folders, and the flat list.
 * Synthetic index rows only (the real schema from e01-index.js).
 *
 *   node modules/computer-parser/__tests__/contents.test.js
 *
 * better-sqlite3 is built for Electron's ABI, so under plain node this file
 * re-runs itself with ELECTRON_RUN_AS_NODE=1.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..', '..');
let Database;
try {
    Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    new Database(':memory:').close();
} catch (e) {
    if (!process.versions.electron) {
        const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
        const r = cp.spawnSync(exe, [__filename], { env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'inherit' });
        process.exit(r.status == null ? 2 : r.status);
    }
    throw e;
}

const C = require('../contents');
const idx = require('../e01-index');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra).slice(0, 500) : ''); }
}
const U = (y, mo, d) => Date.UTC(y, mo - 1, d, 12, 0, 0);

// ─── helpers ────────────────────────────────────────────────────────────
ok(C.catOf('DOCX', null) === 'documents' && C.catOf('pdf', 'PDF document') === 'pdf' && C.catOf('jpg', 'PNG image') === 'pictures', 'catOf by extension (case-insensitive)');
ok(C.catOf('txt', 'JPEG image') === 'documents', 'catOf: a known extension wins over the signature');
ok(C.catOf(null, 'JPEG image') === 'pictures' && C.catOf('xyz', 'PDF document') === 'pdf', 'catOf: signature only when the extension is missing or unknown');
ok(C.catOf(null, null) === 'other' && C.catOf('xyz', 'Something else') === 'other', 'catOf: other');
ok(C.catOf('m4a', 'MP4 media') === 'audio' && C.catOf(null, 'MP4 media') === 'videos', 'catOf: m4a audio by name; bare MP4 by content');
ok(C.basisOf('jpg', null) === 'name' && C.basisOf(null, 'JPEG image') === 'content' && C.basisOf('xyz', null) === null, 'basisOf');
ok(C.isTrash('\\$RECYCLE.BIN\\S-1-5-21\\$RABC.jpg') === 1 && C.isTrash('\\.Trashes\\501\\a.png') === 1 && C.isTrash('\\.Trash-1000\\files\\x') === 1 && C.isTrash('\\RECYCLER\\x') === 1, 'isTrash: Windows, macOS, Linux, old Windows');
ok(C.isTrash('\\My recycle.bin notes\\x') === 0 && C.isTrash('\\Docs\\trash.txt') === 0 && C.isTrash(null) === 0, 'isTrash: only whole folder names');
ok(C.CATS.length === 14 && C.CATS[C.CATS.length - 1] === 'other' && C.PERSONAL.every(k => C.CATS.includes(k)), 'CATS / PERSONAL');

// ─── synthetic index ────────────────────────────────────────────────────
const db = new Database(':memory:');
idx.createSchema(db);
let nextId = 1;
const ins = db.prepare(`INSERT INTO entries (id, vol, key, parent, name, name_lc, ext, is_dir, is_stream, is_virtual, kind, size, allocated, modified, created, path, hash_state, sig, sig_match)
    VALUES (@id, @vol, @key, @parent, @name, @name_lc, @ext, @is_dir, @is_stream, @is_virtual, @kind, @size, @allocated, @modified, @created, @path, @hash_state, @sig, @sig_match)`);
function add(o) {
    const id = nextId++;
    const name = o.name || '';
    const r = Object.assign({ id, vol: 1, key: 'k' + id, parent: null, name, name_lc: name.toLowerCase(), ext: o.isDir ? null : (/\.([^.]+)$/.exec(name) || [])[1] || null,
        is_dir: 0, is_stream: 0, is_virtual: 0, kind: null, size: 0, allocated: 1, modified: null, created: null, path: '', hash_state: null, sig: null, sig_match: null }, o);
    delete r.isDir;
    if (r.ext) r.ext = r.ext.toLowerCase();
    ins.run(r);
    return id;
}
const dir = (parent, name, ppath, vol) => add({ vol: vol || 1, parent, name, is_dir: 1, isDir: true, path: ppath + '\\' + name });
const file = (parent, ppath, name, o) => add(Object.assign({ parent, name, path: ppath + '\\' + name }, o || {}));

const R1 = add({ name: '', is_dir: 1, isDir: true, kind: 'root', path: '' });
const DOCS = dir(R1, 'Docs', '');
const PICS = dir(R1, 'DCIM', '');
const BIN = dir(R1, '$RECYCLE.BIN', '');
dir(R1, '.Spotlight-V100', '');
dir(R1, 'System Volume Information', '');
file(DOCS, '\\Docs', 'letter.docx', { size: 1000, modified: U(2024, 3, 1), created: U(2024, 2, 1), hash_state: 'complete', sig: 'ZIP archive (also Office and many app files)', sig_match: 1 });
file(DOCS, '\\Docs', 'Budget.XLSX', { size: 2000, modified: U(2025, 1, 5), hash_state: 'complete' });
file(DOCS, '\\Docs', 'old_report.pdf', { size: 3000, allocated: 0, modified: U(2019, 6, 1), hash_state: 'recovered' });
file(DOCS, '\\Docs', 'notes.txt', { size: 10, modified: U(2025, 7, 1), hash_state: 'complete', sig: 'JPEG image', sig_match: 0 });
file(DOCS, '\\Docs', '._letter.docx', { size: 4096, modified: U(2025, 7, 1) });
file(PICS, '\\DCIM', 'IMG_0001.JPG', { size: 50000, modified: U(2025, 7, 2), hash_state: 'complete', sig: 'JPEG image', sig_match: 1 });
file(PICS, '\\DCIM', 'IMG_0002.jpg', { size: 60000, allocated: 0, modified: U(2025, 7, 3) });
file(PICS, '\\DCIM', 'NOEXT', { size: 7000, modified: U(2025, 7, 4), hash_state: 'complete', sig: 'PNG image' });
file(PICS, '\\DCIM', 'clip.MOV', { size: 900000, modified: null });
file(BIN, '\\$RECYCLE.BIN', '$RAB12.jpg', { size: 5000, modified: U(2025, 8, 1) });
file(BIN, '\\$RECYCLE.BIN', '$IAB12.jpg', { size: 100, allocated: 0, modified: U(2025, 8, 1) });
file(R1, '', 'setup.exe', { size: 123456, modified: U(2020, 1, 1) });
file(R1, '', 'backup.e01', { size: 1e6, modified: U(2021, 1, 1) });
// not files: a stream, a virtual chunk, a folder
add({ parent: DOCS, name: 'letter.docx:Zone.Identifier', is_stream: 1, size: 26, path: '\\Docs\\letter.docx:Zone.Identifier' });
add({ parent: R1, name: 'Unallocated space', is_virtual: 1, is_dir: 1, isDir: true, kind: 'unalloc', path: '\\Unallocated space' });
add({ parent: R1, name: 'chunk 0', is_virtual: 1, kind: 'unalloc-chunk', size: 1e6, path: '\\Unallocated space\\chunk 0' });
// second partition (FAT, Linux trash folder at the top)
const R2 = add({ vol: 2, name: '', is_dir: 1, isDir: true, kind: 'root', path: '' });
const LT = dir(R2, '.Trash-1000', '', 2);
add({ vol: 2, parent: LT, name: 'gone.odt', path: '\\.Trash-1000\\gone.odt', size: 77, modified: U(2023, 1, 1) });
dir(R2, 'Android', '', 2);

// ─── summarize ──────────────────────────────────────────────────────────
C.fillColumns(db); // rows written by hand: fill cat / noise / trash / fit as the writer would
const S = C.summarize(db);
const cat = (k) => S.cats.find(c => c.cat === k);
ok(S.files === 14, 'files: no folders, streams or virtual entries', S.files);
ok(S.deleted === 3, 'deleted', S.deleted);
ok(S.bytes === 1000 + 2000 + 3000 + 10 + 4096 + 50000 + 60000 + 7000 + 900000 + 5000 + 100 + 123456 + 1e6 + 77, 'bytes', S.bytes);
ok(S.mismatch === 1 && S.noTime === 1 && S.hashed === 6, 'mismatch / noTime / hashed', { m: S.mismatch, t: S.noTime, h: S.hashed });
ok(S.cats.map(c => c.cat).join() === C.CATS.join(), 'cats in fixed order, zeros included');
ok(cat('documents').n === 4 && cat('documents').del === 0, 'documents: docx, txt (by name, even with a JPEG signature), ._ file, gone.odt', cat('documents'));
ok(cat('spreadsheets').n === 1 && cat('pdf').n === 1 && cat('pdf').del === 1, 'xlsx upper-case; pdf deleted');
ok(cat('pictures').n === 5 && cat('pictures').del === 2, 'pictures: 2 jpg + NOEXT by content + 2 in the bin', cat('pictures'));
ok(cat('videos').n === 1 && cat('videos').oldest === null, 'videos: MOV, no time');
ok(cat('programs').n === 1 && cat('containers').n === 1 && cat('audio').n === 0, 'programs / containers / audio 0');
ok(cat('documents').oldest === U(2023, 1, 1) && cat('documents').newest === U(2025, 7, 1), 'oldest / newest');
ok(JSON.stringify(S.years.map(r => [r.y, r.n])) === JSON.stringify([[2019, 1], [2020, 1], [2021, 1], [2023, 1], [2024, 1], [2025, 8]]), 'years', S.years);
ok(S.years.find(r => r.y === 2025).del === 2, 'years: deleted per year');
ok(S.trash.n === 3 && S.trash.del === 1 && S.trash.bytes === 5177, 'trash: $RECYCLE.BIN + .Trash-1000', S.trash);
const ck = S.clues.map(c => c.key);
ok(ck.includes('mac') && ck.includes('windows') && ck.includes('linux') && ck.includes('android') && ck.includes('camera') && !ck.includes('windows-os'), 'clues', S.clues);
ok(S.clues.find(c => c.key === 'mac').names.join() === '.Spotlight-V100' && S.clues.find(c => c.key === 'windows').names.length === 2, 'clue names as stored');
ok(S.appleDouble === 1, 'AppleDouble "._" files');
ok(S.topFolders[0].id === DOCS && S.topFolders[0].n === 5 && S.topFolders[0].path === '\\Docs', 'top folder: Docs (5 personal files)', S.topFolders[0]);
ok(S.topFolders.some(f => f.id === PICS && f.n === 4 && f.del === 1 && f.parent === R1) && !S.topFolders.some(f => f.id === R1 && f.n > 1), 'DCIM counted; at the root only the container counts (not the program)', S.topFolders);

// ─── list ───────────────────────────────────────────────────────────────
const names = (r) => r.rows.map(x => x.name).join();
let L = C.list(db, { cat: 'pictures' });
ok(L.total === 5 && L.rows.length === 5, 'list pictures', L.total);
ok(names(L) === '$IAB12.jpg,$RAB12.jpg,IMG_0001.JPG,IMG_0002.jpg,NOEXT', 'default order: by path', names(L));
const noext = L.rows.find(x => x.name === 'NOEXT');
ok(noext.cat === 'pictures' && noext.catBy === 'content' && L.rows[0].catBy === 'name', 'catBy per row');
ok(L.rows[0].inTrash === true && L.rows[2].inTrash === false, 'inTrash per row');
ok(L.rows[2].id != null && L.rows[2].vol === 1 && L.rows[2].path === '\\DCIM\\IMG_0001.JPG' && L.rows[3].allocated === false, 'rows shaped like the File system rows', L.rows[3]);
L = C.list(db, { cat: 'pictures', only: 'deleted' });
ok(names(L) === '$IAB12.jpg,IMG_0002.jpg', 'deleted only', names(L));
L = C.list(db, { cat: 'pictures', only: 'present' });
ok(L.total === 3, 'in use only');
L = C.list(db, { cat: 'all', only: 'trash' });
ok(L.total === 3 && L.rows.every(x => x.inTrash), 'trash across kinds');
L = C.list(db, { cat: 'all', only: 'mismatch' });
ok(names(L) === 'notes.txt', 'mismatch');
L = C.list(db, { cat: 'all', year: 2025, sort: 'size', desc: true });
ok(L.total === 8 && L.rows[0].name === 'IMG_0002.jpg', 'year 2025, biggest first', names(L));
L = C.list(db, { cat: 'all', sort: 'modified', desc: true });
ok(L.rows[L.rows.length - 1].name === 'clip.MOV', 'no time sorts last');
L = C.list(db, { cat: 'all', q: 'IMG_' });
ok(L.total === 2, 'name contains; "_" is literal', names(L));
L = C.list(db, { cat: 'all', q: '%' });
ok(L.total === 0, '"%" is literal');
L = C.list(db, { cat: 'all', limit: 4, offset: 0 });
const L2 = C.list(db, { cat: 'all', limit: 4, offset: 4 });
ok(L.total === 14 && L.rows.length === 4 && L2.rows.length === 4 && !L2.rows.some(x => L.rows.some(y => y.id === x.id)), 'paging');
ok(C.list(db, { cat: 'all', limit: 9999 }).rows.length === 14 && C.list(db, { cat: 'nope' }).total === 0, 'limit capped; unknown kind → nothing');
ok(C.list(db, { cat: 'documents', sort: 'name; DROP TABLE entries' }).total === 4 && db.prepare('SELECT COUNT(*) FROM entries').pluck().get() > 0, 'unknown sort falls back to path');
ok(C.list(db, { cat: 'all', only: 'weird' }).total === 14, 'unknown "only" → all');

// ─── live / deleted split, set-aside records, content check ─────────────
ok(S.live === 11 && S.liveBytes + S.delBytes === S.bytes && S.delBytes === 3000 + 60000 + 100, 'live / liveBytes / delBytes', { l: S.live, d: S.delBytes });
ok(S.noise.n === 0 && S.orphans === 0 && S.volBytes === 0, 'no volumes rows: nothing set aside by size; no orphans', S.noise);
ok(cat('pictures').live === 3 && cat('pictures').liveBytes === 50000 + 7000 + 5000 && cat('pictures').delBytes === 60100, 'per kind live / deleted bytes', cat('pictures'));
ok(cat('pdf').delNoFit === 1 && cat('pdf').delFits === 0 && cat('pictures').delNoFit === 0, 'deleted PDF read with no PDF start → does not start like; never-read files are not counted', cat('pdf'));
ok(cat('documents').liveOldest === U(2023, 1, 1) && cat('pdf').delOldest === U(2019, 6, 1) && cat('pdf').liveOldest === null, 'oldest / newest per section');
ok(C.isNoise(1, '\x01\x02', 9e12, 10, 9e15, 0) === 0, 'isNoise: never for files in use');
ok(C.isNoise(0, 'A\x07B.TXT', 1, 1e9, null, 9e15) === 1 && C.isNoise(0, 'ok.txt', 2e9, 1e9, null, 9e15) === 1 && C.isNoise(0, 'ok.txt', 1, 1e9, 2e12, 1e12) === 1, 'isNoise: control chars / bigger than the partition / after today');
ok(C.isNoise(0, 'Café Ünïcode.txt', 5, 1e9, 1e12, 2e12) === 0 && C.isNoise(0, 'x', 5, 0, null, 1) === 0, 'isNoise: accented names are fine; unknown partition size skips that test');
ok(C.startsLike('pdf', 'PDF document', 10, 'recovered') === true && C.startsLike('png', null, 5000, 'partial') === false, 'startsLike: fits / does not');
ok(C.startsLike('png', null, 5000, 'none') === null && C.startsLike('png', null, 5000, null) === null && C.startsLike('cshtml', 'ZIP archive (also Office and many app files)', 5000, 'recovered') === null, 'startsLike: not read, or nothing to compare → null');

const db3 = new Database(':memory:');
idx.createSchema(db3);
db3.prepare("INSERT INTO volumes (vol, label, start_offset, length) VALUES (1, 'USB', 0, 1000000)").run();
const ins3 = db3.prepare(`INSERT INTO entries (id, vol, key, parent, name, name_lc, ext, size, allocated, orphan, modified, path, hash_state, sig, is_dir, is_virtual, kind)
    VALUES (@id, 1, @key, @parent, @name, @name_lc, @ext, @size, @allocated, @orphan, @modified, @path, @hash_state, @sig, @is_dir, @is_virtual, @kind)`);
let n3 = 1;
const f3 = (o) => { const id = n3++; const name = o.name; ins3.run(Object.assign({ id, key: 'k' + id, parent: 1, name, name_lc: name.toLowerCase(), ext: (/\.([^.]+)$/.exec(name) || [])[1] || null,
    size: 100, allocated: 0, orphan: 0, modified: U(2024, 1, 1), path: '\\' + name, hash_state: null, sig: null, is_dir: 0, is_virtual: 0, kind: null }, o)); return id; };
f3({ name: '', is_dir: 1, kind: 'root', allocated: 1, path: '', parent: null });
f3({ name: idx.ORPHANS_NAME, is_dir: 1, is_virtual: 1, kind: 'orphans', allocated: 1 });
f3({ name: 'live.pdf', allocated: 1, size: 5000, hash_state: 'complete', sig: 'PDF document' });
f3({ name: 'gone.pdf', size: 4000, hash_state: 'recovered', sig: 'PDF document' });
f3({ name: 'gone.png', size: 3000, hash_state: 'partial', sig: null, orphan: 1, path: '\\' + idx.ORPHANS_NAME + '\\gone.png' });
f3({ name: 'deep.jpg', size: 10, path: '\\' + idx.ORPHANS_NAME + '\\_OLD\\deep.jpg' });
f3({ name: '\x01\x7f\x10.PDF', size: 10 });
f3({ name: 'HUGE.PDF', size: 5e9 });
f3({ name: 'FUTURE.PDF', modified: Date.now() + 400 * 86400000 });
f3({ name: 'tomorrow.pdf', modified: Date.now() + 86400000 });
C.fillColumns(db3);
const S3 = C.summarize(db3);
const cat3 = (k) => S3.cats.find(c => c.cat === k);
ok(S3.files === 5 && S3.live === 1 && S3.deleted === 4, 'set-aside records are left out of every count', { f: S3.files, d: S3.deleted });
ok(S3.noise.n === 3 && S3.noise.bytes === 10 + 5e9 + 100, 'noise: count and bytes', S3.noise);
ok(S3.volBytes === 1000000 && S3.orphans === 2, 'partition size; orphans (flag or under the orphans folder)', { v: S3.volBytes, o: S3.orphans });
ok(cat3('pdf').n === 3 && cat3('pdf').delFits === 1 && cat3('pdf').delNoFit === 0, 'pdf: one deleted still starts like a PDF; tomorrow.pdf (within the 2-day margin) not read', cat3('pdf'));
ok(cat3('pictures').delNoFit === 1 && cat3('pictures').delFits === 0, 'png read with no PNG start', cat3('pictures'));
ok(!S3.years.some(r => r.y > new Date().getUTCFullYear() + 1), 'years leave out the set-aside dates', S3.years);
let L3 = C.list(db3, { only: 'noise' });
ok(L3.total === 3 && L3.rows.every(r => r.setAside === true), 'only=noise lists the set-aside records', L3.rows.map(r => r.name));
ok(C.list(db3, { cat: 'pdf' }).total === 3 && C.list(db3, {}).total === 5, 'other lists leave them out');
L3 = C.list(db3, { only: 'del-fits' });
ok(L3.total === 1 && L3.rows[0].name === 'gone.pdf' && L3.rows[0].startsLike === true && L3.rows[0].startsAs === 'PDF document', 'del-fits + row startsLike / startsAs');
L3 = C.list(db3, { only: 'del-nofit' });
ok(L3.total === 1 && L3.rows[0].name === 'gone.png' && L3.rows[0].startsLike === false && L3.rows[0].startsAs === null, 'del-nofit');
const live3 = C.list(db3, { only: 'present' }).rows[0];
ok(live3.name === 'live.pdf' && !('startsLike' in live3), 'no content check on files in use (their content is not a question)');
ok(C.ONLY.includes('noise') && C.ONLY.includes('del-fits') && C.ONLY.includes('del-nofit'), 'ONLY exported');
db3.close();

// ─── large drives: whole-index passes go in id ranges; a search's later pages reuse its first count ───
{
    const d4 = new Database(':memory:');
    idx.createSchema(d4);
    const i4 = d4.prepare(`INSERT INTO entries (id, vol, key, parent, name, name_lc, ext, is_dir, is_stream, is_virtual, kind, size, allocated, modified, path, hash_state, sig)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`);
    i4.run(1, 'r', null, '', '', null, 1, 'root', 0, 1, null, '', null, null);
    i4.run(2, 'p', 1, 'Pictures', 'pictures', null, 1, null, 0, 1, null, '\\Pictures', null, null);
    const S = C.SPAN;
    // files spread over four id ranges (ids are not dense on a real index either)
    const ids = [10, S - 1, S, S + 1, 2 * S + 5, 3 * S + 9];
    ids.forEach((id, i) => i4.run(id, 'f' + id, 2, `photo_${i}.jpg`, `photo_${i}.jpg`, 'jpg', 0, null, 100 * (i + 1), i % 2, Date.UTC(2015 + i, 0, 2), `\\Pictures\\photo_${i}.jpg`, i % 2 ? 'complete' : 'recovered', 'JPEG image'));
    C.fillColumns(d4);
    const steps = [];
    const it = C.summarizeSteps(d4);
    let st;
    for (st = it.next(); !st.done; st = it.next()) steps.push(st.value);
    const S4 = st.value;
    ok(steps.length === 4 && steps[3].done === 3 * S + 9, 'summary: one step per id range', steps.map(s => s.done));
    const pic = S4.cats.find(c => c.cat === 'pictures');
    ok(S4.files === 6 && pic.n === 6 && pic.del === 3 && pic.bytes === 2100 && pic.oldest === Date.UTC(2015, 0, 2) && pic.newest === Date.UTC(2020, 0, 2), 'summary: ranges merged', pic);
    ok(S4.topFolders.length === 1 && S4.topFolders[0].n === 6 && S4.topFolders[0].del === 3 && S4.topFolders[0].path === '\\Pictures', 'top folders: counts merged across ranges', S4.topFolders);
    ok(JSON.stringify(C.summarize(d4)) === JSON.stringify(S4), 'summarize = the stepped pass run through');
    // a search (scan by id ranges, sorted here) = the same list SQLite would give
    const L1 = C.list(d4, { q: 'photo', sort: 'size', desc: true, limit: 2 });
    ok(L1.total === 6 && L1.rows.map(r => r.name).join() === 'photo_5.jpg,photo_4.jpg' && L1.hint && L1.hint.ids.length === 6, 'search: total + order + hint', L1.rows.map(r => r.name));
    const L2 = C.list(d4, { q: 'photo', sort: 'size', desc: true, limit: 2, offset: 2 }, L1.hint);
    ok(L2.total === 6 && L2.rows.map(r => r.name).join() === 'photo_3.jpg,photo_2.jpg', 'search: next page from the hint', L2.rows.map(r => r.name));
    let ranAgain = false;
    const it2 = C.listSteps(d4, { q: 'photo', sort: 'size', desc: true, limit: 2, offset: 4 }, L1.hint);
    for (let s = it2.next(); !s.done; s = it2.next()) ranAgain = true;
    ok(!ranAgain, 'search: a page from the hint needs no pass');
    const L3 = C.list(d4, { q: 'photo', sort: 'path', limit: 3 });
    ok(L3.rows.map(r => r.name).join() === 'photo_0.jpg,photo_1.jpg,photo_2.jpg', 'search by path order');
    const Ly = C.list(d4, { year: 2017 });
    ok(Ly.total === 1 && Ly.rows[0].name === 'photo_2.jpg', 'year list (scan)', Ly.rows.map(r => r.name));
    const Lm = C.list(d4, { sort: 'modified', limit: 6 });
    ok(Lm.rows.map(r => r.name).join() === 'photo_0.jpg,photo_1.jpg,photo_2.jpg,photo_3.jpg,photo_4.jpg,photo_5.jpg', 'sort by modified (scan)');
    d4.close();
}

// ─── empty index ────────────────────────────────────────────────────────
const db2 = new Database(':memory:');
idx.createSchema(db2);
const S2 = C.summarize(db2);
ok(S2.files === 0 && S2.deleted === 0 && S2.bytes === 0 && S2.cats.every(c => c.n === 0) && !S2.years.length && S2.trash.n === 0 && !S2.clues.length && !S2.topFolders.length, 'empty index: zeros, no errors');
ok(C.list(db2, { cat: 'all' }).total === 0, 'empty list');

// ─── wiring (static) ────────────────────────────────────────────────────
const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
ok(/contents-\(summary\|list\)/.test(src('e01-host.js')), 'host passes contents-summary / contents-list to the worker');
ok(/'contents-summary'/.test(src('e01-worker.js')) && /'contents-list'/.test(src('e01-worker.js')), 'worker ops');
ok(/'e01-contents-summary'/.test(src('e01-ipc.js')) && /'e01-contents-list'/.test(src('e01-ipc.js')), 'IPC channels');
ok(/contentsSummary\(\)/.test(src('e01-session.js')) && /contentsList\(o\)/.test(src('e01-session.js')), 'session methods');

db.close(); db2.close();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
