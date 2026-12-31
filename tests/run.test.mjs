import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import xcodebug from "../index.ts";
import piExtension from "../pi.ts";
import { pruneLogs } from "../archive.ts";
import { BUILD_RECEIPT_NAME } from "../build-cache.ts";
import { pullCrashReport } from "../devices.ts";
import { readHistoricalLogs } from "../historical-logs.ts";
import { mockPlatform, platformPreload } from "./platform-host.mjs";

const DEVICE = { identifier: "test-device", properties: {
  hardware: { udid: "test-udid", reality: "physical" },
  connection: { state: "connected", transportType: "wired" }, state: { name: "Test" },
} };
const DEVICE_WITHOUT_UDID = { ...DEVICE, properties: { ...DEVICE.properties, hardware: { reality: "physical" } } };
const SECOND_DEVICE = { identifier: "second-device", properties: {
  hardware: { udid: "second-udid", reality: "physical" },
  connection: { state: "connected", transportType: "wired" }, state: { name: "Second" },
} };
const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Probe</string><key>CFBundleIdentifier</key><string>test.probe</string><key>DTXcodeBuild</key><string>Fixture</string></dict></plist>
`;

// One session of the real extension against a fake device. The device is a set
// of files under `root` that the fake CLIs read and the tests write:
//   pid         the app's process, as the process table reports it; absent when it is not running
//   launches    one line per console launch; each launch gives the app the pid 4000 + its number
//   drop        the first launch's console bridge exits, the app keeps running
//   slow-table  the process table takes two seconds to answer
//   delayed-table-snapshot  hold a launch query before it reads the current process table
//   foreign-table-pid  the first live table response reports this PID for the installed main executable
//   foreign-table-answered  records that response; removing it exposes the foreign PID again
//   no-launch-result  the bridge exits without writing its native command result
//   launch-result  override the native result with malformed/untrusted metadata
//   die         the app is killed: its process is gone and the bridge says so
//   linger      a launch takes a moment to replace the instance in the process table
//   crash-name  a crash report by this name is on the device, about the process in crash-pid;
//               a crash from 2020 and a resource diagnostic are always there
//   builds      one line per xcodebuild build
//   edit-during-build  the build finds the sources changed under it
async function session(t, extension = xcodebug) {
  const setPlatform = mockPlatform(t, "darwin");
  const root = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-run-test-")));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const agent = join(root, "agent");
  const app = join(root, "out", "Probe.app");
  for (const dir of [bin, repo, agent, app]) await mkdir(dir, { recursive: true });
  await writeFile(join(app, "Info.plist"), INFO_PLIST);
  const script = (name, body) => writeFile(join(bin, name), `#!/bin/sh\nroot='${root}'\n${body}\n`, { mode: 0o755 });
  await script("xcrun", `case " $* " in
  *" --version "*) echo "fake devicectl" ;;
  *" list devices "*)
    echo queried >> "$root/device-queries"
    while [ -f "$root/pause-devices" ]; do /bin/sleep 0.01; done
    if [ -f "$root/hold-devices" ]; then
      echo $$ > "$root/device-query.pid"
      exec /bin/sleep 120
    fi
    if [ -f "$root/device-list" ]; then /bin/cat "$root/device-list"; exit 0; fi
    if [ -f "$root/second-device" ]; then
      printf '%s\\n' '${JSON.stringify({ result: { devices: [DEVICE, SECOND_DEVICE] } })}'
      exit 0
    fi
    printf '%s\\n' '${JSON.stringify({ result: { devices: [DEVICE] } })}' ;;
  *" device info details "*)
    selector=''
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --device ]; then selector="$2"; break; fi
      shift
    done
    printf '%s\\n' "$selector" >> "$root/device-probes"
    if [ -f "$root/hold-probe-$selector" ]; then
      echo $$ > "$root/device-probe.pid"
      exec /bin/sleep 120
    fi
    if [ -f "$root/device-probe-exit-$selector" ]; then
      exit "$(/bin/cat "$root/device-probe-exit-$selector")"
    fi
    if [ -f "$root/device-list-after-probe-$selector" ]; then
      /bin/cp "$root/device-list-after-probe-$selector" "$root/device-list"
    elif [ -f "$root/device-list-after-probe" ]; then
      /bin/cp "$root/device-list-after-probe" "$root/device-list"
    fi
    if [ -f "$root/device-details-$selector" ]; then /bin/cat "$root/device-details-$selector"; exit 0; fi
    if [ -f "$root/device-details" ]; then /bin/cat "$root/device-details"; exit 0; fi
    printf '%s\\n' '${JSON.stringify({ result: DEVICE })}' ;;
  *" device install app "*)
    printf '%s\\n' "$*" >> "$root/installs"
    if [ -f "$root/fail-install" ]; then echo 'fixture install refused' >&2; exit 19; fi
    if [ -f "$root/hold-install" ]; then
      echo $$ > "$root/install.pid"
      exec /bin/sleep 120
    fi
    exit 0 ;;
  *" device info apps "*)
    case " $* " in
      *" --bundle-id test.other "*) printf '%s\\n' '{"result":{"apps":[{"bundleIdentifier":"test.other","url":"file:///private/X/Other%20Container/Probe.app/"}]}}' ;;
      *" --bundle-id test.probe "*)
        if [ -f "$root/mismatched-app-name" ]; then app='Brand%20Name'; else app=Probe; fi
        printf '{"result":{"apps":[{"bundleIdentifier":"test.probe","url":"file:///private/X/%s.app/"}]}}\\n' "$app" ;;
      *) printf '%s\\n' '{"result":{"apps":[]}}' ;;
    esac ;;
  *" device process terminate "*)
    for last do :; done
    printf '%s\\n' "$last" >> "$root/terminated" ;;
  *" device info processes "*)
    if [ -f "$root/bad-table" ]; then echo invalid-json; exit 0; fi
    if [ -f "$root/foreign-table-pid" ] && [ ! -f "$root/foreign-table-answered" ]; then
      if [ ! -f "$root/launches" ]; then
        printf '%s\\n' '{"result":{"runningProcesses":[]}}'
        exit 0
      fi
      foreign_pid=$(/bin/cat "$root/foreign-table-pid")
      printf '{"result":{"runningProcesses":[{"executable":"file:///private/X/Probe.app/Probe","processIdentifier":%s}]}}\\n' "$foreign_pid"
      printf '%s\\n' "$foreign_pid" > "$root/foreign-table-answered"
      exit 0
    fi
    if [ -f "$root/reused-pid" ]; then
      printf '%s\\n' '{"result":{"runningProcesses":[{"executable":"file:///private/Y/Probe.app/Probe","processIdentifier":4001}]}}'
      exit 0
    fi
    if [ -f "$root/stale-table" ] || { [ -f "$root/late-table" ] && [ -f "$root/launches" ]; }; then
      if [ -f "$root/late-table" ]; then
        while [ ! -s "$root/pid" ]; do /bin/sleep 0.01; done
      fi
      echo $$ > "$root/table-pid"
      : > "$root/table-started"
      if [ -f "$root/delayed-table-snapshot" ]; then
        while [ ! -f "$root/table-snapshot-release" ]; do /bin/sleep 0.01; done
      fi
      saved=$(/bin/cat "$root/pid")
      : > "$root/table-snapshotted"
      while [ ! -f "$root/table-release" ]; do /bin/sleep 0.01; done
      printf '{"result":{"runningProcesses":[{"executable":"file:///private/X/Probe.app/Probe","processIdentifier":%s}]}}\\n' "$saved"
      exit 0
    fi
    if [ -f "$root/slow-table" ]; then /bin/sleep 2; fi
    if [ -s "$root/pid" ]; then
      if [ -f "$root/mismatched-app-name" ]; then
        printf '{"result":{"runningProcesses":[{"executable":"file:///private/Y/Brand%%20Name.app/Probe","processIdentifier":55},{"executable":"file:///private/X/Brand%%20Name.app/PlugIns/Widget.appex/Probe","processIdentifier":56},{"executable":"file:///private/X/Brand%%20Name.app/Probe","processIdentifier":%s}]}}\\n' "$(/bin/cat "$root/pid")"
      else
        printf '{"result":{"runningProcesses":[{"executable":"file:///private/X/Probe.app/PlugIns/Widget.appex/Widget","processIdentifier":55},{"executable":"file:///private/X/Probe.app/Probe","processIdentifier":%s}]}}\\n' "$(/bin/cat "$root/pid")"
      fi
    else
      printf '{"result":{"runningProcesses":[{"executable":"file:///private/var/containers/Bundle/Application/X/Probe.app/PlugIns/Widget.appex/Widget","processIdentifier":55}]}}\\n'
    fi ;;
  *" device info files "*)
    now=$(/bin/date -u +%Y-%m-%dT%H:%M:%S.000Z)
    recent=''
    if [ -f "$root/crash-name" ]; then
      recent=$(printf '{"name":"%s","metadata":{"lastModDate":"%s"}},' "$(/bin/cat "$root/crash-name")" "$now")
    fi
    printf '{"result":{"files":[{"name":"Probe.cpu_resource-2026-11-19-101011.ips","metadata":{"lastModDate":"%s"}},%s{"name":"Probe-2020-01-01-000000.ips","metadata":{"lastModDate":"2020-01-01T00:00:00.000Z"}}]}}\\n' "$now" "$recent" ;;
  *" device copy from "*)
    while [ $# -gt 1 ]; do
      [ "$1" = "--source" ] && source="$2"
      [ "$1" = "--destination" ] && destination="$2"
      shift
    done
    # Pids come round again: the crash from years ago was of a process numbered like the first launch.
    case "$source" in *2020*) pid=4001 ;; *) pid=$(/bin/cat "$root/crash-pid") ;; esac
    if [ -f "$root/crash-content" ]; then
      /bin/cat "$root/crash-content" > "$destination"
    else
      printf '{"bug_type":"309"}\n{\n  "pid" : %s,\n  "procName" : "Probe",\n  "termination": {"namespace":"FRONTBOARD","code":2343432205,"reasons":["scene-create watchdog transgression"]}\n}\n' "$pid" > "$destination"
    fi ;;
  *" device process launch "*)
    result_file=''
    while [ $# -gt 1 ]; do
      [ "$1" = "--json-output" ] && result_file="$2"
      [ "$1" = "-e" ] && printf '%s\\n' "$2" >> "$root/launch-environments"
      shift
    done
    if [ -f "$root/fail-launch" ]; then
      if [ -f "$root/bad-table" ]; then /bin/sleep 0.25; fi
      if [ ! -f "$root/no-launch-result" ]; then
        printf '%s\\n' '{"info":{"commandType":"devicectl.device.process.launch","outcome":"failed"}}' > "$result_file"
      fi
      echo 'fixture launch refused' >&2
      exit 20
    fi
    echo launched >> "$root/launches"
    n=$(/usr/bin/wc -l < "$root/launches" | /usr/bin/tr -d ' ')
    # The instance being replaced stays in the process table for a moment.
    if [ -f "$root/linger" ]; then /bin/sleep 0.4; fi
    while [ -f "$root/hold-launch" ]; do /bin/sleep 0.05; done
    launch_pid=$((4000 + n))
    echo "$launch_pid" > "$root/pid"
    write_launch_result() {
      [ -n "$result_file" ] && [ ! -f "$root/no-launch-result" ] || return 0
      if [ -f "$root/launch-result" ]; then
        /bin/cat "$root/launch-result" > "$result_file"
      else
        printf '{"info":{"commandType":"devicectl.device.process.launch","outcome":"success"},"result":{"process":{"processIdentifier":%s,"executable":"/private/X/Probe.app/Probe"}}}\\n' "$launch_pid" > "$result_file"
      fi
    }
    trap '/bin/rm -f "$root/pid"; write_launch_result; exit 0' TERM
    if { [ "$n" = 1 ] || [ ! -f "$root/no-reattach-ack" ]; } && [ ! -f "$root/foreign-table-pid" ]; then
      printf 'Launched application with test.probe bundle identifier.\\n'
    fi
    if [ -f "$root/hold-app-log" ]; then
      printf 'Waiting for the application to terminate…\\n'
    else
      printf '2026-12-09 19:01:53.159708+0800 Probe[%s:34074132] instance %s logging\\n' "$launch_pid" "$n" >&2
    fi
    if [ -f "$root/hold-termination" ]; then
      trap ': > "$root/termination-started"; while [ ! -f "$root/termination-release" ]; do /bin/sleep 0.01; done; /bin/rm -f "$root/pid"; write_launch_result; exit 0' TERM
    fi
    while :; do
      if [ -f "$root/emit" ]; then /bin/cat "$root/emit" >&2; /bin/rm "$root/emit"; fi
      if [ "$n" = 1 ] && [ -f "$root/drop" ]; then write_launch_result; exit 1; fi
      if [ -f "$root/die" ]; then
        /bin/rm -f "$root/pid"
        printf 'App terminated due to signal 9.\\n'
        write_launch_result
        if [ -f "$root/hold-pipes" ]; then
          (while [ -d "$root" ] && [ ! -f "$root/drain-release" ]; do /bin/sleep 0.01; done) &
        fi
        exit 1
      fi
      /bin/sleep 0.05
    done ;;
  *) exit 1 ;;
esac`);
  await script("xcodebuild", `printf '%s\\n' "$*" >> "$root/xcode-queries"
products=''
objects=''
configuration=Debug
previous=''
for argument do
  [ "$previous" = '-configuration' ] && configuration="$argument"
  case "$argument" in
    BUILD_DIR=*) products=\${argument#BUILD_DIR=} ;;
    OBJROOT=*) objects=\${argument#OBJROOT=} ;;
  esac
  previous="$argument"
done
build_output="$root/out"
[ -n "$products" ] && build_output="$products/$configuration-iphoneos"
case " $* " in
  *" -version "*) printf 'Xcode fake\\nBuild version %s\\n' "$(cat "$root/toolchain-version" 2>/dev/null || echo Fixture)" ;;
  *" -showBuildSettings "*)
    while [ -f "$root/hold-build-settings" ]; do /bin/sleep 0.05; done
    printf '[{"buildSettings":{"PRODUCT_TYPE":"com.apple.product-type.application","PLATFORM_NAME":"iphoneos","TARGET_BUILD_DIR":"%s","WRAPPER_NAME":"Probe.app","PRODUCT_BUNDLE_IDENTIFIER":"test.probe","OBJROOT":"%s"}}]\\n' "$build_output" "$objects" ;;
  *)
    /bin/pwd -P >> "$root/builds"
    if [ -f "$root/fail-build" ]; then echo 'fixture build failed' >&2; exit 65; fi
    if [ -f "$root/hold-build" ]; then
      echo $$ > "$root/build.pid"
      printf "CompileC probe.o (in target 'Probe' from project 'Probe')\\n"
      exec /bin/sleep 120
    fi
    if [ -f "$root/hold-build-display" ]; then
      printf "CodeSign Pod.framework (in target 'Pod' from project 'Pods')\\n"
      while [ -f "$root/hold-signing-display" ]; do /bin/sleep 0.05; done
      printf "SwiftCompile normal arm64 (in target 'Probe' from project 'Probe')\\n"
      while [ -f "$root/hold-build-display" ]; do /bin/sleep 0.05; done
    fi
    if [ -f "$root/edit-during-build" ]; then
      /bin/rm "$root/edit-during-build"
      echo "// edited while the build ran" >> "$root/repo/A.swift"
    fi
    if [ -f "$root/switch-during-build" ]; then /bin/mv "$root/switch-during-build" "$root/toolchain-version"; fi
    /bin/mkdir -p "$build_output"
    if [ "$build_output" != "$root/out" ]; then /bin/cp -R "$root/out/Probe.app" "$build_output/"; fi
    /bin/date > "$build_output/Probe.app/Probe"
    printf "CompileC probe.o (in target 'Probe' from project 'Probe')\\n** BUILD SUCCEEDED **\\n" ;;
esac`);
  await script("idevicesyslog", `case " $* " in
  *" --version "*) echo "fake idevicesyslog"; exit 0 ;;
  *" AwaitDrain "*)
    exec '${process.execPath}' -e 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{},3000)"], { stdio: ["ignore", 1, 2] }).unref();
      console.log("[connected:test-udid]"); console.log("READY"); process.stdout.write("FINAL_DRAIN_FAILURE"); setInterval(() => {}, 1000);' ;;
  *" AwaitTail "*)
    exec '${process.execPath}' -e 'const fs = require("node:fs"); const root = process.argv[1];
      console.log("[connected:test-udid]"); console.log("READY");
      const timer = setInterval(() => { if (fs.existsSync(root + "/await-trigger")) {
        clearInterval(timer); process.stdout.write(fs.readFileSync(root + "/await-tail", "utf8"));
        fs.writeFileSync(root + "/await-ack", "");
      } }, 10); setInterval(() => {}, 1000);' "$root" ;;
  *" CoverageGap "*) printf '[connected:test-udid]\n[disconnected:test-udid]\n[connected:test-udid]\n' ;;
  *" Burst "*)
    printf 'EARLY_MARKER the line the check waits for\\n'
    /usr/bin/awk 'BEGIN { for (i = 0; i < 30000; i++) print "filler line " i }' ;;
esac
echo $$ > "$root/syslog.pid"
exec /bin/sleep 120`);

  const git = (...args) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: repo, stdio: "pipe" }).toString();
  git("init", "-q");
  await writeFile(join(repo, "A.swift"), "// one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "one");

  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  let tool;
  let command;
  const hooks = new Map();
  const messages = [];
  extension({ cwd: repo, registerTool(value) { tool = value; }, on(name, fn) { hooks.set(name, fn); },
    registerCommand(_name, value) { command = value; }, sendMessage(message, options) { messages.push({ ...message, options }); } });
  const notifications = [];
  const uiState = {};
  const context = { cwd: repo, agentDir: agent, hasUI: true, ui: {
    setStatus(_name, value) { uiState.status = value; }, setWidget(_name, value) { uiState.widget = value; },
    notify(message, level) { notifications.push({ message, level }); },
  } };
  const call = (args, signal) => tool.execute("test", { push: "off", dualChannel: false, ...args }, signal, undefined, context);
  const ok = async args => {
    const result = await call(args);
    assert.ok(!result.isError, result.content[0]?.text);
    return result;
  };
  t.after(async () => {
    try {
      await Promise.all(["drain-release", "table-release", "table-snapshot-release"].map(name => writeFile(join(root, name), "")));
      await call({ action: "stop" });
      await hooks.get("session_shutdown")();
    } finally {
      process.env.PATH = oldPath;
      await rm(root, { recursive: true, force: true });
    }
  });
  return {
    root, repo, app, git, call, ok, notifications, messages, context, uiState, tool, setPlatform,
    native: args => command.handler(args, context),
    shutdown: () => hooks.get("session_shutdown")(),
    logs: join(agent, "logs", "xcodebug"),
    text: async args => (await ok(args)).content[0].text,
    capture: async () => (await ok({ action: "status" })).details.captures[0],
    flag: (name, value = "") => writeFile(join(root, name), value),
    count: name => readFile(join(root, name), "utf8").then(text => text.trim().split("\n").length, () => 0),
    built: { device: "test-device", project: join(repo, "Probe.xcodeproj"), scheme: "Probe" },
    prebuilt: { device: "test-device", appPath: app, bundleId: "test.probe" },
  };
}

test("standalone CLI builds from cwd and installs the resulting app on the same device", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const project = join(s.repo, "Probe App.xcodeproj");
  await mkdir(project);
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ project: "Probe App.xcodeproj", scheme: "Probe" }));

  const cli = (...args) => spawnSync(process.execPath, [
    "--import", platformPreload, fileURLToPath(new URL("../cli.ts", import.meta.url)), ...args,
  ], {
    cwd: s.repo,
    env: { ...process.env, XCODEBUG_TEST_PLATFORM: "darwin", XCODEBUG_AGENT_DIR: s.context.agentDir },
    encoding: "utf8",
    timeout: 10_000,
  });

  const result = cli();
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /build succeeded/);
  assert.match(result.stdout, /installed/);
  assert.match(result.stdout, /device: Test/);
  const installedApp = result.stdout.match(/^app: (.+)$/m)[1];
  assert.notEqual(installedApp, s.app);
  assert.ok(installedApp.startsWith(fs.realpathSync(s.logs) + "/.xcodebug-products-"));
  assert.equal(await s.count("builds"), 1);
  const installArgs = await readFile(join(s.root, "installs"), "utf8");
  assert.equal(installArgs.trim(), `devicectl device install app --device test-device ${installedApp}`);
  assert.equal(await s.count("device-queries"), 1);
  assert.equal(await s.count("launches"), 0);

  await s.flag("fail-build");
  await writeFile(join(s.repo, "A.swift"), "// changed code with a compiler error\n");
  const failed = cli("--device", "test-device");
  assert.equal(failed.status, 1, failed.error?.message ?? failed.stdout);
  assert.match(failed.stderr, /fixture build failed/);
  assert.match(failed.stderr, /log: .*build-/);
  assert.equal(await s.count("installs"), 1);
  assert.equal(await s.count("launches"), 0);

  await rm(join(s.root, "fail-build"));
  await s.flag("fail-install");
  const refused = cli("--device", "test-device");
  assert.equal(refused.status, 1, refused.error?.message ?? refused.stdout);
  assert.match(refused.stderr, /fixture install refused/);
  assert.equal(await s.count("installs"), 2);
  assert.equal(await s.count("launches"), 0);

  const invalid = cli("--workspace", "One.xcworkspace", "--project", "Two.xcodeproj");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Choose either --workspace or --project/);
  assert.equal(await s.count("builds"), 3);
});

test("relative CLI storage writes an absolute build receipt protected from cleanup in another cwd", async t => {
  const s = await session(t);
  await mkdir(join(s.repo, "Probe.xcodeproj"));
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const invoke = (cwd, agent, ...args) => execFileSync(process.execPath, ["--import", platformPreload, cli, ...args], {
    cwd, env: { ...process.env, XCODEBUG_TEST_PLATFORM: "darwin", XCODEBUG_AGENT_DIR: agent }, encoding: "utf8", timeout: 10_000,
  });
  invoke(s.repo, "../agent", "--scheme", "Probe", "--project", "Probe.xcodeproj");
  const receipt = (await readdir(s.logs)).find(name => BUILD_RECEIPT_NAME.test(name) && name.endsWith(".json"));
  const { build } = JSON.parse(await readFile(join(s.logs, receipt), "utf8"));
  const old = new Date(Date.now() - 31 * 86_400_000);
  assert.ok(build.logFile.startsWith(`${s.logs}/build-`));
  await utimes(build.logFile, old, old);
  for (const args of [[], ["--apply"]]) {
    assert.match(invoke(s.root, s.context.agentDir, "cleanup", "--scope", "logs", ...args), /\b0 eligible/);
    assert.match(await readFile(build.logFile, "utf8"), /build timeout budget/);
  }
});

test("standalone CLI rejects unavailable paired metadata before building or installing", async t => {
  const s = await session(t);
  await mkdir(join(s.repo, "Probe.xcodeproj"));
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ project: "Probe.xcodeproj", scheme: "Probe" }));
  const unavailable = { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "unavailable" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [unavailable] } }));
  await s.flag("device-details", JSON.stringify({ result: unavailable }));
  const result = spawnSync(process.execPath, ["--import", platformPreload,
    fileURLToPath(new URL("../cli.ts", import.meta.url))], {
    cwd: s.repo, env: { ...process.env, XCODEBUG_TEST_PLATFORM: "darwin", XCODEBUG_AGENT_DIR: s.context.agentDir },
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  assert.match(result.stderr, /No USB-connected physical iOS device/);
  assert.doesNotMatch(result.stdout + result.stderr, /pod install|showBuildSettings/);
  assert.equal(await s.count("xcode-queries"), 0);
  assert.equal(await s.count("installs"), 0);
  const listed = await s.ok({ action: "devices" });
  assert.equal(listed.details.diagnostics.selectable, 0);
});

test("standalone CLI uses verified USB metadata when the device list stays idle", async t => {
  const s = await session(t);
  await mkdir(join(s.repo, "Probe.xcodeproj"));
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ project: "Probe.xcodeproj", scheme: "Probe" }));
  const idle = { ...DEVICE, properties: { ...DEVICE.properties,
    connection: { state: "disconnected", transportType: "wired" } } };
  const verified = { ...DEVICE, properties: { ...DEVICE.properties, state: { name: "Verified Test" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", JSON.stringify({ result: verified }));
  const result = spawnSync(process.execPath, ["--import", platformPreload,
    fileURLToPath(new URL("../cli.ts", import.meta.url))], {
    cwd: s.repo, env: { ...process.env, XCODEBUG_TEST_PLATFORM: "darwin", XCODEBUG_AGENT_DIR: s.context.agentDir },
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /build succeeded/);
  assert.match(result.stdout, /installed/);
  assert.match(result.stdout, /device: Verified Test/);
  assert.match(await readFile(join(s.root, "installs"), "utf8"), /--device test-device /);
});

for (const scenario of [
  { name: "unavailable pairing metadata", connection: { state: "unavailable" },
    reply: { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "unavailable" } } } },
  { name: "a connected record with no USB transport", connection: { state: "connected" },
    reply: { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "connected" } } } },
  { name: "a probe that reveals Wi-Fi", connection: { state: "disconnected", transportType: "wired" },
    reply: { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "connected", transportType: "network" } } } },
  { name: "a probe for another physical device", connection: { state: "disconnected", transportType: "wired" },
    reply: SECOND_DEVICE },
  { name: "invalid probe JSON", connection: { state: "disconnected", transportType: "wired" }, invalid: true },
]) {
  test(`an explicit device rejects ${scenario.name} without switching phones`, async t => {
    const s = await session(t);
    const selected = { ...DEVICE, properties: { ...DEVICE.properties, connection: scenario.connection } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [selected, SECOND_DEVICE] } }));
    await s.flag("device-details", scenario.invalid ? "invalid-json" : JSON.stringify({ result: scenario.reply }));
    const failed = await s.call({ action: "build", ...s.built });
    assert.equal(failed.isError, true);
    assert.equal(failed.details.phase, "device");
    assert.match(failed.content[0].text, /Test is not available over USB/);
    assert.equal(await s.count("xcode-queries"), 0);
    assert.equal(await s.count("installs"), 0);
  });
}

test("an explicit idle USB target is verified without selecting the other ready phone", async t => {
  const s = await session(t);
  const idle = { ...DEVICE, properties: { ...DEVICE.properties,
    connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle, SECOND_DEVICE] } }));
  await s.flag("device-details", JSON.stringify({ result: DEVICE }));
  const result = await s.ok({ action: "build", ...s.built });
  assert.equal(result.details.target.deviceId, DEVICE.identifier);
  assert.equal(result.details.target.udid, DEVICE.properties.hardware.udid);
  assert.equal(await s.count("builds"), 1);
});

test("automatic selection rejects multiple USB devices that become ready during a probe", async t => {
  const s = await session(t);
  const idle = { ...DEVICE, properties: { ...DEVICE.properties,
    connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE, SECOND_DEVICE] } }));
  await s.flag("device-details", JSON.stringify({ result: DEVICE }));
  const { device, ...target } = s.built;
  const failed = await s.call({ action: "build", ...target });
  assert.equal(failed.isError, true);
  assert.equal(failed.details.phase, "device");
  assert.match(failed.content[0].text, /Multiple physical devices are connected/);
  assert.equal(await s.count("xcode-queries"), 0);
});

for (const connection of [
  { state: "connected", transportType: "network" },
  { state: "unavailable", transportType: "wired" },
]) {
  test("an explicit device rejects a newer " + connection.state + "/" + connection.transportType + " list after a USB probe", async t => {
    const s = await session(t);
    const idle = { ...DEVICE, properties: { ...DEVICE.properties,
      connection: { state: "disconnected", transportType: "wired" } } };
    const rejected = { ...DEVICE, properties: { ...DEVICE.properties, connection } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle, SECOND_DEVICE] } }));
    await s.flag("device-details", JSON.stringify({ result: DEVICE }));
    await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [rejected, SECOND_DEVICE] } }));
    const failed = await s.call({ action: "build", ...s.built });
    assert.equal(failed.isError, true);
    assert.equal(failed.details.phase, "device");
    assert.match(failed.content[0].text, /Test is not available over USB/);
    assert.equal(await s.count("builds"), 0);
    assert.equal(await s.count("installs"), 0);
  });
}

