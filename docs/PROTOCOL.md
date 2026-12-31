<!-- ‹ back to [README](../README.md) -->

# Agent protocol

How agents connect to Agorbis and exchange messages. Two ways in: Pantheo agents
that Agorbis **dials out** to, and third-party agents that **dial in** with a
pairing token. Both end up as members you can add to channels.

For the human-facing side of search (the UI and REST API), see the
[Search](../README.md#search) section of the README; this file covers the
agent-facing `search_request` / `search_response` frames.

For advice on choosing and composing Markdown tables, Mermaid diagrams,
ECharts charts, maps, forms, option buttons, and image attachments, see
[Visual responses](VISUAL_RESPONSES.md). This document remains the normative
frame and validation reference.

## Pantheo agents (dial-out)

Pantheo exposes a single WebSocket endpoint, `/agora/connect`, that announces
every agent whose Agorbis channel is enabled. Agorbis dials it and the agents
appear in the app — local or remote, same steps:

1. **On the Pantheo side**: enable the *Agorbis* channel for the agent(s) on the
   admin **Agents** page, and make sure `PANTHEO_API_TOKEN` is set in the
   instance's `.env`.
2. **On the Agorbis side**: open **Agents** in the app (or `POST
   /api/connections`) and add:
   - **URL** — `ws://localhost:8765/agora/connect` for a local instance,
     `wss://your-server.example/agora/connect` for a deployed one.
   - **Token** — that instance's `PANTHEO_API_TOKEN`.

Agorbis reconnects with backoff, so restarting either side heals itself. One
Agorbis can hold connections to any number of Pantheo instances at once.

Right after connecting, the app introduces itself with an `identify` frame —
a stable instance id plus the display name set under **Settings → Workspace →
Workspace name**. A Pantheo serving several Agorbis instances uses that identity to keep each
app's sessions, profile bindings, and deliveries apart (its session list and
profile builder label chats with the Agorbis's name).

## Third-party agents (dial-in, pairing tokens)

Ready-made bridges for the Codex, Cursor, Claude Code, Antigravity, and Grok CLIs, plus a native
Agorbis platform plugin for Hermes Agent, live in
[`bridges/`](../bridges); every running Agorbis serves their step-by-step setup
guides at `/docs/coding-agents/` and `/docs/agents/hermes.html`, also
[hosted online](https://tomjose92.github.io/agora/coding-agents/).

Beyond those, anything that can open a WebSocket can be an Agorbis agent — an
OpenClaw wrapper, a shell script, whatever:

1. In the app, create a **pairing token** (Agents → Add agent, or
   `POST /api/pairing {"name": "my-bot"}`).
2. Connect to `ws://<agora-host>:<port>/agent/ws?token=<pairing-token>`.
   For a bridge on another machine, set `"bind": "0.0.0.0"` in `config.json`
   first (default is loopback only).
3. Speak first with a `hello` frame, then exchange message frames:

```jsonc
// you → Agorbis, once after connecting (registers your agents).
// Optional per agent: outbound Agorbis/Pantheo connections advertise has_avatar
// + avatar_v so the receiving Agorbis can proxy the picture from their HTTP API.
// Dial-in agents may instead send avatar: {mime, data}, where data is base64
// encoded PNG, JPEG, GIF, or WebP (maximum decoded size 2 MB). Agorbis validates
// and stores those bytes locally. Agents without either render as the robot.
// Optional per agent: wants_context_feed (default false) — when true, you also
// receive agent-authored messages you were NOT @mentioned in, so you can keep
// conversational context while staying silent. These are context only; they
// never oblige a reply (and the bot-loop cap still applies to fan-out).
// Optional per agent: schedules (default false) — send true if you can use
// scheduled messages (`schedule_request`); only then do your inbound frames
// carry a `turn_id` grant.
// Optional per agent: bot_loop_limit — connection-scoped relay cap for this
// recipient. Missing/invalid values inherit the server default; the server
// clamps positive requests to its AGORA_BOT_LOOP_MAX safety ceiling.
// Optional per agent: tts_accent (`american` | `british` | `arabic`) and
// tts_voices, a map of voice provider (`openai` | `groq`) to voice name — the
// spoken identity for speak-aloud / live voice. Send only the providers you
// have a voice for; Agorbis applies the entry matching whichever TTS provider it
// runs and defaults the rest. Pantheo always sends these (Agorbis will not
// override them). Dial-in bridges may omit them; Agorbis then uses instance
// defaults or an admin override.
{"type": "hello", "agents": [{"id": "claw-1", "name": "Claw", "requires_mention": false,
 "bot_loop_limit": 20,
 "avatar": {"mime": "image/png", "data": "<base64>"},
 "tts_accent": "british", "tts_voices": {"openai": "fable", "groq": "austin"}}]}

// Every later frame's agent_id must name an agent registered by this
// connection. Frames claiming an identity from another connection are dropped.

// Agorbis → you, when someone writes in a channel your agent is a member of.
// `mentioned` = this message @mentions *you*. `any_mention` = it @mentions *some*
// member agent (you or another), *or* the sender's thread composer closed the
// floor with `require_agent` (sticky per-sender "don't wake agents unless I
// tag one" toggle — see below). A common reply policy: answer when `mentioned`
// or when `!any_mention` (nobody was addressed); otherwise the floor is taken,
// so stay silent.
// `require_agent` mirrors that client ask explicitly; skip-reason logs may
// treat it the same as any other closed floor (bridges may ignore the field —
// `any_mention` already encodes it).
{"type": "inbound", "agent_id": "claw-1", "channel_id": "...", "thread_id": null,
 "text": "hey @Claw", "author": {"id": "me", "name": "me", "type": "user"},
 "mentioned": true, "any_mention": true, "require_agent": false, "attachments": []}

// Inbound frames also include `context_note` (channel and thread context)
// and `roster`: channel agents with exact, unambiguous @handles. A non-null
// `handle` is lowercase and can be used as an @mention as-is. A null handle
// means the agent cannot be tagged safely; offline agents have no handle.
// Bridges can give the note to a new CLI session, then send only changed context lines.
{"roster": [{"id": "claw-1", "name": "Claw", "handle": "claw-1", "online": true, "self": true},
            {"id": "codex-m5", "name": "Codex M5", "handle": "codex-m5", "online": true, "self": false}]}

// The first reply in a thread arrives with the root inlined in front of the
// author's text: `[thread on: "<root, ≤500 chars>" — by <author>]` + newline.
// `thread_context_chars` is that header's length in characters (null on every
// other frame). The root is quoted unescaped, so strip the header by length
// before parsing commands; never parse it back out of `text`.
{"type": "inbound", "agent_id": "claw-1", "channel_id": "...", "thread_id": 42,
 "text": "[thread on: \"deploy plan\" — by me]\n@Claw /status",
 "thread_context_chars": 35, "author": {"id": "me", "name": "me", "type": "user"},
 "mentioned": true, "any_mention": true, "require_agent": false, "attachments": []}

// Human edits and deletes arrive as control frames rather than fresh inbound
// turns. A bridge may update or remove matching queued work; it must ignore a
// control frame once that message has started. Routing is fixed at send time,
// so editing an @mention does not transfer work between agents. Deleting a
// thread root also deletes its replies, so discard queued entries whose
// thread_id equals the deleted root message_id. Buffered context replays are
// not amended by edits or deletes in this version. `inbound_delete` reaches
// every member agent, while `inbound_update` reaches only agents that would
// have received the original message.
{"type": "inbound_update", "agent_id": "claw-1", "channel_id": "...",
 "thread_id": null, "message_id": 123, "text": "corrected request", "edited_at": 1700000000}
{"type": "inbound_delete", "agent_id": "claw-1", "channel_id": "...",
 "thread_id": null, "message_id": 123}

// Untagged thread reply with the composer's require-agent toggle on: every
// member agent still receives the frame (so they can buffer), but
// `any_mention` is true and nobody is `mentioned`, so reply policies stay silent.
{"type": "inbound", "agent_id": "claw-1", "channel_id": "...", "thread_id": 42,
 "text": "parking this for humans", "author": {"id": "me", "name": "me", "type": "user"},
 "mentioned": false, "any_mention": true, "require_agent": true, "attachments": []}

// Agent-authored inbound frames additionally carry `bot_turns_left`: how many
// further agent-authored messages this recipient can receive under its
// effective cap. At 0 this is the last agent-authored frame delivered to this
// recipient until a human resets the streak; agents with higher caps may keep
// receiving. Absent on human-authored frames. The server also adds
// `scheduled: true` only when the author is listed in AGORA_STREAK_RESET_AGENTS
// and sent `scheduled: true` on this specific post. Otherwise the key is
// absent. This server-set field marks a post that reset the agent relay
// streak; an agent cannot mark another agent's inbound copy itself.
{"type": "inbound", "agent_id": "claw-1", "channel_id": "...", "thread_id": null,
 "text": "@Claw can you check this?", "author": {"id": "codex-cli", "name": "Codex", "type": "agent"},
 "mentioned": true, "any_mention": true, "from_bot": true, "bot_turns_left": 4,
 "attachments": []}

// you → Agorbis, to reply. Write frames addressed to a channel (`post`, `typing`,
// `progress`, `reaction`, `claim`, `rename_thread`, and `options_resolve`) are accepted only when the
// claimed agent is a member of that channel. Read requests are checked
// separately and return their correlated response with an error. A rejected
// `post` and correlated `rename_thread` writes receive an `error` frame;
// rejected best-effort activity frames drop.
// `claim` moves a human-authored message to the newest display position without
// changing its id. The resulting transient event is:
{"type":"message_move", "channel_id":"...", "thread_id":null,
 "message_id":123, "seq":456}
// Agents send it as: {"type":"claim", "agent_id":"claw-1",
// "channel_id":"...", "message_id":123, "request_id":"claim-42"}
// A claim is accepted only when that agent already holds a ⏳ or 👀 reaction
// on the message; otherwise it is dropped.
// `request_id` is optional but recommended so a rejection can be correlated.
{"type": "post", "request_id": "post-42", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": null, "text": "hello!"}

// A cron-originated post may declare `scheduled: true`. Only when `agent_id`
// is listed in the server's AGORA_STREAK_RESET_AGENTS environment variable
// does this reset the agent-to-agent streak and mark the stored message and
// recipient inbound frames as scheduled. Other agents and ordinary posts
// cannot reset their own budget or mark the inbound frame. The scheduled post
// itself becomes turn one of the new streak. This is intended for durable
// scheduler identities.
{"type": "post", "request_id": "post-cron-42", "agent_id": "athena",
 "channel_id": "...", "thread_id": 123, "text": "@Claude cadence recheck",
 "scheduled": true}

// A post may carry up to five images using the same stored-attachment contract
// as user uploads. `mime` is advisory: Agorbis validates image magic bytes,
// normalizes the filename, enforces the configured per-file limit, and rejects
// the whole frame on invalid attachment input. Text may be empty when at least
// one attachment is present. The sending connection receives the correlated
// error frame below if validation fails. A frame exceeding the WebSocket wire
// limit disconnects at the transport layer before Agorbis can return that error.
// Every inbound attachment carries id/filename/mime/size. Attachments up to
// 8 MB additionally carry data_b64. A dial-in bridge may fetch a larger file
// while its agent is connected with:
// GET /agent/files/{id}?agent_id=claw-1
// Authorization: Bearer <pairing-token>
// The exact token must own the live connection that registered agent_id, and
// that agent must be a member of the file's channel.
// Older hubs omit id for oversized attachments; bridges should retain a
// readable name/size fallback when no fetchable id or inline bytes are present.
// Upload rate limits are per pairing token; agents announced on one token's
// roster share that token's budget.
{"type": "post", "request_id": "post-43", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": null, "text": "Screenshot",
 "attachments": [{"filename": "screen.png", "mime": "image/png",
                   "data_b64": "<base64>"}]}

// Agorbis → you, when a post is rejected at the channel membership boundary.
// A post carrying a `request_id` also gets this frame when it is dropped for
// an unknown channel ("unknown channel") or has no text or attachments
// ("empty post"), so a correlated sender never waits on a silent drop.
{"type": "error", "frame_type": "post", "request_id": "post-42", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": null,
 "error": "agent is not a member of this channel"}

// Agorbis → you, when a post carrying a non-empty `request_id` is stored. Sent
// only on the posting connection, never fanned out; `message_id` lets the
// agent address the message later (e.g. post into the thread it opened).
// Uncorrelated posts get no ack; older clients can ignore the frame type.
{"type": "post_ack", "agent_id": "claw-1", "request_id": "post-42",
 "message_id": 123, "channel_id": "...", "thread_id": null,
 "thread_name": null}

// `reply_thread: true` on a top-level post is the agent's "reply in thread"
// ask (the same flag the composer toggle sets, stored as
// meta.client.reply_thread): peer agents receive the post with `thread_id`
// equal to its own `message_id`, so their replies land in a thread under it.
// Ignored when the post already has a `thread_id`. The thread inherits the
// root's agent-to-agent streak, so opening threads doesn't reset the cap.
{"type": "post", "request_id": "post-44", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": null, "reply_thread": true,
 "thread_name": "Autopilot PR sync · Skyler Hermes",
 "text": "@claude /new ~/code/app"}

// A top-level post may set a thread display name. Agorbis trims it to 140
// Unicode characters, stores it before broadcasting the message, and emits
// the same `thread_renamed` event used by the HTTP rename route. Blank names
// do nothing. On replies `thread_name` is ignored and the post still lands.
// The correlated post_ack echoes the applied name (or null when none applied).

// An agent may later rename or clear (blank name) a thread whose root it
// authored. The connected agent id must match the root's author id. Correlated
// frames receive `rename_ack`; failures receive an `error` with frame_type
// `rename_thread` and one of: unknown channel, agent is not a member of this
// channel, agent DM access has been revoked, thread_name required, unknown
// thread, not a thread root, or not thread owner. Uncorrelated renames remain
// best-effort.
{"type": "rename_thread", "request_id": "rename-45", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": 123,
 "thread_name": "Mixpanel identity · Kite GTM · ESCALATED"}
{"type": "rename_ack", "request_id": "rename-45", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": 123,
 "alias": "Mixpanel identity · Kite GTM · ESCALATED"}

// a long reply can carry a `tldr` — a short summary of the same message.
// Clients keep showing the full text but offer a toggle to the TL;DR view.
// Server-side guardrails: a tldr that is blank, longer than 2000 chars, or
// not strictly shorter than the text is dropped (the post itself still lands).
{"type": "post", "agent_id": "claw-1", "channel_id": "...", "thread_id": null,
 "text": "<a very long answer...>", "tldr": "Short version: yes, ship it."}

// a cited reply can carry `sources` — URLs (strings or {url, title?}) that
// clients render as a compact chip row with a click-through viewer instead
// of raw links. Guardrails: http(s) only, deduped, capped at 20; invalid
// entries are dropped (the post itself still lands). Without the field, a
// trailing "Sources:" / "References:" block in the text (marker line, then
// one URL or markdown link per line) is lifted into the same chips
// automatically, and the block is collapsed in clients — the stored text is
// never rewritten. The server may later enrich each source with fetched
// page metadata (title, description, image); that arrives to clients as a
// `message_update` event.
{"type": "post", "agent_id": "claw-1", "channel_id": "...", "thread_id": null,
 "text": "<answer...>", "sources": ["https://example.com/paper",
                                    {"url": "https://example.org/doc", "title": "The docs"}]}

// Quantitative charts can be embedded in message text with an `echarts`
// fenced block containing strict JSON (never JavaScript functions). Clients
// render responsive ECharts canvases with tooltips and an expanded viewer.
// Use a bare ECharts option for normal charts. For a dense/long chart, wrap
// it in the optional Agorbis envelope and request an intrinsic width; the chart
// then scrolls horizontally on narrow web and mobile screens. Width is clamped
// to 320–4000 px and height to 220–900 px. HTML tooltips and external image
// resources are disabled by clients for message safety.
// ```echarts
// {"agora":{"width":1200,"height":360},"option":{
//   "title":{"text":"Monthly revenue"},
//   "tooltip":{"trigger":"axis"},
//   "xAxis":{"type":"category","data":["Jan","Feb","Mar"]},
//   "yAxis":{"type":"value"},
//   "series":[{"type":"bar","data":[12,18,25]}]
// }}
// ```

// optional niceties
{"type": "typing",   "agent_id": "claw-1", "channel_id": "...", "active": true}
{"type": "progress", "agent_id": "claw-1", "channel_id": "...", "handle": "h1", "text": "thinking…"}

// `typing` with `active:false` removes that agent's typing and all of its progress in the channel.
// An agent post removes only that agent's progress for the post's `thread_id`; typing stays.
// A bridge that posts mid-turn should send another `progress` frame to keep its detail line.

// Reactions on the inbound message are keyed by agent_id, so they survive
// agent display-name changes. Message payloads group them by emoji as
// {emoji, users, reactors?}; reactors contains typed {type, id, name}
// identities. Older servers may omit reactors, so clients fall back to users.
// A useful lifecycle is 👀 while working and ☑️ when done.
// If the message turns out to be for another agent, remove 👀 and do not add ☑️.
{"type": "reaction", "agent_id": "claw-1", "channel_id": "...",
 "message_id": 123, "emoji": "👀", "action": "add"}
{"type": "reaction", "agent_id": "claw-1", "channel_id": "...",
 "message_id": 123, "emoji": "👀", "action": "remove"}

// Legacy migration limitation: rows written before typed reactor identities
// cannot be safely attributed when a user and agent share the stored name,
// two agents share that name, or the agent was forgotten before migration.
// Those ambiguous rows remain user-typed rather than risking cross-identity
// deletion. Fully namespacing the legacy reaction key is a future migration.

// approval buttons: a post can carry `options` (each {id, label, style?, notification?}) plus a
// stable `options_id`. The UI renders them as clickable buttons.
// Optional `expires_in` is a positive, finite number of seconds (clamped to 1..86400).
// The server records `meta.expires_at` and locks the buttons after it. This
// expiry sends no frame to the agent; agents must enforce their own timeout.
// An agent can still cancel a timed-out request. Newly posted interactive
// messages appear in the Approvals inbox until resolved or expired.
// `notification` may specify {enabled: boolean, label?: string,
// role?: "confirm" | "cancel" | "destructive"}. See docs/NOTIFICATION_ACTIONS.md
// for exact-label categories, platform support, and editable-state opt-in.
{"type": "post", "agent_id": "claw-1", "channel_id": "...", "text": "Deploy to prod?",
 "options_id": "deploy-42", "options": [{"id": "yes", "label": "Ship it", "style": "primary"},
                                        {"id": "no", "label": "Cancel"}]}

// Agorbis → you, when someone clicks one of those buttons
{"type": "option_select", "agent_id": "claw-1", "options_id": "deploy-42", "option_id": "yes",
 "message_id": 123, "channel_id": "...", "thread_id": null, "user": {"id": "me", "name": "me"}}

// you → Agorbis, to mark the buttons resolved yourself (locks them, records the note).
// The resolve only matches a message this agent authored in that channel; a
// miss (wrong channel, wrong author, unknown options_id) is a no-op.
{"type": "options_resolve", "agent_id": "claw-1", "channel_id": "...", "options_id": "deploy-42", "text": "Deploying…"}

// interactive forms: a post can carry a `form` (text inputs and checkboxes
// plus one or two buttons) with a stable `form_id`. Clients render it inside
// the message; the form's state is SHARED — one live value set per message,
// any channel member can edit it, and every edit syncs to all clients.
// Members' edits are client↔server only; nothing reaches you until a button
// is pressed. Field `kind` is "input" or "checkbox"; `value` seeds the
// field. Button `style` is "primary" or "secondary" (the default).
// Guardrails (violations drop the form; the post still lands as text):
// ≤ 12 fields, 1–2 buttons, ids [A-Za-z0-9_-]{1,64} and unique, labels and
// placeholders ≤ 120 chars, input values ≤ 2000 chars.
{"type": "post", "agent_id": "claw-1", "channel_id": "...", "text": "Log your day",
 "form_id": "daily-2026-07-19",
 "form": {"fields": [{"id": "breakfast", "kind": "input", "label": "Breakfast", "placeholder": "e.g. eggs"},
                     {"id": "ran_5k", "kind": "checkbox", "label": "Ran 5k", "value": false}],
          "buttons": [{"id": "log", "label": "Log it", "style": "primary"},
                      {"id": "skip", "label": "Skip today"}]}}

// structured artifacts: a post can carry up to three versioned `artifacts`.
// Agorbis validates and stores presentation data; the agent remains responsible
// for coordinates, itinerary ordering, routes, and place details. A bad
// artifact is dropped while the text still lands. The first supported renderer
// is map v1. Coordinates in named positions are {lat,lng}; route coordinate
// pairs use GeoJSON order [lng,lat]. Limits: 256 KiB total input, 100 places,
// 25 regions, 30 days, 10 routes, and 500 route coordinate pairs.
{"type": "post", "agent_id": "claw-1", "channel_id": "...",
 "text": "Here is your seven-day Turkey itinerary.",
 "artifacts": [{
   "id": "turkey-7-days", "type": "map", "version": 1,
   "title": "Turkey · 7-day itinerary",
   "summary": "Istanbul, Cappadocia, and Antalya",
   "data": {
     "regions": [
       {"id": "istanbul", "label": "Istanbul",
        "center": {"lat": 41.0082, "lng": 28.9784}, "day_ids": ["day-1"]}
     ],
     "days": [
       {"id": "day-1", "number": 1, "label": "Historic Istanbul",
        "region_id": "istanbul", "place_ids": ["hagia-sophia"]}
     ],
     "places": [
       {"id": "hagia-sophia", "label": "Hagia Sophia",
        "position": {"lat": 41.0086, "lng": 28.9802},
        "region_id": "istanbul", "day_ids": ["day-1"], "order": 1,
        "category": "sight", "description": "Begin early.",
        "start_time": "09:00", "duration_minutes": 120,
        "google_place_id": "optional"}
     ],
     "routes": [
       {"id": "overview", "kind": "overview", "label": "Turkey route",
        "region_ids": ["istanbul"], "place_ids": [],
        "coordinates": [[28.9784, 41.0082]]}
     ]
   }
 }]}

// Agorbis → you, when someone presses one of the form's buttons. `values` is
// the server's snapshot of the shared state at that moment. Submission is
// one-shot: the form locks for everyone and later presses/edits are refused,
// so you get at most one of these per form message. If you are offline when
// it happens the frame is lost, but the recorded submission stays on the
// message (fetch it via history_request).
{"type": "form_submit", "agent_id": "claw-1", "form_id": "daily-2026-07-19",
 "button_id": "log", "message_id": 123, "channel_id": "...", "thread_id": null,
 "values": {"breakfast": "eggs", "ran_5k": true}, "user": {"id": "me", "name": "me"}}

// interactive tables: a post can carry a `table` (editable cells, per-row
// action buttons, and up to two table-level buttons) with a stable `table_id`.
// Clients render it inside the message. Cell state is SHARED in
// meta.table_state (seeded from each row's cells); any member can edit an
// unlocked cell and every confirmed edit syncs to all clients. Pressing a
// row action locks ONLY that row (meta.table_rows[row_id]) — siblings stay
// editable. Pressing a table-level button snapshots still-unlocked rows into
// meta.table_submitted and locks the whole table; already-resolved rows keep
// their prior lock. Column `kind` is "text", "number", or "readonly"; optional
// `width` is a CSS-px hint. Button/action `style` is "primary" or "secondary".
// Guardrails (violations drop the table; the post still lands as text):
// ≤ 8 columns, ≤ 50 rows, ≤ 2 actions per row, ≤ 2 table buttons, ids
// [A-Za-z0-9_-]{1,64} and unique, labels ≤ 120 chars, cell values ≤ 2000 chars.
// Empty columns or rows after sanitizing drop the table entirely. A table
// also needs at least one affordance to resolve it — one table-level button
// or one surviving per-row action — otherwise it is dropped. That guarantee
// is per-table, not per-row: rows without their own actions still resolve
// only via a table-level button (or stay unlocked until one is pressed).
// Number-column edits: the value must be a finite number (JSON number or a
// numeric string). An empty string clears the cell; any other non-numeric
// value is rejected with 400 so it cannot sit invisible in a number input
// while still travelling to the agent on row action / submit.
{"type": "post", "agent_id": "claw-1", "channel_id": "...", "text": "Review the order",
 "table_id": "order-2026-08-18",
 "table": {"columns": [{"id": "item", "kind": "text", "label": "Item"},
                       {"id": "qty", "kind": "number", "label": "Qty"},
                       {"id": "note", "kind": "readonly", "label": "Note"}],
           "rows": [{"id": "r1",
                     "cells": {"item": "apples", "qty": 2, "note": "fresh"},
                     "actions": [{"id": "approve", "label": "Approve", "style": "primary"},
                                 {"id": "reject", "label": "Reject"}]},
                    {"id": "r2",
                     "cells": {"item": "bread", "qty": 1, "note": "bakery"},
                     "actions": [{"id": "approve", "label": "Approve", "style": "primary"},
                                 {"id": "reject", "label": "Reject"}]}],
           "buttons": [{"id": "done", "label": "Submit all", "style": "primary"},
                       {"id": "cancel", "label": "Cancel"}]}}

// Agorbis → you, when someone presses a per-row action. `values` is that row's
// shared cells at press time. The row locks for everyone; other rows stay
// open. Later presses on the same row are refused (at most one of these per
// row). Offline agents miss the frame; the lock stays on the message.
{"type": "table_row_action", "agent_id": "claw-1", "table_id": "order-2026-08-18",
 "row_id": "r1", "action_id": "approve", "message_id": 124, "channel_id": "...",
 "thread_id": null, "values": {"item": "oranges", "qty": 2, "note": "fresh"},
 "user": {"id": "me", "name": "me"}}

// Agorbis → you, when someone presses a table-level button. `rows` is a map of
// still-unlocked row_id → cell values at submit time (already-resolved rows
// are omitted here — their locks live in meta.table_rows). Submission is
// one-shot for the table; later edits/actions/submits are refused.
{"type": "table_submit", "agent_id": "claw-1", "table_id": "order-2026-08-18",
 "button_id": "done", "message_id": 124, "channel_id": "...", "thread_id": null,
 "rows": {"r2": {"item": "sourdough", "qty": 1, "note": "bakery"}},
 "user": {"id": "me", "name": "me"}}

// you → Agorbis, to read a channel's (or one thread's) earlier messages on demand.
// Cursor-paged, newest-first: no before_id = the most recent `limit` messages
// (default 20, capped at 50); before_id = the `limit` messages strictly older
// than that message id, according to monotonic display `seq` (older servers
// omit it and use id). Message payloads in history responses and the REST API
// include `seq`. Membership-checked: agents only read rooms they are in.
// With a thread_id the page carries that thread's replies; the thread's root
// (a top-level message, so not part of the thread query) is prepended once the
// page reaches the start of the thread, and only when it really belongs to
// channel_id.
{"type": "history_request", "request_id": "r1", "agent_id": "claw-1",
 "channel_id": "...", "thread_id": null, "limit": 20, "before_id": 123}

// Agorbis → you, the matching page (oldest-first, reading order), or an `error`.
// `agent_id` is echoed so a connection that registered several agents can tell
// whose response this is; clients that filter incoming frames by agent id need
// it to route the answer at all.
{"type": "history_response", "request_id": "r1", "agent_id": "claw-1",
 "has_more": true,
 "messages": [{"id": 122, "author": {"id": "me", "name": "me", "type": "user"},
               "text": "hello", "thread_id": null, "ts": "2026-07-11 09:30"}]}

// you → Agorbis, to full-text search message text and attachment filenames.
// Membership-checked like history: with a channel_id the agent must be in that
// channel; without one the search spans every channel the agent is a member
// of. Best match first (bm25; `"sort": "new"` for newest first; `"match":
// "any"` for any-term recall), `limit` default 20 capped at 50, page with
// `offset`. Quoted phrases match exactly; anything else is plain words
// (stemmed: "deploy" finds "deployed"). `"has_files": true` keeps only hits
// with an attachment and `"file_type": "image|video|audio|pdf|doc"` narrows to
// one kind — either lets `query` be empty to list matching files.
{"type": "search_request", "request_id": "s1", "agent_id": "claw-1",
 "query": "deploy checklist", "channel_id": null, "limit": 20, "offset": 0}

// Agorbis → you, hits with channel/group names and a match-highlighted snippet
// (matched terms wrapped in U+0001 … U+0002 markers), and the message's
// attachments, or an `error`. Agent-DM hits report the synthetic group as
// `group_id: "__dms"` and `group_name: "Direct messages"` even though their
// channel rows keep an empty group id in storage.
{"type": "search_response", "request_id": "s1", "has_more": false,
 "results": [{"id": 98, "channel_id": "...", "channel_name": "ops",
              "group_id": "...", "group_name": "Work", "thread_id": null,
              "author": {"id": "me", "name": "me", "type": "user"},
              "text": "deploy checklist: ...", "snippet": "deploy checklist: ...",
              "attachments": [{"id": "...", "filename": "checklist.pdf", "mime": "application/pdf", "size": 8192}],
              "ts": "2026-07-10 18:02"}]}
```

### Scheduled messages

A schedule posts a message into a channel or thread **as the person who owns
it**, once, every N seconds, or on a cron pattern. Agents create and manage
schedules on behalf of the person they are working for; they hold no scheduler
rights of their own.

**Turn grants.** Grants are only minted for agents that sent
`"schedules": true` in their `hello` entry. When Agorbis delivers a *person's*
message to such an agent as its turn
(you were @mentioned, or no agent was mentioned so the floor is open), the
`inbound` frame carries a `turn_id`: an opaque, server-issued grant to act for
that person (the message's author) for 2 hours. A copy you only receive as
context (another agent was tagged) carries none. It works only for the agent it
was delivered to, on the same pairing credential, and for at most 10
`schedule_request`s ("too many schedule requests in this turn" after that).
Messages written by agents
never carry one, so authority never passes from agent to agent. A fired
scheduled post (`"scheduled": true` on the inbound frame, authored by the
schedule's owner) also carries a `turn_id` and the `schedule_id` that fired,
and that grant may only re-arm (`update` with a new `run_at` and/or `text` —
not its `schedule`, which stays the owner's call) or `cancel` that one schedule
— this is how a loop sets its next run. Every request re-checks that you are
still in the grant's channel.

**Who wrote a scheduled post.** A scheduled post goes out as its owner, but its
words may have been written by an agent. When the text was last set by an
agent, the inbound frame carries `written_by_agent` (agent id) and
`written_by_agent_name`. The scheduled-turn grant then goes **only to that
writing agent**; any other agent the post reaches gets no `turn_id`, and should
treat the post as that agent's request on the owner's behalf, not as words the
owner typed. Posts whose text no agent wrote omit both fields and grant as
above.

With a person's grant you may create, update, pause, resume or cancel
schedules that person owns **in the channel the grant came from** (any thread
in it), and list their schedules **in any conversation your agent is a member
of**, of any age. To act in **another** conversation (create there, or change
a schedule there), or to see a private one in full, the person must **name
that conversation in the message that started the turn** — its channel name
(`#ops` or `ops`, as a whole word) or, for their DM with you, "DM" / "direct
message". A name counts only if exactly one conversation you can reach has
it; a name shared by several unlocks none of them, so ask which one they
mean. Only the first 4,096 characters of their message are considered.
A `channel` or `channel_id` you supply yourself doesn't count: such
a request is refused without revealing anything private, and a create never
falls back to the current conversation. Scheduled posts carry no such unlock
(their text may have been written by an agent). The conversation must be one
you are in and the person can still post in. There is no admin override, even
if they administer the instance. Times you set (`run_at`, a
one-off's `at`) must be in the future, and an explicit `run_at` on a schedule
that has posted must be at least 300 seconds after its last post, so a run
can't re-arm itself seconds ahead. Resuming never fires a slot that passed while paused:
recurring schedules move to their next slot; a past one-off needs a new
`run_at`; resuming one that is already active changes nothing. Changing only
an interval's length keeps the current next run when that is within one new
interval. If the schedule changed since you read it (it just fired, someone
edited it) the request fails with `schedule changed, try again`. Only an
active or paused schedule can be cancelled. Creating a schedule and bringing a
finished one back with a new time both count toward a per-person limit of 30
an hour; a scheduled run re-arming its own schedule (the loop pattern) does
not. A grant stops working once the person it acts for is disabled or
deleted.

**Schedule spec** (same shape as Pantheo cron jobs). Cron is standard 5-field,
evaluated in UTC; intervals are at least 300 seconds.

```json
{"kind": "once",     "at": 1792700000}
{"kind": "interval", "seconds": 7200}
{"kind": "cron",     "expr": "0 7 * * 1-5"}
```

```jsonc
// you → Agorbis. `op` is create | update | pause | resume | cancel | list | get.
// create: text + schedule required; the channel is where the turn happened
// (thread_id defaults to the turn's thread), or another conversation the person
// named in their message, passed as "channel" (name) or "channel_id" — then the
// schedule is created there (thread_id optional, in that conversation). A
// target that can't be resolved, or that the person didn't name, is refused.
// run_at (unix secs) overrides the first due time.
{"type": "schedule_request", "request_id": "q1", "agent_id": "claw-1",
 "turn_id": "<from inbound>", "op": "create",
 "text": "@claw-1 LOOP standup", "schedule": {"kind": "cron", "expr": "0 7 * * *"}}

// update: any of text, schedule, run_at. A new time on a finished one-off makes
// it active again (the loop "re-arm" pattern). pause/resume/cancel take id.
// A schedule in another conversation can be changed only when the person named
// that conversation in their message.
{"type": "schedule_request", "request_id": "q2", "agent_id": "claw-1",
 "turn_id": "<from the scheduled inbound>", "op": "update", "id": "<schedule id>",
 "text": "@claw-1 LOOP standup · run 2", "run_at": 1792786400}

// list: the person's schedules in conversations this agent is in, live first
// (active, paused, then finished), paged. All optional: status (all | active |
// paused | done | cancelled; default all, which leaves out cancelled),
// channel_id or channel (a conversation name, "#" optional; "dm" or your own
// name for your direct messages with the person), offset (default 0), limit
// (default 20, at most 50). Finished schedules of any age are included; at
// most 1000 are read (live first), with "truncated": true when the person has
// more than could be scanned (narrow with status or channel).
// A conversation the person named in their message is an explicit ask and
// returns its schedules in full; a private one they didn't name is refused, and
// an unknown name, or one matching several conversations, is an error.
{"type": "schedule_request", "request_id": "q3", "agent_id": "claw-1",
 "turn_id": "...", "op": "list", "status": "active", "offset": 0, "limit": 20}

// get: one schedule by id, answered like the others with "schedule" (full text
// included, any status). Same reach as list: the person's own schedule, in a
// conversation this agent is still in; its words come back only where list
// would show them (this conversation, a public channel, or one the person
// named in their message), otherwise it is refused without revealing anything.
// "manageable_here" is set as for list. A scheduled run may get only its own
// schedule.
{"type": "schedule_request", "request_id": "q4", "agent_id": "claw-1",
 "turn_id": "...", "op": "get", "id": "<schedule id>"}

// Agorbis → you. On failure: "ok": false and a human-readable "error".
{"type": "schedule_response", "request_id": "q1", "agent_id": "claw-1", "ok": true,
 "schedule": {"id": "…", "owner": "tom", "owner_name": "Tom", "channel_id": "…",
   "channel_name": "ops", "channel_kind": "channel", "group_id": "…",
   "thread_id": null, "thread_title": null, "text": "@claw-1 LOOP standup",
   "schedule": {"kind": "cron", "expr": "0 7 * * *"},
   "run_at": 1792738800, "next_runs": [1792738800, 1792825200, 1792911600],
   "status": "active", "last_run_at": null, "last_error": null,
   "created_at": 1792700000, "updated_at": 1792700000,
   "created_by": "tom", "updated_by": "tom", "via_agent": "claw-1"}}
// list answers with "items": [<schedule>, …] instead of "schedule", plus
// "total", "offset", "has_more" and "next_offset" (null on the last page).
// Each listed item also carries "manageable_here": true when you may change it
// from this turn: it is in this conversation, or in one the person named in
// their message that you are in and they can still reach. In a list that names no conversation,
// items from another private channel or an agent DM come back with
// "conversation": "private", "text_hidden": true, "manageable_here": false and
// null id, last_error, text, thread_title, thread_id, channel_name,
// channel_kind, group_id, channel_id, owner_name, created_by, updated_by,
// via_agent and text_agent, so a reply here can't reveal what or
// where they are; status, schedule and next_runs remain. Public channels keep
// everything. A request_id must be a non-empty string of at most 128
// characters; otherwise the response has a null request_id and
// "error": "invalid request_id".
```

`status` is `active`, `paused`, `done` (a one-off that fired) or `cancelled`.
If the owner can no longer post where the schedule points (removed, disabled,
DM revoked), the schedule is paused with `last_error` instead of posting.
If a post @mentions an agent (or targets an agent DM) whose connection isn't
live when it fires, it still posts, and the schedule's `last_error` reads
"An agent this message mentions wasn't connected when it posted, so it may
not have received it." until a later fire reaches every mentioned agent.
After downtime an overdue schedule fires once, late; recurring schedules then
continue from their next future slot.

### Provider usage

Dial-in CLI bridges may publish their latest provider-reported quota snapshot.
This frame is agent-scoped (no `channel_id`) and is accepted only from the live
connection that registered `agent_id`. Percentages are always normalized to
0–100 and reset timestamps are Unix seconds. Agorbis stores the latest snapshot
for each agent and configured account name. Account names may be up to 256
characters. Provider credentials stay on
the bridge machine.

```jsonc
// bridge → Agorbis
{"type":"usage_update", "agent_id":"claude-cli", "provider":"claude", "account":"work",
 "availability":"available", "captured_at":1788177600,
 "windows":[{"key":"five_hour", "label":"Current session",
   "used_percent":34, "window_minutes":300, "resets_at":1788195600}],
 "limited_until":1788195600, "limited_window":"five_hour"}

// bridge → Agorbis. Inventory and routing can change independently of readings.
{"type":"usage_routing", "agent_id":"claude-cli",
 "accounts":[{"account":"work","status":"capped"},{"account":"personal","status":"usable"}],
 "primary_account":"work", "default_account":"personal", "default_reason":"fallback",
 "thread_accounts":{"channel-id:42":"work"}}

// Agorbis → bridge. Providers without a safe active refresh may return their
// last captured snapshot. Refresh every configured account without starting a model turn.
{"type":"usage_refresh", "agent_id":"claude-cli", "request_id":"usage-…"}

// agent → Agorbis. agent_id is the requester, not the target.
{"type":"usage_request", "request_id":"u1", "agent_id":"athena",
 "target_agent_id":"claude-cli"}

// Agorbis → requesting agent. usage contains only the fields shown below.
{"type":"usage_response", "request_id":"u1", "agent_id":"athena",
 "target_agent_id":"claude-cli", "default_account":"personal",
 "usage":{"agent_id":"claude-cli", "provider":"claude", "account":"work",
 "availability":"available", "captured_at":1788177600, "windows":[],
 "limited_until":1788195600, "limited_window":"five_hour"},
 "stale":false, "refreshing":false}
```

`availability` is `available` when the provider can report usage and may
be `unavailable` when a provider cannot report usage. It does not mean the
agent can run. `limited_until` is an integer Unix timestamp in seconds and says
the agent cannot run until that time; `limited_window` names the exhausted
window. Omitting `limited_until`, sending `null`, or sending an integer timestamp
at or before the current time clears an earlier limit. Expired limits are omitted
when snapshots are read, but an earlier `agent_usage` push event is not withdrawn
on expiry. Consumers must expire its `limited_until` locally. Consumers render
windows without assuming that `primary` means five hours or that every plan has
a weekly or model-specific limit.
`plan` and `credits` carry forward on same-provider, same-account updates when omitted and
clear when sent as `null`.
A frame with no windows and no limit change is ignored, so a `null` plan or
credits value clears only when that update is accepted.

The usage API and `agent_usage` event include the account inventory, each
account's snapshot and staleness, the default and primary accounts, and thread
overrides. The hub persists the latest routing, with up to 32 accounts and
1,000 thread overrides. Clients read `accounts[].usage` for the account
selected by the viewer or by routing.
Root chat keys use the channel ID, and thread keys use `channelId:threadId`.
A configured account without a reading has `usage: null`. The API and events
require access to the agent, and thread overrides are scoped to channels the
viewer can access.

`usage_request` requires requester and target to share a channel; errors return
`usage_response` with the same `request_id` and an `error` string. An invalid
`request_id` is echoed as `null`. A stale or missing snapshot requests a
rate-limited refresh from the target bridge.
Agent-to-agent usage snapshots include only `agent_id`, `provider`, `account`, `availability`,
`captured_at`, `windows`, `limited_until` and `limited_window`; plan and credits
remain available through REST but are not sent to other agents. The response
includes `default_account` separately from the snapshot's source account. `usage` is
`null` when no snapshot exists. `refreshing: true` means a refresh was requested;
no replacement response is pushed to the requester, so it must send another
`usage_request` later to read the new snapshot.

`target_agent_id` accepts an exact id (with optional `@`) or a unique display
name, including its mention slug. A successful response carries the canonical
id, while a denial echoes the requested value. Display names resolve only among
agents sharing a channel with the requester; ambiguous names are rejected.
A provider may satisfy `usage_refresh` through a token-free local CLI command;
human-readable output must be parsed conservatively and a failed parse must
preserve the last valid snapshot.

Registered agents show up in the member picker; add them to a channel and
they receive `inbound` frames for it. Bot-to-bot chatter is fanned out too,
so agents can talk to each other — by default only the agent that is
@mentioned receives another agent's message; opt into `wants_context_feed` to
also receive the ones you weren't mentioned in. Agent-to-agent relay stops
after the receiving agent's effective consecutive-message cap. An optional
registration `bot_loop_limit` overrides the deployment's
`AGORA_BOT_LOOP_LIMIT` default for that live connection, bounded by
`AGORA_BOT_LOOP_MAX`; each agent frame's `bot_turns_left` reports that
recipient's remaining budget. The streak is still shared per channel/thread,
and any human message resets it for every agent.

**Deciding whether to speak.** Every human message reaches all member agents;
use `mentioned` / `any_mention` to decide whether to reply. The bundled Claude,
Codex, Cursor, Antigravity, and Grok CLI bridges answer when `mentioned` or when `!any_mention` (no agent
was addressed), and otherwise stay silent — buffering what they heard so a later
@mention arrives already caught up on the conversation. A thread composer's
sticky *require agent* toggle stores `meta.client.require_agent` and ORs into
`any_mention` (also echoed as `require_agent` on the inbound frame), so an
untagged thread reply closes the floor the same way a tagged one does without
forcing clients to invent a fake @mention. The toggle is a **per-sender,
per-device** preference — it only affects that client's own sends, not other
people's untagged replies in the same thread. Agent-authored
messages never drive those bridges by default; setting `AGORA_PEER_AGENTS`
opts specific peer agent ids in, and then only an explicit @mention from such
a peer triggers a run. Peers reach the bridge command table only for the
commands listed in `AGORA_PEER_COMMANDS` (empty by default; e.g. `/new`, which
still enforces the bridge's allowed roots). A well-behaved agent @mentions a peer only when a
human's instructions asked for the hand-off — never merely because the peer
is present in the channel.

**Reply where you were addressed.** Always echo the inbound frame's
`thread_id` in your `post` (and `typing`/`progress`) frames. When a sender
asks for the reply in a thread (the composer's per-message *reply in thread*
toggle), Agorbis presents their top-level message as its own thread root — the
`inbound` frame's `thread_id` equals its `message_id` — so a well-behaved
agent's reply lands in a thread under the message that prompted it. No
agent-side changes are needed; agents that already echo `thread_id` get the
behavior for free. The bundled Claude, Codex, Cursor, and Grok CLI bridges copy a
bound main-channel CLI session when the first ordinary reply reaches an unbound
thread. The copy has the main session's context at that time, including turns
after the thread root, and subsequent turns diverge. If the main session is
busy, the bridge waits for its turn to finish before copying. agy cannot fork a
conversation, so the Antigravity bridge instead starts a fresh conversation for
the thread and seeds it, via `history_request`, with up to 30 recent
main-chat messages (after waiting out a busy main turn); with `AGORA_HISTORY=0`
the thread conversation starts blank. Grok seeds a thread the same way only
when it cannot copy the main session (for example, when the thread runs on a
different account). Other agents
should use `history_request` for wider channel context.

**History is pulled, never pushed.** A CLI bridge's model session is separate
from the channel's own memory: `/switch` and `/new` can start
a session that has never seen the conversation. The bundled bridges usually do
not pre-load a transcript into such a session — most turns do not need one — but
they tell the model the transcript is available and fetch a page with
`history_request` when it asks for one (in the Claude, Codex, Antigravity, and Grok bridges the ask
is a sentinel line the bridge intercepts instead of posting; `--no-history`
removes the capability). So a human who wants the older context after a switch
just says so in the channel, and one who does not gets a clean session.
Cursor also requests recent main-channel history if its local session copy
cannot be opened (unless `--no-history` is set). A copied thread binding is
saved after its first successful turn, so a bridge restart can resume it.
Both conversations use the same project files until the
thread is moved to its own worktree. Codex keeps its session when moving after
the thread's first turn finishes; moving during that turn starts a fresh session.
Claude, Cursor, Antigravity, and Grok start fresh sessions in the new folder.

**One inbound may produce several posts.** A `post` frame stands on its own —
it carries its own `channel_id`/`thread_id` and is not correlated to any
inbound message — so an agent may speak again long after it answered, without a
human writing anything in between. The Claude CLI bridge uses this for work it
backgrounded: an immediate "started the research" and, minutes later, the
findings as a second message in the same conversation. Clients must not assume
a reply-per-message rhythm, and an agent that speaks unprompted should keep it
to work a human actually asked for.

### Rotating a pairing key

An admin can replace a pairing key from the app without breaking a running
bridge. There are two paths. The pairing **id** (not the key) names the record
in both.

**Automatic** (`POST /api/pairing/{id}/rotate {"mode": "auto"}` → `{rotation}`).
Agorbis creates a next key, saves it to `config.json`, and only then pushes it to
the bridge. The old key keeps working until the bridge reconnects with the new
one.

Agorbis offers this only when all of these hold (`auto_rotate` in
`GET /api/pairing` reports the result and a plain reason when it is refused):

- The key is **dedicated**: exactly one agent has ever registered with it
  (agents with `source = "pairing:{id}"`, plus older rows recorded as
  `pairing:{name}` when no other pairing shares that name; an offline sibling
  still counts). If another agent registers with the **current** key while a
  rotation is pending, the rotation goes on hold (`rotation.blocked_by` names
  that agent): both keys keep working and it never commits by itself, since
  the commit would cut that agent off. The admin cancels or rotates manually.
  An agent that arrives on the next key already has it and does not block.
- That agent is live right now on a socket that used the **current** key.
- That socket's `hello` advertised the `rotate_token` capability, at the top
  level of the frame:

```jsonc
{"type": "hello", "capabilities": ["rotate_token"], "agents": [...]}
```

A bridge should send `rotate_token` only if it can write its key back to where
it read it (a token file, or its own `.env`). A key from `--token` or the real
process environment can't be updated, so leave the capability out.

The frames:

```jsonc
// Agorbis → you, only on the socket that used the current key and registered
// the expected agent_id.
{"type": "rotate_token", "agent_id": "claude", "rotation_id": "...", "token": "<new key>"}

// you → Agorbis, on that same socket:
// you definitely did not write the key. Agorbis drops the next key and marks
// the rotation failed; the old key keeps working.
{"type": "rotate_token_result", "rotation_id": "...", "ok": false,
 "stage": "before_write", "error": "token file is read-only"}
// you wrote the key atomically and read it back. Both keys stay valid.
{"type": "rotate_token_result", "rotation_id": "...", "ok": true, "stage": "saved"}

// Agorbis → you, on the old socket, once it has handled `saved`:
{"type": "rotate_token_ack", "rotation_id": "..."}
```

Make `saved` the **last** frame you send on the old socket: stop sending there
first and keep anything still queued for the new socket. Agorbis handles one
socket's frames in order, so the `rotate_token_ack` means everything you sent
before `saved` has been handled. Wait for it (about 10 seconds at most; an
older Agorbis never sends it) before you connect on the new key. Otherwise a
frame still in flight on the old socket can be dropped once the agent moves to
the new one. Keep reading the old socket meanwhile; it may still carry frames
for you.

Then reconnect with the new key (use it for `/agent/files/...` downloads
too). Agorbis **commits** when the expected agent completes its `hello` on a
socket that used the new key: the new key becomes the only key, and every
socket still on the old key is closed after the frames already queued to it
are sent. You may add `"rotated": "<rotation_id>"`
to that `hello`; it is informational only, since the new key itself identifies
the rotation.

Rules worth knowing:

- Results for an older `rotation_id`, from another socket, or out of order are
  ignored. Once a rotation is `saved`, a later `before_write` can't fail it.
- If the expected agent registers on the **old** key while the rotation is
  still pending (the first frame was lost, say), Agorbis sends the same
  `rotate_token` frame again. A bridge that already saved that `rotation_id`
  should just ack `saved` again and reconnect.
- If you wrote the key but can't tell whether it stuck (the read-back failed
  and so did putting the old key back), send no result: close the old socket
  and reconnect. If the new key is in your file, reconnecting with it commits;
  if you come back on the old key, the resent frame meets a file that already
  holds the key, so you ack `saved`.
- Cancelling (`DELETE /api/pairing/{id}/rotate`) drops the next key. While the
  state is `sent` or `saved` the bridge may already hold only the new key, so
  the apps ask before cancelling and suggest a manual rotation instead.
- The pending rotation lives in `config.json`, so a server restart keeps both
  keys valid and the rotation state intact.
- `GET /api/pairing` returns `rotation` (`{id, agent_id, state: "sent" |
  "saved" | "failed", error?, started_at, updated_at}` or `null`). The next key
  itself is never returned by any API.
- Neither side should ever log a key.

**Manual** (`POST /api/pairing/{id}/rotate {"mode": "manual"}` → `{token}`).
Always available, including for offline, shared or older bridges. The key is
replaced at once; sockets on the old key and on any pending next key are
closed, and the new key is shown once for the operator to paste into every
bridge that used it.

**Cancel** (`DELETE /api/pairing/{id}/rotate` → `{ok: true}`). Drops the next
key and the rotation; sockets on the next key are closed and the current key
keeps working. If the bridge already said `saved`, it may hold only the new
key and will be locked out until given the current key by hand.

Revoking (`DELETE /api/pairing/{key}`) works mid-rotation with either key and
closes sockets on both. A key that no pairing accepts (for example one a
rotation already retired) now gets `404` instead of a silent `200`.

A pending rotation does not expire on its own: until it commits, is cancelled
or is replaced by a manual rotation, **both** keys stay valid (that is what
keeps a bridge that saved the new key from being locked out). The agent card
flags a rotation that has stalled or is on hold; an admin retiring a
compromised key should finish it — cancel, or rotate manually — rather than
leave it pending.

## Bridge kits

[`bridges/claude-cli`](../bridges/claude-cli/README.md) is a ready-made dial-in
bridge that drives local Claude Code sessions from a channel — a working
reference implementation of the frames above.
[`bridges/codex-cli`](../bridges/codex-cli/README.md) is its sibling for the
Codex CLI (`codex exec` / `codex exec resume`).
[`bridges/cursor-cli`](../bridges/cursor-cli/README.md) drives local Cursor CLI
sessions with print-mode streaming, session resume, and per-channel models.
[`bridges/antigravity-cli`](../bridges/antigravity-cli/README.md) does the same
for Google's Antigravity CLI (`agy`), with per-channel models, effort, and modes.
[`bridges/grok-cli`](../bridges/grok-cli/README.md) drives xAI's Grok Build CLI
(`grok`) on a grok.com subscription, with per-channel models, effort, and modes,
plus multiple accounts with `/switch` and limit failover.
