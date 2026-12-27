const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const auth = require('../src/auth');
const { db } = require('../src/db');

test('使用說明：登入後可看，管理員作業只給管理員', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('eng','王一','engineer',1),('boss','管理','admin',1)").run();
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const get = async (user) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/help`, { headers: user ? { cookie: `sid=${auth.start(user)}` } : {}, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
  };
  assert.strictEqual((await get()).status, 302);
  const eng = await get('eng');
  assert.match(eng.text, /您目前是<strong>同仁/);
  assert.match(eng.text, /href="\/help" aria-current="page"/);
  assert.ok(!eng.text.includes('id="admin"'));
  assert.ok((await get('boss')).text.includes('id="admin"'));
});

test('深色模式：依 cookie 套用，只接受 light／dark', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const html = async (cookie) => (await fetch(`http://127.0.0.1:${server.address().port}/login`, { headers: { cookie } })).text();
  assert.match(await html('theme=dark'), /<html lang="zh-Hant" data-theme="dark">/);
  assert.match(await html('a=1; theme=light'), /data-theme="light"/);
  for (const c of ['', 'theme="><script>', 'theme=blue']) assert.match(await html(c), /<html lang="zh-Hant">/);
});
