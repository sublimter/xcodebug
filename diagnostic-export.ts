import { constants, createReadStream, createWriteStream, read } from "node:fs";
import { chmod, lstat, mkdtemp, mkdir, open, realpath, rm, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { withStorageLock } from "./build-cache.ts";
import type { Capture, CaptureFileSnapshot } from "./capture.ts";
import { runCommand } from "./exec.ts";
import { runHistoryResult } from "./history.ts";

const MAX_ARTIFACT_BYTES = 160 * 1024 * 1024;
const OWN_ARTIFACT = /^(?:console|syslog|build|crash)-[^/]+\.(?:log(?:\.\d+)?|ips)$/;

type LineRange = { first: number; last: number };
type ArchiveRange = LineRange & { offset: number };
type RunCoverage = {
  cursor: number;
  segments: CaptureFileSnapshot["segments"];
  coverageGaps?: CaptureFileSnapshot["coverageGaps"];
  logFiles: Array<{ file: string; ranges: ArchiveRange[]; unindexedBytes: number }>;
};

function countArchivedLines(coverage: RunCoverage, path: string) {
  const spans = coverage.segments.flatMap((segment, position) => {
    if (segment.path !== path) return [];
    const next = coverage.segments[position + 1];
    return [{ first: segment.index, last: segment.index - 1, offset: segment.offset, indexedEnd: segment.offset,
      limit: next ? next.index - 1 : coverage.cursor, end: next?.path === path ? next.offset : Infinity }];
  });
  let offset = 0;
  let position = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const end = offset + chunk.length;
      while (position < spans.length && spans[position].offset < end) {
        const span = spans[position];
        const stop = Math.min(chunk.length, span.end - offset);
        let start = Math.max(0, span.offset - offset);
        while (start < stop && span.last < span.limit) {
          const newline = chunk.indexOf(10, start);
          if (newline < 0 || newline >= stop) break;
          span.last++;
          start = newline + 1;
          span.indexedEnd = offset + start;
        }
        if (span.end > end) break;
        position++;
      }
      offset = end;
      callback(null, chunk);
    },
  });
  return { stream, result: () => ({
    ranges: spans.filter(span => span.last >= span.first).map(({ first, last, offset }) => ({ first, last, offset })),
    unindexedBytes: offset - spans.reduce((bytes, span) => bytes + span.indexedEnd - span.offset, 0),
  }) };
}

function missingRanges(coverage: RunCoverage): LineRange[] {
  const ranges = coverage.logFiles.flatMap(file => file.ranges).sort((a, b) => a.first - b.first);
  const missing: LineRange[] = [];
  let first = 1;
  for (const range of ranges) {
    if (first < range.first) missing.push({ first, last: range.first - 1 });
    first = Math.max(first, range.last + 1);
  }
  if (first <= coverage.cursor) missing.push({ first, last: coverage.cursor });
  return missing;
}

export async function exportDiagnostics(logDir: string, captureId: string, includeLogs: boolean,
  signal?: AbortSignal, liveCaptures?: ReadonlyMap<string, Capture>) {
  signal?.throwIfAborted();
  // Pin parent aliases before locking. The final directory is opened with O_NOFOLLOW by the lock.
  const requested = resolve(logDir);
  const original = await lstat(requested).catch(error => {
    if (error.code === "ENOENT") throw new Error(`No run record for capture ${captureId}.`);
    throw error;
  });
  const root = join(await realpath(dirname(requested)), basename(requested));
  const checkRoot = async () => {
    const current = await lstat(root);
    if (current.dev !== original.dev || current.ino !== original.ino) throw new Error("Storage directory changed during export.");
  };
  return withStorageLock(root, signal, () => writeDiagnostics({ root, requested, checkRoot }, captureId, includeLogs, signal, liveCaptures));
}

