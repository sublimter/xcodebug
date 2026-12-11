import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, lutimes, mkdtemp, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir, type as osType } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, asString, prepareLogDirectory, runCommand, withCommandLock } from "./exec.ts";

const CACHE_BUDGET = 20 * 1024 ** 3;

function isPrivateDirectory(info: Stats): boolean {
  return info.isDirectory() && (info.mode & 0o077) === 0 && (!process.getuid || info.uid === process.getuid());
}

async function cacheEntry(path: string): Promise<Stats | undefined> {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function fitsBudget(path: string, remaining: number, signal?: AbortSignal): Promise<number> {
  const pending = [path];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    signal?.throwIfAborted();
    const info = await lstat(current);
    signal?.throwIfAborted();
    remaining -= info.size;
    if (remaining < 0) return remaining;
    if (info.isDirectory()) {
      const entries = await readdir(current);
      signal?.throwIfAborted();
      for (const name of entries) pending.push(join(current, name));
    }
  }
  return remaining;
}

/** Returns false when another sweep already holds the maintenance lock. */
export async function pruneBuildCaches(logDir: string, cutoff: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const cache = join(logDir, ".xcodebug-build-cache");
  const parent = await cacheEntry(logDir);
  signal?.throwIfAborted();
  if (!parent || !isPrivateDirectory(parent)) return true;
  const directory = await cacheEntry(cache);
  signal?.throwIfAborted();
  if (!directory || !isPrivateDirectory(directory)) return true;
  // A second sweep would mistake the first sweep's locks for active builds.
  const completed = await withCacheLock(cache, signal, async () => {
    const entries: Array<{ root: string; lastUsed: number }> = [];
    for (const key of await readdir(cache)) {
      signal?.throwIfAborted();
      if (!/^[a-f0-9]{64}$/.test(key)) continue;
      const root = join(cache, key);
      const info = await cacheEntry(root);
      signal?.throwIfAborted();
      if (!info || !isPrivateDirectory(info)) continue;
      const products = await cacheEntry(join(root, "Products"));
      if (products && isPrivateDirectory(products)) entries.push({ root, lastUsed: products.mtimeMs });
    }
    entries.sort((a, b) => b.lastUsed - a.lastUsed);
    let remaining = CACHE_BUDGET;
    for (const { root, lastUsed } of entries) {
      signal?.throwIfAborted();
      try {
        await withCacheLock(root, signal, async () => {
          const paths = [join(root, "DerivedData"), join(root, "Products")];
          const [data, products] = await Promise.all(paths.map(cacheEntry));
          if (!products || !isPrivateDirectory(products) || products.mtimeMs !== lastUsed ||
              (data && (!data.isDirectory() || data.uid !== products.uid))) return;
          if (lastUsed >= cutoff) {
            let available = await fitsBudget(paths[1], remaining, signal);
            if (data && available >= 0) available = await fitsBudget(paths[0], available, signal);
            if (available >= 0) {
              remaining = available;
              return;
            }
          }
          // Keep the coordination directory stable for builders waiting on this key.
          for (const path of paths) {
            signal?.throwIfAborted();
            await rm(path, { recursive: true, force: true });
          }
        }, { onBusy: () => undefined, reclaimBefore: cutoff });
      } catch {
        signal?.throwIfAborted();
        // Unreadable or replaced caches are left alone.
      }
    }
    return true;
  }, { onBusy: () => false, startTime: await lockOwnerStartTime(process.pid, signal) });
  signal?.throwIfAborted();
  return completed;
}

const same = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino
  && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

let selfStartTime: number | undefined;

async function lockOwnerStartTime(pid: number, signal?: AbortSignal): Promise<number | undefined> {
  if (pid === process.pid && selfStartTime !== undefined) return selfStartTime;
  const result = await runCommand("/usr/bin/env", ["TZ=UTC", "LC_ALL=C", "/bin/ps", "-p", String(pid), "-o", "lstart="],
    { timeoutMs: 2_000, maxBytes: 1_024, signal });
  signal?.throwIfAborted();
  if (result.code !== 0 || result.truncated || result.timedOut) return undefined;
  const startTime = Date.parse(`${result.stdout.trim()} UTC`);
  if (!Number.isSafeInteger(startTime) || startTime <= 0) return undefined;
  if (pid === process.pid) selfStartTime = startTime;
  return startTime;
}

