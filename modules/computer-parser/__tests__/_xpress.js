/**
 * Test helper (synthetic data only): a small LZXPRESS Huffman ENCODER and a deterministic sample input, so the
 * decoder (xpress-huffman.js) and compressed Prefetch fixtures can be tested without real files.
 *   compress(buf[, { noMatches, maxLen }]) → Buffer   (blocks of 65536 output bytes, as [MS-XCA] 2.2 describes)
 *   sampleInput(n, seed) → Buffer                       (text, repeats, long runs and noise; same bytes every time)
 * The encoder is plain greedy LZ77 with a 3-byte hash and length-limited (15-bit) canonical Huffman codes.
 */
'use strict';

function huffLengths(freq, maxBits) {
    let f = freq.slice();
    for (;;) {
        const nodes = [];
        f.forEach((c, s) => { if (c > 0) nodes.push({ c, s, kids: null }); });
        const lens = new Array(f.length).fill(0);
        if (nodes.length === 0) return lens;
        if (nodes.length === 1) { lens[nodes[0].s] = 1; lens[nodes[0].s === 0 ? 1 : 0] = 1; return lens; }
        let heap = nodes.slice();
        while (heap.length > 1) {
            heap.sort((a, b) => a.c - b.c);
            const a = heap.shift(), b = heap.shift();
            heap.push({ c: a.c + b.c, s: -1, kids: [a, b] });
        }
        let max = 0;
        const walk = (n, d) => { if (n.kids) { walk(n.kids[0], d + 1); walk(n.kids[1], d + 1); } else { lens[n.s] = d; max = Math.max(max, d); } };
        walk(heap[0], 0);
        if (max <= maxBits) return lens;
        f = f.map((c) => (c > 0 ? (c >> 1) | 1 : 0));
    }
}
function canonCodes(lens) {
    const codes = new Array(lens.length).fill(0);
    let code = 0;
    for (let len = 1; len <= 15; len++) {
        for (let s = 0; s < lens.length; s++) if (lens[s] === len) codes[s] = code++;
        code <<= 1;
    }
    return codes;
}

/** Greedy LZ77 tokens: { lit } or { len, off }. */
function tokenize(buf, o) {
    const toks = [];
    const maxLen = (o && o.maxLen) || Infinity;
    if (o && o.noMatches) { for (const b of buf) toks.push({ lit: b }); return toks; }
    const head = new Map();
    let i = 0;
    while (i < buf.length) {
        let best = 0, bestOff = 0;
        if (i + 3 <= buf.length) {
            const k = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16);
            const cands = head.get(k) || [];
            for (let c = cands.length - 1, tries = 0; c >= 0 && tries < 16; c--, tries++) {
                const p = cands[c];
                const off = i - p;
                if (off > 65535) break;
                let l = 0;
                while (i + l < buf.length && buf[p + l] === buf[i + l] && l < maxLen) l++;
                if (l > best) { best = l; bestOff = off; }
            }
            if (!head.has(k)) head.set(k, []);
            const arr = head.get(k);
            arr.push(i);
            if (arr.length > 64) arr.shift();
        }
        if (best >= 3) {
            toks.push({ len: best, off: bestOff });
            for (let j = 1; j < best && i + j + 3 <= buf.length; j++) {
                if (j > 64) break;   // index only the start of long matches
                const k = buf[i + j] | (buf[i + j + 1] << 8) | (buf[i + j + 2] << 16);
                if (!head.has(k)) head.set(k, []);
                head.get(k).push(i + j);
            }
            i += best;
        } else { toks.push({ lit: buf[i] }); i++; }
    }
    return toks;
}
const symOf = (t) => {
    if (t.lit != null) return t.lit;
    const obits = 31 - Math.clz32(t.off);
    return 256 + Math.min(t.len - 3, 15) + (obits << 4);
};

