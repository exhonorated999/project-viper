/**
 * Computer Parser — file system (mixin on ComputerParserUI; load after cp-ui.js)
 * ─────────────────────────────────────────────────────────────────────────
 * Overview tiles, parse progress (build the file list · hash files), disk
 * layout, "Brought forward" dock facts, E01 images found on the Evidence tab,
 * the File system view (tree · list · detail with Hex / Text / Contents /
 * Metadata, Export copy), and the investigator's own marks (flags + notes,
 * push to Evidence).
 *
 * Rules: times exactly as stored with the basis stated (NTFS = UTC; FAT = the
 * writing computer's clock, no time zone); deleted content "may still have
 * been overwritten"; VIPER never marks anything — only the investigator does;
 * the image is never written.
 */
(function (root) {
    'use strict';

    const UI = root.ComputerParserUI;
    const H = (UI && UI.helpers) || {};
    const { esc, fmtUtc, fmtBytes, shortBytes, ymdhms } = H;

    const PAGE = 200;
    const HEX_PAGE = 4096;
    const TEXT_MAX = 65536;
    const READ_MAX = 4 * 1024 * 1024;
    const ZIP_MAX_ROWS = 5000;

    const n = (v) => Number(v || 0).toLocaleString('en-US');
    const pad2 = (x) => String(x).padStart(2, '0');

    const VSTATE = { indexed: 'Read', indexing: 'Being read now', pending: 'Waiting to be read', not_read: 'Not read', error: 'Could not be read' };
    const READABLE = {
        all: 'All of the content can be read.',
        partial: 'Only part of the content can be read.',
        none: 'None of the content can be read.',
        encrypted: 'The content is encrypted by the file system (EFS) and is not read.',
        unknown: 'How much of the content can be read is not known.',
    };
    const HASH_STATE = {
        complete: 'Hash of the full content',
        recovered: 'Hash of the content as read from a deleted entry (may still have been overwritten)',
        partial: 'Hash of part of the content only — not comparable with other hashes of this file',
        none: 'No content to hash',
        encrypted: 'Encrypted — not hashed',
        error: 'Could not be read to hash',
    };
    const ATTR_BITS = [[0x1, 'read-only'], [0x2, 'hidden'], [0x4, 'system'], [0x10, 'directory'], [0x20, 'archive'],
        [0x100, 'temporary'], [0x200, 'sparse'], [0x400, 'reparse point'], [0x800, 'compressed'], [0x1000, 'offline'], [0x4000, 'encrypted']];
    const ZIP_METHOD = { 0: 'stored', 8: 'deflate', 9: 'deflate64', 12: 'bzip2', 14: 'LZMA', 93: 'Zstandard', 95: 'XZ', 99: 'AES' };

    // ─── pure helpers (exported for tests) ──────────────────────────────

    function toU8(b) {
        if (!b) return new Uint8Array(0);
        if (b instanceof Uint8Array) return b;
        if (Array.isArray(b)) return Uint8Array.from(b);
        if (b.data && Array.isArray(b.data)) return Uint8Array.from(b.data);
        if (b.buffer instanceof ArrayBuffer) return new Uint8Array(b.buffer, b.byteOffset || 0, b.byteLength);
        if (b instanceof ArrayBuffer) return new Uint8Array(b);
        return new Uint8Array(0);
    }

    /** Classic hex dump: offset · 16 bytes · ASCII. Returns plain text (escape before use). */
    function hexDump(u8, base) {
        const out = [];
        for (let i = 0; i < u8.length; i += 16) {
            let hx = '', as = '';
            for (let j = 0; j < 16; j++) {
                const c = u8[i + j];
                if (i + j < u8.length) { hx += c.toString(16).padStart(2, '0') + ' '; as += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '.'; }
                else hx += '   ';
                if (j === 7) hx += ' ';
            }
            out.push((Number(base || 0) + i).toString(16).padStart(8, '0') + '  ' + hx + ' ' + as);
        }
        return out.join('\n');
    }

    /** Bytes → text. BOMs honoured; mostly-zero odd bytes read as UTF-16LE; else UTF-8. */
    function decodeText(u8) {
        let enc = 'utf-8', start = 0;
        if (u8[0] === 0xFF && u8[1] === 0xFE) { enc = 'utf-16le'; start = 2; }
        else if (u8[0] === 0xFE && u8[1] === 0xFF) { enc = 'utf-16be'; start = 2; }
        else if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) start = 3;
        else {
            const lim = Math.min(u8.length, 512);
            let z = 0;
            for (let i = 1; i < lim; i += 2) if (u8[i] === 0 && u8[i - 1] !== 0) z++;
            if (lim >= 8 && z > lim / 4) enc = 'utf-16le';
        }
        let text;
        try { text = new TextDecoder(enc).decode(u8.subarray(start)); }
        catch (_) { enc = 'utf-8'; text = new TextDecoder('utf-8').decode(u8.subarray(start)); }
        // eslint-disable-next-line no-control-regex
        text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '·');
        return { text, enc: enc.toUpperCase() };
    }

    const rd16 = (b, o) => b[o] | (b[o + 1] << 8);
    const rd32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
    const rd64 = (b, o) => rd32(b, o) + rd32(b, o + 4) * 0x100000000;

    const ZIP = {
        /** End of central directory in the last ≤ 65,557 bytes of a file. */
        findEocd(b) {
            for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) {
                if (b[i] !== 0x50 || b[i + 1] !== 0x4b || b[i + 2] !== 5 || b[i + 3] !== 6) continue;
                const r = { pos: i, entries: rd16(b, i + 10), cdSize: rd32(b, i + 12), cdOffset: rd32(b, i + 16), zip64: false, z64Offset: null };
                r.zip64 = r.entries === 0xFFFF || r.cdSize === 0xFFFFFFFF || r.cdOffset === 0xFFFFFFFF;
                if (i >= 20 && rd32(b, i - 20) === 0x07064b50) { r.zip64 = true; r.z64Offset = rd64(b, i - 12); }
                return r;
            }
            return null;
        },
        parseZip64Eocd(b) {
            if (b.length < 56 || rd32(b, 0) !== 0x06064b50) return null;
            return { entries: rd64(b, 32), cdSize: rd64(b, 40), cdOffset: rd64(b, 48) };
        },
        /** DOS date/time exactly as stored (no time zone in the format). */
        dosTime(d, t) {
            if (!d) return '';
            return `${1980 + (d >> 9)}-${pad2((d >> 5) & 15)}-${pad2(d & 31)} ${pad2(t >> 11)}:${pad2((t >> 5) & 63)}:${pad2((t & 31) * 2)}`;
        },
        name(bytes, utf8) {
            if (utf8) return new TextDecoder('utf-8').decode(bytes);
            try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
            catch (_) { return new TextDecoder('windows-1252').decode(bytes); }
        },
        /** Central directory → [{ name, isDir, size, csize, method, modified, encrypted }]. */
        parseCentral(b, max) {
            const out = [];
            const lim = max || ZIP_MAX_ROWS;
            let o = 0, cut = false;
            while (o + 46 <= b.length) {
                if (rd32(b, o) !== 0x02014b50) { cut = true; break; }
                if (out.length >= lim) { cut = true; break; }
                const flags = rd16(b, o + 8), method = rd16(b, o + 10), time = rd16(b, o + 12), date = rd16(b, o + 14);
                let csize = rd32(b, o + 20), usize = rd32(b, o + 24);
                const nlen = rd16(b, o + 28), xlen = rd16(b, o + 30), clen = rd16(b, o + 32);
                if (o + 46 + nlen + xlen + clen > b.length) { cut = true; break; }
                const name = ZIP.name(b.subarray(o + 46, o + 46 + nlen), !!(flags & 0x800));
                let x = o + 46 + nlen;
                const xe = x + xlen;
                while (x + 4 <= xe) {
                    const id = rd16(b, x), sz = rd16(b, x + 2);
                    if (id === 1) {
                        let p = x + 4;
                        if (usize === 0xFFFFFFFF && p + 8 <= x + 4 + sz) { usize = rd64(b, p); p += 8; }
                        if (csize === 0xFFFFFFFF && p + 8 <= x + 4 + sz) { csize = rd64(b, p); }
                    }
                    x += 4 + sz;
                }
                out.push({ name, isDir: /[\\/]$/.test(name), size: usize, csize, method, modified: ZIP.dosTime(date, time), encrypted: !!(flags & 1) });
                o += 46 + nlen + xlen + clen;
            }
            return { entries: out, cut };
        },
    };

    if (!UI) {
        if (typeof module !== 'undefined' && module.exports) module.exports = { ZIP, hexDump, decodeText, toU8 };
        return;
    }

    // ─── mixin ──────────────────────────────────────────────────────────

    Object.assign(UI.prototype, {

        // ── state + summary cache ──────────────────────────────────────

        _fs(id) {
            if (!this._fsS || this._fsS.imageId !== id) {
                this._fsS = {
                    imageId: id, open: new Set(), kids: new Map(), byId: new Map(),
                    folder: null, folderEntry: null, rows: [], total: 0, listErr: null, listTok: 0,
                    sort: 'name', desc: false, showDeleted: true, hideNsrl: true, hiddenNsrl: 0,
                    sel: null, entry: null, entryErr: null, tab: 'hex', hexOff: 0, tabTok: 0, exports: null,
                };
            }
            return this._fsS;
        },
        _qm(sel) { const main = this._q('[data-cp-main]'); return main ? main.querySelector(sel) : null; },
        _sumNow(id) { return (this._sums && this._sums.get(id)) || null; },
        async _sum(id, force) {
            let r = null;
            try { r = await this.m.fsSummary(id, force); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (!this._sums) this._sums = new Map();
            const prev = this._sums.get(id);
            this._sums.set(id, r);
            if (this._alive() && id === this.st.imageId && this._navKey(prev) !== this._navKey(r)) this._paintNav();
            return r;
        },
        _navKey(s) {
            if (!s || !s.ok) return 'x';
            const t = s.summary && s.summary.totals;
            return `${s.indexStatus}|${t ? t.files + t.folders : ''}`;
        },
        _vol(id, vol) {
            const s = this._sumNow(id);
            const vs = (s && s.ok && s.summary && s.summary.volumes) || [];
            return vs.find(v => Number(v.vol) === Number(vol)) || null;
        },
        _isUtc(id, vol) { const v = this._vol(id, vol); return !!(v && v.info && v.info.timeBasis === 'utc'); },
        _isFat(id, vol) { const v = this._vol(id, vol); return !!(v && /fat/i.test(v.fileSystem || '')); },
        /** Stored time → text. utc: NTFS (" UTC"); else FAT (" (as stored)"). bare: no suffix (the column says it). */
        _t(ms, utc, dateOnly, bare) {
            if (ms == null || ms === '') return '';
            const d = new Date(Number(ms));
            if (isNaN(d.getTime())) return '';
            const s = ymdhms(d);
            return (dateOnly ? s.slice(0, 10) : s) + (bare ? '' : utc ? ' UTC' : ' (as stored)');
        },

        // ── nav ─────────────────────────────────────────────────────────

        _fsNavHtml(item, im) {
            if (!im) return item('data-cp-nav="filesystem"', '📁 File system', null, 'Add a disk image first.', false, true);
            const s = this._sumNow(im.id);
            let count = '—';
            if (s && s.ok) {
                const t = s.summary && s.summary.totals;
                if (s.indexStatus === 'building') count = '…';
                else if (t && s.indexStatus !== 'outdated') count = n(t.files + t.folders);
            }
            return item('data-cp-act="view" data-view="fs"', '📁 File system', count, 'Partitions, folders and files, including deleted entries', this.st.view === 'fs', false);
        },

        _marksNavHtml(item, im) {
            if (!im) return '';
            return `<div class="mp-nav-group"><div class="mp-nav-glabel">Your marks</div><div class="mp-nav-hint">Only you mark entries</div>
                ${item('data-cp-act="view" data-view="flagged"', '⚑ Flagged', String(this.m.flagCount(im.id)), 'Entries you flagged', this.st.view === 'flagged', false)}
                ${item('data-cp-act="view" data-view="notes"', '✎ Notes', String(this.m.noteCount(im.id)), 'Entries you wrote a note on', this.st.view === 'notes', false)}
            </div>`;
        },

        _paintView(main, o, tok) {
            this._paintDock(o.image);
            const v = this.st.view;
            if (v === 'fs') return this._paintFs(main, o.image, tok);
            if (v === 'flagged' || v === 'notes') return this._paintMarks(main, o.image, v, tok);
            this.st.view = 'overview';
            this._paintNav();
            return this._paintOverview(main, o, tok);
        },

        // ── module events ──────────────────────────────────────────────

        _onFs(why, d) {
            const im = this._img();
            const mine = im && d.imageId === im.id;
            if (why === 'flags') {
                this._paintNav();
                if (!mine) return;
                if (this.st.view === 'flagged' || this.st.view === 'notes') return this._paintMain();
                if (this.st.view === 'fs') { this._paintList(); this._paintDetail(); }
                if (this.st.view === 'overview') this._fillTiles(im.id);
                return this._fillBrought(im.id);
            }
            if (d.kind === 'export') return;
            if (why === 'fs-progress') {
                if (!mine) return;
                const p = d.p || {};
                if (d.kind === 'index' && p.phase === 'start') this._fsS = null;
                if (p.phase === 'start' || p.phase === 'volume-ready') return this._afterFsChange(im.id, false);
                return this._paintParse(im.id);
            }
            if (why === 'fs-done') {
                this._toastDone(d, im);
                if (!mine) return;
                if (d.kind === 'index' && d.out && d.out.result !== 'already_built') this._fsS = null;
                return this._afterFsChange(im.id, true);
            }
        },

        async _afterFsChange(id, done) {
            await this._sum(id, true);
            if (!this._alive() || id !== this.st.imageId) return;
            this._paintNav();
            if (this.st.view === 'overview') this._fillFsOverview(id, this._paintTok);
            else if (this.st.view === 'fs') {
                const S = this._fsS;
                if (!S || !this._qm('[data-cp-list]') || !this._qm(`[data-cp-parse="${id}"]`) || done) this._paintMain();
                else { this._paintParse(id); this._paintTree(); }
            }
            this._fillBrought(id);
        },

        _toastDone(d, im) {
            const o = d.out || {};
            const lab = im && im.id === d.imageId ? '' : ((this.m.image(d.imageId) || {}).label || 'Disk image') + ': ';
            if (d.kind === 'index') {
                if (o.result === 'ready') return this._toast(lab + 'File list built.', 'success');
                if (o.result === 'already_built') return;
                if (o.result === 'stopped') return this._toast(lab + 'Building the file list was stopped. Partitions already read can be browsed.', 'info');
                if (o.result === 'not_completed') return this._toast(lab + 'The file list did not finish (the reader stopped). Build it again to finish.', 'error');
                return this._toast(lab + 'The file list could not be built: ' + (o.error || 'unknown error'), 'error');
            }
            if (d.kind === 'hash') {
                if (o.result === 'done') return this._toast(`${lab}Hashing finished: ${n(o.files)} file(s) hashed this time.`, 'success');
                if (o.result === 'stopped') return this._toast(lab + 'Hashing was stopped. Files already hashed keep their hashes.', 'info');
                return this._toast(lab + 'Hashing did not finish: ' + (o.error || o.result || 'unknown error'), 'error');
            }
        },

        // ── overview: tiles, parse card, layout ────────────────────────

        async _fillFsOverview(id, tok) {
            const s = await this._sum(id);
            if (tok !== this._paintTok || !this._alive() || this.st.view !== 'overview') return;
            this._fillTiles(id);
            this._paintParse(id);
            const lay = this._qm(`[data-cp-layout="${id}"]`);
            if (lay) lay.innerHTML = this._layoutHtml(s, this.m.image(id));
        },

        _fillTiles(id) {
            const slot = this._qm(`[data-cp-fsov="${id}"]`);
            if (slot) slot.innerHTML = this._tilesHtml(id, this._sumNow(id));
        },

        _tilesHtml(id, s) {
            const sm = s && s.ok && s.summary;
            if (!sm || !sm.totals || s.indexStatus === 'outdated') return '';
            const t = sm.totals, h = sm.hashes || {};
            const building = s.indexStatus === 'building';
            const sofar = building ? 'so far' : '';
            const tile = (val, label, sub, attrs, dim) => `<button class="mp-tile ${dim ? 'is-dim' : ''}" ${attrs}>
                <div class="mp-tile-n">${esc(val)}</div><div class="mp-tile-l">${esc(label)}</div>${sub ? `<div class="mp-tile-s">${esc(sub)}</div>` : ''}</button>`;
            const fsv = 'data-cp-act="view" data-view="fs"';
            const hashed = h.done ? `${n(h.done)}` : 'Not yet';
            return `<div class="mp-tiles">
                ${tile(n(t.files), '📄 Files', sofar || `in ${n((sm.volumes || []).filter(v => v.rootId != null).length)} partition(s)`, fsv)}
                ${tile(n(t.folders), '📁 Folders', sofar, fsv)}
                ${tile(n(t.deleted), '🗑 Deleted entries', sofar || 'marked deleted in the file system', fsv)}
                ${tile(n(t.orphans), '🧩 Orphan entries', 'folder no longer exists', fsv)}
                ${tile(hashed, '#️⃣ Hashed', h.files ? `of ${n(h.files)} files and streams` : '', fsv, !h.done)}
                ${tile(String(this.m.flagCount(id)), '⚑ Flagged by you', `${this.m.noteCount(id)} note(s)`, 'data-cp-act="view" data-view="flagged"', !this.m.flagCount(id))}
            </div>`;
        },

        _paintParse(id) {
            const slot = this._qm(`[data-cp-parse="${id}"]`);
            if (slot) slot.innerHTML = `<div class="mp-card-h">Parse progress</div>${this._parseHtml(id, this._sumNow(id))}`;
        },

        _prow(dot, name, text, extra, acts, bar) {
            return `<div class="cp-prow"><span class="cp-pdot ${dot}"></span>
                <div class="cp-pmain"><div class="cp-pname">${esc(name)}</div><div class="mp-sub">${esc(text)}</div>${bar || ''}${extra ? `<div class="mp-note-s">${esc(extra)}</div>` : ''}</div>
                <div class="cp-pact">${acts || ''}</div></div>`;
        },
        _pbar(done, total) {
            const t = Number(total) || 0;
            return t ? `<progress class="cp-pbar" max="${t}" value="${Math.min(Number(done) || 0, t)}"></progress>` : '';
        },

        _parseHtml(id, s) {
            const js = this.m.fsJobs(id);
            const ix = js.index, hs = js.hash;
            const ok = s && s.ok;
            const st = ok ? s.indexStatus : null;
            const sm = ok ? s.summary : null;
            const vols = (sm && sm.volumes) || [];
            let h = '';
            // file list
            if (ix || st === 'building') {
                const p = (ix && ix.p) || {};
                let txt = 'Starting…', bar = '';
                if (p.phase === 'walk') { txt = `Partition ${p.vol} · reading entries${p.total ? ` · ${n(p.done)} of ${n(p.total)}` : p.done ? ` · ${n(p.done)}` : ''}`; bar = this._pbar(p.done, p.total); }
                else if (p.phase === 'orphans') { txt = `Partition ${p.vol} · looking for deleted entries whose folder is gone${p.total ? ` · ${n(p.done)} of ${n(p.total)}` : ''}`; bar = this._pbar(p.done, p.total); }
                else if (p.phase === 'volume-ready') txt = `Partition ${p.vol} can be browsed · reading the rest`;
                else if (p.phase === 'finish') {
                    const FIN = { free: 'mapping free space', folders: 'reading the folder list', link: 'linking entries to their folders', counts: 'counting folder contents', lists: 'preparing the lists' };
                    txt = (p.step === 'lists' ? 'All partitions' : `Partition ${p.vol}`) + ` · ${FIN[p.step] || 'finishing'}${p.total ? ` · ${n(p.done)} of ${n(p.total)}` : p.done ? ` · ${n(p.done)}` : ''}`;
                    bar = this._pbar(p.done, p.total);
                }
                const ready = vols.filter(v => v.state === 'indexed' && v.rootId != null).length;
                h += this._prow('cp-pdot-run', 'File list', 'Still parsing · ' + txt,
                    ready ? `${ready} partition(s) can be browsed already. Counts grow as the rest is read.` : 'Runs in a separate process; you can keep working. Each partition can be browsed when it is read.',
                    `<button class="mp-btn" data-cp-act="fs-stop" data-kind="index">Stop</button>`, bar);
            } else if (!s) {
                h += this._prow('cp-pdot-none', 'File list', 'Checking…');
            } else if (!ok) {
                h += this._prow('cp-pdot-warn', 'File list', s.error || 'The file list could not be checked.');
            } else if (st === 'ready') {
                const t = sm.totals || {};
                h += this._prow('cp-pdot-ok', 'File list', `Built · ${n(t.entries)} entries in ${vols.filter(v => v.rootId != null).length} partition(s)${sm.meta && sm.meta.finishedAt ? ' · ' + fmtUtc(sm.meta.finishedAt) : ''}`, '',
                    `<button class="mp-btn mp-btn-quiet" data-cp-act="fs-build" data-rebuild="1" ${hs ? 'disabled' : ''}>Build again</button>`);
            } else if (st === 'outdated') {
                h += this._prow('cp-pdot-warn', 'File list', 'Built by an earlier version of VIPER. Build it again to browse with this version.', '',
                    `<button class="mp-btn mp-btn-accent" data-cp-act="fs-build" data-rebuild="1" ${hs ? 'disabled' : ''}>Build again</button>`);
            } else if (st === 'stopped' || st === 'failed' || st === 'not_completed') {
                const why = st === 'stopped' ? 'Stopped before it finished.' : st === 'failed' ? 'The last build did not succeed.' : 'The last build did not finish (VIPER or the reader stopped).';
                const ready = vols.filter(v => v.state === 'indexed' && v.rootId != null).length;
                h += this._prow('cp-pdot-warn', 'File list', why, ready ? `${ready} partition(s) were read and can be browsed.` : '',
                    `<button class="mp-btn mp-btn-accent" data-cp-act="fs-build" data-rebuild="1">Build again</button>`);
            } else {
                h += this._prow('cp-pdot-none', 'File list', 'Not built yet. Reads the partitions, folders and files, including deleted entries.', 'Runs in a separate process; the image is read where it is and never written.',
                    `<button class="mp-btn mp-btn-accent" data-cp-act="fs-build">Build file list</button>`);
            }
            // hashing
            if (hs) {
                const p = hs.p || {};
                const txt = p.clearing ? 'Clearing the earlier hashes' : p.filesTotal ? `${n(p.files)} of ${n(p.filesTotal)} files · ${shortBytes(p.bytes || 0)} of ${shortBytes(p.bytesTotal || 0)}` : 'Starting…';
                h += this._prow('cp-pdot-run', 'File hashes', 'Hashing · ' + txt, 'MD5, SHA-1 and the file signature of every file. You can keep working.',
                    `<button class="mp-btn" data-cp-act="fs-stop" data-kind="hash">Stop</button>`, this._pbar(p.bytes, p.bytesTotal));
            } else if (st === 'ready' && sm) {
                const x = sm.hashes || {};
                if (x.state === 'done') {
                    const parts = [`${n(x.complete)} full content`];
                    if (x.recovered) parts.push(`${n(x.recovered)} from deleted entries`);
                    if (x.partial) parts.push(`${n(x.partial)} part of the content only`);
                    if (x.none) parts.push(`${n(x.none)} no content`);
                    if (x.encrypted) parts.push(`${n(x.encrypted)} encrypted`);
                    if (x.error) parts.push(`${n(x.error)} could not be read`);
                    h += this._prow('cp-pdot-ok', 'File hashes', `${n(x.done)} of ${n(x.files)} files and streams hashed · ${parts.join(' · ')}`,
                        x.mismatches ? `${n(x.mismatches)} file(s) have a file signature that differs from the extension.` : '',
                        `<button class="mp-btn mp-btn-quiet" data-cp-act="fs-hash" data-rebuild="1">Hash again</button>`);
                } else if (x.done) {
                    h += this._prow('cp-pdot-warn', 'File hashes', `${n(x.done)} of ${n(x.files)} files and streams hashed; the rest are not hashed yet.`, '',
                        `<button class="mp-btn mp-btn-accent" data-cp-act="fs-hash">Carry on hashing</button>`);
                } else {
                    h += this._prow('cp-pdot-none', 'File hashes', 'Not hashed yet. Reads every file for MD5, SHA-1 and its file signature.', '',
                        `<button class="mp-btn mp-btn-accent" data-cp-act="fs-hash">Hash files</button>`);
                }
            } else {
                h += this._prow('cp-pdot-none', 'File hashes', 'Hashing can start once the file list is built.');
            }
            if (this._deriveRowHtml) h += this._deriveRowHtml(id, s, js);
            h += this._prow('cp-pdot-none', 'Activity', 'Programs run (UserAssist and Prefetch), recent files (RecentDocs, shortcut files and jump lists), the Recycle Bin, web history, downloads, browser cookies and form data, and USB devices are read with the Windows artifacts. Sign-in events (Windows event logs) are not read in this version; each user\'s last sign-in and sign-in count, as stored, are under Users.');
            return h;
        },

        _layoutHtml(s, im) {
            const head = '<div class="mp-card-h">Disk layout</div>';
            const sm = s && s.ok && s.summary;
            const L = sm && sm.meta && sm.meta.layout;
            if (!L) return head + '<div class="mp-sub">Shown once the file list is built (the partition table is read first).</div>';
            const vols = sm.volumes || [];
            const size = Number(L.mediaSize) || Number(im && im.mediaSizeBytes) || 0;
            const parts = vols.map(v => ({ start: Number(v.startOffset) || 0, len: Number(v.lengthBytes) || 0, v }))
                .concat((L.gaps || []).map(g => ({ start: Number(g.startOffset) || 0, len: Number(g.lengthBytes) || 0, gap: true })))
                .sort((a, b) => a.start - b.start);
            const segCls = (p) => p.gap ? 'cp-dseg-gap' : /ntfs/i.test(p.v.fileSystem || '') ? 'cp-dseg-ntfs' : /fat/i.test(p.v.fileSystem || '') ? 'cp-dseg-fat'
                : p.v.status === 'encrypted' ? 'cp-dseg-enc' : 'cp-dseg-other';
            const segName = (p) => p.gap ? 'Outside the partitions' : `P${p.v.vol} ${p.v.fileSystem || p.v.typeName || ''}`.trim();
            const bar = size ? `<div class="cp-disk">${parts.map(p => {
                const f = Math.max(p.len / size, 0);
                return `<div class="cp-dseg ${segCls(p)}" style="flex:${(f * 1000).toFixed(3)} 1 0" title="${esc(segName(p) + ' · ' + shortBytes(p.len) + ' · starts at byte ' + n(p.start))}">${f > 0.08 ? esc(segName(p)) : ''}</div>`;
            }).join('')}</div>` : '';
            const scheme = L.scheme === 'GPT' ? 'GPT partition table' : L.scheme === 'MBR' ? 'MBR partition table'
                : L.scheme === 'none' ? 'No partition table: the file system starts at the first sector' : 'No partition table VIPER recognizes';
            const rows = parts.map(p => p.gap
                ? `<tr class="cp-row-dim"><td>—</td><td>Space outside the partitions</td><td></td><td class="cp-num">${n(p.start)}</td><td class="cp-num">${esc(shortBytes(p.len))}</td><td></td></tr>`
                : `<tr><td><b>P${esc(p.v.vol)}</b></td><td>${esc(p.v.typeName || '')}${p.v.label ? ` <span class="mp-sub">“${esc(p.v.label)}”</span>` : ''}</td><td>${esc(p.v.fileSystem || '')}</td>
                    <td class="cp-num">${n(p.start)}</td><td class="cp-num">${esc(shortBytes(p.len))}</td>
                    <td>${p.v.status === 'readable' ? esc(VSTATE[p.v.state] || p.v.state || '') : esc(p.v.statusText || VSTATE[p.v.status] || p.v.status || '')}</td></tr>`).join('');
            const probs = [].concat(L.problems || [], ...vols.map(v => (v.problems || []).map(x => `P${v.vol}: ${typeof x === 'string' ? x : (x.message || JSON.stringify(x))}`)));
            return `${head}
                <div class="mp-sub">${esc(scheme)} · ${esc(fmtBytes(size))}${L.sectorSize ? ` · ${esc(L.sectorSize)}-byte sectors` : ''}${L.diskGuid ? ` · disk GUID <span class="mp-mono">${esc(L.diskGuid)}</span>` : ''}</div>
                ${bar}
                <table class="cp-table"><thead><tr><th>#</th><th>Type</th><th>File system</th><th class="cp-num">Starts at byte</th><th class="cp-num">Size</th><th>State</th></tr></thead><tbody>${rows}</tbody></table>
                ${probs.length ? `<details class="mp-how"><summary>Notes from reading the layout (${probs.length})</summary><ul class="cp-list">${probs.map(x => `<li>${esc(typeof x === 'string' ? x : (x.message || JSON.stringify(x)))}</li>`).join('')}</ul></details>` : ''}`;
        },

        // ── Evidence-tab candidates ────────────────────────────────────

        async _fillCands(slot, mode) {
            if (!slot) return;
            let list = [];
            try { list = await this.m.evidenceCandidates(); } catch (_) { list = []; }
            if (!slot.isConnected) return;
            if (!list.length) { slot.innerHTML = ''; return; }
            const attr = mode === 'm' ? 'data-cp-m="use"' : 'data-cp-act="add-from"';
            slot.innerHTML = `<div class="mp-cands">
                <div class="cp-sec">Found on the Evidence tab</div>
                ${list.map(c => `<div class="mp-frow">
                    <div class="mp-grow"><div><b>${esc(c.name)}</b>${c.tag ? ` <span class="mp-sub">· ${esc(c.tag)}</span>` : ''}</div>
                        <div class="mp-sub mp-mono mp-break">${esc(c.path)}</div>
                        ${c.exists ? '' : '<div class="cp-err">Not found at this path now. Connect the drive it is on, then open this page again.</div>'}</div>
                    <button class="mp-btn ${c.exists ? 'mp-btn-accent' : ''}" ${attr} data-v="${esc(c.path)}" ${c.exists ? '' : 'disabled'}>Add this image</button>
                </div>`).join('')}
                <div class="mp-caveat">From the file and folder paths saved on the Evidence tab. Only file names were looked at; no image was opened.</div>
            </div>`;
        },

        // ── dock: brought forward ──────────────────────────────────────

        async _fillBrought(id) {
            const dock = this._q('[data-cp-dock]');
            const slot0 = dock && dock.querySelector(`[data-cp-bf="${id}"]`);
            if (!slot0) return;
            const s = await this._sum(id);
            const slot = dock.querySelector(`[data-cp-bf="${id}"]`);
            if (!slot || !slot.isConnected) return;
            const ins = (t, x, link) => `<div class="mp-ins"><div class="mp-ins-t">${esc(t)}</div><div class="mp-ins-x">${x}</div>${link || ''}</div>`;
            const go = '<button class="mp-link" data-cp-act="view" data-view="fs">Open in File system</button>';
            const out = [];
            const sm = s && s.ok && s.summary;
            if (!sm || s.indexStatus === 'outdated') {
                const building = s && s.ok && s.indexStatus === 'building';
                out.push(ins('File list', esc(building ? 'Being built now. Facts appear here as each partition is read.'
                    : s && s.ok && s.indexStatus === 'outdated' ? 'Built by an earlier version of VIPER; build it again on the Overview.'
                        : 'Not built yet. Build it on the Overview to see partitions, files and deleted entries.')));
            } else {
                const vols = sm.volumes || [];
                const t = sm.totals || {};
                out.push(ins('Partitions', vols.map(v => `<div>P${esc(v.vol)} · ${esc(v.fileSystem || v.typeName || '')} · ${esc(shortBytes(v.lengthBytes))} · ${esc(v.status === 'readable' ? (VSTATE[v.state] || v.state || '') : (v.statusText || v.status || ''))}</div>`).join('') || esc('The image lists no partitions VIPER could read.'), go));
                if (t.deleted) out.push(ins('Deleted entries', esc(`${n(t.deleted)} entries are marked deleted in the file system. Each one shows how much of its content can still be read; what can be read may still have been overwritten.`), go));
                if (t.orphans) out.push(ins('Orphan entries', esc(`${n(t.orphans)} deleted entries whose folder no longer exists are listed under $OrphanFiles (a folder VIPER makes; it is not on the disk).`), go));
                const tb = vols.filter(v => v.info && v.info.timeBasisLabel).map(v => `<div>P${esc(v.vol)} ${esc(v.fileSystem || '')}: ${esc(v.info.timeBasisLabel)}</div>`).join('');
                if (tb) out.push(ins('Times', tb));
                const h = sm.hashes || {};
                if (h.done) out.push(ins('File hashes', esc(`${n(h.done)} of ${n(h.files)} files and streams hashed.${h.mismatches ? ` ${n(h.mismatches)} have a file signature that differs from the extension.` : ''}`)));
                if (this._broughtExt) out.push(...this._broughtExt(id, sm, ins));
            }
            const f = this.m.flagCount(id), nn = this.m.noteCount(id);
            out.push(ins('Your marks', esc(`${f} flagged · ${nn} note(s). Only you flag; VIPER does not.`),
                `<div class="cp-actions"><button class="mp-link" data-cp-act="view" data-view="flagged">Open</button>
                <button class="mp-btn mp-btn-accent" data-cp-act="fs-push" ${f ? '' : 'disabled'}>Push flagged to Evidence</button></div>`));
            slot.innerHTML = out.join('');
        },

        // ── File system view ───────────────────────────────────────────

        async _paintFs(main, d, tok) {
            const id = d.id;
            const S = this._fs(id);
            main.innerHTML = '<div class="mp-pane"><div class="mp-sub">Opening the file list…</div></div>';
            const s = await this._sum(id);
            if (tok !== this._paintTok || !main.isConnected) return;
            const head = `<div class="cp-fshead"><h2>📁 File system</h2>
                <span class="mp-sub">Every partition, including deleted entries. Read-only: nothing is written to the image.</span>
                <div class="mp-spacer"></div><span class="mp-chip cp-prov" title="Where these entries come from">E01 · ${esc(d.label)}</span></div>`;
            const sm = s && s.ok && s.summary;
            const usable = sm && s.indexStatus !== 'outdated' ? (sm.volumes || []).filter(v => v.rootId != null && v.state === 'indexed') : [];
            if (!s || !s.ok) {
                main.innerHTML = `<div class="mp-pane">${head}<div class="cp-errbox">${esc((s && s.error) || 'The file list could not be opened.')}</div></div>`;
                return;
            }
            if (!usable.length) {
                main.innerHTML = `<div class="mp-pane">${head}<div class="mp-card" data-cp-parse="${esc(id)}"></div>
                    <div class="mp-caveat">${s.indexStatus === 'building' ? 'Still parsing. The first partition can be browsed as soon as it is read.' : 'Build the file list to browse this image.'}</div></div>`;
                return this._paintParse(id);
            }
            const js = this.m.fsJobs(id);
            const busy = js.index || js.hash || s.indexStatus === 'building';
            main.innerHTML = `<div class="cp-fs">${head}
                ${busy ? `<div class="mp-card cp-fsbanner" data-cp-parse="${esc(id)}"></div>` : ''}
                <div class="cp-fsbody">
                    <div class="cp-tree" data-cp-tree></div>
                    <div class="cp-fsright${S.sel == null ? ' is-nosel' : ''}">
                        <div class="cp-listbox" data-cp-list></div>
                        <div class="cp-detail" data-cp-detail></div>
                    </div>
                </div></div>`;
            if (busy) this._paintParse(id);
            if (S.folder != null && !S.folderEntry) {
                const r = await this.m.fsFile(id, S.folder);
                if (this._fsS !== S) return;
                S.folderEntry = r && r.ok ? r.result : null;
                if (!S.folderEntry) S.folder = null;
            }
            if (S.folder == null || !S.folderEntry || !usable.some(v => Number(v.vol) === Number(S.folderEntry.vol))) {
                const v = usable[0];
                S.folder = v.rootId; S.folderEntry = this._rootEntry(v); S.rows = []; S.total = 0;
            }
            for (const v of usable) S.byId.set(v.rootId, Object.assign(S.byId.get(v.rootId) || {}, this._rootEntry(v)));
            S.open.add(S.folder);
            if (!S.exports) this.m.exportsOf(id).then(r => { if (this._fsS === S) { S.exports = (r && r.ok && r.exports) || []; this._paintDetail(); } });
            this._paintTree();
            this._loadList(false);
            this._paintDetail();
            if (S.sel != null && !S.entry) this._selectEntry(S.sel);
            this._ensureOpenKids();
        },

        _rootEntry(v) {
            return { id: v.rootId, vol: v.vol, parent: null, name: '', path: '\\', isDir: true, kind: 'root', allocated: true };
        },

        async _ensureOpenKids() {
            const S = this._fsS;
            if (!S) return;
            let changed = false;
            for (const eid of [...S.open]) {
                if (S.kids.has(eid)) continue;
                const r = await this.m.fsTree(S.imageId, eid);
                if (this._fsS !== S) return;
                const rows = (r && r.ok && Array.isArray(r.result)) ? r.result : [];
                S.kids.set(eid, rows);
                for (const k of rows) if (k && k.id != null) S.byId.set(k.id, k);
                changed = true;
            }
            if (changed) this._paintTree();
        },

        _paintTree() {
            const S = this._fsS;
            const slot = this._qm('[data-cp-tree]');
            if (!S || !slot) return;
            const s = this._sumNow(S.imageId);
            const sm = s && s.ok && s.summary;
            const vols = (sm && sm.volumes) || [];
            const im = this.m.image(S.imageId) || {};
            let h = `<div class="cp-tdisk" title="${esc(im.label || '')}">💽 ${esc(im.label || 'Disk image')}</div>`;
            for (const v of vols) {
                const ok = v.rootId != null && v.state === 'indexed';
                const label = `P${v.vol} · ${v.fileSystem || v.typeName || 'partition'}${v.label ? ' “' + v.label + '”' : ''}`;
                if (!ok) {
                    const why = v.status === 'readable' ? (VSTATE[v.state] || v.state) : (v.statusText || v.status || 'not read');
                    h += `<div class="cp-tnode cp-tnode-off" title="${esc(why)}"><span class="cp-tw"></span><span class="cp-tname">🗄 ${esc(label)}</span><span class="cp-badge">${esc(VSTATE[v.state] && v.status === 'readable' ? VSTATE[v.state] : 'not read')}</span></div>`;
                    continue;
                }
                h += this._nodeHtml(S, S.byId.get(v.rootId) || this._rootEntry(v), 0, '🗄 ' + label);
            }
            slot.innerHTML = h;
        },

        _nodeHtml(S, e, depth, label) {
            if (e && e.more) {
                // The tree lists the first folders only; the folder's own list pages through all of them.
                return `<div class="cp-tnode cp-tmore" style="padding-left:${depth * 14 + 2}px"><span class="cp-tw"></span><button class="cp-tname" data-cp-act="fs-open" data-id="${Number(e.parent)}" title="Open the folder to list every sub-folder">${esc(`${n(e.total - e.shown)} more folders — open the folder to list them`)}</button></div>`;
            }
            const open = S.open.has(e.id);
            const kids = S.kids.get(e.id);
            const leaf = (kids && !kids.length) || (e.kind !== 'root' && e.childCount === 0);
            const tw = leaf ? '<span class="cp-tw"></span>' : `<button class="cp-tw" data-cp-act="fs-tw" data-id="${e.id}" title="${open ? 'Close' : 'Open'}">${open ? '▾' : '▸'}</button>`;
            const icon = e.kind === 'orphans' ? '🧩' : e.kind === 'unalloc' ? '▦' : e.allocated === false ? '🗑' : '📁';
            let badges = '';
            if (e.deletedCount) badges += `<span class="cp-badge cp-badge-del" title="${esc(e.deletedCount + ' deleted entries directly in this folder')}">${n(e.deletedCount)} del</span>`;
            if (e.kind === 'orphans' && e.childCount) badges += `<span class="cp-badge" title="Deleted entries whose folder no longer exists">${n(e.childCount)}</span>`;
            const cls = [e.isVirtual ? 'cp-tnode-virt' : '', e.allocated === false ? 'cp-tnode-del' : '', S.folder === e.id ? 'is-sel' : ''].join(' ');
            const title = e.isVirtual ? 'Made by VIPER to list entries; not a folder on the disk' : (e.path || '');
            let h = `<div class="cp-tnode ${cls}" style="padding-left:${depth * 14 + 2}px">${tw}<button class="cp-tname" data-cp-act="fs-open" data-id="${e.id}" title="${esc(title)}">${icon} ${esc(label || e.name || '(no name)')}</button>${badges}</div>`;
            if (open && kids) for (const k of kids) h += this._nodeHtml(S, k, depth + 1);
            return h;
        },

        async _openFolder(eid, entry) {
            const S = this._fsS;
            if (!S) return;
            const k = Number(eid);
            let e = entry || S.byId.get(k) || S.rows.find(x => x.id === k);
            if (!e) {
                const r = await this.m.fsFile(S.imageId, k);
                if (this._fsS !== S) return;
                if (!r || !r.ok) return this._toast((r && r.error) || 'The folder could not be opened.', 'error');
                e = r.result;
            }
            S.byId.set(k, Object.assign(S.byId.get(k) || {}, e));
            S.folder = k; S.folderEntry = S.byId.get(k); S.rows = []; S.total = 0;
            if (S.folderEntry.parent != null) S.open.add(S.folderEntry.parent);
            S.open.add(k);
            this._paintTree();
            this._loadList(false);
            this._ensureOpenKids();
        },

        async _loadList(append) {
            const S = this._fsS;
            if (!S || S.folder == null) return;
            const tok = ++S.listTok;
            if (!append) { S.rows = []; this._paintList(true); }
            const r = await this.m.fsList(S.imageId, S.folder, { offset: append ? S.rows.length : 0, limit: PAGE, sort: S.sort, desc: S.desc, showDeleted: S.showDeleted, hideNsrl: S.hideNsrl });
            if (this._fsS !== S || tok !== S.listTok) return;
            if (!r || !r.ok) { S.listErr = (r && r.error) || 'The folder could not be listed.'; }
            else {
                S.listErr = null;
                S.total = r.result.total;
                S.hiddenNsrl = Number(r.result.hiddenNsrl) || 0;
                S.rows = append ? S.rows.concat(r.result.rows) : r.result.rows;
            }
            this._paintList();
        },

        _chips(e, fat) {
            const c = [];
            const chip = (cls, label, title) => `<span class="cp-chip ${cls}" title="${esc(title)}">${esc(label)}</span>`;
            if (e.allocated === false && !e.isVirtual) c.push(chip('cp-chip-del', 'Deleted', fat ? 'The directory entry is marked deleted (first byte E5h).' : 'The MFT entry is marked not in use.'));
            if (e.parentDeleted) c.push(chip('cp-chip-del', 'In a deleted folder', 'The folder that holds this entry is marked deleted.'));
            if (e.orphan) c.push(chip('cp-chip-warn', 'Orphan', 'Its folder no longer exists; listed under $OrphanFiles.'));
            if (e.kind === 'index-slack') c.push(chip('cp-chip-warn', 'Name from index slack', 'Read from leftover space in the folder\'s $I30 index. Only what the index entry kept (name, size, times) is known.'));
            if (e.kind === 'volume-label') c.push(chip('cp-chip-info', 'Volume label entry', 'A FAT directory entry that holds the volume label, not a file.'));
            if (e.isVirtual) c.push(chip('cp-chip-virt', 'Made by VIPER', 'Not on the disk. VIPER lists it to show entries or space that have no folder of their own.'));
            if (e.isStream) c.push(chip('cp-chip-info', 'ADS', 'An alternate data stream of a file.'));
            if (e.hasStreams) c.push(chip('cp-chip-info', 'Has streams', 'This file has alternate data streams (see its details).'));
            if (e.encrypted) c.push(chip('cp-chip-warn', 'Encrypted', 'Encrypted by the file system (EFS).'));
            if (e.sigMatch === false) c.push(chip('cp-chip-warn', 'Signature differs', `The first bytes look like ${e.sig || 'another type'}, which differs from the extension.`));
            const hits = Array.isArray(e.hits) ? e.hits.length : Number(e.hits) || 0;
            if (hits) c.push(chip('cp-chip-hit', 'Hash match result', `Its hash is in ${hits} hash set(s) you imported. A computed comparison for your review, not a determination.`));
            if (e.nsrl && (!Array.isArray(e.nsrl) || e.nsrl.length)) c.push(chip('cp-chip-nsrl', 'NSRL', 'known software file (NSRL)'));
            return c.join('');
        },

        _paintList(loading) {
            const S = this._fsS;
            const slot = this._qm('[data-cp-list]');
            if (!S || !slot) return;
            const fe = S.folderEntry || {};
            const id = S.imageId;
            const utc = this._isUtc(id, fe.vol), fat = this._isFat(id, fe.vol);
            const basisTag = utc ? ' ($SI, UTC)' : ' (as stored)';
            const th = (k, l, cls) => `<th class="cp-sort ${cls || ''}" data-cp-act="fs-sort" data-k="${k}" title="Sort">${esc(l)}${S.sort === k ? (S.desc ? ' ▾' : ' ▴') : ''}</th>`;
            const rows = S.rows.map(e => {
                const flagged = this.m.isFlagged(id, e.id), note = this.m.noteOf(id, e.id);
                const icon = e.isDir ? (e.kind === 'orphans' ? '🧩' : e.kind === 'unalloc' ? '▦' : '📁') : e.isStream ? '↳' : e.kind === 'unalloc-chunk' ? '▦' : '📄';
                const nm = esc(e.name || '(no name)');
                const cls = [e.allocated === false && !e.isVirtual ? 'cp-row-del' : '', e.isVirtual ? 'cp-row-virt' : '', S.sel === e.id ? 'is-sel' : ''].join(' ');
                return `<tr class="cp-row ${cls}" data-cp-act="fs-sel" data-id="${e.id}">
                    <td class="cp-name">${icon} ${e.isDir ? `<button class="mp-link" data-cp-act="fs-into" data-id="${e.id}">${nm}</button>` : nm} ${this._chips(e, fat)}</td>
                    <td class="cp-num">${e.isDir ? '' : n(e.size)}</td>
                    <td class="cp-time">${esc(this._t(e.modified, utc, false, true))}</td>
                    <td class="cp-time">${esc(this._t(e.created, utc, false, true))}</td>
                    <td class="cp-num mp-mono">${esc(e.entryRef == null ? '' : e.entryRef)}</td>
                    <td class="cp-acts"><button class="cp-ib ${flagged ? 'is-on' : ''}" data-cp-act="fs-flag" data-id="${e.id}" title="${flagged ? 'Remove your flag' : 'Flag this entry (your mark)'}">⚑</button><button class="cp-ib ${note ? 'is-on' : ''}" data-cp-act="fs-note" data-id="${e.id}" title="${note ? esc('Your note: ' + note) : 'Write a note'}">✎</button></td>
                </tr>`;
            }).join('');
            const crumb = `P${fe.vol == null ? '?' : fe.vol} ${fe.path || '\\'}`;
            let body;
            if (S.listErr) body = `<div class="cp-errbox">${esc(S.listErr)}</div>`;
            else if (loading && !S.rows.length) body = '<div class="mp-sub cp-pad">Reading the folder…</div>';
            else if (!S.rows.length) body = `<div class="mp-sub cp-pad">The file system lists no entries in this folder${S.showDeleted ? '' : ' (deleted entries are hidden)'}${S.hideNsrl && S.hiddenNsrl ? ` (${n(S.hiddenNsrl)} known software file(s) (NSRL) hidden)` : ''}.</div>`;
            else body = `<table class="cp-table cp-ltable"><thead><tr>${th('name', 'Name')}${th('size', 'Size (bytes)', 'cp-num')}${th('modified', 'Modified' + basisTag)}${th('created', 'Created' + basisTag)}${th('entry', fat ? 'Dir entry' : 'MFT #', 'cp-num')}<th></th></tr></thead><tbody>${rows}</tbody></table>`;
            const more = S.rows.length < S.total ? `<button class="mp-btn" data-cp-act="fs-more">Show ${n(Math.min(PAGE, S.total - S.rows.length))} more</button>` : '';
            const foot = `${n(S.rows.length)} of ${n(S.total)} entries shown.${S.hideNsrl && S.hiddenNsrl ? ` ${n(S.hiddenNsrl)} known software file(s) (NSRL) hidden.` : ''} ${utc ? 'Times are $STANDARD_INFORMATION times, in UTC.' : 'Times are as FAT stored them: the clock of the computer that wrote them, with no time zone.'} ${fat
                ? '"Deleted" = the directory entry is marked deleted (first byte E5h); the first letter of a deleted short name is not kept and is shown as "_".'
                : '"Deleted" = the MFT entry is marked not in use.'}`;
            const sNow = this._sumNow(id);
            const mNsrl = Number(sNow && sNow.ok && sNow.summary && sNow.summary.media && sNow.summary.media.nsrl) || 0;
            const nsrlBox = S.hiddenNsrl || !S.hideNsrl || mNsrl
                ? `<label class="cp-check cp-check-inline" title="Files whose hash is in the NSRL you imported (known software files)"><input type="checkbox" data-cp-fsnsrl ${S.hideNsrl ? 'checked' : ''}> Hide known software (NSRL)${S.hideNsrl ? ` · ${n(S.hiddenNsrl)} hidden here` : ''}</label>` : '';
            slot.innerHTML = `<div class="cp-crumb">
                    <button class="mp-btn mp-btn-quiet" data-cp-act="fs-up" ${fe.parent == null ? 'disabled' : ''} title="Up one folder">↑ Up</button>
                    <span class="mp-mono mp-break cp-grow">${esc(crumb)}</span>
                    ${nsrlBox}
                    <label class="cp-check cp-check-inline"><input type="checkbox" data-cp-fsdel ${S.showDeleted ? 'checked' : ''}> Show deleted</label>
                </div>
                ${fe.dirNote ? `<div class="mp-caveat cp-pad">${esc(fe.dirNote)}</div>` : ''}
                <div class="cp-lscroll">${body}${more ? `<div class="cp-more">${more}</div>` : ''}</div>
                <div class="cp-lfoot">${esc(foot)}</div>`;
        },

        // ── detail ──────────────────────────────────────────────────────

        async _selectEntry(eid) {
            const S = this._fsS;
            if (!S) return;
            const k = Number(eid);
            if (S.sel !== k) { S.hexOff = 0; }
            S.sel = k; S.entry = null; S.entryErr = null;
            this._paintList();
            this._paintDetail();
            const r = await this.m.fsFile(S.imageId, k);
            if (this._fsS !== S || S.sel !== k) return;
            if (!r || !r.ok) S.entryErr = (r && r.error) || 'This entry could not be read from the index.';
            else S.entry = r.result;
            this._paintDetail();
        },

        _paintDetail() {
            const S = this._fsS;
            const slot = this._qm('[data-cp-detail]');
            if (!S || !slot) return;
            const right = this._qm('.cp-fsright');
            if (right && right.classList) right.classList.toggle('is-nosel', S.sel == null);
            if (S.sel == null) { slot.innerHTML = '<div class="mp-sub cp-pad">Choose an entry to see its details, content and where it came from.</div>'; return; }
            if (S.entryErr) { slot.innerHTML = `<div class="cp-errbox">${esc(S.entryErr)}</div>`; return; }
            const e = S.entry;
            if (!e) { slot.innerHTML = '<div class="mp-sub cp-pad">Reading…</div>'; return; }
            const id = S.imageId;
            const utc = this._isUtc(id, e.vol), fat = this._isFat(id, e.vol);
            const flagged = this.m.isFlagged(id, e.id), note = this.m.noteOf(id, e.id);
            const sig = e.sigMatch === true ? `<span class="cp-chip cp-chip-ok" title="File signature">${esc(e.sig || 'signature')} · matches the extension</span>`
                : e.sigMatch === false ? `<span class="cp-chip cp-chip-warn" title="File signature">${esc(e.sig || 'signature')} · differs from the extension</span>`
                    : e.sig ? `<span class="cp-chip cp-chip-info" title="Compared only for files whose full content was hashed">${esc(e.sig)} · not compared</span>` : '';
            const exps = (S.exports || []).filter(x => Number(x.entryId) === e.id && (!x.sourcePath || x.sourcePath === e.path));
            const noContent = e.isDir || e.readable === 'none' || e.readable === 'encrypted';
            const rows = [
                ['Full path', `P${e.vol} ${e.path || ''}`, 'mono'],
                ['State', e.isVirtual ? 'Made by VIPER (not on the disk)' : e.allocated === false ? (fat ? 'Deleted (directory entry marked deleted)' : 'Deleted (MFT entry marked not in use)') : 'In use'],
                ['Size', e.isDir ? '' : fmtBytes(e.size)],
                ...this._timeRows(e, utc, fat),
                [fat ? 'Directory entry' : 'MFT entry', e.entryRef == null ? '' : String(e.entryRef) + (e.seq != null ? ` (sequence ${e.seq})` : ''), 'mono'],
                ['MD5', e.md5 || '', 'mono'], ['SHA-1', e.sha1 || '', 'mono'],
                ['Hash', e.isDir ? '' : (HASH_STATE[e.hashState] || 'Not hashed yet')],
                ['Content', e.isDir ? (e.dirNote || '') : (e.note || READABLE[e.readable] || '')],
            ];
            if (e.shortName && e.shortName !== e.name) rows.push(['Short name (8.3)', e.shortName, 'mono']);
            if ((e.streamList || []).length) rows.push(['Streams', e.streamList.map(x => `<div><span class="mp-mono">${esc(x.name)}</span> · ${esc(n(x.size))} bytes <button class="mp-link" data-cp-act="fs-sel" data-id="${x.id}">open stream</button></div>`).join(''), 'html']);
            if (note) rows.push(['Your note', note]);
            if (this._detailRowsExt) rows.push(...this._detailRowsExt(e));
            if (exps.length) rows.push(['Exported copies', exps.map(x => `<div class="mp-break"><span class="mp-mono">${esc(x.destination)}</span> <span class="mp-sub">${esc(fmtUtc(x.exportedAt))} · SHA-256 <span class="mp-mono">${esc(x.sha256 || '')}</span></span>
                <span class="mp-pathacts"><button class="mp-link" data-cp-act="reveal" data-v="${esc(x.destination)}">Show in folder</button></span></div>`).join(''), 'html']);
            const tab = (k, l) => `<button class="${S.tab === k ? 'is-on' : ''}" data-cp-act="fs-tab" data-tab="${k}">${l}</button>`;
            slot.innerHTML = `
                <div class="cp-dhead">
                    <div class="cp-dname">${e.isDir ? '📁' : '📄'} <b class="mp-break">${esc(e.name || '(no name)')}</b> ${this._chips(e, fat)} ${sig}</div>
                    <span class="mp-chip cp-prov" title="Where this came from: image · partition · path">E01 P${esc(e.vol)} ${esc(e.path || '')}</span>
                </div>
                ${this._kv(rows)}
                ${e.allocated === false && !e.isVirtual && !e.isDir ? '<div class="mp-caveat">Deleted entry. Content is read from where the entry says it was; it may still have been overwritten.</div>' : ''}
                <div class="cp-actions">
                    ${this._vBtnHtml ? this._vBtnHtml(e, 'mp-btn mp-btn-accent') : ''}
                    <button class="mp-btn ${this._vBtnHtml && this._vBtnHtml(e) ? '' : 'mp-btn-accent'}" data-cp-act="fs-export" data-id="${e.id}" ${noContent ? 'disabled' : ''} title="${noContent ? 'No content to copy' : 'Copy the content into this case\'s Computer Parser export folder; the copy is hashed and logged'}">Export copy (logged)</button>
                    <button class="mp-btn ${flagged ? 'is-on' : ''}" data-cp-act="fs-flag" data-id="${e.id}">⚑ ${flagged ? 'Flagged by you' : 'Flag'}</button>
                    <button class="mp-btn" data-cp-act="fs-note" data-id="${e.id}">✎ ${note ? 'Edit note' : 'Note'}</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="copy" data-v="${esc(`P${e.vol} ${e.path || ''}`)}">Copy path</button>
                </div>
                <div class="mp-seg cp-tabs">${tab('hex', 'Hex')}${tab('text', 'Text')}${tab('zip', 'Contents')}${tab('meta', 'Metadata')}</div>
                <div class="cp-tabbody" data-cp-tabbody></div>`;
            this._loadTab();
        },

        _timeRows(e, utc, fat) {
            const rt = e.rawTimes || {};
            const si = rt.si || {}, fn = rt.fn || null;
            const pick = (o, k, fb) => (o && o[k] && o[k].ms != null ? o[k].ms : fb);
            if (fat || !utc) {
                return [
                    ['Modified', this._t(pick(si, 'modified', e.modified), false)],
                    ['Accessed (date only)', this._t(pick(si, 'accessed', e.accessed), false, true)],
                    ['Created', this._t(pick(si, 'created', e.created), false)],
                ];
            }
            const rows = [
                ['Modified ($SI)', this._t(pick(si, 'modified', e.modified), true)],
                ['Accessed ($SI)', this._t(pick(si, 'accessed', e.accessed), true)],
                ['Entry changed ($SI)', this._t(pick(si, 'changed', e.changed), true)],
                ['Created ($SI)', this._t(pick(si, 'created', e.created), true)],
            ];
            if (fn) rows.push(['Created ($FN)', this._t(pick(fn, 'created', null), true)], ['Modified ($FN)', this._t(pick(fn, 'modified', null), true)]);
            return rows;
        },

        async _loadTab() {
            const S = this._fsS;
            const e = S && S.entry;
            if (!e) return;
            const tok = ++S.tabTok;
            const id = S.imageId;
            const set = (h) => {
                if (this._fsS !== S || S.tabTok !== tok) return;
                const det = this._qm('[data-cp-detail]');
                const el = det && det.querySelector('[data-cp-tabbody]');
                if (el) el.innerHTML = h;
            };
            if (S.tab === 'meta') return set(this._metaHtml(e));
            if (e.isDir) return set('<div class="mp-sub">A folder has no content of its own. Open it to see what it lists.</div>');
            if (!e.size) return set('<div class="mp-sub">The file system records a size of 0 bytes for this entry.</div>');
            if (e.readable === 'none' || e.readable === 'encrypted') return set(`<div class="mp-sub">${esc(e.note || READABLE[e.readable])}</div>`);
            set('<div class="mp-sub">Reading…</div>');
            try {
                if (S.tab === 'hex') {
                    const off = Math.max(0, Math.min(S.hexOff, Math.max(0, e.size - 1)));
                    const r = await this.m.fsRead(id, e.id, off, HEX_PAGE);
                    if (!r || !r.ok) return set(`<div class="cp-errbox">${esc((r && r.error) || 'The content could not be read.')}</div>`);
                    const b = toU8(r.result.bytes);
                    return set(`<div class="cp-hexbar">
                            <button class="mp-btn" data-cp-act="fs-hexprev" ${off > 0 ? '' : 'disabled'}>◀ Previous</button>
                            <span class="mp-sub">Bytes ${n(off)}–${n(off + b.length - (b.length ? 1 : 0))} of ${n(e.size)}</span>
                            <button class="mp-btn" data-cp-act="fs-hexnext" ${off + b.length < e.size ? '' : 'disabled'}>Next ▶</button>
                        </div><pre class="cp-hex">${esc(hexDump(b, off))}</pre>`);
                }
                if (S.tab === 'text') {
                    const r = await this.m.fsRead(id, e.id, 0, TEXT_MAX);
                    if (!r || !r.ok) return set(`<div class="cp-errbox">${esc((r && r.error) || 'The content could not be read.')}</div>`);
                    const d = decodeText(toU8(r.result.bytes));
                    return set(`<div class="mp-caveat">${e.size > TEXT_MAX ? `First ${n(TEXT_MAX)} bytes of ${n(e.size)}` : 'All of it'}, read as ${esc(d.enc)}. Bytes that are not text show as · or �.</div><pre class="cp-text">${esc(d.text)}</pre>`);
                }
                if (S.tab === 'zip') return set(this._zipHtml(await this._zipList(id, e)));
            } catch (err) {
                return set(`<div class="cp-errbox">${esc(String((err && err.message) || err))}</div>`);
            }
        },

        async _zipList(id, e) {
            const tailLen = Math.min(e.size, 65557);
            const t = await this.m.fsRead(id, e.id, e.size - tailLen, tailLen);
            if (!t || !t.ok) return { error: (t && t.error) || 'The content could not be read.' };
            const eo = ZIP.findEocd(toU8(t.result.bytes));
            if (!eo) return { notZip: true };
            let cdSize = eo.cdSize, cdOffset = eo.cdOffset, total = eo.entries;
            if (eo.zip64) {
                if (eo.z64Offset == null) return { error: 'This is a ZIP64 file and its directory record was not found at the end of the content.' };
                const z = await this.m.fsRead(id, e.id, eo.z64Offset, 56);
                const zr = z && z.ok ? ZIP.parseZip64Eocd(toU8(z.result.bytes)) : null;
                if (!zr) return { error: 'This is a ZIP64 file and its directory record could not be read.' };
                cdSize = zr.cdSize; cdOffset = zr.cdOffset; total = zr.entries;
            }
            if (cdOffset + cdSize > e.size) return { error: 'The zip directory points past the end of the content (the content may be cut short or overwritten, or data was added in front of the zip).' };
            if (cdSize > READ_MAX) return { error: `The zip directory is ${shortBytes(cdSize)}; VIPER lists directories up to 4 MB.` };
            const c = await this.m.fsRead(id, e.id, cdOffset, cdSize);
            if (!c || !c.ok) return { error: (c && c.error) || 'The zip directory could not be read.' };
            const p = ZIP.parseCentral(toU8(c.result.bytes), ZIP_MAX_ROWS);
            return { entries: p.entries, cut: p.cut, total, zip64: eo.zip64 };
        },

        _zipHtml(z) {
            if (z.error) return `<div class="cp-errbox">${esc(z.error)}</div>`;
            if (z.notZip) return '<div class="mp-sub">Contents are listed for zip-based files (zip, docx, xlsx, pptx, jar, apk …). No zip directory was found at the end of this content.</div>';
            const rows = z.entries.map(x => `<tr><td class="mp-break">${x.isDir ? '📁' : '📄'} ${esc(x.name)}${x.encrypted ? ' <span class="cp-chip cp-chip-warn">Encrypted</span>' : ''}</td>
                <td class="cp-num">${x.isDir ? '' : n(x.size)}</td><td class="cp-num">${x.isDir ? '' : n(x.csize)}</td><td class="cp-time">${esc(x.modified)}</td><td>${esc(ZIP_METHOD[x.method] || 'method ' + x.method)}</td></tr>`).join('');
            return `<div class="mp-caveat">${n(z.entries.length)} of ${n(z.total)} item(s) listed from the zip's own directory${z.zip64 ? ' (ZIP64)' : ''}${z.cut ? '; the listing stops where the directory could not be read further' : ''}. Nothing inside was opened or extracted. Times are as the zip stored them (no time zone).</div>
                <table class="cp-table cp-zip"><thead><tr><th>Name (as stored)</th><th class="cp-num">Size</th><th class="cp-num">Packed</th><th>Modified (as stored)</th><th>Method</th></tr></thead><tbody>${rows}</tbody></table>`;
        },

        _metaHtml(e) {
            const rt = e.rawTimes || {};
            const tr = [];
            for (const [src, lab] of [['si', e.vol != null && this._isUtc(this._fsS.imageId, e.vol) ? '$STANDARD_INFORMATION' : 'Directory entry'], ['fn', '$FILE_NAME']]) {
                const o = rt[src];
                if (!o) continue;
                for (const k of Object.keys(o)) {
                    const v = o[k] || {};
                    tr.push(`<tr><td>${esc(lab)}</td><td>${esc(k)}</td><td class="mp-mono mp-break">${esc(v.raw == null ? '' : typeof v.raw === 'object' ? JSON.stringify(v.raw) : v.raw)}</td><td>${esc(v.ms == null ? '' : ymdhms(new Date(v.ms)))}</td></tr>`);
                }
            }
            const attrs = e.attrs == null ? '' : `0x${Number(e.attrs).toString(16).padStart(4, '0')}${ATTR_BITS.filter(([b]) => Number(e.attrs) & b).length ? ' · ' + ATTR_BITS.filter(([b]) => Number(e.attrs) & b).map(x => x[1]).join(', ') : ''}`;
            const yes = (v) => (v ? 'yes' : 'no');
            return `${this._kv([
                ['Attributes (as stored)', attrs, 'mono'],
                ['Entry reference', e.entryRef == null ? '' : String(e.entryRef), 'mono'],
                ['Sequence', e.seq == null ? '' : String(e.seq)],
                ['Hard link of', e.linkOf == null ? '' : String(e.linkOf), 'mono'],
                ['Kind', e.kind || 'file system entry'],
                ['In use', yes(e.allocated)], ['Orphan', yes(e.orphan)], ['In a deleted folder', yes(e.parentDeleted)],
                ['Compressed / encrypted / sparse', `${yes(e.compressed)} / ${yes(e.encrypted)} / ${yes(e.sparse)}`],
                ['Content readable', e.readable || ''],
                ['Index key', e.key == null ? '' : String(e.key), 'mono'],
                ['Index id', String(e.id)],
            ])}
            ${tr.length ? `<div class="cp-sec">Times as stored</div><table class="cp-table"><thead><tr><th>Source</th><th>Time</th><th>Raw value</th><th>Read as</th></tr></thead><tbody>${tr.join('')}</tbody></table>
                <div class="mp-caveat">"Read as" is the stored value turned into a date and time with no zone change. ${this._isUtc(this._fsS.imageId, e.vol) ? 'NTFS stores UTC.' : 'FAT stores the clock of the computer that wrote it, with no time zone.'}</div>` : '<div class="mp-sub">No raw times are stored for this entry.</div>'}`;
        },

        // ── marks (flags + notes) ──────────────────────────────────────

        async _paintMarks(main, d, which, tok) {
            const id = d.id;
            await this._sum(id);
            if (tok !== this._paintTok || !main.isConnected) return;
            const flaggedView = which === 'flagged';
            const items = flaggedView ? this.m.flaggedItems(id).map(x => Object.assign({}, x, { noteText: x.gone ? this.m.markNote(id, x.markKey) : this.m.noteOf(id, x.id) })) : this.m.notedItems(id);
            const rows = items.map(x => {
                const utc = this._isUtc(id, x.vol);
                const fl = x.gone ? this.m.isMarkFlagged(id, x.markKey) : this.m.isFlagged(id, x.id);
                const ref = x.gone ? `data-mk="${esc(x.markKey)}"` : `data-id="${esc(x.id)}"`;
                return `<tr>
                    <td><span class="mp-mono mp-break">P${esc(x.vol == null ? '?' : x.vol)} ${esc(x.path || x.name || '')}</span> ${x.gone ? '<span class="cp-chip cp-chip-gone" title="The file list was built again and no longer lists this entry (same partition and key). Shown as listed when you marked it.">Not in the current file list</span> ' : ''}${this._chips(x, this._isFat(id, x.vol))}</td>
                    <td class="cp-num">${x.isDir ? '' : esc(x.size == null ? '' : n(x.size))}</td>
                    <td class="cp-time">${esc(this._t(x.modified, utc))}</td>
                    <td class="mp-break">${x.noteText ? esc(x.noteText) : '<span class="mp-novalue">no note</span>'}</td>
                    <td class="cp-acts">${x.gone ? '' : `<button class="mp-link" data-cp-act="fs-goto" data-id="${esc(x.id)}" data-parent="${esc(x.parent == null ? '' : x.parent)}">Show in File system</button>`}
                        <button class="cp-ib ${fl ? 'is-on' : ''}" data-cp-act="fs-flag" ${ref} title="${fl ? 'Remove your flag' : 'Flag'}">⚑</button>
                        <button class="cp-ib ${x.noteText ? 'is-on' : ''}" data-cp-act="fs-note" ${ref} title="Note">✎</button></td></tr>`;
            }).join('');
            const total = flaggedView ? this.m.flagCount(id) : this.m.noteCount(id);
            main.innerHTML = `<div class="mp-pane">
                <div class="mp-ov-head"><h2>${flaggedView ? '⚑ Flagged by you' : '✎ Your notes'}</h2><span class="mp-sub">${total} entr${total === 1 ? 'y' : 'ies'}</span><div class="mp-spacer"></div>
                    ${flaggedView ? `<button class="mp-btn mp-btn-accent" data-cp-act="fs-push" ${total ? '' : 'disabled'}>Push flagged to Evidence</button>` : ''}</div>
                ${items.length ? `${total > items.length ? '<div class="cp-sec">Files and folders</div>' : ''}<table class="cp-table cp-ltable"><thead><tr><th>Partition + path</th><th class="cp-num">Size (bytes)</th><th>Modified</th><th>Your note</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
                    : total ? '' : `<div class="mp-sub">${flaggedView ? 'You have not flagged any entry in this image. Use ⚑ in the File system to flag one.' : 'You have not written a note on any entry in this image. Use ✎ in the File system.'}</div>`}
                <div data-cp-artmarks></div>
                <div class="mp-caveat">VIPER does not flag anything; these are your own marks, kept with this case on this computer. Details are as listed when you marked each entry.${flaggedView ? ' Pushing makes a report on the Evidence tab with each entry\'s path, times, hashes, your note and any exported copy; it reads each entry again from the file list first.' : ''}</div>
            </div>`;
            if (this._fillArtMarks) this._fillArtMarks(id, which, tok);
        },

        _entryFor(eid) {
            const id = this.st.imageId;
            const k = Number(eid);
            const S = this._fsS && this._fsS.imageId === id ? this._fsS : null;
            if (S) {
                if (S.entry && S.entry.id === k) return S.entry;
                const r = S.rows.find(x => x.id === k) || S.byId.get(k);
                if (r) return r;
            }
            return this.m.flaggedItems(id).concat(this.m.notedItems(id)).find(x => !x.gone && Number(x.id) === k) || null;
        },

        /** opts (artifact records): { cur, label, save(text) }. */
        _openNote(entry, opts) {
            const id = this.st.imageId;
            if (!id || !entry) return;
            const o = opts || null;
            this._closeModal();
            const cur = o ? o.cur || '' : this.m.noteOf(id, entry.id);
            const ov = document.createElement('div');
            ov.className = 'mp-modal';
            ov.setAttribute('data-cp-modal', '');
            ov.innerHTML = `<div class="mp-modal-card glass-card cp-notecard" role="dialog" aria-label="Your note">
                <div class="mp-modal-h"><h3>✎ Your note</h3><button class="mp-x" data-cp-n="cancel" title="Close (Esc)">×</button></div>
                <div class="mp-sub mp-mono mp-break">${o ? esc(o.label || '') : `P${esc(entry.vol)} ${esc(entry.path || entry.name || '')}`}</div>
                <textarea class="cp-input cp-note-ta" data-cp-notetext maxlength="4000" rows="6">${esc(cur)}</textarea>
                <div class="mp-caveat">Your own words, kept with this case on this computer. Notes on flagged entries go into the report when you push flagged entries to Evidence.</div>
                <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-n="save">Save note</button>
                    ${cur ? '<button class="mp-btn" data-cp-n="del">Delete note</button>' : ''}
                    <button class="mp-btn mp-btn-quiet" data-cp-n="cancel">Cancel</button></div>
            </div>`;
            document.body.appendChild(ov);
            this._modal = ov;
            ov.addEventListener('click', (ev) => {
                if (ev.target === ov) return this._closeModal();
                const b = ev.target.closest && ev.target.closest('[data-cp-n]');
                if (!b) return;
                const w = b.getAttribute('data-cp-n');
                if (w === 'cancel') return this._closeModal();
                const ta = ov.querySelector('[data-cp-notetext]');
                const text = w === 'del' ? '' : (ta ? ta.value : '');
                this._closeModal();
                if (o && o.save) o.save(text); else this.m.setNote(id, entry, text);
            });
            const ta = ov.querySelector('[data-cp-notetext]');
            if (ta && ta.focus) setTimeout(() => { try { ta.focus(); } catch (_) {} }, 0);
        },

        // ── clicks ──────────────────────────────────────────────────────

        async _onClickExt(b, act, im, e) {
            const S = this._fsS && im && this._fsS.imageId === im.id ? this._fsS : null;
            const idOf = () => Number(b.getAttribute('data-id'));
            switch (act) {
                case 'add-from': return this.openAdd(b.getAttribute('data-v') || '');
                case 'fs-build': {
                    if (!im) return;
                    const rebuild = !!b.getAttribute('data-rebuild');
                    if (rebuild && typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm('Build the file list again?<br><br>The current list is replaced. Hashes are worked out again afterwards. Your flags and notes are kept; when you push, each one is checked against its path.', { okText: 'Build again' });
                        if (!ok) return;
                    }
                    b.disabled = true;
                    const r = await this.m.indexStart(im.id, { rebuild });
                    if (!r || (!r.ok && r.code !== 'BUSY')) { this._toast((r && r.error) || 'The file list could not be started.', 'error'); b.disabled = false; }
                    return;
                }
                case 'fs-hash': {
                    if (!im) return;
                    const rebuild = !!b.getAttribute('data-rebuild');
                    if (rebuild && typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm('Hash every file again?<br><br>This reads every file in the image again and replaces the hashes in the file list.', { okText: 'Hash again' });
                        if (!ok) return;
                    }
                    b.disabled = true;
                    const r = await this.m.hashStart(im.id, { rebuild });
                    if (!r || !r.ok) b.disabled = false;
                    return;
                }
                case 'fs-stop': {
                    if (!im) return;
                    b.disabled = true;
                    await this.m.jobCancel(im.id, b.getAttribute('data-kind') || 'index');
                    return;
                }
                case 'fs-tw': {
                    if (!S) return;
                    const k = idOf();
                    if (S.open.has(k)) S.open.delete(k); else S.open.add(k);
                    this._paintTree();
                    return this._ensureOpenKids();
                }
                case 'fs-open': case 'fs-into': return S ? this._openFolder(idOf()) : undefined;
                case 'fs-up': {
                    if (!S || !S.folderEntry || S.folderEntry.parent == null) return;
                    return this._openFolder(S.folderEntry.parent);
                }
                case 'fs-sel': return S ? this._selectEntry(idOf()) : undefined;
                case 'fs-sort': {
                    if (!S) return;
                    const k = b.getAttribute('data-k') || 'name';
                    if (S.sort === k) S.desc = !S.desc; else { S.sort = k; S.desc = false; }
                    return this._loadList(false);
                }
                case 'fs-more': b.disabled = true; return S ? this._loadList(true) : undefined;
                case 'fs-tab': if (!S) return; S.tab = b.getAttribute('data-tab') || 'hex'; return this._paintDetail();
                case 'fs-hexprev': if (!S) return; S.hexOff = Math.max(0, S.hexOff - HEX_PAGE); return this._loadTab();
                case 'fs-hexnext': if (!S) return; S.hexOff += HEX_PAGE; return this._loadTab();
                case 'fs-export': {
                    if (!im) return;
                    b.disabled = true;
                    const r = await this.m.exportEntry(im.id, idOf());
                    if (!r || !r.ok) { this._toast((r && r.error) || 'The copy could not be made.', 'error'); b.disabled = false; return; }
                    const x = r.export || {};
                    this._toast(`Copy saved to ${x.destination}. SHA-256 ${x.sha256}. Logged in the case audit.`, 'success');
                    if (S) { S.exports = (S.exports || []).concat([x]); this._paintDetail(); }
                    return;
                }
                case 'fs-flag': {
                    if (!im) return;
                    const mk = b.getAttribute('data-mk');
                    if (mk) { this.m.toggleMarkKey(im.id, mk); return; }
                    const ent = this._entryFor(idOf());
                    if (ent) this.m.toggleFlag(im.id, ent);
                    return;
                }
                case 'fs-note': {
                    if (!im) return;
                    const mk = b.getAttribute('data-mk');
                    if (mk) {
                        const it = this.m.flaggedItems(im.id).concat(this.m.notedItems(im.id)).find(x => x.markKey === mk) || {};
                        return this._openNote(it, { cur: this.m.markNote(im.id, mk), label: `P${it.vol == null ? '?' : it.vol} ${it.path || it.name || ''}`, save: (t) => this.m.setMarkNote(im.id, mk, t) });
                    }
                    return this._openNote(this._entryFor(idOf()));
                }
                case 'fs-goto': {
                    if (!im) return;
                    const T = this._fs(im.id);
                    const parent = b.getAttribute('data-parent');
                    if (parent !== '' && parent != null) { T.folder = Number(parent); T.folderEntry = T.byId.get(T.folder) || null; }
                    T.sel = idOf(); T.entry = null; T.entryErr = null; T.hexOff = 0; T.rows = [];
                    this.st.view = 'fs';
                    this._paintNav();
                    return this._paintMain();
                }
                case 'fs-push': {
                    if (!im) return;
                    const f = this.m.flagCount(im.id);
                    if (!f) return;
                    if (typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm(`Push ${f} flagged entr${f === 1 ? 'y' : 'ies'} to the Evidence tab?<br><br>A report is made with each entry's path, times, hashes and your note. Copies you exported of flagged entries are added with it. Your flags stay here.`, { okText: 'Push to Evidence' });
                        if (!ok) return;
                    }
                    b.disabled = true;
                    await this.m.pushFlagsToEvidence(im.id);
                    b.disabled = false;
                    return;
                }
                default: void e;
            }
        },

        _onChangeExt(e) {
            const t = e.target;
            if (t && t.matches && t.matches('[data-cp-fsdel]')) {
                const S = this._fsS;
                if (!S) return;
                S.showDeleted = !!t.checked;
                this._loadList(false);
            } else if (t && t.matches && t.matches('[data-cp-fsnsrl]')) {
                const S = this._fsS;
                if (!S) return;
                S.hideNsrl = !!t.checked;
                this._loadList(false);
            }
        },
    });

    UI.fsHelpers = { ZIP, hexDump, decodeText, toU8 };
    if (typeof module !== 'undefined' && module.exports) module.exports = { ZIP, hexDump, decodeText, toU8 };
})(typeof window !== 'undefined' ? window : globalThis);
