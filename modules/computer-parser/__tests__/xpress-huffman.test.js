/**
 * Computer Parser — xpress-huffman.js (LZXPRESS Huffman decoder), synthetic data only.
 *   node modules/computer-parser/__tests__/xpress-huffman.test.js
 */
'use strict';
const crypto = require('crypto');
const XH = require('../xpress-huffman');
const X = require('./_xpress');
const MS = require('./_xpress-ms');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const code = (fn) => { try { fn(); return null; } catch (e) { return e.code + ': ' + e.message; } };

// ── Windows' own encoder output ──
{
    const inputs = { tiny: Buffer.from('abcdefghijklmnopqrstuvwxyz'), s200k: X.sampleInput(200000, 7) };
    for (const [k, v] of Object.entries(MS)) {
        ok(sha(inputs[k]) === v.sha256, `vector ${k}: the synthetic input is the one Windows compressed`);
        const out = XH.decompress(Buffer.from(v.compressed, 'base64'), v.size);
        ok(out.length === v.size && sha(out) === v.sha256, `vector ${k}: Windows-compressed data decodes exactly (${v.size} bytes)`);
    }
    // the 26 letters: one block, every symbol a literal (MS-XCA's own example input)
    const t = Buffer.from(MS.tiny.compressed, 'base64');
    ok(t.length === 276 && XH.decompress(t, 26).toString() === 'abcdefghijklmnopqrstuvwxyz', 'letters a..z: 256-byte table + bit stream');
}

// ── round trips through the test encoder ──
{
    const noise = (n, s) => { let x = s; const b = Buffer.alloc(n); for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 24; } return b; };
    const cases = [
        ['one byte', Buffer.from([0x7F])],
        ['text', Buffer.from('VIPER synthetic prefetch example. '.repeat(40))],
        ['sample 300k (5 blocks)', X.sampleInput(300000, 11)],
        ['literals only, 3 blocks', X.sampleInput(150000, 5), { noMatches: true }],
        ['run of 140000 (32-bit match length)', Buffer.alloc(140000, 0x41)],
        ['run with 16-bit length', Buffer.concat([Buffer.from('ab'), Buffer.alloc(5000, 0x42)])],
        ['byte-length match (18..269)', Buffer.concat([Buffer.from('xyz'), Buffer.alloc(200, 0x43)])],
        ['noise', noise(70000, 9)],
        ['matches capped at 18 bytes', X.sampleInput(100000, 2), { maxLen: 18 }],
    ];
    for (const [name, input, o] of cases) {
        const c = X.compress(input, o);
        let out = null, err = null;
        try { out = XH.decompress(c, input.length); } catch (e) { err = e.message; }
        ok(out && out.equals(input), 'round trip: ' + name, err || (out && out.length));
    }
    // the 32-bit length path really was used (byte 255, then 0x0000, then a 32-bit length)
    const run = X.compress(Buffer.alloc(140000, 0x41));
    ok(run.length < 300 && run.indexOf(Buffer.from([0xFF, 0, 0])) > 256, 'long run uses the 255 / 0x0000 / 32-bit length form', run.length);
    ok(XH.decompress(Buffer.alloc(0), 0).length === 0, 'empty output needs no input');
}

// ── what it refuses (no guessing) ──
{
    const good = X.compress(X.sampleInput(90000, 4));
    ok(/^BAD_DATA/.test(code(() => XH.decompress(good.subarray(0, good.length - 40), 90000)) || ''), 'input cut short → BAD_DATA');
    ok(/^BAD_DATA/.test(code(() => XH.decompress(good.subarray(0, 200), 90000)) || ''), 'less than a table → BAD_DATA');
    ok(/^BAD_DATA: .*over-full/.test(code(() => XH.decompress(Buffer.alloc(300, 0x11), 10)) || ''), 'every code 1 bit long (over-full table) → BAD_DATA');
    ok(/^BAD_DATA: .*no codes/.test(code(() => XH.decompress(Buffer.alloc(300, 0), 10)) || ''), 'all-zero table → BAD_DATA');
    ok(/^TOO_BIG/.test(code(() => XH.decompress(good, 90000, { maxOut: 1000 })) || ''), 'stored size over the limit → TOO_BIG');
    ok(/^BAD_DATA/.test(code(() => XH.decompress(good, -1)) || ''), 'negative size → BAD_DATA');
    // only symbol 0 has a code: the other half of the table is empty, so a 1 bit is not a code
    const half = Buffer.alloc(264, 0); half[0] = 0x01; half[256] = 0; half[257] = 0x80;
    ok(/not in its Huffman table/.test(code(() => XH.decompress(half, 4)) || ''), 'a code that is not in the table → BAD_DATA', code(() => XH.decompress(half, 4)));
    // a match as the very first symbol points before the start of the output
    const m = Buffer.alloc(264, 0); m[0] = 0x10; m[128] = 0x01; m[257] = 0x80;   // symbol 1 = code 0, symbol 256 (match, length 3, offset 1) = code 1; first bit 1
    ok(/before the start/.test(code(() => XH.decompress(m, 4)) || ''), 'match before the start → BAD_DATA', code(() => XH.decompress(m, 4)));
    // the stored size wins: a longer stream is cut there, never read past
    const short = XH.decompress(X.compress(Buffer.from('abcdefghij'.repeat(10))), 25);
    ok(short.toString() === 'abcdefghij'.repeat(3).slice(0, 25), 'output stops at the stored size');
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
