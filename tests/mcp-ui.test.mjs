import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { platformPreload } from "./platform-host.mjs";

// Exercise real stdio and child pipes; device CLIs are fake and feedback cannot leave the fixture.
test("UI snapshots show operation phases and resume live capture between actions", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-ui-test-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gh"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh fixture"; exit 0; fi\nprintf "Unexpected GitHub operation in UI fixture\\n" >&2\nexit 64\n', { mode: 0o755 });
  const device = { identifier: "test-device", properties: {
    hardware: { udid: "test-udid", reality: "physical" },
    connection: { state: "connected", transportType: "wired" }, state: { name: "Test" },
  } };
  await writeFile(join(bin, "xcrun"), `#!/bin/sh
case " $* " in
  *" device install app "*)
    touch '${root}/install-started'
    while [ ! -f '${root}/install-release' ]; do /bin/sleep 0.05; done
    exit 0 ;;
  *" device info apps "*)
    printf '%s\\n' '{"result":{"apps":[{"bundleIdentifier":"test.probe","url":"file:///private/X/Probe.app/"}]}}'
    exit 0 ;;
  *" device info processes "*)
    if [ -f '${root}/console-app-pid' ]; then
      printf '{"result":{"runningProcesses":[{"executable":"file:///private/X/Probe.app/Probe","processIdentifier":%s}]}}\\n' "$(/bin/cat '${root}/console-app-pid')"
    else
      printf '%s\\n' '{"result":{"runningProcesses":[]}}'
    fi
    exit 0 ;;
  *" device process launch "*)
    result_file=''
    while [ "$#" -gt 1 ]; do
      if [ "$1" = --json-output ]; then result_file="$2"; break; fi
      shift
    done
    echo launched >> '${root}/console-launches'
    launch_count=$(/usr/bin/wc -l < '${root}/console-launches' | /usr/bin/tr -d ' ')
    app_pid=$((1233 + launch_count))
    printf '%s\\n' "$app_pid" > '${root}/console-app-pid'
    write_launch_result() {
      if [ -n "$result_file" ]; then
        printf '{"info":{"commandType":"devicectl.device.process.launch","outcome":"success"},"result":{"process":{"processIdentifier":%s,"executable":"/private/X/Probe.app/Probe"}}}\\n' "$app_pid" > "$result_file"
      fi
    }
    trap '/bin/rm -f "${root}/console-app-pid"; write_launch_result; exit 0' TERM
    if [ -f '${root}/quiet-console' ]; then
      printf '%s\\n' 'Launched application with test.probe bundle identifier.' 'Waiting for the application to terminate…'
      while [ -f '${root}/quiet-console' ]; do
        if [ -f '${root}/drop-console' ]; then
          /bin/rm '${root}/drop-console'
          write_launch_result
          exit 0
        fi
        /bin/sleep 0.05
      done
    fi
    printf '2026-12-09 19:01:53.159708+0800 Probe[%s:1] [xcodebug] App log from fixture\\n' "$app_pid" >&2
    exec /bin/sleep 120 ;;
esac
printf '%s\\n' '${JSON.stringify({ result: { devices: [device] } })}'
`, { mode: 0o755 });
  await writeFile(join(bin, "xcodebuild"), `#!/bin/sh
if [ "$1" = "-version" ]; then echo 'Xcode fake'; exit 0; fi
products=''
objects=''
settings=false
for argument do
  case "$argument" in
    BUILD_DIR=*) products=\${argument#BUILD_DIR=} ;;
    OBJROOT=*) objects=\${argument#OBJROOT=} ;;
    -showBuildSettings) settings=true ;;
  esac
done
if $settings; then
  printf '[{"buildSettings":{"PRODUCT_TYPE":"com.apple.product-type.application","PLATFORM_NAME":"iphoneos","TARGET_BUILD_DIR":"%s/Debug-iphoneos","WRAPPER_NAME":"UIProbe.app","PRODUCT_BUNDLE_IDENTIFIER":"test.probe","OBJROOT":"%s"}}]\\n' "$products" "$objects"
  exit 0
fi

touch '${root}/build-started'
printf 'CompileC UIProbe\\n'
while [ ! -f '${root}/build-release' ]; do /bin/sleep 0.05; done
printf '** BUILD FAILED **\\n' >&2
exit 65
`, { mode: 0o755 });
  await writeFile(join(bin, "idevicesyslog"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'idevicesyslog fake'; exit 0; fi
if [ "$4" = QuietProbe ]; then
  if [ ! -f '${root}/drop-syslog' ]; then
    touch '${root}/quiet-syslog-started'
    while [ ! -f '${root}/drop-syslog' ]; do /bin/sleep 0.05; done
    exit 0
  fi
  touch '${root}/quiet-syslog-started'
  exec /bin/sleep 120
fi
n=0
while :; do
  n=$((n + 1))
  /usr/bin/printf 'UI heartbeat %s\\n' "$n"
  /bin/sleep 0.1
done
`, { mode: 0o755 });
  // Left by servers that were killed before they could remove their own file.
  // No process has this pid; the test's own pid stands for a server still running.
  const deadFile = join(root, "ui", "2147483646.json");
  const liveFile = join(root, "ui", `${process.pid}.json`);
  await mkdir(join(root, "ui"));
  await Promise.all([deadFile, liveFile].map(path => writeFile(path, '{"rows":["left behind"],"seq":1}')));
  const syslogScript = await readFile(join(bin, "idevicesyslog"), "utf8");
  const bun = execFileSync("which", ["bun"], { encoding: "utf8" }).trim();
  const child = spawn(bun, ["--preload", platformPreload, new URL("../mcp/server.ts", import.meta.url).pathname], {
    cwd: root, env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, XCODEBUG_AGENT_DIR: root, XCODEBUG_TEST_PLATFORM: "darwin" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let id = 0;
  let stderr = "";
  const pending = new Map();
  const notifications = [];
  child.stderr.on("data", chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id !== undefined) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    } else notifications.push(message);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`timed out: ${method}; ${stderr}`)); }, 12_000);
    pending.set(requestId, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  const action = (args, token) => request("tools/call", {
    name: "xcodebug", arguments: args, ...(token ? { _meta: { progressToken: token } } : {}),
  });
  const snapshot = async () => JSON.parse((await request("tools/call", { name: "xcodebug_ui", arguments: {} })).content[0].text);
  const waitForSnapshot = async predicate => {
    const deadline = Date.now() + 12_000;
    let latest;
    while (Date.now() < deadline) {
      latest = await snapshot();
      if (predicate(latest)) return latest;
      await delay(25);
    }
    assert.fail(`snapshot did not reach expected state: ${JSON.stringify(latest)}`);
  };
  const waitForStart = async name => {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try { await access(join(root, name)); return; } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await delay(25);
    }
    assert.fail(`fixture did not start: ${name}`);
  };
  t.after(async () => {
    await Promise.all(["install-release", "build-release", "command-release", "unicode-release"].map(name => writeFile(join(root, name), "")));
    try { await action({ action: "stop" }); } finally {
      child.stdin.end();
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once("exit", resolve));
        child.kill();
        await exited;
      }
      for (const entry of pending.values()) clearTimeout(entry.timer);
      await rm(root, { recursive: true, force: true });
    }
  });
  const { serverInfo } = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "ui-test", version: "1" } });
  const { tools } = await request("tools/list");
  await t.test("MCP validates the advertised schema before dispatching", async () => {
    const schema = tools.find(tool => tool.name === "xcodebug").inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties.absent && schema.properties.context && schema.properties.xcodebuildArgs);
    for (const invalid of [[], null, 1, { action: "status", typo: true }]) {
      const result = await action(invalid);
      assert.equal(result.isError, true);
      assert.ok(result.content[0].text.includes(serverInfo.version), result.content[0].text);
      assert.match(result.content[0].text, invalid?.typo ? /unknown.*typo/i : /object/i);
    }
  });
  await t.test("nullable MCP optionals leave defaults unset without erasing invalid explicit values", async () => {
    const schema = tools.find(tool => tool.name === "xcodebug").inputSchema;
    const optional = Object.fromEntries(Object.keys(schema.properties)
      .filter(key => !schema.required.includes(key)).map(key => [key, null]));
    const doctor = await action({ ...optional, action: "doctor" });
    assert.ok(!doctor.isError, doctor.content[0].text);
    assert.match(doctor.content[0].text, /Xcode fake/);
    for (const args of [
      { ...optional, action: "doctor", context: 0 },
      { ...optional, action: "doctor", cwd: "" },
      { ...optional, action: "doctor", typo: null },
      { ...optional, action: null },
    ]) {
      const rejected = await action(args);
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /invalid arguments \(no action started\)/);
    }
    await assert.rejects(access(join(root, "build-started")), { code: "ENOENT" });
    await assert.rejects(access(join(root, "install-started")), { code: "ENOENT" });
  });
  await t.test("native command text preserves shell quoting and the explicitly selected directory", async () => {
    const cwd = join(root, "native command project");
    await mkdir(cwd);
    const result = await request("tools/call", { name: "xcodebug_command", arguments: {
      args: `status cwd='${cwd}' timeoutSeconds=2 command="pwd > command-cwd; printf '%s\\n' 'two words'"`, cwd: root,
    } });
    assert.ok(!result.isError, result.content[0].text);
    assert.equal(result.structuredContent.action, "status");
    assert.equal(result.structuredContent.exitCode, 0);
    assert.match(result.structuredContent.text, /two words/);
    assert.equal((await readFile(join(cwd, "command-cwd"), "utf8")).trim(), await realpath(cwd));
  });
  await t.test("native command JSON uses MCP nullable defaults without accepting invalid input", async () => {
    const result = await request("tools/call", { name: "xcodebug_command", arguments: {
      args: JSON.stringify({ action: "status", cwd: null, timeoutSeconds: null, command: "printf 'json-command-complete\\n'" }), cwd: root,
    } });
    assert.ok(!result.isError, result.content[0].text);
    assert.match(result.structuredContent.text, /json-command-complete/);
    for (const args of ["[]", "{", 'status context=0 command="touch forbidden-native"', "status typo=null", 'feedback title="Invalid command" command="touch forbidden-native"']) {
      const rejected = await request("tools/call", { name: "xcodebug_command", arguments: { args, cwd: root } });
      assert.equal(rejected.isError, true, args);
      assert.match(rejected.content[0].text, /invalid arguments \(no action started\)/);
    }
    await assert.rejects(access(join(root, "forbidden-native")), { code: "ENOENT" });
  });
  await t.test("empty native command text attempts launch instead of querying status", async () => {
    const config = join(root, ".xcodebug.json");
    await writeFile(config, "{");
    try {
      const result = await request("tools/call", { name: "xcodebug_command", arguments: { args: "", cwd: root } });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.action, "launch");
      assert.match(result.structuredContent.text, /config|JSON/i);
    } finally { await rm(config); }
  });
  await t.test("MCP rejects missing and non-directory cwd before discovering parent config", async () => {
    const config = join(root, ".xcodebug.json");
    await writeFile(config, "{}");
    try {
      for (const cwd of [join(root, "missing"), config]) {
        const result = await action({ action: "doctor", cwd });
        assert.equal(result.isError, true, result.content[0].text);
        assert.match(result.content[0].text, /cwd.*existing directory/i);
      }
    } finally {
      await rm(config);
    }
  });
  await t.test("MCP uses the same directory for config discovery and shell commands", async () => {
    const project = await realpath(root);
    const parent = join(project, "linked-project");
    const actual = join(parent, "subdir");
    const alias = join(project, "alias");
    const config = join(parent, ".xcodebug.json");
    await mkdir(actual, { recursive: true });
    await writeFile(config, "{}");
    await symlink(actual, alias);

    const ambiguous = await action({ action: "await", cwd: `${alias}/..`, command: "/bin/pwd -P" });
    assert.equal(ambiguous.isError, true, ambiguous.content[0].text);
    assert.match(ambiguous.content[0].text, /cwd.*ambiguous/i);

    const doctor = await action({ action: "doctor", cwd: alias });
    assert.ok(doctor.content[0].text.split("\n").includes(`config: ${config}`), doctor.content[0].text);
    const command = await action({ action: "await", cwd: alias, command: "/bin/pwd -P" });
    assert.equal(command.details.exitCode, 0, command.content[0].text);
    assert.ok(command.content[0].text.split("\n").includes(actual), command.content[0].text);
  });
  const [entry] = tools.find(tool => tool.name === "xcodebug_ui")._meta["openai/ui"].entrypoints;
  assert.equal(entry.type, "statusline");
  const statusline = async state => {
    const { contents: [resource] } = await request("resources/read", {
      uri: entry.resourceUri,
      ...(state ? { _meta: { "com.openai/codex-statusline-state": state } } : {}),
    });
    assert.equal(resource.mimeType, "application/json");
    return JSON.parse(resource.text);
  };
  const codexState = {
    config: { statusline_items: ["model-with-reasoning", "current-dir", "context-remaining", "fast-mode"] },
    thread: {
      model: { display_name: "GPT-Test", reasoning_level: "high", service_tier: "normal" },
      workspace: { cwd: join(homedir(), "project") },
      usage: { context: { used_percentage: 25 } },
    },
  };
  const defaultFooter = "GPT-Test high · ~/project · Context 75% left · Standard";
  assert.equal(await statusline(codexState), defaultFooter);
  assert.equal(await statusline(), null);
  await t.test("idle footer omits unconfirmed or unnamed service tiers without losing other fields", async () => {
    for (const serviceTier of [undefined, "fast"]) {
      const state = { ...codexState, thread: { ...codexState.thread,
        model: { ...codexState.thread.model, service_tier: serviceTier },
      } };
      assert.equal(await statusline(state), "GPT-Test high · ~/project · Context 75% left");
    }
  });
  await t.test("idle restoration follows each native snapshot and omits unknown context usage", async () => {
    const nextState = {
      config: { statusline_items: ["fast-mode", "context-remaining", "current-dir", "model-with-reasoning"] },
      thread: { ...codexState.thread,
        model: { display_name: "GPT-Other", reasoning_level: "low", service_tier: "fast", service_tier_display_name: "Fast" },
        usage: { context: {} },
      },
    };
    assert.equal(await statusline(nextState), "Fast · ~/project · GPT-Other low fast");
  });
  // The mod reads this file between tool calls; it must say what xcodebug_ui says.
  const { file } = await snapshot();
  const published = async () => JSON.parse(await readFile(file, "utf8"));
  await t.test("the snapshot file exists before anything is painted", async () => {
    assert.ok(file.startsWith(root), `expected a file under the agent dir, got ${file}`);
    assert.deepEqual((await published()).rows, []);
  });
  await t.test("a killed server's file is removed, a running server's is kept", async () => {
    await assert.rejects(access(deadFile), { code: "ENOENT" });
    await access(liveFile);
  });
  await t.test("standalone install publishes its phase and clears after success", async () => {
    const idle = await published();
    const installing = action({ action: "install", device: "test-device", appPath: "/test/Probe.app" });
    try {
      await waitForStart("install-started");
      const duringInstall = await snapshot();
      assert.ok(duringInstall.rows.some(row => row.includes("installing on Test")), JSON.stringify(duringInstall));
      assert.match(duringInstall.live.status, /installing on Test/);
      assert.equal(duringInstall.live.rows, undefined);
      const onDisk = await published();
      assert.ok(onDisk.rows.some(row => row.includes("installing on Test")), JSON.stringify(onDisk));
      assert.deepEqual(onDisk.live, duringInstall.live);
      assert.ok(onDisk.seq > idle.seq, "each repaint must advance seq, so a reader can tell a live file from a frozen one");
    } finally {
      await writeFile(join(root, "install-release"), "");
      assert.equal((await installing).isError, false);
    }
    assert.deepEqual((await snapshot()).rows, []);
    assert.deepEqual((await published()).rows, []);
    assert.equal(await statusline(codexState), defaultFooter);
  });
  await t.test("a lone push-off bridge stays reconnecting through a retry and resumes idle repainting", async () => {
    const executable = join(bin, "idevicesyslog");
    try {
      const started = await action({ action: "syslog", device: "test-device", processName: "QuietProbe", push: "off" });
      assert.ok(!started.isError, started.content[0].text);
      assert.match(started.content[0].text, /connection.*not yet confirmed/);
      await waitForStart("quiet-syslog-started");
      await rm(executable);
      await writeFile(join(root, "drop-syslog"), "");
      const reconnecting = await waitForSnapshot(value => /reconnecting/.test(value.live.status ?? ""));
      assert.equal(reconnecting.live.rows, undefined);
      await delay(1_100);
      const pending = await snapshot();
      assert.match(pending.live.status, /reconnecting/);
      assert.ok(pending.seq > reconnecting.seq, "the ticker must survive a gap longer than a second");
      await writeFile(executable, syslogScript, { mode: 0o755 });
      const resumed = await waitForSnapshot(value => /capturing/.test(value.live.status ?? "") && value.seq > pending.seq);
      assert.equal(resumed.live.rows, undefined, "bridge diagnostics are not application logs");
      await waitForSnapshot(value => value.seq > resumed.seq);
      await action({ action: "stop" });
      assert.deepEqual((await snapshot()).live, {});
      assert.deepEqual((await published()).rows, []);

      // Stop a second bridge during backoff, then restore the CLI: no retry may outlive stop.
      await rm(join(root, "drop-syslog"));
      await rm(join(root, "quiet-syslog-started"));
      const stopping = await action({ action: "syslog", device: "test-device", processName: "QuietProbe", push: "off" });
      assert.ok(!stopping.isError, stopping.content[0].text);
      await waitForStart("quiet-syslog-started");
      await rm(executable);
      await writeFile(join(root, "drop-syslog"), "");
      await waitForSnapshot(value => /reconnecting/.test(value.live.status ?? ""));
      await action({ action: "stop" });
      await rm(join(root, "quiet-syslog-started"));
      await writeFile(executable, syslogScript, { mode: 0o755 });
      await delay(1_100);
      assert.deepEqual((await snapshot()).live, {});
      assert.deepEqual((await published()).rows, []);
      await assert.rejects(access(join(root, "quiet-syslog-started")), { code: "ENOENT" });
    } finally {
      await writeFile(executable, syslogScript, { mode: 0o755 });
      await action({ action: "stop" });
      await rm(join(root, "drop-syslog"), { force: true });
    }
  });
  await t.test("Claude waits for App logs across bridge reconnects and clears on stop", async () => {
    const quietConsole = join(root, "quiet-console");
    await writeFile(quietConsole, "");
    try {
      // The prebuilt fixture has no Info.plist; provide its executable explicitly.
      const launched = await action({ action: "launch", device: "test-device", appPath: "/test/Probe.app",
        bundleId: "test.probe", processName: "Probe", dualChannel: false, terminateExisting: false });
      assert.ok(!launched.isError, launched.content[0].text);
      const quiet = await waitForSnapshot(value => value.rows.some(row => row.includes("Waiting for the application")));
      assert.match(quiet.live.status, /capturing/);
      assert.equal(quiet.live.rows, undefined);
      const syslog = await action({ action: "syslog", device: "test-device", processName: "QuietProbe", push: "off" });
      assert.ok(!syslog.isError, syslog.content[0].text);
      await waitForStart("quiet-syslog-started");
      for (const [mode, captureId] of [["syslog", syslog.details.capture.id], ["console", launched.details.capture.id]]) {
        const message = `[xcodebug] ${mode} bridge reattached`;
        await writeFile(join(root, `drop-${mode}`), "");
        const deadline = Date.now() + 5_000;
        for (;;) {
          const logs = await action({ action: "logs", captureId, grep: message });
          if (logs.details?.total > 0) break;
          assert.ok(Date.now() < deadline, `${mode} bridge did not reattach: ${logs.content[0].text}`);
          await delay(25);
        }
        const { seq } = await snapshot();
        const reconnected = await waitForSnapshot(value => value.seq > seq);
        assert.match(reconnected.live.status, /capturing/);
        assert.equal(reconnected.live.rows, undefined, `${mode} diagnostics opened the App log band`);
      }
      await rm(quietConsole);
      const logging = await waitForSnapshot(value => value.live.rows?.some(row => row.includes("[xcodebug] App log from fixture")));
      assert.doesNotMatch(logging.live.rows.join("\n"), /Launched application|Waiting for the application|bridge reattached/);
    } finally {
      await action({ action: "stop" });
      await Promise.all([quietConsole, join(root, "drop-syslog"), join(root, "drop-console")].map(path => rm(path, { force: true })));
    }
    assert.deepEqual((await snapshot()).live, {});
  });
  await t.test("async syslog exec failure rejects a primary but only warns a confirmed app launch", async () => {
    const executable = join(bin, "idevicesyslog");
    const before = await action({ action: "status" });
    await rm(executable);
    try {
      const failed = await action({ action: "syslog", device: "test-device", processName: "QuietProbe", push: "off" });
      assert.equal(failed.isError, true);
      assert.match(failed.content[0].text, /ENOENT|Executable not found/);
      assert.doesNotMatch(failed.content[0].text, /syslog capture started/);
      const launched = await action({ action: "launch", device: "test-device", appPath: "/test/Probe.app",
        bundleId: "test.probe", processName: "Probe", push: "off" });
      assert.ok(!launched.isError, launched.content[0].text);
      assert.match(launched.content[0].text, /syslog channel unavailable:.*(?:ENOENT|Executable not found)/);
      assert.match(launched.content[0].text, /launched test\.probe/);
      await delay(1_100);
      const status = await action({ action: "status" });
      assert.equal(status.details.summary.syslog, before.details.summary.syslog, "failed startup must not register a new syslog capture or retry");
      assert.equal(status.details.summary.running, 1, "the confirmed console launch must remain live");
    } finally {
      await action({ action: "stop" });
      await writeFile(executable, syslogScript, { mode: 0o755 });
    }
    assert.deepEqual((await snapshot()).live, {});
  });
  await t.test("a long command stays within the Codex text budget and executes unchanged", async () => {
    const command = `: > command-started; while [ ! -f command-release ]; do sleep 0.05; done; printf 'command-complete\\n' # ${"🚀".repeat(4500)}`;
    const running = action({ action: "status", command });
    try {
      await waitForStart("command-started");
      const footer = await statusline(codexState);
      assert.match(footer, /command:/);
      assert.doesNotMatch(footer, /GPT-Test|Context 75% left/);
      assert.ok(Buffer.byteLength(footer, "utf8") <= 16 * 1024, "Codex rejects trees over its UTF-8 text budget");
      assert.equal(footer, footer.toWellFormed());
      assert.ok(footer.includes("🚀"), "valid emoji pairs must survive preview normalization");
      assert.ok((await snapshot()).status.includes(command), "only the Codex preview is shortened");
    } finally {
      await writeFile(join(root, "command-release"), "");
      const result = await running;
      assert.ok(!result.isError);
      assert.match(result.content[0].text, /command-complete/);
    }
    assert.equal(await statusline(), null);
    assert.equal(await statusline(codexState), defaultFooter);
  });
  await t.test("normalizes malformed short status text", async () => {
    const malformed = String.fromCharCode(0xd800);
    const running = action({ action: "status", command: `: > unicode-started; while [ ! -f unicode-release ]; do sleep 0.05; done; printf 'unicode-complete\\n' # ${malformed}` });
    try {
      await waitForStart("unicode-started");
      const footer = await statusline();
      assert.equal(footer, footer.toWellFormed());
    } finally {
      await writeFile(join(root, "unicode-release"), "");
      assert.ok(!(await running).isError);
    }
    assert.equal(await statusline(), null);
  });
  await action({ action: "syslog", device: "test-device", processName: "Heartbeat", push: "off" }, "launch-token");
  const afterResponse = notifications.length;
  const first = await waitForSnapshot(value => value.rows.some(row => row.includes("UI heartbeat")));
  const second = await waitForSnapshot(value => JSON.stringify(value.rows) !== JSON.stringify(first.rows));
  assert.ok(second.rows.some(row => row.includes("UI heartbeat")), "idle repaints must retain captured logs");
  assert.equal(notifications.length, afterResponse, "closed progress tokens must not be reused for idle paints");

  await t.test("a build takes priority over capture and restores it after failure", async () => {
    const building = action({ action: "build", device: "test-device", project: join(root, "UIProbe.xcodeproj"), scheme: "UIProbe", force: true });
    try {
      await waitForStart("build-started");
      const duringBuild = await waitForSnapshot(value => /building|compil/i.test(value.live?.status ?? ""));
      assert.match(duringBuild.rows[0], /running/);
      assert.ok(duringBuild.rows.some(row => /building|compil/i.test(row)), JSON.stringify(duringBuild));
      assert.match(duringBuild.live.status, /building|compil/i);
      assert.equal(duringBuild.live.rows, undefined);
      const footer = await Promise.race([statusline(), delay(700).then(() => { throw new Error("statusline was blocked by build"); })]);
      assert.match(footer, /building|compil/i);
    } finally {
      await writeFile(join(root, "build-release"), "");
      assert.equal((await building).isError, true);
    }
    const afterBuild = await snapshot();
    assert.match(afterBuild.rows[0], /capturing/);
    assert.ok(afterBuild.rows.some(row => row.includes("UI heartbeat")));
  });

  await t.test("cancelling install restores the existing capture display", async () => {
    await rm(join(root, "install-started"));
    await rm(join(root, "install-release"));
    const requestId = id + 1;
    const installing = action({ action: "install", device: "test-device", appPath: "/test/Probe.app" });
    try {
      await waitForStart("install-started");
      assert.ok((await snapshot()).rows.some(row => row.includes("installing on Test")));
    } finally {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })}\n`);
      assert.equal((await installing).isError, true);
    }
    assert.match((await snapshot()).rows[0], /capturing/);
  });

  await t.test("cancellation reaches an install still queued behind another call", async () => {
    await rm(join(root, "install-started"));
    // A release file keeps a regression from stranding the fixture indefinitely.
    await writeFile(join(root, "install-release"), "");
    const waiting = action({ action: "wait", match: "NEVER_MATCH_THIS", timeoutSeconds: 1 });
    const requestId = id + 1;
    const installing = action({ action: "install", device: "test-device", appPath: "/test/Probe.app" });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })}\n`);
    await waiting;
    const cancelled = await installing;
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.structuredContent.action, "install");
    assert.equal(cancelled.structuredContent.cancelled, true);
    assert.equal(cancelled.structuredContent.retryable, false);
    await assert.rejects(access(join(root, "install-started")), { code: "ENOENT" });
    assert.match((await snapshot()).rows[0], /capturing/);
  });

  let waitSettled = false;
  const waiting = action({ action: "wait", match: "NEVER_MATCH_THIS", timeoutSeconds: 3 });
  waiting.finally(() => { waitSettled = true; });
  await delay(100);
  const duringWait = await Promise.race([snapshot(), delay(700).then(() => { throw new Error("UI read was blocked by wait"); })]);
  assert.equal(waitSettled, false);
  assert.ok(duringWait.rows.some(row => row.includes("UI heartbeat")));
  const footer = await Promise.race([statusline(codexState), delay(700).then(() => { throw new Error("statusline was blocked by wait"); })]);
  assert.match(footer, /capturing.* · UI heartbeat \d+$/);
  assert.doesNotMatch(footer, /\/xcodebug stop/);
  assert.match(duringWait.status, /\/xcodebug stop/);
  await waiting;
  await action({ action: "stop" });
  assert.deepEqual((await snapshot()).rows, [], "stopped captures must clear the band");
  assert.deepEqual((await published()).rows, [], "the file must clear with the band");
  assert.equal(await statusline(), null);
  assert.equal(await statusline(codexState), defaultFooter);
});

