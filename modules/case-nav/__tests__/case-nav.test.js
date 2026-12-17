'use strict';
// Case navigation (modules/case-nav): category bar, breadcrumb, menus and the
// grouped Add Module window, plus how case-detail-with-analytics.html uses it.
// No DOM library: pure helpers are called directly and the controller runs
// against a small fake document. Case numbers are synthetic.
//
// Run: node modules\case-nav\__tests__\case-nav.test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const NAV_SRC = fs.readFileSync(path.join(ROOT, 'modules/case-nav/case-nav.js'), 'utf8').replace(/\r\n/g, '\n');
const CSS = fs.readFileSync(path.join(ROOT, 'modules/case-nav/case-nav.css'), 'utf8').replace(/\r\n/g, '\n');
const PAGE = fs.readFileSync(path.join(ROOT, 'case-detail-with-analytics.html'), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function ok(cond, label) { if (cond) pass++; else { fail++; console.log('  FAIL: ' + label); } }
function eq(a, b, label) {
    const A = JSON.stringify(a), B = JSON.stringify(b);
    ok(A === B, label + (A === B ? '' : '  (got ' + A + ', want ' + B + ')'));
}
function section(t) { console.log(t); }
function liftFunction(src, header) {
    const s = src.indexOf(header);
    if (s === -1) throw new Error('not found: ' + header);
    const open = src.indexOf('{', s + header.length - 1);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        const c = src[i];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return src.slice(s, i + 1); }
    }
    throw new Error('unbalanced: ' + header);
}

// ── fake document (installed before the module loads its controller) ────
const handlers = {};
const body = { children: [], appendChild(el) { el._parent = body; body.children.push(el); return el; } };
let confirmOpen = false;
function attrList(html, attr) {
    const re = new RegExp('\\s' + attr + '="([^"]*)"', 'g');
    const out = [];
    let m;
    while ((m = re.exec(html))) out.push(m[1]);
    return out;
}
function makeEl(tag) {
    const el = {
        tagName: tag, id: '', className: '', attrs: {}, style: {}, innerHTML: '', textContent: '', value: '', hidden: false,
        scrollTop: 0, offsetWidth: 280, isConnected: true, _subs: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
        hasAttribute(k) { return k in this.attrs; },
        remove() { const p = this._parent; if (p) { const i = p.children.indexOf(this); if (i >= 0) p.children.splice(i, 1); } this._parent = null; this.isConnected = false; },
        contains(x) { return x === this; },
        closest() { return null; },
        focus() {},
        getBoundingClientRect() { return { left: 900, right: 1000, bottom: 40, top: 0 }; },
        classList: { add() {}, remove() {}, toggle() {} },
        // Children are read back out of innerHTML by attribute (enough for the controller).
        querySelectorAll(sel) {
            const m = /^\[([\w-]+)\]$/.exec(sel);
            if (!m) return [];
            const self = this;
            return attrList(self.innerHTML, m[1]).map((v) => { const c = makeEl('button'); c.attrs[m[1]] = v; c._parent = self; return c; });
        },
        querySelector(sel) { if (!this._subs[sel]) this._subs[sel] = makeEl('div'); return this._subs[sel]; },
    };
    return el;
}
const bar = makeEl('div'); bar.id = 'caseTabs';
const crumb = makeEl('nav'); crumb.id = 'caseCrumb';
const fakeDoc = {
    body,
    activeElement: null,
    createElement: (t) => makeEl(t),
    getElementById: (id) => (id === 'caseTabs' ? bar : id === 'caseCrumb' ? crumb : null),
    querySelector: (sel) => (sel === '.viper-confirm-backdrop' && confirmOpen ? {} : null),
    addEventListener: (type, fn) => { (handlers[type] = handlers[type] || []).push(fn); },
};
globalThis.document = fakeDoc;
globalThis.addEventListener = () => {};
globalThis.innerWidth = 1100;
globalThis.innerHeight = 800;

const N = require(path.join(ROOT, 'modules/case-nav/case-nav.js'));

