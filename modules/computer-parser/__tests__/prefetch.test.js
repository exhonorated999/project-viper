/**
 * Computer Parser — prefetch.js (Windows Prefetch reader), synthetic data only.
 * Byte layouts were also checked against libscca (pyscca) on these fixtures during development.
 *   node modules/computer-parser/__tests__/prefetch.test.js
 */
'use strict';
const P = require('../prefetch');
const { buildPf, examplePf, VOL } = require('./_prefetch');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };

const T1 = Date.UTC(2026, 0, 5, 14, 30, 0), T2 = Date.UTC(2026, 0, 4, 9, 0, 0), T3 = Date.UTC(2026, 0, 2, 8, 15, 0);
const VC = Date.UTC(2025, 5, 1, 12, 0, 0);
const base = (o) => Object.assign({
    exe: 'EXAMPLETOOL.EXE', hash: 0x0BADF00D, runCount: 7, runs: [T1, T2, T3],
    files: [
        { name: VOL + '\\WINDOWS\\SYSTEM32\\NTDLL.DLL', ref: { entry: 1234, seq: 3 }, flags: 0x200 },
        { name: VOL + '\\TOOLS\\EXAMPLETOOL.EXE', ref: { entry: 70001, seq: 2 }, flags: 0x200 },
        { name: VOL + '\\TOOLS\\README-EXAMPLE.TXT', ref: null, flags: 0x2 },
    ],
    volumes: [{ path: VOL, created: VC, serial: 0x1234ABCD, dirs: [VOL + '\\TOOLS', VOL + '\\WINDOWS'] }],
}, o);

// ── every version / variant ──
const CASES = [
    { version: 17, label: 'Windows XP / Server 2003', layout: 'version 17', runs: 1 },
    { version: 23, label: 'Windows Vista / 7', layout: 'version 23', runs: 1 },
    { version: 26, label: 'Windows 8 / 8.1', layout: 'version 26', runs: 3 },
    { version: 30, variant: 1, label: 'Windows 10', layout: 'version 30 variant 1', runs: 3 },
    { version: 30, variant: 2, label: 'Windows 10', layout: 'version 30 variant 2', runs: 3 },
    { version: 31, variant: 2, label: 'Windows 11', layout: 'version 30 variant 2 (documented to match version 31)', runs: 3 },
    { version: 31, variant: 1, label: 'Windows 11', layout: 'version 30 variant 1 (documented to match version 31)', runs: 3 },
];
for (const c of CASES) {
    const tag = `v${c.version}${c.variant ? '.' + c.variant : ''}`;
    for (const compress of (c.version >= 30 ? [false, true] : [false])) {
        const t = tag + (compress ? ' compressed' : '');
        const buf = buildPf(base({ version: c.version, variant: c.variant, compress }));
        const r = P.parsePrefetch(buf);
        ok(r.version === c.version && r.versionLabel === c.label && r.layout === c.layout, `${t}: version, label, layout`, [r.version, r.versionLabel, r.layout]);
        ok(r.compressed === compress && (compress ? r.mam && r.mam.format === 4 && !r.mam.hasChecksum && r.mam.size === r.data.length : r.mam === null), `${t}: compression`, r.mam);
        ok(r.problems.length === 0, `${t}: no problems`, r.problems);
        ok(r.exeName === 'EXAMPLETOOL.EXE' && r.hash === 0x0BADF00D && r.hashHex === '0BADF00D', `${t}: exe name and hash`, [r.exeName, r.hashHex]);
        ok(r.runCount === 7 && r.runCountOffset === P.LAYOUT[c.version >= 30 ? '30.' + c.variant : c.version].runCount, `${t}: run count`, [r.runCount, r.runCountOffset]);
        const want = [T1, T2, T3].slice(0, c.runs);
        ok(r.lastRuns.length === want.length && r.lastRuns.every((x, i) => x.slot === i + 1 && x.ft.ms === want[i] && x.offset === 84 + 44 - (c.version === 17 ? 8 : 0) + i * 8), `${t}: run times (slot 1 = most recent; ${c.runs} stored)`, r.lastRuns.map((x) => [x.slot, x.offset, x.ft.iso]));
        ok(r.filesTotal === 3 && r.files.length === 3 && r.files[1].name === VOL + '\\TOOLS\\EXAMPLETOOL.EXE' && r.files[2].flags === 0x2, `${t}: files referenced`, r.files);
        if (c.version === 17) ok(r.files.every((f) => f.ref === null), `${t}: no MFT references in version 17`, r.files.map((f) => f.ref));
        else ok(r.files[0].ref && r.files[0].ref.entry === 1234 && r.files[0].ref.seq === 3 && r.files[2].ref === null, `${t}: MFT references`, r.files.map((f) => f.ref));
        const v = r.volumes[0];
        ok(r.volumes.length === 1 && v.devicePath === VOL && v.serial === 0x1234ABCD && v.serialText === '1234-ABCD' && v.created.ms === VC, `${t}: volume path, serial, created`, v);
        ok(v && v.dirsTotal === 2 && v.dirs.join('|') === VOL + '\\TOOLS|' + VOL + '\\WINDOWS', `${t}: folders`, v && v.dirs);
        ok(r.info.size === P.LAYOUT[c.version >= 30 ? '30.' + c.variant : c.version].info, `${t}: file information size`, r.info);
    }
}

