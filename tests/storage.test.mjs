import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { manageStorage } from "../archive.ts";
import { readBuildReceipt, storageBytes, withBuildCache, withStorageLock, writeBuildReceipt } from "../build-cache.ts";
import { Capture } from "../capture.ts";
import { exportDiagnostics } from "../diagnostic-export.ts";
import xcodebug from "../index.ts";
import { RunHistory, retainedRuns, runHistoryResult, savedBuildRuns } from "../history.ts";
import { mockPlatform, platformPreload } from "./platform-host.mjs";

const DAY = 86_400_000;
const GIB = 1024 ** 3;
const NOW = Date.UTC(2026, 11, 24);
const OLD = NOW - 31 * DAY;
const DEAD_PID = 2_147_483_647;
const STAMP = ".xcodebug-storage-sweep";
const archiveURL = new URL("../archive.ts", import.meta.url).href;
const xcodeURL = new URL("../xcode.ts", import.meta.url).href;

async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Fixture timed out: ${label}`)), 3_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-storage-test-")));
  const root = join(temp, "storage");
  await mkdir(root, { mode: 0o700 });
  const clock = { now: NOW };
  const cleanup = [];
  const kill = process.kill;
  t.mock.method(Date, "now", () => clock.now);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === DEAD_PID && signal === 0) throw Object.assign(new Error("absent fixture owner"), { code: "ESRCH" });
    return kill.call(process, pid, signal);
  });
  t.after(async () => {
    await Promise.allSettled(cleanup.map(close => close()));
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(temp, { recursive: true, force: true });
  });
  return { temp, root, clock, cleanup };
}

function mockFilesystem(t, method, implementation) {
  t.mock.method(fs.promises, method, implementation);
  syncBuiltinESMExports();
}

async function age(path, at = OLD) { await utimes(path, at / 1_000, at / 1_000); }

async function ageTree(path, at = OLD) {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) for (const name of await readdir(path)) await ageTree(join(path, name), at);
  await age(path, at);
}

async function log(root, name, at = OLD) {
  const path = join(root, name);
  await writeFile(path, `evidence: ${name}\n`, { mode: 0o600 });
  await age(path, at);
  return path;
}

async function product(root, suffix, { at = NOW - 2 * DAY, owner = {} } = {}) {
  const path = join(root, `.xcodebug-products-${suffix}`);
  await mkdir(join(path, "Probe.app"), { recursive: true, mode: 0o700 });
  await writeFile(join(path, "owner.json"), JSON.stringify({
    kind: "xcodebug.build-products", version: 1, pid: DEAD_PID, createdAt: at, ...owner,
  }), { mode: 0o600 });
  await writeFile(join(path, "Probe.app", "artifact"), "saved app", { mode: 0o600 });
  await ageTree(path, at);
  return path;
}

async function cache(root, key, at = OLD) {
  const path = join(root, ".xcodebug-build-cache", key.repeat(64));
  await withBuildCache(path, undefined, async products => {
    await mkdir(join(path, "DerivedData"), { mode: 0o700 });
    await writeFile(join(products, "artifact"), "cached product", { mode: 0o600 });
    await writeFile(join(path, "DerivedData", "build.db"), "cached intermediates", { mode: 0o600 });
  });
  await ageTree(join(path, "Products"), at);
  await ageTree(join(path, "DerivedData"), at);
  return path;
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

async function missing(path) { await assert.rejects(lstat(path), { code: "ENOENT" }); }
const diskBytes = info => Number.isSafeInteger(info.blocks) && info.blocks >= 0 ? info.blocks * 512 : info.size;

function recordedCapture(root, history, patch = {}, build) {
  const capture = new Capture({ mode: "console", deviceId: "fixture", deviceLabel: "Fixture", bundleId: "test.storage",
    logDir: root, command: process.execPath, args: ["-e", ""] });
  history.begin(capture, root, { projectRoot: root, build });
  history.update(capture, patch);
  return capture;
}

function allocatedCaches(t, root, entries) {
  const costs = new Map(entries.map(([path, bytes]) => [join(path, "Products", "artifact"), bytes]));
  const original = fs.promises.lstat;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (typeof path === "string" && path.startsWith(join(root, ".xcodebug-build-cache"))) {
      // Only these tiny fixtures simulate pressure; no GiB of real disk is allocated.
      info.blocks = costs.get(path) === undefined ? 0 : costs.get(path) / 512;
    }
    return info;
  });
  return original;
}

test("default cleanup previews all byte counters without writes, then counts actual removals", async t => {
  const { root } = await fixture(t);
  const oldLog = await log(root, "console-expired.log");
  const oldProduct = await product(root, "abc001");
  const oldCache = await cache(root, "a");
  const bytes = {
    logs: await storageBytes(oldLog), products: await storageBytes(oldProduct),
    cache: await storageBytes(join(oldCache, "Products")) + await storageBytes(join(oldCache, "DerivedData")),
  };
  const before = await snapshot(root);
  const preview = await manageStorage(root);
  assert.equal(preview.root, root);
  assert.equal(preview.apply, false);
  assert.equal(preview.busy, false);
  for (const scope of ["logs", "products", "cache"]) {
    assert.deepEqual(preview[scope], { bytes: bytes[scope], eligibleBytes: bytes[scope], removedBytes: 0,
      eligible: 1, removed: 0, protected: 0, skipped: 0 });
  }
  assert.deepEqual(await snapshot(root), before);
  const applied = await manageStorage(root, { apply: true });
  assert.equal(applied.apply, true);
  assert.equal(applied.busy, false);
  for (const scope of ["logs", "products", "cache"]) {
    assert.equal(applied[scope].eligibleBytes, preview[scope].eligibleBytes);
    assert.equal(applied[scope].removedBytes, bytes[scope]);
    assert.equal(applied[scope].removed, 1);
    assert.equal(applied[scope].skipped, 0);
  }
  await missing(oldLog);
  await missing(oldProduct);
  for (const payload of ["Products", "DerivedData"]) await missing(join(oldCache, payload));
  assert.ok((await lstat(oldCache)).isDirectory(), "the persistent cache lock inode is retained");
  await missing(join(root, STAMP));
});

test("default log retention distinguishes 14-day build/pod logs from 30-day capture/crash logs", async t => {
  const { root } = await fixture(t);
  const expired = [
    await log(root, "build-expired.log", NOW - 15 * DAY),
    await log(root, "pod-install-expired.log", NOW - 15 * DAY),
    await log(root, "console-expired.log"),
  ];
  const kept = [
    await log(root, "build-recent.log", NOW - 13 * DAY),
    await log(root, "pod-install-recent.log", NOW - 13 * DAY),
    await log(root, "console-within-month.log", NOW - 20 * DAY),
    await log(root, "crash-within-month.ips", NOW - 29 * DAY),
  ];
  const report = await manageStorage(root, { scope: "logs" });
  assert.equal(report.logs.eligible, expired.length);
  assert.equal(report.logs.protected, kept.length);
  assert.equal((await manageStorage(root, { scope: "logs", apply: true })).logs.removed, expired.length);
  for (const path of expired) await missing(path);
  for (const path of kept) assert.match(await readFile(path, "utf8"), /evidence/);
});

test("preview of a missing or empty root creates no directory, stamp or portable lock", async t => {
  const { temp, root } = await fixture(t);
  const absent = join(temp, "absent-storage");
  assert.equal((await manageStorage(absent)).logs.bytes, 0);
  await missing(absent);
  const before = await snapshot(root);
  assert.equal((await manageStorage(root)).logs.eligible, 0);
  assert.deepEqual(await snapshot(root), before);
});

test("Windows log cleanup uses its portable lock without creating one during preview", async t => {
  const { root } = await fixture(t);
  t.mock.method(os, "type", () => "Windows_NT");
  syncBuiltinESMExports();
  const expired = await log(root, "console-windows.log");
  const before = await snapshot(root);
  assert.equal((await manageStorage(root, { scope: "logs" })).logs.eligible, 1);
  assert.deepEqual(await snapshot(root), before);
  assert.equal((await manageStorage(root, { scope: "logs", apply: true })).logs.removed, 1);
  await missing(expired);
});

test("product preview does not mark fresh, foreign, live or unexpected-content roots eligible", async t => {
  const { root } = await fixture(t);
  const expired = await product(root, "abc002");
  const kept = [
    await product(root, "abc003", { at: NOW - DAY + 1 }),
    await product(root, "abc004", { owner: { kind: "another-tool" } }),
    await product(root, "abc005", { owner: { pid: process.pid } }),
    await product(root, "abc006"),
  ];
  await writeFile(join(kept.at(-1), "user.txt"), "not owned by xcodebug");
  await ageTree(kept.at(-1), NOW - 2 * DAY);
  const unrelated = await log(root, "console-not-in-scope.log");
  const before = await snapshot(root);
  const preview = await manageStorage(root, { scope: "products" });
  assert.equal(preview.products.eligible, 1);
  assert.equal(preview.products.eligibleBytes, await storageBytes(expired));
  assert.equal(preview.logs.bytes, 0);
  assert.equal(preview.cache.bytes, 0);
  assert.deepEqual(await snapshot(root), before);
  const applied = await manageStorage(root, { scope: "products", apply: true });
  assert.equal(applied.products.removed, 1);
  await missing(expired);
  for (const path of kept) assert.equal(await readFile(join(path, "Probe.app", "artifact"), "utf8"), "saved app");
  assert.match(await readFile(unrelated, "utf8"), /evidence/);
});

test("direct, cached and uncached retained-history builds preserve owned apps/logs and invalidation tombstones", async t => {
  const { root } = await fixture(t);
  const direct = await product(root, "abc007");
  const historical = await product(root, "abc008");
  const uncached = await product(root, "abc020");
  const unreferenced = await product(root, "abc009");
  const directLog = await log(root, "build-direct.log");
  const historyLog = await log(root, "build-history.log");
  const uncachedLog = await log(root, "build-uncached.log");
  await writeBuildReceipt(root, "direct", { fingerprint: "source", product: "signature", appPath: join(direct, "Probe.app"),
    logFile: directLog }, "fixture-toolchain");
  await writeBuildReceipt(root, "invalidated");
  const tombstone = join(root, `.xcodebug-build-${createHash("sha256").update("invalidated").digest("hex")}.json`);
  await age(tombstone);
  const tombstoneBefore = await readFile(tombstone, "utf8");
  const history = new RunHistory(30 * DAY);
  recordedCapture(root, history, { state: "ended" }, { source: "built", product: "old-signature", fingerprint: "old-source",
    appPath: join(historical, "Probe.app"), logFile: historyLog, scheme: "Probe" });
  const uncachedRun = recordedCapture(root, history, { state: "ended" }, { source: "built",
    appPath: join(uncached, "Probe.app"), logFile: uncachedLog, scheme: "Probe" });
  assert.equal(retainedRuns(root).length, 2);
  assert.ok(!savedBuildRuns(root).some(run => run.captureId === uncachedRun.id), "retention cannot authorize uncached build recovery");
  const preview = await manageStorage(root);
  assert.equal(preview.products.eligible, 1);
  assert.equal(preview.products.protected, 3);
  assert.equal(preview.logs.eligible, 0);
  const applied = await manageStorage(root, { apply: true });
  assert.equal(applied.products.removed, 1);
  await missing(unreferenced);
  for (const path of [direct, historical, uncached]) assert.equal(await readFile(join(path, "Probe.app", "artifact"), "utf8"), "saved app");
  for (const path of [directLog, historyLog, uncachedLog]) assert.match(await readFile(path, "utf8"), /evidence/);
  assert.equal(await readFile(tombstone, "utf8"), tombstoneBefore);
  assert.ok(!(await readBuildReceipt(root, "invalidated")).build, "cleanup cannot turn invalidation into an absent receipt");
  assert.equal((await readBuildReceipt(root, "direct")).build.appPath, join(direct, "Probe.app"));
});

test("aliased build logs remain protected by receipts and uncached history across storage spellings", async t => {
  const { root, temp } = await fixture(t);
  const alias = join(temp, "alias");
  await symlink(temp, alias);
  const aliasRoot = join(alias, "storage");
  const saved = await product(root, "abc023");
  const directLog = await log(aliasRoot, "build-aliased.log");
  const historyLog = await log(aliasRoot, "build-history.log");
  const appPath = join(saved, "Probe.app");
  await writeBuildReceipt(aliasRoot, "aliased", { fingerprint: "source", product: "signature", appPath, logFile: directLog }, "toolchain");
  recordedCapture(aliasRoot, new RunHistory(30 * DAY), { state: "ended" }, { source: "built", appPath, logFile: historyLog });
  const unrelated = await log(root, "build-unused.log");
  for (const directory of [aliasRoot, root]) assert.equal((await manageStorage(directory)).logs.eligible, 1);
  assert.equal((await manageStorage(root, { apply: true })).logs.removed, 1);
  await missing(unrelated);
  for (const path of [directLog, historyLog]) assert.match(await readFile(path, "utf8"), /evidence/);
});

for (const redirect of [false, true]) {
  test(`stale absolute aliases preserve owned build logs, redirected=${redirect}`, async t => {
    const { root, temp } = await fixture(t);
    const alias = join(temp, "alias"), external = join(temp, "external");
    await mkdir(external);
    await symlink(root, alias);
    const history = new RunHistory(30 * DAY);
    const direct = "build-Probe-2026-11-01_12-30-00-000-abc031.log";
    const saved = "build-Probe-2026-11-01_12-31-00-000-abc032.log";
    await writeBuildReceipt(root, "direct", { appPath: join(await product(root, "abc031"), "Probe.app"),
      fingerprint: "source", product: "signature", logFile: await log(alias, direct) }, "toolchain");
    const run = recordedCapture(root, history, { state: "ended" }, { source: "built",
      appPath: join(await product(root, "abc032"), "Probe.app"), logFile: await log(alias, saved) });
    await rm(alias);
    await writeFile(join(external, saved), "unrelated data");
    if (redirect) await symlink(external, alias);
    const unused = await log(root, "build-unrelated-abc033.log");
    assert.equal((await manageStorage(root, { scope: "logs" })).logs.eligible, 1);
    assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 1);
    await missing(unused);
    assert.equal(await readFile(join(root, direct), "utf8"), `evidence: ${direct}\n`);
    await assertArchivedBuild(root, run.id, saved);
    assert.equal(await readFile(join(external, saved), "utf8"), "unrelated data");
  });
}

test("export pins the build log and destination before a parent alias switches", async t => {
  const { root, temp } = await fixture(t);
  const alias = join(temp, "agent"), other = join(temp, "other"), foreign = join(other, "storage");
  await mkdir(foreign, { recursive: true, mode: 0o700 });
  await symlink(temp, alias);
  const viaAlias = join(alias, "storage");
  const name = "build-Probe-2026-11-01_12-31-00-000-abc034.log";
  const run = recordedCapture(root, new RunHistory(30 * DAY), { state: "ended" }, { source: "built",
    appPath: join(await product(root, "abc034"), "Probe.app"), logFile: await log(viaAlias, name) });
  await writeFile(join(foreign, name), "foreign evidence");
  const makeTemp = fs.promises.mkdtemp;
  mockFilesystem(t, "mkdtemp", async (prefix, ...args) => {
    if (prefix.endsWith("/diagnostics-")) {
      await rm(alias);
      await symlink(other, alias);
    }
    return makeTemp(prefix, ...args);
  });
  const saved = runHistoryResult(viaAlias, { captureId: run.id }).runs[0];
  const archive = await exportDiagnostics(viaAlias, run.id, true);
  assert.equal(await realpath(viaAlias), foreign);
  assert.equal(dirname(dirname(archive.artifactPath)), root);
  assert.equal(saved.build.logFile, join(root, name));
  const build = archive.files.find(file => file.startsWith("build-"));
  assert.ok(build, JSON.stringify(archive.omitted));
  assert.equal(execFileSync("tar", ["-xOf", archive.artifactPath, build], { encoding: "utf8" }), `evidence: ${name}\n`);
  assert.deepEqual(await readdir(foreign), [name]);
});

test("export refuses a replaced storage directory before reading unindexed build evidence", async t => {
  const { temp, root } = await fixture(t);
  const name = "build-Probe-2026-11-01_12-31-00-000-abc035.log";
  const run = recordedCapture(root, new RunHistory(30 * DAY), { state: "ended" }, { source: "built",
    appPath: join(await product(root, "abc035"), "Probe.app"), logFile: await log(root, name) });
  const open = fs.promises.open;
  mockFilesystem(t, "open", async (path, ...args) => {
    if (path === join(root, name)) {
      await fs.promises.rename(root, join(temp, "original"));
      await mkdir(root, { mode: 0o700 });
      await writeFile(path, "foreign evidence");
    }
    return open(path, ...args);
  });
  await assert.rejects(exportDiagnostics(root, run.id, true), /Storage directory changed/);
  assert.deepEqual(await readdir(root), [name]);
  assert.equal(await readFile(join(root, name), "utf8"), "foreign evidence");
});

async function assertArchivedBuild(root, captureId, name) {
  const expected = join(root, name);
  assert.equal(runHistoryResult(root, { captureId }).runs[0].build.logFile, expected);
  const archive = await exportDiagnostics(root, captureId, true);
  const build = archive.files.find(file => file.startsWith("build-"));
  assert.ok(build, JSON.stringify(archive.omitted));
  const text = execFileSync("tar", ["-xOf", archive.artifactPath, build], { encoding: "utf8" });
  assert.equal(text, `evidence: ${name}\n`);
}

test("retained pre-isolation builds protect relative logs resolved from their original cwd", async t => {
  const { root, temp } = await fixture(t);
  const alias = join(temp, "alias");
  await symlink(temp, alias);
  const kept = await log(root, "build-Probe-2026-12-05_12-30-00-000.log", NOW - 19 * DAY);
  const aliased = await log(join(alias, "storage"), "build-Probe-2026-12-05_12-31-00-000.log", NOW - 19 * DAY);
  const history = new RunHistory(30 * DAY);
  for (const file of [kept, aliased]) {
    recordedCapture(root, history, { state: "ended" }, { source: "built", appPath: join(temp, "DerivedData", "Probe.app"),
      logFile: relative(process.cwd(), file) });
  }
  for (const automatic of [true, false]) {
    const unused = await log(root, "build-Probe-2026-12-05_12-32-00-000.log", NOW - 19 * DAY);
    assert.equal((await manageStorage(root, { scope: "logs" })).logs.eligible, 1);
    assert.equal((await manageStorage(root, { apply: true, automatic })).logs.removed, 1);
    await missing(unused);
    for (const file of [kept, aliased]) assert.match(await readFile(file, "utf8"), /evidence/);
  }
});

test("legacy relative build logs survive cleanup from another cwd only for owned products", async t => {
  const { root, temp } = await fixture(t);
  const appPath = join(await product(root, "abc024"), "Probe.app");
  const historyApp = join(await product(root, "abc025"), "Probe.app");
  const direct = await log(root, "build-Probe-2026-11-01_12-30-00-000-abc024.log");
  const saved = await log(root, "build-Probe-2026-11-01_12-31-00-000-abc025.log");
  const unrelated = await log(root, "build-external-abc024.log");
  const wrongProduct = await log(root, "build-Probe-2026-11-01_12-32-00-000-abc026.log");
  const previousCwd = join(temp, "project");
  await mkdir(previousCwd);
  const outside = await log(temp, "build-Probe-2026-11-01_12-32-00-000-abc026.log");
  await writeBuildReceipt(root, "legacy", { appPath, product: "signature", fingerprint: "source",
    logFile: relative(previousCwd, direct) }, "toolchain");
  const history = new RunHistory(30 * DAY);
  const retained = recordedCapture(root, history, { state: "ended" }, { source: "built", appPath: historyApp, logFile: relative(previousCwd, saved) });
  recordedCapture(root, history, { state: "ended" }, { source: "built", appPath: join(temp, "External.app"),
    logFile: relative(previousCwd, unrelated) });
  recordedCapture(root, history, { state: "ended" }, { source: "built", appPath, logFile: relative(previousCwd, outside) });
  assert.equal((await manageStorage(root, { scope: "logs" })).logs.eligible, 2);
  assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 2);
  await missing(unrelated);
  await missing(wrongProduct);
  for (const path of [direct, saved, outside]) assert.match(await readFile(path, "utf8"), /evidence/);
  await assertArchivedBuild(root, retained.id, relative(root, saved));
});

test("prebuilt and unowned history references leave outside data untouched without protecting unrelated storage", async t => {
  const { temp, root } = await fixture(t);
  const history = new RunHistory(30 * DAY);
  const outside = join(temp, "user-builds");
  await mkdir(outside, { mode: 0o700 });
  const externalApps = [];
  for (const source of ["prebuilt", "built"]) {
    const appPath = join(outside, `${source}.app`);
    await mkdir(appPath, { mode: 0o700 });
    await writeFile(join(appPath, "artifact"), "user app", { mode: 0o600 });
    const logFile = await log(outside, `build-${source}.log`);
    recordedCapture(root, history, { state: "ended" }, { source, appPath, logFile });
    externalApps.push(appPath);
  }
  const expired = [await product(root, "abc021"), await product(root, "abc022"),
    await log(root, "build-prebuilt.log"), await log(root, "build-built.log")];
  const before = await snapshot(outside);
  const preview = await manageStorage(root);
  assert.equal(preview.products.eligible, 2);
  assert.equal(preview.logs.eligible, 2);
  const applied = await manageStorage(root, { apply: true });
  assert.equal(applied.products.removed, 2);
  assert.equal(applied.logs.removed, 2);
  for (const path of expired) await missing(path);
  assert.deepEqual(await snapshot(outside), before);
  for (const app of externalApps) assert.equal(await readFile(join(app, "artifact"), "utf8"), "user app");
});

for (const scope of [undefined, "logs"]) {
  test(`${scope ?? "all"} cleanup previews and applies history-only age/count/sidecar removals with identical counters`, async t => {
    const { root } = await fixture(t);
    const history = new RunHistory(30 * DAY);
    const command = { label: "node", sha256: "completed-fixture-command", startedAt: NOW - DAY, endedAt: NOW, exitCode: 0, verdict: "passed" };
    const capture = recordedCapture(root, history, { state: "ended", command });
    const runs = join(root, "runs"), original = join(runs, `${capture.id}.json`);
    const template = JSON.parse(await readFile(original, "utf8"));
    template.startedAt = NOW - 1_000;
    await writeFile(original, JSON.stringify(template));
    const records = [];
    for (let index = 0; index < 101; index++) {
      const id = `console-${(index + 1).toString(36)}-${(index + 1).toString(16).padStart(8, "0")}`;
      const path = join(runs, `${id}.json`);
      await writeFile(path, JSON.stringify({ ...template, captureId: id, primaryCaptureId: id, startedAt: NOW - index,
        logFile: join(root, `${id}.log`) }), { mode: 0o600 });
      await age(path, NOW);
      records.push(path);
    }
    const originalSidecars = ["evidence", "verdict"].map(kind => join(runs, `${capture.id}.${kind}.json`));
    const countSidecars = [];
    for (const [index, kind] of ["evidence", "verdict"].entries()) {
      const path = records.at(-1).replace(/\.json$/, `.${kind}.json`);
      await writeFile(path, await readFile(originalSidecars[index]), { mode: 0o600 });
      countSidecars.push(path);
    }
    const orphans = ["console-orphan-00000001.evidence.json", "console-orphan-00000001.verdict.json",
      ".console-orphan-00000001.00000000-0000-0000-0000-000000000000.tmp"].map(name => join(runs, name));
    for (const path of orphans) await writeFile(path, "{}", { mode: 0o600 });
    const freshOrphan = join(runs, "console-recent-00000002.evidence.json");
    await writeFile(freshOrphan, "{}", { mode: 0o600 });
    await age(freshOrphan, NOW);
    const stale = [original, ...originalSidecars, ...countSidecars, ...orphans];
    for (const path of stale) await age(path);
    const removed = [...stale, records.at(-1)];
    const historyBefore = await snapshot(runs);
    for (const excluded of ["products", "cache"]) {
      const preview = await manageStorage(root, { scope: excluded });
      assert.equal(preview.logs.bytes, 0);
      assert.equal(preview.logs.eligible, 0);
      assert.equal((await manageStorage(root, { scope: excluded, apply: true })).logs.removed, 0);
      assert.deepEqual(await snapshot(runs), historyBefore);
    }
    const expectedBytes = (await Promise.all((await readdir(runs)).map(name => storageBytes(join(runs, name))))).reduce((a, b) => a + b, 0);
    const eligibleBytes = (await Promise.all(removed.map(path => storageBytes(path)))).reduce((a, b) => a + b, 0);
    const before = await snapshot(root);
    const preview = await manageStorage(root, { scope });
    const otherPreview = await manageStorage(root, { scope: scope === "logs" ? undefined : "logs" });
    assert.deepEqual(preview.logs, { bytes: expectedBytes, eligibleBytes, removedBytes: 0, eligible: removed.length,
      removed: 0, protected: 101, skipped: 0 });
    assert.deepEqual(preview.logs, otherPreview.logs);
    assert.equal(preview.products.bytes, 0);
    assert.equal(preview.cache.bytes, 0);
    assert.deepEqual(await snapshot(root), before);
    const applied = await manageStorage(root, { scope, apply: true });
    assert.deepEqual(applied.logs, { ...preview.logs, removed: removed.length, removedBytes: eligibleBytes });
    for (const path of removed) await missing(path);
    for (const path of [...records.slice(0, -1), freshOrphan]) assert.ok((await lstat(path)).isFile());
    const retained = runHistoryResult(root, { limit: 100 }).runs;
    assert.equal(retained.length, 100);
    assert.ok(!retained.some(run => run.captureId === capture.id));
  });
}

test("failed history deletion is reported in logs and preserves dependent evidence and the maintenance gate", async t => {
  const { root } = await fixture(t);
  const history = new RunHistory(30 * DAY);
  const capture = recordedCapture(root, history, { state: "ended", command: { label: "node", sha256: "fixture-command",
    startedAt: NOW - DAY, endedAt: NOW, exitCode: 0, verdict: "passed" } });
  const runs = join(root, "runs"), record = join(runs, `${capture.id}.json`);
  const paths = (await readdir(runs)).map(name => join(runs, name));
  for (const path of paths) await age(path);
  const before = await snapshot(runs);
  const original = fs.unlinkSync;
  let denied = true;
  t.mock.method(fs, "unlinkSync", path => {
    if (path === record && denied) throw Object.assign(new Error("held fixture history"), { code: "EACCES" });
    return original(path);
  });
  syncBuiltinESMExports();
  const report = await manageStorage(root, { apply: true, automatic: true });
  assert.equal(report.logs.removed, 0);
  assert.equal(report.logs.removedBytes, 0);
  assert.equal(report.logs.skipped, 1);
  assert.equal(report.logs.protected, paths.length - 1);
  assert.deepEqual(await snapshot(runs), before);
  await missing(join(root, STAMP));
  denied = false;
  const retry = await manageStorage(root, { scope: "logs", apply: true });
  assert.equal(retry.logs.removed, paths.length);
  assert.equal(retry.logs.skipped, 0);
  for (const path of paths) await missing(path);
  await missing(join(root, STAMP));
});

test("an active base log protects every old rotation, not just paths named by the caller", async t => {
  const { root } = await fixture(t);
  const base = await log(root, "syslog-quiet.log");
  const rotations = [await log(root, "syslog-quiet.log.1"), await log(root, "syslog-quiet.log.2")];
  const expired = await log(root, "syslog-unrelated.log");
  const preview = await manageStorage(root, { scope: "logs", protectedLogs: new Set([base]) });
  assert.equal(preview.logs.eligible, 1);
  assert.equal(preview.logs.protected, 3);
  const applied = await manageStorage(root, { scope: "logs", apply: true, protectedLogs: new Set([base]) });
  assert.equal(applied.logs.removed, 1);
  await missing(expired);
  for (const path of [base, ...rotations]) assert.match(await readFile(path, "utf8"), /evidence/);
});

test("persisted live captures, unfinished commands and late crash collection retain old evidence until settled", async t => {
  const { root } = await fixture(t);
  const history = new RunHistory(30 * DAY);
  const live = recordedCapture(root, history, { state: "running" });
  const command = { label: "node", sha256: "fixture-command", startedAt: NOW - DAY };
  const driving = recordedCapture(root, history, { state: "ended", command });
  const crashing = recordedCapture(root, history, { state: "ended", crashStatus: "pending" });
  const crash = await log(root, "crash-late.ips");
  crashing.crashReport = crash;
  history.update(crashing);
  const protectedPaths = [crash];
  for (const capture of [live, driving, crashing]) {
    protectedPaths.push(await log(root, relative(root, capture.logFile)), await log(root, `${relative(root, capture.logFile)}.1`));
  }
  const historyFiles = (await readdir(join(root, "runs"))).map(name => join(root, "runs", name));
  for (const path of historyFiles) await age(path);
  const expired = await log(root, "console-unrelated.log");
  const preview = await manageStorage(root, { scope: "logs" });
  assert.equal(preview.logs.eligible, 1);
  assert.equal(preview.logs.protected, protectedPaths.length + historyFiles.length);
  assert.equal((await manageStorage(root, { scope: "logs", apply: true })).logs.removed, 1);
  await missing(expired);
  for (const path of protectedPaths) assert.match(await readFile(path, "utf8"), /evidence/);
  history.update(live, { state: "ended" });
  history.update(driving, { command: { ...command, endedAt: NOW, exitCode: 0 } });
  history.update(crashing, { crashStatus: "found" });
  const settled = await manageStorage(root, { scope: "logs", apply: true });
  assert.equal(settled.logs.removed, protectedPaths.length);
  for (const path of protectedPaths) await missing(path);
});

test("dead hosts release abandoned command and pending crash evidence after retention", async t => {
  const { root } = await fixture(t);
  const history = new RunHistory(30 * DAY);
  const command = { label: "node", sha256: "abandoned", startedAt: OLD };
  const expired = [];
  for (const patch of [{ state: "running", command }, { state: "ended", command }, { state: "ended", crashStatus: "pending" }]) {
    const capture = recordedCapture(root, history, patch);
    const record = join(root, "runs", `${capture.id}.json`);
    const run = JSON.parse(await readFile(record, "utf8"));
    await writeFile(record, JSON.stringify({ ...run, ownerPid: DEAD_PID, ownerStartTime: undefined }));
    expired.push(record, join(root, "runs", `${capture.id}.evidence.json`), await log(root, relative(root, capture.logFile)));
  }
  for (const path of expired) await age(path);
  const interrupted = runHistoryResult(root, {});
  assert.equal(interrupted.runs.filter(run => run.state === "interrupted").length, 3);
  assert.doesNotMatch(interrupted.text, /outcome pending/);
  const preview = await manageStorage(root, { scope: "logs" });
  assert.equal(preview.logs.eligible, expired.length);
  assert.equal((await manageStorage(root, { scope: "logs", apply: true })).logs.removed, expired.length);
  for (const path of expired) await missing(path);
});

test("malformed build references fail closed before deleting old products or logs", async t => {
  const { root } = await fixture(t);
  await product(root, "abc010");
  await log(root, "build-keep.log");
  await writeFile(join(root, `.xcodebug-build-${"a".repeat(64)}.json`), "{", { mode: 0o600 });
  const before = await snapshot(root);
  await assert.rejects(manageStorage(root, { apply: true }));
  assert.deepEqual(await snapshot(root), before);
});

test("cleanup rejects a symlink root and never follows log, product or cache links outside it", async t => {
  const { temp, root } = await fixture(t);
  const outside = join(temp, "external-derived-data");
  await mkdir(outside, { mode: 0o700 });
  const externalLog = await log(outside, "build-external.log");
  await product(outside, "abc011");
  const rootLink = join(temp, "linked-storage");
  await symlink(outside, rootLink);
  const before = await snapshot(outside);
  for (const apply of [false, true]) await assert.rejects(manageStorage(rootLink, { apply }), /private xcodebug directory/);
  await symlink(externalLog, join(root, "build-linked.log"));
  await symlink(join(outside, ".xcodebug-products-abc011"), join(root, ".xcodebug-products-abc012"));
  const cached = await cache(root, "b");
  await rm(join(cached, "DerivedData"), { recursive: true });
  await symlink(outside, join(cached, "DerivedData"));
  const preview = await manageStorage(root);
  assert.equal(preview.logs.eligible, 0);
  assert.equal(preview.products.eligible, 0);
  assert.equal(preview.cache.eligible, 0);
  await manageStorage(root, { apply: true });
  assert.deepEqual(await snapshot(outside), before);
  for (const path of [rootLink, join(root, "build-linked.log"), join(root, ".xcodebug-products-abc012"), join(cached, "DerivedData")]) {
    assert.ok((await lstat(path)).isSymbolicLink());
  }
});

test("storage cost uses sparse allocation, counts hard links once and does not measure symlink targets", async t => {
  const { temp, root } = await fixture(t);
  const sparse = join(root, "sparse");
  await writeFile(sparse, "", { mode: 0o600 });
  await truncate(sparse, 64 * 1024 ** 2);
  const sparseInfo = await lstat(sparse);
  assert.ok(diskBytes(sparseInfo) < sparseInfo.size, "the fixture remains sparse");
  assert.equal(await storageBytes(sparse), diskBytes(sparseInfo));
  const allocated = join(root, "allocated");
  await writeFile(allocated, Buffer.alloc(4096, 1), { mode: 0o600 });
  await link(allocated, join(root, "same-inode"));
  const external = join(temp, "external");
  await mkdir(external, { mode: 0o700 });
  await writeFile(join(external, "payload"), Buffer.alloc(8192, 2));
  const externalLink = join(root, "external-link");
  await symlink(external, externalLink);
  assert.equal(await storageBytes(externalLink), diskBytes(await lstat(externalLink)));
  assert.equal(await storageBytes(root), diskBytes(await lstat(root)) + diskBytes(sparseInfo)
    + diskBytes(await lstat(allocated)) + diskBytes(await lstat(externalLink)));
});

for (const [label, recentGiB, removed] of [["reaches the 16 GiB target oldest-first", 4, 1], ["preserves a recent over-budget entry for 72 hours", 21, 2]]) {
  test(`allocated cache pressure ${label}`, async t => {
    const { root } = await fixture(t);
    const oldest = await cache(root, "c", NOW - 5 * DAY);
    const newer = await cache(root, "d", NOW - 4 * DAY);
    const recent = await cache(root, "e", NOW - 2 * DAY);
    allocatedCaches(t, root, [[oldest, 12 * GIB], [newer, 12 * GIB], [recent, recentGiB * GIB]]);
    const before = await snapshot(root);
    const preview = await manageStorage(root, { scope: "cache" });
    assert.equal(preview.cache.bytes, (24 + recentGiB) * GIB);
    assert.equal(preview.cache.eligible, removed);
    assert.equal(preview.cache.eligibleBytes, removed * 12 * GIB);
    assert.equal(preview.cache.removedBytes, 0);
    assert.deepEqual(await snapshot(root), before);
    const applied = await manageStorage(root, { scope: "cache", apply: true });
    assert.equal(applied.cache.removed, removed);
    assert.equal(applied.cache.removedBytes, preview.cache.eligibleBytes);
    await missing(join(oldest, "Products"));
    if (removed === 2) await missing(join(newer, "Products"));
    else assert.equal(await readFile(join(newer, "Products", "artifact"), "utf8"), "cached product");
    assert.equal(await readFile(join(recent, "Products", "artifact"), "utf8"), "cached product");
  });
}

test("overlapping sweeps return busy promptly and apply only one pressure budget", { timeout: 8_000 }, async t => {
  const { root } = await fixture(t);
  const oldest = await cache(root, "f", NOW - 5 * DAY);
  const newer = await cache(root, "0", NOW - 4 * DAY);
  const original = allocatedCaches(t, root, [[oldest, 12 * GIB], [newer, 12 * GIB]]);
  const inspected = Promise.withResolvers();
  const release = Promise.withResolvers();
  let held = false;
  const measured = fs.promises.lstat;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await measured(path, ...args);
    if (path === join(oldest, "Products", "artifact") && !held) {
      held = true;
      inspected.resolve();
      await release.promise;
    }
    return info;
  });
  const first = manageStorage(root, { apply: true });
  try {
    await bounded(Promise.race([inspected.promise, first.then(() => assert.fail("sweep never inspected the cache"))]), "first cache scan");
    const second = await bounded(manageStorage(root, { apply: true }), "overlapping cleanup");
    assert.equal(second.busy, true);
    assert.equal(second.cache.removed, 0);
  } finally { release.resolve(); await first; }
  await assert.rejects(original(join(oldest, "Products")), { code: "ENOENT" });
  assert.equal(await readFile(join(newer, "Products", "artifact"), "utf8"), "cached product");
});

test("capture-log pressure keeps active and under-24-hour logs while evicting older idle logs", async t => {
  const { root } = await fixture(t);
  const oldest = await log(root, "console-oldest.log", NOW - 4 * DAY);
  const newer = await log(root, "console-newer.log", NOW - 2 * DAY);
  const active = await log(root, "syslog-active.log", NOW - 3 * DAY);
  const recent = await log(root, "syslog-recent.log", NOW - DAY + 1);
  const costs = new Map([[oldest, 0.75 * GIB], [newer, 0.75 * GIB], [active, GIB], [recent, 0.75 * GIB]]);
  const original = fs.promises.lstat;
  mockFilesystem(t, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (costs.has(path)) info.blocks = costs.get(path) / 512;
    return info;
  });
  const options = { scope: "logs", protectedLogs: new Set([active]) };
  const preview = await manageStorage(root, options);
  assert.equal(preview.logs.bytes, 3.25 * GIB);
  assert.equal(preview.logs.eligible, 2);
  assert.equal(preview.logs.eligibleBytes, 1.5 * GIB);
  const applied = await manageStorage(root, { ...options, apply: true });
  assert.equal(applied.logs.removedBytes, 1.5 * GIB);
  await missing(oldest);
  await missing(newer);
  for (const path of [active, recent]) assert.match(await readFile(path, "utf8"), /evidence/);
});

test("partial product removal retains ownership proof, reports no complete removal and retries immediately", async t => {
  const { root } = await fixture(t);
  const saved = await product(root, "abc013");
  const remaining = join(saved, "Products");
  await mkdir(remaining, { mode: 0o700 });
  await writeFile(join(remaining, "artifact"), "unfinished payload");
  await ageTree(saved, NOW - 2 * DAY);
  const original = fs.promises.rm;
  let denied = true;
  mockFilesystem(t, "rm", async (path, ...args) => {
    if (path === remaining && denied) throw Object.assign(new Error("held fixture payload"), { code: "EACCES" });
    return original(path, ...args);
  });
  const partial = await manageStorage(root, { apply: true, automatic: true });
  assert.equal(partial.products.removed, 0);
  assert.equal(partial.products.removedBytes, 0);
  assert.equal(partial.products.skipped, 1);
  await missing(join(saved, "Probe.app"));
  assert.equal(JSON.parse(await readFile(join(saved, "owner.json"), "utf8")).kind, "xcodebug.build-products");
  assert.equal(await readFile(join(remaining, "artifact"), "utf8"), "unfinished payload");
  await missing(join(root, STAMP));
  denied = false;
  const expected = await storageBytes(saved);
  const retried = await manageStorage(root, { scope: "products", apply: true });
  assert.equal(retried.products.removed, 1);
  assert.equal(retried.products.removedBytes, expected);
  await missing(saved);
});

test("completed cleanup counts successful log removals, not failed attempts", async t => {
  const { root } = await fixture(t);
  const first = await log(root, "console-first.log");
  const denied = await log(root, "console-denied.log");
  const last = await log(root, "console-last.log");
  const expected = await storageBytes(first) + await storageBytes(last);
  assert.equal((await manageStorage(root, { scope: "logs" })).logs.eligible, 3);
  const original = fs.promises.unlink;
  mockFilesystem(t, "unlink", async (path, ...args) => {
    if (path === denied) throw Object.assign(new Error("held fixture log"), { code: "EACCES" });
    return original(path, ...args);
  });
  const report = await manageStorage(root, { scope: "logs", apply: true });
  assert.equal(report.logs.removed, 2);
  assert.equal(report.logs.removedBytes, expected);
  assert.equal(report.logs.skipped, 1);
  await missing(first);
  await missing(last);
  assert.match(await readFile(denied, "utf8"), /evidence/);
});

test("cancellation after one unlink preserves remaining evidence and does not publish a daily stamp", async t => {
  const { root } = await fixture(t);
  const first = await log(root, "console-first.log", OLD - 1);
  const remaining = await log(root, "console-remaining.log");
  const controller = new AbortController();
  const reason = new Error("cancelled after the first real removal");
  const original = fs.promises.unlink;
  mockFilesystem(t, "unlink", async (path, ...args) => {
    const result = await original(path, ...args);
    if (path === first) controller.abort(reason);
    return result;
  });
  await assert.rejects(manageStorage(root, { apply: true, automatic: true, signal: controller.signal }), error => error === reason);
  await missing(first);
  assert.match(await readFile(remaining, "utf8"), /evidence/);
  await missing(join(root, STAMP));
});

test("automatic maintenance is read-only in preview, persists its daily gate across processes and permits manual cleanup", async t => {
  const { root, clock } = await fixture(t);
  mockFilesystem(t, "statfs", async () => ({ bsize: 4096, bavail: 100 * GIB / 4096 }));
  const expired = await log(root, "console-day-one.log");
  const before = await snapshot(root);
  assert.equal((await manageStorage(root, { automatic: true })).apply, false);
  assert.deepEqual(await snapshot(root), before);
  assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 1);
  await missing(expired);
  const stamp = join(root, STAMP);
  assert.equal((await lstat(stamp)).mode & 0o777, 0o600);
  assert.equal(Math.round((await lstat(stamp)).mtimeMs), NOW);
  assert.equal((await readFile(stamp)).length, 0);
  const next = await log(root, "console-next-day.log");
  const source = `import { manageStorage } from ${JSON.stringify(archiveURL)};
