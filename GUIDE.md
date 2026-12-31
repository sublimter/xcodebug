# xcodebug — practical guide

## Overview

Follow the [installation guide](README.md) for your client. The
[reference](REFERENCE.md) covers settings and actions.

Examples below use `/xcodebug` syntax (pi/omp and the interactive Claude Mod) and `xcodebug action=...`
tool-call notation. Use the same action and arguments with the agent entry point
for [pi/omp](#piomp-extension), [Claude Code](#claude-code), or [Codex](#codex).
A bare in-session invocation launches the app. Use `status` to inspect an existing
capture without launching. For terminal builds and installs, see the
[standalone CLI](README.md#standalone-cli).

### Choose the iOS app scheme

Use the app scheme in your iOS project or workspace. Pass `scheme=` if
xcodebug finds multiple candidates or you need a specific target. See the
[project and device requirements](REFERENCE.md#project-and-device-requirements).

| Project | What to select |
|---|---|
| Swift, Objective-C or mixed-language app | The app scheme in its `.xcworkspace` or `.xcodeproj`. For CocoaPods, open the workspace. |
| Flutter | The `Runner` workspace and app scheme, or your flavor's scheme. |
| React Native | The iOS app scheme in the project's iOS workspace or project. Start Metro separately if the build loads JavaScript from it. |
| Unity, Cocos or Unreal Engine | Generate or export the iOS project first. Choose the app scheme in the generated Xcode project, such as `Unity-iPhone` instead of `UnityFramework`. |
| Kotlin Multiplatform | The iOS host app scheme. Prepare the shared Kotlin framework as required by the project. |
| Swift package, framework or pod | A host or demo app that uses the component you want to exercise. |
| Widget or app extension | The containing app scheme. |

For a component with a demo app, select the demo's scheme. Replace the example
paths and names with those in your checkout.

```text
/xcodebug launch workspace=Example/Demo.xcworkspace scheme=DemoApp
```

Use Xcode or your framework's debugger for breakpoints and runtime inspection.

### React Native and Flutter logs

Run the command from your project root after preparing the iOS dependencies
and signing. Use a relative path to your `.xcodeproj` or `.xcworkspace` and
copy the scheme name from Xcode. Pass a build configuration available for that
target if it uses a different name from the example.

**React Native with SwiftPM.** xcodebug skips a leftover `Podfile` when it can
verify the selected app's standard SwiftPM migration. If an app you know uses
only SwiftPM needs an override, pass `installPods=false` in your agent session.
If the app uses CocoaPods, use its `.xcworkspace` and let xcodebug prepare Pods.
See [Pod installation rules](REFERENCE.md#change-detection-and-pod-install).

```text
/xcodebug launch project="<ios-project-path>" scheme="<app-scheme>" configuration=Release
```

If you used the explicit override, pass it again when rebuilding with `restart`.

```text
/xcodebug restart installPods=false
```

**Flutter.** Choose a Release or Profile build configuration for a console
launch on a physical device. Use `flutter run` when you need Debug startup
support or hot reload. From a clean checkout of a standard Flutter app, prepare
`ios/Flutter/Generated.xcconfig` and the iOS build inputs first:

```bash
flutter build ios --config-only --release --no-codesign
```

This step generates configuration. Configure Xcode signing for the device
build that follows. The example below uses the standard `Runner` workspace and
scheme. For a flavor, add its `--flavor` to the Flutter command and select its
matching Xcode scheme and build configuration.

```text
/xcodebug launch workspace=ios/Runner.xcworkspace scheme=Runner configuration=Release
```

For a quick check, emit a distinct marker such as `XBUG_PROBE` from React
Native's `console.log()` or Flutter's Dart `print()`. Trigger that code and
replace `<capture-id>` with the ID returned by `launch`.

```text
/xcodebug logs captureId=<capture-id> grep=XBUG_PROBE
```

See [which framework logs reach the device](REFERENCE.md#cross-platform-console-logs)
for the observed Release behavior and the difference between `launch` and `syslog`.

### Use a prebuilt app

Pass a signed `.app` directory and its bundle ID to install and launch that
build. Repeat the command to run the same binary again. See
[prebuilt app requirements](REFERENCE.md#project-and-device-requirements).

```text
/xcodebug launch appPath=/path/to/MyApp.app bundleId=com.example.myapp
```

To keep an app running, [attach to its system logs](REFERENCE.md#syslog-attach-without-relaunching).

### Storage cleanup

Use `/xcodebug cleanup` to inspect the private storage root without writing or
deleting files. Add `apply=true` only when deletion is intended. Limit either
operation with `scope=logs`, `scope=products`, or `scope=cache`; omitting `scope`
includes all three. Inspect `eligibleBytes` before applying and `removedBytes`
afterward: preview is not a reservation, and changed or busy targets are retained.

The standalone command is equivalent:

```bash
xcodebug cleanup
xcodebug cleanup --scope cache --apply
```

Press Ctrl-C to interrupt a scan. If you interrupt `--apply`, files already
removed stay deleted. Run `xcodebug cleanup` again to preview what remains.

Saved build receipts and retained run history protect referenced App products
and build logs even when a build was not reusable. Eligible history files are
included in the logs preview and removal counters. Active captures keep every
rotated segment, including quiet old ones; unfinished commands and pending crash
collection retain their evidence. If the host exits before recording the outcome,
the run is marked interrupted and normal retention applies.
Cleanup keeps lock files and build-invalidation tombstones rather than making an
old product reusable again. A busy sweep reports `busy=true`; do not manually
remove its locks.

Automatic maintenance runs after successful work, in the background, at most
once a day per root. Cache scans do not block log reads. When free disk space is
below 10 GiB it may retry after an hour. Timed-out or incomplete attempts retry
at most hourly across sessions, without claiming successful cleanup; explicit
stop and busy work remain retryable. Manual cleanup bypasses these gates.
Unreferenced build/pod logs expire after 14 days, other logs after 30 days.
Above 2 GiB of capture logs, idle segments older than 24 hours may be reclaimed;
active and recent logs stay protected. Unreferenced, marked products require
24 hours of age and a definitely dead owner. Cache entries expire after 30 days.
Above 20 GiB of allocated cache data,
eligible entries older than 72 hours are evicted oldest-first toward 16 GiB;
recent or active entries can leave the store above that target.

Cache eviction can make the next build slower. Allocated-block accounting avoids
charging sparse files for their logical size, but filesystem-shared blocks mean
reported removal bytes are not a promise of recovered free space. Cleanup does
not follow symlinks or delete project `Pods`, external DerivedData, or device
apps. See the [full policy](REFERENCE.md#storage-cleanup).

### Terminal build and install

Use the terminal CLI when you want to install a development build with your
agent and the Xcode GUI closed. Put Bun on `PATH`, install xcodebug, connect the
device over USB, and run from the iOS project directory.

```bash
npm install -g xcodebug@latest
cd /path/to/ios-project
xcodebug
xcodebug --workspace MyApp.xcworkspace --scheme MyApp --device "My iPhone"
```

The command applies `.xcodebug.json` settings and automatic target discovery.
Each invocation checks the inputs, builds when needed and installs, then exits.
It prints the results and build log path. Press Ctrl-C to cancel. Open the app on
the phone when ready. For an AI log analysis session, use the client entry points
below to launch or attach a capture. See the
[CLI options, exit codes and build product locations](REFERENCE.md#standalone-cli).

### Non-macOS execution hosts

Keep shared configurations installed. Native interactive sessions warn once when
Xcode/device actions are unavailable; `doctor` reports host capabilities without
probing Xcode on non-Mac hosts. A Windows/Linux client can use a Mac-hosted MCP server.
Local controls and explicitly requested feedback remain usable. Commands require
an executable `/bin/sh`; `stop` still cleans up before reporting an unsupported command.
See [host availability](REFERENCE.md#host-availability) for the exact action policy.


### The one-liner

```text
/xcodebug verify adding a weather city
```

From the current directory it finds the workspace, rebuilds if the tree changed,
installs, launches, and starts capturing. The trailing phrase is the goal the
model must answer — not a log filter.

Without an explicit or configured `scheme`, xcodebug filters the selected
container's schemes using the current user's Show entries. It prefers a shown
iOS app scheme named after its owning `.xcodeproj`; an ambiguous choice still
requires `scheme=...`. See [project discovery](REFERENCE.md#one-shot-xcodebug-what-to-verify)
for workspace overrides, fallback behavior and probe limits.

### Commands and tool calls

**Native command examples**

```text
/xcodebug
/xcodebug status
/xcodebug launch scheme=MyApp
/xcodebug logs grep=MySDK
/xcodebug stop
/xcodebug analyse weather command="cd /repo && npm run test:xxx"
/xcodebug feedback title="Log read timed out" body="Steps and actual error"
```

Native command text uses `action key=value ...`. The Claude Mod also accepts a
JSON parameter object. In pi/omp, pass JSON objects as structured tool arguments,
not stringified native slash-command text.

**Tool call** (for the model)

```text
xcodebug action=launch scheme=MyApp
xcodebug action=logs limit=200
```

Actions and examples are in [REFERENCE.md](REFERENCE.md#usage). Two actions
with nonobvious behavior:

- Bare `stop` cancels running and queued actions and closes every capture.
  It can interrupt a build before any capture starts. Use `stop device=<udid>`
  for one phone or `stop captureId=<id>` for one capture and its syslog
  companion. Both leave unrelated work alone. `keepApp=true` is the default
  and leaves the app running.
  Cancelling pod install does not roll back generated files; rerun it before building.
  Stop waits up to five seconds for native cleanup; shutdown keeps its three-second
  deadline. `cleanupPending=true` is an error: cleanup is not finished. The native
  stopping display remains until resources close, and later work waits for them.
  An appended command is skipped when cleanup is incomplete.
  Do not restart cancelled work unless the user requests it.
- `restart` rebuilds and replays the last launch, including any saved `command=`
  from that launch's working directory. With multiple devices capturing, specify
  `restart device=<udid>`. Use `command=""` to clear the saved command.

### Send feedback

`/xcodebug feedback <short problem description>` creates a public issue in
`sublimter/xcodebug`. Use `title="..." body="..."` for more detail. It requires
an authenticated GitHub CLI and never attaches logs or configuration automatically.
In description mode, `scheme=MyApp`, unknown `key=value` fragments and flags remain text.
Actual `title`, `body` or `timeoutSeconds` options select parameter mode, which requires
an explicit title and rejects free-text descriptions. Values such as `--grep title=missing`
do not select this mode. Quote the entire description to send literal feedback-option fragments.
The first declared action is fixed, including quoted action words and actions after leading
options; conflicting `action=` or `--action` parameters are rejected before execution.
See [feedback](REFERENCE.md#feedback) for prerequisites and failure handling.


### How logs reach the conversation

Use `logs` to read new lines or `wait` to look for an expected line. See
[MCP logs and display](REFERENCE.md#mcp-logs-and-display) for how Claude Code
and Codex display live output and retrieve model evidence.

For incremental reads, pass the previous `cursor` as `since` with the same
`captureId`. The console and its syslog companion each have their own cursor.
Record a cursor before triggering a test event, then pass it to `logs` or
`wait` to bound the evidence. Use `since=0` to replay earlier lines.

A limited reply can advance the cursor past lines it omitted. To inspect that
interval again, pass the earlier cursor and a relevant `grep`. Filtered reads
can recover retained lines from disk. Check `truncated`, `missing`,
`coverageGaps` and `coverageUnknown` before interpreting a quiet capture.
See [reading logs from a cursor](REFERENCE.md#reading-logs-from-a-cursor).

### Running a command alongside a capture

#### What it is for

Add `command=` to `launch` to run a shell command once the app is up and
capturing. Use `await command=...` to run it against an existing capture.
xcodebug reports the exit status. For a targeted capture, it also returns the
log path and a query starting at the command's cursor. Rotation can remove old lines.

The command can provoke something on the device and let you inspect the app's
response. For example, it can run an automated case that taps through a flow,
send a backend push, import a fixture, or start a benchmark.

- `command=` lets an automated test drive the UI while xcodebug records console output.
- The command's exit status is evidence about that command, not a test assertion.
- The capture log shows app output during the run, subject to its retention limits.

#### The shape of it

Run the test command while the app is being captured. xcodebug does not interpret
the command as a test framework or check whether its assertions passed.

```text
# one line: build + install + launch -> run the case -> stop the capture -> hand back the log
/xcodebug analyse weather city command="cd /repo && npm run test:weather"
```

```text
# If xcodebug is already capturing the app, use the ID from /xcodebug status.
/xcodebug await captureId=<id> command="cd /repo && npm run test:weather"
```

What happens after `command`:

1. `/bin/sh -lc` runs the whole line from the invocation directory. `restart`
   uses the last launch directory.
2. It waits for the process to exit.
3. It stops **the capture it targeted** and cancels its queued reconnect — other
   apps' captures keep streaming.
4. When collecting exit diagnostics, it waits for the owned console-launch
   result and matching crash-report collection independently of the stopped
   capture; caller cancellation still interrupts that wait.
5. It reports the exit status, elapsed time, number of new log lines, the log
   path, and a `logs` query starting at the command's cursor.

**Quote the entire shell line** in a slash command. xcodebug rejects an
unquoted `command` value. Use `command="cd /repo && npm run test"` so the
tests run only if the directory change succeeds. Without `&&`, the shell
passes `npm run test` to `cd` as arguments and never runs npm.

Let the repo pick its own config through an npm script
(`"test:weather": "myrunner test --config myrunner-weather.config.ts"`).
Running `myrunner test <file>` against the wrong config exits 1 with
`No tests found`, which is indistinguishable from a failing case.

#### Why this does not disturb other debugging

`await` is not a mode, just an explicit call. Nothing changes for runs that do
not pass `command=` or `action=await`.

- `await` stops the targeted capture and its companion. If several devices
  are capturing, pass `captureId` or a unique `device` to select one.
- It never kills the app (`stop keepApp=true` semantics), so the screen stays
  where the run left it.
- When the command targets a capture, its `history` record includes a short
  command label, hash and outcome.
- The runner waits for process exit even when the logs are quiet. If the command
  is still running at `timeoutSeconds` (default 1800), xcodebug terminates it,
  stops the capture and reports a timeout. If the command already failed and a
  descendant keeps the output pipe open, cleanup preserves the original failure.
- With no active capture, an unscoped `await` can still run a command and
  report its exit code. Log assertions require a running, verified capture.

#### Prerequisite: the test must not relaunch the app

Many UI-test fixtures terminate and relaunch the app before every test unless
`autoAppLaunch: false` is set. That kills the very launch xcodebug is capturing,
so the log stops there. Commands that do not drive the UI have no such
constraint.

Set this in the config the run uses:

```ts
use: {
  autoAppLaunch: false,
}
```

A cold launch can also restore a child page instead of the tab bar. If a case
starts by tapping a tab, it has to handle that state itself — xcodebug launches
the app and nothing more.

### Everyday commands

Choose the action you need. These examples are independent. Substitute the
capture ID and cursor from your own run for `<id>` and `<cursor>`.

```text
# environment
xcodebug action=devices
xcodebug action=doctor
xcodebug action=changes

# launch and relaunch
xcodebug action=launch scheme=MyApp
# rebuild even with no changes
xcodebug action=launch force=true
# skip the automatic pod install
xcodebug action=launch installPods=false
# rebuild and replay the last launch after editing
xcodebug action=restart
# set separate discovery, pod install and build budgets
xcodebug action=launch timeoutSeconds=1800

# read logs using the same capture ID and its last cursor
xcodebug action=logs captureId=<id> since=<cursor> limit=200
xcodebug action=logs captureId=<id> since=<cursor> grep=MySDK
xcodebug action=wait captureId=<id> since=<cursor> match="DataPacket" timeoutSeconds=30
xcodebug action=wait captureId=<id> since=<cursor> match="sync (done|failed)" regex=true
xcodebug action=wait captureId=<id> since=<cursor> match="unexpected error" absent=true timeoutSeconds=30
xcodebug action=history limit=5
xcodebug action=logs captureId=<saved-id> grep=MySDK

# attach without relaunching; isolate an app even if another has the same name
xcodebug action=syslog bundleId=com.example.myapp processName=MyApp
# PID changes close the old bridge and report a coverage gap before reattachment.
# An initially unverified console adds its companion after valid PID evidence arrives.

# inspect captures, then choose one of the following ways to finish
xcodebug action=status
# stop just this capture and leave the app running
xcodebug action=stop captureId=<id> keepApp=true
# or run a command first and let await stop that capture
xcodebug action=await captureId=<id> command="cd /repo && npm run test:weather"

# optional separate action to terminate the app on a specific phone
xcodebug action=terminate device=<udid> bundleId=com.example.myapp
```

Builds continue by default and display a reminder after one hour.
`timeoutSeconds` sets explicit per-stage limits. Bare `stop` cancels a build.
See [Xcode stage timeouts](REFERENCE.md#xcode-stage-timeouts).

### Where files land

Every capture is mirrored to
`<agentDir>/logs/xcodebug/<mode>-<bundleId>-<timestamp>-<random suffix>.log`.

In pi/omp, run `/xcodebug doctor` to find the log directory for that session.
The host supplies `agentDir` directly or xcodebug derives it from the session
path or environment. MCP defaults to `~/.xcodebug`. For the Codex Marketplace
plugin, leave `XCODEBUG_AGENT_DIR` unset or specify an absolute directory
outside the plugin cache. The bundle id separates apps, and the timestamp
includes milliseconds to separate runs.

Memory holds up to 20,000 lines and 4 MiB. Disk logs rotate across three files
of about 50 MiB each. Old data can be dropped, and a blocked shutdown can leave
the last log incomplete. See [REFERENCE.md](REFERENCE.md#files) for retention
details and the list of log paths.

### Three rules of use

1. **Stop a completed goal's capture with `captureId`.** Do not stop unrelated
   execution or other captures; do not leave the completed capture streaming.
2. **Do not stop merely because the user has not acted yet.** Silence is not proof
   of completion. Say what to tap and keep listening, unless the user asks to stop.
3. **A console capture ends when the app process is confirmed gone.** Its syslog
   companion is stopped too, and `status` says why it ended and where the crash
   report is, if the device wrote one. A standalone `syslog` capture is not
   bound to the app's lifetime and keeps reconnecting; stop it explicitly when
   finished.

## pi/omp extension

Run `/xcodebug doctor` or `/xcodebug launch scheme=MyApp` in the project session.
In the pi terminal you can enter `/xcodebug wait match="sync complete"` or
`/xcodebug logs` during launch. If startup fails, requests for that run skip their
attached commands. If the app exits after capture starts, its recorded logs
and any available crash report remain accessible. Use `/xcodebug status` to
find the capture ID when several phones are active.

The native command calls the extension directly. To send new logs to the model
in the next turn, use `push=context` (the default). Use `push=wake` to start a
turn or `push=off` to read logs. See [native push modes](README.md#pushing-logs-into-the-conversation).

## Claude Code

With the [Marketplace plugin](README.md#claude-code-marketplace-installation),
run `/xcodebug:xcodebug doctor`, then `/xcodebug:xcodebug launch scheme=MyApp`.
With the [manual skill](REFERENCE.md#install-the-manual-entry-point), use
`/xcodebug doctor` and `/xcodebug launch scheme=MyApp`. The [live band](README.md#claude-code-live-display)
requires the bundled or standalone Mod in an interactive terminal.

## Codex

Use the [recommended Marketplace installation](README.md#codex-marketplace-installation).
In a new project session, select `xcodebug:xcodebug` in the `$` picker and ask it
to run `doctor` or `launch scheme=MyApp`. With a [manual skill](REFERENCE.md#install-the-manual-entry-point),
select `xcodebug` instead.

For the [optional live footer](README.md#codex-live-display), use Codex CLI
0.178.0 or later for stable support. In `/statusline`, select
`xcodebug_marketplace / xcodebug_ui` for Marketplace or `xcodebug / xcodebug_ui`
for manual MCP. If `quiet` advances without a new line,
use `status` and `logs captureId=<id>` in the same session to inspect that capture.
