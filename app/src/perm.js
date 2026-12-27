// 角色權限。管理員固定全開；其他角色可在系統設定調整。系統設定本身只給管理員，不列入可勾選項目
const { get, set } = require('./db');
const { partTimeIds } = require('./parttime');

const ROLES = { engineer: '同仁', parttime: '兼職', manager: '主管', admin: '管理員' };
const SCOPED = { records: '紀錄查詢', attendance: '考勤', parttime: '兼職工時' };
const FLAGS = {
  create: '新增紀錄單', review: '審核送出（扣額度）', stockAll: '出庫確認（全部）', tasks: '績效匯出（涉及獎金）',
  syncAttendance: '同步考勤（扣額度）', syncData: '同步任務與客戶（扣額度）',
};
const SCOPES = { none: '不開放', own: '自己', all: '全部' };

const preset = (records, attendance, parttime, review = false) =>
  ({ records, attendance, parttime, create: true, review, stockAll: false, tasks: false, syncAttendance: false, syncData: false });
const DEFAULTS = {
  engineer: preset('own', 'own', 'none'),
  parttime: preset('own', 'none', 'own'),
  manager: preset('all', 'all', 'all', true),
};
const ADMIN = { records: 'all', attendance: 'all', parttime: 'all', create: true, review: true, stockAll: true, tasks: true, syncAttendance: true, syncData: true };

// 只接受已知的角色、項目與值；缺的沿用預設
function clean(input) {
  return Object.fromEntries(Object.entries(DEFAULTS).map(([role, base]) => {
    const given = input?.[role] || {};
    return [role, Object.fromEntries(Object.keys(base).map((key) => {
      const v = given[key];
      if (key in SCOPED) return [key, Object.hasOwn(SCOPES, v) ? v : base[key]];
      return [key, typeof v === 'boolean' ? v : base[key]];
    }))];
  }));
}

const table = () => clean(JSON.parse(get('perms') || 'null'));
const save = (input) => set('perms', JSON.stringify(clean(input)));

// 設為「同仁」但班別是兼職的人，套用兼職權限
function roleOf(user, part = partTimeIds()) {
  if (user.role === 'engineer' && part.has(user.user_id)) return 'parttime';
  return Object.hasOwn(ROLES, user.role) ? user.role : 'engineer';
}

function forUser(user) {
  const role = roleOf(user);
  return { role, ...(role === 'admin' ? ADMIN : table()[role]) };
}

module.exports = { ROLES, SCOPED, FLAGS, SCOPES, table, save, roleOf, forUser };
