// 表單「維護記錄單_第二版_複製」的欄位對照（由實際回傳資料取得）
const FORM_ID = process.env.SJDC_FORM_ID || 'F20200925163657';
const ITEMS = {
  item_1: 'job_no', item_2: 'call_date', item_3: 'engineer', item_4: 'cust_name', item_5: 'contact',
  item_6: 'phone', item_7: 'address', item_8: 'category', item_9: 'work', item_10: 'need',
  item_11: 'start_date', item_12: 'start_time', item_13: 'end_time', item_14: 'handling',
  item_15: 'note',
  item_27: 'cust_class', item_29: 'end_date', item_30: 'days', item_31: 'calc_hours',
  item_32: 'hours', item_99: 'total',
};
const SIGNATURE_ITEMS = new Set(['item_39']);
const KEYS = Object.values(ITEMS);

function fromReply(replyData = []) {
  const data = {}, extra = [];
  for (const it of replyData) {
    if (SIGNATURE_ITEMS.has(it.item_field_id)) continue;
    const values = (it.item_value || []).map(String);
    const key = ITEMS[it.item_field_id];
    if (key) data[key] = values.join('\n');
    else if (values.some((v) => v.trim())) extra.push({ name: it.item_name || it.item_field_id, values });
  }
  if (extra.length) data.extra = extra;
  return data;
}

// 日期差與工時（跨日以實際起訖時間計算）
function compute(d) {
  const day = (s) => Date.parse(`${s}T00:00:00Z`);
  const at = (s, t) => Date.parse(`${s}T${t}:00Z`);
  const end = d.end_date || d.start_date;
  const out = { days: '', hours: '' };
  const days = (day(end) - day(d.start_date)) / 86400000;
  if (days >= 0) out.days = String(days);
  const hours = (at(end, d.end_time) - at(d.start_date, d.start_time)) / 3600000;
  if (hours >= 0) out.hours = String(Math.round(hours * 100) / 100);
  return out;
}

// 回覆客戶用文字。client 版不含備註、零件備註與金額
function replyText(d, mode = 'client') {
  const when = [d.start_date, d.start_time].filter(Boolean).join(' ');
  const until = [d.end_date !== d.start_date ? d.end_date : '', d.end_time].filter(Boolean).join(' ');
  const parts = (d.parts || []).filter((p) => p.name);
  const lines = [
    d.job_no && `叫修編號：${d.job_no}`,
    d.cust_name && `客戶名稱：${d.cust_name}`,
    d.contact && `聯絡人：${d.contact}`,
    d.need && `\n【需求說明】\n${d.need}`,
    when && `\n【處理時間】\n${when}${until ? ` ～ ${until}` : ''}${d.hours ? `（${d.hours} 小時）` : ''}`,
    d.handling && `\n【處理說明】\n${d.handling}`,
    parts.length && `\n【零件更換】\n${parts.map((p) => `${p.name} x ${p.qty || 1}`).join('\n')}`,
    d.engineer && `\n工程人員：${d.engineer}`,
  ];
  if (mode === 'internal') {
    lines.push(
      d.note && `\n【備註說明】\n${d.note}`,
      d.total && `總金額(含稅)：${d.total}`,
      ...(d.extra || []).map((e) => `${e.name}：${e.values.join('、')}`),
    );
  }
  return lines.filter(Boolean).join('\n');
}

module.exports = { FORM_ID, ITEMS, KEYS, fromReply, compute, replyText };