for (const retainIdle of [true, false]) {
  test("automatic selection rejects an idle verified target alongside another ready phone (listed=" + retainIdle + ")", async t => {
    const s = await session(t);
    const idle = { ...DEVICE, properties: { ...DEVICE.properties,
      connection: { state: "disconnected", transportType: "wired" } } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
    await s.flag("device-details", JSON.stringify({ result: DEVICE }));
    await s.flag("device-list-after-probe", JSON.stringify({ result: {
      devices: retainIdle ? [idle, SECOND_DEVICE] : [SECOND_DEVICE],
    } }));
    const { device, ...target } = s.built;
    const failed = await s.call({ action: "build", ...target });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Multiple physical devices are connected/);
    assert.match(failed.content[0].text, /Test/);
    assert.match(failed.content[0].text, /Second/);
    assert.equal(await s.count("builds"), 0);
    assert.equal(await s.count("installs"), 0);
  });
}

for (const firstFailure of ["unavailable", "command failure"]) {
  test("automatic selection continues after the first probe reports " + firstFailure, async t => {
    const s = await session(t);
    const unavailable = { ...DEVICE, properties: { ...DEVICE.properties,
      connection: { state: "unavailable", transportType: "wired" } } };
    const idleSecond = { ...SECOND_DEVICE, properties: { ...SECOND_DEVICE.properties,
      connection: { state: "disconnected", transportType: "wired" } } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [unavailable, idleSecond] } }));
    await s.flag("device-details-" + DEVICE.properties.hardware.udid, JSON.stringify({ result: unavailable }));
    await s.flag("device-details-" + SECOND_DEVICE.properties.hardware.udid, JSON.stringify({ result: SECOND_DEVICE }));
    if (firstFailure === "command failure") await s.flag("device-probe-exit-" + DEVICE.properties.hardware.udid, "1");
    const { device, ...target } = s.built;
    const result = await s.ok({ action: "build", ...target });
    assert.equal(result.details.target.deviceId, SECOND_DEVICE.identifier);
    assert.equal(result.details.target.udid, SECOND_DEVICE.properties.hardware.udid);
    assert.equal(await s.count("builds"), 1);
  });
}

test("automatic selection cannot use a USB probe without a UDID to activate another idle phone", async t => {
  const s = await session(t);
  const connection = { state: "disconnected", transportType: "wired" };
  const idle = { ...DEVICE, properties: { ...DEVICE.properties, connection } };
  const other = { ...DEVICE, properties: { ...SECOND_DEVICE.properties, connection } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", JSON.stringify({ result: DEVICE_WITHOUT_UDID }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [other] } }));
  const { device, ...target } = s.built;
  const result = await s.call({ action: "build", ...target });
  assert.equal(result.isError, true);
  assert.equal(result.details.phase, "device");
  assert.equal(await s.count("builds"), 0);
});

for (const stillIdle of [false, true]) {
  test(`an explicit device keeps hardware identity when the refreshed CoreDevice UUID changes, idle=${stillIdle}`, async t => {
    const s = await session(t);
    const idle = { ...DEVICE, properties: { ...DEVICE.properties,
      connection: { state: "disconnected", transportType: "wired" } } };
    const canonical = { ...(stillIdle ? idle : DEVICE), identifier: "canonical-device" };
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle, SECOND_DEVICE] } }));
    await s.flag("device-details", JSON.stringify({ result: DEVICE }));
    await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [canonical, SECOND_DEVICE] } }));
    const result = await s.ok({ action: "build", ...s.built });
    assert.equal(result.details.target.deviceId, canonical.identifier);
    assert.equal(result.details.target.udid, DEVICE.properties.hardware.udid);
    assert.equal(await s.count("builds"), 1);
  });
}

for (const cancellation of ["stop", "caller"]) {
  test(cancellation + " cancellation stops a later device probe before a build or install", { timeout: 20_000 }, async t => {
    const s = await session(t);
    const unavailable = { ...DEVICE, properties: { ...DEVICE.properties,
      connection: { state: "unavailable", transportType: "wired" } } };
    const idleSecond = { ...SECOND_DEVICE, properties: { ...SECOND_DEVICE.properties,
      connection: { state: "disconnected", transportType: "wired" } } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [unavailable, idleSecond] } }));
    await s.flag("device-details-" + DEVICE.properties.hardware.udid, JSON.stringify({ result: unavailable }));
    await s.flag("hold-probe-" + SECOND_DEVICE.properties.hardware.udid);
    const caller = new AbortController();
    const { device, ...target } = s.built;
    const running = s.call({ action: "build", ...target }, caller.signal);
    const pid = await until(() => readFile(join(s.root, "device-probe.pid"), "utf8").then(Number, () => undefined),
      "the later candidate's probe to start");
    if (cancellation === "stop") {
      const stopped = await s.ok({ action: "stop" });
      assert.notEqual(stopped.details.cleanupPending, true);
    } else caller.abort();
    const result = await running;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cancelled/);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(getEventListeners(caller.signal, "abort").length, 0);
    assert.equal(await s.count("builds"), 0);
    assert.equal(await s.count("installs"), 0);
  });
}

test("new CLI processes reuse verified products but reject changed toolchains, products and targets", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await mkdir(join(s.repo, "Probe.xcodeproj"));
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ project: "Probe.xcodeproj", scheme: "Probe" }));
  const cli = (...args) => {
    const result = spawnSync(process.execPath, ["--import", platformPreload,
      fileURLToPath(new URL("../cli.ts", import.meta.url)), ...args], {
      cwd: s.repo, env: { ...process.env, XCODEBUG_TEST_PLATFORM: "darwin", XCODEBUG_AGENT_DIR: s.context.agentDir },
      encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout;
  };
  cli();
  assert.match(cli(), /build skipped:/);
  assert.equal(await s.count("builds"), 1);
  assert.equal(await s.count("installs"), 2);
  const installs = (await readFile(join(s.root, "installs"), "utf8")).trim().split("\n");
  assert.equal(installs[0], installs[1], "both processes install the same saved App");
  await s.flag("toolchain-version", "ChangedSDK");
  const rebuilt = cli();
  assert.match(rebuilt, /build succeeded/);
  assert.equal(await s.count("builds"), 2);
  const app = rebuilt.match(/^app: (.+)$/m)[1];
  await writeFile(join(app, "Probe"), "tampered saved product");
  assert.match(cli(), /build succeeded/);
  assert.equal(await s.count("builds"), 3);
  cli("--configuration", "Release");
  assert.equal(await s.count("builds"), 4);
  await writeFile(join(s.repo, "A.swift"), "// changed source\n");
  assert.match(cli(), /build succeeded/);
  assert.equal(await s.count("builds"), 5);
});

test("a failed rebuild in another session invalidates a saved App even during a reuse check", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const first = await s.ok({ action: "launch", ...s.built });
  await s.ok({ action: "stop" });
  assert.equal((await s.ok({ action: "build", ...s.built })).details.skipped, true);

  let other, shutdown;
  xcodebug({ cwd: s.repo, registerTool(value) { other = value; }, registerCommand() {}, sendMessage() {},
    on(name, fn) { if (name === "session_shutdown") shutdown = fn; } });
  let armed = true;
  const original = fs.promises.readdir;
  const hook = t.mock.method(fs.promises, "readdir", async (path, ...args) => {
    // Only the product signature walk requests Dirents. Background storage accounting reads names.
    if (armed && path === first.details.target.appPath && args[0]?.withFileTypes) {
      armed = false;
      const failed = await other.execute("rebuild", { action: "build", ...s.built, force: true }, undefined, undefined, s.context);
      assert.equal(failed.isError, true);
      assert.match(failed.content[0].text, /fixture build failed/);
    }
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await s.flag("fail-build");
    assert.match(await s.text({ action: "changes", ...s.built }), /rebuild needed: yes/);
    assert.equal(armed, false, "the forced rebuild ran during the first session's product check");
    assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "missing");
    const failed = await s.call({ action: "launch", ...s.built });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /fixture build failed/);
    assert.equal(await s.count("installs"), 1);
    await rm(join(s.root, "fail-build"));
    const next = await s.ok({ action: "launch", ...s.built });
    assert.notEqual(next.details.target.appPath, first.details.target.appPath);
    assert.equal(await s.count("builds"), 4);
    assert.equal(await s.count("installs"), 2);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); await shutdown(); }
});

test("one running client rebuilds after a toolchain switch and reuses the replacement", async t => {
  const s = await session(t);
  const first = await s.ok({ action: "build", ...s.built });
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "reusable");
  await s.flag("toolchain-version", "ChangedSDK");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "stale");
  assert.match(await s.text({ action: "changes", ...s.built }), /rebuild needed: yes/);
  const launch = await s.ok({ action: "launch", ...s.built });
  assert.notEqual(launch.details.target.appPath, first.details.appPath);
  assert.equal(await s.count("installs"), 1);
  await s.ok({ action: "stop" });
  assert.match(await s.text({ action: "changes", ...s.built }), /rebuild needed: no/);
  assert.equal((await s.ok({ action: "build", ...s.built })).details.skipped, true);
  assert.equal(await s.count("builds"), 2);
});

test("a toolchain switch during compilation leaves the completed App out of the reuse cache", async t => {
  const s = await session(t);
  await s.flag("switch-during-build", "NewXcode");
  const first = await s.ok({ action: "build", ...s.built });
  assert.match(first.content[0].text, /build was not cached because the Xcode toolchain changed/);
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "missing");
  const next = await s.ok({ action: "build", ...s.built });
  assert.notEqual(next.details.appPath, first.details.appPath);
  assert.equal((await s.ok({ action: "build", ...s.built })).details.skipped, true);
  assert.equal(await s.count("builds"), 2);
});
test("legacy relative receipts and pre-receipt history restore the original build log across cwd changes", async t => {
  const s = await session(t);
  const first = await s.ok({ action: "launch", ...s.built });
  await s.ok({ action: "stop" });
  const receipt = join(s.logs, (await readdir(s.logs)).find(name => BUILD_RECEIPT_NAME.test(name)));
  const history = join(s.logs, "runs", `${first.details.capture.id}.json`);
  const original = JSON.parse(await readFile(receipt, "utf8")).build.logFile;
  for (const path of [receipt, history]) {
    const record = JSON.parse(await readFile(path, "utf8"));
    record.build.logFile = relative(s.repo, original);
    await writeFile(path, JSON.stringify(record));
  }
  const alias = join(s.root, "agent-alias");
  await fs.promises.symlink(s.context.agentDir, alias);
  s.context.agentDir = alias;
  for (const source of ["receipt", "history"]) {
    if (source === "history") await rm(receipt);
    const status = await s.ok({ action: "buildStatus", ...s.built });
    assert.equal(status.details.buildState, "reusable", source);
    assert.equal(status.details.logFile, original, source);
  }
  const next = await s.ok({ action: "launch", ...s.built });
  const run = await s.ok({ action: "history", captureId: next.details.capture.id });
  assert.equal(run.details.runs[0].build.logFile, original);
  assert.equal(await s.count("builds"), 1);
});

test("legacy recovery opens the original log when a parent alias changes just before open", async t => {
  const s = await session(t);
  const first = await s.ok({ action: "launch", ...s.built });
  await s.ok({ action: "stop" });
  const receipt = join(s.logs, (await readdir(s.logs)).find(name => BUILD_RECEIPT_NAME.test(name)));
  const { build } = JSON.parse(await readFile(receipt, "utf8"));
  await rm(receipt);
  const original = s.context.agentDir, alias = join(s.root, "agent-alias"), other = join(s.root, "other");
  await fs.promises.symlink(original, alias);
  await mkdir(join(other, "logs", "xcodebug"), { recursive: true, mode: 0o700 });
  await writeFile(join(other, relative(original, build.logFile)), "unrelated build\n");
  s.context.agentDir = alias;
  const open = fs.promises.open;
  let switched = false;
  const hook = t.mock.method(fs.promises, "open", async (path, ...args) => {
    if (!switched && String(path).endsWith(relative(original, build.logFile))) {
      await rm(alias);
      await fs.promises.symlink(other, alias);
      switched = true;
    }
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const status = await s.ok({ action: "buildStatus", ...s.built });
    assert.equal(switched, true);
    assert.equal(status.details.buildState, "reusable");
    assert.equal(status.details.logFile, build.logFile);
    assert.equal(status.details.target.appPath, first.details.target.appPath);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("launch keeps both captures, archives and maintenance with the build when the agent alias moves", async t => {
  const s = await session(t);
  const original = s.context.agentDir, alias = join(s.root, "agent-alias"), other = join(s.root, "other");
  const otherLogs = join(other, "logs", "xcodebug");
  for (const root of [s.logs, otherLogs]) {
    await mkdir(join(root, "archive"), { recursive: true, mode: 0o700 });
    await writeFile(join(root, "archive", "old.tar"), "old snapshot");
  }
  await fs.promises.symlink(original, alias);
  s.context.agentDir = alias;
  await s.flag("edit-during-build");
  await s.flag("hold-build-display");
  const launch = s.ok({ action: "launch", ...s.built, dualChannel: true });
  try {
    await until(() => s.count("builds"), "the build to start before redirecting the agent directory");
    await rm(alias);
    await fs.promises.symlink(other, alias);
  } finally { await rm(join(s.root, "hold-build-display")); }
  const { capture } = (await launch).details;
  assert.ok(capture.logFile.startsWith(s.logs + "/"));
  await until(() => fs.existsSync(join(s.logs, ".xcodebug-storage-sweep")), "maintenance in the build directory");
  await s.ok({ action: "stop" });
  assert.deepEqual(await readdir(otherLogs), ["archive"]);
  assert.equal(await readFile(join(otherLogs, "archive", "old.tar"), "utf8"), "old snapshot");
  assert.deepEqual(await readdir(join(s.logs, "archive")), []);
  await rm(alias);
  await fs.promises.symlink(original, alias);
  const { runs } = (await s.ok({ action: "history" })).details;
  assert.deepEqual(runs.map(run => run.mode).sort(), ["console", "syslog"]);
  for (const run of runs) {
    assert.ok(run.logFile.startsWith(s.logs + "/"));
    assert.ok(run.build.logFile.startsWith(s.logs + "/build-"));
  }
  const saved = await readHistoricalLogs(join(alias, "logs", "xcodebug"), { captureId: capture.id, since: 0, limit: 20 });
  assert.match(saved.text, /instance 1 logging/);
  const exported = await s.ok({ action: "export", captureId: capture.id, includeLogs: true });
  assert.ok(exported.details.files.some(file => file.startsWith("build-")));
});

for (const existing of [true, false]) {
  test(`pod install keeps its log, build and maintenance in the original agent directory, redirect exists=${existing}`, async t => {
    const s = await session(t);
    const alias = join(s.root, "agent-alias"), other = join(s.root, "other");
    const otherLogs = join(other, "logs", "xcodebug");
    if (existing) {
      await mkdir(join(otherLogs, "archive"), { recursive: true, mode: 0o700 });
      await writeFile(join(otherLogs, "archive", "foreign.tar"), "foreign snapshot");
    }
    await fs.promises.symlink(s.context.agentDir, alias);
    s.context.agentDir = alias;
    await mkdir(join(s.repo, "Pods"));
    for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
    await writeFile(join(s.repo, "Probe.podspec"), 's.source_files = ["*.swift"]\n');
    await writeFile(join(s.root, "bin", "pod"), `#!/bin/sh
set -e
/bin/rm '${alias}'
/bin/ln -s '${other}' '${alias}'
echo "Pods installed"
`, { mode: 0o755 });
    const result = await s.ok({ action: "build", ...s.built });
    assert.equal(await fs.promises.readlink(alias), other);
    assert.ok(result.details.logFile.startsWith(s.logs + "/build-"));
    const podLog = (await readdir(s.logs)).find(file => file.startsWith("pod-install-"));
    assert.match(await readFile(join(s.logs, podLog), "utf8"), /Pods installed/);
    assert.ok(result.content[0].text.includes(join(s.logs, podLog)));
    await until(() => fs.existsSync(join(s.logs, ".xcodebug-storage-sweep")), "maintenance after pod install");
    if (existing) {
      assert.deepEqual(await readdir(otherLogs), ["archive"]);
      assert.equal(await readFile(join(otherLogs, "archive", "foreign.tar"), "utf8"), "foreign snapshot");
    } else assert.equal(fs.existsSync(other), false);
  });
}

test("build recovery and export refuse a symlink at the final storage directory", async t => {
  const s = await session(t);
  const { capture } = (await s.ok({ action: "launch", ...s.built })).details;
  await s.ok({ action: "stop" });
  const other = join(s.root, "linked-agent");
  await mkdir(join(other, "logs"), { recursive: true });
  await fs.promises.symlink(s.logs, join(other, "logs", "xcodebug"));
  s.context.agentDir = other;
  const before = await readdir(s.logs);
  const status = await s.call({ action: "buildStatus", ...s.built });
  assert.equal(status.isError, true);
  assert.match(status.content[0].text, /Cannot trust the storage directory/);
  assert.equal((await s.call({ action: "export", captureId: capture.id, includeLogs: true })).isError, true);
  assert.deepEqual(await readdir(s.logs), before);
});

test("a fresh native runtime recovers a verified pre-receipt App without rebuilding", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const first = await s.ok({ action: "launch", ...s.built });
  await s.ok({ action: "stop" });
  for (const name of await readdir(s.logs)) if (BUILD_RECEIPT_NAME.test(name)) await rm(join(s.logs, name));
  let tool;
  xcodebug({ cwd: s.repo, registerTool(value) { tool = value; }, on() {}, registerCommand() {}, sendMessage() {} });
  const call = args => tool.execute("test-recovered", { push: "off", dualChannel: false, ...args }, undefined, undefined, s.context);
  try {
    const next = await call({ action: "launch", ...s.built });
    assert.ok(!next.isError, next.content[0].text);
    assert.match(next.content[0].text, /^reusing verified build /);
    assert.equal(next.details.target.appPath, first.details.target.appPath);
    assert.equal(await s.count("builds"), 1);
    assert.equal(await s.count("installs"), 2);
    assert.ok((await readdir(s.logs)).some(name => BUILD_RECEIPT_NAME.test(name)));
  } finally { await call({ action: "stop" }); }
});


test("generated products in a project-local agent directory do not invalidate build reuse", async t => {
  const s = await session(t);
  s.context.agentDir = join(s.repo, "debug-output");
  const first = await s.ok({ action: "build", ...s.built });
  assert.doesNotMatch(first.content[0].text, /working tree changed/);
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "reusable");
  assert.equal((await s.ok({ action: "build", ...s.built })).details.skipped, true);
  assert.equal(await s.count("builds"), 1);

  await writeFile(join(s.context.agentDir, "Source.swift"), "// an actual source change\n");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "stale");
});

test("native command results retain failures without waking an unsolicited model turn", { timeout: 30_000 }, async t => {
  const s = await session(t);

  await s.native("stop keepApp=invalid");
  let message = s.messages.at(-1);
  assert.equal(message.details.isError, true);
  assert.deepEqual(message.options, { deliverAs: "nextTurn", triggerTurn: false });

  await s.native("stop keepApp=invalid push=wake");
  message = s.messages.at(-1);
  assert.equal(message.details.isError, true);
  assert.deepEqual(message.options, { deliverAs: "nextTurn", triggerTurn: false });

  await s.native(`launch device="${s.prebuilt.device}" appPath="${s.prebuilt.appPath}" bundleId="${s.prebuilt.bundleId}" command="exit 1" push=off`);
  message = s.messages.at(-1);
  assert.equal(message.details.isError, true);
  assert.deepEqual(message.options, { deliverAs: "nextTurn", triggerTurn: false });

  await s.native(`launch device="${s.prebuilt.device}" appPath="${s.prebuilt.appPath}" bundleId="${s.prebuilt.bundleId}" command="exit 0" push=off`);
  message = s.messages.at(-1);
  assert.equal(message.details.isError, false);
  assert.deepEqual(message.options, { deliverAs: "steer", triggerTurn: true });

  await s.native('await command="exit 1" push=wake');
  message = s.messages.at(-1);
  assert.equal(message.details.isError, true);
  assert.deepEqual(message.options, { deliverAs: "steer", triggerTurn: true });

  await s.native("status push=wake");
  message = s.messages.at(-1);
  assert.deepEqual(message.options, { deliverAs: "steer", triggerTurn: true });
});

test("structured results expose device diagnostics and a status summary", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const devices = await s.ok({ action: "devices" });
  assert.equal(devices.details.action, "devices");
  assert.equal(devices.details.phase, "device");
  assert.equal(devices.details.diagnostics.physical, 1);
  const idle = await s.ok({ action: "status" });
  assert.deepEqual(idle.details.summary, { total: 0, running: 0, ended: 0, console: 0, syslog: 0, activeCaptureId: undefined });
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  assert.equal(launched.details.action, "launch");
  assert.equal(launched.details.phase, "launch");
  assert.equal(launched.details.target.device, "Test");
  assert.equal(launched.details.target.deviceId, s.prebuilt.device);
  assert.equal(launched.details.target.udid, "test-udid");
  assert.equal(launched.details.target.bundleId, s.prebuilt.bundleId);
  assert.equal(launched.details.requestedTarget.device, s.prebuilt.device);
  const active = await s.ok({ action: "status" });
  assert.equal(active.details.summary.total, active.details.captures.length);
  assert.equal(active.details.summary.running, active.details.captures.filter(capture => capture.running).length);
  assert.equal(active.details.summary.console, 1);
  assert.ok(active.details.summary.running >= 1);
  assert.ok(active.details.captures.some(capture => capture.mode === "console"));
  await s.ok({ action: "stop" });
});

test("launch reports the failed stage and never starts the appended command", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const command = `: > '${join(s.root, "command-ran")}'`;
  await s.flag("fail-install");
  const failedInstall = await s.call({ action: "launch", ...s.prebuilt, command });
  assert.equal(failedInstall.isError, true);
  assert.equal(failedInstall.details.phase, "install");
  assert.equal(failedInstall.details.exitCode, 19);
  assert.notEqual(failedInstall.details.cancelled, true);
  assert.match(failedInstall.content[0].text, /fixture install refused/);
  assert.equal(failedInstall.details.target.appPath, s.app);
  await rm(join(s.root, "fail-install"));
  await s.flag("fail-launch");
  await s.native(`launch appPath="${s.app}" device=test-udid push=off command="${command}"`);
  const message = s.messages.at(-1);
  assert.equal(message.details.isError, true);
  assert.equal(message.details.phase, "launch");
  assert.equal(message.details.exitCode, 20);
  assert.equal(message.details.target.deviceId, s.prebuilt.device);
  assert.match(message.details.logFile, /console-.*\.log$/);
  assert.match(message.content, /fixture launch refused/);
  await s.flag("no-launch-result");
  const unconfirmed = await s.call({ action: "launch", ...s.prebuilt, command });
  assert.equal(unconfirmed.isError, true);
  assert.equal(unconfirmed.details.phase, "launch");
  assert.equal(unconfirmed.details.exitCode, 20);
  assert.match(unconfirmed.content[0].text, /fixture launch refused/);
  assert.equal(await s.count("command-ran"), 0);
  await s.flag("bad-table");
  const delayed = await s.call({ action: "launch", ...s.prebuilt, command });
  assert.equal(delayed.isError, true);
  assert.equal(delayed.details.phase, "launch");
  assert.equal(delayed.details.exitCode, 20);
  assert.equal(await s.count("command-ran"), 0);
});

test("an app that exits during startup never starts the attached command", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("slow-table");
  await s.flag("die");
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  const result = await s.call({ action: "launch", ...s.prebuilt,
    command: `: > '${join(s.root, "command-ran")}'` });
  assert.equal(result.isError, true);
  assert.equal(result.details.phase, "capture");
  assert.equal(result.details.verdict, "app_crashed");
  assert.match(result.content[0].text, /command was not started/);
  assert.match(result.details.terminationReason, /scene-create watchdog/);
  assert.equal(await s.count("command-ran"), 0);
});

test("native launch reports an appended command verdict", { timeout: 10_000 }, async t => {
  const s = await session(t);
  await s.native(`launch appPath="${s.app}" device=test-udid push=off command="exit 7"`);
  const { details } = s.messages.at(-1);
  assert.equal(details.phase, "command");
  assert.equal(details.exitCode, 7);
  assert.equal(details.verdict, "command_failed");
});

test("local capture queries and cleanup remain available without a Mac execution host", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  const id = launched.details.capture.id;
  s.setPlatform("linux");
  const waited = await s.ok({ action: "wait", captureId: id, match: "instance 1 logging", timeoutSeconds: 2 });
  assert.equal(waited.details.matched, 1);
  assert.match((await s.ok({ action: "logs", captureId: id })).content[0].text, /instance 1 logging/);
  assert.ok((await s.ok({ action: "history" })).details.runs.some(run => run.captureId === id));
  assert.ok((await s.ok({ action: "status" })).details.captures.some(capture => capture.id === id));
  const stopped = await s.ok({ action: "stop" });
  assert.equal(stopped.details.captures.find(capture => capture.id === id).running, false);
});

test("restart uses the original directory for config, build and the replayed command", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const other = join(s.root, "other");
  const commands = join(s.root, "command-cwds");
  const original = fs.realpathSync(s.repo);
  await mkdir(other);
  await writeFile(join(other, ".xcodebug.json"), "invalid JSON");
  await s.ok({ action: "launch", ...s.built, command: `/bin/pwd -P >> '${commands}'` });
  s.context.cwd = other;
  await s.ok({ action: "restart" });
  for (const trace of [join(s.root, "builds"), commands]) {
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [original, original]);
  }
});

test("restart replays the effective profile environment and accepts an explicit replacement", async t => {
  const s = await session(t);
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({
    environment: { TOP_LEVEL_ONLY: "default" },
    profiles: { qa: { environment: { QA: "enabled", SHARED: "profile" } } },
  }));
  await s.ok({ action: "launch", ...s.built, profile: "qa", environment: { SHARED: "explicit" } });
  await s.ok({ action: "restart" });
  await s.ok({ action: "restart", environment: {} });
  const environments = (await readFile(join(s.root, "launch-environments"), "utf8")).trim().split("\n").map(JSON.parse);
  const effective = { OS_ACTIVITY_DT_MODE: "YES", QA: "enabled", SHARED: "explicit" };
  assert.deepEqual(environments, [effective, effective, { OS_ACTIVITY_DT_MODE: "YES" }]);
});

test("captures and restart recipes stay isolated by physical device", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.flag("second-device");
  const first = (await s.ok({ action: "launch", ...s.prebuilt, scheme: "Primary", terminateExisting: false })).details.capture;
  const second = (await s.ok({ action: "launch", ...s.prebuilt, device: "second-udid", scheme: "Secondary", terminateExisting: false })).details.capture;
  const running = () => s.ok({ action: "status" }).then(result => result.details.captures.filter(c => c.running));
  assert.deepEqual((await running()).map(c => c.id), [first.id, second.id]);
  const ambiguousLogs = await s.call({ action: "logs" });
  assert.equal(ambiguousLogs.isError, true);
  assert.match(ambiguousLogs.content[0].text, /Several devices/);
  const wrongDevice = await s.call({ action: "logs", device: "second-udid", captureId: first.id });
  assert.equal(wrongDevice.isError, true);
  assert.match(wrongDevice.content[0].text, /Unknown capture/);
  assert.equal((await s.ok({ action: "logs", device: "second-udid" })).details.captureId, second.id);
  const ambiguous = await s.call({ action: "restart" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Several devices/);
  const restarted = await s.ok({ action: "restart", device: "Tes", project: s.built.project, terminateExisting: false, dualChannel: false });
  assert.equal(restarted.details.target.scheme, "Primary");
  assert.equal(restarted.details.target.udid, "test-udid");
  assert.deepEqual((await running()).map(c => c.id), [second.id, restarted.details.target.captureId]);
  const finished = await s.ok({ action: "await", device: "test-udid", command: ":" });
  assert.equal(finished.details.captureId, restarted.details.target.captureId);
  assert.deepEqual((await running()).map(c => c.id), [second.id]);
  await s.ok({ action: "stop", device: "Second" });
  assert.deepEqual(await running(), []);
});

