import type { AgentUsageContext, AgentUsageResponse } from "../api/types";

export function selectUsageAccount(
  panel: AgentUsageResponse | null | undefined,
  context?: AgentUsageContext,
  choice?: string,
) {
  if (!panel) return null;
  const key = context && (context.threadId === null
    ? context.channelId : `${context.channelId}:${context.threadId}`);
  const threadAccount = key ? panel.thread_accounts[key] : undefined;
  const selected = [choice, threadAccount, panel.default_account, panel.primary_account]
    .map(name => panel.accounts.find(entry => entry.account === name))
    .find(entry => entry !== undefined) ?? panel.accounts[0];
  if (!selected) return null;
  const badges: string[] = [];
  if (threadAccount === selected.account) badges.push("This thread");
  if (panel.primary_account === selected.account) badges.push("Main");
  if (panel.default_reason === "fallback" && panel.default_account === selected.account) badges.push("Fallback");
  if (selected.status === "capped") badges.push("Capped");
  if (selected.status === "limited") badges.push("Limited");
  if (selected.status === "unavailable") badges.push("Unavailable");
  return { selected, badges };
}

export function usageReadingNote(provider: string | undefined, stale: boolean, hasWindows: boolean) {
  if (!hasWindows) return "No usage yet, appears after a message on this account";
  if (stale && provider === "codex") return "Outdated, updates on next message";
  if (stale) return "Usage may be outdated";
  return null;
}
