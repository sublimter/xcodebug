/**
 * xcodebug — drive a physical iOS device build/launch and stream its Xcode
 * console output into the current agent session.
 *
 * Console capture uses `xcrun devicectl device process launch --console` with
 * OS_ACTIVITY_DT_MODE=YES, which bridges the app's stdout/stderr plus os_log —
 * the same surface Xcode's debug console shows. No jailbreak, no debugger.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
// `import type` is erased at compile time, so this specifier never reaches the
// runtime: it only has to name a module the loader can resolve for typechecking.
// `@earendil-works/pi-coding-agent` is the official one the engine documents for
// extensions; `@code-yeongyu/senpi` and the `@mariozechner/*` names are aliases
// the loader maps to the same module, so a fork-only name would tie this file to
// one distribution of the engine.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parameters, parseCommandArgs, validateParameters, type ToolParams } from "./parameters.ts";
import { Capture, DIAGNOSTIC_LINE, type LogLine } from "./capture.ts";
import { appendEvidenceNote, clipBytes, coverageForInterval, evidenceLocation, formatEvidenceLines, formatLogLines } from "./log-output.ts";
import { checkRunEvidence, waitForEvidence } from "./log-wait.ts";
import { runtimeVersion } from "./version.ts";
import { commandIdentity, RunHistory, runHistoryResult, savedBuildRuns, type RunIdentity } from "./history.ts";
import { readHistoricalLogs } from "./historical-logs.ts";
import { describeDevices, diagnoseDevices, installedAppPath, listDevices, lookupProcess, pullCrashReport, resolveDevice, type DeviceInfo } from "./devices.ts";
import { asRecord, asString, combineSignals, lastLines, prepareLogDirectory, runCommand, settlesWithin, timestamp, withCommandSignal } from "./exec.ts";
import { buildDirectories, buildForDevice, consoleLaunchArgs, installApp, resolveLogRoot, terminateApp, type BuildOutcome, type BuildTarget } from "./xcode.ts";
import { checkPodLockSync, describeChanges, detectChanges, directorySignature, hashString, runPodInstall, type ChangeReport } from "./changes.ts";
import { PRODUCT_DIRECTORY, productLogName, readBuildReceipt, retainBuildReceipt, writeBuildReceipt, withStorageLock, withPodWorkspace, type CachedBuild, type PodWorkspace } from "./build-cache.ts";
import { clearArchives, describeStorage, manageStorage, STORAGE_RETENTION } from "./archive.ts";
import { exportDiagnostics } from "./diagnostic-export.ts";
import { detectContainer, projectBuildArgs, reactNativeSwiftPMProject, readConfigDetails, selectContainer, withContainer, type ProjectConfig } from "./project.ts";
import { submitFeedback } from "./feedback.ts";
import { availabilityError, platformNotice, shellUnavailable } from "./platform.ts";

const CAPTURE_PREFIX = "xcodebug";
const PUSH_INTERVAL_MS = 4_000;
const PUSH_MAX_LINES = 80;
const MAX_ENDED_CAPTURES = 10;
/** How long a verification run may go quiet before we ask the user about it. */
const SILENCE_NOTICE_MS = 60_000;
/**
 * How long the syslog channel may emit nothing before its bridge is presumed
 * hung and restarted. The idevicesyslog process has been observed to stop
 * mid-run while still alive; the app was healthy and the console channel kept
 * producing lines, so only the syslog side needs this.
 */
const SYSLOG_SILENCE_MS = 30_000;
/**
 * When to look for a crash report after a console bridge goes down, each
 * counted from the attempt before. The device needs a few seconds to write one:
 * 8s after a watchdog kill, measured.
 */
const CRASH_REPORT_DELAYS_MS = [2_000, 4_000, 8_000, 16_000];
/**
 * A report is dated by the phone's clock and a bridge's end by this machine's.
 * Without some slack, a phone running slightly behind would date the report of
 * the crash that took the bridge down to before it went.
 */
const DEVICE_CLOCK_SKEW_MS = 5_000;
/**
 * Actions that work whatever state `.xcodebug.json` is in: `doctor` reports it,
 * and reading or stopping a capture never uses it. Every other action refuses a
 * config that does not parse, because running as if there were none uses the
 * defaults the file was written to override. Listed as exemptions so that an
 * action added later refuses too.
 */
const CONFIG_FREE_ACTIONS = new Set(["doctor", "devices", "logs", "wait", "history", "export", "status", "stop", "await", "feedback", "cleanup"]);

interface SessionState {
  captures: Map<string, Capture>;
  focusedCapture?: Capture;
  /** Permanently ended captures, ordered by completion time for bounded history. */
  endedCaptures: Set<string>;
  pushTimers: Map<string, ReturnType<typeof setInterval>>;
  pushCursors: Map<string, number>;
  /** console capture id -> parallel syslog capture id. */
  companions: Map<string, string>;
  /** capture id -> timestamp of the last line seen by the push loop. */
  lastLineAt: Map<string, number>;
  /** Captures already reminded about silence, so the notice fires once. */
  silenceNotified: Set<string>;
  /** Capture id -> last few log lines, for the status widget. */
  recentLines: Map<string, LogLine[]>;
  /** The ctx of the latest tool/command call, used to refresh UI status. */
  uiCtx?: ExtensionContext;
  /** Drives the status repaint so counters move even when pushing is off. */
  statusTimer?: ReturnType<typeof setInterval>;
  /** capture id -> syslog silence watchdog. */
  watchdogs: Map<string, ReturnType<typeof setInterval>>;
  launches: Map<string, LaunchRecipe>;
  /**
   * Current operation and its elapsed time for the footer.
   */
  runPhase?: { label: string; startedAt: number };
}

interface LaunchRecipe {
  cwd: string;
  params: ToolParams;
}

/**
 * Where this extension writes its logs.
 *
 * `ctx.agentDir` is declared on ExtensionContext but not every runtime populates
 * it: omp 18.12.6 builds the tool context from `cwd`, `sessionManager`, `ui` and
 * friends and leaves `agentDir` undefined. `join(undefined, ...)` then throws
 * Bun's `The "paths[0]" property must be of type string, got undefined` out of
 * every action that touches a log path - including `doctor`, which never
 * resolves a scheme - and the raw message names no field the user could fix.
 *
 * The fallback must not hardcode a brand (`.pi`, `.omp`, `.omo`, `.senpi` are all
 * this same engine): xcodebug is a generic pi extension. So derive it from what
 * the host does tell us, in order:
 *   1. `ctx.agentDir`, when the runtime supplies it;
 *   2. the session directory's parent - every brand stores sessions at
 *      `<agentDir>/sessions/<encoded-cwd>`, so the layout is the invariant;
 *   3. the `<PREFIX>_CODING_AGENT_DIR` override the host itself honours
 *      (senpi names it `${ENV_PREFIX}_CODING_AGENT_DIR`, prefix per brand).
 * Failing all three, throw with the missing input named: logging to a guessed
 * path would drop build and console logs somewhere nobody looks.
 */
function resolveAgentDir(ctx: ExtensionContext): string {
  // `agentDir` is not part of the published ExtensionContext (pi 1.4.0 has only
  // `cwd` and `sessionManager`); some hosts add it. `in` keeps this compiling
  // against the published types while still honouring a host that supplies it.
  if ("agentDir" in ctx) {
    const direct = ctx.agentDir;
    if (typeof direct === "string" && direct.length > 0) return direct;
  }

  try {
    const sessionDir = ctx.sessionManager?.getSessionDir?.();
    if (typeof sessionDir === "string" && sessionDir.length > 0) {
      const parent = dirname(sessionDir);
      // Default layout is `<agentDir>/sessions/<encoded-cwd>`, so the agent dir is
      // the grandparent. A host run with an explicit session store (`--session-dir`
      // or PI_CODING_AGENT_SESSION_DIR) points getSessionDir straight at that store
      // with no per-cwd level, and the analogue of the agent dir is its parent.
      // Without this branch such a host made every action that writes a log throw.
      return basename(parent) === "sessions" ? dirname(parent) : parent;
    }
  } catch {
    // No session manager in this context; try the environment override.
  }

  for (const [name, value] of Object.entries(process.env)) {
    if (!name.endsWith("_CODING_AGENT_DIR")) continue;
    if (typeof value === "string" && value.length > 0) return value;
  }

  throw new Error(
    "xcodebug cannot locate the agent directory to write logs into: the runtime supplied no " +
      "ctx.agentDir, no session directory and no *_CODING_AGENT_DIR override.",
  );
}

/**
 * The project directory every file lookup is anchored to.
 *
 * The anchor is the tool context's `cwd`, which the published types declare and
 * every host populates. `pi.cwd` is not in the published `ExtensionAPI` (pi 1.4.0
 * omits it), so it is only consulted when a host happens to add it; the process
 * cwd is the last resort. Reading the wrong one here is not cosmetic:
 * `detectContainer(undefined)` walks nowhere, and build/launch then fail with
 * "No scheme found. Container: (none)" even from inside the workspace.
 */
function resolveProjectRoot(pi: ExtensionAPI, ctx?: ExtensionContext): string {
  // `ctx.cwd` is the published field; `pi.cwd` is an addition some hosts carry.
  const fromCtx = ctx?.cwd;
  if (typeof fromCtx === "string" && fromCtx.length > 0) return fromCtx;
  if ("cwd" in pi) {
    const fromPi = pi.cwd;
    if (typeof fromPi === "string" && fromPi.length > 0) return fromPi;
  }
  return process.cwd();
}

/**
 * Drop the previous run's archives now that a new build has landed.
 *
 * Every snapshot covers the device's last hour and they overlap almost fully,
 * so old ones explain nothing about the run that is starting and only cost
 * disk. A new build is the natural boundary: whatever happened before it
 * belongs to a different binary.
 */
async function clearArchiveBeforeNewRun(logRoot: string): Promise<string | undefined> {
  const { removed, freedBytes } = await clearArchives(join(logRoot, "archive"));
  // Archiving is off, so there is normally nothing here; only say so when a
  // snapshot from an older version was actually removed.
  if (removed === 0) return undefined;
  const mb = (freedBytes / 1024 / 1024).toFixed(0);
  return `archive: cleared ${removed} snapshot(s), freed ${mb} MB`;
}

/** A build is another run's only when target, configuration and device all match. */
function buildKeyOf(target: BuildTarget, device: DeviceInfo, cwd: string): string {
  return JSON.stringify([
    target.workspace, target.project, target.scheme, target.configuration, target.derivedDataPath,
    target.extraArgs ?? [], cwd, device.udid ?? device.id,
  ]);
}

async function readBundleExecutable(appPath: string): Promise<string | undefined> {
  const result = await runCommand(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleExecutable", join(appPath, "Info.plist")],
    { timeoutMs: 15_000 },
  );
  const value = result.code === 0 ? result.stdout.trim() : "";
  return value.length > 0 ? value : undefined;
}

/** Read CFBundleIdentifier from a built .app, so launch works with only appPath. */
async function readBundleIdentifier(appPath: string): Promise<string | undefined> {
  const result = await runCommand(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", join(appPath, "Info.plist")],
    { timeoutMs: 15_000 },
  );
  const value = result.code === 0 ? result.stdout.trim() : "";
  return value.length > 0 ? value : undefined;
}

/**
 * How a new capture mirrors lines into the session.
 *
 * A verification run is useless if its logs never arrive, so pushing is the
 * default for both launch and syslog; only an explicit `push=off` opts out.
 * Kept in one place so the tool path and the /xcodebug path cannot disagree.
 */
function defaultPushMode(params: { push?: "off" | "context" | "wake" }): "off" | "context" | "wake" {
  return params.push ?? "context";
}

/**
 * `match`/`grep` as the reads take them: a substring, or a pattern when the
 * caller set `regex`. A pattern is what lets one wait cover both outcomes
 * ("sync (done|failed)"), where a substring can only ever name one.
 */
function toFilter(text: string | undefined, regex: boolean | undefined): string | RegExp | undefined {
  if (!text || !regex) return text;
  try {
    return new RegExp(text);
  } catch (error) {
    throw new Error(`"${text}" is not a valid regular expression: ${(error as Error).message}`);
  }
}

/**
 * The last thing a capture logged that xcodebug did not write itself.
 *
 * devicectl reports a death in its own words ("App terminated due to signal 9.")
 * as it exits; when it said nothing, the app's last line is the next best lead.
 */
function lastWords(capture: Capture): string | undefined {
  const lines = capture.read({ limit: 20 }).lines.filter((line) => !line.text.startsWith("[xcodebug]"));
  return lines.at(-1)?.text.slice(0, 200);
}

/**
 * What is settled about a capture that ended on its own: why, and the crash
 * report its app left on the device. Empty while neither is known.
 */
function endedNote(capture: Capture): string {
  const reason = capture.endReason ? ` · ${capture.endReason}` : "";
  const termination = capture.terminationReason ? ` · system termination: ${capture.terminationReason}` : "";
  return `${reason}${termination}${capture.crashReport ? ` · crash report: ${capture.crashReport}` : ""}`;
}

/**
 * The same for a reply that finds a console bridge already down. Whether the app
 * died or only the bridge dropped is settled a moment after the bridge goes;
 * until then the capture's last line is what there is to go on.
 */
function whyEnded(capture: Capture): string {
  const last = capture.endReason ? undefined : lastWords(capture);
  return `${last ? ` · last line: "${last}"` : ""}${endedNote(capture)}`;
}

function replyText(text: string, action?: string): string {
  const warning = runtimeVersion.warning();
  if (!warning) return text;
  const note = `\n${warning}`;
  return action === "logs" || action === "wait" ? appendEvidenceNote(text, note) : text + note;
}
type ActionResult = {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
  isError?: boolean;
};
type ResultPhase = "diagnose" | "device" | "project" | "changes" | "podInstall" | "build" | "install" | "launch" | "capture" | "logs" | "wait" | "history" | "export" | "status" | "stop" | "terminate" | "command" | "feedback" | "cleanup";
type ActionTarget = Pick<Partial<BuildTarget>, "workspace" | "project" | "scheme" | "configuration"> & {
  device?: string; deviceId?: string; udid?: string; bundleId?: string; appPath?: string; captureId?: string; processName?: string;
};
function captureInstance(capture: Capture) {
  const { pid, appPid, relaunches, launchResult } = capture;
  return { capture, pid, appPid, relaunches, launchResult };
}

type CaptureInstance = ReturnType<typeof captureInstance>;
function sameInstance(before: CaptureInstance, capture: Capture): boolean {
  return before.capture === capture && before.pid === capture.pid && before.appPid === capture.appPid &&
    before.relaunches === capture.relaunches && before.launchResult === capture.launchResult;
}

type PendingStart = { action: string; requestedDevice?: string; target: ActionTarget; captureId?: string };
type ActionContext = { phase?: ResultPhase; target: ActionTarget; restart?: LaunchRecipe; device?: DeviceInfo;
  queuedStart?: PendingStart;
  logRoot?: string;
  launchResult?: Capture["launchResult"];
  explicitTermination?: CaptureInstance;
  implicitTermination?: { focus?: Capture; candidates: CaptureInstance[] };
};

function phaseForAction(action: ToolParams["action"]): ResultPhase {
  if (action === "devices") return "device";
  if (action === "doctor") return "diagnose";
  if (action === "launch" || action === "restart") return "launch";
  if (action === "syslog") return "capture";
  if (action === "buildStatus") return "build";
  if (action === "await") return "command";
  if (action === "logs") return "logs";
  if (action === "wait") return "wait";
  if (action === "history") return "history";
  if (action === "status") return "status";
  if (action === "stop") return "stop";
  if (action === "terminate") return "terminate";
  if (action === "feedback") return "feedback";
  return action;
}

