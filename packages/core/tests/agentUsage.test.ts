import { describe, expect, it } from "vitest";
import type { AgentUsageResponse } from "../src/api/types";
import { selectUsageAccount, usageReadingNote } from "../src/lib/agentUsage";

const panel = {
  refreshing: false, default_account: "personal", default_reason: "fallback", primary_account: "work",
  thread_accounts: { room: "personal", "room:42": "work" },
  accounts: [
    { account: "work", status: "capped", usage: null, stale: false },
    { account: "personal", status: "usable", usage: null, stale: false },
  ],
} satisfies AgentUsageResponse;

describe("usage account selection", () => {
  it("uses the exact current thread, then the bridge-wide default", () => {
    expect(selectUsageAccount(panel, { channelId: "room", threadId: 42 })).toMatchObject({
      selected: { account: "work" }, badges: ["This thread", "Main", "Capped"],
    });
    expect(selectUsageAccount(panel, { channelId: "room", threadId: null })?.badges)
      .toEqual(["This channel", "Fallback"]);
    expect(selectUsageAccount(panel, { channelId: "room", threadId: 99 })?.selected.account)
      .toBe("personal");
  });

  it("keeps a valid manual choice through recovery and falls back if it disappears", () => {
    const recovered = { ...panel, default_account: "work", default_reason: "primary" as const };
    expect(selectUsageAccount(recovered)?.selected.account).toBe("work");
    expect(selectUsageAccount(recovered, undefined, "personal")?.selected.account).toBe("personal");
    const reduced = { ...recovered, accounts: recovered.accounts.slice(0, 1) };
    expect(selectUsageAccount(reduced, undefined, "personal")?.selected.account).toBe("work");
  });

  it("handles older hub panels without accounts or routing", () => {
    const context = { channelId: "room", threadId: 42 };
    expect(selectUsageAccount({ refreshing: false }, context)).toBeNull();
    expect(selectUsageAccount({ accounts: panel.accounts, refreshing: false }, context)?.selected.account)
      .toBe("work");
  });

  it("supports missing and stale readings without hiding the account", () => {
    expect(selectUsageAccount(null)).toBeNull();
    expect(selectUsageAccount({ ...panel, accounts: [] })).toBeNull();
    expect(usageReadingNote("codex", true, false)).toMatch(/^No usage yet/);
    expect(usageReadingNote("codex", true, true)).toBe("Outdated, updates on next message");
    expect(usageReadingNote("claude", false, true)).toBeNull();
  });
});
