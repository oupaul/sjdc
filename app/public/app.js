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

// 圖示檔轉成文字欄位一起送出（不需要另外的檔案上傳套件）
document.querySelector('[data-icon]')?.addEventListener('change', (e) => {
  const input = e.target, hidden = input.form.elements.namedItem('icon'), file = input.files[0];
  hidden.value = '';
  if (!file) return;
  if (file.size > 100 * 1024) { input.value = ''; window.alert('圖示檔案需在 100 KB 以內'); return; }
  const reader = new FileReader();
  reader.onload = () => { hidden.value = reader.result; };
  reader.readAsDataURL(file);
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
    copy.querySelector('.part-info').textContent = '';
    copy.querySelector('.suggest').replaceChildren();
    copy.querySelector('.suggest').hidden = true;
    rows.appendChild(copy);
  });

  // 零件名稱邊打邊搜庫存
  const parts = document.getElementById('parts');
  let timer, latest = 0;
  const field = (row, name) => row.querySelector(`input[name=${name}]`);
  const show = (row, nodes) => {
    const box = row.querySelector('.suggest');
    box.replaceChildren(...nodes);
    box.hidden = !nodes.length;
  };
  const note = (text) => Object.assign(document.createElement('p'), { className: 'hint', textContent: text });
  parts.addEventListener('input', (e) => {
    if (e.target.name !== 'part_name') return;
    const row = e.target.closest('.part'), q = e.target.value.trim();
    // 改過名稱就不再是原本選的料件
    field(row, 'part_no').value = '';
    field(row, 'part_cat').value = '';
    row.querySelector('.part-info').textContent = '';
    clearTimeout(timer);
    const turn = ++latest;
    if (!('stock' in parts.dataset) || q.length < 2) return show(row, []);
    timer = setTimeout(async () => {
      let data;
      try { data = await (await fetch(`/parts/search?${new URLSearchParams({ q })}`)).json(); } catch { data = { error: '庫存查詢失敗' }; }
      if (turn !== latest) return;
      if (data.error) return show(row, [note(`${data.error}，可直接手動輸入`)]);
      if (!data.items.length) return show(row, [note('庫存查無符合品項，可直接手動輸入')]);
      show(row, data.items.map((item) => {
        const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'sub', textContent: `${item.partNumber}　${item.name}　可銷售 ${item.available}${item.unit}` });
        btn.addEventListener('click', () => {
          field(row, 'part_name').value = item.name;
          field(row, 'part_no').value = item.partNumber;
          field(row, 'part_cat').value = item.category;
          row.querySelector('.part-info').textContent = `料號 ${item.partNumber}${item.category ? `・${item.category}` : ''}`;
          if (!field(row, 'part_qty').value) field(row, 'part_qty').value = '1';
          show(row, []);
        });
        return btn;
      }));
    }, 400);
  });
}
