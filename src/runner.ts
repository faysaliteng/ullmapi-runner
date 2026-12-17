// Asks ullmapi for commands, runs them in /work, sends back output and the files they made.
// It only ever connects out, so it works where nothing can connect in (home machines, servers behind NAT).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface SessionInput {
  url: string;
  run_id: string;
  token: string;
}

interface Job {
  id: string;
  command: string;
  timeout: number;
  /** The user's saved files from earlier tasks (first command only), restored into /work before it runs. */
  files?: { path: string; b64: string; mtime?: number }[];
  /** Extra settings for this command only (the model key for `oc`); never shown in the command. */
  env?: Record<string, string>;
}

/** Failed polls in a row (3 s apart, plus each one's own wait) before the session gives up: about 5 minutes. */
const MAX_POLL_FAILURES = 60;

/** Full computers (full.ts) let one command run up to an hour; task containers 10 minutes. */
const MAX_JOB_S = process.env.FULL_COMPUTER === "1" ? 3600 : 1800;

/** Only ULLMAPI_* settings may come from the server, so a job can never change PATH or HOME. */
export function jobEnv(env: Job["env"]): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([k, v]) => /^ULLMAPI_[A-Z_]{1,40}$/.test(k) && typeof v === "string"));
}

const WORK = process.env.WORK_DIR || "/work";
const OUTPUT_CAP = 200_000;
const FILE_CAP = 4_000_000;
const FILES_TOTAL_CAP = 8_000_000;
/** Files sent back per command (the server keeps this many); the rest stay in /work. */
const FILES_COUNT_CAP = 100;
/** Folders of installed packages and repositories: not the user's results, and often thousands of files. */
const SKIPPED_DIRS = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv"]);
/** Ends the session if ullmapi stops sending work (the task was closed or the server went away). */
const IDLE_LIMIT_MS = 10 * 60_000;

/**
 * The environment for commands. They go to the internet direct; a proxy the machine offers (PROXY_URL,
 * node.ts) is used only by commands that ask for it. Tools install into HOME, which is on the task's own
 * disk: pip install --user, npm install -g, or a binary in ~/bin.
 */
export function commandEnv(): NodeJS.ProcessEnv {
  const home = process.env.TASK_HOME || "/tmp";
  return {
    ...process.env,
    HOME: home,
    PATH: `${home}/bin:${home}/.local/bin:${home}/.npm-global/bin:${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`,
    NPM_CONFIG_PREFIX: `${home}/.npm-global`,
    PIP_BREAK_SYSTEM_PACKAGES: "1",
    GOPATH: `${home}/go`,
  };
}

