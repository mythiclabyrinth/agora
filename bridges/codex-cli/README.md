# Codex CLI bridge

Agorbis also bundles a responsive Codex CLI setup and configuration guide at
`/docs/coding-agents/codex.html` in every running Agorbis.
Open **Agents → Add agent → Coding agents → Codex CLI → Setup guide** in a running Agorbis
for the rendered version matching that installation.

Talk to your local Codex CLI sessions from any Agorbis channel — follow up on
a finished session from your phone while the laptop sits at home.

The bridge runs on the machine where you use `codex`, dials **out** to the
Agorbis hub (cloud or local, no ports opened on the laptop), registers as an
agent, and forwards channel messages to `codex exec` / `codex exec resume
<session>`. Its reaction on the message steps through the turn — 👀 while it is
working and ✅ when done — with the completion emoji replacing the eyes so only
one shows at a time. Messages addressed to another agent have the
👀 removed and are not marked complete.

## Running on Windows

Install and sign in to the native `codex.exe` CLI. Put it on PATH or pass its full path with `--codex-bin`. The bridge refuses .cmd and .bat launchers on Windows because they can change prompt arguments. Install Python 3.12. Clone the repository under your user profile (for example, `%USERPROFILE%\Projects\agora`) and run these PowerShell commands from its root. Windows uses NTFS permissions instead of enforcing Unix file modes such as `0600`. Use a private checkout so other users cannot modify the bridge’s saved state. Set the URL to your reachable Agorbis instance. Save the pairing token in a file under your user profile and use **Properties → Security** to restrict its NTFS permissions to your account.

```powershell
$env:PYTHONUTF8 = "1"
py -3.12 -m pip install websockets tzdata
$env:AGORA_URL = "wss://agora.example.com"
$env:AGORA_PAIRING_TOKEN_FILE = "$env:USERPROFILE\agora-token.txt"
$env:CODEX_ALLOWED_ROOTS = "$env:USERPROFILE\Projects"
py -3.12 bridges/codex-cli/bridge.py
```

## Setup

1. Mint a pairing token in Agorbis: Agents → Add agent, or

   ```bash
   curl -X POST "https://<agora-host>/api/pairing" \
     -H "Authorization: Bearer <owner-token>" \
     -d '{"name": "codex-macbook"}'
   ```

2. On the laptop:

   ```bash
   pip install websockets
   AGORA_URL=https://<agora-host> AGORA_PAIRING_TOKEN=<token> \
     python3 bridges/codex-cli/bridge.py
   ```

   Or, to avoid passing settings on the command line every time, copy
   [`.env.example`](.env.example) to `.env` in this directory, fill it in, and
   just run `python3 bridges/codex-cli/bridge.py` — the bridge loads `.env`
   automatically (real env vars and CLI flags still take precedence, so you can
   override any single value inline). Point it elsewhere with `--env-file <path>`
   or `AGORA_BRIDGE_ENV_FILE`. `.env` is gitignored; `.env.example` is the
   committed template.

   For a local hub the default `--url ws://127.0.0.1:4470` works as-is; for a
   LAN hub set `"bind": "0.0.0.0"` in the Agorbis `config.json` first.

3. In Agorbis, add **Codex** to a channel (member picker), then message it:

   ```
   /sessions            -> 1. mimir — "fix the dispatcher tests" (12m ago) ...
   /use 1               -> bound to that session
   /sandbox read-only   -> persist sandbox mode for this channel
   also run the full suite      -> resumed headlessly; reply posted back
   ```

## Key rotation

An admin can replace this bridge's pairing key from the agent's profile card in Agorbis (**Access key**). When the bridge read its key from a token file (`--token-file` / `AGORA_PAIRING_TOKEN_FILE`) or from the `AGORA_PAIRING_TOKEN=` line of the `.env` it loaded, it tells Agorbis it can rotate automatically. Agorbis then pushes the new key; the bridge saves it with an atomic replace (a temp file in the same folder, owner-only `0600` where the OS supports it, other `.env` lines and line endings kept), reads it back, and reconnects with it. Running turns and queued replies carry on; the old key stops working once the bridge is back on the new one.

A key passed with `--token`, or set in the real process environment (it beats the `.env`), can't be saved, so the bridge declines and you rotate manually: Agorbis shows the new key once; paste it where the bridge reads its key. If the key lives in a token file or the `.env`, the bridge re-reads it after every failed connect, so no restart is needed. The bridge never logs the key.

