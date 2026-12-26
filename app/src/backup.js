// 每日備份：取一致的快照、驗證後才改名，保留最近 14 份
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const KEEP = 14;
const NAME = /^sjdc-\d{4}-\d{2}-\d{2}\.db$/;

function backup(source, dir, day = new Date().toLocaleDateString('sv-SE')) {
  const target = path.join(dir, `sjdc-${day}.db`), temp = `${target}.tmp`;
  fs.rmSync(temp, { force: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try { db.prepare('VACUUM INTO ?').run(temp); } finally { db.close(); }
  const copy = new DatabaseSync(temp, { readOnly: true });
  try {
    const check = copy.prepare('PRAGMA integrity_check').get().integrity_check;
    if (check !== 'ok') throw new Error(`備份檔檢查失敗：${check}`);
  } finally { copy.close(); }
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, target);
  // 只有這次成功才清舊檔
  for (const old of fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().slice(0, -KEEP)) fs.rmSync(path.join(dir, old));
  return target;
}

if (require.main === module) {
  const data = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  console.log(`已備份 ${backup(path.join(data, 'sjdc.db'), process.env.BACKUP_DIR || '/var/backups/sjdc')}`);
}
module.exports = { backup };