// Claude Code ends a stdio server with SIGINT, not by closing its stdin.
for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} removes the snapshot file`, { timeout: 15_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "xcodebug-ui-exit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const child = spawn("bun", [new URL("../mcp/server.ts", import.meta.url).pathname], {
      cwd: root, env: { ...process.env, XCODEBUG_AGENT_DIR: root }, stdio: ["pipe", "ignore", "inherit"],
    });
    t.after(() => child.kill("SIGKILL"));
    const file = join(root, "ui", `${child.pid}.json`);
    const deadline = Date.now() + 10_000;
    for (;;) {
      try { await access(file); break; } catch (error) {
        if (error.code !== "ENOENT" || Date.now() > deadline) throw error;
      }
      await delay(25);
    }
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill(signal);
    await exited;
    await assert.rejects(access(file), { code: "ENOENT" });
  });
}

// A capture's bridge is a child of the server. One whose app is quiet writes
// nothing, so it never learns that the pipe it would write to is closed, and it
// outlives a server that does not stop it.
const CALL = (args, id = 3) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "xcodebug", arguments: args } })}\n`;
// PID files are written by fixtures owned by this test. Never search all system
// processes by a shared command string: another test or user may run it too.
const fixturePid = async (root, name) => {
  const file = join(root, `${name}.pid`);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const pid = Number((await readFile(file, "utf8")).trim());
      if (Number.isSafeInteger(pid) && pid > 1) return pid;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    assert.ok(Date.now() < deadline, `fixture did not start: ${name}`);
    await delay(25);
  }
};
// Each fixture ends the server its own way. Commands record their own PIDs.
for (const [how, end, code] of [
  ["closing its stdin", async child => { child.stdin.end(); }, 0],
  ["closing its stdin with calls still queued", async child => {
    child.stdin.end(CALL({ action: "wait", match: "NEVER_LOGGED", timeoutSeconds: 1 }) +
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`);
  }, 0],
  ["SIGINT", async child => { child.kill("SIGINT"); }, 130],
  // The command of a call still running is a process group of its own.
  ["SIGINT during a call with another call queued", async (child, root, started, request) => {
    child.stdin.write(CALL({ action: "await", command: `'${join(root, "bin", "long-command")}'` }));
    started.push(await fixturePid(root, "command"));
    // The active request must settle before teardown, and this admitted request
    // must never start during that teardown or recreate session state afterward.
    child.stdin.write(CALL({ action: "await", command: `'${join(root, "bin", "queued-command")}'` }, 4));
    // A reply on the bypass route proves the preceding line was admitted while
    // the long command still holds the mutation queue.
    await request(5, "tools/call", { name: "xcodebug_ui", arguments: {} });
    child.kill("SIGINT");
  }, 130],
  // The client died with a call in flight: the reply to it has nowhere to go.
  ["a client that vanishes during a call", async (child, root, started) => {
    child.stdin.write(CALL({ action: "await", command: `'${join(root, "bin", "long-command")}'` }));
    started.push(await fixturePid(root, "command"));
    child.stdout.destroy();
    // EOF alone cannot identify a full disconnect. Force an immediate reply
    // through the out-of-band UI route so EPIPE exposes the vanished reader,
    // even though its stdin remains open and the command has not finished.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "xcodebug_ui", arguments: {} } })}\n`);
  }, 0],
]) {
  test(`${how} ends the server and what its calls started`, { timeout: 30_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "xcodebug-ui-end-"));
    const bin = join(root, "bin");
    await mkdir(bin);
    const device = { identifier: "test-device", properties: {
      hardware: { udid: "test-udid", reality: "physical" },
      connection: { state: "connected", transportType: "wired" }, state: { name: "Test" },
    } };
    await writeFile(join(bin, "xcrun"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ result: { devices: [device] } })}'\n`, { mode: 0o755 });
    await writeFile(join(bin, "idevicesyslog"), `#!/bin/sh\nprintf '%s' "$$" > '${root}/capture.pid'\nexec /bin/sleep 120\n`, { mode: 0o755 });
    for (const [name, marker] of [["long-command", "command"], ["queued-command", "queued"]]) {
      await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s' "$$" > '${root}/${marker}.pid'\nexec /bin/sleep 120\n`, { mode: 0o755 });
    }
    const child = spawn("bun", ["--preload", platformPreload, new URL("../mcp/server.ts", import.meta.url).pathname], {
      cwd: root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XCODEBUG_AGENT_DIR: root, XCODEBUG_TEST_PLATFORM: "darwin" },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let started = [];
    t.after(async () => {
      child.kill("SIGKILL");
      // Collect only fixture-owned PIDs, including one that started just before
      // an assertion failed. No process-name search is safe for test cleanup.
      for (const name of ["capture", "command", "queued"]) {
        try {
          const pid = Number((await readFile(join(root, `${name}.pid`), "utf8")).trim());
          if (Number.isSafeInteger(pid) && pid > 1) started.push(pid);
        } catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      for (const pid of new Set(started)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone, as it should be */ }
      }
      await rm(root, { recursive: true, force: true });
    });
    const lines = createInterface({ input: child.stdout });
    const replies = [];
    lines.on("line", line => { replies.push(JSON.parse(line)); });
    const request = (id, method, params) => {
      const { promise, resolve } = Promise.withResolvers();
      const onLine = line => {
        const message = JSON.parse(line);
        if (message.id !== id) return;
        lines.off("line", onLine);
        resolve(message.result);
      };
      lines.on("line", onLine);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return promise;
    };
    await request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "end-test", version: "1" } });
    const capture = await request(2, "tools/call", { name: "xcodebug", arguments: { action: "syslog", device: "test-device", processName: "Quiet" } });
    assert.ok(!capture.isError, capture.content[0].text);
    started.push(await fixturePid(root, "capture"));

    const { promise: exited, resolve: onClose } = Promise.withResolvers();
    child.once("close", onClose);
    await end(child, root, started, request);
    assert.equal(await Promise.race([exited, delay(10_000, "still running")]), code);
    if (how === "closing its stdin with calls still queued") {
      assert.deepEqual(replies.filter(reply => reply.id >= 3).map(reply => reply.id), [3, 4], "EOF must drain queued requests and flush their replies");
      assert.match(replies.find(reply => reply.id === 3).result.content[0].text, /timed out after 1s/, "half-close must let an admitted call finish naturally, not cancel it");
    }
    const deadline = Date.now() + 3_000;
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (started.some(alive) && Date.now() < deadline) await delay(25);
    assert.deepEqual(started.filter(alive), [], "nothing a call started may outlive the server");
    await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
  });
}

