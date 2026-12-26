// M365 (Entra ID) 單一租戶登入。驗證流程交給 openid-client，這裡只管設定與員工對應
const crypto = require('node:crypto');
const oidc = require('openid-client');
const { db, get, set } = require('./db');

if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'sso_oid')) {
  db.exec('ALTER TABLE users ADD COLUMN sso_oid TEXT');
}

// SSO_AUTHORITY 僅供測試指向本機假的登入服務
const authority = () => process.env.SSO_AUTHORITY || 'https://login.microsoftonline.com';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message) => Object.assign(new Error(message), { expose: true });

const config = () => JSON.parse(get('sso') || 'null');
const enabled = () => Boolean(config());
const redirectUri = (url) => `${url}/auth/callback`;

// 密鑰只寫不讀；留空代表沿用，但換租戶或應用程式時必須重填
function save({ url, tenant, clientId, secret }) {
  let parsed;
  try { parsed = new URL(String(url || '').trim()); } catch { throw fail('網站網址格式不正確'); }
  const local = parsed.protocol === 'http:' && parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !local) throw fail('網站網址需為 https://（測試可用 http://localhost）');
  const next = {
    url: parsed.origin,
    tenant: String(tenant || '').trim().toLowerCase(),
    clientId: String(clientId || '').trim().toLowerCase(),
    secret: String(secret || '').trim(),
  };
  if (!GUID.test(next.tenant)) throw fail('租戶 ID 需為 Entra 顯示的 GUID');
  if (!GUID.test(next.clientId)) throw fail('用戶端 ID 需為 Entra 顯示的 GUID');
  const old = config();
  if (!next.secret && old && old.tenant === next.tenant && old.clientId === next.clientId) next.secret = old.secret;
  if (!next.secret) throw fail('請填寫用戶端密鑰');
  // 常見錯誤：貼成「密鑰識別碼」而不是「值」
  if (GUID.test(next.secret)) throw fail('這看起來是密鑰識別碼，請貼上密鑰的「值」');
  set('sso', JSON.stringify(next));
}
const disable = () => db.prepare("DELETE FROM settings WHERE key='sso'").run();

let cached;
async function discover(cfg) {
  const key = `${authority()}|${cfg.tenant}|${cfg.clientId}|${cfg.secret}`;
  if (cached?.key !== key) {
    const insecure = authority().startsWith('http://127.0.0.1');
    const server = await oidc.discovery(new URL(`${authority()}/${cfg.tenant}/v2.0`), cfg.clientId, cfg.secret,
      undefined, insecure ? { execute: [oidc.allowInsecureRequests] } : undefined);
    cached = { key, server };
  }
  return cached.server;
}

// 進行中的登入：cookie 只放隨機代號，state 等留在伺服器端
const pending = new Map();
const TTL = 10 * 60000;

async function begin() {
  const cfg = config();
  if (!cfg) throw fail('尚未啟用 Microsoft 365 登入');
  const server = await discover(cfg);
  const flow = {
    verifier: oidc.randomPKCECodeVerifier(), state: oidc.randomState(), nonce: oidc.randomNonce(), at: Date.now(),
  };
  const url = oidc.buildAuthorizationUrl(server, {
    redirect_uri: redirectUri(cfg.url), scope: 'openid profile email',
    state: flow.state, nonce: flow.nonce, prompt: 'select_account',
    code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier), code_challenge_method: 'S256',
  });
  for (const [k, v] of pending) if (Date.now() - v.at > TTL) pending.delete(k);
  if (pending.size >= 1000) pending.delete(pending.keys().next().value);
  const id = crypto.randomBytes(32).toString('hex');
  pending.set(id, flow);
  return { id, url: url.href };
}

async function complete(id, originalUrl) {
  const cfg = config();
  const flow = pending.get(id);
  pending.delete(id); // 一次性
  if (!cfg || !flow || Date.now() - flow.at > TTL) throw fail('登入逾時，請重新登入');
  const current = new URL(originalUrl, cfg.url);
  if (current.searchParams.get('error')) throw fail('Microsoft 登入已取消或被拒絕');
  const tokens = await oidc.authorizationCodeGrant(await discover(cfg), current, {
    pkceCodeVerifier: flow.verifier, expectedState: flow.state, expectedNonce: flow.nonce, idTokenExpected: true,
  });
  return match(tokens.claims(), cfg.tenant);
}

// 首次用 UPN 對應員工 Email，之後認固定的 oid
function match(claims, tenant) {
  if (String(claims.tid || '').toLowerCase() !== tenant || !claims.oid) throw fail('此帳號不屬於公司的 Microsoft 365');
  const bound = db.prepare('SELECT user_id FROM users WHERE sso_oid=? AND enabled=1').get(claims.oid);
  if (bound) return bound.user_id;
  const upn = String(claims.preferred_username || '').trim().toLowerCase();
  const found = upn ? db.prepare('SELECT user_id, sso_oid FROM users WHERE lower(email)=? AND enabled=1').all(upn) : [];
  if (found.length !== 1) throw fail(`${upn || '此帳號'} 對不到啟用中的員工，請聯絡管理員`);
  if (found[0].sso_oid) throw fail('此員工已綁定另一個 Microsoft 365 帳號，請管理員解除綁定');
  db.prepare('UPDATE users SET sso_oid=? WHERE user_id=?').run(claims.oid, found[0].user_id);
  return found[0].user_id;
}

const unbind = (userId) => {
  db.prepare('UPDATE users SET sso_oid=NULL WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(userId);
};

module.exports = { config, enabled, save, disable, redirectUri, begin, complete, unbind, discover };
