# 維護記錄系統（SJDC）

## 概述
從外勤筋斗雲（三商電腦 MDS）拉取考勤與維護紀錄單、填寫紀錄單、供績效系統取用任務資料的內部系統。程式在 `app/`。

## 技術棧
Node.js 22（`node:sqlite`）、Express + EJS、`openid-client`（M365 登入），版本固定。xlsx 由 `app/src/xlsx.js` 產生，不引入 exceljs（當時 npm audit 有 high）。

## 常用指令
- 測試：Mac 上不裝套件（專案在 Dropbox）。把 `app/` 複製到暫存目錄後 `npm ci --ignore-scripts && npm test`。
- 部署到測試機（OrbStack VM `sjdc-test`，會跑 audit 與測試）：
  `orb -m sjdc-test -u root bash "$PWD/app/deploy/install.sh" "$PWD/app"`
- 網址：http://localhost:3080
- **正式機**：https://sjdc.ai4ou.com（Cloudflare Tunnel），內網主機 `10.201.15.68`，帳號 `itadmin`。
  - 同一台跑著其他正式系統，**不要升級系統的 Node**。本系統用 `/opt/node22`，`install.sh` 會把服務指向執行時 PATH 裡的 node（另有 drop-in `sjdc.service.d/node22.conf`）。
  - 更新：推上 GitHub 後，在主機執行 `/home/itadmin/sjdc/update.sh`（備份資料庫、`git pull`、測試、重啟；會要 sudo 密碼）。
    主機用唯讀 deploy key `~itadmin/.ssh/sjdc_deploy` 讀取私有 repo。
  - 環境設定 `/etc/sjdc/sjdc.env`（`HOST=127.0.0.1`、`COOKIE_SECURE=1`）、資料庫 `/var/lib/sjdc/`。

## 備份與還原
- `sjdc-backup.timer` 每天 02:30 備份到 `/var/backups/sjdc/`，保留 14 份（`app/src/backup.js`）。
- 手動備份：`systemctl start sjdc-backup`
- 還原（root，把日期換成要還原的那份）：
  ```bash
  systemctl stop sjdc
  cp /var/lib/sjdc/sjdc.db /root/sjdc-before-restore.db
  rm -f /var/lib/sjdc/sjdc.db-wal /var/lib/sjdc/sjdc.db-shm
  install -o sjdc -g sjdc -m 600 /var/backups/sjdc/sjdc-YYYY-MM-DD.db /var/lib/sjdc/sjdc.db
  systemctl start sjdc
  ```

## 機敏資料位置（只記位置）
- 本機憑證、測試帳號、API 樣本：`~/.config/sjdc/`
- 測試機：環境設定 `/etc/sjdc/sjdc.env`、資料庫 `/var/lib/sjdc/`

## 跨工具交接規則（必須遵守）
本專案會在 terminal、Claude Desktop、Herder 等不同工具間切換，對話紀錄不會共用，專案檔案是唯一事實來源。
1. 開始工作前，先讀 `docs/ai/HANDOFF.md` 與 `docs/ai/DECISIONS.md`。
2. 完成一段工作、或使用者說要換工具／收工時，更新 `docs/ai/HANDOFF.md`（覆寫為最新狀態，並註明使用的工具與時間）。
3. 做出架構、技術選型或取捨決定時，追加到 `docs/ai/DECISIONS.md`（含原因與被否決方案）。
4. **機敏資料禁止寫入**：這些檔案可能被推上 GitHub。HANDOFF／DECISIONS／本檔不得出現密碼、API key、token、憑證、連線字串、個人資料、客戶或財務資料。需要時只寫「放在哪裡」（例如「見 .env 的 DB_URL」），不寫內容。
5. 新專案建立時，從 templates 複製 `.gitignore`，並依專案調整（例如 `data/` 若是程式需要的非機敏資料，再自行移除）。
6. 若 `docs/ai/` 不存在，從 `~/Dropbox/Claude Code/Dev-Rules/templates/` 複製建立。
