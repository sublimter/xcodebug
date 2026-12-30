import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { allocatedBytes, productLogName, storageBucket, type StorageBucket } from "./build-cache.ts";
import type { Capture, CaptureGap, LogSegment } from "./capture.ts";

const MAX_ENDED_RUNS = 100;
const RECORD_NAME = /^((?:console|syslog)-[a-z\d]+-[a-f\d]{8})\.json$/;
const TEMP_NAME = /^\.(?:console|syslog)-[a-z\d]+-[a-f\d]{8}\.[a-f\d-]{36}\.tmp$/;
const VERDICT_NAME = /^((?:console|syslog)-[a-z\d]+-[a-f\d]{8})\.verdict\.json$/;
const EVIDENCE_NAME = /^((?:console|syslog)-[a-z\d]+-[a-f\d]{8})\.evidence\.json$/;
const MAX_SAVED_SEGMENTS = 512;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const text = Type.String();
const number = Type.Integer();
const optionalText = Type.Optional(text);
const optionalNumber = Type.Optional(number);
const strict = { additionalProperties: false };
const verdict = Type.Optional(Type.Enum([
  "passed", "cancelled", "command_timed_out", "command_failed", "app_crashed", "log_assertion_failed", "evidence_incomplete",
]));
const Command = Type.Object({
  label: text, sha256: text, startedAt: number, endedAt: optionalNumber, exitCode: optionalNumber,
  durationMs: optionalNumber, timedOut: Type.Optional(Type.Boolean()), cancelled: Type.Optional(Type.Boolean()),
  verdict,
}, strict);
const Build = Type.Object({
  source: Type.Enum(["built", "reused", "prebuilt"]), appPath: text, scheme: optionalText,
  workspace: optionalText, project: optionalText, configuration: optionalText, product: optionalText,
  logFile: optionalText, gitHead: optionalText, fingerprint: optionalText,
}, strict);
const RecordSchema = Type.Object({
  version: Type.Literal(1), captureId: text, ownerPid: number, ownerStartTime: optionalNumber, mode: Type.Enum(["console", "syslog"]),
  role: Type.Enum(["primary", "companion"]), primaryCaptureId: text, companionCaptureId: optionalText,
  device: text, deviceId: text, udid: optionalText, bundleId: text, processName: optionalText, appPid: optionalNumber,
  projectRoot: text, gitHead: optionalText, fingerprint: optionalText, build: Type.Optional(Build),
  logFile: text, logFiles: Type.Array(text), startedAt: number, updatedAt: number, endedAt: optionalNumber,
  state: Type.Enum(["starting", "running", "reconnecting", "stopping", "ended", "interrupted"]), running: Type.Boolean(),
  relaunches: number, naturalExitAt: optionalNumber, exitCode: optionalNumber, signal: optionalText, endReason: optionalText,
  crashStatus: Type.Optional(Type.Enum(["pending", "found", "unavailable", "cancelled"])),
  terminationReason: optionalText, crashReport: optionalText, command: Type.Optional(Command),
}, strict);

const Segment = Type.Object({ path: text, offset: number, index: number, dev: number, ino: number }, strict);
const Gap = Type.Object({ after: number, startedAt: number, resumedAt: optionalNumber, resumesAfter: optionalNumber }, strict);
const Evidence = Type.Object({ updatedAt: number, cursor: number, segments: Type.Array(Segment, { maxItems: MAX_SAVED_SEGMENTS }),
  coverageGaps: Type.Optional(Type.Array(Gap, { maxItems: 64 })) }, strict);
export type RunRecord = Static<typeof RecordSchema> & { evidence?: { cursor: number; segments: LogSegment[]; coverageGaps?: readonly CaptureGap[] } };
type RunCommand = Static<typeof Command>;
const VerdictRecord = Type.Object({
  sha256: text, startedAt: number, endedAt: number, verdict,
}, strict);
export type RunIdentity = Pick<RunRecord, "projectRoot" | "gitHead" | "fingerprint" | "build" | "udid"> & { primaryCaptureId?: string };
type Update = Partial<Pick<RunRecord, "state" | "endReason" | "companionCaptureId" | "command" | "crashStatus">>;
interface HistoryQuery { captureId?: string; device?: string; bundleId?: string; limit?: number }

