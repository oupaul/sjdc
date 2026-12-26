// 績效系統拉資料用的金鑰：只存雜湊，原文僅在產生當下顯示一次
const crypto = require('node:crypto');
const { db, get, set } = require('./db');

const hash = (v) => crypto.createHash('sha256').update(v).digest();

function generate() {
  const key = crypto.randomBytes(32).toString('hex');
  set('perf_api_key', JSON.stringify({ hash: hash(key).toString('hex'), at: new Date().toLocaleString('sv-SE') }));
  return key;
}
const disable = () => db.prepare("DELETE FROM settings WHERE key='perf_api_key'").run();
const info = () => JSON.parse(get('perf_api_key') || 'null');
const verify = (key) => {
  const saved = info();
  return Boolean(saved) && crypto.timingSafeEqual(hash(key), Buffer.from(saved.hash, 'hex'));
};

module.exports = { generate, disable, info, verify };
