// 其他系統拉資料用的金鑰：每個系統一把，只存雜湊，原文僅在產生當下顯示一次；各自限制可讀範圍與來源 IP
const crypto = require('node:crypto');
const net = require('node:net');
const { db, get } = require('./db');

const SCOPES = { tasks: '任務資料（績效）', customers: '客戶基本資料', contacts: '客戶聯絡人（姓名、電話）' };
const hash = (v) => crypto.createHash('sha256').update(v).digest('hex');
const now = () => new Date().toLocaleString('sv-SE');

db.exec(`CREATE TABLE IF NOT EXISTS api_keys(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, hash TEXT UNIQUE, scopes TEXT, ips TEXT,
  created TEXT, used TEXT, rejected TEXT)`);

// 舊版只有一把績效系統金鑰，搬進新表後照常可用
const old = JSON.parse(get('perf_api_key') || 'null');
if (old) {
  db.prepare('INSERT INTO api_keys(name,hash,scopes,ips,created,rejected) VALUES(?,?,?,?,?,?)')
    .run('績效系統', old.hash, '["tasks"]', get('perf_api_ips') || '[]', old.at, get('perf_api_rejected') || null);
}
db.exec("DELETE FROM settings WHERE key IN ('perf_api_key','perf_api_ips','perf_api_rejected')");

const row = (r) => r && { ...r, scopes: JSON.parse(r.scopes), ips: JSON.parse(r.ips), rejected: JSON.parse(r.rejected || 'null') };
const list = () => db.prepare('SELECT * FROM api_keys ORDER BY id').all().map(row);
const byId = (id) => row(db.prepare('SELECT * FROM api_keys WHERE id=?').get(Number(id) || 0));
const find = (key) => row(db.prepare('SELECT * FROM api_keys WHERE hash=?').get(hash(key)));
const used = (id) => db.prepare('UPDATE api_keys SET used=? WHERE id=?').run(now(), id);
const reject = (id, ip) => db.prepare('UPDATE api_keys SET rejected=? WHERE id=?').run(JSON.stringify({ ip, at: now() }), id);
const remove = (id) => db.prepare('DELETE FROM api_keys WHERE id=?').run(Number(id) || 0);

// 來源 IP 白名單：沒有任何項目代表不限制
const plain = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
const family = (ip) => (net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');

function parse(entry) {
  const [address, prefix, extra] = entry.split('/');
  const version = net.isIP(address);
  if (!version || extra !== undefined) return null;
  if (prefix === undefined) return { address };
  const bits = Number(prefix);
  return /^\d+$/.test(prefix) && bits >= 1 && bits <= (version === 4 ? 32 : 128) ? { address, bits } : null;
}

// 檢查表單內容；有任何錯誤就整筆不儲存
function fields({ name, scopes, ips }) {
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) return { error: '請填寫系統名稱' };
  const picked = Object.keys(SCOPES).filter((k) => [].concat(scopes || []).includes(k));
  if (picked.includes('contacts') && !picked.includes('customers')) picked.push('customers');
  if (!picked.length) return { error: '請至少勾選一項可讀資料' };
  const entries = [...new Set(String(ips || '').split(/[\s,、，]+/).filter(Boolean))];
  const bad = entries.filter((entry) => !parse(entry));
  if (bad.length) return { error: `IP 格式不正確，沒有儲存：${bad.join('、')}` };
  return { name: clean, scopes: JSON.stringify(picked), ips: JSON.stringify(entries) };
}

const secret = () => crypto.randomBytes(32).toString('hex');

function create(input) {
  const f = fields(input);
  if (f.error) return f;
  const key = secret();
  db.prepare('INSERT INTO api_keys(name,hash,scopes,ips,created) VALUES(?,?,?,?,?)').run(f.name, hash(key), f.scopes, f.ips, now());
  return { key, name: f.name };
}

function update(id, input) {
  const f = fields(input);
  if (f.error) return f;
  db.prepare('UPDATE api_keys SET name=?, scopes=?, ips=?, rejected=NULL WHERE id=?').run(f.name, f.scopes, f.ips, Number(id) || 0);
  return { name: f.name };
}

// 換新金鑰，名稱、範圍、IP 不變
function regenerate(id) {
  const key = secret();
  const done = db.prepare('UPDATE api_keys SET hash=?, created=?, used=NULL WHERE id=?').run(hash(key), now(), Number(id) || 0);
  return done.changes ? { key } : { error: '找不到這把金鑰' };
}

function allowed(list, ip) {
  if (!list.length) return true;
  if (!net.isIP(ip)) return false;
  const block = new net.BlockList();
  for (const { address, bits } of list.map(parse)) {
    if (bits === undefined) block.addAddress(address, family(address));
    else block.addSubnet(address, bits, family(address));
  }
  return block.check(ip, family(ip));
}

// 正式機經 Cloudflare Tunnel，連線都來自本機；只有本機連線才採信 CF-Connecting-IP
function clientIp(req) {
  const peer = plain(req.socket.remoteAddress);
  const forwarded = plain(req.headers['cf-connecting-ip']);
  return (peer === '::1' || peer.startsWith('127.')) && net.isIP(forwarded) ? forwarded : peer;
}

module.exports = { SCOPES, list, byId, find, used, reject, remove, create, update, regenerate, allowed, clientIp };
