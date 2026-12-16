/**
 * Computer Parser — "What's on this drive": the files in the index grouped
 * into plain-language kinds (documents, PDFs, pictures, videos …), with
 * counts, deleted counts, sizes, years last changed, and a few neutral clues.
 *
 * Basis (shown to the user): a file's kind comes from its name's extension.
 * Only when the extension is missing or unknown is the file signature (the
 * first bytes, read while hashing) used. Files whose content does not look
 * like their extension (sig_match = 0, complete content only) are counted
 * separately. Times are the file system's modified times as stored.
 * Nothing here decides what matters to a case; it only counts what is there.
 *
 * Set aside (not counted, listed on request): deleted entries that look like
 * random data rather than a file — a name with control characters, a size
 * larger than the partition, or a last-changed time after today. Free space
 * can hold bytes that happen to pass the folder-entry test; these are what
 * that looks like. They stay in the File system view.
 *
 * Content check for deleted files: whether the first bytes read from where
 * the file used to be (while hashing) still look like the file's extension.
 * A fact about those bytes only.
 *
 *   const c = require('./contents');
 *   c.summarize(db)  → { files, live, deleted, bytes, liveBytes, delBytes, orphans, volBytes, noise, cats, years, trash, mismatch, hashed, clues, appleDouble, topFolders }
 *   c.list(db, o)    → { total, rows }   o: { cat, only, sort, desc, offset, limit, q }
 */
'use strict';

const idx = require('./e01-index');
const fileSig = require('./file-sig');

const CATS = ['documents', 'pdf', 'spreadsheets', 'presentations', 'pictures', 'videos', 'audio',
    'archives', 'containers', 'email', 'web', 'programs', 'databases', 'other'];
// Kinds a person usually makes or keeps (used for "folders with the most files").
const PERSONAL = ['documents', 'pdf', 'spreadsheets', 'presentations', 'pictures', 'videos', 'audio', 'archives', 'containers', 'email'];

const EXT = {
    documents: 'doc docx docm dot dotx dotm odt ott rtf txt text wpd wps pages md tex',
    pdf: 'pdf',
    spreadsheets: 'xls xlsx xlsm xlsb xlt xltx csv tsv ods numbers',
    presentations: 'ppt pptx pptm pps ppsx pot potx odp key',
    pictures: 'jpg jpeg jpe jfif png gif bmp dib tif tiff heic heif hif webp avif cr2 cr3 nef arw dng orf rw2 raf pef srw psd svg',
    videos: 'mp4 m4v mov qt avi wmv asf mkv webm 3gp 3g2 mpg mpeg mpe m2v mts m2ts vob flv f4v ogv',
    audio: 'mp3 wav m4a m4b aac flac ogg oga opus wma amr aif aiff mid midi',
    archives: 'zip zipx rar 7z tar gz tgz gzip bz2 tbz2 xz txz cab',
    containers: 'iso img vhd vhdx vmdk vdi e01 ex01 s01 aff dmg sparseimage tc hc',
    email: 'pst ost eml emlx msg mbox mbx dbx nsf',
    web: 'htm html mht mhtml url webloc lnk',
    programs: 'exe msi msix bat cmd ps1 vbs com scr jar apk sh',
    databases: 'db db3 sqlite sqlite3 sqlitedb mdb accdb sdf',
};
const BY_EXT = new Map();
for (const [cat, list] of Object.entries(EXT)) for (const x of list.split(' ')) BY_EXT.set(x, cat);

const BY_SIG = {
    'JPEG image': 'pictures', 'PNG image': 'pictures', 'GIF image': 'pictures', 'BMP image': 'pictures', 'TIFF image': 'pictures',
    'WebP image': 'pictures', 'HEIC/HEIF image': 'pictures',
    'AVI video': 'videos', 'QuickTime video': 'videos', 'MP4 media': 'videos', 'Matroska/WebM video': 'videos', 'Windows Media file': 'videos',
    'WAV audio': 'audio', 'MP3 audio': 'audio', 'FLAC audio': 'audio', 'Ogg media': 'audio',
    'PDF document': 'pdf', 'RTF document': 'documents',
    'ZIP archive (also Office and many app files)': 'archives', 'RAR archive': 'archives', '7-Zip archive': 'archives',
    'GZIP archive': 'archives', 'BZIP2 archive': 'archives', 'XZ archive': 'archives', 'Cabinet archive': 'archives',
    'Windows executable': 'programs', 'ELF executable': 'programs',
    'SQLite database': 'databases', 'Outlook data file': 'email',
    'E01 disk image': 'containers', 'VHDX disk image': 'containers', 'VMDK disk image': 'containers',
};

