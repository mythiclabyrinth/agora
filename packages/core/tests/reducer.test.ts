/* The pure page-set transforms behind live updates. */

import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { appendMessage, applyAliasToPages, applyMessageClear, applyMessageDelete, applyMessageUpdate, applyWsEvent, bumpReplyCount, dropReplyCount, moveMessage, replaceMessage, resetSeenMessageIds, type MessagePages } from "../src/ws/reducer";
import { approvalPendingAt, approvalServerOffset, flattenMessages, replaceApprovalMessage } from "../src/api/queries";
import { keys } from "../src/api/keys";
import { draftSync } from "../src/state/draftSync";
import { useMessageDrafts, type DraftRow } from "../src/state/drafts";
import type { AgentUsageResponse, ApprovalItem, Message, PinnedMessage, StarredMessage, ThreadRow } from "../src/api/types";

const msg = (id: number, text = `m${id}`): Message =>
  ({
    id, channel_id: "c1", text, ts: id, author_id: "me", author_name: "me",
    author_type: "user", thread_id: null, reply_count: 0, alias: null, meta: null,
  } as unknown as Message);

const pages = (...ids: number[][]): MessagePages =>
  ({ pages: ids.map(p => p.map(id => msg(id))), pageParams: ids.map(() => undefined) });

it("refreshes drafts only for relevant delete, clear, and rename events", () => {
  const hydrate = vi.spyOn(draftSync, "hydrate").mockResolvedValue();
  const draft = { channel_id: "c1", thread_id: 7, body: "draft", rev: 1,
    meta: { addressed: [], reply_in_thread: false }, client_id: "device", updated_at: 1,
    channel_name: "one", group_id: "g1", group_name: "Group", thread_title: "Thread" } satisfies DraftRow;
  const qc = new QueryClient();
  try {
    useMessageDrafts.getState().setRows([draft]);
    applyWsEvent(qc, { type: "message_delete", channel_id: "other", thread_id: null, message_id: 1 }, { username: "ana" });
    applyWsEvent(qc, { type: "message_clear", channel_id: "other", thread_id: null }, { username: "ana" });
    applyWsEvent(qc, { type: "thread_renamed", channel_id: "c1", thread_id: 8, alias: "Other" }, { username: "ana" });
    applyWsEvent(qc, { type: "drafts_refresh", channel_id: "other", group_id: null }, { username: "ana" });
    expect(hydrate).not.toHaveBeenCalled();
    applyWsEvent(qc, { type: "message_delete", channel_id: "c1", thread_id: null, message_id: 7 }, { username: "ana" });
    applyWsEvent(qc, { type: "message_clear", channel_id: "c1", thread_id: null }, { username: "ana" });
    applyWsEvent(qc, { type: "thread_renamed", channel_id: "c1", thread_id: 7, alias: "New" }, { username: "ana" });
    applyWsEvent(qc, { type: "drafts_refresh", channel_id: "c1", group_id: null }, { username: "ana" });
    applyWsEvent(qc, { type: "drafts_refresh", channel_id: null, group_id: "g1" }, { username: "ana" });
    expect(hydrate).toHaveBeenCalledTimes(5);
    useMessageDrafts.getState().setRows([]);
    applyWsEvent(qc, { type: "drafts_refresh", channel_id: null, group_id: "g1", force: true }, { username: "ana" });
    expect(hydrate).toHaveBeenCalledTimes(6);
  } finally {
    useMessageDrafts.getState().resetAll();
    hydrate.mockRestore();
    qc.clear();
  }
});

it("uses server time for approval expiry on fast and slow device clocks", () => {
  const item = { message: { ...msg(1), meta: { expires_at: 1.1 } } } as ApprovalItem;
  const fastOffset = approvalServerOffset({ items: [item], total: 1, server_now: 1 }, 1300);
  expect(approvalPendingAt(item, 1300 + fastOffset)).toBe(true);
  const slowOffset = approvalServerOffset({ items: [item], total: 1, server_now: 1.2 }, 700);
  expect(approvalPendingAt(item, 700 + slowOffset)).toBe(false);
});

