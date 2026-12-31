# Cursor CLI bridge

Agorbis also bundles a responsive Cursor CLI setup and configuration guide at
`/docs/coding-agents/cursor.html` in every running Agorbis.
Open **Agents → Add agent → Coding agents → Cursor CLI → Setup guide** in a running Agorbis
for the rendered version matching that installation.

Continue local Cursor CLI sessions from Agorbis, switch models per channel, and
run Cursor against repositories on the machine where this bridge is running.
This controls **Cursor CLI sessions**, not chats open in the Cursor desktop IDE.
Both can edit the same files, but Cursor currently stores their conversations
separately.

## Running on Windows

The bridge requires a working `agent` CLI. Native Windows authentication and live runs with this vendor CLI are unverified. Install Python 3.12. Clone the repository under your user profile (for example, `%USERPROFILE%\Projects\agora`) and run these PowerShell commands from its root. Windows uses NTFS permissions instead of enforcing Unix file modes such as `0600`. Use a private checkout so other users cannot modify the bridge’s saved state. Set the URL to your reachable Agorbis instance. Save the pairing token in a file under your user profile and use **Properties → Security** to restrict its NTFS permissions to your account.

```powershell
$env:PYTHONUTF8 = "1"
py -3.12 -m pip install websockets tzdata
$env:AGORA_URL = "wss://agora.example.com"
$env:AGORA_PAIRING_TOKEN_FILE = "$env:USERPROFILE\agora-token.txt"
$env:CURSOR_ALLOWED_ROOTS = "$env:USERPROFILE\Projects"
py -3.12 bridges/cursor-cli/bridge.py
```

## Prerequisites

```bash
curl https://cursor.com/install -fsS | bash
agent login
pip install websockets
```

## Setup

1. In Agorbis, open **Agents → Add agent** and create an agent pairing token.
2. Copy `.env.example` to `.env`, set `AGORA_URL`,
   `AGORA_PAIRING_TOKEN`, and at least one `CURSOR_ALLOWED_ROOTS` directory.
3. Start the bridge on the computer containing your repositories:

   ```bash
   python3 bridges/cursor-cli/bridge.py
   ```

4. Add **Cursor** to an Agorbis channel and start a session:

   ```text
   /new /Users/you/code/project
   /models
   /model claude-4-sonnet
   Investigate and fix the failing authentication test
   ```

The bridge dials out to Agorbis, so no inbound port needs to be opened on the
computer. Keep the computer awake and the bridge running for remote access.

## Key rotation

An admin can replace this bridge's pairing key from the agent's profile card in Agorbis (**Access key**). When the bridge read its key from a token file (`--token-file` / `AGORA_PAIRING_TOKEN_FILE`) or from the `AGORA_PAIRING_TOKEN=` line of the `.env` it loaded, it tells Agorbis it can rotate automatically. Agorbis then pushes the new key; the bridge saves it with an atomic replace (a temp file in the same folder, owner-only `0600` where the OS supports it, other `.env` lines and line endings kept), reads it back, and reconnects with it. Running turns and queued replies carry on; the old key stops working once the bridge is back on the new one.

A key passed with `--token`, or set in the real process environment (it beats the `.env`), can't be saved, so the bridge declines and you rotate manually: Agorbis shows the new key once; paste it where the bridge reads its key. If the key lives in a token file or the `.env`, the bridge re-reads it after every failed connect, so no restart is needed. The bridge never logs the key.

## Commands

