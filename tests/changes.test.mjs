import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectChanges, directorySignature, runPodInstall } from "../changes.ts";

test("a failed pod install preserves diagnostics in a private log before any build", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-pod-log-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "pod"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"${0%/*}/pod-args\"\nprintf 'pod diagnostic\\n'\nexit 19\n", { mode: 0o755 });
  const previousPath = process.env.PATH;
  const podfileDir = join(root, "project with spaces");
  await mkdir(podfileDir);
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });
  const logs = join(root, "logs");
  const logFile = join(logs, "pod-install.log");
  const result = await runPodInstall(podfileDir, { logFile, timeoutMs: 5_000 });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 19);
  assert.match(await readFile(logFile, "utf8"), /pod diagnostic/);
  assert.deepEqual((await readFile(join(bin, "pod-args"), "utf8")).trim().split("\n"), [
    "install",
    "--no-repo-update",
    `--project-directory=${podfileDir}`,
  ]);
  assert.equal((await stat(logs)).mode & 0o777, 0o700);
  assert.equal((await stat(logFile)).mode & 0o777, 0o600);
});

test("pod install binds the selected Podfile and never falls through to Podfile.rb", { timeout: 30_000 }, async t => {
  let pod;
  try { pod = execFileSync("which", ["pod"], { encoding: "utf8" }).trim(); } catch { return t.skip("CocoaPods is not installed"); }

  const root = await mkdtemp(join(tmpdir(), "xcodebug-selected-podfile-"));
  const dir = join(root, "child project");
  const bin = join(root, "bin");
  await mkdir(dir);
  await mkdir(bin);
  const literal = join(dir, "Podfile");
  const helper = join(dir, "Podfile.rb");
  const selected = join(dir, "selected");
  const fallback = join(dir, "fallback");
  const wrapper = join(bin, "pod");
  const previousPath = process.env.PATH;
  const previousRubyLib = process.env.RUBYLIB;
  const previousRubyOpt = process.env.RUBYOPT;
  const logFile = join(root, "logs", "pod-install.log");
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousRubyLib === undefined) delete process.env.RUBYLIB; else process.env.RUBYLIB = previousRubyLib;
    if (previousRubyOpt === undefined) delete process.env.RUBYOPT; else process.env.RUBYOPT = previousRubyOpt;
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(join(bin, "real"));
  await symlink(pod, join(bin, "real", "pod"));
  await writeFile(wrapper, `#!/bin/sh
if [ -f ./remove-before-pod ]; then /bin/rm ./Podfile || exit 1; fi
exec "${"${0%/*}"}/real/pod" "$@"
`, { mode: 0o755 });
  await writeFile(join(bin, "caller_option.rb"), "XCODEBUG_TEST_CALLER_OPTION = true\n");
  process.env.PATH = `${bin}:${previousPath ?? ""}`;
  process.env.RUBYLIB = [bin, previousRubyLib].filter(Boolean).join(":");
  process.env.RUBYOPT = [previousRubyOpt, "-rcaller_option"].filter(Boolean).join(" ");

  await writeFile(literal, `File.write(File.join(__dir__, 'selected'), File.basename(__FILE__))
require File.join(__dir__, 'Podfile.rb')
raise 'fixture stop before installing'
`);
  await writeFile(helper, `raise 'caller RUBYOPT lost' unless defined?(XCODEBUG_TEST_CALLER_OPTION)
raise 'selection leaked into Podfile hooks' if ENV['RUBYOPT'].to_s.include?('-rxcodebug_podfile')
File.write(File.join(__dir__, 'fallback'), File.basename(__FILE__))
`);
  let result = await runPodInstall(dir, { logFile, timeoutMs: 20_000 });
  assert.equal(result.ok, false);
  assert.equal(await readFile(selected, "utf8"), "Podfile");
  assert.equal(await readFile(fallback, "utf8"), "Podfile.rb");

  await rm(selected);
  await rm(fallback);
  const preferred = join(dir, "CocoaPods.podfile");
  await writeFile(preferred, "File.write(File.join(__dir__, 'selected'), File.basename(__FILE__))\nraise 'fixture stop'\n");
  await runPodInstall(dir, { logFile, timeoutMs: 20_000 });
  assert.equal(await readFile(selected, "utf8"), "CocoaPods.podfile");
  await rm(preferred);
  await writeFile(join(dir, "remove-before-pod"), "");
  result = await runPodInstall(dir, { logFile, timeoutMs: 20_000 });
  assert.equal(result.ok, false);
  await assert.rejects(readFile(fallback, "utf8"), { code: "ENOENT" });
  assert.match(await readFile(logFile, "utf8"), /Podfile unavailable/i);
});

