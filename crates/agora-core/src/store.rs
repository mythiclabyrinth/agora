//! SQLite persistence for Agorbis: groups, channels, memberships, messages,
//! pins, stars, read markers, attachments, and the remembered-agents registry.
//!
//! Faithful port of Pantheo's `engine/agora/store.py` — payload shapes are
//! kept JSON-identical so the ported web UI works unchanged. Channel ids
//! double as chat ids in agent session keys, so they get a readable
//! `slug-hex` shape (`fitness-3f2a`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, params_from_iter, Connection, ErrorCode, OptionalExtension};
use serde_json::{json, Value};

pub const DM_GROUP_ID: &str = "__dms";
pub const DM_GROUP_NAME: &str = "Direct messages";

mod schedules;
pub use schedules::{Fire, PurgeRefused, ScheduleChange, UpdateRefused, MAX_CREATES_PER_HOUR, MAX_LIVE_PER_OWNER};

#[derive(Clone, Copy)]
enum DeleteScope { Channel, Message, ThreadReplies }

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at REAL NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    is_public INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    name TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'channel',
    dm_user_id TEXT,
    dm_agent_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_channels_group ON channels(group_id);
CREATE TABLE IF NOT EXISTS memberships (
    group_id TEXT NOT NULL,
    channel_id TEXT NOT NULL DEFAULT '',
    member_type TEXT NOT NULL,
    member_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    added_at REAL NOT NULL,
    PRIMARY KEY (group_id, channel_id, member_type, member_id)
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seq INTEGER NOT NULL DEFAULT 0,
    channel_id TEXT NOT NULL,
    thread_id INTEGER,
    author_type TEXT NOT NULL,
    author_id TEXT NOT NULL,
    author_name TEXT,
    text TEXT NOT NULL,
    ts REAL NOT NULL,
    meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_author_threads ON messages(author_type, author_id, thread_id, id);
CREATE TABLE IF NOT EXISTS pins (
    channel_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    pinned_by TEXT,
    pinned_at REAL NOT NULL,
    PRIMARY KEY (channel_id, message_id)
);
CREATE TABLE IF NOT EXISTS stars (
    username TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    starred_at REAL NOT NULL,
    PRIMARY KEY (username, message_id)
);
CREATE INDEX IF NOT EXISTS idx_stars_user_channel ON stars(username, channel_id);
-- Emoji reactions: one row per (message, user, emoji). Aggregated onto
-- message payloads as [{emoji, users: [...]}] in first-reaction order, so
-- clients derive counts and their own "reacted" state from the user list.
CREATE TABLE IF NOT EXISTS reactions (
    channel_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    emoji TEXT NOT NULL,
    reacted_at REAL NOT NULL,
    reactor_type TEXT NOT NULL DEFAULT 'user',
    reactor_id TEXT NOT NULL DEFAULT '',
    -- Keep the legacy key for an additive migration. A same-named user and
    -- agent still cannot share one emoji reaction; typed identity prevents
    -- display/mine/delete collisions without rebuilding existing databases.
    PRIMARY KEY (message_id, username, emoji)
);
CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);
CREATE TABLE IF NOT EXISTS reads (
    username TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    last_read_id INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL,
    PRIMARY KEY (username, channel_id)
);
-- Per-thread read markers (threads have their own unread state; channel
-- badges only count top-level messages).
CREATE TABLE IF NOT EXISTS thread_reads (
    username TEXT NOT NULL,
    thread_id INTEGER NOT NULL,
    last_read_id INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL,
    PRIMARY KEY (username, thread_id)
);
-- Threads dismissed from the user's inbox/sidebar. The messages stay in the
-- channel; the thread just stops surfacing in `my_threads`.
CREATE TABLE IF NOT EXISTS thread_hides (
    username TEXT NOT NULL,
    thread_id INTEGER NOT NULL,
    hidden_at REAL NOT NULL,
    PRIMARY KEY (username, thread_id)
);
-- One row per user @mentioned by a message; drives mention-aware badges.
CREATE TABLE IF NOT EXISTS mentions (
    message_id INTEGER NOT NULL,
    channel_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (message_id, username)
);
CREATE INDEX IF NOT EXISTS idx_mentions_user_channel ON mentions(username, channel_id, message_id);
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL,
    ts REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id);
CREATE INDEX IF NOT EXISTS idx_files_channel ON files(channel_id);
-- Agents the app has seen from any connection (dial-out hello or dial-in
-- pairing). Memberships reference these ids; persisting them means the
-- member picker and channel rosters survive restarts while agents are
-- offline. `source` is the connection name the agent last appeared on.
CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    requires_mention INTEGER NOT NULL DEFAULT 0,
    last_seen REAL NOT NULL,
    -- Whether the agent's home instance offers a profile picture, plus a
    -- cache-busting stamp (file mtime there); the bytes are proxied on demand.
    has_avatar INTEGER NOT NULL DEFAULT 0,
    avatar_v INTEGER NOT NULL DEFAULT 0,
    -- Per-agent spoken accent/voice. Pantheo agents push these on hello;
    -- pairing/dial-in agents are edited in Agorbis. Empty = instance default
    -- (except Pantheo, which overlays provider defaults instead).
    tts_accent TEXT NOT NULL DEFAULT '',
    tts_voice_openai TEXT NOT NULL DEFAULT '',
    tts_voice_groq TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS agent_dm_policies (
    agent_id TEXT PRIMARY KEY,
    is_public INTEGER NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);