function requestedTarget(params: ToolParams): Record<string, string> | undefined {
  const { device, scheme, workspace, project, configuration, bundleId, appPath, captureId, processName, profile } = params;
  const target = Object.fromEntries(Object.entries({ device, scheme, workspace, project, configuration, bundleId, appPath, captureId, processName, profile })
    .filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  return Object.keys(target).length > 0 ? target : undefined;
}

function recordDevice(target: ActionTarget, device: DeviceInfo): void {
  Object.assign(target, { device: device.name, deviceId: device.id, udid: device.udid });
}

function matchesDevice(selector: string, ...identifiers: Array<string | undefined>): boolean {
  const match = selector.trim().toLowerCase();
  return match !== "" && identifiers.some(value => value?.toLowerCase() === match);
}

function recordBuildTarget(target: ActionTarget, build: BuildTarget): void {
  const { workspace, project, scheme, configuration } = build;
  Object.assign(target, { workspace, project, scheme, configuration });
}

function enrichActionResult<T extends ActionResult>(params: ToolParams, result: T): T {
  const details = asRecord(result.details);
  if (details.code === "unsupported_platform" || details.code === "unsupported_shell") return result;
  const requested = requestedTarget(params);
  return {
    ...result,
    details: {
      ...details,
      action: details.action ?? params.action,
      phase: details.phase ?? phaseForAction(params.action),
      retryable: details.retryable ?? (result.isError === true && details.timedOut === true && details.cancelled !== true),
      ...(requested ? { requestedTarget: requested } : {}),
    },
  } as T;
}

function actionFailure(error: unknown): ActionResult {
  const { exitCode, timedOut } = asRecord(error);
  return {
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    details: { ...(typeof exitCode === "number" ? { exitCode } : {}), ...(typeof timedOut === "boolean" ? { timedOut } : {}) },
    isError: true,
  };
}

export interface LiveDisplay {
  status?: string;
  rows?: string[];
}

export default function xcodebug(pi: ExtensionAPI, { onLiveDisplay, onProgress, backgroundTuiCommands }: {
  backgroundTuiCommands?: boolean;
  onLiveDisplay?: (display: LiveDisplay) => void;
  onProgress?: (text: string) => void;
} = {}): void {
  const hostNotice = platformNotice();
  let platformNotified = false;
  const history = new RunHistory(STORAGE_RETENTION);
  // Only explicit log queries advance the next wait. Evicting a capture releases its cursor.
  const queryCursors = new WeakMap<Capture, number>();
  const rememberCursor = (capture: Capture, cursor: number): void => {
    queryCursors.set(capture, Math.max(cursor, queryCursors.get(capture) ?? 0));
  };
  const state: SessionState = {
    captures: new Map(),
    endedCaptures: new Set(),
    launches: new Map(),
    pushTimers: new Map(),
    pushCursors: new Map(),
    companions: new Map(),
    lastLineAt: new Map(),
    silenceNotified: new Set(),
    recentLines: new Map(),
    watchdogs: new Map(),
  };

  // History can evict an ended capture before its launch-result cleanup finishes.
  const ownedCaptures = new Set<Capture>();
  // A spawned console bridge can emit output before devicectl confirms launch.
  const startingConsoles = new WeakSet<Capture>();
  const startingCompanions = new WeakSet<Capture>();
  const captureStarts = new Map<Promise<void>, Capture>();
  const captureChecks = new Map<Promise<void>, Capture>();
  // Stop waits for settlement even when the requesting operation gets a probe error.
  const trackCaptureCheck = <T,>(capture: Capture, query: Promise<T>): Promise<T> => {
    const finish = () => { captureChecks.delete(settled); };
    const settled = query.then(finish, finish);
    captureChecks.set(settled, capture);
    return query;
  };
  const syslogChecks = new WeakMap<Capture, (signal?: AbortSignal) => Promise<boolean>>();
  const verifyCaptureIdentity = async (capture: Capture, signal?: AbortSignal): Promise<boolean> => {
    const verify = syslogChecks.get(capture);
    if (!verify) return capture.mode !== "syslog" || capture.installedAppPath === undefined;
    signal?.throwIfAborted();
    if (!signal) return verify();
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([verify(signal), new Promise<boolean>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      })]);
    } finally { if (onAbort) signal.removeEventListener("abort", onAbort); }
  };
  const stoppingCleanups = new Set<Promise<void>>();
  const maintenance = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const protectedLogs = () => new Set([...ownedCaptures, ...state.captures.values(), ...captureStarts.values()]
    .filter(capture => capture.running || capture.starting || state.watchdogs.has(capture.id))
    .flatMap(capture => [capture.logFile, ...capture.retainedLogFiles]));
  const scheduleMaintenance = (ctx: ExtensionContext, logRoot?: string) => {
    if (shuttingDown || !ctx.hasUI) return;
    const root = logRoot ?? logDir(ctx);
    if (maintenance.has(root)) return;
    const controller = new AbortController();
    const done = new Promise<void>(resolve => setImmediate(resolve)).then(() =>
      manageStorage(root, { apply: true, automatic: true, protectedLogs: protectedLogs(),
        signal: combineSignals([controller.signal, AbortSignal.timeout(30_000)]) }))
      .then(() => {}, error => { if (!controller.signal.aborted && error?.name !== "TimeoutError") console.error("[xcodebug] storage maintenance skipped:", error); })
      .finally(() => maintenance.delete(root));
    maintenance.set(root, { controller, done });
  };
  const readStorage = async <T,>(root: string, signal: AbortSignal | undefined, read: (root: string) => Promise<T>) => {
    const exists = await stat(root).then(() => true, error => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    return exists ? withStorageLock(root, signal, () => read(root)) : read(root);
  };
  const retiredCleanupWarnings: string[] = [];
  let shuttingDown = false;
  const logDir = (ctx: ExtensionContext): string => {
    if (shuttingDown) throw new Error("xcodebug session is shutting down");
    return resolve(resolveAgentDir(ctx), "logs", "xcodebug");
  };
  type OwnedOperation = {
    start?: PendingStart;
    controller: AbortController;
    captures: Set<Capture>;
    terminateCaptures: boolean;
    settled: Promise<void>;
  };
  type ActionUpdate = (update: ActionResult) => void;
  type OperationResult = ActionResult & { ranCommand: boolean };
  const operations = new Set<OwnedOperation>();
  let activeOperation: OwnedOperation | undefined;
  let executionTail = Promise.resolve();
  let stopTail = Promise.resolve();
  const startCapture = async (capture: Capture, signal?: AbortSignal, identity?: RunIdentity): Promise<void> => {
    if (shuttingDown) throw new Error("xcodebug session is shutting down");
    signal?.throwIfAborted();
    if (identity) history.begin(capture, dirname(capture.logFile), identity);
    ownedCaptures.add(capture);
    if (activeOperation && signal === activeOperation.controller.signal) activeOperation.captures.add(capture);
    const release = (): void => {
      const result = capture.launchResult;
      void capture.waitForLaunchResults().then(() => {
        if (!shuttingDown && !capture.running && !capture.starting && capture.launchResult === result &&
            ownedCaptures.delete(capture)) {
          for (const error of capture.launchResultCleanupErrors ?? []) retiredCleanupWarnings.push(`${capture.id}: ${error}`);
          capture.launchResultCleanupErrors = undefined;
        }
      });
    };
    const unsubscribe = capture.onExit(() => { unsubscribe(); release(); });
    const startup = prepareLogDirectory(dirname(capture.logFile)).then(() => {
      signal?.throwIfAborted();
      if (capture.stoppedByUser) throw new Error(`Capture ${capture.id} stopped during startup.`);
      return capture.start(signal);
    });
    const settled = startup.then(() => {}, () => {});
    captureStarts.set(settled, capture);
    try {
      await startup;
      if (shuttingDown) throw new Error("xcodebug session is shutting down");
      signal?.throwIfAborted();
      if (capture.stoppedByUser) throw new Error(`Capture ${capture.id} stopped during startup.`);
      if (!capture.processExited) history.update(capture, { state: "running" });
    } catch (error) {
      const failedStart = identity !== undefined && !capture.stoppedByUser;
      if (failedStart) capture.stop(false);
      history.update(capture, { state: capture.stoppedByUser || identity ? "ended" : "reconnecting",
        endReason: failedStart ? "capture failed to start" : undefined });
      throw error;
    } finally {
      captureStarts.delete(settled);
      if (!capture.running) {
        unsubscribe();
        release();
      }
    }
  };

  const captureDisplay = (captures: Capture[], includeBridgeOutput: boolean): LiveDisplay => {
    const running = includeBridgeOutput ? captures : captures.filter(c => !c.stoppedByUser && !startingConsoles.has(c));
    if (running.length === 0) return {};
    const previewLines = (capture: Capture): LogLine[] => {
      const lines = state.recentLines.get(capture.id) ?? capture.read({ limit: 5 }).lines;
      if (includeBridgeOutput) return lines;
      const acknowledgement = `Launched application with ${capture.bundleId} bundle identifier.`;
      return lines.filter(line => !line[DIAGNOSTIC_LINE] && (capture.mode !== "console" || line.stream !== "out" ||
        (line.text !== acknowledgement && !/^Waiting for the application to terminate(?:…|\.{3})$/.test(line.text))));
    };
    let primary = running[0];
    let recent = previewLines(primary);
    if (!includeBridgeOutput && recent.length === 0) {
      for (let i = 1; i < running.length; i++) {
        recent = previewLines(running[i]);
        if (recent.length === 0) continue;
        primary = running[i];
        break;
      }
    }
    const status = primary.status();
    const lastAt = primary.lastLineAt;
    const silentSec = Math.round((Date.now() - lastAt) / 1000);
    const elapsed = Math.round((Date.now() - status.startedAt) / 1000);
    const silence = silentSec >= 60 ? ` · quiet ${silentSec}s` : "";
    const footer = `📖 xcodebug · capturing · ${status.lineCount} lines · ${elapsed}s${silence} · /xcodebug stop to end`;
    if (!includeBridgeOutput && recent.length === 0) return { status: footer };
    // Report the pushed channels only: a syslog companion is a safety net, not a
    // second stream into the session, and counting it would overstate coverage.
    // A push=off run has no pushed channel at all - saying "0 streaming" next to
    // a five-figure line count reads as "nothing is being captured", which is
    // the opposite of what is happening, so name the mode instead.
    const pushed = running.filter((c) => c.pushMode !== undefined).length;
    const modeText = pushed > 0 ? `(${pushed} streaming)` : "(push off · pull with logs)";
    const header = `Xcodebug · capturing ${modeText} · ${status.bundleId}`;
    const summary = `${status.lineCount} lines · ${elapsed}s${silence}`;
    const rows =
      recent.length > 0
        ? recent.slice(-4).map((line) => `  ${line.text.slice(0, 110)}`)
        : ["  (waiting for the first line…)"];
    return { status: footer, rows: [header, `  ${summary}`, ...rows] };
  };

  const reconnectingCaptures = new Set<Capture>();
  const refreshStatus = (): void => {
    const ctx = state.uiCtx;
    if (!ctx?.hasUI) return;
    if (stoppingCleanups.size > 0 && (!activeOperation || activeOperation.controller.signal.aborted)) {
      const status = "xcodebug · stopping · resource cleanup pending";
      ctx.ui.setStatus("xcodebug", status);
      ctx.ui.setWidget("xcodebug", onLiveDisplay
        ? ["Xcodebug · stopping", "  Resource cleanup remains pending"] : undefined, { placement: "aboveEditor" });
      onLiveDisplay?.({ status });
      return;
    }
    const phase = state.runPhase;
    const secs = phase ? Math.round((Date.now() - phase.startedAt) / 1000) : undefined;
    const status = phase ? `🔨 xcodebug · ${phase.label} · ${secs}s` : undefined;
    if (phase && onLiveDisplay) {
      ctx.ui.setStatus("xcodebug", status);
      ctx.ui.setWidget("xcodebug", ["Xcodebug · running", `  ${phase.label}`, `  ${secs}s`], { placement: "aboveEditor" });
      onLiveDisplay({ status });
      return;
    }

    const priority = (capture: Capture): number => state.companions.has(capture.id) ? 2 : Number(capture.pushMode !== undefined);
    const running = [...state.captures.values()].filter(c => c.running).sort((a, b) => priority(b) - priority(a));
    const reconnecting = [...reconnectingCaptures].find(c => !c.stoppedByUser && state.captures.get(c.id) === c);
    if (running.length === 0 && reconnecting) {
      const reconnectStatus = `xcodebug · reconnecting · ${reconnecting.bundleId} · /xcodebug stop to end`;
      ctx.ui.setStatus("xcodebug", status ?? reconnectStatus);
      ctx.ui.setWidget("xcodebug", ["Xcodebug · reconnecting", `  ${reconnecting.bundleId} · waiting for the bridge`], { placement: "aboveEditor" });
      onLiveDisplay?.({ status: status ?? reconnectStatus });
      return;
    }
    const display = captureDisplay(running, Boolean(onLiveDisplay));
    ctx.ui.setStatus("xcodebug", status ?? display.status);
    ctx.ui.setWidget("xcodebug", display.rows, { placement: "aboveEditor" });
    onLiveDisplay?.(captureDisplay(running, false));
  };

  /**
   * Repaint on a slow timer so the elapsed/quiet counters keep moving even when
   * pushing is off. Without it the widget freezes on the last pushed line and
   * reads as a stalled run.
   */
  const startStatusTicker = (): void => {
    // Paint now, not on the first tick: the run must be visible the moment it
    // starts, and a sub-second capture would otherwise never show at all.
    refreshStatus();
    if (state.statusTimer) return;
    const timer = setInterval(() => {
      const active =
        state.runPhase !== undefined || [...state.captures.values()].some((c) => c.running) ||
        [...reconnectingCaptures].some(c => !c.stoppedByUser && state.captures.get(c.id) === c);
      if (!active) {
        stopStatusTicker();
        refreshStatus();
        return;
      }
      refreshStatus();
    }, 1_000);
    timer.unref?.();
    state.statusTimer = timer;
  };

  const stopStatusTicker = (): void => {
    if (state.statusTimer) clearInterval(state.statusTimer);
    state.statusTimer = undefined;
  };

  /**
   * Show what the run is doing before it has a capture, in place.
   *
   * Build progress arrives several times a second; reporting each frame as its
   * own message buried the conversation. One repainted line keeps it readable
   * and matches where the capture status appears a moment later.
   */
  const setRunPhase = (label: string): void => {
    if (shuttingDown) return;
    onProgress?.(label);
    const startedAt = state.runPhase?.startedAt ?? Date.now();
    state.runPhase = { label, startedAt };
    startStatusTicker();
  };

  const clearRunPhase = (): void => {
    state.runPhase = undefined;
    refreshStatus();
  };

  /** Release live bookkeeping and retain only the most recent ended captures. */
  const releaseCapture = (capture: Capture): void => {
    flushPush(capture);
    if (state.focusedCapture === capture) state.focusedCapture = undefined;
    stopPush(capture.id);
    stopWatchdog(capture.id);
    unlinkCompanion(capture);
    state.recentLines.delete(capture.id);
    state.lastLineAt.delete(capture.id);
    state.silenceNotified.delete(capture.id);
    state.pushCursors.delete(capture.id);
    state.endedCaptures.add(capture.id);
    while (state.endedCaptures.size > MAX_ENDED_CAPTURES) {
      const oldest = state.endedCaptures.values().next().value!;
      state.endedCaptures.delete(oldest);
      state.captures.delete(oldest);
    }
    if (!state.runPhase && ![...state.captures.values()].some((c) => c.running)) stopStatusTicker();
    refreshStatus();
  };

  const stopPush = (captureId: string): void => {
    const timer = state.pushTimers.get(captureId);
    if (timer) clearInterval(timer);
    state.pushTimers.delete(captureId);
  };

  /** Stop the syslog silence watchdog for a capture that is ending. */
  const stopWatchdog = (captureId: string): void => {
    const timer = state.watchdogs.get(captureId);
    if (timer) clearInterval(timer);
    state.watchdogs.delete(captureId);
    const capture = state.captures.get(captureId);
    if (capture) syslogChecks.delete(capture);
  };

  /** Is this the syslog channel that shadows a console capture rather than a primary? */
  const isCompanion = (capture: Capture): boolean =>
    [...state.companions.values()].includes(capture.id);

  // Include reconnecting primaries. A scoped stop can change the selection during device discovery.
  const terminationCandidates = () => [...state.captures.values()].filter(capture =>
    !capture.stoppedByUser && !isCompanion(capture));

  const terminationContext = (params: ToolParams): ActionContext => {
    const execution: ActionContext = { target: {} };
    if (params.captureId !== undefined) {
      const capture = state.captures.get(params.captureId);
      if (capture) execution.explicitTermination = captureInstance(capture);
    } else if (params.bundleId === undefined && params.processName === undefined) {
      execution.implicitTermination = { focus: state.focusedCapture, candidates: terminationCandidates().map(captureInstance) };
    }
    return execution;
  };
  // MCP admits requests before its own queue and cwd checks. Each request has a unique signal.
  const pendingTerminations = new WeakMap<AbortSignal, ActionContext>();
  const adapterHooks = {
    prepareTermination(params: ToolParams, signal: AbortSignal) {
      pendingTerminations.set(signal, terminationContext(params));
    },
  };

  /**
   * Drop the companion link in both directions.
   *
   * Stopping the console capture must stop its syslog companion, and stopping
   * the companion must clear the console's pointer to it; doing only one side
   * leaves a mapping that resolves to a capture nobody is running.
   */
  const unlinkCompanion = (capture: Capture): void => {
    const companionId = state.companions.get(capture.id);
    if (companionId) {
      state.companions.delete(capture.id);
      const companion = state.captures.get(companionId);
      if (companion) stopCapture(companion, false, "primary capture stopped");
    }
    for (const [primaryId, id] of state.companions) {
      if (id === capture.id) state.companions.delete(primaryId);
    }
  };

  const stopCapture = (capture: Capture, terminateApp: boolean, reason = terminateApp ? "terminated" : "capture stopped"): void => {
    if (state.focusedCapture === capture) state.focusedCapture = undefined;
    stopPush(capture.id);
    stopWatchdog(capture.id);
    // The syslog channel is a companion of the console capture; stop it too so
    // one "stop" does not leave a second bridge running.
    unlinkCompanion(capture);
    // Recent ended captures remain readable, but their live bookkeeping must stop.
    state.recentLines.delete(capture.id);
    state.lastLineAt.delete(capture.id);
    state.silenceNotified.delete(capture.id);
    if (!state.runPhase && ![...state.captures.values()].some((c) => c !== capture && c.running)) stopStatusTicker();
    refreshStatus();
    history.stop(capture, reason);
    capture.stop(terminateApp);
    // The first companion startup owns its rollback. It must not evict an ended capture.
    if (!capture.running && !startingCompanions.has(capture) && state.captures.has(capture.id)) releaseCapture(capture);
  };
  const joinCaptureExits = (captures: Capture[]): Promise<void>[] => captures.map(capture => {
    if (!capture.running) return Promise.resolve();
    return new Promise<void>(resolve => {
      const unsubscribe = capture.onExit(() => { unsubscribe(); resolve(); });
    });
  });

  const trackStoppingCleanup = (cleanup: Promise<void>): void => {
    stoppingCleanups.add(cleanup);
    refreshStatus();
    void cleanup.then(() => { stoppingCleanups.delete(cleanup); refreshStatus(); });
  };


  /**
   * Mirror new lines into the session. Both modes are bounded: a physical-device
   * console is a firehose, so a push carries at most PUSH_MAX_LINES lines and
   * reports how many were dropped instead of flooding the context.
   */
  const pushedCoverage = new WeakMap<Capture, Capture["coverageGaps"]>();
  const flushPush = (capture: Capture): boolean => {
    const mode = capture.pushMode;
    const since = state.pushCursors.get(capture.id);
    if (!mode || since === undefined || shuttingDown) return false;
    const match = capture.pushMatch;
    const read = capture.read({ since, limit: PUSH_MAX_LINES, grep: match });
    const gaps = capture.coverageGaps;
    const coverage = coverageForInterval(gaps, since, read.cursor);
    const newCoverage = coverage.coverageGaps?.length && pushedCoverage.get(capture) !== gaps;
    if (read.lines.length === 0 && read.evicted === 0 && !newCoverage) {
      state.pushCursors.set(capture.id, read.cursor);
      return false;
    }
    if (read.lines.length > 0) {
      state.lastLineAt.set(capture.id, Date.now());
      state.silenceNotified.delete(capture.id);
      const recent = state.recentLines.get(capture.id) ?? [];
      recent.push(...read.lines);
      state.recentLines.set(capture.id, recent.slice(-5));
    }
    refreshStatus();
    const body = formatEvidenceLines(read.lines, false, capture.mode === "console");
    const omitted = read.total - body.shown + (match ? 0 : read.evicted);
    const header = `[xcodebug ${capture.mode}] ${capture.deviceLabel} · ${capture.bundleId} · ${body.shown} new line(s)${omitted > 0 ? ` (+${omitted} older dropped)` : ""} · cursor ${read.cursor}`;
    const note = [
      coverage.coverageGaps?.length ? `\nnote: ${coverage.coverageGaps.length} recorded bridge interruption(s); device output may be missing without a line index` : "",
      read.evicted > 0 ? `\nnote: ${read.evicted} line(s) no longer in memory were not searched${match ? "; matching output in those lines is unknown" : ""}` : "",
      omitted > 0 || body.truncated || read.evicted > 0 ? `\nnote: ${body.truncated ? "output truncated; " : ""}${evidenceLocation(capture)}` : "",
    ].join("");
    try {
      pi.sendMessage(
        {
          customType: CAPTURE_PREFIX,
          content: appendEvidenceNote(`${clipBytes(header, 1024)}\n${body.text}`, note),
          display: false,
          details: { captureId: capture.id, cursor: read.cursor, shown: body.shown, omitted, evicted: read.evicted, ...coverage },
        },
        mode === "wake" ? { deliverAs: "steer", triggerTurn: true } : { deliverAs: "nextTurn" },
      );
      state.pushCursors.set(capture.id, read.cursor);
      pushedCoverage.set(capture, gaps);
    } catch {
      // Keep the cursor so the next live push can retry failed delivery.
    }
    return true;
  };

  const startPush = (
    capture: Capture,
    mode: "context" | "wake",
    match?: string,
    options: { resume?: boolean } = {},
  ): void => {
    // Remember how this capture is mirrored so a reconnected bridge can resume
    // the same push instead of looking alive while the session goes deaf.
    capture.pushMode = mode;
    capture.pushMatch = match;
    // A resume keeps the cursor: restarting from 0 would re-push the whole log.
    if (!options.resume || !state.pushCursors.has(capture.id)) state.pushCursors.set(capture.id, 0);
    state.lastLineAt.set(capture.id, Date.now());
    state.silenceNotified.delete(capture.id);
    const timer = setInterval(() => {
      if (!flushPush(capture)) {
        // A verification run is driven by the user tapping the phone; silence
        // means either the task is done or they walked away. Ask once, never
        // stop the capture on our own.
        const lastAt = state.lastLineAt.get(capture.id) ?? Date.now();
        const silentMs = Date.now() - lastAt;
        if (
          silentMs >= SILENCE_NOTICE_MS &&
          !state.silenceNotified.has(capture.id) &&
          capture.running
        ) {
          state.silenceNotified.add(capture.id);
          try {
            pi.sendMessage(
              {
                customType: CAPTURE_PREFIX,
                content:
                  `[xcodebug] ${capture.bundleId} · no new log lines for ${Math.round(silentMs / 1000)}s. ` +
                  `Still capturing (cursor ${capture.status().cursor}). If nothing was tried on the phone yet, say what to do next - the run keeps listening.`,
                display: true,
                details: { captureId: capture.id, silence: true },
              },
              { deliverAs: "nextTurn" },
            );
          } catch {
            // Session teardown.
          }
        }
        refreshStatus();
      }
    }, PUSH_INTERVAL_MS);
    timer.unref?.();
    state.pushTimers.set(capture.id, timer);
  };

  /**
   * Sleep in short slices so `stop` interrupts a pending reconnect instead of
   * leaving the loop to wake up and probe the device once more after the user
   * has already ended the run.
   */
  const sleepUnlessStopped = async (capture: Capture, ms: number): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!capture.stoppedByUser && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, deadline - Date.now())));
    }
  };
  const isCurrentBridge = (capture: Capture, launch: number, result: Capture["launchResult"]): boolean =>
    state.captures.get(capture.id) === capture && capture.relaunches === launch && capture.launchResult === result;

  /** Corroborate the bridge's app PID with a live installed-main process row. */
  const discoverAppPid = async (
    capture: Capture,
    device: DeviceInfo,
    options: { replaced?: number; signal?: AbortSignal; skipLookup?: boolean },
  ): Promise<void> => {
    const launch = capture.relaunches;
    const result = capture.launchResult;
    const bridgeEnded = new AbortController();
    const offProcessExit = capture.onProcessExit(() => bridgeEnded.abort());
    const offExit = capture.onExit(() => bridgeEnded.abort());
    const signals = [capture.signal, bridgeEnded.signal, AbortSignal.timeout(20_000)];
    if (options.signal) signals.push(options.signal);
    const signal = combineSignals(signals);
    const { processName } = capture;
    let installedPath = capture.installedAppPath;
    const canLookup = !options.skipLookup && processName !== undefined;
    try {
      if (!capture.running || capture.processExited) return;
      while (!signal.aborted && isCurrentBridge(capture, launch, result)) {
        if (canLookup && !installedPath && typeof capture.consoleAppPid === "number" && capture.consoleAppPid !== options.replaced) {
          installedPath = await installedAppPath(device, capture.bundleId, signal) ?? undefined;
        }
        const pid = canLookup && installedPath && (options.replaced === undefined || capture.consoleAppPid !== options.replaced)
          ? (await lookupProcess(device, processName, { attempts: 1, signal, installedPath })).pid : undefined;
        if (signal.aborted || capture.processExited || !isCurrentBridge(capture, launch, result)) return;
        const observed = capture.consoleAppPid;
        if (pid !== undefined && pid !== options.replaced && pid === observed) {
          capture.installedAppPath = installedPath;
          capture.appPid = pid;
          capture.confirmCoverage();
          history.update(capture);
          return;
        }
        if (capture.launchAcknowledged && (!canLookup || observed == null || observed === options.replaced)) return;
        await sleep(500, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      offProcessExit();
      offExit();
    }
  };

  /** One identity/report completion job per owned console-launch result. */
  const crashSearches = new Map<string, {
    launch: number;
    result: Capture["launchResult"];
    identity: Promise<number | undefined>;
    promise: Promise<void>;
  }>();
  const crashSearchAbort = new AbortController();

  /**
   * Look for the crash report of an app whose console bridge went down.
   *
   * The device writes one a few seconds after the process died, so this tries a
   * few times. A missing report is not proof of a crash. The search runs apart
   * from the capture:
   * `stop` a moment later must not call it off, since that is exactly how a run
   * that ends in a crash is wrapped up.
   */
  const fetchCrashReport = async (capture: Capture, device: DeviceInfo, pid: number): Promise<void> => {
    const executable = capture.processName;
    if (!executable || capture.naturalExitAt === undefined) return;
    const launch = capture.relaunches;
    const result = capture.launchResult;
    const since = capture.naturalExitAt - DEVICE_CLOCK_SKEW_MS;
    for (const delay of CRASH_REPORT_DELAYS_MS) {
      await sleep(delay, undefined, { signal: crashSearchAbort.signal });
      if (!isCurrentBridge(capture, launch, result)) return;
      const report = await pullCrashReport(device, executable, { since, pid, directory: dirname(capture.logFile),
        signal: crashSearchAbort.signal });
      if (crashSearchAbort.signal.aborted || !isCurrentBridge(capture, launch, result)) return;
      if (report) {
        capture.crashReport = report.path;
        if (!capture.endReason && report.terminationReason) endCapture(capture, "the app exited");
        capture.terminationReason = report.terminationReason ?? "not recorded in the crash report";
        capture.pushDiagnostic(`system termination: ${capture.terminationReason}`);
        capture.pushDiagnostic(`crash report: ${report.path}`);
        return;
      }
    }
    if (capture.endReason || capture.stoppedByUser) {
      capture.terminationReason = "unavailable: the device returned no matching crash report";
      capture.pushDiagnostic(`system termination: ${capture.terminationReason}`);
    }
  };

  const startCrashReportSearch = (capture: Capture, device: DeviceInfo): void => {
    if (capture.mode !== "console" || capture.naturalExitAt === undefined || capture.crashReport ||
      state.captures.get(capture.id) !== capture) return;
    const launch = capture.relaunches;
    const result = capture.launchResult;
    const existing = crashSearches.get(capture.id);
    if (existing?.launch === launch && existing.result === result) return;
    // The native result identifies an ended launch. Allow the console to drain before checking for contradictions.
    capture.appPid = undefined;
    const identity = (async (): Promise<number | undefined> => {
      const [raw, drained] = await Promise.all([result, capture.waitForExit(2_500)]);
      if (crashSearchAbort.signal.aborted || !isCurrentBridge(capture, launch, result)) return;
      let pid: unknown;
      try {
        const data = asRecord(JSON.parse(raw ?? ""));
        const info = asRecord(data.info);
        if (info.commandType === "devicectl.device.process.launch" && info.outcome === "success") {
          pid = asRecord(asRecord(data.result).process).processIdentifier;
        }
      } catch {
        // Missing or malformed launch output cannot establish instance ownership.
      }
      const observed = capture.consoleAppPid;
      if (!drained || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
        (observed !== undefined && observed !== pid)) {
        capture.terminationReason = "unavailable: the app identity was not verified by the console launch";
        capture.pushDiagnostic(`system termination: ${capture.terminationReason}`);
        return;
      }
      capture.appPid = pid;
      capture.terminationReason = undefined;
      return pid;
    })();
    history.update(capture, { crashStatus: "pending" });
    const promise = (async (): Promise<void> => {
      try {
        const pid = await identity;
        if (pid !== undefined && !crashSearchAbort.signal.aborted && isCurrentBridge(capture, launch, result)) {
          await fetchCrashReport(capture, device, pid);
        }
      } catch (error) {
        if (!crashSearchAbort.signal.aborted && isCurrentBridge(capture, launch, result)) {
          capture.terminationReason = "unavailable: exit diagnostics failed";
          capture.pushDiagnostic(`${capture.terminationReason}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        const current = crashSearches.get(capture.id);
        if (current?.launch === launch && current.result === result) crashSearches.delete(capture.id);
        if (isCurrentBridge(capture, launch, result)) history.update(capture, {
          crashStatus: capture.crashReport ? "found" : crashSearchAbort.signal.aborted ? "cancelled" : "unavailable",
        });
      }
    })();
    crashSearches.set(capture.id, { launch, result, identity, promise });
  };

  const waitForCrashReport = async (capture: Capture, signal?: AbortSignal, timeoutMs?: number): Promise<void> => {
    const job = crashSearches.get(capture.id);
    if (!job || !isCurrentBridge(capture, job.launch, job.result) || signal?.aborted) return;
    const pending = job.promise;
    if (!signal && timeoutMs === undefined) {
      await pending;
      return;
    }
    let onAbort: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelled = new Promise<void>(resolve => {
      onAbort = () => resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) timer = setTimeout(onAbort, timeoutMs);
    });
    try {
      await Promise.race([pending, cancelled]);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  };

  /**
   * End a console capture whose app is no longer the process it launched, and
   * say why where a later read will find it: a capture that just stops looks
   * the same as an app that went quiet.
   */
  const endCapture = (capture: Capture, reason: string): void => {
    const last = lastWords(capture);
    capture.endReason = last ? `${reason}; last line before the bridge ended: "${last}"` : reason;
    capture.pushDiagnostic(`${capture.endReason}; stopping capture`);
    stopCapture(capture, false);
  };

  const syslogProcess = async (device: DeviceInfo, processName: string, bundleId: string, signal?: AbortSignal) => {
    const installedPath = await installedAppPath(device, bundleId, signal);
    if (!installedPath) throw new Error(`Cannot identify the installed app bundle for ${bundleId} on ${device.name}.`);
    const lookup = await lookupProcess(device, processName, { attempts: 1, signal, installedPath });
    signal?.throwIfAborted();
    if (lookup.queryFailed || lookup.pid === undefined) {
      throw new Error(`Cannot identify a unique running process for ${bundleId} on ${device.name}; syslog was not attached by name.`);
    }
    return { installedPath, pid: lookup.pid };
  };

  /**
   * Keep a capture alive for as long as the run lasts.
   *
   * `devicectl --console` is the only channel that carries the app's own
   * stdout/stderr (idevicesyslog sees system logs only). Its process can drop
   * while the app keeps running - a transient CoreDevice error, or the bridge
   * being torn down. Losing it silently would end log capture mid-verification,
   * so reconnect with backoff until the user stops the capture or the app dies.
   *
   * This function also installs the syslog silence watchdog, which only kills a
   * stalled bridge: reattachment is owned solely by the exit hook below.
   */
  const watchExit = (capture: Capture, device: DeviceInfo, onIdentity?: () => Promise<void>, replacedPid?: number): void => {
    let attempts = 0;
    let reconnecting = false;
    let identifying: { bridge: number | undefined; done: Promise<void> } | undefined;
    const identifyConsole = (replaced = replacedPid): Promise<void> => {
      replacedPid = replaced;
      const bridge = capture.pid, launch = capture.relaunches, result = capture.launchResult;
      if (identifying && identifying.bridge === bridge) return identifying.done;
      const done = discoverAppPid(capture, device, { replaced, signal: capture.signal }).then(async () => {
        if (!capture.stoppedByUser && capture.running && !capture.processExited && capture.appPid !== undefined &&
            isCurrentBridge(capture, launch, result)) await onIdentity?.();
      }).catch(error => {
        if (!capture.stoppedByUser) capture.pushDiagnostic(`app identity verification failed: ${(error as Error).message}`);
      }).finally(() => {
        if (identifying?.done === done) identifying = undefined;
      });
      identifying = { bridge, done };
      return trackCaptureCheck(capture, done);
    };
    if (capture.mode === "console" && capture.processName) capture.onLine(() => {
      if (!capture.stoppedByUser && capture.running && !capture.processExited && !reconnecting &&
          !startingConsoles.has(capture) && capture.appPid === undefined &&
          typeof capture.consoleAppPid === "number" && capture.consoleAppPid !== replacedPid) {
        void identifyConsole();
      }
    });
    const pidScoped = capture.mode === "syslog" && capture.installedAppPath !== undefined && capture.processName !== undefined;
    const primaryId = [...state.companions].find(([, id]) => id === capture.id)?.[0];
    const agreesWithPrimary = (pid: number): boolean => {
      if (!primaryId) return true;
      const primary = state.captures.get(primaryId);
      return primary?.running === true && !primary.processExited && primary.appPid === pid;
    };
    const pidIndex = capture.launchArgs.indexOf("-p") + 1;
    let verifiedAt = capture.startedAt, verifiedCursor = 0;
    // A caller-cancelled probe has no identity verdict for the next request.
    let verifying: Promise<boolean | undefined> | undefined;
    const verifySyslog = (caller?: AbortSignal): Promise<boolean | undefined> => {
      if (verifying) return verifying;
      if (capture.stoppedByUser || !capture.running || capture.processExited || reconnecting) return Promise.resolve(false);
      const bridge = capture.pid, filter = capture.launchArgs[pidIndex];
      const checkedAt = Date.now(), checkedCursor = capture.status().cursor;
      const done = (async () => {
        let reason: string;
        const signals = [capture.signal, AbortSignal.timeout(5_000)];
        if (caller) signals.push(caller);
        const probe = combineSignals(signals);
        try {
          const target = await syslogProcess(device, capture.processName!, capture.bundleId, probe);
          if (String(target.pid) === filter && agreesWithPrimary(target.pid)) {
            if (capture.stoppedByUser || capture.pid !== bridge || capture.processExited) return false;
            verifiedAt = checkedAt;
            verifiedCursor = checkedCursor;
            return true;
          }
          reason = `syslog app identity changed or no longer agrees with its primary (pid ${filter} -> ${target.pid})`;
        } catch (error) {
          // A later request cancellation cannot erase a timeout while devicectl is draining.
          if (caller?.aborted && probe.reason === caller.reason) return undefined;
          if (capture.signal.aborted && probe.reason === capture.signal.reason) return false;
          reason = `syslog app identity is unverified: ${(error as Error).message}`;
        }
        capture.interruptCoverage(verifiedAt, verifiedCursor);
        if (capture.stoppedByUser || capture.pid !== bridge || capture.processExited) return false;
        capture.pushDiagnostic(`${reason}; restarting the bridge without a name-only fallback`);
        capture.restartBridge();
        return false;
      })().finally(() => { verifying = undefined; });
      verifying = done;
      return trackCaptureCheck(capture, done);
    };
    if (pidScoped) syslogChecks.set(capture, async signal => {
      // Completion must not accept a snapshot requested before this check began.
      if (verifying && (await verifying) === false) return false;
      signal?.throwIfAborted();
      return (await verifySyslog(signal)) === true;
    });

    /**
     * Reattach a dropped bridge, retrying until the user stops or (console only)
     * the app exits.
     *
     * Both channels use this. `idevicesyslog` can also stop emitting while its
     * process stays alive, so `exit` is not the only entry point - the silence
     * watchdog calls this too. `reconnecting` keeps the two from racing.
     */
    const reconnect = async (): Promise<void> => {
      if (reconnecting) return;
      reconnecting = true;
      try {
        const label = capture.mode === "console" ? "console" : "syslog";
        while (!capture.stoppedByUser) {
          attempts += 1;
          const delay = Math.min(1000 * 2 ** (Math.min(attempts, 5) - 1), 15_000);
          await sleepUnlessStopped(capture, delay);
          if (capture.stoppedByUser) return;
          const diagnosis = crashSearches.get(capture.id);
          if (diagnosis && isCurrentBridge(capture, diagnosis.launch, diagnosis.result)) {
            try {
              await diagnosis.identity;
            } catch {
              // The diagnostic job records the failure; ownership remains unverified.
            }
            if (capture.stoppedByUser) return;
          }

          // Only the console channel ends with the app. PID-scoped syslog
          // rechecks its bundle below without terminating or relaunching it.
          // `listed` is the app's pid as the table has it now, when it could be read.
          const relaunchesApp = capture.mode === "console" && capture.launchArgs.includes("--terminate-existing");
          if (relaunchesApp && !capture.processName) {
            endCapture(capture, "cannot verify ownership of the running app; it is left running");
            return;
          }
          let listed: number | undefined;
          if (capture.mode === "console" && capture.processName) {
            const installedPath = capture.installedAppPath ?? await trackCaptureCheck(capture,
              installedAppPath(device, capture.bundleId, capture.signal));
            if (capture.stoppedByUser) return;
            if (installedPath === undefined) {
              capture.pushDiagnostic("could not identify the installed app; still retrying");
              continue;
            }
            if (installedPath === null) {
              endCapture(capture, "the app is no longer installed");
              return;
            }
            const lookup = await trackCaptureCheck(capture, lookupProcess(device, capture.processName, {
              attempts: 1, signal: capture.signal, installedPath,
            }));
            // A stop that lands during the probe aborts it, which reads as a
            // failed query; carrying on would relaunch an app the user has let go.
            if (capture.stoppedByUser) return;
            if (lookup.queryFailed) {
              capture.pushDiagnostic("could not read the process table; still retrying");
              continue;
            } else if (lookup.pid === undefined) {
              endCapture(capture, "the app exited");
              return;
            } else if (capture.appPid !== undefined && lookup.pid !== capture.appPid) {
              // The console attaches only by launching, so reattaching here would
              // kill whatever started this instance - another session's capture,
              // which would then do the same to this one, or a test runner's app.
              endCapture(
                capture,
                `the app was restarted outside this capture (pid ${capture.appPid} -> ${lookup.pid}) and is left running`,
              );
              return;
            } else if (capture.appPid === undefined && relaunchesApp) {
              endCapture(capture, "cannot verify ownership of the running app; it is left running");
              return;
            } else {
              listed = lookup.pid;
            }
          }

          if (capture.mode === "syslog" && capture.installedAppPath && capture.processName) {
            // Settle the old bridge's evidence before advancing its checkpoint or starting a new bridge.
            if (verifying) await verifying;
            if (capture.stoppedByUser) return;
            const checkedAt = Date.now(), checkedCursor = capture.status().cursor;
            const target = await trackCaptureCheck(capture, syslogProcess(device, capture.processName, capture.bundleId, capture.signal))
              .catch(error => {
                if (!capture.stoppedByUser) capture.pushDiagnostic(`syslog process is unverified; still retrying: ${(error as Error).message}`);
              });
            if (capture.stoppedByUser) return;
            if (!target || !agreesWithPrimary(target.pid)) {
              capture.interruptCoverage(verifiedAt, verifiedCursor);
              if (target) capture.pushDiagnostic("waiting for the primary console to verify its app process");
              continue;
            }
            if (capture.launchArgs[pidIndex] !== String(target.pid)) {
              capture.interruptCoverage(verifiedAt, verifiedCursor);
              capture.launchArgs[pidIndex] = String(target.pid);
            }
            verifiedAt = checkedAt;
            verifiedCursor = checkedCursor;
          }
          capture.pushDiagnostic(`reconnecting ${label} bridge (attempt ${attempts})`);
          capture.resetForReconnect();
          try {
            await startCapture(capture);
            if (capture.stoppedByUser) return;
            attempts = 0;
            // Resume pushing for whichever channel this is. The active-id check
            // cannot gate this: a syslog companion is never the active capture.
            if (capture.pushMode && state.pushTimers.get(capture.id) === undefined) {
              startPush(capture, capture.pushMode, capture.pushMatch, { resume: true });
            }
            // devicectl attaches a console only by launching, and this launch
            // terminates the instance that was running.
            if (relaunchesApp) {
              capture.relaunches += 1;
              capture.pushDiagnostic(
                `console bridge reattached - this relaunched the app (relaunch ${capture.relaunches}), so the state it had is gone`,
              );
            } else {
              capture.pushDiagnostic(`${label} bridge reattached`);
            }
            if (capture.mode === "console") void identifyConsole(relaunchesApp ? listed : undefined);
            history.update(capture, { crashStatus: undefined });
            return;
          } catch (error) {
            capture.pushDiagnostic(`reconnect failed: ${(error as Error).message}`);
          }
        }
      } finally {
        reconnecting = false;
        reconnectingCaptures.delete(capture);
        if (!capture.stoppedByUser && capture.running) startStatusTicker();
        else refreshStatus();
      }
    };

    capture.onProcessExit(() => startCrashReportSearch(capture, device));

    capture.onExit((code, signal) => {
      stopPush(capture.id);
      const reason = signal ? `signal ${signal}` : `exit ${code ?? "?"}`;
      capture.pushDiagnostic(`bridge ended (${reason})`);

      // A user stop is the only reason not to reconnect. Both channels are
      // reconnected: the syslog bridge can drop while the app is perfectly
      // healthy, and losing it silently would leave the console channel with no
      // backup - exactly the gap dual-channel exists to cover.
      if (capture.stoppedByUser) {
        reconnectingCaptures.delete(capture);
        releaseCapture(capture);
        return;
      }
      reconnectingCaptures.add(capture);
      startStatusTicker();
      flushPush(capture);
      // Always hand off. If a reconnect loop is already running it returns at
      // once and keeps retrying on its own; if none is running, this starts it.
      // An earlier version skipped this while the watchdog was restarting, which
      // could leave the bridge dead with no loop alive to revive it.
      void reconnect();
    });

    // `idevicesyslog` can go silent while its process stays alive - no exit, no
    // error, just nothing more. The exit hook above never fires in that case, so
    // a stalled bridge is only detectable by watching the line flow.
    //
    // Silence by itself is ambiguous: an app that is simply idle looks exactly
    // like a hung bridge, and restarting on that signal alone churned a healthy
    // bridge every 30s. The console channel is the tie-breaker - it carries the
    // app's stdout/stderr *and* os_log, so while it is still receiving lines the
    // app is emitting and syslog's silence is real. When both are quiet, nothing
    // is happening and there is nothing to repair.
    //
    // PID-scoped standalone bridges can be verified without guessing from silence.
    // Name-only standalone bridges still have no silence watchdog.
    if (primaryId || pidScoped) {
      const timer = setInterval(async () => {
        if (capture.stoppedByUser || reconnecting) return;
        if (pidScoped && !await verifySyslog()) return;
        if (!primaryId || capture.stoppedByUser || reconnecting || capture.processExited) return;
        const primary = state.captures.get(primaryId);
        const appEmitting =
          primary?.running === true && Date.now() - primary.lastLineAt < SYSLOG_SILENCE_MS;
        if (!appEmitting) return;
        if (Date.now() - capture.lastLineAt < SYSLOG_SILENCE_MS) return;
        capture.pushDiagnostic(`syslog silent for ${Math.round(SYSLOG_SILENCE_MS / 1000)}s while the app is still logging; restarting the bridge`);
        // Kill without `stop()`: that would record a user intent this watchdog
        // does not have, and clearing it afterwards could undo a real stop.
        // Reattaching is left to the exit hook, which is the single path that
        // owns reconnection - calling it here too is what used to race.
        capture.lastLineAt = Date.now();
        capture.restartBridge();
      }, 5_000);
      timer.unref?.();
      state.watchdogs.set(capture.id, timer);
    }
  };


  /** Retire a superseded bridge on this phone, including one awaiting a reconnect. */
  const stopRunningCaptures = async (deviceId: string, bundleId: string | undefined, processName?: string): Promise<void> => {
    const running = [...state.captures.values()].filter(capture =>
      capture.deviceId === deviceId && !capture.stoppedByUser &&
      ((bundleId !== undefined && capture.bundleId === bundleId) ||
        (processName !== undefined && capture.processName === processName &&
          (bundleId === undefined || (capture.mode === "syslog" && capture.bundleId === capture.processName)))),
    );
    for (const capture of running) {
      stopCapture(capture, false);
    }
    for (const capture of running) {
      await capture.waitForExit(3_000);
    }
  };

  const captureMatchesDevice = (capture: Capture, selector: string): boolean =>
    matchesDevice(selector, capture.deviceLabel, capture.deviceId, capture.udid);

  const startMatchesDevice = ({ target, requestedDevice, captureId }: PendingStart, selector?: string): boolean => {
    if (selector === undefined) return true;
    if (matchesDevice(selector, target.device, target.deviceId, target.udid)) return true;
    if (captureId) return false;
    // A failed start must also block the original partial selector and earlier aliases of the same phone.
    const requested = requestedDevice?.trim().toLowerCase();
    if (matchesDevice(selector, requested)) return true;
    if (target.deviceId) {
      for (const capture of state.captures.values()) {
        const samePhone = target.udid && capture.udid ? target.udid === capture.udid : target.deviceId === capture.deviceId;
        if (samePhone && captureMatchesDevice(capture, selector)) return true;
      }
      return false;
    }
    if (!requested) return true;
    // As in resolveDevice, only consider partial names when no exact identity is known.
    let exact = false, partial = false;
    for (const capture of state.captures.values()) {
      if (captureMatchesDevice(capture, requested)) {
        if (captureMatchesDevice(capture, selector)) return true;
        exact = true;
      } else if (!exact && !partial && captureMatchesDevice(capture, selector)) {
        partial = [capture.deviceLabel, capture.deviceId, capture.udid].some(value => value?.toLowerCase().includes(requested));
      }
    }
    return !exact && partial;
  };

  const activeCaptures = (selector?: string): Map<string, Capture> => {
    const active = new Map<string, Capture>();
    for (const capture of state.captures.values()) {
      if (capture.stoppedByUser || isCompanion(capture) || (selector !== undefined && !captureMatchesDevice(capture, selector))) continue;
      active.set(capture.deviceId, capture);
    }
    return active;
  };

  const activeCapture = (selector?: string): Capture | undefined => {
    const active = activeCaptures(selector);
    if (active.size > 1) throw new Error("Several devices have active captures. Pass captureId or a unique device identifier.");
    return selector === undefined ? state.focusedCapture : active.values().next().value;
  };

  const requireCapture = (captureId?: string, device?: string, start?: PendingStart): Capture => {
    if (start) {
      if (!start.captureId) throw new Error(`Previous ${start.action} failed to start a capture. Pass captureId to read an earlier run.`);
      activeCapture(device); // Preserve the ambiguity check even when the queue supplies the ID.
      captureId = start.captureId;
    }
    if (captureId !== undefined) {
      const capture = state.captures.get(captureId);
      if (capture && (device === undefined || captureMatchesDevice(capture, device))) return capture;
      throw new Error(`Unknown capture "${captureId}"${device === undefined ? "" : ` on ${device}`}.`);
    }
    const selected = activeCapture(device);
    if (selected) return selected;
    const knownCaptures = [...state.captures.values()].filter(capture => device === undefined || captureMatchesDevice(capture, device));
    const running = knownCaptures.filter(capture => capture.running && !capture.stoppedByUser && !isCompanion(capture));
    const capture = knownCaptures.length === 1 ? knownCaptures[0] : running.length === 1 ? running[0] : undefined;
    if (!capture) {
      const known = knownCaptures.map(
        (item) => `${item.id} (${item.deviceLabel}, ${item.mode}${item.running ? ", running" : ", ended"})`,
      );
      // Naming the ids matters here: several captures means the caller must pick
      // one, and an empty selector in the message reads like a bug in the tool.
      throw new Error(
        known.length > 0
          ? `Several captures exist and none is active - pass captureId. Known: ${known.join(", ")}`
          : "No active capture. Run xcodebug with action=launch (or action=syslog) first.",
      );
    }
    return capture;
  };

  const resolveDeviceParam = async (selector: string | undefined): Promise<DeviceInfo> => {
    // A unique live match takes precedence over old capture names even if USB validation fails.
    const start = activeOperation?.start;
    const { device } = await resolveDevice(selector, start && (match => recordDevice(start.target, match)));
    return device;
  };

  type PodIssue = { reason: string; installNeeded: boolean };

  const prepareRun = async (options: {
    root: string;
    installPods?: boolean;
    timeoutSeconds?: number;
    signal?: AbortSignal;
    onUpdate?: (text: string) => void;
    containerPath?: string;
    scheme?: string;
    extraArgs?: readonly string[];
    workspace?: PodWorkspace;
    /** Read-only previews omit the installation log directory. */
    logRoot?: string;
  }): Promise<{
    report: ChangeReport;
    notes: string[];
    rescan: () => Promise<{ report: ChangeReport; podIssue?: PodIssue }>;
    recheckPods?: () => Promise<PodIssue | undefined>;
    recheckMigration?: () => Promise<PodIssue | undefined>;
    podInstallNeeded?: boolean;
    podInstall?: string;
    podInstallFailure?: { exitCode: number; timedOut: boolean; logFile: string };
  }> => {
    const { workspace: podWorkspace, containerPath, signal, logRoot } = options;
    const inspectMigration = podWorkspace && containerPath && options.installPods === undefined
      ? () => reactNativeSwiftPMProject(containerPath, podWorkspace.directory, options.scheme, options.extraArgs, signal)
      : undefined;
    const migration = await inspectMigration?.();
    signal?.throwIfAborted();
    const skip = migration?.skipPodInstall === true;
    const recheckMigration = skip && inspectMigration ? async (): Promise<PodIssue | undefined> => {
      const current = await inspectMigration();
      signal?.throwIfAborted();
      if (!current?.skipPodInstall || current.project !== migration.project) {
        return { reason: "React Native SwiftPM migration inputs changed", installNeeded: false };
      }
    } : undefined;
    const workspace = skip ? undefined : podWorkspace;
    const preview = logRoot === undefined;
    const baseline = workspace ? await readFile(workspace.stateFile, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    }) : "";
    const [previousGeneration, installedSources, installedManifest] = baseline.split("\n");
    let generation = previousGeneration;
    const podSources = workspace !== undefined && options.installPods !== false;
    const podContainer = workspace && containerPath ? join(workspace.directory, basename(containerPath)) : undefined;
    const readLocks = () => podContainer ? checkPodLockSync(podContainer) : undefined;
    const scan = async () => {
      const report = await detectChanges(options.root, containerPath, {
        extraArgs: options.extraArgs, podSources, podGeneration: generation,
      });
      // Sample Pods after Git, SwiftPM and xcconfig inputs so a removal during the scan is visible.
      const locks = await readLocks();
      if (locks?.manifestIdentity && !report.unavailable) {
        report.fingerprint = hashString(`${report.fingerprint}:${locks.manifestIdentity}`);
      }
      const reason = locks?.inspectionError ?? (workspace && (!locks || (!podSources && !locks.synced))
        ? locks?.reason ?? "Podfile unavailable" : undefined);
      if (reason) {
        report.unavailable = true;
        report.needsBuild = true;
        report.reason ??= reason;
      }
      return { report, locks };
    };
    let { report, locks } = await scan();
    const podChange = (checked: typeof locks): PodIssue | undefined => {
      const reason = !checked?.synced ? checked?.reason ?? "Podfile unavailable"
        : checked.manifestIdentity !== locks?.manifestIdentity ? "Pods installation changed" : undefined;
      return reason ? { reason, installNeeded: podSources && checked !== undefined } : undefined;
    };
    const rescan = async () => {
      const { report, locks: checked } = await scan();
      const migrationIssue = await recheckMigration?.();
      const podIssue = migrationIssue ?? (podSources ? podChange(checked) : undefined);
      locks = checked;
      if (migrationIssue) return { report: { ...report, unavailable: true, needsBuild: true, reason: migrationIssue.reason }, podIssue };
      return { report, podIssue };
    };
    const notes: string[] = [];
    if (migration) {
      const project = basename(migration.project);
      notes.push(skip ? `pod install skipped: ${project} uses React Native SwiftPM (.spm-injected.json)`
        : `note: ${project} has a React Native SwiftPM migration marker, but its Podfile differs from the template. ` +
          "If this app does not need Pods, pass installPods=false in the agent session.");
    }
    let podInstall: string | undefined;
    if (podSources && !locks) {
      if (preview) return { report, notes, rescan };
      throw new Error(`Podfile unavailable in ${workspace.directory}. Run again to resolve the workspace.`);
    }
    if (report.podSourceError) {
      return { report, notes, rescan };
    }
    const why = locks && !locks.synced ? locks.reason
      : report.podSourceList === undefined ? undefined
      : !installedManifest ? "no recorded Pods installation"
      : installedManifest !== locks?.manifestIdentity ? "Pods installation changed outside xcodebug"
      : installedSources !== report.podSourceList ? "pod installation inputs changed" : undefined;
    if (workspace && podSources && why) {
      if (preview) return { report, podInstallNeeded: true, notes, rescan };
      options.onUpdate?.(`pod install (${why})…`);
      const appliedSources = report.podSourceList;
      generation = randomUUID();
      const saveState = async (sources = "", manifest = "") => {
        const temporary = `${workspace.stateFile}.${generation}`;
        try {
          await writeFile(temporary, `${generation}\n${sources}\n${manifest}\n`, { mode: 0o600, flag: "wx" });
          await rename(temporary, workspace.stateFile);
        } finally {
          await rm(temporary, { force: true });
        }
      };
      if (!(await stat(join(workspace.directory, "Podfile"))).isFile()) {
        throw new Error(`Podfile unavailable in ${workspace.directory}.`);
      }
      // Invalidate the old generation even if CocoaPods stops midway through writing its project.
      await saveState();
      const outcome = await runPodInstall(workspace.directory, {
        timeoutMs: (options.timeoutSeconds ?? 900) * 1000,
        signal,
        logFile: join(logRoot, `pod-install-${timestamp()}-${generation}.log`),
        onProgress,
      });
      signal?.throwIfAborted();
      const { exitCode, timedOut, logFile } = outcome;
      podInstall = `${outcome.message}\nlog: ${logFile}`;
      if (!outcome.ok) return { report, podInstall, podInstallFailure: { exitCode, timedOut, logFile }, notes, rescan };
      onProgress?.("verifying the Pods installation");
      ({ report, locks } = await scan());
      let invalid = report.podSourceError;
      if (!locks?.synced) {
        invalid = locks?.reason ?? "Podfile or lock files unavailable after pod install";
      } else if (!outcome.manifestIdentity || locks.manifestIdentity !== outcome.manifestIdentity) {
        invalid = "Pods/Manifest.lock changed or was unavailable during post-install verification";
      } else if (!invalid && appliedSources !== report.podSourceList) {
        invalid = "pod installation inputs changed during pod install";
      }
      if (invalid) return { report, podInstall: `${podInstall}\n${invalid}`,
        podInstallFailure: { exitCode, timedOut, logFile }, notes, rescan };
      if (report.podSourceList !== undefined) await saveState(report.podSourceList, outcome.manifestIdentity);
    } else if (!options.workspace && options.installPods !== false && report.podsNeedingInstall.length) {
      notes.push(`pod install skipped: no Podfile beside ${containerPath ?? "the container"} (source list changed in ${report.podsNeedingInstall.join(", ")})`);
    }

    const recheckPods = async () => {
      const checked = await readLocks();
      const change = podChange(checked);
      if (change && podSources && !preview) {
        throw new Error(`${change.reason} while verifying the cached app. Run again to prepare the workspace before building.`);
      }
      return change ?? (checked?.inspectionError ? { reason: checked.inspectionError, installNeeded: false } : undefined);
    };
    return { report, podInstall, notes, rescan, recheckPods: workspace ? recheckPods : undefined, recheckMigration };
  };

  const buildToolchain = async (cwd: string) => {
    const { DEVELOPER_DIR, TOOLCHAINS } = process.env;
    const result = await runCommand("xcodebuild", ["-version"], { cwd, timeoutMs: 15_000, maxBytes: 4096, workspaceLock: "hold" });
    const version = result.stdout.trim();
    if (result.code !== 0 || result.timedOut || result.truncated || !version) return undefined;
    return { signature: JSON.stringify([version, DEVELOPER_DIR ?? "", TOOLCHAINS ?? ""]),
      buildVersion: /^Build version ([^\r\n]+)/m.exec(version)?.[1] };
  };

  type BuildStore = { logDir: string; key: string };
  type BuildCandidate = { store: BuildStore; build: CachedBuild; toolchain: string; fromHistory?: boolean };
  const restoreBuild = async (store: BuildStore, root: string, target: BuildTarget,
    device: DeviceInfo, cache: string, report: ChangeReport): Promise<BuildCandidate | undefined> => {
    const logRoot = store.logDir;
    const directory = await lstat(logRoot).catch(error => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!directory) return;
    if (!directory.isDirectory()) throw new Error(`Cannot trust the storage directory: ${logRoot}`);
    const receipt = await readBuildReceipt(logRoot, store.key);
    const legacy = receipt === undefined ? savedBuildRuns(logRoot) : undefined;
    if (!receipt?.build && !legacy?.length) return;
    const ownedApp = (path: string) => dirname(dirname(path)) === logRoot && path.endsWith(".app") &&
      PRODUCT_DIRECTORY.test(basename(dirname(path)));
    if (receipt !== undefined) {
      if (receipt.build && receipt.toolchain && ownedApp(receipt.build.appPath)) {
        const name = productLogName(logRoot, receipt.build);
        if (name) receipt.build.logFile = join(logRoot, name);
        return { store, build: receipt.build, toolchain: receipt.toolchain };
      }
      return;
    }
    if (report.unavailable || process.env.TOOLCHAINS) return;
    const toolchain = await buildToolchain(root);
    if (!toolchain?.buildVersion) return;
    let buffer: Buffer | undefined;
    for (const run of legacy ?? []) {
      const build = run.build;
      if (!build?.fingerprint || !build.product || !build.logFile || !ownedApp(build.appPath) ||
          run.projectRoot !== report.repoRoot || (run.udid ?? run.deviceId) !== (device.udid ?? device.id) ||
          build.workspace !== target.workspace || build.project !== target.project || build.scheme !== target.scheme ||
          build.configuration !== target.configuration || build.fingerprint !== report.fingerprint) continue;
      try {
        const name = productLogName(logRoot, build);
        if (!name && await realpath(dirname(build.logFile)) !== logRoot) continue;
        const logFile = join(logRoot, name ?? basename(build.logFile));
        const file = await open(logFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        let header: string;
        try {
          if (!(await file.stat()).isFile()) continue;
          buffer ??= Buffer.alloc(16_384);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          header = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
        } finally { await file.close(); }
        const data = target.derivedDataPath ? join(target.derivedDataPath, basename(cache)) : join(cache, "DerivedData");
        if (!header.includes(`-derivedDataPath ${data} `) || !header.includes(`SYMROOT=${join(cache, "Products")} `)) continue;
        const stamp = await runCommand("/usr/libexec/PlistBuddy", ["-c", "Print :DTXcodeBuild", join(build.appPath, "Info.plist")], { timeoutMs: 15_000 });
        if (stamp.code !== 0 || stamp.stdout.trim() !== toolchain.buildVersion) continue;
        return { store, fromHistory: true, toolchain: toolchain.signature, build: {
          fingerprint: build.fingerprint, product: build.product, appPath: build.appPath,
          logFile, gitHead: build.gitHead, bundleId: run.bundleId || undefined,
          executable: await readBundleExecutable(build.appPath),
        } };
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
  };

  const checkBuild = async (gate: Awaited<ReturnType<typeof prepareRun>>, root: string, candidate?: BuildCandidate,
    force?: boolean, signal?: AbortSignal, cache?: string) => {
    if (force || gate.podInstallNeeded || gate.report.unavailable || !candidate || candidate.build.fingerprint !== gate.report.fingerprint) {
      return { gate, needsBuild: true };
    }
    const built = candidate.build;
    try {
      return await withStorageLock(dirname(built.appPath), signal, async () => {
        const product = await directorySignature(built.appPath);
        const issue = await gate.recheckPods?.();
        if (issue) {
          const report = { ...gate.report, unavailable: true, needsBuild: true, reason: issue.reason };
          return { gate: { ...gate, report, podInstallNeeded: issue.installNeeded }, needsBuild: true };
        }
        if (product !== built.product || candidate.toolchain !== (await buildToolchain(root))?.signature) return { gate, needsBuild: true };
        // Another client can invalidate the receipt during the bundle walk.
        const current = await readBuildReceipt(candidate.store.logDir, candidate.store.key);
        const reusable = current === undefined ? candidate.fromHistory === true
          : current.build?.appPath === built.appPath && current.toolchain === candidate.toolchain;
        const migrationIssue = reusable ? await gate.recheckMigration?.() : undefined;
        if (migrationIssue) {
          const report = { ...gate.report, unavailable: true, needsBuild: true, reason: migrationIssue.reason };
          return { gate: { ...gate, report, notes: [] }, needsBuild: true };
        }
        if (reusable && cache) {
          // Refresh the reuse grace period before releasing the verification lock.
          await retainBuildReceipt(candidate.store.logDir, candidate.store.key, built,
            candidate.fromHistory ? candidate.toolchain : undefined, cache);
        }
        return { gate, needsBuild: !reusable };
      });
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return { gate, needsBuild: true };
      throw error;
    }
  };

  /**
   * Remember a successful build so the next run of the same target can reuse it.
   *
   * `before` is the tree the build started from. If the tree is different once
   * the build is over, something changed while it ran, and whether that change
   * made it into the product is unknowable - so the build is not remembered, the
   * next run builds again, and the returned note says why.
   */
  const rememberBuild = async (
    root: string,
    before: ChangeReport,
    rescan: Awaited<ReturnType<typeof prepareRun>>["rescan"],
    outcome: BuildOutcome,
    store: BuildStore,
    toolchain: string | undefined,
  ): Promise<{ product?: string; note?: string }> => {
    if (!outcome.appPath) return {};
    const product = before.unavailable ? undefined : await directorySignature(outcome.appPath);
    const { report: after, podIssue } = product === undefined ? { report: before, podIssue: undefined } : await rescan();
    if (podIssue) return { note: `build was not cached because dependency inputs changed (${podIssue.reason})` };
    if (after.unavailable) return { note: `build was not cached because change detection was unavailable (${after.reason ?? "unknown"})` };
    if (after.fingerprint !== before.fingerprint) {
      return { note: "the working tree changed while this was building, so the next run builds again instead of reusing it" };
    }
    if (product === undefined) return {};
    if (!toolchain || toolchain !== (await buildToolchain(root))?.signature) {
      return { note: "build was not cached because the Xcode toolchain changed or could not be verified" };
    }
    const build = {
      fingerprint: after.fingerprint,
      gitHead: before.gitHead,
      appPath: outcome.appPath,
      logFile: outcome.logFile,
      product,
      bundleId: outcome.bundleId,
      executable: outcome.executable,
    };
    try { await writeBuildReceipt(store.logDir, store.key, build, toolchain); }
    catch (error) { return { note: `Could not save the build receipt: ${(error as Error).message}` }; }
    return { product };
  };

  const prepareProduct = async (ctx: ExtensionContext, root: string, config: ProjectConfig, params: ToolParams,
    device: DeviceInfo, execution: ActionContext, signal?: AbortSignal, onUpdate?: ActionUpdate) => {
    const selected = await selectContainer(root, config, params);
    const containerPath = selected.workspace ?? selected.project;
    const logRoot = await resolveLogRoot(logDir(ctx));
    execution.logRoot = logRoot;
    const preview = params.action === "buildStatus";
    return withPodWorkspace(containerPath, signal, async workspace => {
      onProgress?.("checking project and dependency inputs");
      const extraArgs = projectBuildArgs(config, params);
      execution.phase = "changes";
      let gate = await prepareRun({
        root, containerPath, workspace, extraArgs, scheme: params.scheme ?? config.scheme,
        installPods: params.installPods, timeoutSeconds: params.timeoutSeconds,
        signal, logRoot: preview ? undefined : logRoot,
        onUpdate: text => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
      });
      if (gate.report.podSourceError && params.action !== "buildStatus") {
        const failure: ActionResult = {
          content: [{ type: "text", text: `Cannot verify the Pods installation inputs: ${gate.report.podSourceError}` }],
          details: { report: gate.report },
          isError: true,
        };
        return { failure };
      }
      if (gate.podInstallFailure) {
        execution.phase = "podInstall";
        const failure: ActionResult = {
          content: [{ type: "text", text: [...gate.notes, gate.podInstall, "", describeChanges(gate.report)].join("\n") }],
          details: { report: gate.report, ...gate.podInstallFailure },
          isError: true,
        };
        return { failure };
      }
      execution.phase = "project";
      onProgress?.("resolving the Xcode scheme");
      const target = await withContainer(root, config, params, selected);
      if (params.scheme === undefined && config.scheme === undefined && !gate.podInstallNeeded && !gate.report.podSourceError) {
        execution.phase = "changes";
        const { report, podIssue } = await gate.rescan();
        const sourcesChanged = report.podSourceList !== gate.report.podSourceList;
        if (params.action !== "buildStatus") {
          if (report.podSourceError) throw new Error(`Cannot verify the Pods installation inputs: ${report.podSourceError}`);
          const reason = podIssue?.reason ?? (sourcesChanged ? "The Pods installation inputs changed" : undefined);
          if (reason) throw new Error(`${reason} during scheme discovery. Run again to update Pods before building.`);
        }
        gate = { ...gate, report, podInstallNeeded: podIssue?.installNeeded ?? sourcesChanged,
          notes: podIssue && gate.recheckMigration ? [] : gate.notes };
      }
      recordBuildTarget(execution.target, target);
      const key = buildKeyOf(target, device, root);
      const { cache } = await buildDirectories(target, device, root, logRoot);
      const store = { logDir: logRoot, key: JSON.stringify([key, cache]) };
      const force = params.force || (params.action === "launch" && params.build === true);
      onProgress?.("checking the saved product");
      const candidate = preview || !force ? await restoreBuild(store, root, target, device, cache, gate.report) : undefined;
      execution.phase = "build";
      const cached = candidate?.build;
      const decision = await checkBuild(gate, root, candidate, force, signal, preview ? undefined : cache);
      if (!preview && decision.gate !== gate) {
        throw new Error(`${decision.gate.report.reason} while verifying the cached app. Run again to prepare the workspace before building.`);
      }
      gate = decision.gate;
      const { needsBuild } = decision;
      let outcome: BuildOutcome | undefined;
      let remembered: Awaited<ReturnType<typeof rememberBuild>> | undefined;
      let cleared: string | undefined;
      if (!preview && needsBuild) {
        setRunPhase(`building ${target.scheme} for ${device.name}`);
        let toolchain: string | undefined;
        outcome = await buildForDevice(target, device, {
          logDir: logRoot, cwd: root, signal, timeoutMs: (params.timeoutSeconds ?? 0) * 1000,
          onProgress: text => setRunPhase(text), onReminder: text => ctx.ui.notify(text, "warning"),
          beforeBuild: async () => {
            await writeBuildReceipt(store.logDir, store.key);
            if (!gate.report.unavailable) toolchain = (await buildToolchain(root))?.signature;
          },
          beforeCompile: gate.recheckMigration && (async () => {
            const issue = await gate.recheckMigration?.();
            if (issue) throw new Error(`${issue.reason} before compilation. Run again to prepare the workspace.`);
          }),
          afterBuild: async built => { remembered = await rememberBuild(root, gate.report, gate.rescan, built, store, toolchain); },
        });
        if (outcome.ok) cleared = await clearArchiveBeforeNewRun(logRoot);
      }
      return { target, gate, cached, outcome, notRemembered: remembered?.note, cleared, needsBuild,
        product: needsBuild ? remembered?.product : cached?.product };
    }, () => setRunPhase("build · waiting for this workspace's Pods"));
  };

  /**
   * Run a shell command to completion, then stop the capture it was watching
   * and report what the run produced.
   *
   * This is the whole `await` action, and also the second phase of
   * `/xcodebug 分析xxx command="<shell line>"`: the phrase describes the goal,
   * the command is the automated driver for it, and the capture is stopped only
   * when the driver exits - never on a timer or a silence heuristic, both of
   * which used to end runs the user had not finished.
   */
  const runCaseThenStop = async (
    params: ToolParams,
    signal: AbortSignal | undefined,
    root: string,
  ): Promise<{ text: string; details: Record<string, unknown>; isError: boolean }> => {
    const timeoutMs = Math.min(Math.max(1, params.timeoutSeconds ?? 1_800), 7_200) * 1000;
    const startedAt = Date.now();
    // The capture is optional on purpose: a case run with nothing being
    // captured still reports its exit code instead of failing.
    const target = params.captureId !== undefined ? requireCapture(params.captureId, params.device)
      : params.action === "stop" ? undefined : activeCapture(params.device);
    if (!target && params.device !== undefined && params.action === "await") throw new Error(`No active capture on ${params.device}.`);

    const label = params.command;
    if (!label) throw new Error('await needs command="<shell line>".');
    const unavailable = shellUnavailable(params.action);
    if (unavailable) return { text: unavailable.content[0]!.text, details: unavailable.details, isError: true };
    const success = toFilter(params.successMatch, params.regex);
    const failure = toFilter(params.failureMatch, params.regex);
    const checking = success !== undefined || failure !== undefined;
    if (checking && target && !await verifyCaptureIdentity(target, signal)) {
      return { text: "Log assertions require a verified app identity. The command was not started.",
        details: { verdict: "capture_unavailable", captureId: target.id }, isError: true };
    }
    const before = target?.status();
    if (checking && (!target || !before?.running || target.processExited || target.stoppedByUser || before.error)) {
      return { text: "Log assertions require a running capture. The command was not started.",
        details: { verdict: "capture_unavailable", captureId: target?.id }, isError: true };
    }
    const since = before?.cursor ?? 0;
    const coverage = target?.coverageSince;
    const relaunchesAtStart = before?.relaunches ?? 0;
    const command = commandIdentity(label, startedAt);
    if (target) history.update(target, { command });
    const result = await runCommand("/bin/sh", ["-lc", label], {
      cwd: root,
      timeoutMs,
      signal,
      // Keep the tail only: a full test log can run to megabytes, and the
      // console capture already holds the app side of the story.
      maxBytes: 400_000,
    });
    const verified = !checking || !target || signal?.aborted === true || await verifyCaptureIdentity(target, signal).catch(error => {
      if (!signal?.aborted) throw error;
      return false;
    });
    const after = target?.status();
    const endedAt = Date.now();
    const durationMs = endedAt - startedAt;
    const elapsedS = Math.round(durationMs / 1000);
    let continuous = verified && target !== undefined && after?.running === true && !after.error && !target.processExited &&
      !target.stoppedByUser && coverage !== Infinity && target.coverageSince === coverage &&
      after.relaunches === relaunchesAtStart && after.pid === before?.pid;
    let until = after?.cursor ?? since;

    // Stopping is scoped to the targeted capture: a second app under debug
    // keeps streaming. Completion leaves the app running unless a concurrent
    // bare stop explicitly requested termination with keepApp=false.
    let captureNote = "no capture was running; nothing to stop";
    if (target) {
      // A bridge that is already down went down by itself, and the reply has to
      // say so: "the case ran" and "the app died under the case" must not read
      // alike. Stopping still matters then - it calls off a pending reattach,
      // which would relaunch the app now that the case is over.
      const wasRunning = target.running && !target.processExited;
      const wasUserStopped = target.stoppedByUser && !target.endReason;
      stopCapture(target, activeOperation?.controller.signal === signal && activeOperation?.terminateCaptures === true);
      // Report collection is independent; stop a queued reattach before awaiting it.
      if (!wasRunning && !wasUserStopped) await waitForCrashReport(target, signal);
      const drained = await target.waitForExit(5_000);
      const how = wasRunning
        ? `stopped ${target.id}`
        : wasUserStopped
          ? `${target.id} was already stopped`
          : `warning: ${target.id} was no longer capturing when the command finished${whyEnded(target)}`;
      const status = target.status();
      until = status.cursor;
      continuous &&= drained && !status.error && target.coverageSince === coverage && status.relaunches === relaunchesAtStart;
      const added = Math.max(0, status.lineCount - (before?.lineCount ?? 0));
      captureNote = `${how} · ${added} new line(s) · ${status.logFile}`;
      if (!drained || status.error) captureNote += `\nwarning: capture evidence is incomplete (${status.error ?? "log drain did not complete"})`;
      const relaunched = target.relaunches - relaunchesAtStart;
      if (relaunched > 0) {
        captureNote += `\nwarning: a console reattach relaunched the app ${relaunched} time(s) during this run; lines after a relaunch come from a fresh instance`;
      }
    }

    const checked = checking && target && after && !signal?.aborted
      ? await checkRunEvidence(target, { since, until, continuous, success, failure, signal }) : undefined;
    // A stop during output or capture drain cannot undo an earlier failure or timeout.
    const cancelled = result.cancelled === true || (signal?.aborted === true && !result.timedOut && result.code === 0);
    const runVerdict = cancelled ? "cancelled" : result.timedOut ? "command_timed_out"
      : target?.crashReport && target.naturalExitAt !== undefined && target.naturalExitAt >= startedAt ? "app_crashed"
        : result.code !== 0 ? "command_failed"
        : checked?.verdict ?? "passed";
    if (target) history.update(target, { command: { ...command, endedAt, durationMs,
      exitCode: result.code, timedOut: result.timedOut, cancelled, verdict: runVerdict } });

    const verdict = cancelled
      ? "cancelled"
      : result.timedOut
        ? `timed out after ${timeoutMs / 1000}s (process killed)`
        : `exit ${result.code}`;
    const tail = lastLines(`${result.stdout}\n${result.stderr}`, 40);
    const text = [
      `awaited ${label} · ${verdict} · ${elapsedS}s`,
      captureNote,
      params.action === "await" ? `run verdict: ${runVerdict}` : "",
      checked ? `capture lines (${since}, ${checked.evidence.until}] · missing ${checked.evidence.missing}` : "",
      checked?.evidence.successLine !== undefined ? `required log matched at ${checked.evidence.successLine}` : "",
      checked?.evidence.failureLine !== undefined ? `forbidden log matched at ${checked.evidence.failureLine}` : "",
      target ? `next: xcodebug action=logs captureId=${target.id} since=${since} - analyse the app side of this run` : "",
      tail ? `--- last output ---\n${tail}` : "",
    ].filter(Boolean).join("\n");

    return {
      text,
      details: {
        command: params.command,
        exitCode: result.code,
        timedOut: result.timedOut,
        cancelled,
        elapsedSeconds: elapsedS,
        verdict: runVerdict,
        evidence: checked?.evidence,
        commandSummary: { label: command.label, durationMs, outputTruncated: result.truncated },
        captureId: target?.id,
        target: target && { captureId: target.id, device: target.deviceLabel, deviceId: target.deviceId, bundleId: target.bundleId },
        logFile: target?.logFile,
        cursor: since,
        terminationReason: target?.terminationReason,
        crashReport: target?.crashReport,
      },
      isError: cancelled || result.timedOut || result.code !== 0 || (checking && runVerdict !== "passed"),
    };
  };

  /**
   * The single implementation behind both the tool and the /xcodebug command.
   *
   * Everything (build, install, launch, capture) lives here so the two surfaces
   * cannot drift apart.
   */
  const runAction = async (
    params: ToolParams,
    ctx: ExtensionContext,
    projectRoot: string,
    signal: AbortSignal | undefined,
    onUpdate: ActionUpdate | undefined,
    stopContext?: { targets: Capture[]; cancelledOperations: number; cleanupPending: boolean },
    execution: ActionContext = { target: {} },
  ): Promise<ActionResult> => {
    const action = params.action;
    const resolved = execution.target;
    const onMac = process.platform === "darwin";
    const control = action === "stop" || (action === "status" && params.command === undefined);
    if (!shuttingDown && (!control || !activeOperation)) state.uiCtx = ctx;
    const configRead = ((action === "doctor" && onMac) || (action !== "restart" && !CONFIG_FREE_ACTIONS.has(action)))
      ? await readConfigDetails(projectRoot, params.profile).then(
        ({ config, path }) => ({ config, path, error: undefined }),
        (error: Error) => ({ config: {} as ProjectConfig, path: undefined, error }),
      ) : { config: {} as ProjectConfig, path: undefined, error: undefined };
    const { config } = configRead;
    const start = activeOperation?.start;
    if (start?.target === resolved) start.requestedDevice ??= params.device ?? config.device;
    if (configRead.error && action !== "doctor") {
      execution.phase = "project";
      throw configRead.error;
    }

    if (action === "cleanup") {
      const storage = await manageStorage(logDir(ctx), { scope: params.scope, apply: params.apply, signal, protectedLogs: protectedLogs() });
      return { content: [{ type: "text", text: describeStorage(storage, params.scope) }], details: { storage },
        isError: storage.apply && storage.busy };
    }

    if (action === "feedback") {
      setRunPhase("submitting GitHub feedback");
      return submitFeedback(params.title!, params.body ?? "", (params.timeoutSeconds ?? 60) * 1000);
    }

    if (action === "doctor") {
      const checks = onMac ? await Promise.all([
        runCommand("xcodebuild", ["-version"], { timeoutMs: 30_000 }),
        runCommand("xcrun", ["devicectl", "--version"], { timeoutMs: 30_000 }),
        runCommand("idevicesyslog", ["--version"], { timeoutMs: 20_000 }),
      ]) : undefined;
      const configLine = configRead.error?.message ?? configRead.path ?? "(none)";
      const shell = shellUnavailable(action);
      let logDirectory: string;
      try { logDirectory = logDir(ctx); }
      catch (error) { logDirectory = `unavailable (${error instanceof Error ? error.message : String(error)})`; }
      const lines = [
        `xcodebug: ${runtimeVersion.identity.version} (${runtimeVersion.identity.sourceDigest.slice(0, 8)})`,
        `source: ${runtimeVersion.identity.sourcePath}${runtimeVersion.identity.revision ? ` · ${runtimeVersion.identity.revision}` : ""}`,
        `platform: ${process.platform}`,
        ...(checks ? [
          `xcodebuild: ${checks[0].code === 0 ? checks[0].stdout.split("\n")[0] : "missing"}`,
          `devicectl: ${checks[1].code === 0 ? (checks[1].stdout || checks[1].stderr).trim().split("\n")[0] : "missing"}`,
          `idevicesyslog: ${checks[2].code === 0 ? (checks[2].stdout || checks[2].stderr).trim().split("\n")[0] : "missing (optional, syslog action only)"}`,
        ] : [hostNotice]),
        `command shell: /bin/sh (${shell ? "unavailable" : "available"})`,
        `config: ${configLine}`,
        `log dir: ${logDirectory}`,
      ];
      return { content: [{ type: "text", text: lines.join("\n") }],
        details: { runtime: runtimeVersion.identity, platform: process.platform, macOSAvailable: onMac, shellAvailable: !shell } };
    }

    if (action === "changes") {
      execution.phase = "changes";
      let buildSelection: { target: BuildTarget; device: DeviceInfo } | undefined;
      let selected: Awaited<ReturnType<typeof selectContainer>> | undefined;
      let unresolved: string | undefined;
      let extraArgs = params.xcodebuildArgs ?? params.extraArgs ?? config.xcodebuildArgs ?? config.extraArgs;
      try {
        selected = await selectContainer(projectRoot, config, params);
      } catch (error) {
        unresolved = (error as Error).message;
      }
      let detected: Awaited<ReturnType<typeof detectContainer>> = selected ? { ...selected, cocoaPods: false } : { cocoaPods: false };
      if (!selected) {
        try { detected = await detectContainer(projectRoot); }
        catch (error) { unresolved ??= (error as Error).message; }
      }
      const containerPath = detected.workspace ?? detected.project;
      const { gate, needsBuild, lastBuilt } = await withPodWorkspace(containerPath, signal, async workspace => {
        if (selected) {
          try {
            const target = await withContainer(projectRoot, config, params, selected);
            extraArgs = target.extraArgs;
            recordBuildTarget(resolved, target);
            const device = await resolveDeviceParam(params.device ?? config.device);
            recordDevice(resolved, device);
            buildSelection = { target, device };
          } catch (error) {
            unresolved = (error as Error).message;
          }
        }
        const gate = await prepareRun({ root: projectRoot, containerPath, workspace, extraArgs,
          scheme: params.scheme ?? config.scheme, installPods: params.installPods, signal });
        let candidate: BuildCandidate | undefined;
        if (buildSelection) {
          const { target, device } = buildSelection;
          const { logRoot, cache } = await buildDirectories(target, device, projectRoot, logDir(ctx));
          const key = JSON.stringify([buildKeyOf(target, device, projectRoot), cache]);
          candidate = await restoreBuild({ logDir: logRoot, key }, projectRoot, target, device, cache, gate.report);
        }
        return { ...await checkBuild(gate, projectRoot, candidate, params.force, signal), lastBuilt: candidate?.build.fingerprint };
      });
      const { report } = gate;
      const lines = [
        describeChanges(report),
        `fingerprint: ${report.fingerprint}`,
        `last build for this target: ${lastBuilt ?? "(none)"}`,
        `rebuild needed: ${needsBuild ? "yes" : "no"}`,
        `pod install needed: ${report.podSourceError ? "unknown" : gate.podInstallNeeded ? "yes" : "no"}`,
        ...gate.notes,
      ];
      if (unresolved) lines.push(`no reusable target resolved: ${unresolved}`);
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { report, containerPath, lastBuiltFingerprint: lastBuilt },
      };
    }

    if (action === "devices") {
      const devices = await listDevices();
      return { content: [{ type: "text", text: describeDevices(devices) }], details: { devices, diagnostics: diagnoseDevices(devices) } };
    }

    if (action === "build" || action === "buildStatus") {
      // Painting from the first line means the run is visible while the scheme
      // is still being resolved, which itself takes a few seconds.
      setRunPhase("selecting a physical iOS device");
      execution.phase = "device";
      const device = await resolveDeviceParam(params.device ?? config.device);
      recordDevice(resolved, device);
      execution.phase = "project";
      setRunPhase("resolving the project…");
      const prepared = await prepareProduct(ctx, projectRoot, config, params, device, execution, signal, onUpdate);
      if (prepared.failure) return prepared.failure;
      const { target, gate, cached: built, outcome, notRemembered, needsBuild } = prepared;
      if (action === "buildStatus") {
        const buildState = built ? (needsBuild ? "stale" : "reusable") : "missing";
        Object.assign(resolved, { appPath: built?.appPath, bundleId: built?.bundleId });
        return {
          content: [{ type: "text", text: [
            `Build for ${target.scheme} on ${device.name}: ${buildState}`,
            ...(built ? [`app: ${built.appPath}`, `log: ${built.logFile}`] : []),
            ...(gate.report.unavailable ? [describeChanges(gate.report)] : []),
            ...gate.notes,
          ].join("\n") }],
          details: { buildState, fingerprint: gate.report.fingerprint, builtFingerprint: built?.fingerprint,
            gitHead: built?.gitHead, podInstallNeeded: gate.report.podSourceError ? undefined : gate.podInstallNeeded === true,
            podSourceError: gate.report.podSourceError, logFile: built?.logFile },
        };
      }
      if (!outcome) {
        Object.assign(resolved, { appPath: built?.appPath, bundleId: built?.bundleId });
        const summary =
          gate.report.changed.length === 0
            ? "nothing changed"
            : `${gate.report.changed.length} changed file(s), but they are unchanged`;
        return {
          content: [{ type: "text", text: [
            `build skipped: ${summary} since the last verified successful build (fingerprint ${gate.report.fingerprint}; pass force=true to rebuild)`,
            ...gate.notes,
          ].join("\n") }],
          details: { report: gate.report, skipped: true, logFile: built?.logFile },
        };
      }
      Object.assign(resolved, { appPath: outcome.appPath, bundleId: outcome.bundleId });
      return {
        content: [{ type: "text", text: [
          ...gate.notes, ...(gate.podInstall ? [gate.podInstall] : []), outcome.summary,
          ...(notRemembered ? [`note: ${notRemembered}`] : []), `log: ${outcome.logFile}`,
        ].join("\n") }],
        details: { ...outcome, report: gate.report },
        isError: !outcome.ok,
      };
    }

    if (action === "install") {
      execution.phase = "device";
      const device = await resolveDeviceParam(params.device ?? config.device);
      recordDevice(resolved, device);
      execution.phase = "install";
      const appPath = params.appPath && resolve(projectRoot, params.appPath);
      if (!appPath) throw new Error("install requires appPath (or use action=build first).");
      resolved.appPath = appPath;
      setRunPhase(`installing on ${device.name}`);
      const outcome = await installApp(device, appPath, { timeoutMs: (params.timeoutSeconds ?? 180) * 1000, signal });
      return {
        content: [{ type: "text", text: `${outcome.message}\napp: ${appPath}\ndevice: ${device.name}` }],
        details: outcome,
        isError: !outcome.ok,
      };
    }

    if (action === "restart") {
      execution.phase = "launch";
      const last = execution.restart?.params;
      if (!last) {
        throw new Error(
          "restart needs a previous launch in this session. Start one with `/xcodebug <goal>`, then `restart` after editing.",
        );
      }
      // The rebuild must happen even though nothing else changed about the
      // invocation: the point of restart is the edited code, and the pod/build
      // gate would otherwise reuse the stale build.
      const replay: ToolParams = {
        action: "launch",
        // Explicit args win over the remembered ones: `restart device=X` has to
        // target X, not silently relaunch on the previous device.
        goal: params.goal ?? last.goal,
        bundleId: params.bundleId ?? last.bundleId,
        processName: params.processName ?? last.processName,
        args: params.args ?? last.args,
        environment: params.environment ?? last.environment,
        device: execution.device?.id ?? last.device,
        scheme: params.scheme ?? last.scheme,
        workspace: params.workspace ?? (params.project === undefined ? last.workspace : undefined),
        project: params.project ?? (params.workspace === undefined ? last.project : undefined),
        configuration: params.configuration ?? last.configuration,
        derivedDataPath: params.derivedDataPath ?? last.derivedDataPath,
        xcodebuildArgs: params.xcodebuildArgs ?? params.extraArgs ?? last.xcodebuildArgs,
        push: params.push ?? last.push,
        match: params.match ?? last.match,
        dualChannel: params.dualChannel ?? last.dualChannel,
        terminateExisting: params.terminateExisting ?? true,
        // These two are per-invocation, not properties of the app, so they pass
        // straight through instead of being remembered. `appPath` deliberately
        // is not forwarded: `force` above always rebuilds, which overwrites it.
        installPods: params.installPods,
        timeoutSeconds: params.timeoutSeconds,
        // The command rides along so restart keeps an edit→restart→test loop intact.
        command: params.command ?? last.command,
        build: true,
        force: true,
      };
      const result = await runAction(replay, ctx, projectRoot, signal, onUpdate, undefined, execution);
      return {
        content: [{
          type: "text",
          // Report the merged values, not `last`: an explicit override means the
          // app being relaunched is not the one remembered.
          text: `restarting ${replay.bundleId}${replay.processName ? ` (${replay.processName})` : ""}\n${result.content[0]?.text ?? ""}`,
        }],
        details: { restart: true, previous: { ...last, cwd: execution.restart?.cwd }, launch: result.details },
        isError: result.isError,
      };
    }

    if (action === "launch") {
      setRunPhase("resolving the project…");
      execution.phase = "device";
      const device = execution.device ?? await resolveDeviceParam(params.device ?? config.device);
      recordDevice(resolved, device);
      execution.phase = "project";
      let appPath = params.appPath && resolve(projectRoot, params.appPath);
      let bundleId = params.bundleId ?? config.bundleId;
      let executable: string | undefined;

      const prebuilt = appPath !== undefined && params.build !== true && params.force !== true;
      if (prebuilt) execution.phase = "changes";
      const prepared = prebuilt ? undefined : await prepareProduct(ctx, projectRoot, config, params, device, execution, signal, onUpdate);
      if (prepared?.failure) return prepared.failure;
      const launchTarget = prepared?.target;
      const report = prepared?.gate.report ?? await detectChanges(projectRoot);
      const notes = prepared?.gate.notes ?? [];
      if (prepared?.gate.podInstall) notes.push(prepared.gate.podInstall);
      const build = prepared?.outcome;
      const reused = build === undefined ? prepared?.cached : undefined;
      if (build && !build.ok) {
        return {
          content: [{ type: "text", text: `${notes.join("\n")}\n${build.summary}\nlog: ${build.logFile}` }],
          details: build,
          isError: true,
        };
      }
      const product = build ?? reused;
      if (product) {
        appPath = product.appPath;
        bundleId = product.bundleId ?? bundleId;
        executable = product.executable;
      }
      if (build) {
        if (prepared?.cleared) notes.push(prepared.cleared);
        notes.push(build.summary);
        if (prepared?.notRemembered) notes.push(`note: ${prepared.notRemembered}`);
        if (!appPath) throw new Error(`Build succeeded but the product path is unknown.\nlog: ${build.logFile}`);
      } else if (reused) {
        notes.push(`reusing verified build (nothing changed since fingerprint ${report.fingerprint}; force=true rebuilds)\napp: ${appPath}`);
      }

      if (!appPath) throw new Error("launch requires appPath, or a scheme to build.");
      resolved.appPath = appPath;
      execution.phase = "install";
      const { repoRoot, gitHead, fingerprint } = report;
      const runIdentity: RunIdentity = {
        projectRoot: repoRoot, gitHead, fingerprint, udid: device.udid,
        build: {
          source: build ? "built" : reused ? "reused" : "prebuilt",
          appPath, scheme: launchTarget?.scheme, workspace: launchTarget?.workspace, project: launchTarget?.project,
          configuration: launchTarget?.configuration, logFile: product?.logFile,
          product: prepared?.product,
          gitHead: build ? gitHead : reused?.gitHead,
          fingerprint: build ? fingerprint : reused?.fingerprint,
        },
      };
      executable ??= params.processName ?? (await readBundleExecutable(appPath));
      const resolvedBundleId = bundleId ?? (await readBundleIdentifier(appPath));
      if (!resolvedBundleId) throw new Error("launch requires bundleId (or an appPath whose Info.plist carries one).");
      const environment = execution.restart ? params.environment : { ...config.environment, ...params.environment };

      // The instance this launch is about to replace, read before the install
      // because installing over a running app can end it already. Its pid
      // cannot establish ownership of the new console launch.
      const replacesProcess = executable !== undefined && params.terminateExisting !== false;
      const previousPath = replacesProcess
        ? await installedAppPath(device, resolvedBundleId, signal) : undefined;
      const before =
        executable && previousPath
          ? await lookupProcess(device, executable, { attempts: 1, signal, installedPath: previousPath })
          : { queryFailed: replacesProcess && previousPath === undefined, pid: undefined };
      // Another session's capture, or the user's own running app: its state is
      // gone once this launch goes through, which is worth a line.
      if (before.pid !== undefined && ![...state.captures.values()].some(c => c.deviceId === device.id && c.appPid === before.pid)) {
        notes.push(`note: ${executable} was already running (pid ${before.pid}), not started by this session; this launch terminated it`);
      }

      setRunPhase(`installing on ${device.name}`);
      const install = await installApp(device, appPath, { timeoutMs: 180_000, signal });
      if (!install.ok) {
        return { content: [{ type: "text", text: install.message }], details: install, isError: true };
      }

      execution.phase = "launch";
      const installedPath = executable ? (await installedAppPath(device, resolvedBundleId, signal)) ?? undefined : undefined;
      resolved.bundleId = resolvedBundleId;
      resolved.processName = executable;

      // Retire the previous run for this app BEFORE the new bridge starts.
      //
      // This used to run after `capture.start()`, to keep the session from being
      // left with no capture at all if starting the new one threw. That trade is
      // wrong in the common case: `devicectl --console` takes a second or two to
      // attach, and during that window the old capture is still pushing its
      // app's lines into the conversation - so a relaunch interleaves two runs
      // and the reader cannot tell which one a line belongs to. A failed start
      // reports its own error, which is a clearer outcome than mixed logs.
      await stopRunningCaptures(device.id, resolvedBundleId, executable);

      // One launch only: devicectl --console starts the app, attaches its
      // stdout/stderr (plus os_log via OS_ACTIVITY_DT_MODE) and keeps running
      // until the app exits. A second plain launch would create a second,
      // short-lived instance and leave a stale pid behind.
      setRunPhase(`launching ${resolvedBundleId}`);
      const captureRoot = execution.logRoot ?? logDir(ctx);
      const capture = new Capture({
        mode: "console",
        deviceId: device.id,
        udid: device.udid,
        deviceLabel: device.name,
        bundleId: resolvedBundleId,
        processName: executable,
        installedAppPath: installedPath,
        logDir: captureRoot,
        collectLaunchResult: true,
        command: "xcrun",
        args: consoleLaunchArgs(device, resolvedBundleId, {
          args: params.args ?? config.args,
          terminateExisting: params.terminateExisting !== false,
          environment,
        }),
      });
      let companionStart: Promise<void> | undefined;
      const attachCompanion = executable && params.dualChannel !== false ? (requestedSignal = capture.signal): Promise<void> => {
        if (capture.stoppedByUser || !capture.running || capture.processExited || capture.appPid === undefined || state.companions.has(capture.id)) {
          return Promise.resolve();
        }
        if (companionStart) return companionStart;
        const appPid = capture.appPid, launch = capture.relaunches, result = capture.launchResult;
        const syslogCapture = new Capture({
          mode: "syslog", deviceId: device.id, udid: device.udid, deviceLabel: device.name,
          bundleId: resolvedBundleId, processName: executable, installedAppPath: capture.installedAppPath,
          logDir: captureRoot, command: "idevicesyslog",
          args: ["-u", device.udid ?? device.id, "-p", String(appPid), "--no-colors"],
        });
        const done = (async () => {
          startingCompanions.add(syslogCapture);
          const startup = startCapture(syslogCapture, requestedSignal, { ...runIdentity, primaryCaptureId: capture.id });
          state.captures.set(syslogCapture.id, syslogCapture);
          state.companions.set(capture.id, syslogCapture.id);
          try {
            await startup;
            if (syslogCapture.stoppedByUser || capture.stoppedByUser || !capture.running || capture.processExited ||
                capture.appPid !== appPid || !isCurrentBridge(capture, launch, result)) return;
            startingCompanions.delete(syslogCapture);
            history.update(capture, { companionCaptureId: syslogCapture.id });
            watchExit(syslogCapture, device);
            notes.push(`syslog channel: ${syslogCapture.id}`);
            capture.pushDiagnostic(`syslog channel: ${syslogCapture.id}`);
          } catch (error) {
            notes.push(`syslog channel unavailable: ${(error as Error).message}`);
            if (!capture.stoppedByUser) capture.pushDiagnostic(`syslog channel unavailable: ${(error as Error).message}`);
          } finally {
            if (startingCompanions.has(syslogCapture)) {
              stopCapture(syslogCapture, false);
              await syslogCapture.waitForExit(3_000);
              state.captures.delete(syslogCapture.id);
              startingCompanions.delete(syslogCapture);
            }
          }
        })().finally(() => { companionStart = undefined; });
        companionStart = done;
        return done;
      } : undefined;
      resolved.captureId = capture.id;
      startingConsoles.add(capture);
      await startCapture(capture, signal, runIdentity);
      if (capture.stoppedByUser) throw new Error(`Capture ${capture.id} stopped during startup.`);
      execution.launchResult = capture.launchResult;
      state.captures.set(capture.id, capture);
      state.focusedCapture = capture;
      watchExit(capture, device, attachCompanion, before.pid);
      const pushMode = defaultPushMode(params);
      if (pushMode !== "off") startPush(capture, pushMode, params.match);
      // Start the ticker after pushing is configured: the header counts pushed
      // channels, so painting before pushMode is set would show "0 streaming".
      startStatusTicker();
      await trackCaptureCheck(capture, discoverAppPid(capture, device, { replaced: before.pid, signal, skipLookup: before.queryFailed }));
      let confirmed = capture.appPid !== undefined || capture.launchAcknowledged;
      if (signal?.aborted) {
        stopCapture(capture, activeOperation?.controller.signal === signal && activeOperation?.terminateCaptures === true);
        await capture.waitForExit(3_000);
        signal.throwIfAborted();
      }
      if (capture.stoppedByUser && !capture.endReason) throw new Error(`Capture ${capture.id} stopped during startup.`);
      if (!confirmed || capture.status().error || capture.processExited) {
        if (capture.processExited) await capture.waitForExit(2_500);
        const status = capture.status();
        const native = capture.launchResult;
        let nativeOutcome: string | undefined;
        if (!status.running && native && await settlesWithin(native, 250)) {
          try {
            const info = asRecord(asRecord(JSON.parse(await native ?? "")).info);
            if (info.commandType === "devicectl.device.process.launch") nativeOutcome = asString(info.outcome);
          } catch { /* No native verdict was recorded. */ }
        }
        signal?.throwIfAborted();
        if (capture.stoppedByUser && !capture.endReason) throw new Error(`Capture ${capture.id} stopped during startup.`);
        confirmed ||= nativeOutcome === "success" || capture.launchAcknowledged;
        if (nativeOutcome === "failed" || !confirmed || status.error) {
          if (status.error && nativeOutcome !== "failed") execution.phase = "capture";
          const timedOut = status.running && !capture.processExited && !status.error;
          stopCapture(capture, false);
          const reason = status.error ?? (timedOut ? "timed out waiting for devicectl to confirm startup" :
            lastWords(capture) ?? "devicectl exited without confirming startup");
          return { content: [{ type: "text", text: `launch failed: ${reason}\nlog: ${capture.logFile}` }],
            details: { capture: status, exitCode: status.exitCode, timedOut, logFile: capture.logFile }, isError: true };
        }
      }
      startingConsoles.delete(capture);
      refreshStatus();
      // Remember the target only after the launch passed its startup checks.
      const deviceKey = device.udid ?? device.id;
      state.launches.delete(deviceKey);
      state.launches.set(deviceKey, { cwd: projectRoot, params: {
        action: "launch",
        bundleId: resolvedBundleId,
        processName: executable,
        goal: params.goal,
        args: params.args ?? config.args,
        environment,
        device: deviceKey,
        scheme: launchTarget?.scheme ?? params.scheme ?? config.scheme,
        workspace: launchTarget?.workspace ?? params.workspace ?? (params.project === undefined ? config.workspace : undefined),
        project: launchTarget?.project ?? params.project ?? (params.workspace === undefined ? config.project : undefined),
        configuration: launchTarget?.configuration ?? params.configuration ?? config.configuration,
        derivedDataPath: launchTarget?.derivedDataPath ?? params.derivedDataPath ?? config.derivedDataPath,
        xcodebuildArgs: launchTarget?.extraArgs ?? params.xcodebuildArgs ?? params.extraArgs ?? config.xcodebuildArgs ?? config.extraArgs,
        push: params.push,
        match: params.match,
        dualChannel: params.dualChannel,
        command: params.command,
      } });
      // The previous run for this app was already retired before this capture
      // started (see above), so nothing is left to stop here. Other apps'
      // captures are untouched either way.

      // Finish console process discovery before opening another device log service.
      // Second channel: idevicesyslog reads the device's unified log directly
      // and survives a dropped --console bridge. It carries os_log only, so
      // NSLog/print lines (MySDK) stay exclusive to the console channel -
      // this is a safety net for the gap, not a replacement.
      await attachCompanion?.(signal);
      if (attachCompanion && capture.appPid === undefined && !capture.stoppedByUser) {
        notes.push("syslog channel pending: waiting for verified console PID evidence; no name-only fallback");
      }
      if (capture.stoppedByUser && !capture.endReason) throw new Error(`Capture ${capture.id} stopped during startup.`);
      if (capture.appPid === undefined) notes.push("note: app PID could not be verified for this console launch");

      return {
        content: [{
          type: "text",
          text: [
            ...notes,
            `launched ${resolvedBundleId} on ${device.name}${capture.appPid ? ` (pid ${capture.appPid})` : ""}`,
            `capture: ${capture.id} · push=${pushMode}`,
            `log: ${capture.logFile}`,
            "next: xcodebug action=logs (cursor is tracked per capture), or action=wait match=\"...\"",
          ].join("\n"),
        }],
        details: { capture: capture.status(), report, built: build !== undefined, logFile: capture.logFile },
      };
    }

    if (action === "syslog") {
      execution.phase = "device";
      const device = await resolveDeviceParam(params.device ?? config.device);
      recordDevice(resolved, device);
      execution.phase = "capture";
      const processName = params.processName ?? config.scheme;
      if (!processName) throw new Error("syslog requires processName (the app's executable/process name).");
      // Same ordering as `launch`: retire the previous bridge for this app before
      // the new one attaches, so the two never push the same app's lines at once.
      const knownBundleId = params.bundleId ?? config.bundleId;
      const bundleId = knownBundleId ?? processName;
      const target = knownBundleId ? await syslogProcess(device, processName, knownBundleId, signal) : undefined;
      await stopRunningCaptures(device.id, knownBundleId, processName);
      const args = ["-u", device.udid ?? device.id, "-p", target ? String(target.pid) : processName, "--no-colors"];
      if (params.match) args.push("-m", params.match);
      const capture = new Capture({
        mode: "syslog",
        deviceId: device.id,
        udid: device.udid,
        deviceLabel: device.name,
        bundleId,
        processName,
        installedAppPath: target?.installedPath,
        logDir: logDir(ctx),
        command: "idevicesyslog",
        args,
      });
      Object.assign(resolved, { bundleId: capture.bundleId, processName, captureId: capture.id });
      const checkout = await runCommand("git", ["rev-parse", "--show-toplevel", "HEAD"], { cwd: projectRoot, timeoutMs: 2_000, signal });
      const [repoRoot, gitHead] = checkout.code === 0 ? checkout.stdout.trim().split("\n") : [];
      await startCapture(capture, signal, { projectRoot: repoRoot ?? projectRoot, gitHead, udid: device.udid });
      if (capture.stoppedByUser) throw new Error(`Capture ${capture.id} stopped during startup.`);
      state.captures.set(capture.id, capture);
      state.focusedCapture = capture;
      watchExit(capture, device);
      const pushMode = defaultPushMode(params);
      if (pushMode !== "off") startPush(capture, pushMode, params.match);
      startStatusTicker();
      return {
        content: [{
          type: "text",
          text: [
            `syslog capture started for ${processName} on ${device.name} (app keeps running)`,
            ...(target ? [`process: ${target.pid} · bundle ${bundleId}`] : ["note: process-name scope only; logs may include several same-name processes. Pass bundleId to isolate an app."]),
            ...(capture.coverageSince === Infinity ? ["note: bridge process started; device connection and continuous log coverage are not yet confirmed"] : []),
            `capture: ${capture.id} · push=${pushMode}`,
            `log: ${capture.logFile}`,
          ].join("\n"),
        }],
        details: { capture: capture.status() },
      };
    }

    if (action === "logs") {
      const options = {
        since: params.since ?? 0, limit: params.limit ?? 200, grep: toFilter(params.grep, params.regex),
        context: params.context, times: params.times, signal, jsonl: params.format === "jsonl",
      };
      if (params.captureId !== undefined && !state.captures.has(params.captureId)) {
        const { run, text, historical, coverageUnknown, unavailableFiles, indexOrigin, ...formatted } =
          await readStorage(logDir(ctx), signal, root => readHistoricalLogs(root, { ...options, captureId: params.captureId!, device: params.device }));
        Object.assign(resolved, { captureId: run.captureId, device: run.device, deviceId: run.deviceId, udid: run.udid, bundleId: run.bundleId });
        return {
          content: [{ type: "text", text }],
          details: { ...formatted, captureId: run.captureId, running: run.running, historical, coverageUnknown,
            unavailableFiles, indexOrigin, logFile: run.logFile, format: params.format,
            terminationReason: run.terminationReason, crashReport: run.crashReport },
        };
      }
      const capture = requireCapture(params.captureId, params.device, execution.queuedStart);
      Object.assign(resolved, { captureId: capture.id, device: capture.deviceLabel, deviceId: capture.deviceId, bundleId: capture.bundleId });
      const { jsonl } = options;
      const formatted = await readStorage(dirname(capture.logFile), signal, () => formatLogLines(capture, options));
      rememberCursor(capture, formatted.cursor);
      history.update(capture);
      const companionId = state.companions.get(capture.id);
      const notes = [
        !capture.running && companionId ? `[this channel has ended; system-level logs continue in ${companionId} - pass captureId=${companionId}]` : "",
        capture.endReason ? `[this capture ended on its own · ${capture.endReason}]` : "",
        capture.terminationReason ? `[system termination: ${capture.terminationReason}]` : "",
        capture.crashReport ? `[crash report: ${capture.crashReport}]` : "",
      ].filter(Boolean).join("\n");
      if (notes && !jsonl) formatted.text = appendEvidenceNote(formatted.text, `\n${notes}`);
      return {
        content: [{ type: "text", text: formatted.text }],
        details: { captureId: capture.id, cursor: formatted.cursor, total: formatted.total, running: capture.running,
          format: params.format, shown: formatted.shown, missing: formatted.missing, truncated: formatted.truncated,
          matchesShown: formatted.matchesShown, matchesOmitted: formatted.matchesOmitted,
          coverageGaps: formatted.coverageGaps, coverageUnknown: formatted.coverageUnknown,
          logFile: capture.logFile, logFiles: capture.retainedLogFiles, terminationReason: capture.terminationReason,
          crashReport: capture.crashReport, notes: notes || undefined },
      };
    }

    if (action === "wait") {
      const capture = requireCapture(params.captureId, params.device, execution.queuedStart);
      Object.assign(resolved, { captureId: capture.id, device: capture.deviceLabel, deviceId: capture.deviceId, bundleId: capture.bundleId });
      const needle = toFilter(params.match, params.regex);
      if (!needle) throw new Error("wait requires match (a substring to wait for, or a pattern with regex=true).");
      const since = params.since ?? queryCursors.get(capture) ?? 0;
      const timeoutMs = Math.min(Math.max(1, params.timeoutSeconds ?? 30), 600) * 1000;
      const waitStarted = Date.now();
      const result = await waitForEvidence(capture, { since, match: needle, timeoutMs, absent: params.absent, times: params.times, signal });
      let text = result.text;
      if (params.absent && result.matched === 0 && !result.cancelled && !signal?.aborted &&
          !await verifyCaptureIdentity(capture, signal)) {
        result.isError = true;
        text = `inconclusive absence check: app identity changed or could not be verified (cursor ${result.cursor})`;
      }
      if (result.ended && !result.cancelled && !result.timedOut && result.matched === 0) {
        const remaining = Math.max(0, timeoutMs - (Date.now() - waitStarted));
        await waitForCrashReport(capture, signal, remaining);
        text = signal?.aborted ? `cancelled while waiting (cursor ${result.cursor})` : appendEvidenceNote(text, whyEnded(capture));
      }
      if (!result.cancelled && !signal?.aborted && result.missing === 0) rememberCursor(capture, result.cursor);
      history.update(capture);
      return {
        content: [{ type: "text", text }],
        details: { captureId: capture.id, since, cursor: result.cursor, matched: result.matched, missing: result.missing,
          timedOut: result.timedOut, cancelled: result.cancelled || signal?.aborted === true,
          assertion: params.absent ? "absent" : "present", logFile: capture.logFile, logFiles: capture.retainedLogFiles,
          terminationReason: capture.terminationReason, crashReport: capture.crashReport },
        isError: result.isError || signal?.aborted === true,
      };
    }

    if (action === "history") {
      const { text, runs } = runHistoryResult(logDir(ctx), params);
      return { content: [{ type: "text", text }], details: { runs: runs.map(({ evidence, ...run }) => ({
        ...run, cursor: evidence?.cursor, coverageGaps: evidence?.coverageGaps,
        coverageUnknown: !evidence?.coverageGaps || evidence.coverageGaps.length > 0 || run.state !== "ended",
      })) } };
    }

    if (action === "export") {
      execution.phase = "export";
      const captureId = params.captureId!;
      const exported = await exportDiagnostics(logDir(ctx), captureId, params.includeLogs === true, signal, state.captures);
      execution.logRoot = dirname(dirname(exported.artifactPath));
      return { content: [{ type: "text", text: `Diagnostic bundle: ${exported.artifactPath} · ${exported.files.length} file(s)${exported.omitted.length ? ` · ${exported.omitted.length} omitted` : ""}` }],
        details: { ...exported, target: { captureId } } };
    }

    if (action === "status") {
      const captures = [...state.captures.values()].map(capture => capture.status());
      const active = activeCaptures();
      const summary = {
        total: captures.length,
        running: captures.filter(capture => capture.running).length,
        ended: captures.filter(capture => !capture.running).length,
        console: captures.filter(capture => capture.mode === "console").length,
        syslog: captures.filter(capture => capture.mode === "syslog").length,
        activeCaptureId: active.size === 1 ? state.focusedCapture?.id : undefined,
        ...(active.size > 0 ? { activeCaptures: Object.fromEntries([...active].map(([device, capture]) => [device, capture.id])) } : {}),
      };
      if (captures.length === 0) {
        return { content: [{ type: "text", text: "no captures in this session" }], details: { summary } };
      }
      const lines = captures.map((status) => {
        const capture = state.captures.get(status.id)!;
        const stateText = status.running ? "running" : `exited${status.exitCode !== undefined ? ` code=${status.exitCode}` : ""}`;
        const role = state.companions.get(status.id)
          ? " · primary"
          : [...state.companions.values()].includes(status.id)
            ? " · companion"
            : "";
        const relaunched = status.relaunches > 0 ? ` · app relaunched ${status.relaunches}×` : "";
        return `- ${status.id} [${status.mode}] ${stateText}${role}${relaunched}${endedNote(capture)} · ${status.lineCount} lines · ${status.bundleId} on ${status.device} · ${status.logFile}`;
      });
      return { content: [{ type: "text", text: lines.join("\n") }], details: { captures, summary } };
    }

    if (action === "stop") {
      const keepApp = params.keepApp !== false;
      // A bare `stop` means "stop what is running", not "guess one capture":
      // a launch records a console capture plus its syslog companion, and an
      // earlier run may still be live for another app. Stopping a single
      // arbitrary one would leave bridges streaming after the user asked for
      // silence, so the no-selector form closes every running capture.
      // `stop` is the last step of a run, often after the app was terminated or
      // exited on its own - in which case the captures already ended and there is
      // nothing left to close. That is the state the caller asked for, so it
      // reports success; only an explicitly named capture that never existed is
      // an error (requireCapture throws for that).
      const cancelledOperations = stopContext?.cancelledOperations ?? 0;
      const cleanupPending = stopContext?.cleanupPending === true;
      const cancellation = cancelledOperations > 0 ? `cancelled ${cancelledOperations} operation(s)` : "";
      const targets = stopContext?.targets ?? (params.captureId !== undefined
        ? [requireCapture(params.captureId)]
        : [...state.captures.values()].filter((c) => !state.endedCaptures.has(c.id)));
      if (targets.length === 0 && !cleanupPending) {
        const known = [...state.captures.values()].filter(capture => params.device === undefined || captureMatchesDevice(capture, params.device))
          .map(capture => `${capture.id} (${capture.mode}, ended)`);
        const idleStopMessage = known.length > 0
          ? `nothing to stop - every capture has already ended: ${known.join(", ")}`
          : "nothing to stop - no capture has been started in this session";
        return {
          content: [{ type: "text", text: cancellation || idleStopMessage }],
          details: { captures: [...state.captures.values()].map((capture) => capture.status()), cancelledOperations,
            ...(cancelledOperations === 0 ? { idleStopMessage } : {}) },
        };
      }
      if (!stopContext) {
        for (const capture of targets) stopCapture(capture, !keepApp);
        await Promise.all(targets.map(capture => capture.waitForExit(5_000)));
      }
      const lines = targets.map((capture) => {
        const status = capture.status();
        return `${status.id} (${status.mode}) ${status.running ? "still shutting down" : "exited"} · ${status.lineCount} lines · ${status.logFile}`;
      });
      return {
        content: [{
          type: "text",
          text: `${cleanupPending ? "stop cleanup incomplete; resource cleanup remains pending" : `stopped ${targets.length} capture(s)`}${cancellation ? `\n${cancellation}` : ""}\n${lines.join("\n")}`,
        }],
        details: { captures: targets.map((capture) => capture.status()), cancelledOperations, ...(cleanupPending ? { cleanupPending: true } : {}) },
        isError: cleanupPending,
      };
    }

    if (action === "terminate") {
      execution.phase = "terminate";
      let capture = params.captureId !== undefined ? requireCapture(params.captureId) : undefined;
      if (capture) {
        if (params.bundleId !== undefined && params.bundleId !== capture.bundleId) {
          throw new Error(`bundleId does not match capture ${capture.id}.`);
        }
        if (params.processName !== undefined && params.processName !== capture.processName) {
          throw new Error(`processName does not match capture ${capture.id}.`);
        }
        if (!capture.running || capture.stoppedByUser || capture.processExited) {
          throw new Error(`Capture ${capture.id} has ended; its app identity is stale.`);
        }
      }
      execution.phase = "device";
      const implicit = execution.implicitTermination;
      const device = await resolveDeviceParam(params.device ?? capture?.udid ?? capture?.deviceId ??
        implicit?.focus?.udid ?? implicit?.focus?.deviceId ?? config.device);
      recordDevice(resolved, device);
      execution.phase = "terminate";
      const onDevice = (item: Capture) => item.udid !== undefined ? item.udid === device.udid : item.deviceId === device.id;
      if (capture && !onDevice(capture)) throw new Error(`Device does not match capture ${capture.id}.`);
      let instance = execution.explicitTermination;
      if (capture && (!instance || !sameInstance(instance, capture))) {
        throw new Error(`App identity for capture ${capture.id} changed during termination.`);
      }
      if (implicit) {
        const before = implicit.candidates.filter(item => onDevice(item.capture));
        const candidates = terminationCandidates().filter(onDevice);
        const lostTarget = implicit.candidates.some(({ capture: item }) => !onDevice(item) &&
          (item.deviceId === device.id || (params.device === undefined ? item === implicit.focus : captureMatchesDevice(item, params.device))));
        if (lostTarget || (params.device === undefined && implicit.focus !== state.focusedCapture) ||
            before.length !== candidates.length || before.some((item, i) => !sameInstance(item, candidates[i]))) {
          throw new Error("Capture selection changed during termination. Pass captureId or bundleId to select the app.");
        }
        if (new Set(candidates.map(item => item.bundleId)).size > 1) {
          throw new Error("Several apps have active captures on this device. Pass captureId or bundleId to terminate.");
        }
        instance = before.find(item => item.capture.mode === "console") ?? before[0];
        capture = instance?.capture;
        if (capture && (!capture.running || capture.processExited)) {
          throw new Error(`Capture ${capture.id} is reconnecting; pass bundleId to select the current app.`);
        }
      }
      const bundleId = params.bundleId ?? capture?.bundleId ?? config.bundleId;
      if (!bundleId) throw new Error("terminate requires bundleId or an active capture.");
      const executable = params.processName ?? capture?.processName;
      if (capture && instance?.appPid === undefined) throw new Error(`App identity for capture ${capture.id} is unverified; pass bundleId without captureId to select the current app.`);
      Object.assign(resolved, { bundleId, processName: executable, ...(capture ? { captureId: capture.id } : {}) });
      const installedPath = await installedAppPath(device, bundleId, signal);
      if (installedPath === undefined) {
        throw new Error(`Cannot identify the installed app bundle for ${bundleId} on ${device.name}.${executable === undefined ? " Pass processName explicitly; the installed container must still be verified before termination." : ""}`);
      }
      if (capture?.installedAppPath !== undefined && capture.installedAppPath !== installedPath) {
        throw new Error(`Installed app identity for capture ${capture.id} has changed; refusing to terminate another instance.`);
      }
      let pid: number | undefined;
      if (installedPath !== null) {
        const lookup = await lookupProcess(device, executable, { signal, installedPath });
        if (lookup.queryFailed) throw new Error(`Cannot identify a unique running process for ${bundleId} on ${device.name}.`);
        pid = lookup.pid;
      }
      signal?.throwIfAborted();
      if (capture && (!capture.running || capture.stoppedByUser || capture.processExited ||
        !instance || !sameInstance(instance, capture) || pid !== instance.appPid)) {
        throw new Error(`App identity for capture ${capture.id} is stale or changed; refusing to terminate another instance.`);
      }
      if (!pid) {
        return { content: [{ type: "text", text: `no running process for ${bundleId} on ${device.name}` }], details: {} };
      }
      const outcome = await terminateApp(device, pid, { timeoutMs: 30_000, signal });
      return {
        content: [{ type: "text", text: outcome.message }],
        details: { ...outcome, pid },
        isError: !outcome.ok,
      };
    }

    if (action === "await") {
      if (params.command) setRunPhase(`command: ${params.command}`);
      const outcome = await runCaseThenStop(params, signal, projectRoot);
      return {
        content: [{ type: "text", text: outcome.text }],
        details: outcome.details,
        isError: outcome.isError,
      };
    }
    throw new Error(`Unknown action: ${String(params.action)}`);
  };

  /**
   * Run the main action, then the command it names.
   *
   * `command=` is a second phase, not an action: the app must be built,
   * installed, launched and capturing before the command runs, or the log would
   * have nothing about this run in it. Shared by the tool and the slash command
   * so the two surfaces cannot drift.
   *
   * Returns `ranCommand` so the caller can decide how the result reaches the
   * session: a finished command run is worth steering on, a bare launch is not.
   */
  const runActionThenCommand = async (
    params: ToolParams,
    ctx: ExtensionContext,
    signal: AbortSignal | undefined,
    onUpdate: ActionUpdate | undefined,
    completedAction?: ActionResult,
    execution: ActionContext = { target: {} },
  ): Promise<OperationResult> => {
    let command = params.command;
    let projectRoot = resolveProjectRoot(pi, ctx);
    let primary = completedAction;
    if (!primary) {
      try {
        if (params.action === "restart") {
          execution.phase = "launch";
          const last = [...state.launches.values()].at(-1);
          if (params.device !== undefined && last) {
            execution.phase = "device";
            const device = await resolveDeviceParam(params.device);
            execution.device = device;
            recordDevice(execution.target, device);
            execution.restart = state.launches.get(device.udid ?? device.id) ?? (state.launches.size === 1 ? last : undefined);
            if (!execution.restart) throw new Error(`No previous launch for ${device.name}. Start a launch on that device first.`);
          } else {
            if (activeCaptures().size > 1) throw new Error("Several devices have active captures. Pass device to restart.");
            execution.restart = last;
          }
          command ??= execution.restart?.params.command;
          projectRoot = execution.restart?.cwd ?? projectRoot;
        }
        primary = await runAction(params, ctx, projectRoot, signal, onUpdate, undefined, execution);
        // The capture belongs to the primary action even if its appended command cannot start.
        const start = activeOperation?.start;
        if (!primary.isError && !signal?.aborted && start?.target === execution.target) start.captureId = execution.target.captureId;
        if (!primary.isError && ["build", "launch", "restart", "syslog", "export"].includes(params.action)) scheduleMaintenance(ctx, execution.logRoot);
      } catch (error) {
        if (shuttingDown) throw error;
        primary = signal?.aborted
          ? { content: [{ type: "text", text: "cancelled xcodebug operation" }], details: { cancelled: true }, isError: true }
          : actionFailure(error);
      }
    }
    const primaryDetails = asRecord(primary.details);
    const launchDetails = asRecord(primaryDetails.launch);
    const resultDetails = {
      ...primaryDetails,
      ...(launchDetails.cancelled === true ? { cancelled: true } : {}),
      ...((launchDetails.timedOut === true || typeof launchDetails.exitCode === "number")
        ? { timedOut: launchDetails.timedOut, exitCode: launchDetails.exitCode } : {}),
      ...(typeof launchDetails.logFile === "string" ? { logFile: launchDetails.logFile } : {}),
      phase: execution.phase ?? primaryDetails.phase ?? phaseForAction(params.action),
      ...(Object.keys(execution.target).length ? { target: execution.target } : {}),
    };
    if (primary.isError === true || !command || params.action === "await") {
      return { ...primary, details: resultDetails, ranCommand: false };
    }
    signal?.throwIfAborted();
    if (params.action === "launch" || params.action === "restart") {
      const capture = state.captures.get(execution.target.captureId ?? "");
      if (!capture || !capture.running || capture.processExited || capture.stoppedByUser || capture.status().error ||
        capture.launchResult !== execution.launchResult) {
        if (capture) {
          stopCapture(capture, false);
          await waitForCrashReport(capture, signal);
          signal?.throwIfAborted();
        }
        return {
          content: [{ type: "text", text: `The launch capture ended or changed before the command could start${capture ? whyEnded(capture) : ""}. The command was not started.\nlog: ${capture?.logFile ?? resultDetails.logFile ?? "unavailable"}` }],
          details: { ...resultDetails, phase: "capture", verdict: capture?.crashReport ? "app_crashed" : "capture_unavailable",
            terminationReason: capture?.terminationReason, crashReport: capture?.crashReport },
          isError: true, ranCommand: false,
        };
      }
    }
    state.uiCtx = ctx;
    setRunPhase(`command: ${command}`);
    const captureId = execution.target.captureId ?? params.captureId;
    const device = execution.target.deviceId ?? params.device;
    const outcome = await runCaseThenStop({ ...params, command, captureId, device }, signal, projectRoot);
    const head = primary.content[0]?.text ?? "";
    return {
      content: [{ type: "text", text: `${head}\n\n${outcome.text}` }],
      details: { primary: resultDetails, command: outcome.details, phase: "command",
        target: resultDetails.target ?? outcome.details.target, logFile: outcome.details.logFile,
        exitCode: outcome.details.exitCode, timedOut: outcome.details.timedOut, cancelled: outcome.details.cancelled,
        verdict: outcome.details.verdict, commandSummary: outcome.details.commandSummary,
        terminationReason: outcome.details.terminationReason, crashReport: outcome.details.crashReport },
      isError: outcome.isError,
      ranCommand: true,
    };
  };

  const admitOperation = (
    work: (signal: AbortSignal) => Promise<OperationResult>,
    callerSignal?: AbortSignal,
    stopCleanup?: Promise<ActionResult>,
    start?: PendingStart,
  ): Promise<OperationResult> => {
    const operation: OwnedOperation = {
      start, controller: new AbortController(), captures: new Set(), terminateCaptures: false, settled: executionTail,
    };
    const { signal } = operation.controller;
    const forwardCancellation = (): void => operation.controller.abort(callerSignal?.reason);
    const stopOwnedCaptures = (): void => {
      for (const capture of operation.captures) stopCapture(capture, operation.terminateCaptures);
    };
    const previousTail = executionTail;
    const scheduled = (stopCleanup ?? previousTail).then(async primary => {
      let started = false;
      try {
        if (primary && primary.isError) return { ...primary, ranCommand: false };
        if (stopCleanup) await previousTail;
        if (shuttingDown) throw new Error("xcodebug session is shutting down");
        signal.throwIfAborted();
        activeOperation = operation;
        started = true;
        const result = await withCommandSignal(signal, () => work(signal));
        if (shuttingDown) throw new Error("xcodebug session is shutting down");
        return signal.aborted ? { ...result, isError: true } : result;
      } catch (error) {
        if (shuttingDown) throw new Error("xcodebug session is shutting down");
        if (!signal.aborted) throw error;
        return { content: [{ type: "text" as const, text: "cancelled xcodebug operation" }],
          details: { cancelled: true }, isError: true, ranCommand: false };
      } finally {
        if (started) {
          try {
            if (signal.aborted) {
              stopOwnedCaptures();
              await Promise.all([...operation.captures].map(capture => capture.waitForExit(5_000)));
            }
          } finally {
            activeOperation = undefined;
            clearRunPhase();
          }
        }
      }
    });
    const result = scheduled.finally(() => {
      callerSignal?.removeEventListener("abort", forwardCancellation);
      signal.removeEventListener("abort", stopOwnedCaptures);
      operations.delete(operation);
    });
    operation.settled = result.then(() => {}, () => {});
    executionTail = stopCleanup ? Promise.all([previousTail, operation.settled]).then(() => {}) : operation.settled;
    operations.add(operation);
    signal.addEventListener("abort", stopOwnedCaptures, { once: true });
    if (callerSignal?.aborted) forwardCancellation();
    else callerSignal?.addEventListener("abort", forwardCancellation, { once: true });
    return result;
  };

  const executeOperation = (
    params: ToolParams,
    ctx: ExtensionContext,
    callerSignal: AbortSignal | undefined,
    onUpdate: ActionUpdate | undefined,
    piTui = false,
  ): Promise<OperationResult> => {
    const unavailable = availabilityError(params.action, params.command);
    if (unavailable) return Promise.resolve({ ...unavailable, ranCommand: false });
    const scoped = params.captureId !== undefined || params.device !== undefined;
    let targets: Capture[] = [];
    // Resolve device aliases after queued starts have identified their actual devices.
    let starts: PendingStart[] | undefined;
    if (piTui && params.captureId === undefined && (params.action === "wait" || params.action === "logs")) {
      for (const op of operations) if (op.start && !op.controller.signal.aborted) (starts ??= []).push(op.start);
    }
    try {
      const liveLogs = params.action === "logs" && (params.captureId === undefined || state.captures.has(params.captureId));
      if (!starts && (params.action === "wait" || liveLogs)) {
        requireCapture(params.captureId, params.device);
      }
      if (params.action === "stop") {
        targets = params.captureId !== undefined ? [requireCapture(params.captureId, params.device)]
          : [...new Set([...state.captures.values(), ...captureStarts.values(), ...(activeOperation?.captures ?? [])])]
            .filter(capture => !state.endedCaptures.has(capture.id) && !capture.stoppedByUser &&
              (params.device === undefined || captureMatchesDevice(capture, params.device)));
        if (params.device !== undefined && new Set(targets.map(capture => capture.deviceId)).size > 1) {
          throw new Error("Several devices match stop. Pass a UDID, CoreDevice identifier, or captureId.");
        }
      }
    } catch (error) {
      return Promise.resolve({ ...actionFailure(error), ranCommand: false });
    }
    if (params.action === "status" && params.command === undefined) {
      callerSignal?.throwIfAborted();
      return runActionThenCommand(params, ctx, callerSignal, onUpdate);
    }
    if (params.action !== "stop") {
      const execution: ActionContext = params.action === "terminate"
        ? (callerSignal && pendingTerminations.get(callerSignal)) ?? terminationContext(params) : { target: {} };
      const start = backgroundTuiCommands && (params.action === "launch" || params.action === "restart" || params.action === "syslog")
        ? { action: params.action, requestedDevice: params.device, target: execution.target } : undefined;
      return admitOperation(signal => {
        if (params.action === "launch" || params.action === "build" || params.action === "restart") {
          state.uiCtx = ctx;
          setRunPhase(`${params.action} · preparing`);
        }
        if (starts) execution.queuedStart = starts.findLast(candidate => startMatchesDevice(candidate, params.device));
        return runActionThenCommand(params, ctx, signal, onUpdate, undefined, execution);
      }, callerSignal, undefined, start);
    }

    callerSignal?.throwIfAborted();
    const cancelled = scoped ? [] : [...operations];
    const sweeps = scoped ? [] : [...maintenance.values()];
    for (const sweep of sweeps) sweep.controller.abort();
    let cancelledOperations = 0;
    const cancellationReason = cancelled.length > 0 ? new Error("xcodebug operation cancelled by stop") : undefined;
    for (const operation of cancelled) {
      if (!operation.controller.signal.aborted) cancelledOperations += 1;
      for (const capture of operation.captures) {
        if ((capture.running || capture.starting) && !targets.includes(capture)) targets.push(capture);
      }
      if (params.keepApp === false) operation.terminateCaptures = true;
      operation.controller.abort(cancellationReason);
    }
    // Scoped stop unlinks the companion synchronously. Join its resources without changing the requested targets.
    const companionId = params.captureId && state.companions.get(params.captureId);
    const companion = companionId && state.captures.get(companionId);
    const cleanupTargets = companion ? [...targets, companion] : targets;
    for (const capture of targets) stopCapture(capture, params.keepApp === false);
    const resources = Promise.all([
      stopTail, ...cancelled.map(operation => operation.settled), ...sweeps.map(sweep => sweep.done),
      ...[...captureStarts].filter(([, capture]) => cleanupTargets.includes(capture)).map(([settled]) => settled),
      ...[...captureChecks].filter(([, capture]) => cleanupTargets.includes(capture)).map(([settled]) => settled),
      ...joinCaptureExits(cleanupTargets),
    ]).then(() => {});
    trackStoppingCleanup(resources);
    stopTail = resources;
    executionTail = Promise.all([executionTail, resources]).then(() => {});
    const projectRoot = resolveProjectRoot(pi, ctx);
    const cleanup = settlesWithin(resources, 5_000).then(cleaned =>
      runAction(params, ctx, projectRoot, undefined, onUpdate,
        { targets, cancelledOperations, cleanupPending: !cleaned }));
    if (!params.command) return cleanup.then(result => ({ ...result, ranCommand: false }));
    // Admit the preparing request now so another stop can cancel it, but a timed-out
    // cleanup returns without acquiring the UI owner or ever starting its command.
    return admitOperation(async signal => runActionThenCommand(params, ctx, signal, onUpdate, await cleanup), callerSignal, cleanup);
  };

  pi.registerTool({
    ...adapterHooks,
    name: "xcodebug",
    label: "Xcode Device Debug",
    description:
      "Build, install and launch native or cross-platform iOS apps on physical devices and capture live console logs. " +
      "Actions: devices, changes, build, buildStatus, install, launch, syslog, logs, wait, history, status, stop, terminate, doctor, restart, await, export, feedback, cleanup. " +
      "cleanup previews this client's storage; set apply=true only when explicitly asked to remove eligible files. " +
      "build and launch first check the working tree: any source change rebuilds, and a new file inside a pod runs " +
      "pod install first. An unchanged tree reuses a verified saved build across sessions (force=true overrides). " +
      "launch restarts the app and captures stdout/stderr + os_log (no jailbreak, no LLDB). " +
      "syslog attaches to an already-running app without restarting it. " +
      "stop cancels this session's executing and queued operations, then stops captures, even with no capture yet. " +
      "Use captureId to stop only that capture; keepApp=true leaves the app running. " +
      "restart rebuilds, reinstalls and relaunches the last app in this session, for a mid-run code edit; a command= that launch carried runs again afterwards, so restart alone closes the edit→restart→test loop. " +
      "await runs a shell command (command=\"...\") to completion, then stops the capture it was watching and reports the exit code, so an automated run and its app-side log arrive together. Passing command= to launch runs it after the app is already up, which is the one-command linkage run." +
      (hostNotice ? ` ${hostNotice}` : ""),
    promptSnippet: hostNotice || "Run native or cross-platform iOS apps on physical devices, capture console logs live, or submit explicitly requested xcodebug feedback to GitHub",
    promptGuidelines: [
      "Use xcodebug instead of raw xcodebuild/devicectl when debugging on a physical iOS device; save each capture's returned cursor and pass it as since in the next logs read to exclude earlier output.",
      "xcodebug action=launch restarts the app; use action=syslog when the app must keep running.",
      "Syslog filters the verified app PID using the explicit or configured bundleId. Without a bundleId, processName aggregates same-name processes and does not establish a bundle identity.",
      "Use xcodebug action=wait to block on an expected log line when verifying a feature end to end. With regex=true, match is a pattern, so one wait covers both outcomes: match=\"sync (done|failed)\".",
      "Use history to find a saved captureId, then logs with that exact ID to read its retained files without starting a capture. Check missing, truncated and coverageUnknown before drawing conclusions.",
      "xcodebug action=changes reports whether a rebuild or pod install is pending without running either.",
      "After editing code mid-run, use xcodebug action=restart instead of a full launch: it replays the last launch's app, device, scheme, goal and command, and forces the rebuild.",
      "For an automated run, pass command=\"cd /repo && npm run test:xxx\" to launch: it builds, installs, launches, runs the command to completion, then stops the capture and returns the exit code plus the app-side cursor. Never poll the log for silence to decide a run is done.",
      "The command's runner must not restart the app itself (disable any auto-launch option in the test config), or the launch that xcodebug is capturing dies and the log stops at the restart.",
      "Once the log has answered the question, stop that capture with captureId and report the conclusion; do not stop unrelated work.",
      "When the user asks to stop xcodebug, bare action=stop cancels executing/queued work and active captures, even before capture starts.",
      "A stop-requested cancellation is intentional; do not restart that work unless the user asks.",
      "Do not stop merely because the user has not acted and logs are quiet; say what to do on the phone and keep capturing. Always honor an explicit stop request.",
      "A capture also ends on its own when the app process exits, or when something else relaunched the app; status and logs then say why, and name the crash report if the device wrote one. Do not reconnect a run whose app the user deliberately closed.",
      "feedback creates a public GitHub issue in sublimter/xcodebug from title/body. Only submit when the user explicitly requests feedback; never automatically upload logs, configuration or credentials, and never retry an uncertain submission.",
    ],
    // Own the ordinary queue so the host can admit stop while a tool call executes.
    executionMode: "parallel",
    parameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const checked = validateParameters(params);
      const result = enrichActionResult(checked, await executeOperation(checked, ctx, signal, onUpdate));
      return { content: result.content.map(({ type, text }) => ({ type, text: checked.format === "jsonl" ? text : replyText(text, checked.action) })),
        details: result.details, isError: result.isError };
    },
  });

  /**
   * `/xcodebug <what you want to verify>` - the one-shot path.
   *
   * Builds the project in the current directory, installs it on the connected
   * device, launches it, and streams the console into this session. A leading
   * action word is honoured when present (/xcodebug logs, /xcodebug stop);
   * anything else is treated as the goal of a launch.
   */
  // `argumentHint` is a host addition (the published RegisteredCommand has only
  // name/description/handler). Spreading a typed object passes it through to hosts
  // that read it and is ignored by those that do not, which keeps this compiling
  // against the published types without dropping the hint where it is supported.
  const commandExtras: { argumentHint?: string } = {
    argumentHint:
      '[what to verify] | [what to verify] command="cd /repo && npm run test:xxx" | <action> [key=value ...]',
  };

  pi.registerCommand("xcodebug", {
    description: "Run an iOS app on a physical device and stream console logs. " +
      "Use stop without a selector to cancel all work and captures, or feedback to submit a public GitHub issue. " +
      "Add command=\"<shell line>\" to run a test command and stop its capture when it finishes." + (hostNotice ? ` ${hostNotice}` : ""),
    ...commandExtras,
    handler: async (args, ctx) => {
      const piTui = backgroundTuiCommands && ctx.mode === "tui";
      let parsed: ToolParams | undefined;
      let operation: Promise<OperationResult>;
      try {
        const params = parseCommandArgs(args);
        parsed = params;
        ctx.ui.notify(`xcodebug: ${params.action}${params.match ? ` (${params.match})` : ""}…`, "info");
        operation = executeOperation(params, ctx, undefined, update => {
          const frame = update.content[0]?.text;
          if (frame) setRunPhase(frame);
        }, piTui).then(result => enrichActionResult(params, result));
      } catch (error) {
        // Report malformed input and synchronous admission failures like execution failures.
        operation = Promise.reject(error);
      }
      // Pi reads the next input only after the handler returns. Admit work first so
      // an immediate /xcodebug stop sees it, including a command appended to stop.
      const done = reportNativeCommand(ctx, parsed, operation, piTui);
      if (!piTui || !parsed || (parsed.action === "stop" && !parsed.command)) return done;
      void done.catch(error => console.error("xcodebug: failed to deliver command result", error));
    },
  });

  async function reportNativeCommand(ctx: ExtensionContext, parsed: ToolParams | undefined,
    operation: Promise<OperationResult>, piTui = false): Promise<void> {
    let text: string;
    let isError = false;
    let cleanupPending = false;
    let ranCommand = false;
    let goal: string | undefined;
    let details: Record<string, unknown> = {};
    try {
      const result = await operation;
      text = result.content[0]?.text ?? (result.isError ? "xcodebug failed" : "xcodebug done");
      isError = result.isError === true;
      ranCommand = result.ranCommand;
      const resultDetails = asRecord(result.details);
      const primary = asRecord(resultDetails.primary ?? resultDetails);
      goal = parsed?.goal ?? (parsed?.action === "restart" ? asString(asRecord(primary.previous).goal) : undefined);
      const { phase, target, requestedTarget, exitCode, timedOut, cancelled, retryable, logFile, summary, diagnostics, code,
        verdict, evidence, commandSummary, artifactPath, files, omitted, format, cursor, shown, total, missing, matchesShown, matchesOmitted, runs,
        historical, coverageUnknown, coverageGaps, unavailableFiles, indexOrigin, logFiles, running, truncated, terminationReason, crashReport,
        buildState, fingerprint, builtFingerprint, gitHead, podInstallNeeded, storage } = resultDetails;
      details = { phase, target, requestedTarget, exitCode, timedOut, cancelled, retryable, logFile, summary, diagnostics, code,
        verdict, evidence, commandSummary, artifactPath, files, omitted, format, cursor, shown, total, missing, matchesShown, matchesOmitted, runs,
        historical, coverageUnknown, coverageGaps, unavailableFiles, indexOrigin, logFiles, running, truncated, terminationReason, crashReport,
        buildState, fingerprint, builtFingerprint, gitHead, podInstallNeeded, storage };
      cleanupPending = resultDetails.cleanupPending === true || primary.cleanupPending === true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      text = reason.startsWith(`xcodebug ${runtimeVersion.identity.version}: invalid arguments (no action started):`)
        ? reason : `xcodebug${parsed ? ` ${parsed.action}` : ""} failed: ${reason}`;
      isError = true;
    }
    if (piTui && shuttingDown) return;
    const jsonl = parsed?.format === "jsonl" && !isError;
    if (!jsonl) text = replyText(text, parsed?.action);
    const withGoal = goal && !jsonl ? `goal: ${goal}\n${text}` : text;
    const wake = parsed?.push === "wake" || (!isError && ranCommand);
    const level = isError && (details.cancelled !== true || cleanupPending) ? "error" : "info";
    // Pi coalesces consecutive info notices. Append a single visible message without starting a turn.
    if (!piTui || wake) ctx.ui.notify(text, level);
    try {
      pi.sendMessage(
        {
          customType: CAPTURE_PREFIX,
          content: withGoal,
          display: true,
          details: { ...details, action: parsed?.action, goal, isError, command: parsed?.command, ...(cleanupPending ? { cleanupPending: true } : {}) },
        },
        wake ? { deliverAs: "steer", triggerTurn: true }
          : piTui ? { triggerTurn: false }
          : isError ? { deliverAs: "nextTurn", triggerTurn: false } : { deliverAs: "nextTurn" },
      );
    } catch {
      if (piTui && !wake && !shuttingDown) ctx.ui.notify(text, level);
    }
  }

  // The todo widget survives turns because it repaints on agent_end; do the same
  // so a verification run stays visible while the user drives the phone.
  pi.on("agent_end", async (_event, ctx) => {
    state.uiCtx ??= ctx;
    refreshStatus();
  });

  pi.on("session_start", async (_event, ctx) => {
    state.uiCtx = ctx;
    refreshStatus();
    if (hostNotice && ctx.hasUI && !platformNotified) {
      platformNotified = true;
      ctx.ui.notify(hostNotice, "warning");
    }
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    // Pi invalidates the context as soon as this hook returns, even when cleanup is still pending.
    const uiCtx = state.uiCtx;
    const piTui = backgroundTuiCommands && uiCtx?.mode === "tui";
    if (piTui) state.uiCtx = undefined;
    const cancelled = [...operations];
    const reason = cancelled.length > 0 ? new Error("xcodebug session is shutting down") : undefined;
    for (const operation of cancelled) operation.controller.abort(reason);
    crashSearchAbort.abort();
    const sweeps = [...maintenance.values()];
    for (const sweep of sweeps) sweep.controller.abort();
    stopStatusTicker();
    const captures = [...new Set([...ownedCaptures, ...state.captures.values()])];
    const shutdowns = captures.map(capture => {
      stopPush(capture.id);
      stopWatchdog(capture.id);
      history.stop(capture, "session shutdown");
      // Start the existing bounded capture cleanup before joining operations.
      return capture.shutdown(3_000);
    });
    const resources = Promise.all([
      stopTail, ...cancelled.map(operation => operation.settled), ...captureStarts.keys(), ...captureChecks.keys(), ...sweeps.map(sweep => sweep.done),
      ...captures.map(capture => capture.waitForLaunchResults()), ...joinCaptureExits(captures),
    ]).then(() => {});
    trackStoppingCleanup(resources);
    const finish = (): void => {
      state.captures.clear();
      state.focusedCapture = undefined;
      state.endedCaptures.clear();
      state.launches.clear();
      ownedCaptures.clear();
      for (const capture of captures) history.update(capture, { state: "ended" });
      refreshStatus();
    };
    void resources.then(finish);
    const [settled, cleaned] = await Promise.all([Promise.all(shutdowns), settlesWithin(resources, 3_000)]);
    const warnings = retiredCleanupWarnings.splice(0);
    for (const [index, capture] of captures.entries()) {
      for (const error of capture.launchResultCleanupErrors ?? []) warnings.push(`${capture.id}: ${error}`);
      if (!settled[index]) warnings.push(`${capture.id}: ${capture.status().error}`);
    }
    if (!cleaned) warnings.push("operation or resource cleanup remains pending after 3000ms");
    if (warnings.length > 0) {
      const message = `xcodebug shutdown cleanup incomplete: ${warnings.join("; ")}`;
      uiCtx?.ui.notify(message, "warning");
      // A second write outside Pi's renderer shifts its terminal cursor during reload.
      if (!piTui || !uiCtx.hasUI) console.error(message);
    }
  });
}
