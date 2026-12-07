import { MAX_READ_LINES, matchesFilter, type Capture, type FoundLine } from "./capture.ts";

export const MAX_REPLY_BYTES = 48 * 1024;
const MAX_LINE_BYTES = 4096;
const BODY_BYTES = MAX_REPLY_BYTES - 4096;
const MAX_CONTEXT = 20;
const LINE_TRUNCATED = " … [line truncated]";
const CLIPPED_LINE_BYTES = MAX_LINE_BYTES - Buffer.byteLength(LINE_TRUNCATED);

export type LogSource = Pick<Capture, "mode" | "logFile" | "search"> & Partial<Pick<Capture, "read" | "retainedLogFiles" | "coverageGaps">>;

export function clock(at: number): string {
  const date = new Date(at);
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)} `;
}

/** Cut only at complete UTF-8 code points. The original remains in the log. */
export function clipBytes(text: string, budget: number): string {
  let end = Math.floor(budget);
  if (end <= 0) return "";
  if (text.length <= end && Buffer.byteLength(text) <= end) return text;
  const bytes = Buffer.from(text.slice(0, end + 1));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export function describeFilter(filter: string | RegExp): string {
  const raw = typeof filter === "string" ? filter : String(filter);
  const prefix = clipBytes(raw, 1021);
  const shown = prefix === raw ? raw : `${prefix}…`;
  return typeof filter === "string" ? `"${shown}"` : shown;
}

export function evidencePath(path: string): string {
  if (path.length <= 1024 && Buffer.byteLength(path) <= 1024) return path;
  const suffix = Buffer.from(path.slice(-1024));
  let start = suffix.length - 512;
  while ((suffix[start] & 0xc0) === 0x80) start++;
  return `${clipBytes(path, 509)}…${suffix.subarray(start).toString("utf8")}`;
}

export function evidenceLocation(source: Pick<LogSource, "logFile" | "retainedLogFiles">): string {
  const files = source.retainedLogFiles;
  return files?.length ? `retained log files: ${files.map(evidencePath).join(", ")}` : `capture log base: ${evidencePath(source.logFile)}`;
}

export function appendEvidenceNote(text: string, note: string): string {
  const remaining = MAX_REPLY_BYTES - Buffer.byteLength(text);
  if (Buffer.byteLength(note) <= remaining) return text + note;
  const marker = "\n[note truncated]";
  if (remaining < Buffer.byteLength(marker)) return text;
  return text + clipBytes(note, remaining - Buffer.byteLength(marker)) + marker;
}

export function coverageForInterval(gaps: Capture["coverageGaps"] | undefined, since: number, cursor: number) {
  const coverageGaps = gaps?.filter(gap => gap.after <= cursor && (gap.resumesAfter === undefined || since < gap.resumesAfter));
  return { coverageGaps, coverageUnknown: coverageGaps === undefined ? undefined : coverageGaps.length > 0 };
}

export function formatEvidenceLines(lines: FoundLine[], times = false, consoleMode = false, required = new Set<number>(), jsonl = false): { text: string; truncated: boolean; shown: number; indices: number[] } {
  const selected: FoundLine[] = [];
  const seen = new Set<number>();
  for (const line of lines) {
    if (required.has(line.index)) {
      selected.push(line);
      seen.add(line.index);
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!seen.has(lines[i].index)) selected.push(lines[i]);
  }
  const kept: Array<{ index: number; row: string }> = [];
  let bytes = 0;
  let truncated = false;
  for (const line of selected) {
    let row: string;
    if (jsonl) {
      const text = clipBytes(line.text, MAX_LINE_BYTES);
      row = JSON.stringify({ ...line, text });
      if (text !== line.text || Buffer.byteLength(row) > MAX_LINE_BYTES) {
        row = JSON.stringify({ ...line, text: clipBytes(line.text, 600), truncated: true });
        truncated = true;
      }
    } else {
      const tag = consoleMode && line.stream === "out" ? "[devicectl] " : "";
      const raw = `${String(line.index).padStart(6, " ")} ${times ? clock(line.at) : ""}${tag}${line.text}`;
      if (Buffer.byteLength(raw) > MAX_LINE_BYTES) {
        row = `${clipBytes(raw, CLIPPED_LINE_BYTES)}${LINE_TRUNCATED}`;
        truncated = true;
      } else {
        row = raw;
      }
    }
    const size = Buffer.byteLength(row) + (kept.length > 0 ? 1 : 0);
    if (bytes + size > BODY_BYTES) {
      truncated = true;
      continue;
    }
    kept.push({ index: line.index, row });
    bytes += size;
  }
  kept.sort((a, b) => a.index - b.index);
  return { text: kept.map(line => line.row).join("\n"), truncated, shown: kept.length, indices: kept.map(line => line.index) };
}

export function evictedNote(read: { evicted: number; missing?: number }, logFile: string): string {
  if (read.evicted === 0) return "";
  if (read.missing === undefined) return `\nnote: ${read.evicted} older line(s) are no longer in memory; read them from ${evidencePath(logFile)}`;
  const found = read.evicted - read.missing;
  const parts = [
    found > 0 ? `${found} line(s) no longer in memory were searched in ${evidencePath(logFile)}` : "",
    read.missing > 0 ? `${read.missing} line(s) are in neither memory nor the log files and were not searched` : "",
  ];
  return `\nnote: ${parts.filter(Boolean).join("; ")}`;
}

async function withContext(capture: LogSource, matches: FoundLine[], radius: number, since: number, cursor: number, signal?: AbortSignal) {
  const ranges: Array<{ first: number; last: number }> = [];
  const add = (first: number, last: number): void => {
    if (first > last) return;
    const prior = ranges.at(-1);
    if (prior && first <= prior.last + 1) prior.last = Math.max(prior.last, last);
    else ranges.push({ first, last });
  };
  // Recover only the neighborhoods of pinned matches, not the matches again.
  let previous = since;
  for (const { index } of matches) {
    if (previous > since) add(previous + 1, Math.min(index - 1, previous + radius));
    add(Math.max(previous + 1, index - radius), index - 1);
    previous = index;
  }
  add(previous + 1, Math.min(cursor, previous + radius));
  const read = await capture.search({ since, until: cursor, ranges, limit: MAX_READ_LINES, signal });
  const contextLimit = Math.max(0, MAX_READ_LINES - matches.length);
  return {
    lines: [...matches, ...read.lines.slice(Math.max(0, read.lines.length - contextLimit))].sort((a, b) => a.index - b.index),
    missing: read.missing,
    total: read.total,
    coverageGaps: read.coverageGaps,
  };
}

export async function formatLogLines(capture: LogSource, options: {
  since: number; limit: number; grep?: string | RegExp; context?: number; times?: boolean; signal?: AbortSignal; jsonl?: boolean;
}): Promise<{ text: string; cursor: number; total: number; shown: number; missing: number; truncated: boolean;
  matchesShown?: number; matchesOmitted?: number;
  coverageGaps?: Capture["coverageGaps"]; coverageUnknown?: boolean }> {
  const { since, limit, grep, signal, jsonl } = options;
  signal?.throwIfAborted();
  const memory = grep ? undefined : capture.read?.({ since, limit });
  const search = memory ? undefined : await capture.search({ since, limit, grep, signal });
  const read = memory ?? search!;
  const total = read.total + (memory?.evicted ?? 0);
  const radius = Math.trunc(Math.min(MAX_CONTEXT, options.context ?? 0));
  const context = total > 0 && grep && radius > 0
    ? await withContext(capture, read.lines, radius, since, read.cursor, signal) : undefined;
  let gaps = memory ? capture.coverageGaps : search?.coverageGaps;
  if (context) {
    const latest = capture.coverageGaps;
    if (context.coverageGaps || latest) {
      // Later snapshots can close a gap or record one at the pinned cursor.
      const merged = new Map((gaps ?? []).map(gap => [`${gap.after}:${gap.startedAt}`, gap]));
      for (const snapshot of [context.coverageGaps, latest]) {
        for (const gap of snapshot ?? []) merged.set(`${gap.after}:${gap.startedAt}`, gap);
      }
      gaps = [...merged.values()];
    }
  }
  const coverage = coverageForInterval(gaps, since, read.cursor);
  const { coverageGaps } = coverage;
  const missing = "missing" in read && typeof read.missing === "number" ? read.missing : read.evicted;
  let note = capture.read ? evictedNote(read, capture.logFile)
    : missing ? `\nnote: ${missing} indexed line(s) are unavailable in the saved logs` : "";
  if (coverageGaps?.length) note += `\nnote: ${coverageGaps.length} recorded bridge interruption(s); device output may be missing without a line index`;
  if (total === 0) {
    const what = grep ? `no line matching ${describeFilter(grep)}` : "no new lines";
    return { text: jsonl ? "" : `(${what} since ${since}; capture cursor is ${read.cursor})${note}`, cursor: read.cursor, total,
      shown: 0, missing, truncated: false, ...(grep ? { matchesShown: 0, matchesOmitted: 0 } : {}), ...coverage };
  }
  if (context?.missing) note += `\nnote: ${context.missing} context line(s) unavailable`;
  const required = context ? new Set(read.lines.map(line => line.index)) : undefined;
  const rows = context?.lines ?? read.lines;
  const body = formatEvidenceLines(rows, options.times, capture.mode === "console", required, jsonl);
  const matching = grep ? new Set(rows.filter(line => matchesFilter(line.text, grep)).map(line => line.index)) : undefined;
  const matchesShown = matching ? body.indices.filter(index => matching.has(index)).length : body.shown;
  const matches = grep ? { matchesShown, matchesOmitted: Math.max(0, total - matchesShown) } : {};
  const contextOmitted = context ? Math.max(0, context.total - (body.shown - body.indices.filter(index => required!.has(index)).length)) : 0;
  const omitted = Math.max(0, total - body.shown);
  const header = context
    ? `${total} match(es) · ${body.shown} line(s) with context · cursor ${read.cursor}`
    : `${body.shown} line(s)${omitted > 0 ? ` (${omitted} older omitted)` : ""} · cursor ${read.cursor}`;
  if (matches.matchesOmitted) note += `\nnote: ${matches.matchesOmitted} matching line(s) omitted; ${evidenceLocation(capture)}`;
  if (contextOmitted) note += `\nnote: ${contextOmitted} context line(s) omitted; ${evidenceLocation(capture)}`;
  if (body.truncated) note += `\nnote: output truncated by byte budget; ${evidenceLocation(capture)}`;
  return { text: jsonl ? body.text : appendEvidenceNote(`${header}${body.text ? `\n${body.text}` : ""}`, note), cursor: read.cursor, total,
    shown: body.shown, missing: Math.max(missing, context?.missing ?? 0),
    truncated: body.truncated || contextOmitted > 0 || (grep ? (matches.matchesOmitted ?? 0) > 0 : read.lines.length < total), ...matches, ...coverage };
}
