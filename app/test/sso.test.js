const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const TENANT = '11111111-1111-1111-1111-111111111111';
const CLIENT = '22222222-2222-2222-2222-222222222222';

// 假的 Entra：發 code、換 id_token，並依 Entra 的憑證規格檢查用戶端簽章與 PKCE
function assertionOk(p) {
  const cert = sso.certificate();
  const [h, c, sig] = String(p.get('client_assertion') || '').split('.');
  if (!sig || p.has('client_secret') || p.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') return false;
  const head = JSON.parse(Buffer.from(h, 'base64url')), claims = JSON.parse(Buffer.from(c, 'base64url'));
  const key = { key: new crypto.X509Certificate(cert.cert).publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
  return head.alg === 'PS256' && head['x5t#S256'] === cert.thumb && claims.iss === CLIENT && claims.sub === CLIENT && !!claims.jti
    && claims.aud === `${process.env.SSO_AUTHORITY}/${TENANT}/oauth2/v2.0/token`
    && crypto.verify('sha256', Buffer.from(`${h}.${c}`), key, Buffer.from(sig, 'base64url'));
}
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const codes = new Map();
let issuer, person = {};
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const idp = http.createServer((req, res) => {
  const url = new URL(req.url, issuer);
  const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname.endsWith('/openid-configuration')) {
    return json(200, {
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
      response_types_supported: ['code'], subject_types_supported: ['pairwise'], id_token_signing_alg_values_supported: ['RS256'],
    });
  }
  if (url.pathname.endsWith('/keys')) return json(200, { keys: [publicKey.export({ format: 'jwk' })] });
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const p = new URLSearchParams(body), saved = codes.get(p.get('code'));
    if (p.get('grant_type') === 'client_credentials') {
      const ok = assertionOk(p) && p.get('scope') === 'https://graph.microsoft.com/.default';
      return ok ? json(200, { access_token: 'app-token', token_type: 'Bearer', expires_in: 3600 }) : json(400, { error: 'invalid_client' });
    }
    codes.delete(p.get('code'));
    const challenge = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
    if (!saved || !assertionOk(p) || challenge !== saved.challenge) return json(400, { error: 'invalid_grant' });
    const now = Math.floor(Date.now() / 1000);
    const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: issuer, aud: CLIENT, sub: 's', iat: now, exp: now + 300, nonce: saved.nonce, ...saved.claims })}`;
    json(200, { access_token: 'a', token_type: 'Bearer', id_token: `${data}.${crypto.sign('sha256', Buffer.from(data), privateKey).toString('base64url')}` });
  });
});

const app = require('../src/server');
const auth = require('../src/auth');
const sso = require('../src/sso');
const { db } = require('../src/db');

const add = db.prepare('INSERT INTO users(user_id,name,email,role,enabled,pass) VALUES(?,?,?,?,?,?)');
add.run('boss', '管理', 'boss@corp.test', 'admin', 1, auth.hash('p'.repeat(12)));
add.run('amy', '小艾', 'amy@corp.test', 'engineer', 1, auth.hash('p'.repeat(12)));
add.run('gone', '離職', 'gone@corp.test', 'engineer', 0, null);

let base;
const fetchApp = (url, cookie, init) => fetch(base + url, { redirect: 'manual', headers: { cookie: cookie || '' }, ...init });
const sid = (r) => r.headers.getSetCookie().find((c) => /^sid=[a-f0-9]{64}/.test(c))?.split(';')[0];

async function signIn(claims, { tamper } = {}) {
  person = { tid: TENANT, ...claims };
  const start = await fetchApp('/auth/login');
  const flow = start.headers.getSetCookie()[0].split(';')[0];
  const ask = new URL(start.headers.get('location'));
  assert.strictEqual(ask.searchParams.get('redirect_uri'), 'http://localhost:3080/auth/callback');
  assert.strictEqual(ask.searchParams.get('code_challenge_method'), 'S256');
  const code = crypto.randomUUID();
  codes.set(code, { nonce: ask.searchParams.get('nonce'), challenge: ask.searchParams.get('code_challenge'), claims: person });
  const state = tamper === 'state' ? 'wrong' : ask.searchParams.get('state');
  const r = await fetchApp(`/auth/callback?code=${code}&state=${state}`, tamper === 'cookie' ? '' : flow);
  return { status: r.status, sid: sid(r), text: await r.text(), flow, url: `/auth/callback?code=${code}&state=${state}` };
}

test('M365 登入：對應、綁定與拒絕', async (t) => {
  await new Promise((ok) => idp.listen(0, '127.0.0.1', ok));
  process.env.SSO_AUTHORITY = `http://127.0.0.1:${idp.address().port}`;
  issuer = `${process.env.SSO_AUTHORITY}/${TENANT}/v2.0`;
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); idp.close(); });
  await new Promise((ok) => server.once('listening', ok));
  base = `http://127.0.0.1:${server.address().port}`;

  const cfg = { url: 'http://localhost:3080', tenant: TENANT, clientId: CLIENT };
  assert.throws(() => sso.save(cfg), /憑證/);
  sso.createCertificate();
  assert.throws(() => sso.save({ ...cfg, tenant: 'common' }), /GUID/);
  assert.throws(() => sso.save({ ...cfg, url: 'http://example.com' }), /https/);
  sso.save(cfg);
  assert.strictEqual(sso.enabled(), true);

  assert.strictEqual(await sso.appToken(), 'app-token');

  const amy = { oid: 'oid-amy', preferred_username: 'Amy@corp.test' };
  const ok = await signIn(amy);
  assert.strictEqual(ok.status, 302);
  assert.strictEqual((await fetchApp('/', ok.sid)).status, 200);
  assert.strictEqual(db.prepare("SELECT sso_oid FROM users WHERE user_id='amy'").get().sso_oid, 'oid-amy');
  // 同一個回呼網址不能重放
  assert.strictEqual((await fetchApp(ok.url, ok.flow)).status, 401);
  // 綁定後改了 UPN 仍認得；同 Email 的另一個帳號則拒絕
  assert.strictEqual((await signIn({ oid: 'oid-amy', preferred_username: 'new@corp.test' })).status, 302);
  assert.strictEqual((await signIn({ oid: 'oid-other', preferred_username: 'amy@corp.test' })).status, 401);
  assert.strictEqual((await signIn({ ...amy, tid: CLIENT })).status, 401);
  assert.strictEqual((await signIn({ oid: 'x', preferred_username: 'gone@corp.test' })).status, 401);
  assert.strictEqual((await signIn({ oid: 'x', preferred_username: 'nobody@corp.test' })).status, 401);
  assert.strictEqual((await signIn(amy, { tamper: 'state' })).status, 401);
  assert.strictEqual((await signIn(amy, { tamper: 'cookie' })).status, 401);

  // 啟用後密碼登入只剩管理員
  assert.strictEqual(auth.login('amy', 'p'.repeat(12)), null);
  assert.ok(auth.login('boss', 'p'.repeat(12)));
  assert.ok((await (await fetchApp('/login')).text()).includes('使用 Microsoft 365 登入'));

  // 下載的只有公開憑證；私鑰不出現在任何頁面
  const boss = `sid=${auth.login('boss', 'p'.repeat(12))}`;
  const page = await (await fetchApp('/admin', boss)).text();
  assert.ok(page.includes('已綁定 M365') && !page.includes('PRIVATE KEY'));
  const cer = await (await fetchApp('/admin/sso/sjdc-sso.cer', boss)).text();
  assert.ok(cer.startsWith('-----BEGIN CERTIFICATE-----') && !cer.includes('PRIVATE KEY'));
  assert.strictEqual((await fetchApp('/admin/sso/sjdc-sso.cer', ok.sid)).status, 403);
  sso.unbind('amy');
  assert.strictEqual((await fetchApp('/', ok.sid)).status, 302);

  sso.disable();
  assert.ok(auth.login('amy', 'p'.repeat(12)));
  assert.strictEqual((await fetchApp('/auth/login')).status, 401);
});
