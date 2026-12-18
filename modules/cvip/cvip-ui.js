/**
 * modules/cvip/cvip-ui.js — CVIP Submissions inside the Victims tab (ICAC cases only).
 *
 *   CvipUI.open(ctx)          show the list (the page then re-renders the Victims tab)
 *   CvipUI.isOpen(caseId)     the Victims tab shows CVIP instead of the victim list
 *   CvipUI.mount(el, ctx)     render into the tab's mount point
 *   CvipUI.leave()            leaving the tab: save the open submission, close the view
 *   CvipUI.flush()            save the open submission now (page unload)
 *
 * ctx (from case-detail): caseId(), caseNumber(), caseObj(), raw(), user(),
 *   load(key, def), save(key, value, label) → bool, audit(event, data),
 *   toast(msg, type), confirm(msg, opts) → Promise<bool>, back(), pdf(req) → Promise.
 *
 * Submissions are copies: nothing here writes to Victims, Suspects, Case Info,
 * Forensics or the profile. Victim names show only in the victim picker so the
 * detective can choose; everywhere else a child is "Child N". No keyboard
 * shortcuts. Every value shown is escaped.
 */
(function (root) {
    'use strict';
    var M = root.CvipModel;

    var st = { open: false, caseId: null, list: [], view: 'list', editId: null, dirty: false, modal: null, src: null, el: null, ctx: null, busy: false };

    /* ── helpers ───────────────────────────────────────────────────── */
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function str(v) { return v == null ? '' : String(v); }
    function clone(v) { return JSON.parse(JSON.stringify(v)); }
    function pad2(n) { return ('0' + n).slice(-2); }
    function todayIso() { var d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
    function when(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        if (isNaN(d.getTime())) return esc(iso);
        return esc(M.fmtDate(d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()));
    }
    function cut(s, n) { s = str(s); return s.length > n ? s.slice(0, n - 1) + '\u2026' : s; }
    function shown(v) {
        if (Array.isArray(v)) return v.join(', ');
        if (v && typeof v === 'object') return Object.keys(v).map(function (k) { return typeof v[k] === 'object' ? '' : v[k]; }).filter(Boolean).join(', ');
        return str(v);
    }
    var STATUS = { draft: 'Draft', exported: 'Exported', submitted: 'Submitted' };
    var SEC_ID = function (k) { return 'cvip-sec-' + k; };
    var AUDIT = {
        created: 'cvip_created', updated: 'cvip_updated', duplicated: 'cvip_duplicated', exported: 'cvip_exported',
        printed: 'cvip_printed', submitted: 'cvip_submitted', unsubmitted: 'cvip_unsubmitted', deleted: 'cvip_deleted', refreshed: 'cvip_refreshed'
    };

    function ctx() { return st.ctx; }
    function opts() { return { by: str(ctx() && ctx().user && ctx().user()) }; }
    function cur() { return st.editId ? M.byId(st.list, st.editId) : null; }
    function audit(kind, sub, extra) {
        try {
            var d = { caseNumber: str(ctx().caseNumber()), submission: sub ? sub.number : null };
            if (extra) Object.keys(extra).forEach(function (k) { d[k] = extra[k]; });
            ctx().audit(AUDIT[kind], d);
        } catch (_) { /* audit never breaks the form */ }
    }
    function toast(msg, type) { try { ctx().toast(esc(msg), type || 'info'); } catch (_) {} }
    function sources() {
        try { st.src = M.sources(ctx().raw()); } catch (_) { st.src = M.sources({}); }
        return st.src;
    }
    function load() { st.list = M.normalizeList(ctx().load(M.storeKey(st.caseId), [])); }
    /** Save the whole list. Pending edits of the open submission get one "updated" history entry. */
    function persist() {
        var sub = cur();
        if (st.dirty && sub) {
            M.touched(sub, opts());
            audit('updated', sub);
            st.dirty = false;
        }
        var ok = !!ctx().save(M.storeKey(st.caseId), st.list, 'CVIP submissions');
        if (!ok && sub) st.dirty = true;
        return ok;
    }

    /* ── public API ────────────────────────────────────────────────── */
    function open(c) {
        st.ctx = c;
        st.caseId = str(c.caseId());
        st.open = true; st.view = 'list'; st.editId = null; st.dirty = false; st.modal = null;
        load();
    }
    function isOpen(caseId) { return !!st.open && st.caseId === str(caseId); }
    function leave() {
        if (!st.open) return;
        if (st.dirty) { try { persist(); } catch (_) {} }
        st.open = false; st.view = 'list'; st.editId = null; st.modal = null; st.el = null;
    }
    function flush() { if (st.open && st.dirty) { try { persist(); } catch (_) {} } }
    function mount(el, c) {
        if (!el) return;
        st.ctx = c;
        if (str(c.caseId()) !== st.caseId) { open(c); }
        st.el = el;
        if (!el.__cvipWired) {
            el.__cvipWired = true;
            el.addEventListener('click', onClick);
            el.addEventListener('input', onInput);
            el.addEventListener('change', onChange);
        }
        render();
    }

    /* ── render ────────────────────────────────────────────────────── */
    function scroller(el) {
        for (var n = el && el.parentElement; n; n = n.parentElement) {
            var cs = root.getComputedStyle ? root.getComputedStyle(n) : null;
            if (cs && /(auto|scroll)/.test(cs.overflowY)) return n;
        }
        return null;
    }
    function render() {
        if (!st.el) return;
        var sc = scroller(st.el), top = sc ? sc.scrollTop : 0;
        sources();
        var sub = st.view === 'edit' ? cur() : null;
        if (st.view === 'edit' && !sub) st.view = 'list';
        st.el.innerHTML = (sub ? editorHtml(sub, st.src, ctx().caseObj()) : listHtml(st.list)) + modalHtml(st.modal, sub, st.src);
        if (sc) sc.scrollTop = top;
    }

    function btn(act, label, extra, cls) {
        return '<button type="button" class="cvip-btn' + (cls ? ' ' + cls : '') + '" data-act="' + act + '"' + (extra || '') + '>' + esc(label) + '</button>';
    }
    function chip(status) { return '<span class="cvip-chip cvip-chip-' + esc(status) + '">' + esc(STATUS[status] || status) + '</span>'; }

    function listHtml(list) {
        var rows = M.listRows(list);
        var h = '<div class="cvip-root">' +
            '<div class="cvip-head"><div><h2 class="cvip-title">CVIP Submissions</h2>' +
            '<p class="cvip-sub">NCMEC Newly Identified Child Victim Submission (May 2024 form). ICAC cases only. Submissions are saved with this case on this device.</p></div>' +
            '<div class="cvip-head-btns">' + btn('back', 'Back to Victims') + btn('new', 'New CVIP submission', '', 'cvip-btn-primary') + '</div></div>';
        if (!rows.length) return h + '<div class="cvip-empty">No CVIP submissions yet.</div></div>';
        h += '<div class="cvip-table-wrap"><table class="cvip-table"><thead><tr>' +
            '<th>Submission</th><th>Type</th><th>Status</th><th>Children</th><th>Last edited</th><th>Last exported</th><th>Actions</th></tr></thead><tbody>';
        rows.forEach(function (r) {
            var id = ' data-id="' + esc(r.id) + '"';
            var le = r.lastExport;
            h += '<tr>' +
                '<td><span class="cvip-num">#' + r.number + '</span>' + (r.label ? ' ' + esc(r.label) : '') + '</td>' +
                '<td>' + (r.type === 'supplemental' ? 'Supplemental' + (r.supplementsNumber ? ' to #' + r.supplementsNumber : '') : 'Original') + '</td>' +
                '<td>' + chip(r.status) + (r.status === 'submitted' && r.submittedDate ? '<div class="cvip-muted">Sent ' + esc(M.fmtDate(r.submittedDate)) + '</div>' : '') + '</td>' +
                '<td>' + r.children + '</td>' +
                '<td>' + when(r.updatedAt) + '</td>' +
                '<td>' + (le ? when(le.at) + (le.fileName ? '<div class="cvip-muted cvip-mono">' + esc(le.fileName) + '</div>' : '') : '<span class="cvip-muted">Not yet</span>') + '</td>' +
                '<td><div class="cvip-actions">' +
                btn('open', 'Open', id, 'cvip-btn-sm cvip-btn-primary') +
                btn('dup', 'Duplicate', id, 'cvip-btn-sm') +
                btn('supp', 'New supplemental', id, 'cvip-btn-sm') +
                btn('export', 'Export PDF', id, 'cvip-btn-sm') +
                btn('print', 'Print', id, 'cvip-btn-sm') +
                (r.status === 'submitted' ? btn('unsubmit', 'Undo submitted', id, 'cvip-btn-sm') : btn('submitted', 'Mark submitted', id, 'cvip-btn-sm')) +
                btn('history', 'History', id, 'cvip-btn-sm') +
                (r.canDelete ? btn('delete', 'Delete', id, 'cvip-btn-sm cvip-btn-danger') : '') +
                '</div></td></tr>';
        });
        return h + '</tbody></table></div></div>';
    }

    /* fields ------------------------------------------------------------ */
    function noteFor(sub, key, chMap) {
        var f = sub.fields[key], def = M.FIELDS[key];
        var c = chMap[key];
        if (c) {
            return '<div class="cvip-note cvip-note-changed">' + esc(M.CHANGED_NOTE) + ': case now has \u201c' + esc(cut(shown(c.current), 140) || '(empty)') + '\u201d ' +
                btn('use-case', 'Use case value', ' data-key="' + key + '"', 'cvip-btn-sm') +
                (c.edited ? ' ' + btn('keep', 'Keep this value', ' data-key="' + key + '"', 'cvip-btn-sm') : '') + '</div>';
        }
        if (!def.auto) return '';
        if (f.edited) return '<div class="cvip-note cvip-note-edited">' + esc(M.EDITED_NOTE) + '</div>';
        return '<div class="cvip-note">' + esc(M.SOURCE_NOTE[f.source] || '') + '</div>';
    }
    function field(sub, key, chMap, o) {
        o = o || {};
        var def = M.FIELDS[key], f = sub.fields[key], v = f.value;
        var dis = o.disabled ? ' disabled' : '';
        var ctl = '';
        var attr = ' data-f="' + key + '"';
        switch (def.kind) {
            case 'text': case 'whole': case 'zip':
                ctl = '<input type="text" class="cvip-in"' + attr + dis + (def.kind !== 'text' ? ' inputmode="numeric"' : '') + ' value="' + esc(v) + '">';
                break;
            case 'date':
                ctl = '<input type="date" class="cvip-in"' + attr + dis + ' value="' + esc(M.parseDate(v) ? M.toIso(v) : '') + '">' +
                    (str(v) && !M.parseDate(v) ? '<div class="cvip-note cvip-note-changed">Stored value \u201c' + esc(v) + '\u201d is not a valid date</div>' : '');
                break;
            case 'textarea':
                ctl = '<textarea class="cvip-ta" rows="' + (o.rows || 4) + '"' + attr + dis + '>' + esc(v) + '</textarea>';
                break;
            case 'choice':
                ctl = '<div class="cvip-choice">' + def.options.map(function (op) {
                    return '<label class="cvip-opt"><input type="radio" name="cvip-' + key + '"' + attr + ' value="' + op.key + '"' + (v === op.key ? ' checked' : '') + dis + '> ' + esc(op.label) + '</label>';
                }).join('') + (v && !o.disabled ? btn('clear', 'Clear', ' data-key="' + key + '"', 'cvip-link') : '') + '</div>';
                break;
            case 'checks':
                ctl = '<div class="cvip-checks">' + def.options.map(function (op) {
                    return '<label class="cvip-opt"><input type="checkbox"' + attr + ' data-opt="' + op.key + '"' + (v.indexOf(op.key) >= 0 ? ' checked' : '') + dis + '> ' + esc(op.label) + '</label>' +
                        (o.after && o.after[op.key] ? o.after[op.key] : '');
                }).join('') + '</div>';
                break;
            case 'range':
                ctl = '<div class="cvip-range"><input type="date" class="cvip-in"' + attr + ' data-part="from" value="' + esc(M.parseDate(v.from) ? M.toIso(v.from) : '') + '">' +
                    '<span class="cvip-muted">to</span><input type="date" class="cvip-in"' + attr + ' data-part="to" value="' + esc(M.parseDate(v.to) ? M.toIso(v.to) : '') + '"></div>';
                break;
            case 'contact':
                var names = { name: 'Name', agency: 'Agency', phone: 'Phone Number', email: 'Email Address' };
                ctl = '<div class="cvip-grid">' + def.parts.map(function (p) {
                    return '<label class="cvip-inline"><span class="cvip-label">' + esc(key === 'F4' && p === 'name' ? 'Name (Center Name)' : names[p]) + '</span>' +
                        '<input type="text" class="cvip-in"' + attr + ' data-part="' + p + '" value="' + esc(v[p]) + '"></label>';
                }).join('') + '</div>';
                break;
            case 'media':
                ctl = '<div class="cvip-checks">' + M.MEDIA_SUBMITTED.map(function (m) {
                    var on = v.ticked.indexOf(m.key) >= 0;
                    return '<div class="cvip-media-row"><label class="cvip-opt"><input type="checkbox"' + attr + ' data-opt="' + m.key + '"' + (on ? ' checked' : '') + '> ' + esc(m.label) + '</label>' +
                        '<input type="text" class="cvip-in cvip-count" inputmode="numeric" placeholder="#" aria-label="' + esc('Number of ' + m.label) + '"' + attr + ' data-part="count:' + m.key + '" value="' + esc((v.counts || {})[m.key]) + '"' + (on ? '' : ' disabled') + '></div>';
                }).join('') + '</div><label class="cvip-inline"><span class="cvip-label">Other</span><input type="text" class="cvip-in"' + attr + ' data-part="other" value="' + esc(v.other) + '"></label>';
                break;
            case 'apps':
                ctl = '<div class="cvip-checks cvip-checks-3">' + M.APPS.concat([{ key: 'other', label: 'Other' }]).map(function (op) {
                    return '<label class="cvip-opt"><input type="checkbox"' + attr + ' data-opt="' + op.key + '"' + (v.ticked.indexOf(op.key) >= 0 ? ' checked' : '') + '> ' + esc(op.label) + '</label>';
                }).join('') + '</div><label class="cvip-inline"><span class="cvip-label">Other:</span><input type="text" class="cvip-in"' + attr + ' data-part="other" value="' + esc(v.other) + '"></label>';
                break;
        }
        return '<div class="cvip-field' + (o.disabled ? ' cvip-disabled' : '') + '" data-goto="f:' + key + '">' +
            '<div class="cvip-label">' + esc(o.label || def.label) + '</div>' + ctl + (o.extra || '') + noteFor(sub, key, chMap) + '</div>';
    }

    function sec(key, inner, note) {
        var def = M.SECTIONS.filter(function (s) { return s.key === key; })[0];
        return '<section class="cvip-sec" id="' + SEC_ID(key) + '" data-goto="sec:' + key + '"><h3 class="cvip-sec-head">' + esc(def.label) + '</h3>' +
            (note ? '<p class="cvip-sec-note">' + note + '</p>' : '') + inner + '</section>';
    }

    function rowChanges(changes, list, rowId) {
        return changes.filter(function (c) { return c.list === list && c.rowId === rowId; });
    }
    function rowNotes(changes, list, rowId) {
        return rowChanges(changes, list, rowId).map(function (c) {
            if (c.kind === 'gone') return '<div class="cvip-gone">No longer in the case</div>';
            return '<div class="cvip-note cvip-note-changed">' + esc(c.key) + ': case now has \u201c' + esc(cut(c.current, 80) || '(empty)') + '\u201d ' +
                btn('row-use', 'Use case value', ' data-list="' + list + '" data-row="' + esc(rowId) + '" data-k="' + esc(c.key) + '"', 'cvip-btn-sm') + '</div>';
        }).join('');
    }
    function cell(list, r, k, o) {
        o = o || {};
        var a = ' data-list="' + list + '" data-row="' + esc(r.rowId) + '" data-k="' + k + '"' + (o.disabled ? ' disabled' : '');
        var ed = r.edited && r.edited[k] ? ' title="' + esc(M.EDITED_NOTE) + '"' : '';
        if (o.date) return '<input type="date" class="cvip-in"' + a + ed + ' value="' + esc(M.parseDate(r[k]) ? M.toIso(r[k]) : '') + '">';
        if (o.area) return '<textarea class="cvip-ta" rows="2"' + a + ed + '>' + esc(r[k]) + '</textarea>';
        return '<input type="text" class="cvip-in"' + a + ed + ' value="' + esc(r[k]) + '"' + (o.label ? ' aria-label="' + esc(o.label) + '"' : '') + '>';
    }
    function rowBtns(list, r, i, n) {
        var a = ' data-list="' + list + '" data-row="' + esc(r.rowId) + '"';
        return '<div class="cvip-actions">' +
            (i > 0 ? btn('row-up', 'Move up', a, 'cvip-btn-sm') : '') +
            (i < n - 1 ? btn('row-down', 'Move down', a, 'cvip-btn-sm') : '') +
            btn('row-remove', 'Remove', a, 'cvip-btn-sm cvip-btn-danger') + '</div>';
    }
    function picker(sub, list, recs, labelOf, title) {
        if (!recs.length) return '<div class="cvip-picker"><div class="cvip-muted">' + esc(title) + ': none in this case.</div></div>';
        return '<div class="cvip-picker"><div class="cvip-label">' + esc(title) + '</div>' + recs.map(function (rec, i) {
            return '<label class="cvip-pick"><input type="checkbox" data-act="pick" data-list="' + list + '" data-idx="' + i + '"' + (M.isPicked(sub, list, rec) ? ' checked' : '') + '> ' + labelOf(rec) + '</label>';
        }).join('') + '</div>';
    }

    function childSection(sub, src, changes) {
        var h = picker(sub, 'victims', src.victims, function (v) {
            return esc(v.label) + (v.dob ? ' <span class="cvip-muted">DOB ' + esc(M.fmtDate(v.dob)) + '</span>' : '');
        }, 'Choose victims from the Victims tab (names show here only, to choose; they never print)');
        h += '<div class="cvip-rows"><table class="cvip-table"><thead><tr><th>Child</th><th>DOB</th><th>Gender</th><th>Ethnicity</th><th>Age Range of child when media was produced</th><th>Corresponding files/folder names</th><th>Current zip code</th><th></th></tr></thead><tbody>';
        if (!sub.victims.length) h += '<tr><td colspan="8" class="cvip-muted">No child rows. The PDF prints the form\u2019s 2 blank rows.</td></tr>';
        sub.victims.forEach(function (r, i) {
            h += '<tr data-goto="row:victims:' + esc(r.rowId) + '"><td><span class="cvip-childno">' + esc(M.childLabel(i)) + '</span>' +
                (r.victimRef ? '' : '<div class="cvip-row-note">Not linked to a Victims record, so VIPER cannot check this row for the child\u2019s name. Please do not provide victim\u2019s full name as CVIP does not maintain this information.</div>') +
                rowNotes(changes, 'victims', r.rowId) + '</td>' +
                '<td>' + cell('victims', r, 'dob', { date: true }) + '</td>' +
                '<td>' + cell('victims', r, 'gender') + '</td>' +
                '<td>' + cell('victims', r, 'ethnicity') + '</td>' +
                '<td>' + cell('victims', r, 'ageRange') + (r.ageRangeEdited ? btn('recalc', 'Recalculate', ' data-row="' + esc(r.rowId) + '"', 'cvip-btn-sm') : '') + '</td>' +
                '<td>' + cell('victims', r, 'correspondingFiles', { area: true }) + '</td>' +
                '<td>' + cell('victims', r, 'currentZip') + '</td>' +
                '<td>' + rowBtns('victims', r, i, sub.victims.length) + '</td></tr>';
        });
        h += '</tbody></table></div>' + btn('row-add', 'Add child not in Victims tab', ' data-list="victims"');
        return h;
    }

    function rpSection(sub, src, changes) {
        var asOf = M.asOfOf(sub);
        var h = '<label class="cvip-toggle"><input type="checkbox" data-act="selfprod"' + (sub.selfProduction ? ' checked' : '') + '> ' + esc(M.SELF_PRODUCTION_LABEL) + '</label>';
        if (sub.selfProduction) {
            return h + '<div class="cvip-reminder">Self-Production is on. The Reported Person rows and \u201cCheck all that apply to the reported person\u201d are cleared and print blank. Turning it off restores them.</div>';
        }
        h += picker(sub, 'reportedPersons', src.suspects, function (s) {
            return esc(s.label) + (s.dob ? ' <span class="cvip-muted">DOB ' + esc(M.fmtDate(s.dob)) + '</span>' : '');
        }, 'Choose reported persons from Suspects');
        h += '<div class="cvip-rows"><table class="cvip-table"><thead><tr><th>Name</th><th>Gender</th><th>DOB</th><th>Ethnicity</th><th>Email/Screenname/Social Networking Sites/IP Addresses/Other</th><th>Relationship of Offender to Victim(s)</th><th></th></tr></thead><tbody>';
        if (!sub.reportedPersons.length) h += '<tr><td colspan="7" class="cvip-muted">No reported person rows. The PDF prints the form\u2019s 3 blank rows.</td></tr>';
        sub.reportedPersons.forEach(function (r, i) {
            var juv = M.isJuvenile(r, asOf);
            var byDob = M.juvenileByDob(r);
            h += '<tr data-goto="row:reportedPersons:' + esc(r.rowId) + '"><td>' + cell('reportedPersons', r, 'name', { label: 'Reported Person ' + (i + 1) + ' name' }) +
                (juv ? '<div class="cvip-row-note">' + esc(M.JUVENILE_NOTE) + '</div>' : '') +
                (!byDob ? '<label class="cvip-opt"><input type="checkbox" data-list="reportedPersons" data-row="' + esc(r.rowId) + '" data-k="juvenile"' + (r.juvenile ? ' checked' : '') + '> Juvenile</label>' : '') +
                rowNotes(changes, 'reportedPersons', r.rowId) + '</td>' +
                '<td>' + cell('reportedPersons', r, 'gender') + '</td>' +
                '<td>' + cell('reportedPersons', r, 'dob', { date: true }) + '</td>' +
                '<td>' + cell('reportedPersons', r, 'ethnicity') + '</td>' +
                '<td>' + cell('reportedPersons', r, 'accountsAndIps', { area: true }) + '</td>' +
                '<td>' + cell('reportedPersons', r, 'relationship', { area: true }) + '</td>' +
                '<td>' + rowBtns('reportedPersons', r, i, sub.reportedPersons.length) + '</td></tr>';
        });
        return h + '</tbody></table></div>' + btn('row-add', 'Add reported person', ' data-list="reportedPersons"');
    }

    function deviceBlock(sub, src, changes) {
        var h = '<div class="cvip-field" data-goto="sec:devices"><div class="cvip-label">Devices Used in Production, Distribution and/or Possession of CSAM</div>';
        h += picker(sub, 'devices', src.devices, function (d) { return esc(d.label); }, 'Choose devices from Forensics');
        h += '<div class="cvip-rows"><table class="cvip-table"><thead><tr><th>Device Make</th><th>Device Model</th><th></th></tr></thead><tbody>';
        if (!sub.devices.length) h += '<tr><td colspan="3" class="cvip-muted">No device rows. The PDF prints the form\u2019s 2 blank rows.</td></tr>';
        sub.devices.forEach(function (r, i) {
            h += '<tr data-goto="row:devices:' + esc(r.rowId) + '"><td>' + cell('devices', r, 'make', { label: 'Device ' + (i + 1) + ' make' }) + rowNotes(changes, 'devices', r.rowId) + '</td>' +
                '<td>' + cell('devices', r, 'model', { label: 'Device ' + (i + 1) + ' model' }) + '</td><td>' + rowBtns('devices', r, i, sub.devices.length) + '</td></tr>';
        });
        return h + '</tbody></table></div>' + btn('row-add', 'Add device', ' data-list="devices"') + '</div>';
    }

    function pocBlocks(sub) {
        var h = '';
        if (!sub.additionalPocs.length) h += '<div class="cvip-muted">No additional point of contact. The PDF prints one blank block.</div>';
        sub.additionalPocs.forEach(function (p, i) {
            var a = ' data-poc="' + i + '"';
            function inp(k, label) {
                return '<label class="cvip-inline"><span class="cvip-label">' + esc(label) + '</span><input type="text" class="cvip-in"' + a + ' data-k="' + k + '" value="' + esc(p[k]) + '"></label>';
            }
            function radios(k, options) {
                return '<div class="cvip-choice">' + options.map(function (op) {
                    return '<label class="cvip-opt"><input type="radio" name="cvip-poc-' + i + '-' + k + '"' + a + ' data-k="' + k + '" value="' + op.key + '"' + (p[k] === op.key ? ' checked' : '') + '> ' + esc(op.label) + '</label>';
                }).join('') + '</div>';
            }
            h += '<div class="cvip-poc" data-goto="poc:' + i + '"><div class="cvip-poc-head">Additional Point of Contact' + (i ? ' (' + (i + 1) + ')' : '') +
                btn('poc-remove', 'Remove', ' data-poc="' + i + '"', 'cvip-btn-sm cvip-btn-danger') + '</div><div class="cvip-grid">' +
                inp('name', 'Name') + inp('agency', 'Agency') + inp('mailingAddress', 'Mailing Address') + inp('phone', 'Phone Number') + inp('email', 'Email Address') + '</div>' +
                '<div class="cvip-label">Preferred method of contact?</div>' + radios('preferred', M.PREFERRED) +
                '<div class="cvip-label">Additional POC will serve as:</div>' + radios('servesAs', M.SERVES_AS) +
                '<div class="cvip-label">Would you like to be added to the CVIP listserv?</div>' + radios('listserv', M.LISTSERV) + '</div>';
        });
        return h + btn('poc-add', 'Add another point of contact');
    }

    function editorHtml(sub, src, caseObj) {
        var res = M.check(sub, { src: src });
        var counts = M.countsBySection(res);
        var changes = M.changes(sub, src);
        var chMap = {};
        changes.forEach(function (c) { if (c.kind === 'field') chMap[c.key] = c; });
        var supp = sub.supplementsId ? M.byId(st.list, sub.supplementsId) : null;
        var F = sub.fields;

        var h = '<div class="cvip-root cvip-editor">';
        h += '<div class="cvip-bar"><div class="cvip-bar-title"><span class="cvip-num">CVIP submission #' + sub.number + '</span> ' + chip(sub.status) +
            (sub.type === 'supplemental' ? ' <span class="cvip-muted">Supplemental' + (supp ? ' to #' + supp.number : '') + '</span>' : '') + '</div>' +
            '<div class="cvip-bar-btns">' + btn('back-list', 'Back to list') + btn('back', 'Back to Victims') + btn('save', 'Save draft') +
            btn('pull', 'Pull latest from case') + btn('preview', 'Preview PDF') + btn('check', 'Check before export') +
            btn('export', 'Export PDF', ' data-id="' + esc(sub.id) + '"', 'cvip-btn-primary') + btn('print', 'Print', ' data-id="' + esc(sub.id) + '"') +
            btn('history', 'History', ' data-id="' + esc(sub.id) + '"') + '</div></div>';
        h += '<div class="cvip-namebar"' + (res.blocking.length ? '' : ' hidden') + '>' + namebarText(res) + '</div>';

        h += '<div class="cvip-layout"><nav class="cvip-nav" aria-label="CVIP form sections">' + M.SECTIONS.map(function (s) {
            var n = counts[s.key] || 0;
            return '<button type="button" class="cvip-nav-item" data-act="jump" data-sec="' + s.key + '">' + esc(s.label) +
                '<span class="cvip-nav-count" data-sec="' + s.key + '"' + (n ? '' : ' hidden') + '>' + n + '</span></button>';
        }).join('') + '</nav><div class="cvip-form">';

        h += '<div class="cvip-field"><div class="cvip-label">List label (shown in the submission list only; never printed)</div>' +
            '<input type="text" class="cvip-in" data-sub="label" value="' + esc(sub.label) + '" placeholder="Defaults to the Operation"></div>';

        // Submission Information
        var hd = M.hardDriveMentioned(sub);
        h += sec('sub',
            field(sub, 'S1', chMap) + field(sub, 'S2', chMap) +
            field(sub, 'S3', chMap, { extra: '<div class="cvip-reminder" data-reminder="hd"' + (hd ? '' : ' hidden') + '>' + esc(M.HARD_DRIVE_REMINDER) + '</div>' }) +
            field(sub, 'S4', chMap) + field(sub, 'S5', chMap) + field(sub, 'S6', chMap) +
            field(sub, 'S7', chMap, { disabled: F.S6.value !== 'yes' }) +
            (M.gaiReminder(sub) ? '<div class="cvip-reminder">' + esc(M.GAI_REMINDER) + '</div>' : ''));

        // Point of Contact
        h += sec('poc',
            '<div class="cvip-sec-note">Primary Point of Contact. If you are submitting this case on behalf of the investigating case agent, please list the point of contact information for the case agent.</div>' +
            ['P1', 'P2', 'P3', 'P4', 'P5'].map(function (k) { return field(sub, k, chMap, { label: M.FIELDS[k].label.replace('Primary Point of Contact: ', '') }); }).join('') +
            field(sub, 'P6', chMap, { label: 'Preferred method of contact?' }) +
            field(sub, 'P7', chMap, { label: 'Would you like to be added to the CVIP listserv?' }) +
            pocBlocks(sub));

        // Case Information
        h += sec('case',
            field(sub, 'C1', chMap) + field(sub, 'C2', chMap, { label: 'Jurisdiction of production of files (city/state/county)' }) + field(sub, 'C3', chMap) +
            field(sub, 'C4', chMap) +
            field(sub, 'C5', chMap, { extra: '<div class="cvip-note">' + (F.C5.edited ? esc(M.EDITED_NOTE) : 'Follows the number of child rows') + '</div>' }) +
            field(sub, 'C6', chMap) +
            field(sub, 'C7', chMap, { extra: btn('c7-sum', 'Use image + video count', '', 'cvip-btn-sm') }) +
            field(sub, 'C8', chMap) + field(sub, 'C9', chMap));

        h += sec('rp', rpSection(sub, src, changes));
        h += sec('child', childSection(sub, src, changes), 'Please do not provide victim\u2019s full name as CVIP does not maintain this information. Rows print as Child 1, Child 2, \u2026');
        h += sec('interpol', field(sub, 'I1', chMap, { label: 'Permission for certain case information (such as hash values and files) to be submitted to Interpol' }));
        h += sec('summary', field(sub, 'B1', chMap, { rows: 8 }));
        h += sec('survivors', field(sub, 'F1', chMap) + field(sub, 'F3', chMap) + field(sub, 'F4', chMap));

        var charges = str(caseObj && caseObj.charges).trim();
        h += sec('additional',
            field(sub, 'A1', chMap, { disabled: sub.selfProduction }) +
            field(sub, 'A2', chMap) + field(sub, 'A3', chMap) + field(sub, 'A4', chMap) +
            field(sub, 'A5', chMap, { disabled: F.A4.value !== 'yes' }) +
            field(sub, 'A6', chMap, { extra: charges ? '<div class="cvip-note">Case charges (reference only): ' + esc(cut(charges, 300)) + '</div>' : '' }) +
            deviceBlock(sub, src, changes) +
            field(sub, 'A8', chMap, { after: { cybertip: field(sub, 'A9', chMap) } }) +
            field(sub, 'A10', chMap));

        return h + '</div></div></div>';
    }
    function namebarText(res) {
        var n = res.blocking.length;
        return n ? esc(n + ' blocking item' + (n === 1 ? '' : 's') + ': Export and Print wait until fixed. ') + btn('check', 'Check before export', '', 'cvip-btn-sm') : '';
    }

    /* modals ------------------------------------------------------------ */
    function modal(title, body, btns) {
        return '<div class="cvip-modal-backdrop"><div class="cvip-modal" role="dialog" aria-modal="true" aria-labelledby="cvipModalTitle">' +
            '<h3 class="cvip-modal-title" id="cvipModalTitle">' + esc(title) + '</h3><div class="cvip-modal-body">' + body + '</div>' +
            '<div class="cvip-modal-btns">' + btns + '</div></div></div>';
    }
    function items(list, lvl, withGo) {
        return '<ul class="cvip-list">' + list.map(function (x) {
            return '<li class="cvip-item"><span class="cvip-lvl cvip-lvl-' + lvl + '"></span><span class="cvip-item-text">' + esc(x.text) + '</span>' +
                (withGo && x.goto ? btn('goto', x.goto === 'pull' ? 'Review' : 'Go to field', ' data-goto="' + esc(x.goto) + '"', 'cvip-btn-sm') : '') + '</li>';
        }).join('') + '</ul>';
    }
    function modalHtml(m, sub, src) {
        if (!m) return '';
        var target = m.id ? M.byId(st.list, m.id) : sub;
        if (!target) return '';
        if (m.kind === 'check') {
            var r = M.check(target, { src: src });
            var b = '';
            if (!r.blocking.length && !r.forward.length) b += '<p class="cvip-muted">Nothing brought forward.</p>';
            if (r.blocking.length) b += '<div class="cvip-label">Blocking: Export and Print wait until these are fixed</div>' + items(r.blocking, 'block', true);
            if (r.forward.length) b += '<div class="cvip-label">Brought forward (' + r.forward.length + ')</div>' + items(r.forward, 'fwd', true);
            if (r.info.length) b += '<div class="cvip-label">Information</div>' + items(r.info, 'info', true);
            var go = '';
            if (m.intent && !r.blocking.length) {
                var clean = !r.forward.length;
                go = btn('output-go', clean ? (m.intent === 'print' ? 'Print' : 'Export PDF') : 'Export anyway', ' data-id="' + esc(target.id) + '" data-intent="' + m.intent + '" data-n="' + r.forward.length + '"', 'cvip-btn-primary');
            }
            return modal('Check before export \u2014 submission #' + target.number, b, btn('modal-close', m.intent ? 'Cancel' : 'Close') + go);
        }
        if (m.kind === 'history') {
            var hist = target.history.slice().reverse();
            return modal('History \u2014 submission #' + target.number, '<ul class="cvip-list cvip-hist">' + hist.map(function (x) {
                return '<li class="cvip-item"><span class="cvip-muted cvip-mono">' + when(x.at) + '</span><span class="cvip-item-text">' + esc(x.detail) + (x.by ? ' <span class="cvip-muted">by ' + esc(x.by) + '</span>' : '') +
                    (x.fileName ? '<div class="cvip-muted cvip-mono">' + esc(x.fileName) + '</div>' : '') +
                    (x.pdfSha256 ? '<div class="cvip-muted cvip-mono">SHA-256 ' + esc(x.pdfSha256) + '</div>' : '') + '</span></li>';
            }).join('') + '</ul>', btn('modal-close', 'Close'));
        }
        if (m.kind === 'submitted') {
            return modal('Mark submission #' + target.number + ' submitted',
                '<label class="cvip-inline"><span class="cvip-label">Date sent</span><input type="date" class="cvip-in" id="cvipSentDate" value="' + esc(todayIso()) + '"></label>' +
                '<label class="cvip-inline"><span class="cvip-label">Note (optional)</span><textarea class="cvip-ta" rows="3" id="cvipSentNote"></textarea></label>',
                btn('modal-close', 'Cancel') + btn('submitted-go', 'Mark submitted', ' data-id="' + esc(target.id) + '"', 'cvip-btn-primary'));
        }
        if (m.kind === 'pull') {
            var ch = M.changes(target, src), nr = M.newRecords(target, src);
            var body = '';
            if (!ch.length) body += '<p class="cvip-muted">Nothing changed in the case since this submission was filled.</p>';
            else body += '<ul class="cvip-list">' + ch.map(function (c) {
                if (c.kind === 'gone') return '<li class="cvip-item"><span class="cvip-lvl cvip-lvl-info"></span><span class="cvip-item-text">' + esc(c.where) + ': No longer in the case. The row is kept until you remove it.</span></li>';
                var label = c.kind === 'field' ? c.label : c.where + ' ' + c.key;
                var a = c.kind === 'field' ? ' data-key="' + c.key + '"' : ' data-list="' + c.list + '" data-row="' + esc(c.rowId) + '" data-k="' + esc(c.key) + '"';
                return '<li class="cvip-item"><span class="cvip-lvl cvip-lvl-' + (c.edited ? 'fwd' : 'info') + '"></span><span class="cvip-item-text">' + esc(label) + ': ' +
                    (c.edited ? 'Edited in this submission; case now has \u201c' : 'will be updated to \u201c') + esc(cut(shown(c.current), 160) || '(empty)') + '\u201d</span>' +
                    (c.edited ? btn(c.kind === 'field' ? 'use-case' : 'row-use', 'Use case value', a, 'cvip-btn-sm') : '') + '</li>';
            }).join('') + '</ul>';
            var extra = [];
            if (nr.victims) extra.push(nr.victims + ' victim' + (nr.victims === 1 ? '' : 's'));
            if (nr.reportedPersons) extra.push(nr.reportedPersons + ' suspect' + (nr.reportedPersons === 1 ? '' : 's'));
            if (nr.devices) extra.push(nr.devices + ' device' + (nr.devices === 1 ? '' : 's'));
            if (extra.length) body += '<p class="cvip-muted">' + esc(extra.join(', ') + ' in the case ' + (extra.length === 1 && /^1 /.test(extra[0]) ? 'is' : 'are') + ' not in this submission. Choose them in the pickers if they belong.') + '</p>';
            var unedited = ch.filter(function (c) { return c.kind !== 'gone' && !c.edited; }).length;
            return modal('Pull latest from case \u2014 submission #' + target.number, body,
                btn('modal-close', 'Close') + (unedited ? btn('pull-apply', 'Update ' + unedited + ' unedited value' + (unedited === 1 ? '' : 's'), '', 'cvip-btn-primary') : ''));
        }
        if (m.kind === 'saved') {
            return modal('PDF saved',
                '<p>' + esc(m.fileName) + '</p>' + (m.sha256 ? '<p class="cvip-muted cvip-mono">SHA-256 ' + esc(m.sha256) + '</p>' : ''),
                btn('modal-close', 'Close') + btn('reveal-open', 'Open file') + btn('reveal-show', 'Open folder'));
        }
        return '';
    }

    /* ── events ────────────────────────────────────────────────────── */
    function closest(t, sel) { return t && t.closest ? t.closest(sel) : null; }
    function onClick(e) {
        var b = closest(e.target, '[data-act]');
        if (!b || !st.el || !st.el.contains(b)) return;
        if (b.tagName === 'INPUT') return;                 // checkboxes are handled on change
        var act = b.getAttribute('data-act');
        var id = b.getAttribute('data-id');
        var sub = id ? M.byId(st.list, id) : cur();
        var fn = ACTIONS[act];
        if (fn) { e.preventDefault(); fn(sub, b); }
    }
    var ACTIONS = {
        back: function () { if (st.dirty) persist(); st.open = false; st.view = 'list'; st.editId = null; st.modal = null; ctx().back(); },
        'back-list': function () { if (st.dirty) persist(); st.view = 'list'; st.editId = null; st.modal = null; render(); },
        'new': function () {
            var s = M.create(sources(), { list: st.list, by: opts().by });
            st.list.push(s);
            if (!persist()) { st.list = M.remove(st.list, s.id); return; }
            audit('created', s);
            st.view = 'edit'; st.editId = s.id; st.dirty = false; render();
        },
        open: function (sub) { if (!sub) return; st.view = 'edit'; st.editId = sub.id; st.dirty = false; st.modal = null; render(); },
        dup: function (sub) { duplicate(sub, false); },
        supp: function (sub) { duplicate(sub, true); },
        'delete': function (sub) {
            if (!sub || !M.canDelete(sub)) return;
            ctx().confirm(esc('Delete draft CVIP submission #' + sub.number + '? This cannot be undone.'), { danger: true, okText: 'Delete' }).then(function (yes) {
                if (!yes) return;
                var before = st.list;
                st.list = M.remove(st.list, sub.id);
                if (!persist()) { st.list = before; return; }
                audit('deleted', sub);
                render();
            });
        },
        save: function () { var s = cur(); if (!s) return; if (!st.dirty) { toast('No unsaved changes.'); return; } if (persist()) { toast('Saved CVIP submission #' + s.number + '.', 'success'); render(); } },
        history: function (sub) { if (sub) { st.modal = { kind: 'history', id: sub.id }; render(); } },
        submitted: function (sub) { if (sub) { st.modal = { kind: 'submitted', id: sub.id }; render(); } },
        'submitted-go': function (sub) {
            if (!sub) return;
            var d = st.el.querySelector('#cvipSentDate'), n = st.el.querySelector('#cvipSentNote');
            if (!M.markSubmitted(sub, d ? d.value : '', n ? n.value : '', opts())) { toast('Enter the date the submission was sent.', 'warning'); return; }
            if (persist()) { audit('submitted', sub, { submittedDate: sub.submittedDate }); st.modal = null; render(); }
        },
        unsubmit: function (sub) {
            if (!sub) return;
            ctx().confirm(esc('Undo submitted for CVIP submission #' + sub.number + '? Its status returns to Exported.'), { okText: 'Undo submitted' }).then(function (yes) {
                if (!yes || !M.undoSubmitted(sub, opts())) return;
                if (persist()) { audit('unsubmitted', sub); render(); }
            });
        },
        'modal-close': function () { st.modal = null; render(); },
        check: function () { var s = cur(); if (s) { st.modal = { kind: 'check', id: s.id }; render(); } },
        pull: function () { var s = cur(); if (s) { st.modal = { kind: 'pull', id: s.id }; render(); } },
        'pull-apply': function () {
            var s = cur(); if (!s) return;
            var r = M.pullLatest(s, sources(), opts());
            if (persist()) { audit('refreshed', s, { updated: r.applied, kept: r.kept, gone: r.gone }); toast('Updated ' + r.applied + ' value' + (r.applied === 1 ? '' : 's') + ' from the case; ' + r.kept + ' edited kept.', 'success'); }
            st.modal = null; render();
        },
        'use-case': function (s, b) { s = cur(); if (s && M.useCaseValue(s, b.getAttribute('data-key'), sources())) { st.dirty = true; render(); } },
        keep: function (s, b) { s = cur(); if (s && M.keepSubmissionValue(s, b.getAttribute('data-key'), sources())) { st.dirty = true; render(); } },
        'row-use': function (s, b) {
            s = cur(); if (!s) return;
            if (M.useCaseRowValue(s, b.getAttribute('data-list'), b.getAttribute('data-row'), b.getAttribute('data-k'), sources())) { st.dirty = true; render(); }
        },
        clear: function (s, b) { s = cur(); if (s) { M.setField(s, b.getAttribute('data-key'), ''); st.dirty = true; render(); } },
        'c7-sum': function () {
            var s = cur(); if (!s) return;
            var a = s.fields.S1.value, v = s.fields.S2.value;
            if ((a && !M.isWhole(a)) || (v && !M.isWhole(v)) || (!a && !v)) { toast('Fill # of images and/or # of videos with whole numbers first.', 'warning'); return; }
            M.setField(s, 'C7', String((+a || 0) + (+v || 0))); st.dirty = true; render();
        },
        jump: function (s, b) { go('sec:' + b.getAttribute('data-sec')); },
        'goto': function (s, b) { var g = b.getAttribute('data-goto'); if (g === 'pull') { st.modal = { kind: 'pull', id: (st.modal && st.modal.id) || (cur() || {}).id }; render(); return; } st.modal = null; render(); go(g); },
        'row-add': function (s, b) { s = cur(); if (s && M.addManualRow(s, b.getAttribute('data-list'), {})) { st.dirty = true; render(); } },
        'row-remove': function (s, b) { s = cur(); if (s && M.removeRow(s, b.getAttribute('data-list'), b.getAttribute('data-row'))) { st.dirty = true; render(); } },
        'row-up': function (s, b) { s = cur(); if (s && M.moveRow(s, b.getAttribute('data-list'), b.getAttribute('data-row'), -1)) { st.dirty = true; render(); } },
        'row-down': function (s, b) { s = cur(); if (s && M.moveRow(s, b.getAttribute('data-list'), b.getAttribute('data-row'), 1)) { st.dirty = true; render(); } },
        recalc: function (s, b) { s = cur(); if (s) { M.recalcAges(s, true, b.getAttribute('data-row')); st.dirty = true; render(); } },
        'poc-add': function () { var s = cur(); if (s) { s.additionalPocs.push(M.blankPoc()); st.dirty = true; render(); } },
        'poc-remove': function (s, b) { s = cur(); if (s) { s.additionalPocs.splice(+b.getAttribute('data-poc'), 1); st.dirty = true; render(); } },
        preview: function () { var s = cur(); if (s) output(s, 'preview', 0); },
        'export': function (sub) { if (sub) startOutput(sub, 'export'); },
        print: function (sub) { if (sub) startOutput(sub, 'print'); },
        'output-go': function (sub, b) { if (sub) { st.modal = null; output(sub, b.getAttribute('data-intent'), +b.getAttribute('data-n') || 0); } },
        'reveal-open': function () { reveal('open'); },
        'reveal-show': function () { reveal('show'); }
    };

    function duplicate(sub, supplemental) {
        if (!sub) return;
        if (st.dirty) persist();
        var d = M.duplicate(st.list, sub, { by: opts().by, supplemental: supplemental });
        st.list.push(d);
        if (!persist()) { st.list = M.remove(st.list, d.id); return; }
        audit('duplicated', d, { from: sub.number, supplemental: !!supplemental });
        st.view = 'edit'; st.editId = d.id; st.dirty = false; st.modal = null; render();
    }

    function go(gotoKey) {
        if (!st.el) return;
        var sel = gotoKey.indexOf('sec:') === 0 ? '#' + SEC_ID(gotoKey.slice(4)) : '[data-goto="' + gotoKey.replace(/"/g, '') + '"]';
        var t = st.el.querySelector(sel);
        if (!t && gotoKey === 'sec:devices') t = st.el.querySelector('[data-goto="sec:devices"]');
        if (!t) return;
        try { t.scrollIntoView({ block: 'center' }); } catch (_) {}
        t.classList.add('cvip-flash');
        setTimeout(function () { try { t.classList.remove('cvip-flash'); } catch (_) {} }, 2000);
        var f = t.querySelector('input:not([disabled]):not([type="hidden"]), textarea:not([disabled])');
        if (f) { try { f.focus({ preventScroll: true }); } catch (_) {} }
    }

    /* Export / Print: check first. Blocking items stop it; brought-forward items need "Export anyway". */
    function startOutput(sub, intent) {
        if (st.busy) return;
        if (st.dirty) persist();
        var r = M.check(sub, { src: sources() });
        if (r.blocking.length || r.forward.length) { st.modal = { kind: 'check', id: sub.id, intent: intent }; render(); return; }
        output(sub, intent, 0);
    }
    function output(sub, intent, anyway) {
        if (st.busy) return;
        var r = M.check(sub, { src: sources() });
        if (r.blocking.length) { st.modal = { kind: 'check', id: sub.id, intent: intent === 'preview' ? null : intent }; render(); return; }
        if (st.dirty) persist();
        var mode = intent === 'export' ? 'saveAs' : intent;
        st.busy = true;
        Promise.resolve(ctx().pdf({ mode: mode, submission: sub, caseNumber: str(ctx().caseNumber()), multi: st.list.length > 1 })).then(function (res) {
            st.busy = false;
            if (!res || res.canceled) return;
            if (!res.ok) { toast(res.error || 'Could not make the PDF.', 'error'); return; }
            if (intent === 'preview') { toast('Preview opened in your PDF viewer. Nothing was recorded.'); return; }
            M.recordExport(sub, { kind: intent === 'print' ? 'printed' : 'exported', fileName: res.fileName, pdfSha256: res.sha256, exportAnyway: anyway }, opts());
            if (!persist()) return;
            audit(intent === 'print' ? 'printed' : 'exported', sub, { fileName: res.fileName, sha256: res.sha256, exportAnyway: anyway || 0 });
            if (intent === 'print') {
                toast('VIPER does not print directly: ' + res.fileName + ' opened in your PDF viewer. Print it from there.', 'info');
                st.modal = null;
            } else {
                st.modal = { kind: 'saved', id: sub.id, fileName: res.fileName, filePath: res.filePath, sha256: res.sha256 };
            }
            render();
        }, function (err) {
            st.busy = false;
            toast('Could not make the PDF: ' + (err && err.message || err), 'error');
        });
    }
    function reveal(action) {
        var m = st.modal;
        if (!m || !m.filePath) return;
        Promise.resolve(ctx().pdf({ mode: 'reveal', filePath: m.filePath, action: action })).then(function (r) {
            if (r && r.ok === false) toast(r.error || 'Could not open the file.', 'error');
        }, function () {});
    }

    /* inputs -------------------------------------------------------------- */
    function isToggle(t) { return t.type === 'checkbox' || t.type === 'radio'; }
    function applyField(sub, t) {
        var key = t.getAttribute('data-f'), def = M.FIELDS[key];
        if (!def) return false;
        var part = t.getAttribute('data-part'), opt = t.getAttribute('data-opt');
        var v = clone(sub.fields[key].value);
        switch (def.kind) {
            case 'choice': if (t.checked) v = t.value; break;
            case 'checks':
                v = v.filter(function (k) { return k !== opt; });
                if (t.checked) v.push(opt);
                break;
            case 'media': case 'apps':
                if (opt) { v.ticked = v.ticked.filter(function (k) { return k !== opt; }); if (t.checked) v.ticked.push(opt); }
                else if (part === 'other') v.other = t.value;
                else if (part && part.indexOf('count:') === 0) { v.counts = v.counts || {}; v.counts[part.slice(6)] = t.value; }
                break;
            case 'range': case 'contact': v[part] = t.value; break;
            default: v = t.value;
        }
        return M.setField(sub, key, v);
    }
    function applyOther(sub, t) {
        if (t.hasAttribute('data-f')) return applyField(sub, t);
        if (t.getAttribute('data-sub') === 'label') { sub.label = t.value; return true; }
        if (t.hasAttribute('data-poc')) {
            var p = sub.additionalPocs[+t.getAttribute('data-poc')];
            if (!p) return false;
            p[t.getAttribute('data-k')] = isToggle(t) ? (t.checked ? t.value : null) : t.value;
            return true;
        }
        if (t.hasAttribute('data-row') && t.hasAttribute('data-k') && t.hasAttribute('data-list')) {
            return M.setRowValue(sub, t.getAttribute('data-list'), t.getAttribute('data-row'), t.getAttribute('data-k'), t.type === 'checkbox' ? t.checked : t.value);
        }
        return false;
    }
    function onInput(e) {
        var t = e.target, sub = cur();
        if (!sub || !t || isToggle(t) || t.id === 'cvipSentDate' || t.id === 'cvipSentNote') return;
        if (applyOther(sub, t)) { st.dirty = true; derived(sub); }
    }
    function onChange(e) {
        var t = e.target;
        if (!t || !isToggle(t)) return;
        var sub = cur();
        if (!sub) return;
        if (t.getAttribute('data-act') === 'pick') {
            var list = t.getAttribute('data-list');
            var recs = sources()[{ victims: 'victims', reportedPersons: 'suspects', devices: 'devices' }[list]] || [];
            var rec = recs[+t.getAttribute('data-idx')];
            if (rec && M.pick(sub, list, rec, t.checked, {})) st.dirty = true;
            render(); return;
        }
        if (t.getAttribute('data-act') === 'selfprod') {
            if (M.setSelfProduction(sub, t.checked)) st.dirty = true;
            render(); return;
        }
        if (applyOther(sub, t)) { st.dirty = true; render(); }
    }
    /** Typing never re-renders (focus stays put); only the derived bits are refreshed. */
    function derived(sub) {
        var el = st.el;
        if (!el) return;
        var res = M.check(sub, { src: st.src || sources() });
        var counts = M.countsBySection(res);
        Array.prototype.forEach.call(el.querySelectorAll('.cvip-nav-count'), function (n) {
            var c = counts[n.getAttribute('data-sec')] || 0;
            n.textContent = String(c);
            if (c) n.removeAttribute('hidden'); else n.setAttribute('hidden', '');
        });
        var bar = el.querySelector('.cvip-namebar');
        if (bar) { bar.innerHTML = namebarText(res); if (res.blocking.length) bar.removeAttribute('hidden'); else bar.setAttribute('hidden', ''); }
        var active = root.document ? root.document.activeElement : null;
        sub.victims.forEach(function (r) {
            var i = el.querySelector('[data-list="victims"][data-row="' + r.rowId + '"][data-k="ageRange"]');
            if (i && i !== active) i.value = r.ageRange;
        });
        var c5 = el.querySelector('[data-f="C5"]');
        if (c5 && c5 !== active) c5.value = sub.fields.C5.value;
        var hd = el.querySelector('[data-reminder="hd"]');
        if (hd) { if (M.hardDriveMentioned(sub)) hd.removeAttribute('hidden'); else hd.setAttribute('hidden', ''); }
    }

    root.CvipUI = {
        open: open, isOpen: isOpen, mount: mount, leave: leave, flush: flush,
        // for tests (pure: no DOM, no storage)
        _listHtml: listHtml, _editorHtml: function (sub, src, caseObj, list) { st.list = list || [sub]; return editorHtml(sub, src, caseObj); },
        _modalHtml: function (m, sub, src, list) { st.list = list || [sub]; return modalHtml(m, sub, src); },
        _actions: ACTIONS, _state: st, _esc: esc
    };
}(typeof window !== 'undefined' ? window : globalThis));
