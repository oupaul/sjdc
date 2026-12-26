// 考勤：同步、每日判定、月彙總
const { db, get } = require('./db');
const { call } = require('./sjdc');

db.exec(`
CREATE TABLE IF NOT EXISTS punches(emp_id TEXT, date TEXT, slot TEXT, json TEXT, PRIMARY KEY(emp_id, date, slot));
CREATE TABLE IF NOT EXISTS leaves(sn TEXT PRIMARY KEY, emp_id TEXT, start TEXT, end TEXT, status TEXT, json TEXT);
CREATE TABLE IF NOT EXISTS overtimes(sn TEXT PRIMARY KEY, emp_id TEXT, start TEXT, end TEXT, status TEXT, json TEXT);
`);

// 舊表一天只能放一個班別，改成「人＋日期＋班別」
if (!db.prepare('PRAGMA table_info(punches)').all().some((c) => c.name === 'slot')) {
  db.exec(`BEGIN;
    ALTER TABLE punches RENAME TO punches_old;
    CREATE TABLE punches(emp_id TEXT, date TEXT, slot TEXT, json TEXT, PRIMARY KEY(emp_id, date, slot));
    INSERT INTO punches SELECT emp_id, date, coalesce(json_extract(json,'$.working_start_time'),''), json FROM punches_old;
    DROP TABLE punches_old;
    COMMIT;`);
}

db.exec('CREATE TABLE IF NOT EXISTS synced(emp_id TEXT, date_from TEXT, date_to TEXT, at TEXT)');
// 舊版按月份記錄同步時間，轉成日期區間
for (const r of db.prepare("SELECT key, value FROM settings WHERE key LIKE 'atd!_%' ESCAPE '!'").all()) {
  const [, month, ...id] = r.key.split('_');
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const day = r.value.slice(0, 10);
  db.prepare('INSERT INTO synced VALUES(?,?,?,?)').run(id.join('_'), `${month}-01`, day < last ? day : last, r.value);
  db.prepare('DELETE FROM settings WHERE key=?').run(r.key);
}

const localDate = () => new Date().toLocaleDateString('sv-SE');
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// 考勤週期：26 日到次月 25 日。offset 0 本期、-1 上一期
function period(today = localDate(), offset = 0) {
  const [y, m, d] = today.split('-').map(Number);
  const start = m - 1 + (d >= 26 ? 0 : -1) + offset;
  const iso = (month, day) => new Date(Date.UTC(y, month, day)).toISOString().slice(0, 10);
  return [iso(start, 26), iso(start + 1, 25)];
}

// 已同步的區間是否蓋滿查詢範圍（未來的日子不要求）
function coverage(empId, from, to, today) {
  const need = to < today ? to : today;
  const rows = db.prepare('SELECT * FROM synced WHERE emp_id=? AND date_from<=? AND date_to>=? ORDER BY date_from')
    .all(empId, to, from);
  let next = from;
  for (const r of rows) if (r.date_from <= next && r.date_to >= next) next = addDays(r.date_to, 1);
  return {
    synced: rows.map((r) => r.at).sort().pop(),
    gap: rows.length && next <= need ? next : '',
  };
}

function savePunches(rows) {
  // 先清掉這次有回傳的日期，班表改過才不會留下舊班別
  const del = db.prepare('DELETE FROM punches WHERE emp_id=? AND date=?');
  for (const r of rows) del.run(r.emp_id, r.working_date);
  const q = db.prepare('INSERT OR REPLACE INTO punches VALUES(?,?,?,?)');
  for (const r of rows) q.run(r.emp_id, r.working_date, r.working_start_time || r.shift_name || '', JSON.stringify(r));
  return rows.length;
}

