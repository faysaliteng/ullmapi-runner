# ullmapi-runner

Runs ullmapi "Computer" tasks on a machine that stays connected: our own servers, or a user's own
laptop or VPS. The machine only connects out to ullmapi, so it needs no open ports.

Install on Debian or Ubuntu, as root, with the token from the ullmapi Computer page:

    curl -fsSL https://raw.githubusercontent.com/faysaliteng/ullmapi-runner/main/install-node.sh | sudo env NODE_TOKEN=... sh

Each task runs in its own locked-down container on a network that reaches the internet only.

Real browser: when a task needs one, `akron-browser <tool> '<json>'` (src/browser.ts) starts Xvfb and Chromium with the
[Akron Browser Bot](https://github.com/faysaliteng/akron-browser-bot) extension inside that task's container and calls
the extension's tools over its local bridge (127.0.0.1:8766). It has the task's network, and it ends with the task.
Logs: `journalctl -u ullmapi-node -f`.

Free proxies (optional): install with `PROXY_MODE=on` (or set it in `/etc/ullmapi-node.env` and re-run the
installer). The `ullmapi-proxies` service harvests public proxy lists every 3 hours, re-checks its pool every
10 minutes, and keeps the 200 fastest that carry HTTPS with a valid certificate. Each task's commands then go
out through one of them; the runner's own link to ullmapi stays direct. Logs: `journalctl -u ullmapi-proxies -f`.
Free proxies can see which sites a task visits and can alter plain-HTTP pages: don't log in to accounts through them.
