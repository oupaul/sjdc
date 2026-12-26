const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const t = require('../src/tasks');
const { toXlsx } = require('../src/xlsx');

const form = (v) => ({
  form_id: 'F20200925163657', reply_id: `r${Math.random()}`,
  reply_data: Object.entries(v).map(([item_field_id, x]) => ({ item_field_id, item_value: [x] })),
});
const job = (job_id, forms) => ({ job_id, job_status_code: 'Finish', job_start_dttm: '2026-11-05 09:00', cust_name: '甲公司', forms_data: forms });

test('多人合作每人一列、工時完整；缺漏與沒紀錄單都列出', () => {
  t.saveRaw([
    job('A1', [form({ item_2: '2026-11-03', item_3: '王一、李二', item_32: '3', item_14: '處理' })]),
    job('A2', []),
    job('A3', [form({ item_2: '2026-10-31', item_3: '王一' })]),
    { ...job('A4', [form({ item_2: '2026-11-04', item_3: '王一' })]), job_status_code: 'Cancel' },
  ]);
  const r = t.build({ from: '2026-11-01', to: '2026-11-30', basis: 'call', by: 'form' }, ['王一', '李二']);
  assert.deepStrictEqual(r.rows.map((x) => [x[0], x[2], x[3], x[8]]), [['A1', '甲公司', '王一', 3], ['A1', '甲公司', '李二', 3]]);
  assert.deepStrictEqual(r.noForm.map((x) => x.id), ['A2']);
  assert.strictEqual(r.issues.length, 0);
  assert.strictEqual(t.build({ from: '2026-11-01', to: '2026-11-30', cust: '乙' }, []).rows.length, 0);
});

test('區間依據：預設任務時間，事後補單照樣列入並提示', () => {
  t.saveRaw([{ ...job('B1', [form({ item_2: '2026-09-01', item_3: '王一', item_32: '1', item_14: 'x' })]), job_start_dttm: '2026-05-05 09:00' }]);
  const q = { from: '2026-04-01', to: '2026-06-30', by: 'form' };
  const byTask = t.build(q, ['王一']);
  assert.deepStrictEqual(byTask.rows.map((x) => [x[0], x[1], x[10]]), [['B1', '2026-09-01', '2026-05-05']]);
  assert.deepStrictEqual(byTask.mismatch.map((x) => [x.id, x.included]), [['B1', true]]);
  const byCall = t.build({ ...q, basis: 'call' }, ['王一']);
  assert.strictEqual(byCall.rows.length, 0);
  assert.deepStrictEqual(byCall.mismatch.map((x) => x.included), [false]);
});

test('只匯出勾選的人員；人員清單仍列出全部', () => {
  const q = { from: '2026-11-01', to: '2026-11-30', basis: 'call', by: 'form' };
  const r = t.build({ ...q, who: ['李二'] }, ['王一', '李二']);
  assert.deepStrictEqual(r.rows.map((x) => x[3]), ['李二']);
  assert.deepStrictEqual(r.engineers.sort(), ['李二', '王一'].sort());
  assert.strictEqual(r.noForm.length, 1); // 沒有指派人員的照列，才不會漏掉
});

test('預設按指派人員：每位指派者一列，紀錄單多寫的人會提示', () => {
  t.saveRaw([{ ...job('C1', [form({ item_2: '2026-08-01', item_3: '李二', item_32: '2', item_14: 'x' })]),
    job_start_dttm: '2026-08-01 09:00', job_assign_to: [{ user_name: '王一' }, { user_name: '趙三' }] }]);
  const r = t.build({ from: '2026-08-01', to: '2026-08-31' }, ['王一', '李二', '趙三']);
  assert.deepStrictEqual(r.rows.map((x) => [x[3], x[8]]), [['王一', 2], ['趙三', 2]]);
  assert.deepStrictEqual(r.issues.map((x) => x.text), ['紀錄單工程人員「李二」未被指派，未列入']);
});

test('工程人員拆分', () => {
  const known = new Set(['王一', '李二']);
  assert.deepStrictEqual(t.splitEngineers('王一 李二', known), ['王一', '李二']);
  assert.deepStrictEqual(t.splitEngineers('John Smith, 王一/王一', known), ['John Smith', '王一']);
});

test('xlsx 是合法的 zip 並跳脫特殊字元', () => {
  const b = toXlsx([['任務編號'], ['=1+1<&\u0001']]);
  assert.strictEqual(b.readUInt32LE(0), 0x04034b50);
  assert.ok(b.includes('=1+1&lt;&amp;</t>'));
  assert.ok(b.includes('<row r="2"><c r="A2"'));
});
