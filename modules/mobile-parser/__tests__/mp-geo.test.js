/**
 * Mobile Parser — location analysis (mp-geo.js). Synthetic data only.
 *
 *   node modules\mobile-parser\__tests__\mp-geo.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const MP = path.join(__dirname, '..');

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const A = require(path.join(MP, 'mp-adapters.js'));
const G = require(path.join(MP, 'mp-geo.js'));
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const U = (d, h, mi) => Date.UTC(2026, 0, d, h, mi || 0);

// ─── synthetic phone: two places, a trip between, a 16 h gap ────────────
const X = { lat: 39.7000, lng: -104.9000 };
const Y = { lat: 39.7500, lng: -104.9900 };
const near = (c, dm) => ({ lat: c.lat + dm / 110574, lng: c.lng });   // dm metres north
const visits = [
    { start: U(5, 3), end: U(5, 13), lat: X.lat, lng: X.lng },
    { start: U(5, 15), end: U(5, 17), lat: Y.lat, lng: Y.lng },
];
const points = [];
for (let m = 0; m < 60; m += 10) points.push(Object.assign({ t: U(5, 13, m), accuracy: 10, source: 'Cache.sqlite' }, near(X, 5 + m / 10)));
for (let i = 1; i <= 5; i++) points.push({ t: U(5, 14, i * 10), lat: X.lat + (Y.lat - X.lat) * i / 6, lng: X.lng + (Y.lng - X.lng) * i / 6, accuracy: 30, source: 'Cache.sqlite' });
for (let m = 0; m <= 60; m += 15) points.push(Object.assign({ t: U(6, 9, m), accuracy: 8, source: 'Cache.sqlite' }, near(X, 10)));
points.push(Object.assign({ t: U(6, 11), accuracy: 80, source: 'Cache.sqlite' }, near(X, 150)));     // outside, accuracy reaches
points.push(Object.assign({ t: U(6, 12), accuracy: 5000, source: 'Cache.sqlite' }, near(Y, 0)));     // very coarse
points.push(Object.assign({ t: null, source: 'Cache.sqlite' }, near(X, 3)));                          // untimed
const summary = A.summarizeCellebrite({ id: 'imp_geo', sourceTool: 'graykey', platform: 'ios', originalSourcePath: 'D:\\x\\Phone.zip', counts: { locations: 1 } });
const recs = A.cellebriteRecords('location', { visits, points }, { summary });

console.log('basics');
ok('dist: 1 degree of latitude ≈ 111.2 km', Math.abs(G.dist(0, 0, 1, 0) - 111195) < 50, G.dist(0, 0, 1, 0));
ok('dist: same point is 0', G.dist(X.lat, X.lng, X.lat, X.lng) === 0);
ok('fmtDist', G.fmtDist(850) === '850 m' && G.fmtDist(3400) === '3.4 km' && G.fmtDist(null) === '');
ok('fmtSpan', G.fmtSpan(45000) === '45 s' && G.fmtSpan(12 * MIN) === '12 min' && G.fmtSpan(190 * MIN) === '3 h 10 min' && G.fmtSpan(52 * HOUR) === '2 d 4 h');

console.log('clock');
const utc = G.clock('UTC');
const den = G.clock('America/Denver');
ok('UTC clock: day key and wall time', utc.dayKey(U(5, 23, 59)) === '2026-01-05' && utc.fmt(U(5, 3, 7)) === '2026-01-05 03:07' && utc.isUtc && utc.label === 'UTC');
ok('zone clock: January offset is -7 h', den.offset(U(5, 12)) === -420 && den.ok && den.label === 'America/Denver');
ok('zone clock: July offset is -6 h (summer time)', den.offset(Date.UTC(2026, 6, 1, 12)) === -360);
ok('zone clock: 03:00 UTC is the previous evening in Denver', den.dayKey(U(5, 3)) === '2026-01-04' && den.hm(U(5, 3)) === '20:00');
ok('zone clock: wall time → instant', den.parseLocal('2026-01-05T20:00') === U(6, 3) && den.toInput(U(6, 3)) === '2026-01-05T20:00');
ok('zone clock: a day is 24 h; the spring-forward day is 23 h', (() => {
    const a = den.dayRange('2026-01-05'), b = den.dayRange('2026-03-08');
    return a[1] - a[0] === DAY && b[1] - b[0] === 23 * HOUR && a[0] === U(5, 7);
})());
ok('unknown zone falls back to UTC and says so', (() => { const c = G.clock('Not/AZone'); return c.ok === false && c.isUtc && c.offset(U(5, 1)) === 0; })());

console.log('points');
const P = G.toPoints(recs);
ok('every record with coordinates becomes a point', P.pts.length === recs.length && P.visits === 2, [P.pts.length, recs.length]);
ok('timed first, in time order; untimed last', P.pts.every((p, i, a) => i === 0 || p.t == null || (a[i - 1].t != null && a[i - 1].t <= p.t)) && P.pts[P.pts.length - 1].t == null);
ok('visit keeps its until time; points have none', P.pts.find(p => p.visit).end === U(5, 13) && P.pts.filter(p => !p.visit).every(p => p.end == null));
ok('records with no accuracy are counted', P.noAcc === 3, P.noAcc);
const Pa = G.toPoints(recs, { maxAcc: 100 });
ok('accuracy filter drops only records with a worse recorded accuracy', Pa.accDropped === 1 && Pa.pts.length === recs.length - 1);
ok('no coordinates → not a point', G.toPoints([{ kind: 'location', recordId: 'location:p:1', src: { lat: '', lng: 5 } }]).pts.length === 0);

console.log('places');
const pl = G.places(P.pts, { radius: 100, clock: utc });
const p1 = pl.places[0];
ok('place 1 is the busiest spot (X)', p1 && p1.id === 1 && G.dist(p1.lat, p1.lng, X.lat, X.lng) < 30, p1 && [p1.lat, p1.lng, p1.n]);
ok('place 1 counts its records and its one visit', p1.n === 1 + 6 + 5 + 1 && p1.visits === 1, [p1.n, p1.visits]);
ok('time in visits comes from the visit only (10 h)', p1.dwellMs === 10 * HOUR);
ok('UTC: one night (the visit covers 03:00-05:59 on Jan 5), two days', p1.nights === 1 && p1.days === 2, [p1.nights, p1.days, p1.dayList]);
ok('Denver clock: two nights (Jan 5 and Jan 6), three days', (() => {
    const q = G.places(P.pts, { radius: 100, clock: den }).places[0];
    return q.nights === 2 && q.days === 3 && q.dayList.join() === '2026-01-04,2026-01-05,2026-01-06';
})());
ok('hours of day: the visit fills hours 3-13 UTC', [3, 4, 5, 12, 13].every(h => p1.hours[h] >= 1) && p1.hours[20] === 0);
ok('Y is a place because it has a visit', pl.places.some(q => q.visits === 1 && G.dist(q.lat, q.lng, Y.lat, Y.lng) < 50));
ok('records in transit are not a place (fewer than 3, no visit)', pl.unplaced >= 4, pl.unplaced);
ok('placeIndex maps record → place', G.placeIndex(pl.places).get(P.pts.find(p => p.visit).rid) === p1);
ok('numbering is stable across runs', JSON.stringify(G.places(P.pts, { radius: 100, clock: utc }).places.map(q => [q.id, q.n])) === JSON.stringify(pl.places.map(q => [q.id, q.n])));

console.log('where at a time');
const ix = G.index(P.pts);
const w1 = G.whereAt(ix, U(5, 8));
ok('inside a recorded visit', w1.inVisit.length === 1 && w1.inVisit[0].t === U(5, 3) && w1.within);
const w2 = G.whereAt(ix, U(6, 1), 30 * MIN);
ok('during the gap: last record is the Y visit (ended 17:00), first after is 09:00 next day', w2.before && w2.before.visit && w2.before.end === U(5, 17) && w2.after && w2.after.t === U(6, 9));
ok('gap times and within-window are honest', w2.gapBefore === 8 * HOUR && w2.gapAfter === 8 * HOUR && w2.within === false && w2.inVisit.length === 0);
ok('distance between the bracketing records is straight-line metres', Math.abs(w2.between - G.dist(Y.lat, Y.lng, near(X, 10).lat, X.lng)) < 1 && w2.betweenMs === 16 * HOUR);
const w3 = G.whereAt(ix, U(5, 14, 12), 30 * MIN);
ok('between two points: before 14:10, after 14:20', w3.before.t === U(5, 14, 10) && w3.after.t === U(5, 14, 20) && w3.within);
ok('before everything: no before record', G.whereAt(ix, U(1, 0)).before === null && G.whereAt(ix, U(1, 0)).after.t === U(5, 3));

console.log('nearest record for other records');
ok('inside a visit → gap 0', (() => { const n = G.nearestAt(ix, U(5, 16), 15 * MIN); return n.pt && n.inVisit && n.gap === 0 && n.side === 'visit'; })());
ok('5 min after a point → that point, side before', (() => { const n = G.nearestAt(ix, U(5, 14, 15) , 15 * MIN); return n.pt && n.pt.t === U(5, 14, 10) && n.gap === 5 * MIN && n.side === 'before'; })());
ok('nothing within the limit → no point, gap given', (() => { const n = G.nearestAt(ix, U(6, 1), 15 * MIN); return n.pt === null && n.gap === 8 * HOUR; })());

console.log('near a spot');
const nr = G.near(P.pts, X.lat, X.lng, 100, { splitMs: HOUR });
ok('two passes through X', nr.passes.length === 2, nr.passes.map(p => [p.arrive, p.leave, p.recs.length]));
const [pa, pb] = nr.passes;
ok('pass 1: arrive at visit start, leave at last inside point', pa.arrive === U(5, 3) && pa.leave === U(5, 13, 50) && pa.before === null);
ok('pass 1: record just after is the first transit point', pa.after && pa.after.t === U(5, 14, 10));
ok('pass 2: the record before is the Y visit; the record after is outside', pb.before && pb.before.visit && pb.before.end === U(5, 17) && pb.after && pb.after.t === U(6, 11));
ok('closest distance', pa.minDist < 1 && pb.minDist > 9 && pb.minDist < 11);
ok('accuracy overlap counted apart, not inside', nr.overlapOnly === 1 && nr.inside === 7 + 5);
ok('with overlap on, the record joins', G.near(P.pts, X.lat, X.lng, 100, { overlap: true }).inside === 13);
ok('untimed record inside is counted, not placed in a pass', nr.untimedInside === 1);
ok('date range limits the passes', G.near(P.pts, X.lat, X.lng, 100, { from: U(6, 0), to: U(7, 0) }).passes.length === 1);
ok('a long silence splits a pass', G.near(P.pts.filter(p => !p.visit), X.lat, X.lng, 100, { splitMs: 5 * MIN }).passes.length >= 2);

console.log('one day');
const days = G.daysOf(P.pts, utc);
ok('days with records', days.map(d => d.day).join() === '2026-01-05,2026-01-06' && days[0].n === 13);
const dt = G.dayTrack(P.pts, '2026-01-05', utc, 30 * MIN);
ok('day track: the day\'s records in order', dt.pts.length === 13 && dt.pts[0].t === U(5, 3));
ok('day track: midnight → first record is a gap (3 h)', dt.gaps[0].edge === 'start' && dt.gaps[0].ms === 3 * HOUR);
ok('day track: last record → midnight is a gap (7 h from the visit end)', (() => { const g = dt.gaps[dt.gaps.length - 1]; return g.edge === 'end' && g.ms === 7 * HOUR; })());
ok('day track: straight-line distance adds up', dt.distM > 8000 && dt.distM < 12000, dt.distM);
ok('day track: a visit counts as covered until its end (no gap 03:00-13:00)', !dt.legs.some(l => l.gap && l.a.visit && l.a.t === U(5, 3)));
ok('position at a time is the last record at or before it', G.positionAt(dt.pts, U(5, 14, 25)).t === U(5, 14, 20) && G.positionAt(dt.pts, U(5, 2)) === null);
ok('bad day key → null', G.dayTrack(P.pts, 'nope', utc) === null);

console.log('gaps');
const gp = G.gapsOf(P.pts, 6 * HOUR, 3);
ok('longest stretch with no record is 16 h', gp.gaps[0].ms === 16 * HOUR && gp.gaps[0].from === U(5, 17) && gp.gaps[0].to === U(6, 9), gp.gaps.map(g => g.ms));
ok('a visit counts as covered until its end', !gp.gaps.some(g => g.from === U(5, 3)));

console.log('wording');
const src = fs.readFileSync(path.join(MP, 'mp-geo.js'), 'utf8').split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l));
ok('no verdict words', !src.some(l => /\b(suspicious|unusual|abnormal|anomal\w*|alert\w*|red flag)\b/i.test(l)));
ok('no place labels (home / work) in code', !src.some(l => /['"`][^'"`]*\b(home|work)\b[^'"`]*['"`]/i.test(l)));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
