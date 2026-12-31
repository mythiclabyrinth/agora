/* Payload shapes mirrored from crates/agora-core/src/{server,store,hub}.rs.
   There is no shared schema with the Rust server; the integration tests are
   what keep these honest. */

export interface Me {
  username: string;
  display_name?: string;
  /** Operator powers: connections, pairing tokens, users & invites. */
  instance_admin?: boolean;
  version: string;
  /** Per-file upload limit advertised by current servers; older servers omit it. */
  max_file_mb?: number;
  /** Per-video upload limit advertised by current servers. */
  max_video_mb?: number;
  /** Server has voice enabled (STT or TTS). Coarse; prefer the two flags
      below. Missing credentials still advertise true when Enabled — clients
      show the UI and surface errors at use time. */
  voice?: boolean;
  /** Speech-to-text Enabled: show the composer mic / voice notes. */
  voice_stt?: boolean;
  /** Server exposes the fail-safe transcription-only voice endpoint. */
  voice_transcribe?: boolean;
  drafts_sync?: boolean;
  /** Text-to-speech Enabled: show speak-aloud. Live voice needs both. */
  voice_tts?: boolean;
  /** Ask AI Enabled (credentials checked when the user asks). */
  search_ai?: boolean;
  /** Jarvis mode (the Agorbis assistant panel) is usable by this caller: it is
      switched on, its provider has a credential, and the access policy
      allows them. */
  jarvis?: boolean;
  /** Why Jarvis is unavailable (admins get the fix); null when available. */
  jarvis_hint?: string | null;
  /** The assistant panel can transcribe speech (/api/jarvis/transcribe). */
  jarvis_stt?: boolean;
  /** The assistant panel can speak replies (/api/jarvis/speech). */
  jarvis_tts?: boolean;
  /** Playback speed for the assistant's spoken replies; absent (older servers) = 1. */
  jarvis_speech_rate?: number;
  /** Operator-configured MapLibre style URL for map artifacts; empty/absent
      means clients fall back to the coordinate-only SVG map. */
  map_style_url?: string;
}

/** One workspace account from GET /api/users (any signed-in user may list
    them — it feeds the add-person picker). */
export interface UserInfo {
  username: string;
  display_name: string;
  email: string | null;
  instance_role: "admin" | "member";
  created_at: number;
  disabled: boolean;
}

export interface Channel {
  id: string;
  group_id: string;
  name: string;
  topic: string;
  created_at: number;
  /** Tucked away in the home list (admin toggle); data is untouched. */
  hidden?: boolean;
  /* Embedded by the groups endpoint only. `unread` counts top-level
     messages; `mentions` counts @you messages (any thread). */
  unread?: number;
  mentions?: number;
  last_read_id?: number;
  kind?: "channel" | "agent_dm";
  dm_user_id?: string | null;
  dm_agent_id?: string | null;
  dm_can_post?: boolean;
  /** The caller's effective role in this channel. */
  role?: "admin" | "member";
}

/** The synthetic group agent DMs are listed under (the server's
    DM_GROUP_ID); DM channels themselves carry group_id "". */
export const DM_GROUP_ID = "__dms";

export interface Group {
  id: string;
  name: string;
  description: string;
  created_by: string | null;
  created_at: number;
  channels: Channel[];
  role: "admin" | "member";
  /** Tucked away in the home list (admin toggle); data is untouched. */
  hidden?: boolean;
  /** Open to every signed-in user, membership or not (admin toggle). */
  is_public?: boolean;
  kind?: "agent_dms";
}

export interface AgentDmConversation {
  channel_id: string;
  agent_id: string;
  agent_name: string;
  last_seen: number;
  unread: number;
}

export interface AgentDmCandidate {
  id: string;
  name: string;
  live: boolean;
  can_dm: boolean;
  is_public: boolean;
}

export interface AgentDmList {
  conversations: AgentDmConversation[];
  agents: AgentDmCandidate[];
}

export interface AgentDmPolicy {
  agent_id: string;
  is_public: boolean;
  grants: string[];
}

export interface MessageTemplate {
  id: string;
  group_id: string;
  label: string;
  text: string;
  created_at: number;
  updated_at: number;
}

export interface Attachment {
  id: string;
  filename: string;
  mime: string;
  size: number;
}

export interface NotificationButton {
  enabled: boolean;
  /** Explicit short title; must match a registered notification vocabulary. */
  label?: string;
  role?: "confirm" | "cancel" | "destructive";
}

