const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
require('../src/server');
const parts = require('../src/parts');
const inventory = require('../src/inventory');
const { sync } = require('../src/stocksync');
const { db } = require('../src/db');

test('庫存申請：送出、不重複、確認／作廢／駁回／撤下', async (t) => {
  const remote = new Map();
  let down = false, scopes = ['stock'], posts = 0;
  const fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      const u = new URL(req.url, 'http://x');
      const p = u.pathname.replace('/api/integrations/v1', '');
      if (p === '/ping') return send(200, { ok: true, scopes });
      if (down) return send(500, { ok: false });
      if (p === '/requests' && req.method === 'POST') {
        posts += 1;
        const b = JSON.parse(raw);
        if (!remote.has(b.externalId)) remote.set(b.externalId, { ...b, status: 'pending' });
        return send(201, { ok: true });
      }
      if (p === '/requests') return send(200, { ok: true, items: u.searchParams.get('ids').split(',').filter((id) => remote.has(id)).map((externalId) => ({ externalId, ...remote.get(externalId) })) });
      const r = remote.get(p.split('/')[2]);
      if (!r) return send(404, { ok: false, error: 'request_not_found' });
      if (r.status !== 'done') r.status = 'cancelled';
      return send(200, { ok: true, request: { status: r.status } });
    });
  });
  fake.listen(0, '127.0.0.1');
  t.after(() => fake.close());
  await new Promise((ok) => fake.once('listening', ok));
  const url = `http://127.0.0.1:${fake.address().port}`;
  const key = 'invk_test_0123456789abcdef';

  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('me','王一','engineer',1)").run();
  const draft = (job) => Number(db.prepare(`INSERT INTO records(source,job_id,cust_name,owners,data,logged) VALUES('draft',?,'甲公司',',me,',?, '2026-12-01')`)
    .run(job, JSON.stringify({ parts: [{ name: '硬碟', qty: '2', partNumber: 'HDD-1', op: 'out' }] })).lastInsertRowid);
  const tasks = () => db.prepare('SELECT * FROM stock_tasks ORDER BY id').all();
  const last = () => tasks().at(-1);
  const theirs = (task) => remote.get(task.ext_id);

  // 金鑰沒有 requests 權限：不送
  await inventory.save({ url, key });
  draft('M2612-0001');
  parts.refresh();
  await sync();
  assert.strictEqual(posts, 0);

  scopes = ['stock', 'requests'];
  await inventory.save({ url, key });
  down = true; // 傳送失敗保留錯誤，之後用同一代號重送
  await sync();
  const extId = last().ext_id;
  assert.ok(last().remote_note && !last().remote);
  down = false;
  await sync();
  await sync();
  assert.deepStrictEqual([posts, last().ext_id, last().remote, remote.size], [1, extId, 'pending', 1]);
  assert.deepStrictEqual([theirs(last()).jobNo, theirs(last()).partNumber, theirs(last()).quantity, theirs(last()).engineer], ['M2612-0001', 'HDD-1', 2, '王一']);
  assert.throws(() => parts.mark(last(), true, '王一'), /庫存系統/);

  Object.assign(theirs(last()), { status: 'done', processedBy: '庫管' });
  await sync();
  assert.deepStrictEqual([Boolean(last().done), last().done_by], [true, '庫管（庫存系統）']);
  assert.throws(() => parts.mark(last(), false, '王一'), /作廢/);

  // 退回申請帶原申請代號
  parts.requestReturn(last(), { qty: '1', reason: '壞品', note: '' }, '王一');
  await sync();
  assert.deepStrictEqual([theirs(last()).op, theirs(last()).parentExternalId], ['return', tasks()[0].ext_id]);
  // 取消登記 → 庫存系統那邊也取消
  parts.cancel(last(), '王一');
  await sync();
  assert.strictEqual(theirs(last()).status, 'cancelled');

  theirs(tasks()[0]).status = 'pending'; // 庫存系統作廢
  await sync();
  assert.deepStrictEqual([tasks()[0].done, tasks()[0].remote], [null, 'pending']);

  Object.assign(theirs(tasks()[0]), { status: 'rejected', rejectReason: '料號打錯' });
  await sync();
  assert.deepStrictEqual([tasks()[0].remote, tasks()[0].remote_note], ['rejected', '料號打錯']);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE user_id='me' AND text LIKE '%駁回%'").get());
  parts.resend(tasks()[0], '王一');
  await sync();
  assert.strictEqual(tasks()[0].remote, 'pending');
  assert.notStrictEqual(tasks()[0].ext_id, extId);

  // 撤下時庫存系統其實已確認：以庫存系統為準
  const two = draft('M2612-0002');
  parts.refresh();
  await sync();
  const id = last().id;
  Object.assign(theirs(last()), { status: 'done', processedBy: '庫管' });
  db.prepare('UPDATE records SET logged=NULL WHERE id=?').run(two);
  parts.refresh();
  await sync();
  const revived = parts.find(id);
  assert.deepStrictEqual([revived.cancelled, revived.remote, Boolean(revived.done)], [null, 'done', true]);
});