// ── 1. registry ─────────────────────────────────────────────────────────
section('registry');
eq(N.CATEGORIES.map(c => c.id), ['people', 'evidence', 'digital', 'legal', 'operations', 'reports'], 'category order');
eq(N.CATEGORIES.map(c => c.label), ['People', 'Evidence', 'Digital', 'Legal & Warrants', 'Operations', 'Reports & Notes'], 'category labels');
eq(N.FALLBACK.id, 'other', 'fallback category is Other');
ok(N.CATEGORIES.find(c => c.id === 'legal').subLabel === 'Warrant Returns', 'Legal has the Warrant Returns subgroup');
const ids = N.MODULES.map(m => m.id);
ok(new Set(ids).size === ids.length, 'module ids are unique');
ok(N.MODULES.every(m => m.label && m.icon && N.CATEGORIES.some(c => c.id === m.cat)), 'every module has a label, icon and real category');
ok(N.MODULES.every(m => !/[<>"]/.test(m.icon) && /^[MmLlHhVvCcSsQqTtAaZz0-9 .,\-]+$/.test(m.icon)), 'icons are plain SVG path data');
const catOf = (id) => N.meta(id).cat;
eq(['mobileParser', 'computerParser', 'cellebrite', 'datapilot'].map(catOf), ['digital', 'digital', 'digital', 'digital'], 'Mobile Parser + Computer Parser (+ legacy rows) under Digital');
eq(catOf('caseForms'), 'legal', 'Forms under Legal & Warrants');
eq(['oversightImport', 'rmsImport', 'traceImport'].map(catOf), ['people', 'reports', 'reports'], 'imports filed by data type');
eq(N.MODULES.filter(m => m.sub === 'returns').map(m => m.id), ['googleWarrant', 'metaWarrant', 'kikWarrant', 'snapchatWarrant', 'xWarrant', 'discordWarrant'], 'warrant returns subgroup');
ok(N.MODULES.filter(m => m.sub).every(m => m.cat === 'legal'), 'returns sit in Legal & Warrants');
eq(N.MODULES.filter(m => m.noCount).map(m => m.id).sort(), ['analytics', 'aperture', 'caseForms', 'computerParser', 'opsplan', 'reports'].sort(), 'modules without a record count');
eq(N.MODULES.filter(m => m.gate).map(m => m.id + ':' + m.gate), ['computerParser:e01', 'warrantAuthor:wa', 'caseForms:forms'], 'gated modules');

// Every tab renderTabContent can draw is in the registry, and vice versa.
const RTC = liftFunction(PAGE, 'function renderTabContent(tabId) {');
const branches = new Set();
RTC.replace(/tabId === '(\w+)'/g, (_, id) => { branches.add(id); return _; });
branches.delete('overview');
const missing = [...branches].filter(id => !ids.includes(id));
eq(missing, [], 'every renderTabContent branch has a registry entry');
const noBranch = ids.filter(id => !branches.has(id));
eq(noBranch, [], 'every registry entry has a renderTabContent branch');

// Every module without a count really has none in the page helpers.
const GTC = liftFunction(PAGE, 'function getTabItemCount(tabId) {');
const counted = new Set();
GTC.replace(/case '(\w+)'/g, (_, id) => { counted.add(id); return _; });
const NAVCOUNT = liftFunction(PAGE, 'function _caseNavCount(id) {');
['mobileParser', 'networkIntelligence'].forEach(id => { if (NAVCOUNT.includes("'" + id + "'")) counted.add(id); });
eq(N.MODULES.filter(m => !m.noCount && !counted.has(m.id)).map(m => m.id), [], 'every counted module has a count source');
eq(N.MODULES.filter(m => m.noCount && counted.has(m.id)).map(m => m.id), [], 'no module with a count source is marked noCount');
ok(!GTC.includes("case 'mobileParser'") && !GTC.includes("case 'networkIntelligence'"), 'DA-export count helper unchanged (nav counts live in _caseNavCount)');

// ── 2. bar rules ────────────────────────────────────────────────────────
section('bar');
const G = { mp: true, e01: true };
const types = (mods, g) => N.barEntries(N.activeIds(mods, g || G)).map(e => e.type + (e.cat ? ':' + e.cat.id : ''));
eq(types([]), ['overview'], '0 modules: Overview only');
eq(types(['suspects']), ['overview', 'single:people'], '1 module: plain tab');
eq(types(['victims', 'suspects']), ['overview', 'dropdown:people'], '2+ modules: dropdown');
eq(types(['notes', 'suspects', 'opsplan', 'evidence', 'warrants', 'cyberTips']),
    ['overview', 'single:people', 'single:evidence', 'single:digital', 'single:legal', 'single:operations', 'single:reports'], 'categories in plan order');
eq(types(['fooBar', 'suspects']), ['overview', 'single:people', 'single:other'], 'unknown module goes to Other, last');
eq(types(['fooBar', 'bazQux']), ['overview', 'dropdown:other'], 'two unknown modules: Other dropdown');
eq(N.meta('fooBar').label, 'Foo Bar', 'unknown module gets a readable label');
eq(N.activeIds(['overview', 'suspects', 'suspects', null, 7], G), ['suspects'], 'overview, duplicates and junk ignored');
eq(N.activeIds(['victims', 'suspects'], G), ['suspects', 'victims'], 'registry order inside a category');
eq(N.activeIds(['cellebrite', 'datapilot'], { mp: true }), ['mobileParser'], 'Mobile Parser mode: one row');
eq(N.activeIds(['datapilot'], { mp: true }), ['mobileParser'], 'Mobile Parser mode: DataPilot alone still shows Mobile Parser');
eq(N.activeIds(['cellebrite', 'datapilot'], { mp: false }), ['cellebrite', 'datapilot'], 'legacy tabs: two rows');
eq(N.activeIds(['computerParser'], { e01: false }), [], 'E01 off: Computer Parser hidden');
eq(N.activeIds(['computerParser'], { e01: true }), ['computerParser'], 'E01 on: Computer Parser shown');

const entries = N.barEntries(N.activeIds(['suspects', 'victims', 'cyberTips', 'cellebrite', 'opsplan', 'computerParser'], G));
const html = N.barHtml(entries, 'cyberTips', { gates: G });
ok(html.includes('data-cn-cat="people"') && html.includes('aria-haspopup="menu"') && html.includes('aria-expanded="false"') && html.includes('aria-controls="caseNavMenu-people"'), 'dropdown ARIA');
ok(/data-cn-cat="digital"[^>]*>[^]*?class="cn-pill"[^>]*>3</.test(html), 'dropdown count pill');
ok(html.includes('cn-chev'), 'dropdown chevron');
ok(/class="tab-button cn-tab cn-cat[^"]* active"[^>]*data-cn-cat="digital"/.test(html), 'category holding the current tab is active');
ok(/data-tab="opsplan" data-cn-go="opsplan"/.test(html) && html.includes('<span>OPS Plan</span>'), 'single tab uses the module label');
ok(/data-tab="overview"[^>]*>/.test(html) && html.indexOf('data-tab="overview"') < html.indexOf('data-cn-cat="people"'), 'Overview first');
const html2 = N.barHtml(entries, 'opsplan', { gates: G });
ok(/data-tab="opsplan"[^>]*aria-current="page"/.test(html2), 'current plain tab: aria-current');
ok(html2.split('class="tab-button').length - 1 === entries.length, 'one .tab-button per entry (skins style them)');
ok(!/kbd|title="[^"]*(Alt|Ctrl|⌘)/.test(html + html2), 'no hotkey badges');
const html3 = N.barHtml(N.barEntries(N.activeIds(['computerParser'], G)), 'overview', { gates: G });
ok(html3.includes('<span>Computer Parser</span><span class="cn-beta"'), 'plain Computer Parser tab carries Beta');
const wa = N.barHtml(N.barEntries(['warrantAuthor']), 'overview', { gates: { waBeta: false } });
ok(!wa.includes('cn-beta'), 'Warrant Author: no Beta when its beta switch is off');
ok(N.barHtml(N.barEntries(['warrantAuthor']), 'overview', { gates: { waBeta: true } }).includes('cn-beta'), 'Warrant Author: Beta when its beta switch is on');
ok(!N.barHtml(N.barEntries(['<img src=x>']), 'overview', {}).includes('<img'), 'unknown ids are escaped');

// ── 3. breadcrumb ───────────────────────────────────────────────────────
section('breadcrumb');
const lbl = (segs) => segs.map(s => s.label);
eq(lbl(N.crumbModel('overview', entries, '24-0012')), ['Case 24-0012', 'Overview'], 'overview crumb');
eq(lbl(N.crumbModel('cyberTips', entries, '24-0012')), ['Case 24-0012', 'Digital', 'Cyber Tips'], 'dropdown module crumb has its category');
eq(lbl(N.crumbModel('opsplan', entries, '24-0012')), ['Case 24-0012', 'OPS Plan'], 'plain tab crumb skips the category');
eq(lbl(N.crumbModel('mobileParser', entries, '')), ['Case', 'Digital', 'Mobile Parser'], 'no case number: just "Case"');
const ch = N.crumbHtml(N.crumbModel('cyberTips', entries, '24-0012'));
ok(ch.includes('data-cn-go="overview"') && ch.includes('data-cn-crumb-cat="digital"') && ch.includes('aria-current="location"') && ch.includes('›'), 'crumb links + separator');

// ── 4. menus ────────────────────────────────────────────────────────────
section('menus');
const dig = entries.find(e => e.cat && e.cat.id === 'digital');
const counts = { cyberTips: 4, mobileParser: 0 };
const mh = N.menuHtml(dig, 'cyberTips', (id) => counts[id], G);
ok(mh.includes('Digital · 3 active') && mh.includes('<span>Records</span>'), 'menu header');
ok((mh.match(/role="menuitem"/g) || []).length === 4, 'rows + footer are menuitems');
ok(/data-cn-go="cyberTips" aria-current="page">[^]*?cn-current">Current</.test(mh), 'Current pill on the current row');
ok(mh.includes('<span class="cn-count" title="4 records">4</span>'), 'record count');
ok(mh.includes('<span class="cn-count is-zero" title="0 records">0</span>'), 'zero count is muted');
const cpRow = mh.split('<button').find(s => s.includes('data-cn-go="computerParser"')) || '';
ok(cpRow && !cpRow.includes('cn-count'), 'no count for a module without records');
ok(mh.includes('data-cn-add-cat="digital">+ Add Digital Module</button>'), 'menu footer adds into the category');
ok(N.menuHtml(dig, 'x', () => { throw new Error('boom'); }, G).includes('Mobile Parser'), 'a failing count does not break the menu');
const legal = N.barEntries(N.activeIds(['warrants', 'googleWarrant', 'kikWarrant'], G)).find(e => e.cat && e.cat.id === 'legal');
const lm = N.menuHtml(legal, 'warrants', () => 1, G);
ok(lm.includes('<div class="cn-sub" role="presentation">Warrant Returns</div>') && lm.indexOf('Warrant Returns') < lm.indexOf('data-cn-go="googleWarrant"') && lm.indexOf('data-cn-go="warrants"') < lm.indexOf('Warrant Returns'), 'Warrant Returns subheading in the Legal menu');
const om = N.menuHtml(N.barEntries(['aa', 'bb']).find(e => e.cat && e.cat.id === 'other'), 'aa', () => 0, {});
ok(om.includes('>+ Add Module</button>'), 'Other menu footer');

// ── 5. Add Module window model ──────────────────────────────────────────
section('add module window');
eq([N.statusText(0, 6), N.statusText(1, 6), N.statusText(3, 6)], ['0 of 6 · hidden on bar', '1 of 6 · plain tab', '3 of 6 active'], 'card status wording');
const offeredIds = (mods, g) => N.modalModel(mods, g).cards.flatMap(c => c.rows.map(r => r.m.id));
const base = offeredIds([], { mp: true });
ok(base.includes('mobileParser') && !base.includes('cellebrite') && !base.includes('datapilot'), 'Mobile Parser mode: one Mobile Parser row');
const leg = offeredIds([], { mp: false });
ok(!leg.includes('mobileParser') && leg.includes('cellebrite') && leg.includes('datapilot'), 'legacy tabs: the two old rows');
ok(!base.includes('warrantAuthor') && !base.includes('caseForms') && !base.includes('computerParser'), 'gated modules hidden when their setting is off');
ok(offeredIds([], { mp: true, wa: true, forms: true, e01: true }).filter(id => ['warrantAuthor', 'caseForms', 'computerParser'].includes(id)).length === 3, 'gated modules offered when on');
ok(offeredIds(['caseForms'], { mp: true }).includes('caseForms'), 'gated module already on the case stays listed');
const mm = N.modalModel(['suspects', 'cellebrite', 'datapilot', 'fooBar'], { mp: true });
ok(mm.cards.find(c => c.cat.id === 'digital').rows.find(r => r.m.id === 'mobileParser').on, 'Mobile Parser row shows Added when either part is on');
eq(mm.active, 3, 'active count uses bar ids');
ok(mm.cards[mm.cards.length - 1].cat.id === 'other' && mm.cards[mm.cards.length - 1].rows[0].on, 'unknown module listed under Other (removable)');
eq(N.subText({ active: 3, total: 40 }), '3 of 40 modules active on this case · select + Add to enable a module in its category', 'subtitle');
const cards = N.cardsHtml(mm, { mp: true });
ok(cards.includes('data-cn-card="legal"') && /cn-subgrid">(?:<div class="cn-mrow[^]*?){6}/.test(cards), 'warrant returns sub-grid');
ok(/data-cn-row="suspects"[^]*?cn-added[^]*?data-cn-rm="suspects"/.test(cards), 'added row: ✓ Added + remove');
ok(/data-cn-row="victims"[^]*?data-cn-add="victims"[^>]*>\+ Add</.test(cards), 'not added: + Add');
ok(cards.includes('0 of ') && cards.includes('· plain tab'), 'card statuses rendered');
const shell = N.modalShellHtml('24-0012');
ok(shell.includes('Add Module to Case 24-0012') && shell.includes('data-cn-filter') && shell.includes('aria-label="Clear filter"'), 'title + filter + clear');
ok(shell.includes('grid-cols-1 md:grid-cols-2 xl:grid-cols-3'), 'responsive grid');
ok(shell.includes('Clear filter</button>') && shell.includes('data-cn-empty-text'), 'empty state');
ok(shell.includes('Imports stay filed by data type (Oversight under People · RMS &amp; Trace under Reports &amp; Notes)') && shell.includes('>Done</button>'), 'footer note + Done');
const gm = N.meta('googleWarrant'), gc = N.category('legal');
ok(N.matches(gm, gc, 'returns') && N.matches(gm, gc, 'GOOGLE') && !N.matches(gm, gc, 'narcotics') && N.matches(gm, gc, ''), 'filter matcher');
ok(N.matches(N.meta('analytics'), N.category('digital'), 'cdr'), 'filter matches short labels');
eq([N.addIds('mobileParser'), N.addIds('suspects')], [['cellebrite'], ['suspects']], 'addIds');
eq([N.removeIds('mobileParser'), N.removeIds('suspects')], [['cellebrite', 'datapilot', 'mobileParser'], ['suspects']], 'removeIds');

// ── 6. controller against the fake document ─────────────────────────────
section('controller');
(async () => {
    const calls = [];
    const st = { modules: ['suspects', 'victims', 'cyberTips', 'cellebrite', 'datapilot', 'opsplan'], tab: 'overview' };
    N.mount({
        modules: () => st.modules, tab: () => st.tab, caseNumber: () => '24-0012', gates: () => ({ mp: true, e01: true }),
        count: (id) => ({ cyberTips: 3, mobileParser: 0 }[id]),
        go: (id) => { calls.push(['go', id]); st.tab = id; N.paint(); },
        add: (id) => { calls.push(['add', id]); N.addIds(id).forEach(m => { if (!st.modules.includes(m)) st.modules.push(m); }); return true; },
        remove: (id) => { calls.push(['remove', id]); const r = N.removeIds(id); st.modules = st.modules.filter(m => !r.includes(m)); return Promise.resolve(true); },
    });
    const fire = (type, e) => (handlers[type] || []).forEach(fn => fn(e));
    const target = (attr, val) => { const t = makeEl('button'); t.attrs[attr] = val; t.closest = () => t; return t; };
    const outside = () => { const t = makeEl('div'); t.closest = () => null; return t; };
    const menu = () => body.children.find(c => c.className === 'cn-menu');
    const modal = () => body.children.find(c => c.id === 'addModuleModal');
    const key = (k) => { const e = { key: k, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} }; fire('keydown', e); return e; };

    N.paint();
    ok(bar.innerHTML.includes('data-cn-cat="people"') && bar.innerHTML.includes('data-cn-cat="digital"') && bar.innerHTML.includes('data-cn-go="opsplan"'), 'paint fills #caseTabs');
    ok(crumb.innerHTML.includes('Case 24-0012') && crumb.innerHTML.includes('Overview'), 'paint fills #caseCrumb');

    fire('click', { target: target('data-cn-cat', 'digital') });
    ok(menu() && menu().id === 'caseNavMenu-digital' && menu().getAttribute('role') === 'menu', 'category click opens its menu (role=menu, aria-controls id)');
    ok(menu() && menu().innerHTML.includes('title="3 records"') && menu().innerHTML.includes('cn-count is-zero'), 'menu counts read fresh');
    ok(menu() && menu().style.left === Math.round(1000 - 280) + 'px', 'menu flips to the button\'s right edge near the window edge');
    N.paint();
    ok(/aria-expanded="true" aria-controls="caseNavMenu-digital"/.test(bar.innerHTML), 'repaint keeps aria-expanded on the open category');
    fire('click', { target: target('data-cn-cat', 'people') });
    ok(body.children.filter(c => c.className === 'cn-menu').length === 1 && menu().id === 'caseNavMenu-people', 'one menu open at a time');
    fire('click', { target: outside() });
    ok(!menu(), 'outside click closes the menu');
    fire('click', { target: target('data-cn-cat', 'digital') });
    confirmOpen = true; key('Escape');
    ok(!!menu(), 'Escape left to an open confirm dialog');
    confirmOpen = false;
    const esc1 = key('Escape');
    ok(!menu() && esc1.prevented, 'Escape closes the menu');
    fire('click', { target: target('data-cn-cat', 'digital') });
    fire('click', { target: target('data-cn-go', 'cyberTips') });
    ok(!menu() && calls.some(c => c[0] === 'go' && c[1] === 'cyberTips'), 'menu row opens the module and closes the menu');
    ok(crumb.innerHTML.includes('Digital') && crumb.innerHTML.includes('Cyber Tips'), 'crumb follows the tab');
    fire('click', { target: target('data-cn-crumb-cat', 'digital') });
    ok(menu() && menu().id === 'caseNavMenu-digital', 'crumb category opens its menu');
    fire('click', { target: target('data-cn-add-cat', 'digital') });
    ok(!menu() && modal(), 'menu footer opens the Add Module window');
    ok(modal() && modal().getAttribute('role') === 'dialog' && modal().getAttribute('aria-modal') === 'true', 'window is a modal dialog');
    const grid = modal().querySelector('[data-cn-grid]');
    ok(grid.innerHTML.includes('data-cn-card="digital"'), 'window shows category cards');
    ok(modal().querySelector('[data-cn-sub]').textContent.startsWith('5 of '), 'subtitle counts active bar modules');
    ok(modal().querySelector('[data-cn-filter]').value === '', 'focus category clears the filter');

    fire('click', { target: target('data-cn-add', 'witnesses') });
    ok(calls.some(c => c[0] === 'add' && c[1] === 'witnesses') && modal(), '+ Add adds and keeps the window open');
    ok(/data-cn-row="witnesses"[^]*?data-cn-rm="witnesses"/.test(grid.innerHTML), 'row flips to ✓ Added');
    modal().querySelector('[data-cn-filter]').value = 'wit';
    fire('input', { target: Object.assign(modal().querySelector('[data-cn-filter]'), { attrs: { 'data-cn-filter': '' } }) });
    fire('click', { target: target('data-cn-rm', 'mobileParser') });
    await new Promise(r => setTimeout(r, 10));
    ok(calls.some(c => c[0] === 'remove' && c[1] === 'mobileParser') && modal(), '× removes and keeps the window open');
    ok(!st.modules.includes('cellebrite') && !st.modules.includes('datapilot'), 'Mobile Parser removal takes both parts');
    ok(N._state.q === 'wit', 'filter kept across a remove');
    const esc2 = key('Escape');
    ok(!modal() && esc2.prevented, 'Escape closes the window');
    N.openAddModal({});
    fire('click', { target: modal() });
    ok(!modal(), 'backdrop click closes the window');
    N.openAddModal({});
    fire('click', { target: target('data-cn-close', '') });
    ok(!modal(), 'Done / × close the window');
    st.modules.push('computerParser');
    ok(N.hasTab('computerParser') && N.hasTab('suspects') && !N.hasTab('narcotics') && N.hasTab('overview'), 'hasTab reads the case, not the DOM');
    st.modules.push('datapilot');
    ok(N.hasTab('cellebrite') && N.hasTab('mobileParser'), 'hasTab maps the Mobile Parser parts');

    // ── 7. no hotkeys, offline, styles ───────────────────────────────────
    section('rules');
    ok(!/ctrlKey|altKey|metaKey|shiftKey|kbd|accesskey/i.test(NAV_SRC), 'no key chords or hotkey hints');
    ok((NAV_SRC.match(/e\.key\b/g) || []).length === 1 && NAV_SRC.includes("e.key !== 'Escape'"), 'only Escape is handled');
    ok(!/https?:\/\//.test(NAV_SRC.replace(/^\s*\/\/.*$/gm, '')) && !/url\(|@import|https?:/.test(CSS), 'offline: no remote URLs');
    ok(!/<img|\.png|\.svg['"]/.test(NAV_SRC), 'icons are inline SVG');
    ok(!/child porn/i.test(NAV_SRC), 'CSAM wording');
    ok(!/#[0-9a-f]{3,6}\b/i.test(CSS.replace(/var\([^()]*(\([^()]*\))?[^()]*\)/g, '').replace(/color: #fff;/g, '')), 'colours come from skin tokens (fallbacks only inside var())');
    const used = new Set((NAV_SRC.match(/(?<![\w-])cn-[a-z0-9-]+/g) || []));
    const noRule = [...used].filter(c => !new RegExp('\\.' + c + '(?![\\w-])').test(CSS));
    eq(noRule, [], 'every cn-* class in case-nav.js has a CSS rule');
    const pageCn = new Set((PAGE.match(/class="[^"]*"/g) || []).join(' ').match(/(?<![\w-])cn-[a-z0-9-]+/g) || []);
    eq([...pageCn].filter(c => !new RegExp('\\.' + c + '(?![\\w-])').test(CSS)), [], 'every cn-* class in the page has a CSS rule');
    ok(/\.cn-menu\s*\{[^}]*z-index:\s*1100/.test(CSS) && /\.cn-modal\s*\{[^}]*z-index:\s*1200/.test(CSS), 'menu above maps (Leaflet ≤1000), window below viperConfirm');

    // ── 8. page wiring ───────────────────────────────────────────────────
    section('page');
    ok(PAGE.includes('<link rel="stylesheet" href="modules/case-nav/case-nav.css">') && PAGE.includes('<script src="modules/case-nav/case-nav.js"></script>'), 'css + script linked');
    const wrap = PAGE.slice(PAGE.indexOf('<!-- Tabs -->'), PAGE.indexOf('<!-- Tab Content -->'));
    ok(wrap.includes('class="border-b border-gray-700 bg-viper-card/50 px-8"') && wrap.includes('id="caseTabs"') && wrap.includes('<nav class="cn-crumb" id="caseCrumb" aria-label="Case location"></nav>'), 'bar + breadcrumb in one .border-b wrapper (MP/CP fit + skins)');
    ok(wrap.includes('onclick="showAddModuleModal()"') && wrap.includes('Add Module'), '+ Add Module pinned on the right');
    const RT = liftFunction(PAGE, 'function renderTabs() {');
    ok(RT.includes('CaseNav.mount(_caseNavCtx())') && RT.includes('CaseNav.paint()') && !RT.includes('innerHTML'), 'renderTabs hands off to CaseNav');
    ok(RTC.includes('CaseNav.paint()') && !RTC.includes("querySelectorAll('.tab-button')"), 'renderTabContent repaints the bar');
    const gates = liftFunction(PAGE, 'function _caseNavGates() {');
    ok(['_waAuthorEnabled()', '_waTabAvailable()', '_caseFormsAvailable()', '_e01Enabled()', 'mobileParserMode()'].every(s => gates.includes(s)), 'gates read the real settings');
    const add = liftFunction(PAGE, 'function _caseNavAddModule(moduleId) {');
    ok(add.includes('CaseNav.addIds(') && add.includes('_removedModules.delete') && add.includes('saveCase({ silent: true })') && add.includes("_lsParse('viperCases', [])") && add.includes('could NOT be saved'), 'add: saves at once and reads the record back');
    const rm = liftFunction(PAGE, 'async function removeModuleFromCase(moduleId) {');
    ok(rm.includes('CaseNav.removeIds(') && rm.includes('_removedModules.add') && rm.includes('_esc(label)') && rm.includes('return true;') && rm.includes('return false;'), 'remove: both MP parts, escaped label, returns a result');
    ok((rm.match(/viperConfirm\(/g) || []).length === 1 && !rm.includes('closeAddModuleModal') && !rm.includes('\\n\\n'), 'remove: one confirm, window stays open');
    const show = liftFunction(PAGE, 'function showAddModuleModal(opts) {');
    ok(show.includes('CaseNav.openAddModal(opts || {})'), 'showAddModuleModal({focusCategory}) opens the new window');
    ok(liftFunction(PAGE, 'function closeAddModuleModal() {').includes('CaseNav.closeAddModal()'), 'closeAddModuleModal closes it');
    ['function moveTabLeft', 'function moveTabRight', 'function _moveMobileParserTab', 'function openManageTabsModal', 'function closeManageTabsModal',
        'function confirmRemoveModule', 'function addSelectedTabs', 'function addSelectedModules', 'const moduleConfig', 'add-module-checkbox'].forEach(s => ok(!PAGE.includes(s), 'old strip code removed: ' + s));
    ok(PAGE.includes(".closest('.tab-button[data-tab], .cn-item[data-tab]')") && PAGE.includes(".closest('[data-cn-cat]')) return null;"), 'file drops: menu rows route; category buttons never take the current tab\'s file');
    ok(NAVCOUNT.includes("getTabItemCount('cellebrite') + getTabItemCount('datapilot')") && NAVCOUNT.includes('viperCaseNetworkIntelligence'), 'nav counts for Mobile Parser + Network Intel');

    // Inline page scripts still parse after the splice.
    let bad = 0, n = 0;
    PAGE.replace(/<script(?![^>]*\bsrc=)([^>]*)>([^]*?)<\/script>/g, (all, attrs, code) => {
        if (/type="(?!text\/javascript)/.test(attrs)) return all;
        n++;
        try { new vm.Script(code); } catch (e) { bad++; console.log('  parse error in inline script #' + n + ': ' + e.message); }
        return all;
    });
    ok(n > 0 && bad === 0, 'inline page scripts parse (' + n + ')');

    console.log('\ncase-nav: ' + pass + ' passed, ' + fail + ' failed');
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
