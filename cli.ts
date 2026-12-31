#!/usr/bin/env bun
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import xcodebug from "./index.ts";
import { asRecord, asString, combineSignals } from "./exec.ts";
import { installApp } from "./xcode.ts";
import { manageStorage } from "./archive.ts";

async function main(signal: AbortSignal): Promise<number> {
  const argv = process.argv.slice(2);
  const cleanup = argv[0] === "cleanup";
  const { values: { help, ...selection } } = cleanup ? parseArgs({ args: argv.slice(1), options: {
    help: { type: "boolean", short: "h" }, scope: { type: "string" }, apply: { type: "boolean" },
  } }) : parseArgs({ args: argv,
    options: {
      help: { type: "boolean", short: "h" },
      device: { type: "string" },
      scheme: { type: "string" },
      workspace: { type: "string" },
      project: { type: "string" },
      configuration: { type: "string" },
    },
  });
  if (help) {
    if (!cleanup) console.log("Usage: xcodebug [--device DEVICE] [--scheme SCHEME] [--workspace PATH | --project PATH] [--configuration NAME]\nBuild and install an iOS app on a USB-connected device. Use --scheme to override the configured or discovered Xcode app scheme.");
    console.log("xcodebug cleanup [--scope logs|products|cache] [--apply]\nPreview eligible files in this CLI's store; --apply removes them.");
    return 0;
  }
  for (const [key, value] of Object.entries(selection)) {
    if (typeof value === "string" && !value.trim()) throw new Error(`--${key} requires a non-empty value.`);
  }
  if ("workspace" in selection && selection.workspace && selection.project) throw new Error("Choose either --workspace or --project.");

  let execute: ToolDefinition["execute"] | undefined;
  const host: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "on"> = {
    registerTool(tool) { execute = tool.execute as ToolDefinition["execute"]; },
    registerCommand() {},
    on() { return () => {}; },
  };
  xcodebug(host as ExtensionAPI, { onProgress: progress });
  const runTool = execute;
  if (!runTool) throw new Error("xcodebug did not register its tool.");

  const agentDir = process.env.XCODEBUG_AGENT_DIR ?? join(homedir(), ".xcodebug", "cli");
  const ctx = {
    cwd: process.cwd(),
    agentDir,
    hasUI: false,
    ui: { notify() { console.error("Build is still running. Press Ctrl-C to cancel."); } },
  } as unknown as ExtensionToolContext;
  if (cleanup) {
    const result = await runTool("cli-cleanup", { action: "cleanup", ...selection }, signal, undefined, ctx);
    const text = result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
    (result.isError ? console.error : console.log)(text);
    return cancelledExitCode || (result.isError ? 1 : 0);
  }
  const build = await runTool("cli-build", { action: "build", ...selection }, signal, update => {
    const first = update.content[0];
    if (first?.type === "text") progress(first.text);
  }, ctx);
  signal.throwIfAborted();
  const buildOutput = build.content.flatMap(item => item.type === "text" ? [item.text] : []).join("\n");
  if (build.isError) {
    console.error(buildOutput);
    return 1;
  }
  console.log(buildOutput);
  const target = asRecord(asRecord(build.details).target);
  const appPath = asString(target.appPath);
  const deviceId = asString(target.deviceId);
  if (!appPath || !deviceId) throw new Error("The build did not provide the app path and device required for installation.");

  // Use the build's CoreDevice ID directly. A friendly-name lookup could select
  // a different phone if devices are unplugged during the build.
  progress(`installing on ${asString(target.device) ?? deviceId}`);
  const install = await installApp({ id: deviceId }, appPath, { timeoutMs: 180_000, signal });
  signal.throwIfAborted();
  const installOutput = [install.message, `device: ${asString(target.device) ?? deviceId}`].join("\n");
  (install.ok ? console.log : console.error)(installOutput);
  if (install.ok) {
    // Both new and reused Apps live under the build's pinned .xcodebug-products-* directory.
    await manageStorage(dirname(dirname(appPath)), { automatic: true, apply: true,
      signal: combineSignals([signal, AbortSignal.timeout(1_000)]) }).catch(error => {
      if (!signal.aborted && error?.name !== "TimeoutError") console.error(`xcodebug storage maintenance skipped: ${error.message}`);
    });
  }
  signal.throwIfAborted();
  return install.ok ? 0 : 1;
}

const cancellation = new AbortController();
const started = Date.now();
let latest = "", reported = "", lastReport = 0;
function report(): void {
  if (!latest || cancellation.signal.aborted) return;
  lastReport = Date.now();
  reported = latest;
  console.error(`xcodebug [${Math.floor((lastReport - started) / 1000)}s] ${reported}`);
}
function progress(text: string): void {
  latest = stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 200);
  // Show phase changes immediately. Coalesce rapid task and dependency updates.
  if (latest.split(" · ", 1)[0] !== reported.split(" · ", 1)[0]) report();
}
const heartbeat = setInterval(() => {
  if (Date.now() - lastReport >= (latest === reported ? 10_000 : 1_000)) report();
}, 1_000);
heartbeat.unref();

let cancelledExitCode = 0;
const cancel = (code: number): void => {
  cancelledExitCode ||= code;
  cancellation.abort(new Error("Operation cancelled."));
};
const interrupt = () => cancel(130);
const terminate = () => cancel(143);
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);
try {
  process.exitCode = await main(cancellation.signal);
} catch (error) {
  console.error(`xcodebug: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = cancelledExitCode || 1;
} finally {
  clearInterval(heartbeat);
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", terminate);
}
