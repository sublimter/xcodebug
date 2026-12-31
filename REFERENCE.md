# xcodebug reference

For client setup and migration, see the [installation guide](README.md). For
examples of running a test and reading its logs, see the [practical guide](GUIDE.md).

## Project and device requirements

For source builds, xcodebug runs `xcodebuild` on macOS with a physical
`platform=iOS` destination. Select a `.xcworkspace` or `.xcodeproj` and a
scheme that resolves to one installable iOS application. The build must have
access to the project's dependencies, build scripts and signing credentials.
See [scheme examples](GUIDE.md#choose-the-ios-app-scheme) and
[automatic discovery](#one-shot-xcodebug-what-to-verify).

- **App product.** xcodebug looks for a standard `iphoneos` application
  (`com.apple.product-type.application`, `.app`). A scheme may also build
  frameworks, widgets or a watch companion. If several app products remain
  ambiguous, choose a more specific app scheme.
- **Other targets.** A library, test bundle, app extension or App Clip cannot
  serve as the main app for this workflow. Use the containing app or a demo
  app. A console capture follows the launched app's process. Widget and app
  extension processes have separate logs. Simulator, macOS, Mac Catalyst,
  watchOS, tvOS and visionOS products are excluded from iOS app selection.
- **Device.** Connect a trusted physical device by USB. The `iphoneos` SDK
  also covers iPad builds. For an iPad, the app must support the device and
  its OS version, and the signing profile must allow installation there.
- **Cross-platform projects.** Prepare the iOS project and framework tools
  before invoking xcodebug. If your engine exports an Xcode project, repeat
  the export after changing engine assets or code. `force=true` rebuilds the
  Xcode project as it exists on disk. See [cross-platform console logs](#cross-platform-console-logs)
  for device output and framework debugger output.
- **Prebuilt apps.** In an agent session, `launch appPath=/path/to/MyApp.app`
  installs and launches a signed device build without selecting a scheme.
  Pass the `.app` directory and omit `force=true` and `build=true`. The bundle
  ID comes from the explicit `bundleId`, then the project configuration, then
  the app's `Info.plist`. Pass the app's bundle ID explicitly when the configured
  value differs. `restart` rebuilds from source. `install appPath=...` installs
  the app without launching it.

## Standalone CLI

The CLI also provides
`xcodebug cleanup [--scope logs|products|cache] [--apply]`.
It previews private storage by default; see [storage cleanup](#storage-cleanup)
for eligibility, protections and report fields.

The standalone CLI uses the same automatic Pod installation checks as the
agent tool. For an [explicit override](#change-detection-and-pod-install), use
`build` or `launch` with `installPods=false` in your agent session.

The terminal command `xcodebug` builds and installs from the current iOS project
directory on macOS. It requires Bun on `PATH` and a physical device connected over
USB. Install with `npm install -g xcodebug@latest` or, from a source checkout,
`npm install -g .`. The command uses `.xcodebug.json` defaults and the same target
discovery as the agent's build action. It checks the inputs, reuses a verified
saved product or builds when needed, then installs on the selected device.

Each completed build saves its `.app` in a private directory before installation.
New sessions can reuse a matching saved App after checking the source, target,
device, toolchain and product. Subsequent builds can reuse Xcode intermediates.
Concurrent installs of the same bundle can still replace each other on the device.

| Option | Effect |
|---|---|
| `--device <name-or-id>` | Select the device by name, hardware UDID or CoreDevice ID. |
| `--scheme <name>` | Select the Xcode scheme. |
| `--workspace <path>` | Select an `.xcworkspace`, with a relative path based on the current directory. |
| `--project <path>` | Select an `.xcodeproj`. Supply one of `--workspace` and `--project`. |
| `--configuration <name>` | Override the configured build configuration, which defaults to Debug. |
| `--help`, `-h` | Print usage and exit. |

The CLI writes progress and elapsed time to stderr. During `pod install` it shows
why installation is needed and the latest non-empty text from stdout or stderr,
including partial lines. The progress display filters terminal escape and control
sequences. The saved pod-install log retains those sequences. During quiet periods
it repeats the current stage about every ten seconds. Build and install results
appear on stdout on success. The CLI exits after installation.

Open the installed app on the device when ready. Use the client's in-session xcodebug
entry point for app launch, capture and AI log analysis. The `action=...` examples
in this reference describe agent tool calls.

Ctrl-C sends SIGINT to cancel the active operation and clean up its subprocesses.
The CLI exits with `0` for a successful installation, cleanup or help request,
`1` for failure, `130` for SIGINT and `143` for SIGTERM. Interrupting
`cleanup --apply` leaves previously removed files deleted.

Build and pod-install logs use `0600` permissions under
`~/.xcodebug/cli/logs/xcodebug/`. `XCODEBUG_AGENT_DIR` overrides the base directory,
giving `<directory>/logs/xcodebug/`. Preparing a run restricts the final log
directory to `0700`. It must be owned by the current user and must be a directory
without a symbolic link. See [terminal examples](GUIDE.md#terminal-build-and-install).

## Storage cleanup

`/xcodebug cleanup` or `xcodebug action=cleanup` previews the current client's
private `<agentDir>/logs/xcodebug` root. Preview writes and deletes nothing,
including maintenance stamps and lock markers. Add `apply=true` to delete
eligible data. `scope=logs`, `scope=products`, or `scope=cache` limits either
operation; an omitted scope includes all three. The standalone spelling is
`xcodebug cleanup [--scope logs|products|cache] [--apply]`.

The root must be a private directory owned by the current user, not a symlink.
Cleanup never follows symlinks into another directory. It does not delete
project sources, project `Pods`, explicitly configured external DerivedData,
or apps installed on a device. Unknown content, foreign ownership markers and
uncertain owners are retained rather than guessed to be disposable.

| Category | Default eligibility |
|---|---|
| `logs` | Unreferenced build and pod-install logs older than 14 days. Other recognized capture logs, crash reports and completed diagnostic bundles older than 30 days. Settled run-history records are age/count-pruned with their eligible sidecars; preview and removal counters include them. Above 2 GiB of capture logs, older idle capture logs may be reclaimed after 24 hours toward that budget. Residual launch results also require a valid ownership marker, a definitely absent host owner, and an old directory and every known file. |
| `products` | Marked `.xcodebug-products-*` directories older than 24 hours, with a definitely absent host owner and no retained build reference. Fresh, active, foreign or unexpected-content products are not eligible. |
| `cache` | Idle target-specific `Products` and `DerivedData` payloads older than 30 days. Above 20 GiB of allocated cache data, eligible entries older than 72 hours are evicted oldest-first toward 16 GiB. Recent or active entries can prevent reaching that target. |

Saved build receipts and retained run history protect referenced `.app` products
and their build logs, even when the build could not establish a reusable product
signature. If a legacy relative path or a directory alias no longer resolves,
cleanup, history and export can identify a build log in the private root by the
matching suffix of its saved App directory. Keeping a build's evidence does not
make the App reusable.

For each build, xcodebug resolves parent-directory aliases in
`<agentDir>/logs/xcodebug` before waiting for another Pods operation or running
`pod install`. That operation uses the resolved log-directory path for pod-install
and build logs, App snapshots, associated launch captures and automatic maintenance.
Redirecting a parent alias does not move that operation to the new target. The
final log directory still cannot itself be a symbolic link.

Later `history` and `export` calls use the client's current `<agentDir>/logs/xcodebug`.
To read a run in the original location, restore the alias's original target or
configure the original agent directory (the directory containing `logs/xcodebug`).
Build recovery and export also use a resolved path while reading. Export fails if
its locked directory is replaced.

Active captures protect the base log and all rotations, even when no recent line
has arrived.
An unfinished command or pending crash collection retains the run's evidence
until it finishes or the host is confirmed gone or replaced. Interrupted runs
follow normal retention. Managed verification, installation and
build operations hold storage locks; cleanup retains a locked target, including
while an inheriting child is still running. Ownership markers survive a partial
removal so a later sweep can retry safely. Build receipts, invalidation tombstones
and persistent lock files are not age-pruned; deleting a tombstone could let old
history restore an invalidated build.

The structured result's `storage` contains `root`, `apply`, `busy`, and one
bucket each for `logs`, `products`, and `cache`. Every bucket contains:

| Field | Meaning |
|---|---|
| `bytes` | Allocated bytes inspected in this category. |
| `eligibleBytes` | Allocated bytes eligible at inspection. |
| `removedBytes` | Allocated bytes actually removed during this sweep; zero in preview. |
| `eligible`, `removed` | Eligible items and successfully removed items. |
| `protected`, `skipped` | Retained items and items that could not be safely inspected or removed. |

Byte accounting uses filesystem allocation blocks, not sparse-file logical
lengths, and avoids double-counting hard links within a measured payload.
Filesystem clones or shared extents may keep blocks alive after removal, so
`removedBytes` is not a guarantee of newly available disk space. Applying
revalidates candidates; a concurrent change can make its results differ from
preview. An overlapping sweep returns `busy=true` rather than waiting
indefinitely or applying another eviction budget.

Automatic maintenance runs in the background after successful work, not during
startup. Cache measurement and eviction do not hold the log root's read lock.
A persistent per-root completion stamp limits it to once a day across sessions.
Below 10 GiB of free disk space it may retry after one hour. An incomplete or
timed-out attempt has a separate one-hour retry gate; it is not recorded as a
successful sweep. Busy work and explicit cancellation do not postpone a retry.
Manual cleanup does not require waiting for either automatic gate.

## Host availability

Availability is checked on the xcodebug execution host, not the client. Shared
configurations may remain installed on Linux/Windows; a Windows/Linux client can
use a server running on a Mac. Native interactive sessions warn once per loaded
extension. MCP exposes the notice in the tool description, never as a stdout banner.

| Action | Non-macOS behavior |
|---|---|
| `devices`, `changes`, `build`, `buildStatus`, `install`, `launch`, `syslog`, `terminate`, `restart` | `unsupported_platform` before the execution queue, project/cwd checks or Xcode/device commands. `changes` currently resolves a device/target too. |
| `doctor` | Reports platform and shell capabilities without Xcode probes; project cwd is not required when omitted. Missing optional metadata, such as the log directory, is reported without losing the rest of the diagnosis. |
| `feedback`, `history`, `status`, `stop`, `cleanup` | Remain available with their usual dependencies and session constraints. Feedback still needs authenticated `gh`; stop still cancels work; cleanup only inspects or removes eligible private local storage. |
| `logs`, `wait` | Still require a valid capture; no platform restriction is added to local capture queries. |
| `await` or `command=` | Requires executable `/bin/sh`. Windows returns `unsupported_shell`; Linux/POSIX hosts are not blanket-disabled. |

Availability failures return `isError=true` and a machine-readable code in `details`;
MCP also exposes the error metadata in `structuredContent`. Rejections do not wait
behind running work or cancel it. Use a Mac execution host for Xcode/device actions.
An explicit `stop command=...` finishes cancellation and cleanup before reporting
an unsupported shell; its unusable command does not require project cwd lookup.


## MCP runtime and cancellation

The `xcodebug` tool accepts structured parameters. The Claude Mod uses
`xcodebug_command` for slash-command text; that adapter shares the same parser,
validation, execution queue and captures. Its `args` is the text after the command
name (empty means launch); the Mod supplies the invoking session's directory as `cwd`.
An explicit `cwd` in the text or JSON object overrides that default.
`xcodebug_ui` remains the read-only live display tool. No separate service is needed.

Requests cancelled in the queue or during preparation return `isError=true`
with `action`, `cancelled=true`, `retryable=false` and `text` in `structuredContent`.
On SIGINT, SIGTERM or detected stdout loss, the server stops accepting work,
cancels admitted requests and starts cleanup. On stdin EOF alone, it finishes
admitted requests and sends their replies before cleanup. The server detects
a lost reader when stdout closes or a write fails.

Bare `stop` cancels running and queued xcodebug actions in this session/server,
then stops its captures. It can interrupt a build, pod install, command, or
wait before any capture starts. MCP handles it outside the action queue.
`stop captureId=...` stops only that capture and its companion. `stop device=...`
stops captures on the selected device. Both leave unrelated requests in the
queue. `keepApp=true` leaves the app running.

The pi terminal accepts input while a slash command runs. `/xcodebug stop`
requests cancellation immediately and waits for cleanup. A `command=` appended
to `stop` can itself be cancelled by another `/xcodebug stop`. Switching sessions
or reloading the extension cancels outstanding work without posting its result
into the new session. Tool calls and non-interactive modes still await completion.

Native stop waits up to five seconds for cleanup; native session shutdown has
a three-second cleanup deadline. MCP also bounds its wait for preceding
requests. An error with `cleanupPending=true` means resources are still
settling. Native pending cleanup keeps the stopping status visible without an
App log widget, and later ordinary work waits behind those resources.
A stopped request's appended command does not start after incomplete cleanup.
Do not automatically restart stopped work. An interrupted pod install can
leave generated files incomplete; rerun it before building.

To run `npm test` from a checkout, use Node.js 22.18 or later and put Bun on
`PATH` for the stdio integration tests.

## Install the manual entry point

Use the recommended Marketplace plugin for [Claude Code](README.md#claude-code-marketplace-installation)
or [Codex](README.md#codex-marketplace-installation). Each bundles the
[xcodebug skill](mcp/skills/xcodebug/SKILL.md) and its own MCP server. Skip the
manual steps only for the client where you installed the xcodebug plugin.

For a manual installation, first register the server for
[Claude Code or Codex](README.md#local-development-or-manual-mcp).
The optional skill link provides `/xcodebug` in Claude Code or `xcodebug` in the
Codex `$` picker. It uses the existing connection and does not start a server.

Set `XCODEBUG_DIR` to the absolute path of your checkout or to
`"$(npm root -g)/xcodebug"`. Set `dest` for the client you are setting up:

- Claude Code: `dest="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/xcodebug"`
- Codex: `dest="$HOME/.agents/skills/xcodebug"`

Run this in the same shell:

```bash
(
  : "${XCODEBUG_DIR:?Set XCODEBUG_DIR to the package or checkout root}"
  : "${dest:?Set dest for the selected client}"
  source="$XCODEBUG_DIR/mcp/skills/xcodebug"
  test -f "$source/SKILL.md" || { printf 'Skill not found: %s\n' "$source/SKILL.md" >&2; exit 1; }
  if test -L "$dest" && test "$dest" -ef "$source"; then
    exit 0
  fi
  if test -e "$dest" || test -L "$dest"; then
    printf 'Existing skill path: %s; inspect it before installing.\n' "$dest" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dest")" && ln -s "$source" "$dest"
)
```

If an old link points to `skills/xcodebug`, inspect it and move it aside before
rerunning the recipe. An npm upgrade does not move the link. If the package
lacks `mcp/skills/xcodebug/SKILL.md`, use a checkout that contains it. Keep the
linked source in place and open a new client session.

For the optional **standalone Claude Code Mod**, link `$XCODEBUG_DIR/claude`
at `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/xcodebug-live` only if that path
is free. This is a separate directory from the skill link above. The Mod uses
the manual `xcodebug` server and provides the [live band](README.md#claude-code-live-display).
Restart Claude Code and check `/plugin` for `xcodebug-live@skills-dir`. If the
Marketplace plugin is already active in Claude Code, use its bundled Mod instead.

## Use

Start the client in the project directory or a source subdirectory. Enter
actions in the client's chat input, not in the shell. Use the entry point in
the [installation overview](README.md#overview) and see [project discovery](#one-shot-xcodebug-what-to-verify)
for how xcodebug chooses a workspace and scheme.

A bare skill invocation calls `{"action":"launch"}`: it builds as needed, installs,
launches and starts capturing using the server's project/device defaults. Use
`status` to inspect captures without launching. An explicit action maps directly
to MCP arguments: `logs grep="Weather Sync" limit=100`
becomes `{"action":"logs","grep":"Weather Sync","limit":100}`. The skill keeps
quoted strings, numeric and boolean parameters, and JSON arrays/objects in their
tool-schema types. Add `captureId=...` to read or stop a specific capture.
Native registered slash-command text uses `action key=value ...` syntax. The
Claude Mod also accepts JSON parameter objects, including nullable MCP options.
In pi/omp, JSON parameter objects belong to structured tool calls, not stringified
native command text.

In an interactive Claude terminal, the Mod serves explicit commands directly
and keeps progress visible through background handoff. For a call that finishes
in the foreground, the Mod shows the result and requests analysis on success,
except for `stop` and `terminate`. Errors also appear without a model turn.
Claude delivers background task results. Model-driven requests and headless
sessions still use the skill below.

The skill is a model instruction, not a direct RPC command: the model makes the
tool call and the client's permission rules still apply. It should execute the
requested action and report its result, rather than just explain how to do it.

Only pass options applicable to the requested action; do not populate unrelated
optional fields with default-looking values. Argument rejection is marked
`xcodebug <version>: invalid arguments (no action started):`. The skill may correct
arguments it introduced and retry the same tool/action once after that rejection.
It must not change user-supplied arguments or repeat an operation that started.

MCP optional parameters accept `null` as an explicit unset value for strict tool
clients. The adapter removes only known optional nulls before dispatch; it does not
erase `0`, `false`, empty strings, unknown fields or an invalid required `action`.
Native parameters remain non-nullable. On MCP, `stop captureId=null` is a **bare
stop**, equivalent to omitting the selector; use a real capture ID for scoped cleanup.

Natural-language goals can also select the skill:

```text
Build and launch on my device, then show me the console.
```

| Task | Tool arguments |
|---|---|
| Launch and start capturing | `action=launch device=<udid>` |
| Read lines after a cursor | `action=logs captureId=<id> since=<cursor>` |
| Replay retained matches | `action=logs captureId=<id> since=0 grep=Weather` |
| Wait for a line after a cursor | `action=wait captureId=<id> since=<cursor> match="sync complete"` |
| Inspect captures, line counts and log paths | `action=status` |
| Stop one capture and its companion | `action=stop captureId=<id>` |
| Cancel running and queued actions and stop all captures | `action=stop` |
`action=changes` reports whether a rebuild or Pod installation is pending without running either. `action=cleanup` previews storage candidates without changing files; add `scope=logs|products|cache` to limit the report and `apply=true` only when deletion is explicitly intended.

If a Marketplace skill is missing, check that the plugin is enabled and open a
new session. For manual setup, check the skill link and MCP registration
separately. A `Called xcodebug.xcodebug` line records a tool call; it is not a
command to type.

Live captures and the last launch belong to one server process. Stay in the same
client session for `wait`, `restart`, and `stop`. To read an earlier run from
the same log directory, find its ID with `history`, then pass it to
`logs captureId=<id>`.

## Structured action results

Results include `action` and `retryable`. Once execution starts, `phase`
identifies the current stage. `requestedTarget` contains the explicit selectors.
`target` records the device, Xcode target, product or capture identified by the
action. In pi, a failed USB check can still identify the matched phone. A failure
during `launch` can report `device`, `project`, `changes`, `podInstall`, `build`,
`install`, `launch`, or `capture`. Subprocess exits and available log paths are
reported as `exitCode` and `logFile`. A recorded timeout is marked retryable.
An interrupted build or app installation reports `cancelled=true` and
`retryable=false`. The build log remains available for inspection.
These fields are available to native commands and in MCP `structuredContent`.
MCP also includes the rendered response in `structuredContent.text` so clients
that prefer structured results still receive diagnostics and log lines.
Appended commands also expose their run `verdict` and command summary in these results.

`devices` adds `diagnostics` with counts for physical devices, simulators,
USB/network transports, connected devices, and physical targets ready over USB.
Simulators remain visible for diagnosis and are never selected for execution.
`status` keeps the full `captures` list and adds `summary` counts for running,
ended, console, and syslog captures plus the active capture ID.
`status.summary.activeCaptures` maps each active device's CoreDevice identifier
to its capture. `logs`, `wait` and `await` require `captureId` or a unique `device`
when multiple devices are active. `stop device=<id>` stops that device's
registered and starting captures. Bare `stop` stops every capture and cancels
outstanding operations.

Use `logs format=jsonl` to receive one JSON object per captured line with
`index`, host `at` (epoch milliseconds), `text`, and `stream` when known. An
empty result has no rows. `cursor`, `shown`, `missing`, and `truncated` are
returned in the result metadata. `grep`, `context`, `limit`, and `since` work
with either output format.
Filtered replies also report `matchesShown` and `matchesOmitted`. Matching rows
take priority over context; omitted matches and context have separate notices.
`logFiles` lists the relevant retained files in order. `logFile` is the stable
capture base path. A clipped line can reside in a rotated file.

Live and saved reads return `coverageUnknown` and `coverageGaps`, including empty
filtered replies and JSONL metadata. Saved reads also return `historical` and
`indexOrigin`. Indexed runs preserve capture indices and report unavailable indexed lines in
`missing`. `coverageGaps` describes observed bridge interruptions, where device
output could be missed without ever receiving a line index. A reconnect gap
remains open until the bridge reports a successful connection or, for a console
capture, the app instance is verified again. An older index without interruption
metadata has unknown continuity. A syslog capture also has unknown coverage until
its first connection is confirmed; a live bridge process alone cannot prove absence.
`since` is exclusive: a query starting at the recovery cursor does not include
the preceding gap.
Older runs without an index use retained-file numbering (`indexOrigin=retained`)
and require `since=0`. An indexed capture without a recorded end can recover complete
tail rows from the last trusted segment through a fixed file-size snapshot. Its
returned cursor can exceed the last saved cursor and continuity remains unknown.
A finished capture keeps its final cursor even if the host exits while a command
or crash report is still pending.
Disk logs carry timestamps and text, so `stream`
may be absent. Check `missing`, `coverageUnknown`, and `truncated` before
interpreting an empty or partial reply.

Use `export captureId=<id>` to create a private local `.tar.gz` from the
recorded run and its companion channel. The default contains a manifest with run states, timings,
and verdicts. `includeLogs=true` adds available raw capture, build, and crash
files subject to the 160 MiB cap. A live capture owned by this server pins its
retained file handles before waiting for queued writes, so rotation during the
wait cannot replace the evidence selected by the snapshot. The manifest still
reports any unavailable or incomplete ranges. Capture continues while the files
are copied and compressed. Each indexed channel's manifest entry lists the
copied files, their actual line ranges and byte offsets, and missing ranges
through the cursor. A live snapshot has `coverageUnknown=true` even when
`missingRanges` is empty. Use each channel's range and gap metadata when
interpreting the bundle. Export waits up to two seconds for queued capture writes.
If writes remain pending or a source cannot be read, the manifest reports the
omission and the bundle retains other readable evidence.
Raw files can contain sensitive data.
The bundle stays on the execution host and is never attached to feedback.
Completed bundles follow the 30-day log retention policy.

## MCP logs and display

The Claude live band and optional Codex footer refresh from capture snapshots.
The model retrieves log evidence with `logs` or `wait`. MCP accepts `push=off`
only. See [Reading logs from a cursor](#reading-logs-from-a-cursor) for what a
limited read may omit.

MCP logs default to `~/.xcodebug/logs/xcodebug/`. To change the base directory,
set `XCODEBUG_AGENT_DIR`. The tool reports the exact log path.

The Codex Marketplace server (`XCODEBUG_REQUIRE_PROJECT_CWD=1`) rejects an
empty or relative `XCODEBUG_AGENT_DIR` at startup. Remove the variable to use
the default or specify a persistent absolute directory outside the plugin cache.
If you previously used a relative path, back up its contents before updating
or uninstalling the plugin. Changing the setting does not move old logs.

MCP clients can list and read `xcodebug://capabilities` using `resources/list`
and `resources/read`. It reports the execution host's platform, architecture,
xcodebug and Xcode versions, shell support, and device counts. The probe works
without project `cwd` and while a tool request is running.
## Xcode's own MCP

Xcode 27.1 ships an MCP server of its own (`xcrun mcpbridge`) with 54 tools:
workspace and project editing, build/run/stop, tests, previews, the debugger,
build settings, String Catalogs, crash and performance reports, and device
interaction (tap, swipe, screenshot, UI hierarchy). One of those tools does the
same job as this extension, so pick deliberately rather than registering both by
habit:

```bash
claude mcp add --transport stdio xcode -- xcrun mcpbridge
codex  mcp add xcode -- xcrun mcpbridge
```

Xcode asks for permission the first time an agent opens a project;
`xcrun mcp-server status` reports what has been granted.

`GetConsoleOutput` is the one that overlaps, and it is not a substitute:

| | Xcode `GetConsoleOutput` | xcodebug |
|---|---|---|
| source | the launch session `RunProject` created | any capture this extension started |
| positioning | `tailLimit` only - the last N lines | a cursor per capture; `since` resumes exactly |
| already-running app | only apps Xcode launched | `syslog` attaches without a relaunch |

So: **Xcode for anything that drives the IDE or the screen, xcodebug for the log
stream.** `GetConsoleOutput` answers "what did the last 500 lines say"; this
extension answers "what arrived since cursor 1694" - including from an app that
nobody launched from Xcode.

`RunProject` and `DeviceInteractionInstallAndRun` also build, install and launch.
They target whatever run destination Xcode has selected; `launch` takes a udid
directly.

## Imports

The only engine import is a type import, erased at compile time:

```typescript
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
```

That is the official specifier; loaders also alias `@code-yeongyu/senpi` and the
`@mariozechner/*` names to the same module. `typebox` is the other dependency,
for tool parameter schemas. Everything else is `node:` built-ins.

The extension is written against the **published** types, and that is enforced:
it typechecks against `@earendil-works/pi-coding-agent@1.4.0`, whose
`ExtensionContext` carries only `cwd` and `sessionManager` and whose
`ExtensionAPI` has no `cwd`. Hosts that add more - `ctx.agentDir`, `pi.cwd`,
`argumentHint` on a command - are supported without depending on them:

```typescript
if ("agentDir" in ctx) { /* host supplies it */ }
```

The project root comes from `ctx.cwd`, then `pi.cwd`, then the process working
directory. For logs, xcodebug uses `ctx.agentDir` when available. From a session
path of `<agentDir>/sessions/<encoded-cwd>` it uses `<agentDir>`. For a custom
session directory whose parent is not named `sessions`, it uses that parent.
If the host supplies neither path, xcodebug checks `*_CODING_AGENT_DIR` and
reports an error if it cannot locate the agent directory.

## Configure (optional)

Optional `.xcodebug.json`: the nearest file from the invocation directory up to
the Git worktree root wins. Outside Git, only the invocation directory is checked.

```json
{
  "workspace": "MyApp.xcworkspace",
  "scheme": "MyApp",
  "configuration": "Debug",
  "bundleId": "com.example.myapp",
  "device": "My-iPhone",
  "derivedDataPath": "build/DerivedData",
  "xcodebuildArgs": [],
  "args": [],
  "environment": {}
}
```

`device` may be a name, UDID or CoreDevice UUID. With one physical device ready
over USB it can be omitted. An idle or uncertain connection is probed before
selection. A successful command that only returns cached pairing information
does not make an unavailable device selectable. A newer Wi-Fi or unavailable
record rejects an earlier USB probe. If no target is ready, automatic selection
checks other candidates after an unsuccessful probe. Multiple devices confirmed
ready by the combined results require a selector. An explicit selection never
switches to another phone. When a USB details probe reports a different hardware
UDID, a refreshed UUID-only record is insufficient to select the target. A ready
USB record with the originally selected hardware UDID can still confirm the phone.
After a successful probe, its UDID is retained if the refreshed list omits that
field. Capture-based termination and subsequent `restart` calls can then follow
the same phone across CoreDevice ID changes.

Configured workspace, project and derived-data paths are relative to this file;
explicit paths and relative `xcodebuildArgs` are resolved by the invocation
directory and Xcode respectively. Arguments are ordered argv elements, not a
shell string. Explicit options take precedence over configuration.
Builds use a target-specific DerivedData subdirectory under `derivedDataPath`.
Set this option directly. `xcodebuildArgs` cannot contain `-derivedDataPath`.
Build preflight checks that every reported target's effective `OBJROOT` matches
the isolated intermediates path, including when an xcconfig supplies settings.
If omitted, xcodebug stores DerivedData in its private, target-specific build
cache. Successful work can schedule background maintenance without delaying
startup. Idle caches expire after 30 days; allocated data above 20 GiB is evicted
oldest-first toward 16 GiB, with at least 72 hours of pressure protection.
Active caches and explicitly configured external DerivedData directories are
excluded. See [storage cleanup](#storage-cleanup) for the per-root automatic gate,
retained products and byte accounting.

Define named overrides under `profiles`, for example
`"profiles": {"qa": {"scheme": "MyAppQA", "configuration": "Release"}}`.
Select one with `/xcodebug launch profile=qa`. Explicit arguments override the
profile, which overrides the top-level defaults. A profile can replace a
configured project with a workspace or vice versa. Arrays and `environment`
replace the corresponding top-level values. Profile paths are relative to
the file that defines them. Use `launch` to select a different profile.

`buildStatus` checks the saved build for the same target and device as `build`.
It reports `missing` when no valid build record exists, `stale` when the saved
App needs a rebuild, and `reusable` when the checks pass. It includes the
fingerprint, product path and build log when available. The preview does not
build or install the App.

Invalid JSON or invalid field types are errors, not absent config. `doctor`
reports the selected path or error. `devices`, `logs`, `wait`, `history`,
`status`, `stop`, `await` and `feedback` do not read the config and still work.
`doctor` also reports the loaded package version, source path and source digest
(and Git revision when available). If the installed source changes, replies
tell you to restart the client even when the package version did not change.

## Xcode stage timeouts

| Stage | Default budget |
|---|---|
| Automatic scheme list and iOS app probing | 120 seconds per Xcode query |
| CocoaPods installation | 900 seconds |
| Build | One-hour reminder, no default deadline |

`xcodebuild` continues after the reminder. Pass `timeoutSeconds` to set a hard
per-stage deadline, or use bare `stop` to cancel an in-progress build.
An explicit build deadline of one hour or less suppresses the reminder.
The maximum is `2147483.647` seconds, matching Node's timer limit.
Pod install runs before compilation with a separate clock. Other stages, including
post-build product lookup and automatic app installation, have independent limits.
MCP client timeouts and promotion of long calls to background tasks are separate
from these backend deadlines. A background launch is pending until its original
task returns a capture ID; it is not evidence that log capture has started.
For the Codex Marketplace client limit, see [long builds in Codex](README.md#long-builds-in-codex).

A build-timeout reply reports the effective budget and elapsed build time; its log
header also records the build budget. Build logs store stdout followed by stderr,
not one chronologically merged stream. A warning timestamp at the end of that file
does not necessarily mark the build's last activity.

## Feedback

`feedback` submits a **public GitHub issue** to `sublimter/xcodebug`, not the
current app's repository. It works without an Xcode project or connected device.
Install GitHub CLI (`gh`) and authenticate with `gh auth login --hostname github.com`.

```text
/xcodebug feedback Log read timed out
/xcodebug feedback title="Log read timed out" body="Steps and actual error"
```
In short-description mode, configuration fragments such as `scheme=MyApp`, unknown
`key=value` text and flags are kept in the issue title, not interpreted as options.
Actual `title`, `body` or `timeoutSeconds` options select parameter mode. It requires
an explicit title (`title=` or `--title`) and rejects free-text descriptions. These names
inside other flag values, such as `--grep title=missing`, do not select parameter mode.
Use `feedback title="..." body="..." timeoutSeconds=5` instead of combining a short
description with body or timeout options; mixed forms are rejected, not silently rewritten.
Quote the whole description to send these fragments as text, e.g. `feedback 'body="literal"'`.
The first declared action, including a quoted action word or one after leading options,
cannot be overwritten by a conflicting `action=` or `--action` parameter.

For MCP, pass `{"action":"feedback","title":"Log read timed out","body":"Steps and actual error"}`.
`title` must be nonempty; `body` is optional and preserves Markdown and line breaks.
Only this supplied text is submitted. No logs, local files, configuration or
credentials are attached automatically. Review feedback for secrets before sending.

The result includes the created issue URL. The default request timeout is 60 seconds;
`timeoutSeconds` overrides it. Feedback follows the ordinary operation queue and
cancellation rules, but never starts or stops a device capture and rejects `command=`.
No submission is retried automatically. A timeout or cancellation may happen after
GitHub created the issue: inspect the issue URL or repository before submitting again.


## Change detection and pod install

For a source build, `build` and `launch` inspect the working tree with
`git status --porcelain=v1 -z -uall`, preserving Unicode and literal path separators in Git's output:

1. **Changed build inputs** trigger a rebuild. xcodebug compares the current
   working tree with the inputs of the last verified build. Uncommitted edits
   already included in that build can be reused. New build inputs count too,
   including an untracked image or JSON file. Notes, logs, crash reports and
   patches (`.md`, `.log`, `.ips`, `.patch`, `.diff`) are excluded from the
   working-tree scan.
2. **An added, removed or renamed local pod source file** forces `pod install
   --no-repo-update`. xcodebug compares Git-visible source paths matched by
   top-level podspecs' literal `source_files` globs, including multiline arrays
   and a path on the line after `=`.
   Changes to those rules also trigger installation. Staging or committing paths
   that Pods already includes leaves the applied source list unchanged.
3. **An out-of-sync lockfile or missing installation record** also triggers
   installation. Even matching lockfiles cannot establish which local source
   paths were included in the generated Pods project. On the first automatic
   build of a Git workspace, xcodebug installs once to establish that record.
   It shares the record across clients under `~/.xcodebug/pods/`.

`pod install` pins `--project-directory` to the locked directory and checks the
selected filename inside CocoaPods. If the required `Podfile` disappears, the
install stops before CocoaPods can evaluate a sibling `Podfile.rb` as the entry
point. A present `Podfile` can still load its helper normally. If it disappears
during a preview, `changes` and `buildStatus` report the invalidated build.
xcodebug processes working with that directory share a system file lock through
Pods preparation, Xcode queries and compilation. An active CocoaPods or Xcode
command keeps the lock if the xcodebug host exits. Automatic builds verify the
source list and update Pods before probing for a scheme. In a Git workspace,
failure to verify the source list stops the build. xcodebug records the install
only if the manifest it observed at command completion still matches the path
after inspecting the generated project. A replacement during verification
requires a new install. An
install changes the reuse fingerprint for all schemes using those Pods.
After scanning dependencies, xcodebug checks the default `Pods/Pods.xcodeproj`
referenced by the workspace even when the lockfiles match. References through
directory aliases identify the same project. A confirmed missing project
triggers installation even if a separate reference cannot be resolved.
If workspace inspection fails, Xcode can still build
an explicitly selected scheme, but xcodebug will not cache that build. Before
reusing a cached app, xcodebug rechecks Pods after traversing the app bundle.
If Pods change during scheme discovery or this final check, rerun the build to
prepare the workspace again. During upgrades, the directory lock coordinates with
older clients while their host is alive. Finish active runs and restart old
clients before relying on crash recovery across clients.

4. **No change** since the last verified build of the same scheme, configuration,
   build arguments and device reuses the saved App, including in a new session.
   Each reuse checks the latest record in the shared log directory, the version
   reported by `xcodebuild -version`, and the `DEVELOPER_DIR` and `TOOLCHAINS`
   settings. Starting a rebuild invalidates the previous record. If it fails,
   sessions using that directory must build again before they can reuse the App.
   Launch still installs and starts the App. Pass `force=true` to rebuild.
   Reuse requires all of the following.
   - the same committed code and the same uncommitted changes. A commit, pull or
     checkout rebuilds even though `git status` is clean again; `git add` alone
     does not;
   - the same files in every pod the workspace installs from a path outside the
     repository (`:path` in `Podfile.lock`), which `git status` cannot see;
   - the same `Package.resolved` in the selected Xcode workspace (including a
     project's embedded workspace) and the same files in its local Swift
     packages, including transitive path dependencies. xcodebug evaluates local
     manifests with SwiftPM and tracks linked resources and sources, even when
     they live outside Git. Xcode resolves remote packages during the build.
     If local manifests or inputs cannot be read, the build is not reused;
   - the same readable `-xcconfig` and `XCODE_XCCONFIG_FILE` inputs in the same
     roles and order, with the same literal includes, including files outside
     Git. Unresolved includes disable reuse;
   - the same Pods installation and saved `.app` contents.

   A build during which the tree changed is not reused, and its reply says so.

Inspect the decision without building:
Use the same target and device options as the intended build. If the target
cannot be resolved, the report cannot identify a reusable build. If pod install
is needed, the preview assumes a rebuild until the updated tree is available.

```text
xcodebug action=changes
```

```text
2 build-relevant change(s)
   M Packages/FeatureX/Classes/Weather/AddCityController.swift
fingerprint: 963e92a4
last build for this target: (none)
rebuild needed: yes
pod install needed: no
```

Set `installPods=false` to skip automatic installation for that call. Pass the
option again on `restart`. Builds using it still coordinate with other
xcodebug processes using the same Pods.

SwiftPM and CocoaPods can supply different dependencies within one Xcode
build. For example, Flutter can use SwiftPM for supported plugins and fall
back to CocoaPods for others. Keep automatic Pod installation enabled if the
app needs CocoaPods and its Pods have not been prepared.
See [Flutter's package integration guide](https://docs.flutter.dev/packages-and-plugins/swift-package-manager/for-app-developers).

A React Native project converted to SwiftPM can retain a `Podfile` in its iOS
project directory. React Native's CocoaPods helpers reject `pod install` if a
sibling Xcode project contains `.spm-injected.json`. xcodebug automatically skips
installation when the migration marker matches the selected single-app project
and the Podfile and SwiftPM configuration match the generated React Native setup.
A workspace must reference just that project. Custom Podfiles, Pods references,
and other layouts that xcodebug cannot verify keep the normal CocoaPods checks.
When the migration matches but the Podfile differs from the template, xcodebug
explains how to opt out if the app needs no Pods. The tool rechecks an automatic
skip before compilation or product reuse and asks you to run again if the
migration inputs changed. Explicit `installPods` values take precedence. See the
[React Native launch example](GUIDE.md#react-native-and-flutter-logs).

## One-shot: `/xcodebug <what to verify>`

```text
/xcodebug verify adding a city in Weather
```

Finds the Xcode container, rebuilds when needed, installs, launches and starts
capturing.
Native pi/omp can push logs into the conversation; Claude Code and Codex use
`logs`/`wait` pull reads through MCP. Both clients offer an optional live preview
for the user. The phrase is a goal, not a log filter.

- An explicit `workspace=` or `project=` replaces the configured container.
  Otherwise use the nearest container at or above the invocation directory,
  stopping at the Git worktree root. In a directory, workspaces outrank projects.
  If none is found, search a bounded depth below that root, skipping dependency,
  build and nested Git directories. Multiple candidates require explicit selection.
- A scheme passed explicitly or configured wins. Otherwise filter Xcode schemes
  by the current user's **Show** entries in the container and the workspace's
  referenced projects before bounded probing. Workspace entries override matching
  project entries; an entry without `isShown` is shown, but unrecorded schemes are
  ignored when management maps exist. With no current-user management metadata,
  retain Xcode's default-visible fallback.
  Prefer a shown iOS app scheme with the same name as its owning `.xcodeproj`.
  If the remaining schemes all build the same project target and app, choose the
  scheme named for that target. When multiple choices remain, pass `scheme=`.
  A pure Swift package needs a [host iOS app](#project-and-device-requirements).
- Scheme probes and builds receive the configured build arguments. Product
  lookup uses the build's flags and destination and rejects ambiguous or
  non-iOS app products. Build reuse keys include ordered flags and invocation cwd.
- **The outcome reaches the session**, including a failed build or install - not
  just a UI toast.

The pi terminal displays each slash-command result. Other native hosts queue
ordinary results and failures for the next turn. A successful command appended
to an action starts an analysis turn. Standalone `await` reports its result
without starting a turn by default. Explicit `push=wake` starts a turn even
on preflight or runtime failure. Malformed arguments never wake the model.

A pi terminal `wait` or `logs` queued during launch, restart or syslog startup
uses that run's capture, even if the app exits before an appended command can
start. If startup fails, dependent queries fail without running their commands.
A query scoped to another device keeps its own capture. If discovery finds a
unique match that fails USB validation, reads using the same selector or a
known alias of that phone also fail. Use `captureId` to query an earlier
capture explicitly.

A leading action word is still honoured: `/xcodebug logs`, `/xcodebug stop`.

`/xcodebug restart` is the mid-run answer to "I just changed the code": it
rebuilds, reinstalls, relaunches and reattaches by replaying the last launch in
this session, so the phrase, device and scheme do not have to be retyped. It
forces the rebuild even though nothing about the invocation changed - the edited
code is the whole point - and it retires the previous capture for that app
through the same path as `launch`. The app identity parameters it remembers -
goal, bundleId, processName, device, scheme/workspace/project, configuration,
derivedDataPath, xcodebuildArgs, args, environment, push, match, dualChannel - are each
overridden by an explicit one (`/xcodebug restart device=My-iPhone`), so an
override is never silently ignored. `installPods` and `timeoutSeconds` are
per-invocation and always pass through. The session remembers its most recent
launch for each device. If several devices have active captures, `restart`
requires `device=<id>`. Otherwise a bare `restart` replays the session's most
recent launch, even after its capture stops. With one remembered launch, a
different explicit `device` replays the same recipe on the resolved device.
Restart uses the effective environment of the previous launch, including its
profile. An explicit `environment` on restart replaces that environment.
The shell line a launch carried with `command=` is remembered too, and `restart`
runs it again after the relaunch - that is what closes the edit → restart → test
loop. Pass a new `command="..."` to override it, or `command=""` to clear it so
the next restart only rebuilds and relaunches.
Restart reads configuration, rebuilds, and reruns the command from the last
launch's working directory. Use a new `launch` to switch directories.

## `command=`: run a shell line alongside a capture

`command=` runs the supplied shell line and reports its exit status. If a capture
was active, xcodebug stops that capture and returns the log path plus a `logs`
query starting at the command's start cursor. Logs can be omitted from memory or
disk rotation; check the read's omission notes rather than treating it as a full
record. The command status is not a test assertion. xcodebug does not parse the
command or assume a particular test framework.

That makes it the way to *provoke* something on the device and watch what the app
does in response:

| You want to see... | `command=` runs |
|---|---|
| an automated case tapping through a flow | `cd /repo && npm run test:weather` |
| a backend event reaching the app | `curl -X POST .../push -d @event.json` |
| a file/dataset the app then consumes | `./scripts/import-fixtures.sh` |
| a codegen or asset step whose output the app reloads | `npm run codegen` |
| a benchmark, then the log of that run | `./bench.sh --iterations 100` |

For a new run, `/xcodebug command="..."` launches the app and starts capture
before running the command. For an existing capture, use `action=await`.

### Worked case: the automation stands in for the user

The most common use is replacing a human's taps. A capture alone only records
what the app does while **a person** drives the phone: slow to reproduce and
never quite identical twice.

```text
/xcodebug analyze adding a city in Weather command="cd /repo && npm run test:weather"
```

| Without `command=` | With `command=` |
|---|---|
| a person opens the weather page and adds a city | the case taps the same path |
| the log records whatever they happened to do | the capture records app output while the case runs |
| read logs after the user finishes | use the returned cursor to read logs after the command finishes |
| "it worked when I tried it" | exit status plus app logs for review |

The exit status only tells you whether the command returned zero. The log can
show what the app did while the command ran, subject to the capture's retention
limits. Read it from the cursor reported with the result.

### The mechanics

For the example above, xcodebug runs these steps in order. The pi terminal
continues to accept input while they run.

1. Build if needed, install, launch and start the console capture.
2. Run the shell command and wait for its result.
3. Stop the targeted capture and its companion.
4. Report the exit status, capture cursor and log path along with the goal
   `analyze adding a city in Weather`.

An attached command runs only after the main action succeeds. With `launch`
or `restart`, the capture must still be running when the command starts.
When a PID cannot confirm startup, xcodebug waits up to 20 seconds for the console
launch acknowledgement or for the bridge to exit. An unconfirmed launch fails
without starting the shell command.
Process lookup matches the executable inside the complete installed `.app`
path on the device. The bundle and executable names can differ.

Choose one workflow. To launch a fresh instance and run the test in one call:

```text
/xcodebug launch scheme=MyApp command="cd /repo && npm run test:weather"
```

To keep an existing instance, use `status` to find its capture ID and replace
`<id>` below. If the app is running without a capture, attach with `syslog`
first. `await` runs the command and then stops the selected capture.

```text
/xcodebug status
/xcodebug await captureId=<id> command="cd /repo && npm run test:weather" timeoutSeconds=900
```

Without `command=`, a successful launch reports the capture ID and leaves the
capture running. There is no idle timeout. The [startup stages](#xcode-stage-timeouts)
have their own time limits.

The shell runs the line via `/bin/sh -lc`.

- Slash commands require a quoted `command` value. Unquoted values are rejected
  before execution.
- Use `command="cd /repo && npm run test"`. Without `&&`, the shell passes the
  remaining words to `cd` and never runs npm.
- Use a project script such as `npm run test:weather` to select the intended
  test configuration. Check the output for missing tests as well as failures.

What it reports: exit code, elapsed time, how many new lines the capture gained,
the log path, and the `action=logs` call (with the right `since`) that returns
the app side of that run. A non-zero exit is surfaced as an error, not as a
successful "run finished". Two things about the capture are reported when they
happened, because either one changes what the log means: that it was no longer
capturing when the command finished (with the reason, or the last line logged),
and that a console reattach relaunched the app during the run.
If `launch` or `restart` loses the capture before the attached command starts,
the tool reports the capture failure and any available crash report.

`await command="npm test" captureId=<id> successMatch="sync completed"
failureMatch="sync failed"` requires a running capture with a verified app identity.
Both patterns are
optional and accept `regex=true`. The command runs once. The assertions inspect
the capture's exclusive cursor interval from command start through final capture
drain. Tool-generated diagnostic rows do not satisfy business log patterns.
A forbidden match fails the run regardless of the required match. Missing
evidence or an interrupted capture yields `evidence_incomplete` when the
assertions cannot be established, including an incomplete final drain. The reply includes the command exit code,
the run `verdict`, and the matching line indices. A confirmed crash during the
command gives `app_crashed`, even if the shell exits zero. Without log assertions,
the shell's exit code, timeout and cancellation still control tool success.

### What the model does with it

The exit code reports the command's result. Only the command's own assertions
can establish that the UI reached the expected state. Read the app output from
the reported cursor for additional evidence:

```text
awaited cd /repo && npm test · exit 0 · 125s
stopped console-mvq1bclw · 5568 new line(s) · <agentDir>/logs/xcodebug/console-...log
next: xcodebug action=logs captureId=console-mvq1bclw since=12428
```

That `since=` starts at the command's cursor. It excludes earlier lines, but
does not guarantee that every line after that cursor is still available.

```text
xcodebug action=logs captureId=console-mvq1bclw since=12428 grep=Weather
```

```text
  14572 MySDK: Net | WeatherService pushCities(payload) count=4
  14588 MySDK: Net | WeatherService pushCurrent(city="...") ok
```

Which is how "the case tapped add-city" becomes "the app pushed four cities".
Two patterns that keep it small:

- `grep=` narrows to the subsystem under test (a class name, a log prefix).
- Use `wait match="..."` while the capture runs. After `await` stops it, use
  `logs` with the returned capture ID and cursor to inspect the recorded lines.

If the case fails, the same cursor still returns the app side, so the failure can
be read from both ends: the assertion says where the UI stopped, the log says why.

Boundaries that keep it out of every other workflow:

- `await` stops its target and the target's companion. With several devices
  capturing, pass `captureId` or a unique `device` to select one.
- It never terminates the app (`stop keepApp=true` semantics), so the screen
  stays where the run left it.
- `timeoutSeconds` gives the shell command a separate deadline (default 1800
  seconds, clamped to 1–7200 seconds). At the deadline, xcodebug stops the
  process group. If the command already failed and a descendant still holds
  the output pipe open, the original failure is preserved. Capture cleanup
  can take additional time.
- An unscoped `await` can run without a capture. `successMatch` and
  `failureMatch` require a running capture with a verified app identity.

**Prerequisite when the command drives the UI:** the runner must not relaunch the
app. Many UI-test fixtures terminate and relaunch the app before every test
unless `autoAppLaunch: false` is set, which kills the very launch xcodebug is
capturing. Set it in the config the run uses. When it happens anyway, the capture
ends there and says the app was restarted outside it; it does not relaunch over
the runner's instance. A command that does not touch the app (a curl, a fixture
import, a codegen step) has no such constraint.

### Run semantics

Verification is a loop: run, read the log, conclude, stop, edit the code, run
again. Each `launch` or `syslog` retires the previous cycle's capture for that same
app **before** the new bridge starts, avoiding duplicate capture streams for that
app; other apps' captures are preserved, so several apps can be debugged in one
session.

- **Stop a completed goal's capture with `captureId`.** Keeping it alive consumes
  resources; native push also keeps sending log batches. Do not stop unrelated work.
- **Do not stop merely because the user has not acted yet.** Silence is not proof
  that the run is over: say what to do on the phone and keep listening, unless the
  user explicitly asks to stop.
- When the initial process-table query succeeds, a dual-channel launch runs
  console app-PID discovery before connecting the syslog companion. An explicit
  stop during that step does not leave a new companion running.
- A console capture ends when the app process is confirmed gone, and its syslog
  companion is stopped too. It records why - `the app exited`, with the last
  line logged, which is devicectl's own `App terminated due to signal 9.` when
  the app was killed - in the log file, in `status`, and under later `logs`
  reads. If the device wrote a crash report for the app, it is copied next to
  the log and its path is reported the same way. A standalone `syslog` capture
  is not bound to the app's lifetime and keeps reconnecting; stop it explicitly
  when finished.
- When a capture ends before a match, `wait` uses its remaining time to
  collect exit diagnostics. An `await` or attached command can wait for
  diagnostics after its command deadline. Caller cancellation interrupts
  that wait. A matching report supplies the termination namespace, code,
  explanation and local path (`terminationReason`, `crashReport`).
  Missing reports or termination data are marked unavailable. A verified
  App PID is required before a report can supply termination evidence; unknown
  identity is reported explicitly without promoting another instance's candidate
  report. Reattach-generation checks prevent an older search from overwriting
  the newly launched instance's report.
  During a live launch, the exact-executable PID in the current console must agree
  with the unique installed-main process row before it becomes the owned App PID.
  A quiet acknowledged launch remains operational with an explicitly unverified PID;
  contradictory console PIDs cannot establish ownership.
  Natural process exit registers that job before pipe/writer drain. Identity is
  taken from this console launch's own `--json-output` result
  (`result.process.processIdentifier`), not a late same-name process-table
  snapshot. Each bridge start owns a fresh result file, removed after reading;
  result identity and reattach-generation checks keep old jobs out of new runs.
  A missing, malformed or unsuccessful launch result remains unverified; an
  automatic reattach will not terminate an unverified running instance.
  When a command exits, xcodebug stops its capture and cancels any queued
  reconnect before waiting for diagnostics. Confirmed termination also cancels
  reconnect and lets diagnostic collection finish.
- A dropped console bridge whose app is still running is reattached, retrying
  for as long as it takes. devicectl attaches a console only by launching, so
  with the default `terminateExisting` **a reattach restarts the app** and its
  state is gone: the log says so and `status` counts the relaunches. An
  inconclusive probe (USB unplugged, `devicectl` timeout) is retried without
  relaunching. If the current PID is known but capture ownership cannot be
  verified, a reattach that would terminate the running app is skipped.
- If the instance running is not the one this capture launched - another
  session, a test runner or the user relaunched the app - the capture ends and
  leaves that instance alone. Reattaching would terminate it. The session that
  did the relaunching is told as well: its `launch` reply notes that the app was
  already running and not started by it.
- The 30s silence watchdog applies only to a syslog companion and only while
  its primary console is still receiving logs. The watchdog stops the silent
  bridge; the exit hook handles reattachment.
- A standalone `action=syslog` still reconnects if its bridge exits, but does
  not restart a live bridge on silence alone: an idle app and a stalled bridge
  are indistinguishable without a console channel. Pass `bundleId` and
  `processName` to isolate the installed app's verified PID. An absent,
  ambiguous or unverified app does not fall back to a process-name filter.
  A five-second watchdog rechecks PID-scoped bridges even while they remain
  alive. Identity changes, absence or inconclusive queries invalidate coverage
  since the last verified checkpoint, including any intervening transport
  reconnects, and close the old bridge. A pending identity check settles before
  reattachment verifies the bundle again. Successful verification advances the
  checkpoint. A companion must agree with its primary console's verified PID.
  Absence waits and command log assertions require a
  fresh identity check before reporting completion, not an earlier watchdog
  result. An unverified console checks late PID evidence even with `dualChannel=false`.
  With dual capture enabled, verification starts one PID-filtered companion.
  Stop and shutdown cancel and join these identity jobs.
  Without an explicit or configured `bundleId`, `processName` aggregates
  same-name processes and the reply reports that scope.
- Bare `terminate` refuses multiple primary app identities on the selected
  device, including reconnecting and name-only captures. The selection is fixed
  when the request arrives, before MCP queueing and device discovery. A hardware
  UDID keeps the selection on the same phone across CoreDevice ID changes.
  Use a verified live console's `captureId` to target that instance. If the console
  relaunches the app while the request is pending, termination fails. After
  `stop`, use `bundleId` to select the currently running instance.
- In native pi/omp push modes, after 60s with no new lines the run says so once
  and keeps capturing. MCP users use `logs`/`wait` to inspect quiet captures.
- In pi/omp, the footer shows build and launch progress. During a build it shows
  the latest recognized Xcode activity, reported task lines and operation time,
  then shows when xcodebug is locating the App product. The widget above the
  editor opens when a live capture has App logs. The Claude Code
  [live display Mod](README.md#claude-code-live-display) shows one progress row
  above the prompt, then switches to live App logs when they are available.
  In the Codex TUI, select the [optional live footer](README.md#codex-live-display)
  in `/statusline` to see activity on the selected MCP connection.
- Native pushed log batches are **hidden from the transcript** (`display: false`)
  but delivered to the model, subject to the per-batch limit. MCP does not push
  batches; neither MCP live display adds logs to model context.
  Stop and bridge exit send the remaining batch after the pipes drain; reconnect
  retains the last delivered cursor. Batches report memory eviction separately
  from known matching omissions and name the retained files for omitted evidence.
  Filtering business rows does not suppress connection coverage warnings; a new
  gap is reported even if no business row matches.
  Session shutdown keeps final logs on disk without starting another model turn.
- Bare `/xcodebug stop` (or `action=stop`) cancels executing and queued work and
  closes every running capture, including during a build or command with no
  capture yet. `captureId` scopes the stop to that capture and its companion.
  `device` scopes it to that device's captures. `keepApp=false` also terminates the app.

## Usage

These examples use agent tool-call notation. See the
[standalone CLI](README.md#standalone-cli) for terminal builds and installs.

```text
xcodebug action=devices
xcodebug action=doctor
xcodebug action=changes
xcodebug action=changes force=true

# build + install + launch, then stream the console
xcodebug action=launch scheme=MyApp

# build only
xcodebug action=build scheme=MyApp

# install an already-built .app without rebuilding
xcodebug action=install appPath=/path/to/App.app

# already-running app, no restart
xcodebug action=syslog processName=MyApp

# incremental reads (use the cursor for this capture ID)
xcodebug action=logs captureId=<id> since=<cursor> limit=200
xcodebug action=logs captureId=<id> since=<cursor> grep=MySDK
xcodebug action=logs captureId=<id> since=<cursor> grep=MySDK times=true
xcodebug action=logs captureId=<id> since=<cursor> grep=MySDK context=2
xcodebug action=wait captureId=<id> since=<cursor> match="DataPacket" timeoutSeconds=30
xcodebug action=wait captureId=<id> since=<cursor> match="sync (done|failed)" regex=true timeoutSeconds=30
xcodebug action=wait captureId=<id> since=<cursor> match="unexpected error" absent=true timeoutSeconds=30

xcodebug action=status
xcodebug action=history limit=5
xcodebug action=history captureId=<capture-id>
# stop only the selected capture and leave the app running
xcodebug action=stop captureId=<id> keepApp=true
# optional separate action to terminate the app on one device
xcodebug action=terminate device=<udid> bundleId=com.example.myapp

# force a rebuild even when the tree is unchanged
xcodebug action=launch force=true
# skip the automatic pod install deliberately
xcodebug action=launch installPods=false

# edited the code mid-run: rebuild + relaunch the same app, same device, same goal
xcodebug action=restart

# run a shell line, stop its targeted capture, and report the log path and cursor
xcodebug action=await command="cd /repo && npm run test:weather"
/xcodebug await command="cd /repo && npm run test:weather"
```

### Reading logs from a cursor

Every live `logs` read returns the latest absolute line index as its cursor.
Ended indexed reads return the saved cursor. Other indexed reads include any
recovered complete tail rows. Save a cursor for each capture ID, including the
console's syslog companion. Pass that ID and its cursor as `since` to exclude
lines at or before that index. Omitting `since` from `logs` uses `since=0`,
which replays retained lines.

Reads return the newest matching lines up to `limit` and the reply byte
budget. The returned cursor can advance past omitted lines. An unfiltered
live read also reports lines evicted from memory in `missing`. Query from
the earlier cursor with `grep` to search retained files for that interval.
Check `coverageGaps` and `coverageUnknown` for gaps in the capture itself.

```text
xcodebug action=logs since=0 limit=2
  2 line(s) (1692 older omitted) · cursor 1694

xcodebug action=logs since=1694
  (no new lines since 1694; capture cursor is 1694)

xcodebug action=logs since=1694 limit=3
  3 line(s) (6135 older omitted) · cursor 7832
```

Each capture retains at most 20k lines and 4 MiB of text in memory (counted as
UTF-16 bytes, excluding object overhead). A line larger than that text budget
is written to disk and delivered to live subscribers but not retained for
`logs`. The session keeps the most recent 10 ended captures; active captures
and captures reconnecting after a bridge failure are kept. Evicted capture IDs
remain readable with `logs captureId=<id>` while their run record is retained.

Application lines remain intact across stdout/stderr chunks. An unfinished line
over 50 MiB of UTF-16 text stops capture with an explicit error and coverage gap;
its incomplete fragment is discarded. Other already-received stream tails are
preserved, and the app keeps running. Reply byte limits may still clip the display.

A busy app fills that buffer in seconds, so a filtered read does not stop at it.
`logs grep=...` and `wait` also search for lines missing from memory, including
oversized lines between retained entries. They wait for writes through the
scan's cursor before reading disk; cancellation interrupts that work. The reply
reports how many lines were searched on disk and how many are unavailable.
An unfiltered `logs` returns the newest lines as before and
names the log file for the rest.

`regex=true` makes `grep` and `match` regular expressions, so one `wait` can
cover both outcomes of a step: `match="sync (done|failed)"`. `times=true`
prefixes each returned line with the host time it arrived, for lining the log
up with a test runner's own output.

Filtered `logs` accepts `context=0..20` only with a non-empty `grep`; it includes
neighboring lines without counting them as matches. Do not send it with `launch`
or other actions, even as `0`. It is unrelated to `push="context"`.
Evidence replies cap text at 48 KiB and indicate
omissions; use the returned log paths for more. Pass `since` explicitly to
`wait` when testing a particular interval. Its timeout defaults to 30 seconds
and is clamped to 1–600 seconds. If `since` is omitted, `wait` uses the saved
query cursor for the capture, or 0 before its first query. `since=0` deliberately
replays old evidence. A match from before the wait is labeled as a backlog match.

`wait absent=true` requires a verified app identity and an uninterrupted
observation interval with no match. A match fails the assertion. Missing data,
cancellation, a disconnected bridge or an ended capture cannot prove absence.

### Run history

`history` reads private JSON records under `<agentDir>/logs/xcodebug/runs/`.
Filter by exact `captureId`, `device` (name or ID), or `bundleId`; default limit
is 20, maximum 100. Records link primary and companion captures to ordered log
paths, saved cursors, device, Git HEAD, build fingerprint and provenance when known.
A bound command contributes a short label, SHA-256 and exit outcome. New clients
also read its verdict from a companion file. When that file is unreadable, the
v1 run record remains available to `history` and `export`. Finished records are
retained for up to 30 days and at most 100 ended runs.
Evidence indexes have a separate 16 MiB read budget for up to 512 saved segments;
ordinary run records and command verdicts retain their 128 KiB read limit.


### Cross-platform console logs

`launch` captures the app process's stdout, stderr and available iOS system
logs. Output that stays in a development server or debugger, such as Metro
server diagnostics or Dart VM service events, uses a separate channel.

Observed on a USB-connected iPhone running iOS 18.7.10, using Xcode 27.1 and
xcodebug 1.2.17. The React Native 0.89.1 and Flutter 3.50.4 apps were built in
Release.

| Framework | Captured by `launch` | Captured by `syslog` after attaching to the same process |
|---|---|---|
| React Native | JS `console.log()`, `console.info()` and `console.warn()` | New messages from the same three methods |
| Flutter | Dart `print()` and the default `debugPrint()` | New messages from both methods |

Both `launch` runs also captured native stdout and Swift `Logger.notice`
markers. In the Flutter Release run, `dart:developer.log()` produced no device
log marker. It sends events to the Dart VM service when it is available.

React Native's default JS console forwards messages to its iOS logger. Whether
Metro prints them is a separate concern. Release transforms can remove calls,
and a custom logger or iOS log filtering can change what is captured. Flutter's
Dart print handler can write to the device log, so `syslog` can capture it when
the relay delivers those messages.

### `syslog`: attach without relaunching

`launch` restarts the app because `devicectl --console` has to start it. When the
app is already running and the state you want to observe would not survive a
restart, attach with its executable name and bundle ID:

```text
xcodebug action=syslog processName="<executable-name>" bundleId="<bundle-id>"
```

An explicit `bundleId` takes precedence over the project's configured `bundleId`.
With either source, `idevicesyslog -p <PID>` filters the verified instance.
Without either, `idevicesyslog -p <ProcessName>` can include multiple apps
with the same executable name. Both modes leave the app running. This needs
`idevicesyslog` from libimobiledevice (`action=doctor` reports whether it is
present). It reads the device log for that process. Output written only to
stdout or stderr requires the console bridge. Support for the system log relay
varies with the device and toolchain. If `syslog` is quiet, try `launch` when you
can restart the app. See the [relay compatibility issue reported by Flutter](https://github.com/flutter/flutter/issues/173365).

### Files

Every capture writes timestamped logs under
`<agentDir>/logs/xcodebug/<mode>-<bundleId>-<timestamp>-<random suffix>.log`.
It rotates through that base path plus `.1` and `.2`, replacing the oldest
segment after three segments. Each segment targets 50 MiB and keeps complete
lines (a single larger line may exceed that size). Logging continues after
rotation; it no longer stops at the first 50 MiB. Capture status details list
successfully opened paths in chronological order as `logFiles`; `logFile` stays
the stable base path. Reconnecting appends to the current segment.

Disk writes apply backpressure to both capture pipes, so a slow disk pauses
ingestion instead of accumulating an unlimited write queue. After the bridge
exits, capture shutdown allows up to two seconds for the pipes and pending file
writes to drain. If they remain blocked, it destroys the streams, reports a
drain-timeout error in capture status, and completes shutdown; pending logs may
be truncated.

Console launches also own a private `.xcodebug-launch-*` directory containing
`launch.json` and an `owner.json` marker with this extension's format, host PID
and creation time. The directory is mode `0700`; the marker is mode `0600`.
Result cleanup follows reading; raw metadata never enters the console log stream.
Ordinary `stop` leaves a pending result read available to exit diagnostics.
Session shutdown separately cancels those reads, blocks new bridge starts, and
allows up to three seconds per capture for pending startup, result cleanup and
log drainage, including older reattach results and captures evicted from visible
history. Blocked filesystem work or failed deletion is reported as incomplete
cleanup, including failures from captures already evicted from history.
Once cleanup settles, the session retains only the warning text for shutdown,
not the finished capture or its log buffer.
Residual result files may remain; task settlement alone is not proof of deletion.

The bundle id separates apps, and the timestamp includes milliseconds to
separate runs. Segment limits apply per capture. What xcodebug itself says while
a bridge is down - why the capture ended, each reattach - is appended to the same
file, so a log that stops also says why. A crash report copied from the device
lands beside the logs as `crash-<unique-id>-<name>.ips`. When the app PID is
known, a report without that PID is not retained.

Unreferenced build and pod-install logs expire 14 days after their last write;
other recognized logs and crash reports expire after 30 days. Active captures,
rotated segments, pending command/crash evidence and referenced build logs are
retained. Residual launch results require a valid ownership marker, a definitely
absent host owner, and an old directory and every known file. Active or uncertain
owners, unmarked legacy directories, malformed markers, symlinks and extra
entries are retained. Pruning removes only validated `owner.json` / `launch.json`
files and an empty directory, never recursively deleting based on a prefix.
See [storage cleanup](#storage-cleanup) for manual preview and automatic gating.

A successful build clears `<agentDir>/logs/xcodebug/archive/` first, so snapshots
from a previous binary cannot be mistaken for the run that is starting.

### Device archiving is off

Pulling the device unified log on a timer is disabled. Measured on an 18-minute
run it cost ~208 MB per snapshot (each covers the whole previous hour) with no
reader. The sampled archive contained system framework records such as
RunningBoard, CFNetwork and WebKit, but did not recover the app lines under
investigation. Lines written only to stdout or stderr are outside that archive.
When the console bridge drops, xcodebug reconnects to resume capture.

