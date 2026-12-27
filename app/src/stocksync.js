// 把待出庫／退回項目送到庫存系統當「申請」，並查回確認結果。扣帳一律在庫存系統由人確認，本系統不直接改庫存。
// 未啟用（金鑰沒有 requests 權限）時什麼都不做，清單照舊由人工按「已處理」
const crypto = require('node:crypto');
const { db } = require('./db');
const inventory = require('./inventory');
const parts = require('./parts');
const notify = require('./notify');

const now = () => new Date().toLocaleString('sv-SE');
const set = (id, fields) => db.prepare(`UPDATE stock_tasks SET ${Object.keys(fields).map((k) => `${k}=?`).join(', ')} WHERE id=?`).run(...Object.values(fields), id);
// 庫存系統已確認：以它為準（本機若已撤下也救回來，因為庫存確實動了）
function confirmed(t, by) {
  set(t.id, { remote: 'done', remote_note: null, done: t.done || now(), done_by: `${by || ''}（庫存系統）`, cancelled: null });
  parts.log(t, `庫存系統確認${parts.LABELS[t.op]}`, by || '庫存系統');
}

// 本機撤下，或傳送結果不明就改由人工處理：把庫存系統上的申請取消
async function withdraw(c) {
  const rows = db.prepare(`SELECT * FROM stock_tasks WHERE ext_id IS NOT NULL
    AND ((cancelled IS NOT NULL AND (remote IS NULL OR remote IN ('pending','rejected'))) OR (done IS NOT NULL AND remote IS NULL))`).all();
  for (const t of rows) {
    let status = 'cancelled';
    try {
      status = (await inventory.request(c, `/requests/${t.ext_id}/cancel`, {})).request.status;
    } catch (e) {
      if (e.code !== 'request_not_found') throw e;
    }
    if (status === 'done') confirmed(t, '');
    else set(t.id, { remote: 'cancelled' });
  }
}

async function send(c) {
  const rows = db.prepare(`SELECT t.*, u.name engineer, p.ext_id parent_ext FROM stock_tasks t
    LEFT JOIN users u ON u.user_id=t.user_id LEFT JOIN stock_tasks p ON p.id=t.parent_id
    WHERE t.remote IS NULL AND t.done IS NULL AND t.cancelled IS NULL ORDER BY t.id LIMIT 50`).all();
  for (const t of rows) {
    // 先存代號再送：逾時重送時庫存系統認得是同一筆
    const externalId = t.ext_id || crypto.randomUUID();
    set(t.id, { ext_id: externalId });
    try {
      await inventory.request(c, '/requests', {
        externalId, parentExternalId: t.parent_ext || '', op: t.op, partNumber: t.part_no, name: t.name,
        quantity: Math.max(1, Math.round(Number(t.qty)) || 1), jobNo: t.job_no, customer: t.cust_name, engineer: t.engineer || t.user_id, reason: t.reason || '',
      });
    } catch (e) {
      set(t.id, { remote_note: e.message });
      throw e;
    }
    set(t.id, { remote: 'pending', remote_note: null });
    parts.log(t, '已送庫存系統', '系統');
  }
}

// 待確認的每次查；已確認的追蹤 30 天，庫存系統作廢時改回待處理
async function poll(c) {
  const since = new Date(Date.now() - 30 * 86400000).toLocaleString('sv-SE');
  const rows = db.prepare(`SELECT * FROM stock_tasks WHERE cancelled IS NULL AND (remote='pending' OR (remote='done' AND done>?))`).all(since);
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const { items } = await inventory.request(c, `/requests?${new URLSearchParams({ ids: batch.map((t) => t.ext_id).join(',') })}`);
    for (const item of items) {
      const t = batch.find((x) => x.ext_id === item.externalId);
      if (!t) continue;
      if (item.status === 'done' && t.remote !== 'done') confirmed(t, item.processedBy);
      else if (item.status === 'pending' && t.remote === 'done') {
        set(t.id, { remote: 'pending', done: null, done_by: null });
        parts.log(t, '庫存系統作廢，改回待處理', '庫存系統');
      } else if (item.status === 'rejected') {
        set(t.id, { remote: 'rejected', remote_note: item.rejectReason || '' });
        parts.log(t, `庫存系統駁回（${item.rejectReason || ''}）`, item.processedBy || '庫存系統');
        notify.send([t.user_id], `${t.job_no} ${t.name} 的庫存申請被駁回`, '/stock-tasks');
      }
    }
  }
}

async function run() {
  const c = inventory.config();
  if (!c?.requests) return;
  await withdraw(c);
  await send(c);
  await poll(c);
}

// 依序執行，避免同一筆重複送；失敗只記錄，下次再試
let chain = Promise.resolve();
const sync = () => {
  chain = chain.then(run).catch((e) => console.error('stock sync failed:', e.message));
  return chain;
};

module.exports = { sync };
