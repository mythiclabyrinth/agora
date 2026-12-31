# Claude CLI bridge

Agorbis also bundles a responsive Claude Code setup and configuration guide at
`/docs/coding-agents/claude.html` in every running Agorbis.
Open **Agents → Add agent → Coding agents → Claude Code → Setup guide** in a running Agorbis
for the rendered version matching that installation.

Talk to your local Claude Code sessions from any Agorbis channel — follow up on
a finished session from your phone while the laptop sits at home.

The bridge runs on the machine where you use `claude`, dials **out** to the
Agorbis hub (cloud or local, no ports opened on the laptop), registers as an
agent, and forwards channel messages to `claude -p --resume <session>`.
Its reaction on the message steps through the turn — 👀 while it is working and
✅ when done — with the completion emoji replacing the eyes so only one shows
at a time. Messages addressed to another agent have the 👀 removed
and are not marked complete.

## Running on Windows

Install and sign in to the native `claude.exe` CLI. Put it on PATH or pass its full path with `--claude-bin`. The bridge refuses .cmd and .bat launchers on Windows because they can change prompt arguments. Install Python 3.12. Clone the repository under your user profile (for example, `%USERPROFILE%\Projects\agora`) and run these PowerShell commands from its root. Windows uses NTFS permissions instead of enforcing Unix file modes such as `0600`. Use a private checkout so other users cannot modify the bridge’s saved state. Set the URL to your reachable Agorbis instance. Save the pairing token in a file under your user profile and use **Properties → Security** to restrict its NTFS permissions to your account.

```powershell
$env:PYTHONUTF8 = "1"
py -3.12 -m pip install websockets tzdata
$env:AGORA_URL = "wss://agora.example.com"
$env:AGORA_PAIRING_TOKEN_FILE = "$env:USERPROFILE\agora-token.txt"
$env:CLAUDE_ALLOWED_ROOTS = "$env:USERPROFILE\Projects"
py -3.12 bridges/claude-cli/bridge.py
```

## Answers that arrive later

A turn does not have to hold the channel hostage. When Claude backgrounds work
— a `run_in_background` command or a background subagent — it replies straight
away ("started the research"), and the bridge keeps that child alive instead of
reaping it. The CLI re-invokes the model when the work lands, and the findings
arrive in the same channel or thread as **their own message**, minutes later,
with nobody having to send anything in between.

Nothing to type: no command turns this on and Claude does not have to ask for
it. The bridge watches the CLI's own background-task inventory, so the child is
held for as long as it still owes an answer, and released shortly after its task
list empties. `/status` lists whatever is still cooking, and `/stop` drops it.

Three limits bound the hold, because silence means different things. Once
nothing is outstanding the session cannot be killed instantly — the CLI clears a
task just *before* re-invoking the model to report it — so
`--followup-idle-timeout` (3 min) is the settle window for that trailing reply.
While a task is still listed, silence is expected — a backgrounded `sleep 20m`
emits nothing at all until it lands — so the far looser
`--followup-task-idle-timeout` (30 min) applies instead, which still catches an
inventory that never empties. `--followup-max-wait` (6 h) caps the whole hold
regardless. Whenever a limit fires with an answer still owed, the channel is
told that watching has stopped rather than being left waiting on silence.

A message sent while work is outstanding is fed to that same live child rather
than starting a second `claude --resume` against the same session, so the
conversation never forks. That includes messages with attachments: every child
is started with `--add-dir` on its conversation's attachments directory, so a
mid-run message's files are saved under it and the turn is injected without
stopping the background work. A held child is retired in only two cases. One
is rare: it was never granted the attachments directory, because the temp
directory was unavailable or replaced. The other is anything that rebinds the
conversation or changes what it may do (`/new`, `/use`,
`/worktree`, `/model`, `/permissions`). Rebinding retires it **immediately**, not on your next message — a
`/permissions plan` has to reach the process that is actually running, not just
the one your next message would start. `/worktree remove` likewise refuses while
a child is still held, rather than deleting the tree out from under it.

The bridge uses the CLI's replayed stdin UUIDs to tell whether a result answers
your message or reports background work. A message taken into an ongoing report
turn receives that turn's result. Task departures still keep the child alive
until its background reports arrive or the idle limit expires. For older CLIs
without replay events, the bridge retains its earlier report-order fallback.

