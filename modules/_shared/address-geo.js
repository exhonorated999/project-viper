/**
 * Address -> map position, shared by the case page (suspects, victims,
 * involved persons, Ops Plan) and Settings (hospital / briefing templates).
 *
 * Lookup service: OpenStreetMap Nominatim only (usage policy: at most one
 * request per second). Addresses are not sent anywhere else. When
 * OpenStreetMap cannot place an address the user types GPS coordinates or
 * clicks the map to drop a pin.
 *
 * A saved position is stored on the record that owns the address:
 *   { lat, lng, source: 'osm' | 'manual' | 'pin', matched, query, forText, savedAt }
 * `source` says where the position came from, so a hand-placed pin is
 * never shown as a lookup match. `forText` is the address text the
 * position was saved for; once that address is edited the position is
 * "out of date" and is not used for routing until verified again.
 */
(function (root) {
    'use strict';

    const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
    const GAP_MS = 1100;
    let lastCall = 0;

    const SOURCE_LABEL = {
        osm: 'OpenStreetMap match',
        manual: 'Manual GPS coordinates',
        pin: 'Map pin placed by user'
    };

    // US-style phone numbers, optionally labelled / with an extension.
    const PHONE_RE = /(?:\b(?:ph|phone|tel|telephone)\s*[.:#]?\s*)?(?:\+?1[\s.\-]?)?(?:\(\d{3}\)|\b\d{3})[\s.\-]?\d{3}[\s.\-]?\d{4}\b(?:\s*(?:x|ext\.?)\s*\d+)?/gi;
    // Unit designators. The unit itself must start with a digit or be a
    // single letter, so "Lot Rd" or "Suite Ave" stay put.
    const UNIT_SRC = '(?:,\\s*|\\s+)(?:apt|apartment|unit|ste|suite|spc|space|lot|rm|room|bldg|building|floor|trlr|trailer|#)\\.?\\s*#?\\s*(?:\\d[\\w\\-]*|[a-z](?:-?\\d+)?)(?![\\w])';

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

    /** "34.0737, -117.3507" (also space separated / in brackets) -> {lat,lng}. */
    function parseCoords(s) {
        const t = String(s == null ? '' : s).trim();
        const m = t.match(/^\(?\s*(-?\d{1,2}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)\s*\)?$/);
        if (!m) return null;
        const lat = Number(m[1]), lng = Number(m[2]);
        if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
        return { lat, lng };
    }

    function isPhoneOnly(s) {
        const t = String(s || '').replace(PHONE_RE, '').replace(/[\s,.;:()\-]+/g, '');
        return t === '' && /\d{7,}/.test(String(s || '').replace(/\D/g, ''));
    }

    /** Remove phone numbers, ZIP+4 suffixes, separators and stray commas. */
    function cleanAddress(s) {
        let t = String(s == null ? '' : s);
        if (parseCoords(t)) return t.trim();
        t = t.replace(/[\r\n\t]+/g, ', ');
        t = t.replace(PHONE_RE, ' ');
        t = t.replace(/\b(\d{5})-\d{4}\b/g, '$1');
        t = t.replace(/\s*[\u2014\u2013|]\s*/g, ', ');
        t = t.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').replace(/(?:,\s*){2,}/g, ', ');
        return t.replace(/^[\s,]+|[\s,]+$/g, '').trim();
    }

    function unitOf(s) {
        const m = String(s || '').match(new RegExp(UNIT_SRC, 'i'));
        return m ? m[0].replace(/^[,\s]+/, '') : '';
    }

    function stripUnit(s) {
        return String(s || '').replace(new RegExp(UNIT_SRC, 'gi'), '')
            .replace(/\s+,/g, ',').replace(/(?:,\s*){2,}/g, ', ').replace(/\s{2,}/g, ' ')
            .replace(/^[\s,]+|[\s,]+$/g, '').trim();
    }

    /**
     * Ops Plan fields imported from Settings read "Name — Address — Phone".
     * Keep the address part: drop the leading name when a later part looks
     * like an address, and drop phone-only parts.
     */
    function opsFieldAddress(v) {
        const t = String(v == null ? '' : v).trim();
        if (!t || parseCoords(t)) return t;
        const parts = t.split(/\s*[\u2014\u2013]\s*/).map(p => p.trim()).filter(Boolean);
        if (parts.length < 2) return cleanAddress(t);
        const rest = parts.slice(1).filter(p => !isPhoneOnly(p));
        const looksAddr = rest.some(p => /\d/.test(p));
        const keep = looksAddr ? rest : parts.filter(p => !isPhoneOnly(p));
        return cleanAddress(keep.join(', '));
    }

    /** Comparable form of an address (case, punctuation, phone ignored). */
    function norm(s) {
        return cleanAddress(s).toLowerCase().replace(/[^a-z0-9.\-]+/g, ' ').trim();
    }

    function isValid(geo) {
        if (!geo || typeof geo !== 'object') return false;
        const ok = v => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && isFinite(Number(v));
        if (!ok(geo.lat) || !ok(geo.lng)) return false;
        return Math.abs(Number(geo.lat)) <= 90 && Math.abs(Number(geo.lng)) <= 180;
    }

    function isStale(geo, text) {
        if (!isValid(geo)) return false;
        return norm(geo.forText || '') !== norm(text || '');
    }

    /** Queries to try, most specific first. */
    function queriesFor(address) {
        const q1 = cleanAddress(address);
        const out = [];
        if (q1) out.push({ q: q1, relaxed: false, unit: '' });
        const unit = unitOf(q1);
        const q2 = unit ? stripUnit(q1) : '';
        if (q2 && q2 !== q1) out.push({ q: q2, relaxed: true, unit });
        return out;
    }

    async function nominatim(q, fetchFn, gapMs) {
        const wait = lastCall + gapMs - Date.now();
        if (wait > 0) await sleep(wait);
        lastCall = Date.now();
        const url = NOMINATIM + '?format=json&limit=1&q=' + encodeURIComponent(q);
        const res = await fetchFn(url, { headers: { Accept: 'application/json' } });
        if (res.status === 429) {
            const e = new Error('rate'); e.userMessage = 'OpenStreetMap is limiting lookups. Wait a few seconds and search again.'; throw e;
        }
        if (!res.ok) {
            const e = new Error('http'); e.userMessage = 'OpenStreetMap lookup failed (HTTP ' + res.status + ').'; throw e;
        }
        const data = await res.json();
        if (!Array.isArray(data) || !data.length) return null;
        const lat = parseFloat(data[0].lat), lng = parseFloat(data[0].lon);
        if (!isFinite(lat) || !isFinite(lng)) return null;
        return { lat, lng, display: data[0].display_name || '' };
    }

    /**
     * Look an address up. Typed coordinates are accepted as-is. Otherwise
     * OpenStreetMap is asked for the cleaned address, then again without
     * the unit number. Resolves { ok, lat, lng, source, matched, query,
     * relaxed, droppedUnit } or { ok:false, error }.
     */
    async function lookup(address, opts) {
        opts = opts || {};
        const fetchFn = opts.fetch || (root.fetch ? root.fetch.bind(root) : null);
        const gapMs = opts.gapMs != null ? opts.gapMs : GAP_MS;
        const raw = String(address == null ? '' : address).trim();
        if (!raw) return { ok: false, error: 'No address entered.' };
        const c = parseCoords(raw);
        if (c) return { ok: true, lat: c.lat, lng: c.lng, source: 'manual', matched: '', query: raw, relaxed: false, droppedUnit: '' };
        if (!fetchFn) return { ok: false, error: 'Map lookup is not available here.' };
        const queries = queriesFor(raw);
        try {
            for (const q of queries) {
                const r = await nominatim(q.q, fetchFn, gapMs);
                if (r) return { ok: true, lat: r.lat, lng: r.lng, source: 'osm', matched: r.display, query: q.q, relaxed: q.relaxed, droppedUnit: q.unit };
            }
        } catch (e) {
            return { ok: false, network: true, error: e.userMessage || 'Could not reach OpenStreetMap. Check the connection, or enter GPS coordinates.' };
        }
        return { ok: false, error: 'OpenStreetMap could not find this address. Enter GPS coordinates or click the map to drop a pin.' };
    }

    function fmt(n) { return Number(n).toFixed(5); }

    /** { state: 'none'|'saved'|'stale', label, detail } */
    function describe(geo, text) {
        if (!isValid(geo)) return { state: 'none', label: 'Map position not verified', detail: '' };
        const src = SOURCE_LABEL[geo.source] || 'Saved position';
        const detail = fmt(geo.lat) + ', ' + fmt(geo.lng);
        if (isStale(geo, text)) return { state: 'stale', label: 'Address changed since the map position was saved', detail: src + ' \u00b7 ' + detail };
        return { state: 'saved', label: src, detail };
    }

    function chipHTML(geo, text) {
        const d = describe(geo, text);
        const col = d.state === 'saved' ? '#34d399' : d.state === 'stale' ? '#fbbf24' : '#9ca3af';
        const tip = d.state === 'saved' && geo.matched ? 'Matched: ' + geo.matched : d.detail;
        return '<span class="viper-geo-chip" data-geo-state="' + d.state + '" title="' + esc(tip) + '" ' +
            'style="display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 8px;border-radius:9999px;' +
            'border:1px solid ' + col + '66;color:' + col + ';background:' + col + '14">' +
            '\uD83D\uDCCD ' + esc(d.label) + (d.detail ? ' <span style="opacity:.75">\u00b7 ' + esc(d.state === 'stale' ? 'verify again' : d.detail) + '</span>' : '') +
            '</span>';
    }

    // ── Verify modal ────────────────────────────────────────────────
    /**
     * openVerify({ title, address, geo, onSave(geo|null) })
     * onSave(null) = the user removed the saved position.
     */
    function openVerify(opts) {
        opts = opts || {};
        const doc = root.document;
        const L = root.L;
        const address = String(opts.address || '').trim();
        const prev = isValid(opts.geo) ? opts.geo : null;
        let cur = prev ? { lat: Number(prev.lat), lng: Number(prev.lng), source: prev.source || 'manual', matched: prev.matched || '', query: prev.query || '' } : null;
        let map = null, marker = null;

        const inp = 'width:100%;padding:6px 10px;background:#0b1220;border:1px solid #4b5563;border-radius:8px;color:#fff;font-size:13px';
        const btn = (bg, bd, fg) => 'padding:6px 14px;border-radius:8px;font-size:13px;cursor:pointer;background:' + bg + ';border:1px solid ' + bd + ';color:' + fg;

        const overlay = doc.createElement('div');
        overlay.className = 'viper-geo-verify';
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;z-index:10050;padding:16px';
        overlay.innerHTML =
            '<div style="width:100%;max-width:720px;max-height:92vh;overflow:auto;background:#111827;border:1px solid #374151;border-radius:14px;padding:20px;color:#e5e7eb">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">' +
                '<h3 style="font-size:18px;font-weight:700;color:#fff;margin:0">\uD83D\uDCCD Verify address on map</h3>' +
                '<button type="button" data-g="close" style="background:none;border:none;color:#9ca3af;font-size:20px;cursor:pointer">\u00d7</button>' +
              '</div>' +
              (opts.title ? '<p style="font-size:12px;color:#9ca3af;margin:0 0 10px">' + esc(opts.title) + '</p>' : '') +
              '<label style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">Search for (edit to add city/state if it is not found)</label>' +
              '<div style="display:flex;gap:8px;margin-bottom:8px">' +
                '<input type="text" data-g="q" style="' + inp + '" value="' + esc(address) + '" placeholder="Street, city, state \u2014 or 34.07370, -117.35067">' +
                '<button type="button" data-g="search" style="' + btn('rgba(0,217,255,.15)', '#00d9ff', '#00d9ff') + ';white-space:nowrap">Search</button>' +
              '</div>' +
              '<div data-g="status" style="font-size:12px;min-height:18px;margin-bottom:8px;color:#9ca3af"></div>' +
              (L ? '<div data-g="map" style="height:300px;border-radius:10px;border:1px solid #374151;overflow:hidden;background:#0b1220"></div>' +
                   '<p style="font-size:11px;color:#6b7280;margin:6px 0 10px">Click the map to place the pin by hand.</p>'
                 : '<p style="font-size:12px;color:#9ca3af;margin:6px 0 10px">Map preview is not available here; enter coordinates below.</p>') +
              '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:6px">' +
                '<div><label style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">Latitude</label><input type="text" data-g="lat" style="' + inp + '" placeholder="e.g. 34.07370"></div>' +
                '<div><label style="font-size:12px;color:#9ca3af;display:block;margin-bottom:4px">Longitude</label><input type="text" data-g="lng" style="' + inp + '" placeholder="e.g. -117.35067"></div>' +
              '</div>' +
              '<p style="font-size:11px;color:#6b7280;margin:0 0 14px">You can paste "latitude, longitude" (e.g. from Google Maps) into the Latitude box.</p>' +
              '<div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;border-top:1px solid #374151;padding-top:12px">' +
                (prev ? '<button type="button" data-g="clear" style="' + btn('rgba(239,68,68,.12)', '#ef4444', '#f87171') + ';margin-right:auto">Remove saved position</button>' : '') +
                '<button type="button" data-g="close" style="' + btn('#374151', '#4b5563', '#fff') + '">Cancel</button>' +
                '<button type="button" data-g="save" style="' + btn('rgba(52,211,153,.18)', '#34d399', '#34d399') + ';font-weight:600">Save position</button>' +
              '</div>' +
            '</div>';
        doc.body.appendChild(overlay);

        const $ = k => overlay.querySelector('[data-g="' + k + '"]');
        const status = (html, color) => { const s = $('status'); s.innerHTML = html; s.style.color = color || '#9ca3af'; };
        const close = () => { try { if (map) map.remove(); } catch (_) {} overlay.remove(); doc.removeEventListener('keydown', onKey, true); };
        const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
        doc.addEventListener('keydown', onKey, true);
        overlay.addEventListener('mousedown', e => { if (e.target === overlay) close(); });

        function syncInputs() {
            $('lat').value = cur ? fmt(cur.lat) : '';
            $('lng').value = cur ? fmt(cur.lng) : '';
        }
        function placeMarker(zoom) {
            if (!map || !cur) return;
            const ll = [cur.lat, cur.lng];
            if (!marker) {
                marker = L.circleMarker(ll, { radius: 9, color: '#00d9ff', weight: 3, fillColor: '#00d9ff', fillOpacity: 0.6 }).addTo(map);
            } else marker.setLatLng(ll);
            map.setView(ll, zoom || Math.max(map.getZoom(), 16));
        }
        function setCur(next, zoom) { cur = next; syncInputs(); placeMarker(zoom); }

        if (L) {
            const el = $('map');
            map = L.map(el, { zoomControl: true, attributionControl: true }).setView(cur ? [cur.lat, cur.lng] : [39.5, -98.35], cur ? 16 : 4);
            L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '\u00a9 OpenStreetMap contributors' }).addTo(map);
            map.on('click', e => {
                setCur({ lat: e.latlng.lat, lng: e.latlng.lng, source: 'pin', matched: '', query: '' }, map.getZoom());
                status('Pin placed by hand. Save to keep it.', '#00d9ff');
            });
            setTimeout(() => { try { map.invalidateSize(); placeMarker(16); } catch (_) {} }, 60);
        }
        syncInputs();

        function readInputs() {
            const latRaw = $('lat').value.trim();
            const pasted = parseCoords(latRaw);
            if (pasted) return pasted;
            const lat = Number(latRaw), lng = Number($('lng').value.trim());
            if (latRaw === '' || $('lng').value.trim() === '' || !isFinite(lat) || !isFinite(lng) ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
            return { lat, lng };
        }
        function onManual() {
            const c = readInputs();
            if (!c) return;
            cur = { lat: c.lat, lng: c.lng, source: 'manual', matched: '', query: '' };
            if (parseCoords($('lat').value.trim())) syncInputs();
            placeMarker();
            status('Using the coordinates you entered.', '#00d9ff');
        }
        $('lat').addEventListener('change', onManual);
        $('lng').addEventListener('change', onManual);

        async function search() {
            const q = $('q').value.trim();
            if (!q) { status('Type an address or coordinates to search for.', '#fbbf24'); return; }
            const b = $('search'); b.disabled = true; b.style.opacity = '.5';
            status('Searching OpenStreetMap\u2026');
            const r = await lookup(q, opts.lookupOpts);
            b.disabled = false; b.style.opacity = '';
            if (!overlay.isConnected) return;
            if (!r.ok) { status(esc(r.error), '#f87171'); return; }
            setCur({ lat: r.lat, lng: r.lng, source: r.source, matched: r.matched, query: r.query }, 17);
            if (r.source === 'manual') { status('Using the coordinates you typed.', '#00d9ff'); return; }
            let msg = '<span style="color:#34d399">Found by OpenStreetMap:</span> ' + esc(r.matched) +
                '<br><span style="color:#9ca3af">Check the pin is on the right building before saving.</span>';
            if (r.relaxed) msg += '<br><span style="color:#fbbf24">Matched without the unit (' + esc(r.droppedUnit) + '). The pin marks the building, not the unit.</span>';
            status(msg, '#e5e7eb');
        }
        $('search').addEventListener('click', search);
        $('q').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); search(); } });

        overlay.querySelectorAll('[data-g="close"]').forEach(b => b.addEventListener('click', close));
        const clr = $('clear');
        if (clr) clr.addEventListener('click', () => { close(); if (opts.onSave) opts.onSave(null); });
        $('save').addEventListener('click', () => {
            const typed = readInputs();
            if (typed && (!cur || fmt(typed.lat) !== fmt(cur.lat) || fmt(typed.lng) !== fmt(cur.lng))) {
                cur = { lat: typed.lat, lng: typed.lng, source: 'manual', matched: '', query: '' };
            }
            if (!cur || !isValid(cur)) { status('No position yet. Search, type coordinates, or click the map.', '#fbbf24'); return; }
            const geo = {
                lat: Math.round(cur.lat * 1e6) / 1e6,
                lng: Math.round(cur.lng * 1e6) / 1e6,
                source: cur.source,
                matched: cur.source === 'osm' ? (cur.matched || '') : '',
                query: cur.source === 'osm' ? (cur.query || '') : '',
                forText: address,
                savedAt: new Date().toISOString()
            };
            close();
            if (opts.onSave) opts.onSave(geo);
        });

        // Nothing saved yet (or the address changed): search straight away.
        if (address && (!prev || isStale(prev, address))) search();
        else if (prev) {
            const d = describe(prev, address);
            status(esc(d.label) + (prev.matched ? ': ' + esc(prev.matched) : ''), '#34d399');
        }
        return overlay;
    }

    const api = {
        SOURCE_LABEL, parseCoords, cleanAddress, stripUnit, unitOf, opsFieldAddress, isPhoneOnly,
        norm, isValid, isStale, queriesFor, lookup, describe, chipHTML, openVerify,
        _resetRateLimit() { lastCall = 0; }
    };
    root.ViperAddressGeo = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
