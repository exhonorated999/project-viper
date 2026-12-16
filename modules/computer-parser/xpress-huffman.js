/**
 * Computer Parser — LZXPRESS Huffman ("Xpress Huffman", LZ77+Huffman) decompression, pure JS (no native code).
 * Used for compressed Windows 10 / 11 Prefetch files (MAM header). Follows the decompression steps in
 * [MS-XCA] section 2.2 (LZ77+Huffman):
 *
 *   decompress(input, outSize[, opt]) → Buffer of exactly outSize bytes, or throws (err.code 'BAD_DATA' / 'TOO_BIG')
 *
 * The input is a series of blocks. Each block starts with a 256-byte table of 512 four-bit code lengths
 * (symbols 0..255 are literal bytes, 256..511 are matches: low 4 bits = length, high 4 bits = offset bit count),
 * followed by a bit stream read as little-endian 16-bit words, most significant bit first. Extra match-length
 * bytes sit in the byte stream between those words. A block decodes up to 65536 output bytes (a match may run
 * past the block end); the next block's table starts where the bit reader stopped.
 *
 * Nothing is guessed: any code that is not in the table, a match before the start of the output, or input that
 * ends early is an error with the input and output positions in the message.
 */
'use strict';

const MAX_OUT = 256 * 1024 * 1024;
const TABLE_BITS = 15;

function bad(msg) { return Object.assign(new Error(msg), { code: 'BAD_DATA' }); }

/**
 * Canonical Huffman decoding table from the 256-byte length table at input[pos].
 * → { table: Int16Array(32768) of symbols (-1 = no code), lens: Uint8Array(512) }
 */
function buildTable(input, pos) {
    const lens = new Uint8Array(512);
    for (let i = 0; i < 256; i++) {
        const b = input[pos + i];
        lens[2 * i] = b & 15;
        lens[2 * i + 1] = b >> 4;
    }
    const table = new Int16Array(1 << TABLE_BITS).fill(-1);
    let code = 0, used = 0;
    for (let len = 1; len <= 15; len++) {
        for (let sym = 0; sym < 512; sym++) {
            if (lens[sym] !== len) continue;
            const span = 1 << (TABLE_BITS - len);
            const start = code << (TABLE_BITS - len);
            if (start + span > table.length) throw bad('The Huffman table at input offset ' + pos + ' is over-full (not a valid code).');
            table.fill(sym, start, start + span);
            code++;
            used++;
        }
        code <<= 1;
    }
    if (!used) throw bad('The Huffman table at input offset ' + pos + ' has no codes.');
    return { table, lens };
}

function decompress(input, outSize, opt) {
    if (!Buffer.isBuffer(input)) throw bad('No input.');
    const max = (opt && opt.maxOut) || MAX_OUT;
    if (!Number.isInteger(outSize) || outSize < 0) throw bad('The stored uncompressed size is not valid.');
    if (outSize > max) throw Object.assign(new Error(`The stored uncompressed size (${outSize} bytes) is over the ${max}-byte limit.`), { code: 'TOO_BIG' });
    const out = Buffer.alloc(outSize);
    const n = input.length;
    let inPos = 0, outPos = 0;
    // The bit reader looks up to 4 bytes ahead of the bits it uses, so the last words may lie past the end of
    // the input; those read as 0. Anything further is input that ends early.
    const r16 = (p) => {
        if (p + 2 <= n) return input[p] | (input[p + 1] << 8);
        if (p + 2 > n + 4) throw bad(`The compressed data ends early (input offset ${p}, output ${outPos} of ${outSize} bytes).`);
        return (p < n ? input[p] : 0) | (p + 1 < n ? input[p + 1] << 8 : 0);
    };

    while (outPos < outSize) {
        if (n - inPos < 256) throw bad(`The compressed data ends before the output is complete (input offset ${inPos}, output ${outPos} of ${outSize} bytes).`);
        const { table, lens } = buildTable(input, inPos);
        let cur = inPos + 256;
        let bits = ((r16(cur) << 16) | r16(cur + 2)) >>> 0;
        cur += 4;
        let extra = 16;
        const blockEnd = Math.min(outPos + 65536, outSize);
        const refill = () => {
            if (extra < 0) {
                bits = (bits | (r16(cur) << (-extra))) >>> 0;
                cur += 2;
                extra += 16;
            }
        };
        while (outPos < blockEnd) {
            const sym = table[bits >>> (32 - TABLE_BITS)];
            if (sym < 0) throw bad(`A code in the compressed data is not in its Huffman table (input offset ${cur}, output ${outPos}).`);
            const len = lens[sym];
            bits = (bits << len) >>> 0;
            extra -= len;
            refill();
            if (sym < 256) { out[outPos++] = sym; continue; }
            const s = sym - 256;
            let mlen = s & 15;
            const obits = s >> 4;
            if (mlen === 15) {
                if (cur >= n) throw bad(`The compressed data ends early (input offset ${cur}, output ${outPos}).`);
                mlen = input[cur++];
                if (mlen === 255) {
                    mlen = r16(cur);
                    cur += 2;
                    if (mlen === 0) {
                        if (cur + 4 > n) throw bad(`The compressed data ends early (input offset ${cur}, output ${outPos}).`);
                        mlen = input.readUInt32LE(cur);
                        cur += 4;
                    }
                    if (mlen < 15) throw bad(`A match length in the compressed data is not valid (input offset ${cur}).`);
                    mlen -= 15;
                }
                mlen += 15;
            }
            mlen += 3;
            let off = 1 << obits;
            if (obits) {
                off += bits >>> (32 - obits);
                bits = (bits << obits) >>> 0;
                extra -= obits;
                refill();
            }
            if (off > outPos) throw bad(`A match points before the start of the output (output ${outPos}, distance ${off}).`);
            // A match may run past the block end; it may not run past the stored size (the rest is not ours to guess).
            const end = Math.min(outPos + mlen, outSize);
            for (let p = outPos; p < end; p++) out[p] = out[p - off];
            outPos = end;
        }
        inPos = cur;
    }
    return out;
}

module.exports = { decompress, buildTable };
