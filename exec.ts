/**
 * Small child-process helpers shared by every xcodebug command.
 *
 * Every invocation is bounded by a timeout and a byte cap so a stuck
 * xcrun/devicectl call can never wedge a tool call or grow without limit.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
export const MAX_COMMAND_TIMEOUT_MS = 2_147_483_647;
// Node >=20 supplies this. Older DOM declarations can shadow the Node type.
export function combineSignals(signals: AbortSignal[]): AbortSignal {
  return (AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal }).any(signals);
}

/** Restrict the log directory, including one created by an earlier version. */
export async function prepareLogDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await directory.stat();
    if (process.getuid && info.uid !== process.getuid()) throw new Error(`Log directory is not owned by the current user: ${path}`);
    await directory.chmod(0o700);
  } finally {
    await directory.close();
  }
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
  cancelled?: boolean;
  /**
   * True when a stream exceeded `maxBytes` and its beginning was dropped.
   *
   * The head is what gets dropped because the useful end of a build is the end:
   * a 12MB cap on a four-minute build used to keep thousands of identical
   * compile commands and throw away the `error:` diagnostics and the verdict,
   * leaving a log that says BUILD FAILED and nothing else.
   */
  truncated: boolean;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Pass the workspace lock to lockf or retain it in a shell while a command runs. */
  workspaceLock?: "acquire" | "hold";
  /** Called as output arrives, before the final buffered result is returned. */
  onChunk?: (stream: "stdout" | "stderr", chunk: string) => void;
}

const commandSignals = new AsyncLocalStorage<AbortSignal>();
const commandLockFd = new AsyncLocalStorage<number[]>();

/** Keep a workspace lock open in subprocesses even if their host exits. */
export function withCommandLock<T>(fd: number, work: () => T): T {
  return commandLockFd.run([fd, ...(commandLockFd.getStore() ?? [])], work);
}

/** Include subprocesses started by nested discovery/config helpers in the action's cancellation. */
export function withCommandSignal<T>(signal: AbortSignal, work: () => T): T {
  return commandSignals.run(signal, work);
}

/** Bound the wait, not the work; rejection also means the underlying task has settled. */
export function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    void work.then(done, done);
  });
}

export function runCommand(
  command: string,
  args: string[],
  options: CommandOptions = {},
): Promise<CommandResult> {
  const { cwd, timeoutMs = 120_000, maxBytes = 2_000_000, signal: explicitSignal, onChunk } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be finite and no greater than ${MAX_COMMAND_TIMEOUT_MS}.`);
  }
  const inheritedSignal = commandSignals.getStore();
  const signal = inheritedSignal && explicitSignal && inheritedSignal !== explicitSignal
    ? combineSignals([inheritedSignal, explicitSignal])
    : explicitSignal ?? inheritedSignal;
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let truncated = false;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;

    // `detached` puts the child in its own process group so the whole tree can
    // be signalled at once. `sh -lc "cd x && npm test"` runs the real work as a
    // grandchild that inherits our stdio pipes: killing only the `sh` wrapper
    // leaves it running, and `close` then never fires because the pipes are
    // still open - the promise would hang forever and the runner would outlive
    // the cancelled run.
    const lockFd = options.workspaceLock === undefined ? undefined : commandLockFd.getStore();
    if (lockFd !== undefined && options.workspaceLock === "hold") {
      const close = lockFd.map((_, index) => `${index + 3}>&-`).join(" ");
      args = ["-c", `"$@" ${close}; exit "$?"`, "xcodebug", command, ...args];
      command = "/bin/sh";
    }
    const child = spawn(command, args, {
      cwd, detached: true,
      env: options.env ? { ...process.env, ...options.env } : undefined,
      stdio: ["ignore", "pipe", "pipe", ...(lockFd ?? [])],
    });
    const killTree = (signal: NodeJS.Signals = "SIGKILL"): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        // No process group (already gone, or detached failed): fall back.
        child.kill(signal);
      }
    };
    const onAbort = (): void => {
      // Preserve an earlier timeout or process exit while the remaining output drains.
      cancelled = !timedOut && child.exitCode === null && child.signalCode === null;
      // Let xcodebuild cancel its build-service work before forcing down its process group.
      killTree("SIGINT");
      abortTimer = setTimeout(() => killTree(), 2_000);
      abortTimer.unref?.();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            // Descendants can hold the pipes past the deadline after the direct child failed.
            const failed = (child.exitCode !== null && child.exitCode !== 0) || child.signalCode !== null;
            if (!cancelled && !failed) timedOut = true;
            killTree();
          }, timeoutMs)
        : undefined;

    // Keep the tail, not the head: a build's diagnostics and verdict are at the
    // end. Trim in blocks (down to 75% of the cap) so a long build re-copies the
    // buffer a few times instead of once per chunk, and so memory stays bounded.
    const append = (current: string, chunk: string): string => {
      const next = current + chunk;
      if (next.length <= maxBytes) return next;
      truncated = true;
      // `slice(-0)` is `slice(0)`, which would keep the whole buffer: clamp to at
      // least one character so a tiny cap still truncates.
      return next.slice(-Math.max(1, Math.floor(maxBytes * 0.75)));
    };

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      // The direct child can exit while an ignored-SIGINT descendant remains in its group.
      if (signal?.aborted) killTree();
      if (timer) clearTimeout(timer);
      clearTimeout(abortTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, stderr, code, timedOut, cancelled, truncated });
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
      onChunk?.("stdout", chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
      onChunk?.("stderr", chunk);
    });
    child.on("error", (error: Error) => {
      stderr = append(stderr, error.message);
      finish(-1);
    });
    child.on("close", (code: number | null) => {
      finish(code ?? -1);
    });
  });
}

export function lastLines(text: string, count: number): string {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.slice(-count).join("\n");
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A filesystem-safe timestamp with millisecond precision.
 *
 * Second precision is not enough: relaunching the same app twice within one
 * second produced two captures writing interleaved lines into the same file.
 * `slice(0, 23)` keeps `YYYY-MM-DD_HH-mm-ss-SSS`.
 */
export function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 23);
}
