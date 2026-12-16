/**
 * Computer Parser — Windows artifacts (mixin on ComputerParserUI; load after
 * cp-viewer.js, before cp-module.js).
 *
 * USB devices, Wi-Fi networks, user accounts, installed programs and the
 * Windows system details, read from the registry hives and related files of
 * the image (artifacts.js, in the E01 reader process) right after the file
 * list is built. Each kind is a list + preview: how VIPER built the row
 * (field → source), the raw registry key (read-only), an E01 provenance
 * chip with the exact path, and a case-wide lookup of an exact value.
 *
 * Rules: values exactly as stored; every time keeps its basis (registry
 * FILETIME = UTC; setupapi.dev.log and NetworkList = the computer's local
 * time, not converted); "not found" says what was looked for; Wi-Fi key
 * material, cookie values and form entries are shown only on a logged reveal,
 * as stored, never decrypted;
 * VIPER marks nothing — only the investigator does; nothing is written to
 * the image.
 */
(function (root) {
    'use strict';

    const UI = root.ComputerParserUI;
    if (!UI) return;
    const H = UI.helpers || {};
    const { esc, fmtUtc, ymdhms } = H;

    const n = (v) => Number(v || 0).toLocaleString('en-US');
    const PAGE = 200;
    const NOVAL = '<span class="mp-novalue">no value</span>';

    /** Nav item key → record kind. */
    const NAV = { usb: 'usb_device', wifi: 'wifi_network', system: 'system_info', users: 'os_account', installed: 'installed_program', programs: 'program_run', files: 'recent_file', recycle: 'recycled_file', web: 'web_visit', downloads: 'web_download' };
    /** Kinds shown together under one nav item (switched with a row of buttons above the list). */
    const WEB_GROUP = [['web_visit', 'Visits'], ['web_search', 'Searches'], ['web_bookmark', 'Bookmarks'], ['web_cookie', 'Cookies'], ['web_autofill', 'Form data']];
    const BROWSER_CATS = [['all', 'All'], ['chrome', 'Chrome'], ['edge', 'Edge'], ['firefox', 'Firefox'], ['brave', 'Brave'], ['vivaldi', 'Vivaldi'], ['opera', 'Opera'], ['chromium', 'Chromium']];
    const WEB_FROM = 'built from read-only copies of the browser databases (Chrome, Edge, Brave, Vivaldi, Chromium and Opera History; Firefox places.sqlite)';
    const WEB_COPY = 'Each database (with its -wal / -journal file) was copied to the image\'s scratch folder, opened read-only there and deleted after reading; the copies and their SHA-256 are in the audit log.';
    /** Per kind: icon, label, row nouns, what it is built from, filters, list columns [col, header, type], the value looked up case-wide. */
    const KIND = {
        usb_device: {
            icon: '🔌', label: 'USB devices', one: 'device', many: 'devices', from: 'built from SYSTEM, NTUSER.DAT and setupapi.dev.log',
            cats: [['all', 'All'], ['storage', 'Storage'], ['mtp', 'MTP / phone'], ['other', 'Other']],
            cols: [['device', 'Device'], ['serial', 'Serial (as stored)', 'mono'], ['first', 'First connected', 'time'], ['last', 'Last connected', 'time'], ['drive', 'Drive'], ['user', 'User']],
            look: 'serial',
            note: 'First connected comes from setupapi.dev.log when the log has the device (local time of the computer), otherwise from device property 0065 (UTC). Last connected is property 0066 (UTC). A serial with "&" as its second character was made by Windows because the device reported none.',
        },
        wifi_network: {
            icon: '📶', label: 'Wi-Fi networks', one: 'network', many: 'networks', from: 'built from the WLAN profile files and SOFTWARE (NetworkList)',
            cats: [['all', 'All'], ['wireless', 'Wireless'], ['other', 'Other']],
            cols: [['name', 'Network name'], ['auth', 'Authentication'], ['first', 'First connected', 'time'], ['last', 'Last connected', 'time'], ['type', 'Type']],
            look: 'name',
            note: 'NetworkList first / last connected dates are the local time of the computer as stored (SYSTEMTIME), not converted. Stored key material stays hidden until you reveal it; each reveal is logged.',
        },
        os_account: {
            icon: '👤', label: 'Users', one: 'account', many: 'accounts', from: 'built from SAM, SOFTWARE (ProfileList) and the Users folder',
            cats: [['all', 'All'], ['local', 'Local (SAM)'], ['profile', 'Profiles'], ['service', 'Service'], ['folder', 'Folder only']],
            cols: [['name', 'Name'], ['sid', 'SID', 'mono'], ['profile', 'Profile folder', 'mono'], ['lastLogon', 'Last sign-in', 'time'], ['logons', 'Sign-ins', 'num'], ['type', 'Type']],
            look: 'sid',
            note: 'Sign-in times and counts are as SAM stored them (UTC). A profile with no SAM account usually belongs to a domain or Microsoft account, or to an account that was removed.',
        },
        installed_program: {
            icon: '📦', label: 'Installed programs', one: 'program', many: 'programs', from: 'built from SOFTWARE and NTUSER.DAT (Uninstall keys)',
            cats: [['all', 'All'], ['x64', '64-bit'], ['x86', '32-bit'], ['user', 'Per user']],
            cols: [['name', 'Name'], ['version', 'Version'], ['publisher', 'Publisher'], ['installed', 'Install date (as stored)'], ['view', 'Where'], ['written', 'Key last written', 'time']],
            look: 'name',
            note: 'Install date is the InstallDate value as stored (usually YYYYMMDD, no time). Key last written is when Windows last changed the program\'s Uninstall key (UTC), not always the install time. A program removed from Windows is usually no longer listed here.',
        },
        system_info: {
            icon: '🖥️', label: 'Windows', one: 'item', many: 'items', from: 'built from SYSTEM and SOFTWARE',
            cats: [],
            cols: [['name', 'Item'], ['value', 'Value (as stored)'], ['time', 'Time', 'time'], ['hive', 'Hive']],
            look: 'value',
            note: '',
        },
        program_run: {
            icon: '▶️', label: 'Programs run', one: 'entry', many: 'entries', from: 'built from NTUSER.DAT (UserAssist) and Windows\\Prefetch (.pf files)',
            cats: [['all', 'All'], ['userassist', 'UserAssist'], ['prefetch', 'Prefetch']],
            cols: [['program', 'Program', 'mono'], ['count', 'Run count', 'num'], ['last', 'Last run', 'time'], ['source', 'Source'], ['user', 'User']],
            look: 'program',
            note: 'UserAssist names are stored ROT13-encoded; VIPER shows the decoded name and the name as stored. Windows records programs started from Explorer (Start menu, desktop, folders) in UserAssist; a program started another way may not be listed, and an entry can stay after the program is removed. Prefetch files are per computer, not per user: they keep a run count and up to 8 run times (1 on Windows 7 and earlier), and the files the program loaded. Run counts and times are as stored (UTC).',
        },
        recent_file: {
            icon: '📄', label: 'Recent files', one: 'entry', many: 'entries', from: 'built from NTUSER.DAT (RecentDocs), shortcut files (Recent, Office Recent, Desktop, Start Menu) and jump lists',
            cats: [['all', 'All'], ['recentdocs', 'RecentDocs'], ['lnk', 'Shortcut files'], ['jumplist', 'Jump lists']],
            cols: [['name', 'Name'], ['path', 'Full path', 'mono'], ['time', 'Time', 'time'], ['source', 'Source'], ['user', 'User']],
            look: 'name',
            note: 'RecentDocs keeps the name of a file or folder the user opened, not its full path; its only time is when Windows last changed the key (UTC), shown only for the entry at position 0 of that key. For a shortcut file the time is when the shortcut file was last modified (file system time); the target\'s own times, volume serial and path are in the preview as the shortcut stored them. The full path of a RecentDocs entry comes from the shortcut with the same name in Recent, when there is one. For an automatic jump list the time is the last-used time in its DestList (UTC); a custom jump list stores no time per item, so its time is when the jump list file was last modified. A jump list is named by the AppID of its program; VIPER shows the AppID and does not translate it.',
        },
        recycled_file: {
            icon: '🗑️', label: 'Recycle Bin', one: 'item', many: 'items', from: 'built from $Recycle.Bin ($I and $R files) on every partition',
            cats: [['all', 'All'], ['present', '$R still there'], ['gone', '$R not there'], ['r_only', '$R only']],
            cols: [['name', 'Name'], ['path', 'Original path (as stored)', 'mono'], ['deleted', 'Deleted', 'time'], ['size', 'Size (bytes)', 'num'], ['user', 'User'], ['r', '$R']],
            look: 'path',
            note: 'Each $I file holds the original path, size and deleted time (UTC) of one item sent to the Recycle Bin; its $R file holds the content. An item emptied from the Recycle Bin is usually no longer listed here. The user is the SID folder the item is in, named from SAM or ProfileList when VIPER found that SID.',
        },
        web_visit: {
            icon: '🌐', label: 'Web history', one: 'visit', many: 'visits', from: WEB_FROM, group: WEB_GROUP, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['title', 'Page title'], ['url', 'URL', 'mono'], ['time', 'Visit time', 'time'], ['browser', 'Browser'], ['profile', 'Profile'], ['user', 'User']],
            look: 'url',
            note: 'One row per visit the browser kept. Chromium-family browsers store visit times as WebKit time (microseconds since 1601-01-01, UTC); Firefox as PRTime (microseconds since 1970-01-01, UTC); the raw value is kept with each time. Browsers delete older visits on their own schedule, and private / incognito windows are not saved here. Transition and visit type names are the browser\'s own, shown with the stored number. ' + WEB_COPY,
        },
        web_search: {
            icon: '🔎', label: 'Web searches', one: 'search', many: 'searches', from: 'built from read-only copies of Chromium-family History databases (keyword_search_terms)', group: WEB_GROUP, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['term', 'Search term'], ['url', 'Search results URL', 'mono'], ['time', 'Results page last visited', 'time'], ['browser', 'Browser'], ['profile', 'Profile'], ['user', 'User']],
            look: 'term',
            note: 'Search terms typed into the address bar of a Chromium-family browser. The browser stores no time for the term itself; the time shown is when the search results page was last visited (urls.last_visit_time, UTC). Firefox keeps no search terms in places.sqlite; text typed into its search bar is in formhistory.sqlite and is listed under Form data (field name searchbar-history), with the value hidden until revealed. ' + WEB_COPY,
        },
        web_cookie: {
            icon: '🍪', label: 'Cookies', one: 'cookie', many: 'cookies', from: 'built from read-only copies of Chromium-family Cookies databases and Firefox cookies.sqlite', group: WEB_GROUP, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['host', 'Host'], ['name', 'Cookie name', 'mono'], ['path', 'Path', 'mono'], ['time', 'Created', 'time'], ['expires', 'Expires', 'time'], ['last', 'Last accessed', 'time'], ['browser', 'Browser'], ['user', 'User']],
            look: 'host',
            note: 'Host, name, path and times are listed; the cookie value stays hidden until you reveal it, and each reveal is logged (ids only, not the value). Newer Chromium-family browsers store the value encrypted (AES, with a key protected by Windows DPAPI in the Local State file); VIPER shows those stored bytes as hex and does not decrypt them. Times are as stored: WebKit time in Chromium (UTC); PRTime in Firefox (UTC), whose expiry is in seconds (older versions) or milliseconds (newer), as the preview says. A cookie with no expiry is a session cookie. Saved passwords are not read. ' + WEB_COPY,
        },
        web_autofill: {
            icon: '📝', label: 'Form data', one: 'entry', many: 'entries', from: 'built from read-only copies of Chromium-family Web Data databases (autofill) and Firefox formhistory.sqlite', group: WEB_GROUP, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['name', 'Field name', 'mono'], ['time', 'Last used', 'time'], ['first', 'First used', 'time'], ['count', 'Times used', 'num'], ['browser', 'Browser'], ['user', 'User']],
            look: 'name',
            note: 'Text the browser saved for web form fields, by the field\'s name on the page. The value stays hidden until you reveal it, and each reveal is logged (ids only, not the value). Chromium times are Unix seconds (UTC); Firefox times are PRTime (UTC). Saved addresses, payment cards and passwords are not read. ' + WEB_COPY,
        },
        web_bookmark: {
            icon: '🔖', label: 'Bookmarks', one: 'bookmark', many: 'bookmarks', from: 'built from Chromium-family Bookmarks files and read-only copies of Firefox places.sqlite', group: WEB_GROUP, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['name', 'Name'], ['url', 'URL', 'mono'], ['folder', 'Folder'], ['time', 'Added', 'time'], ['browser', 'Browser'], ['user', 'User']],
            look: 'url',
            note: 'Added times are as stored: WebKit time in a Chromium Bookmarks file, PRTime in Firefox (both UTC). Firefox tags are not listed as bookmarks. A bookmark can be synced from another device. ' + WEB_COPY,
        },
        web_download: {
            icon: '⬇️', label: 'Downloads', one: 'download', many: 'downloads', from: WEB_FROM, hideEmptyCats: true,
            cats: BROWSER_CATS,
            cols: [['name', 'File name'], ['url', 'URL', 'mono'], ['path', 'Saved to', 'mono'], ['time', 'Start time', 'time'], ['size', 'Size (bytes)', 'num'], ['onImage', 'Saved file on the image'], ['browser', 'Browser'], ['user', 'User']],
            look: 'url',
            note: 'Downloads the browser kept in its history. "Saved file on the image" looks up the saved path on the Windows partition only when the path is on the Windows drive letter (from SystemRoot); a file on another drive is not looked up. When the saved file is found on NTFS, its Zone.Identifier stream (zone, referrer and host URL as Windows recorded them) is read. Danger type and interrupt reason are the browser\'s stored numbers, not interpreted. ' + WEB_COPY,
        },
    };
    const BASIS = 'Times are shown as stored, with their basis: registry and shortcut times (FILETIME) are UTC; file system times are UTC on NTFS and the computer\'s local clock on FAT / exFAT; setupapi.dev.log and NetworkList dates are the local time of the computer. Local times are not converted. Point at a time to see its raw value. Values are as stored; VIPER does not decide what they mean.';
    const SORTS = [['seq', 'As read'], ['title', 'Name'], ['time', 'Time']];
    const SRC_STATE = { read: 'Read', not_found: 'Not found', error: 'Could not be read' };
    const LOGONS_WHY = 'Not read in this version. Sign-in events come from the Windows event logs, which a later version reads. Each user\'s last sign-in and sign-in count, as stored in the SAM hive, are under Users.';
    /** Sources for one kind (or all) that could not be read. */
    const errSources = (sm, kind) => ((sm && sm.sources) || []).filter(x => x.status === 'error' && (!kind || (x.kinds || []).includes(kind)));

    const isArtView = (v) => typeof v === 'string' && v.startsWith('art:') && !!KIND[v.slice(4)];

    const prev = {
        view: UI.prototype._paintView, onFs: UI.prototype._onFs, fsov: UI.prototype._fillFsOverview,
        click: UI.prototype._onClickExt, change: UI.prototype._onChangeExt,
    };

    Object.assign(UI.prototype, {

        // ── summary cache (per image) ──────────────────────────────────

        _aSumNow(id) { return (this._aSums && this._aSums.get(id)) || null; },
        async _aSum(id, force) {
            if (!this._aSums) this._aSums = new Map();
            let r;
            try { r = await this.m.artSummary(id, force); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
            const before = this._aNavKey(this._aSums.get(id));
            this._aSums.set(id, r);
            if (this._alive() && id === this.st.imageId && before !== this._aNavKey(r)) this._paintNav();
            return r;
        },
        _aSumSoon(id) {
            if (!this._aPend) this._aPend = new Set();
            if (this._aPend.has(id)) return;
            this._aPend.add(id);
            Promise.resolve().then(() => this._aSum(id)).catch(() => {}).then(() => this._aPend.delete(id));
        },
        _aNavKey(s) {
            if (!s) return 'x';
            const sm = s.result;
            return JSON.stringify([!!s.ok, !!sm, sm && sm.state, sm && sm.counts, sm && sm.kinds && Object.keys(sm.kinds).map(k => sm.kinds[k].state), !!s.job]);
        },
        _aRunning(id) { return !!this.m.artJob(id); },

        /** Where one kind stands: { st, k, sm, count, reason } — st: error | noindex | building | running | unread | no_windows | not_found | kind_error | list */
        _aState(id, kind, s) {
            if (!s || !s.ok) return { st: 'error', reason: (s && s.error) || 'The Windows artifacts could not be opened.' };
            const sm = s.result;
            if (!sm) return { st: 'noindex' };
            if (this.m.fsJobs(id).index) return { st: 'building', sm };
            const k = (sm.kinds || {})[kind] || null;
            const count = ((sm.counts || {})[kind] || {}).all || 0;
            const running = this._aRunning(id);
            if (!k && !count) {
                if (sm.state === 'done' && Array.isArray(sm.windows) && !sm.windows.length) return { st: running ? 'running' : 'no_windows', sm, reason: 'No Windows folder was found on this image.' };
                if (sm.state === 'done' && sm.kinds && Object.keys(sm.kinds).length) return { st: running ? 'running' : 'unread', sm, reason: 'The last read was made by an earlier version of VIPER that did not read this part. Choose Re-read.' };
                return { st: running ? 'running' : 'unread', sm, reason: sm.error || null };
            }
            if (k && k.state === 'no_windows') return { st: running ? 'running' : 'no_windows', sm, k, reason: k.reason };
            if (k && k.state === 'not_found' && !count) return { st: running ? 'running' : 'not_found', sm, k, reason: k.reason };
            if (k && k.state === 'error' && !count) return { st: running ? 'running' : 'kind_error', sm, k, reason: k.reason };
            return { st: 'list', sm, k, count };
        },

        // ── nav ─────────────────────────────────────────────────────────

        _artNavItem(key, label, item, im) {
            if (key === 'logons') return this._logonsNavItem(label, item, im);
            const kind = NAV[key];
            if (!kind || !im) return null;
            const K = KIND[kind];
            const attrs = `data-cp-act="view" data-view="art:${kind}"`;
            const active = this.st.view === 'art:' + kind || (!!K.group && K.group.some(([k]) => this.st.view === 'art:' + k));
            const title = `${K.label}: ${K.from}`;
            const muted = (count, why) => item(attrs, label, count, why, active, false).replace('class="mp-nav-item ', 'class="mp-nav-item cp-nav-muted ');
            const s = this._aSumNow(im.id);
            if (!s) { this._aSumSoon(im.id); return item(attrs, label, '…', title, active, false); }
            const A = this._aState(im.id, kind, s);
            switch (A.st) {
                case 'error': return muted('—', A.reason);
                case 'noindex': return muted('—', 'Build the file list first. Windows artifacts are read right after it.');
                case 'building': case 'running': return item(attrs, label, '…', title, active, false);
                case 'unread': return muted('not read', A.reason ? 'Not read: ' + A.reason : 'Not read yet.');
                case 'no_windows': return active ? muted('—', A.reason) : '';
                case 'not_found': return muted('not found', A.reason);
                case 'kind_error': return muted('not read', A.reason);
                default:
                    if (this._aRunning(im.id)) return item(attrs, label, '…', `${title} · being read again; ${n(A.count)} from the last read`, active, false);
                    return item(attrs, label, n(A.count), title, active, false);
            }
        },

        /** Sign-ins: event logs are not read in this version (disabled, says why); hidden when the image has no Windows. */
        _logonsNavItem(label, item, im) {
            if (!im) return null;
            const s = this._aSumNow(im.id);
            const sm = s && s.ok && s.result;
            if (sm && sm.state === 'done' && Array.isArray(sm.windows) && !sm.windows.length) return '';
            return item('data-cp-nav="logons"', label, '—', LOGONS_WHY, false, true);
        },

        // ── view ────────────────────────────────────────────────────────

        _paintView(main, o, tok) {
            if (isArtView(this.st.view)) {
                const kind = this.st.view.slice(4);
                this._ast(o.image.id, kind);   // before the dock, so its lookup is this kind's
                this._paintDock(o.image);
                return this._paintArt(main, o.image, kind, tok);
            }
            return prev.view.call(this, main, o, tok);
        },

        _ast(id, kind) {
            if (!this._aS || this._aS.imageId !== id || this._aS.kind !== kind) {
                this._aS = { imageId: id, kind, cat: 'all', q: '', sort: 'seq', desc: false, rows: [], total: 0, loading: false, err: null, tok: 0,
                    sel: null, rec: null, gone: false, provOpen: false, secret: null, look: null, lookTok: 0 };
            }
            return this._aS;
        },

        async _paintArt(main, d, kind, tok) {
            const id = d.id;
            const K = KIND[kind];
            const A = this._ast(id, kind);
            main.innerHTML = '<div class="mp-pane"><div class="mp-sub">Opening…</div></div>';
            const s = await this._aSum(id);
            if (tok !== this._paintTok || !main.isConnected || !this._alive()) return;
            const S = this._aState(id, kind, s);
            const sm = S.sm;
            const running = this._aRunning(id);
            const count = S.st === 'list' ? S.count : 0;
            const head = `<div class="cp-fshead"><h2>${K.icon} ${esc(K.label)}</h2>
                <span class="mp-sub">${S.st === 'list' ? `${n(count)} ${esc(count === 1 ? K.one : K.many)} · ` : ''}${esc(K.from)}</span>
                <div class="mp-spacer"></div>
                ${running ? `<span class="mp-sub" data-cp-aprog>${esc(this._aProgText(id))}</span><button class="mp-btn mp-btn-quiet" data-cp-act="a-stop">Stop</button>` : ''}
                ${sm && !running && S.st !== 'building' ? `<button class="mp-btn mp-btn-quiet" data-cp-act="a-read" data-reread="1" title="Read the registry hives and related files of this image again">Re-read</button>` : ''}
                <span class="mp-chip cp-prov" title="Where these come from">E01 · ${esc(d.label)}</span></div>`;
            let body;
            switch (S.st) {
                case 'error': body = `<div class="cp-errbox">${esc(S.reason)}</div>`; break;
                case 'noindex': body = `<div class="mp-sub">The file list of this image has not been built yet. Windows artifacts are read right after it is built.</div>
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-act="view" data-view="fs">Open the File system</button></div>`; break;
                case 'building': body = '<div class="mp-sub">The file list is being built. Windows artifacts are read right after it is finished.</div>'; break;
                case 'running': body = '<div class="mp-sub">Reading the registry hives and related files of this image…</div>'; break;
                case 'unread': body = `<div class="mp-sub">Not read yet.${S.reason ? ' The last read did not finish: ' + esc(S.reason) : ''}</div>
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-act="a-read">Read Windows artifacts</button></div>`; break;
                case 'no_windows': body = `<div class="mp-sub">${esc(S.reason || 'No Windows folder was found on this image.')} VIPER looked for \\Windows\\System32 on every partition it could read.</div>`; break;
                case 'not_found': body = `<div class="mp-sub">${esc(S.reason)}</div>${this._aSourcesHtml(sm, kind, true)}`; break;
                case 'kind_error': body = `<div class="cp-errbox">${esc(S.reason || 'The sources could not be read.')}</div>${this._aSourcesHtml(sm, kind, true)}
                    <div class="cp-actions"><button class="mp-btn" data-cp-act="a-read" data-reread="1">Re-read</button></div>`; break;
                default: body = this._aListShell(A, K, sm, kind);
            }
            const banner = sm && (sm.state === 'failed' || sm.state === 'stopped') && S.st === 'list'
                ? `<div class="mp-caveat">${sm.state === 'stopped' ? 'The last read was stopped.' : 'The last read did not finish' + (sm.error ? ': ' + esc(sm.error) : '.')} The records below are from the read before it${sm.at ? ' (' + esc(fmtUtc(sm.at)) + ')' : ''}.</div>` : '';
            const probs = S.k && S.k.problems && S.k.problems.length
                ? `<div class="mp-caveat">${S.k.problems.map(p => esc(p)).join('<br>')}</div>` : '';
            const errs = S.st === 'list' ? errSources(sm, kind) : [];
            const partial = errs.length
                ? `<div class="mp-caveat cp-apartial">${n(errs.length)} source${errs.length === 1 ? '' : 's'} for this list could not be read; the records below are from the sources that could.${this._aSourcesHtml(sm, kind, false)}</div>` : '';
            main.innerHTML = `<div class="cp-fs cp-art">${head}${banner}${probs}${partial}<div class="cp-abody">${body}</div></div>`;
            if (S.st === 'list') this._aLoad(false);
        },

        _aListShell(A, K, sm, kind) {
            const c = (sm.counts || {})[kind] || {};
            const cats = K.hideEmptyCats ? K.cats.filter(([k]) => k === 'all' || k === A.cat || c[k]) : K.cats;
            const seg = cats.length ? `<div class="mp-seg">${cats.map(([k, l]) => `<button class="${A.cat === k ? 'is-on' : ''}" data-cp-act="a-cat" data-cat="${k}">${esc(l)} <span class="cp-acount">${n(k === 'all' ? c.all : c[k])}</span></button>`).join('')}</div>` : '';
            const group = K.group ? `<div class="mp-seg cp-agroup">${K.group.map(([k, l]) => `<button class="${k === kind ? 'is-on' : ''}" data-cp-act="view" data-view="art:${k}">${esc(l)} <span class="cp-acount">${n(((sm.counts || {})[k] || {}).all)}</span></button>`).join('')}</div>` : '';
            return `${group}<div class="cp-ctools">${seg}<div class="mp-spacer"></div>
                    <input type="search" class="cp-csearch" data-cp-aq placeholder="Contains…" value="${esc(A.q)}">
                    <select class="mp-select" data-cp-asort title="Sort">${SORTS.map(([s, l]) => `<option value="${s}" ${A.sort === s ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="a-dir" title="Reverse the order">${A.desc ? '▾' : '▴'}</button></div>
                <div class="cp-asplit">
                    <div class="cp-listbox"><div class="cp-lscroll" data-cp-arows><div class="cp-pad mp-sub">Loading…</div></div><div class="cp-lfoot" data-cp-afoot></div></div>
                    <div class="cp-detail" data-cp-adetail></div>
                </div>
                <div class="mp-caveat">${K.note ? esc(K.note) + ' ' : ''}${esc(BASIS)}</div>`;
        },

        _aProgText(id) {
            const j = this.m.artJob(id);
            const p = j && j.p;
            if (p && p.steps) return `Reading: step ${p.step} of ${p.steps}${p.what ? ' (' + p.what + (p.vol != null ? ', P' + p.vol : '') + ')' : ''}`;
            return 'Reading…';
        },

        // ── list ────────────────────────────────────────────────────────

        async _aLoad(append) {
            const A = this._aS;
            if (!A) return;
            const t = ++A.tok;
            A.loading = true;
            const r = await this.m.artifactsList(A.imageId, { kind: A.kind, cat: A.cat, q: A.q, sort: A.sort, desc: A.desc, offset: append ? A.rows.length : 0, limit: PAGE });
            if (t !== A.tok || this._aS !== A || !this._alive()) return;
            A.loading = false;
            if (!r || !r.ok || !r.result) { A.err = (r && r.error) || 'The list could not be read.'; if (!append) { A.rows = []; A.total = 0; } }
            else { A.err = null; A.total = r.result.total || 0; A.rows = append ? A.rows.concat(r.result.rows || []) : (r.result.rows || []); }
            if (A.sel && !A.rec) {
                A.rec = A.rows.find(x => x.rid === A.sel) || null;
                if (!A.rec) {
                    const g = await this.m.artifactsGet(A.imageId, [A.sel]);
                    if (this._aS !== A) return;
                    A.rec = (g && g.ok && Array.isArray(g.result) && g.result[0]) || null;
                    A.gone = !A.rec;
                }
            }
            this._aPaintRows();
            this._aPaintDetail();
            if (A.rec && !A.look) this._aAutoLook(A);
        },

        _aPaintRows() {
            const A = this._aS;
            const slot = this._qm('[data-cp-arows]');
            if (!A || !slot) return;
            const K = KIND[A.kind];
            const foot = this._qm('[data-cp-afoot]');
            if (A.err) { slot.innerHTML = `<div class="cp-errbox">${esc(A.err)}</div>`; if (foot) foot.textContent = ''; return; }
            if (!A.rows.length) {
                slot.innerHTML = `<div class="cp-pad mp-sub">${A.q ? `No ${esc(K.many)} contain “${esc(A.q)}”.` : A.cat !== 'all' ? `0 ${esc(K.many)} in this group.` : `0 ${esc(K.many)}.`}</div>`;
                if (foot) foot.textContent = '';
                return;
            }
            const head = K.cols.map(([, h, t]) => `<th class="${t === 'num' ? 'cp-num' : ''}">${esc(h)}</th>`).join('');
            const rows = A.rows.map(r => {
                const fl = this.m.isArtFlagged(A.imageId, r.rid);
                const nt = this.m.artNoteOf(A.imageId, r.rid);
                return `<tr class="cp-row ${A.sel === r.rid ? 'is-sel' : ''}" data-cp-act="a-sel" data-rid="${esc(r.rid)}">
                    ${K.cols.map(([c, , t]) => `<td class="${t === 'num' ? 'cp-num' : ''}">${this._aCell(r, c, t)}</td>`).join('')}
                    <td class="cp-acts"><button class="cp-ib ${fl ? 'is-on' : ''}" data-cp-act="a-flag" data-rid="${esc(r.rid)}" title="${fl ? 'Remove your flag' : 'Flag (for the report)'}">⚑</button><button class="cp-ib ${nt ? 'is-on' : ''}" data-cp-act="a-note" data-rid="${esc(r.rid)}" title="Note">✎</button></td></tr>`;
            }).join('');
            slot.innerHTML = `<table class="cp-table cp-ltable"><thead><tr>${head}<th></th></tr></thead><tbody>${rows}</tbody></table>
                ${A.rows.length < A.total ? `<div class="cp-more"><button class="mp-btn" data-cp-act="a-more">Show more (${n(A.total - A.rows.length)} left)</button></div>` : ''}`;
            if (foot) foot.textContent = `${n(A.rows.length)} of ${n(A.total)} shown`;
        },

        _aCell(r, c, t) {
            const v = (r.cols || {})[c];
            if (t === 'time') return v ? this._aTime(v, true) : NOVAL;
            if (v == null || v === '') return NOVAL;
            if (c === 'name' && r.kind === 'installed_program' && r.cols.nameFromKey) return `${esc(v)} <span class="cp-chip cp-chip-info" title="No DisplayName value; the key name is shown">key name</span>`;
            if (t === 'mono') return `<span class="mp-mono mp-break">${esc(v)}</span>`;
            if (t === 'num') return esc(n(v));
            return `<span class="mp-break">${esc(v)}</span>`;
        },

        /** A stored time with its basis. short: list cell (basis as a suffix only). */
        _aTime(t, short) {
            if (!t) return NOVAL;
            const tip = `${t.basisLabel || ''}${t.raw != null ? ' · raw ' + t.raw : ''}`;
            let s;
            if (t.basis === 'utc' && t.ms != null) s = ymdhms(new Date(Number(t.ms))) + ' UTC';
            else if (t.basis === 'local' && t.display) s = t.display + (short ? ' (local)' : ' (local time, as stored)');
            else if (t.basis === 'unknown' && t.display) s = t.display + (short ? ' (basis?)' : ' (time basis not known)');
            else return `<span class="cp-time" title="${esc(tip)}">raw ${esc(t.raw == null ? '' : t.raw)} <span class="mp-novalue">not read as a date</span></span>`;
            return `<span class="cp-time" title="${esc(tip)}">${esc(s)}</span>`;
        },

        // ── preview ─────────────────────────────────────────────────────

        _aPaintDetail() {
            const A = this._aS;
            const slot = this._qm('[data-cp-adetail]');
            if (!A || !slot) return;
            if (!A.sel) { slot.innerHTML = '<div class="mp-sub">Choose a row to see how VIPER built it, where each value came from and the raw source.</div>'; return; }
            const r = A.rec;
            if (!r) {
                slot.innerHTML = A.gone
                    ? '<div class="mp-sub">This record is not in the current read of this image. If you marked it, your mark keeps the copy listed when you marked it (see ⚑ Flagged / ✎ Notes).</div>'
                    : '<div class="mp-sub">Opening…</div>';
                return;
            }
            const p = r.prov || {};
            const fl = this.m.isArtFlagged(A.imageId, r.rid);
            const nt = this.m.artNoteOf(A.imageId, r.rid);
            const chips = [
                p.fileDeleted ? '<span class="cp-chip cp-chip-del" title="Read from a deleted entry; its content may still have been overwritten">source deleted</span>' : '',
                p.dirty ? '<span class="cp-chip cp-chip-warn" title="The hive had changes in its transaction logs (.LOG1/.LOG2) that VIPER did not apply">hive changes not applied</span>' : '',
            ].join('');
            const fields = (r.fields || []).map(f => this._aFieldRow(A, r, f)).join('');
            const notes = (r.notes || []).map(x => `<div class="mp-caveat">${esc(x)}</div>`).join('');
            const raw = (r.raw || []).map(x => this._aRawHtml(x)).join('');
            slot.innerHTML = `<div class="cp-dhead"><div class="cp-dname"><b class="mp-break">${esc(r.title || '')}</b> ${chips}</div>
                    <button class="cp-ib ${fl ? 'is-on' : ''}" data-cp-act="a-flag" data-rid="${esc(r.rid)}" title="${fl ? 'Remove your flag' : 'Flag (for the report)'}">⚑</button>
                    <button class="cp-ib ${nt ? 'is-on' : ''}" data-cp-act="a-note" data-rid="${esc(r.rid)}" title="Note">✎</button></div>
                ${this._aProvHtml(r, A.provOpen)}
                ${nt ? `<div class="mp-sub">Your note: ${esc(nt)}</div>` : ''}
                <div class="cp-sec">How VIPER built this row</div>
                <table class="cp-table"><thead><tr><th>Field</th><th>Value</th><th>Source</th><th></th></tr></thead><tbody>${fields}</tbody></table>
                ${notes}
                ${raw}
                <div class="cp-actions">
                    <button class="mp-btn" data-cp-act="a-openfs" data-id="${esc(p.entryId == null ? '' : p.entryId)}" ${p.entryId == null ? 'disabled' : ''}>Open ${r.raw && r.raw.some(x => x && x.hive) ? 'hive' : 'source'} in File system</button>
                    ${(r.links || []).filter(l => l && l.entryId != null).map(l => `<button class="mp-btn" data-cp-act="a-openfs" data-id="${esc(l.entryId)}">${esc(l.label || 'Open in File system')}</button>`).join('')}
                    <button class="mp-btn ${fl ? '' : 'mp-btn-accent'}" data-cp-act="a-flag" data-rid="${esc(r.rid)}">${fl ? '⚑ Remove your flag' : '⚑ Flag for the report'}</button>
                </div>
                <div class="mp-caveat">Flagged records go to the Evidence tab when you push flagged items (⚑ Flagged). Times: ${esc(BASIS)}</div>`;
        },

        _aFieldRow(A, r, f) {
            let val;
            if (f.secret) {
                const s = A.secret && A.secret.rid === r.rid ? A.secret : null;
                val = s
                    ? `<code class="cp-asecret mp-break">${esc(s.text)}</code>
                       <div class="mp-sub">Shown as stored. Revealed by ${esc(s.by || 'unknown')} at ${esc(fmtUtc(s.at))}; logged in the case audit.</div>
                       <button class="mp-btn mp-btn-quiet" data-cp-act="a-hide">Hide</button>`
                    : `${esc(f.value || '')} <button class="mp-btn mp-btn-quiet" data-cp-act="a-secret" data-rid="${esc(r.rid)}" title="Shown as stored (VIPER does not decrypt it). The reveal is logged in the case audit.">Reveal ${esc(f.reveal || 'key material')} (logged)</button>`;
            } else if (f.time) val = `${this._aTime(f.time, false)}<div class="mp-sub">${esc(f.time.basisLabel || '')}</div>`;
            else val = f.value == null ? NOVAL : `<span class="mp-break">${esc(f.value)}</span>`;
            const look = !f.secret && !f.time && f.value != null && String(f.value).trim()
                ? `<button class="cp-ib cp-alook" data-cp-act="a-look" data-v="${esc(f.value)}" title="Look for this exact value in the Windows artifacts of every disk image in this case">⌕</button>` : '';
            return `<tr><th>${esc(f.label || '')}</th><td>${val}${f.note ? `<div class="mp-sub">${esc(f.note)}</div>` : ''}</td>
                <td><span class="mp-mono mp-break">${f.src ? esc(f.src) : NOVAL}</span></td><td>${look}</td></tr>`;
        },

        /** E01 provenance chip (spec 7.2): collapsed one line; expanded every part, "no value" where missing. */
        _aProvHtml(r, open) {
            const p = r.prov || {};
            const full = p.fullPath || '';
            const parts = full.split('\\').filter(Boolean);
            const short = parts.length > 2 ? '…\\' + parts.slice(-2).join('\\') : full;
            const copy = `P${r.vol == null ? '?' : r.vol} ${full}`;
            const chip = `<button class="mp-chip cp-prov cp-provbtn" data-cp-act="a-prov" title="Where this came from (choose for details)">E01 P${esc(r.vol == null ? '?' : r.vol)} ${esc(short || 'no value')}</button>`;
            if (!open) return `<div>${chip}</div>`;
            const v = (x) => (x == null || x === '' ? NOVAL : esc(x));
            const parser = p.parser ? `${p.parser.name || ''} ${p.parser.version || ''}`.trim() : null;
            return `<div class="cp-provx">${chip}
                <table class="mp-kv">
                    <tr><th>Image</th><td>${v(p.imageName)}</td></tr>
                    <tr><th>Partition</th><td>${v(`P${r.vol == null ? '?' : r.vol}${p.volumeLabel ? ' · ' + p.volumeLabel : ''}`)}</td></tr>
                    <tr><th>Full path</th><td><span class="mp-mono mp-break">${v(full)}</span>${p.fileDeleted ? ' <span class="cp-chip cp-chip-del">deleted entry</span>' : ''}</td></tr>
                    <tr><th>Entry</th><td>${v(p.entryRef != null ? p.entryRef : p.entryId)}</td></tr>
                    <tr><th>Record</th><td><span class="mp-mono mp-break">${v(p.recordLocator)}</span></td></tr>
                    ${p.alsoFrom ? `<tr><th>Also from</th><td><span class="mp-mono mp-break">${esc(p.alsoFrom)}</span></td></tr>` : ''}
                    <tr><th>Parser</th><td>${v(parser)}</td></tr>
                    <tr><th>Read at</th><td>${v(p.parsedAt ? fmtUtc(p.parsedAt) : null)}</td></tr>
                </table>
                <div class="cp-actions"><button class="mp-btn mp-btn-quiet" data-cp-act="copy" data-v="${esc(copy)}" title="${esc(copy)}">Copy path</button>
                    <button class="mp-btn mp-btn-quiet" data-cp-act="a-openfs" data-id="${esc(p.entryId == null ? '' : p.entryId)}" ${p.entryId == null ? 'disabled' : ''}>Open in File system</button></div></div>`;
        },

        _aRawHtml(x) {
            if (!x) return '';
            if (x.hive) {
                const lw = x.lastWritten && x.lastWritten.ms != null ? ymdhms(new Date(Number(x.lastWritten.ms))) + ' UTC' : null;
                const vals = (x.values || []).map(v => `<tr><td class="mp-mono mp-break">${esc(v.name)}</td><td class="mp-mono">${esc(v.type || '')}</td><td class="mp-mono mp-break">${esc(v.text)}</td></tr>`).join('');
                return `<div class="cp-araw"><div class="cp-sec">Registry key (raw, read-only)</div>
                    <div class="cp-arawh mp-mono mp-break">${esc(x.hive)} · ${esc(x.key || '')}</div>
                    <div class="mp-sub">Hive file ${esc(x.path || '')} · key last written ${lw ? esc(lw) : NOVAL}${x.lastWritten && x.lastWritten.raw ? ' · raw ' + esc(x.lastWritten.raw) : ''}</div>
                    ${vals ? `<table class="cp-table"><thead><tr><th>Name</th><th>Type</th><th>Data (as stored)</th></tr></thead><tbody>${vals}</tbody></table>` : '<div class="mp-sub">This key has no values.</div>'}</div>`;
            }
            return `<div class="cp-araw"><div class="cp-sec">${esc(x.file || 'File')} (raw, read-only)</div>
                <div class="cp-arawh mp-mono mp-break">${esc(x.path || '')}${x.line != null ? ' · line ' + esc(x.line) : ''}</div>
                <pre class="cp-pre">${esc(x.text || '')}</pre></div>`;
        },

        // ── dock: case-wide lookup ─────────────────────────────────────

        _dockExtHtml(d) {
            if (!d || !isArtView(this.st.view)) return '';
            return `<div class="mp-dock-h">Also in this case</div>
                <div class="mp-dock-lead">The same value in the Windows artifacts of every E01 disk image in this case: exact value, letter case ignored. Phone extractions are not searched.</div>
                <div data-cp-artdock>${this._aDockInner()}</div>`;
        },

        _aDockInner() {
            const A = this._aS;
            const L = A && A.look;
            if (!L) return '<div class="mp-ins"><div class="mp-ins-x">Choose a row, or ⌕ beside a value.</div></div>';
            const head = `<div class="mp-ins-t">“${esc(L.value)}”</div>`;
            if (L.loading) return `<div class="mp-ins">${head}<div class="mp-ins-x">Looking…</div></div>`;
            const r = L.res;
            if (!r || !r.ok) return `<div class="mp-ins">${head}<div class="mp-ins-x">${esc((r && r.error) || 'The lookup could not be run.')}</div></div>`;
            const hits = [];
            for (const g of r.results || []) {
                const rows = (g.rows || []).filter(x => !(g.imageId === A.imageId && x.rid === A.sel));
                if (rows.length) hits.push(Object.assign({}, g, { rows }));
            }
            const total = this.m.images().length;
            const skipped = r.skipped || [];
            const searched = `Searched ${n(Math.max(0, total - skipped.length))} of ${n(total)} disk image${total === 1 ? '' : 's'}.`;
            const skip = skipped.length ? `<div class="mp-ins-x">Not searched: ${skipped.map(s => esc(s.label || s.imageId) + (s.reason === 'no_index' ? ' (file list not built)' : ' (could not be read)')).join(', ')}.</div>` : '';
            if (!hits.length) return `<div class="mp-ins">${head}<div class="mp-ins-x">No other record in this case has this exact value. ${esc(searched)}</div>${skip}</div>`;
            return `<div class="mp-ins">${head}<div class="mp-ins-x">${esc(searched)}</div>${skip}</div>` + hits.map(g => `<div class="mp-ins">
                <div class="mp-ins-t">${esc(g.label || g.imageId)}${g.imageId === A.imageId ? ' (this image)' : ''}</div>
                ${g.rows.map(x => `<div class="cp-alookrow"><button class="mp-link" data-cp-act="a-goto" data-img="${esc(g.imageId)}" data-kind="${esc(x.kind)}" data-rid="${esc(x.rid)}">${esc((KIND[x.kind] || {}).label || x.kind)} · ${esc(x.title || '')}</button>
                    <div class="mp-ins-x">P${esc(x.vol == null ? '?' : x.vol)} · same value in: ${esc((x.labels || []).join(', '))}</div></div>`).join('')}</div>`).join('');
        },

        _aPaintDock() {
            const slot = this._q('[data-cp-dock]');
            const s = slot && slot.querySelector('[data-cp-artdock]');
            if (s) s.innerHTML = this._aDockInner();
        },

        _aAutoLook(A) {
            const r = A.rec;
            const K = KIND[A.kind];
            if (!r || !K) return;
            let v = (r.cols || {})[K.look];
            if (A.kind === 'os_account' && !(typeof v === 'string' && /^S-1-/i.test(v))) v = (r.cols || {}).name;
            if (v == null || typeof v === 'object' || !String(v).trim()) { A.look = null; return this._aPaintDock(); }
            return this._aLookup(A, String(v));
        },

        async _aLookup(A, value) {
            const t = ++A.lookTok;
            A.look = { value, loading: true, res: null };
            this._aPaintDock();
            const r = await this.m.artifactsLookup(value);
            if (t !== A.lookTok || this._aS !== A || !this._alive()) return;
            A.look = { value, loading: false, res: r };
            this._aPaintDock();
        },

        // ── overview card ──────────────────────────────────────────────

        async _fillFsOverview(id, tok) {
            const r = prev.fsov ? prev.fsov.call(this, id, tok) : undefined;
            this._fillArtCard(id, tok);
            return r;
        },

        async _fillArtCard(id, tok) {
            if (!this._qm(`[data-cp-artcard="${id}"]`)) return;
            const s = await this._aSum(id);
            if ((tok != null && tok !== this._paintTok) || !this._alive() || this.st.view !== 'overview' || this.st.imageId !== id) return;
            const slot = this._qm(`[data-cp-artcard="${id}"]`);
            if (slot) slot.innerHTML = this._aCardHtml(id, s);
        },

        _aCardHtml(id, s) {
            const h = '<div class="mp-card-h">Windows artifacts (registry and related files)</div>';
            if (!s || !s.ok) return h + `<div class="cp-errbox">${esc((s && s.error) || 'The Windows artifacts could not be opened.')}</div>`;
            const sm = s.result;
            if (!sm) return h + '<div class="mp-sub">Read right after the file list is built.</div>';
            if (this.m.fsJobs(id).index) return h + '<div class="mp-sub">The file list is being built. Windows artifacts are read right after it is finished.</div>';
            const running = this._aRunning(id);
            const run = running ? `<div class="cp-astate"><span class="mp-sub" data-cp-aprog>${esc(this._aProgText(id))}</span> <button class="mp-btn mp-btn-quiet" data-cp-act="a-stop">Stop</button></div>` : '';
            const kinds = sm.kinds || {};
            if (!Object.keys(kinds).length) {
                if (running) return h + run;
                return h + `<div class="mp-sub">Not read yet.${sm.error ? ' The last read did not finish: ' + esc(sm.error) : ''}</div>
                    <div class="cp-actions"><button class="mp-btn mp-btn-accent" data-cp-act="a-read">Read Windows artifacts</button></div>`;
            }
            const when = `${sm.at ? 'Read ' + esc(fmtUtc(sm.at)) : ''}${sm.parser ? ' by ' + esc(`${sm.parser.name} ${sm.parser.version}`) : ''}.`;
            const reread = running ? '' : '<button class="mp-btn mp-btn-quiet" data-cp-act="a-read" data-reread="1">Re-read</button>';
            const banner = sm.state === 'failed' || sm.state === 'stopped'
                ? `<div class="mp-caveat">${sm.state === 'stopped' ? 'The last read was stopped.' : 'The last read did not finish' + (sm.error ? ': ' + esc(sm.error) : '.')} What is listed is from the read before it.</div>` : '';
            if (!(sm.windows || []).length) {
                return h + run + banner + `<div class="mp-sub">No Windows folder (\\Windows\\System32) was found on any partition VIPER could read, so there are no Windows artifacts on this image. ${when}</div>
                    <div class="cp-actions">${reread}</div>`;
            }
            const rows = Object.keys(KIND).map(kind => {
                const K = KIND[kind];
                const k = kinds[kind] || {};
                const c = ((sm.counts || {})[kind] || {}).all || 0;
                const errs = errSources(sm, kind).length;
                const st = k.state === 'read' || c ? `${n(c)} ${esc(c === 1 ? K.one : K.many)}${errs ? ` <span class="cp-err">· ${n(errs)} source${errs === 1 ? '' : 's'} could not be read</span>` : ''}`
                    : k.state === 'not_found' ? `<span class="mp-novalue">${esc(k.reason || 'Not found')}</span>`
                    : k.state === 'error' ? `<span class="cp-err">${esc(k.reason || 'Could not be read')}</span>` : '<span class="mp-novalue">not read</span>';
                return `<tr><th>${K.icon} ${esc(K.label)}</th><td>${st}</td><td class="cp-acts"><button class="mp-link" data-cp-act="view" data-view="art:${kind}">Open</button></td></tr>`;
            }).join('');
            return h + run + banner + `<div class="mp-sub">Windows found on ${(sm.windows || []).map(w => `P${esc(w.vol)}${w.label ? ' (' + esc(w.label) + ')' : ''}`).join(', ')}. ${when}</div>
                <table class="cp-table">${rows}</table>
                ${this._aSourcesHtml(sm, null, errSources(sm, null).length > 0)}
                <div class="cp-actions">${reread}</div>`;
        },

        /** The sources looked for (hives, logs, folders) with what happened to each. kind: only those for one kind. */
        _aSourcesHtml(sm, kind, open) {
            const src = ((sm && sm.sources) || []).filter(x => !kind || (x.kinds || []).includes(kind));
            if (!src.length) return '';
            const rows = src.map(x => `<tr><td class="mp-mono mp-break">P${esc(x.vol)} ${esc(x.path || '')}</td><td>${esc(x.name || '')}${x.browser ? ' · ' + esc(x.browser) : ''}${x.user ? ' (' + esc(x.user) + ')' : ''}</td>
                <td>${esc(SRC_STATE[x.status] || x.status || '')}${x.deleted ? ' <span class="cp-chip cp-chip-del">deleted entry</span>' : ''}${x.dirty ? ' <span class="cp-chip cp-chip-warn">changes not applied</span>' : ''}</td>
                <td class="mp-break">${x.reason ? esc(x.reason) : ''}</td></tr>`).join('');
            return `<details class="cp-asrc" ${open ? 'open' : ''}><summary>Sources VIPER looked for (${n(src.length)})</summary>
                <table class="cp-table"><thead><tr><th>Partition + path</th><th>Source</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></details>`;
        },

        // ── your marks (records) ───────────────────────────────────────

        _fillArtMarks(id, which) {
            const slot = this._qm('[data-cp-artmarks]');
            if (!slot) return;
            const flaggedView = which === 'flagged';
            const items = flaggedView
                ? this.m.artFlaggedItems(id).map(x => Object.assign({}, x, { noteText: this.m.artNoteOf(id, x.rid) }))
                : this.m.artNotedItems(id);
            if (!items.length) { slot.innerHTML = ''; return; }
            const rows = items.map(x => {
                const fl = this.m.isArtFlagged(id, x.rid);
                const p = x.prov || {};
                return `<tr><td>${esc((KIND[x.kind] || {}).label || x.kind || '')}</td><td class="mp-break">${esc(x.title || x.rid)}</td>
                    <td><span class="mp-mono mp-break">P${esc(x.vol == null ? '?' : x.vol)} ${esc(p.fullPath || '')}</span></td>
                    <td class="mp-break">${x.noteText ? esc(x.noteText) : NOVAL}</td>
                    <td class="cp-acts"><button class="mp-link" data-cp-act="a-goto" data-img="${esc(id)}" data-kind="${esc(x.kind || '')}" data-rid="${esc(x.rid)}">Open record</button>
                        <button class="cp-ib ${fl ? 'is-on' : ''}" data-cp-act="a-flag" data-rid="${esc(x.rid)}" title="${fl ? 'Remove your flag' : 'Flag'}">⚑</button>
                        <button class="cp-ib ${x.noteText ? 'is-on' : ''}" data-cp-act="a-note" data-rid="${esc(x.rid)}" title="Note">✎</button></td></tr>`;
            }).join('');
            slot.innerHTML = `<div class="cp-sec">Windows artifacts</div>
                <table class="cp-table cp-ltable"><thead><tr><th>Kind</th><th>Record</th><th>Source</th><th>Your note</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
        },

        /** A record by stable id from what is on screen, or the copy kept with your mark. */
        _aRecFor(rid) {
            const id = this.st.imageId;
            const A = this._aS && this._aS.imageId === id ? this._aS : null;
            if (A) {
                if (A.rec && A.rec.rid === rid) return A.rec;
                const r = A.rows.find(x => x.rid === rid);
                if (r) return r;
            }
            return this.m.artFlaggedItems(id).concat(this.m.artNotedItems(id)).find(x => x.rid === rid) || null;
        },

        // ── events ──────────────────────────────────────────────────────

        _onArt(why, d) {
            const im = this._img();
            const mine = !!(im && d.imageId === im.id);
            if (why === 'art-progress') {
                if (!mine) return;
                const p = d.p || {};
                const j = this.m.artJob(im.id);
                const jid = j && j.jobId;
                // A new read (started here, or by itself after the file list): repaint once; then only the progress text.
                if (p.phase === 'start' || (jid && this._aJobSeen !== jid)) { this._aJobSeen = jid; return this._aRefresh(im.id); }
                const node = this._qm('[data-cp-aprog]');
                if (node) node.textContent = this._aProgText(im.id);
                return;
            }
            this._aToastDone(d, im);
            if (mine) return this._aRefresh(im.id);
        },

        _aToastDone(d, im) {
            const o = d.out || {};
            const lab = im && im.id === d.imageId ? '' : ((this.m.image(d.imageId) || {}).label || 'Disk image') + ': ';
            if (o.result === 'already_read') return;
            if (o.result === 'done') {
                if (!d.mine) return;
                const s = o.summary || {};
                const c = s.counts || {};
                const parts = Object.keys(KIND).filter(k => c[k] && c[k].all).map(k => `${n(c[k].all)} ${(KIND[k].label).toLowerCase()}`);
                return this._toast(lab + (!(s.windows || []).length ? 'Windows artifacts read: no Windows folder on this image.' : `Windows artifacts read${parts.length ? ': ' + parts.join(', ') : ''}.`), 'success');
            }
            if (o.result === 'stopped') return this._toast(lab + 'Reading Windows artifacts was stopped. Records from an earlier read, if any, are kept.', 'info');
            return this._toast(lab + 'Windows artifacts could not be read: ' + (o.error || o.result || 'unknown error'), 'error');
        },

        async _aRefresh(id) {
            const A = this._aS && this._aS.imageId === id ? this._aS : null;
            if (A) { A.rows = []; A.rec = null; A.gone = false; A.total = 0; }
            await this._aSum(id, true);
            if (!this._alive() || id !== this.st.imageId) return;
            this._paintNav();
            if (isArtView(this.st.view)) return this._paintMain();
            if (this.st.view === 'overview') return this._fillArtCard(id, this._paintTok);
        },

        _onFs(why, d) {
            const r = prev.onFs.call(this, why, d);
            const im = this._img();
            if (!im || d.imageId !== im.id) return r;
            if (why === 'flags') {
                if (isArtView(this.st.view) && this._aS && this._aS.imageId === im.id) { this._aPaintRows(); this._aPaintDetail(); }
                return r;
            }
            const p = d.p || {};
            if (d.kind === 'index' && (why === 'fs-done' || (why === 'fs-progress' && p.phase === 'start'))) {
                return Promise.resolve(r).then(() => this._aRefresh(im.id));
            }
            return r;
        },

        async _onClickExt(b, act, im, e) {
            const A = this._aS && im && this._aS.imageId === im.id ? this._aS : null;
            const rid = () => b.getAttribute('data-rid') || '';
            switch (act) {
                case 'a-sel': {
                    if (!A) return;
                    const k = rid();
                    if (A.sel === k) return;
                    A.sel = k; A.rec = A.rows.find(x => x.rid === k) || null; A.gone = false; A.secret = null; A.look = null;
                    this._aPaintRows();
                    this._aPaintDetail();
                    return this._aAutoLook(A);
                }
                case 'a-cat': if (!A) return; A.cat = b.getAttribute('data-cat') || 'all'; return this._paintMain();
                case 'a-dir': if (!A) return; A.desc = !A.desc; return this._paintMain();
                case 'a-more': b.disabled = true; return A ? this._aLoad(true) : undefined;
                case 'a-prov': if (!A) return; A.provOpen = !A.provOpen; return this._aPaintDetail();
                case 'a-hide': if (!A) return; A.secret = null; return this._aPaintDetail();
                case 'a-read': {
                    if (!im) return;
                    const reread = !!b.getAttribute('data-reread');
                    if (reread && typeof root.viperConfirm === 'function') {
                        const ok = await root.viperConfirm('Read the Windows artifacts of this image again?<br><br>The records are replaced by a new read of the registry hives and related files. Your flags and notes stay with their records.', { okText: 'Re-read' });
                        if (!ok) return;
                    }
                    b.disabled = true;
                    const r = await this.m.artifactsStart(im.id, reread);
                    if (!r || !r.ok) { this._toast((r && r.error) || 'Reading the Windows artifacts could not be started.', 'error'); b.disabled = false; }
                    return;
                }
                case 'a-stop': if (!im) return; b.disabled = true; return this.m.artCancel(im.id);
                case 'a-flag': {
                    if (!im) return;
                    const rec = this._aRecFor(rid());
                    if (rec) this.m.toggleArtFlag(im.id, rec);
                    return;
                }
                case 'a-note': {
                    if (!im) return;
                    const rec = this._aRecFor(rid());
                    if (!rec) return;
                    return this._openNote(rec, {
                        cur: this.m.artNoteOf(im.id, rec.rid),
                        label: `${(KIND[rec.kind] || {}).label || rec.kind} · ${rec.title || rec.rid}`,
                        save: (text) => this.m.setArtNote(im.id, rec, text),
                    });
                }
                case 'a-secret': {
                    if (!A || !A.rec) return;
                    const k = rid();
                    const wifi = A.rec.kind === 'wifi_network';
                    if (typeof root.viperConfirm === 'function') {
                        const msg = wifi
                            ? `Reveal the stored key material for “${esc(A.rec.title || '')}”?<br><br>It is shown exactly as stored, usually encrypted by Windows (VIPER does not decrypt it). The reveal is written to the case audit log with your name and the time.`
                            : `Reveal the stored value for “${esc(A.rec.title || '')}”?<br><br>It is shown exactly as stored; an encrypted cookie value is shown as its stored bytes (VIPER does not decrypt it). The reveal is written to the case audit log with your name and the time (not the value).`;
                        const ok = await root.viperConfirm(msg, { okText: 'Reveal (logged)' });
                        if (!ok) return;
                    }
                    const r = await this.m.artifactSecret(im.id, k);
                    if (!r || !r.ok) { this._toast((r && r.error) || (wifi ? 'The key material could not be read.' : 'The stored value could not be read.'), 'error'); return; }
                    if (this._aS !== A || A.sel !== k) return;
                    A.secret = { rid: k, text: String(r.text == null ? '' : r.text), by: r.by, at: r.at };
                    return this._aPaintDetail();
                }
                case 'a-look': if (!A) return; return this._aLookup(A, b.getAttribute('data-v') || '');
                case 'a-openfs': {
                    if (!im) return;
                    const eid = Number(b.getAttribute('data-id'));
                    if (b.getAttribute('data-id') === '' || !Number.isFinite(eid)) return;
                    const f = await this.m.fsFile(im.id, eid);
                    if (!f || !f.ok || !f.result) { this._toast((f && f.error) || 'This entry is not in the file list.', 'error'); return; }
                    const T = this._fs(im.id);
                    if (f.result.parent != null) { T.folder = Number(f.result.parent); T.folderEntry = T.byId.get(T.folder) || null; }
                    T.sel = eid; T.entry = null; T.entryErr = null; T.hexOff = 0; T.rows = [];
                    this.st.view = 'fs';
                    this._paintNav();
                    return this._paintMain();
                }
                case 'a-goto': {
                    const img = b.getAttribute('data-img') || '';
                    const kind = b.getAttribute('data-kind') || '';
                    if (!KIND[kind] || !this.m.image(img)) return;
                    if (img !== this.st.imageId) { this.st.imageId = img; this._saveState(); this._paintHead(this.m.images()); }
                    const G = this._ast(img, kind);
                    G.sel = rid(); G.rec = null; G.gone = false; G.secret = null; G.look = null; G.cat = 'all'; G.q = '';
                    this.st.view = 'art:' + kind;
                    this._paintNav();
                    return this._paintMain();
                }
                default:
                    return prev.click ? prev.click.call(this, b, act, im, e) : undefined;
            }
        },

        async _onChangeExt(e) {
            const t = e.target;
            const A = this._aS;
            if (t && t.matches && t.matches('[data-cp-aq]')) {
                if (!A) return;
                A.q = String(t.value || '').trim().slice(0, 200);
                return this._aLoad(false);
            }
            if (t && t.matches && t.matches('[data-cp-asort]')) {
                if (!A) return;
                A.sort = t.value || 'seq';
                A.desc = A.sort === 'time';
                return this._paintMain();
            }
            if (prev.change) return prev.change.call(this, e);
        },
    });

    UI.artHelpers = { NAV, KIND };
})(typeof window !== 'undefined' ? window : globalThis);
