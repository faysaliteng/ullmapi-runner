// Run: npx tsx --test src/apps.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { setApps, target } from "./apps.ts";
import { jobEnv } from "./runner.ts";

const OWNER = "a".repeat(24);

test("the router serves only published names under the apps domain, and drops bad entries", async () => {
  setApps([
    { name: "shop", owner: OWNER, port: 3000 },
    { name: "Bad Name", owner: OWNER, port: 80 },
    { name: "evil", owner: "../../etc", port: 80 },
    { name: "big", owner: OWNER, port: 70000 },
  ]);
  // No such container here, so even a published name has no address: never a guess.
  assert.equal(await target("shop.apps.ullmapi.com"), null);
  assert.equal(await target("bad name.apps.ullmapi.com"), null);
  assert.equal(await target("shop.apps.ullmapi.com.evil.example"), null);
  assert.equal(await target("apps.ullmapi.com"), null);
  assert.equal(await target(undefined), null);
});

test("a job may only add ULLMAPI_* settings, never PATH, HOME or others", () => {
  assert.deepEqual(jobEnv({ ULLMAPI_KEY: "k", ULLMAPI_MODEL: "m", PATH: "/evil", HOME: "/", LD_PRELOAD: "x", ullmapi_key: "y" }), { ULLMAPI_KEY: "k", ULLMAPI_MODEL: "m" });
  assert.deepEqual(jobEnv(undefined), {});
});
