/**
 * Release notes for the in-app "update available" notice.
 *
 * Why this exists: electron-builder publishes the GitHub release with an EMPTY
 * body, and latest.yml carried no notes, so every install that checked for
 * updates before someone hand-edited the release saw the generic "latest
 * improvements and fixes" text instead of what actually changed.
 *
 * Now electron-builder.yml points releaseInfo.releaseNotesFile at
 * release-notes.md (repo root). electron-builder copies that text into
 * latest.yml, and electron-updater prefers it over the release body, so the
 * notes ship in the same upload as the update itself.
 *
 *   node scripts/release-notes.js check     before the build (publish.bat)
 *   node scripts/release-notes.js publish   after the build: confirms the
 *        notes made it into dist/latest.yml and copies them to the GitHub
 *        release body + title (needs GH_TOKEN, set by publish.bat).
 *
 * Format rules (enforced by check): installed copies show these notes as
 * PLAIN TEXT, so no markdown headings / bold / links / HTML. Write a first
 * line naming the version, a blank line, then "- " bullet lines. The repo is
 * public: never name partner agencies or people (sensitive-guard also scans
 * this file).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const FILE = 'release-notes.md';
const MAX_CHARS = 4000;
// What the update notice shows before it truncates (modules/update-splash.js).
const SPLASH_CHARS = 460;

function checkNotes(text, version) {
  const errors = [];
  const warnings = [];
  const src = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r/g, '');
  const lines = src.split('\n');
  const first = (lines.find((l) => l.trim()) || '').trim();
  if (!first) {
    errors.push(FILE + ' is empty');
    return { errors, warnings };
  }
  const v = String(version || '').replace(/[.]/g, '\\.');
  if (!v || !new RegExp('(^|[^0-9.])' + v + '($|[^0-9])').test(first)) {
    errors.push('first line must name this version (' + version + '), e.g. "V.I.P.E.R. ' + version + ' - <summary>"; found: "' + first.slice(0, 80) + '"');
  }
  const bullets = lines.filter((l) => /^\s*- \S/.test(l));
  if (!bullets.length) errors.push('no "- " bullet lines describing the changes');

  lines.forEach((l, i) => {
    const n = 'line ' + (i + 1) + ': ';
    if (/^\s*#/.test(l)) errors.push(n + 'markdown heading ("#") - the update notice shows notes as plain text');
    if (/\*\*|__/.test(l)) errors.push(n + 'markdown bold ("**" / "__") - plain text only');
    if (/`/.test(l)) errors.push(n + 'backticks - plain text only');
    if (/\]\(/.test(l)) errors.push(n + 'markdown link - plain text only');
    if (/<\/?[a-z][^>]*>/i.test(l)) errors.push(n + 'HTML tag - plain text only');
  });

  if (/latest (updates|improvements) and fixes|\b(TODO|TBD|FIXME|lorem ipsum)\b/i.test(src)) {
    errors.push('placeholder text - describe what actually changed');
  }
  if (src.trim().length > MAX_CHARS) errors.push('notes are ' + src.trim().length + ' chars; keep them under ' + MAX_CHARS);
  else if (src.trim().length > SPLASH_CHARS) {
    warnings.push('the update notice shows about the first ' + SPLASH_CHARS + ' chars; lead with the most important change');
  }
  return { errors, warnings };
}

/** latest.yml as written by electron-builder: `version:` plus a `releaseNotes:` key. */
function latestYmlHasNotes(yml, version) {
  const s = String(yml || '');
  const ver = (s.match(/^version:\s*['"]?([^'"\s]+)/m) || [])[1];
  const notes = /^releaseNotes:\s*\S/m.test(s);
  return { version: ver || null, versionOk: ver === version, notes };
}

function releaseTitle(version) { return 'V.I.P.E.R. ' + version; }

function readRepo(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const yml = fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');
  const owner = (yml.match(/^\s*owner:\s*(\S+)/m) || [])[1];
  const repo = (yml.match(/^\s*repo:\s*(\S+)/m) || [])[1];
  const notesPath = path.join(root, FILE);
  const notes = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : null;
  return { version: pkg.version, owner, repo, notes, yml };
}

function runCheck(root) {
  const r = readRepo(root);
  console.log('Release notes for v' + r.version);
  if (!/releaseNotesFile:\s*release-notes\.md/.test(r.yml)) {
    console.log('  FAIL  electron-builder.yml does not set releaseInfo.releaseNotesFile: release-notes.md');
    return 1;
  }
  if (r.notes == null) {
    console.log('  FAIL  ' + FILE + ' is missing - write the what\'s-new text for v' + r.version + ' and commit it');
    return 1;
  }
  const res = checkNotes(r.notes, r.version);
  res.warnings.forEach((w) => console.log('  note  ' + w));
  if (res.errors.length) {
    res.errors.forEach((e) => console.log('  FAIL  ' + e));
    console.log('\nFix ' + FILE + ', commit, re-tag, then re-run.');
    return 1;
  }
  console.log('  ok    ' + FILE + ' (' + r.notes.trim().length + ' chars)\n');
  return 0;
}

async function runPublish(root, env, fetchImpl) {
  const r = readRepo(root);
  const tag = 'v' + r.version;
  const f = fetchImpl || fetch;
  let ymlText = '';
  try { ymlText = fs.readFileSync(path.join(root, 'dist', 'latest.yml'), 'utf8'); } catch (_) { /* reported below */ }
  const y = latestYmlHasNotes(ymlText, r.version);
  if (!y.versionOk) { console.log('FAIL: dist/latest.yml is for ' + y.version + ', expected ' + r.version); return 1; }
  if (!y.notes) { console.log('FAIL: dist/latest.yml has no releaseNotes - the update notice will show generic text'); return 1; }
  console.log('  ok    dist/latest.yml carries the release notes');

  const token = env.GH_TOKEN;
  if (!token) { console.log('FAIL: GH_TOKEN not in environment'); return 1; }
  if (!r.owner || !r.repo) { console.log('FAIL: could not read publish owner/repo from electron-builder.yml'); return 1; }
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'viper-release-notes',
  };
  const base = 'https://api.github.com/repos/' + r.owner + '/' + r.repo;
  const g = await f(base + '/releases/tags/' + tag, { headers });
  if (!g.ok) { console.log('FAIL: release ' + tag + ' not found (HTTP ' + g.status + ')'); return 1; }
  const rel = await g.json();
  const body = r.notes.replace(/\r/g, '').trim() + '\n';
  const title = releaseTitle(r.version);
  if ((rel.body || '').replace(/\r/g, '').trim() === body.trim() && rel.name === title) {
    console.log('  ok    GitHub release body already matches');
    return 0;
  }
  const p = await f(base + '/releases/' + rel.id, {
    method: 'PATCH',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify({ body, name: title }),
  });
  if (!p.ok) { console.log('FAIL: could not set the release notes (HTTP ' + p.status + ')'); return 1; }
  console.log('  ok    GitHub release "' + title + '" body set from ' + FILE);
  return 0;
}

module.exports = { FILE, MAX_CHARS, SPLASH_CHARS, checkNotes, latestYmlHasNotes, releaseTitle, runCheck, runPublish };

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const mode = process.argv[2];
  if (mode === 'check') process.exit(runCheck(root));
  else if (mode === 'publish') runPublish(root, process.env).then((c) => process.exit(c), (e) => { console.log('FAIL: ' + (e && e.message)); process.exit(1); });
  else { console.log('usage: node scripts/release-notes.js check|publish'); process.exit(2); }
}
