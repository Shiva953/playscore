#!/bin/bash
# First boot of a score read replica (Ubuntu 24.04). Filled in by deploy/replica/launch.sh:
#   __BIN_URL__  presigned URL of the score-node binary (linux, from build.sh)
#   __PRIMARY__  the primary's URL (orders go there; this replica follows its log)
#   __HOST__     this replica's public name, <elastic-ip-with-dashes>.sslip.io (HTTPS by Caddy)
# The replica holds no keys: it reads the primary's log feed and serves reads only.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q caddy curl

id score >/dev/null 2>&1 || useradd --system --home /var/lib/score --create-home score
install -d -o score -g score /var/lib/score/node
curl -fsSL '__BIN_URL__' -o /usr/local/bin/score-node
chmod 755 /usr/local/bin/score-node

cat >/etc/systemd/system/score-replica.service <<'UNIT'
[Unit]
Description=score read replica
After=network-online.target
Wants=network-online.target

[Service]
User=score
WorkingDirectory=/var/lib/score
Environment=SCORE_PRIMARY=__PRIMARY__
Environment=SCORE_WAL=/var/lib/score/node/wal.log
Environment=SCORE_HOST=127.0.0.1
Environment=SCORE_PORT=8789
ExecStart=/usr/local/bin/score-node replica
Restart=always
RestartSec=2
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
UNIT

cat >/etc/caddy/Caddyfile <<'CADDY'
__HOST__ {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8789
}
CADDY

systemctl daemon-reload
systemctl enable --now score-replica
systemctl restart caddy
