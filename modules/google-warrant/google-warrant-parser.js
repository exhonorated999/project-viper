/**
 * Google Warrant Parser
 * Parses Google warrant return ZIP-of-ZIPs archives
 * Runs in Electron main process (Node.js) — uses node-stream-zip (via the
 * shared ZipReader), node-html-parser, mailparser
 *
 * Accepts either a Buffer (legacy / small in-memory case) or a file path
 * (preferred — required for warrant returns over 2 GB).
 */

const AdmZip = require('adm-zip'); // retained for any external callers
const { parse: parseHTML } = require('node-html-parser');
const { simpleParser } = require('mailparser');
const path = require('path');
const fs   = require('fs');
const { Readable } = require('stream');
const { StringDecoder } = require('string_decoder');
const { openZip } = require('../_shared/zip-reader');

// ─── Memory guards (large returns — dozens of GB) ───────────────────────
// Inner zips above this are extracted to a temp file and read from disk
// instead of being held in a Buffer.
const INNER_BUFFER_MAX = 32 * 1024 * 1024;
// A single non-streamed file (HTML / CSV / JSON) above this is not parsed;
// it is copied out to the case folder so nothing is lost.
const MAX_INLINE_ENTRY = 64 * 1024 * 1024;
// One e-mail above this keeps its first 64 MB (attachments are the bulk).
const MBOX_MESSAGE_MAX = 64 * 1024 * 1024;
// Arrays kept in the import record (which lives in localStorage).
const INLINE_ROW_CAP = 10000;
const INLINE_EMAIL_CAP = 5000;       // only when no SQLite store is attached
const INLINE_LOCATION_CAP = 20000;   // only when no SQLite store is attached
const INLINE_TEXT_CAP = 2 * 1024 * 1024;
const RESULT_CHAR_BUDGET = 16 * 1000 * 1000;

const FOLDER_SCAN_DEPTH = 4;
// An extracted per-product ZIP (a folder) is read to this depth / file count.
const DIR_PART_MAX_DEPTH = 12;
const DIR_PART_MAX_FILES = 200000;
const FOLDER_EXTS = /\.(zip|pdf|mbox)$/i;
// Loose documents next to the per-product ZIPs (top of a folder, or inside a
// bundle ZIP) — e.g. a CyberTip / production summary.  Kept under
// "Return Documents" in Other Data.
const LOOSE_DOC_EXTS = /\.(txt|html?|csv|json)$/i;
const LOOSE_DOC_MAX = 4 * 1024 * 1024;
const LOOSE_DOC_COUNT = 200;
const LOOSE_DOCS = 'Return Documents';
// Large returns arrive as bundles inside bundles (outer ZIP → numbered
// master bundles → per-product ZIPs, sometimes one level more).
const MAX_CONTAINER_DEPTH = 4;
// A per-product ZIP named the standard way:
//   <email>.<gaiaId>.<Service>.<Resource>_<NNN>[.Preserved].zip
const SERVICE_ZIP_RE = /\.(\w+)\.(\w+)_\d+(?:\.[\w]+)*\.zip$/i;
// Numbered master bundle:  <production#>-<YYYYMMDD>-<part>.zip
const MASTER_BUNDLE_RE = /^\d+-\d{8}-\d+\.zip$/i;
// Export summary found by content when the file name gives no hint.
const SUMMARY_MAX = 64 * 1024;
const SUMMARY_LINE_RE = /^\s*(Originating Identifier|Resolved Identifier|Service|Resource|Start of date range|End of date range)\s*:/mi;
const COVER_NOTE_RE = /Confidential\s+(?:and|&)\s+Proprietary/i;
const COVER_ID_RE = /^\s*[A-Za-z][A-Za-z ]{1,40}:\s*\S+@\S+\s*\[[^\]]+\]/m;
const NO_RECORDS_RE = /no responsive records|no records (?:were |was )?(?:found|located|produced)|no (?:responsive )?data (?:was |were )?(?:found|located|produced)/i;
const TEXTLIKE_RE = /\.(html?|csv|json|txt|vcf|ics|xml)$/i;
// Google adds the duplicate number after the extension when two files share
// a name ("photo.png(1)", "photo.json(1)").
const DUP_SUFFIX_RE = /\s*\(\d+\)$/;
const MIME_BY_EXT = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg', png: 'image/png',
    gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml',
    heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', avi: 'video/x-msvideo',
    mkv: 'video/x-matroska', webm: 'video/webm', '3gp': 'video/3gpp', wmv: 'video/x-ms-wmv',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
    opus: 'audio/ogg', amr: 'audio/amr', flac: 'audio/flac',
    pdf: 'application/pdf',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    json: 'application/json', html: 'text/html', htm: 'text/html', csv: 'text/csv',
    txt: 'text/plain', xml: 'application/xml', zip: 'application/zip',
};

/**
 * A folder of Google's per-product ZIPs, presented with the ZipReader
 * surface the parser uses.  Each entry carries `_path`, so the parser opens
 * the inner ZIP straight from disk — the files are never read into memory
 * (the old code read every file and re-zipped the folder in a Buffer, which
 * crashed VIPER on large returns).
 */
class FolderReader {
    constructor(root, options = {}) {
        this.root = root;
        this.security = options.security || null;
        this._skip = new Set((options.skipDirs || []).filter(Boolean).map(d => path.resolve(d).toLowerCase()));
        this._entries = null;
    }

    getEntries() {
        if (this._entries) return this._entries;
        const out = [];
        // A per-product ZIP the officer already extracted (its export summary
        // sits at the top of the folder) is read as that ZIP.
        if (FolderReader.isExtractedPart(this.root, this.security)) {
            this._entries = [FolderReader.dirPartEntry(this.root, path.basename(this.root))];
            return this._entries;
        }
        const walk = (dir, rel, depth) => {
            let names;
            try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
            for (const d of names) {
                const full = path.join(dir, d.name);
                const relName = rel ? `${rel}/${d.name}` : d.name;
                if (d.isDirectory()) {
                    if (depth >= FOLDER_SCAN_DEPTH) continue;
                    if (d.name === '_store' || this._skip.has(path.resolve(full).toLowerCase())) continue;
                    if (FolderReader.isExtractedPart(full, this.security)) { out.push(FolderReader.dirPartEntry(full, relName)); continue; }
                    walk(full, relName, depth + 1);
                } else if (d.isFile() && (FOLDER_EXTS.test(d.name) || (depth === 0 && LOOSE_DOC_EXTS.test(d.name)))) {
                    let size = 0;
                    try { size = fs.statSync(full).size; } catch (_) {}
                    out.push(FolderReader.fileEntry(full, relName, size));
                }
            }
        };
        walk(this.root, '', 0);
        this._entries = out;
        return out;
    }

    /**
     * True when a folder is an extracted per-product ZIP: an export summary
     * at its top level (a file named *ExportSummary*, or a small .txt with
     * the Service / Resource lines) and no ZIPs next to it.
     */
    static isExtractedPart(dir, security) {
        let names;
        try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return false; }
        const files = names.filter(d => d.isFile());
        if (!files.length || files.some(d => /\.zip$/i.test(d.name))) return false;
        if (files.some(d => /exportsummary/i.test(d.name))) return true;
        const s = security;
        const canDecrypt = !!(s && s.isUnlocked && s.isUnlocked() && s.isEncryptedBuffer && s.decryptBuffer);
        for (const d of files) {
            if (!/\.txt$/i.test(d.name)) continue;
            const full = path.join(dir, d.name);
            try {
                if (fs.statSync(full).size > SUMMARY_MAX) continue;
                let buf = fs.readFileSync(full);
                if (canDecrypt && s.isEncryptedBuffer(buf)) buf = s.decryptBuffer(buf);
                const text = buf.toString('utf-8');
                if (SUMMARY_LINE_RE.test(text) && /^\s*Service\s*:/mi.test(text)) return true;
            } catch (_) { /* unreadable (e.g. encrypted) — not a part */ }
        }
        return false;
    }

    /** Queue entry for an extracted per-product folder (opened as a DirPartReader). */
    static dirPartEntry(full, entryName) {
        return { entryName, isDirectory: false, size: 0, _dir: full, getData() { return Buffer.alloc(0); } };
    }

    static fileEntry(full, entryName, size) {
        return {
            entryName,
            isDirectory: false,
            size,
            _path: full,
            getData() { return fs.readFileSync(full); },
        };
    }

    _isEncrypted(p) {
        const s = this.security;
        if (!s || !s.isUnlocked || !s.isUnlocked() || !s.isEncryptedBuffer) return false;
        try {
            const fd = fs.openSync(p, 'r');
            try {
                const b = Buffer.alloc(8);
                fs.readSync(fd, b, 0, 8, 0);
                return s.isEncryptedBuffer(b);
            } finally { fs.closeSync(fd); }
        } catch (_) { return false; }
    }

    openStream(entry) {
        if (this._isEncrypted(entry._path)) {
            return Promise.resolve(Readable.from([this.security.decryptBuffer(fs.readFileSync(entry._path))]));
        }
        return Promise.resolve(fs.createReadStream(entry._path, { highWaterMark: 1024 * 1024 }));
    }

    extractEntryToFile(entry, dest) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(entry._path, dest);
        return Promise.resolve();
    }

    close() {}
}

/**
 * An explicit list of files and/or folders (the officer picked several parts
 * of one return, or VIPER added the sibling parts of the ZIP that was picked).
 * Same surface as FolderReader; folders in the list are walked like a folder
 * import.
 */
class FileListReader extends FolderReader {
    constructor(paths, options = {}) {
        super(null, options);
        this.paths = (Array.isArray(paths) ? paths : [paths]).filter(p => typeof p === 'string' && p);
        this._options = options;
    }

    getEntries() {
        if (this._entries) return this._entries;
        const out = [];
        const seen = new Set();
        for (const p of this.paths) {
            const key = path.resolve(p).toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            let st;
            try { st = fs.statSync(p); } catch (_) { continue; }
            if (st.isDirectory()) {
                const base = path.basename(p);
                for (const e of new FolderReader(p, this._options).getEntries()) {
                    const name = e._dir && e._dir === p ? base : `${base}/${e.entryName}`;
                    out.push(e._dir ? FolderReader.dirPartEntry(e._dir, name) : FolderReader.fileEntry(e._path, name, e.size));
                }
            } else if (st.isFile()) {
                out.push(FolderReader.fileEntry(p, path.basename(p), st.size));
            }
        }
        this._entries = out;
        return out;
    }
}

/**
 * An extracted per-product ZIP (a folder), read like the ZIP: every file
 * under it, entry names relative to the folder.  Files VIPER encrypted
 * (Field Security copies) are decrypted on read.
 */
class DirPartReader extends FolderReader {
    getEntries() {
        if (this._entries) return this._entries;
        const out = [];
        const reader = this;
        const walk = (dir, rel, depth) => {
            let names;
            try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
            for (const d of names) {
                if (out.length >= DIR_PART_MAX_FILES) return;
                const full = path.join(dir, d.name);
                const relName = rel ? `${rel}/${d.name}` : d.name;
                if (d.isDirectory()) {
                    if (depth < DIR_PART_MAX_DEPTH) walk(full, relName, depth + 1);
                } else if (d.isFile()) {
                    let size = 0;
                    try { size = fs.statSync(full).size; } catch (_) {}
                    out.push({
                        entryName: relName,
                        isDirectory: false,
                        size,
                        _path: full,
                        getData() {
                            const buf = fs.readFileSync(full);
                            const s = reader.security;
                            return (s && s.isUnlocked && s.isUnlocked() && s.isEncryptedBuffer && s.isEncryptedBuffer(buf)) ? s.decryptBuffer(buf) : buf;
                        },
                    });
                }
            }
        };
        walk(this.root, '', 0);
        this._entries = out;
        return out;
    }

    extractEntryToFile(entry, dest) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        if (this._isEncrypted(entry._path)) fs.writeFileSync(dest, entry.getData());
        else fs.copyFileSync(entry._path, dest);
        return Promise.resolve();
    }
}

/**
 * Stream the items of one JSON array out of a (possibly multi-GB) JSON
 * document without parsing the whole document.
 *   arrayKey = 'locations' → the array under the root object's "locations"
 *   arrayKey = null        → the root value is itself the array
 * Each object item is JSON.parse'd on its own and handed to onItem (awaited).
 */
async function streamJsonArray(readable, arrayKey, onItem, opts = {}) {
    const maxItem = opts.maxItemChars || 16 * 1024 * 1024;
    const dec = new StringDecoder('utf8');
    let depth = 0, inStr = false, esc = false;
    let keyBuf = null, lastStr = null;
    let inTarget = false, done = false, targetDepth = -1;
    let parts = null, partLen = 0, tooBig = false;
    const stats = { found: false, items: 0, bad: 0, oversized: 0 };

    const run = async (s) => {
        let start = parts ? 0 : -1;
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if (inStr) {
                if (esc) esc = false;
                else if (c === 92) esc = true;
                else if (c === 34) { inStr = false; if (keyBuf !== null) { lastStr = keyBuf; keyBuf = null; } continue; }
                if (keyBuf !== null && keyBuf.length < 200) keyBuf += s[i];
                continue;
            }
            if (c === 34) {
                inStr = true;
                if (!inTarget && depth === 1) keyBuf = '';
            } else if (c === 123 || c === 91) {
                if (inTarget && depth === targetDepth && c === 123 && !parts) {
                    parts = []; partLen = 0; tooBig = false; start = i;
                }
                if (c === 91 && !inTarget && !done &&
                    ((arrayKey == null && depth === 0) || (arrayKey != null && depth === 1 && lastStr === arrayKey))) {
                    inTarget = true; targetDepth = depth + 1; stats.found = true;
                }
                depth++;
            } else if (c === 125 || c === 93) {
                depth--;
                if (parts && depth === targetDepth) {
                    let text = null;
                    if (!tooBig) { parts.push(s.slice(start, i + 1)); text = parts.join(''); }
                    parts = null; start = -1;
                    if (text === null) { stats.oversized++; continue; }
                    let obj;
                    try { obj = JSON.parse(text); } catch (_) { stats.bad++; continue; }
                    stats.items++;
                    await onItem(obj);
                } else if (inTarget && c === 93 && depth === targetDepth - 1) {
                    inTarget = false; done = true;
                }
            } else if (c === 44 && depth === 1 && !inTarget) {
                lastStr = null;
            }
        }
        if (parts && start >= 0 && !tooBig) {
            const piece = s.slice(start);
            partLen += piece.length;
            if (partLen > maxItem) { tooBig = true; parts = []; }
            else parts.push(piece);
        }
    };

    for await (const chunk of readable) {
        await run(typeof chunk === 'string' ? chunk : dec.write(chunk));
    }
    await run(dec.end());
    return stats;
}

