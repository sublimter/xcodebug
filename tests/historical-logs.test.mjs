import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Capture } from "../capture.ts";
import { readHistoricalLogs } from "../historical-logs.ts";
import { RunHistory, runHistoryResult } from "../history.ts";

async function savedRun(t, { ended = false, tail = "FATAL after the saved cursor" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "xcodebug-historical-tail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = `
    import { Capture } from ${JSON.stringify(fileURLToPath(new URL("../capture.ts", import.meta.url)))};
    import { RunHistory } from ${JSON.stringify(fileURLToPath(new URL("../history.ts", import.meta.url)))};
    const dir = ${JSON.stringify(dir)};
    const capture = new Capture({ mode: "console", deviceId: "fixture", deviceLabel: "fixture", bundleId: "fixture.app",
      logDir: dir, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
    const history = new RunHistory(86400000);
    history.begin(capture, dir, { projectRoot: dir });
    await capture.start();
    capture.pushLine("out", "baseline");
    await (await capture.snapshotLogFiles()).close();
    history.update(capture, { state: "running" });
    const tail = ${JSON.stringify(tail)};
    if (tail !== null) capture.pushLine("err", tail);
    await (await capture.snapshotLogFiles()).close();
    console.log(JSON.stringify({ captureId: capture.id, logFile: capture.logFile }));
    if (${ended}) { capture.stop(false); await capture.waitForExit(3000); }
    else { process.kill(capture.pid, "SIGKILL"); process.exit(0); }
  `;
  const writer = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source],
    { encoding: "utf8", timeout: 10000 });
  assert.equal(writer.status, 0, writer.stderr);
  return { dir, ...JSON.parse(writer.stdout.trim()) };
}

test("all 512 saved segments remain indexed when repeated paths exceed 128 KiB", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-historical-index-"));
  const dir = join(root, "capture-evidence-for-an-ios-project-with-a-long-local-agent-session-directory-name");
  await mkdir(dir);
  const capture = new Capture({ mode: "console", deviceId: "fixture", deviceLabel: "fixture", bundleId: "test.long.running.application",
    logDir: dir, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
  t.after(async () => { capture.stop(false); await capture.waitForExit(3000); await rm(root, { recursive: true, force: true }); });
  const history = new RunHistory(86400000);
  await capture.start();
  for (let index = 1; index <= 512; index++) {
    if (index > 1) {
      await new Promise(resolve => capture.file.end(resolve));
      capture.openFile(true);
    }
    capture.pushLine("out", `segment ${index}`);
    await (await capture.snapshotLogFiles()).close();
  }
  history.begin(capture, dir, { projectRoot: dir });
  capture.stop(false);
  assert.equal(await capture.waitForExit(3000), true);
  const indexPath = join(dir, "runs", `${capture.id}.evidence.json`);
  assert.ok((await stat(indexPath)).size > 128 * 1024);
  const saved = runHistoryResult(dir, { captureId: capture.id }).runs[0];
  assert.equal(saved.evidence?.segments.length, 512);
  assert.equal(saved.evidence.cursor, 512);
  const found = await readHistoricalLogs(dir, { captureId: capture.id, since: 511, limit: 10, grep: "segment 512" });
  assert.equal(found.indexOrigin, "capture");
  assert.equal(found.coverageUnknown, false);
  assert.equal(found.cursor, 512);
  assert.equal(found.total, 1);
  assert.equal(found.missing, 0);
  assert.match(found.text, /512 segment 512/);
});

test("oversized ordinary records, verdicts and evidence indexes remain unreadable", async t => {
  const { dir, captureId } = await savedRun(t, { ended: true });
  const indexPath = join(dir, "runs", `${captureId}.evidence.json`);
  const index = await readFile(indexPath, "utf8");
  await writeFile(indexPath, index + " ".repeat(16 * 1024 * 1024), { mode: 0o600 });
  const withoutIndex = runHistoryResult(dir, { captureId }).runs[0];
  assert.equal(withoutIndex.evidence, undefined);
  const recordPath = join(dir, "runs", `${captureId}.json`);
  const fields = JSON.parse(await readFile(recordPath, "utf8"));
  const command = { label: "fixture", sha256: "fixture", startedAt: fields.startedAt, endedAt: fields.startedAt + 1 };
  const record = JSON.stringify({ ...fields, command });
  await writeFile(recordPath, record, { mode: 0o600 });
  const verdictPath = join(dir, "runs", `${captureId}.verdict.json`);
  const verdict = JSON.stringify({ sha256: command.sha256, startedAt: command.startedAt, endedAt: command.endedAt, verdict: "passed" });
  await writeFile(verdictPath, verdict, { mode: 0o600 });
  assert.equal(runHistoryResult(dir, { captureId }).runs[0].command.verdict, "passed");
  await writeFile(verdictPath, verdict + " ".repeat(128 * 1024), { mode: 0o600 });
  assert.equal(runHistoryResult(dir, { captureId }).runs[0].command.verdict, undefined);
  await writeFile(recordPath, record + " ".repeat(128 * 1024), { mode: 0o600 });
  assert.deepEqual(runHistoryResult(dir, { captureId }).runs, []);
});

test("an interrupted indexed run recovers its complete disk tail and advances the original cursor", async t => {
  const { dir, captureId } = await savedRun(t);
  const saved = runHistoryResult(dir, { captureId, limit: 1 }).runs[0];
  assert.equal(saved.state, "interrupted");
  assert.equal(saved.evidence.cursor, 1);
  const found = await readHistoricalLogs(dir, { captureId, since: 0, limit: 10, grep: "FATAL" });
  assert.equal(found.total, 1);
  assert.equal(found.cursor, 2);
  assert.equal(found.missing, 0);
  assert.equal(found.coverageUnknown, true);
  assert.match(found.text, /2 FATAL after the saved cursor/);
  const next = await readHistoricalLogs(dir, { captureId, since: found.cursor, limit: 10, jsonl: true });
  assert.equal(next.cursor, 2);
  assert.equal(next.text, "");
  const future = await readHistoricalLogs(dir, { captureId, since: Number.MAX_SAFE_INTEGER, limit: 10, jsonl: true });
  assert.equal(future.cursor, 2);
  assert.equal(future.text, "");
});

test("a disk-only reader can recover a run that is still recording", async t => {
  const dir = await mkdtemp(join(tmpdir(), "xcodebug-historical-live-"));
  const capture = new Capture({ mode: "console", deviceId: "fixture", deviceLabel: "fixture", bundleId: "fixture.app",
    logDir: dir, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] });
  t.after(async () => { capture.stop(false); await capture.waitForExit(3000); await rm(dir, { recursive: true, force: true }); });
  const history = new RunHistory(86400000);
  history.begin(capture, dir, { projectRoot: dir });
  await capture.start();
  capture.pushLine("out", "baseline");
  await (await capture.snapshotLogFiles()).close();
  history.update(capture, { state: "running" });
  capture.pushLine("err", "FATAL while recording");
  await (await capture.snapshotLogFiles()).close();
  const found = await readHistoricalLogs(dir, { captureId: capture.id, since: 1, limit: 10, grep: "FATAL" });
  assert.equal(found.run.state, "running");
  assert.equal(found.run.evidence.cursor, 1);
  assert.equal(found.cursor, 2);
  assert.equal(found.total, 1);
  assert.equal(capture.running, true);
});

test("tail recovery can start at the saved cursor and preserves a long UTF-8 log row", async t => {
  const { dir, captureId } = await savedRun(t, { tail: "界😀".repeat(20000) + " FATAL" });
  const found = await readHistoricalLogs(dir, { captureId, since: 1, limit: 10, grep: "FATAL" });
  assert.equal(found.total, 1);
  assert.equal(found.cursor, 2);
  assert.equal(found.missing, 0);
  assert.equal(found.truncated, true);
  assert.doesNotMatch(found.text, /�/);
});

test("an incomplete final disk row is not indexed until its newline is written", async t => {
  const { dir, captureId, logFile } = await savedRun(t, { tail: null });
  await appendFile(logFile, `${new Date().toISOString()} FATAL partial`);
  const partial = await readHistoricalLogs(dir, { captureId, since: 1, limit: 10, grep: "FATAL partial" });
  assert.equal(partial.total, 0);
  assert.equal(partial.cursor, 1);
  await appendFile(logFile, "\n");
  const complete = await readHistoricalLogs(dir, { captureId, since: 1, limit: 10, grep: "FATAL partial" });
  assert.equal(complete.total, 1);
  assert.equal(complete.cursor, 2);
});

test("ended runs keep their saved cursor even if bytes are later appended to their log", async t => {
  const { dir, captureId, logFile } = await savedRun(t, { ended: true });
  await appendFile(logFile, `${new Date().toISOString()} FATAL outside the ended capture\n`);
  const found = await readHistoricalLogs(dir, { captureId, since: 0, limit: 10, grep: "FATAL" });
  assert.equal(found.total, 1);
  assert.equal(found.cursor, 2);
  assert.equal(found.coverageUnknown, false);
  assert.doesNotMatch(found.text, /outside the ended capture/);
});

for (const work of ["command", "crash"]) {
  test(`an interrupted ${work} cannot extend a finished capture's saved cursor`, async t => {
    const { dir, captureId, logFile } = await savedRun(t, { ended: true });
    const record = join(dir, "runs", `${captureId}.json`);
    const run = JSON.parse(await readFile(record, "utf8"));
    if (work === "command") run.command = { label: "node", sha256: "unfinished", startedAt: run.startedAt };
    else run.crashStatus = "pending";
    await writeFile(record, JSON.stringify(run));
    await appendFile(logFile, `${new Date().toISOString()} FATAL outside the ended capture\n`);
    for (const since of [0, 2]) {
      const found = await readHistoricalLogs(dir, { captureId, since, limit: 10, grep: "FATAL" });
      assert.equal(found.run.state, "interrupted");
      assert.ok(Number.isFinite(found.run.endedAt));
      assert.equal(found.run.endedAt, run.endedAt);
      if (work === "command") assert.deepEqual(found.run.command, run.command);
      else assert.equal(found.run.crashStatus, "cancelled");
      assert.equal(found.cursor, 2);
      assert.equal(found.total, since === 0 ? 1 : 0);
      assert.doesNotMatch(found.text, /outside the ended capture/);
    }
  });
}

test("a replacement log cannot supply a recovered tail under the original file identity", async t => {
  const { dir, captureId, logFile } = await savedRun(t);
  const original = await readFile(logFile, "utf8");
  await rename(logFile, `${logFile}.original`);
  await writeFile(logFile, original, { mode: 0o600 });
  const found = await readHistoricalLogs(dir, { captureId, since: 0, limit: 10, grep: "FATAL" });
  assert.equal(found.total, 0);
  assert.equal(found.cursor, 1);
  assert.equal(found.missing, 1);
  assert.equal(found.unavailableFiles, 1);
});

test("tail recovery excludes bytes appended after the file size snapshot", async t => {
  const { dir, captureId, logFile } = await savedRun(t);
  const handle = await open(logFile, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  let appended = false;
  t.mock.method(prototype, "read", async function (...args) {
    const result = await read.apply(this, args);
    if (!appended) {
      appended = true;
      await appendFile(logFile, `${new Date().toISOString()} FATAL after snapshot\n`);
    }
    return result;
  });
  const first = await readHistoricalLogs(dir, { captureId, since: 0, limit: 10, grep: "FATAL" });
  assert.equal(first.cursor, 2);
  assert.equal(first.total, 1);
  assert.doesNotMatch(first.text, /after snapshot/);
  const next = await readHistoricalLogs(dir, { captureId, since: first.cursor, limit: 10, grep: "FATAL" });
  assert.equal(next.cursor, 3);
  assert.equal(next.total, 1);
  assert.match(next.text, /3 FATAL after snapshot/);
});