const stopFixture = async (t, hold, { marketplace = false } = {}) => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-mcp-stop-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const device = { identifier: "test-device", properties: {
    hardware: { udid: "test-udid", reality: "physical" },
    connection: { state: "connected", transportType: "wired" }, state: { name: "Test" },
  } };
  await mkdir(join(root, "Probe.app"));
  await mkdir(join(root, "held-project"));
  await writeFile(join(root, "Probe.app", "Info.plist"), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Probe</string><key>CFBundleIdentifier</key><string>test.probe</string></dict></plist>');
  await writeFile(join(bin, "xcrun"), `#!/bin/sh
case " $* " in
  *" list devices "*) printf '%s\\n' '${JSON.stringify({ result: { devices: [device] } })}' ;;
  *" device install app "*) exit 0 ;;
  *" device process terminate "*) echo "$*" >> '${root}/terminate-calls' ;;
  *" device info apps "*) printf '%s\\n' '{"result":{"apps":[{"bundleIdentifier":"test.probe","url":"file:///Probe.app/"}]}}' ;;
  *" device info processes "*)
    if [ -f '${root}/app-running' ]; then printf '%s\\n' '{"result":{"runningProcesses":[{"executable":"/Probe.app/Probe","processIdentifier":1234}]}}'
    else printf '%s\\n' '{"result":{"runningProcesses":[]}}'; fi ;;
  *" device process launch "*)
    result_file=''
    while [ $# -gt 1 ]; do
      [ "$1" = "--json-output" ] && result_file="$2"
      shift
    done
    printf '%s' "$$" > '${root}/console.pid'
    touch '${root}/app-running'
    trap 'touch "${root}/app-terminated"; rm -f "${root}/app-running"; printf "%s\\n" "{\\"result\\":{\\"process\\":{\\"processIdentifier\\":1234}}}" > "$result_file"; exit 0' TERM
    printf '2026-12-09 19:01:53.159708+0800 Probe[1234:1] app initialized\\n' >&2
    printf '%s\\n' 'Launched application with test.probe bundle identifier.' 'console ready'
    while :; do /bin/sleep 0.05; done ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  await writeFile(join(bin, "idevicesyslog"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'idevicesyslog fake'; exit 0; fi
printf '%s' "$$" > '${root}/capture.pid'
exec /bin/sleep 120
`, { mode: 0o755 });
  for (const [name, marker] of [["long-command", "command"], ["xcodebuild", "build"]]) {
    await writeFile(join(bin, name), `#!/bin/sh
if [ "$1" = "-version" ]; then echo 'Xcode fake'; exit 0; fi
printf '%s' "$$" > '${root}/${marker}.pid'
/bin/sh -c 'while [ ! -f "$1" ]; do /bin/sleep 0.05; done' fixture '${root}/release' &
printf '%s' "$!" > '${root}/${marker}-child.pid'
wait
printf '${marker}-completed\\n'
`, { mode: 0o755 });
  }
  await writeFile(join(bin, "queued-command"), `#!/bin/sh\nprintf '%s' "$$" > '${root}/queued.pid'\nprintf 'queued-completed\\n'\n`, { mode: 0o755 });
  const preload = join(root, "preload.mjs");
  await writeFile(preload, `
import fs from "node:fs";
import { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
const root = ${JSON.stringify(root)};
const originalKill = ChildProcess.prototype.kill;
ChildProcess.prototype.kill = function(signal) {
  if (this.spawnargs?.join(" ").includes("device process launch")) {
    fs.appendFileSync(root + "/console-signals", String(signal) + "\\n");
  }
  return originalKill.call(this, signal);
};
const hold = ${JSON.stringify(hold ?? "")};
if (hold) {
  const operation = hold === "preparation" ? "stat" : "writeFile";
  const original = fs.promises[operation];
  let held = false;
  fs.promises[operation] = async (path, ...args) => {
    const result = await original(path, ...args);
    if (!held && (hold === "preparation" ? String(path) === root + "/held-project" : String(path).endsWith("/owner.json"))) {
      held = true;
      fs.writeFileSync(root + "/io.pid", String(process.pid));
      while (!fs.existsSync(root + "/release-io")) await delay(10);
    }
    return result;
  };
  syncBuiltinESMExports();
}
`);
  const child = spawn("bun", ["--preload", platformPreload, "--preload", preload, new URL("../mcp/server.ts", import.meta.url).pathname], {
    cwd: marketplace ? join(root, "held-project") : root,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XCODEBUG_AGENT_DIR: root, XCODEBUG_TEST_PLATFORM: "darwin",
      XCODEBUG_REQUIRE_PROJECT_CWD: marketplace ? "1" : "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const replies = [];
  const pending = new Map();
  let id = 0;
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    replies.push(message);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });
  const exited = new Promise(resolve => child.once("close", resolve));
  const request = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(`timed out: ${method}; ${stderr}`));
    }, 20_000);
    pending.set(requestId, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  const action = args => request("tools/call", { name: "xcodebug", arguments: args });
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const assertStopped = async pids => {
    const deadline = Date.now() + 3_000;
    while (pids.some(alive) && Date.now() < deadline) await delay(25);
    assert.deepEqual(pids.filter(alive), [], "stop must settle every owned child, not just clear the UI");
  };
  t.after(async () => {
    child.kill("SIGKILL");
    for (const entry of pending.values()) clearTimeout(entry.timer);
    for (const marker of ["capture", "console", "command", "command-child", "build", "build-child", "queued"]) {
      try {
        const pid = Number((await readFile(join(root, `${marker}.pid`), "utf8")).trim());
        if (Number.isSafeInteger(pid) && pid > 1) {
          try { process.kill(pid, "SIGKILL"); } catch { /* fixture already exited */ }
        }
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stop-test", version: "1" } });
  return { root, bin, child, replies, exited, request, action, alive, assertStopped };
};

test("Marketplace rejects empty and relative storage before writing to the plugin cache", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-mcp-storage-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, "plugin");
  await mkdir(cache);
  const snapshot = (agentDir, marketplace = true) => spawnSync("bun", [new URL("../mcp/server.ts", import.meta.url).pathname], {
    cwd: cache, encoding: "utf8", timeout: 5_000,
    env: { ...process.env, HOME: root, XCODEBUG_REQUIRE_PROJECT_CWD: marketplace ? "1" : "0", XCODEBUG_AGENT_DIR: agentDir },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "xcodebug_ui", arguments: {} } }) + "\n",
  });
  for (const value of ["", ".data"]) {
    const result = snapshot(value);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /XCODEBUG_AGENT_DIR.*absolute path.*unset/);
  }
  assert.deepEqual(await readdir(cache), []);
  const defaults = snapshot(undefined);
  assert.equal(defaults.status, 0, defaults.stderr);
  await access(join(root, ".xcodebug", "ui"));
  const manual = snapshot(".data", false);
  assert.equal(manual.status, 0, manual.stderr);
  await access(join(cache, ".data", "ui"));
});

