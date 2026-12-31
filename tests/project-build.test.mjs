import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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
const changePodfile = root + '/change-rn-podfile-on';
if (fs.existsSync(changePodfile) && args.includes(fs.readFileSync(changePodfile, 'utf8'))) {
  fs.unlinkSync(changePodfile);
  fs.appendFileSync(root + '/repo/Client/Podfile', "\\npod 'NativeKit'\\n");
}
if (args.includes('-version')) { console.log('Xcode fixture'); process.exit(0); }
if (fs.existsSync(root + '/require-pods') && !fs.existsSync(root + '/repo/Client/Pods/Pods.xcodeproj/project.pbxproj')) process.exit(42);
const configuration = args[args.indexOf('-configuration') + 1] ?? 'Debug';
const output = args.findLast(arg => arg.startsWith('BUILD_DIR='))?.slice('BUILD_DIR='.length);
const objects = args.find(arg => arg.startsWith('OBJROOT='))?.slice('OBJROOT='.length);
const productDirectory = output && path.join(output, configuration + '-iphoneos');
const rows = JSON.parse(fs.readFileSync(root + '/settings.json', 'utf8')).map(row => ({
  ...row, buildSettings: { OBJROOT: objects, ...row.buildSettings, ...(productDirectory ? { TARGET_BUILD_DIR: productDirectory } : {}) },
}));
if (args.includes('-list') && fs.existsSync(root + '/edit-during-discovery')) {
  fs.unlinkSync(root + '/edit-during-discovery');
  fs.appendFileSync(root + '/repo/Client/Sources/Feature.swift', '// edited during discovery\\n');
}
if (args.includes('-list') && fs.existsSync(root + '/edit-declaration-during-discovery')) {
  fs.unlinkSync(root + '/edit-declaration-during-discovery');
  fs.appendFileSync(root + '/repo/Client/Podfile.rb', '# edited during discovery\\n');
}
if (args.includes('generic/platform=iOS') && fs.existsSync(root + '/remove-pods-during-discovery')) {
  fs.unlinkSync(root + '/remove-pods-during-discovery');
  fs.rmSync(root + '/repo/Client/Pods/Pods.xcodeproj', { recursive: true });
}
if (args.includes('-list')) console.log('{"project":{"schemes":["Host"]}}');
else if (args.includes('-showBuildSettings')) console.log(JSON.stringify(rows));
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
  await s.write("Client/Sources/Overrides.xcconfig", "FIRST = one two\n");
  await s.write("Client/.xcodebug.json", JSON.stringify({ xcodebuildArgs: flags }));
  const first = await s.ok("build");
  assert.equal(first.details.appPath.split("/").at(-1), "Host.app");
  assert.notEqual(first.details.appPath, join(s.root, "products/Host.app"));
  assert.equal(first.details.target.scheme, "Host");
  assert.equal(first.details.target.deviceId, device.identifier);
  assert.equal(first.details.target.device, "Fixture");
  const calls = (await s.calls()).filter(call => call.name === "xcodebuild" && !call.args.includes("-version"));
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

test("external xcconfig files and their includes invalidate a retained build", async t => {
  const s = await session(t);
  const flags = ["-xcconfig", join(s.root, "Overrides.xcconfig")];
  const options = { project: "../Host.xcodeproj", scheme: "Host", xcodebuildArgs: flags };
  const shared = join(s.root, "Shared.xcconfig");
  await writeFile(flags[1], '#include "Shared.xcconfig"\nSETTING = 1\n');
  await writeFile(shared, "OTHER = 1\n");
  await s.ok("build", options);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");
  await writeFile(shared, "OTHER = 2\n");
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "stale");
  await s.ok("build", options);
  const previous = process.env.XCODE_XCCONFIG_FILE;
  try {
    process.env.XCODE_XCCONFIG_FILE = shared;
    assert.equal((await s.ok("buildStatus", options)).details.buildState, "stale");
  } finally {
    if (previous === undefined) delete process.env.XCODE_XCCONFIG_FILE;
    else process.env.XCODE_XCCONFIG_FILE = previous;
  }
  await writeFile(flags[1], '#include? "Missing.xcconfig"\nSETTING = 1\n');
  assert.match((await s.ok("build", options)).content[0].text, /build was not cached.*Missing\.xcconfig/);
});

