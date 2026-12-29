import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { pruneBuildCaches, storageBucket, storageBytes, withBuildCache } from "../build-cache.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 24);
const OLD = NOW - 31 * DAY;
const CUTOFF = NOW - 30 * DAY;
const cacheURL = new URL("../build-cache.ts", import.meta.url).href;

async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timed out: ${label}`)), 3_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-cache-maintenance-")));
  const root = join(temp, "storage");
  await mkdir(root, { mode: 0o700 });
  await mkdir(join(root, ".xcodebug-build-cache"), { mode: 0o700 });
  const cleanup = [];
  t.mock.method(Date, "now", () => NOW);
  t.after(async () => {
    try { for (const close of cleanup) await close(); }
    finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(temp, { recursive: true, force: true });
    }
  });
  return { root, cleanup };
}

function mockFilesystem(t, method, implementation) {
  t.mock.method(fs.promises, method, implementation);
  syncBuiltinESMExports();
}

async function age(path) { await utimes(path, OLD / 1_000, OLD / 1_000); }
async function missing(path) { await assert.rejects(lstat(path), { code: "ENOENT" }); }

async function cache(root, key = "a") {
  const directory = join(root, ".xcodebug-build-cache", key.repeat(64));
  await mkdir(directory, { mode: 0o700 });
  const products = join(directory, "Products"), data = join(directory, "DerivedData");
  for (const path of [products, data, join(directory, "lock")]) await mkdir(path, { mode: 0o700 });
  await writeFile(join(products, "artifact"), "cached product", { mode: 0o600 });
  await writeFile(join(data, "build.db"), "cached intermediates", { mode: 0o600 });
  await age(products);
  await age(data);
  return { directory, products, data };
}

async function snapshot(root) {
  const rows = [];
  const visit = async path => {
    const info = await lstat(path);
    rows.push({ path: relative(root, path), ino: info.ino, mode: info.mode, size: info.size,
      mtime: info.mtimeMs, ctime: info.ctimeMs,
      contents: info.isSymbolicLink() ? await readlink(path)
        : info.isFile() && info.size < 64 * 1024 ? (await readFile(path)).toString("hex") : undefined });
    if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await visit(join(path, name));
  };
  await visit(root);
  return rows;
}

function noRemoval(report) {
  assert.equal(report.removed, 0);
  assert.equal(report.removedBytes, 0);
  assert.equal(report.eligible, 0);
  assert.equal(report.eligibleBytes, 0);
}

async function reclaim(root, expected) {
  const report = storageBucket();
  assert.equal(await pruneBuildCaches(root, CUTOFF, undefined, true, report), true);
  assert.equal(report.removed, 1);
  assert.equal(report.removedBytes, expected);
  assert.equal(report.eligible, 1);
  assert.equal(report.eligibleBytes, expected);
  assert.equal(report.skipped, 0);
  return report;
}

test("cancellation after DerivedData removal preserves Products and retries only the leftover payload", async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  const inode = (await lstat(entry.directory)).ino;
  const grace = (await lstat(entry.products)).mtimeMs;
  const controller = new AbortController();
  const reason = new Error("cancelled after DerivedData removal");
  for (const method of ["rm", "rmdir"]) {
    const original = fs.promises[method];
    mockFilesystem(t, method, async (path, ...args) => {
      const result = await original(path, ...args);
      if (path === entry.data) controller.abort(reason);
      return result;
    });
  }
  const report = storageBucket();
  await assert.rejects(pruneBuildCaches(root, CUTOFF, controller.signal, true, report), error => error === reason);
  noRemoval(report);
  assert.equal(report.skipped, 0);
  await missing(entry.data);
  assert.equal(await readFile(join(entry.products, "artifact"), "utf8"), "cached product");
  assert.equal((await lstat(entry.products)).mtimeMs, grace);
  assert.equal((await lstat(entry.directory)).ino, inode);
  assert.deepEqual((await readdir(entry.directory)).sort(), ["Products", "lock"]);
  assert.deepEqual(await readdir(join(entry.directory, "lock")), []);
  assert.deepEqual(await readdir(join(root, ".xcodebug-build-cache", "lock")), []);

  await reclaim(root, await storageBytes(entry.products));
  await missing(entry.products);
  assert.equal((await lstat(entry.directory)).ino, inode);
  assert.deepEqual(await readdir(entry.directory), ["lock"]);
});

test("cancellation within DerivedData stops at the first file boundary and preserves the next payload", async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  const nested = join(entry.data, "intermediates");
  await mkdir(nested, { mode: 0o700 });
  for (const name of ["first", "remaining"]) await writeFile(join(nested, name), name, { mode: 0o600 });
  const controller = new AbortController();
  const reason = new Error("cancelled during recursive DerivedData eviction");
  const original = fs.promises.unlink;
  const deleted = [];
  mockFilesystem(t, "unlink", async (path, ...args) => {
    const result = await original(path, ...args);
    if (dirname(path) === nested) {
      deleted.push(path);
      if (deleted.length === 1) controller.abort(reason);
    }
    return result;
  });
  const report = storageBucket();
  await assert.rejects(pruneBuildCaches(root, CUTOFF, controller.signal, true, report), error => error === reason);
  noRemoval(report);
  assert.equal(deleted.length, 1);
  await missing(deleted[0]);
  const remaining = await readdir(nested);
  assert.equal(remaining.length, 1);
  assert.equal(await readFile(join(nested, remaining[0]), "utf8"), remaining[0]);
  assert.equal(await readFile(join(entry.products, "artifact"), "utf8"), "cached product");
  assert.deepEqual(await readdir(join(entry.directory, "lock")), []);

  const seen = new Set();
  await reclaim(root, await storageBytes(entry.products, undefined, seen) + await storageBytes(entry.data, undefined, seen));
  await missing(entry.data);
  await missing(entry.products);
});

test("cancellation within Products keeps its old reuse grace and leaves an immediately eligible retry", async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  await writeFile(join(entry.products, "remaining"), "remaining product", { mode: 0o600 });
  await age(entry.products);
  const grace = (await lstat(entry.products)).mtimeMs;
  const controller = new AbortController();
  const reason = new Error("cancelled during recursive Products eviction");
  const original = fs.promises.unlink;
  const deleted = [];
  mockFilesystem(t, "unlink", async (path, ...args) => {
    const result = await original(path, ...args);
    if (dirname(path) === entry.products) {
      deleted.push(path);
      if (deleted.length === 1) controller.abort(reason);
    }
    return result;
  });
  const report = storageBucket();
  await assert.rejects(pruneBuildCaches(root, CUTOFF, controller.signal, true, report), error => error === reason);
  noRemoval(report);
  assert.equal(deleted.length, 1);
  await missing(entry.data);
  const remaining = await readdir(entry.products);
  assert.equal(remaining.length, 1);
  assert.equal(await readFile(join(entry.products, remaining[0]), "utf8"), remaining[0] === "artifact" ? "cached product" : "remaining product");
  assert.equal((await lstat(entry.products)).mtimeMs, grace);
  assert.deepEqual(await readdir(join(entry.directory, "lock")), []);

  await reclaim(root, await storageBytes(entry.products));
  await missing(entry.products);
});

test("failed partial cache eviction reports a skip, not success, and does not refresh grace", async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  await writeFile(join(entry.products, "remaining"), "remaining product", { mode: 0o600 });
  await age(entry.products);
  const grace = (await lstat(entry.products)).mtimeMs;
  const original = fs.promises.rm;
  let denied = true;
  mockFilesystem(t, "rm", async (path, ...args) => {
    if (path === entry.products && denied) {
      await fs.promises.unlink(join(entry.products, "artifact"));
      throw Object.assign(new Error("held fixture payload"), { code: "EACCES" });
    }
    return original(path, ...args);
  });
  const report = storageBucket();
  assert.equal(await pruneBuildCaches(root, CUTOFF, undefined, true, report), true);
  noRemoval(report);
  assert.equal(report.skipped, 1);
  await missing(entry.data);
  await missing(join(entry.products, "artifact"));
  assert.equal(await readFile(join(entry.products, "remaining"), "utf8"), "remaining product");
  assert.equal((await lstat(entry.products)).mtimeMs, grace);
  assert.deepEqual(await readdir(join(entry.directory, "lock")), []);

  denied = false;
  await reclaim(root, await storageBytes(entry.products));
  await missing(entry.products);
});

test("an active child-held target is protected in read-only preview and eviction, then eligible after release", { timeout: 10_000 }, async t => {
  const { root, cleanup } = await fixture(t);
  const entry = await cache(root);
  const source = `import { withStorageLock } from ${JSON.stringify(cacheURL)};
