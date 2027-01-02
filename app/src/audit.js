// 操作紀錄：誰在什麼時候做了什麼。只記動作與對象，不記密碼、金鑰、表單內容
const { db } = require('./db');
const { clientIp } = require('./apikey');

db.exec(`CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, user_id TEXT, user_name TEXT, action TEXT, detail TEXT, ok INTEGER, ip TEXT)`);

// 路由對應的動作名稱；沒列到的 POST 仍會以路徑記下，不會漏掉
const ACTIONS = {
  '/logout': '登出', '/save': '儲存草稿', '/import/preview': '匯入預覽', '/import/confirm': '批次匯入',
  '/records/:id/submit': '送審', '/records/:id/withdraw': '撤回送審', '/records/:id/push': '送到筋斗雲',
  '/records/:id/reject': '退回', '/records/:id/push-reset': '重新開放送出', '/records/:id/logged': '人工標記', '/records/:id/delete': '刪除草稿',
  '/stock-tasks/:id/done': '出庫確認', '/stock-tasks/:id/return': '登記退回', '/stock-tasks/:id/resend': '重新送庫存申請', '/stock-tasks/:id/cancel': '取消退回登記',
  '/admin/sso': 'M365 登入設定', '/admin/sso/cert': '產生 M365 憑證', '/admin/sso/disable': '停用 M365 登入', '/admin/sso/unbind': '解除 M365 綁定',
  '/admin/perms': '修改角色權限', '/admin/role': '變更人員角色', '/admin/password': '設定密碼',
  '/admin/mail': 'Email 通知設定', '/admin/mail/test': '寄測試信',
  '/admin/inventory': '庫存系統設定', '/admin/inventory/disable': '停用庫存查詢', '/admin/site': '瀏覽器分頁設定',
  '/admin/apikey/create': '新增 API 金鑰', '/admin/apikey/save': '修改 API 金鑰設定',
  '/admin/apikey/regenerate': '重新產生 API 金鑰', '/admin/apikey/delete': '刪除 API 金鑰',
  '/admin/sync/:what': '同步資料', '/admin/tasks/sync': '同步任務（扣額度）', '/admin/attendance/sync': '同步考勤（扣額度）',
  '/admin/attendance/calendar': '修改考勤行事曆', '/admin/parttime/sync': '同步兼職打卡（扣額度）', '/admin/parttime/members': '設定兼職人員',
  '/tasks.xlsx': '匯出績效資料', '/attendance.csv': '匯出考勤', '/parttime.csv': '匯出兼職工時',
};
const EXPORTS = new Set(['/tasks.xlsx', '/attendance.csv', '/parttime.csv']);

function write(req, { user, action, detail = '', ok = true }) {
  db.prepare('INSERT INTO audit(at,user_id,user_name,action,detail,ok,ip) VALUES(?,?,?,?,?,?,?)').run(
    new Date().toLocaleString('sv-SE'), String(user?.user_id || '').slice(0, 80), String(user?.name || '').slice(0, 80),
    action, String(detail).slice(0, 300), ok ? 1 : 0, clientIp(req));
}

const nameOf = (id) => db.prepare('SELECT name FROM users WHERE user_id=?').get(id)?.name || id;

// 先記下對象（刪除後就查不到了），回應完成時依結果寫入
function middleware(req, res, next) {
  if (req.method !== 'POST' && !(req.method === 'GET' && EXPORTS.has(req.path.toLowerCase()))) return next();
  // 在掛載的中介層裡被擋下時 req.path 會被截掉開頭，所以先記住完整路徑
  const requested = req.path;
  const id = /^\/records\/(\d+)\//i.exec(requested)?.[1];
  const record = id && db.prepare('SELECT job_id, cust_name FROM records WHERE id=?').get(Number(id));
  const render = res.render.bind(res);
  res.render = (view, locals = {}, ...rest) => {
    // 設定與同步頁面的結果訊息、表單的錯誤訊息
    res.locals.auditNote = locals.error || locals.message || res.locals.auditNote;
    res.locals.auditFailed = Boolean(locals.error);
    return render(view, locals, ...rest);
  };
  res.on('finish', () => {
    try {
      const route = String(req.route?.path || requested);
      const body = req.body || {};
      const to = String(res.getHeader('location') || '');
      const error = to.includes('error=') ? new URLSearchParams(to.split('?')[1]).get('error') : '';
      const target = body.user_id ? `對象 ${nameOf(String(body.user_id))}${body.role ? `，角色 ${body.role}` : ''}` : '';
      const extra = route === '/records/:id/logged' ? (body.logged === '1' ? `任務編號 ${body.cloud_no || ''}` : '取消標記') : route === '/records/:id/reject' ? `原因：${body.reason || ''}` : '';
      const query = EXPORTS.has(route) ? new URLSearchParams(req.query).toString() : '';
      write(req, {
        user: req.user,
        action: ACTIONS[route] || route,
        detail: [record && `${record.job_id} ${record.cust_name}`, target, req.params?.what, query, extra, error || res.locals.auditNote].filter(Boolean).join('　'),
        ok: res.statusCode < 400 && !error && !res.locals.auditFailed,
      });
    } catch (e) {
      console.error('audit failed:', e.message);
    }
  });
  next();
}

const PAGE = 100;
function search({ from, to, user, q, page }) {
  const where = ['1=1'], args = [];
  if (from) { where.push('substr(at,1,10)>=?'); args.push(from); }
  if (to) { where.push('substr(at,1,10)<=?'); args.push(to); }
  if (user) { where.push('(instr(user_name,?)>0 OR instr(user_id,?)>0)'); args.push(user, user); }
  if (q) { where.push('(instr(action,?)>0 OR instr(detail,?)>0 OR instr(ip,?)>0)'); args.push(q, q, q); }
  const w = where.join(' AND ');
  return {
    total: db.prepare(`SELECT count(*) n FROM audit WHERE ${w}`).get(...args).n,
    rows: db.prepare(`SELECT * FROM audit WHERE ${w} ORDER BY id DESC LIMIT ${PAGE} OFFSET ?`).all(...args, (page - 1) * PAGE),
    size: PAGE,
  };
}

module.exports = { write, middleware, search };