test("Marketplace device discovery and logs survive removal of the plugin working directory", { timeout: 10_000 }, async t => {
  const { root, bin, action } = await stopFixture(t, undefined, { marketplace: true });
  await rm(join(root, "held-project"), { recursive: true });
  await writeFile(join(bin, "idevicesyslog"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'idevicesyslog fake'; exit 0; fi
printf '%s' "$$" > '${root}/capture.pid'
/bin/pwd -P >/dev/null || exit 1
echo 'bridge ready'
exec /bin/sleep 120
`);
  const project = await realpath(root);
  const command = await action({ action: "await", cwd: project, command: "/bin/pwd -P" });
  assert.ok(command.content[0].text.split("\n").includes(project), command.content[0].text);
  const capture = await action({ action: "syslog", cwd: project, device: "test-device", processName: "Probe" });
  assert.ok(!capture.isError, capture.content[0].text);
  assert.ok(capture.details.capture.logFile.startsWith(join(root, "logs", "xcodebug") + "/"));
  await access(capture.details.capture.logFile);
  await assert.rejects(access(join(root, "held-project")), { code: "ENOENT" });
  const captureId = capture.details.capture.id;
  await action({ action: "wait", captureId, match: "bridge ready", timeoutSeconds: 2 });
  const logs = await action({ action: "logs", captureId });
  assert.match(logs.content[0].text, /bridge ready/);
  assert.doesNotMatch(logs.content[0].text, /getcwd|job-working-directory/);
  assert.match((await action({ action: "stop", captureId })).content[0].text, /stopped 1 capture/);
});

test("MCP changes=true remains read-only for structured and native launch requests", { timeout: 8_000 }, async t => {
  const { root, bin, request, action } = await stopFixture(t);
  const marker = join(root, "forbidden-command");
  for (const name of ["xcodebuild", "xcrun", "pod", "idevicesyslog"]) {
    await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s' '${name}' > '${marker}'\nexit 91\n`, { mode: 0o755 });
  }
  await writeFile(join(root, "Probe.swift"), "let probe = 1\n");
  await writeFile(join(root, "Podfile"), "# no pods\n");
  const snapshot = async () => JSON.parse((await request("tools/call", { name: "xcodebug_ui", arguments: {} })).content[0].text);
  const initial = await snapshot();
  await readFile(initial.file, "utf8");
  const before = (await readdir(root, { recursive: true })).sort();
  const native = args => request("tools/call", { name: "xcodebug_command", arguments: { args, cwd: root } });
  for (const actionName of ["launch", "build"]) {
    for (const run of [
      () => action({ action: actionName, changes: true, installPods: true, force: true, cwd: root }),
      () => native(`${actionName} changes=true installPods=true force=true`),
      () => native(JSON.stringify({ action: actionName, changes: true, installPods: true, force: true })),
    ]) {
      const result = await run();
      assert.notEqual(result.isError, true, result.content[0].text);
      assert.equal(result.structuredContent.action, "changes");
      assert.match(result.structuredContent.text, /rebuild needed:/);
      assert.deepEqual((await snapshot()).live, {});
    }
  }
  for (const run of [
    () => action({ action: "launch", changes: true, command: `touch '${marker}'`, cwd: root }),
    () => native(`launch changes=true command="touch '${marker}'"`),
  ]) {
    const result = await run();
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /read-only.*command/);
  }
  await assert.rejects(access(marker), { code: "ENOENT" });
  assert.deepEqual((await readdir(root, { recursive: true })).sort(), before, "dry runs must not create logs, cache or build products");
  assert.equal(await readFile(join(root, "Probe.swift"), "utf8"), "let probe = 1\n");
  assert.deepEqual((await snapshot()).rows, []);
});

