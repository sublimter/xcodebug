import { constants, createWriteStream } from "node:fs";
import { chmod, mkdtemp, mkdir, open, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { runCommand } from "./exec.ts";
import { runHistoryResult } from "./history.ts";

const MAX_ARTIFACT_BYTES = 160 * 1024 * 1024;
const OWN_ARTIFACT = /^(?:console|syslog|build|crash)-[^/]+\.(?:log(?:\.\d+)?|ips)$/;

export async function exportDiagnostics(logDir: string, captureId: string, includeLogs: boolean, signal?: AbortSignal) {
  const root = resolve(logDir);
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
  const staging = join(directory, "files");
  const artifactPath = join(directory, "diagnostics.tar.gz");
  const files = ["manifest.json"];
  const omitted: Array<{ kind: string; reason: string }> = [];
  let bytes = 0;
  try {
    await mkdir(staging, { mode: 0o700 });
    if (includeLogs) {
      const sources = new Map<string, string>();
      for (const run of runs) {
        if (run.build?.logFile) sources.set(run.build.logFile, "build");
        for (const path of run.logFiles.length ? run.logFiles : [run.logFile]) sources.set(path, run.mode);
        if (run.crashReport) sources.set(run.crashReport, "crash");
      }
      for (const [path, kind] of sources) {
        signal?.throwIfAborted();
        const source = resolve(path);
        if (dirname(source) !== root || !OWN_ARTIFACT.test(basename(source))) {
          omitted.push({ kind, reason: "outside the owned log directory" });
          continue;
        }
        const name = `${kind}-${files.length}.${kind === "crash" ? "ips" : "log"}`;
        let handle;
        try {
          handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          const info = await handle.stat();
          if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || bytes + info.size > MAX_ARTIFACT_BYTES) {
            omitted.push({ kind, reason: "not a regular owned file or exceeds the export budget" });
            continue;
          }
          const output = join(staging, name);
          if (info.size === 0) await writeFile(output, "", { mode: 0o600 });
          else await pipeline(handle.createReadStream({ end: info.size - 1, autoClose: false }),
            createWriteStream(output, { mode: 0o600 }), { signal });
          bytes += info.size;
          files.push(name);
        } catch (error) {
          signal?.throwIfAborted();
          if (!["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          omitted.push({ kind, reason: "unavailable" });
        } finally {
          await handle?.close();
        }
      }
    }
    await writeFile(join(staging, "manifest.json"), JSON.stringify({ ...manifest, files, omitted }, null, 2), { mode: 0o600 });
    const result = await runCommand("tar", ["-czf", artifactPath, "-C", staging, ...files], { timeoutMs: 60_000, signal });
    signal?.throwIfAborted();
    if (result.code !== 0) throw new Error(`Could not create diagnostic archive (exit ${result.code}): ${result.stderr.trim()}`);
    await chmod(artifactPath, 0o600);
    await rm(staging, { recursive: true, force: true });
    return { artifactPath, files, omitted };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
