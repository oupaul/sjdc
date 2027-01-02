// 批次匯入維護紀錄單：Excel 範本、解析與檢查。匯入只建立本系統草稿，不呼叫筋斗雲、不扣額度
const crypto = require('node:crypto');
const { db, get, set } = require('./db');
const store = require('./store');
const parts = require('./parts');
const { compute } = require('./fields');
const { toXlsx, readXlsx } = require('./xlsx');

const COLUMNS = [
  ['job_no', '叫修編號', '留空由系統自動編號'], ['call_date', '叫修日期', '例如 2027-01-05；留空取開始日期或匯入當天'],
  ['engineer', '工程人員', '留空代表匯入者；多人用、分隔'], ['cust_name', '客戶名稱', '必填；請照「客戶清單」工作表的寫法'],
  ['contact', '聯絡人', ''], ['phone', '聯絡電話', ''], ['address', '地址', '留空帶入客戶地址'],
  ['category', '工作類別', '見下方選項'], ['work', '工作內容', '見下方選項'], ['need', '需求說明', ''],
  ['start_date', '開始日期', '例如 2027-01-05'], ['start_time', '開始時間', '24 小時制，例如 09:30'],
  ['end_date', '完成日期', '留空同開始日期'], ['end_time', '完成時間', '例如 11:00'],
  ['handling', '處理說明', '同一格內換行請按 Alt＋Enter（Mac 是 Option＋Enter）'], ['note', '備註說明', '不會出現在回覆文字'],
  ['part_name', '零件名稱', '多個零件用；分隔'], ['part_qty', '零件數量', '順序對應零件名稱，例如 1；2'],
  ['part_op', '庫存處理', `${Object.values(parts.OPS).join('／')}；留空代表出庫`], ['total', '總金額(含稅)', ''],
];
const MAX_ROWS = 200;
const fail = (message) => Object.assign(new Error(message), { expose: true });
const options = () => JSON.parse(get('options') || '{}');
const customers = () => db.prepare('SELECT name, json FROM customers WHERE enabled=1 ORDER BY name').all();

function template() {
  const o = options();
  return toXlsx([COLUMNS.map((c) => c[1])], '維護紀錄', [
    ['填寫說明', [
      ['欄位', '說明'], ...COLUMNS.map((c) => [c[1], c[2]]), [],
      [`在第一張工作表從第 2 列開始填，一列一張紀錄單，最多 ${MAX_ROWS} 列。請不要改欄位名稱。`], [],
      ['工作類別選項', ...(o.category || [])], ['工作內容選項', ...(o.work || [])],
    ]],
    ['客戶清單', [['客戶名稱'], ...customers().map((c) => [c.name])]],
  ]);
}

const pad = (n) => String(n).padStart(2, '0');
// Excel 把日期存成天數、時間存成一天的比例
function toDate(v) {
  if (typeof v === 'number') return v > 20000 && v < 80000 ? new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000).toISOString().slice(0, 10) : String(v);
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(v);
  return m ? `${m[1]}-${pad(m[2])}-${pad(m[3])}` : v;
}
function toTime(v) {
  if (typeof v === 'number') {
    const minutes = Math.round((v % 1) * 1440) % 1440;
    return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  }
  const m = /^(\d{1,2})[:：](\d{2})(?::\d{2})?$/.exec(v);
  return m ? `${pad(m[1])}:${m[2]}` : v;
}
const isDate = (v) => /^20\d\d-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

// Excel 檔 → 每列一個 { line, 欄位: 字串 }
function read(buffer) {
  let sheet;
  try { sheet = readXlsx(buffer); } catch { throw fail('讀不到檔案內容，請使用下載的 Excel 範本（.xlsx）'); }
  const head = (sheet[0] || []).map((v) => String(v ?? '').trim());
  const missing = COLUMNS.filter((c) => !head.includes(c[1])).map((c) => c[1]);
  if (missing.length) throw fail(`第 1 列缺少欄位：${missing.join('、')}。請使用下載的範本`);
  const rows = [];
  sheet.forEach((cells, i) => {
    if (!i) return;
    const row = Object.fromEntries(COLUMNS.map(([key, title]) => {
      let v = cells[head.indexOf(title)] ?? '';
      if (typeof v === 'string') v = v.trim();
      if (v !== '') v = key.endsWith('_date') ? toDate(v) : key.endsWith('_time') ? toTime(v) : v;
      return [key, String(v)];
    }));
    if (Object.values(row).some(Boolean)) rows.push({ line: i + 1, ...row });
  });
  if (!rows.length) throw fail('沒有可匯入的資料（第 2 列起是空的）');
  if (rows.length > MAX_ROWS) throw fail(`一次最多匯入 ${MAX_ROWS} 列，這個檔案有 ${rows.length} 列`);
  return rows;
}

const split = (v) => String(v).split(/[；;\n]/).map((s) => s.trim());

