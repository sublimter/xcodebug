import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { userInfo } from "node:os";
import type { BuildTarget } from "./xcode.ts";
import { asRecord, asString, MAX_COMMAND_TIMEOUT_MS, runCommand } from "./exec.ts";

export interface ProjectOptions {
  workspace?: string;
  project?: string;
  scheme?: string;
  configuration?: string;
  derivedDataPath?: string;
  xcodebuildArgs?: string[];
  extraArgs?: string[];
}

export type ResolvedTarget = BuildTarget & { source?: string };

export interface ProjectConfig extends ProjectOptions {
  bundleId?: string;
  device?: string;
  args?: string[];
  environment?: Record<string, string>;
}

const STRING_FIELDS = ["workspace", "project", "scheme", "configuration", "bundleId", "device", "derivedDataPath"];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateOptions(value: unknown, label: string): asserts value is ProjectConfig {
  if (!record(value)) throw new Error(`${label} must contain a JSON object.`);
  for (const key of STRING_FIELDS) {
    if (value[key] !== undefined && (typeof value[key] !== "string" || !(value[key] as string).trim())) {
      throw new Error(`${label}: ${key} must be a nonempty string.`);
    }
  }
  for (const key of ["args", "xcodebuildArgs", "extraArgs"]) {
    const item = value[key];
    if (item !== undefined && (!Array.isArray(item) || !item.every((arg) => typeof arg === "string"))) {
      throw new Error(`${label}: ${key} must be an array of strings.`);
    }
  }
  if (value.environment !== undefined && (!record(value.environment) ||
      !Object.values(value.environment).every((item) => typeof item === "string"))) {
    throw new Error(`${label}: environment must be an object of strings.`);
  }
}

export async function readConfigDetails(cwd: string, profile?: string): Promise<{ config: ProjectConfig; path?: string }> {
  for (const dir of await searchDirectories(cwd)) {
    const path = join(dir, ".xcodebug.json");
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (missing(error)) continue;
      throw new Error(`Cannot read ${path}: ${(error as Error).message}`);
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
    }
    validateOptions(value, path);
    const { profiles, ...defaults } = value as ProjectConfig & { profiles?: unknown };
    if (profiles !== undefined && !record(profiles)) throw new Error(`${path}: profiles must be an object.`);
    for (const [name, options] of Object.entries(profiles ?? {})) {
      const label = `${path}: profile ${JSON.stringify(name)}`;
      validateOptions(options, label);
      if (Object.hasOwn(options, "profiles")) throw new Error(`${label} cannot contain nested profiles.`);
      if (options.workspace && options.project) throw new Error(`${label}: workspace and project are mutually exclusive.`);
    }
    if (profile !== undefined && (!profiles || !Object.hasOwn(profiles, profile))) {
      throw new Error(`${path}: unknown profile ${JSON.stringify(profile)}.`);
    }
    const selected = (profile === undefined ? undefined : profiles?.[profile]) as ProjectConfig | undefined;
    const config: ProjectConfig = { ...defaults, ...selected };
    if (selected?.workspace) delete config.project;
    if (selected?.project) delete config.workspace;
    if (selected?.extraArgs !== undefined && selected.xcodebuildArgs === undefined) delete config.xcodebuildArgs;
    return {
      path,
      config: {
        ...config,
        ...(config.workspace ? { workspace: resolve(dir, config.workspace) } : {}),
        ...(config.project ? { project: resolve(dir, config.project) } : {}),
        ...(config.derivedDataPath ? { derivedDataPath: resolve(dir, config.derivedDataPath) } : {}),
      },
    };
  }
  if (profile !== undefined) throw new Error(`No .xcodebug.json found for profile ${JSON.stringify(profile)} in ${cwd}.`);
  return { config: {} };
}

export async function readConfig(cwd: string): Promise<ProjectConfig> {
  return (await readConfigDetails(cwd)).config;
}

export interface DetectedContainer {
  workspace?: string;
  project?: string;
  cocoaPods: boolean;
  ambiguous?: string[];
}

function missing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw new Error(`Cannot read ${dir}: ${(error as Error).message}`);
  }
}

async function searchDirectories(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    try {
      await lstat(join(dir, ".git"));
      return dirs;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (dirname(dir) === dir) return dirs;
  }
}

