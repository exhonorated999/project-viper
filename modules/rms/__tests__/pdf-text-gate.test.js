/*
 * modules/rms/pdf-text-gate.js — unit tests
 *
 * The bug: extract-pdf-text decided a PDF's text was "space-stripped" by
 * counting U+0020 only. An Apache Junction Narrative Supplement separates the
 * words of some narrative lines with NO-BREAK SPACES, so one such line sent a
 * perfectly readable 7-page document down the MuPDF route, which no RMS reader
 * recognised. Synthetic text only — the real report names a juvenile.
 *
 * Run: node modules\rms\__tests__\pdf-text-gate.test.js
 */
const path = require('path');
const fs = require('fs');
const G = require(path.join(__dirname, '..', 'pdf-text-gate.js'));

let pass = 0, fail = 0;
const ok = (n, c, x) => {
    if (c) { pass++; console.log('  PASS  ' + n); }
    else { fail++; console.log('  FAIL  ' + n + (x !== undefined ? ' -> ' + JSON.stringify(x) : '')); }
};

const SENT = 'I contacted the subject at the school regarding an investigation that had come to my attention';
const withSpaces = SENT;
const withNbsp = SENT.replace(/ /g, '\u00a0');
const stripped = SENT.replace(/ /g, '');

console.log('\n[spaceCount]');
ok('counts plain spaces', G.spaceCount('a b c') === 2);
ok('counts no-break spaces', G.spaceCount('a\u00a0b\u00a0c') === 2);
ok('counts en / thin / ideographic spaces', G.spaceCount('a\u2002b\u2009c\u3000d') === 3);
ok('null / empty are zero', G.spaceCount(null) === 0 && G.spaceCount('') === 0);

console.log('\n[looksSpaceStripped]');
ok('ordinary prose is not stripped', !G.looksSpaceStripped(withSpaces + '\n' + withSpaces + '\n' + withSpaces));
ok('NBSP-separated prose is NOT stripped (the regression)', !G.looksSpaceStripped(withNbsp), withNbsp.length);
ok('a document with several NBSP lines is NOT stripped',
    !G.looksSpaceStripped([withNbsp, withSpaces, withNbsp, withSpaces, withNbsp].join('\n')));
ok('genuinely stripped body text IS stripped', G.looksSpaceStripped(stripped + stripped));
ok('a mostly-stripped document IS stripped',
    G.looksSpaceStripped([stripped.slice(0, 80), stripped.slice(0, 80), stripped.slice(0, 80), withSpaces].join('\n')));
ok('short lines are never judged', !G.looksSpaceStripped('OnNovember30th\nabc'));
ok('empty / null are not stripped', !G.looksSpaceStripped('') && !G.looksSpaceStripped(null));

console.log('\n[wiring]');
const main = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'electron-main.js'), 'utf8');
ok('extract-pdf-text uses the shared gate', /require\('\.\/modules\/rms\/pdf-text-gate\.js'\)\.looksSpaceStripped\(data\.text\)/.test(main));
ok('the old U+0020-only counter is gone', main.indexOf("(l.match(/ /g) || []).length / l.length < 0.01") < 0);

console.log('\n' + (fail ? 'FAILED' : 'OK') + ' — ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
