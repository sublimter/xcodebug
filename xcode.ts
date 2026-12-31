/**
 * Xcode build / install / launch plumbing for a physical iOS device.
 *
 * The console mode mirrors what Xcode shows in its debug console: devicectl
 * bridges the app's stdout/stderr and, with OS_ACTIVITY_DT_MODE=YES, its
 * os_log output as well. No jailbreak and no debugger attach are involved.
 */
import { lutimes, mkdtemp, readdir, readlink, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { asRecord, asString, lastLines, prepareLogDirectory, runCommand, timestamp } from "./exec.ts";
import { PRODUCT_DIRECTORY, withBuildCache, withStorageLock } from "./build-cache.ts";
import { appBuildSettings } from "./project.ts";
import { BuildProgressTracker, formatProgress } from "./progress.ts";
import { BUILD_REMINDER_SECONDS } from "./parameters.ts";
import type { DeviceInfo } from "./devices.ts";

export interface BuildTarget {
  workspace?: string;
  project?: string;
  scheme: string;
  configuration: string;
  derivedDataPath?: string;
  extraArgs?: string[];
}

export interface BuildOutcome {
  ok: boolean;
  appPath?: string;
  bundleId?: string;
  executable?: string;
  logFile: string;
  summary: string;
  durationMs: number;
  exitCode: number;
  timedOut: boolean;
  cancelled?: boolean;
}

function destination(device: DeviceInfo): string {
  const id = device.udid ?? device.id;
  return `platform=iOS,id=${id}`;
}

const MAX_DIAGNOSTICS = 12;
const MAX_DIAGNOSTIC_CHARS = 320;
/** Indented lines kept under a linker's symbol list: the symbols and what references them. */
const MAX_SYMBOL_LINES = 6;
/**
 * `path:line:column: error: …` from a compiler, `xcodebuild: error: …`, or a
 * bare `error: …`. Never indented: the indented ones are the compiler's own
 * rendering of the source line under a diagnostic already taken.
 */
const ERROR_LINE = /^(?:\S.*: )?(?:fatal )?error: /;
/** The linker's own failures, which carry no `error:`. Its warnings are left out. */
const LINKER_LINE = /^ld: (?!warning: )/;
/** Linker symbol-list headings, followed by indented references or conflicting objects. */
const SYMBOLS_LINE = /^(?:(?:Undefined|duplicate) symbols? for architecture|duplicate symbol .+ in:)/;

/**
 * Collects the lines of a build's output that say what failed, as they pass.
 *
 * xcodebuild prints an error in the middle of its output, under the
 * multi-kilobyte command that produced it and above everything the build still
 * goes on to do, so the end of a failed build is build commands. Collecting
 * while the output streams also keeps an error the size cap later drops.
 */
export class BuildDiagnostics {
  private readonly seen = new Set<string>();
  private readonly kept: string[] = [];
  private total = 0;
  private remainder = "";
  /** Indented lines still to keep under the symbol list just opened. */
  private symbolLines = 0;

  update(chunk: string): void {
    const parts = (this.remainder + chunk).split("\n");
    this.remainder = parts.pop() ?? "";
    for (const part of parts) this.take(part.trimEnd());
  }

  private take(line: string): void {
    if (this.symbolLines > 0 && /^\s+\S/.test(line)) {
      this.symbolLines -= 1;
      this.kept.push(line.slice(0, MAX_DIAGNOSTIC_CHARS));
      return;
    }
    this.symbolLines = 0;
    const symbols = SYMBOLS_LINE.test(line);
    if (!symbols && !LINKER_LINE.test(line) && !ERROR_LINE.test(line)) return;
    // The compiler reports a diagnostic once per pass over the file. A symbol
    // list opens with the same words every time and is told apart by what follows.
    if (!symbols) {
      if (this.seen.has(line)) return;
      this.seen.add(line);
    }
    this.total += 1;
    if (this.total > MAX_DIAGNOSTICS) return;
    this.kept.push(line.slice(0, MAX_DIAGNOSTIC_CHARS));
    if (symbols) this.symbolLines = MAX_SYMBOL_LINES;
  }

  /** The diagnostics kept, and how many more there were. */
  result(): { lines: string[]; omitted: number } {
    this.update("\n");
    return { lines: this.kept, omitted: Math.max(0, this.total - MAX_DIAGNOSTICS) };
  }
}

function targetFlags(target: BuildTarget): string[] {
  const flags: string[] = [];
  if (target.workspace) flags.push("-workspace", target.workspace);
  else if (target.project) flags.push("-project", target.project);

  flags.push("-scheme", target.scheme, "-configuration", target.configuration);
  if (target.derivedDataPath) flags.push("-derivedDataPath", target.derivedDataPath);
  if (target.extraArgs?.length) flags.push(...target.extraArgs);
  return flags;
}

async function readPlistValue(appPath: string, key: string): Promise<string | undefined> {
  const result = await runCommand(
    "/usr/libexec/PlistBuddy",
    ["-c", `Print :${key}`, join(appPath, "Info.plist")],
    { timeoutMs: 15_000 },
  );
  if (result.code !== 0) return undefined;
  return asString(result.stdout.trim());
}

async function saveBuildProduct(appPath: string, products: string, directory: string, signal?: AbortSignal): Promise<string> {
  const app = await realpath(appPath);
  if (!app.startsWith(products + sep)) throw new Error("The built app is outside this build's product directory.");
  const pending = [app];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    signal?.throwIfAborted();
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) pending.push(child);
      else if (entry.isSymbolicLink() && (isAbsolute(await readlink(child)) || !(await realpath(child)).startsWith(app + sep))) {
        throw new Error(`The app contains a link that cannot be preserved outside the product directory: ${child}`);
      }
    }
  }
  signal?.throwIfAborted();
  const saved = join(directory, basename(appPath));
  await rename(app, saved);
  return saved;
}