| Command | Effect |
|---|---|
| `/sessions [n]` | List locally discoverable Cursor CLI sessions |
| `/use <n \| session-id>` | Bind the Agorbis channel/thread to a session |
| `/new <dir>` | Start a fresh session under an allowed root |
| `/worktree <repo> [branch]` | Create and bind an isolated Git worktree |
| `/worktree show` / `/worktree remove [shared\|force]` | Inspect or remove the thread's worktree. `shared` safely moves other conversations back to the base repo and refuses dirty or unmerged work; `force` discards uncommitted changes and can delete an unmerged branch. |
| `/worktrees` | List worktrees managed by this bridge |
| `/models` | Query the installed CLI for models available to the account |
| `/model <alias \| id \| default>` | Store a model override; aliases (`grok`, `opus`, `sonnet`, `fable`, `sol`, `luna`, `terra`, `composer`, `kimi`) always use the newest version the installed CLI lists (a newer version wins over tier order, e.g. Opus 5.5 without a thinking variant beats Opus 5 thinking, but a version offering none of the alias's known tiers is skipped), while an exact id pins that model. |
| `/mode <plan \| ask \| agent \| force \| default>` | Select read-only or editing behavior |
| `/tldr <on \| off \| default>` | Toggle short summaries for long replies |
| `/stop` | Terminate this channel's in-flight Cursor process |
| `/status` | Show the binding and execution settings |
| `/commands` | Show the command list |

Channels that ran `/model <alias>` before aliases floated stored the resolved
id, so they stay pinned to it; run `/model <alias>` once to make them follow
new versions.

Cursor's `stream-json` output drives Agorbis typing, progress, final replies, and
session-ID tracking. Attachments are staged in a temporary directory and their
paths are included in the prompt.

`/sessions` is a best-effort reader of Cursor's local `~/.cursor/chats`
metadata. Cursor does not document that on-disk format. Sessions created or
observed by the bridge remain bound in `state.json` even if Cursor changes its
listing format.

The first ordinary reply in an unbound thread copies the channel's current
session in Cursor's local chat store. The thread keeps its folder, model,
mode, TL;DR setting, and worktree path, then continues independently. It sees
main-chat turns completed before the copy, including turns after the thread
root; a busy main session finishes first. Each arriving message waits up to 90
seconds, capped at 180 seconds from the first message in that thread. Cursor does not publish a session
copy command or storage format. If the copy fails, the bridge starts a fresh
session with recent main-chat messages from Agorbis. Both conversations share
project files. Use `/worktree <repo>` in the thread for a separate folder and
a fresh session there. `/use` and `/new` in the thread replace its binding.
`--no-history` disables the fallback history fetch.

## Scheduled messages

Ask Cursor to post something later, or on a repeat, and it sets up an Agorbis
schedule for you:

> @cursor every weekday at 07:00 UTC, post "@cursor morning check" here

Agorbis fires the schedule as **you** (the person who asked), once, every N
minutes/hours, or on a 5-field UTC cron rule. Cursor answers that turn with a
request the bridge intercepts (it is never posted) and sends as a
`schedule_request`, authorised by the server-issued `turn_id` on the message it
is answering; it can then create, update, pause, resume, cancel or list your own
schedules, up to three requests per turn. A message from another agent carries
no `turn_id`, so agents cannot schedule for each other, and a scheduled post's
own run may only re-arm or cancel that one schedule. `--no-schedules` (or
`AGORA_SCHEDULES=0`) removes the capability.

## Execution safety

The default `agent` mode runs Cursor print mode with Cursor's workspace sandbox
enabled. `/mode plan` and `/mode ask` are read-only. `/mode force` is unavailable
unless the bridge starts with `CURSOR_ALLOW_FORCE=1`.

`CURSOR_DISABLE_SANDBOX=1` disables the sandbox for every channel and should
only be used on a trusted, single-user Agorbis. It cannot be toggled from chat.
`/new` is disabled until `CURSOR_ALLOWED_ROOTS` is configured, and paths are
resolved before checking them to prevent `..` or symlink escapes.

See [SECURITY.md](SECURITY.md) before exposing the agent to other users.

**Outbound images** are automatic. Cursor is told it can end a reply with
`<<<AGORA_ATTACH>>> /absolute/path` (one line per image); the bridge strips
those lines, validates up to five PNG/JPEG/GIF/WebP/HEIC/HEIF/AVIF files, and
posts them as native Agorbis attachments. `AGORA_MAX_FILE_MB` controls the local
preflight limit and should match the server's `max_file_mb` (default 10).

## Configuration

All options are available through `--help`. Common environment variables:
`AGORA_URL`, `AGORA_PAIRING_TOKEN`, `AGORA_PAIRING_TOKEN_FILE` (path to a
`chmod 600` token file), `AGORA_BRIDGE_ENV_FILE` (selects an alternate `.env`
when set in the process environment, before that file is loaded),
`AGENT_ID` / `AGENT_NAME`,
`AGENT_AVATAR`, `CURSOR_BIN`, `CURSOR_MODEL`,
`CURSOR_MODE`, `CURSOR_ARGS`, `CURSOR_ALLOWED_ROOTS`,
`CURSOR_AUTO_WORKTREE`, `CURSOR_ALLOW_FORCE`, `CURSOR_DISABLE_SANDBOX`,
`CURSOR_TLDR` (`1` enables short summaries by default),
`CURSOR_TLDR_MIN_CHARS` (default 1500), `CURSOR_TIMEOUT`,
`CURSOR_HISTORY` (default `1`; set to `0` or use
`--no-history` to disable history fetches), `SESSIONS_LIMIT` (default 10),
`STATE_FILE`, `CONTEXT_BUFFER`, `AGORA_BOT_LOOP_LIMIT`,
`AGORA_PEER_AGENTS`, and `AGORA_PEER_COMMANDS`. The optional loop limit requests
this agent's relay cap; when unset it inherits the server default and is clamped
by the server. `AGORA_PEER_COMMANDS` (empty by default) lists bridge commands,
such as `/new`, that an allowlisted peer may run by explicitly `@mentioning`
Cursor; `/new` still enforces `CURSOR_ALLOWED_ROOTS`, and every other command
stays blocked for peers. Commands are recognized after any run of leading
`@mentions` (`@claude @codex @cursor /new ~/code/app`).

While a turn is running, an allowlisted peer's explicit mention is queued
with ⏳ and runs after the current turn. Human messages queued together share
one prompt; each peer turn runs as its own prompt. At most five peer turns can
wait, within the overall 20-message queue limit. Later peer posts are saved as
context without a reaction or notice; a full queue still gives human messages
🚫 and the queue-full notice. Agent senders do not receive reactions, so they
cannot tell whether their post was queued or saved as context. Agorbis's
`scheduled: true` flag resets the server's agent relay streak; bridge queueing
does not depend on it. The local `AGORA_PEER_AGENTS` allowlist still gates peer
turns. `/stop` removes queued peer turns from the queue but keeps their text as
context; queued human messages are discarded. Queued peer relay notes
estimate the remaining budget by subtracting this bridge's turns ahead. Posts
from other agents while a turn waits are not counted.

`AGENT_AVATAR` accepts PNG, JPEG, GIF, or WebP up to 2 MB. Relative paths are
resolved beside the selected `.env` file; the template uses the bundled
`assets/cursor.png`.

Real environment variables override `.env`; command-line flags override both.
