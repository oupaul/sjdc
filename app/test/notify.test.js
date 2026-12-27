const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const sjdc = require('../src/sjdc');
let outcome = () => ({ status: '0' });
sjdc.call = async () => outcome();
const sso = require('../src/sso');
sso.enabled = () => true;
sso.config = () => ({ url: 'https://sjdc.test' });
sso.appToken = async () => 'app-token';
const app = require('../src/server');
const auth = require('../src/auth');
const mail = require('../src/mail');
const notify = require('../src/notify');
const { db, set } = require('../src/db');

test('通知：站內與寄信的對象、退回件數、寄信失敗不影響操作', async (t) => {
  const sent = [];
  let status = 202;
  const graph = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      sent.push({ url: req.url, auth: req.headers.authorization, message: JSON.parse(body).message });
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(status === 202 ? '' : '{"error":{"code":"ErrorAccessDenied"}}');
    });
  });
  const server = app.listen(0, '127.0.0.1');
  graph.listen(0, '127.0.0.1');
  t.after(() => { server.close(); graph.close(); });
  await Promise.all([server, graph].map((s) => new Promise((ok) => s.once('listening', ok))));
  process.env.GRAPH_URL = `http://127.0.0.1:${graph.address().port}`;

  const add = db.prepare('INSERT INTO users(user_id,name,email,role,enabled) VALUES(?,?,?,?,1)');
  add.run('me', '王一', 'me@corp.test', 'engineer');
  add.run('lead', '李主管', 'lead@corp.test', 'manager');
  add.run('boss', '管理', 'boss@corp.test', 'admin');
  db.prepare("INSERT INTO customers VALUES('C1','甲公司',1,'{}')").run();
  const data = { job_no: 'M2612-0001', cust_name: '甲公司', need: '機密內容', phone: '0900000000', start_date: '2026-12-01', start_time: '09:00', end_time: '10:00' };
  const id = Number(db.prepare("INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated) VALUES('draft','M2612-0001',',me,','甲公司','2026-12-01',?,'')").run(JSON.stringify(data)).lastInsertRowid);

  const as = async (user) => {
    const cookie = `sid=${auth.start(user)}`;
    const req = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
      return { status: r.status, text: await r.text() };
    };
    const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/new')).text)[1];
    return { req, post: (p, body = {}) => req(p, { _csrf: csrf, ...body }) };
  };
  const me = await as('me'), lead = await as('lead'), boss = await as('boss');
  const settle = () => new Promise((ok) => setTimeout(ok, 100));
  const inbox = async (who) => JSON.parse((await who.req('/notifications/poll')).text);
  const submitted = () => db.prepare('SELECT submitted FROM records WHERE id=?').get(id).submitted || '';

  assert.match((await boss.post('/admin/mail', { sender: 'bad' })).text, /格式不正確/);
  assert.match((await boss.post('/admin/mail', { sender: 'Notice@corp.test' })).text, /已儲存寄件信箱/);
  assert.strictEqual((await me.post('/admin/mail', { sender: 'x@y.tw' })).status, 403);

  await me.post(`/records/${id}/submit`);
  await settle();
  assert.deepStrictEqual(sent[0].message.toRecipients.map((r) => r.emailAddress.address).sort(), ['boss@corp.test', 'lead@corp.test']);
  assert.deepStrictEqual([sent[0].url, sent[0].auth], ['/v1.0/users/notice%40corp.test/sendMail', 'Bearer app-token']);
  assert.ok(sent[0].message.body.content.includes(`https://sjdc.test/records/${id}`));
  assert.ok(!/機密內容|0900000000/.test(JSON.stringify(sent[0].message)));
  assert.strictEqual((await inbox(lead)).unread, 1);
  assert.strictEqual((await inbox(me)).unread, 0);

  await lead.post(`/records/${id}/reject`, { submitted: submitted(), reason: '時間有誤' });
  await settle();
  assert.deepStrictEqual(sent[1].message.toRecipients.map((r) => r.emailAddress.address), ['me@corp.test']);
  assert.match((await me.req('/')).text, /被退回（1）<\/a>/);
  assert.ok((await me.req('/?src=rejected')).text.includes('M2612-0001'));
  assert.doesNotMatch((await lead.req('/')).text, /被退回（\d/);
  assert.ok((await me.req('/notifications')).text.includes('被退回，請修改'));
  assert.strictEqual((await inbox(me)).unread, 0); // 看過即已讀

  // 寄信失敗：操作照常完成，設定頁顯示原因
  status = 403;
  await me.post(`/records/${id}/submit`);
  await settle();
  assert.ok(submitted());
  assert.match((await boss.req('/admin')).text, /沒有用這個信箱寄信的權限/);
  assert.doesNotMatch((await me.req('/')).text, /被退回（\d/);

  status = 202;
  outcome = () => { throw new Error('timeout'); };
  await lead.post(`/records/${id}/push`, { submitted: submitted() });
  await settle();
  assert.match(notify.latest('boss')[0].text, /結果不明/);

  // 到期提醒 7 天內不重複
  set('inventory', JSON.stringify({ url: 'http://x', key: 'k', expires: new Date(Date.now() + 86400000).toLocaleDateString('sv-SE') }));
  notify.checkExpiry();
  notify.checkExpiry();
  assert.strictEqual(notify.latest('boss').filter((n) => n.text.includes('庫存系統金鑰')).length, 1);
  await settle();

  await boss.post('/admin/mail', { sender: '' });
  assert.strictEqual(mail.enabled(), false);
});