test("bare restart replays the last launch even if only another device is capturing", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.flag("second-device");
  const first = (await s.ok({ action: "launch", ...s.prebuilt, ...s.built, scheme: "Primary" })).details.capture;
  const replayed = join(s.root, "replayed");
  await s.ok({ action: "launch", ...s.prebuilt, ...s.built, device: "second-device",
    scheme: "Secondary", command: `echo replay >> '${replayed}'` });
  const result = await s.ok({ action: "restart" });
  assert.equal(result.details.target.deviceId, "second-device");
  assert.equal(result.details.target.scheme, "Secondary");
  assert.equal(await s.count("replayed"), 2);
  assert.equal((await s.capture()).id, first.id);
  assert.equal((await s.capture()).running, true);
});

test("clearing the focused capture preserves legacy implicit read and command selection", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const first = (await s.ok({ action: "syslog", device: "test-device", processName: "First" })).details.capture;
  const second = (await s.ok({ action: "syslog", device: "test-device", processName: "Second" })).details.capture;
  const focus = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
  await s.ok({ action: "stop", captureId: focus.id });
  const ambiguous = await s.call({ action: "logs" });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Several captures/);
  await s.ok({ action: "stop", captureId: second.id });
  assert.equal((await s.ok({ action: "logs" })).details.captureId, first.id);
  const run = await s.ok({ action: "await", command: "echo legacy-command" });
  assert.match(run.content[0].text, /legacy-command/);
  assert.equal(run.details.captureId, undefined);
  const terminate = await s.call({ action: "terminate" });
  assert.equal(terminate.isError, true);
  assert.match(terminate.content[0].text, /unverified|requires bundleId or an active capture/);
  assert.equal((await s.capture()).running, true);
});

test("each workspace regenerates its Pods project for the same new source file", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const installs = join(s.root, "pod-installs");
  await writeFile(join(s.root, "bin", "pod"), `#!/bin/sh\n/bin/pwd -P >> '${installs}'\n`, { mode: 0o755 });
  await writeFile(join(s.repo, "Probe.podspec"), 's.name = "Probe"\ns.source_files = "Classes/**/*"\n');
  await mkdir(join(s.repo, "Classes"));
  await writeFile(join(s.repo, "Classes", "New.swift"), "// new source\n");

  const workspaces = ["First", "Second"].map(name => join(s.repo, name));
  for (const dir of workspaces) {
    await mkdir(join(dir, "Pods"), { recursive: true });
    await mkdir(join(dir, "Probe.xcworkspace"));
    for (const name of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) {
      await writeFile(join(dir, name), "synced\n");
    }
  }
  for (const dir of [...workspaces, workspaces[0]]) {
    await s.ok({ action: "build", workspace: join(dir, "Probe.xcworkspace"), scheme: "Probe", device: "test-device" });
  }
  assert.deepEqual((await readFile(installs, "utf8")).trim().split("\n"), workspaces.map(dir => fs.realpathSync(dir)));
});

test("pod source moves regenerate the selected workspace once per file-list change", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await writeFile(join(s.root, "bin", "pod"), `#!/bin/sh\necho installed >> '${join(s.root, "pod-installs")}'\n`, { mode: 0o755 });
  await mkdir(join(s.repo, "Pods"));
  await mkdir(join(s.repo, "Classes"));
  await writeFile(join(s.repo, "Probe.podspec"), 's.name = "Probe"\ns.source_files =\n  "Classes/**/*"\n');
  await mkdir(join(s.repo, "Extras"));
  await writeFile(join(s.repo, "Extras", "Existing.swift"), "// outside the original source_files\n");
  for (const name of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, name), "synced\n");
  s.git("config", "status.renames", "true");
  s.git("add", "-A");
  s.git("commit", "-qm", "pod fixture");
  s.git("mv", "A.swift", "Classes/A.swift");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.podInstallNeeded, true);
  await s.ok({ action: "build", ...s.built });
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "reusable");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 1);
  s.git("mv", "Classes/A.swift", "A.swift");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 2, "undoing the move restores the original generated source list");

  s.git("mv", "A.swift", "Classes/A.swift");
  await writeFile(join(s.repo, "Classes", "New.swift"), "// untracked source\n");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 3);
  s.git("commit", "-qm", "move pod source");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.podInstallNeeded, false,
    "committing part of the installed source-list changes must not reinstall Pods");
  s.git("add", "Classes/New.swift");
  s.git("commit", "-qm", "add pod source");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.podInstallNeeded, false,
    "committing the remaining installed source-list change must not reinstall Pods");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 3);

  await writeFile(join(s.repo, "Classes", "Installed.swift"), "// installed source\n");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 4);
  await writeFile(join(s.repo, "Classes", "Uninstalled.swift"), "// uninstalled source\n");
  s.git("add", "Classes/Installed.swift", "Classes/Uninstalled.swift");
  s.git("commit", "-qm", "commit mixed pod sources");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 5,
    "a new source committed with an already installed source must regenerate Pods");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.buildState, "reusable");

  await writeFile(join(s.repo, "Classes", "Applied.swift"), "// applied source\n");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 6);
  const expandedSpec = 's.name = "Probe"\ns.source_files = [\n  "Classes/**/*",\n  "Extras/**/*",\n]\n';
  await writeFile(join(s.repo, "Probe.podspec"), expandedSpec);
  s.git("add", "Probe.podspec", "Classes/Applied.swift");
  s.git("commit", "-qm", "include existing source in the Pod");
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.podInstallNeeded, true,
    "a source_files expansion can add a tracked source without a Git path addition");
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 7);
  await writeFile(join(s.repo, "Probe.podspec"), `${expandedSpec}s.summary = "Updated summary"\n`);
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("pod-installs"), 7, "metadata edits do not change source_files");
});

test("an unreadable Pods source list blocks build and launch", async t => {
  const s = await session(t);
  await mkdir(join(s.repo, "Pods"));
  for (const name of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, name), "synced\n");
  await writeFile(join(s.repo, "Probe.podspec"), 's.name = "Probe"\ns.source_files = "*.swift"\n');
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  await writeFile(join(s.root, "bin", "git"), `#!/bin/sh\n[ "$1" = ls-files ] && exit 42\nexec '${git}' "$@"\n`, { mode: 0o755 });
  for (const action of ["build", "launch"]) {
    const result = await s.call({ action, ...s.built });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Cannot verify the Pods installation inputs.*Cannot enumerate local pod sources/);
  }
  assert.equal(await s.count("builds"), 0);
  assert.equal(await s.count("installs"), 0);
  await s.ok({ action: "build", ...s.built, installPods: false });
});

test("updating Pods invalidates builds for every scheme, even if the Git tree and lockfiles stay the same", async t => {
  const s = await session(t);
  await writeFile(join(s.root, "bin", "pod"), `#!/bin/sh\necho installed >> '${join(s.root, "pod-installs")}'\n`, { mode: 0o755 });
  await mkdir(join(s.repo, "Pods"));
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
  const other = { ...s.built, scheme: "Other" };
  for (const target of [s.built, other]) await s.ok({ action: "build", ...target, installPods: false });
  assert.equal(await s.count("pod-installs"), 0);
  assert.equal((await s.ok({ action: "buildStatus", ...s.built })).details.podInstallNeeded, true);
  await s.ok({ action: "build", ...s.built });
  assert.equal(await s.count("builds"), 3);
  assert.equal((await s.ok({ action: "buildStatus", ...other, installPods: false })).details.buildState, "stale");
  await s.ok({ action: "build", ...other });
  assert.equal(await s.count("builds"), 4);
  assert.equal(await s.count("pod-installs"), 1);
});

// Pi's editor waits for each slash handler before dispatching the next input.
async function submit(s, args) {
  const returned = await Promise.race([s.native(args).then(() => true), delay(0).then(() => false)]);
  assert.ok(returned, `Pi input blocked by ${args}`);
}

test("Pi TUI admits work before returning and stop cancels running and queued commands", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const pidFile = join(s.root, "command.pid");
  await submit(s, `await command="echo $$ > '${pidFile}'; exec /bin/sleep 120"`);
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "running command");
  await submit(s, "devices");
  await s.native("stop");
  assert.match(s.messages.at(-1).content, /cancelled 2 operation/);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await s.count("device-queries"), 0);
  assert.equal(s.messages.filter(m => m.details.isError).length, 2);
  assert.equal(s.uiState.status, undefined);
  await submit(s, "devices");
  await until(() => s.messages.at(-1).details.action === "devices", "post-stop result");
  assert.equal(s.messages.at(-1).details.isError, false);
  assert.equal(await s.count("device-queries"), 1);
});

test("Pi TUI queues implicit wait and logs until launch, delivering each result once", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const startup = holdCaptureStartup(s.logs, "mkdtemp");
  try {
    await submit(s, `launch device=test-device appPath="${s.app}" push=off dualChannel=false`);
    await until(startup.entered, "launch before capture registration");
    await submit(s, 'wait match="instance 1 logging" timeoutSeconds=3');
    await submit(s, "logs");
    await submit(s, "wait captureId=missing match=never");
    await until(() => s.messages.length, "immediate invalid capture response");
    assert.equal(s.messages.length, 1);
    assert.match(s.messages[0].content, /Unknown capture/);
  } finally {
    startup.restore();
  }
  await until(() => s.messages.some(m => m.details.action === "logs"), "queued log read");
  const results = s.messages.slice(1);
  assert.deepEqual(results.map(m => m.details.action), ["launch", "wait", "logs"]);
  for (const message of results) {
    assert.equal(message.details.isError, false, message.content);
    assert.equal(message.display, true);
    assert.deepEqual(message.options, { triggerTurn: false }, "Pi must append the result without waiting for a model turn");
    assert.ok(!s.notifications.some(n => n.message === message.content), "a result must not appear twice");
  }
  assert.equal(results[1].details.target.captureId, results[0].details.target.captureId);
  assert.equal(results[2].details.target.captureId, results[0].details.target.captureId);
  assert.match(results[2].content, /instance 1 logging/);
});

for (const stage of ["build", "install", "restart", "syslog"]) {
  test(`Pi TUI queued reads reject old evidence after failed ${stage}`, { timeout: 15_000 }, async t => {
    const s = await session(t, piExtension);
    s.context.mode = "tui";
    const old = (await s.ok({ action: "launch", ...s.prebuilt, scheme: "Probe" })).details.capture;
    const start = stage === "syslog" ? "syslog device=test-device"
      : stage === "install" ? `launch device=test-device appPath="${s.app}"`
      : `${stage === "restart" ? "restart" : "launch"} project="${s.built.project}" scheme=Probe device=test-device`;
    if (stage !== "syslog") await s.flag(stage === "install" ? "fail-install" : "fail-build");
    await s.flag("pause-devices");
    try {
      await submit(s, `${start} push=off`);
      await submit(s, `wait match="instance 1 logging" command=": > '${join(s.root, "wrong-run")}'"`);
      await submit(s, "logs");
      await submit(s, `logs captureId=${old.id}`);
      await submit(s, "devices");
    } finally { await rm(join(s.root, "pause-devices")); }
    await until(() => s.messages.some(m => m.details.action === "devices"), "independent command after failed startup");
    const [failed, wait, logs, historical, devices] = s.messages;
    assert.equal(failed.details.isError, true, failed.content);
    for (const query of [wait, logs]) {
      assert.equal(query.details.isError, true, query.content);
      assert.match(query.content, /failed to start a capture/);
      assert.doesNotMatch(query.content, /instance 1 logging/);
      assert.deepEqual(query.options, { triggerTurn: false });
    }
    assert.equal(await s.count("wrong-run"), 0);
    assert.match(historical.content, /instance 1 logging/);
    assert.equal(historical.details.target.captureId, old.id);
    assert.equal(devices.details.isError, false);
  });
}

test("Pi TUI scopes failed starts before discovery to the requested device and its aliases", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.flag("second-device");
  await s.ok({ action: "launch", ...s.prebuilt });
  const other = (await s.ok({ action: "launch", ...s.prebuilt, device: "second-udid" })).details.capture;
  await writeFile(join(s.repo, ".xcodebug.json"), "invalid JSON");
  // Submit in one turn so all reads are admitted before the config failure settles.
  await Promise.all([
    s.native(`launch device=test-device appPath="${s.app}" push=off`),
    s.native("logs device=test-udid"),
    s.native("wait device=Test match=instance timeoutSeconds=1"),
    s.native("logs device=second-udid"),
    s.native('wait device=Second match="instance 2 logging" since=0 timeoutSeconds=2'),
  ]);
  await until(() => s.messages.length === 5, "reads after config failure");
  const [failed, sameLogs, sameWait, otherLogs, otherWait] = s.messages;
  assert.equal(failed.details.phase, "project");
  for (const rejected of [sameLogs, sameWait]) assert.match(rejected.content, /failed to start a capture/);
  for (const read of [otherLogs, otherWait]) {
    assert.equal(read.details.isError, false, read.content);
    assert.equal(read.details.target.captureId, other.id);
    assert.match(read.content, /instance 2 logging/);
  }
});

test("Pi TUI prioritizes an exact device over an overlapping name when discovery fails", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const second = structuredClone(SECOND_DEVICE);
  second.properties.state.name = "Test Pro";
  await s.flag("device-list", JSON.stringify({ result: { devices: [DEVICE, second] } }));
  const other = (await s.ok({ action: "launch", ...s.prebuilt, device: "second-udid" })).details.capture;
  await s.ok({ action: "launch", ...s.prebuilt });
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ device: "Test" }));
  await s.flag("device-list", JSON.stringify({ result: { devices: [] } }));
  for (const selector of ["device=Test", ""]) {
    const offset = s.messages.length;
    await Promise.all([
      s.native(`launch ${selector} appPath="${s.app}" push=off`),
      s.native("logs device=test-udid"),
      s.native("logs device=second-udid since=0"),
    ]);
    await until(() => s.messages.length === offset + 3, "device-specific reads after discovery failure");
    const [failed, rejected, independent] = s.messages.slice(offset);
    assert.match(failed.content, /No device matches "Test"/);
    assert.match(rejected.content, /failed to start a capture/);
    assert.equal(independent.details.target.captureId, other.id);
    assert.match(independent.content, /instance 1 logging/);
  }
});

test("Pi TUI uses the live device match over an old exact name when USB validation fails", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const second = structuredClone(SECOND_DEVICE);
  second.properties.state.name = "Test Pro";
  await s.flag("device-list", JSON.stringify({ result: { devices: [DEVICE, second] } }));
  const first = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
  await s.ok({ action: "launch", ...s.prebuilt, device: "second-udid" });
  for (const action of ["launch", "restart", "syslog"]) {
    const wifi = action === "launch";
    if (!wifi) {
      second.identifier = "refreshed-device";
      second.properties.state.name = "Test Pro Renamed";
    }
    second.properties.connection = wifi ? { state: "connected", transportType: "network" }
      : { state: "disconnected", transportType: "wired" };
    await s.flag("device-list", JSON.stringify({ result: { devices: [second] } }));
    await s.flag("device-details", JSON.stringify({ result: second }));
    const offset = s.messages.length;
    await Promise.all([
      s.native(`${action} device=Test push=off`),
      s.native(`wait device=second-udid match="instance 2 logging" since=0 command=": > '${join(s.root, "wrong-run")}'"`),
      s.native(`wait device=Test match="instance 1 logging" since=0 command=": > '${join(s.root, "wrong-run")}'"`),
      s.native("logs device=second-device"),
      s.native('logs device="Test Pro"'),
      s.native("logs device=test-udid since=0"),
    ]);
    await until(() => s.messages.length === offset + 6, "reads after the matched device failed USB validation");
    const [failed, byUdid, byRequest, byId, byName, independent] = s.messages.slice(offset);
    assert.match(failed.content, wifi ? /Test Pro is attached over Wi-Fi/ : /Test Pro Renamed is not available over USB/);
    for (const query of [byUdid, byRequest, byId, byName]) {
      assert.equal(query.details.isError, true);
      assert.match(query.content, /failed to start a capture/);
    }
    assert.equal(await s.count("wrong-run"), 0);
    assert.equal(independent.details.target.captureId, first.id);
    assert.match(independent.content, /instance 1 logging/);
  }
});

test("Pi TUI keeps crash evidence when the app exits before an appended command can run", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.flag("slow-table");
  await s.flag("die");
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  await submit(s, `launch device=test-device appPath="${s.app}" dualChannel=false push=off command=": > '${join(s.root, "command-ran")}'"`);
  await submit(s, "logs");
  await submit(s, 'wait match="instance 1 logging" since=0 timeoutSeconds=1');
  await until(() => s.messages.length === 3, "crash and queued evidence");
  const [launch, logs, wait] = s.messages;
  assert.equal(launch.details.verdict, "app_crashed", launch.content);
  assert.equal(await s.count("command-ran"), 0);
  assert.match(logs.details.terminationReason, /scene-create watchdog/);
  for (const read of [logs, wait]) {
    assert.equal(read.details.isError, false, read.content);
    assert.equal(read.details.target.captureId, launch.details.target.captureId);
    assert.match(read.content, /instance 1 logging/);
  }
});

test("Pi TUI binds each queued read to its own start even across a failed predecessor", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.flag("pause-devices");
  try {
    await submit(s, "syslog device=test-device push=off");
    await submit(s, "logs");
    await submit(s, `launch device=test-device appPath="${s.app}" dualChannel=false push=off`);
    await submit(s, "logs");
  } finally { await rm(join(s.root, "pause-devices")); }
  await until(() => s.messages.length === 4, "independent capture after failed syslog");
  const [failed, skipped, launched, logs] = s.messages;
  assert.equal(failed.details.isError, true);
  assert.match(skipped.content, /failed to start a capture/);
  assert.equal(launched.details.isError, false, launched.content);
  assert.equal(logs.details.target.captureId, launched.details.target.captureId);
  assert.match(logs.content, /instance 1 logging/);
});

test("Pi TUI queued reads honor the most recent start and preserve other device selection", { timeout: 20_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.flag("second-device");
  await s.flag("pause-devices");
  try {
    await submit(s, `launch device=test-device appPath="${s.app}" dualChannel=false push=off`);
    await submit(s, "syslog device=second-udid processName=Other push=off");
    await submit(s, "logs device=test-udid");
    await submit(s, "logs device=Second");
    await submit(s, "logs");
  } finally { await rm(join(s.root, "pause-devices")); }
  await until(() => s.messages.length === 5, "queries on two devices");
  const [first, second, primary, other, ambiguous] = s.messages;
  assert.equal(first.details.isError, false, first.content);
  assert.equal(second.details.isError, false, second.content);
  assert.equal(primary.details.target.captureId, first.details.target.captureId);
  assert.equal(other.details.target.captureId, second.details.target.captureId);
  assert.match(ambiguous.content, /Several devices/);
});

test("Pi TUI reports errors without waking unless a valid request opted in", async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.native("stop keepApp=invalid push=wake");
  assert.equal(s.messages[0].details.isError, true);
  assert.deepEqual(s.messages[0].options, { triggerTurn: false });
  await submit(s, "wait captureId=missing match=never push=wake");
  await until(() => s.messages.length === 2, "explicit error notification");
  assert.deepEqual(s.messages[1].options, { deliverAs: "steer", triggerTurn: true });
  await submit(s, 'status command="exit 0"');
  await until(() => s.messages.length === 3, "successful appended command notification");
  assert.deepEqual(s.messages[2].options, { deliverAs: "steer", triggerTurn: true });
});

test("Pi TUI cancels queued capture reads before launch finishes installing", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  await s.flag("hold-install");
  await submit(s, `launch device=test-device appPath="${s.app}" push=off`);
  await until(() => s.count("install.pid"), "pending installation");
  await submit(s, "wait match=READY");
  await submit(s, "logs");
  await s.native("stop");
  assert.match(s.messages.at(-1).content, /cancelled 3 operation/);
  const cancelled = s.messages.slice(0, -1);
  assert.deepEqual(cancelled.map(m => m.details.action), ["launch", "wait", "logs"]);
  for (const { details, content } of cancelled) {
    assert.equal(details.cancelled, true, content);
    assert.equal(details.isError, true);
    assert.equal(details.retryable, false);
  }
  for (const message of s.messages) assert.deepEqual(message.options, { triggerTurn: false });
  assert.equal(cancelled[0].details.phase, "install");
  assert.match(cancelled[0].content, /install cancelled/);
  assert.doesNotMatch(cancelled[0].content, /install failed/);
  assert.equal(await s.count("launches"), 0);
});

test("Pi TUI reload detaches the old context before late cleanup and stop complete", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const startup = holdCaptureStartup(s.logs, "mkdtemp");
  const stderr = [];
  t.mock.method(console, "error", (...args) => stderr.push(args.join(" ")));
  const descriptors = Object.getOwnPropertyDescriptors(s.context);
  const staleReads = [];
  try {
    await submit(s, `launch device=test-device appPath="${s.app}" push=wake dualChannel=false`);
    await until(startup.entered, "launch to hold a cleanup resource");
    await submit(s, 'stop command="echo should-not-run"');
    const drained = assert.rejects(s.call({ action: "devices" }), /session is shutting down/);
    await Promise.race([s.shutdown(), delay(4_500).then(() => assert.fail("reload waited past the cleanup budget"))]);
    assert.ok(s.notifications.some(n => n.level === "warning" && /cleanup incomplete/.test(n.message)));
    const notices = s.notifications.length;
    for (const key of Object.keys(descriptors)) {
      Object.defineProperty(s.context, key, { configurable: true, get() {
        staleReads.push(key);
        throw new Error(`stale Pi context: ${key}`);
      } });
    }
    startup.release();
    await drained;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(staleReads, []);
    assert.equal(s.messages.length, 0);
    assert.equal(s.notifications.length, notices);
    assert.deepEqual(stderr, [], "Pi already received the warning through its UI");
    assert.equal(await s.count("launches"), 0);
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
  } finally {
    Object.defineProperties(s.context, descriptors);
    startup.restore();
  }
});

test("Pi TUI can stop a command appended to stop and suppresses results after shutdown", { timeout: 15_000 }, async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const pidFile = join(s.root, "command.pid");
  await submit(s, `stop command="echo $$ > '${pidFile}'; exec /bin/sleep 120"`);
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "appended command");
  await s.native("stop");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.match(s.messages.at(-1).content, /cancelled 1 operation/);
  await s.flag("hold-devices");
  await submit(s, "devices push=wake");
  await until(() => s.count("device-query.pid"), "device discovery");
  await submit(s, "devices");
  const delivered = s.messages.length, notices = s.notifications.length;
  await s.shutdown();
  assert.equal(s.messages.length, delivered, "old results must not wake the next session");
  assert.equal(s.notifications.length, notices);
  assert.equal(await s.count("device-queries"), 1);
});

test("Pi TUI admits an immediate stop before the queued command starts", async t => {
  const s = await session(t, piExtension);
  s.context.mode = "tui";
  const pending = s.native("devices");
  await s.native("stop");
  await pending;
  assert.match(s.messages.at(-1).content, /cancelled 1 operation/);
  assert.equal(await s.count("device-queries"), 0);
});

for (const mode of ["rpc", "print", "json", "omp"]) {
  test(`${mode} still waits for native command results`, async t => {
    const s = await session(t, mode === "omp" ? xcodebug : piExtension);
    s.context.mode = mode === "omp" ? "tui" : mode;
    await s.native("devices");
    assert.equal(s.messages.at(-1)?.details.action, "devices");
    assert.equal(s.messages.at(-1).details.isError, false);
  });
}

test("stop cancels an executing command even when no capture exists", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const caller = new AbortController();
  const pidFile = join(s.root, "stop-command.pid");
  const running = s.call({ action: "await", command: `echo $$ > '${pidFile}'; exec /bin/sleep 120` }, caller.signal);
  try {
    const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "command to start");
    assert.match(s.uiState.status, /command:/);
    const stopped = await s.ok({ action: "stop" });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "stop must end the owned command before replying");
    assert.equal((await running).isError, true);
    assert.doesNotMatch(stopped.content[0].text, /nothing to stop/);
    assert.equal(caller.signal.aborted, false, "stop must not abort its caller's controller");
    assert.equal(getEventListeners(caller.signal, "abort").length, 0, "settlement removes caller cancellation listeners");
    assert.equal(s.uiState.status, undefined);
    assert.equal(s.uiState.widget, undefined);
    await s.ok({ action: "await", command: ":" });
  } finally {
    caller.abort();
    await running.catch(() => {});
  }
});

