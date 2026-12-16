/**
 * Computer Parser — Windows registry artifact tests (synthetic data only).
 *   node modules/computer-parser/__tests__/artifacts.test.js
 */
'use strict';
const A = require('../artifacts');
const { exampleWindows } = require('./_windows');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}

/** In-memory source: { vol: { files: {path: Buffer}, dirs: [path], deleted: Set(path) } } */
function fakeSrc(vols) {
    let id = 0;
    const entries = new Map();   // `${vol}|${pathLc}` → entry
    const kids = new Map();
    const add = (vol, path, isDir, buf, allocated) => {
        const k = vol + '|' + path.toLowerCase();
        if (entries.has(k)) return entries.get(k);
        const parentPath = path.slice(0, path.lastIndexOf('\\'));
        const parent = path ? add(vol, parentPath, true, null, true) : null;
        const e = { id: ++id, vol, path, name: path.split('\\').pop(), isDir, size: buf ? buf.length : 0, allocated: allocated !== false,
            entryRef: String(100 + id), created: Date.UTC(2025, 0, 1), modified: Date.UTC(2025, 0, 2), _buf: buf };
        entries.set(k, e);
        if (parent) { if (!kids.has(parent.id)) kids.set(parent.id, []); kids.get(parent.id).push(e); }
        return e;
    };
    const vlist = [];
    for (const [vol, v] of Object.entries(vols)) {
        const n = Number(vol);
        vlist.push({ vol: n, label: 'P' + n, fileSystem: 'NTFS' });
        add(n, '', true, null, true);
        for (const d of v.dirs || []) add(n, d, true, null, true);
        for (const [p, b] of Object.entries(v.files || {})) add(n, p, false, b, !(v.deleted && v.deleted.has(p)));
    }
    const reads = [];
    return {
        reads,
        volumes: () => vlist,
        find: (vol, path) => entries.get(vol + '|' + path.toLowerCase()) || null,
        children: (e) => (kids.get(e.id) || []).slice(),
        readAll: async (e, cap) => {
            reads.push(e.path);
            if (e.size > cap) throw Object.assign(new Error('too big'), { code: 'TOO_BIG' });
            return e._buf;
        },
    };
}