async function localContainer(dir: string): Promise<DetectedContainer | undefined> {
  if (/\.(?:xcodeproj|xcworkspace)(?:\/|$)/.test(dir)) return undefined;
  const files = await entries(dir);
  const cocoaPods = files.some((entry) => ["Podfile", "Podfile.lock"].includes(entry.name));
  const workspaces = files.filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcworkspace"));
  const projects = files.filter((entry) => entry.isDirectory() && entry.name.endsWith(".xcodeproj"));
  const candidates = workspaces.length > 0 ? workspaces : projects;
  if (candidates.length > 1) return { cocoaPods, ambiguous: candidates.map((entry) => join(dir, entry.name)).sort() };
  if (candidates.length === 0) return undefined;
  const path = join(dir, candidates[0].name);
  return workspaces.length > 0 ? { workspace: path, cocoaPods } : { project: path, cocoaPods };
}

const SCAN_DEPTH = 4;
const SCAN_DIRECTORIES = 500;
const SKIP = new Set(["pods", "carthage", "node_modules", "build", "deriveddata", "vendor", "dist"]);

async function containersBelow(root: string): Promise<DetectedContainer[]> {
  let visited = 0;
  const scan = async (dir: string, depth: number): Promise<DetectedContainer[]> => {
    if (++visited > SCAN_DIRECTORIES) {
      throw new Error(`Project scan exceeded ${SCAN_DIRECTORIES} directories in ${root}; pass workspace=... or project=... .`);
    }
    const found = await localContainer(dir);
    if (found) return [found];
    if (depth >= SCAN_DEPTH) return [];
    const children = (await entries(dir)).filter((entry) => entry.isDirectory() &&
      !entry.name.startsWith(".") && !SKIP.has(entry.name.toLowerCase()) &&
      !/\.(?:xcodeproj|xcworkspace)$/.test(entry.name));
    const results: DetectedContainer[][] = [];
    for (const entry of children) {
      const child = join(dir, entry.name);
      if ((await entries(child)).some((file) => file.name === ".git")) continue;
      results.push(await scan(child, depth + 1));
    }
    return results.flat();
  };
  return scan(root, 0);
}

export async function resolveProjectDirectory(cwd: string): Promise<string> {
  return (await searchDirectories(cwd)).at(-1)!;
}

export async function detectContainer(cwd: string): Promise<DetectedContainer> {
  const dirs = await searchDirectories(cwd);
  for (const dir of dirs) {
    const found = await localContainer(dir);
    if (found) return found;
  }
  const found = await containersBelow(dirs.at(-1)!);
  if (found.length === 1) return found[0];
  const ambiguous = found.flatMap((item) => item.ambiguous ?? [item.workspace ?? item.project!]).sort();
  return ambiguous.length > 0 ? { cocoaPods: false, ambiguous } : { cocoaPods: false };
}

function selectedContainer(value: ProjectOptions, cwd: string, source: string): ResolvedSelection | undefined {
  if (value.workspace && value.project) throw new Error(`${source}: workspace and project are mutually exclusive; provide only one.`);
  if (value.workspace) return { workspace: resolve(cwd, value.workspace), source: `${source} workspace` };
  if (value.project) return { project: resolve(cwd, value.project), source: `${source} project` };
  return undefined;
}

type ResolvedSelection = Pick<BuildTarget, "workspace" | "project"> & { source: string };

export async function selectContainer(cwd: string, config: ProjectConfig, params: ProjectOptions): Promise<ResolvedSelection> {
  validateOptions(params, "Parameters");
  validateOptions(config, ".xcodebug.json");
  const chosen = selectedContainer(params, cwd, "explicit") ?? selectedContainer(config, cwd, "config");
  if (chosen) return chosen;
  const found = await detectContainer(cwd);
  if (found.ambiguous?.length) {
    throw new Error(`Several Xcode containers found: ${found.ambiguous.join(", ")}. Pass workspace=... or project=... .`);
  }
  if (!found.workspace && !found.project) {
    for (const dir of await searchDirectories(cwd)) {
      if ((await entries(dir)).some((entry) => entry.name === "Package.swift")) {
        throw new Error(`${join(dir, "Package.swift")} requires a host iOS app. Pass its workspace or project.`);
      }
    }
    throw new Error(`No Xcode workspace or project found in ${cwd}.`);
  }
  return { workspace: found.workspace, project: found.project, source: "discovered container" };
}


const MAX_SCHEME_PROBES = 12;
const XCODE_QUERY_TIMEOUT = 120_000;