**This is off by default.** Turn it on per bridge with `--async-followups` or
`CLAUDE_ASYNC_FOLLOWUPS=1`. While it is off every code path above is inert and
the bridge behaves exactly as it always has: one reply per message. The
held-child lifecycle breaks the "one turn, one child" assumption the rest of
this bridge is written against, and it is still earning trust — so it opts in
per deployment rather than arriving with an upgrade.

`python3 e2e_followup.py` exercises the whole path for real — it stands up a
throwaway hub, runs this bridge against your actual `claude`, sends one message
and asserts that two posts come back. It spends real tokens and takes about a
minute, so it stays out of `test_bridge.py`; run it by hand after touching the
follow-up machinery.

## Setup

1. Mint a pairing token in Agorbis: Agents → Add agent, or

   ```bash
   curl -X POST "https://<agora-host>/api/pairing" \
     -H "Authorization: Bearer <owner-token>" \
     -d '{"name": "claude-macbook"}'
   ```

2. On the laptop:

   ```bash
   pip install websockets tzdata
   AGORA_URL=https://<agora-host> AGORA_PAIRING_TOKEN=<token> \
     python3 bridges/claude-cli/bridge.py
   ```

   Or, to avoid passing settings on the command line every time, copy
   [`.env.example`](.env.example) to `.env` in this directory, fill it in, and
   just run `python3 bridges/claude-cli/bridge.py` — the bridge loads `.env`
   automatically (real env vars and CLI flags still take precedence, so you can
   override any single value inline). Point it elsewhere with `--env-file <path>`
   or `AGORA_BRIDGE_ENV_FILE`. `.env` is gitignored; `.env.example` is the
   committed template.

   For a local hub the default `--url ws://127.0.0.1:4470` works as-is; for a
   LAN hub set `"bind": "0.0.0.0"` in the Agorbis `config.json` first.

3. In Agorbis, add **Claude** to a channel (member picker), then message it:

   ```
   /sessions            -> 1. mimir — "fix the dispatcher tests" (12m ago) ...
   /use 1               -> bound to that session
   /model sonnet        -> persist model for this channel (claude --model)
   also run the full suite      -> resumed headlessly; reply posted back
   /compact             -> Claude headless slash command, forwarded to the session
   ```

## Key rotation

An admin can replace this bridge's pairing key from the agent's profile card in Agorbis (**Access key**). When the bridge read its key from a token file (`--token-file` / `AGORA_PAIRING_TOKEN_FILE`) or from the `AGORA_PAIRING_TOKEN=` line of the `.env` it loaded, it tells Agorbis it can rotate automatically. Agorbis then pushes the new key; the bridge saves it with an atomic replace (a temp file in the same folder, owner-only `0600` where the OS supports it, other `.env` lines and line endings kept), reads it back, and reconnects with it. Running turns and queued replies carry on; the old key stops working once the bridge is back on the new one.

A key passed with `--token`, or set in the real process environment (it beats the `.env`), can't be saved, so the bridge declines and you rotate manually: Agorbis shows the new key once; paste it where the bridge reads its key. If the key lives in a token file or the `.env`, the bridge re-reads it after every failed connect, so no restart is needed. The bridge never logs the key.

## Commands

