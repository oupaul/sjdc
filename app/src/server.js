const path = require('node:path');
const express = require('express');
const { db, get, set } = require('./db');
const auth = require('./auth');
const store = require('./store');
const attendance = require('./attendance');
const parttime = require('./parttime');
const tasks = require('./tasks');
const apikey = require('./apikey');
const perm = require('./perm');
const sso = require('./sso');
const { toXlsx } = require('./xlsx');
const { KEYS, compute, replyText } = require('./fields');
const push = require('./push');
const site = require('./site');
const inventory = require('./inventory');
const mail = require('./mail');
const notify = require('./notify');
const audit = require('./audit');
const parts = require('./parts');
const importer = require('./importer');
const stocksync = require('./stocksync');

const app = express();
app.locals.statusOf = (r) => (r.source === 'cloud' ? '筋斗雲' : r.confirmed ? '已確認' : r.logged ? '人工標記' : r.pushed ? '已送出' : r.submitted ? '待審核' : r.rejected ? '已退回' : '草稿');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cache-Control': 'no-store',
  });
  res.locals.user = null;
  // 外觀：使用者選過淺色或深色才有 cookie，否則跟隨裝置設定
  res.locals.theme = /(?:^|;\s*)theme=(light|dark)/.exec(req.headers.cookie || '')?.[1] || '';
  res.locals.tabTitle = site.title();
  res.locals.tabIcon = site.icon()?.v;
  next();
});
// 分頁圖示在登入頁就要顯示，不需登入
app.get('/site-icon', (req, res) => {
  const icon = site.icon();
  if (!icon) return res.status(404).end();
  res.type(icon.type).send(Buffer.from(icon.data, 'base64'));
});
app.use(express.static(path.join(__dirname, '..', 'public')));
// 匯入頁要帶整個 Excel 檔，放寬上限；其他頁面維持 200kb
app.use('/import', express.urlencoded({ extended: false, limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));

const str = (v) => (typeof v === 'string' ? v : '');
const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';

const loginPage = (res, error = '') => res.status(error ? 401 : 200).render('login', { error, sso: sso.enabled() });
const sessionCookie = (token) => `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${secure}`;
app.get('/login', (req, res) => loginPage(res));
app.post('/login', (req, res) => {
  const token = auth.login(str(req.body.user_id).trim(), str(req.body.password));
  const who = { user_id: str(req.body.user_id).trim() };
  who.name = db.prepare('SELECT name FROM users WHERE lower(user_id)=?').get(who.user_id.toLowerCase())?.name;
  audit.write(req, { user: who, action: '密碼登入', ok: Boolean(token) });
  if (!token) return loginPage(res, '帳號或密碼錯誤（連錯 5 次需等 15 分鐘）');
  res.set('Set-Cookie', sessionCookie(token));
  res.redirect('/');
});

// Microsoft 365 登入
const flowCookie = (value, age) => `sso=${value}; HttpOnly; SameSite=Lax; Path=/auth; Max-Age=${age}${secure}`;
const ssoError = (res, e) => {
  if (!e.expose) console.error('sso failed:', e.code || e.message, e.cause?.error || e.error || '');
  loginPage(res, e.expose ? e.message : 'Microsoft 365 登入失敗，請再試一次或聯絡管理員');
};
app.get('/auth/login', async (req, res) => {
  try {
    const { id, url } = await sso.begin();
    res.set('Set-Cookie', flowCookie(id, 600));
    res.redirect(url);
  } catch (e) { ssoError(res, e); }
});
app.get('/auth/callback', async (req, res) => {
  try {
    const id = /(?:^|;\s*)sso=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
    const userId = await sso.complete(id, req.originalUrl);
    audit.write(req, { user: db.prepare('SELECT user_id, name FROM users WHERE user_id=?').get(userId), action: 'M365 登入' });
    res.set('Set-Cookie', [sessionCookie(auth.start(userId)), flowCookie('', 0)]);
    res.redirect('/');
  } catch (e) {
    audit.write(req, { action: 'M365 登入', detail: e.expose ? e.message : '驗證失敗', ok: false });
    ssoError(res, e);
  }
});

// 系統對系統的 API 用 token 驗證，需放在登入檢查之前
app.use('/api/v1', require('./api'));

app.use(auth.session);
app.use((req, res, next) => {
  req.user.perm = res.locals.can = perm.forUser(req.user);
  res.locals.path = req.path;
  res.locals.roles = perm.ROLES;
  res.locals.unread = notify.unread(req.user.user_id);
  res.locals.stockPending = parts.pending(req.user.user_id, req.user.perm.stockAll);
  res.locals.rejectedCount = db.prepare(`SELECT count(*) n FROM records WHERE ${SOURCES.rejected.where} AND instr(owners, ?)>0`).get(`,${req.user.user_id},`).n;
  res.locals.pending = req.user.perm.review ? db.prepare('SELECT count(*) n FROM records WHERE submitted IS NOT NULL').get().n : 0;
  next();
});
app.use(audit.middleware);
const deny = (res) => res.status(403).send('沒有權限');
// need('tasks')：勾選項目需開啟、範圍項目不可為「不開放」
const need = (...keys) => (req, res, next) =>
  (keys.every((k) => req.user.perm[k] && req.user.perm[k] !== 'none') ? next() : deny(res));
const isOwner = (req, r) => r.owners.includes(`,${req.user.user_id},`);
const canEdit = (req, r) => r.source === 'draft' && req.user.perm.create && (req.user.role === 'admin' || isOwner(req, r));
app.post('/logout', (req, res) => { auth.logout(req); res.redirect('/login'); });

// 範圍為「自己」時，只能看到指派給自己或自己建立的紀錄
function findRecord(req) {
  const r = db.prepare('SELECT * FROM records WHERE id=?').get(Number(req.params.id) || 0);
  if (!r) return null;
  // 審核人員要看得到送審中與已送出的草稿，不受查詢範圍限制
  const reviewing = req.user.perm.review && r.source === 'draft' && (r.submitted || r.pushed);
  if (!reviewing && (req.user.perm.records === 'none' || (req.user.perm.records !== 'all' && !isOwner(req, r)))) return null;
  return { ...r, data: JSON.parse(r.data) };
}

// 紀錄清單的來源篩選；預設不列出已登錄的草稿
const SOURCES = {
  '': { label: '全部（不含已確認、人工標記）', where: 'logged IS NULL' },
  cloud: { label: '筋斗雲', where: "source='cloud'" },
  draft: { label: '草稿', where: "source='draft' AND logged IS NULL" },
  confirmed: { label: '已確認', where: "source='draft' AND confirmed IS NOT NULL" },
  manual: { label: '人工標記（未確認）', where: "source='draft' AND logged IS NOT NULL AND confirmed IS NULL" },
  rejected: { label: '被退回（我的）', where: "source='draft' AND rejected IS NOT NULL AND submitted IS NULL AND pushed IS NULL AND logged IS NULL" },
};

// 沒有紀錄查詢權限的人，首頁導向第一個可用的功能
app.get('/', (req, res) => {
  const can = req.user.perm;
  if (can.records === 'none') {
    const to = [['/new', can.create], ['/attendance', can.attendance !== 'none'], ['/parttime', can.parttime !== 'none'],
      ['/tasks', can.tasks], ['/sync', can.syncData]].find(([, ok]) => ok);
    return to ? res.redirect(to[0]) : deny(res);
  }
  const q = str(req.query.q).trim(), from = str(req.query.from), to = str(req.query.to);
  const src = Object.hasOwn(SOURCES, str(req.query.src)) ? str(req.query.src) : '';
  const page = Math.max(1, Number(req.query.page) || 1);
  const where = [SOURCES[src].where], args = [];
  if (can.records !== 'all' || src === 'rejected') { where.push('instr(owners, ?)>0'); args.push(`,${req.user.user_id},`); }
  if (q) { where.push('(instr(cust_name,?)>0 OR instr(job_id,?)>0 OR instr(data,?)>0)'); args.push(q, q, q); }
  if (from) { where.push('call_date>=?'); args.push(from); }
  if (to) { where.push('call_date<=?'); args.push(to); }
  const w = where.join(' AND ');
  const total = db.prepare(`SELECT count(*) n FROM records WHERE ${w}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM records WHERE ${w} ORDER BY call_date DESC, id DESC LIMIT 50 OFFSET ?`)
    .all(...args, (page - 1) * 50).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  res.render('list', { rows, total, page, q, from, to, src, SOURCES });
});

// 草稿在目前狀態下，這個人可以做哪些事
function actions(req, r) {
  const draft = r.source === 'draft', own = draft && canEdit(req, r), review = draft && Boolean(req.user.perm.review);
  const open = !r.pushed && !r.submitted;
  return {
    edit: own && open,
    manage: own && !r.submitted, // 標記已登錄、刪除
    submit: own && open && !r.logged && !review,
    withdraw: own && !r.pushed && Boolean(r.submitted),
    // 審核人員：核准別人送審的，或直接送出自己的
    push: review && !r.pushed && !r.logged && (Boolean(r.submitted) || isOwner(req, r)),
    reject: review && !r.pushed && Boolean(r.submitted),
    reset: review && r.pushed === 'unknown',
  };
}

app.get('/records/:id', (req, res) => {
  if (req.user.perm.records === 'none' && !req.user.perm.review) return deny(res);
  const r = findRecord(req);
  if (!r) return res.status(404).send('查無紀錄');
  const may = actions(req, r);
  // 人工標記的編號若對到別家客戶，提醒是否填錯
  const mismatch = r.cloud_no && !r.confirmed
    ? db.prepare("SELECT cust_name FROM records WHERE source='cloud' AND job_id=? AND cust_name<>?").get(r.cloud_no, r.cust_name)?.cust_name : '';
  res.render('detail', { r, may, mismatch, ops: parts.OPS, history: r.source === 'draft' ? parts.history(r.id) : [], error: str(req.query.error), similar: may.push ? push.similar(r) : null,
    reply: replyText(r.data) });
});

app.get('/stock-tasks', async (req, res) => {
  parts.refresh(); // 同步任務後才確認的草稿在這裡補列
  await stocksync.sync();
  const done = req.query.done === '1', all = req.user.perm.stockAll;
  res.locals.stockPending = parts.pending(req.user.user_id, all);
  res.render('stock', { rows: parts.list(req.user.user_id, all, done), done, all, auto: Boolean(inventory.config()?.requests), labels: parts.LABELS, reasons: parts.REASONS, error: str(req.query.error) });
});
// 只能動自己的項目；有「出庫確認（全部）」可動全部
function stockAction(name, run) {
  app.post(`/stock-tasks/:id/${name}`, (req, res) => {
    const t = parts.find(Number(req.params.id) || 0);
    if (!t || (!req.user.perm.stockAll && t.user_id !== req.user.user_id)) return res.status(404).send('查無項目');
    res.locals.auditNote = `${t.job_no} ${t.part_no} ${t.name} x ${t.qty}`;
    try {
      res.redirect(run(req, t, (text) => { res.locals.auditNote += text; }));
      stocksync.sync();
    } catch (e) {
      if (!e.expose) throw e;
      res.redirect(`/stock-tasks?${new URLSearchParams({ done: t.done ? '1' : '', error: e.message })}`);
    }
  });
}
stockAction('done', (req, t, note) => {
  const done = req.body.done === '1';
  parts.mark(t, done, req.user.name);
  note(`（${done ? '已處理' : '改回待處理'}）`);
  return done ? '/stock-tasks' : '/stock-tasks?done=1';
});
stockAction('return', (req, t, note) => {
  parts.requestReturn(t, { qty: str(req.body.qty), reason: str(req.body.reason), note: str(req.body.note) }, req.user.name);
  note(`　退回 ${str(req.body.qty)}，${str(req.body.reason)}`);
  if (t.user_id !== req.user.user_id) notify.send([t.user_id], `${t.job_no} ${t.cust_name} 有料件待退回處理`, '/stock-tasks');
  return '/stock-tasks';
});
stockAction('cancel', (req, t) => { parts.cancel(t, req.user.name); return '/stock-tasks'; });
stockAction('resend', (req, t) => { parts.resend(t, req.user.name); return '/stock-tasks'; });

app.get('/help', (req, res) => res.render('help', { perms: perm.table(), SCOPED: perm.SCOPED, FLAGS: perm.FLAGS, SCOPES: perm.SCOPES }));

app.get('/audit', (req, res) => {
  if (req.user.perm.role !== 'admin') return deny(res);
  const f = { from: str(req.query.from), to: str(req.query.to), user: str(req.query.user).trim(), q: str(req.query.q).trim() };
  const page = Math.max(1, Number(req.query.page) || 1);
  res.render('audit', { ...audit.search({ ...f, page }), f, page });
});

app.get('/notifications', (req, res) => {
  const rows = notify.latest(req.user.user_id);
  notify.markRead(req.user.user_id);
  res.locals.unread = 0;
  res.render('notifications', { rows });
});
app.get('/notifications/poll', (req, res) => {
  res.json({ unread: notify.unread(req.user.user_id), items: notify.latest(req.user.user_id, true).slice(0, 3) });
});

app.get('/review', need('review'), (req, res) => {
  const rows = db.prepare('SELECT * FROM records WHERE submitted IS NOT NULL ORDER BY submitted').all()
    .map((r) => ({ ...r, data: JSON.parse(r.data) }));
  res.render('review', { rows });
});

// 草稿的各項動作：先確認目前狀態允許，再執行
function action(name, permission, run) {
  app.post(`/records/:id/${name}`, need(permission), async (req, res) => {
    const r = findRecord(req);
    if (!r || !actions(req, r)[{ logged: 'manage', delete: 'manage', 'push-reset': 'reset' }[name] || name]) {
      return res.status(404).send('目前狀態無法執行這個動作');
    }
    try {
      // 送審後內容若有變動（撤回再送審），審核畫面需重新整理
      if ((name === 'push' || name === 'reject') && str(req.body.submitted) !== (r.submitted || '')) {
        throw Object.assign(new Error('這筆草稿已經變動，請重新確認內容'), { expose: true });
      }
      res.redirect(await run(req, r) || `/records/${r.id}`);
    } catch (e) {
      if (!e.expose) console.error(`${name} failed:`, e.message);
      res.redirect(`/records/${r.id}?${new URLSearchParams({ error: e.expose ? e.message : '操作失敗，請聯絡管理員' })}`);
    }
  });
}
const update = (sql, ...args) => db.prepare(`UPDATE records SET ${sql} WHERE id=?`).run(...args);

action('submit', 'create', (req, r) => {
  push.buildJob(r); // 缺欄位在送審時就告知，不要等主管核准才失敗
  update('submitted=?, rejected=NULL', new Date().toISOString(), r.id);
  notify.send(notify.reviewers().filter((id) => id !== req.user.user_id), `${label(r)} 待審核（${req.user.name} 送審）`, `/records/${r.id}`);
});
action('withdraw', 'create', (req, r) => { update('submitted=NULL', r.id); });
const label = (r) => `${r.job_id} ${r.cust_name}`;
const owners = (req, r) => r.owners.split(',').filter((id) => id && id !== req.user.user_id);
action('push', 'review', async (req, r) => {
  try {
    await push.push(r);
  } catch (e) {
    if (db.prepare('SELECT pushed FROM records WHERE id=?').get(r.id)?.pushed === 'unknown') {
      notify.send(notify.admins(), `${label(r)} 送到筋斗雲的結果不明，請到筋斗雲查詢`, `/records/${r.id}`);
    }
    throw e;
  }
  parts.refresh();
  stocksync.sync();
  notify.send(owners(req, r), `${label(r)} 已核准並送到筋斗雲，請到 App 確認、簽名後送出`, `/records/${r.id}`);
});
action('reject', 'review', (req, r) => {
  const reason = str(req.body.reason).trim().slice(0, 200);
  if (!reason) throw Object.assign(new Error('請填寫退回原因'), { expose: true });
  update('submitted=NULL, rejected=?', `${req.user.name}（${new Date().toLocaleString('sv-SE')}）：${reason}`, r.id);
  notify.send(owners(req, r), `${label(r)} 被退回，請修改後重新送審`, `/records/${r.id}`);
  return '/review';
});
action('push-reset', 'review', (req, r) => { push.reset(r.id); });
action('logged', 'create', (req, r) => {
  if (req.body.logged !== '1') {
    update('logged=NULL, cloud_no=NULL, logged_by=NULL, confirmed=NULL', r.id);
    parts.refresh();
    stocksync.sync();
    return;
  }
  const no = str(req.body.cloud_no).trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(no)) throw Object.assign(new Error('請填寫筋斗雲的任務編號（英數字）'), { expose: true });
  const stamp = new Date().toLocaleString('sv-SE');
  // 該編號的紀錄單若已同步過且客戶相符，直接確認
  const found = db.prepare("SELECT 1 FROM records WHERE source='cloud' AND job_id=? AND cust_name=?").get(no, r.cust_name);
  update('logged=?, cloud_no=?, logged_by=?, confirmed=?', stamp, no, req.user.name, found ? stamp : null, r.id);
  parts.refresh();
  stocksync.sync();
});
action('delete', 'create', (req, r) => {
  db.prepare('DELETE FROM records WHERE id=?').run(r.id);
  return '/?src=draft';
});

