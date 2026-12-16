// Node mode: a machine that stays connected to ullmapi (an office laptop, a customer's server) and runs
// Computer tasks. Each task gets its own locked-down container on the "ullnode" network, which the
// install script firewalls to internet-only. Runs as a systemd service (see install-node.sh).
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { setApps, startAppRouter } from "./apps.ts";
import { ensureFull, startAllFull, validOwner, wipeFull } from "./full.ts";
import { pickProxy, readPool } from "./proxy-pool.ts";

/** A task to start. "full": in the user's own always-on computer (full.ts). wipe: delete that computer. */
interface Start {
  url: string;
  run_id: string;
  token: string;
  profile?: "full";
  owner?: string;
  wipe?: string;
}

const BASE = process.env.ULLMAPI_URL || "https://ullmapi.com";
const TOKEN = process.env.NODE_TOKEN ?? "";
const SLOTS = Math.max(1, Number(process.env.NODE_SLOTS || 4));
const IMAGE = process.env.RUNNER_IMAGE || "ullmapi-runner";
/** Longer than any task may run on the server (24 h, agent-runs.ts), so the server always ends it first. */
const MAX_TASK_MS = 25 * 60 * 60_000;
const PREFIX = "ulln-";
/**
 * "on": each task is offered a free proxy from the pool (proxy-harvest.ts) as PROXY_URL. Commands go direct;
 * the model routes a command through it only when it chooses to (see TOOLS_SYSTEM_PROMPT on the server).
 */
const PROXY_MODE = process.env.PROXY_MODE === "on";
/** Each task's own disk for /work and the tools it installs, deleted when the task ends. */
const TASK_ROOT = "/var/lib/ullmapi-node/tasks";
/** Most one task may write (a sparse file: it only takes the space it uses). */
const TASK_DISK_GB = Math.max(1, Number(process.env.TASK_DISK_GB || 20));
const TASK_UID = 1000; // the image's "node" user

if (TOKEN.length < 32) {
  console.error("NODE_TOKEN is missing or too short.");
  process.exit(1);
}

const running = new Map<string, ChildProcess>();
/** Tasks whose disk is still being made; they hold a slot. */
const starting = new Set<string>();

function docker(args: string[]): Promise<void> {
  return new Promise((resolve) => execFile("docker", args, () => resolve()));
}

function sh(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => execFile(cmd, args, (err) => (err ? reject(err) : resolve())));
}

/**
 * The task's disk folder, with work/ (its /work) and home/ (its HOME, where tools install). A capped
 * loop-mounted image where the machine allows it; a plain folder where it does not (an unprivileged LXC).
 */
async function makeDisk(id: string): Promise<string> {
  const dir = `${TASK_ROOT}/${id}`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    await sh("truncate", ["-s", `${TASK_DISK_GB}G`, `${dir}.img`]);
    await sh("mkfs.ext4", ["-q", "-F", "-m", "0", `${dir}.img`]);
    await sh("mount", ["-o", "loop,nosuid,nodev", `${dir}.img`, dir]);
  } catch (err) {
    console.error(`task ${id}: no capped disk (${err instanceof Error ? err.message.split("\n")[0] : err}), using a plain folder`);
    fs.rmSync(`${dir}.img`, { force: true });
  }
  for (const sub of ["work", "home"]) {
    fs.mkdirSync(`${dir}/${sub}`, { recursive: true });
    fs.chownSync(`${dir}/${sub}`, TASK_UID, TASK_UID);
  }
  fs.chmodSync(dir, 0o755);
  return dir;
}

async function dropDisk(id: string): Promise<void> {
  const dir = `${TASK_ROOT}/${id}`;
  await sh("umount", ["-l", dir]).catch(() => undefined); // not mounted: a plain folder
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(`${dir}.img`, { force: true });
  } catch (err) {
    console.error(`task ${id}: could not delete its disk:`, err);
  }
}

/** Containers and disks left by a crash or restart of this service would hold slots and space forever. */
async function removeLeftovers() {
  const ids = await new Promise<string[]>((resolve) =>
    execFile("docker", ["ps", "-aq", "--filter", `name=^${PREFIX}`], (err, out) => resolve(err ? [] : out.split(/\s+/).filter(Boolean)))
  );
  if (ids.length) await docker(["rm", "-f", ...ids]);
  fs.mkdirSync(TASK_ROOT, { recursive: true, mode: 0o700 });
  const left = new Set(fs.readdirSync(TASK_ROOT).map((f) => f.replace(/\.img$/, "")));
  for (const id of left) await dropDisk(id);
}

