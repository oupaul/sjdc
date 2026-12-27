const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const inventory = require('../src/inventory');
const { buildJob } = require('../src/push');
const { db } = require('../src/db');

const KEY = 'invk_test_0123456789abcdef';

test('庫存系統：設定、代查、金鑰不外露、零件存檔', async (t) => {
  let hits = 0, scopes = ['stock'];
  const fake = http.createServer((req, res) => {
    const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { ok: false, error: 'unauthorized' });
    if (req.url === '/api/integrations/v1/ping') return send(200, { ok: true, scopes, keyExpiresAt: '2099-01-01T00:00:00Z' });
    hits += 1;
    const page = Number(new URL(req.url, 'http://x').searchParams.get('page'));
    return send(200, { ok: true, total: 2, items: [page === 1
      ? { partNumber: 'PSU-1', partName: '電源', specification: '450W', category: 'POWER', availableForSale: 3, unit: '個' }
      : { partNumber: 'HDD-1', partName: '硬碟', category: '硬碟', barcode: '4710', availableForSale: 0, unit: '顆' }] });
  });
  const server = app.listen(0, '127.0.0.1');
  fake.listen(0, '127.0.0.1');
  t.after(() => { server.close(); fake.close(); });
  await Promise.all([server, fake].map((s) => new Promise((ok) => s.once('listening', ok))));
  const url = `http://127.0.0.1:${fake.address().port}`;

  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('boss','管理','admin',1),('eng','王一','engineer',1)").run();
  const as = async (id) => {
    const cookie = `sid=${auth.start(id)}`;
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text() };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body) => req(p, { _csrf: csrf, ...body }) };
  };
  const boss = await as('boss'), eng = await as('eng');
  const save = async (body) => (await boss.post('/admin/inventory', body)).text;

  assert.strictEqual((await eng.post('/admin/inventory', { url, key: KEY })).status, 403);
  assert.match(await save({ url, key: 'x'.repeat(20) }), /金鑰不正確/);
  scopes = ['holdings'];
  assert.match(await save({ url, key: KEY }), /沒有「庫存/);
  assert.strictEqual(inventory.config(), null);
  scopes = ['stock'];
  assert.match(await save({ url: `${url}/`, key: KEY }), /連線成功/);
  const page = (await boss.req('/admin')).text;
  assert.ok(page.includes('2099-01-01') && !page.includes(KEY));
  assert.match(await save({ url, key: '' }), /連線成功/); // 同網址可沿用
  assert.match(await save({ url: url.replace('127.0.0.1', 'localhost'), key: '' }), /請貼上/); // 換網址不沿用
  assert.match(await save({ url: 'file:///etc/passwd', key: KEY }), /網址需以/);

  const list = async () => JSON.parse((await eng.req('/parts/catalog')).text);
  const [first, second] = await Promise.all([list(), list()]);
  assert.deepStrictEqual(first.items.map((i) => i.partNumber), ['PSU-1', 'HDD-1']); // 分頁抓完
  assert.deepStrictEqual(first.items[0], { partNumber: 'PSU-1', name: '電源 450W', category: 'POWER', barcode: '', available: 3, unit: '個' });
  assert.deepStrictEqual(second.items, first.items);
  await list();
  assert.strictEqual(hits, 2); // 同時開啟與快取期間只抓一次（兩頁）
  assert.deepStrictEqual(first.frequent, []);
  assert.ok((await eng.req('/new')).text.includes('data-stock'));

  await eng.post('/save', { cust_name: '甲', part_name: '電源 450W', part_qty: '1', part_no: 'PSU-1', part_cat: 'POWER' });
  const r = db.prepare("SELECT * FROM records WHERE source='draft'").get();
  const data = JSON.parse(r.data);
  assert.deepStrictEqual([data.parts[0].partNumber, data.parts[0].category], ['PSU-1', 'POWER']);
  assert.match((await eng.req(`/records/${r.id}`)).text, /料號 PSU-1/);
  assert.deepStrictEqual((await list()).frequent, ['PSU-1']);
  db.prepare("INSERT INTO customers VALUES('C1','甲',1,'{}')").run();
  const job = buildJob({ owners: r.owners, data: { ...data, need: 'x', start_date: '2026-12-01', start_time: '09:00', end_time: '10:00' } });
  assert.strictEqual(job.job_forms[0].default_value.find((v) => v.item_field_id === 'item_38').item_value, 'POWER');

  await boss.post('/admin/inventory/disable', {});
  assert.ok(!(await eng.req('/new')).text.includes('data-stock'));
});
