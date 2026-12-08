/**
 * Android /data/system/packages.xml reader.
 *
 * Installed-apps source for Android extractions that have no Cellebrite
 * InstalledAppsList.txt (GrayKey dumps). Android 12+ writes the file as ABX
 * (Android Binary XML, magic "ABX\0"); older releases write plain text XML.
 *
 *   decodeAbx(buf)       → { ok, error?, events }   never throws
 *   parsePackagesXml(buf) → { success, format, apps, errors }   never throws
 *
 * Output app shape matches parseInstalledAppsList() in cellebrite-parser.js.
 * Timestamps are epoch milliseconds (null when absent).
 */
'use strict';

// Token types (high nibble) and commands (low nibble), per AOSP
// BinaryXmlSerializer / BinaryXmlPullParser. Types are 1-based: TYPE_NULL = 1 << 4.
const TYPE = {
    NULL: 1, STRING: 2, STRING_INTERNED: 3, BYTES_HEX: 4, BYTES_BASE64: 5,
    INT: 6, INT_HEX: 7, LONG: 8, LONG_HEX: 9, FLOAT: 10, DOUBLE: 11,
    BOOLEAN_TRUE: 12, BOOLEAN_FALSE: 13,
};
const CMD = {
    START_DOCUMENT: 0, END_DOCUMENT: 1, START_TAG: 2, END_TAG: 3, TEXT: 4,
    CDSECT: 5, ENTITY_REF: 6, IGNORABLE_WHITESPACE: 7, PROCESSING_INSTRUCTION: 8,
    COMMENT: 9, DOCDECL: 10, ATTRIBUTE: 15,
};
const TEXT_CMDS = new Set([CMD.TEXT, CMD.CDSECT, CMD.ENTITY_REF, CMD.IGNORABLE_WHITESPACE,
    CMD.PROCESSING_INSTRUCTION, CMD.COMMENT, CMD.DOCDECL]);
const PKG_TAGS = new Set(['package', 'updated-package']);
const SYSTEM_PATH_RE = /^\/(system|system_ext|product|vendor|apex)(\/|$)/;

function isAbx(buf) {
    return !!buf && buf.length >= 4 && buf[0] === 0x41 && buf[1] === 0x42 && buf[2] === 0x58 && buf[3] === 0x00;
}

/**
 * Decode an ABX buffer into SAX-style events:
 *   { kind:'start', name, attrs:{} } | { kind:'end', name } | { kind:'text', text }
 * Attribute values: string | number | boolean | null (bytes are hex/base64 strings).
 */
function decodeAbx(buf) {
    const events = [];
    try {
        if (!isAbx(buf)) return { ok: false, error: 'not an ABX buffer', events };
        let pos = 4;
        const need = (n) => {
            if (pos + n > buf.length) throw new Error('truncated at byte ' + pos + ' (need ' + n + ')');
        };
        const u8 = () => { need(1); return buf[pos++]; };
        const u16 = () => { need(2); const v = buf.readUInt16BE(pos); pos += 2; return v; };
        const i32 = () => { need(4); const v = buf.readInt32BE(pos); pos += 4; return v; };
        const i64 = () => { need(8); const v = buf.readBigInt64BE(pos); pos += 8; return Number(v); };
        const f32 = () => { need(4); const v = buf.readFloatBE(pos); pos += 4; return v; };
        const f64 = () => { need(8); const v = buf.readDoubleBE(pos); pos += 8; return v; };
        const bytes = () => {
            const len = u16(); need(len);
            const b = buf.subarray(pos, pos + len); pos += len; return b;
        };

        // Modified UTF-8 (u16 BE byte length, then bytes).
        const readUtf = () => {
            const len = u16(); need(len);
            const end = pos + len;
            let s = '';
            while (pos < end) {
                const b = buf[pos++];
                let c;
                if (b < 0x80) {
                    c = b;
                } else if ((b & 0xE0) === 0xC0) {
                    if (pos + 1 > end) throw new Error('bad UTF-8 sequence at byte ' + pos);
                    c = ((b & 0x1F) << 6) | (buf[pos++] & 0x3F);
                } else if ((b & 0xF0) === 0xE0) {
                    if (pos + 2 > end) throw new Error('bad UTF-8 sequence at byte ' + pos);
                    c = ((b & 0x0F) << 12) | ((buf[pos] & 0x3F) << 6) | (buf[pos + 1] & 0x3F);
                    pos += 2;
                } else {
                    throw new Error('bad UTF-8 lead byte at byte ' + (pos - 1));
                }
                s += String.fromCharCode(c);
            }
            return s;
        };

        const table = [];
        const readInterned = () => {
            const idx = u16();
            if (idx === 0xFFFF) {
                const s = readUtf();
                table.push(s);
                return s;
            }
            if (idx >= table.length) throw new Error('interned index ' + idx + ' out of range');
            return table[idx];
        };

        const readValue = (type) => {
            switch (type) {
                case TYPE.NULL: return null;
                case TYPE.STRING: return readUtf();
                case TYPE.STRING_INTERNED: return readInterned();
                case TYPE.BYTES_HEX: return bytes().toString('hex');
                case TYPE.BYTES_BASE64: return bytes().toString('base64');
                case TYPE.INT:
                case TYPE.INT_HEX: return i32();
                case TYPE.LONG:
                case TYPE.LONG_HEX: return i64();
                case TYPE.FLOAT: return f32();
                case TYPE.DOUBLE: return f64();
                case TYPE.BOOLEAN_TRUE: return true;
                case TYPE.BOOLEAN_FALSE: return false;
                default: throw new Error('unknown value type ' + type);
            }
        };

        let current = null;
        let sawEnd = false;
        while (!sawEnd) {
            if (pos >= buf.length) throw new Error('truncated: no END_DOCUMENT');
            const tok = u8();
            const type = tok >> 4;
            const cmd = tok & 0x0F;
            if (cmd === CMD.START_DOCUMENT) continue;
            if (cmd === CMD.END_DOCUMENT) { sawEnd = true; break; }
            if (cmd === CMD.START_TAG) {
                current = { kind: 'start', name: readInterned(), attrs: {} };
                events.push(current);
            } else if (cmd === CMD.END_TAG) {
                events.push({ kind: 'end', name: readInterned() });
                current = null;
            } else if (cmd === CMD.ATTRIBUTE) {
                const name = readInterned();
                const value = readValue(type);
                if (!current) throw new Error('attribute outside a tag');
                current.attrs[name] = value;
            } else if (TEXT_CMDS.has(cmd)) {
                events.push({ kind: 'text', text: readUtf() });
            } else {
                throw new Error('unknown command ' + cmd);
            }
        }
        return { ok: true, events };
    } catch (e) {
        return { ok: false, error: e.message, events };
    }
}