test("native textual stop cancels both native and structured admitted work and settles children", { timeout: 30_000 }, async t => {
  const { root, bin, action, request, alive, assertStopped } = await stopFixture(t);
  const native = args => request("tools/call", { name: "xcodebug_command", arguments: { args, cwd: root } });
  const running = native(`await command="'${join(bin, "long-command")}'"`);
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const invalid = await native('stop context=0 command="touch forbidden-native-stop"');
  assert.equal(invalid.isError, true);
  assert.ok(pids.every(alive), "invalid native stop must not interrupt owned children");
  await assert.rejects(access(join(root, "forbidden-native-stop")), { code: "ENOENT" });
  const scoped = await native('stop captureId=""');
  assert.equal(scoped.isError, true);
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  const textual = native("devices");
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  const stopped = await native('{"action":"stop","captureId":null,"command":null}');
  assert.ok(!stopped.isError, stopped.content[0].text);
  assert.match(stopped.content[0].text, /cancel/i);
  assert.equal((await running).isError, true);
  for (const [result, actionName] of [[await queued, "await"], [await textual, "devices"]]) {
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.action, actionName);
    assert.equal(result.structuredContent.cancelled, true);
    assert.equal(result.structuredContent.retryable, false);
    assert.equal(result.structuredContent.text, result.content[0].text);
  }
  await assertStopped(pids);
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
  const next = await native('await command="printf usable-after-native-stop"');
  assert.ok(!next.isError, next.content[0].text);
  assert.match(next.structuredContent.text, /usable-after-native-stop/);
});