// A fingerprint is path, time and size, so every rewrite here changes the size.
async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-changes-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: root, stdio: "pipe" }).toString();
  git("init", "-q");
  const write = (path, text) => writeFile(join(root, path), text);
  const fingerprint = async container => (await detectChanges(root, container)).fingerprint;
  const changed = async () => (await detectChanges(root)).changed.map(file => file.path);
  return { root, git, write, fingerprint, changed };
}

test("pod installation inputs track adjacent declarations by content without following generated or unrelated files", async t => {
  const { root, git, write } = await repository(t);
  await mkdir(join(root, "Client/Host.xcodeproj"), { recursive: true });
  await mkdir(join(root, "Client/Pods"));
  await mkdir(join(root, "Elsewhere"));
  await write("Client/Host.xcodeproj/project.pbxproj", "{}");
  await write("Client/Podfile", "require_relative 'Podfile.rb'\npod 'One'\n");
  await write("Client/Podfile.rb", "def fixture; 1; end\n");
  await write("Client/Podfile.lock", "synced\n");
  await write("Client/Pods/Manifest.lock", "synced\n");
  await write("Elsewhere/Podfile", "pod 'Other'\n");
  await write(".gitignore", "Pods/\nClient/Podfile.rb\n");
  git("add", "-A");
  git("commit", "-qm", "baseline");
  const scan = () => detectChanges(join(root, "Client"), "Host.xcodeproj", { podSources: true });
  const baseline = await scan();
  assert.equal(baseline.podSourceError, undefined);
  assert.ok(baseline.podSourceList);
  assert.equal((await detectChanges(root, join(root, "Client/Host.xcodeproj"), { podSources: true })).podSourceList,
    baseline.podSourceList, "relative containers use the project cwd");

  for (const name of ["Podfile", "Podfile.rb"]) {
    const path = join(root, "Client", name);
    const content = await readFile(path);
    await writeFile(path, content);
    await utimes(path, new Date(0), new Date(0));
  }
  await write("Client/Podfile.lock", "installer output\n");
  await write("Client/Pods/Manifest.lock", "installer output\n");
  await write("Client/Pods/Generated.swift", "// generated\n");
  await write("Elsewhere/Podfile", "pod 'Changed'\n");
  await write("Client/Source.swift", "// unrelated app source\n");
  assert.equal((await scan()).podSourceList, baseline.podSourceList);

  await write("Client/Podfile", "require_relative 'Podfile.rb'\npod 'Two'\n");
  const declared = await scan();
  assert.notEqual(declared.podSourceList, baseline.podSourceList, "same-size dependency edits need installation");
  assert.equal((await scan()).podSourceList, declared.podSourceList);
  const helper = join(root, "Client/Podfile.rb");
  const info = await stat(helper);
  await writeFile(helper, "def fixture; 2; end\n");
  await utimes(helper, info.atime, info.mtime);
  const changedHelper = await scan();
  assert.notEqual(changedHelper.podSourceList, declared.podSourceList);
  assert.notEqual(changedHelper.fingerprint, declared.fingerprint, "ignored helper edits also invalidate retained builds");

  await rm(helper);
  const missingHelper = await scan();
  assert.equal(missingHelper.podSourceError, undefined);
  assert.notEqual(missingHelper.podSourceList, changedHelper.podSourceList);
  await writeFile(helper, "def fixture; 2; end\n");
  assert.equal((await scan()).podSourceList, changedHelper.podSourceList);
  await write("Client/CocoaPods.podfile", "pod 'Preferred'\n");
  assert.notEqual((await scan()).podSourceList, changedHelper.podSourceList);
  await rm(join(root, "Client/CocoaPods.podfile"));
  assert.equal((await scan()).podSourceList, changedHelper.podSourceList);

  await rm(join(root, "Client/Podfile"));
  const missingPodfile = await scan();
  assert.equal(missingPodfile.podSourceError, undefined, "the lock gate handles a missing selected Podfile");
  assert.notEqual(missingPodfile.podSourceList, changedHelper.podSourceList);
  await rm(helper);
  await mkdir(helper);
  const unreadable = await scan();
  assert.match(unreadable.podSourceError, /EISDIR/);
  assert.equal(unreadable.podSourceList, undefined);
  assert.equal(unreadable.unavailable, true);
});