const lc = (x) => String(x == null ? '' : x).toLowerCase();
/** Kind of one file: by extension; by signature only when the extension is missing or unknown. */
function catOf(ext, sig) {
    const c = BY_EXT.get(lc(ext));
    if (c) return c;
    return (sig && BY_SIG[sig]) || 'other';
}
/** 'name' | 'content' | null (no known kind). */
function basisOf(ext, sig) {
    if (BY_EXT.has(lc(ext))) return 'name';
    return sig && BY_SIG[sig] ? 'content' : null;
}

// Recycle Bin / Trash folders (Windows, older Windows, macOS, Linux desktops).
const TRASH_RE = /(^|\\)(\$recycle\.bin|recycler|recycled|\.trashes|\.trash|\.trash-\d+)(\\|$)/i;
const isTrash = (path) => (TRASH_RE.test(String(path || '')) ? 1 : 0);
const TRASH_NAME_RE = /^(\$recycle\.bin|recycler|recycled|\.trashes|\.trash|\.trash-\d+)$/i;
/** One folder name (the index marks everything under such a folder). */
const isTrashName = (name) => (TRASH_NAME_RE.test(String(name || '')) ? 1 : 0);

// Names at the top of a partition that a system or device usually makes. Clues only.
const CLUES = [
    { key: 'mac', names: ['.spotlight-v100', '.fseventsd', '.trashes', '.ds_store', '.temporaryitems', '.apdisk', '.documentrevisions-v100'] },
    { key: 'windows', names: ['system volume information', '$recycle.bin', 'recycler', 'recycled'] },
    { key: 'windows-os', names: ['windows', 'program files', 'program files (x86)', 'users', 'documents and settings', 'programdata'] },
    { key: 'linux', re: /^\.trash-\d+$/ },
    { key: 'android', names: ['lost.dir', 'android'] },
    { key: 'camera', names: ['dcim'] },
];

const ALL_FILES = idx.FILES_WHERE;
// Files counted in this view: everything except the set-aside random-data records. The kind (cat), set-aside
// (noise), Recycle Bin (trash) and content-check (fit) are columns filled while indexing and hashing, so these
// lists stay quick on drives with millions of files (partial indexes in e01-index.js CONTENT_INDEXES).
const FILES = `${ALL_FILES} AND noise = 0`;
const ORPHAN_PREFIX = '\\' + idx.ORPHANS_NAME + '\\';
const ODD_NAME = /[\x00-\x1f\x7f-\x9f\ufffd]/;
const DAY = 86400000;
const _fnDbs = new WeakSet();
const _ctx = new WeakMap(); // db → { lens: Map(vol → bytes), cutoff }

/** Set-aside test (deleted entries only): control characters in the name, bigger than its partition, or changed after today. */
function isNoise(allocated, name, size, volBytes, modified, cutoff) {
    if (allocated) return 0;
    if (ODD_NAME.test(String(name || ''))) return 1;
    if (volBytes > 0 && Number(size) > volBytes) return 1;
    if (modified != null && Number(modified) > cutoff) return 1;
    return 0;
}
/** Content check: does a stored signature still look like the extension? true / false / null (can't tell). Only for read content. */
function startsLike(ext, sig, size, hashState) {
    if (!['complete', 'recovered', 'partial'].includes(hashState)) return null;
    return fileSig.fitsLabel(ext, sig, size);
}

/** The fit column: 1 / 0 / null (can't tell). */
function fitOf(ext, sig, size, hashState) {
    const f = startsLike(ext, sig, size, hashState);
    return f == null ? null : f ? 1 : 0;
}

