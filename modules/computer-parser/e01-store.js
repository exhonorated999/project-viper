/**
 * E01 store (main process) — per case.
 *
 *   cases/<caseNumber>/ComputerParser/images/<imageId>/image.json
 *   cases/<caseNumber>/ComputerParser/images/<imageId>/verifications/<verificationId>.json
 *   cases/<caseNumber>/ComputerParser/images/<imageId>/index.db        file-system index (SQLite, not encrypted)
 *   cases/<caseNumber>/ComputerParser/images/<imageId>/export/         "Export copy (logged)" copies
 *   cases/<caseNumber>/ComputerParser/images/<imageId>/exports/<exportId>.json   one record per copy
 *
 * The image itself is referenced where it is (never copied, never written).
 * image.json records the segment files as they were when added (name, size,
 * modified time) so every later open can say exactly what changed.
 * Verification records are written once ('wx') and never edited; running
 * verification again adds a new record. Removing an image from the case
 * keeps its folder and marks it removed (removedAt / removedBy).
 * Under Field Security the files are encrypted (VIPENC); a locked vault
 * refuses both read and write.
 */
'use strict';

const FORMAT_IMAGE = 'viper-e01-image';
const FORMAT_VERIFY = 'viper-e01-verification';
const FORMAT_EXPORT = 'viper-e01-export';

