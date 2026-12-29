import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pruneLogs } from "../archive.ts";
import { withBuildCache } from "../build-cache.ts";

const NOW = Date.UTC(2026, 10, 20);
const AGE = 24 * 60 * 60 * 1_000;
const OLD = NOW - 2 * AGE;
const DEAD_PID = process.pid + 10_000;

async function fixture(t, kill = () => { throw Object.assign(new Error("absent"), { code: "ESRCH" }); }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-archive-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    return kill(pid);
  });
  return dir;
}

async function age(path, at = OLD) {
  await utimes(path, at / 1_000, at / 1_000);
}

async function owned(dir, name, { marker = {}, payload = true } = {}) {
  const path = join(dir, `.xcodebug-launch-${name}`);
  await mkdir(path, { mode: 0o700 });
  await writeFile(join(path, "owner.json"), JSON.stringify({
    kind: "xcodebug.launch-result", version: 1, pid: DEAD_PID, createdAt: OLD, ...marker,
  }), { mode: 0o600 });
  if (payload) await writeFile(join(path, "launch.json"), '{"result":"raw"}', { mode: 0o600 });
  await ageContents(path);
  return path;
}

async function ageContents(path) {
  for (const name of await readdir(path)) {
    if (!(await lstat(join(path, name))).isSymbolicLink()) await age(join(path, name));
  }
  await age(path);
}

async function buildProduct(dir, suffix, marker = {}) {
  const path = join(dir, `.xcodebug-products-${suffix}`);
  await mkdir(path, { mode: 0o700 });
  await mkdir(join(path, "Z.app"));
  await writeFile(join(path, "Z.app", "resource"), "saved app");
  await writeFile(join(path, "owner.json"), JSON.stringify({
    kind: "xcodebug.build-products", version: 1, pid: DEAD_PID, createdAt: OLD, ...marker,
  }), { mode: 0o600 });
  await ageContents(path);
  return path;
}

test("product pruning removes expired dead-owner apps and preserves active, fresh and unknown roots", async t => {
  const dir = await fixture(t, pid => {
    if (pid === process.pid) return;
    throw Object.assign(new Error("absent"), { code: "ESRCH" });
  });
  const expired = await buildProduct(dir, "abc123");
  const active = await buildProduct(dir, "abc124", { pid: process.pid });
  const fresh = await buildProduct(dir, "abc125");
  await age(fresh, NOW);
  const foreign = await buildProduct(dir, "abc126", { kind: "another-tool" });
  await pruneLogs(dir, AGE);
  await assert.rejects(lstat(expired), { code: "ENOENT" });
  for (const path of [active, fresh, foreign]) {
    assert.equal(await readFile(join(path, "Z.app", "resource"), "utf8"), "saved app");
  }
});

