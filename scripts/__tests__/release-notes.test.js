/*
 * Tests for scripts/release-notes.js — run: node scripts/__tests__/release-notes.test.js
 * All data below is synthetic.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const RN = require('../release-notes');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) pass++; else { fail++; console.log('FAIL  ' + name); } }
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const GOOD = 'V.I.P.E.R. 9.8.7 - Example feature\n\n- Added an example card to the case page.\n- Fixed an example import.\n';
const errs = (t, v) => RN.checkNotes(t, v || '9.8.7').errors;

// ── 1. checkNotes ────────────────────────────────────────────────────────
ok(errs(GOOD).length === 0, 'good notes pass');
ok(errs('\uFEFF' + GOOD.replace(/\n/g, '\r\n')).length === 0, 'BOM + CRLF accepted');
ok(errs('').length === 1 && /empty/.test(errs('')[0]), 'empty rejected');
ok(errs(null).length === 1, 'null rejected');
ok(errs('   \n\n').length === 1, 'whitespace-only rejected');
ok(errs(GOOD, '9.8.8').some((e) => /first line must name/.test(e)), 'wrong version rejected');
ok(errs(GOOD.replace('9.8.7', '9.8.70'), '9.8.7').some((e) => /first line/.test(e)), '9.8.70 does not satisfy 9.8.7');
ok(errs(GOOD.replace('9.8.7', '19.8.7'), '9.8.7').some((e) => /first line/.test(e)), '19.8.7 does not satisfy 9.8.7');
ok(errs(GOOD.replace('9.8.7', '9x8y7'), '9.8.7').some((e) => /first line/.test(e)), 'dots are literal');
ok(errs('Fixes\n\nV.I.P.E.R. 9.8.7\n- a change').some((e) => /first line/.test(e)), 'version must be on the first line');
ok(errs('V.I.P.E.R. 9.8.7\n\nSome prose only.').some((e) => /bullet/.test(e)), 'no bullets rejected');
ok(errs('## V.I.P.E.R. 9.8.7\n- a change').some((e) => /heading/.test(e)), 'heading rejected');
ok(errs(GOOD + '- **Bold** thing\n').some((e) => /bold/.test(e)), 'bold rejected');
ok(errs(GOOD + '- __bold__ thing\n').some((e) => /bold/.test(e)), 'underscore bold rejected');
ok(errs(GOOD + '- run `x`\n').some((e) => /backticks/.test(e)), 'backticks rejected');
ok(errs(GOOD + '- see [docs](https://example.org)\n').some((e) => /link/.test(e)), 'link rejected');
ok(errs(GOOD + '- <b>new</b>\n').some((e) => /HTML/.test(e)), 'html rejected');
ok(errs(GOOD + '- Settings → Agency Forms (a < b)\n').length === 0, 'arrows / lone < allowed');
ok(errs('V.I.P.E.R. 9.8.7\n\n- Latest updates and fixes').some((e) => /placeholder/.test(e)), 'generic text rejected');
ok(errs('V.I.P.E.R. 9.8.7\n\n- This release includes the latest improvements and fixes.').some((e) => /placeholder/.test(e)), 'splash fallback text rejected');
ok(errs(GOOD + '- TODO describe\n').some((e) => /placeholder/.test(e)), 'TODO rejected');
ok(errs(GOOD + '- ' + 'x'.repeat(RN.MAX_CHARS) + '\n').some((e) => /under/.test(e)), 'too long rejected');
ok(RN.checkNotes(GOOD, '9.8.7').warnings.length === 0, 'short notes: no warning');
ok(RN.checkNotes(GOOD + '- ' + 'y'.repeat(RN.SPLASH_CHARS) + '\n', '9.8.7').warnings.length === 1, 'long notes: splash warning');

// ── 2. latest.yml ────────────────────────────────────────────────────────
const YML = "version: 9.8.7\nfiles:\n  - url: V.I.P.E.R-9.8.7-Setup.exe\npath: V.I.P.E.R-9.8.7-Setup.exe\nreleaseDate: '2026-01-01T00:00:00.000Z'\nreleaseNotes: |\n  V.I.P.E.R. 9.8.7 - Example\n";
ok(RN.latestYmlHasNotes(YML, '9.8.7').notes && RN.latestYmlHasNotes(YML, '9.8.7').versionOk, 'yml with notes ok');
ok(!RN.latestYmlHasNotes(YML.replace(/releaseNotes[\s\S]*/, ''), '9.8.7').notes, 'yml without notes detected');
ok(!RN.latestYmlHasNotes(YML, '9.8.8').versionOk, 'yml version mismatch detected');
ok(RN.latestYmlHasNotes("version: '9.8.7'\nreleaseNotes: x\n", '9.8.7').versionOk, 'quoted yml version');
ok(!RN.latestYmlHasNotes('', '9.8.7').notes, 'empty yml');
ok(RN.releaseTitle('9.8.7') === 'V.I.P.E.R. 9.8.7', 'release title');

