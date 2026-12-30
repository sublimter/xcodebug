import { constants } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { MAX_READ_LINES, matchesFilter, type Capture, type EvidenceSearch, type FoundLine } from "./capture.ts";
import { runHistoryResult, type RunRecord } from "./history.ts";
import { appendEvidenceNote, formatLogLines, type LogSource } from "./log-output.ts";

const MAX_SAVED_BYTES = 160 * 1024 * 1024;
const CAPTURE_LOG = /^(?:console|syslog)-[^/]+\.log$/;
type SearchOptions = Parameters<Capture["search"]>[0];
type SavedFile = { handle: FileHandle; size: number };

/** Read a saved capture without starting a device process or restoring a live capture. */
export async function readHistoricalLogs(logDir: string, options: {
  captureId: string; device?: string; since: number; limit: number; grep?: string | RegExp;
  context?: number; times?: boolean; jsonl?: boolean; signal?: AbortSignal;
}) {
  const { signal } = options;
  signal?.throwIfAborted();
  const run = runHistoryResult(logDir, { captureId: options.captureId, device: options.device, limit: 1 }).runs[0];
  if (!run || (options.device !== undefined && !options.device.trim())) {
    throw new Error(`Unknown capture "${options.captureId}" in saved run history.`);
  }
  const evidence = run.evidence;
  // A command or crash lookup can be interrupted after the capture sealed its cursor.
  const recoverTail = evidence !== undefined && run.state !== "ended" && run.endedAt === undefined;
  const coverageGaps = evidence?.coverageGaps?.filter(gap => gap.resumesAfter === undefined || options.since < gap.resumesAfter);
  const coverageUnknown = coverageGaps === undefined || coverageGaps.length > 0 || run.state !== "ended";
  if (!evidence && options.since !== 0) {
    throw new Error("This saved capture has no original line index. Use since=0; returned indices refer to retained files only.");
  }
  const root = resolve(logDir);
  const base = resolve(run.logFile);
  if (!CAPTURE_LOG.test(basename(base)) ||
      (dirname(base) !== root && dirname(base) !== join(await realpath(dirname(root)), basename(root)))) {
    throw new Error("Saved capture log is outside the owned log directory.");
  }
  const paths = evidence ? [...new Set(evidence.segments.filter((_, position) =>
    (evidence.segments[position + 1]?.index ?? (evidence.cursor + 1)) - 1 > options.since ||
    (recoverTail && position === evidence.segments.length - 1)).map(segment => segment.path))]
    : run.logFiles.length ? run.logFiles : [run.logFile];
  const files = new Map<string, SavedFile>();
  let bytes = 0;
  let unavailableFiles = 0;
  try {
    for (const recordedPath of paths) {
      signal?.throwIfAborted();
      const path = resolve(recordedPath);
      if (![base, `${base}.1`, `${base}.2`].includes(path)) {
        throw new Error("Saved capture segment is outside its owned file set.");
      }
      let handle: FileHandle | undefined;
      try {
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const info = await handle.stat();
        const segments = evidence?.segments.filter(segment => segment.path === recordedPath);
        if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || bytes + info.size > MAX_SAVED_BYTES ||
            segments?.some(segment => segment.dev !== info.dev || segment.ino !== info.ino)) {
          unavailableFiles++;
          continue;
        }
        bytes += info.size;
        files.set(recordedPath, { handle, size: info.size });
        handle = undefined;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        unavailableFiles++;
      } finally {
        await handle?.close();
      }
    }
    signal?.throwIfAborted();
    const source: LogSource = {
      mode: run.mode,
      logFile: run.logFile,
      retainedLogFiles: [...files.keys()],
      search: read => searchSaved(files, run, recoverTail, read),
    };
    const formatted = await formatLogLines(source, options);
    const note = !evidence
      ? "note: legacy saved logs use retained-file indices; coverage is unknown"
      : coverageGaps?.length ? `note: ${coverageGaps.length} recorded bridge interruption(s); device output may be missing without a line index`
      : coverageUnknown ? "note: continuous capture coverage is unknown" : "note: reading retained files from saved run history";
    const recovered = evidence && formatted.cursor > evidence.cursor
      ? `\nnote: recovered complete disk rows through cursor ${formatted.cursor} beyond saved cursor ${evidence.cursor}` : "";
    const notice = `\n${note}${recovered}${unavailableFiles ? `\nnote: ${unavailableFiles} saved segment(s) unavailable` : ""}`;
    if (!options.jsonl) formatted.text = appendEvidenceNote(formatted.text, notice);
    return { ...formatted, run, historical: true, coverageUnknown, coverageGaps, unavailableFiles, logFiles: source.retainedLogFiles,
      indexOrigin: evidence ? "capture" as const : "retained" as const };
  } finally {
    await Promise.all([...files.values()].map(file => file.handle.close()));
  }
}