test("pod source lists include declared C++ header and implementation extensions", async t => {
  const { root, git, write } = await repository(t);
  await mkdir(join(root, "Classes"));
  await write("Kit.podspec", 's.name = "Kit"\ns.source_files = "Classes/**/*.{hh,hpp,hxx,cxx}"\n');
  git("add", "-A");
  git("commit", "-qm", "baseline");
  const scan = () => detectChanges(root, undefined, { podSources: true });
  const baseline = await scan();
  const paths = ["hh", "hpp", "hxx", "cxx"].map(extension => `Classes/Feature.${extension}`).sort();
  for (const path of paths) await write(path, "// declared pod source\n");
  const added = await scan();
  assert.deepEqual(added.newComponentFiles.map(file => file.path).sort(), paths);
  assert.deepEqual(added.podsNeedingInstall, ["Kit"]);
  assert.notEqual(added.podSourceList, baseline.podSourceList);
  git("add", "-A");
  git("commit", "-qm", "sources");
  for (const path of paths) await rm(join(root, path));
  const removed = await scan();
  assert.deepEqual(removed.removedComponentFiles.map(file => file.path).sort(), paths);
  assert.deepEqual(removed.podsNeedingInstall, ["Kit"]);
  assert.equal(removed.podSourceList, baseline.podSourceList);
});

test("source scans exclude generated products but product scans still include their contents", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-product-source-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "Source.swift"), "// source\n");
  const before = await directorySignature(root, "source");
  await writeFile(join(root, ".xcodebug-storage-attempt"), "retry");
  await writeFile(join(root, ".xcodebug-storage-sweep"), "done");
  const products = join(root, ".xcodebug-products-abc123");
  await mkdir(products);
  await writeFile(join(products, "Info.plist"), "generated metadata");
  assert.equal(await directorySignature(root, "source"), before);
  const productBefore = await directorySignature(root, "product");
  await writeFile(join(products, "Info.plist"), "changed generated metadata");
  assert.notEqual(await directorySignature(root, "product"), productBefore);
  assert.equal(await directorySignature(root, "source"), before);
});

