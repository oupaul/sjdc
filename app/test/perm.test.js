const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const perm = require('../src/perm');
const { db, set } = require('../src/db');

const PW = 'p'.repeat(12);
for (const [id, role] of [['boss', 'admin'], ['lead', 'manager'], ['eng', 'engineer'], ['pt', 'engineer']]) {
  db.prepare('INSERT INTO users(user_id,name,role,enabled,pass) VALUES(?,?,?,1,?)').run(id, `員${id}`, role, auth.hash(PW));
}
set('parttime', JSON.stringify(['pt']));
db.prepare("INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated) VALUES('draft','M1',',eng,','甲客戶','2026-01-01','{}','')").run();

let base;
async function signIn(id) {
  let cookie = '';
  const req = async (url, body) => {
    const r = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
    if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { status: r.status, text: await r.text(), to: r.headers.get('location') };
  };
  await req('/login', { user_id: id, password: PW });
  const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/records/1')).text + (await req('/new')).text)?.[1];
  return { get: (url) => req(url), post: (url, body = {}) => req(url, { _csrf: csrf, ...body }) };
}
const statuses = async (who, urls) => Object.fromEntries(await Promise.all(urls.map(async (u) => [u, (await who.get(u)).status])));
const menu = (html) => [...html.split('<nav')[1].split('</nav>')[0].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
const PAGES = ['/notifications', '/', '/new', '/import', '/review', '/stock-tasks', '/attendance', '/parttime', '/tasks', '/tasks.xlsx', '/sync', '/admin', '/audit', '/help'];

test('各角色的選單、頁面與資料範圍', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  const [boss, lead, eng, pt] = await Promise.all(['boss', 'lead', 'eng', 'pt'].map(signIn));

  assert.deepStrictEqual(menu((await boss.get('/')).text), PAGES.filter((p) => p !== '/tasks.xlsx'));
  assert.deepStrictEqual(menu((await lead.get('/')).text), ['/notifications', '/', '/new', '/import', '/review', '/stock-tasks', '/attendance', '/parttime', '/help']);
  assert.deepStrictEqual(menu((await eng.get('/')).text), ['/notifications', '/', '/new', '/import', '/stock-tasks', '/attendance', '/help']);
  assert.deepStrictEqual(menu((await pt.get('/')).text), ['/notifications', '/', '/new', '/import', '/stock-tasks', '/parttime', '/help']);
  assert.deepStrictEqual(await statuses(eng, PAGES), { '/notifications': 200, '/': 200, '/new': 200, '/import': 200, '/stock-tasks': 200, '/review': 403, '/attendance': 200, '/parttime': 403, '/tasks': 403, '/tasks.xlsx': 403, '/sync': 403, '/admin': 403, '/audit': 403, '/help': 200 });
  assert.strictEqual((await pt.get('/attendance')).to, '/parttime');
  assert.strictEqual((await pt.get('/attendance.csv')).status, 403);

  // 資料範圍：同仁只看自己，主管看全部但不能改別人的草稿
  assert.ok((await eng.get('/')).text.includes('甲客戶'));
  assert.ok(!(await pt.get('/')).text.includes('甲客戶'));
  assert.strictEqual((await pt.get('/records/1')).status, 404);
  assert.strictEqual((await lead.get('/records/1')).status, 200);
  assert.strictEqual((await lead.get('/records/1/edit')).status, 404);
  assert.strictEqual((await lead.post('/save', { id: '1', cust_name: '改掉' })).status, 404);
  assert.ok(!(await eng.get('/attendance?emp=boss')).text.includes('員boss 每日紀錄'));
  assert.ok((await lead.get('/attendance')).text.includes('員boss'));

  // 管理與同步動作一律擋下
  for (const url of ['/admin/perms', '/admin/role', '/admin/password', '/admin/apikey/create', '/admin/sync/users',
    '/admin/sync/jobs', '/admin/sync/customers', '/admin/attendance/sync', '/admin/parttime/sync', '/admin/tasks/sync',
    '/admin/attendance/calendar', '/admin/parttime/members', '/ADMIN/sync/jobs']) {
    assert.strictEqual((await lead.post(url)).status, 403, url);
  }

  // 管理員調整權限後立即生效，且其他角色無法取得系統設定
  await boss.post('/admin/perms', { 'p[engineer][records]': 'none', 'p[engineer][attendance]': 'own', 'p[engineer][tasks]': '1', 'p[engineer][admin]': '1' });
  assert.strictEqual((await eng.get('/')).to, '/attendance');
  assert.strictEqual((await eng.get('/records/1')).status, 403);
  assert.strictEqual((await eng.get('/new')).status, 403);
  assert.strictEqual((await eng.get('/tasks')).status, 200);
  assert.strictEqual((await eng.get('/admin')).status, 403);
  assert.strictEqual(perm.table().engineer.admin, undefined);

  await boss.post('/admin/role', { user_id: 'eng', role: 'manager' });
  assert.strictEqual((await eng.get('/parttime')).status, 200);
  await boss.post('/admin/role', { user_id: 'boss', role: 'engineer' });
  await boss.post('/admin/role', { user_id: 'lead', role: 'root' });
  assert.deepStrictEqual(db.prepare("SELECT role FROM users WHERE user_id IN ('boss','lead') ORDER BY user_id").all().map((u) => u.role), ['admin', 'manager']);
  assert.strictEqual((await boss.get('/admin')).status, 200);
  assert.strictEqual((await boss.get('/sync')).status, 200);
});