function formView(req, res, record, error = '') {
  const customers = db.prepare('SELECT * FROM customers WHERE enabled=1 ORDER BY name').all()
    .map((c) => ({ id: c.cust_id, name: c.name, ...JSON.parse(c.json) }));
  res.render('form', { record, ops: parts.OPS, stock: Boolean(inventory.config()), customers, options: JSON.parse(get('options') || '{}'), error });
}

app.get('/new', need('create'), (req, res) => {
  const copy = req.query.from ? findRecord({ user: req.user, params: { id: req.query.from } }) : null;
  const today = new Date().toLocaleDateString('sv-SE');
  const data = copy ? { ...copy.data, job_no: '', extra: undefined } : { call_date: today, start_date: today, end_date: today };
  data.engineer = req.user.name;
  formView(req, res, { id: '', data });
});

// 零件欄的庫存清單（由伺服器代查）。frequent：紀錄單用過的料號，自己的優先、次數多的在前
function frequentParts(userId) {
  const count = new Map();
  for (const r of db.prepare("SELECT owners, data FROM records WHERE source='draft'").all()) {
    const weight = r.owners.includes(`,${userId},`) ? 1000 : 1;
    for (const part of JSON.parse(r.data).parts || []) {
      if (part.partNumber) count.set(part.partNumber, (count.get(part.partNumber) || 0) + weight);
    }
  }
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([partNumber]) => partNumber);
}
app.get('/parts/catalog', need('create'), async (req, res) => {
  try {
    res.json({ items: await inventory.catalog(), frequent: frequentParts(req.user.user_id) });
  } catch (e) {
    if (!e.expose) console.error('parts catalog failed:', e.message);
    res.status(502).json({ error: e.expose ? e.message : '庫存查詢失敗' });
  }
});

