/**
 * Word-level difference between the machine translation and the
 * investigator's corrected English (spec 5.7).
 *
 *   - Words are split on whitespace; punctuation stays attached to its word
 *     ("you," and "you." are different words).
 *   - Case-sensitive.
 *   - Longest common subsequence. Where both sides change, the removed words
 *     come before the added words.
 *   - Computed when shown or reported; never stored.
 *
 * UMD: window.ViperWordDiff in the renderer, module.exports in Node.
 */
(function (root) {
    'use strict';

    const MAX_CELLS = 2500000;   // LCS table limit; beyond it the middle is shown as all removed + all added

    function words(s) {
        const t = String(s == null ? '' : s).trim();
        return t ? t.split(/\s+/) : [];
    }

    /** diff(machine, corrected) → [{ t: 'eq' | 'del' | 'ins', w }] (one entry per word) */
    function diff(a, b) {
        const A = words(a), B = words(b);
        const out = [];
        let s = 0;
        while (s < A.length && s < B.length && A[s] === B[s]) s++;
        let ea = A.length, eb = B.length;
        while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
        for (let i = 0; i < s; i++) out.push({ t: 'eq', w: A[i] });
        const a2 = A.slice(s, ea), b2 = B.slice(s, eb);
        const n = a2.length, m = b2.length;
        if (n && m && (n + 1) * (m + 1) <= MAX_CELLS) {
            // dp[i][j] = LCS length of a2[i..] and b2[j..]
            const W = m + 1;
            const dp = new Uint16Array((n + 1) * W);
            for (let i = n - 1; i >= 0; i--) {
                for (let j = m - 1; j >= 0; j--) {
                    dp[i * W + j] = a2[i] === b2[j] ? dp[(i + 1) * W + j + 1] + 1
                        : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
                }
            }
            let i = 0, j = 0;
            while (i < n && j < m) {
                if (a2[i] === b2[j]) { out.push({ t: 'eq', w: a2[i] }); i++; j++; }
                else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) out.push({ t: 'del', w: a2[i++] });
                else out.push({ t: 'ins', w: b2[j++] });
            }
            while (i < n) out.push({ t: 'del', w: a2[i++] });
            while (j < m) out.push({ t: 'ins', w: b2[j++] });
        } else {
            for (const w of a2) out.push({ t: 'del', w });
            for (const w of b2) out.push({ t: 'ins', w });
        }
        for (let i = ea; i < A.length; i++) out.push({ t: 'eq', w: A[i] });
        return out;
    }

    function same(ops) { return ops.every(o => o.t === 'eq'); }

    function counts(ops) {
        const c = { eq: 0, del: 0, ins: 0 };
        for (const o of ops) c[o.t]++;
        return c;
    }

    const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const escHtml = (s) => String(s).replace(/[&<>"']/g, ch => ESC[ch]);

    /**
     * HTML: equal words plain, removed words <s>, added words <b><u>.
     * Runs of the same kind are grouped into one element.
     */
    function toHtml(ops, opt) {
        const o = opt || {};
        const esc = o.esc || escHtml;
        const delCls = o.delClass ? ` class="${o.delClass}"` : '';
        const insCls = o.insClass ? ` class="${o.insClass}"` : '';
        const parts = [];
        let k = 0;
        while (k < ops.length) {
            const t = ops[k].t;
            const run = [];
            while (k < ops.length && ops[k].t === t) run.push(ops[k++].w);
            const txt = esc(run.join(' '));
            if (t === 'eq') parts.push(txt);
            else if (t === 'del') parts.push(`<s${delCls}>${txt}</s>`);
            else parts.push(`<b${insCls}><u>${txt}</u></b>`);
        }
        return parts.join(' ');
    }

    const api = { diff, same, counts, toHtml, words, MAX_CELLS };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.ViperWordDiff = api;
})(typeof window !== 'undefined' ? window : null);
