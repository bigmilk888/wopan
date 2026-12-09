#!/usr/bin/env bash
# 在中转服务器上以 root 运行：bash install.sh   （server.mjs、.env、Caddyfile.cloudflare、wopan-relay.service 已在 /opt/wopan-relay）
set -euo pipefail
cd /opt/wopan-relay
export DEBIAN_FRONTEND=noninteractive
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  apt-get update -q
  apt-get install -yq ca-certificates curl gnupg
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q && apt-get install -yq nodejs
fi
if ! command -v caddy >/dev/null; then
  apt-get install -yq debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -yq caddy
fi
# BBR：中转到联通是高延迟、有丢包的跨国线路，cubic 一丢包就大幅降速（实测单连接 0.1 → 1.4+ MB/s）
printf "tcp_bbr\n" > /etc/modules-load.d/bbr.conf
printf "net.core.default_qdisc = fq\nnet.ipv4.tcp_congestion_control = bbr\n" > /etc/sysctl.d/90-bbr.conf
modprobe tcp_bbr && sysctl -q -p /etc/sysctl.d/90-bbr.conf || true
chmod 600 .env && chmod 644 server.mjs && chown root:root .env server.mjs
install -m 0644 wopan-relay.service /etc/systemd/system/wopan-relay.service
install -m 0644 Caddyfile.cloudflare /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now wopan-relay
systemctl restart wopan-relay
systemctl enable caddy && systemctl reload-or-restart caddy
sleep 2
systemctl --no-pager --lines=5 status wopan-relay | head -12
curl -s http://127.0.0.1:8790/health; echo