test("product pruning retains the marker after partial failure and can retry without a new retention delay", async t => {
  const dir = await fixture(t);
  const path = await buildProduct(dir, "abc127");
  await mkdir(join(path, "Products"));
  await writeFile(join(path, "Products", "resource"), "temporary product");
  const readOnly = join(path, "Z.app", "ReadOnly");
  await mkdir(readOnly);
  await writeFile(join(readOnly, "resource"), "held resource");
  await chmod(readOnly, 0o555);
  await ageContents(path);
  const originalRemove = fs.promises.rm.bind(fs.promises);
  let failed = false;
  mockFilesystem(t, "rm", async (target, options) => {
    if (target === join(path, "Z.app") && !failed) {
      failed = true;
      throw Object.assign(new Error("held resource"), { code: "EACCES" });
    }
    return originalRemove(target, options);
  });
  await pruneLogs(dir, AGE);
  await assert.rejects(lstat(join(path, "Products")), { code: "ENOENT" });
  assert.equal(await readFile(join(path, "Z.app", "resource"), "utf8"), "saved app");
  assert.equal(JSON.parse(await readFile(join(path, "owner.json"), "utf8")).kind, "xcodebug.build-products");
  await chmod(readOnly, 0o755);
  await pruneLogs(dir, AGE);
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

test("product pruning preserves a marker refreshed while its former owner was being read", async t => {
  const dir = await fixture(t);
  const path = await buildProduct(dir, "abc128");
  const markerPath = join(path, "owner.json");
  const originalOpen = fs.promises.open.bind(fs.promises);
  let changed = false;
  mockFilesystem(t, "open", async (target, ...args) => {
    const handle = await originalOpen(target, ...args);
    if (target === markerPath && !changed) {
      const originalRead = handle.readFile.bind(handle);
      handle.readFile = async (...readArgs) => {
        const text = await originalRead(...readArgs);
        changed = true;
        await writeFile(markerPath, JSON.stringify({ kind: "xcodebug.build-products", version: 1,
          pid: process.pid, createdAt: NOW }), { mode: 0o600 });
        return text;
      };
    }
    return handle;
  });
  await pruneLogs(dir, AGE);
  assert.equal(changed, true);
  assert.equal(JSON.parse(await readFile(markerPath, "utf8")).pid, process.pid);
  assert.equal(await readFile(join(path, "Z.app", "resource"), "utf8"), "saved app");
});

function mockFilesystem(t, method, implementation) {
  t.mock.method(fs.promises, method, implementation);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("pruning reclaims only stale dead-owner result directories, including marker-only startup leftovers", async t => {
  const dir = await fixture(t, pid => {
    assert.equal(pid, DEAD_PID);
    throw Object.assign(new Error("absent"), { code: "ESRCH" });
  });
  await owned(dir, "complete");
  await owned(dir, "startup", { payload: false });
  await pruneLogs(dir, AGE);
  assert.deepEqual(await readdir(dir), []);
});

test("pruning reclaims expired completed diagnostic bundles only", async t => {
  const dir = await fixture(t);
  for (const suffix of ["abcdef", "bcdefg", "cdefgh", "defghi", "efghij"]) {
    const path = join(dir, `diagnostics-${suffix}`);
    await mkdir(path, { mode: 0o700 });
    if (suffix === "efghij") await symlink(join(dir, "untouched"), join(path, "diagnostics.tar.gz"));
    else if (suffix !== "defghi") await writeFile(join(path, "diagnostics.tar.gz"), "bundle", { mode: 0o600 });
    if (suffix === "cdefgh") await writeFile(join(path, "untouched"), "unrelated");
    if (suffix === "defghi") await mkdir(join(path, "files"));
    if (suffix !== "bcdefg") await ageContents(path);
  }
  await writeFile(join(dir, "untouched"), "target");
  await pruneLogs(dir, AGE);
  assert.deepEqual((await readdir(dir)).sort(), ["diagnostics-bcdefg", "diagnostics-cdefgh", "diagnostics-defghi", "diagnostics-efghij", "untouched"]);
  assert.equal(await readFile(join(dir, "untouched"), "utf8"), "target");
});

test("fresh marker, directory or either known file preserves the entire result directory", async t => {
  const dir = await fixture(t);
  const paths = [];
  paths.push(await owned(dir, "marker-created", { marker: { createdAt: NOW } }));
  for (const name of ["directory", "owner.json", "launch.json"]) {
    const path = await owned(dir, name.replace(".", "-"));
    await age(name === "directory" ? path : join(path, name), NOW);
    paths.push(path);
  }
  await pruneLogs(dir, AGE);
  for (const path of paths) assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"]);
});

test("active PID, EPERM and uncertain owner errors are never reclaimed", async t => {
  const dir = await fixture(t, pid => {
    if (pid === process.pid) return true;
    const code = pid === DEAD_PID ? "EPERM" : "EINVAL";
    throw Object.assign(new Error("uncertain"), { code });
  });
  const paths = [
    await owned(dir, "active", { marker: { pid: process.pid } }),
    await owned(dir, "permission"),
    await owned(dir, "uncertain", { marker: { pid: DEAD_PID + 1 } }),
  ];
  await pruneLogs(dir, AGE);
  for (const path of paths) assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"]);
});

test("malformed, foreign, unmarked and extra-content result directories are preserved", async t => {
  const dir = await fixture(t);
  const paths = [];
  for (const [name, marker] of [
    ["foreign", { kind: "another-tool" }],
    ["version", { version: 2 }],
    ["extra-key", { extra: true }],
    ["invalid-pid", { pid: 0 }],
    ["fractional-pid", { pid: 1.5 }],
    ["invalid-age", { createdAt: "old" }],
    ["negative-age", { createdAt: -1 }],
  ]) paths.push(await owned(dir, name, { marker }));
  for (const [name, contents] of [["invalid-json", "{"], ["null", "null"], ["array", "[]"], ["missing-fields", "{}"]]) {
    const path = await owned(dir, name);
    await writeFile(join(path, "owner.json"), contents);
    await ageContents(path);
    paths.push(path);
  }
  for (const name of ["unmarked", "empty", "extra-file", "extra-directory", "payload-directory"]) {
    const path = await owned(dir, name);
    if (name === "unmarked" || name === "empty") await rm(join(path, "owner.json"));
    if (name === "empty" || name === "payload-directory") await rm(join(path, "launch.json"));
    if (name === "extra-file") await writeFile(join(path, "user.txt"), "keep me");
    if (name === "extra-directory") await mkdir(join(path, "user-directory"));
    if (name === "payload-directory") await mkdir(join(path, "launch.json"));
    await ageContents(path);
    paths.push(path);
  }
  const before = await Promise.all(paths.map(path => readdir(path)));
  await pruneLogs(dir, AGE);
  assert.deepEqual(await Promise.all(paths.map(path => readdir(path))), before);
  assert.equal(await readFile(join(dir, ".xcodebug-launch-extra-file", "user.txt"), "utf8"), "keep me");
});

test("symlink roots and either symlink payload never affect outside targets", async t => {
  const dir = await fixture(t);
  const outside = join(dir, "outside.txt");
  await writeFile(outside, "outside target");
  await age(outside);
  const paths = [];
  for (const name of ["owner.json", "launch.json"]) {
    const path = await owned(dir, `symlink-${name}`);
    await rm(join(path, name));
    await symlink(outside, join(path, name));
    await age(path);
    paths.push(path);
  }
  const outsideRoot = await owned(dir, "outside-root");
  await rename(outsideRoot, join(dir, "outside-directory"));
  const rootLink = join(dir, ".xcodebug-launch-symlink-root");
  await symlink(join(dir, "outside-directory"), rootLink);
  await pruneLogs(dir, AGE);
  assert.equal(await readFile(outside, "utf8"), "outside target");
  assert.ok((await lstat(rootLink)).isSymbolicLink());
  assert.deepEqual((await readdir(join(dir, "outside-directory"))).sort(), ["launch.json", "owner.json"]);
  for (const path of paths) assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"]);
});

test("pruning a symlink log root preserves expired logs in its target", async t => {
  const dir = await fixture(t);
  const log = join(dir, "build-old.log");
  await writeFile(log, "keep me");
  await age(log);
  const link = join(dir, "linked-logs");
  await symlink(dir, link);
  await pruneLogs(link, AGE);
  assert.equal(await readFile(log, "utf8"), "keep me");
});

test("cache pruning removes expired and over-budget payloads while preserving active builds", async t => {
  const dir = await fixture(t, pid => {
    if (pid !== process.pid) throw Object.assign(new Error("absent"), { code: "ESRCH" });
  });
  const cache = join(dir, ".xcodebug-build-cache");
  const seed = async (key, at) => {
    const root = join(cache, key.repeat(64));
    await withBuildCache(root, undefined, async products => {
      await mkdir(join(root, "DerivedData"));
      await writeFile(join(root, "DerivedData", "build.db"), "cache");
      await writeFile(join(products, "artifact"), "product");
    });
    await age(join(root, "Products"), at);
    return root;
  };
  const expired = await seed("a", NOW - 31 * AGE);
  const oversized = await seed("b", NOW - 4 * AGE);
  const fresh = await seed("c", NOW);
  const active = await seed("d", NOW - 31 * AGE);
  const original = fs.promises.lstat;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    // Pressure is allocated disk cost, not a huge sparse file's logical length.
    if (path === join(oversized, "DerivedData", "build.db")) info.blocks = 21 * 1024 ** 3 / 512;
    return info;
  });
  await withBuildCache(active, undefined, async products => {
    await age(join(active, "lock"));
    await pruneLogs(dir, 30 * AGE);
    assert.equal(await readFile(join(products, "artifact"), "utf8"), "product");
    assert.equal(await readFile(join(active, "DerivedData", "build.db"), "utf8"), "cache");
  });
  for (const root of [expired, oversized]) {
    for (const payload of ["Products", "DerivedData"]) await assert.rejects(lstat(join(root, payload)), { code: "ENOENT" });
  }
  assert.equal(await readFile(join(fresh, "DerivedData", "build.db"), "utf8"), "cache");
});

test("overlapping cache sweeps apply one budget to both idle entries", { timeout: 10_000 }, async t => {
  const dir = await fixture(t, pid => assert.equal(pid, process.pid));
  const files = ["a", "b"].map(key => join(dir, ".xcodebug-build-cache", key.repeat(64), "Products"));
  const bytes = 12 * 1024 ** 3;
  for (const [i, path] of files.entries()) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await writeFile(join(path, "artifact"), "small allocated-cost fixture");
    await age(path, NOW - 4 * AGE - i * 1000);
  }
  const [newer, older] = files.map(path => join(path, "artifact"));
  const newerRead = Promise.withResolvers();
  const olderRead = Promise.withResolvers();
  const resumeNewer = Promise.withResolvers();
  const resumeOlder = Promise.withResolvers();
  const original = fs.promises.lstat;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === newer || path === older) info.blocks = bytes / 512;
    if (path === newer) { newerRead.resolve(); await resumeNewer.promise; }
    if (path === older) { olderRead.resolve(); await resumeOlder.promise; }
    return info;
  });
  const first = pruneLogs(dir, 30 * AGE);
  let second;
  try {
    await Promise.race([newerRead.promise, first.then(() => assert.fail("cleanup never inspected the newer cache"))]);
    second = pruneLogs(dir, 30 * AGE);
    const skipped = await Promise.race([second.then(() => true), olderRead.promise.then(() => false)]);
    if (skipped) resumeOlder.resolve();
    resumeNewer.resolve();
    await first;
  } finally {
    resumeNewer.resolve();
    resumeOlder.resolve();
    await Promise.all([first, second]);
  }
  assert.equal(await readFile(newer, "utf8"), "small allocated-cost fixture");
  await assert.rejects(original(older), { code: "ENOENT" });
});