Date.now = () => ${NOW + 60_000};
console.log(JSON.stringify(await manageStorage(${JSON.stringify(root)}, { apply: true, automatic: true })));`;
  const otherSession = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { encoding: "utf8", timeout: 5_000 });
  assert.equal(otherSession.status, 0, otherSession.stderr);
  assert.equal(JSON.parse(otherSession.stdout).logs.removed, 0);
  assert.match(await readFile(next, "utf8"), /evidence/);
  clock.now = NOW + DAY + 1;
  assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 1);
  await missing(next);
  const manual = await log(root, "console-manual.log");
  assert.equal((await manageStorage(root, { apply: true })).logs.removed, 1);
  await missing(manual);
  assert.equal(Math.round((await lstat(stamp)).mtimeMs), clock.now);
});

test("low disk space retries automatic maintenance after an hour, never on every action", async t => {
  const { root, clock } = await fixture(t);
  let available = 100 * GIB;
  mockFilesystem(t, "statfs", async () => ({ bsize: 4096, bavail: available / 4096 }));
  await manageStorage(root, { automatic: true, apply: true });
  const expired = await log(root, "console-low-disk.log");
  available = 9 * GIB;
  clock.now = NOW + 59 * 60_000;
  assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 0);
  assert.match(await readFile(expired, "utf8"), /evidence/);
  clock.now = NOW + 60 * 60_000 + 1;
  assert.equal((await manageStorage(root, { automatic: true, apply: true })).logs.removed, 1);
  await missing(expired);
});

for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`CLI cleanup preserves the ${signal} exit code during a storage scan`, async t => {
    const { temp } = await fixture(t);
    const root = join(temp, "logs", "xcodebug");
    await mkdir(root, { mode: 0o700, recursive: true });
    const evidence = await log(root, "console-interrupted.log");
    const cli = new URL("../cli.ts", import.meta.url);
    const source = `
      import fs from "node:fs";
      import { once } from "node:events";
      import { syncBuiltinESMExports } from "node:module";
      const read = fs.promises.readdir;
      fs.promises.readdir = async (path, ...args) => {
        if (path === ${JSON.stringify(root)}) {
          fs.promises.readdir = read;
          syncBuiltinESMExports();
          // Signal listeners alone do not keep Node's event loop alive.
          const timer = setTimeout(() => { throw new Error("Signal was not delivered"); }, 3000);
          const delivered = once(process, "${signal}");
          process.kill(process.pid, "${signal}");
          await delivered;
          clearTimeout(timer);
        }
        return read(path, ...args);
      };
      syncBuiltinESMExports();
      process.argv = [process.execPath, ${JSON.stringify(cli.pathname)}, "cleanup"${signal === "SIGTERM" ? ', "--apply"' : ""}];
      await import(${JSON.stringify(cli.href)});`;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], {
      env: { ...process.env, XCODEBUG_AGENT_DIR: temp }, cwd: temp, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(result.status, expected, result.stderr);
    assert.match(result.stderr, /cancelled/i);
    assert.match(await readFile(evidence, "utf8"), /evidence/);
  });
}

test("CLI cleanup previews all scopes at its fake default/env roots and applies without any Xcode command", async t => {
  const { temp } = await fixture(t);
  const home = join(temp, "home");
  const bin = join(temp, "bin");
  await mkdir(bin, { mode: 0o700 });
  for (const name of ["xcrun", "xcodebuild"]) await writeFile(join(bin, name), `#!/bin/sh\nprintf called > '${join(temp, "unexpected-xcode")}'\nexit 99\n`, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const invoke = (agent, args) => {
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, XCODEBUG_TEST_PLATFORM: "linux" };
    delete env.XCODEBUG_AGENT_DIR;
    if (agent) env.XCODEBUG_AGENT_DIR = agent;
    const source = `Date.now = () => ${NOW}; process.argv = [process.execPath, ${JSON.stringify(cli)}, ...${JSON.stringify(args)}]; await import(${JSON.stringify(new URL("../cli.ts", import.meta.url).href)});`;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", platformPreload, "--input-type=module", "-e", source],
      { env, cwd: temp, encoding: "utf8", timeout: 5_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const defaultRoot = join(home, ".xcodebug", "cli", "logs", "xcodebug");
  const customAgent = join(temp, "custom-agent");
  const customRoot = join(customAgent, "logs", "xcodebug");
  for (const root of [defaultRoot, customRoot]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await log(root, "console-cli-old.log");
    await product(root, root === defaultRoot ? "cli001" : "cli002");
    const before = await snapshot(root);
    const text = invoke(root === defaultRoot ? undefined : customAgent, ["cleanup"]);
    assert.ok(text.includes(root));
    for (const scope of ["logs", "products", "cache"]) assert.match(text, new RegExp(`${scope}:`));
    assert.match(text, /Preview only/i);
    assert.deepEqual(await snapshot(root), before);
  }
  const scoped = invoke(customAgent, ["cleanup", "--scope", "products", "--apply"]);
  assert.match(scoped, /products:/);
  assert.doesNotMatch(scoped, /(?:^|\n)(?:logs|cache):/);
  await missing(join(customRoot, ".xcodebug-products-cli002"));
  assert.match(await readFile(join(customRoot, "console-cli-old.log"), "utf8"), /evidence/);
  invoke(customAgent, ["cleanup", "--apply"]);
  await missing(join(customRoot, "console-cli-old.log"));
  assert.match(await readFile(join(defaultRoot, "console-cli-old.log"), "utf8"), /evidence/);
  await missing(join(temp, "unexpected-xcode"));
});