async function removeDeadLock(lock: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  let handle;
  try {
    const directory = await lstat(lock);
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 ||
        (process.getuid && directory.uid !== process.getuid())) {
      throw new Error(`Cannot trust the build cache lock: ${lock}`);
    }
    signal?.throwIfAborted();
    const names = await readdir(lock);
    signal?.throwIfAborted();
    if (names.length === 0) return true;
    if (names.length !== 1 || !/^owner-[a-f0-9-]{36}\.json$/.test(names[0])) {
      throw new Error(`Cannot trust the build cache lock owner: ${lock}`);
    }
    const path = join(lock, names[0]);
    const before = await lstat(path);
    if (!before.isFile() || before.size > 1_024 || (before.mode & 0o077) !== 0 || before.uid !== directory.uid) {
      throw new Error(`Cannot trust the build cache lock owner: ${path}`);
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!same(await handle.stat(), before)) return false;
    const bytes = Buffer.alloc(1_025);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (!same(await handle.stat(), before) || bytesRead !== before.size) return false;
    let owner: unknown;
    try { owner = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")); }
    catch { throw new Error(`Cannot read the build cache lock owner: ${path}`); }
    const record = owner as { kind?: unknown; version?: unknown; pid?: unknown; startTime?: unknown } | null;
    if (!record || typeof record !== "object" || Array.isArray(record) || record.kind !== "xcodebug.build-cache-lock" ||
        typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0 || record.pid > 2_147_483_647 ||
        (record.version === 1 ? Object.keys(record).length !== 3
          : record.version !== 2 || Object.keys(record).length !== 4 || typeof record.startTime !== "number" ||
            !Number.isSafeInteger(record.startTime) || record.startTime <= 0)) {
      throw new Error(`Cannot trust the build cache lock owner: ${path}`);
    }
    let dead = false;
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") return false;
      dead = code === "ESRCH";
    }
    if (!dead) {
      if (record.version !== 2) return false;
      const currentStartTime = await lockOwnerStartTime(record.pid, signal);
      if (currentStartTime === undefined || currentStartTime === record.startTime) return false;
    }
    if (!same(await lstat(path), before)) return false;
    signal?.throwIfAborted();
    // A delayed reclaimer can only unlink this owner's unique name.
    await unlink(path);
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function withBuildCache<T>(directory: string, signal: AbortSignal | undefined,
  work: (products: string) => Promise<T>, onWait?: () => void): Promise<T> {
  signal?.throwIfAborted();
  await prepareLogDirectory(directory);
  const root = await realpath(directory);
  return withCacheLock(root, signal, async () => {
    const products = join(root, "Products");
    await prepareLogDirectory(products);
    try { return await work(products); }
    finally {
      const now = new Date();
      await lutimes(products, now, now).catch(() => {});
    }
  }, { onWait });
}

export interface CachedBuild {
  fingerprint: string; appPath: string; product: string; logFile: string;
  gitHead?: string; bundleId?: string; executable?: string;
}

export interface BuildReceipt { build?: CachedBuild; toolchain?: string }
export const BUILD_RECEIPT_NAME = /^\.xcodebug-build-[a-f\d]{64}\.json(?:\.[a-f\d-]{36}\.tmp)?$/;

function receiptAddress(logDir: string, key: string) {
  const digest = createHash("sha256").update(key).digest("hex");
  return { digest, path: join(logDir, `.xcodebug-build-${digest}.json`) };
}

/** Undefined means no receipt; an empty receipt prevents recovery of an invalidated older build. */
export async function readBuildReceipt(logDir: string, key: string): Promise<BuildReceipt | undefined> {
  const { path, digest } = receiptAddress(logDir, key);
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 64 * 1024 ||
          (process.getuid && info.uid !== process.getuid())) return {};
      const value = asRecord(JSON.parse(await file.readFile("utf8")));
      const build = asRecord(value.build);
      const fingerprint = asString(build.fingerprint), appPath = asString(build.appPath);
      const product = asString(build.product), logFile = asString(build.logFile), toolchain = asString(value.toolchain);
      if (value.version !== 1 || value.key !== digest || !fingerprint || !appPath || !product || !logFile || !toolchain) return {};
      return { toolchain, build: { fingerprint, appPath, product, logFile,
        gitHead: asString(build.gitHead), bundleId: asString(build.bundleId) || undefined,
        executable: asString(build.executable) || undefined } };
    } finally { await file.close(); }
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    if (error instanceof SyntaxError || ["ELOOP", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
}

/** Omit build to invalidate a prior receipt before starting another build. */
export async function writeBuildReceipt(logDir: string, key: string, build?: CachedBuild, toolchain?: string, onlyIfMissing = false): Promise<void> {
  await prepareLogDirectory(logDir);
  const { path, digest } = receiptAddress(logDir, key);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, key: digest, build, toolchain }), { mode: 0o600, flag: "wx" });
    if (onlyIfMissing) {
      // Migration loses to any receipt published since the history check, including an invalidation.
      try { await link(temporary, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    } else await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function retainBuildReceipt(logDir: string, key: string, build: CachedBuild, legacyToolchain?: string): Promise<void> {
  if (legacyToolchain) await writeBuildReceipt(logDir, key, build, legacyToolchain, true);
  const now = new Date();
  await lutimes(dirname(build.appPath), now, now);
  await lutimes(receiptAddress(logDir, key).path, now, now);
}


export interface PodWorkspace {
  directory: string;
  stateFile: string;
}

export async function withPodWorkspace<T>(containerPath: string | undefined, signal: AbortSignal | undefined,
  work: (workspace?: PodWorkspace) => Promise<T>, onWait?: () => void): Promise<T> {
  if (!containerPath) return work();
  const directory = dirname(containerPath);
  try { if (!(await stat(join(directory, "Podfile"))).isFile()) return work(); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return work();
    throw error;
  }
  const canonical = await realpath(directory);
  const stateRoot = join(homedir(), ".xcodebug", "pods");
  const key = createHash("sha256").update(canonical).digest("hex");
  const root = join(stateRoot, key);
  await prepareLogDirectory(stateRoot);
  await prepareLogDirectory(root);
  const path = join(root, "workspace.lock");
  const lock = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await lock.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error(`Cannot trust the Pods workspace lock: ${path}`);
    }
    return await withCommandLock(lock.fd, async () => {
      const linux = osType() === "Linux";
      const command = linux ? "/usr/bin/flock" : "/usr/bin/lockf";
      const flags = linux ? ["-E", "75"] : ["-s"];
      const nonblocking = linux ? ["-n"] : ["-t", "0"];
      const acquire = (mode: string[]) => runCommand(command, [...flags, ...mode, "3"], {
        signal, timeoutMs: 0, workspaceLock: "acquire",
      });
      let result = await acquire(onWait ? nonblocking : []);
      if (result.code === 75 && onWait) {
        onWait();
        result = await acquire([]);
      }
      signal?.throwIfAborted();
      if (result.code !== 0) throw new Error(`Cannot acquire the Pods workspace lock (${result.code}): ${path}${result.stderr ? `\n${result.stderr.trim()}` : ""}`);
      // Closing our descriptor releases the lock only after its last inheriting child also closes it.
      // Older clients still coordinate through the directory lock.
      return withCacheLock(root, signal, () => work({ directory: canonical, stateFile: join(root, "sources") }),
        { onWait, startTime: await lockOwnerStartTime(process.pid, signal) });
    });
  } finally {
    await lock.close();
  }
}

