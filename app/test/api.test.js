const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const tasks = require('../src/tasks');
const { db } = require('../src/db');
const apikey = require('../src/apikey');

test('績效 API：需要金鑰、只回指派人員的完成任務', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('a','王一','engineer',1)").run();
  tasks.saveRaw([{
    job_id: 'P1', job_status_code: 'Finish', job_start_dttm: '2026-05-01 09:00', cust_name: '甲', job_assign_to: [{ user_name: '王一' }],
    forms_data: [{ form_id: 'F20200925163657', reply_id: 'r', reply_data: [{ item_field_id: 'item_32', item_value: ['2'] }] }],
  }]);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const url = `http://127.0.0.1:${server.address().port}/api/v1/performance-tasks?from=2026-04-01&to=2026-06-30`;
  const get = (auth, u = url) => fetch(u, { headers: auth ? { Authorization: auth } : {}, redirect: 'manual' });

  assert.strictEqual((await get('Bearer anything')).status, 404);
  const { key: old } = apikey.create({ name: '績效系統', scopes: 'tasks' });
  const id = apikey.list()[0].id;
  const { key: token } = apikey.regenerate(id);
  assert.strictEqual((await get(`Bearer ${old}`)).status, 401);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM api_keys').all()).includes(token));
  assert.strictEqual((await get()).status, 401);
  assert.strictEqual((await get('Bearer wrong')).status, 401);
  assert.strictEqual((await get(`Bearer ${token}`, url.replace('to=2026-06-30', 'to=bad'))).status, 400);

  const body = await (await get(`Bearer ${token}`)).json();
  assert.deepStrictEqual(body.people, [{ name: '王一', rows: 1 }]);
  assert.strictEqual(body.rows[0]['任務編號'], 'P1');
  assert.strictEqual(body.rows[0]['總工時'], 2);
  assert.strictEqual((await (await get(`Bearer ${token}`, `${url}&who=nobody`)).json()).rows.length, 0);
  apikey.remove(id);
  assert.strictEqual((await get(`Bearer ${token}`)).status, 404);
});

test('管理頁產生金鑰：只顯示一次，可直接使用', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled,pass) VALUES('boss','管理','admin',1,?)").run(require('../src/auth').hash('p'.repeat(12)));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (path, body) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
    if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { status: r.status, text: await r.text() };
  };
  await req('/login', { user_id: 'boss', password: 'p'.repeat(12) });
  const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/admin')).text)[1];
  assert.strictEqual((await req('/admin/apikey/create', {})).status, 403);

  const page = (await req('/admin/apikey/create', { _csrf: csrf, name: '績效系統', scopes: 'tasks' })).text;
  const id = String(apikey.list()[0].id);
  const key = /value="([0-9a-f]{64})"/.exec(page)[1];
  assert.ok(!(await req('/admin')).text.includes(key));
  const call = () => fetch(`${base}/api/v1/performance-tasks?from=2026-04-01&to=2026-06-30`, { headers: { Authorization: `Bearer ${key}` } });
  assert.strictEqual((await call()).status, 200);

  // 來源 IP 白名單
  const from = async (ip) => (await fetch(`${base}/api/v1/performance-tasks?from=2026-04-01&to=2026-06-30`, { headers: { Authorization: `Bearer ${key}`, 'CF-Connecting-IP': ip } })).status;
  const save = async (ips) => (await req('/admin/apikey/save', { _csrf: csrf, id, name: '績效系統', scopes: 'tasks', ips })).text;
  assert.match(await save('203.0.113.10 999.1.1.1'), /沒有儲存：999\.1\.1\.1/);
  for (const bad of ['10.0.0.0/0', '10.0.0.0/33', '10.0.0.0/8/8', 'example.com']) assert.match(await save(bad), /沒有儲存/);
  assert.deepStrictEqual(apikey.list()[0].ips, []);
  await save('203.0.113.10\r\n198.51.100.0/28, 2001:db8::/64');
  for (const ip of ['203.0.113.10', '::ffff:203.0.113.10', '198.51.100.15', '2001:db8::1234']) assert.strictEqual(await from(ip), 200, ip);
  for (const ip of ['203.0.113.11', '198.51.100.16', '2001:db8:1::1']) assert.strictEqual(await from(ip), 403, ip);
  assert.strictEqual((await call()).status, 403); // 沒有 CF 標頭時以連線位址判斷
  assert.match((await req('/admin')).text, /最近一次被拒絕：127\.0\.0\.1/);
  assert.strictEqual(apikey.clientIp({ socket: { remoteAddress: '192.0.2.5' }, headers: { 'cf-connecting-ip': '203.0.113.10' } }), '192.0.2.5');
  await save('');
  assert.strictEqual((await call()).status, 200);
  await req('/admin/apikey/delete', { _csrf: csrf, id });
  assert.strictEqual((await call()).status, 404);
});

test('客戶 API：依金鑰範圍開放，聯絡人需另外勾選', async (t) => {
  require('../src/store').saveCustomers([
    { cust_id: 'C1', cust_name: '甲公司', cust_address: '某路 1 號', cust_contact: [{ contact_name: '聯絡人甲', mobile_phone: '0900000000' }] },
    { cust_id: 'C2', cust_name: '乙公司', cust_isenabled: 'N' },
  ]);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const call = async (key, path) => {
    const r = await fetch(base + path, { headers: { Authorization: `Bearer ${key}` } });
    return { status: r.status, body: await r.json() };
  };
  assert.ok(apikey.create({ name: '', scopes: 'customers' }).error);
  assert.ok(apikey.create({ name: 'x', scopes: 'nothing' }).error);
  const { key: perf } = apikey.create({ name: '績效系統', scopes: ['tasks'] });
  const { key: basic } = apikey.create({ name: '基本', scopes: ['customers'] });
  const { key: full } = apikey.create({ name: '完整', scopes: ['contacts'] });

  assert.strictEqual((await call(perf, '/customers')).status, 403);
  assert.strictEqual((await call(perf, '/customers/C1')).status, 403);
  assert.strictEqual((await call(basic, '/performance-tasks?from=2026-04-01&to=2026-06-30')).status, 403);

  const list = (await call(basic, '/customers')).body;
  assert.strictEqual(list.count, 2);
  assert.ok(!JSON.stringify(list).includes('0900000000'));
  assert.strictEqual(list.customers.find((c) => c.id === 'C2').enabled, false);
  assert.deepStrictEqual((await call(basic, `/customers?q=${encodeURIComponent('甲')}`)).body.customers.map((c) => c.id), ['C1']);
  assert.strictEqual((await call(full, '/customers/C1')).body.customer.contacts[0].phone, '0900000000');
  assert.strictEqual((await call(full, '/customers/none')).status, 404);
});

test('舊版績效金鑰搬到新表後仍可使用', () => {
  const crypto = require('node:crypto');
  const { set } = require('../src/db');
  set('perf_api_key', JSON.stringify({ hash: crypto.createHash('sha256').update('legacy').digest('hex'), at: '2026-01-01' }));
  set('perf_api_ips', '["127.0.0.1"]');
  delete require.cache[require.resolve('../src/apikey')];
  const fresh = require('../src/apikey');
  assert.deepStrictEqual([fresh.find('legacy').scopes, fresh.find('legacy').ips], [['tasks'], ['127.0.0.1']]);
  assert.strictEqual(db.prepare("SELECT count(*) n FROM settings WHERE key LIKE 'perf_api%'").get().n, 0);
});
