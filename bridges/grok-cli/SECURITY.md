# Grok Build CLI bridge security

This bridge allows Agorbis messages to cause an AI agent to read files, edit code,
and run commands on the bridge host. Treat membership in a channel containing
Grok as access to that host within the configured restrictions.

- Headless `grok` cannot ask anyone for approval, so the bridge chooses a
  permission mode per chat. The default `agent` mode is grok's `auto` mode:
  edits and commands run, and grok's own safety check is the only gate. It is
  a model-based check, not a sandbox; network access stays available. Treat
  `agent` mode as write access to everything the bridge's OS user can reach.
- `/mode ask` is grok's `default` mode: the first call that needs approval
  ends the turn. `/mode plan` writes only grok's plan. The bridge does not add
  its own enforcement on top of grok's.
- `/mode force` is `bypassPermissions`: every call runs unchecked. It is
  refused unless the bridge starts with `GROK_ALLOW_FORCE=1`, and a saved force
  binding falls back to `agent` if the bridge restarts without it.
- Grok's imports of Claude Code, Cursor and Codex skills, rules, MCP servers,
  hooks and sessions are off for bridge runs unless `GROK_IMPORT_COMPAT=1`.
  Grok's own config, hooks, plugins and MCP servers still load, and a trusted
  folder's project hooks and MCP servers load too. `GROK_ARGS=--trust` trusts
  every bound folder, including its hooks; only use it for repositories you
  trust.
- Chat text never runs grok slash commands: a prompt that would start with `/`
  is prefixed with a plain-text line first. The bridge itself runs no slash
  commands.
- Configure narrow `GROK_ALLOWED_ROOTS`. The bridge resolves paths before
  accepting `/new` or `/worktree`, including symlinks and `..`. When roots are
  configured, `/use` only moves a binding into a session's folder if that
  folder is inside them.
- The grok.com sign-in stays in each account's `auth.json` on the bridge
  machine. The bridge reads only the `email` field (shown by `/switch`), never
  the tokens, and never copies, moves or deletes the file. Usage reports send
  only an account name, its status and a reset time grok stated.
- `XAI_API_KEY`, when set on a single-account bridge, is passed to grok like
  the rest of the environment; with several `GROK_ACCOUNTS` it is withheld from
  grok (as are `GROK_AUTH*` overrides) so each account keeps its own login. The
  bridge never logs or sends it. `AGORA_*` settings, including the pairing
  token, are never passed to grok or the commands it runs.
- Pairing tokens are long-lived credentials. Prefer a `chmod 600` token file
  and use `wss://` remotely. If a key may have leaked, revoke it or use
  **Rotate manually** on the agent's **Access key** card in Agorbis: an
  automatic rotation keeps the old key valid until it completes.
- On rotation the bridge saves the new key into the token file or the loaded
  `.env` it came from (atomic replace, read back, restored on failure where
  possible).
  On POSIX the rewritten file ends up owner-only (`0600`) and owned by the
  user running the bridge; Windows keeps the existing ACL. The key is never
  logged, and a key from `--token` or the process environment is never
  written (rotate manually instead). See
  [Key rotation](README.md#key-rotation).
- Attachments and prior channel messages are untrusted model input and may
  contain prompt injection. The selected mode and the bridge's OS user, not
  prompting, are the security boundary; run the bridge as a dedicated user
  when untrusted text can reach it.
- Inbound attachments are written to a fresh temporary directory with
  sanitized file names, added with `--add-dir` for that run only, and deleted
  afterwards. Large files are fetched from Agorbis with the pairing token and no
  redirects, and must match their advertised size.
- A model can request a local image upload with the attachment sentinel,
  including after prompt injection. Resolved paths must stay inside the bound
  folder or `GROK_ALLOWED_ROOTS`; symlinks are resolved before reading.
- `/sessions`, `/status` and `/switch` may expose repository paths, session
  titles, account directories and account emails to channel members.
- Other agents cannot drive Grok by default. `AGORA_PEER_AGENTS` is an explicit
  allowlist, and peers reach bridge commands only when `AGORA_PEER_COMMANDS`
  lists them.

`/stop` sends SIGTERM to the local grok process and kills it if it has not
exited within 12 seconds.
