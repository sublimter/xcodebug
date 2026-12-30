/**
 * Durable log archiving.
 *
 * The live console bridge (`devicectl --console`) carries the app's own
 * stdout/stderr, including NSLog/print output that os_log never records. It can
 * drop mid-run, and whatever it did not emit is gone from the live channel.
 *
 * The device keeps its own unified log for hours. `idevicesyslog archive`
 * pulls that archive, and `log show --archive` reads it back for any time
 * window - so a dropped bridge can still be back-filled from the device.
 *
 * Coverage differs by channel and is reported honestly:
 *   live console  - app stdout/stderr + os_log (MySDK, BLE, print)
 *   device archive - os_log only (framework/system messages, errors)
 * MySDK-style NSLog lines appear only in the live channel.
 */
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rm, rmdir, stat, statfs, unlink, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type as osType } from "node:os";
import { runCommand, timestamp } from "./exec.ts";
import { allocatedBytes, PRODUCT_DIRECTORY, productLogName, pruneBuildCaches, referencedBuilds, storageBucket, storageBytes, withStorageLock } from "./build-cache.ts";
import { isSettledRun, pruneRunHistory, retainedRuns } from "./history.ts";

export interface ArchiveResult {
  ok: boolean;
  /** Path to the .logarchive directory ready for `log show --archive`. */
  archivePath?: string;
  /** Raw .tar as pulled from the device. */
  tarPath: string;
  durationMs: number;
  message: string;
}

/**
 * Delete every pulled archive in `workDir`.
 *
 * Each pull covers the device's last hour, so consecutive snapshots overlap
 * almost entirely and only the newest one is worth keeping. Called when a new
 * build starts: a fresh build means the previous run's archives can no longer
 * explain anything about the run that is about to begin.
 */
export async function clearArchives(workDir: string): Promise<{ removed: number; freedBytes: number }> {
  let removed = 0;
  let freedBytes = 0;
  let entries: string[];
  try {
    entries = await readdir(workDir);
  } catch {
    return { removed, freedBytes };
  }
  for (const name of entries) {
    const isArchive = name.endsWith(".tar") || name.endsWith(".logarchive");
    if (!isArchive) continue;
    const path = join(workDir, name);
    try {
      // Measure before removing: the directory size is gone afterwards.
      freedBytes += await sizeOf(path);
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // A file already gone, or one we cannot delete, is not worth failing a build.
    }
  }
  return { removed, freedBytes };
}

/** The files this extension writes: build, capture and pod install logs, and pulled crash reports. */
const OWN_LOG = /^(?:build|console|syslog|pod-install|crash)-.+\.(?:log(?:\.\d+)?|ips)$/;
const DIAGNOSTIC_DIRECTORY = /^diagnostics-[a-zA-Z0-9]{6}$/;