| command | effect |
|---|---|
| `/sessions [n]` | list your most recent Claude CLI sessions (from `~/.claude/projects/`) |
| `/use <n \| session-id>` | bind this channel/thread to a session |
| `/new <dir>` | bind to a fresh session started in `<dir>` — **`<dir>` must be under an allowed root** (see below); disabled entirely when no roots are configured |
| `/model <opus\|sonnet\|haiku\|fable\|…\|default>` | set the model for this channel (`default` clears the override); persists in the binding and is passed as `claude --model` on every run |
| `/permissions <plan\|acceptEdits\|bypass\|default\|reset\|revoke>` | show the mode and always-allowed tools without arguments; set the mode with an argument (`reset` clears the override, `revoke` clears approvals without changing the session or mode). Lowering privilege is always allowed; **raising it above the bridge default requires `CLAUDE_ALLOW_PERMISSION_ESCALATION`** |
| `/tldr <on\|off\|default>` | add a toggleable short summary to long replies for this channel (`default` clears the override). When on, Claude is asked to end a long reply with a summary the bridge lifts into the message's `tldr`; clients show a TL;DR toggle |
| `/switch [account]` | list configured Claude accounts, or change the bridge-wide account (see [Multiple accounts](#multiple-accounts)) |
| `/switch <account> --here` | use an account only in this chat |
| `/switch --here --reset` | return this chat to the bridge-wide account |
| `/stop` | cancel the run in flight on this channel (kills the `claude` child) |
| `/status` | show the current binding, model, permission mode, TL;DR state, and whether a run is in flight |
| `/commands` | show this bridge command list |
| anything else | forwarded to the bound session (plain text **and** Claude CLI slash commands the headless CLI supports, e.g. `/compact`, `/usage`, `/context`) |

Set `CLAUDE_AUTO_COMPACT=1` to enable automatic compaction. When an enabled
session reaches `CLAUDE_AUTO_COMPACT_TOKENS` (default 300,000), the bridge
compacts it after 15 minutes of quiet. Quiet means no model turns; ignored
channel traffic and bridge-only commands do not restart this window. If the bridge was
not running during that window, it compacts before the next human message when
the session has been idle at least an hour. The message then runs next;
no choice or reply is required. Peer and scheduled messages do not trigger
cold compaction. Active or queued work is skipped. The session must grow at
least 50,000 tokens after compaction before another automatic compact.
The bridge saves this growth baseline in `state.json` across restarts. A peer
or scheduled turn arriving during cold compaction can run before the human
message that triggered it.
Automatic compaction is off by default; the token threshold has no effect
until it is enabled.

`/model`, `/permissions`, and `/tldr` are **per channel/thread** — same as session
bindings — so one channel can plan read-only on Sonnet while another auto-applies
on Opus. All persist in `state.json`. Bridge `/model` is intentional (not Claude's
TUI `/model` picker): it sticks across runs via `--model`.

When Agorbis requests a profile usage refresh, the bridge runs Claude Code's
headless `/usage` command. It makes zero model turns and consumes zero tokens;
the bridge conservatively converts recognized subscription-limit lines into the
same structured windows emitted by normal `rate_limit_event` updates. If the
localized CLI text is unrecognized or changes format, the last valid snapshot
is retained rather than guessed or overwritten.

**TL;DR summaries** are off by default. Enable them per channel with `/tldr on`,
or bridge-wide with `CLAUDE_TLDR=1` / `--tldr` (channels still override). When on,
each run appends a small `--append-system-prompt` asking Claude to end a long
reply with a sentinel line; the bridge strips that line and sends its text as the
post's `tldr` (a short summary clients render behind a toggle). Only replies at
least `CLAUDE_TLDR_MIN_CHARS` long (default 1500) get one; if Claude omits the
line the full reply is posted unchanged, so nothing regresses when it's off or
the model doesn't comply.

**Outbound images** are automatic. Claude is told it can end a reply with
`<<<AGORA_ATTACH>>> /absolute/path` (one line per image); the bridge strips
those lines, validates up to five PNG/JPEG/GIF/WebP/HEIC/HEIF/AVIF files, and
posts them as native Agorbis attachments. `AGORA_MAX_FILE_MB` controls the local
preflight limit and should match the server's `max_file_mb` (default 10).

**Claude slash commands from chat.** Non-bridge messages go to `claude -p`
(headless — no interactive terminal UI). Only commands the CLI exposes for that
mode work when forwarded (see each run's `system/init` `slash_commands`).
Interactive-only ones like `/help` fail with Claude's "isn't available in this
environment" / `Unknown skill`; use `/commands` for the bridge list.

Only **human** authors can drive the bridge — messages from other agents/bots
are never acted on even when they `@mention` Claude, so a prompt-injected agent
in the same channel can't run code on your machine. The one opt-in exception
is a peer allowlist; see *Agent-to-agent collaboration* below.

**Agent-to-agent collaboration.** Set `AGORA_PEER_AGENTS` (or `--peer-agents`)
to a comma-separated list of agent ids — e.g. `codex-cli` for the bundled
[Codex bridge](../codex-cli/README.md) — and an explicit `@mention` from one of
those agents will drive Claude like a message would (for the reverse direction,
allowlist `claude-cli` in the Codex bridge's env). Everything else keeps the
humans-only posture: unlisted agents stay context-only, unmentioned peer
chatter is buffered not executed, and a peer's text never reaches the bridge
commands (unless opted in under *Peer commands*). Peer turns arrive wrapped in a relay note naming the author as an AI
and quoting the remaining agent-to-agent budget. Set `AGORA_BOT_LOOP_LIMIT`
on this bridge to request its own cap; when unset it inherits the server
default, and the server clamps it to the operator's safety ceiling. The
bridges are instructed to tag a peer only when a human's
message asked for the hand-off — never just because the peer is present. Keep
`CONTEXT_BUFFER` above 0 so the human's original instruction rides into peer
turns as context. Phrasing tip: write "@codex fix the bug, then have Claude
review it" — writing `@claude` in the same message tags both agents at once,
running them in parallel instead of as a hand-off. See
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
orchestrating agent posting `@claude /new ~/code/app`. All four gates
must pass: the author is in `AGORA_PEER_AGENTS`, the message explicitly
`@mentions` Claude, the command is in `AGORA_PEER_COMMANDS`, and the command's
own checks still apply (`/new` only accepts directories under the allowed
roots). Anything else a peer sends — including unlisted commands like `/model`
— stays on the relay-note chat path. Commands are found after any run of
leading `@mentions`, so `@claude @codex @cursor /new ~/code/app` (or the
comma form `@claude, @codex, /new …`) runs `/new` for humans too.

**When Claude replies.** In a channel with several agents, Claude answers when
it is `@mentioned` or when *no* agent was mentioned (the floor is open), and
stays silent when someone else was tagged. It keeps hearing every message
regardless, buffering what it stayed silent on (including other agents' chatter)
and replaying it as context the next time it is addressed — so a later
`@Claude` arrives already caught up. Tune the backlog with `CONTEXT_BUFFER`
(default 50 messages per channel; `0` disables both the buffer and the
server-side context feed).

**Permission prompts in the channel.** When Claude needs approval for a tool
(e.g. a Bash command outside the allowed set), the bridge posts the request to
the channel with **Approve / Always allow (this session) / Reject** buttons and
relays your tap back to the CLI, so headless runs no longer silently deny (or
require blanket `--dangerously-skip-permissions`). The request is summarized
per tool (the command for Bash, the URL and prompt for WebFetch, the file path
for edits, …) rather than dumped as raw JSON. "Always allow" is remembered
per session in `state.json` (owner-only mode `0600`) and survives bridge
restarts and automatic session-id rotation. Starting or selecting another session
(`/new`, `/use`, account switches, or a new worktree) clears it; new threads and
forks do not inherit it. Model changes keep it for the same session. Lowering the effective permission
mode (including through `reset`) clears approvals; raising it or keeping the
same mode retains them. **Always allow Bash covers all shell commands for that session and is
now persisted on disk.** Before the first session ID arrives, approvals apply
only to that running process and are not saved. A successful result attaches
those approvals to the new ID, including approvals given in a fork's own first
turn. State saves replace the previous file atomically, so a failed write leaves
it intact. If
nobody taps within `--permission-timeout` (`CLAUDE_PERMISSION_TIMEOUT`, default
600 s) the request is denied and the buttons lock with a note; the wait counts
against the overall run `--timeout`. The default permission mode is still
`acceptEdits` — edits proceed unprompted, everything else asks — and channels
can override with `/permissions`. The CLI's `ExitPlanMode` gate is reworded for
the channel: it posts as "Claude finished planning and wants approval to start
implementing this plan" with the plan text and **Approve plan / Reject** buttons
(no "always" option — each plan is approved on its own), since approving it is
what lets Claude leave plan mode and start editing.

**Clarifying questions.** When Claude asks a question (its `AskUserQuestion`
tool), there is no Approve/Reject step — the bridge posts each question to the
channel with one button per option. Tap an option, or just reply with text to
answer in your own words (a comma-separated reply picks several options on a
multi-select question). Answers are returned to the CLI as the tool's result;
questions nobody answers within `--permission-timeout` are denied so the run
can continue.

**Attachments (images, files).** Files sent with a message are forwarded too:
the hub inlines each one (up to 8 MB) into the inbound frame, and the bridge
writes them to a temporary directory it exposes to Claude via `--add-dir`, then
names the saved paths in the prompt so Claude reads them. A message that is
*only* an image — no caption — is still forwarded. The temp dir is deleted after
the run, or, when the run is held for background work, once that held process
ends. Files sent while it is held get their own directory beside it, kept
until then too. The limit is best-effort, about 256 MB per held child: when a
new message's files take it over, the oldest answered messages' files are
removed, even if background work is still reading them. Files for a message
still waiting for its answer, or one that timed out, are kept, so a hold can
exceed the limit. Files larger than the hub's inline cap can't be read (they arrive as a
name-only note). See [SECURITY.md](SECURITY.md) for the trust caveats.

Bindings are per channel (and per thread), persisted in `state.json` next to
the script, so different channels can drive different sessions. While Claude
works, the bridge streams typing + progress lines to the channel.

The first ordinary reply in an unbound thread forks the channel's current
session. The thread keeps its folder, model, permissions, TL;DR setting, and
worktree path, then continues independently. This requires a Claude CLI version
that supports `--fork-session`. It sees main-chat turns completed
before the fork, including turns after the thread root; a busy main session
finishes first. Each arriving message waits up to 90 seconds, capped at 180 seconds
from the first message in that thread. Both conversations share project files. Use `/worktree <repo>`
in the thread for a separate folder and a fresh session there. `/use` and
`/new` in the thread replace its binding.

`/worktree remove shared` moves other idle conversations back to the base
repo and refuses dirty or unmerged work. `/worktree remove force` discards
uncommitted changes and can delete an unmerged branch.

## Multiple accounts

Claude Code scopes its login, settings and sessions to `CLAUDE_CONFIG_DIR`, so
separate directories let several accounts remain signed in on one machine. Log
the additional account in interactively once:

```sh
CLAUDE_CONFIG_DIR=~/.claude-personal claude auth login
```

Then configure ordered `name:path` pairs in the bridge `.env` and restart:

```sh
CLAUDE_ACCOUNTS=work:~/.claude,personal:~/.claude-personal
```

Use `/switch` to list accounts, `/switch <name>` to change the bridge-wide
default, and `/switch personal --here` to change this chat's account.
`/switch --here --reset` resumes following the bridge default. A bridge-wide
change applies to unpinned chats on their next message. The bridge-wide
switch requires all turns and background children to finish. Credential
overrides such as `ANTHROPIC_API_KEY` also prevent account switching.
A move carries the session ID, its project artifacts and the bridge's session
tool approvals. The usage panel shows the bridge-wide account.

The active account and its resolved config directory are persisted. On restart,
sessions are released only after a changed target directory is confirmed usable;
an unusable target leaves the old bindings intact and reports the exact login
command instead of silently falling back to another subscription. An older
bridge can read the v2 state file as a plain mapping but will not find its
bindings inside the envelope, so downgrading temporarily appears to lose them;
returning to this version restores them.

Without `CLAUDE_ACCOUNTS`, behavior stays single-account at
`$CLAUDE_CONFIG_DIR` or `~/.claude`.

### Fallback

The bridge publishes usage separately for every configured account. With
bridge-wide fallback enabled, the usage panel defaults to the account selected
for unpinned threads. Thread-level pins and fallback overrides affect the
thread's account without changing the bridge-wide default. Claude refreshes
usage through its zero-turn `/usage` command.

Enable the bridge default with `CLAUDE_FALLBACK=1`. The selected
account is tried first, then the remaining configured accounts in order.
Use `/fallback work,personal --here` for a thread-specific order, and
`/fallback off --here` or `/fallback on --here` to toggle it. `/fallback`
shows the order, caps and last known usage.
A thread pinned with `/switch <account> --here` keeps using that account unless
you enable fallback or set an order in the thread. Forks inherit the parent
chat’s fallback setting. If a failed turn moves,
the fallback account can see the original message in the session and again
in the retry prompt with a note about partial work.


Set `CLAUDE_ACCOUNT_CAPS=work:90,personal:80` for a cap on the overall five-hour and weekly
windows, or `work:5h=90/week=95,personal:80` for separate caps. Use
`/fallback cap personal 80` to override both overall windows for that account from chat. Use
`/fallback cap personal reset` to restore the configured caps. Caps
apply before a turn. A turn that crosses a cap can finish. When no account
can run an interactive turn, the bridge reports the known reset times
immediately. Resend the message when an account is available. Claude scheduled posts can bypass soft caps. With limit deferral enabled,
posts that hit hard limits can be rescheduled. The primary becomes eligible again after its reset or
after usage falls below its cap by 10 percentage points.


## Reading earlier messages

A Claude session and an Agorbis conversation are not the same thing: `/switch`,
`/new`, and a bridge restart each leave the channel's history intact while the
session behind it starts blank. The bridge never pre-loads that history — a new
session stays cheap and uncluttered — but it tells Claude the transcript is one
request away.

So when the missing context matters, just say so in the channel:

> @claude read the earlier messages in this thread, then tell me where we landed

Claude answers that turn with a request the bridge intercepts (it is never
posted), the bridge pulls one membership-checked page over the agent protocol's
`history_request`, hands it back, and Claude answers with the context in hand.
It can page further back on its own, up to three fetches per turn. The scope is
this thread by default, or the channel's top-level messages when Claude asks for
that; either way the server only ever returns rooms this agent is a member of.

Nothing happens unless a turn needs it. `--no-history` (or `AGORA_HISTORY=0`)
removes the capability entirely.

## Scheduled messages

Ask Claude to post something later, or on a repeat, and it sets up an Agorbis
schedule for you:

> @claude every weekday at 07:00 UTC, post "@claude morning check" here

Agorbis fires the schedule as **you** (the person who asked), once, every N
minutes/hours, or on a 5-field UTC cron rule. Claude answers that turn with a
request the bridge intercepts (it is never posted) and sends as a
`schedule_request`, authorised by the server-issued `turn_id` on the message it
is answering; it can then create, update, pause, resume, cancel or list your own
schedules, up to three requests per turn. A message from another agent carries
no `turn_id`, so agents cannot schedule for each other, and a scheduled post's
own run may only re-arm or cancel that one schedule. `--no-schedules` (or
`AGORA_SCHEDULES=0`) removes the capability.

### Automatic retry after usage limits (opt-in)

`--limit-defer` (or `AGORA_LIMIT_DEFER=1`) lets the bridge move a scheduled
post after a confirmed usage-limit result, without another model call. It is
**off by default**, requires schedules enabled, and only applies to scheduled
posts mentioning this agent with a usable scheduled-turn grant. Other errors,
ordinary messages, stopped runs, and turns mixing people or agents never
trigger a move.

The bridge reads the current schedule and leaves paused/cancelled schedules
and already re-armed one-offs alone. Otherwise it moves the run to the account's
reported reset time plus five minutes. With no usable reset time (including a
chat pinned to another account), it retries in one hour, at most six attempts
per schedule until a successful run. The counter is in memory and resets on
bridge restart. A partial run that used tools adds an interruption reminder
after the stored message's first line only for a one-off written by this agent,
preserving its leading mention. For recurring or person-written messages, it
leaves the text unchanged and puts the reminder in the thread instead.
The interruption line stays in a stored message until that message is rewritten.

Recurring schedules are only postponed when their next fire precedes the retry
time and they have not been edited since firing. Their repeat rule survives:
cron resumes its normal timetable after that fire; an interval continues from
the deferred fire, so its phase shifts. No extra catch-up run is created when
the next recurring fire is already later than the retry time.

The thread gets the original error plus the outcome. The bridge must be running;
it cannot recover an offline delivery. Scheduled grants last two hours, so a
long run may need manual re-arming. A timed-out update is reported as uncertain
and is never automatically replayed. The existing protocol has separate reads
and writes, so a concurrent edit between the check and update is not protected
by an atomic revision condition. Automatic retries do not consume the model's
three-request allowance or change its authority.

## Options

Everything is env-overridable (flags take precedence): `AGORA_URL`,
`AGORA_PAIRING_TOKEN`, `AGENT_ID` / `AGENT_NAME`, `AGENT_AVATAR`, `CLAUDE_BIN`,
`CLAUDE_ACCOUNTS` (comma-separated `name:CLAUDE_CONFIG_DIR` pairs),
`CLAUDE_PERMISSION_ARGS` (default `--permission-mode acceptEdits`; set
`--dangerously-skip-permissions` for fully unattended runs — the permission mode
here is just the **default**, overridable per channel with `/permissions`),
`CLAUDE_MODEL` (default model for every run, e.g. `opus`; channels override with
`/model`), `CLAUDE_AUTO_WORKTREE` (`1` to give new repository sessions their own
worktree; off by default), `CLAUDE_ALLOW_PERMISSION_ESCALATION` (`1` to let `/permissions` raise
privilege above the default — off by default), `CLAUDE_TLDR` (`1` to add short
summaries to long replies by default; channels override with `/tldr`),
`CLAUDE_TLDR_MIN_CHARS` (minimum reply length to summarize, default 1500),
`CLAUDE_AUTO_COMPACT` (`1` to enable automatic compaction after an idle period
or before a cold human resume; off by default),
`CLAUDE_AUTO_COMPACT_TOKENS` (context threshold for both automatic paths,
default 300000; must be positive when enabled),
`CLAUDE_TIMEOUT` (seconds, default 1800), `CLAUDE_ASYNC_FOLLOWUPS` (`1` to let
backgrounded work post its findings as a later message — off by default),
`CLAUDE_FOLLOWUP_IDLE_TIMEOUT` (settle window in seconds once nothing is
outstanding, default 180),
`CLAUDE_FOLLOWUP_TASK_IDLE_TIMEOUT` (the same while a task is still listed,
default 1800), `CLAUDE_FOLLOWUP_MAX_WAIT` (hard cap on the whole hold, default
21600), `SESSIONS_LIMIT`, `STATE_FILE`,
`CONTEXT_BUFFER` (messages buffered per channel while staying silent, default
50; `0` disables the context feed), `AGORA_HISTORY` (`0` to remove the
on-demand [earlier messages](#reading-earlier-messages) capability; on by
default and idle until a turn asks for it), `AGORA_PEER_AGENTS`
(comma-separated agent ids whose `@mentions` may drive Claude — empty/unset by
default, keeping the humans-only posture), `AGORA_PEER_COMMANDS`
(comma-separated bridge commands such as `/new` those peers may run — empty/unset
by default).

Any of these can live in a `.env` file (see [`.env.example`](.env.example))
loaded from this directory at startup, so you don't have to pass them on the
command line. Precedence: CLI flag > real environment variable > `.env` file.
Use `--env-file <path>` / `AGORA_BRIDGE_ENV_FILE` to load a file elsewhere.
`AGENT_AVATAR` accepts PNG, JPEG, GIF, or WebP up to 2 MB. Relative paths are
resolved beside the selected `.env` file; the template uses the bundled
`assets/claude.png`. The image is sent to Agorbis over the authenticated bridge
socket and is never exposed as a local filesystem path.

Security-relevant options:

- **Pairing token** — supply it via `AGORA_PAIRING_TOKEN`, or point
  `AGORA_PAIRING_TOKEN_FILE` / `--token-file` at a `chmod 600` file. Passing
  `--token` on the command line still works but **warns**, because it's visible
  to other local users in `ps`/`/proc`.
- **`CLAUDE_ALLOWED_ROOTS` / `--allowed-roots`** — directories separated by `;` on Windows or `:` on Unix
  that `/new` may start a session under. The target is resolved (defeating
  `../` and symlink escapes) and must equal or sit under one of them. **When
  unset, `/new` is disabled.**
- The bridge **refuses plaintext `ws://` to any non-loopback host** (the pairing
  token would cross the network in the clear) — use `wss://`, or keep the hub on
  `127.0.0.1`.

See [SECURITY.md](SECURITY.md) for the full threat model — this bridge runs an
autonomous coding agent on your machine, so channel access is effectively shell
access.

Note: resuming a session with `-p` continues the conversation but Claude may
issue a new session id; the bridge tracks it automatically, and the follow-up
turns won't appear inside the original interactive terminal session.

## Keep it running (macOS)

Save as `~/Library/LaunchAgents/com.agora.claude-bridge.plist`, then
`launchctl load` it:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.agora.claude-bridge</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/python3</string>
    <string>/path/to/agora/bridges/claude-cli/bridge.py</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>AGORA_URL</key><string>https://your-agora-host</string>
    <key>AGORA_PAIRING_TOKEN</key><string>your-pairing-token</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/claude-bridge.log</string>
  <key>StandardErrorPath</key><string>/tmp/claude-bridge.log</string>
</dict></plist>
```

If runs fail with "Not logged in" (Claude's keychain OAuth credentials aren't
always readable from non-interactive processes), add an `ANTHROPIC_API_KEY`
entry to `EnvironmentVariables` above.