for (const [scenario, command] of [
  ["failure", "exit 7"],
  ["failure with a SIGINT-resistant descendant", "trap '' INT; /bin/sleep 8 & echo $! > drain.pid; exit 7"],
  ["timeout", "exec /bin/sleep 60"],
]) {
  test(`late stop preserves command ${scenario} while output drains`, { timeout: 10_000 }, async t => {
    const s = await session(t);
    const timedOut = scenario === "timeout";
    const original = childProcess.spawn;
    let stopping;
    const hook = t.mock.method(childProcess, "spawn", (file, args, options) => {
      const child = original(file, args, options);
      if (file === "/bin/sh" && args.includes(command)) {
        child.once("exit", () => { stopping = s.ok({ action: "stop" }); });
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const result = await s.call({ action: timedOut ? "status" : "await", command, timeoutSeconds: 1 });
      assert.ok(stopping, "stop arrived after process exit and before close");
      await stopping;
      assert.equal(result.isError, true);
      assert.equal(result.details.cancelled, false);
      assert.equal(result.details.timedOut, timedOut);
      assert.equal(result.details.retryable, timedOut);
      assert.equal(result.details.verdict, timedOut ? "command_timed_out" : "command_failed");
      if (!timedOut) assert.equal(result.details.exitCode, 7);
      assert.match(result.content[0].text, timedOut ? /timed out/ : /run verdict: command_failed/);
      if (command.includes("drain.pid")) {
        const pid = Number(await readFile(join(s.repo, "drain.pid"), "utf8"));
        await until(() => {
          try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
        }, "the pipe-holding descendant to exit", 1000);
      }
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("an install timeout remains retryable and distinct from a stop", { timeout: 10_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-install");
  const result = await s.call({ action: "install", device: s.prebuilt.device, appPath: s.app, timeoutSeconds: 1 });
  assert.equal(result.isError, true);
  assert.equal(result.details.timedOut, true);
  assert.notEqual(result.details.cancelled, true);
  assert.equal(result.details.retryable, true);
  assert.match(result.content[0].text, /install timed out/);
});

test("stop cancels installation before launch or syslog startup", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-install");
  const launching = s.native(`launch device="${s.prebuilt.device}" appPath="${s.prebuilt.appPath}" bundleId="${s.prebuilt.bundleId}" dualChannel=true push=off`);
  const pid = await until(() => readFile(join(s.root, "install.pid"), "utf8").then(Number, () => undefined), "installation to start");
  const stopped = await s.ok({ action: "stop" });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await launching;
  assert.match(stopped.content[0].text, /cancelled/);
  assert.equal(await s.count("installs"), 1);
  assert.equal(await s.count("launches"), 0);
  assert.equal(await s.count("syslog.pid"), 0);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
});

test("native stop cancels build settings discovery and retains its log", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-build-settings");
  const launching = s.call({ action: "launch", ...s.built });
  await until(() => s.uiState.status?.includes("resolving App product"), "build settings query");
  await s.native("stop");
  const result = await launching;
  assert.equal(result.details.cancelled, true);
  assert.equal(result.details.phase, "build");
  assert.match(result.content[0].text, /build cancelled/);
  assert.match(await readFile(result.details.logFile, "utf8"), /-showBuildSettings/);
  assert.equal(await s.count("builds"), 0);
  assert.equal(await s.count("installs"), 0);
});

for (const stage of ["saving", "recording"]) {
  test(`Pi TUI stop while ${stage} a built App preserves build evidence`, { timeout: 15_000 }, async t => {
    const s = await session(t, piExtension);
    s.context.mode = "tui";
    let entered = false;
    const resume = Promise.withResolvers();
    const original = fs.promises.readdir;
    const hook = t.mock.method(fs.promises, "readdir", async (path, ...args) => {
      if (String(path).endsWith("/Probe.app") && args[0]?.withFileTypes &&
          String(path).includes("/.xcodebug-products-") === (stage === "recording")) {
        entered = true;
        await resume.promise;
      }
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      await submit(s, `launch project="${s.built.project}" scheme=Probe device=test-device push=off`);
      await until(() => entered, `${stage} product`);
      const stopping = s.native("stop");
      resume.resolve();
      await stopping;
      const [build, stop] = s.messages;
      assert.equal(build.details.phase, "build");
      assert.equal(build.details.action, "launch");
      assert.equal(build.details.cancelled, true);
      assert.equal(build.details.exitCode, 0);
      assert.equal(build.details.retryable, false);
      assert.equal(build.details.target.scheme, "Probe");
      assert.match(build.content, /build cancelled/);
      assert.ok(build.content.includes(build.details.logFile));
      assert.match(await readFile(build.details.logFile, "utf8"), /BUILD SUCCEEDED/);
      assert.match(stop.content, /cancelled 1 operation/);
      assert.equal(await s.count("installs"), 0);
      assert.equal(await s.count("launches"), 0);
      if (stage === "saving") assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-products-")), []);
    } finally {
      resume.resolve();
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("native stop cancels a no-capture build and already-admitted tool and native work", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-build");
  const building = s.native(`build device="${s.built.device}" project="${s.built.project}" scheme="${s.built.scheme}"`);
  const pid = await until(() => readFile(join(s.root, "build.pid"), "utf8").then(Number, () => undefined), "native build to start");
  const queries = await s.count("device-queries");
  const marker = join(s.root, "queued-command");
  const queuedTool = s.call({ action: "status", command: `: > '${marker}'` });
  const queuedNative = s.native("devices");
  await Promise.all([s.native("stop"), s.ok({ action: "stop" })]);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await queuedTool).isError, true);
  await Promise.all([building, queuedNative]);
  assert.equal(await s.count("queued-command"), 0, "an admitted command must not start after stop");
  assert.equal(await s.count("device-queries"), queries, "an admitted native discovery must not start after stop");
  assert.equal(await s.count("builds"), 1);
  const build = s.messages.find(message => message.details.action === "build");
  assert.equal(build.details.phase, "build");
  assert.equal(build.details.cancelled, true);
  assert.equal(build.details.retryable, false);
  assert.equal(build.details.timedOut, false);
  assert.equal(build.details.isError, true);
  assert.match(build.content, /build cancelled/);
  assert.doesNotMatch(build.content, /build failed/);
  assert.match(await readFile(build.details.logFile, "utf8"), /CompileC probe/);
  assert.ok(s.notifications.some(n => n.level === "info" && /build cancelled/.test(n.message)));
  const stop = s.messages.find(message => message.details?.action === "stop");
  assert.match(stop.content, /cancelled \d+ operation/);
  assert.doesNotMatch(stop.content, /nothing to stop/);
  assert.equal(s.messages.find(message => message.details?.action === "devices").details.isError, true);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
  await s.native("devices");
  assert.equal(s.messages.at(-1).details.isError, false, "calls after the stop boundary remain usable");
});

async function whileCacheHeld(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} waited for cache scanning`)), 1_000);
    })]);
  } finally { clearTimeout(timer); }
}

test("cache scanning does not block live logs, historical logs or diagnostic export", async t => {
  const s = await session(t);
  s.context.hasUI = false;
  const historical = (await s.ok({ action: "syslog", device: s.prebuilt.device, processName: "CoverageGap" })).details.capture;
  await s.ok({ action: "wait", captureId: historical.id, match: "connected:test-udid", timeoutSeconds: 2 });
  await s.ok({ action: "stop", captureId: historical.id });
  s.context.hasUI = true;
  const products = join(s.logs, ".xcodebug-build-cache", "a".repeat(64), "Products"), payload = join(products, "artifact");
  await mkdir(products, { recursive: true, mode: 0o700 });
  await writeFile(payload, "expired cache");
  const old = new Date(Date.now() - 31 * 86_400_000);
  await utimes(products, old, old);
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.promises.lstat;
  const mock = t.mock.method(fs.promises, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === payload) { reading.resolve(); await resume.promise; }
    return info;
  });
  syncBuiltinESMExports();
  try {
    const primary = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
    await whileCacheHeld(reading.promise, "the scan fixture");
    const live = await whileCacheHeld(s.ok({ action: "logs", captureId: primary.id, since: 0 }), "live logs");
    assert.match(live.content[0].text, /instance 1 logging/);
    let recovered;
    xcodebug({ cwd: s.repo, registerTool(value) { recovered = value; }, registerCommand() {}, on() {}, sendMessage() {} });
    const saved = await whileCacheHeld(recovered.execute("historical", { action: "logs", captureId: historical.id, since: 0 }, undefined, undefined, s.context), "historical logs");
    assert.ok(!saved.isError, saved.content[0].text);
    assert.equal(saved.details.historical, true);
    assert.match(saved.content[0].text, /connected:test-udid/);
    const exported = await whileCacheHeld(s.ok({ action: "export", captureId: primary.id, includeLogs: true }), "diagnostic export");
    assert.ok(exported.details.files.some(name => name.startsWith("console-")));
    assert.equal(await readFile(payload, "utf8"), "expired cache");
    const completed = maintenanceFinished(t, s.logs);
    resume.resolve();
    await completed;
    await assert.rejects(original(payload), { code: "ENOENT" });
  } finally {
    resume.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

function maintenanceFinished(t, root) {
  const completion = Promise.withResolvers();
  const watcher = fs.watch(root, (_event, name) => {
    if (String(name) === ".xcodebug-storage-sweep") completion.resolve();
  });
  const timer = setTimeout(() => completion.reject(new Error("automatic maintenance did not finish")), 8_000);
  const close = () => { clearTimeout(timer); watcher.close(); };
  t.after(close);
  return completion.promise.finally(close);
}

test("stop cancels background cache scanning after a successful build and the next run retries it", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const products = join(s.logs, ".xcodebug-build-cache", "a".repeat(64), "Products");
  const nested = join(products, "objects"), payload = join(nested, "artifact");
  await mkdir(nested, { recursive: true, mode: 0o700 });
  await writeFile(payload, "expired cache");
  const old = new Date(Date.now() - 31 * 86_400_000);
  await utimes(products, old, old);
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const original = fs.promises.lstat;
  const mock = t.mock.method(fs.promises, "lstat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (path === nested) { reading.resolve(); await resume.promise; }
    return info;
  });
  syncBuiltinESMExports();
  try {
    const built = await s.ok({ action: "build", ...s.built });
    await reading.promise;
    const stopping = s.ok({ action: "stop" });
    resume.resolve();
    const stopped = await stopping;
    assert.notEqual(stopped.details.cleanupPending, true);
    assert.equal(await s.count("builds"), 1, "the completed build is not cancelled retroactively");
    assert.equal(await readFile(payload, "utf8"), "expired cache", "stop interrupts maintenance before eviction");
    await assert.rejects(readFile(join(s.logs, ".xcodebug-storage-sweep")), { code: "ENOENT" });
    const completed = maintenanceFinished(t, s.logs);
    const reused = await s.ok({ action: "build", ...s.built });
    await completed;
    await assert.rejects(original(payload), { code: "ENOENT" });
    assert.equal(reused.details.target.appPath, built.details.target.appPath);
    assert.equal(await s.count("builds"), 1, "retrying maintenance must not force another compilation");
  } finally {
    resume.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a session retries background maintenance after a busy sweep is cancelled", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const products = join(s.logs, ".xcodebug-build-cache", "a".repeat(64), "Products"), payload = join(products, "artifact");
  await mkdir(products, { recursive: true, mode: 0o700 });
  await writeFile(payload, "expired cache");
  const old = new Date(Date.now() - 31 * 86_400_000);
  await utimes(products, old, old);
  const reading = Promise.withResolvers(), resume = Promise.withResolvers(), automaticFinished = Promise.withResolvers();
  const originalStat = fs.promises.lstat, originalOpen = fs.promises.open;
  const statHook = t.mock.method(fs.promises, "lstat", async (path, ...args) => {
    const info = await originalStat(path, ...args);
    if (path === payload) { reading.resolve(); await resume.promise; }
    return info;
  });
  let rootOpens = 0;
  const openHook = t.mock.method(fs.promises, "open", async (path, ...args) => {
    const handle = await originalOpen(path, ...args);
    if (path === s.logs && ++rootOpens === 2) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); automaticFinished.resolve(); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  const controller = new AbortController();
  const first = pruneLogs(s.logs, 30 * 86_400_000, controller.signal);
  void first.catch(() => {});
  try {
    await reading.promise;
    const built = await s.ok({ action: "build", ...s.built });
    await automaticFinished.promise;
    await s.ok({ action: "status" });
    assert.equal(await readFile(payload, "utf8"), "expired cache");
    await assert.rejects(readFile(join(s.logs, ".xcodebug-storage-sweep")), { code: "ENOENT" });
    controller.abort();
    resume.resolve();
    await assert.rejects(first, { name: "AbortError" });
    const completed = maintenanceFinished(t, s.logs);
    const reused = await s.ok({ action: "build", ...s.built });
    await completed;
    await assert.rejects(originalStat(payload), { code: "ENOENT" });
    assert.equal(reused.details.target.appPath, built.details.target.appPath);
    assert.equal(await s.count("builds"), 1);
  } finally {
    controller.abort();
    resume.resolve();
    await first.catch(() => {});
    statHook.mock.restore(); openHook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("native launch paints preparation before configuration I/O and clears on cancellation or error", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const config = join(s.repo, ".xcodebug.json");
  await writeFile(config, "{}");
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = fs.promises.readFile;
  const held = t.mock.method(fs.promises, "readFile", async (path, ...args) => {
    if (path === config) { reading.resolve(); await resume.promise; }
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  const launching = s.native(`launch device=${s.built.device} appPath="${s.app}" bundleId=test.probe dualChannel=false push=off`);
  try {
    await Promise.race([reading.promise, launching.then(() => assert.fail("configuration was never read"))]);
    assert.match(s.uiState.status, /launch · preparing/);
    assert.equal(s.uiState.widget, undefined);
    const stopping = s.ok({ action: "stop" });
    resume.resolve();
    await Promise.all([launching, stopping]);
    assert.equal(s.uiState.status, undefined);
    assert.equal(await s.count("launches"), 0);
    held.mock.restore();
    syncBuiltinESMExports();
    await writeFile(config, "invalid JSON");
    await s.native("launch");
    assert.equal(s.messages.at(-1).details.isError, true);
    assert.equal(s.uiState.status, undefined);
  } finally {
    resume.resolve();
    await launching;
    held.mock.restore();
    syncBuiltinESMExports();
  }
});

test("native launch uses only the footer until confirmed app logs are available", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await Promise.all(["hold-build-display", "hold-signing-display", "hold-build-settings", "hold-launch", "hold-app-log"].map(name => s.flag(name)));
  const launching = s.native(`launch device=${s.built.device} project="${s.built.project}" scheme=${s.built.scheme} dualChannel=false push=off`);
  try {
    await until(() => /resolving App product/.test(s.uiState.status ?? ""), "the App product query to reach the footer");
    assert.ok(s.uiState.status.includes(`scheme ${s.built.scheme} · build · resolving App product`));
    assert.equal(s.uiState.widget, undefined);
    await rm(join(s.root, "hold-build-settings"));
    await until(() => /last task: signing · 1 task lines/.test(s.uiState.status ?? ""), "the signing task to reach the footer");
    assert.doesNotMatch(s.uiState.status, /%|[█░]/);
    assert.equal(s.uiState.widget, undefined);
    await rm(join(s.root, "hold-signing-display"));
    await until(() => /last task: compiling · 2 task lines/.test(s.uiState.status ?? ""), "a later compile task to reach the footer");
    assert.ok(s.uiState.status.includes(`scheme ${s.built.scheme} · build · last task: compiling`));
    assert.equal(s.uiState.widget, undefined);
    await rm(join(s.root, "hold-build-display"));
    await until(() => s.count("launches"), "devicectl to start");
    assert.match(s.uiState.status, /launching test\.probe/);
    assert.equal(s.uiState.widget, undefined);
    await rm(join(s.root, "hold-launch"));
    await launching;
    assert.equal(s.messages.at(-1).details.isError, false);
    await s.ok({ action: "wait", match: "Waiting for the application to terminate", since: 0, timeoutSeconds: 2 });
    assert.match(s.uiState.status, /capturing/);
    assert.equal(s.uiState.widget, undefined);
    await s.flag("emit", "instance 1 logging\n");
    await until(() => s.uiState.widget?.some(row => row.includes("instance 1 logging")), "the running app's log widget");
    assert.doesNotMatch(s.uiState.widget.join("\n"), /Launched application with|Waiting for the application/);
    assert.match(s.uiState.status, /capturing/);
    await s.ok({ action: "stop" });
    assert.equal(s.uiState.widget, undefined);
  } finally {
    await s.call({ action: "stop" });
    await launching;
  }
});

test("native log widget prefers a capture with logs over a quiet push capture", { timeout: 10_000 }, async t => {
  const s = await session(t);
  await s.ok({ action: "syslog", device: "test-device", processName: "Other", push: "context" });
  await s.ok({ action: "syslog", device: "test-device", processName: "Burst" });
  await until(() => s.uiState.widget?.some(row => row.includes("filler line")), "the Burst capture's logs in the widget");
  assert.match(s.uiState.widget[0], /Burst/);
});

test("registered stop cancels native discovery before any install or capture startup", { timeout: 20_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-devices");
  const launching = s.native(`launch device="${s.prebuilt.device}" appPath="${s.prebuilt.appPath}" bundleId="${s.prebuilt.bundleId}" dualChannel=true push=off`);
  const pid = await until(() => readFile(join(s.root, "device-query.pid"), "utf8").then(Number, () => undefined), "device discovery to start");
  assert.match(s.uiState.status, /resolving/);
  const stopped = await s.ok({ action: "stop" });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await launching;
  assert.doesNotMatch(stopped.content[0].text, /nothing to stop/);
  assert.equal(await s.count("installs"), 0);
  assert.equal(await s.count("launches"), 0);
  assert.equal(await s.count("syslog.pid"), 0);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
  await rm(join(s.root, "hold-devices"));
  await s.ok({ action: "devices" });
});

test("native stop cancels a pod install without starting the build or appended command", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const pidFile = join(s.root, "pod.pid");
  await writeFile(join(s.root, "bin", "pod"), `#!/bin/sh\necho $$ > '${pidFile}'\nexec /bin/sleep 120\n`, { mode: 0o755 });
  await writeFile(join(s.repo, "Probe.podspec"), 's.name = "Probe"\ns.source_files = "Classes/**/*"\n');
  await mkdir(join(s.repo, "Classes"));
  await writeFile(join(s.repo, "Classes", "New.swift"), "// new source\n");
  await mkdir(join(s.repo, "Pods"));
  await mkdir(join(s.repo, "Probe.xcworkspace"));
  for (const name of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, name), "synced\n");
  const building = s.call({ action: "build", workspace: join(s.repo, "Probe.xcworkspace"), scheme: "Probe",
    device: "test-device", command: `: > '${join(s.root, "after-pods")}'` });
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "pod install to start");
  await s.native("stop");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await building).isError, true);
  assert.equal(await s.count("builds"), 0);
  assert.equal(await s.count("after-pods"), 0);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
});

test("scoped stop and invalid controls preserve an unrelated build and its UI owner", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "syslog", device: "test-device", processName: "Burst" })).details.capture.id;
  await until(() => s.uiState.widget?.[0]?.includes("capturing"), "live logs to reach the widget");
  await s.flag("hold-build");
  let settled = false;
  const building = s.native(`build device="${s.built.device}" project="${s.built.project}" scheme="${s.built.scheme}"`).then(() => { settled = true; });
  const pid = await until(() => readFile(join(s.root, "build.pid"), "utf8").then(Number, () => undefined), "unrelated build to start");
  const controlCtx = { ...s.context, ui: { setStatus() {}, setWidget() {}, notify() {} } };
  const control = params => s.tool.execute("control", params, undefined, undefined, controlCtx);
  await control({ action: "status" });
  await assert.rejects(control({ action: "stop", keepApp: "invalid" }), /keepApp/);
  const invalidCapture = await control({ action: "stop", captureId: "" });
  assert.equal(invalidCapture.isError, true);
  assert.equal(invalidCapture.details.phase, "stop");
  assert.match(invalidCapture.content[0].text, /Unknown capture/);
  await s.native("stop keepApp=invalid");
  assert.equal(s.messages.at(-1).details.isError, true);
  assert.match(s.uiState.status, /^🔨 xcodebug/);
  assert.match(s.uiState.widget?.[0] ?? "", /capturing.*Burst/);
  const stopped = await control({ action: "stop", captureId: id });
  assert.ok(!stopped.isError, stopped.content[0].text);
  assert.doesNotThrow(() => process.kill(pid, 0), "capture selection must not cancel an unrelated execution");
  assert.equal(settled, false);
  assert.match(s.uiState.status, /^🔨 xcodebug/);
  assert.equal(s.uiState.widget, undefined);
  const appendedMarker = join(s.root, "scoped-stop-command");
  const appended = s.call({ action: "stop", captureId: id, command: `: > '${appendedMarker}'` });
  await delay(20);
  assert.equal(fs.existsSync(appendedMarker), false, "a scoped stop's command must remain behind the unrelated build");
  assert.match(s.uiState.status, /^🔨 xcodebug/);
  assert.equal(s.uiState.widget, undefined);
  await control({ action: "stop" });
  await building;
  assert.equal((await appended).isError, true, "bare stop must cancel the scoped stop's preparing command");
  assert.equal(fs.existsSync(appendedMarker), false);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(s.uiState.status, undefined, "completion must clear the original build context, not the control context");
  assert.equal(s.uiState.widget, undefined);
});

test("stop keepApp=false still terminates the app when cancelling a command", { timeout: 30_000 }, async t => {
  for (const appended of [false, true]) await t.test(appended ? "appended" : "existing capture", async t => {
    const s = await session(t);
    const pidFile = join(s.root, "terminating-command.pid");
    const command = `echo $$ > '${pidFile}'; exec /bin/sleep 120`;
    const id = appended ? undefined : (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    const running = appended ? s.call({ action: "launch", ...s.prebuilt, command }) : s.call({ action: "await", captureId: id, command });
    const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "command to start before terminating");
    await s.ok({ action: "stop", keepApp: false });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal((await running).isError, true);
    assert.equal(await s.count("pid"), 0, "cancellation must not downgrade requested app termination to a keep-app capture kill");
  });
});

test("device stop preserves termination while a bound command finishes", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-termination");
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const running = s.call({ action: "await", captureId, command:
    `: > '${join(s.root, "command-started")}'; until [ -f '${join(s.root, "termination-started")}' ]; do sleep 0.01; done` });
  await until(() => s.count("command-started"), "the bound command to start");
  const stopping = s.call({ action: "stop", device: "test-udid", keepApp: false });
  try {
    await until(() => s.count("termination-started"), "the bridge to handle SIGTERM");
    // Keep the handler in flight while the command ends and its cleanup stops the capture again.
    const log = join(s.logs, "runs", `${captureId}.json`);
    assert.equal(await Promise.race([running.then(() => "finished"), delay(500, "terminating")]), "terminating");
    assert.equal(JSON.parse(await readFile(log, "utf8")).state, "stopping");
  } finally {
    await s.flag("termination-release");
    await Promise.all([running, stopping]);
  }
  assert.equal((await stopping).isError, false);
  assert.equal((await running).details.exitCode, 0);
  assert.equal(await s.count("pid"), 0);
});

test("a later stop cancels a command appended to stop without deadlocking cleanup", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const pidFile = join(s.root, "stop-appended-command.pid");
  const running = s.native(`stop command="echo $$ > '${pidFile}'; exec /bin/sleep 120"`);
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "stop's appended command to start");
  const stopped = await s.ok({ action: "stop" });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await running;
  assert.match(stopped.content[0].text, /cancelled/);
  assert.doesNotMatch(stopped.content[0].text, /nothing to stop/);
  assert.equal(s.messages.at(-1).details.isError, true);
  await s.ok({ action: "await", command: ":" });
});

test("stop suppresses a pending reconnect while an executing command is settling", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const pidFile = join(s.root, "slow-cancellation.pid");
  const running = s.call({ action: "await", captureId: id,
    command: `trap '' INT; echo $$ > '${pidFile}'; exec /bin/sleep 120` });
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "SIGINT-resistant command to start");
  await s.flag("drop");
  await s.ok({ action: "stop" });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await running).isError, true);
  await delay(1_200);
  assert.equal(await s.count("launches"), 1, "the stop boundary must suppress reconnect startup, not merely kill its eventual bridge");
  assert.equal(Number(await readFile(join(s.root, "pid"), "utf8")), 4001);
});


test("stop cancels appended and replayed commands while leaving the app running by default", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const pidFile = join(s.root, "appended-command.pid");
  const launching = s.call({ action: "launch", ...s.prebuilt, ...s.built,
    command: `echo $$ > '${pidFile}'; exec /bin/sleep 120` });
  let pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "appended command to start");
  await s.native("stop");
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal((await launching).isError, true);
  assert.equal(Number(await readFile(join(s.root, "pid"), "utf8")), 4001, "keepApp defaults to true");
  assert.equal((await s.ok({ action: "status" })).details.captures.some(capture => capture.running), false);
  await rm(pidFile);
  const replaying = s.native("restart push=off dualChannel=false");
  pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "replayed command to start");
  await s.ok({ action: "stop" });
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await replaying;
  assert.equal(s.messages.at(-1).details.isError, true);
  assert.equal(Number(await readFile(join(s.root, "pid"), "utf8")), 4002);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
  await s.ok({ action: "await", command: ":" });
});

test("scoped stop does not cancel another capture's wait but bare stop does", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const first = (await s.ok({ action: "syslog", device: "test-device", processName: "First" })).details.capture.id;
  const second = (await s.ok({ action: "syslog", device: "test-device", processName: "Second" })).details.capture.id;
  let settled = false;
  const waiting = s.call({ action: "wait", captureId: first, match: "NEVER_LOGGED", timeoutSeconds: 120 });
  void waiting.then(() => { settled = true; }, () => { settled = true; });
  await delay(0);
  await s.ok({ action: "stop", captureId: second });
  assert.equal(settled, false);
  assert.equal((await s.ok({ action: "status" })).details.captures.find(capture => capture.id === first).running, true);
  await s.native("stop");
  const result = await waiting;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /cancelled/);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
});

test("caller cancellation reaches discovery and releases its forwarding listener", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const caller = new AbortController();
  await s.flag("hold-devices");
  const discovering = s.call({ action: "devices" }, caller.signal);
  const pid = await until(() => readFile(join(s.root, "device-query.pid"), "utf8").then(Number, () => undefined), "cancellable discovery to start");
  caller.abort();
  assert.equal((await discovering).isError, true);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(getEventListeners(caller.signal, "abort").length, 0);
  await rm(join(s.root, "hold-devices"));
  await s.ok({ action: "devices" });
});

test("session teardown cancels active and queued execution without late startup", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const pidFile = join(s.root, "shutdown-command.pid");
  const outcome = promise => promise.then(value => ({ value }), error => ({ error }));
  const running = outcome(s.call({ action: "await", command: `echo $$ > '${pidFile}'; exec /bin/sleep 120` }));
  const pid = await until(() => readFile(pidFile, "utf8").then(Number, () => undefined), "command owned by the session to start");
  const queuedTool = outcome(s.call({ action: "build", ...s.built }));
  const queuedNative = s.native("syslog device=test-device processName=Late push=off");
  await s.shutdown();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.match((await running).error?.message ?? "", /session is shutting down/);
  assert.match((await queuedTool).error?.message ?? "", /session is shutting down/);
  await queuedNative;
  assert.equal(await s.count("builds"), 0);
  assert.equal(await s.count("launches"), 0);
  assert.equal(await s.count("syslog.pid"), 0);
  assert.equal(s.uiState.status, undefined);
  assert.equal(s.uiState.widget, undefined);
  await assert.rejects(s.call({ action: "build", ...s.built }), /session is shutting down/);
});

async function until(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await delay(50);
  }
}

test("logs action preserves coverage warnings and metadata for empty filtered reads", async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "syslog", device: "test-device", processName: "CoverageGap" })).details.capture.id;
  const result = await until(async () => {
    const read = await s.ok({ action: "logs", captureId: id, grep: "AUTH_FAILED" });
    return read.details.cursor >= 3 && read;
  }, "connection markers");
  assert.equal(result.details.missing, 0);
  assert.equal(result.details.coverageUnknown, true);
  assert.ok(result.details.coverageGaps.length > 0);
  assert.match(result.content[0].text, /bridge interruption.*without a line index/);
  const jsonl = await s.ok({ action: "logs", captureId: id, grep: "AUTH_FAILED", format: "jsonl" });
  assert.equal(jsonl.content[0].text, "");
  assert.equal(jsonl.details.coverageUnknown, true);
  assert.deepEqual(jsonl.details.coverageGaps, result.details.coverageGaps);
  const fresh = await s.ok({ action: "logs", captureId: id, since: result.details.cursor, grep: "AUTH_FAILED" });
  assert.equal(fresh.details.coverageUnknown, false);
  assert.deepEqual(fresh.details.coverageGaps, []);
});

function holdLaunchResult(root) {
  const originalReadFile = fs.promises.readFile;
  let entered = false;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  fs.promises.readFile = async (path, ...args) => {
    const content = await originalReadFile(path, ...args);
    if (String(path).startsWith(`${root}/`) && /"commandType"\s*:\s*"devicectl\.device\.process\.launch"/.test(String(content))) {
      entered = true;
      await pending;
    }
    return content;
  };
  syncBuiltinESMExports();
  return { entered: () => entered, release, restore() {
    release();
    fs.promises.readFile = originalReadFile;
    syncBuiltinESMExports();
  } };
}
function holdCaptureStartup(logs, method) {
  const original = fs.promises[method];
  let entered = false;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  fs.promises[method] = async (path, ...args) => {
    const result = await original(path, ...args);
    const owned = method === "mkdir" ? String(path) === logs
      : method === "mkdtemp" ? String(path).startsWith(join(logs, ".xcodebug-launch-"))
        : String(path).startsWith(join(logs, ".xcodebug-launch-")) && String(path).endsWith("/owner.json");
    if (owned && !entered) {
      entered = true;
      await pending;
    }
    return result;
  };
  syncBuiltinESMExports();
  return { entered: () => entered, release, restore() {
    release();
    fs.promises[method] = original;
    syncBuiltinESMExports();
  } };
}

