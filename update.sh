#!/bin/bash
# 在主機的 repo 目錄執行 ./update.sh：備份資料庫 → 拉最新版 → 測試 → 重啟服務
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
[ "$(id -u)" = 0 ] || exec sudo "$PWD/update.sh" "$@"

# git 用 repo 擁有者的身分執行，避免在他的目錄產生 root 檔案
OWNER="$(stat -c %U .)"
as_owner() { runuser -u "$OWNER" -- "$@"; }
# 主機另裝的 Node 22 只給本系統用
if [ -d /opt/node22/bin ]; then export PATH="/opt/node22/bin:$PATH"; fi

if systemctl cat sjdc-backup.service >/dev/null 2>&1; then
  echo "[1/3] 備份資料庫"
  systemctl start sjdc-backup.service
fi
echo "[2/3] 取得最新版本"
as_owner git pull --ff-only
echo "[3/3] 安裝、測試、重啟"
bash app/deploy/install.sh "$PWD/app"
sleep 2
if systemctl is-active --quiet sjdc; then
  echo "✅ 更新完成：$(as_owner git log --oneline -1)"
else
  echo "⚠️ 服務未啟動，請查看：journalctl -u sjdc -n 50"
  exit 1
fi
