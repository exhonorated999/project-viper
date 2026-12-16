/**
 * Computer Parser — "What's on this drive" (mixin on ComputerParserUI; load
 * after cp-media.js, before cp-module.js).
 *
 * A plain-language summary of the files in the image: how many documents,
 * PDFs, pictures, videos … were found, how many are deleted, when they were
 * last changed, which folders hold the most, and a few neutral clues. Each
 * kind opens a flat list; every row can be shown in the File system.
 *
 * Rules: counts only — VIPER does not decide what matters to a case and
 * flags nothing. Kinds come from the file name's extension (the file
 * signature only when the extension is missing or unknown), and that basis
 * is said on screen. Times are shown as the file system stored them.
 * Deleted content may still have been overwritten.
 */
(function (root) {
    'use strict';

    const UI = root.ComputerParserUI;
    if (!UI) return;
    const H = UI.helpers || {};
    const { esc, shortBytes, ymdhms } = H;

    const n = (v) => Number(v || 0).toLocaleString('en-US');
    const PAGE = 100;
    const YEARS_MAX = 24;
    const REFRESH_MS = 8000;

    /** Kinds, in the order shown: [icon, label, what it covers]. Keys match contents.js. */
    const KINDS = {
        documents: ['📄', 'Documents', 'Word, text, RTF, OpenDocument'],
        pdf: ['📕', 'PDFs', 'PDF documents'],
        spreadsheets: ['📊', 'Spreadsheets', 'Excel, CSV, OpenDocument'],
        presentations: ['📽', 'Presentations', 'PowerPoint, Keynote, OpenDocument'],
        pictures: ['🖼', 'Pictures', 'Photos and images: JPEG, PNG, HEIC, camera RAW'],
        videos: ['🎞', 'Videos', 'MP4, MOV, AVI, WMV, MKV'],
        audio: ['🎵', 'Audio', 'MP3, WAV, M4A, AMR (voice notes)'],
        archives: ['🗜', 'Compressed archives', 'ZIP, RAR, 7-Zip; can hold other files inside'],
        containers: ['💽', 'Disk images & containers', 'ISO, VHD, VMDK, E01, DMG; can hold a whole drive'],
        email: ['✉', 'Email', 'Outlook PST / OST, EML, MSG, MBOX'],
        web: ['🌐', 'Web pages & shortcuts', 'Saved pages, URL and LNK shortcuts'],
        programs: ['⚙', 'Programs & scripts', 'EXE, MSI, BAT, PowerShell, APK'],
        databases: ['🗄', 'Databases', 'SQLite, Access; many apps keep their data in these'],
        other: ['📦', 'Other & system files', 'Everything else, including files with no or an unknown extension'],
    };
    const ONLY = [['all', 'All'], ['present', 'In use'], ['deleted', 'Deleted']];
    const SORTS = [['path', 'Folder'], ['name', 'Name'], ['size', 'Size'], ['modified', 'Last changed'], ['created', 'Created']];
    const CLUE = {
        mac: 'macOS usually makes these on drives a Mac has used',
        windows: 'Windows usually makes these on drives it has used',
        'windows-os': 'Folders a Windows installation usually has (this looks like a system drive, not only a storage drive)',
        linux: 'Linux desktops usually make these when files are deleted on the drive',
        android: 'Android phones and tablets usually make these',
        camera: 'Cameras and phones usually keep photos and videos in DCIM',
    };
    const EXPLAIN = 'Every file VIPER found, sorted into kinds you would recognise. It shows what was kept on the drive, what was deleted, and when files were last changed. It does not decide what matters to your case: open a kind to see the files, then review them in the File system.';
    const BASIS = 'Kinds come from the file name\'s extension; only files with no or an unknown extension are sorted by their content (file signature, read while hashing). "Deleted" means the file system marks the entry deleted; what can still be read may have been overwritten.';

    const prev = {
        nav: UI.prototype._fsNavHtml, view: UI.prototype._paintView, tiles: UI.prototype._tilesHtml,
        onFs: UI.prototype._onFs, entryFor: UI.prototype._entryFor,
        click: UI.prototype._onClickExt, change: UI.prototype._onChangeExt,
    };

    const yearOf = (ms) => (ms == null || ms === '' || isNaN(Number(ms)) ? null : ymdhms(new Date(Number(ms))).slice(0, 4));

    Object.assign(UI.prototype, {

        // ── state ───────────────────────────────────────────────────────

        _cst(id) {
            if (!this._cS || this._cS.imageId !== id) {
                this._cS = { imageId: id, sum: null, sumErr: null, sumTok: 0, cat: null, only: 'all', year: null, q: '', sort: 'path', desc: false,
                    rows: [], total: 0, loading: false, err: null, tok: 0 };
            }
            return this._cS;
        },
        /** Time basis of the image's file systems, said once for the whole view. */
        _cBasis(id) {
            const s = this._sumNow(id);
            const vs = ((s && s.ok && s.summary && s.summary.volumes) || []).filter(v => v.rootId != null);
            const utc = vs.filter(v => v.info && v.info.timeBasis === 'utc').length;
            if (vs.length && utc === vs.length) return 'Times are in UTC (as NTFS stores them).';
            if (!utc) return 'Times are as the drive stored them: FAT keeps the clock time of the computer that wrote the file, with no time zone.';
            return 'Times are as each file system stores them: NTFS in UTC; FAT as the clock time of the computer that wrote the file, with no time zone.';
        },

        // ── nav + overview tile ────────────────────────────────────────

        _fsNavHtml(item, im) {
            let count = null;
            if (im) {
                const s = this._sumNow(im.id);
                const t = s && s.ok && s.summary && s.summary.totals;
                count = !s || !s.ok ? '—' : s.indexStatus === 'building' ? '…' : t && s.indexStatus !== 'outdated' ? n(t.files) : '—';
            }
            const mine = item('data-cp-act="view" data-view="contents"', "🔎 What's on this drive", count,
                'Documents, PDFs, pictures, videos and more: counts, deleted files, dates, clues', this.st.view === 'contents', !im);
            return mine + prev.nav.call(this, item, im);
        },

        _tilesHtml(id, s) {
            const base = prev.tiles.call(this, id, s);
            if (!base) return base;
            return `<div class="cp-cbanner"><button class="mp-btn mp-btn-accent" data-cp-act="view" data-view="contents">🔎 What's on this drive</button>
                <span class="mp-sub">Documents, PDFs, pictures, videos and more, in plain language: how many, which were deleted, and when they were last changed.</span></div>` + base;
        },

        // ── view ────────────────────────────────────────────────────────

        _paintView(main, o, tok) {
            if (this.st.view === 'contents') {
                this._paintDock(o.image);
                return this._paintContents(main, o.image, tok);
            }
            return prev.view.call(this, main, o, tok);
        },

        async _paintContents(main, d, tok) {
            const id = d.id;
            const C = this._cst(id);
            main.innerHTML = '<div class="mp-pane"><div class="mp-sub">Opening…</div></div>';
            const s = await this._sum(id);
            if (tok !== this._paintTok || !main.isConnected) return;
            const head = `<div class="cp-fshead"><h2>🔎 What's on this drive</h2>
                <span class="mp-sub" data-cp-chead></span>
                <div class="mp-spacer"></div><span class="mp-chip cp-prov" title="Where these come from">E01 · ${esc(d.label)}</span></div>`;
            if (!s || !s.ok) {
                main.innerHTML = `<div class="mp-pane">${head}<div class="cp-errbox">${esc((s && s.error) || 'The file list could not be opened.')}</div></div>`;
                return;
            }
            const js = this.m.fsJobs(id);
            const busy = js.index || js.hash || js.derive || s.indexStatus === 'building';
            if (!s.exists || s.indexStatus === 'none' || s.indexStatus === 'outdated') {
                main.innerHTML = `<div class="mp-pane">${head}<div class="mp-card" data-cp-parse="${esc(id)}"></div>
                    <div class="mp-caveat">${s.indexStatus === 'outdated' ? 'The file list was built by an earlier version of VIPER. Build it again to see what is on this drive.'
                        : s.indexStatus === 'building' ? 'Still parsing. Counts appear here as soon as the first entries are read.'
                            : 'Build the file list first. This view then shows, in plain language, what kinds of files are on the drive.'}</div></div>`;
                return this._paintParse(id);
            }
            main.innerHTML = `<div class="cp-contents">${head}
                ${busy ? `<div class="mp-card cp-fsbanner" data-cp-parse="${esc(id)}"></div>` : ''}
                <div class="cp-cbody" data-cp-cbody></div>
            </div>`;
            if (busy) this._paintParse(id);
            await this._cLoadSum(C);
            if (this._cS === C && C.cat != null) await this._cLoadList(false);
        },

        async _cLoadSum(C) {
            const tok = ++C.sumTok;
            let r;
            try { r = await this.m.contentsSummary(C.imageId); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (this._cS !== C || tok !== C.sumTok) return;
            if (!r || !r.ok) { C.sumErr = (r && r.error) || 'The summary could not be worked out.'; C.sum = null; }
            else { C.sumErr = null; C.sum = r.result || null; }
            this._cPaint();
        },

        _cPaint() {
            const C = this._cS;
            const body = this._qm('[data-cp-cbody]');
            if (!C || !body) return;
            const head = this._qm('[data-cp-chead]');
            const S = C.sum;
            if (head) head.textContent = S ? `${n(S.live)} in use · ${n(S.deleted)} deleted · ${shortBytes(S.bytes || 0)}${S.indexState !== 'ready' ? ' · counts so far' : ''}` : '';
            if (C.sumErr) { body.innerHTML = `<div class="cp-errbox">${esc(C.sumErr)}</div>`; return; }
            if (!S) { body.innerHTML = '<div class="mp-sub cp-pad">Counting the files on this drive… On a drive with millions of files this can take a few minutes the first time; the rest of the Computer Parser keeps working meanwhile.</div>'; return; }
            body.innerHTML = C.cat != null ? this._cListShell(C) : this._cSummaryHtml(C, S);
            if (C.cat != null) this._cPaintRows();
        },

        // ── summary ─────────────────────────────────────────────────────

        _cSummaryHtml(C, S) {
            const id = C.imageId;
            const cats = (S.cats || []);
            const building = S.indexState !== 'ready';
            const yrs = (a, b) => {
                const span = [yearOf(a), yearOf(b)].filter(Boolean);
                return span.length ? (span[0] === span[1] ? span[0] : `${span[0]} – ${span[1]}`) : '';
            };
            // One card per kind, for one section (live | deleted).
            const card = (c, sec) => {
                const k = KINDS[c.cat] || ['📦', c.cat, ''];
                const del = sec === 'deleted';
                const cnt = del ? c.del : c.live;
                const bytes = del ? c.delBytes : c.liveBytes;
                const y = del ? yrs(c.delOldest, c.delNewest) : yrs(c.liveOldest, c.liveNewest);
                const chk = del && (c.delFits || c.delNoFit)
                    ? ` · <span class="cp-cfit" title="Content check: the first bytes read from where each deleted file used to be">${c.delFits ? `${n(c.delFits)} still start like ${esc(k[1].toLowerCase())}` : ''}${c.delFits && c.delNoFit ? ', ' : ''}${c.delNoFit ? `<b class="cp-cdel">${n(c.delNoFit)} do not</b>` : ''}</span>` : '';
                return `<button class="cp-ccat ${del ? 'cp-ccat-del' : ''}" data-cp-act="c-cat" data-cat="${esc(c.cat)}" data-only="${del ? 'deleted' : 'present'}" title="${esc(k[2])}">
                    <span class="cp-ccat-i">${k[0]}</span>
                    <span class="cp-ccat-m"><span class="cp-ccat-n">${n(cnt)}</span> <span class="cp-ccat-l">${esc(k[1])}</span>
                        <span class="cp-ccat-s">${esc(shortBytes(bytes || 0))}${y ? ` · changed ${esc(y)}` : ''}${chk}</span></span>
                </button>`;
            };
            const isPersonal = (c) => c.cat !== 'other' && c.cat !== 'programs' && c.cat !== 'web' && c.cat !== 'databases';
            const section = (sec) => {
                const del = sec === 'deleted';
                const have = cats.filter(c => (del ? c.del : c.live) > 0);
                const total = del ? S.deleted : S.live;
                const bytes = del ? S.delBytes : S.liveBytes;
                const h = del ? `🗑 Deleted files <span class="mp-sub">${n(total)} · ${esc(shortBytes(bytes || 0))}</span>`
                    : `📂 Files in use <span class="mp-sub">${n(total)} · ${esc(shortBytes(bytes || 0))}</span>`;
                const list = del && total ? `<button class="mp-btn mp-btn-quiet" data-cp-act="c-cat" data-cat="all" data-only="deleted">List all deleted</button>`
                    : !del && total ? `<button class="mp-btn mp-btn-quiet" data-cp-act="c-cat" data-cat="all" data-only="present">List all in use</button>` : '';
                const note = del
                    ? 'The file system marks these deleted. Their names and times are kept; the content is read from where each file used to be and may still have been overwritten. Each can be opened, with that warning.'
                    : 'Files the file system lists as in use.';
                const grid = have.length
                    ? `<div class="cp-cgrid">${have.filter(isPersonal).concat(have.filter(c => !isPersonal(c))).map(c => card(c, sec)).join('')}</div>`
                    : `<div class="mp-sub cp-pad">${del ? 'No file is marked deleted.' : 'The file system lists no files in use.'}</div>`;
                return `<div class="cp-csec ${del ? 'cp-csec-del' : 'cp-csec-live'}">
                    <div class="cp-csec-h"><span class="cp-grow">${h}</span>${list}</div>
                    <div class="mp-sub cp-csec-note">${esc(note)}</div>
                    ${grid}
                </div>`;
            };
            return `<div class="cp-mexplain">${esc(EXPLAIN)}</div>
                <div class="cp-clead">${this._cLeadHtml(S, building)}</div>
                ${section('live')}
                ${section('deleted')}
                ${S.noise && S.noise.n ? `<div class="cp-cnoise"><span class="cp-grow">⚙ <b>${n(S.noise.n)}</b> deleted entr${S.noise.n === 1 ? 'y was' : 'ies were'} set aside and are not counted above:
                    they look like random data rather than files (a name with unreadable characters, a size larger than the partition, or a last-changed date after today).
                    Free space can hold bytes that happen to look like a folder entry. They are still in the File system view.</span>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="c-cat" data-cat="all" data-only="noise">List them</button></div>` : ''}
                <div class="cp-ccols">
                    <div class="mp-card"><div class="mp-card-h">Worth a look</div>${this._cLookHtml(id, S)}</div>
                    <div class="mp-card"><div class="mp-card-h">When were files last changed?</div>${this._cYearsHtml(id, S)}</div>
                    <div class="mp-card"><div class="mp-card-h">Folders with the most documents, pictures, videos …</div>${this._cFoldersHtml(S)}</div>
                    <div class="mp-card"><div class="mp-card-h">Clues about what the drive was used with</div>${this._cCluesHtml(S)}</div>
                </div>
                <div class="mp-caveat">${esc(BASIS)} ${esc(this._cBasis(id))}</div>`;
        },

        /** Plain-language lead: live vs deleted, orphans, reused space, the content check. Facts only. */
        _cLeadHtml(S, building) {
            if (!S.files) return esc('The file system lists no files on this drive.') + (S.noise && S.noise.n ? ' ' + esc('(Some deleted entries were set aside; see below.)') : '');
            const p = [];
            p.push(`This drive holds <b>${n(S.live)}</b> file${S.live === 1 ? '' : 's'} in use (${esc(shortBytes(S.liveBytes || 0))}) and <b>${n(S.deleted)}</b> deleted file${S.deleted === 1 ? '' : 's'} (${esc(shortBytes(S.delBytes || 0))}).`);
            if (S.deleted > S.live) p.push(esc('A drive that is used again and again keeps the entries of deleted files until something new is written over them, so it can show far more deleted files than files in use.'));
            if (S.orphans) p.push(`${n(S.orphans)} of the deleted files were found in free space with no folder pointing to them any more (listed under ${esc('$OrphanFiles')} in the File system).`);
            if (S.volBytes && S.delBytes > S.volBytes) p.push(`Together the deleted files add up to ${esc(shortBytes(S.delBytes))}, more than the ${esc(shortBytes(S.volBytes))} the drive's partitions can hold, so much of that space has been used again: many deleted files cannot still have their own content.`);
            const fits = (S.cats || []).reduce((a, c) => a + (c.delFits || 0), 0);
            const nofit = (S.cats || []).reduce((a, c) => a + (c.delNoFit || 0), 0);
            if (fits || nofit) p.push(`Content check of deleted files whose kind has a known start: <b>${n(fits)}</b> still start like their kind of file; <b>${n(nofit)}</b> do not, so what is there now may be something else.`);
            if (building) p.push(esc('The file list is still being built, so these are counts so far.'));
            return p.join(' ');
        },

        _cLookHtml(id, S) {
            const row = (icon, text, btn) => `<div class="cp-clook"><span class="cp-clook-i">${icon}</span><span class="cp-grow">${text}</span>${btn || ''}</div>`;
            const go = (attrs, l) => `<button class="mp-btn mp-btn-quiet" ${attrs}>${esc(l)}</button>`;
            const out = [];
            out.push(row('🗑', S.deleted ? `<b>${n(S.deleted)}</b> deleted files. The name and times are kept; the content may still be readable, or may have been overwritten.` : 'No file is marked deleted.',
                S.deleted ? go('data-cp-act="c-cat" data-cat="all" data-only="deleted"', 'List deleted') : ''));
            const t = S.trash || {};
            out.push(row('♻', t.n ? `<b>${n(t.n)}</b> files are in a Recycle Bin or Trash folder (${esc(shortBytes(t.bytes || 0))}).` : 'No Recycle Bin or Trash folder holds files.',
                t.n ? go('data-cp-act="c-cat" data-cat="all" data-only="trash"', 'List') : ''));
            const s = this._sumNow(id);
            const hs = (s && s.ok && s.summary && s.summary.hashes) || {};
            if (hs.state === 'done') {
                out.push(row('🎭', S.mismatch ? `<b>${n(S.mismatch)}</b> files whose content does not look like their name says (for example a picture named .txt).` : 'Every file checked has content that fits its extension.',
                    S.mismatch ? go('data-cp-act="c-cat" data-cat="all" data-only="mismatch"', 'List') : ''));
            } else out.push(row('🎭', 'Whether any file\'s content differs from its name is shown after the files are hashed.', ''));
            const cont = (S.cats || []).find(c => c.cat === 'containers');
            const arch = (S.cats || []).find(c => c.cat === 'archives');
            if (cont && cont.n) out.push(row('💽', `<b>${n(cont.n)}</b> disk images or containers. These can hold whole drives; VIPER does not open them here.`, go('data-cp-act="c-cat" data-cat="containers"', 'List')));
            if (arch && arch.n) out.push(row('🗜', `<b>${n(arch.n)}</b> compressed archives. Open one in the File system (Contents tab) to see the files inside.`, go('data-cp-act="c-cat" data-cat="archives"', 'List')));
            const md = s && s.ok && s.summary && s.summary.media;
            if (md && md.state === 'done') {
                out.push(row('#️⃣', md.hits ? `<b>${n(md.hits)}</b> files have a hash match result, for your review.` : `No file's hash is in the ${n((md.sets || []).length)} hash set(s) compared.`,
                    md.hits ? go('data-cp-act="view" data-view="hits"', 'Review') : go('data-cp-act="m-lib"', 'Hash-set library')));
            }
            if (S.noTime) out.push(row('🕓', `${n(S.noTime)} files have no last-changed time stored.`, ''));
            return out.join('');
        },

        _cYearsHtml(id, S) {
            let ys = (S.years || []).slice();
            if (!ys.length) return '<div class="mp-sub">No last-changed times are stored.</div>';
            let before = null;
            if (ys.length > YEARS_MAX) {
                const cut = ys.length - YEARS_MAX + 1;
                const old = ys.slice(0, cut);
                before = { y: ys[cut].y, n: old.reduce((a, r) => a + r.n, 0), del: old.reduce((a, r) => a + (r.del || 0), 0) };
                ys = ys.slice(cut);
            }
            const max = Math.max(1, ...ys.map(r => r.n), before ? before.n : 0);
            const bar = (label, r, attrs) => {
                const w = Math.max(1, Math.round((r.n / max) * 100));
                const dw = r.n ? Math.round(((r.del || 0) / r.n) * 100) : 0;
                return `<button class="cp-cyr" ${attrs} title="${esc(`${n(r.n)} files${r.del ? `, ${n(r.del)} deleted` : ''}`)}">
                    <span class="cp-cyr-y">${esc(label)}</span>
                    <span class="cp-cyr-bar"><span class="cp-cyr-fill" style="width:${w}%"><span class="cp-cyr-del" style="width:${dw}%"></span></span></span>
                    <span class="cp-cyr-n">${n(r.n)}</span></button>`;
            };
            return `<div class="cp-cyears">
                ${before ? bar(`before ${before.y}`, before, 'disabled') : ''}
                ${ys.map(r => bar(String(r.y), r, `data-cp-act="c-cat" data-cat="all" data-year="${esc(r.y)}"`)).join('')}
            </div>
            <div class="mp-caveat">By each file's last-changed (modified) time, as stored. <span class="cp-cyr-key"></span> part deleted. Choose a year to list its files. A year such as 1980 usually means no real time was recorded.</div>`;
        },

        _cFoldersHtml(S) {
            const fs = S.topFolders || [];
            if (!fs.length) return '<div class="mp-sub">No folder holds documents, pictures, videos, audio, archives or email.</div>';
            return `<div class="cp-cfolders">${fs.map(f => `<div class="cp-cfolder">
                    <span class="mp-mono mp-break cp-grow" title="${esc(`P${f.vol} ${f.path || ''}`)}">P${esc(f.vol)} ${esc(f.path || '\\')}</span>
                    <span class="mp-count">${n(f.n)}${f.del ? ` · ${n(f.del)} deleted` : ''}</span>
                    <button class="mp-link" data-cp-act="fs-goto" data-id="${esc(f.id)}" data-parent="${esc(f.id)}">Open</button>
                </div>`).join('')}</div>`;
        },

        _cCluesHtml(S) {
            const cs = S.clues || [];
            const out = cs.map(c => `<div class="cp-cclue"><div>${esc(CLUE[c.key] || c.key)}:</div><div class="mp-mono mp-break">${(c.names || []).map(esc).join(' · ')}</div></div>`);
            if (S.appleDouble) out.push(`<div class="cp-cclue"><div>${esc('macOS usually makes "._" files beside files it copies to drives like this')}:</div><div class="mp-mono">${n(S.appleDouble)} "._" file(s)</div></div>`);
            if (!out.length) return '<div class="mp-sub">None of the names VIPER looks for are at the top of the partitions.</div>';
            return out.join('') + '<div class="mp-caveat">Clues only, from folder and file names: any device or person can make a folder with the same name.</div>';
        },

        // ── list of one kind ───────────────────────────────────────────

        _cTitle(C) {
            const k = KINDS[C.cat];
            const base = k ? `${k[0]} ${k[1]}` : '🗂 All files';
            const bits = [];
            if (C.only === 'deleted') bits.push('deleted');
            if (C.only === 'present') bits.push('in use');
            if (C.only === 'trash') bits.push('in a Recycle Bin or Trash folder');
            if (C.only === 'mismatch') bits.push('content differs from the name');
            if (C.only === 'del-fits') bits.push('deleted · still starts like its kind');
            if (C.only === 'del-nofit') bits.push('deleted · does not start like its kind');
            if (C.only === 'noise') bits.push('set aside (look like random data)');
            if (C.year) bits.push(`last changed in ${C.year}`);
            return base + (bits.length ? ' · ' + bits.join(' · ') : '');
        },

        _cListShell(C) {
            const delish = C.only === 'deleted' || C.only === 'del-fits' || C.only === 'del-nofit';
            const seg = ONLY.map(([k, l]) => `<button class="${C.only === k || (k === 'deleted' && delish) ? 'is-on' : ''}" data-cp-act="c-only" data-only="${k}">${esc(l)}</button>`).join('');
            const special = C.only === 'trash' || C.only === 'mismatch' || C.only === 'noise';
            const fitSeg = delish
                ? `<div class="mp-seg" title="Content check: do the first bytes read from where each deleted file used to be still look like its kind of file?">${[['deleted', 'Any content'], ['del-fits', 'Still starts like its kind'], ['del-nofit', 'Does not']]
                    .map(([k, l]) => `<button class="${C.only === k ? 'is-on' : ''}" data-cp-act="c-only" data-only="${k}">${esc(l)}</button>`).join('')}</div>` : '';
            const k = KINDS[C.cat];
            const media = (C.cat === 'pictures' || C.cat === 'videos')
                ? '<button class="mp-btn mp-btn-quiet" data-cp-act="view" data-view="media" title="Previews (blurred until you reveal them), EXIF, hash match results">Open Pictures &amp; video</button>' : '';
            return `<div class="cp-ctools">
                    <button class="mp-btn" data-cp-act="c-back">← All kinds</button>
                    <b class="cp-ctitle">${esc(this._cTitle(C))}</b>
                    <span class="mp-sub" data-cp-ccount></span>
                    <div class="mp-spacer"></div>
                    ${special ? `<button class="mp-btn mp-btn-quiet" data-cp-act="c-only" data-only="all">Show all</button>` : `<div class="mp-seg">${seg}</div>`}
                    ${fitSeg}
                    ${C.year ? `<button class="mp-btn mp-btn-quiet" data-cp-act="c-year" data-year="">Any year ✕</button>` : ''}
                    <input type="search" class="cp-csearch" data-cp-cq placeholder="Name contains…" value="${esc(C.q)}">
                    <select class="mp-select" data-cp-csort title="Sort">${SORTS.map(([s, l]) => `<option value="${s}" ${C.sort === s ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="c-dir" title="Reverse the order">${C.desc ? '▾' : '▴'}</button>
                    ${media}
                </div>
                ${k ? `<div class="mp-sub cp-cwhat">${esc(k[2])}.</div>` : ''}
                ${C.only === 'noise' ? `<div class="mp-sub cp-cwhat">${esc('Deleted entries with a name of unreadable characters, a size larger than the partition, or a last-changed date after today. Free space can hold bytes that happen to look like a folder entry; these are not counted in the summary.')}</div>` : ''}
                <div class="cp-cscroll"><div data-cp-crows></div><div class="cp-more" data-cp-cmore></div></div>
                <div class="mp-caveat">${esc(BASIS)} ${esc(this._cBasis(C.imageId))}</div>`;
        },

        async _cLoadList(append) {
            const C = this._cS;
            if (!C || C.cat == null) return;
            const tok = ++C.tok;
            if (!append) { C.rows = []; C.loading = true; this._cPaintRows(); }
            let r;
            try {
                r = await this.m.contentsList(C.imageId, { cat: C.cat, only: C.only, year: C.year || undefined, q: C.q || undefined, sort: C.sort, desc: C.desc, offset: append ? C.rows.length : 0, limit: PAGE });
            } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            if (this._cS !== C || tok !== C.tok) return;
            C.loading = false;
            if (!r || !r.ok) C.err = (r && r.error) || 'The list could not be read.';
            else {
                const x = r.result || {};
                C.err = null;
                C.total = Number(x.total) || 0;
                C.rows = append ? C.rows.concat(x.rows || []) : (x.rows || []);
            }
            this._cPaintRows();
        },

        _cPaintRows() {
            const C = this._cS;
            const body = this._qm('[data-cp-cbody]');
            const q = (s) => (body && body.querySelector(s)) || this._qm(s);
            const slot = q('[data-cp-crows]');
            if (!C || !slot) return;
            const id = C.imageId;
            const cnt = q('[data-cp-ccount]');
            if (cnt) cnt.textContent = C.loading && !C.rows.length ? '' : `${n(C.total)} file${C.total === 1 ? '' : 's'}`;
            const more = q('[data-cp-cmore]');
            if (more) more.innerHTML = C.rows.length < C.total ? `<button class="mp-btn" data-cp-act="c-more">Show ${n(Math.min(PAGE, C.total - C.rows.length))} more</button>` : '';
            if (C.err) { slot.innerHTML = `<div class="cp-errbox">${esc(C.err)}</div>`; return; }
            if (C.loading && !C.rows.length) { slot.innerHTML = '<div class="mp-sub cp-pad">Reading…</div>'; return; }
            if (!C.rows.length) { slot.innerHTML = `<div class="mp-sub cp-pad">No files match${C.q ? ` “${esc(C.q)}”` : ''}.</div>`; return; }
            const chip = (cls, l, t) => `<span class="cp-chip ${cls}" title="${esc(t)}">${esc(l)}</span>`;
            const rows = C.rows.map(e => {
                const utc = this._isUtc(id, e.vol);
                const folder = String(e.path || '').replace(/\\[^\\]*$/, '') || '\\';
                const chips = [];
                if (e.allocated === false) chips.push(chip('cp-chip-del', 'Deleted', 'Marked deleted in the file system; content may still have been overwritten'));
                if (e.inTrash) chips.push(chip('cp-chip-info', 'Recycle Bin / Trash', 'In a Recycle Bin or Trash folder'));
                if (e.sigMatch === false) chips.push(chip('cp-chip-warn', `Content: ${e.sig || 'differs'}`, 'The file signature differs from the extension'));
                if (e.catBy === 'content') chips.push(chip('cp-chip-info', 'kind by content', 'No known extension; sorted by its file signature'));
                const dotExt = e.ext ? '.' + String(e.ext).toLowerCase() : 'its kind';
                if (e.startsLike === true) chips.push(chip('cp-chip-ok', `Starts like ${dotExt}`, 'Content check: the first bytes read from where this deleted file used to be look like this kind of file. Parts of it may still have been overwritten.'));
                if (e.startsLike === false) chips.push(chip('cp-chip-warn', `Doesn't start like ${dotExt}`, `Content check: the first bytes read from where this deleted file used to be do not look like this kind of file${e.startsAs ? ` (they look like ${e.startsAs})` : ''}; the space may hold something else now.`));
                if (e.setAside) chips.push(chip('cp-chip-info', 'Set aside', 'Looks like random data rather than a file entry; not counted in the summary'));
                const flagged = this.m.isFlagged(id, e.id), note = this.m.noteOf(id, e.id);
                return `<tr class="cp-row ${e.allocated === false ? 'cp-row-del' : ''}">
                    <td class="cp-name"><button class="mp-link" data-cp-act="fs-goto" data-id="${esc(e.id)}" data-parent="${esc(e.parent == null ? '' : e.parent)}" title="Show in File system">${esc((KINDS[e.cat] || ['📄'])[0])} ${esc(e.name || '(no name)')}</button> ${chips.join('')}</td>
                    <td class="cp-num">${esc(shortBytes(e.size || 0))}</td>
                    <td class="cp-time">${esc(this._t(e.modified, utc))}</td>
                    <td class="mp-mono mp-break cp-cfold" title="${esc(`P${e.vol} ${e.path || ''}`)}">P${esc(e.vol)} ${esc(folder)}</td>
                    <td class="cp-acts">${this._vBtnHtml ? this._vBtnHtml(e, 'mp-btn mp-btn-quiet') : ''}<button class="cp-ib ${flagged ? 'is-on' : ''}" data-cp-act="fs-flag" data-id="${esc(e.id)}" title="${flagged ? 'Remove your flag' : 'Flag this file (your mark)'}">⚑</button><button class="cp-ib ${note ? 'is-on' : ''}" data-cp-act="fs-note" data-id="${esc(e.id)}" title="${note ? esc('Your note: ' + note) : 'Write a note'}">✎</button></td>
                </tr>`;
            }).join('');
            slot.innerHTML = `<table class="cp-table cp-ltable cp-ctable"><thead><tr><th>Name (choose to show it in the File system)</th><th class="cp-num">Size</th><th>Last changed</th><th>Folder</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
        },

        // ── events ──────────────────────────────────────────────────────

        _onFs(why, d) {
            const r = prev.onFs.call(this, why, d);
            const im = this._img();
            if (!im || d.imageId !== im.id || this.st.view !== 'contents') return r;
            const C = this._cS && this._cS.imageId === im.id ? this._cS : null;
            if (why === 'flags') { if (C && C.cat != null) this._cPaintRows(); return r; }
            if (d.kind === 'export') return r;
            const p = d.p || {};
            if (why === 'fs-done' || (why === 'fs-progress' && (p.phase === 'start' || p.phase === 'volume-ready'))) {
                return Promise.resolve(r).then(() => { if (this._alive() && this.st.view === 'contents' && this.st.imageId === im.id) this._paintMain(); });
            }
            // While the list is built or files are hashed, the counts are refreshed now and then.
            if (why === 'fs-progress' && C && C.cat == null && (d.kind === 'index' || d.kind === 'hash')) {
                const now = Date.now();
                if (!C.lastSum || now - C.lastSum > REFRESH_MS) { C.lastSum = now; this._cLoadSum(C); }
            }
            return r;
        },

        _entryFor(eid) {
            const r = prev.entryFor.call(this, eid);
            if (r) return r;
            const C = this._cS;
            if (!C || C.imageId !== this.st.imageId) return null;
            const k = Number(eid);
            return C.rows.find(x => x.id === k) || null;
        },

        async _onClickExt(b, act, im, e) {
            const C = im ? this._cst(im.id) : null;
            switch (act) {
                case 'c-cat': {
                    if (!C) return;
                    C.cat = b.getAttribute('data-cat') || 'all';
                    C.only = b.getAttribute('data-only') || 'all';
                    const y = Number(b.getAttribute('data-year'));
                    C.year = Number.isInteger(y) && y > 0 ? y : null;
                    C.q = ''; C.rows = []; C.total = 0;
                    if (this.st.view !== 'contents') { this.st.view = 'contents'; this._paintNav(); return this._paintMain(); }
                    this._cPaint();
                    return this._cLoadList(false);
                }
                case 'c-back': if (!C) return; C.cat = null; C.rows = []; C.year = null; C.q = ''; return this._cPaint();
                case 'c-only': if (!C) return; C.only = b.getAttribute('data-only') || 'all'; this._cPaint(); return this._cLoadList(false);
                case 'c-year': if (!C) return; C.year = null; this._cPaint(); return this._cLoadList(false);
                case 'c-dir': if (!C) return; C.desc = !C.desc; this._cPaint(); return this._cLoadList(false);
                case 'c-more': b.disabled = true; return C ? this._cLoadList(true) : undefined;
                default:
                    return prev.click ? prev.click.call(this, b, act, im, e) : undefined;
            }
        },

        async _onChangeExt(e) {
            const t = e.target;
            const C = this._cS;
            if (t && t.matches && t.matches('[data-cp-cq]')) {
                if (!C) return;
                C.q = String(t.value || '').trim().slice(0, 200);
                return this._cLoadList(false);
            }
            if (t && t.matches && t.matches('[data-cp-csort]')) {
                if (!C) return;
                C.sort = t.value || 'path';
                C.desc = C.sort === 'size' || C.sort === 'modified' || C.sort === 'created';
                this._cPaint();
                return this._cLoadList(false);
            }
            if (prev.change) return prev.change.call(this, e);
        },
    });
})(typeof window !== 'undefined' ? window : globalThis);