async function canonicalBuildPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    // Xcode can report a path whose parent exists but whose output does not yet.
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(await canonicalBuildPath(parent), basename(path));
  }
}

export async function resolveLogRoot(logDir: string): Promise<string> {
  // Keep the last component intact for the directory's no-follow check, even on the first build.
  const path = resolve(logDir);
  return join(await canonicalBuildPath(dirname(path)), basename(path));
}

export async function buildDirectories(target: BuildTarget, device: DeviceInfo, cwd: string, logDir: string) {
  const logRoot = await resolveLogRoot(logDir);
  const key = createHash("sha256").update(JSON.stringify([
    "isolated-derived-data-v1", targetFlags(target), await realpath(cwd), device.udid ?? device.id,
    ...(target.derivedDataPath ? [logRoot] : []),
  ])).digest("hex");
  return { logRoot, cache: join(logRoot, ".xcodebug-build-cache", key) };
}

export async function buildForDevice(
  target: BuildTarget,
  device: DeviceInfo,
  options: {
    logDir: string;
    timeoutMs: number;
    cwd: string;
    signal?: AbortSignal;
    /** Called at most a few times a second while the build runs. */
    onProgress?: (text: string) => void;
    onReminder?: (text: string) => void;
    /** Receipt invalidation and publication share the target lock with compilation. */
    beforeBuild?: () => Promise<void>;
    beforeCompile?: () => Promise<void>;
    afterBuild?: (built: BuildOutcome) => Promise<void>;
  },
): Promise<BuildOutcome> {
  const started = Date.now();
  const reportProgress = (text: string) => options.onProgress?.(`scheme ${target.scheme} · ${text}`);
  reportProgress("build · preparing");
  const { logRoot, cache } = await buildDirectories(target, device, options.cwd, options.logDir);
  await prepareLogDirectory(logRoot);

  options.signal?.throwIfAborted();
  const directory = await mkdtemp(join(logRoot, ".xcodebug-products-"));
  const logFile = join(logRoot, `build-${target.scheme.replace(/[\\/]/g, "_")}-${timestamp()}-${basename(directory).slice(-6)}.log`);
  const key = basename(cache);
  const cancelledBuild = (exitCode: number): BuildOutcome => {
    reportProgress("build · cancelled");
    return { ok: false, logFile, durationMs: Date.now() - started, exitCode, timedOut: false,
      cancelled: true, summary: "build cancelled" };
  };
  let saved = false;
  let outcome: BuildOutcome | undefined;
  try {
    await writeFile(join(directory, "owner.json"), JSON.stringify({
      kind: "xcodebug.build-products", version: 1, pid: process.pid, createdAt: Date.now(),
    }), { mode: 0o600, flag: "wx" });
    outcome = await withStorageLock(directory, options.signal, () => withBuildCache(cache, options.signal, async products => {
      await options.beforeBuild?.();
      const derivedDataPath = target.derivedDataPath ? join(target.derivedDataPath, key) : join(cache, "DerivedData");
      const objectRoot = resolve(options.cwd, derivedDataPath, "Build", "Intermediates.noindex");
      const flags = [...targetFlags({ ...target, derivedDataPath }), `SYMROOT=${products}`, `BUILD_DIR=${products}`,
        `OBJROOT=${objectRoot}`];
      const query = [...flags, "-destination", destination(device), "-showBuildSettings", "-json"];
      reportProgress("build · resolving App product");
      const settings = await runCommand("xcodebuild", query, {
        cwd: options.cwd, timeoutMs: 120_000, maxBytes: 4_000_000, signal: options.signal,
        workspaceLock: "hold",
      });
      if (settings.cancelled) {
        await writeFile(logFile, `$ xcodebuild ${query.join(" ")}\n${settings.stdout}\n${settings.stderr}`, { mode: 0o600 });
        return cancelledBuild(settings.code);
      }
      let values: Record<string, unknown>;
      let appPath: string;
      try {
        if (settings.truncated) throw new Error("xcodebuild -showBuildSettings output was truncated.");
        if (settings.code !== 0) {
          const diagnostics = new BuildDiagnostics();
          diagnostics.update(settings.stderr || settings.stdout);
          const message = diagnostics.result().lines.join("\n") || lastLines(settings.stderr || settings.stdout, 5);
          throw new Error(`xcodebuild -showBuildSettings failed (exit ${settings.code}): ${message}`);
        }
        const rows: unknown = JSON.parse(settings.stdout);
        const selected = appBuildSettings(rows, target.scheme);
        if (!selected) throw new Error(`No installable iOS app target in scheme ${target.scheme}.`);
        values = selected;
        const buildDir = asString(values.TARGET_BUILD_DIR);
        const wrapper = asString(values.WRAPPER_NAME ?? values.FULL_PRODUCT_NAME);
        if (!buildDir || !wrapper?.endsWith(".app") || basename(wrapper) !== wrapper) {
          throw new Error(`Missing app product path in build settings for scheme ${target.scheme}.`);
        }
        appPath = resolve(options.cwd, buildDir, wrapper);
        for (const field of ["TARGET_BUILD_DIR", "CONFIGURATION_BUILD_DIR", "BUILT_PRODUCTS_DIR"]) {
          const value = asString(values[field]);
          const path = value && resolve(options.cwd, value);
          if (path && path !== products && !path.startsWith(products + sep)) {
            throw new Error(`${field} points outside this build's product directory. Remove the custom output override.`);
          }
        }
        let canonicalObjectRoot: string | undefined;
        for (const row of Array.isArray(rows) ? rows : [rows]) {
          const entry = asRecord(row);
          const name = asString(entry.target) ?? target.scheme;
          const reported = asString(asRecord(entry.buildSettings).OBJROOT);
          if (!reported) throw new Error(`Missing OBJROOT in build settings for ${name}.`);
          const path = resolve(options.cwd, reported);
          if (path === objectRoot) continue;
          canonicalObjectRoot ??= await canonicalBuildPath(objectRoot);
          if (await canonicalBuildPath(path) !== canonicalObjectRoot) {
            throw new Error(`OBJROOT for ${name} does not match this build's isolated intermediates directory. Remove the custom output override.`);
          }
        }
      } catch (error) {
        const summary = `Cannot resolve the built iOS app: ${(error as Error).message}`;
        await writeFile(logFile, `$ xcodebuild ${query.join(" ")}\n${settings.stdout}\n${settings.stderr}\n${summary}`, { mode: 0o600 });
        return { ok: false, logFile, durationMs: Date.now() - started, exitCode: settings.code, timedOut: settings.timedOut, summary };
      }
      await options.beforeCompile?.();
      const args = [...flags, "-destination", destination(device), "build"];
      const tracker = new BuildProgressTracker();
      // One per stream: each is split into lines on its own.
      const diagnostics = { stdout: new BuildDiagnostics(), stderr: new BuildDiagnostics() };
      const onProgress = options.onProgress ? reportProgress : undefined;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      const reminder = "Build has run for one hour and is still running. Use xcodebug stop to cancel it.";
      let reminded = false;
      const showProgress = () => onProgress?.(`${formatProgress(tracker.snapshot())}${reminded ? " · over one hour" : ""}`);
      const building = runCommand("xcodebuild", args, {
        cwd: options.cwd,
        timeoutMs: options.timeoutMs,
        maxBytes: 12_000_000,
        signal: options.signal,
        workspaceLock: "hold",
        onChunk: (stream, chunk) => {
          diagnostics[stream].update(chunk);
          if (!onProgress) return;
          tracker.update(stream, chunk);
          progressTimer ??= setTimeout(() => {
            progressTimer = undefined;
            showProgress();
          }, 500);
        },
      });
      const reminderMs = BUILD_REMINDER_SECONDS * 1000;
      const reminderTimer = options.timeoutMs > 0 && options.timeoutMs <= reminderMs ? undefined : setTimeout(() => {
        if (options.signal?.aborted) return;
        reminded = true;
        showProgress();
        options.onReminder?.(reminder);
      }, reminderMs);
      reminderTimer?.unref();
      const result = await building.finally(() => {
        clearTimeout(progressTimer);
        clearTimeout(reminderTimer);
      });
      // Say so when the cap cut the head: a log that silently starts mid-build reads
      // like a truncated file the user has to explain away.
      const dropped = result.truncated
        ? "[xcodebug] output exceeded the size cap; the beginning was dropped and this log keeps the tail.\n\n"
        : "";
      const budget = options.timeoutMs > 0 ? `${options.timeoutMs / 1000}s` : "none (one-hour reminder)";
      const reminderNote = reminded ? "\nnote: a reminder was issued after one hour of building" : "";
      await writeFile(logFile, `$ xcodebuild ${args.join(" ")}\n[xcodebug] build timeout budget: ${budget}${reminderNote}\n\n${dropped}${result.stdout}\n${result.stderr}`, { mode: 0o600 });

      if (result.cancelled) return cancelledBuild(result.code);
      const durationMs = Date.now() - started;
      if (result.code !== 0) {
        const final = tracker.finish("failed");
        reportProgress(formatProgress(final));
        const reason = result.timedOut
          ? `build timed out (budget ${options.timeoutMs / 1000}s; elapsed ${(durationMs / 1000).toFixed(1)}s)`
          : `build failed (exit ${result.code})`;
        const found = [diagnostics.stdout.result(), diagnostics.stderr.result()];
        const errors = found.flatMap((each) => each.lines);
        const omitted = found.reduce((sum, each) => sum + each.omitted, 0);
        // xcodebuild closes stderr with its own account: the verdict and the
        // commands that failed.
        const verdictAt = result.stderr.lastIndexOf("** BUILD ");
        const verdict = verdictAt < 0 ? [] : result.stderr.slice(verdictAt).split("\n").filter((line) => line.trim()).slice(0, 12);
        const detail =
          errors.length > 0
            ? [...errors, omitted > 0 ? `(+${omitted} more error(s) in the log)` : "", ...verdict].filter(Boolean).join("\n")
            : // Nothing called itself an error, so the end of the output is all there is.
              lastLines(`${result.stderr}\n${result.stdout}`, 25);
        return {
          ok: false,
          logFile,
          exitCode: result.code,
          timedOut: result.timedOut,
          durationMs,
          summary: `${reason}\n${detail}${reminderNote}`,
        };
      }
      try {
        reportProgress("build · saving App product");
        const [executable, bundleId] = await Promise.all([
          readPlistValue(appPath, "CFBundleExecutable"), readPlistValue(appPath, "CFBundleIdentifier"),
        ]);
        const savedApp = await saveBuildProduct(appPath, products, directory, options.signal);
        options.signal?.throwIfAborted();
        reportProgress(formatProgress(tracker.finish("done")));
        options.signal?.throwIfAborted();
        saved = true;
        outcome = {
          ok: true, appPath: savedApp, executable: executable ?? asString(values.EXECUTABLE_NAME),
          exitCode: result.code, timedOut: false,
          bundleId: bundleId ?? asString(values.PRODUCT_BUNDLE_IDENTIFIER), logFile, durationMs,
          summary: `build succeeded in ${(durationMs / 1000).toFixed(1)}s\napp: ${savedApp}${reminderNote}`,
        };
      } catch (error) {
        if (options.signal?.aborted && error === options.signal.reason) return cancelledBuild(result.code);
        reportProgress(formatProgress(tracker.finish("failed")));
        return { ok: false, logFile, durationMs, exitCode: result.code, timedOut: false,
          summary: `Cannot preserve the built iOS app: ${(error as Error).message}${reminderNote}` };
      }
      // A published product may already be referenced by a receipt. Leave it under normal retention.
      try {
        await options.afterBuild?.(outcome);
      } catch (error) {
        if (!options.signal?.aborted || error !== options.signal.reason) throw error;
        return cancelledBuild(result.code);
      }
      return outcome;
    }, () => reportProgress("build · waiting for this target's product cache")));
    return outcome.ok && options.signal?.aborted ? cancelledBuild(outcome.exitCode) : outcome;
  } finally {
    if (!saved) {
      try {
        for (const entry of await readdir(directory)) {
          if (entry !== "owner.json") await rm(join(directory, entry), { recursive: true, force: true });
        }
        await unlink(join(directory, "owner.json"));
        await rmdir(directory);
      } catch (error) {
        const warning = `Build product cleanup incomplete (${directory}): ${(error as Error).message}`;
        if (outcome) outcome.summary += `\nwarning: ${warning}`;
        else console.error(`[xcodebug] ${warning}\nlog: ${logFile}`);
      }
    }
  }
}

