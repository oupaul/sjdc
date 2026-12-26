const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const { db } = require('../src/db');
const { applyActiveUsers } = require('../src/store');

const user = (id) => ({ user_id: id, user_name: id, user_isenabled: 'Y' });
const enabled = () => db.prepare('SELECT user_id FROM users WHERE enabled=1 ORDER BY user_id').all().map((u) => u.user_id);

test('清單外的員工停用並登出；異常清單不變更', () => {
  applyActiveUsers([user('boss'), user('a'), user('b')]);
  db.prepare("UPDATE users SET role='admin' WHERE user_id='boss'").run();
  db.prepare("INSERT INTO sessions VALUES('t','b','c',0)").run();

  applyActiveUsers([user('boss'), user('a')]);
  assert.deepStrictEqual(enabled(), ['a', 'boss']);
  assert.strictEqual(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
  assert.strictEqual(db.prepare('SELECT count(*) n FROM users').get().n, 3);

  assert.throws(() => applyActiveUsers([]));
  assert.throws(() => applyActiveUsers([user('a')]));
  assert.deepStrictEqual(enabled(), ['a', 'boss']);
});
