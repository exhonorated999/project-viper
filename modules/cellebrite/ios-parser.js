/**
 * Cellebrite — iOS parsers (GrayKey / iOS extraction)
 * ─────────────────────────────────────────────────────────────────────────
 * Emits the SAME record shapes as the Android parsers in cellebrite-parser.js
 * so the existing Calls / Messages / Contacts panes render iOS data unchanged.
 *
 *   parseIosSmsDb(sms.db)                    → { success, data, threads, errors }
 *   parseIosAddressBook(AddressBook.sqlitedb) → { success, data, errors }
 *   parseIosCallHistory(CallHistory.storedata) → { success, data, errors }
 *   decodeTypedstreamText(attributedBody)    → string | null (never throws)
 *
 * Parsers are PURE: they receive a path and never touch IPC or UI state.
 * Schema drift is handled with PRAGMA-driven column picks; missing optional
 * columns yield NULL, never an exception.
 */

const fs = require('fs');

let _bsqlite = null;
function _sqlite() {
    if (_bsqlite) return _bsqlite;
    _bsqlite = require('better-sqlite3');
    return _bsqlite;
}

// Apple epoch: 2001-01-01T00:00:00Z in Unix ms.
const APPLE_EPOCH_MS = 978307200000;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000');

// Apple dates are seconds since 2001 (older) or nanoseconds (iOS 11+ sms.db).
function _appleMs(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    if (!isFinite(n) || n === 0) return null;
    if (Math.abs(n) > 1e12) return Math.round(n / 1e6) + APPLE_EPOCH_MS;
    return Math.round(n * 1000) + APPLE_EPOCH_MS;
}

function _text(v) {
    if (v == null) return '';
    if (Buffer.isBuffer(v)) return v.toString('utf8').replace(/\0+$/, '').trim();
    return String(v).trim();
}

// AddressBook multivalue labels are wrapped: "_$!<Mobile>!$_" → "Mobile".
function _iosLabel(v) {
    const s = _text(v);
    const m = /^_\$!<(.*)>!\$_$/.exec(s);
    return m ? m[1] : s;
}

// sms.db attachment paths → zip-relative paths under the extraction root.
function _iosAttachPath(filename) {
    const s = _text(filename);
    if (!s) return '';
    if (s.startsWith('~/')) return 'private/var/mobile/' + s.slice(2);
    if (s.startsWith('/private/')) return s.slice(1);
    return s.replace(/^\/+/, '');
}

function _tables(db) {
    return new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
}
function _cols(db, table) {
    return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(r => r.name));
}
// Select a column if present, else a typed NULL with the same alias.
function _sel(cols, alias, name) {
    return cols.has(name) ? `${alias}."${name}" AS "${name}"` : `NULL AS "${name}"`;
}

// Shared open path: existence → SQLite magic → readonly open → fn(db) → close.
function _runDb(sqlitePath, emptyResult, fn) {
    if (!sqlitePath || !fs.existsSync(sqlitePath)) {
        return { ...emptyResult, success: false, errors: ['db path missing'] };
    }
    try {
        const fd = fs.openSync(sqlitePath, 'r');
        const head = Buffer.alloc(SQLITE_MAGIC.length);
        fs.readSync(fd, head, 0, head.length, 0);
        fs.closeSync(fd);
        if (!head.equals(SQLITE_MAGIC)) {
            return { ...emptyResult, success: false, errors: ['db is encrypted or corrupt (no SQLite magic)'], skipped: [{ path: sqlitePath, reason: 'encrypted-or-corrupt' }] };
        }
    } catch (e) {
        return { ...emptyResult, success: false, errors: ['cannot read db: ' + e.message] };
    }

    let db = null;
    try {
        const Sqlite = _sqlite();
        db = new Sqlite(sqlitePath, { readonly: true, fileMustExist: true });
        return fn(db);
    } catch (e) {
        return { ...emptyResult, success: false, errors: [e.message] };
    } finally {
        if (db) { try { db.close(); } catch (_) {} }
    }
}