test("cache maintenance reclaims a root lock whose PID now identifies a different process", async t => {
  const dir = await fixture(t, pid => assert.equal(pid, process.pid));
  const cache = join(dir, ".xcodebug-build-cache");
  const products = join(cache, "a".repeat(64), "Products");
  const product = join(products, "artifact");
  await mkdir(products, { recursive: true, mode: 0o700 });
  await writeFile(product, "expired");
  await age(products);
  const lock = join(cache, "lock");
  await mkdir(lock, { mode: 0o700 });
  await writeFile(join(lock, "owner-00000000-0000-0000-0000-000000000000.json"),
    JSON.stringify({ kind: "xcodebug.build-cache-lock", version: 2, pid: process.pid, startTime: 1_000 }), { mode: 0o600 });

  await pruneLogs(dir, AGE);
  await assert.rejects(lstat(product), { code: "ENOENT" });
});

test("revalidation preserves a directory made fresh or given unknown content during inspection", async t => {
  const dir = await fixture(t);
  const fresh = await owned(dir, "changed-file");
  const extra = await owned(dir, "changed-entries");
  const reads = new Map();
  const original = fs.promises.readdir;
  mockFilesystem(t, "readdir", async (path, ...args) => {
    const count = (reads.get(path) ?? 0) + 1;
    reads.set(path, count);
    if (count === 2 && path === fresh) await age(join(path, "launch.json"), NOW);
    if (count === 2 && path === extra) await writeFile(join(path, "user.txt"), "keep me");
    return original(path, ...args);
  });
  await pruneLogs(dir, AGE);
  assert.deepEqual((await readdir(fresh)).sort(), ["launch.json", "owner.json"]);
  assert.deepEqual((await readdir(extra)).sort(), ["launch.json", "owner.json", "user.txt"]);
});

