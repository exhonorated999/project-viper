/**
 * Test helper — a synthetic Windows system volume's artifact files (EXAMPLE DATA ONLY).
 *   const w = exampleWindows({ dirty: false })
 *   w.files  { '\\Windows\\System32\\config\\SYSTEM': Buffer, ... }
 *   w.dirs   ['\\Users\\ExampleUser', ...]        (extra empty folders)
 *   w.expect a few values the tests check
 * All names, serials, SIDs, GUIDs and times are made up.
 */
'use strict';
const { buildHive, ft } = require('./_hive');

const PROPS = '{83da6326-97a6-4088-9453-a1923f573b29}';
const T = {
    shutdown: Date.UTC(2025, 11, 4, 5, 41, 0),
    install: Date.UTC(2025, 7, 14, 21, 22, 0),
    firstInstall: Date.UTC(2025, 7, 14, 21, 22, 5),
    lastArrival: Date.UTC(2025, 11, 4, 5, 40, 12),
    lastRemoval: Date.UTC(2025, 11, 4, 6, 1, 0),
    lastLogon: Date.UTC(2025, 11, 3, 23, 0, 0),
    pwdSet: Date.UTC(2024, 0, 2, 3, 4, 5),
    installTime: Date.UTC(2024, 0, 1, 12, 0, 0),
    uaLast: Date.UTC(2025, 11, 3, 22, 15, 0),
    uaXp: Date.UTC(2025, 10, 1, 10, 0, 0),
    uaKey: Date.UTC(2025, 11, 3, 22, 16, 0),
    rdKey: Date.UTC(2025, 11, 3, 22, 30, 0),
    rdDocx: Date.UTC(2025, 11, 2, 18, 0, 0),
    rdTxt: Date.UTC(2025, 10, 30, 9, 0, 0),
    recycled1: Date.UTC(2025, 11, 4, 5, 30, 0),
    recycled2: Date.UTC(2025, 10, 20, 12, 0, 0),
    recycled3: Date.UTC(2025, 11, 1, 8, 0, 0),
};
const ftBuf = (ms) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(ft(ms)); return b; };
const u16 = (s) => Buffer.from(s, 'utf16le');
function sysTime(y, mo, d, h, mi, s) {
    const b = Buffer.alloc(16);
    [y, mo, 0, d, h, mi, s, 0].forEach((v, i) => b.writeUInt16LE(v, i * 2));
    return b;
}
const props = (codes) => {
    const keys = {};
    for (const [code, ms] of Object.entries(codes)) keys['00' + code] = { values: [['', 0x10, ftBuf(ms)]] };
    return { keys: { Properties: { keys: { [PROPS]: { keys } } } } };
};
function samFBuf(o) {
    const b = Buffer.alloc(80);
    b.writeUInt16LE(3, 0);
    if (o.lastLogon) b.writeBigUInt64LE(ft(o.lastLogon), 8);
    if (o.pwdSet) b.writeBigUInt64LE(ft(o.pwdSet), 24);
    b.writeBigUInt64LE(0x7FFFFFFFFFFFFFFFn, 32);
    b.writeUInt32LE(o.rid, 48);
    b.writeUInt16LE(o.acb, 56);
    b.writeUInt16LE(o.failed || 0, 64);
    b.writeUInt16LE(o.logons || 0, 66);
    return b;
}
function samVBuf(name, full) {
    const head = Buffer.alloc(0xCC);
    const n = u16(name), f = u16(full || '');
    head.writeUInt32LE(0, 0x0C); head.writeUInt32LE(n.length, 0x10);
    head.writeUInt32LE(n.length, 0x18); head.writeUInt32LE(f.length, 0x1C);
    return Buffer.concat([head, n, f]);
}