export async function installApp(
  device: Pick<DeviceInfo, "id">,
  appPath: string,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ ok: boolean; message: string; exitCode: number; timedOut: boolean; cancelled?: boolean }> {
  const install = () => runCommand(
    "xcrun",
    ["devicectl", "device", "install", "app", "--device", device.id, appPath],
    { timeoutMs: options.timeoutMs, maxBytes: 2_000_000, signal: options.signal, workspaceLock: "hold" },
  );
  const directory = await realpath(dirname(appPath)).catch(() => dirname(appPath));
  const result = PRODUCT_DIRECTORY.test(basename(directory)) ? await withStorageLock(directory, options.signal, async () => {
    const result = await install();
    if (result.code === 0 && !result.cancelled) {
      const now = new Date();
      await lutimes(directory, now, now);
    }
    return result;
  }) : await install();
  if (result.code === 0 && !result.cancelled) return { ok: true, message: "installed", exitCode: 0, timedOut: false };
  const reason = result.cancelled ? "install cancelled" : result.timedOut ? "install timed out" : `install failed (exit ${result.code})`;
  return {
    ok: false,
    exitCode: result.code,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
    message: [reason, lastLines(`${result.stderr}\n${result.stdout}`, 15)].filter(Boolean).join("\n"),
  };
}

