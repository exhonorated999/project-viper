/**
 * Cellebrite — iOS parser acceptance tests.
 *
 * Synthetic databases built in a temp folder. Names, numbers and addresses
 * are made up (555-01xx, .invalid domains). No real case data.
 *
 *   set ELECTRON_RUN_AS_NODE=1
 *   node_modules\.bin\electron.cmd modules\cellebrite\__tests__\ios-parser.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..', '..', '..');
const Sqlite = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
const P = require(path.join(ROOT, 'modules', 'cellebrite', 'ios-parser'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const APPLE_MS = 978307200000;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-parser-test-'));

// Typedstream blob builder: header, NSString marker, '+', length, UTF-8 text.
function typedstream(text, lenMode) {
    const body = Buffer.from(text, 'utf8');
    let lenBuf;
    if (lenMode === 'long') {
        lenBuf = Buffer.alloc(3); lenBuf[0] = 0x81; lenBuf.writeUInt16LE(body.length, 1);
    } else if (lenMode === 'quad') {
        lenBuf = Buffer.alloc(5); lenBuf[0] = 0x82; lenBuf.writeUInt32LE(body.length, 1);
    } else {
        lenBuf = Buffer.from([body.length]);
    }
    return Buffer.concat([
        Buffer.from('\u0004\u000bstreamtyped', 'latin1'),
        Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]),
        Buffer.from('NSAttributedString', 'latin1'),
        Buffer.from([0x84, 0x84, 0x08]),
        Buffer.from('NSObject', 'latin1'),
        Buffer.from([0x92, 0x84, 0x84, 0x84]),
        Buffer.from('NSString', 'latin1'),
        Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
        lenBuf,
        body,
        Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x86, 0x86, 0x84]),
        Buffer.from('NSDictionary', 'latin1'),
    ]);
}

// ── decodeTypedstreamText ──────────────────────────────────────────────
console.log('\n[decodeTypedstreamText]');
ok('1-byte length decodes', P.decodeTypedstreamText(typedstream('Decoded body')) === 'Decoded body');
ok('0x81 two-byte length decodes', P.decodeTypedstreamText(typedstream('x'.repeat(200), 'long')) === 'x'.repeat(200));
ok('0x82 four-byte length decodes', P.decodeTypedstreamText(typedstream('Quad len', 'quad')) === 'Quad len');
ok('UTF-8 multibyte text', P.decodeTypedstreamText(typedstream('Café ✓')) === 'Café ✓');
ok('null input → null', P.decodeTypedstreamText(null) === null);
ok('string input → null (no throw)', P.decodeTypedstreamText('NSString+') === null);
ok('junk buffer → null', P.decodeTypedstreamText(Buffer.from('not a typedstream at all')) === null);
ok('truncated blob → null', P.decodeTypedstreamText(typedstream('Truncated here').subarray(0, 60)) === null);

// ── sms.db ─────────────────────────────────────────────────────────────
console.log('\n[parseIosSmsDb]');
const smsPath = path.join(TMP, 'sms.db');
{
    const db = new Sqlite(smsPath);
    db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT, chat_identifier TEXT);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB,
            handle_id INTEGER, service TEXT, subject TEXT, date INTEGER, date_read INTEGER,
            is_from_me INTEGER, is_read INTEGER);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
        CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER);
        CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
    `);
    db.prepare('INSERT INTO handle VALUES (1, ?, ?)').run('+15550100101', 'iMessage');
    db.prepare('INSERT INTO handle VALUES (2, ?, ?)').run('+15550100102', 'SMS');
    db.prepare('INSERT INTO handle VALUES (3, ?, ?)').run('group.member@example.invalid', 'iMessage');
    db.prepare('INSERT INTO chat VALUES (1, ?, ?, ?)').run('chat-1', '', '+15550100101');
    db.prepare('INSERT INTO chat VALUES (2, ?, ?, ?)').run('chat-2', 'Test Group', 'chat123');
    db.prepare('INSERT INTO chat_handle_join VALUES (1, 1)').run();
    db.prepare('INSERT INTO chat_handle_join VALUES (2, 2)').run();
    db.prepare('INSERT INTO chat_handle_join VALUES (2, 3)').run();

    const ins = db.prepare(`INSERT INTO message (ROWID, guid, text, attributedBody, handle_id, service, subject, date, date_read, is_from_me, is_read)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // 1: incoming iMessage, seconds-based date, 1:1 chat
    ins.run(1, 'g1', 'hello from test', null, 1, 'iMessage', null, 700000000, 700000050, 0, 1);
    // 2: outgoing SMS, nanosecond date, text NULL → attributedBody
    ins.run(2, 'g2', null, typedstream('Decoded body'), 0, 'SMS', null, 700000100 * 1e9, 0, 1, 1);
    // 3: incoming group message with an attachment and subject
    ins.run(3, 'g3', 'Group msg', null, 2, 'SMS', 'Subj', 700000200, null, 0, 0);
    // 4: outgoing, empty text, no attributedBody, unknown service
    ins.run(4, 'g4', '', null, 0, 'Weird Thing', null, 700000300, null, 1, 1);

    db.prepare('INSERT INTO chat_message_join VALUES (1, 1, 0)').run();
    db.prepare('INSERT INTO chat_message_join VALUES (1, 2, 0)').run();
    db.prepare('INSERT INTO chat_message_join VALUES (2, 3, 0)').run();
    db.prepare('INSERT INTO chat_message_join VALUES (1, 4, 0)').run();

    db.prepare('INSERT INTO attachment VALUES (1, ?, ?, ?, ?, ?)').run(
        'a1', '~/Library/SMS/Attachments/ab/12/GUID/IMG_1.HEIC', 'image/heic', 'IMG_1.HEIC', 12345);
    db.prepare('INSERT INTO attachment VALUES (2, ?, ?, ?, ?, ?)').run(
        'a2', '/private/var/mobile/Library/SMS/Attachments/cd/00/X/doc.pdf', 'application/pdf', 'doc.pdf', 99);
    db.prepare('INSERT INTO message_attachment_join VALUES (3, 1)').run();
    db.prepare('INSERT INTO message_attachment_join VALUES (1, 2)').run();
    db.close();
}

const sms = P.parseIosSmsDb(smsPath);
ok('success true', sms.success === true, sms.errors);
ok('four messages', sms.data.length === 4, sms.data.length);
ok('newest first', sms.data[0].id === 'ios-4' && sms.data[3].id === 'ios-1', sms.data.map(m => m.id));

const m1 = sms.data.find(m => m.id === 'ios-1');
ok('incoming direction', m1.direction === 'in');
ok('imessage kind + label', m1.kind === 'imessage' && m1.typeLabel === 'iMessage');
ok('address is other party', m1.address === '+15550100101' && m1.fromAddress === '+15550100101');
ok('1:1 addresses', JSON.stringify(m1.addresses) === JSON.stringify(['+15550100101']), m1.addresses);
ok('threadId = chat ROWID', m1.threadId === 1 && m1.threadName === '');
ok('seconds date → ms', m1.timestamp === 700000000000 + APPLE_MS, m1.timestamp);
ok('date_read → timestampRead ms', m1.timestampRead === 700000050000 + APPLE_MS, m1.timestampRead);
ok('body from text', m1.body === 'hello from test');
ok('read flag + source', m1.read === true && m1.seen === null && m1.source === 'sms.db');
ok('record has bugle-compatible keys', ['threadName', 'senderName', 'toAddresses', 'subject', 'attachments', 'timestampSent'].every(k => k in m1));

const m2 = sms.data.find(m => m.id === 'ios-2');
ok('outgoing direction', m2.direction === 'out' && m2.fromAddress === '');
ok('outgoing toAddresses', JSON.stringify(m2.toAddresses) === JSON.stringify(['+15550100101']));
ok('sms kind for SMS service', m2.kind === 'sms' && m2.typeLabel === 'SMS');
ok('nanosecond date → ms', m2.timestamp === 700000100000 + APPLE_MS, m2.timestamp);
ok('body decoded from attributedBody', m2.body === 'Decoded body', m2.body);

const m3 = sms.data.find(m => m.id === 'ios-3');
ok('group threadId + name', m3.threadId === 2 && m3.threadName === 'Test Group');
ok('group addresses = all chat handles', m3.addresses.includes('+15550100102') && m3.addresses.includes('group.member@example.invalid') && m3.addresses.length === 2, m3.addresses);
ok('group incoming sender', m3.address === '+15550100102' && m3.fromAddress === '+15550100102');
ok('subject carried', m3.subject === 'Subj');
ok('attachment mapped (~/ path)', m3.attachments.length === 1
    && m3.attachments[0].dataPath === 'private/var/mobile/Library/SMS/Attachments/ab/12/GUID/IMG_1.HEIC'
    && m3.attachments[0].contentType === 'image/heic'
    && m3.attachments[0].name === 'IMG_1.HEIC'
    && m3.attachments[0].size === 12345, m3.attachments);

const m4 = sms.data.find(m => m.id === 'ios-4');
ok('unknown service → sms', m4.kind === 'sms');
ok('empty text + no attributedBody → empty body', m4.body === '', m4.body);
ok('no attachments → []', Array.isArray(m4.attachments) && m4.attachments.length === 0);

ok('absolute /private path mapped (no leading slash)', m1.attachments.length === 1
    && m1.attachments[0].dataPath === 'private/var/mobile/Library/SMS/Attachments/cd/00/X/doc.pdf'
    && m1.attachments[0].size === 99, m1.attachments);

ok('threads returned', Array.isArray(sms.threads) && sms.threads.length === 2, sms.threads && sms.threads.length);
const t1 = sms.threads.find(t => t.id === 't-1');
const t2 = sms.threads.find(t => t.id === 't-2');
ok('thread 1 counts (3 msgs)', t1 && t1.messageCount === 3, t1);
ok('thread 1 latest snippet = newest', t1 && t1.latestSnippet === '', t1 && t1.latestSnippet);
ok('thread 2 hasAttachments', t2 && t2.hasAttachments === true && t2.messageCount === 1);
ok('thread protocols are kinds', t2 && JSON.stringify(t2.protocols) === JSON.stringify(['sms']), t2 && t2.protocols);
ok('threads newest first', sms.threads[0].id === 't-1', sms.threads.map(t => t.id));

// Minimal schema: only message + handle; no chat/attachment tables, no optional columns.
const minPath = path.join(TMP, 'sms-min.db');
{
    const db = new Sqlite(minPath);
    db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, text TEXT, handle_id INTEGER, date INTEGER, is_from_me INTEGER);
    `);
    db.prepare('INSERT INTO handle VALUES (1, ?)').run('+15550100103');
    db.prepare('INSERT INTO message VALUES (7, ?, 1, ?, 0)').run('minimal', 600000000);
    db.close();
}
const min = P.parseIosSmsDb(minPath);
ok('minimal schema succeeds', min.success === true && min.data.length === 1, min);
ok('minimal: kind defaults sms, read null, no thread', min.data[0].kind === 'sms' && min.data[0].read === null && min.data[0].threadId === null);
ok('minimal: thread key from address', min.threads[0].id === '_+15550100103', min.threads[0] && min.threads[0].id);
ok('minimal: no attachments', min.data[0].attachments.length === 0);

// Schema without a message table never throws.
const emptyPath = path.join(TMP, 'empty.db');
{ const db = new Sqlite(emptyPath); db.exec('CREATE TABLE other (x INTEGER)'); db.close(); }
const emp = P.parseIosSmsDb(emptyPath);
ok('no message table → success, no data', emp.success === true && emp.data.length === 0, emp);

// Guards.
const enc = path.join(TMP, 'encrypted.db');
fs.writeFileSync(enc, Buffer.from('definitely not sqlite, random bytes here'));
const encRes = P.parseIosSmsDb(enc);
ok('non-SQLite file → failure with skipped', encRes.success === false && Array.isArray(encRes.skipped), encRes);
const missRes = P.parseIosSmsDb(path.join(TMP, 'does-not-exist.db'));
ok('missing path → failure', missRes.success === false && missRes.errors[0] === 'db path missing');

// ── AddressBook ────────────────────────────────────────────────────────
console.log('\n[parseIosAddressBook]');
const abPath = path.join(TMP, 'AddressBook.sqlitedb');
{
    const db = new Sqlite(abPath);
    db.exec(`
        CREATE TABLE ABPerson (ROWID INTEGER PRIMARY KEY, First TEXT, Last TEXT, Middle TEXT, Organization TEXT, Nickname TEXT);
        CREATE TABLE ABMultiValue (UID INTEGER PRIMARY KEY, record_id INTEGER, property INTEGER, identifier INTEGER, label INTEGER, value TEXT);
        CREATE TABLE ABMultiValueLabel (value TEXT);
    `);
    db.prepare('INSERT INTO ABMultiValueLabel (value) VALUES (?)').run('_$!<Mobile>!$_');  // rowid 1
    db.prepare('INSERT INTO ABMultiValueLabel (value) VALUES (?)').run('_$!<Home>!$_');    // rowid 2
    db.prepare('INSERT INTO ABPerson (ROWID, First, Last, Organization) VALUES (1, ?, ?, ?)').run('Test', 'Person', null);
    db.prepare('INSERT INTO ABPerson (ROWID, First, Last, Organization) VALUES (2, ?, ?, ?)').run(null, null, 'Test Clinic');
    db.prepare('INSERT INTO ABPerson (ROWID, First, Last, Organization) VALUES (3, ?, ?, ?)').run(null, null, null);
    db.prepare('INSERT INTO ABPerson (ROWID, First, Last, Organization) VALUES (4, ?, ?, ?)').run(null, null, null);
    const mv = db.prepare('INSERT INTO ABMultiValue (record_id, property, identifier, label, value) VALUES (?, ?, 0, ?, ?)');
    mv.run(1, 3, 1, '555-0101');
    mv.run(1, 4, 2, 'test.person@example.invalid');
    mv.run(2, 3, 1, '555-0102');
    mv.run(4, 3, 1, '555-0103');
    db.close();
}
const ab = P.parseIosAddressBook(abPath);
ok('success true', ab.success === true, ab.errors);
ok('blank person skipped → 3 contacts', ab.data.length === 3, ab.data.map(c => c.displayName));
const c1 = ab.data.find(c => c.id === '1');
ok('First + Last displayName', c1 && c1.displayName === 'Test Person', c1);
ok('phone with stripped Mobile label', c1 && JSON.stringify(c1.phones) === JSON.stringify([{ number: '555-0101', type: 'Mobile' }]), c1 && c1.phones);
ok('email with Home label', c1 && JSON.stringify(c1.emails) === JSON.stringify([{ address: 'test.person@example.invalid', type: 'Home' }]), c1 && c1.emails);
ok('contact record shape', c1 && c1.accountType === '' && c1.accountName === '' && c1.starred === false && c1.lastContacted === null && c1.organization === '');
const c2 = ab.data.find(c => c.id === '2');
ok('organization fallback', c2 && c2.displayName === 'Test Clinic' && c2.organization === 'Test Clinic', c2);
const c4 = ab.data.find(c => c.id === '4');
ok('first phone fallback for name', c4 && c4.displayName === '555-0103', c4);
ok('missing ABPerson table → success, empty', P.parseIosAddressBook(emptyPath).data.length === 0 && P.parseIosAddressBook(emptyPath).success === true);

// ── CallHistory ────────────────────────────────────────────────────────
console.log('\n[parseIosCallHistory]');
const chPath = path.join(TMP, 'CallHistory.storedata');
{
    const db = new Sqlite(chPath);
    db.exec(`
        CREATE TABLE ZCALLRECORD (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER,
            ZADDRESS BLOB, ZNAME VARCHAR, ZDATE TIMESTAMP, ZDURATION FLOAT, ZORIGINATED INTEGER,
            ZANSWERED INTEGER, ZCALLTYPE INTEGER, ZISO_COUNTRY_CODE VARCHAR, ZLOCATION VARCHAR);
    `);
    const ins = db.prepare(`INSERT INTO ZCALLRECORD (Z_PK, ZADDRESS, ZNAME, ZDATE, ZDURATION, ZORIGINATED, ZANSWERED, ZCALLTYPE, ZISO_COUNTRY_CODE, ZLOCATION)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run(1, '555-0101', 'Test Person', 700000000, 62.4, 1, 1, 1, 'US', 'Testville');       // outgoing phone
    ins.run(2, Buffer.from('555-0102', 'utf8'), null, 700000100, 0, 0, 1, 8, 'US', null);     // incoming FaceTime video, BLOB address
    ins.run(3, '555-0103', null, 700000200, 0, 0, 0, 16, null, null);                         // missed FaceTime audio
    ins.run(4, '555-0104', null, 700000300, 10, 0, null, 99, null, null);                     // answered (NULL), unknown type
    db.close();
}
const ch = P.parseIosCallHistory(chPath);
ok('success true', ch.success === true, ch.errors);
ok('four calls', ch.data.length === 4, ch.data.length);
ok('newest first', ch.data[0].id === '4', ch.data.map(c => c.id));
const k1 = ch.data.find(c => c.id === '1');
ok('outgoing direction + Phone label', k1.direction === 'out' && k1.type === 'Phone' && k1.typeCode === 1, k1);
ok('call fields', k1.number === '555-0101' && k1.contactName === 'Test Person' && k1.duration === 62 && k1.simSlot === null && k1.country === 'US' && k1.location === 'Testville');
ok('apple seconds → ms', k1.timestamp === 700000000000 + APPLE_MS, k1.timestamp);
const k2 = ch.data.find(c => c.id === '2');
ok('BLOB address → utf8 string', k2.number === '555-0102' && k2.contactName === '', k2);
ok('incoming answered → in, FaceTime Video', k2.direction === 'in' && k2.type === 'FaceTime Video');
const k3 = ch.data.find(c => c.id === '3');
ok('unanswered incoming → other (missed)', k3.direction === 'other' && k3.type === 'FaceTime Audio', k3);
const k4 = ch.data.find(c => c.id === '4');
ok('NULL ZANSWERED treated as answered; unknown type label', k4.direction === 'in' && k4.type === 'Other' && k4.typeCode === 99);
ok('no literal "missed" direction emitted', ch.data.every(c => c.direction !== 'missed'));
ok('missing ZCALLRECORD → success, empty', P.parseIosCallHistory(emptyPath).success === true && P.parseIosCallHistory(emptyPath).data.length === 0);

// ── cleanup & summary ──────────────────────────────────────────────────
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
