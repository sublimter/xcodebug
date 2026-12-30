import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { BuildDiagnostics, buildForDevice } from "../xcode.ts";

// Recorded from Xcode building a Swift package with two type errors, and again
// with an undefined symbol. Only the multi-kilobyte command lines are shortened.
const COMPILE_ERRORS = [
  "/tmp/xcprobe-buildfail/Sources/Probe/main.swift:1:18: error: cannot convert value of type 'String' to specified type 'Int'",
  "/tmp/xcprobe-buildfail/Sources/Probe/main.swift:2:7: error: cannot find 'undefinedName' in scope",
];
const COMPILE = [
  "SwiftCompile normal arm64 (in target 'Probe-product' from project 'Probe')",
  "    cd /tmp/xcprobe-buildfail/.swiftpm/xcode",
  "    ",
  "",
  COMPILE_ERRORS[0],
  '1 | let count: Int = "not a number"',
  "  |                  `- error: cannot convert value of type 'String' to specified type 'Int'",
  "2 | print(undefinedName)",
  "3 | ",
  "",
  COMPILE_ERRORS[1],
  '1 | let count: Int = "not a number"',
  "2 | print(undefinedName)",
  "  |       `- error: cannot find 'undefinedName' in scope",
  "3 | ",
  "Failed frontend command:",
  "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swift-frontend -frontend -emit-module",
  "SwiftCompile normal arm64 /tmp/xcprobe-buildfail/Sources/Probe/main.swift (in target 'Probe-product' from project 'Probe')",
  "    cd /tmp/xcprobe-buildfail/.swiftpm/xcode",
  "    builtin-SwiftPerFileCompile main.swift",
  "",
  COMPILE_ERRORS[0],
  '1 | let count: Int = "not a number"',
  "  |                  `- error: cannot convert value of type 'String' to specified type 'Int'",
  "2 | print(undefinedName)",
  "3 | ",
  "",
].join("\n");
const LINK = [
  "Ld /tmp/xcprobe-buildfail/dd/Build/Products/Debug/Probe normal (in target 'Probe-product' from project 'Probe')",
  "    cd /tmp/xcprobe-buildfail",
  "    /Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc -Xlinker -reproducible",
  "Undefined symbols for architecture arm64:",
  '  "_probe_missing_function", referenced from:',
  "      _main in main.o",
  "ld: symbol(s) not found for architecture arm64",
  "/tmp/xcprobe-buildfail/Package.swift: Probe-product: clang: error: linker command failed with exit code 1 (use -v to see invocation)",
  "",
  "PruneExplicitPrecompiledModules /tmp/xcprobe-buildfail/dd/Build/Intermediates.noindex/SwiftExplicitPrecompiledModules",
  "",
].join("\n");
const VERDICT = [
  "** BUILD FAILED **",
  "",
  "",
  "The following build commands failed:",
  "\tSwiftCompile normal arm64 (in target 'Probe-product' from project 'Probe')",
  "\tBuilding workspace Probe with scheme Probe",
  "(2 failures)",
  "",
].join("\n");

function diagnose(text, chunk = text.length) {
  const diagnostics = new BuildDiagnostics();
  for (let at = 0; at < text.length; at += chunk) diagnostics.update(text.slice(at, at + chunk));
  return diagnostics.result();
}

