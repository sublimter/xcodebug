import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import xcodebug from "../index.ts";
import { buildForDevice } from "../xcode.ts";
import { withBuildCache } from "../build-cache.ts";
import { directorySignature } from "../changes.ts";
import { mockPlatform } from "./platform-host.mjs";

const DEVICE = { id: "fixture-device", udid: "fixture-udid", name: "Fixture", state: "connected", physical: true };
const PLIST = '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>test.probe</string><key>CFBundleExecutable</key><string>Probe</string></dict></plist>';

async function present(path) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try { return await readFile(path, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await delay(20);
  }
  assert.fail(`fixture did not reach ${path}`);
}

async function fixture(t) {
  mockPlatform(t, "darwin");
  const root = await mkdtemp(join(tmpdir(), "xcodebug-product-isolation-"));
  const bin = join(root, "bin");
  const repo = join(root, "repo");
  const agent = join(root, "agent");
  const shared = join(root, "shared", "Probe.app");
  for (const path of [bin, repo, shared]) await mkdir(path, { recursive: true });
  await writeFile(join(shared, "Info.plist"), PLIST);
  await writeFile(join(shared, "Probe"), "SHARED_BUILD");
  await mkdir(join(repo, "Probe.xcodeproj"));
  await writeFile(join(repo, ".xcodebug.json"), JSON.stringify({ project: "Probe.xcodeproj", scheme: "Probe" }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  await writeFile(join(repo, "Source.swift"), "// fixture\n");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  const script = (name, body) => writeFile(join(bin, name), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
${body}
`, { mode: 0o755 });
  await script("xcodebuild", `const output = args.findLast(arg => arg.startsWith('BUILD_DIR='))?.slice('BUILD_DIR='.length);
const objects = args.find(arg => arg.startsWith('OBJROOT='))?.slice('OBJROOT='.length);
const configuration = args[args.indexOf('-configuration') + 1] ?? 'Debug';
const directory = output ? path.join(output, configuration + '-iphoneos') : path.join(root, 'shared');
const app = path.join(directory, 'Probe.app');
let marker = args.find(arg => arg.startsWith('MARKER='))?.slice('MARKER='.length) ?? 'BUILD_A';
if (args.includes('-version')) { console.log('Xcode fixture'); process.exit(0); }
if (args.includes('-showBuildSettings')) {
  fs.appendFileSync(path.join(root,'settings-entries.jsonl'),JSON.stringify({directory,args})+'\\n');
  fs.writeFileSync(path.join(root, 'settings-waiting'), app);
  const respond = () => console.log(JSON.stringify([{target:'Probe',buildSettings:{
    PRODUCT_TYPE:'com.apple.product-type.application',PLATFORM_NAME:'iphoneos',
    TARGET_BUILD_DIR:fs.existsSync(path.join(root,'settings-outside'))?path.join(root,'shared'):directory,
    WRAPPER_NAME:'Probe.app',PRODUCT_BUNDLE_IDENTIFIER:'test.probe',EXECUTABLE_NAME:'Probe',
    OBJROOT:objects,
    ...(fs.existsSync(path.join(root,'settings-extra.json'))?JSON.parse(fs.readFileSync(path.join(root,'settings-extra.json'),'utf8')):{})
  }}]));
  if (!fs.existsSync(path.join(root, 'hold-settings'))) respond();
  else {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root, 'release-settings'))) return;
      clearInterval(timer); respond();
    }, 10);
  }
} else {
  if (fs.existsSync(path.join(root,'sequential-markers'))) {
    marker = fs.existsSync(path.join(root,'build-products.jsonl'))?'BUILD_B':'BUILD_A';
  }
  fs.rmSync(app,{recursive:true,force:true});
  fs.mkdirSync(app, {recursive:true});
  fs.writeFileSync(path.join(app,'Info.plist'),${JSON.stringify(PLIST)});
  fs.writeFileSync(path.join(app,'Probe'),marker);
  if (fs.existsSync(path.join(root,'bundle-link'))) {
    const kind = fs.readFileSync(path.join(root,'bundle-link'),'utf8');
    const target = kind==='internal'?'Probe':kind==='absolute'?path.join(app,'Probe'):path.relative(app,path.join(root,'shared','Probe.app','Probe'));
    fs.symlinkSync(target,path.join(app,'Alias'));
  }
  fs.appendFileSync(path.join(root,'build-products.jsonl'),JSON.stringify({app,marker,args})+'\\n');
  if (fs.existsSync(path.join(root,'readonly-snapshot'))) {
    const logs = path.join(root,'agent','logs','xcodebug');
    const name = fs.readdirSync(logs).find(entry => entry.startsWith('.xcodebug-products-'));
    const snapshot = path.join(logs,name);
    fs.writeFileSync(path.join(snapshot,'left-behind'),'read-only output');
    fs.chmodSync(snapshot,0o500);
  }
  if (fs.existsSync(path.join(root,'hold-build'))) {
    fs.writeFileSync(path.join(root,'build-active'),'');
    fs.writeFileSync(path.join(root,'build.pid'),String(process.pid));
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root,'release-build'))) return;
      clearInterval(timer);
      fs.unlinkSync(path.join(root,'build-active'));
      console.log('compiled '+marker);
      console.log('** BUILD SUCCEEDED **');
    },10);
  } else if (fs.existsSync(path.join(root,'fail-build'))) process.exit(65);
  else {
    console.log('compiled '+marker);
    console.log('** BUILD SUCCEEDED **');
  }
}`);
  const device = { identifier: DEVICE.id, properties: { hardware: { udid: DEVICE.udid, reality: "physical" },
    connection: { state: "connected", transportType: "wired" }, state: { name: DEVICE.name } } };
  await script("xcrun", `if (args.includes('devices')) console.log(${JSON.stringify(JSON.stringify({ result: { devices: [device] } }))});