for (const method of ["mkdir", "mkdtemp", "writeFile"]) {
  test(`stop bounds held capture startup ${method} and keeps later work ordered`, { timeout: 25_000 }, async t => {
    const s = await session(t);
    const runningId = (await s.ok({ action: "syslog", device: "test-device", processName: "Other" })).details.capture.id;
    const bridgePid = await until(() => readFile(join(s.root, "syslog.pid"), "utf8").then(Number, () => undefined), "the existing syslog bridge to start");
    const startup = holdCaptureStartup(s.logs, method);
    const launching = s.native(`launch device="${s.prebuilt.device}" appPath="${s.prebuilt.appPath}" bundleId="${s.prebuilt.bundleId}" push=off dualChannel=false command=": > '${join(s.root, "late-launch-command")}'"`);
    const marker = join(s.root, "late-stop-command");
    let queued;
    let later;
    try {
      await until(startup.entered, "startup filesystem operation to be held");
      queued = s.call({ action: "status", command: `: > '${join(s.root, "queued-before-stop")}'` });
      const startedAt = Date.now();
      const stopping = s.call({ action: "stop", command: `: > '${marker}'` });
      await until(() => {
        try { process.kill(bridgePid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
      }, "an unrelated running capture to stop before the startup join", 1_500);
      const stopped = await Promise.race([stopping, delay(6_500).then(() => { assert.fail("stop exceeded its cleanup budget"); })]);
      assert.ok(Date.now() - startedAt < 6_500);
      assert.equal(stopped.isError, true);
      assert.equal(stopped.details.cleanupPending, true);
      assert.match(stopped.content[0].text, /cleanup.*pending|cleanup incomplete/i);
      assert.doesNotMatch(stopped.content[0].text, /nothing to stop/);
      assert.match(s.uiState.status, /stopping|cleanup.*pending/i);
      assert.equal(s.uiState.widget, undefined, "pending native cleanup belongs in the status line, not the app log widget");
      assert.equal((await s.ok({ action: "status" })).details.captures.find(capture => capture.id === runningId).running, false);
      assert.equal(await s.count("late-stop-command"), 0);
      let laterSettled = false;
      later = s.call({ action: "status", command: `: > '${join(s.root, "after-stop")}'` });
      void later.then(() => { laterSettled = true; });
      await delay(20);
      assert.equal(laterSettled, false, "ordinary work must stay behind unresolved startup resources");
      const repeated = await Promise.race([s.call({ action: "stop" }), delay(6_500).then(() => { assert.fail("a subsequent stop hung on pending cleanup"); })]);
      assert.equal(repeated.details.cleanupPending, true);
      assert.equal(repeated.isError, true);
      startup.release();
      await launching;
      assert.equal((await queued).isError, true);
      assert.equal((await later).isError, true, "the subsequent stop cancels the preparing ordinary request");
      assert.equal(await s.count("launches"), 0);
      for (const name of ["late-launch-command", "late-stop-command", "queued-before-stop", "after-stop"]) assert.equal(await s.count(name), 0);
      assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
      await until(() => s.uiState.status === undefined, "final cleanup to clear the pending UI");
      assert.equal(s.uiState.widget, undefined);
      await s.ok({ action: "await", command: ":" });
    } finally {
      startup.restore();
      await Promise.allSettled([launching, queued, later]);
    }
  });

  test(`shutdown bounds held capture startup ${method} without a late bridge`, { timeout: 15_000 }, async t => {
    const s = await session(t);
    await s.ok({ action: "syslog", device: "test-device", processName: "Other" });
    const bridgePid = await until(() => readFile(join(s.root, "syslog.pid"), "utf8").then(Number, () => undefined), "the existing syslog bridge to start before shutdown");
    const startup = holdCaptureStartup(s.logs, method);
    const launching = s.call({ action: "launch", ...s.prebuilt, command: `: > '${join(s.root, "shutdown-late-command")}'` }).then(value => ({ value }), error => ({ error }));
    const stderr = [];
    t.mock.method(console, "error", (...args) => { stderr.push(args.map(String).join(" ")); });
    try {
      await until(startup.entered, "startup filesystem operation to be held at shutdown");
      const queued = s.native("devices");
      const queries = await s.count("device-queries");
      const startedAt = Date.now();
      const closing = s.shutdown();
      await until(() => {
        try { process.kill(bridgePid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
      }, "a running capture to stop before the shutdown join", 1_500);
      await Promise.race([closing, delay(4_500).then(() => { assert.fail("shutdown exceeded its cleanup budget"); })]);
      assert.ok(Date.now() - startedAt < 4_500);
      assert.ok(s.notifications.some(({ message, level }) => level === "warning" && /shutdown cleanup incomplete/.test(message)));
      assert.ok(stderr.some(message => /shutdown cleanup incomplete/.test(message)));
      assert.match(s.uiState.status, /stopping|cleanup.*pending/i);
      assert.equal(s.uiState.widget, undefined, "pending native cleanup belongs in the status line, not the app log widget");
      startup.release();
      assert.match((await launching).error?.message ?? "", /session is shutting down/);
      await queued;
      assert.equal(await s.count("device-queries"), queries);
      assert.equal(await s.count("launches"), 0);
      assert.equal(await s.count("shutdown-late-command"), 0);
      assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
      await until(() => s.uiState.status === undefined, "late shutdown cleanup to clear pending UI");
      assert.equal(s.uiState.widget, undefined);
    } finally {
      startup.restore();
      await launching;
    }
  });
}

test("native stop reports pending cleanup when another stop cancels its preparing command", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const startup = holdCaptureStartup(s.logs, "mkdtemp");
  const launching = s.call({ action: "launch", ...s.prebuilt });
  let stopping;
  try {
    await until(startup.entered, "startup to remain held while native stop prepares");
    stopping = s.native(`stop command=": > '${join(s.root, "cancelled-native-stop-command")}'"`);
    await delay(20);
    const repeated = s.call({ action: "stop" });
    await Promise.race([stopping, delay(6_500).then(() => { assert.fail("native preparing stop exceeded its cleanup budget"); })]);
    const message = s.messages.find(message => message.details?.action === "stop");
    assert.equal(message.details.isError, true);
    assert.equal(message.details.cleanupPending, true);
    assert.match(message.content, /cleanup.*pending|cleanup incomplete/i);
    const result = await repeated;
    assert.equal(result.details.cleanupPending, true);
    assert.match(result.content[0].text, /cancelled 1 operation/);
    assert.match(s.uiState.status, /stopping|cleanup.*pending/i);
    startup.release();
    assert.equal((await launching).isError, true);
    assert.equal(await s.count("cancelled-native-stop-command"), 0);
    assert.equal(await s.count("launches"), 0);
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
    await until(() => s.uiState.status === undefined, "cancelled preparing stop cleanup to finish");
  } finally {
    startup.restore();
    await Promise.allSettled([launching, stopping]);
  }
});



test("unknown arguments and invalid types are rejected before any device work", async t => {
  const s = await session(t);
  await assert.rejects(s.call({ action: "status", typo: true }), /unknown.*typo/i);
  await assert.rejects(s.call({ action: "status", since: "3" }), /since/);
  await assert.rejects(s.call({ action: "launch", ...s.prebuilt, unexpected: 1 }), /unknown.*unexpected/i);
  assert.equal(await s.count("launches"), 0);
});

test("a second wait uses the delivered cursor and explicit since=0 can replay old evidence", { timeout: 15000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const first = await s.ok({ action: "wait", captureId: id, match: "instance 1 logging", timeoutSeconds: 1 });
  assert.equal(first.details.matched, 1);
  const second = await s.call({ action: "wait", captureId: id, match: "instance 1 logging", timeoutSeconds: 1 });
  assert.equal(second.isError, true, second.content[0].text);
  assert.match(second.content[0].text, /timed out/);
  const replay = await s.ok({ action: "wait", captureId: id, match: "instance 1 logging", since: 0 });
  assert.match(replay.content[0].text, /predates this wait/);
});

test("absence assertion passes only a complete live interval and fails on a forbidden line", { timeout: 15000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const passed = await s.ok({ action: "wait", captureId: id, match: "NEVER_LOGGED", absent: true, timeoutSeconds: 1 });
  assert.equal(passed.details.assertion, "absent");
  assert.match(passed.content[0].text, /no matching line observed/);
  const forbidden = await s.call({ action: "wait", captureId: id, match: "instance 1 logging", absent: true, since: 0, timeoutSeconds: 1 });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.content[0].text, /forbidden/);
  await s.ok({ action: "stop", captureId: id });
  const incomplete = await s.call({ action: "wait", captureId: id, match: "NEVER_LOGGED", absent: true, timeoutSeconds: 1 });
  assert.equal(incomplete.isError, true);
  assert.match(incomplete.content[0].text, /inconclusive/);
});

for (const scenario of [
  { tail: "FINAL_DRAIN_FAILURE", failureMatch: "FINAL_DRAIN_FAILURE", verdict: "log_assertion_failed" },
  { tail: "FINAL_DRAIN_SUCCESS", successMatch: "FINAL_DRAIN_SUCCESS", verdict: "passed" },
  { tail: "REAL_EVENT", successMatch: "bridge ended", verdict: "log_assertion_failed" },
  { tail: "REAL_EVENT", failureMatch: "bridge ended", verdict: "passed" },
]) {
  test(`await includes drained application tails and excludes diagnostics (${scenario.tail}, ${scenario.successMatch ?? scenario.failureMatch})`, async t => {
    const s = await session(t);
    const id = (await s.ok({ action: "syslog", device: "test-device", processName: "AwaitTail" })).details.capture.id;
    await s.ok({ action: "wait", captureId: id, match: "READY", timeoutSeconds: 3 });
    await s.flag("await-tail", scenario.tail);
    const command = `touch '${s.root}/await-trigger'; while [ ! -f '${s.root}/await-ack' ]; do sleep 0.01; done; sleep 0.1`;
    const result = await s.call({ action: "await", captureId: id, command,
      successMatch: scenario.successMatch, failureMatch: scenario.failureMatch });
    assert.equal(result.details.verdict, scenario.verdict, result.content[0].text);
    assert.equal(result.isError, scenario.verdict !== "passed");
    const logs = await s.ok({ action: "logs", captureId: id, since: 0, grep: scenario.tail });
    assert.equal(logs.details.total, 1);
    assert.equal(result.details.evidence.until, logs.details.cursor);
    assert.equal(result.details.evidence.missing, 0);
    if (scenario.successMatch === scenario.tail) assert.ok(result.details.evidence.successLine > result.details.evidence.since);
    if (scenario.failureMatch === scenario.tail) assert.ok(result.details.evidence.failureLine > result.details.evidence.since);
  });
}

test("await does not pass an absence assertion when final pipes fail to drain", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "syslog", device: "test-device", processName: "AwaitDrain" })).details.capture.id;
  await s.ok({ action: "wait", captureId: id, match: "READY", timeoutSeconds: 3 });
  const result = await s.call({ action: "await", captureId: id, command: ":", failureMatch: "NEVER_LOGGED" });
  assert.equal(result.isError, true);
  assert.equal(result.details.verdict, "evidence_incomplete");
  assert.equal(result.details.evidence.continuous, false);
  assert.match(result.content[0].text, /log drain timed out/);
});

test("await retains explicit failure evidence even when final drain is incomplete", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const id = (await s.ok({ action: "syslog", device: "test-device", processName: "AwaitDrain" })).details.capture.id;
  await s.ok({ action: "wait", captureId: id, match: "READY", timeoutSeconds: 3 });
  const result = await s.call({ action: "await", captureId: id, command: ":", failureMatch: "FINAL_DRAIN_FAILURE" });
  assert.equal(result.isError, true);
  assert.equal(result.details.verdict, "log_assertion_failed");
  assert.equal(result.details.evidence.continuous, false);
  assert.ok(result.details.evidence.failureLine > result.details.evidence.since);
});

test("await requires fresh evidence and gives forbidden logs priority", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const release = join(s.root, "case-release");
  const emit = join(s.root, "emit"), pending = join(s.root, "emit.tmp");
  const command = `printf 'RUN_OK\\n' > '${pending}' && mv '${pending}' '${emit}' && while [ ! -f '${release}' ]; do sleep 0.01; done`;
  const absent = await s.call({ action: "await", command, successMatch: "RUN_OK" });
  assert.equal(absent.details.verdict, "capture_unavailable");
  assert.equal(await s.count("emit"), 0, "the shell does not start without a live capture");
  const started = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: false })).details.capture;
  const ran = s.call({ action: "await", command, captureId: started.id, successMatch: "^RUN_OK$", failureMatch: "RUN_FAIL", regex: true });
  try {
    await until(() => readFile(started.logFile, "utf8").then(text => text.includes("RUN_OK")), "the console to receive fresh evidence");
  } finally { await writeFile(release, ""); }
  const passed = await ran;
  assert.equal(passed.details.verdict, "passed", passed.content[0].text);
  assert.ok(passed.details.evidence.successLine > passed.details.evidence.since);
  assert.equal(passed.details.evidence.failureLine, undefined);
  assert.equal((await s.capture()).running, false);

  const second = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: false })).details.capture;
  await s.ok({ action: "wait", captureId: second.id, match: "instance 2 logging", since: 0 });
  const stale = await s.call({ action: "await", command: ":", captureId: second.id, successMatch: "instance 2 logging" });
  assert.equal(stale.isError, true);
  assert.equal(stale.details.verdict, "log_assertion_failed");
  assert.equal(stale.details.evidence.successLine, undefined);

  const third = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: false })).details.capture;
  await rm(release);
  const forbidden = s.call({ action: "await", command: command.replace("RUN_OK", "RUN_OK\\nRUN_FAIL"),
    captureId: third.id, successMatch: "RUN_OK", failureMatch: "RUN_FAIL" });
  try {
    await until(() => readFile(third.logFile, "utf8").then(text => text.includes("RUN_FAIL")), "the console to receive both markers");
  } finally { await writeFile(release, ""); }
  const failed = await forbidden;
  assert.equal(failed.isError, true);
  assert.equal(failed.details.exitCode, 0);
  assert.equal(failed.details.verdict, "log_assertion_failed");
  assert.ok(failed.details.evidence.failureLine > failed.details.evidence.successLine, JSON.stringify(failed.details.evidence));
});

test("run records survive a new server session and bind command, build and capture identity", { timeout: 20000 }, async t => {
  const s = await session(t);
  const started = await s.ok({ action: "launch", ...s.built });
  const id = started.details.capture.id;
  const run = await s.call({ action: "await", captureId: id, command: "exit 7 # private-run-argument" });
  assert.equal(run.details.exitCode, 7);
  await assert.rejects(s.call({ action: "history", captureId: id, command: "exit 0" }), /read-only/);
  const first = await s.call({ action: "history", captureId: id });
  assert.ok(!first.isError, first.content[0].text);
  assert.equal(first.details.runs[0].captureId, id);
  assert.equal(first.details.runs[0].command.exitCode, 7);
  assert.ok(first.details.runs[0].gitHead);
  assert.ok(first.details.runs[0].fingerprint);
  assert.equal(first.details.runs[0].build.source, "built");
  assert.match(first.details.runs[0].build.logFile, /build-.*\.log$/);
  assert.match(await readFile(first.details.runs[0].build.logFile, "utf8"), /build timeout budget: none \(one-hour reminder\)/);
  assert.equal(first.details.runs[0].command.label, "exit");
  assert.equal(first.details.runs[0].command.verdict, "command_failed");
  const jsonl = await s.ok({ action: "logs", captureId: id, grep: "instance 1 logging", format: "jsonl" });
  const rows = jsonl.content[0].text.split("\n").map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, "2026-12-09 19:01:53.159708+0800 Probe[4001:34074132] instance 1 logging");
  assert.equal(rows[0].stream, "err");
  assert.ok(rows[0].index <= jsonl.details.cursor);
  const safe = await s.ok({ action: "export", captureId: id });
  const manifest = execFileSync("tar", ["-xOzf", safe.details.artifactPath, "manifest.json"], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(manifest).files, ["manifest.json"]);
  assert.equal(JSON.parse(manifest).runs[0].command.verdict, "command_failed");
  for (const value of [id, s.repo, "test.probe", "test-udid", "private-run-argument"]) assert.ok(!manifest.includes(value));
  const raw = await s.ok({ action: "export", captureId: id, includeLogs: true });
  const consoleFile = raw.details.files.find(name => name.startsWith("console-"));
  assert.ok(consoleFile);
  assert.ok(raw.details.files.some(name => name.startsWith("build-")));
  assert.match(execFileSync("tar", ["-xOzf", raw.details.artifactPath, consoleFile], { encoding: "utf8" }), /instance 1 logging/);
  assert.match(first.details.runs[0].command.sha256, /^[a-f0-9]{64}$/);
  const stored = await readFile(join(s.logs, "runs", `${id}.json`), "utf8");
  assert.doesNotMatch(stored, /private-run-argument/);
  assert.equal(JSON.parse(stored).command.verdict, undefined, "older clients must still accept the v1 command record");
  assert.equal(first.details.runs[0].running, false);
  await s.shutdown();
  let tool;
  const hooks = new Map();
  xcodebug({ cwd: s.repo, registerTool(value) { tool = value; }, on(name, fn) { hooks.set(name, fn); }, registerCommand() {}, sendMessage() {} });
  const context = { cwd: s.repo, agentDir: join(s.root, "agent"), hasUI: false, ui: { setStatus() {}, setWidget() {}, notify() {} } };
  try {
    const result = await tool.execute("history", { action: "history", captureId: id }, undefined, undefined, context);
    assert.equal(result.details.runs[0].captureId, id);
    assert.equal(result.details.runs[0].command.exitCode, 7);
    assert.equal(result.details.runs[0].command.verdict, "command_failed");
    assert.equal(result.details.runs[0].logFile, started.details.capture.logFile);
    assert.deepEqual(result.details.runs[0].logFiles, [started.details.capture.logFile]);
    const read = (options = {}) => tool.execute("logs", { action: "logs", captureId: id, ...options }, undefined, undefined, context);
    const archived = await read({ format: "jsonl", grep: "instance 1 logging", since: rows[0].index - 1 });
    assert.ok(!archived.isError, archived.content[0].text);
    const [saved] = archived.content[0].text.split("\n").map(JSON.parse);
    assert.deepEqual(saved, { index: rows[0].index, at: rows[0].at, text: rows[0].text });
    assert.equal(archived.details.historical, true);
    assert.equal(archived.details.coverageUnknown, false);
    assert.equal(archived.details.missing, 0);
    assert.equal((await read({ format: "jsonl", grep: "instance 1 logging", since: saved.index })).content[0].text, "");
    assert.equal((await read({ device: "another device" })).isError, true);

    await rm(join(s.logs, "runs", `${id}.evidence.json`));
    const legacy = await read({ grep: "instance 1 logging" });
    assert.ok(!legacy.isError, legacy.content[0].text);
    assert.equal(legacy.details.indexOrigin, "retained");
    assert.equal(legacy.details.coverageUnknown, true);
    assert.match(legacy.content[0].text, /instance 1 logging/);
    const legacySince = await read({ since: 1 });
    assert.equal(legacySince.isError, true);
    assert.match(legacySince.content[0].text, /no original line index/);
  } finally { await hooks.get("session_shutdown")(); }
});

test("unreadable verdict leaves v1 history and export available", { timeout: 10_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const command = await s.call({ action: "await", captureId, command: "exit 7" });
  assert.equal(command.details.verdict, "command_failed");
  const path = join(s.logs, "runs", `${captureId}.verdict.json`);
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === path) throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const history = await s.ok({ action: "history", captureId });
    assert.equal(history.details.runs[0].command.exitCode, 7);
    assert.equal(history.details.runs[0].command.verdict, undefined);
    const exported = await s.ok({ action: "export", captureId });
    const manifest = execFileSync("tar", ["-xOzf", exported.details.artifactPath, "manifest.json"], { encoding: "utf8" });
    assert.equal(JSON.parse(manifest).runs[0].command.exitCode, 7);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("session shutdown removes an owned launch result without waiting for its held read", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  try {
    await s.ok({ action: "launch", ...s.prebuilt });
    await s.flag("die");
    await until(metadata.entered, "the owned launch-result read to be held");
    assert.equal((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")).length, 1);

    await s.shutdown();
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
    assert.match((await s.call({ action: "logs" })).content[0].text, /No active capture/);
    assert.equal(await s.count("launches"), 1, "shutdown must not restart the app to finish diagnostics");
  } finally {
    metadata.restore();
  }
});

test("session shutdown cleans pending results after their capture leaves visible history", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  try {
    const first = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    await s.flag("die");
    await until(metadata.entered, "the first capture's owned result read to be held");
    await s.ok({ action: "stop", captureId: first });
    for (let index = 0; index < 11; index++) {
      const cycled = (await s.ok({ action: "syslog", device: "test-device", processName: "Cycle" })).details.capture.id;
      await s.ok({ action: "stop", captureId: cycled });
    }
    const visible = (await s.ok({ action: "status" })).details.captures;
    assert.equal(visible.some(capture => capture.id === first), false, "the old capture must actually be evicted");
    assert.equal((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")).length, 1);

    await s.shutdown();
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
    assert.equal(await s.count("launches"), 1);
  } finally {
    metadata.restore();
  }
});

test("session shutdown reports failed result deletion even after history eviction", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const original = fs.promises.unlink;
  t.mock.method(fs.promises, "unlink", async (path, ...args) => {
    if (String(path).startsWith(join(s.logs, ".xcodebug-launch-")) && String(path).endsWith("/launch.json")) {
      throw Object.assign(new Error("owned result removal denied"), { code: "EACCES" });
    }
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  const stderr = [];
  t.mock.method(console, "error", (...args) => { stderr.push(args.map(String).join(" ")); });
  try {
    const first = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    await s.flag("die");
    await until(async () => (await s.capture()).error?.includes("owned result removal denied"), "owned result deletion to fail");
    await s.ok({ action: "stop", captureId: first });
    const [resultDirectory] = (await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-"));
    const path = join(s.logs, resultDirectory);
    const raw = await readFile(join(path, "launch.json"), "utf8");
    for (let index = 0; index < 11; index++) {
      const cycled = (await s.ok({ action: "syslog", device: "test-device", processName: "Cycle" })).details.capture.id;
      await s.ok({ action: "stop", captureId: cycled });
    }
    assert.equal((await s.ok({ action: "status" })).details.captures.some(capture => capture.id === first), false);

    await s.shutdown();
    assert.equal(await readFile(join(path, "launch.json"), "utf8"), raw);
    assert.deepEqual((await readdir(path)).sort(), ["launch.json", "owner.json"], "failed deletion must retain ownership proof");
    const warning = s.notifications.find(notification => notification.level === "warning" && notification.message.includes(first));
    assert.ok(warning, "session exit must report the evicted capture's failed deletion");
    assert.ok(warning.message.includes(path));
    assert.match(warning.message, /cleanup incomplete:.*owned result removal denied/);
    assert.ok(stderr.some(message => message === warning.message), "headless hosts must receive the same cleanup warning");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("session shutdown joins an unregistered launch startup and prevents a late bridge", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const original = fs.promises.mkdtemp;
  let directoryCreated;
  const created = new Promise(resolve => { directoryCreated = resolve; });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  fs.promises.mkdtemp = async (...args) => {
    const path = await original(...args);
    if (String(args[0]).startsWith(join(s.logs, ".xcodebug-launch-"))) {
      directoryCreated(path);
      await pending;
    }
    return path;
  };
  syncBuiltinESMExports();
  const launching = s.call({ action: "launch", ...s.prebuilt }).then(value => ({ value }), error => ({ error }));
  try {
    await created;
    const logs = await s.call({ action: "logs" });
    assert.equal(logs.isError, true);
    assert.match(logs.content[0].text, /No active capture/);
    let closed = false;
    const closing = s.shutdown().then(() => { closed = true; });
    await delay(20);
    assert.equal(closed, false, "shutdown must join directory creation before claiming cleanup is complete");
    release();
    await closing;
    assert.match((await launching).error?.message ?? "", /session is shutting down/);
    assert.equal(await s.count("launches"), 0, "the pending launch must never spawn after shutdown");
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith(".xcodebug-launch-")), []);
    assert.match((await s.call({ action: "logs" })).content[0].text, /No active capture/);
  } finally {
    release();
    await launching;
    fs.promises.mkdtemp = original;
    syncBuiltinESMExports();
  }
});

test("device stop joins an unregistered launch startup without stopping another device", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("second-device");
  const other = (await s.ok({ action: "syslog", device: "second-device", processName: "Other" })).details.capture;
  const original = fs.promises.mkdtemp;
  let entered, release;
  const starting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  fs.promises.mkdtemp = async (...args) => {
    const path = await original(...args);
    if (path.startsWith(join(s.logs, ".xcodebug-launch-"))) {
      entered();
      await held;
    }
    return path;
  };
  syncBuiltinESMExports();
  const launching = s.call({ action: "launch", ...s.prebuilt, command: `: > '${join(s.root, "command-ran")}'` });
  try {
    await starting;
    const stopping = s.call({ action: "stop", device: "test-udid" });
    release();
    assert.match((await stopping).content[0].text, /stopped 1 capture/);
    assert.equal((await launching).isError, true);
    assert.equal(await s.count("launches"), 0);
    assert.equal(await s.count("command-ran"), 0);
    const { captures } = (await s.ok({ action: "status" })).details;
    assert.deepEqual(captures.filter(capture => capture.running).map(capture => capture.id), [other.id]);
  } finally {
    release();
    await launching;
    fs.promises.mkdtemp = original;
    syncBuiltinESMExports();
  }
});

test("launch reuses verified builds until the code or product changes", { timeout: 90_000 }, async t => {
  const s = await session(t);
  const first = await s.text({ action: "launch", ...s.built });
  assert.match(first, /build succeeded/);
  assert.doesNotMatch(first, /archive:/, "archiving is off, so there is nothing to report about it");
  assert.equal(await s.count("builds"), 1);

  const second = await s.text({ action: "launch", ...s.built });
  assert.match(second, /^reusing verified build /);
  assert.doesNotMatch(second, /already running/, "replacing its own previous instance is not news");
  assert.equal(await s.count("builds"), 1);
  assert.equal(await s.count("launches"), 2, "a reused build is still installed and launched");
  assert.match(await s.text({ action: "changes", ...s.built }), /\nrebuild needed: no\n/);
  assert.match(await s.text({ action: "changes", ...s.built, scheme: "Other" }), /\nrebuild needed: yes\n/);
  assert.match(await s.text({ action: "changes", ...s.built, force: true }), /\nrebuild needed: yes\n/);
  assert.match(await s.text({ action: "build", ...s.built }), /^build skipped: nothing changed since /);

  // A commit leaves the tree as clean as it was, with other code in it.
  await writeFile(join(s.repo, "A.swift"), "// two, and committed\n");
  s.git("commit", "-q", "-am", "two");
  assert.match(await s.text({ action: "changes", ...s.built }), /\nrebuild needed: yes\n/);
  assert.match(await s.text({ action: "launch", ...s.built }), /build succeeded/);
  assert.equal(await s.count("builds"), 2);
  assert.match(await s.text({ action: "launch", ...s.built }), /^reusing verified build /);

  // A different build's shared product cannot change this session's saved app.
  await writeFile(join(s.app, "Probe"), "rebuilt by someone else");
  assert.match(await s.text({ action: "changes", ...s.built }), /\nrebuild needed: no\n/);
  const savedApp = (await s.ok({ action: "buildStatus", ...s.built })).details.target.appPath;
  await writeFile(join(savedApp, "Probe"), "saved product was changed");
  assert.match(await s.text({ action: "changes", ...s.built }), /\nrebuild needed: yes\n/);
  assert.match(await s.text({ action: "launch", ...s.built }), /build succeeded/);
  assert.equal(await s.count("builds"), 3);

  const prebuilt = await s.text({ action: "launch", ...s.prebuilt });
  assert.doesNotMatch(prebuilt, /reusing|build succeeded/, "an app the caller named was neither built nor reused");
  assert.equal(await s.count("builds"), 3);
  assert.match(await s.text({ action: "launch", ...s.built, force: true }), /build succeeded/);
  assert.equal(await s.count("builds"), 4);

  // Whether an edit made during a build is in its product cannot be known.
  await s.flag("edit-during-build");
  await writeFile(join(s.repo, "A.swift"), "// three\n");
  assert.match(await s.text({ action: "launch", ...s.built }),
    /build succeeded.*\nnote: the working tree changed while this was building, so the next run builds again/s);
  assert.equal(await s.count("builds"), 5);
  assert.match(await s.text({ action: "launch", ...s.built }), /build succeeded/);
  assert.equal(await s.count("builds"), 6);
  assert.match(await s.text({ action: "launch", ...s.built }), /^reusing verified build /);
  // The tree still differs from the last commit, and is what was built.
  assert.match(await s.text({ action: "changes", ...s.built }), /^1 build-relevant change\(s\)\n.*\nrebuild needed: no\n/s);
});

test("a line the buffer has dropped is still found, and the reply says where it looked", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "syslog", device: "test-device", processName: "Burst" })).details.capture.id;
  await until(async () => (await s.capture()).lineCount === 30_001, "the burst to be captured");
  const searched = /\nnote: 10001 line\(s\) no longer in memory were searched in \S+\.log$/m;

  const waited = await s.text({ action: "wait", captureId, match: "EARLY_MARKER", timeoutSeconds: 5 });
  assert.match(waited, /^matched 1 line\(s\) · cursor 30001\n +1 EARLY_MARKER /);
  assert.match(waited, searched);
  assert.match(await s.text({ action: "logs", captureId, grep: "EARLY_MARKER" }), /^1 line\(s\) · cursor 30001\n +1 EARLY_MARKER /);
  assert.match(await s.text({ action: "logs", captureId, grep: "EARLY_MARKER", times: true }), /\n +1 \d\d:\d\d:\d\d\.\d{3} EARLY_MARKER /);
  const absent = await s.text({ action: "logs", captureId, grep: "NEVER_LOGGED" });
  assert.match(absent, /^\(no line matching "NEVER_LOGGED" since 0; capture cursor is 30001\)/);
  assert.match(absent, searched, "nothing found has to mean the whole log was read");

  const tail = await s.text({ action: "logs", captureId, limit: 3 });
  assert.match(tail, /^3 line\(s\) \(29998 older omitted\) · cursor 30001\n/);
  assert.match(tail, /\nnote: 10001 older line\(s\) are no longer in memory; read them from \S+\.log$/m);
  const recent = await s.ok({ action: "logs", captureId, since: 29_990 });
  assert.equal(recent.details.missing, 0);
  assert.doesNotMatch(recent.content[0].text, /no longer in memory/);
  assert.equal(recent.details.coverageUnknown, true, "the fixture has not confirmed its syslog connection");

  // Replay the original interval to compare regex and substring matching.
  assert.match(await s.text({ action: "wait", captureId, since: 0, match: "^EARLY_(MARKER|FAILURE) ", regex: true, timeoutSeconds: 5 }), /^matched 1 line/);
  const literal = await s.call({ action: "wait", captureId, since: 0, match: "^EARLY_(MARKER|FAILURE) ", timeoutSeconds: 1 });
  assert.match(literal.content[0].text, /^timed out after 1s waiting for "\^EARLY_\(MARKER\|FAILURE\) "/);
  assert.equal(literal.details.timedOut, true);
  assert.equal(literal.details.retryable, true);
  const invalid = await s.call({ action: "wait", captureId, match: "EARLY_(", regex: true });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.details.phase, "wait");
  assert.match(invalid.content[0].text, /is not a valid regular expression/);
});

