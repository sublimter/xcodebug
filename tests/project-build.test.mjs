import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import xcodebug from "../index.ts";
import { mockPlatform } from "./platform-host.mjs";

const device = { identifier: "fixture-device", properties: {
  hardware: { udid: "fixture-udid", reality: "physical" },
  connection: { state: "connected", transportType: "wired" }, state: { name: "Fixture" },
} };

async function session(t) {
  mockPlatform(t, "darwin");
  const root = await realpath(await mkdtemp(join(tmpdir(), "xcodebug-project-actions-")));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const out = join(root, "products");
  for (const dir of [repo, bin, join(out, "Host.app")]) await mkdir(dir, { recursive: true });
  const write = async (path, text) => {
    const file = join(repo, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  const cli = (name, body) => writeFile(join(bin, name), `#!/usr/bin/env node\nconst fs = require('node:fs');\n` +
    `const args = process.argv.slice(2); const root = ${JSON.stringify(root)};\n` +
    `fs.appendFileSync(root + '/calls', JSON.stringify({name: ${JSON.stringify(name)}, args, cwd: process.cwd()}) + '\\n');\n` + body,
  { mode: 0o755 });
  await cli("xcrun", `if (args.includes('devices')) console.log(${JSON.stringify(JSON.stringify({ result: { devices: [device] } }))});
else if (args.includes('launch')) setInterval(() => {}, 60000);
else if (args.includes('processes')) console.log('{"result":{"runningProcesses":[]}}');`);
  const settings = [{ target: "Host", buildSettings: {
    PRODUCT_TYPE: "com.apple.product-type.application", PLATFORM_NAME: "iphoneos", WRAPPER_NAME: "Host.app",
    TARGET_BUILD_DIR: out, PRODUCT_BUNDLE_IDENTIFIER: "test.host", EXECUTABLE_NAME: "Host",
  } }];
  const setSettings = (rows) => writeFile(join(root, "settings.json"), JSON.stringify(rows));
  await setSettings(settings);
  await cli("xcodebuild", `const path = require('node:path');
const configuration = args[args.indexOf('-configuration') + 1] ?? 'Debug';
const output = args.findLast(arg => arg.startsWith('BUILD_DIR='))?.slice('BUILD_DIR='.length);
const objects = args.find(arg => arg.startsWith('OBJROOT='))?.slice('OBJROOT='.length);
const productDirectory = output && path.join(output, configuration + '-iphoneos');
const rows = JSON.parse(fs.readFileSync(root + '/settings.json', 'utf8')).map(row => ({
  ...row, buildSettings: { OBJROOT: objects, ...row.buildSettings, ...(productDirectory ? { TARGET_BUILD_DIR: productDirectory } : {}) },
}));
if (args.includes('-list')) console.log('{"project":{"schemes":["Host"]}}');
else if (args.includes('-showBuildSettings')) console.log(JSON.stringify(rows));
else if (args.includes('-version')) console.log('Xcode fixture');
else if (args.includes('build')) {
  for (const { buildSettings } of rows) {
    const wrapper = buildSettings.WRAPPER_NAME;
    if (wrapper && path.basename(wrapper) === wrapper) fs.mkdirSync(path.join(buildSettings.TARGET_BUILD_DIR, wrapper), { recursive: true });
  }
  console.log('** BUILD SUCCEEDED **');
} else process.exit(2);`);
  await cli("idevicesyslog", `if (args.includes('--version')) console.log('fixture');`);
  await cli("pod", "process.exit(1);");
  execFileSync("git", ["init", "-q", repo]);
  await write("Client/Sources/Feature.swift", "// fixture\n");
  const cwd = join(repo, "Client/Sources");
  const previous = process.env.PATH;
  await symlink(process.execPath, join(bin, "node"));
  await symlink(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), join(bin, "git"));
  process.env.PATH = bin;
  let tool;
  const hooks = new Map();
  xcodebug({ cwd: repo, registerTool(value) { tool = value; }, registerCommand() {}, sendMessage() {},
    on(name, handler) { hooks.set(name, handler); } });
  const invoke = (action, options = {}, at = cwd) => tool.execute("fixture", { action, push: "off", dualChannel: false, ...options },
    undefined, undefined, { cwd: at, agentDir: join(root, "agent"), hasUI: false, ui: { setStatus() {}, setWidget() {} } });
  const ok = async (...args) => {
    const reply = await invoke(...args);
    assert.ok(!reply.isError, reply.content[0].text);
    return reply;
  };
  const calls = async () => (await readFile(join(root, "calls"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
  t.after(async () => {
    try { await invoke("stop"); await hooks.get("session_shutdown")(); }
    finally { process.env.PATH = previous; await rm(root, { recursive: true, force: true }); }
  });
  return { root, repo, cwd, write, cli, invoke, ok, calls, settings, setSettings };
}

test("build resolves the installable iOS app among a scheme's frameworks, extensions, watch and simulator products", async t => {
  const s = await session(t);
  const host = s.settings[0].buildSettings;
  const row = (target, WRAPPER_NAME, overrides) => ({ target, buildSettings: { ...host, WRAPPER_NAME, ...overrides } });
  const others = [
    row("Kit", "Kit.framework", { PRODUCT_TYPE: "com.apple.product-type.framework" }),
    row("Widget", "Widget.appex", { PRODUCT_TYPE: "com.apple.product-type.app-extension" }),
    row("Watch", "Watch.app", { PLATFORM_NAME: "watchos" }),
    row("Simulator", "Simulator.app", { PLATFORM_NAME: "iphonesimulator", SUPPORTED_PLATFORMS: "iphoneos iphonesimulator" }),
    row("Clip", "Clip.app", { PRODUCT_TYPE: "com.apple.product-type.application.on-demand-install-capable" }),
  ];
  const options = { project: "Fixture.xcodeproj", scheme: "Suite", force: true };
  await s.setSettings([...others, ...s.settings]);
  const built = await s.ok("build", options);
  assert.equal(built.details.appPath.split("/").at(-1), "Host.app");
  assert.notEqual(built.details.appPath, join(s.root, "products/Host.app"));
  assert.match(await readFile(built.details.logFile, "utf8"), /build timeout budget: none \(one-hour reminder\)/);
  const shared = join(s.root, "shared-intermediates");
  for (const [rows, error] of [
    [others, /no installable iOS app/i],
    [[...s.settings, row("Other", "Other.app", {})], /several.*(Host.*Other|Other.*Host)/is],
    [[row("Host", "Host.app", { OBJROOT: shared })], /OBJROOT for Host.*isolated intermediates/],
    [[...s.settings, row("Kit", "Kit.framework", { OBJROOT: shared })], /OBJROOT for Kit.*isolated intermediates/],
    [[row("Host", "Host.app", { OBJROOT: null })], /Missing OBJROOT.*Host/],
  ]) {
    await s.setSettings(rows);
    const result = await s.invoke("build", { ...options, timeoutSeconds: 60 });
    assert.equal(result.isError, true);
    assert.equal(result.details.phase, "build");
    assert.match(result.content[0].text, error);
    assert.equal(result.details.appPath, undefined);
    assert.match(await readFile(result.details.logFile, "utf8"), /-showBuildSettings/);
    assert.match(await readFile(result.details.logFile, "utf8"), error);
  }
  assert.equal((await s.calls()).filter(call => call.name === "xcodebuild" && call.args.includes("build")).length, 1,
    "invalid settings do not start another build");
});

test("autocreated scheme probes, builds and changes use the same ordered build arguments and working directory", async t => {
  const s = await session(t);
  await s.write("Client/Host.xcodeproj/project.pbxproj", "{}");
  const flags = ["-xcconfig", "Overrides.xcconfig", "FIRST=one two", "SECOND=1"];
  await s.write("Client/.xcodebug.json", JSON.stringify({ xcodebuildArgs: flags }));
  const first = await s.ok("build");
  assert.equal(first.details.appPath.split("/").at(-1), "Host.app");
  assert.notEqual(first.details.appPath, join(s.root, "products/Host.app"));
  assert.equal(first.details.target.scheme, "Host");
  assert.equal(first.details.target.deviceId, device.identifier);
  assert.equal(first.details.target.device, "Fixture");
  const calls = (await s.calls()).filter(call => call.name === "xcodebuild");
  assert.ok(calls.some(call => call.args.includes("-list")));
  assert.equal(calls.filter(call => call.args.includes("-showBuildSettings")).length, 2);
  for (const call of calls) {
    assert.equal(call.cwd, s.cwd);
    assert.deepEqual(call.args.slice(call.args.indexOf("-xcconfig"), call.args.indexOf("-xcconfig") + flags.length), flags);
  }
  const preview = async (options, at) => (await s.ok("changes", options, at)).content[0].text;
  assert.match(await preview({ extraArgs: flags }), /rebuild needed: no/);
  assert.match(await preview({ xcodebuildArgs: flags.toReversed() }), /rebuild needed: yes/);
  assert.match(await preview({ xcodebuildArgs: [] }), /rebuild needed: yes/);
  assert.match(await preview({}, join(s.repo, "Client")), /rebuild needed: yes/);
  assert.equal((await s.ok("build", { xcodebuildArgs: flags })).details.skipped, true);
});

test("build uses the invocation's nearest config and an explicit project replaces its workspace", async t => {
  const s = await session(t);
  await s.write(".xcodebug.json", JSON.stringify({ scheme: "WrongRoot" }));
  await s.write("Client/.xcodebug.json", JSON.stringify({ workspace: "Suite.xcworkspace", scheme: "Host",
    configuration: "Release", derivedDataPath: "build/cache", xcodebuildArgs: ["SETTING=two words"] }));
  await s.write("Client/Suite.xcworkspace/contents.xcworkspacedata", "<Workspace/>");
  await s.write("Other.xcodeproj/project.pbxproj", "{}");
  await s.ok("build", { project: "../../Other.xcodeproj" });
  const xcode = (await s.calls()).filter(call => call.name === "xcodebuild");
  assert.equal(xcode.length, 2);
  for (const { cwd, args } of xcode) {
    assert.equal(cwd, s.cwd);
    assert.deepEqual(args.slice(0, 7), ["-project", join(s.repo, "Other.xcodeproj"), "-scheme", "Host",
      "-configuration", "Release", "-derivedDataPath"]);
    assert.equal(args[7].slice(0, args[7].lastIndexOf("/")), join(s.repo, "Client/build/cache"));
    assert.equal(args[8], "SETTING=two words");
  }
});

test("build rejects DerivedData overrides in extra arguments before running Xcode", async t => {
  const s = await session(t);
  for (const xcodebuildArgs of [["-derivedDataPath", s.root], [`-derivedDataPath=${s.root}`]]) {
    const result = await s.invoke("build", { project: "Probe.xcodeproj", xcodebuildArgs });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Use derivedDataPath instead/);
  }
  const calls = await s.calls().catch(error => { if (error.code === "ENOENT") return []; throw error; });
  assert.equal(calls.some(call => call.name === "xcodebuild"), false);
});

test("profiles select their own project and build status detects an overwritten product", async t => {
  const s = await session(t);
  await s.write("Client/.xcodebug.json", JSON.stringify({ workspace: "Suite.xcworkspace", scheme: "Default",
    xcodebuildArgs: ["OLD=1"], profiles: { qa: { project: "Probe.xcodeproj", scheme: "QA", configuration: "Release",
      extraArgs: ["NEW=1"] } } }));
  const options = { profile: "qa", scheme: "Explicit" };
  const missing = await s.ok("buildStatus", options);
  assert.equal(missing.details.buildState, "missing");
  assert.equal(missing.details.target.project, join(s.repo, "Client/Probe.xcodeproj"));
  assert.equal(missing.details.target.scheme, "Explicit");
  assert.equal(missing.details.target.configuration, "Release");
  assert.ok((await s.calls()).every(call => call.name === "xcrun"), "status did not build or install pods");
  const built = await s.ok("build", options);
  const reusable = await s.ok("buildStatus", options);
  assert.equal(reusable.details.buildState, "reusable");
  assert.equal(reusable.details.logFile, built.details.logFile);
  assert.equal(reusable.details.target.appPath, built.details.appPath);
  await writeFile(join(built.details.appPath, "Marker"), "external build wrote the product");
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "stale");
  const commands = (await s.calls()).filter(call => call.name === "xcodebuild");
  assert.equal(commands.length, 2, "only the explicit build and its settings query invoked Xcode");
  for (const call of commands) assert.ok(call.args.includes("NEW=1") && !call.args.includes("OLD=1"));
  const unknown = await s.invoke("buildStatus", { profile: "missing" });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.details.phase, "project");
  assert.match(unknown.content[0].text, /unknown profile/);
});

test("SwiftPM manifests, external package contents and ignored pins govern build reuse", {
  skip: process.platform !== "darwin",
}, async t => {
  const s = await session(t);
  const lock = "Client/Suite.xcworkspace/xcshareddata/swiftpm/Package.resolved";
  const projectPackage = "../External Kit";
  const workspacePackage = "Client/Libraries/Workspace & Kit";
  const transitivePackage = "../Local Tokens";
  const resource = `${projectPackage}/Sources/Kit/Resources/build/palette.txt`;
  const linkedSource = "../SharedSources/Linked.swift";
  await s.write(".gitignore", `/${lock}\n/Client/Libraries/\n`);
  await s.write("Client/Suite.xcworkspace/contents.xcworkspacedata", `<Workspace>
    <Group location="group:Apps"><FileRef location="group:Host.xcodeproj" /></Group>
    <Group location="group:Libraries"><FileRef location="group:Workspace &amp; Kit" /></Group>
  </Workspace>`);
  await s.write("Client/Apps/Host.xcodeproj/project.pbxproj", `{
    rootObject = Root;
    objects = {
      Root = { isa = PBXProject; packageReferences = (Kit); };
      Kit = { isa = XCLocalSwiftPackageReference; relativePath = "../../../External Kit"; };
    };
  }`);
  const manifest = (name, declarations = "") => `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "${name}"${declarations})
`;
  await s.write(`${projectPackage}/Package.swift`, manifest("Kit", `,
    dependencies: [.package(path: "../Local Tokens")],
    targets: [.target(name: "Kit", resources: [.copy("Resources/build")])]`));
  await s.write(`${workspacePackage}/Package.swift`, manifest("WorkspaceKit"));
  await s.write(`${transitivePackage}/Package.swift`, manifest("LocalTokens"));
  await s.write(`${projectPackage}/Sources/Kit/Kit.swift`, "// original\n");
  await s.write(`${workspacePackage}/Sources/Kit.swift`, "// original\n");
  await s.write(`${transitivePackage}/Sources/LocalTokens/Color.swift`, "// original\n");
  await s.write(resource, "original resource\n");
  await s.write(linkedSource, "// original linked source\n");
  await symlink(join(s.repo, linkedSource), join(s.repo, projectPackage, "Sources/Kit/Linked.swift"));
  await symlink(join(s.repo, projectPackage), join(s.repo, projectPackage, "Cycle"));
  await s.write(lock, '{"version":3,"pins":[]}');
  const options = { workspace: "../Suite.xcworkspace", scheme: "Host" };
  const status = async () => (await s.ok("buildStatus", options)).details;
  for (const path of [resource, linkedSource, `${transitivePackage}/Sources/LocalTokens/Color.swift`,
    `${workspacePackage}/Sources/Kit.swift`, lock]) {
    await s.ok("build", options);
    assert.equal((await status()).buildState, "reusable");
    await s.write(path, path === lock ? '{"version":3,"pins":[],"originHash":"changed"}' : "changed input\n");
    const changed = await status();
    assert.equal(changed.buildState, "stale", path);
    assert.equal(changed.podInstallNeeded, false, path);
  }
  await s.ok("build", options);
  await s.write(`${transitivePackage}/Package.swift`, "invalid manifest\n");
  assert.equal((await status()).buildState, "stale");
  const uncacheable = await s.ok("build", options);
  assert.match(uncacheable.content[0].text, /build was not cached.*Cannot read Swift package manifest/);
  assert.equal((await status()).buildState, "missing");
  assert.ok((await s.calls()).every(call => call.name !== "pod"));
});
