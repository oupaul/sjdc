// 待出庫／退回清單：紀錄單的料件在送出筋斗雲或人工標記後列入，由工程師（或庫管）到庫存系統處理後勾銷。
// 只是追蹤清單，不會改庫存系統的數量。項目與歷程只增不刪：取消用 cancelled 標記，每個動作寫一筆歷程
const { db } = require('./db');
const notify = require('./notify');

const OPS = { out: '出庫', loan: '借測', none: '不需庫存作業' };
const REASONS = ['客戶退貨', '裝上不相容', '壞品', '借測收回', '其他'];
// 清單上的名稱與完成時的歷程文字
const LABELS = { out: '出庫', loan: '借測', return: '退回入庫', back: '借測歸還' };
const DONE = { out: '已出庫', loan: '已借出', return: '已退回入庫', back: '已歸還' };

db.exec(`CREATE TABLE IF NOT EXISTS stock_tasks(
  id INTEGER PRIMARY KEY, record_id INTEGER, user_id TEXT, job_no TEXT, cust_name TEXT, part_no TEXT, name TEXT, qty TEXT,
  op TEXT, created TEXT, done TEXT, done_by TEXT)`);
db.exec(`CREATE TABLE IF NOT EXISTS stock_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER, record_id INTEGER, at TEXT, action TEXT, by_name TEXT)`);
// parent_id：退回項目對應的原出庫／借測項目；cancelled：撤下或取消的時間
// ext_id／remote／remote_note：送到庫存系統的申請代號、狀態、駁回原因或傳送錯誤（見 stocksync）
for (const name of ['parent_id INTEGER', 'reason TEXT', 'cancelled TEXT', 'ext_id TEXT', 'remote TEXT', 'remote_note TEXT']) {
  if (!db.prepare('PRAGMA table_info(stock_tasks)').all().some((c) => c.name === name.split(' ')[0])) db.exec(`ALTER TABLE stock_tasks ADD COLUMN ${name}`);
}
// parts_listed：這張草稿的料件已列入清單。功能上線前就送出或標記的不補列
if (!db.prepare('PRAGMA table_info(records)').all().some((c) => c.name === 'parts_listed')) {
  db.exec('ALTER TABLE records ADD COLUMN parts_listed INTEGER');
  db.exec("UPDATE records SET parts_listed=1 WHERE source='draft' AND (pushed IS NOT NULL OR logged IS NOT NULL)");
}

const now = () => new Date().toLocaleString('sv-SE');
const fail = (message) => Object.assign(new Error(message), { expose: true });
const same = (a, b) => (a.part_no || a.name) === (b.part_no || b.name) && a.op === b.op;
const amount = (qty) => Number(qty) || 1;

const log = (task, action, by) => db.prepare('INSERT INTO stock_events(task_id,record_id,at,action,by_name) VALUES(?,?,?,?,?)')
  .run(task.id, task.record_id, now(), `${action} × ${task.qty}`, by);