// 檢查並轉成草稿資料。errors 擋下整批；warnings 只提醒
function check(rows, user) {
  const today = new Date().toLocaleDateString('sv-SE');
  const known = new Map(customers().map((c) => [c.name, JSON.parse(c.json)]));
  const people = db.prepare('SELECT user_id, name FROM users WHERE enabled=1').all();
  const opts = options();
  const seen = new Set();
  return rows.map((raw) => {
    const errors = [], warnings = [];
    const data = Object.fromEntries(COLUMNS.filter((c) => !c[0].startsWith('part_')).map(([key]) => [key, String(raw[key] ?? '').trim()]));
    if (!data.cust_name) errors.push('缺少客戶名稱');
    const customer = known.get(data.cust_name);
    if (data.cust_name && !customer) warnings.push('客戶清單沒有這個名稱，之後無法送到筋斗雲');
    for (const [key, title] of [['call_date', '叫修日期'], ['start_date', '開始日期'], ['end_date', '完成日期']]) {
      if (data[key] && !isDate(data[key])) errors.push(`${title}格式錯誤`);
    }
    for (const [key, title] of [['start_time', '開始時間'], ['end_time', '完成時間']]) {
      if (data[key] && !isTime(data[key])) errors.push(`${title}格式錯誤`);
    }
    for (const [key, title] of [['category', '工作類別'], ['work', '工作內容']]) {
      if (data[key] && opts[key]?.length && !opts[key].includes(data[key])) warnings.push(`${title}不在選項內`);
    }
    data.end_date ||= data.start_date;
    data.call_date ||= data.start_date || today;
    data.engineer ||= user.name;
    data.address ||= customer?.address || '';
    data.cust_class = customer?.cust_class || '';
    Object.assign(data, compute(data));
    data.calc_hours = data.hours;
    if (data.start_date && data.start_time && data.end_time && !data.hours && !errors.length) errors.push('完成時間早於開始時間');

    const qtys = split(raw.part_qty ?? ''), ops = split(raw.part_op ?? '');
    const codes = Object.fromEntries(Object.entries(parts.OPS).map(([k, v]) => [v, k]));
    data.parts = split(raw.part_name ?? '').map((name, i) => {
      // 只寫一個處理方式時套用到所有零件
      const op = ops.length === 1 ? ops[0] : ops[i] || '';
      if (name && op && !codes[op] && !errors.includes('庫存處理只能填出庫、借測或不需庫存作業')) errors.push('庫存處理只能填出庫、借測或不需庫存作業');
      return { name, qty: qtys[i] || '', note: '', partNumber: '', category: '', op: codes[op] || 'out' };
    }).filter((p) => p.name);

    const no = data.job_no;
    if (no) {
      if (store.AUTO_NO.test(no)) errors.push('M 開頭的編號由系統自動產生，請留空');
      if (seen.has(no)) errors.push('叫修編號在檔案中重複');
      else if (db.prepare('SELECT 1 FROM records WHERE job_id=?').get(no)) errors.push('叫修編號已經有紀錄單');
      seen.add(no);
    } else if (db.prepare("SELECT data FROM records WHERE cust_name=? AND source='draft'").all(data.cust_name)
      .some((r) => { const d = JSON.parse(r.data); return d.start_date === data.start_date && d.start_time === data.start_time && d.need === data.need; })) {
      warnings.push('已有同客戶、同時間、同需求的草稿，可能重複匯入');
    }

    // 可查全部紀錄的人代為匯入時，草稿歸屬到工程人員本人
    let owners = [user.user_id], ownerName = user.name;
    if (user.perm.records === 'all') {
      const names = data.engineer.split(/[、,，/]+/).map((s) => s.trim()).filter(Boolean);
      const found = names.map((n) => people.filter((p) => p.name === n));
      if (names.length && found.every((f) => f.length === 1)) {
        owners = found.map((f) => f[0].user_id);
        ownerName = names.join('、');
      } else warnings.push('工程人員對不到同仁姓名，草稿歸在匯入者名下');
    }
    return { line: raw.line, data, owners, ownerName, errors, warnings };
  });
}

// 全部建立或全部不建立。同一人 10 分鐘內重送相同內容視為誤按
function save(rows, items, user) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const key = `import_last_${user.user_id}`;
  const last = JSON.parse(get(key) || 'null');
  if (last && last.digest === digest && Date.now() - last.at < 10 * 60000) throw fail('這批資料剛剛已經匯入過，沒有重複建立');
  const insert = db.prepare("INSERT INTO records(source,job_id,owners,cust_name,call_date,data,updated) VALUES('draft',?,?,?,?,?,?)");
  const stamp = new Date().toLocaleString('sv-SE');
  db.exec('BEGIN');
  try {
    const numbers = items.map(({ data, owners }) => {
      const d = { ...data, job_no: data.job_no || store.nextJobNo() };
      insert.run(d.job_no, `,${owners.join(',')},`, d.cust_name, d.call_date, JSON.stringify(d), stamp);
      return d.job_no;
    });
    set(key, JSON.stringify({ digest, at: Date.now() }));
    db.exec('COMMIT');
    return numbers;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { COLUMNS, MAX_ROWS, template, read, check, save };
