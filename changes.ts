/**
 * Local-change detection for an Xcode iOS project.
 *
 * Two decisions matter before a device run:
 *   1. Did any build-relevant source change since the last run? -> rebuild.
 *   2. Did pod declarations or a pod's generated source list change? -> `pod install` first.
 *
 * Pod membership is derived from the repo's own podspecs (`source_files`
 * globs), so it follows whatever layout the podspec declares.
 */
import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { prepareLogDirectory, runCommand } from "./exec.ts";
import { missingPodsProject, swiftPMInputs } from "./project.ts";

import { BUILD_RECEIPT_NAME } from "./build-cache.ts";

const SOURCE_EXTENSIONS = new Set([
  ".swift", ".h", ".hh", ".hpp", ".hxx", ".m", ".mm", ".c", ".cc", ".cpp", ".cxx", ".metal",
  ".storyboard", ".xib", ".strings", ".stringsdict", ".plist", ".json",
]);

/** Paths that never imply a rebuild of app or pod code. */
const IGNORED_SEGMENTS = ["/Pods/", "/build/", "/.build/", "/DerivedData/", "/Carthage/", "/.git/"];
const PRODUCT_DIRECTORY = /^\.xcodebug-products-[a-zA-Z0-9]{6}$/;

/**
 * Config directories the engine ships under, i.e. agent state that may live
 * inside a repo and must never look like app code.
 *
 * The engine's own resolver keeps this same set (`KNOWN_BRAND_CONFIG_DIRS`) for
 * the same reason; xcodebug is a generic pi extension, so it cannot assume the
 * one brand it happens to run under.
 */
const AGENT_STATE_DIRS = [".pi", ".omp", ".omo", ".senpi"];

export interface ChangedFile {
  /** Two-letter porcelain status: " M", "M ", "??", "A ", "D ". */
  status: string;
  path: string;
  untracked: boolean;
  deleted: boolean;
}

interface PodEntry {
  pod: string;
  podspec: string;
  globs: RegExp[];
}

export interface ChangeReport {
  repoRoot: string;
  gitHead?: string;
  /** True when the working tree or selected dependencies cannot be fingerprinted. */
  unavailable: boolean;
  reason?: string;
  changed: ChangedFile[];
  /** New (untracked or added) files that belong to a pod. */
  newComponentFiles: Array<ChangedFile & { pods: string[] }>;
  /** Deleted files that were part of a pod's generated source list. */
  removedComponentFiles: Array<ChangedFile & { pods: string[] }>;
  /** Pods whose file list changed and therefore need `pod install`. */
  podsNeedingInstall: string[];
  /** Identity of local pod source lists and adjacent dependency declarations, when requested. */
  podSourceList?: string;
  /** The pod installation inputs could not be verified. */
  podSourceError?: string;
  /** Stable hash of the relevant change set; equal hashes mean "no change since". */
  fingerprint: string;
  needsBuild: boolean;
}

/**
 * Is this of a type a project compiles as soon as it sees the file? A new one
 * in a pod then needs `pod install`, which is the only question this answers.
 */
function isSource(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith("podfile") || lower.endsWith("podfile.lock") || lower.endsWith(".podspec")) return true;
  if (lower.includes(".xcodeproj/") || lower.includes(".xcworkspace/")) return true;
  const dot = lower.lastIndexOf(".");
  return dot >= 0 && SOURCE_EXTENSIONS.has(lower.slice(dot));
}

/**
 * Types no build reads, though a working session writes them into a repository:
 * notes, logs, crash reports, patches.
 */
const NEVER_BUILT = new Set([".md", ".log", ".ips", ".patch", ".diff"]);

