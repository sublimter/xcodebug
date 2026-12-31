# xcodebug

## Overview

**Run iOS apps on a physical device and capture live console logs in your coding
agent.** xcodebug builds, installs and launches the app from Pi, omp, Claude
Code or Codex. The standalone CLI builds and installs it from your terminal.

The key requirement for a source build is an **Xcode app scheme** that produces
an installable iOS `.app` for the connected device. This works for native apps
and can also work for cross-platform projects such as Flutter, React Native,
Unity and Kotlin Multiplatform once their iOS project is ready for Xcode.
See [how to choose the app scheme](GUIDE.md#choose-the-ios-app-scheme) and
[capture React Native and Flutter logs](GUIDE.md#react-native-and-flutter-logs).

xcodebug captures console output without attaching LLDB or requiring a jailbreak.

| Action | Tool |
|---|---|
| Build and install | `xcodebuild` and `xcrun devicectl device install app` |
| Start a fresh app instance with live stdout, stderr and available unified logs | `xcrun devicectl device process launch --console` with `OS_ACTIVITY_DT_MODE=YES` |
| Read system logs from an already-running app | [`syslog` via `idevicesyslog`](REFERENCE.md#syslog-attach-without-relaunching) |

| Client | Recommended installation | Entry point |
|---|---|---|
| [pi/omp extension](#piomp-extension) | Native package | `/xcodebug` |
| [Claude Code](#claude-code) | Marketplace plugin | `/xcodebug:xcodebug` or `/xcodebug` with the interactive Mod |
| [Codex](#codex) | Marketplace plugin | `xcodebug:xcodebug` in the `$` picker |
| [Terminal](#standalone-cli) | npm package | `xcodebug` |

Follow the installation steps for your client. Claude Code and Codex fetch the
plugin from GitHub through Marketplace. Put [Bun](https://bun.sh) on the client's
`PATH` to run the bundled MCP server. No separate checkout or `npm install` is
required for either Marketplace installation.
Bun fetches uncached runtime dependencies from its configured package registry
on first use.
See the [practical guide](GUIDE.md) for examples or the [reference](REFERENCE.md) for configuration, actions, and log retention.

### Storage cleanup

xcodebug keeps logs, verified `.app` snapshots and Xcode build caches in its
private agent directory. Cleanup runs in the background after successful work,
at most once a day per storage root. Low disk space permits an hourly retry;
cache scans do not block log reads. Incomplete or timed-out scans retry at most
hourly across sessions without being stamped as successful. Manual cleanup
bypasses these gates, and explicit stop or busy work can be retried immediately.

Inspect without deleting:

```text
/xcodebug cleanup
/xcodebug cleanup scope=cache
```

Apply only when deletion is intended:

```text
/xcodebug cleanup apply=true
/xcodebug cleanup scope=products apply=true
```

Omitting `scope` inspects all three categories. Preview writes and deletes
nothing; the report separates eligible bytes from bytes actually removed.
The standalone CLI supports
`xcodebug cleanup [--scope logs|products|cache] [--apply]`.

Cleanup retains active captures and their rotated logs, pending command/crash
evidence, referenced App products and build logs, and active build/install
locks. Unreferenced build/pod logs expire after 14 days; other logs after 30
days. Above 2 GiB of capture logs, idle segments older than 24 hours may be
reclaimed. Marked, unreferenced products require a dead owner and 24 hours of age.
Caches expire after 30 days or, above 20 GiB, evict eligible entries older than
72 hours toward 16 GiB. Cache eviction can make the next compilation slower.
Accounting uses allocated filesystem blocks, not sparse-file logical lengths;
shared filesystem blocks mean reported bytes are not guaranteed free space.

Cleanup only operates on the current client's private xcodebug storage root.
It does not follow symlinks, touch external DerivedData or project `Pods`, or
remove apps from the phone. See the [safe cleanup policy](REFERENCE.md#storage-cleanup)
for retained metadata, byte counters and busy operations.

### Requirements

| Need | Why |
|---|---|
| macOS + Xcode (command-line tools) | only Xcode/device actions: `xcodebuild`, `xcrun devicectl` |
| USB-connected physical iOS device | required for device-targeted build, install, launch and syslog. Enable Developer Mode when required. |
| App signing for the selected device | Xcode must be able to sign the app for installation. A prebuilt `.app` must already be signed for the device. |
| `idevicesyslog` from libimobiledevice | optional; only `syslog` and the dual-channel safety net |
| Git | Git-backed Marketplace downloads and project change detection |
| CocoaPods | optional; only projects with a `Podfile` |
| Bun | standalone CLI and MCP server |
| GitHub CLI (`gh`) | only for `feedback`; authenticate with `gh auth login --hostname github.com` |

The agent tool's `action=doctor` reports the Xcode toolchain, capture tools, active
configuration, log directory, loaded package version, source path and source digest.

Shared configurations can stay installed on Linux/Windows. Xcode/device actions
return `unsupported_platform` before project discovery; `doctor`, feedback and
local controls remain available. The execution host's OS is checked, not the
client's OS. Commands require `/bin/sh`; Windows returns `unsupported_shell`.
An explicit `stop` still completes cleanup before rejecting its appended command.
See [host availability](REFERENCE.md#host-availability) for action coverage.

## Standalone CLI

For a build and install while your agent and the Xcode GUI are closed, install
the npm package with Bun on `PATH`. Connect a physical iOS device over USB before
running the project command.

```bash
npm install -g xcodebug@latest
cd /path/to/ios-project
xcodebug
```

The command reads `.xcodebug.json` when available and discovers the project
target and device from the current directory.
It checks the current inputs, builds only when needed, installs the verified App,
and exits. Matching saved products can be reused in a new session. Open the
installed app on the device when ready. For AI log debugging, use your client's
in-session xcodebug entry point to launch or attach a capture.

To install your own checkout, run `npm install -g .` from the xcodebug repository.

Use `xcodebug --scheme MyApp --device "My iPhone"` to select a target explicitly.
`xcodebug --help` lists the available options. The command prints the build and
install results and saves build logs under `~/.xcodebug/cli/logs/xcodebug/`.
Press Ctrl-C to cancel a build, install or cleanup. The CLI exits with `0` on
success, `1` on failure, `130` on SIGINT and `143` on SIGTERM.
Set `XCODEBUG_AGENT_DIR` to use `<directory>/logs/xcodebug/` instead.
Build and pod-install logs use owner-only file permissions. Preparing a run
also restricts an existing log directory to its owner. The final `logs/xcodebug`
directory must be owned by the current user and must be a directory without a symbolic link.
See the [terminal examples](GUIDE.md#terminal-build-and-install) and
[CLI options and build product locations](REFERENCE.md#standalone-cli).

## pi/omp extension

pi and omp load xcodebug in-process. They do not need an MCP registration
or the shared skill.

| Client | Install command |
|---|---|
| pi | `pi install npm:xcodebug` |
| omp | `omp plugin install npm:xcodebug` |

Open a new project session and run `/xcodebug doctor`.

In the pi terminal, you can keep typing during a build, launch or wait.
The status bar shows Pod installation, build and app installation progress.
Use `/xcodebug status` to inspect captures, line counts and log paths.
`/xcodebug stop` cancels active and queued work and stops all captures.
Use `/xcodebug stop device=<udid>` to stop captures on one phone only.
Ordinary actions run in order. In the pi terminal, a `wait` or `logs` queued
while `launch`, `restart` or `syslog` starts a capture uses that capture for
the selected device. If startup fails, dependent reads fail and skip any
attached command. Reads for other devices stay independent. Pass `captureId`
to read a specific earlier run.
Wait for the final result before relying on a build or launch having succeeded.

### Pushing logs into the conversation

In native Pi/omp, `push` controls how xcodebug streams captured lines into the
conversation. Claude Code and Codex use [MCP log reads and live displays](REFERENCE.md#mcp-logs-and-display).

- `context` (default) — new lines are queued for the next turn (does not start one).
- `off` — pull with `logs`/`wait` only.
- `wake` — new lines start a turn.

The pi terminal shows each completed slash command in the transcript. Ordinary
results and failures do not start a model turn. Other native hosts queue them
for the next user turn. A successful command appended to an action starts an
analysis turn. A standalone `/xcodebug await command="..."` does not start one by default.
`push=wake` also starts a turn for a valid parsed request, even on failure.
Malformed arguments cannot establish push intent and never wake the model.

Each push carries at most 80 lines and reports how many were omitted from that
batch. Use `match` to narrow the pushed lines, for example with
`xcodebug action=launch match=MySDK push=wake`. To recover retained evidence
omitted by a push, query `logs` with the same capture ID and an earlier cursor.
A filtered query can also search retained files for lines evicted from memory.

Native pi/omp needs only the extension, not this skill or an MCP connection.
pi loads `pi.ts` and omp loads `index.ts`. `pi.skills: []` disables pi's
package skill loading. The shared skill lives under `mcp/skills/`, outside the
root `skills/` directory that omp scans independently of manifest fields.
Native `/xcodebug` runs
the registered extension handler directly; it does not ask the model to select
a skill. A normal model tool call uses the registered native `xcodebug` tool.
If pi/omp also discovers the shared user-level skill through `.agents/skills`
or `.claude/skills`, its instructions select that native tool before MCP.
This shared-skill selection is model-driven, not a substitute for the native
command's deterministic dispatch. The extension must be installed, enabled and
loaded in the session; explicitly disabling it is not overridden.

## Claude Code

### Claude Code Marketplace installation

We recommend the Marketplace plugin. It bundles the skill, MCP server and
live display Mod. Put Git and [Bun](https://bun.sh) on `PATH`. If you already
registered `xcodebug` manually or linked the standalone Mod, read the
[migration steps](#migrating-from-manual-mcp) before switching.

```bash
claude plugin marketplace add sublimter/xcodebug
claude plugin install xcodebug@sublimter-xcodebug --scope user
```

Restart Claude Code in the project. Check `/plugin` for the enabled plugin and
`/mcp` for a connected `plugin:xcodebug:xcodebug`. Run `/xcodebug:xcodebug doctor`
and check that `source:` points to the installed plugin. The namespaced command
also works through the bundled skill when the Mod command API is unavailable.
Skip the manual MCP registration, skill link and standalone Mod for this client.

### Claude Code live display

The Marketplace plugin includes the live band. It needs Claude Code 2.1.323 or
later in an interactive terminal. For an existing manual setup, see
[special installation cases](#special-installation-cases).

#### Use and expected display

With the Marketplace plugin, run `/xcodebug:xcodebug launch scheme=MyApp`.
The interactive Mod and the manual skill also accept `/xcodebug launch scheme=MyApp`.

In an interactive terminal with the Mod command API, explicit slash commands
run directly on the existing MCP connection, without a model turn while the
operation is pending. The Mod keeps showing progress if Claude moves the call
to the background; it does not print the handoff notice as a completed result.
Once a short action completes successfully, its result is shown and one analysis
turn is queued. Errors and `stop`/`terminate` results are shown directly. Claude
delivers background tasks' final results through its normal task notifications.
`/xcodebug stop` can cancel a pending operation once Claude dispatches it.
During a model turn, Claude can queue the skill command until the turn ends.
The Mod does not read or clear the input draft.

Natural-language requests, non-interactive `claude -p` sessions and clients
without the Mod command API still use the skill. When the connected server
does not advertise `xcodebug_command`, an existing skill stays in control. A
Mod-only installation instead reports the missing tool and how to reconnect
or update. The Mod never starts another server or retries a dispatched action.
Backend and client timeouts are unchanged by this command route.

The Mod shows the current phase and elapsed time in one row above the prompt
during build, install and launch. Once capture starts, that row shows capture
status until App logs arrive. The band then shows the latest four App log lines.
If you collapse the band in the terminal, progress moves to the prompt hint.
Bridge reconnect diagnostics remain available through `logs`.

The band refreshes once a second between and during turns, then clears when no
operation or capture is running. When the Mod starts, it checks the current
MCP connection once and resumes polling if there is active work. A new Claude
session does not inherit an old server's captures. Read-only and cleanup model
tool calls do not start polling unless they carry a `command`. A native command
checks the display once and keeps polling only while work remains. Build progress shows
the selected scheme and observed Xcode activity. Use `logs` or `wait` to give
the model log evidence.

The Mod calls the read-only `xcodebug_ui` tool on the existing connection once
when a display starts. That in-memory read bypasses the action queue, so a
build or `wait` cannot block it. A tool call runs the session's `PreToolUse`
and `PostToolUse` hooks, so the reads after it come from a file instead: the
server keeps the same snapshot in `~/.xcodebug/ui/<pid>.json`, names it in the
`xcodebug_ui` answer and removes it when it exits; one left by a server that
was killed is removed by the next server to start. Each call that starts a
display asks the server again, as does a file that is missing or stops
changing; with an older server that names no file the Mod calls the tool on
every read. After three failed reads in a row it
stops and clears the band until the next such call. Reading does not change the
active capture or log cursors. Request progress ends when the backend request
settles, not when the client returns a background acceptance. No second server
is started. The Mod leaves an
existing statusLine alone;
Codex does not load this Claude-only Mod.

#### If the band is missing

1. In `/plugin`, check `xcodebug@sublimter-xcodebug` for Marketplace or
   `xcodebug-live@skills-dir` for manual setup. Check the Errors tab if it did
   not load. Safe mode, disabled Mods or hooks, and managed settings can block it.
2. In `/mcp`, check `plugin:xcodebug:xcodebug` for Marketplace or `xcodebug` for
   manual setup. If the manual server lacks `xcodebug_ui`, inspect its path with
   `claude mcp get xcodebug`; the adapter may be out of date.
3. Run `/xcodebug status` in that session. The band opens when there are App logs
   to show. If the Mod command API is unavailable, use the Marketplace skill's
   `/xcodebug:xcodebug status`, or the linked `/xcodebug` skill for manual setup.
4. After updating the plugin, server, or Mod, restart Claude Code. Reloading
   the plugin files does not restart an existing MCP server. `claude -p`
   sessions do not draw the band.

For a manual installation, `claude plugin disable xcodebug-live@skills-dir`
disables the standalone Mod after restarting Claude Code. The manual MCP server
and any separately linked skill remain. Disabling the Marketplace plugin also
disables its bundled skill and MCP server.

## Codex

### Codex Marketplace installation

We recommend installing xcodebug from the Codex Marketplace. The plugin bundles
both the skill and the `xcodebug_marketplace` MCP server. If you use a manual
server, [save your existing settings](#migrating-from-manual-mcp) before switching.

For a new installation, put Git and [Bun](https://bun.sh) on `PATH`. Skip the
first command if you already added this marketplace. Save `installedPath` from
the second command. If the plugin is already installed, go straight to verification.

```bash
codex plugin marketplace add sublimter/xcodebug
codex plugin add xcodebug@sublimter-xcodebug --json
```

This installation needs no separate npm package or skill link. Running
`xcodebug-setup-codex` without arguments can register a second MCP server and
change your footer settings.

Open a new project session, select `xcodebug:xcodebug` in the `$` picker, and
ask for `doctor`. Check that `source:` points to the saved `installedPath`.
For an existing installation, check `codex plugin list --marketplace sublimter-xcodebug --json`
for an enabled installed plugin. Without a server override, the `source:` directory
reported by the Marketplace server is the installed plugin directory. If you
cannot verify that path, use `/statusline` for migration and skip the helper.

For the optional [live footer](#codex-live-display), we recommend Codex CLI
**0.178.0 or later**. Open `/statusline` and select
`xcodebug_marketplace / xcodebug_ui` under **Choose a status line provider**.

The plugin sets a 5400-second tool timeout, and its skill passes
the project directory as `cwd`. Direct project-scoped calls need the absolute
path of an existing directory. `restart` reuses the last launch directory.
If a symlink and `..` make the path ambiguous, pass the resolved directory.

Leave `XCODEBUG_AGENT_DIR` unset to store MCP data under `~/.xcodebug`. If you
set it in the Marketplace server's environment, use an absolute path outside
Codex's replaceable plugin cache. An empty or relative value prevents startup.
See [MCP logs and display](REFERENCE.md#mcp-logs-and-display).

For CocoaPods projects, start Codex from a terminal where your Ruby environment
is initialized. The Marketplace server inherits `GEM_HOME` and `GEM_PATH` when
present, so RVM-installed gems remain visible alongside the selected `pod` and
Ruby on `PATH`. Setting variables only in Codex's shell environment policy does
not forward them to MCP servers. Existing MCP processes keep their startup
environment. A new session may reuse a shared app-server daemon that still lacks
these variables. Start a fresh process from the initialized terminal (where
supported, `codex --no-daemon`), or restart the shared daemon with the correct
environment. Restarting a shared daemon can interrupt other sessions.

### Long builds in Codex

The Marketplace server's 5400-second tool timeout covers the entire request,
including build, install, and launch. It applies independently of xcodebug's
one-hour build reminder and optional per-stage `timeoutSeconds`.

To raise the timeout, check which configuration supplies the server first.
`codex mcp get xcodebug_marketplace --json` shows the effective transport and
may contain secrets. The plain-text output masks values and combines `env`
with `env_vars`. Never copy a project or profile's transport into user settings.

- If a project or profile overrides the server, review its timeout in that
  scope with its owner. A user-level change may have no effect there.
- To change an existing `[mcp_servers.xcodebug_marketplace]` entry in your
  user `config.toml`, update only `tool_timeout_sec`.
- For a new user override, inspect the JSON outside any project, without a
  profile override. Compare `command`, `args`, `env` and `env_vars` with
  `mcp/codex.json` in the verified plugin installation. Its `cwd` of `.` means
  the plugin directory. Check that the effective `cwd` resolves to that directory.
  If the source or values differ, resolve the discrepancy before proceeding.
- Codex replaces the entire server entry. In the new user table
  `[mcp_servers.xcodebug_marketplace]`, set `command`, `args`, the absolute
  `cwd`, `env` and `env_vars` from the verified transport. Keep literal `env`
  values separate from `env_vars` names. Set `tool_timeout_sec = 10800` or
  choose a budget for your project.

If you already have this override from an older installation, plugin updates do
not add new fields to it. Preserve your existing values. If `env_vars` is absent,
add it inside the existing `[mcp_servers.xcodebug_marketplace]` table:

```toml
env_vars = ["GEM_HOME", "GEM_PATH"]
```

If `env_vars` already exists, append the two names to its existing list without
duplicating them or adding a second TOML key. For example, keep `DEVELOPER_DIR`:

```toml
env_vars = ["DEVELOPER_DIR", "GEM_HOME", "GEM_PATH"]
```

Do not create an override just to forward these variables; without an override,
the Marketplace server already declares them. Verify the effective entry with
`codex mcp get xcodebug_marketplace --json` before starting a fresh process as
described above.

## Special installation cases

### Local development or manual MCP

- **pi/omp**. Pi supports project scope with `-l` and an editable checkout with
  `pi install /absolute/path/to/xcodebug`. For local development with omp, put
  the extension under `<agentDir>/extensions/xcodebug/`. When upgrading from
  `xcodebug-extension`, remove the old package first with
  `pi remove npm:xcodebug-extension` or `omp plugin uninstall npm:xcodebug-extension`.

For Claude Code or Codex, you can test a local Marketplace source by replacing
`sublimter/xcodebug` in the marketplace add command with the checkout's absolute
path. To run directly from a checkout or maintain a legacy npm installation,
use the manual instructions below for that client only. Keep the source in place
and restart the client after changes. Check `doctor` for the loaded path and digest.

For either manual server, put Bun on `PATH` and set `XCODEBUG_DIR="$PWD"` from
inside the xcodebug checkout or `XCODEBUG_DIR="$(npm root -g)/xcodebug"` for an
existing global npm installation. Run the registration command in the same shell.

#### Manual Claude Code server

In the project, check `claude mcp get xcodebug` first. Only add a missing server.

```bash
test -f "$XCODEBUG_DIR/mcp/server.ts" &&
  claude mcp add --scope user xcodebug -- bun "$XCODEBUG_DIR/mcp/server.ts"
```

Use `--scope local` from the project instead if only that project should use it.
The [manual skill and standalone Mod](REFERENCE.md#install-the-manual-entry-point)
are separate options. The skill provides `/xcodebug` for model-driven calls.
The Mod adds direct commands and the live band in supported interactive terminals.
Both use the manual `xcodebug` connection. Check it in `/mcp` after restarting.

#### Manual Codex server

Check `codex mcp get xcodebug` and the global `[mcp_servers.xcodebug]` entry
before adding a server. Only run this command for a new manual registration.

```bash
test -f "$XCODEBUG_DIR/mcp/server.ts" &&
  codex mcp add xcodebug -- bun "$XCODEBUG_DIR/mcp/server.ts"
```

This registers the server only. You can [link the skill](REFERENCE.md#install-the-manual-entry-point)
for the `$` picker and select `xcodebug / xcodebug_ui` in `/statusline`.

Alternatively, the legacy setup helper registers a missing `xcodebug` server
and supplies a 5400-second timeout if none is configured. It keeps an existing
registration even if it points elsewhere.

If the helper detects Codex CLI 0.171.0 or later, it enables
`features.tui_extensions_statusline` even if you explicitly disabled it.
It also selects `xcodebug / xcodebug_ui` when the user provider is absent or
`default`, preserving custom providers. On older versions or if version
detection fails, the helper leaves both footer settings unchanged. Registration
and timeout setup still apply.

If you want those changes, use Node.js 20 or later to run
`node bin/xcodebug-setup-codex.mjs` from the checkout or `xcodebug-setup-codex`
from a global npm installation.

### Migrating from manual MCP

Migrate one client at a time. Stop old captures in the session that started
them. Save the manual MCP entry privately, including its scope, arguments,
environment and timeouts. Record any skill links, standalone Mod and footer
selection. Installing the plugin leaves these in place.

#### Claude Code migration

1. In the original project, run `claude mcp get xcodebug` and check the scope.
   A local entry can hide a user entry. Open Claude's active configuration file
   (normally `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` with a custom
   configuration directory). For user scope, copy the object at `mcpServers.xcodebug`.
   For local scope, copy `projects["<absolute project path>"].mcpServers.xcodebug`.
   Save just that object in a private `entry.json` outside the repository. The
   output of `claude mcp get` cannot be used as the JSON backup. For project
   scope, coordinate changes to `.mcp.json` with its owners.

   Check `/plugin` for the standalone `xcodebug-live@skills-dir` Mod.
   If enabled, disable it with
   `claude plugin disable xcodebug-live@skills-dir` to avoid two handlers for
   `/xcodebug`.
2. [Install the Marketplace plugin](#claude-code-marketplace-installation).
   Verify `plugin:xcodebug:xcodebug` and `/xcodebug:xcodebug doctor` before
   removing the manual server. If both registrations run Bun with the same
   `server.ts` path, Claude can list only the manual `xcodebug` server. In that
   case, first verify the plugin in a separate Claude configuration without
   the manual entry. A `Not checked` result in an untrusted folder does not
   confirm a connection.
3. Remove only the entry you saved. For user scope, run
   `claude mcp remove --scope user xcodebug`. For local scope, run
   `claude mcp remove --scope local xcodebug` from the original project.
   Check `claude mcp get xcodebug` again before acting on any remaining entry.
   Restart Claude Code and confirm `plugin:xcodebug:xcodebug` is connected in
   `/mcp` in the original project.

#### Codex migration

1. [Install or verify the Marketplace plugin](#codex-marketplace-installation).
   Run `doctor` through `xcodebug:xcodebug`. If you have a server override,
   `transport.cwd` and `source:` can point elsewhere. Use only a verified
   plugin directory for the optional helper below.
2. Check `status_line_provider` under `[tui]` in the user file
   `${CODEX_HOME:-$HOME/.codex}/config.toml` even if the current footer shows
   another provider. A project or profile can hide a user selection that other
   projects still use. Review project and profile settings separately, including
   other projects that rely on the global manual server.

   Replace `xcodebug / xcodebug_ui` with `xcodebug_marketplace / xcodebug_ui`
   in each affected scope. Preserve the default and unrelated custom providers.
   For a user selection, use `/statusline` in a session without overrides or
   update the [user configuration](#codex-live-display) directly.

   Alternatively, to migrate just the user selection with Node.js 20 or later,
   set `installedPath` to the verified plugin directory from step 1 and run
   this command from the original project.

   ```bash
   node "$installedPath/bin/xcodebug-setup-codex.mjs" --migrate-marketplace
   ```

   This mode only changes a matching manual provider in the user configuration.
   It requires the plugin to be enabled at user level and the bundled server to
   be enabled. It refuses to migrate when a project or profile overrides the
   selection or when `xcodebug_marketplace` is overridden, including for
   [long builds](#long-builds-in-codex). If the helper refuses to migrate:

   - Keep a user-level timeout override and try `/statusline`.
   - If the project overrides the server, plugin or marketplace, Codex may hide
     the provider. Resolve the override with the project owner first.
   - If a project or profile selects the old provider, change it in that scope.

   Verify the user selection in a session without overrides and check the
   original project separately. Keep the global manual server if any known
   configuration still references it or if you could not verify the switch.

3. `codex mcp get xcodebug` shows the effective registration. The command
   `codex mcp remove xcodebug` edits only the global configuration. Before
   running it, confirm that `[mcp_servers.xcodebug]` in
   `${CODEX_HOME:-$HOME/.codex}/config.toml` is the manual entry you saved.
   If the entry exists only in a project or profile, review that file separately
   and skip the global removal command.

#### Verify or roll back

Move an unused manual skill link outside the skills directory only after checking
that no other client uses it. Restart the client and verify `doctor` again.

If you need to return to the manual installation, roll back only the affected client.

- **Claude Code**. Disable the bundled plugin with
  `claude plugin disable xcodebug@sublimter-xcodebug --scope user`. Restore a
  removed user entry with `claude mcp add-json --scope user xcodebug - < "$backup"`,
  where `backup` is the absolute path to the private `entry.json` you saved.
  For a local entry, use `--scope local` from the original project. If you disabled the standalone
  Mod, re-enable it with
  `claude plugin enable xcodebug-live@skills-dir`.
- **Codex**. Before uninstalling, check for `[mcp_servers.xcodebug_marketplace]`
  overrides in your user, project and profile settings. Back up any entry that
  depends on the plugin cache and remove it from its original scope with the
  owner's agreement. Leave independent servers alone. Restore the manual server,
  timeout and previous footer selection in their original scopes. Then run
  `codex plugin remove xcodebug@sublimter-xcodebug` to uninstall the plugin and
  remove its cache.

Restore any skill links you moved, restart the client and check the manual
connection with `doctor`.

## Codex live display

The live footer is optional and appears only in the interactive `codex` TUI.
`codex exec` does not draw it. Run `codex --version` to check your CLI version.
The requirements below apply only to the footer.

| Codex CLI | Custom MCP status line support | What to do |
|---|---|---|
| [0.178.0](https://github.com/openai/codex/releases/tag/rust-v0.178.0) and later (recommended) | Stable and enabled by default for local sessions | Select a provider in `/statusline`. |
| [0.171.0](https://github.com/openai/codex/releases/tag/rust-v0.171.0) through 0.177.x | Experimental and off by default | Start a session with `codex --enable tui_extensions_statusline`, then select a provider in `/statusline`. |
| Earlier than 0.171.0 | No supported custom MCP footer | Upgrade Codex to use the footer. |

The connected app server must also support custom providers. Its explicit settings
and administrator policies take precedence over the CLI defaults.

Marketplace installation preserves your provider selection, including one saved
during the preview. If you have no selection, Codex uses its built-in footer.
Choosing a skill in the `$` picker has no effect on the footer.

Open `/statusline`, then **Choose a status line provider**. Select
`xcodebug_marketplace / xcodebug_ui` for Marketplace or `xcodebug / xcodebug_ui`
for a manual installation. Select **Default status line** to return to the
built-in footer.

The provider must use the same MCP connection as the device operation. Start a
new session after installing the plugin or updating its MCP server. `doctor`
alone starts no operation or capture.

If you manage `config.toml` directly, add or update `status_line_provider` in
the existing `[tui]` table. For manual MCP, use `server = "xcodebug"` instead.
`tui.status_line` controls the fields shown while idle.

```toml
[tui]
status_line_provider = { server = "xcodebug_marketplace", tool = "xcodebug_ui" }
```

On Codex CLI 0.171.0 through 0.177.x, persistent setup also requires
`tui_extensions_statusline = true` in the `[features]` table. Merge the setting
into the existing table if present. On 0.178.0 and later, the default is on.

### If the provider is missing

- Check `tui_extensions_statusline` in `codex features list`. The stage (such as
  `stable`) describes maturity. The last column shows whether the feature is
  enabled for this CLI invocation. If it reads `false`, check for an explicit
  setting or policy before changing the configuration.
- For Marketplace, check `codex mcp get xcodebug_marketplace --json`. Project
  overrides of the server, plugin or marketplace can prevent provider discovery.
- If you use a shared local daemon, try `codex --no-daemon` where supported.
  Compare the CLI and running server versions with `codex app-server daemon version`.
  A missing control socket does not establish that the daemon is outdated.
  If the daemon is too old and the local CLI supports the footer, finish active
  tasks and captures before replacing the shared daemon. The command
  `codex app-server daemon update --from-cli` copies and pins the local CLI
  package. Review the prompt before confirming, then restart the daemon with
  `codex app-server daemon restart` if needed.
- Codex CLI 0.171.0 has a [five-second discovery deadline](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/tui/src/statusline_provider.rs).
  If the picker times out on that version, select the provider for one session
  with `codex --enable tui_extensions_statusline -c 'tui.status_line_provider={server="xcodebug_marketplace",tool="xcodebug_ui"}'`.

### Reading the footer

The footer shows xcodebug's operation or one running capture's line count and
latest log line, including between tool calls. The count is per capture, not a
total across channels. A new `launch` or `syslog` that replaces a capture for
the same app starts a new count.

If elapsed time and `quiet Ns` advance while the count and latest line stay
unchanged, the footer is refreshing but that capture has no new lines to show.
This does not distinguish app silence from a stalled bridge. In the **same
Codex session**, use `action=status` to identify the running capture and
`action=logs captureId=<id>` to inspect what it received. A new session does
not inherit the live capture.

When no operation or capture remains, the footer restores the configured
`model-with-reasoning`, `current-dir`, `context-remaining`, and `fast-mode`
content from Codex's current statusline snapshot, in order. Unavailable
context usage or tier information is omitted rather than guessed.
The provider stays selected; xcodebug does not rewrite global settings at each
start or stop. Codex does not delegate to its native default renderer, so other
built-in items and styling are not mirrored. Clients that do not supply a
statusline snapshot receive empty idle content. The footer does not stream
logs into the model; use `action=logs` or `action=wait` for log evidence.
Long status text is shortened in the footer without changing the command or
its output.

