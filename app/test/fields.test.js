const test = require('node:test');
const assert = require('node:assert');
const { compute, replyText, fromReply } = require('../src/fields');

test('工時與日期差，含跨日', () => {
  assert.deepStrictEqual(compute({ start_date: '2026-01-01', end_date: '2026-01-01', start_time: '18:00', end_time: '19:00' }), { days: '0', hours: '1' });
  assert.deepStrictEqual(compute({ start_date: '2026-01-01', end_date: '2026-01-02', start_time: '23:00', end_time: '00:30' }), { days: '1', hours: '1.5' });
  assert.strictEqual(compute({ start_date: '2026-01-01', start_time: '10:00', end_time: '09:00' }).hours, '');
});

test('回覆文字含總金額，不含備註與其他欄位', () => {
  const d = { job_no: '1', handling: '已處理', note: '內部秘密', total: '999', extra: [{ name: 'x', values: ['隱藏'] }] };
  assert.match(replyText(d), /總金額\(含稅\)：999/);
  assert.doesNotMatch(replyText(d), /內部秘密|隱藏/);
  assert.doesNotMatch(replyText({ contact: '王小明', phone: '0900' }), /聯絡人|王小明|0900/);
  for (const total of ['', '0', '0.00']) assert.doesNotMatch(replyText({ total }), /總金額/);
});

test('回覆文字列出筋斗雲紀錄的零件，不帶單價', () => {
  const extra = [{ name: '零件名稱', values: ['風扇'] }, { name: '數量', values: ['2'] }, { name: '單價', values: ['777'] }];
  assert.match(replyText({ extra }), /風扇 x 2/);
  assert.doesNotMatch(replyText({ extra }), /777/);
});

test('簽名欄位不匯入，未知欄位保留', () => {
  const d = fromReply([
    { item_field_id: 'item_39', item_value: ['abc'] },
    { item_field_id: 'item_50', item_name: '備註', item_value: ['n'] },
  ]);
  assert.deepStrictEqual(d, { extra: [{ name: '備註', values: ['n'] }] });
});
