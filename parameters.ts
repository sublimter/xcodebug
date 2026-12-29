import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { MAX_COMMAND_TIMEOUT_MS } from "./exec.ts";
import { runtimeVersion } from "./version.ts";

export const BUILD_REMINDER_SECONDS = 3_600;

const actions = ["devices", "changes", "build", "buildStatus", "install", "launch", "syslog", "logs", "wait", "history", "status", "stop", "terminate", "doctor", "restart", "await", "export", "feedback", "cleanup"] as const;
const text = (description?: string) => Type.Optional(Type.String({ description }));
const flag = (description: string) => Type.Optional(Type.Boolean({ description }));
const strings = (description: string) => Type.Optional(Type.Array(Type.String(), { description }));

const parameterType = Type.Object({
  action: Type.Enum(actions),
  goal: text("What the caller wants to verify during this launch"),
  title: text("feedback only: title of the public issue submitted to sublimter/xcodebug"),
  body: text("feedback only: issue body, using only text explicitly supplied by the user; no logs or files are attached automatically"),
  device: text("Physical iOS device name, hardware UDID or CoreDevice UUID. Defaults to the configured device or the only ready USB-connected physical iOS device."),
  scheme: text(), workspace: text(), project: text(), configuration: text("Defaults to Debug"), derivedDataPath: text(),
  profile: text("Named project profile for changes, build, buildStatus, install, launch, syslog, terminate, or doctor"),
  xcodebuildArgs: strings("Additional xcodebuild arguments, one argv element per item"),
  extraArgs: strings("Alias for xcodebuildArgs"),
  bundleId: text("Defaults to the built product's CFBundleIdentifier; syslog uses this bundle's verified PID rather than aggregating same-name processes"),
  appPath: text("Install this .app instead of building"),
  processName: text("Executable/process name for syslog filtering"),
  captureId: text("Capture to query/control, or exact run for history. stop with an ID is scoped; without one it cancels executing/queued work and all captures."),
  since: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Exclusive capture line index. logs defaults to 0. wait resumes from the last logs/wait reply for this capture. Use 0 to replay." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum log lines (default 200) or history records" })),
  format: Type.Optional(Type.Enum(["text", "jsonl"] as const, { description: "logs output format (default text)" })),
  includeLogs: flag("export: include raw captured console, syslog, build and crash files in the private local bundle"),
  grep: text("logs: return lines containing this text"),
  match: text("wait: pattern to observe. Also filters native pushes or standalone syslog."),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 20, description: "Only action=logs with a non-empty grep: include neighboring lines around each match. Omit for other actions, including launch; 0 is not an unset value." })),
  absent: flag("wait: succeed only after the complete interval if no matching line was observed"),
  successMatch: text("await: require a matching log line captured while the command runs"),
  failureMatch: text("await: reject a matching log line captured while the command runs"),
  regex: flag("logs/wait/await: interpret the supplied log patterns as regular expressions"),
  times: flag("logs/wait: prefix each line with the local host time it arrived (HH:MM:SS.mmm)"),
  timeoutSeconds: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_COMMAND_TIMEOUT_MS / 1000, description: `Per-stage timeout in seconds for scheme discovery, build, pod install, install action, wait or feedback. Maximum 2147483.647s. Builds have no default deadline and show a reminder after ${BUILD_REMINDER_SECONDS}s. Discovery defaults to 120s; pod install 900s; install 180s; wait 30s; await 1800s; feedback 60s. Not an overall launch deadline.` })),
  command: text("Shell line to run to completion for await or after an action, e.g. cd /repo && npm test. A restart replays the last launch's command unless overridden."),
  push: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("context"), Type.Literal("wake")], {
    description: "Native: context queues lines for the next turn (default), wake starts a turn, off uses pull reads. MCP uses off.",
  })),
  force: flag("Build even when unchanged"), installPods: flag("Install Pods when needed (default true)"),
  dualChannel: flag("launch: also capture idevicesyslog as a companion (default true)"),
  changes: flag("Read-only dry run: map launch or build to changes; never build, install, launch or run command"), terminateExisting: flag("launch: replace a running instance (default true)"),
  scope: Type.Optional(Type.Enum(["logs", "products", "cache"] as const, { description: "cleanup only: storage to inspect or remove in the current local root; omit for all" })),
  apply: Type.Optional(Type.Boolean({ default: false, description: "cleanup only: remove eligible storage; false or omitted reports without changing files" })),
  keepApp: flag("stop: leave the app running (default true)"), build: flag("launch: build and install before launching"),
  args: strings("Arguments passed to the app at launch"),
  environment: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "Extra app launch environment variables" })),
}, { additionalProperties: false });