export interface MessageOption {
  id: string;
  label: string;
  style?: "primary" | "danger" | "default" | string;
  notification?: NotificationButton;
}

/** One element of an interactive form (meta.form): a text input or a
    checkbox. `value` is the agent-supplied initial value; the live values
    everyone shares live in meta.form_state, keyed by field id. */
export interface FormField {
  id: string;
  kind: "input" | "checkbox";
  label: string;
  placeholder?: string;
  value?: string | boolean;
}

export interface FormButton {
  id: string;
  label: string;
  style?: "primary" | "secondary" | string;
  notification?: NotificationButton;
}

/** An agent-authored interactive form rendered inside the message bubble.
    Shared, one-shot: any member edits the same state, the first button
    press locks it (meta.form_submitted) for everyone. */
export interface MessageForm {
  fields: FormField[];
  buttons: FormButton[];
}

/** One column of an interactive table (meta.table). */
export interface MessageTableColumn {
  id: string;
  label: string;
  kind: "text" | "number" | "readonly";
  /** Optional CSS-px width hint from the agent. */
  width?: number;
}

export interface MessageTableAction {
  id: string;
  label: string;
  style?: "primary" | "secondary" | string;
  notification?: NotificationButton;
}

export interface MessageTableRow {
  id: string;
  cells: Record<string, string | number>;
  actions: MessageTableAction[];
}

/** An agent-authored editable table of records inside a message bubble.
    Cell edits share `meta.table_state`; a row action locks that row in
    `meta.table_rows`; a table-level button locks the rest via
    `meta.table_submitted`. */
export interface MessageTable {
  columns: MessageTableColumn[];
  rows: MessageTableRow[];
  buttons: FormButton[];
}

/** Link metadata for source chips and unfurl cards. Entries start as bare
    URLs; the server enriches them asynchronously (title/description/image
    arrive on a message_update once the page is fetched). */
export interface ArtifactPosition {
  lat: number;
  lng: number;
}

export interface MapArtifactRegion {
  id: string;
  label: string;
  center: ArtifactPosition;
  day_ids: string[];
}

export interface MapArtifactDay {
  id: string;
  number: number;
  label: string;
  region_id?: string;
  place_ids: string[];
}

export type MapArtifactCategory =
  | "sight" | "food" | "hotel" | "activity" | "transport"
  | "shopping" | "nature" | "other";

export interface MapArtifactPlace {
  id: string;
  label: string;
  position: ArtifactPosition;
  region_id?: string;
  day_ids: string[];
  order?: number;
  category: MapArtifactCategory;
  description?: string;
  start_time?: string;
  duration_minutes?: number;
  google_place_id?: string;
}

export interface MapArtifactRoute {
  id: string;
  kind: "overview" | "day";
  label?: string;
  place_ids: string[];
  region_ids: string[];
  coordinates: [number, number][];
}

export interface MapArtifactData {
  initial_view: { mode: "fit" };
  regions: MapArtifactRegion[];
  days: MapArtifactDay[];
  places: MapArtifactPlace[];
  routes: MapArtifactRoute[];
}

export interface MessageArtifact<T = unknown> {
  id: string;
  type: string;
  version: number;
  title: string;
  summary?: string;
  data?: T;
  unsupported?: boolean;
}

export interface LinkPreview {
  url: string;
  title?: string;
  description?: string;
  image?: string;
  site?: string;
}