function buildFixture(root, body) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
const configuration = args[args.indexOf('-configuration') + 1] ?? 'Debug';
const products = args.findLast(arg => arg.startsWith('BUILD_DIR='))?.slice('BUILD_DIR='.length) ?? root;
const directory = path.join(products, configuration + '-iphoneos');
if (args.includes('-showBuildSettings')) {
  console.log(JSON.stringify([{ target:'Probe', buildSettings:{
    PRODUCT_TYPE:'com.apple.product-type.application', PLATFORM_NAME:'iphoneos',
    TARGET_BUILD_DIR:directory, WRAPPER_NAME:'Probe.app', PRODUCT_BUNDLE_IDENTIFIER:'test.probe',
    OBJROOT:args.find(arg => arg.startsWith('OBJROOT='))?.slice('OBJROOT='.length),
  } }]));
} else {
${body}
}
`;
}

test("a compiler error is reported once, without the source the compiler draws under it", () => {
  assert.deepEqual(diagnose(COMPILE), { lines: COMPILE_ERRORS, omitted: 0 });
});

test("a linker failure keeps the symbols it names, and nothing of the command above it", () => {
  assert.deepEqual(diagnose(LINK).lines, [
    "Undefined symbols for architecture arm64:",
    '  "_probe_missing_function", referenced from:',
    "      _main in main.o",
    "ld: symbol(s) not found for architecture arm64",
    "/tmp/xcprobe-buildfail/Package.swift: Probe-product: clang: error: linker command failed with exit code 1 (use -v to see invocation)",
  ]);
});

test("duplicate-symbol diagnostics keep each symbol and the conflicting object paths", () => {
  const lines = [
    "duplicate symbol '_probe_shared' in:",
    "    /tmp/build/First.o",
    "    /tmp/build/libKit.a(Second.o)",
    "duplicate symbol '_probe_other' in:",
    "    /tmp/build/Third.o",
    "    /tmp/build/libKit.a(Fourth.o)",
    "ld: 2 duplicate symbols for architecture arm64",
    "clang: error: linker command failed with exit code 1 (use -v to see invocation)",
  ];
  const output = [...lines, "", "    /usr/bin/clang unrelated build command", ""].join("\n");
  for (const chunk of [1, 7, output.length]) {
    assert.deepEqual(diagnose(output, chunk), { lines, omitted: 0 });
  }
});

test("duplicate-symbol context respects the symbol and diagnostic limits", () => {
  const output = Array.from({ length: 15 }, (_, i) => [
    `duplicate symbol '_probe_${i}' in:`,
    ...Array.from({ length: 8 }, (_, j) => `    /tmp/build/Object${i}_${j}.o`),
  ].join("\n")).join("\n");
  const result = diagnose(output);
  assert.equal(result.lines.length, 12 * 7, "each kept diagnostic has at most six context lines");
  assert.equal(result.omitted, 3);
  assert.equal(result.lines.at(-1), "    /tmp/build/Object11_5.o");
});

test("warnings, and commands that merely mention an error, are not failures", () => {
  const output = [
    "ld: warning: object file (Pods/libA.a) was built for newer 'iOS' version (18.0) than being linked (15.0)",
    "/tmp/a.swift:3:5: warning: variable 'error' was never used",
    "    /usr/bin/clang -Werror=return-type -DMESSAGE=error: \\ fatal -c a.m",
    "ld: framework 'Missing' not found",
    "",
  ].join("\n");
  assert.deepEqual(diagnose(output).lines, ["ld: framework 'Missing' not found"]);
});

test("output is read the same however it is cut into chunks", () => {
  for (const size of [1, 7, 64]) {
    assert.deepEqual(diagnose(COMPILE + LINK, size), diagnose(COMPILE + LINK));
  }
});

test("past the first dozen, errors are counted instead of listed", () => {
  const output = Array.from({ length: 15 }, (_, i) => `/tmp/a.swift:${i + 1}:1: error: failure ${i + 1}\n`).join("");
  const result = diagnose(output);
  assert.equal(result.lines.length, 12);
  assert.equal(result.lines.at(-1), "/tmp/a.swift:12:1: error: failure 12");
  assert.equal(result.omitted, 3);
});

test("a failed build reports its errors, not the build commands its output ends with", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-build-test-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  // What a real build goes on to print after the error: one command after another.
  const commands = Array.from({ length: 200 }, (_, i) =>
    `CompileC /tmp/Build/Other${i}.o /tmp/Other${i}.m normal arm64 (in target 'Pods' from project 'Pods')\n    cd /tmp/Pods\n    /usr/bin/clang -x objective-c filler ${i}\n\n`).join("");
  await writeFile(join(root, "stdout"), COMPILE + commands);
  await writeFile(join(root, "stderr"), VERDICT);
  await writeFile(join(bin, "xcodebuild"), buildFixture(root, `
process.stdout.write(fs.readFileSync(path.join(root,'stdout')));
process.stderr.write(fs.readFileSync(path.join(root,'stderr')));
process.exitCode = 65;`), { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  });

  const outcome = await buildForDevice(
    { scheme: "Probe", configuration: "Debug", project: join(root, "Probe.xcodeproj") },
    { id: "test-device", udid: "test-udid", name: "Test", state: "connected", physical: true },
    { logDir: join(root, "logs"), cwd: root, timeoutMs: 15_000 },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.exitCode, 65);
  assert.equal(outcome.timedOut, false);
  const lines = outcome.summary.split("\n");
  assert.equal(lines[0], "build failed (exit 65)");
  assert.deepEqual(lines.slice(1, 3), COMPILE_ERRORS);
  assert.ok(lines.includes("** BUILD FAILED **"));
  assert.ok(lines.includes("\tSwiftCompile normal arm64 (in target 'Probe-product' from project 'Probe')"));
  assert.doesNotMatch(outcome.summary, /filler|CompileC/);
  assert.match(await readFile(outcome.logFile, "utf8"), /filler 199/, "the log still holds the whole build");
  assert.equal((await stat(dirname(outcome.logFile))).mode & 0o777, 0o700);
  assert.equal((await stat(outcome.logFile)).mode & 0o777, 0o600);
});

test("a build settings destination failure reports its cause instead of incompatible Mac targets", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-settings-destination-test-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const output = [
    "xcodebuild: error: Could not configure request to show build settings: Unable to find a destination matching the provided destination specifier:",
    "    { platform:iOS, id:test-udid }",
    ...Array.from({ length: 12 }, (_, index) => `    { platform:iOS Simulator, id:sim-${index}, name:Simulator ${index} }`),
    'Destinations incompatible with the "Probe" scheme:',
    "    { platform:macOS, name:My Mac, error:My Mac's macOS platform does not match the app's supported platforms. }",
    "",
  ].join("\n");
  await writeFile(join(bin, "xcodebuild"), `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(output)});\nprocess.exit(64);\n`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  const result = await buildForDevice(
    { scheme: "Probe", configuration: "Debug" },
    { id: "test-device", udid: "test-udid", name: "Test", state: "connected", physical: true },
    { logDir: join(root, "logs"), cwd: root, timeoutMs: 5_000 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 64);
  assert.match(result.summary, /Unable to find a destination matching the provided destination specifier/);
  assert.doesNotMatch(result.summary, /My Mac|Simulator 11/);
  assert.match(await readFile(result.logFile, "utf8"), /My Mac/);
});

test("scheme separators cannot move build logs or permission changes outside the log directory", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-build-log-path-"));
  const bin = join(root, "bin");
  const logs = join(root, "logs");
  const outside = join(root, "outside");
  await mkdir(bin);
  await mkdir(outside);
  await chmod(outside, 0o755);
  await writeFile(join(bin, "xcodebuild"), buildFixture(root, `