// ── 3. runCheck / runPublish on a temp repo ──────────────────────────────
const BUILDER = 'publish:\n  provider: github\n  owner: example-owner\n  repo: example-repo\nreleaseInfo:\n  releaseNotesFile: release-notes.md\n';
function tmpRepo(opts) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-test-'));
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ version: '9.8.7' }));
  fs.writeFileSync(path.join(d, 'electron-builder.yml'), opts.builder == null ? BUILDER : opts.builder);
  if (opts.notes != null) fs.writeFileSync(path.join(d, 'release-notes.md'), opts.notes);
  if (opts.yml != null) { fs.mkdirSync(path.join(d, 'dist')); fs.writeFileSync(path.join(d, 'dist', 'latest.yml'), opts.yml); }
  return d;
}
function quiet(fn) {
  const log = console.log; const out = [];
  console.log = (...a) => out.push(a.join(' '));
  try { return { r: fn(), out }; } finally { console.log = log; }
}
async function quietAsync(fn) {
  const log = console.log; const out = [];
  console.log = (...a) => out.push(a.join(' '));
  try { return { r: await fn(), out }; } finally { console.log = log; }
}
function fakeFetch(rel, opts) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init: init || {} });
    if ((init || {}).method === 'PATCH') return { ok: !(opts && opts.patchFail), status: opts && opts.patchFail ? 422 : 200, json: async () => ({}) };
    if (!rel) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => rel };
  };
  f.calls = calls;
  return f;
}

(async () => {
  ok(quiet(() => RN.runCheck(tmpRepo({ notes: GOOD }))).r === 0, 'runCheck passes good repo');
  ok(quiet(() => RN.runCheck(tmpRepo({}))).r === 1, 'runCheck fails without the file');
  ok(quiet(() => RN.runCheck(tmpRepo({ notes: GOOD.replace('9.8.7', '9.8.6') }))).r === 1, 'runCheck fails on stale notes');
  ok(quiet(() => RN.runCheck(tmpRepo({ notes: GOOD, builder: 'publish:\n  provider: github\n' }))).r === 1, 'runCheck fails when builder config lacks releaseNotesFile');

  const env = { GH_TOKEN: 'test-token-not-real' };
  let f = fakeFetch({ id: 42, body: null, name: '9.8.7' });
  let res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML }), env, f));
  const patch = f.calls.find((c) => c.init.method === 'PATCH');
  ok(res.r === 0 && patch, 'runPublish patches an empty body');
  ok(patch && /\/repos\/example-owner\/example-repo\/releases\/42$/.test(patch.url), 'PATCH goes to the release id');
  const sent = patch ? JSON.parse(patch.init.body) : {};
  ok(sent.body === GOOD.trim() + '\n' && sent.name === 'V.I.P.E.R. 9.8.7', 'PATCH sends notes + title');
  ok(/\/releases\/tags\/v9\.8\.7$/.test(f.calls[0].url), 'looks up the tag');

  f = fakeFetch({ id: 42, body: GOOD.replace(/\n/g, '\r\n'), name: 'V.I.P.E.R. 9.8.7' });
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML }), env, f));
  ok(res.r === 0 && !f.calls.some((c) => c.init.method === 'PATCH'), 'matching body is left alone');

  f = fakeFetch({ id: 42, body: '' });
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML.replace(/releaseNotes[\s\S]*/, '') }), env, f));
  ok(res.r === 1 && f.calls.length === 0 && res.out.some((l) => /no releaseNotes/.test(l)), 'yml without notes fails before any API call');
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD }), env, fakeFetch({ id: 1 })));
  ok(res.r === 1, 'missing dist/latest.yml fails');
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML }), {}, fakeFetch({ id: 1 })));
  ok(res.r === 1 && res.out.some((l) => /GH_TOKEN/.test(l)), 'no token fails');
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML }), env, fakeFetch(null)));
  ok(res.r === 1 && res.out.some((l) => /not found/.test(l)), 'missing release fails');
  res = await quietAsync(() => RN.runPublish(tmpRepo({ notes: GOOD, yml: YML }), env, fakeFetch({ id: 1, body: '' }, { patchFail: true })));
  ok(res.r === 1 && res.out.some((l) => /could not set/.test(l)), 'PATCH failure reported');
  ok(!res.out.join('\n').includes('test-token-not-real'), 'token never printed');

  // ── 4. Wiring in the real repo ─────────────────────────────────────────
  const pkg = JSON.parse(read('package.json'));
  const real = RN.checkNotes(read('release-notes.md'), pkg.version);
  ok(real.errors.length === 0, 'release-notes.md is valid for package.json ' + pkg.version + (real.errors.length ? ': ' + real.errors.join('; ') : ''));
  const yml = read('electron-builder.yml');
  ok(/^releaseInfo:\s*\n\s+releaseNotesFile:\s*release-notes\.md/m.test(yml), 'electron-builder.yml points at release-notes.md');
  ok(/^\s*-\s*"!\*\.md"/m.test(yml), 'root *.md stays out of the asar');
  const bat = read('scripts/publish.bat');
  const iCheck = bat.indexOf('release-notes.js check');
  const iBuild = bat.indexOf('electron-builder --win');
  const iPub = bat.indexOf('release-notes.js publish');
  const iVerify = bat.lastIndexOf('node scripts\\verify-release.mjs');
  ok(iCheck > 0 && iCheck < iBuild, 'publish.bat checks notes before building');
  ok(iPub > iBuild && iPub < iVerify, 'publish.bat copies notes after the build, before the final verify');
  const splash = read('modules/update-splash.js');
  ok(/Markdown that arrived as-is/.test(splash) && /#\{1,6\}/.test(splash), 'update notice strips markdown');

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
