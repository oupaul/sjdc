// 複製（http 非 localhost 時沒有 clipboard API，改用 execCommand）
document.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
  const box = document.getElementById(btn.dataset.copy);
  try { await navigator.clipboard.writeText(box.value); } catch { box.select(); document.execCommand('copy'); }
  btn.textContent = '已複製';
  setTimeout(() => { btn.textContent = '複製'; }, 1500);
}));

document.querySelectorAll('form[data-confirm]').forEach((f) =>
  f.addEventListener('submit', (e) => { if (!window.confirm(f.dataset.confirm)) e.preventDefault(); }));

document.querySelectorAll('[data-check]').forEach((btn) => btn.addEventListener('click', () =>
  btn.closest('fieldset').querySelectorAll('input[type=checkbox]').forEach((i) => { i.checked = !!btn.dataset.check; })));

document.querySelector('[data-menu]')?.addEventListener('click', (e) => {
  const open = document.getElementById('menu').classList.toggle('open');
  e.currentTarget.setAttribute('aria-expanded', String(open));
});

const sheet = document.querySelector('.sheet');
if (sheet) {
  const el = (n) => sheet.elements.namedItem(n);
  const customers = JSON.parse(document.getElementById('customers').dataset.json);
  let current;
  el('cust_name').addEventListener('change', () => {
    current = customers.find((c) => c.name === el('cust_name').value);
    const list = document.getElementById('contactlist');
    list.replaceChildren(...(current?.contacts || []).map((c) => new Option(c.name, c.name)));
    if (!current) return;
    el('address').value = current.address;
    el('cust_class').value = current.cust_class;
    el('contact').value = current.contacts[0]?.name || '';
    el('phone').value = current.contacts[0]?.phone || '';
  });
  el('contact').addEventListener('change', () => {
    const c = current?.contacts.find((x) => x.name === el('contact').value);
    if (c) el('phone').value = c.phone;
  });
  const calc = () => {
    const s = el('start_date').value, e = el('end_date').value || s;
    const days = (Date.parse(e) - Date.parse(s)) / 86400000;
    el('days').value = days >= 0 ? days : '';
    const h = (Date.parse(`${e}T${el('end_time').value}Z`) - Date.parse(`${s}T${el('start_time').value}Z`)) / 3600000;
    el('hours').value = h >= 0 ? Math.round(h * 100) / 100 : '';
  };
  ['start_date', 'end_date', 'start_time', 'end_time'].forEach((n) => el(n).addEventListener('input', calc));
  document.getElementById('addpart').addEventListener('click', () => {
    const rows = document.getElementById('parts');
    const copy = rows.lastElementChild.cloneNode(true);
    copy.querySelectorAll('input').forEach((i) => { i.value = ''; });
    rows.appendChild(copy);
  });
}