class GoogleWarrantParser {

    /**
     * Parse a Google warrant return.
     * @param {Buffer|string} input  ZIP file path (recommended) OR Buffer
     * @param {Object} [options]     { security }
     * @returns {Object} parsed warrant data
     */
    async parseOuterZip(input, options = {}) {
        // Build a parse context so handlers can write media to disk and tag
        // each photo with the master-bundle it came from.
        //   mediaRoot:  cases/{caseNumber}/Evidence/google-warrant   (optional)
        //   inputName:  '30136296-20260514-1'  (top-level zip basename without .zip)
        //   accountId:  populated as soon as we see it on an inner zip
        const firstPath = Array.isArray(input) ? input.find(p => typeof p === 'string') : input;
        const inputName = options.inputName || ((typeof firstPath === 'string')
            ? path.basename(firstPath).replace(/\.zip$/i, '')
            : 'warrant-' + Date.now());
        const ctx = {
            mediaRoot: options.mediaRoot || null,
            inputName,
            accountId: null,
            accountEmail: null,
            // Tracks photos extracted in *this* parse pass so we can report
            // counts in the import banner even if photos got streamed.
            mediaWritten: 0,
            mediaBytes: 0,
            mediaErrors: 0,
            security: options.security || null,
            // { email(em), location(loc) } — SQLite writer for large returns.
            sink: options.sink || null,
            storeDir: options.storeDir || null,
            storeKey: options.storeKey || null,
            // Breadcrumbs for the crash log (category being parsed, size).
            onMark: typeof options.onMark === 'function' ? options.onMark : null,
            emailSeq: 0,
            truncated: {},
            oversizeFiles: [],
            mboxErrors: 0
        };
        let zip;
        let isDir = false;
        const extra = Array.isArray(options.extraPaths) ? options.extraPaths.filter(p => typeof p === 'string' && p) : [];
        if (typeof input === 'string') {
            try { isDir = fs.statSync(input).isDirectory(); } catch (_) {}
        }
        if (Array.isArray(input) || (typeof input === 'string' && extra.length)) {
            // Several parts of one return (picked together, or the picked
            // ZIP plus its sibling parts) — parsed as one return.
            const list = (Array.isArray(input) ? input : [input]).concat(extra);
            zip = new FileListReader(list, { security: options.security, skipDirs: [options.mediaRoot] });
        } else if (isDir) {
            zip = new FolderReader(input, { security: options.security, skipDirs: [options.mediaRoot] });
        } else if (typeof input === 'string') {
            // A single ZIP is queued like any other part: it may be an outer
            // ZIP of bundles, one numbered master bundle, or a single
            // per-product ZIP — the content decides.
            zip = new FileListReader([input], { security: options.security });
        } else {
            zip = await openZip(input, { security: options.security });
        }
        try {
            return await this._parseFromZip(zip, options, ctx);
        } finally {
            zip.close();
        }
    }

    async _parseFromZip(zip, options, ctx) {
        ctx = ctx || { mediaRoot: null, inputName: 'warrant', accountId: null, accountEmail: null, mediaWritten: 0, mediaBytes: 0, mediaErrors: 0 };
        this._ensureCtx(ctx);
        const entries = zip.getEntries();
        const _diag = { outerEntries: entries.length, innerZipsFound: 0, processed: 0, noRecords: 0, skippedMaster: 0, skippedPattern: 0, errors: [], byCategory: [] };
        console.log(`[google-warrant] _parseFromZip: outer has ${entries.length} entries`);

        const result = {
            accountEmail: null,
            accountId: null,
            dateRange: { start: null, end: null },
            coverLetter: null,
            categories: [],
            subscriber: null,
            changeHistory: [],
            emails: [],
            emailMetadata: [],
            locationRecords: [],
            semanticLocations: [],
            devices: [],
            installs: [],
            library: [],
            userActivity: [],
            chatMessages: [],
            chatUserInfo: null,
            chatGroupInfo: [],
            hangoutsInfo: null,
            googlePay: { instruments: [], transactions: [], addresses: [], customerInfo: null },
            driveFiles: [],
            accessLogActivity: [],
            aggregatedActivity: [],
            myActivity: [],
            ipActivity: [],
            playStorePreferences: [],
            contacts: [],
            calendars: [],
            calendarSettings: null,
            tasks: [],
            mailUserSettings: null,
            voiceSubscriber: null,
            meetHistory: [],
            linkedByPhone: [],
            // GooglePhotos.PhotoResourceLegal media — files extracted to disk.
            //   { filename, path (absolute), relPath (relative to mediaRoot),
            //     mimeType, size, bundle, takenAt? (parsed from name) }
            photos: [],
            // Track the master bundles seen during this parse so the renderer
            // can show "Imported from: 30136296-20260514-1, ...-2, ...-3" and
            // the auto-merge logic can dedupe by sourceFile.
            bundleSources: [],
            // Generic fallback bucket: any category we don't have an explicit
            // handler for ends up here so the renderer can still display it.
            //   { [category]: { html: [{name, text, tables}], csv: [{name, rows}], json: [{name, data}], other: [{name, ext}] } }
            rawSections: {},
            noRecordCategories: []
        };

        // Process every ZIP in one queue.  Each one is opened and its CONTENT
        // decides what it is:
        //   • container — holds more ZIPs and no export summary (outer ZIP,
        //     numbered master bundle, or any other bundle Google / the
        //     officer wrapped around the parts).  Its ZIPs are queued, to
        //     MAX_CONTAINER_DEPTH levels — large returns nest bundles.
        //   • per-product ZIP — category from the file name, else from the
        //     export summary's Service / Resource lines, else sniffed.
        // Container readers stay open until the queue drains (their entries'
        // getData() depends on them).
        const workQueue = [];      // { entry, ownerZip, sourceLabel, depth }
        const openReaders = [];    // { reader, tempPath }
        const otherFiles = [];     // loose .mbox — { entry, reader }
        const looseDocs = [];      // loose txt/html/csv/json — { entry, reader }
        // Same part seen twice (outer level AND inside a bundle, or picked
        // twice) is parsed once.  Name + size: split parts share no name.
        const seenInner = new Set();
        _diag.duplicates = 0;
        _diag.containersOpened = 0;

        const queueLevel = (list, reader, sourceLabel, depth) => {
            let added = 0;
            for (const entry of list) {
                if (!entry || entry.isDirectory) continue;
                const name = entry.entryName || '';
                const lower = name.toLowerCase();
                if (entry._dir || lower.endsWith('.zip')) {
                    workQueue.push({ entry, ownerZip: reader, sourceLabel, depth });
                    added++;
                } else if (lower.endsWith('.pdf')) {
                    const item = { name: path.basename(name), size: entry.size != null ? entry.size : (entry.header && entry.header.size) };
                    if (!result.coverLetter) result.coverLetter = item;
                    else this._rawBucket(result, LOOSE_DOCS).other.push({ name: item.name, ext: 'pdf', size: item.size || 0 });
                } else if (lower.endsWith('.mbox')) {
                    // Loose mbox (extracted from an inner zip that was too large)
                    otherFiles.push({ entry, reader });
                } else if (LOOSE_DOC_EXTS.test(lower) && looseDocs.length < LOOSE_DOC_COUNT) {
                    looseDocs.push({ entry, reader });
                }
            }
            return added;
        };
        queueLevel(entries, zip, 'outer', 0);
        _diag.innerZipsFound = workQueue.length;
        console.log(`[google-warrant] inner zip candidates: ${workQueue.length}`);

        // Process the queue (containers append to it while it is walked)
        for (let qi = 0; qi < workQueue.length; qi++) {
            const work = workQueue[qi];
            const zipEntry = work.entry;
            const ownerZip = work.ownerZip;
            const sourceLabel = work.sourceLabel;
            const fileName = path.basename(zipEntry.entryName);
            const sizeMB = ((zipEntry.size || 0) / (1024 * 1024)).toFixed(1);

            const dedupKey = zipEntry._dir
                ? 'dir|' + path.resolve(zipEntry._dir).toLowerCase()
                : fileName.toLowerCase() + '|' + (zipEntry.size || 0);
            if (seenInner.has(dedupKey)) {
                _diag.duplicates++;
                console.log(`[google-warrant]   DEDUP skip: ${fileName} (already processed; src=${sourceLabel})`);
                continue;
            }
            seenInner.add(dedupKey);

            // Service.Resource from the standard file name, e.g.
            //   suspect@example.com.518160276335.GooglePhotos.PhotoResourceLegal_005.zip
            //   suspect@example.com.518160276335.GoogleMeet.UserSessions_001.Preserved.zip
            // (any extra dotted marker before .zip is accepted).  Names that
            // do not match are no longer skipped — the content decides.
            // (an extracted folder keeps the ZIP's name without ".zip").
            const nameSvc = GoogleWarrantParser.serviceFromName(zipEntry._dir && !/\.zip$/i.test(fileName) ? fileName + '.zip' : fileName);
            let category = nameSvc ? `${nameSvc.service}.${nameSvc.resource}` : null;

            // Declare cleanup-able locals OUTSIDE the try so the catch can also see them.
            let innerZip = null;
            let tempInnerPath = null;
            let keepOpen = false;
            try {
                // Inner ZIP can be multi-GB on its own (e.g. Mail.MessageContent).
                // Files on disk are opened in place; inside a zip, anything over
                // INNER_BUFFER_MAX is extracted to a temp file and read from
                // disk instead of being buffered.
                if (zipEntry._dir) {
                    innerZip = new DirPartReader(zipEntry._dir, { security: ctx.security });
                } else if (zipEntry._path) {
                    innerZip = await openZip(zipEntry._path, { security: ctx.security });
                } else if (typeof ownerZip.extractEntryToTemp === 'function' && zipEntry.size && zipEntry.size > INNER_BUFFER_MAX) {
                    tempInnerPath = await ownerZip.extractEntryToTemp(zipEntry, '.zip');
                    innerZip = await openZip(tempInnerPath);
                } else {
                    innerZip = await openZip(zipEntry.getData());
                }
                const innerEntries = innerZip.getEntries();
                const shape = this._classifyInnerZip(innerEntries, nameSvc);

                if (shape.kind === 'container') {
                    if (MASTER_BUNDLE_RE.test(fileName)) {
                        // "Imported from: ...-1, ...-2, ...-3" + auto-merge key
                        const bundleLabel = fileName.replace(/\.zip$/i, '');
                        if (!result.bundleSources.includes(bundleLabel)) result.bundleSources.push(bundleLabel);
                        _diag.masterBundlesOpened = (_diag.masterBundlesOpened || 0) + 1;
                    }
                    if (work.depth >= MAX_CONTAINER_DEPTH) {
                        _diag.errors.push({ category: `bundle:${fileName}`, sizeMB: Number(sizeMB), source: sourceLabel, error: 'Bundles nested too deeply — open this ZIP on its own' });
                        continue;
                    }
                    this._mark(ctx, 'google-warrant:bundle', { bundle: fileName, sizeMB: Number(sizeMB), depth: work.depth });
                    const added = queueLevel(innerEntries, innerZip, `bundle:${fileName}`, work.depth + 1);
                    console.log(`[google-warrant]   bundle ${fileName} (${sizeMB} MB, src=${sourceLabel}): +${added} zip(s) queued`);
                    _diag.containersOpened++;
                    _diag.innerZipsFound += added;
                    keepOpen = true;
                    openReaders.push({ reader: innerZip, tempPath: tempInnerPath });
                    continue;
                }

                const summary = shape.summary;
                const meta = summary ? this.parseExportSummary(summary.text) : null;
                if (!category && meta && meta.service) {
                    const svc = meta.service.replace(/\s+/g, '');
                    const res = (meta.resource || 'Unknown').replace(/\s+/g, '');
                    category = `${svc}.${res}`;
                }
                if (!category) category = this._sniffCategory(innerEntries, fileName);
                if (!nameSvc && !summary) {
                    // No standard name and no export summary: only taken when
                    // it is plainly Google's (e.g. the CyberTip report ZIP, a
                    // bare mbox).  Anything else in the folder is listed, not
                    // parsed as evidence.
                    const googleish = /google/i.test(fileName) ||
                        innerEntries.some(e => e && /google/i.test(e.entryName || '')) ||
                        /^(Mail|LocationHistory)\./.test(category);
                    if (!googleish) {
                        _diag.skippedPattern++;
                        this._rawBucket(result, LOOSE_DOCS).other.push({ name: fileName, ext: 'zip', size: zipEntry.size || 0, note: 'Not recognised as part of the Google return — not imported' });
                        _diag.byCategory.push({ category: fileName, sizeMB: Number(sizeMB), source: sourceLabel, result: 'skipped-not-google' });
                        continue;
                    }
                }
                const dot = category.indexOf('.');
                const service = dot > 0 ? category.slice(0, dot) : category;
                const resource = dot > 0 ? category.slice(dot + 1) : 'Unknown';
                if (!nameSvc) _diag.byContent = (_diag.byContent || 0) + 1;

                // Account: from the file name, else from the export summary.
                if (!result.accountEmail || !result.accountId) {
                    const idMatch = fileName.match(/^(.+?)\.(\d+)\./);
                    const email = idMatch ? idMatch[1] : (meta && meta.email);
                    const acct = idMatch ? idMatch[2] : (meta && meta.accountId);
                    if (!result.accountEmail && email) { result.accountEmail = email; ctx.accountEmail = email; }
                    if (!result.accountId && acct) { result.accountId = acct; ctx.accountId = acct; }
                }

                this._mark(ctx, 'google-warrant:category', { category, sizeMB: Number(sizeMB), source: sourceLabel });
                console.log(`[google-warrant]   ${category} (${sizeMB} MB, src=${sourceLabel})${nameSvc ? '' : ' [by content]'}`);

                if (meta && meta.dateRange && (meta.dateRange.start || meta.dateRange.end)) {
                    const dr = result.dateRange;
                    if (meta.dateRange.start && (!dr.start || meta.dateRange.start < dr.start)) dr.start = meta.dateRange.start;
                    if (meta.dateRange.end && (!dr.end || meta.dateRange.end > dr.end)) dr.end = meta.dateRange.end;
                }

                if (shape.noRecords || /\.NoRecords(?:\.[\w]+)*\.zip$/i.test(fileName)) {
                    if (!result.noRecordCategories.includes(category)) result.noRecordCategories.push(category);
                    _diag.noRecords++;
                    _diag.byCategory.push({ category, sizeMB: Number(sizeMB), source: sourceLabel, result: 'no-records' });
                    continue;
                }

                if (!result.categories.includes(category)) result.categories.push(category);
                // A split category (_001, _002 …) that was "no records" in
                // one part but has data in another is not "no records".
                const nr = result.noRecordCategories.indexOf(category);
                if (nr >= 0) result.noRecordCategories.splice(nr, 1);

                // Route to appropriate parser based on service.resource
                ctx.currentZip = innerZip;
                ctx._summaryEntryName = summary ? summary.entry.entryName : null;
                try {
                    await this._parseCategory(service, resource, innerEntries, result, ctx, sourceLabel);
                } finally {
                    ctx.currentZip = null;
                    ctx._summaryEntryName = null;
                }
                _diag.processed++;
                _diag.byCategory.push({ category, sizeMB: Number(sizeMB), source: sourceLabel, result: 'ok' });
            } catch (err) {
                const label = category || fileName;
                console.error(`[google-warrant] Error parsing ${label} (${sizeMB} MB, src=${sourceLabel}):`, err.message);
                _diag.errors.push({ category: label, sizeMB: Number(sizeMB), source: sourceLabel, error: err.message, stack: err.stack });
                _diag.byCategory.push({ category: label, sizeMB: Number(sizeMB), source: sourceLabel, result: 'error', error: err.message });
            } finally {
                if (!keepOpen) {
                    try { if (innerZip) innerZip.close(); } catch (_) {}
                    if (tempInnerPath) { try { fs.unlinkSync(tempInnerPath); } catch (_) {} }
                }
            }
        }

        // Loose documents (CyberTip / production summaries next to the parts)
        for (const { entry, reader } of looseDocs) {
            if ((entry.size || 0) > LOOSE_DOC_MAX) {
                this._rawBucket(result, LOOSE_DOCS).other.push({ name: path.basename(entry.entryName), ext: path.extname(entry.entryName).slice(1).toLowerCase(), size: entry.size || 0, note: 'Too large to display' });
                continue;
            }
            const prev = ctx.currentZip;
            ctx.currentZip = reader;
            try { this._captureEntryToRawSection(LOOSE_DOCS, entry, result); }
            finally { ctx.currentZip = prev; }
        }

        // Handle loose MBOX files (not inside an inner ZIP) — streamed.
        for (const { entry, reader } of otherFiles) {
            try {
                this._mark(ctx, 'google-warrant:loose-mbox', { name: path.basename(entry.entryName), sizeMB: Math.round((entry.size || 0) / 1048576) });
                const stm = await reader.openStream(entry);
                await this.parseMboxStream(stm, (em) => this._emitEmail(em, result, ctx), ctx);
            } catch (err) {
                console.error('Error parsing loose mbox:', err.message);
                _diag.errors.push({ category: 'loose-mbox:' + path.basename(entry.entryName), sizeMB: Math.round((entry.size || 0) / 1048576), error: err.message });
            }
        }

        // Close bundle readers and unlink temp files
        for (const br of openReaders) {
            try { br.reader.close(); } catch (_) {}
            if (br.tempPath) { try { fs.unlinkSync(br.tempPath); } catch (_) {} }
        }

        // Surface diagnostics on the result so the renderer can display them
        result._diagnostics = _diag;
        _diag.photosExtracted = ctx.mediaWritten;
        _diag.photosBytes = ctx.mediaBytes;
        _diag.photosErrors = ctx.mediaErrors;
        // If we didn't recurse through any master bundle, the input itself
        // is the "bundle" — record it so multi-part auto-merge has something
        // to key on. Same logic when caller is parsing a virtual outer zip
        // built from a folder of inner zips (ctx.inputName then is generic).
        if (!result.bundleSources.length && ctx.inputName) {
            result.bundleSources.push(ctx.inputName);
        }
        console.log(`[google-warrant] DONE: ${_diag.processed} with-records + ${_diag.noRecords} no-records + ${_diag.containersOpened} bundles-opened (${_diag.masterBundlesOpened || 0} numbered) + ${_diag.byContent || 0} by-content + ${_diag.duplicates} duplicates + ${_diag.errors.length} errors  /  ${_diag.innerZipsFound} total zips`);
        if (ctx.mediaWritten) {
            console.log(`[google-warrant]   media extracted: ${ctx.mediaWritten} file(s), ${(ctx.mediaBytes/1024/1024).toFixed(1)} MB (errors: ${ctx.mediaErrors})`);
        }
        if (_diag.errors.length) {
            console.log('[google-warrant] error summary:');
            for (const e of _diag.errors) console.log(`  - ${e.category} (${e.sizeMB} MB, src=${e.source || 'outer'}): ${e.error}`);
        }

        this._capResult(result, ctx);
        _diag.mboxErrors = ctx.mboxErrors;
        return result;
    }