test("a known payload made fresh while rereading ownership is not deleted", async t => {
  const dir = await fixture(t);
  const path = await owned(dir, "fresh-during-marker-read");
  const original = fs.promises.open;
  let opens = 0;
  mockFilesystem(t, "open", async (target, ...args) => {
    const handle = await original(target, ...args);
    if (target === join(path, "owner.json") && ++opens === 2) {
      await writeFile(join(path, "launch.json"), "fresh result");
      await age(join(path, "launch.json"), NOW);
    }
    return handle;
  });
  await pruneLogs(dir, AGE);
  assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"]);
  assert.equal(await readFile(join(path, "launch.json"), "utf8"), "fresh result");
});

test("a root replaced by a symlink during revalidation preserves the outside directory", async t => {
  const dir = await fixture(t);
  const path = await owned(dir, "replaced");
  const outside = await owned(dir, "outside");
  await rename(outside, join(dir, "outside-directory"));
  const original = fs.promises.lstat;
  let inspections = 0;
  mockFilesystem(t, "lstat", async (target, ...args) => {
    if (target === path && ++inspections === 2) {
      await rename(path, join(dir, "original-directory"));
      await symlink(join(dir, "outside-directory"), path);
    }
    return original(target, ...args);
  });
  await pruneLogs(dir, AGE);
  assert.ok((await lstat(path)).isSymbolicLink());
  for (const name of ["original-directory", "outside-directory"]) {
    assert.deepEqual((await readdir(join(dir, name))).sort(), ["launch.json", "owner.json"]);
  }
});

