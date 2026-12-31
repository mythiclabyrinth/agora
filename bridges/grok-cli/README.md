# xAI Grok Build CLI bridge

Agorbis also bundles a Grok Build CLI setup and configuration guide at
`/docs/coding-agents/grok.html` in every running Agorbis. Open
**Agents → Add agent → Coding agents → Grok Build CLI → Setup guide** in
a running Agorbis for the rendered version matching that installation.

Continue local Grok Build CLI (`grok`) sessions from Agorbis with your Grok
subscription, switch models and reasoning effort per channel, move between
several signed-in subscriptions, and run Grok against repositories on the
machine where this bridge is running.

## Prerequisites

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
grok login --device-auth   # or plain `grok login` on a machine with a browser
pip install websockets
```

`grok login` opens a browser. `--device-auth` prints a code to enter on any
other device, which suits a headless or remote machine. The bridge cannot
sign in for you: it runs `grok` headless and reports that the account is not
signed in until you have. A grok.com plan that includes Grok Build works; so
does an `XAI_API_KEY` in the bridge's environment (billed per token by xAI)
on a single-account bridge; with several `GROK_ACCOUNTS` the key is ignored
and each account needs its own login.

## Setup

1. In Agorbis, open **Agents → Add agent** and create an agent pairing token.
2. Copy `.env.example` to `.env`, set `AGORA_URL`, `AGORA_PAIRING_TOKEN`, and
   at least one `GROK_ALLOWED_ROOTS` directory.
3. Start the bridge on the computer containing your repositories:

   ```bash
   python3 bridges/grok-cli/bridge.py
   ```

4. Add **Grok** to an Agorbis channel and start a session:

   ```text
   /new /Users/you/code/project
   /model fast
   /effort high
   Investigate and fix the failing authentication test
   ```

The bridge dials out to Agorbis, so no inbound port needs to be opened.

## Key rotation

An admin can replace this bridge's pairing key from the agent's profile card in Agorbis (**Access key**). When the bridge read its key from a token file (`--token-file` / `AGORA_PAIRING_TOKEN_FILE`) or from the `AGORA_PAIRING_TOKEN=` line of the `.env` it loaded, it tells Agorbis it can rotate automatically. Agorbis then pushes the new key; the bridge saves it with an atomic replace (a temp file in the same folder, owner-only `0600` where the OS supports it, other `.env` lines and line endings kept), reads it back, and reconnects with it. Running turns and queued replies carry on; the old key stops working once the bridge is back on the new one.

A key passed with `--token`, or set in the real process environment (it beats the `.env`), can't be saved, so the bridge declines and you rotate manually: Agorbis shows the new key once; paste it where the bridge reads its key. If the key lives in a token file or the `.env`, the bridge re-reads it after every failed connect, so no restart is needed. The bridge never logs the key.

## Commands

| Command | Effect |
|---|---|
| `/sessions [n]` | List recent Grok sessions on this chat's account |
| `/use <n \| session-id>` | Bind the Agorbis channel/thread to a session |
| `/new <dir>` | Start a fresh session under an allowed root |
| `/worktree <repo> [branch]` | Create and bind an isolated Git worktree |
| `/worktree show` / `/worktree remove [shared\|force]` | Inspect or remove the thread's worktree |
| `/worktree list`, `/worktrees` | List worktrees managed by this bridge |
| `/models` | List the models this chat's account offers, with their effort levels (read from grok's own model cache; no request is made) |
| `/model <alias \| id \| default>` | Store a model override; aliases `fast` (grok-4.7-build-fast), `4.7`, `4.6`, `4.5` |
| `/effort <level \| default>` | Store a reasoning effort; only levels the model offers are accepted (grok-4.5 has no `xhigh`) |
| `/mode <plan \| ask \| agent \| force \| default>` | Change what Grok may do (see below) |
| `/tldr <on \| off \| default>` | Add a toggleable short summary to long replies |
| `/switch [account]` | List accounts, or move every unpinned chat onto one |
| `/switch <account> --here` / `/switch --here --reset` | Pin only this chat to an account, or return it to the bridge-wide one |
| `/fallback [on \| off \| default \| a,b] --here` | Show or set this chat's account fallback |
| `/stop` | Cancel the run: SIGTERM, then SIGKILL after 12 seconds |
| `/status` | Folder, session, model, effort, mode, account, fallback, and the last turn's token and cost estimate |
| `/commands` | Show the command list |

There is no `/compact`: headless grok compacts a long session by itself, and
the bridge resends its relay note when that happens.

## Modes

Headless grok (`grok -p`) cannot ask anyone for approval. These are the modes
as checked against Grok Build CLI 1.0.122:

| Mode | grok flag | What happens |
|---|---|---|
| `agent` (default) | `--permission-mode auto` | Edits and commands run. Grok's own safety check blocks risky calls; the model is told and carries on. |
| `ask` | `--permission-mode default` | Reads work. The first edit or command that needs approval **ends the turn**; the bridge replies with what Grok wanted to do and suggests `/mode agent`. |
| `plan` | `--permission-mode plan` | Grok writes only its plan and returns it; nothing in the repository changes. |
| `force` | `--permission-mode bypassPermissions` | Every call runs with no checks. Refused unless the bridge starts with `GROK_ALLOW_FORCE=1`. |

`acceptEdits` is deliberately unused: headless grok refuses edits in it
exactly as in `default` mode.

## Vendor imports (Claude Code, Cursor, Codex)

By default grok also loads Claude Code, Cursor and Codex setup from your home
directory and the project: their skills, rules, agent files, MCP servers,
hooks, and session history. For a chat agent that means tools and hooks
nobody configured for it, so the bridge turns all of those off for its own
runs by setting the eighteen `GROK_{CLAUDE,CURSOR,CODEX}_{SKILLS,RULES,AGENTS,MCPS,HOOKS,SESSIONS}_ENABLED=0`
variables in the child's environment. Your interactive `grok` is unaffected.
Set `GROK_IMPORT_COMPAT=1` to let the bridge's runs load them too.

Checked against 1.0.122: with imports on, a test project's Cursor MCP server
and a Claude `UserPromptSubmit` hook both loaded and the hook ran; with them
off, no MCP server loaded, only Grok's bundled skills loaded, and the hook did
not run.

What the switch does not cover:

- Grok's own configuration (`~/.grok/config.toml`, `~/.grok/hooks/`, its
  plugins and MCP servers) still loads.
- A project's `AGENTS.md`, `.grok/` hooks and MCP servers load only in a
  folder grok trusts. Headless runs do not trust a new folder. Trust one by
  running `grok --trust` in it once, or pass `GROK_ARGS=--trust` to trust every
  bound folder, which also turns on that folder's hooks and MCP servers.
- Claude permission allow/deny rules in `.claude/settings.json` still apply.
  The bridge's `--permission-mode` flag always wins over their `defaultMode`.

## Multiple accounts

grok keeps its login, sessions and model list inside `GROK_HOME` (default
`~/.grok`), so one directory per subscription is a complete account. Sign
each one in yourself, once:

```bash
GROK_HOME=~/.grok-work grok login --device-auth
```

Then list them, first one is the bridge-wide default:

```bash
GROK_ACCOUNTS=personal:~/.grok,work:~/.grok-work
```

The bridge only points each grok child at a directory. It reads nothing
from `auth.json` except the `email` field, which `/switch` shows.

- `/switch work` moves every chat that is not pinned onto `work`. It refuses
  while a run is in flight and when `work` is not signed in.
- `/switch work --here` pins just this chat; `/switch --here --reset` follows
  the bridge-wide account again.
- A grok session lives in the account that made it. A chat that changes
  account starts a fresh session in the same folder (it can ask the relay for
  the earlier messages).
- A new thread forks the main chat's session (`-r <id> --fork-session`), so
  it starts with everything the main chat said. A thread on a different
  account than the main session is seeded with recent main-chat messages
  instead.

### Fallback and usage

Grok writes no quota numbers to disk and has no usage command, so the bridge
follows the Codex bridge's approach without percentage windows or caps:

- Fallback is off by default. With `GROK_FALLBACK=1` (or `/fallback on --here`),
  a turn that grok refuses with a **usage or rate limit** error is retried on
  the next account in a fresh session — but only when Grok had not started any
  edits or commands in the failed attempt. A bare HTTP 402/403 is never treated
  as a limit. Pinned chats stay on their account unless their own fallback is on.
- A chat keeps running on the account of its live session while that account
  works, rather than bouncing back to the preferred account.
- A limited account is skipped until the reset time Grok gave. When Grok gave
  none, it is skipped for 15 minutes (60 seconds for a rate limit) and then
  tried again.
- Outages ("temporarily overloaded") are retried twice on the same account.
  A signed-out account is skipped for a minute and the reply says how to sign
  it in.
- Agorbis's usage panel shows each account as usable, limited or unavailable.
  A reset time appears only when Grok stated one.
- `/status` shows the last turn's tokens and grok's `total_cost_usd`. That is
  an estimate at API prices; a subscription is billed by its quota, not by it.

## Attachments

Inbound files are written to a temporary directory added with `--add-dir`
for that run; Grok opens images with its file-reading tool (headless grok has
no image flag). Images smaller than 512 pixels on a side get a note that
details may be unreadable. Outbound images work like the other bridges: the
model ends a reply with `<<<AGORA_ATTACH>>> /absolute/path` lines.

See [SECURITY.md](SECURITY.md) before exposing the agent to other users.

## Configuration

All options are available through `--help`, and every variable is listed in
`.env.example` and the bundled setup guide. Grok-specific ones: `GROK_BIN`
(default `grok`; `~/.grok/bin/grok` is found even with a minimal `PATH`),
`GROK_HOME`, `GROK_ACCOUNTS`, `GROK_FALLBACK`, `XAI_API_KEY`, `GROK_MODEL`
(empty uses grok's default), `GROK_EFFORT`, `GROK_MODE` (default `agent`),
`GROK_ALLOW_FORCE`, `GROK_IMPORT_COMPAT`, `GROK_ARGS`, `GROK_ALLOWED_ROOTS`,
`GROK_AUTO_WORKTREE`, `GROK_TLDR`, `GROK_TLDR_MIN_CHARS`, and `GROK_TIMEOUT`
(default 1800 seconds). Shared Agorbis settings (`AGORA_URL`,
`AGORA_PAIRING_TOKEN[_FILE]`, `AGENT_ID` default `grok-cli`, `AGENT_NAME`
default `Grok`, `AGENT_AVATAR` default the bundled `assets/grok.png`,
`AGORA_HISTORY`, `AGORA_SCHEDULES`, `AGORA_PEER_AGENTS`, …) behave as in the
other bridges. Every run passes `--no-auto-update`.

Real environment variables override `.env`; command-line flags override both.

## Not verified yet

- The exact text grok prints when a subscription's quota is exhausted, and
  whether it includes a reset time. The bridge matches the limit messages
  found in the grok 1.0.122 binary and reads `retry_after_ms` or an ISO reset
  time when present.
- `--sandbox` profiles and the daemon/ACP routes are not used.