export interface MessageMeta {
  approval_inbox?: boolean;
  /** Unix seconds; timed option selections are refused after this instant. */
  expires_at?: number;
  /** Unix seconds when a human author last changed the message text. */
  edited_at?: number;
  options?: MessageOption[];
  options_id?: string;
  resolved?: {
    option_id: string;
    by?: string;
    label?: string;
    ts?: number;
  } | null;
  /* Agent-supplied short version of a long message; the UI can swap the
     bubble between it and the full text. */
  tldr?: string;
  /* Cited URLs — sent structured by the agent or lifted server-side from a
     trailing "Sources:" block; rendered as chips + viewer, never raw. */
  sources?: LinkPreview[];
  /* UTF-16 offset into `text` where a detected trailing sources block
     starts (String.slice units); clients cut the text there. */
  sources_start?: number;
  /* Server-fetched previews for (non-source) links in the prose. */
  unfurls?: LinkPreview[];
  /* Interactive form: spec, shared live values, and the one-shot lock. */
  form?: MessageForm;
  form_id?: string;
  form_state?: Record<string, string | boolean>;
  form_submitted?: {
    button_id: string;
    by?: string;
    ts?: number;
    values?: Record<string, string | boolean>;
  } | null;
  /* Interactive table: spec, shared live cells, per-row locks, table lock. */
  table?: MessageTable;
  table_id?: string;
  table_state?: Record<string, Record<string, string | number>>;
  table_rows?: Record<
    string,
    {
      action_id: string;
      by?: string;
      ts?: number;
      values?: Record<string, string | number>;
    }
  >;
  table_submitted?: {
    button_id: string;
    by?: string;
    ts?: number;
    rows?: Record<string, Record<string, string | number>>;
  } | null;
  /* Agent-authored, server-sanitized presentation data. Clients dispatch on
     type + version and degrade visibly when they do not support a renderer. */
  artifacts?: MessageArtifact[];
  /* Set by the server when a schedule posted this message as its owner. */
  scheduled?: boolean;
  schedule_id?: string;
  /* The agent that wrote a scheduled post's words (absent when none did). */
  written_by_agent?: string;
  written_by_agent_name?: string;
}

/** One emoji's reactions on a message; users in reaction order, so the
    count is `users.length` and "did I react" is a membership test. */
export interface Reaction {
  emoji: string;
  users: string[];
  /** Typed identities from newer servers. `users` remains for compatibility. */
  reactors?: ReactionReactor[];
}

export interface ReactionReactor {
  type: "user" | "agent";
  id: string;
  /** Server-resolved fallback; clients may prefer their live roster name. */
  name: string;
}

export interface Message {
  /** Present only on responses to sends carrying draft_rev. */
  draft?: import("../state/drafts").DraftSendOutcome;
  id: number;
  /** Monotonic display order; older servers omit it and clients use id. */
  seq?: number;
  channel_id: string;
  thread_id: number | null;
  author_type: "user" | "agent";
  author_id: string;
  author_name: string | null;
  text: string;
  ts: number;
  attachments: Attachment[];
  reactions?: Reaction[];
  meta?: MessageMeta | null;
  /* Top-level pages only. */
  reply_count?: number;
  /* Top-level pages, root fetches, and pins when the thread has replies. */
  last_reply_ts?: number;
  /* Thread roots only: a user-chosen display name, else null. */
  alias?: string | null;
}

/** Message hit from GET /api/search. Search rows carry channel/group names
    for breadcrumbs and a `snippet` with matched terms wrapped in
    U+0001…U+0002, plus the message's `attachments` (filenames are searchable
    and the file filter matches on them). */
export interface SearchMessageHit extends Omit<Message, "attachments"> {
  attachments?: Attachment[];
  channel_name: string;
  group_id: string;
  group_name: string;
  snippet: string;
}

/** One file in the channel/thread attachment browser. */
export interface AttachmentBrowserItem extends Attachment {
  channel_id: string;
  message_id: number;
  thread_id: number | null;
  author_type: "user" | "agent";
  author_id: string;
  author_name: string | null;
  message_text: string;
  ts: number;
  thread_name: string | null;
  can_delete: boolean;
}

export interface AttachmentPage {
  items: AttachmentBrowserItem[];
  has_more: boolean;
  offset: number;
}

/** When a schedule fires: once at a unix-second instant, at a fixed gap, or
    on a 5-field cron rule evaluated in UTC (the Pantheo spec shape). */
export type ScheduleSpec =
  | { kind: "once"; at: number }
  | { kind: "interval"; seconds: number }
  | { kind: "cron"; expr: string };

export type ScheduleStatus = "active" | "paused" | "done" | "cancelled";

/** A scheduled message, decorated by the server for display. Created and
    re-worded by agents acting for the owner; people retime/pause/cancel. */