app.get('/records/:id/edit', need('create'), (req, res) => {
  const r = findRecord(req);
  if (!r || !actions(req, r).edit) return res.status(404).send('只能編輯本系統建立、尚未送審或送出的草稿');
  formView(req, res, r);
});

app.post('/save', need('create'), (req, res) => {
  const b = req.body;
  const data = Object.fromEntries(KEYS.map((k) => [k, str(b[k]).replace(/\r\n/g, '\n').trim()]));
  const list = (v) => (Array.isArray(v) ? v : [v]).map(str);
  const [names, qtys, notes, numbers, categories, ops] = [b.part_name, b.part_qty, b.part_note, b.part_no, b.part_cat, b.part_op].map(list);
  data.parts = names.map((name, i) => ({ name, qty: qtys[i] || '', note: notes[i] || '', partNumber: numbers[i] || '', category: categories[i] || '', op: Object.hasOwn(parts.OPS, ops[i]) ? ops[i] : 'out' }))
    .filter((p) => p.name || p.qty || p.note);
  Object.assign(data, compute(data));
  data.calc_hours = data.hours;

  const id = Number(b.id) || 0;
  const found = id ? db.prepare('SELECT * FROM records WHERE id=?').get(id) : null;
  const old = found && actions(req, found).edit ? { ...found, data: JSON.parse(found.data) } : null;
  if (id && !old) return res.status(404).send('查無草稿');
  if (!data.cust_name) return formView(req, res, { id: b.id || '', data }, '請填寫客戶名稱');
  if (data.start_time && data.end_time && data.start_date && !data.hours) {
    return formView(req, res, { id: b.id || '', data }, '完成時間早於開始時間');
  }
  // M 開頭的號碼只能由系統給，避免手填和自動編號重複
  if (store.AUTO_NO.test(data.job_no) && data.job_no !== old?.data.job_no) {
    return formView(req, res, { id: b.id || '', data }, 'M 開頭的編號由系統自動產生，請留空');
  }
  if (!data.job_no) data.job_no = store.nextJobNo();
  const stamp = new Date().toLocaleString('sv-SE');
  res.locals.auditNote = `${data.job_no} ${data.cust_name}（${old ? '修改' : '新增'}）`;
  if (old) {
    db.prepare('UPDATE records SET job_id=?, cust_name=?, call_date=?, data=?, updated=? WHERE id=?')
      .run(data.job_no, data.cust_name, data.call_date, JSON.stringify(data), stamp, id);
    return res.redirect(req.user.perm.records === 'none' ? '/new' : `/records/${id}`);
  }
  const info = db.prepare(`INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated)
    VALUES('draft',?,?,?,?,?,?)`)
    .run(data.job_no, `,${req.user.user_id},`, data.cust_name, data.call_date, JSON.stringify(data), stamp);
  res.redirect(req.user.perm.records === 'none' ? '/new' : `/records/${info.lastInsertRowid}`);
});