test("cleanup errors fail closed without failing pruning or deleting unrelated content", async t => {
  const dir = await fixture(t);
  const path = await owned(dir, "unlink-error");
  const original = fs.promises.unlink;
  mockFilesystem(t, "unlink", async (target, ...args) => {
    if (target === join(path, "launch.json")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return original(target, ...args);
  });
  await pruneLogs(dir, AGE);
  assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"]);
  await pruneLogs(join(dir, "missing"), AGE);
});

test("maintenance prunes history-only evidence and reports a failed record deletion before retrying", async t => {
  const dir = await fixture(t);
  const runs = join(dir, "runs"), captureId = "console-ended-0123abcd";
  await mkdir(runs, { mode: 0o700 });
  const record = join(runs, `${captureId}.json`), evidence = join(runs, `${captureId}.evidence.json`);
  await writeFile(record, JSON.stringify({ version: 1, captureId, primaryCaptureId: captureId, ownerPid: process.pid,
    mode: "console", role: "primary", device: "Fixture", deviceId: "fixture", bundleId: "test.archive", projectRoot: dir,
    logFile: join(dir, `${captureId}.log`), logFiles: [], startedAt: OLD, updatedAt: OLD,
    state: "ended", running: false, relaunches: 0 }), { mode: 0o600 });
  await writeFile(evidence, JSON.stringify({ updatedAt: OLD, cursor: 0, segments: [] }), { mode: 0o600 });
  await age(record);
  await age(evidence);
  const before = await readFile(record, "utf8");
  const original = fs.unlinkSync;
  let denied = true;
  t.mock.method(fs, "unlinkSync", path => {
    if (path === record && denied) throw Object.assign(new Error("held fixture history"), { code: "EACCES" });
    return original(path);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.equal(await pruneLogs(dir, AGE), false);
  assert.equal(await readFile(record, "utf8"), before);
  assert.equal(JSON.parse(await readFile(evidence, "utf8")).cursor, 0);
  denied = false;
  assert.equal(await pruneLogs(dir, AGE), true);
  assert.deepEqual(await readdir(runs), []);
});

test("existing log pruning removes only old recognized logs and preserves other files and directories", async t => {
  const dir = await fixture(t);
  const oldLogs = ["build-old.log", "console-old.log.2", "syslog-old.log", "pod-install-old.log", "crash-old.ips"];
  for (const name of [...oldLogs, "console-fresh.log", "user.log", ".xcodebug-launch-not-a-directory"]) {
    await writeFile(join(dir, name), "keep unless owned and old");
    await age(join(dir, name), name === "console-fresh.log" ? NOW : OLD);
  }
  await mkdir(join(dir, "unknown-directory"));
  await age(join(dir, "unknown-directory"));
  await pruneLogs(dir, AGE);
  assert.deepEqual((await readdir(dir)).sort(), [
    ".xcodebug-launch-not-a-directory", "console-fresh.log", "unknown-directory", "user.log",
  ]);
});
