const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(dir, 'sjdc.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS users(
  user_id TEXT PRIMARY KEY, name TEXT, email TEXT, enabled INTEGER DEFAULT 1,
  role TEXT DEFAULT 'engineer', pass TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT, csrf TEXT, expires INTEGER);
CREATE TABLE IF NOT EXISTS customers(cust_id TEXT PRIMARY KEY, name TEXT, enabled INTEGER, json TEXT);
CREATE TABLE IF NOT EXISTS records(
  id INTEGER PRIMARY KEY, source TEXT, reply_id TEXT UNIQUE, job_id TEXT, owners TEXT,
  cust_name TEXT, call_date TEXT, data TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
`);

// logged：草稿內容已登錄到筋斗雲的時間，清單預設隱藏
if (!db.prepare('PRAGMA table_info(records)').all().some((c) => c.name === 'logged')) db.exec('ALTER TABLE records ADD COLUMN logged TEXT');
// pushed：草稿送到筋斗雲的時間；'unknown' 代表送出結果不明
if (!db.prepare('PRAGMA table_info(records)').all().some((c) => c.name === 'pushed')) db.exec('ALTER TABLE records ADD COLUMN pushed TEXT');
// submitted：送審時間（ISO），審核時比對，內容變動就要重看；rejected：最近一次退回的人與原因
for (const name of ['submitted', 'rejected']) {
  if (!db.prepare('PRAGMA table_info(records)').all().some((c) => c.name === name)) db.exec(`ALTER TABLE records ADD COLUMN ${name} TEXT`);
}

// 草稿登錄狀態：confirmed＝同步時在筋斗雲比對到；cloud_no、logged_by＝人工標記時填的任務編號與人員
if (!db.prepare('PRAGMA table_info(records)').all().some((c) => c.name === 'confirmed')) {
  for (const name of ['confirmed', 'cloud_no', 'logged_by']) db.exec(`ALTER TABLE records ADD COLUMN ${name} TEXT`);
  // 之前由同步自動標記的草稿，補上已確認
  db.exec(`UPDATE records SET confirmed=logged WHERE source='draft' AND logged IS NOT NULL AND pushed IS NOT NULL
    AND job_id IN (SELECT job_id FROM records WHERE source='cloud')`);
}

const get = (key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
const set = (key, value) => db.prepare(
  'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);

module.exports = { db, get, set };