export async function runSession(input: SessionInput): Promise<{ jobs: number; reason: string }> {
  const base = new URL(input.url);
  if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") throw new Error("url must be https");
  const pollUrl = new URL("/api/runner/poll", base).toString();
  fs.mkdirSync(WORK, { recursive: true });

  let result: unknown = undefined;
  let jobs = 0;
  let idleSince = Date.now();
  let failures = 0;
  for (;;) {
    let reply: { job?: Job; done?: boolean };
    try {
      const res = await fetch(pollUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${input.token}` },
        body: JSON.stringify({ run_id: input.run_id, result }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status === 401 || res.status === 404) return { jobs, reason: `server said ${res.status}` };
      if ((res.status === 400 || res.status === 413) && result) {
        // Sending the same result again would be refused again and end the task: send it without its files,
        // and if even that is refused, give it up (the server then reports the command as failed).
        const hasFiles = ((result as { files?: unknown[] }).files ?? []).length > 0;
        console.error(`server refused the result (${res.status}); ${hasFiles ? "sending it without files" : "dropping it"}`);
        result = hasFiles ? withoutFiles(result) : undefined;
        continue;
      }
      if (!res.ok) throw new Error(`poll ${res.status}`);
      reply = (await res.json()) as typeof reply;
      result = undefined;
      failures = 0;
    } catch (err) {
      // DNS or the connection can drop for a few minutes; the server waits that long for a command to be taken.
      const cause = err instanceof Error && err.cause ? ` (${String((err.cause as { code?: string }).code ?? err.cause)})` : "";
      if (++failures >= MAX_POLL_FAILURES) return { jobs, reason: `server unreachable: ${String(err)}${cause}` };
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    if (reply.done) return { jobs, reason: "done" };
    if (!reply.job) {
      if (Date.now() - idleSince > IDLE_LIMIT_MS) return { jobs, reason: "idle" };
      continue;
    }
    jobs++;
    result = await runJob(reply.job);
    idleSince = Date.now();
  }
}

/** A result the server refused, kept but with its files dropped and a note for the model. */
export function withoutFiles(result: unknown): unknown {
  const r = result as { output?: string; files?: unknown[] };
  return { ...r, files: [], output: `${r.output ?? ""}\n[files made by this command were not sent back; they are still in /work]`.slice(0, 200_000) };
}

const MAX_RESTORE_DEPTH = 6;

/** Writes the user's saved files into /work with their old times, so they are not sent back as new. */
export function restoreFiles(files: NonNullable<Job["files"]>, work = WORK): number {
  let written = 0;
  for (const f of files) {
    const parts = String(f.path).split("/");
    if (parts.length > MAX_RESTORE_DEPTH || parts.some((p) => !p || p === "." || p === "..")) continue;
    const full = path.join(work, ...parts);
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, Buffer.from(f.b64, "base64"));
      const t = new Date(typeof f.mtime === "number" ? f.mtime : Date.now() - 60_000);
      fs.utimesSync(full, t, t);
      written++;
    } catch (err) {
      console.error(`could not restore ${f.path}: ${String(err)}`);
    }
  }
  return written;
}

async function runJob(job: Job) {
  if (job.files?.length) restoreFiles(job.files);
  const before = snapshot();
  const startedAt = Date.now();
  const { exitCode, output, timedOut, truncated } = await exec(job.command, Math.max(1, Math.min(job.timeout, MAX_JOB_S)) * 1000, jobEnv(job.env));
  return { id: job.id, exit_code: exitCode, output, timed_out: timedOut, truncated, duration_ms: Date.now() - startedAt, files: changedFiles(before) };
}

function exec(command: string, timeoutMs: number, extraEnv: Record<string, string> = {}): Promise<{ exitCode: number; output: string; timedOut: boolean; truncated: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd: WORK, detached: true, env: { ...commandEnv(), ...extraEnv } });
    let output = "";
    let truncated = false;
    let timedOut = false;
    const take = (d: Buffer) => {
      if (output.length >= OUTPUT_CAP) return void (truncated = true);
      output += d.toString();
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL"); // the whole process group, not just bash
      } catch {
        // already gone
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, output: output.slice(0, OUTPUT_CAP), timedOut, truncated });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, output: String(err), timedOut, truncated });
    });
  });
}

/** Calls visit(full path, stat) for the files in /work, skipping package folders. Stops when visit returns false. */
function walkWork(visit: (full: string, st: fs.Stats) => boolean, dir = WORK, depth = 0): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth < 5 && !SKIPPED_DIRS.has(e.name) && !walkWork(visit, full, depth + 1)) return false;
    if (!e.isFile()) continue;
    try {
      if (!visit(full, fs.statSync(full))) return false;
    } catch {
      // deleted while we looked
    }
  }
  return true;
}

/** Each file's time and size before a command, so only what it changed is sent back. */
export function snapshot(): Map<string, string> {
  const seen = new Map<string, string>();
  walkWork((full, st) => (seen.set(full, `${st.mtimeMs}:${st.size}`), true));
  return seen;
}

/** Files in /work the command made or changed, as base64, within the caps. */
export function changedFiles(before: Map<string, string>): { path: string; b64: string }[] {
  const out: { path: string; b64: string }[] = [];
  let total = 0;
  walkWork((full, st) => {
    if (before.get(full) === `${st.mtimeMs}:${st.size}` || st.size > FILE_CAP || total + st.size > FILES_TOTAL_CAP) return true;
    total += st.size;
    out.push({ path: path.relative(WORK, full).split(path.sep).join("/"), b64: fs.readFileSync(full).toString("base64") });
    return out.length < FILES_COUNT_CAP;
  });
  return out;
}
