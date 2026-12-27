const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const { db } = require('../src/db');

const PW = 'secret-password-123';

test('操作紀錄：登入、草稿、設定與失敗都記下，不含密碼與表單內容', async (t) => {
  const add = db.prepare('INSERT INTO users(user_id,name,role,enabled,pass) VALUES(?,?,?,1,?)');
  add.run('boss', '管理員甲', 'admin', auth.hash(PW));
  add.run('eng', '王一', 'engineer', auth.hash(PW));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const as = async (id) => {
    let cookie = '';
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
      return { status: r.status, text: await r.text() };
    };
    await req('/login', { user_id: id, password: PW });
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body = {}) => req(p, { _csrf: csrf, ...body }) };
  };
  const eng = await as('eng'), boss = await as('boss');
  await eng.req('/login', { user_id: 'eng', password: 'wrong-password' });
  const engineer = await as('eng');
  await engineer.post('/save', { cust_name: '甲公司', need: '機密處理內容', phone: '0911222333' });
  const id = db.prepare('SELECT id FROM records').get().id;
  await engineer.post(`/records/${id}/submit`); // 缺日期時間，失敗
  await engineer.post(`/records/${id}/delete`);
  await engineer.post('/admin/role', { user_id: 'boss', role: 'engineer' }); // 沒有權限
  assert.strictEqual((await engineer.req('/audit')).status, 403);
  await boss.post('/admin/role', { user_id: 'eng', role: 'manager' });
  await boss.post('/admin/password', { user_id: 'eng', password: 'another-secret-456' });
  await new Promise((ok) => setTimeout(ok, 100));

  const rows = db.prepare('SELECT * FROM audit ORDER BY id').all();
  const find = (action, ok) => rows.find((r) => r.action === action && r.ok === ok);
  assert.ok(find('密碼登入', 1) && find('密碼登入', 0));
  assert.match(find('儲存草稿', 1).detail, /M\d{4}-0001 甲公司（新增）/);
  assert.match(find('送審', 0).detail, /甲公司.*才能送出/);
  assert.match(find('刪除草稿', 1).detail, /甲公司/); // 刪除後仍查得到是哪一筆
  assert.ok(find('變更人員角色', 0));
  assert.match(find('變更人員角色', 1).detail, /對象 王一，角色 manager　已更新角色/);
  assert.ok(find('設定密碼', 1));
  assert.ok(!/secret|wrong-password|機密|0911222333/.test(JSON.stringify(rows)));

  const page = (await boss.req('/audit?q=刪除草稿')).text;
  assert.ok(page.includes('甲公司') && !page.includes('<td>設定密碼</td>'));
});