// ── Phase 4B activity artifacts (EXAMPLE DATA ONLY) ──
const rot13 = (s) => s.replace(/[a-z]/gi, (c) => { const b = c <= 'Z' ? 65 : 97; return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b); });
/** UserAssist value data, Windows 7+ layout (72 bytes). */
function uaData(run, focus, focusMs, lastMs) {
    const b = Buffer.alloc(72);
    b.writeUInt32LE(run, 4); b.writeUInt32LE(focus, 8); b.writeUInt32LE(focusMs, 12);
    b.writeUInt32LE(0xFFFFFFFF, 16);
    if (lastMs) b.writeBigUInt64LE(ft(lastMs), 60);
    return b;
}
/** UserAssist value data, XP / Vista layout (16 bytes). */
function uaDataXp(session, run, lastMs) {
    const b = Buffer.alloc(16);
    b.writeUInt32LE(session, 0); b.writeUInt32LE(run, 4); b.writeBigUInt64LE(ft(lastMs), 8);
    return b;
}
/** A file-entry shell item (type 0x32) with a 0xBEEF0004 v9 extension block holding the long name. */
function fileItem(shortName, longName) {
    const head = Buffer.alloc(14);
    head[2] = 0x32;
    head.writeUInt16LE(0x20, 12);
    let sb = Buffer.from(shortName + '\0', 'latin1');
    if ((14 + sb.length) % 2) sb = Buffer.concat([sb, Buffer.alloc(1)]);
    const long = u16(longName + '\0');
    const ext = Buffer.alloc(46);
    ext.writeUInt16LE(46 + long.length + 2, 0);
    ext.writeUInt16LE(9, 2);
    ext.writeUInt32LE(0xBEEF0004, 4);
    const tail = Buffer.alloc(2);
    tail.writeUInt16LE(14, 0);
    const item = Buffer.concat([head, sb, ext, long, tail]);
    item.writeUInt16LE(item.length, 0);
    return item;
}
/** A RecentDocs numbered value: UTF-16 name, then one shell item, then the list end. */
const rdValue = (name, lnk, short) => Buffer.concat([u16(name + '\0'), fileItem(short, lnk), Buffer.alloc(2)]);
function mruEx(list) {
    const b = Buffer.alloc((list.length + 1) * 4);
    list.forEach((v, i) => b.writeUInt32LE(v, i * 4));
    b.writeUInt32LE(0xFFFFFFFF, list.length * 4);
    return b;
}
/** Recycle Bin $I records. */
function recycleI2(path, size, ms) {
    const p = u16(path + '\0');
    const b = Buffer.alloc(28 + p.length);
    b.writeBigUInt64LE(2n, 0); b.writeBigUInt64LE(BigInt(size), 8); b.writeBigUInt64LE(ft(ms), 16);
    b.writeUInt32LE(path.length + 1, 24);
    p.copy(b, 28);
    return b;
}
function recycleI1(path, size, ms) {
    const b = Buffer.alloc(544);
    b.writeBigUInt64LE(1n, 0); b.writeBigUInt64LE(BigInt(size), 8); b.writeBigUInt64LE(ft(ms), 16);
    u16(path).copy(b, 24);
    return b;
}
const UA_EXE = '{CEBFF5CD-ACE2-4F4F-9178-9926F41749EA}';
const UA_LNK = '{F4E57C4B-2036-45F0-A9AB-443BCFE33D9F}';
const UA = {
    app: '{6D809377-6AF0-444B-8957-A3773F02200E}\\Example Co\\ExampleApp.exe',
    setup: 'C:\\Users\\ExampleUser\\Downloads\\example-setup.exe',
    xp: 'C:\\Users\\Public\\Desktop\\Example Tool.lnk',
};
const RD = {
    report: rdValue('Example Report.docx', 'Example Report.lnk', 'EXAMPL~1.LNK'),
    notes: rdValue('example-notes.txt', 'example-notes.lnk', 'EXAMPL~2.LNK'),
    folder: rdValue('Example Folder', 'Example Folder.lnk', 'EXAMPL~3.LNK'),
    old: rdValue('old-example.txt', 'old-example.lnk', 'OLD-EX~1.LNK'),
};
const RB = '\\$Recycle.Bin\\S-1-5-21-1111-2222-3333-1001';
const RB_PATHS = {
    report: 'C:\\Users\\ExampleUser\\Documents\\Example Report.docx',
    notes: 'C:\\Users\\ExampleUser\\Desktop\\example-notes.txt',
    photo: 'C:\\Users\\ExampleUser\\Pictures\\example-photo.jpg',
};
// Shortcut files (EXAMPLE DATA ONLY). 0x1234ABCD is also the serial of the FAT test disk (_windows-disk.js).
const LNK_HOME = '\\Users\\ExampleUser';
const LNK_RECENT = LNK_HOME + '\\AppData\\Roaming\\Microsoft\\Windows\\Recent';
const LNK_SERIAL = 0x1234ABCD;
const LNK_T = { c: Date.UTC(2025, 9, 1, 8, 0, 0), m: Date.UTC(2025, 11, 2, 17, 58, 0), a: Date.UTC(2025, 11, 2, 18, 0, 0) };
const LNK = {
    report: LNK_RECENT + '\\Example Report.lnk',
    notes: LNK_RECENT + '\\example-notes.lnk',
    folder: LNK_RECENT + '\\Example Folder.lnk',
    damaged: LNK_RECENT + '\\damaged.lnk',
    share: LNK_HOME + '\\Desktop\\Example Share.lnk',
    app: LNK_HOME + '\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Example Co\\ExampleApp.lnk',
};
function exampleLnks() {
    const B = require('./_lnk');
    return {
        [LNK.report]: B.buildLnk({
            created: LNK_T.c, modified: LNK_T.m, accessed: LNK_T.a, size: 18432,
            idList: [B.rootItem(B.MY_PC), B.volumeItem('C:\\'), fileItem('Users', 'Users'), fileItem('EXAMPL~1', 'ExampleUser'), fileItem('DOCUME~1', 'Documents'), fileItem('EXAMPL~1.DOC', 'Example Report.docx')],
            linkInfo: { localBasePath: RB_PATHS.report, serial: LNK_SERIAL, label: 'OS', driveType: 3, unicode: true },
            workingDir: 'C:\\Users\\ExampleUser\\Documents',
            tracker: { machineId: 'win-example01', volumeId: 'e0000000-0000-4000-8000-0000000000e1', fileId: 'e0000000-0000-4000-8000-0000000000f1' },
        }),
        [LNK.notes]: B.buildLnk({ unicode: false, modified: LNK_T.m, linkInfo: { localBasePath: RB_PATHS.notes, serial: LNK_SERIAL, label: 'OS' } }),
        [LNK.folder]: B.buildLnk({ attrs: 0x10, linkInfo: { localBasePath: 'E:\\', commonPathSuffix: 'Example Folder', serial: 0xBEEF0001, driveType: 2, label: 'EXUSB' } }),
        [LNK.damaged]: Buffer.from('this is not a shortcut file; example only; long enough to pass the size test.'),
        [LNK.share]: B.buildLnk({ linkInfo: { net: { netName: '\\\\EXAMPLESRV\\share', deviceName: 'Z:' }, commonPathSuffix: 'plan.txt' } }),
        [LNK.app]: B.buildLnk({ idList: [B.rootItem(B.MY_PC), B.volumeItem('C:\\'), fileItem('PROGRA~1', 'Program Files'), fileItem('EXAMPL~1', 'Example Co'), fileItem('EXAMPL~1.EXE', 'ExampleApp.exe')] }),
        [RB_PATHS.report.slice(2)]: Buffer.from('PK example only'),
    };
}
// Jump lists (EXAMPLE DATA ONLY; the AppIDs are made up).
const JL_APP = 'a1b2c3d4e5f60718';
const JL_T = { report: Date.UTC(2025, 11, 3, 10, 0, 0), photo: Date.UTC(2025, 11, 1, 16, 30, 0) };
const JL = {
    auto: LNK_RECENT + '\\AutomaticDestinations\\' + JL_APP + '.automaticDestinations-ms',
    custom: LNK_RECENT + '\\CustomDestinations\\' + JL_APP + '.customDestinations-ms',
    bad: LNK_RECENT + '\\AutomaticDestinations\\0000000000000bad.automaticDestinations-ms',
};
function exampleJumpLists(o) {
    const B = require('./_lnk');
    const JB = require('./_jumplist');
    const li = (p) => ({ localBasePath: p, serial: LNK_SERIAL, label: 'OS', driveType: 3, unicode: true });
    const extra = Buffer.alloc(40, 0xAA); extra.writeUInt32LE(1, 0);
    const out = {
        // version 6 DestList: entry 2 (report, pinned, extra data after the path), entry 1 (photo, zero time); stream 5 has no entry
        [JL.auto]: JB.buildAutomatic({
            version: 6,
            entries: [
                { entryNumber: 2, path: RB_PATHS.report, lastUsed: JL_T.report, pin: 0, count: 4, host: 'win-example01', volumeId: 'e0000000-0000-4000-8000-0000000000e1', fileId: 'e0000000-0000-4000-8000-0000000000f1', extra },
                { entryNumber: 1, path: RB_PATHS.photo, lastUsed: JL_T.photo, count: 1, host: 'win-example01' },
            ],
            streams: {
                1: B.buildLnk({ linkInfo: li(RB_PATHS.photo) }),
                2: B.buildLnk({ modified: LNK_T.m, size: 18432, linkInfo: li(RB_PATHS.report) }),
                5: B.buildLnk({ linkInfo: li('C:\\Users\\ExampleUser\\Downloads\\example-download.zip') }),
                DestListPropertyStore: Buffer.from('example property store'),
            },
        }),
        [JL.custom]: JB.buildCustom([[B.buildLnk({ linkInfo: li(RB_PATHS.notes) }), B.buildLnk({ linkInfo: { net: { netName: '\\\\EXAMPLESRV\\share', deviceName: 'Z:' }, commonPathSuffix: 'plan.txt' } })]]),
    };
    if (o && o.badJl) out[JL.bad] = Buffer.from('this is not a compound file; example only. '.repeat(20));
    return out;
}

