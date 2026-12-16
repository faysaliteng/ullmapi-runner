// Full Computer access: one always-on computer per user (admins, and accounts an admin allows), kept until
// the user deletes it. Root inside, so apt and any tool work, but on the same firewalled "ullnode" network
// as every task: internet only, never this machine, the local network or the router (install-node.sh).
// Tasks run as a session process inside it (docker exec), so what a task starts keeps running after it ends.
import { execFile } from "node:child_process";
import fs from "node:fs";

export const FULL_PREFIX = "ullp-";
const PERSIST_ROOT = "/var/lib/ullmapi-node/persist";
/** Most one full computer may write (a sparse file: it only takes the space it uses). */
const FULL_DISK_GB = Math.max(10, Number(process.env.FULL_DISK_GB || 150));
const FULL_CPUS = process.env.FULL_CPUS || "8";
const FULL_MEMORY = process.env.FULL_MEMORY || "12g";
const IMAGE = process.env.RUNNER_IMAGE || "ullmapi-runner";
/** Only what apt, package installs and servers need; never NET_ADMIN, NET_RAW or SYS_ADMIN. */
const CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETUID", "SETGID", "KILL", "NET_BIND_SERVICE", "AUDIT_WRITE"];

export const validOwner = (key: unknown): key is string => typeof key === "string" && /^[a-f0-9]{24}$/.test(key);

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => execFile(cmd, args, (err, out) => (err ? reject(err) : resolve(String(out).trim()))));
}

/** Mounts the user's disk (made on first use) and returns its folder, with work/ (/work) and root/ (/root). */
async function mountDisk(key: string): Promise<string> {
  const dir = `${PERSIST_ROOT}/${key}`;
  const img = `${dir}.img`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(img)) {
    await run("truncate", ["-s", `${FULL_DISK_GB}G`, img]);
    await run("mkfs.ext4", ["-q", "-F", "-m", "0", img]);
  }
  const mounted = await run("findmnt", ["-n", "-o", "TARGET", dir]).catch(() => "");
  if (!mounted) await run("mount", ["-o", "loop,nodev", img, dir]);
  for (const sub of ["work", "root"]) fs.mkdirSync(`${dir}/${sub}`, { recursive: true });
  fs.chmodSync(dir, 0o755);
  return dir;
}

const containerState = (name: string) => run("docker", ["inspect", "-f", "{{.State.Running}}", name]).catch(() => "missing");

/*
 * Makes sure the user's computer runs. Its own disk is mounted first, every time, so the container never
 * starts on an empty folder of this machine's disk. No Docker restart policy for the same reason: this
 * service starts the computers itself (startAllFull) once their disks are mounted.
 */
const starting = new Map<string, Promise<string>>();

/** One start at a time per computer: two tasks starting together would both try to create it. */
export function ensureFull(key: string): Promise<string> {
  const pending = starting.get(key) ?? startFull(key).finally(() => starting.delete(key));
  starting.set(key, pending);
  return pending;
}

async function startFull(key: string): Promise<string> {
  const name = `${FULL_PREFIX}${key}`;
  const disk = await mountDisk(key);
  const state = await containerState(name);
  if (state === "true") return name;
  if (state === "false") {
    await run("docker", ["start", name]);
    return name;
  }
  await run("docker", [
    "run", "-d", "--init", "--name", name, "--user", "0",
    "--network", "ullnode", "--dns", "1.1.1.1", "--dns", "8.8.8.8", "--hostname", "computer",
    "--cap-drop", "ALL", ...CAPS.flatMap((c) => ["--cap-add", c]), "--security-opt", "no-new-privileges",
    "--memory", FULL_MEMORY, "--memory-swap", FULL_MEMORY, "--cpus", FULL_CPUS, "--pids-limit", "8192",
    "--oom-score-adj", "500",
    "-v", `${disk}/work:/work`, "-v", `${disk}/root:/root`,
    "-e", "HOME=/root", "-e", "TASK_HOME=/root", "-e", "FULL_COMPUTER=1",
    "--entrypoint", "sh", IMAGE, "-c", "svc boot; exec sleep infinity",
  ]);
  return name;
}

/** At start: mounts every full computer's disk and starts it, so what users host comes back after a reboot. */
export async function startAllFull(): Promise<void> {
  fs.mkdirSync(PERSIST_ROOT, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(PERSIST_ROOT)) {
    const key = f.replace(/\.img$/, "");
    if (!f.endsWith(".img") || !validOwner(key)) continue;
    await ensureFull(key).then(
      () => console.log(`full computer ${key} running`),
      (err: unknown) => console.error(`full computer ${key} did not start:`, err)
    );
  }
}

/** The user asked to delete everything: the computer, what it hosts, and its disk. */
export async function wipeFull(key: string): Promise<void> {
  const dir = `${PERSIST_ROOT}/${key}`;
  await run("docker", ["rm", "-f", `${FULL_PREFIX}${key}`]).catch(() => undefined);
  await run("umount", ["-l", dir]).catch(() => undefined);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(`${dir}.img`, { force: true });
  console.log(`full computer ${key} deleted`);
}

/** The computer's address on the ullnode network, for the site router (apps.ts). */
export const fullIp = (key: string) =>
  run("docker", ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", `${FULL_PREFIX}${key}`]).catch(() => "");
