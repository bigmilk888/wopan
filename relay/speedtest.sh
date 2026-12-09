#!/usr/bin/env bash
# 测「本机 → 上传中转」这一段的上传速度（只上传到中转、不转发给联通、不占空间）。
# 测速接口需要中转密钥。用法：
#   RELAY_SECRET=<密钥> bash relay/speedtest.sh [中转地址]
#   RELAY_SSH=root@<服务器IP> bash relay/speedtest.sh      # 自动用 ssh 从服务器读取密钥
set -euo pipefail
BASE="${1:-${RELAY_URL:-}}"
[ -n "$BASE" ] || { echo "用法：bash relay/speedtest.sh https://upload.example.com（或设置 RELAY_URL）"; exit 1; }
URL="${BASE%/}/speedtest"
if [ -z "${RELAY_SECRET:-}" ] && [ -n "${RELAY_SSH:-}" ]; then
  RELAY_SECRET="$(ssh "$RELAY_SSH" "sed -n 's/^RELAY_SECRET=//p' /opt/wopan-relay/.env")"
fi
[ -n "${RELAY_SECRET:-}" ] || { echo "需要 RELAY_SECRET 或 RELAY_SSH"; exit 1; }
AUTH="Authorization: Bearer $RELAY_SECRET"
F="$(mktemp -t wopan-speed.XXXXXX)"
trap 'rm -f "$F"' EXIT
head -c 8388608 /dev/urandom > "$F"
now() { python3 -c 'import time; print(time.time())'; }
echo "目标：$URL"
for i in 1 2 3; do
  curl -sS -o /dev/null -w "%{http_code} %{size_upload} %{time_total} %{speed_upload}\n" \
    --data-binary @"$F" -H "Content-Type: application/octet-stream" -H "$AUTH" "$URL" |
    awk '{ if ($1 != 200) { print "失败：HTTP " $1; exit } printf "单连接 #%d：8 MB 用时 %.1f 秒 = %.2f MB/s\n", '"$i"', $3, $4/1048576 }'
done
S=$(now)
seq 6 | xargs -P 6 -I{} curl -sS -o /dev/null --data-binary @"$F" -H "Content-Type: application/octet-stream" -H "$AUTH" "$URL"
python3 -c "import time; d = time.time() - $S; print(f'6 路并发（网页上传时的方式）：48 MB 用时 {d:.1f} 秒 = {48 / d:.2f} MB/s')"