async function ipcCommand(fixture) {
  const { temp, cleanup } = fixture;
  const socketPath = join(temp, "ipc");
  const sockets = new Set();
  const ready = Promise.withResolvers();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("data", data => ready.resolve({ socket, data: JSON.parse(data.toString()) }));
    socket.on("error", error => ready.reject(error));
  });
  server.listen(socketPath);
  await once(server, "listening");
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  const script = join(temp, "held-command.cjs");
  await writeFile(script, `const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const app = process.argv.at(-1);
const artifact = path.join(app, 'artifact');
if (fs.readFileSync(artifact, 'utf8') !== 'saved app') process.exit(2);
const socket = net.createConnection(${JSON.stringify(socketPath)});
socket.on('connect', () => socket.write(JSON.stringify({ pid: process.pid, app }) + '\\n'));
socket.once('data', () => {
  if (fs.readFileSync(artifact, 'utf8') !== 'saved app') process.exit(3);
  console.log('held operation finished');
  socket.end();
});
socket.on('end', () => process.exit(0));
socket.on('error', () => process.exit(4));
`, { mode: 0o600 });
  const bin = join(temp, "fake-bin");
  await mkdir(bin, { mode: 0o700 });
  await writeFile(join(bin, "xcrun"), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o700 });
  return { bin, ready: ready.promise };
}