// ── MAM header ──
{
    const r = P.parsePrefetch(buildPf(base({ compress: true, checksum: true })));
    ok(r.compressed && r.mam.hasChecksum && r.mam.checksum === 'C0FFEE11' && r.mam.signature.startsWith('4D414D') && r.exeName === 'EXAMPLETOOL.EXE' && r.problems.length === 0, 'MAM with checksum: data offset 12, checksum shown as stored', r.mam);
    const h = P.mamHeader(buildPf(base({ compress: true })));
    ok(h && h.format === 4 && h.dataOffset === 8 && h.checksum === null, 'mamHeader without checksum', h);
    ok(P.mamHeader(buildPf(base({}))) === null && P.mamHeader(Buffer.from('MA')) === null && P.mamHeader('MAM\x04xxxx') === null, 'mamHeader: not MAM → null');
    ok(code(() => P.parsePrefetch(buildPf(base({ compress: true, mamFormat: 3 })))) === 'BAD_DATA', 'MAM format 3 (not Xpress Huffman) → BAD_DATA');
}

// ── not a Prefetch file / unknown version ──
{
    ok(code(() => P.parsePrefetch(Buffer.alloc(4))) === 'NOT_PREFETCH', 'too small → NOT_PREFETCH');
    ok(code(() => P.parsePrefetch(Buffer.alloc(200))) === 'NOT_PREFETCH', 'no SCCA → NOT_PREFETCH');
    ok(code(() => P.parsePrefetch('not a buffer')) === 'NOT_PREFETCH', 'not a buffer → NOT_PREFETCH');
    const b = buildPf(base({ version: 26 }));
    b.writeUInt32LE(29, 0);
    ok(code(() => P.parsePrefetch(b)) === 'BAD_DATA', 'version 29 → BAD_DATA');
}

