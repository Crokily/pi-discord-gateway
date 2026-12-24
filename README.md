<p align="center">
  <img src="https://img.coly.cc/obs-img/2025/10/a3a76006fd9279cc3559b6854f9335fc.png" width="600" alt="piscord">
</p>

<h1 align="center">Piscord</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/piscord"><img src="https://img.shields.io/npm/v/piscord" alt="npm version"></a>
  <img src="https://img.shields.io/npm/l/piscord" alt="license">
  <img src="https://img.shields.io/node/v/piscord" alt="node version">
  <img src="https://img.shields.io/badge/platform-linux%20%7C%20macos%20%7C%20windows-blue" alt="platform">
</p>

A lightweight Discord gateway for [pi coding agent](https://github.com/badlogic/pi-mono). SQLite-backed queue, per-channel session isolation, crash recovery, abort support. One command to set up, runs as a daemon, never drops a message.

**Latest release:** see the npm version badge above and [Changelog](./CHANGELOG.md) for details.

```bash
pnpm add -g piscord
piscord setup                 # interactive wizard -- walks you through everything
```

That's it. The setup wizard checks prerequisites, asks for your Discord bot token, lets you pick a channel policy, and optionally installs + starts a background service. Your bot is live in under a minute.

## Prerequisites

- **Node.js** ≥ 20
- **Linux, macOS, or Windows**
- **[pi](https://github.com/badlogic/pi-mono)** ≥ 0.74.0 installed and on `PATH`, with login completed (`~/.pi/agent/auth.json`)
- **Discord bot token** — [create one here](https://discord.com/developers/applications)
  - Enable **Message Content Intent** under Privileged Gateway Intents
  - Bot permissions: `Send Messages`, `Read Message History`, `View Channels`, `Attach Files`, and `Manage Webhooks` when activity monitoring is used

## Features

- **Bridges to your existing `pi`** — shells out to the `pi` binary and reuses your login + model access
- **Per-channel sessions** — each Discord channel gets its own persistent conversation history
- **Per-channel working directories** — optionally override `PI_CWD` for specific channels without changing the global default
- **Channel access policy** — `open` (all channels), `open-trigger` (all channels, @mention required), or `allowlist` (manual registration only)
- **SQLite message queue** — survives crashes, auto-recovers stuck messages
- **Live assistant messages** — posts each completed Pi assistant turn before subsequent tool calls finish
- **Native steering** — messages sent while Pi is working steer the active run before its next model turn
- **Concurrency control** — per-channel serial processing + configurable global limit
- **DM auto-registration** — direct messages work out of the box
- **Discord slash commands** — `/pi status`, `/pi model`, `/pi thinking`, `/pi new`, `/pi stop`
- **Abort command** — `/pi stop` terminates the running task and clears queued messages
- **Attachment relay** — Discord file uploads are downloaded and passed to `pi` by local path so agents can inspect or convert any supported file type without flooding context
- **Message and file sending** — `piscord send` lets pi send plain text, files, or both to any Discord channel
- **Scheduled tasks** — cron or one-time tasks that trigger pi sessions on schedule
- **Archive auto-cleanup** — archived sessions are cleaned up after a configurable retention period
- **Cross-platform** — runs on Linux, macOS, and Windows with platform-aware defaults
- **Typing indicators** — shows "bot is typing" while `pi` processes
- **Message splitting** — handles Discord's 2000-character limit automatically
- **Daemon management** — systemd on Linux, launchd on macOS
- **Platform-aware paths** — XDG on Linux, `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows

## How It Works

```
Discord ──discord.js──→ Gateway ──pi subprocess──→ Pi Agent
                           │                          │
                         SQLite                  Session dirs
                      (message queue)           (per channel)
```

The gateway **does not embed or replace `pi`**. It finds and runs your installed `pi`:

1. **Binary discovery** — uses `PI_BIN` config or finds `pi` in `PATH`
2. **Auth reuse** — `pi` reads its own `~/.pi/agent/auth.json` when invoked
3. **Model catalog** — the gateway imports the pi SDK to populate slash command autocomplete
4. **Invocation** — each channel run uses Pi's JSONL RPC mode for live events and steering

While Pi is working in a channel, another Discord message in that channel is sent immediately through Pi's native `steer` queue. All messages accepted during the same assistant turn are delivered together before one next model turn, regardless of the interval between their arrival times. Piscord persists Pi's global `steeringMode` as `all`, so interactive Pi sessions use the same grouping behavior. Assistant text is posted to Discord at each `message_end` event instead of being reduced to the final print-mode response.

## Channel Policy

During setup you pick one of three policies. This controls how the bot interacts with server channels:

| Policy         | Behavior                                                               |
| -------------- | ---------------------------------------------------------------------- |
| `open`         | All guild channels auto-register on first message. No @mention needed. |
| `open-trigger` | All guild channels auto-register, but only respond when @mentioned.    |
| `allowlist`    | Only manually registered channels are active.                          |

- DMs always auto-register when `AUTO_REGISTER_DMS=true` (the default).
- Use `EXCLUDED_CHANNELS` to block specific channels from auto-registration in `open` / `open-trigger` mode.

If you chose `allowlist`, register channels manually:

```bash
piscord register 123456789012345678 "my-server #general" --no-trigger
piscord register 123456789012345678 "my-server #general" --cwd /srv/repos/app
```

Re-running `piscord register` with `--cwd` updates that channel's working directory override. If no override is set, the gateway uses the global `PI_CWD`.

## Slash Commands

The gateway registers a global `/pi` command on Discord:

| Subcommand          | Description                                                                             |
| ------------------- | --------------------------------------------------------------------------------------- |
| `/pi secret`        | Save a secret file on the gateway host (owner only)                                     |
| `/pi status`        | Show model, thinking, working directory, session info, token usage                      |
| `/pi model`         | Set the channel's model (autocomplete from pi's available models)                       |
| `/pi reset-model`   | Clear the channel's model override                                                      |
| `/pi thinking`      | Set model-specific thinking (through max); default clears the override                  |
| `/pi new`           | Start a fresh session for this channel                                                  |
| `/pi stop`          | Abort the current task and clear queued messages                                        |
| `/pi reload`        | End this channel's Pi after its current work; next message uses the configured `PI_BIN` |
| `/pi webhook`       | Send this channel's Pi activity trace to a selected Discord channel                     |
| `/pi webhook-clear` | Disable monitoring and delete this channel's managed webhook                            |

`/pi model` reads the catalog from the configured `PI_BIN`, so it stays in sync when pi adds or removes models. It also honors pi's `enabledModels` setting (configured through `/scoped-models`), including model order and glob patterns. If no scope is configured, it shows all available models.

### Saving a secret file

Set `DISCORD_OWNER_ID` to **one trusted Discord user ID**. This grants file write and replacement privileges anywhere the gateway account can write. Missing or invalid IDs disable the command. The gateway checks the configured ID on every command, submission and button click. Roles and server ownership do not grant access.

Run `/pi secret` in a trusted registered channel or DM. In the modal, enter an absolute POSIX file path or `~/` path on the gateway host, then paste the value. The field is not masked and Discord handles the submission. The gateway writes the received UTF-8 text exactly, including whitespace and line breaks. It creates private directories (`0700`) and files (`0600`), rejects symlink targets and requires private confirmation before replacing a regular file. Use a trusted local directory without symlink components. The gateway writes and closes a private (`0600`) temporary file in the same directory, then rechecks the destination before atomically replacing a confirmed file. A write failure leaves the original intact, removes the temporary file and skips agent notification. A process crash can leave a private temporary file behind.

Status is ephemeral. Opening another modal invalidates the previous request. The modal expires after five minutes; overwrite confirmation keeps the value only in memory for up to 60 seconds. The gateway queues only the absolute path and an instruction not to display the contents. **Keep secrets out of the path:** the path can appear in history and monitoring. The instruction does not sandbox the agent or prevent other processes running under the same account from reading the file.

### Per-channel activity webhooks

Run `/pi webhook channel:#monitoring` in a registered source channel to create a managed Discord webhook in the selected destination channel. Each source channel has an independent mapping. The trace includes consumed user prompts, completed assistant text and thinking, tool names/completion status, retry/compaction notices, and run lifecycle events. It also follows nested Pi session transcripts and forwards completed child/subagent assistant turns even when an asynchronous child finishes after the parent RPC invocation has settled. Existing child transcript history is baselined when monitoring starts or is re-enabled and is not replayed.

Managed monitoring follows the practical output of the standalone `peeko-log.sh` session formatter: tool starts include a bounded argument preview and tool completions include a bounded result/output preview, including subagent completion and status text. Arbitrary details, encrypted thinking signatures, and raw transcript records remain omitted. All free-form previews are bounded and common credential patterns are redacted, and streaming token deltas are omitted to avoid webhook spam.

Nested transcript scanning is admission-bounded to 256 monitored source channels and 512 child transcripts per source in one gateway process. Existing admissions remain stable until their route or file disappears, preventing overload from causing history replay; additional routes/files are admitted when capacity becomes available. Polling also uses global and per-channel work budgets with round-robin continuation, so a large session tree or tiny-record flood cannot monopolize one event-loop tick.

Only members with Discord's **Manage Webhooks** permission can configure or clear monitoring. To configure it, both the caller and the bot need **View Channel** and **Manage Webhooks** in the selected destination. Responses are ephemeral, webhook tokens are stored in the gateway SQLite database and never displayed, and forwarded content disables Discord mentions.

Use `/pi webhook-clear` in the source channel to immediately disable forwarding and delete its managed Discord webhook. Clear also tombstones a fresh or hung setup immediately, without waiting for the ten-minute stale-detection window used outside forced clear, and retries failed deletion. If Discord does not list an uncertain creation yet, the command retains its recovery locator and asks you to inspect the destination and retry rather than claiming cleanup succeeded. A channel with monitoring enabled, an active or uncertain setup lease, or pending cleanup cannot be unregistered until cleanup succeeds. `/pi status` shows the configured destination without exposing its token.

> **Privacy:** activity traces can contain user text, model reasoning, bounded tool argument/result previews, local file paths, and other sensitive content. Redaction is best-effort, so select a private destination with an appropriate retention policy.

## Tools for Pi

The gateway exposes two capabilities through its CLI that **pi itself can invoke**. You don't type these commands in your terminal — you just tell pi in Discord, and it handles the rest.

For example, you can say to pi:

> _"Create a daily task at 9am UTC that generates a summary report"_
> _"Send me report.pdf with a message saying here you go"_
> _"Set a one-time reminder for the 2pm meeting today"_

pi will run the appropriate `piscord task` or `piscord send` command behind the scenes.

### Scheduled tasks

pi can schedule cron-based or one-time prompts through the gateway's scheduler. Tasks are injected into the normal message queue, so they use the channel's configured model, thinking level, and working directory.

Under the hood, pi runs commands like:

```bash
piscord task add \
  --name "daily-report" \
  --schedule "0 9 * * *" \
  --channel dc:123456789 \
  --prompt "Generate today's summary report"

piscord task add \
  --name "meeting-reminder" \
  --schedule "2026-04-05T14:00:00Z" \
  --channel dc:123456789 \
  --prompt "Remind Colin about the 2pm meeting" \
  --once
```

The `--schedule` value uses standard 5-field cron syntax (`minute hour day month weekday`). For one-time tasks, add `--once` and pass an ISO 8601 datetime.

**Task management** — also available via pi:

```bash
piscord task list              # List all tasks
piscord task disable <id>      # Pause
piscord task enable <id>       # Resume
piscord task remove <id>       # Delete
```

### Sending messages and files to Discord

pi can send plain text messages, files, or both to any Discord channel using the gateway's built-in relay.

When you ask pi to send something, it runs commands like:

```bash
piscord send --channel dc:123456789 --text "hello"
piscord send --channel dc:123456789 --file /path/to/report.pdf --text "Here's the report"
piscord send --channel dc:123456789 --file chart.png --file data.csv
```

- `--text` works on its own
- Up to 10 files per message (Discord limit)
- Respects `MAX_ATTACHMENT_BYTES` per file
- Works independently — no running gateway daemon required

## Daemon Management

The setup wizard offers to install a background service automatically. You can also manage it manually:

```bash
piscord daemon install   # Generate + enable service
piscord daemon start     # Start
piscord daemon status    # Check status
piscord daemon logs      # Tail log output
piscord daemon stop      # Stop
piscord daemon uninstall # Remove the service
```

- **Linux** — uses a systemd user service
- **macOS** — uses a launchd user agent
- **Windows** — daemon management is not yet supported; run `piscord start` in a terminal or use Task Scheduler manually

> **Headless Linux servers**: enable user lingering so the service runs without an active login session:
>
> ```bash
> sudo loginctl enable-linger $USER
> ```

## Configuration Reference

Config file location depends on your OS (see Data Locations). On Linux: `~/.config/pi-discord-gateway/config.env`

Most users won't need to edit this file directly — `piscord setup` generates it for you. If you do want to tweak advanced settings, you can edit the file manually, or ask your pi to configure it for you. Run `piscord status` to see the config path on your system.

| Variable                           | Default                         | Description                                                                |
| ---------------------------------- | ------------------------------- | -------------------------------------------------------------------------- |
| `DISCORD_OWNER_ID`                 | _(disabled)_                    | Single trusted Discord user ID for `/pi secret`                            |
| `DISCORD_BOT_TOKEN`                | _(required)_                    | Discord bot token                                                          |
| `PI_BIN`                           | `pi`                            | Path to pi binary                                                          |
| `PI_MODEL`                         | _(none)_                        | Default model override                                                     |
| `PI_THINKING`                      | _(none)_                        | Default thinking level                                                     |
| `PI_CWD`                           | `$HOME`                         | Default working directory for pi; can be overridden per registered channel |
| `PI_RPC_PERSISTENT`                | `false`                         | Keep per-channel RPC connections after parent idle                         |
| `PI_RESIDENT`                      | `true`                          | With persistent RPC: Pi runs detached and survives Gateway restarts        |
| `PI_EXTRA_FLAGS`                   | _(none)_                        | Extra flags passed to pi                                                   |
| `TRIGGER_NAME`                     | `pi`                            | Bot trigger name for @mentions                                             |
| `CHANNEL_POLICY`                   | `allowlist`                     | Channel access: `open`, `open-trigger`, or `allowlist`                     |
| `EXCLUDED_CHANNELS`                | _(none)_                        | Comma-separated channel IDs to exclude from auto-registration              |
| `MAX_CONCURRENCY`                  | `3`                             | Max parallel pi invocations                                                |
| `MAX_SCHEDULED_CONCURRENCY`        | `1`                             | Max scheduled tasks enqueued per tick                                      |
| `POLL_INTERVAL_MS`                 | `1000`                          | Queue poll interval (ms)                                                   |
| `STEER_BATCH_MAX_MESSAGES`         | `10`                            | Maximum Discord messages in one steering batch                             |
| `STEER_BATCH_MAX_PROMPT_CHARS`     | `16000`                         | Maximum prompt characters in one steering batch                            |
| `STEER_BATCH_MAX_ATTACHMENT_BYTES` | `52428800`                      | Maximum attachment bytes in one steering batch                             |
| `SHUTDOWN_TIMEOUT_MS`              | `15000`                         | Graceful shutdown timeout (ms)                                             |
| `AUTO_REGISTER_DMS`                | `true`                          | Auto-register DM channels                                                  |
| `ARCHIVE_RETENTION_DAYS`           | `30`                            | Days to keep archived sessions (0 = never clean)                           |
| `MAX_ATTACHMENT_BYTES`             | `26214400`                      | Max size per attachment (0 = no limit)                                     |
| `MAX_TOTAL_ATTACHMENT_BYTES`       | `52428800`                      | Max combined attachment size (0 = no limit)                                |
| `MEDIA_RETENTION_HOURS`            | `168`                           | Hours to keep downloaded attachment files for path-based agent access      |
| `SESSIONS_DIR`                     | _(platform default)_/sessions   | Session storage directory (see Data Locations)                             |
| `DB_PATH`                          | _(platform default)_/gateway.db | SQLite database path (see Data Locations)                                  |
| `LOG_LEVEL`                        | `info`                          | Log level: debug/info/warn/error                                           |

### Child supervisor decisions

The parent Pi owns child supervision. It should inspect pending requests, consult
existing approvals and project documentation, and reply through the supervisor
tool that owns the request. If a decision requires human approval, the parent
asks a concise question through its ordinary assistant response, receives the
ordinary Discord reply, and then answers the child. Missing approval or an expired
request must never be treated as permission to proceed. Check prior side effects
before restarting expired work.

Legacy supervisor buttons and modals are inert after upgrading. They display a
retirement notice and cannot approve, cancel, or automatically answer a child.
Parent tool-wait release and request expiry remain pi-subagents responsibilities;
Piscord does not substitute a human question when parent delivery fails.

### Persistent RPC (opt-in)

Set `PI_RPC_PERSISTENT=true` to keep the original Pi process connected after a
response, so asynchronous children can finish and wake the parent without another
Discord message. Later assistant responses still reach the channel;
subsequent user requests reuse the process. Internal supervisor requests remain
between child and parent Pi; Piscord neither forwards them as human questions nor
writes supervisor replies. Requires Pi RPC with `get_state` session
identity, `pendingMessageCount` and normal prompt/settlement events; no new lifetime extension is required.

With `PI_RESIDENT=true` (default) each channel's Pi runs behind a small detached
`pi-host` process and a Unix socket, so stopping or restarting the Gateway leaves Pi
running; the next Gateway reattaches and delivers what Pi produced meanwhile.
`PI_BIN` is read at every Pi start, so changing it needs no Gateway restart;
`/pi reload` moves a channel to the configured `PI_BIN`. See `docs/design/resident-pi.md`.

RPC events have no request IDs: a request is sent only with an empty Pi user queue,
and the first subsequent user message marks consumption (transformed input is supported).
The queue snapshot is not atomic. Concurrent extension-injected **user** messages
are unsupported; asynchronous child notifications must use custom messages.

There is **no idle eviction**: one process can remain per visited channel until
`/stop` or Gateway shutdown. `MAX_CONCURRENCY` limits Gateway user-request admission,
not resident processes or autonomous child-triggered turns. Memory grows with the
number of channels, session context and loaded extensions. Settings/cwd changes
require `/stop` before the next request; `/new` likewise requires closing the retained
connection first. Stop is best-effort direct-Pi cleanup, **not confirmation that all
detached descendants or external jobs stopped**. Disconnects are reported, never
silently replayed. With the option off, the previous request-scoped behavior remains.

After changing config, restart the service: `piscord daemon stop && piscord daemon start`

## CLI Reference

```
piscord setup [token]                         Interactive setup wizard
piscord start                                 Start gateway (foreground)
piscord status                                Show diagnostics

piscord channels                              List registered channels
piscord register <id> <name> [options]        Register a channel
piscord unregister <id>                       Unregister a channel

piscord send --channel <jid> [--text <msg>] [--file <path> ...]

piscord task add --name <n> --schedule <cron|iso> --channel <jid> --prompt <text> [--once]
piscord task list | remove <id> | enable <id> | disable <id>

piscord archive list                          List archived sessions
piscord archive cleanup [--dry-run]           Clean up expired archived sessions

piscord daemon install | uninstall | start | stop | status | logs

piscord help                                  Show help
```

### Register options

| Flag              | Effect                                        |
| ----------------- | --------------------------------------------- |
| `--no-trigger`    | Respond to all messages (not just @mentions)  |
| `--main`          | Mark as main channel (implies `--no-trigger`) |
| `--folder <name>` | Custom session folder name                    |
| `--cwd <path>`    | Override `PI_CWD` for this channel only       |

## Data Locations

Paths are platform-aware. Defaults by OS:

| Item     | Linux                                       | macOS                                                      | Windows                                     |
| -------- | ------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| Config   | `~/.config/pi-discord-gateway/config.env`   | `~/Library/Application Support/piscord-gateway/config.env` | `%APPDATA%\piscord-gateway\config.env`      |
| Database | `~/.local/share/piscord-gateway/gateway.db` | `~/Library/Application Support/piscord-gateway/gateway.db` | `%LOCALAPPDATA%\piscord-gateway\gateway.db` |
| Sessions | `~/.local/share/piscord-gateway/sessions/`  | `~/Library/Application Support/piscord-gateway/sessions/`  | `%LOCALAPPDATA%\piscord-gateway\sessions\`  |
| pi auth  | `~/.pi/agent/auth.json`                     | `~/.pi/agent/auth.json`                                    | `~/.pi/agent/auth.json`                     |

## Alternative Installation

### pnpm dlx (quick trial, no global install)

```bash
pnpm dlx piscord@latest setup
```

### From source

```bash
git clone https://github.com/Crokily/pi-discord-gateway.git
cd pi-discord-gateway
# Install mise first: https://mise.jdx.dev/
mise trust
mise install  # .mise.toml: Node 22.23.4, pnpm 10.16.1
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm run build
mise exec -- node --test scripts/node.integration.mjs
./scripts/node.sh dist/cli/index.js setup
mise exec -- pnpm start
```

`mise exec -- pnpm start` uses the pinned Node for a foreground source start.
For direct Node invocation, `scripts/node.sh` resolves Node from this checkout's
`.mise.toml`, not nvm or the caller's directory, and prepends its bin directory
to child `PATH`. `mise` must be on the explicit service PATH and the pinned
runtime must already be installed. Other CLI actions can be run with
`./scripts/node.sh dist/cli/index.js <action>`.

For a new daemon, invoke `daemon install` through that launcher: the existing
installer records the selected `process.execPath` (and PATH on macOS). Installing
on macOS also starts the daemon. Do not reinstall or restart a live daemon merely
to test this setup. Existing services do not switch when `.mise.toml` changes:
back up selectors, preserve config/identity and reviewed JS artifacts, drain work,
and update the executable and child PATH in a separately approved maintenance
window. Replace any hardcoded Pi Node wrapper too; recreate persistent Pi/runner
processes and verify each loaded executable. Keep previous selectors, runtime and
artifacts for rollback. Returning to a vulnerable runtime is temporary recovery,
not security completion. Check native addons under the selected Node before
cutover; Node 22.23.2 and 22.23.4 share module ABI 127.

## Troubleshooting

<details>
<summary><strong>pi not found in PATH</strong></summary>

`piscord status` shows "Pi binary: not found".

- Check `pi --version` works in the same shell
- Set `PI_BIN=/full/path/to/pi` in config.env
- Restart: `piscord daemon stop && piscord daemon start`

</details>

<details>
<summary><strong>Missing auth.json</strong></summary>

`piscord status` shows "Pi auth: missing".

- Run `pi` and complete the login flow
- Confirm `~/.pi/agent/auth.json` exists for the same user running the gateway

</details>

<details>
<summary><strong>Daemon service won't start</strong></summary>

- `piscord daemon status` — check for errors
- `piscord daemon logs` — see log output
- **Linux**: for headless servers, run `sudo loginctl enable-linger $USER`
- **macOS**: check `~/Library/Logs/piscord-gateway/` for launchd output

</details>

<details>
<summary><strong>Bot is online but doesn't respond</strong></summary>

- `open` policy: check `EXCLUDED_CHANNELS` doesn't include your channel
- `allowlist` policy: run `piscord channels` — at least one channel must be registered
- For trigger-only channels: mention the bot by name or use `@TriggerName`
- DMs auto-register when `AUTO_REGISTER_DMS=true`

</details>

## Development

```bash
pnpm install --frozen-lockfile
pnpm run dev          # Start with tsx (no build needed)
pnpm run build        # Compile TypeScript
pnpm test             # Run Vitest suite
```

## Security

- Protect `config.env` — it contains your Discord bot token
- Anyone who can message a registered channel can spend your pi usage
- Review attachment size limits before exposing the bot
- Run the service as a normal user, not root

## License

MIT

## Version History

| Version | Date       | Changes                                                     |
| ------- | ---------- | ----------------------------------------------------------- |
| 1.7.0   | 2026-07-17 | `/pi model` syncs with pi's catalog and `enabledModels`     |
| 1.6.1   | 2026-06-15 | Fixed README version metadata                               |
| 1.6.0   | 2026-06-15 | Path-based attachment relay and clearer empty-output errors |
| 1.5.3   | 2026-05-19 | Fix ESM peer-dep check, cross-platform test fixes           |
| 1.5.1   | 2026-05-15 | Startup check for legacy `@mariozechner/pi-ai` package      |
| 1.5.0   | 2026-05-15 | Cross-platform support (macOS, Windows), launchd, new deps  |
| 1.4.3   | 2026-05-03 | Compatibility with older pi-ai thinking APIs                |
| 1.4.2   | 2026-04-06 | Fixed default XDG data directory mismatch                   |
| 1.4.1   | 2026-04-06 | Fixed text-only sends via piscord send                      |
| 1.4.0   | 2026-04-06 | Added per-channel working directories                       |
| 1.3.0   | 2026-04-04 | Improved setup UX, faster install                           |
| 1.2.0   | 2026-04-04 | Added channel policy, abort, scheduler, send-file           |
| 1.1.0   | 2026-03-31 | Renamed package to piscord                                  |
| 1.0.0   | 2026-03-28 | Initial release                                             |

See [Changelog](./CHANGELOG.md) for full details.

## Acknowledgments

- Architecture inspired by [NanoClaw](https://github.com/qwibitai/nanoclaw)
- Built for [pi-mono](https://github.com/badlogic/pi-mono) by [@badlogic](https://github.com/badlogic)
