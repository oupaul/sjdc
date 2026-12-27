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
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('lead','李主管','manager',1)").run();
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
  const as = async (user) => {
    const cookie = `sid=${auth.start(user)}`;
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text(), to: decodeURIComponent(r.headers.get('location') || '').replaceAll('+', ' ') };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body = {}) => req(p, { _csrf: csrf, ...body }) };
  };
  const me = await as('me'), lead = await as('lead');
  const row = () => db.prepare('SELECT pushed, logged, submitted, rejected FROM records WHERE id=?').get(id);
  const state = row;
  const detail = async (who = me) => (await who.req(`/records/${id}`)).text;
  const act = (who, name, body) => who.post(`/records/${id}/${name}`, body);
  const approve = () => act(lead, 'push', { submitted: row().submitted || '' });

  // 同仁不能直接送出，只能送審
  assert.strictEqual((await act(me, 'push')).status, 403);
  assert.strictEqual((await me.req('/review')).status, 403);
  assert.ok((await detail()).includes('>送審</button>'));
  assert.strictEqual((await act(lead, 'push', { submitted: '' })).status, 404); // 尚未送審的別人草稿
  await act(me, 'submit');
  assert.ok(row().submitted);
  assert.strictEqual((await me.req(`/records/${id}/edit`)).status, 404);
  for (const name of ['delete', 'logged', 'submit']) assert.strictEqual((await act(me, name)).status, 404, name);
  const review = (await lead.req('/review')).text;
  assert.ok(review.includes('M2612-0001') && review.includes('待審核（1）'));
  assert.ok((await detail(lead)).includes('核准並送到筋斗雲'));
  assert.strictEqual((await lead.req(`/records/${id}/edit`)).status, 404); // 主管不能改內容

  // 撤回再送審後，舊的審核畫面不能核准
  const stale = row().submitted;
  await act(me, 'withdraw');
  await new Promise((ok) => setTimeout(ok, 5));
  await act(me, 'submit');
  assert.match((await act(lead, 'push', { submitted: stale })).to, /已經變動/);
  assert.strictEqual(calls.length, 0);

  // 退回需填原因
  assert.match((await act(lead, 'reject', { submitted: row().submitted, reason: ' ' })).to, /退回原因/);
  await act(lead, 'reject', { submitted: row().submitted, reason: '時間有誤' });
  assert.strictEqual(row().submitted, null);
  assert.ok((await detail()).includes('時間有誤'));
  await act(me, 'submit');
  assert.strictEqual(row().rejected, null);

  // 明確被拒絕：仍在待審核，可再核准
  outcome = () => { throw Object.assign(new Error('import_Job: 任務編號重複'), { rejected: true }); };
  assert.match((await approve()).to, /沒有接受/);
  assert.strictEqual(row().pushed, null);
  assert.ok(row().submitted);
  // 結果不明：不可直接重送
  outcome = () => { throw new Error('timeout'); };
  await approve();
  assert.strictEqual(row().pushed, 'unknown');
  assert.match(await detail(lead), /送出結果不明/);
  const before = calls.length;
  assert.strictEqual((await approve()).status, 404);
  assert.strictEqual(calls.length, before);
  assert.strictEqual((await act(me, 'push-reset')).status, 403);
  await act(lead, 'push-reset');
  // 成功：連按兩次只送一次
  outcome = () => ({ status: '0' });
  await Promise.all([approve(), approve()]);
  assert.strictEqual(calls.length, before + 1);
  assert.strictEqual(calls.at(-1).name, 'import_Job');
  assert.ok(state().pushed.startsWith('20'));
  assert.strictEqual(state().submitted, null);
  assert.ok(!(await detail(lead)).includes('送到筋斗雲</button>'));
  assert.strictEqual((await me.req(`/records/${id}/edit`)).status, 404);

  // 重複提醒：同客戶同一天
  const other = add({ ...data, job_no: 'M2612-0002' });
  assert.deepStrictEqual(push.similar({ id: other, data }).map((x) => x.id), ['M2612-0001']);
  // 主管自己的草稿可直接送出
  db.prepare("UPDATE records SET owners=',lead,' WHERE id=?").run(other);
  assert.match((await lead.req(`/records/${other}`)).text, /可能重複[\s\S]*送到筋斗雲<\/button>/);
  await lead.post(`/records/${other}/push`, { submitted: '' });
  assert.ok(db.prepare('SELECT pushed FROM records WHERE id=?').get(other).pushed);

  // 同步回來才標記已登錄；備註說明進備註欄
  store.saveJobs([{ job_id: 'M2612-0001', job_assign_to: [{ user_id: 'me' }], forms_data: [] }]);
  assert.strictEqual(state().logged, null);
  store.saveJobs([{ job_id: 'M2612-0001', job_assign_to: [{ user_id: 'me' }], forms_data: [{ form_id: 'F20200925163657', reply_id: 'r1', reply_data: [{ item_field_id: 'item_15', item_value: ['備註'] }] }] }]);
  assert.ok(state().logged);
  assert.ok(db.prepare('SELECT confirmed FROM records WHERE id=?').get(id).confirmed);
  assert.strictEqual(JSON.parse(db.prepare("SELECT data FROM records WHERE reply_id='r1'").get().data).note, '備註');
});
