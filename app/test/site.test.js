const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const { db } = require('../src/db');

test('瀏覽器分頁名稱與圖示：管理員設定、登入頁生效', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('boss','管理','admin',1),('eng','王一','engineer',1)").run();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (id) => {
    const cookie = `sid=${auth.start(id)}`;
    const req = async (p, body) => {
      const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text() };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return (body) => req('/admin/site', { _csrf: csrf, ...body });
  };
  const boss = await as('boss'), eng = await as('eng');
  const login = async () => (await fetch(`${base}/login`)).text();
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(99 * 1024, 7)]);
  const url = (b) => `data:image/png;base64,${b.toString('base64')}`;

  assert.match(await login(), /<title>維護記錄系統<\/title>/);
  assert.strictEqual((await fetch(`${base}/site-icon`)).status, 404);
  assert.strictEqual((await eng({ title: 'x' })).status, 403);

  assert.match((await boss({ title: ' <群兆> ', icon: url(png) })).text, /已儲存/);
  const page = await login();
  assert.match(page, /<title>&lt;群兆&gt;<\/title>/);
  assert.match(page, /rel="icon" href="\/site-icon\?v=\d+"/);
  const icon = await fetch(`${base}/site-icon`);
  assert.strictEqual(icon.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await icon.arrayBuffer()).equals(png));

  assert.match((await boss({ title: 'x', icon: url(Buffer.from('<svg onload=alert(1)>')) })).text, /只接受 PNG 或 ICO/);
  assert.match((await boss({ title: 'x', icon: url(Buffer.concat([png, Buffer.alloc(2048)])) })).text, /100 KB/);
  assert.match(await login(), /<title>&lt;群兆&gt;<\/title>/); // 被拒絕時整批不儲存

  await boss({ title: '', remove: '1' });
  assert.match(await login(), /<title>維護記錄系統<\/title>/);
  assert.strictEqual((await fetch(`${base}/site-icon`)).status, 404);
});
