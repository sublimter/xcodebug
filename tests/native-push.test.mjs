import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import xcodebug from "../index.ts";
import { mockPlatform } from "./platform-host.mjs";

async function session(t, script, onMessage) {
  mockPlatform(t, "darwin");
  const root = await mkdtemp(join(tmpdir(), "xcodebug-native-push-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const device = { identifier: "test-device", properties: {
    hardware: { udid: "test-udid", reality: "physical" },
    connection: { state: "connected", transportType: "wired" }, state: { name: "Test" },
  } };
  await writeFile(join(bin, "xcrun"), `#!/bin/sh\nprintf '%s\\n' ${quote(JSON.stringify({ result: { devices: [device] } }))}\n`, { mode: 0o755 });
  await writeFile(join(bin, "idevicesyslog"), `#!/bin/sh\nexec ${quote(process.execPath)} -e ${quote(script(root))}\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  let tool;
  const hooks = new Map();
  const messages = [];
  let closed = false;
  xcodebug({ cwd: root, registerTool(value) { tool = value; }, registerCommand() {},
    on(name, handler) { hooks.set(name, handler); }, sendMessage(message, options) {
      onMessage?.(message);
      messages.push({ ...message, options });
    } });
  const ctx = { cwd: root, agentDir: root, hasUI: true, ui: { setStatus() {}, setWidget() {}, notify() {} } };
  const call = async args => {
    const result = await tool.execute("fixture", args, undefined, undefined, ctx);
    assert.ok(!result.isError, result.content[0]?.text);
    return result;
  };
  const shutdown = async () => { closed = true; await hooks.get("session_shutdown")(); };
  t.after(async () => {
    try { if (!closed) { await call({ action: "stop" }); await shutdown(); } }
    finally { process.env.PATH = previousPath; await rm(root, { recursive: true, force: true }); }
  });
  return { call, messages, shutdown, tool, root };
}

async function eventually(predicate, timeoutMs = 6_000) {
  const until = Date.now() + timeoutMs;
  while (!await predicate()) {
    assert.ok(Date.now() < until, "expected pushed evidence before the deadline");
    await delay(20);
  }
}

test("the AI log guideline requires the returned cursor as an explicit since", async t => {
  const s = await session(t, () => "setInterval(()=>{},1000)");
  const guideline = s.tool.promptGuidelines.find(line => line.includes("raw xcodebuild/devicectl"));
  assert.match(guideline, /returned cursor.*since.*next logs read/);
  assert.doesNotMatch(guideline, /logs returns only new output/);
});

test("native stop sends the final drained stdout once, even before the first push tick", { timeout: 10_000 }, async t => {
  const s = await session(t, () => `
    process.stdout.write('[connected:test-udid]\\nREADY_TO_STOP\\nFINAL_DRAIN_FAILURE');
    setInterval(()=>{},1000);
  `);
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context" })).details.capture.id;
  await s.call({ action: "wait", captureId: id, match: "READY_TO_STOP", timeoutSeconds: 3 });
  await s.call({ action: "stop", captureId: id });
  assert.match((await s.call({ action: "logs", captureId: id })).content[0].text, /FINAL_DRAIN_FAILURE/);
  assert.equal(s.messages.filter(message => message.content.includes("FINAL_DRAIN_FAILURE")).length, 1);
  await s.call({ action: "stop", captureId: id });
  assert.equal(s.messages.filter(message => message.content.includes("FINAL_DRAIN_FAILURE")).length, 1);
});

test("native reconnect preserves unsent evidence without replaying an already sent failure", { timeout: 10_000 }, async t => {
  const s = await session(t, root => `
    const fs = require('node:fs');
    const marker = ${JSON.stringify(join(root, "started"))};
    console.log('[connected:test-udid]');
    if (!fs.existsSync(marker)) {
      fs.writeFileSync(marker,'');
      console.log('IMPORTANT_FINAL_FAILURE');
    } else {
      console.log('REATTACHED_READY');
      setInterval(()=>{},1000);
    }
  `);
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context" })).details.capture.id;
  await eventually(async () => (await s.call({ action: "logs", captureId: id, grep: "REATTACHED_READY" })).details.total > 0);
  await eventually(() => s.messages.some(message => message.content.includes("REATTACHED_READY")));
  assert.equal(s.messages.filter(message => message.content.includes("IMPORTANT_FINAL_FAILURE")).length, 1);
  await s.call({ action: "stop", captureId: id });
  assert.equal(s.messages.filter(message => message.content.includes("IMPORTANT_FINAL_FAILURE")).length, 1);
});

test("native wait ignores reconnect diagnostics while retaining similarly prefixed app logs", { timeout: 10_000 }, async t => {
  let ready;
  const reattached = new Promise(resolve => { ready = resolve; });
  const s = await session(t, root => `
    const fs = require('node:fs');
    const marker = ${JSON.stringify(join(root, "started"))};
    console.log('[connected:test-udid]');
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, '');
    else {
      console.log('[xcodebug] syslog bridge reattached legitimate application event');
      console.log('REATTACHED_READY');
      setInterval(()=>{},1000);
    }
  `, message => { if (message.content.includes("REATTACHED_READY")) ready(); });
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context" })).details.capture.id;
  await reattached;
  const logs = await s.call({ action: "logs", captureId: id, since: 0, grep: "syslog bridge reattached" });
  assert.equal(logs.details.total, 2, "the diagnostic remains readable beside the similarly worded app event");
  const result = await s.call({ action: "wait", captureId: id, since: 0, match: "syslog bridge reattached", timeoutSeconds: 1 });
  assert.equal(result.details.matched, 1, "an internal reconnect diagnostic must not satisfy an application wait");
  assert.equal(result.details.missing, 0);
  assert.match(result.content[0].text, /\[xcodebug\] syslog bridge reattached legitimate application event/);
  await s.call({ action: "stop", captureId: id });
});

test("session shutdown retains the drained tail on disk without queuing another turn", { timeout: 10_000 }, async t => {
  const s = await session(t, () => `
    process.stdout.write('[connected:test-udid]\\nREADY_TO_STOP\\nFINAL_SHUTDOWN_FAILURE');
    setInterval(()=>{},1000);
  `);
  const started = await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "wake" });
  await s.call({ action: "wait", captureId: started.details.capture.id, match: "READY_TO_STOP", timeoutSeconds: 3 });
  await s.shutdown();
  assert.equal(s.messages.length, 0);
  assert.match(await readFile(started.details.capture.logFile, "utf8"), /FINAL_SHUTDOWN_FAILURE/);
});

test("filtered native push reports the same connection gaps as an explicit log query", { timeout: 10_000 }, async t => {
  const s = await session(t, () => `
    process.stdout.write('[connected:test-udid]\\n[disconnected:test-udid]\\n[connected:test-udid]\\nEVENT_AFTER_GAP\\n');
    setInterval(()=>{},1000);
  `);
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context", match: "EVENT" })).details.capture.id;
  await s.call({ action: "wait", captureId: id, match: "EVENT_AFTER_GAP", timeoutSeconds: 3 });
  const queried = await s.call({ action: "logs", captureId: id, since: 0, grep: "EVENT" });
  await s.call({ action: "stop", captureId: id });
  const pushed = s.messages.find(message => message.content.includes("EVENT_AFTER_GAP"));
  assert.ok(pushed);
  assert.equal(pushed.details.coverageUnknown, true);
  assert.deepEqual(pushed.details.coverageGaps, queried.details.coverageGaps);
  assert.match(pushed.content, /bridge interruption.*without a line index/);
  assert.equal(pushed.details.omitted, 0);
  assert.equal(pushed.details.evicted, 0);
});

test("an unconfirmed native connection reports coverage once and keeps the gap after late confirmation", { timeout: 15_000 }, async t => {
  const s = await session(t, root => `
    const fs = require('node:fs');
    let connected = false;
    setInterval(() => {
      if (!connected && fs.existsSync(${JSON.stringify(join(root, "connect"))})) {
        connected = true;
        process.stdout.write('[connected:test-udid]\\nEVENT_AFTER_CONFIRMATION\\n');
      }
    }, 20);
  `);
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context", match: "EVENT" })).details.capture.id;
  await eventually(() => s.messages.some(message => message.details?.coverageUnknown === true));
  const warning = s.messages.find(message => message.details?.coverageUnknown === true);
  assert.equal(warning.details.cursor, 0);
  assert.equal(warning.details.shown, 0);
  assert.equal(warning.details.coverageGaps.length, 1);
  assert.match(warning.content, /bridge interruption.*without a line index/);
  const count = s.messages.length;
  await delay(4_200);
  assert.equal(s.messages.length, count, "unchanged coverage must not be pushed every tick");
  await writeFile(join(s.root, "connect"), "");
  await s.call({ action: "wait", captureId: id, match: "EVENT_AFTER_CONFIRMATION", timeoutSeconds: 3 });
  await s.call({ action: "stop", captureId: id });
  const confirmed = s.messages.find(message => message.content.includes("EVENT_AFTER_CONFIRMATION"));
  assert.ok(confirmed);
  assert.equal(confirmed.details.coverageUnknown, true, "late confirmation cannot prove the preceding interval");
  assert.ok(confirmed.details.coverageGaps[0].resumedAt !== undefined);
});

test("a coverage-only push retries synchronous delivery failure without duplicate warnings", { timeout: 15_000 }, async t => {
  let attempts = 0;
  const s = await session(t, () => "setInterval(()=>{},1000)", () => {
    if (++attempts === 1) throw new Error("fixture synchronous delivery failure");
  });
  const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context", match: "EVENT" })).details.capture.id;
  await eventually(() => s.messages.some(message => message.details?.coverageUnknown === true), 10_000);
  assert.equal(attempts, 2);
  assert.equal(s.messages.filter(message => message.details?.coverageUnknown === true).length, 1);
  await s.call({ action: "stop", captureId: id });
});

for (const match of [undefined, "DOES_NOT_MATCH"]) {
  test(`native push reports evicted evidence${match ? " even when no retained line matches" : " in its omitted count"}`, { timeout: 10_000 }, async t => {
    const s = await session(t, () => `
      console.log('[connected:test-udid]');
      for(let i=1;i<=25000;i++) console.log('ROW_'+i);
      setInterval(()=>{},1000);
    `);
    const id = (await s.call({ action: "syslog", device: "test-device", processName: "Review", push: "context", match })).details.capture.id;
    await s.call({ action: "wait", captureId: id, match: "ROW_25000", timeoutSeconds: 3 });
    await eventually(() => s.messages.some(message => message.details?.cursor === 25_001));
    const message = s.messages.find(message => message.details?.cursor === 25_001);
    assert.match(message.content, /5001 line\(s\).*not searched/);
    assert.match(message.content, /retained log files:/);
    assert.equal(message.details.evicted, 5_001);
    if (match) {
      assert.match(message.content, /matching output.*unknown/);
      assert.equal(message.details.shown, 0);
      assert.equal(message.details.omitted, 0);
    } else {
      assert.match(message.content, /24921 older dropped/);
      assert.equal(message.details.shown, 80);
      assert.equal(message.details.omitted, 24_921);
    }
  });
}