// 批次匯入：上傳 → 預覽檢查 → 確認建立草稿
const importView = (res, locals = {}) => res.render('import', { items: null, data: '', error: '', done: null, max: importer.MAX_ROWS, ...locals });
app.get('/import', need('create'), (req, res) => importView(res));
app.get('/import/template.xlsx', need('create'), (req, res) =>
  res.attachment('維護記錄單匯入範本.xlsx').send(importer.template()));
app.post('/import/preview', need('create'), (req, res) => {
  try {
    const base64 = /^data:[^,]*;base64,(.+)$/.exec(str(req.body.file))?.[1];
    if (!base64) return importView(res, { error: '請選擇 Excel 檔' });
    const rows = importer.read(Buffer.from(base64, 'base64'));
    res.locals.auditNote = `${rows.length} 列`;
    importView(res, { items: importer.check(rows, req.user), data: JSON.stringify(rows) });
  } catch (e) {
    if (!e.expose) throw e;
    importView(res, { error: e.message });
  }
});
app.post('/import/confirm', need('create'), (req, res) => {
  let rows;
  try { rows = JSON.parse(str(req.body.data)); } catch { rows = null; }
  if (!Array.isArray(rows) || !rows.length || rows.length > importer.MAX_ROWS || !rows.every((r) => r && typeof r === 'object')) {
    return importView(res, { error: '資料不完整，請重新上傳' });
  }
  const items = importer.check(rows, req.user);
  if (items.some((i) => i.errors.length)) return importView(res, { items, data: JSON.stringify(rows), error: '資料有變動，請修正後重新上傳' });
  try {
    const done = importer.save(rows, items, req.user);
    res.locals.auditNote = `建立 ${done.length} 筆草稿：${done[0]}～${done.at(-1)}`;
    importView(res, { done });
  } catch (e) {
    if (!e.expose) throw e;
    importView(res, { error: e.message });
  }
});

