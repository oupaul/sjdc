const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const { db } = require('../src/db');

test('草稿管理：刪除、標記已登錄、來源篩選與權限', async (t) => {
  const user = db.prepare('INSERT INTO users(user_id,name,role,enabled) VALUES(?,?,?,1)');
  user.run('me', '王一', 'engineer');
  user.run('other', '陳二', 'engineer');
  const add = db.prepare("INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated) VALUES(?,?,',me,',?,'2026-05-01','{}','')");
  const draft = Number(add.run('draft', 'M1', '草稿客戶').lastInsertRowid);
  const cloud = Number(add.run('cloud', 'C1', '雲端客戶').lastInsertRowid);

  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const as = async (id) => {
    const cookie = `sid=${auth.start(id)}`;
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text() };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body = {}) => req(p, { _csrf: csrf, ...body }) };
  };
  const me = await as('me');
  const has = async (query) => {
    const { text } = await me.req(`/${query}`);
    return ['草稿客戶', '雲端客戶'].map((n) => text.includes(`<td>${n}</td>`));
  };

  assert.strictEqual((await me.req(`/records/${draft}/delete`, {})).status, 403); // 沒有 CSRF
  const other = await as('other');
  assert.strictEqual((await other.post(`/records/${draft}/delete`)).status, 404);
  assert.strictEqual((await me.post(`/records/${cloud}/delete`)).status, 404);
  assert.strictEqual((await me.post(`/records/${cloud}/logged`, { logged: '1' })).status, 404);

  assert.strictEqual((await me.post(`/records/${draft}/logged`, { logged: '1' })).status, 302);
  assert.deepStrictEqual(await has(''), [false, true]);
  assert.deepStrictEqual(await has('?src=draft'), [false, false]);
  assert.deepStrictEqual(await has('?src=logged'), [true, false]);
  assert.match((await me.req(`/records/${draft}`)).text, /取消「已登錄」/);
  await me.post(`/records/${draft}/logged`, { logged: '0' });
  assert.deepStrictEqual(await has('?src=draft'), [true, false]);
  assert.deepStrictEqual(await has('?src=cloud'), [false, true]);
  assert.deepStrictEqual(await has('?src=toString'), [true, true]);

  assert.strictEqual((await me.post(`/records/${draft}/delete`)).status, 302);
  assert.deepStrictEqual(await has(''), [false, true]);
});