(async () => {
    const w = exampleWindows();
    const X = w.expect;
    const src = fakeSrc({ 1: { files: {}, dirs: ['\\EFI\\Boot'] }, 3: { files: w.files, dirs: w.dirs } });
    const out = await A.readArtifacts(src, { imageId: 'img_example', imageName: 'EX-0000.E01', parsedAt: '2026-01-01T00:00:00Z' });
    const by = (k) => out.records.filter((r) => r.kind === k);
    const one = (k, title) => out.records.find((r) => r.kind === k && r.title === title);
    const field = (r, label) => r && r.fields.find((f) => f.label === label);

    ok(out.windows.length === 1 && out.windows[0].vol === 3, 'one Windows volume', out.windows);
    for (const k of A.KINDS) {
        if (/^web_/.test(k)) ok(out.kinds[k].state === 'not_found' && /^Not found on this image: a (browser profile|Chromium-family)/.test(out.kinds[k].reason), 'no browser files here → not found ' + k, out.kinds[k]);
        else ok(out.kinds[k].state === 'read', 'kind read ' + k, out.kinds[k]);
    }

    // system info
    const sys = by('system_info');
    ok(field(one('system_info', 'Computer name'), 'Computer name').value === 'WIN-EXAMPLE01', 'computer name');
    const cn = one('system_info', 'Computer name');
    ok(cn.prov.fullPath === '\\Windows\\System32\\config\\SYSTEM' && cn.prov.recordLocator === 'ControlSet001\\Control\\ComputerName\\ComputerName\\ComputerName', 'system provenance', cn.prov);
    ok(cn.prov.volumeLabel === 'P3' && cn.prov.imageId === 'img_example' && cn.prov.parser.name, 'prov image/volume/parser');
    ok(cn.fields[0].src === 'SYSTEM\\ControlSet001\\Control\\ComputerName\\ComputerName\\ComputerName', 'field source', cn.fields[0]);
    ok(cn.raw[0].values[0].type === 'REG_SZ' && cn.raw[0].values[0].text === '"WIN-EXAMPLE01"' && /^0x/.test(cn.raw[0].lastWritten.raw), 'raw key box', cn.raw[0]);
    ok(/Example Standard Time/.test(field(one('system_info', 'Time zone setting'), 'Time zone setting').value) && /UTC−8:00/.test(field(one('system_info', 'Time zone setting'), 'Time zone setting').value), 'time zone', field(one('system_info', 'Time zone setting'), 'Time zone setting'));
    ok(one('system_info', 'Last shutdown time').time.ms === X.T.shutdown, 'shutdown time');
    const pn = one('system_info', 'Product name');
    ok(field(pn, 'Product name').value === 'Windows 10 Pro' && /Windows 11/.test(pn.notes.join(' ')), 'product name as stored + build note', pn.notes);
    ok(field(one('system_info', 'Build'), 'Build').value === '22631.2861 (UBR 2861)', 'build + UBR');
    ok(one('system_info', 'Install date').time.ms === Math.floor(X.T.installTime / 1000) * 1000, 'install date (unix)');
    ok(one('system_info', 'Install time').time.ms === X.T.installTime, 'install time (FILETIME)');
    ok(!one('system_info', 'Registered organization'), 'empty value → no record');
    ok(sys.every((r) => r.cols.hive), 'system cols');

    // accounts
    const ex = one('os_account', 'ExampleUser');
    ok(ex && ex.cols.sid === 'S-1-5-21-1111-2222-3333-1001', 'SAM SID from machine SID', ex && ex.cols);
    ok(ex.cols.profile === 'C:\\Users\\ExampleUser' && ex.cols.logons === 42 && ex.time.ms === X.T.lastLogon, 'SAM + ProfileList merged');
    ok(field(ex, 'Full name').value === 'Example User' && field(ex, 'Microsoft account (as stored)').value === 'example.user@example.com', 'V names + InternetUserName');
    ok(/Normal user account/.test(field(ex, 'Account flags').value) && /Password does not expire/.test(field(ex, 'Account flags').value), 'ACB flags', field(ex, 'Account flags'));
    ok(field(ex, 'Profile folder').value === '\\Users\\ExampleUser', 'profile folder found');
    ok(field(ex, 'Last logon').src === 'SAM\\SAM\\Domains\\Account\\Users\\000003E9\\F offset 8', 'last logon source', field(ex, 'Last logon'));
    ok(field(ex, 'Account expires') === undefined, 'never-expires not shown as a time');
    const adm = one('os_account', 'Administrator');
    ok(adm && /Account disabled/.test(field(adm, 'Account flags').value) && field(adm, 'Last logon').note, 'admin disabled + no logon note');
    ok(one('os_account', 'Local System') && one('os_account', 'Local System').cat === 'service', 'service profile');
    const dom = one('os_account', 'example.domain');
    ok(dom && /Profile only/.test(dom.cols.type) && /not found in the file list|\\Users\\example.domain/.test(field(dom, 'Profile folder').value), 'profile-only account', dom && dom.cols);
    ok(one('os_account', 'OldExample') && one('os_account', 'OldExample').cat === 'folder', 'folder-only account');
    ok(!one('os_account', 'Public'), 'Public skipped');

    // programs
    const ed = one('installed_program', 'Example Editor');
    ok(ed && ed.cols.version === '1.2.3' && ed.cols.publisher === 'Example Software Co' && ed.cols.installed === '20240102' && ed.cols.view === '64-bit', 'program 64-bit', ed && ed.cols);
    ok(one('installed_program', 'Example 32-bit Tool').cols.view === '32-bit', 'WOW6432Node view');
    const kb = one('installed_program', 'KB0000001');
    ok(kb && kb.cols.nameFromKey && /no DisplayName/.test(field(kb, 'Name').src), 'key name shown when no DisplayName');
    const ua = one('installed_program', 'Example User App');
    ok(ua && ua.cols.view === 'User: ExampleUser' && ua.prov.fullPath === '\\Users\\ExampleUser\\NTUSER.DAT', 'user Uninstall from NTUSER.DAT', ua && ua.prov);

    // USB
    const usb = by('usb_device');
    const st = one('usb_device', 'Example Brand USB 3.0 64GB');
    ok(st && st.cat === 'storage' && st.cols.serial === X.SERIAL, 'USBSTOR device', st && st.cols);
    ok(st.cols.first && st.cols.first.basis === 'local' && st.cols.first.display === '2025-08-14 14:22:05' && /Example Standard Time/.test(st.cols.first.basisLabel), 'first connected from setupapi (local, earliest)', st.cols.first);
    ok(st.cols.last && st.cols.last.ms === X.T.lastArrival && st.cols.last.basis === 'utc', 'last connected 0066 UTC');
    ok(/setupapi\.dev\.log line \d+ section start/.test(field(st, 'First connected').src) && /\\0066 \(UTC\)$/.test(field(st, 'Last connected').src), 'time sources', [field(st, 'First connected').src, field(st, 'Last connected').src]);
    ok(st.cols.drive === 'E:' && field(st, 'Volume GUID').value === X.VOL_GUID, 'drive letter + volume GUID');
    ok(st.cols.user === 'ExampleUser' && field(st, 'User (from NTUSER.DAT)').value === 'ExampleUser · S-1-5-21-1111-2222-3333-1001', 'MountPoints2 user');
    ok(field(st, 'USB vendor / product id').value === 'VID_0E0F PID_0001', 'VID/PID via ContainerID');
    ok(field(st, 'Vendor / product').value === 'Ven_ExampleBrand&Prod_USB3.0', 'vendor/product from key');
    ok(field(st, 'Last removal date (0067)').time.ms === X.T.lastRemoval && field(st, 'First install date (0065)').time.ms === X.T.firstInstall, 'all four property times');
    ok(st.raw.some((r) => r.values && r.values.some((v) => /FILETIME/.test(v.type) && /UTC\)$/.test(v.text))), 'raw FILETIME text', st.raw.map((r) => r.values));
    ok(st.raw.some((r) => r.file === 'setupapi.dev.log' && /Section start/.test(r.text)), 'raw setupapi lines');
    ok(st.prov.recordLocator === 'USBSTOR\\' + X.USBSTOR_DEV + '\\' + X.SERIAL, 'usb locator');
    const cr = one('usb_device', 'Generic Card Reader USB Device');
    ok(cr && /reported no serial/.test(field(cr, 'Serial (as stored)').note) && cr.cols.first === null && cr.cols.last === null && !cr.cols.drive, 'no-serial device, honest missing times', cr && cr.cols);
    ok(field(cr, 'Last connected').note, 'missing last connected has a note');
    const ph = one('usb_device', 'Example Phone');
    ok(ph && ph.cat === 'mtp' && ph.cols.first.display === '2025-11-02 20:16:00' && ph.cols.last.ms === X.T.lastArrival, 'MTP phone', ph && ph.cols);
    const mouse = one('usb_device', 'Example USB Input Device');
    ok(mouse && mouse.cat === 'other', 'other USB device (DeviceDesc stripped)');
    ok(usb.length === 4, 'hubs, root hubs, interface children and merged USB parents skipped', usb.map((r) => r.title));

    // Wi-Fi
    const home = one('wifi_network', 'ExampleHomeWiFi');
    ok(home && home.cols.auth === 'WPA2PSK' && home.hasSecret && out.secrets[home.rid] === X.keyMaterial, 'WLAN + secret kept apart');
    ok(home.cols.first.display === '2025-03-01 18:30:00' && home.cols.last.display === '2025-12-03 21:40:00' && home.cols.last.basis === 'local', 'NetworkList times merged (local)');
    ok(field(home, 'Default gateway MAC (as stored)').value === '02:00:00:5E:00:01' && field(home, 'DNS suffix').value === 'example.lan', 'signature values');
    ok(/DPAPI/.test(field(home, 'Key material').note) && field(home, 'Key material').value === 'Stored · hidden', 'key material hidden + DPAPI note');
    const json = JSON.stringify(out.records);
    ok(!json.includes('EXAMPLEONLY'), 'key material never in records/raw/search');
    ok(home.raw.some((r) => r.file && /hidden/.test(r.text)), 'raw XML has key replaced');
    ok(one('wifi_network', 'ExampleLibrary') && !one('wifi_network', 'ExampleLibrary').hasSecret, 'open network, no secret');
    ok(one('wifi_network', 'ExampleCafe') && one('wifi_network', 'ExampleCafe').cat === 'wireless' && one('wifi_network', 'ExampleCafe').cols.last, 'NetworkList-only wireless');
    ok(one('wifi_network', 'Network 2') && one('wifi_network', 'Network 2').cat === 'other', 'wired network as other');

    // stable ids
    const out2 = await A.readArtifacts(fakeSrc({ 1: { files: {}, dirs: [] }, 3: { files: w.files, dirs: w.dirs } }), { imageId: 'img_example', imageName: 'EX-0000.E01' });
    const ids1 = out.records.map((r) => r.rid).sort().join(), ids2 = out2.records.map((r) => r.rid).sort().join();
    ok(ids1 === ids2, 'record ids stable across re-parse');
    ok(new Set(out.records.map((r) => r.rid)).size === out.records.length, 'record ids unique');
    const out3 = await A.readArtifacts(fakeSrc({ 3: { files: w.files, dirs: w.dirs } }), { imageId: 'img_other' });
    ok(!out3.records.some((r) => ids1.includes(r.rid)), 'ids differ per image');

    // dirty hive
    const wd = exampleWindows({ dirty: true });
    const od = await A.readArtifacts(fakeSrc({ 3: { files: wd.files, dirs: wd.dirs } }), { imageId: 'x' });
    const dcn = od.records.find((r) => r.title === 'Computer name');
    ok(dcn.prov.dirty && dcn.notes.includes(A.DIRTY_NOTE), 'dirty hive noted on records');
    ok(od.sources.find((s) => s.name === 'SYSTEM').dirty, 'dirty in source log');

    // missing pieces → honest states
    const partial = Object.assign({}, w.files);
    delete partial['\\Windows\\System32\\config\\SAM'];
    delete partial['\\Windows\\INF\\setupapi.dev.log'];
    const op = await A.readArtifacts(fakeSrc({ 3: { files: partial, dirs: w.dirs } }), { imageId: 'x' });
    ok(op.sources.some((s) => s.name === 'SAM' && s.status === 'not_found' && /Not found at \\Windows\\System32\\config\\SAM/.test(s.reason)), 'SAM not found logged');
    ok(op.sources.some((s) => s.name === 'setupapi.dev.log' && s.status === 'not_found'), 'setupapi not found logged');
    const pst = op.records.find((r) => r.title === 'Example Brand USB 3.0 64GB');
    ok(pst.cols.first.ms === X.T.firstInstall && /0065/.test(pst.fields.find((f) => f.label === 'First connected').src), 'first connected falls back to 0065 (UTC)');
    ok(op.records.some((r) => r.kind === 'os_account' && /SAM not read/.test(r.cols.type)), 'profiles still listed when SAM missing');

    const onlyWin = await A.readArtifacts(fakeSrc({ 3: { files: { '\\Windows\\System32\\notepad.exe': Buffer.from('MZ') } } }), { imageId: 'x' });
    for (const k of A.KINDS) ok(onlyWin.kinds[k].state === 'not_found' && onlyWin.kinds[k].count === 0 && /Not found/.test(onlyWin.kinds[k].reason), 'not found state ' + k, onlyWin.kinds[k]);
    const noWin = await A.readArtifacts(fakeSrc({ 1: { files: { '\\DCIM\\x.jpg': Buffer.from('x') } } }), { imageId: 'x' });
    ok(noWin.windows.length === 0 && noWin.records.length === 0 && noWin.kinds.usb_device.state === 'no_windows', 'no Windows → no_windows');

    // damaged hive → error state, others still read
    const dam = Object.assign({}, w.files, { '\\Windows\\System32\\config\\SYSTEM': Buffer.from('not a hive at all'.repeat(400)) });
    const odm = await A.readArtifacts(fakeSrc({ 3: { files: dam, dirs: w.dirs } }), { imageId: 'x' });
    ok(odm.sources.find((s) => s.name === 'SYSTEM').status === 'error' && /regf/.test(odm.sources.find((s) => s.name === 'SYSTEM').reason), 'damaged SYSTEM → error with reason');
    ok(odm.kinds.usb_device.state === 'error' && /SYSTEM: .*regf/.test(odm.kinds.usb_device.reason), 'usb kind → error when SYSTEM is damaged', odm.kinds.usb_device);
    ok(odm.kinds.installed_program.problems.length === 0 && odm.kinds.system_info.state === 'read' && /SYSTEM could not be read/.test(odm.kinds.system_info.problems[0]), 'problems listed per kind', odm.kinds.system_info);
    ok(odm.records.some((r) => r.kind === 'installed_program'), 'other hives still read');

    // deleted hive entry
    const del = await A.readArtifacts(fakeSrc({ 3: { files: w.files, dirs: w.dirs, deleted: new Set(['\\Windows\\System32\\config\\SOFTWARE']) } }), { imageId: 'x' });
    ok(del.records.find((r) => r.title === 'Product name').prov.fileDeleted === true, 'deleted hive → fileDeleted');

    // cancel
    let n = 0, threw = null;
    try { await A.readArtifacts(fakeSrc({ 3: { files: w.files, dirs: w.dirs } }), { shouldCancel: () => ++n > 2 }); } catch (e) { threw = e; }
    ok(threw && threw.code === 'CANCELLED', 'cancel');

    // helpers
    const sp = A.parseSetupapi('>>>  [Device Install (Hardware initiated) - USBSTOR\\A\\B]\n>>>  Section start 2020/01/02 03:04:05.678\n>>>  [Device Install (Hardware initiated) - USBSTOR\\A\\B]\n>>>  Section start 2021/01/02 03:04:05.678\n>>>  [Device Install - X]\nnot a start line');
    ok(sp.size === 1 && sp.get('usbstor\\a\\b').raw === '2020/01/02 03:04:05.678', 'setupapi first section kept', [...sp.values()]);
    ok(A.profileRel('C:\\Users\\A') === '\\Users\\A' && A.profileRel('%SystemDrive%\\Users\\B') === '\\Users\\B' && A.profileRel('%systemroot%\\x') === null, 'profileRel');
    const wx = A.parseWlanXml('<WLANProfile><name>A&amp;B</name><SSIDConfig><SSID><hex>4126</hex></SSID></SSIDConfig></WLANProfile>');
    ok(wx.name === 'A&B' && wx.ssid === 'A&' && wx.keyMaterial === null, 'WLAN xml unescape + ssid from hex', wx);

    console.log(`artifacts: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('CRASH', e && e.stack); process.exit(1); });
