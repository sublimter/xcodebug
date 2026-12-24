import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import xcodebug from "../index.ts";
import { mockPlatform, platformPreload } from "./platform-host.mjs";

async function host(t, platform, { clientPlatform = platform } = {}) {
  mockPlatform(t, clientPlatform);
  const root = await mkdtemp(join(tmpdir(), "xcodebug-platform-test-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const calls = join(root, "device-calls.jsonl");
  const requests = join(root, "feedback-requests.jsonl");
  await writeFile(join(root, ".xcodebug.json"), "invalid config: PRIVATE_PROJECT_SETTINGS");
  for (const name of ["gh", "xcrun", "xcodebuild", "idevicesyslog"]) {
    await writeFile(join(bin, name), `#!/usr/bin/env node
const fs = require('node:fs');
const name = ${JSON.stringify(name)}, args = process.argv.slice(2);
if (name === 'gh') {
  fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify({pid: process.pid, args}) + '\\n');
  if (args.some(value => value.startsWith('title=hold-'))) setInterval(() => {}, 1000);
  else console.log('https://github.com/sublimter/xcodebug/issues/73');
} else {
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({name, args}) + '\\n');
  if (name === 'xcrun' && args.includes('devices') && fs.existsSync(${JSON.stringify(join(root, "fail-devices"))})) {
    console.error('fixture discovery failed');
    process.exit(23);
  }
  setTimeout(() => console.log(args.includes('devices') ? '{"result":{"devices":[]}}' : 'fixture version'),
    name === 'xcodebuild' && fs.existsSync(${JSON.stringify(join(root, "slow-probe"))}) ? 150 : 0);
}
`, { mode: 0o755 });
  }
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  let tool, slash, child;
  const hooks = new Map(), messages = [], notifications = [], pending = new Map();
  xcodebug({ cwd: root, registerTool(value) { tool = value; }, registerCommand(_, value) { slash = value.handler; },
    on(name, handler) { hooks.set(name, handler); }, sendMessage(message) { messages.push(message); } });
  const ctx = { cwd: root, agentDir: join(root, "native"), hasUI: false,
    ui: { notify(message, level) { notifications.push({ message, level }); }, setStatus() {}, setWidget() {} } };
  const native = (args, context = ctx) => tool.execute("platform-test", args, undefined, undefined, context);
  t.after(async () => {
    try { await hooks.get("session_shutdown")?.(); } finally {
      if (child?.exitCode === null) {
        child.stdin.end();
        const exited = new Promise(resolve => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      }
      for (const entry of pending.values()) clearTimeout(entry.timer);
      process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    }
  });
  child = spawn("bun", ["--preload", platformPreload, new URL("../mcp/server.ts", import.meta.url).pathname], {
    cwd: root, env: { ...process.env, XCODEBUG_TEST_PLATFORM: platform, XCODEBUG_REQUIRE_PROJECT_CWD: "1",
      XCODEBUG_AGENT_DIR: join(root, "mcp") }, stdio: ["pipe", "pipe", "pipe"],
  });
  let id = 0, stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line), entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`MCP timeout: ${method}; ${stderr}`));
    }, 3_000);
    pending.set(requestId, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {},
    clientInfo: { name: `${clientPlatform}-client`, version: "1" } });
  const action = args => request("tools/call", { name: "xcodebug", arguments: args });
  const records = async () => (await readFile(requests, "utf8")).trim().split("\n").map(JSON.parse);
  const feedbackStarted = async title => {
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try {
        const found = (await records()).find(record => record.args.includes(`title=${title}`));
        if (found) return found;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      await delay(10);
    }
    assert.fail(`feedback did not start: ${title}`);
  };
  return { root, calls, request, action, native, slash, ctx, hooks, messages, notifications, records, feedbackStarted,
    endInput: () => child.stdin.end() };
}