async function configurePodsWorkspace(s) {
  await s.write("Client/Host.xcodeproj/project.pbxproj", "{}");
  await s.write("Client/Podfile", "fixture\n");
  await s.write("Client/Podfile.lock", "synced\n");
  await writeFile(join(s.root, "require-pods"), "");
  await s.write("Client/Host.xcworkspace/contents.xcworkspacedata",
    '<Workspace><FileRef location="group:Host.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/></Workspace>');
  await s.cli("pod", `fs.mkdirSync('Pods/Pods.xcodeproj', { recursive: true });
fs.writeFileSync('Pods/Pods.xcodeproj/project.pbxproj', '{}');
fs.copyFileSync('Podfile.lock', 'Pods/Manifest.lock');`);
}

async function configureMigratedRNProject(s, name = "Host", extraSettings = {}) {
  const dir = `Client/${name}.xcodeproj`;
  const configPath = "ReactNativeSPM/ReactNativeSPM.xcconfig";
  await s.write(`${dir}/.spm-injected.json`, JSON.stringify({
    rootUuid: "Root", targetUuid: "App", target: name, xcconfig: { fileRefUuid: "RNConfig" },
  }));
  await s.write(`${dir}/project.pbxproj`, JSON.stringify({ rootObject: "Root", objects: {
    Root: { isa: "PBXProject", targets: ["App"], mainGroup: "Main" },
    Main: { isa: "PBXGroup", sourceTree: "<group>", children: ["RNConfig"] },
    App: { isa: "PBXNativeTarget", name, productType: "com.apple.product-type.application", packageProductDependencies: ["React"],
      buildConfigurationList: "AppConfigs" },
    AppConfigs: { isa: "XCConfigurationList", buildConfigurations: ["Debug"] },
    Debug: { isa: "XCBuildConfiguration", baseConfigurationReference: "RNConfig", ...extraSettings },
    RNConfig: { isa: "PBXFileReference", sourceTree: "SOURCE_ROOT", path: configPath },
  } }));
  await s.write(`Client/${configPath}`, "RN_SPM_REACT_SEARCH_PATH = $(SRCROOT)/react\n");
}

const retainedRNPodfile = `
require Pod::Executable.execute_command('node', ['-p',
  'require.resolve(
    "react-native/scripts/react_native_pods.rb",
    {paths: [process.argv[1]]},
  )', __dir__]).strip
platform :ios, min_ios_version_supported
prepare_react_native_project!
linkage = ENV['USE_FRAMEWORKS']
if linkage != nil
  Pod::UI.puts "Configuring Pod with #{linkage}ally linked Frameworks".green
  use_frameworks! :linkage => linkage.to_sym
end
target 'Host' do
  config = use_native_modules!
  use_react_native!(
    :path => config[:reactNativePath],
    :app_path => "#{Pod::Config.instance.installation_root}/.."
  )
  post_install do |installer|
    react_native_post_install(
      installer,
      config[:reactNativePath],
      :mac_catalyst_enabled => false,
    )
  end
end
`;

const migratedProjectTest = { skip: process.platform !== "darwin" };

