// 給其他系統拉資料的唯讀 API：只讀本地資料庫，不呼叫筋斗雲、不扣額度
const express = require('express');
const { db, get } = require('./db');
const tasks = require('./tasks');
const apikey = require('./apikey');

const router = express.Router();
const str = (v) => (typeof v === 'string' ? v : '');
const isDate = (v) => /^20\d\d-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
// 金鑰在管理頁產生；沒有任何金鑰就視為未啟用
router.use((req, res, next) => {
  if (!apikey.list().length) return res.status(404).json({ error: 'API 未啟用' });
  const [, key] = /^Bearer (\S+)$/.exec(str(req.headers.authorization)) || [];
  const found = key && apikey.find(key);
  if (!found) return res.status(401).json({ error: '金鑰錯誤' });
  // 金鑰正確才檢查與記錄來源，避免紀錄被網路掃描洗掉
  const ip = apikey.clientIp(req);
  if (!apikey.allowed(found.ips, ip)) {
    apikey.reject(found.id, ip);
    return res.status(403).json({ error: '來源 IP 未在允許名單' });
  }
  apikey.used(found.id);
  res.set('Cache-Control', 'no-store');
  req.apiScopes = found.scopes;
  next();
});
const scope = (name) => (req, res, next) =>
  (req.apiScopes.includes(name) ? next() : res.status(403).json({ error: '這把金鑰沒有讀取此資料的權限' }));

// 聯絡人是個資，金鑰另外開放才回傳
const customer = (c, contacts) => {
  const d = JSON.parse(c.json);
  return {
    id: c.cust_id, name: c.name, address: d.address || '', category: d.cust_class || '', enabled: Boolean(c.enabled),
    ...(contacts && { contacts: d.contacts || [] }),
  };
};
const syncedAt = () => get('cust_synced') || '';

router.get('/customers', scope('customers'), (req, res) => {
  const q = str(req.query.q).trim();
  const rows = db.prepare(`SELECT * FROM customers ${q ? 'WHERE instr(name,?)>0 OR instr(cust_id,?)>0' : ''} ORDER BY name, cust_id`)
    .all(...(q ? [q, q] : []));
  const contacts = req.apiScopes.includes('contacts');
  res.json({ syncedAt: syncedAt(), count: rows.length, customers: rows.map((c) => customer(c, contacts)) });
});

router.get('/customers/:id', scope('customers'), (req, res) => {
  const row = db.prepare('SELECT * FROM customers WHERE cust_id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '沒有這個客戶' });
  res.json({ syncedAt: syncedAt(), customer: customer(row, req.apiScopes.includes('contacts')) });
});

router.get('/performance-tasks', scope('tasks'), (req, res) => {
  const from = str(req.query.from), to = str(req.query.to);
  if (!(isDate(from) && isDate(to) && from <= to)) return res.status(400).json({ error: 'from、to 需為 YYYY-MM-DD 且起日不晚於迄日' });
  const who = [].concat(req.query.who || []).map(str).filter(Boolean);
  const known = db.prepare('SELECT name FROM users').all().map((u) => u.name);
  const result = tasks.build({ from, to, who, basis: 'task', by: 'assign' }, known);
  const count = new Map();
  for (const r of result.rows) count.set(r[3], (count.get(r[3]) || 0) + 1);
  const dates = result.rows.map((r) => r[10]).filter(Boolean).sort();
  res.json({
    from, to,
    lastSynced: db.prepare('SELECT max(synced) last FROM jobs').get().last || '',
    firstDate: dates[0] || '',
    lastDate: dates.at(-1) || '',
    tasks: new Set(result.rows.map((r) => r[0])).size,
    people: [...count].map(([name, rows]) => ({ name, rows })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')),
    issues: result.issues.map((x) => ({ id: x.id, text: x.text })),
    noForm: result.noForm.length,
    rows: result.rows.map((r) => Object.fromEntries(tasks.HEADERS.map((h, i) => [h, r[i]]))),
  });
});

module.exports = router;