function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, g) => {
        const named = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
        if (named[g] !== undefined) return named[g];
        const cp = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        return cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
    });
}

// Plain-text packages.xml: collect attribute maps of <package> / <updated-package> start tags.
function textPackageRecords(text) {
    const out = [];
    const tagRe = /<(package|updated-package)(?=[\s/>])([^>]*)>/g;
    const attrRe = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = tagRe.exec(text)) !== null) {
        const attrs = {};
        attrRe.lastIndex = 0;
        let a;
        while ((a = attrRe.exec(m[2])) !== null) {
            attrs[a[1]] = decodeEntities(a[2] !== undefined ? a[2] : a[3]);
        }
        out.push(attrs);
    }
    return out;
}

const str = (v) => (v === undefined || v === null) ? '' : String(v);

// Epoch ms. ABX carries a numeric value; text XML carries hex strings.
function toMs(v) {
    let n = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^[0-9a-f]+$/i.test(v)) n = parseInt(v, 16);
    return (n && isFinite(n) && n > 0) ? n : null;
}

function toUid(attrs) {
    const v = attrs.userId !== undefined ? attrs.userId : attrs.sharedUserId;
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return parseInt(v, 10);
    return null;
}

function toApp(attrs) {
    const packageName = str(attrs.name);
    const codePath = str(attrs.codePath);
    const versionName = str(attrs.versionName);
    return {
        packageName,
        displayName: '',
        version: versionName || str(attrs.version),
        // Modern packages.xml writes first-install time as `ft`; `it` is the legacy name.
        installedAt: toMs(attrs.it) ?? toMs(attrs.ft),
        updatedAt: toMs(attrs.ut),
        installer: str(attrs.installer) || str(attrs.installInitiator),
        codePath,
        isSystem: SYSTEM_PATH_RE.test(codePath),
        uid: toUid(attrs),
        hasDataOnDisk: null,
        dataPath: '',
    };
}

/**
 * Parse packages.xml (ABX or plain text) into the Cellebrite app shape.
 * @param {Buffer|Uint8Array|string} input
 * @returns {{success:boolean, format:string, apps:Array, errors:string[]}}
 */
function parsePackagesXml(input) {
    const errors = [];
    try {
        let buf;
        if (Buffer.isBuffer(input)) buf = input;
        else if (input instanceof Uint8Array) buf = Buffer.from(input);
        else if (typeof input === 'string') buf = Buffer.from(input, 'utf8');
        else return { success: false, format: 'unknown', apps: [], errors: ['no data'] };

        let format, records = [], rootSeen = false, decodeOk = true;
        if (isAbx(buf)) {
            format = 'abx';
            const r = decodeAbx(buf);
            for (const ev of r.events) {
                if (ev.kind !== 'start') continue;
                if (ev.name === 'packages') rootSeen = true;
                if (PKG_TAGS.has(ev.name)) records.push(ev.attrs);
            }
            if (!r.ok) { decodeOk = false; errors.push('ABX decode: ' + r.error); }
        } else {
            format = 'text';
            const text = buf.toString('utf8');
            rootSeen = /<packages(?=[\s>/])/.test(text);
            records = textPackageRecords(text);
        }

        const byName = new Map();
        for (const attrs of records) {
            if (!attrs.name) { errors.push('package element without name skipped'); continue; }
            const app = toApp(attrs);
            if (!byName.has(app.packageName)) byName.set(app.packageName, app);
        }
        const apps = [...byName.values()].sort((a, b) =>
            a.packageName < b.packageName ? -1 : a.packageName > b.packageName ? 1 : 0);

        const success = apps.length > 0 || (decodeOk && rootSeen);
        if (!success) errors.push('no <packages> root or package entries found');
        return { success, format, apps, errors };
    } catch (e) {
        errors.push(e.message);
        return { success: false, format: 'unknown', apps: [], errors };
    }
}

module.exports = { decodeAbx, parsePackagesXml };