test("a migrated RN project skips its leftover Podfile in previews and builds without disabling reuse", migratedProjectTest, async t => {
  const s = await session(t);
  await configureMigratedRNProject(s);
  await s.write("Client/Podfile", retainedRNPodfile);
  const options = { project: "../Host.xcodeproj" };
  const skipped = /pod install skipped: Host\.xcodeproj uses React Native SwiftPM/;
  const changes = await s.ok("changes", options);
  assert.match(changes.content[0].text, /pod install needed: no/);
  assert.match(changes.content[0].text, skipped);
  assert.match((await s.ok("build", options)).content[0].text, skipped);
  const cached = await s.ok("buildStatus", options);
  assert.equal(cached.details.buildState, "reusable");
  assert.equal(cached.details.podInstallNeeded, false);
  assert.match(cached.content[0].text, skipped);
  assert.match((await s.ok("build", options)).content[0].text, /build skipped:/);
  assert.ok((await s.calls()).every(call => call.name !== "pod"));

  const explicit = await s.invoke("build", { ...options, installPods: true });
  assert.equal(explicit.isError, true);
  assert.match(explicit.content[0].text, /pod install failed/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});

test("a single-project workspace accepts a flavor scheme that builds the migrated target", migratedProjectTest, async t => {
  const s = await session(t);
  await configureMigratedRNProject(s);
  await s.write("Client/Podfile", retainedRNPodfile);
  await s.write("Client/Host.xcworkspace/contents.xcworkspacedata",
    '<Workspace><FileRef location="group:Host.xcodeproj"/></Workspace>');
  const flavor = "Client/Host.xcworkspace/xcshareddata/xcschemes/QA.xcscheme";
  const rnReference = '<BuildableReference BlueprintIdentifier="App" ReferencedContainer="container:Host.xcodeproj"/>';
  const otherReference = '<BuildableReference BlueprintIdentifier="Other" ReferencedContainer="container:Other.xcodeproj"/>';
  const buildAction = ref => '<BuildAction><PreActions><ExecutionAction><ActionContent><EnvironmentBuildable>' +
    otherReference + '</EnvironmentBuildable></ActionContent></ExecutionAction></PreActions>' +
    `<BuildActionEntries><BuildActionEntry>${ref}</BuildActionEntry></BuildActionEntries></BuildAction>`;
  await s.write(flavor, `<Scheme>${buildAction(rnReference)}</Scheme>`);
  const options = { workspace: "../Host.xcworkspace", scheme: "QA" };
  assert.match((await s.ok("build", options)).content[0].text, /uses React Native SwiftPM/);
  assert.ok((await s.calls()).every(call => call.name !== "pod"));

  await s.write(flavor, `<Scheme><!--${buildAction(rnReference)}-->${buildAction(otherReference)}</Scheme>`);
  const mixed = await s.invoke("build", options);
  assert.equal(mixed.isError, true);
  assert.match(mixed.content[0].text, /pod install failed/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});


test("a relocated RN xcconfig cannot hide a Pods include from automatic installation", migratedProjectTest, async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await configureMigratedRNProject(s);
  await s.write("Client/Podfile", retainedRNPodfile);
  const file = "Client/Host.xcodeproj/project.pbxproj";
  const plist = JSON.parse(await readFile(join(s.repo, file), "utf8"));
  plist.objects.Main.children = ["Overrides"];
  plist.objects.RNConfig.sourceTree = "<group>";
  plist.objects.Overrides = { isa: "PBXGroup", path: "Overrides", sourceTree: "<group>", children: ["RNConfig"] };
  await s.write(file, JSON.stringify(plist));
  await s.write("Client/Overrides/ReactNativeSPM/ReactNativeSPM.xcconfig", '#include "../../Pods/NativeKit.xcconfig"\n');
  const options = { project: "../Host.xcodeproj", scheme: "Host" };
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  assert.doesNotMatch((await s.ok("build", options)).content[0].text, /pod install skipped/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});

for (const [probe, stage] of [["-list", "during scheme discovery"], ["-version", "while verifying the cached app"],
  ["-showBuildSettings", "before compilation"]]) {
  test(`a stale RN migration cannot skip Pods ${stage}`, migratedProjectTest, async t => {
    const s = await session(t);
    await configureMigratedRNProject(s);
    await s.write("Client/Podfile", retainedRNPodfile);
    const options = { project: "../Host.xcodeproj", ...(probe === "-list" ? {} : { scheme: "Host" }) };
    if (probe === "-version") await s.ok("build", options);
    await writeFile(join(s.root, "change-rn-podfile-on"), probe);
    const failed = await s.invoke("build", options);
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /React Native SwiftPM migration inputs changed/);
    assert.ok(failed.content[0].text.includes(stage), failed.content[0].text);
    const calls = await s.calls();
    assert.ok(calls.every(call => call.name !== "pod"));
    assert.equal(calls.filter(call => call.name === "xcodebuild" && call.args.includes("build")).length, probe === "-version" ? 1 : 0);
    assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  });
}

test("an unconfirmed RN Podfile keeps automatic installation and explains the explicit opt-out", migratedProjectTest, async t => {
  const s = await session(t);
  await configureMigratedRNProject(s);
  await s.write("Client/Podfile", retainedRNPodfile.replace("prepare_react_native_project!", "prepare_react_native_project! # unchanged behavior"));
  const options = { project: "../Host.xcodeproj", scheme: "Host" };
  const preview = await s.ok("buildStatus", options);
  assert.equal(preview.details.podInstallNeeded, true);
  assert.match(preview.content[0].text, /Podfile differs from the template.*If this app does not need Pods, pass installPods=false/);
  const failed = await s.invoke("build", options);
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /pod install failed/);
  assert.match(failed.content[0].text, /Podfile differs from the template/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});
test("a migrated RN app cannot suppress missing Pods in its mixed workspace", migratedProjectTest, async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await configureMigratedRNProject(s);
  await s.write("Client/Podfile", retainedRNPodfile);
  await s.write("Client/Host.xcworkspace/contents.xcworkspacedata", '<Workspace>' +
    '<FileRef location="group:Host.xcodeproj"/><FileRef location="group:Pods/Pods.xcodeproj"/>' +
    '<FileRef location="group:LocalKit"/></Workspace>');
  await s.write("Client/LocalKit/Package.swift", '// swift-tools-version: 5.9\nimport PackageDescription\n' +
    'let package = Package(name: "LocalKit", targets: [.target(name: "LocalKit")])\n');
  const packageSource = "Client/LocalKit/Sources/LocalKit/Value.swift";
  await s.write(packageSource, "public let value = 1\n");
  const options = { workspace: "../Host.xcworkspace", scheme: "Host" };
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  const built = await s.ok("build", options);
  assert.doesNotMatch(built.content[0].text, /pod install skipped/);
  const calls = await s.calls();
  const podIndex = calls.findIndex(call => call.name === "pod" && call.args.includes("install"));
  const buildIndex = calls.findIndex(call => call.name === "xcodebuild" && call.args.includes("build"));
  assert.ok(podIndex >= 0 && podIndex < buildIndex);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");
  await s.write(packageSource, "public let value = 2\n");
  const changed = await s.ok("buildStatus", options);
  assert.equal(changed.details.buildState, "stale");
  assert.equal(changed.details.podInstallNeeded, false);
});

