const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const sjdc = require('../src/sjdc');
const calls = [];
let outcome = () => ({ status: '0' });
sjdc.call = async (name, params) => { calls.push({ name, params }); return outcome(); };
const app = require('../src/server');
const auth = require('../src/auth');
const store = require('../src/store');
const push = require('../src/push');
const { db } = require('../src/db');

const data = {
  job_no: 'M2612-0001', cust_name: '甲公司', need: '第一行\n第二行', note: '內部備註',
  start_date: '2026-12-01', start_time: '09:00', end_time: '10:00', parts: [{ name: '風扇', qty: '2', note: '' }],
};

test('送到筋斗雲：欄位、只送一次、結果不明與自動登錄', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('me','王一','engineer',1)").run();
  db.prepare("INSERT INTO customers VALUES('C1','甲公司',1,'{}')").run();
  const add = (d) => Number(db.prepare("INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated) VALUES('draft',?,',me,',?,'2026-12-01',?,'')")
    .run(d.job_no, d.cust_name, JSON.stringify(d)).lastInsertRowid);
  const id = add(data);

  const job = push.buildJob({ data, owners: ',me,' });
  assert.deepStrictEqual([job.job_id, job.cust_type, job.cust_id, job.assign_to, job.job_date_end], ['M2612-0001', '公司', 'C1', 'me', '2026-12-01 10:00']);
  const values = Object.fromEntries(job.job_forms[0].default_value.map((v) => [`${v.item_field_id}/${v.row_sn}`, v.item_value]));
  assert.deepStrictEqual([values['item_15/0'], values['item_10/0'], values['item_33/1'], values['item_34/1']], ['內部備註', '第一行\n第二行', '風扇', '2']);
  for (const [bad, msg] of [[{ job_no: '2612000004' }, /M 開頭/], [{ cust_name: '沒有這家' }, /客戶清單/], [{ end_time: '' }, /日期時間/], [{ need: '' }, /需求說明/]]) {
    assert.throws(() => push.buildJob({ data: { ...data, ...bad }, owners: ',me,' }), msg);
  }

  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const cookie = `sid=${auth.start('me')}`;
  const req = async (p, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
    return { status: r.status, text: await r.text(), to: r.headers.get('location') };
  };
  const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
  const post = (p) => req(p, { _csrf: csrf });
  const state = () => db.prepare('SELECT pushed, logged FROM records WHERE id=?').get(id);
  const detail = async () => (await req(`/records/${id}`)).text;

  // 明確被拒絕：可以重送
  outcome = () => { throw Object.assign(new Error('import_Job: 任務編號重複'), { rejected: true }); };
  assert.match(decodeURIComponent((await post(`/records/${id}/push`)).to), /沒有接受/);
  assert.strictEqual(state().pushed, null);
  // 結果不明：不可直接重送
  outcome = () => { throw new Error('timeout'); };
  await post(`/records/${id}/push`);
  assert.strictEqual(state().pushed, 'unknown');
  assert.match(await detail(), /送出結果不明/);
  const before = calls.length;
  assert.match(decodeURIComponent((await post(`/records/${id}/push`)).to), /已經送出過/);
  assert.strictEqual(calls.length, before);
  await post(`/records/${id}/push-reset`);
  // 成功：連按兩次只送一次
  outcome = () => ({ status: '0' });
  await Promise.all([post(`/records/${id}/push`), post(`/records/${id}/push`)]);
  assert.strictEqual(calls.length, before + 1);
  assert.strictEqual(calls.at(-1).name, 'import_Job');
  assert.ok(state().pushed.startsWith('20'));
  assert.ok(!(await detail()).includes('>送到筋斗雲</button>'));
  assert.strictEqual((await req(`/records/${id}/edit`)).status, 404);

  // 同步回來才標記已登錄；備註說明進備註欄
  store.saveJobs([{ job_id: 'M2612-0001', job_assign_to: [{ user_id: 'me' }], forms_data: [] }]);
  assert.strictEqual(state().logged, null);
  store.saveJobs([{ job_id: 'M2612-0001', job_assign_to: [{ user_id: 'me' }], forms_data: [{ form_id: 'F20200925163657', reply_id: 'r1', reply_data: [{ item_field_id: 'item_15', item_value: ['備註'] }] }] }]);
  assert.ok(state().logged);
  assert.strictEqual(JSON.parse(db.prepare("SELECT data FROM records WHERE reply_id='r1'").get().data).note, '備註');
});
