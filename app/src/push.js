// 草稿送到筋斗雲：匯入一筆新任務並預填維護紀錄單（每次扣 1 筆任務匯入額度）。
// API 無法代送表單回覆，工程師仍需在 App 確認後送出。
const { db } = require('./db');
const sjdc = require('./sjdc');
const { AUTO_NO } = require('./store');
const { FORM_ID, ITEMS } = require('./fields');

const fail = (message) => Object.assign(new Error(message), { expose: true });
const now = () => new Date().toLocaleString('sv-SE');
const PART_ITEMS = { name: 'item_33', qty: 'item_34', category: 'item_38', note: 'section_1@ext_item_8' };

function buildJob(record) {
  const d = record.data;
  // 只送系統自動給的 M 編號：手填的號碼多半是筋斗雲既有任務，再送會重複開單
  if (!AUTO_NO.test(d.job_no || '')) throw fail('只有系統自動編號（M 開頭）的草稿可以送出');
  const found = db.prepare('SELECT cust_id FROM customers WHERE enabled=1 AND name=?').all(d.cust_name || '');
  if (found.length !== 1) throw fail('客戶名稱需和客戶清單完全一致且沒有重名，才能送出');
  const end = d.end_date || d.start_date;
  if (!(d.start_date && d.start_time && end && d.end_time)) throw fail('請先填好開始與完成的日期時間');
  const content = (d.need || d.work || d.handling || '').slice(0, 700);
  if (!content) throw fail('請至少填寫需求說明');
  const assignee = record.owners.split(',').find(Boolean);
  if (!assignee) throw fail('這筆草稿沒有對應的工程師');

  const item = (id, value, row) => ({ item_field_id: id, item_value: String(value), row_sn: row, is_readonly: 'N' });
  const values = Object.entries(ITEMS).filter(([, key]) => d[key]).map(([id, key]) => item(id, d[key], 0));
  (d.parts || []).forEach((part, i) => {
    for (const [key, id] of Object.entries(PART_ITEMS)) if (part[key]) values.push(item(id, part[key], i + 1));
  });
  return {
    job_id: d.job_no, cust_type: found[0].cust_id.startsWith('P') ? '個人' : '公司', cust_id: found[0].cust_id,
    job_location: d.address || '', job_content: content, is_all_day_job: 'N',
    job_date_start: `${d.start_date} ${d.start_time}`, job_date_end: `${end} ${d.end_time}`,
    assign_to: assignee,
    job_forms: [{ form_id: FORM_ID, required: 'Y', default_value: values }],
  };
}

// 先佔位再送，避免連按兩次開出兩筆。結果不明（逾時、斷線）時保留「待確認」，不自動重送
async function push(record) {
  const job = buildJob(record);
  const claim = db.prepare("UPDATE records SET pushed='unknown' WHERE id=? AND pushed IS NULL").run(record.id);
  if (!claim.changes) throw fail('這筆草稿已經送出過');
  try {
    await sjdc.call('import_Job', { data: JSON.stringify([job]) });
  } catch (e) {
    if (e.rejected) {
      db.prepare('UPDATE records SET pushed=NULL WHERE id=?').run(record.id);
      throw fail(`筋斗雲沒有接受：${e.message}`);
    }
    console.error('push unknown result:', e.cause?.code || e.message);
    throw fail('沒有收到筋斗雲的回應，不確定是否成功。請先到筋斗雲查這個編號，不要重複送出');
  }
  db.prepare('UPDATE records SET pushed=?, submitted=NULL, rejected=NULL WHERE id=?').run(now(), record.id);
}

// 只在使用者確認筋斗雲沒有這筆任務後，解除「待確認」
const reset = (id) => db.prepare("UPDATE records SET pushed=NULL WHERE id=? AND pushed='unknown'").run(id);

// 審核時的重複提醒：同客戶、同一天已同步或已送出的任務（只看得到本地已有的資料）
function similar(record) {
  const name = record.data.cust_name, date = record.data.start_date;
  const custId = db.prepare('SELECT cust_id FROM customers WHERE name=?').get(name || '')?.cust_id;
  const found = new Map();
  for (const row of db.prepare('SELECT job_id, json FROM jobs WHERE start=?').all(date || '')) {
    const j = JSON.parse(row.json);
    if (j.cust_name !== name && !(custId && j.cust_id === custId)) continue;
    found.set(row.job_id, { id: row.job_id, who: (j.job_assign_to || []).map((a) => a.user_name).join('、'), text: j.job_content || '' });
  }
  const rows = db.prepare("SELECT job_id, data FROM records WHERE cust_name=? AND id<>? AND (source='cloud' OR pushed IS NOT NULL)").all(name || '', record.id);
  for (const row of rows) {
    const d = JSON.parse(row.data);
    if ((d.start_date || d.call_date) === date && !found.has(row.job_id)) found.set(row.job_id, { id: row.job_id, who: d.engineer || '', text: d.need || d.work || '' });
  }
  return [...found.values()];
}

module.exports = { buildJob, push, reset, similar };