    /**
     * Route parsing to the correct handler based on service/resource
     * @param {string} service
     * @param {string} resource
     * @param {Array}  innerEntries
     * @param {Object} result
     * @param {Object} ctx          Parse context (mediaRoot, accountId, …). May be undefined for legacy callers.
     * @param {string} sourceLabel  'outer' | 'bundle:<filename>' — for diagnostics + per-bundle media subdir
     */
    async _parseCategory(service, resource, innerEntries, result, ctx, sourceLabel) {
        ctx = ctx || { mediaRoot: null, inputName: 'warrant', accountId: null, mediaWritten: 0, mediaBytes: 0, mediaErrors: 0 };
        this._ensureCtx(ctx);
        const key = `${service}.${resource}`;

        // Every file a handler reads is noted; whatever no handler touched is
        // kept afterwards (Other Data / case folder) instead of being dropped.
        const touched = new Set();
        const prevTouched = ctx._touched;
        ctx._touched = touched;
        const summaryName = ctx._summaryEntryName || null;
        innerEntries = innerEntries
            .filter(e => e && !(summaryName && e.entryName === summaryName) && !/exportsummary/i.test(path.basename(e.entryName || '')))
            .map(e => this._trackEntry(e, touched));
        try {
            await this._parseCategoryInner(key, service, resource, innerEntries, result, ctx, sourceLabel);
            await this._keepUntouched(key, innerEntries, touched, result, ctx);
        } finally {
            ctx._touched = prevTouched;
        }
    }

    /** Entry proxy that records when its bytes are read. */
    _trackEntry(e, touched) {
        if (!e || e.isDirectory) return e;
        const w = Object.create(e);
        w.getData = function () { touched.add(w); return e.getData.apply(e, arguments); };
        return w;
    }

    /**
     * Files in a per-product ZIP that the category's handler did not read
     * (a new file type, a new sub-folder, an image next to the HTML) are kept:
     * text-like files go to Other Data, everything else is copied to the
     * case folder and listed there.
     */
    async _keepUntouched(key, entries, touched, result, ctx) {
        for (const e of entries) {
            if (!e || e.isDirectory || touched.has(e)) continue;
            const name = (e.entryName || '').split('/').pop();
            if (!name || /norecords/i.test(name)) continue;
            if ((e.size || 0) === 0) continue;
            if (TEXTLIKE_RE.test(GoogleWarrantParser.baseName(name)) && (e.size || 0) <= MAX_INLINE_ENTRY) {
                this._captureEntryToRawSection(key, e, result);
                continue;
            }
            const lower = name.toLowerCase();
            const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
            const rec = await this._writeEntryToMedia(e, ctx, key, true);
            const item = { name, ext: ext || 'bin', size: rec ? rec.size : (e.size || 0), relPath: rec ? rec.relPath : null };
            if (rec) {
                const mime = GoogleWarrantParser.sniffMime(rec.path) || GoogleWarrantParser.mimeFromName(name);
                if (mime) item.mimeType = mime;
            }
            this._rawBucket(result, key).other.push(item);
            ctx.keptFiles = (ctx.keptFiles || 0) + 1;
        }
    }

    _rawBucket(result, category) {
        if (!result.rawSections[category]) result.rawSections[category] = { html: [], csv: [], json: [], other: [] };
        return result.rawSections[category];
    }

    async _parseCategoryInner(key, service, resource, innerEntries, result, ctx, sourceLabel) {
        // Any file this handler would read whole that is too big to parse
        // safely is copied out to the case folder (nothing lost) and skipped.
        const keep = [];
        for (const e of innerEntries) {
            if (e && !e.isDirectory && (e.size || 0) > MAX_INLINE_ENTRY && !this._isStreamedEntry(key, e)) {
                await this._saveOversizeEntry(e, key, result, ctx);
            } else {
                keep.push(e);
            }
        }
        innerEntries = keep;

        // Every Drive part (whatever Google calls the resource) holds the
        // account's Drive files and their metadata.
        const route = /^Drive\./.test(key) ? 'Drive.Files' : key;
        switch (route) {
            case 'GoogleAccount.SubscriberInfo':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        const parsed = this.parseSubscriberInfo(e.getData().toString('utf-8'));
                        // Split returns can carry SubscriberInfo in more than
                        // one part: keep the first profile, add every IP row.
                        if (!result.subscriber) result.subscriber = parsed;
                        if (!Array.isArray(result.ipActivity)) result.ipActivity = [];
                        result.ipActivity.push(...(parsed.ipActivity || []));
                    }
                }
                break;