async function xcodeJSON(chosen: ResolvedSelection, args: string[], cwd: string, timeoutMs: number): Promise<unknown> {
  const flags = chosen.workspace ? ["-workspace", chosen.workspace] : ["-project", chosen.project!];
  const result = await runCommand("xcodebuild", [...flags, ...args, "-json"], { cwd, timeoutMs, workspaceLock: "hold" });
  if (result.code !== 0 || result.timedOut || result.truncated) {
    throw new Error(`xcodebuild ${args.join(" ")} ${result.timedOut ? `timed out after ${timeoutMs / 1000}s` : `exited ${result.code}`} ` +
      `${result.truncated ? "(output truncated) " : ""}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`xcodebuild ${args.join(" ")} returned unparseable JSON.`);
  }
}

async function listedSchemes(chosen: ResolvedSelection, cwd: string, extraArgs: string[], timeoutMs: number): Promise<string[]> {
  const value = await xcodeJSON(chosen, ["-list", ...extraArgs], cwd, timeoutMs);
  const container = record(value) ? value.workspace ?? value.project : undefined;
  const schemes = record(container) ? container.schemes : undefined;
  if (!Array.isArray(schemes) || !schemes.every((name) => typeof name === "string" && name.length > 0)) {
    throw new Error("xcodebuild -list returned no valid scheme list.");
  }
  return [...new Set(schemes)].sort();
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function readWorkspaceReferences(workspace: string, includePackages = false): Promise<{ references: Set<string>; error?: Error }> {
  const references = new Set<string>();
  const xml = await readOptionalFile(join(workspace, "contents.xcworkspacedata"));
  if (xml === undefined) return { references };
  const container = dirname(workspace);
  const groups: (string | undefined)[] = [container];
  let error: Error | undefined;
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  for (const match of xml.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?(?:Group|FileRef)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/g)) {
    const tag = match[0];
    if (tag.startsWith("<!")) continue;
    if (tag.startsWith("</")) {
      if (tag.startsWith("</Group")) {
        if (groups.length === 1) throw new Error(`Unbalanced workspace groups in ${workspace}.`);
        groups.pop();
      }
      continue;
    }
    const group = tag.startsWith("<Group");
    const attribute = /\blocation\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(tag);
    if (!attribute && !group) {
      error ??= new Error(`Missing workspace reference location in ${workspace}.`);
      continue;
    }
    const location = (attribute?.[1] ?? attribute?.[2] ?? "group:").replace(
      /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, entity: string) =>
        entity.startsWith("#") ? String.fromCodePoint(parseInt(entity.slice(entity[1] === "x" ? 2 : 1), entity[1] === "x" ? 16 : 10)) : entities[entity],
    );
    const project = location.replace(/\/+$/, "").endsWith(".xcodeproj");
    if (!group && !project && !includePackages) continue;
    const colon = location.indexOf(":");
    const kind = colon < 0 ? "group" : location.slice(0, colon);
    const path = colon < 0 ? location : location.slice(colon + 1);
    let base = kind === "group" ? groups.at(-1) : container;
    if (!["group", "container", "absolute"].includes(kind) || (kind === "absolute" && !isAbsolute(path))) {
      if (!group && !project) continue;
      error ??= new Error(`Unsupported workspace reference ${location} in ${workspace}.`);
      base = undefined;
    }
    const resolved = base === undefined ? undefined : resolve(base, path);
    if (group) {
      if (!/\/\s*>$/.test(tag)) groups.push(resolved);
    } else if (resolved !== undefined) {
      references.add(resolved);
    }
  }
  if (groups.length !== 1) throw new Error(`Unbalanced workspace groups in ${workspace}.`);
  return { references, error };
}

async function workspaceReferences(workspace: string, includePackages = false): Promise<string[]> {
  const { references, error } = await readWorkspaceReferences(workspace, includePackages);
  if (error) throw error;
  return [...references];
}

async function referencesPodsDirectory(references: Set<string>, directory: string): Promise<boolean> {
  let workspaceDirectory;
  for (const reference of references) {
    const parent = dirname(dirname(reference));
    if (reference !== join(parent, "Pods", "Pods.xcodeproj")) continue;
    // The generated project and its Pods directory may both be absent.
    const candidate = await stat(parent, { bigint: true }).catch(error => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!candidate?.isDirectory()) continue;
    workspaceDirectory ??= await stat(directory, { bigint: true });
    if (candidate.dev === workspaceDirectory.dev && candidate.ino === workspaceDirectory.ino) return true;
  }
  return false;
}

export async function missingPodsProject(workspace: string): Promise<string | undefined> {
  const directory = dirname(workspace);
  const project = join(directory, "Pods", "Pods.xcodeproj");
  const { references, error } = await readWorkspaceReferences(workspace);
  if (references.has(project) || await referencesPodsDirectory(references, directory)) {
    const path = join(project, "project.pbxproj");
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(cause => {
      if (missing(cause)) return undefined;
      throw cause;
    });
    if (!file) return project;
    try {
      if (!(await file.stat()).isFile()) throw new Error(`Not a regular file: ${path}`);
    } finally {
      await file.close();
    }
  }
  if (error) throw error;
}

async function localPackagePaths(project: string): Promise<string[]> {
  if (!project.endsWith(".xcodeproj")) {
    try {
      return (await stat(join(project, "Package.swift"))).isFile() ? [project] : [];
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  }
  const path = join(project, "project.pbxproj");
  const source = await readOptionalFile(path);
  if (!source?.includes("XCLocalSwiftPackageReference")) return [];
  const result = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], {
    timeoutMs: 30_000, maxBytes: 32_000_000,
  });
  if (result.code !== 0 || result.timedOut || result.truncated) {
    throw new Error(`Cannot read local Swift packages in ${path}.`);
  }
  const plist = asRecord(JSON.parse(result.stdout));
  const objects = asRecord(plist.objects);
  const ids = asRecord(objects[asString(plist.rootObject) ?? ""]).packageReferences;
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) throw new Error(`Invalid packageReferences in ${path}.`);
  const packages: string[] = [];
  for (const id of ids) {
    const reference = asRecord(objects[String(id)]);
    if (reference.isa !== "XCLocalSwiftPackageReference") continue;
    const relativePath = asString(reference.relativePath);
    if (!relativePath) throw new Error(`Missing relativePath for local Swift package ${id} in ${path}.`);
    packages.push(resolve(dirname(project), relativePath));
  }
  return packages;
}

export async function swiftPMInputs(container: string): Promise<{ packages: string[]; resolved: string | undefined }> {
  const isWorkspace = container.endsWith(".xcworkspace");
  const workspace = isWorkspace ? container : join(container, "project.xcworkspace");
  const references = isWorkspace ? await workspaceReferences(container, true) : [container];
  const [direct, resolved] = await Promise.all([
    Promise.all(references.map(localPackagePaths)),
    readOptionalFile(join(workspace, "xcshareddata", "swiftpm", "Package.resolved")),
  ]);
  const pending = direct.flat();
  const packages = new Set<string>();
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const path = await realpath(next);
    if (packages.has(path)) continue;
    packages.add(path);
    const result = await runCommand("/usr/bin/xcrun", ["swift", "package", "--package-path", path, "dump-package"], {
      cwd: path, timeoutMs: 30_000, maxBytes: 4_000_000,
    });
    if (result.code !== 0 || result.timedOut || result.truncated) {
      const detail = (result.stderr || result.stdout).trim().slice(0, 500);
      throw new Error(`Cannot read Swift package manifest at ${path}${detail ? `: ${detail}` : "."}`);
    }
    const dependencies = asRecord(JSON.parse(result.stdout)).dependencies;
    if (!Array.isArray(dependencies)) throw new Error(`Invalid Swift package manifest output at ${path}.`);
    for (const dependency of dependencies) {
      const local = asRecord(dependency).fileSystem;
      if (local === undefined) continue;
      const localPath = Array.isArray(local) && local.length === 1 ? asString(asRecord(local[0]).path) : undefined;
      if (!localPath || !isAbsolute(localPath)) throw new Error(`Invalid local Swift dependency in ${path}.`);
      pending.push(localPath);
    }
  }
  return { packages: [...packages], resolved };
}

async function schemeVisibility(container: string, username: string): Promise<Map<string, boolean> | undefined> {
  const path = join(container, "xcuserdata", `${username}.xcuserdatad`, "xcschemes", "xcschememanagement.plist");
  try {
    await lstat(path);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  const result = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { timeoutMs: 30_000 });
  if (result.code !== 0 || result.timedOut || result.truncated) {
    throw new Error(`Cannot read scheme management ${path}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(`Invalid scheme management JSON from ${path}.`);
  }
  if (!record(value) || (value.SchemeUserState !== undefined && !record(value.SchemeUserState))) {
    throw new Error(`Invalid SchemeUserState in ${path}.`);
  }
  if (value.SchemeUserState === undefined) return undefined;
  const visibility = new Map<string, boolean>();
  for (const [key, state] of Object.entries(value.SchemeUserState)) {
    if (!record(state) || (state.isShown !== undefined && typeof state.isShown !== "boolean")) {
      throw new Error(`Invalid scheme visibility for ${key} in ${path}.`);
    }
    const name = /^(.+)\.xcscheme(?:_\^#shared#\^_)?$/.exec(key)?.[1];
    if (name) visibility.set(name, visibility.get(name) === true || state.isShown !== false);
  }
  return visibility;
}

async function shownSchemes(chosen: ResolvedSelection, listed: string[]): Promise<{ shown: string[]; projectNames: Set<string> }> {
  const projects = chosen.project ? [chosen.project] : await workspaceReferences(chosen.workspace!);
  const projectNames = new Set<string>();
  const available = new Set(listed);
  const username = userInfo().username;
  const visibility = new Map<string, boolean>();
  let managed = false;
  for (const project of projects) {
    const state = await schemeVisibility(project, username);
    if (!state) continue;
    managed = true;
    const name = basename(project, ".xcodeproj");
    if (state.has(name)) {
      projectNames.add(name);
      if (!available.has(name) && state.get(name) && await readScheme(project, username, name) !== undefined) {
        available.add(name);
      }
    }
    for (const [name, shown] of state) visibility.set(name, visibility.get(name) === true || shown);
  }
  if (chosen.workspace) {
    const state = await schemeVisibility(chosen.workspace, username);
    if (state) {
      managed = true;
      for (const [name, shown] of state) visibility.set(name, shown);
    }
  }
  // Only absent management metadata permits Xcode's default-visible scheme list.
  if (!managed) for (const project of projects) projectNames.add(basename(project, ".xcodeproj"));
  const shown = managed ? [...available].filter((name) => visibility.get(name) === true) : listed;
  return { shown, projectNames };
}

function mainApp(settings: Record<string, unknown>): boolean {
  if (settings.PLATFORM_NAME && settings.PLATFORM_NAME !== "iphoneos") return false;
  if (settings.SUPPORTED_PLATFORMS && !String(settings.SUPPORTED_PLATFORMS).split(/\s+/).includes("iphoneos")) return false;
  if (/simulator|watch|appletv|macosx|maccatalyst|xros|driverkit/i.test(
    [settings.SDKROOT, settings.SDK_NAME, settings.EFFECTIVE_PLATFORM_NAME, settings.SDK_VARIANT].join(" "))
  ) return false;
  if ([settings.INFOPLIST_KEY_WKWatchKitApp, settings.INFOPLIST_KEY_WKApplication].some((value) => /^(YES|true|1)$/i.test(String(value)))) return false;
  if (settings.PRODUCT_TYPE && settings.PRODUCT_TYPE !== "com.apple.product-type.application") return false;
  if (settings.WRAPPER_EXTENSION && settings.WRAPPER_EXTENSION !== "app") return false;
  const wrapper = settings.WRAPPER_NAME ?? settings.FULL_PRODUCT_NAME;
  if (typeof wrapper === "string") return wrapper.endsWith(".app");
  return settings.PRODUCT_TYPE === "com.apple.product-type.application" || settings.WRAPPER_EXTENSION === "app";
}

/** A scheme named for a framework or test target may list an app it depends on. */
export function appBuildSettings(value: unknown, scheme: string, discovery = false): Record<string, unknown> | undefined {
  const rows = Array.isArray(value) ? value : [value];
  if (!rows.length || !rows.every((row) => record(row) && record(row.buildSettings))) {
    throw new Error(`No valid build settings for scheme ${scheme}.`);
  }
  const own = rows.filter((row) => row.target === scheme || row.buildSettings.TARGET_NAME === scheme);
  const ownApps = own.filter((row) => mainApp(row.buildSettings));
  const apps = discovery && own.length ? ownApps : ownApps.length ? ownApps : rows.filter((row) => mainApp(row.buildSettings));
  if (apps.length > 1) {
    const names = apps.map((row) => row.target ?? row.buildSettings.TARGET_NAME ?? row.buildSettings.WRAPPER_NAME);
    throw new Error(`Several installable iOS app targets in scheme ${scheme}: ${names.join(", ")}. Select a scheme for one app.`);
  }
  return apps[0]?.buildSettings;
}

async function readScheme(container: string, username: string, scheme: string): Promise<string | undefined> {
  if (basename(scheme) !== scheme) return undefined;
  const file = `${scheme}.xcscheme`;
  return await readOptionalFile(join(container, "xcuserdata", `${username}.xcuserdatad`, "xcschemes", file)) ??
    await readOptionalFile(join(container, "xcshareddata", "xcschemes", file));
}

function retainedReactNativePodfile(source: string, target: string): boolean {
  const normalize = (text: string) => text.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith("#")).join("\n");
  // Only the generated Podfile is redundant. A custom Podfile can supply other dependencies.
  return normalize(source) === normalize(`
    require Pod::Executable.execute_command('node', ['-p',
      'require.resolve(
        "react-native/scripts/react_native_pods.rb",
        {paths: [process.argv[1]]},
      )', __dir__]).strip
    platform :ios, min_ios_version_supported
    prepare_react_native_project!
    linkage = ENV['USE_FRAMEWORKS']
    if linkage != nil
      Pod::UI.puts "Configuring Pod with #{linkage}ally linked Frameworks".green
      use_frameworks! :linkage => linkage.to_sym
    end
    target '${target}' do
      config = use_native_modules!
      use_react_native!(
        :path => config[:reactNativePath],
        :app_path => "#{Pod::Config.instance.installation_root}/.."
      )
      post_install do |installer|
        react_native_post_install(
          installer,
          config[:reactNativePath],
          :mac_catalyst_enabled => false,
        )
      end
    end
  `);
}

// shortcut: auto-skip only for the standard single-app RN SwiftPM layout.
export async function reactNativeSwiftPMProject(container: string, podDirectory: string, scheme?: string,
  extraArgs?: readonly string[], signal?: AbortSignal): Promise<{ project: string; skipPodInstall: boolean } | undefined> {
  const usesPods = /\bPods(?:\b|_)|\bPODS_|libPods[-_]|\[CP(?:-User)?\]|CocoaPods/i;
  if (process.env.XCODE_XCCONFIG_FILE || extraArgs?.some(arg =>
    /^-(?:project|workspace|scheme|target|xcconfig)(?:=|$)/.test(arg) || usesPods.test(arg))) return;
  try {
    const isWorkspace = container.endsWith(".xcworkspace");
    const [project, ...otherProjects] = isWorkspace ? await workspaceReferences(container, true) : [container];
    if (!project?.endsWith(".xcodeproj") || otherProjects.length || dirname(await realpath(project)) !== podDirectory) return;
    const metadata = await readOptionalFile(join(project, ".spm-injected.json"));
    if (!metadata) return;
    const marker = asRecord(JSON.parse(metadata));
    const targetId = asString(marker.targetUuid);
    const targetName = asString(marker.target);
    if (!targetId || !targetName) return;
    const projectFile = join(project, "project.pbxproj");
    const source = await readOptionalFile(projectFile);
    if (!source || usesPods.test(source)) return;
    const embedded = join(project, "project.xcworkspace");
    if ((await workspaceReferences(embedded, true)).some(reference => reference !== project)) return;
    const result = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", projectFile], {
      timeoutMs: 30_000, maxBytes: 32_000_000, signal,
    });
    if (result.code !== 0 || result.timedOut || result.truncated) return;
    const plist = asRecord(JSON.parse(result.stdout));
    const rootId = asString(plist.rootObject);
    if (!rootId || rootId !== marker.rootUuid) return;
    const objects = asRecord(plist.objects);
    const root = asRecord(objects[rootId]);
    const target = asRecord(objects[targetId]);
    if (root.isa !== "PBXProject" || !Array.isArray(root.targets) || root.targets.length !== 1 || root.targets[0] !== targetId ||
        (root.projectReferences !== undefined && (!Array.isArray(root.projectReferences) || root.projectReferences.length)) ||
        target.isa !== "PBXNativeTarget" || target.name !== targetName || target.productType !== "com.apple.product-type.application" ||
        (target.dependencies !== undefined && (!Array.isArray(target.dependencies) || target.dependencies.length)) ||
        !Array.isArray(target.packageProductDependencies) || !target.packageProductDependencies.length) return;
    const configPath = "ReactNativeSPM/ReactNativeSPM.xcconfig";
    const configId = asString(asRecord(marker.xcconfig).fileRefUuid);
    const configFile = asRecord(objects[configId ?? ""]);
    const mainGroupId = asString(root.mainGroup);
    const mainGroup = asRecord(objects[mainGroupId ?? ""]);
    // Accept only references that resolve to the verified project-root configuration.
    if (!configId || configFile.isa !== "PBXFileReference" || configFile.path !== configPath ||
        (configFile.sourceTree !== "<group>" && configFile.sourceTree !== "SOURCE_ROOT") ||
        !mainGroupId || mainGroup.isa !== "PBXGroup" || mainGroup.sourceTree !== "<group>" || mainGroup.path || root.projectDirPath ||
        !Array.isArray(mainGroup.children) || !mainGroup.children.includes(configId)) return;
    const targetConfigs = asRecord(objects[asString(target.buildConfigurationList) ?? ""]).buildConfigurations;
    if (!Array.isArray(targetConfigs) || !targetConfigs.length || targetConfigs.some(id =>
      typeof id !== "string" || asRecord(objects[id]).baseConfigurationReference !== configId)) return;
    for (const [id, object] of Object.entries(objects)) {
      const config = asRecord(object);
      if (id !== mainGroupId && Array.isArray(config.children) && config.children.includes(configId)) return;
      if (config.isa === "XCBuildConfiguration" && (config.baseConfigurationReferenceAnchor !== undefined ||
          config.baseConfigurationReferenceRelativePath !== undefined || (config.baseConfigurationReference !== undefined &&
          config.baseConfigurationReference !== configId))) return;
    }
    const xcconfig = await readOptionalFile(join(dirname(project), configPath));
    if (!xcconfig || usesPods.test(xcconfig) || /^\s*#\s*include/m.test(xcconfig)) return;
    const username = userInfo().username;
    const schemeName = scheme ?? targetName;
    let verifiedScheme = false;
    for (const candidate of isWorkspace ? [container, project, embedded] : [project, embedded]) {
      if (!scheme) {
        for (const dir of [join(candidate, "xcshareddata", "xcschemes"), join(candidate, "xcuserdata", `${username}.xcuserdatad`, "xcschemes")]) {
          if ((await entries(dir)).some(entry => entry.name.endsWith(".xcscheme") && entry.name !== `${schemeName}.xcscheme`)) return;
        }
      }
      const xml = await readScheme(candidate, username, schemeName);
      if (xml === undefined) continue;
      const schemeXml = xml.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "");
      const build = /<BuildAction\b[^>]*>([\s\S]*?)<\/BuildAction>/.exec(schemeXml)?.[1];
      const references = /<BuildActionEntries\b[^>]*>([\s\S]*?)<\/BuildActionEntries>/.exec(build ?? "")?.[1]
        ?.match(/<BuildableReference\b[^>]*>/g);
      if (!references?.length || references.some(ref =>
        /\bBlueprintIdentifier\s*=\s*"([^"]+)"/.exec(ref)?.[1] !== targetId ||
        /\bReferencedContainer\s*=\s*"([^"]+)"/.exec(ref)?.[1] !== `container:${basename(project)}`)) return;
      verifiedScheme = true;
    }
    if (!verifiedScheme && schemeName !== targetName) return;
    const podfile = await readOptionalFile(join(podDirectory, "Podfile"));
    if (podfile === undefined) return;
    return { project, skipPodInstall: retainedReactNativePodfile(podfile, targetName) };
  } catch {
    // Unreadable or ambiguous migration metadata leaves the normal Podfile path in place.
    signal?.throwIfAborted();
  }
}