// 考勤：依權限只看自己或全部
const today = () => new Date().toLocaleDateString('sv-SE');
const isDate = (v) => /^20\d\d-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
// 沒給或不合理的區間一律回本期
function dateRange(query) {
  const from = str(query.from), to = str(query.to);
  const ok = isDate(from) && isDate(to) && from <= to && (Date.parse(to) - Date.parse(from)) / 86400000 <= 92;
  if (ok) return { from, to, warn: '' };
  const [f, t] = attendance.period(today());
  return { from: f, to: t, warn: from || to ? '日期區間需正確且在 93 天內，已改回本期' : '' };
}
const activeUsers = () => db.prepare('SELECT user_id, name FROM users WHERE enabled=1 ORDER BY name').all();

function attendanceData(user, query) {
  // 本期／上一期按鈕直接帶 period，覆蓋起迄日
  const n = { 0: 0, '-1': -1 }[query.period];
  const [pFrom, pTo] = n === undefined ? [] : attendance.period(today(), n);
  const { from, to, warn } = dateRange(n === undefined ? query : { from: pFrom, to: pTo });
  const part = parttime.partTimeIds();
  const users = activeUsers().filter((u) => !part.has(u.user_id));
  // emps 空陣列代表全部；工程師固定只有自己
  const picked = [].concat(query.emp || []);
  const all = user.perm.attendance === 'all';
  const visible = all ? users : users.filter((u) => u.user_id === user.user_id);
  const emps = all ? users.map((u) => u.user_id).filter((id) => picked.includes(id)) : [user.user_id];
  const reports = visible.filter((u) => !emps.length || emps.includes(u.user_id))
    .map((u) => ({ id: u.user_id, name: u.name, ...attendance.report(u.user_id, from, to) }));
  return { from, to, warn, users: visible, emps, reports, details: emps.length ? reports : [] };
}

const attendanceView = (req, res, query, message = '') => {
  const data = attendanceData(req.user, query);
  res.render('attendance', {
    ...data, message: message || data.warn, holidays: get('holidays') || '', workdays: get('workdays') || '',
    periods: [['本期', 0], ['上一期', -1]].map(([label, n]) => {
      const [from, to] = attendance.period(today(), n);
      return { label, n, from, to };
    }),
  });
};
app.get('/attendance', (req, res) => {
  if (req.user.perm.attendance !== 'none') return attendanceView(req, res, req.query);
  return req.user.perm.parttime !== 'none' ? res.redirect('/parttime') : deny(res);
});

function parttimeData(user, query) {
  const n = { 0: 0, '-1': -1 }[query.pick];
  const asked = str(query.month);
  const month = n !== undefined ? parttime.month(today(), n)
    : /^20\d\d-(0[1-9]|1[0-2])$/.test(asked) ? asked : parttime.month(today(), -1);
  const from = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const everyone = activeUsers();
  const part = parttime.partTimeIds();
  const users = everyone.filter((u) => part.has(u.user_id) && (user.perm.parttime === 'all' || u.user_id === user.user_id));
  const picked = [].concat(query.emp || []);
  const emps = users.map((u) => u.user_id).filter((id) => picked.includes(id));
  const reports = users.filter((u) => !emps.length || emps.includes(u.user_id))
    .map((u) => ({ id: u.user_id, name: u.name, ...parttime.report(u.user_id, from, to) }));
  return { month, from, to, everyone, users, emps, reports };
}

const parttimeView = (req, res, query, message = '') => res.render('parttime', {
  ...parttimeData(req.user, query), message, hours: parttime.hours, hhmm: parttime.hhmm,
  manual: JSON.parse(get('parttime') || '[]'),
  months: [['本月', 0], ['上月', -1]].map(([label, n]) => ({ label, n, month: parttime.month(today(), n) })),
});
app.get('/parttime', need('parttime'), (req, res) => parttimeView(req, res, req.query));

