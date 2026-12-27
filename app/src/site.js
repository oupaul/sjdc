// 瀏覽器分頁的名稱與圖示（管理員在系統設定調整）
const { db, get, set } = require('./db');

const DEFAULT_TITLE = '維護記錄系統';
const MAX_ICON = 100 * 1024;
// 只看檔頭判斷格式；不收 SVG（可夾帶指令碼）
const TYPES = [['image/png', '89504e470d0a1a0a'], ['image/x-icon', '00000100']];

const title = () => get('tab_title') || DEFAULT_TITLE;
const icon = () => JSON.parse(get('tab_icon') || 'null');
const fail = (message) => Object.assign(new Error(message), { expose: true });

// dataUrl 空白代表圖示不變
function save({ name, dataUrl, remove }) {
  let next;
  if (dataUrl) {
    const data = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
    const type = TYPES.find(([, magic]) => data.subarray(0, magic.length / 2).toString('hex') === magic)?.[0];
    if (!type) throw fail('圖示只接受 PNG 或 ICO 檔');
    if (data.length > MAX_ICON) throw fail('圖示檔案需在 100 KB 以內');
    next = { type, data: data.toString('base64'), v: Date.now() };
  }
  set('tab_title', name.trim().slice(0, 40));
  if (next) set('tab_icon', JSON.stringify(next));
  else if (remove) db.prepare("DELETE FROM settings WHERE key='tab_icon'").run();
}

module.exports = { DEFAULT_TITLE, title, icon, save };