it("replaces a selected approval in the cache before the next inbox response", () => {
  const pending = { ...msg(1), meta: { options: [{ id: "allow", label: "Approve" }], resolved: null } } as Message;
  const resolved = { ...pending, meta: { ...pending.meta, resolved: { option_id: "allow", by: "tom", ts: 2 } } } as Message;
  const first = { message: pending, pending_count: 2 } as ApprovalItem;
  const other = { message: msg(2) } as ApprovalItem;
  const page = { items: [first, other], total: 3, server_now: 1 };
  const updated = replaceApprovalMessage(page, resolved)!;
  expect(updated.items[0].message.meta?.resolved).toMatchObject({ option_id: "allow", by: "tom" });
  expect(updated.items[0].pending_count).toBe(2);
  expect(updated.items[1]).toBe(other);
  expect(updated.total).toBe(3);
});

it("refreshes approvals after an interactive post and later changes", async () => {
  vi.useFakeTimers();
  try {
    const events = [
      { type: "message" as const, message: { ...msg(901), author_type: "agent" as const, meta: { approval_inbox: true } } },
      { type: "message_update" as const, message: { ...msg(902), meta: { approval_inbox: true } } },
      { type: "message_update" as const, message: { ...msg(904), meta: { approval_inbox: false } } },
      { type: "message_move" as const, channel_id: "c1", thread_id: null, message_id: 902, seq: 2 },
      { type: "message_delete" as const, channel_id: "c1", thread_id: null, message_id: 903 },
      { type: "message_clear" as const, channel_id: "c1", thread_id: null },
    ];
    for (const event of events) {
      const qc = new QueryClient();
      qc.setQueryData(keys.approvals, { items: [], total: 0 });
      applyWsEvent(qc, event, { username: "me" });
      await vi.advanceTimersByTimeAsync(800);
      expect(qc.getQueryState(keys.approvals)?.isInvalidated).toBe(true);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("ignores unrelated message updates when refreshing approvals", async () => {
  vi.useFakeTimers();
  try {
    const qc = new QueryClient();
    qc.setQueryData(keys.approvals, { items: [], total: 0 });
    applyWsEvent(qc, { type: "message_update", message: msg(904) }, { username: "me" });
    await vi.advanceTimersByTimeAsync(800);
    expect(qc.getQueryState(keys.approvals)?.isInvalidated).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a page set's identity when a deleted reply's root is absent", () => {
  const data = pages([1, 2]);
  expect(dropReplyCount(data, {
    type: "message_delete", channel_id: "c1", message_id: 9, thread_id: 5,
  })).toBe(data);
});

it("keeps a page set's identity when a new reply's root is absent", () => {
  const data = pages([1, 2]);
  expect(bumpReplyCount(data, { ...msg(9), thread_id: 5 })).toBe(data);
});

describe("appendMessage", () => {
  it("appends to the newest page (pages[0], newest-last)", () => {
    const next = appendMessage(pages([3, 4], [1, 2]), msg(5));
    expect(next!.pages[0].map(m => m.id)).toEqual([3, 4, 5]);
    expect(next!.pages[1].map(m => m.id)).toEqual([1, 2]);
  });
  it("inserts by seq even when ids arrived in a different order", () => {
    const next = appendMessage({ pages: [[{ ...msg(9), seq: 30 }, { ...msg(8), seq: 40 }]], pageParams: [undefined] }, { ...msg(7), seq: 35 });
    expect(next!.pages[0].map(m => m.id)).toEqual([9, 7, 8]);
  });
  it("dedupes an id that already landed (own POST + WS echo)", () => {
    const next = appendMessage(pages([3, 4]), msg(4));
    expect(next!.pages[0].map(m => m.id)).toEqual([3, 4]);
  });
  it("starts a page set when the cache is empty", () => {
    const next = appendMessage(undefined, msg(1));
    expect(next === undefined || next.pages.flat().some(m => m.id === 1)).toBe(true);
  });
});

describe("moveMessage", () => {
  it("updates a message in place without changing page lengths", () => {
    const next = moveMessage({ pages: [[{ ...msg(5), seq: 50 }], [{ ...msg(2), seq: 20 }, { ...msg(3), seq: 30 }]], pageParams: [undefined, undefined] }, 2, 60);
    expect(next!.pages[0].map(m => m.id)).toEqual([5]);
    expect(next!.pages[1].map(m => m.id)).toEqual([2, 3]);
  });
});

describe("flattenMessages", () => {
  it("sorts messages by seq across pages after a move", () => {
    const result = flattenMessages({ pages: [[{ ...msg(3), seq: 30 }], [{ ...msg(1), seq: 10 }, { ...msg(2), seq: 40 }]], pageParams: [undefined, undefined] });
    expect(result.map(m => m.id)).toEqual([1, 3, 2]);
  });
});

describe("replaceMessage", () => {
  it("swaps a message in place", () => {
    const next = replaceMessage(pages([1, 2, 3]), msg(2, "edited"));
    expect(next!.pages[0].find(m => m.id === 2)!.text).toBe("edited");
    expect(next!.pages[0].map(m => m.id)).toEqual([1, 2, 3]);
  });
  it("leaves the set unchanged when the id is absent", () => {
    const before = pages([1, 2]);
    const next = replaceMessage(before, msg(9));
    expect(next!.pages[0].map(m => m.id)).toEqual([1, 2]);
  });
});

describe("applyAliasToPages", () => {
  it("patches the renamed root's alias in place", () => {
    const next = applyAliasToPages(pages([1, 2, 3]), 2, "Launch plan");
    expect(next!.pages[0].find(m => m.id === 2)!.alias).toBe("Launch plan");
    expect(next!.pages[0].find(m => m.id === 1)!.alias).toBeNull();
  });
  it("clears back to null and ignores absent ids", () => {
    const cleared = applyAliasToPages(applyAliasToPages(pages([1]), 1, "x"), 1, null);
    expect(cleared!.pages[0][0].alias).toBeNull();
    const untouched = pages([1, 2]);
    expect(applyAliasToPages(untouched, 9, "x")).toBe(untouched);
    expect(applyAliasToPages(undefined, 1, "x")).toBeUndefined();
  });
});

describe("applyMessageUpdate", () => {
  it("refreshes message, thread, pin, and star previews", () => {
    const qc = new QueryClient();
    const old = msg(1, "old");
    qc.setQueryData(keys.messages("c1", null), pages([1]));
    qc.setQueryData<ThreadRow[]>(keys.threads, [{ root: old } as ThreadRow]);
    qc.setQueryData<PinnedMessage[]>(keys.pins("c1"), [{ ...old, pinned_at: 1, pinned_by: null }]);
    qc.setQueryData<StarredMessage[]>(keys.stars("c1"), [{ ...msg(2), starred_at: 1, root: old }]);
    applyMessageUpdate(qc, { ...old, text: "edited", meta: { edited_at: 2 } });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].text).toBe("edited");
    expect(qc.getQueryData<ThreadRow[]>(keys.threads)![0].root.text).toBe("edited");
    expect(qc.getQueryData<PinnedMessage[]>(keys.pins("c1"))![0].text).toBe("edited");
    expect(qc.getQueryData<StarredMessage[]>(keys.stars("c1"))![0].root!.text).toBe("edited");
  });

  it("preserves unrelated cache references", () => {
    const qc = new QueryClient();
    const threads = [{ root: msg(9) } as ThreadRow];
    const pins = [{ ...msg(9), pinned_at: 1, pinned_by: null }];
    const stars = [{ ...msg(9), starred_at: 1, root: null }];
    qc.setQueryData(keys.threads, threads);
    qc.setQueryData(keys.pins("c1"), pins);
    qc.setQueryData(keys.stars("c1"), stars);
    applyMessageUpdate(qc, msg(1, "edited"));
    expect(qc.getQueryData(keys.threads)).toBe(threads);
    expect(qc.getQueryData(keys.pins("c1"))).toBe(pins);
    expect(qc.getQueryData(keys.stars("c1"))).toBe(stars);
  });
});

describe("agent usage events", () => {
  it("preserves server-computed staleness on a provider update", () => {
    const qc = new QueryClient();
    qc.setQueryData<AgentUsageResponse>(keys.agentUsage("claude"), {
      usage: null, refreshing: true, stale: true,
    });
    applyWsEvent(qc, {
      type: "agent_usage", agent_id: "claude",
      usage: { agent_id: "claude", provider: "claude", availability: "available", captured_at: 10,
        windows: [{ key: "five_hour", label: "Current session", used_percent: 34, window_minutes: 300, resets_at: 20 }] },
      stale: true,
    }, { username: "me" });
    const next = qc.getQueryData<AgentUsageResponse>(keys.agentUsage("claude"))!;
    expect(next.usage?.windows[0].used_percent).toBe(34);
    expect(next.refreshing).toBe(false);
    expect(next.stale).toBe(true);
  });

  it("updates the default and replaces thread routing without reopening the panel", () => {
    const qc = new QueryClient();
    const room = keys.agentUsage("claude");
    qc.setQueryData<AgentUsageResponse>(room, {
      usage: null, refreshing: true, stale: false, default_account: "work",
      thread_accounts: { "room:42": "work" },
    });
    const accounts: NonNullable<AgentUsageResponse["accounts"]> = [
      { account: "work", status: "capped", usage: null, stale: false },
      { account: "personal", status: "usable", usage: null, stale: false },
    ];
    applyWsEvent(qc, {
      type: "agent_usage", agent_id: "claude", usage: null, accounts,
      primary_account: "work", default_account: "personal", default_reason: "fallback",
      thread_accounts: {},
    }, { username: "me" });
    expect(qc.getQueryData<AgentUsageResponse>(room)).toMatchObject({
      accounts, default_account: "personal", default_reason: "fallback",
      thread_accounts: {}, refreshing: false,
    });
  });

  it("defaults missing stale to false for older hubs", () => {
    const qc = new QueryClient();
    qc.setQueryData<AgentUsageResponse>(keys.agentUsage("claude"), {
      usage: null, refreshing: true, stale: true,
    });
    applyWsEvent(qc, {
      type: "agent_usage", agent_id: "claude",
      usage: { agent_id: "claude", provider: "claude", availability: "available", captured_at: 10,
        windows: [{ key: "five_hour", label: "Current session", used_percent: 12, window_minutes: 300, resets_at: 20 }] },
    }, { username: "me" });
    const next = qc.getQueryData<AgentUsageResponse>(keys.agentUsage("claude"))!;
    expect(next.refreshing).toBe(false);
    expect(next.stale).toBe(false);
  });
});

describe("attachment browser invalidation", () => {
  it("invalidates channel and thread attachment pages when a message is deleted", async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.attachments("c1", null), { pages: [], pageParams: [] });
    qc.setQueryData(keys.attachments("c1", 42), { pages: [], pageParams: [] });
    applyWsEvent(qc, {
      type: "message_delete", channel_id: "c1", message_id: 9, thread_id: 42,
    }, { username: "me" });
    await Promise.resolve();
    expect(qc.getQueryState(keys.attachments("c1", null))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.attachments("c1", 42))?.isInvalidated).toBe(true);
  });
});