test("an app that dies under a capture ends it with the reason and its crash report", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  const captureId = launched.details.capture.id;
  const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED", timeoutSeconds: 30 });
  await delay(200);
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  await s.flag("die");
  const waited = await waiting;
  assert.equal(waited.isError, true);
  assert.match(waited.content[0].text, /capture ended before "NEVER_LOGGED" appeared/);
  assert.match(waited.content[0].text, /system termination: FRONTBOARD 0x8BADF00D: scene-create watchdog transgression/);
  assert.match(waited.content[0].text, /crash report: \S+Probe-2026-11-19-101010\.ips/);
  assert.equal(waited.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");

  const ended = await s.capture();
  assert.equal(ended.running, false);
  assert.equal(ended.endReason, 'the app exited; last line before the bridge ended: "App terminated due to signal 9."');
  // This instance's report: not the resource diagnostic dated beside it, and not
  // the crash from 2020, which was of a process that had the same pid.
  assert.match(ended.crashReport, /\/crash-[^/]+-Probe-2026-11-19-101010\.ips$/);
  assert.match(await readFile(ended.crashReport, "utf8"), /"pid" : 4001,/);
  assert.equal((await readdir(s.logs)).filter(name => name.startsWith("crash-")).length, 1);
  assert.equal(await s.count("launches"), 1, "an app that is gone is not relaunched");

  assert.match(await s.text({ action: "status" }), / exited code=1 · the app exited; .+ · crash report: \S+crash-[^/]+-Probe-2026-11-19-101010\.ips · \d+ lines · /);
  const filtered = await s.text({ action: "logs", captureId, grep: "matches no line" });
  assert.match(filtered, /\n\[this capture ended on its own · the app exited; /);
  assert.match(filtered, /\n\[crash report: \S+crash-[^/]+-Probe-2026-11-19-101010\.ips\]$/);
  const onDisk = await readFile(ended.logFile, "utf8");
  assert.match(onDisk, / \[xcodebug\] the app exited; .+; stopping capture\n/, "why a log stops is part of the log");
  assert.match(onDisk, / \[xcodebug\] crash report: /);
});

test("a confirmed crash overrides the run verdict but preserves the command exit status", { timeout: 20_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  const result = await s.call({ action: "await", captureId,
    command: `: > '${join(s.root, "die")}'; while [ -f '${join(s.root, "pid")}' ]; do sleep 0.01; done; sleep 0.2; exit 0` });
  assert.notEqual(result.isError, true, "without assertions the tool retains the shell's exit semantics");
  assert.equal(result.details.exitCode, 0);
  assert.equal(result.details.verdict, "app_crashed");
  assert.equal((await s.ok({ action: "history", captureId })).details.runs[0].command.verdict, "app_crashed");
  assert.match(result.content[0].text, /system termination: FRONTBOARD 0x8BADF00D: scene-create watchdog transgression/);
  assert.match(result.content[0].text, /crash report: \S+Probe-2026-11-19-101010\.ips/);
  assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
});

test("command completion stops pending reattach before collecting crash evidence", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  const result = await s.call({ action: "await", captureId: launched.details.capture.id,
    command: `: > '${join(s.root, "drop")}'; while kill -0 ${launched.details.capture.pid} 2>/dev/null; do sleep 0.01; done; exit 7` });
  assert.equal(result.isError, true);
  assert.equal(result.details.exitCode, 7);
  assert.equal(result.details.terminationReason, "unavailable: the device returned no matching crash report");
  assert.equal(result.details.crashReport, undefined);
  assert.equal(await s.count("launches"), 1, "the finished command must not restart the app while waiting for reports");
  assert.equal(Number(await readFile(join(s.root, "pid"), "utf8")), launched.details.capture.appPid);
  assert.doesNotMatch(result.content[0].text, /relaunched the app/);
  assert.equal((await s.capture()).running, false);
});

test("a late process-table snapshot of a foreign instance cannot bind its crash report", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  try {
    await s.flag("late-table");
    await s.flag("delayed-table-snapshot");
    const launching = s.call({ action: "launch", ...s.prebuilt });
    await until(() => readFile(join(s.root, "table-started")).then(() => true, () => false), "the launch PID query to be held before its snapshot");
    const captureId = (await s.capture()).id;
    await s.flag("pid", "9999\n");
    await s.flag("crash-pid", "9999");
    await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
    await s.flag("table-snapshot-release");
    await until(() => readFile(join(s.root, "table-snapshotted")).then(() => true, () => false), "the foreign process snapshot to be saved");
    const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED" });
    await s.flag("drop");
    await until(metadata.entered, "the original launch result read to remain pending after bridge exit");
    await s.flag("table-release");
    await launching;
    metadata.release();
    const result = await waiting;
    assert.equal(result.details.crashReport, undefined);
    assert.doesNotMatch(result.content[0].text, /FRONTBOARD|crash report: /);
    const ended = await s.capture();
    assert.equal(ended.appPid, 4001, "owned launch metadata identifies the original instance, not the late table snapshot");
    assert.equal(ended.crashReport, undefined);
    assert.equal(Number(await readFile(join(s.root, "pid"), "utf8")), 9999, "the foreign instance is left alone");
    assert.equal(await s.count("launches"), 1);
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith("crash-")), []);
  } finally {
    metadata.restore();
  }
});

test("an already waiting command joins pending launch identity and its matching report", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  await s.flag("bad-table");
  try {
    const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    await s.flag("crash-pid", "4001");
    await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
    let settled = false;
    const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED" });
    void waiting.then(() => { settled = true; }, () => { settled = true; });
    await s.flag("die");
    await until(metadata.entered, "the genuine launch result I/O completion to be held");
    await until(async () => !(await s.capture()).running, "the console drain to finish while launch identity is pending");
    await delay(0);
    assert.equal(settled, false, "wait must not reply while exit identity is still unresolved");
    metadata.release();
    const result = await waiting;
    assert.equal(result.isError, true);
    assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
    assert.match(await readFile(result.details.crashReport, "utf8"), /"pid" : 4001,/);
    assert.equal((await s.capture()).appPid, 4001);
    assert.doesNotMatch(result.content[0].text, /identity.*not verified|unavailable:/);
  } finally {
    metadata.restore();
  }
});

test("caller cancellation interrupts pending launch identity without discarding the exit diagnosis", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  const controller = new AbortController();
  try {
    await s.flag("bad-table");
    const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    await s.flag("crash-pid", "4001");
    await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
    const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED" }, controller.signal);
    await s.flag("die");
    await until(metadata.entered, "launch identity I/O to remain pending");
    await until(async () => !(await s.capture()).running, "the console drain to finish");
    controller.abort();
    const cancelled = await waiting;
    assert.equal(cancelled.isError, true);
    assert.match(cancelled.content[0].text, /cancelled while waiting/);
    metadata.release();
    const ended = await until(async () => {
      const capture = await s.capture();
      return capture.crashReport ? capture : undefined;
    }, "the independently owned diagnosis to finish after cancellation");
    assert.equal(ended.appPid, 4001);
    assert.equal(ended.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
    assert.match(await readFile(ended.crashReport, "utf8"), /"pid" : 4001,/);
  } finally {
    metadata.restore();
  }
});

test("wait deadline includes a pending native exit diagnosis without a caller signal", { timeout: 15000 }, async t => {
  const s = await session(t);
  const metadata = holdLaunchResult(s.root);
  let timer;
  try {
    await s.flag("bad-table");
    const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
    const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED", timeoutSeconds: 1 });
    await s.flag("die");
    await until(metadata.entered, "the exit diagnosis to wait for owned launch metadata");
    const result = await Promise.race([waiting, new Promise(resolve => { timer = setTimeout(resolve, 2500); })]);
    assert.ok(result, "the wait deadline must include pending exit diagnostics");
    assert.equal(result.isError, true);
    assert.equal(result.details.crashReport, undefined);
  } finally {
    clearTimeout(timer);
    metadata.restore();
  }
});

test("an exit report cancels an in-flight stale process query before it can relaunch", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  await s.flag("stale-table");
  await s.flag("drop");
  await until(async () => readFile(join(s.root, "table-started")).then(() => true, () => false), "the stale process query to start");
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  await rm(join(s.root, "pid"));
  const result = await s.call({ action: "wait", captureId, match: "NEVER_LOGGED" });
  assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
  const queryPid = Number(await readFile(join(s.root, "table-pid"), "utf8"));
  await until(() => {
    try { process.kill(queryPid, 0); return false; } catch (error) {
      if (error.code !== "ESRCH") throw error;
      return true;
    }
  }, "the obsolete process query to be cancelled");
  await s.flag("table-release");
  assert.equal(await s.count("launches"), 1, "a confirmed exit must never restart the app");
  assert.equal((await s.capture()).terminationReason, result.details.terminationReason);
});

test("an immediately failing driver retains natural exit evidence while pipes drain", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  await s.flag("hold-pipes");
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  const result = await s.call({ action: "await", captureId: launched.details.capture.id,
    command: `: > '${join(s.root, "die")}'; while kill -0 ${launched.details.capture.pid} 2>/dev/null; do sleep 0.01; done; exit 7` });
  await s.flag("drain-release");
  assert.equal(result.details.exitCode, 7);
  assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
  assert.match(result.content[0].text, /system termination: FRONTBOARD 0x8BADF00D/);
  assert.match(await readFile(result.details.crashReport, "utf8"), /"pid" : 4001,/);
});

test("an unavailable process table does not hide the owned launch identity or its report", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await s.flag("bad-table");
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  assert.equal(launched.details.capture.appPid, undefined);
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  const waiting = s.call({ action: "wait", captureId: launched.details.capture.id, match: "NEVER_LOGGED" });
  await s.flag("die");
  const result = await waiting;
  assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
  assert.match(await readFile(result.details.crashReport, "utf8"), /"pid" : 4001,/);
  assert.equal((await s.capture()).appPid, 4001);
});

test("live process-table PID cannot override the console's app ownership", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("foreign-table-pid", "71374\n");
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  const { id, appPid, relaunches } = launched.details.capture;
  const answered = join(s.root, "foreign-table-answered");
  assert.equal(await readFile(answered, "utf8"), "71374\n");
  assert.match(await s.text({ action: "logs", captureId: id, grep: "instance 1 logging" }), /Probe\[4001:34074132\] instance 1 logging/);
  assert.equal(appPid, 4001);
  assert.match(launched.content[0].text, /\bpid 4001\b/i);
  assert.equal((await s.capture()).appPid, 4001);
  assert.equal(relaunches, 0);

  await rm(answered);
  const stopped = await s.ok({ action: "stop", captureId: id, keepApp: false });
  assert.equal(stopped.details.captures[0].running, false);
  assert.equal(await s.count("pid"), 0, "the captured app received termination through its own bridge");
  assert.equal(await s.count("terminated"), 0, "scoped stop did not issue a process-table-based termination");
  assert.equal(await s.count("launches"), 1);
});

test("quiet console launch succeeds with an unverified app PID", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("hold-app-log");
  const launched = await s.ok({ action: "launch", ...s.prebuilt });
  const { id, running, appPid } = launched.details.capture;
  assert.equal(running, true);
  assert.equal(appPid, undefined);
  assert.match(launched.content[0].text, /\bPID\b[^\n]*(?:unverified|could not be verified)/i);

  await s.flag("emit", "plain app output\n");
  await s.ok({ action: "wait", captureId: id, match: "plain app output", timeoutSeconds: 2 });
  assert.equal((await s.capture()).appPid, undefined);
  assert.equal(await s.count("launches"), 1);
});

test("finds an app process when its .app wrapper differs from its executable", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await s.flag("mismatched-app-name");
  const appPath = join(s.root, "Brand Name.app");
  await mkdir(appPath);
  await writeFile(join(appPath, "Info.plist"), INFO_PLIST);
  const launched = await s.ok({ action: "launch", ...s.prebuilt, appPath });
  assert.equal(launched.details.capture.appPid, 4001);
});

test("terminate checks the installed container before signaling a same-name process", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("pid", "4001");
  const options = { action: "terminate", device: s.prebuilt.device, processName: "Probe" };
  const other = await s.ok({ ...options, bundleId: "test.other" });
  assert.match(other.content[0].text, /no running process for test\.other/);
  assert.equal(await s.count("terminated"), 0);
  await rm(join(s.root, "pid"));
  await s.ok({ action: "launch", ...s.prebuilt });
  await s.flag("reused-pid");
  const replaced = await s.ok({ ...options, bundleId: "test.probe" });
  assert.match(replaced.content[0].text, /no running process for test\.probe/);
  assert.equal(await s.count("terminated"), 0);
  await rm(join(s.root, "reused-pid"));
  const matching = await s.ok({ ...options, bundleId: "test.probe" });
  assert.equal(matching.details.pid, 4001);
  assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), "4001");
});

// Override only read-only device queries, keeping real extension/capture lifecycle behavior.
async function terminationFixture(s) {
  const command = join(s.root, "bin", "xcrun");
  const original = join(s.root, "bin", "original-xcrun");
  await writeFile(original, await readFile(command, "utf8"), { mode: 0o755 });
  await writeFile(command, `#!/bin/sh
root='${s.root}'
case " $* " in
  *" device info processes "*)
    echo queried >> "$root/termination-process-queries"
    if [ -f "$root/termination-hold" ] && { [ -f "$root/launches" ] || [ ! -f "$root/hold-after-launch" ]; }; then
      if [ -s "$root/termination-hold" ]; then trap '' INT; fi
      echo $$ > "$root/termination-query.pid"
      while [ -f "$root/termination-hold" ]; do /bin/sleep 0.01; done
    fi
    if [ -f "$root/termination-processes" ]; then
      output=$(/bin/cat "$root/termination-processes")
      if [ -f "$root/delayed-table-snapshot" ]; then
        echo yes > "$root/table-snapshotted"
        while [ ! -f "$root/table-release" ]; do /bin/sleep 0.01; done
      fi
      printf '%s\\n' "$output"
      exit 0
    fi ;;
  *" device info apps "*)
    echo queried >> "$root/termination-app-queries"
    if [ -f "$root/hold-app-query" ]; then
      trap '' INT
      echo $$ > "$root/termination-query.pid"
      while [ -f "$root/hold-app-query" ]; do /bin/sleep 0.01; done
    fi
    if [ -f "$root/termination-apps" ]; then /bin/cat "$root/termination-apps"; exit 0; fi ;;
esac
exec '${original}' "$@"
`, { mode: 0o755 });
  return rows => s.flag("termination-processes", JSON.stringify({ result: { runningProcesses: rows } }));
}

const TERMINATION_PROBE = { executable: "file:///private/X/Probe.app/Probe", processIdentifier: 4001 };
const TERMINATION_OTHER = { executable: "file:///private/X/Other%20Container/Probe.app/Probe", processIdentifier: 5002 };

for (const unknownFirst of [false, true]) {
  test(`implicit termination rejects known and unknown app identities, unknown first=${unknownFirst}`, async t => {
    const s = await session(t);
    const unknown = () => s.ok({ action: "syslog", device: s.prebuilt.device, processName: "Other" });
    if (unknownFirst) await unknown();
    const launched = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
    if (!unknownFirst) await unknown();
    const rejected = await s.call({ action: "terminate" });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /Several apps.*captureId or bundleId/);
    assert.equal(await s.count("terminated"), 0);
    assert.equal((await s.ok({ action: "status" })).details.captures.filter(capture => capture.running).length, 2);
    const explicit = await s.ok({ action: "terminate", captureId: launched.id });
    assert.equal(explicit.details.pid, launched.appPid);
    assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), String(launched.appPid));
  });
}

async function isolatedSyslogFixture(s) {
  await writeFile(join(s.root, "bin", "idevicesyslog"), `#!/bin/sh
root='${s.root}'
process="$4"
printf '%s\\n' "$process" >> "$root/syslog-starts"
echo $$ > "$root/syslog.pid"
printf '[connected:test-udid]\\n'
case "$process" in
  4001) printf 'Probe[4001] PROBE_ONLY\\n' ;;
  4002) printf 'Probe[4002] PROBE_REBOUND\\n' ;;
  5002) printf 'Probe[5002] OTHER_ONLY\\n' ;;
  *) printf 'Probe[4001] PROBE_ONLY\\nProbe[5002] OTHER_ONLY\\n' ;;
esac
while :; do
  if [ -f "$root/emit-syslog-$process" ]; then /bin/cat "$root/emit-syslog-$process"; /bin/rm "$root/emit-syslog-$process"; fi
  if [ -f "$root/drop-syslog-$process" ]; then /bin/rm "$root/drop-syslog-$process"; exit 0; fi
  /bin/sleep 0.01
done
`, { mode: 0o755 });
}

function identityTick(t) {
  const callbacks = [];
  const original = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (callback, ms, ...args) => {
    const timer = original(callback, ms, ...args);
    if (ms === 5_000) {
      clearInterval(timer);
      callbacks.push(() => callback(...args));
    }
    return timer;
  });
  return () => Promise.all(callbacks.map(callback => callback()));
}

async function monitoredSyslog(t) {
  const s = await session(t);
  const tick = identityTick(t);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await isolatedSyslogFixture(s);
  const capture = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.probe", processName: "Probe" })).details.capture;
  const first = await s.ok({ action: "wait", captureId: capture.id, match: "PROBE_ONLY", since: 0, timeoutSeconds: 2 });
  return { s, tick, processes, capture, first };
}

test("implicit termination cannot skip a focused syslog waiting to reconnect", async t => {
  const s = await session(t);
  const tick = identityTick(t);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await isolatedSyslogFixture(s);
  const other = (await s.ok({ action: "syslog", bundleId: "test.other", processName: "Probe" })).details.capture;
  await processes([TERMINATION_PROBE]);
  await tick();
  await until(async () => !(await s.ok({ action: "status" })).details.captures.find(item => item.id === other.id).running,
    "the focused bridge to enter reconnect backoff");
  const implicit = await s.call({ action: "terminate" });
  assert.equal(implicit.isError, true);
  assert.match(implicit.content[0].text, /Several apps/);
  assert.equal(await s.count("terminated"), 0);
  assert.equal((await s.ok({ action: "terminate", captureId: primary.id })).details.pid, 4001);
});

for (const selector of ["implicit", "device", "capture"]) {
  test(`termination follows the hardware across a CoreDevice refresh, selector=${selector}`, async t => {
    const s = await session(t);
    const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
    const processes = await terminationFixture(s);
    await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
    await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ bundleId: "test.other" }));
    const idle = { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "disconnected", transportType: "wired" } } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
    await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [{ ...DEVICE, identifier: "new-device" }] } }));
    const target = selector === "capture" ? { captureId: capture.id } : selector === "device" ? { device: capture.udid } : {};
    const result = await s.ok({ action: "terminate", ...target });
    assert.equal(result.details.target.deviceId, "new-device");
    assert.equal(result.details.target.captureId, capture.id);
    assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), "4001");
  });
}

test("termination rejects a reused device identifier with a different hardware UDID", async t => {
  const s = await session(t);
  const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ bundleId: "test.other" }));
  await s.flag("device-list", JSON.stringify({ result: { devices: [{ ...SECOND_DEVICE, identifier: DEVICE.identifier }] } }));
  for (const target of [{}, { device: DEVICE.identifier }, { device: DEVICE.identifier, captureId: capture.id }]) {
    assert.equal((await s.call({ action: "terminate", ...target })).isError, true);
  }
  assert.equal(await s.count("terminated"), 0);
});

for (const conflict of ["probe", "refreshed list"]) {
  test(`termination refuses a conflicting UDID on the same CoreDevice UUID in the ${conflict}`, async t => {
    const s = await session(t);
    const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
    const other = { ...SECOND_DEVICE, identifier: DEVICE.identifier };
    const idle = { ...other, properties: { ...other.properties, connection: { state: "disconnected", transportType: "wired" } } };
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
    await s.flag("device-details", JSON.stringify({ result: conflict === "probe" ? DEVICE : other }));
    if (conflict === "refreshed list") await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE] } }));
    const result = await s.call({ action: "terminate", captureId: capture.id, device: other.properties.hardware.udid });
    assert.equal(result.isError, true);
    assert.equal(result.details.phase, "device");
    assert.equal(await s.count("terminated"), 0);
  });
}

test("a USB probe conflict forbids a UUID-only refresh for capture and bundle termination", async t => {
  const s = await session(t);
  await s.flag("device-list", JSON.stringify({ result: { devices: [DEVICE_WITHOUT_UDID] } }));
  const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
  const idle = { ...DEVICE, properties: { ...SECOND_DEVICE.properties, connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-details", JSON.stringify({ result: DEVICE }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE_WITHOUT_UDID] } }));
  for (const selector of [{ captureId: capture.id }, { bundleId: capture.bundleId }]) {
    await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
    const result = await s.call({ action: "terminate", device: SECOND_DEVICE.properties.hardware.udid, ...selector });
    assert.equal(result.isError, true);
    assert.equal(result.details.phase, "device");
    assert.equal(await s.count("terminated"), 0);
  }
});

test("a USB probe conflict allows termination on a refreshed exact UDID only", async t => {
  const s = await session(t);
  const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
  const idle = { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", JSON.stringify({ result: { ...SECOND_DEVICE, identifier: DEVICE.identifier } }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE_WITHOUT_UDID, { ...DEVICE, identifier: "verified" }] } }));
  const result = await s.ok({ action: "terminate", captureId: capture.id });
  assert.equal(result.details.target.deviceId, "verified");
  assert.equal(await s.count("terminated"), 1);
});

test("a failed USB probe cannot supply a stale UDID for capture termination", async t => {
  const s = await session(t);
  const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
  const idle = { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", "invalid-json");
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE_WITHOUT_UDID] } }));
  const result = await s.call({ action: "terminate", captureId: capture.id });
  assert.equal(result.isError, true);
  assert.equal(await s.count("terminated"), 0);
});

test("termination keeps a verified UDID when the refreshed USB list only reports the new UUID", async t => {
  const s = await session(t);
  const { capture } = (await s.ok({ action: "launch", ...s.prebuilt })).details;
  const idle = { ...DEVICE, properties: { ...DEVICE.properties, connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", JSON.stringify({ result: { ...DEVICE, identifier: "new-device" } }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [{ ...DEVICE_WITHOUT_UDID, identifier: "new-device" }] } }));
  const result = await s.ok({ action: "terminate", captureId: capture.id });
  assert.equal(result.details.target.udid, capture.udid);
  assert.equal(result.details.target.deviceId, "new-device");
  assert.equal(await s.count("terminated"), 1);
});

test("automatic USB selection retains the probed UDID for restart after UUID reuse", async t => {
  const s = await session(t);
  const idle = { ...DEVICE_WITHOUT_UDID, properties: { ...DEVICE_WITHOUT_UDID.properties,
    connection: { state: "disconnected", transportType: "wired" } } };
  await s.flag("device-list", JSON.stringify({ result: { devices: [idle] } }));
  await s.flag("device-details", JSON.stringify({ result: DEVICE }));
  await s.flag("device-list-after-probe", JSON.stringify({ result: { devices: [DEVICE_WITHOUT_UDID] } }));
  const { device, ...target } = s.built;
  const first = await s.ok({ action: "launch", ...target });
  await s.ok({ action: "stop" });
  await s.flag("device-list", JSON.stringify({ result: { devices: [
    { ...SECOND_DEVICE, identifier: DEVICE.identifier }, { ...DEVICE, identifier: "reconnected" },
  ] } }));
  const restarted = await s.ok({ action: "restart" });
  assert.equal(restarted.details.target.deviceId, "reconnected");
  assert.equal(first.details.capture.udid, DEVICE.properties.hardware.udid);
  assert.match((await readFile(join(s.root, "installs"), "utf8")).trim().split("\n").at(-1), /--device reconnected /);
});

for (const change of ["focused syslog stopped", "sole capture stopped", "console relaunched", "other device stopped", "explicit console relaunched"]) {
  const explicit = change === "explicit console relaunched";
  test(`${explicit ? "explicit" : "implicit"} termination during device discovery, ${change}`, async t => {
    const s = await session(t);
    const otherDevice = change === "other device stopped";
    if (otherDevice) await s.flag("second-device");
    const primary = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
    assert.equal(primary.appPid, 4001);
    let stopId = primary.id;
    if (!change.endsWith("console relaunched")) {
      const processes = await terminationFixture(s);
      await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
      if (change === "sole capture stopped") {
        await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ bundleId: "test.other" }));
      } else {
        await isolatedSyslogFixture(s);
        stopId = (await s.ok({ action: "syslog", device: otherDevice ? "second-device" : s.prebuilt.device,
          bundleId: "test.other", processName: "Probe" })).details.capture.id;
      }
    }
    const queries = await s.count("device-queries");
    await s.flag("pause-devices");
    const terminating = s.call({ action: "terminate", ...(otherDevice ? { device: s.prebuilt.device } : {}),
      ...(explicit ? { captureId: primary.id } : {}) });
    try {
      await until(async () => await s.count("device-queries") > queries, "termination device discovery");
      if (change.endsWith("console relaunched")) {
        await s.flag("drop");
        await until(async () => (await s.capture()).appPid === 4002, "replacement instance in the same capture");
      } else await s.ok({ action: "stop", captureId: stopId });
    } finally { await rm(join(s.root, "pause-devices")); }
    const result = await terminating;
    if (otherDevice) {
      assert.equal(result.details.pid, 4001);
      assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), "4001");
    } else {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /changed|several apps/i);
      assert.equal(await s.count("terminated"), 0);
    }
  });
}

test("configured syslog uses the bundle PID and explicit bundle termination works after stop", async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await isolatedSyslogFixture(s);
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ bundleId: "test.probe" }));
  const { capture } = (await s.ok({ action: "syslog", processName: "Probe" })).details;
  await s.ok({ action: "wait", captureId: capture.id, match: "PROBE_ONLY", timeoutSeconds: 2 });
  assert.equal((await readFile(join(s.root, "syslog-starts"), "utf8")).trim(), "4001");
  await s.ok({ action: "stop", keepApp: true });
  assert.equal((await s.call({ action: "terminate", captureId: capture.id })).isError, true);
  assert.equal(await s.count("terminated"), 0);
  assert.equal((await s.ok({ action: "terminate", bundleId: "test.probe" })).details.pid, 4001);
});

async function snapshotIdentityQuery(s, tick) {
  await s.flag("delayed-table-snapshot");
  const checking = tick();
  await until(() => readFile(join(s.root, "table-snapshotted")).then(() => true, () => false),
    "the watchdog to snapshot its process table before replying");
  await rm(join(s.root, "delayed-table-snapshot"));
  return { checking };
}

function finishAbsenceInterval(t) {
  const deadline = Promise.withResolvers();
  const original = globalThis.setTimeout;
  const hook = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    const timer = original(callback, ms, ...args);
    if (ms === 1_000) deadline.resolve(() => { clearTimeout(timer); callback(...args); });
    return timer;
  });
  return async () => {
    const finish = await deadline.promise;
    hook.mock.restore();
    finish();
    await new Promise(setImmediate);
  };
}

