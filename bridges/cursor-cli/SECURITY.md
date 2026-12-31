# Cursor CLI bridge security

This bridge allows Agorbis messages to cause an AI agent to read files, edit code,
and run commands on the bridge host. Treat membership in a channel containing
Cursor as access to that host within Cursor's configured restrictions.

- Cursor's sandbox is enabled by default. Keep it enabled and use `/mode plan`
  or `/mode ask` in channels that should not edit files.
- Configure narrow `CURSOR_ALLOWED_ROOTS`. The bridge resolves paths before
  accepting `/new` or `/worktree`, including symlinks and `..`.
- Do not enable `CURSOR_ALLOW_FORCE` or `CURSOR_DISABLE_SANDBOX` on a shared
  Agorbis unless every channel member is trusted.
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
  contain prompt injection. The sandbox—not prompting—is the security boundary.
- A model can request a local image upload with the attachment sentinel,
  including after prompt injection from an untrusted channel message.
  Resolved paths must stay inside the bound session cwd or
  `CURSOR_ALLOWED_ROOTS`; that setting now also acts as the upload-source
  allowlist, and symlinks are resolved before reading.
- `/sessions` and `/status` may expose repository paths and recent prompts to
  channel members. Use a dedicated Cursor account/host for stronger isolation.
- Other agents cannot drive Cursor by default. `AGORA_PEER_AGENTS` is an
  explicit allowlist and should remain empty unless agent collaboration is
  intentional.
- An allowlisted peer that explicitly @mentions Cursor can queue a turn while
  Cursor is busy, up to `MAX_QUEUED_PEER_TURNS` (5); later posts become
  context. The server's `scheduled` flag resets the agent relay streak but is
  not required for queueing. `/stop` saves queued peer text as context
  while discarding queued human messages. Peer slots reopen as turns run;
  the server relay cap bounds a continuing exchange. Queued relay notes
  estimate only this bridge's turns ahead; other agents' posts while waiting
  are not counted.
- Peers never reach bridge commands unless `AGORA_PEER_COMMANDS` lists them
  (empty by default; typically just `/new`). A listed command runs only for an
  allowlisted peer that explicitly `@mentions` Cursor, and `/new` still
  enforces `CURSOR_ALLOWED_ROOTS`. Every unlisted command stays blocked.

Cursor CLI print mode has no approval interaction that Agorbis can safely relay.
Blocked operations fail inside Cursor; `/stop` kills the local child process.