/**
 * Fill cat / noise / trash / fit from the other columns, row by row in SQL. Used for an index made before
 * these columns existed, and by tests that write rows by hand. The writer and hashing fill them as they go.
 */
function fillColumns(db) {
    ensureFns(db);
    db.prepare(`UPDATE entries SET cat = cp_cat(ext, sig), noise = cp_noise(allocated, name, size, vol, modified),
        trash = cp_trash(path), fit = cp_fit(ext, sig, size, hash_state) WHERE ${ALL_FILES}`).run();
}

/** Bring an index made before the cat / noise / trash / fit columns up to date (once). */
function upgrade(db) {
    if (!idx.hasTable(db, 'entries')) return false;
    const cols = db.prepare('PRAGMA table_info(entries)').all().map((c) => c.name);
    if (cols.includes('cat')) return false;
    db.transaction(() => {
        db.exec(`ALTER TABLE entries ADD COLUMN cat TEXT;
            ALTER TABLE entries ADD COLUMN noise INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE entries ADD COLUMN trash INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE entries ADD COLUMN fit INTEGER;
            CREATE INDEX IF NOT EXISTS ix_root ON entries (vol) WHERE kind = 'root';`);
        fillColumns(db);
    })();
    const st = db.prepare("SELECT v FROM meta WHERE k = 'state'").pluck().get();
    if (st === 'ready') idx.ensureContentIndexes(db);
    return true;
}

function ensureFns(db) {
    // Partition sizes and "today" are refreshed on every call (an index can be rebuilt; the clock moves).
    _ctx.set(db, {
        lens: new Map(db.prepare('SELECT vol, length FROM volumes').all().map((v) => [v.vol, Number(v.length) || 0])),
        cutoff: Date.now() + 2 * DAY,
    });
    if (_fnDbs.has(db)) return;
    db.function('cp_cat', { deterministic: true }, (ext, sig) => catOf(ext, sig));
    db.function('cp_trash', { deterministic: true }, (path) => isTrash(path));
    db.function('cp_noise', (allocated, name, size, vol, modified) => {
        const c = _ctx.get(db);
        return isNoise(allocated, name, size, c.lens.get(vol) || 0, modified, c.cutoff);
    });
    db.function('cp_fit', { deterministic: true }, (ext, sig, size, hs) => fitOf(ext, sig, size, hs));
    _fnDbs.add(db);
}

const num = (o) => { for (const k of Object.keys(o)) o[k] = o[k] || 0; return o; };
const tm = (x) => (x == null ? null : x);

// Whole-index passes go in id ranges of this size (well under a second each on a large drive), with a pause
// point (yield) between ranges so the worker can answer other requests (see Session._memoAsync).
const SPAN = 100000;

/** Run a stepped pass (generator) to the end without pausing; returns its result. */
function drain(it) { let s; while (!(s = it.next()).done) { /* step */ } return s.value; }

function summarize(db) { return drain(summarizeSteps(db)); }

