# ullmapi-runner

Runs ullmapi "Computer" tasks on a machine that stays connected: our own servers, or a user's own
laptop or VPS. The machine only connects out to ullmapi, so it needs no open ports.

Install on Debian or Ubuntu, as root, with the token from the ullmapi Computer page:

    curl -fsSL https://raw.githubusercontent.com/faysaliteng/ullmapi-runner/main/install-node.sh | sudo env NODE_TOKEN=... sh

Each task runs in its own locked-down container on a network that reaches the internet only.
Logs: `journalctl -u ullmapi-node -f`.
