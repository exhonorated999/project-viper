/**
 * VIPER Shared plist parser (binary bplist00 + XML).
 * ─────────────────────────────────────────────────────────────────────────
 * Moved out of modules/parser-submission/device-dump.js so the phone
 * extraction parsers (GrayKey iOS) use the same, already-tested code.
 *
 *   parsePlist(buf)            → { format: 'binary'|'xml', value }
 *   parseBplist(buf, maxObj)   → value
 *   parseXmlPlist(text)        → value
 *   appleDate(v)               → ms epoch or null for a plist date value
 *
 * Value mapping:
 *   dict → null-prototype object, array → Array, data → Buffer,
 *   date → { __date: <seconds since 2001-01-01 (binary) | ISO string (XML)> },
 *   UID  → { __uid: n }.
 * Bounded: object count, recursion depth and visit count are capped, so a
 * hostile file throws instead of hanging.
 */
'use strict';

function _uintBE(buf, off, n) {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + buf[off + i];
    return v;
}

function parseBplist(buf, maxObjects) {
    if (!buf || buf.length < 40 || buf.toString('latin1', 0, 8) !== 'bplist00') throw new Error('not a binary plist');
    const t = buf.length - 32;
    const offSize = buf[t + 6], refSize = buf[t + 7];
    const numObjects = _uintBE(buf, t + 8, 8), top = _uintBE(buf, t + 16, 8), offTable = _uintBE(buf, t + 24, 8);
    if (!offSize || !refSize || numObjects > (maxObjects || 500000) || offTable + numObjects * offSize > t || top >= numObjects) {
        throw new Error('bad bplist trailer');
    }
    let visits = 0;
    const offset = (i) => {
        if (i >= numObjects) throw new Error('bad ref');
        const o = _uintBE(buf, offTable + i * offSize, offSize);
        if (o >= t) throw new Error('bad offset');
        return o;
    };
    const lenAt = (pos, lo) => {
        if (lo !== 0xF) return [lo, pos + 1];
        const m = buf[pos + 1];
        const n = 1 << (m & 0xF);
        return [_uintBE(buf, pos + 2, n), pos + 2 + n];
    };
    function obj(i, depth) {
        if (depth > 64 || ++visits > 400000) throw new Error('bplist too deep');
        const pos = offset(i);
        const marker = buf[pos], hi = marker >> 4, lo = marker & 0xF;
        switch (hi) {
            case 0x0: return lo === 8 ? false : lo === 9 ? true : null;
            case 0x1: {
                const n = 1 << lo;
                if (n === 8) return Number(buf.readBigInt64BE(pos + 1));
                if (n === 16) return Number(buf.readBigInt64BE(pos + 9));
                return _uintBE(buf, pos + 1, n);
            }
            case 0x2: return lo === 2 ? buf.readFloatBE(pos + 1) : buf.readDoubleBE(pos + 1);
            case 0x3: return { __date: buf.readDoubleBE(pos + 1) };
            case 0x4: { const [len, s] = lenAt(pos, lo); return buf.slice(s, s + len); }
            case 0x5: { const [len, s] = lenAt(pos, lo); return buf.toString('latin1', s, s + len); }
            case 0x6: {
                const [len, s] = lenAt(pos, lo);
                const b = Buffer.from(buf.slice(s, s + len * 2));
                b.swap16();
                return b.toString('utf16le');
            }
            case 0x7: { const [len, s] = lenAt(pos, lo); return buf.toString('utf8', s, s + len); }
            case 0x8: return { __uid: _uintBE(buf, pos + 1, lo + 1) };
            case 0xA: case 0xC: {
                const [len, s] = lenAt(pos, lo);
                const arr = [];
                for (let k = 0; k < len; k++) arr.push(obj(_uintBE(buf, s + k * refSize, refSize), depth + 1));
                return arr;
            }
            case 0xD: {
                const [len, s] = lenAt(pos, lo);
                const d = Object.create(null);
                for (let k = 0; k < len; k++) {
                    const key = obj(_uintBE(buf, s + k * refSize, refSize), depth + 1);
                    d[String(key)] = obj(_uintBE(buf, s + (len + k) * refSize, refSize), depth + 1);
                }
                return d;
            }
            default: return null;
        }
    }
    return obj(top, 0);
}