else if (args.includes('install')) {
  const app = args.at(-1);
  fs.writeFileSync(path.join(root,'install-path'),app);
  const install = () => {
    const marker = fs.readFileSync(path.join(app,'Probe'),'utf8');
    fs.appendFileSync(path.join(root,'installs.jsonl'),JSON.stringify({app,marker})+'\\n');
    fs.writeFileSync(path.join(root,'installed-marker'),marker);
  };
  if (!fs.existsSync(path.join(root,'hold-install'))) install();
  else {
    const timer = setInterval(() => {
      if (!fs.existsSync(path.join(root,'release-install'))) return;
      clearInterval(timer); install();
    },10);
  }
} else if (args.includes('apps')) {
  const apps = fs.existsSync(path.join(root,'installed-marker'))
    ? [{bundleIdentifier:'test.probe',url:'file:///private/X/Probe.app/'}] : [];
  console.log(JSON.stringify({result:{apps}}));
} else if (args.includes('processes')) {
  const runningProcesses = fs.existsSync(path.join(root,'running'))
    ? [{executable:'file:///private/X/Probe.app/Probe',processIdentifier:4242}] : [];
  console.log(JSON.stringify({result:{runningProcesses}}));
} else if (args.includes('launch')) {
  fs.writeFileSync(path.join(root,'running'),'');
  console.log('Launched application with test.probe bundle identifier.');
  const resultFile = args[args.indexOf('--json-output')+1];
  process.on('SIGTERM',() => {
    const result = {
      info:{commandType:'devicectl.device.process.launch',outcome:'success'},
      result:{process:{processIdentifier:4242,executable:'/private/X/Probe.app/Probe'}},
    };
    fs.writeFileSync(resultFile,JSON.stringify(result));
    process.exit(0);
  });
  setInterval(() => {},1000);
} else process.exit(23);`);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  let tool;
  const hooks = new Map();
  let status;
  xcodebug({ registerTool(value) { tool = value; }, registerCommand() {}, sendMessage() {}, on(name, handler) { hooks.set(name, handler); } });
  const context = { cwd: repo, agentDir: agent, hasUI: true, ui: { notify() {}, setStatus(_key, value) { status = value; }, setWidget() {} } };
  const call = args => tool.execute("fixture", { push: "off", dualChannel: false, ...args }, undefined, undefined, context);
  const children = [];
  t.after(async () => {
    for (const { child } of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.allSettled(children.map(({ done }) => done));
    try { await call({ action: "stop" }); await hooks.get("session_shutdown")(); }
    finally {
      process.env.PATH = previousPath;
      const logs = join(agent, "logs", "xcodebug");
      for (const entry of await readdir(logs, { withFileTypes: true }).catch(() => [])) {
        if (entry.isDirectory() && entry.name.startsWith(".xcodebug-products-")) await chmod(join(logs, entry.name), 0o700);
      }
      await rm(root, { recursive: true, force: true });
    }
  });
  const startCli = () => {
    const child = spawn("bun", [new URL("../cli.ts", import.meta.url).pathname], {
      cwd: repo, env: { ...process.env, XCODEBUG_AGENT_DIR: agent },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.on("data", chunk => stderr += chunk);
    const done = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
    });
    children.push({ child, done });
    return { child, done, progress: () => stderr };
  };
  const cli = () => startCli().done;
  const logs = join(agent, "logs", "xcodebug");
  const build = (marker = "BUILD_A", signal) => buildForDevice({ project: join(repo, "Probe.xcodeproj"), scheme: "Probe",
    configuration: "Debug", derivedDataPath: join(root, "cache"), extraArgs: [`MARKER=${marker}`] }, DEVICE,
  { logDir: logs, cwd: repo, timeoutMs: 10_000, signal });
  const flag = name => writeFile(join(root, name), "");
  const snapshots = async () => (await readdir(logs, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith(".xcodebug-products-")).map(entry => entry.name).sort();
  return { root, repo, shared, logs, call, cli, startCli, build, flag, snapshots, git, script, status: () => status };
}

test("same-target builds serialize their shared cache and retain separate apps and logs", async t => {
  const s = await fixture(t);
  await writeFile(join(s.repo, ".xcodebug.json"), JSON.stringify({ project: "Probe.xcodeproj", scheme: "Probe",
    derivedDataPath: join(s.root, "cache") }));
  await s.flag("hold-build");
  await s.flag("sequential-markers");
  const firstBuild = s.cli();
  await present(join(s.root, "build.pid"));
  const secondBuild = s.cli();
  try {
    // Both CLIs must have requested a build before the first can publish a reusable App.
    const deadline = Date.now() + 10_000;
    while ((await s.snapshots()).length < 2) {
      assert.ok(Date.now() < deadline, "the second CLI did not reach the target cache");
      await delay(20);
    }
    const queries = (await readFile(join(s.root, "settings-entries.jsonl"), "utf8")).trim().split("\n");
    assert.equal(queries.length, 1, "the second build cannot query or write the held cache");
  } finally {
    await s.flag("release-build");
  }
  const [first, second] = await Promise.all([firstBuild, secondBuild]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  const firstApp = first.stdout.match(/^app: (.+)$/m)?.[1];
  const secondApp = second.stdout.match(/^app: (.+)$/m)?.[1];
  const firstLog = first.stdout.match(/^log: (.+)$/m)?.[1];
  const secondLog = second.stdout.match(/^log: (.+)$/m)?.[1];
  assert.ok(firstApp && secondApp && firstLog && secondLog);
  assert.notEqual(firstApp, secondApp);
  assert.notEqual(firstLog, secondLog);
  assert.match(await readFile(firstLog, "utf8"), /compiled BUILD_A/);
  assert.match(await readFile(secondLog, "utf8"), /compiled BUILD_B/);
  assert.equal(await readFile(join(firstApp, "Probe"), "utf8"), "BUILD_A");
  assert.equal(await readFile(join(secondApp, "Probe"), "utf8"), "BUILD_B");
  const installs = (await readFile(join(s.root, "installs.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(installs.find(install => install.app === firstApp)?.marker, "BUILD_A");
  assert.equal(installs.find(install => install.app === secondApp)?.marker, "BUILD_B");
  const built = (await readFile(join(s.root, "build-products.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(built[0].app, built[1].app, "both builds use the same cached product location");
  for (const product of built) {
    assert.match(product.args[product.args.indexOf("-derivedDataPath") + 1], /\/cache\/[a-f0-9]{64}$/);
    await assert.rejects(access(product.app), { code: "ENOENT" });
  }
  assert.equal(await readFile(join(s.shared, "Probe"), "utf8"), "SHARED_BUILD");
});

test("bare CLI reports a pending pod fetch before exit and Ctrl-C cancels it without building", { timeout: 20_000 }, async t => {
  const s = await fixture(t);
  await mkdir(join(s.repo, "Pods"));
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
  await writeFile(join(s.repo, "Probe.podspec"), 's.source_files = ["*.swift"]\n');
  await writeFile(join(s.root, "bin", "pod"), `#!/usr/bin/env ruby