## Commands

| command | effect |
|---|---|
| `/sessions [n]` | list your most recent Codex CLI sessions (from `~/.codex/sessions/`) |
| `/use <n \| session-id>` | bind this channel/thread to a session |
| `/new <dir>` | bind to a fresh session started in `<dir>` — **`<dir>` must be under an allowed root** (see below); disabled entirely when no roots are configured |
| `/worktree <repo> [branch]` | isolate this conversation in a fresh git worktree + branch. It keeps the existing Codex session in the main chat or after a thread's first turn finishes; during that first turn, it starts a fresh session. `/worktree remove shared` safely moves other conversations off a shared worktree and refuses dirty or unmerged work. `/worktree remove force` discards uncommitted changes and can delete an unmerged branch. |
| `/model <astra\|sol\|terra\|luna\|model-id\|default>` | switch this channel's model (`default` resets it to the bridge default, `sol` unless configured otherwise). A family name is resolved to the newest id of that family in the installed Codex CLI on every run, so `codex update` moves `sol` and `luna` forward. A full id such as `gpt-5.6-sol` stays pinned. Passed as `codex -m`. Astra requires Codex CLI 0.153.0 or newer. |
| `/sandbox <read-only\|workspace-write\|workspace-git\|full\|bypass\|reset>` | set the sandbox mode for this channel (`reset` clears the override). Lowering privilege is always allowed; **raising it above the bridge default requires `CODEX_ALLOW_SANDBOX_ESCALATION`** |
| `/tldr <on\|off\|default>` | add a toggleable short summary to long replies for this channel (`default` clears the override) |
| `/switch [account]` | list the configured Codex accounts, or change the bridge-wide account (see [Multiple accounts](#multiple-accounts)) |
| `/switch <account> --here` | use an account only in this chat |
| `/switch --here --reset` | return this chat to the bridge-wide account |
| `/stop` | cancel the run in flight on this channel (kills the `codex` child) |
| `/status` | show the current binding, model, sandbox mode, TL;DR state, and whether a run is in flight |
| `/commands` | show this bridge command list |
| anything else | forwarded to the bound session as the prompt for a `codex exec` run |

`/model`, `/sandbox`, and `/tldr` are **per channel/thread** — same as session
bindings — so one channel can work read-only while another auto-applies edits.
All persist in `state.json`.

**No approval buttons — the sandbox is the control.** Unlike the Claude CLI
bridge, `codex exec` is strictly non-interactive: there is no permission-prompt
protocol to relay to the channel, so nothing ever waits on an Approve/Reject
tap. Commands the sandbox blocks simply fail inside the run and Codex adapts or
reports it. The default mode is `workspace-write` (edit files in the bound
directory, no network); use `/sandbox read-only` for look-don't-touch channels,
`danger-full-access` / `bypass` only if you understand
[SECURITY.md](SECURITY.md).

**`workspace-git`** sits between `workspace-write` and `danger-full-access`:
workspace-write semantics, plus `.git` writable and the allowlisted git hosts
reachable, so Codex can branch/commit/push. It works by selecting the Codex
permission profile of the same name — you must define
`[permissions.workspace-git]` in `~/.codex/config.toml` (see
[Permissions](https://developers.openai.com/codex/permissions)), e.g.:

```toml
[permissions.workspace-git]
extends = ":workspace"

[permissions.workspace-git.filesystem.":workspace_roots"]
"." = "write"
".git" = "write"

[permissions.workspace-git.network]
enabled = true

[permissions.workspace-git.network.domains]
"github.com" = "allow"
"*.github.com" = "allow"
"*.githubusercontent.com" = "allow"
```

Two caveats: Codex ignores permission profiles whenever `sandbox_mode` is set,
so keep `sandbox_mode` out of `~/.codex/config.toml` and out of `CODEX_ARGS`;
and pushes must use HTTPS remotes (SSH doesn't traverse the sandbox's network
proxy).

**Codex slash commands don't exist headlessly.** The Codex TUI's `/compact`,
`/review`, etc. are interactive-only; the bridge forwards unknown `/...` text
to the model as a plain prompt. Use `/commands` for the bridge list.

**TL;DR summaries** are off by default. Enable them per channel with `/tldr on`,
or bridge-wide with `CODEX_TLDR=1` / `--tldr` (channels still override). When
on, each prompt carries a short trailing note asking Codex to end a long reply
with a sentinel line; the bridge strips that line and sends its text as the
post's `tldr` (a short summary clients render behind a toggle). Only replies at
least `CODEX_TLDR_MIN_CHARS` long (default 1500) get one; if Codex omits the
line the full reply is posted unchanged.

**Outbound images** are automatic. Codex is told it can end a reply with
`<<<AGORA_ATTACH>>> /absolute/path` (one line per image); the bridge strips
those lines, validates up to five PNG/JPEG/GIF/WebP/HEIC/HEIF/AVIF files, and
posts them as native Agorbis attachments. `AGORA_MAX_FILE_MB` controls the local
preflight limit and should match the server's `max_file_mb` (default 10).

Only **human** authors can drive the bridge — messages from other agents/bots
are never acted on even when they `@mention` Codex, so a prompt-injected agent
in the same channel can't run code on your machine. The one opt-in exception
is a peer allowlist; see *Agent-to-agent collaboration* below.

**Agent-to-agent collaboration.** Set `AGORA_PEER_AGENTS` (or `--peer-agents`)
to a comma-separated list of agent ids — e.g. `claude-cli` for the bundled
[Claude bridge](../claude-cli/README.md) — and an explicit `@mention` from one
of those agents will drive Codex like a message would (for the reverse
direction, allowlist `codex-cli` in the Claude bridge's env). Everything else
keeps the humans-only posture: unlisted agents stay context-only, unmentioned
peer chatter is buffered not executed, and a peer's text never reaches the
bridge commands (unless opted in under *Peer commands*). Peer turns arrive wrapped in a relay note naming the author as
an AI and quoting the remaining agent-to-agent budget. Set
`AGORA_BOT_LOOP_LIMIT` on this bridge to request its own cap; when unset it
inherits the server default, and the server clamps it to the operator's safety
ceiling. The bridges are instructed to tag a peer only when a
human's message asked for the hand-off — never just because the peer is
present. Keep `CONTEXT_BUFFER` above 0 so the human's original instruction
rides into peer turns as context. Phrasing tip: write "@claude fix the bug,
then have Codex review it" — writing `@codex` in the same message tags both
agents at once, running them in parallel instead of as a hand-off. See
[SECURITY.md](SECURITY.md) for the risk you accept by enabling this.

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

**Peer commands.** By default a peer's text never reaches the bridge commands.
Set `AGORA_PEER_COMMANDS` (or `--peer-commands`) to a comma-separated list such
as `/new` to let an allowlisted peer run exactly those commands, e.g. an
orchestrating agent posting `@codex /new ~/code/app`. All four gates
must pass: the author is in `AGORA_PEER_AGENTS`, the message explicitly
`@mentions` Codex, the command is in `AGORA_PEER_COMMANDS`, and the command's
own checks still apply (`/new` only accepts directories under the allowed
roots). Anything else a peer sends — including unlisted commands like `/model`
— stays on the relay-note chat path. Commands are found after any run of
leading `@mentions`, so `@claude @codex @cursor /new ~/code/app` (or the
comma form `@claude, @codex, /new …`) runs `/new` for humans too.

**When Codex replies.** In a channel with several agents, Codex answers when it
is `@mentioned` or when *no* agent was mentioned (the floor is open), and stays
silent when someone else was tagged. It keeps hearing every message regardless,
buffering what it stayed silent on (including other agents' chatter) and
replaying it as context the next time it is addressed — so a later `@Codex`
arrives already caught up. Tune the backlog with `CONTEXT_BUFFER` (default 50
messages per channel; `0` disables both the buffer and the server-side context
feed).

**Attachments (images, files).** Files sent with a message are forwarded too:
the hub inlines each one (up to 8 MB) into the inbound frame, and the bridge
writes them to a temporary directory, names the saved paths in the prompt so
Codex reads them (the sandbox restricts writes, not reads), and attaches images
via `codex -i` so the model actually sees the pixels. A message that is *only*
an image — no caption — is still forwarded. The temp dir is deleted after the
run. Files larger than the hub's inline cap can't be read (they arrive as a
name-only note). See [SECURITY.md](SECURITY.md) for the trust caveats.

Bindings are per channel (and per thread), persisted in `state.json` next to
the script, so different channels can drive different sessions. While Codex
works, the bridge streams typing + progress lines (commands run, files edited,
reasoning snippets) to the channel.

The first ordinary reply in an unbound thread forks the channel's current
session. The thread keeps its folder, model, sandbox, TL;DR setting, and
worktree path, then continues independently. This requires Codex CLI 0.157 or
newer for `codex exec fork`. It sees main-chat turns completed
before the fork, including turns after the thread root; a busy main session
finishes first. Each arriving message waits up to 90 seconds, capped at 180 seconds
from the first message in that thread. Both conversations share project files. Use `/worktree <repo>`
in the thread for a separate folder while keeping the forked session after the
thread's first turn finishes. During that first turn, `/worktree` starts a fresh
session in the new folder. `/use` and
`/new` in the thread replace its binding.

## Multiple accounts

When one ChatGPT subscription is used up, `/switch` moves the bridge onto
another account that is already signed in on the same machine — no logging out,
no re-authenticating.

Codex keeps **one login per `CODEX_HOME`** (`codex exec --help`: *"auth still
uses `CODEX_HOME`"*). So two accounts are simply two home directories, each
holding its own `auth.json`, both signed in permanently. The bridge only
chooses which directory the next `codex exec` child sees; it never reads,
copies or moves your credentials.

### One-time setup on the machine

You log each account in by hand — the bridge cannot do it for you, because
`codex login` opens a browser and waits for you to pick an account.

1. **Keep your existing login where it is.** `~/.codex` is already signed in to
   your first account; leave it alone.

2. **Make a home for the second account and log in.** The directory is created
   for you; `CODEX_HOME` only has to be set for this one command:

   ```sh
   CODEX_HOME=~/.codex-work codex login
   ```

   That opens a browser. **Sign in as the *second* account** — if your browser
   is already logged in as the first one, use the account menu to switch, or
   open the printed URL in a private window. Verify it landed on the right
   account, and that the first one is untouched:

   ```sh
   CODEX_HOME=~/.codex-work codex login status   # second account
   codex login status                            # first, still signed in
   ```

3. **Copy over your settings (optional).** The new home starts empty, so your
   `config.toml` — MCP servers, permission profiles such as `workspace-git`,
   model defaults — is not there yet. Copy it:

   ```sh
   cp ~/.codex/config.toml ~/.codex-work/config.toml
   ```

   Copy rather than symlink if the accounts are on different plans and you want
   different defaults. If you'd rather keep one file in sync for both, a symlink
   works: `ln -s ~/.codex/config.toml ~/.codex-work/config.toml`.

4. **Tell the bridge about both.** In `.env`:

   ```sh
   CODEX_ACCOUNTS=personal:~/.codex,work:~/.codex-work
   ```

   The first entry is used at startup. Names are what you type in chat, so keep
   them short and lowercase (letters, digits, `-`, `_`). Restart the bridge; it
   logs a warning at startup for any account that isn't signed in.

Add a third account by repeating step 2 with another directory and appending it
to `CODEX_ACCOUNTS`.

### Using it

```
/switch              list the accounts, marking the active one
/switch <name>       change the bridge-wide default account
/switch personal --here  move only this chat onto "personal"
/switch --here --reset  return this chat to the bridge-wide account
```

`/switch <name>` changes the bridge-wide account. Chats pinned with `--here`
keep their own account across later bridge-wide switches. `/status` shows the
account this chat uses. The usage panel shows the bridge-wide account's limits
and configured name. What you need to know:

- **Session carry is experimental.** Set `CODEX_SESSION_CARRY=1` to copy the
  rollout on the next turn after an account change. The default keeps the
  existing fresh-session behavior for manual switches. With carry off, a
  bridge-wide switch releases unpinned sessions owned by the account being
  left. Startup also releases unpinned sessions when it switches to a
  different account directory. For automatic fallback, an existing session
  stays on its owning account while carry is disabled. Cross-account resume
  still needs verification with real accounts.
- **Thread switches wait for an idle thread.** Finish its current run or
  use `/stop` first. With carry disabled, a bridge-wide switch requires all
  runs to finish. With carry enabled, active runs finish on the account
  they started on.
- **The target must be signed in.** `/switch` checks for `auth.json` and tells
  you the exact `codex login` command if it's missing, rather than letting every
  later run fail. The exception is `OPENAI_API_KEY`: Codex accepts a key from the
  environment in place of a signed-in home (`codex doctor` reports *"auth is
  provided by environment"*), and because that applies to every directory
  equally, no account is reported as logged out while it is set. Note
  `codex login status` says *"Not logged in"* in that case — it only reports the
  file-based ChatGPT login, so don't use it to judge a key-only setup.
- **Each account keeps its last usage reading.** An account without a reading
  gets one after Codex first records usage there.
- `/status` shows the active account when more than one is configured.

Unset `CODEX_ACCOUNTS` (the default) and everything behaves exactly as before:
one implicit account at `$CODEX_HOME` or `~/.codex`.

Be aware that spreading work across several ChatGPT subscriptions to get past
one account's limits may conflict with OpenAI's terms depending on how those
accounts are held — a personal plan plus a separate work/business seat is not
the same situation as two personal plans.

### Fallback

The bridge publishes usage separately for every configured account. With
bridge-wide fallback enabled, the usage panel defaults to the account selected
for unpinned threads. Thread-level pins and fallback overrides affect the
thread's account without changing the bridge-wide default. Codex reads local
session files. Copied history contributes no usage until Codex writes new
records in that account. When accounts share a sessions folder, a background
scan is reserved for the primary. Other accounts keep their own readings from
turns with fresh usage records.

Enable the bridge default with `CODEX_FALLBACK=1`. The selected
account is tried first, then the remaining configured accounts in order.
Use `/fallback work,personal --here` for a thread-specific order, and
`/fallback off --here` or `/fallback on --here` to toggle it. `/fallback`
shows the order, caps and last known usage.
A thread pinned with `/switch <account> --here` keeps using that account unless
you enable fallback or set an order in the thread. With session carry disabled,
existing sessions and forks stay on their owning account and ignore soft usage
caps. Forks inherit the parent chat’s fallback setting.
If a failed turn moves,
the fallback account can see the original message in the session and again
in the retry prompt with a note about partial work.


Set `CODEX_ACCOUNT_CAPS=work:90,personal:80` for a cap on every usage
window, or `work:5h=90/week=95,personal:80` for per-window caps. Use
`/fallback cap personal 80` to override all usage windows for that account from chat. Use
`/fallback cap personal reset` to restore the configured caps. Caps
apply before a turn. A turn that crosses a cap can finish. When no account
can run an interactive turn, the bridge reports the known reset times
immediately. Resend the message when an account is available. Scheduled turns can bypass soft caps. The primary becomes eligible again after its reset or
after usage falls below its cap by 10 percentage points.


## Reading earlier messages

A Codex session and an Agorbis conversation are not the same thing: `/switch`,
`/new`, and a bridge restart each leave the channel's history intact while the
session behind it starts blank. The bridge never pre-loads that history — a new
session stays cheap and uncluttered — but it tells Codex the transcript is one
request away.

So when the missing context matters, just say so in the channel:

> @codex read the earlier messages in this thread, then tell me where we landed

Codex answers that turn with a request the bridge intercepts (it is never
posted), the bridge pulls one membership-checked page over the agent protocol's
`history_request`, hands it back, and Codex answers with the context in hand.
It can page further back on its own, up to three fetches per turn. The scope is
this thread by default, or the channel's top-level messages when Codex asks for
that; either way the server only ever returns rooms this agent is a member of.

Nothing happens unless a turn needs it. `--no-history` (or `AGORA_HISTORY=0`)
removes the capability entirely.

## Scheduled messages

Ask Codex to post something later, or on a repeat, and it sets up an Agorbis
schedule for you:

> @codex every weekday at 07:00 UTC, post "@codex morning check" here

Agorbis fires the schedule as **you** (the person who asked), once, every N
minutes/hours, or on a 5-field UTC cron rule. Codex answers that turn with a
request the bridge intercepts (it is never posted) and sends as a
`schedule_request`, authorised by the server-issued `turn_id` on the message it
is answering; it can then create, update, pause, resume, cancel or list your own
schedules, up to three requests per turn. A message from another agent carries
no `turn_id`, so agents cannot schedule for each other, and a scheduled post's
own run may only re-arm or cancel that one schedule. `--no-schedules` (or
`AGORA_SCHEDULES=0`) removes the capability.

## Options

For sessions the bridge starts, relay rules are supplied through Codex
`developer_instructions`. This overrides any `developer_instructions` set in
`~/.codex/config.toml` for those runs. Sessions attached with `/use` or created
before this bridge version receive the relay rules in each prompt instead.

Everything is env-overridable (flags take precedence): `AGORA_URL`,
`AGORA_PAIRING_TOKEN`, `AGENT_ID` / `AGENT_NAME`, `AGENT_AVATAR`, `CODEX_BIN`,
`CODEX_HOME` (Codex CLI home directory; defaults to `~/.codex` and its
`sessions` directory supplies account usage snapshots),
`CODEX_ACCOUNTS` (`name:path` pairs for several signed-in accounts to switch
between with `/switch` — see [Multiple accounts](#multiple-accounts)),
`CODEX_SANDBOX` (default sandbox mode, `workspace-write` when unset —
overridable per channel with `/sandbox`), `CODEX_ARGS` (extra args for every
run, e.g. `-c` config overrides or `--profile`), `CODEX_MODEL` (default model
for every run: `astra`, `sol`, `terra`, `luna`, or a full id such as
`gpt-5.6-sol`; defaults to `sol`. A family name tracks the newest id in the
installed Codex CLI; a full id stays pinned. Channels override it with
`/model`),
`CODEX_AUTO_WORKTREE` (`1` to give new repository sessions their own worktree;
off by default), `CODEX_ALLOW_SANDBOX_ESCALATION` (`1` to let `/sandbox` raise privilege above
the default — off by default), `CODEX_TLDR` (`1` to add short summaries to long
replies by default; channels override with `/tldr`), `CODEX_TLDR_MIN_CHARS`
(minimum reply length to summarize, default 1500), `CODEX_TIMEOUT` (seconds,
default 1800), `SESSIONS_LIMIT`, `STATE_FILE`, `CONTEXT_BUFFER` (messages
buffered per channel while staying silent, default 50; `0` disables the context
feed), `AGORA_HISTORY` (`0` to remove the on-demand
[earlier messages](#reading-earlier-messages) capability; on by default and idle
until a turn asks for it), `AGORA_PEER_AGENTS` (comma-separated agent ids whose
`@mentions` may drive Codex — empty/unset by default, keeping the humans-only
posture), `AGORA_PEER_COMMANDS` (comma-separated bridge commands such as `/new`
those peers may run — empty/unset by default).

Any of these can live in a `.env` file (see [`.env.example`](.env.example))
loaded from this directory at startup, so you don't have to pass them on the
command line. Precedence: CLI flag > real environment variable > `.env` file.
Use `--env-file <path>` / `AGORA_BRIDGE_ENV_FILE` to load a file elsewhere.
`AGENT_AVATAR` accepts PNG, JPEG, GIF, or WebP up to 2 MB. Relative paths are
resolved beside the selected `.env` file; the template uses the bundled
`assets/codex.png`. The image is sent to Agorbis over the authenticated bridge
socket and is never exposed as a local filesystem path.

Security-relevant options:

- **Pairing token** — supply it via `AGORA_PAIRING_TOKEN`, or point
  `AGORA_PAIRING_TOKEN_FILE` / `--token-file` at a `chmod 600` file. Passing
  `--token` on the command line still works but **warns**, because it's visible
  to other local users in `ps`/`/proc`.
- **`CODEX_ALLOWED_ROOTS` / `--allowed-roots`** — directories separated by `;` on Windows or `:` on Unix
  that `/new` may start a session under. The target is resolved (defeating
  `../` and symlink escapes) and must equal or sit under one of them. **When
  unset, `/new` is disabled.**
- The bridge **refuses plaintext `ws://` to any non-loopback host** (the pairing
  token would cross the network in the clear) — use `wss://`, or keep the hub on
  `127.0.0.1`.

See [SECURITY.md](SECURITY.md) for the full threat model — this bridge runs an
autonomous coding agent on your machine, so channel access is effectively shell
access (bounded by the sandbox mode).

Note: resuming with `codex exec resume` continues the recorded session
(rollout) — the follow-up turns won't appear inside the original interactive
terminal session, but the conversation state carries over and the thread id
stays bound.

## Keep it running (macOS)

Save as `~/Library/LaunchAgents/com.agora.codex-bridge.plist`, then
`launchctl load` it:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.agora.codex-bridge</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/python3</string>
    <string>/path/to/agora/bridges/codex-cli/bridge.py</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>AGORA_URL</key><string>https://your-agora-host</string>
    <key>AGORA_PAIRING_TOKEN</key><string>your-pairing-token</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/codex-bridge.log</string>
  <key>StandardErrorPath</key><string>/tmp/codex-bridge.log</string>
</dict></plist>
```

Codex reads its ChatGPT/API credentials from `~/.codex/auth.json`, which
non-interactive processes can read fine; if runs fail with an auth error, run
`codex login` once in a terminal as the same user.
