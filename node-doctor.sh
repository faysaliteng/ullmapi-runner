#!/bin/bash
# ullmapi node doctor. Runs every 2 minutes (ullmapi-doctor.timer, set up by install-node.sh): checks this
# Computer node and repairs what it can. Each repair runs a limited number of times an hour, so a fault it
# cannot fix never turns into a restart loop. Logs: journalctl -u ullmapi-doctor
set -u
STATE=/var/lib/ullmapi-doctor
mkdir -p "$STATE"
[ -r /etc/ullmapi-node.env ] && . /etc/ullmapi-node.env
PROBLEMS=()

# fix NAME MAX_PER_HOUR COMMAND...: run a repair unless it already ran MAX_PER_HOUR times in the last hour.
fix() {
  local name=$1 max=$2 f="$STATE/$1.fixes" now
  shift 2
  now=$(date +%s)
  if [ "$(awk -v n="$now" '$1 > n - 3600' "$f" 2>/dev/null | wc -l)" -ge "$max" ]; then
    PROBLEMS+=("$name: still broken after $max repairs this hour")
    return 1
  fi
  echo "$now" >> "$f"
  tail -n 50 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  echo "REPAIR $name: $*"
  timeout 300 "$@" > /dev/null 2>&1 || PROBLEMS+=("$name: repair failed ($*)")
}

ensure_running() { systemctl is-active -q "$1" || fix "service-$1" 6 systemctl restart "$1"; }

ensure_running docker
[ -e /dev/virtio-ports/org.qemu.guest_agent.0 ] && ensure_running qemu-guest-agent
ensure_running ullmapi-node
[ "${PROXY_MODE:-off}" = on ] && ensure_running ullmapi-proxies

# Task network and its firewall (a Docker restart can drop the DOCKER-USER rules).
docker network inspect ullnode > /dev/null 2>&1 || fix task-network 3 docker network create \
  --opt com.docker.network.bridge.name=ullnode --opt com.docker.network.bridge.enable_icc=false ullnode
iptables -C DOCKER-USER -i ullnode -d 192.168.0.0/16 -j DROP 2> /dev/null || fix firewall 6 /usr/local/sbin/ullmapi-node-fw.sh

# The node keeps failing to reach ullmapi while the internet works: restart it.
if [ "$(journalctl -u ullmapi-node --since -5min -q --no-pager | grep -c 'poll failed')" -ge 5 ] &&
  curl -s -o /dev/null -m 10 https://www.cloudflare.com/cdn-cgi/trace; then
  fix node-poll 3 systemctl restart ullmapi-node
fi

# A task container older than the longest task (25 h, node.ts) is stuck.
for c in $(docker ps --filter name=^ulln- --format '{{.Names}}'); do
  started=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$c")" +%s 2> /dev/null) || continue
  [ $(($(date +%s) - started)) -gt 90600 ] && fix stuck-task 20 docker rm -f "$c"
done

# The proxy pool is saved at least every 10 minutes while the harvester runs.
POOL=/var/lib/ullmapi-proxies/pool.json
if [ "${PROXY_MODE:-off}" = on ] && [ -f "$POOL" ] && [ $(($(date +%s) - $(stat -c %Y "$POOL"))) -gt 2400 ]; then
  fix proxy-pool 2 systemctl restart ullmapi-proxies
fi

# Disk: clear what is safe to clear (never the runner image, which is tagged and in use).
if [ "$(df --output=pcent / | tail -1 | tr -dc 0-9)" -ge 85 ]; then
  fix disk 2 sh -c 'docker container prune -f; docker image prune -f; docker builder prune -f; journalctl --vacuum-size=200M; apt-get clean'
  [ "$(df --output=pcent / | tail -1 | tr -dc 0-9)" -ge 90 ] && PROBLEMS+=("disk: $(df --output=pcent / | tail -1 | tr -d ' ') full")
fi
avail=$(awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo)
[ "$avail" -lt 1024 ] && PROBLEMS+=("memory: only ${avail} MB available")

# Status for other tools, and a log line only when something is wrong.
{
  echo "checked=$(date -Is)"
  for p in "${PROBLEMS[@]}"; do echo "problem=$p"; done
} > "$STATE/status.tmp" && mv "$STATE/status.tmp" "$STATE/status"
for p in "${PROBLEMS[@]}"; do echo "PROBLEM $p"; done
exit 0