test("a sibling RN migration marker and custom Pods configuration cannot skip an app's Pod install", migratedProjectTest, async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await configureMigratedRNProject(s, "Other");
  await s.write("Client/Podfile", retainedRNPodfile);
  const options = { project: "../Host.xcodeproj", scheme: "Host" };
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  await configureMigratedRNProject(s, "Host", { baseConfigurationReference: "CustomConfig" });
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  await configureMigratedRNProject(s, "Host");
  await s.write("Client/Podfile", retainedRNPodfile.replace("  config = ", "  pod 'NativeKit'\n  config = "));
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  assert.doesNotMatch((await s.ok("build", options)).content[0].text, /pod install skipped/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});

test("automatic Pods baselines install changed declarations once while repeated builds and previews leave them alone", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await s.write("Client/Podfile", "require_relative 'Podfile.rb'\npod 'One'\n");
  await s.write("Client/Podfile.rb", "def fixture; 1; end\n");
  await s.write("Elsewhere/Podfile", "pod 'Unrelated'\n");
  await s.cli("pod", `fs.mkdirSync('Pods/Pods.xcodeproj', { recursive: true });
fs.writeFileSync('Pods/Pods.xcodeproj/project.pbxproj', '{}');
fs.writeFileSync('Podfile.lock', fs.readFileSync('Podfile.lock'));
fs.copyFileSync('Podfile.lock', 'Pods/Manifest.lock');
for (const file of ['Podfile', 'Podfile.rb']) fs.utimesSync(file, new Date(), new Date());`);
  const podCalls = async () => (await s.calls()).filter(call => call.name === "pod").length;
  const manifest = join(s.repo, "Client/Pods/Manifest.lock");
  await s.ok("build");
  assert.equal(await podCalls(), 1, "automatic discovery establishes the installation baseline");
  assert.equal((await s.ok("buildStatus")).details.buildState, "reusable");
  await s.ok("build");
  assert.equal(await podCalls(), 1);
  assert.equal((await s.calls()).filter(call => call.name === "xcodebuild" && call.args.includes("build")).length, 1);
  const installed = await readFile(manifest, "utf8");

  await s.write("Elsewhere/Podfile", "pod 'Changed'\n");
  await s.write("Client/Sources/Feature.swift", "// edited app source\n");
  for (const name of ["Podfile", "Podfile.rb"]) {
    await utimes(join(s.repo, "Client", name), new Date(0), new Date(0));
  }
  assert.equal((await s.ok("buildStatus")).details.podInstallNeeded, false);
  assert.match((await s.ok("changes")).content[0].text, /pod install needed: no/);
  await s.ok("build");
  assert.equal(await podCalls(), 1, "unrelated edits and declaration timestamp changes do not reinstall Pods");

  for (const [path, content] of [
    ["Client/Podfile", "require_relative 'Podfile.rb'\npod 'Two'\n"],
    ["Client/Podfile.rb", "def fixture; 2; end\n"],
  ]) {
    const before = await podCalls();
    await s.write(path, content);
    assert.match((await s.ok("changes")).content[0].text, /pod install needed: yes/);
    const preview = await s.ok("buildStatus");
    assert.equal(preview.details.buildState, "stale");
    assert.equal(preview.details.podInstallNeeded, true);
    assert.equal(await podCalls(), before, "both previews preserve the installation and baseline");
    assert.equal(await readFile(manifest, "utf8"), installed);
    await s.ok("build");
    assert.equal(await podCalls(), before + 1);
    assert.equal(await readFile(manifest, "utf8"), installed, "declaration-only changes do not require a different lock");
    assert.equal((await s.ok("buildStatus")).details.buildState, "reusable");
    await s.ok("build");
    assert.equal(await podCalls(), before + 1, "pod install timestamp updates do not self-trigger");
  }
});

