const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const a = require('../src/attendance');
const pt = require('../src/parttime');

const row = (shift, i = '', o = '', date = (i || o).slice(0, 10)) =>
  ({ emp_id: 'p', working_date: date, shift_name: shift, working_start_time: `${date} ${shift.slice(-5, -3)}:00:00`, clock_in_time: i, clock_out_time: o });

test('簽到簽退跨班別配對，重複打卡只算一次', () => {
  const list = pt.pair([
    row('兼職人員09-18', '2026-11-02 14:00'),
    row('兼職人員18-06', '', '2026-11-02 22:07'),
    row('兼職人員06-18', '2026-11-02 14:00'),
  ]);
  assert.deepStrictEqual(list.map((x) => [x.minutes, x.note]), [[487, '']]);
});

test('缺簽到、缺簽退不計時數', () => {
  const list = pt.pair([row('兼職人員09-18', '2026-11-03 09:00'), row('兼職人員09-18', '', '2026-11-05 18:00')]);
  assert.deepStrictEqual(list.map((x) => [x.minutes, x.note]), [[0, '缺簽退'], [0, '缺簽到']]);
});

test('月報：跨月夜班算在簽到日，名單依班別判定', () => {
  a.savePunches([
    row('兼職人員18-06', '2026-11-30 18:00', '2026-12-01 06:00'),
    row('兼職人員06-18', '2026-11-01 06:00', '2026-11-01 12:30'),
  ]);
  const r = pt.report('p', '2026-11-01', '2026-11-30', '2026-12-10');
  assert.deepStrictEqual(r.total, { days: 2, minutes: 1110, check: 0 });
  assert.strictEqual(pt.report('p', '2026-12-01', '2026-12-31', '2026-12-10').total.minutes, 0);
  assert.ok(pt.partTimeIds().has('p'));
  assert.strictEqual(pt.month('2027-01-05', -1), '2026-12');
  assert.strictEqual(pt.hhmm(1110), '18 時 30 分');
});
