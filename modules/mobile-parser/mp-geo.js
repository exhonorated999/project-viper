/**
 * Mobile Parser — location analysis (pure)
 * ─────────────────────────────────────────────────────────────────────────
 * Arithmetic over location records for the Locations map: places the phone
 * kept returning to, where it was at a given time, passes through a circle,
 * one day's track, and the stretches with no location record.
 *
 * Rules: nothing is labelled (no "home", no "work"); places are numbered by
 * record count. Times are instants (UTC milliseconds). Hours of day and
 * calendar days use the clock the investigator chooses (UTC unless they pick
 * a zone); callers state which. Distances are straight lines between the
 * recorded points. A position between two records is never made up: the
 * nearest record and the time to it are given instead.
 *
 * Browser: window.MobileParserGeo · Node tests: module.exports.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module && module.exports) module.exports = api;
    if (root) root.MobileParserGeo = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const MIN = 60000, HOUR = 3600000, DAY = 86400000, Q = 900000;
    const R_EARTH = 6371008.8;
    const rad = (d) => d * Math.PI / 180;
    const pad = (n) => (n < 10 ? '0' : '') + n;
    const num = (v) => (typeof v === 'number' && isFinite(v) ? v : (v != null && v !== '' && isFinite(+v) ? +v : null));

    /** Great-circle distance in metres. */
    function dist(aLat, aLng, bLat, bLng) {
        const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
        const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
        return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(s)));
    }
    const pdist = (a, b) => dist(a.lat, a.lng, b.lat, b.lng);

    /** "850 m" · "3.4 km" · "120 km". */
    function fmtDist(m) {
        if (m == null || !isFinite(m)) return '';
        if (m < 1000) return `${Math.round(m)} m`;
        return m < 100000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000).toLocaleString()} km`;
    }

    /** "45 s" · "12 min" · "3 h 10 min" · "2 d 4 h". */
    function fmtSpan(ms) {
        if (ms == null || !isFinite(ms)) return '';
        const s = Math.max(0, Math.round(ms / 1000));
        if (s < 60) return `${s} s`;
        const m = Math.round(s / 60);
        if (m < 60) return `${m} min`;
        const h = Math.floor(m / 60), r = m % 60;
        if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
        const d = Math.floor(h / 24), hh = h % 24;
        return hh ? `${d} d ${hh} h` : `${d} d`;
    }

    // ─── clock (hours of day / calendar days in a chosen zone) ──────────

    const _clocks = new Map();

    /**
     * clock('UTC' | IANA zone). Unknown zones fall back to UTC with ok:false.
     * offset(ms) = minutes east of UTC at that instant (memoised per 15 min).
     */
    function clock(zone) {
        const want = zone && zone !== 'UTC' ? String(zone) : 'UTC';
        if (_clocks.has(want)) return _clocks.get(want);
        let fmt = null, ok = true;
        if (want !== 'UTC') {
            try {
                fmt = new Intl.DateTimeFormat('en-US', { timeZone: want, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
            } catch (_) { fmt = null; ok = false; }
        }
        const zoneName = fmt ? want : 'UTC';
        const memo = new Map();
        function offset(ms) {
            if (!fmt) return 0;
            const k = Math.floor(ms / Q);
            let v = memo.get(k);
            if (v === undefined) {
                const at = k * Q;
                const p = {};
                for (const x of fmt.formatToParts(new Date(at))) p[x.type] = x.value;
                const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, (+p.hour) % 24, +p.minute, +p.second);
                v = Math.round((asUtc - at) / MIN);
                memo.set(k, v);
            }
            return v;
        }
        const localMs = (ms) => ms + offset(ms) * MIN;
        function parts(ms) {
            const d = new Date(localMs(ms));
            return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() };
        }
        const dayKey = (ms) => { const p = parts(ms); return `${p.y}-${pad(p.mo)}-${pad(p.d)}`; };
        /** Wall time in this zone → instant. Gaps/overlaps at a clock change resolve to the earlier offset. */
        function toUtc(y, mo, d, h, mi) {
            const guess = Date.UTC(y, mo - 1, d, h || 0, mi || 0);
            const t1 = guess - offset(guess) * MIN;
            return guess - offset(t1) * MIN;
        }
        /** 'YYYY-MM-DD' → [start, end) of that calendar day in this zone. */
        function dayRange(key) {
            const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
            if (!m) return null;
            const from = toUtc(+m[1], +m[2], +m[3], 0, 0);
            const n = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1));
            return [from, toUtc(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate(), 0, 0)];
        }
        /** 'YYYY-MM-DDTHH:MM' (datetime-local) in this zone → instant, or null. */
        function parseLocal(s) {
            const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(s || '').trim());
            return m ? toUtc(+m[1], +m[2], +m[3], +m[4], +m[5]) : null;
        }
        function toInput(ms) { const p = parts(ms); return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`; }
        function fmt2(ms, sec) {
            if (ms == null || !isFinite(ms)) return '';
            const p = parts(ms);
            return `${p.y}-${pad(p.mo)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}${sec ? ':' + pad(p.s) : ''}`;
        }
        const hm = (ms) => { const p = parts(ms); return `${pad(p.h)}:${pad(p.mi)}`; };
        const c = { zone: zoneName, ok, isUtc: !fmt, offset, localMs, parts, dayKey, toUtc, dayRange, parseLocal, toInput, fmt: fmt2, hm,
                    label: fmt ? zoneName : 'UTC' };
        _clocks.set(want, c);
        return c;
    }

    // ─── points ─────────────────────────────────────────────────────────

    /**
     * Location records (MobileParserAdapters) → points, timed first by time,
     * then the untimed. { pts, accDropped, noAcc, visits }.
     * maxAcc: records whose accuracy is recorded and worse are left out;
     * records with no accuracy are kept (and counted).
     */
    function toPoints(records, opts) {
        const maxAcc = num(opts && opts.maxAcc);
        const pts = [];
        let accDropped = 0, noAcc = 0, visits = 0;
        for (const rec of (records || [])) {
            if (!rec || rec.kind !== 'location') continue;
            const s = rec.src || {};
            const lat = num(s.lat), lng = num(s.lng != null ? s.lng : s.lon);
            if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
            const acc = num(s.accuracy);
            if (acc == null) noAcc++;
            if (maxAcc != null && acc != null && acc > maxAcc) { accDropped++; continue; }
            const visit = String(rec.recordId || '').indexOf('location:v:') === 0;
            const t = rec.time && typeof rec.time.ms === 'number' && isFinite(rec.time.ms) ? rec.time.ms : null;
            let end = visit ? num(s.end) : null;
            if (end != null && (t == null || end <= t)) end = null;
            if (visit) visits++;
            pts.push({ rec, rid: rec.recordId, lat, lng, t, end, visit, acc });
        }
        pts.sort((a, b) => (a.t == null ? (b.t == null ? 0 : 1) : b.t == null ? -1 : a.t - b.t));
        pts.forEach((p, i) => { p.i = i; });
        return { pts, accDropped, noAcc, visits };
    }

    const endOf = (p) => (p.end != null ? p.end : p.t);

    /** Search index: timed points + visits by start. */
    function index(pts) {
        const timed = [];
        const visits = [];
        for (const p of (pts || [])) {
            if (p.t == null) continue;
            timed.push(p);
            if (p.visit && p.end != null) visits.push(p);
        }
        // Longest visit so far (for the "contains" search).
        let maxSpan = 0;
        for (const v of visits) maxSpan = Math.max(maxSpan, v.end - v.t);
        return { timed, visits, maxSpan };
    }

    /** Last index i with arr[i].t <= ms (or -1). */
    function lastAtOrBefore(arr, ms) {
        let lo = 0, hi = arr.length - 1, ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid].t <= ms) { ans = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return ans;
    }

    /** Visits whose [start, until] contains ms. */
    function visitsAt(ix, ms) {
        const out = [];
        let i = lastAtOrBefore(ix.visits, ms);
        for (; i >= 0; i--) {
            const v = ix.visits[i];
            if (ms - v.t > ix.maxSpan) break;
            if (v.end >= ms) out.push(v);
        }
        return out.reverse();
    }

    /**
     * Where the records put the phone around one instant.
     * { inVisit:[pt], before, after, gapBefore, gapAfter, within, between }
     * before = the record whose time (or visit end) is the latest at or before ms;
     * after = the first record at or after ms. between = straight-line metres.
     */
    function whereAt(ix, ms, windowMs) {
        const win = windowMs == null ? 30 * MIN : windowMs;
        const inVisit = visitsAt(ix, ms);
        const T = ix.timed;
        const bi = lastAtOrBefore(T, ms);
        let before = bi >= 0 ? T[bi] : null;
        // A visit that started earlier but ended later than `before` started is the later evidence.
        for (const v of ix.visits) {
            if (v.end > ms || v.t > ms) continue;
            if (!before || v.end > endOf(before)) before = v;
        }
        let after = null;
        for (let i = Math.max(0, bi); i < T.length; i++) { if (T[i].t >= ms && T[i] !== before) { after = T[i]; break; } }
        const gapBefore = before ? Math.max(0, ms - Math.min(endOf(before), ms)) : null;
        const gapAfter = after ? after.t - ms : null;
        const within = inVisit.length > 0 || (gapBefore != null && gapBefore <= win) || (gapAfter != null && gapAfter <= win);
        return {
            ms, inVisit, before, after, gapBefore, gapAfter, within, windowMs: win,
            between: before && after ? pdist(before, after) : null,
            betweenMs: before && after ? after.t - endOf(before) : null,
        };
    }

    /**
     * The phone's record nearest in time to ms, if within maxGap.
     * { pt, gap, inVisit, side: 'visit'|'before'|'after' } or { pt:null, gap }.
     */
    function nearestAt(ix, ms, maxGap) {
        const iv = visitsAt(ix, ms);
        if (iv.length) return { pt: iv[iv.length - 1], gap: 0, inVisit: true, side: 'visit' };
        const T = ix.timed;
        const bi = lastAtOrBefore(T, ms);
        const b = bi >= 0 ? T[bi] : null, a = bi + 1 < T.length ? T[bi + 1] : null;
        const gb = b ? ms - Math.min(endOf(b), ms) : Infinity, ga = a ? a.t - ms : Infinity;
        const best = gb <= ga ? { pt: b, gap: gb, side: 'before' } : { pt: a, gap: ga, side: 'after' };
        if (!best.pt) return { pt: null, gap: null };
        if (maxGap != null && best.gap > maxGap) return { pt: null, gap: best.gap };
        best.inVisit = false;
        return best;
    }

    // ─── places ─────────────────────────────────────────────────────────

    /** Hour slots (local hour index) covered by a point or a visit, capped at 31 days. */
    function slotsOf(p, ck, cb) {
        const t0 = p.t, t1 = Math.min(endOf(p), p.t + 31 * DAY);
        let t = t0;
        let last = null;
        while (t <= t1) {
            const s = Math.floor(ck.localMs(t) / HOUR);
            if (s !== last) { cb(s); last = s; }
            let nx = (s + 1) * HOUR - ck.offset(t) * MIN; // next local hour boundary
            if (nx <= t) nx = t + HOUR;
            t = nx;
        }
        const se = Math.floor(ck.localMs(t1) / HOUR);
        if (se !== last) cb(se);
    }

    const slotDay = (s) => { const d = new Date(Math.floor(s / 24) * DAY); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };

    /**
     * Group points into places: a grid of `radius`-metre cells; the busiest
     * cell and its 8 neighbours form a place, then the next busiest free cell.
     * Places with fewer than minRecords records and no visit are left out.
     * Numbered by record count (1 = most records).
     *
     * Each: { id, n, visits, lat, lng, r, members:[pt], dwellMs, first, last,
     *         days, nights, hours[24], weekdays[7], timed }
     * days/nights are calendar days in the chosen clock; nights = days with a
     * record or a visit between 00:00 and 05:59.
     */
    function places(pts, opts) {
        const o = opts || {};
        const radius = Math.max(10, num(o.radius) || 100);
        const minRecords = Math.max(1, num(o.minRecords) || 3);
        const ck = o.clock || clock('UTC');
        const cells = new Map();
        for (const p of (pts || [])) {
            const cx = Math.floor(p.lng * 111320 * Math.cos(rad(p.lat)) / radius);
            const cy = Math.floor(p.lat * 110574 / radius);
            const key = cx + ':' + cy;
            let c = cells.get(key);
            if (!c) { c = { key, cx, cy, list: [] }; cells.set(key, c); }
            c.list.push(p);
        }
        const order = Array.from(cells.values()).sort((a, b) => (b.list.length - a.list.length) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const taken = new Set();
        const groups = [];
        let unplaced = 0;
        for (const c of order) {
            if (taken.has(c.key)) continue;
            const members = [];
            for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
                const k = (c.cx + dx) + ':' + (c.cy + dy);
                const n = cells.get(k);
                if (!n || taken.has(k)) continue;
                taken.add(k);
                for (const p of n.list) members.push(p);
            }
            const nv = members.reduce((s, p) => s + (p.visit ? 1 : 0), 0);
            if (members.length < minRecords && !nv) { unplaced += members.length; continue; }
            groups.push(members);
        }
        const out = groups.map((members) => {
            let sLat = 0, sLng = 0;
            for (const p of members) { sLat += p.lat; sLng += p.lng; }
            const lat = sLat / members.length, lng = sLng / members.length;
            const ds = members.map(p => dist(lat, lng, p.lat, p.lng)).sort((a, b) => a - b);
            const r = Math.max(15, ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.9))] || 0);
            let first = null, last = null, dwellMs = 0, visits = 0, timed = 0;
            const slots = new Set();
            for (const p of members) {
                if (p.visit) { visits++; if (p.end != null && p.t != null) dwellMs += p.end - p.t; }
                if (p.t == null) continue;
                timed++;
                if (first == null || p.t < first) first = p.t;
                const e = endOf(p);
                if (last == null || e > last) last = e;
                slotsOf(p, ck, (s) => slots.add(s));
            }
            const hours = new Array(24).fill(0);
            const days = new Set(), nights = new Set();
            for (const s of slots) {
                const h = ((s % 24) + 24) % 24;
                hours[h]++;
                const d = slotDay(s);
                days.add(d);
                if (h < 6) nights.add(d);
            }
            const weekdays = new Array(7).fill(0);
            for (const d of days) weekdays[new Date(d + 'T00:00:00Z').getUTCDay()]++;
            return { n: members.length, visits, lat, lng, r, members, dwellMs, first, last, timed,
                     days: days.size, nights: nights.size, dayList: Array.from(days).sort(), hours, weekdays };
        });
        out.sort((a, b) => (b.n - a.n) || ((a.first == null ? Infinity : a.first) - (b.first == null ? Infinity : b.first)));
        out.forEach((p, i) => { p.id = i + 1; });
        return { places: out, unplaced, radius, minRecords };
    }

    /** Place id per point id: Map(rid → place). */
    function placeIndex(list) {
        const m = new Map();
        for (const pl of (list || [])) for (const p of pl.members) m.set(p.rid, pl);
        return m;
    }

    // ─── near a spot ────────────────────────────────────────────────────

    /**
     * Times the records put the phone inside a circle.
     * A pass = consecutive timed records inside; it ends at a record outside
     * or when two inside records are more than splitMs apart.
     * Each pass: { arrive, leave, recs:[pt], minDist, before, after, overlapOnly }
     *   before = the record just before the first inside one (where the phone
     *   was last seen before), after = the record just after the last one.
     * overlap: also count records whose accuracy circle reaches the circle.
     */
    function near(pts, lat, lng, radius, opts) {
        const o = opts || {};
        const R = Math.max(1, num(radius) || 100);
        const split = num(o.splitMs) || HOUR;
        const from = num(o.from), to = num(o.to);
        const passes = [];
        let cur = null, prev = null;
        let inside = 0, overlapOnly = 0, untimedInside = 0;
        const close = (after) => { if (cur) { cur.after = after || null; passes.push(cur); cur = null; } };
        for (const p of (pts || [])) {
            const d = dist(lat, lng, p.lat, p.lng);
            const isIn = d <= R;
            const ov = !isIn && p.acc != null && d - p.acc <= R;
            const hit = isIn || (o.overlap && ov);
            if (p.t == null) { if (hit) untimedInside++; continue; }
            if (from != null && endOf(p) < from) continue;
            if (to != null && p.t >= to) continue;
            if (ov && !o.overlap) overlapOnly++;
            if (hit) {
                inside++;
                if (cur && p.t - cur.leave > split) close(p);
                if (!cur) cur = { arrive: p.t, leave: endOf(p), recs: [], minDist: d, before: prev, after: null, overlapOnly: 0 };
                cur.recs.push(p);
                cur.leave = Math.max(cur.leave, endOf(p));
                if (d < cur.minDist) cur.minDist = d;
                if (!isIn) cur.overlapOnly++;
            } else {
                close(p);
            }
            prev = p;
        }
        close(null);
        return { passes, inside, overlapOnly, untimedInside, radius: R };
    }

    // ─── one day ────────────────────────────────────────────────────────

    /** Days with records: [{ day, n }] in the chosen clock, oldest first. */
    function daysOf(pts, ck) {
        const m = new Map();
        for (const p of (pts || [])) {
            if (p.t == null) continue;
            const k = ck.dayKey(p.t);
            m.set(k, (m.get(k) || 0) + 1);
        }
        return Array.from(m.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, n]) => ({ day, n }));
    }

    /**
     * One calendar day's records in time order, the legs between them and
     * the gaps longer than gapMs (including from midnight to the first record
     * and from the last record to midnight).
     */
    function dayTrack(pts, day, ck, gapMs) {
        const range = ck.dayRange(day);
        if (!range) return null;
        const [from, to] = range;
        const g = num(gapMs) || 30 * MIN;
        const list = (pts || []).filter(p => p.t != null && p.t < to && endOf(p) >= from);
        const legs = [];
        const gaps = [];
        let distM = 0;
        for (let i = 1; i < list.length; i++) {
            const a = list[i - 1], b = list[i];
            const ms = b.t - endOf(a);
            const d = pdist(a, b);
            distM += d;
            const gap = ms > g;
            legs.push({ a, b, ms, d, gap });
            if (gap) gaps.push({ from: endOf(a), to: b.t, ms, a, b, d });
        }
        if (list.length) {
            const lead = list[0].t - from;
            if (lead > g) gaps.unshift({ from, to: list[0].t, ms: lead, a: null, b: list[0], edge: 'start' });
            const tail = to - Math.min(to, endOf(list[list.length - 1]));
            if (tail > g) gaps.push({ from: endOf(list[list.length - 1]), to, ms: tail, a: list[list.length - 1], b: null, edge: 'end' });
        }
        return { day, from, to, pts: list, legs, gaps, distM };
    }

    /** Last record at or before ms within one day's list (no position is made up). */
    function positionAt(list, ms) {
        const i = lastAtOrBefore(list, ms);
        return i >= 0 ? list[i] : null;
    }

    // ─── gaps over the whole extraction ─────────────────────────────────

    /** Stretches longer than minMs with no location record (a visit covers start→until). Longest first. */
    function gapsOf(pts, minMs, limit) {
        const g = num(minMs) || 6 * HOUR;
        const out = [];
        let covered = null, last = null;
        for (const p of (pts || [])) {
            if (p.t == null) continue;
            if (covered != null && p.t - covered > g) out.push({ from: covered, to: p.t, ms: p.t - covered, a: last, b: p });
            const e = endOf(p);
            if (covered == null || e > covered) { covered = e; last = p; }
        }
        const total = out.length;
        out.sort((a, b) => b.ms - a.ms);
        return { gaps: limit ? out.slice(0, limit) : out, total, minMs: g };
    }

    return { MIN, HOUR, DAY, dist, fmtDist, fmtSpan, clock, toPoints, index, whereAt, nearestAt, visitsAt,
             places, placeIndex, near, daysOf, dayTrack, positionAt, gapsOf, endOf };
}));
