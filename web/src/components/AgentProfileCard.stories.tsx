import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { ApiError, type AgentUsageAccount, type AgentUsageResponse } from "@agora/core";
import { fixtureAgents, fixtureMe } from "@agora/core/testing/fixtures";
import { AgentProfileCard } from "./AgentProfileCard";
import { useAgentProfile } from "./MessageItem";

const now = Math.floor(Date.now() / 1000);
const work: AgentUsageAccount = {
  account: "work", stale: false, status: "usable",
  usage: { agent_id: "claude", account: "work", provider: "claude", availability: "available", captured_at: now - 30,
    windows: [{ key: "five_hour", label: "Current session", used_percent: 34, window_minutes: 300, resets_at: now + 5400 },
      { key: "seven_day", label: "Current week", used_percent: 61, window_minutes: 10080, resets_at: now + 345600 }] },
};
const personal: AgentUsageAccount = {
  ...work, account: "personal",
  usage: { ...work.usage!, account: "personal", windows: [
    { key: "five_hour", label: "Current session", used_percent: 17, window_minutes: 300, resets_at: now + 7200 },
  ] },
};
const single: AgentUsageResponse = {
  accounts: [work], primary_account: "work", default_account: "work", default_reason: "primary",
  refreshing: false, thread_accounts: {},
};
const fallback: AgentUsageResponse = {
  ...single, accounts: [{ ...work, status: "capped", usage: { ...work.usage!, windows: [
    work.usage!.windows[0], { ...work.usage!.windows[1], used_percent: 96 },
  ] } }, personal], default_account: "personal", default_reason: "fallback",
};
const routes = { "GET /api/me": fixtureMe, "GET /api/agents": { agents: fixtureAgents } };

const meta = {
  title: "Web/Connected/Agent profile",
  component: AgentProfileCard,
} satisfies Meta<typeof AgentProfileCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const SingleAccount: Story = {
  parameters: { apiRoutes: { ...routes, "GET /api/agents/claude/usage": single },
    setup: () => useAgentProfile.getState().show("claude") },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByText("34% used")).resolves.toBeVisible();
    expect(canvas.queryByRole("combobox", { name: "Usage account" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "Close agent profile" }));
    expect(useAgentProfile.getState().openId).toBeNull();
  },
};

export const BridgeFallback: Story = {
  parameters: { apiRoutes: { ...routes, "GET /api/agents/claude/usage": fallback },
    setup: () => useAgentProfile.getState().show("claude") },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const choice = await canvas.findByRole("combobox", { name: "Usage account" });
    expect(choice).toHaveValue("personal");
    expect(canvas.getByText("Fallback")).toBeVisible();
    await userEvent.selectOptions(choice, "work");
    expect(canvas.getByText("Capped")).toBeVisible();
    expect(canvas.getByText("34% used")).toBeVisible();
    await userEvent.selectOptions(choice, "personal");
  },
};

export const ThreadAccount: Story = {
  parameters: { apiRoutes: { ...routes,
    "GET /api/agents/claude/usage?channel_id=projects&thread_id=42": {
      ...fallback, thread_accounts: { "projects:42": "work" },
    } }, setup: () => useAgentProfile.getState().show("claude", { channelId: "projects", threadId: 42 }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    expect(await canvas.findByRole("combobox", { name: "Usage account" })).toHaveValue("work");
    expect(canvas.getByText("This thread")).toBeVisible();
    expect(canvas.getByText("34% used")).toBeVisible();
  },
};

export const CodexOutdated: Story = {
  parameters: { apiRoutes: { ...routes, "GET /api/agents/codex/usage": {
    ...single,
    accounts: [{ ...work, stale: true, usage: {
      ...work.usage!, agent_id: "codex", provider: "codex", plan: "pro", captured_at: now - 1800,
      credits: { has_credits: true, balance: "12.50" },
      windows: [{ key: "secondary", label: "Weekly", used_percent: 78, window_minutes: 10080, resets_at: now + 86400 }],
    } }, { account: "personal", usage: null, stale: false, status: "usable" }],
  } }, setup: () => useAgentProfile.getState().show("codex") },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByText("Outdated, updates on next message")).resolves.toBeVisible();
    expect(canvas.getByText("Credit balance: 12.50")).toBeVisible();
    const choice = canvas.getByRole("combobox", { name: "Usage account" });
    await userEvent.selectOptions(choice, "personal");
    expect(canvas.getByText("No usage yet, appears after a message on this account")).toBeVisible();
    await userEvent.selectOptions(choice, "work");
  },
};

export const UsageNotVisible: Story = {
  parameters: { apiRoutes: { ...routes, "GET /api/agents/claude/usage": () => {
    throw new ApiError(404, "Unknown agent");
  } }, setup: () => useAgentProfile.getState().show("claude") },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByRole("dialog", { name: "Agent profile" })).resolves.toBeVisible();
    expect(canvas.queryByText(/^Usage/)).not.toBeInTheDocument();
  },
};