export function consoleLaunchArgs(
  device: DeviceInfo,
  bundleId: string,
  options: { args?: string[]; jsonOutput?: string; terminateExisting: boolean; environment?: Record<string, string> },
): string[] {
  const args = ["devicectl", "device", "process", "launch", "--device", device.id, "--console"];
  if (options.terminateExisting) args.push("--terminate-existing");
  if (options.jsonOutput) args.push("--json-output", options.jsonOutput);
  const environment = { OS_ACTIVITY_DT_MODE: "YES", ...options.environment };
  args.push("-e", JSON.stringify(environment));
  args.push(bundleId);
  if (options.args?.length) args.push("--", ...options.args);
  return args;
}

export async function terminateApp(
  device: DeviceInfo,
  pid: number,
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ ok: boolean; message: string; exitCode: number; timedOut: boolean }> {
  const result = await runCommand(
    "xcrun",
    ["devicectl", "device", "process", "terminate", "--device", device.id, "--pid", String(pid)],
    { timeoutMs: options.timeoutMs, maxBytes: 200_000, signal: options.signal },
  );
  if (result.code === 0) return { ok: true, message: `terminated pid ${pid}`, exitCode: 0, timedOut: false };
  return {
    ok: false,
    exitCode: result.code,
    timedOut: result.timedOut,
    message: `terminate failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
  };
}
