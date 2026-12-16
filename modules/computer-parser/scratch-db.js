/**
 * Computer Parser — read-only scratch copies of SQLite databases found on an image (Phase 4B).
 *
 *   const S = createScratch({ dir, Database, fs })     // dir: a folder of its own next to the image's index.db
 *   S.clear()                                           // removes copies left by an earlier read that did not finish
 *   const h = S.open({ main: { buf, entry }, wal: { buf, entry } | null, journal: { buf, entry } | null })
 *   h.db                                                // better-sqlite3, opened { readonly, fileMustExist }
 *   h.close()                                           // closes and deletes the copy and every side file
 *   S.copies                                            // [{ path, part, sha256, size, entryId, deleted }]
 *
 * A database is never opened on the image or in place: its bytes (and its -wal / -journal, which hold
 * changes not yet written back) are read from the image, hashed (SHA-256), written under neutral names
 * (db1.sqlite, …) and opened read-only. SQLite may add a -shm file next to the copy to read the -wal;
 * it is deleted with the copy.
 */
'use strict';

const path = require('path');
const crypto = require('crypto');

const SIDE = ['', '-wal', '-journal', '-shm'];
const OURS = /^db\d+\.sqlite(-wal|-journal|-shm)?$/;

function createScratch(o) {
    const { dir, Database } = o || {};
    const fs = (o && o.fs) || require('fs');
    let n = 0;
    const copies = [];

    function clear() {
        let names = [];
        try { names = fs.readdirSync(dir); } catch (_) { return 0; }
        let k = 0;
        for (const name of names) {
            if (!OURS.test(name)) continue;    // only files this helper writes
            try { fs.unlinkSync(path.join(dir, name)); k++; } catch (_) {}
        }
        return k;
    }

    function open(parts) {
        if (!dir || !Database) throw Object.assign(new Error('No scratch folder is available to copy the database to.'), { code: 'NO_SCRATCH' });
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `db${++n}.sqlite`);
        const mine = [];
        const put = (suffix, part, p) => {
            if (!p || !p.buf) return;
            const f = file + suffix;
            fs.writeFileSync(f, p.buf);
            const c = { path: f, part, sha256: crypto.createHash('sha256').update(p.buf).digest('hex'), size: p.buf.length, entryId: p.entry ? p.entry.id : null, deleted: false };
            copies.push(c);
            mine.push(c);
        };
        let db = null, journalSkipped = false;
        const remove = () => {
            for (const s of SIDE) { try { fs.unlinkSync(file + s); } catch (_) {} }
            for (const c of mine) c.deleted = !fs.existsSync(c.path);
        };
        const openRo = () => {
            db = new Database(file, { readonly: true, fileMustExist: true });
            db.prepare('SELECT count(*) FROM sqlite_master').get();    // reads the header now (and any -wal)
        };
        try {
            put('', 'main', parts.main);
            put('-wal', 'wal', parts.wal);
            put('-journal', 'journal', parts.journal);
            try { openRo(); } catch (x) {
                // A "hot" rollback journal can only be applied by writing; a read-only connection refuses it.
                if (!(parts.journal && parts.journal.buf && /READONLY/.test(String(x && x.code)))) throw x;
                try { if (db) db.close(); } catch (_) {}
                db = null;
                fs.unlinkSync(file + '-journal');
                const c = mine.find((m) => m.part === 'journal');
                if (c) c.deleted = true;
                journalSkipped = true;
                openRo();
            }
        } catch (x) {
            try { if (db) db.close(); } catch (_) {}
            remove();
            throw x;
        }
        let closed = false;
        return {
            db, file, copies: mine, journalSkipped,
            close() {
                if (closed) return;
                closed = true;
                try { db.close(); } catch (_) {}
                remove();
            },
        };
    }

    return { open, clear, copies, dir, exists: (p) => { try { return fs.existsSync(p); } catch (_) { return false; } } };
}

/** For the audit log: the copies made in one read (after removing anything still left in the folder). */
function scratchInfo(S, leftover) {
    try { S.clear(); } catch (_) {}
    return {
        dir: S.dir, leftoverRemoved: leftover || 0,
        copies: S.copies.slice(0, 500).map((c) => ({ path: c.path, part: c.part, sha256: c.sha256, size: c.size, entryId: c.entryId, deleted: !S.exists(c.path) })),
        more: Math.max(0, S.copies.length - 500),
    };
}

module.exports = { createScratch, scratchInfo };
