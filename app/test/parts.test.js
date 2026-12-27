const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const sjdc = require('../src/sjdc');
sjdc.call = async () => ({ status: '0' });
const app = require('../src/server');
const auth = require('../src/auth');
const { db } = require('../src/db');

test('待出庫清單：送出或標記後列入，不需庫存作業的不列，權限與取消', async (t) => {
  const add = db.prepare('INSERT INTO users(user_id,name,role,enabled) VALUES(?,?,?,1)');
  add.run('me', '王一', 'engineer');
  add.run('other', '陳二', 'engineer');
  add.run('lead', '李主管', 'manager');
  add.run('boss', '管理', 'admin');
  db.prepare("INSERT INTO customers VALUES('C1','甲公司',1,'{}')").run();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const as = async (user) => {
    const cookie = `sid=${auth.start(user)}`;
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text() };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body = []) => req(p, [['_csrf', csrf], ...Object.entries(body).flatMap(([k, v]) => [v].flat().map((x) => [k, x]))]) };
  };
  const me = await as('me'), other = await as('other'), lead = await as('lead'), boss = await as('boss');
  const tasks = () => db.prepare('SELECT * FROM stock_tasks ORDER BY id').all();

  await me.post('/save', {
    cust_name: '甲公司', need: 'x', start_date: '2026-12-01', start_time: '09:00', end_time: '10:00',
    part_name: ['硬碟', '備品主機', '客戶自備線'], part_qty: ['2', '1', '1'], part_note: ['', '', ''], part_no: ['HDD-1', 'NB-1', ''], part_cat: ['', '', ''], part_op: ['out', 'loan', 'none'],
  });
  const r = db.prepare("SELECT * FROM records WHERE source='draft'").get();
  assert.deepStrictEqual(JSON.parse(r.data).parts.map((p) => p.op), ['out', 'loan', 'none']);
  assert.strictEqual(tasks().length, 0); // 儲存不列入
  await me.post(`/records/${r.id}/submit`);
  assert.strictEqual(tasks().length, 0); // 送審不列入
  await lead.post(`/records/${r.id}/push`, { submitted: db.prepare('SELECT submitted FROM records WHERE id=?').get(r.id).submitted });
  assert.deepStrictEqual(tasks().map((x) => [x.part_no, x.qty, x.op, x.user_id]), [['HDD-1', '2', 'out', 'me'], ['NB-1', '1', 'loan', 'me']]);
  assert.match((await me.req('/')).text, /待出庫／退回（2）/);
  assert.ok((await me.req('/notifications')).text.includes('有 2 項料件'));

  // 只看得到、只能處理自己的；有「出庫確認」權限的看全部
  const id = tasks()[0].id;
  assert.ok(!(await other.req('/stock-tasks')).text.includes('HDD-1'));
  assert.strictEqual((await other.post(`/stock-tasks/${id}/done`, { done: '1' })).status, 404);
  assert.strictEqual((await lead.post(`/stock-tasks/${id}/done`, { done: '1' })).status, 404); // 主管預設沒有
  assert.ok((await boss.req('/stock-tasks')).text.includes('HDD-1'));
  await me.post(`/stock-tasks/${id}/done`, { done: '1' });
  assert.strictEqual(tasks()[0].done_by, '王一');
  assert.match((await me.req('/stock-tasks?done=1')).text, /HDD-1[\s\S]*王一/);
  assert.match((await me.req('/stock-tasks')).text, /待出庫／退回（1）/);

  // 人工標記也會列入；取消標記撤下未處理的、保留已處理的；重新標記不重複
  await me.post('/save', { cust_name: '甲公司', part_name: ['風扇', '電源'], part_qty: ['1', '1'], part_note: ['', ''], part_no: ['', 'PSU-1'], part_cat: ['', ''], part_op: ['out', 'out'] });
  const two = db.prepare("SELECT id FROM records WHERE source='draft' ORDER BY id DESC").get().id;
  const mine = () => tasks().filter((x) => x.record_id === two);
  await me.post(`/records/${two}/logged`, { logged: '1', cloud_no: '123' });
  assert.strictEqual(mine().length, 2);
  assert.match((await me.req('/stock-tasks')).text, /請確認料號/);
  await me.post(`/stock-tasks/${mine()[1].id}/done`, { done: '1' });
  await me.post(`/records/${two}/logged`, { logged: '0' });
  assert.deepStrictEqual(mine().filter((x) => !x.cancelled).map((x) => x.name), ['電源']);
  await me.post(`/records/${two}/logged`, { logged: '1', cloud_no: '123' });
  assert.deepStrictEqual(mine().filter((x) => !x.cancelled).map((x) => [x.name, Boolean(x.done)]), [['電源', true], ['風扇', false]]);

  // 退回：新增一筆，不覆蓋原紀錄；數量與原因防呆、可分次、可取消
  const post = async (taskId, name, body = {}) => me.post(`/stock-tasks/${taskId}/${name}`, body);
  const all = () => tasks().filter((x) => !x.cancelled);
  const hdd = tasks()[0]; // 已出庫 2
  const returns = () => all().filter((x) => x.parent_id === hdd.id);
  for (const body of [{ qty: '3', reason: '客戶退貨' }, { qty: '0', reason: '客戶退貨' }, { qty: '1.5', reason: '客戶退貨' }, { qty: '1', reason: '亂填' }]) await post(hdd.id, 'return', body);
  await post(tasks()[1].id, 'return', { qty: '1', reason: '客戶退貨' }); // 尚未處理的不能退
  assert.strictEqual(all().filter((x) => x.parent_id).length, 0);
  await post(hdd.id, 'return', { qty: '1', reason: '壞品', note: '開不了機' });
  assert.deepStrictEqual(returns().map((x) => [x.op, x.qty, x.reason]), [['return', '1', '壞品：開不了機']]);
  assert.match((await me.req('/stock-tasks')).text, /入庫後請標報廢或送修/);
  await post(hdd.id, 'done', { done: '0' }); // 有退回登記，不能改回待處理
  assert.ok(tasks()[0].done);
  await post(returns()[0].id, 'cancel');
  assert.strictEqual(returns().length, 0);
  await post(hdd.id, 'return', { qty: '1', reason: '裝上不相容' });
  await post(hdd.id, 'return', { qty: '1', reason: '客戶退貨' });
  await post(hdd.id, 'return', { qty: '1', reason: '客戶退貨' }); // 超過原數量
  assert.strictEqual(returns().length, 2);
  await post(returns()[0].id, 'done', { done: '1' });
  await post(returns()[0].id, 'cancel'); // 已處理的不能取消
  assert.strictEqual(returns().length, 2);
  assert.strictEqual((await other.post(`/stock-tasks/${hdd.id}/return`, { qty: '1', reason: '客戶退貨' })).status, 404);
  const trail = (await me.req(`/records/${r.id}`)).text;
  for (const step of ['列入出庫 × 2', '已出庫 × 2', '登記退回入庫（壞品） × 1', '取消退回入庫登記 × 1', '已退回入庫 × 1']) assert.ok(trail.includes(step), step);
});
