/**
 * Computer Parser — registry hive reader tests (synthetic hives only).
 *   node modules/computer-parser/__tests__/regf.test.js
 */
'use strict';
const { openHive, RegfError, filetimeFromBig, decodeValue } = require('../regf');
const { buildHive, ft } = require('./_hive');

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
    if (cond) pass++;
    else { fail++; console.log('FAIL', msg, extra !== undefined ? JSON.stringify(extra) : ''); }
}
const throwsCode = (fn, code) => { try { fn(); return false; } catch (e) { return e instanceof RegfError && e.code === code; } };

const T1 = Date.UTC(2023, 4, 6, 7, 8, 9);
const big = Buffer.alloc(40000); for (let i = 0; i < big.length; i++) big[i] = i % 251;
const tree = {
    time: Date.UTC(2024, 0, 2),
    keys: {
        Select: { values: [['Current', 4, 1], ['Default', 4, 1]] },
        ControlSet001: {
            time: T1,
            keys: {
                Control: { keys: { ComputerName: { keys: { ComputerName: { values: [['ComputerName', 1, 'EXAMPLE-PC']] } } } } },
                Enum: { keys: { USBSTOR: { keys: { 'Disk&Ven_Example&Prod_Stick&Rev_1.00': { keys: { 'SER123&0': { values: [['FriendlyName', 1, 'Example Stick USB Device']] } } } } } } },
            },
        },
        Types: {
            className: 'ExampleClass',
            values: [
                ['', 1, 'default text'],
                ['sz', 1, 'héllo wörld'],
                ['expand', 2, '%SystemRoot%\\x'],
                ['multi', 7, ['one', 'two', 'three']],
                ['dword', 4, 0xDEADBEEF],
                ['dwbe', 5, 0x01020304],
                ['qword', 11, 1234567890123n],
                ['qbig', 11, 0xFFFFFFFFFFFFFFF0n],
                ['bin', 3, Buffer.from([1, 2, 3, 4, 5, 6])],
                ['tiny', 3, Buffer.from([9, 8])],
                ['empty', 1, Buffer.alloc(0)],
                ['bigdata', 3, big],
                ['Ünïcode名', 1, 'name not latin1'],
            ],
        },
    },
};
for (let i = 0; i < 30; i++) tree.keys['K' + String(i).padStart(2, '0')] = { values: [['n', 4, i]] };

for (const listType of ['lh', 'li', 'ri']) {
    const { buf } = buildHive(tree, { listType });
    const h = openHive(buf);
    const L = '[' + listType + '] ';
    ok(h.header.checksumOk, L + 'checksum');
    ok(h.header.dirty === false, L + 'clean');
    ok(h.header.minor === 5 && h.header.major === 1, L + 'version');
    ok(h.header.lastWritten.ms === Date.UTC(2024, 0, 3), L + 'header time', h.header.lastWritten);
    ok(/EXAMPLE$/.test(h.header.fileName), L + 'file name', h.header.fileName);
    const r = h.root();
    ok(r.name === 'ROOT' && r.path === '', L + 'root');
    ok(r.subkeys().length === 33, L + 'root subkeys', r.subkeys().length);
    ok(r.subkey('select') && r.subkey('SELECT').get('Current') === 1, L + 'case-insensitive subkey + get');
    const cn = h.key('ControlSet001\\Control\\ComputerName\\ComputerName');
    ok(cn && cn.get('ComputerName') === 'EXAMPLE-PC', L + 'path lookup');
    ok(cn && cn.path === 'ControlSet001\\Control\\ComputerName\\ComputerName', L + 'key path', cn && cn.path);
    ok(h.key('controlset001').lastWritten.ms === T1, L + 'key last written');
    ok(/^0x[0-9A-F]{16}$/.test(h.key('controlset001').lastWritten.raw), L + 'raw FILETIME');
    ok(h.key('ControlSet001\\Nope') === null, L + 'missing key → null');
    const dev = h.key('ControlSet001\\Enum\\USBSTOR').subkeys()[0];
    ok(dev.name === 'Disk&Ven_Example&Prod_Stick&Rev_1.00' && dev.subkeys()[0].name === 'SER123&0', L + 'USBSTOR walk');
    ok(h.key('K29').get('n') === 29 && h.key('K00').get('n') === 0, L + 'many keys');
}