print "Resolving dependencies\\n\\e[0m"
sleep 0.01 until File.exist?("../resolving-seen")
print "Fetching podspecs"
sleep 0.01 until File.exist?("../stdout-seen")
$stderr.print "Waiting for private registry"
sleep 0.01 until File.exist?("../stderr-seen")
puts " from registry"
sleep 60
`, { mode: 0o755 });
  const { child, done, progress } = s.startCli();
  const waitForProgress = async text => {
    const deadline = Date.now() + 8_000;
    while (!progress().includes(`pod install · ${text}`)) {
      assert.ok(child.exitCode === null && Date.now() < deadline, progress());
      await delay(20);
    }
  };
  await waitForProgress("Resolving dependencies");
  await s.flag("resolving-seen");
  await waitForProgress("Fetching podspecs");
  await s.flag("stdout-seen");
  await waitForProgress("Waiting for private registry");
  await s.flag("stderr-seen");
  await waitForProgress("Fetching podspecs from registry");
  assert.match(progress(), /pod install \(no recorded Pods installation\)/);
  assert.match(progress(), /xcodebug \[\d+s\] pod install · Fetching podspecs from registry/);
  assert.equal(child.kill("SIGINT"), true);
  const result = await done;
  assert.equal(result.code, 130, result.stderr);
  assert.doesNotMatch(result.stdout, /build succeeded|installed/);
  for (const file of ["settings-entries.jsonl", "install-path"]) await assert.rejects(access(join(s.root, file)), { code: "ENOENT" });
  const log = (await readdir(s.logs)).find(file => file.startsWith("pod-install-"));
  const raw = await readFile(join(s.logs, log), "utf8");
  assert.ok(raw.includes("Resolving dependencies\n\x1b[0mFetching podspecs from registry"));
  assert.doesNotMatch(progress(), /pod install ·\s*$/m);
});

test("separate processes coordinate one Pods workspace and notice clean committed source changes", { timeout: 20_000 }, async t => {
  const s = await fixture(t);
  await mkdir(join(s.repo, "Pods"));
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
  await writeFile(join(s.repo, "Probe.podspec"), 's.name = "Probe"\ns.source_files = [\n  "*.swift",\n]\n');
  await s.script("pod", `