for (const changed of [true, false]) {
  test(`absence completion obtains a new snapshot after an older watchdog query, changed=${changed}`, async t => {
    const { s, tick, processes, capture, first } = await monitoredSyslog(t);
    const queries = await s.count("termination-process-queries");
    const { checking } = await snapshotIdentityQuery(s, tick);
    try {
      await processes([{ ...TERMINATION_PROBE, processIdentifier: changed ? 4002 : 4001 }, TERMINATION_OTHER]);
      const finishInterval = finishAbsenceInterval(t);
      const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor,
        match: "UNOBSERVED_FAILURE", absent: true, timeoutSeconds: 1 });
      await finishInterval();
      await s.flag("table-release");
      await checking;
      const result = await waiting;
      if (changed) {
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /inconclusive absence check.*identity/);
        const logs = await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor });
        assert.equal(logs.details.coverageUnknown, true);
        assert.match(logs.content[0].text, /pid 4001 -> 4002/);
      } else {
        assert.ok(!result.isError, result.content[0].text);
        assert.equal(await s.count("termination-process-queries"), queries + 2,
          "one older probe and one fresh completion probe, with no redundant query");
        assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor })).details.coverageUnknown, false);
        assert.equal((await s.ok({ action: "status" })).details.captures.find(item => item.id === capture.id).pid, capture.pid);
        assert.equal(await s.count("syslog-starts"), 1);
      }
    } finally {
      await s.flag("table-release");
      await checking;
    }
  });
}

test("completion remains inconclusive when the older identity query already failed", async t => {
  const { s, tick, processes, capture, first } = await monitoredSyslog(t);
  await s.flag("termination-processes", "invalid-json");
  const { checking } = await snapshotIdentityQuery(s, tick);
  try {
    await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
    const finishInterval = finishAbsenceInterval(t);
    const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor,
      match: "UNOBSERVED_FAILURE", absent: true, timeoutSeconds: 1 });
    await finishInterval();
    await s.flag("table-release");
    await checking;
    const result = await waiting;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /inconclusive absence check.*identity/);
    assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor })).details.coverageUnknown, true);
  } finally {
    await s.flag("table-release");
    await checking;
  }
});

test("command completion cannot accept a watchdog snapshot taken before the command changed PID", async t => {
  const { s, tick, capture } = await monitoredSyslog(t);
  const next = JSON.stringify({ result: { runningProcesses: [{ ...TERMINATION_PROBE, processIdentifier: 4002 }] } });
  const script = `printf started > '${s.root}/case-running'; while [ ! -f '${s.root}/case-release' ]; do /bin/sleep 0.01; done; printf '%s' '${next}' > '${s.root}/termination-processes'`;
  const closed = Promise.withResolvers();
  const original = childProcess.spawn;
  const hook = t.mock.method(childProcess, "spawn", (command, args, ...options) => {
    const child = original(command, args, ...options);
    if (args?.includes(script)) child.once("close", () => closed.resolve());
    return child;
  });
  syncBuiltinESMExports();
  let checking;
  try {
    const awaited = s.call({ action: "await", captureId: capture.id, failureMatch: "UNOBSERVED_FAILURE", command: script });
    await until(() => readFile(join(s.root, "case-running")).then(() => true, () => false), "the verified command to start");
    ({ checking } = await snapshotIdentityQuery(s, tick));
    await s.flag("case-release");
    await closed.promise;
    await new Promise(setImmediate);
    await s.flag("table-release");
    await checking;
    const result = await awaited;
    assert.equal(result.isError, true);
    assert.equal(result.details.verdict, "evidence_incomplete");
    assert.equal(result.details.evidence.continuous, false);
    assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: 0 })).details.coverageUnknown, true);
  } finally {
    await s.flag("case-release");
    await s.flag("table-release");
    if (checking) await checking;
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cancelling completion behind an older watchdog query does not schedule another probe", async t => {
  const { s, tick, capture, first } = await monitoredSyslog(t);
  const { checking } = await snapshotIdentityQuery(s, tick);
  try {
    const finishInterval = finishAbsenceInterval(t);
    const controller = new AbortController();
    const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor,
      match: "UNOBSERVED_FAILURE", absent: true, timeoutSeconds: 1 }, controller.signal);
    await finishInterval();
    const queries = await s.count("termination-process-queries");
    controller.abort(new Error("completion cancelled by the caller"));
    const result = await waiting;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /cancel/i);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await s.flag("table-release");
    await checking;
    await new Promise(setImmediate);
    assert.equal(await s.count("termination-process-queries"), queries);
    assert.equal((await s.ok({ action: "status" })).details.captures.find(item => item.id === capture.id).pid, capture.pid);
    assert.equal(await s.count("syslog-starts"), 1);
  } finally {
    await s.flag("table-release");
    await checking;
  }
});

test("live PID verification rebinds a still-running syslog bridge and persists its coverage gap", async t => {
  const { s, tick, processes, capture, first } = await monitoredSyslog(t);
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }, TERMINATION_OTHER]);
  assert.equal((await s.ok({ action: "status" })).details.captures[0].pid, capture.pid, "the old bridge has not exited on its own");
  await tick();
  const interrupted = await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor });
  assert.equal(interrupted.details.coverageUnknown, true);
  assert.ok(interrupted.details.coverageGaps.some(gap => gap.resumedAt === undefined));
  await until(async () => (await s.ok({ action: "logs", captureId: capture.id, since: 0, grep: "PROBE_REBOUND" })).details.total > 0,
    "the live PID monitor to attach the replacement process");
  const logs = await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor });
  assert.equal(logs.details.coverageUnknown, true);
  assert.ok(logs.details.coverageGaps.some(gap => gap.resumesAfter > gap.after));
  assert.doesNotMatch(logs.content[0].text, /OTHER_ONLY/);
  const boundary = Math.max(...logs.details.coverageGaps.map(gap => gap.resumesAfter ?? Infinity));
  assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: boundary })).details.coverageUnknown, false);
  await s.ok({ action: "stop", captureId: capture.id });
  const saved = await readHistoricalLogs(s.logs, { captureId: capture.id, since: first.details.cursor, limit: 20 });
  assert.equal(saved.coverageUnknown, true);
  const exported = await s.ok({ action: "export", captureId: capture.id, includeLogs: true });
  const metadata = JSON.parse(execFileSync("tar", ["-xOf", exported.details.artifactPath, "manifest.json"], { encoding: "utf8" }));
  assert.ok(metadata.runs.find(run => run.role === "primary").coverageGaps.some(gap => gap.resumesAfter > gap.after));
  assert.deepEqual((await readFile(join(s.root, "syslog-starts"), "utf8")).trim().split("\n"), ["4001", "4002"]);
});

for (const [name, rows] of [["absent", []], ["ambiguous", [TERMINATION_PROBE, { ...TERMINATION_PROBE, processIdentifier: 4002 }]], ["failed", undefined]]) {
  test(`live PID verification parks ${name} app identity without reopening by name`, async t => {
    const { s, tick, processes, capture, first } = await monitoredSyslog(t);
    if (rows) await processes(rows);
    else await s.flag("termination-processes", "invalid-json");
    await tick();
    await until(async () => !(await s.ok({ action: "status" })).details.captures.find(item => item.id === capture.id).running,
      "the unverified bridge to close");
    assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor })).details.coverageUnknown, true);
    const check = await s.call({ action: "wait", captureId: capture.id, since: first.details.cursor, match: "NO_FAILURE", absent: true, timeoutSeconds: 1 });
    assert.equal(check.isError, true);
    assert.match(check.content[0].text, /inconclusive/);
    assert.deepEqual((await readFile(join(s.root, "syslog-starts"), "utf8")).trim().split("\n"), ["4001"]);
    await s.ok({ action: "stop", captureId: capture.id });
  });
}

test("absence completion rechecks PID identity before the periodic monitor can run", async t => {
  const { s, processes, capture, first } = await monitoredSyslog(t);
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }, TERMINATION_OTHER]);
  const result = await s.call({ action: "wait", captureId: capture.id, since: first.details.cursor, match: "UNOBSERVED_FAILURE", absent: true, timeoutSeconds: 1 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /inconclusive absence check.*identity/);
  assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor })).details.coverageUnknown, true);
});

test("command log assertions recheck PID identity at completion and cannot pass with a stale filter", async t => {
  const { s, capture } = await monitoredSyslog(t);
  const path = join(s.root, "termination-processes");
  const next = JSON.stringify({ result: { runningProcesses: [{ ...TERMINATION_PROBE, processIdentifier: 4002 }] } });
  const result = await s.call({ action: "await", captureId: capture.id, failureMatch: "UNOBSERVED_FAILURE",
    command: `printf '%s' '${next}' > '${path}'` });
  assert.equal(result.isError, true);
  assert.equal(result.details.verdict, "evidence_incomplete");
  assert.equal(result.details.evidence.continuous, false);
});

for (const phase of ["stop", "shutdown"]) {
  test(`${phase} cancels an in-flight live PID query without spawning another bridge`, async t => {
    const { s, tick, capture } = await monitoredSyslog(t);
    await s.flag("termination-hold");
    const checking = tick();
    await until(() => readFile(join(s.root, "termination-query.pid")).then(() => true, () => false), "the PID query to start");
    const queryPid = Number(await readFile(join(s.root, "termination-query.pid"), "utf8"));
    if (phase === "stop") {
      const stopped = await s.ok({ action: "stop", captureId: capture.id });
      assert.notEqual(stopped.details.cleanupPending, true);
    } else await s.shutdown();
    await checking;
    assert.throws(() => process.kill(queryPid, 0), { code: "ESRCH" });
    assert.deepEqual((await readFile(join(s.root, "syslog-starts"), "utf8")).trim().split("\n"), ["4001"]);
    if (phase === "stop") assert.equal((await s.ok({ action: "status" })).details.summary.running, 0);
    else assert.equal((await readHistoricalLogs(s.logs, { captureId: capture.id, since: 0, limit: 20 })).run.running, false);
  });
}

test("live PID verification is single-flight and leaves a healthy idle bridge untouched", async t => {
  const { s, tick, capture } = await monitoredSyslog(t);
  await s.flag("termination-hold");
  const before = await s.count("termination-process-queries");
  const first = tick(), second = tick();
  await until(() => readFile(join(s.root, "termination-query.pid")).then(() => true, () => false), "the shared PID query to start");
  await rm(join(s.root, "termination-hold"));
  await Promise.all([first, second]);
  assert.equal(await s.count("termination-process-queries"), before + 1);
  assert.equal((await s.ok({ action: "status" })).details.captures[0].pid, capture.pid);
  assert.equal(await s.count("syslog-starts"), 1);
});

test("a console relaunch rebinds its still-live PID companion without waiting for silence", async t => {
  const s = await session(t);
  const tick = identityTick(t);
  await isolatedSyslogFixture(s);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
  const companion = (await s.ok({ action: "status" })).details.captures.find(item => item.mode === "syslog");
  await s.flag("drop");
  await until(async () => (await s.ok({ action: "status" })).details.captures.find(item => item.id === primary.id).appPid === 4002,
    "the console to verify its relaunched instance");
  assert.equal((await s.ok({ action: "status" })).details.captures.find(item => item.id === companion.id).pid, companion.pid);
  await tick();
  await until(async () => (await s.ok({ action: "logs", captureId: companion.id, since: 0, grep: "PROBE_REBOUND" })).details.total > 0,
    "the companion to follow its verified primary PID");
  assert.equal((await s.ok({ action: "status" })).details.captures.filter(item => item.mode === "syslog").length, 1);
  assert.equal(await s.count("launches"), 2, "identity verification must not perform an additional app launch");
  assert.doesNotMatch(await s.text({ action: "logs", captureId: companion.id, since: 0 }), /OTHER_ONLY/);
});

for (const changed of [false, true]) {
  test(`command after a cancelled absence probe requests fresh identity while it drains, changed=${changed}`, async t => {
    const { s, capture, first, processes } = await monitoredSyslog(t);
    const caller = new AbortController();
    const finish = finishAbsenceInterval(t);
    await s.flag("termination-hold", "ignore SIGINT");
    const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor,
      match: "UNOBSERVED", absent: true, timeoutSeconds: 1 }, caller.signal);
    await finish();
    await until(() => s.count("termination-query.pid"), "the original identity probe to start");
    caller.abort();
    assert.equal((await waiting).isError, true);
    const pid = Number(await readFile(join(s.root, "termination-query.pid"), "utf8"));
    const queries = await s.count("termination-process-queries");
    if (changed) await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }]);
    const next = s.call({ action: "await", captureId: capture.id, failureMatch: "UNOBSERVED",
      command: `printf verified > '${s.root}/case-ran'` });
    await new Promise(setImmediate);
    process.kill(pid, 0);
    await rm(join(s.root, "termination-hold"));
    const result = await next;
    assert.equal(result.details.verdict, changed ? "capture_unavailable" : "passed", result.content[0].text);
    assert.ok(await s.count("termination-process-queries") > queries);
    if (changed) await assert.rejects(readFile(join(s.root, "case-ran")), { code: "ENOENT" });
    else assert.equal(await readFile(join(s.root, "case-ran"), "utf8"), "verified");
  });
}

test("caller cancellation interrupts an absence identity check without restarting the healthy bridge", async t => {
  const { s, capture, first, tick } = await monitoredSyslog(t);
  await s.flag("termination-hold");
  const controller = new AbortController();
  const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor, match: "UNOBSERVED", absent: true, timeoutSeconds: 1 }, controller.signal);
  await until(() => readFile(join(s.root, "termination-query.pid")).then(() => true, () => false), "the final absence identity check to start");
  controller.abort(new Error("cancelled by the caller"));
  const result = await waiting;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /cancel/i);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const queryPid = Number(await readFile(join(s.root, "termination-query.pid"), "utf8"));
  await until(() => {
    try { process.kill(queryPid, 0); return false; }
    catch (error) { return error.code === "ESRCH"; }
  }, "the cancelled identity query to exit");
  await rm(join(s.root, "termination-hold"));
  await tick();
  assert.equal((await s.capture()).pid, capture.pid);
  await s.flag("emit-syslog-4001", "AFTER_CANCEL\n");
  await s.ok({ action: "wait", captureId: capture.id, match: "AFTER_CANCEL", timeoutSeconds: 2 });
  assert.equal((await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor })).details.coverageUnknown, false);
  const stopped = await s.ok({ action: "stop", captureId: capture.id });
  assert.notEqual(stopped.details.cleanupPending, true);
  assert.equal(await s.count("syslog-starts"), 1);
});

for (const firstAbort of ["timeout", "caller"]) {
  test(`absence identity query respects the first abort while draining, first=${firstAbort}`, async t => {
    const { s, capture, first, tick } = await monitoredSyslog(t);
    const deadline = new AbortController(), caller = new AbortController();
    const timeout = AbortSignal.timeout;
    const timer = t.mock.method(AbortSignal, "timeout", ms => ms === 5_000 ? deadline.signal : timeout(ms));
    const finishInterval = finishAbsenceInterval(t);
    await s.flag("termination-hold", "ignore SIGINT");
    const waiting = s.call({ action: "wait", captureId: capture.id, since: first.details.cursor,
      absent: true, match: "UNSEEN", timeoutSeconds: 1 }, caller.signal);
    await finishInterval();
    await until(() => s.count("termination-query.pid"), "final identity probe");
    timer.mock.restore();
    const checking = tick();
    const expire = () => deadline.abort(new DOMException("identity deadline", "TimeoutError"));
    if (firstAbort === "timeout") expire();
    caller.abort();
    if (firstAbort === "caller") expire();
    await rm(join(s.root, "termination-hold"));
    assert.equal((await waiting).isError, true);
    await checking;
    const logs = await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor });
    assert.equal(logs.details.coverageUnknown, firstAbort === "timeout");
    if (firstAbort === "caller") assert.equal((await s.capture()).pid, capture.pid);
    else await until(async () => (await s.capture()).pid !== capture.pid, "old bridge to close after timeout");
  });
}

for (const phase of ["initial PID", "reconnect PID", "reconnect path"]) {
  test(`scoped console stop joins the main ${phase} query even when it ignores SIGINT`, async t => {
    const s = await session(t);
    const processes = await terminationFixture(s);
    let launching;
    if (phase === "initial PID") {
      await s.flag("hold-after-launch");
      await s.flag("termination-hold", "ignore SIGINT");
      launching = s.call({ action: "launch", ...s.prebuilt });
    } else {
      if (phase === "reconnect path") {
        await s.flag("termination-apps", "invalid-json");
        await s.flag("hold-app-log");
      }
      await s.ok({ action: "launch", ...s.prebuilt });
      await processes([TERMINATION_PROBE]);
      if (phase === "reconnect path") await s.flag("hold-app-query");
      else await s.flag("termination-hold", "ignore SIGINT");
      await s.flag("drop");
    }
    const pid = await until(() => readFile(join(s.root, "termination-query.pid"), "utf8").then(Number, () => undefined), phase);
    const stopped = await s.ok({ action: "stop", captureId: (await s.capture()).id });
    assert.notEqual(stopped.details.cleanupPending, true);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    if (launching) assert.equal((await launching).isError, true);
    assert.equal(await s.count("launches"), 1);
  });
}

for (const phase of ["watchdog", "reconnect"]) {
  test(`scoped console stop joins a companion PID query during ${phase}`, async t => {
    const s = await session(t);
    const tick = identityTick(t);
    await isolatedSyslogFixture(s);
    const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
    const processes = await terminationFixture(s);
    await processes([TERMINATION_PROBE]);
    await s.flag("termination-hold", "ignore SIGINT");
    const checking = phase === "watchdog" ? tick() : s.flag("drop-syslog-4001");
    await until(() => s.count("termination-query.pid"), "the companion PID probe to start");
    const queryPid = Number(await readFile(join(s.root, "termination-query.pid"), "utf8"));
    const stopped = await s.ok({ action: "stop", captureId: primary.id });
    assert.notEqual(stopped.details.cleanupPending, true);
    assert.throws(() => process.kill(queryPid, 0), { code: "ESRCH" });
    assert.equal((await s.ok({ action: "status" })).details.summary.running, 0);
    await checking;
  });
}

for (const dualChannel of [true, false]) {
  test(`late PID evidence recovers a temporarily unknown installed path, dualChannel=${dualChannel}`, async t => {
    const s = await session(t);
    await isolatedSyslogFixture(s);
    const processes = await terminationFixture(s);
    await s.flag("termination-apps", "invalid-json");
    await s.flag("hold-app-log");
    const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel })).details.capture;
    assert.equal(primary.appPid, undefined);
    assert.equal(await s.count("syslog-starts"), 0);
    await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
    await rm(join(s.root, "termination-apps"));
    await s.flag("emit", "2026-12-09 19:01:54.000000+0800 Probe[4001:1] RECOVER_PATH\n");
    await until(async () => (await s.capture()).appPid === 4001, "verified main PID after path recovery");
    if (!dualChannel) {
      assert.equal((await s.ok({ action: "terminate", captureId: primary.id })).details.pid, 4001);
      assert.equal(await s.count("syslog-starts"), 0);
      assert.equal((await s.ok({ action: "status" })).details.captures.some(c => c.mode === "syslog"), false);
      return;
    }
    await until(() => s.count("syslog-starts"), "the verified companion to start");
    assert.equal((await readFile(join(s.root, "syslog-starts"), "utf8")).trim(), "4001");
    const companion = (await s.ok({ action: "status" })).details.captures.find(item => item.mode === "syslog");
    await s.ok({ action: "wait", captureId: companion.id, match: "PROBE_ONLY", timeoutSeconds: 2 });
    assert.doesNotMatch(await s.text({ action: "logs", captureId: companion.id, since: 0 }), /OTHER_ONLY/);
  });
}

test("late valid PID evidence verifies the console and creates exactly one isolated companion", async t => {
  const s = await session(t);
  await s.flag("hold-app-log");
  await isolatedSyslogFixture(s);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
  assert.equal(primary.appPid, undefined);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await s.flag("emit", "2026-12-09 19:01:54.000000+0800 Probe[4001:1] LATE_PID\n2026-12-09 19:01:54.000001+0800 Probe[4001:1] LATE_PID_AGAIN\n");
  await until(async () => (await s.ok({ action: "status" })).details.captures.some(item => item.mode === "syslog" && item.running),
    "late console evidence to create its companion");
  const captures = (await s.ok({ action: "status" })).details.captures;
  assert.equal(captures.find(item => item.id === primary.id).appPid, 4001);
  const companions = captures.filter(item => item.mode === "syslog");
  assert.equal(companions.length, 1);
  await s.ok({ action: "wait", captureId: companions[0].id, since: 0, match: "PROBE_ONLY", timeoutSeconds: 2 });
  assert.doesNotMatch(await s.text({ action: "logs", captureId: companions[0].id, since: 0 }), /OTHER_ONLY/);
  assert.equal(await s.count("syslog-starts"), 1);
});

for (const dualChannel of [false, true]) {
  test(`late replaced PID does not trigger process queries on ordinary logs, dualChannel=${dualChannel}`, async t => {
    const s = await session(t);
    await s.flag("hold-app-log");
    await s.flag("pid", "777");
    const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel })).details.capture;
    await terminationFixture(s);
    for (let batch = 1; batch <= 3; batch++) {
      await s.flag("emit", `2026-12-09 19:01:54.000000+0800 Probe[777:1] OLD\n${"ordinary log\n".repeat(200)}BATCH_${batch}\n`);
      await s.ok({ action: "wait", captureId: primary.id, match: `BATCH_${batch}`, timeoutSeconds: 2 });
      await until(() => readFile(join(s.root, "emit")).then(() => false, error => error.code === "ENOENT"), "console batch drain");
    }
    assert.equal((await s.capture()).appPid, undefined);
    await s.ok({ action: "stop", captureId: primary.id });
    assert.equal(await s.count("termination-process-queries"), 0);
    assert.equal(await s.count("termination-app-queries"), 0);
  });
}

test("late PID evidence cannot adopt a replaced instance or bypass a foreign process-table PID", async t => {
  for (const replaced of [true, false]) await t.test(`replaced=${replaced}`, async t => {
    const s = await session(t);
    await s.flag("hold-app-log");
    if (replaced) await s.flag("pid", "777");
    await isolatedSyslogFixture(s);
    const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
    const processes = await terminationFixture(s);
    await processes([{ ...TERMINATION_PROBE, processIdentifier: 777 }]);
    await s.flag("emit", `2026-12-09 19:01:54.000000+0800 Probe[${replaced ? 777 : 4001}:1] LATE_UNVERIFIED\n`);
    await s.ok({ action: "wait", captureId: primary.id, match: "LATE_UNVERIFIED", timeoutSeconds: 2 });
    assert.equal((await s.ok({ action: "status" })).details.captures.find(item => item.id === primary.id).appPid, undefined);
    assert.equal(await s.count("syslog-starts"), 0);
    await s.ok({ action: "stop" });
  });
});

test("stop during delayed companion startup removes its temporary capture state", t => delayedCompanion(t, false));
test("failed companion startup preserves all ten previous captures", t => delayedCompanion(t, true));

async function delayedCompanion(t, fail) {
  const s = await session(t);
  const ended = [];
  for (let i = 0; i < 10; i++) {
    const { capture } = (await s.ok({ action: "syslog", processName: "Previous" })).details;
    await s.ok({ action: "stop", captureId: capture.id });
    ended.push(capture.id);
  }
  await s.flag("hold-app-log");
  await isolatedSyslogFixture(s);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE]);
  const release = Promise.withResolvers();
  const original = fs.promises.mkdir;
  let held = false;
  const hook = t.mock.method(fs.promises, "mkdir", async (path, ...args) => {
    if (path === s.logs && !held) {
      held = true;
      await release.promise;
      if (fail) throw Object.assign(new Error("companion storage unavailable"), { code: "EACCES" });
    }
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await s.flag("emit", "2026-12-09 19:01:54.000000+0800 Probe[4001:1] LATE_PID\n");
    await until(() => held, "the delayed companion startup to begin");
    if (fail) {
      release.resolve();
      await until(async () => (await s.text({ action: "logs", captureId: primary.id })).includes("companion storage unavailable"),
        "the failing startup to report its storage error");
      const status = await s.ok({ action: "status" });
      assert.deepEqual(status.details.captures.map(c => c.id).sort(), [...ended, primary.id].sort());
      assert.equal(status.details.summary.running, 1);
      assert.equal(await s.count("syslog-starts"), 0);
      return;
    }
    const stopping = s.ok({ action: "stop", captureId: primary.id });
    await until(async () => (await s.ok({ action: "status" })).details.captures.some(c => c.id === primary.id && !c.running),
      "primary exit before the provisional companion rolls back");
    release.resolve();
    const stopped = await stopping;
    assert.notEqual(stopped.details.cleanupPending, true);
    const status = await s.ok({ action: "status" });
    assert.equal(status.details.summary.running, 0);
    assert.deepEqual(status.details.captures.map(c => c.id).sort(), [...ended.slice(1), primary.id].sort());
    assert.equal(await s.count("syslog-starts"), 0);
  } finally {
    release.resolve();
    hook.mock.restore();
    syncBuiltinESMExports();
  }
}

test("stop during late PID verification prevents companion creation and clears its query", async t => {
  const s = await session(t);
  await s.flag("hold-app-log");
  await isolatedSyslogFixture(s);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE]);
  await s.flag("termination-hold");
  await s.flag("emit", "2026-12-09 19:01:54.000000+0800 Probe[4001:1] LATE_PID\n");
  await until(() => readFile(join(s.root, "termination-query.pid")).then(() => true, () => false), "late PID verification to start");
  const queryPid = Number(await readFile(join(s.root, "termination-query.pid"), "utf8"));
  const stopped = await s.ok({ action: "stop", captureId: primary.id });
  assert.notEqual(stopped.details.cleanupPending, true);
  assert.throws(() => process.kill(queryPid, 0), { code: "ESRCH" });
  assert.equal(await s.count("syslog-starts"), 0);
});

test("same-name bundle syslog isolates logs, waits and exported evidence by PID", async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  await isolatedSyslogFixture(s);
  const probe = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.probe", processName: "Probe", push: "context" })).details.capture;
  const other = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.other", processName: "Probe", push: "context" })).details.capture;
  for (const [capture, own, foreign] of [[probe, "PROBE_ONLY", "OTHER_ONLY"], [other, "OTHER_ONLY", "PROBE_ONLY"]]) {
    const waited = await s.ok({ action: "wait", captureId: capture.id, since: 0, match: own, timeoutSeconds: 2 });
    assert.equal(waited.details.matched, 1);
    assert.doesNotMatch((await s.text({ action: "logs", captureId: capture.id, since: 0 })), new RegExp(foreign));
    const absent = await s.ok({ action: "wait", captureId: capture.id, since: waited.details.cursor, match: foreign, absent: true, timeoutSeconds: 0.05 });
    assert.equal(absent.details.matched, 0);
    const exported = await s.ok({ action: "export", captureId: capture.id, includeLogs: true });
    const file = exported.details.files.find(name => name.startsWith("syslog-"));
    const content = execFileSync("tar", ["-xOf", exported.details.artifactPath, `./${file}`], { encoding: "utf8" });
    assert.match(content, new RegExp(own));
    assert.doesNotMatch(content, new RegExp(foreign));
  }
  await s.ok({ action: "stop" });
  for (const [capture, own, foreign] of [[probe, "PROBE_ONLY", "OTHER_ONLY"], [other, "OTHER_ONLY", "PROBE_ONLY"]]) {
    const pushed = s.messages.filter(message => message.details?.captureId === capture.id).map(message => message.content).join("\n");
    assert.match(pushed, new RegExp(own));
    assert.doesNotMatch(pushed, new RegExp(foreign));
  }
});

