// Keeps a pool of fast, working free HTTP proxies for Computer tasks (see proxy-pool.ts).
// Runs on the node host as the ullmapi-proxies service: harvests public lists every few hours and
// re-checks the pool every few minutes. A proxy counts as working only if it carries HTTPS with a
// valid certificate (so it cannot be reading the traffic) and its exit IP differs from ours.
import { execFile } from "node:child_process";
import { applyChecks, newCandidates, parseProxies, readPool, writePool, type CheckResult } from "./proxy-pool.ts";

const SOURCES = [
  "TheSpeedX/PROXY-List/master/http.txt",
  "monosans/proxy-list/main/proxies/http.txt",
  "proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
  "clarketm/proxy-list/master/proxy-list-raw.txt",
  "jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt",
  "ShiftyTR/Proxy-List/master/http.txt",
  "roosterkid/openproxylist/main/HTTPS_RAW.txt",
  "mmpx12/proxy-list/master/http.txt",
  "vakhov/fresh-proxy-list/master/http.txt",
  "zloi-user/hideip.me/main/http.txt",
  "Zaeem20/FREE_PROXIES_LIST/master/http.txt",
  "sunny9577/proxy-scraper/master/generated/http_proxies.txt",
  "dpangestuw/Free-Proxy/main/http_proxies.txt",
  "Vann-Dev/proxy-list/main/proxies/http.txt",
  "ErcinDedeoglu/proxies/main/proxies/http.txt",
  "MuRongPIG/Proxy-Master/main/http.txt",
].map((p) => `https://raw.githubusercontent.com/${p}`);

/** Cloudflare's trace page: tiny, HTTPS, and tells us which IP the request came from. */
const CHECK_URL = "https://www.cloudflare.com/cdn-cgi/trace";
const CHECK_TIMEOUT_S = 8;
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
/** Parallel checks. Mobile routers have small connection tables; more than this can knock the link over. */
const CONCURRENCY = Number(process.env.PROXY_CHECK_CONCURRENCY || 150);
const HARVEST_EVERY_MS = 3 * 3600_000;
const RECHECK_EVERY_MS = 10 * 60_000;
/** Checks per batch before the pool is saved. */
const SAVE_EVERY = 5000;

function curl(args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile("curl", ["-s", "--max-time", String(CHECK_TIMEOUT_S), ...args], { maxBuffer: 64 * 1024 * 1024 }, (err, out) =>
      resolve({ ok: !err, out: String(out) })
    )
  );
}

const exitIp = (trace: string) => /^ip=(.+)$/m.exec(trace)?.[1]?.trim() ?? "";

async function check(addr: string, myIp: string): Promise<CheckResult> {
  const started = Date.now();
  // No -k: a proxy that breaks TLS fails here. Look like a browser (User-Agent, TLS 1.3): some proxies pass
  // plain curl but drop browser and Python traffic, which is what tasks actually send.
  const r = await curl(["--proxy", `http://${addr}`, "--tlsv1.3", "-A", BROWSER_UA, "--proxy-header", `User-Agent: ${BROWSER_UA}`, CHECK_URL]);
  const ip = exitIp(r.out);
  return r.ok && ip && ip !== myIp ? { addr, ok: true, ms: Date.now() - started } : { addr, ok: false };
}

async function checkAll(addrs: string[], myIp: string): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  let next = 0;
  const worker = async () => {
    while (next < addrs.length) results.push(await check(addrs[next++], myIp));
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, addrs.length) }, worker));
  return results;
}

async function harvest(): Promise<string[]> {
  const all = new Set<string>();
  for (const url of SOURCES) {
    const r = await new Promise<{ ok: boolean; out: string }>((resolve) =>
      execFile("curl", ["-sf", "--max-time", "60", url], { maxBuffer: 64 * 1024 * 1024 }, (err, out) => resolve({ ok: !err, out: String(out) }))
    );
    if (!r.ok) {
      console.error(`source failed: ${url}`);
      continue;
    }
    for (const a of parseProxies(r.out)) all.add(a);
  }
  return [...all];
}

async function round(full: boolean) {
  const direct = await curl([CHECK_URL]);
  const myIp = exitIp(direct.out);
  if (!myIp) {
    console.error("no internet (direct check failed); skipping this round");
    return;
  }
  let pool = readPool();
  const now = Date.now();
  let toCheck = pool.proxies.map((p) => p.addr);
  if (full) {
    const harvested = await harvest();
    const fresh = newCandidates(pool, harvested, now);
    console.log(`harvested ${harvested.length} proxies, ${fresh.length} new to check`);
    toCheck = toCheck.concat(fresh); // not push(...fresh): 100k+ arguments overflow the stack
  }
  // Save after every batch, so a long first harvest (100k+ candidates) yields usable proxies within minutes.
  let passed = 0;
  for (let i = 0; i < toCheck.length; i += SAVE_EVERY) {
    const results = await checkAll(toCheck.slice(i, i + SAVE_EVERY), myIp);
    passed += results.filter((r) => r.ok).length;
    pool = applyChecks(pool, results, Date.now());
    writePool(pool);
  }
  const best = pool.proxies[0];
  console.log(`${full ? "harvest" : "recheck"}: ${passed}/${toCheck.length} passed, pool ${pool.proxies.length}` + (best ? `, fastest ${best.ms} ms` : ""));
}

async function main() {
  let lastHarvest = 0;
  for (;;) {
    const full = Date.now() - lastHarvest >= HARVEST_EVERY_MS || readPool().proxies.length === 0;
    try {
      await round(full);
      if (full) lastHarvest = Date.now();
    } catch (err) {
      console.error("round failed:", err instanceof Error ? err.message : err);
    }
    await new Promise((r) => setTimeout(r, RECHECK_EVERY_MS));
  }
}

void main();
