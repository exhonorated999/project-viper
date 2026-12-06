// modules/supervisor-link/supervisor-link-ui.js
// ---------------------------------------------------------------------------
// Supervisor Link — renderer UI (Project V.I.P.E.R. investigator side).
//
// Provides window.SupervisorLink:
//   • getIdentity()            – this investigator's name/badge/unit/deviceId
//   • buildStatsSnapshot()     – productivity stats from localStorage.viperCases
//   • buildCaseDigest()        – case-status digest (metadata only, NO content)
//   • openPushDialog(opts)     – modal: discover online supervisors, pick one,
//                                push datasets and/or an OPS plan PDF.
//
// All transport happens in the main process via electronAPI.supervisorLink.
// No case files, evidence, media, or narratives are ever transmitted — only
// rolled-up stats, status rows, and (for OPS plans) a generated PDF.
// ---------------------------------------------------------------------------
(function () {
  'use strict';

  const C = {
    bg: '#0E1117', panel: '#161a21', panel2: '#1a1f27',
    border: '#262d38', borderSoft: '#1f2530',
    blue: '#0078D4', cyan: '#00B7C3', green: '#4CAF50',
    amber: '#FFC107', red: '#ef5350', text: '#E0E0E0', dim: '#A0A0A0', faint: '#6b7280',
  };

  // ── localStorage helpers ────────────────────────────────────────────────
  function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function lsJSON(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch { return d; } }

  // LAN node address — the Supervisor host on the network. Persisted locally.
  // Blank ("") means AUTO-DETECT: the app UDP-broadcasts to find the node, so
  // no manual configuration is needed on a normal LAN. A value pins a specific
  // host (e.g. ws://192.168.1.52:7071) and skips discovery.
  const NODE_URL_KEY = 'viper_supervisor_node_url';
  function getNodeUrl() {
    return (lsGet(NODE_URL_KEY) || '').trim(); // '' => auto-detect
  }
  function setNodeUrl(u) {
    try { localStorage.setItem(NODE_URL_KEY, String(u || '').trim()); } catch (_) {}
  }

  function deviceId() {
    let id = lsGet('viper_device_id');
    if (!id) {
      id = 'INV-' + Math.random().toString(36).slice(2, 8).toUpperCase()
        + '-' + Date.now().toString(36).toUpperCase().slice(-4);
      try { localStorage.setItem('viper_device_id', id); } catch (_) {}
    }
    return id;
  }

  function getIdentity() {
    const userInfo = lsJSON('viperUserInfo', {});
    return {
      name: lsGet('viper_customer_name') || userInfo.officerName || 'Investigator',
      badge: userInfo.badgeNumber || lsGet('viper_badge') || '',
      unit: lsGet('viper_agency') || userInfo.agencyName || '',
      deviceId: deviceId(),
    };
  }

  function api() { return (window.electronAPI && window.electronAPI.supervisorLink) || null; }

  // ── Domain helpers ──────────────────────────────────────────────────────
  const ACTIVE_STATES = ['active', 'open', 'ongoing'];
  function isClosed(s) { return /clos|clear|arrest|adjud|inactiv/i.test(String(s || '')); }
  function priorityLabel(p) {
    const n = parseInt(p, 10) || 0;
    return ['Routine', 'Low', 'Medium', 'High'][Math.min(n, 3)] || 'Routine';
  }
  function statusLabel(s) {
    const v = String(s || 'active');
    return v.charAt(0).toUpperCase() + v.slice(1).replace(/[-_]/g, ' ');
  }
  function shortLabel(s, n) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > (n || 60) ? t.slice(0, n || 60) + '…' : (t || '—');
  }

  function getCases() { return lsJSON('viperCases', []); }

  // Same buckets as the dashboard (index.html updateDashboardCaseData):
  // a case is open unless it is closed / closed-arrest / transferred /
  // inactive or a custom status whose category is not 'active'. Unknown
  // legacy strings ('Closed', 'Cleared by arrest') fall back to isClosed().
  function _customStatusMap() {
    const out = {};
    const list = lsJSON('viperCustomStatuses', []);
    (Array.isArray(list) ? list : []).forEach((s) => {
      if (s && s.id) out[String(s.id)] = { name: s.name || s.label || '', category: s.category || '' };
    });
    return out;
  }
  const _BUILTIN_NOT_OPEN = new Set(['closed', 'closed-arrest', 'transferred', 'inactive']);
  const _CUSTOM_NOT_OPEN = new Set(['closed', 'cleared-arrest', 'exceptionally-cleared', 'other']);
  function _isOpenForStats(st, customs) {
    const v = String(st || 'active');
    if (_BUILTIN_NOT_OPEN.has(v)) return false;
    if (customs[v]) return !_CUSTOM_NOT_OPEN.has(customs[v].category);
    return !isClosed(v);
  }

  // ── Case notes (OPT-IN) ─────────────────────────────────────────────────
  // Everything else this module sends is redacted metadata. Case notes are the
  // one payload carrying investigator-written content, so they ride only when
  // the investigator explicitly flips Settings → Supervisor Link → Case Notes
  // Sharing. Read with the same === 'true' convention as the link flag, so an
  // absent / legacy / garbage value is OFF.
  function isNotesSharingEnabled() {
    return lsGet('viperSupervisorShareNotes') === 'true';
  }

  // Notes are stored as rich HTML (note.contentHtml). We never put markup on
  // the wire — the supervisor renders plain text — and we never parse with
  // innerHTML on a live node, because note HTML is user content and an
  // `<img onerror>` would execute. DOMParser output is inert.
  function htmlToPlainText(html) {
    const raw = String(html || '');
    if (!raw) return '';
    // Preserve block structure as newlines BEFORE parsing, otherwise
    // textContent would run paragraphs together into one line.
    const spaced = raw
      .replace(/<\s*br\s*\/?\s*>/gi, '\n')
      .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr|blockquote)\s*>/gi, '\n');
    let text = '';
    try {
      text = new DOMParser().parseFromString(spaced, 'text/html').body.textContent || '';
    } catch (_) {
      // No DOMParser (non-browser host). Strip tags and decode the entities a
      // rich-text editor actually emits — otherwise a literal "&nbsp;" or
      // "&amp;" would reach the supervisor as markup. Only done on this path;
      // DOMParser already decodes, and decoding twice would corrupt a note
      // where the investigator typed an entity by hand.
      const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
      text = spaced
        .replace(/<[^>]*>/g, ' ')
        .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(parseInt(d, 10)))
        .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_m, e) => ENT[e]);
    }
    return text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const NOTES_PER_CASE = 40;   // newest-first cap, bounds payload size
  const NOTE_TEXT_MAX = 2000;  // per-note character cap

  // Returns undefined (field omitted entirely) unless sharing is ON, so a
  // disabled toggle produces a byte-identical payload to before this feature.
  function buildCaseNotes(c) {
    if (!isNotesSharingEnabled()) return undefined;
    const all = lsJSON('viperCaseNotes', {});
    const key = c.caseNumber || ('#' + (c.id || ''));
    const list = Array.isArray(all[key]) ? all[key] : [];
    if (!list.length) return undefined;

    const out = list.map((n) => {
      // contentHtml is current; content/text are legacy shapes still on disk.
      // An optional title rides at the top of the text, so the payload shape
      // (and every untitled note) is unchanged.
      const body = htmlToPlainText(n.contentHtml || n.content || n.text || '');
      const title = typeof n.title === 'string' ? n.title.replace(/\s+/g, ' ').trim() : '';
      const text = title && body ? title + '\n' + body : body;
      const date = String(n.createdAt || '');
      const edits = Array.isArray(n.editHistory) ? n.editHistory.length : 0;
      return {
        date,
        text: text.length > NOTE_TEXT_MAX ? text.slice(0, NOTE_TEXT_MAX) + '…' : text,
        truncated: text.length > NOTE_TEXT_MAX,
        edited: edits > 0,
        // COUNT ONLY — attachment bytes and file names never leave the device,
        // and assignedTo[] (which carries person names) is dropped entirely.
        attachments: Array.isArray(n.attachments) ? n.attachments.length : 0,
      };
    }).filter((n) => n.text);

    if (!out.length) return undefined;
    out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return out.slice(0, NOTES_PER_CASE);
  }

  // ── Task list (OPT-IN) ──────────────────────────────────────────────────
  // Second content payload, with its own switch. Deliberately NOT folded into
  // the notes toggle: an investigator who is willing to show a supervisor
  // their court calendar has not thereby agreed to show them their case
  // narratives, and the reverse is just as true. Same === 'true' convention,
  // so absent/legacy/garbage reads as OFF.
  function isTaskSharingEnabled() {
    return lsGet('viperSupervisorShareTasks') === 'true';
  }

  // ── Sexual assault kits (OPT-IN) ────────────────────────────────────────
  // Third switch, same convention. The payload comes only from
  // SakCore.supervisorKits() / activityEvents(), which are PII-free by
  // construction (no victim name, phone, email, facility, notes). Off means
  // no kits key, no kit manifest keys and no kit activity lines.
  function isKitSharingEnabled() {
    return lsGet('viperSupervisorShareKits') === 'true';
  }
  function sakCore() {
    return (typeof window !== 'undefined' && window.SakCore) || null;
  }

  // ── Push reminder ───────────────────────────────────────────────────────
  // Pushes are manual, so a supervisor's view is only as fresh as the last
  // one. We remember when each dataset last went out and, once the oldest
  // is past the threshold, the Dashboard shows a reminder. A device that has
  // never pushed is not using Supervisor Link and is never nagged.
  // viperSupervisorLastPush = { stats?: ISO, caseStatus?: ISO, to?: name }
  const LAST_PUSH_KEY = 'viperSupervisorLastPush';
  const REMIND_KEY = 'viperSupervisorPushReminder';       // 'false' = off
  const REMIND_DAYS_KEY = 'viperSupervisorPushReminderDays';
  const REMIND_DEFAULT_DAYS = 7;
  const REMIND_DTYPES = ['stats', 'caseStatus'];

  function getLastPush() {
    const v = lsJSON(LAST_PUSH_KEY, {});
    return v && typeof v === 'object' ? v : {};
  }
  function recordPush(dtypes, toName, when) {
    const cur = getLastPush();
    const at = (when ? new Date(when) : new Date()).toISOString();
    let changed = false;
    (dtypes || []).forEach((d) => { if (REMIND_DTYPES.includes(d)) { cur[d] = at; changed = true; } });
    if (!changed) return cur;
    if (toName) cur.to = String(toName).slice(0, 120);
    try { localStorage.setItem(LAST_PUSH_KEY, JSON.stringify(cur)); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('viper-supervisor-pushed', { detail: cur })); } catch (_) {}
    return cur;
  }
  function reminderDays() {
    const n = parseInt(lsGet(REMIND_DAYS_KEY), 10);
    return n >= 1 && n <= 90 ? n : REMIND_DEFAULT_DAYS;
  }
  /** null, or { days, threshold, lastAt, stale: ['stats'|'caseStatus'], to } */
  function pushReminder(now) {
    if (lsGet(REMIND_KEY) === 'false') return null;
    const last = getLastPush();
    const t = now ? new Date(now).getTime() : Date.now();
    const threshold = reminderDays();
    let oldest = null;
    const stale = [];
    REMIND_DTYPES.forEach((d) => {
      const ms = last[d] ? new Date(last[d]).getTime() : NaN;
      if (isNaN(ms)) return;
      const days = Math.floor((t - ms) / 86400000);
      if (days >= threshold) stale.push(d);
      if (oldest === null || ms < oldest) oldest = ms;
    });
    if (oldest === null || !stale.length) return null;
    return {
      days: Math.floor((t - oldest) / 86400000),
      threshold,
      lastAt: new Date(oldest).toISOString(),
      stale,
      to: last.to || '',
    };
  }

  const TASK_TITLE_MAX = 200;
  const TASK_NOTES_MAX = 500;
  const TASKS_PER_CASE = 50;
  const TASKS_UNASSIGNED_MAX = 100;
  const TASK_DONE_WINDOW_DAYS = 30;

  // Tasks store a local date ('YYYY-MM-DD') and an optional wall-clock time.
  // Build a real instant so the supervisor can sort and flag overdue items.
  // A task with no date is legitimate ("call the DA back sometime") — it rides
  // along with due:'' and simply sorts last.
  //
  // This MUST mirror isOverdue()/_taskDateLocal() in index.html, or the two
  // apps will disagree about what is late. Three rules carried over verbatim:
  //  1. Build the date from its PARTS, never `new Date('YYYY-MM-DD')` — that
  //     parses as UTC midnight and renders as the previous evening anywhere
  //     behind UTC (the 5.3.3 "due date a day early" bug).
  //  2. timeUTC means the officer entered the time as UTC, so compare as UTC;
  //     otherwise it is local wall-clock.
  //  3. No time means "sometime that day", which is NOT late until the day is
  //     gone — so an untimed task is stamped end-of-day local, not midnight.
  //     Stamping midnight would light it up as overdue on the supervisor's
  //     dashboard from 00:01 while the investigator's own list still showed
  //     it as simply due today.
  function _taskDueIso(t) {
    const raw = String(t.date || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return '';
    const [y, mo, da] = raw.split('-').map(Number);
    const time = String(t.time || '').trim();
    const hasTime = /^([01]\d|2[0-3]):[0-5]\d/.test(time);
    let d;
    if (hasTime) {
      const [hh, mm] = time.slice(0, 5).split(':').map(Number);
      d = t.timeUTC
        ? new Date(Date.UTC(y, mo - 1, da, hh, mm))
        : new Date(y, mo - 1, da, hh, mm);
    } else {
      d = new Date(y, mo - 1, da, 23, 59, 59, 999);
    }
    return isNaN(d.getTime()) ? '' : d.toISOString();
  }

  function _clip(s, max) {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  // Open tasks always ride. Completed ones ride only if they closed inside the
  // window — the supervisor asked "what is coming up", and a year of finished
  // chores would bury that, but recent completions show follow-through.
  function _taskInScope(t, cutoffMs) {
    if (!t || !t.completed) return true;
    const stamp = t.completedAt || t.updatedAt || t.date || t.createdAt;
    const ms = Date.parse(stamp);
    return isNaN(ms) ? false : ms >= cutoffMs;
  }

  // Shape on the wire. title/notes are the investigator's own words — that is
  // the whole point of the opt-in. fileName is NOT sent (it routinely contains
  // a subject's name); only whether an attachment exists.
  function _mapTask(t) {
    const title = _clip(t.title, TASK_TITLE_MAX);
    if (!title) return null;
    return {
      title,
      notes: _clip(t.notes || t.description || '', TASK_NOTES_MAX) || undefined,
      due: _taskDueIso(t),
      allDay: !/^([01]\d|2[0-3]):[0-5]\d/.test(String(t.time || '').trim()),
      priority: String(t.priority || 'medium').toLowerCase(),
      completed: !!t.completed,
      completedAt: t.completed ? String(t.completedAt || '') : '',
      attachments: t.hasFile ? 1 : 0,
    };
  }

  function _sortTasks(a, b) {
    // Open before done; then soonest due first; undated last.
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    if (!a.due && !b.due) return 0;
    if (!a.due) return 1;
    if (!b.due) return -1;
    return a.due.localeCompare(b.due);
  }

  // One pass over the global store, split into per-case buckets and the
  // leftovers. Tasks are keyed by caseNumber (task.caseId holds a caseNumber,
  // not a case id — a naming quirk of the task form). Anything whose caseId is
  // blank OR points at a case this device no longer has becomes "unassigned",
  // which is how a dashboard-level "Court" reminder reaches the supervisor.
  function collectSharedTasks() {
    if (!isTaskSharingEnabled()) return null;
    const all = lsJSON('viperTasks', []);
    if (!Array.isArray(all) || !all.length) return null;

    const cutoff = Date.now() - TASK_DONE_WINDOW_DAYS * 86400000;
    const known = new Set(getCases().map((c) => c.caseNumber || ('#' + (c.id || ''))));
    const byCase = {};
    const unassigned = [];

    all.forEach((t) => {
      if (!_taskInScope(t, cutoff)) return;
      const mapped = _mapTask(t);
      if (!mapped) return;
      const key = String(t.caseId || '').trim();
      if (key && known.has(key)) {
        (byCase[key] = byCase[key] || []).push(mapped);
      } else {
        unassigned.push(mapped);
      }
    });

    Object.keys(byCase).forEach((k) => {
      byCase[k].sort(_sortTasks);
      byCase[k] = byCase[k].slice(0, TASKS_PER_CASE);
    });
    unassigned.sort(_sortTasks);

    return { byCase, unassigned: unassigned.slice(0, TASKS_UNASSIGNED_MAX) };
  }

  // Productivity snapshot — small headline numbers + breakdowns. No content.
  function buildStatsSnapshot() {
    // Case-level headline: assists (work on another detective's case) are
    // not this officer's caseload — same line as the dashboard's _statCases.
    const cases = getCases().filter((c) => c && c.caseRole !== 'assist');
    const total = cases.length;
    let open = 0, closed = 0;
    const byStatus = {}, byPriority = {};
    const customs = _customStatusMap();
    // "Closed" = the dashboard's Cases Closed (every closure type). Inactive
    // and transferred cases are neither open nor closed, as on the dashboard.
    const isClosure = (st) => st === 'closed' || st === 'closed-arrest' ||
      (customs[st] ? _CUSTOM_NOT_OPEN.has(customs[st].category)
                   : (!_BUILTIN_NOT_OPEN.has(st) && isClosed(st) && !/inactiv/i.test(st)));
    cases.forEach((c) => {
      const st = String(c.status || 'active');
      const lbl = (customs[st] && customs[st].name) ? customs[st].name : statusLabel(st);
      byStatus[lbl] = (byStatus[lbl] || 0) + 1;
      if (_isOpenForStats(st, customs)) open++;
      else if (isClosure(st)) closed++;
      const pl = priorityLabel(c.priority);
      byPriority[pl] = (byPriority[pl] || 0) + 1;
    });
    const now = new Date();
    // "New this month" follows the officer's Date Assigned (date-only, read
    // as local midnight), falling back to when the case was created.
    const newThisMonth = cases.filter((c) => {
      const a = c.dateAssigned ? String(c.dateAssigned).trim().slice(0, 10) : '';
      const d = /^\d{4}-\d{2}-\d{2}$/.test(a) ? new Date(a + 'T00:00:00') : new Date(c.createdAt || 0);
      return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    }).length;
    const clearance = total ? Math.round((closed / total) * 100) : 0;

    const id = getIdentity();
    // Full unit-metric map for the supervisor's configurable stat cards /
    // Quick Stats. Present only on the dashboard page (index.html); omitted on
    // pages without it — the supervisor backfills from the headline in that case.
    //
    // Prefer the period-bucketed snapshot (month / quarter / year / all-time)
    // so the supervisor can show calendar-month plus QTD/YTD figures. The flat
    // `metrics` all-time map stays on the wire for older supervisor builds.
    let metricsByPeriod;
    let metrics;
    try {
      if (typeof window !== 'undefined' && typeof window.viperMetricsByPeriod === 'function') {
        metricsByPeriod = window.viperMetricsByPeriod();
        metrics = metricsByPeriod && metricsByPeriod.buckets && metricsByPeriod.buckets.allTime;
      }
    } catch (_) { metricsByPeriod = undefined; }
    try {
      if (!metrics && typeof window !== 'undefined' && typeof window.viperMetricsSnapshot === 'function') {
        metrics = window.viperMetricsSnapshot();
      }
    } catch (_) { metrics = undefined; }
    return {
      manifest: {
        title: `Stats Snapshot — ${id.name}`,
        generatedAt: now.toISOString(),
        caseCount: total,
      },
      body: {
        headline: [
          { label: 'Total Cases', value: total },
          { label: 'Open', value: open },
          { label: 'Closed', value: closed },
          { label: 'Clearance %', value: clearance + '%' },
          { label: 'New (Month)', value: newThisMonth },
        ],
        byStatus: Object.entries(byStatus).map(([label, count]) => ({ label, count })),
        byType: Object.entries(byPriority).map(([label, count]) => ({ label, count })),
        metrics,
        metricsByPeriod,
        investigator: id.name,
        badge: id.badge,
      },
    };
  }

  // ── Case activity redactor ────────────────────────────────────────────
  // Reconstructs a SAFE, metadata-only activity feed per case from the same
  // localStorage sources the case-detail timeline uses. CRITICAL: this emits
  // ONLY {date, lane, category, action, significance} where `action` is a
  // curated status label (verb + type/platform). It NEVER includes names,
  // addresses, free-text titles/descriptions, narrative text, note content,
  // tags, file names, or any other PII / case content. Notes are excluded.
  function _isoFull(v) {
    try { const d = new Date(v); return isNaN(d) ? '' : d.toISOString(); }
    catch { return ''; }
  }

  function buildCaseActivity(c) {
    const caseNumber = c.caseNumber || ('#' + (c.id || ''));
    const id = c.id;
    const ev = []; // { date, lane, category, action, significance }
    const push = (date, lane, category, action, significance) => {
      const d = _isoFull(date);
      if (!d) return;
      ev.push({ date: d, lane, category, action, significance: significance || 'supporting' });
    };

    // Case opened
    if (c.createdAt) push(c.createdAt, 'incident', 'custom', 'Case opened', 'major');

    // Warrants — type + status verb only (NO issuedTo / description)
    // The optional times recorded on the warrant carry through, so the
    // supervisor's roll-up orders same-day events the way they happened.
    // No time recorded still means midnight, exactly as before.
    const _at = (t) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || '').trim()) ? 'T' + t + ':00' : 'T00:00:00');
    const warrants = (lsJSON('viperCaseWarrants', {})[caseNumber]) || [];
    warrants.forEach((w) => {
      const kind = String(w.provider || w.platform || w.service || w.type || 'Warrant').trim();
      if (w.dateSigned)      push(w.dateSigned + _at(w.timeSigned), 'investigation', 'warrant', `${kind} warrant signed`, 'major');
      if (w.dateServed)      push(w.dateServed + _at(w.timeServed), 'investigation', 'warrant', `${kind} warrant served`, 'major');
      if (w.courtReturnDate) push(w.courtReturnDate + _at(w.timeCourtReturn), 'investigation', 'warrant', `${kind} court return`, 'supporting');
      if (w.uploadedAt || w.createdAt) push(w.uploadedAt || w.createdAt, 'investigation', 'warrant', `${kind} warrant uploaded`, 'supporting');
    });

    // RMS imports — report TYPE only (NO number / agency / narrative text)
    const rms = lsJSON(`rmsImports_${id}`, []);
    rms.forEach((r) => {
      const t = String(r.reportType || 'RMS report').trim();
      const incidentDate = r.reportDate || r.fromDateTime;
      if (incidentDate) push(incidentDate, 'incident', 'rms', `${t} filed`, 'major');
      if (r.importedAt)  push(r.importedAt, 'investigation', 'rms', `${t} imported`, 'supporting');
      // narratives intentionally skipped — free-text + officer name
    });

    // Evidence — TYPE only (NO tag / description / file names)
    const evidence = (lsJSON('viperCaseEvidence', {})[caseNumber]) || [];
    const kitsOn = isKitSharingEnabled() && !!sakCore();
    evidence.forEach((e) => {
      // With kit sharing on, kits are described by their own curated lines
      // below, so the generic "logged" line for them is replaced, not doubled.
      if (kitsOn && e && e.type === 'sak') return;
      let ts = e.createdAt;
      if (!ts && typeof e.id === 'number' && e.id > 1e12) ts = new Date(e.id).toISOString();
      const type = String(e.type || 'Evidence').trim();
      push(ts, 'forensics', 'digital', `${type} evidence logged`, 'supporting');
    });

    // Sexual assault kits — curated lines from SakCore (no victim, facility
    // or note text). Only when the kit switch is on.
    if (kitsOn) {
      evidence.forEach((e) => {
        if (!e || e.type !== 'sak') return;
        sakCore().activityEvents(e).forEach((a) => push(a.date, 'forensics', 'sak', a.action, a.significance));
      });
    }

    // Area canvass — existence only (NO address / contact / notes)
    const canvas = lsJSON(`areacanvas_${id}`, []);
    canvas.forEach((cv) => push(cv.timestamp, 'investigation', 'surveillance', 'Area canvass conducted', 'supporting'));

    // Field work — existence and KIND only. The preset label ("Surveillance",
    // "Interview") says what the investigator was doing, which is the whole
    // point of the roll-up; the address, the subject, the person interviewed
    // and the notes are case content and never leave the machine. Same rule
    // the canvass line above follows.
    lsJSON(`fieldwork_${id}`, []).forEach((fw) => {
      if (!fw) return;
      const kind = String(fw.presetLabel || 'Field work').trim();
      push(fw.occurredAt || fw.timestamp, 'investigation', 'fieldwork',
        `${kind} logged in the field`, fw.followUp ? 'major' : 'supporting');
    });

    // TRACE imports — existence only
    const allTrace = lsJSON('viperTraceImports', {});
    (allTrace[caseNumber] || []).forEach((imp) => push(imp._importedAt || imp.export_date, 'incident', 'rms', 'TRACE data imported', 'supporting'));

    // Oversight imports — existence only (NO offender name / file name)
    lsJSON(`oversightImport_${id}`, []).forEach((oi) => push(oi.importedAt, 'incident', 'rms', 'Oversight record imported', 'supporting'));

    // Consent searches — type + granted/refused (NO party / location)
    lsJSON(`consentSearches_${id}`, []).forEach((cs) => {
      const granted = cs.consentGiven !== false;
      const type = String(cs.consentType || 'verbal').trim();
      push(cs.dateTime, 'investigation', 'fieldwork', `Consent search (${type}) — ${granted ? 'granted' : 'refused'}`, granted ? 'major' : 'major');
    });

    // Manual timeline entries — generic only (NO user title / description)
    lsJSON(`timelineEvents_${id}`, []).forEach((m) => {
      if (m.sourceType !== 'manual') return;
      push(m.timestamp, m.lane || 'investigation', m.category || 'custom', 'Activity logged', m.significance === 'major' ? 'major' : 'supporting');
    });

    // Case notes are NOT events. They never enter this feed, even when notes
    // sharing is on — they travel as a separate `notes` field on the digest
    // row so the supervisor UI can keep content visually quarantined from the
    // metadata timeline. See buildCaseNotes().

    // Sort newest first
    ev.sort((a, b) => b.date.localeCompare(a.date));

    // Totals (computed over ALL events, before capping)
    const totals = {
      total: ev.length,
      warrants: ev.filter((x) => x.category === 'warrant').length,
      warrantsServed: ev.filter((x) => x.category === 'warrant' && /served/.test(x.action)).length,
      evidence: ev.filter((x) => x.category === 'digital').length,
      reports: ev.filter((x) => x.category === 'rms').length,
      fieldwork: ev.filter((x) => x.category === 'fieldwork' || x.category === 'surveillance').length,
    };

    // 12-week cadence (events per ISO week), oldest→newest
    const cadence = {};
    ev.forEach((x) => {
      const d = new Date(x.date);
      const onejan = new Date(d.getFullYear(), 0, 1);
      const week = Math.ceil((((d - onejan) / 86400000) + onejan.getDay() + 1) / 7);
      const key = `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
      cadence[key] = (cadence[key] || 0) + 1;
    });
    const cadenceArr = Object.entries(cadence)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-12)
      .map(([week, count]) => ({ week, count }));

    return {
      lastActivity: ev[0] ? ev[0].date.slice(0, 10) : (c.lastModified || c.createdAt || '').slice(0, 10),
      totals,
      cadence: cadenceArr,
      events: ev.slice(0, 50), // cap per case to bound payload
    };
  }

  // Case-status digest — one lightweight row per case. Metadata only, unless
  // the investigator has opted into Case Notes Sharing (see buildCaseNotes)
  // and/or Task Sharing (see collectSharedTasks). The two opt-ins are
  // independent and each omits its field entirely when off, so a digest from
  // a device with both switches down is byte-identical to a pre-feature one.
  function buildCaseDigest() {
    const cases = getCases();
    const sharingNotes = isNotesSharingEnabled();
    const sharingTasks = isTaskSharingEnabled();
    const tasks = collectSharedTasks(); // null when the toggle is off
    const sharingKits = isKitSharingEnabled() && !!sakCore();
    const rows = cases.map((c) => {
      const caseNumber = c.caseNumber || ('#' + (c.id || ''));
      const row = {
        caseNumber,
        label: shortLabel(c.synopsis, 60),
        state: statusLabel(c.status),
        risk: priorityLabel(c.priority),
        lastActivity: (c.lastModified || c.createdAt || '').slice(0, 10),
        assignee: c.createdBy || getIdentity().name,
        activity: buildCaseActivity(c),
      };
      const notes = buildCaseNotes(c);
      if (notes) row.notes = notes;
      const rowTasks = tasks && tasks.byCase[caseNumber];
      if (rowTasks && rowTasks.length) row.tasks = rowTasks;
      if (sharingKits && c.caseNumber) {
        const kits = sakCore().supervisorKits(c.caseNumber);
        if (kits && kits.length) row.kits = kits;
      }
      return row;
    });
    const noteCount = rows.reduce((n, r) => n + ((r.notes || []).length), 0);
    const taskCount = tasks
      ? rows.reduce((n, r) => n + ((r.tasks || []).length), 0) + tasks.unassigned.length
      : 0;
    const body = { rows };
    // Dashboard-level reminders ("Court", "Range qualification") belong to no
    // case, so they travel beside the rows rather than inside one.
    if (tasks && tasks.unassigned.length) body.unassignedTasks = tasks.unassigned;
    const manifest = {
      title: `Case-Status Digest — ${rows.length} case${rows.length === 1 ? '' : 's'}`,
      generatedAt: new Date().toISOString(),
      count: rows.length,
      // Lets the supervisor side label the delivery honestly without
      // having to walk every row.
      notesShared: sharingNotes,
      noteCount,
      tasksShared: sharingTasks,
      taskCount,
    };
    if (sharingKits) {
      manifest.kitsShared = true;
      manifest.kitCount = rows.reduce((n, r) => n + ((r.kits || []).length), 0);
    }
    return { manifest, body };
  }

  // ── Dialog ──────────────────────────────────────────────────────────────
  let overlayEl = null;

  function el(tag, style, props) {
    const e = document.createElement(tag);
    if (style) e.setAttribute('style', style);
    if (props) Object.assign(e, props);
    return e;
  }

  function close() {
    if (overlayEl && overlayEl.parentNode) overlayEl.parentNode.removeChild(overlayEl);
    overlayEl = null;
  }

  // opts:
  //   mode: 'dashboard' | 'opsplan' | 'caseReview'
  //   ops?: { caseNumber, title, date, location, risk, summary, officer } (opsplan)
  //   review?: { caseNumber, title, officer, note, sections[], fileName, pdfBase64 } (caseReview)
  function openPushDialog(opts) {
    opts = opts || {};
    const mode = opts.mode || 'dashboard';
    if (!api()) { alert('Supervisor Link is only available in the desktop app.'); return; }
    close();

    overlayEl = el('div', `position:fixed;inset:0;z-index:99999;background:rgba(4,6,10,.66);
      backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;
      font-family:'Segoe UI',system-ui,sans-serif;`);
    overlayEl.addEventListener('click', (e) => { if (e.target === overlayEl) close(); });

    const card = el('div', `width:560px;max-width:94vw;max-height:90vh;overflow:auto;
      background:linear-gradient(160deg,${C.panel2},${C.panel});border:1px solid ${C.border};
      border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.6);color:${C.text};`);
    overlayEl.appendChild(card);

    // Header
    const head = el('div', `display:flex;align-items:center;gap:12px;padding:18px 20px;border-bottom:1px solid ${C.borderSoft};`);
    head.appendChild(el('div', `width:34px;height:34px;border-radius:9px;display:grid;place-items:center;
      background:rgba(0,183,195,.14);border:1px solid rgba(0,183,195,.4);color:${C.cyan};font-weight:800;`, { textContent: '⇪' }));
    const htext = el('div', 'flex:1');
    htext.appendChild(el('div', `font-size:16px;font-weight:700;color:#fff;`, { textContent: 'Push to Supervisor' }));
    htext.appendChild(el('div', `font-size:12px;color:${C.dim};margin-top:2px;`, {
      textContent: mode === 'opsplan' ? 'Send this operations plan for digital approval'
        : mode === 'caseReview' ? 'Send this case package for supervisor review'
        : 'Share stats & case status over the LAN',
    }));
    head.appendChild(htext);
    const x = el('button', `background:none;border:none;color:${C.dim};font-size:18px;cursor:pointer;`, { textContent: '✕' });
    x.addEventListener('click', close);
    head.appendChild(x);
    card.appendChild(head);

    const bodyWrap = el('div', 'padding:18px 20px;');
    card.appendChild(bodyWrap);

    // Section: LAN node address (auto-detected; optional manual override)
    bodyWrap.appendChild(el('div', `font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:${C.faint};margin-bottom:8px;`, { textContent: 'Supervisor LAN Node' }));
    const nodeRow = el('div', 'display:flex;gap:8px;align-items:center;margin-bottom:6px;');
    const nodeInput = el('input', `flex:1;background:${C.bg};border:1px solid ${C.border};color:${C.text};
      border-radius:9px;padding:10px 12px;font-size:13px;outline:none;font-family:ui-monospace,Consolas,monospace;`,
      { type: 'text', value: getNodeUrl(), placeholder: 'auto-detect on network  (or ws://host:7071)' });
    const applyBtn = el('button', `background:${C.panel};border:1px solid ${C.border};color:${C.dim};
      border-radius:9px;padding:10px 14px;font-size:13px;cursor:pointer;white-space:nowrap;`, { textContent: 'Apply' });
    nodeRow.appendChild(nodeInput);
    nodeRow.appendChild(applyBtn);
    bodyWrap.appendChild(nodeRow);
    bodyWrap.appendChild(el('div', `font-size:11px;color:${C.faint};margin-bottom:14px;`, {
      textContent: 'Leave blank to auto-detect the Supervisor node on your network. Enter a LAN address (e.g. ws://192.168.1.52:7071) to target a specific machine.',
    }));
    applyBtn.addEventListener('click', () => { setNodeUrl(nodeInput.value); refreshSecure(); discover(); });
    nodeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { setNodeUrl(nodeInput.value); refreshSecure(); discover(); } });

    // Section: supervisor picker
    bodyWrap.appendChild(el('div', `font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:${C.faint};margin-bottom:8px;`, { textContent: 'Destination Supervisor' }));
    const pickerRow = el('div', 'display:flex;gap:8px;align-items:center;margin-bottom:6px;');
    const select = el('select', `flex:1;background:${C.bg};border:1px solid ${C.border};color:${C.text};
      border-radius:9px;padding:10px 12px;font-size:13px;outline:none;`);
    select.appendChild(el('option', '', { textContent: 'Discovering…', value: '' }));
    select.disabled = true;
    const refreshBtn = el('button', `background:${C.panel};border:1px solid ${C.border};color:${C.dim};
      border-radius:9px;padding:10px 12px;font-size:13px;cursor:pointer;`, { textContent: '↻' });
    pickerRow.appendChild(select);
    pickerRow.appendChild(refreshBtn);
    bodyWrap.appendChild(pickerRow);
    const pickerHint = el('div', `font-size:12px;color:${C.dim};min-height:16px;`);
    bodyWrap.appendChild(pickerHint);

    // Secure-link status line (device id + node pin + reset).
    const secureLine = el('div', `font-size:11px;color:${C.faint};margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;`);
    bodyWrap.appendChild(secureLine);
    async function refreshSecure() {
      try {
        const st = await api().status({ url: getNodeUrl() });
        secureLine.innerHTML = '';
        const lock = el('span', `color:${C.green};`, { textContent: '\u{1F512}' });
        secureLine.appendChild(lock);
        secureLine.appendChild(el('span', '', { textContent: `device ${st.deviceId || '—'}` }));
        secureLine.appendChild(el('span', `color:${st.nodePin ? C.green : C.amber};`, {
          textContent: st.nodePin ? `· node pinned ${st.nodePin}` : '· node not pinned (pins on connect)',
        }));
        if (st.nodePin) {
          const reset = el('a', `color:${C.cyan};cursor:pointer;text-decoration:underline;`, { textContent: 'reset pin' });
          reset.addEventListener('click', async () => { await api().resetPin({ url: getNodeUrl() }); refreshSecure(); });
          secureLine.appendChild(reset);
        }
      } catch (_) { /* ignore */ }
    }
    refreshSecure();

    // Diagnostics: layered TCP→WS→handshake probe with a copyable report.
    const diagRow = el('div', `margin-top:10px;display:flex;gap:10px;align-items:center;`);
    const diagBtn = el('button', `background:${C.panel};border:1px solid ${C.border};color:${C.cyan};
      border-radius:8px;padding:7px 12px;font-size:12px;cursor:pointer;`, { textContent: 'Run connection diagnostics' });
    const diagStatus = el('span', `font-size:11px;color:${C.faint};`);
    diagRow.appendChild(diagBtn);
    diagRow.appendChild(diagStatus);
    bodyWrap.appendChild(diagRow);
    const diagPanel = el('div', `display:none;margin-top:8px;border:1px solid ${C.border};border-radius:9px;
      background:${C.bg};padding:10px 12px;`);
    const diagPre = el('pre', `margin:0;white-space:pre-wrap;word-break:break-word;font-size:11px;line-height:1.5;
      color:${C.text};font-family:ui-monospace,Consolas,monospace;max-height:220px;overflow:auto;`);
    const diagFoot = el('div', `display:flex;gap:8px;margin-top:8px;`);
    const copyBtn = el('button', `background:${C.panel};border:1px solid ${C.border};color:${C.dim};
      border-radius:7px;padding:6px 11px;font-size:11px;cursor:pointer;`, { textContent: 'Copy report' });
    diagFoot.appendChild(copyBtn);
    diagPanel.appendChild(diagPre);
    diagPanel.appendChild(diagFoot);
    bodyWrap.appendChild(diagPanel);

    function fmtDiag(r) {
      if (!r) return 'No report.';
      const s = r.steps || {};
      const yn = (b) => (b ? 'PASS' : 'FAIL');
      const lines = [];
      lines.push('V.I.P.E.R. Supervisor-Link Diagnostics');
      lines.push('time      ' + (r.ts || '—'));
      lines.push('app       v' + (r.appVersion || '?') + '   ' + (r.platform || ''));
      lines.push('device    ' + (r.deviceId || '—'));
      lines.push('identity  ' + (r.identity && r.identity.present ? (r.identity.name + ' #' + r.identity.badge + ' / ' + (r.identity.unit || '—')) : 'NOT SET'));
      lines.push('field     "' + ((r.field && r.field.input) || '') + '"');
      lines.push('target    ' + ((r.target && r.target.url) || '—') + '   (host ' + ((r.target && r.target.host) || '—') + ' : ' + ((r.target && r.target.port) || '—') + ')');
      const dn = (r.discovery && r.discovery.nodes) || [];
      lines.push('discovery ' + (r.discovery && r.discovery.ran ? (dn.length + ' node(s)' + (r.discovery.error ? ' err=' + r.discovery.error : '')) : 'not run'));
      dn.forEach((n) => lines.push('          • ' + n.url + '  ' + (n.nodeId || '')));
      lines.push('');
      lines.push('1) TCP        ' + yn(s.tcp && s.tcp.ok) + '  ' + ((s.tcp && s.tcp.ms) || 0) + 'ms' + (s.tcp && s.tcp.error ? '  ' + s.tcp.error : ''));
      lines.push('2) WebSocket  ' + yn(s.ws && s.ws.ok) + '  ' + ((s.ws && s.ws.ms) || 0) + 'ms  hello=' + (s.ws && s.ws.helloReceived ? 'yes' : 'no') + (s.ws && s.ws.error ? '  ' + s.ws.error : ''));
      lines.push('3) Handshake  ' + yn(s.handshake && s.handshake.ok) + '  ' + ((s.handshake && s.handshake.ms) || 0) + 'ms  state=' + ((s.handshake && s.handshake.state) || '—') + (s.handshake && s.handshake.rosterCount != null ? '  roster=' + s.handshake.rosterCount : '') + (s.handshake && s.handshake.error ? '  ' + s.handshake.error : ''));
      lines.push('');
      lines.push('VERDICT   ' + (r.summary || '—'));
      if (r.hint) { lines.push(''); lines.push('HINT      ' + r.hint); }
      return lines.join('\n');
    }

    diagBtn.addEventListener('click', async () => {
      diagBtn.disabled = true;
      diagStatus.style.color = C.faint;
      diagStatus.textContent = 'Probing TCP → WebSocket → handshake…';
      diagPanel.style.display = 'block';
      diagPre.textContent = 'Running…';
      try {
        const r = await api().diagnostics({ url: getNodeUrl(), identity: getIdentity() });
        diagPre.textContent = fmtDiag(r);
        const good = r && r.steps && r.steps.handshake && r.steps.handshake.ok;
        diagStatus.style.color = good ? C.green : C.red;
        diagStatus.textContent = good ? 'Secure link OK' : 'Issue found — see report / copy it to share';
      } catch (e) {
        diagPre.textContent = 'Diagnostics failed: ' + (e && e.message || e);
        diagStatus.style.color = C.red;
        diagStatus.textContent = 'Diagnostics error';
      } finally {
        diagBtn.disabled = false;
      }
    });
    copyBtn.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(diagPre.textContent || ''); copyBtn.textContent = 'Copied ✓'; setTimeout(() => { copyBtn.textContent = 'Copy report'; }, 1500); }
      catch (_) { copyBtn.textContent = 'Copy failed'; setTimeout(() => { copyBtn.textContent = 'Copy report'; }, 1500); }
    });

    // Section: payload
    const payloadWrap = el('div', 'margin-top:16px;');
    bodyWrap.appendChild(payloadWrap);

    let getSelectedPushes; // () => [{dtype, manifest, body}]

    if (mode === 'opsplan') {
      const ops = opts.ops || {};
      payloadWrap.appendChild(el('div', `font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:${C.faint};margin-bottom:8px;`, { textContent: 'Operations Plan' }));
      const tile = el('div', `display:flex;gap:12px;align-items:center;padding:13px;border-radius:10px;
        background:${C.bg};border:1px solid ${C.borderSoft};`);
      tile.appendChild(el('div', `width:42px;height:50px;border-radius:6px;display:grid;place-items:center;
        background:rgba(239,83,80,.14);border:1px solid rgba(239,83,80,.45);color:#ef7a78;font-weight:800;font-size:11px;`, { textContent: 'PDF' }));
      const ti = el('div', 'flex:1;min-width:0;');
      ti.appendChild(el('div', `color:#fff;font-size:14px;font-weight:600;`, { textContent: ops.title || ('Operations Plan — ' + (ops.caseNumber || '')) }));
      ti.appendChild(el('div', `color:${C.dim};font-size:12px;margin-top:2px;`, {
        textContent: [ops.caseNumber, ops.date, ops.risk].filter(Boolean).join(' · ') || 'Generated at push time',
      }));
      tile.appendChild(ti);
      payloadWrap.appendChild(tile);
      payloadWrap.appendChild(el('div', `font-size:12px;color:${C.faint};margin-top:8px;`, {
        textContent: 'A one-page OPS plan PDF is generated and sent. No case files or evidence are included.',
      }));

      getSelectedPushes = async () => {
        // Prefer the FULL OPS plan PDF the case-detail view already rendered
        // (photos/maps/suspects/attachments). Fall back to the one-page
        // summary stub only if no full PDF was attached.
        const pdf = ops.pdfBase64 || await buildOpsPdf(ops);
        const fileName = ops.fileName || ((ops.caseNumber ? ops.caseNumber + '-' : '') + 'ops-plan.pdf');
        return [{
          dtype: 'opsPlan',
          manifest: {
            title: ops.title || ('Operations Plan — ' + (ops.caseNumber || '')),
            caseNumber: ops.caseNumber || '', risk: ops.risk || '',
            date: ops.date || '', location: ops.location || '',
          },
          body: { fileName, pdfBase64: pdf },
        }];
      };
    } else if (mode === 'caseReview') {
      // Case Review package. Unlike the OPS-plan branch there is NO fallback
      // builder here: the PDF is rendered by the case-detail view (which owns
      // the section data) and handed in already encoded. If it is missing the
      // push must fail loudly rather than quietly send an empty shell that a
      // supervisor would then "approve".
      const rv = opts.review || {};
      const sections = Array.isArray(rv.sections) ? rv.sections.filter(Boolean) : [];
      const approxKb = Math.max(1, Math.round(((rv.pdfBase64 || '').length * 0.75) / 1024));

      payloadWrap.appendChild(el('div', `font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:${C.faint};margin-bottom:8px;`, { textContent: 'Case Review Package' }));
      const tile = el('div', `display:flex;gap:12px;align-items:center;padding:13px;border-radius:10px;
        background:${C.bg};border:1px solid ${C.borderSoft};`);
      tile.appendChild(el('div', `width:42px;height:50px;border-radius:6px;display:grid;place-items:center;
        background:rgba(239,83,80,.14);border:1px solid rgba(239,83,80,.45);color:#ef7a78;font-weight:800;font-size:11px;`, { textContent: 'PDF' }));
      const ti = el('div', 'flex:1;min-width:0;');
      ti.appendChild(el('div', `color:#fff;font-size:14px;font-weight:600;`, {
        textContent: rv.title || ('Case Review — ' + (rv.caseNumber || '')),
      }));
      ti.appendChild(el('div', `color:${C.dim};font-size:12px;margin-top:2px;`, {
        textContent: [rv.caseNumber, sections.join(' · '), approxKb + ' KB'].filter(Boolean).join('  ·  '),
      }));
      tile.appendChild(ti);
      payloadWrap.appendChild(tile);

      if (rv.note) {
        payloadWrap.appendChild(el('div', `margin-top:10px;padding:10px 12px;border-radius:10px;
          background:${C.bg};border:1px solid ${C.borderSoft};color:${C.text};font-size:12px;line-height:1.55;
          white-space:pre-wrap;word-break:break-word;max-height:120px;overflow:auto;`, {
          textContent: 'Note to supervisor: ' + rv.note,
        }));
      }

      payloadWrap.appendChild(el('div', `font-size:12px;color:${C.faint};margin-top:8px;line-height:1.5;`, {
        textContent: 'A single PDF of the selected sections is sent. No evidence files, media or '
          + 'attachments are included. Your supervisor can approve it or return it with corrections; '
          + 'either way you will be notified here.',
      }));

      getSelectedPushes = async () => {
        if (!rv.pdfBase64) throw new Error('NO_PDF: the review package did not build');
        return [{
          dtype: 'caseReview',
          manifest: {
            title: rv.title || ('Case Review — ' + (rv.caseNumber || '')),
            // Required. The node echoes caseNumber back in delivery:decision
            // and the investigator files the result against this case in its
            // Overview log — title is free text and cannot be matched on.
            caseNumber: rv.caseNumber || '',
            officer: rv.officer || '',
            sections,
            note: rv.note || '',
            sentAt: new Date().toISOString(),
          },
          body: { fileName: rv.fileName || ((rv.caseNumber ? rv.caseNumber + '-' : '') + 'case-review.pdf'), pdfBase64: rv.pdfBase64 },
        }];
      };
    } else {
      payloadWrap.appendChild(el('div', `font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:${C.faint};margin-bottom:8px;`, { textContent: 'Datasets to Send' }));
      const stats = buildStatsSnapshot();
      const digest = buildCaseDigest();
      const mkCheck = (checked, title, sub) => {
        const row = el('label', `display:flex;gap:10px;align-items:flex-start;padding:12px;border-radius:10px;
          background:${C.bg};border:1px solid ${C.borderSoft};margin-bottom:8px;cursor:pointer;`);
        const cb = el('input', 'margin-top:2px;', { type: 'checkbox', checked });
        const tx = el('div', 'flex:1;');
        tx.appendChild(el('div', `color:#fff;font-size:13px;font-weight:600;`, { textContent: title }));
        tx.appendChild(el('div', `color:${C.dim};font-size:12px;margin-top:2px;`, { textContent: sub }));
        row.appendChild(cb); row.appendChild(tx);
        row._cb = cb;
        return row;
      };
      const rowStats = mkCheck(true, 'Stats Snapshot', `${stats.body.headline[0].value} cases · clearance ${stats.body.headline[3].value}`);
      const sharedNotes = digest.manifest.noteCount || 0;
      const sharedTasks = digest.manifest.taskCount || 0;
      const digestBits = [`${digest.body.rows.length} case rows`];
      if (sharedNotes) digestBits.push(`${sharedNotes} case note${sharedNotes === 1 ? '' : 's'}`);
      if (sharedTasks) digestBits.push(`${sharedTasks} task${sharedTasks === 1 ? '' : 's'}`);
      if (digest.manifest.kitsShared) {
        const sharedKits = digest.manifest.kitCount || 0;
        digestBits.push(`${sharedKits} kit${sharedKits === 1 ? '' : 's'}`);
      }
      if (!sharedNotes && !sharedTasks) digestBits.push('metadata only, no content');
      const rowDigest = mkCheck(true, 'Case-Status Digest', digestBits.join(' · '));
      payloadWrap.appendChild(rowStats);
      payloadWrap.appendChild(rowDigest);

      // Both sharing switches are Settings-level preferences, not per-push
      // choices, so the dialog's job here is disclosure: make it impossible to
      // send content without having seen that you are about to. Each switch
      // gets its own banner — a single merged one would let an investigator
      // who only meant to share their calendar skim past the notes warning.
      const mkWarn = (text) => el('div', `margin:-2px 0 8px;padding:10px 12px;border-radius:10px;
        background:rgba(245,158,11,.10);border:1px solid rgba(245,158,11,.40);
        color:#fbbf24;font-size:12px;line-height:1.5;`, { textContent: text });

      if (sharedNotes) {
        payloadWrap.appendChild(mkWarn(
          '📝 Case Notes Sharing is ON — the text of ' + sharedNotes + ' note'
          + (sharedNotes === 1 ? '' : 's') + ' will be readable by your supervisor. '
          + 'Attachments and assigned-person names are not sent. '
          + 'Turn this off in Settings → Supervisor Link.'));
      }
      if (sharedTasks) {
        payloadWrap.appendChild(mkWarn(
          '🗓️ Task Sharing is ON — ' + sharedTasks + ' task'
          + (sharedTasks === 1 ? '' : 's') + ' (title, notes, due date and priority) '
          + 'will be readable by your supervisor, including reminders not tied to a case. '
          + 'Attached file names are not sent. Turn this off in Settings → Supervisor Link.'));
      }

      getSelectedPushes = async () => {
        const out = [];
        if (rowStats._cb.checked) out.push({ dtype: 'stats', manifest: stats.manifest, body: stats.body });
        if (rowDigest._cb.checked) out.push({ dtype: 'caseStatus', manifest: digest.manifest, body: digest.body });
        return out;
      };
    }

    // Footer
    const foot = el('div', `display:flex;gap:10px;align-items:center;padding:16px 20px;border-top:1px solid ${C.borderSoft};`);
    const result = el('div', `flex:1;font-size:13px;color:${C.dim};`);
    const cancel = el('button', `background:${C.panel};border:1px solid ${C.border};color:${C.text};
      border-radius:9px;padding:10px 16px;font-size:13px;cursor:pointer;`, { textContent: 'Cancel' });
    cancel.addEventListener('click', close);
    const pushBtn = el('button', `background:${C.blue};border:1px solid ${C.blue};color:#fff;font-weight:600;
      border-radius:9px;padding:10px 18px;font-size:13px;cursor:pointer;opacity:.55;`, { textContent: 'Push' });
    pushBtn.disabled = true;
    foot.appendChild(result); foot.appendChild(cancel); foot.appendChild(pushBtn);
    card.appendChild(foot);

    // ── discovery ──
    let roster = [];
    async function discover() {
      select.disabled = true; pushBtn.disabled = true; pushBtn.style.opacity = '.55';
      select.innerHTML = '';
      const manual = getNodeUrl();
      select.appendChild(el('option', '', { textContent: manual ? 'Connecting…' : 'Scanning network…', value: '' }));
      pickerHint.style.color = C.dim;
      pickerHint.textContent = manual ? '' : 'Searching the LAN for a Supervisor node…';
      const res = await api().discover({ identity: getIdentity(), url: manual });
      if (!res || !res.ok) {
        select.innerHTML = '';
        const err = (res && res.error) || '';
        select.appendChild(el('option', '', { textContent: 'Secure link unavailable', value: '' }));
        pickerHint.style.color = C.red;
        if (/NODE_PIN_MISMATCH/.test(err)) {
          pickerHint.textContent = 'Node key changed — pin mismatch (possible rogue node). Reset the pin only if you trust this node.';
        } else if (/DEVICE_REVOKED/.test(err)) {
          pickerHint.textContent = 'This device has been revoked by the supervisor/node. Contact the administrator.';
        } else if (/NODE_PROOF_FAILED/.test(err)) {
          pickerHint.textContent = 'Node failed its identity proof — refusing to connect.';
        } else if (!manual) {
          pickerHint.textContent = 'No Supervisor node found on the network. Make sure the Supervisor app is running and on the same Wi-Fi, or enter its address manually below.';
        } else {
          pickerHint.textContent = 'Could not reach the Supervisor node at ' + manual + '. Check the address and that the app is running — then click "Run connection diagnostics" below for details.';
        }
        refreshSecure();
        return;
      }
      // Reflect the resolved address (auto-detected or manual) into the field.
      if (res.url) { nodeInput.value = res.url; setNodeUrl(res.url); }
      refreshSecure();
      roster = res.roster || [];
      select.innerHTML = '';
      if (!roster.length) {
        select.appendChild(el('option', '', { textContent: 'No supervisors online', value: '' }));
        pickerHint.style.color = C.amber;
        pickerHint.textContent = 'Node found at ' + (res.url || '') + ', but no Supervisor is registered/online there.';
        return;
      }
      select.disabled = false;
      roster.forEach((s) => {
        select.appendChild(el('option', '', { textContent: `${s.name} — ${s.unit || 'Unit'} (${s.badge || s.deviceId})`, value: s.deviceId }));
      });
      pickerHint.style.color = C.dim;
      pickerHint.textContent = `${roster.length} supervisor${roster.length === 1 ? '' : 's'} online`
        + (res.url ? ` · ${res.url}` : '') + '.';
      pushBtn.disabled = false; pushBtn.style.opacity = '1';
    }
    refreshBtn.addEventListener('click', discover);

    pushBtn.addEventListener('click', async () => {
      const to = select.value;
      if (!to) return;
      pushBtn.disabled = true; pushBtn.style.opacity = '.55'; pushBtn.textContent = 'Sending…';
      result.style.color = C.dim; result.textContent = 'Preparing payload…';
      const sent = [];
      try {
        const pushes = await getSelectedPushes();
        if (!pushes.length) { result.style.color = C.amber; result.textContent = 'Select at least one item.'; pushBtn.disabled = false; pushBtn.style.opacity = '1'; pushBtn.textContent = 'Push'; return; }
        let delivered = 0, queued = 0;
        for (const p of pushes) {
          const ack = await api().push({ identity: getIdentity(), url: getNodeUrl(), to, dtype: p.dtype, manifest: p.manifest, body: p.body });
          if (!ack || !ack.ok) throw new Error((ack && ack.error) || 'PUSH_FAILED');
          if (ack.delivered) delivered++; else queued++;
          sent.push(p.dtype);
        }
        result.style.color = C.green;
        const target = roster.find((r) => r.deviceId === to);
        recordPush(sent, target ? target.name : '');
        result.textContent = `✓ Sent to ${target ? target.name : 'supervisor'}` +
          (queued ? ` (${queued} queued — offline)` : '');
        pushBtn.textContent = 'Done';
        pushBtn.style.background = C.green; pushBtn.style.borderColor = C.green;
        pushBtn.disabled = false; pushBtn.style.opacity = '1';
        pushBtn.onclick = close;
      } catch (e) {
        // Whatever did go out before the failure still counts.
        if (sent.length) recordPush(sent, '');
        result.style.color = C.red;
        result.textContent = 'Push failed: ' + (e && e.message || e);
        pushBtn.disabled = false; pushBtn.style.opacity = '1'; pushBtn.textContent = 'Retry';
      }
    });

    document.body.appendChild(overlayEl);
    discover();
  }

  // Build an OPS-plan PDF in the main process (pdf-lib). Returns base64.
  async function buildOpsPdf(ops) {
    const built = await window.electronAPI.supervisorLink.buildOpsPdf(ops);
    if (built && built.ok) return built.pdfBase64;
    throw new Error((built && built.error) || 'PDF_BUILD_FAILED');
  }

  // ── ICAC assignment receiver + inbox ────────────────────────────────────
  // Supervisor -> investigator direction. A supervisor pushes a CyberTip
  // NUMBER (never PII); we surface it as a dashboard alert. The investigator
  // acknowledges and launches a case in their OWN app, then downloads the
  // report contents from their ICAC system. The ack is routed back so the
  // supervisor can document that the assignment was received.
  const INBOX_KEY = 'viperIcacAssignments';
  let inboxPanelEl = null;

  function inboxGet() { return lsJSON(INBOX_KEY, []); }
  function inboxSave(list) { try { localStorage.setItem(INBOX_KEY, JSON.stringify(list)); } catch (_) {} }
  function pendingCount() { return inboxGet().filter((a) => a.status !== 'acknowledged').length; }

  function toast(msg, kind) {
    if (typeof window.viperToast === 'function') { try { window.viperToast(msg, kind || 'info'); return; } catch (_) {} }
    console.log('[SupervisorLink]', msg);
  }

  function upsertAssignment(a) {
    if (a && isRemoved('icac', a.id)) return;
    const list = inboxGet();
    const i = list.findIndex((x) => x.id === a.id);
    if (i >= 0) list[i] = { ...list[i], ...a };
    else list.unshift(a);
    inboxSave(list);
    renderInboxBadge();
    if (inboxPanelEl) renderInboxList();
  }

  // Inbox counts are surfaced through the Dashboard's top notification bell
  // (see index.html showNotifications).  No floating bottom-right button — it
  // used to overlap the Resource Hub magnifier.  We just recompute counts,
  // refresh any host-owned dropdown that's listening, and (for backward-compat)
  // any legacy floating panel that happens to be open.
  function emitInboxUpdate() {
    try {
      window.dispatchEvent(new CustomEvent('supervisor-inbox-updated', { detail: getInboxCounts() }));
    } catch (_) {}
  }

  function getInboxCounts() {
    return {
      cyberPending: pendingCount(),
      cyberTotal: inboxGet().length,
      casePending: casePendingCount(),
      caseTotal: caseInboxGet().length,
      reviewPending: reviewPendingCount(),
      reviewTotal: reviewGet().length,
      totalPending: pendingCount() + casePendingCount() + reviewPendingCount(),
    };
  }

  function renderInboxBadge() {
    if (inboxPanelEl) renderInboxList();
    emitInboxUpdate();
  }

  function priBadge(p) {
    const c = p === 'High' ? C.red : p === 'Low' ? C.faint : C.amber;
    return `<span style="border:1px solid ${c};color:${c};border-radius:6px;padding:1px 7px;font-size:11px;">${p || 'Medium'}</span>`;
  }

  function renderInboxList(body) {
    body = body || (inboxPanelEl && inboxPanelEl.querySelector('#icacInboxBody'));
    if (!body) return;
    const list = inboxGet();
    if (!list.length) {
      body.innerHTML = `<div style="color:${C.dim};font-size:13px;padding:16px 4px;">No CyberTip assignments yet.</div>`;
      return;
    }
    body.innerHTML = '';
    for (const a of list) {
      const ackd = a.status === 'acknowledged';
      const row = el('div', `border:1px solid ${C.border};border-radius:10px;padding:12px 14px;
        margin-bottom:10px;background:${C.panel2};`);
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-family:ui-monospace,Consolas,monospace;color:#fff;font-size:15px;">${a.cybertipNumber || '—'}</span>
          ${priBadge(a.priority)}
          <span style="margin-left:auto;color:${ackd ? C.green : C.amber};font-size:12px;">${ackd ? '✓ Acknowledged' : 'Pending'}</span>
        </div>
        <div style="color:${C.dim};font-size:12px;margin-top:6px;">From ${a.from || 'Supervisor'} · ${a.sentAt ? new Date(a.sentAt).toLocaleString() : ''}</div>
        ${a.note ? `<div style="color:${C.text};font-size:12.5px;margin-top:6px;">${escapeHtml(a.note)}</div>` : ''}
        ${a.caseNumber ? `<div style="color:${C.cyan};font-size:12px;margin-top:6px;">Case ${escapeHtml(a.caseNumber)}</div>` : ''}
      `;
      row.firstElementChild.appendChild(removeButton('icac', a.id, {
        confirm: !ackd,
        title: 'Remove from list',
        confirmTitle: 'Not acknowledged yet — your supervisor will not be told you received it. Click again to remove.',
      }));
      if (!ackd) {
        const actions = el('div', 'display:flex;gap:8px;margin-top:10px;');
        const launch = el('button', `flex:1;padding:7px;border-radius:8px;border:1px solid ${C.cyan};
          background:rgba(0,183,195,.16);color:${C.cyan};cursor:pointer;font-size:12.5px;`, { textContent: 'Acknowledge & Launch Case' });
        launch.addEventListener('click', () => acknowledge(a.id, true));
        const ackOnly = el('button', `padding:7px 12px;border-radius:8px;border:1px solid ${C.border};
          background:transparent;color:${C.dim};cursor:pointer;font-size:12.5px;`, { textContent: 'Acknowledge' });
        ackOnly.addEventListener('click', () => acknowledge(a.id, false));
        actions.appendChild(launch); actions.appendChild(ackOnly);
        row.appendChild(actions);
      }
      body.appendChild(row);
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function openInbox() {
    if (inboxPanelEl) { closeInbox(); return; }
    inboxPanelEl = el('div', `position:fixed;right:18px;bottom:80px;z-index:99991;width:min(380px,92vw);
      max-height:70vh;overflow:auto;background:${C.panel};border:1px solid ${C.border};border-radius:14px;
      box-shadow:0 12px 40px rgba(0,0,0,.6);font-family:'Segoe UI',system-ui,sans-serif;padding:16px;`);
    const head = el('div', 'display:flex;align-items:center;gap:8px;margin-bottom:12px;');
    head.innerHTML = `<div style="color:#fff;font-weight:600;font-size:15px;">CyberTip Assignments</div>`;
    const x = el('button', `margin-left:auto;background:transparent;border:none;color:${C.dim};font-size:18px;cursor:pointer;`, { textContent: '✕' });
    x.addEventListener('click', closeInbox);
    head.appendChild(x);
    const body = el('div', '', { id: 'icacInboxBody' });
    inboxPanelEl.appendChild(head);
    inboxPanelEl.appendChild(body);
    document.body.appendChild(inboxPanelEl);
    renderInboxList();
  }

  function closeInbox() {
    if (inboxPanelEl && inboxPanelEl.parentNode) inboxPanelEl.parentNode.removeChild(inboxPanelEl);
    inboxPanelEl = null;
  }

  // Create a local case for the CyberTip (investigator opens it in their app).
  function launchCaseForTip(a) {
    const cases = lsJSON('viperCases', []);
    let caseNumber = 'CT-' + (a.cybertipNumber || Date.now());
    let n = 1;
    while (cases.find((c) => c.caseNumber === caseNumber)) caseNumber = 'CT-' + a.cybertipNumber + '-' + (++n);
    const now = new Date().toISOString();
    const newCase = {
      id: Date.now(),
      caseNumber,
      category: 'ICAC CyberTip',
      synopsis: `ICAC CyberTip ${a.cybertipNumber} assigned by ${a.from || 'Supervisor'}.` + (a.note ? ` Note: ${a.note}` : ''),
      cybertipNumber: a.cybertipNumber || '',
      status: 'active',
      priority: a.priority === 'High' ? 3 : a.priority === 'Low' ? 1 : 2,
      modules: [],
      tabOrder: ['overview'],
      createdAt: now,
      createdBy: lsGet('viper_customer_name') || 'Investigator',
      lastModified: now,
    };
    cases.push(newCase);
    try { localStorage.setItem('viperCases', JSON.stringify(cases)); } catch (_) {}
    if (typeof window.updateDashboardCaseData === 'function') { try { window.updateDashboardCaseData(); } catch (_) {} }
    return newCase;
  }

  async function acknowledge(assignmentId, launch) {
    const list = inboxGet();
    const a = list.find((x) => x.id === assignmentId);
    if (!a) return;
    let caseNumber = a.caseNumber || null;
    let newCase = null;
    if (launch) {
      newCase = launchCaseForTip(a);
      caseNumber = newCase.caseNumber;
    }
    // Route the acknowledgement back to the supervisor.
    if (api()) {
      try {
        const res = await api().icacAck({
          assignmentId, caseNumber,
          identity: getIdentity(),
          url: getNodeUrl() || undefined,
        });
        if (!res || !res.ok) toast('Acknowledged locally — could not reach supervisor: ' + ((res && res.error) || 'offline'), 'warning');
        else toast('CyberTip ' + a.cybertipNumber + ' acknowledged', 'success');
      } catch (e) {
        toast('Acknowledged locally — supervisor unreachable', 'warning');
      }
    }
    a.status = 'acknowledged';
    a.caseNumber = caseNumber;
    a.acknowledgedAt = new Date().toISOString();
    inboxSave(list);
    renderInboxBadge();
    if (inboxPanelEl) renderInboxList();
    if (launch && newCase && typeof window.openCaseDetail === 'function') {
      closeInbox();
      try { window.openCaseDetail(newCase.id); } catch (_) {}
    }
  }

  // ── Case assignment receiver + inbox ────────────────────────────────────
  // Supervisor -> investigator direction, mirror of the ICAC CyberTip inbox
  // but for supervisor-authored CASE assignments. Only the case NUMBER + the
  // supervisor's own description/note/priority cross the wire — never the
  // investigator's own case content. The bell sits just above the CyberTip one.
  const CASE_INBOX_KEY = 'viperCaseAssignments';
  let caseInboxPanelEl = null;
  function caseInboxGet() { return lsJSON(CASE_INBOX_KEY, []); }
  function caseInboxSave(list) { try { localStorage.setItem(CASE_INBOX_KEY, JSON.stringify(list)); } catch (_) {} }
  function casePendingCount() { return caseInboxGet().filter((a) => a.status !== 'acknowledged').length; }

  function upsertCaseAssignment(a) {
    if (a && isRemoved('case', a.id)) return;
    const list = caseInboxGet();
    const i = list.findIndex((x) => x.id === a.id);
    if (i >= 0) list[i] = { ...list[i], ...a };
    else list.unshift(a);
    caseInboxSave(list);
    renderCaseInboxBadge();
    if (caseInboxPanelEl) renderCaseInboxList();
  }

  function renderCaseInboxBadge() {
    if (caseInboxPanelEl) renderCaseInboxList();
    emitInboxUpdate();
  }

  function renderCaseInboxList(body) {
    body = body || (caseInboxPanelEl && caseInboxPanelEl.querySelector('#caseInboxBody'));
    if (!body) return;
    const list = caseInboxGet();
    if (!list.length) {
      body.innerHTML = `<div style="color:${C.dim};font-size:13px;padding:16px 4px;">No case assignments yet.</div>`;
      return;
    }
    body.innerHTML = '';
    for (const a of list) {
      const ackd = a.status === 'acknowledged';
      const row = el('div', `border:1px solid ${C.border};border-radius:10px;padding:12px 14px;
        margin-bottom:10px;background:${C.panel2};`);
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-family:ui-monospace,Consolas,monospace;color:#fff;font-size:15px;">${escapeHtml(a.caseNumber || '—')}</span>
          ${priBadge(a.priority)}
          <span style="margin-left:auto;color:${ackd ? C.green : C.amber};font-size:12px;">${ackd ? '✓ Acknowledged' : 'Pending'}</span>
        </div>
        <div style="color:${C.dim};font-size:12px;margin-top:6px;">From ${escapeHtml(a.from || 'Supervisor')} · ${a.sentAt ? new Date(a.sentAt).toLocaleString() : ''}</div>
        ${a.description ? `<div style="color:${C.text};font-size:12.5px;margin-top:6px;">${escapeHtml(a.description)}</div>` : ''}
        ${a.note ? `<div style="color:${C.dim};font-size:12px;margin-top:4px;">${escapeHtml(a.note)}</div>` : ''}
        ${a.openedCaseNumber ? `<div style="color:${C.cyan};font-size:12px;margin-top:6px;">Opened ${escapeHtml(a.openedCaseNumber)}</div>` : ''}
      `;
      row.firstElementChild.appendChild(removeButton('case', a.id, {
        confirm: !ackd,
        title: 'Remove from list',
        confirmTitle: 'Not acknowledged yet — your supervisor will not be told you received it. Click again to remove.',
      }));
      if (!ackd) {
        const actions = el('div', 'display:flex;gap:8px;margin-top:10px;');
        const launch = el('button', `flex:1;padding:7px;border-radius:8px;border:1px solid ${C.cyan};
          background:rgba(0,183,195,.16);color:${C.cyan};cursor:pointer;font-size:12.5px;`, { textContent: 'Acknowledge & Launch Case' });
        launch.addEventListener('click', () => caseAcknowledge(a.id, true));
        const ackOnly = el('button', `padding:7px 12px;border-radius:8px;border:1px solid ${C.border};
          background:transparent;color:${C.dim};cursor:pointer;font-size:12.5px;`, { textContent: 'Acknowledge' });
        ackOnly.addEventListener('click', () => caseAcknowledge(a.id, false));
        actions.appendChild(launch); actions.appendChild(ackOnly);
        row.appendChild(actions);
      }
      body.appendChild(row);
    }
  }

  function openCaseInbox() {
    if (caseInboxPanelEl) { closeCaseInbox(); return; }
    caseInboxPanelEl = el('div', `position:fixed;right:18px;bottom:142px;z-index:99991;width:min(380px,92vw);
      max-height:70vh;overflow:auto;background:${C.panel};border:1px solid ${C.border};border-radius:14px;
      box-shadow:0 12px 40px rgba(0,0,0,.6);font-family:'Segoe UI',system-ui,sans-serif;padding:16px;`);
    const head = el('div', 'display:flex;align-items:center;gap:8px;margin-bottom:12px;');
    head.innerHTML = `<div style="color:#fff;font-weight:600;font-size:15px;">Case Assignments</div>`;
    const x = el('button', `margin-left:auto;background:transparent;border:none;color:${C.dim};font-size:18px;cursor:pointer;`, { textContent: '✕' });
    x.addEventListener('click', closeCaseInbox);
    head.appendChild(x);
    const body = el('div', '', { id: 'caseInboxBody' });
    caseInboxPanelEl.appendChild(head);
    caseInboxPanelEl.appendChild(body);
    document.body.appendChild(caseInboxPanelEl);
    renderCaseInboxList();
  }

  function closeCaseInbox() {
    if (caseInboxPanelEl && caseInboxPanelEl.parentNode) caseInboxPanelEl.parentNode.removeChild(caseInboxPanelEl);
    caseInboxPanelEl = null;
  }

  // Open a local case for the assignment, using the SUPERVISOR's case number.
  function launchCaseForAssignment(a) {
    const cases = lsJSON('viperCases', []);
    // The supervisor types this case number, so it can arrive padded or in a
    // different letter case than the copy the investigator already has.
    // Compare normalised so the "-2" suffix actually fires — otherwise
    // "2026-01506 " sails past the collision check and lands on the
    // dashboard as a second, identical-LOOKING case.
    //
    // A collision still forks to a suffixed case number rather than opening
    // the existing case: the supervisor's assignment is its own piece of
    // work, and silently folding it into a case the investigator already
    // has would hide the assignment.
    const norm = (v) => (window.viperSnapshot && window.viperSnapshot.normCaseNumber)
      ? window.viperSnapshot.normCaseNumber(v)
      : String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toUpperCase();
    let caseNumber = String(a.caseNumber || ('MC-' + Date.now())).trim();
    const base = caseNumber;
    let n = 1;
    while (cases.find((c) => norm(c && c.caseNumber) === norm(caseNumber))) caseNumber = base + '-' + (++n);
    const now = new Date().toISOString();
    const newCase = {
      id: Date.now(),
      caseNumber,
      category: String(a.caseType || a.category || 'Assigned Case').slice(0, 60),
      synopsis: (a.description || ('Case ' + caseNumber + ' assigned by ' + (a.from || 'Supervisor') + '.')) + (a.note ? ' Note: ' + a.note : ''),
      status: 'active',
      priority: a.priority === 'High' ? 3 : a.priority === 'Low' ? 1 : 2,
      modules: [],
      tabOrder: ['overview'],
      createdAt: now,
      createdBy: lsGet('viper_customer_name') || 'Investigator',
      lastModified: now,
    };
    cases.push(newCase);
    try { localStorage.setItem('viperCases', JSON.stringify(cases)); } catch (_) {}
    if (typeof window.updateDashboardCaseData === 'function') { try { window.updateDashboardCaseData(); } catch (_) {} }
    return newCase;
  }

  async function caseAcknowledge(assignmentId, launch) {
    const list = caseInboxGet();
    const a = list.find((x) => x.id === assignmentId);
    if (!a) return;
    let openedCaseNumber = a.openedCaseNumber || null;
    let newCase = null;
    if (launch) {
      newCase = launchCaseForAssignment(a);
      openedCaseNumber = newCase.caseNumber;
    }
    if (api()) {
      try {
        const res = await api().caseAck({
          assignmentId, caseNumber: openedCaseNumber,
          identity: getIdentity(), url: getNodeUrl() || undefined,
        });
        if (!res || !res.ok) toast('Acknowledged locally — could not reach supervisor: ' + ((res && res.error) || 'offline'), 'warning');
        else toast('Case ' + (a.caseNumber || '') + ' acknowledged', 'success');
      } catch (e) {
        toast('Acknowledged locally — supervisor unreachable', 'warning');
      }
    }
    a.status = 'acknowledged';
    a.openedCaseNumber = openedCaseNumber;
    a.acknowledgedAt = new Date().toISOString();
    caseInboxSave(list);
    renderCaseInboxBadge();
    if (caseInboxPanelEl) renderCaseInboxList();
    if (launch && newCase && typeof window.openCaseDetail === 'function') {
      closeCaseInbox();
      try { window.openCaseDetail(newCase.id); } catch (_) {}
    }
  }

  // ── Case review decision receiver ───────────────────────────────────────
  // Investigator -> supervisor -> investigator. The officer pushes a case
  // review package (dtype 'caseReview'); the supervisor approves it or
  // returns it with corrections; the node routes `delivery:decision` back
  // here. Two things have to happen with that decision, and they are NOT the
  // same thing:
  //   1. Notify  — a dashboard toast + a bell entry, so it is seen now.
  //   2. Record  — append it to the CASE itself, so it is still there in six
  //                months when someone asks who signed off and what they
  //                said. A toast is not a record.
  // This lives in the always-loaded module rather than the case-detail page
  // because the decision almost always lands while the case page is closed —
  // the officer pushed it and moved on.
  const REVIEW_KEY = 'viperSupervisorReviews';
  function reviewGet() { return lsJSON(REVIEW_KEY, []); }
  function reviewSave(list) { try { localStorage.setItem(REVIEW_KEY, JSON.stringify(list)); } catch (_) {} }
  // "Pending" here means UNREAD, not undecided: by the time a decision
  // reaches the investigator it is already final. What is outstanding is the
  // officer's attention, which is exactly what a bell badge should count.
  function reviewPendingCount() { return reviewGet().filter((r) => !r.seen).length; }

  function normCase(v) {
    if (window.viperSnapshot && window.viperSnapshot.normCaseNumber) {
      try { return window.viperSnapshot.normCaseNumber(v); } catch (_) {}
    }
    return String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toUpperCase();
  }

  // Append the decision to the case record so the Overview tab can show it.
  // Deliberately does NOT touch status, priority or workflow: the user was
  // explicit that supervisor review is advisory. It also does not bump
  // lastModified — the investigator did not modify the case, and silently
  // reshuffling their dashboard sort order because a supervisor clicked a
  // button would be a surprising side effect.
  function writeReviewToCase(r) {
    if (!r || !r.caseNumber) return false;
    const cases = lsJSON('viperCases', []);
    const c = cases.find((x) => x && normCase(x.caseNumber) === normCase(r.caseNumber));
    if (!c) return false;
    if (!Array.isArray(c.supervisorReviews)) c.supervisorReviews = [];
    const entry = {
      deliveryId: r.deliveryId, decision: r.decision, comments: r.comments || '',
      by: r.by || 'Supervisor', at: r.at || new Date().toISOString(),
      title: r.title || '', sections: r.sections || [],
    };
    const i = c.supervisorReviews.findIndex((x) => x && x.deliveryId === entry.deliveryId);
    if (i >= 0) c.supervisorReviews[i] = { ...c.supervisorReviews[i], ...entry };
    else c.supervisorReviews.unshift(entry);
    try { localStorage.setItem('viperCases', JSON.stringify(cases)); } catch (_) { return false; }
    // The case-detail page may be open right now with its own in-memory copy
    // of this case; tell it so the Overview panel updates without a reload.
    // It is also the page's cue to fold the entry into currentCase before its
    // next save overwrites the record we just wrote.
    try {
      window.dispatchEvent(new CustomEvent('viper-supervisor-review', {
        detail: { caseNumber: r.caseNumber, entry },
      }));
    } catch (_) {}
    return true;
  }

  function upsertReview(r, opts) {
    opts = opts || {};
    // Removed from the bell list, but the decision is still part of the
    // case record — keep writing it there.
    if (r && isRemoved('review', r.deliveryId)) { writeReviewToCase(r); return false; }
    const list = reviewGet();
    const i = list.findIndex((x) => x && x.deliveryId === r.deliveryId);
    const isNew = i < 0;
    if (isNew) list.unshift(r);
    else list[i] = { ...list[i], ...r, seen: list[i].seen };
    reviewSave(list);
    writeReviewToCase(r);
    emitInboxUpdate();
    if (isNew && opts.announce) {
      const ok = r.decision === 'approved';
      toast(
        (ok ? '✓ Case review APPROVED' : '↩ Case review RETURNED for corrections')
        + (r.caseNumber ? ' — ' + r.caseNumber : '')
        + (r.comments ? ': ' + r.comments : ''),
        ok ? 'success' : 'warning');
    }
    return isNew;
  }

  function markReviewSeen(deliveryId) {
    const list = reviewGet();
    const r = list.find((x) => x && x.deliveryId === deliveryId);
    if (!r || r.seen) return;
    r.seen = true;
    reviewSave(list);
    emitInboxUpdate();
  }

  // ── Removing notifications from the bell list ────────────────────────────
  // The reconcile-on-paint calls re-send every assignment / decision the node
  // still holds, so a removed row would come straight back. Removed ids are
  // remembered here; a NEW assignment has a new id and still arrives.
  // Removing never touches the case: review decisions stay on the case's
  // Overview, and an opened case stays opened.
  const REMOVED_KEY = 'viperRemovedNotifications';
  const REMOVED_CAP = 1000;
  function removedGet() {
    const v = lsJSON(REMOVED_KEY, {});
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  }
  function isRemoved(kind, id) {
    if (id == null || id === '') return false;
    const l = removedGet()[kind];
    return Array.isArray(l) && l.includes(String(id));
  }
  const REMOVE_STORES = {
    icac: { get: () => inboxGet(), save: (l) => inboxSave(l), key: 'id' },
    case: { get: () => caseInboxGet(), save: (l) => caseInboxSave(l), key: 'id' },
    review: { get: () => reviewGet(), save: (l) => reviewSave(l), key: 'deliveryId' },
  };
  function removeNotification(kind, id) {
    const s = REMOVE_STORES[kind];
    if (!s || id == null || id === '') return false;
    const all = removedGet();
    const l = Array.isArray(all[kind]) ? all[kind] : [];
    if (!l.includes(String(id))) l.push(String(id));
    all[kind] = l.slice(-REMOVED_CAP);
    try { localStorage.setItem(REMOVED_KEY, JSON.stringify(all)); } catch (_) { return false; }
    const list = s.get();
    const next = list.filter((x) => !(x && String(x[s.key]) === String(id)));
    if (next.length !== list.length) s.save(next);
    if (inboxPanelEl) renderInboxList();
    if (caseInboxPanelEl) renderCaseInboxList();
    emitInboxUpdate();
    return true;
  }

  // Trash button for a notification row. Items the officer has not dealt
  // with yet (pending assignment, unread decision) take a second click so a
  // stray click can't silently drop work — no native confirm(), which steals
  // focus from inputs in Electron.
  function removeButton(kind, id, opts) {
    opts = opts || {};
    const b = el('button', `${opts.pushRight ? 'margin-left:auto;' : 'margin-left:6px;'}display:inline-flex;align-items:center;gap:4px;
      background:transparent;border:1px solid transparent;color:${C.faint};cursor:pointer;border-radius:6px;
      padding:3px 5px;font-size:11.5px;line-height:1;`, { type: 'button', title: opts.title || 'Remove from list' });
    b.setAttribute('data-notif-remove', kind);
    const icon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
    b.innerHTML = icon;
    let armed = false, timer = null;
    b.addEventListener('mouseenter', () => { if (!armed) b.style.color = C.red; });
    b.addEventListener('mouseleave', () => { if (!armed) b.style.color = C.faint; });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      if (opts.confirm && !armed) {
        armed = true;
        b.innerHTML = icon + '<span>Remove?</span>';
        b.style.color = C.red;
        b.style.borderColor = C.red;
        b.title = opts.confirmTitle || 'Click again to remove';
        timer = setTimeout(() => {
          armed = false;
          b.innerHTML = icon; b.style.color = C.faint; b.style.borderColor = 'transparent';
          b.title = opts.title || 'Remove from list';
        }, 4000);
        return;
      }
      if (timer) clearTimeout(timer);
      removeNotification(kind, id);
    });
    return b;
  }

  function renderReviewInboxInto(container) {
    if (!container) return;
    const list = reviewGet();
    if (!list.length) {
      container.innerHTML = `<div style="color:${C.dim};font-size:13px;padding:16px 4px;">No supervisor decisions yet.</div>`;
      return;
    }
    container.innerHTML = '';
    for (const r of list) {
      const ok = r.decision === 'approved';
      const tone = ok ? C.green : C.amber;
      const row = el('div', `border:1px solid ${C.border};border-radius:10px;padding:12px 14px;
        margin-bottom:10px;background:${C.panel2};${r.seen ? 'opacity:.62;' : ''}`);
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-family:ui-monospace,Consolas,monospace;color:#fff;font-size:15px;">${escapeHtml(r.caseNumber || '—')}</span>
          <span style="border:1px solid ${tone};color:${tone};border-radius:6px;padding:1px 7px;font-size:11px;">${ok ? 'Approved' : 'Returned'}</span>
          ${r.seen ? '' : `<span style="margin-left:auto;color:${C.cyan};font-size:11px;">NEW</span>`}
        </div>
        <div style="color:${C.dim};font-size:12px;margin-top:6px;">${escapeHtml(r.by || 'Supervisor')} · ${r.at ? new Date(r.at).toLocaleString() : ''}</div>
        ${r.comments ? `<div style="color:${C.text};font-size:12.5px;margin-top:6px;white-space:pre-wrap;">${escapeHtml(r.comments)}</div>`
          : `<div style="color:${C.faint};font-size:12px;margin-top:6px;">No comments.</div>`}
      `;
      row.firstElementChild.appendChild(removeButton('review', r.deliveryId, {
        pushRight: !!r.seen,
        confirm: !r.seen,
        title: 'Remove from list (the decision stays on the case Overview)',
        confirmTitle: 'Not read yet. Click again to remove — the decision stays on the case Overview.',
      }));
      const actions = el('div', 'display:flex;gap:8px;margin-top:10px;');
      if (r.caseNumber) {
        const open = el('button', `flex:1;padding:7px;border-radius:8px;border:1px solid ${C.cyan};
          background:rgba(0,183,195,.16);color:${C.cyan};cursor:pointer;font-size:12.5px;`, { textContent: 'Open Case' });
        open.addEventListener('click', () => {
          markReviewSeen(r.deliveryId);
          const c = lsJSON('viperCases', []).find((x) => x && normCase(x.caseNumber) === normCase(r.caseNumber));
          if (c && typeof window.openCaseDetail === 'function') { try { window.openCaseDetail(c.id); } catch (_) {} }
          else toast('Case ' + r.caseNumber + ' is not on this machine.', 'warning');
        });
        actions.appendChild(open);
      }
      if (!r.seen) {
        const seen = el('button', `padding:7px 12px;border-radius:8px;border:1px solid ${C.border};
          background:transparent;color:${C.dim};cursor:pointer;font-size:12.5px;`, { textContent: 'Mark read' });
        seen.addEventListener('click', () => { markReviewSeen(r.deliveryId); renderReviewInboxInto(container); });
        actions.appendChild(seen);
      }
      if (actions.children.length) row.appendChild(actions);
      container.appendChild(row);
    }
  }

  // Shape a node decision event / reconcile row into a stored review.
  function reviewFromEvent(p) {
    return {
      deliveryId: p.deliveryId,
      caseNumber: p.caseNumber || '',
      title: p.title || '',
      decision: p.decision === 'approved' ? 'approved' : 'returned',
      comments: p.comments || '',
      by: p.by || 'Supervisor',
      at: p.at || new Date().toISOString(),
      seen: false,
    };
  }

  let receiverStarted = false;
  function initAssignmentReceiver() {
    // Receiving supervisor assignments is ON by default in the desktop app;
    // only an explicit opt-out disables it.
    if (lsGet('viperSupervisorLinkEnabled') === 'false') return;
    if (!api()) return;
    receiverStarted = true;

    // Start the persistent receiver so assignments arrive while idle.
    // Blank node url ('') => undefined => main process auto-discovers.
    api().listen({ identity: getIdentity(), url: getNodeUrl() || undefined }).catch(() => {});

    // Fold live assignment events into the inbox.
    api().onEvent((evt) => {
      if (!evt) return;
      if (evt.kind === 'icac:assign:new') {
        const p = evt.payload || {};
        upsertAssignment({
          id: p.id,
          cybertipNumber: p.cybertipNumber,
          priority: p.priority || null,
          note: p.note || '',
          from: p.from || 'Supervisor',
          fromBadge: p.fromBadge || '',
          sentAt: p.sentAt || new Date().toISOString(),
          status: 'pending',
        });
        toast('New CyberTip assigned: ' + (p.cybertipNumber || ''), 'info');
        return;
      }
      if (evt.kind === 'case:assign:new') {
        const p = evt.payload || {};
        upsertCaseAssignment({
          id: p.id,
          caseNumber: p.caseNumber,
          description: p.description || '',
          priority: p.priority || null,
          note: p.note || '',
          from: p.from || 'Supervisor',
          fromBadge: p.fromBadge || '',
          sentAt: p.sentAt || new Date().toISOString(),
          status: 'pending',
        });
        toast('New case assigned: ' + (p.caseNumber || ''), 'info');
        return;
      }
      if (evt.kind === 'delivery:decision') {
        const p = evt.payload || {};
        // The node routes a decision for EVERY delivery type (stats and
        // case-status digests included). Only case-review packages are a
        // review loop the officer is waiting on; approving a stats snapshot
        // is not news.
        if (p.dtype && p.dtype !== 'caseReview') return;
        if (!p.deliveryId) return;
        upsertReview(reviewFromEvent(p), { announce: true });
        return;
      }
    });

    // Reconcile with the node on paint (offline-queued assignments, etc.).
    api().icacAssignments({ identity: getIdentity(), url: getNodeUrl() || undefined })
      .then((r) => {
        if (!r || !r.ok) return;
        for (const a of r.assignments || []) {
          upsertAssignment({
            id: a.id,
            cybertipNumber: a.cybertipNumber,
            priority: a.priority || null,
            note: a.note || '',
            from: a.fromName || 'Supervisor',
            sentAt: a.sentAt,
            status: a.status === 'acknowledged' ? 'acknowledged' : 'pending',
            caseNumber: a.caseNumber || null,
          });
        }
      })
      .catch(() => {});

    // Reconcile CASE assignments with the node on paint (offline-queued, etc.).
    api().caseAssignments({ identity: getIdentity(), url: getNodeUrl() || undefined })
      .then((r) => {
        if (!r || !r.ok) return;
        for (const a of r.assignments || []) {
          upsertCaseAssignment({
            id: a.id,
            caseNumber: a.caseNumber,
            description: a.description || '',
            priority: a.priority || null,
            note: a.note || '',
            from: a.fromName || 'Supervisor',
            sentAt: a.sentAt,
            status: a.status === 'acknowledged' ? 'acknowledged' : 'pending',
            openedCaseNumber: a.ackCaseNumber || null,
          });
        }
      })
      .catch(() => {});

    // Reconcile case-review DECISIONS the node queued while this machine was
    // offline. This is the common case, not the edge case: the officer pushes
    // a package and closes the laptop, and the supervisor reviews it later.
    // Without this the decision would only ever arrive if both sides happened
    // to be online at the same moment.
    api().myDeliveries({ identity: getIdentity(), url: getNodeUrl() || undefined })
      .then((r) => {
        if (!r || !r.ok) return;
        for (const d of r.deliveries || []) {
          if (d.dtype !== 'caseReview' || !d.decision) continue;
          upsertReview({
            deliveryId: d.id,
            caseNumber: (d.manifest && d.manifest.caseNumber) || '',
            title: (d.manifest && d.manifest.title) || '',
            decision: d.decision.decision === 'approved' ? 'approved' : 'returned',
            comments: d.decision.comments || '',
            by: d.decision.by || 'Supervisor',
            at: d.decision.at || d.sentAt,
            seen: false,
          }, { announce: false });
        }
      })
      .catch(() => {});

    renderInboxBadge();
    renderCaseInboxBadge();
    emitInboxUpdate();
  }

  // Boot the receiver once the DOM is ready, and react to the feature toggle.
  function bootReceiver() {
    initAssignmentReceiver();
    window.addEventListener('storage', (e) => {
      if (e && e.key === 'viperSupervisorLinkEnabled' && e.newValue !== 'false') initAssignmentReceiver();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootReceiver);
  else bootReceiver();

  // Host-owned rendering: the Dashboard bell dropdown passes in its own
  // container elements and we render the assignment rows (with working
  // Acknowledge / Launch buttons) directly into them.
  function renderInboxInto(container) { renderInboxList(container); }
  function renderCaseInboxInto(container) { renderCaseInboxList(container); }

  window.SupervisorLink = {
    getIdentity, openPushDialog, buildStatsSnapshot, buildCaseDigest,
    openInbox, openCaseInbox,
    getInboxCounts, renderInboxInto, renderCaseInboxInto,
    removeNotification, isNotificationRemoved: isRemoved,
    renderReviewInboxInto, getCaseReviews: reviewGet, markReviewSeen,
    getLastPush, recordPush, pushReminder,
  };
})();