// With lxcfs running (install-node.sh), free, top, uptime and /proc show the task's own limits, not the whole machine.
const LXCFS_FILES = ["proc/cpuinfo", "proc/diskstats", "proc/loadavg", "proc/meminfo", "proc/stat", "proc/swaps", "proc/uptime", "sys/devices/system/cpu/online"];
const lxcfsMounts = () =>
  LXCFS_FILES.filter((f) => fs.existsSync(`/var/lib/lxcfs/${f}`)).flatMap((f) => ["-v", `/var/lib/lxcfs/${f}:/${f}:ro`]);

/** Tasks in full computers: they have their own CPU and memory, so they take no slot. */
const fullRunning = new Map<string, ChildProcess>();

/** A task in the user's full computer: its session runs inside it, so what the task starts keeps running. */
async function launchFull(start: Start, owner: string) {
  if (fullRunning.has(start.run_id)) return;
  let name: string;
  try {
    name = await ensureFull(owner);
  } catch (err) {
    console.error(`task ${start.run_id}: full computer ${owner} did not start:`, err);
    return;
  }
  const session = { url: start.url, run_id: start.run_id, token: start.token };
  const child = spawn("docker", ["exec", "-w", "/app", "-e", `SESSION_JSON=${JSON.stringify(session)}`, name, "node_modules/.bin/tsx", "src/session.ts"], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  fullRunning.set(start.run_id, child);
  child.on("close", () => fullRunning.delete(start.run_id));
  console.log(`started ${start.run_id} in full computer ${owner}`);
}

async function launch(start: Start) {
  if (!/^[a-z0-9]{8,40}$/.test(start.run_id)) return;
  if (start.profile === "full") {
    if (validOwner(start.owner)) await launchFull(start, start.owner);
    return;
  }
  if (running.has(start.run_id) || starting.has(start.run_id)) return;
  starting.add(start.run_id);
  let disk: string;
  try {
    disk = await makeDisk(start.run_id);
  } catch (err) {
    console.error(`task ${start.run_id}: could not make its disk:`, err);
    await dropDisk(start.run_id);
    starting.delete(start.run_id);
    return;
  }
  starting.delete(start.run_id);
  const name = `${PREFIX}${start.run_id}`;
  const proxy = PROXY_MODE ? pickProxy(readPool()) : null;
  const child = spawn(
    "docker",
    [
      // --init reaps the processes a task leaves behind (the browser's, src/browser.ts) so they never fill --pids-limit.
      "run", "--rm", "--init", "--name", name,
      "--network", "ullnode", "--dns", "1.1.1.1", "--dns", "8.8.8.8", "--hostname", "computer",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g,mode=1777",
      "-v", `${disk}/work:/work`, "-v", `${disk}/home:/home/task`,
      "--memory", "1536m", "--memory-swap", "1536m", "--cpus", "1", "--pids-limit", "512",
      // If the machine runs short of memory, the kernel stops a task, never the runner or Docker.
      "--oom-score-adj", "500",
      ...lxcfsMounts(),
      "-e", "HOME=/tmp", "-e", "TASK_HOME=/home/task", "-e", `SESSION_JSON=${JSON.stringify(start)}`,
      // Offered, never applied: commands go direct unless they use it (runner.ts commandEnv).
      ...(proxy ? ["-e", `PROXY_URL=http://${proxy}`] : []),
      IMAGE, "node_modules/.bin/tsx", "src/session.ts",
    ],
    { stdio: ["ignore", "inherit", "inherit"] }
  );
  running.set(start.run_id, child);
  const timer = setTimeout(() => void docker(["kill", name]), MAX_TASK_MS);
  child.on("close", () => {
    clearTimeout(timer);
    running.delete(start.run_id);
    void dropDisk(start.run_id);
  });
  console.log(`started ${start.run_id} (${running.size}/${SLOTS} busy)${proxy ? `, proxy ${proxy} offered` : ""}`);
}

async function main() {
  await removeLeftovers();
  await startAllFull();
  startAppRouter();
  console.log(`node up: ${SLOTS} slots, server ${BASE}`);
  let failures = 0;
  for (;;) {
    try {
      const res = await fetch(new URL("/api/runner/node", BASE), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ slots: Math.max(0, SLOTS - running.size - starting.size) }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 401) {
        console.error("The server does not know this NODE_TOKEN. Check /etc/ullmapi-node.env.");
        await new Promise((r) => setTimeout(r, 60_000));
        continue;
      }
      if (!res.ok) throw new Error(`node poll ${res.status}`);
      const { start = [], apps } = (await res.json()) as { start?: Start[]; apps?: unknown };
      setApps(apps);
      for (const s of start) {
        if (validOwner(s.wipe)) void wipeFull(s.wipe).catch((err: unknown) => console.error(`could not delete full computer ${s.wipe}:`, err));
        else void launch(s);
      }
      failures = 0;
    } catch (err) {
      failures++;
      console.error("node poll failed:", err instanceof Error ? err.message : err);
      await new Promise((r) => setTimeout(r, Math.min(60_000, 2000 * failures)));
    }
  }
}

void main();