test("declarations changed during pod install cannot become a successful baseline", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await s.write("Client/Podfile", "require_relative 'Podfile.rb'\npod 'One'\n");
  await s.write("Client/Podfile.rb", "def fixture; 1; end\n");
  await s.cli("pod", `fs.mkdirSync('Pods/Pods.xcodeproj', { recursive: true });
fs.writeFileSync('Pods/Pods.xcodeproj/project.pbxproj', '{}');
fs.copyFileSync('Podfile.lock', 'Pods/Manifest.lock');
if (fs.existsSync(root + '/edit-declaration-during-install')) {
  fs.unlinkSync(root + '/edit-declaration-during-install');
  fs.writeFileSync('Podfile.rb', 'def fixture; 2; end\\n');
}`);
  await s.ok("build");
  const builds = (await s.calls()).filter(call => call.name === "xcodebuild" && call.args.includes("build")).length;
  await s.write("Client/Podfile", "require_relative 'Podfile.rb'\npod 'Two'\n");
  await writeFile(join(s.root, "edit-declaration-during-install"), "");
  const attempt = await s.invoke("build");
  assert.equal(attempt.isError, true);
  assert.match(attempt.content[0].text, /pod installation inputs changed during pod install/);
  assert.equal((await s.calls()).filter(call => call.name === "xcodebuild" && call.args.includes("build")).length, builds);
  const preview = await s.ok("buildStatus");
  assert.equal(preview.details.buildState, "stale");
  assert.equal(preview.details.podInstallNeeded, true);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 2);
  await s.ok("build");
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 3);
  assert.equal((await s.ok("buildStatus")).details.buildState, "reusable");
});

test("declaration edits during automatic discovery invalidate reuse and unreadable inputs block preparation", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await s.write("Client/Podfile.rb", "# fixture helper\n");
  await s.write(".gitignore", "Client/Podfile.rb\n");
  await s.ok("build");
  await writeFile(join(s.root, "edit-declaration-during-discovery"), "");
  const preview = await s.ok("buildStatus");
  assert.equal(preview.details.buildState, "stale");
  assert.equal(preview.details.podInstallNeeded, true);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
  await s.ok("build");
  assert.equal((await s.ok("buildStatus")).details.buildState, "reusable");
  await writeFile(join(s.root, "edit-declaration-during-discovery"), "");
  const launch = await s.invoke("launch");
  assert.equal(launch.isError, true);
  assert.match(launch.content[0].text, /The Pods installation inputs changed during scheme discovery/);
  assert.ok((await s.calls()).every(call => call.name !== "xcrun" || !call.args.includes("install")));

  const helper = join(s.repo, "Client/Podfile.rb");
  await rm(helper);
  await mkdir(helper);
  const podCalls = (await s.calls()).filter(call => call.name === "pod").length;
  const invalid = await s.invoke("build");
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /Cannot verify the Pods installation inputs:.*EISDIR/);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, podCalls);
});

test("an absolute Pods reference under a workspace alias is repaired only for the selected directory", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const alias = join(s.root, "linked client");
  await symlink(join(s.repo, "Client"), alias);
  const workspace = "Client/Host.xcworkspace/contents.xcworkspacedata";
  const reference = dir => `<Workspace><FileRef location="absolute:${join(dir, "Pods/Pods.xcodeproj")}"/></Workspace>`;
  await s.write(workspace, reference(alias));
  const options = { workspace: join(s.repo, "Client/Host.xcworkspace"), scheme: "Host" };
  await s.ok("build", options);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");

  const project = join(s.repo, "Client/Pods/Pods.xcodeproj");
  await rm(project, { recursive: true });
  const stale = await s.ok("buildStatus", options);
  assert.equal(stale.details.buildState, "stale");
  assert.equal(stale.details.podInstallNeeded, true);
  assert.match((await s.ok("changes", options)).content[0].text, /pod install needed: yes/);
  await s.ok("build", options);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 2);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");

  const other = join(s.root, "other client");
  await mkdir(other);
  await s.write(workspace, reference(other));
  await rm(project, { recursive: true });
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, false);
});