function _xmlUnescape(s) {
    return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
        const l = e.toLowerCase();
        if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'amp') return '&';
        if (l === 'quot') return '"'; if (l === 'apos') return "'";
        const code = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
        try { return String.fromCodePoint(code); } catch { return ''; }
    });
}

function parseXmlPlist(text) {
    const src = String(text).replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<!DOCTYPE[^>]*>/gi, '');
    const re = /<(\/)?([A-Za-z]+)[^>]*?(\/)?>|([^<]+)/g;
    const stack = [{ tag: 'root', kids: [], text: '' }];
    const LEAF = new Set(['string', 'key', 'integer', 'real', 'date', 'data']);
    const build = (node) => {
        switch (node.tag) {
            case 'dict': {
                const d = Object.create(null);
                for (let i = 0; i + 1 < node.kids.length; i += 2) {
                    const k = node.kids[i];
                    d[k && k.__key != null ? k.__key : String(i)] = node.kids[i + 1];
                }
                return d;
            }
            case 'array': return node.kids;
            case 'key': return { __key: _xmlUnescape(node.text) };
            case 'string': return _xmlUnescape(node.text);
            case 'integer': return parseInt(node.text, 10) || 0;
            case 'real': return parseFloat(node.text) || 0;
            case 'date': return { __date: node.text.trim() };
            case 'data': return Buffer.from(node.text.replace(/\s+/g, ''), 'base64');
            case 'true': return true;
            case 'false': return false;
            case 'plist': return node.kids[0];
            default: return null;
        }
    };
    let m, steps = 0;
    while ((m = re.exec(src))) {
        if (++steps > 2000000) throw new Error('plist too large');
        const top = stack[stack.length - 1];
        if (m[4] != null) { if (LEAF.has(top.tag)) top.text += m[4]; continue; }
        const tag = m[2].toLowerCase();
        if (m[3]) { top.kids.push(build({ tag, kids: [], text: '' })); continue; }
        if (!m[1]) { stack.push({ tag, kids: [], text: '' }); if (stack.length > 200) throw new Error('plist too deep'); continue; }
        if (stack.length > 1) {
            const node = stack.pop();
            stack[stack.length - 1].kids.push(build(node));
        }
    }
    const root = stack[0].kids;
    return root.length ? root[root.length - 1] : null;
}

function parsePlist(buf) {
    if (buf.length >= 8 && buf.toString('latin1', 0, 8) === 'bplist00') return { format: 'binary', value: parseBplist(buf) };
    const text = buf.toString('utf8');
    if (/<plist[\s>]/.test(text.slice(0, 4096))) return { format: 'xml', value: parseXmlPlist(text) };
    throw new Error('not a plist');
}

/** Apple reference date (2001-01-01T00:00:00Z) in ms since the Unix epoch. */
const APPLE_EPOCH_MS = 978307200000;

/**
 * A plist date value → ms epoch. Accepts the { __date } wrapper (binary:
 * seconds since 2001; XML: ISO text), a bare number of seconds since 2001,
 * or a Date. null for anything else.
 */
function appleDate(v) {
    if (v == null) return null;
    if (v instanceof Date) return isNaN(v.getTime()) ? null : v.getTime();
    if (typeof v === 'object' && v.__date !== undefined) v = v.__date;
    if (typeof v === 'number' && isFinite(v)) return Math.round(APPLE_EPOCH_MS + v * 1000);
    if (typeof v === 'string') { const t = Date.parse(v); return isNaN(t) ? null : t; }
    return null;
}

module.exports = { parseBplist, parseXmlPlist, parsePlist, appleDate, APPLE_EPOCH_MS };