function createE01Store(deps) {
    const d = deps || {};
    const fs = d.fs, path = d.path, crypto = d.crypto;
    const casesDir = typeof d.casesDir === 'function' ? d.casesDir : () => d.casesDir;
    const security = typeof d.security === 'function' ? d.security : () => d.security || null;
    const now = d.now || (() => new Date());
    const segmentExt = d.segmentExt;     // ewf-reader segmentExt (to notice an added segment)

    const err = (code, msg) => Object.assign(new Error(msg), { code });

    function safeCase(s) {
        if (!s || typeof s !== 'string' || s.length > 200) return null;
        if (s.indexOf('..') !== -1 || /[\\/:*?"<>|\0]/.test(s)) return null;
        return s;
    }
    function safeId(s, prefix) { return typeof s === 'string' && new RegExp('^' + prefix + '_[a-f0-9]{16}$').test(s) ? s : null; }
    function newId(prefix) { return prefix + '_' + crypto.randomBytes(8).toString('hex'); }
    function rootFor(caseNumber) {
        const cn = safeCase(caseNumber);
        if (!cn) throw err('BAD_CASE', 'Invalid case number.');
        return path.join(casesDir(), cn, 'ComputerParser', 'images');
    }
    function imageDir(caseNumber, imageId) {
        const id = safeId(imageId, 'img');
        if (!id) throw err('BAD_IMAGE', 'Invalid image id.');
        return path.join(rootFor(caseNumber), id);
    }

    function isEnc(buf) {
        return buf.length >= 6 && buf[0] === 0x56 && buf[1] === 0x49 && buf[2] === 0x50 && buf[3] === 0x45 && buf[4] === 0x4E && buf[5] === 0x43;
    }
    function assertOpen() {
        const sec = security();
        if (sec && sec.isEnabled() && !sec.isUnlocked()) throw err('LOCKED', 'Field Security is locked. Unlock it to see or save disk images.');
    }
    function readJson(file) {
        if (!fs.existsSync(file)) return null;
        let raw = fs.readFileSync(file);
        if (isEnc(raw)) {
            const sec = security();
            if (!sec || !sec.isUnlocked()) throw err('LOCKED', 'This record is encrypted. Unlock Field Security to see it.');
            raw = sec.decryptBuffer(raw);
        }
        return JSON.parse(raw.toString('utf8'));
    }
    function encode(obj) {
        const sec = security();
        let buf = Buffer.from(JSON.stringify(obj), 'utf8');
        if (sec && sec.isEnabled()) {
            if (!sec.isUnlocked()) throw err('LOCKED', 'Field Security is locked. Unlock it to save.');
            buf = sec.encryptBuffer(buf);
        }
        return buf;
    }
    function writeJson(file, obj) {
        const buf = encode(obj);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
    }
    function writeOnce(file, obj) {
        const buf = encode(obj);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, buf, { flag: 'wx' });       // never overwrite a record
    }

    const normPath = (p) => path.resolve(String(p)).toLowerCase();

    function listImages(caseNumber, opts) {
        assertOpen();
        const root = rootFor(caseNumber);
        let names = [];
        try { names = fs.readdirSync(root); } catch (_) { return []; }
        const out = [];
        for (const n of names) {
            if (!safeId(n, 'img')) continue;
            let doc = null;
            try { doc = readJson(path.join(root, n, 'image.json')); } catch (e) { if (e.code === 'LOCKED') throw e; }
            if (!doc || doc.format !== FORMAT_IMAGE) continue;
            if (doc.removedAt && !(opts && opts.includeRemoved)) continue;
            out.push(doc);
        }
        return out.sort((a, b) => String(a.addedAt).localeCompare(String(b.addedAt)));
    }

    function getImage(caseNumber, imageId) {
        assertOpen();
        const doc = readJson(path.join(imageDir(caseNumber, imageId), 'image.json'));
        if (!doc || doc.format !== FORMAT_IMAGE) throw err('NO_IMAGE', 'This image is not in the case.');
        return doc;
    }

    /**
     * Records an image in the case. `info` is EwfImage.info(); `meta` is
     * { label, by, machine, appVersion, dataPilot }. Refuses a first segment
     * already in the case (not removed).
     */
    function addImage(caseNumber, info, meta) {
        assertOpen();
        const m = meta || {};
        if (!info || !info.firstSegmentPath) throw err('BAD_IMAGE', 'Nothing to add.');
        const dup = listImages(caseNumber).find(x => normPath(x.firstSegmentPath) === normPath(info.firstSegmentPath));
        if (dup) throw Object.assign(err('DUPLICATE', 'This image is already in the case as "' + dup.label + '".'), { imageId: dup.id });
        const id = newId('img');
        const doc = {
            format: FORMAT_IMAGE, v: 1, id, caseNumber,
            label: String(m.label || path.basename(info.firstSegmentPath)).slice(0, 200),
            firstSegmentPath: info.firstSegmentPath, imageFormat: info.format,
            segments: (info.segments || []).map(s => ({ number: s.number, name: s.name, sizeBytes: s.sizeBytes, modifiedAt: s.modifiedAt })),
            extraFiles: (info.extraFiles || []).slice(),
            header: info.header || {}, headerOther: info.headerOther || {}, headerSource: info.headerSource || null,
            headerDates: info.headerDates || {}, rawHeaderText: info.rawHeaderText || '',
            storedHashes: info.storedHashes || {},
            mediaSizeBytes: info.mediaSizeBytes, bytesPerSector: info.bytesPerSector, chunkSize: info.chunkSize,
            chunkCount: info.chunkCount, compressionLevel: info.compressionLevel,
            readErrorRanges: info.readErrorRanges || [], problems: info.problems || [],
            reader: info.reader || null,
            dataPilot: m.dataPilot && m.dataPilot.found ? m.dataPilot : null,
            addedAt: now().toISOString(), addedBy: m.by || null, addedOn: m.machine || null, appVersion: m.appVersion || null,
            removedAt: null, removedBy: null,
        };
        writeOnce(path.join(rootFor(caseNumber), id, 'image.json'), doc);
        return doc;
    }

    function removeImage(caseNumber, imageId, by) {
        const doc = getImage(caseNumber, imageId);
        if (doc.removedAt) return doc;
        doc.removedAt = now().toISOString();
        doc.removedBy = by || null;
        writeJson(path.join(imageDir(caseNumber, imageId), 'image.json'), doc);
        return doc;
    }

    function segLabel(name) { const e = path.extname(String(name)).slice(1); return e ? e.toUpperCase() : String(name); }

    /**
     * Compares the segment files on disk with what was recorded when the
     * image was added. Returns { ok, changes: [{ kind, segment, text, was, now }] }.
     * Reads file metadata only.
     */
    function recheck(doc, statFn) {
        const stat = statFn || ((p) => fs.statSync(p));
        const dir = path.dirname(doc.firstSegmentPath);
        const changes = [];
        for (const s of doc.segments || []) {
            const p = path.join(dir, s.name);
            const L = segLabel(s.name);
            let st = null;
            try { st = stat(p); } catch (_) {}
            if (!st) {
                changes.push({ kind: 'missing', segment: s.name, text: 'Segment ' + L + ' is missing. It was ' + s.sizeBytes + ' bytes when the image was added.', was: s.sizeBytes, now: null });
                continue;
            }
            if (st.size !== s.sizeBytes) {
                changes.push({ kind: 'size', segment: s.name, text: 'Segment ' + L + ' changed size since it was added (was ' + s.sizeBytes + ' bytes, now ' + st.size + ').', was: s.sizeBytes, now: st.size });
            }
            const mt = st.mtime instanceof Date ? st.mtime.toISOString() : String(st.mtime);
            if (s.modifiedAt && mt !== s.modifiedAt) {
                changes.push({ kind: 'modified', segment: s.name, text: 'Segment ' + L + ' has a different modified time since it was added (was ' + s.modifiedAt + ', now ' + mt + ').', was: s.modifiedAt, now: mt });
            }
        }
        if (segmentExt && doc.segments && doc.segments.length) {
            const last = doc.segments[doc.segments.length - 1];
            const base = path.basename(doc.firstSegmentPath);
            const stem = base.slice(0, base.length - path.extname(base).length);
            const letter = path.extname(base).slice(1, 2) || 'E';
            let nextName = null;
            try { nextName = stem + '.' + segmentExt(last.number + 1, letter); } catch (_) {}
            if (nextName) {
                let st = null;
                try { st = stat(path.join(dir, nextName)); } catch (_) {}
                if (st) changes.push({ kind: 'added', segment: nextName, text: 'Segment ' + segLabel(nextName) + ' is present now but was not there when the image was added.', was: null, now: st.size });
            }
        }
        return { ok: changes.length === 0, checkedAt: now().toISOString(), changes };
    }

    /** Writes a new verification record. Returns it. */
    function addVerification(caseNumber, imageId, result, meta) {
        assertOpen();
        const m = meta || {};
        getImage(caseNumber, imageId);
        const id = newId('ver');
        const rec = Object.assign({
            format: FORMAT_VERIFY, v: 1, id, imageId, caseNumber,
            by: m.by || null, machine: m.machine || null, appVersion: m.appVersion || null,
            jobId: m.jobId || null, note: m.note || null,
        }, result || {}, { format: FORMAT_VERIFY, id, imageId, caseNumber });
        writeOnce(path.join(imageDir(caseNumber, imageId), 'verifications', id + '.json'), rec);
        return rec;
    }

    function verifications(caseNumber, imageId) {
        assertOpen();
        const dir = path.join(imageDir(caseNumber, imageId), 'verifications');
        let names = [];
        try { names = fs.readdirSync(dir); } catch (_) { return []; }
        const out = [];
        for (const n of names) {
            if (!/^ver_[a-f0-9]{16}\.json$/.test(n)) continue;
            const r = readJson(path.join(dir, n));
            if (r && r.format === FORMAT_VERIFY) out.push(r);
        }
        return out.sort((a, b) => String(a.endedAt || a.startedAt).localeCompare(String(b.endedAt || b.startedAt)));
    }

    /** The image's file-system index (not encrypted — SQLite must stay open while browsing). */
    function indexPath(caseNumber, imageId) { return path.join(imageDir(caseNumber, imageId), 'index.db'); }
    /** Where "Export copy (logged)" writes copies of files from the image. */
    function exportDir(caseNumber, imageId) { return path.join(imageDir(caseNumber, imageId), 'export'); }

    /** A file name for an exported copy, made from its source locator. Never an existing file. */
    function exportName(caseNumber, imageId, entry) {
        const clean = (s) => String(s == null ? '' : s).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 120);
        const ref = entry.entryRef != null ? clean(entry.entryRef) : 'id' + entry.id;
        const base = 'P' + entry.vol + '_' + ref + '_' + (clean(entry.name) || 'unnamed');
        const dir = exportDir(caseNumber, imageId);
        const dot = base.lastIndexOf('.');
        const stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : '';
        for (let n = 1; n < 10000; n++) {
            const name = n === 1 ? base : stem + ' (' + n + ')' + ext;
            if (!fs.existsSync(path.join(dir, name))) return name;
        }
        throw err('EXPORT_NAME', 'Too many copies of this file in the export folder.');
    }

    /** Writes an export record (once, never edited). */
    function addExport(caseNumber, imageId, rec) {
        assertOpen();
        const id = newId('exp');
        const doc = Object.assign({}, rec || {}, { format: FORMAT_EXPORT, v: 1, id, imageId, caseNumber });
        writeOnce(path.join(imageDir(caseNumber, imageId), 'exports', id + '.json'), doc);
        return doc;
    }
    function exportsOf(caseNumber, imageId) {
        assertOpen();
        const dir = path.join(imageDir(caseNumber, imageId), 'exports');
        let names = [];
        try { names = fs.readdirSync(dir); } catch (_) { return []; }
        const out = [];
        for (const n of names) {
            if (!/^exp_[a-f0-9]{16}\.json$/.test(n)) continue;
            const r = readJson(path.join(dir, n));
            if (r && r.format === FORMAT_EXPORT) out.push(r);
        }
        return out.sort((a, b) => String(a.exportedAt).localeCompare(String(b.exportedAt)));
    }

    return { listImages, getImage, addImage, removeImage, recheck, addVerification, verifications, safeCase, segLabel,
        indexPath, exportDir, exportName, addExport, exportsOf, assertOpen };
}

module.exports = { createE01Store, FORMAT_IMAGE, FORMAT_VERIFY, FORMAT_EXPORT };