test("automatic scheme discovery runs after generating missing Pods", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const result = await s.ok("build");
  assert.equal(result.details.target.scheme, "Host");
  const calls = (await s.calls()).filter(call => call.name !== "xcrun");
  assert.equal(calls[0].name, "pod");
  assert.ok(calls[1].args.includes("-list"));
  await rm(join(s.repo, "Client/Pods/Pods.xcodeproj"), { recursive: true });
  await s.ok("build");
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 2);
  await writeFile(join(s.root, "remove-pods-during-discovery"), "");
  const preview = await s.ok("buildStatus");
  assert.equal(preview.details.buildState, "stale");
  assert.equal(preview.details.podInstallNeeded, true);
  await s.ok("build");
  await writeFile(join(s.root, "remove-pods-during-discovery"), "");
  const launch = await s.invoke("launch");
  assert.equal(launch.isError, true);
  assert.match(launch.content[0].text, /Missing Pods project.*during scheme discovery/);
  assert.ok((await s.calls()).every(call => call.name !== "xcrun" || !call.args.includes("install")));
});

test("Pods removed during the dependency rescan prevent reuse and device installation", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const config = join(s.root, "Override.xcconfig");
  const options = { xcodebuildArgs: ["-xcconfig", config] };
  await writeFile(config, "SETTING = 1\n");
  await s.ok("build", options);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");

  let readsUntilRemoval = 0;
  const original = fs.promises.readFile;
  const hook = t.mock.method(fs.promises, "readFile", async (path, ...args) => {
    const data = await original(path, ...args);
    if (path === config && readsUntilRemoval > 0 && --readsUntilRemoval === 0) {
      await rm(join(s.repo, "Client/Pods/Pods.xcodeproj"), { recursive: true });
    }
    return data;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  // The second read is the dependency scan following automatic scheme discovery.
  readsUntilRemoval = 2;
  const preview = await s.ok("buildStatus", options);
  assert.equal(preview.details.buildState, "stale");
  assert.equal(preview.details.podInstallNeeded, true);
  await s.ok("build", options);
  readsUntilRemoval = 2;
  const launch = await s.invoke("launch", options);
  assert.equal(launch.isError, true);
  assert.match(launch.content[0].text, /Missing Pods project.*during scheme discovery/);
  assert.ok((await s.calls()).every(call => call.name !== "xcrun" || !call.args.includes("install")));
});

test("a disappearing selected Podfile blocks install without clearing the prior Pods baseline", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await s.write("Podfile", "parent fixture\n");
  const options = { scheme: "Host" };
  await s.ok("build", options);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");

  const podfile = join(s.repo, "Client/Podfile");
  const savedPodfile = join(s.root, "selected-Podfile");
  const original = fs.promises.stat;
  let armed = true;
  const hook = t.mock.method(fs.promises, "stat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (armed && path === podfile) {
      armed = false;
      await fs.promises.rename(podfile, savedPodfile);
    }
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  const podCalls = (await s.calls()).filter(call => call.name === "pod").length;
  const attempt = await s.invoke("build", options);
  assert.equal(attempt.isError, true);
  assert.match(attempt.content[0].text, /Podfile/i);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, podCalls);
  await fs.promises.rename(savedPodfile, podfile);
  const restored = await s.ok("buildStatus", options);
  assert.equal(restored.details.buildState, "reusable");
  assert.equal(restored.details.podInstallNeeded, false);
});

test("both previews report a disappearing Podfile without changing the installation", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const options = { scheme: "Host" };
  await s.ok("build", options);
  const podfile = join(s.repo, "Client/Podfile");
  const saved = join(s.root, "saved-Podfile");
  let armed = false;
  const original = fs.promises.stat;
  const hook = t.mock.method(fs.promises, "stat", async (path, ...args) => {
    const info = await original(path, ...args);
    if (armed && path === podfile) {
      armed = false;
      await fs.promises.rename(podfile, saved);
    }
    return info;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  for (const [action, selection] of [["changes", options], ["buildStatus", options], ["buildStatus", {}]]) {
    armed = true;
    const reply = await s.invoke(action, selection);
    await fs.promises.rename(saved, podfile);
    assert.ok(!reply.isError, reply.content[0].text);
    assert.match(reply.content[0].text, /Podfile unavailable/);
    if (action === "buildStatus") {
      assert.equal(reply.details.buildState, "stale");
      assert.equal(reply.details.podInstallNeeded, false);
    } else {
      assert.match(reply.content[0].text, /rebuild needed: yes/);
      assert.match(reply.content[0].text, /pod install needed: no/);
    }
  }
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 1);
});