function add(row, action, by) {
  const info = db.prepare(`INSERT INTO stock_tasks(record_id,user_id,job_no,cust_name,part_no,name,qty,op,created,parent_id,reason)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(row.record_id, row.user_id, row.job_no, row.cust_name, row.part_no, row.name, row.qty, row.op, now(), row.parent_id || null, row.reason || null);
  log({ ...row, id: Number(info.lastInsertRowid) }, action, by);
}

// 依草稿目前狀態補列或撤下，可重複呼叫
function refresh() {
  // 取消標記：撤下尚未處理的原項目（已處理的與退回登記保留）
  for (const { id } of db.prepare("SELECT id FROM records WHERE parts_listed=1 AND pushed IS NULL AND logged IS NULL").all()) {
    for (const t of db.prepare('SELECT * FROM stock_tasks WHERE record_id=? AND done IS NULL AND cancelled IS NULL AND parent_id IS NULL').all(id)) {
      db.prepare('UPDATE stock_tasks SET cancelled=? WHERE id=?').run(now(), t.id);
      log(t, `撤下${LABELS[t.op]}（取消標記）`, '系統');
    }
    db.prepare('UPDATE records SET parts_listed=NULL WHERE id=?').run(id);
  }
  const rows = db.prepare(`SELECT * FROM records WHERE source='draft' AND parts_listed IS NULL
    AND (logged IS NOT NULL OR (pushed IS NOT NULL AND pushed<>'unknown'))`).all();
  for (const r of rows) {
    const owner = r.owners.split(',').find(Boolean) || '';
    const handled = db.prepare('SELECT part_no, name, op FROM stock_tasks WHERE record_id=? AND done IS NOT NULL').all(r.id);
    let added = 0;
    for (const p of JSON.parse(r.data).parts || []) {
      const item = { part_no: p.partNumber || '', name: p.name || '', op: Object.hasOwn(OPS, p.op) ? p.op : 'out' };
      if (!item.name || item.op === 'none' || handled.some((h) => same(h, item))) continue;
      add({ ...item, record_id: r.id, user_id: owner, job_no: r.job_id, cust_name: r.cust_name, qty: p.qty || '1' }, `列入${LABELS[item.op]}`, '系統');
      added += 1;
    }
    db.prepare('UPDATE records SET parts_listed=1 WHERE id=?').run(r.id);
    if (added) notify.send([owner], `${r.job_id} ${r.cust_name} 有 ${added} 項料件待到庫存系統處理`, '/stock-tasks');
  }
}

// 尚可退回的數量＝原數量扣掉已登記（未取消）的退回
const returnable = (t) => Math.max(0, amount(t.qty) - db.prepare('SELECT qty FROM stock_tasks WHERE parent_id=? AND cancelled IS NULL')
  .all(t.id).reduce((sum, r) => sum + amount(r.qty), 0));

const find = (id) => db.prepare('SELECT * FROM stock_tasks WHERE id=?').get(id);

function mark(t, done, by) {
  if (t.cancelled) throw fail('這個項目已經取消');
  if (Boolean(t.done) === done) return;
  if (t.remote === 'pending') throw fail('已送到庫存系統，請在那邊確認；不需要出庫的話請在庫存系統駁回');
  if (t.remote === 'done') throw fail('這筆是庫存系統確認的，要更正請到庫存系統作廢該筆記錄');
  if (!done && !t.parent_id && returnable(t) < amount(t.qty)) throw fail('這個項目已有退回登記，不能改回待處理');
  db.prepare('UPDATE stock_tasks SET done=?, done_by=? WHERE id=?').run(done ? now() : null, done ? by : null, t.id);
  log(t, done ? DONE[t.op] : '改回待處理', by);
}

// 登記退回（借測則為歸還）：新增一筆待處理項目，原紀錄不動
function requestReturn(t, { qty, reason, note }, by) {
  if (t.parent_id || t.cancelled || !t.done) throw fail('只有已處理的出庫或借測項目可以登記退回');
  const n = Number(qty), left = returnable(t);
  if (!Number.isInteger(n) || n < 1 || n > left) throw fail(left ? `退回數量需為 1 到 ${left}` : '已經全部登記退回了');
  if (!REASONS.includes(reason)) throw fail('請選擇退回原因');
  const op = t.op === 'loan' ? 'back' : 'return';
  add({ ...t, qty: String(n), op, parent_id: t.id, reason: [reason, note.trim().slice(0, 100)].filter(Boolean).join('：') }, `登記${LABELS[op]}（${reason}）`, by);
}

// 被庫存系統駁回的，清掉申請代號後重送
function resend(t, by) {
  if (t.remote !== 'rejected' || t.done || t.cancelled) throw fail('只有被駁回的項目可以重新送出');
  db.prepare('UPDATE stock_tasks SET ext_id=NULL, remote=NULL, remote_note=NULL WHERE id=?').run(t.id);
  log(t, '重新送出', by);
}

// 只有還沒處理的退回登記可以取消
function cancel(t, by) {
  if (!t.parent_id || t.done || t.cancelled) throw fail('只有尚未處理的退回登記可以取消');
  db.prepare('UPDATE stock_tasks SET cancelled=? WHERE id=?').run(now(), t.id);
  log(t, `取消${LABELS[t.op]}登記`, by);
}

// all＝出庫確認（全部）；否則只看自己的
const list = (userId, all, done) => db.prepare(`SELECT t.*, u.name engineer, (SELECT 1 FROM records r WHERE r.id=t.record_id) exists_
  FROM stock_tasks t LEFT JOIN users u ON u.user_id=t.user_id
  WHERE t.cancelled IS NULL AND t.done IS ${done ? 'NOT ' : ''}NULL AND (?=1 OR t.user_id=?) ORDER BY t.id ${done ? 'DESC' : ''} LIMIT 200`)
  .all(all ? 1 : 0, userId).map((t) => ({ ...t, left: done && !t.parent_id ? returnable(t) : 0 }));
const pending = (userId, all) => db.prepare('SELECT count(*) n FROM stock_tasks WHERE cancelled IS NULL AND done IS NULL AND (?=1 OR user_id=?)').get(all ? 1 : 0, userId).n;
const history = (recordId) => db.prepare(`SELECT e.at, e.action, e.by_name, t.part_no, t.name, t.reason FROM stock_events e
  JOIN stock_tasks t ON t.id=e.task_id WHERE e.record_id=? ORDER BY e.id`).all(recordId);

module.exports = { OPS, REASONS, LABELS, refresh, list, pending, find, mark, requestReturn, resend, cancel, history, log };