const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function pruneBuildProduct(path: string, cutoff: number, apply: boolean, signal?: AbortSignal): Promise<boolean> {
  const inspect = async (expectedDirectory?: Stats) => {
    signal?.throwIfAborted();
    const directory = await lstat(path);
    if (!directory.isDirectory() || (expectedDirectory ? !same(directory, expectedDirectory) : directory.mtimeMs >= cutoff) ||
        (directory.mode & 0o077) !== 0 || (process.getuid && directory.uid !== process.getuid())) return;
    const names = (await readdir(path)).sort();
    if (!names.includes("owner.json") || names.some(name => name !== "owner.json" && name !== "Products" && !name.endsWith(".app"))) return;
    const payload: { name: string; info: Stats }[] = [];
    for (const name of names.filter(name => name !== "owner.json")) {
      const info = await lstat(join(path, name));
      if (!info.isDirectory() || info.uid !== directory.uid) return;
      payload.push({ name, info });
    }
    const markerPath = join(path, "owner.json");
    const markerInfo = await lstat(markerPath);
    if (!markerInfo.isFile() || markerInfo.size > 1_024 || markerInfo.uid !== directory.uid ||
        (markerInfo.mode & 0o077) !== 0 || markerInfo.mtimeMs >= cutoff) return;
    const marker = await open(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let text: string;
    try {
      if (!same(await marker.stat(), markerInfo)) return;
      text = await marker.readFile({ encoding: "utf8" });
      if (!same(await marker.stat(), markerInfo)) return;
    } finally {
      await marker.close();
    }
    const owner = JSON.parse(text);
    if (!owner || typeof owner !== "object" || Array.isArray(owner) || Object.keys(owner).length !== 4 ||
        owner.kind !== "xcodebug.build-products" || owner.version !== 1 ||
        !Number.isSafeInteger(owner.pid) || owner.pid <= 0 ||
        !Number.isSafeInteger(owner.createdAt) || owner.createdAt < 0 || owner.createdAt >= cutoff) return;
    try {
      process.kill(owner.pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
    if (!same(await lstat(markerPath), markerInfo) || !same(await lstat(path), directory)) return;
    return { directory, markerInfo, text, payload };
  };

  const initial = await inspect();
  if (!initial) return false;
  if (!apply) return true;
  let expectedDirectory = initial.directory;
  try {
    for (const entry of initial.payload) {
      const current = await inspect(expectedDirectory);
      if (!current || current.text !== initial.text || !same(current.markerInfo, initial.markerInfo) ||
          !same(await lstat(join(path, entry.name)), entry.info)) return false;
      signal?.throwIfAborted();
      await rm(join(path, entry.name), { recursive: true, force: true });
      expectedDirectory = await lstat(path);
      if (expectedDirectory.dev !== initial.directory.dev || expectedDirectory.ino !== initial.directory.ino) return false;
    }
  } catch (error) {
    // Our own partial cleanup must not postpone an otherwise-expired retry.
    if (same(await lstat(path), expectedDirectory) && same(await lstat(join(path, "owner.json")), initial.markerInfo)) {
      await utimes(path, initial.directory.atime, initial.directory.mtime);
    }
    throw error;
  }
  const current = await inspect(expectedDirectory);
  if (!current || current.payload.length || current.text !== initial.text || !same(current.markerInfo, initial.markerInfo)) return false;
  signal?.throwIfAborted();
  await unlink(join(path, "owner.json"));
  await rmdir(path);
  return true;
}

async function pruneDiagnosticBundle(path: string, cutoff: number, apply: boolean, signal?: AbortSignal): Promise<boolean> {
  const directory = await lstat(path);
  if (!directory.isDirectory() || directory.mtimeMs >= cutoff || (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())) return false;
  const names = await readdir(path);
  const archive = join(path, "diagnostics.tar.gz");
  if (names.length !== 1 || names[0] !== "diagnostics.tar.gz") return false;
  const info = await lstat(archive);
  if (!info.isFile() || info.mtimeMs >= cutoff || (info.mode & 0o077) !== 0 || info.uid !== directory.uid) return false;
  if (!apply) return true;
  if (!same(await lstat(path), directory) || !same(await lstat(archive), info)) return false;
  signal?.throwIfAborted();
  await unlink(archive);
  await rmdir(path);
  return true;
}

/** Reclaim only expired, marked launch results whose owning process is definitely gone. */
async function pruneLaunchResult(path: string, cutoff: number, apply: boolean, signal?: AbortSignal): Promise<boolean> {
  const inspect = async (expectedDirectory?: Stats) => {
    signal?.throwIfAborted();
    const directory = await lstat(path);
    if (!directory.isDirectory() || (expectedDirectory
      ? !same(directory, expectedDirectory) : !(directory.mtimeMs < cutoff))) return;
    const names = (await readdir(path)).sort();
    if (!names.includes("owner.json") || names.some(name => name !== "owner.json" && name !== "launch.json")) return;
    const files: { name: string; info: Stats }[] = [];
    for (const name of names) {
      const info = await lstat(join(path, name));
      if (!info.isFile() || !(info.mtimeMs < cutoff)) return;
      files.push({ name, info });
    }
    const ownerInfo = files.find(file => file.name === "owner.json")!.info;
    // Refuse links and oversized unknown content before reading an ownership marker.
    if (ownerInfo.size > 1_024) return;
    const handle = await open(join(path, "owner.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
    let ownerText: string;
    try {
      if (!same(await handle.stat(), ownerInfo)) return;
      ownerText = await handle.readFile({ encoding: "utf8" });
      if (!same(await handle.stat(), ownerInfo)) return;
    } finally {
      await handle.close();
    }
    const owner = JSON.parse(ownerText);
    if (!owner || typeof owner !== "object" || Array.isArray(owner) || Object.keys(owner).length !== 4
      || owner.kind !== "xcodebug.launch-result" || owner.version !== 1
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0
      || !Number.isSafeInteger(owner.createdAt) || owner.createdAt < 0 || !(owner.createdAt < cutoff)) return;
    try {
      process.kill(owner.pid, 0);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
    for (const file of files) {
      if (!same(await lstat(join(path, file.name)), file.info)) return;
    }
    if (!same(await lstat(path), directory)) return;
    return { directory, files, ownerText };
  };

  const initial = await inspect();
  if (!initial) return false;
  if (!apply) return true;
  let expectedDirectory = initial.directory;
  let removed = 0;
  // Sorted entries remove launch.json first, retaining proof of ownership if cleanup fails.
  for (const file of initial.files) {
    const current = await inspect(expectedDirectory);
    if (!current || current.ownerText !== initial.ownerText || current.files.length !== initial.files.length - removed
      || current.files.some((entry, index) => entry.name !== initial.files[index + removed].name
        || !same(entry.info, initial.files[index + removed].info))) return false;
    signal?.throwIfAborted();
    await unlink(join(path, file.name));
    removed++;
    // Only our successful unlink may make an otherwise-expired directory fresh.
    expectedDirectory = await lstat(path);
    if (!expectedDirectory.isDirectory() || expectedDirectory.dev !== initial.directory.dev
      || expectedDirectory.ino !== initial.directory.ino) return false;
  }
  if ((await readdir(path)).length !== 0 || !same(await lstat(path), expectedDirectory)) return false;
  await rmdir(path);
  return true;
}

/** Maintenance uses the same retention and ownership checks as explicit cleanup. */
export async function pruneLogs(logDir: string, maxAgeMs: number, signal?: AbortSignal): Promise<boolean> {
  try {
    const info = await lstat(logDir).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (!info?.isDirectory()) return true;
    const report = await manageStorage(logDir, { maxAgeMs, signal, apply: true });
    return !report.busy && ![report.logs, report.products, report.cache].some(item => item.skipped);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

const DAY = 86_400_000;
const LOG_BUDGET = 2 * 1024 ** 3;
const SWEEP_STAMP = ".xcodebug-storage-sweep";
const SWEEP_ATTEMPT = ".xcodebug-storage-attempt";
const RETRY_INTERVAL = 60 * 60_000;
export const STORAGE_RETENTION = 30 * DAY;

export async function manageStorage(logDir: string, options: {
  scope?: "logs" | "products" | "cache"; apply?: boolean; automatic?: boolean; maxAgeMs?: number;
  signal?: AbortSignal; protectedLogs?: ReadonlySet<string>;
} = {}) {
  const { apply = false, automatic = false, signal, scope } = options;
  const maxAgeMs = options.maxAgeMs ?? STORAGE_RETENTION;
  const report = { root: resolve(logDir), apply, busy: false, logs: storageBucket(), products: storageBucket(), cache: storageBucket() };
  signal?.throwIfAborted();
  const directory = await lstat(logDir).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!directory) return report;
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || (process.getuid && directory.uid !== process.getuid())) {
    throw new Error(`Storage cleanup requires a private xcodebug directory: ${logDir}`);
  }
  const root = await realpath(logDir);
  report.root = root;
  const stamp = join(root, SWEEP_STAMP), attempt = join(root, SWEEP_ATTEMPT);
  const maintenanceFile = async (path: string) => {
    const info = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (info && (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== directory.uid)) {
      throw new Error(`Cannot trust the storage maintenance stamp: ${path}`);
    }
    return info;
  };
  const touchMaintenance = async (path: string) => {
    signal?.throwIfAborted();
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = await handle.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== directory.uid) throw new Error(`Cannot trust storage maintenance stamp: ${path}`);
      const time = new Date(Date.now());
      await handle.utimes(time, time);
      return await handle.stat();
    } finally { await handle.close(); }
  };
  const due = async () => {
    const now = Date.now(), previous = await maintenanceFile(stamp);
    if (previous && previous.mtimeMs >= now - DAY) {
      const disk = await statfs(root).catch(() => undefined);
      if (!disk || disk.bavail * disk.bsize >= 10 * 1024 ** 3 || previous.mtimeMs >= now - RETRY_INTERVAL) return false;
    }
    const pending = await maintenanceFile(attempt);
    return !pending || pending.mtimeMs < now - RETRY_INTERVAL;
  };
  if (automatic && apply && !await due()) return report;
  const now = Date.now(), cutoff = now - maxAgeMs;
  let attempted: Stats | undefined, swept = false, completed = false;
  const sweep = async () => {
    if (automatic && apply && !await due()) return report;
    if (automatic && apply) attempted = await touchMaintenance(attempt);
    swept = true;
    const logBase = (path: string) => basename(path).replace(/(\.log)\.\d+$/, "$1");
    const protectedProducts = new Set<string>(), protectedFiles = new Set<string>(), captureFiles = new Set<string>();
    if (scope !== "cache") {
      const logRoots = new Set([root, resolve(logDir)]);
      const protectBuild = async (build: { source?: string; appPath: string; logFile?: string }) => {
        const product = resolve(dirname(build.appPath));
        const owned = build.source !== "prebuilt" && dirname(product) === root && PRODUCT_DIRECTORY.test(basename(product));
        if (owned) protectedProducts.add(product);
        if (!build.logFile) return;
        const parent = dirname(build.logFile);
        if (!logRoots.has(parent) && !productLogName(root, build)) {
          if (!isAbsolute(build.logFile)) return;
          // Logs without a matching product suffix still need proof that the alias points here.
          const actual = await realpath(parent).catch(error => {
            if (!["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) throw error;
          });
          if (actual !== root) return;
          logRoots.add(parent);
        }
        protectedFiles.add(basename(build.logFile));
      };
      for (const build of await referencedBuilds(root)) await protectBuild(build);
      for (const path of options.protectedLogs ?? []) captureFiles.add(logBase(path));
      for (const run of retainedRuns(root)) {
        const pending = !isSettledRun(run);
        if (run.build && (run.build.source !== "prebuilt" || pending)) await protectBuild(run.build);
        if (pending) {
          for (const path of [run.logFile, ...run.logFiles]) captureFiles.add(logBase(path));
          if (run.crashReport) protectedFiles.add(basename(run.crashReport));
        }
      }
      const entries = [];
      const links = { logs: new Set<string>(), products: new Set<string>() };
      for (const name of await readdir(root)) {
        signal?.throwIfAborted();
        const path = join(root, name);
        const product = PRODUCT_DIRECTORY.test(name), log = OWN_LOG.test(name);
        const launchResult = name.startsWith(".xcodebug-launch-") && name.length > ".xcodebug-launch-".length;
        const diagnostics = DIAGNOSTIC_DIRECTORY.test(name);
        if (product ? scope === "logs" : scope === "products" || (!log && !launchResult && !diagnostics)) continue;
        const bucket = product ? report.products : report.logs;
        try {
          const info = await lstat(path);
          if (info.uid !== directory.uid || (log ? !info.isFile() : !info.isDirectory())) continue;
          const bytes = log ? allocatedBytes(info) : await storageBytes(path, signal, product ? links.products : links.logs);
          bucket.bytes += bytes;
          entries.push({ name, path, product, log, launchResult, diagnostics, bucket, info, bytes });
        } catch { signal?.throwIfAborted(); bucket.skipped++; }
      }
      let logBytes = entries.reduce((total, entry) => total + (entry.log && /^(?:console|syslog)-/.test(entry.name) ? entry.bytes : 0), 0);
      for (const { name, path, product, log, launchResult, diagnostics, bucket, info, bytes } of entries.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs)) {
        signal?.throwIfAborted();
        const capture = log && /^(?:console|syslog)-/.test(name);
        const buildLog = log && /^(?:build|pod-install)-/.test(name);
        const age = product ? Math.min(maxAgeMs, DAY)
          : buildLog && options.maxAgeMs === undefined ? 14 * DAY : maxAgeMs;
        const expired = info.mtimeMs < now - age;
        const pressure = capture && logBytes > LOG_BUDGET && info.mtimeMs < now - DAY;
        if ((product ? protectedProducts.has(path) : protectedFiles.has(name) || captureFiles.has(logBase(path))) || (!expired && !pressure)) {
          bucket.protected++;
          continue;
        }
        try {
          const eligible = async () => {
            if (!same(await lstat(path), info)) return false;
            if (product) {
              if (apply && (await referencedBuilds(root)).some(build => resolve(dirname(build.appPath)) === path)) return false;
              return pruneBuildProduct(path, now - age, apply, signal);
            }
            if (launchResult) return pruneLaunchResult(path, cutoff, apply, signal);
            if (diagnostics) return pruneDiagnosticBundle(path, cutoff, apply, signal);
            if (apply) {
              signal?.throwIfAborted();
              await unlink(path);
            }
            return true;
          };
          const removed = product && !(osType() === "Windows_NT" && !apply)
            ? await withStorageLock(path, signal, eligible, () => false) : await eligible();
          if (!removed) { bucket.protected++; continue; }
          bucket.eligible++;
          bucket.eligibleBytes += bytes;
          if (apply) { bucket.removed++; bucket.removedBytes += bytes; }
          if (capture) logBytes -= bytes;
        } catch { signal?.throwIfAborted(); bucket.skipped++; }
      }
      if (!scope || scope === "logs") pruneRunHistory(root, maxAgeMs, { apply, signal, bucket: report.logs });
    }
    return report;
  };
  try {
    const result = apply ? await withStorageLock(root, signal, sweep, () => ({ ...report, busy: true })) : await sweep();
    if (result.busy || !swept) return result;
    // Cache walks and recursive eviction must not hold the lock used by log readers.
    if (scope !== "logs" && scope !== "products") report.busy = !await pruneBuildCaches(root, cutoff, signal, apply, report.cache);
    if (automatic && apply && !report.busy && ![report.logs, report.products, report.cache].some(item => item.skipped)) {
      await withStorageLock(root, signal, () => touchMaintenance(stamp));
      completed = true;
    }
    return report;
  } finally {
    if (attempted && (completed || report.busy || (signal?.aborted && signal.reason?.name !== "TimeoutError"))) {
      try {
        const current = await maintenanceFile(attempt);
        if (current && same(current, attempted)) await unlink(attempt);
      } catch (error) { console.error("[xcodebug] storage retry marker cleanup failed:", error); }
    }
  }
}

export function describeStorage(report: Awaited<ReturnType<typeof manageStorage>>, scope?: "logs" | "products" | "cache"): string {
  const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  return [`Xcodebug storage · ${report.root}`,
    ...(["logs", "products", "cache"] as const).filter(key => !scope || key === scope).map(key => {
      const item = report[key];
      return `${key}: ${size(item.bytes)} · ${item.eligible} eligible (${size(item.eligibleBytes)})${report.apply ? ` · ${item.removed} removed (${size(item.removedBytes)})` : ""} · ${item.protected} retained · ${item.skipped} skipped`;
    }),
    ...(report.busy ? ["Storage is busy; no protected work was interrupted."] : []),
    report.apply ? "Sizes are estimates; shared filesystem blocks may remain allocated." : "Preview only. No files removed. Use apply=true to remove eligible items.",
    ...(!scope || scope === "cache" ? ["Evicting build caches can slow the next compilation; saved reusable Apps are separate."] : []),
  ].join("\n");
}

/** Recursive size of a file or directory, in bytes. */
async function sizeOf(path: string): Promise<number> {
  const info = await stat(path);
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? await sizeOf(child) : (await stat(child)).size;
  }
  return total;
}

export interface ArchiveQueryOptions {
  start?: string;
  end?: string;
  processName?: string;
  grep?: string;
  limit?: number;
}

/** Pull the device's unified log for the last `ageSeconds` into a logarchive. */
export async function pullArchive(
  deviceUdid: string,
  options: { ageSeconds: number; workDir: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<ArchiveResult> {
  const started = Date.now();
  const stamp = timestamp();
  const tarPath = join(options.workDir, `device-log-${stamp}.tar`);
  const archivePath = join(options.workDir, `device-log-${stamp}.logarchive`);
  await mkdir(dirname(tarPath), { recursive: true });

  const pull = await runCommand(
    "idevicesyslog",
    ["-u", deviceUdid, "archive", tarPath, "--age-limit", String(options.ageSeconds)],
    { timeoutMs: options.timeoutMs ?? 300_000, maxBytes: 2_000_000, signal: options.signal },
  );
  if (pull.code !== 0) {
    return {
      ok: false,
      tarPath,
      durationMs: Date.now() - started,
      message: `archive pull failed (exit ${pull.code}): ${(pull.stderr || pull.stdout).trim().slice(0, 300)}`,
    };
  }

  await mkdir(archivePath, { recursive: true });
  const untar = await runCommand("tar", ["-xf", tarPath, "-C", archivePath], {
    timeoutMs: 180_000,
    maxBytes: 200_000,
  });
  if (untar.code !== 0) {
    return {
      ok: false,
      tarPath,
      durationMs: Date.now() - started,
      message: `archive extract failed (exit ${untar.code}): ${(untar.stderr || untar.stdout).trim().slice(0, 300)}`,
    };
  }

  return {
    ok: true,
    archivePath,
    tarPath,
    durationMs: Date.now() - started,
    message: `archive ready (${((Date.now() - started) / 1000).toFixed(1)}s)`,
  };
}

/** Read a window out of a pulled archive. */
export async function queryArchive(
  archivePath: string,
  options: ArchiveQueryOptions,
): Promise<{ ok: boolean; lines: string[]; message: string }> {
  const args = ["show", "--archive", archivePath, "--style", "compact"];
  if (options.start) args.push("--start", options.start);
  if (options.end) args.push("--end", options.end);
  if (options.processName) args.push("--predicate", `process == "${options.processName}"`);

  const result = await runCommand("log", args, { timeoutMs: 300_000, maxBytes: 20_000_000 });
  if (result.code !== 0) {
    return {
      ok: false,
      lines: [],
      message: `log show failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`,
    };
  }

  let lines = result.stdout.split("\n").filter((line) => line.trim().length > 0);
  // Drop the "Timestamp Ty Process[PID:TID]" header line.
  if (lines.length > 0 && lines[0]?.startsWith("Timestamp")) lines = lines.slice(1);
  const grep = options.grep;
  if (grep) lines = lines.filter((line) => line.includes(grep));
  const limit = options.limit ?? 500;
  const total = lines.length;
  const kept = lines.slice(-limit);
  return {
    ok: true,
    lines: kept,
    message: `${kept.length} line(s)${total > kept.length ? ` (${total - kept.length} older omitted)` : ""}`,
  };
}