const release = new Promise(resolve => process.once('message', resolve));
await withStorageLock(${JSON.stringify(entry.directory)}, undefined, async () => {
  process.send('held');
  await release;
});
process.disconnect();`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const closed = once(child, "close");
  const held = once(child, "message");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded(closed, "held child closure");
  });
  const [message] = await bounded(Promise.race([held, closed.then(([code]) => assert.fail(`child exited before locking (${code}): ${stderr}`))]), "held target lock");
  assert.equal(message, "held");
  try {
    const before = await snapshot(root);
    const preview = storageBucket();
    assert.equal(await bounded(pruneBuildCaches(root, CUTOFF, undefined, false, preview), "locked target preview"), true);
    noRemoval(preview);
    assert.equal(preview.protected, 1);
    assert.deepEqual(await snapshot(root), before);
    const applied = storageBucket();
    assert.equal(await bounded(pruneBuildCaches(root, CUTOFF, undefined, true, applied), "locked target eviction"), true);
    noRemoval(applied);
    assert.equal(applied.protected, 1);
    assert.equal(applied.skipped, 0);
    assert.equal(await readFile(join(entry.products, "artifact"), "utf8"), "cached product");
    assert.equal(await readFile(join(entry.data, "build.db"), "utf8"), "cached intermediates");
  } finally { if (child.connected) child.send("release"); }
  assert.deepEqual(await bounded(closed, "released child closure"), [0, null], stderr);
  const seen = new Set();
  await reclaim(root, await storageBytes(entry.products, undefined, seen) + await storageBytes(entry.data, undefined, seen));
  await missing(entry.products);
  await missing(entry.data);
});

test("cache measurement does not block a build and eviction revalidates the newly reused target", { timeout: 8_000 }, async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  const inspected = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = fs.promises.lstat;
  let held = false;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === join(entry.products, "artifact") && !held) {
      held = true;
      inspected.resolve();
      await release.promise;
    }
    return info;
  });
  const report = storageBucket();
  const sweeping = pruneBuildCaches(root, CUTOFF, undefined, true, report);
  let building;
  try {
    await bounded(Promise.race([inspected.promise, sweeping.then(() => assert.fail("cache was never measured"))]), "cache measurement");
    building = withBuildCache(entry.directory, undefined, async products => {
      await writeFile(join(products, "artifact"), "newly built product", { mode: 0o600 });
    });
    await bounded(building, "build during cache measurement");
  } finally {
    release.resolve();
    await Promise.allSettled([sweeping, building]);
  }
  await sweeping;
  noRemoval(report);
  assert.equal(report.protected, 1);
  assert.equal(await readFile(join(entry.products, "artifact"), "utf8"), "newly built product");
  assert.equal(await readFile(join(entry.data, "build.db"), "utf8"), "cached intermediates");
});

test("cancellable eviction retains allocated-byte accounting and never follows links to saved Apps", async t => {
  const { root } = await fixture(t);
  const entry = await cache(root);
  const saved = join(root, ".xcodebug-products-app001");
  await mkdir(saved, { mode: 0o700 });
  await writeFile(join(saved, "artifact"), "saved App", { mode: 0o600 });
  const sparse = join(entry.products, "sparse");
  await writeFile(sparse, "", { mode: 0o600 });
  await truncate(sparse, 1024 ** 2);
  await link(join(entry.products, "artifact"), join(entry.data, "alias"));
  const external = join(entry.data, "saved-App");
  await symlink(saved, external);
  await age(entry.products);
  const diskBytes = info => Number.isSafeInteger(info.blocks) && info.blocks >= 0 ? info.blocks * 512 : info.size;
  const sparseInfo = await lstat(sparse);
  assert.ok(diskBytes(sparseInfo) < sparseInfo.size, "the tiny fixture stays sparse");
  const unique = [entry.products, entry.data, join(entry.products, "artifact"), join(entry.data, "build.db"), sparse, external];
  const expected = (await Promise.all(unique.map(path => lstat(path)))).reduce((bytes, info) => bytes + diskBytes(info), 0);
  const before = await snapshot(root);
  const preview = storageBucket();
  assert.equal(await pruneBuildCaches(root, CUTOFF, undefined, false, preview), true);
  assert.equal(preview.bytes, expected);
  assert.equal(preview.eligibleBytes, expected);
  assert.equal(preview.removedBytes, 0);
  assert.deepEqual(await snapshot(root), before);

  const applied = storageBucket();
  assert.equal(await pruneBuildCaches(root, CUTOFF, new AbortController().signal, true, applied), true);
  assert.equal(applied.removed, 1);
  assert.equal(applied.removedBytes, expected);
  assert.equal(applied.skipped, 0);
  await missing(entry.products);
  await missing(entry.data);
  assert.equal(await readFile(join(saved, "artifact"), "utf8"), "saved App");
});
