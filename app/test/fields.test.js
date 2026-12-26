const test = require('node:test');
const assert = require('node:assert');
const { compute, replyText, fromReply } = require('../src/fields');

test('工時與日期差，含跨日', () => {
  assert.deepStrictEqual(compute({ start_date: '2026-01-01', end_date: '2026-01-01', start_time: '18:00', end_time: '19:00' }), { days: '0', hours: '1' });
  assert.deepStrictEqual(compute({ start_date: '2026-01-01', end_date: '2026-01-02', start_time: '23:00', end_time: '00:30' }), { days: '1', hours: '1.5' });
  assert.strictEqual(compute({ start_date: '2026-01-01', start_time: '10:00', end_time: '09:00' }).hours, '');
});

test('客戶版不含備註與金額', () => {
  const d = { job_no: '1', handling: '已處理', note: '內部秘密', total: '999', extra: [{ name: 'x', values: ['隱藏'] }] };
  assert.doesNotMatch(replyText(d), /內部秘密|999|隱藏/);
  assert.match(replyText(d, 'internal'), /內部秘密/);
});

test('簽名欄位不匯入，未知欄位保留', () => {
  const d = fromReply([
    { item_field_id: 'item_39', item_value: ['abc'] },
    { item_field_id: 'item_50', item_name: '備註', item_value: ['n'] },
  ]);
  assert.deepStrictEqual(d, { extra: [{ name: '備註', values: ['n'] }] });
});