test("an identical Manifest.lock replacement during post-install scanning is not saved as that installation", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  await s.cli("pod", `fs.mkdirSync('Pods/Pods.xcodeproj', { recursive: true });
fs.writeFileSync('Pods/Pods.xcodeproj/project.pbxproj', '{}');
fs.copyFileSync('Podfile.lock', 'Pods/Manifest.lock');
fs.writeFileSync(root + '/pod-exited', '');`);
  const manifest = join(s.repo, "Client/Pods/Manifest.lock");
  const podfileLock = join(s.repo, "Client/Podfile.lock");
  const replacement = `${manifest}.replacement`;
  const original = fs.promises.readFile;
  let replaced = false;
  const hook = t.mock.method(fs.promises, "readFile", async (path, ...args) => {
    const data = await original(path, ...args);
    if (!replaced && path === podfileLock && fs.existsSync(join(s.root, "pod-exited"))) {
      replaced = true;
      const content = await original(manifest, "utf8");
      await writeFile(replacement, content);
      await fs.promises.rename(replacement, manifest);
    }
    return data;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  const options = { scheme: "Host" };
  const interrupted = await s.invoke("build", options);
  assert.equal(interrupted.isError, true);
  assert.match(interrupted.content[0].text, /manifest|installation changed/i);
  const preview = await s.ok("buildStatus", options);
  assert.equal(preview.details.podInstallNeeded, true);

  await s.ok("build", options);
  const recovered = await s.ok("buildStatus", options);
  assert.equal(recovered.details.podInstallNeeded, false);
  assert.equal(recovered.details.buildState, "reusable");
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, 2);
});

test("a manifest replaced while inspecting the generated project invalidates install and cached reuse", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const project = join(s.repo, "Client/Pods/Pods.xcodeproj/project.pbxproj");
  const manifest = join(s.repo, "Client/Pods/Manifest.lock");
  let replace = true;
  let armOnApp;
  const originalOpen = fs.promises.open;
  const openHook = t.mock.method(fs.promises, "open", async (path, ...args) => {
    const file = await originalOpen(path, ...args);
    if (replace && path === project) {
      replace = false;
      await fs.promises.copyFile(manifest, `${manifest}.new`);
      await fs.promises.rename(`${manifest}.new`, manifest);
    }
    return file;
  });
  const originalReaddir = fs.promises.readdir;
  const dirHook = t.mock.method(fs.promises, "readdir", async (path, ...args) => {
    const entries = await originalReaddir(path, ...args);
    if (path === armOnApp) {
      armOnApp = undefined;
      replace = true;
    }
    return entries;
  });
  syncBuiltinESMExports();
  t.after(() => { openHook.mock.restore(); dirHook.mock.restore(); syncBuiltinESMExports(); });

  const options = { scheme: "Host" };
  const first = await s.invoke("build", options);
  assert.equal(first.isError, true, first.content[0].text);
  assert.match(first.content[0].text, /Manifest\.lock|Pods installation changed/i);
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
  armOnApp = (await s.ok("build", options)).details.target.appPath;
  const preview = await s.ok("buildStatus", options);
  assert.equal(preview.details.buildState, "stale");
  assert.equal(preview.details.podInstallNeeded, true);
  armOnApp = (await s.ok("build", options)).details.target.appPath;
  const launch = await s.invoke("launch", options);
  assert.ok(launch.isError, launch.content[0].text);
  assert.match(launch.content[0].text, /Manifest\.lock/);
  assert.ok((await s.calls()).every(call => call.name !== "xcrun" || !call.args.includes("install")));
});