async function writeDiagnostics(storage: { root: string; requested: string; checkRoot: () => Promise<void> },
  captureId: string, includeLogs: boolean, signal?: AbortSignal, liveCaptures?: ReadonlyMap<string, Capture>) {
  const { root, requested, checkRoot } = storage;
  await checkRoot();
  const lookup = (id: string) => runHistoryResult(root, { captureId: id, limit: 1 }).runs[0];
  const selected = lookup(captureId);
  if (!selected) throw new Error(`No run record for capture ${captureId}.`);
  const primary = selected.role === "primary" ? selected : lookup(selected.primaryCaptureId) ?? selected;
  const companion = primary.companionCaptureId ? lookup(primary.companionCaptureId) : undefined;
  const runs = companion?.primaryCaptureId === primary.captureId ? [primary, companion] : [primary];
  const manifest = {
    version: 1, rawLogs: includeLogs,
    runs: runs.map(run => ({ mode: run.mode, role: run.role, state: run.state,
      startedAt: run.startedAt, endedAt: run.endedAt, relaunches: run.relaunches,
      exitCode: run.exitCode, crashStatus: run.crashStatus, buildSource: run.build?.source,
      command: run.command && { durationMs: run.command.durationMs, exitCode: run.command.exitCode,
        timedOut: run.command.timedOut, cancelled: run.command.cancelled, verdict: run.command.verdict },
    })),
  };

  const directory = await mkdtemp(join(root, "diagnostics-"));
  await checkRoot();
  const staging = join(directory, "files");
  const artifactPath = join(directory, "diagnostics.tar.gz");
  const files = ["manifest.json"];
  const omitted: Array<{ kind: string; reason: string }> = [];
  let bytes = 0;
  const snapshots: CaptureFileSnapshot[] = [];
  const coverageByRole = new Map<string, RunCoverage>();
  try {
    await mkdir(staging, { mode: 0o700 });
    if (includeLogs) {
      const sources = new Map<string, { kind: string; pinned?: CaptureFileSnapshot["files"][number];
        identity?: { dev: number; ino: number }; coverage?: RunCoverage }>();
      for (const run of runs) {
        if (run.build?.logFile) sources.set(run.build.logFile, { kind: "build" });
        const capture = liveCaptures?.get(run.captureId);
        if (capture) {
          const snapshot = await capture.snapshotLogFiles(signal);
          snapshots.push(snapshot);
          const coverage: RunCoverage = { cursor: snapshot.cursor, segments: snapshot.segments,
            coverageGaps: snapshot.coverageGaps, logFiles: [] };
          coverageByRole.set(run.role, coverage);
          for (const pinned of snapshot.files) sources.set(pinned.path, { kind: run.mode, pinned, coverage });
          for (const reason of snapshot.omitted) omitted.push({ kind: run.mode, reason });
          if (!snapshot.files.length && !snapshot.omitted.length) omitted.push({ kind: run.mode, reason: "no retained capture files" });
        } else {
          const coverage: RunCoverage | undefined = run.evidence && { ...run.evidence, logFiles: [] };
          if (coverage) coverageByRole.set(run.role, coverage);
          const captured = run.evidence ? [...new Set(run.evidence.segments.map(segment => segment.path))]
            : run.logFiles.length ? run.logFiles : [run.logFile];
          for (const path of captured) {
            const identity = run.evidence?.segments.find(segment => segment.path === path);
            sources.set(path, { kind: run.mode, identity, coverage });
          }
        }
        if (run.crashReport) sources.set(run.crashReport, { kind: "crash" });
      }
      for (const [path, { kind, pinned, identity, coverage }] of sources) {
        signal?.throwIfAborted();
        const recorded = resolve(path);
        const source = dirname(recorded) === requested ? join(root, basename(recorded)) : recorded;
        if (dirname(source) !== root || !OWN_ARTIFACT.test(basename(source))) {
          omitted.push({ kind, reason: "outside the owned log directory" });
          continue;
        }
        const name = `${kind}-${files.length}.${kind === "crash" ? "ips" : "log"}`;
        let handle: FileHandle | undefined;
        let copying = false;
        try {
          if (!pinned) handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          if (!pinned && !identity) await checkRoot();
          const info = await handle?.stat();
          const size = pinned?.size ?? info!.size;
          if (identity && info && (info.dev !== identity.dev || info.ino !== identity.ino)) {
            omitted.push({ kind, reason: "recorded file has been replaced" });
            continue;
          }
          if ((info && (!info.isFile() || (process.getuid && info.uid !== process.getuid()))) || bytes + size > MAX_ARTIFACT_BYTES) {
            omitted.push({ kind, reason: "not a regular owned file or exceeds the export budget" });
            continue;
          }
          copying = true;
          const output = join(staging, name);
          const counter = coverage && countArchivedLines(coverage, path);
          let copied = 0;
          if (size === 0) await writeFile(output, "", { mode: 0o600 });
          else {
            const reader = pinned ? createReadStream(source, { fd: pinned.fd, start: 0, end: size - 1,
              autoClose: false, fs: { read, close: (_fd, done) => done(null) } })
              : handle!.createReadStream({ start: 0, end: size - 1, autoClose: false });
            const writer = createWriteStream(output, { mode: 0o600 });
            let failedAt: "source" | "destination" | undefined;
            reader.once("error", () => { failedAt ??= "source"; });
            writer.once("error", () => { failedAt ??= "destination"; });
            counter?.stream.once("error", () => { failedAt ??= "destination"; });
            try {
              if (counter) await pipeline(reader, counter.stream, writer, { signal });
              else await pipeline(reader, writer, { signal });
            } catch (error) {
              signal?.throwIfAborted();
              if (failedAt !== "source") throw error;
              await rm(output, { force: true });
              omitted.push({ kind, reason: "source log could not be read" });
              continue;
            }
            copied = reader.bytesRead;
            if (copied < size) omitted.push({ kind, reason: "file ended before all selected bytes could be copied" });
          }
          bytes += copied;
          files.push(name);
          if (coverage && counter) coverage.logFiles.push({ file: name, ...counter.result() });
        } catch (error) {
          signal?.throwIfAborted();
          if (copying || !["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM", "EIO"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          omitted.push({ kind, reason: "unavailable" });
        } finally {
          await handle?.close();
        }
      }
      await Promise.all(snapshots.splice(0).map(snapshot => snapshot.close()));
    }
    const archivedRuns = manifest.runs.map(run => {
      const coverage = coverageByRole.get(run.role);
      if (!coverage) return includeLogs ? { ...run, coverageUnknown: true } : run;
      const missing = missingRanges(coverage);
      if (missing.length) omitted.push({ kind: run.mode, reason: "some indexed lines are absent from the archive" });
      return { ...run, cursor: coverage.cursor, logFiles: coverage.logFiles, missingRanges: missing,
        coverageGaps: coverage.coverageGaps,
        coverageUnknown: !coverage.coverageGaps || coverage.coverageGaps.length > 0 || run.state !== "ended" };
    });
    await checkRoot();
    await writeFile(join(staging, "manifest.json"), JSON.stringify({ ...manifest, runs: archivedRuns, files, omitted }, null, 2), { mode: 0o600 });
    const result = await runCommand("tar", ["-czf", artifactPath, "-C", staging, ...files], { timeoutMs: 60_000, signal });
    signal?.throwIfAborted();
    if (result.code !== 0) throw new Error(`Could not create diagnostic archive (exit ${result.code}): ${result.stderr.trim()}`);
    await checkRoot();
    await chmod(artifactPath, 0o600);
    await rm(staging, { recursive: true, force: true });
    return { artifactPath, files, omitted };
  } catch (error) {
    await checkRoot();
    await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    await Promise.all(snapshots.map(snapshot => snapshot.close()));
  }
}
