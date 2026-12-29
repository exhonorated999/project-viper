/*
 * pdf-text-gate.js — "has this PDF's text layer lost its spaces?"
 * -----------------------------------------------------------------------
 *
 * extract-pdf-text (electron-main.js) reads a PDF with pdf-parse and only
 * trusts the result if it looks like real prose. Some Type3-font PDFs come
 * back with the spaces stripped out of body text ("OnNovember30th,2025,…"),
 * and those are re-read through MuPDF / OCR instead.
 *
 * THE BUG THIS FILE EXISTS FOR
 *
 * The test counted only U+0020. A report printed through Reporting Services
 * (Apache Junction's Narrative Supplement) separates the words of some
 * narrative lines with NO-BREAK SPACES (U+00A0) — the text is perfectly
 * readable, but a 110-character line made of "word\u00a0word\u00a0…" has no
 * U+0020 at all, so it read as "space-stripped". One such line was enough to
 * send the whole 7-page document down the MuPDF route, whose text has a
 * blank line between every printed line; no reader recognised that layout
 * and the narrative landed on the generic reader with nothing else read.
 *
 * Any Unicode space separator now counts as a space.
 *
 * Pure: no Electron, no filesystem. Used by electron-main.js and tested in
 * __tests__/pdf-text-gate.test.js.
 */
(function (root, factory) {
    'use strict';
    var api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.PdfTextGate = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    // U+0020, U+00A0, and the Unicode "Zs" separators that PDF producers emit
    // between words (en/em/thin/figure space, narrow no-break, ideographic).
    var SPACE_G = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;

    function spaceCount(line) {
        var m = String(line || '').match(SPACE_G);
        return m ? m.length : 0;
    }

    /* True when long lines in `text` carry almost no word separators. */
    function looksSpaceStripped(text) {
        var longLines = String(text || '').split('\n').filter(function (l) { return l.length > 60; });
        if (!longLines.length) return false;
        // Any single very long line with almost no spaces is a strong signal.
        var veryLongNoSpace = longLines.some(function (l) {
            return l.length > 100 && spaceCount(l) / l.length < 0.01;
        });
        // Or a moderate proportion of long lines lacking spaces.
        var noSpaceLines = longLines.filter(function (l) {
            return spaceCount(l) / l.length < 0.02;
        });
        return veryLongNoSpace ||
            (longLines.length >= 3 && noSpaceLines.length > longLines.length * 0.2);
    }

    return { looksSpaceStripped: looksSpaceStripped, spaceCount: spaceCount };
}));
