const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { backup } = require('../src/backup');

test('備份可讀取、同日覆蓋、只保留 14 份', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-bk-'));
  const source = path.join(dir, 'live.db');
  const db = new DatabaseSync(source);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES(1)');
  for (let i = 1; i <= 16; i++) backup(source, dir, `2026-01-${String(i).padStart(2, '0')}`);
  db.exec('INSERT INTO t VALUES(2)');
  const last = backup(source, dir, '2026-01-16');
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('sjdc-')).sort();
  assert.strictEqual(files.length, 14);
  assert.strictEqual(files[0], 'sjdc-2026-01-03.db');
  assert.strictEqual(new DatabaseSync(last).prepare('SELECT count(*) n FROM t').get().n, 2);
  db.close();
});
