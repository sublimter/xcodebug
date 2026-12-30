/**
 * One live log capture: a long-running child process whose stdout/stderr is
 * normalized into an indexed ring buffer, mirrored to a log file, and read
 * back through a cursor so the agent can fetch only what is new.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, createReadStream, createWriteStream, fstatSync, openSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rmdir, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { combineSignals, timestamp } from "./exec.ts";

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const MAX_BUFFER_LINES = 20_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_LOG_FILES = 3;
const MAX_DRAIN_MS = 2_000;

export const MAX_READ_LINES = 5_000;

export type CaptureMode = "console" | "syslog";

// Keep preview metadata out of JSONL and on-disk evidence.
export const DIAGNOSTIC_LINE = Symbol("xcodebug diagnostic");

export interface LogLine {
  index: number;
  at: number;
  stream: "out" | "err";
  text: string;
  [DIAGNOSTIC_LINE]?: true;
}

/** A line as a search returns it: one read back from disk has no stream. */
export type FoundLine = Pick<LogLine, "index" | "at" | "text"> & Partial<Pick<LogLine, "stream">>;

type LineRange = { first: number; last: number };

export interface EvidenceSearch {
  lines: FoundLine[];
  cursor: number;
  total: number;
  evicted: number;
  missing: number;
  coverageGaps?: readonly CaptureGap[];
}

export interface LogSegment {
  path: string;
  offset: number;
  index: number;
  dev: number;
  ino: number;
}

export interface CaptureGap {
  after: number;
  startedAt: number;
  resumedAt?: number;
  resumesAfter?: number;
}

export interface CaptureFileSnapshot {
  cursor: number;
  segments: Array<Pick<LogSegment, "path" | "offset" | "index">>;
  coverageGaps: readonly CaptureGap[];
  omitted: string[];
  files: Array<{ path: string; size: number; fd: number }>;
  close(): Promise<void>;
}

export interface CaptureInit {
  mode: CaptureMode;
  deviceId: string;
  deviceLabel: string;
  udid?: string;
  bundleId: string;
  processName?: string;
  installedAppPath?: string;
  /** App process id when known (launch); never the bridge pid. */
  appPid?: number;
  logDir: string;
  command: string;
  args: string[];
  /** Collect the native console launch's raw command result, outside the log stream. */
  collectLaunchResult?: boolean;
  /** Reuse an existing log file (used when auto-reconnecting a dropped bridge). */
  logFile?: string;
  /** How new lines are mirrored into the session; the reconnect path restarts it. */
  pushMode?: "context" | "wake";
}

export interface CaptureStatus {
  id: string;
  mode: CaptureMode;
  device: string;
  deviceId: string;
  udid?: string;
  bundleId: string;
  processName?: string;
  /** Bridge process id (devicectl/idevicesyslog). */
  pid?: number;
  /** App process id on the device, when known. */
  appPid?: number;
  running: boolean;
  exitCode?: number;
  signal?: string;
  startedAt: number;
  lineCount: number;
  droppedLines: number;
  cursor: number;
  logFile: string;
  /** Retained segments in chronological order; logFile is their stable base path. */
  logFiles: string[];
  commandLine: string;
  error?: string;
  relaunches: number;
  endReason?: string;
  crashReport?: string;
  terminationReason?: string;
}

function clean(text: string): string {
  return text.replace(ANSI, "").replace(/\r/g, "");
}

function clampLimit(limit: number | undefined): number {
  return Math.trunc(Math.min(Math.max(1, limit ?? 200), MAX_READ_LINES));
}

/** A filter is a substring, or a pattern when the caller asked for one. */
export function matchesFilter(text: string, filter: string | RegExp): boolean {
  if (typeof filter === "string") return text.includes(filter);
  if (!filter.global && !filter.sticky) return filter.test(text);
  const lastIndex = filter.lastIndex;
  filter.lastIndex = 0;
  const matched = filter.test(text);
  filter.lastIndex = lastIndex;
  return matched;
}