// kind: 'leave' | 'ot'
function saveSheets(kind, rows) {
  const table = kind === 'leave' ? 'leaves' : 'overtimes';
  const q = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?) ON CONFLICT(sn) DO UPDATE SET
    emp_id=excluded.emp_id, start=excluded.start, end=excluded.end, status=excluded.status, json=excluded.json`);
  for (const r of rows) {
    q.run(String(r[`${kind}_sn`]), r.emp_id, r.start_dttm, r.end_dttm, String(r[`${kind}_data_status`]), JSON.stringify(r));
  }
  return rows.length;
}

// 打卡按「人×月」扣額度，請假、加班按筆扣。一定帶 emp_id，避免把停用員工也算進去
// sheets: false 時只抓打卡（兼職工時用），省請假、加班額度
async function sync(date_st, date_ed, empIds, { sheets = true } = {}) {
  const today = localDate();
  const punchEnd = date_ed < today ? date_ed : today;
  const base = { date_st, date_ed, emp_id: empIds.join(',') };
  const all = { ...base, last_syn_dttm: '2000-01-01 00:00:00' };
  const punches = (await call('atd/get_AtdPunchData', { ...base, date_ed: punchEnd, rtn_shift_info: 'Y', rtn_all_records_by_shift: 'Y' })).data || [];
  savePunches(punches.map((p) => ({ ...p, fetched: today })));
  const leaves = sheets ? (await call('atd/get_EmpLeaveData2', { ...all, data_status: '1,2,3' })).data || [] : [];
  saveSheets('leave', leaves);
  const ots = sheets ? (await call('atd/get_EmpOTData2', { ...all, data_status: '2,3' })).data || [] : [];
  saveSheets('ot', ots);
  const stamp = new Date().toLocaleString('sv-SE');
  for (const id of empIds) db.prepare('INSERT INTO synced VALUES(?,?,?,?)').run(id, date_st, punchEnd, stamp);
  return { people: empIds.length, punches: punches.length, leaves: leaves.length, ots: ots.length };
}

const parseDates = (text) => new Set(String(text || '').match(/\d{4}-\d{2}-\d{2}/g) || []);
const calendar = () => ({ holidays: parseDates(get('holidays')), workdays: parseDates(get('workdays')) });

function isRestDay(date, cal) {
  if (cal.workdays.has(date)) return false;
  return cal.holidays.has(date) || [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
}

const hm = (v) => (v ? v.slice(11, 16) : '');

// 只有已生效 (2) 的請假、加班列入
function judge(p, leaves, cal, today) {
  const date = p.working_date;
  const rest = isRestDay(date, cal);
  const inT = hm(p.clock_in_time), outT = hm(p.clock_out_time);
  const dayLeaves = leaves.filter((l) => l.start.slice(0, 10) <= date && l.end.slice(0, 10) >= date);
  const fullLeave = p.working_start_time && dayLeaves.some((l) =>
    l.start.slice(0, 16) <= p.working_start_time.slice(0, 16) && l.end.slice(0, 16) >= p.working_end_time.slice(0, 16));
  const out = { date, shift: p.shift_name || '', in: inT, out: outT, rest, late: 0, early: 0, missing: false, notes: [] };
  for (const l of dayLeaves) out.notes.push(l.type);
  if (rest) {
    out.notes.unshift(inT || outT ? '假日出勤' : '休假日');
    return out;
  }
  // 兼職班別不限制上下班時間：有打卡算出勤，不判遲到、早退、缺卡（工讀生照一般規則）
  if (/兼職/.test(out.shift) || fullLeave || date > today) return out;
  out.late = Number(p.clock_in_late_min) || 0;
  out.early = Number(p.clock_out_early_min) || 0;
  if (out.late) out.notes.push(`遲到 ${out.late} 分`);
  if (out.early) out.notes.push(`早退 ${out.early} 分`);
  // 今天（或同步當天）尚未下班，不算缺卡；跨夜班以下班那天為準
  if ((p.working_end_time?.slice(0, 10) || date) < (p.fetched && p.fetched < today ? p.fetched : today)) {
    if (!inT && !outT) { out.missing = true; out.notes.push('未打卡'); }
    else if (!inT) { out.missing = true; out.notes.push('缺簽到'); }
    else if (!outT) { out.missing = true; out.notes.push('缺簽退'); }
  }
  return out;
}

const round = (n) => Math.round(n * 100) / 100;
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

// 跨期假單：API 只給整張的天數／時數，按每天佔用的上班時間比例分攤到區間內
function leaveShare(start, end, days, from, to, cal, shift) {
  const [sh, eh] = shift.map(minutes);
  const first = start.slice(0, 10);
  // 跨夜班在隔天早上結束，那個早上算前一天的班
  const last = eh <= sh && minutes(end.slice(11)) <= eh && end.slice(0, 10) > first
    ? addDays(end.slice(0, 10), -1) : end.slice(0, 10);
  const all = [];
  for (let d = first; d <= last; d = addDays(d, 1)) {
    const s = d === first ? Math.max(minutes(start.slice(11)), sh) : sh;
    const e = d === last ? Math.min(minutes(end.slice(11)), eh) : eh;
    // 跨夜班（例如 18:00～06:00）不按時段比例，每天算一整天
    all.push({ d, w: eh > sh ? Math.max(0, e - s) / (eh - sh) : 1, rest: isRestDay(d, cal) });
  }
  const work = all.filter((x) => !x.rest && x.w);
  // 整張天數比工作日還多，代表這個假別連休假日一起算（例如產假）
  const list = work.length && !(days > work.length) ? work : all;
  const total = list.reduce((n, x) => n + x.w, 0);
  if (!total) return first >= from && first <= to ? 1 : 0;
  return list.filter((x) => x.d >= from && x.d <= to).reduce((n, x) => n + x.w, 0) / total;
}

// 跨期加班（跨午夜）：按落在區間內的時間比例
function timeShare(start, end, from, to) {
  const t = (v) => Date.parse(`${v.slice(0, 10)}T${v.slice(11, 16) || '00:00'}Z`);
  const s = t(start), e = t(end);
  if (!(e > s)) return 1;
  const overlap = Math.min(e, t(addDays(to, 1))) - Math.max(s, t(from));
  return Math.max(0, overlap) / (e - s);
}

const sum = (list, pick) => Math.round(list.reduce((n, x) => n + (Number(pick(x)) || 0), 0) * 100) / 100;

function report(empId, from, to, today = localDate()) {
  const sheets = (table) => db.prepare(
    `SELECT * FROM ${table} WHERE emp_id=? AND status='2' AND substr(start,1,10)<=? AND substr(end,1,10)>=? ORDER BY start`)
    .all(empId, to, from).map((r) => ({ ...JSON.parse(r.json), start: r.start, end: r.end }));
  const cal = calendar();
  const punches = db.prepare('SELECT json FROM punches WHERE emp_id=? AND date BETWEEN ? AND ? ORDER BY date, slot')
    .all(empId, from, to).map((r) => JSON.parse(r.json));
  // 班別時間取最近的班表；查詢區間沒有打卡資料時也要知道是不是夜班
  const shifts = db.prepare(`SELECT json FROM punches WHERE emp_id=? AND ifnull(json_extract(json,'$.working_start_time'),'')<>''
    ORDER BY date DESC, slot LIMIT 60`).all(empId).map((r) => JSON.parse(r.json))
    .map((x) => [hm(x.working_start_time), hm(x.working_end_time)]);
  const shiftFor = (start, end) => shifts.find((x) => x[0] === hm(start)) || shifts.find((x) => x[1] === hm(end))
    || shifts[0] || ['09:00', '18:00'];
  const leaves = sheets('leaves').map((l) => {
    const share = leaveShare(l.start, l.end, Number(l.leave_days), from, to, cal, shiftFor(l.start, l.end));
    return {
      ...l, type: l.leave_type_name, split: share < 1,
      days_in: round((Number(l.leave_days) || 0) * share), hours_in: round((Number(l.leave_hours) || 0) * share),
    };
  });
  const ots = sheets('overtimes').map((o) => {
    const share = timeShare(o.actual_start_dttm || o.start, o.actual_end_dttm || o.end, from, to);
    return { ...o, split: share < 1, hours_in: round((Number(o.actual_total_hours ?? o.total_hours) || 0) * share) };
  });
  const days = punches.map((x) => judge(x, leaves, cal, today));
  // 一天可能有多個班別，天數以日期計
  const dates = (pick) => new Set(days.filter(pick).map((d) => d.date)).size;
  return {
    days, leaves, ots, ...coverage(empId, from, to, today),
    total: {
      worked: dates((d) => d.in || d.out),
      lateCount: days.filter((d) => d.late).length, lateMin: sum(days, (d) => d.late),
      earlyCount: days.filter((d) => d.early).length, earlyMin: sum(days, (d) => d.early),
      missing: dates((d) => d.missing),
      leaveDays: sum(leaves, (l) => l.days_in), leaveHours: sum(leaves, (l) => l.hours_in),
      otHours: sum(ots, (o) => o.hours_in),
    },
  };
}

// Excel 開啟用的 CSV；擋掉公式注入
function toCsv(rows) {
  const cell = (v) => {
    const s = String(v ?? '');
    return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  return `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}`;
}

module.exports = { coverage, sync, savePunches, saveSheets, judge, report, period, toCsv };
