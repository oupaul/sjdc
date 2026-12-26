// 績效系統拉資料用的金鑰：只存雜湊，原文僅在產生當下顯示一次；另可限制來源 IP
const crypto = require('node:crypto');
const net = require('node:net');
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

// 來源 IP 白名單：沒有任何項目代表不限制
const plain = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
const family = (ip) => (net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');
const ips = () => JSON.parse(get('perf_api_ips') || '[]');

function parse(entry) {
  const [address, prefix, extra] = entry.split('/');
  const version = net.isIP(address);
  if (!version || extra !== undefined) return null;
  if (prefix === undefined) return { address };
  const bits = Number(prefix);
  return /^\d+$/.test(prefix) && bits >= 1 && bits <= (version === 4 ? 32 : 128) ? { address, bits } : null;
}

// 回傳格式錯誤的項目；有任何錯誤就整批不儲存
function saveIps(text) {
  const list = [...new Set(String(text || '').split(/[\s,、，]+/).filter(Boolean))];
  const bad = list.filter((entry) => !parse(entry));
  if (!bad.length) {
    set('perf_api_ips', JSON.stringify(list));
    db.prepare("DELETE FROM settings WHERE key='perf_api_rejected'").run();
  }
  return bad;
}

function allowed(ip) {
  const list = ips();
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

const reject = (ip) => set('perf_api_rejected', JSON.stringify({ ip, at: new Date().toLocaleString('sv-SE') }));
const rejected = () => JSON.parse(get('perf_api_rejected') || 'null');

module.exports = { generate, disable, info, verify, ips, saveIps, allowed, clientIp, reject, rejected };
