#!/usr/bin/env bash
# 把 VPS 控制面板 API 的 key/hash 加密保存，供中转只读取「已用流量」（action=info&bw=1）。
#
#   sudo bash set-panel-key.sh           # 交互输入 key 和 hash（不回显），加密保存并重启中转
#   sudo bash set-panel-key.sh --remove  # 删除已保存的凭据，回到纯网卡计数
#
# 用 systemd-creds 以本机密钥（/var/lib/systemd/credential.secret，仅 root 可读）加密，磁盘上只有密文；
# 中转启动时由 systemd 解密到仅该进程可见的内存目录（$CREDENTIALS_DIRECTORY），不会出现在 .env、环境变量或日志里。
# 还需要在 /opt/wopan-relay/.env 里设置 RELAY_PANEL_API_URL（面板的 …/api/client/command.php 地址）。
set -euo pipefail

UNIT=wopan-relay
DIR=/etc/wopan-relay
DROPIN=/etc/systemd/system/$UNIT.service.d/panel-api.conf

[ "$(id -u)" = 0 ] || { echo "请用 root 运行"; exit 1; }
command -v systemd-creds >/dev/null || { echo "需要 systemd 250 以上（systemd-creds）"; exit 1; }

if [ "${1:-}" = "--remove" ]; then
  rm -f "$DROPIN" "$DIR/panel-api-key.cred" "$DIR/panel-api-hash.cred"
  systemctl daemon-reload
  systemctl restart "$UNIT"
  echo "已删除面板 API 凭据，中转改回网卡计数。"
  exit 0
fi

read -rsp "API Key: " KEY; echo
read -rsp "API Hash: " HASH; echo
KEY=$(printf %s "$KEY" | tr -d '[:space:]')
HASH=$(printf %s "$HASH" | tr -d '[:space:]')
[ -n "$KEY" ] && [ -n "$HASH" ] || { echo "key 和 hash 都不能为空"; exit 1; }

install -d -m 700 "$DIR"
umask 077
printf %s "$KEY" | systemd-creds encrypt --with-key=host --name=panel-api-key - "$DIR/panel-api-key.cred"
printf %s "$HASH" | systemd-creds encrypt --with-key=host --name=panel-api-hash - "$DIR/panel-api-hash.cred"
unset KEY HASH

install -d "$(dirname "$DROPIN")"
cat > "$DROPIN" <<EOF
[Service]
LoadCredentialEncrypted=panel-api-key:$DIR/panel-api-key.cred
LoadCredentialEncrypted=panel-api-hash:$DIR/panel-api-hash.cred
EOF
systemctl daemon-reload
systemctl restart "$UNIT"
sleep 4
systemctl is-active "$UNIT"
journalctl -u "$UNIT" -n 6 --no-pager -o cat | grep -E "quota=|panel api" || true
echo "已加密保存。看到「panel api: synced …」就说明接上了；看到「panel api: Invalid key or hash」请检查面板里 API 是否已启用、key/hash 是否正确。"
