// 通知：一定寫進站內通知；有設定寄件信箱時另外寄信。寄信在背景進行，失敗不影響原本的操作
const { db } = require('./db');
const perm = require('./perm');
const mail = require('./mail');
const sso = require('./sso');

db.exec(`CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, text TEXT, link TEXT, at TEXT, read INTEGER DEFAULT 0)`);

const users = () => db.prepare('SELECT user_id, name, role, email FROM users WHERE enabled=1').all();
const reviewers = () => users().filter((u) => perm.forUser(u).review).map((u) => u.user_id);
const admins = () => users().filter((u) => u.role === 'admin').map((u) => u.user_id);

// 信件與通知只放叫修編號、客戶名稱與連結
function send(userIds, text, link) {
  const active = new Map(users().map((u) => [u.user_id, u]));
  const targets = [...new Set(userIds)].filter((id) => active.has(id));
  const insert = db.prepare('INSERT INTO notifications(user_id,text,link,at) VALUES(?,?,?,?)');
  const at = new Date().toLocaleString('sv-SE');
  for (const id of targets) insert.run(id, text, link, at);
  const to = targets.map((id) => active.get(id).email).filter(Boolean);
  if (!mail.enabled()) return Promise.resolve();
  return mail.send(to, `【維護記錄系統】${text}`, `${text}\n\n${sso.config().url}${link}\n`).catch(() => {});
}

// 金鑰與憑證快到期時提醒管理員；同一件事 7 天內不重複
function checkExpiry() {
  const soon = (date, days) => date && Date.parse(date) - Date.now() < days * 86400000;
  const inventory = require('./inventory').info();
  const cert = sso.certificate();
  const due = [];
  if (soon(inventory?.expires, 14)) due.push(`庫存系統金鑰即將到期（${inventory.expires}），請到庫存系統重新產生`);
  if (soon(cert?.expires, 30)) due.push(`Microsoft 365 憑證即將到期（${cert.expires}），請重新產生並上傳到 Entra`);
  const since = new Date(Date.now() - 7 * 86400000).toLocaleString('sv-SE');
  for (const text of due) {
    if (!db.prepare('SELECT 1 FROM notifications WHERE text=? AND at>?').get(text, since)) send(admins(), text, '/admin');
  }
}

const unread = (userId) => db.prepare('SELECT count(*) n FROM notifications WHERE user_id=? AND read=0').get(userId).n;
const latest = (userId, onlyUnread = false) => db.prepare(
  `SELECT id, text, link, at, read FROM notifications WHERE user_id=?${onlyUnread ? ' AND read=0' : ''} ORDER BY id DESC LIMIT 50`).all(userId);
const markRead = (userId) => db.prepare('UPDATE notifications SET read=1 WHERE user_id=?').run(userId);

module.exports = { send, reviewers, admins, checkExpiry, unread, latest, markRead };