// ─── typedstream (NSAttributedString) text recovery ─────────────────────
// iOS 13+ often leaves message.text NULL and stores the body in
// attributedBody as an NSKeyedArchiver typedstream. The plain text sits
// after the NSString class marker, introduced by '+' (0x2B) and a length:
//   <0x80  → 1-byte length, 0x81 → 2-byte LE, 0x82 → 4-byte LE.
function decodeTypedstreamText(buf) {
    try {
        if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
        for (const marker of ['NSString', 'NSMutableString']) {
            const mi = buf.indexOf(marker, 0, 'latin1');
            if (mi < 0) continue;
            const plus = buf.indexOf(0x2b, mi + marker.length);
            if (plus < 0 || plus + 2 > buf.length) continue;
            const lenByte = buf[plus + 1];
            let len;
            let start;
            if (lenByte === 0x81) {
                if (plus + 4 > buf.length) continue;
                len = buf.readUInt16LE(plus + 2);
                start = plus + 4;
            } else if (lenByte === 0x82) {
                if (plus + 6 > buf.length) continue;
                len = buf.readUInt32LE(plus + 2);
                start = plus + 6;
            } else if (lenByte < 0x80) {
                len = lenByte;
                start = plus + 2;
            } else {
                continue;
            }
            if (start + len > buf.length) continue;
            return buf.subarray(start, start + len).toString('utf8');
        }
        return null;
    } catch (_) {
        return null;
    }
}

// ─── sms.db ─────────────────────────────────────────────────────────────
const _IOS_KINDS = { imessage: 'iMessage', sms: 'SMS', rcs: 'RCS' };

