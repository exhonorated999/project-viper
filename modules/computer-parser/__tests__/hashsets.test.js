/**
 * Computer Parser — hash-set library (hashsets.js).
 *
 *   node modules/computer-parser/__tests__/hashsets.test.js
 *
 * Example data only: every hash here is computed from made-up strings in this
 * file. No real hash set, NSRL file or real hash is used. better-sqlite3 is
 * built for Electron's ABI, so under plain node this file re-runs itself with
 * ELECTRON_RUN_AS_NODE=1.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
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

const { createLibrary, MediaScanner, vicsItem, headInfo } = require('../hashsets');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'viper-hashsets-'));
const H = (algo, s) => crypto.createHash(algo).update(s).digest('hex');
const md5 = (s) => H('md5', s), sha1 = (s) => H('sha1', s), sha256 = (s) => H('sha256', s);
const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code || 'ERR'; } };
const write = (name, text) => { const p = path.join(TMP, name); fs.writeFileSync(p, text); return p; };

// example "files" — harmless strings
const A = 'example file A', B = 'example file B', C = 'example file C', D = 'example file D', K = 'example known software file';

(async () => {
    // ── scanner on its own, fed in 1-character pieces ──
    {
        const text = JSON.stringify({ a: { Media: 'not a list' }, value: [{ Name: 'x', media: [{ MD5: '1' }, { MD5: '2', Note: 'brace { and "quote" ]' }], Other: [{ MD5: '3' }] }] });
        const got = [];
        const sc = new MediaScanner((t) => got.push(JSON.parse(t).MD5));
        for (const ch of text) sc.feed(ch);
        ok(JSON.stringify(got) === '["1","2"]', 'scanner finds only objects in "Media" lists, across piece boundaries', got);
        const sc2 = new MediaScanner(() => {});
        ok(sc2.feed('  hello') === false, 'scanner: not JSON');
        ok(new MediaScanner(() => {}).feed('\uFEFF{"Media":[]}') === true, 'scanner: BOM ok');
    }
    {
        const it = vicsItem({ mediaid: 7, CATEGORY: 0, md5: md5(A).toUpperCase(), Sha1: 'nothex', PhotoDNA: 'QUJD' });
        ok(it.md5 && it.md5.toString('hex') === md5(A) && it.sha1 === null, 'vicsItem: case-insensitive keys, hex checked');
        ok(it.category === '0' && it.mediaId === '7', 'vicsItem: category kept as stored (text)', it);
        ok(it.alt === JSON.stringify({ PhotoDNA: 'QUJD' }), 'vicsItem: alternative hash stored as found', it.alt);
        const it2 = vicsItem({ MediaID: 8, Category: null, MediaFiles: [{ FileName: 'x' }, { SHA1: sha1(B) }] });
        ok(it2.sha1 && it2.sha1.toString('hex') === sha1(B) && it2.category === null, 'vicsItem: falls back to MediaFiles hashes; null category stays null');
        const hi = headInfo('{"odata.metadata":"http://github.com/ICMEC/ProjectVic/DataModels/1.3.xml/$metadata#Cases","value":[{"SourceApplicationName":"Example app","Media":[{"MD5":"x"}]}]}');
        ok(hi['odata.metadata'] && hi.SourceApplicationName === 'Example app' && !('MD5' in hi), 'headInfo: set info before Media', hi);
    }

    const dir = path.join(TMP, 'lib');
    let lib = createLibrary({ Database, fs, path, dir });
    ok(lib.sets().length === 0 && lib.nsrl().present === false, 'empty library');
    const st0 = lib.stamp();

    // ── VICS 1.x ──
    const v1 = {
        'odata.metadata': 'http://github.com/ICMEC/ProjectVic/DataModels/1.3.xml/$metadata#Cases',
        value: [{
            CaseID: 'EXAMPLE-0001', SourceApplicationName: 'Example tool',
            Media: [
                { MediaID: 1, Category: 1, MD5: md5(A), SHA1: sha1(A), PhotoDNA: 'RXhhbXBsZQ==' },
                { MediaID: 2, Category: 0, MD5: md5(B), Comment: 'text with { brace } and "quotes"' },
                { MediaID: 3, MediaFiles: [{ SHA1: sha1(C) }] },
                { MediaID: 4, Category: 2 },
            ],
        }],
    };
    const v1Path = write('example-vics1.json', JSON.stringify(v1, null, 2));
    const progress = [];
    const s1 = await lib.importVics(v1Path, { by: 'tester', onProgress: (p) => progress.push(p) });
    ok(s1.kind === 'vics' && s1.version === '1.3' && s1.count === 3, 'VICS 1.x imported (3 with hashes)', s1);
    ok(s1.sourceSha256 === sha256(fs.readFileSync(v1Path)) && s1.importedBy === 'tester' && /^\d{4}-/.test(s1.importedAt), 'import file hash + time stored');
    ok(s1.info.media === 4 && s1.info.withoutHash === 1 && s1.info.alternativeHashes === 1, 'VICS info counts', s1.info);
    ok(s1.info.head && s1.info.head.SourceApplicationName === 'Example tool', 'VICS set info kept', s1.info.head);
    ok(s1.name === 'example-vics1.json', 'default set name = file name');
    ok(lib.stamp() !== st0, 'stamp changes on import');

    // ── VICS 2.0 ──
    const v2 = {
        '@odata.context': 'http://github.com/ICMEC/ProjectVic/DataModels/2.0.xml/$metadata#Cases',
        value: [{ Media: [{ MediaID: 'm-10', Category: 'Example category value', SHA1: sha1(A).toUpperCase(), AlternativeHashes: [{ HashName: 'PhotoDNA', HashValue: 'QQ==' }] }] }],
    };
    const v2Path = write('example-vics2.json', JSON.stringify(v2));
    const s2 = await lib.importVics(v2Path, { name: 'Example set 2' });
    ok(s2.version === '2.0' && s2.count === 1 && s2.name === 'Example set 2', 'VICS 2.0 imported', s2);

    // ── plain list ──
    const listPath = write('example-list.txt', [
        '# example list', '// another comment', '', md5(D), sha1(K), `${md5(C)},${sha1(C)}`,
        'not a hash', sha256(D), '  ' + md5(B).toUpperCase() + '  ',
    ].join('\r\n'));
    ok(await codeOf(() => lib.importList(listPath, {})) === 'NO_NAME', 'list needs a name');
    const s3 = await lib.importList(listPath, { name: 'Example list', category: 'Example label' });
    ok(s3.kind === 'list' && s3.count === 4 && s3.category === 'Example label', 'plain list imported', s3);
    ok(s3.info.lines === 6 && s3.info.skipped === 2, 'list: comments skipped; non-hash and SHA-256 lines counted as skipped', s3.info);

    // ── errors leave nothing behind ──
    ok(await codeOf(() => lib.importVics(write('bad.json', 'hello'))) === 'NOT_VICS', 'not JSON → NOT_VICS');
    ok(await codeOf(() => lib.importVics(write('nomedia.json', '{"value":[]}'))) === 'NO_RECORDS', 'no Media → NO_RECORDS');
    ok(await codeOf(() => lib.importList(write('empty.txt', '# nothing\n'), { name: 'x' })) === 'NO_RECORDS', 'empty list → NO_RECORDS');
    ok(await codeOf(() => lib.importList(path.join(TMP, 'missing.txt'), { name: 'x' })) === 'NO_FILE', 'missing file → NO_FILE');
    ok(await codeOf(() => lib.importVics(v1Path, { shouldCancel: () => true })) === 'CANCELLED', 'cancel');
    ok(lib.sets().length === 3, 'failed / stopped imports leave no set', lib.sets().map((s) => s.name));

    // ── NSRL (a made-up RDSv3-shaped SQLite file) ──
    const mkRds = (name, rows, opt) => {
        const p = path.join(TMP, name);
        const d = new Database(p);
        if (!(opt && opt.noFile)) {
            d.exec('CREATE TABLE FILE (sha256 TEXT, sha1 TEXT, md5 TEXT, crc32 TEXT, file_name TEXT, file_size INTEGER, package_id INTEGER)');
            const ins = d.prepare('INSERT INTO FILE VALUES (?, ?, ?, ?, ?, ?, ?)');
            for (const s of rows) ins.run(sha256(s).toUpperCase(), sha1(s).toUpperCase(), md5(s).toUpperCase(), '00000000', 'example.dll', s.length, 1);
        } else d.exec('CREATE TABLE OTHER (x)');
        d.exec("CREATE TABLE VERSION (version TEXT, build_set TEXT, build_date TEXT, release_date TEXT, description TEXT); INSERT INTO VERSION VALUES ('2099.01.1', 'Example', '2099-01-01', '2099-01-02', 'example data');");
        d.close();
        return p;
    };
    const rds = mkRds('example-rds.db', [K, K, 'example other known']);
    ok(await codeOf(() => lib.importNsrl(write('notsqlite.db', 'plain text file, not sqlite'))) === 'NOT_RDS', 'not SQLite → NOT_RDS');
    ok(await codeOf(() => lib.importNsrl(mkRds('nofile.db', [], { noFile: true }))) === 'NOT_RDS', 'no FILE table → NOT_RDS');
    ok(await codeOf(() => lib.importNsrl(rds, { expectHash: 'abc' })) === 'BAD_HASH', 'bad published hash text');
    ok(await codeOf(() => lib.importNsrl(rds, { expectHash: sha256('something else') })) === 'HASH_MISMATCH', 'published hash mismatch → nothing imported');
    ok(lib.nsrl().present === false, 'nothing imported after mismatch');
    const n1 = await lib.importNsrl(rds, { expectHash: sha256(fs.readFileSync(rds)).toUpperCase(), by: 'tester' });
    ok(n1.rows === 3 && n1.addedMd5 === 2 && n1.addedSha1 === 2 && n1.checkedAgainst === 'sha256', 'NSRL imported (dupes once)', n1);
    ok(n1.version && n1.version.version === '2099.01.1', 'RDS version recorded', n1.version);
    const rds2 = mkRds('example-rds2.db', [K, 'example third known']);
    const n2 = await lib.importNsrl(rds2, { expectHash: md5(fs.readFileSync(rds2)) });
    ok(n2.addedMd5 === 1 && n2.checkedAgainst === 'md5', 'second RDS adds only new hashes', n2);
    const ns = lib.nsrl();
    ok(ns.present && ns.md5Count === 3 && ns.sha1Count === 3 && ns.sources.length === 2, 'NSRL summary', ns);
    ok(await codeOf(() => lib.importNsrl(mkRds('example-rds3.db', ['example fourth']), { shouldCancel: () => true })) === 'CANCELLED', 'NSRL cancel');
    ok(lib.nsrl().md5Count === 3, 'cancelled NSRL import adds nothing');

    // ── matching ──
    const m = lib.matcher();
    ok(m.setCount === 3 && m.hasNsrl, 'matcher sees sets + NSRL');
    let r = m.match(md5(A), sha1(A));
    const hA1 = r.hits.find((h) => h.setId === s1.id), hA2 = r.hits.find((h) => h.setId === s2.id);
    ok(r.hits.length === 2 && hA1 && hA1.algos.join() === 'md5,sha1' && hA1.categories.join() === '1' && hA1.mediaIds.join() === '1', 'A: VICS 1 match on MD5 + SHA-1, category as stored', r);
    ok(hA2 && hA2.algos.join() === 'sha1' && hA2.categories[0] === 'Example category value' && hA2.mediaIds[0] === 'm-10', 'A: VICS 2 match on SHA-1', hA2);
    ok(r.nsrl === null, 'A not in NSRL');
    r = m.match(md5(C), sha1(C));
    const hC1 = r.hits.find((h) => h.setId === s1.id), hC3 = r.hits.find((h) => h.setId === s3.id);
    ok(hC1 && hC1.algos.join() === 'sha1' && hC1.categories.length === 1 && hC1.categories[0] === null, 'C: VICS item with no category → null (no value)', hC1);
    ok(hC3 && hC3.algos.join() === 'md5,sha1' && hC3.categories[0] === 'Example label', 'C: list match uses the set label', hC3);
    r = m.match(md5(K), sha1(K));
    ok(r.nsrl && r.nsrl.md5 && r.nsrl.sha1 && r.hits.length === 1 && r.hits[0].setId === s3.id, 'K: NSRL known + list SHA-1', r);
    r = m.match(md5('nothing'), null);
    ok(r.hits.length === 0 && r.nsrl === null, 'no match');
    r = m.match(null, 'zz');
    ok(r.hits.length === 0, 'bad input → no match');

    // ── remove + reopen ──
    const stB = lib.stamp();
    lib.removeSet(s2.id);
    ok(lib.sets().length === 2 && lib.stamp() !== stB, 'removeSet');
    ok(await codeOf(async () => lib.removeSet(9999)) === 'NO_SET', 'removeSet unknown');
    ok(lib.matcher().match(null, sha1(A)).hits.length === 1, 'removed set no longer matches');
    lib.close();
    // a crash during import leaves an 'importing' set → removed on open
    {
        const d = new Database(path.join(dir, 'library.db'));
        const id = d.prepare("INSERT INTO sets (kind, name, state) VALUES ('list', 'half', 'importing')").run().lastInsertRowid;
        d.prepare('INSERT INTO items (set_id, md5) VALUES (?, ?)').run(id, Buffer.from(md5(D), 'hex'));
        d.close();
    }
    lib = createLibrary({ Database, fs, path, dir });
    ok(lib.sets().length === 2 && lib.nsrl().md5Count === 3, 'reopen keeps sets + NSRL; drops half-imported set');
    ok(lib.matcher().match(md5(D), null).hits.every((h) => h.setId !== 999) && lib.matcher().match(md5(D), null).hits.length === 1, 'half-imported items gone');
    lib.removeNsrl();
    ok(lib.nsrl().present === false && !fs.existsSync(path.join(dir, 'nsrl.db')), 'removeNsrl deletes the lookup');
    ok(lib.matcher().match(md5(K), sha1(K)).nsrl === null, 'no NSRL after remove');
    lib.close();

    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
    console.log(`hashsets: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e && e.stack || e); process.exit(1); });