// OMP's TypeBox facade uses IR internally; `json` is IR, not JSON Schema.
export const parameters = (parameterType as typeof parameterType & {
  toJsonSchema?: (options: { target: "draft-07" }) => typeof parameterType;
}).toJsonSchema?.({ target: "draft-07" }) ?? parameterType;

export type ToolParams = Static<typeof parameters>;

export function invalid(reason: string): never {
  throw new Error(`xcodebug ${runtimeVersion.identity.version}: invalid arguments (no action started): ${reason}`);
}

export function validateParameters(input: unknown): ToolParams {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid("arguments must be an object");
  if (!Value.Check(parameters, input)) {
    const unknown = Object.keys(input).find(key => !Object.hasOwn(parameters.properties, key));
    if (unknown !== undefined) invalid(`unknown parameter "${unknown.slice(0, 120)}". Check the running tool schema.`);
    const [error] = Value.Errors(parameters, input);
    invalid(`${error?.instancePath || "arguments"} ${error?.message ?? "failed validation"}`);
  }
  if (input.changes === true && !["changes", "launch", "build"].includes(input.action)) invalid("changes=true requires action=changes, launch, or build");
  if ((input.changes === true || input.action === "changes") && input.command !== undefined) invalid("changes is read-only and does not accept command");
  if (input.action === "cleanup") {
    const irrelevant = Object.keys(input).find(key => !["action", "scope", "apply", "push"].includes(key));
    if (irrelevant !== undefined) invalid(`cleanup does not accept ${irrelevant}`);
    if (input.push !== undefined && input.push !== "off") invalid("cleanup only accepts push=off");
    return input.apply === undefined ? { ...input, apply: false } : input;
  }
  if (input.scope !== undefined || input.apply !== undefined) invalid("scope and apply require action=cleanup");
  if (input.absent && input.action !== "wait") invalid("absent requires action=wait");
  if (input.context !== undefined && (input.action !== "logs" || !input.grep)) invalid("context requires action=logs with grep; omit context for other actions, even when it is 0");
  if (input.command !== undefined && input.action === "history") invalid("history is read-only and does not accept command");
  if (input.profile !== undefined && (!input.profile.trim() || !["changes", "build", "buildStatus", "install", "launch", "syslog", "terminate", "doctor"].includes(input.action))) {
    invalid("profile must name a project profile for changes, build, buildStatus, install, launch, syslog, terminate, or doctor");
  }
  if (input.action === "buildStatus" && input.command !== undefined) invalid("buildStatus is read-only and does not accept command");
  if (input.format !== undefined && input.action !== "logs") invalid("format requires action=logs");
  if (input.includeLogs !== undefined && input.action !== "export") invalid("includeLogs requires action=export");
  if (input.action === "export" && (!input.captureId?.trim() || input.command !== undefined)) {
    invalid("export requires an exact captureId and does not accept command");
  }
  if (input.successMatch !== undefined || input.failureMatch !== undefined) {
    if (input.action !== "await" || !input.command?.trim()) invalid("log assertions require action=await with command");
    if (input.successMatch === "" || input.failureMatch === "") invalid("log assertion patterns must be nonempty");
  }
  if ((input.title !== undefined || input.body !== undefined) && input.action !== "feedback") invalid("title and body require action=feedback");
  if (input.action === "feedback") {
    if (!input.title?.trim()) invalid('feedback requires a nonempty title; use feedback title="..." body="..."');
    if (input.title.includes("\0") || input.body?.includes("\0")) invalid("feedback title and body cannot contain NUL characters");
    if (input.command !== undefined) invalid("feedback does not accept command");
  }
  return input.changes === true && input.action !== "changes" ? { ...input, action: "changes" } : input;
}

// Keep quotes until the key is known: shell commands and JSON use them differently.
function tokens(raw: string): string[] {
  const parts: string[] = [];
  let word = "", quote = "", escaped = false;
  for (const ch of raw) {
    if (!quote && /\s/.test(ch)) {
      if (word) parts.push(word);
      word = "";
      continue;
    }
    word += ch;
    if (escaped) escaped = false;
    else if (quote === '"' && ch === "\\") escaped = true;
    else if (ch === quote) quote = "";
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
  }
  if (quote) invalid("unterminated quote in slash command");
  if (word) parts.push(word);
  return parts;
}

