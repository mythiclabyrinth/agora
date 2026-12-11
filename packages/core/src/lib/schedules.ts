/* Human-readable schedule cadences. Cron rules are 5-field and evaluated in
   UTC on the server (the Pantheo spec), so cron text always says "UTC";
   anything this compact describer doesn't recognise falls back to the raw
   rule rather than guessing. Kept dependency-free on purpose: the common
   loop shapes (every N, daily, weekdays, monthly) cover what agents create. */

import { DM_GROUP_ID, type MessageMeta, type Schedule, type ScheduleList, type ScheduleSpec } from "../api/types";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type IntervalUnit = "seconds" | "minutes" | "hours" | "days";

const UNIT_SECONDS: Record<IntervalUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };

/** The largest whole unit an interval divides into, for display and editing.
 *  Never rounds: a gap that isn't whole minutes stays in seconds, so saving
 *  an editor pre-filled from it sends back exactly the same interval. */
export function intervalParts(seconds: number): { count: number; unit: IntervalUnit } {
  for (const unit of ["days", "hours", "minutes"] as const) {
    if (seconds >= UNIT_SECONDS[unit] && seconds % UNIT_SECONDS[unit] === 0)
      return { count: seconds / UNIT_SECONDS[unit], unit };
  }
  return { count: Math.max(1, Math.round(seconds)), unit: "seconds" };
}

export function intervalSeconds(count: number, unit: IntervalUnit): number {
  return Math.round(count) * UNIT_SECONDS[unit];
}