test("committed code is part of the fingerprint, so a clean tree is not always the same tree", async t => {
  const { git, write, fingerprint } = await repository(t);
  await write("A.swift", "// one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  const first = await fingerprint();
  await write(".xcodebug-storage-attempt", "retry");
  await write(".xcodebug-storage-sweep", "done");
  assert.equal(await fingerprint(), first);

  await write("A.swift", "// two, and longer\n");
  const edited = await fingerprint();
  assert.notEqual(edited, first);
  git("add", "A.swift");
  assert.equal(await fingerprint(), edited, "staging a change does not alter what gets built");
  git("commit", "-q", "-m", "two");
  const second = await fingerprint();
  assert.notEqual(second, first, "a clean tree at another commit holds other code");

  git("commit", "-q", "--amend", "-m", "two, reworded");
  assert.equal(await fingerprint(), second, "the same tree under another commit is the same code");
});

test("a change of any type counts, tracked or not, except the types no build reads", async t => {
  const { root, git, write, fingerprint, changed } = await repository(t);
  await mkdir(join(root, "Classes"));
  await write("Podfile.rb", "pod 'A'\n");
  await write("notes.md", "notes\n");
  await write("X.podspec", "Pod::Spec.new do |s|\n  s.name = 'X'\n  s.source_files = 'Classes/**/*'\nend\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = await fingerprint();

  // Build inputs of types no list of source extensions names.
  await write("Podfile.rb", "pod 'A'\npod 'B'\n");
  assert.deepEqual(await changed(), ["Podfile.rb"]);
  assert.notEqual(await fingerprint(), base);
  git("checkout", "-q", "--", "Podfile.rb");
  await write("Icon.png", "dropped into a folder the project takes whole");
  assert.deepEqual(await changed(), ["Icon.png"]);
  assert.notEqual(await fingerprint(), base);
  await rm(join(root, "Icon.png"));

  await write("notes.md", "notes, rewritten by every session\n");
  await write("run.log", "left behind by a run\n");
  await write("crash.IPS", "{}\n");
  await write("fix.patch", "--- a\n+++ b\n");
  git("add", "run.log");
  assert.deepEqual(await changed(), []);
  assert.equal(await fingerprint(), base);

  // A new file of a type the Pods project does not compile needs no pod install.
  await write("Classes/readme.txt", "not compiled\n");
  await write("Classes/New.swift", "// new\n");
  const report = await detectChanges(root);
  assert.deepEqual(report.changed.map(file => file.path).sort(), ["Classes/New.swift", "Classes/readme.txt"]);
  assert.deepEqual(report.podsNeedingInstall, ["X"]);
  assert.deepEqual(report.newComponentFiles.map(file => file.path), ["Classes/New.swift"]);
});

test("parses quoted, Unicode, arrow-containing and renamed Git paths", async t => {
  const { git, write, changed, fingerprint } = await repository(t);
  git("config", "core.quotePath", "true");
  git("config", "status.renames", "true");
  const path = "中文 -> file.swift";
  await write(path, "// base\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  await write(path, "// first edit\n");
  assert.deepEqual(await changed(), [path]);
  const first = await fingerprint();
  await write(path, "// second edit changes the size\n");
  assert.notEqual(await fingerprint(), first);
  git("mv", path, "重命名.swift");
  await write("other.swift", "// untracked\n");
  assert.deepEqual((await changed()).sort(), ["other.swift", path, "重命名.swift"]);
});

test("renaming a pod source to an ignored extension still invalidates the old path", async t => {
  const { root, git, write } = await repository(t);
  await mkdir(join(root, "Classes"));
  await write("Classes/Feature.swift", "// feature\n");
  await write("Kit.podspec", 's.name = "Kit"\ns.source_files = "Classes/**/*.swift"\n');
  git("config", "status.renames", "true");
  git("add", "-A");
  git("commit", "-qm", "base");
  const before = await detectChanges(root);
  git("mv", "Classes/Feature.swift", "Feature.md");
  const after = await detectChanges(root);
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.deepEqual(after.changed.map(({ path, deleted }) => ({ path, deleted })), [{ path: "Classes/Feature.swift", deleted: true }]);
  assert.deepEqual(after.removedComponentFiles.map(file => file.path), ["Classes/Feature.swift"]);
  assert.deepEqual(after.podsNeedingInstall, ["Kit"]);
});

test("a pod installed from outside the repository is part of the target's fingerprint", async t => {
  const { root, git, write, fingerprint } = await repository(t);
  const outside = await mkdtemp(join(tmpdir(), "xcodebug-outside-pod-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "Kit.swift"), "// kit\n");
  await mkdir(join(root, "App"));
  await write("App/Podfile.lock", [
    "DEPENDENCIES:", "  - Kit (from `" + outside + "`)", "  - Local (from `../`)", "",
    "EXTERNAL SOURCES:", "  Kit:", `    :path: "${outside}"`, "  Local:", '    :path: "../"', "",
  ].join("\n"));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const container = join(root, "App", "App.xcworkspace");
  const before = await fingerprint(container);
  const blind = await fingerprint();

  await writeFile(join(outside, "Kit.swift"), "// kit, edited where git status cannot see\n");
  assert.notEqual(await fingerprint(container), before);
  assert.equal(await fingerprint(), blind, "without a target there is no lock file to read pods from");

  const edited = await fingerprint(container);
  await rm(outside, { recursive: true });
  assert.notEqual(await fingerprint(container), edited);
});

test("relative containers locate external pods from the project cwd, not the process cwd", async t => {
  const { root, git, write } = await repository(t);
  const outside = await mkdtemp(join(tmpdir(), "xcodebug-relative-pod-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "Kit.swift"), "// original\n");
  await mkdir(join(root, "App"));
  await write("App/Podfile.lock", `EXTERNAL SOURCES:\n  Kit:\n    :path: "${outside}"\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const cwd = join(root, "App");
  const fingerprint = async container => (await detectChanges(cwd, container)).fingerprint;
  const before = await fingerprint("App.xcworkspace");
  assert.equal(before, await fingerprint(join(cwd, "App.xcworkspace")));

  await mkdir(join(outside, "build"));
  await writeFile(join(outside, "build", "generated.swift"), "// ignored build output\n");
  assert.equal(await fingerprint("App.xcworkspace"), before, "external source scans still ignore build directories");

  await writeFile(join(outside, "Kit.swift"), "// edited outside git\n");
  assert.notEqual(await fingerprint("App.xcworkspace"), before);
  assert.equal(await fingerprint("App.xcodeproj"), await fingerprint(join(cwd, "App.xcodeproj")));
});

test("a directory's signature follows its files, and there is none for one that cannot be read", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-signature-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "Frameworks"));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "Frameworks", "Kit"), "binary");
  await writeFile(join(root, ".git", "HEAD"), "ref");
  // A link to nothing is an entry like any other, not a reason to give up.
  await symlink(join(root, "missing"), join(root, "dangling"));
  const first = await directorySignature(root, "source");
  assert.equal(typeof first, "string");
  assert.equal(await directorySignature(root, "source"), first);

  await writeFile(join(root, ".git", "HEAD"), "ref: moved");
  assert.equal(await directorySignature(root, "source"), first, "a repository's own bookkeeping is not its sources");
  await writeFile(join(root, "Frameworks", "Kit"), "binary, rebuilt");
  const rebuilt = await directorySignature(root, "source");
  assert.notEqual(rebuilt, first);
  await writeFile(join(root, "Frameworks", "Extra"), "new");
  assert.notEqual(await directorySignature(root, "source"), rebuilt);

  assert.equal(await directorySignature(join(root, "gone")), undefined);
});

test("product signatures include directories that source scans ignore", async t => {
  const root = await mkdtemp(join(tmpdir(), "xcodebug-product-signature-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["Pods", "build", ".build", "DerivedData", "Carthage", ".git"]) {
    await mkdir(join(root, dir));
    const before = await directorySignature(root);
    await writeFile(join(root, dir, "resource"), "bundled app resource");
    assert.notEqual(await directorySignature(root), before, `${dir} is part of the installed product`);
    const withResource = await directorySignature(root);
    await writeFile(join(root, dir, "resource"), "bundled app resource, changed");
    assert.notEqual(await directorySignature(root), withResource, `${dir} edits invalidate the product`);
  }
});