async function withCacheLock<T>(root: string, signal: AbortSignal | undefined, work: () => Promise<T>, options: {
  onWait?: () => void;
  onBusy?: () => T;
  reclaimBefore?: number;
  startTime?: number;
} = {}): Promise<T> {
  signal?.throwIfAborted();
  const { onWait, onBusy, reclaimBefore = Infinity, startTime } = options;
  const lock = join(root, "lock");
  const temporary = await mkdtemp(join(root, ".lock-"));
  const owner = `owner-${randomUUID()}.json`;
  let acquired = false;
  try {
    signal?.throwIfAborted();
    const record = { kind: "xcodebug.build-cache-lock", version: startTime === undefined ? 1 : 2, pid: process.pid, startTime };
    await writeFile(join(temporary, owner), JSON.stringify(record), { mode: 0o600, flag: "wx" });
    let notified = false;
    for (;;) {
      signal?.throwIfAborted();
      try {
        // Rename publishes a complete owner and only replaces an empty directory.
        await rename(temporary, lock);
        acquired = true;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        if (onBusy && ((await cacheEntry(lock))?.mtimeMs ?? 0) >= reclaimBefore) return onBusy();
        if (await removeDeadLock(lock, signal)) continue;
        if (onBusy) return onBusy();
        if (!notified) { notified = true; onWait?.(); }
        await delay(100, undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    return await work();
  } finally {
    const directory = acquired ? lock : temporary;
    try {
      await unlink(join(directory, owner)).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      // The next owner atomically replaces the empty published directory.
      if (!acquired) await rmdir(directory);
    } catch (error) {
      console.error(`xcodebug build cache lock cleanup failed (${directory}): ${(error as Error).message}`);
    }
  }
}