const SERIAL = 'EX0001A9F2&0';
const USBSTOR_DEV = 'Disk&Ven_ExampleBrand&Prod_USB3.0&Rev_1.00';
const VOL_GUID = '{e0000000-0000-4000-8000-000000000001}';

// Prefetch (\Windows\Prefetch): a Windows 10 compressed file and a Windows 7 one. Volume serial = LNK_SERIAL.
const PF_DIR = '\\Windows\\Prefetch';
const PF = { app: PF_DIR + '\\EXAMPLEAPP.EXE-1A2B3C4D.pf', setup: PF_DIR + '\\EXAMPLESETUP.EXE-0BADF00D.pf' };
const PF_T = { app: [Date.UTC(2026, 0, 5, 14, 30, 0), Date.UTC(2026, 0, 4, 9, 0, 0), Date.UTC(2026, 0, 2, 8, 15, 0)], setup: Date.UTC(2025, 10, 20, 16, 45, 0), vol: Date.UTC(2025, 5, 1, 12, 0, 0) };
const PF_VOL = '\\VOLUME{01d00000a1b2c3d4-1234abcd}';
const PF_APP_PATH = PF_VOL + '\\PROGRAM FILES\\EXAMPLEAPP\\EXAMPLEAPP.EXE';
function examplePrefetch() {
    const P = require('./_prefetch');
    return {
        [PF.app]: P.buildPf({
            version: 30, variant: 2, compress: true, exe: 'EXAMPLEAPP.EXE', hash: 0x1A2B3C4D, runCount: 3, runs: PF_T.app,
            files: [
                { name: PF_VOL + '\\WINDOWS\\SYSTEM32\\NTDLL.DLL', ref: { entry: 1234, seq: 3 }, flags: 0x200 },
                { name: PF_APP_PATH, ref: { entry: 70001, seq: 2 }, flags: 0x200 },
                { name: PF_VOL + '\\USERS\\EXAMPLEUSER\\DOCUMENTS\\EXAMPLE REPORT.DOCX', ref: null, flags: 0x2 },
            ],
            volumes: [{ path: PF_VOL, created: PF_T.vol, serial: LNK_SERIAL, dirs: [PF_VOL + '\\PROGRAM FILES', PF_VOL + '\\PROGRAM FILES\\EXAMPLEAPP', PF_VOL + '\\WINDOWS\\SYSTEM32'] }],
        }),
        [PF.setup]: P.buildPf({
            version: 23, exe: 'EXAMPLESETUP.EXE', hash: 0x0BADF00D, runCount: 1, runs: [PF_T.setup],
            files: [{ name: '\\DEVICE\\HARDDISKVOLUME2\\USERS\\EXAMPLEUSER\\DOWNLOADS\\EXAMPLESETUP.EXE', ref: { entry: 80002, seq: 1 }, flags: 0x200 }],
            volumes: [{ path: '\\DEVICE\\HARDDISKVOLUME2', created: PF_T.vol, serial: LNK_SERIAL, dirs: [] }],
        }),
    };
}

