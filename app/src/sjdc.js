// 筋斗雲 API。帳密只存在伺服器環境變數；錯誤訊息不帶出請求內容。
async function call(name, params = {}) {
  const { SJDC_WEBSITE, SJDC_APIKEY, SJDC_USERID, SJDC_PASSWORD } = process.env;
  if (!SJDC_WEBSITE || !SJDC_APIKEY || !SJDC_USERID || !SJDC_PASSWORD) throw Object.assign(new Error('尚未設定筋斗雲連線資訊'), { rejected: true });
  const site = SJDC_WEBSITE.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const body = new URLSearchParams({ apikey: SJDC_APIKEY, userid: SJDC_USERID, password: SJDC_PASSWORD, ...params });
  const res = await fetch(`https://${site}/WebService/${name}.ashx`, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`${name} 連線失敗 (HTTP ${res.status})`);
  const json = JSON.parse((await res.text()).replace(/^\uFEFF/, ''));
  if (json.status !== undefined && String(json.status) !== '0') throw Object.assign(new Error(`${name}: ${json.msg}`), { rejected: true }); // 筋斗雲明確拒絕
  return json;
}
module.exports = { call };
