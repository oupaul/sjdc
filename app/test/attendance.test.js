const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const a = require('../src/attendance');

const cal = { holidays: new Set(['2026-01-01']), workdays: new Set(['2026-01-10']) };
const punch = (date, i = '', o = '', late = '0') => ({
  emp_id: 'e', working_date: date, clock_in_time: i && `${date} ${i}`, clock_out_time: o && `${date} ${o}`,
  clock_in_late_min: late, clock_out_early_min: '0',
  working_start_time: `${date} 09:00:00`, working_end_time: `${date} 18:00:00`,
});
const judge = (p, leaves = []) => a.judge(p, leaves, cal, '2026-02-01');

test('假日不算缺卡，補班日要算', () => {
  assert.strictEqual(judge(punch('2026-01-01')).missing, false); // 國定假日
  assert.strictEqual(judge(punch('2026-01-03')).missing, false); // 週六
  assert.strictEqual(judge(punch('2026-01-10')).missing, true); // 補班週六
});

test('缺卡、遲到、整天與部分請假', () => {
  assert.deepStrictEqual(judge(punch('2026-01-05', '09:10', '', '10')).notes, ['遲到 10 分', '缺簽退']);
  const full = [{ start: '2026-01-05 09:00', end: '2026-01-06 18:00', type: '特休' }];
  assert.strictEqual(judge(punch('2026-01-05'), full).missing, false);
  const half = [{ start: '2026-01-05 09:00', end: '2026-01-05 12:00', type: '事假' }];
  assert.strictEqual(judge(punch('2026-01-05'), half).missing, true);
});

test('今天與未來不算缺卡；撤銷的假單不列入', () => {
  assert.strictEqual(judge(punch('2026-02-02')).missing, false);
  assert.strictEqual(a.judge(punch('2026-02-02', '09:00'), [], cal, '2026-02-02').missing, false);
  a.savePunches([punch('2026-01-05')]);
  a.saveSheets('leave', [{ leave_sn: 1, emp_id: 'e', start_dttm: '2026-01-05 09:00', end_dttm: '2026-01-05 18:00', leave_data_status: '3', leave_type_name: '特休' }]);
  assert.strictEqual(a.report('e', '2026-01-01', '2026-01-31', '2026-02-01').total.missing, 1);
});

test('考勤週期 26 日到次月 25 日，含跨年', () => {
  assert.deepStrictEqual(a.period('2026-12-25'), ['2026-11-26', '2026-12-25']);
  assert.deepStrictEqual(a.period('2026-12-25', -1), ['2026-10-26', '2026-11-25']);
  assert.deepStrictEqual(a.period('2026-12-26'), ['2026-12-26', '2027-01-25']);
  assert.deepStrictEqual(a.period('2027-01-03', -1), ['2026-11-26', '2026-12-25']);
});

test('同步不完整要標示；同步當天之後不算缺卡', () => {
  const { db } = require('../src/db');
  const add = db.prepare('INSERT INTO synced VALUES(?,?,?,?)');
  const gap = () => a.report('g', '2025-12-26', '2026-01-25', '2026-02-01').gap;
  add.run('g', '2025-12-01', '2025-12-31', 'x');
  assert.strictEqual(gap(), '2026-01-01');
  add.run('g', '2026-01-01', '2026-01-31', 'y');
  assert.strictEqual(gap(), '');
  assert.strictEqual(judge({ ...punch('2026-01-05'), fetched: '2026-01-05' }).missing, false);
});

test('跨期假單與加班只算區間內', () => {
  a.saveSheets('leave', [{ leave_sn: 9, emp_id: 's', start_dttm: '2026-12-24 09:00', end_dttm: '2026-12-28 18:00', leave_days: '3', leave_hours: '0', leave_data_status: '2', leave_type_name: '特休' }]);
  const days = (from, to) => a.report('s', from, to, '2027-02-01').total.leaveDays;
  assert.strictEqual(days('2026-11-26', '2026-12-25'), 2); // 週末不計
  assert.strictEqual(days('2026-12-26', '2027-01-25'), 1);
  assert.strictEqual(days('2026-12-01', '2026-12-31'), 3);
  // 連休假日一起算的假別，按日曆天分攤
  a.saveSheets('leave', [{ leave_sn: 10, emp_id: 'm', start_dttm: '2026-12-24 09:00', end_dttm: '2026-12-28 18:00', leave_days: '5', leave_data_status: '2' }]);
  assert.strictEqual(a.report('m', '2026-12-26', '2027-01-25', '2027-02-01').total.leaveDays, 3);
  a.saveSheets('ot', [{ ot_sn: 1, emp_id: 's', start_dttm: '2026-12-25 22:00', end_dttm: '2026-12-26 02:00', total_hours: 4, ot_data_status: '2' }]);
  assert.strictEqual(a.report('s', '2026-11-26', '2026-12-25', '2027-02-01').total.otHours, 2);
});

test('跨夜班：下班日過了才算缺卡，跨期假單按天分攤', () => {
  const night = { ...punch('2026-01-05'), working_start_time: '2026-01-05 18:00:00', working_end_time: '2026-01-06 06:00:00' };
  assert.strictEqual(a.judge(night, [], cal, '2026-01-06').missing, false);
  assert.strictEqual(a.judge(night, [], cal, '2026-01-07').missing, true);
  a.savePunches([{ ...night, emp_id: 'n' }]);
  a.saveSheets('leave', [{ leave_sn: 20, emp_id: 'n', start_dttm: '2026-01-05 18:00', end_dttm: '2026-01-07 06:00', leave_days: '2', leave_data_status: '2' }]);
  assert.strictEqual(a.report('n', '2026-01-01', '2026-01-05', '2026-02-01').total.leaveDays, 1);
  assert.strictEqual(a.report('n', '2026-01-06', '2026-01-31', '2026-02-01').total.leaveDays, 1);
});

test('同一天兩個班別都保留，天數只算一次', () => {
  const two = [['09:00', '18:00'], ['18:00', '23:00']].map(([s, e]) => ({
    ...punch('2026-01-06'), emp_id: 'two', shift_name: s, working_start_time: `2026-01-06 ${s}:00`, working_end_time: `2026-01-06 ${e}:00`,
  }));
  a.savePunches(two);
  a.savePunches(two); // 重新同步不會重複
  const r = a.report('two', '2026-01-01', '2026-01-31', '2026-02-01');
  assert.strictEqual(r.days.length, 2);
  assert.strictEqual(r.total.missing, 1);
});

test('兼職班別不判遲到缺卡，工讀生照算', () => {
  const part = judge({ ...punch('2026-01-05', '10:00', '', '60'), shift_name: '兼職人員09-18' });
  assert.deepStrictEqual([part.late, part.missing, part.in, part.notes.length], [0, false, '10:00', 0]);
  assert.strictEqual(judge({ ...punch('2026-01-05'), shift_name: '工讀生' }).missing, true);
});

test('CSV 擋公式注入', () => {
  assert.ok(a.toCsv([['=1+1', 'a"b']]).includes(`"'=1+1","a""b"`));
});