export interface Schedule {
  id: string;
  owner: string;
  owner_name: string;
  channel_id: string;
  channel_name: string | null;
  channel_kind: string | null;
  group_id: string | null;
  thread_id: number | null;
  thread_title: string | null;
  text: string;
  schedule: ScheduleSpec;
  /** Unix seconds of the next due fire. */
  run_at: number;
  /** Up to three upcoming fires (unix seconds); empty once done/cancelled.
      For a paused schedule: what resuming it would schedule. */
  next_runs: number[];
  status: ScheduleStatus;
  last_run_at: number | null;
  /** When it became done (the Done list's order); null while live. */
  finished_at?: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  created_by: string | null;
  updated_by: string | null;
  via_agent: string | null;
  /** REST only: whether the caller may pause/resume/cancel/retime it. */
  can_manage?: boolean;
  /** True when the viewer owns it; only the owner may change its cadence. */
  is_owner?: boolean;
  /** REST only: false when the viewer (its owner) can no longer see the
      channel; they may then only cancel it. */
  channel_access?: boolean;
}

export interface ScheduleList {
  items: Schedule[];
  /** The server capped the list (soonest-due first); later ones exist. */
  truncated?: boolean;
}

/** PATCH body: retime, change the cadence, or pause/resume. Never text. */
export interface ScheduleChange {
  run_at?: number;
  schedule?: ScheduleSpec;
  status?: "paused" | "active";
}

export interface SearchChannelHit {
  id: string;
  group_id: string;
  name: string;
  topic: string;
  hidden: boolean;
  group_name: string;
}

export interface SearchGroupHit {
  id: string;
  name: string;
  description: string;
  hidden: boolean;
}

export interface SearchMessagesPage {
  items: SearchMessageHit[];
  has_more: boolean;
  offset: number;
  /** The overview's first page only (not a "See all" list): every hit,
      counted up to 1000 ("1000+" beyond). */
  total?: number;
}

/** A thread someone renamed whose name matched; `id` is its root message. */
export interface SearchThreadHit {
  id: number;
  channel_id: string;
  channel_name: string;
  group_id: string;
  group_name: string;
  alias: string;
  reply_count: number;
  /** Unix seconds of its latest message (the root when it has no replies). */
  last_activity: number;
}

export interface SearchThreadsPage {
  items: SearchThreadHit[];
  has_more: boolean;
  offset: number;
  /** Only with `totals=1`. */
  total?: number;
}

/** GET /api/search — sections are present only for the requested `types`.
    Channels, groups and threads are most recently active first. */
export interface SearchResponse {
  query: string;
  messages?: SearchMessagesPage;
  channels?: SearchChannelHit[];
  /** Every channel hit, not just the rows returned. */
  channels_total?: number;
  groups?: SearchGroupHit[];
  groups_total?: number;
  threads?: SearchThreadsPage;
}

/** POST /api/search/ask — [n] in `answer` cites sources[n-1]; a null answer
    means no matching messages (`detail` explains). */
export interface AskResponse {
  answer: string | null;
  model?: string;
  sources: SearchMessageHit[];
  detail?: string;
}

/** One row of GET /api/threads: a thread the user participates in. */
export interface ThreadRow {
  root: Message;
  channel_id: string;
  channel_name: string;
  group_id: string;
  group_name: string;
  reply_count: number;
  last_reply_id: number;
  last_reply_ts: number;
  last_read_id: number;
  unread: number;
}

export interface UnreadItem {
  kind: "channel" | "thread";
  channel_id: string;
  channel_name: string;
  group_id: string;
  group_name: string;
  thread_id: number | null;
  title: string | null;
  unread: number;
  mentions: number;
  first_unread_id: number;
  ack_through_id: number;
  latest_ts: number;
  previews: Message[];
}

export interface UnreadInboxPage {
  items: UnreadItem[];
  total: number;
}

export interface ApprovalItem {
  kind: "channel" | "thread";
  channel_id: string;
  channel_name: string;
  group_id: string;
  group_name: string;
  thread_id: number | null;
  title: string | null;
  pending_count: number;
  message: Message;
}

/** A bulk choice on one approvals card: Approve, Always allow, Reject. */
export type ApprovalBulkAction = "approve" | "always" | "reject";

/** One pending request in a card's conversation (GET /api/approvals/pending). */
export interface PendingApproval {
  id: number;
  ts: number;
  author_name: string;
  text: string;
  /** Bulk choices it can take; empty for forms and tables (answer by hand). */
  actions: ApprovalBulkAction[];
  /** The tool its "Always allow" grants, when it offers one. */
  tool: string | null;
}

export interface ApprovalResolveResult {
  resolved: number;
  skipped: number;
  failed: number;
  results: { id: number; status: "resolved" | "skipped" | "failed"; detail: string }[];
}