function plural(count: number, word: string): string {
  return count === 1 ? `Every ${word}` : `Every ${count} ${word}s`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "Oct 25, 2026 07:00 UTC" — schedules are defined in UTC, so the label is too. */
export function formatUtc(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "Mon, Oct 26, 09:00" in the device's own time zone (for what a person
    asked for in local time; pair it with `formatUtc` where UTC matters). */
export function formatLocal(unixSeconds: number, locale?: string): string {
  return new Date(unixSeconds * 1000).toLocaleString(locale, {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
}

const isNum = (f: string) => /^\d+$/.test(f);
const isNumList = (f: string) => /^\d+(,\d+)*$/.test(f);

function timeList(minute: string, hours: string): string {
  const times = hours.split(",").map(h => `${pad(Number(h))}:${pad(Number(minute))}`);
  return times.length === 1 ? times[0] : `${times.slice(0, -1).join(", ")} and ${times[times.length - 1]}`;
}

function dayIndex(field: string): number { return Number(field) % 7; }

function describeDays(dow: string): string | null {
  if (dow === "1-5") return "Weekdays";
  if (dow === "0,6" || dow === "6,0" || dow === "6,7" || dow === "6-7") return "Weekends";
  if (isNum(dow)) return `Every ${DAY_NAMES[dayIndex(dow)]}`;
  if (isNumList(dow)) return `Every ${dow.split(",").map(d => SHORT_DAYS[dayIndex(d)]).join(", ")}`;
  return null;
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/** Readable text for a 5-field UTC cron rule, or null when unrecognised. */
export function describeCron(expr: string): string | null {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [min, hour, dom, mon, dow] = fields;
  if (mon !== "*") return null;
  if (min === "*" && hour === "*" && dom === "*" && dow === "*") return "Every minute";
  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === "*" && dom === "*" && dow === "*") return plural(Number(everyMin[1]), "minute");
  if (!isNum(min)) return null;
  const at = `:${pad(Number(min))}`;
  if (hour === "*" && dom === "*" && dow === "*") return `Every hour at ${at}`;
  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (everyHour && dom === "*" && dow === "*") return `${plural(Number(everyHour[1]), "hour")} at ${at}`;
  if (!isNumList(hour)) return null;
  const times = `${timeList(min, hour)} UTC`;
  if (dom === "*" && dow === "*") return `Daily at ${times}`;
  if (dom === "*") {
    const days = describeDays(dow);
    return days ? `${days} at ${times}` : null;
  }
  if (isNum(dom) && dow === "*") return `Monthly on the ${ordinal(Number(dom))} at ${times}`;
  return null;
}

/** One line describing when a schedule fires. */
export function describeSchedule(spec: ScheduleSpec): string {
  switch (spec.kind) {
    case "once": return `Once at ${formatUtc(spec.at)}`;
    case "interval": {
      const { count, unit } = intervalParts(spec.seconds);
      return plural(count, unit.slice(0, -1));
    }
    case "cron": return describeCron(spec.expr) ?? `Cron "${spec.expr}" (UTC)`;
  }
}

/** Display order: upcoming active first (soonest), then paused, then finished. */
export function sortSchedules(items: Schedule[]): Schedule[] {
  const rank = (s: Schedule) => (s.status === "active" ? 0 : s.status === "paused" ? 1 : 2);
  return [...items].sort((a, b) => rank(a) - rank(b) || a.run_at - b.run_at);
}

/** When a schedule last posted (or, never having posted, finished). A
    cancelled one ranks by when it was cancelled, as the server's Done list
    does, so a long-running schedule cancelled today isn't buried. */
export function scheduleLastRun(s: Schedule): number {
  if (s.status === "cancelled") return s.finished_at ?? s.updated_at;
  return s.last_run_at ?? s.finished_at ?? s.updated_at;
}

/** One time-ordered list across channels: upcoming runs soonest first,
    then rows with nothing upcoming (finished) by last run, newest first. */
export function sortSchedulesByTime(items: Schedule[]): Schedule[] {
  const upcoming = (s: Schedule) =>
    s.status === "active" || s.status === "paused" ? (s.next_runs[0] ?? s.run_at) : null;
  return [...items].sort((a, b) => {
    const ua = upcoming(a), ub = upcoming(b);
    if (ua != null && ub != null) return ua - ub || a.id.localeCompare(b.id);
    if (ua != null) return -1;
    if (ub != null) return 1;
    return scheduleLastRun(b) - scheduleLastRun(a) || a.id.localeCompare(b.id);
  });
}

/** The Scheduled label, with writer credit when an agent drafted the message. */
export function scheduledLabel(meta: MessageMeta | null | undefined): string {
  return `Scheduled${scheduledWriterSuffix(meta)}`;
}

/** Returns " · written by X" for an agent-drafted message, or an empty string. */
export function scheduledWriterSuffix(meta: MessageMeta | null | undefined): string {
  const writer = meta?.written_by_agent_name || meta?.written_by_agent;
  return writer ? ` · written by ${writer}` : "";
}

/** Longer hover/accessibility text for the same tag. */
export function scheduledTitle(meta: MessageMeta | null | undefined): string {
  const writer = meta?.written_by_agent_name || meta?.written_by_agent;
  return writer
    ? `Posted by a schedule on the author's behalf; ${writer} wrote the message`
    : "Posted by a schedule on the author's behalf";
}

/** Prefix for a row's upcoming times: a paused schedule's `next_runs` are
    what resuming would schedule, not times it will post on its own. */
export function nextRunsLabel(status: Schedule["status"]): string {
  return status === "paused" ? "If resumed:" : "Next:";
}

/** The owner was removed from the schedule's channel: it still posts in
    their name unless stopped, so they keep Pause and Cancel (no Resume or
    retime) to stop it. */
export function lostChannelAccess(schedule: Schedule): boolean {
  return schedule.channel_access === false;
}

export const LOST_ACCESS_NOTE = "You no longer have access to this channel";

/** Shown under a schedule list the server capped (it keeps active ones first). */
export const SCHEDULES_TRUNCATED_NOTE = "Showing the first 1,000 schedules (active first). Others are not listed here.";
/** The same for the Done tab, whose list is latest finished first. */
export const SCHEDULES_DONE_TRUNCATED_NOTE = "Showing the 1,000 most recently finished schedules. Older ones are not listed here.";
export function scheduleTruncatedNote(filter: ScheduleFilter): string {
  return filter === "done" ? SCHEDULES_DONE_TRUNCATED_NOTE : SCHEDULES_TRUNCATED_NOTE;
}

/** Filters apply to the loaded list; counts do not imply a server-wide total.
 *  "done" is the exception: that tab loads every finished schedule on its own
 *  (the default list keeps only the last week's), latest finished first. */
export const SCHEDULE_FILTERS = ["all", "active", "paused", "done"] as const;
export type ScheduleFilter = typeof SCHEDULE_FILTERS[number];
export const scheduleFilterLabel: Record<ScheduleFilter, string> = { all: "All", active: "Active", paused: "Paused", done: "Done" };
/** Keep the rows of one tab, in the caller's order: callers sort (or group by
 *  channel) first, and re-sorting here would scatter a grouped list. */
export function filterSchedules(items: Schedule[], filter: ScheduleFilter): Schedule[] {
  return items.filter(item => filter === "all" || item.status === filter);
}
/** A tab's count. Done counts the separately loaded done list (`done`,
 *  undefined until that tab has been opened), never the default list's
 *  recent few, which would undercount it. */
export function scheduleFilterCount(items: Schedule[], filter: ScheduleFilter, done?: Schedule[]): number {
  if (filter === "done") return done?.length ?? 0;
  return items.filter(item => filter === "all" || item.status === filter).length;
}
/** Keeps only finished (done or cancelled) rows of a Done response (and its
 *  `truncated`): a server that predates `?status=done` ignores it and returns the live list,
 *  whose active and paused rows don't belong on that tab. */
export function onlyDone(list: ScheduleList): ScheduleList {
  const items = list.items.filter(item => item.status === "done" || item.status === "cancelled");
  return items.length === list.items.length ? list : { ...list, items };
}

/** The Done list to count on its badge, or undefined to show none. A count
 *  shows once the data was fetched at or after the tab was last opened
 *  (`openedAt`, ms; null = not open): reopening hides a cached count from an
 *  earlier visit until fresh data lands, but a background refetch while the
 *  tab stays open keeps it (its data is already from this visit). */
export function doneBadgeList(
  query: { data?: ScheduleList; dataUpdatedAt: number },
  openedAt: number | null,
): ScheduleList | undefined {
  if (openedAt == null || !query.data) return undefined;
  return query.dataUpdatedAt >= openedAt ? query.data : undefined;
}

/** A tab's badge text: "" for none, else its count, with "+" on Done when
 *  the server capped that list (there are more than it returned). */
export function scheduleFilterBadge(items: Schedule[], filter: ScheduleFilter, done?: ScheduleList): string {
  const count = scheduleFilterCount(items, filter, done?.items);
  if (!count) return "";
  return `${count.toLocaleString()}${filter === "done" && done?.truncated ? "+" : ""}`;
}
/** A schedule's channel (and group, when known) as one short label, for
 *  lists that don't group rows under channel headings (the Done tab, which
 *  is strictly latest finished first). Agent DMs show the agent's name. */
export function scheduleChannelLabel(schedule: Schedule, groupName?: string): string {
  const channel = schedule.channel_kind === "agent_dm"
    ? schedule.channel_name || "Direct message"
    : `#${schedule.channel_name || schedule.channel_id}`;
  return groupName ? `${channel} · ${groupName}` : channel;
}

/** The name of the group a schedule's channel is in, for its label. Agent
 *  DMs carry group_id "" but are listed under the synthetic DMs group
 *  ("__dms"), which isn't always in `groups`: fall back to its name. */
export function scheduleGroupName(schedule: Schedule, groups: { id: string; name: string }[] | undefined): string | undefined {
  const dm = schedule.channel_kind === "agent_dm" || schedule.group_id === "";
  const id = dm ? DM_GROUP_ID : schedule.group_id;
  return groups?.find(g => g.id === id)?.name || (dm ? "Direct messages" : undefined);
}

/** Empty-state copy for a filtered tab (the "all" tab has its own). */
export function scheduleEmptyCopy(filter: Exclude<ScheduleFilter, "all">): { title: string; description: string } {
  const description = {
    active: "Schedules ready to run will appear here.",
    paused: "Schedules you pause will appear here.",
    done: "Schedules that have finished posting will appear here.",
  }[filter];
  return { title: `No ${filter} schedules`, description };
}

/** The server sets this as a schedule's last_error when a post @mentioned an
 *  agent that wasn't connected as it fired (matches hub/scheduler.rs). */
export const SCHEDULE_OFFLINE_AGENT_ERROR =
  "An agent this message mentions wasn't connected when it posted, so it may not have received it.";

/* ---------------------------------------------- scheduling from the composer */

/** The composer's quick choices when the server names none: in 1 and 3 hours. */
export const DEFAULT_SCHEDULE_PRESETS: readonly number[] = [60, 180];

/** The server's `schedule_presets` (minutes) as a clean list, or the default
    when it is missing (an older server) or malformed. */
export function normalizeSchedulePresets(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [...DEFAULT_SCHEDULE_PRESETS];
  const out: number[] = [];
  for (const m of raw) {
    if (typeof m === "number" && Number.isInteger(m) && m > 0 && !out.includes(m)) out.push(m);
  }
  return out.length ? out.slice(0, 5) : [...DEFAULT_SCHEDULE_PRESETS];
}

/** "In 1 hour", "In 90 minutes", "In 2 days": whole days, else whole hours,
    else minutes. */
export function schedulePresetLabel(minutes: number): string {
  const plural = (n: number, unit: string) => `In ${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return plural(minutes, "minute");
}

/** When a preset fires, from `nowMs`: whole seconds, so the toast and the
    stored time agree. */
export function presetRunAt(minutes: number, nowMs: number = Date.now()): number {
  return Math.round(nowMs / 1000) + minutes * 60;
}

/** The browser's / device's own IANA time zone ("Asia/Kolkata"), which every
    composer schedule time is picked and shown in. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** "India Standard Time" for the device's zone, falling back to its IANA id
    where the runtime has no long names. */
export function timeZoneLongName(at: Date = new Date(), locale?: string): string {
  try {
    const part = new Intl.DateTimeFormat(locale, { timeZoneName: "long" })
      .formatToParts(at)
      .find(p => p.type === "timeZoneName");
    if (part?.value) return part.value;
  } catch { /* fall through */ }
  return browserTimeZone();
}

/** "All times in India Standard Time" — the schedule sheet's subtitle. */
export function scheduleTimeZoneNote(at: Date = new Date(), locale?: string): string {
  return `All times in ${timeZoneLongName(at, locale)}`;
}

/** The toast after scheduling: "Scheduled for Today at 4:30 PM",
    "Tomorrow at 9:00 AM", or "Fri, Oct 30 at 9:00 AM", in local time. */
export function scheduledForLabel(runAt: number, nowMs: number = Date.now(), locale?: string): string {
  const d = new Date(runAt * 1000);
  const time = d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(d) - dayStart(new Date(nowMs))) / 86_400_000);
  const day = days === 0 ? "Today"
    : days === 1 ? "Tomorrow"
    : d.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
  return `Scheduled for ${day} at ${time}`;
}

/** A custom time is usable only if it is still in the future at submit;
    there is no slack, so a time that has just passed is refused here rather
    than by the server. */
export function customRunAtError(runAt: number | null, nowMs: number = Date.now()): string | null {
  if (runAt == null || !Number.isFinite(runAt)) return "Pick a date and time";
  if (runAt * 1000 <= nowMs) return "Pick a time in the future";
  return null;
}

/** The custom picker's opening time: the next whole *local* hour
    (10:10 → 11:00), so zones with a :30 or :45 offset still open on
    the hour. */
export function defaultCustomRunAt(nowMs: number = Date.now()): number {
  const d = new Date(nowMs);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return Math.round(d.getTime() / 1000);
}

/** The wheel picker's four columns: day (0 = today), 12-hour clock hour,
    minute, and AM/PM — local time, as on an iOS date-and-time wheel. */
export interface WheelValue {
  day: number;
  hour12: number;
  minute: number;
  pm: boolean;
}

/** How many days the day column offers, today included. */
export const WHEEL_DAYS = 366;

function localDayStart(ms: number): Date {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Wheel columns → unix seconds, local time. */
export function wheelToRunAt(v: WheelValue, nowMs: number = Date.now()): number {
  const base = localDayStart(nowMs);
  const hour24 = (v.hour12 % 12) + (v.pm ? 12 : 0);
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + v.day, hour24, v.minute);
  return Math.round(d.getTime() / 1000);
}

/** Unix seconds → wheel columns; a time before today clamps to today and
    one past the last day to that day. */
export function runAtToWheel(runAt: number, nowMs: number = Date.now()): WheelValue {
  const d = new Date(runAt * 1000);
  const t0 = localDayStart(nowMs);
  const t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  // Calendar-day difference, immune to a DST hour.
  const days = Math.round((Date.UTC(t1.getFullYear(), t1.getMonth(), t1.getDate())
    - Date.UTC(t0.getFullYear(), t0.getMonth(), t0.getDate())) / 86_400_000);
  const h = d.getHours();
  return {
    day: Math.min(Math.max(days, 0), WHEEL_DAYS - 1),
    hour12: h % 12 || 12,
    minute: d.getMinutes(),
    pm: h >= 12,
  };
}

/** The day column's row: "Today", then "Fri Oct 30" (no comma, as iOS). */
export function wheelDayLabel(day: number, nowMs: number = Date.now(), locale?: string): string {
  if (day === 0) return "Today";
  const base = localDayStart(nowMs);
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + day);
  try {
    const parts = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric" }).formatToParts(d);
    const pick = (t: string) => parts.find(p => p.type === t)?.value ?? "";
    return `${pick("weekday")} ${pick("month")} ${pick("day")}`.trim();
  } catch {
    return d.toDateString().slice(0, 10);
  }
}