app.get('/parttime.csv', need('parttime'), (req, res) => {
  const { month, reports } = parttimeData(req.user, req.query);
  const detail = req.query.type === 'detail';
  const rows = detail ? [['姓名', '日期', '簽到', '簽退', '分鐘', '小時', '班別', '備註']]
    : [['姓名', '月份', '出勤天', '總分鐘', '總小時', '待確認筆數', '同步狀態']];
  for (const r of reports) {
    if (detail) for (const x of r.list) rows.push([r.name, x.date, x.in, x.out, x.minutes, parttime.hours(x.minutes), x.shift, x.note]);
    else {
      const t = r.total;
      const state = !r.synced ? '尚未同步' : r.gap ? `${r.gap} 起未同步` : '已同步';
      rows.push([r.name, month, t.days, t.minutes, parttime.hours(t.minutes), t.check, state]);
    }
  }
  res.attachment(`parttime-${detail ? 'detail' : 'summary'}-${month}.csv`).send(attendance.toCsv(rows));
});

app.get('/attendance.csv', need('attendance'), (req, res) => {
  const { from, to, reports } = attendanceData(req.user, req.query);
  const rows = [['姓名', '日期', '班別', '簽到', '簽退', '遲到分', '早退分', '狀態']];
  for (const r of reports) {
    for (const d of r.days) rows.push([r.name, d.date, d.shift, d.in, d.out, d.late, d.early, d.notes.join('、')]);
  }
  res.attachment(`attendance-${from}_${to}.csv`).send(attendance.toCsv(rows));
});

// /admin 之下預設只給管理員；同步動作另依勾選的權限開放（不在表內的路徑一律視為管理員限定）
const SYNC_PERMS = {
  '/attendance/sync': ['syncAttendance', 'attendance'], '/parttime/sync': ['syncAttendance', 'parttime'],
  '/tasks/sync': ['syncData', 'tasks'], '/sync/jobs': ['syncData'], '/sync/customers': ['syncData'],
};
app.use('/admin', (req, res, next) => {
  if (req.user.role === 'admin') return next();
  const keys = SYNC_PERMS[req.path];
  return keys ? need(...keys)(req, res, next) : deny(res);
});
const syncView = (res, message = '') => res.render('sync', {
  message, customers: db.prepare('SELECT count(*) n FROM customers').get().n, synced: get('cust_synced'),
});
app.get('/sync', need('syncData'), (req, res) => syncView(res));
// 密鑰不送回畫面
const ssoInfo = () => {
  const cfg = sso.config();
  const cert = sso.certificate();
  return {
    on: sso.enabled(), url: cfg?.url, tenant: cfg?.tenant, clientId: cfg?.clientId, redirect: cfg && sso.redirectUri(cfg.url),
    cert: cert && { fingerprint: cert.fingerprint, expires: cert.expires, soon: Date.parse(cert.expires) - Date.now() < 60 * 86400000 },
  };
};
const adminView = (res, message = '', newKey = null) => {
  const part = parttime.partTimeIds();
  res.render('admin', {
    message, newKey, apiKeys: apikey.list(), API_SCOPES: apikey.SCOPES, mailInfo: { sender: mail.sender(), on: mail.enabled(), error: mail.lastError() }, inv: inventory.info(), sso: ssoInfo(), perms: perm.table(), SCOPED: perm.SCOPED, FLAGS: perm.FLAGS, SCOPES: perm.SCOPES,
    users: db.prepare('SELECT user_id,name,email,role,enabled,pass IS NOT NULL has_pass,sso_oid IS NOT NULL bound FROM users WHERE enabled=1 ORDER BY name').all()
      .map((u) => ({ ...u, asPartTime: u.role === 'engineer' && part.has(u.user_id) })),
  });
};
app.get('/admin', (req, res) => adminView(res));
app.post('/admin/sso', async (req, res) => {
  const before = get('sso');
  try {
    sso.save(req.body);
    await sso.discover(sso.config()); // 確認租戶存在；憑證要實際登入才驗得到
    adminView(res, '已儲存。請用無痕視窗測試 Microsoft 365 登入');
  } catch (e) {
    if (before) set('sso', before); else sso.disable();
    if (!e.expose) console.error('sso setup failed:', e.message);
    adminView(res, e.expose ? e.message : '連不上這個租戶，請確認租戶 ID；設定未變更');
  }
});
app.post('/admin/sso/cert', (req, res) => {
  try {
    sso.createCertificate();
    adminView(res, '已產生憑證，請下載並上傳到 Entra');
  } catch (e) {
    console.error('certificate failed:', e.message);
    adminView(res, '產生憑證失敗，請確認主機已安裝 openssl');
  }
});
// 只提供公開憑證，私鑰不離開主機
app.get('/admin/sso/sjdc-sso.cer', (req, res) => {
  const cert = sso.certificate();
  if (!cert) return res.status(404).send('尚未產生憑證');
  res.attachment('sjdc-sso.cer').send(cert.cert);
});
app.post('/admin/sso/disable', (req, res) => {
  sso.disable();
  adminView(res, '已停用 Microsoft 365 登入');
});
app.post('/admin/sso/unbind', (req, res) => {
  sso.unbind(str(req.body.user_id));
  adminView(res, '已解除綁定');
});
app.post('/admin/perms', (req, res) => {
  const picked = req.body.p || {};
  // 沒勾的核取方塊不會送出，需補成 false
  perm.save(Object.fromEntries(Object.keys(perm.table()).map((role) => [role, {
    ...picked[role], ...Object.fromEntries(Object.keys(perm.FLAGS).map((k) => [k, picked[role]?.[k] === '1'])),
  }])));
  adminView(res, '已儲存角色權限');
});
app.post('/admin/role', (req, res) => {
  const id = str(req.body.user_id), role = str(req.body.role);
  if (!Object.hasOwn(perm.ROLES, role)) return adminView(res, '角色不正確');
  // 不能改自己，避免最後一位管理員把自己降級
  if (id === req.user.user_id) return adminView(res, '不能變更自己的角色');
  db.prepare('UPDATE users SET role=? WHERE user_id=?').run(role, id);
  adminView(res, '已更新角色');
});
app.post('/admin/mail', (req, res) => {
  try { mail.save(str(req.body.sender)); } catch (e) {
    if (!e.expose) throw e;
    return adminView(res, e.message);
  }
  adminView(res, mail.sender() ? '已儲存寄件信箱' : '已停用 Email 通知');
});
app.post('/admin/mail/test', async (req, res) => {
  const me = db.prepare('SELECT email FROM users WHERE user_id=?').get(req.user.user_id)?.email;
  if (!mail.enabled()) return adminView(res, '請先儲存寄件信箱並啟用 Microsoft 365 登入');
  if (!me) return adminView(res, '你的帳號沒有 Email，無法寄測試信');
  try { await mail.send([me], '【維護記錄系統】測試信', '這是維護記錄系統的測試信。'); } catch (e) { return adminView(res, e.message); }
  adminView(res, `測試信已寄出到 ${me}`);
});
app.post('/admin/inventory', async (req, res) => {
  try {
    const saved = inventory.config();
    await inventory.save({ url: str(req.body.url) || saved?.url || '', key: str(req.body.key) });
  } catch (e) {
    if (!e.expose) console.error('inventory save failed:', e.message);
    return adminView(res, `庫存系統：${e.expose ? e.message : '儲存失敗'}`);
  }
  adminView(res, '庫存系統連線成功，已儲存');
});
app.post('/admin/inventory/disable', (req, res) => {
  inventory.remove();
  adminView(res, '已停用庫存查詢');
});
app.post('/admin/site', (req, res) => {
  try {
    site.save({ name: str(req.body.title), dataUrl: str(req.body.icon), remove: req.body.remove === '1' });
  } catch (e) {
    if (!e.expose) throw e;
    return adminView(res, e.message);
  }
  res.locals.tabTitle = site.title();
  res.locals.tabIcon = site.icon()?.v;
  adminView(res, '已儲存瀏覽器分頁設定');
});
// 金鑰原文只在產生當下顯示一次
const keyInput = (body) => ({ name: str(body.name), scopes: body.scopes, ips: str(body.ips) });
app.post('/admin/apikey/create', (req, res) => {
  const made = apikey.create(keyInput(req.body));
  if (made.error) return adminView(res, made.error);
  res.locals.auditNote = made.name;
  adminView(res, '', { name: made.name, key: made.key });
});
app.post('/admin/apikey/save', (req, res) => {
  const saved = apikey.update(req.body.id, keyInput(req.body));
  res.locals.auditNote = saved.name;
  adminView(res, saved.error || `已儲存「${saved.name}」的 API 設定`);
});
app.post('/admin/apikey/regenerate', (req, res) => {
  const name = apikey.byId(req.body.id)?.name;
  const made = apikey.regenerate(req.body.id);
  if (made.error) return adminView(res, made.error);
  res.locals.auditNote = name;
  adminView(res, '', { name, key: made.key });
});
app.post('/admin/apikey/delete', (req, res) => {
  const name = apikey.byId(req.body.id)?.name;
  apikey.remove(req.body.id);
  adminView(res, name ? `已刪除「${name}」的 API 金鑰` : '找不到這把金鑰');
});

