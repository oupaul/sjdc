// 庫存系統的整合 API：查零件，以及送出入庫申請（扣帳在庫存系統由人確認）。金鑰只留在伺服器，瀏覽器不直接連庫存系統
const { db, get, set } = require('./db');

const fail = (message) => Object.assign(new Error(message), { expose: true });
const config = () => JSON.parse(get('inventory') || 'null');
let cached = null;
const CACHE_MS = 5 * 60 * 1000; // 庫存 API 每分鐘上限 60 次，全部使用者共用
const MAX_PAGES = 25; // 每頁 200，上限 5000 個料件
const MESSAGES = {
  unauthorized: '金鑰不正確', key_expired: '金鑰已過期，請到庫存系統重新產生', ip_not_allowed: '庫存系統的來源 IP 名單沒有包含本系統',
  scope_not_allowed: '金鑰沒有「庫存（stock）」權限', integration_disabled: '庫存系統沒有啟用中的金鑰', rate_limited: '查詢太頻繁，請稍後再試',
};

// 給 body 時用 POST。錯誤的 code 是庫存系統回的代碼
async function request({ url, key }, path, data) {
  let res, body;
  try {
    res = await fetch(`${url}/api/integrations/v1${path}`, {
      method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
      headers: { Authorization: `Bearer ${key}`, ...(data && { 'Content-Type': 'application/json' }) }, redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    body = await res.json();
  } catch (e) {
    console.error('inventory request failed:', e.cause?.code || e.message);
    throw fail('連不到庫存系統，請確認網址與服務狀態');
  }
  if (!res.ok || !body?.ok) throw Object.assign(fail(MESSAGES[body?.error] || `庫存系統回應異常（${res.status}）`), { code: body?.error });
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
  const requests = Array.isArray(ping.scopes) && ping.scopes.includes('requests');
  set('inventory', JSON.stringify({ ...next, requests, expires: String(ping.keyExpiresAt || '').slice(0, 10) }));
  cached = null;
}

function remove() {
  db.prepare("DELETE FROM settings WHERE key='inventory'").run();
  cached = null;
}

// 給設定頁顯示用，不含金鑰。到期前 14 天提醒
function info() {
  const c = config();
  if (!c) return null;
  return { url: c.url, requests: Boolean(c.requests), expires: c.expires, soon: Boolean(c.expires) && Date.parse(c.expires) - Date.now() < 14 * 86400000 };
}

// 整批抓回啟用中的料件，分類與關鍵字在瀏覽器端篩選（庫存 API 搜不到規格欄）。
// 多人同時開啟時共用同一次抓取；失敗不快取
function catalog() {
  const c = config();
  if (!c) return Promise.resolve([]);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.items;
  const items = load(c);
  cached = { at: Date.now(), items };
  items.catch(() => { if (cached?.items === items) cached = null; });
  return items;
}

async function load(c) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const body = await request(c, `/stock?${new URLSearchParams({ page: String(page), pageSize: '200' })}`);
    const items = body.items || [];
    all.push(...items.map((i) => ({
      partNumber: String(i.partNumber || ''), name: [i.partName, i.specification].filter(Boolean).join(' '),
      category: String(i.category || ''), barcode: String(i.barcode || ''),
      available: Number(i.availableForSale) || 0, unit: String(i.unit || ''),
    })));
    if (!items.length || all.length >= Number(body.total || 0)) break;
  }
  return all;
}

module.exports = { save, remove, info, catalog, config, request };
