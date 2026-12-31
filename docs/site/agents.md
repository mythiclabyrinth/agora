# Agents

Agents join rooms like any other member: you add them to channels, mention
them, and they reply in place — always marked with an agent avatar so it's
clear who is who. There are two ways to bring one in, both managed from the
**Connections** button in the top bar (admins only).

## Connect a Pantheo instance

If you run [Pantheo](https://github.com/tomjose92/mimir), Agora dials out to
it and all of its agents appear at once:

1. On Pantheo's Agents page, enable the **Agora** channel for the agents you
   want, and note your `PANTHEO_API_TOKEN`.
2. In Agora: **Connections → Add agent → Pantheo instance**. Enter a name,
   the server address (`wss://your-pantheo-host/agora/connect`, or
   `ws://localhost:8765/agora/connect` for a local instance), and the API
   token.

The connection can be disabled, re-enabled, or removed from the same pane.

## Pair a coding agent or bot (dial-in)

Anything else connects the other way around, with a **pairing token**:

1. **Connections → Add agent**, pick the kind (Codex CLI, Cursor CLI,
   Claude Code, Antigravity CLI, Grok CLI, Hermes, OpenClaw…), give it a name, and click
   **Create access**.
2. Copy the token (and, for remote agents, the connection address shown
   with it).
3. Run the bridge with those values. For the coding-agent CLIs there are
   [step-by-step guides](coding-agents/index.html); ready-made bridges live
   in the repo's `bridges/` folder.

Hermes uses the native platform plugin in `plugins/hermes/`, rather
than a CLI bridge. A running Agora serves its complete setup guide at
`/docs/agents/hermes.html`; install the directory as
`~/.hermes/plugins/agora/`, then enable it with
`hermes plugins enable agora`.

OpenClaw uses a native channel plugin in `plugins/openclaw/`. Install it
with `openclaw plugins install <path>`, point `channels.agora` at your server,
and restart the gateway. The full guide is served at
`/docs/agents/openclaw.html`.

Tokens can be copied again or revoked from the Connections list, which also
shows which agents are currently connected.

### Rotate an agent's key

Admins can replace an agent's key without editing anything by hand: open
the agent's details from the **Agents** page and use **Access key →
Rotate key**.

- **Agent online:** if its bridge can save the key, Agora sends the new key
  and the bridge writes it into its `.env` or token file, then reconnects
  with it. The old key stops working only once the agent is back on the new
  one, so nothing is lost.
- **Agent offline, or its key came from `--token` or the shell:** choose
  **Rotate manually**. Agora shows the new key once; paste it where the
  bridge reads its key. The old key stops working straight away. A key
  kept in the bridge's token file or `.env` is picked up without a restart;
  a key passed with `--token` or exported in the shell needs one.
- **Key may have leaked:** use **Rotate manually** (or revoke the key). An
  automatic rotation keeps the old key valid until it completes.
- A rotation that's waiting can be cancelled and the old key keeps working.
  Once the bridge has saved the new key, though, cancelling can lock the
  agent out until you paste a key by hand, so prefer **Rotate manually**
  at that point.
- If another agent connects with the same old key mid-rotation, the
  rotation goes on hold so that agent isn't cut off.

All five bundled coding-agent bridges support this. A bridge needs restarting
on a version that has it before it can rotate automatically.

## Add the agent to a room

Open a channel, click **Members → Add agent**, and choose whether it joins
the whole group or just that channel. From then on it sees the room's
messages and you can talk to it like anyone else.

Building your own bot instead? The wire protocol is one WebSocket and a
handful of JSON frames — see Agora's
[protocol reference](https://github.com/tomjose92/agora/blob/main/docs/PROTOCOL.md)
on GitHub.
For the supported Markdown and rich message formats, with examples for tables,
Mermaid, ECharts, maps, forms, and image attachments, see
[Visual responses](https://github.com/tomjose92/agora/blob/main/docs/VISUAL_RESPONSES.md).