function childOperation(fixture, source, bin) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", platformPreload, "--input-type=module", "-e", source], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XCODEBUG_TEST_PLATFORM: "darwin" }, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const exit = once(child, "exit");
  const close = once(child, "close");
  const message = Promise.withResolvers();
  child.once("message", value => message.resolve(value));
  child.once("error", error => message.reject(error));
  fixture.cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded(close, "held command closure");
  });
  return { child, exit, close, message: message.promise, stderr: () => stderr };
}

async function nativeStorageFixture(t, fixture) {
  mockPlatform(t, "darwin");
  const { temp, cleanup } = fixture;
  const repo = join(temp, "repo");
  const agent = join(temp, "native-agent");
  const bin = join(temp, "native-bin");
  const project = join(repo, "Probe.xcodeproj");
  for (const path of [project, bin]) await mkdir(path, { recursive: true, mode: 0o700 });
  await writeFile(join(repo, "Source.swift"), "// fixture source\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  git("add", "Source.swift");
  git("commit", "-qm", "fixture");
  const device = { identifier: "fake-device", properties: {
    hardware: { udid: "fake-udid", reality: "physical" },
    connection: { state: "connected", transportType: "wired" }, state: { name: "Fixture" },
  } };
  await writeFile(join(bin, "xcrun"), `#!/bin/sh
case " $* " in
  *" list devices "*) printf '%s\\n' '${JSON.stringify({ result: { devices: [device] } })}' ;;
  *" device info details "*) printf '%s\\n' '${JSON.stringify({ result: device })}' ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
  const compiler = join(temp, "compiler.cjs");
  await writeFile(compiler, `const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('-version')) { console.log('Xcode fixture\\nBuild version Fixture'); process.exit(0); }
const products = args.find(arg => arg.startsWith('BUILD_DIR=')).slice('BUILD_DIR='.length);
const objects = args.find(arg => arg.startsWith('OBJROOT=')).slice('OBJROOT='.length);
const directory = path.join(products, 'Debug-iphoneos');
if (args.includes('-showBuildSettings')) {
  console.log(JSON.stringify([{ target: 'Probe', buildSettings: {
    PRODUCT_TYPE: 'com.apple.product-type.application', PLATFORM_NAME: 'iphoneos',
    TARGET_BUILD_DIR: directory, WRAPPER_NAME: 'Probe.app', PRODUCT_BUNDLE_IDENTIFIER: 'test.storage',
    EXECUTABLE_NAME: 'Probe', OBJROOT: objects,
  } }]));
} else {
  const app = path.join(directory, 'Probe.app'); fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'Info.plist'), '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.storage</string><key>CFBundleExecutable</key><string>Probe</string></dict></plist>');
  fs.writeFileSync(path.join(app, 'Probe'), 'saved app');
  console.log('** BUILD SUCCEEDED **');
}
`, { mode: 0o600 });
  await writeFile(join(bin, "xcodebuild"), `#!/bin/sh\nexec '${process.execPath}' '${compiler}' "$@"\n`, { mode: 0o700 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  cleanup.push(async () => { process.env.PATH = oldPath; });
  let tool;
  const hooks = new Map();
  xcodebug({ cwd: repo, registerTool(value) { tool = value; }, on(name, callback) { hooks.set(name, callback); },
    registerCommand() {}, sendMessage() {} });
  const context = { cwd: repo, agentDir: agent, hasUI: false, ui: { setStatus() {}, setWidget() {}, notify() {} } };
  cleanup.push(async () => { await hooks.get("session_shutdown")?.(); });
  const selection = { device: "fake-device", project, scheme: "Probe", configuration: "Debug" };
  const build = await tool.execute("fixture-build", { action: "build", ...selection }, undefined, undefined, context);
  assert.ok(!build.isError, build.content[0]?.text);
  return { repo, agent, bin, context, selection, root: join(agent, "logs", "xcodebug"), app: build.details.target.appPath };
}