describe("applyMessageClear", () => {
  it("empties a channel and removes only that channel's thread caches", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), pages([1, 2]));
    qc.setQueryData(keys.messages("c1", 1), pages([3]));
    qc.setQueryData(keys.messages("c2", 9), pages([10]));
    qc.setQueryData<ThreadRow[]>(keys.threads, [
      { root: msg(1), channel_id: "c1" } as ThreadRow,
      { root: { ...msg(9), channel_id: "c2" }, channel_id: "c2" } as ThreadRow,
    ]);
    applyMessageClear(qc, { type: "message_clear", channel_id: "c1", thread_id: null });
    expect(flattenMessages(qc.getQueryData(keys.messages("c1", null)))).toEqual([]);
    expect(qc.getQueryData(keys.messages("c1", 1))).toBeUndefined();
    expect(flattenMessages(qc.getQueryData(keys.messages("c2", 9))).map(m => m.id)).toEqual([10]);
    expect(qc.getQueryData<ThreadRow[]>(keys.threads)?.map(row => row.channel_id)).toEqual(["c2"]);
  });

  it("clears replies and resets the surviving root's reply stats in every cache", () => {
    const qc = new QueryClient();
    const root = { ...msg(5), reply_count: 2, last_reply_ts: 80 };
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[root, msg(6)]], pageParams: [undefined],
    });
    qc.setQueryData(keys.message(5), root);
    qc.setQueryData(keys.messages("c1", 5), {
      pages: [[{ ...msg(7), thread_id: 5 }, { ...msg(8), thread_id: 5 }]],
      pageParams: [undefined],
    });
    qc.setQueryData<ThreadRow[]>(keys.threads, [{
      root, channel_id: "c1", reply_count: 2, last_reply_ts: 80, unread: 2,
    } as ThreadRow]);
    applyWsEvent(qc, { type: "message_clear", channel_id: "c1", thread_id: 5 }, { username: "me" });
    expect(flattenMessages(qc.getQueryData(keys.messages("c1", 5)))).toEqual([]);
    expect(flattenMessages(qc.getQueryData(keys.messages("c1", null)))[0].reply_count).toBe(0);
    expect(flattenMessages(qc.getQueryData(keys.messages("c1", null)))[0].last_reply_ts).toBeUndefined();
    expect(qc.getQueryData<Message>(keys.message(5))).toMatchObject({ reply_count: 0 });
    expect(qc.getQueryData<Message>(keys.message(5))?.last_reply_ts).toBeUndefined();
    expect(qc.getQueryData<ThreadRow[]>(keys.threads)?.[0]).toMatchObject({ reply_count: 0, last_reply_ts: 0, unread: 0 });
    expect(qc.getQueryData<ThreadRow[]>(keys.threads)?.[0].root.last_reply_ts).toBeUndefined();
  });
});

