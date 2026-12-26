#!/bin/bash
# 在目標 Ubuntu 上以 root 執行：bash deploy/install.sh <原始碼目錄>
# 事前：apt-get install -y nodejs npm rsync，並建立 /etc/sjdc/sjdc.env（權限 600）
set -euo pipefail
SRC="$1"
id sjdc >/dev/null 2>&1 || useradd --system --home /nonexistent --shell /usr/sbin/nologin sjdc
mkdir -p /srv/apps/sjdc
rsync -a --delete --exclude node_modules --exclude data "$SRC"/ /srv/apps/sjdc/
cd /srv/apps/sjdc
if [ -f package-lock.json ]; then npm ci --ignore-scripts --no-fund; else npm install --ignore-scripts --no-fund; fi
npm audit --audit-level=high
npm test
install -d -o sjdc -g sjdc -m 700 /var/lib/sjdc
cp deploy/sjdc.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable sjdc
systemctl restart sjdc
