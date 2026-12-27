// M365 (Entra ID) 單一租戶登入。驗證流程交給 openid-client，這裡只管設定、憑證與員工對應
// 用憑證向 Entra 證明身分（不使用用戶端密鑰）：私鑰留在本機，只把公開憑證上傳到 Entra
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
const certificate = () => JSON.parse(get('sso_cert') || 'null');
const enabled = () => Boolean(config() && certificate());
const redirectUri = (url) => `${url}/auth/callback`;

// Node 沒有內建簽發憑證，借用系統的 openssl；重新產生後舊憑證立即失效
function createCertificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-cert-'));
  try {
    const keyFile = path.join(dir, 'key.pem'), certFile = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '730',
      '-subj', '/CN=sjdc-sso', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
    const cert = fs.readFileSync(certFile, 'utf8');
    const x = new crypto.X509Certificate(cert);
    set('sso_cert', JSON.stringify({
      key: fs.readFileSync(keyFile, 'utf8'), cert,
      thumb: crypto.createHash('sha256').update(x.raw).digest('base64url'),
      fingerprint: x.fingerprint.replaceAll(':', ''), // Entra 入口網站顯示的 SHA-1 指紋
      expires: new Date(x.validTo).toLocaleDateString('sv-SE'),
    }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function save({ url, tenant, clientId }) {
  let parsed;
  try { parsed = new URL(String(url || '').trim()); } catch { throw fail('網站網址格式不正確'); }
  const local = parsed.protocol === 'http:' && parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !local) throw fail('網站網址需為 https://（測試可用 http://localhost）');
  const next = {
    url: parsed.origin,
    tenant: String(tenant || '').trim().toLowerCase(),
    clientId: String(clientId || '').trim().toLowerCase(),
  };
  if (!GUID.test(next.tenant)) throw fail('租戶 ID 需為 Entra 顯示的 GUID');
  if (!GUID.test(next.clientId)) throw fail('用戶端 ID 需為 Entra 顯示的 GUID');
  if (!certificate()) throw fail('請先產生憑證並上傳到 Entra');
  set('sso', JSON.stringify(next));
}
const disable = () => db.prepare("DELETE FROM settings WHERE key='sso'").run();

// Entra 要求 PS256、以 x5t#S256 指明憑證，aud 為租戶的 token 端點
async function clientAuth(cfg, cert) {
  const der = crypto.createPrivateKey(cert.key).export({ type: 'pkcs8', format: 'der' });
  const key = await crypto.webcrypto.subtle.importKey('pkcs8', der, { name: 'RSA-PSS', hash: 'SHA-256' }, false, ['sign']);
  return oidc.PrivateKeyJwt(key, {
    [oidc.modifyAssertion]: (header, payload) => {
      header.typ = 'JWT';
      header['x5t#S256'] = cert.thumb;
      payload.aud = `${authority()}/${cfg.tenant}/oauth2/v2.0/token`;
    },
  });
}

let cached;
async function discover(cfg) {
  const cert = certificate();
  if (!cert) throw fail('請先產生憑證');
  const key = `${authority()}|${cfg.tenant}|${cfg.clientId}|${cert.thumb}`;
  if (cached?.key !== key) {
    const insecure = authority().startsWith('http://127.0.0.1');
    const server = await oidc.discovery(new URL(`${authority()}/${cfg.tenant}/v2.0`), cfg.clientId, undefined,
      await clientAuth(cfg, cert), insecure ? { execute: [oidc.allowInsecureRequests] } : undefined);
    cached = { key, server };
  }
  return cached.server;
}

// 系統自己向 Graph 取得權杖（寄通知信用），同樣以憑證驗證
let app;
async function appToken() {
  const cfg = config();
  if (!enabled()) throw fail('尚未啟用 Microsoft 365 登入');
  const server = await discover(cfg);
  if (app?.server !== server || Date.now() > app.until) {
    const tokens = await oidc.clientCredentialsGrant(server, { scope: 'https://graph.microsoft.com/.default' });
    app = { server, token: tokens.access_token, until: Date.now() + Math.max((tokens.expires_in || 300) - 60, 0) * 1000 };
  }
  return app.token;
}

// 進行中的登入：cookie 只放隨機代號，state 等留在伺服器端
const pending = new Map();
const TTL = 10 * 60000;

async function begin() {
  const cfg = config();
  if (!enabled()) throw fail('尚未啟用 Microsoft 365 登入');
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

module.exports = { config, certificate, createCertificate, enabled, save, disable, redirectUri, begin, complete, unbind, discover, appToken };
