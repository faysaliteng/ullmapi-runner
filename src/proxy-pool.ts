// The free-proxy pool: parsing harvested lists, scoring check results and picking one for a task.
// Pure functions only; proxy-harvest.ts does the network work and node.ts reads the pool.
import fs from "node:fs";

export const POOL_FILE = process.env.PROXY_POOL_FILE || "/var/lib/ullmapi-proxies/pool.json";
/** Proxies kept in the pool, fastest first. */
export const POOL_MAX = 200;
/** A proxy that fails this many checks in a row leaves the pool. */
export const MAX_FAILS = 3;
/** A proxy that failed a check is not tried again for this long. */
export const DEAD_MS = 24 * 3600_000;
/** Tasks pick at random among this many of the fastest proxies, to spread the load. */
const PICK_FROM = 30;

export interface PoolEntry {
  addr: string;
  ms: number;
  fails: number;
  lastOk: number;
}

export interface Pool {
  updatedAt: number;
  proxies: PoolEntry[];
  /** addr -> when it last failed, so the next harvest skips it. */
  dead: Record<string, number>;
}

export const emptyPool = (): Pool => ({ updatedAt: 0, proxies: [], dead: {} });

/** Addresses we must never hand to a task: private, loopback, link-local, CGNAT, multicast, reserved. */
function isPublic(ip: number[]): boolean {
  const [a, b] = ip;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  return true;
}

/** Every public "ip:port" in a list, whatever the list's format (plain, http://ip:port, ip:port:country...). */
export function parseProxies(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{2,5})(?!\d)/g)) {
    const ip = m.slice(1, 5).map(Number);
    const port = Number(m[5]);
    if (ip.some((o) => o > 255) || port < 1 || port > 65535 || !isPublic(ip)) continue;
    found.add(`${ip.join(".")}:${port}`);
  }
  return [...found];
}

export type CheckResult = { addr: string; ok: true; ms: number } | { addr: string; ok: false };

/** The pool after a round of checks: passing proxies are added or refreshed, failing ones count a strike. */
export function applyChecks(pool: Pool, results: CheckResult[], now: number): Pool {
  const byAddr = new Map(pool.proxies.map((p) => [p.addr, p]));
  const dead = Object.fromEntries(Object.entries(pool.dead).filter(([, t]) => now - t < DEAD_MS));
  for (const r of results) {
    const old = byAddr.get(r.addr);
    if (r.ok) {
      delete dead[r.addr];
      // Smooth the latency so one slow answer does not sink a good proxy.
      byAddr.set(r.addr, { addr: r.addr, ms: old ? Math.round(old.ms * 0.6 + r.ms * 0.4) : r.ms, fails: 0, lastOk: now });
    } else {
      dead[r.addr] = now;
      if (old) byAddr.set(r.addr, { ...old, fails: old.fails + 1 });
    }
  }
  const proxies = [...byAddr.values()]
    .filter((p) => p.fails < MAX_FAILS)
    .sort((x, y) => x.fails - y.fails || x.ms - y.ms)
    .slice(0, POOL_MAX);
  return { updatedAt: now, proxies, dead };
}

/** Candidates worth checking: not already in the pool and not seen dead recently. */
export function newCandidates(pool: Pool, harvested: string[], now: number): string[] {
  const known = new Set(pool.proxies.map((p) => p.addr));
  return harvested.filter((a) => !known.has(a) && !(a in pool.dead && now - pool.dead[a] < DEAD_MS));
}

/** A proxy for a new task, or null to go direct. */
export function pickProxy(pool: Pool, random = Math.random): string | null {
  const healthy = pool.proxies.filter((p) => p.fails === 0).slice(0, PICK_FROM);
  return healthy.length ? healthy[Math.floor(random() * healthy.length)].addr : null;
}

export function readPool(file = POOL_FILE): Pool {
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as Pool;
    return Array.isArray(p.proxies) && p.dead && typeof p.dead === "object" ? p : emptyPool();
  } catch {
    return emptyPool();
  }
}

export function writePool(pool: Pool, file = POOL_FILE): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pool));
  fs.renameSync(tmp, file); // atomic, so node.ts never reads half a file
}
