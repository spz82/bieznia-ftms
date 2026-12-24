const C = require('./core.js');
const assert = require('assert');
// komendy zgodne z logiem z 23.12.2026
assert.strictEqual(C.hex(C.cmdSpeed(5.0)), '02 f4 01');
assert.strictEqual(C.hex(C.cmdIncline(2)), '03 14 00');
assert.strictEqual(C.hex(C.cmdIncline(9)), '03 5a 00');
assert.strictEqual(C.hex(C.cmdSpeed(9.5)), '02 b6 03');
assert.strictEqual(C.hex(C.cmdStop()), '08 01');
assert.strictEqual(C.hex(C.cmdStart()), '07');
assert.strictEqual(C.hex(C.cmdRequestControl()), '00');
assert.deepStrictEqual(C.parseControlResponse([0x80, 0x02, 0x01]).ok, true);
assert.strictEqual(C.parseControlResponse([0x80, 0x03, 0x05]).text, 'niedozwolone');
// program
const p = C.parseProgram(`name: Test
# komentarz
warmup 10:00 10,0 1.0
repeat 6
  up 5:00 9.5 9.0
  rec 2:00 10.0 1.0
end
cooldown 10:00 10.0 1.0`);
assert.deepStrictEqual(p.errors, []);
assert.strictEqual(p.steps.length, 14);
assert.strictEqual(p.total, 600 + 6 * 420 + 600);
assert.strictEqual(p.name, 'Test');
assert.strictEqual(p.steps[1].speed, 9.5);
assert.strictEqual(p.steps[1].round, 1); assert.strictEqual(p.steps[12].round, 6);
assert.deepStrictEqual(C.validateProgram(p), []);
assert.strictEqual(C.validateProgram(p, { maxIncline: 8 }).length, 6);
// stepAt
assert.strictEqual(C.stepAt(p, 0).step.label, 'warmup');
assert.strictEqual(C.stepAt(p, 599).remaining, 1);
assert.strictEqual(C.stepAt(p, 600).step.label, 'up');
assert.strictEqual(C.stepAt(p, 900).step.label, 'rec');
assert.strictEqual(C.stepAt(p, p.total - 1).step.label, 'cooldown');
assert.strictEqual(C.stepAt(p, p.total).done, true);
// błędy
assert(C.parseProgram('foo bar').errors.length);
assert(C.parseProgram('repeat 3\nup 1:00 9 9').errors.length);
assert(C.parseProgram('end').errors.length);
assert(C.parseProgram('up 0:00 9 9').errors.length);
assert.strictEqual(C.validateProgram(C.parseProgram('x 1:00 16 5')).length, 1);
assert.strictEqual(C.validateProgram(C.parseProgram('x 1:00 9 14')).length, 1);
// Treadmill data: flagi 0x000C = bit2 (dystans) + bit3 (nachylenie), bit0=0 -> jest prędkość
// prędkość 9.50 km/h (950 = 0x03B6), dystans 1234 m (0x0004D2), nachylenie 9.0% (90), ramp 5.1 stopnia (51)
const d = Uint8Array.from([0x0c, 0x00, 0xb6, 0x03, 0xd2, 0x04, 0x00, 0x5a, 0x00, 0x33, 0x00]);
const r = C.parseTreadmillData(d);
assert.deepStrictEqual([r.speed, r.distance, r.incline], [9.5, 1234, 9]);
// ujemne nachylenie (-1.5%) i HR + elapsed: flagi bit3 + bit8 + bit10 = 0x0508
const d2 = Uint8Array.from([0x08, 0x05, 0xb6, 0x03, 0xf1, 0xff, 0x00, 0x00, 0x96, 0x2c, 0x01]);
const r2 = C.parseTreadmillData(d2);
// UWAGA: bit0 = 0 => prędkość obecna (0x03b6); potem nachylenie -15 => -1.5; ramp 0; HR 150; elapsed 300
assert.deepStrictEqual([r2.speed, r2.incline, r2.hr, r2.elapsed], [9.5, -1.5, 150, 300]);
assert.strictEqual(C.fmtTime(125), '2:05');
assert.strictEqual(C.kmhToPace(9.5), '6:19');
// biblioteka programów
assert.strictEqual(C.dateFromName('2026-12-28-rozruch.txt'), '2026-12-28');
assert.strictEqual(C.dateFromName('rozruch.txt'), null);
const lib = [{ id: 'a', date: '2026-12-24' }, { id: 'b', date: '2026-12-28' }, { id: 'c', date: '2027-01-01' }, { id: 'n', date: null }];
assert.strictEqual(C.pickProgram(lib, '2026-12-28').id, 'b');
assert.strictEqual(C.pickProgram(lib, '2026-12-29').id, 'c');
assert.strictEqual(C.pickProgram(lib, '2027-02-01').id, 'c');
assert.strictEqual(C.pickProgram([{ id: 'n', date: null }], '2026-12-28').id, 'n');
assert.strictEqual(C.pickProgram([], '2026-12-28'), null);
assert.strictEqual(C.localYmd(new Date(2027, 0, 5)), '2027-01-05');
console.log('OK: wszystkie testy przeszły');
