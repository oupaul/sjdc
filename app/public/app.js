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

// 匯入的 Excel 同樣轉成文字欄位送出；讀完之前不能按上傳
document.querySelector('[data-upload]')?.addEventListener('change', (e) => {
  const input = e.target, hidden = input.form.elements.namedItem('file'), button = input.form.querySelector('button'), file = input.files[0];
  hidden.value = '';
  if (!file) return;
  if (file.size > 1024 * 1024) { input.value = ''; window.alert('檔案需在 1 MB 以內'); return; }
  button.disabled = true;
  const reader = new FileReader();
  reader.onload = () => { hidden.value = reader.result; button.disabled = false; };
  reader.readAsDataURL(file);
});

// 網頁通知：每分鐘查一次，有新的就跳提示（已開啟桌面通知時一併跳出）
if (document.querySelector('[data-notify]')) (() => {
  const link = document.querySelector('a[href="/notifications"]');
  const title = document.title.replace(/^\(\d+\) /, '');
  const desktop = document.querySelector('[data-desktop]');
  if (desktop && 'Notification' in window && Notification.permission === 'default') {
    desktop.hidden = false;
    desktop.addEventListener('click', async () => { await Notification.requestPermission(); desktop.hidden = true; });
  }
  const toast = (item) => {
    const box = Object.assign(document.createElement('div'), { className: 'toast' });
    const close = Object.assign(document.createElement('button'), { type: 'button', className: 'sub', textContent: '關閉' });
    close.addEventListener('click', () => box.remove());
    box.append(Object.assign(document.createElement('a'), { href: item.link, textContent: item.text }), close);
    document.getElementById('toasts').append(box);
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification('維護記錄系統', { body: item.text, tag: `sjdc-${item.id}` });
      n.onclick = () => { window.focus(); location.assign(item.link); };
    }
  };
  const poll = async () => {
    let data;
    try { data = await (await fetch('/notifications/poll')).json(); } catch { return; } // 登入過期時回應不是 JSON
    link.textContent = data.unread ? `通知（${data.unread}）` : '通知';
    document.title = data.unread ? `(${data.unread}) ${title}` : title;
    // 同一則只提示一次（跨分頁、換頁都算）
    const key = `notified:${document.querySelector('[data-notify]').dataset.notify}`;
    const seen = Number(localStorage.getItem(key) || 0);
    const fresh = data.items.filter((i) => i.id > seen).reverse();
    if (fresh.length) localStorage.setItem(key, String(fresh.at(-1).id));
    fresh.forEach(toast);
  };
  poll();
  setInterval(poll, 60000);
})();