function unquote(value: string): string {
  if (value.length < 2 || value.at(-1) !== value[0]) return value;
  if (value[0] === "'") return value.slice(1, -1);
  if (value[0] === '"') return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return value;
}

function argument(key: string, raw: string, properties: Record<string, unknown>): unknown {
  if (!Object.hasOwn(properties, key)) invalid(`unknown parameter "${key.slice(0, 120)}"`);
  const value = unquote(raw);
  if (key === "command" && value === raw) invalid('command must be quoted, e.g. command="cd /repo && npm test"');
  const spec = properties[key] as Record<string, unknown>;
  if ("type" in spec) {
    if (spec.type === "number" || spec.type === "integer") return value.trim() ? Number(value) : NaN;
    if (spec.type === "boolean") return value === "true" ? true : value === "false" ? false : value;
    if (spec.type === "array" || spec.type === "object") {
      try { return JSON.parse(value); } catch { invalid(`${key} needs valid JSON`); }
    }
  }
  return value;
}

// Share flag-value boundaries so values cannot select an action or feedback mode.
function optionEnd(parts: readonly string[], index: number, properties: Record<string, unknown>): number {
  const token = parts[index]!;
  if (!token.startsWith("--") || token.indexOf("=") > 2) return index;
  const key = token.slice(2);
  if (!Object.hasOwn(properties, key)) return index;
  const next = parts[index + 1];
  if (next === undefined || next.startsWith("--")) return index;
  const spec = properties[key] as Record<string, unknown>;
  if ("type" in spec && spec.type === "boolean" && next !== "true" && next !== "false") return index;
  return index + 1;
}

// Syntax only: callers validate before starting an action.
export function parseCommandText(raw: string, properties: Record<string, unknown> = parameters.properties): Record<string, unknown> {
  const args: Record<string, unknown> = Object.create(null);
  const words: string[] = [];
  const parts = tokens(raw);
  let actionStart = -1, actionEnd = -1;
  let firstWord = true, feedbackParameters = false;
  for (let i = 0; i < parts.length; i++) {
    const start = i;
    const token = parts[i]!;
    const isFlag = token.startsWith("--");
    const body = isFlag ? token.slice(2) : token;
    const eq = body.indexOf("=");
    const key = eq > 0 ? body.slice(0, eq) : body;
    i = optionEnd(parts, i, properties);
    let action: unknown;
    if (eq > 0 || isFlag) {
      if (key === "action") {
        if (eq <= 0 && i === start) invalid("--action needs a value");
        action = argument("action", eq > 0 ? body.slice(eq + 1) : parts[i]!, properties);
      } else if (key === "title" || key === "body" || key === "timeoutSeconds") feedbackParameters = true;
    } else {
      const word = unquote(token);
      if (firstWord && args.action === undefined && (actions as readonly string[]).includes(word)) action = word;
      firstWord = false;
    }
    if (action !== undefined) {
      if (args.action !== undefined && args.action !== action) invalid("conflicting action declarations");
      if (args.action === undefined) {
        args.action = action;
        actionStart = start;
        actionEnd = i;
      }
    }
  }
  args.action ??= "launch";
  const feedbackDescription = args.action === "feedback" && !feedbackParameters;
  for (let i = 0; i < parts.length; i++) {
    if (i === actionStart) { i = actionEnd; continue; }
    const token = parts[i]!;
    if (feedbackDescription && i > actionEnd) {
      words.push(unquote(token));
      continue;
    }
    const start = i;
    const isFlag = token.startsWith("--");
    const body = isFlag ? token.slice(2) : token;
    const eq = body.indexOf("=");
    i = optionEnd(parts, i, properties);
    if (eq > 0) {
      const key = body.slice(0, eq);
      if (key === "action") continue;
      args[key] = argument(key, body.slice(eq + 1), properties);
    } else if (isFlag) {
      if (body === "action") continue;
      if (!Object.hasOwn(properties, body)) invalid(`unknown parameter "${body.slice(0, 120)}"`);
      const spec = properties[body] as Record<string, unknown>;
      if (i > start) args[body] = argument(body, parts[i]!, properties);
      else if ("type" in spec && spec.type === "boolean") args[body] = true;
      else invalid(`--${body} needs a value`);
    } else words.push(unquote(token));
  }
  if (feedbackDescription) args.title = words.join(" ");
  else if (words.length) {
    if (args.action === "feedback") invalid("use either a feedback description or title=, not both");
    args.goal = words.join(" ");
  }
  return args;
}

export function parseCommandArgs(raw: string): ToolParams {
  return validateParameters(parseCommandText(raw));
}
