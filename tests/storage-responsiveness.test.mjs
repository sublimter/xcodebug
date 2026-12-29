import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { manageStorage } from "../archive.ts";
import { withBuildCache } from "../build-cache.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 29);
const STAMP = ".xcodebug-storage-sweep";
const ATTEMPT = ".xcodebug-storage-attempt";

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-maintenance-retry-")));
  const clock = { now: NOW };
  t.mock.method(Date, "now", () => clock.now);
  const cache = join(root, ".xcodebug-build-cache", "a".repeat(64));
  let payload;
  await withBuildCache(cache, undefined, async products => {
    payload = join(products, "artifact");
    await writeFile(payload, "keep until a completed sweep", { mode: 0o600 });
    await mkdir(join(cache, "DerivedData"), { mode: 0o700 });
    await writeFile(join(cache, "DerivedData", "build.db"), "intermediates", { mode: 0o600 });
  });
  const old = (NOW - 31 * DAY) / 1_000;
  await utimes(join(cache, "Products"), old, old);
  await utimes(join(cache, "DerivedData"), old, old);
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  return { root, cache, payload, clock };
}

async function timedOutScan(t, state) {
  const controller = new AbortController();
  const original = fs.promises.lstat;
  let scans = 0;
  const hook = t.mock.method(fs.promises, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === state.payload) {
      scans++;
      controller.abort(new DOMException("maintenance budget exhausted", "TimeoutError"));
    }
    return info;
  });
  syncBuiltinESMExports();
  await assert.rejects(manageStorage(state.root, { automatic: true, apply: true, signal: controller.signal }), { name: "TimeoutError" });
  hook.mock.restore();
  syncBuiltinESMExports();
  assert.equal(scans, 1);
  assert.equal(await readFile(state.payload, "utf8"), "keep until a completed sweep");
  await assert.rejects(lstat(join(state.root, STAMP)), { code: "ENOENT" });
}

test("a timed-out automatic scan backs off across processes without claiming successful cleanup", async t => {
  const state = await fixture(t);
  await timedOutScan(t, state);
  assert.equal((await lstat(join(state.root, ATTEMPT))).mode & 0o777, 0o600);
  const source = `import { manageStorage } from ${JSON.stringify(new URL("../archive.ts", import.meta.url).href)};
Date.now = () => ${NOW + 60_000};
console.log(JSON.stringify(await manageStorage(${JSON.stringify(state.root)}, { automatic: true, apply: true })));`;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
    encoding: "utf8", timeout: 3_000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).cache.removed, 0);
  assert.equal(await readFile(state.payload, "utf8"), "keep until a completed sweep");
  await assert.rejects(lstat(join(state.root, STAMP)), { code: "ENOENT" });
  state.clock.now += HOUR + 1;
  const retried = await manageStorage(state.root, { automatic: true, apply: true });
  assert.equal(retried.cache.removed, 1);
  await assert.rejects(lstat(state.payload), { code: "ENOENT" });
  assert.equal(Math.round((await lstat(join(state.root, STAMP))).mtimeMs), state.clock.now);
});

test("manual cleanup bypasses automatic timeout backoff and preview changes no retry metadata", async t => {
  const state = await fixture(t);
  await timedOutScan(t, state);
  const before = await lstat(join(state.root, ATTEMPT));
  const preview = await manageStorage(state.root, { scope: "cache" });
  assert.equal(preview.cache.eligible, 1);
  const after = await lstat(join(state.root, ATTEMPT));
  assert.deepEqual([after.ino, after.mtimeMs, after.ctimeMs], [before.ino, before.mtimeMs, before.ctimeMs]);
  assert.equal(await readFile(state.payload, "utf8"), "keep until a completed sweep");
  const applied = await manageStorage(state.root, { scope: "cache", apply: true });
  assert.equal(applied.cache.removed, 1);
  await assert.rejects(lstat(state.payload), { code: "ENOENT" });
});
