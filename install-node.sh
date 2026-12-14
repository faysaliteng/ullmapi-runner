#!/bin/sh
# Turns a Debian/Ubuntu machine (or VM) into an ullmapi Computer node. Run as root:
#   curl -fsSL https://raw.githubusercontent.com/faysaliteng/ullmapi-runner/main/install-node.sh | NODE_TOKEN=... sh
# Optional: NODE_SLOTS (tasks at once; default: one per 3 GB of RAM, at most one per CPU core).
# Safe to run again to update.
set -e
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
[ ${#NODE_TOKEN} -ge 32 ] || { echo "Set NODE_TOKEN (from the ullmapi server)."; exit 1; }
REPO=https://github.com/faysaliteng/ullmapi-runner.git
DIR=/opt/ullmapi-runner
MEM_GB=$(awk '/MemTotal/ {print int($2/1048576)}' /proc/meminfo)
DEFAULT_SLOTS=$(( MEM_GB / 3 )); CORES=$(nproc)
[ "$DEFAULT_SLOTS" -gt "$CORES" ] && DEFAULT_SLOTS=$CORES
[ "$DEFAULT_SLOTS" -lt 1 ] && DEFAULT_SLOTS=1
SLOTS=${NODE_SLOTS:-$DEFAULT_SLOTS}

echo "== packages"
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io git nodejs npm iptables ca-certificates curl

echo "== runner code"
if [ -d $DIR/.git ]; then git -C $DIR pull -q; else git clone -q $REPO $DIR; fi
cd $DIR && npm install --omit=dev --no-audit --no-fund -q
docker build -q -t ullmapi-runner $DIR

echo "== isolated network (no traffic between tasks)"
docker network inspect ullnode >/dev/null 2>&1 || docker network create \
  --opt com.docker.network.bridge.name=ullnode --opt com.docker.network.bridge.enable_icc=false ullnode

echo "== firewall: tasks reach the internet only, never this machine or your local network"
cat > /usr/local/sbin/ullmapi-node-fw.sh <<'FW'
#!/bin/sh
set -e
IF=ullnode
add() { iptables -C "$@" 2>/dev/null || iptables -I "$@"; }
add INPUT -i $IF -j DROP
for NET in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8 224.0.0.0/4; do
  add DOCKER-USER -i $IF -d $NET -j DROP
done
# Outgoing mail would get this connection's IP blocklisted.
add DOCKER-USER -i $IF -p tcp -m multiport --dports 25,465,587 -j DROP
FW
chmod 755 /usr/local/sbin/ullmapi-node-fw.sh

umask 077
cat > /etc/ullmapi-node.env <<ENV
ULLMAPI_URL=${ULLMAPI_URL:-https://ullmapi.online}
NODE_TOKEN=$NODE_TOKEN
NODE_SLOTS=$SLOTS
ENV
umask 022

cat > /etc/systemd/system/ullmapi-node.service <<UNIT
[Unit]
Description=ullmapi Computer node (runs Computer tasks in locked-down containers)
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target

[Service]
EnvironmentFile=/etc/ullmapi-node.env
ExecStartPre=/usr/local/sbin/ullmapi-node-fw.sh
WorkingDirectory=$DIR
ExecStart=$DIR/node_modules/.bin/tsx $DIR/src/node.ts
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q ullmapi-node
systemctl restart ullmapi-node
sleep 3
systemctl --no-pager -n 5 status ullmapi-node | tail -5
echo "== done: $SLOTS tasks at once. Logs: journalctl -u ullmapi-node -f"