export interface ApprovalInboxPage {
  items: ApprovalItem[];
  /** Number of pending messages, including additional messages on a card. */
  total: number;
  next_expiry?: number | null;
  /** Unix seconds when the server prepared this page. */
  server_now?: number;
}

export interface StarredMessage extends Message {
  starred_at: number;
  root: Message | null;
}

export interface PinnedMessage extends Message {
  pinned_by: string | null;
  pinned_at: number;
}

export interface Member {
  channel_id: string | null;
  member_type: "user" | "agent";
  member_id: string;
  role: string;
  added_at: number;
  /* Agents get their display name resolved server-side. */
  name?: string;
}

export interface InstanceMembership extends Member {
  group_id: string;
  group_name: string;
  channel_name: string | null;
}

export interface AgentInfo {
  id: string;
  rail_marker?: boolean;
  name: string;
  source: string;
  requires_mention: boolean;
  last_seen: number;
  live: boolean;
  avatar: string | null;
  tts_accent?: string;
  tts_voices?: { openai: string; groq: string };
  tts_editable?: boolean;
  tts_accent_label?: string;
  tts_voice_labels?: { openai: string; groq: string };
}

export interface AgentUsageWindow {
  key: string;
  label: string;
  used_percent: number;
  window_minutes: number | null;
  resets_at: number | null;
}

export interface AgentUsage {
  agent_id: string;
  provider: string;
  account?: string | null;
  availability: "available" | "unavailable";
  captured_at: number;
  updated_at?: number;
  windows: AgentUsageWindow[];
  plan?: string | null;
  credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string } | null;
}

export interface AgentUsageAccount {
  account: string;
  usage: AgentUsage | null;
  stale: boolean;
  status: "usable" | "capped" | "limited" | "unavailable" | null;
}

export interface AgentUsageContext {
  channelId: string;
  threadId: number | null;
}

export interface AgentUsageResponse {
  refreshing: boolean;
  // Older hubs omit the per-account fields.
  accounts?: AgentUsageAccount[];
  default_account?: string | null;
  default_reason?: "primary" | "fallback";
  primary_account?: string | null;
  thread_accounts?: Record<string, string>;
}

export interface AgentUsageEvent extends AgentUsageResponse {
  type: "agent_usage";
  agent_id: string;
}

export interface ChannelAgent {
  id: string;
  name: string;
}

export interface TypingEvent {
  type: "typing";
  channel_id: string;
  thread_id: number | null;
  agent_id: string;
  agent_name: string;
  active: boolean;
}

export interface ProgressEvent {
  type: "progress";
  channel_id: string;
  thread_id: number | null;
  agent_id: string;
  agent_name: string;
  handle: string;
  text: string;
}

export interface MessageEvent {
  type: "message";
  message: Message;
}

export interface ReadEvent {
  type: "read";
  channel_id: string;
  last_read_id: number;
  unread?: number;
  mentions?: number;
  from_post?: boolean;
}

export interface ThreadReadEvent {
  type: "thread_read";
  thread_id: number;
  channel_id: string;
  last_read_id: number;
  unread?: number;
  mentions?: number;
  from_post?: boolean;
}

export interface ThreadRenamedEvent {
  type: "thread_renamed";
  thread_id: number;
  channel_id: string;
  alias: string | null;
}

export interface PinEvent {
  type: "pin";
  channel_id: string;
  pinned: boolean;
  pin?: PinnedMessage;
  message_id?: number;
}

export interface MessageUpdateEvent {
  type: "message_update";
  message: Message;
}

export interface MessageMoveEvent {
  type: "message_move";
  channel_id: string;
  thread_id: number | null;
  message_id: number;
  seq: number;
}

/** A message was deleted (sender or an admin). A null thread_id means a
    top-level message went — roots take their whole thread with them. */
export interface MessageDeleteEvent {
  type: "message_delete";
  channel_id: string;
  message_id: number;
  thread_id: number | null;
  /** Authoritative remaining reply stats on newer servers. */
  reply_count?: number | null;
  last_reply_ts?: number | null;
}

/** Shared history was cleared. A null thread_id clears the whole channel;
    otherwise only replies under that root were removed. */
export interface MessageClearEvent {
  type: "message_clear";
  channel_id: string;
  thread_id: number | null;
}

export interface DraftsRefreshEvent {
  type: "drafts_refresh";
  channel_id: string | null;
  group_id: string | null;
  force?: boolean;
}

