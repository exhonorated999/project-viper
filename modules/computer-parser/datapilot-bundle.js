/**
 * DataPilot E01 bundle — reads what DataPilot Desktop recorded next to an
 * E01 it acquired. The layout DataPilot writes is:
 *
 *   <acquisition folder>/dptData.db                (also DPData/dptData.db)
 *   <acquisition folder>/FileSystem/<serial>/PHYSICALDRIVE1.E01 .. E0n
 *
 * Everything here is shown as "Recorded by DataPilot" — values are passed on
 * as stored, never filled in or corrected. The database is opened from a copy
 * in memory so nothing (no -journal / -wal file) is written beside evidence.
 *
 * openDb(buffer) is injected: in the app it wraps better-sqlite3
 * (`new Database(buffer, { readonly: true })`); tests pass a fake.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DB_NAMES = [['dptData.db'], ['DPData', 'dptData.db']];
const MAX_DB_BYTES = 256 * 1024 * 1024;

/** Looks for DataPilot's database around a first segment. Returns { root, dbPath } or null. */
function findBundle(firstSegmentPath, fsMod) {
    const f = fsMod || fs;
    let dir = path.dirname(path.resolve(firstSegmentPath));
    // the segment folder itself, then up to two levels (FileSystem/<serial>/)
    for (let up = 0; up <= 2; up++) {
        for (const parts of DB_NAMES) {
            const p = path.join(dir, ...parts);
            try { if (f.statSync(p).isFile()) return { root: dir, dbPath: p }; } catch (_) {}
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

function str(v) {
    if (v === null || v === undefined) return null;
    const s = String(v);
    return s.length ? s : null;
}
function num(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}
function parseJson(text, label, problems) {
    if (text === null || text === undefined || text === '') return null;
    try { return JSON.parse(String(text)); }
    catch (e) { problems.push(label + ' could not be read (' + e.message + ').'); return null; }
}

function tableNames(db) {
    return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
}

/**
 * SQLite cannot open a WAL-mode database from memory. On the in-memory copy
 * only, mark the file as rollback-journal (header bytes 18–19 = 1). The file
 * on disk is never changed.
 */
function memoryCopy(buf) {
    const b = Buffer.from(buf);
    if (b.length >= 100 && b.slice(0, 16).toString('latin1') === 'SQLite format 3\0' && (b[18] === 2 || b[19] === 2)) { b[18] = 1; b[19] = 1; }
    return b;
}

function device(d) {
    if (!d || typeof d !== 'object') return null;
    const parts = Array.isArray(d.Partitions) ? d.Partitions : [];
    return {
        name: str(d.Name), model: str(d.Model), caption: str(d.Caption),
        interfaceType: str(d.InterfaceType), serialNumber: str(d.SerialNumber),
        totalSizeBytes: num(d.TotalSize), bytesPerSector: num(d.BytesPerSector),
        mediaType: str(d.ExternalDeviceProperties && d.ExternalDeviceProperties.MediaType),
        partitions: parts.map(p => ({
            name: str(p.Name), startingOffset: num(p.StartingOffset), sizeBytes: num(p.Size),
            blockSize: num(p.BlockSize), numberOfBlocks: num(p.NumberOfBlocks),
            logicalDrives: (Array.isArray(p.LogicalDrives) ? p.LogicalDrives : []).map(l => ({
                name: str(l.Name), fileSystem: str(l.FileSystem), volumeName: str(l.VolumeName),
                volumeSerialNumber: str(l.VolumeSerialNumber), sizeBytes: num(l.Size), freeSpaceBytes: num(l.FreeSpace),
                description: str(l.ExternalDeviceProperties && l.ExternalDeviceProperties.Description),
            })),
        })),
    };
}

/**
 * Reads the DataPilot database. Returns
 * { found: true, dbPath, app, acquisition, case, e01Info, devices, segmentFiles, problems }.
 * Never throws for content problems — they are listed in `problems`.
 */
function readBundle(dbPath, openDb, fsMod) {
    const f = fsMod || fs;
    const problems = [];
    const out = { found: true, dbPath, app: null, acquisition: null, case: null, e01Info: null, devices: [], segmentFiles: [], problems };
    let buf;
    try {
        const st = f.statSync(dbPath);
        if (st.size > MAX_DB_BYTES) { problems.push('DataPilot\'s database is larger than VIPER reads (' + st.size + ' bytes).'); return out; }
        buf = memoryCopy(f.readFileSync(dbPath));
    } catch (e) { problems.push('DataPilot\'s database could not be read: ' + e.message); return out; }
    try {
        if (f.statSync(dbPath + '-wal').size > 0) problems.push('DataPilot\'s database has a -wal file beside it with changes not yet saved into the main file. VIPER read the main file only.');
    } catch (_) {}
    let db;
    try { db = openDb(buf); }
    catch (e) { problems.push('DataPilot\'s database could not be opened: ' + e.message); return out; }
    try {
        const tables = tableNames(db);
        if (tables.has('AcquisitionSummary')) {
            const row = db.prepare('SELECT Summary FROM AcquisitionSummary LIMIT 1').get();
            const s = row ? parseJson(row.Summary, 'The acquisition summary', problems) : null;
            if (s) {
                out.app = { name: str(s.AppName), version: str(s.AppVersion), mode: str(s.AcquisitionMode),
                            acquisitionType: str(s.FilterInfo && s.FilterInfo.AcquisitionTypeSummary) };
                const ai = s.AcquisitionInfo || {};
                out.acquisition = {
                    name: str(ai.AcquisitionName), date: str(ai.AcquisitionDate),
                    userName: str(ai.UserInfo && ai.UserInfo.UserName),
                    md5Calculated: str(ai.MD5HashCalculated), comments: str(ai.Comments),
                };
                const e = ai.E01Info;
                if (e && typeof e === 'object') {
                    out.e01Info = { caseNumber: str(e.CaseNumber), description: str(e.Description), evidenceNumber: str(e.EvidenceNumber),
                                    examiner: str(e.Examiner), notes: str(e.Notes) };
                }
                const c = s.CaseInfo;
                if (c && typeof c === 'object') {
                    out.case = { caseNumber: str(c.CaseNumber), caseName: str(c.CaseName), description: str(c.CaseDescription),
                                 department: str(c.Department), createdDate: str(c.CreatedDate),
                                 userName: str(c.UserInfo && c.UserInfo.UserName) };
                }
            }
        } else problems.push('DataPilot\'s database has no acquisition summary.');
        if (tables.has('DeviceInfoSummary')) {
            const row = db.prepare('SELECT ExternalDeviceInfo FROM DeviceInfoSummary LIMIT 1').get();
            const d = row ? parseJson(row.ExternalDeviceInfo, 'The device information', problems) : null;
            const list = Array.isArray(d) ? d : (d ? [d] : []);
            out.devices = list.map(device).filter(Boolean);
        }
        if (tables.has('Files')) {
            const rows = db.prepare("SELECT Name, Path, Size, LastModifiedUtc, MD5, SHA256, SHA3 FROM Files WHERE FileType = 'PhysicalImage'").all();
            out.segmentFiles = rows.map(r => ({
                name: str(r.Name) || (r.Path ? path.basename(String(r.Path).replace(/\\/g, '/')) : null),
                path: str(r.Path), sizeBytes: num(r.Size), lastModifiedUtc: str(r.LastModifiedUtc),
                md5: str(r.MD5) && String(r.MD5).toLowerCase(), sha256: str(r.SHA256) && String(r.SHA256).toLowerCase(),
                sha3: str(r.SHA3) && String(r.SHA3).toLowerCase(),
            })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        }
    } catch (e) {
        problems.push('DataPilot\'s database could not be read: ' + e.message);
    } finally {
        try { if (db && db.close) db.close(); } catch (_) {}
    }
    return out;
}

/**
 * Compares DataPilot's per-segment record with the segment files on disk
 * (name + size only; hashing the segment files is a separate, explicit step).
 */
function compareSegments(segmentFiles, segments) {
    const byName = new Map((segments || []).map(s => [String(s.name).toLowerCase(), s]));
    return (segmentFiles || []).map(r => {
        const s = byName.get(String(r.name || '').toLowerCase());
        if (!s) return { name: r.name, state: 'missing', recordedSize: r.sizeBytes, size: null };
        if (r.sizeBytes !== null && r.sizeBytes !== s.sizeBytes) return { name: r.name, state: 'size_differs', recordedSize: r.sizeBytes, size: s.sizeBytes };
        return { name: r.name, state: 'same_size', recordedSize: r.sizeBytes, size: s.sizeBytes };
    });
}

module.exports = { findBundle, readBundle, compareSegments, memoryCopy, MAX_DB_BYTES };
