const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sjdc-test-'));
const app = require('../src/server');
const importer = require('../src/importer');
const { toXlsx, readXlsx } = require('../src/xlsx');
const { db } = require('../src/db');
const store = require('../src/store');

const head = importer.COLUMNS.map((c) => c[1]);
const line = (values) => importer.COLUMNS.map(([key]) => values[key] ?? '');
const sheet = (...rows) => toXlsx([head, ...rows.map(line)]);

// 模擬 Excel 另存的檔案：壓縮、共用字串、分段文字
function excelFile() {
  const files = [
    ['xl/workbook.xml', '<workbook><sheets><sheet name="a" sheetId="1" r:id="rId3"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId3" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/sharedStrings.xml', '<sst><si><r><t>甲</t></r><r><t xml:space="preserve">公司 &amp; Co</t></r></si></sst>'],
    ['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"/><row r="2" spans="1:3"><c r="A2" t="s"><v>0</v></c><c r="B2" s="1"/><c r="C2"><v>46027</v></c></row></sheetData></worksheet>'],
  ];
  const local = [], central = [];
  let offset = 0;
  for (const [name, body] of files) {
    const raw = Buffer.from(body), data = zlib.deflateRawSync(raw), n = Buffer.from(name);
    const h = Buffer.alloc(30), e = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(n.length, 26);
    e.writeUInt32LE(0x02014b50, 0); e.writeUInt16LE(8, 10); e.writeUInt32LE(data.length, 20); e.writeUInt16LE(n.length, 28); e.writeUInt32LE(offset, 42);
    local.push(h, n, data); central.push(e, n); offset += 30 + n.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

test('讀取 Excel 另存的檔案', () => {
  assert.deepStrictEqual(readXlsx(excelFile())[1], ['甲公司 & Co', '', 46027]);
});

test('匯入：日期時間轉換、檢查、歸屬、編號', () => {
  store.saveCustomers([{ cust_id: 'C1', cust_name: '甲公司', cust_address: '某路 1 號', cust_type_names: 'VIP' }]);
  db.prepare("INSERT INTO users(user_id,name,role,enabled) VALUES('w','王一','engineer',1)").run();
  const rows = importer.read(sheet(
    { cust_name: '甲公司', engineer: '王一', start_date: 46027, start_time: 0.375, end_time: '11:00', part_name: '風扇；電源', part_qty: '2；1', part_op: '借測' },
    { cust_name: '沒有這家', start_date: '2027/1/5' },
  ));
  assert.deepStrictEqual([rows[0].start_date, rows[0].start_time, rows[1].start_date, rows[1].line], ['2026-01-05', '09:00', '2027-01-05', 3]);
  const boss = { user_id: 'boss', name: '管理', perm: { records: 'all' } };
  const [a, b] = importer.check(rows, boss);
  assert.deepStrictEqual([a.errors, a.owners, a.data.hours, a.data.address, a.data.parts.map((p) => p.op)], [[], ['w'], '2', '某路 1 號', ['loan', 'loan']]);
  assert.ok(b.warnings.some((m) => m.includes('客戶清單')));
  assert.deepStrictEqual(importer.check(rows, { user_id: 'me', name: '我', perm: { records: 'own' } })[0].owners, ['me']);

  const bad = importer.check(importer.read(sheet(
    { start_date: '昨天' }, { cust_name: '甲公司', job_no: 'M2701-0001', part_name: 'x', part_op: '亂填' },
    { cust_name: '甲公司', job_no: 'A1' }, { cust_name: '甲公司', job_no: 'A1', start_date: '2027-01-05', start_time: '10:00', end_time: '09:00' },
  )), boss);
  assert.deepStrictEqual(bad.map((i) => i.errors.length), [2, 2, 0, 2]);
  assert.throws(() => importer.read(Buffer.from('not excel')), /範本/);
  assert.throws(() => importer.read(toXlsx([['客戶名稱'], ['甲公司']])), /缺少欄位/);
});

test('匯入頁面：下載範本、預覽、確認、不重複建立', async (t) => {
  db.prepare("INSERT INTO users(user_id,name,role,enabled,pass) VALUES('boss','管理','admin',1,?)").run(require('../src/auth').hash('p'.repeat(12)));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (url, body) => {
    const r = await fetch(base + url, { method: body ? 'POST' : 'GET', headers: { cookie }, body: body && new URLSearchParams(body), redirect: 'manual' });
    if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
  };
  await req('/login', { user_id: 'boss', password: 'p'.repeat(12) });
  const csrf = /name="_csrf" value="([^"]+)"/.exec((await req('/import')).buf.toString())[1];
  assert.deepStrictEqual(readXlsx((await req('/import/template.xlsx')).buf)[0], head);
  assert.strictEqual((await req('/import/preview', {})).status, 403);

  const file = `data:x;base64,${sheet({ cust_name: '甲公司', need: '"<匯入>"', handling: '中'.repeat(100000) }).toString('base64')}`;
  const page = (await req('/import/preview', { _csrf: csrf, file })).buf.toString();
  assert.match(page, /確認匯入 1 筆/);
  const data = /name="data" value="([^"]*)"/.exec(page)[1].replace(/&#34;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const count = () => db.prepare("SELECT count(*) n FROM records WHERE source='draft'").get().n;
  assert.strictEqual(count(), 0);
  assert.match((await req('/import/confirm', { _csrf: csrf, data })).buf.toString(), /已建立 1 筆草稿（M\d{4}-0001）/);
  assert.match((await req('/import/confirm', { _csrf: csrf, data })).buf.toString(), /剛剛已經匯入過/);
  assert.strictEqual(count(), 1);
});
