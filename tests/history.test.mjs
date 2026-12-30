import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { storageBytes } from "../build-cache.ts";
import { Capture } from "../capture.ts";
import { pruneRunHistory, RunHistory, runHistoryResult } from "../history.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 24);
const AGE = 30 * DAY;
const OLD = NOW - AGE - DAY;

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-history-test-")));
  await mkdir(join(root, "runs"), { mode: 0o700 });
  t.mock.method(Date, "now", () => NOW);
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function save(root, name, value, at = OLD) {
  const path = join(root, "runs", name);
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  await utimes(path, at / 1_000, at / 1_000);
  return path;
}

async function saveRun(root, index, patch = {}, at = OLD) {
  const captureId = `console-${index.toString(36)}-${index.toString(16).padStart(8, "0")}`;
  const run = { version: 1, captureId, primaryCaptureId: captureId, ownerPid: process.pid, mode: "console", role: "primary",
    device: "Fixture", deviceId: "fixture", bundleId: "test.history", projectRoot: root,
    logFile: join(root, `${captureId}.log`), logFiles: [], startedAt: NOW - index, updatedAt: NOW,
    state: "ended", running: false, relaunches: 0,
    command: { label: "node", sha256: `command-${index}`, startedAt: NOW - DAY, endedAt: NOW, exitCode: 0 }, ...patch };
  return { run, path: await save(root, `${captureId}.json`, run, at) };
}

async function sidecars(root, run, at = OLD) {
  const paths = [await save(root, `${run.captureId}.evidence.json`, { updatedAt: run.updatedAt, cursor: 0,
    segments: [], coverageGaps: [] }, at)];
  if (run.command?.endedAt !== undefined) {
    const { sha256, startedAt, endedAt } = run.command;
    paths.push(await save(root, `${run.captureId}.verdict.json`, { sha256, startedAt, endedAt, verdict: "passed" }, at));
  }
  return paths;
}

async function bytes(paths) {
  return (await Promise.all(paths.map(path => storageBytes(path)))).reduce((total, size) => total + size, 0);
}

async function snapshot(root) {
  const paths = [root, join(root, "runs"), ...(await readdir(join(root, "runs"))).sort().map(name => join(root, "runs", name))];
  return Promise.all(paths.map(async path => {
    const info = await lstat(path);
    return { path, ino: info.ino, mode: info.mode, size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs,
      contents: info.isFile() ? await readFile(path, "utf8") : undefined };
  }));
}

async function missing(path) { await assert.rejects(lstat(path), { code: "ENOENT" }); }

function mockFilesystem(t, method, implementation) {
  t.mock.method(fs, method, implementation);
  syncBuiltinESMExports();
}

test("history preview plans expired records and orphan sidecars without changing saved evidence", async t => {
  const root = await fixture(t);
  const expired = await saveRun(root, 0);
  const fresh = await saveRun(root, 1, {}, NOW);
  const removed = [expired.path, ...await sidecars(root, expired.run),
    await save(root, "console-orphan-00000002.evidence.json", { cursor: 0 }),
    await save(root, "console-orphan-00000002.verdict.json", { verdict: "passed" }),
    await save(root, ".console-orphan-00000002.00000000-0000-0000-0000-000000000000.tmp", { incomplete: true })];
  const kept = [fresh.path, ...await sidecars(root, fresh.run, NOW),
    await save(root, "console-fresh-00000003.evidence.json", { cursor: 0 }, NOW)];
  await save(root, "user.json", { keep: "unrecognized history" });
  const expected = { bytes: await bytes([...removed, ...kept]), eligibleBytes: await bytes(removed), removedBytes: 0,
    eligible: removed.length, removed: 0, protected: kept.length, skipped: 0 };
  const before = await snapshot(root);
  const preview = pruneRunHistory(root, AGE, { apply: false });
  assert.deepEqual(preview, expected);
  assert.deepEqual(await snapshot(root), before);
  assert.equal(runHistoryResult(root, { captureId: expired.run.captureId }).runs[0].command.verdict, "passed");
  const applied = pruneRunHistory(root, AGE);
  assert.deepEqual(applied, { ...expected, removed: removed.length, removedBytes: expected.eligibleBytes });
  for (const path of removed) await missing(path);
  for (const path of kept) assert.ok((await lstat(path)).isFile());
  assert.equal(runHistoryResult(root, {}).runs.length, 1);
  assert.equal(runHistoryResult(root, {}).runs[0].captureId, fresh.run.captureId);
  assert.equal(JSON.parse(await readFile(join(root, "runs", "user.json"), "utf8")).keep, "unrecognized history");
});