// ── damaged / unusual ──
{
    const r = P.parsePrefetch(buildPf(base({ version: 30, variant: 2, metricsOffset: 0x140 })));
    ok(r.runCount === null && r.lastRuns.length === 0 && r.layout === null && r.variant === null, 'v30 with an unknown metrics offset: run count and times not read', [r.runCount, r.layout]);
    ok(r.problems.some((p) => /layout \(metrics at offset 320\) is not one VIPER knows/.test(p)), 'unknown layout is a problem', r.problems);
    ok(r.exeName === 'EXAMPLETOOL.EXE' && r.volumes.length === 1, 'header and volumes still read', r.volumes.length);

    const s = P.parsePrefetch(buildPf(base({ version: 23, storedSize: 12345 })));
    ok(s.storedSize === 12345 && s.problems.some((p) => /size stored in the header \(12345 bytes\)/.test(p)) && s.runCount === 7, 'stored size mismatch: problem, still read', s.problems);

    const m = P.parsePrefetch(buildPf(base({ version: 17, metricsOffset: 0x98 })));
    ok(m.problems.length === 0, 'v17 usual metrics offset: no problem', m.problems);

    // metrics array pointed past the end → names-section fallback
    const fb = buildPf(base({ version: 23 }));
    fb.writeUInt32LE(0x7FFFFFF0, 84);
    const f = P.parsePrefetch(fb);
    ok(f.files.length === 3 && f.files.every((x) => x.ref === null && x.flags === null) && f.files[1].name === VOL + '\\TOOLS\\EXAMPLETOOL.EXE', 'metrics outside → names read from the name list', f.files);
    ok(f.problems.some((p) => /metrics array is outside the file/.test(p)) && f.problems.some((p) => /not the usual 240/.test(p)), 'fallback problems listed', f.problems);

    // names section outside the file
    const nb = buildPf(base({ version: 26 }));
    nb.writeUInt32LE(nb.length + 100, 100);
    const n = P.parsePrefetch(nb);
    ok(n.files.length === 0 && n.problems.some((p) => /file name list is outside the file/.test(p)) && n.runCount === 7, 'names outside: no files, problem, run count still read', n.problems);

    // volumes outside the file
    const vb = buildPf(base({ version: 30, variant: 1 }));
    vb.writeUInt32LE(vb.length - 4, 108);
    const v = P.parsePrefetch(vb);
    ok(v.volumes.length === 0 && v.problems.some((p) => /volume information is outside the file/.test(p)), 'volumes outside: none read, problem', v.problems);

    // no volumes stored
    const z = P.parsePrefetch(buildPf(base({ volumes: [] })));
    ok(z.volumes.length === 0 && z.problems.length === 0, 'no volumes stored: no problem', z.problems);

    // header flags kept as stored
    const hf = P.parsePrefetch(buildPf(base({ version: 26, flags: 1 })));
    ok(hf.headerFlags === 1, 'header flags as stored', hf.headerFlags);

    // empty run slots are skipped, not shown as 1601
    const one = P.parsePrefetch(buildPf(base({ version: 30, variant: 2, runs: [T1] })));
    ok(one.lastRuns.length === 1 && one.lastRuns[0].ft.ms === T1, 'zero run slots skipped', one.lastRuns.length);
}

// ── example fixture, truncated names ──
{
    const r = P.parsePrefetch(examplePf());
    ok(r.compressed && r.variant === 2 && r.runCount === 3 && r.files.length === 4 && r.files[2].ref.entry === 70001, 'examplePf parses', [r.variant, r.runCount, r.files.length]);
    const longExe = 'EXAMPLE-LONG-PROGRAM-NAME-SETUP.EXE';
    const lr = P.parsePrefetch(buildPf(base({ exe: longExe.slice(0, 29) })));
    ok(lr.exeName === longExe.slice(0, 29), 'executable name stored truncated (29 chars) is read as stored', lr.exeName);
}

// ── file names ──
{
    ok(JSON.stringify(P.pfNameParts('EXAMPLEAPP.EXE-1A2B3C4D.pf')) === JSON.stringify({ name: 'EXAMPLEAPP.EXE', hash: '1A2B3C4D' }), 'pfNameParts');
    ok(P.pfNameParts('example-tool.exe-0badf00d.PF').hash === '0BADF00D' && P.pfNameParts('example-tool.exe-0badf00d.PF').name === 'example-tool.exe', 'pfNameParts: dashes in name, case');
    ok(P.pfNameParts('NOTEPAD.EXE:x.pf') === null && P.pfNameParts('Layout.ini') === null && P.pfNameParts(null) === null, 'pfNameParts: no hash → null');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