/** Only a recognized tool and subcommand may become display text. Arguments and shell output stay out of history. */
export function commandIdentity(command: string, startedAt: number): RunCommand {
  const match = /^\s*(?:cd\s+(?:[\w./~-]+|'[\w ./~-]+'|"[\w ./~-]+")\s*&&\s*)?(npm|npx|pnpm|yarn|bun|node|xcodebuild|swift|make|cargo|go|pytest|python3?|sh|bash|exit)(?=\s|$)(?:\s+(run|test|build|check|exec|lint|verify)(?=\s|$))?/.exec(command);
  return { label: match ? [match[1], match[2]].filter(Boolean).join(" ") : "shell command",
    sha256: createHash("sha256").update(command).digest("hex"), startedAt };
}

function privateToUser(info: Stats): boolean {
  return (process.getuid === undefined || info.uid === process.getuid()) && (info.mode & 0o077) === 0;
}

function runDirectory(logDir: string, create = false): string | undefined {
  const path = join(logDir, "runs");
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isDirectory() || !privateToUser(info)) throw new Error(`Run history requires a private directory owned by the current user: ${path}`);
  return path;
}
let selfStartTime: number | undefined;
function processStartTime(pid: number): number | undefined {
  if (pid === process.pid && selfStartTime !== undefined) return selfStartTime;
  const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 2_000 });
  if (result.status !== 0) return undefined;
  const value = Date.parse(result.stdout.trim());
  if (!Number.isFinite(value)) return undefined;
  if (pid === process.pid) selfStartTime = value;
  return value;
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writePrivateJSON(dir: string, captureId: string, filename: string, value: unknown): void {
  const temp = join(dir, `.${captureId}.${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(value));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(dir, filename));
    syncDirectory(dir);
  } catch (error) {
    removeIfPresent(temp);
    throw error;
  }
}

/** Keep the v1 record readable by old clients with strict field validation. */
function writeRecord(logDir: string, record: RunRecord, previous?: RunRecord): void {
  const dir = runDirectory(logDir, true)!;
  const { command, evidence, ...fields } = record;
  const { verdict, ...legacyCommand } = command ?? {};
  if (verdict && command?.endedAt !== undefined && command !== previous?.command) {
    const { sha256, startedAt, endedAt } = command;
    writePrivateJSON(dir, record.captureId, `${record.captureId}.verdict.json`, { sha256, startedAt, endedAt, verdict });
  }
  writePrivateJSON(dir, record.captureId, `${record.captureId}.json`, { ...fields, command: command && legacyCommand });
  if (evidence) writePrivateJSON(dir, record.captureId, `${record.captureId}.evidence.json`, { ...evidence, updatedAt: record.updatedAt });
}

function readPrivateJSON(path: string, maxBytes = 128 * 1024): { value: unknown; info: Stats } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || !privateToUser(info) || info.size > maxBytes) return;
    return { value: JSON.parse(readFileSync(fd, "utf8")), info };
  } catch (error) {
    if (!(error instanceof SyntaxError) && !["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readRecord(dir: string, id: string, metadataOnly = false): { run: RunRecord; info: Stats } | undefined {
  const entry = readPrivateJSON(join(dir, `${id}.json`));
  const run = entry?.value;
  if (!entry || !Check(RecordSchema, run) || run.captureId !== id || run.ownerPid <= 0 || run.ownerPid > 0x7fffffff ||
      Math.abs(run.startedAt) > 8.64e15) return undefined;
  if (metadataOnly) return { run, info: entry.info };
  if (run.command && run.command.endedAt !== undefined && run.command.verdict === undefined) {
    try {
      const extension = readPrivateJSON(join(dir, `${id}.verdict.json`))?.value;
      if (Check(VerdictRecord, extension) && extension.sha256 === run.command.sha256 &&
          extension.startedAt === run.command.startedAt && extension.endedAt === run.command.endedAt) {
        run.command.verdict = extension.verdict;
      }
    } catch {
      // An unreadable verdict must not hide a valid v1 record.
    }
  }
  return { run: { ...run, evidence: savedEvidence(dir, id, run.updatedAt) }, info: entry.info };
}

function savedEvidence(dir: string, id: string, updatedAt: number): RunRecord["evidence"] {
  try {
    const value = readPrivateJSON(join(dir, `${id}.evidence.json`), MAX_EVIDENCE_BYTES)?.value;
    if (!Check(Evidence, value) || value.updatedAt !== updatedAt || !Number.isSafeInteger(value.cursor) || value.cursor < 0) return;
    let index = 0;
    for (const segment of value.segments) {
      if (segment.index <= index || segment.index > value.cursor || segment.offset < 0 ||
          !Number.isSafeInteger(segment.offset)) return;
      index = segment.index;
    }
    return { cursor: value.cursor, segments: value.segments, coverageGaps: value.coverageGaps };
  } catch {
    // An unreadable index cannot hide the v1 record or its retained logs.
    return undefined;
  }
}

export function isSettledRun(run: RunRecord): boolean {
  return run.state === "interrupted" || (run.state === "ended" && run.crashStatus !== "pending" &&
    (run.command === undefined || run.command.endedAt !== undefined));
}

function observedState(run: RunRecord): RunRecord {
  if (isSettledRun(run)) return run;
  let reason: string | undefined;
  if (run.ownerPid !== process.pid) {
    try { process.kill(run.ownerPid, 0); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") reason = "server exited before recording capture end";
      else if (code !== "EPERM") return run;
    }
  }
  if (!reason && run.ownerStartTime !== undefined) {
    const currentStart = processStartTime(run.ownerPid);
    if (currentStart !== undefined && currentStart !== run.ownerStartTime) reason = "server process was replaced";
  }
  if (!reason) return run;
  return { ...run, state: "interrupted", running: false, endReason: run.endReason ?? reason,
    crashStatus: run.crashStatus === "pending" ? "cancelled" : run.crashStatus };
}

function newestFirst(a: RunRecord, b: RunRecord): number {
  return b.startedAt - a.startedAt || b.captureId.localeCompare(a.captureId);
}

function availableRuns(dir: string, captureId?: string, metadataOnly = false): Array<{ run: RunRecord; info: Stats; path: string }> {
  const records = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const id = RECORD_NAME.exec(file.name)?.[1];
    if (!file.isFile() || !id || (captureId !== undefined && id !== captureId)) continue;
    const path = join(dir, file.name);
    const entry = readRecord(dir, id, metadataOnly);
    if (entry) records.push({ ...entry, path, run: observedState(entry.run) });
  }
  return records.sort((a, b) => newestFirst(a.run, b.run));
}

/** Unlike a history query, maintenance must see every active channel, including older ones. */
export function retainedRuns(logDir: string): RunRecord[] {
  const dir = runDirectory(logDir);
  if (!dir) return [];
  const runs = [];
  for (const name of readdirSync(dir)) {
    const id = RECORD_NAME.exec(name)?.[1];
    if (!id) continue;
    const entry = readRecord(dir, id, true);
    if (!entry) throw new Error(`Cannot establish ownership of capture ${id}.`);
    runs.push(observedState(entry.run));
  }
  return runs;
}

interface HistoryFile { path: string; info: Stats; remove: boolean; parent?: string }

function planRunHistory(logDir: string, maxAgeMs: number, bucket: StorageBucket, signal?: AbortSignal) {
  const files: HistoryFile[] = [], removed = new Set<string>();
  const dir = runDirectory(logDir);
  if (!dir) return { files, removed };
  const cutoff = Date.now() - maxAgeMs;
  let ended = 0;
  for (const { run, info, path } of availableRuns(dir, undefined, true)) {
    signal?.throwIfAborted();
    const remove = isSettledRun(run) && (ended++ >= MAX_ENDED_RUNS || info.mtimeMs < cutoff);
    files.push({ path, info, remove });
    if (remove) removed.add(path);
  }
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!file.isFile()) continue;
    const sidecar = VERDICT_NAME.exec(file.name) ?? EVIDENCE_NAME.exec(file.name);
    if (!sidecar && !TEMP_NAME.test(file.name)) continue;
    try {
      const path = join(dir, file.name), info = lstatSync(path, { throwIfNoEntry: false });
      if (!info?.isFile() || !privateToUser(info)) continue;
      const parent = sidecar ? join(dir, `${sidecar[1]}.json`) : undefined;
      const remove = info.mtimeMs < cutoff && (!parent || removed.has(parent) || !lstatSync(parent, { throwIfNoEntry: false }));
      files.push({ path, info, remove, parent });
    } catch { signal?.throwIfAborted(); bucket.skipped++; }
  }
  return { files, removed };
}

/** Two-argument callers still apply retention; cleanup can preview the identical file plan. */
export function pruneRunHistory(logDir: string, maxAgeMs: number, options: {
  apply?: boolean; signal?: AbortSignal; bucket?: StorageBucket;
} = {}): StorageBucket {
  const { apply = true, signal } = options;
  const bucket = options.bucket ?? storageBucket();
  signal?.throwIfAborted();
  const { files, removed } = planRunHistory(logDir, maxAgeMs, bucket, signal);
  for (const { path, info, remove, parent } of files) {
    signal?.throwIfAborted();
    const bytes = allocatedBytes(info);
    bucket.bytes += bytes;
    if (!remove) { bucket.protected++; continue; }
    try {
      // Late crash/command updates replace records and sidecars atomically.
      const current = lstatSync(path, { throwIfNoEntry: false });
      if (!current?.isFile() || !privateToUser(current) || current.dev !== info.dev || current.ino !== info.ino ||
          current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs ||
          (parent && (apply || !removed.has(parent)) && lstatSync(parent, { throwIfNoEntry: false }))) {
        removed.delete(path);
        bucket.protected++;
        continue;
      }
      if (apply) { signal?.throwIfAborted(); unlinkSync(path); }
      bucket.eligible++;
      bucket.eligibleBytes += bytes;
      if (apply) { bucket.removed++; bucket.removedBytes += bytes; }
    } catch { signal?.throwIfAborted(); removed.delete(path); bucket.skipped++; }
  }
  return bucket;
}

function removeIfPresent(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

/** Build recovery needs metadata, not potentially large evidence indexes or live process checks. */
export function savedBuildRuns(logDir: string): RunRecord[] {
  const dir = runDirectory(logDir);
  if (!dir) return [];
  const runs: RunRecord[] = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const id = RECORD_NAME.exec(file.name)?.[1];
    if (!file.isFile() || !id) continue;
    try {
      const run = readRecord(dir, id, true)?.run;
      if (run?.role === "primary" && run.build?.source !== "prebuilt" && run.build?.product) runs.push(run);
    } catch { /* An unreadable old record cannot establish a reusable build. */ }
  }
  return runs.sort(newestFirst);
}

export function runHistoryResult(logDir: string, query: HistoryQuery): { text: string; runs: RunRecord[] } {
  const limit = query.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("history limit must be a positive integer");
  const dir = runDirectory(logDir);
  const device = query.device?.trim().toLowerCase();
  const runs = (dir ? availableRuns(dir, query.captureId) : []).map(entry => entry.run).filter(run =>
    (query.bundleId === undefined || run.bundleId === query.bundleId) &&
    (!device || [run.device, run.deviceId, run.udid].some(value => value?.toLowerCase() === device)),
  ).slice(0, Math.min(limit, MAX_ENDED_RUNS));
  let canonicalRoot: string | undefined;
  for (const { build } of runs) {
    if (!build?.logFile) continue;
    const name = productLogName(canonicalRoot ??= realpathSync(logDir), build);
    if (name) build.logFile = resolve(canonicalRoot, name);
  }
  const text = runs.map(run => [
    `${run.captureId} [${run.role}, ${run.state}] ${run.bundleId} on ${run.device} · ${new Date(run.startedAt).toISOString()}`,
    run.role === "companion" ? `primary ${run.primaryCaptureId}` : run.companionCaptureId && `companion ${run.companionCaptureId}`,
    run.build && `${run.build.source} ${run.build.scheme ?? run.build.appPath}${run.build.configuration ? ` (${run.build.configuration})` : ""}`,
    run.gitHead && `HEAD ${run.gitHead}`, run.fingerprint && `fingerprint ${run.fingerprint}`,
    run.build?.logFile && `build log ${run.build.logFile}`,
    run.command && `command ${run.command.label} [sha256 ${run.command.sha256}] ${run.command.exitCode !== undefined
      ? `exit ${run.command.exitCode}` : run.state === "interrupted" ? "outcome unknown (interrupted)" : "outcome pending"}${run.command.timedOut ? " (timed out)" : run.command.cancelled ? " (cancelled)" : ""}`,
    run.endReason, run.terminationReason, run.crashReport && `crash report ${run.crashReport}`,
    `logs ${(run.logFiles.length ? run.logFiles : [run.logFile]).join(", ")}`,
    run.evidence && `saved cursor ${run.evidence.cursor}`,
    !run.evidence?.coverageGaps || run.state !== "ended" ? "coverage unknown" : undefined,
    run.evidence?.coverageGaps?.length ? `${run.evidence.coverageGaps.length} recorded bridge interruption(s)` : undefined,
  ].filter(Boolean).join(" · ")).join("\n");
  return { runs, text: text || `No matching run records. Older captures with only a .log file can be read by path in ${logDir}.` };
}

export class RunHistory {
  private readonly records = new WeakMap<Capture, { logDir: string; run: RunRecord }>();
  private readonly maxAgeMs: number;

  constructor(maxAgeMs: number) { this.maxAgeMs = maxAgeMs; }

  begin(capture: Capture, logDir: string, identity: RunIdentity): void {
    const run: RunRecord = {
      ...identity, version: 1, captureId: capture.id, ownerPid: process.pid, ownerStartTime: processStartTime(process.pid), mode: capture.mode,
      role: identity.primaryCaptureId ? "companion" : "primary", primaryCaptureId: identity.primaryCaptureId ?? capture.id,
      deviceId: capture.deviceId, device: capture.deviceLabel, bundleId: capture.bundleId, processName: capture.processName,
      state: "starting", running: false, startedAt: capture.startedAt, updatedAt: capture.startedAt,
      relaunches: 0, logFile: capture.logFile, logFiles: [],
    };
    try {
      writeRecord(logDir, run);
    } catch (error) {
      console.error(`[xcodebug] run history unavailable for ${capture.id}:`, error);
      return;
    }
    this.records.set(capture, { logDir, run });
    capture.onLogSegments(() => this.update(capture));
    capture.onProcessExit(() => { if (!capture.stoppedByUser) this.update(capture, { state: "reconnecting" }); });
    capture.onExit(() => this.update(capture, { state: capture.stoppedByUser ? "ended" : "reconnecting" }));
  }

  update(capture: Capture, patch: Update = {}): void {
    const previous = this.records.get(capture);
    if (!previous) return;
    const { logDir, run } = previous;
    const status = capture.status();
    const state = run.state === "ended" ? "ended" : patch.state ?? run.state;
    // The live endReason can quote an arbitrary last log line. The archive stores only the diagnosis.
    const endReason = capture.endReason?.split("; last line before the bridge ended:", 1)[0] ?? run.endReason ?? patch.endReason;
    const next: RunRecord = { ...run, ...patch, state, running: state === "running", endReason,
      endedAt: run.endedAt ?? (state === "ended" ? Date.now() : undefined), appPid: status.appPid,
      exitCode: status.exitCode, signal: status.signal, logFiles: status.logFiles, relaunches: status.relaunches,
      evidence: { cursor: status.cursor, segments: capture.logSegments.slice(-MAX_SAVED_SEGMENTS), coverageGaps: capture.coverageGaps },
      naturalExitAt: capture.naturalExitAt, crashReport: status.crashReport, terminationReason: status.terminationReason,
    };
    if (JSON.stringify(run) === JSON.stringify(next)) return;
    const updated = { ...next, updatedAt: Math.max(Date.now(), run.updatedAt + 1) };
    try {
      writeRecord(logDir, updated, run);
      this.records.set(capture, { logDir, run: updated });
      if (state === "ended" && run.state !== state) pruneRunHistory(logDir, this.maxAgeMs);
    } catch (error) {
      // A full/unavailable history volume must not interrupt bridge teardown or diagnostics.
      console.error(`[xcodebug] run history update failed for ${capture.id}:`, error);
    }
  }

  stop(capture: Capture, endReason: string): void {
    this.update(capture, { endReason, state: capture.running || capture.starting ? "stopping" : "ended",
      ...(endReason === "session shutdown" && this.records.get(capture)?.run.crashStatus === "pending"
        ? { crashStatus: "cancelled" } : {}) });
  }
}
