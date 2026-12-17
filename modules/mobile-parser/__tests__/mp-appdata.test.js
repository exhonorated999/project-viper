/**
 * Mobile Parser — App records by app and feature (mp-appdata.js). Synthetic data only.
 *
 *   node modules\mobile-parser\__tests__\mp-appdata.test.js
 */
'use strict';
const path = require('path');
const MP = path.join(__dirname, '..');
const A = require(path.join(MP, 'mp-adapters.js'));
const G = require(path.join(MP, 'mp-geo.js'));
const D = require(path.join(MP, 'mp-appdata.js'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

const H = 3600000, MIN = 60000;
const T0 = Date.UTC(2026, 0, 2, 10, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const sCb = A.summarizeCellebrite({ id: 'gk1', sourceTool: 'graykey', platform: 'ios', counts: { appdata: 1 } });

let rid = 0;
function cb(o) { return Object.assign({ id: 'r' + (++rid), member: 'x.db', table: 't', rowid: rid }, o); }
function kc(appId, app, label, start, end, extra) {
    const f = [['End (UTC)', end != null ? iso(end) : 'no value', 'converted by VIPER']].concat(extra || []);
    return cb({ app, appId, category: 'Device activity: ' + label, title: app, timestamp: start, timeLabel: 'Start', fields: f });
}
const cbRows = [
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Web history', title: 'Example', url: 'https://www.example.test/a', timestamp: T0 }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Web history', title: 'Example B', url: 'https://example.test/b', timestamp: T0 + H }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Web history (search results page)', title: 'pizza - Search', url: 'https://search.test/?q=pizza', text: 'pizza', timestamp: T0 + 2 * H }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Web history (search results page)', title: 'Pizza - Search', url: 'https://search.test/?q=Pizza', text: 'Pizza ', timestamp: T0 + 3 * H }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Web history (address only, no visit row)', title: '', url: 'about:blank', timestamp: null }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'Bookmark', title: 'Fav', url: 'https://example.test/', timestamp: null, fields: [['Folder', 'Favorites']] }),
    cb({ app: 'Safari', appId: 'com.apple.mobilesafari', category: 'History removal record', title: 'removed', timestamp: T0 - H }),
    cb({ app: 'Chrome', appId: 'com.android.chrome', category: 'Web search (search terms table)', title: 'weather', timestamp: null }),
    cb({ app: 'Chrome', appId: 'com.android.chrome', category: 'Download', title: 'file.pdf', url: 'https://dl.test/file.pdf', timestamp: T0 }),
    cb({ app: 'Notes', appId: 'com.apple.mobilenotes', category: 'Note', title: 'Groceries', text: 'milk', timestamp: T0,
         fields: [['Folder (folder row ZTITLE2)', 'Home'], ['Note text', 'milk\neggs', 'decoded'], ['Modified (UTC)', iso(T0 + 5 * H), 'converted by VIPER'], ['Pinned (ZISPINNED)', '1']] }),
    cb({ app: 'Notes', appId: 'com.apple.mobilenotes', category: 'Note (locked)', title: 'Secret', text: '', timestamp: T0 + H,
         fields: [['Folder (folder row ZTITLE2)', 'no value'], ['Note text', 'not available: the note is locked'], ['Modified (UTC)', 'no value']] }),
    cb({ app: 'Maps', appId: 'com.apple.Maps', category: 'Maps search', title: 'coffee', timestamp: T0 + 2 * H,
         fields: [['Search text (ZQUERY)', 'coffee'], ['Location shown (ZLOCATIONDISPLAY)', 'Downtown'], ['Latitude (ZLATITUDE)', '10.5'], ['Longitude (ZLONGITUDE)', '20.25']] }),
    cb({ app: 'Maps', appId: 'com.apple.Maps', category: 'Maps history: directions', title: 'Route request stored as binary (not decoded)', timestamp: T0 + 3 * H,
         fields: [['Search text (ZQUERY)', 'no value'], ['Latitude (ZLATITUDE)', 'no value'], ['Longitude (ZLONGITUDE)', 'no value']] }),
    cb({ app: 'Maps', appId: 'com.apple.Maps', category: 'Maps history: place', title: '0, 0', timestamp: T0 + 4 * H,
         fields: [['Latitude (ZLATITUDE)', '0'], ['Longitude (ZLONGITUDE)', '0']] }),
    // device activity: Safari in use twice (overlapping), one across midnight UTC; Notes once; lock + battery + notification
    kc('com.apple.mobilesafari', 'Safari', 'App in use', T0, T0 + 10 * MIN),
    kc('com.apple.mobilesafari', 'Safari', 'App in use', T0 + 5 * MIN, T0 + 15 * MIN),
    kc('com.apple.mobilesafari', 'Safari', 'App in use', Date.UTC(2026, 0, 2, 23, 50), Date.UTC(2026, 0, 3, 0, 20)),
    kc('com.apple.mobilenotes', 'Notes', 'App in use', T0 + H, T0 + H + 30 * MIN),
    kc('com.apple.mobilenotes', 'Notes', 'App in use', T0 + 2 * H, null),
    kc('com.apple.coreduet', 'knowledgeC (device activity)', 'Device lock state', T0 - H, T0 - 30 * MIN, [['Value integer (ZOBJECT.ZVALUEINTEGER)', '1']]),
    kc('com.apple.coreduet', 'knowledgeC (device activity)', 'Battery level', T0, T0 + H, [['Value number (ZOBJECT.ZVALUEDOUBLE)', '87.5']]),
    kc('com.apple.mobilenotes', 'Notes', 'Notification', T0 + 20 * MIN, null),
    kc('com.apple.coreduet', 'knowledgeC (device activity)', 'Bluetooth connection', T0 + 30 * MIN, T0 + 40 * MIN),
    kc('com.apple.coreduet', 'knowledgeC (device activity)', 'knowledgeC removal record', T0, null),
    kc('com.apple.mobilesafari', 'Safari', 'App in use', null, null),
    cb({ app: 'Weird', appId: '', category: 'Something', title: 'x', timestamp: null }),
];
const cbr = A.cellebriteRecords('appdata', { records: cbRows }, { summary: sCb });
ok('fixture: every synthetic row became a record', cbr.length === cbRows.length, cbr.length);
const byTitle = (t) => cbr.find(r => r.src.title === t);
const byCat = (c) => cbr.filter(r => r.category === c);

console.log('featureOf');
ok('web history variants → History', byCat('Web history').concat(byCat('Web history (search results page)'), byCat('Web history (address only, no visit row)')).every(r => D.featureOf(r) === 'browse'));
ok('search terms table → Searches; download; bookmark; removal', D.featureOf(byTitle('weather')) === 'search' && D.featureOf(byTitle('file.pdf')) === 'download'
    && D.featureOf(byTitle('Fav')) === 'bookmark' && D.featureOf(byTitle('removed')) === 'removal');
ok('notes (incl. locked) → Notes; Maps categories → Maps', D.featureOf(byTitle('Groceries')) === 'note' && D.featureOf(byTitle('Secret')) === 'note'
    && D.featureOf(byTitle('coffee')) === 'maps' && byCat('Maps history: place').every(r => D.featureOf(r) === 'maps'));
ok('knowledgeC streams → Device activity; its removal record → Removal records', byCat('Device activity: App in use').every(r => D.featureOf(r) === 'activity')
    && D.featureOf(byCat('Device activity: knowledgeC removal record')[0]) === 'removal');
ok('unknown category → Other', D.featureOf(byTitle('x')) === 'other');
ok('message records are Conversations', D.featureOf({ kind: 'message' }) === 'chat');

// DataPilot groups
const sDpx = A.summarizeDatapilot({ id: 'dp1', format: 'dpx', appRecords: [] });
const dpRows = [
    { no: 1, uid: 'd1', app: 'Chrome', group: 'Searches', time: '2026-01-05T17:00:00.000Z', _timeKey: 'Date', fields: { 'Search': 'weather tomorrow', 'Date': '2026-01-05 10:00:00' } },
    { no: 2, uid: 'd2', app: 'Chrome', group: 'Web History', time: '2026-01-05T18:00:00.000Z', _timeKey: 'Date', fields: { 'Title': 'Ex', 'URL': 'https://m.example.test/x', 'Date': '2026-01-05 11:00:00' } },
    { no: 3, uid: 'd3', app: 'Instagram', group: 'Direct Messages', time: '2026-01-05T19:00:00.000Z', _timeKey: 'Date (UTC)', fields: { 'Thread': 'Synthetic Group', 'Message': 'hey there', 'Direction': 'Outgoing', 'Date (UTC)': '2026-01-05 19:00:00' } },
    { no: 4, uid: 'd4', app: 'Instagram', group: 'Direct Messages', time: '2026-01-05T18:30:00.000Z', _timeKey: 'Date (UTC)', fields: { 'Thread': 'Synthetic Group', 'Message': 'hi', 'From': 'synthetic_user', 'Direction': 'Incoming', 'Date (UTC)': '2026-01-05 18:30:00' } },
    { no: 5, uid: 'd5', app: 'Instagram', group: 'Direct Messages', time: '', _timeKey: '', fields: { 'Thread': 'Other', 'Message': 'yo' } },
    { no: 6, uid: 'd6', app: 'Keep', group: 'Notes', time: '', _timeKey: '', fields: { 'Title': 'List', 'Note': 'a\nb' } },
    { no: 7, uid: 'd7', app: 'Google Maps', group: 'Recent Places', time: '', _timeKey: '', fields: { 'Name': 'Cafe', 'Latitude': '10.1', 'Longitude': '20.2' } },
    { no: 8, uid: 'd8', app: 'Chrome', group: 'Downloads', time: '', _timeKey: '', fields: { 'URL': 'https://dl.test/a.zip' } },
    { no: 9, uid: 'd9', app: 'Chrome', group: 'Deleted Items', time: '', _timeKey: '', fields: { 'URL': 'https://x.test/' } },
    { no: 10, uid: 'd10', app: 'Misc', group: '', time: '', _timeKey: '', fields: { 'URL': 'https://only-url.test/' } },
    { no: 11, uid: 'd11', app: 'Misc', group: '', time: '', _timeKey: '', fields: { 'Query': 'how to' } },
];
const dpr = A.datapilotRecords('appdata', { id: 'dp1', format: 'dpx', appRecords: dpRows }, { summary: sDpx });
const dpN = (no) => dpr.find(r => r.src.no === no);
ok('DP groups: Searches / Web History / Direct Messages / Notes / Recent Places / Downloads / Deleted',
    D.featureOf(dpN(1)) === 'search' && D.featureOf(dpN(2)) === 'browse' && D.featureOf(dpN(3)) === 'chat' && D.featureOf(dpN(6)) === 'note'
    && D.featureOf(dpN(7)) === 'maps' && D.featureOf(dpN(8)) === 'download' && D.featureOf(dpN(9)) === 'removal',
    dpr.map(r => D.featureOf(r)));
ok('DP no group: stored field names decide (URL → History, Query → Searches)', D.featureOf(dpN(10)) === 'browse' && D.featureOf(dpN(11)) === 'search');

console.log('appsModel');
const msgs = A.cellebriteRecords('message', { messages: [
    { id: 'm1', kind: 'sms', timestamp: T0, direction: 'incoming', address: '5550100001', body: 'sms' },
    { id: 'm2', kind: 'imessage', timestamp: T0, direction: 'incoming', address: '5550100001', body: 'imsg' },
    { id: 'ig1', kind: 'instagram', app: 'Instagram', threadId: 't1', threadName: 'Synthetic Group', timestamp: T0 + H, direction: 'in', address: 'synthetic_user', body: 'hello' },
] }, { summary: sCb });
ok('appMessage: SMS / iMessage are the phone\'s own, Instagram is an app', !D.appMessage(msgs[0]) && !D.appMessage(msgs[1]) && D.appMessage(msgs[2]));
const all = cbr.concat(dpr);
const M = D.appsModel(all, msgs);
const app = (name) => M.apps.find(a => a.name === name);
ok('one card per app (bundle id when stored, else name)', !!app('Safari') && !!app('Notes') && !!app('Maps') && !!app('Chrome') && !!app('Instagram') && !!app('Weird'));
ok('CB Chrome (com.android.chrome) and DP Chrome (name only) are separate cards', M.apps.filter(a => a.name === 'Chrome').length === 2);
ok('totals: every record counted once (+1 app message)', M.totals.records === all.length + 1 && M.totals.fromMessages === 1, M.totals);
ok('apps with more records first', M.apps[0].total >= M.apps[1].total && M.apps[1].total >= M.apps[M.apps.length - 1].total);
const saf = app('Safari');
ok('Safari counts per feature', saf.counts.browse === 5 && saf.counts.bookmark === 1 && saf.counts.removal === 1 && saf.counts.activity === 4, saf.counts);
ok('first / last time over timed records; untimed counted', saf.first === T0 - H && saf.last === Date.UTC(2026, 0, 2, 23, 50) && saf.untimed === 3, [saf.first, saf.last, saf.untimed]);
ok('features listed in FEATURES order with counts', saf.features.map(f => f.id).join(',') === 'browse,bookmark,activity,removal', saf.features);
ok('device-level knowledgeC card is marked', app('knowledgeC (device activity)').isDevice === true && !saf.isDevice);
ok('Instagram card: DP direct messages + the app message', app('Instagram').counts.chat === 4 && app('Instagram').fromMessages === 1);
ok('vendors and time bases kept per card', saf.vendors.join() === 'graykey' && saf.bases.join() === 'utc', [saf.vendors, saf.bases]);
const st = D.tabsOf(saf);
ok('tabs: History, Searches (read from addresses), Bookmarks, Device activity, Removal', st.map(t => t.id).join(',') === 'browse,search,bookmark,activity,removal', st);
ok('Searches tab counts distinct phrases ("pizza" twice = 1)', st.find(t => t.id === 'search').n === 1 && st.find(t => t.id === 'search').unit === 'search');
ok('no tabs for no app', D.tabsOf(null).length === 0);

console.log('web history + searches');
ok('domainOf: strips www, keeps subdomains, none for about:', D.domainOf('https://www.Example.test/a') === 'example.test' && D.domainOf('https://m.example.test/') === 'm.example.test'
    && D.domainOf('about:blank') === '' && D.domainOf('http://user@host.test:8080/x') === 'host.test');
ok('urlOf / titleOf: CB from the row, DP from the stored fields', D.urlOf(byTitle('Example')) === 'https://www.example.test/a' && D.urlOf(dpN(2)) === 'https://m.example.test/x' && D.titleOf(dpN(2)) === 'Ex');
const dm = D.domainsModel(saf.recs);
ok('sites grouped by domain, most first; no-address rows kept apart', dm.domains[0].domain === 'example.test' && dm.domains[0].n === 2 && dm.domains[1].domain === 'search.test'
    && dm.noAddress.length === 1 && dm.total === 5, dm.domains.map(d => d.domain));
ok('site records newest first; first / last', dm.domains[0].recs[0].src.title === 'Example B' && dm.domains[0].first === T0 && dm.domains[0].last === T0 + H);
ok('histogram: counts in bins, out of range ignored', JSON.stringify(D.histogram([0, 1, 5, 9, 10, 11], 0, 10, 2)) === '[2,3]');
ok('histogram: zero span puts all in the last bin', JSON.stringify(D.histogram([5, 5], 5, 5, 3)) === '[0,0,2]');
const sm = D.searchesModel(all);
const pizza = sm.find(s => s.key === 'pizza');
ok('search words from addresses are marked "address"; case/spacing merged', pizza && pizza.n === 2 && pizza.how.join() === 'address' && pizza.words === 'pizza', pizza && pizza.words);
ok('stored searches marked "stored" (CB search terms, DP Searches, DP Query)', sm.find(s => s.key === 'weather').how.join() === 'stored'
    && sm.find(s => s.key === 'weather tomorrow').how.join() === 'stored' && sm.find(s => s.key === 'how to').how.join() === 'stored');
ok('searches newest first, untimed last', sm[0].last >= (sm[1].last || 0) && sm[sm.length - 1].last == null);

console.log('notes');
const nm = D.notesModel(all);
const groc = nm.notes.find(n => n.title === 'Groceries'), sec = nm.notes.find(n => n.title === 'Secret'), keep = nm.notes.find(n => n.title === 'List');
ok('note text as decoded; folder; pinned; modified', groc.text === 'milk\neggs' && groc.folder === 'Home' && groc.pinned && groc.modified === T0 + 5 * H);
ok('locked note: no text invented, the reason kept', sec.locked && sec.text === '' && /locked/.test(sec.why) && sec.folder === '' && sec.modified == null, sec);
ok('DP note: title + body from stored fields', keep.text === 'a\nb' && keep.created == null);
ok('notes newest change first; folders listed, no-folder last', nm.notes[0] === groc && nm.folders.map(f => f.name).join('|') === 'Home|', nm.folders);

console.log('maps');
const mm = D.mapsModel(all);
ok('searches apart from history', mm.searches.length === 1 && mm.searches[0].query === 'coffee' && mm.searches[0].shown === 'Downtown');
ok('directions / place types; kind label without "Maps history:"', mm.history.some(x => x.type === 'directions' && x.kind === 'directions') && mm.history.some(x => x.type === 'place' && x.title === 'Cafe'));
ok('coordinates only when stored and not 0,0', mm.searches[0].lat === 10.5 && mm.searches[0].lng === 20.25 && mm.history.find(x => x.kind === 'place').lat === null && mm.withCoords === 2, mm.withCoords);

console.log('device activity');
const ck = G.clock('UTC');
const am = D.activityModel(all, ck);
ok('activity items timed; untimed counted apart', am.untimed === 1 && am.items.length === 9, [am.items.length, am.untimed]);
ok('"App in use" is the use lane', am.useLane === 'use');
const d2 = am.days.find(d => d.day === '2026-01-02'), d3 = am.days.find(d => d.day === '2026-01-03');
const sd = d2.apps.get('id:com.apple.mobilesafari');
ok('overlapping use of one app counted once (10 + 10 − 5 = 15 min) + 10 min before midnight', sd && sd.ms === 25 * MIN && sd.iv.length === 2, sd && sd.iv);
ok('interval across midnight split into the next day', d3 && d3.apps.get('id:com.apple.mobilesafari').ms === 20 * MIN);
ok('day use total = sum of apps', d2.useMs === 25 * MIN + 30 * MIN);
const dayV = D.activityDay(am, '2026-01-02');
ok('day: apps by time; Notes "in use" row with no end is a tick', dayV.apps[0].app === 'Notes' && dayV.apps[0].ticks.length === 1 && dayV.apps[1].app === 'Safari');
ok('day: lock / battery lanes with stored values; notifications; other streams', dayV.states.lock.length === 1 && dayV.states.lock[0].value === '1'
    && dayV.states.battery[0].value === '87.5' && dayV.notif.length === 1 && dayV.other.some(o => o.label === 'Bluetooth connection'), dayV.other.map(o => o.label));
ok('day: removal record is not an activity item', !dayV.other.some(o => /removal/.test(o.label)));
ok('day in another zone moves the midnight split', (() => {
    const m2 = D.activityModel(all, G.clock('America/Denver'));
    const s = m2.days.find(d => d.day === '2026-01-02').apps.get('id:com.apple.mobilesafari');
    return s && s.ms === 45 * MIN; // 03:00 + 16:50–17:20 local, all on Jan 2
})());
ok('unknown day → empty, not invented', (() => { const x = D.activityDay(am, '2026-02-01'); return x && x.apps.length === 0 && x.n === 0; })());
ok('bad day key → null', D.activityDay(am, 'nope') === null);
ok('fmtDur', D.fmtDur(45000) === '45 s' && D.fmtDur(12 * MIN) === '12 min' && D.fmtDur(65 * MIN) === '1 h 05 min' && D.fmtDur(null) === '');

console.log('conversations');
const cm = D.chatModel(all);
ok('chat-like DP records grouped by the stored field, which is named', cm.field === 'Thread' && cm.threads.length === 2, cm.field);
const tg = cm.threads.find(t => t.label === 'Synthetic Group');
ok('thread oldest first; first / last', tg.n === 2 && tg.recs[0].src.no === 4 && tg.first < tg.last);
ok('message records are not in chatModel (they use the Messages threads)', !cm.threads.some(t => t.recs.some(r => r.kind === 'message')));
const ln = D.chatLineOf(dpN(3)), ln2 = D.chatLineOf(dpN(4));
ok('chat line: text, sender, direction as stored', ln.text === 'hey there' && ln.dir === 'out' && ln2.from === 'synthetic_user' && ln2.dir === 'in');
ok('no grouping field → one group, field ""', (() => { const x = D.chatModel([{ kind: 'appdata', category: 'Chats', fields: [['Message', 'a']] }]); return x.field === '' && x.threads.length === 1; })());

console.log('wording');
const src = require('fs').readFileSync(path.join(MP, 'mp-appdata.js'), 'utf8');
ok('no verdict words', !/\b(suspicious|guilty|evidence of|proves?|confirms?)\b/i.test(src.replace(/\/\*[\s\S]*?\*\//g, '')));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