test("history cleanup retains old active runs, unfinished commands and pending crash evidence", async t => {
  const root = await fixture(t);
  const active = await saveRun(root, 0, { state: "running", running: true, command: undefined });
  const driving = await saveRun(root, 1, { command: { label: "node", sha256: "pending-command", startedAt: NOW - DAY } });
  const crashing = await saveRun(root, 2, { crashStatus: "pending" });
  const expired = await saveRun(root, 3, { state: "interrupted" });
  const kept = [];
  for (const entry of [active, driving, crashing]) kept.push(entry.path, ...await sidecars(root, entry.run));
  const removed = [expired.path, ...await sidecars(root, expired.run)];
  const preview = pruneRunHistory(root, AGE, { apply: false });
  assert.equal(preview.eligible, removed.length);
  assert.equal(preview.protected, kept.length);
  const applied = pruneRunHistory(root, AGE);
  assert.equal(applied.eligibleBytes, preview.eligibleBytes);
  assert.equal(applied.removed, removed.length);
  assert.equal(applied.removedBytes, preview.eligibleBytes);
  for (const path of removed) await missing(path);
  for (const path of kept) assert.ok((await lstat(path)).isFile());
  assert.deepEqual(runHistoryResult(root, {}).runs.map(run => run.captureId), [active, driving, crashing].map(entry => entry.run.captureId));
});

test("abandoned work ages out on PID reuse but unverifiable owners and recent records stay protected", async t => {
  const root = await fixture(t);
  const command = { label: "node", sha256: "unknown-outcome", startedAt: OLD };
  const reused = await saveRun(root, 1, { command, ownerStartTime: 1 });
  const recent = await saveRun(root, 2, { command, ownerStartTime: 1 }, NOW);
  const uncertain = await saveRun(root, 3, { command, ownerPid: 2147483647 });
  const kill = process.kill;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid === uncertain.run.ownerPid && signal === 0) throw Object.assign(new Error("no access"), { code: "EPERM" });
    return kill.call(process, pid, signal);
  });
  assert.equal(pruneRunHistory(root, AGE, { apply: false }).eligible, 1);
  assert.equal(pruneRunHistory(root, AGE).removed, 1);
  await missing(reused.path);
  assert.equal(runHistoryResult(root, { captureId: recent.run.captureId }).runs[0].state, "interrupted");
  assert.equal(runHistoryResult(root, { captureId: uncertain.run.captureId }).runs[0].state, "ended");
});

test("EPERM releases only a demonstrably replaced history owner", async t => {
  const root = await fixture(t);
  const start = "Mon Dec 14 12:00:00 2026";
  const pending = { state: "ended", crashStatus: "pending", ownerStartTime: Date.parse(start) };
  const replaced = await saveRun(root, 0, { ...pending, ownerPid: 2147483645, ownerStartTime: 1 });
  const current = await saveRun(root, 1, { ...pending, ownerPid: 2147483646 });
  const unknown = await saveRun(root, 2, { ...pending, ownerPid: 2147483647 });
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("no access"), { code: "EPERM" }); });
  t.mock.method(childProcess, "spawnSync", (_command, args) => Number(args[1]) === unknown.run.ownerPid
    ? { status: 1 } : { status: 0, stdout: start });
  syncBuiltinESMExports();
  const runs = runHistoryResult(root, {}).runs;
  assert.equal(runs.find(run => run.captureId === replaced.run.captureId).crashStatus, "cancelled");
  assert.equal(pruneRunHistory(root, AGE).removed, 1);
  await missing(replaced.path);
  for (const entry of [current, unknown]) assert.equal(JSON.parse(await readFile(entry.path, "utf8")).crashStatus, "pending");
});