const sheet = document.querySelector('.sheet');
if (sheet) (() => {
  const el = (n) => sheet.elements.namedItem(n);
  const customers = JSON.parse(document.getElementById('customers').dataset.json);
  const selected = () => customers.find((c) => c.name === el('cust_name').value);
  el('cust_name').addEventListener('change', () => {
    const current = selected();
    if (!current) return;
    el('address').value = current.address;
    el('cust_class').value = current.cust_class;
    el('contact').value = current.contacts[0]?.name || '';
    el('phone').value = current.contacts[0]?.phone || '';
  });
  el('contact').addEventListener('change', () => {
    const c = selected()?.contacts.find((x) => x.name === el('contact').value);
    if (c) el('phone').value = c.phone;
  });
  // 可捲動的挑選清單（手機內建的建議清單只顯示兩三筆）。點欄位列出全部，打字篩選，字詞順序不拘
  const combo = (input, choices) => {
    const wrap = input.closest('.combo'), box = wrap.querySelector('.suggest');
    const close = () => { box.hidden = true; };
    const open = (query) => {
      const words = query.trim().toLowerCase().split(/\s+/);
      const all = choices();
      const found = all.filter((c) => words.every((w) => c.name.toLowerCase().includes(w)));
      box.replaceChildren(...found.map((c) => {
        const btn = Object.assign(document.createElement('button'), { type: 'button', className: 'sub', textContent: c.name });
        btn.addEventListener('click', () => {
          input.value = c.name;
          close();
          input.dispatchEvent(new Event('change'));
        });
        return btn;
      }));
      if (!found.length && all.length) box.append(Object.assign(document.createElement('p'), { className: 'hint', textContent: '清單中查無符合，可直接使用輸入的文字' }));
      box.hidden = !box.childElementCount;
    };
    input.addEventListener('focus', () => {
      open('');
      // 手機上把欄位捲到上方，清單才不會被鍵盤蓋住
      if (window.matchMedia('(max-width:768px)').matches) input.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    input.addEventListener('click', () => { if (box.hidden) open(''); });
    input.addEventListener('input', () => open(input.value));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') return close();
      // 清單開著時按 Enter 只收合清單，不送出整張表單
      if (e.key === 'Enter' && !box.hidden) { e.preventDefault(); close(); input.blur(); }
      if (e.key === 'Tab') close();
    });
    document.addEventListener('pointerdown', (e) => { if (!wrap.contains(e.target)) close(); });
  };
  combo(el('cust_name'), () => customers);
  combo(el('contact'), () => selected()?.contacts || []);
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
    copy.querySelector('select').value = 'out';
    copy.querySelector('.suggest').replaceChildren();
    copy.querySelector('.suggest').hidden = true;
    rows.appendChild(copy);
  });

  // 移除零件列；只剩一列時清空內容，保留可填寫的空白列
  document.getElementById('parts').addEventListener('click', (e) => {
    if (!e.target.classList.contains('part-remove')) return;
    const row = e.target.closest('.part');
    if (row.parentElement.children.length > 1) return row.remove();
    row.querySelectorAll('input').forEach((i) => { i.value = ''; });
    row.querySelector('select').value = 'out';
    row.querySelector('.part-info').textContent = '';
    row.querySelector('.suggest').hidden = true;
  });

  // 零件：直接打字搜尋，或開啟清單依分類挑選。清單整批抓一次，在瀏覽器端篩選
  const parts = document.getElementById('parts');
  if (!('stock' in parts.dataset)) return;
  let catalog, latest = 0;
  const load = () => {
    catalog ||= fetch('/parts/catalog').then(async (r) => {
      const data = await r.json();
      if (!r.ok) throw new Error(data.error);
      const rank = new Map(data.frequent.map((no, i) => [no, i]));
      data.items.sort((a, b) => (rank.get(a.partNumber) ?? 99) - (rank.get(b.partNumber) ?? 99) || a.partNumber.localeCompare(b.partNumber));
      return data.items.map((i) => ({ ...i, frequent: rank.has(i.partNumber), text: `${i.partNumber} ${i.name} ${i.category} ${i.barcode}`.toLowerCase() }));
    }).catch((e) => { catalog = null; throw new Error(e.message || '庫存查詢失敗'); });
    return catalog;
  };
  // 每個字詞都要出現，順序不拘
  const match = (item, q) => q.toLowerCase().split(/\s+/).every((word) => item.text.includes(word));
  const field = (row, name) => row.querySelector(`input[name=${name}]`);
  const note = (text) => Object.assign(document.createElement('p'), { className: 'hint', textContent: text });
  const show = (box, nodes) => { box.replaceChildren(...nodes); box.hidden = !nodes.length; };
  const option = (item, choose) => {
    const btn = Object.assign(document.createElement('button'), {
      type: 'button', className: 'sub',
      textContent: `${item.frequent ? '［常用］' : ''}${item.partNumber}　${item.name}　可銷售 ${item.available}${item.unit}`,
    });
    btn.addEventListener('click', () => choose(item));
    return btn;
  };
  const fill = (row, item) => {
    field(row, 'part_name').value = item.name;
    field(row, 'part_no').value = item.partNumber;
    field(row, 'part_cat').value = item.category;
    row.querySelector('.part-info').textContent = `料號 ${item.partNumber}${item.category ? `・${item.category}` : ''}`;
    if (!field(row, 'part_qty').value) field(row, 'part_qty').value = '1';
    show(row.querySelector('.suggest'), []);
  };

  parts.addEventListener('input', async (e) => {
    if (e.target.name !== 'part_name') return;
    const row = e.target.closest('.part'), box = row.querySelector('.suggest'), q = e.target.value.trim();
    // 改過名稱就不再是原本選的料件
    field(row, 'part_no').value = '';
    field(row, 'part_cat').value = '';
    row.querySelector('.part-info').textContent = '';
    const turn = ++latest;
    if (q.length < 2) return show(box, []);
    let items;
    try { items = await load(); } catch (err) { if (turn === latest) show(box, [note(`${err.message}，可直接手動輸入`)]); return; }
    if (turn !== latest) return;
    const found = items.filter((i) => match(i, q)).slice(0, 8);
    show(box, found.length ? found.map((i) => option(i, (item) => fill(row, item))) : [note('庫存查無符合品項，可直接手動輸入')]);
  });

  const picker = document.getElementById('picker');
  const $ = (id) => document.getElementById(id);
  const LIMIT = 100;
  let items = [];
  // 同料號已經在單上就加數量，否則用空白列，沒有空白列就新增
  const add = (item) => {
    const rows = [...parts.querySelectorAll('.part')];
    let row = rows.find((r) => field(r, 'part_no').value === item.partNumber);
    if (row) {
      field(row, 'part_qty').value = String((Number(field(row, 'part_qty').value) || 0) + 1);
    } else {
      row = rows.find((r) => !['part_name', 'part_qty', 'part_note'].some((n) => field(r, n).value));
      if (!row) { $('addpart').click(); row = parts.lastElementChild; }
      fill(row, item);
    }
    $('pick-status').textContent = `已加入 ${item.name}（數量 ${field(row, 'part_qty').value}）`;
  };
  const render = () => {
    const q = $('pick-q').value.trim(), category = $('pick-category').value, onlyStock = $('pick-stock').checked;
    const found = items.filter((i) => (!category || i.category === category) && (!onlyStock || i.available > 0) && (!q || match(i, q)));
    const nodes = found.slice(0, LIMIT).map((i) => option(i, add));
    if (found.length > LIMIT) nodes.push(note(`還有 ${found.length - LIMIT} 筆，請選分類或輸入字詞縮小範圍`));
    if (!found.length) nodes.push(note(onlyStock ? '沒有符合的品項；可取消「只顯示有庫存」再看' : '沒有符合的品項'));
    show($('pick-list'), nodes);
  };
  $('pickpart').addEventListener('click', async () => {
    picker.showModal();
    $('pick-status').textContent = '讀取庫存清單中…';
    show($('pick-list'), []);
    try { items = await load(); } catch (err) { $('pick-status').textContent = `${err.message}，請關閉後手動輸入`; return; }
    const chosen = $('pick-category').value;
    const names = [...new Set(items.map((i) => i.category).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    $('pick-category').replaceChildren(new Option('全部', ''), ...names.map((n) => new Option(n, n)));
    $('pick-category').value = names.includes(chosen) ? chosen : '';
    $('pick-status').textContent = '';
    render();
  });
  $('pick-q').addEventListener('input', render);
  $('pick-category').addEventListener('change', render);
  $('pick-stock').addEventListener('change', render);
  $('pick-close').addEventListener('click', () => picker.close());
})();

document.querySelector('[data-theme-select]')?.addEventListener('change', (e) => {
  const v = e.target.value;
  if (v) document.documentElement.dataset.theme = v; else delete document.documentElement.dataset.theme;
  document.cookie = `theme=${v};path=/;max-age=${v ? 31536000 : 0};samesite=lax`;
});