test("Pods removed during cached product validation invalidate status and block cached launch", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const options = { scheme: "Host" };
  const first = await s.ok("build", options);
  let cachedApp = first.details.target.appPath;
  const podsProject = join(s.repo, "Client/Pods/Pods.xcodeproj");
  const original = fs.promises.readdir;
  let armed = true;
  const hook = t.mock.method(fs.promises, "readdir", async (path, ...args) => {
    const entries = await original(path, ...args);
    if (armed && path === cachedApp) {
      armed = false;
      await rm(podsProject, { recursive: true });
    }
    return entries;
  });
  syncBuiltinESMExports();
  t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });

  const stale = await s.ok("buildStatus", options);
  assert.equal(stale.details.buildState, "stale");
  assert.equal(stale.details.podInstallNeeded, true);
  const changes = (await s.ok("changes", options)).content[0].text;
  assert.match(changes, /rebuild needed: yes/);
  assert.match(changes, /pod install needed: yes/);

  cachedApp = (await s.ok("build", options)).details.target.appPath;
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "reusable");
  armed = true;
  const managedLaunch = await s.invoke("launch", options);
  assert.equal(managedLaunch.isError, true);
  assert.match(managedLaunch.content[0].text, /Missing Pods project.*verifying the cached app/);
  await s.ok("build", options);
  // This option changes dependency fingerprinting; seed the same mode before testing cached validation.
  const withoutAutomaticInstall = { ...options, installPods: false };
  cachedApp = (await s.ok("build", withoutAutomaticInstall)).details.target.appPath;
  const podCalls = (await s.calls()).filter(call => call.name === "pod").length;
  armed = true;
  const launch = await s.invoke("launch", withoutAutomaticInstall);
  assert.equal(launch.isError, true);
  assert.equal((await s.calls()).filter(call => call.name === "pod").length, podCalls);
  assert.equal((await s.calls()).filter(call => call.name === "xcrun" && call.args.includes("install")).length, 0,
    "neither failed cached verification may install an App");

  await s.ok("build", options);
  const recovered = await s.ok("buildStatus", options);
  assert.equal(recovered.details.buildState, "reusable");
  assert.equal(recovered.details.podInstallNeeded, false);
});

test("a source edit during scheme discovery invalidates cached builds", async t => {
  const s = await session(t);
  await s.write("Client/Host.xcodeproj/project.pbxproj", "{}");
  await s.ok("build");
  assert.equal((await s.ok("buildStatus")).details.buildState, "reusable");
  await writeFile(join(s.root, "edit-during-discovery"), "");
  assert.equal((await s.ok("buildStatus")).details.buildState, "stale");
});

test("an unsupported workspace reference disables reuse without blocking an explicit build", async t => {
  const s = await session(t);
  await s.write("Client/Host.xcworkspace/contents.xcworkspacedata",
    '<Workspace><FileRef location="unsupported:Helper.xcodeproj"/></Workspace>');
  for (const file of ["Podfile", "Podfile.lock", "Pods/Manifest.lock"]) await s.write(`Client/${file}`, "synced\n");
  const options = { scheme: "Host", installPods: false };
  const build = await s.ok("build", options);
  assert.match(build.content[0].text, /build was not cached.*Unsupported workspace reference/);
  assert.equal((await s.ok("buildStatus", options)).details.buildState, "missing");
  assert.ok((await s.calls()).every(call => call.name !== "pod"));
});

test("a missing Pods project is repaired alongside unsupported workspace references", async t => {
  const s = await session(t);
  await configurePodsWorkspace(s);
  const options = { scheme: "Host" };
  await s.ok("build", options);
  const workspace = "Client/Host.xcworkspace/contents.xcworkspacedata";
  const project = join(s.repo, "Client/Pods/Pods.xcodeproj");
  const pods = '<FileRef location="group:Pods/Pods.xcodeproj"/>';
  const helper = '<FileRef location="unsupported:Helper.xcodeproj"/>';
  await rm(project, { recursive: true });
  await s.write(workspace, `<Workspace><Group location="unsupported:Vendor">${pods}</Group></Workspace>`);
  assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, false);

  for (const refs of [helper + pods, pods + helper]) {
    await s.write(workspace, `<Workspace>${refs}</Workspace>`);
    await rm(project, { recursive: true, force: true });
    assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, true);
    const build = await s.ok("build", options);
    assert.match(build.content[0].text, /build was not cached.*Unsupported workspace reference/);
    assert.equal((await s.ok("buildStatus", options)).details.podInstallNeeded, false);
  }
});

test("build uses the invocation's nearest config and an explicit project replaces its workspace", async t => {
  const s = await session(t);
  await s.write(".xcodebug.json", JSON.stringify({ scheme: "WrongRoot" }));
  await s.write("Client/.xcodebug.json", JSON.stringify({ workspace: "Suite.xcworkspace", scheme: "Host",
    configuration: "Release", derivedDataPath: "build/cache", xcodebuildArgs: ["SETTING=two words"] }));
  await s.write("Client/Suite.xcworkspace/contents.xcworkspacedata", "<Workspace/>");
  await s.write("Other.xcodeproj/project.pbxproj", "{}");
  await s.ok("build", { project: "../../Other.xcodeproj" });
  const xcode = (await s.calls()).filter(call => call.name === "xcodebuild" && !call.args.includes("-version"));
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
  const commands = (await s.calls()).filter(call => call.name === "xcodebuild" && !call.args.includes("-version"));
  assert.equal(commands.length, 2, "the previews did not repeat the build or its settings query");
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
