// 兼職工時：只看打卡，按自然月加總實際分鐘數（不扣休息、假日不另計）
const { db, get } = require('./db');
const { coverage } = require('./attendance');

const PART = /兼職/;
const LONG = 16 * 60; // 超過就請人工確認
const MAX = 24 * 60; // 超過視為兩次不相干的打卡

const ms = (t) => Date.parse(`${t.slice(0, 10)}T${t.slice(11, 16)}Z`);

// 兼職名單：最近一天的班別含「兼職」者，加上管理員手動指定的人（新進、尚未同步）
function partTimeIds() {
  const ids = new Set(JSON.parse(get('parttime') || '[]'));
  const rows = db.prepare(`SELECT p.emp_id, p.json FROM punches p
    JOIN (SELECT emp_id, max(date) date FROM punches GROUP BY emp_id) last ON last.emp_id=p.emp_id AND last.date=p.date`).all();
  for (const r of rows) if (PART.test(JSON.parse(r.json).shift_name || '')) ids.add(r.emp_id);
  return ids;
}

// 一天多個班別時，簽到和簽退可能落在不同班別，所以全部打卡合併後依時間配對
function pair(rows) {
  const events = new Map();
  for (const r of rows) {
    for (const [type, time] of [['in', r.clock_in_time], ['out', r.clock_out_time]]) {
      // 重疊的班別可能回傳同一筆打卡
      if (time && !events.has(type + time)) events.set(type + time, { type, time, shift: r.shift_name || '' });
    }
  }
  const out = [];
  let open;
  const push = (i, o, note = '') => {
    const minutes = i && o ? (ms(o.time) - ms(i.time)) / 60000 : 0;
    out.push({
      date: (i || o).time.slice(0, 10), in: i?.time || '', out: o?.time || '', minutes, shift: (i || o).shift,
      note: note || (minutes > LONG ? '超過 16 小時，請確認' : ''),
    });
  };
  for (const e of [...events.values()].sort((a, b) => ms(a.time) - ms(b.time) || (a.type === 'in' ? -1 : 1))) {
    if (e.type === 'in') {
      if (open) push(open, null, '缺簽退');
      open = e;
    } else if (open && ms(e.time) - ms(open.time) <= MAX * 60000) {
      push(open, e);
      open = null;
    } else {
      if (open) push(open, null, '缺簽退');
      open = null;
      push(null, e, '缺簽到');
    }
  }
  if (open) push(open, null, '缺簽退');
  return out;
}

function report(empId, from, to, today = new Date().toLocaleDateString('sv-SE')) {
  // 前後各多取一天，跨月的夜班才配得起來
  const rows = db.prepare("SELECT json FROM punches WHERE emp_id=? AND date BETWEEN date(?,'-1 day') AND date(?,'+1 day')")
    .all(empId, from, to).map((r) => JSON.parse(r.json));
  const list = pair(rows).filter((x) => x.date >= from && x.date <= to);
  return {
    list, ...coverage(empId, from, to, today),
    total: {
      days: new Set(list.filter((x) => x.minutes).map((x) => x.date)).size,
      minutes: list.reduce((n, x) => n + x.minutes, 0),
      check: list.filter((x) => x.note).length,
    },
  };
}

// offset 0 本月、-1 上月
function month(today, offset) {
  const [y, m] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + offset, 1)).toISOString().slice(0, 7);
}

const hours = (min) => Math.round((min / 60) * 100) / 100;
const hhmm = (min) => `${Math.floor(min / 60)} 時 ${min % 60} 分`;

module.exports = { partTimeIds, pair, report, month, hours, hhmm };