function* summarizeSteps(db) {
    // One pass over the files in id ranges, grouped by kind, in use / deleted, year last changed and set aside;
    // the groups of every range are merged and everything else is added up here.
    const tot = { files: 0, live: 0, deleted: 0, bytes: 0, liveBytes: 0, delBytes: 0, orphans: 0, hashed: 0, mismatch: 0, noTime: 0 };
    tot.volBytes = db.prepare('SELECT SUM(length) FROM volumes v WHERE EXISTS (SELECT 1 FROM entries e WHERE e.vol = v.vol)').pluck().get() || 0;
    tot.noise = { n: 0, bytes: 0 };
    const trash = { n: 0, del: 0, bytes: 0 };
    let appleDouble = 0;
    const lo = (a, b) => (b == null ? a : a == null || b < a ? b : a);
    const hi = (a, b) => (b == null ? a : a == null || b > a ? b : a);
    const byCat = new Map(), byYear = new Map();
    const ph = PERSONAL.map(() => '?').join(',');
    // (NOT INDEXED keeps SQLite on the id range instead of a list index.)
    const groupQ = db.prepare(`SELECT noise, cat, allocated AS a, CAST(strftime('%Y', modified / 1000, 'unixepoch') AS INTEGER) AS y,
        COUNT(*) AS n, SUM(size) AS bytes, MIN(modified) AS oldest, MAX(modified) AS newest,
        SUM(fit = 1) AS fits, SUM(fit = 0) AS nofit, SUM(orphan = 1 OR instr(path, ?) = 1) AS orphans,
        SUM(hash_state IS NOT NULL) AS hashed, SUM(sig_match = 0) AS mismatch, SUM(modified IS NULL) AS noTime,
        SUM(trash) AS tn, SUM(CASE WHEN trash = 1 THEN size ELSE 0 END) AS tbytes, SUM(name LIKE '.\\_%' ESCAPE '\\') AS ad
        FROM entries NOT INDEXED WHERE id > ? AND id <= ? AND ${ALL_FILES} GROUP BY noise, cat, allocated, y`);
    const folderQ = db.prepare(`SELECT parent, COUNT(*) AS n, SUM(allocated = 0) AS del FROM entries NOT INDEXED
        WHERE id > ? AND id <= ? AND ${FILES} AND cat IN (${ph}) GROUP BY parent`);
    const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
    const merged = new Map(), perFolder = new Map();
    const SUMS = ['n', 'bytes', 'fits', 'nofit', 'orphans', 'hashed', 'mismatch', 'noTime', 'tn', 'tbytes', 'ad'];
    for (let a = 0; a < maxId; a += SPAN) {
        for (const g of groupQ.all(ORPHAN_PREFIX, a, a + SPAN)) {
            const k = `${g.noise}|${g.cat}|${g.a}|${g.y}`;
            const m = merged.get(k);
            if (!m) { merged.set(k, g); continue; }
            for (const f of SUMS) m[f] = (m[f] || 0) + (g[f] || 0);
            m.oldest = lo(m.oldest, g.oldest); m.newest = hi(m.newest, g.newest);
        }
        for (const f of folderQ.all(a, a + SPAN, ...PERSONAL)) {
            const m = perFolder.get(f.parent);
            if (m) { m[0] += f.n; m[1] += f.del || 0; } else perFolder.set(f.parent, [f.n, f.del || 0]);
        }
        yield { phase: 'contents', done: Math.min(maxId, a + SPAN), total: maxId };
    }
    for (const g of merged.values()) {
        const n = g.n, b = g.bytes || 0, del = !g.a;
        if (g.noise) { tot.noise.n += n; tot.noise.bytes += b; continue; }
        const key = CATS.includes(g.cat) ? g.cat : 'other';
        let r = byCat.get(key);
        if (!r) byCat.set(key, (r = { n: 0, del: 0, bytes: 0, liveBytes: 0, delBytes: 0, delFits: 0, delNoFit: 0,
            oldest: null, newest: null, liveOldest: null, liveNewest: null, delOldest: null, delNewest: null }));
        r.n += n; r.bytes += b; r.oldest = lo(r.oldest, g.oldest); r.newest = hi(r.newest, g.newest);
        tot.files += n; tot.bytes += b;
        tot.hashed += g.hashed || 0; tot.mismatch += g.mismatch || 0; tot.noTime += g.noTime || 0;
        trash.n += g.tn || 0; trash.bytes += g.tbytes || 0; appleDouble += g.ad || 0;
        if (del) {
            r.del += n; r.delBytes += b; r.delFits += g.fits || 0; r.delNoFit += g.nofit || 0;
            r.delOldest = lo(r.delOldest, g.oldest); r.delNewest = hi(r.delNewest, g.newest);
            tot.deleted += n; tot.delBytes += b; tot.orphans += g.orphans || 0; trash.del += g.tn || 0;
        } else {
            r.liveBytes += b; r.liveOldest = lo(r.liveOldest, g.oldest); r.liveNewest = hi(r.liveNewest, g.newest);
            tot.live += n; tot.liveBytes += b;
        }
        if (g.y != null) {
            let yr = byYear.get(g.y);
            if (!yr) byYear.set(g.y, (yr = { y: g.y, n: 0, del: 0 }));
            yr.n += n; if (del) yr.del += n;
        }
    }
    const cats = CATS.map((c) => {
        const r = byCat.get(c) || {};
        const n = r.n || 0, del = r.del || 0;
        return {
            cat: c, n, del, live: n - del, bytes: r.bytes || 0, liveBytes: r.liveBytes || 0, delBytes: r.delBytes || 0,
            delFits: r.delFits || 0, delNoFit: r.delNoFit || 0,
            oldest: tm(r.oldest), newest: tm(r.newest),
            liveOldest: tm(r.liveOldest), liveNewest: tm(r.liveNewest), delOldest: tm(r.delOldest), delNewest: tm(r.delNewest),
        };
    });
    const years = [...byYear.values()].sort((a, b) => a.y - b.y);
    // Clues: names directly under each partition's top folder.
    const top = db.prepare(`SELECT e.name, e.name_lc, e.vol FROM entries e
        WHERE e.parent IN (SELECT id FROM entries WHERE kind = 'root') AND e.is_virtual = 0 AND e.is_stream = 0`).all();
    const clues = [];
    for (const c of CLUES) {
        const found = top.filter((t) => (c.re ? c.re.test(t.name_lc) : c.names.includes(t.name_lc)));
        if (found.length) clues.push({ key: c.key, names: [...new Set(found.map((t) => t.name))].slice(0, 8) });
    }
    const best = [...perFolder].sort((x, y) => y[1][0] - x[1][0]).slice(0, 64);
    const getDir = db.prepare('SELECT id, vol, path, name, parent, allocated, kind FROM entries WHERE id = ?');
    const topFolders = best.map(([id, k]) => ({ k, p: getDir.get(id) })).filter((x) => x.p)
        .sort((x, y) => y.k[0] - x.k[0] || (x.p.path < y.p.path ? -1 : x.p.path > y.p.path ? 1 : 0))
        .slice(0, 8).map(({ k, p }) => ({
            id: p.id, n: k[0], del: k[1], vol: p.vol, path: p.path, name: p.name, parent: p.parent, allocated: !!p.allocated, kind: p.kind,
        }));
    return Object.assign(tot, { cats, years, trash, clues, appleDouble, topFolders });
}

