/**
 * Android packages.xml reader — acceptance tests.
 * Synthetic fixtures only. The ABX encoder below is test-only and writes the
 * same token format as AOSP BinaryXmlSerializer.
 *
 *   node modules\cellebrite\__tests__\android-packages.test.js
 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..');
const { decodeAbx, parsePackagesXml } = require(path.join(ROOT, 'modules', 'cellebrite', 'android-packages.js'));

let passed = 0, failed = 0;
function ok(label, cond, extra) {
    if (cond) { passed++; console.log('  ok   ' + label); }
    else { failed++; console.log('  FAIL ' + label + (extra !== undefined ? '  ' + JSON.stringify(extra) : '')); }
}

// ── ABX encoder (test-only) ─────────────────────────────────────────────────
const TYPE = { NULL: 1, STRING: 2, INT: 6, INT_HEX: 7, LONG: 8, LONG_HEX: 9, BOOLEAN_TRUE: 12, BOOLEAN_FALSE: 13 };
const CMD = { START_DOCUMENT: 0, END_DOCUMENT: 1, START_TAG: 2, END_TAG: 3, ATTRIBUTE: 15 };

function abxEncoder() {
    const out = [0x41, 0x42, 0x58, 0x00];
    const interned = new Map();
    const raw = (b) => { for (const x of b) out.push(x); };
    const u16 = (n) => { out.push((n >> 8) & 0xff, n & 0xff); };
    const tok = (type, cmd) => out.push(((type << 4) | cmd) & 0xff);
    const utf = (s) => {
        const bytes = [];
        for (let i = 0; i < s.length; i++) {
            const c = s.charCodeAt(i);
            if (c !== 0 && c < 0x80) bytes.push(c);
            else if (c < 0x800) bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
            else bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
        }
        u16(bytes.length);
        raw(bytes);
    };
    const intern = (s) => {
        if (interned.has(s)) { u16(interned.get(s)); return; }
        u16(0xFFFF);
        utf(s);
        interned.set(s, interned.size);
    };
    const attr = (name, type, writeVal) => { tok(type, CMD.ATTRIBUTE); intern(name); if (writeVal) writeVal(); };
    const e = {
        doc() { tok(TYPE.NULL, CMD.START_DOCUMENT); return e; },
        endDoc() { tok(TYPE.NULL, CMD.END_DOCUMENT); return e; },
        start(name) { tok(TYPE.NULL, CMD.START_TAG); intern(name); return e; },
        end(name) { tok(TYPE.NULL, CMD.END_TAG); intern(name); return e; },
        str(n, v) { attr(n, TYPE.STRING, () => utf(v)); return e; },
        int(n, v) { attr(n, TYPE.INT, () => { const b = Buffer.alloc(4); b.writeInt32BE(v); raw(b); }); return e; },
        intHex(n, v) { attr(n, TYPE.INT_HEX, () => { const b = Buffer.alloc(4); b.writeInt32BE(v); raw(b); }); return e; },
        longHex(n, v) { attr(n, TYPE.LONG_HEX, () => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); raw(b); }); return e; },
        long(n, v) { attr(n, TYPE.LONG, () => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); raw(b); }); return e; },
        bool(n, v) { attr(n, v ? TYPE.BOOLEAN_TRUE : TYPE.BOOLEAN_FALSE, null); return e; },
        bytes() { return Buffer.from(out); },
    };
    return e;
}

const IT = 0x18b2c3d4e5f;            // ms epoch, synthetic
const UT = 0x18b2c3d4f10;

function buildAbxFixture() {
    const x = abxEncoder().doc().start('packages');
    x.int('version', 1);
    x.start('package').str('name', 'com.example.zeta').str('codePath', '/data/app/~~a==/com.example.zeta-1==/base.apk')
        .str('versionName', '2.1.0').int('version', 210).longHex('it', IT).longHex('ut', UT)
        .str('installer', 'com.android.vending').int('userId', 10123).bool('enabled', true).bool('suspended', false)
        .start('sigs').end('sigs').end('package');
    x.start('package').str('name', 'com.android.chrome').str('codePath', '/system/app/Chrome/Chrome.apk')
        .int('userId', 10050).longHex('ft', IT).end('package');
    x.start('package').str('name', 'com.example.alpha').str('codePath', '/product/app/Alpha/Alpha.apk')
        .str('installInitiator', 'com.google.android.packageinstaller').intHex('userId', 10200)
        .long('it', IT + 5).end('package');
    x.start('package').str('name', 'com.example.beta').str('codePath', '/data/app/b/base.apk')
        .str('sharedUserId', '1234').end('package');
    x.start('updated-package').str('name', 'com.android.youtube').str('codePath', '/data/app/~~y==/youtube.apk')
        .longHex('it', IT + 9).longHex('ut', UT + 9).int('userId', 10077).end('updated-package');
    x.end('packages').endDoc();
    return x.bytes();
}

const abxBuf = buildAbxFixture();

// ── 1. ABX decode: event stream ───────────────────────────────────────────
console.log('ABX decode');
{
    const r = decodeAbx(abxBuf);
    ok('full ABX fixture decodes ok', r.ok === true, r.error);
    const starts = r.events.filter(e => e.kind === 'start');
    ok('start events = packages + 5 package-ish + sigs', starts.length === 7, starts.map(s => s.name));
    const z = starts.find(s => s.attrs.name === 'com.example.zeta');
    ok('zeta attr: string', z && z.attrs.versionName === '2.1.0');
    ok('zeta attr: LONG_HEX value', z && z.attrs.it === IT);
    ok('zeta attr: INT value', z && z.attrs.userId === 10123);
    ok('zeta attr: BOOLEAN_TRUE/FALSE', z && z.attrs.enabled === true && z.attrs.suspended === false);
    ok('nested sigs tag emitted', r.events.some(e => e.kind === 'start' && e.name === 'sigs'));
    ok('end events balance start events (excluding packages root)',
        r.events.filter(e => e.kind === 'end').length === starts.length);
}

// ── 2. ABX → app shape ──────────────────────────────────────────────────────
console.log('ABX parsePackagesXml');
{
    const r = parsePackagesXml(abxBuf);
    ok('success true', r.success === true, r.errors);
    ok('format abx', r.format === 'abx');
    ok('errors empty', r.errors.length === 0, r.errors);
    ok('5 apps (4 package + 1 updated-package)', r.apps.length === 5, r.apps.length);
    const names = r.apps.map(a => a.packageName);
    ok('sorted by packageName', JSON.stringify(names) === JSON.stringify([...names].sort()), names);
    const by = Object.fromEntries(r.apps.map(a => [a.packageName, a]));
    const z = by['com.example.zeta'];
    ok('zeta version from versionName', z.version === '2.1.0', z.version);
    ok('zeta installedAt ms', z.installedAt === IT, z.installedAt);
    ok('zeta updatedAt ms', z.updatedAt === UT, z.updatedAt);
    ok('zeta installer', z.installer === 'com.android.vending', z.installer);
    ok('zeta uid number', z.uid === 10123, z.uid);
    ok('zeta user app (/data/app)', z.isSystem === false);
    ok('zeta displayName empty, dataPath empty, hasDataOnDisk null',
        z.displayName === '' && z.dataPath === '' && z.hasDataOnDisk === null);
    const c = by['com.android.chrome'];
    ok('chrome system app', c.isSystem === true);
    ok('chrome no installer → empty', c.installer === '');
    ok('chrome ft (no it) → installedAt', c.installedAt === IT, c.installedAt);
    ok('chrome no ut → updatedAt null', c.updatedAt === null);
    const a = by['com.example.alpha'];
    ok('alpha /product is system', a.isSystem === true);
    ok('alpha installer from installInitiator', a.installer === 'com.google.android.packageinstaller', a.installer);
    ok('alpha INT_HEX userId', a.uid === 10200, a.uid);
    ok('alpha LONG installedAt', a.installedAt === IT + 5, a.installedAt);
    ok('alpha version empty when absent', a.version === '');
    const b = by['com.example.beta'];
    ok('beta sharedUserId used as uid', b.uid === 1234, b.uid);
    const y = by['com.android.youtube'];
    ok('updated-package included', y !== undefined);
    ok('updated-package on /data → user', y.isSystem === false);
    ok('updated-package installedAt', y.installedAt === IT + 9, y.installedAt);
}

// ── 3. Truncation / garbage never throw ─────────────────────────────────────
console.log('robustness');
{
    let threw = 0, okWrong = 0;
    for (let n = 0; n < abxBuf.length; n++) {
        const cut = abxBuf.subarray(0, n);
        try {
            if (decodeAbx(cut).ok !== false) okWrong++;
            parsePackagesXml(cut);
        } catch (_) { threw++; }
    }
    ok('every truncation: decodeAbx returns ok:false', okWrong === 0, okWrong);
    ok('every truncation: no throw', threw === 0, threw);
    const full = decodeAbx(abxBuf);
    ok('truncated decode keeps partial events', decodeAbx(abxBuf.subarray(0, abxBuf.length - 30)).events.length > 0
        && full.events.length > decodeAbx(abxBuf.subarray(0, abxBuf.length - 30)).events.length);

    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff; };
    let fuzzThrew = 0;
    for (let i = 0; i < 300; i++) {
        const len = 4 + (rnd() % 64);
        const junk = Buffer.alloc(len);
        for (let j = 0; j < len; j++) junk[j] = rnd();
        junk[0] = 0x41; junk[1] = 0x42; junk[2] = 0x58; junk[3] = 0;
        try { decodeAbx(junk); parsePackagesXml(junk); } catch (_) { fuzzThrew++; }
    }
    ok('300 random ABX-prefixed buffers: no throw', fuzzThrew === 0, fuzzThrew);

    const bad = abxEncoder().doc().start('packages');
    const badBuf = Buffer.concat([bad.bytes(), Buffer.from([(14 << 4) | CMD.ATTRIBUTE, 0xFF, 0xFF, 0, 1, 0x61, 0, 0])]);
    const rb = decodeAbx(badBuf);
    ok('unknown value type → ok:false', rb.ok === false && /unknown value type/.test(rb.error), rb.error);
    ok('not ABX → ok:false', decodeAbx(Buffer.from('<packages/>')).ok === false);
    ok('empty input parsePackagesXml → success false', parsePackagesXml(Buffer.alloc(0)).success === false);
    ok('null input parsePackagesXml → success false', parsePackagesXml(null).success === false);
}

// ── 4. Plain-text XML ───────────────────────────────────────────────────────
console.log('plain text XML');
{
    const xml = [
        "<?xml version='1.0' encoding='utf-8' standalone='yes' ?>",
        '<packages>',
        '  <package name="com.example.one" codePath="/data/app/com.example.one-1" it="18b2c3d4e5f" ut="18b2c3d4f10" version="5" versionName="1 &amp; 2 &lt;rc&gt;" userId="10111" installer="com.android.vending" />',
        '  <package name="com.android.settings" codePath="/system/priv-app/Settings" userId="1000">',
        '    <sigs count="1"/>',
        '  </package>',
        '  <package name="com.example.sysext" codePath="/system_ext/app/x" userId="10112" />',
        '  <package name="com.example.vend" codePath="/vendor/app/x" sharedUserId="1234" />',
        '  <package name="com.example.apex" codePath="/apex/x" />',
        '  <package name="com.example.noentity" codePath="/data/app/a" versionName="&#65;&#x42;" version="7" />',
        '  <updated-package name="com.android.youtube" codePath="/data/app/~~y/youtube.apk" it="18b2c3d4e6a" />',
        '  <package codePath="/data/app/nameless" />',
        '  <package-restrictions name="com.not.a.package" />',
        '</packages>',
    ].join('\n');
    const r = parsePackagesXml(Buffer.from(xml, 'utf8'));
    ok('text: success', r.success === true, r.errors);
    ok('text: format', r.format === 'text');
    ok('text: 7 named apps (nameless skipped, package-restrictions ignored)', r.apps.length === 7, r.apps.map(a => a.packageName));
    ok('text: one error for nameless package', r.errors.length === 1, r.errors);
    const by = Object.fromEntries(r.apps.map(a => [a.packageName, a]));
    const one = by['com.example.one'];
    ok('text: entities decoded in versionName', one.version === '1 & 2 <rc>', one.version);
    ok('text: hex it → ms', one.installedAt === IT, one.installedAt);
    ok('text: hex ut → ms', one.updatedAt === 0x18b2c3d4f10, one.updatedAt);
    ok('text: installer', one.installer === 'com.android.vending');
    ok('text: uid decimal', one.uid === 10111, one.uid);
    ok('text: user app not system', one.isSystem === false);
    const st = by['com.android.settings'];
    ok('text: /system/priv-app is system', st.isSystem === true);
    ok('text: no version → empty string', st.version === '');
    ok('text: no it → installedAt null', st.installedAt === null);
    ok('text: /system_ext is system', by['com.example.sysext'].isSystem === true);
    ok('text: sharedUserId used as uid', by['com.example.vend'].uid === 1234);
    ok('text: /vendor is system', by['com.example.vend'].isSystem === true);
    ok('text: /apex is system', by['com.example.apex'].isSystem === true);
    ok('text: numeric entities decoded', by['com.example.noentity'].version === 'AB', by['com.example.noentity'].version);
    ok('text: updated-package included', by['com.android.youtube'] !== undefined);
    const names = r.apps.map(a => a.packageName);
    ok('text: sorted by packageName', JSON.stringify(names) === JSON.stringify([...names].sort()));
    ok('text: no-root non-XML → success false', parsePackagesXml(Buffer.from('hello world')).success === false);
}

console.log('');
console.log(passed + ' passed, ' + failed + ' failed');
if (failed > 0) process.exit(1);
