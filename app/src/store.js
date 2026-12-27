const { db, get, set } = require('./db');
const { call } = require('./sjdc');
const { FORM_ID, fromReply } = require('./fields');

const now = () => new Date().toLocaleString('sv-SE');

function saveUsers(list) {
  const q = db.prepare(`INSERT INTO users(user_id,name,email,enabled) VALUES(?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, email=excluded.email, enabled=excluded.enabled`);
  for (const u of list) q.run(u.user_id, u.user_name, (u.user_email || '').toLowerCase(), u.user_isenabled === 'N' ? 0 : 1);
  return list.length;
}

function saveJobs(jobs) {
  const q = db.prepare(`INSERT INTO records(source,reply_id,job_id,owners,cust_name,call_date,data,updated)
    VALUES('cloud',?,?,?,?,?,?,?) ON CONFLICT(reply_id) DO UPDATE SET
    owners=excluded.owners, cust_name=excluded.cust_name, call_date=excluded.call_date,
    data=excluded.data, updated=excluded.updated`);
  // 同步到紀錄單回覆後，對應的草稿改為已確認：系統送出的比對編號；人工標記的需編號與客戶都相符
  const sent = db.prepare(`UPDATE records SET confirmed=?, logged=coalesce(logged,?), pushed=coalesce(nullif(pushed,'unknown'),?)
    WHERE source='draft' AND pushed IS NOT NULL AND confirmed IS NULL AND job_id=?`);
  const marked = db.prepare(`UPDATE records SET confirmed=?
    WHERE source='draft' AND logged IS NOT NULL AND confirmed IS NULL AND cloud_no=? AND cust_name=?`);
  let n = 0;
  for (const job of jobs) {
    for (const f of job.forms_data || []) {
      if (f.form_id !== FORM_ID) continue;
      const d = fromReply(f.reply_data);
      const owners = [...(job.job_assign_to || []).map((a) => a.user_id), f.reply_user_id].filter(Boolean);
      q.run(f.reply_id, job.job_id, `,${[...new Set(owners)].join(',')},`,
        d.cust_name || job.cust_name || '', d.call_date || '', JSON.stringify(d), now());
      sent.run(now(), now(), now(), job.job_id);
      marked.run(now(), job.job_id, d.cust_name || job.cust_name || '');
      n += 1;
    }
  }
  return n;
}

function saveCustomers(list) {
  const q = db.prepare(`INSERT INTO customers VALUES(?,?,?,?) ON CONFLICT(cust_id)
    DO UPDATE SET name=excluded.name, enabled=excluded.enabled, json=excluded.json`);
  for (const c of list) {
    const contacts = (c.cust_contact || []).filter((x) => x.contact_status !== 'N').map((x) => ({
      name: x.contact_name,
      phone: [...new Set([x.mobile_phone, ...(x.contact_phones || []).map((p) => p.value)].filter(Boolean))].join('; '),
    }));
    q.run(c.cust_id, c.cust_name, c.cust_isenabled === 'N' ? 0 : 1,
      JSON.stringify({ address: c.cust_address || '', cust_class: c.cust_type_names || '', contacts }));
  }
  return list.length;
}

// 以「啟用中清單」為準：清單外的本機帳號一律停用並登出（不刪除，保留歷史紀錄的對應）
function applyActiveUsers(list) {
  const ids = new Set(list.map((u) => u.user_id));
  const admins = db.prepare("SELECT user_id FROM users WHERE role='admin'").all();
  if (!ids.size || (admins.length && !admins.some((a) => ids.has(a.user_id)))) {
    throw new Error('員工清單是空的或不含任何管理員，未做任何變更');
  }
  db.exec('BEGIN');
  try {
    saveUsers(list);
    const off = db.prepare('UPDATE users SET enabled=0 WHERE user_id=?');
    const kick = db.prepare('DELETE FROM sessions WHERE user_id=?');
    for (const { user_id } of db.prepare('SELECT user_id FROM users').all()) {
      if (!ids.has(user_id)) { off.run(user_id); kick.run(user_id); }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return ids.size;
}

async function syncUsers() {
  return applyActiveUsers((await call('get_UserData', { emp_status: 'Y' })).data || []);
}

// 本系統自動編號 M{年月}-{流水號}，和筋斗雲任務編號區隔。流水號另存，改號後也不會重發
const AUTO_NO = /^M\d{4}-\d+$/i;
function nextJobNo(date = new Date()) {
  const ym = date.toLocaleDateString('sv-SE').slice(2, 7).replace('-', '');
  const n = Number(get(`seq_M${ym}`) || 0) + 1;
  set(`seq_M${ym}`, String(n));
  return `M${ym}-${String(n).padStart(4, '0')}`;
}

// 每取回一筆任務扣一筆任務匯出額度
async function syncJobs(from, to) {
  const res = await call('get_JobResult', { job_date_range: `${from}|${to}`, job_trace_type: '1' });
  require('./tasks').saveRaw(res.data || []); // 原始任務也保存，扣過額度的資料不丟掉
  return { jobs: (res.data || []).length, records: saveJobs(res.data || []) };
}

// 首次取全部，之後只取異動；每取回一筆客戶扣一筆客戶匯出額度
async function syncCustomers() {
  const last = get('cust_synced');
  const started = now().slice(0, 16);
  let n = 0;
  for (const api of ['get_CompanyCustData', 'get_PersonalCustData']) {
    const res = await call(api, last
      ? { filter_condition: '2', filter_value: last }
      : { filter_condition: '1', filter_value: '2000-01-01 00:00' });
    n += saveCustomers((res.data || []).map((c) => api.includes('Personal') ? {
      ...c,
      cust_address: c.cust_address?.[0]?.address,
      cust_contact: [{ contact_name: c.cust_name, mobile_phone: c.mobile_phone, contact_phones: c.cust_tels }],
    } : c));
  }
  set('cust_synced', started);
  return n;
}

// 下拉選項（實際回應沒有 data 外層）
async function syncOptions() {
  const out = {};
  for (const [key, option_id] of [['category', 'opt-1909001'], ['work', 'opt-1909002']]) {
    const res = await call('get_Form2OptionDetail', { option_id });
    out[key] = ((res.data || res).options || []).map((o) => o.text);
  }
  set('options', JSON.stringify(out));
  return out;
}

module.exports = { AUTO_NO, nextJobNo, applyActiveUsers, saveUsers, saveJobs, saveCustomers, syncUsers, syncJobs, syncCustomers, syncOptions };
