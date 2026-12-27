// 庫存系統的唯讀整合 API：零件欄邊打邊搜。金鑰只留在伺服器，瀏覽器不直接連庫存系統
const { db, get, set } = require('./db');

const fail = (message) => Object.assign(new Error(message), { expose: true });
const config = () => JSON.parse(get('inventory') || 'null');
const cache = new Map();
const CACHE_MS = 60 * 1000; // 庫存 API 每分鐘上限 60 次，全部使用者共用
const MESSAGES = {
  unauthorized: '金鑰不正確', key_expired: '金鑰已過期，請到庫存系統重新產生', ip_not_allowed: '庫存系統的來源 IP 名單沒有包含本系統',
  scope_not_allowed: '金鑰沒有「庫存（stock）」權限', integration_disabled: '庫存系統沒有啟用中的金鑰', rate_limited: '查詢太頻繁，請稍後再試',
};

async function request({ url, key }, path) {
  let res, body;
  try {
    res = await fetch(`${url}/api/integrations/v1${path}`, {
      headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    body = await res.json();
  } catch (e) {
    console.error('inventory request failed:', e.cause?.code || e.message);
    throw fail('連不到庫存系統，請確認網址與服務狀態');
  }
  if (!res.ok || !body?.ok) throw fail(MESSAGES[body?.error] || `庫存系統回應異常（${res.status}）`);
  return body;
}

// 連得上且有 stock 權限才儲存；金鑰留空代表沿用（換網址時不沿用，避免金鑰送到別的主機）
async function save({ url, key }) {
  const old = config();
  let parsed;
  try { parsed = new URL(url.trim()); } catch { throw fail('網址格式不正確'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw fail('網址需以 http:// 或 https:// 開頭，且不含帳號密碼與參數');
  }
  const next = { url: parsed.href.replace(/\/+$/, ''), key: key.trim() || (old?.url === parsed.href.replace(/\/+$/, '') ? old.key : '') };
  if (!/^[\x21-\x7e]{16,200}$/.test(next.key)) throw fail('請貼上庫存系統產生的金鑰');
  const ping = await request(next, '/ping');
  if (Array.isArray(ping.scopes) && !ping.scopes.includes('stock')) throw fail(MESSAGES.scope_not_allowed);
  set('inventory', JSON.stringify({ ...next, expires: String(ping.keyExpiresAt || '').slice(0, 10) }));
  cache.clear();
}

function remove() {
  db.prepare("DELETE FROM settings WHERE key='inventory'").run();
  cache.clear();
}

// 給設定頁顯示用，不含金鑰。到期前 14 天提醒
function info() {
  const c = config();
  if (!c) return null;
  return { url: c.url, expires: c.expires, soon: Boolean(c.expires) && Date.parse(c.expires) - Date.now() < 14 * 86400000 };
}

async function search(text) {
  const c = config();
  const q = text.trim().slice(0, 50);
  if (!c || q.length < 2) return [];
  const hit = cache.get(q);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.items;
  const body = await request(c, `/stock?${new URLSearchParams({ q, pageSize: '20' })}`);
  const items = (body.items || []).map((i) => ({
    partNumber: String(i.partNumber || ''), name: [i.partName, i.specification].filter(Boolean).join(' '),
    category: String(i.category || ''), available: Number(i.availableForSale) || 0, unit: String(i.unit || ''),
  }));
  if (cache.size >= 200) cache.clear();
  cache.set(q, { at: Date.now(), items });
  return items;
}

module.exports = { save, remove, info, search, config };