let busy = false;

// 任務／績效匯出：獎金資料，限管理員
function tasksData(query) {
  const now = new Date(`${today()}T00:00:00Z`);
  // 預設上一個自然季
  const q = Math.floor(now.getUTCMonth() / 3) * 3;
  const iso = (m, d) => new Date(Date.UTC(now.getUTCFullYear(), m, d)).toISOString().slice(0, 10);
  const ok = isDate(str(query.from)) && isDate(str(query.to)) && query.from <= query.to;
  const from = ok ? query.from : iso(q - 3, 1), to = ok ? query.to : iso(q, 0);
  const cust = str(query.cust).trim();
  const basis = query.basis === 'call' ? 'call' : 'task';
  const who = [].concat(query.who || []).map(str).filter(Boolean);
  const by = query.by === 'form' ? 'form' : 'assign';
  const result = tasks.build({ from, to, cust, basis, by, who }, db.prepare('SELECT name FROM users').all().map((u) => u.name));
  return { from, to, cust, basis, by, who, ...result };
}
const tasksView = (req, res, query, message = '') => {
  const data = tasksData(query);
  const count = new Map();
  for (const r of data.rows) count.set(r[3], (count.get(r[3]) || 0) + 1);
  const later = new Date(Date.parse(`${data.to}T00:00:00Z`) + 14 * 86400000).toISOString().slice(0, 10);
  res.render('tasks', {
    ...data, message, headers: tasks.HEADERS, people: [...count],
    customers: db.prepare('SELECT name FROM customers WHERE enabled=1 ORDER BY name').all(),
    stored: db.prepare('SELECT count(*) n, max(synced) last FROM jobs').get(),
    // 依叫修日期歸屬時，任務可能排到區間之後，多抓兩週
    syncTo: data.basis === 'task' ? (data.to < today() ? data.to : today()) : (later < today() ? later : today()),
  });
};
app.get('/tasks', need('tasks'), (req, res) => tasksView(req, res, req.query));
app.get('/tasks.xlsx', need('tasks'), (req, res) => {
  const { from, to, rows } = tasksData(req.query);
  res.attachment(`performance-${from}_${to}.xlsx`).send(toXlsx([tasks.HEADERS, ...rows]));
});
app.post('/admin/tasks/sync', async (req, res) => {
  const from = str(req.body.syncFrom), to = str(req.body.syncTo);
  const span = (Date.parse(to) - Date.parse(from)) / 86400000;
  if (busy) return tasksView(req, res, req.body, '另一個同步正在執行');
  if (!(isDate(from) && isDate(to) && span >= 0 && span <= 186)) return tasksView(req, res, req.body, '同步區間需在 186 天內');
  busy = true;
  try {
    const r = await tasks.sync(from, to);
    tasksView(req, res, req.body, `取回 ${r.jobs} 件完成任務（扣 ${r.jobs} 筆額度），維護紀錄單 ${r.records} 張`);
  } catch (e) {
    console.error('tasks sync failed:', e.message);
    tasksView(req, res, req.body, `同步失敗：${e.message}`);
  } finally { busy = false; }
});

