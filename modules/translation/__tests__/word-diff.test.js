/**
 * Word-level difference (spec 5.7). Example sentences only.
 * Run: node modules\translation\__tests__\word-diff.test.js
 */
'use strict';
const WD = require('../word-diff.js');

let pass = 0, fail = 0;
function ok(label, cond, extra) {
    if (cond) { pass++; console.log('PASS ' + label); }
    else { fail++; console.log('FAIL ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : '')); }
}
const sig = (ops) => ops.map(o => (o.t === 'eq' ? '' : o.t === 'del' ? '-' : '+') + o.w).join(' ');

{
    const ops = WD.diff('See you tomorrow at the place', 'See you tomorrow at the warehouse');
    ok('replace one word: removed before added', sig(ops) === 'See you tomorrow at the -place +warehouse', sig(ops));
    ok('not same', !WD.same(ops));
    ok('counts', JSON.stringify(WD.counts(ops)) === JSON.stringify({ eq: 5, del: 1, ins: 1 }), WD.counts(ops));
}
{
    const ops = WD.diff('bring the money', 'bring all the money');
    ok('insert', sig(ops) === 'bring +all the money', sig(ops));
}
{
    const ops = WD.diff('bring all the money now', 'bring the money');
    ok('delete (middle and end)', sig(ops) === 'bring -all the money -now', sig(ops));
}
{
    const ops = WD.diff('see you, ok', 'see you. ok');
    ok('punctuation stays attached: "you," vs "you." is a changed word', sig(ops) === 'see -you, +you. ok', sig(ops));
}
{
    const ops = WD.diff('Hello there', 'hello there');
    ok('case-sensitive', sig(ops) === '-Hello +hello there', sig(ops));
}
{
    const ops = WD.diff('same   words\nhere ', ' same words here');
    ok('identical words (whitespace differs) → same', WD.same(ops) && ops.length === 3, ops);
}
{
    ok('empty machine → all added', sig(WD.diff('', 'new text')) === '+new +text');
    ok('empty correction → all removed', sig(WD.diff('old text', '')) === '-old -text');
    ok('both empty → no ops', WD.diff('', '').length === 0 && WD.same([]));
    ok('null-safe', WD.diff(null, undefined).length === 0);
}
{
    const ops = WD.diff('a b c d e', 'x y z');
    ok('full rewrite → all removed then all added', sig(ops) === '-a -b -c -d -e +x +y +z', sig(ops));
}
{
    // LCS picks the longest common run, not the first match.
    const ops = WD.diff('the cat sat on the mat', 'the dog sat on the mat');
    ok('LCS middle change', sig(ops) === 'the -cat +dog sat on the mat', sig(ops));
    const ops2 = WD.diff('a b a b', 'b a b a');
    const c = WD.counts(ops2);
    ok('LCS length 3 for abab/baba', c.eq === 3 && c.del === 1 && c.ins === 1, sig(ops2));
}
{
    const ops = WD.diff('meet <b> & "go"', 'meet <i> & "go"');
    const h = WD.toHtml(ops);
    ok('toHtml escapes and marks', h === 'meet <s>&lt;b&gt;</s> <b><u>&lt;i&gt;</u></b> &amp; &quot;go&quot;', h);
    const h2 = WD.toHtml(WD.diff('one two three', 'one four five three'), { delClass: 'd', insClass: 'i' });
    ok('toHtml groups runs + classes', h2 === 'one <s class="d">two</s> <b class="i"><u>four five</u></b> three', h2);
    ok('toHtml custom esc', WD.toHtml(WD.diff('a', 'b'), { esc: s => '[' + s + ']' }) === '<s>[a]</s> <b><u>[b]</u></b>');
}
{
    // Too large for the LCS table → middle shown as removed + added; prefix/suffix still equal.
    const big = n => Array.from({ length: n }, (_, i) => 'w' + i).join(' ');
    const a = 'start ' + big(2000) + ' end';
    const b = 'start ' + big(2000).split(' ').reverse().join(' ') + ' end';
    const t0 = Date.now();
    const ops = WD.diff(a, b);
    const c = WD.counts(ops);
    ok('large input: prefix/suffix equal, rest replaced, fast', ops[0].w === 'start' && ops[0].t === 'eq' && ops[ops.length - 1].w === 'end'
        && c.eq >= 2 && c.del + c.eq === 2002 && c.ins + c.eq === 2002 && Date.now() - t0 < 2000, [c, Date.now() - t0]);
    const mid = 'x ' + big(1200) + ' y';
    const mid2 = 'x ' + big(1200).replace('w600', 'CHANGED') + ' y';
    const ops3 = WD.diff(mid, mid2);
    ok('long text, one change → one del + one ins', JSON.stringify(WD.counts(ops3)) === JSON.stringify({ eq: 1201, del: 1, ins: 1 }), WD.counts(ops3));
}
{
    // Chinese has no spaces: a correction of English output still diffs by English words.
    const ops = WD.diff('I love you 520', 'I love you');
    ok('number homophone removed', sig(ops) === 'I love you -520', sig(ops));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
