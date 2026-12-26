// 任務：保存筋斗雲的完成任務，整理成績效評比系統的匯入格式
const { db } = require('./db');
const { call } = require('./sjdc');
const { FORM_ID, fromReply } = require('./fields');
const store = require('./store');

db.exec('CREATE TABLE IF NOT EXISTS jobs(job_id TEXT PRIMARY KEY, start TEXT, json TEXT, synced TEXT)');

// 欄位名稱必須和績效系統的匯入欄位完全相同；「客戶名稱」是給人看的，績效系統會略過
const HEADERS = ['任務編號', '叫修日期：', '客戶名稱', '工程人員', '客戶類別', '工作類別', '工作內容', '需求說明', '總工時', '處理說明', '任務日期'];

function saveRaw(jobs) {
  const q = db.prepare(`INSERT INTO jobs VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET
    start=excluded.start, json=excluded.json, synced=excluded.synced`);
  const stamp = new Date().toLocaleString('sv-SE');
  for (const j of jobs) q.run(j.job_id, String(j.job_start_dttm || '').slice(0, 10), JSON.stringify(j), stamp);
}

// 只取完成的任務（每筆扣 1 筆任務匯出額度）
async function sync(from, to) {
  const res = await call('get_JobResult', { job_date_range: `${from}|${to}`, job_status_code: 'Finish', job_trace_type: '1' });
  const jobs = res.data || [];
  saveRaw(jobs);
  return { jobs: jobs.length, records: store.saveJobs(jobs) };
}

// 多人合作：每人各一筆、都拿完整工時
function splitEngineers(text, known) {
  return String(text || '').split(/[、,，/／;；&＆+\n]+/).flatMap((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    // 「王小明 李小華」用空白分隔；英文姓名本身的空白不拆
    return words.length > 1 && words.every((w) => known.has(w)) ? words : [words.join(' ')];
  }).filter((name, i, all) => name && all.indexOf(name) === i);
}

// basis：依哪個日期歸屬區間。預設任務時間（和同步條件一致，事後補單不會漏季）
function build({ from, to, cust = '', basis = 'task', by = 'assign', who = [] }, userNames) {
  const known = new Set(userNames);
  const rows = [], issues = [], noForm = [], mismatch = [];
  const inRange = (day) => day >= from && day <= to;
  const matches = (name) => !cust || String(name || '').includes(cust);
  for (const r of db.prepare('SELECT json FROM jobs ORDER BY start, job_id').all()) {
    const job = JSON.parse(r.json);
    if (job.job_status_code !== 'Finish') continue;
    const forms = (job.forms_data || []).filter((f) => f.form_id === FORM_ID);
    const taskDate = String(job.job_start_dttm || '').slice(0, 10);
    if (!forms.length) {
      if (inRange(taskDate) && matches(job.cust_name)) {
        const assigned = (job.job_assign_to || []).map((a) => a.user_name);
        noForm.push({ id: job.job_id, date: taskDate, cust: job.cust_name, who: assigned.join('、'), names: assigned });
      }
      continue;
    }
    for (const f of forms) {
      const d = fromReply(f.reply_data);
      const date = String(d.call_date || '').slice(0, 10).replace(/\//g, '-');
      const custName = d.cust_name || job.cust_name;
      if (!matches(custName)) continue;
      // by：人員依據。預設筋斗雲的指派人員（紀錄單通常只填一人，協作者會漏掉）
      const written = splitEngineers(d.engineer, known);
      const assigned = [...new Set((job.job_assign_to || []).map((a) => String(a.user_name || '').trim()).filter(Boolean))];
      const names = by === 'form' ? written : assigned;
      const flag = (text) => issues.push({ id: job.job_id, date: taskDate, cust: custName, text, names });
      const included = inRange(basis === 'call' ? date : taskDate);
      // 任務在區間內、叫修日期卻在區間外：列出來讓人判斷是不是補單填錯
      if (inRange(taskDate) && date && !inRange(date)) {
        mismatch.push({ id: job.job_id, taskDate, callDate: date, cust: custName, who: d.engineer || '', included, names });
      }
      if (basis === 'call' && !date && inRange(taskDate)) flag('缺叫修日期，未列入');
      if (!included) continue;
      if (!date) flag('缺叫修日期');
      const hours = d.hours && Number.isFinite(Number(d.hours)) ? Number(d.hours) : '';
      if (!names.length) flag(`缺${by === 'form' ? '工程人員' : '指派人員'}（績效系統會略過）`);
      for (const n of names) if (!known.has(n)) flag(`人員「${n}」不在員工名單`);
      // 紀錄單有寫、但沒被指派的人，按指派人員匯出時會漏掉
      if (by !== 'form') for (const n of written) if (known.has(n) && !assigned.includes(n)) flag(`紀錄單工程人員「${n}」未被指派，未列入`);
      if (!(hours > 0)) flag('缺總工時或為 0');
      if (!String(d.handling || '').trim()) flag('缺處理說明');
      if (forms.length > 1) flag(`同一任務有 ${forms.length} 張紀錄單`);
      const flat = (v) => String(v || '').split('\n').join('、');
      for (const name of names.length ? names : ['']) {
        rows.push([job.job_id, date, custName || '', name, d.cust_class || '', flat(d.category), flat(d.work), d.need || '', hours, d.handling || '', taskDate]);
      }
    }
  }
  const key = basis === 'call' ? 1 : 10;
  rows.sort((a, b) => a[key].localeCompare(b[key]) || a[0].localeCompare(b[0]));
  // 勾選人員：沒填工程人員的問題照樣列出，才不會漏掉
  const engineers = [...new Set([...rows.map((r) => r[3]), ...who])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-Hant'));
  const picked = (x) => !who.length || !x.names.length || x.names.some((n) => who.includes(n));
  // 多張紀錄單的提醒每個任務只列一次
  const seen = new Set();
  return {
    engineers,
    rows: who.length ? rows.filter((r) => who.includes(r[3])) : rows,
    noForm: noForm.filter(picked),
    mismatch: mismatch.filter(picked),
    issues: issues.filter(picked).filter((x) => !seen.has(x.id + x.text) && seen.add(x.id + x.text)),
  };
}

module.exports = { HEADERS, saveRaw, sync, splitEngineers, build };