function parseIosSmsDb(sqlitePath) {
    return _runDb(sqlitePath, { data: [], threads: [] }, (db) => {
        const tables = _tables(db);
        if (!tables.has('message')) {
            return { success: true, data: [], threads: [], errors: ['no message table in this db'] };
        }

        const handleById = new Map();
        if (tables.has('handle')) {
            for (const r of db.prepare(`SELECT ROWID AS hid, ${_sel(_cols(db, 'handle'), 'h', 'id')} FROM handle h`).all()) {
                handleById.set(r.hid, _text(r.id));
            }
        }

        const chatById = new Map();
        if (tables.has('chat')) {
            const cc = _cols(db, 'chat');
            for (const r of db.prepare(`SELECT ROWID AS cid, ${_sel(cc, 'c', 'display_name')} FROM chat c`).all()) {
                chatById.set(r.cid, { name: _text(r.display_name) });
            }
        }

        const chatHandles = new Map(); // chat ROWID → [handle id strings]
        if (tables.has('chat_handle_join')) {
            for (const r of db.prepare(`SELECT chat_id, handle_id FROM chat_handle_join`).all()) {
                const addr = handleById.get(r.handle_id);
                if (!addr) continue;
                let arr = chatHandles.get(r.chat_id);
                if (!arr) { arr = []; chatHandles.set(r.chat_id, arr); }
                if (!arr.includes(addr)) arr.push(addr);
            }
        }

        const msgChat = new Map(); // message ROWID → chat ROWID
        if (tables.has('chat_message_join')) {
            for (const r of db.prepare(`SELECT message_id, chat_id FROM chat_message_join`).all()) {
                if (!msgChat.has(r.message_id)) msgChat.set(r.message_id, r.chat_id);
            }
        }

        const attByMsg = new Map();
        if (tables.has('message_attachment_join') && tables.has('attachment')) {
            const ac = _cols(db, 'attachment');
            const attById = new Map();
            const attSql = `SELECT a.ROWID AS aid, ${['filename', 'mime_type', 'transfer_name', 'total_bytes'].map(c => _sel(ac, 'a', c)).join(', ')} FROM attachment a`;
            for (const r of db.prepare(attSql).all()) attById.set(r.aid, r);
            for (const r of db.prepare(`SELECT message_id, attachment_id FROM message_attachment_join`).all()) {
                const a = attById.get(r.attachment_id);
                if (!a) continue;
                let arr = attByMsg.get(r.message_id);
                if (!arr) { arr = []; attByMsg.set(r.message_id, arr); }
                arr.push({
                    id: String(r.attachment_id),
                    contentType: _text(a.mime_type),
                    name: _text(a.transfer_name),
                    dataPath: _iosAttachPath(a.filename),
                    size: a.total_bytes != null ? Number(a.total_bytes) : null,
                });
            }
        }

        const mc = _cols(db, 'message');
        const mCols = ['handle_id', 'text', 'attributedBody', 'date', 'date_read', 'is_from_me', 'is_read', 'service', 'subject'];
        const rows = db.prepare(
            `SELECT m.ROWID AS mid, ${mCols.map(c => _sel(mc, 'm', c)).join(', ')} FROM message m ORDER BY m.ROWID DESC`
        ).all();

        const messages = [];
        for (const r of rows) {
            const chatId = msgChat.has(r.mid) ? msgChat.get(r.mid) : null;
            const chat = chatId != null ? chatById.get(chatId) : null;
            const isOut = Number(r.is_from_me) === 1;
            const sender = isOut ? '' : (handleById.get(r.handle_id) || '');

            const addresses = [...(chatId != null ? (chatHandles.get(chatId) || []) : [])];
            if (sender && !addresses.includes(sender)) addresses.unshift(sender);
            const address = isOut ? (addresses[0] || '') : (sender || addresses[0] || '');

            const rawService = _text(r.service).toLowerCase();
            const kind = Object.prototype.hasOwnProperty.call(_IOS_KINDS, rawService) ? rawService : 'sms';

            const rawText = r.text == null ? '' : String(r.text);
            const body = rawText.trim() ? rawText : (decodeTypedstreamText(r.attributedBody) || '');

            const timestamp = _appleMs(r.date);
            messages.push({
                id: `ios-${r.mid}`,
                kind,
                source: 'sms.db',
                threadId: chatId != null ? Number(chatId) : null,
                threadName: chat ? chat.name : '',
                address,
                addresses,
                fromAddress: isOut ? '' : sender,
                toAddresses: isOut ? addresses : [],
                senderName: '',
                direction: isOut ? 'out' : 'in',
                typeLabel: _IOS_KINDS[kind],
                timestamp,
                timestampSent: timestamp,
                timestampRead: _appleMs(r.date_read),
                body,
                subject: _text(r.subject),
                read: r.is_read != null ? !!r.is_read : null,
                seen: null,
                attachments: attByMsg.get(r.mid) || [],
            });
        }

        messages.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

        // ── thread aggregation (same shape as parseBugleDb threads) ──
        const threads = new Map();
        for (const m of messages) {
            const tid = m.threadId == null ? `_${m.address || 'unknown'}` : `t-${m.threadId}`;
            let th = threads.get(tid);
            if (!th) {
                th = {
                    id: tid,
                    threadId: m.threadId,
                    address: m.address || '',
                    addresses: new Set(),
                    name: m.threadName || '',
                    messageCount: 0,
                    latestTimestamp: null,
                    latestSnippet: '',
                    hasAttachments: false,
                    protocols: new Set(),
                };
                threads.set(tid, th);
            }
            th.messageCount++;
            for (const a of m.addresses) if (a) th.addresses.add(a);
            if (th.latestTimestamp == null || (m.timestamp || 0) > th.latestTimestamp) {
                th.latestTimestamp = m.timestamp || 0;
                th.latestSnippet = (m.body || '').slice(0, 120);
            }
            if (m.attachments.length) th.hasAttachments = true;
            th.protocols.add(m.kind);
        }
        const threadsArr = [...threads.values()].map(t => ({
            ...t,
            addresses: [...t.addresses],
            protocols: [...t.protocols],
        })).sort((a, b) => (b.latestTimestamp || 0) - (a.latestTimestamp || 0));

        return { success: true, data: messages, threads: threadsArr, errors: [] };
    });
}