/** Something about a channel's schedules changed; refetch its lists. */
export interface SchedulesChangedEvent {
  type: "schedules_changed";
  channel_id: string;
  thread_id: number | null;
}

export type WsEvent =
  | import("../state/drafts").DraftEvent
  | DraftsRefreshEvent
  | SchedulesChangedEvent
  | TypingEvent
  | ProgressEvent
  | MessageEvent
  | MessageUpdateEvent
  | MessageMoveEvent
  | MessageDeleteEvent
  | MessageClearEvent
  | ReadEvent
  | ThreadReadEvent
  | ThreadRenamedEvent
  | PinEvent
  | AgentUsageEvent;

export interface ChannelActivity {
  typing: TypingEvent[];
  progress: ProgressEvent[];
}

export interface AllActivity {
  channels: Record<string, ChannelActivity>;
}

export interface ConnStatus {
  name: string;
  url: string;
  connected: boolean;
  agents: { id: string; name: string }[];
  last_error: string | null;
}

export interface Connection {
  name: string;
  url: string;
  enabled: boolean;
  status: ConnStatus | null;
}

export interface PairingToken {
  id: string;
  token: string;
  name: string;
  kind?: PairingKind;
  created_at: number;
  /* Live dial-in status, merged from the hub at request time: a socket for
     this token is up, and the agents it registered (empty until its hello). */
  connected?: boolean;
  agents?: { id: string; name: string }[];
  /** In-flight or last failed key rotation; null when none. The pending
      replacement key itself is never sent to clients. */
  rotation?: PairingRotation | null;
  /** Whether Agorbis can push a new key to this bridge itself (server-computed). */
  auto_rotate?: PairingAutoRotate;
}

/** "sent": key pushed, no reply yet. "saved": the bridge wrote it (settled
    when it reconnects on the new key). "failed": the bridge did not write
    it; the old key keeps working. */
export type PairingRotationState = "sent" | "saved" | "failed";

export interface PairingRotation {
  id: string;
  agent_id: string;
  state: PairingRotationState;
  error?: string;
  /** Another agent joined this key mid-rotation: on hold, both keys work,
      it never commits by itself; cancel or rotate manually. */
  blocked_by?: string;
  started_at: number;
  updated_at: number;
}

export interface PairingAutoRotate {
  ok: boolean;
  /** Plain-language reason auto rotation is unavailable (when !ok). */
  reason?: string;
  /** The single agent the key is dedicated to, when known. */
  agent_id?: string;
}

export type PairingRotateMode = "auto" | "manual";

export interface AgentSourceAgent {
  id: string;
  name: string;
  live: boolean;
  last_seen: number;
}

export interface AgentSource {
  kind: "pantheo" | "pairing";
  id: string;
  name: string;
  agents: AgentSourceAgent[];
}

export const PAIRING_KINDS = [
  "claw",
  "hermes",
  "codex",
  "cursor",
  "claude",
  "antigravity",
  "grok",
] as const;
export type PairingKind = typeof PAIRING_KINDS[number];

export interface InstanceInfo {
  id: string;
  name: string;
}

export interface Invite {
  email: string;
  instance_role: string;
  invited_by?: string | null;
  accepted_at?: number | null;
}

export interface InviteLink {
  token: string;
  url: string;
  instance_role: string;
  invited_by?: string | null;
  used_by?: string | null;
  expires_at: number;
}

/** Where a resolved AI field came from (admin API). */
export type AiFieldSource = "config" | "env" | "default" | "none";

export interface AiSecretField {
  configured: boolean;
  hint: string | null;
  source: AiFieldSource;
}

export interface AiValueField {
  value: string;
  source: AiFieldSource;
}