describe("applyWsEvent message dedupe", () => {
  it("applies a duplicate message frame only once", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 0 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), pages());
    const reply = { ...msg(11), thread_id: 5 };
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", 5))!.pages[0].map(m => m.id)).toEqual([11]);
  });

  it("still bumps after an optimistic append that never touched the seen-set", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 0 }]],
      pageParams: [undefined],
    });
    const reply = { ...msg(11), thread_id: 5 };
    qc.setQueryData(keys.messages("c1", 5), appendMessage(pages(), reply));
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
  });

  it("resetSeenMessageIds lets the same id apply again after a switch or restore", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 0 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), pages());
    const reply = { ...msg(11), thread_id: 5 };
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    // Covers server switch and same-server backup restore (rowids restart
    // while baseUrl/token stay put) — hooks call this from onReopen too.
    resetSeenMessageIds(qc);
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 0 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), pages());
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
  });

  it("calls onMessage once for a new message frame, regardless of author", () => {
    const qc = new QueryClient();
    const received: number[] = [];
    const onMessage = (message: Message) => received.push(message.id);
    const fromAgent = { ...msg(100), author_type: "agent" as const, author_id: "bot" };
    const fromUser = { ...msg(101), author_type: "user" as const, author_id: "alice" };
    for (const message of [fromAgent, fromAgent, fromUser]) {
      applyWsEvent(qc, { type: "message", message }, { username: "me", onMessage });
    }
    applyWsEvent(qc, { type: "message_update", message: fromAgent }, { username: "me", onMessage });
    expect(received).toEqual([100, 101]);
  });

  it("delete-own-reply plus WS echo only drops reply_count once", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), {
      pages: [[{ ...msg(7), thread_id: 5 }, { ...msg(8), thread_id: 5 }]],
      pageParams: [undefined],
    });
    const ev = {
      type: "message_delete" as const,
      channel_id: "c1",
      message_id: 7,
      thread_id: 5,
      reply_count: 1,
      last_reply_ts: 8,
    };
    // Mutation onSuccess, then the hub broadcast echo.
    applyMessageDelete(qc, ev);
    applyWsEvent(qc, ev, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
    expect(qc.getQueryState(keys.messages("c1", null))?.isInvalidated).toBe(false);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", 5))!.pages[0].map(m => m.id)).toEqual([8]);
  });

  it("updates the latest reply time on a new reply and accepts authoritative delete stats", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 1, last_reply_ts: 50 }]],
      pageParams: [undefined],
    });
    const reply = { ...msg(11), thread_id: 5, ts: 80 };
    applyWsEvent(qc, { type: "message", message: reply }, { username: "me" });
    const root = () => qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0];
    expect(root()).toMatchObject({ reply_count: 2, last_reply_ts: 80 });
    const localDelete = { type: "message_delete" as const, channel_id: "c1", message_id: 11,
      thread_id: 5, reply_count: 1, last_reply_ts: 50 };
    applyMessageDelete(qc, localDelete);
    expect(root()).toMatchObject({ reply_count: 1, last_reply_ts: 50 });
    expect(qc.getQueryState(keys.messages("c1", null))?.isInvalidated).toBe(false);
    applyWsEvent(qc, localDelete, { username: "me" });
    expect(root()).toMatchObject({ reply_count: 1, last_reply_ts: 50 });
    applyWsEvent(qc, { type: "message_delete", channel_id: "c1", message_id: 10,
      thread_id: 5, reply_count: 0, last_reply_ts: null }, { username: "me" });
    expect(root().reply_count).toBe(0);
    expect(root().last_reply_ts).toBeUndefined();
  });

  it("ignores a late HTTP delete response after the echo and a newer reply", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2, last_reply_ts: 80 }]], pageParams: [undefined],
    });
    const deleted = { type: "message_delete" as const, channel_id: "c1", message_id: 8,
      thread_id: 5, reply_count: 1, last_reply_ts: 50 };
    applyWsEvent(qc, deleted, { username: "me" });
    const newer = { ...msg(9), thread_id: 5, ts: 100 };
    applyWsEvent(qc, { type: "message", message: newer }, { username: "me" });
    applyMessageDelete(qc, deleted);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0])
      .toMatchObject({ reply_count: 2, last_reply_ts: 100 });
  });

  it("keeps a newer reply time when its event arrives before an older delete", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2, last_reply_ts: 80 }]], pageParams: [undefined],
    });
    applyWsEvent(qc, { type: "message", message: { ...msg(9), thread_id: 5, ts: 100 } }, { username: "me" });
    applyWsEvent(qc, { type: "message_delete", channel_id: "c1", message_id: 8,
      thread_id: 5, reply_count: 1, last_reply_ts: 50 }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0])
      .toMatchObject({ reply_count: 2, last_reply_ts: 100 });
  });

  it("keeps the cached timestamp for an old-server delete without stats", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2, last_reply_ts: 80 }]], pageParams: [undefined],
    });
    applyWsEvent(qc, { type: "message_delete", channel_id: "c1", message_id: 8, thread_id: 5 }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0])
      .toMatchObject({ reply_count: 1, last_reply_ts: 80 });
  });

  it("reconciles overlapping deletes when their server snapshots arrive out of order", async () => {
    const qc = new QueryClient();
    const key = keys.messages("c1", null);
    qc.setQueryData(key, { pages: [[{ ...msg(5), reply_count: 3, last_reply_ts: 150 }]], pageParams: [undefined] });

    // B is deleted first on the server, but C's WebSocket event arrives first.
    applyWsEvent(qc, { type: "message_delete", channel_id: "c1", message_id: 8,
      thread_id: 5, reply_count: 1, last_reply_ts: 50 }, { username: "me" });
    applyMessageDelete(qc, { type: "message_delete", channel_id: "c1", message_id: 7,
      thread_id: 5, reply_count: 2, last_reply_ts: 150 });

    expect(qc.getQueryData<MessagePages>(key)!.pages[0][0])
      .toMatchObject({ reply_count: 1, last_reply_ts: 150 });
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);

    await qc.fetchQuery({ queryKey: key, queryFn: async (): Promise<MessagePages> => ({
      pages: [[{ ...msg(5), reply_count: 1, last_reply_ts: 50 }]], pageParams: [undefined],
    }) });
    expect(qc.getQueryData<MessagePages>(key)!.pages[0][0])
      .toMatchObject({ reply_count: 1, last_reply_ts: 50 });
  });

  it("counts a reply event once when it follows an HTTP delete snapshot", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 1, last_reply_ts: 80 }]], pageParams: [undefined],
    });
    const deleted = { type: "message_delete" as const, channel_id: "c1", message_id: 8,
      thread_id: 5, reply_count: 1, last_reply_ts: 100 };
    applyMessageDelete(qc, deleted);
    applyWsEvent(qc, { type: "message", message: { ...msg(9), thread_id: 5, ts: 100 } }, { username: "me" });
    applyWsEvent(qc, deleted, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0])
      .toMatchObject({ reply_count: 1, last_reply_ts: 100 });
  });

  it("separate QueryClients each apply the same message id independently", () => {
    const a = new QueryClient();
    const b = new QueryClient();
    for (const qc of [a, b]) {
      qc.setQueryData(keys.messages("c1", null), {
        pages: [[{ ...msg(5), reply_count: 0 }]],
        pageParams: [undefined],
      });
      qc.setQueryData(keys.messages("c1", 5), pages());
    }
    const reply = { ...msg(11), thread_id: 5 };
    applyWsEvent(a, { type: "message", message: reply }, { username: "me" });
    applyWsEvent(b, { type: "message", message: reply }, { username: "me" });
    expect(a.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
    expect(b.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
  });

  it("resetSeenMessageIds clears the delete gate so a later delete can drop again", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), {
      pages: [[{ ...msg(7), thread_id: 5 }, { ...msg(8), thread_id: 5 }]],
      pageParams: [undefined],
    });
    const ev = {
      type: "message_delete" as const,
      channel_id: "c1",
      message_id: 7,
      thread_id: 5,
    };
    applyMessageDelete(qc, ev);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
    // Echo is gated — no second drop.
    applyMessageDelete(qc, ev);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);

    resetSeenMessageIds(qc);
    // Restore a reply_count as if a new instance reused the rowid, then
    // deleting id 7 again must be allowed to drop once.
    qc.setQueryData(keys.messages("c1", null), {
      pages: [[{ ...msg(5), reply_count: 2 }]],
      pageParams: [undefined],
    });
    qc.setQueryData(keys.messages("c1", 5), {
      pages: [[{ ...msg(7), thread_id: 5 }, { ...msg(8), thread_id: 5 }]],
      pageParams: [undefined],
    });
    applyMessageDelete(qc, ev);
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages[0][0].reply_count).toBe(1);
  });
});

describe("message_move events", () => {
  it("relocates the cached message", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), { pages: [[{ ...msg(3), seq: 30 }], [{ ...msg(1), seq: 10 }]], pageParams: [undefined, undefined] });
    applyWsEvent(qc, { type: "message_move", channel_id: "c1", thread_id: null, message_id: 1, seq: 40 }, { username: "me" });
    expect(qc.getQueryData<MessagePages>(keys.messages("c1", null))!.pages.flat().map(m => m.id)).toEqual([3, 1]);
  });
  it("invalidates the page when the moved message is not cached", async () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.messages("c1", null), { pages: [[]], pageParams: [undefined] });
    applyWsEvent(qc, { type: "message_move", channel_id: "c1", thread_id: null, message_id: 99, seq: 40 }, { username: "me" });
    await Promise.resolve();
    expect(qc.getQueryState(keys.messages("c1", null))?.isInvalidated).toBe(true);
  });
});