test("stopping primaries during companion reconnect keeps only ten ended captures", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await isolatedSyslogFixture(s);
  const status = async () => (await s.ok({ action: "status" })).details.captures;
  const ended = [];
  for (let i = 0; i < 11; i++) {
    const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
    const companion = (await status()).find(c => c.mode === "syslog" && c.running);
    await s.flag(`drop-syslog-${primary.appPid}`);
    await until(async () => (await status()).some(c => c.id === companion.id && !c.running), "companion reconnect backoff");
    await s.ok({ action: "stop", captureId: primary.id });
    ended.push(companion.id, primary.id);
  }
  const visible = await status();
  assert.deepEqual(visible.map(c => c.id).sort(), ended.slice(-10).sort());
  const old = await s.ok({ action: "logs", captureId: ended[0], since: 0, grep: "PROBE_ONLY" });
  assert.equal(old.details.historical, true);
  assert.equal(old.details.total, 1);
  assert.equal(await s.count("syslog-starts"), 11);
});

async function assertStoredGap(s, captureId, since, gap) {
  const saved = await readHistoricalLogs(s.logs, { captureId, since, limit: 20 });
  assert.deepEqual(saved.coverageGaps, [gap]);
  const exported = await s.ok({ action: "export", captureId, includeLogs: true });
  const manifest = JSON.parse(execFileSync("tar", ["-xOf", exported.details.artifactPath, "manifest.json"], { encoding: "utf8" }));
  assert.deepEqual(manifest.runs[0].coverageGaps.filter(g => g.resumesAfter === undefined || g.resumesAfter > since), [gap]);
}

test("a verified syslog reattach bounds the next identity gap", async t => {
  const { s, tick, processes, capture, first } = await monitoredSyslog(t);
  const captureId = capture.id;
  let since = first.details.cursor, checkpoint;
  await tick();
  for (let i = 1; i <= 2; i++) {
    const match = `BEFORE_EXIT_${i}`;
    await s.flag("emit-syslog-4001", `${match}\n`);
    checkpoint = (await s.ok({ action: "wait", captureId, since, match, timeoutSeconds: 2 })).details.cursor;
    await s.flag("drop-syslog-4001");
    await until(async () => (await s.ok({ action: "logs", captureId, since, grep: "PROBE_ONLY" })).details.total === 1,
      `same-PID reattach ${i} after an independent app lookup`);
    if (i === 1) since = (await s.ok({ action: "logs", captureId })).details.cursor;
  }
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }]);
  await tick();
  await until(async () => !(await s.capture()).running, "the invalidated bridge to exit");
  const live = await s.ok({ action: "logs", captureId, since });
  const gap = live.details.coverageGaps.at(-1);
  assert.equal(gap.after, checkpoint);
  assert.equal(gap.resumesAfter, undefined);
  await s.ok({ action: "stop", captureId });
  await assertStoredGap(s, captureId, since, gap);
});

for (const outcome of ["failed", "changed", "healthy", "stop", "cancelled"]) {
  test(`a syslog probe settling after bridge exit preserves its evidence, outcome=${outcome}`, async t => {
    const { s, tick, processes, capture, first } = await monitoredSyslog(t);
    const captureId = capture.id, since = first.details.cursor;
    await tick();
    await s.flag("emit-syslog-4001", "AFTER_VERIFICATION\n");
    const last = await s.ok({ action: "wait", captureId, since, match: "AFTER_VERIFICATION", timeoutSeconds: 2 });
    if (outcome === "changed") await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }]);
    else if (outcome !== "healthy") await s.flag("termination-processes", "invalid-json");
    const { checking } = await snapshotIdentityQuery(s, tick);
    try {
      await processes([TERMINATION_PROBE]);
      await s.flag("drop-syslog-4001");
      await until(async () => !(await s.capture()).running, "old syslog bridge exit before the probe reply");
      if (outcome === "cancelled") await s.ok({ action: "stop", captureId });
      await s.flag("table-release");
      await checking;
      const reconnects = outcome !== "stop" && outcome !== "cancelled";
      if (reconnects) {
        await until(async () => (await s.ok({ action: "logs", captureId, since, grep: "PROBE_ONLY" })).details.total === 1,
          "verified replacement bridge output");
      }
      const live = await s.ok({ action: "logs", captureId, since });
      const gap = live.details.coverageGaps.at(-1);
      assert.equal(gap.after, outcome === "healthy" || outcome === "cancelled" ? last.details.cursor : since);
      assert.equal(gap.resumesAfter === undefined, !reconnects);
      if (outcome !== "cancelled") await s.ok({ action: "stop", captureId });
      assert.equal(await s.count("syslog-starts"), reconnects ? 2 : 1);
      await assertStoredGap(s, captureId, since, gap);
    } finally {
      await s.flag("table-release");
      await checking;
    }
  });
}

test("PID uncertainty spans intervening disconnects through history and export", async t => {
  const { s, tick, processes, capture, first } = await monitoredSyslog(t);
  const since = first.details.cursor, captureId = capture.id;
  await tick();
  const reconnect = "[disconnected:test-udid]\n[connected:test-udid]\n";
  await s.flag("emit-syslog-4001", `UNCERTAIN\n${reconnect}INTERMEDIATE\n${reconnect}RECONNECTED\n`);
  await s.ok({ action: "wait", captureId, since, match: "RECONNECTED", timeoutSeconds: 2 });
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }]);
  await s.flag("drop-syslog-4001");
  await until(async () => (await s.ok({ action: "logs", captureId, since, grep: "PROBE_REBOUND" })).details.total > 0,
    "the new PID to reconnect");
  const live = await s.ok({ action: "logs", captureId, since });
  assert.equal(live.details.coverageGaps.length, 1);
  const [gap] = live.details.coverageGaps;
  assert.equal(gap.after, since);
  assert.ok(gap.resumesAfter > since);
  assert.equal((await s.ok({ action: "logs", captureId, since: gap.resumesAfter })).details.coverageUnknown, false);
  await s.ok({ action: "stop", captureId });
  await assertStoredGap(s, captureId, since, gap);
});

test("a PID-isolated syslog rebinds only to the same installed bundle after bridge loss", async t => {
  const { s, tick, processes, capture, first } = await monitoredSyslog(t);
  await tick();
  const since = first.details.cursor;
  await s.flag("emit-syslog-4001", "AFTER_CHECKPOINT\n");
  await s.ok({ action: "wait", captureId: capture.id, since, match: "AFTER_CHECKPOINT", timeoutSeconds: 2 });
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }, TERMINATION_OTHER]);
  await s.flag("drop-syslog-4001");
  await until(async () => (await s.ok({ action: "logs", captureId: capture.id, since: first.details.cursor, grep: "PROBE_REBOUND" })).details.total > 0,
    "the PID-scoped bridge to reattach");
  const resumed = await s.ok({ action: "wait", captureId: capture.id, since: first.details.cursor, match: "PROBE_REBOUND", timeoutSeconds: 3 });
  assert.equal(resumed.details.matched, 1);
  assert.doesNotMatch(await s.text({ action: "logs", captureId: capture.id, since: 0 }), /OTHER_ONLY/);
  const gap = (await s.ok({ action: "logs", captureId: capture.id, since })).details.coverageGaps.at(-1);
  assert.equal(gap.after, since);
  assert.ok(gap.resumesAfter > since);
  await s.ok({ action: "stop", captureId: capture.id });
  const saved = await readHistoricalLogs(s.logs, { captureId: capture.id, since, limit: 20 });
  assert.deepEqual(saved.coverageGaps.at(-1), gap);
  const exported = await s.ok({ action: "export", captureId: capture.id, includeLogs: true });
  const metadata = JSON.parse(execFileSync("tar", ["-xOf", exported.details.artifactPath, "manifest.json"], { encoding: "utf8" }));
  assert.deepEqual(metadata.runs[0].coverageGaps.at(-1), gap);
});

for (const reason of ["absent", "ambiguous", "failed", "primary mismatch"]) {
  test(`unverified syslog reconnect backdates the open gap before stop, reason=${reason}`, async t => {
    const s = await session(t);
    const tick = identityTick(t);
    await isolatedSyslogFixture(s);
    const companion = reason === "primary mismatch";
    if (companion) await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true });
    const processes = await terminationFixture(s);
    await processes([TERMINATION_PROBE]);
    if (!companion) await s.ok({ action: "syslog", bundleId: "test.probe", processName: "Probe" });
    const captureId = (await s.ok({ action: "status" })).details.captures.find(c => c.mode === "syslog").id;
    const { cursor: since } = (await s.ok({ action: "wait", captureId, match: "PROBE_ONLY", timeoutSeconds: 2 })).details;
    await tick();
    await s.flag("emit-syslog-4001", "AFTER_CHECKPOINT\n");
    await s.ok({ action: "wait", captureId, since, match: "AFTER_CHECKPOINT", timeoutSeconds: 2 });
    const next = { ...TERMINATION_PROBE, processIdentifier: 4002 };
    if (reason === "failed") await s.flag("termination-processes", "invalid-json");
    else await processes(reason === "absent" ? [] : companion ? [next] : [TERMINATION_PROBE, next]);
    await s.flag("drop-syslog-4001");
    const diagnosis = companion ? "waiting for the primary console" : "syslog process is unverified";
    await until(async () => (await s.text({ action: "logs", captureId, since })).includes(diagnosis), "first reconnect diagnosis");
    const gap = (await s.ok({ action: "logs", captureId, since })).details.coverageGaps.at(-1);
    assert.equal(gap.after, since);
    assert.equal(gap.resumesAfter, undefined);
    assert.equal(await s.count("syslog-starts"), 1);
    await s.ok({ action: "stop" });
    const saved = await readHistoricalLogs(s.logs, { captureId, since, limit: 20 });
    assert.deepEqual(saved.coverageGaps.at(-1), gap);
    const exported = await s.ok({ action: "export", captureId, includeLogs: true });
    const manifest = JSON.parse(execFileSync("tar", ["-xOf", exported.details.artifactPath, "manifest.json"], { encoding: "utf8" }));
    assert.deepEqual(manifest.runs.find(run => run.mode === "syslog").coverageGaps.at(-1), gap);
  });
}

test("bundle syslog refuses absent, ambiguous or unverified processes instead of attaching by name", async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  const selection = { action: "syslog", device: s.prebuilt.device, bundleId: "test.probe", processName: "Probe" };
  for (const rows of [[], [TERMINATION_PROBE, { ...TERMINATION_PROBE, processIdentifier: 4002 }]]) {
    await processes(rows);
    const refused = await s.call(selection);
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /unique running process.*not attached by name/);
  }
  await s.flag("termination-processes", "invalid-json");
  assert.equal((await s.call(selection)).isError, true);
  await s.flag("termination-apps", JSON.stringify({ result: { apps: [{ bundleIdentifier: "test.probe" }] } }));
  const unverified = await s.call(selection);
  assert.equal(unverified.isError, true);
  assert.match(unverified.content[0].text, /installed app bundle/);
  assert.equal(await s.count("syslog.pid"), 0);
  assert.equal(await s.text({ action: "status" }), "no captures in this session");
});

test("the console companion does not admit logs from another same-name app", async t => {
  const s = await session(t);
  await isolatedSyslogFixture(s);
  const primary = (await s.ok({ action: "launch", ...s.prebuilt, dualChannel: true })).details.capture;
  const captures = (await s.ok({ action: "status" })).details.captures;
  const companion = captures.find(capture => capture.mode === "syslog");
  const waited = await s.ok({ action: "wait", captureId: companion.id, since: 0, match: "PROBE_ONLY", timeoutSeconds: 2 });
  assert.equal(waited.details.matched, 1);
  assert.doesNotMatch(await s.text({ action: "logs", captureId: companion.id, since: 0 }), /OTHER_ONLY/);
  assert.equal(primary.appPid, 4001);
});

test("terminate resolves a bare bundle through its installed main process, not the focused app", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER,
    { executable: "file:///private/X/Probe.app/PlugIns/Widget.appex/Widget", processIdentifier: 55 }]);
  await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.other", processName: "Probe" });
  const result = await s.ok({ action: "terminate", device: s.prebuilt.device, bundleId: "test.probe" });
  assert.equal(result.details.pid, 4001);
  assert.equal(await s.count("termination-app-queries"), 2);
  assert.equal(await s.count("termination-process-queries"), 2);
  assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), "4001");
});

test("bare bundle termination distinguishes absence from ambiguous or unverified identity", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  const options = { action: "terminate", device: s.prebuilt.device, bundleId: "test.probe" };
  await processes([TERMINATION_OTHER,
    { executable: "file:///private/X/Probe.app/PlugIns/Widget.appex/Probe", processIdentifier: 55 }]);
  const absent = await s.ok(options);
  assert.match(absent.content[0].text, /no running process/);
  assert.ok(await s.count("termination-process-queries") > 0);
  await processes([TERMINATION_PROBE,
    { executable: "file:///private/X/Probe.app/Helper", processIdentifier: 4002 }]);
  const ambiguous = await s.call(options);
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /unique running process/);
  await s.flag("termination-processes", "invalid-json");
  const failed = await s.call(options);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /unique running process/);
  await s.flag("termination-apps", JSON.stringify({ result: { apps: [{ bundleIdentifier: "test.probe" }] } }));
  const unverified = await s.call(options);
  assert.equal(unverified.isError, true);
  assert.match(unverified.content[0].text, /installed app bundle.*Pass processName/);
  assert.doesNotMatch(unverified.content[0].text, /no running process/);
  assert.equal(await s.count("terminated"), 0);
});

test("terminate binds captureId to its device, bundle and current instance", { timeout: 15_000 }, async t => {
  const s = await session(t);
  await s.flag("second-device");
  const launched = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
  assert.equal(launched.appPid, 4001);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  const other = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.other", processName: "Probe" })).details.capture;
  const ambiguous = await s.call({ action: "terminate", device: s.prebuilt.device });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /Several apps/);
  for (const selectors of [
    { captureId: "unknown" },
    { captureId: launched.id, device: "second-device" },
    { captureId: launched.id, bundleId: "test.other" },
    { captureId: launched.id, processName: "Other" },
    { captureId: other.id },
  ]) {
    const rejected = await s.call({ action: "terminate", ...selectors });
    assert.equal(rejected.isError, true, JSON.stringify(selectors));
    assert.doesNotMatch(rejected.content[0].text, /no running process/);
  }
  assert.equal(await s.count("terminated"), 0);
  const terminated = await s.ok({ action: "terminate", captureId: launched.id });
  assert.equal(terminated.details.pid, 4001);
  assert.equal(terminated.details.target.captureId, launched.id);
  assert.equal(terminated.details.target.deviceId, s.prebuilt.device);
  await processes([{ ...TERMINATION_PROBE, processIdentifier: 4002 }, TERMINATION_OTHER]);
  const replaced = await s.call({ action: "terminate", captureId: launched.id });
  assert.equal(replaced.isError, true);
  assert.match(replaced.content[0].text, /stale or changed/);
  await processes([TERMINATION_OTHER]);
  const gone = await s.call({ action: "terminate", captureId: launched.id });
  assert.equal(gone.isError, true);
  assert.match(gone.content[0].text, /stale or changed/);
  await s.ok({ action: "stop", captureId: launched.id, keepApp: true });
  const stale = await s.call({ action: "terminate", captureId: launched.id });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /ended.*stale/);
  assert.equal((await readFile(join(s.root, "terminated"), "utf8")).trim(), "4001");
});

test("terminate rejects missing bundle selectors without borrowing focused process identity", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const missing = await s.call({ action: "terminate", device: s.prebuilt.device });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /requires bundleId/);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_OTHER]);
  await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.other", processName: "Probe" });
  const processOnly = await s.call({ action: "terminate", device: s.prebuilt.device, processName: "Probe" });
  assert.equal(processOnly.isError, true);
  assert.match(processOnly.content[0].text, /requires bundleId/);
  assert.equal(await s.count("terminated"), 0);
});

test("same-device captures retain distinct bundles with the same executable and retire process-only syslog", { timeout: 15_000 }, async t => {
  const s = await session(t);
  const processes = await terminationFixture(s);
  await processes([TERMINATION_OTHER]);
  const first = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.other", processName: "Probe" })).details.capture;
  await rm(join(s.root, "termination-processes"));
  const launched = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture;
  await processes([TERMINATION_PROBE, TERMINATION_OTHER]);
  const second = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.probe", processName: "Probe" })).details.capture;
  const status = (await s.ok({ action: "status" })).details.captures;
  assert.equal(status.find(capture => capture.id === first.id).running, true);
  assert.equal(status.find(capture => capture.id === launched.id).running, false);
  assert.equal(status.find(capture => capture.id === second.id).running, true);
  await s.ok({ action: "stop", keepApp: true });
  const processOnlyResult = await s.ok({ action: "syslog", device: s.prebuilt.device, processName: "Probe" });
  const processOnly = processOnlyResult.details.capture;
  assert.match(processOnlyResult.content[0].text, /process-name scope only.*several same-name processes/);
  const identified = (await s.ok({ action: "syslog", device: s.prebuilt.device, bundleId: "test.probe", processName: "Probe" })).details.capture;
  const replaced = (await s.ok({ action: "status" })).details.captures;
  assert.equal(replaced.find(capture => capture.id === processOnly.id).running, false);
  assert.equal(replaced.find(capture => capture.id === identified.id).running, true);
});

test("missing or malformed native launch results never fall back to table PID or app name", { timeout: 60_000 }, async t => {
  const nativeResult = { info: { commandType: "devicectl.device.process.launch", outcome: "success" },
    result: { process: { processIdentifier: 4001, executable: "/private/X/Probe.app/Probe" } } };
  const cases = [
    { name: "missing result", missing: true },
    { name: "invalid JSON", content: '{"info":' },
    { name: "wrong command", content: JSON.stringify({ ...nativeResult, info: { ...nativeResult.info, commandType: "devicectl.device.info.processes" } }) },
    { name: "failed outcome", content: JSON.stringify({ ...nativeResult, info: { ...nativeResult.info, outcome: "failed" } }) },
    { name: "missing process", content: JSON.stringify({ ...nativeResult, result: {} }) },
    { name: "invalid PID", content: JSON.stringify({ ...nativeResult, result: { process: { ...nativeResult.result.process, processIdentifier: 0 } } }) },
  ];
  for (const entry of cases) await t.test(entry.name, async t => {
    const s = await session(t);
    if (entry.missing) await s.flag("no-launch-result");
    else await s.flag("launch-result", entry.content);
    const launched = await s.ok({ action: "launch", ...s.prebuilt });
    assert.equal(launched.details.capture.appPid, 4001, "the operational process-table PID is available before exit");
    await s.flag("crash-pid", "4001");
    await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
    const waiting = s.call({ action: "wait", captureId: launched.details.capture.id, match: "NEVER_LOGGED" });
    await s.flag("die");
    const result = await waiting;
    assert.match(result.details.terminationReason, /unavailable:.*identity.*not verified/);
    assert.equal(result.details.crashReport, undefined);
    assert.doesNotMatch(result.content[0].text, /FRONTBOARD|crash report: /);
    assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith("crash-")), []);
  });
});

test("an interrupted reattached app reports its own crash, not the previous bridge's search", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  await s.flag("drop");
  await until(async () => {
    const capture = await s.capture();
    return capture.running && capture.relaunches === 1 && capture.appPid === 4002;
  }, "the reattached instance to start");
  const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED" });
  await s.flag("crash-pid", "4002");
  await s.flag("crash-name", "Probe-2026-11-19-111111.ips");
  await s.flag("die");
  const result = await waiting;
  assert.equal(result.details.terminationReason, "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression");
  assert.match(await readFile(result.details.crashReport, "utf8"), /"pid" : 4002,/);
});

test("crash evidence collection remains cancellable", { timeout: 30_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  const controller = new AbortController();
  const waiting = s.call({ action: "wait", captureId, match: "NEVER_LOGGED" }, controller.signal);
  await s.flag("die");
  await until(async () => (await s.capture()).endReason, "app death to be confirmed");
  controller.abort();
  const result = await waiting;
  assert.match(result.content[0].text, /cancelled while waiting/);
});

test("stopping during launch PID discovery never opens a syslog companion", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await s.flag("slow-table");
  await s.flag("crash-pid", "4001");
  await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
  const launching = s.call({ action: "launch", ...s.prebuilt, dualChannel: true }, new AbortController().signal);
  await until(async () => (await s.count("launches")) === 1, "the console launch to start");
  await s.ok({ action: "stop", keepApp: true });
  await launching;
  const status = await s.ok({ action: "status" });
  assert.equal(status.details.captures.some(capture => capture.running), false, "stop must leave no background log channel");
  assert.equal(status.details.captures.some(capture => capture.terminationReason || capture.crashReport), false,
    "a manually stopped bridge must not initiate a crash search even if a candidate report exists");
});

test("crash metadata uses the report PID and supports standalone and Apple JSON", { timeout: 30_000 }, async t => {
  const cases = [
    { name: "standalone JSON", content: JSON.stringify({ pid: 4001, termination: { namespace: "SIGNAL", code: 11, indicator: "Segmentation fault: 11" } }), expected: "SIGNAL 0xB: Segmentation fault: 11" },
    { name: "empty reasons with indicator", content: JSON.stringify({ pid: 4001, termination: { namespace: "SIGNAL", code: 6, reasons: [], indicator: "Abort trap: 6" } }), expected: "SIGNAL 0x6: Abort trap: 6" },
    { name: "Apple header", content: '{"bug_type":"309"}\n' + JSON.stringify({ pid: 4001, termination: { namespace: "FRONTBOARD", code: "0x8BADF00D", reasons: [null, "scene-create watchdog transgression"] } }), expected: "FRONTBOARD 0x8BADF00D: scene-create watchdog transgression" },
    { name: "missing termination", content: JSON.stringify({ pid: 4001 }), expected: undefined },
    { name: "malformed JSON", content: '{"pid":4001,', rejected: true },
    { name: "another process nested in the report", content: JSON.stringify({ pid: 9999, child: { pid: 4001 } }), rejected: true },
  ];
  for (const entry of cases) await t.test(entry.name, async t => {
    const s = await session(t);
    await mkdir(s.logs, { recursive: true });
    await s.flag("crash-name", "Probe-2026-11-19-101010.ips");
    await s.flag("crash-pid", "4001");
    await s.flag("crash-content", entry.content);
    const report = await pullCrashReport({ id: "test-device" }, "Probe", { since: Date.now() - 5000, pid: 4001, directory: s.logs });
    if (entry.rejected) assert.equal(report, undefined);
    else {
      assert.equal(report.terminationReason, entry.expected);
      assert.equal(await readFile(report.path, "utf8"), entry.content);
    }
  });
});

test("a console reattach is reported as the relaunch it is", { timeout: 60_000 }, async t => {
  const s = await session(t);
  const captureId = (await s.ok({ action: "launch", ...s.prebuilt })).details.capture.id;
  await s.flag("no-reattach-ack");
  // The bridge drops while the app keeps running, and the command outlasts the reattach.
  const ran = await s.ok({ action: "await", captureId, command: `: > '${join(s.root, "drop")}'; sleep 4` });
  assert.match(ran.content[0].text, new RegExp(`\\nstopped ${captureId} · `));
  assert.match(ran.content[0].text, /\nwarning: a console reattach relaunched the app 1 time\(s\) during this run; /);
  assert.equal(await s.count("launches"), 2);
  const capture = await s.capture();
  assert.equal(capture.relaunches, 1);
  assert.equal(capture.appPid, 4002, "the instance the reattach started, not the one it terminated");
  assert.match(await s.text({ action: "status" }), / · app relaunched 1× · /);
  assert.match(await s.text({ action: "logs", captureId, grep: "relaunched the app" }),
    /\[xcodebug\] console bridge reattached - this relaunched the app \(relaunch 1\), so the state it had is gone/);
  await s.shutdown();
  const saved = await readHistoricalLogs(s.logs, { captureId, since: 0, limit: 10, grep: "no such device message" });
  assert.equal(saved.missing, 0);
  assert.equal(saved.total, 0);
  assert.equal(saved.coverageUnknown, true);
  assert.match(saved.text, /recorded bridge interruption/);
  const [gap] = saved.coverageGaps;
  assert.ok(gap.resumedAt >= gap.startedAt);
  assert.ok(gap.resumesAfter > gap.after);
  const after = await readHistoricalLogs(s.logs, { captureId, since: gap.resumesAfter, limit: 10 });
  assert.equal(after.coverageUnknown, false);
  assert.deepEqual(after.coverageGaps, []);
});

test("a capture whose app someone else relaunched ends, and leaves that instance alone", { timeout: 60_000 }, async t => {
  const s = await session(t);
  // Started from the home screen, or by another session.
  await s.flag("pid", "777\n");
  await s.flag("linger");
  const launched = await s.text({ action: "launch", ...s.prebuilt });
  assert.match(launched, /^note: Probe was already running \(pid 777\), not started by this session; this launch terminated it\n/);
  assert.match(launched, /\nlaunched test\.probe on Test \(pid 4001\)\n/, "not the instance that was on its way out");

  // Another session now does the same to this one: the instance is replaced and the bridge goes.
  // Its instance then crashes, which leaves a report that is not about this capture's.
  await s.flag("pid", "9999\n");
  await s.flag("crash-pid", "9999");
  await s.flag("crash-name", "Probe-2026-11-19-121212.ips");
  await s.flag("drop");
  const ended = await until(async () => {
    const capture = await s.capture();
    return capture.endReason ? capture : undefined;
  }, "the capture to end");
  assert.match(ended.endReason, /^the app was restarted outside this capture \(pid 4001 -> 9999\) and is left running; /);
  // Past the next backoff, and past the first look for a crash report: a reattach
  // would have launched again, and killed pid 9999 doing it.
  await delay(2_000);
  assert.equal(await s.count("launches"), 1);
  const capture = await s.capture();
  assert.equal(capture.running, false);
  assert.equal(capture.crashReport, undefined, "a report about another instance of the app is not this capture's");
  assert.deepEqual((await readdir(s.logs)).filter(name => name.startsWith("crash-")), [], "nor is it left beside this run's log");
});

test("a stop that lands while a dropped bridge is being looked into is not answered with a relaunch", { timeout: 60_000 }, async t => {
  const s = await session(t);
  await s.ok({ action: "launch", ...s.prebuilt, dualChannel: false });
  await s.flag("slow-table");
  await s.flag("drop");
  // One second of backoff, then the process table is asked; the stop arrives mid-answer.
  await delay(1_600);
  assert.match(await s.text({ action: "stop" }), /^stopped 1 capture/);
  await delay(2_500);
  assert.equal(await s.count("launches"), 1);
  assert.equal((await s.capture()).running, false);
});

test("a config file that does not parse is an error, not an absent config", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await writeFile(join(s.repo, ".xcodebug.json"), '{ "scheme": "Other", }');
  assert.match(await s.text({ action: "doctor" }), /\nconfig: \S+\.xcodebug\.json is not valid JSON: /);
  const rejected = await s.call({ action: "launch", ...s.built });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.details.phase, "project");
  assert.match(rejected.content[0].text, /\.xcodebug\.json is not valid JSON: /);
  assert.equal(await s.count("builds"), 0, "the scheme it would have overridden was not built");
  // Reading and stopping a capture use nothing from the file.
  assert.equal(await s.text({ action: "status" }), "no captures in this session");
  assert.match(await s.text({ action: "stop" }), /^nothing to stop/);
});

test("the first run of a session clears the logs nothing has written to for a month", { timeout: 30_000 }, async t => {
  const s = await session(t);
  await mkdir(s.logs, { recursive: true });
  const stale = [
    "build-Probe-2026-01-01_00-00-00-000.log",
    "console-test.probe-2026-01-01_00-00-00-000.log.1",
    "crash-Probe-2026-01-01-000000.ips",
  ];
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  for (const name of [...stale, "notes.txt"]) {
    await writeFile(join(s.logs, name), "x");
    await utimes(join(s.logs, name), old, old);
  }
  await writeFile(join(s.logs, "build-Probe-2026-11-18_00-00-00-000.log"), "recent");
  await s.ok({ action: "status" });
  assert.equal((await readdir(s.logs)).length, 5, "reading state is not a run");

  const completed = maintenanceFinished(t, s.logs);
  await s.ok({ action: "syslog", device: "test-device", processName: "Quiet" });
  await completed;
  assert.equal((await fs.promises.stat(s.logs)).mode & 0o077, 0, "capture startup restricts its own log directory before maintenance");
  const left = await readdir(s.logs);
  for (const name of stale) assert.ok(!left.includes(name), `${name} should be gone`);
  assert.ok(left.includes("notes.txt"), "a file xcodebug did not name is not its to delete");
  assert.ok(left.includes("build-Probe-2026-11-18_00-00-00-000.log"));
});
