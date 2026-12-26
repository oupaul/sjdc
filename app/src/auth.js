// 密碼登入與 session。啟用 M365 SSO 後，密碼登入只留給管理員備援
const crypto = require('node:crypto');
const { db } = require('./db');
const sso = require('./sso');

const hash = (password, salt = crypto.randomBytes(16).toString('hex')) =>
  `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;

function verify(password, stored) {
  if (!stored) return false;
  const [salt] = stored.split(':');
  return crypto.timingSafeEqual(Buffer.from(hash(password, salt)), Buffer.from(stored));
}

const fails = new Map();
function login(userId, password) {
  const key = userId.toLowerCase();
  const f = fails.get(key);
  if (f && f.n >= 5 && Date.now() - f.at < 15 * 60000) return null;
  const user = db.prepare('SELECT * FROM users WHERE lower(user_id)=? AND enabled=1').get(key);
  if (!user || !verify(password, user.pass) || (sso.enabled() && user.role !== 'admin')) {
    fails.set(key, { n: f && Date.now() - f.at < 15 * 60000 ? f.n + 1 : 1, at: Date.now() });
    return null;
  }
  fails.delete(key);
  return start(user.user_id);
}

function start(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run(token, userId, crypto.randomBytes(16).toString('hex'), Date.now() + 8 * 3600000);
  return token;
}

const cookie = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];

function session(req, res, next) {
  const token = cookie(req);
  const row = token && db.prepare(`SELECT u.user_id, u.name, u.role, s.csrf FROM sessions s
    JOIN users u USING(user_id) WHERE s.token=? AND s.expires>? AND u.enabled=1`).get(token, Date.now());
  if (!row) return res.redirect('/login');
  if (req.method === 'POST' && req.body?._csrf !== row.csrf) return res.status(403).send('請重新整理頁面後再試');
  req.user = res.locals.user = row;
  res.locals.csrf = row.csrf;
  next();
}

const logout = (req) => { const t = cookie(req); if (t) db.prepare('DELETE FROM sessions WHERE token=?').run(t); };

module.exports = { hash, login, start, logout, session };
