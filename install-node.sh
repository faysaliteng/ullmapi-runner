#!/bin/sh
# Turns a Debian/Ubuntu machine (or VM) into an ullmapi Computer node. Run as root:
#   curl -fsSL https://raw.githubusercontent.com/faysaliteng/ullmapi-runner/main/install-node.sh | sudo env NODE_TOKEN=... sh
# Optional: NODE_SLOTS (tasks at once; default: one per 3 GB of RAM, at most one per CPU core).
# Safe to run again to update.
set -e
# A strict umask (077 on hardened servers) would make the runner code unreadable inside task containers.
umask 022
trap '[ $? = 0 ] || echo "== Install stopped at an error (see above). Fix it and run the same command again."' EXIT
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
[ ${#NODE_TOKEN} -ge 32 ] || { echo "Set NODE_TOKEN (from the ullmapi server)."; exit 1; }
REPO=https://github.com/faysaliteng/ullmapi-runner.git
DIR=/opt/ullmapi-runner
MEM_GB=$(awk '/MemTotal/ {print int($2/1048576)}' /proc/meminfo)
DEFAULT_SLOTS=$(( MEM_GB / 3 )); CORES=$(nproc)
[ "$DEFAULT_SLOTS" -gt "$CORES" ] && DEFAULT_SLOTS=$CORES
[ "$DEFAULT_SLOTS" -lt 1 ] && DEFAULT_SLOTS=1
# Keeps a slot count set by hand in the env file on re-runs.
SLOTS=${NODE_SLOTS:-$(sed -n 's/^NODE_SLOTS=//p' /etc/ullmapi-node.env 2>/dev/null || true)}
SLOTS=${SLOTS:-$DEFAULT_SLOTS}
# PROXY_MODE=on: each task is offered a free proxy from the pool (PROXY_URL) that commands use only when
# they ask for it; everything else goes direct. Keeps the current setting on re-runs.
PROXY_MODE=${PROXY_MODE:-$(sed -n 's/^PROXY_MODE=//p' /etc/ullmapi-node.env 2>/dev/null || true)}
[ "$PROXY_MODE" = on ] || PROXY_MODE=off
# TASK_DISK_GB: most one task may write (its /work and the tools it installs). Keeps the current setting.
DISK_GB=${TASK_DISK_GB:-$(sed -n 's/^TASK_DISK_GB=//p' /etc/ullmapi-node.env 2>/dev/null || true)}
DISK_GB=${DISK_GB:-20}
APPS_TUNNEL=${APPS_TUNNEL:-$(sed -n 's/^APPS_TUNNEL=//p' /etc/ullmapi-node.env 2>/dev/null || true)}

command -v apt-get >/dev/null || { echo "This installer supports Debian and Ubuntu."; exit 1; }
echo "== packages"
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q git iptables ca-certificates curl xz-utils e2fsprogs
# On a Proxmox/KVM VM, the guest agent lets the host see the VM is alive (used by the Proxmox doctor).
[ "$(systemd-detect-virt 2>/dev/null)" = kvm ] && DEBIAN_FRONTEND=noninteractive apt-get install -y -q qemu-guest-agent
# Keep an existing Docker (docker-ce) as it is; docker.io would conflict with it.
command -v docker >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io
systemctl enable --now docker >/dev/null 2>&1 || true
# lxcfs lets each task see its own CPU, memory and uptime (--enable-cfs: CPUs from its quota, -l: its own load average).
DEBIAN_FRONTEND=noninteractive apt-get install -y -q lxcfs
mkdir -p /etc/systemd/system/lxcfs.service.d
printf '[Service]\nExecStart=\nExecStart=/usr/bin/lxcfs --enable-cfs -l /var/lib/lxcfs\n' > /etc/systemd/system/lxcfs.service.d/ullmapi.conf
systemctl daemon-reload && systemctl enable lxcfs >/dev/null 2>&1 && systemctl restart lxcfs

# Older Ubuntu/Debian ship Node 12-18; the runner needs 20+. A private copy leaves the system one alone.
NODE_DIR=/opt/ullmapi-node
NODE_VERSION=v22.12.0
if [ ! -x $NODE_DIR/bin/node ] || [ "$($NODE_DIR/bin/node -v)" != "$NODE_VERSION" ]; then
  case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) echo "Unsupported CPU: $(uname -m)"; exit 1 ;; esac
  rm -rf $NODE_DIR && mkdir -p $NODE_DIR
  curl -fsSL https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-$ARCH.tar.xz | tar -xJ --strip-components=1 -C $NODE_DIR
fi
export PATH=$NODE_DIR/bin:$PATH

echo "== runner code"
if [ -d $DIR/.git ]; then git -C $DIR pull -q; else git clone -q $REPO $DIR; fi
chmod -R a+rX $DIR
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
# Replies to connections this machine opened (the site router, apps.ts) only; inserted above the drop.
add INPUT -i $IF -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
FW
chmod 755 /usr/local/sbin/ullmapi-node-fw.sh

umask 077
cat > /etc/ullmapi-node.env <<ENV
ULLMAPI_URL=${ULLMAPI_URL:-https://ullmapi.com}
NODE_TOKEN=$NODE_TOKEN
NODE_SLOTS=$SLOTS
PROXY_MODE=$PROXY_MODE
TASK_DISK_GB=$DISK_GB
APPS_TUNNEL=${APPS_TUNNEL:-}
ENV
umask 022

cat > /etc/systemd/system/ullmapi-node.service <<UNIT
[Unit]
Description=ullmapi Computer node (runs Computer tasks in locked-down containers)
After=docker.service network-online.target
Requires=docker.service
Wants=network-online.target
# Never give up restarting (systemd stops after 5 quick failures by default).
StartLimitIntervalSec=0

[Service]
EnvironmentFile=/etc/ullmapi-node.env
ExecStartPre=/usr/local/sbin/ullmapi-node-fw.sh
WorkingDirectory=$DIR
Environment=PATH=$NODE_DIR/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=$NODE_DIR/bin/node $DIR/node_modules/.bin/tsx $DIR/src/node.ts
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/ullmapi-proxies.service <<UNIT
[Unit]
Description=ullmapi free-proxy pool for Computer tasks (harvests public lists, keeps the fast working ones)
After=network-online.target
Wants=network-online.target
# Never give up restarting (systemd stops after 5 quick failures by default).
StartLimitIntervalSec=0

[Service]
DynamicUser=yes
StateDirectory=ullmapi-proxies
Environment=PROXY_POOL_FILE=/var/lib/ullmapi-proxies/pool.json
WorkingDirectory=$DIR
Environment=PATH=$NODE_DIR/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE_DIR/bin/node $DIR/node_modules/.bin/tsx $DIR/src/proxy-harvest.ts
Restart=always
RestartSec=30
Nice=10

[Install]
WantedBy=multi-user.target
UNIT

echo "== doctor: checks this node every 2 minutes and repairs what it can"
install -m 755 $DIR/node-doctor.sh /usr/local/sbin/ullmapi-node-doctor
cat > /etc/systemd/system/ullmapi-doctor.service <<'UNIT'
[Unit]
Description=ullmapi node doctor (checks and repairs this Computer node)

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/ullmapi-node-doctor
TimeoutStartSec=15min
UNIT
cat > /etc/systemd/system/ullmapi-doctor.timer <<'UNIT'
[Unit]
Description=Run the ullmapi node doctor every 2 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
UNIT
# Our own nodes only (APPS_TUNNEL=user@server): sites on full computers reach the internet through a reverse
# SSH tunnel to the ullmapi server, which nginx forwards *.apps.ullmapi.com to. It only connects out.
if [ -n "${APPS_TUNNEL:-}" ]; then
  KEY=/etc/ullmapi-node-apps-key
  [ -f $KEY ] || ssh-keygen -q -t ed25519 -N "" -C ullmapi-apps-tunnel -f $KEY
  cat > /etc/systemd/system/ullmapi-apps-tunnel.service <<UNIT
[Unit]
Description=ullmapi sites tunnel (server 127.0.0.1:18780 -> this node's site router)
After=network-online.target ullmapi-node.service
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/ssh -N -i $KEY -o BatchMode=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new -R 127.0.0.1:18780:127.0.0.1:8780 $APPS_TUNNEL
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
  echo "== sites tunnel key (allow it on the server for $APPS_TUNNEL): $(cat $KEY.pub)"
fi
systemctl daemon-reload
[ -n "${APPS_TUNNEL:-}" ] && systemctl enable -q --now ullmapi-apps-tunnel
systemctl enable -q --now ullmapi-doctor.timer
if [ "$PROXY_MODE" = on ]; then
  systemctl enable -q ullmapi-proxies
  systemctl restart ullmapi-proxies
else
  systemctl disable -q --now ullmapi-proxies 2>/dev/null || true
fi
systemctl enable -q ullmapi-node
systemctl restart ullmapi-node
sleep 3
systemctl --no-pager -n 5 status ullmapi-node | tail -5
echo "== done: $SLOTS tasks at once, proxies $PROXY_MODE. Logs: journalctl -u ullmapi-node -f (proxies: -u ullmapi-proxies)"
