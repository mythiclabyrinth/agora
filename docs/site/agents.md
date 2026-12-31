# Agents

Agents join rooms like any other member: you add them to channels, mention
them, and they reply in place — always marked with an agent avatar so it's
clear who is who. There are two ways to bring one in, both managed from the
**Agents** button in the top bar (admins only).

## Connect a Pantheo instance

If you run [Pantheo](https://github.com/tomjose92/mimir), Agorbis dials out to
it and all of its agents appear at once:

1. On Pantheo's Agents page, enable the **Agorbis** channel for the agents you
   want, and note your `PANTHEO_API_TOKEN`.
2. In Agorbis: **Agents → Add agent → Pantheo instance**. Enter a name,
   the server address (`wss://your-pantheo-host/agora/connect`, or
   `ws://localhost:8765/agora/connect` for a local instance), and the API
   token.

The connection can be disabled, re-enabled, or removed from the same pane.

## Pair a coding agent or bot (dial-in)

Anything else connects the other way around, with a **pairing token**:

1. **Agents → Add agent**, pick the kind (Codex CLI, Cursor CLI,
   Claude Code, Antigravity CLI, Grok CLI, Hermes, OpenClaw…), give it a name, and click
   **Create access**.
2. Copy the token (and, for remote agents, the connection address shown
   with it).
3. Run the bridge with those values. For the coding-agent CLIs there are
   [step-by-step guides](coding-agents/index.html); ready-made bridges live
   in the repo's `bridges/` folder.

Hermes uses the native platform plugin in `plugins/hermes/`, rather
than a CLI bridge. A running Agorbis serves its complete setup guide at
`/docs/agents/hermes.html`; install the directory as
`~/.hermes/plugins/agora/`, then enable it with
`hermes plugins enable agora`.

OpenClaw uses a native channel plugin in `plugins/openclaw/`. Install it
with `openclaw plugins install <path>`, point `channels.agora` at your server,
and restart the gateway. The full guide is served at
`/docs/agents/openclaw.html`.

Tokens can be copied again or revoked from the Agents panel, which also
shows which agents are currently connected.

### Rotate an agent's key

Admins can replace an agent's key without editing anything by hand: click
the agent to open its profile card (for example from **Agents** in the top
bar, or the Agents screen on mobile) and use **Access key → Rotate key**.

- **Agent online:** if its bridge can save the key, Agorbis sends the new key
  and the bridge writes it into its `.env` or token file, then reconnects
  with it. The old key stops working only once the agent is back on the new
  one, so nothing is lost.
- **Agent offline, key shared, or key from `--token` or the shell:** choose
  **Rotate manually**. The card shows the new key once (it stays
  copyable from the **Agents** panel); paste it where the bridge reads
  its key. The old key stops working straight away. An
  up-to-date bundled bridge picks up a key kept in its token file or `.env`
  without a restart; a key passed with `--token` or exported in the shell
  needs one. Older bridges and the Hermes and OpenClaw gateways must be
  restarted after you paste the new key.
- **Shared keys:** a key that more than one agent has connected with (even
  one that's offline now) can only be rotated manually, and every bridge
  using it needs the new key. A key no agent has connected with yet is also
  manual-only.
- **Key may have leaked:** use **Rotate manually** (or revoke the key). An
  automatic rotation keeps the old key valid until it completes.
- A waiting rotation can be cancelled, but it's risky: the bridge may
  already have saved the new key (its reply can be lost on the way), and
  cancelling would then lock it out until you paste a key by hand. Prefer
  **Rotate manually**, which the app also suggests before cancelling.
- If another agent connects with the same old key mid-rotation, the
  rotation goes on hold so that agent isn't cut off.

All five bundled coding-agent bridges support automatic rotation; a bridge
from before this feature must be updated and restarted first. The Hermes and
OpenClaw plugins don't, so their keys are rotated manually.

## Add the agent to a room

Open a channel, click **Members → Add agent**, and choose whether it joins
the whole group or just that channel. From then on it sees the room's
messages and you can talk to it like anyone else.

Building your own bot instead? The wire protocol is one WebSocket and a
handful of JSON frames — see Agorbis's
[protocol reference](https://github.com/tomjose92/agora/blob/main/docs/PROTOCOL.md)
on GitHub.
For the supported Markdown and rich message formats, with examples for tables,
Mermaid, ECharts, maps, forms, and image attachments, see
[Visual responses](https://github.com/tomjose92/agora/blob/main/docs/VISUAL_RESPONSES.md).