const SORTS = { path: 'path', name: 'name_lc', size: 'size', modified: 'modified', created: 'created' };
const ONLY = ['all', 'present', 'deleted', 'trash', 'mismatch', 'noise', 'del-fits', 'del-nofit'];
// A search, a year, a narrower "only" or a sort other than by path is answered by a pass over the files in id
// ranges (pausing between ranges), keeping the best offset + limit rows; past this many it goes to SQLite.
const SCAN_KEEP = 20000;

/**
 * One page of files. o: { cat (key | 'all'), only, year (last changed, as stored), sort, desc, offset, limit ≤ 500, q (name contains) }.
 * only 'noise' lists the set-aside records (and only those); every other choice leaves them out.
 * `hint` (optional, from an earlier page of the same list): { total, ids } is reused; the result carries
 * `hint` for the next page.
 */
function list(db, o, hint) { return drain(listSteps(db, o, hint)); }

function* listSteps(db, o, hint) {
    const opt = o || {};
    const only = ONLY.includes(opt.only) ? opt.only : 'all';
    const where = [only === 'noise' ? 'noise = 1' : FILES];
    const args = [];
    let narrow = false;      // anything the list indexes (kind, in use / deleted, path) do not cover
    if (opt.cat && opt.cat !== 'all') {
        if (!CATS.includes(opt.cat)) return { total: 0, rows: [] };
        where.push('cat = ?'); args.push(opt.cat);
    }
    if (only === 'present') where.push('allocated = 1');
    if (only === 'deleted') where.push('allocated = 0');
    if (only === 'trash') { where.push('trash = 1'); narrow = true; }
    if (only === 'mismatch') { where.push('sig_match = 0'); narrow = true; }
    if (only === 'del-fits') { where.push('allocated = 0 AND fit = 1'); narrow = true; }
    if (only === 'del-nofit') { where.push('allocated = 0 AND fit = 0'); narrow = true; }
    const year = Number(opt.year);
    if (Number.isInteger(year) && year > 0) {
        // The UTC calendar year of the stored time (as the summary counts it).
        where.push('modified >= ? AND modified < ?'); args.push(Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1)); narrow = true;
    }
    const q = typeof opt.q === 'string' ? opt.q.trim().toLowerCase().slice(0, 200) : '';
    if (q) { where.push("name_lc LIKE ? ESCAPE '\\'"); args.push('%' + q.replace(/[\\%_]/g, (m) => '\\' + m) + '%'); narrow = true; }
    const col = SORTS[opt.sort] || SORTS.path;
    const desc = !!opt.desc;
    const dir = desc ? 'DESC' : 'ASC';
    const limit = Math.max(1, Math.min(500, opt.limit | 0 || 100));
    const offset = Math.max(0, opt.offset | 0);
    const w = where.join(' AND ');
    const order = col === 'path' ? `path ${dir}, id ${dir}` : `${col} IS NULL, ${col} ${dir}, path ASC, id ASC`;
    const h = hint || {};
    let total = Number.isInteger(h.total) ? h.total : null;
    let ids = Array.isArray(h.ids) ? h.ids : null;     // every match, in order (small lists only)
    let pageIds = null;
    const keep = offset + limit;
    if (!ids && (narrow || col !== 'path') && keep <= SCAN_KEEP) {
        // Same order as `order` above (SQLite: NULL first when ascending).
        const cmpV = (a, b) => (a === b ? 0 : a == null ? -1 : b == null ? 1 : a < b ? -1 : 1);
        const cmp = col === 'path'
            ? (a, b) => (desc ? -1 : 1) * (cmpV(a.p, b.p) || a.id - b.id)
            : (a, b) => ((a.v == null) - (b.v == null)) || (desc ? -1 : 1) * cmpV(a.v, b.v) || cmpV(a.p, b.p) || a.id - b.id;
        const pick = db.prepare(`SELECT id, path AS p${col === 'path' ? '' : `, ${col} AS v`} FROM entries NOT INDEXED WHERE id > ? AND id <= ? AND ${w}`);
        const maxId = db.prepare('SELECT MAX(id) FROM entries').pluck().get() || 0;
        let best = [], all = [], n = 0;
        for (let a = 0; a < maxId; a += SPAN) {
            const part = pick.all(a, a + SPAN, ...args);
            n += part.length;
            if (all) { if (n <= SCAN_KEEP) for (const r of part) all.push(r); else all = null; }
            for (const r of part) best.push(r);
            if (best.length > 2 * keep + SPAN) { best.sort(cmp); best.length = keep; }
            yield { phase: 'list', done: Math.min(maxId, a + SPAN), total: maxId };
        }
        total = n;
        if (all) { all.sort(cmp); ids = all.map((r) => r.id); }
        else { best.sort(cmp); pageIds = best.slice(offset, keep).map((r) => r.id); }
    }
    if (ids) pageIds = ids.slice(offset, keep);
    if (total == null) total = db.prepare(`SELECT COUNT(*) FROM entries WHERE ${w}`).pluck().get(...args);
    let rows;
    if (pageIds) {
        const get = db.prepare('SELECT * FROM entries WHERE id = ?');
        rows = pageIds.map((id) => get.get(id)).filter(Boolean);
    } else {
        // By path: straight from the list indexes (every file has a path once its partition is linked).
        rows = db.prepare(`SELECT * FROM entries WHERE ${w} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, offset);
    }
    return {
        total,
        hint: { total, ids: ids || undefined },
        rows: rows.map((r) => {
            const x = idx.shapeEntry(r, false);
            x.cat = r.cat || catOf(r.ext, r.sig);
            x.catBy = basisOf(r.ext, r.sig);
            x.inTrash = !!r.trash;
            if (!r.allocated) {
                x.startsLike = startsLike(r.ext, r.sig, r.size, r.hash_state);
                x.startsAs = r.sig || null;
            }
            if (only === 'noise') x.setAside = true;
            return x;
        }),
    };
}

module.exports = { CATS, PERSONAL, ONLY, SPAN, catOf, basisOf, isTrash, isTrashName, isNoise, startsLike, fitOf, fillColumns, upgrade, drain, summarize, summarizeSteps, list, listSteps, CLUES };