async function isHostedTestScheme(chosen: ResolvedSelection, scheme: string, app: Record<string, unknown>): Promise<boolean> {
  const username = userInfo().username;
  const project = chosen.project ?? asString(app.PROJECT_FILE_PATH);
  for (const container of [chosen.workspace, project]) {
    if (!container) continue;
    const xml = await readScheme(container, username, scheme);
    if (xml === undefined) continue;
    for (const reference of xml.matchAll(/<BuildableReference\b[^>]*>/g)) {
      const name = /\bBlueprintName\s*=\s*"([^"]+)"/.exec(reference[0])?.[1];
      if (name === scheme && /\bBuildableName\s*=\s*"[^"]+\.xctest"/.test(reference[0])) return true;
    }
  }
  return false;
}

async function resolveScheme(chosen: ResolvedSelection, cwd: string, configuration: string, extraArgs: string[], timeoutMs: number, derivedDataPath?: string): Promise<string> {
  const container = chosen.workspace ?? chosen.project!;
  const { shown, projectNames } = await shownSchemes(chosen, await listedSchemes(chosen, cwd, extraArgs, timeoutMs));
  const candidates: { scheme: string; app: Record<string, unknown> }[] = [];
  const flags = [...(derivedDataPath ? ["-derivedDataPath", derivedDataPath] : []), ...extraArgs];
  let probes = 0;
  let preferredError: Error | undefined;
  for (const schemes of [shown.filter((name) => projectNames.has(name)), shown.filter((name) => !projectNames.has(name))]) {
    if (probes + schemes.length > MAX_SCHEME_PROBES) {
      throw new Error(`Cannot automatically inspect ${shown.length} shown schemes (limit ${MAX_SCHEME_PROBES}): ${shown.join(", ")}. Pass scheme=... .`);
    }
    for (const scheme of schemes) {
      probes++;
      let settings: unknown;
      try {
        settings = await xcodeJSON(chosen, ["-scheme", scheme, "-configuration", configuration, ...flags,
          "-destination", "generic/platform=iOS", "-showBuildSettings"], cwd, timeoutMs);
      } catch (error) {
        if (projectNames.has(scheme)) {
          preferredError ??= new Error(`Could not verify preferred scheme ${scheme}: ${(error as Error).message}\nPass scheme=... to select explicitly.`);
        }
        continue;
      }
      const app = appBuildSettings(settings, scheme, true);
      if (app && (app.TARGET_NAME === scheme || !await isHostedTestScheme(chosen, scheme, app))) {
        candidates.push({ scheme, app });
      }
    }
    if (preferredError) throw preferredError;
    if (candidates.length === 1) return candidates[0].scheme;
    if (candidates.length > 1) {
      const named = candidates.find(({ scheme, app }) => scheme === app.TARGET_NAME);
      if (named && typeof named.app.PROJECT_FILE_PATH === "string" && candidates.every(({ app }) =>
        app.PROJECT_FILE_PATH === named.app.PROJECT_FILE_PATH && app.TARGET_NAME === named.scheme &&
        app.PRODUCT_BUNDLE_IDENTIFIER === named.app.PRODUCT_BUNDLE_IDENTIFIER && app.FULL_PRODUCT_NAME === named.app.FULL_PRODUCT_NAME)) {
        return named.scheme;
      }
      break;
    }
  }
  throw new Error(`${candidates.length ? "Several main app schemes" : "No main app scheme"} found in ${container}` +
    `${candidates.length ? `: ${candidates.map(({ scheme }) => scheme).join(", ")}` : ""}; pass scheme=... .`);
}

