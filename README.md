# xcodebug

## Overview

Build and install an app on a **physical iOS device** from the terminal. In an
agent session, also launch the app and read its console output
(stdout/stderr + os_log).

No jailbreak, no LLDB attach, no paid account. It uses the tooling Xcode itself
ships with:

| What Xcode's console shows | How xcodebug gets it |
|---|---|
| `print` / `NSLog` / `os_log` | `xcrun devicectl device process launch --console` |
| os_log in the console | `OS_ACTIVITY_DT_MODE=YES` on that launch |
| an app you don't want to restart | `idevicesyslog -p <PID>` for an explicit or configured `bundleId`, otherwise `-p <ProcessName>` (optional) |
| build + install | `xcodebuild` + `xcrun devicectl device install app` |

`devicectl --console` needs the app to be launched *by* it, so `launch` restarts
the app. `syslog` attaches to an already-running process instead.

| Client | Recommended installation | Entry point |
|---|---|---|
| [pi/omp extension](#piomp-extension) | Native package | `/xcodebug` |
| [Claude Code](#claude-code) | Marketplace plugin | `/xcodebug` |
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
| USB-connected physical iOS device | required for device-targeted build, install, launch and syslog; not for doctor, cleanup or feedback |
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
Press Ctrl-C to cancel an active build or install. Exit codes are `0` for a
successful install, `1` for failure, `130` for SIGINT and `143` for SIGTERM.
Set `XCODEBUG_AGENT_DIR` to use `<directory>/logs/xcodebug/` instead.
Build and pod-install logs use owner-only file permissions. Preparing a run
also restricts an existing log directory to its owner. The final `logs/xcodebug`
directory must be owned by the current user and must be a directory without a symbolic link.
See the [terminal examples](GUIDE.md#terminal-build-and-install) and
[CLI options and build product locations](REFERENCE.md#standalone-cli).

## pi/omp extension

pi and omp load `index.ts` in-process. They do not need an MCP registration
or the shared skill.

| Client | Install command |
|---|---|
| pi | `pi install npm:xcodebug` |
| omp | `omp plugin install npm:xcodebug` |

Open a new project session and run `/xcodebug doctor`.

### Pushing logs into the conversation

In native pi/omp, `push` controls whether new lines are mirrored into the session.
The MCP adapter accepts only `off`; Claude Code and Codex use `logs`/`wait`.

- `context` (default) — new lines are queued for the next turn (does not start one).
- `off` — pull with `logs`/`wait` only.
- `wake` — new lines start a turn.

Native slash-command results stay in the transcript and UI. Failed commands are queued for the next user turn and do not wake the model, including malformed arguments, preflight failures, and runtime failures. A command that completes successfully starts an analysis turn so its result can be interpreted. `push=wake` explicitly starts a turn for a valid parsed request, including when that request later fails during preflight or runtime. Malformed arguments cannot establish push intent and always remain queued.

Each push carries at most 80 lines and reports how many were omitted from that
batch. Use `match` to narrow the pushed lines, for example with
`xcodebug action=launch match=MySDK push=wake`. To recover retained evidence
omitted by a push, query `logs` with the same capture ID and an earlier cursor.
A filtered query can also search retained files for lines evicted from memory.

Native pi/omp needs only the extension, not this skill or an MCP connection.
Both hosts register `extensions: ["./index.ts"]`; `pi.skills: []` disables pi's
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

```bash
claude plugin marketplace add sublimter/xcodebug
claude plugin install xcodebug@sublimter-xcodebug --scope user
```

Open a new Claude session in the project and run `/xcodebug doctor`.
The plugin bundles the skill, MCP server, and live display Mod. Check `/plugin`
for the enabled plugin. In `/mcp`, confirm `plugin:xcodebug:xcodebug` is
connected. Native commands require the Mod command API; otherwise use the skill.

### Claude Code live display

The Marketplace plugin includes the live band. It needs Claude Code 2.1.323 or
later in an interactive terminal. For an existing manual setup, see
[special installation cases](#special-installation-cases).

#### Use and expected display

In your project session, run `/xcodebug launch scheme=MyApp`. The Marketplace
spelling `/xcodebug:xcodebug` is also supported.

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

For manual setup, `claude plugin disable xcodebug-live@skills-dir` disables the
native commands and band after reopening Claude Code; the manual skill and MCP
registration remain. Disabling the Marketplace plugin also disables its bundled
skill and MCP server.

## Codex

### Codex Marketplace installation

```bash
codex plugin marketplace add sublimter/xcodebug
codex plugin add xcodebug@sublimter-xcodebug --json
```

Open a new project session, select `xcodebug:xcodebug` in the `$` picker, and
ask for `doctor`. Confirm `source:` points to the installed plugin. Its MCP
server is named `xcodebug_marketplace` so an old manual `xcodebug` registration
cannot hide it. The plugin sets a 5400-second tool timeout, and its skill passes
the project directory as `cwd`. Direct project-scoped calls need the absolute
path of an existing directory. `restart` reuses the last launch directory.
If a symlink and `..` make the path ambiguous, pass the resolved directory.

For CocoaPods projects, start Codex from a terminal where your Ruby environment
is initialized. The Marketplace server inherits `GEM_HOME` and `GEM_PATH` when
present, so RVM-installed gems remain visible alongside the selected `pod` and
Ruby on `PATH`. Setting variables only in Codex's shell environment policy does
not forward them to MCP servers. Existing MCP processes keep their startup
environment. A new session may reuse a shared app-server daemon that still lacks
these variables. Start a fresh process from the initialized terminal (where
supported, `codex --no-daemon`), or restart the shared daemon with the correct
environment. Restarting a shared daemon can interrupt other sessions.

The [live footer](#codex-live-display-experimental) is optional. Verified with
Codex CLI 0.172.0.

Selecting this plugin in the `$` tool picker does not enable or select the live footer.
Enable `tui_extensions_statusline` and choose `xcodebug_marketplace / xcodebug_ui` in
`/statusline` (manual MCP: `xcodebug / xcodebug_ui`). The CLI options below enable and
select it for one session without changing `config.toml`.

### Long builds in Codex

The Marketplace server's 5400-second tool timeout covers the entire request,
including build, install, and launch. It applies independently of xcodebug's
one-hour build reminder and optional per-stage `timeoutSeconds`.

To raise it, run `codex mcp get xcodebug_marketplace` and copy the effective
transport into a `[mcp_servers.xcodebug_marketplace]` override in your Codex
`config.toml`. Keep the command, arguments, working directory, `env`, and
`env_vars` from the installed server. Set `tool_timeout_sec = 10800`, or choose
a budget for your project. The override requires the complete transport because
Codex replaces the server entry.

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
- **Claude Code and Codex**. To test a local checkout as a Marketplace source,
  pass its absolute path to `plugin marketplace add`. For changes that should
  run directly from the working tree, use manual MCP with Bun and the absolute
  path to `mcp/server.ts`. In Claude Code, use
  `claude mcp add --scope user xcodebug -- bun /absolute/path/to/xcodebug/mcp/server.ts`.
  In Codex, use Node.js 20 or later and run `node bin/xcodebug-setup-codex.mjs`
  from the checkout. An existing npm installation provides `xcodebug-setup-codex`.
  See the [manual entry point](REFERENCE.md#install-the-manual-entry-point) for
  the optional skill link. For the standalone Claude display Mod, link the
  checkout's `claude/` directory at
  `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/xcodebug-live` if that path is free.
  Keep the linked checkout in place, restart the client after edits, and use
  `doctor` to confirm the source path and digest.

### Migrating from manual MCP

Install and verify the Marketplace plugin before retiring the old server. Stop
old captures in the session that started them and save the old MCP entry,
including custom arguments, environment variables, and timeouts. Marketplace
installation leaves existing registrations in place.

- **Claude Code**. Confirm `plugin:xcodebug:xcodebug` in `/mcp`. If Claude
  deduplicates it against a manual server with the same command and file,
  verify the plugin in a separate Claude configuration first. Use
  `claude mcp get xcodebug` to identify the old registration and run
  `claude mcp remove --scope user xcodebug` or
  `claude mcp remove --scope local xcodebug` from the original project, as
  applicable. Check again because a local entry can hide a user entry. If
  enabled, disable the standalone Mod with
  `claude plugin disable xcodebug-live@skills-dir`.
- **Codex**. Confirm `doctor` reports the installed plugin. If the footer points
  to the old manual `xcodebug` server, change the provider to `xcodebug_marketplace`
  in the config that selects it. For the user config, you can also run
  `node "/verified/installedPath/bin/xcodebug-setup-codex.mjs" --migrate-marketplace`
  with Node.js 20 or later. Use `installedPath` from the verified installation
  JSON. The MCP `transport.cwd` can be overridden independently of that path.
  The script requires a user-enabled plugin and preserves default or custom
  providers. Use `codex mcp get xcodebug` to confirm the old user-level entry,
  then remove it with `codex mcp remove xcodebug`.

Review shared project settings with their owner before removing entries. Move
an unused manual skill symlink outside the skills directory only after checking
that no other client uses it. Open a new session and verify `doctor` again.

For rollback, disable the Claude Marketplace plugin with
`claude plugin disable xcodebug@sublimter-xcodebug --scope user` or remove the
Codex plugin with `codex plugin remove xcodebug@sublimter-xcodebug`. Restore the
saved MCP entry, skill link, and footer selection as applicable. In Claude Code,
use `claude mcp add-json --scope user xcodebug - < /path/to/saved-entry.json`
for a user entry or `--scope local` from the original project for a local entry.
Re-enable the standalone Claude Mod if you disabled it.

## Codex live display (experimental)

The optional footer requires a Codex CLI and app server that expose
`tui_extensions_statusline` and MCP status-line providers; a version number alone
does not guarantee support. Check `codex features list` and
`codex app-server daemon version` before enabling it. This integration was exercised
with Codex CLI 0.174.0; the local CLI and app server 0.175.0 also expose the feature.
Enable `features.tui_extensions_statusline` in your configuration, or pass
`--enable tui_extensions_statusline` for one session. Marketplace installation
leaves provider selection unchanged.

Only the interactive `codex` TUI draws this footer; `codex exec` does not.
The selected provider must expose `xcodebug_ui` on the same MCP connection used
for the device operation. `doctor` alone starts no operation or capture.

If your running app server is too old, finish active tasks and captures before
running `codex app-server daemon update --from-cli --yes`, then
`codex app-server daemon restart`. Opening a new TUI does not update the server.

Start a new Codex session after setup or after updating the service or MCP
server. To change providers, open `/statusline`, enter **Choose a status line
provider**, then select `xcodebug_marketplace / xcodebug_ui` for Marketplace or
`xcodebug / xcodebug_ui` for a manual installation. A project-level override of
the same MCP server name can make the provider unavailable.

Codex CLI 0.171.0 has a five-second provider-discovery deadline. In that version,
if the global MCP inventory stalls, the picker can show only the default provider
even though xcodebug is available. Specify the provider directly for one session:

```bash
# Marketplace (for manual installs, use server="xcodebug" instead)
codex --enable tui_extensions_statusline -c 'tui.status_line_provider={server="xcodebug_marketplace",tool="xcodebug_ui"}'
```

For a persistent selection, merge these keys into your existing `config.toml`
tables. For manual MCP, use `server = "xcodebug"` instead. The manual setup
script preserves a custom provider; leave it unchanged unless you intend to
replace it. `tui.status_line` controls idle fields, not the provider selection.

```toml
[features]
tui_extensions_statusline = true

[tui]
status_line_provider = { server = "xcodebug_marketplace", tool = "xcodebug_ui" }
```

See Codex's
[provider configuration](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/tui/src/app/status_line_settings.rs)
and [discovery deadline](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/tui/src/statusline_provider.rs).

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