for (const operation of ["command", "build"]) {
  test(`bare stop interrupts a no-capture ${operation} and cancels admitted queued work`, { timeout: 30_000 }, async t => {
    const { root, bin, action, request, replies, assertStopped } = await stopFixture(t);
    const running = action(operation === "command"
      ? { action: "await", command: `'${join(bin, "long-command")}'` }
      : { action: "build", device: "test-device", project: join(root, "Probe.xcodeproj"), scheme: "Probe", force: true });
    const pids = await Promise.all([fixturePid(root, operation), fixturePid(root, `${operation}-child`)]);
    const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
    await request("tools/call", { name: "xcodebug_ui", arguments: {} });
    const stopped = await action({ action: "stop", captureId: null, command: null, cwd: null });
    assert.ok(!stopped.isError, stopped.content[0].text);
    assert.match(stopped.content[0].text, /cancel/i);
    assert.doesNotMatch(stopped.content[0].text, /nothing to stop/i);
    const interrupted = await running;
    assert.equal(interrupted.isError, true);
    assert.equal(interrupted.structuredContent.cancelled, true);
    assert.equal(interrupted.structuredContent.retryable, false);
    if (operation === "build") assert.match(interrupted.structuredContent.text, /build cancelled/);
    const cancelled = await queued;
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content[0].text, /cancel/i);
    await assertStopped(pids);
    await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
    const reusable = await action({ action: "await", command: "printf 'usable-again\\n'" });
    assert.ok(!reusable.isError, reusable.content[0].text);
    assert.match(reusable.content[0].text, /usable-again/);
    assert.ok(replies.every(reply => replies.filter(other => other.id === reply.id).length === 1), "each request must receive exactly one reply");
  });
}

test("invalid stop arguments have no cancellation side effects", { timeout: 30_000 }, async t => {
  const { root, bin, action, request, alive } = await stopFixture(t);
  const running = action({ action: "await", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  for (const invalid of [
    { keepApp: "yes" }, { captureId: 1 }, { typo: true }, { absent: true }, { context: 1 },
    { cwd: "relative" }, { cwd: 1 }, { cwd: join(root, "missing") }, { cwd: join(bin, "long-command") },
    { push: "context" }, { push: "wake" }, { push: "invalid" },
  ]) {
    const result = await action({ action: "stop", command: "printf forbidden > invalid-appended", ...invalid });
    assert.equal(result.isError, true, JSON.stringify(invalid));
    assert.ok(pids.every(alive), `invalid stop interrupted owned children: ${JSON.stringify(invalid)}`);
    await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
    await assert.rejects(access(join(root, "invalid-appended")), { code: "ENOENT" });
  }
  await writeFile(join(root, "release"), "");
  const completed = await running;
  assert.ok(!completed.isError, completed.content[0].text);
  assert.match(completed.content[0].text, /command-completed/);
  const following = await queued;
  assert.ok(!following.isError, following.content[0].text);
  assert.match(following.content[0].text, /queued-completed/);
  await fixturePid(root, "queued");
});

test("MCP pins termination before cwd preparation and queueing behind another request", async t => {
  const { root, request, action } = await stopFixture(t, "preparation");
  const app = await action({ action: "launch", build: false, appPath: join(root, "Probe.app"),
    device: "test-device", bundleId: "test.probe", processName: "Probe", dualChannel: false });
  assert.equal(app.details.capture.appPid, 1234);
  const other = await action({ action: "syslog", device: "test-device", processName: "Other" });
  const preparing = action({ action: "terminate", cwd: join(root, "held-project") });
  await fixturePid(root, "io");
  const queued = request("tools/call", { name: "xcodebug_command", arguments: { args: "terminate", cwd: root } });
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  const stopped = await action({ action: "stop", captureId: other.details.capture.id });
  await writeFile(join(root, "release-io"), "");
  assert.ok(!stopped.isError, stopped.content[0].text);
  for (const result of await Promise.all([preparing, queued])) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /selection changed/i);
  }
  await assert.rejects(access(join(root, "terminate-calls")), { code: "ENOENT" });
  const explicit = await action({ action: "terminate", captureId: app.details.capture.id });
  assert.equal(explicit.details.pid, 1234);
  assert.match(await readFile(join(root, "terminate-calls"), "utf8"), /1234/);
  await action({ action: "stop" });
});