function compress(buf, o) {
    const toks = tokenize(buf, o);
    const out = [];
    let ti = 0, outPos = 0;
    const blocks = [];
    while (ti < toks.length || blocks.length === 0) {
        const start = outPos, list = [];
        while (ti < toks.length && outPos < start + 65536) {
            const t = toks[ti++];
            list.push(t);
            outPos += t.lit != null ? 1 : t.len;
        }
        blocks.push(list);
        if (ti >= toks.length) break;
    }
    const bytes = [];
    for (let bi = 0; bi < blocks.length; bi++) {
        const list = blocks[bi];
        const freq = new Array(512).fill(0);
        for (const t of list) freq[symOf(t)]++;
        if (bi === blocks.length - 1) freq[256]++;   // end-of-data symbol (never read by a decoder that stops at the size)
        const lens = huffLengths(freq, 15);
        const codes = canonCodes(lens);
        const base = bytes.length;
        for (let i = 0; i < 256; i++) bytes.push((lens[2 * i] & 15) | ((lens[2 * i + 1] & 15) << 4));
        // bit writer mirrored from the decoder: two reserved 16-bit slots ahead, extra bytes after them
        let slot1 = bytes.length; bytes.push(0, 0);
        let slot2 = bytes.length; bytes.push(0, 0);
        let acc = 0, free = 16;
        const put16 = (at, v) => { bytes[at] = v & 0xFF; bytes[at + 1] = (v >> 8) & 0xFF; };
        const writeBits = (n, v) => {
            if (!n) return;
            if (free >= n) { acc = ((acc << n) | v) & 0xFFFF; free -= n; return; }
            const hi = n - free;
            acc = ((acc << free) | (v >>> hi)) & 0xFFFF;
            put16(slot1, acc);
            slot1 = slot2; slot2 = bytes.length; bytes.push(0, 0);
            acc = v & ((1 << hi) - 1);
            free = 16 - hi;
        };
        const emit = (sym) => writeBits(lens[sym], codes[sym]);
        for (const t of list) {
            const sym = symOf(t);
            emit(sym);
            if (t.lit != null) continue;
            const l = t.len - 3;
            if (l >= 15) {
                if (l - 15 < 255) bytes.push(l - 15);
                else {
                    bytes.push(255);
                    if (l < 65536) bytes.push(l & 0xFF, l >> 8);
                    else bytes.push(0, 0, l & 0xFF, (l >> 8) & 0xFF, (l >> 16) & 0xFF, (l >>> 24) & 0xFF);
                }
            }
            const obits = 31 - Math.clz32(t.off);
            writeBits(obits, t.off - (1 << obits));
        }
        if (bi === blocks.length - 1) emit(256);
        // flush: the open word, then the reserved one (zero)
        put16(slot1, (acc << free) & 0xFFFF);
        put16(slot2, 0);
        void base;
    }
    return Buffer.from(bytes);
}

/** Deterministic mixed sample (no real data): words, repeats, a long run, noise. */
function sampleInput(n, seed) {
    let x = (seed >>> 0) || 1;
    const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x; };
    const words = ['example', 'prefetch', 'volume', 'windows', 'synthetic', 'record', 'only', 'test', 'data', 'viper', '\\DEVICE\\HARDDISKVOLUME2\\', '.DLL', '.EXE', '\0', '\r\n'];
    const out = Buffer.alloc(n + 80000);
    let len = 0;
    while (len < n) {
        const k = rnd() % 10;
        if (k < 5) len += out.write(words[rnd() % words.length] + ' ', len, 'latin1');
        else if (k < 7) { const m = 1 + (rnd() % 40); for (let i = 0; i < m; i++) out[len++] = rnd() & 0xFF; }
        else if (k < 9 && len > 64) { const from = rnd() % len; const m = Math.min(len - from, 3 + (rnd() % 300)); out.copy(out, len, from, from + m); len += m; }
        else { const m = rnd() % 60 === 0 ? 70000 : 1 + (rnd() % 600); out.fill(rnd() & 0xFF, len, len + m); len += m; }
    }
    return Buffer.from(out.subarray(0, n));
}

module.exports = { compress, sampleInput, huffLengths, canonCodes };