function sizeOnDisk(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

async function removeLaunchResultDirectory(path: string): Promise<void> {
  const directory = await lstat(path);
  if (!directory.isDirectory()) throw new Error("owned result path is not a real directory");
  const entries = (await readdir(path)).sort();
  if (entries.some(name => name !== "owner.json" && name !== "launch.json")) {
    throw new Error("owned result directory contains an unexpected entry");
  }
  const files = [];
  for (const name of entries) {
    const filePath = join(path, name);
    const file = await lstat(filePath);
    if (!file.isFile()) throw new Error("owned result payload is not a real file");
    files.push({ path: filePath, stat: file });
  }
  for (const file of files) {
    const currentDirectory = await lstat(path);
    const currentFile = await lstat(file.path);
    if (!currentDirectory.isDirectory() || currentDirectory.dev !== directory.dev || currentDirectory.ino !== directory.ino ||
        !currentFile.isFile() || currentFile.dev !== file.stat.dev || currentFile.ino !== file.stat.ino) {
      throw new Error("owned result path changed during cleanup");
    }
    await unlink(file.path);
  }
  await rmdir(path);
}

export class Capture {
  readonly id: string;
  readonly mode: CaptureMode;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly udid?: string;
  readonly bundleId: string;
  readonly processName?: string;
  installedAppPath?: string;
  /** App PID verified against this console bridge's evidence. */
  appPid?: number;
  readonly startedAt = Date.now();
  readonly logFile: string;

  readonly command: string;
  readonly launchArgs: string[];
  /** One owned native command result per bridge start; absent for generic captures. */
  launchResult?: Promise<string | undefined>;
  launchAcknowledged = false;
  /** PID in this bridge's NSLog headers. Null means the headers disagree. */
  consoleAppPid?: number | null;
  private readonly collectLaunchResult: boolean;
  private readonly launchAcknowledgement: string;
  private readonly consolePidPattern?: RegExp;
  private spawnedArgs: string[];
  private shuttingDown = false;
  private readonly startups = new Set<Promise<void>>();
  private readonly resultJobs = new Set<{ done: Promise<void>; cancel: () => void }>();
  /** Failed result removals survive reattachment and history eviction until session shutdown reports them. */
  launchResultCleanupErrors?: string[];
  /** Set when the user explicitly stops this capture, so auto-reconnect stays off. */
  stoppedByUser = false;
  /**
   * How this capture mirrors new lines into the session. Kept on the capture so
   * a reconnected bridge resumes the same push mode instead of going silent.
   */
  pushMode?: "context" | "wake";
  /** Log filter the push was started with, so a resume keeps it. */
  pushMatch?: string;
  /**
   * When the bridge last produced a line, in epoch ms.
   *
   * Lives on the capture, not on the push loop: a silence watchdog has to work
   * whether or not lines are being mirrored into the session, and `push=off`
   * never starts that loop. Initialised at construction so a bridge that never
   * emits anything still ages from a sane starting point.
   */
  lastLineAt = Date.now();
  /**
   * Times the console bridge was reattached. devicectl attaches a console only
   * by launching, so each one restarted the app and dropped its state.
   */
  relaunches = 0;
  /** Why the capture ended without being asked to. */
  endReason?: string;
  /** The crash report pulled from the device after the app died, if it left one. */
  crashReport?: string;
  terminationReason?: string;
  /** Bridge exit time before any stop, retained through drain and report collection. */
  naturalExitAt?: number;
  /**
   * Aborted when this capture is stopped, so an in-flight device probe returns
   * at once instead of running out its own timeout first.
   */
  readonly abort = new AbortController();
  private child: ChildProcess | undefined;
  private file: WriteStream | undefined;
  private readonly lines: Array<LogLine | undefined> = new Array(MAX_BUFFER_LINES);
  private head = 0;
  private lineCount = 0;
  private bufferBytes = 0;
  private droppedLines = 0;
  private cursor = 0;
  private coverageStart = 0;
  private bridgeGaps: CaptureGap[] = [];
  private buffered: { out: string; err: string } = { out: "", err: "" };
  private exitCode: number | undefined;
  private exitSignal: string | undefined;
  private error: string | undefined;
  private fileBytes = 0;
  private fileNumber = 0;
  private fileOrder = 0;
  private readonly logFiles = new Map<string, number>();
  private readonly fileIdentities = new Map<string, { dev: number; ino: number }>();
  /** Encoded end offsets distinguish retained diagnostics from unfinished writes after reconnect. */
  private readonly diagnosticIndices = new Map<string, Map<number, number>>();
  private readonly segmentBytes = new Map<string, number>();
  /** Only overwriting an existing segment invalidates an in-flight disk scan. */
  private readonly fileVersions = new Map<string, number>();
  /**
   * Where each run of consecutively indexed lines starts on disk. The files
   * carry no index and have holes - a rotated segment is overwritten, and a
   * write that fails takes its lines with it - so a line's index is only
   * recoverable per run.
   */
  private runs: Array<{ path: string; offset: number; index: number }> = [];
  /** The segment being written, and where its next run starts once a line arrives. */
  private segment = "";
  private opened: { path: string; offset: number } | undefined;
  /** True while lines are appended with the bridge down, which is one run. */
  private appending = false;
  private readonly files = new Set<WriteStream>();
  private readonly blockedFiles = new Set<WriteStream>();
  private readonly exitListeners = new Set<(code: number | undefined, signal: string | undefined) => void>();
  private readonly processExitListeners = new Set<(code: number | undefined, signal: string | undefined) => void>();
  private readonly lineListeners = new Set<(line: LogLine) => void>();
  private readonly segmentListeners = new Set<() => void>();

  constructor(init: CaptureInit) {
    this.id = `${init.mode}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    this.mode = init.mode;
    this.deviceId = init.deviceId;
    this.deviceLabel = init.deviceLabel;
    this.udid = init.udid;
    this.bundleId = init.bundleId;
    this.processName = init.processName;
    this.installedAppPath = init.installedAppPath;
    this.appPid = init.appPid;
    this.pushMode = init.pushMode;
    this.command = init.command;
    this.launchArgs = init.args;
    this.collectLaunchResult = init.mode === "console" && init.collectLaunchResult === true;
    this.launchAcknowledgement = `Launched application with ${this.bundleId} bundle identifier.`;
    if (this.collectLaunchResult && this.processName) {
      const name = this.processName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      this.consolePidPattern = new RegExp(
        String.raw`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+(?:[+-]\d{4})? ${name}\[([1-9]\d*):\d+\](?: |$)`,
      );
    }
    this.spawnedArgs = this.launchArgs;
    this.logFile =
      init.logFile ?? `${init.logDir}/${init.mode}-${init.bundleId}-${timestamp()}-${this.id.slice(-8)}.log`;
  }

  get logSegments(): LogSegment[] {
    return this.runs.flatMap(segment => {
      const identity = this.fileIdentities.get(segment.path);
      return identity ? [{ ...segment, ...identity }] : [];
    });
  }

  get retainedLogFiles(): string[] {
    return [...this.logFiles].sort((a, b) => a[1] - b[1]).map(([path]) => path);
  }

  get coverageGaps(): readonly CaptureGap[] {
    return this.bridgeGaps;
  }

  onLogSegments(listener: () => void): () => void {
    this.segmentListeners.add(listener);
    return () => { this.segmentListeners.delete(listener); };
  }

  private changedSegments(): void {
    for (const listener of this.segmentListeners) {
      try { listener(); } catch { /* Recording metadata must not interrupt capture. */ }
    }
  }

  /** Pin complete queued log lines; appending or rotating later cannot change this snapshot. */
  async snapshotLogFiles(signal?: AbortSignal): Promise<CaptureFileSnapshot> {
    signal?.throwIfAborted();
    const { cursor, coverageGaps } = this;
    const segments = this.runs.slice();
    const paths = new Set(segments.map(run => run.path));
    if (this.segment && (this.file || this.logFiles.has(this.segment))) paths.add(this.segment);
    const candidates = [...paths].map(path => ({ path, version: this.fileVersions.get(path),
      size: this.segmentBytes.get(path) ?? 0 }));
    const files: CaptureFileSnapshot["files"] = [];
    const omitted: string[] = [];
    const close = async () => {
      for (const { fd } of files.splice(0)) closeSync(fd);
    };
    const pending = new Set(candidates);
    const pin = (final = false): void => {
      for (const candidate of pending) {
        const { path, version, size } = candidate;
        const expected = version === this.fileVersions.get(path) ? this.fileIdentities.get(path) : undefined;
        if (!expected && !final && version === this.fileVersions.get(path)) continue;
        pending.delete(candidate);
        if (!expected) {
          omitted.push("capture segment changed before it could be pinned");
          continue;
        }
        let fd: number | undefined;
        try {
          fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const info = fstatSync(fd);
          if (!info.isFile() || (process.getuid && info.uid !== process.getuid())) {
            omitted.push("capture segment is not a regular owned file");
            continue;
          }
          if (expected.dev !== info.dev || expected.ino !== info.ino) {
            omitted.push("capture segment changed before it could be pinned");
            continue;
          }
          files.push({ path, fd, size });
          fd = undefined;
        } catch (error) {
          if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "EIO"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          omitted.push("capture segment unavailable");
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
    };
    let pinError: unknown;
    // A writer still opening can be pinned as soon as its identity is published.
    const unsubscribe = this.onLogSegments(() => {
      try { pin(); } catch (error) { pinError = error; }
    });
    try {
      pin();
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), MAX_DRAIN_MS);
      try {
        await this.flushLogWrites(signal ? combineSignals([signal, deadline.signal]) : deadline.signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (!deadline.signal.aborted) throw error;
        omitted.push("capture writes did not drain before the snapshot deadline");
      } finally {
        clearTimeout(timer);
      }
      signal?.throwIfAborted();
      if (pinError) throw pinError;
      pin(true);
      for (const file of files) {
        const { size } = fstatSync(file.fd);
        if (size < file.size) omitted.push("capture segment has incomplete writes");
        file.size = Math.min(file.size, size);
      }
      files.sort((a, b) => candidates.findIndex(file => file.path === a.path) - candidates.findIndex(file => file.path === b.path));
      return { cursor, segments, coverageGaps, files, omitted, close };
    } catch (error) {
      await close();
      throw error;
    } finally {
      unsubscribe();
    }
  }

  private async flushLogWrites(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const clearBarriers: Array<() => void> = [];
    const writes = [...this.files].map(file => {
      if (file.destroyed || file.writableFinished) return Promise.resolve();
      if (file.writableEnded) return finished(file, { cleanup: true, signal }).catch(() => {});
      return new Promise<void>(resolve => {
        const done = (): void => { file.off("close", done); resolve(); };
        file.once("close", done);
        clearBarriers.push(() => { file.off("close", done); });
        file.write("", done);
      });
    });
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.all(writes),
        new Promise<never>((_, reject) => {
          if (!signal) return;
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
      signal?.throwIfAborted();
    } finally {
      if (onAbort) signal!.removeEventListener("abort", onAbort);
      for (const clear of clearBarriers) clear();
    }
  }

  /** Remain live until the pipes and file writes drain, or their deadline expires. */
  get running(): boolean {
    return this.child !== undefined;
  }

  /** Identity uncertainty invalidates evidence since the last verified checkpoint. */
  interruptCoverage(at = Date.now(), after = this.cursor): void {
    // A transport reconnect inside the uncertain interval did not verify the app's identity.
    let keep = this.bridgeGaps.length;
    while (keep > 0) {
      const gap = this.bridgeGaps[keep - 1];
      if (gap.resumesAfter !== undefined && gap.resumesAfter <= after) break;
      after = Math.min(gap.after, after);
      at = Math.min(gap.startedAt, at);
      keep--;
    }
    const retained = this.bridgeGaps.slice(Math.max(0, keep - 63), keep);
    retained.push({ after, startedAt: Math.max(at, retained.at(-1)?.resumedAt ?? at) });
    this.bridgeGaps = retained;
    this.changedSegments();
  }

  confirmCoverage(at = Date.now(), after = this.cursor): boolean {
    const gap = this.bridgeGaps.at(-1);
    if (!gap || gap.resumedAt !== undefined || !this.running || this.stoppedByUser) return false;
    this.coverageStart = after;
    this.bridgeGaps = [...this.bridgeGaps.slice(0, -1), { ...gap, resumedAt: at, resumesAfter: after }];
    return true;
  }

  /** A continuous bridge interval cannot start before this exclusive cursor. */
  get coverageSince(): number {
    const gap = this.bridgeGaps.at(-1);
    return gap && gap.resumedAt === undefined ? Infinity : this.coverageStart;
  }

  get starting(): boolean {
    return this.startups.size > 0;
  }

  get processExited(): boolean {
    return this.child
      ? this.child.exitCode !== null || this.child.signalCode !== null
      : this.exitCode !== undefined || this.exitSignal !== undefined;
  }

  /** Clear the terminal state so start() can attach a fresh bridge. */
  resetForReconnect(): void {
    this.exitCode = undefined;
    this.exitSignal = undefined;
    this.error = undefined;
    this.endReason = undefined;
    this.crashReport = undefined;
    this.terminationReason = undefined;
    this.naturalExitAt = undefined;
    this.buffered = { out: "", err: "" };
    // A fresh bridge starts its silence clock now, or the watchdog would see the
    // gap it just repaired and immediately restart the new bridge too.
    this.lastLineAt = Date.now();
  }

  /** Observe process exit before the pipes and writers finish draining. */
  onProcessExit(listener: (code: number | undefined, signal: string | undefined) => void): () => void {
    this.processExitListeners.add(listener);
    return () => this.processExitListeners.delete(listener);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  onExit(listener: (code: number | undefined, signal: string | undefined) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** Subscribe to every new line. Used by the wait primitive instead of polling. */
  onLine(listener: (line: LogLine) => void): () => void {
    this.lineListeners.add(listener);
    return () => this.lineListeners.delete(listener);
  }

  start(signal?: AbortSignal): Promise<void> {
    if (this.shuttingDown) return Promise.resolve();
    let resolveStartup!: () => void;
    const startup = new Promise<void>(resolve => { resolveStartup = resolve; });
    this.startups.add(startup);
    const operation = this.startRun(signal);
    const complete = (): void => {
      this.startups.delete(startup);
      resolveStartup();
    };
    void operation.then(complete, complete);
    return operation;
  }

  private async startRun(signal?: AbortSignal): Promise<void> {
    let resultDir: string | undefined;
    let resolveResult: ((raw: string | undefined) => void) | undefined;
    let resolveCleanup: (() => void) | undefined;
    let resultJob: { done: Promise<void>; cancel: () => void } | undefined;
    let collecting = false;
    const resultAbort = this.collectLaunchResult ? new AbortController() : undefined;
    if (resultAbort) {
      // Node 20's Promise API requires an executor; it has no withResolvers().
      this.launchResult = new Promise((resolve) => { resolveResult = resolve; });
      resultJob = {
        done: new Promise(resolve => { resolveCleanup = resolve; }),
        cancel: () => resultAbort.abort(),
      };
      this.resultJobs.add(resultJob);
    }
    const result = this.launchResult;
    // Exit diagnosis outlives stop/reconnect; only session shutdown cancels its read.
    const collectResult = async (): Promise<void> => {
      if (!resolveResult || !resultAbort || collecting) return;
      collecting = true;
      let raw: string | undefined;
      let onAbort: (() => void) | undefined;
      try {
        if (resultDir && !resultAbort.signal.aborted) {
          raw = await Promise.race([
            readFile(join(resultDir, "launch.json"), { encoding: "utf8", signal: resultAbort.signal }).catch(() => undefined),
            new Promise<undefined>(resolve => {
              onAbort = () => resolve(undefined);
              resultAbort.signal.addEventListener("abort", onAbort, { once: true });
              if (resultAbort.signal.aborted) onAbort();
            }),
          ]);
        }
      } catch {
        // A killed console or failed spawn may never produce a command result.
      } finally {
        if (onAbort) resultAbort.signal.removeEventListener("abort", onAbort);
        if (resultDir) await removeLaunchResultDirectory(resultDir).catch(error => {
          const detail = `launch result cleanup failed: ${resultDir}: ${error instanceof Error ? error.message : String(error)}`;
          (this.launchResultCleanupErrors ??= []).push(detail);
          if (this.launchResult !== result) return;
          this.error = this.error ? `${this.error}; ${detail}` : detail;
        });
        resolveResult(resultAbort.signal.aborted ? undefined : raw);
        if (resultJob) this.resultJobs.delete(resultJob);
        resolveCleanup?.();
      }
    };
    let child: ChildProcess;
    try {
      await mkdir(dirname(this.logFile), { recursive: true });
      signal?.throwIfAborted();
      if (this.stoppedByUser || this.shuttingDown) { await collectResult(); return; }
      let args = this.launchArgs;
      if (this.collectLaunchResult) {
        resultDir = await mkdtemp(join(dirname(this.logFile), ".xcodebug-launch-"));
        signal?.throwIfAborted();
        if (this.stoppedByUser || this.shuttingDown) { await collectResult(); return; }
        await writeFile(join(resultDir, "owner.json"), JSON.stringify({
          kind: "xcodebug.launch-result", version: 1, pid: process.pid, createdAt: Date.now(),
        }), { mode: 0o600, flag: "wx" });
        signal?.throwIfAborted();
        if (this.stoppedByUser || this.shuttingDown) { await collectResult(); return; }
        const consoleIndex = args.indexOf("--console");
        const separatorIndex = args.indexOf("--");
        const index = consoleIndex >= 0 ? consoleIndex : separatorIndex >= 0 ? separatorIndex : args.length;
        args = args.slice();
        args.splice(index, 0, "--json-output", join(resultDir, "launch.json"));
      }
      this.openFile(true);
      this.spawnedArgs = args;
      child = spawn(this.command, args, { stdio: ["ignore", "pipe", "pipe"] });
      if (resultAbort) {
        this.appPid = undefined;
        this.consoleAppPid = undefined;
        this.launchAcknowledged = false;
      }
      this.coverageStart = this.cursor;
      this.child = child;
      if (this.mode === "syslog" && this.bridgeGaps.length === 0) {
        this.bridgeGaps = [{ after: this.cursor, startedAt: Date.now() }];
        this.changedSegments();
      }
    } catch (error) {
      await collectResult();
      throw error;
    }
    let finishing = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const drainAbort = new AbortController();
    const complete = (code: number | undefined, signal: string | undefined): void => {
      if (this.child !== child) return;
      clearTimeout(drainTimer);
      this.exitCode = code;
      this.exitSignal = signal;
      this.child = undefined;
      if ((this.naturalExitAt !== undefined || !this.stoppedByUser) &&
          (this.bridgeGaps.at(-1)?.resumedAt !== undefined || this.bridgeGaps.length === 0)) {
        this.bridgeGaps = [...this.bridgeGaps.slice(-63), { after: this.cursor, startedAt: this.naturalExitAt ?? Date.now() }];
      }
      for (const listener of this.exitListeners) {
        try {
          listener(code, signal);
        } catch {
          // A listener must never break capture teardown.
        }
      }
    };
    const beginDrain = (code: number | undefined, signal: string | undefined): void => {
      if (this.child !== child || drainTimer) return;
      drainTimer = setTimeout(() => {
        this.error = `log drain timed out after ${MAX_DRAIN_MS}ms; pending logs may be truncated`;
        finishing = true;
        this.file = undefined;
        for (const file of this.files) file.destroy();
        this.files.clear();
        this.blockedFiles.clear();
        child.stdout?.destroy();
        child.stderr?.destroy();
        this.flush("out");
        this.flush("err");
        drainAbort.abort();
        complete(code, signal);
      }, MAX_DRAIN_MS);
    };
    const finish = (code: number | undefined, signal: string | undefined): void => {
      if (this.child !== child || finishing) return;
      finishing = true;
      beginDrain(code, signal);
      const writes = [...this.files].map((file) => {
        const done = finished(file, { cleanup: true, signal: drainAbort.signal }).catch(() => {});
        if (!file.writableEnded) file.end();
        return done;
      });
      this.file = undefined;
      void Promise.all(writes).then(() => complete(code, signal));
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (this.child === child) this.consume("out", chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (this.child === child) this.consume("err", chunk);
    });
    child.on("error", (error: Error) => {
      void collectResult();
      if (this.child !== child) return;
      this.error = error.message;
      this.pushDiagnostic(`failed to start: ${error.message}`);
      finish(undefined, undefined);
    });
    // `close` can itself wait forever while a backed-up writer pauses the pipes.
    child.on("exit", (code, signal) => {
      void collectResult();
      if (this.child !== child) return;
      if (!this.stoppedByUser) this.naturalExitAt = Date.now();
      beginDrain(code ?? undefined, signal ?? undefined);
      for (const listener of this.processExitListeners) {
        try { listener(code ?? undefined, signal ?? undefined); } catch {
          // A listener must never break capture teardown.
        }
      }
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return;
      this.flush("out");
      this.flush("err");
      finish(code ?? undefined, signal ?? undefined);
    });
    // A ChildProcess exists before exec succeeds; spawning does not prove device coverage.
    await new Promise<void>((resolve, reject) => {
      const spawned = (): void => { child.off("error", failed); resolve(); };
      const failed = (error: Error): void => { child.off("spawn", spawned); reject(error); };
      child.once("spawn", spawned);
      child.once("error", failed);
    });
  }

  private forgetFileRuns(path: string, through = this.cursor): void {
    this.runs = this.runs.filter(run => run.path !== path || run.index > through);
    const diagnostics = this.diagnosticIndices.get(path);
    if (diagnostics) {
      for (const index of diagnostics.keys()) if (index <= through) diagnostics.delete(index);
      if (diagnostics.size === 0) this.diagnosticIndices.delete(path);
    }
    this.fileVersions.set(path, (this.fileVersions.get(path) ?? 0) + 1);
    this.fileIdentities.delete(path);
    this.logFiles.delete(path);
  }

  private reconcileAppend(path: string, size: number, through: number, replaced: boolean): void {
    if (replaced) {
      this.forgetFileRuns(path, through);
      return;
    }
    // Queued bytes can exceed EOF after a write failure. Keep the readable prefix.
    this.runs = this.runs.filter(run => run.path !== path || run.index > through || run.offset < size);
    const diagnostics = this.diagnosticIndices.get(path);
    if (diagnostics) for (const [index, end] of diagnostics) if (index <= through && end > size) diagnostics.delete(index);
    this.fileVersions.set(path, (this.fileVersions.get(path) ?? 0) + 1);
  }

  private openFile(append: boolean): void {
    const path = this.fileNumber === 0 ? this.logFile : `${this.logFile}.${this.fileNumber}`;
    const replacing = !append && this.runs.some(run => run.path === path);
    if (replacing) {
      // Unlink instead of truncating so pinned readers retain the original inode.
      try { unlinkSync(path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      this.forgetFileRuns(path);
    }
    this.segment = path;
    const previousSize = this.segmentBytes.get(path) ?? 0;
    const offset = append ? sizeOnDisk(path) : 0;
    this.opened = { path, offset };
    this.fileBytes = offset;
    this.segmentBytes.set(path, offset);
    this.appending = false;
    const file = createWriteStream(path, { flags: append ? "a" : replacing ? "wx" : "w", mode: 0o600 });
    this.file = file;
    this.files.add(file);
    const order = ++this.fileOrder;
    const version = this.fileVersions.get(path);
    const beforeOpen = this.cursor;
    file.once("open", (fd: number) => {
      if (!this.files.has(file) || file.destroyed || this.fileVersions.get(path) !== version) return;
      if (order > (this.logFiles.get(path) ?? -1)) {
        try {
          const { dev, ino, size } = fstatSync(fd);
          const previous = this.fileIdentities.get(path);
          if (append && previous && (previous.dev !== dev || previous.ino !== ino || size < previousSize)) {
            this.reconcileAppend(path, size, beforeOpen, previous.dev !== dev || previous.ino !== ino);
          }
          // An append may open a different file than the one used for its provisional offset.
          if (append && size !== offset) {
            const delta = size - offset;
            if (this.file === file && this.opened) this.opened.offset += delta;
            this.runs = this.runs.map(run => run.path === path && run.index > beforeOpen ? { ...run, offset: run.offset + delta } : run);
            const diagnostics = this.diagnosticIndices.get(path);
            if (diagnostics) for (const [index, end] of diagnostics) if (index > beforeOpen) diagnostics.set(index, end + delta);
            if (this.file === file) this.fileBytes += delta;
            this.segmentBytes.set(path, this.segmentBytes.get(path)! + delta);
            if (this.fileVersions.get(path) === version) this.fileVersions.set(path, (version ?? 0) + 1);
          }
          this.fileIdentities.set(path, { dev, ino });
          this.logFiles.set(path, order);
          this.changedSegments();
        } catch (error) {
          file.destroy(error as Error);
        }
      }
    });
    file.on("error", (error: Error) => {
      if (!this.files.has(file)) return;
      this.error = `log write failed: ${error.message}`;
      if (this.file === file) this.file = undefined;
    });
    file.on("drain", () => {
      this.blockedFiles.delete(file);
      this.resume();
    });
    file.on("close", () => {
      this.files.delete(file);
      this.blockedFiles.delete(file);
      this.resume();
    });
  }

  private resume(): void {
    if (this.blockedFiles.size > 0) return;
    this.child?.stdout?.resume();
    this.child?.stderr?.resume();
  }

  private consume(stream: "out" | "err", chunk: string): void {
    const pending = this.buffered[stream] + chunk;
    const parts = pending.split("\n");
    this.buffered[stream] = parts.pop() ?? "";
    for (const part of parts) this.pushLine(stream, part);
    if (this.buffered[stream].length * 2 > MAX_FILE_BYTES) {
      this.error = `unterminated log line exceeded ${MAX_FILE_BYTES} UTF-16 bytes; capture stopped; incomplete line discarded`;
      this.buffered[stream] = "";
      this.bridgeGaps = [...this.bridgeGaps.slice(-63), { after: this.cursor, startedAt: Date.now() }];
      this.pushDiagnostic(this.error);
      this.changedSegments();
      (stream === "out" ? this.child?.stdout : this.child?.stderr)?.destroy();
      this.stop(false);
    }
  }

  private flush(stream: "out" | "err"): void {
    const rest = this.buffered[stream];
    this.buffered[stream] = "";
    if (rest.trim().length > 0) this.pushLine(stream, rest);
  }

  pushDiagnostic(message: string): void {
    this.pushLine("err", `[xcodebug] ${message.replace(/\r\n?|\n/g, "\\n")}`, true);
  }

  pushLine(stream: "out" | "err", raw: string, diagnostic = false): void {
    const text = clean(raw);
    if (text.trim().length === 0) return;
    const line: LogLine = { index: ++this.cursor, at: Date.now(), stream, text };
    let segmentsChanged = false;
    let written = false;
    if (diagnostic) line[DIAGNOSTIC_LINE] = true;
    if (this.child && this.collectLaunchResult && !diagnostic) {
      if (stream === "out" && text === this.launchAcknowledgement) {
        this.launchAcknowledged = true;
      } else if (this.consoleAppPid !== null) {
        const match = this.consolePidPattern?.exec(text);
        if (match) {
          const pid = Number(match[1]);
          if (Number.isSafeInteger(pid) && pid !== this.consoleAppPid) {
            this.consoleAppPid = this.consoleAppPid === undefined ? pid : null;
            if (this.consoleAppPid === null) this.appPid = undefined;
          }
        }
      }
    }
    const gap = this.bridgeGaps.at(-1);
    if (this.child && !diagnostic && stream === "out") {
      if (this.mode === "syslog" && text === `[disconnected:${this.udid ?? this.deviceId}]`) {
        if (!gap || gap.resumedAt !== undefined) {
          this.bridgeGaps = [...this.bridgeGaps.slice(-63), { after: line.index, startedAt: line.at }];
          segmentsChanged = true;
        }
      } else if (gap && gap.resumedAt === undefined &&
          (this.mode === "syslog" ? text === `[connected:${this.udid ?? this.deviceId}]`
            : text === this.launchAcknowledgement)) {
        segmentsChanged = this.confirmCoverage(line.at, line.index);
      }
    }
    // Every line proves the bridge is alive, whether or not it is being pushed.
    this.lastLineAt = line.at;
    // UTF-16 size is a conservative text bound even on engines storing Latin-1.
    const bytes = text.length * 2;
    if (bytes <= MAX_BUFFER_BYTES) {
      while (this.lineCount === MAX_BUFFER_LINES || this.bufferBytes + bytes > MAX_BUFFER_BYTES) {
        const oldest = this.lines[this.head]!;
        this.bufferBytes -= oldest.text.length * 2;
        this.lines[this.head] = undefined;
        this.head = (this.head + 1) % MAX_BUFFER_LINES;
        this.lineCount -= 1;
        this.droppedLines += 1;
      }
      this.lines[(this.head + this.lineCount) % MAX_BUFFER_LINES] = line;
      this.lineCount += 1;
      this.bufferBytes += bytes;
    } else {
      // Still deliver and write an oversized line, without retaining it in memory.
      this.droppedLines += 1;
    }
    const encoded = `${new Date(line.at).toISOString()} ${line.text}\n`;
    if (this.file) {
      const size = Buffer.byteLength(encoded);
      if (this.fileBytes > 0 && this.fileBytes + size > MAX_FILE_BYTES) {
        this.file.end();
        this.fileNumber = (this.fileNumber + 1) % MAX_LOG_FILES;
        this.fileBytes = 0;
        try { this.openFile(false); } catch (error) {
          this.error = `log write failed: ${(error as Error).message}`;
          this.file = undefined;
          this.opened = undefined;
        }
      }
      const file = this.file;
      if (file) {
        if (this.opened) {
          this.runs.push({ ...this.opened, index: line.index });
          segmentsChanged = true;
          this.opened = undefined;
        }
        this.fileBytes += size;
        this.segmentBytes.set(this.segment, this.fileBytes);
        if (!file.write(encoded)) {
          this.blockedFiles.add(file);
          this.child?.stdout?.pause();
          this.child?.stderr?.pause();
        }
        written = true;
      }
    } else if (!this.child && this.segment) {
      // The bridge is down and its file is closed. What is said meanwhile - why
      // it ended, each reattach - is what explains the rest of the log, so it
      // goes to disk too. Only a few lines arrive in this state.
      try {
        const fd = openSync(this.segment, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const info = fstatSync(fd);
          if (!info.isFile()) throw new Error("log is not a regular file");
          const { dev, ino, size } = info;
          const previous = this.fileIdentities.get(this.segment);
          const priorSize = this.segmentBytes.get(this.segment);
          const replaced = previous && (previous.dev !== dev || previous.ino !== ino);
          if (replaced || (priorSize !== undefined && size < priorSize)) {
            this.reconcileAppend(this.segment, size, this.cursor, replaced === true);
            segmentsChanged = true;
          }
          appendFileSync(fd, encoded);
          written = true;
          if (!this.appending || replaced || size !== this.segmentBytes.get(this.segment)) {
            this.runs.push({ path: this.segment, offset: size, index: line.index });
            this.fileIdentities.set(this.segment, { dev, ino });
            this.logFiles.set(this.segment, ++this.fileOrder);
            segmentsChanged = true;
          }
          this.segmentBytes.set(this.segment, size + Buffer.byteLength(encoded));
          this.appending = true;
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        this.error = `log write failed: ${(error as Error).message}`;
        this.appending = false;
      }
    }
    if (diagnostic && written) {
      const indices = this.diagnosticIndices.get(this.segment) ?? new Map<number, number>();
      indices.set(line.index, this.segmentBytes.get(this.segment)!);
      this.diagnosticIndices.set(this.segment, indices);
    }
    if (segmentsChanged) this.changedSegments();
    for (const listener of this.lineListeners) {
      try {
        listener(line);
      } catch {
        // A listener must never break capture.
      }
    }
  }

  /** Stop the bridge. SIGKILL keeps the app alive; SIGTERM lets devicectl forward termination. */
  stop(terminateApp: boolean): void {
    // Ordinary cleanup must not interrupt a pending SIGTERM. Shutdown still reaps the bridge.
    if (this.stoppedByUser && !this.shuttingDown) return;
    this.stoppedByUser = true;
    this.abort.abort();
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    if (terminateApp && this.mode === "console") {
      child.kill("SIGTERM");
    } else {
      child.kill("SIGKILL");
    }
  }

  /** Join every retained per-start result task, including old reconnect results. */
  async waitForLaunchResults(): Promise<void> {
    await Promise.all([...this.resultJobs].map(job => job.done));
  }

  /** Session exit cancels diagnostics as well as the bridge, unlike ordinary stop. */
  shutdown(timeoutMs = 3_000): Promise<boolean> {
    this.shuttingDown = true;
    this.stop(false);
    for (const job of this.resultJobs) job.cancel();
    return new Promise(resolve => {
      let settled = false;
      let unsubscribe = (): void => {};
      const done = (cleaned: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        if (!cleaned) {
          const detail = `capture shutdown timed out after ${timeoutMs}ms; resource cleanup remains pending`;
          this.error = this.error ? `${this.error}; ${detail}` : detail;
        }
        resolve(cleaned);
      };
      const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
      timer.unref();
      const drained = this.running
        ? new Promise<void>(resolve => { unsubscribe = this.onExit(() => resolve()); })
        : Promise.resolve();
      void Promise.all([Promise.all([...this.startups]), this.waitForLaunchResults(), drained]).then(() => done(true));
    });
  }

  /**
   * Kill the bridge for a restart, without touching `stoppedByUser`.
   *
   * `stop()` records the user's intent, so a silence watchdog must not use it:
   * doing so let an internal restart clear a stop the user had just requested.
   * This only tears the process down; the caller reattaches.
   */
  restartBridge(): void {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    child.kill("SIGKILL");
  }

  /** A signal that fires when this capture is stopped. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (!this.running) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (exited: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(exited);
      };
      const unsubscribe = this.onExit(() => done(true));
      const timer = setTimeout(() => done(false), Math.max(1_000, timeoutMs));
    });
  }

  private after(index: number, first = 0): number {
    let end = this.lineCount;
    while (first < end) {
      const middle = Math.floor((first + end) / 2);
      if (this.lines[(this.head + middle) % MAX_BUFFER_LINES]!.index <= index) first = middle + 1;
      else end = middle;
    }
    return first;
  }

  read(options: { since?: number; until?: number; limit?: number; grep?: string | RegExp; streams?: Array<"out" | "err"> }): {
    lines: LogLine[];
    cursor: number;
    total: number;
    /** Lines after `since` that the buffer has already dropped. */
    evicted: number;
  } {
    const since = Math.max(0, options.since ?? 0);
    const limit = clampLimit(options.limit);
    const { grep, streams } = options;
    const cursor = Math.min(this.cursor, options.until ?? this.cursor);
    const first = this.after(since);
    const last = this.after(cursor, first);
    // Oversized lines can leave holes inside the ring, not just before it.
    const evicted = Math.max(0, cursor - since - (last - first));
    const lines: LogLine[] = [];
    if (!grep && (!streams || streams.length === 0)) {
      for (let i = Math.max(first, last - limit); i < last; i++) {
        lines.push(this.lines[(this.head + i) % MAX_BUFFER_LINES]!);
      }
      return { lines, cursor, total: last - first, evicted };
    }
    let total = 0;
    for (let i = last - 1; i >= first; i--) {
      const line = this.lines[(this.head + i) % MAX_BUFFER_LINES]!;
      if (streams && streams.length > 0 && !streams.includes(line.stream)) continue;
      if (grep && !matchesFilter(line.text, grep)) continue;
      total += 1;
      if (lines.length < limit) lines.push(line);
    }
    lines.reverse();
    return { lines, cursor, total, evicted };
  }

  /**
   * `read` with a filter, extended to disk for every hole in the ring, including
   * oversized lines between retained entries. `missing` counts lines neither
   * memory nor any retained file holds any more.
   */
  async search(options: {
    since?: number; until?: number; limit?: number; grep?: string | RegExp; signal?: AbortSignal;
    excludeDiagnostics?: boolean;
    /** Sorted, disjoint inclusive windows, intersected with (since, until]. */
    ranges?: readonly LineRange[];
  }, retry = true): Promise<EvidenceSearch> {
    const { grep, signal, excludeDiagnostics } = options;
    signal?.throwIfAborted();
    const since = Math.max(0, options.since ?? 0);
    const cursor = Math.min(this.cursor, options.until ?? this.cursor);
    const ranges = options.ranges ?? [{ first: since + 1, last: cursor }];
    const limit = clampLimit(options.limit);
    const lines: FoundLine[] = [];
    const holes: LineRange[] = [];
    let total = 0, evicted = 0;
    const addHole = (first: number, last: number): void => {
      holes.push({ first, last });
      evicted += last - first + 1;
    };
    let i = this.after(cursor) - 1;
    // Walk the windows and the ring together, keeping only the newest matches.
    for (let window = ranges.length - 1; window >= 0; window--) {
      const first = Math.max(since + 1, ranges[window].first);
      let last = Math.min(cursor, ranges[window].last);
      if (last < first) continue;
      while (i >= 0) {
        const line = this.lines[(this.head + i) % MAX_BUFFER_LINES]!;
        if (line.index < first) break;
        i--;
        if (line.index > last) continue;
        if (line.index < last) addHole(line.index + 1, last);
        last = line.index - 1;
        if ((!excludeDiagnostics || !line[DIAGNOSTIC_LINE]) && (grep === undefined || matchesFilter(line.text, grep))) {
          total++;
          if (lines.length < limit) lines.push(line);
        }
      }
      if (last >= first) addHole(first, last);
    }
    lines.reverse();
    const read = { lines, cursor, total, evicted, coverageGaps: this.coverageGaps };
    if (!evicted) return { ...read, missing: 0 };
    holes.reverse();
    let older: FoundLine[] = [];
    let covered = 0;
    const runs = [...this.runs];
    const versions = new Map(runs.map((run) => [run.path, this.fileVersions.get(run.path) ?? 0]));
    // A reader reaching EOF before queued writes finish must not advance the
    // cursor past those matches. Flush a barrier after this snapshot's writes;
    // later producer output does not extend the snapshot or delay the barrier.
    await this.flushLogWrites(signal);
    let hole = 0;
    for (const [position, run] of runs.entries()) {
      signal?.throwIfAborted();
      while (hole < holes.length && holes[hole].last < run.index) hole++;
      if (hole === holes.length || run.index > holes.at(-1)!.last) break;
      const next = runs[position + 1];
      if (next && next.index <= holes[hole].first) continue;
      const end = Math.min(holes.at(-1)!.last, next ? next.index - 1 : cursor);
      let index = run.index;
      let pending = "";
      let handle: FileHandle | undefined;
      try {
        const expected = this.fileIdentities.get(run.path);
        if (!expected || (this.fileVersions.get(run.path) ?? 0) !== versions.get(run.path)) continue;
        handle = await open(run.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await handle.stat();
        if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino ||
            (process.getuid && info.uid !== process.getuid())) continue;
        const endOffset = next?.path === run.path ? Math.min(info.size, next.offset) : info.size;
        if (run.offset >= endOffset) continue;
        signal?.throwIfAborted();
        const stream = createReadStream(run.path, {
          fd: handle,
          encoding: "utf8",
          start: run.offset,
          end: endOffset - 1,
          signal,
        });
        for await (const chunk of stream) {
          signal?.throwIfAborted();
          const parts = (pending + chunk).split("\n");
          pending = parts.pop() ?? "";
          for (const raw of parts) {
            if (index > end) break;
            while (hole < holes.length && holes[hole].last < index) hole++;
            if (hole < holes.length && index >= holes[hole].first) {
              covered += 1;
              const space = raw.indexOf(" ");
              const text = raw.slice(space + 1);
              if ((!excludeDiagnostics || !this.diagnosticIndices.get(run.path)?.has(index)) && (grep === undefined || matchesFilter(text, grep))) {
                total += 1;
                older.push({ index, at: Date.parse(raw.slice(0, space)), text });
                if (older.length >= limit * 2 + 64) older = older.slice(-limit);
              }
            }
            index += 1;
          }
          if (index > end || hole === holes.length) break;
        }
      } catch {
        signal?.throwIfAborted();
        // A run that cannot be read back stays counted in `missing`.
      } finally {
        await handle?.close();
      }
    }
    signal?.throwIfAborted();
    // Opening a new segment is harmless; only replacement of a file actually
    // included in this snapshot can relabel bytes with the wrong indices.
    if ([...versions].some(([path, version]) => (this.fileVersions.get(path) ?? 0) !== version)) {
      return retry ? this.search(options, false) : { ...read, missing: read.evicted };
    }
    return {
      lines: [...older, ...read.lines].sort((a, b) => a.index - b.index).slice(-limit),
      cursor: read.cursor,
      total,
      evicted: read.evicted,
      missing: read.evicted - covered,
      coverageGaps: read.coverageGaps,
    };
  }

  status(): CaptureStatus {
    return {
      id: this.id,
      mode: this.mode,
      device: this.deviceLabel,
      deviceId: this.deviceId,
      udid: this.udid,
      bundleId: this.bundleId,
      processName: this.processName,
      pid: this.pid,
      appPid: this.appPid,
      running: this.running,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      startedAt: this.startedAt,
      lineCount: this.cursor,
      droppedLines: this.droppedLines,
      cursor: this.cursor,
      logFile: this.logFile,
      logFiles: this.retainedLogFiles,
      commandLine: [this.command, ...this.spawnedArgs].join(" "),
      error: this.error,
      relaunches: this.relaunches,
      endReason: this.endReason,
      crashReport: this.crashReport,
      terminationReason: this.terminationReason,
    };
  }
}
