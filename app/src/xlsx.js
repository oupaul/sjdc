// 最小的 xlsx 寫出（zip 不壓縮）與讀取第一張工作表，避免多裝套件
const zlib = require('node:zlib');

function zip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), n = Buffer.from(name), crc = zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // 檔名 UTF-8
    head.writeUInt32LE(0x00210000, 10); // 固定日期 1980-01-01
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 30); // 版本到檔名長度，欄位順序相同
    entry.writeUInt32LE(offset, 42);
    local.push(head, n, data);
    central.push(entry, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dir, end]);
}

const esc = (v) => String(v)
  .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '') // XML 不允許的控制字元
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\r/g, '');

// 數字寫成數值，其他一律文字（不會被當公式執行）
const cell = (v, ref) => (typeof v === 'number' && Number.isFinite(v) ? `<c r="${ref}"><v>${v}</v></c>`
  : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v ?? '')}</t></is></c>`);
// 欄名 A、B…Z、AA；exceljs 需要每一列、每一格都有座標
const col = (i) => (i < 26 ? '' : col(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));
const row = (cells, n) => `<row r="${n}">${cells.map((v, i) => cell(v, col(i) + n)).join('')}</row>`;

const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P = 'http://schemas.openxmlformats.org/package/2006';
const M = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

// more：其他工作表 [[名稱, 列], …]
function toXlsx(rows, name = '維護紀錄', more = []) {
  const sheets = [[name, rows], ...more];
  const each = (f) => sheets.map((sheet, i) => f(sheet, i + 1)).join('');
  return zip([
    ['[Content_Types].xml', `${X}<Types xmlns="${P}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${M}.sheet.main+xml"/>${each((_, n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${M}.worksheet+xml"/>`)}</Types>`],
    ['_rels/.rels', `${X}<Relationships xmlns="${P}/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${X}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>${each(([title], n) => `<sheet name="${esc(title)}" sheetId="${n}" r:id="rId${n}"/>`)}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${X}<Relationships xmlns="${P}/relationships">${each((_, n) => `<Relationship Id="rId${n}" Type="${R}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}</Relationships>`],
    ...sheets.map(([, list], i) => [`xl/worksheets/sheet${i + 1}.xml`, `${X}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${list.map((r, n) => row(r, n + 1)).join('')}</sheetData></worksheet>`]),
  ]);
}

const LIMIT = 5 * 1024 * 1024; // 解壓後單一檔案上限，擋壓縮炸彈

function unzip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip');
  const files = new Map();
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), n = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + n);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    files.set(name, () => {
      const data = buf.subarray(start, start + size);
      return (method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: LIMIT }) : data).toString('utf8');
    });
    at += 46 + n + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return files;
}

const unesc = (v) => v.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, k) => {
  if (k[0] !== '#') return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k.toLowerCase()] ?? all;
  const code = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
// 一格可能分成多段不同格式的文字；注音標示（rPh）不算內容
const text = (xml) => unesc([...xml.replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''))
  .replace(/_x000D_/g, '').replace(/\r\n?/g, '\n');
const colIndex = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;

// 回傳第一張工作表的列（依列號擺放）；數值格回傳 number，其他回傳字串
function readXlsx(buf) {
  const files = unzip(buf);
  const load = (name) => files.get(name)?.() || '';
  const first = /<sheet\s[^>]*r:id="([^"]+)"/.exec(load('xl/workbook.xml'))?.[1];
  const rel = [...load('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\s[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${first}"`));
  const target = /Target="([^"]+)"/.exec(rel || '')?.[1] || 'worksheets/sheet1.xml';
  const sheet = load(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
  if (!sheet) throw new Error('no sheet');
  const shared = [...load('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]));
  const rows = [];
  for (const [, n, body] of sheet.matchAll(/<row\s[^>]*?r="(\d+)"[^>]*?(?<!\/)>([\s\S]*?)<\/row>/g)) {
    if (Number(n) > 10000) break;
    const cells = [];
    for (const [, attrs, inner = ''] of body.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /r="([A-Z]{1,3})\d+"/.exec(attrs)?.[1];
      if (!ref) continue;
      const type = /t="(\w+)"/.exec(attrs)?.[1] || 'n';
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value = '';
      if (type === 'inlineStr') value = text(inner);
      else if (v !== undefined && type === 's') value = shared[Number(v)] ?? '';
      else if (v !== undefined) value = type === 'n' ? Number(v) : text(`<t>${v}</t>`);
      cells[colIndex(ref)] = value;
    }
    rows[Number(n) - 1] = cells;
  }
  return rows;
}

module.exports = { toXlsx, readXlsx };