const { buf } = buildHive(tree);
const h = openHive(buf);
const t = h.key('Types');
const v = (n) => t.value(n);
ok(t.values().length === 13, 'value count', t.values().length);
ok(v('').value === 'default text' && v('').name === '', 'default value');
ok(v('sz').value === 'héllo wörld' && v('sz').typeName === 'REG_SZ', 'REG_SZ');
ok(v('expand').value === '%SystemRoot%\\x' && v('expand').typeName === 'REG_EXPAND_SZ', 'REG_EXPAND_SZ (not expanded)');
ok(JSON.stringify(v('multi').value) === '["one","two","three"]', 'REG_MULTI_SZ', v('multi').value);
ok(v('dword').value === 0xDEADBEEF && v('dword').resident, 'REG_DWORD resident');
ok(v('dwbe').value === 0x01020304, 'REG_DWORD_BIG_ENDIAN');
ok(v('qword').value === 1234567890123, 'REG_QWORD number');
ok(v('qbig').value === '18446744073709551600', 'REG_QWORD beyond safe int → string', v('qbig').value);
ok(Buffer.isBuffer(v('bin').value) && v('bin').value.length === 6 && v('bin').value[5] === 6, 'REG_BINARY');
ok(v('tiny').resident && v('tiny').data.length === 2, 'resident 2-byte data');
ok(v('empty').value === '' && v('empty').size === 0, 'empty string');
ok(v('bigdata').data.length === 40000 && v('bigdata').data.equals(big), 'big data (db) segments', v('bigdata').error);
ok(v('Ünïcode名').value === 'name not latin1', 'UTF-16 value name');
ok(t.className() === 'ExampleClass', 'class name');
ok(t.get('missing', 'x') === 'x' && t.get('missing') === null, 'get default');

// Dirty hive
ok(openHive(buildHive(tree, { dirty: true }).buf).header.dirty === true, 'dirty flag');

// Big data with minor 3 (no db records) — stored as a single cell
{
    const h3 = openHive(buildHive({ values: [['b', 3, big]] }, { minor: 3 }).buf);
    ok(h3.root().value('b').data.equals(big), 'minor 3 large value in one cell');
}

// FILETIME helpers
ok(filetimeFromBig(0n).ms === null && filetimeFromBig(0n).raw === '0x0000000000000000', 'zero FILETIME');
ok(filetimeFromBig(ft(T1)).ms === T1 && filetimeFromBig(ft(T1)).iso === new Date(T1).toISOString(), 'FILETIME round trip');
ok(filetimeFromBig(0x7FFFFFFFFFFFFFFFn).ms === null, 'absurd FILETIME → raw only');
ok(JSON.stringify(decodeValue(7, Buffer.from('a\0\0', 'utf16le'))) === '["a"]', 'multi stops at empty string');
ok(JSON.stringify(decodeValue(7, Buffer.from('a\0b', 'utf16le'))) === '["a","b"]', 'multi without terminator');
ok(decodeValue(1, Buffer.from([0x41, 0, 0x42])) === 'A', 'odd-length string');
ok(decodeValue(4, Buffer.from([1])) === null, 'short dword → null');

// Not a hive / damaged
ok(throwsCode(() => openHive(Buffer.alloc(10)), 'too_small'), 'too small');
ok(throwsCode(() => openHive(Buffer.alloc(9000)), 'not_regf'), 'not regf');
ok(throwsCode(() => openHive('x'), 'not_buffer'), 'not buffer');
{
    const b = Buffer.from(buf); b.write('xxxx', 4096, 'latin1');
    ok(throwsCode(() => openHive(b), 'no_hbin'), 'missing hbin');
}
{
    const b = Buffer.from(buf); b.writeUInt32LE(0x7FFFFF00, 36);
    ok(throwsCode(() => openHive(b).root(), 'bad_root'), 'bad root offset');
}
{
    // Truncated hive: keys past the cut are simply missing, no throw
    const b = buf.subarray(0, 4096 + 2048);
    let threw = null, n = -1;
    try { const hh = openHive(b); n = hh.root().subkeys().length; } catch (e) { threw = e; }
    ok(!threw || threw.code === 'bad_root', 'truncated hive does not crash', threw && threw.message);
    ok(n < 33, 'truncated hive yields fewer keys', n);
}
{
    // Cycle: point a child's subkey list at the root's list → loop detected, terminates
    const { buf: b0, offsets } = buildHive({ keys: { A: { keys: { B: {} } } } });
    const b = Buffer.from(b0);
    const rootList = b.readUInt32LE(4096 + offsets[''] + 4 + 28);
    const bAt = 4096 + offsets['A\\B'] + 4;
    b.writeUInt32LE(1, bAt + 20); b.writeUInt32LE(rootList, bAt + 28);
    const hh = openHive(b);
    const bk = hh.key('A\\B');
    const subs = bk.subkeys();
    ok(subs.length === 0 && bk.problems.includes('subkey loop'), 'ancestor cycle detected', bk.problems);
    // Deep walk terminates
    let count = 0;
    const walk = (k, d) => { if (++count > 1000 || d > 50) return; k.subkeys().forEach(s => walk(s, d + 1)); };
    walk(hh.root(), 0);
    ok(count < 10, 'walk terminates', count);
}
{
    // Value pointing outside the file → error noted, other values still readable
    const { buf: b0 } = buildHive({ values: [['a', 1, 'long enough string'], ['b', 4, 5]] });
    const b = Buffer.from(b0);
    const hh0 = openHive(b);
    const va = hh0.root().value('a');
    b.writeUInt32LE(0x7FFFFF00, 4096 + va.offset + 4 + 8);
    const hh = openHive(b);
    ok(hh.root().value('a').error && hh.root().value('a').value === null, 'bad data offset → error', hh.root().value('a'));
    ok(hh.root().get('a') === null && hh.root().get('b') === 5, 'other values intact');
}

console.log(`regf: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
