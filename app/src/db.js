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

const get = (key) => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
const set = (key, value) => db.prepare(
  'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);

module.exports = { db, get, set };