            case 'GoogleAccount.ChangeHistory':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        const rows = this.parseChangeHistory(e.getData().toString('utf-8'));
                        result.changeHistory = this._concat(result.changeHistory, rows);
                    }
                }
                break;

            case 'Mail.MessageContent':
            case 'Mail.Messages':            // newer Google warrant schema
            case 'Gmail.Messages':           // alt naming
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.mbox')) {
                        const stm = await this._entryStream(e, ctx);
                        await this.parseMboxStream(stm, (em) => this._emitEmail(em, result, ctx), ctx);
                    }
                }
                break;

            case 'Mail.MessageInformation':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.json')) {
                        try {
                            const meta = this.parseMailMetadata(e.getData().toString('utf-8'));
                            result.emailMetadata.push(meta);
                        } catch (err) { /* skip bad JSON */ }
                    }
                }
                break;

            case 'Mail.UserSettings':
                result.mailUserSettings = this._mergeBucket(result.mailUserSettings, this._captureGenericCategory(key, innerEntries));
                break;

            case 'LocationHistory.Records':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        const stm = await this._entryStream(e, ctx);
                        await streamJsonArray(stm, 'locations', (loc) => this._emitLocation(this._mapLocation(loc), result, ctx));
                    }
                }
                break;

            case 'LocationHistory.SemanticLocationHistory':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        const stm = await this._entryStream(e, ctx);
                        await streamJsonArray(stm, 'timelineObjects', (obj) => {
                            const m = this._mapSemantic(obj);
                            if (m) this._pushCapped(result.semanticLocations, 'semanticLocations', m, ctx);
                        });
                    }
                }
                break;

            case 'GooglePlayStore.Devices':
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.devices = this._concat(result.devices, this.parseDevicesCsv(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'GooglePlayStore.Installs':
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.installs = this._concat(result.installs, this.parseInstallsCsv(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'GooglePlayStore.Library':
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.library = this._concat(result.library, this.parseLibraryCsv(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'GooglePlayStore.UserActivity':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        result.userActivity = this._concat(result.userActivity, this.parseUserActivityHtml(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'GooglePlayStore.UserPreferences':
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.playStorePreferences = this._concat(result.playStorePreferences, this.csvToObjects(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'GoogleChat.Messages':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        try {
                            result.chatMessages.push(JSON.parse(e.getData().toString('utf-8')));
                        } catch (err) { /* skip */ }
                    } else if (e.entryName.endsWith('.html')) {
                        result.chatMessages.push({ type: 'html', content: this._capText(e.getData().toString('utf-8'), 'chatHtml', ctx) });
                    }
                }
                break;

            case 'GoogleChat.UserInfo':
                for (const e of innerEntries) {
                    if (!e.entryName.includes('ExportSummary') && !e.entryName.includes('NoRecords')) {
                        const t = e.getData().toString('utf-8');
                        result.chatUserInfo = this._capText(result.chatUserInfo ? result.chatUserInfo + '\n\n' + t : t, 'chatUserInfo', ctx);
                    }
                }
                break;

            case 'GoogleChat.GroupInfo':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        try { result.chatGroupInfo.push(JSON.parse(e.getData().toString('utf-8'))); }
                        catch (err) { /* skip */ }
                    }
                }
                break;

            case 'Hangouts.ContentAndMetadata':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.txt') && !e.entryName.includes('ExportSummary')) {
                        result.hangoutsInfo = Object.assign(this.parseHangoutsUserInfo(e.getData().toString('utf-8')), result.hangoutsInfo || {});
                    }
                }
                break;

            case 'AccessLogActivity.Activity':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        const parsed = this.parseAccessLogHtml(e.getData().toString('utf-8'));
                        if (Array.isArray(parsed)) result.accessLogActivity.push(...parsed);
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        // Newer returns ship the access log as CSV.
                        const rows = this._accessLogRowsFromCsv(e.getData().toString('utf-8'));
                        for (const r of rows) this._pushCapped(result.accessLogActivity, 'accessLogActivity', r, ctx);
                    }
                }
                break;

            case 'AccessLogActivity.Devices':
                // Newer Google warrant schema: per-device access log table.
                // Reuse the access-log HTML parser and ALSO mirror entries
                // into result.devices so the Devices sidebar tab lights up.
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        const rows = this.parseAccessLogHtml(e.getData().toString('utf-8')) || [];
                        // Some warrant returns put device columns in the same table;
                        // copy them into the device list (deduplicated by raw row).
                        for (const r of rows) {
                            result.devices.push({
                                manufacturer: r.manufacturer || null,
                                model: r.model || r.device || r.details || null,
                                deviceName: r.deviceName || r.device || null,
                                lastActive: r.timestamp || r.lastActive || null,
                                _raw: r
                            });
                        }
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        const rows = this.csvToObjects(e.getData().toString('utf-8'));
                        const col = (r, ...names) => { for (const n of names) { if (r[n]) return r[n]; } return null; };
                        result.devices.push(...rows.map(r => ({
                            manufacturer: col(r, 'Manufacturer', 'manufacturer', 'Brand Name', 'Brand'),
                            model: col(r, 'Model', 'model', 'Device Model', 'Marketing Name'),
                            deviceName: col(r, 'Device Name', 'Name', 'Marketing Name'),
                            lastActive: col(r, 'Last Active', 'Device Last Activity Time', 'Last Activity Time', 'Timestamp'),
                            _raw: r
                        })));
                    }
                }
                break;

            case 'AccessLogActivity.AggregatedActivities':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        const rows = this.parseGenericHtmlTables(e.getData().toString('utf-8'));
                        result.aggregatedActivity.push(...rows);
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.aggregatedActivity.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'MyActivity.MyActivity':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html')) {
                        // Reuse Play Store user-activity HTML parser (same mdl-card layout)
                        const acts = this.parseUserActivityHtml(e.getData().toString('utf-8'));
                        if (Array.isArray(acts)) result.myActivity.push(...acts);
                    } else if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        try { result.myActivity.push(JSON.parse(e.getData().toString('utf-8'))); }
                        catch (err) { /* skip */ }
                    }
                }
                break;

            // Google Pay categories
            case 'GooglePay.Transactions':
            case 'GooglePay.PaymentMethods':
            case 'GooglePay.PaymentInstruments':
            case 'GooglePay.CustomerInformation':
            case 'GooglePay.BillingInformation':
            case 'Google Pay.Transactions':
                for (const e of innerEntries) {
                    if (/\.txt$/i.test(e.entryName || '')) {
                        // Newer returns: Google Pay/<Customer|Billing> Information/*.txt
                        this._googlePayText(e.getData().toString('utf-8'), resource, result);
                        this._captureEntryToRawSection(key, e, result);
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        const rows = this.csvToObjects(e.getData().toString('utf-8'));
                        if (resource.toLowerCase().includes('transaction')) {
                            result.googlePay.transactions.push(...rows);
                        } else if (resource.toLowerCase().includes('customer')) {
                            result.googlePay.customerInfo = rows[0] || result.googlePay.customerInfo;
                        } else {
                            result.googlePay.instruments.push(...rows);
                        }
                    } else if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        const parsed = this.parseGooglePayHtml(e.getData().toString('utf-8'));
                        if (parsed.transactions) result.googlePay.transactions.push(...parsed.transactions);
                        if (parsed.instruments) result.googlePay.instruments.push(...parsed.instruments);
                        if (parsed.addresses) result.googlePay.addresses.push(...parsed.addresses);
                        if (resource.toLowerCase().includes('customer')) {
                            // Store summary HTML text under customerInfo for display
                            const root = parseHTML(e.getData().toString('utf-8'));
                            result.googlePay.customerInfo = result.googlePay.customerInfo || {};
                            result.googlePay.customerInfo._html = root.text.trim().slice(0, 8000);
                        }
                    }
                }
                break;

            // Drive
            case 'Drive.Files':
            case 'Drive.DriveFiles':                 // newer naming
            case 'Drive.DriveMetadata':
            case 'Drive.FileContentAndMetadata':
            case 'Drive.DriveFileContent':
                for (const e of innerEntries) {
                    if (e.isDirectory) continue;
                    const name = e.entryName.split('/').pop();
                    if (!name) continue;
                    // "photo.json(1)" is Google's second "photo.json".
                    const lower = GoogleWarrantParser.baseName(name).toLowerCase();

                    if (lower.endsWith('.json') && !lower.includes('exportsummary')) {
                        try { result.driveFiles.push(JSON.parse(e.getData().toString('utf-8'))); }
                        catch (err) { /* skip */ }
                    } else if (lower.endsWith('.csv')) {
                        result.driveFiles.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    } else if (lower.endsWith('.html') && !lower.includes('exportsummary')) {
                        // Newer Drive.DriveFiles ships an index.html table of files
                        const rows = this.parseGenericHtmlTables(e.getData().toString('utf-8'));
                        result.driveFiles.push(...rows);
                    } else {
                        // Binary file (image, video, PDF, doc, etc.)
                        // Written to the case folder like photos — never
                        // base64-inlined (a large Drive used to be held in
                        // memory, cloned over IPC and put in localStorage).
                        // Type by name, else by content (Google Docs come
                        // with no extension; duplicates end in "(1)").
                        const rec = await this._writeEntryToMedia(e, ctx, key, true);
                        const mimeType = GoogleWarrantParser.fileMime(name, rec && rec.path);
                        result.driveFiles.push({
                            _isFile: true,
                            name: name,
                            path: e.entryName,
                            mimeType: mimeType,
                            size: rec ? rec.size : (e.size || 0),
                            relPath: rec ? rec.relPath : null,
                            stub: !rec
                        });
                    }
                }
                break;

            // ─── Newer Google warrant categories — capture generically ─────
            case 'Contacts.Contacts':
                // Try to extract structured contact rows from HTML/CSV
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.contacts.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    } else if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        result.contacts.push(...this.parseGenericHtmlTables(e.getData().toString('utf-8')));
                    } else if (e.entryName.toLowerCase().endsWith('.vcf')) {
                        result.contacts.push({ _vcard: e.getData().toString('utf-8') });
                    } else if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        try { result.contacts.push(JSON.parse(e.getData().toString('utf-8'))); }
                        catch (err) { /* skip */ }
                    }
                }
                break;

            case 'Calendar.Calendars':
                for (const e of innerEntries) {
                    if (e.entryName.toLowerCase().endsWith('.ics')) {
                        result.calendars.push({ _ics: true, name: e.entryName.split('/').pop(), content: this._capText(e.getData().toString('utf-8'), 'calendarIcs', ctx) });
                    } else if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        result.calendars.push(...this.parseGenericHtmlTables(e.getData().toString('utf-8')));
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.calendars.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'Calendar.UserSettings':
                result.calendarSettings = this._mergeBucket(result.calendarSettings, this._captureGenericCategory(key, innerEntries));
                break;

            case 'Voice.SubscriberInformation':
                result.voiceSubscriber = this._mergeBucket(result.voiceSubscriber, this._captureGenericCategory(key, innerEntries));
                break;

            case 'GoogleMeet.MeetingHistory':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        result.meetHistory.push(...this.parseGenericHtmlTables(e.getData().toString('utf-8')));
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.meetHistory.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    }
                }
                break;

            case 'Tasks.TaskList':
            case 'Tasks.Tasks':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        result.tasks.push(...this.parseGenericHtmlTables(e.getData().toString('utf-8')));
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.tasks.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    } else if (e.entryName.endsWith('.json') && !e.entryName.includes('ExportSummary')) {
                        try { result.tasks.push(JSON.parse(e.getData().toString('utf-8'))); }
                        catch (err) { /* skip */ }
                    }
                }
                break;

            case 'GoogleAccountTargetAssociation.LinkedByPhone':
            case 'GoogleAccountTargetAssociation.LinkedByCookies':
                for (const e of innerEntries) {
                    if (e.entryName.endsWith('.html') && !e.entryName.includes('ExportSummary')) {
                        result.linkedByPhone.push(...this.parseGenericHtmlTables(e.getData().toString('utf-8')));
                    } else if (e.entryName.toLowerCase().endsWith('.csv')) {
                        result.linkedByPhone.push(...this.csvToObjects(e.getData().toString('utf-8')));
                    }
                }
                break;

            // ─── Google Photos / Media-bearing categories ───────────────
            // PhotoResourceLegal: typically the largest payload in any
            // warrant — contains the actual JPG/MP4/HEIC files plus a
            // companion JSON/HTML metadata file. We stream each binary to
            // disk under ctx.mediaRoot (instead of base64-inlining into
            // the result blob, which would blow up localStorage and JSON
            // serialization for multi-GB returns).
            case 'GooglePhotos.PhotoResourceLegal':
            case 'GooglePhotos.Photos':
            case 'GooglePhotos.Videos':
            case 'GooglePhotos.AlbumLegal':
            case 'GoogleFiWireless.Voicemails':
            case 'GoogleFiWireless.Voicemails&Greetings':
            case 'GoogleMeet.MediaInformation':
            case 'GoogleMeet.UserSessions':
            case 'YoutubeAndYoutubeMusic.MediaUploads':
            case 'Keep.Media':
                for (const e of innerEntries) {
                    await this._extractMediaEntry(e, result, ctx, sourceLabel, key);
                }
                break;

            default:
                // Unknown category — capture into rawSections so investigators
                // can still see HTML/CSV/JSON content in the Other Data tab.
                // This is the safety net against future Google schema changes.
                console.log(`[google-warrant] No explicit handler for category "${key}" — capturing to rawSections`);
                for (const e of innerEntries) {
                    if (!e || e.isDirectory) continue;
                    const lower = (e.entryName || '').toLowerCase();
                    // Other AccessLogActivity.* parts (e.g. Identifiers) that
                    // are IP/time tables belong with the access log.
                    if (service === 'AccessLogActivity' && lower.endsWith('.csv')) {
                        const text = e.getData().toString('utf-8');
                        const rows = this._accessLogRowsFromCsv(text, true);
                        if (rows.length) {
                            for (const r of rows) this._pushCapped(result.accessLogActivity, 'accessLogActivity', r, ctx);
                            continue;
                        }
                    }
                    // Binaries are kept afterwards by _keepUntouched.
                    if (TEXTLIKE_RE.test(GoogleWarrantParser.baseName(lower))) this._captureEntryToRawSection(key, e, result);
                }
                break;
        }
    }

    // ─── Split / nested return helpers ──────────────────────────────────

    /** { service, resource } from a standard per-product ZIP name, or null. */
    static serviceFromName(fileName) {
        const m = String(fileName || '').match(SERVICE_ZIP_RE);
        return m ? { service: m[1], resource: m[2] } : null;
    }

    _safeText(entry, max) {
        try {
            if (!entry || entry.isDirectory) return '';
            if ((entry.size || 0) > (max || SUMMARY_MAX)) return '';
            const buf = entry.getData();
            return buf ? buf.toString('utf-8') : '';
        } catch (_) { return ''; }
    }

    /**
     * The export summary of a per-product ZIP: the file named *ExportSummary*,
     * else a small root-level .txt that carries the summary key lines.
     */
    _findSummary(files, allowCover) {
        for (const e of files) {
            if (/exportsummary/i.test(path.basename(e.entryName || ''))) {
                return { entry: e, text: this._safeText(e, 4 * SUMMARY_MAX) };
            }
        }
        for (const e of files) {
            const n = e.entryName || '';
            if (n.includes('/') || !/\.txt$/i.test(n) || (e.size || 0) > SUMMARY_MAX) continue;
            const text = this._safeText(e);
            if (text && SUMMARY_LINE_RE.test(text) && /^\s*Service\s*:/mi.test(text)) return { entry: e, text };
        }
        // Cover note of a single re-zipped part: the identifier lines but no
        // Service line (the folders inside say what it is). Only consulted when
        // the ZIP holds no inner ZIPs — a bundle with a cover .txt stays a container.
        if (allowCover) {
            for (const e of files) {
                const n = e.entryName || '';
                if (n.includes('/') || !/\.txt$/i.test(n) || (e.size || 0) > SUMMARY_MAX) continue;
                const text = this._safeText(e);
                if (text && COVER_NOTE_RE.test(text) && COVER_ID_RE.test(text)) return { entry: e, text };
            }
        }
        return null;
    }

    /** True when the ZIP says it has nothing — by file name or by content. */
    _isNoRecords(files, summary) {
        if (files.some(e => /norecords/i.test(path.basename(e.entryName || '')))) return true;
        const rest = files.filter(e => !summary || e !== summary.entry);
        const onlySmallText = rest.every(e => /\.txt$/i.test(e.entryName || '') && (e.size || 0) <= 4096);
        if (!onlySmallText) return false;
        if (summary && NO_RECORDS_RE.test(summary.text || '')) return true;
        return rest.some(e => NO_RECORDS_RE.test(this._safeText(e, 4096)));
    }

    /**
     * container — holds ZIPs and no export summary (and, when the name looks
     * like a product ZIP, nothing else but cover pdf/txt).
     * service   — a per-product ZIP.
     */
    _classifyInnerZip(entries, nameSvc) {
        const files = (entries || []).filter(e => e && !e.isDirectory);
        const zips = files.filter(e => /\.zip$/i.test(e.entryName || ''));
        const summary = this._findSummary(files, !zips.length);
        if (zips.length && !summary) {
            const others = files.filter(e => !/\.zip$/i.test(e.entryName || ''));
            if (!nameSvc || others.every(e => /\.(pdf|txt)$/i.test(e.entryName || ''))) {
                return { kind: 'container', summary: null, noRecords: false };
            }
        }
        return { kind: 'service', summary, noRecords: this._isNoRecords(files, summary) };
    }

    /** Category for a ZIP with neither a standard name nor a summary. */
    _sniffCategory(entries, fileName) {
        const names = (entries || []).filter(e => e && !e.isDirectory).map(e => e.entryName || '');
        if (names.some(n => /\.mbox$/i.test(n))) return 'Mail.MessageContent';
        if (names.some(n => /(^|\/)Records\.json$/i.test(n))) return 'LocationHistory.Records';
        if (names.some(n => /Semantic Location History\//i.test(n))) return 'LocationHistory.SemanticLocationHistory';
        const top = names.find(n => n.includes('/'));
        if (top) {
            const segs = top.split('/');
            const t = segs[0].replace(/[^A-Za-z0-9]/g, '');
            // Google Pay text exports: Google Pay/<Billing|Customer> Information/file.txt
            if (t === 'GooglePay' && segs.length >= 3) {
                const r = segs[1].replace(/[^A-Za-z0-9]/g, '');
                if (r) return 'GooglePay.' + r;
            }
            if (t) return t + '.Unclassified';
        }
        const base = String(fileName || 'zip').replace(/\.zip$/i, '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
        return 'Unclassified.' + (base || 'zip');
    }

    /** File name without Google's duplicate marker: "a.png(1)" → "a.png". */
    static baseName(name) {
        return String(name || '').replace(DUP_SUFFIX_RE, '');
    }

    /** Lower-case extension (no dot) of a file name, ignoring "(1)" markers. */
    static extOf(name) {
        const n = GoogleWarrantParser.baseName(String(name || '').split('/').pop()).toLowerCase();
        const i = n.lastIndexOf('.');
        return i > 0 ? n.slice(i + 1) : '';
    }

    /** MIME type from the file name (null if the name gives none). */
    static mimeFromName(name) {
        return MIME_BY_EXT[GoogleWarrantParser.extOf(name)] || null;
    }

    /**
     * MIME type of a file copied to the case folder: by name, else by its
     * first bytes (files with no extension, ".gtraw", etc.).
     */
    static fileMime(name, filePath) {
        const byName = GoogleWarrantParser.mimeFromName(name);
        if (byName) return byName;
        return (filePath && GoogleWarrantParser.sniffMime(filePath)) || 'application/octet-stream';
    }

    /** MIME type from the first bytes of a file on disk (null if unknown). */
    static sniffMime(filePath) {
        let fd = null;
        try {
            fd = fs.openSync(filePath, 'r');
            const b = Buffer.alloc(4096);
            const n = fs.readSync(fd, b, 0, b.length, 0);
            return GoogleWarrantParser.sniffMimeBuffer(b.subarray(0, n));
        } catch (_) {
            return null;
        } finally {
            if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
        }
    }

    /** MIME type from the first bytes (up to 4 KB) of a file (null if unknown). */
    static sniffMimeBuffer(b) {
        const n = b ? b.length : 0;
        if (n < 4) return null;
        const s = (a, z) => b.subarray(a, Math.min(z, n)).toString('latin1');
        if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
        if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
        if (s(0, 4) === 'GIF8') return 'image/gif';
        if (s(0, 4) === 'RIFF' && n >= 12) {
            const t = s(8, 12);
            if (t === 'WEBP') return 'image/webp';
            if (t === 'WAVE') return 'audio/wav';
            if (t === 'AVI ') return 'video/x-msvideo';
        }
        if (n >= 12 && s(4, 8) === 'ftyp') {
            const brand = s(8, 12);
            if (/^(heic|heix|hevc|heim|heis|mif1|msf1)/.test(brand)) return 'image/heic';
            if (/^avi[fs]/.test(brand)) return 'image/avif';
            if (/^qt/.test(brand)) return 'video/quicktime';
            if (/^M4A|^M4B/.test(brand)) return 'audio/mp4';
            if (/^3g/.test(brand)) return 'video/3gpp';
            return 'video/mp4';
        }
        if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) {
            return /webm/.test(s(0, 64)) ? 'video/webm' : 'video/x-matroska';
        }
        if (s(0, 4) === '%PDF') return 'application/pdf';
        if (s(0, 4) === 'OggS') return 'audio/ogg';
        if (s(0, 5) === '#!AMR') return 'audio/amr';
        if (s(0, 4) === 'fLaC') return 'audio/flac';
        if (s(0, 3) === 'ID3' || (b[0] === 0xFF && (b[1] & 0xE6) === 0xE2)) return 'audio/mpeg';
        if ((s(0, 4) === 'II*\0') || (s(0, 4) === 'MM\0*')) return 'image/tiff';
        if (s(0, 2) === 'BM' && n >= 26 && b.readUInt32LE(14) >= 12 && b.readUInt32LE(14) <= 124) return 'image/bmp';
        if (s(0, 4) === 'PK\x03\x04') {
            // Office documents are ZIPs; the first part names tell which.
            const head = s(0, n);
            if (/\[Content_Types\]\.xml|word\/|xl\/|ppt\//.test(head)) {
                if (/word\//.test(head)) return MIME_BY_EXT.docx;
                if (/xl\//.test(head)) return MIME_BY_EXT.xlsx;
                if (/ppt\//.test(head)) return MIME_BY_EXT.pptx;
            }
            return 'application/zip';
        }
        return null;
    }

    _concat(prev, rows) {
        const a = Array.isArray(prev) ? prev : [];
        if (Array.isArray(rows) && rows.length) a.push(...rows);
        return a;
    }

    _mergeBucket(prev, next) {
        if (!next) return prev || null;
        if (!prev) return next;
        for (const k of ['html', 'csv', 'json', 'other']) prev[k] = (prev[k] || []).concat(next[k] || []);
        return prev;
    }

    /**
     * Access-log CSV → { timestamp, activity, ip, details, ...other columns }.
     * requireIp: return [] unless the table has an IP column (used for
     * AccessLogActivity parts without their own handler).
     */
    _accessLogRowsFromCsv(text, requireIp) {
        const rows = this.csvToObjects(text || '');
        if (!rows.length) return [];
        const headers = Object.keys(rows[0]);
        const find = (re, ...not) => headers.find(h => re.test(h) && !not.includes(h)) || null;
        const ipH = find(/(^|\b)ip( address)?\b|ip_address|ipaddress/i);
        const tsH = find(/time|date/i, ipH);
        if (requireIp && (!ipH || !tsH)) return [];
        const actH = find(/activity|event|action|type/i, ipH, tsH);
        const uaH = find(/user.?agent|details|description/i, ipH, tsH, actH);
        const used = new Set([ipH, tsH, actH, uaH].filter(Boolean));
        return rows.map(r => {
            const out = {
                timestamp: tsH ? r[tsH] : '',
                activity: actH ? r[actH] : '',
                ip: ipH ? r[ipH] : '',
                details: uaH ? r[uaH] : ''
            };
            for (const h of headers) { if (!used.has(h) && r[h] !== '') out[h] = r[h]; }
            return out;
        });
    }

    // ─── Generic capture helpers (for unknown / newer categories) ──────

    /**
     * Read an entry and stash it under result.rawSections[category]
     * Buckets: html (parsed text + tables), csv (rows), json (data), other.
     * Skips ExportSummary / NoRecords markers.
     */
    _captureEntryToRawSection(category, entry, result) {
        if (entry.isDirectory) return;
        const name = entry.entryName.split('/').pop() || entry.entryName;
        const lower = GoogleWarrantParser.baseName(name).toLowerCase();
        if (lower.includes('exportsummary') || lower.includes('norecords')) return;

        if (!result.rawSections[category]) {
            result.rawSections[category] = { html: [], csv: [], json: [], other: [] };
        }
        const bucket = result.rawSections[category];

        try {
            if (lower.endsWith('.html') || lower.endsWith('.htm')) {
                const html = entry.getData().toString('utf-8');
                const root = parseHTML(html);
                const tables = this.parseGenericHtmlTables(html);
                // Trim text to keep the payload reasonable
                const text = (root.text || '').replace(/\s+/g, ' ').trim().slice(0, 50000);
                const item = { name, text, tables };
                if (tables.length > INLINE_ROW_CAP) { item.totalRows = tables.length; item.tables = tables.slice(0, INLINE_ROW_CAP); }
                bucket.html.push(item);
            } else if (lower.endsWith('.csv')) {
                const rows = this.csvToObjects(entry.getData().toString('utf-8'));
                const item = { name, rows };
                if (rows.length > INLINE_ROW_CAP) { item.totalRows = rows.length; item.rows = rows.slice(0, INLINE_ROW_CAP); }
                bucket.csv.push(item);
            } else if (lower.endsWith('.json')) {
                const text = entry.getData().toString('utf-8');
                if (text.length > INLINE_TEXT_CAP) {
                    bucket.other.push({ name, ext: 'json', text: text.slice(0, 50000), truncated: true, size: text.length });
                } else {
                    try {
                        const data = JSON.parse(text);
                        bucket.json.push({ name, data });
                    } catch (_) {
                        bucket.other.push({ name, ext: 'json', text: text.slice(0, 50000) });
                    }
                }
            } else if (lower.endsWith('.txt') || lower.endsWith('.vcf') || lower.endsWith('.ics') || lower.endsWith('.xml')) {
                bucket.other.push({ name, ext: lower.slice(lower.lastIndexOf('.') + 1), text: entry.getData().toString('utf-8').slice(0, 100000) });
            }
            // Binary files are not stubbed here: _keepUntouched copies them to
            // the case folder and lists them with a path.
        } catch (err) {
            console.error(`[google-warrant] capture failed for ${category}/${name}: ${err.message}`);
        }
    }

    /**
     * Capture a whole category to rawSections AND return the bucket so the
     * caller can stash it in a top-level field (e.g. result.mailUserSettings).
     */
    _captureGenericCategory(category, innerEntries) {
        const bucket = { html: [], csv: [], json: [], other: [] };
        const tmpResult = { rawSections: { [category]: bucket } };
        for (const e of innerEntries) this._captureEntryToRawSection(category, e, tmpResult);
        return (bucket.html.length || bucket.csv.length || bucket.json.length || bucket.other.length) ? bucket : null;
    }

    // ─── Media extraction (GooglePhotos / large binary categories) ─────

    /**
     * Stream a single entry from a media-bearing inner zip to disk.
     *
     * Disk layout (when ctx.mediaRoot is set):
     *   <mediaRoot>/<accountId | 'unknown'>/<inputName>/<category>/<basename>
     *
     * Companion JSON/HTML metadata files are written next to their binaries
     * AND also parsed-as-JSON into the photo's metadata field where possible.
     *
     * If ctx.mediaRoot is null we fall back to cataloging (filename + size)
     * so the UI can still tell the investigator something is there.
     */
    async _extractMediaEntry(entry, result, ctx, sourceLabel, category) {
        if (!entry || entry.isDirectory) return;
        if (ctx && ctx._touched) ctx._touched.add(entry);
        const raw = entry.entryName;
        const name = raw.split('/').pop() || raw;
        if (!name) return;
        const lower = GoogleWarrantParser.baseName(name).toLowerCase();
        if (lower.includes('exportsummary') || lower.includes('norecords')) return;

        // Type by name ("(1)" duplicate markers ignored), else by content
        // once the file is on disk.
        let mimeType = GoogleWarrantParser.mimeFromName(name) || 'application/octet-stream';
        const mediaKind = (m) => m.startsWith('image/') || m.startsWith('video/') || m.startsWith('audio/');
        let isMedia = mediaKind(mimeType);
        const isMetadata = lower.endsWith('.json') || lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.csv') || lower.endsWith('.xml');

        // Without a mediaRoot we can't write to disk — still record a stub
        // so the renderer can show counts.
        if (!ctx.mediaRoot) {
            result.photos.push({
                filename: name,
                stub: true,
                mimeType,
                isMedia,
                size: entry.size || 0,
                bundle: ctx.inputName,
                category
            });
            return;
        }

        const rec = await this._writeEntryToMedia(entry, ctx, category, false);
        if (!rec) return;
        if (mimeType === 'application/octet-stream' && !isMetadata) {
            const sniffed = GoogleWarrantParser.sniffMime(rec.path);
            if (sniffed) { mimeType = sniffed; isMedia = mediaKind(sniffed); }
        }
        try {
            const targetPath = rec.path;
            const relPath = rec.relPath;
            const meta = {
                filename: name,
                path: targetPath,
                relPath,
                mimeType,
                size: rec.size,
                bundle: ctx.inputName,
                category,
                isMedia,
                isMetadata
            };

            // Try to parse companion JSON metadata inline so the gallery can
            // show takenAt / geolocation / device.
            if (lower.endsWith('.json') && rec.size <= 5 * 1024 * 1024) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf-8'));
                    meta.metadata = parsed;
                    if (parsed.photoTakenTime && parsed.photoTakenTime.timestamp) {
                        meta.takenAt = new Date(Number(parsed.photoTakenTime.timestamp) * 1000).toISOString();
                    } else if (parsed.creationTime && parsed.creationTime.timestamp) {
                        meta.takenAt = new Date(Number(parsed.creationTime.timestamp) * 1000).toISOString();
                    }
                    if (parsed.geoData && (parsed.geoData.latitude || parsed.geoData.longitude)) {
                        meta.geo = { lat: parsed.geoData.latitude, lon: parsed.geoData.longitude };
                    }
                } catch (_) { /* keep raw file, ignore parse error */ }
            }

            result.photos.push(meta);
        } catch (err) {
            ctx.mediaErrors++;
            console.error(`[google-warrant] media extract failed: ${category}/${name}: ${err.message}`);
        }
    }

    // ─── Large-return helpers ────────────────────────────────────────────

    _ensureCtx(ctx) {
        if (ctx.emailSeq == null) ctx.emailSeq = 0;
        if (!ctx.truncated) ctx.truncated = {};
        if (!ctx.oversizeFiles) ctx.oversizeFiles = [];
        if (ctx.mboxErrors == null) ctx.mboxErrors = 0;
        return ctx;
    }

    _mark(ctx, label, detail) {
        if (!ctx || !ctx.onMark) return;
        try { ctx.onMark(label, detail); } catch (_) { /* never break a parse */ }
    }

    /** Readable for an inner-zip entry (streamed from disk when possible). */
    async _entryStream(entry, ctx) {
        if (ctx && ctx._touched) ctx._touched.add(entry);
        if (ctx && ctx.currentZip && typeof ctx.currentZip.openStream === 'function') {
            const s = await ctx.currentZip.openStream(entry);
            if (s) return s;
        }
        return Readable.from([entry.getData()]);
    }

    /** Entries the handler streams instead of reading whole. */
    _isStreamedEntry(key, e) {
        const lower = (e.entryName || '').toLowerCase();
        if (/^(Mail\.MessageContent|Mail\.Messages|Gmail\.Messages)$/.test(key) && lower.endsWith('.mbox')) return true;
        if (/^LocationHistory\.(Records|SemanticLocationHistory)$/.test(key) && lower.endsWith('.json')) return true;
        if (/^(GooglePhotos\.|GoogleFiWireless\.Voicemails|GoogleMeet\.(MediaInformation|UserSessions)$|YoutubeAndYoutubeMusic\.MediaUploads$|Keep\.Media$)/.test(key)) return true;
        if (/^Drive\./.test(key) && !/\.(json|csv|html?)$/.test(GoogleWarrantParser.baseName(lower))) return true;
        return false;
    }

    /**
     * Copy an entry to <mediaRoot>/<acct>/<bundle>/<category>/[subdirs/]<name>
     * without buffering it.  Returns { path, relPath, size } or null.
     */
    async _writeEntryToMedia(entry, ctx, category, keepSubdirs) {
        if (ctx._touched) ctx._touched.add(entry);
        if (!ctx.mediaRoot) return null;
        const raw = entry.entryName || '';
        const segs = raw.split('/').filter(Boolean);
        const name = segs.pop();
        if (!name) return null;
        const clean = (s) => String(s).replace(/[<>:"|?*\\\x00-\x1f]/g, '_').replace(/^\.+$/, '_');
        const acctSub = (ctx.accountId || 'unknown').toString().replace(/[^\w.-]/g, '_');
        const bundleSub = (ctx.inputName || 'warrant').replace(/[^\w.-]/g, '_');
        const catSub = String(category || 'media').split('/').map(s => s.replace(/[^\w.-]/g, '_'));
        const sub = keepSubdirs ? segs.map(clean) : [];
        const targetDir = path.join(ctx.mediaRoot, acctSub, bundleSub, ...catSub, ...sub);
        try {
            if (!path.resolve(targetDir).startsWith(path.resolve(ctx.mediaRoot))) throw new Error('unsafe entry path');
            fs.mkdirSync(targetDir, { recursive: true });
            const targetPath = path.join(targetDir, clean(name));
            if (ctx.currentZip && typeof ctx.currentZip.extractEntryToFile === 'function') {
                await ctx.currentZip.extractEntryToFile(entry, targetPath);
            } else {
                fs.writeFileSync(targetPath, entry.getData());
            }
            let size = entry.size || 0;
            try { size = fs.statSync(targetPath).size; } catch (_) {}
            ctx.mediaWritten++;
            ctx.mediaBytes += size;
            const relPath = path.relative(ctx.mediaRoot, targetPath).split(path.sep).join('/');
            return { path: targetPath, relPath, size };
        } catch (err) {
            ctx.mediaErrors++;
            console.error(`[google-warrant] media extract failed: ${category}/${name}: ${err.message}`);
            return null;
        }
    }

    /** A file too large to parse: copy it out so the investigator still has it. */
    async _saveOversizeEntry(entry, category, result, ctx) {
        if (ctx._touched) ctx._touched.add(entry);
        const name = (entry.entryName || '').split('/').pop();
        const rec = await this._writeEntryToMedia(entry, ctx, '_oversize/' + category, false);
        const item = { category, name, size: entry.size || 0, relPath: rec ? rec.relPath : null };
        ctx.oversizeFiles.push(item);
        console.warn(`[google-warrant] ${category}/${name} is ${(item.size / 1048576).toFixed(0)} MB — too large to display; saved to ${item.relPath || '(not saved: no case folder)'}`);
    }

    _capText(text, label, ctx) {
        if (typeof text !== 'string' || text.length <= INLINE_TEXT_CAP) return text;
        if (ctx) ctx.truncated[label] = (ctx.truncated[label] || 0) + 1;
        return text.slice(0, INLINE_TEXT_CAP) + '\n\n[… truncated by VIPER — file too large to display in full]';
    }

    _pushCapped(arr, label, item, ctx, cap) {
        if (arr.length < (cap || INLINE_ROW_CAP)) { arr.push(item); return; }
        ctx.truncated[label] = (ctx.truncated[label] || 0) + 1;
        // Rows past the cap used to be counted and thrown away; they go to
        // the overflow file now so the banner's "saved in the case folder"
        // is true and the viewer can page them.
        this._overflowPush(ctx, label, item);
    }

    /** Buffered append of one row to <storeDir>/<storeKey>.overflow/<label>.ndjson. */
    _overflowPush(ctx, label, item) {
        if (!ctx.storeDir || !ctx.storeKey) return;
        if (!ctx._ov) ctx._ov = {};
        const buf = ctx._ov[label] || (ctx._ov[label] = []);
        try { buf.push(JSON.stringify(item)); } catch (_) { return; }
        if (buf.length >= 1000) this._overflowFlush(ctx, label);
    }

    _overflowFlush(ctx, only) {
        if (!ctx || !ctx._ov) return;
        for (const label of Object.keys(ctx._ov)) {
            if (only && label !== only) continue;
            const buf = ctx._ov[label];
            if (!buf.length) continue;
            try {
                const dir = path.join(ctx.storeDir, `${ctx.storeKey}.overflow`);
                fs.mkdirSync(dir, { recursive: true });
                fs.appendFileSync(path.join(dir, label.replace(/[^\w.-]/g, '_') + '.ndjson'), buf.join('\n') + '\n');
            } catch (err) {
                console.error(`[google-warrant] overflow write failed for ${label}: ${err.message}`);
            }
            ctx._ov[label] = [];
        }
    }

    async _emitEmail(em, result, ctx) {
        if (ctx.sink) { await ctx.sink.email(em); return; }
        this._pushCapped(result.emails, 'emails', em, ctx, INLINE_EMAIL_CAP);
    }

    async _emitLocation(loc, result, ctx) {
        if (!loc) return;
        if (ctx.sink) { await ctx.sink.location(loc); return; }
        this._pushCapped(result.locationRecords, 'locationRecords', loc, ctx, INLINE_LOCATION_CAP);
    }

    /**
     * Keep the import record small enough for IPC + localStorage.  Arrays
     * beyond the cap are written to <storeDir>/<storeKey>.overflow/<field>.ndjson
     * (when a case folder is available) so no parsed row is thrown away.
     */
    _capResult(result, ctx) {
        this._overflowFlush(ctx);
        const skip = new Set(['categories', 'noRecordCategories', 'bundleSources', 'emails', 'locationRecords']);
        const fields = [];
        for (const k of Object.keys(result)) {
            if (!skip.has(k) && Array.isArray(result[k])) fields.push({ label: k, holder: result, key: k });
        }
        if (result.googlePay) {
            for (const k of ['instruments', 'transactions', 'addresses']) {
                if (Array.isArray(result.googlePay[k])) fields.push({ label: 'googlePay.' + k, holder: result.googlePay, key: k });
            }
        }
        const estimate = (arr) => {
            if (!arr.length) return 0;
            const n = Math.min(arr.length, 50);
            let s = 0;
            try { s = JSON.stringify(arr.slice(0, n)).length; } catch (_) { s = n * 1000; }
            return Math.ceil((s / n) * arr.length);
        };
        const cut = (f, cap) => {
            const arr = f.holder[f.key];
            if (arr.length <= cap) return;
            this._writeOverflow(ctx, f.label, arr, cap);
            ctx.truncated[f.label] = (ctx.truncated[f.label] || 0) + (arr.length - cap);
            arr.length = cap;
        };
        for (const f of fields) cut(f, INLINE_ROW_CAP);
        // Then shrink the biggest arrays until the whole record fits the budget.
        for (let guard = 0; guard < 40; guard++) {
            const sizes = fields.map(f => ({ f, size: estimate(f.holder[f.key]) }));
            const total = sizes.reduce((a, b) => a + b.size, 0);
            if (total <= RESULT_CHAR_BUDGET) break;
            sizes.sort((a, b) => b.size - a.size);
            const big = sizes[0];
            const len = big.f.holder[big.f.key].length;
            if (len <= 200) break;
            cut(big.f, Math.max(200, Math.floor(len / 2)));
        }
        if (Object.keys(ctx.truncated).length) result.truncated = Object.assign({}, ctx.truncated);
        if (ctx.oversizeFiles.length) result.oversizeFiles = ctx.oversizeFiles.slice();
        return result;
    }

    _writeOverflow(ctx, label, arr, from) {
        if (!ctx.storeDir || !ctx.storeKey) return;
        try {
            const dir = path.join(ctx.storeDir, `${ctx.storeKey}.overflow`);
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, label.replace(/[^\w.-]/g, '_') + '.ndjson');
            const fd = fs.openSync(file, 'a');
            try {
                for (let i = from; i < arr.length; i += 1000) {
                    const lines = [];
                    for (let j = i; j < Math.min(arr.length, i + 1000); j++) {
                        try { lines.push(JSON.stringify(arr[j])); } catch (_) {}
                    }
                    fs.writeSync(fd, lines.join('\n') + '\n');
                }
            } finally { fs.closeSync(fd); }
        } catch (err) {
            console.error(`[google-warrant] overflow write failed for ${label}: ${err.message}`);
        }
    }

    /**
     * Stream an MBOX (any size).  Each message is parsed on its own and
     * handed to onEmail (awaited), so memory is bounded by one message.
     */
    async parseMboxStream(readable, onEmail, ctx) {
        ctx = this._ensureCtx(ctx || {});
        const SEP = Buffer.from('\nFrom ');
        let parts = [], size = 0, rawSize = 0, truncated = false;
        let carry = null, atStart = true, skipLine = false, count = 0;

        const flush = async () => {
            if (!rawSize) return;
            const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
            const wasTrunc = truncated, raw = rawSize;
            parts = []; size = 0; rawSize = 0; truncated = false;
            if (buf.length < 20 || !buf.toString('latin1', 0, Math.min(buf.length, 4096)).trim()) return;
            const em = await this._parseMessage(buf, ctx, raw, wasTrunc);
            if (em) { count++; await onEmail(em); }
        };
        const append = (b) => {
            if (!b.length) return;
            rawSize += b.length;
            if (size >= MBOX_MESSAGE_MAX) { truncated = true; return; }
            const room = MBOX_MESSAGE_MAX - size;
            const piece = b.length > room ? b.subarray(0, room) : b;
            if (piece.length < b.length) truncated = true;
            parts.push(piece);
            size += piece.length;
        };

        for await (let chunk of readable) {
            if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf-8');
            const buf = carry ? Buffer.concat([carry, chunk]) : chunk;
            carry = null;
            let pos = 0;
            if (atStart) {
                if (buf.length < 5) { carry = Buffer.from(buf); continue; }
                atStart = false;
                if (buf.toString('latin1', 0, 5) === 'From ') { skipLine = true; pos = 5; }
            }
            while (pos < buf.length) {
                if (skipLine) {
                    const nl = buf.indexOf(10, pos);
                    if (nl === -1) { pos = buf.length; break; }
                    pos = nl + 1;
                    skipLine = false;
                    continue;
                }
                const idx = buf.indexOf(SEP, pos);
                if (idx === -1) {
                    const keep = Math.min(SEP.length - 1, buf.length - pos);
                    append(buf.subarray(pos, buf.length - keep));
                    carry = Buffer.from(buf.subarray(buf.length - keep));
                    pos = buf.length;
                    break;
                }
                append(buf.subarray(pos, idx + 1));
                await flush();
                pos = idx + SEP.length;
                skipLine = true;
            }
        }
        if (carry && !skipLine) append(carry);
        await flush();
        return count;
    }

    async _parseMessage(buf, ctx, rawSize, truncated) {
        let parsed;
        try {
            parsed = await simpleParser(buf, { skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true });
        } catch (err) {
            ctx.mboxErrors++;
            console.warn('Failed to parse email part:', err.message);
            return null;
        }
        const n = ++ctx.emailSeq;
        const em = {
            id: parsed.messageId || `msg-${n}`,
            from: parsed.from?.text || '',
            to: parsed.to?.text || '',
            cc: parsed.cc?.text || '',
            subject: parsed.subject || '(no subject)',
            date: parsed.date ? (isNaN(parsed.date.getTime()) ? '' : parsed.date.toISOString()) : '',
            labels: parsed.headers?.get('x-gmail-labels') || '',
            threadId: parsed.headers?.get('x-gm-thrid') || '',
            textBody: parsed.text || '',
            htmlBody: parsed.html || '',
            attachments: (parsed.attachments || []).map(a => ({
                filename: a.filename,
                contentType: a.contentType,
                size: a.size
            }))
        };
        if (typeof em.labels !== 'string') em.labels = String(em.labels);
        if (typeof em.threadId !== 'string') em.threadId = String(em.threadId);
        if (truncated) { em.truncated = true; em.rawSize = rawSize; }
        return em;
    }

    _mapLocation(loc) {
        if (!loc || typeof loc !== 'object') return null;
        return {
            timestamp: loc.timestamp || (loc.timestampMs ? new Date(parseInt(loc.timestampMs)).toISOString() : null),
            lat: loc.latitudeE7 ? loc.latitudeE7 / 1e7 : null,
            lng: loc.longitudeE7 ? loc.longitudeE7 / 1e7 : null,
            accuracy: loc.accuracy || null,
            altitude: loc.altitude || null,
            velocity: loc.velocity || null,
            heading: loc.heading || null,
            source: loc.source || null,
            deviceTag: loc.deviceTag || null,
            activity: loc.activity || null
        };
    }

    _mapSemantic(obj) {
        if (!obj) return null;
        if (obj.placeVisit) {
            const pv = obj.placeVisit;
            return {
                type: 'placeVisit',
                name: pv.location?.name || null,
                address: pv.location?.address || null,
                placeId: pv.location?.placeId || null,
                lat: pv.location?.latitudeE7 ? pv.location.latitudeE7 / 1e7 : null,
                lng: pv.location?.longitudeE7 ? pv.location.longitudeE7 / 1e7 : null,
                startTime: pv.duration?.startTimestamp || null,
                endTime: pv.duration?.endTimestamp || null,
                confidence: pv.location?.locationConfidence || null
            };
        }
        if (obj.activitySegment) {
            const as = obj.activitySegment;
            return {
                type: 'activitySegment',
                activityType: as.activityType || null,
                confidence: as.confidence || null,
                distance: as.distance || null,
                startLat: as.startLocation?.latitudeE7 ? as.startLocation.latitudeE7 / 1e7 : null,
                startLng: as.startLocation?.longitudeE7 ? as.startLocation.longitudeE7 / 1e7 : null,
                endLat: as.endLocation?.latitudeE7 ? as.endLocation.latitudeE7 / 1e7 : null,
                endLng: as.endLocation?.longitudeE7 ? as.endLocation.longitudeE7 / 1e7 : null,
                startTime: as.duration?.startTimestamp || null,
                endTime: as.duration?.endTimestamp || null
            };
        }
        return null;
    }

    /**
     * Parse all <table> elements in an HTML doc to row-objects keyed by header text.
     * Returns a flat array (concatenated across all tables).
     */
    parseGenericHtmlTables(html) {
        const out = [];
        try {
            const root = parseHTML(html);
            const tables = root.querySelectorAll('table');
            for (const table of tables) {
                const headerEls = table.querySelectorAll('th');
                let headers = Array.from(headerEls).map(h => h.text.trim());
                const rows = table.querySelectorAll('tr');
                // If no <th>, use first row as headers
                let startIdx = 1;
                if (!headers.length && rows.length) {
                    headers = Array.from(rows[0].querySelectorAll('td')).map(c => c.text.trim());
                    startIdx = 1;
                }
                for (let i = startIdx; i < rows.length; i++) {
                    const cells = rows[i].querySelectorAll('td');
                    if (!cells.length) continue;
                    const obj = {};
                    cells.forEach((c, idx) => {
                        const key = headers[idx] || `col${idx}`;
                        obj[key] = c.text.trim();
                    });
                    out.push(obj);
                }
            }
        } catch (_) { /* ignore */ }
        return out;
    }

    // ─── Export Summary Parser ──────────────────────────────────────────

    parseExportSummary(text) {
        const result = { email: null, accountId: null, service: null, resource: null, dateRange: { start: null, end: null } };
        const lines = text.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('Originating Identifier:')) {
                const m = trimmed.match(/:\s*(.+?)\s*\[/);
                if (m) result.email = m[1];
            }
            if (trimmed.startsWith('Resolved Identifier:')) {
                const m = trimmed.match(/:\s*(\d+)/);
                if (m) result.accountId = m[1];
            }
            if (trimmed.startsWith('Service:')) {
                result.service = trimmed.replace('Service:', '').trim();
            }
            if (trimmed.startsWith('Resource:')) {
                result.resource = trimmed.replace('Resource:', '').trim();
            }
            if (trimmed.startsWith('Start of date range:')) {
                const val = trimmed.replace('Start of date range:', '').trim();
                if (val !== 'Not Specified.') result.dateRange.start = val;
            }
            if (trimmed.startsWith('End of date range:')) {
                const val = trimmed.replace('End of date range:', '').trim();
                if (val !== 'Not Specified.') result.dateRange.end = val;
            }
        }
        return result;
    }

    // ─── Subscriber Info Parser ─────────────────────────────────────────

    parseSubscriberInfo(html) {
        const root = parseHTML(html);
        const result = {
            name: null, givenName: null, familyName: null,
            email: null, alternateEmails: null,
            accountId: null, createdOn: null, tosIp: null,
            tosLanguage: null, birthday: null,
            services: null, status: null, lastUpdated: null,
            lastLogins: [], deletionDate: null,
            recovery: { contactEmail: null, recoveryEmail: null, recoverySms: null },
            phoneNumbers: { user: null, twoStep: null },
            devices: null,
            ipActivity: []
        };

        // Parse <li> elements
        const items = root.querySelectorAll('li');
        for (const li of items) {
            const text = li.text.trim();
            this._matchField(text, 'Google Account ID:', v => result.accountId = v);
            this._matchField(text, 'Name:', v => result.name = v);
            this._matchField(text, 'Given Name:', v => result.givenName = v);
            this._matchField(text, 'Family Name:', v => result.familyName = v);
            this._matchField(text, 'e-Mail:', v => result.email = v);
            this._matchField(text, 'Alternate e-Mails:', v => result.alternateEmails = v || null);
            this._matchField(text, 'Created on:', v => result.createdOn = v);
            this._matchField(text, 'Terms of Service IP:', v => result.tosIp = v);
            this._matchField(text, 'Terms of Service Language:', v => result.tosLanguage = v);
            this._matchField(text, 'Birthday (Month Day, Year):', v => result.birthday = v);
            this._matchField(text, 'Services:', v => result.services = v);
            this._matchField(text, 'Status:', v => result.status = v);
            this._matchField(text, 'Last Updated Date:', v => result.lastUpdated = v);
            this._matchField(text, 'Last Logins:', v => result.lastLogins = v.split(',').map(s => s.trim()).filter(Boolean));
            this._matchField(text, 'Deletion Date:', v => result.deletionDate = v || null);
            this._matchField(text, 'Contact e-Mail:', v => result.recovery.contactEmail = v);
            this._matchField(text, 'Recovery e-Mail:', v => result.recovery.recoveryEmail = v || null);
            this._matchField(text, 'Recovery SMS:', v => result.recovery.recoverySms = v || null);
            this._matchField(text, 'User Phone Numbers:', v => result.phoneNumbers.user = v || null);
            this._matchField(text, '2-Step Verification Phone Numbers:', v => result.phoneNumbers.twoStep = v || null);
        }

        // Parse IP Activity table
        const rows = root.querySelectorAll('table tr');
        for (let i = 1; i < rows.length; i++) { // skip header
            const cells = rows[i].querySelectorAll('td');
            if (cells.length >= 3) {
                result.ipActivity.push({
                    timestamp: cells[0]?.text?.trim() || '',
                    ip: cells[1]?.text?.trim() || '',
                    activityType: cells[2]?.text?.trim() || '',
                    androidId: cells[3]?.text?.trim() || '',
                    appleIdfv: cells[4]?.text?.trim() || '',
                    userAgent: cells[5]?.text?.trim() || ''
                });
            }
        }

        return result;
    }

    _matchField(text, label, setter) {
        if (text.startsWith(label)) {
            setter(text.substring(label.length).trim());
        }
    }

    // ─── Change History Parser ──────────────────────────────────────────

    parseChangeHistory(html) {
        const root = parseHTML(html);
        const rows = root.querySelectorAll('table tr');
        const changes = [];
        for (let i = 1; i < rows.length; i++) {
            const cells = rows[i].querySelectorAll('td');
            if (cells.length >= 5) {
                changes.push({
                    timestamp: cells[0]?.text?.trim() || '',
                    ip: cells[1]?.text?.trim() || '',
                    changeType: cells[2]?.text?.trim() || '',
                    oldValue: cells[3]?.text?.trim() || '',
                    newValue: cells[4]?.text?.trim() || ''
                });
            }
        }
        return changes;
    }

    // ─── MBOX Parser ────────────────────────────────────────────────────

    async parseMbox(buffer) {
        // Kept for callers holding a small Buffer; large returns use
        // parseMboxStream directly (see _parseCategory).
        const emails = [];
        await this.parseMboxStream(Readable.from([Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf-8')]), (em) => { emails.push(em); });
        return emails;
    }

    // ─── Mail Metadata Parser ───────────────────────────────────────────

    parseMailMetadata(jsonStr) {
        const data = JSON.parse(jsonStr);
        const item = data.item || data;
        return {
            messageId: item.item_key?.server_id?.toString() || null,
            threadId: item.thread_key?.server_id?.toString() || null,
            creationTime: item.creation_time_microseconds
                ? new Date(item.creation_time_microseconds / 1000).toISOString()
                : null,
            lastModified: item.last_modification_time_us
                ? new Date(item.last_modification_time_us / 1000).toISOString()
                : null,
            readTime: item.read_ts
                ? new Date(item.read_ts / 1000).toISOString()
                : null
        };
    }

    // ─── Location History Parsers ───────────────────────────────────────

    parseLocationRecords(jsonStr) {
        const data = JSON.parse(jsonStr);
        const locations = data.locations || [];
        return locations.map(loc => ({
            timestamp: loc.timestamp || (loc.timestampMs ? new Date(parseInt(loc.timestampMs)).toISOString() : null),
            lat: loc.latitudeE7 ? loc.latitudeE7 / 1e7 : null,
            lng: loc.longitudeE7 ? loc.longitudeE7 / 1e7 : null,
            accuracy: loc.accuracy || null,
            altitude: loc.altitude || null,
            velocity: loc.velocity || null,
            heading: loc.heading || null,
            source: loc.source || null,
            deviceTag: loc.deviceTag || null,
            activity: loc.activity || null
        }));
    }

    parseSemanticLocation(jsonStr) {
        const data = JSON.parse(jsonStr);
        const items = data.timelineObjects || [];
        return items.map(obj => {
            if (obj.placeVisit) {
                const pv = obj.placeVisit;
                return {
                    type: 'placeVisit',
                    name: pv.location?.name || null,
                    address: pv.location?.address || null,
                    placeId: pv.location?.placeId || null,
                    lat: pv.location?.latitudeE7 ? pv.location.latitudeE7 / 1e7 : null,
                    lng: pv.location?.longitudeE7 ? pv.location.longitudeE7 / 1e7 : null,
                    startTime: pv.duration?.startTimestamp || null,
                    endTime: pv.duration?.endTimestamp || null,
                    confidence: pv.location?.locationConfidence || null
                };
            } else if (obj.activitySegment) {
                const as = obj.activitySegment;
                return {
                    type: 'activitySegment',
                    activityType: as.activityType || null,
                    confidence: as.confidence || null,
                    distance: as.distance || null,
                    startLat: as.startLocation?.latitudeE7 ? as.startLocation.latitudeE7 / 1e7 : null,
                    startLng: as.startLocation?.longitudeE7 ? as.startLocation.longitudeE7 / 1e7 : null,
                    endLat: as.endLocation?.latitudeE7 ? as.endLocation.latitudeE7 / 1e7 : null,
                    endLng: as.endLocation?.longitudeE7 ? as.endLocation.longitudeE7 / 1e7 : null,
                    startTime: as.duration?.startTimestamp || null,
                    endTime: as.duration?.endTimestamp || null
                };
            }
            return null;
        }).filter(Boolean);
    }

    // ─── Google Play Store Parsers ──────────────────────────────────────

    parseDevicesCsv(csvStr) {
        const rows = this.csvToObjects(csvStr);
        return rows.map(row => {
            // Extract device info from nested "Most Recent Data" field
            const recentData = row['Most Recent Data'] || row['Data At Time Of User Play Activity'] || '';
            const extract = (key) => {
                const m = recentData.match(new RegExp(`${key}:\\s*"?([^"\\n]+)"?`));
                return m ? m[1].trim() : null;
            };

            return {
                androidId: row['Android Id'] || null,
                registrationTime: row['Device Registration Time'] || null,
                lastActive: row['Last Time Device Active'] || null,
                manufacturer: extract('manufacturer'),
                model: extract('model_name'),
                deviceName: extract('device_name'),
                brand: extract('retail_brand'),
                carrier: extract('carrier_name'),
                country: extract('device_ip_country'),
                locale: extract('user_locale'),
                sdkVersion: extract('android_sdk_version'),
                buildFingerprint: extract('build_fingerprint'),
                totalMemory: extract('total_memory_bytes'),
                platform: extract('native_platform')
            };
        });
    }

    parseInstallsCsv(csvStr) {
        const rows = this.csvToObjects(csvStr);
        return rows.map(row => ({
            packageName: row['Doc Package Name'] || row['Package Name'] || null,
            title: row['Doc Title'] || null,
            installTime: row['First Installation Time'] || null,
            lastUpdate: row['Last Update Time'] || null,
            state: row['State'] || null,
            installSource: row['Install Source'] || null,
            isSystemApp: row['Is System App'] === 'true',
            deviceModel: row['Device Attribute Model'] || null,
            deviceManufacturer: row['Device Attribute Manufacturer'] || null
        }));
    }

    parseLibraryCsv(csvStr) {
        const rows = this.csvToObjects(csvStr);
        return rows.map(row => ({
            packageName: row['Doc Backend Docid'] || null,
            title: row['Doc Title'] || null,
            type: row['Doc Document Type'] || null,
            url: row['Doc Url'] || null,
            acquisitionTime: row['Acquisition Time'] || null,
            hidden: row['Hidden'] === 'true'
        }));
    }

    parseUserActivityHtml(html) {
        const root = parseHTML(html);
        const activities = [];

        // Google uses Material Design Lite cards — each activity is in .outer-cell
        const cards = root.querySelectorAll('.outer-cell');
        for (const card of cards) {
            const bodyEl = card.querySelector('.content-cell.mdl-typography--body-1');
            if (!bodyEl) continue;

            const bodyHtml = bodyEl.innerHTML;
            const bodyText = bodyEl.text.trim();

            // Split on <br> to get action and timestamp
            const parts = bodyHtml.split(/<br\s*\/?>/i);
            const action = parts[0] ? parts[0].replace(/<[^>]+>/g, '').trim() : bodyText;
            const timestamp = parts[1] ? parts[1].replace(/<[^>]+>/g, '').trim() : '';

            // Extract link if present
            const linkEl = bodyEl.querySelector('a');
            const link = linkEl ? linkEl.getAttribute('href') : null;

            activities.push({ action, timestamp, link });
        }

        return activities;
    }

    // ─── Hangouts Parser ────────────────────────────────────────────────

    parseHangoutsUserInfo(text) {
        const result = {};
        const lines = text.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') || !trimmed.includes(':')) continue;
            const colonIdx = trimmed.indexOf(':');
            const key = trimmed.substring(0, colonIdx).trim();
            const val = trimmed.substring(colonIdx + 1).trim();
            if (key && val) result[key] = val;
        }
        return result;
    }

    // ─── Access Log Parser ──────────────────────────────────────────────

    parseAccessLogHtml(html) {
        const root = parseHTML(html);
        const rows = root.querySelectorAll('table tr');
        const activities = [];
        for (let i = 1; i < rows.length; i++) {
            const cells = rows[i].querySelectorAll('td');
            if (cells.length >= 2) {
                activities.push({
                    timestamp: cells[0]?.text?.trim() || '',
                    activity: cells[1]?.text?.trim() || '',
                    ip: cells[2]?.text?.trim() || '',
                    details: cells[3]?.text?.trim() || ''
                });
            }
        }
        return activities;
    }

    // ─── Google Pay Parser ──────────────────────────────────────────────

    /**
     * Google Pay "Customer Information" / "Billing Information" text export:
     * ALL-CAPS section headings, then "Key: value" lines.  Instrument and
     * address sections go to the Payments lists; the rest are kept as
     * customerInfo.sections so nothing in the file is dropped.
     */
    _googlePayText(text, resource, result) {
        const pay = result.googlePay;
        const sections = [];
        let cur = null;
        const open = (title) => { cur = { title, fields: {}, notes: [] }; sections.push(cur); };
        for (const raw of String(text || '').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            if (/^\*+.*\*+$/.test(line) || /^google llc$/i.test(line) || /confidential\s+(and|&)\s+proprietary/i.test(line)) continue;
            const m = line.match(/^([^:]{1,80}?)\s*:\s*(.*)$/);
            if (m && !/^https?$/i.test(m[1])) {
                if (!cur) open('Details');
                let k = m[1].trim();
                if (Object.prototype.hasOwnProperty.call(cur.fields, k)) { let n = 2; while (Object.prototype.hasOwnProperty.call(cur.fields, `${k} (${n})`)) n++; k = `${k} (${n})`; }
                cur.fields[k] = m[2].trim();
            } else if (/^[A-Z0-9][A-Z0-9 &/_()'-]{1,60}$/.test(line) && !/[a-z]/.test(line)) {
                open(line);
            } else {
                if (!cur) open('Details');
                cur.notes.push(line);
            }
        }
        for (const s of sections) {
            if (!Object.keys(s.fields).length && !s.notes.length) continue;
            if (/INSTRUMENT|CARD|PAYMENT METHOD/i.test(s.title) && Object.keys(s.fields).length) {
                pay.instruments.push(Object.assign({ Section: s.title }, s.fields));
            } else if (/ADDRESS/i.test(s.title) && Object.keys(s.fields).length) {
                pay.addresses.push(Object.assign({ Section: s.title }, s.fields));
            } else {
                pay.customerInfo = pay.customerInfo || {};
                if (!Array.isArray(pay.customerInfo.sections)) pay.customerInfo.sections = [];
                pay.customerInfo.sections.push({ title: s.title, source: resource, fields: s.fields, notes: s.notes.slice(0, 200) });
            }
        }
    }

    parseGooglePayHtml(html) {
        const root = parseHTML(html);
        const result = { transactions: [], instruments: [], addresses: [] };

        // Google Pay HTML varies — try to extract tables
        const tables = root.querySelectorAll('table');
        for (const table of tables) {
            const headers = table.querySelectorAll('th');
            const headerTexts = Array.from(headers).map(h => h.text.trim().toLowerCase());

            const rows = table.querySelectorAll('tr');
            for (let i = 1; i < rows.length; i++) {
                const cells = rows[i].querySelectorAll('td');
                const obj = {};
                cells.forEach((cell, idx) => {
                    const key = headerTexts[idx] || `col${idx}`;
                    obj[key] = cell.text.trim();
                });

                if (headerTexts.some(h => h.includes('transaction') || h.includes('amount'))) {
                    result.transactions.push(obj);
                } else if (headerTexts.some(h => h.includes('card') || h.includes('instrument') || h.includes('payment'))) {
                    result.instruments.push(obj);
                } else if (headerTexts.some(h => h.includes('address') || h.includes('billing') || h.includes('shipping'))) {
                    result.addresses.push(obj);
                }
            }
        }

        // Also try list items for payment methods
        const sections = root.querySelectorAll('.section, div');
        for (const section of sections) {
            const bold = section.querySelector('b');
            if (bold) {
                const title = bold.text.toLowerCase();
                if (title.includes('payment') || title.includes('card') || title.includes('billing')) {
                    const items = section.querySelectorAll('li');
                    const obj = {};
                    items.forEach(li => {
                        const text = li.text.trim();
                        const colonIdx = text.indexOf(':');
                        if (colonIdx > 0) {
                            obj[text.substring(0, colonIdx).trim()] = text.substring(colonIdx + 1).trim();
                        }
                    });
                    if (Object.keys(obj).length > 0) {
                        result.instruments.push(obj);
                    }
                }
            }
        }

        return result;
    }

    // ─── CSV Parser ─────────────────────────────────────────────────────

    csvToObjects(csvStr) {
        const records = this._parseCsvFull(csvStr);
        if (records.length < 2) return [];

        const headers = records[0];
        const objects = [];

        for (let i = 1; i < records.length; i++) {
            const values = records[i];
            const obj = {};
            headers.forEach((h, idx) => {
                obj[h.trim()] = (values[idx] || '').trim();
            });
            objects.push(obj);
        }

        return objects;
    }

    /**
     * Full CSV parser that handles multi-line quoted fields
     */
    _parseCsvFull(csvStr) {
        const records = [];
        let current = [];
        let field = '';
        let inQuotes = false;
        let i = 0;

        while (i < csvStr.length) {
            const ch = csvStr[i];

            if (inQuotes) {
                if (ch === '"') {
                    if (i + 1 < csvStr.length && csvStr[i + 1] === '"') {
                        field += '"';
                        i += 2;
                    } else {
                        inQuotes = false;
                        i++;
                    }
                } else {
                    field += ch;
                    i++;
                }
            } else {
                if (ch === '"') {
                    inQuotes = true;
                    i++;
                } else if (ch === ',') {
                    current.push(field);
                    field = '';
                    i++;
                } else if (ch === '\n' || (ch === '\r' && i + 1 < csvStr.length && csvStr[i + 1] === '\n')) {
                    current.push(field);
                    field = '';
                    if (current.some(f => f.trim())) records.push(current);
                    current = [];
                    i += (ch === '\r') ? 2 : 1;
                } else if (ch === '\r') {
                    current.push(field);
                    field = '';
                    if (current.some(f => f.trim())) records.push(current);
                    current = [];
                    i++;
                } else {
                    field += ch;
                    i++;
                }
            }
        }

        // Last field/record
        if (field || current.length > 0) {
            current.push(field);
            if (current.some(f => f.trim())) records.push(current);
        }

        return records;
    }

    // ─── Detection Heuristic ────────────────────────────────────────────

    /**
     * Check if a ZIP is a Google warrant return.
     * Accepts a Buffer (legacy) OR a file path (preferred — central
     * directory only, no full-file read). Returns boolean.
     *
     * For backward compatibility this remains synchronous when given a
     * Buffer; pass a path to use the streaming async detector.
     * @param {Buffer|string} input
     * @returns {boolean | Promise<boolean>}
     */
    static isGoogleWarrantZip(input, options) {
        if (typeof input === 'string') {
            return GoogleWarrantParser.isGoogleWarrantZipAsync(input, options);
        }
        try {
            const zip = new AdmZip(input);
            return GoogleWarrantParser._entriesLookGoogle(zip.getEntries());
        } catch (e) { /* not a valid zip */ }
        return false;
    }

    /**
     * Name OR content: standard export names, a per-product ZIP name, or a
     * small root .txt that reads like a Google export summary (split
     * returns re-zipped by an officer or a tool lose the standard names).
     */
    static _entriesLookGoogle(entries) {
        const LEGACY_RE = /\.\d+\.(GoogleAccount|GooglePlayStore|Mail|LocationHistory|GoogleChat|Hangouts|GooglePay|Drive)\./i;
        let txtChecked = 0;
        for (const entry of entries) {
            const name = entry.entryName || '';
            if (/ExportSummary\.txt/i.test(name)) return true;
            if (LEGACY_RE.test(name)) return true;
            if (/\.\d{6,}\.[A-Za-z]\w*\.[A-Za-z]\w*_\d+(?:\.[\w]+)*\.zip$/i.test(name)) return true;
            if (/^\d+-\d{8}-\d+\.zip$/i.test(path.basename(name))) return true;
        }
        for (const entry of entries) {
            const name = entry.entryName || '';
            if (entry.isDirectory || name.includes('/') || !/\.txt$/i.test(name) || (entry.size || 0) > SUMMARY_MAX) continue;
            if (++txtChecked > 5) break;
            try {
                const text = entry.getData().toString('utf-8');
                if (/Google LLC/i.test(text) && SUMMARY_LINE_RE.test(text)) return true;
                if (COVER_NOTE_RE.test(text) && COVER_ID_RE.test(text)) return true;
            } catch (_) { /* unreadable */ }
        }
        return false;
    }

    static async isGoogleWarrantZipAsync(filePath, options = {}) {
        let zip;
        try {
            zip = await openZip(filePath, { security: options.security });
            return GoogleWarrantParser._entriesLookGoogle(zip.getEntries());
        } catch (e) { /* not a valid zip */ }
        finally { try { if (zip) zip.close(); } catch (_) {} }
        return false;
    }
}

GoogleWarrantParser.streamJsonArray = streamJsonArray;
GoogleWarrantParser.FolderReader = FolderReader;
GoogleWarrantParser.FileListReader = FileListReader;
GoogleWarrantParser.DirPartReader = DirPartReader;
GoogleWarrantParser.LIMITS = { INNER_BUFFER_MAX, MAX_INLINE_ENTRY, MBOX_MESSAGE_MAX, INLINE_ROW_CAP, INLINE_EMAIL_CAP, INLINE_LOCATION_CAP, INLINE_TEXT_CAP, RESULT_CHAR_BUDGET };
module.exports = GoogleWarrantParser;