test("scoped capture stop does not cancel unrelated execution or queued work", { timeout: 30_000 }, async t => {
  const { root, bin, action, request, alive, assertStopped } = await stopFixture(t);
  const capture = await action({ action: "syslog", device: "test-device", processName: "Quiet" });
  assert.ok(!capture.isError, capture.content[0].text);
  const capturePid = await fixturePid(root, "capture");
  const captureId = capture.details.capture.id;
  assert.equal(typeof captureId, "string");
  const running = action({ action: "await", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  // Even an empty selector is scoped: it must not silently become a bare stop.
  const missing = await action({ action: "stop", captureId: "" });
  assert.equal(missing.isError, true, missing.content[0].text);
  assert.ok(pids.every(alive));
  assert.ok(alive(capturePid));
  const stopped = await action({ action: "stop", captureId });
  assert.ok(!stopped.isError, stopped.content[0].text);
  await assertStopped([capturePid]);
  assert.ok(pids.every(alive), "scoped stop must leave the command running");
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
  await writeFile(join(root, "release"), "");
  const completed = await running;
  assert.ok(!completed.isError, completed.content[0].text);
  assert.match(completed.content[0].text, /command-completed/);
  const following = await queued;
  assert.ok(!following.isError, following.content[0].text);
  assert.match(following.content[0].text, /queued-completed/);
});

test("accepted stop plus stdin EOF settles children and flushes every reply", { timeout: 30_000 }, async t => {
  const { root, bin, child, action, request, replies, exited, assertStopped } = await stopFixture(t);
  const running = action({ action: "await", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  const stopping = action({ action: "stop", cwd: root });
  child.stdin.end();
  const [activeReply, queuedReply, stopReply] = await Promise.all([running, queued, stopping]);
  assert.equal(activeReply.isError, true);
  assert.equal(queuedReply.isError, true);
  assert.match(queuedReply.content[0].text, /cancel/i);
  assert.ok(!stopReply.isError, stopReply.content[0].text);
  assert.equal(await Promise.race([exited, delay(10_000, "still running")]), 0);
  assert.deepEqual(replies.map(reply => reply.id).sort((a, b) => a - b), [1, 2, 3, 4, 5], "EOF must flush exactly one reply for each admitted request");
  await assertStopped(pids);
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
});

test("concurrent stops cancel queued-only work without aborting each other or later calls", { timeout: 30_000 }, async t => {
  const { root, bin, child, action, replies } = await stopFixture(t);
  // One input chunk admits all four requests before the action queue can run.
  child.stdin.cork();
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  const first = action({ action: "stop" });
  const second = action({ action: "stop" });
  const later = action({ action: "await", command: "printf 'after-stop-boundary\\n'" });
  child.stdin.uncork();
  const [cancelled, firstStop, secondStop, afterStop] = await Promise.all([queued, first, second, later]);
  assert.equal(cancelled.isError, true);
  assert.match(cancelled.content[0].text, /cancel/i);
  assert.ok(!firstStop.isError, firstStop.content[0].text);
  assert.match(firstStop.content[0].text, /cancel/i);
  assert.doesNotMatch(firstStop.content[0].text, /nothing to stop/i);
  assert.ok(!secondStop.isError, secondStop.content[0].text);
  assert.doesNotMatch(secondStop.content[0].text, /request cancelled/i);
  assert.ok(!afterStop.isError, afterStop.content[0].text);
  assert.match(afterStop.content[0].text, /after-stop-boundary/);
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
  assert.deepEqual(replies.map(reply => reply.id).sort((a, b) => a - b), [1, 2, 3, 4, 5]);
});

test("a bare stop cancels an earlier command-bearing stop still validating cwd in the same chunk", { timeout: 30_000 }, async t => {
  const { root, bin, child, action, replies } = await stopFixture(t);
  child.stdin.cork();
  const earlier = action({ action: "stop", cwd: root, command: `'${join(bin, "queued-command")}'` });
  const later = action({ action: "stop" });
  const reusable = action({ action: "await", command: "printf 'after-preparing-stop\\n'" });
  child.stdin.uncork();
  const [cancelled, stopped, reused] = await Promise.all([earlier, later, reusable]);
  assert.equal(cancelled.isError, true, cancelled.content[0].text);
  assert.equal(cancelled.structuredContent.action, "stop");
  assert.equal(cancelled.structuredContent.cancelled, true);
  assert.equal(cancelled.structuredContent.retryable, false);
  assert.match(cancelled.content[0].text, /cancel/i);
  assert.ok(!stopped.isError, stopped.content[0].text);
  assert.doesNotMatch(stopped.content[0].text, /nothing to stop/i);
  assert.ok(!reused.isError, reused.content[0].text);
  assert.match(reused.content[0].text, /after-preparing-stop/);
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
  assert.deepEqual(replies.map(reply => reply.id).sort((a, b) => a - b), [1, 2, 3, 4]);
});

test("stop preserves appended command output when it cancels queued work", { timeout: 30_000 }, async t => {
  const { root, bin, child, action } = await stopFixture(t);
  child.stdin.cork();
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  const stopping = action({ action: "stop", command: "printf 'nothing to stop\\n'" });
  child.stdin.uncork();
  assert.equal((await queued).isError, true);
  const result = await stopping;
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /(?:^|\n)nothing to stop(?:\n|$)/, "cancellation status must not rewrite command stdout");
  assert.equal(result.structuredContent.verdict, "passed");
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
});

test("a later bare stop exposes cancellation of a running stop command in MCP structured content", { timeout: 20_000 }, async t => {
  const { root, bin, action, assertStopped } = await stopFixture(t);
  const running = action({ action: "stop", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const stopped = await action({ action: "stop" });
  assert.ok(!stopped.isError, stopped.content[0].text);
  const result = await running;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.phase, "command");
  assert.equal(result.structuredContent.cancelled, true);
  assert.equal(result.structuredContent.retryable, false);
  assert.equal(result.structuredContent.verdict, "cancelled");
  await assertStopped(pids);
});

test("signal shutdown drains an accepted stop and its appended command", { timeout: 30_000 }, async t => {
  const { root, bin, child, action, request, replies, exited, assertStopped } = await stopFixture(t);
  const stopping = action({ action: "stop", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all([fixturePid(root, "command"), fixturePid(root, "command-child")]);
  const queued = action({ action: "await", command: `'${join(bin, "queued-command")}'` });
  await request("tools/call", { name: "xcodebug_ui", arguments: {} });
  child.kill("SIGINT");
  const [stopReply, queuedReply] = await Promise.all([stopping, queued]);
  assert.equal(stopReply.isError, true, stopReply.content[0].text);
  assert.equal(queuedReply.isError, true, queuedReply.content[0].text);
  assert.match(queuedReply.content[0].text, /cancel/i);
  assert.equal(await Promise.race([exited, delay(10_000, "still running")]), 130);
  assert.deepEqual(replies.map(reply => reply.id).sort((a, b) => a - b), [1, 2, 3, 4]);
  await assertStopped(pids);
  await assert.rejects(access(join(root, "queued.pid")), { code: "ENOENT" });
});

test("MCP keepApp=false sets console termination intent before aborting an active launch command", { timeout: 30_000 }, async t => {
  const { root, bin, action, replies, assertStopped } = await stopFixture(t);
  const launching = action({ action: "launch", build: false, appPath: join(root, "Probe.app"),
    device: "test-device", bundleId: "test.probe", processName: "Probe", command: `'${join(bin, "long-command")}'` });
  const pids = await Promise.all(["console", "capture", "command", "command-child"].map(name => fixturePid(root, name)));
  const result = await action({ action: "stop", keepApp: false, captureId: null, command: null, cwd: null });
  assert.ok(!result.isError, result.content[0].text);
  assert.equal((await readFile(join(root, "console-signals"), "utf8")).split("\n")[0], "SIGTERM",
    "the adapter must not forward a default keepApp=true abort before backend stop applies keepApp=false");
  await access(join(root, "app-terminated"));
  await assert.rejects(access(join(root, "app-running")), { code: "ENOENT" });
  assert.equal((await launching).isError, true);
  await assertStopped(pids);
  assert.ok(replies.every(reply => replies.filter(other => other.id === reply.id).length === 1));
});

test("MCP launch reports an appended command verdict in structured content", { timeout: 10_000 }, async t => {
  const { root, action } = await stopFixture(t);
  const result = await action({ action: "launch", appPath: join(root, "Probe.app"), device: "test-device",
    bundleId: "test.probe", processName: "Probe", command: "exit 7" });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.phase, "command");
  assert.equal(result.structuredContent.exitCode, 7);
  assert.equal(result.structuredContent.verdict, "command_failed");
});

test("MCP clients using only structured content can diagnose and read console logs", { timeout: 15_000 }, async t => {
  const { root, action, request } = await stopFixture(t);
  for (const args of [{ action: "launch", changes: true, cwd: root }, { action: "build", changes: true, cwd: root }]) {
    const changes = await action(args);
    assert.ok(!changes.isError, changes.content[0].text);
    assert.equal(changes.structuredContent.action, "changes");
    assert.equal(changes.structuredContent.phase, "changes");
    assert.match(changes.structuredContent.text, /rebuild needed:/);
  }
  const defaultChanges = await request("tools/call", { name: "xcodebug_command", arguments: { args: "changes=true", cwd: root } });
  assert.ok(!defaultChanges.isError, defaultChanges.content[0].text);
  assert.equal(defaultChanges.structuredContent.action, "changes");
  for (const name of ["build.pid", "console.pid", "capture.pid", "app-running"]) {
    await assert.rejects(access(join(root, name)), { code: "ENOENT" }, "dry runs must not build, install or launch");
  }
  const doctor = await action({ action: "doctor", cwd: root });
  assert.match(doctor.structuredContent.text, /^xcodebug: .*\n[\s\S]*^source: /m);
  const launch = await action({ action: "launch", appPath: join(root, "Probe.app"), device: "test-device",
    bundleId: "test.probe", processName: "Probe", dualChannel: false });
  assert.ok(!launch.isError, launch.content[0].text);
  const { captureId } = launch.structuredContent.target;
  const ready = await action({ action: "wait", captureId, match: "console ready", timeoutSeconds: 3 });
  assert.ok(!ready.isError, ready.content[0].text);
  const logs = await action({ action: "logs", captureId, format: "jsonl", grep: "console ready" });
  assert.equal(logs.structuredContent.target.captureId, captureId);
  assert.equal(JSON.parse(logs.structuredContent.text).text, "console ready");
  assert.equal(logs.structuredContent.matchesShown, 1);
  assert.equal(logs.structuredContent.matchesOmitted, 0);
  assert.deepEqual(logs.structuredContent.logFiles, [logs.structuredContent.logFile]);
  const before = await readFile(logs.structuredContent.logFile, "utf8");
  const cleanup = await action({ action: "cleanup", scope: "logs", cwd: join(root, "held-project") });
  assert.ok(!cleanup.isError, cleanup.content[0].text);
  assert.equal(cleanup.structuredContent.action, "cleanup");
  assert.equal(cleanup.structuredContent.phase, "cleanup");
  assert.equal(typeof cleanup.structuredContent.storage, "object");
  assert.deepEqual(cleanup.structuredContent.storage, cleanup.details.storage);
  assert.equal(await readFile(logs.structuredContent.logFile, "utf8"), before, "cleanup without apply must leave captured logs untouched");
  const forbidden = join(root, "invalid-command");
  for (const args of [{ action: "stop", changes: true, keepApp: false, command: `touch '${forbidden}'` },
    { action: "cleanup", apply: true, captureId, command: `touch '${forbidden}'` },
    { action: "launch", changes: true, command: `touch '${forbidden}'` }]) {
    const invalid = await action(args);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /invalid arguments \(no action started\)/);
  }
  const invalidTextStop = await request("tools/call", { name: "xcodebug_command", arguments: { args: "stop changes=true keepApp=false", cwd: root } });
  assert.equal(invalidTextStop.isError, true);
  assert.match(invalidTextStop.content[0].text, /invalid arguments \(no action started\)/);
  await access(join(root, "app-running"));
  await assert.rejects(access(join(root, "app-terminated")), { code: "ENOENT" }, "invalid stop and cleanup must not terminate the running app");
  await assert.rejects(access(forbidden), { code: "ENOENT" });
  const bundle = await action({ action: "export", captureId, includeLogs: true });
  assert.ok(!bundle.isError, bundle.structuredContent.text);
  assert.ok(bundle.structuredContent.files.some(file => file.startsWith("console-")));
  assert.deepEqual(bundle.structuredContent.omitted, []);
  assert.match((await action({ action: "stop", captureId })).structuredContent.text, /stopped 1 capture/);
  const history = await action({ action: "history", captureId });
  assert.equal(history.structuredContent.runs[0].captureId, captureId);
  assert.deepEqual(history.structuredContent.runs[0].logFiles, [logs.structuredContent.logFile]);
  assert.ok(history.structuredContent.runs[0].cursor >= JSON.parse(logs.structuredContent.text).index);
});

test("MCP projects opaque cleanup storage and nested primary cleanupPending", { timeout: 8_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-mcp-projection-"));
  const server = new URL("../mcp/server.ts", import.meta.url).href;
  const parameters = new URL("../parameters.ts", import.meta.url).href;
  const storage = { apply: false, logs: { eligible: 3, removed: 0, extra: { values: [1, "nested", null], empty: {} } },
    products: { retained: 2 }, cache: { bytes: 81 }, futureField: { untouched: true } };
  const module = `import { parameters } from ${JSON.stringify(parameters)};
    export default function(pi) {
      pi.on("session_shutdown", async () => {});
      pi.registerTool({ parameters, description: "Isolated MCP projection fixture", async execute(_id, args) {
        if (args.action === "cleanup") return { content: [{type:"text",text:"preview fixture"}],
          details: {action:"cleanup",phase:"cleanup",storage:${JSON.stringify(storage)}} };
        return { content: [{type:"text",text:"pending fixture"}], isError:true,
          details: {action:"stop",phase:"stop",primary:{cleanupPending:true}} };
      } });
    }`;
  const loader = `export function resolve(specifier, context, next) {
    if (specifier === "../index.ts" && context.parentURL === ${JSON.stringify(server)})
      return { url:${JSON.stringify(`data:text/javascript,${encodeURIComponent(module)}`)}, shortCircuit:true };
    return next(specifier, context);
  }`;
  const child = spawn(process.execPath, ["--no-warnings", "--loader", `data:text/javascript,${encodeURIComponent(loader)}`,
    new URL(server).pathname], { cwd: root, env: { ...process.env, XCODEBUG_AGENT_DIR: root, XCODEBUG_REQUIRE_PROJECT_CWD: "1" },
    stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.once("close", resolve));
  const pending = new Map();
  let id = 0, stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  createInterface({ input: child.stdout }).on("line", line => {
    const message = JSON.parse(line), entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill("SIGTERM"); await exited; }
    for (const entry of pending.values()) clearTimeout(entry.timer);
    await rm(root, { recursive: true, force: true });
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`projection fixture timeout: ${stderr}`)); }, 3_000);
    pending.set(requestId, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
  });
  await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "projection-test", version: "1" } });
  const cleanup = await request("tools/call", { name: "xcodebug", arguments: { action: "cleanup" } });
  assert.ok(!cleanup.isError, cleanup.content[0].text);
  assert.deepEqual(cleanup.structuredContent.storage, storage);
  const stopped = await request("tools/call", { name: "xcodebug", arguments: { action: "stop" } });
  assert.equal(stopped.isError, true);
  assert.equal(stopped.details.primary.cleanupPending, true);
  assert.equal(stopped.structuredContent.cleanupPending, true);
  assert.match(stopped.structuredContent.text, /pending/);
});