for (const platform of ["linux", "win32"]) {
  test(`${platform} rejects Xcode actions before project access while keeping diagnostics and controls`, { timeout: 10_000 }, async t => {
    const h = await host(t, platform);
    const ui = { ...h.ctx, hasUI: true };
    await h.hooks.get("session_start")({}, ui);
    await h.hooks.get("session_start")({}, ui);
    const warnings = h.notifications.filter(entry => entry.level === "warning");
    assert.equal(warnings.length, 1, "repeated session starts must not spam the user");
    const { contents: [resource] } = await h.request("resources/read", { uri: "xcodebug://capabilities" });
    const hostInfo = JSON.parse(resource.text);
    assert.equal(hostInfo.platform, platform);
    assert.equal(hostInfo.xcodeAvailable, false);
    assert.deepEqual(hostInfo.targets, []);
    assert.match(warnings[0].message, new RegExp(platform));
    const tools = (await h.request("tools/list")).tools;
    assert.match(tools.find(tool => tool.name === "xcodebug").description, new RegExp(platform));
    for (const action of ["devices", "changes", "build", "buildStatus", "install", "launch", "syslog", "terminate", "restart"]) {
      const native = await h.native({ action, workspace: "/missing-project" });
      assert.equal(native.isError, true);
      assert.deepEqual(native.details, { ...native.details, code: "unsupported_platform", platform, action, requiredPlatform: "darwin", retryable: false });
      const mcp = await h.action({ action, cwd: "/missing-project" });
      assert.equal(mcp.isError, true);
      assert.deepEqual(mcp.structuredContent, { ...native.details, text: mcp.content[0].text });
    }
    await h.slash("launch scheme=Missing", h.ctx);
    assert.equal(h.messages.at(-1).details.isError, true);
    assert.match(h.messages.at(-1).content, /macOS \+ Xcode/);
    for (const invoke of [h.native, h.action]) {
      const doctor = await invoke({ action: "doctor" });
      assert.notEqual(doctor.isError, true, doctor.content[0].text);
      assert.equal(doctor.details.platform, platform);
      assert.equal(doctor.details.macOSAvailable, false);
      assert.equal(doctor.details.shellAvailable, platform === "linux");
      assert.doesNotMatch(doctor.content[0].text, /PRIVATE_PROJECT_SETTINGS/);
      assert.notEqual((await invoke({ action: "status" })).isError, true);
      const history = await invoke({ action: "history" });
      assert.deepEqual(history.details.runs, []);
      assert.notEqual((await invoke({ action: "stop" })).isError, true);
    }
    const overrides = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.endsWith("_CODING_AGENT_DIR")));
    for (const name of Object.keys(overrides)) delete process.env[name];
    try {
      const context = { ...h.ctx, agentDir: undefined };
      const diagnostic = await h.native({ action: "doctor" }, context);
      assert.notEqual(diagnostic.isError, true);
      assert.equal(diagnostic.details.platform, platform);
      assert.match(diagnostic.content[0].text, /log dir: unavailable.*cannot locate the agent directory/);
      const history = await h.native({ action: "history" }, context);
      assert.equal(history.isError, true);
      assert.equal(history.details.phase, "history");
      assert.match(history.content[0].text, /cannot locate the agent directory/);
    } finally { Object.assign(process.env, overrides); }
    const created = await h.action({ action: "feedback", title: "Platform report", body: "Explicit body" });
    assert.equal(created.isError, false, created.content[0].text);
    assert.match(created.content[0].text, /issues\/73/);
    const [record] = await h.records();
    assert.ok(record.args.includes("title=Platform report") && record.args.includes("body=Explicit body"));
    await assert.rejects(access(h.calls), { code: "ENOENT" }, "neither rejection nor doctor may probe Xcode/device CLIs");
  });

  test(`${platform} cleanup is cwd-free, read-only by default and confined to the current storage root`, { timeout: 10_000 }, async t => {
    const h = await host(t, platform);
    const name = "build-MyApp-2026-10-10_04-30-50-456-abc123.log";
    const old = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);
    const paths = {};
    for (const storage of ["native", "mcp", "unrelated"]) {
      const directory = join(h.root, storage, "logs", "xcodebug");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      paths[storage] = join(directory, name);
      await writeFile(paths[storage], `private fixture ${storage}\n`, { mode: 0o600 });
      await utimes(paths[storage], old, old);
    }
    const tools = (await h.request("tools/list")).tools;
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["xcodebug", "xcodebug_command", "xcodebug_ui"]);
    const marker = join(h.root, "cleanup-command");
    const invalid = [{ action: "cleanup", apply: true, command: `touch '${marker}'` },
      { action: "cleanup", apply: true, profile: "selected" }, { action: "cleanup", apply: true, captureId: "all" },
      { action: "cleanup", apply: true, workspace: h.root }, { action: "stop", apply: true }];
    for (const args of invalid) {
      await assert.rejects(h.native(args), /invalid arguments \(no action started\)/);
      const rejected = await h.action(args);
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /invalid arguments \(no action started\)/);
    }
    for (const [storage, invoke] of [["native", h.native], ["mcp", h.action]]) {
      const preview = await invoke({ action: "cleanup", scope: "logs" });
      assert.notEqual(preview.isError, true, preview.content[0].text);
      assert.equal(preview.details.action, "cleanup");
      assert.equal(preview.details.storage.apply, false);
      assert.equal(preview.details.storage.logs.eligible, 1);
      assert.equal(preview.details.storage.logs.removed, 0);
      assert.equal(await readFile(paths[storage], "utf8"), `private fixture ${storage}\n`);
      if (storage === "mcp") {
        assert.equal(preview.structuredContent.phase, "cleanup");
        assert.deepEqual(preview.structuredContent.storage, preview.details.storage);
        const text = await h.request("tools/call", { name: "xcodebug_command", arguments: {
          args: "cleanup", cwd: h.root,
        } });
        assert.notEqual(text.isError, true, text.content[0].text);
        assert.equal(text.structuredContent.storage.apply, false);
        assert.equal(text.structuredContent.storage.logs.eligible, 1);
      }
      const applied = await invoke({ action: "cleanup", scope: "logs", apply: true, ...(storage === "mcp" ? { cwd: h.root } : {}) });
      assert.notEqual(applied.isError, true, applied.content[0].text);
      assert.equal(applied.details.storage.apply, true);
      assert.equal(applied.details.storage.logs.removed, 1);
      if (storage === "mcp") assert.deepEqual(applied.structuredContent.storage, applied.details.storage);
      await assert.rejects(access(paths[storage]), { code: "ENOENT" });
      assert.equal(await readFile(paths.unrelated, "utf8"), "private fixture unrelated\n", "cleanup must not scan another storage root");
    }
    await assert.rejects(access(marker), { code: "ENOENT" });
    await assert.rejects(access(h.calls), { code: "ENOENT" }, "cleanup must not discover projects or invoke device/Xcode tools");
    assert.equal(await readFile(join(h.root, ".xcodebug.json"), "utf8"), "invalid config: PRIVATE_PROJECT_SETTINGS");
  });

  test(`${platform} rejects unsupported requests without queueing behind feedback and still cleans stop`, { timeout: 10_000 }, async t => {
    const h = await host(t, platform);
    let nativeSettled = false;
    const nativeRunning = h.native({ action: "feedback", title: "hold-native" }).finally(() => { nativeSettled = true; });
    void nativeRunning.catch(() => {});
    const nativeProcess = await h.feedbackStarted("hold-native");
    const nativeBlocked = await h.native({ action: "launch" });
    assert.equal(nativeBlocked.details.code, "unsupported_platform");
    assert.equal(nativeSettled, false, "a rejected action must not wait for or cancel active feedback");
    const marker = join(h.root, "command-ran");
    const stopArgs = platform === "win32" ? { action: "stop", command: `touch '${marker}'` } : { action: "stop" };
    const nativeStopped = await h.native(stopArgs);
    assert.equal((await nativeRunning).isError, true);
    assert.throws(() => process.kill(nativeProcess.pid, 0), { code: "ESRCH" });
    assert.equal(platform === "win32" ? nativeStopped.details.primary.cancelledOperations : nativeStopped.details.cancelledOperations, 1);
    if (platform === "win32") assert.equal(nativeStopped.details.command.code, "unsupported_shell");
    let mcpSettled = false;
    const running = h.action({ action: "feedback", title: "hold-mcp" }).finally(() => { mcpSettled = true; });
    void running.catch(() => {});
    const mcpProcess = await h.feedbackStarted("hold-mcp");
    const blocked = await h.action({ action: "launch", cwd: "/missing-project" });
    assert.equal(blocked.structuredContent.code, "unsupported_platform");
    assert.equal(mcpSettled, false, "platform errors must bypass the MCP execution queue");
    const stopped = await h.action(stopArgs);
    assert.equal((await running).isError, true);
    assert.throws(() => process.kill(mcpProcess.pid, 0), { code: "ESRCH" });
    if (platform === "win32") {
      assert.deepEqual(stopped.structuredContent, { ...stopped.structuredContent, code: "unsupported_shell", platform, action: "stop", requiredShell: "/bin/sh", phase: "stop", retryable: false });
      assert.equal(stopped.details.primary.cleanupPending === true, false);
      const unavailable = await h.action({ action: "await", command: `touch '${marker}'`, cwd: "/missing-project" });
      assert.equal(unavailable.structuredContent.code, "unsupported_shell");
      const noProjectNeeded = await h.action({ action: "stop", command: `touch '${marker}'`, cwd: "/missing-project" });
      assert.equal(noProjectNeeded.structuredContent.code, "unsupported_shell");
      await assert.rejects(access(marker), { code: "ENOENT" });
    } else {
      const executed = await h.action({ action: "await", command: `printf done > '${marker}'; exit 7`, cwd: h.root });
      assert.equal(executed.isError, true);
      assert.equal(executed.details.exitCode, 7);
      assert.equal(await readFile(marker, "utf8"), "done");
    }
    await assert.rejects(access(h.calls), { code: "ENOENT" });
  });
}