fs.writeFileSync(path.join(root,'argv'),args.join('\\n'));
process.exit(65);`), { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });

  const scheme = "../../../outside/Probe\\Name";
  const result = await buildForDevice(
    { scheme, configuration: "Debug" },
    { id: "test-device", name: "Test", state: "connected", physical: true },
    { logDir: logs, cwd: root, timeoutMs: 5_000 },
  );
  assert.equal(result.ok, false);
  assert.equal(dirname(result.logFile), await realpath(logs));
  assert.equal((await stat(outside)).mode & 0o777, 0o755);
  assert.equal((await stat(logs)).mode & 0o777, 0o700);
  assert.equal((await stat(result.logFile)).mode & 0o777, 0o600);
  assert.ok((await readFile(join(root, "argv"), "utf8")).split("\n").includes(scheme));
});

test("a build timeout reports the effective budget instead of treating normal progress as a compiler error", { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-build-timeout-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "xcodebuild"), buildFixture(root, `
console.log('ProcessInfoPlistFile normal build progress');
setTimeout(() => {}, 1000);`), { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  });
  const outcome = await buildForDevice(
    { scheme: "Probe", configuration: "Debug", project: join(root, "Probe.xcodeproj") },
    { id: "test-device", udid: "test-udid", name: "Test", state: "connected", physical: true },
    { logDir: join(root, "logs"), cwd: root, timeoutMs: 50 },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.timedOut, true);
  assert.match(outcome.summary, /build timed out \(budget 0\.05s; elapsed /);
  assert.match(await readFile(outcome.logFile, "utf8"), /build timeout budget: 0\.05s/);
});

test("an explicit one-hour build timeout emits no still-running reminder", { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-build-deadline-"));
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "xcodebuild"), buildFixture(root, `setTimeout(() => {}, 2000);`), { mode: 0o755 });
  process.env.PATH = `${root}:${oldPath}`;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    schedule(callback, ms === 3_600_000 ? 30 : ms, ...args));
  const reminders = [];
  const outcome = await buildForDevice(
    { scheme: "Probe", configuration: "Debug" },
    { id: "test-device", name: "Test", state: "connected", physical: true },
    { logDir: join(root, "logs"), cwd: root, timeoutMs: 3_600_000, onReminder: text => reminders.push(text) },
  );
  assert.equal(outcome.timedOut, true);
  assert.match(outcome.summary, /build timed out \(budget 3600s/);
  assert.deepEqual(reminders, []);
  assert.doesNotMatch(await readFile(outcome.logFile, "utf8"), /reminder|still running/);
});

test("the one-hour reminder lets a default build finish", { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-build-reminder-"));
  const release = join(root, "continue");
  const oldPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, "xcodebuild"), buildFixture(root, `
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(timer);
    fs.mkdirSync(path.join(directory, 'Probe.app'), { recursive: true });
    console.log('compiled after reminder');
  }, 10);
`), { mode: 0o755 });
  process.env.PATH = `${root}:${oldPath}`;
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) =>
    schedule(callback, ms === 3_600_000 ? 25 : ms, ...args));
  const reminders = [];
  const outcome = await buildForDevice(
    { scheme: "Probe", configuration: "Debug", project: join(root, "Probe.xcodeproj") },
    { id: "test-device", udid: "test-udid", name: "Test", state: "connected", physical: true },
    { logDir: join(root, "logs"), cwd: root, timeoutMs: 0, onReminder(text) {
      reminders.push(text);
      void writeFile(release, "");
    } },
  );
  assert.equal(reminders.length, 1);
  assert.match(reminders[0], /one hour.*still running/);
  assert.equal(outcome.ok, true, outcome.summary);
  assert.match(outcome.summary, /one hour/);
  assert.match(await readFile(outcome.logFile, "utf8"), /one hour[\s\S]*compiled after reminder/);
  assert.doesNotMatch(outcome.summary, /still running/);
});