for (const hold of ["preparation", "startup"]) {
  test(`stop replies honestly with pending ${hold} I/O and retains ordering until it settles`, { timeout: 30_000 }, async t => {
    const { root, bin, child, action, request, replies, exited } = await stopFixture(t, hold);
    const running = action(hold === "preparation"
      ? { action: "await", cwd: join(root, "held-project"), command: `'${join(bin, "queued-command")}'` }
      : { action: "launch", build: false, appPath: join(root, "Probe.app"), device: "test-device",
        bundleId: "test.probe", processName: "Probe", command: `'${join(bin, "queued-command")}'` });
    await fixturePid(root, "io");
    const queued = action({ action: "await", command: "printf forbidden > queued-started" });
    await request("tools/call", { name: "xcodebug_ui", arguments: {} });
    const stopped = await action({ action: "stop", command: "printf forbidden > appended-started" });
    assert.equal(stopped.isError, true, stopped.content[0].text);
    assert.equal(stopped.details.cleanupPending ?? stopped.details.primary?.cleanupPending, true);
    assert.equal(stopped.structuredContent.cleanupPending, true, "structured-only clients must see unresolved cleanup");
    assert.match(stopped.content[0].text, /pending/i);
    assert.doesNotMatch(stopped.content[0].text, /nothing to stop/i);
    const repeated = await action({ action: "stop" });
    assert.equal(repeated.isError, true, repeated.content[0].text);
    assert.equal(repeated.details.cleanupPending ?? repeated.details.primary?.cleanupPending, true);
    assert.equal(repeated.structuredContent.cleanupPending, true);
    let laterSettled = false;
    const later = action({ action: "await", command: `'${join(bin, "queued-command")}'` }).then(result => {
      laterSettled = true;
      return result;
    });
    const snapshot = JSON.parse((await request("tools/call", { name: "xcodebug_ui", arguments: {} })).content[0].text);
    assert.equal(laterSettled, false, "ordinary work must remain behind the unresolved resource/request barrier");
    if (hold === "startup") assert.ok(snapshot.status || snapshot.rows.length > 0, "pending capture startup must retain its UI");
    for (const name of ["queued.pid", "queued-started", "appended-started", "console.pid"]) {
      await assert.rejects(access(join(root, name)), { code: "ENOENT" });
    }
    child.stdin.end();
    await writeFile(join(root, "release-io"), "");
    assert.equal((await running).isError, true);
    assert.equal((await queued).isError, true);
    const reused = await later;
    assert.ok(!reused.isError, reused.content[0].text);
    assert.match(reused.content[0].text, /queued-completed/);
    assert.equal(await Promise.race([exited, delay(10_000, "still running")]), 0, "EOF must drain later work only after held I/O settles");
    for (const name of ["queued-started", "appended-started", "console.pid"]) {
      await assert.rejects(access(join(root, name)), { code: "ENOENT" });
    }
    assert.ok(replies.every(reply => replies.filter(other => other.id === reply.id).length === 1));
  });
}

for (const hold of ["preparation", "startup"]) {
  test(`SIGINT reaches backend cleanup despite held ${hold} I/O`, { timeout: 15_000 }, async t => {
    const { root, child, action, exited } = await stopFixture(t, hold);
    // The intentionally unreturning request is interrupted by transport teardown.
    void action(hold === "preparation"
      ? { action: "await", cwd: join(root, "held-project"), command: "sleep 120" }
      : { action: "launch", build: false, appPath: join(root, "Probe.app"), device: "test-device",
        bundleId: "test.probe", processName: "Probe" }).catch(() => {});
    await fixturePid(root, "io");
    child.kill("SIGINT");
    assert.equal(await Promise.race([exited, delay(8_000, "still running")]), 130);
    await assert.rejects(access(join(root, "console.pid")), { code: "ENOENT" });
  });
}

test("stdin EOF alone drains ordinary work without cancelling it", { timeout: 30_000 }, async t => {
  const { root, bin, child, action, exited, replies } = await stopFixture(t);
  const running = action({ action: "await", command: `'${join(bin, "long-command")}'` });
  await fixturePid(root, "command-child");
  child.stdin.end();
  await writeFile(join(root, "release"), "");
  const result = await running;
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /command-completed/);
  assert.equal(await Promise.race([exited, delay(10_000, "still running")]), 0);
  assert.deepEqual(replies.map(reply => reply.id).sort((a, b) => a - b), [1, 2]);
});

for (const hold of ["preparation", "startup"]) {
  test(`stdout loss reaches backend cleanup despite held ${hold} I/O`, { timeout: 15_000 }, async t => {
    const { root, child, action, exited } = await stopFixture(t, hold);
    void action(hold === "preparation"
      ? { action: "await", cwd: join(root, "held-project"), command: "sleep 120" }
      : { action: "launch", build: false, appPath: join(root, "Probe.app"), device: "test-device",
        bundleId: "test.probe", processName: "Probe" }).catch(() => {});
    await fixturePid(root, "io");
    child.stdout.destroy();
    // A bypass reply exposes EPIPE without joining the held action queue.
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "xcodebug_ui", arguments: {} } })}\n`);
    assert.equal(await Promise.race([exited, delay(8_000, "still running")]), 0);
    await assert.rejects(access(join(root, "console.pid")), { code: "ENOENT" });
  });
}