test("history cleanup preserves changed record and orphan sidecar inodes", async t => {
  const root = await fixture(t);
  const entry = await saveRun(root, 0);
  const evidence = await sidecars(root, entry.run);
  const orphan = await save(root, "console-orphan-00000001.evidence.json", { cursor: 0 });
  assert.equal(pruneRunHistory(root, AGE, { apply: false }).eligible, 4);
  const original = fs.lstatSync;
  let changedRecord = false, changedOrphan = false, orphanReads = 0;
  mockFilesystem(t, "lstatSync", (path, ...args) => {
    if (path === entry.path && !changedRecord) {
      changedRecord = true;
      fs.renameSync(path, `${path}.kept`);
      fs.writeFileSync(path, JSON.stringify({ ...entry.run, crashStatus: "pending" }), { mode: 0o600 });
      fs.utimesSync(path, OLD / 1_000, OLD / 1_000);
    }
    if (path === orphan && ++orphanReads === 2) {
      changedOrphan = true;
      fs.renameSync(path, `${path}.kept`);
      fs.writeFileSync(path, JSON.stringify({ cursor: 1, recovered: "late evidence" }), { mode: 0o600 });
      fs.utimesSync(path, OLD / 1_000, OLD / 1_000);
    }
    return original(path, ...args);
  });
  const report = pruneRunHistory(root, AGE);
  assert.equal(changedRecord, true);
  assert.equal(changedOrphan, true);
  assert.equal(report.removed, 0);
  assert.equal(report.removedBytes, 0);
  assert.equal(report.protected, 4);
  assert.equal(report.skipped, 0);
  assert.equal(runHistoryResult(root, { captureId: entry.run.captureId }).runs[0].crashStatus, "pending");
  assert.equal(JSON.parse(await readFile(orphan, "utf8")).recovered, "late evidence");
  for (const path of evidence) assert.ok((await lstat(path)).isFile());
});

test("history cleanup reports failed removals and retains dependent evidence for retry", async t => {
  const root = await fixture(t);
  const denied = await saveRun(root, 0);
  const removable = await saveRun(root, 1);
  const kept = [denied.path, ...await sidecars(root, denied.run)];
  const removed = [removable.path, ...await sidecars(root, removable.run)];
  const expected = await bytes(removed);
  const original = fs.unlinkSync;
  let fail = true;
  mockFilesystem(t, "unlinkSync", path => {
    if (path === denied.path && fail) throw Object.assign(new Error("held fixture history"), { code: "EACCES" });
    return original(path);
  });
  const report = pruneRunHistory(root, AGE);
  assert.equal(report.skipped, 1);
  assert.equal(report.removed, removed.length);
  assert.equal(report.removedBytes, expected);
  assert.equal(report.protected, kept.length - 1);
  for (const path of kept) assert.ok((await lstat(path)).isFile());
  for (const path of removed) await missing(path);
  assert.equal(runHistoryResult(root, {}).runs[0].captureId, denied.run.captureId);
  const retryBytes = await bytes(kept);
  fail = false;
  const retried = pruneRunHistory(root, AGE);
  assert.equal(retried.skipped, 0);
  assert.equal(retried.removed, kept.length);
  assert.equal(retried.removedBytes, retryBytes);
  assert.equal(runHistoryResult(root, {}).runs.length, 0);
});

test("history cleanup cancellation preserves remaining records and sidecars", async t => {
  const root = await fixture(t);
  const first = await saveRun(root, 0);
  const remaining = await saveRun(root, 1);
  const firstEvidence = await sidecars(root, first.run);
  const kept = [remaining.path, ...await sidecars(root, remaining.run), ...firstEvidence];
  const controller = new AbortController(), reason = new Error("cancelled after one history removal");
  const original = fs.unlinkSync;
  mockFilesystem(t, "unlinkSync", path => {
    const result = original(path);
    if (path === first.path) controller.abort(reason);
    return result;
  });
  assert.throws(() => pruneRunHistory(root, AGE, { signal: controller.signal }), error => error === reason);
  await missing(first.path);
  for (const path of kept) assert.ok((await lstat(path)).isFile());
  assert.equal(runHistoryResult(root, {}).runs[0].captureId, remaining.run.captureId);
});

test("RunHistory.update keeps default apply age and count pruning when a capture ends", async t => {
  const root = await fixture(t);
  const recent = [];
  for (let index = 0; index < 100; index++) recent.push(await saveRun(root, index, {}, NOW));
  const expired = await saveRun(root, 100);
  const freshSidecars = await sidecars(root, recent.at(-1).run, NOW);
  const capture = new Capture({ mode: "console", deviceId: "fixture", deviceLabel: "Fixture", bundleId: "test.history",
    logDir: root, command: process.execPath, args: ["-e", ""] });
  const history = new RunHistory(AGE);
  history.begin(capture, root, { projectRoot: root });
  history.update(capture, { state: "ended" });
  const runs = runHistoryResult(root, { limit: 100 }).runs;
  assert.equal(runs.length, 100);
  assert.ok(runs.some(run => run.captureId === capture.id));
  assert.ok(!runs.some(run => run.captureId === expired.run.captureId));
  assert.ok(!runs.some(run => run.captureId === recent.at(-1).run.captureId));
  await missing(expired.path);
  await missing(recent.at(-1).path);
  for (const path of freshSidecars) assert.ok((await lstat(path)).isFile());
});
