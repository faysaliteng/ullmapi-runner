// Run: npx tsx --test src/proxy-pool.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEAD_MS, MAX_FAILS, applyChecks, emptyPool, newCandidates, parseProxies, pickProxy } from "./proxy-pool.ts";

test("parseProxies reads every list format and drops private, bad and duplicate entries", () => {
  const text = [
    "1.2.3.4:8080",
    "http://5.6.7.8:3128",
    "9.9.9.9:80:US",
    "1.2.3.4:8080", // duplicate
    "192.168.1.5:8080", // private
    "10.0.0.1:80", // private
    "100.64.1.1:80", // CGNAT
    "127.0.0.1:8080", // loopback
    "300.1.1.1:80", // bad octet
    "8.8.8.8:99999", // bad port
    "11.22.33.44:123456", // too many port digits
  ].join("\n");
  assert.deepEqual(parseProxies(text).sort(), ["1.2.3.4:8080", "5.6.7.8:3128", "9.9.9.9:80"]);
});

test("applyChecks adds passing proxies fastest first and remembers failures", () => {
  const pool = applyChecks(
    emptyPool(),
    [
      { addr: "1.1.1.1:80", ok: true, ms: 900 },
      { addr: "2.2.2.2:80", ok: true, ms: 300 },
      { addr: "3.3.3.3:80", ok: false },
    ],
    1000
  );
  assert.deepEqual(pool.proxies.map((p) => p.addr), ["2.2.2.2:80", "1.1.1.1:80"]);
  assert.equal(pool.dead["3.3.3.3:80"], 1000);
});

test(`a pool proxy is dropped after ${MAX_FAILS} failed checks in a row and kept before that`, () => {
  let pool = applyChecks(emptyPool(), [{ addr: "1.1.1.1:80", ok: true, ms: 500 }], 0);
  for (let i = 1; i < MAX_FAILS; i++) pool = applyChecks(pool, [{ addr: "1.1.1.1:80", ok: false }], i);
  assert.equal(pool.proxies.length, 1);
  assert.equal(pickProxy(pool), null, "a proxy that just failed is not handed to tasks");
  pool = applyChecks(pool, [{ addr: "1.1.1.1:80", ok: false }], MAX_FAILS);
  assert.equal(pool.proxies.length, 0);
});

test("newCandidates skips proxies already pooled or recently dead, and retries old dead ones", () => {
  const pool = { ...applyChecks(emptyPool(), [{ addr: "1.1.1.1:80", ok: true, ms: 1 }], 0), dead: { "2.2.2.2:80": 0 } };
  assert.deepEqual(newCandidates(pool, ["1.1.1.1:80", "2.2.2.2:80", "3.3.3.3:80"], 10), ["3.3.3.3:80"]);
  assert.deepEqual(newCandidates(pool, ["2.2.2.2:80"], DEAD_MS + 1), ["2.2.2.2:80"]);
});

test("a 150k-entry harvest parses and filters without overflowing the stack", () => {
  const text = Array.from({ length: 150_000 }, (_, i) => `${1 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}.9:8080`).join("\n");
  const harvested = parseProxies(text);
  assert.equal(harvested.length, 150_000);
  assert.equal(newCandidates(emptyPool(), harvested, Date.now()).length, 150_000);
  const results = harvested.map((addr) => ({ addr, ok: false as const }));
  assert.equal(Object.keys(applyChecks(emptyPool(), results, 1).dead).length, 150_000);
});

test("pickProxy returns null for an empty pool and a healthy proxy otherwise", () => {
  assert.equal(pickProxy(emptyPool()), null);
  const pool = applyChecks(emptyPool(), [{ addr: "1.1.1.1:80", ok: true, ms: 1 }], 0);
  assert.equal(pickProxy(pool, () => 0.99), "1.1.1.1:80");
});

test("only files a command made or changed are sent back, even right after the last command", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "runner-work-"));
  process.env.WORK_DIR = work;
  const { snapshot, changedFiles } = await import(`./runner.ts?work=${Date.now()}`);
  try {
    fs.writeFileSync(path.join(work, "old.txt"), "old");
    fs.mkdirSync(path.join(work, "node_modules"));
    const before = snapshot();
    fs.writeFileSync(path.join(work, "new.txt"), "new");
    fs.writeFileSync(path.join(work, "node_modules", "pkg.js"), "x");
    assert.deepEqual(changedFiles(before).map((f: { path: string }) => f.path), ["new.txt"]);
    assert.deepEqual(changedFiles(snapshot()), [], "nothing changed: nothing sent, however soon after");
  } finally {
    delete process.env.WORK_DIR;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("a result the server refused is sent again without its files, with a note for the model", async () => {
  const { withoutFiles } = await import("./runner.ts");
  const r = withoutFiles({ id: "j", output: "done", files: [{ path: "a", b64: "eA==" }] }) as { files: unknown[]; output: string; id: string };
  assert.equal(r.id, "j");
  assert.deepEqual(r.files, []);
  assert.match(r.output, /^done\n\[files made by this command were not sent back/);
});

test("commandEnv leaves commands direct, offers the proxy only as PROXY_URL, and installs tools into HOME", async () => {
  const { commandEnv } = await import("./runner.ts");
  process.env.PROXY_URL = "http://9.9.9.9:8080";
  process.env.TASK_HOME = "/home/task";
  try {
    const env = commandEnv();
    for (const k of ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]) assert.equal(env[k], undefined, `${k} must not be set by default`);
    assert.equal(env.PROXY_URL, "http://9.9.9.9:8080");
    assert.equal(env.HOME, "/home/task");
    assert.ok(env.PATH?.startsWith("/home/task/bin:/home/task/.local/bin:"));
    assert.equal(env.NPM_CONFIG_PREFIX, "/home/task/.npm-global");
  } finally {
    delete process.env.PROXY_URL;
    delete process.env.TASK_HOME;
  }
  assert.equal(commandEnv().HOME, "/tmp", "no task disk: HOME stays in /tmp");
});