-- Latest provider-reported quota snapshot for an agent. This is deliberately
-- separate from the agent registry: it is optional, time-sensitive metadata
-- and may outlive a bridge connection so offline profiles can show it as stale.
CREATE TABLE IF NOT EXISTS agent_usage (
    agent_id TEXT NOT NULL,
    account TEXT NOT NULL,
    provider TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    captured_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY (agent_id, account)
);
CREATE TABLE IF NOT EXISTS agent_usage_routing (
    agent_id TEXT PRIMARY KEY,
    routing TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_dm_grants (
    agent_id TEXT NOT NULL,
    username TEXT NOT NULL,
    granted_at REAL NOT NULL,
    PRIMARY KEY (agent_id, username)
);
-- Expo push tokens from mobile clients (APNs/FCM via Expo), owned by the
-- account that registered them so pushes follow channel visibility.
-- Sign-out / DeviceNotRegistered prune rows. `username` is '' only for rows
-- written before accounts existed; the boot migration claims those for the
-- migrated admin.
CREATE TABLE IF NOT EXISTS push_tokens (
    token TEXT PRIMARY KEY,
    platform TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL
);
-- Workspace accounts. `username` is the stable key every other per-user
-- table (reads, stars, memberships, message authorship, mentions) already
-- uses, so accounts bolt onto existing state without a rekey.
-- `session_version` is embedded in minted session tokens; bumping it
-- revokes that user's sessions without signing everyone else out.
CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    display_name TEXT NOT NULL DEFAULT '',
    email TEXT UNIQUE,
    instance_role TEXT NOT NULL DEFAULT 'member',
    created_at REAL NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    session_version INTEGER NOT NULL DEFAULT 1
);
-- Pending email invites: signing in (Google/Apple) with a matching verified
-- email creates the account. Accepted rows are kept for provenance.
CREATE TABLE IF NOT EXISTS invites (
    email TEXT PRIMARY KEY,
    invited_by TEXT,
    instance_role TEXT NOT NULL DEFAULT 'member',
    created_at REAL NOT NULL,
    accepted_at REAL
);
-- Shareable invite links: single-use, expiring tokens that admit whichever
-- verified email signs in with them. Used rows are kept for provenance.
CREATE TABLE IF NOT EXISTS invite_links (
    token TEXT PRIMARY KEY,
    invited_by TEXT,
    instance_role TEXT NOT NULL DEFAULT 'member',
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    used_by TEXT,
    used_at REAL
);
-- Per-user presentation state for the sidebar: hiding and ordering are
-- personal (like Slack's sidebar), never shared. The legacy global
-- `hidden`/`position` columns on groups/channels stop being written once
-- this exists; the boot migration copies them in for the migrated admin.
CREATE TABLE IF NOT EXISTS user_prefs (
    username TEXT NOT NULL,
    kind TEXT NOT NULL,           -- 'group' | 'channel'
    item_id TEXT NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0,
    position INTEGER,             -- NULL = no manual order for this item
    PRIMARY KEY (username, kind, item_id)
);
-- Private reusable message drafts. Membership removal deliberately keeps
-- these rows so rejoining the group restores the user's templates.
CREATE TABLE IF NOT EXISTS message_templates (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    group_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_templates_owner
    ON message_templates(username, group_id, created_at, id);
-- Empty bodies are tombstones: keeping their revision prevents stale clients
-- from making an older draft appear again after a delete.
CREATE TABLE IF NOT EXISTS drafts (
    username TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_id INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '{}',
    rev INTEGER NOT NULL DEFAULT 0,
    client_id TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL,
    PRIMARY KEY (username, channel_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(username, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_drafts_channel ON drafts(channel_id, thread_id);
-- Scheduled messages (see store/schedules.rs): post into a channel/thread
-- as `owner` at `run_at` (the next due time); `schedule` is the JSON spec
-- (once / interval / cron, see schedule_spec.rs). thread_id 0 = top level. Fires are recorded per (schedule, due time) so a crash or repeated
-- tick can never post twice, and undelivered side effects replay on boot.
CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_id INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    run_at REAL NOT NULL,
    schedule TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    last_run_at REAL,
    last_error TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    created_by TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    via_agent TEXT,
    text_agent TEXT,
    last_due_at REAL
);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, run_at);
CREATE INDEX IF NOT EXISTS idx_schedules_channel ON schedules(channel_id, thread_id);
CREATE INDEX IF NOT EXISTS idx_schedules_owner ON schedules(owner);
CREATE TABLE IF NOT EXISTS schedule_fires (
    schedule_id TEXT NOT NULL,
    due_at REAL NOT NULL,
    message_id INTEGER,
    delivered INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    late_by REAL NOT NULL DEFAULT 0,
    UNIQUE (schedule_id, due_at)
);
-- Boot redelivery and hourly maintenance filter on these, not the unique key.
CREATE INDEX IF NOT EXISTS idx_schedule_fires_pending ON schedule_fires(delivered, created_at);
-- One row per finished schedule brought back to life (a re-armed one-off).
-- Revivals count toward the hourly creation limit alongside new schedules,
-- so a runaway turn can't recycle finished one-offs to post every tick.
CREATE TABLE IF NOT EXISTS schedule_revivals (
    owner TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedule_revivals_owner ON schedule_revivals(owner, at);
-- Fetched link-preview metadata (see unfurl.rs), keyed by exact URL: one
-- fetch per URL across all messages. Failures are cached too (ok = 0) so a
-- dead link is not retried per message; rows expire by fetched_at against
-- UNFURL_TTL_OK / UNFURL_TTL_ERR.
CREATE TABLE IF NOT EXISTS unfurl_cache (
    url TEXT PRIMARY KEY,
    ok INTEGER NOT NULL,
    meta TEXT NOT NULL,
    fetched_at REAL NOT NULL
);
-- Full-text index over message text (external content: rows live in
-- `messages`, the index holds only tokens). Porter stemming so "deploy"
-- finds "deployed"/"deployment". Kept in sync by the triggers below;
-- migrate() rebuilds it when it drifts (e.g. a database that predates it).
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text,
    content='messages',
    content_rowid='id',
    tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
END;
"#;

/// How long a successful unfurl row stays fresh (page metadata is stable).
pub const UNFURL_TTL_OK: f64 = 7.0 * 86_400.0;
/// Failures retry sooner — the page may have been down, not gone.
pub const UNFURL_TTL_ERR: f64 = 86_400.0;

/// Columns added after v1 shipped: CREATE TABLE IF NOT EXISTS won't alter
/// existing tables, so bolt them on when missing.
fn migrate(conn: &Connection) {
    let has_column = |table: &str, column: &str| -> bool {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        let found = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(Result::ok)
            .any(|c| c == column);
        found
    };
    if !has_column("agent_usage", "account") {
        // Legacy rows can contain a formatted fallback label. The bridges
        // republish usage; skip assigning those rows an account identity.
        conn.execute_batch(
            "BEGIN;
             DROP TABLE agent_usage;
             CREATE TABLE agent_usage (
                 agent_id TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL,
                 snapshot TEXT NOT NULL, captured_at REAL NOT NULL, updated_at REAL NOT NULL,
                 PRIMARY KEY (agent_id, account)
             );
             COMMIT;",
        ).unwrap();
    }
    for table in ["groups", "channels"] {
        if !has_column(table, "position") {
            conn.execute(
                &format!("ALTER TABLE {table} ADD COLUMN position INTEGER NOT NULL DEFAULT 0"),
                [],
            )
            .unwrap();
        }
        // Hidden = tucked away in the sidebar, not deleted.
        if !has_column(table, "hidden") {
            conn.execute(
                &format!("ALTER TABLE {table} ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0"),
                [],
            )
            .unwrap();
        }
    }
    // The agent that last wrote a schedule's text (None = no agent did).
    if !has_column("schedules", "text_agent") {
        conn.execute("ALTER TABLE schedules ADD COLUMN text_agent TEXT", []).unwrap();
    }
    // The due slot of the last post, so the posting floor can count from the
    // slot rather than from a fire that ran a tick late.
    if !has_column("schedules", "last_due_at") {
        conn.execute("ALTER TABLE schedules ADD COLUMN last_due_at REAL", []).unwrap();
    }
    // When a schedule finished (became done), for the Done list's order:
    // neither its last post (a cron can end long after it last posted) nor
    // its last change (any later write) says that. Rows already done before
    // the column existed take their last change, the best record there is.
    if !has_column("schedules", "finished_at") {
        conn.execute("ALTER TABLE schedules ADD COLUMN finished_at REAL", []).unwrap();
        conn.execute("UPDATE schedules SET finished_at = updated_at WHERE status = 'done'", []).unwrap();
    }
    if !has_column("channels", "kind") {
        conn.execute("ALTER TABLE channels ADD COLUMN kind TEXT NOT NULL DEFAULT 'channel'", []).unwrap();
    }
    if !has_column("channels", "dm_user_id") {
        conn.execute("ALTER TABLE channels ADD COLUMN dm_user_id TEXT", []).unwrap();
    }
    if !has_column("channels", "dm_agent_id") {
        conn.execute("ALTER TABLE channels ADD COLUMN dm_agent_id TEXT", []).unwrap();
    }
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_dm_pair ON channels(dm_user_id, dm_agent_id) WHERE kind = 'agent_dm'",
        [],
    ).unwrap();
    // Public groups: every signed-in user gets member-level access without a
    // membership row.
    if !has_column("groups", "is_public") {
        conn.execute(
            "ALTER TABLE groups ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .unwrap();
    }
    for column in ["has_avatar", "avatar_v"] {
        if !has_column("agents", column) {
            conn.execute(
                &format!("ALTER TABLE agents ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0"),
                [],
            )
            .unwrap();
        }
    }
    for column in ["tts_accent", "tts_voice_openai", "tts_voice_groq"] {
        if !has_column("agents", column) {
            conn.execute(
                &format!("ALTER TABLE agents ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"),
                [],
            )
            .unwrap();
        }
    }
    if !has_column("messages", "meta") {
        conn.execute("ALTER TABLE messages ADD COLUMN meta TEXT", []).unwrap();
    }
    if !has_column("messages", "seq") {
        conn.execute("ALTER TABLE messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0", []).unwrap();
    }
    conn.execute("UPDATE messages SET seq = id WHERE seq = 0", []).unwrap();
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_channel_seq ON messages(channel_id, seq)", []).unwrap();
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_thread_seq ON messages(thread_id, seq)", []).unwrap();
    conn.execute("CREATE INDEX IF NOT EXISTS idx_messages_seq ON messages(seq)", []).unwrap();
    conn.execute(
        &format!(
            "CREATE INDEX IF NOT EXISTS idx_messages_pending_approvals \
        ON messages(channel_id, thread_id, seq) WHERE {APPROVAL_PREDICATE}"
        ),
        [],
    )
    .unwrap();
    // Push tokens gained an owner when accounts landed; pre-account rows
    // start unowned ('') and are claimed by the boot migration.
    if !has_column("push_tokens", "username") {
        conn.execute(
            "ALTER TABLE push_tokens ADD COLUMN username TEXT NOT NULL DEFAULT ''",
            [],
        )
        .unwrap();
    }
    for (column, definition) in [
        ("action_context", "TEXT NOT NULL DEFAULT ''"),
        ("action_version", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !has_column("push_tokens", column) {
            conn.execute(&format!("ALTER TABLE push_tokens ADD COLUMN {column} {definition}"), []).unwrap();
        }
    }
    // A user-chosen display name for a thread; only meaningful on root rows
    // (thread_id IS NULL). NULL = fall back to the root message's first line.
    if !has_column("messages", "thread_alias") {
        conn.execute("ALTER TABLE messages ADD COLUMN thread_alias TEXT", []).unwrap();
    }
    // Thread-name search reads renamed roots only; a partial index keeps it
    // from scanning every message.
    conn.execute(
        &format!("CREATE INDEX IF NOT EXISTS idx_messages_named_threads ON messages(thread_id, id) WHERE {}", named_thread("")),
        [],
    )
    .unwrap();
    if !has_column("reactions", "reactor_type") {
        conn.execute("ALTER TABLE reactions ADD COLUMN reactor_type TEXT NOT NULL DEFAULT 'user'", []).unwrap();
    }
    if !has_column("reactions", "reactor_id") {
        conn.execute("ALTER TABLE reactions ADD COLUMN reactor_id TEXT NOT NULL DEFAULT ''", []).unwrap();
        conn.execute("UPDATE reactions SET reactor_id = username", []).unwrap();
        conn.execute("UPDATE reactions SET reactor_type = 'agent', reactor_id = \
            (SELECT id FROM agents WHERE agents.name = reactions.username) \
            WHERE NOT EXISTS (SELECT 1 FROM users WHERE users.username = reactions.username) \
            AND (SELECT COUNT(*) FROM agents WHERE agents.name = reactions.username) = 1", []).unwrap();
    }
    // Databases that predate the FTS index get it created empty by SCHEMA —
    // the triggers only cover writes from then on, so the existing history
    // needs a one-time backfill. Row counts can't detect this (a bare scan of
    // an external-content FTS table reads through to `messages`, so the
    // counts always agree even when the index is empty); use the schema
    // version marker instead.
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if version < 1 {
        conn.execute("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')", [])
            .unwrap();
        conn.execute("PRAGMA user_version = 1", []).unwrap();
    }
}

pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

pub fn slugify(name: &str) -> String {
    let lowered = name.to_lowercase();
    let mapped: String = lowered
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();
    mapped
        .split('-')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn new_id(name: &str) -> String {
    let slug: String = slugify(name).chars().take(32).collect();
    let n: u16 = rand::random();
    format!("{}-{:04x}", slug, n)
}

pub fn new_token() -> String {
    let bytes: [u8; 16] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Build a safe FTS5 MATCH expression from raw user input. Double-quoted runs
/// stay exact phrases; bare words become quoted terms with the last one a
/// prefix (`"agor"*`) so search-as-you-type works. Quoting every term means
/// user input can never be parsed as FTS5 syntax (`AND`, `-`, `:` …), so an
/// arbitrary query string can't error the index.
pub fn fts_query(raw: &str) -> Option<String> {
    let mut terms: Vec<(String, bool)> = Vec::new(); // (term, is_phrase)
    let mut cur = String::new();
    let mut in_phrase = false;
    let flush = |cur: &mut String, terms: &mut Vec<(String, bool)>, phrase: bool| {
        let t: String = cur.chars().filter(|c| *c != '"').collect();
        if !t.trim().is_empty() {
            terms.push((t.trim().to_string(), phrase));
        }
        cur.clear();
    };
    for ch in raw.chars() {
        match ch {
            '"' => {
                flush(&mut cur, &mut terms, in_phrase);
                in_phrase = !in_phrase;
            }
            c if c.is_whitespace() && !in_phrase => flush(&mut cur, &mut terms, false),
            c => cur.push(c),
        }
    }
    flush(&mut cur, &mut terms, in_phrase);
    if terms.is_empty() {
        return None;
    }
    let last = terms.len() - 1;
    Some(
        terms
            .iter()
            .enumerate()
            .map(|(i, (t, phrase))| {
                if !phrase && i == last {
                    format!("\"{t}\"*")
                } else {
                    format!("\"{t}\"")
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// OR-of-terms MATCH expression for recall-oriented retrieval (AI answers):
/// every word matches independently, bm25 ranks messages hitting more of
/// them higher. Same quoting rule as [`fts_query`], so input is never syntax.
pub fn fts_query_any(raw: &str) -> Option<String> {
    let terms: Vec<String> = raw
        .split_whitespace()
        .map(|w| w.chars().filter(|c| *c != '"').collect::<String>())
        .filter(|w| !w.trim().is_empty())
        .map(|w| format!("\"{}\"", w.trim()))
        .collect();
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" OR "))
    }
}

/// SQL predicate selecting one attachment *kind*, or
/// `None` for an unknown value (which means "any attachment"). Keeps the mime
/// buckets the search UIs expose in one place.
fn file_kind_predicate(kind: &str, alias: &str) -> Option<String> {
    Some(match kind {
        "image" => format!("{alias}.mime LIKE 'image/%'"),
        "video" => format!("{alias}.mime LIKE 'video/%'"),
        "audio" => format!("{alias}.mime LIKE 'audio/%'"),
        "pdf" => format!("{alias}.mime = 'application/pdf'"),
        // Everything a person would call a "document".
        "doc" => format!("({alias}.mime = 'application/pdf' OR {alias}.mime LIKE 'application/vnd.%' \
                   OR {alias}.mime LIKE 'application/msword%' OR {alias}.mime LIKE 'text/%')"),
        _ => return None,
    })
}

/// A renamed message (only thread roots take a name), as
/// `idx_messages_named_threads` and [`Store::search_threads`] both spell it
/// (`t` = the table prefix, "" for the index). SQLite only uses a partial
/// index when the query repeats its WHERE terms.
fn named_thread(t: &str) -> String {
    format!("{t}thread_alias IS NOT NULL AND {t}thread_alias != ''")
}

/// `%…%` LIKE pattern with the wildcards in the user's input neutralized.
fn like_pattern(raw: &str) -> String {
    let escaped: String = raw
        .chars()
        .flat_map(|c| match c {
            '\\' | '%' | '_' => vec!['\\', c],
            c => vec![c],
        })
        .collect();
    format!("%{escaped}%")
}

/// Whether user `?{param}` may read channel `c` (in group `g`) in search: their
/// own agent DMs, public groups' channels, and channels of groups they belong
/// to (whole group or that channel). Message and thread search share it so
/// their visibility can't drift apart.
fn user_sees_channel(param: usize) -> String {
    format!(
        "((c.kind = 'agent_dm' AND c.dm_user_id = ?{param}) OR (c.kind != 'agent_dm' AND (g.is_public = 1 OR EXISTS ( \
           SELECT 1 FROM memberships mu WHERE mu.member_type = 'user' AND mu.member_id = ?{param} \
           AND mu.group_id = c.group_id AND (mu.channel_id = '' OR mu.channel_id = c.id)))))"
    )
}

/// Narrows channel and group name hits to a search's scope (both unset:
/// everywhere).
#[derive(Clone, Copy, Debug, Default)]
pub struct NameScope<'a> {
    pub channel_id: Option<&'a str>,
    pub group_id: Option<&'a str>,
}

/// A channel's latest message seq (NULL when it has none), the activity order
/// of channel and group name hits: one `idx_messages_channel_seq` lookup per
/// channel rather than a scan.
fn last_seq_in(channel: &str) -> String {
    format!("(SELECT MAX(seq) FROM messages WHERE channel_id = {channel})")
}

/// A SQL string and its positional parameters.
type SqlWithParams = (String, Vec<Box<dyn rusqlite::ToSql>>);

/// The SELECT/FROM/WHERE of a message search (no ORDER BY or LIMIT) and its
/// parameters, shared by the page and its count so they can't disagree.
/// `None` when there is nothing to match on: no usable text query and no
/// attachment filter.
#[allow(clippy::too_many_arguments)]
fn message_search_sql(
    query: &str,
    match_any: bool,
    channel_id: Option<&str>,
    group_id: Option<&str>,
    author: Option<&str>,
    agent_id: Option<&str>,
    user: Option<&str>,
    has_files: bool,
    file_type: Option<&str>,
    count_only: bool,
) -> Option<SqlWithParams> {
    let want_attach = has_files || file_type.is_some();
    let fts = if query.trim().is_empty() {
        None
    } else if match_any {
        fts_query_any(query)
    } else {
        fts_query(query)
    };
    // Nothing to match on: no usable text query and no attachment filter.
    if fts.is_none() && !want_attach {
        return None;
    }

    // The attachment filter, when asked for, restricts to messages with a
    // file (optionally of one kind). An unknown `file_type` falls back to
    // "any attachment" rather than matching nothing.
    let attach_clause = if want_attach {
        let kind = file_type.and_then(|kind| file_kind_predicate(kind, "ff"));
        let extra = kind.map(|k| format!(" AND {k}")).unwrap_or_default();
        format!(" AND EXISTS (SELECT 1 FROM files ff WHERE ff.message_id = m.id{extra})")
    } else {
        String::new()
    };

    let mut p: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let mut sql;
    if let Some(fts) = fts {
        // Drive off the union of text hits (FTS) and filename hits
        // (LIKE), then hang the ranked snippet off the text side.
        p.push(Box::new(fts)); // ?1, used by both the union and `th`
        p.push(Box::new(like_pattern(query))); // ?2
        // A count needs only the hits and what scopes them: no ranking or
        // snippet side (`th`), which is most of a page's cost.
        let (cols, ranked) = if count_only {
            ("m.id", "")
        } else {
            (
                "m.id, m.seq, m.channel_id, m.thread_id, m.author_type, m.author_id, \
                 m.author_name, m.text, m.ts, m.meta, \
                 c.name, c.group_id, COALESCE(g.name, ''), COALESCE(th.snip, ''), c.kind",
                " LEFT JOIN (SELECT messages_fts.rowid AS mid, rank AS score, \
                   snippet(messages_fts, 0, char(1), char(2), '…', 16) AS snip \
                   FROM messages_fts WHERE messages_fts MATCH ?1) th ON th.mid = m.id",
            )
        };
        sql = format!(
            "SELECT {cols} \
             FROM (SELECT rowid AS mid FROM messages_fts WHERE messages_fts MATCH ?1 \
                   UNION \
                   SELECT message_id AS mid FROM files WHERE filename LIKE ?2 ESCAPE '\\') hits \
             JOIN messages m ON m.id = hits.mid \
             JOIN channels c ON c.id = m.channel_id \
             LEFT JOIN groups g ON g.id = c.group_id{ranked} \
             WHERE 1=1",
        );
    } else {
        // Browse mode: no query, just messages carrying attachments.
        let cols = if count_only {
            "m.id"
        } else {
            "m.id, m.seq, m.channel_id, m.thread_id, m.author_type, m.author_id, \
             m.author_name, m.text, m.ts, m.meta, \
             c.name, c.group_id, COALESCE(g.name, ''), '', c.kind"
        };
        sql = format!(
            "SELECT {cols} \
             FROM messages m \
             JOIN channels c ON c.id = m.channel_id \
             LEFT JOIN groups g ON g.id = c.group_id \
             WHERE 1=1",
        );
    }
    sql.push_str(&attach_clause);
    if let Some(cid) = channel_id {
        sql.push_str(&format!(" AND m.channel_id = ?{}", p.len() + 1));
        p.push(Box::new(cid.to_string()));
    }
    if let Some(gid) = group_id {
        if gid == DM_GROUP_ID {
            sql.push_str(" AND c.kind = 'agent_dm'");
        } else {
            sql.push_str(&format!(" AND c.group_id = ?{}", p.len() + 1));
            p.push(Box::new(gid.to_string()));
        }
    }
    if let Some(a) = author {
        let i = p.len() + 1;
        sql.push_str(&format!(" AND (m.author_id = ?{i} OR m.author_name = ?{i})"));
        p.push(Box::new(a.to_string()));
    }
    if let Some(agent) = agent_id {
        let i = p.len() + 1;
        sql.push_str(&format!(
            " AND ((c.kind = 'agent_dm' AND c.dm_agent_id = ?{i} AND EXISTS ( \
                 SELECT 1 FROM users du WHERE du.username = c.dm_user_id AND du.disabled = 0 AND ( \
                   du.instance_role = 'admin' OR EXISTS (SELECT 1 FROM agent_dm_policies dp WHERE dp.agent_id = c.dm_agent_id AND dp.is_public = 1) OR \
                   EXISTS (SELECT 1 FROM agent_dm_grants dg WHERE dg.agent_id = c.dm_agent_id AND dg.username = c.dm_user_id)))) \
               OR EXISTS (SELECT 1 FROM memberships ms \
               WHERE ms.member_type = 'agent' AND ms.member_id = ?{i} \
               AND ms.group_id = c.group_id \
               AND (ms.channel_id = '' OR ms.channel_id = m.channel_id)))"
        ));
        p.push(Box::new(agent.to_string()));
    }
    // User visibility mirrors the UI: public channels stay visible;
    // private channels require whole-group or matching channel scope.
    if let Some(username) = user {
        sql.push_str(&format!(" AND {}", user_sees_channel(p.len() + 1)));
        p.push(Box::new(username.to_string()));
    } else {
        sql.push_str(" AND c.kind != 'agent_dm'");
    }
    Some((sql, p))
}

/// [`Store::search_threads`]'s count query, its page query (ordered, no
/// LIMIT) and their shared parameters.
fn thread_search_sql(
    query: &str,
    channel_id: Option<&str>,
    group_id: Option<&str>,
    user: Option<&str>,
    dm_owner: Option<&str>,
) -> (String, String, Vec<Box<dyn rusqlite::ToSql>>) {
    let mut p: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(like_pattern(query))];
    let mut filter = format!(
        "WHERE m.thread_id IS NULL AND {} AND m.thread_alias LIKE ?1 ESCAPE '\\'",
        named_thread("m."),
    );
    if let Some(cid) = channel_id {
        filter.push_str(&format!(" AND m.channel_id = ?{}", p.len() + 1));
        p.push(Box::new(cid.to_string()));
    }
    if let Some(gid) = group_id {
        if gid == DM_GROUP_ID {
            filter.push_str(" AND c.kind = 'agent_dm'");
        } else {
            filter.push_str(&format!(" AND c.group_id = ?{}", p.len() + 1));
            p.push(Box::new(gid.to_string()));
        }
    }
    match (user, dm_owner) {
        (Some(username), _) => {
            filter.push_str(&format!(" AND {}", user_sees_channel(p.len() + 1)));
            p.push(Box::new(username.to_string()));
        }
        (None, Some(owner)) => {
            filter.push_str(&format!(" AND (c.kind != 'agent_dm' OR c.dm_user_id = ?{})", p.len() + 1));
            p.push(Box::new(owner.to_string()));
        }
        (None, None) => filter.push_str(" AND c.kind != 'agent_dm'"),
    }
    let from = "FROM messages m JOIN channels c ON c.id = m.channel_id LEFT JOIN groups g ON g.id = c.group_id";
    let count = format!("SELECT COUNT(*) {from} {filter}");
    // One grouped join over each hit's replies (via the thread index)
    // rather than a subquery per reply aggregate.
    let page = format!(
        "SELECT m.id, m.channel_id, m.thread_alias, c.name, c.group_id, COALESCE(g.name, ''), c.kind, \
           COUNT(r.id), COALESCE(MAX(r.ts), m.ts), COALESCE(MAX(r.seq), m.seq) AS last_seq \
         {from} LEFT JOIN messages r ON r.thread_id = m.id {filter} \
         GROUP BY m.id ORDER BY last_seq DESC, m.id DESC"
    );
    (count, page, p)
}

fn message_row(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<Value> {
    let meta_raw: Option<String> = row.get(offset + 9)?;
    let meta = meta_raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    Ok(json!({
        "id": row.get::<_, i64>(offset)?,
        "seq": row.get::<_, i64>(offset + 1)?,
        "channel_id": row.get::<_, String>(offset + 2)?,
        "thread_id": row.get::<_, Option<i64>>(offset + 3)?,
        "author_type": row.get::<_, String>(offset + 4)?,
        "author_id": row.get::<_, String>(offset + 5)?,
        "author_name": row.get::<_, Option<String>>(offset + 6)?,
        "text": row.get::<_, String>(offset + 7)?,
        "ts": row.get::<_, f64>(offset + 8)?,
        "meta": meta,
    }))
}

const MSG_COLS: &str =
    "id, seq, channel_id, thread_id, author_type, author_id, author_name, text, ts, meta";

// Keep the index and its queries on the same predicate. The CASE protects
// writes when an older row contains malformed JSON metadata.
const APPROVAL_PREDICATE: &str = "CASE WHEN json_valid(meta) THEN \
    author_type = 'agent' AND json_extract(meta, '$.approval_inbox') = 1 AND ( \
      (json_type(meta, '$.options') = 'array' AND json_array_length(meta, '$.options') > 0 AND json_extract(meta, '$.resolved') IS NULL) OR \
      (json_type(meta, '$.form') = 'object' AND json_extract(meta, '$.form_submitted') IS NULL) OR \
      (json_type(meta, '$.table') = 'object' AND json_extract(meta, '$.table_submitted') IS NULL) \
    ) ELSE 0 END";

const USER_COLS: &str =
    "username, display_name, email, instance_role, created_at, disabled, session_version";

fn user_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "username": row.get::<_, String>(0)?,
        "display_name": row.get::<_, String>(1)?,
        "email": row.get::<_, Option<String>>(2)?,
        "instance_role": row.get::<_, String>(3)?,
        "created_at": row.get::<_, f64>(4)?,
        "disabled": row.get::<_, i64>(5)? != 0,
        "session_version": row.get::<_, i64>(6)?,
    }))
}

/// An uploaded attachment on its way into `add_message`.
pub struct NewAttachment {
    pub filename: String,
    pub mime: String,
    pub data: Vec<u8>,
}

pub struct Store {
    conn: Mutex<Connection>,
    pub files_dir: PathBuf,
    /// (channel_id, thread_id, owner) of schedules removed as a side effect
    /// of deleting a channel, group, thread or user; the hub drains this to
    /// tell open schedule lists (see `Hub::flush_schedule_cascades`).
    schedule_cascades: Mutex<Vec<(String, i64, String)>>,
}

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        // WAL + synchronous=NORMAL: commits stop paying a full journal fsync,
        // which on network-attached volumes (Railway) can stall for seconds
        // while every other request queues behind the connection mutex.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(SCHEMA)?;
        migrate(&conn);
        Ok(Self {
            conn: Mutex::new(conn),
            files_dir: path.parent().unwrap_or(Path::new(".")).join("agora_files"),
            schedule_cascades: Mutex::new(Vec::new()),
        })
    }

    pub fn open_in_memory() -> anyhow::Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(SCHEMA)?;
        migrate(&conn);
        Ok(Self {
            conn: Mutex::new(conn),
            files_dir: std::env::temp_dir().join("agora_files_test"),
            schedule_cascades: Mutex::new(Vec::new()),
        })
    }

    /// Consistent snapshot of the live database into `dest` (SQLite online
    /// backup — safe while the server keeps writing).
    pub fn backup_to(&self, dest: &Path) -> anyhow::Result<()> {
        let conn = self.conn.lock().unwrap();
        let mut dst = Connection::open(dest)?;
        let backup = rusqlite::backup::Backup::new(&conn, &mut dst)?;
        backup.run_to_completion(256, std::time::Duration::from_millis(2), None)?;
        Ok(())
    }

    /// Row counts for the export manifest.
    pub fn counts(&self) -> Value {
        let conn = self.conn.lock().unwrap();
        let count = |table: &str| -> i64 {
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap_or(0)
        };
        json!({
            "groups": count("groups"),
            "channels": count("channels"),
            "messages": count("messages"),
            "files": count("files"),
        })
    }

    // ------------------------------------------------------------- groups

    pub fn create_group(&self, name: &str, description: &str, created_by: Option<&str>) -> Value {
        let gid = new_id(name);
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO groups (id, name, description, created_by, created_at, position) \
                 VALUES (?1, ?2, ?3, ?4, ?5, \
                   (SELECT COALESCE(MAX(position), 0) + 1 FROM groups))",
                params![gid, name, description, created_by, now()],
            )
            .unwrap();
            if let Some(user) = created_by {
                insert_member(&conn, &gid, None, "user", user, "admin");
            }
        }
        self.group(&gid).unwrap_or(Value::Null)
    }

    pub fn group(&self, group_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, name, description, created_by, created_at, hidden, is_public FROM groups WHERE id = ?1",
            params![group_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?,
                    "description": r.get::<_, String>(2)?,
                    "created_by": r.get::<_, Option<String>>(3)?,
                    "created_at": r.get::<_, f64>(4)?,
                    "hidden": r.get::<_, i64>(5)? != 0,
                    "is_public": r.get::<_, i64>(6)? != 0,
                }))
            },
        )
        .ok()
    }

    pub fn list_groups(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, description, created_by, created_at, hidden, is_public FROM groups ORDER BY position, name",
            )
            .unwrap();
        stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)?,
                "description": r.get::<_, String>(2)?,
                "created_by": r.get::<_, Option<String>>(3)?,
                "created_at": r.get::<_, f64>(4)?,
                "hidden": r.get::<_, i64>(5)? != 0,
                "is_public": r.get::<_, i64>(6)? != 0,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    /// Tuck a group away in (or restore it to) the sidebar. Purely
    /// presentational — members, messages, and agent fan-out are untouched.
    pub fn set_group_hidden(&self, group_id: &str, hidden: bool) -> Option<Value> {
        {
            let conn = self.conn.lock().unwrap();
            let changed = conn
                .execute(
                    "UPDATE groups SET hidden = ?1 WHERE id = ?2",
                    params![hidden as i64, group_id],
                )
                .unwrap();
            if changed == 0 {
                return None;
            }
        }
        self.group(group_id)
    }

    /// Open a group to every signed-in user (or make it members-only again).
    /// Access-level change only — membership rows and group-admin roles are
    /// untouched.
    pub fn set_group_public(&self, group_id: &str, is_public: bool) -> Option<Value> {
        {
            let conn = self.conn.lock().unwrap();
            let changed = conn
                .execute(
                    "UPDATE groups SET is_public = ?1 WHERE id = ?2",
                    params![is_public as i64, group_id],
                )
                .unwrap();
            if changed == 0 {
                return None;
            }
        }
        self.group(group_id)
    }

    pub fn delete_group(&self, group_id: &str) -> bool {
        let file_ids;
        let deleted;
        {
            let conn = self.conn.lock().unwrap();
            let channel_ids: Vec<String> = {
                let mut stmt = conn
                    .prepare("SELECT id FROM channels WHERE group_id = ?1")
                    .unwrap();
                stmt.query_map(params![group_id], |r| r.get::<_, String>(0))
                    .unwrap()
                    .filter_map(Result::ok)
                    .collect()
            };
            deleted = conn
                .execute("DELETE FROM groups WHERE id = ?1", params![group_id])
                .unwrap()
                > 0;
            conn.execute("DELETE FROM drafts WHERE channel_id IN (SELECT id FROM channels WHERE group_id = ?1)", params![group_id]).unwrap();
            self.note_schedule_cascade(schedules::delete_schedules_where(&conn, "channel_id IN (SELECT id FROM channels WHERE group_id = ?1)", params![group_id]));
            conn.execute("DELETE FROM channels WHERE group_id = ?1", params![group_id]).unwrap();
            conn.execute("DELETE FROM memberships WHERE group_id = ?1", params![group_id]).unwrap();
            conn.execute("DELETE FROM message_templates WHERE group_id = ?1", params![group_id]).unwrap();
            file_ids = if channel_ids.is_empty() {
                Vec::new()
            } else {
                let placeholders = vec!["?"; channel_ids.len()].join(",");
                let ids: Vec<String> = {
                    let mut stmt = conn
                        .prepare(&format!("SELECT id FROM files WHERE channel_id IN ({placeholders})"))
                        .unwrap();
                    stmt.query_map(params_from_iter(channel_ids.iter()), |r| r.get::<_, String>(0))
                        .unwrap()
                        .filter_map(Result::ok)
                        .collect()
                };
                for cid in &channel_ids {
                    delete_thread_reads_for_channel(&conn, cid);
                }
                for table in
                    ["messages", "pins", "stars", "reactions", "files", "reads", "mentions"]
                {
                    conn.execute(
                        &format!("DELETE FROM {table} WHERE channel_id IN ({placeholders})"),
                        params_from_iter(channel_ids.iter()),
                    )
                    .unwrap();
                }
                ids
            };
        }
        self.unlink_files(&file_ids);
        deleted
    }

    // ----------------------------------------------------- message templates

    /// Oldest first: the picker's order must not shuffle when a template is
    /// edited, so it keys off creation, never `updated_at`.
    pub fn message_templates(&self, username: &str, group_id: &str) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, label, text, created_at, updated_at FROM message_templates \
                 WHERE username = ?1 AND group_id = ?2 ORDER BY created_at ASC, id ASC",
            )
            .unwrap();
        stmt.query_map(params![username, group_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "group_id": group_id,
                "label": r.get::<_, String>(1)?,
                "text": r.get::<_, String>(2)?,
                "created_at": r.get::<_, f64>(3)?,
                "updated_at": r.get::<_, f64>(4)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn create_message_template(
        &self,
        username: &str,
        group_id: &str,
        label: &str,
        text: &str,
        max_count: i64,
    ) -> Result<Option<Value>, rusqlite::Error> {
        // Labels are free text, so they can slugify to nothing (emoji-only);
        // fall back so the id never degenerates to a bare random suffix.
        let seed = if slugify(label).is_empty() { "template" } else { label };
        let ts = now();
        let conn = self.conn.lock().unwrap();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM message_templates WHERE username = ?1 AND group_id = ?2",
            params![username, group_id],
            |r| r.get(0),
        )?;
        if count >= max_count {
            return Ok(None);
        }
        // Human labels repeat heavily and new_id has a short random suffix.
        // Retry the only expected constraint failure instead of dropping the
        // HTTP connection on an unlucky id collision.
        let mut inserted = None;
        for _ in 0..3 {
            let id = new_id(seed);
            match conn.execute(
                "INSERT INTO message_templates \
                 (id, username, group_id, label, text, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![id, username, group_id, label, text, ts],
            ) {
                Ok(_) => {
                    inserted = Some(id);
                    break;
                }
                Err(rusqlite::Error::SqliteFailure(e, _))
                    if e.code == ErrorCode::ConstraintViolation => continue,
                Err(e) => return Err(e),
            }
        }
        let Some(id) = inserted else {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT),
                Some("message template id collided after three attempts".into()),
            ));
        };
        Ok(Some(json!({"id": id, "group_id": group_id, "label": label, "text": text,
               "created_at": ts, "updated_at": ts})))
    }

    /// `None` when the row is not this user's template in this group — the
    /// owner check lives in the WHERE clause, so a mismatch is a plain miss.
    pub fn update_message_template(
        &self,
        id: &str,
        username: &str,
        group_id: &str,
        label: &str,
        text: &str,
    ) -> Option<Value> {
        let ts = now();
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
                "UPDATE message_templates SET label = ?4, text = ?5, updated_at = ?6 \
                 WHERE id = ?1 AND username = ?2 AND group_id = ?3",
                params![id, username, group_id, label, text, ts],
            )
            .unwrap()
            > 0;
        if !changed {
            return None;
        }
        conn.query_row(
            "SELECT created_at FROM message_templates \
             WHERE id = ?1 AND username = ?2 AND group_id = ?3",
            params![id, username, group_id],
            |r| r.get::<_, f64>(0),
        )
        .ok()
        .map(|created_at| json!({
            "id": id, "group_id": group_id, "label": label, "text": text,
            "created_at": created_at, "updated_at": ts,
        }))
    }

    pub fn delete_message_template(&self, id: &str, username: &str, group_id: &str) -> bool {
        self.conn
            .lock()
            .unwrap()
            .execute(
                "DELETE FROM message_templates WHERE id = ?1 AND username = ?2 AND group_id = ?3",
                params![id, username, group_id],
            )
            .unwrap()
            > 0
    }

    pub fn message_template_label(
        &self,
        id: &str,
        username: &str,
        group_id: &str,
    ) -> Option<String> {
        self.conn.lock().unwrap().query_row(
            "SELECT label FROM message_templates WHERE id = ?1 AND username = ?2 AND group_id = ?3",
            params![id, username, group_id],
            |r| r.get(0),
        ).ok()
    }

    // ------------------------------------------------------------- channels

    pub fn create_channel(&self, group_id: &str, name: &str, topic: &str) -> Value {
        let cid = new_id(name);
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO channels (id, group_id, name, topic, created_at, position) \
                 VALUES (?1, ?2, ?3, ?4, ?5, \
                   (SELECT COALESCE(MAX(position), 0) + 1 FROM channels WHERE group_id = ?2))",
                params![cid, group_id, name, topic, now()],
            )
            .unwrap();
        }
        self.channel(&cid).unwrap_or(Value::Null)
    }

    /// Rename a channel, set its topic, and/or toggle its hidden flag
    /// (None = leave unchanged).
    pub fn update_channel(
        &self,
        channel_id: &str,
        name: Option<&str>,
        topic: Option<&str>,
        hidden: Option<bool>,
    ) -> Option<Value> {
        {
            let conn = self.conn.lock().unwrap();
            if let Some(n) = name {
                conn.execute(
                    "UPDATE channels SET name = ?1 WHERE id = ?2",
                    params![n, channel_id],
                )
                .unwrap();
            }
            if let Some(t) = topic {
                conn.execute(
                    "UPDATE channels SET topic = ?1 WHERE id = ?2",
                    params![t, channel_id],
                )
                .unwrap();
            }
            if let Some(h) = hidden {
                conn.execute(
                    "UPDATE channels SET hidden = ?1 WHERE id = ?2",
                    params![h as i64, channel_id],
                )
                .unwrap();
            }
        }
        self.channel(channel_id)
    }

    /// Give a thread a display alias (Some = set, None = clear back to the
    /// root message's first line). Returns the updated root message, or None
    /// if `thread_id` isn't a real thread root (a top-level message).
    pub fn rename_thread(&self, thread_id: i64, alias: Option<&str>) -> Option<Value> {
        {
            let conn = self.conn.lock().unwrap();
            let is_root = conn
                .query_row(
                    "SELECT 1 FROM messages WHERE id = ?1 AND thread_id IS NULL",
                    params![thread_id],
                    |_| Ok(()),
                )
                .is_ok();
            if !is_root {
                return None;
            }
            conn.execute(
                "UPDATE messages SET thread_alias = ?1 WHERE id = ?2",
                params![alias, thread_id],
            )
            .unwrap();
        }
        self.message(thread_id)
    }

    /// Persist a manual order: each id's position becomes its array index.
    /// Ids not listed keep their old position (they sort after by name).
    pub fn reorder_groups(&self, ids: &[String]) {
        let conn = self.conn.lock().unwrap();
        for (i, id) in ids.iter().enumerate() {
            conn.execute(
                "UPDATE groups SET position = ?1 WHERE id = ?2",
                params![i as i64 + 1, id],
            )
            .unwrap();
        }
    }

    pub fn reorder_channels(&self, group_id: &str, ids: &[String]) {
        let conn = self.conn.lock().unwrap();
        for (i, id) in ids.iter().enumerate() {
            conn.execute(
                "UPDATE channels SET position = ?1 WHERE id = ?2 AND group_id = ?3",
                params![i as i64 + 1, id, group_id],
            )
            .unwrap();
        }
    }

    // ------------------------------------------------------------- user prefs

    /// One user's sidebar prefs for a kind ('group'/'channel'):
    /// item_id -> (hidden, manual position).
    pub fn user_prefs(&self, username: &str, kind: &str) -> HashMap<String, (bool, Option<i64>)> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT item_id, hidden, position FROM user_prefs \
                 WHERE username = ?1 AND kind = ?2",
            )
            .unwrap();
        stmt.query_map(params![username, kind], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, i64>(1)? != 0, r.get::<_, Option<i64>>(2)?),
            ))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    /// Hide (or restore) one group/channel for one user. Purely personal
    /// presentation — everyone else's sidebar is untouched.
    pub fn set_pref_hidden(&self, username: &str, kind: &str, item_id: &str, hidden: bool) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO user_prefs (username, kind, item_id, hidden) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(username, kind, item_id) DO UPDATE SET hidden = excluded.hidden",
            params![username, kind, item_id, hidden as i64],
        )
        .unwrap();
    }

    /// Persist one user's manual order: each id's position becomes its array
    /// index. Items without a position sort after, by name.
    pub fn set_pref_positions(&self, username: &str, kind: &str, ids: &[String]) {
        let conn = self.conn.lock().unwrap();
        for (i, id) in ids.iter().enumerate() {
            conn.execute(
                "INSERT INTO user_prefs (username, kind, item_id, position) \
                 VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT(username, kind, item_id) DO UPDATE SET position = excluded.position",
                params![username, kind, id, i as i64 + 1],
            )
            .unwrap();
        }
    }

    /// One-time copy of the legacy instance-global `hidden`/`position`
    /// columns into per-user pref rows for `username` (the migrated
    /// single-user admin). No-op once the user has any pref rows, so it is
    /// safe to call on every boot.
    pub fn seed_prefs_from_globals(&self, username: &str) {
        let conn = self.conn.lock().unwrap();
        let has_prefs = conn
            .query_row(
                "SELECT 1 FROM user_prefs WHERE username = ?1 LIMIT 1",
                params![username],
                |_| Ok(()),
            )
            .is_ok();
        if has_prefs {
            return;
        }
        conn.execute(
            "INSERT INTO user_prefs (username, kind, item_id, hidden, position) \
             SELECT ?1, 'group', id, hidden, NULLIF(position, 0) FROM groups \
             WHERE hidden != 0 OR position != 0",
            params![username],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO user_prefs (username, kind, item_id, hidden, position) \
             SELECT ?1, 'channel', id, hidden, NULLIF(position, 0) FROM channels \
             WHERE hidden != 0 OR position != 0",
            params![username],
        )
        .unwrap();
    }

    pub fn channel(&self, channel_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, group_id, name, topic, created_at, hidden, kind, dm_user_id, dm_agent_id FROM channels WHERE id = ?1",
            params![channel_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "group_id": r.get::<_, String>(1)?,
                    "name": r.get::<_, String>(2)?, "topic": r.get::<_, String>(3)?,
                    "created_at": r.get::<_, f64>(4)?,
                    "hidden": r.get::<_, i64>(5)? != 0,
                    "kind": r.get::<_, String>(6)?,
                    "dm_user_id": r.get::<_, Option<String>>(7)?,
                    "dm_agent_id": r.get::<_, Option<String>>(8)?,
                }))
            },
        )
        .ok()
    }

    pub fn group_channels(&self, group_id: &str) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, group_id, name, topic, created_at, hidden FROM channels \
                 WHERE group_id = ?1 ORDER BY position, name",
            )
            .unwrap();
        stmt.query_map(params![group_id], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "group_id": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?, "topic": r.get::<_, String>(3)?,
                "created_at": r.get::<_, f64>(4)?,
                "hidden": r.get::<_, i64>(5)? != 0,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn open_agent_dm(&self, username: &str, agent_id: &str, agent_name: &str) -> Value {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO channels (id, group_id, name, topic, created_at, kind, dm_user_id, dm_agent_id) \
             VALUES (?1, '', ?2, '', ?3, 'agent_dm', ?4, ?5) \
             ON CONFLICT(dm_user_id, dm_agent_id) WHERE kind = 'agent_dm' DO NOTHING",
            params![new_id(agent_name), agent_name, now(), username, agent_id],
        ).unwrap();
        let id: String = conn.query_row(
            "SELECT id FROM channels WHERE kind = 'agent_dm' AND dm_user_id = ?1 AND dm_agent_id = ?2",
            params![username, agent_id], |r| r.get(0),
        ).unwrap();
        drop(conn);
        self.channel(&id).unwrap_or(Value::Null)
    }

    pub fn agent_dms_for_user(&self, username: &str) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.id, c.dm_agent_id, a.name, a.last_seen, \
                    COALESCE((SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id AND m.thread_id IS NULL \
                      AND m.id > COALESCE((SELECT last_read_id FROM reads WHERE username = ?1 AND channel_id = c.id), 0) \
                      AND NOT (m.author_type = 'user' AND m.author_id = ?1)), 0) \
             FROM channels c LEFT JOIN agents a ON a.id = c.dm_agent_id \
             WHERE c.kind = 'agent_dm' AND c.dm_user_id = ?1 ORDER BY a.name"
        ).unwrap();
        stmt.query_map(params![username], |r| Ok(json!({
            "channel_id": r.get::<_, String>(0)?, "agent_id": r.get::<_, String>(1)?,
            "agent_name": r.get::<_, Option<String>>(2)?.unwrap_or_else(|| "Unknown agent".into()),
            "last_seen": r.get::<_, Option<f64>>(3)?.unwrap_or(0.0), "unread": r.get::<_, i64>(4)?,
        }))).unwrap().filter_map(Result::ok).collect()
    }

    pub fn agent_dm_policy(&self, agent_id: &str) -> Value {
        let conn = self.conn.lock().unwrap();
        let public = conn.query_row("SELECT is_public FROM agent_dm_policies WHERE agent_id = ?1",
            params![agent_id], |r| r.get::<_, i64>(0)).unwrap_or(0) != 0;
        let mut stmt = conn.prepare("SELECT username FROM agent_dm_grants WHERE agent_id = ?1 ORDER BY username").unwrap();
        let grants: Vec<String> = stmt.query_map(params![agent_id], |r| r.get(0)).unwrap().filter_map(Result::ok).collect();
        json!({"agent_id": agent_id, "is_public": public, "grants": grants})
    }

    pub fn set_agent_dm_policy(&self, agent_id: &str, public: bool, grants: &[String]) {
        let conn = self.conn.lock().unwrap();
        conn.execute("INSERT INTO agent_dm_policies(agent_id, is_public, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(agent_id) DO UPDATE SET is_public=excluded.is_public, updated_at=excluded.updated_at",
            params![agent_id, public as i64, now()]).unwrap();
        conn.execute("DELETE FROM agent_dm_grants WHERE agent_id = ?1", params![agent_id]).unwrap();
        for user in grants {
            conn.execute("INSERT INTO agent_dm_grants(agent_id, username, granted_at) \
                 SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM users WHERE username = ?2 AND disabled = 0)",
                params![agent_id, user, now()]).unwrap();
        }
    }

    pub fn user_can_start_agent_dm(&self, username: &str, agent_id: &str) -> bool {
        self.conn.lock().unwrap().query_row(
            "SELECT 1 FROM agents a JOIN users u ON u.username = ?1 AND u.disabled = 0 WHERE a.id = ?2 AND ( \
               u.instance_role = 'admin' OR \
               EXISTS (SELECT 1 FROM agent_dm_policies p WHERE p.agent_id = a.id AND p.is_public = 1) OR \
               EXISTS (SELECT 1 FROM agent_dm_grants g WHERE g.agent_id = a.id AND g.username = ?1)) LIMIT 1",
            params![username, agent_id], |_| Ok(())).is_ok()
    }

    pub fn user_owns_agent_dm(&self, username: &str, channel_id: &str) -> bool {
        self.conn.lock().unwrap().query_row(
            "SELECT 1 FROM channels WHERE id = ?1 AND kind = 'agent_dm' AND dm_user_id = ?2",
            params![channel_id, username], |_| Ok(())).is_ok()
    }

    pub fn agent_dm_route_allowed(&self, channel_id: &str, agent_id: &str) -> bool {
        let Some(channel) = self.channel(channel_id) else { return false };
        if channel["kind"] != "agent_dm" { return true; }
        channel["dm_agent_id"].as_str() == Some(agent_id)
            && channel["dm_user_id"].as_str().is_some_and(|user| self.user_can_start_agent_dm(user, agent_id))
    }

    pub fn delete_channel(&self, channel_id: &str) -> bool {
        let file_ids: Vec<String>;
        let deleted;
        {
            let conn = self.conn.lock().unwrap();
            file_ids = {
                let mut stmt = conn
                    .prepare("SELECT id FROM files WHERE channel_id = ?1")
                    .unwrap();
                stmt.query_map(params![channel_id], |r| r.get::<_, String>(0))
                    .unwrap()
                    .filter_map(Result::ok)
                    .collect()
            };
            deleted = conn
                .execute("DELETE FROM channels WHERE id = ?1", params![channel_id])
                .unwrap()
                > 0;
            conn.execute("DELETE FROM drafts WHERE channel_id = ?1", params![channel_id]).unwrap();
            self.note_schedule_cascade(schedules::delete_schedules_where(&conn, "channel_id = ?1", params![channel_id]));
            delete_thread_reads_for_channel(&conn, channel_id);
            for table in
                ["messages", "memberships", "pins", "stars", "reactions", "files", "reads", "mentions"]
            {
                conn.execute(
                    &format!("DELETE FROM {table} WHERE channel_id = ?1"),
                    params![channel_id],
                )
                .unwrap();
            }
        }
        self.unlink_files(&file_ids);
        deleted
    }

    /// Erase everything keyed to a user, for account deletion: authored
    /// messages (threads they started go whole — replies pointing at a
    /// deleted root would dangle) with their attachments, plus stars, read
    /// markers, hidden threads, mentions, pins and memberships. Groups they
    /// created stay (they are shared spaces), only the `created_by`
    /// provenance is cleared.
    pub fn delete_user_data(&self, username: &str) {
        let dm_channels: Vec<String> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT id FROM channels WHERE kind = 'agent_dm' AND dm_user_id = ?1").unwrap();
            stmt.query_map(params![username], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
        };
        let file_ids: Vec<String>;
        {
            let conn = self.conn.lock().unwrap();
            let message_ids: Vec<i64> = {
                let mut stmt = conn
                    .prepare(
                        "SELECT id FROM messages WHERE (author_type = 'user' AND author_id = ?1) \
                           OR thread_id IN (SELECT id FROM messages \
                                            WHERE author_type = 'user' AND author_id = ?1)",
                    )
                    .unwrap();
                stmt.query_map(params![username], |r| r.get::<_, i64>(0))
                    .unwrap()
                    .filter_map(Result::ok)
                    .collect()
            };
            file_ids = if message_ids.is_empty() {
                Vec::new()
            } else {
                let placeholders = vec!["?"; message_ids.len()].join(",");
                conn.execute(&format!("DELETE FROM drafts WHERE thread_id IN ({placeholders})"),
                    params_from_iter(message_ids.iter())).unwrap();
                let ids = {
                    let mut stmt = conn
                        .prepare(&format!(
                            "SELECT id FROM files WHERE message_id IN ({placeholders})"
                        ))
                        .unwrap();
                    stmt.query_map(params_from_iter(message_ids.iter()), |r| {
                        r.get::<_, String>(0)
                    })
                    .unwrap()
                    .filter_map(Result::ok)
                    .collect()
                };
                for table in ["messages", "files", "pins", "stars", "reactions", "mentions"] {
                    let column = if table == "messages" { "id" } else { "message_id" };
                    conn.execute(
                        &format!("DELETE FROM {table} WHERE {column} IN ({placeholders})"),
                        params_from_iter(message_ids.iter()),
                    )
                    .unwrap();
                }
                ids
            };
            for table in
                ["stars", "reads", "thread_reads", "thread_hides", "mentions", "user_prefs", "message_templates", "drafts"]
            {
                conn.execute(
                    &format!("DELETE FROM {table} WHERE username = ?1"),
                    params![username],
                )
                .unwrap();
            }
            conn.execute("DELETE FROM reactions WHERE reactor_type = 'user' AND reactor_id = ?1", params![username]).unwrap();
            conn.execute("DELETE FROM pins WHERE pinned_by = ?1", params![username]).unwrap();
            conn.execute(
                "DELETE FROM memberships WHERE member_type = 'user' AND member_id = ?1",
                params![username],
            )
            .unwrap();
            conn.execute("DELETE FROM agent_dm_grants WHERE username = ?1", params![username]).unwrap();
            // Their schedules go too, wherever they post, plus schedules
            // inside threads they started (those threads are deleted above).
            self.note_schedule_cascade(schedules::delete_schedules_where(&conn, "owner = ?1", params![username]));
            if !message_ids.is_empty() {
                let placeholders = vec!["?"; message_ids.len()].join(",");
                self.note_schedule_cascade(schedules::delete_schedules_where(&conn, &format!("thread_id IN ({placeholders})"),
                    params_from_iter(message_ids.iter())));
            }
            conn.execute(
                "UPDATE groups SET created_by = NULL WHERE created_by = ?1",
                params![username],
            )
            .unwrap();
        // Dropping the account row revokes the user's sessions too:
        // session verification requires a live, matching user.
        conn.execute("DELETE FROM users WHERE username = ?1", params![username]).unwrap();
        // Only this account's devices stop receiving pushes.
        conn.execute("DELETE FROM push_tokens WHERE username = ?1", params![username]).unwrap();
        }
        self.unlink_files(&file_ids);
        for channel_id in dm_channels { self.delete_channel(&channel_id); }
    }

    // ------------------------------------------------------------- members

    pub fn add_member(
        &self,
        group_id: &str,
        member_type: &str,
        member_id: &str,
        role: &str,
        channel_id: Option<&str>,
    ) {
        let conn = self.conn.lock().unwrap();
        let scoped = channel_id.is_some_and(|id| !id.is_empty());
        if member_type == "user" {
            if scoped {
                // Group-wide access already includes every channel. Keeping a
                // stale narrow row would unexpectedly resurrect access if the
                // group-wide row were later removed.
                let group_wide = conn.query_row(
                    "SELECT 1 FROM memberships WHERE group_id = ?1 AND channel_id = '' \
                     AND member_type = 'user' AND member_id = ?2 LIMIT 1",
                    params![group_id, member_id], |_| Ok(()),
                ).is_ok();
                if group_wide { return; }
            } else {
                conn.execute(
                    "DELETE FROM memberships WHERE group_id = ?1 AND member_type = 'user' \
                     AND member_id = ?2 AND channel_id != ''",
                    params![group_id, member_id],
                ).unwrap();
            }
        }
        insert_member(&conn, group_id, channel_id, member_type, member_id, role);
        if member_type == "user" {
            // A new member starts clean (like joining a Discord server): the
            // group's existing history isn't "unread" for them.
            conn.execute(
                "INSERT INTO reads (username, channel_id, last_read_id, updated_at) \
                 SELECT ?1, c.id, \
                   COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.channel_id = c.id), 0), ?2 \
                 FROM channels c WHERE c.group_id = ?3 AND (?4 = '' OR c.id = ?4) \
                 ON CONFLICT(username, channel_id) DO NOTHING",
                params![member_id, now(), group_id, channel_id.unwrap_or("")],
            )
            .unwrap();
        }
    }

    pub fn remove_member(
        &self,
        group_id: &str,
        member_type: &str,
        member_id: &str,
        channel_id: Option<&str>,
    ) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM memberships WHERE group_id = ?1 AND member_type = ?2 \
             AND member_id = ?3 AND channel_id = ?4",
            params![group_id, member_type, member_id, channel_id.unwrap_or("")],
        )
        .unwrap()
            > 0
    }

    /// Remove every scope for one member in a group. Used for leaving and
    /// explicit whole-roster removal; a missing channel must not mean only
    /// the empty-string sentinel.
    pub fn remove_member_all(&self, group_id: &str, member_type: &str, member_id: &str) -> bool {
        self.conn.lock().unwrap().execute(
            "DELETE FROM memberships WHERE group_id = ?1 AND member_type = ?2 AND member_id = ?3",
            params![group_id, member_type, member_id],
        ).unwrap() > 0
    }

    pub fn members(&self, group_id: &str) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT channel_id, member_type, member_id, role, added_at FROM memberships \
                 WHERE group_id = ?1 ORDER BY member_type, member_id",
            )
            .unwrap();
        stmt.query_map(params![group_id], |r| {
            let chan: String = r.get(0)?;
            Ok(json!({
                "channel_id": if chan.is_empty() { Value::Null } else { Value::String(chan) },
                "member_type": r.get::<_, String>(1)?,
                "member_id": r.get::<_, String>(2)?,
                "role": r.get::<_, String>(3)?,
                "added_at": r.get::<_, f64>(4)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn user_has_group_wide_membership(&self, username: &str, group_id: &str) -> bool {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT 1 FROM memberships WHERE group_id = ?1 AND channel_id = '' \
                 AND member_type = 'user' AND member_id = ?2 LIMIT 1",
                params![group_id, username],
                |_| Ok(()),
            )
            .is_ok()
    }

    pub fn all_user_memberships(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT m.group_id, g.name, m.channel_id, c.name, m.member_id, m.role, m.added_at \
             FROM memberships m JOIN groups g ON g.id = m.group_id \
             LEFT JOIN channels c ON c.id = m.channel_id \
             WHERE m.member_type = 'user' ORDER BY m.member_id, g.name, c.name",
        ).unwrap();
        stmt.query_map([], |r| {
            let channel_id: String = r.get(2)?;
            Ok(json!({
                "group_id": r.get::<_, String>(0)?, "group_name": r.get::<_, String>(1)?,
                "channel_id": if channel_id.is_empty() { Value::Null } else { json!(channel_id) },
                "channel_name": r.get::<_, Option<String>>(3)?, "member_id": r.get::<_, String>(4)?,
                "member_type": "user",
                "role": r.get::<_, String>(5)?, "added_at": r.get::<_, f64>(6)?,
            }))
        }).unwrap().filter_map(Result::ok).collect()
    }

    pub fn user_groups(&self, username: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT group_id FROM memberships WHERE member_type = 'user' AND member_id = ?1",
            )
            .unwrap();
        stmt.query_map(params![username], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    pub fn user_in_group(&self, username: &str, group_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM memberships WHERE group_id = ?1 AND member_type = 'user' AND member_id = ?2 LIMIT 1",
            params![group_id, username],
            |_| Ok(()),
        )
        .is_ok()
    }

    /// Member-level *access*: a membership row, or the group being public.
    /// Access-control call sites use this; membership listings and admin
    /// checks stay on the raw tables.
    pub fn user_can_access_group(&self, username: &str, group_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM groups g WHERE g.id = ?1 AND (g.is_public = 1 OR EXISTS ( \
                 SELECT 1 FROM memberships m WHERE m.group_id = g.id \
                 AND m.member_type = 'user' AND m.member_id = ?2))",
            params![group_id, username],
            |_| Ok(()),
        )
        .is_ok()
    }

    pub fn user_is_group_admin(&self, username: &str, group_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM memberships WHERE group_id = ?1 AND channel_id = '' \
             AND member_type = 'user' AND member_id = ?2 AND role = 'admin' LIMIT 1",
            params![group_id, username],
            |_| Ok(()),
        )
        .is_ok()
    }

    pub fn user_can_see_channel(&self, username: &str, channel_id: &str) -> bool {
        match self.channel(channel_id) {
            Some(chan) => {
                if chan["kind"] == "agent_dm" {
                    return chan["dm_user_id"].as_str() == Some(username);
                }
                let group_id = chan["group_id"].as_str().unwrap_or_default();
                let conn = self.conn.lock().unwrap();
                conn.query_row(
                    "SELECT 1 FROM groups g WHERE g.id = ?1 AND (g.is_public = 1 OR EXISTS ( \
                       SELECT 1 FROM memberships m WHERE m.group_id = g.id AND m.member_type = 'user' \
                       AND m.member_id = ?2 AND (m.channel_id = '' OR m.channel_id = ?3)))",
                    params![group_id, username, channel_id], |_| Ok(()),
                ).is_ok()
            }
            None => false,
        }
    }

    pub fn user_is_channel_admin(&self, username: &str, channel_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM channels c JOIN memberships m ON m.group_id = c.group_id \
             WHERE c.id = ?1 AND m.member_type = 'user' AND m.member_id = ?2 \
             AND m.role = 'admin' AND (m.channel_id = '' OR m.channel_id = c.id) LIMIT 1",
            params![channel_id, username], |_| Ok(()),
        ).is_ok()
    }

    /// Agent ids that are members of the channel — via a group-level
    /// membership (empty channel_id) or one scoped to this exact channel.
    pub fn agents_for_channel(&self, channel_id: &str) -> Vec<String> {
        let Some(chan) = self.channel(channel_id) else {
            return Vec::new();
        };
        if chan["kind"] == "agent_dm" {
            return chan["dm_agent_id"].as_str().map(|id| vec![id.to_string()]).unwrap_or_default();
        }
        let group_id = chan["group_id"].as_str().unwrap_or_default().to_string();
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT member_id FROM memberships \
                 WHERE group_id = ?1 AND member_type = 'agent' \
                 AND (channel_id = '' OR channel_id = ?2)",
            )
            .unwrap();
        stmt.query_map(params![group_id, channel_id], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Group and channel membership rows for an agent. An empty channel id
    /// grants the whole group; DM membership is implied by the DM channel's
    /// `dm_agent_id` and is handled by callers separately.
    pub fn channels_for_agent(&self, agent_id: &str) -> Vec<(String, String)> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT group_id, channel_id FROM memberships \
                 WHERE member_type = 'agent' AND member_id = ?1",
            )
            .unwrap();
        stmt.query_map(params![agent_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Whether two agents can both read at least one ordinary channel.
    /// Agent DMs are user-agent routes, never shared agent rooms.
    pub fn agents_share_channel(&self, requester: &str, target: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM memberships a \
             JOIN memberships b ON b.group_id = a.group_id \
             JOIN channels c ON c.group_id = a.group_id AND c.kind != 'agent_dm' \
             WHERE a.member_type = 'agent' AND a.member_id = ?1 \
             AND b.member_type = 'agent' AND b.member_id = ?2 \
             AND (a.channel_id = '' OR a.channel_id = c.id) \
             AND (b.channel_id = '' OR b.channel_id = c.id) LIMIT 1",
            params![requester, target],
            |_| Ok(()),
        ).is_ok()
    }

    /// Whether one agent is a member of a channel, either through a
    /// group-wide membership or a row scoped to that exact channel.
    pub fn agent_in_channel(&self, agent_id: &str, channel_id: &str) -> bool {
        if let Some(channel) = self.channel(channel_id).filter(|c| c["kind"] == "agent_dm") {
            return channel["dm_agent_id"].as_str() == Some(agent_id);
        }
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM channels c JOIN memberships m ON m.group_id = c.group_id \
             WHERE c.id = ?1 AND m.member_type = 'agent' AND m.member_id = ?2 \
             AND (m.channel_id = '' OR m.channel_id = c.id) LIMIT 1",
            params![channel_id, agent_id],
            |_| Ok(()),
        )
        .is_ok()
    }

    // ------------------------------------------------------- users / invites

    pub fn create_user(
        &self,
        username: &str,
        display_name: &str,
        email: Option<&str>,
        instance_role: &str,
    ) -> Option<Value> {
        let email = email.map(|e| e.trim().to_lowercase()).filter(|e| !e.is_empty());
        {
            let conn = self.conn.lock().unwrap();
            let inserted = conn
                .execute(
                    "INSERT INTO users (username, display_name, email, instance_role, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5) \
                     ON CONFLICT(username) DO NOTHING",
                    params![username, display_name, email, instance_role, now()],
                )
                .unwrap_or(0);
            if inserted == 0 {
                return None;
            }
        }
        self.user(username)
    }

    pub fn user(&self, username: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            &format!("SELECT {USER_COLS} FROM users WHERE username = ?1"),
            params![username],
            user_row,
        )
        .ok()
    }

    pub fn user_by_email(&self, email: &str) -> Option<Value> {
        let email = email.trim().to_lowercase();
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            &format!("SELECT {USER_COLS} FROM users WHERE email = ?1"),
            params![email],
            user_row,
        )
        .ok()
    }

    pub fn list_users(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!("SELECT {USER_COLS} FROM users ORDER BY username"))
            .unwrap();
        stmt.query_map([], user_row).unwrap().filter_map(Result::ok).collect()
    }

    pub fn set_user_disabled(&self, username: &str, disabled: bool) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET disabled = ?1 WHERE username = ?2",
            params![disabled as i64, username],
        )
        .unwrap()
            > 0
    }

    /// Self-service rename; '' falls back to the username everywhere it is
    /// displayed.
    pub fn set_user_display_name(&self, username: &str, display_name: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET display_name = ?1 WHERE username = ?2",
            params![display_name, username],
        )
        .unwrap()
            > 0
    }

    pub fn set_user_instance_role(&self, username: &str, role: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET instance_role = ?1 WHERE username = ?2",
            params![role, username],
        )
        .unwrap()
            > 0
    }

    /// Invalidate every session the user holds: minted tokens embed the
    /// version and verification requires an exact match.
    pub fn bump_session_version(&self, username: &str) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE users SET session_version = session_version + 1 WHERE username = ?1",
            params![username],
        )
        .unwrap();
        conn.query_row(
            "SELECT session_version FROM users WHERE username = ?1",
            params![username],
            |r| r.get(0),
        )
        .unwrap_or(1)
    }

    /// A free username derived from `base` (slugified; `-2`, `-3`, … on
    /// collision). Usernames double as @mention handles, so they get the
    /// same lowercase alnum-dash shape channel slugs do.
    pub fn unique_username(&self, base: &str) -> String {
        let base = {
            let s: String = slugify(base).chars().take(32).collect();
            if s.is_empty() { "user".to_string() } else { s }
        };
        if self.user(&base).is_none() {
            return base;
        }
        (2..)
            .map(|i| format!("{base}-{i}"))
            .find(|cand| self.user(cand).is_none())
            .unwrap()
    }

    pub fn create_invite(&self, email: &str, invited_by: Option<&str>, role: &str) -> Option<Value> {
        let email = email.trim().to_lowercase();
        if email.is_empty() || !email.contains('@') {
            return None;
        }
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO invites (email, invited_by, instance_role, created_at) \
                 VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT(email) DO UPDATE SET instance_role = excluded.instance_role, \
                   invited_by = excluded.invited_by, accepted_at = NULL",
                params![email, invited_by, role, now()],
            )
            .unwrap();
        }
        self.pending_invite(&email)
    }

    pub fn pending_invite(&self, email: &str) -> Option<Value> {
        let email = email.trim().to_lowercase();
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT email, invited_by, instance_role, created_at FROM invites \
             WHERE email = ?1 AND accepted_at IS NULL",
            params![email],
            |r| {
                Ok(json!({
                    "email": r.get::<_, String>(0)?,
                    "invited_by": r.get::<_, Option<String>>(1)?,
                    "instance_role": r.get::<_, String>(2)?,
                    "created_at": r.get::<_, f64>(3)?,
                }))
            },
        )
        .ok()
    }

    pub fn accept_invite(&self, email: &str) {
        let email = email.trim().to_lowercase();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE invites SET accepted_at = ?1 WHERE email = ?2",
            params![now(), email],
        )
        .unwrap();
    }

    pub fn list_invites(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT email, invited_by, instance_role, created_at, accepted_at \
                 FROM invites ORDER BY created_at DESC",
            )
            .unwrap();
        stmt.query_map([], |r| {
            Ok(json!({
                "email": r.get::<_, String>(0)?,
                "invited_by": r.get::<_, Option<String>>(1)?,
                "instance_role": r.get::<_, String>(2)?,
                "created_at": r.get::<_, f64>(3)?,
                "accepted_at": r.get::<_, Option<f64>>(4)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn delete_invite(&self, email: &str) -> bool {
        let email = email.trim().to_lowercase();
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM invites WHERE email = ?1", params![email]).unwrap() > 0
    }

    // --------------------------------------------------------- invite links

    /// Mint a single-use, expiring invite link token. Whoever signs in with
    /// it (any verified email) gets an account with `role`.
    pub fn create_invite_link(&self, invited_by: Option<&str>, role: &str, ttl_secs: f64) -> Value {
        let token = new_token();
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO invite_links (token, invited_by, instance_role, created_at, expires_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![token, invited_by, role, now(), now() + ttl_secs],
            )
            .unwrap();
        }
        self.invite_link(&token).unwrap_or(Value::Null)
    }

    pub fn invite_link(&self, token: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT token, invited_by, instance_role, created_at, expires_at, used_by, used_at \
             FROM invite_links WHERE token = ?1",
            params![token],
            |r| {
                Ok(json!({
                    "token": r.get::<_, String>(0)?,
                    "invited_by": r.get::<_, Option<String>>(1)?,
                    "instance_role": r.get::<_, String>(2)?,
                    "created_at": r.get::<_, f64>(3)?,
                    "expires_at": r.get::<_, f64>(4)?,
                    "used_by": r.get::<_, Option<String>>(5)?,
                    "used_at": r.get::<_, Option<f64>>(6)?,
                }))
            },
        )
        .ok()
    }

    /// The link if it can still admit someone (unused and unexpired).
    pub fn valid_invite_link(&self, token: &str) -> Option<Value> {
        self.invite_link(token)
            .filter(|l| l["used_by"].is_null() && l["expires_at"].as_f64().unwrap_or(0.0) > now())
    }

    /// Consume the link for `username`. The WHERE guard makes redemption
    /// atomic: two racing sign-ins can't both use the same link.
    pub fn use_invite_link(&self, token: &str, username: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE invite_links SET used_by = ?1, used_at = ?2 \
             WHERE token = ?3 AND used_by IS NULL AND expires_at > ?4",
            params![username, now(), token, now()],
        )
        .unwrap()
            > 0
    }

    pub fn list_invite_links(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT token, invited_by, instance_role, created_at, expires_at, used_by, used_at \
                 FROM invite_links ORDER BY created_at DESC",
            )
            .unwrap();
        stmt.query_map([], |r| {
            Ok(json!({
                "token": r.get::<_, String>(0)?,
                "invited_by": r.get::<_, Option<String>>(1)?,
                "instance_role": r.get::<_, String>(2)?,
                "created_at": r.get::<_, f64>(3)?,
                "expires_at": r.get::<_, f64>(4)?,
                "used_by": r.get::<_, Option<String>>(5)?,
                "used_at": r.get::<_, Option<f64>>(6)?,
            }))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    pub fn delete_invite_link(&self, token: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM invite_links WHERE token = ?1", params![token]).unwrap() > 0
    }

    // ------------------------------------------------------------- messages

    pub fn add_message(
        &self,
        channel_id: &str,
        text: &str,
        author_type: &str,
        author_id: &str,
        author_name: Option<&str>,
        thread_id: Option<i64>,
        attachments: &[NewAttachment],
    ) -> Value {
        self.add_message_with_meta(
            channel_id,
            text,
            author_type,
            author_id,
            author_name,
            thread_id,
            attachments,
            None,
        )
    }

    pub fn add_message_with_meta(
        &self,
        channel_id: &str,
        text: &str,
        author_type: &str,
        author_id: &str,
        author_name: Option<&str>,
        thread_id: Option<i64>,
        attachments: &[NewAttachment],
        meta: Option<&Value>,
    ) -> Value {
        let ts = now();
        let meta_json = meta
            .filter(|m| !m.is_null())
            .map(|m| m.to_string());
        let mut stored_files = Vec::new();
        let message_id;
        let message_seq;
        {
            let conn = self.conn.lock().unwrap();
            let seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM messages", [], |r| r.get(0)).unwrap();
            message_seq = seq;
            conn.execute(
                "INSERT INTO messages (seq, channel_id, thread_id, author_type, author_id, author_name, text, ts, meta) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    seq,
                    channel_id,
                    thread_id,
                    author_type,
                    author_id,
                    author_name,
                    text,
                    ts,
                    meta_json
                ],
            )
            .unwrap();
            message_id = conn.last_insert_rowid();
            for att in attachments {
                let file_id = new_token();
                std::fs::create_dir_all(&self.files_dir).ok();
                std::fs::write(self.files_dir.join(&file_id), &att.data).ok();
                conn.execute(
                    "INSERT INTO files (id, channel_id, message_id, filename, mime, size, ts) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![file_id, channel_id, message_id, att.filename, att.mime, att.data.len() as i64, ts],
                )
                .unwrap();
                stored_files.push(json!({
                    "id": file_id, "filename": att.filename,
                    "mime": att.mime, "size": att.data.len(),
                }));
            }
        }
        json!({
            "id": message_id,
            "seq": message_seq,
            "channel_id": channel_id,
            "thread_id": thread_id,
            "author_type": author_type,
            "author_id": author_id,
            "author_name": author_name,
            "text": text,
            "ts": ts,
            "meta": meta.cloned().unwrap_or(Value::Null),
            "attachments": stored_files,
        })
    }

    /// Move a human message to the newest position without changing its id.
    pub fn bump_message_seq(&self, channel_id: &str, message_id: i64, agent_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        let seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq), 0) + 1 FROM messages", [], |r| r.get(0)).ok()?;
        let changed = conn.execute(
            "UPDATE messages SET seq = ?1 WHERE id = ?2 AND channel_id = ?3 AND author_type = 'user' \
             AND EXISTS (SELECT 1 FROM reactions WHERE message_id = ?2 AND reactor_type = 'agent' AND reactor_id = ?4 AND emoji IN ('⏳', '👀'))",
            params![seq, message_id, channel_id, agent_id],
        ).ok()?;
        drop(conn);
        if changed == 0 { None } else { self.message(message_id) }
    }

    /// Merge ``patch`` into a message's ``meta`` JSON and return the updated
    /// message. The read-merge-write runs under one connection lock: the
    /// unfurl worker and an option resolve can patch the same message
    /// concurrently, and a merge computed from a stale read would silently
    /// drop the other writer's keys.
    pub fn update_message_meta(&self, message_id: i64, patch: &Value) -> Option<Value> {
        {
            let conn = self.conn.lock().unwrap();
            let raw: Option<String> = conn
                .query_row(
                    "SELECT meta FROM messages WHERE id = ?1",
                    params![message_id],
                    |r| r.get(0),
                )
                .ok()?;
            let mut meta = raw
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .unwrap_or(Value::Null);
            if !meta.is_object() {
                meta = json!({});
            }
            if let (Some(obj), Some(patch_obj)) = (meta.as_object_mut(), patch.as_object()) {
                for (k, v) in patch_obj {
                    obj.insert(k.clone(), v.clone());
                }
            }
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .ok()?;
        }
        self.message(message_id)
    }

    /// Replace a message's text and stamp its meta in one locked write. The
    /// meta merge shares the lock with unfurl/form writers so an edit cannot
    /// overwrite keys they added concurrently. Unchanged text is a true no-op.
    pub fn update_message_text(
        &self,
        message_id: i64,
        text: &str,
    ) -> rusqlite::Result<Option<(Value, bool)>> {
        let changed;
        {
            let conn = self.conn.lock().unwrap();
            let Some((old_text, raw_meta)): Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT text, meta FROM messages WHERE id = ?1",
                    params![message_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?
            else {
                return Ok(None);
            };
            changed = old_text != text;
            if changed {
                let mut meta = raw_meta
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .unwrap_or_else(|| json!({}));
                if !meta.is_object() {
                    meta = json!({});
                }
                meta.as_object_mut()
                    .unwrap()
                    .insert("edited_at".into(), json!(now()));
                if let Some(unfurls) = meta.get_mut("unfurls").and_then(Value::as_array_mut) {
                    unfurls.retain(|unfurl| {
                        unfurl["url"].as_str().is_some_and(|url| text.contains(url))
                    });
                }
                conn.execute(
                    "UPDATE messages SET text = ?1, meta = ?2 WHERE id = ?3",
                    params![text, meta.to_string(), message_id],
                )?;
            }
        }
        Ok(self.message(message_id).map(|message| (message, changed)))
    }

    /// Both human choices and agent cancellation share this lock. A stale
    /// notification must never overwrite a choice or revive a cancelled ask.
    pub fn resolve_options(
        &self, message_id: i64, option_id: Option<&str>, by: &str, label: Option<&str>,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let raw: Option<String> = conn.query_row(
                "SELECT meta FROM messages WHERE id = ?1", params![message_id], |r| r.get(0),
            ).map_err(|_| "Message not found")?;
            let mut meta: Value = raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
            let options = meta["options"].as_array().ok_or("Message has no options")?;
            if !meta["resolved"].is_null() { return Err("Options already resolved"); }
            if option_id.is_some()
                && meta["expires_at"]
                    .as_f64()
                    .is_some_and(|expires| expires <= now())
            {
                return Err("This request has expired");
            }
            if let Some(id) = option_id {
                if !options.iter().any(|o| o["id"].as_str() == Some(id)) { return Err("Unknown option"); }
            }
            let mut resolved = json!({"option_id":option_id.unwrap_or(""),"by":by,"ts":now()});
            if let Some(label) = label { resolved["label"] = json!(label); }
            meta["resolved"] = resolved;
            conn.execute("UPDATE messages SET meta = ?1 WHERE id = ?2", params![meta.to_string(),message_id])
                .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Load a message's meta for a form mutation, or the error the caller
    /// should surface: rows without a form can't take form writes, and a
    /// locked form refuses everything. Callers hold the connection lock.
    fn load_form_meta(
        conn: &rusqlite::Connection,
        message_id: i64,
    ) -> Result<Value, &'static str> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT meta FROM messages WHERE id = ?1",
                params![message_id],
                |r| r.get(0),
            )
            .map_err(|_| "Message not found")?;
        let meta = raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or(Value::Null);
        if !meta.get("form").map(|f| f.is_object()).unwrap_or(false) {
            return Err("Message has no form");
        }
        if meta.get("form_submitted").map(|r| !r.is_null()).unwrap_or(false) {
            return Err("Form already submitted");
        }
        Ok(meta)
    }

    /// Set one field's value in a message's shared form state and return the
    /// updated message. The read-check-write runs under one connection lock:
    /// two members editing different fields must not lose each other's
    /// values, and an edit must not slip past a concurrent submit's lock.
    pub fn update_form_field(
        &self,
        message_id: i64,
        field_id: &str,
        value: &Value,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let mut meta = Self::load_form_meta(&conn, message_id)?;
            let obj = meta.as_object_mut().unwrap();
            let state = obj.entry("form_state").or_insert_with(|| json!({}));
            if !state.is_object() {
                *state = json!({});
            }
            state
                .as_object_mut()
                .unwrap()
                .insert(field_id.to_string(), value.clone());
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Lock a form: record the pressed button plus a snapshot of the shared
    /// state, and return the updated message. Check-and-set runs under one
    /// connection lock, so exactly one submitter wins — the loser (and any
    /// later field edit) gets "Form already submitted".
    pub fn submit_form(
        &self,
        message_id: i64,
        button_id: &str,
        by: &str,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let mut meta = Self::load_form_meta(&conn, message_id)?;
            let values = meta.get("form_state").cloned().unwrap_or_else(|| json!({}));
            meta.as_object_mut().unwrap().insert(
                "form_submitted".into(),
                json!({
                    "button_id": button_id,
                    "by": by,
                    "ts": now(),
                    "values": values,
                }),
            );
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Load a message's meta for a table mutation, or the error the caller
    /// should surface: rows without a table can't take table writes, and a
    /// table-level lock refuses everything. Callers hold the connection lock.
    fn load_table_meta(
        conn: &rusqlite::Connection,
        message_id: i64,
    ) -> Result<Value, &'static str> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT meta FROM messages WHERE id = ?1",
                params![message_id],
                |r| r.get(0),
            )
            .map_err(|_| "Message not found")?;
        let meta = raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .unwrap_or(Value::Null);
        if !meta.get("table").map(|t| t.is_object()).unwrap_or(false) {
            return Err("Message has no table");
        }
        if meta
            .get("table_submitted")
            .map(|r| !r.is_null())
            .unwrap_or(false)
        {
            return Err("Table already submitted");
        }
        Ok(meta)
    }

    /// Set one cell in a message's shared table state and return the updated
    /// message. Read-check-write under one connection lock so two members
    /// editing different cells (or different rows) do not clobber each
    /// other, and an edit cannot slip past a concurrent row/table lock.
    pub fn update_table_cell(
        &self,
        message_id: i64,
        row_id: &str,
        column_id: &str,
        value: &Value,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let mut meta = Self::load_table_meta(&conn, message_id)?;
            let rows_lock = meta.get("table_rows").cloned().unwrap_or_else(|| json!({}));
            if rows_lock
                .as_object()
                .map(|m| m.contains_key(row_id))
                .unwrap_or(false)
            {
                return Err("Row already resolved");
            }
            let obj = meta.as_object_mut().unwrap();
            let state = obj.entry("table_state").or_insert_with(|| json!({}));
            if !state.is_object() {
                *state = json!({});
            }
            let row_state = state
                .as_object_mut()
                .unwrap()
                .entry(row_id.to_string())
                .or_insert_with(|| json!({}));
            if !row_state.is_object() {
                *row_state = json!({});
            }
            row_state
                .as_object_mut()
                .unwrap()
                .insert(column_id.to_string(), value.clone());
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Lock one table row: record the pressed action plus a snapshot of that
    /// row's shared cells. Check-and-set under one connection lock so exactly
    /// one presser wins — the loser gets "Row already resolved".
    pub fn resolve_row(
        &self,
        message_id: i64,
        row_id: &str,
        action_id: &str,
        by: &str,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let mut meta = Self::load_table_meta(&conn, message_id)?;
            let values = meta
                .get("table_state")
                .and_then(|s| s.get(row_id))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let obj = meta.as_object_mut().unwrap();
            let table_rows = obj.entry("table_rows").or_insert_with(|| json!({}));
            if !table_rows.is_object() {
                *table_rows = json!({});
            }
            let rows_map = table_rows.as_object_mut().unwrap();
            if rows_map.contains_key(row_id) {
                return Err("Row already resolved");
            }
            rows_map.insert(
                row_id.to_string(),
                json!({
                    "action_id": action_id,
                    "by": by,
                    "ts": now(),
                    "values": values,
                }),
            );
            if meta["approval_inbox"] == true && !crate::notify_actions::pending(&meta) {
                meta["approval_inbox"] = json!(false);
            }
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Lock a table at the table level: snapshot every still-unlocked row's
    /// shared cells into `table_submitted.rows`, leave already-resolved rows
    /// as they were in `table_rows`, and return the updated message.
    pub fn submit_table(
        &self,
        message_id: i64,
        button_id: &str,
        by: &str,
    ) -> Result<Value, &'static str> {
        {
            let conn = self.conn.lock().unwrap();
            let mut meta = Self::load_table_meta(&conn, message_id)?;
            let resolved = meta
                .get("table_rows")
                .and_then(|r| r.as_object())
                .cloned()
                .unwrap_or_default();
            let state = meta
                .get("table_state")
                .and_then(|s| s.as_object())
                .cloned()
                .unwrap_or_default();
            let spec_rows = meta
                .get("table")
                .and_then(|t| t.get("rows"))
                .and_then(|r| r.as_array())
                .cloned()
                .unwrap_or_default();
            let mut rows_snap = serde_json::Map::new();
            for row in &spec_rows {
                let Some(row_id) = row["id"].as_str() else { continue };
                if resolved.contains_key(row_id) {
                    continue;
                }
                let values = state.get(row_id).cloned().unwrap_or_else(|| json!({}));
                rows_snap.insert(row_id.to_string(), values);
            }
            meta.as_object_mut().unwrap().insert(
                "table_submitted".into(),
                json!({
                    "button_id": button_id,
                    "by": by,
                    "ts": now(),
                    "rows": rows_snap,
                }),
            );
            conn.execute(
                "UPDATE messages SET meta = ?1 WHERE id = ?2",
                params![meta.to_string(), message_id],
            )
            .map_err(|_| "Failed to update message")?;
        }
        self.message(message_id).ok_or("Message not found")
    }

    /// Delete one message. A thread root takes its replies with it (replies
    /// pointing at a deleted root would dangle — same rule as
    /// [`Store::delete_user_data`]), along with everything keyed to the
    /// removed rows: attachments (files unlinked from disk), pins, stars,
    /// reactions, mentions, and the thread's read/hide markers.
    pub fn delete_message(&self, message_id: i64) -> bool {
        let channel_id = {
            let conn = self.conn.lock().unwrap();
            conn.query_row("SELECT channel_id FROM messages WHERE id = ?1", params![message_id],
                |r| r.get::<_, String>(0)).ok()
        };
        let Some(channel_id) = channel_id else { return false };
        self.delete_messages(&channel_id, Some(message_id), DeleteScope::Message) > 0
    }

    /// Delete every message in a channel without deleting the channel itself.
    pub fn clear_channel_messages(&self, channel_id: &str) -> usize {
        self.delete_messages(channel_id, None, DeleteScope::Channel)
    }

    /// Delete only replies under a root, preserving the root and its metadata.
    pub fn clear_thread_replies(&self, channel_id: &str, thread_id: i64) -> usize {
        self.delete_messages(channel_id, Some(thread_id), DeleteScope::ThreadReplies)
    }

    fn delete_messages(&self, channel_id: &str, target_id: Option<i64>, scope: DeleteScope) -> usize {
        let (deleted, file_ids) = {
            let mut conn = self.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            // Dependent rows are selected in SQLite instead of materializing
            // ids into a huge IN list that can exceed its parameter limit.
            let predicate = match scope {
                DeleteScope::Channel => "channel_id = ?1 AND ?2 IS NULL",
                DeleteScope::Message => "channel_id = ?1 AND (id = ?2 OR thread_id = ?2)",
                DeleteScope::ThreadReplies => "channel_id = ?1 AND thread_id = ?2",
            };
            let selected = format!("SELECT id FROM messages WHERE {predicate}");
            let file_ids = {
                let mut stmt = tx.prepare(&format!(
                    "SELECT id FROM files WHERE message_id IN ({selected})")).unwrap();
                stmt.query_map(params![channel_id, target_id], |r| r.get::<_, String>(0))
                    .unwrap().filter_map(Result::ok).collect::<Vec<_>>()
            };
            let deleted = tx.query_row(
                &format!("SELECT COUNT(*) FROM messages WHERE {predicate}"),
                params![channel_id, target_id], |r| r.get::<_, usize>(0)).unwrap();
            for table in ["files", "pins", "stars", "reactions", "mentions"] {
                tx.execute(&format!("DELETE FROM {table} WHERE message_id IN ({selected})"),
                    params![channel_id, target_id]).unwrap();
            }
            match scope {
                DeleteScope::Channel => for table in ["thread_reads", "thread_hides"] {
                    tx.execute(&format!(
                        "DELETE FROM {table} WHERE thread_id IN (SELECT id FROM messages WHERE {predicate})"),
                        params![channel_id, target_id]).unwrap();
                },
                DeleteScope::Message => for table in ["thread_reads", "thread_hides"] {
                    tx.execute(&format!("DELETE FROM {table} WHERE thread_id = ?1"),
                        params![target_id]).unwrap();
                },
                DeleteScope::ThreadReplies => {
                    tx.execute("DELETE FROM thread_reads WHERE thread_id = ?1", params![target_id]).unwrap();
                }
            }
            match scope {
                DeleteScope::Channel => {
                    tx.execute("DELETE FROM drafts WHERE channel_id=?1 AND thread_id<>0", params![channel_id]).unwrap();
                }
                DeleteScope::Message => { tx.execute("DELETE FROM drafts WHERE channel_id=?1 AND thread_id=?2", params![channel_id,target_id]).unwrap(); }
                DeleteScope::ThreadReplies => {}
            }
            // A schedule into a thread that no longer exists could only fail.
            match scope {
                DeleteScope::Channel => {
                    self.note_schedule_cascade(schedules::delete_schedules_where(&tx, "channel_id=?1 AND thread_id<>0", params![channel_id]));
                }
                DeleteScope::Message => {
                    self.note_schedule_cascade(schedules::delete_schedules_where(&tx, "channel_id=?1 AND thread_id=?2", params![channel_id, target_id]));
                }
                DeleteScope::ThreadReplies => {}
            }
            tx.execute(&format!("DELETE FROM messages WHERE {predicate}"),
                params![channel_id, target_id]).unwrap();
            tx.commit().unwrap();
            (deleted, file_ids)
        };
        self.unlink_files(&file_ids);
        deleted
    }

    /// Find an agent's own message in one channel whose meta.options_id
    /// matches. Both channel and author scopes are authorization boundaries.
    pub fn find_message_by_options_id(
        &self,
        channel_id: &str,
        agent_id: &str,
        options_id: &str,
    ) -> Option<i64> {
        if channel_id.is_empty() || agent_id.is_empty() || options_id.is_empty() {
            return None;
        }
        let conn = self.conn.lock().unwrap();
        // SQLite json1: meta is a JSON text column.
        conn.query_row(
            "SELECT id FROM messages WHERE meta IS NOT NULL \
             AND channel_id = ?1 AND author_type = 'agent' AND author_id = ?2 \
             AND json_extract(meta, '$.options_id') = ?3 \
             ORDER BY seq DESC LIMIT 1",
            params![channel_id, agent_id, options_id],
            |r| r.get(0),
        )
        .ok()
    }

    // ------------------------------------------------------------- unfurl cache

    /// A cached link preview: `Some((ok, meta))` while fresh, `None` when
    /// missing or expired (expired rows are simply overwritten by the next
    /// `unfurl_cache_put` — no sweeper needed at this table's size).
    pub fn unfurl_cache_get(&self, url: &str) -> Option<(bool, Value)> {
        let conn = self.conn.lock().unwrap();
        let (ok, meta, fetched_at): (i64, String, f64) = conn
            .query_row(
                "SELECT ok, meta, fetched_at FROM unfurl_cache WHERE url = ?1",
                params![url],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok()?;
        let ok = ok != 0;
        let ttl = if ok { UNFURL_TTL_OK } else { UNFURL_TTL_ERR };
        if now() - fetched_at > ttl {
            return None;
        }
        Some((ok, serde_json::from_str(&meta).unwrap_or_else(|_| json!({}))))
    }

    pub fn unfurl_cache_put(&self, url: &str, ok: bool, meta: &Value) {
        self.unfurl_cache_put_at(url, ok, meta, now());
    }

    fn unfurl_cache_put_at(&self, url: &str, ok: bool, meta: &Value, fetched_at: f64) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO unfurl_cache (url, ok, meta, fetched_at) VALUES (?1, ?2, ?3, ?4)",
            params![url, ok as i64, meta.to_string(), fetched_at],
        )
        .unwrap();
    }

    pub fn message(&self, message_id: i64) -> Option<Value> {
        let msg = {
            let conn = self.conn.lock().unwrap();
            conn.query_row(
                &format!("SELECT {MSG_COLS}, thread_alias FROM messages WHERE id = ?1"),
                params![message_id],
                |r| {
                    let mut m = message_row(r, 0)?;
                    m["alias"] = json!(r.get::<_, Option<String>>(10)?);
                    Ok(m)
                },
            )
            .ok()?
        };
        Some(self.attach_files(vec![msg]).remove(0))
    }

    /// Newest-last page of a channel's top level (`thread_id` None) or one
    /// thread. Top-level pages carry each root's reply count.
    pub fn messages(
        &self,
        channel_id: &str,
        thread_id: Option<i64>,
        before_id: Option<i64>,
        limit: usize,
    ) -> Vec<Value> {
        let mut rows: Vec<Value> = {
            let conn = self.conn.lock().unwrap();
            // `thread_alias` rides along so thread roots surface their rename
            // in channel pages (replies carry NULL; the key just stays null).
            let mut sql = format!("SELECT {MSG_COLS}, thread_alias FROM messages WHERE channel_id = ?1 AND ");
            sql.push_str(if thread_id.is_some() { "thread_id = ?2" } else { "thread_id IS NULL" });
            let mut p: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(channel_id.to_string())];
            if let Some(t) = thread_id {
                p.push(Box::new(t));
            }
            if let Some(b) = before_id {
                let cursor_seq: Option<i64> = conn.query_row("SELECT seq FROM messages WHERE id = ?1", params![b], |r| r.get(0)).ok();
                let cursor_seq = cursor_seq.unwrap_or(b);
                sql.push_str(&format!(" AND seq < ?{}", p.len() + 1));
                p.push(Box::new(cursor_seq));
            }
            sql.push_str(&format!(" ORDER BY seq DESC LIMIT ?{}", p.len() + 1));
            p.push(Box::new(limit as i64));
            let mut stmt = conn.prepare(&sql).unwrap();
            stmt.query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                let mut m = message_row(r, 0)?;
                m["alias"] = json!(r.get::<_, Option<String>>(10)?);
                Ok(m)
            })
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        rows.reverse();
        let mut out = self.attach_files(rows);
        if thread_id.is_none() && !out.is_empty() {
            let ids: Vec<i64> = out.iter().filter_map(|m| m["id"].as_i64()).collect();
            let placeholders = vec!["?"; ids.len()].join(",");
            let counts: std::collections::HashMap<i64, (i64, f64)> = {
                let conn = self.conn.lock().unwrap();
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT thread_id, COUNT(*), MAX(ts) FROM messages WHERE thread_id IN ({placeholders}) GROUP BY thread_id"
                    ))
                    .unwrap();
                stmt.query_map(params_from_iter(ids.iter()), |r| {
                    Ok((r.get::<_, i64>(0)?, (r.get::<_, i64>(1)?, r.get::<_, f64>(2)?)))
                })
                .unwrap()
                .filter_map(Result::ok)
                .collect()
            };
            for m in &mut out {
                let id = m["id"].as_i64().unwrap_or_default();
                let stats = counts.get(&id).copied();
                m["reply_count"] = json!(stats.map(|(count, _)| count).unwrap_or(0));
                if let Some((_, ts)) = stats { m["last_reply_ts"] = json!(ts); }
            }
        }
        out
    }

    pub fn thread_size(&self, thread_id: i64) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE thread_id = ?1",
            params![thread_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    pub fn thread_reply_stats(&self, thread_id: i64) -> Option<(i64, Option<f64>)> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*), MAX(ts) FROM messages WHERE thread_id = ?1",
            params![thread_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        ).ok()
    }

    // ------------------------------------------------------------- search

    /// Full-text search over message text, best match first (bm25) unless
    /// `newest_first`. Each hit is the message plus its channel/group names
    /// and a `snippet` where matched terms are wrapped in \u{1}…\u{2} (clients
    /// escape the text, then swap the markers for their highlight markup).
    ///
    /// `channel_id`/`group_id`/`author` narrow the scope. `agent_id` restricts
    /// hits to channels that agent is a member of — the same visibility rule
    /// as inbound fan-out — for the agent-protocol search frame. `user`
    /// restricts hits to groups that user is a member of (the UI search path;
    /// pass None for a privileged caller). `match_any` switches from
    /// all-terms to any-term matching (AI answer retrieval).
    #[allow(clippy::too_many_arguments)]
    pub fn search_messages(
        &self,
        query: &str,
        match_any: bool,
        channel_id: Option<&str>,
        group_id: Option<&str>,
        author: Option<&str>,
        agent_id: Option<&str>,
        user: Option<&str>,
        newest_first: bool,
        limit: usize,
        offset: usize,
    ) -> Vec<Value> {
        self.search_messages_ext(
            query, match_any, channel_id, group_id, author, agent_id, user, newest_first, false,
            None, limit, offset,
        )
    }

    /// [`search_messages`] plus the attachment controls the search UIs expose:
    /// `has_files` keeps only messages carrying an attachment, and `file_type`
    /// (`image`/`video`/`audio`/`pdf`/`doc`) narrows to one kind. Attachment
    /// *filenames* are always part of the match, so "budget.xlsx" surfaces the
    /// message that carried it even when the text says nothing. With an empty
    /// query but `has_files`/`file_type` set, this browses every message with a
    /// (matching) attachment, newest first. Every hit carries its
    /// `attachments` array so callers can render file chips.
    #[allow(clippy::too_many_arguments)]
    pub fn search_messages_ext(
        &self,
        query: &str,
        match_any: bool,
        channel_id: Option<&str>,
        group_id: Option<&str>,
        author: Option<&str>,
        agent_id: Option<&str>,
        user: Option<&str>,
        newest_first: bool,
        has_files: bool,
        file_type: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Vec<Value> {
        let Some((mut sql, mut p)) =
            message_search_sql(query, match_any, channel_id, group_id, author, agent_id, user, has_files, file_type, false)
        else {
            return Vec::new();
        };
        let rows: Vec<Value> = {
            let conn = self.conn.lock().unwrap();
            // Text hits first (best bm25), then filename-only hits; newest_first
            // and browse mode both just order by recency.
            if newest_first || query.trim().is_empty() {
                sql.push_str(" ORDER BY m.seq DESC");
            } else {
                sql.push_str(" ORDER BY (th.mid IS NOT NULL) DESC, th.score ASC, m.seq DESC");
            }
            sql.push_str(&format!(" LIMIT ?{} OFFSET ?{}", p.len() + 1, p.len() + 2));
            p.push(Box::new(limit as i64));
            p.push(Box::new(offset as i64));
            let mut stmt = conn.prepare(&sql).unwrap();
            stmt.query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                let mut msg = message_row(r, 0)?;
                msg["channel_name"] = json!(r.get::<_, String>(10)?);
                let is_dm = r.get::<_, String>(14)? == "agent_dm";
                msg["group_id"] = json!(if is_dm { DM_GROUP_ID.into() } else { r.get::<_, String>(11)? });
                msg["group_name"] = json!(if is_dm { DM_GROUP_NAME.into() } else { r.get::<_, String>(12)? });
                msg["snippet"] = json!(r.get::<_, String>(13)?);
                Ok(msg)
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
        };
        // Surface each hit's files so the search UIs can render chips/thumbnails.
        self.attach_files(rows)
    }

    /// How many hits [`Store::search_messages_ext`] has in all, counting no
    /// further than `cap` (a search header shows "1000+", and counting every
    /// hit of a common word would cost more than the page itself).
    #[allow(clippy::too_many_arguments)]
    pub fn count_messages_ext(
        &self,
        query: &str,
        match_any: bool,
        channel_id: Option<&str>,
        group_id: Option<&str>,
        author: Option<&str>,
        user: Option<&str>,
        has_files: bool,
        file_type: Option<&str>,
        cap: usize,
    ) -> usize {
        let Some((sql, mut p)) =
            message_search_sql(query, match_any, channel_id, group_id, author, None, user, has_files, file_type, true)
        else {
            return 0;
        };
        let sql = format!("SELECT COUNT(*) FROM ({sql} LIMIT ?{})", p.len() + 1);
        p.push(Box::new(cap as i64));
        let conn = self.conn.lock().unwrap();
        conn.query_row(&sql, params_from_iter(p.iter().map(|b| b.as_ref())), |r| r.get::<_, i64>(0))
            .map(|n| n as usize)
            .unwrap_or(0)
    }

    /// Channels whose name or topic contains `query` (case-insensitive),
    /// most recently active first, one page of them, plus the total number of
    /// hits when `count` asks for it (an extra query, so only on request).
    /// `visible_to` limits hits to groups that user belongs to (None =
    /// privileged caller, no filter); `scope` narrows them to a channel or
    /// group.
    pub fn search_channels_page(
        &self, query: &str, visible_to: Option<&str>, scope: NameScope<'_>, limit: usize, offset: usize, count: bool,
    ) -> (Vec<Value>, Option<usize>) {
        let mut p: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(like_pattern(query))];
        let mut filter = String::from(
            "WHERE c.kind != 'agent_dm' AND (c.name LIKE ?1 ESCAPE '\\' OR c.topic LIKE ?1 ESCAPE '\\')",
        );
        if let Some(user) = visible_to {
            filter.push_str(&format!(" AND {}", user_sees_channel(p.len() + 1)));
            p.push(Box::new(user.to_string()));
        }
        if let Some(cid) = scope.channel_id {
            filter.push_str(&format!(" AND c.id = ?{}", p.len() + 1));
            p.push(Box::new(cid.to_string()));
        }
        if let Some(gid) = scope.group_id {
            // Agent DMs are never channel hits, so their group has none.
            filter.push_str(&format!(" AND c.group_id = ?{}", p.len() + 1));
            p.push(Box::new(gid.to_string()));
        }
        let from = format!("FROM channels c LEFT JOIN groups g ON g.id = c.group_id {filter}");
        let conn = self.conn.lock().unwrap();
        let total = count.then(|| {
            conn.query_row(&format!("SELECT COUNT(*) {from}"), params_from_iter(p.iter().map(|b| b.as_ref())), |r| r.get::<_, i64>(0))
                .map_or(0, |n| n as usize)
        });
        // Ties (channels with no messages yet) fall back to the name, then the
        // id, so offset pages never overlap or skip.
        let sql = format!(
            "SELECT c.id, c.group_id, c.name, c.topic, c.hidden, COALESCE(g.name, '') {from} \
             ORDER BY {} DESC NULLS LAST, c.name, c.id \
             LIMIT ?{} OFFSET ?{}",
            last_seq_in("c.id"),
            p.len() + 1,
            p.len() + 2,
        );
        p.push(Box::new(limit as i64));
        p.push(Box::new(offset as i64));
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "group_id": r.get::<_, String>(1)?,
                    "name": r.get::<_, String>(2)?,
                    "topic": r.get::<_, String>(3)?,
                    "hidden": r.get::<_, i64>(4)? != 0,
                    "group_name": r.get::<_, String>(5)?,
                }))
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        (rows, total)
    }

    /// Groups whose name or description contains `query` (case-insensitive),
    /// most recently active first, one page of them, plus the total number of
    /// hits when `count` asks for it. `visible_to` limits hits to the user's
    /// groups, like [`Store::search_channels_page`]. A group's activity counts only the channels
    /// the caller can see, so the order can't hint at traffic in a private
    /// channel. Scoped to a channel there are no group hits; to a group, at
    /// most that group.
    pub fn search_groups_page(
        &self, query: &str, visible_to: Option<&str>, scope: NameScope<'_>, limit: usize, offset: usize, count: bool,
    ) -> (Vec<Value>, Option<usize>) {
        if scope.channel_id.is_some() {
            return (Vec::new(), count.then_some(0));
        }
        let mut p: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(like_pattern(query))];
        let mut filter = String::from("WHERE (name LIKE ?1 ESCAPE '\\' OR description LIKE ?1 ESCAPE '\\')");
        let mut channel_clause = String::new();
        if let Some(user) = visible_to {
            let i = p.len() + 1;
            filter.push_str(&format!(
                " AND (groups.is_public = 1 OR EXISTS (SELECT 1 FROM memberships mu WHERE mu.member_type = 'user' \
                   AND mu.member_id = ?{i} AND mu.group_id = groups.id))"
            ));
            channel_clause = format!(
                " AND (groups.is_public = 1 OR EXISTS (SELECT 1 FROM memberships mc WHERE mc.member_type = 'user' \
                   AND mc.member_id = ?{i} AND mc.group_id = groups.id AND (mc.channel_id = '' OR mc.channel_id = c2.id)))"
            );
            p.push(Box::new(user.to_string()));
        }
        if let Some(gid) = scope.group_id {
            filter.push_str(&format!(" AND id = ?{}", p.len() + 1));
            p.push(Box::new(gid.to_string()));
        }
        let from = format!("FROM groups {filter}");
        let conn = self.conn.lock().unwrap();
        let total = count.then(|| {
            conn.query_row(&format!("SELECT COUNT(*) {from}"), params_from_iter(p.iter().map(|b| b.as_ref())), |r| r.get::<_, i64>(0))
                .map_or(0, |n| n as usize)
        });
        let sql = format!(
            "SELECT id, name, description, hidden {from} \
             ORDER BY (SELECT MAX({}) \
                       FROM channels c2 WHERE c2.group_id = groups.id AND c2.kind != 'agent_dm'{channel_clause}) \
               DESC NULLS LAST, name, id \
             LIMIT ?{} OFFSET ?{}",
            last_seq_in("c2.id"),
            p.len() + 1,
            p.len() + 2,
        );
        p.push(Box::new(limit as i64));
        p.push(Box::new(offset as i64));
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "description": r.get::<_, String>(2)?,
                    "hidden": r.get::<_, i64>(3)? != 0,
                }))
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        (rows, total)
    }

    /// Threads someone has explicitly renamed whose name contains `query`
    /// (case-insensitive), most recently active first, plus the total number
    /// of hits when `count` asks for it. Unnamed threads are left to message search: their "name" is
    /// just the root's text, which already matches there. Scope and
    /// visibility follow [`Store::search_messages_ext`]: `user` = None is a
    /// privileged caller (every regular channel, no agent DMs) unless
    /// `dm_owner` adds that person's own DMs back.
    #[allow(clippy::too_many_arguments)]
    pub fn search_threads(
        &self,
        query: &str,
        channel_id: Option<&str>,
        group_id: Option<&str>,
        user: Option<&str>,
        dm_owner: Option<&str>,
        limit: usize,
        offset: usize,
        count: bool,
    ) -> (Vec<Value>, Option<usize>) {
        if query.trim().is_empty() {
            return (Vec::new(), count.then_some(0));
        }
        let (count_sql, page_sql, mut p) = thread_search_sql(query, channel_id, group_id, user, dm_owner);
        let conn = self.conn.lock().unwrap();
        let total = count.then(|| {
            conn.query_row(&count_sql, params_from_iter(p.iter().map(|b| b.as_ref())), |r| r.get::<_, i64>(0))
                .map_or(0, |n| n as usize)
        });
        let sql = format!("{page_sql} LIMIT ?{} OFFSET ?{}", p.len() + 1, p.len() + 2);
        p.push(Box::new(limit as i64));
        p.push(Box::new(offset as i64));
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                let is_dm = r.get::<_, String>(6)? == "agent_dm";
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "channel_id": r.get::<_, String>(1)?,
                    "alias": r.get::<_, String>(2)?,
                    "channel_name": r.get::<_, String>(3)?,
                    "group_id": if is_dm { DM_GROUP_ID.to_string() } else { r.get::<_, String>(4)? },
                    "group_name": if is_dm { DM_GROUP_NAME.to_string() } else { r.get::<_, String>(5)? },
                    "reply_count": r.get::<_, i64>(7)?,
                    "last_activity": r.get::<_, f64>(8)?,
                }))
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        (rows, total)
    }

    // ------------------------------------------------------------- files

    pub fn file(&self, file_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, channel_id, message_id, filename, mime, size, ts FROM files WHERE id = ?1",
            params![file_id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?, "channel_id": r.get::<_, String>(1)?,
                    "message_id": r.get::<_, i64>(2)?, "filename": r.get::<_, String>(3)?,
                    "mime": r.get::<_, String>(4)?, "size": r.get::<_, i64>(5)?,
                    "ts": r.get::<_, f64>(6)?,
                }))
            },
        )
        .ok()
    }

    pub fn file_path(&self, file_id: &str) -> PathBuf {
        self.files_dir.join(file_id)
    }

    /// Page individual files in a channel, optionally restricted to one
    /// thread (root included). File rows, rather than messages, are the paging
    /// unit so a multi-file message cannot make page sizes uneven.
    pub fn list_attachments(
        &self,
        channel_id: &str,
        thread_id: Option<i64>,
        file_type: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> Vec<Value> {
        let kind = file_type.and_then(|kind| file_kind_predicate(kind, "f"))
            .map(|p| format!(" AND {p}"))
            .unwrap_or_default();
        let thread = if thread_id.is_some() {
            " AND (m.id = ?2 OR m.thread_id = ?2)"
        } else { "" };
        let limit_i = if thread_id.is_some() { 3 } else { 2 };
        let offset_i = limit_i + 1;
        let sql = format!(
            "SELECT f.id, f.filename, f.mime, f.size, f.channel_id, f.message_id, \
                    m.thread_id, m.author_type, m.author_id, m.author_name, m.text, m.ts, \
                    CASE \
                      WHEN m.thread_id IS NOT NULL THEN COALESCE(NULLIF(r.thread_alias, ''), substr(r.text, 1, 140)) \
                      WHEN NULLIF(m.thread_alias, '') IS NOT NULL OR EXISTS (SELECT 1 FROM messages rp WHERE rp.thread_id = m.id) \
                        THEN COALESCE(NULLIF(m.thread_alias, ''), substr(m.text, 1, 140)) \
                      ELSE NULL END \
             FROM files f JOIN messages m ON m.id = f.message_id \
             LEFT JOIN messages r ON r.id = m.thread_id \
             WHERE f.channel_id = ?1{thread}{kind} \
             ORDER BY m.seq DESC, f.rowid DESC LIMIT ?{limit_i} OFFSET ?{offset_i}"
        );
        let conn = self.conn.lock().unwrap();
        let map = |r: &rusqlite::Row<'_>| Ok(json!({
            "id": r.get::<_, String>(0)?, "filename": r.get::<_, String>(1)?,
            "mime": r.get::<_, String>(2)?, "size": r.get::<_, i64>(3)?,
            "channel_id": r.get::<_, String>(4)?, "message_id": r.get::<_, i64>(5)?,
            "thread_id": r.get::<_, Option<i64>>(6)?, "author_type": r.get::<_, String>(7)?,
            "author_id": r.get::<_, String>(8)?, "author_name": r.get::<_, Option<String>>(9)?,
            "message_text": r.get::<_, String>(10)?, "ts": r.get::<_, f64>(11)?,
            "thread_name": r.get::<_, Option<String>>(12)?,
        }));
        let mut stmt = conn.prepare(&sql).unwrap();
        if let Some(root) = thread_id {
            stmt.query_map(params![channel_id, root, limit as i64, offset as i64], map)
                .unwrap().filter_map(Result::ok).collect()
        } else {
            stmt.query_map(params![channel_id, limit as i64, offset as i64], map)
                .unwrap().filter_map(Result::ok).collect()
        }
    }

    /// Remove one attachment row and its bytes, leaving its message and any
    /// sibling attachments intact. Returns the refreshed parent message.
    pub fn delete_attachment(&self, file_id: &str) -> Option<Value> {
        let message_id;
        {
            let conn = self.conn.lock().unwrap();
            message_id = conn.query_row(
                "SELECT message_id FROM files WHERE id = ?1", params![file_id], |r| r.get::<_, i64>(0),
            ).ok()?;
            conn.execute("DELETE FROM files WHERE id = ?1", params![file_id]).ok()?;
        }
        self.unlink_files(&[file_id.to_string()]);
        self.message(message_id)
    }

    fn attach_files(&self, mut messages: Vec<Value>) -> Vec<Value> {
        if messages.is_empty() {
            return messages;
        }
        let ids: Vec<i64> = messages.iter().filter_map(|m| m["id"].as_i64()).collect();
        let placeholders = vec!["?"; ids.len()].join(",");
        let mut by_message: std::collections::HashMap<i64, Vec<Value>> = Default::default();
        {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT message_id, id, filename, mime, size FROM files \
                     WHERE message_id IN ({placeholders}) ORDER BY rowid"
                ))
                .unwrap();
            let rows = stmt
                .query_map(params_from_iter(ids.iter()), |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        json!({
                            "id": r.get::<_, String>(1)?, "filename": r.get::<_, String>(2)?,
                            "mime": r.get::<_, String>(3)?, "size": r.get::<_, i64>(4)?,
                        }),
                    ))
                })
                .unwrap()
                .filter_map(Result::ok);
            for (mid, f) in rows {
                by_message.entry(mid).or_default().push(f);
            }
        }
        for m in &mut messages {
            let id = m["id"].as_i64().unwrap_or_default();
            m["attachments"] = Value::Array(by_message.remove(&id).unwrap_or_default());
        }
        self.attach_reactions(&mut messages);
        messages
    }

    /// Aggregates the reactions rows onto each message as
    /// `[{emoji, users: [...]}]`, emoji groups in first-reaction order and
    /// users in reaction order. Always set (empty array included) so a
    /// `message_update` merge on the clients can clear the last chip.
    fn attach_reactions(&self, messages: &mut [Value]) {
        let ids: Vec<i64> = messages.iter().filter_map(|m| m["id"].as_i64()).collect();
        if ids.is_empty() {
            return;
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let mut by_message: std::collections::HashMap<i64, Vec<(String, Vec<(String, Value)>)>> =
            Default::default();
        {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT r.message_id, r.emoji, r.username, r.reactor_type, r.reactor_id, \
                     CASE WHEN r.reactor_type = 'agent' THEN a.name ELSE u.display_name END FROM reactions r \
                     LEFT JOIN agents a ON r.reactor_type = 'agent' AND a.id = r.reactor_id \
                     LEFT JOIN users u ON r.reactor_type = 'user' AND u.username = r.reactor_id \
                     WHERE r.message_id IN ({placeholders}) ORDER BY r.reacted_at, r.rowid"
                ))
                .unwrap();
            let rows = stmt
                .query_map(params_from_iter(ids.iter()), |r| {
                    let legacy = r.get::<_, String>(2)?;
                    let kind = r.get::<_, String>(3)?;
                    let id = r.get::<_, String>(4)?;
                    let name = r.get::<_, Option<String>>(5)?.filter(|n| !n.is_empty()).unwrap_or_else(|| legacy.clone());
                    Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, legacy, json!({"type": kind, "id": id, "name": name})))
                })
                .unwrap()
                .filter_map(Result::ok);
            for (mid, emoji, user, reactor) in rows {
                let groups = by_message.entry(mid).or_default();
                match groups.iter_mut().find(|g| g.0 == emoji) {
                    Some(g) => g.1.push((user, reactor)),
                    None => groups.push((emoji, vec![(user, reactor)])),
                }
            }
        }
        for m in messages.iter_mut() {
            let id = m["id"].as_i64().unwrap_or_default();
            let groups = by_message.remove(&id).unwrap_or_default();
            m["reactions"] = Value::Array(
                groups
                    .into_iter()
                    .map(|(emoji, entries)| { let (users, reactors): (Vec<_>, Vec<_>) = entries.into_iter().unzip(); json!({"emoji": emoji, "users": users, "reactors": reactors}) })
                    .collect(),
            );
        }
    }

    fn unlink_files(&self, file_ids: &[String]) {
        for id in file_ids {
            if let Err(error) = std::fs::remove_file(self.files_dir.join(id)) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(file_id = %id, %error, "failed to delete attachment bytes");
                }
            }
        }
    }

    // ------------------------------------------------------------- stars

    pub fn star_message(&self, username: &str, channel_id: &str, message_id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO stars (username, channel_id, message_id, starred_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(username, message_id) DO NOTHING",
            params![username, channel_id, message_id, now()],
        )
        .unwrap()
            > 0
    }

    pub fn unstar_message(&self, username: &str, message_id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM stars WHERE username = ?1 AND message_id = ?2",
            params![username, message_id],
        )
        .unwrap()
            > 0
    }

    // --------------------------------------------------------- reactions

    pub fn add_reaction(
        &self,
        username: &str,
        channel_id: &str,
        message_id: i64,
        emoji: &str,
    ) -> bool {
        self.add_typed_reaction("user", username, username, channel_id, message_id, emoji)
    }

    pub fn add_agent_reaction(&self, id: &str, name: &str, channel_id: &str, message_id: i64, emoji: &str) -> bool {
        self.add_typed_reaction("agent", id, name, channel_id, message_id, emoji)
    }

    fn add_typed_reaction(&self, kind: &str, id: &str, legacy: &str, channel_id: &str, message_id: i64, emoji: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO reactions (channel_id, message_id, username, emoji, reacted_at, reactor_type, reactor_id) \
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 \
             WHERE NOT EXISTS (SELECT 1 FROM reactions WHERE message_id = ?2 \
               AND emoji = ?4 AND reactor_type = ?6 AND reactor_id = ?7) \
             ON CONFLICT(message_id, username, emoji) DO NOTHING",
            params![channel_id, message_id, legacy, emoji, now(), kind, id],
        )
        .unwrap()
            > 0
    }

    pub fn remove_reaction(&self, username: &str, message_id: i64, emoji: &str) -> bool {
        self.remove_typed_reaction("user", username, message_id, emoji)
    }

    pub fn remove_agent_reaction(&self, id: &str, message_id: i64, emoji: &str) -> bool {
        self.remove_typed_reaction("agent", id, message_id, emoji)
    }

    fn remove_typed_reaction(&self, kind: &str, id: &str, message_id: i64, emoji: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM reactions WHERE reactor_type = ?1 AND reactor_id = ?2 AND message_id = ?3 AND emoji = ?4",
            params![kind, id, message_id, emoji],
        )
        .unwrap()
            > 0
    }

    /// The user's starred messages in a channel (newest star first). Thread
    /// replies carry their `root` message too so the UI can open the thread.
    pub fn user_stars(&self, username: &str, channel_id: &str) -> Vec<Value> {
        let rows: Vec<Value> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT m.id, m.seq, m.channel_id, m.thread_id, m.author_type, m.author_id, \
                     m.author_name, m.text, m.ts, m.meta, s.starred_at, \
                     r.id, r.seq, r.channel_id, r.thread_id, r.author_type, r.author_id, \
                     r.author_name, r.text, r.ts, r.meta \
                     FROM stars s JOIN messages m ON m.id = s.message_id \
                     LEFT JOIN messages r ON r.id = m.thread_id \
                     WHERE s.username = ?1 AND s.channel_id = ?2 ORDER BY s.starred_at DESC",
                )
                .unwrap();
            stmt.query_map(params![username, channel_id], |r| {
                let mut star = message_row(r, 0)?;
                star["starred_at"] = json!(r.get::<_, f64>(10)?);
                star["root"] = match r.get::<_, Option<i64>>(11)? {
                    Some(_) => message_row(r, 11)?,
                    None => Value::Null,
                };
                Ok(star)
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
        };
        self.attach_files(rows)
    }

    // ------------------------------------------------------------- reads

    /// Advance the user's read marker (None = channel max id). Monotonic —
    /// a stale ack never moves it backwards. Returns the effective marker.
    pub fn mark_read(&self, username: &str, channel_id: &str, message_id: Option<i64>) -> i64 {
        let conn = self.conn.lock().unwrap();
        let target = match message_id {
            Some(id) => id.max(0),
            None => conn
                .query_row(
                    "SELECT COALESCE(MAX(id), 0) FROM messages WHERE channel_id = ?1",
                    params![channel_id],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0),
        };
        conn.execute(
            "INSERT INTO reads (username, channel_id, last_read_id, updated_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(username, channel_id) DO UPDATE SET \
             last_read_id = MAX(last_read_id, excluded.last_read_id), updated_at = excluded.updated_at",
            params![username, channel_id, target, now()],
        )
        .unwrap();
        conn.query_row(
            "SELECT last_read_id FROM reads WHERE username = ?1 AND channel_id = ?2",
            params![username, channel_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    /// Per-channel unread state: `{channel_id: {count, mentions, last_read_id}}`.
    /// Unread = **top-level** messages newer than the marker, own messages
    /// excluded (thread replies surface via thread unreads, not here).
    /// Mentions count @you messages (any thread) newer than the marker.
    pub fn unread_counts(&self, username: &str, channel_ids: &[String]) -> Value {
        if channel_ids.is_empty() {
            return json!({});
        }
        let placeholders = vec!["?"; channel_ids.len()].join(",");
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT c.id, COALESCE(r.last_read_id, 0), COUNT(m.id), \
                   (SELECT COUNT(*) FROM mentions mn \
                     JOIN messages mm ON mm.id = mn.message_id \
                     LEFT JOIN thread_reads tr ON tr.username = ?1 AND tr.thread_id = mm.thread_id \
                     WHERE mn.channel_id = c.id AND mn.username = ?1 \
                       AND mn.message_id > CASE WHEN mm.thread_id IS NULL \
                         THEN COALESCE(r.last_read_id, 0) ELSE COALESCE(tr.last_read_id, 0) END) \
                 FROM channels c \
                 LEFT JOIN reads r ON r.username = ?1 AND r.channel_id = c.id \
                 LEFT JOIN messages m ON m.channel_id = c.id \
                   AND m.thread_id IS NULL \
                   AND m.id > COALESCE(r.last_read_id, 0) \
                   AND NOT (m.author_type = 'user' AND m.author_id = ?2) \
                 WHERE c.id IN ({placeholders}) GROUP BY c.id"
            ))
            .unwrap();
        let mut p: Vec<Box<dyn rusqlite::ToSql>> =
            vec![Box::new(username.to_string()), Box::new(username.to_string())];
        for id in channel_ids {
            p.push(Box::new(id.clone()));
        }
        let mut out = serde_json::Map::new();
        let rows = stmt
            .query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .unwrap()
            .filter_map(Result::ok);
        for (cid, last_read, count, mentions) in rows {
            out.insert(
                cid,
                json!({"count": count, "mentions": mentions, "last_read_id": last_read}),
            );
        }
        Value::Object(out)
    }

    /// The channels represented in this user's visible sidebar, including only
    /// agent DMs owned by this user even when they administer the instance.
    pub fn visible_inbox_channels(&self, username: &str, instance_admin: bool) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT c.id FROM channels c \
             LEFT JOIN groups g ON g.id = c.group_id \
             LEFT JOIN user_prefs cp ON cp.username = ?1 AND cp.kind = 'channel' AND cp.item_id = c.id \
             LEFT JOIN user_prefs gp ON gp.username = ?1 AND gp.kind = 'group' AND gp.item_id = g.id \
             WHERE COALESCE(cp.hidden, 0) = 0 AND ( \
               (c.kind = 'agent_dm' AND c.dm_user_id = ?1) OR \
               (c.kind != 'agent_dm' AND g.id IS NOT NULL AND COALESCE(gp.hidden, 0) = 0 \
                 AND (?2 = 1 OR g.is_public = 1 OR EXISTS ( \
                   SELECT 1 FROM memberships m WHERE m.group_id = g.id \
                     AND m.member_type = 'user' AND m.member_id = ?1 \
                     AND (m.channel_id = '' OR m.channel_id = c.id)))))"
        ).unwrap();
        stmt.query_map(params![username, instance_admin as i64], |r| r.get(0))
            .unwrap().filter_map(Result::ok).collect()
    }

    /// A row is retained on delete so revisions remain monotone for a key.
    pub fn save_draft(&self, username: &str, channel_id: &str, thread_id: Option<i64>, body: &str, meta: &Value, client_id: &str) -> Value {
        let conn = self.conn.lock().unwrap();
        let tid = thread_id.unwrap_or(0);
        let clean = body.trim();
        let meta = if clean.is_empty() { json!({}) } else { meta.clone() };
        conn.execute(
            "INSERT INTO drafts(username, channel_id, thread_id, body, meta, rev, client_id, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7) \
             ON CONFLICT(username, channel_id, thread_id) DO UPDATE SET \
             body=excluded.body, meta=excluded.meta, rev=drafts.rev+1, \
             client_id=excluded.client_id, updated_at=excluded.updated_at",
            params![username, channel_id, tid, if clean.is_empty() { "" } else { body }, meta.to_string(), client_id, now()],
        ).unwrap();
        let (rev, updated_at): (i64, f64) = conn.query_row(
            "SELECT rev, updated_at FROM drafts WHERE username=?1 AND channel_id=?2 AND thread_id=?3",
            params![username, channel_id, tid], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        json!({"channel_id":channel_id,"thread_id":thread_id,"body":if clean.is_empty() { Value::Null } else { json!(body) },
            "meta":meta,"rev":rev,"client_id":client_id,"updated_at":updated_at})
    }

    pub fn delete_draft(&self, username: &str, channel_id: &str, thread_id: Option<i64>, if_rev: Option<i64>, client_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        let tid = thread_id.unwrap_or(0);
        let changed = conn.execute(
            "UPDATE drafts SET body='', meta='{}', rev=rev+1, client_id=?4, updated_at=?5 \
             WHERE username=?1 AND channel_id=?2 AND thread_id=?3 AND body<>'' AND (?6 IS NULL OR rev<=?6)",
            params![username, channel_id, tid, client_id, now(), if_rev],
        ).unwrap();
        if changed == 0 { return None; }
        let (rev, updated_at): (i64, f64) = conn.query_row(
            "SELECT rev, updated_at FROM drafts WHERE username=?1 AND channel_id=?2 AND thread_id=?3",
            params![username, channel_id, tid], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        Some(json!({"channel_id":channel_id,"thread_id":thread_id,"body":null,
            "meta":{},"rev":rev,"client_id":client_id,"updated_at":updated_at}))
    }

    /// Return the draft state at the point a message consumed it. The update
    /// and read share the store lock, so the response identifies the exact row
    /// that won the revision check, even with another device saving at once.
    pub fn consume_draft_on_send(&self, username: &str, channel_id: &str, thread_id: Option<i64>, rev: i64, client_id: &str) -> Value {
        let conn = self.conn.lock().unwrap();
        let tid = thread_id.unwrap_or(0);
        let changed = conn.execute(
            "UPDATE drafts SET body='', meta='{}', rev=rev+1, client_id=?4, updated_at=?5 \
             WHERE username=?1 AND channel_id=?2 AND thread_id=?3 AND body<>'' AND rev<=?6",
            params![username, channel_id, tid, client_id, now(), rev],
        ).unwrap();
        let row = conn.query_row(
            "SELECT body,meta,rev,client_id,updated_at FROM drafts \
             WHERE username=?1 AND channel_id=?2 AND thread_id=?3",
            params![username, channel_id, tid], |r| {
                let body: String = r.get(0)?;
                let meta: String = r.get(1)?;
                Ok(json!({"channel_id":channel_id,"thread_id":thread_id,
                    "body":if body.is_empty() { Value::Null } else { json!(body) },
                    "meta":serde_json::from_str::<Value>(&meta).unwrap_or_else(|_|json!({})),
                    "rev":r.get::<_,i64>(2)?,"client_id":r.get::<_,String>(3)?,
                    "updated_at":r.get::<_,f64>(4)?}))
            },
        ).optional().unwrap();
        json!({"deleted":changed>0,"row":row})
    }

    pub fn draft_owners_for_channel(&self, channel_id: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT username FROM drafts WHERE channel_id=?1 AND body<>''").unwrap();
        stmt.query_map(params![channel_id], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    pub fn draft_owners_for_group(&self, group_id: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT d.username FROM drafts d JOIN channels c ON c.id=d.channel_id WHERE c.group_id=?1 AND d.body<>''").unwrap();
        stmt.query_map(params![group_id], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    pub fn draft_owners_for_agent_dm(&self, agent_id: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT d.username FROM drafts d JOIN channels c ON c.id=d.channel_id WHERE c.kind='agent_dm' AND c.dm_agent_id=?1 AND d.body<>''").unwrap();
        stmt.query_map(params![agent_id], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    pub fn agent_dm_owners(&self, agent_id: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT dm_user_id FROM channels WHERE kind='agent_dm' AND dm_agent_id=?1 AND dm_user_id IS NOT NULL").unwrap();
        stmt.query_map(params![agent_id], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
    }

    pub fn list_drafts(&self, username: &str, instance_admin: bool) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT d.channel_id,d.thread_id,d.body,d.meta,d.rev,d.client_id,d.updated_at, \
             c.name,c.group_id,COALESCE(g.name, 'Direct messages'),c.kind, \
             COALESCE(NULLIF(root.thread_alias,''),substr(root.text,1,140)) \
             FROM drafts d JOIN channels c ON c.id=d.channel_id \
             LEFT JOIN groups g ON g.id=c.group_id \
             LEFT JOIN messages root ON root.id=d.thread_id AND root.channel_id=c.id AND root.thread_id IS NULL \
             WHERE d.username=?1 AND d.body<>'' AND (d.thread_id=0 OR root.id IS NOT NULL) \
             AND ((c.kind='agent_dm' AND c.dm_user_id=?1 AND EXISTS (SELECT 1 FROM agents a WHERE a.id=c.dm_agent_id) \
               AND (?2=1 OR EXISTS (SELECT 1 FROM agent_dm_policies p WHERE p.agent_id=c.dm_agent_id AND p.is_public=1) \
                 OR EXISTS (SELECT 1 FROM agent_dm_grants x WHERE x.agent_id=c.dm_agent_id AND x.username=?1))) \
              OR (c.kind<>'agent_dm' AND g.id IS NOT NULL AND (?2=1 OR g.is_public=1 OR EXISTS ( \
                SELECT 1 FROM memberships m WHERE m.group_id=g.id AND m.member_type='user' AND m.member_id=?1 \
                  AND (m.channel_id='' OR m.channel_id=c.id))))) \
             ORDER BY d.updated_at DESC"
        ).unwrap();
        stmt.query_map(params![username, instance_admin as i64], |r| {
            let tid: i64 = r.get(1)?;
            let kind: String = r.get(10)?;
            let meta: String = r.get(3)?;
            Ok(json!({"channel_id":r.get::<_,String>(0)?,"thread_id":if tid==0 { None } else { Some(tid) },
                "body":r.get::<_,String>(2)?,"meta":serde_json::from_str::<Value>(&meta).unwrap_or_else(|_|json!({})),
                "rev":r.get::<_,i64>(4)?,"client_id":r.get::<_,String>(5)?,"updated_at":r.get::<_,f64>(6)?,
                "channel_name":r.get::<_,String>(7)?,"group_id":if kind=="agent_dm" {DM_GROUP_ID.to_string()} else {r.get::<_,String>(8)?},
                "group_name":r.get::<_,String>(9)?,"thread_title":r.get::<_,Option<String>>(11)?}))
        }).unwrap().filter_map(Result::ok).collect()
    }

    /// Earliest actionable message in each visible conversation. Visibility is
    /// supplied by the caller; thread hides deliberately do not apply here.
    pub fn pending_approvals(&self, channel_ids: &[String], limit: usize) -> (Vec<Value>, usize, Option<f64>) {
        if channel_ids.is_empty() {
            return (vec![], 0, None);
        }
        let conn = self.conn.lock().unwrap();
        let placeholders = vec!["?"; channel_ids.len()].join(",");
        let sql = format!(
            "SELECT m.id, m.seq, m.channel_id, m.thread_id, m.author_type, \
            m.author_id, m.author_name, m.text, m.ts, m.meta, \
            c.name, c.group_id, COALESCE(g.name, ''), c.kind, root.thread_alias, root.text \
            FROM messages m JOIN channels c ON c.id = m.channel_id \
            LEFT JOIN groups g ON g.id = c.group_id \
            LEFT JOIN messages root ON root.id = m.thread_id \
            WHERE m.id IN (SELECT id FROM messages WHERE {APPROVAL_PREDICATE} \
                AND channel_id IN ({placeholders})) \
            ORDER BY m.seq, m.id"
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt
            .query_map(params_from_iter(channel_ids.iter()), |r| {
                Ok((
                    message_row(r, 0)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, Option<String>>(14)?,
                    r.get::<_, Option<String>>(15)?,
                ))
            })
            .unwrap();
        let mut items: Vec<Value> = Vec::new();
        let mut indices: HashMap<(String, Option<i64>), usize> = HashMap::new();
        let mut total = 0;
        let mut next_expiry: Option<f64> = None;
        let now = now();
        for row in rows.filter_map(Result::ok) {
            let (message, channel_name, group_id, group_name, channel_kind, alias, root_text) = row;
            let meta = &message["meta"];
            if !crate::notify_actions::pending(meta)
                || meta["expires_at"]
                    .as_f64()
                    .is_some_and(|expires| expires <= now)
            {
                continue;
            }
            if let Some(expires) = meta["expires_at"].as_f64() {
                next_expiry = Some(next_expiry.map_or(expires, |first| first.min(expires)));
            }
            total += 1;
            let channel_id = message["channel_id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let thread_id = message["thread_id"].as_i64();
            let key = (channel_id, thread_id);
            if let Some(&index) = indices.get(&key) {
                items[index]["pending_count"] =
                    json!(items[index]["pending_count"].as_u64().unwrap_or(0) + 1);
            } else {
                indices.insert(key, items.len());
                items.push(json!({
                    "kind": if thread_id.is_some() { "thread" } else { "channel" },
                    "channel_id": message["channel_id"], "channel_name": channel_name,
                    "group_id": if channel_kind == "agent_dm" { DM_GROUP_ID } else { &group_id },
                    "group_name": if channel_kind == "agent_dm" { DM_GROUP_NAME } else { &group_name },
                    "thread_id": thread_id,
                    "title": alias.filter(|s| !s.trim().is_empty()).or(root_text)
                        .map(|s| s.chars().take(200).collect::<String>()),
                    "pending_count": 1, "message": message,
                }));
            }
        }
        items.sort_by(|a, b| {
            a["message"]["ts"]
                .as_f64()
                .unwrap_or(0.0)
                .total_cmp(&b["message"]["ts"].as_f64().unwrap_or(0.0))
        });
        items.truncate(limit);
        (items, total, next_expiry)
    }

    /// Every unexpired pending request in one conversation (a channel's top
    /// level, or one thread), oldest first: what "Resolve all" on an
    /// approvals card shows and then acts on. Visibility is the caller's.
    pub fn pending_approval_messages(&self, channel_id: &str, thread_id: Option<i64>) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT id, seq, channel_id, thread_id, author_type, author_id, author_name, text, ts, meta \
            FROM messages WHERE {APPROVAL_PREDICATE} AND channel_id = ?1 \
            AND ((?2 IS NULL AND thread_id IS NULL) OR thread_id = ?2) ORDER BY seq, id"
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        let now = now();
        stmt.query_map(params![channel_id, thread_id], |r| message_row(r, 0))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|m| crate::notify_actions::pending(&m["meta"])
                && !m["meta"]["expires_at"].as_f64().is_some_and(|e| e <= now))
            .collect()
    }

    pub fn expired_option_ids(&self) -> Vec<i64> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT id FROM messages WHERE {APPROVAL_PREDICATE} \
            AND json_type(meta, '$.options') = 'array' \
            AND CAST(json_extract(meta, '$.expires_at') AS REAL) <= ?1"
        );
        let mut stmt = conn.prepare(&sql).unwrap();
        stmt.query_map(params![now()], |r| r.get(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Unread conversations in the channels visible in the caller's sidebar.
    /// Aggregate in SQLite before returning at most three previews per item.
    /// This is independent of `my_threads` so its limit and participation
    /// rules cannot hide a mention in another person's thread.
    pub fn unread_inbox(&self, username: &str, channel_ids: &[String], limit: usize) -> Vec<Value> {
        self.unread_inbox_page(username, channel_ids, limit).0
    }

    /// Return the bounded items and the full conversation count.
    pub fn unread_inbox_page(&self, username: &str, channel_ids: &[String], limit: usize) -> (Vec<Value>, usize) {
        if channel_ids.is_empty() || limit == 0 { return (Vec::new(), 0); }
        let placeholders = (0..channel_ids.len()).map(|i| format!("?{}", i + 2))
            .collect::<Vec<_>>().join(",");
        let limit_param = channel_ids.len() + 2;
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "WITH visible_channels AS MATERIALIZED ( \
               SELECT id FROM channels WHERE id IN ({placeholders}) \
             ), participant_threads AS MATERIALIZED ( \
               SELECT DISTINCT COALESCE(thread_id, id) AS thread_id FROM messages \
               WHERE author_type = 'user' AND author_id = ?1 \
             ), mentioned_threads AS MATERIALIZED ( \
               SELECT DISTINCT m.thread_id FROM mentions mn \
               JOIN messages m ON m.id = mn.message_id \
               LEFT JOIN thread_reads tr ON tr.username = ?1 AND tr.thread_id = m.thread_id \
               WHERE mn.username = ?1 AND m.thread_id IS NOT NULL \
                 AND m.id > COALESCE(tr.last_read_id, 0) \
             ), eligible_threads AS MATERIALIZED ( \
               SELECT p.thread_id FROM participant_threads p \
               LEFT JOIN thread_hides h ON h.username = ?1 AND h.thread_id = p.thread_id \
               WHERE h.thread_id IS NULL \
               UNION SELECT thread_id FROM mentioned_threads \
             ), unread_messages AS MATERIALIZED ( \
               SELECT m.id, m.channel_id, m.thread_id, m.ts \
               FROM visible_channels vc \
               LEFT JOIN reads r ON r.username = ?1 AND r.channel_id = vc.id \
               CROSS JOIN messages m \
               WHERE m.channel_id = vc.id AND m.thread_id IS NULL \
                 AND m.id IN (SELECT recent.id FROM messages recent INDEXED BY idx_messages_channel \
                   WHERE recent.channel_id = vc.id AND recent.thread_id IS NULL \
                     AND recent.id > COALESCE(r.last_read_id, 0) \
                     AND NOT (recent.author_type = 'user' AND recent.author_id = ?1) \
                   ORDER BY recent.id DESC LIMIT 100) \
               UNION ALL \
               SELECT m.id, m.channel_id, m.thread_id, m.ts \
               FROM eligible_threads et \
               JOIN messages root ON root.id = et.thread_id \
               JOIN visible_channels vc ON vc.id = root.channel_id \
               LEFT JOIN thread_reads tr ON tr.username = ?1 AND tr.thread_id = et.thread_id \
               CROSS JOIN messages m \
               WHERE m.thread_id = et.thread_id AND m.channel_id = vc.id \
                 AND m.id IN (SELECT recent.id FROM messages recent INDEXED BY idx_messages_thread \
                   WHERE recent.thread_id = et.thread_id AND recent.channel_id = vc.id \
                     AND recent.id > COALESCE(tr.last_read_id, 0) \
                     AND NOT (recent.author_type = 'user' AND recent.author_id = ?1) \
                   ORDER BY recent.id DESC LIMIT 100) \
             ), totals_raw AS ( \
               SELECT channel_id, thread_id, COUNT(*) AS unread, \
                      MIN(id) AS first_unread_id, MAX(id) AS ack_through_id, MAX(ts) AS latest_ts \
               FROM unread_messages GROUP BY channel_id, thread_id \
             ), totals AS ( \
               SELECT t.*, (SELECT COUNT(*) FROM mentions mn INDEXED BY idx_mentions_user_channel \
                 JOIN messages mm ON mm.id = mn.message_id \
                 WHERE mn.username = ?1 AND mn.channel_id = t.channel_id \
                   AND mm.thread_id IS t.thread_id \
                   AND mn.message_id > CASE WHEN t.thread_id IS NULL THEN \
                     COALESCE((SELECT last_read_id FROM reads \
                       WHERE username = ?1 AND channel_id = t.channel_id), 0) ELSE \
                     COALESCE((SELECT last_read_id FROM thread_reads \
                       WHERE username = ?1 AND thread_id = t.thread_id), 0) END \
               ) AS mentions FROM totals_raw t \
             ), top_items AS MATERIALIZED ( \
               SELECT *, COUNT(*) OVER () AS total FROM totals \
               ORDER BY (mentions > 0) DESC, latest_ts DESC LIMIT ?{limit_param} \
             ) \
             SELECT p.id, p.seq, p.channel_id, p.thread_id, p.author_type, p.author_id, \
                    p.author_name, p.text, p.ts, p.meta, \
                    a.unread, a.mentions, \
                    CASE WHEN a.thread_id IS NULL THEN ( \
                      SELECT first.id FROM messages first INDEXED BY idx_messages_channel \
                      WHERE first.channel_id = a.channel_id AND first.thread_id IS NULL \
                        AND first.id > COALESCE((SELECT last_read_id FROM reads \
                          WHERE username = ?1 AND channel_id = a.channel_id), 0) \
                        AND NOT (first.author_type = 'user' AND first.author_id = ?1) \
                      ORDER BY first.id ASC LIMIT 1 \
                    ) ELSE ( \
                      SELECT first.id FROM messages first INDEXED BY idx_messages_thread \
                      WHERE first.thread_id = a.thread_id \
                        AND first.id > COALESCE((SELECT last_read_id FROM thread_reads \
                          WHERE username = ?1 AND thread_id = a.thread_id), 0) \
                        AND NOT (first.author_type = 'user' AND first.author_id = ?1) \
                      ORDER BY first.id ASC LIMIT 1 \
                    ) END, a.ack_through_id, a.latest_ts, \
                    c.name, c.group_id, COALESCE(g.name, ''), c.kind, root.thread_alias, root.text, a.total \
             FROM top_items a JOIN messages p ON p.id IN ( \
               SELECT pm.id FROM messages pm \
               WHERE pm.channel_id = a.channel_id AND pm.thread_id IS a.thread_id \
                 AND pm.id BETWEEN a.first_unread_id AND a.ack_through_id \
                 AND NOT (pm.author_type = 'user' AND pm.author_id = ?1) \
               ORDER BY pm.id DESC LIMIT 3 \
             ) \
             JOIN channels c ON c.id = a.channel_id \
             LEFT JOIN groups g ON g.id = c.group_id \
             LEFT JOIN messages root ON root.id = a.thread_id \
             ORDER BY (a.mentions > 0) DESC, a.latest_ts DESC, p.id ASC"
        );
        let mut params: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(username.to_string())];
        params.extend(channel_ids.iter().cloned().map(|id| Box::new(id) as Box<dyn rusqlite::ToSql>));
        params.push(Box::new(limit.min(i64::MAX as usize) as i64));
        let mut stmt = conn.prepare(&sql).unwrap();
        let rows = stmt.query_map(params_from_iter(params.iter().map(|p| p.as_ref())), |r| {
            let message = message_row(r, 0)?;
            Ok((message, r.get::<_, i64>(10)?, r.get::<_, i64>(11)?,
                r.get::<_, i64>(12)?, r.get::<_, i64>(13)?, r.get::<_, f64>(14)?,
                r.get::<_, String>(15)?, r.get::<_, String>(16)?, r.get::<_, String>(17)?,
                r.get::<_, String>(18)?, r.get::<_, Option<String>>(19)?,
                r.get::<_, Option<String>>(20)?, r.get::<_, i64>(21)?))
        }).unwrap();
        let mut items: Vec<Value> = Vec::new();
        let mut total = 0;
        let mut indices: HashMap<String, usize> = HashMap::new();
        for row in rows.filter_map(Result::ok) {
            let (message, unread, mentions, first_id, last_id, latest_ts,
                channel_name, group_id, group_name, channel_kind, alias, root_text, count) = row;
            total = count as usize;
            let thread_id = message["thread_id"].as_i64();
            let key = format!("{}:{}", thread_id.map_or("channel", |_| "thread"), thread_id.map_or_else(
                || message["channel_id"].as_str().unwrap_or_default().to_string(), |v| v.to_string()));
            let index = *indices.entry(key).or_insert_with(|| {
                items.push(json!({
                    "kind": if thread_id.is_some() { "thread" } else { "channel" },
                    "channel_id": message["channel_id"], "channel_name": channel_name,
                    "group_id": if channel_kind == "agent_dm" { DM_GROUP_ID } else { &group_id },
                    "group_name": if channel_kind == "agent_dm" { DM_GROUP_NAME } else { &group_name },
                    "thread_id": thread_id,
                    "title": alias.filter(|s| !s.trim().is_empty()).or(root_text)
                        .map(|s| s.chars().take(200).collect::<String>()),
                    "unread": unread, "mentions": mentions,
                    "first_unread_id": first_id, "ack_through_id": last_id,
                    "latest_ts": latest_ts, "previews": []
                }));
                items.len() - 1
            });
            let mut preview = message;
            if let Some(s) = preview["text"].as_str() {
                preview["text"] = json!(s.chars().take(200).collect::<String>());
            }
            items[index]["previews"].as_array_mut().unwrap().push(preview);
        }
        (items, total)
    }

    /// Validate only the requested conversations and advance all accepted
    /// markers atomically. The returned rows are ready for per-item WS events.
    pub fn mark_unreads_read_batch(
        &self, username: &str, visible_ids: &[String], requested: &[(String, String, i64)],
    ) -> Result<Vec<(String, String, String, i64)>, String> {
        let visible: std::collections::HashSet<&str> = visible_ids.iter().map(String::as_str).collect();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut applied = Vec::new();
        for (kind, id, ack) in requested {
            let (channel_id, current, max_unread) = if kind == "channel" {
                if !visible.contains(id.as_str()) { continue; }
                let row: Option<(i64, i64)> = tx.query_row(
                    "SELECT COALESCE(r.last_read_id, 0), COALESCE(MAX(m.id), 0) \
                     FROM channels c LEFT JOIN reads r ON r.username = ?1 AND r.channel_id = c.id \
                     LEFT JOIN messages m ON m.channel_id = c.id AND m.thread_id IS NULL \
                       AND m.id > COALESCE(r.last_read_id, 0) \
                       AND NOT (m.author_type = 'user' AND m.author_id = ?1) \
                     WHERE c.id = ?2 GROUP BY c.id",
                    params![username, id], |r| Ok((r.get(0)?, r.get(1)?)),
                ).optional().map_err(|e| e.to_string())?;
                let Some((current, maximum)) = row else { continue; };
                (id.clone(), current, maximum)
            } else if kind == "thread" {
                let Ok(thread_id) = id.parse::<i64>() else { continue; };
                let row: Option<(String, i64, i64)> = tx.query_row(
                    "SELECT root.channel_id, COALESCE(tr.last_read_id, 0), COALESCE(MAX(m.id), 0) \
                     FROM messages root \
                     LEFT JOIN thread_reads tr ON tr.username = ?1 AND tr.thread_id = root.id \
                     LEFT JOIN thread_hides h ON h.username = ?1 AND h.thread_id = root.id \
                     LEFT JOIN messages m ON m.thread_id = root.id \
                       AND m.id > COALESCE(tr.last_read_id, 0) \
                       AND NOT (m.author_type = 'user' AND m.author_id = ?1) \
                     WHERE root.id = ?2 AND root.thread_id IS NULL \
                       AND ((h.thread_id IS NULL AND ( \
                         (root.author_type = 'user' AND root.author_id = ?1) OR EXISTS ( \
                           SELECT 1 FROM messages own WHERE own.thread_id = root.id \
                             AND own.author_type = 'user' AND own.author_id = ?1))) OR EXISTS ( \
                         SELECT 1 FROM mentions mn JOIN messages mm ON mm.id = mn.message_id \
                         WHERE mn.username = ?1 AND mm.thread_id = root.id \
                           AND mm.id > COALESCE(tr.last_read_id, 0))) \
                     GROUP BY root.id",
                    params![username, thread_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                ).optional().map_err(|e| e.to_string())?;
                let Some((channel_id, current, maximum)) = row else { continue; };
                if !visible.contains(channel_id.as_str()) { continue; }
                (channel_id, current, maximum)
            } else { continue; };
            if max_unread == 0 { continue; }
            let target = (*ack).min(max_unread);
            if target <= current { continue; }
            let table = if kind == "channel" { "reads" } else { "thread_reads" };
            let key = if kind == "channel" { "channel_id" } else { "thread_id" };
            let sql = format!(
                "INSERT INTO {table} (username, {key}, last_read_id, updated_at) VALUES (?1, ?2, ?3, ?4) \
                 ON CONFLICT(username, {key}) DO UPDATE SET \
                 last_read_id = MAX(last_read_id, excluded.last_read_id), updated_at = excluded.updated_at"
            );
            if kind == "channel" {
                tx.execute(&sql, params![username, id, target, now()]).map_err(|e| e.to_string())?;
            } else {
                let thread_id: i64 = id.parse().map_err(|_| "Invalid thread id".to_string())?;
                tx.execute(&sql, params![username, thread_id, target, now()]).map_err(|e| e.to_string())?;
            }
            applied.push((kind.clone(), id.clone(), channel_id, target));
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(applied)
    }

    // ---------------------------------------------------------- mentions

    /// Record which users a message @mentioned (called by the hub at post
    /// time with already-matched usernames).
    pub fn add_mentions(&self, message_id: i64, channel_id: &str, usernames: &[String]) {
        if usernames.is_empty() {
            return;
        }
        let conn = self.conn.lock().unwrap();
        for user in usernames {
            conn.execute(
                "INSERT INTO mentions (message_id, channel_id, username) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(message_id, username) DO NOTHING",
                params![message_id, channel_id, user],
            )
            .unwrap();
        }
    }

    // ------------------------------------------------------- thread reads

    /// Advance the user's per-thread read marker (None = thread max id).
    /// Monotonic like `mark_read`. Returns the effective marker.
    pub fn mark_thread_read(
        &self,
        username: &str,
        thread_id: i64,
        message_id: Option<i64>,
    ) -> i64 {
        let conn = self.conn.lock().unwrap();
        let target = match message_id {
            Some(id) => id.max(0),
            None => conn
                .query_row(
                    "SELECT COALESCE(MAX(id), 0) FROM messages WHERE thread_id = ?1",
                    params![thread_id],
                    |r| r.get::<_, i64>(0),
                )
                .unwrap_or(0),
        };
        conn.execute(
            "INSERT INTO thread_reads (username, thread_id, last_read_id, updated_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(username, thread_id) DO UPDATE SET \
             last_read_id = MAX(last_read_id, excluded.last_read_id), updated_at = excluded.updated_at",
            params![username, thread_id, target, now()],
        )
        .unwrap();
        conn.query_row(
            "SELECT last_read_id FROM thread_reads WHERE username = ?1 AND thread_id = ?2",
            params![username, thread_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    /// Unread replies after the user's marker, excluding their own replies.
    pub fn thread_unread_count(&self, username: &str, thread_id: i64) -> i64 {
        self.conn.lock().unwrap().query_row(
            "SELECT COUNT(*) FROM messages m WHERE m.thread_id = ?2 \
             AND m.id > COALESCE((SELECT last_read_id FROM thread_reads \
                 WHERE username = ?1 AND thread_id = ?2), 0) \
             AND NOT (m.author_type = 'user' AND m.author_id = ?1)",
            params![username, thread_id], |r| r.get(0),
        ).unwrap_or(0)
    }

    /// Dismiss a thread from the user's inbox/sidebar. The messages stay in
    /// the channel; the row just stops coming back from `my_threads` until
    /// the user posts in the thread again (see hub `post_user_message_opts`).
    pub fn hide_thread(&self, username: &str, thread_id: i64) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO thread_hides (username, thread_id, hidden_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(username, thread_id) DO NOTHING",
            params![username, thread_id, now()],
        )
        .unwrap();
    }

    pub fn unhide_thread(&self, username: &str, thread_id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM thread_hides WHERE username = ?1 AND thread_id = ?2",
            params![username, thread_id],
        )
        .unwrap()
            > 0
    }

    /// The user's threads inbox: every thread they participate in (authored
    /// the root or any reply), newest activity first, minus threads they
    /// dismissed. Each row is the root message plus channel/group names,
    /// reply stats, and the user's unread reply count (own replies excluded).
    pub fn my_threads(&self, username: &str, limit: usize) -> Vec<Value> {
        let rows: Vec<Value> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT r.id, r.seq, r.channel_id, r.thread_id, r.author_type, r.author_id, \
                       r.author_name, r.text, r.ts, r.meta, \
                       c.name, c.group_id, COALESCE(g.name, ''), \
                       COUNT(m.id), MAX(m.id), MAX(m.seq), MAX(m.ts), \
                       COALESCE(tr.last_read_id, 0), \
                       SUM(CASE WHEN m.id > COALESCE(tr.last_read_id, 0) \
                             AND NOT (m.author_type = 'user' AND m.author_id = ?1) \
                           THEN 1 ELSE 0 END), \
                       r.thread_alias, c.kind \
                     FROM messages r \
                     JOIN channels c ON c.id = r.channel_id \
                     LEFT JOIN groups g ON g.id = c.group_id \
                     JOIN messages m ON m.thread_id = r.id \
                     LEFT JOIN thread_reads tr ON tr.username = ?1 AND tr.thread_id = r.id \
                     WHERE r.thread_id IS NULL AND ( \
                       (r.author_type = 'user' AND r.author_id = ?1) \
                       OR EXISTS (SELECT 1 FROM messages p WHERE p.thread_id = r.id \
                            AND p.author_type = 'user' AND p.author_id = ?1)) \
                     AND NOT EXISTS (SELECT 1 FROM thread_hides h \
                            WHERE h.username = ?1 AND h.thread_id = r.id) \
                     GROUP BY r.id ORDER BY MAX(m.seq) DESC LIMIT ?2",
                )
                .unwrap();
            stmt.query_map(params![username, limit as i64], |r| {
                let mut root = message_row(r, 0)?;
                root["reply_count"] = json!(r.get::<_, i64>(13)?);
                root["alias"] = json!(r.get::<_, Option<String>>(19)?);
                let is_dm = r.get::<_, String>(20)? == "agent_dm";
                Ok(json!({
                    "root": root,
                    "channel_id": r.get::<_, String>(2)?,
                    "channel_name": r.get::<_, String>(10)?,
                    "group_id": if is_dm { DM_GROUP_ID.into() } else { r.get::<_, String>(11)? },
                    "group_name": if is_dm { DM_GROUP_NAME.into() } else { r.get::<_, String>(12)? },
                    "reply_count": r.get::<_, i64>(13)?,
                    "last_reply_id": r.get::<_, i64>(14)?,
                    "last_reply_ts": r.get::<_, f64>(16)?,
                    "last_read_id": r.get::<_, i64>(17)?,
                    "unread": r.get::<_, i64>(18)?,
                }))
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
        };
        rows
    }

    // ------------------------------------------------------------- pins

    pub fn pin_message(&self, channel_id: &str, message_id: i64, pinned_by: Option<&str>) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO pins (channel_id, message_id, pinned_by, pinned_at) VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(channel_id, message_id) DO NOTHING",
            params![channel_id, message_id, pinned_by, now()],
        )
        .unwrap()
            > 0
    }

    pub fn unpin_message(&self, channel_id: &str, message_id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM pins WHERE channel_id = ?1 AND message_id = ?2",
            params![channel_id, message_id],
        )
        .unwrap()
            > 0
    }

    pub fn pin_count(&self, channel_id: &str) -> i64 {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM pins WHERE channel_id = ?1",
            params![channel_id],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    pub fn channel_pins(&self, channel_id: &str) -> Vec<Value> {
        let rows: Vec<Value> = {
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT m.id, m.seq, m.channel_id, m.thread_id, m.author_type, m.author_id, \
                     m.author_name, m.text, m.ts, m.meta, p.pinned_by, p.pinned_at, \
                     (SELECT COUNT(*) FROM messages r WHERE r.thread_id = m.id), \
                     (SELECT MAX(ts) FROM messages r WHERE r.thread_id = m.id) \
                     FROM pins p JOIN messages m ON m.id = p.message_id \
                     WHERE p.channel_id = ?1 ORDER BY p.pinned_at DESC",
                )
                .unwrap();
            stmt.query_map(params![channel_id], |r| {
                let mut msg = message_row(r, 0)?;
                msg["pinned_by"] = json!(r.get::<_, Option<String>>(10)?);
                msg["pinned_at"] = json!(r.get::<_, f64>(11)?);
                msg["reply_count"] = json!(r.get::<_, i64>(12)?);
                if let Some(ts) = r.get::<_, Option<f64>>(13)? { msg["last_reply_ts"] = json!(ts); }
                Ok(msg)
            })
            .unwrap()
            .filter_map(Result::ok)
            .collect()
        };
        self.attach_files(rows)
    }

    // ------------------------------------------------------------- agents

    fn agent_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "name": r.get::<_, String>(1)?,
            "source": r.get::<_, String>(2)?,
            "requires_mention": r.get::<_, i64>(3)? != 0,
            "last_seen": r.get::<_, f64>(4)?,
            "has_avatar": r.get::<_, i64>(5)? != 0,
            "avatar_v": r.get::<_, i64>(6)?,
            "tts_accent": r.get::<_, String>(7)?,
            "tts_voices": {
                "openai": r.get::<_, String>(8)?,
                "groq": r.get::<_, String>(9)?,
            },
        }))
    }

    /// Remember an agent seen on a connection (upsert; refreshes name/flags).
    pub fn upsert_agent(
        &self,
        id: &str,
        name: &str,
        source: &str,
        requires_mention: bool,
        has_avatar: bool,
        avatar_v: i64,
    ) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agents (id, name, source, requires_mention, last_seen, has_avatar, avatar_v) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, source = excluded.source, \
             requires_mention = excluded.requires_mention, last_seen = excluded.last_seen, \
             has_avatar = excluded.has_avatar, avatar_v = excluded.avatar_v",
            params![id, name, source, requires_mention as i64, now(), has_avatar as i64, avatar_v],
        )
        .unwrap();
    }

    pub fn update_agent_tts(
        &self,
        id: &str,
        accent: &str,
        voice_openai: &str,
        voice_groq: &str,
    ) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agents SET tts_accent = ?1, tts_voice_openai = ?2, tts_voice_groq = ?3 \
             WHERE id = ?4",
            params![accent, voice_openai, voice_groq, id],
        )
        .unwrap();
    }

    pub fn known_agents(&self) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, source, requires_mention, last_seen, has_avatar, avatar_v, \
                 tts_accent, tts_voice_openai, tts_voice_groq \
                 FROM agents ORDER BY name",
            )
            .unwrap();
        stmt.query_map([], |r| Self::agent_row(r))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    pub fn agent(&self, id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, name, source, requires_mention, last_seen, has_avatar, avatar_v, \
             tts_accent, tts_voice_openai, tts_voice_groq \
             FROM agents WHERE id = ?1",
            params![id],
            |r| Self::agent_row(r),
        )
        .ok()
    }

    pub fn remove_agent(&self, id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM agent_usage WHERE agent_id = ?1", params![id]).unwrap();
        conn.execute("DELETE FROM agent_usage_routing WHERE agent_id = ?1", params![id]).unwrap();
        conn.execute("DELETE FROM agent_dm_grants WHERE agent_id = ?1", params![id]).unwrap();
        conn.execute("DELETE FROM agent_dm_policies WHERE agent_id = ?1", params![id]).unwrap();
        conn.execute("DELETE FROM agents WHERE id = ?1", params![id]).unwrap() > 0
    }

    pub fn agent_usage_routing(&self, agent_id: &str) -> Option<Value> {
        let conn = self.conn.lock().unwrap();
        let routing: String = conn.query_row(
            "SELECT routing FROM agent_usage_routing WHERE agent_id = ?1",
            [agent_id], |row| row.get(0),
        ).ok()?;
        serde_json::from_str(&routing).ok()
    }

    pub fn set_agent_usage_routing(&self, agent_id: &str, routing: &Value) -> bool {
        self.conn.lock().unwrap().execute(
            "INSERT INTO agent_usage_routing (agent_id, routing) VALUES (?1, ?2)
             ON CONFLICT(agent_id) DO UPDATE SET routing = excluded.routing
             WHERE routing != excluded.routing",
            params![agent_id, routing.to_string()],
        ).unwrap() > 0
    }

    pub fn set_agent_usage(&self, agent_id: &str, provider: &str, snapshot: &Value, captured_at: f64) {
        let account = snapshot["account"].as_str().unwrap_or("default");
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agent_usage (agent_id, account, provider, snapshot, captured_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(agent_id, account) DO UPDATE SET
             provider = excluded.provider, snapshot = excluded.snapshot,
             captured_at = excluded.captured_at, updated_at = excluded.updated_at",
            params![agent_id, account, provider, snapshot.to_string(), captured_at, now()],
        ).unwrap();
    }

    pub fn agent_usage(&self, agent_id: &str) -> Option<Value> {
        self.agent_usage_snapshots(agent_id, None).into_iter().next()
    }

    pub fn agent_usage_snapshots(&self, agent_id: &str, account: Option<&str>) -> Vec<Value> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT provider, snapshot, captured_at, updated_at, account FROM agent_usage
             WHERE agent_id = ?1 AND (?2 IS NULL OR account = ?2) ORDER BY updated_at DESC",
        ).unwrap();
        stmt.query_map(params![agent_id, account], |r| {
            let snapshot: String = r.get(1)?;
            let mut value: Value = serde_json::from_str(&snapshot).unwrap_or(Value::Null);
            if !value.is_object() { value = json!({}); }
            value["provider"] = json!(r.get::<_, String>(0)?);
            value["captured_at"] = json!(r.get::<_, f64>(2)?);
            value["updated_at"] = json!(r.get::<_, f64>(3)?);
            value["account"] = json!(r.get::<_, String>(4)?);
            Ok(value)
        }).unwrap().filter_map(Result::ok).collect()
    }

    /// Access through a DM grant or a channel where the agent is a member.
    pub fn user_can_see_agent_usage(&self, username: &str, privileged: bool, agent_id: &str) -> bool {
        privileged || self.user_can_start_agent_dm(username, agent_id)
            || self.channels_for_agent(agent_id).iter().any(|(group, channel)| {
                if channel.is_empty() {
                    self.group_channels(group).iter().any(|room| {
                        room["id"].as_str().is_some_and(|id| self.user_can_see_channel(username, id))
                    })
                } else {
                    self.user_can_see_channel(username, channel)
                }
            })
    }

    // ------------------------------------------------------------- push tokens

    /// Register (or refresh) a device token under its owning account. A token
    /// moving between accounts (shared device, new sign-in) re-homes to the
    /// latest owner.
    pub fn upsert_push_token(&self, username: &str, token: &str, platform: &str) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO push_tokens (token, platform, username, updated_at) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(token) DO UPDATE SET platform = excluded.platform, \
             username = excluded.username, updated_at = excluded.updated_at, \
             action_context = '', action_version = 0",
            params![token, platform, username, now()],
        )
        .unwrap();
    }

    /// A non-secret registration context prevents a notification from a prior
    /// account/server session acting through the credentials currently stored.
    /// Refresh preserves pending cards only when the device proves continuity.
    pub fn register_action_push_token(
        &self, username: &str, token: &str, platform: &str, previous: &str,
    ) -> String {
        let conn = self.conn.lock().unwrap();
        let existing: Option<String> = conn.query_row(
            "SELECT action_context FROM push_tokens WHERE token = ?1 AND username = ?2 AND action_version = 1",
            params![token,username], |r| r.get(0),
        ).ok();
        let context = existing.filter(|s| !s.is_empty() && s == previous).unwrap_or_else(new_token);
        conn.execute(
            "INSERT INTO push_tokens(token, platform, username, updated_at, action_context, action_version) \
             VALUES (?1,?2,?3,?4,?5,1) ON CONFLICT(token) DO UPDATE SET platform=excluded.platform, \
             username=excluded.username, updated_at=excluded.updated_at, \
             action_context=excluded.action_context, action_version=1",
            params![token,platform,username,now(),context],
        ).unwrap();
        context
    }

    #[cfg(test)]
    pub fn push_action_context(&self, token: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT action_context FROM push_tokens WHERE token = ?1 AND action_version = 1",
            params![token], |r| r.get::<_,String>(0)).ok().filter(|s| !s.is_empty())
    }

    pub fn owns_push_action_context(&self, username: &str, context: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        !context.is_empty() && conn.query_row(
            "SELECT 1 FROM push_tokens WHERE username = ?1 AND action_context = ?2 AND action_version = 1",
            params![username,context], |_| Ok(())).is_ok()
    }

    pub fn delete_push_token(&self, token: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM push_tokens WHERE token = ?1", params![token]).unwrap() > 0
    }

    pub fn list_push_tokens(&self) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT token FROM push_tokens").unwrap();
        stmt.query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    }

    /// Device tokens that should receive a push for a message in *channel_id*:
    /// tokens owned by enabled accounts that can see the channel — members of
    /// its group, or instance admins (who, like privileged sockets, see
    /// everything). `exclude_user` skips the author's own devices.
    pub fn push_tokens_for_channel(
        &self,
        channel_id: &str,
        exclude_user: Option<&str>,
    ) -> Vec<String> {
        self.push_targets_for_channel(channel_id, exclude_user).into_iter().map(|(token, _)| token).collect()
    }

    /// Read the context alongside the visibility-filtered token. Looking it up
    /// later could attach a new account's context to a push selected for its
    /// previous owner during a concurrent device re-registration.
    pub fn push_targets_for_channel(
        &self,
        channel_id: &str,
        exclude_user: Option<&str>,
    ) -> Vec<(String, Option<String>)> {
        let Some(chan) = self.channel(channel_id) else {
            return Vec::new();
        };
        if chan["kind"] == "agent_dm" {
            let owner = chan["dm_user_id"].as_str().unwrap_or_default();
            if exclude_user == Some(owner) { return Vec::new(); }
            let conn = self.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT pt.token, CASE WHEN pt.action_version = 1 THEN NULLIF(pt.action_context, '') END FROM push_tokens pt JOIN users u ON u.username = pt.username WHERE pt.username = ?1 AND u.disabled = 0").unwrap();
            return stmt.query_map(params![owner], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect();
        }
        let group_id = chan["group_id"].as_str().unwrap_or_default().to_string();
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT pt.token, CASE WHEN pt.action_version = 1 THEN NULLIF(pt.action_context, '') END FROM push_tokens pt \
                 JOIN users u ON u.username = pt.username \
                 WHERE u.disabled = 0 AND u.username != ?1 \
                 AND (u.instance_role = 'admin' OR EXISTS ( \
                     SELECT 1 FROM memberships m WHERE m.group_id = ?2 \
                     AND m.member_type = 'user' AND m.member_id = u.username \
                     AND (m.channel_id = '' OR m.channel_id = ?3)))",
            )
            .unwrap();
        stmt.query_map(params![exclude_user.unwrap_or(""), group_id, channel_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    }

    /// Give tokens registered before accounts existed (username = '') to the
    /// migrated single user, so their devices keep receiving pushes.
    pub fn claim_unowned_push_tokens(&self, username: &str) {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE push_tokens SET username = ?1 WHERE username = ''",
            params![username],
        )
        .unwrap();
    }
}

