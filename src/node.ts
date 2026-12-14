// Node mode: a machine that stays connected to ullmapi (an office laptop, a customer's server) and runs
// Computer tasks. Each task gets its own locked-down container on the "ullnode" network, which the
// install script firewalls to internet-only. Runs as a systemd service (see install-node.sh).
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { pickProxy, readPool } from "./proxy-pool.ts";

const BASE = process.env.ULLMAPI_URL || "https://ullmapi.online";
const TOKEN = process.env.NODE_TOKEN ?? "";
const SLOTS = Math.max(1, Number(process.env.NODE_SLOTS || 4));
const IMAGE = process.env.RUNNER_IMAGE || "ullmapi-runner";
/** Longer than any task may run on the server (24 h, agent-runs.ts), so the server always ends it first. */
const MAX_TASK_MS = 25 * 60 * 60_000;
const PREFIX = "ulln-";
/** "on": each task's commands go out through a free proxy from the pool (proxy-harvest.ts), if it has one. */
const PROXY_MODE = process.env.PROXY_MODE === "on";

if (TOKEN.length < 32) {
  console.error("NODE_TOKEN is missing or too short.");
  process.exit(1);
}

const running = new Map<string, ChildProcess>();

function docker(args: string[]): Promise<void> {
  return new Promise((resolve) => execFile("docker", args, () => resolve()));
}

/** Containers left by a crash or restart of this service would hold slots forever. */
async function removeLeftovers() {
  const ids = await new Promise<string[]>((resolve) =>
    execFile("docker", ["ps", "-aq", "--filter", `name=^${PREFIX}`], (err, out) => resolve(err ? [] : out.split(/\s+/).filter(Boolean)))
  );
  if (ids.length) await docker(["rm", "-f", ...ids]);
}

function launch(start: { url: string; run_id: string; token: string }) {
  if (!/^[a-z0-9]{8,40}$/.test(start.run_id) || running.has(start.run_id)) return;
  const name = `${PREFIX}${start.run_id}`;
  const proxy = PROXY_MODE ? pickProxy(readPool()) : null;
  const child = spawn(
    "docker",
    [
      "run", "--rm", "--name", name,
      "--network", "ullnode", "--dns", "1.1.1.1", "--dns", "8.8.8.8", "--hostname", "computer",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777", "--tmpfs", "/work:rw,nosuid,nodev,size=512m,mode=1777",
      "--memory", "1536m", "--memory-swap", "1536m", "--cpus", "1", "--pids-limit", "512",
      "-e", "HOME=/tmp", "-e", `SESSION_JSON=${JSON.stringify(start)}`,
      // Not HTTP_PROXY: the session's own link to ullmapi must stay direct (runner.ts sets it for commands only).
      ...(proxy ? ["-e", `TASK_PROXY=http://${proxy}`] : []),
      IMAGE, "node_modules/.bin/tsx", "src/session.ts",
    ],
    { stdio: ["ignore", "inherit", "inherit"] }
  );
  running.set(start.run_id, child);
  const timer = setTimeout(() => void docker(["kill", name]), MAX_TASK_MS);
  child.on("close", () => {
    clearTimeout(timer);
    running.delete(start.run_id);
  });
  console.log(`started ${start.run_id} (${running.size}/${SLOTS} busy)${proxy ? ` via proxy ${proxy}` : ""}`);
}

async function main() {
  await removeLeftovers();
  console.log(`node up: ${SLOTS} slots, server ${BASE}`);
  let failures = 0;
  for (;;) {
    try {
      const res = await fetch(new URL("/api/runner/node", BASE), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ slots: SLOTS - running.size }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 401) {
        console.error("The server does not know this NODE_TOKEN. Check /etc/ullmapi-node.env.");
        await new Promise((r) => setTimeout(r, 60_000));
        continue;
      }
      if (!res.ok) throw new Error(`node poll ${res.status}`);
      const { start = [] } = (await res.json()) as { start?: { url: string; run_id: string; token: string }[] };
      for (const s of start) launch(s);
      failures = 0;
    } catch (err) {
      failures++;
      console.error("node poll failed:", err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * failures)));
    }
  }
}

void main();