export interface InstanceAiVoice {
  /** Admin kill-switch per half — they are configured and credentialed
      separately, so they turn off separately. */
  stt_enabled: boolean;
  tts_enabled: boolean;
  /** Either half is enabled and credentialed (settings diagnostics). */
  available: boolean;
  /** Transcription half — enabled and the selected STT provider has a key. */
  stt_available: boolean;
  /** Synthesis half — enabled and the selected TTS provider has a key. */
  tts_available: boolean;
  stt_provider: string;
  tts_provider: string;
  api_key: AiSecretField;
  stt_model: AiValueField;
  stt_models: {
    openai: AiValueField;
    groq: AiValueField;
  };
  suggested_stt_models: string[];
  suggested_stt_models_by_provider: Record<string, string[]>;
  stt_providers: InstanceAiProviderOption[];
  tts_providers: InstanceAiProviderOption[];
  tts_model: AiValueField;
  tts_models: {
    openai: AiValueField;
    groq: AiValueField;
  };
  tts_voice: AiValueField;
  tts_voices: {
    openai: AiValueField;
    groq: AiValueField;
  };
  tts_accent: AiValueField;
  tts_accents: InstanceAiProviderOption[];
  suggested_tts_models: string[];
  suggested_tts_models_by_provider: Record<string, string[]>;
  suggested_tts_voices: string[];
  suggested_tts_voices_by_provider: Record<string, string[]>;
  suggested_tts_voice_options: InstanceAiProviderOption[];
  suggested_tts_voice_options_by_provider: Record<string, InstanceAiProviderOption[]>;
}

export interface InstanceAiProviderOption {
  id: string;
  label: string;
}

export interface InstanceAiSearch {
  enabled: boolean;
  available: boolean;
  provider: string;
  providers: InstanceAiProviderOption[];
  model: AiValueField;
  models: {
    anthropic: AiValueField;
    openai: AiValueField;
    codex: AiValueField;
  };
  suggested_models: string[];
  suggested_models_by_provider: Record<string, string[]>;
}

export interface InstanceAiCredentials {
  openai: AiSecretField;
  groq: AiSecretField;
  anthropic: AiSecretField;
  oauth: {
    configured: boolean;
    source: AiFieldSource;
    hint: string | null;
    account_id: string | null;
    redirect_uri: string;
  };
}

export type JarvisProvider = "codex" | "openai" | "anthropic";

/** Jarvis mode's brain: its own switch, provider and per-provider models.
    Credentials are shared with the Credentials tab; only whether each
    provider has one is reported. */
export interface InstanceAiJarvis {
  enabled: boolean;
  /** Enabled and the selected provider has a credential. */
  available: boolean;
  provider: string;
  providers: InstanceAiProviderOption[];
  model: AiValueField;
  models: Record<JarvisProvider, AiValueField>;
  suggested_models_by_provider: Record<string, string[]>;
  credentials: Record<JarvisProvider, boolean>;
  /** Spoken replies' playback speed, and the speeds offered (absent on older servers). */
  speech_rate?: number;
  speech_rates?: number[];
}

/** GET /api/instance/ai — instance-admin voice, Ask-AI and Jarvis settings. */
export interface InstanceAiSettings {
  voice: InstanceAiVoice;
  search: InstanceAiSearch;
  /** Absent on servers that predate Jarvis provider settings. */
  jarvis?: InstanceAiJarvis;
  credentials: InstanceAiCredentials;
}

export type InstanceAiUpdate = {
  voice?: {
    stt_enabled?: boolean;
    tts_enabled?: boolean;
    stt_provider?: string;
    tts_provider?: string;
    api_key?: string;
    clear_key?: boolean;
    stt_model?: string;
    stt_model_provider?: string;
    stt_models?: Partial<Record<"openai" | "groq", string>>;
    tts_model?: string;
    tts_model_provider?: string;
    tts_models?: Partial<Record<"openai" | "groq", string>>;
    tts_voice?: string;
    tts_voices?: Partial<Record<"openai" | "groq", string>>;
    tts_accent?: string;
  };
  search?: {
    enabled?: boolean;
    provider?: string;
    api_key?: string;
    clear_key?: boolean;
    model?: string;
    model_provider?: string;
    models?: Partial<Record<"anthropic" | "openai" | "codex", string>>;
    clear_oauth?: boolean;
  };
  jarvis?: {
    enabled?: boolean;
    provider?: string;
    model?: string;
    model_provider?: string;
    models?: Partial<Record<JarvisProvider, string>>;
    speech_rate?: number;
  };
  credentials?: {
    openai?: { api_key?: string; clear_key?: boolean };
    groq?: { api_key?: string; clear_key?: boolean };
    anthropic?: { api_key?: string; clear_key?: boolean };
    clear_oauth?: boolean;
  };
};

/* The server rejects messages and templates longer than this (MAX_MESSAGE_CHARS
   in agora-core), so both clients cap their inputs at the same number. */
export const MAX_MESSAGE_CHARS = 20_000;

/* Keep template labels aligned with MAX_TEMPLATE_LABEL_CHARS in the server. */
export const MAX_TEMPLATE_LABEL_CHARS = 80;