if (fs.existsSync(path.join(root, 'build-active'))) process.exit(42);
const sources = fs.readdirSync(process.cwd()).filter(name => name.endsWith('.swift')).sort();
fs.appendFileSync(path.join(root, 'pod-installs'), JSON.stringify(sources) + '\\n');`);
  s.git("add", "-A");
  s.git("commit", "-qm", "pod fixture");
  await s.flag("hold-build");
  const first = s.cli();
  let second;
  try {
    await present(join(s.root, "build.pid"));
    await writeFile(join(s.repo, "New.swift"), "// new committed source\n");
    s.git("add", "New.swift");
    s.git("commit", "-qm", "add pod source");
    assert.equal(s.git("status", "--porcelain").toString(), "");
    await rm(join(s.root, "hold-build"));
    second = s.call({ action: "build", scheme: "Other" });
    for (let i = 0; i < 100 && !s.status()?.includes("waiting for this workspace's Pods"); i++) await delay(20);
    assert.match(s.status() ?? "", /waiting for this workspace's Pods/);
    assert.equal((await present(join(s.root, "pod-installs"))).trim(), '["Source.swift"]');
  } finally {
    await s.flag("release-build");
  }
  const cliBuild = await first;
  assert.equal(cliBuild.code, 0, cliBuild.stderr);
  assert.match(cliBuild.stderr, /pod install \(no recorded Pods installation\)[\s\S]*verifying the Pods installation[\s\S]*building Probe[\s\S]*installing on Fixture/);
  assert.doesNotMatch(cliBuild.stdout, /xcodebug \[\d+s\]/);
  const agentBuild = await second;
  assert.equal(agentBuild.isError, false, agentBuild.content[0].text);
  const third = await s.cli();
  assert.equal(third.code, 0, third.stderr);
  assert.doesNotMatch(third.stderr, /pod install/);
  const installs = (await present(join(s.root, "pod-installs"))).trim().split("\n").map(JSON.parse);
  assert.deepEqual(installs, [["Source.swift"], ["New.swift", "Source.swift"]]);
});

test("a surviving Xcode build keeps Pods locked after its CLI is killed", { timeout: 20_000 }, async t => {
  const s = await fixture(t);
  await mkdir(join(s.repo, "Pods"));
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
  await s.script("pod", "process.exit(0);");
  await s.flag("hold-build");
  const { child, done } = s.startCli();
  let next;
  try {
    const pid = Number(await present(join(s.root, "build.pid")));
    assert.equal(child.kill("SIGKILL"), true);
    assert.equal((await done).code, null);
    process.kill(pid, 0);
    await rm(join(s.root, "hold-build"));
    next = s.call({ action: "build", scheme: "Other" });
    for (let i = 0; i < 100 && !s.status()?.includes("waiting for this workspace's Pods"); i++) await delay(20);
    assert.match(s.status() ?? "", /waiting for this workspace's Pods/);
    assert.equal((await present(join(s.root, "settings-entries.jsonl"))).trim().split("\n").length, 1);
  } finally {
    await s.flag("release-build");
  }
  const result = await next;
  assert.equal(result.isError, false, result.content[0].text);
});

test("Pods builds wait for a live legacy owner and do not pass the file lock to background jobs", { timeout: 15_000 }, async t => {
  const s = await fixture(t);
  await mkdir(join(s.repo, "Pods"));
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await writeFile(join(s.repo, file), "synced\n");
  await s.script("pod", `