test("a Windows client can use Xcode actions on a Mac MCP execution host", { timeout: 8_000 }, async t => {
  const h = await host(t, "darwin", { clientPlatform: "win32" });
  const result = await h.action({ action: "devices" });
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.deepEqual(result.details.devices, []);
  assert.equal(result.structuredContent.phase, "device");
  assert.equal(result.structuredContent.diagnostics.physical, 0);
  await rm(join(h.root, ".xcodebug.json"));
  const missing = await h.action({ action: "install", cwd: h.root, device: "missing", appPath: "Probe.app" });
  assert.equal(missing.isError, true);
  assert.deepEqual(missing.structuredContent, { action: "install", phase: "device", retryable: false,
    requestedTarget: { device: "missing", appPath: "Probe.app" }, text: missing.content[0].text });
  const calls = (await readFile(h.calls, "utf8")).trim().split("\n").map(JSON.parse);
  const { resources } = await h.request("resources/list", {});
  assert.ok(resources.some(resource => resource.uri === "xcodebug://capabilities"));
  const { contents: [resource] } = await h.request("resources/read", { uri: "xcodebug://capabilities" });
  const hostInfo = JSON.parse(resource.text);
  assert.equal(hostInfo.platform, "darwin");
  assert.equal(hostInfo.xcodeAvailable, true);
  assert.equal(hostInfo.xcodeVersion, "fixture version");
  assert.deepEqual(hostInfo.targets, ["physical-ios-usb"]);
  assert.equal(hostInfo.diagnostics.physical, 0);
  assert.equal(calls[0].name, "xcrun");
});

