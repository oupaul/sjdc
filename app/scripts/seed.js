// 用已存的 API 回應建立測試資料（不扣額度）。管理員密碼由 stdin 傳入。
// 用法：node scripts/seed.js <samples 目錄> <管理員帳號>
const fs = require('node:fs');
const path = require('node:path');
const { db } = require('../src/db');
const store = require('../src/store');
const { hash } = require('../src/auth');

const [dir, admin] = process.argv.slice(2);
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
store.saveUsers(read('get_UserData.json').data);
store.saveJobs(read('get_JobResult.json').data);
const password = fs.readFileSync(0, 'utf8').trim();
const r = db.prepare("UPDATE users SET role='admin', pass=? WHERE lower(user_id)=lower(?)").run(hash(password), admin);
if (!r.changes) throw new Error('找不到管理員帳號');
console.log('seed 完成（下拉選項請在管理頁按「更新下拉選項」）');