app.post('/admin/parttime/members', (req, res) => {
  const picked = [].concat(req.body.member || []);
  set('parttime', JSON.stringify(activeUsers().map((u) => u.user_id).filter((id) => picked.includes(id))));
  parttimeView(req, res, { month: req.body.month }, '已儲存兼職名單');
});

app.post('/admin/parttime/sync', async (req, res) => {
  const { from, to, reports } = parttimeData(req.user, req.body);
  if (busy) return parttimeView(req, res, req.body, '另一個同步正在執行');
  if (from > today()) return parttimeView(req, res, req.body, '不能同步未來月份');
  if (!reports.length) return parttimeView(req, res, req.body, '沒有可同步的兼職人員');
  busy = true;
  try {
    const r = await attendance.sync(from, to, reports.map((x) => x.id), { sheets: false });
    parttimeView(req, res, req.body, `已同步 ${r.people} 人：打卡 ${r.punches} 筆`);
  } catch (e) {
    console.error('parttime sync failed:', e.message);
    parttimeView(req, res, req.body, `同步失敗：${e.message}`);
  } finally { busy = false; }
});

app.post('/admin/attendance/calendar', (req, res) => {
  set('holidays', str(req.body.holidays).trim());
  set('workdays', str(req.body.workdays).trim());
  attendanceView(req, res, req.body, '已儲存假日設定');
});

app.post('/admin/attendance/sync', async (req, res) => {
  const { from, to, warn, users, emps } = attendanceData(req.user, req.body);
  if (busy) return attendanceView(req, res, req.body, '另一個同步正在執行');
  if (warn) return attendanceView(req, res, req.body);
  if (from > today()) return attendanceView(req, res, req.body, '不能同步未來日期');
  busy = true;
  try {
    const r = await attendance.sync(from, to, emps.length ? emps : users.map((u) => u.user_id));
    attendanceView(req, res, req.body, `已同步 ${r.people} 人：打卡 ${r.punches} 筆、請假 ${r.leaves} 筆、加班 ${r.ots} 筆`);
  } catch (e) {
    console.error('attendance sync failed:', e.message);
    attendanceView(req, res, req.body, `同步失敗：${e.message}`);
  } finally { busy = false; }
});

app.post('/admin/sync/:what', async (req, res) => {
  // 任務與客戶在「同步資料」頁，員工與下拉選項在「系統設定」
  const view = ['jobs', 'customers'].includes(req.params.what) ? syncView : adminView;
  if (busy) return view(res, '另一個同步正在執行');
  busy = true;
  try {
    const what = req.params.what;
    if (what === 'users') adminView(res, `已同步 ${await store.syncUsers()} 位啟用員工`);
    else if (what === 'options') { await store.syncOptions(); adminView(res, '已更新下拉選項'); }
    else if (what === 'customers') view(res, `已取回 ${await store.syncCustomers()} 筆客戶`);
    else if (what === 'jobs') {
      const from = str(req.body.from), to = str(req.body.to);
      const span = (Date.parse(to) - Date.parse(from)) / 86400000;
      if (!(span >= 0 && span <= 92)) return view(res, '日期區間需在 93 天內');
      const r = await store.syncJobs(from, to);
      view(res, `取回 ${r.jobs} 筆任務（扣 ${r.jobs} 筆額度），其中維護紀錄 ${r.records} 筆`);
    } else res.status(404).send('無此項目');
  } catch (e) {
    console.error('sync failed:', e.message);
    view(res, `同步失敗：${e.message}`);
  } finally { busy = false; }
});

app.post('/admin/password', (req, res) => {
  const password = str(req.body.password);
  if (password.length < 10) return adminView(res, '密碼至少 10 碼');
  db.prepare('UPDATE users SET pass=? WHERE user_id=?').run(auth.hash(password), str(req.body.user_id));
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(str(req.body.user_id));
  adminView(res, '已設定密碼');
});

if (require.main === module) {
  parts.refresh();
  setInterval(() => { parts.refresh(); stocksync.sync(); }, 5 * 60000).unref();
  notify.checkExpiry();
  setInterval(notify.checkExpiry, 12 * 3600000).unref();
  app.listen(Number(process.env.PORT) || 3080, process.env.HOST || '127.0.0.1');
}
module.exports = app;
