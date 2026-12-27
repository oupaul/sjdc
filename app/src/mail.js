// 通知信：用 M365 登入同一組應用程式與憑證，透過 Microsoft Graph 以指定信箱寄出。
// 寄信權限請用 Exchange 的應用程式 RBAC 限定單一信箱（docs/mail-setup.md）
const { db, get, set } = require('./db');
const sso = require('./sso');

// GRAPH_URL 僅供測試指向本機假的服務
const graph = () => process.env.GRAPH_URL || 'https://graph.microsoft.com';
const fail = (message) => Object.assign(new Error(message), { expose: true });

const sender = () => get('mail_sender') || '';
const enabled = () => Boolean(sender() && sso.enabled());
const lastError = () => JSON.parse(get('mail_error') || 'null');

function save(address) {
  const value = address.trim().toLowerCase();
  if (!value) return db.prepare("DELETE FROM settings WHERE key IN ('mail_sender','mail_error')").run();
  if (!/^[^\s@/\\?#]+@[^\s@/\\?#]+\.[a-z]{2,}$/.test(value)) throw fail('寄件信箱格式不正確');
  if (!sso.enabled()) throw fail('請先完成上方的 Microsoft 365 登入設定');
  set('mail_sender', value);
}

async function send(to, subject, text) {
  if (!enabled() || !to.length) return;
  try {
    const res = await fetch(`${graph()}/v1.0/users/${encodeURIComponent(sender())}/sendMail`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${await sso.appToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: { subject, body: { contentType: 'Text', content: text }, toRecipients: to.map((address) => ({ emailAddress: { address } })) },
        saveToSentItems: false,
      }),
    });
    if (!res.ok) {
      const code = (await res.json().catch(() => null))?.error?.code || '';
      throw fail(res.status === 403 ? '沒有用這個信箱寄信的權限，請檢查 Exchange 的授權（新授權最長需 2 小時生效）' : `寄信失敗（${res.status} ${code}）`);
    }
    db.prepare("DELETE FROM settings WHERE key='mail_error'").run();
  } catch (e) {
    console.error('mail failed:', e.expose ? e.message : e.error || e.code || e.message);
    const message = e.expose ? e.message : '無法取得寄信授權或連不到 Microsoft';
    set('mail_error', JSON.stringify({ message, at: new Date().toLocaleString('sv-SE') }));
    throw fail(message);
  }
}

module.exports = { sender, enabled, save, send, lastError };