const { spawn } = require('node:child_process');
let fd = 'ignore';
try { if (fs.fstatSync(3).isFile()) fd = 3; } catch {}
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
fs.writeFileSync(path.join(root, 'pod-background.pid'), String(child.pid));
child.unref();`);
  const key = createHash("sha256").update(await realpath(s.repo)).digest("hex");
  const state = join(homedir(), ".xcodebug", "pods", key);
  const legacy = join(state, "lock");
  await mkdir(legacy, { recursive: true, mode: 0o700 });
  const owner = join(legacy, `owner-${randomUUID()}.json`);
  await writeFile(owner, JSON.stringify({ kind: "xcodebug.build-cache-lock", version: 1, pid: process.pid }), { mode: 0o600 });
  const building = s.call({ action: "build" });
  try {
    for (let i = 0; i < 100 && !s.status()?.includes("waiting for this workspace's Pods"); i++) await delay(20);
    assert.match(s.status() ?? "", /waiting for this workspace's Pods/);
    await assert.rejects(access(join(s.root, "pod-background.pid")), { code: "ENOENT" });
  } finally {
    await rm(owner);
  }
  const result = await building;
  assert.equal(result.isError, false, result.content[0].text);
  const pid = Number(await present(join(s.root, "pod-background.pid")));
  try {
    process.kill(pid, 0);
    const status = await s.call({ action: "buildStatus" });
    assert.equal(status.details.buildState, "reusable");
    process.kill(pid, 0);
  } finally {
    process.kill(pid, "SIGKILL");
    await rm(state, { recursive: true, force: true });
  }
});

test("different build targets can complete while another target's cache is held", async t => {
  const s = await fixture(t);
  const RealDate = Date;
  t.mock.method(globalThis, "Date", class extends RealDate {
    constructor(value) { super(value ?? "2026-12-03T13:00:00.000Z"); }
  });
  await s.flag("hold-build");
  const held = s.build("BUILD_A");
  await present(join(s.root, "build.pid"));
  await rm(join(s.root, "hold-build"));
  let other;
  try {
    other = await s.build("BUILD_B", AbortSignal.timeout(10_000));
    assert.equal(other.ok, true, other.summary);
  } finally {
    await s.flag("release-build");
  }
  const first = await held;
  assert.equal(first.ok, true, first.summary);
  assert.notEqual(first.appPath, other.appPath);
  assert.notEqual(first.logFile, other.logFile);
  assert.match(await readFile(first.logFile, "utf8"), /compiled BUILD_A/);
  assert.match(await readFile(other.logFile, "utf8"), /compiled BUILD_B/);
  assert.equal(await readFile(join(first.appPath, "Probe"), "utf8"), "BUILD_A");
  assert.equal(await readFile(join(other.appPath, "Probe"), "utf8"), "BUILD_B");
  const builds = (await readFile(join(s.root, "build-products.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const paths = builds.map(({ args }) => args[args.indexOf("-derivedDataPath") + 1]);
  assert.notEqual(paths[0], paths[1]);
  for (const [i, { args }] of builds.entries()) {
    assert.ok(args.includes(`OBJROOT=${join(paths[i], "Build", "Intermediates.noindex")}`));
  }
});

test("contenders recovering one dead owner enter the cache one at a time", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-stale-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = join(root, "lock");
  await mkdir(lock, { mode: 0o700 });
  await writeFile(join(lock, "owner-00000000-0000-0000-0000-000000000000.json"),
    JSON.stringify({ kind: "xcodebug.build-cache-lock", version: 1, pid: 2_147_483_647 }), { mode: 0o600 });
  let active = 0;
  let completed = 0;
  await Promise.all(Array.from({ length: 3 }, () => withBuildCache(root, AbortSignal.timeout(5_000), async () => {
    assert.equal(++active, 1);
    await delay(30);
    active--;
    completed++;
  })));
  assert.equal(completed, 3);
});

test("CLI product lookup cannot pick a replacement written to the shared output", async t => {
  const s = await fixture(t);
  await s.flag("hold-settings");
  const running = s.cli();
  await present(join(s.root, "settings-waiting"));
  await writeFile(join(s.shared, "Probe"), "EXTERNAL_BUILD_B");
  await s.flag("release-settings");
  const result = await running;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(join(s.root, "installed-marker"), "utf8"), "BUILD_A");
  const installedPath = await readFile(join(s.root, "install-path"), "utf8");
  assert.notEqual(installedPath, s.shared);
  assert.ok(result.stdout.includes(installedPath));
});

test("CLI maintenance stays with the installed App when the agent alias changes during install", async t => {
  const s = await fixture(t);
  const alias = join(s.root, "agent"), original = join(s.root, "original"), other = join(s.root, "other");
  const expired = base => join(base, "logs", "xcodebug", "build-old.log");
  for (const base of [original, other]) {
    await mkdir(join(base, "logs", "xcodebug"), { recursive: true, mode: 0o700 });
    await writeFile(expired(base), "old build");
    await utimes(expired(base), 1, 1);
  }
  await symlink(original, alias);
  await s.flag("hold-install");
  const running = s.cli();
  try {
    await present(join(s.root, "install-path"));
    await rm(alias);
    await symlink(other, alias);
  } finally { await s.flag("release-install"); }
  const result = await running;
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(access(expired(original)), { code: "ENOENT" });
  assert.equal(await readFile(expired(other), "utf8"), "old build");
});

test("Agent installation reads the retained product and history records that product", async t => {
  const s = await fixture(t);
  await s.flag("hold-install");
  const launching = s.call({ action: "launch" });
  const installedPath = await present(join(s.root, "install-path"));
  const product = JSON.parse((await readFile(join(s.root, "build-products.jsonl"), "utf8")).trim());
  assert.notEqual(product.app, installedPath);
  await mkdir(product.app, { recursive: true });
  await writeFile(join(product.app, "Probe"), "EXTERNAL_BUILD_B");
  await s.flag("release-install");
  const result = await launching;
  assert.ok(!result.isError, result.content[0].text);
  assert.equal(await readFile(join(s.root, "installed-marker"), "utf8"), "BUILD_A");
  const id = result.details.capture.id;
  const history = await s.call({ action: "history", captureId: id });
  assert.equal(history.details.runs[0].build.appPath, installedPath);
  assert.equal(history.details.runs[0].build.product, await directorySignature(installedPath));
  await s.call({ action: "stop", captureId: id, keepApp: true });
  assert.equal((await s.call({ action: "status" })).details.summary.running, 0);
});

test("a settings response outside the isolated output fails without leaving products", async t => {
  const s = await fixture(t);
  await s.flag("settings-outside");
  const result = await s.build();
  assert.equal(result.ok, false);
  assert.equal(result.appPath, undefined);
  assert.match(result.summary, /isolated|outside|owned/i);
  assert.deepEqual(await s.snapshots(), []);
});

test("settings aliases cannot bypass the isolated products directory", async t => {
  const s = await fixture(t);
  for (const key of ["CONFIGURATION_BUILD_DIR", "BUILT_PRODUCTS_DIR"]) {
    await writeFile(join(s.root, "settings-extra.json"), JSON.stringify({ [key]: s.shared }));
    const result = await s.build();
    assert.equal(result.ok, false);
    assert.equal(result.appPath, undefined);
    await assert.rejects(access(join(s.root, "build-products.jsonl")), { code: "ENOENT" });
    assert.deepEqual(await s.snapshots(), []);
  }
});

test("an equivalent OBJROOT alias works on the first build before intermediates exist", async t => {
  const s = await fixture(t);
  const cache = join(s.root, "cache");
  const alias = join(s.root, "cache-alias");
  await mkdir(cache);
  await symlink(cache, alias);
  await s.flag("hold-settings");
  const building = s.build();
  try {
    const query = JSON.parse((await present(join(s.root, "settings-entries.jsonl"))).trim());
    const objectRoot = query.args.find(arg => arg.startsWith("OBJROOT=")).slice("OBJROOT=".length);
    await writeFile(join(s.root, "settings-extra.json"), JSON.stringify({ OBJROOT: join(alias, relative(cache, objectRoot)) }));
  } finally {
    await s.flag("release-settings");
  }
  const result = await building;
  assert.equal(result.ok, true, result.summary);
});

test("retained apps preserve internal bundle links and reject links that cannot survive isolation", async t => {
  const s = await fixture(t);
  await writeFile(join(s.root, "bundle-link"), "internal");
  const safe = await s.build();
  assert.equal(safe.ok, true, safe.summary);
  assert.equal(await readlink(join(safe.appPath, "Alias")), "Probe");
  assert.equal(await readFile(join(safe.appPath, "Alias"), "utf8"), "BUILD_A");
  const retained = await s.snapshots();
  for (const kind of ["external", "absolute"]) {
    await writeFile(join(s.root, "bundle-link"), kind);
    const result = await s.build();
    assert.equal(result.ok, false);
    assert.equal(result.appPath, undefined);
    assert.match(result.summary, /symbolic|symlink|outside|absolute|escape/i);
    assert.deepEqual(await s.snapshots(), retained);
  }
});

test("failed and cancelled builds remove their partial saved-app directories", async t => {
  const s = await fixture(t);
  await s.flag("fail-build");
  assert.equal((await s.build()).ok, false);
  assert.deepEqual(await s.snapshots(), []);
  await rm(join(s.root, "fail-build"));
  await s.flag("hold-build");
  const cancellation = new AbortController();
  const running = s.build("BUILD_A", cancellation.signal);
  const pid = Number(await present(join(s.root, "build.pid")));
  cancellation.abort();
  await running.then(result => assert.equal(result.ok, false), () => assert.ok(cancellation.signal.aborted));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(await s.snapshots(), []);
});

test("a failed build keeps its failure and ownership marker when saved-product cleanup is blocked", async t => {
  const s = await fixture(t);
  await s.flag("fail-build");
  await s.flag("readonly-snapshot");
  const result = await s.build();
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 65);
  assert.match(result.summary, /^build failed/);
  assert.match(result.summary, /cleanup/i);
  assert.match(await readFile(result.logFile, "utf8"), /xcodebuild/);
  const snapshots = await s.snapshots();
  assert.equal(snapshots.length, 1);
  const retained = join(s.logs, snapshots[0]);
  assert.equal(JSON.parse(await readFile(join(retained, "owner.json"), "utf8")).kind, "xcodebug.build-products");
  assert.equal(await readFile(join(retained, "left-behind"), "utf8"), "read-only output");
});