// ─── AddressBook.sqlitedb ───────────────────────────────────────────────
// ABMultiValue.property: 3 = phone, 4 = email. ABMultiValue.label is the
// ROWID of ABMultiValueLabel.
function parseIosAddressBook(sqlitePath) {
    return _runDb(sqlitePath, { data: [] }, (db) => {
        const tables = _tables(db);
        if (!tables.has('ABPerson')) {
            return { success: true, data: [], errors: ['no ABPerson table in this db'] };
        }

        const pc = _cols(db, 'ABPerson');
        const persons = db.prepare(
            `SELECT ROWID AS pid, ${['First', 'Last', 'Organization'].map(c => _sel(pc, 'p', c)).join(', ')} FROM ABPerson p`
        ).all();

        const labelById = new Map();
        if (tables.has('ABMultiValueLabel')) {
            for (const r of db.prepare(`SELECT rowid AS lid, value FROM ABMultiValueLabel`).all()) {
                labelById.set(r.lid, _iosLabel(r.value));
            }
        }

        const multi = new Map(); // record_id → { phones, emails }
        if (tables.has('ABMultiValue')) {
            const mc = _cols(db, 'ABMultiValue');
            const rows = db.prepare(
                `SELECT ${['record_id', 'property', 'label', 'value'].map(c => _sel(mc, 'v', c)).join(', ')} FROM ABMultiValue v WHERE v.property IN (3, 4)`
            ).all();
            for (const r of rows) {
                const val = _text(r.value);
                if (!val) continue;
                let entry = multi.get(r.record_id);
                if (!entry) { entry = { phones: [], emails: [] }; multi.set(r.record_id, entry); }
                const type = labelById.get(r.label) || '';
                if (Number(r.property) === 3) entry.phones.push({ number: val, type });
                else entry.emails.push({ address: val, type });
            }
        }

        const out = [];
        for (const p of persons) {
            const m = multi.get(p.pid) || { phones: [], emails: [] };
            const first = _text(p.First);
            const last = _text(p.Last);
            const org = _text(p.Organization);
            const displayName = [first, last].filter(Boolean).join(' ')
                || org
                || (m.phones[0] && m.phones[0].number)
                || (m.emails[0] && m.emails[0].address)
                || '';
            if (!displayName && !m.phones.length && !m.emails.length) continue;
            out.push({
                id: String(p.pid),
                displayName,
                phones: m.phones,
                emails: m.emails,
                accountType: '',
                accountName: '',
                starred: false,
                lastContacted: null,
                organization: org,
            });
        }

        out.sort((a, b) => {
            const an = a.displayName.toLowerCase();
            const bn = b.displayName.toLowerCase();
            if (!an && bn) return 1;
            if (!bn && an) return -1;
            return an.localeCompare(bn);
        });

        return { success: true, data: out, errors: [] };
    });
}

// ─── CallHistory.storedata (Core Data) ──────────────────────────────────
const _IOS_CALL_TYPE = { 1: 'Phone', 8: 'FaceTime Video', 16: 'FaceTime Audio' };

function parseIosCallHistory(sqlitePath) {
    return _runDb(sqlitePath, { data: [] }, (db) => {
        const tables = _tables(db);
        if (!tables.has('ZCALLRECORD')) {
            return { success: true, data: [], errors: ['no ZCALLRECORD table in this db'] };
        }

        const cc = _cols(db, 'ZCALLRECORD');
        const cols = ['ZADDRESS', 'ZNAME', 'ZDATE', 'ZDURATION', 'ZORIGINATED', 'ZANSWERED', 'ZCALLTYPE', 'ZISO_COUNTRY_CODE', 'ZLOCATION'];
        const rows = db.prepare(
            `SELECT c.rowid AS pk, ${cols.map(c => _sel(cc, 'c', c)).join(', ')} FROM ZCALLRECORD c`
        ).all();

        const out = rows.map(r => {
            const originated = Number(r.ZORIGINATED) === 1;
            const answered = r.ZANSWERED == null ? true : Number(r.ZANSWERED) !== 0;
            // Missed incoming → 'other', matching the Android parser and the Calls
            // pane direction filter (which knows in / out / other).
            const direction = originated ? 'out' : (answered ? 'in' : 'other');
            const typeCode = r.ZCALLTYPE != null ? Number(r.ZCALLTYPE) : null;
            return {
                id: String(r.pk),
                number: _text(r.ZADDRESS),
                contactName: _text(r.ZNAME),
                direction,
                type: _IOS_CALL_TYPE[typeCode] || 'Other',
                typeCode,
                timestamp: _appleMs(r.ZDATE),
                duration: Math.round(Number(r.ZDURATION) || 0),
                simSlot: null,
                country: _text(r.ZISO_COUNTRY_CODE),
                location: _text(r.ZLOCATION),
            };
        });

        out.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        return { success: true, data: out, errors: [] };
    });
}

module.exports = {
    parseIosSmsDb,
    parseIosAddressBook,
    parseIosCallHistory,
    decodeTypedstreamText,
};