function exampleWindows(opt) {
    const o = opt || {};
    const mountData = u16(`_??_USBSTOR#${USBSTOR_DEV}#${SERIAL}#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}`);
    const SYSTEM = buildHive({
        keys: {
            Select: { values: [['Current', 4, 1], ['Default', 4, 1]] },
            MountedDevices: {
                values: [
                    ['\\DosDevices\\E:', 3, mountData],
                    ['\\??\\Volume' + VOL_GUID, 3, mountData],
                    ['\\DosDevices\\C:', 3, Buffer.from('0102030400001000000000', 'hex').subarray(0, 12)],
                ],
            },
            ControlSet001: {
                keys: {
                    Control: {
                        keys: {
                            ComputerName: { keys: { ComputerName: { values: [['ComputerName', 1, 'WIN-EXAMPLE01']] } } },
                            TimeZoneInformation: { values: [['TimeZoneKeyName', 1, 'Example Standard Time'], ['Bias', 4, 480], ['ActiveTimeBias', 4, 480]] },
                            Windows: { values: [['ShutdownTime', 3, ftBuf(T.shutdown)]] },
                            'Session Manager': { keys: { 'Memory Management': { keys: { PrefetchParameters: { values: [['EnablePrefetcher', 4, 3]] } } } } },
                        },
                    },
                    Enum: {
                        keys: {
                            USBSTOR: {
                                keys: {
                                    [USBSTOR_DEV]: {
                                        keys: {
                                            [SERIAL]: Object.assign({ values: [['FriendlyName', 1, 'Example Brand USB 3.0 64GB'], ['ContainerID', 1, '{ex00c0de-0000-0000-0000-000000000001}'], ['Service', 1, 'disk']] },
                                                props({ 64: T.install, 65: T.firstInstall, 66: T.lastArrival, 67: T.lastRemoval })),
                                        },
                                    },
                                    'Disk&Ven_Generic&Prod_Card_Reader&Rev_1.0': {
                                        keys: { '9&2B1C3D4E&0&000000&0': { values: [['FriendlyName', 1, 'Generic Card Reader USB Device']] } },
                                    },
                                },
                            },
                            USB: {
                                keys: {
                                    'VID_0E0F&PID_0001': { keys: { EX0001A9F2: { values: [['ContainerID', 1, '{ex00c0de-0000-0000-0000-000000000001}'], ['Service', 1, 'USBSTOR']] } } },
                                    'VID_0E0F&PID_0002': { keys: { 'EX-PHONE-07': Object.assign({ values: [['FriendlyName', 1, 'Example Phone'], ['Service', 1, 'WUDFWpdMtp']] }, props({ 66: T.lastArrival })) } },
                                    ROOT_HUB30: { keys: { '4&1&0': { values: [['Service', 1, 'USBHUB3']] } } },
                                    'VID_0E0F&PID_0003&MI_00': { keys: { '6&1&0': {} } },
                                    'VID_0E0F&PID_0004': { keys: { 'EXHUB1': { values: [['Service', 1, 'usbhub']] } } },
                                    'VID_0E0F&PID_0005': { keys: { 'EXMOUSE1': { values: [['DeviceDesc', 1, '@input.inf,%hid.devicedesc%;Example USB Input Device'], ['Service', 1, 'HidUsb']] } } },
                                },
                            },
                        },
                    },
                },
            },
        },
    }, { dirty: !!o.dirty, fileName: '\\??\\C:\\Windows\\System32\\config\\SYSTEM' }).buf;

    const nlProfile1 = '{EX000000-0000-0000-0000-0000000000A1}';
    const SOFTWARE = buildHive({
        keys: {
            Microsoft: {
                keys: {
                    'Windows NT': {
                        keys: {
                            CurrentVersion: {
                                values: [['ProductName', 1, 'Windows 10 Pro'], ['EditionID', 1, 'Professional'], ['DisplayVersion', 1, '23H2'],
                                    ['CurrentBuild', 1, '22631'], ['CurrentBuildNumber', 1, '22631'], ['UBR', 4, 2861],
                                    ['RegisteredOwner', 1, 'Example Owner'], ['RegisteredOrganization', 1, ''],
                                    ['InstallDate', 4, Math.floor(T.installTime / 1000)], ['InstallTime', 11, ft(T.installTime)], ['SystemRoot', 1, 'C:\\WINDOWS']],
                                keys: {
                                    ProfileList: {
                                        keys: {
                                            'S-1-5-18': { values: [['ProfileImagePath', 2, '%systemroot%\\system32\\config\\systemprofile']] },
                                            'S-1-5-21-1111-2222-3333-1001': { values: [['ProfileImagePath', 2, 'C:\\Users\\ExampleUser'], ['LocalProfileLoadTimeLow', 4, 1], ['LocalProfileLoadTimeHigh', 4, 0x01DC0000]] },
                                            'S-1-5-21-7777-8888-9999-1105': { values: [['ProfileImagePath', 2, 'C:\\Users\\example.domain']] },
                                        },
                                    },
                                    NetworkList: {
                                        keys: {
                                            Profiles: {
                                                keys: {
                                                    [nlProfile1]: { values: [['ProfileName', 1, 'ExampleHomeWiFi'], ['Description', 1, 'ExampleHomeWiFi'], ['NameType', 4, 0x47], ['DateCreated', 3, sysTime(2025, 3, 1, 18, 30, 0)], ['DateLastConnected', 3, sysTime(2025, 12, 3, 21, 40, 0)]] },
                                                    '{EX000000-0000-0000-0000-0000000000A2}': { values: [['ProfileName', 1, 'Network 2'], ['NameType', 4, 0x06], ['DateCreated', 3, sysTime(2025, 1, 5, 9, 0, 0)]] },
                                                    '{EX000000-0000-0000-0000-0000000000A3}': { values: [['ProfileName', 1, 'ExampleCafe'], ['NameType', 4, 0x47], ['DateLastConnected', 3, sysTime(2025, 6, 7, 8, 9, 10)]] },
                                                },
                                            },
                                            Signatures: { keys: { Unmanaged: { keys: { EXSIG1: { values: [['ProfileGuid', 1, nlProfile1], ['DefaultGatewayMac', 3, Buffer.from('0200005E0001', 'hex')], ['DnsSuffix', 1, 'example.lan']] } } } } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                    Windows: {
                        keys: {
                            CurrentVersion: {
                                keys: {
                                    Uninstall: {
                                        keys: {
                                            '{EX000000-0000-0000-0000-0000000000B1}': { values: [['DisplayName', 1, 'Example Editor'], ['DisplayVersion', 1, '1.2.3'], ['Publisher', 1, 'Example Software Co'], ['InstallDate', 1, '20240102'], ['EstimatedSize', 4, 2048]] },
                                            KB0000001: { values: [['ParentKeyName', 1, 'OperatingSystem']] },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            WOW6432Node: { keys: { Microsoft: { keys: { Windows: { keys: { CurrentVersion: { keys: { Uninstall: { keys: { ExampleTool32: { values: [['DisplayName', 1, 'Example 32-bit Tool'], ['DisplayVersion', 1, '0.9']] } } } } } } } } } } },
        },
    }, { dirty: false }).buf;

    const SAM = buildHive({
        keys: {
            SAM: {
                keys: {
                    Domains: {
                        keys: {
                            Account: {
                                values: [['V', 3, (() => { const b = Buffer.alloc(64); b.writeUInt32LE(1111, 52); b.writeUInt32LE(2222, 56); b.writeUInt32LE(3333, 60); return b; })()]],
                                keys: {
                                    Users: {
                                        keys: {
                                            '000001F4': { values: [['F', 3, samFBuf({ rid: 500, acb: 0x0211 })], ['V', 3, samVBuf('Administrator')]] },
                                            '000003E9': { values: [['F', 3, samFBuf({ rid: 1001, acb: 0x0210, lastLogon: T.lastLogon, pwdSet: T.pwdSet, logons: 42, failed: 1 })], ['V', 3, samVBuf('ExampleUser', 'Example User')], ['InternetUserName', 3, u16('example.user@example.com')]] },
                                            Names: { keys: { Administrator: { values: [['', 0x1F4, Buffer.alloc(0)]] }, ExampleUser: { values: [['', 0x3E9, Buffer.alloc(0)]] } } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    }).buf;

    const NTUSER = buildHive({
        keys: {
            Software: {
                keys: {
                    Microsoft: {
                        keys: {
                            Windows: {
                                keys: {
                                    CurrentVersion: {
                                        keys: {
                                            Explorer: {
                                                keys: {
                                                    MountPoints2: { keys: { [VOL_GUID]: { time: Date.UTC(2025, 11, 4, 5, 40, 30) }, '##ExampleServer#share': {} } },
                                                    UserAssist: {
                                                        keys: {
                                                            [UA_EXE]: { keys: { Count: { time: T.uaKey, values: [
                                                                [rot13('UEME_CTLSESSION'), 3, Buffer.alloc(1612)],
                                                                [rot13(UA.app), 3, uaData(7, 3, 125000, T.uaLast)],
                                                                [rot13(UA.setup), 3, uaData(1, 0, 0, 0)],
                                                            ] } } },
                                                            [UA_LNK]: { keys: { Count: { time: T.uaKey, values: [[rot13(UA.xp), 3, uaDataXp(1, 6, T.uaXp)]] } } },
                                                        },
                                                    },
                                                    RecentDocs: {
                                                        time: T.rdKey,
                                                        values: [['0', 3, RD.report], ['1', 3, RD.notes], ['2', 3, RD.folder], ['MRUListEx', 3, mruEx([1, 0])]],
                                                        keys: {
                                                            '.docx': { time: T.rdDocx, values: [['0', 3, RD.report], ['MRUListEx', 3, mruEx([0])]] },
                                                            '.txt': { time: T.rdTxt, values: [['0', 3, RD.notes], ['1', 3, RD.old], ['MRUListEx', 3, mruEx([1, 0])]] },
                                                        },
                                                    },
                                                },
                                            },
                                            Uninstall: { keys: { ExampleUserApp: { values: [['DisplayName', 1, 'Example User App'], ['Publisher', 1, 'Example Co']] } } },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
    }).buf;

    const setupapi = Buffer.from([
        '[Device Install Log]',
        '     OS Version = 10.0.22631',
        '',
        '>>>  [Device Install (Hardware initiated) - SWD\\WPDBUSENUM\\_??_USBSTOR#Disk&Ven_ExampleBrand&Prod_USB3.0&Rev_1.00#EX0001A9F2&0#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}]',
        '>>>  Section start 2025/08/14 14:22:09.120',
        '<<<  Section end 2025/08/14 14:22:10.000',
        '>>>  [Device Install (Hardware initiated) - USBSTOR\\Disk&Ven_ExampleBrand&Prod_USB3.0&Rev_1.00\\EX0001A9F2&0]',
        '>>>  Section start 2025/08/14 14:22:05.317',
        '     dvi: example line',
        '<<<  Section end 2025/08/14 14:22:06.000',
        '>>>  [Device Install (Hardware initiated) - USB\\VID_0E0F&PID_0002\\EX-PHONE-07]',
        '>>>  Section start 2025/11/02 20:16:00.000',
        '<<<  Section end 2025/11/02 20:16:01.000',
        '',
    ].join('\r\n'), 'utf8');

    const wlan = Buffer.from(`<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
	<name>ExampleHomeWiFi</name>
	<SSIDConfig><SSID><hex>4578616D706C65486F6D6557694669</hex><name>ExampleHomeWiFi</name></SSID></SSIDConfig>
	<connectionType>ESS</connectionType>
	<connectionMode>auto</connectionMode>
	<MSM><security><authEncryption><authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX></authEncryption>
	<sharedKey><keyType>passPhrase</keyType><protected>true</protected><keyMaterial>01000000D08C9DDF0115D1118C7A00C04FC297EB0100EXAMPLEONLY</keyMaterial></sharedKey></security></MSM>
</WLANProfile>`, 'utf8');
    const wlanOpen = Buffer.from(`<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>ExampleLibrary</name>
<SSIDConfig><SSID><hex>4578616D706C654C696272617279</hex></SSID></SSIDConfig><connectionType>ESS</connectionType><connectionMode>manual</connectionMode>
<MSM><security><authEncryption><authentication>open</authentication><encryption>none</encryption></authEncryption></security></MSM></WLANProfile>`, 'utf8');

    const IFACE = '\\ProgramData\\Microsoft\\Wlansvc\\Profiles\\Interfaces\\{EX000000-0000-0000-0000-0000000000C1}';
    return {
        files: Object.assign({
            '\\Windows\\System32\\config\\SYSTEM': SYSTEM,
            '\\Windows\\System32\\config\\SOFTWARE': SOFTWARE,
            '\\Windows\\System32\\config\\SAM': SAM,
            '\\Users\\ExampleUser\\NTUSER.DAT': NTUSER,
            '\\Windows\\INF\\setupapi.dev.log': setupapi,
            [IFACE + '\\{EX000000-0000-0000-0000-0000000000D1}.xml']: wlan,
            [IFACE + '\\{EX000000-0000-0000-0000-0000000000D2}.xml']: wlanOpen,
            [RB + '\\$IEX01AB.docx']: recycleI2(RB_PATHS.report, 18432, T.recycled1),
            [RB + '\\$REX01AB.docx']: Buffer.from('PK example only'),
            [RB + '\\$IEX02CD.txt']: recycleI1(RB_PATHS.notes, 120, T.recycled2),
            [RB + '\\$REX02CD.txt']: Buffer.from('example notes only'),
            [RB + '\\$IEX03EF.jpg']: recycleI2(RB_PATHS.photo, 2048, T.recycled3),
            [RB + '\\$REX04GH.png']: Buffer.from('PNG example only'),
            [RB + '\\desktop.ini']: Buffer.from('[.ShellClassInfo]'),
        }, o.noLnk ? {} : exampleLnks(), o.noLnk || o.noJl ? {} : exampleJumpLists(o), o.noPf ? {} : examplePrefetch()),
        dirs: ['\\Users\\Public', '\\Users\\OldExample', '\\Users\\example.domain'],
        expect: { T, SERIAL, USBSTOR_DEV, VOL_GUID, IFACE, keyMaterial: '01000000D08C9DDF0115D1118C7A00C04FC297EB0100EXAMPLEONLY', UA, UA_EXE, UA_LNK, RB, RB_PATHS, uaStored: rot13(UA.app), LNK, LNK_SERIAL, LNK_T, LNK_RECENT, JL, JL_APP, JL_T, PF, PF_T, PF_VOL, PF_APP_PATH },
    };
}

module.exports = { exampleWindows, exampleLnks, exampleJumpLists, examplePrefetch, ftBuf, sysTime, samFBuf, samVBuf, rot13, uaData, uaDataXp, fileItem, rdValue, mruEx, recycleI1, recycleI2 };