async function searchSaved(files: ReadonlyMap<string, SavedFile>, run: RunRecord, recoverTail: boolean, options: SearchOptions): Promise<EvidenceSearch> {
  const { signal, grep } = options;
  signal?.throwIfAborted();
  const since = Math.max(0, options.since ?? 0);
  const limit = Math.trunc(Math.min(MAX_READ_LINES, Math.max(1, options.limit ?? 200)));
  const until = Math.min(options.until ?? Number.MAX_SAFE_INTEGER,
    recoverTail ? Number.MAX_SAFE_INTEGER : run.evidence?.cursor ?? Number.MAX_SAFE_INTEGER);
  if (since >= until && !recoverTail) return { lines: [], cursor: until, total: 0, evicted: 0, missing: 0 };
  const ranges = options.ranges ?? [{ first: since + 1, last: until }];
  const segments = run.evidence?.segments ?? [...files.keys()].map(path => ({ path, index: 0, offset: 0 }));
  let lines: FoundLine[] = [];
  let total = 0, covered = 0, cursor = run.evidence?.cursor ?? 0, retainedIndex = 0, window = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const [position, segment] of segments.entries()) {
    signal?.throwIfAborted();
    const file = files.get(segment.path);
    if (!file) continue;
    const next = segments[position + 1];
    const end = next?.path === segment.path ? Math.min(file.size, next.offset) : file.size;
    if (segment.offset >= end) continue;
    let index = run.evidence ? segment.index : retainedIndex + 1;
    const last = Math.min(until, run.evidence && next ? next.index - 1 : until);
    if (index > last) break;
    if (last <= since && !(recoverTail && !next)) continue;
    const decoder = new StringDecoder("utf8");
    let pending = "";
    for (let offset = segment.offset; offset < end && index <= last;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.handle.read(buffer, 0, Math.min(buffer.length, end - offset), offset);
      if (!bytesRead) break;
      offset += bytesRead;
      const rows = (pending + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
      pending = rows.pop() ?? "";
      for (const raw of rows) {
        if (index > last) break;
        cursor = Math.max(cursor, index);
        if (!run.evidence) retainedIndex = index;
        while (window < ranges.length && ranges[window].last < index) window++;
        const inWindow = index > since && window < ranges.length && index >= ranges[window].first;
        const space = inWindow ? raw.indexOf(" ") : -1;
        if (space > 0) {
          const at = Date.parse(raw.slice(0, space));
          if (!Number.isFinite(at)) { index++; continue; }
          covered++;
          const text = raw.slice(space + 1);
          if (grep === undefined || matchesFilter(text, grep)) {
            total++;
            lines.push({ index, at, text });
            if (lines.length >= limit * 2 + 64) lines = lines.slice(-limit);
          }
        }
        index++;
      }
    }
  }
  signal?.throwIfAborted();
  cursor = Math.min(cursor, until);
  const requested = ranges.reduce((count, range) => count + Math.max(0,
    Math.min(cursor, range.last) - Math.max(since + 1, range.first) + 1), 0);
  return { lines: lines.slice(-limit), cursor, total, evicted: requested, missing: Math.max(0, requested - covered) };
}