function isRelevant(path: string): boolean {
  const normalized = `/${path}`;
  if (IGNORED_SEGMENTS.some((segment) => normalized.includes(segment))) return false;
  // Agent state is not app source: a session file or skill under a config dir
  // must not trigger a device build.
  if (AGENT_STATE_DIRS.some((dir) => normalized.includes(`/${dir}/`))) return false;
  if (path.split("/").some(segment => segment === ".xcodebug-build-cache" || segment === ".xcodebug-storage-sweep" ||
    segment === ".xcodebug-storage-attempt" || PRODUCT_DIRECTORY.test(segment) || BUILD_RECEIPT_NAME.test(segment))) return false;
  // Anything else git reports can feed the build: a Podfile.rb, an .xcconfig,
  // an image dropped into a folder the project takes whole. A build that is
  // reused must not be older than its inputs, so the list is of what is known
  // not to be one, and an unknown type costs a rebuild instead of a stale app.
  const dot = path.lastIndexOf(".");
  return dot < 0 || !NEVER_BUILT.has(path.slice(dot).toLowerCase());
}

/** Expand one glob (braces, **, *) into a RegExp over repo-relative paths. */
export function globToRegExp(glob: string): RegExp {
  const alternatives: string[] = [];
  const brace = /\{([^{}]*)\}/.exec(glob);
  if (brace) {
    for (const option of brace[1].split(",")) {
      alternatives.push(glob.slice(0, brace.index) + option.trim() + glob.slice(brace.index + brace[0].length));
    }
  } else {
    alternatives.push(glob);
  }

  const source = alternatives
    .map((pattern) => {
      let out = "";
      for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i];
        if (char === "*") {
          if (pattern[i + 1] === "*") {
            i += 1;
            if (pattern[i + 1] === "/") i += 1;
            out += "(?:.*/)?";
          } else {
            out += "[^/]*";
          }
        } else if (char === "?") {
          out += "[^/]";
        } else {
          out += char.replace(/[.+^$`{}()|[\]\\]/g, "\\$&");
        }
      }
      return out;
    })
    .join("|");

  return new RegExp(`^(?:${source})$`);
}

async function readPodspec(podspecPath: string): Promise<{ name?: string; globs: string[] }> {
  const content = await readFile(podspecPath, "utf8");
  const nameMatch = /(?:spec|s)\.name\s*=\s*["']([^"']+)["']/.exec(content);
  const globs: string[] = [];
  // source_files may be assigned per subspec; collect every occurrence.
  for (const match of content.matchAll(/^[ \t]*\w+(?:\.\w+)*\.source_files[ \t]*=[ \t]*(?:\r?\n\s*(?=["'\[]))?(\[(?:[^"'#\]]|"[^"\r\n]*"|'[^'\r\n]*'|#[^\r\n]*)*\]|[^\r\n]*)/gm)) {
    for (const literal of match[1].matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'|#[^\r\n]*/g)) {
      const path = literal[1] ?? literal[2];
      if (path) globs.push(path);
    }
  }
  return { name: nameMatch?.[1], globs };
}

export async function loadPods(repoRoot: string): Promise<PodEntry[]> {
  const entries = await readdir(repoRoot, { withFileTypes: true });
  const pods: PodEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".podspec")) continue;
    const podspecPath = join(repoRoot, entry.name);
    const { name, globs } = await readPodspec(podspecPath);
    if (!name || globs.length === 0) continue;
    pods.push({ pod: name, podspec: relative(repoRoot, podspecPath), globs: globs.map(globToRegExp) });
  }
  return pods;
}

function podsForPath(path: string, pods: PodEntry[]): string[] {
  return pods.filter((pod) => pod.globs.some((pattern) => pattern.test(path))).map((pod) => pod.pod);
}

async function podSourceList(repoRoot: string, pods: PodEntry[], changed: ChangedFile[], podfileDir?: string): Promise<string> {
  const rules = pods.map(({ podspec, pod, globs }) => [podspec, pod, globs.map(glob => glob.source).sort()] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  const globs = pods.flatMap(pod => pod.globs);
  const paths = new Set<string>();
  if (globs.length) {
    const result = await runCommand("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: repoRoot, timeoutMs: 30_000, maxBytes: 16_000_000 });
    if (result.code !== 0 || result.timedOut || result.truncated) throw new Error("Cannot enumerate local pod sources.");
    for (const path of result.stdout.split("\0")) {
      if (isSource(path) && isRelevant(path) && globs.some(glob => glob.test(path))) paths.add(path);
    }
    for (const file of changed) {
      if (!file.deleted || !paths.has(file.path)) continue;
      const present = await lstat(join(repoRoot, file.path)).then(info => !info.isDirectory(), error => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw error;
      });
      if (!present) paths.delete(file.path);
    }
  }
  const declarations = podfileDir ? await Promise.all(["Podfile", "Podfile.rb", "CocoaPods.podfile"].map(async name => {
    try {
      const content = await readFile(join(podfileDir, name));
      return [name, createHash("sha256").update(content).digest("hex")];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [name, null];
      throw error;
    }
  })) : [];
  return createHash("sha256").update(JSON.stringify([rules, [...paths].sort(), declarations])).digest("hex");
}

/**
 * Fingerprint one changed file by content identity, not just by path.
 *
 * `git status` keeps reporting the same path after a second edit, so hashing
 * paths alone would silently skip a rebuild. mtime + size changes on every
 * write and costs one stat per changed file. Whether the change is staged is
 * left out: `git add` does not alter what gets built.
 */
async function fileSignature(repoRoot: string, file: ChangedFile): Promise<string> {
  if (file.deleted) return `${file.path}:deleted`;
  try {
    const path = join(repoRoot, file.path);
    const info = await stat(path);
    // A directory here is a submodule: one entry however much changed inside
    // it, and nothing on the entry itself tells two of its states apart.
    if (info.isDirectory()) return `${file.path}:${(await directorySignature(path, "source")) ?? "unreadable"}`;
    return `${file.path}:${info.mtimeMs}:${info.size}`;
  } catch {
    return `${file.path}:missing`;
  }
}

/**
 * Fingerprint every file's path, time and size in a built product or source tree.
 *
 * Products include all directories: even a resource called `build` is installed
 * app content. Pod sources omit generated directories. Swift packages can use
 * those names inside targets and can include files reached through symlinks.
 * Undefined when the directory is missing or changes under the walk, which is
 * never "the same as before".
 */
export async function directorySignature(root: string, kind: "product" | "source" | "package" = "product"): Promise<string | undefined> {
  const files: string[] = [];
  const pending = [root];
  const visited = kind === "package" ? new Set<string>() : undefined;
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    if (visited?.has(dir)) continue;
    visited?.add(dir);
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          const skip = (kind !== "product" && (entry.name === ".xcodebug-build-cache" || PRODUCT_DIRECTORY.test(entry.name))) || (kind === "source"
            ? IGNORED_SEGMENTS.includes(`/${entry.name}/`)
            : kind === "package" && (entry.name === ".git" || (dir === root && entry.name === ".build")));
          if (!skip) pending.push(path);
          continue;
        }
        if (kind !== "product" && (entry.name === ".xcodebug-storage-sweep" || entry.name === ".xcodebug-storage-attempt" ||
          BUILD_RECEIPT_NAME.test(entry.name))) continue;
        if (kind === "package" && entry.isSymbolicLink()) {
          let target: string;
          try {
            target = await realpath(path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            files.push(JSON.stringify([path, "missing"]));
            continue;
          }
          const info = await stat(target);
          files.push(JSON.stringify([path, target, info.mtimeMs, info.size]));
          if (info.isDirectory()) pending.push(target);
          continue;
        }
        const info = await lstat(path);
        files.push(`${path}:${info.mtimeMs}:${info.size}`);
      }
    } catch {
      return undefined;
    }
  }
  return hashString(files.sort().join("\n"));
}

/**
 * The directories outside the repository that a container's Podfile.lock
 * installs pods from (`:path` entries). An edit there changes what gets built
 * and leaves `git status` exactly as it was.
 */
async function outsidePodDirs(containerPath: string, repoRoot: string, cwd: string): Promise<string[]> {
  const dir = dirname(resolve(cwd, containerPath));
  let lock: string;
  try {
    lock = await readFile(join(dir, "Podfile.lock"), "utf8");
  } catch {
    return [];
  }
  // Compared as real paths: git reports the repository's, and a path reached
  // through a link (/tmp, /var) would otherwise always look like another place.
  const root = await realpath(repoRoot).catch(() => repoRoot);
  const dirs = new Set<string>();
  for (const match of lock.matchAll(/^\s+:path:\s*"?([^"\n]+?)"?\s*$/gm)) {
    const path = resolve(dir, match[1]);
    const real = await realpath(path).catch(() => path);
    if (real !== root && !real.startsWith(`${root}/`)) dirs.add(real);
  }
  return [...dirs].sort();
}

export function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

async function readGitStatus(repoRoot: string): Promise<{ ok: boolean; records: string[]; reason?: string }> {
  const result = await runCommand(
    "git",
    [
      "status", "--porcelain=v1", "-z", "-uall", "--", ".",
      // Same brand set as isRelevant: keeping one list means the pathspec and the
      // filter cannot disagree about which directories are agent state.
      ...AGENT_STATE_DIRS.flatMap((dir) => [`:!${dir}`, `:!*/${dir}`]),
      ":(glob,exclude)**/.xcodebug-build-cache/**",
      ":(glob,exclude)**/.xcodebug-storage-sweep",
      ":(glob,exclude)**/.xcodebug-storage-attempt",
      ":(glob,exclude)**/.xcodebug-products-" + "[a-zA-Z0-9]".repeat(6) + "/**",
      ":(glob,exclude)**/.xcodebug-build-" + "[a-f0-9]".repeat(64) + ".json",
      ":(glob,exclude)**/.xcodebug-build-" + "[a-f0-9]".repeat(64) + ".json.*.tmp",
    ],
    { cwd: repoRoot, timeoutMs: 60_000, maxBytes: 8_000_000 },
  );
  if (result.code !== 0) {
    return { ok: false, records: [], reason: (result.stderr || result.stdout).trim().slice(0, 300) };
  }
  if (result.truncated) return { ok: false, records: [], reason: "git status output was truncated" };
  return { ok: true, records: result.stdout.split("\0") };
}

/**
 * Is `Pods/Manifest.lock` out of step with `Podfile.lock`?
 *
 * CocoaPods writes a copy of the resolved lock into the Pods directory during
 * `pod install`. When the two differ, the Pods project was generated from a
 * different dependency set and every target's "[CP] Check Pods Manifest.lock"
 * phase fails the build with "The sandbox is not in sync with the Podfile.lock".
 * The user cannot act on that from a build log, so the gate runs `pod install`
 * before building.
 *
 * The check is anchored to the Xcode container, not to the caller's cwd: the
 * Podfile that governs a workspace lives beside it. Walking up from a nested
 * cwd could land on an unrelated project's Podfile and run `pod install` in the
 * wrong place.
 *
 * Returns undefined when the container's directory has no Podfile - the caller
 * then skips `pod install` instead of guessing.
 */
export async function checkPodLockSync(
  containerPath: string,
): Promise<{ synced: boolean; podfileDir: string; reason: string; manifestIdentity?: string; inspectionError?: string } | undefined> {
  const dir = dirname(resolve(containerPath));
  try {
    if (!(await stat(join(dir, "Podfile"))).isFile()) return undefined;
  } catch {
    return undefined;
  }

  const lockPath = join(dir, "Podfile.lock");
  const manifestPath = join(dir, "Pods", "Manifest.lock");
  let lock: string;
  try {
    lock = await readFile(lockPath, "utf8");
  } catch {
    // No resolved lock yet: pod install has never run here.
    return { synced: false, podfileDir: dir, reason: "Podfile.lock is missing" };
  }
  let manifest: string;
  let manifestIdentity: string;
  try {
    const file = await open(manifestPath, "r");
    try {
      const info = await file.stat({ bigint: true });
      manifest = await file.readFile("utf8");
      manifestIdentity = podManifestIdentity(info);
    } finally {
      await file.close();
    }
  } catch {
    return { synced: false, podfileDir: dir, reason: "Pods/Manifest.lock is missing (pod install has not run)" };
  }
  if (lock !== manifest) return { synced: false, podfileDir: dir, reason: "Podfile.lock differs from Pods/Manifest.lock" };
  let inspectionError: string | undefined;
  if (containerPath.endsWith(".xcworkspace")) {
    try {
      const missing = await missingPodsProject(resolve(containerPath));
      if (missing) return { synced: false, podfileDir: dir, reason: `Missing Pods project: ${missing}` };
    } catch (error) {
      inspectionError = `Cannot inspect the Pods project: ${(error as Error).message}`;
    }
  }
  // An open descriptor keeps the old inode alive when another installer replaces the pathname.
  const current = await stat(manifestPath, { bigint: true }).catch(() => undefined);
  if (!current || podManifestIdentity(current) !== manifestIdentity) {
    return { synced: false, podfileDir: dir, reason: "Pods/Manifest.lock changed or disappeared during verification" };
  }
  return { synced: true, podfileDir: dir, reason: "Podfile.lock matches Pods/Manifest.lock", manifestIdentity, inspectionError };
}

function podManifestIdentity(info: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function xcconfigSignatures(cwd: string, args: readonly string[]): Promise<string[]> {
  const paths: string[] = [];
  const override = process.env.XCODE_XCCONFIG_FILE;
  const environmentPath = override ? resolve(cwd, override) : undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-xcconfig" || arg.startsWith("-xcconfig=")) {
      const value = arg === "-xcconfig" ? args[++i] : arg.slice("-xcconfig=".length);
      if (!value) throw new Error("Cannot fingerprint an empty -xcconfig path.");
      paths.push(resolve(cwd, value));
    }
  }
  const entryPoints = JSON.stringify(["xcconfig entry points", paths, environmentPath]);
  if (environmentPath) paths.push(environmentPath);
  const seen = new Set<string>();
  const signatures: string[] = [];
  for (const path of paths) {
    if (seen.has(path)) continue;
    if (seen.size === 128) throw new Error("Cannot fingerprint more than 128 xcconfig files.");
    seen.add(path);
    if (!(await stat(path)).isFile()) throw new Error(`Cannot fingerprint non-file xcconfig ${path}.`);
    const file = await readFile(path);
    signatures.push(JSON.stringify([path, createHash("sha256").update(file).digest("hex")]));
    for (const [, directive] of file.toString("utf8").replace(/^\uFEFF/, "").matchAll(/^[ \t]*#[ \t]*include\b\??[ \t]*(.*)$/gm)) {
      const included = /^"([^"\r\n]+)"\s*(?:\/\/.*)?$/.exec(directive)?.[1];
      if (!included || /\$[({]/.test(included)) throw new Error(`Cannot fingerprint an xcconfig include in ${path}.`);
      paths.push(resolve(dirname(path), included));
    }
  }
  return [entryPoints, ...signatures.sort()];
}

/**
 * `containerPath` is resolved from `cwd` when relative and adds the selected
 * workspace's SwiftPM pins, direct local packages and external pods.
 */
export async function detectChanges(cwd: string, containerPath?: string, options: {
  extraArgs?: readonly string[]; podSources?: boolean; podGeneration?: string;
} = {}): Promise<ChangeReport> {
  const root = await runCommand("/usr/bin/env", ["LC_ALL=C", "git", "rev-parse", "--show-toplevel"], { cwd, timeoutMs: 30_000 });
  if (root.code !== 0 || root.timedOut || root.truncated) {
    const noRepo = root.code === 128 && !root.timedOut && !root.truncated && root.stderr.startsWith("fatal: not a git repository (");
    const reason = noRepo ? "not a git repository" : (root.stderr || root.stdout).trim().slice(0, 300) || "git rev-parse failed";
    return {
      repoRoot: cwd,
      unavailable: true,
      reason,
      podSourceError: options.podSources && !noRepo ? reason : undefined,
      changed: [],
      newComponentFiles: [],
      removedComponentFiles: [],
      podsNeedingInstall: [],
      fingerprint: "no-git",
      needsBuild: true,
    };
  }
  const repoRoot = root.stdout.trim();
  const status = await readGitStatus(repoRoot);
  if (!status.ok) {
    return {
      repoRoot,
      unavailable: true,
      reason: status.reason || "git status failed",
      podSourceError: options.podSources ? status.reason || "git status failed" : undefined,
      changed: [],
      newComponentFiles: [],
      removedComponentFiles: [],
      podsNeedingInstall: [],
      fingerprint: "no-git-status",
      needsBuild: true,
    };
  }

  const changed: ChangedFile[] = [];
  for (let i = 0; i < status.records.length; i++) {
    const record = status.records[i];
    if (!record) continue;
    const statusCode = record.slice(0, 2);
    const path = record.slice(3);
    // Renames remove the source as well as creating the destination. Copies leave it in place.
    if (/[RC]/.test(statusCode)) {
      const source = status.records[++i];
      if (source && statusCode.includes("R") && isRelevant(source)) {
        changed.push({ status: "D ", path: source, untracked: false, deleted: true });
      }
    }
    if (!isRelevant(path)) continue;
    changed.push({
      status: statusCode,
      path,
      untracked: statusCode === "??",
      deleted: statusCode.includes("D"),
    });
  }

  let podSourceError: string | undefined;
  const pods = await loadPods(repoRoot).catch(error => {
    if (options.podSources) podSourceError = (error as Error).message;
    return [];
  });
  const newComponentFiles: Array<ChangedFile & { pods: string[] }> = [];
  const removedComponentFiles: Array<ChangedFile & { pods: string[] }> = [];
  const podsNeedingInstall = new Set<string>();
  for (const file of changed) {
    const isNew = file.untracked || /[ARC]/.test(file.status);
    if ((!file.deleted && !isNew) || !isSource(file.path)) continue;
    const matched = podsForPath(file.path, pods);
    if (matched.length === 0) continue;
    (file.deleted ? removedComponentFiles : newComponentFiles).push({ ...file, pods: matched });
    for (const pod of matched) podsNeedingInstall.add(pod);
  }

  // The committed tree is part of the identity: after a commit, a pull or a
  // checkout the working tree can be clean again while holding other code than
  // was last built. The tree rather than the commit, so that rewording a commit
  // or switching to a branch with the same content costs no rebuild.
  const head = await runCommand("git", ["rev-parse", "HEAD", "HEAD^{tree}"], { cwd: repoRoot, timeoutMs: 30_000 });
  const [gitHead, tree] = head.code === 0 ? head.stdout.trim().split("\n") : [];
  const signatures = await Promise.all(changed.map((file) => fileSignature(repoRoot, file)));
  const externalPods = containerPath ? await outsidePodDirs(containerPath, repoRoot, cwd) : [];
  let dependencySignatures: string[] = [];
  let reason: string | undefined;
  let sourceList: string | undefined;
  if (options.podSources && podSourceError === undefined) {
    try { sourceList = await podSourceList(repoRoot, pods, changed, containerPath ? dirname(resolve(cwd, containerPath)) : undefined); }
    catch (error) { podSourceError = (error as Error).message; }
  }
  try {
    const inputs = containerPath ? await swiftPMInputs(resolve(cwd, containerPath)) : undefined;
    const localPackages = new Set(inputs?.packages);
    const directories = [...new Set([...externalPods, ...localPackages])].sort();
    dependencySignatures = await Promise.all(directories.map(async (dir) => {
      const signature = await directorySignature(dir, localPackages.has(dir) ? "package" : "source");
      if (signature === undefined && localPackages.has(dir)) throw new Error(`Cannot fingerprint local Swift package ${dir}.`);
      return `${dir}:${signature ?? "unreadable"}`;
    }));
    if (inputs?.resolved !== undefined) dependencySignatures.push(`Package.resolved:${inputs.resolved}`);
    dependencySignatures.push(...await xcconfigSignatures(cwd, options.extraArgs ?? []));
  } catch (error) {
    reason = (error as Error).message;
  }
  reason = podSourceError ?? reason;
  const fingerprint = hashString(
    [tree ?? "no commit", ...signatures.sort(), ...dependencySignatures, sourceList ?? "", options.podGeneration ?? ""].join("\n"),
  );

  return {
    repoRoot,
    gitHead,
    unavailable: reason !== undefined,
    reason,
    changed,
    newComponentFiles,
    removedComponentFiles,
    podsNeedingInstall: [...podsNeedingInstall].sort(),
    podSourceList: sourceList,
    podSourceError,
    fingerprint,
    needsBuild: reason !== undefined || changed.length > 0,
  };
}

export interface PodInstallOutcome {
  ok: boolean;
  message: string;
  logFile: string;
  durationMs: number;
  exitCode: number;
  timedOut: boolean;
  manifestIdentity?: string;
}

export async function runPodInstall(
  podfileDir: string,
  options: { timeoutMs: number; signal?: AbortSignal; logFile: string; onProgress?: (text: string) => void },
): Promise<PodInstallOutcome> {
  const started = Date.now();
  await prepareLogDirectory(dirname(options.logFile));
  const selectedPodfileDir = resolve(podfileDir);
  const args = ["install", "--no-repo-update", `--project-directory=${selectedPodfileDir}`];
  const rubyDirectory = dirname(fileURLToPath(new URL("./bin/xcodebug_podfile.rb", import.meta.url)));
  const partial = options.onProgress && { stdout: "", stderr: "" };
  const result = await runCommand("pod", args, {
    cwd: selectedPodfileDir,
    onChunk: partial && ((stream, chunk) => {
      const lines = (partial[stream] + chunk).split(/[\r\n]/);
      partial[stream] = lines.at(-1)!.slice(0, 512);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = stripVTControlCharacters(lines[i]).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
        if (line) {
          options.onProgress?.(`pod install · ${line}`);
          break;
        }
      }
    }),
    env: {
      XCODEBUG_PODFILE_DIRECTORY: selectedPodfileDir,
      RUBYLIB: [rubyDirectory, process.env.RUBYLIB].filter(Boolean).join(delimiter),
      RUBYOPT: [process.env.RUBYOPT, "-rxcodebug_podfile"].filter(Boolean).join(" "),
    },
    timeoutMs: options.timeoutMs,
    maxBytes: 12_000_000,
    signal: options.signal,
    workspaceLock: "hold",
  });
  let manifestIdentity: string | undefined;
  if (result.code === 0) {
    try {
      manifestIdentity = podManifestIdentity(await stat(join(selectedPodfileDir, "Pods", "Manifest.lock"), { bigint: true }));
    } catch {
      // The caller rejects an installation whose manifest cannot be verified.
    }
  }
  const durationMs = Date.now() - started;
  const dropped = result.truncated
    ? "[xcodebug] output exceeded the size cap; the beginning was dropped and this log keeps the tail.\n\n"
    : "";
  const output = `$ pod ${args.map(arg => JSON.stringify(arg)).join(" ")} (cwd ${selectedPodfileDir})\n\n${dropped}${result.stdout}\n${result.stderr}`;
  await writeFile(options.logFile, output, { mode: 0o600 });
  const ok = result.code === 0;
  return {
    ok,
    durationMs,
    logFile: options.logFile,
    exitCode: result.code,
    timedOut: result.timedOut,
    manifestIdentity,
    message: ok
      ? `pod install succeeded in ${(durationMs / 1000).toFixed(1)}s`
      : `pod install failed (exit ${result.code})\n${output.trim().split("\n").slice(-25).join("\n")}`,
  };
}

/** A short human summary of a change report for tool output. */
export function describeChanges(report: ChangeReport): string {
  if (report.unavailable) {
    return `change detection unavailable (${report.reason ?? "unknown"}); assuming a rebuild is needed`;
  }
  if (report.changed.length === 0) return "no uncommitted build-relevant changes";
  const lines = [`${report.changed.length} build-relevant change(s)`];
  for (const file of report.changed.slice(0, 15)) {
    lines.push(`  ${file.status} ${file.path}`);
  }
  if (report.changed.length > 15) lines.push(`  … and ${report.changed.length - 15} more`);
  if (report.podsNeedingInstall.length > 0) {
    lines.push(`component file list changed -> pod install required: ${report.podsNeedingInstall.join(", ")}`);
  }
  return lines.join("\n");
}