export function projectBuildArgs(config: ProjectConfig, params: ProjectOptions): string[] | undefined {
  const extraArgs = params.xcodebuildArgs ?? params.extraArgs ?? config.xcodebuildArgs ?? config.extraArgs;
  if (extraArgs?.some(arg => /^-derivedDataPath(?:=|$)/.test(arg))) {
    throw new Error("Use derivedDataPath instead of passing -derivedDataPath in xcodebuildArgs.");
  }
  return extraArgs;
}

export async function withContainer(cwd: string, config: ProjectConfig, params: ProjectOptions & { timeoutSeconds?: number },
  selected?: ResolvedSelection): Promise<ResolvedTarget> {
  validateOptions(params, "Parameters");
  validateOptions(config, ".xcodebug.json");
  if (params.timeoutSeconds !== undefined &&
      (typeof params.timeoutSeconds !== "number" || !Number.isFinite(params.timeoutSeconds) || params.timeoutSeconds <= 0 ||
        params.timeoutSeconds > MAX_COMMAND_TIMEOUT_MS / 1000)) {
    throw new Error(`Parameters timeoutSeconds must be a positive finite number no greater than ${MAX_COMMAND_TIMEOUT_MS / 1000}.`);
  }
  const timeoutMs = params.timeoutSeconds === undefined ? XCODE_QUERY_TIMEOUT : params.timeoutSeconds * 1000;
  const chosen = selected ?? await selectContainer(cwd, config, params);
  const configuration = params.configuration ?? config.configuration ?? "Debug";
  const dataPath = params.derivedDataPath ?? config.derivedDataPath;
  const derivedDataPath = dataPath ? resolve(cwd, dataPath) : undefined;
  const extraArgs = projectBuildArgs(config, params);
  const scheme = params.scheme ?? config.scheme ?? await resolveScheme(chosen, cwd, configuration, extraArgs ?? [], timeoutMs, derivedDataPath);
  return {
    ...chosen, scheme, configuration,
    derivedDataPath,
    extraArgs,
  };
}