test("native buildStatus holds the App while another process invalidates its receipt and cleans", { timeout: 15_000 }, async t => {
  const fixtureState = await fixture(t);
  const native = await nativeStorageFixture(t, fixtureState);
  const saved = dirname(native.app);
  await writeFile(join(saved, "owner.json"), JSON.stringify({ kind: "xcodebug.build-products", version: 1,
    pid: DEAD_PID, createdAt: NOW - 2 * DAY }), { mode: 0o600 });
  await age(join(saved, "owner.json"), NOW - 2 * DAY);
  await age(saved, NOW - 2 * DAY);
  const source = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import xcodebug from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
Date.now = () => ${NOW};
const original = fs.promises.lstat; let held = false;
fs.promises.lstat = async (path, ...args) => {
  const info = await original(path, ...args);
  if (path === ${JSON.stringify(join(native.app, "Probe"))} && !held) {
    held = true; process.send({ phase: 'verifying' });
    await new Promise(resolve => process.once('message', resolve));
  }
  return info;
};
syncBuiltinESMExports();
let tool; xcodebug({ cwd: ${JSON.stringify(native.repo)}, registerTool(value) { tool = value; }, on() {}, registerCommand() {}, sendMessage() {} });
const result = await tool.execute('fixture-reuse', { action: 'buildStatus', ...${JSON.stringify(native.selection)} }, undefined, undefined,
  { cwd: ${JSON.stringify(native.repo)}, agentDir: ${JSON.stringify(native.agent)}, hasUI: false, ui: { setStatus() {}, setWidget() {}, notify() {} } });
process.send({ result }); process.disconnect();`;
  const operation = childOperation(fixtureState, source, native.bin);
  const entered = await bounded(Promise.race([operation.message, operation.exit.then(([code]) => assert.fail(`reuse exited before verification (${code}): ${operation.stderr()}`))]), "native App verification");
  assert.equal(entered.phase, "verifying");
  const completed = once(operation.child, "message");
  try {
    const receipts = (await readdir(native.root)).filter(name => /^\.xcodebug-build-[a-f0-9]{64}\.json$/.test(name));
    assert.equal(receipts.length, 1);
    const receipt = join(native.root, receipts[0]);
    const { key } = JSON.parse(await readFile(receipt, "utf8"));
    // Remove the reference while the real checksum is held, so only its lock can protect the App.
    await writeFile(receipt, JSON.stringify({ version: 1, key }), { mode: 0o600 });
    assert.equal((await manageStorage(native.root, { scope: "products" })).products.eligible, 0);
    const applied = await bounded(manageStorage(native.root, { scope: "products", apply: true }), "cleanup during native reuse");
    assert.equal(applied.products.removed, 0);
    assert.equal(applied.products.protected, 1);
    assert.equal(await readFile(join(native.app, "Probe"), "utf8"), "saved app");
  } finally { operation.child.send({ release: true }); }
  const [{ result }] = await bounded(completed, "native reuse result");
  assert.ok(!result.isError, result.content[0]?.text);
  assert.equal(result.details.buildState, "stale", "concurrent invalidation must defeat reuse without rebuilding in buildStatus");
  assert.deepEqual(await bounded(operation.exit, "native reuse exit"), [0, null], operation.stderr());
  assert.equal((await manageStorage(native.root, { scope: "products", apply: true })).products.removed, 1);
  await missing(saved);
});

for (const phase of ["install", "surviving install child"]) {
  test(`${phase} protects its App from cleanup across processes`, { timeout: 10_000 }, async t => {
    const f = await fixture(t);
    const saved = await product(f.root, "ipc001");
    const app = join(saved, "Probe.app");
    const ipc = await ipcCommand(f);
    const source = `import { installApp } from ${JSON.stringify(xcodeURL)};
const result = await installApp({ id: 'fake-phone' }, ${JSON.stringify(app)}, { timeoutMs: 5_000 });
process.send({ result }); process.disconnect();`;
    const operation = childOperation(f, source, ipc.bin);
    const { socket, data } = await bounded(Promise.race([ipc.ready, operation.exit.then(([code]) => assert.fail(`operation exited before its barrier (${code}): ${operation.stderr()}`))]), "held app operation");
    assert.equal(data.app, app);
    if (phase === "surviving install child") {
      operation.child.kill("SIGKILL");
      const [, signal] = await bounded(operation.exit, "killed CLI parent");
      assert.equal(signal, "SIGKILL");
    }
    try {
      const preview = await bounded(manageStorage(f.root, { scope: "products" }), "locked App preview");
      assert.equal(preview.products.eligible, 0);
      const applied = await bounded(manageStorage(f.root, { scope: "products", apply: true }), "locked App cleanup");
      assert.equal(applied.products.removed, 0);
      assert.equal(applied.products.protected, 1);
      assert.equal(await readFile(join(app, "artifact"), "utf8"), "saved app");
    } finally { socket.end("release\n"); }
    if (phase !== "surviving install child") {
      const { result } = await bounded(operation.message, "operation result");
      assert.equal(result.ok, true, result.message);
      assert.deepEqual(await bounded(operation.exit, "operation exit"), [0, null], operation.stderr());
    }
    await bounded(operation.close, "operation output closure");
    await bounded(withStorageLock(saved, undefined, async () => {}), "inherited lock release");
    // A successful install refreshes its reuse grace; age only this isolated fixture.
    await ageTree(saved, NOW - 2 * DAY);
    const finished = await manageStorage(f.root, { scope: "products", apply: true });
    assert.equal(finished.products.removed, 1);
    await missing(saved);
  });
}
