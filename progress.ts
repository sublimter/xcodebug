/** Xcode reports interleaved activity across targets without a total task count. */

export type BuildStage = "starting" | "compiling" | "linking" | "processing" | "signing" | "done" | "failed";

const STAGE_LABEL: Record<BuildStage, string> = {
  starting: "preparing",
  compiling: "compiling",
  linking: "linking",
  processing: "processing resources or scripts",
  signing: "signing",
  done: "done",
  failed: "failed",
};

export interface BuildProgress {
  stage: BuildStage;
  stageLabel: string;
  /** Recognized target task lines emitted by Xcode. */
  tasks: number;
}

function stageFromLine(line: string): BuildStage | undefined {
  if (line.startsWith("CodeSign ")) return "signing";
  if (line.startsWith("ComputeTargetDependencyGraph") || line.startsWith("SendProjectDescription") ||
      line.startsWith("CreateBuildOperation") || line.startsWith("GatherProvisioningInputs") ||
      line.startsWith("CreateBuildDescription") || line.startsWith("ExecuteExternalTool")) return "starting";
  if (line.startsWith("Ld ") || line.startsWith("Libtool ") || line.startsWith("GenerateDSYMFile")) return "linking";
  // Incremental builds can run scripts and copy resources without compiling.
  if (
    line.startsWith("CompileSwift") ||
    line.startsWith("SwiftCompile") ||
    line.startsWith("SwiftEmitModule") ||
    line.startsWith("SwiftExplicitDependencyGeneratePcm") ||
    line.startsWith("SwiftDriver") ||
    line.startsWith("EmitSwiftModule") ||
    line.startsWith("CompileC") ||
    line.startsWith("CompileMetal") ||
    line.startsWith("CompileAssetCatalog") ||
    line.startsWith("CompileXIB") ||
    line.startsWith("CompileStoryboard")
  ) return "compiling";
  if (
    line.startsWith("PhaseScriptExecution") ||
    line.startsWith("ProcessInfoPlistFile") ||
    line.startsWith("CpResource") ||
    line.startsWith("CpHeader") ||
    line.startsWith("CopySwiftLibs") ||
    line.startsWith("WriteAuxiliaryFile") ||
    line.startsWith("ExtractAppIntentsMetadata")
  ) return "processing";
  return undefined;
}

/** Tracks one build's stage from its output stream. */
export class BuildProgressTracker {
  private stage: BuildStage = "starting";
  private tasks = 0;
  private readonly remainders = { stdout: "", stderr: "" };

  /** Feed a raw output chunk, retaining partial lines per stream. */
  update(stream: "stdout" | "stderr", chunk: string): void {
    const pending = this.remainders[stream] + chunk;
    const lines = pending.split("\n");
    this.remainders[stream] = lines.pop() ?? "";
    for (const line of lines) {
      const next = stageFromLine(line);
      if (!next) continue;
      if (line.includes("(in target '")) this.tasks += 1;
      this.stage = next;
    }
  }

  snapshot(): BuildProgress {
    return {
      stage: this.stage,
      stageLabel: STAGE_LABEL[this.stage],
      tasks: this.tasks,
    };
  }

  finish(stage: "done" | "failed"): BuildProgress {
    this.stage = stage;
    return this.snapshot();
  }
}

/** One-line rendering for tool updates. */
export function formatProgress(progress: BuildProgress): string {
  const stage = progress.stage === "done" || progress.stage === "failed"
    ? `build ${progress.stageLabel}`
    : progress.stage === "starting" ? "build · preparing" : `build · last task: ${progress.stageLabel}`;
  const tasks = progress.tasks > 0 ? ` · ${progress.tasks.toLocaleString()} task lines` : "";
  return `${stage}${tasks}`;
}