test("capture selection and device discovery failures are structured on both surfaces", { timeout: 8_000 }, async t => {
  const h = await host(t, "darwin");
  const missing = { action: "logs", captureId: "missing" };
  const expected = { action: "logs", phase: "logs", retryable: false, requestedTarget: { captureId: "missing" } };
  const rpc = await h.action(missing);
  assert.equal(rpc.isError, true);
  assert.deepEqual(rpc.structuredContent, { ...expected, text: rpc.content[0].text });
  await h.slash("logs captureId=missing", h.ctx);
  const message = h.messages.at(-1);
  assert.equal(message.details.isError, true);
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(message.details[key], value);
  await writeFile(join(h.root, "fail-devices"), "");
  const discovery = await h.action({ action: "devices" });
  assert.equal(discovery.isError, true);
  assert.deepEqual(discovery.structuredContent, { action: "devices", phase: "device", retryable: false, exitCode: 23, timedOut: false,
    text: discovery.content[0].text });
  assert.match(discovery.content[0].text, /fixture discovery failed/);
});

test("MCP capabilities reply survives a client closing stdin", { timeout: 8_000 }, async t => {
  const h = await host(t, "darwin");
  await writeFile(join(h.root, "slow-probe"), "");
  const reply = h.request("resources/read", { uri: "xcodebug://capabilities" });
  h.endInput();
  const { contents: [resource] } = await reply;
  assert.equal(JSON.parse(resource.text).xcodeVersion, "fixture version");
});