/// thread_reads/thread_hides have no channel_id column; scope the delete via
/// the thread's root message. Must run before the channel's messages are
/// deleted.
fn delete_thread_reads_for_channel(conn: &Connection, channel_id: &str) {
    for table in ["thread_reads", "thread_hides"] {
        conn.execute(
            &format!(
                "DELETE FROM {table} WHERE thread_id IN \
                 (SELECT id FROM messages WHERE channel_id = ?1)"
            ),
            params![channel_id],
        )
        .unwrap();
    }
}

fn insert_member(
    conn: &Connection,
    group_id: &str,
    channel_id: Option<&str>,
    member_type: &str,
    member_id: &str,
    role: &str,
) {
    conn.execute(
        "INSERT INTO memberships (group_id, channel_id, member_type, member_id, role, added_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
         ON CONFLICT(group_id, channel_id, member_type, member_id) DO UPDATE SET role = excluded.role",
        params![group_id, channel_id.unwrap_or(""), member_type, member_id, role, now()],
    )
    .unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn store() -> Store {
        Store::open_in_memory().unwrap()
    }

    #[test]
    fn drafts_are_private_revisioned_and_scoped_to_postable_channels() {
        let s = store();
        s.create_user("ana", "Ana", None, "member").unwrap();
        s.create_user("bob", "Bob", None, "member").unwrap();
        let group = s.create_group("Team", "", None);
        let gid = group["id"].as_str().unwrap();
        let channel = s.create_channel(gid, "main", "");
        let cid = channel["id"].as_str().unwrap();
        s.add_member(gid, "user", "ana", "member", None);
        let root = s.add_message(cid, "First line\nrest", "user", "ana", None, None, &[]);
        let tid = root["id"].as_i64().unwrap();
        s.rename_thread(tid, Some("Named thread"));
        let first = s.save_draft("ana", cid, Some(tid), "  hello  ", &json!({"addressed":["bot"]}), "a");
        assert_eq!(first["body"], "  hello  ");
        let second = s.save_draft("ana", cid, Some(tid), "changed", &json!({"reply_in_thread":true}), "b");
        assert!(second["rev"].as_i64().unwrap() > first["rev"].as_i64().unwrap());
        assert!(s.delete_draft("ana", cid, Some(tid), first["rev"].as_i64(), "a").is_none());
        assert!(s.list_drafts("bob", false).is_empty());
        s.set_pref_hidden("ana", "group", gid, true);
        let rows = s.list_drafts("ana", false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["thread_title"], "Named thread");
        assert_eq!(rows[0]["body"], "changed");
        s.remove_member_all(gid, "user", "ana");
        assert!(s.list_drafts("ana", false).is_empty());
        s.add_member(gid, "user", "ana", "member", None);
        let tombstone = s.delete_draft("ana", cid, Some(tid), second["rev"].as_i64(), "a").unwrap();
        assert!(s.list_drafts("ana", false).is_empty());
        let restored = s.save_draft("ana", cid, Some(tid), "again", &json!({}), "b");
        assert!(restored["rev"].as_i64().unwrap() > tombstone["rev"].as_i64().unwrap());
        s.delete_message(tid);
        assert!(s.list_drafts("ana", false).is_empty());
        let conn = s.conn.lock().unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM drafts WHERE channel_id=?1 AND thread_id=?2", params![cid, tid], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn drafts_respect_channel_scoped_membership_in_private_groups() {
        let s = store();
        s.create_user("ana", "Ana", None, "member").unwrap();
        let group = s.create_group("Private", "", None);
        let gid = group["id"].as_str().unwrap();
        s.set_group_public(gid, false);
        let x = s.create_channel(gid, "x", "");
        let y = s.create_channel(gid, "y", "");
        let xid = x["id"].as_str().unwrap();
        let yid = y["id"].as_str().unwrap();
        s.add_member(gid, "user", "ana", "member", Some(xid));
        s.save_draft("ana", xid, None, "visible", &json!({}), "device");
        s.save_draft("ana", yid, None, "hidden", &json!({}), "device");
        let rows = s.list_drafts("ana", false);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["channel_id"], xid);
    }

    #[test]
    fn drafts_clean_up_with_channel_group_and_user() {
        let s = store();
        s.create_user("ana", "Ana", None, "member").unwrap();
        let group = s.create_group("Team", "", None);
        let gid = group["id"].as_str().unwrap();
        s.add_member(gid, "user", "ana", "member", None);
        let c1 = s.create_channel(gid, "one", "");
        let c2 = s.create_channel(gid, "two", "");
        let a = c1["id"].as_str().unwrap();
        let b = c2["id"].as_str().unwrap();
        s.save_draft("ana", a, None, "one", &json!({}), "a");
        s.save_draft("ana", b, None, "two", &json!({}), "a");
        assert_eq!(s.list_drafts("ana", false).len(), 2);
        s.delete_channel(a);
        assert_eq!(s.list_drafts("ana", false).len(), 1);
        s.delete_group(gid);
        assert!(s.list_drafts("ana", false).is_empty());
        s.save_draft("ana", "orphan", None, "private", &json!({}), "a");
        s.delete_user_data("ana");
        let conn = s.conn.lock().unwrap();
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM drafts WHERE username='ana'", [], |r| r.get::<_,i64>(0)).unwrap(), 0);
    }

    #[test]
    fn clearing_channel_keeps_channel_drafts_and_removes_thread_drafts() {
        let s = store();
        s.create_user("ana", "Ana", None, "member").unwrap();
        let g = s.create_group("Team", "", None);
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        s.add_member(g["id"].as_str().unwrap(), "user", "ana", "member", None);
        let first = s.save_draft("ana", cid, None, "before clear", &json!({}), "web");
        let root = s.add_message(cid, "root", "user", "ana", None, None, &[]);
        s.save_draft("ana", cid, root["id"].as_i64(), "reply", &json!({}), "web");
        assert_eq!(s.clear_channel_messages(cid), 1);
        let kept = s.list_drafts("ana", false);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["body"], "before clear");
        assert_eq!(kept[0]["rev"], first["rev"]);
        let next = s.save_draft("ana", cid, None, "after clear", &json!({}), "phone");
        assert!(next["rev"].as_i64().unwrap() > first["rev"].as_i64().unwrap());
        assert_eq!(s.clear_channel_messages(cid), 0);
        assert_eq!(s.list_drafts("ana", false)[0]["body"], "after clear");
    }

    #[test]
    fn approvals_group_by_conversation_and_advance_after_resolution() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let tid = root["id"].as_i64().unwrap();
        s.hide_thread("tom", tid);
        let make = |text: &str, thread_id: Option<i64>| {
            let row = s.add_message(cid, text, "agent", "bot", None, thread_id, &[]);
            let id = row["id"].as_i64().unwrap();
            s.update_message_meta(
                id,
                &json!({"approval_inbox": true,
                "options": [{"id":"yes","label":"Yes"}], "resolved": null}),
            );
            id
        };
        let first = make("first", Some(tid));
        let second = make("second", Some(tid));
        let expiry = now() + 60.0;
        s.update_message_meta(second, &json!({"expires_at": expiry}));
        let top = make("channel", None);
        let legacy = s.add_message(cid, "old", "agent", "bot", None, None, &[]);
        s.update_message_meta(
            legacy["id"].as_i64().unwrap(),
            &json!({
            "options": [{"id":"yes"}], "resolved": null}),
        );
        let ids = vec![cid.to_string()];
        let (items, total, next_expiry) = s.pending_approvals(&ids, 20);
        assert_eq!(total, 3);
        // expires_at round-trips through meta JSON, which can drift in the last bit.
        assert!(next_expiry.is_some_and(|e| (e - expiry).abs() < 1e-3), "{next_expiry:?} vs {expiry}");
        assert_eq!(items.len(), 2);
        let thread = items.iter().find(|item| item["thread_id"] == tid).unwrap();
        assert_eq!(thread["message"]["id"], first);
        assert_eq!(thread["pending_count"], 2);
        assert!(items.iter().any(|item| item["message"]["id"] == top));
        let (limited, total, _) = s.pending_approvals(&ids, 1);
        assert_eq!(limited.len(), 1);
        assert_eq!(total, 3);
        s.resolve_options(first, Some("yes"), "tom", None).unwrap();
        let (items, total, _) = s.pending_approvals(&ids, 20);
        assert_eq!(total, 2);
        assert_eq!(
            items.iter().find(|item| item["thread_id"] == tid).unwrap()["message"]["id"],
            second
        );
        s.set_pref_hidden("tom", "channel", cid, true);
        assert!(s
            .pending_approvals(&s.visible_inbox_channels("tom", false), 20)
            .0
            .is_empty());
        assert!(s
            .pending_approvals(&s.visible_inbox_channels("stranger", false), 20)
            .0
            .is_empty());
    }

    #[test]
    fn expired_options_reject_people_but_allow_author_and_system() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let make = || {
            let row = s.add_message(cid, "permission", "agent", "bot", None, None, &[]);
            let id = row["id"].as_i64().unwrap();
            s.update_message_meta(
                id,
                &json!({"approval_inbox": true,
                "options": [{"id":"yes"}], "resolved": null, "expires_at": now()-0.1}),
            );
            id
        };
        let agent = make();
        let system = make();
        assert_eq!(
            s.resolve_options(agent, Some("yes"), "tom", None)
                .unwrap_err(),
            "This request has expired"
        );
        assert!(s.pending_approvals(&[cid.to_string()], 10).0.is_empty());
        assert_eq!(s.expired_option_ids(), vec![agent, system]);
        assert_eq!(
            s.resolve_options(agent, None, "agent", Some("Timed out"))
                .unwrap()["meta"]["resolved"]["by"],
            "agent"
        );
        assert_eq!(
            s.resolve_options(system, None, "system", Some("Expired — no decision"))
                .unwrap()["meta"]["resolved"]["by"],
            "system"
        );
        assert!(s.expired_option_ids().is_empty());
    }

    #[test]
    fn human_can_select_timed_option_before_expiry() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let row = s.add_message(cid, "permission", "agent", "bot", None, None, &[]);
        let id = row["id"].as_i64().unwrap();
        s.update_message_meta(
            id,
            &json!({"approval_inbox": true,
                "options": [{"id":"yes"}], "resolved": null, "expires_at": now()+60.0}),
        );

        let resolved = s.resolve_options(id, Some("yes"), "tom", None).unwrap();
        assert_eq!(resolved["meta"]["resolved"]["by"], "tom");
        assert_eq!(resolved["meta"]["resolved"]["option_id"], "yes");
    }

    #[test]
    fn approvals_include_pending_forms_and_action_tables() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let form = s.add_message(cid, "Form", "agent", "bot", None, None, &[]);
        s.update_message_meta(form["id"].as_i64().unwrap(), &json!({
            "approval_inbox": true, "form": {"fields": []}, "form_submitted": null}));
        let table = s.add_message(cid, "Table", "agent", "bot", None, None, &[]);
        s.update_message_meta(table["id"].as_i64().unwrap(), &json!({
            "approval_inbox": true, "table": {"buttons": [{"id":"submit"}]}, "table_submitted": null}));
        let (_, total, _) = s.pending_approvals(&[cid.to_string()], 10);
        assert_eq!(total, 2);
    }

    #[test]
    fn final_table_row_action_removes_the_approval_marker() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let message = s.add_message(cid, "Rows", "agent", "bot", None, None, &[]);
        let id = message["id"].as_i64().unwrap();
        s.update_message_meta(id, &json!({
            "approval_inbox": true,
            "table": {"buttons": [], "rows": [{"id": "r1", "actions": [{"id": "done"}]}]},
            "table_state": {"r1": {}}, "table_rows": {}, "table_submitted": null,
        }));
        assert_eq!(s.pending_approvals(&[cid.to_string()], 10).1, 1);
        let resolved = s.resolve_row(id, "r1", "done", "tom").unwrap();
        assert_eq!(resolved["meta"]["approval_inbox"], false);
        assert_eq!(s.pending_approvals(&[cid.to_string()], 10).1, 0);
    }

    #[test]
    fn malformed_meta_does_not_break_the_approval_index() {
        let s = store();
        let group = s.create_group("Review", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let cid = channel["id"].as_str().unwrap();
        let row = s.add_message(cid, "old", "agent", "bot", None, None, &[]);
        let id = row["id"].as_i64().unwrap();
        s.conn.lock().unwrap().execute("UPDATE messages SET meta = 'broken' WHERE id = ?1", params![id]).unwrap();
        assert!(s.pending_approvals(&[cid.to_string()], 10).0.is_empty());
        s.add_message(cid, "still writable", "agent", "bot", None, None, &[]);
    }

    #[test]
    fn notification_registration_requires_continuity_and_tracks_account_changes() {
        let s = store();
        let first = s.register_action_push_token("ana", "device", "android", "");
        assert!(s.owns_push_action_context("ana", &first));
        assert!(!s.owns_push_action_context("mal", &first));
        assert_eq!(s.register_action_push_token("ana", "device", "android", &first), first);
        let second = s.register_action_push_token("mal", "device", "android", &first);
        assert_ne!(second, first);
        assert!(!s.owns_push_action_context("ana", &first));
        s.upsert_push_token("mal", "device", "ios");
        assert!(s.push_action_context("device").is_none());
        assert!(!s.owns_push_action_context("mal", &second));
    }

    #[test]
    fn simultaneous_option_choices_and_agent_cancellation_have_one_winner() {
        use std::sync::{Arc, Barrier};
        let s = Arc::new(store());
        let group = s.create_group("Team", "", None);
        let channel = s.create_channel(group["id"].as_str().unwrap(), "general", "");
        let m = s.add_message(channel["id"].as_str().unwrap(), "Approve?", "agent", "bot", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();
        s.update_message_meta(mid, &json!({"options":[{"id":"yes"},{"id":"no"}],"resolved":null}));
        let barrier = Arc::new(Barrier::new(3));
        let threads: Vec<_> = [Some("yes"), Some("no"), None].into_iter().map(|choice| {
            let s = s.clone(); let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                s.resolve_options(mid, choice, if choice.is_none() { "agent" } else { "ana" }, None)
            })
        }).collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(results.iter().filter(|r| **r == Err("Options already resolved")).count(), 2);
        let winner = results.into_iter().find_map(Result::ok).unwrap();
        assert_eq!(s.message(mid).unwrap()["meta"]["resolved"], winner["meta"]["resolved"]);
    }

    fn disk_store() -> (Store, TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("agora.db")).unwrap();
        (store, dir)
    }

    fn attachment(name: &str) -> NewAttachment {
        NewAttachment {
            filename: name.into(),
            mime: "text/plain".into(),
            data: format!("contents of {name}").into_bytes(),
        }
    }

    fn attachment_id(message: &Value) -> String {
        message["attachments"][0]["id"].as_str().unwrap().to_string()
    }

    fn assert_attachment_deleted(store: &Store, file_id: &str) {
        assert!(store.file(file_id).is_none());
        assert!(!store.file_path(file_id).exists());
    }

    fn assert_attachment_kept(store: &Store, file_id: &str) {
        assert!(store.file(file_id).is_some());
        assert!(store.file_path(file_id).exists());
    }

    #[test]
    fn group_channel_crud_and_cascade() {
        let s = store();
        let g = s.create_group("Health", "fitness stuff", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        assert!(gid.starts_with("health-"));
        assert!(s.user_is_group_admin("tom", gid));
        let c = s.create_channel(gid, "workouts", "daily");
        let cid = c["id"].as_str().unwrap();
        s.add_message(cid, "hello", "user", "tom", Some("Tom"), None, &[]);
        s.create_message_template("tom", gid, "Daily", "Daily update", 50)
            .unwrap();
        assert_eq!(s.messages(cid, None, None, 50).len(), 1);
        assert!(s.delete_group(gid));
        assert!(s.group(gid).is_none());
        assert!(s.channel(cid).is_none());
        assert_eq!(s.messages(cid, None, None, 50).len(), 0);
        assert!(s.message_templates("tom", gid).is_empty());
    }

    #[test]
    fn message_templates_are_private_group_scoped_and_stably_ordered() {
        let s = store();
        let g1 = s.create_group("One", "", Some("tom"));
        let g2 = s.create_group("Two", "", Some("tom"));
        let a = s.create_message_template("tom", g1["id"].as_str().unwrap(), "First", "alpha", 50).unwrap().unwrap();
        let b = s.create_message_template("tom", g1["id"].as_str().unwrap(), "Second", "beta", 50).unwrap().unwrap();
        s.create_message_template("ana", g1["id"].as_str().unwrap(), "Other", "private", 50)
            .unwrap();
        s.create_message_template("tom", g2["id"].as_str().unwrap(), "Elsewhere", "hidden", 50)
            .unwrap();
        assert_eq!(s.message_templates("tom", g1["id"].as_str().unwrap()).len(), 2);
        assert!(s.message_templates("ana", g2["id"].as_str().unwrap()).is_empty());
        let updated = s.update_message_template(a["id"].as_str().unwrap(), "tom", g1["id"].as_str().unwrap(), "First edit", "changed").unwrap();
        assert_eq!(updated["text"], "changed");
        let rows = s.message_templates("tom", g1["id"].as_str().unwrap());
        assert_eq!(rows[0]["id"], a["id"]);
        assert_eq!(rows[1]["id"], b["id"]);
        assert!(s.update_message_template(a["id"].as_str().unwrap(), "ana", g1["id"].as_str().unwrap(), "x", "x").is_none());
        assert!(s.delete_message_template(b["id"].as_str().unwrap(), "tom", g1["id"].as_str().unwrap()));
    }

    #[test]
    fn delete_user_data_sweeps_everything_user_keyed() {
        let (s, _dir) = disk_store();
        let g = s.create_group("Health", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();

        // Tom starts a thread (with an attachment); an agent replies in it and
        // also posts its own top-level message that Tom stars/pins/mentions.
        let att = NewAttachment {
            filename: "note.txt".into(),
            mime: "text/plain".into(),
            data: b"hello".to_vec(),
        };
        let root = s.add_message(cid, "mine", "user", "tom", Some("Tom"), None, &[att]);
        let root_id = root["id"].as_i64().unwrap();
        s.add_message(cid, "reply", "agent", "bot", Some("Bot"), Some(root_id), &[]);
        let other = s.add_message(
            cid,
            "agent news",
            "agent",
            "bot",
            Some("Bot"),
            None,
            &[attachment("surviving.txt")],
        );
        let other_id = other["id"].as_i64().unwrap();
        let other_file_id = attachment_id(&other);
        s.star_message("tom", cid, other_id);
        s.pin_message(cid, other_id, Some("tom"));
        s.add_mentions(other_id, cid, &["tom".to_string()]);
        s.mark_read("tom", cid, Some(other_id));
        s.mark_thread_read("tom", root_id, Some(root_id));
        s.hide_thread("tom", root_id);
        s.create_message_template("tom", gid, "Mine", "private draft", 50)
            .unwrap();
        let file_id = root["attachments"][0]["id"].as_str().unwrap().to_string();
        assert_attachment_kept(&s, &file_id);

        s.delete_user_data("tom");
        assert!(s.message_templates("tom", gid).is_empty());

        // Tom's thread is gone whole (root + agent reply); the agent's own
        // top-level message survives.
        assert!(s.message(root_id).is_none());
        let remaining = s.messages(cid, None, None, 50);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["id"].as_i64().unwrap(), other_id);
        assert_attachment_deleted(&s, &file_id);
        assert_attachment_kept(&s, &other_file_id);
        // FTS no longer finds the deleted text.
        assert!(s.search_messages("mine", false, None, None, None, None, None, false, 10, 0).is_empty());

        // Every user-keyed row is gone; group provenance is cleared.
        assert!(s.user_stars("tom", cid).is_empty());
        assert!(s.channel_pins(cid).is_empty());
        assert!(s.my_threads("tom", 50).is_empty());
        assert!(!s.user_in_group("tom", gid));
        assert!(s.group(gid).unwrap()["created_by"].is_null());
    }

    #[test]
    fn delete_message_cascades_thread_and_keyed_rows() {
        let s = store();
        let g = s.create_group("Team", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();

        let att = NewAttachment {
            filename: "note.txt".into(),
            mime: "text/plain".into(),
            data: b"hello".to_vec(),
        };
        let root = s.add_message(cid, "root", "user", "tom", Some("Tom"), None, &[att]);
        let root_id = root["id"].as_i64().unwrap();
        let reply = s.add_message(cid, "reply", "agent", "bot", Some("Bot"), Some(root_id), &[]);
        let reply_id = reply["id"].as_i64().unwrap();
        let keeper = s.add_message(cid, "keeper", "user", "tom", None, None, &[]);
        let keeper_id = keeper["id"].as_i64().unwrap();
        s.pin_message(cid, root_id, Some("tom"));
        s.star_message("tom", cid, reply_id);
        s.add_reaction("tom", cid, root_id, "👍");
        s.add_mentions(reply_id, cid, &["tom".to_string()]);
        s.mark_thread_read("tom", root_id, Some(reply_id));
        let file_id = root["attachments"][0]["id"].as_str().unwrap().to_string();

        // A reply goes alone; its starred row goes with it.
        assert!(s.delete_message(reply_id));
        assert!(s.message(reply_id).is_none());
        assert!(s.message(root_id).is_some());
        assert!(s.user_stars("tom", cid).is_empty());

        // A root sweeps its whole thread: attachment file, pin, read marker.
        assert!(s.delete_message(root_id));
        assert!(s.message(root_id).is_none());
        assert!(s.file(&file_id).is_none());
        assert!(s.channel_pins(cid).is_empty());
        assert!(s.my_threads("tom", 50).is_empty());
        let remaining = s.messages(cid, None, None, 50);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0]["id"].as_i64().unwrap(), keeper_id);
        // FTS no longer finds the deleted text.
        assert!(s.search_messages("root", false, None, None, None, None, None, false, 10, 0).is_empty());

        // Already gone: false, and nothing else is disturbed.
        assert!(!s.delete_message(root_id));
        assert_eq!(s.messages(cid, None, None, 50).len(), 1);
    }

    #[test]
    fn clear_channel_removes_all_history_but_not_other_channels() {
        let (s, _dir) = disk_store();
        let g = s.create_group("Team", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let other = s.create_channel(gid, "other", "");
        let other_id = other["id"].as_str().unwrap();
        let root = s.add_message(cid, "clearable root", "user", "tom", None, None,
            &[attachment("root.txt")]);
        let root_id = root["id"].as_i64().unwrap();
        let reply = s.add_message(cid, "clearable reply", "agent", "bot", None, Some(root_id),
            &[attachment("reply.txt")]);
        let keep = s.add_message(other_id, "clearable keeper", "user", "tom", None, None, &[]);
        s.pin_message(cid, root_id, Some("tom"));
        s.star_message("tom", cid, reply["id"].as_i64().unwrap());
        s.add_reaction("tom", cid, root_id, "👍");
        s.add_mentions(reply["id"].as_i64().unwrap(), cid, &["tom".into()]);
        s.mark_thread_read("tom", root_id, Some(reply["id"].as_i64().unwrap()));
        s.hide_thread("tom", root_id);
        let root_file = attachment_id(&root);
        let reply_file = attachment_id(&reply);

        assert_eq!(s.clear_channel_messages(cid), 2);
        assert!(s.messages(cid, None, None, 10).is_empty());
        assert_eq!(s.message(keep["id"].as_i64().unwrap()).unwrap()["text"], "clearable keeper");
        assert_attachment_deleted(&s, &root_file);
        assert_attachment_deleted(&s, &reply_file);
        let hits = s.search_messages("clearable", false, None, None, None, None, None, false, 10, 0);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["channel_id"], other_id);
        assert!(s.channel_pins(cid).is_empty());
        assert!(s.user_stars("tom", cid).is_empty());
        assert_eq!(s.clear_channel_messages(cid), 0);
    }

    #[test]
    fn clear_thread_preserves_root_metadata_and_sibling_threads() {
        let s = store();
        let g = s.create_group("Team", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        let reply = s.add_message(cid, "remove me", "agent", "bot", None, Some(root_id), &[]);
        let sibling = s.add_message(cid, "sibling", "user", "tom", None, None, &[]);
        let sibling_id = sibling["id"].as_i64().unwrap();
        let sibling_reply = s.add_message(cid, "keep me", "agent", "bot", None, Some(sibling_id), &[]);
        s.pin_message(cid, root_id, Some("tom"));
        s.star_message("tom", cid, root_id);
        s.add_reaction("tom", cid, root_id, "👍");
        s.hide_thread("tom", root_id);
        s.mark_thread_read("tom", root_id, Some(reply["id"].as_i64().unwrap()));

        assert_eq!(s.clear_thread_replies(cid, root_id), 1);
        assert!(s.message(root_id).is_some());
        assert!(s.message(reply["id"].as_i64().unwrap()).is_none());
        assert!(s.message(sibling_reply["id"].as_i64().unwrap()).is_some());
        assert_eq!(s.channel_pins(cid).len(), 1);
        assert_eq!(s.user_stars("tom", cid).len(), 1);
        assert_eq!(s.message(root_id).unwrap()["reactions"].as_array().unwrap().len(), 1);
        let conn = s.conn.lock().unwrap();
        let hidden: i64 = conn.query_row("SELECT COUNT(*) FROM thread_hides WHERE thread_id = ?1",
            params![root_id], |r| r.get(0)).unwrap();
        let reads: i64 = conn.query_row("SELECT COUNT(*) FROM thread_reads WHERE thread_id = ?1",
            params![root_id], |r| r.get(0)).unwrap();
        assert_eq!((hidden, reads), (1, 0));
        drop(conn);
        assert_eq!(s.clear_thread_replies(cid, root_id), 0);
    }

    #[test]
    fn deleting_thread_removes_root_and_reply_attachment_bytes_only() {
        let (s, _dir) = disk_store();
        let group = s.create_group("Team", "", Some("tom"));
        let channel = s.create_channel(group["id"].as_str().unwrap(), "main", "");
        let channel_id = channel["id"].as_str().unwrap();
        let root = s.add_message(
            channel_id,
            "root",
            "user",
            "tom",
            Some("Tom"),
            None,
            &[attachment("root.txt")],
        );
        let root_id = root["id"].as_i64().unwrap();
        let reply = s.add_message(
            channel_id,
            "reply",
            "agent",
            "bot",
            Some("Bot"),
            Some(root_id),
            &[attachment("reply.txt")],
        );
        let unrelated = s.add_message(
            channel_id,
            "unrelated",
            "user",
            "tom",
            Some("Tom"),
            None,
            &[attachment("unrelated.txt")],
        );
        let root_file = attachment_id(&root);
        let reply_file = attachment_id(&reply);
        let unrelated_file = attachment_id(&unrelated);
        assert_attachment_kept(&s, &root_file);
        assert_attachment_kept(&s, &reply_file);

        assert!(s.delete_message(root_id));

        assert_attachment_deleted(&s, &root_file);
        assert_attachment_deleted(&s, &reply_file);
        assert_attachment_kept(&s, &unrelated_file);
    }

    #[test]
    fn deleting_channel_removes_all_attachment_bytes_only_in_that_channel() {
        let (s, _dir) = disk_store();
        let group = s.create_group("Team", "", Some("tom"));
        let group_id = group["id"].as_str().unwrap();
        let doomed = s.create_channel(group_id, "doomed", "");
        let keeper = s.create_channel(group_id, "keeper", "");
        let doomed_id = doomed["id"].as_str().unwrap();
        let keeper_id = keeper["id"].as_str().unwrap();
        let root = s.add_message(
            doomed_id,
            "root",
            "user",
            "tom",
            None,
            None,
            &[attachment("root.txt")],
        );
        let reply = s.add_message(
            doomed_id,
            "reply",
            "agent",
            "bot",
            None,
            Some(root["id"].as_i64().unwrap()),
            &[attachment("reply.txt")],
        );
        let kept = s.add_message(
            keeper_id,
            "kept",
            "user",
            "tom",
            None,
            None,
            &[attachment("kept.txt")],
        );
        let root_file = attachment_id(&root);
        let reply_file = attachment_id(&reply);
        let kept_file = attachment_id(&kept);
        assert_attachment_kept(&s, &root_file);
        assert_attachment_kept(&s, &reply_file);

        assert!(s.delete_channel(doomed_id));

        assert_attachment_deleted(&s, &root_file);
        assert_attachment_deleted(&s, &reply_file);
        assert_attachment_kept(&s, &kept_file);
    }

    #[test]
    fn deleting_group_removes_all_attachment_bytes_and_reactions_only_in_that_group() {
        let (s, _dir) = disk_store();
        let doomed_group = s.create_group("Doomed", "", Some("tom"));
        let kept_group = s.create_group("Kept", "", Some("tom"));
        let doomed_group_id = doomed_group["id"].as_str().unwrap();
        let kept_group_id = kept_group["id"].as_str().unwrap();
        let first = s.create_channel(doomed_group_id, "first", "");
        let second = s.create_channel(doomed_group_id, "second", "");
        let kept_channel = s.create_channel(kept_group_id, "kept", "");
        let first_id = first["id"].as_str().unwrap();
        let second_id = second["id"].as_str().unwrap();
        let kept_channel_id = kept_channel["id"].as_str().unwrap();
        let root = s.add_message(
            first_id,
            "root",
            "user",
            "tom",
            None,
            None,
            &[attachment("root.txt")],
        );
        let reply = s.add_message(
            first_id,
            "reply",
            "agent",
            "bot",
            None,
            Some(root["id"].as_i64().unwrap()),
            &[attachment("reply.txt")],
        );
        let second_message = s.add_message(
            second_id,
            "second",
            "user",
            "tom",
            None,
            None,
            &[attachment("second.txt")],
        );
        let kept = s.add_message(
            kept_channel_id,
            "kept",
            "user",
            "tom",
            None,
            None,
            &[attachment("kept.txt")],
        );
        s.add_reaction("tom", first_id, root["id"].as_i64().unwrap(), "👍");
        s.add_reaction("tom", kept_channel_id, kept["id"].as_i64().unwrap(), "👍");
        let deleted_files = [
            attachment_id(&root),
            attachment_id(&reply),
            attachment_id(&second_message),
        ];
        let kept_file = attachment_id(&kept);
        for file_id in &deleted_files {
            assert_attachment_kept(&s, file_id);
        }

        assert!(s.delete_group(doomed_group_id));

        for file_id in &deleted_files {
            assert_attachment_deleted(&s, file_id);
        }
        assert_attachment_kept(&s, &kept_file);
        let reaction_channels: Vec<String> = {
            let conn = s.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT channel_id FROM reactions").unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        assert_eq!(reaction_channels, vec![kept_channel_id.to_string()]);
    }

    #[test]
    fn membership_scoping() {
        let s = store();
        let g = s.create_group("Ops", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c1 = s.create_channel(gid, "alpha", "");
        let c2 = s.create_channel(gid, "beta", "");
        let c1id = c1["id"].as_str().unwrap();
        let c2id = c2["id"].as_str().unwrap();
        s.add_member(gid, "agent", "bot-a", "member", None); // whole group
        s.add_member(gid, "agent", "bot-b", "member", Some(c1id)); // one channel
        assert_eq!(s.agents_for_channel(c1id).len(), 2);
        assert_eq!(s.agents_for_channel(c2id), vec!["bot-a".to_string()]);
        assert!(s.agent_in_channel("bot-a", c1id));
        assert!(s.agent_in_channel("bot-a", c2id));
        assert!(s.agent_in_channel("bot-b", c1id));
        assert!(!s.agent_in_channel("bot-b", c2id));
        assert!(s.agents_share_channel("bot-a", "bot-b"));
        assert!(!s.agent_in_channel("missing", c1id));
        assert!(s.user_in_group("tom", gid));
        assert!(!s.user_in_group("alice", gid));
        s.add_member(gid, "user", "alice", "member", None);
        s.create_message_template("alice", gid, "Standup", "Status update", 50)
            .unwrap();
        s.remove_member(gid, "user", "alice", None);
        assert_eq!(s.message_templates("alice", gid).len(), 1);

        // Membership never crosses groups: a group-wide row in Ops grants
        // nothing in another group, and a row whose channel_id points at a
        // channel of a *different* group must not match either.
        let g2 = s.create_group("Eng", "", Some("tom"));
        let g2id = g2["id"].as_str().unwrap();
        let c3 = s.create_channel(g2id, "gamma", "");
        let c3id = c3["id"].as_str().unwrap();
        assert!(!s.agent_in_channel("bot-a", c3id));
        s.add_member(g2id, "agent", "bot-c", "member", Some(c1id));
        assert!(!s.agent_in_channel("bot-c", c1id));
        assert!(!s.agent_in_channel("bot-c", c3id));
        assert!(!s.agents_share_channel("bot-a", "bot-c"));

        // Synthetic DM membership rows must not open the usage-read boundary.
        let dm = s.open_agent_dm("tom", "bot-a", "Bot A");
        let dm_id = dm["id"].as_str().unwrap();
        s.add_member("", "agent", "dm-a", "member", Some(dm_id));
        s.add_member("", "agent", "dm-b", "member", Some(dm_id));
        assert!(!s.agents_share_channel("dm-a", "dm-b"));
    }

    #[test]
    fn user_membership_scopes_roles_and_normalization() {
        let s = Store::open_in_memory().unwrap();
        s.create_user("alice", "Alice", None, "member").unwrap();
        let g = s.create_group("Private", "", None);
        let gid = g["id"].as_str().unwrap();
        let c1 = s.create_channel(gid, "one", "");
        let c2 = s.create_channel(gid, "two", "");
        let c1id = c1["id"].as_str().unwrap();
        let c2id = c2["id"].as_str().unwrap();

        s.add_member(gid, "user", "alice", "admin", Some(c1id));
        assert!(s.user_can_access_group("alice", gid));
        assert!(s.user_can_see_channel("alice", c1id));
        assert!(!s.user_can_see_channel("alice", c2id));
        assert!(s.user_is_channel_admin("alice", c1id));
        assert!(!s.user_is_group_admin("alice", gid));
        assert_eq!(s.all_user_memberships()[0]["member_type"], "user");

        s.add_member(gid, "user", "alice", "member", None);
        assert!(s.user_can_see_channel("alice", c2id));
        assert_eq!(s.members(gid).iter().filter(|m| m["member_id"] == "alice").count(), 1);
        // Narrow rows are no-ops while whole-group access exists.
        s.add_member(gid, "user", "alice", "admin", Some(c1id));
        assert_eq!(s.members(gid).iter().filter(|m| m["member_id"] == "alice").count(), 1);
        assert!(s.remove_member_all(gid, "user", "alice"));
        assert!(!s.user_can_access_group("alice", gid));

        s.set_group_public(gid, true);
        s.add_member(gid, "user", "alice", "member", Some(c1id));
        assert!(s.user_can_see_channel("alice", c1id));
        assert!(s.user_can_see_channel("alice", c2id), "a scoped row must not narrow a public group");
        s.delete_channel(c1id);
        assert!(s.members(gid).iter().all(|m| m["channel_id"] != c1id));
    }

    #[test]
    fn public_groups_grant_access_without_membership() {
        let s = store();
        let g = s.create_group("Commons", "open to all", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "lobby", "");
        let cid = c["id"].as_str().unwrap();
        s.add_message(cid, "welcome aboard", "user", "tom", None, None, &[]);

        // Members-only by default.
        assert_eq!(g["is_public"], false);
        assert!(!s.user_can_access_group("alice", gid));
        assert!(!s.user_can_see_channel("alice", cid));
        assert!(s.search_groups_page("Commons", Some("alice"), NameScope::default(), 10, 0, false).0.is_empty());
        assert!(s.search_channels_page("lobby", Some("alice"), NameScope::default(), 10, 0, false).0.is_empty());
        assert!(s
            .search_messages("welcome", false, None, None, None, None, Some("alice"), false, 10, 0)
            .is_empty());

        // Public: member-level access for everyone; raw membership and the
        // admin role are untouched.
        let g = s.set_group_public(gid, true).unwrap();
        assert_eq!(g["is_public"], true);
        assert!(s.user_can_access_group("alice", gid));
        assert!(s.user_can_see_channel("alice", cid));
        assert!(!s.user_in_group("alice", gid));
        assert!(!s.user_is_group_admin("alice", gid));
        assert_eq!(s.search_groups_page("Commons", Some("alice"), NameScope::default(), 10, 0, false).0.len(), 1);
        assert_eq!(s.search_channels_page("lobby", Some("alice"), NameScope::default(), 10, 0, false).0.len(), 1);
        assert_eq!(
            s.search_messages("welcome", false, None, None, None, None, Some("alice"), false, 10, 0)
                .len(),
            1
        );

        // Flip back: access revoked again.
        let g = s.set_group_public(gid, false).unwrap();
        assert_eq!(g["is_public"], false);
        assert!(!s.user_can_access_group("alice", gid));
        assert!(s.search_groups_page("Commons", Some("alice"), NameScope::default(), 10, 0, false).0.is_empty());

        // Unknown group: no row, no panic.
        assert!(s.set_group_public("nope", true).is_none());
    }

    #[test]
    fn threads_and_reply_counts() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        assert_eq!(s.thread_reply_stats(root_id), Some((0, None)));
        assert!(s.messages(cid, None, None, 50)[0].get("last_reply_ts").is_none());
        let first = s.add_message(cid, "reply1", "agent", "bot", Some("Bot"), Some(root_id), &[]);
        let second = s.add_message(cid, "reply2", "user", "tom", None, Some(root_id), &[]);
        let top = s.messages(cid, None, None, 50);
        assert_eq!(top.len(), 1);
        assert_eq!(top[0]["reply_count"], 2);
        assert_eq!(top[0]["last_reply_ts"], json!(first["ts"].as_f64().unwrap().max(second["ts"].as_f64().unwrap())));
        assert_eq!(s.thread_reply_stats(root_id), Some((2, top[0]["last_reply_ts"].as_f64())));
        s.pin_message(cid, root_id, Some("tom"));
        assert_eq!(s.channel_pins(cid)[0]["last_reply_ts"], top[0]["last_reply_ts"]);
        s.delete_message(second["id"].as_i64().unwrap());
        assert_eq!(s.thread_reply_stats(root_id), Some((1, first["ts"].as_f64())));
        let thread = s.messages(cid, Some(root_id), None, 50);
        assert_eq!(thread.len(), 1);
        assert_eq!(s.thread_size(root_id), 1);
        s.delete_message(first["id"].as_i64().unwrap());
        assert_eq!(s.thread_reply_stats(root_id), Some((0, None)));
    }

    #[test]
    fn name_hit_activity_order_reads_the_channel_seq_index() {
        let s = store();
        let conn = s.conn.lock().unwrap();
        let plan = |sql: &str| -> Vec<String> {
            conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap()
                .query_map([], |r| r.get::<_, String>(3)).unwrap().filter_map(Result::ok).collect()
        };
        for sql in [
            format!("SELECT c.id FROM channels c ORDER BY {} DESC NULLS LAST, c.name, c.id", last_seq_in("c.id")),
            format!("SELECT id FROM groups ORDER BY (SELECT MAX({}) FROM channels c2 WHERE c2.group_id = groups.id) \
                     DESC NULLS LAST, name, id", last_seq_in("c2.id")),
        ] {
            let steps = plan(&sql);
            assert!(steps.iter().any(|st| st.contains("idx_messages_channel_seq")), "{steps:?}");
        }
    }

    #[test]
    fn name_hits_with_tied_order_page_deterministically() {
        let s = store();
        // Same name, no messages: activity and name tie, so only the id
        // orders them. Pages of one must cover every row exactly once.
        for i in 0..4 {
            let g = s.create_group("Tied", "", None);
            let gid = g["id"].as_str().unwrap().to_string();
            s.create_channel(&gid, "tied", &format!("{i}"));
        }
        let page = |kind: &str, offset: usize| -> String {
            let (rows, _) = if kind == "c" {
                s.search_channels_page("tied", None, NameScope::default(), 1, offset, false)
            } else {
                s.search_groups_page("tied", None, NameScope::default(), 1, offset, false)
            };
            rows[0]["id"].as_str().unwrap().to_string()
        };
        for kind in ["c", "g"] {
            let ids: Vec<String> = (0..4).map(|o| page(kind, o)).collect();
            let mut sorted = ids.clone();
            sorted.sort();
            assert_eq!(ids, sorted, "{kind}: ties fall back to the id");
            sorted.dedup();
            assert_eq!(sorted.len(), 4, "{kind}: no row twice, none skipped");
            assert_eq!(ids, (0..4).map(|o| page(kind, o)).collect::<Vec<_>>(), "{kind}: the same every time");
        }
    }

    #[test]
    fn thread_name_search_reads_the_named_root_index() {
        let s = store();
        let conn = s.conn.lock().unwrap();
        // Both queries, unscoped, for a member and for a privileged caller.
        for user in [Some("ana"), None] {
            let (count, page, p) = thread_search_sql("plan", None, None, user, None);
            for sql in [count, page] {
                let plan: Vec<String> = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap()
                    .query_map(params_from_iter(p.iter().map(|b| b.as_ref())), |r| r.get::<_, String>(3)).unwrap()
                    .filter_map(Result::ok).collect();
                assert!(plan.iter().any(|step| step.starts_with("SEARCH m USING INDEX idx_messages_named_threads")), "{plan:?}");
            }
        }
    }

    #[test]
    fn rename_thread_sets_clears_and_rejects_non_roots() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        let reply = s.add_message(cid, "reply", "user", "tom", None, Some(root_id), &[]);
        let reply_id = reply["id"].as_i64().unwrap();

        // Set an alias — it comes back on the message, in the inbox row, and
        // on the root's row in channel pages (which feed open thread headers).
        let updated = s.rename_thread(root_id, Some("Launch plan")).unwrap();
        assert_eq!(updated["alias"], "Launch plan");
        let rows = s.my_threads("tom", 50);
        assert_eq!(rows[0]["root"]["alias"], "Launch plan");
        let page = s.messages(cid, None, None, 50);
        assert_eq!(page[0]["alias"], "Launch plan");
        assert_eq!(s.message(root_id).unwrap()["alias"], "Launch plan");
        // Replies never carry an alias key value.
        assert!(s.messages(cid, Some(root_id), None, 50)[0]["alias"].is_null());

        // Clearing it drops back to null.
        let cleared = s.rename_thread(root_id, None).unwrap();
        assert!(cleared["alias"].is_null());
        assert!(s.my_threads("tom", 50)[0]["root"]["alias"].is_null());

        // A reply id isn't a thread root — refuse it.
        assert!(s.rename_thread(reply_id, Some("nope")).is_none());
        assert!(s.rename_thread(999_999, Some("nope")).is_none());
    }

    #[test]
    fn fts_query_quotes_terms_and_neutralizes_syntax() {
        assert_eq!(fts_query("hello world"), Some("\"hello\" \"world\"*".into()));
        assert_eq!(fts_query("\"exact phrase\" tail"), Some("\"exact phrase\" \"tail\"*".into()));
        // Operators and column syntax arrive as inert quoted terms.
        assert_eq!(fts_query("a AND b:c -d"), Some("\"a\" \"AND\" \"b:c\" \"-d\"*".into()));
        assert_eq!(fts_query("   "), None);
        assert_eq!(fts_query("\"\""), None);
    }

    #[test]
    fn search_messages_matches_stems_scopes_and_syncs() {
        let s = store();
        let g = s.create_group("Ops", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c1 = s.create_channel(gid, "alpha", "");
        let c2 = s.create_channel(gid, "beta", "");
        let c1id = c1["id"].as_str().unwrap();
        let c2id = c2["id"].as_str().unwrap();
        s.add_message(c1id, "we deployed the new build", "user", "tom", Some("Tom"), None, &[]);
        s.add_message(c2id, "the bot deploys on fridays", "agent", "bot", Some("Bot"), None, &[]);
        s.add_message(c2id, "unrelated chatter", "user", "tom", None, None, &[]);

        // Porter stemming: "deploy" finds both variants; hits carry names + snippet.
        let hits = s.search_messages("deploy", false, None, None, None, None, None, false, 10, 0);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0]["group_name"], "Ops");
        assert!(hits[0]["channel_name"].as_str().is_some());
        assert!(hits[0]["snippet"].as_str().unwrap().contains('\u{1}'));

        // Channel and author scoping.
        assert_eq!(s.search_messages("deploy", false, Some(c1id), None, None, None, None, false, 10, 0).len(), 1);
        assert_eq!(s.search_messages("deploy", false, None, Some(gid), None, None, None, false, 10, 0).len(), 2);
        assert_eq!(s.search_messages("deploy", false, None, None, Some("bot"), None, None, false, 10, 0).len(), 1);

        // Agent visibility: bot-b is only in beta, so alpha's hit is invisible.
        s.add_member(gid, "agent", "bot-b", "member", Some(c2id));
        let scoped = s.search_messages("deploy", false, None, None, None, Some("bot-b"), None, false, 10, 0);
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0]["channel_id"].as_str().unwrap(), c2id);

        // newest_first orders by id descending.
        let newest = s.search_messages("deploy", false, None, None, None, None, None, true, 10, 0);
        assert!(newest[0]["id"].as_i64().unwrap() > newest[1]["id"].as_i64().unwrap());

        // A raw query full of FTS syntax must not panic, just match nothing.
        assert!(s.search_messages("AND NOT (", false, None, None, None, None, None, false, 10, 0).is_empty());

        // match_any: recall mode hits messages containing either word
        // ("deployed" stems onto "deploys" too, so all three rows hit).
        let any = s.search_messages("deployed chatter", true, None, None, None, None, None, false, 10, 0);
        assert_eq!(any.len(), 3);

        // Deleting the group cascades into the index via the triggers.
        assert!(s.delete_group(gid));
        assert!(s.search_messages("deploy", false, None, None, None, None, None, false, 10, 0).is_empty());
    }

    #[test]
    fn search_matches_filenames_and_filters_by_attachment() {
        let s = store();
        let g = s.create_group("Work", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "ops", "");
        let cid = c["id"].as_str().unwrap();
        let file = |name: &str, mime: &str| NewAttachment {
            filename: name.into(),
            mime: mime.into(),
            data: b"bytes".to_vec(),
        };
        // A message whose text says nothing about the file it carries.
        s.add_message(cid, "here you go", "user", "tom", None, None, &[file("budget-2026.xlsx", "application/vnd.ms-excel")]);
        s.add_message(cid, "and the diagram", "user", "tom", None, None, &[file("floorplan.png", "image/png")]);
        s.add_message(cid, "no attachment here, just budget talk", "user", "tom", None, None, &[]);

        // Filename search: "budget" hits the .xlsx message *and* the text one.
        let by_name = s.search_messages("budget", false, None, None, None, None, None, false, 20, 0);
        assert_eq!(by_name.len(), 2);
        // The attachment array rides along on hits.
        let xlsx = by_name.iter().find(|m| m["text"] == "here you go").unwrap();
        assert_eq!(xlsx["attachments"][0]["filename"], "budget-2026.xlsx");

        // "floorplan" only exists as a filename — text search still finds it.
        let only_file = s.search_messages("floorplan", false, None, None, None, None, None, false, 20, 0);
        assert_eq!(only_file.len(), 1);
        assert_eq!(only_file[0]["text"], "and the diagram");

        // has_files filter drops the text-only "budget" message.
        let with_files = s.search_messages_ext("budget", false, None, None, None, None, None, false, true, None, 20, 0);
        assert_eq!(with_files.len(), 1);
        assert_eq!(with_files[0]["text"], "here you go");

        // file_type narrows to a kind (no query needed: browse mode).
        let images = s.search_messages_ext("", false, None, None, None, None, None, false, false, Some("image"), 20, 0);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["attachments"][0]["filename"], "floorplan.png");

        // Browse every attachment, newest first.
        let all = s.search_messages_ext("", false, None, None, None, None, None, false, true, None, 20, 0);
        assert_eq!(all.len(), 2);
        assert!(all[0]["id"].as_i64().unwrap() > all[1]["id"].as_i64().unwrap());

        // Counts skip the ranking side but agree with the pages, filters,
        // visibility and the cap included.
        let count = |q: &str, user: Option<&str>, files: bool, kind: Option<&str>, cap: usize|
            s.count_messages_ext(q, false, None, None, None, user, files, kind, cap);
        assert_eq!(count("budget", None, false, None, 1000), 2);
        assert_eq!(count("budget", None, true, None, 1000), 1);
        assert_eq!(count("", None, false, Some("image"), 1000), 1);
        assert_eq!(count("", None, true, None, 1000), 2);
        assert_eq!(count("budget", None, false, None, 1), 1);
        assert_eq!(count("budget", Some("tom"), false, None, 1000),
            s.search_messages_ext("budget", false, None, None, None, None, Some("tom"), false, false, None, 20, 0).len());
        assert_eq!(count("budget", Some("mallory"), false, None, 1000), 0);

        // Empty query with no attachment filter still matches nothing.
        assert!(s.search_messages("", false, None, None, None, None, None, false, 20, 0).is_empty());
    }

    #[test]
    fn search_backfills_history_from_a_pre_index_database() {
        // A database written before the FTS index existed: old schema, no
        // messages_fts, no triggers, user_version 0 — like any live install
        // upgrading to the search release. Opening it must backfill the index
        // so pre-existing history is searchable, not just new writes.
        let dir = std::env::temp_dir().join(format!("agora_fts_migrate_{}", new_token()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("agora.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, \
                   description TEXT NOT NULL DEFAULT '', created_by TEXT, \
                   created_at REAL NOT NULL, position INTEGER NOT NULL DEFAULT 0, \
                   hidden INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE channels (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, \
                   name TEXT NOT NULL, topic TEXT NOT NULL DEFAULT '', \
                   created_at REAL NOT NULL, position INTEGER NOT NULL DEFAULT 0, \
                   hidden INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, \
                   channel_id TEXT NOT NULL, thread_id INTEGER, author_type TEXT NOT NULL, \
                   author_id TEXT NOT NULL, author_name TEXT, text TEXT NOT NULL, \
                   ts REAL NOT NULL, meta TEXT);
                 INSERT INTO groups VALUES ('g1', 'Home', '', NULL, 0, 0, 0);
                 INSERT INTO channels VALUES ('c1', 'g1', 'pets', '', 0, 0, 0);
                 INSERT INTO messages (channel_id, author_type, author_id, text, ts) \
                   VALUES ('c1', 'user', 'me', 'my pet turtle escaped', 0), \
                          ('c1', 'user', 'me', 'a second note', 1);",
            )
            .unwrap();
        }
        let s = Store::open(&path).unwrap();
        assert_eq!(s.messages("c1", None, None, 10).iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2]);
        let hits = s.search_messages("pet", false, None, None, None, None, None, false, 10, 0);
        assert_eq!(hits.len(), 1, "pre-index history must be backfilled");
        assert_eq!(hits[0]["text"], "my pet turtle escaped");
        // Reopening doesn't rebuild again (version marker advanced) but the
        // index still works, triggers included.
        drop(s);
        let s = Store::open(&path).unwrap();
        s.add_message("c1", "the pet is back", "user", "me", None, None, &[]);
        assert_eq!(s.messages("c1", None, None, 10).iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(s.search_messages("pet", false, None, None, None, None, None, false, 10, 0).len(), 2);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn search_channels_and_groups_by_name_topic_description() {
        let s = store();
        let g = s.create_group("Health", "fitness and 100% wellness", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        s.create_channel(gid, "workouts", "daily training");
        s.create_channel(gid, "meals", "");

        assert_eq!(s.search_channels_page("WORK", None, NameScope::default(), 10, 0, false).0.len(), 1); // case-insensitive name
        let by_topic = s.search_channels_page("training", None, NameScope::default(), 10, 0, false).0;
        assert_eq!(by_topic.len(), 1);
        assert_eq!(by_topic[0]["group_name"], "Health");
        assert_eq!(s.search_groups_page("fitness", None, NameScope::default(), 10, 0, false).0.len(), 1); // by description
        // LIKE wildcards in input are literal, not "match everything".
        assert!(s.search_channels_page("%", None, NameScope::default(), 10, 0, false).0.is_empty());
        assert_eq!(s.search_groups_page("100%", None, NameScope::default(), 10, 0, false).0.len(), 1);
        // Membership scoping: only a group member sees its channels/groups.
        assert_eq!(s.search_channels_page("WORK", Some("tom"), NameScope::default(), 10, 0, false).0.len(), 1);
        assert!(s.search_channels_page("WORK", Some("mallory"), NameScope::default(), 10, 0, false).0.is_empty());
        assert_eq!(s.search_groups_page("fitness", Some("tom"), NameScope::default(), 10, 0, false).0.len(), 1);
        assert!(s.search_groups_page("fitness", Some("mallory"), NameScope::default(), 10, 0, false).0.is_empty());
    }

    #[test]
    fn reads_monotonic_and_seeded() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let m1 = s.add_message(cid, "one", "agent", "bot", None, None, &[]);
        let id1 = m1["id"].as_i64().unwrap();
        s.add_message(cid, "two", "agent", "bot", None, None, &[]);
        // New member is seeded with everything read.
        s.add_member(gid, "user", "alice", "member", None);
        let unread = s.unread_counts("alice", &[cid.to_string()]);
        assert_eq!(unread[cid]["count"], 0);
        // tom created the group before messages existed: no seed row, all unread.
        let unread_tom = s.unread_counts("tom", &[cid.to_string()]);
        assert_eq!(unread_tom[cid]["count"], 2);
        let marker = s.mark_read("tom", cid, Some(id1));
        assert_eq!(marker, id1);
        // Stale ack cannot regress.
        assert_eq!(s.mark_read("tom", cid, Some(0)), id1);
        assert_eq!(s.unread_counts("tom", &[cid.to_string()])[cid]["count"], 1);
    }

    #[test]
    fn unread_counts_top_level_only_with_mentions() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "agent", "bot", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        // Thread replies don't inflate the channel badge...
        s.add_message(cid, "reply", "agent", "bot", None, Some(root_id), &[]);
        let m = s.add_message(cid, "hey @tom", "agent", "bot", None, Some(root_id), &[]);
        s.add_mentions(m["id"].as_i64().unwrap(), cid, &["tom".to_string()]);
        let u = s.unread_counts("tom", &[cid.to_string()]);
        assert_eq!(u[cid]["count"], 1); // just the root
        // ...but an @mention inside a thread still counts as a mention.
        assert_eq!(u[cid]["mentions"], 1);
        s.mark_read("tom", cid, None);
        let u = s.unread_counts("tom", &[cid.to_string()]);
        assert_eq!(u[cid]["count"], 0);
        assert_eq!(u[cid]["mentions"], 1, "channel read does not clear a thread mention");
        s.mark_thread_read("tom", root_id, m["id"].as_i64());
        let u = s.unread_counts("tom", &[cid.to_string()]);
        assert_eq!(u[cid]["mentions"], 0);
    }

    #[test]
    fn unread_inbox_separates_channels_and_threads_and_finds_unjoined_mentions() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let own = s.add_message(cid, "my note", "user", "tom", None, None, &[]);
        let root = s.add_message(cid, "other thread", "agent", "bot", None, None, &[]);
        let tid = root["id"].as_i64().unwrap();
        let reply = s.add_message(cid, "hello tom", "agent", "bot", None, Some(tid), &[]);
        let reply_id = reply["id"].as_i64().unwrap();
        s.add_mentions(reply_id, cid, &["tom".into()]);
        let ids = vec![cid.to_string()];
        let items = s.unread_inbox("tom", &ids, 100);
        assert_eq!(items.len(), 2);
        let channel = items.iter().find(|i| i["kind"] == "channel").unwrap();
        assert_eq!(channel["unread"], 1);
        assert_eq!(channel["first_unread_id"], root["id"]);
        assert_ne!(channel["first_unread_id"], own["id"]);
        let thread = items.iter().find(|i| i["kind"] == "thread").unwrap();
        assert_eq!(thread["unread"], 1);
        assert_eq!(thread["mentions"], 1);
        assert_eq!(thread["first_unread_id"], reply_id);
        s.mark_thread_read("tom", tid, Some(reply_id));
        assert_eq!(s.unread_inbox("tom", &ids, 100).len(), 1);
        assert!(s.unread_inbox("tom", &[], 100).is_empty());
    }

    #[test]
    fn unread_inbox_ack_snapshot_keeps_newer_messages() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        s.add_message(cid, "before", "agent", "bot", None, None, &[]);
        let ids = vec![cid.to_string()];
        let snapshot = s.unread_inbox("tom", &ids, 100);
        let last = snapshot[0]["ack_through_id"].as_i64().unwrap();
        s.add_message(cid, "after", "agent", "bot", None, None, &[]);
        s.mark_read("tom", cid, Some(last));
        let remaining = s.unread_inbox("tom", &ids, 100);
        assert_eq!(remaining[0]["unread"], 1);
        assert_eq!(remaining[0]["previews"][0]["text"], "after");
    }

    #[test]
    fn unread_inbox_hidden_thread_requires_a_fresh_mention() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "mine", "user", "tom", None, None, &[]);
        let tid = root["id"].as_i64().unwrap();
        s.mark_read("tom", cid, Some(tid));
        s.hide_thread("tom", tid);
        s.add_message(cid, "ordinary reply", "agent", "bot", None, Some(tid), &[]);
        let ids = vec![cid.to_string()];
        assert!(s.unread_inbox("tom", &ids, 100).is_empty());
        let mentioned = s.add_message(cid, "@tom review", "agent", "bot", None, Some(tid), &[]);
        s.add_mentions(mentioned["id"].as_i64().unwrap(), cid, &["tom".into()]);
        let items = s.unread_inbox("tom", &ids, 100);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["kind"], "thread");
        assert_eq!(items[0]["unread"], 2);
        assert_eq!(items[0]["mentions"], 1);
        s.mark_thread_read("tom", tid, mentioned["id"].as_i64());
        assert!(s.unread_inbox("tom", &ids, 100).is_empty());
    }

    #[test]
    fn unread_inbox_aggregates_many_messages_and_limits_previews() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let first = s.add_message(cid, "@tom note 0", "agent", "bot", None, None, &[]);
        s.add_mentions(first["id"].as_i64().unwrap(), cid, &["tom".into()]);
        for i in 1..120 { s.add_message(cid, &format!("note {i}"), "agent", "bot", None, None, &[]); }
        let items = s.unread_inbox("tom", &[cid.to_string()], 1);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["unread"], 100);
        assert_eq!(items[0]["mentions"], 1, "an old mention still filters into @Mentions");
        assert_eq!(items[0]["first_unread_id"], first["id"]);
        assert_eq!(items[0]["previews"].as_array().unwrap().len(), 3);
        assert_eq!(items[0]["previews"][0]["text"], "note 117");
        assert_eq!(items[0]["previews"][2]["text"], "note 119");

        let root = s.add_message(cid, "thread root", "user", "tom", None, None, &[]);
        let thread_id = root["id"].as_i64().unwrap();
        let first_reply = s.add_message(cid, "@tom reply 0", "agent", "bot", None, Some(thread_id), &[]);
        s.add_mentions(first_reply["id"].as_i64().unwrap(), cid, &["tom".into()]);
        for i in 1..120 { s.add_message(cid, &format!("reply {i}"), "agent", "bot", None, Some(thread_id), &[]); }
        let thread = s.unread_inbox("tom", &[cid.to_string()], 10).into_iter()
            .find(|item| item["thread_id"] == thread_id).unwrap();
        assert_eq!(thread["unread"], 100);
        assert_eq!(thread["mentions"], 1);
        assert_eq!(thread["first_unread_id"], first_reply["id"]);
        assert_eq!(thread["previews"][2]["text"], "reply 119");
    }

    #[test]
    fn unread_inbox_orders_mentions_by_recency_before_other_channels() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let old = s.create_channel(gid, "old", "");
        let recent = s.create_channel(gid, "recent", "");
        let newest = s.create_channel(gid, "newest", "");
        let old_id = old["id"].as_str().unwrap();
        let recent_id = recent["id"].as_str().unwrap();
        let newest_id = newest["id"].as_str().unwrap();
        for _ in 0..2 {
            let m = s.add_message(old_id, "@tom old", "agent", "bot", None, None, &[]);
            s.add_mentions(m["id"].as_i64().unwrap(), old_id, &["tom".into()]);
            s.conn.lock().unwrap().execute("UPDATE messages SET ts = 10 WHERE id = ?1",
                params![m["id"].as_i64().unwrap()]).unwrap();
        }
        let m = s.add_message(recent_id, "@tom recent", "agent", "bot", None, None, &[]);
        s.add_mentions(m["id"].as_i64().unwrap(), recent_id, &["tom".into()]);
        s.conn.lock().unwrap().execute("UPDATE messages SET ts = 20 WHERE id = ?1",
            params![m["id"].as_i64().unwrap()]).unwrap();
        let m = s.add_message(newest_id, "plain", "agent", "bot", None, None, &[]);
        s.conn.lock().unwrap().execute("UPDATE messages SET ts = 30 WHERE id = ?1",
            params![m["id"].as_i64().unwrap()]).unwrap();
        let ids = vec![old_id.to_string(), recent_id.to_string(), newest_id.to_string()];
        let items = s.unread_inbox("tom", &ids, 2);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["channel_id"], recent_id);
        assert_eq!(items[1]["channel_id"], old_id);
        let (limited, total) = s.unread_inbox_page("tom", &ids, 1);
        assert_eq!(limited[0]["channel_id"], recent_id);
        assert_eq!(total, 3);
    }

    #[test]
    fn unread_ack_batch_clamps_stale_markers_and_skips_deleted_items() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let one = s.create_channel(gid, "one", "");
        let two = s.create_channel(gid, "two", "");
        let deleted = s.create_channel(gid, "deleted", "");
        let removed_channel = s.create_channel(gid, "removed-channel", "");
        let one_id = one["id"].as_str().unwrap().to_string();
        let two_id = two["id"].as_str().unwrap().to_string();
        let deleted_id = deleted["id"].as_str().unwrap().to_string();
        let removed_channel_id = removed_channel["id"].as_str().unwrap().to_string();
        let m = s.add_message(&one_id, "first", "agent", "bot", None, None, &[]);
        let second = s.add_message(&two_id, "second", "agent", "bot", None, None, &[]);
        let removed = s.add_message(&deleted_id, "gone", "agent", "bot", None, None, &[]);
        s.conn.lock().unwrap().execute("DELETE FROM messages WHERE id = ?1",
            params![removed["id"].as_i64().unwrap()]).unwrap();
        assert!(s.delete_channel(&removed_channel_id));
        let visible = vec![one_id.clone(), two_id.clone(), deleted_id.clone(), removed_channel_id.clone()];
        let requested = vec![
            ("thread".into(), "invalid".into(), m["id"].as_i64().unwrap()),
            ("channel".into(), removed_channel_id, m["id"].as_i64().unwrap()),
            ("channel".into(), one_id.clone(), m["id"].as_i64().unwrap()),
            ("channel".into(), two_id.clone(), m["id"].as_i64().unwrap() + 1000),
            ("channel".into(), deleted_id, removed["id"].as_i64().unwrap()),
        ];
        let applied = s.mark_unreads_read_batch("tom", &visible, &requested).unwrap();
        assert_eq!(applied.len(), 2);
        assert_eq!(applied[1].3, second["id"].as_i64().unwrap());
        assert!(s.unread_inbox("tom", &visible, 10).is_empty());
    }

    #[test]
    fn thread_reads_monotonic() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        let r1 = s.add_message(cid, "r1", "agent", "bot", None, Some(root_id), &[]);
        s.add_message(cid, "r2", "agent", "bot", None, Some(root_id), &[]);
        let id1 = r1["id"].as_i64().unwrap();
        assert_eq!(s.thread_unread_count("tom", root_id), 2);
        assert_eq!(s.mark_thread_read("tom", root_id, Some(id1)), id1);
        assert_eq!(s.thread_unread_count("tom", root_id), 1);
        // Stale ack cannot regress; None advances to the thread max.
        assert_eq!(s.mark_thread_read("tom", root_id, Some(0)), id1);
        let max = s.mark_thread_read("tom", root_id, None);
        assert!(max > id1);
        assert_eq!(s.thread_unread_count("tom", root_id), 0);
    }

    #[test]
    fn my_threads_participation_and_unreads() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        // Thread A: tom's root, bot replies -> participant with unreads.
        let a = s.add_message(cid, "mine", "user", "tom", None, None, &[]);
        let a_id = a["id"].as_i64().unwrap();
        s.add_message(cid, "re A", "agent", "bot", Some("Bot"), Some(a_id), &[]);
        // Thread B: bot root and replies only -> not tom's thread.
        let b = s.add_message(cid, "bots", "agent", "bot", None, None, &[]);
        let b_id = b["id"].as_i64().unwrap();
        s.add_message(cid, "re B", "agent", "bot2", None, Some(b_id), &[]);
        // Thread C: bot root, tom replied -> participant.
        let cmsg = s.add_message(cid, "topic", "agent", "bot", None, None, &[]);
        let c_id = cmsg["id"].as_i64().unwrap();
        s.add_message(cid, "me too", "user", "tom", None, Some(c_id), &[]);
        let threads = s.my_threads("tom", 50);
        let ids: Vec<i64> = threads.iter().map(|t| t["root"]["id"].as_i64().unwrap()).collect();
        assert_eq!(ids, vec![c_id, a_id]); // newest activity first, no thread B
        let thread_a = threads.iter().find(|t| t["root"]["id"] == a_id).unwrap();
        assert_eq!(thread_a["unread"], 1);
        assert_eq!(thread_a["channel_name"], "main");
        assert_eq!(thread_a["group_name"], "G");
        // Own reply in C is not unread to tom.
        let thread_c = threads.iter().find(|t| t["root"]["id"] == c_id).unwrap();
        assert_eq!(thread_c["unread"], 0);
        // Acking A clears its unread.
        s.mark_thread_read("tom", a_id, None);
        let threads = s.my_threads("tom", 50);
        let thread_a = threads.iter().find(|t| t["root"]["id"] == a_id).unwrap();
        assert_eq!(thread_a["unread"], 0);
    }

    #[test]
    fn manual_ordering() {
        let s = store();
        let a = s.create_group("Alpha", "", None);
        let b = s.create_group("Beta", "", None);
        let (aid, bid) = (a["id"].as_str().unwrap(), b["id"].as_str().unwrap());
        // Creation order is preserved (position auto-increments).
        let names: Vec<String> = s.list_groups().iter().map(|g| g["name"].as_str().unwrap().into()).collect();
        assert_eq!(names, vec!["Alpha", "Beta"]);
        s.reorder_groups(&[bid.to_string(), aid.to_string()]);
        let names: Vec<String> = s.list_groups().iter().map(|g| g["name"].as_str().unwrap().into()).collect();
        assert_eq!(names, vec!["Beta", "Alpha"]);
        let c1 = s.create_channel(aid, "zeta", "");
        let c2 = s.create_channel(aid, "acme", "");
        let (c1id, c2id) = (c1["id"].as_str().unwrap(), c2["id"].as_str().unwrap());
        let names: Vec<String> = s.group_channels(aid).iter().map(|c| c["name"].as_str().unwrap().into()).collect();
        assert_eq!(names, vec!["zeta", "acme"]); // creation order, not alphabetical
        s.reorder_channels(aid, &[c2id.to_string(), c1id.to_string()]);
        let names: Vec<String> = s.group_channels(aid).iter().map(|c| c["name"].as_str().unwrap().into()).collect();
        assert_eq!(names, vec!["acme", "zeta"]);
    }

    #[test]
    fn moved_messages_use_seq_order_and_id_cursors() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let first = s.add_message(cid, "first", "user", "tom", None, None, &[]);
        let second = s.add_message(cid, "second", "user", "tom", None, None, &[]);
        let cursor = s.add_message(cid, "cursor", "user", "tom", None, None, &[]);
        let moved_id = first["id"].as_i64().unwrap();
        s.add_agent_reaction("agent", "Agent", cid, moved_id, "⏳");
        let moved = s.bump_message_seq(cid, moved_id, "agent").unwrap();
        assert_eq!(s.messages(cid, None, None, 10).iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![second["id"].as_i64().unwrap(), cursor["id"].as_i64().unwrap(), moved_id]);
        let later = s.add_message(cid, "later", "user", "tom", None, None, &[]);
        let page = s.messages(cid, None, Some(moved_id), 10);
        assert_eq!(page.iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![second["id"].as_i64().unwrap(), cursor["id"].as_i64().unwrap()]);
        s.delete_message(cursor["id"].as_i64().unwrap());
        assert_eq!(s.messages(cid, None, Some(cursor["id"].as_i64().unwrap()), 10).iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![second["id"].as_i64().unwrap()]);
        assert!(later["seq"].as_i64().unwrap() > moved["seq"].as_i64().unwrap());
        let root = s.add_message(cid, "thread root", "user", "tom", None, None, &[]);
        let reply = s.add_message(cid, "thread reply", "user", "tom", None, Some(root["id"].as_i64().unwrap()), &[]);
        s.add_agent_reaction("agent", "Agent", cid, reply["id"].as_i64().unwrap(), "👀");
        s.bump_message_seq(cid, reply["id"].as_i64().unwrap(), "agent");
        assert_eq!(s.my_threads("tom", 10)[0]["root"]["id"], root["id"]);
    }

    #[test]
    fn seq_backfill_repairs_zero_rows_on_every_open() {
        let dir = std::env::temp_dir().join(format!("agora_seq_repair_{}", new_token()));
        let path = dir.join("agora.db");
        let s = Store::open(&path).unwrap();
        let g = s.create_group("G", "", Some("tom"));
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        s.add_message(cid, "one", "user", "tom", None, None, &[]);
        s.add_message(cid, "two", "user", "tom", None, None, &[]);
        s.conn.lock().unwrap().execute("UPDATE messages SET seq = 0", []).unwrap();
        drop(s);
        let reopened = Store::open(&path).unwrap();
        let rows = reopened.messages(cid, None, None, 10);
        assert_eq!(rows.iter().map(|m| m["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn update_channel_name_and_topic() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "old", "old topic");
        let cid = c["id"].as_str().unwrap();
        let updated = s.update_channel(cid, Some("new"), None, None).unwrap();
        assert_eq!(updated["name"], "new");
        assert_eq!(updated["topic"], "old topic");
        let updated = s.update_channel(cid, None, Some("fresh topic"), None).unwrap();
        assert_eq!(updated["name"], "new");
        assert_eq!(updated["topic"], "fresh topic");
    }

    #[test]
    fn hide_groups_and_channels() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        assert_eq!(s.group(gid).unwrap()["hidden"], false);
        assert_eq!(s.channel(cid).unwrap()["hidden"], false);
        let hidden = s.set_group_hidden(gid, true).unwrap();
        assert_eq!(hidden["hidden"], true);
        assert_eq!(s.list_groups()[0]["hidden"], true);
        assert_eq!(s.set_group_hidden(gid, false).unwrap()["hidden"], false);
        assert!(s.set_group_hidden("nope", true).is_none());
        let updated = s.update_channel(cid, None, None, Some(true)).unwrap();
        assert_eq!(updated["hidden"], true);
        assert_eq!(updated["name"], "main"); // untouched
        assert_eq!(s.group_channels(gid)[0]["hidden"], true);
        assert_eq!(s.update_channel(cid, None, None, Some(false)).unwrap()["hidden"], false);
    }

    #[test]
    fn thread_hide_and_unhide() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "mine", "user", "tom", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        s.add_message(cid, "re", "agent", "bot", None, Some(root_id), &[]);
        assert_eq!(s.my_threads("tom", 50).len(), 1);
        s.hide_thread("tom", root_id);
        s.hide_thread("tom", root_id); // idempotent
        assert!(s.my_threads("tom", 50).is_empty());
        // The messages themselves are untouched.
        assert_eq!(s.messages(cid, Some(root_id), None, 50).len(), 1);
        assert!(s.unhide_thread("tom", root_id));
        assert!(!s.unhide_thread("tom", root_id));
        assert_eq!(s.my_threads("tom", 50).len(), 1);
        // Channel delete sweeps hide rows too.
        s.hide_thread("tom", root_id);
        s.delete_channel(cid);
        let conn_count: i64 = {
            let conn = s.conn.lock().unwrap();
            conn.query_row("SELECT COUNT(*) FROM thread_hides", [], |r| r.get(0)).unwrap()
        };
        assert_eq!(conn_count, 0);
    }

    #[test]
    fn mentions_cascade_with_channel_delete() {
        let s = store();
        let g = s.create_group("G", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let root = s.add_message(cid, "root @tom", "agent", "bot", None, None, &[]);
        let root_id = root["id"].as_i64().unwrap();
        s.add_mentions(root_id, cid, &["tom".to_string()]);
        s.mark_thread_read("tom", root_id, Some(5));
        s.delete_channel(cid);
        // Fresh channel with the same id space: no leftover state.
        let u = s.unread_counts("tom", &[cid.to_string()]);
        assert!(u[cid].is_null() || u[cid]["mentions"] == 0);
        assert!(s.my_threads("tom", 50).is_empty());
    }

    #[test]
    fn pins_and_stars() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();
        assert!(s.pin_message(cid, mid, Some("tom")));
        assert!(!s.pin_message(cid, mid, Some("tom"))); // idempotent
        assert_eq!(s.pin_count(cid), 1);
        assert_eq!(s.channel_pins(cid)[0]["id"], mid);
        assert!(s.unpin_message(cid, mid));
        assert!(s.star_message("tom", cid, mid));
        assert_eq!(s.user_stars("tom", cid).len(), 1);
        assert!(s.unstar_message("tom", mid));
        assert!(s.user_stars("tom", cid).is_empty());
    }

    #[test]
    fn reactions_toggle_and_aggregate() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();

        // Fresh messages carry an empty list so client merges can rely on it.
        assert_eq!(s.message(mid).unwrap()["reactions"], json!([]));

        assert!(s.add_reaction("tom", cid, mid, "👍"));
        assert!(!s.add_reaction("tom", cid, mid, "👍")); // idempotent
        assert!(s.add_reaction("ana", cid, mid, "👍"));
        assert!(s.add_reaction("ana", cid, mid, "🔥"));

        // Grouped in first-reaction order; users in reaction order.
        let reactions = s.message(mid).unwrap()["reactions"].clone();
        assert_eq!(reactions[0]["users"], json!(["tom", "ana"]));
        assert_eq!(reactions[0]["reactors"], json!([
            {"type": "user", "id": "tom", "name": "tom"},
            {"type": "user", "id": "ana", "name": "ana"}
        ]));
        assert_eq!(reactions[1]["users"], json!(["ana"]));

        // Removing the last user of an emoji drops the whole group.
        assert!(s.remove_reaction("ana", mid, "🔥"));
        assert!(!s.remove_reaction("ana", mid, "🔥")); // already gone
        assert_eq!(s.message(mid).unwrap()["reactions"].as_array().unwrap().len(), 1);

        // The list pages carry reactions too (attach_files hook).
        let page = s.messages(cid, None, None, 50);
        let row = page.iter().find(|x| x["id"] == mid).unwrap();
        assert_eq!(row["reactions"][0]["emoji"], "👍");
    }

    #[test]
    fn reactions_cascade_with_channel_delete_and_user_delete() {
        let s = store();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();
        s.add_reaction("tom", cid, mid, "👍");
        s.add_reaction("ana", cid, mid, "🎉");
        s.upsert_agent("agent-ana", "ana", "test", false, false, 0);
        s.add_agent_reaction("agent-ana", "ana", cid, mid, "👀");

        // A deleted user's reactions disappear from surviving messages.
        s.delete_user_data("ana");
        let remaining = s.message(mid).unwrap()["reactions"].clone();
        assert_eq!(remaining[0]["users"], json!(["tom"]));
        assert_eq!(remaining[1]["reactors"][0]["id"], "agent-ana");

        // Channel delete sweeps the rest.
        s.delete_channel(cid);
        let count: i64 = {
            let conn = s.conn.lock().unwrap();
            conn.query_row("SELECT COUNT(*) FROM reactions", [], |r| r.get(0)).unwrap()
        };
        assert_eq!(count, 0);
    }

    #[test]
    fn agent_reaction_stays_unique_across_display_name_changes() {
        let s = store();
        let g = s.create_group("G", "", None);
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();
        s.upsert_agent("bot-a", "Bot A", "test", false, false, 0);
        assert!(s.add_agent_reaction("bot-a", "Bot A", cid, mid, "👀"));
        s.upsert_agent("bot-a", "Bot Alpha", "test", false, false, 0);
        assert!(!s.add_agent_reaction("bot-a", "Bot Alpha", cid, mid, "👀"));
        let reaction = &s.message(mid).unwrap()["reactions"][0];
        assert_eq!(reaction["users"], json!(["Bot A"]));
        assert_eq!(reaction["reactors"], json!([
            {"type": "agent", "id": "bot-a", "name": "Bot Alpha"}
        ]));
    }

    #[test]
    fn legacy_key_allows_only_one_same_named_user_or_agent_reaction() {
        let s = store();
        s.create_user("Echo", "Echo Person", None, "member").unwrap();
        s.upsert_agent("echo-agent", "Echo", "test", false, false, 0);
        let g = s.create_group("G", "", None);
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "root", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();

        assert!(s.add_reaction("Echo", cid, mid, "👍"));
        assert!(!s.add_agent_reaction("echo-agent", "Echo", cid, mid, "👍"));
        assert_eq!(s.message(mid).unwrap()["reactions"][0]["reactors"], json!([
            {"type": "user", "id": "Echo", "name": "Echo Person"}
        ]));
    }

    #[test]
    fn reaction_migration_classifies_only_unambiguous_legacy_agents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.db");
        let conn = Connection::open(&path).unwrap();
        let legacy = SCHEMA.replace("    reactor_type TEXT NOT NULL DEFAULT 'user',\n", "")
            .replace("    reactor_id TEXT NOT NULL DEFAULT '',\n", "");
        conn.execute_batch(&legacy).unwrap();
        conn.execute("INSERT INTO agents (id, name, last_seen) VALUES \
            ('solo-id', 'Solo', 0), ('bob-agent', 'bob', 0), \
            ('dup-a', 'Duplicate', 0), ('dup-b', 'Duplicate', 0)", []).unwrap();
        conn.execute("INSERT INTO users (username, display_name, created_at) VALUES ('bob', 'Bob', 0)", []).unwrap();
        conn.execute("INSERT INTO reactions (channel_id, message_id, username, emoji, reacted_at) VALUES \
            ('c', 1, 'Solo', '👀', 1), ('c', 1, 'bob', '👍', 2), \
            ('c', 1, 'Duplicate', '🎉', 3)", []).unwrap();
        drop(conn);
        let store = Store::open(&path).unwrap();
        let conn = store.conn.lock().unwrap();
        let solo: (String, String) = conn.query_row("SELECT reactor_type, reactor_id FROM reactions WHERE username = 'Solo'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let bob: (String, String) = conn.query_row("SELECT reactor_type, reactor_id FROM reactions WHERE username = 'bob'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        let duplicate: (String, String) = conn.query_row("SELECT reactor_type, reactor_id FROM reactions WHERE username = 'Duplicate'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(solo, ("agent".into(), "solo-id".into()));
        assert_eq!(bob, ("user".into(), "bob".into()));
        assert_eq!(duplicate, ("user".into(), "Duplicate".into()));
    }

    #[test]
    fn attachments_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("agora.db")).unwrap();
        let g = s.create_group("G", "", None);
        let gid = g["id"].as_str().unwrap();
        let c = s.create_channel(gid, "main", "");
        let cid = c["id"].as_str().unwrap();
        let att = NewAttachment {
            filename: "note.txt".into(),
            mime: "text/plain".into(),
            data: b"hello bytes".to_vec(),
        };
        let m = s.add_message(cid, "with file", "user", "tom", None, None, &[att]);
        let file_id = m["attachments"][0]["id"].as_str().unwrap().to_string();
        assert_eq!(std::fs::read(s.file_path(&file_id)).unwrap(), b"hello bytes");
        let fetched = s.message(m["id"].as_i64().unwrap()).unwrap();
        assert_eq!(fetched["attachments"][0]["filename"], "note.txt");
        // Channel delete unlinks bytes.
        s.delete_channel(cid);
        assert!(!s.file_path(&file_id).exists());
    }

    #[test]
    fn attachment_browser_pages_files_and_deletes_only_one() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("agora.db")).unwrap();
        let g = s.create_group("G", "", None);
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let file = |name: &str| NewAttachment {
            filename: name.into(), mime: "text/plain".into(), data: name.as_bytes().to_vec(),
        };
        let root = s.add_message(
            cid, "Fallback thread name", "user", "tom", None, None,
            &[file("one.txt"), file("two.txt")],
        );
        let root_id = root["id"].as_i64().unwrap();
        s.rename_thread(root_id, Some("Renamed thread"));
        s.add_message(cid, "reply", "agent", "bot", None, Some(root_id), &[file("three.txt")]);

        let first = s.list_attachments(cid, Some(root_id), None, 2, 0);
        let second = s.list_attachments(cid, Some(root_id), None, 2, 2);
        assert_eq!(first.len(), 2);
        assert_eq!(second.len(), 1);
        assert_eq!(first[0]["filename"], "three.txt");
        assert!(first.iter().chain(second.iter()).all(|f| f["thread_name"] == "Renamed thread"));

        let delete_id = root["attachments"][0]["id"].as_str().unwrap();
        let path = s.file_path(delete_id);
        let updated = s.delete_attachment(delete_id).unwrap();
        assert!(!path.exists());
        assert_eq!(updated["id"], root_id);
        assert_eq!(updated["attachments"].as_array().unwrap().len(), 1);
        assert_eq!(s.list_attachments(cid, None, None, 10, 0).len(), 2);

        // Every browser filter uses the `f` alias and must remain executable;
        // unknown kinds intentionally retain the search API's "any" fallback.
        for kind in ["image", "video", "audio", "pdf", "doc", "unknown"] {
            let rows = s.list_attachments(cid, None, Some(kind), 10, 0);
            if kind == "doc" || kind == "unknown" {
                assert!(!rows.is_empty(), "{kind} filter should include text files");
            } else {
                assert!(rows.is_empty(), "{kind} should not match text files");
            }
        }
    }

    #[test]
    fn agents_registry() {
        let s = store();
        s.upsert_agent("mimir", "Mimir", "pantheo-local", false, false, 0);
        s.upsert_agent("mimir", "Mimir 2", "pantheo-local", true, true, 1234);
        let agents = s.known_agents();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0]["name"], "Mimir 2");
        assert_eq!(agents[0]["requires_mention"], true);
        assert_eq!(agents[0]["has_avatar"], true);
        assert_eq!(agents[0]["avatar_v"], 1234);
        assert!(s.remove_agent("mimir"));
        assert!(s.known_agents().is_empty());
    }

    #[test]
    fn agent_usage_migration_discards_ambiguous_rows_and_keeps_new_accounts() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE agent_usage (
                agent_id TEXT PRIMARY KEY, provider TEXT NOT NULL, snapshot TEXT NOT NULL,
                captured_at REAL NOT NULL, updated_at REAL NOT NULL
             );
             INSERT INTO agent_usage VALUES ('bot', 'claude', '{}', 1, 1);",
        ).unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        migrate(&conn);
        let count: i64 = conn.query_row("SELECT count(*) FROM agent_usage", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);
        for account in ["work", "personal"] {
            conn.execute("INSERT INTO agent_usage VALUES ('bot', ?1, 'claude', '{}', 1, 1)", [account]).unwrap();
        }
        migrate(&conn);
        let count: i64 = conn.query_row("SELECT count(*) FROM agent_usage", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn agent_usage_replaces_latest_snapshot_and_is_removed_with_agent() {
        let s = store();
        s.upsert_agent("codex", "Codex", "bridge", false, false, 0);
        s.set_agent_usage("codex", "codex", &json!({"windows": [{"key": "weekly"}]}), 10.0);
        s.set_agent_usage("codex", "codex", &json!({"windows": [{"key": "five_hour"}]}), 20.0);
        let usage = s.agent_usage("codex").unwrap();
        assert_eq!(usage["provider"], "codex");
        assert_eq!(usage["captured_at"], 20.0);
        assert_eq!(usage["windows"][0]["key"], "five_hour");
        s.remove_agent("codex");
        assert!(s.agent_usage("codex").is_none());
    }

    #[test]
    fn agent_dm_policy_defaults_private_and_conversation_is_unique() {
        let s = Store::open_in_memory().unwrap();
        s.create_user("admin", "Admin", None, "admin");
        s.create_user("alice", "Alice", None, "member");
        s.create_user("bob", "Bob", None, "member");
        s.upsert_agent("codex", "Codex", "test", true, false, 1);
        assert!(!s.user_can_start_agent_dm("alice", "codex"));
        assert!(s.user_can_start_agent_dm("admin", "codex"));
        s.set_agent_dm_policy("codex", false, &["alice".into()]);
        assert!(s.user_can_start_agent_dm("alice", "codex"));
        assert!(!s.user_can_start_agent_dm("bob", "codex"));
        s.set_user_disabled("alice", true);
        assert!(!s.user_can_start_agent_dm("alice", "codex"));
        s.set_user_disabled("alice", false);
        let first = s.open_agent_dm("alice", "codex", "Codex");
        let again = s.open_agent_dm("alice", "codex", "Codex");
        assert_eq!(first["id"], again["id"]);
        assert!(s.user_can_see_channel("alice", first["id"].as_str().unwrap()));
        assert!(!s.user_can_see_channel("bob", first["id"].as_str().unwrap()));
        assert_eq!(s.agents_for_channel(first["id"].as_str().unwrap()), vec!["codex"]);
    }

    #[test]
    fn revoked_agent_dm_is_owner_readable_but_not_routable_or_searchable_by_others() {
        let s = Store::open_in_memory().unwrap();
        s.create_user("alice", "Alice", None, "member");
        s.create_user("bob", "Bob", None, "member");
        s.upsert_agent("codex", "Codex", "test", false, false, 1);
        s.set_agent_dm_policy("codex", true, &[]);
        let dm = s.open_agent_dm("alice", "codex", "Codex");
        let cid = dm["id"].as_str().unwrap();
        s.add_message(cid, "private launch phrase", "agent", "codex", Some("Codex"), None, &[]);
        s.set_agent_dm_policy("codex", false, &[]);
        assert!(s.user_owns_agent_dm("alice", cid));
        assert!(!s.agent_dm_route_allowed(cid, "codex"));
        assert_eq!(s.search_messages("launch", false, None, None, None, None, Some("alice"), false, 20, 0).len(), 1);
        assert!(s.search_messages("launch", false, None, None, None, None, Some("bob"), false, 20, 0).is_empty());
        assert!(s.search_messages("launch", false, None, None, None, None, None, false, 20, 0).is_empty());
    }

    #[test]
    fn agent_dm_threads_and_search_use_the_synthetic_group() {
        let s = Store::open_in_memory().unwrap();
        s.create_user("alice", "Alice", None, "member");
        s.create_user("bob", "Bob", None, "member");
        s.upsert_agent("codex", "Codex", "test", false, false, 1);
        s.set_agent_dm_policy("codex", true, &[]);
        let dm = s.open_agent_dm("alice", "codex", "Codex");
        let cid = dm["id"].as_str().unwrap();
        let root = s.add_message(cid, "private launch", "user", "alice", None, None, &[]);
        s.add_message(
            cid,
            "launch reply",
            "agent",
            "codex",
            Some("Codex"),
            root["id"].as_i64(),
            &[],
        );

        let hits = s.search_messages(
            "launch", false, None, Some(DM_GROUP_ID), None, None, Some("alice"), false, 20, 0,
        );
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|hit| hit["group_id"] == DM_GROUP_ID));
        assert!(hits.iter().all(|hit| hit["group_name"] == DM_GROUP_NAME));
        assert!(s.search_messages(
            "launch", false, None, Some(DM_GROUP_ID), None, None, Some("bob"), false, 20, 0,
        ).is_empty());
        assert!(s.search_messages(
            "launch", false, None, Some(DM_GROUP_ID), None, None, None, false, 20, 0,
        ).is_empty());

        let threads = s.my_threads("alice", 20);
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["group_id"], DM_GROUP_ID);
        assert_eq!(threads[0]["group_name"], DM_GROUP_NAME);
    }

    #[test]
    fn users_and_invites_lifecycle() {
        let s = store();
        let u = s.create_user("tom", "Tom", Some(" Tom@Example.COM "), "admin").unwrap();
        assert_eq!(u["username"], "tom");
        assert_eq!(u["email"], "tom@example.com");
        assert_eq!(u["instance_role"], "admin");
        assert_eq!(u["disabled"], false);
        assert_eq!(u["session_version"], 1);
        // Duplicate username refused, existing row untouched.
        assert!(s.create_user("tom", "Imposter", None, "member").is_none());
        assert_eq!(s.user("tom").unwrap()["display_name"], "Tom");
        // Email lookup is case-insensitive.
        assert_eq!(s.user_by_email("TOM@example.com").unwrap()["username"], "tom");
        // unique_username slugs and dedupes.
        assert_eq!(s.unique_username("Tom"), "tom-2");
        assert_eq!(s.unique_username("Alice B"), "alice-b");
        assert_eq!(s.unique_username(""), "user");
        // Disable, role, per-user session revocation.
        assert!(s.set_user_disabled("tom", true));
        assert_eq!(s.user("tom").unwrap()["disabled"], true);
        assert!(s.set_user_disabled("tom", false));
        assert!(s.set_user_instance_role("tom", "member"));
        assert_eq!(s.user("tom").unwrap()["instance_role"], "member");
        assert_eq!(s.bump_session_version("tom"), 2);
        assert_eq!(s.user("tom").unwrap()["session_version"], 2);

        // Invites: shape-checked, case-normalized, consumed on accept.
        assert!(s.create_invite("not-an-email", None, "member").is_none());
        let inv = s.create_invite(" Alice@Example.com ", Some("tom"), "member").unwrap();
        assert_eq!(inv["email"], "alice@example.com");
        assert!(s.pending_invite("ALICE@example.com").is_some());
        s.accept_invite("alice@example.com");
        assert!(s.pending_invite("alice@example.com").is_none());
        assert_eq!(s.list_invites().len(), 1); // kept for provenance
        // Re-inviting a consumed email re-opens it (e.g. after account deletion).
        s.create_invite("alice@example.com", None, "admin").unwrap();
        assert_eq!(s.pending_invite("alice@example.com").unwrap()["instance_role"], "admin");
        assert!(s.delete_invite("alice@example.com"));
        assert!(s.list_invites().is_empty());
    }

    #[test]
    fn delete_user_data_removes_account_row() {
        let s = store();
        s.create_user("tom", "Tom", Some("t@example.com"), "admin");
        s.delete_user_data("tom");
        assert!(s.user("tom").is_none());
        assert!(s.user_by_email("t@example.com").is_none());
    }

    #[test]
    fn user_scoped_search_sees_only_member_groups() {
        let s = store();
        let g1 = s.create_group("Ops", "", Some("tom"));
        let g2 = s.create_group("Secret", "", Some("alice"));
        let c1 = s.create_channel(g1["id"].as_str().unwrap(), "main", "");
        let c2 = s.create_channel(g2["id"].as_str().unwrap(), "main", "");
        s.add_message(c1["id"].as_str().unwrap(), "deploy plan", "user", "tom", None, None, &[]);
        s.add_message(c2["id"].as_str().unwrap(), "deploy secret", "user", "alice", None, None, &[]);
        // Unscoped (privileged) search sees both; tom only his group's hit.
        assert_eq!(s.search_messages("deploy", false, None, None, None, None, None, false, 10, 0).len(), 2);
        let hits = s.search_messages("deploy", false, None, None, None, None, Some("tom"), false, 10, 0);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["text"], "deploy plan");
        assert!(s.search_messages("deploy", false, None, None, None, None, Some("mallory"), false, 10, 0).is_empty());
    }

    #[test]
    fn push_tokens_upsert_list_delete() {
        let s = store();
        s.upsert_push_token("tom", "ExponentPushToken[a]", "ios");
        s.upsert_push_token("ana", "ExponentPushToken[b]", "android");
        s.upsert_push_token("tom", "ExponentPushToken[a]", "ios"); // refresh
        let mut tokens = s.list_push_tokens();
        tokens.sort();
        assert_eq!(
            tokens,
            vec![
                "ExponentPushToken[a]".to_string(),
                "ExponentPushToken[b]".to_string()
            ]
        );
        assert!(s.delete_push_token("ExponentPushToken[a]"));
        assert_eq!(s.list_push_tokens(), vec!["ExponentPushToken[b]".to_string()]);
        // Deleting an account only drops that account's devices.
        s.upsert_push_token("tom", "ExponentPushToken[c]", "ios");
        s.delete_user_data("tom");
        assert_eq!(s.list_push_tokens(), vec!["ExponentPushToken[b]".to_string()]);
    }

    #[test]
    fn push_fanout_follows_channel_visibility() {
        let s = store();
        s.create_user("tom", "", None, "member").unwrap();
        s.create_user("ana", "", None, "member").unwrap();
        s.create_user("mal", "", None, "member").unwrap();
        s.create_user("op", "", None, "admin").unwrap();
        let g = s.create_group("Team", "", Some("tom"));
        let gid = g["id"].as_str().unwrap();
        s.add_member(gid, "user", "tom", "admin", None);
        s.add_member(gid, "user", "ana", "member", None);
        let c = s.create_channel(gid, "general", "");
        let cid = c["id"].as_str().unwrap();

        s.upsert_push_token("tom", "ExponentPushToken[tom]", "ios");
        s.upsert_push_token("ana", "ExponentPushToken[ana]", "ios");
        s.upsert_push_token("mal", "ExponentPushToken[mal]", "ios");
        s.upsert_push_token("op", "ExponentPushToken[op]", "ios");

        // Members and instance admins receive; outsiders don't; the author's
        // own devices are excluded.
        let mut got = s.push_tokens_for_channel(cid, Some("tom"));
        got.sort();
        assert_eq!(got, vec!["ExponentPushToken[ana]", "ExponentPushToken[op]"]);

        // Disabled accounts drop out even while they hold a membership.
        s.set_user_disabled("ana", true);
        let got = s.push_tokens_for_channel(cid, Some("tom"));
        assert_eq!(got, vec!["ExponentPushToken[op]"]);

        // Unknown channel: nobody.
        assert!(s.push_tokens_for_channel("nope", None).is_empty());

        // Pre-account rows ('' owner) are silent until the boot migration
        // claims them for the migrated user.
        s.upsert_push_token("", "ExponentPushToken[legacy]", "ios");
        let got = s.push_tokens_for_channel(cid, None);
        assert!(!got.contains(&"ExponentPushToken[legacy]".to_string()));
        s.claim_unowned_push_tokens("tom");
        let got = s.push_tokens_for_channel(cid, None);
        assert!(got.contains(&"ExponentPushToken[legacy]".to_string()));
        assert!(got.contains(&"ExponentPushToken[tom]".to_string()));
    }

    #[test]
    fn scoped_user_gets_neither_sibling_pushes_nor_search_hits() {
        let s = store();
        s.create_user("alice", "Alice", None, "member").unwrap();
        let group = s.create_group("Team", "", None);
        let gid = group["id"].as_str().unwrap();
        let allowed = s.create_channel(gid, "allowed", "");
        let hidden = s.create_channel(gid, "hidden", "");
        let allowed_id = allowed["id"].as_str().unwrap();
        let hidden_id = hidden["id"].as_str().unwrap();
        s.add_member(gid, "user", "alice", "member", Some(allowed_id));
        s.upsert_push_token("alice", "ExponentPushToken[alice]", "ios");
        s.add_message(
            allowed_id,
            "visible allowed phrase",
            "user",
            "tom",
            None,
            None,
            &[],
        );
        s.add_message(
            hidden_id,
            "private sibling phrase",
            "user",
            "tom",
            None,
            None,
            &[],
        );

        assert!(s
            .push_tokens_for_channel(allowed_id, None)
            .contains(&"ExponentPushToken[alice]".to_string()));
        assert!(!s
            .push_tokens_for_channel(hidden_id, None)
            .contains(&"ExponentPushToken[alice]".to_string()));
        let visible = s.search_messages(
            "visible allowed",
            false,
            None,
            None,
            None,
            None,
            Some("alice"),
            false,
            10,
            0,
        );
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0]["channel_id"], allowed_id);
        assert!(s
            .search_messages(
                "private sibling",
                false,
                None,
                None,
                None,
                None,
                Some("alice"),
                false,
                10,
                0,
            )
            .is_empty());
        let channels = s.search_channels_page("allowed", Some("alice"), NameScope::default(), 10, 0, false).0;
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0]["id"], allowed_id);
    }

    #[test]
    fn user_prefs_are_personal_hidden_and_order() {
        let s = store();
        let g = s.create_group("Team", "", None);
        let gid = g["id"].as_str().unwrap();
        let c1 = s.create_channel(gid, "alpha", "");
        let c2 = s.create_channel(gid, "beta", "");
        let (c1, c2) = (c1["id"].as_str().unwrap(), c2["id"].as_str().unwrap());

        // No prefs yet: empty map.
        assert!(s.user_prefs("tom", "channel").is_empty());

        // Tom hides one channel and orders the pair; Ana sees neither change.
        s.set_pref_hidden("tom", "channel", c1, true);
        s.set_pref_positions("tom", "channel", &[c2.to_string(), c1.to_string()]);
        let tom = s.user_prefs("tom", "channel");
        assert_eq!(tom[c1], (true, Some(2)));
        assert_eq!(tom[c2], (false, Some(1)));
        assert!(s.user_prefs("ana", "channel").is_empty());

        // Un-hiding upserts the same row; ordering survives.
        s.set_pref_hidden("tom", "channel", c1, false);
        assert_eq!(s.user_prefs("tom", "channel")[c1], (false, Some(2)));

        // Group prefs live under their own kind.
        s.set_pref_hidden("tom", "group", gid, true);
        assert_eq!(s.user_prefs("tom", "group")[gid], (true, None));
        assert_eq!(s.user_prefs("tom", "channel").len(), 2);

        // Account deletion sweeps prefs with everything else.
        s.create_user("tom", "", None, "member").unwrap();
        s.delete_user_data("tom");
        assert!(s.user_prefs("tom", "channel").is_empty());
        assert!(s.user_prefs("tom", "group").is_empty());
    }

    #[test]
    fn seed_prefs_copies_legacy_globals_once() {
        let s = store();
        let g = s.create_group("Team", "", None);
        let gid = g["id"].as_str().unwrap();
        let hidden_chan = s.create_channel(gid, "old", "");
        let hid = hidden_chan["id"].as_str().unwrap();
        let plain = s.create_channel(gid, "plain", "");
        let pid = plain["id"].as_str().unwrap();
        // Legacy state: global hidden flag + global manual order.
        s.set_group_hidden(gid, true);
        s.update_channel(hid, None, None, Some(true));
        s.reorder_channels(gid, &[pid.to_string(), hid.to_string()]);

        s.seed_prefs_from_globals("tom");
        let groups = s.user_prefs("tom", "group");
        assert_eq!(groups[gid].0, true);
        let chans = s.user_prefs("tom", "channel");
        assert_eq!(chans[hid], (true, Some(2)));
        assert_eq!(chans[pid], (false, Some(1)));

        // Idempotent: once the user has prefs, later boots leave them alone.
        s.set_pref_hidden("tom", "group", gid, false);
        s.seed_prefs_from_globals("tom");
        assert_eq!(s.user_prefs("tom", "group")[gid].0, false);

        // Other users start clean — the globals were the single admin's view.
        assert!(s.user_prefs("ana", "group").is_empty());
    }

    #[test]
    fn invite_links_are_single_use_and_expire() {
        let s = store();
        let link = s.create_invite_link(Some("tom"), "member", 3600.0);
        let token = link["token"].as_str().unwrap();
        assert_eq!(link["instance_role"], "member");
        assert!(s.valid_invite_link(token).is_some());

        // Consuming marks it used; a second redemption fails.
        assert!(s.use_invite_link(token, "ana"));
        assert!(s.valid_invite_link(token).is_none());
        assert!(!s.use_invite_link(token, "mal"));
        assert_eq!(s.invite_link(token).unwrap()["used_by"], "ana");

        // Expired links don't validate or consume.
        let stale = s.create_invite_link(None, "admin", -1.0);
        let stale_token = stale["token"].as_str().unwrap();
        assert!(s.valid_invite_link(stale_token).is_none());
        assert!(!s.use_invite_link(stale_token, "ana"));

        // Revocation removes the row; listing shows the rest.
        assert!(s.delete_invite_link(stale_token));
        assert!(s.invite_link(stale_token).is_none());
        assert_eq!(s.list_invite_links().len(), 1);
    }

    #[test]
    fn update_message_meta_merges_atomically_across_writers() {
        use std::sync::Arc;
        let s = Arc::new(store());
        let g = s.create_group("G", "", None);
        let c = s.create_channel(g["id"].as_str().unwrap(), "main", "");
        let cid = c["id"].as_str().unwrap();
        let m = s.add_message(cid, "hi", "user", "tom", None, None, &[]);
        let mid = m["id"].as_i64().unwrap();

        // Two writers patching the same message — the unfurl worker vs. an
        // option resolve. Every write adds a key nobody rewrites, so a merge
        // computed from a stale read (the write clobbering the other side's
        // just-added key) stays visible at the end no matter when it happens.
        const ROUNDS: i64 = 200;
        let patch_key = move |s: &Store, prefix: &str, i: i64| {
            let mut patch = serde_json::Map::new();
            patch.insert(format!("{prefix}{i}"), json!(i));
            s.update_message_meta(mid, &Value::Object(patch));
        };
        let (a, b) = (Arc::clone(&s), Arc::clone(&s));
        let ta = std::thread::spawn(move || (0..ROUNDS).for_each(|i| patch_key(&a, "a", i)));
        let tb = std::thread::spawn(move || (0..ROUNDS).for_each(|i| patch_key(&b, "b", i)));
        ta.join().unwrap();
        tb.join().unwrap();
        let meta = &s.message(mid).unwrap()["meta"];
        for i in 0..ROUNDS {
            assert_eq!(meta[format!("a{i}")], i, "lost a{i}");
            assert_eq!(meta[format!("b{i}")], i, "lost b{i}");
        }
    }

    #[test]
    fn unfurl_cache_round_trips_and_expires() {
        let s = store();
        assert!(s.unfurl_cache_get("https://a.com").is_none());
        s.unfurl_cache_put("https://a.com", true, &json!({"title": "A"}));
        let (ok, meta) = s.unfurl_cache_get("https://a.com").unwrap();
        assert!(ok);
        assert_eq!(meta["title"], "A");

        // Failures are cached too, under the shorter TTL.
        s.unfurl_cache_put("https://dead.com", false, &json!({}));
        assert_eq!(s.unfurl_cache_get("https://dead.com").unwrap().0, false);
        s.unfurl_cache_put_at("https://dead.com", false, &json!({}), now() - UNFURL_TTL_ERR - 1.0);
        assert!(s.unfurl_cache_get("https://dead.com").is_none());

        // A success older than its (longer) TTL expires as well.
        s.unfurl_cache_put_at("https://a.com", true, &json!({"title": "A"}), now() - UNFURL_TTL_OK - 1.0);
        assert!(s.unfurl_cache_get("https://a.com").is_none());

        // Re-putting overwrites the stale row.
        s.unfurl_cache_put("https://a.com", true, &json!({"title": "A2"}));
        assert_eq!(s.unfurl_cache_get("https://a.com").unwrap().1["title"], "A2");
    }
}
