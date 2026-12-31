import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { ApiError, type AgentUsageAccount, type AgentUsageResponse, type PairingRotation, type PairingToken } from "@agora/core";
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

/* ---- Access key (admin-only pairing key rotation) ---- */

const PAIRING_ID = "p-claude";
const pairedClaude = fixtureAgents.map(agent =>
  agent.id === "claude" ? { ...agent, source: `pairing:${PAIRING_ID}` } : agent);
const eligible = { ok: true, agent_id: "claude" };
const rotationAt = (state: PairingRotation["state"], ageSecs = 10, error?: string): PairingRotation => {
  const at = Math.floor(Date.now() / 1000) - ageSecs;
  return { id: "rot-1", agent_id: "claude", state, error, started_at: at, updated_at: at };
};

/** A tiny in-memory pairing server per story, reset in `setup`, so play
    tests can walk a rotation through its states. */
function keyServer(initial: Partial<PairingToken>) {
  let pairing: PairingToken;
  const calls: string[] = [];
  const reset = () => {
    calls.length = 0;
    pairing = { id: PAIRING_ID, token: "story-current-key", name: "claude-laptop", kind: "claude",
      created_at: 1_750_000_000, connected: true, agents: [{ id: "claude", name: "Claude" }],
      rotation: null, auto_rotate: eligible, ...initial };
  };
  reset();
  return {
    calls,
    reset,
    set: (patch: Partial<PairingToken>) => { pairing = { ...pairing, ...patch }; },
    routes: (me = fixtureMe) => ({
      "GET /api/me": me,
      "GET /api/agents": { agents: pairedClaude },
      "GET /api/agents/claude/usage": () => { throw new ApiError(404, "Unknown agent"); },
      "GET /api/pairing": () => ({ tokens: [pairing] }),
      [`POST /api/pairing/${PAIRING_ID}/rotate`]: (body: unknown) => {
        const mode = (body as { mode: string }).mode;
        calls.push(`rotate:${mode}`);
        if (mode === "manual") {
          pairing = { ...pairing, rotation: null };
          return { token: "story-new-key-shown-once" };
        }
        pairing = { ...pairing, rotation: rotationAt("sent", 0) };
        return { rotation: pairing.rotation };
      },
      [`DELETE /api/pairing/${PAIRING_ID}/rotate?rotation_id=rot-1`]: () => {
        calls.push("cancel");
        pairing = { ...pairing, rotation: null };
        return { ok: true };
      },
    }),
  };
}

function keyStory(server: ReturnType<typeof keyServer>, me = fixtureMe) {
  return {
    apiRoutes: server.routes(me),
    setup: () => { server.reset(); useAgentProfile.getState().show("claude"); },
  };
}

async function section(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  return within(await canvas.findByRole("region", { name: "Access key" }));
}

const idleServer = keyServer({});
export const KeyEligibleIdle: Story = {
  parameters: keyStory(idleServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByRole("button", { name: "Rotate key" })).toBeEnabled();
    expect(key.getByRole("button", { name: "Rotate manually" })).toBeEnabled();
    expect(key.queryByRole("status")).not.toBeInTheDocument();
  },
};

const autoServer = keyServer({});
export const KeyAutoRotateCommits: Story = {
  parameters: keyStory(autoServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    await userEvent.click(key.getByRole("button", { name: "Rotate key" }));
    await expect(key.findByText("Sent the new key to Claude, waiting for it to save it…")).resolves.toBeVisible();
    expect(autoServer.calls).toEqual(["rotate:auto"]);
    // The bridge reconnects on the new key: the server clears the rotation.
    autoServer.set({ rotation: null, token: "story-rotated-key" });
    await expect(within(document.body).findByText("Key rotated — the old key no longer works", {}, { timeout: 5000 }))
      .resolves.toBeVisible();
    expect(key.getByRole("button", { name: "Rotate key" })).toBeEnabled();
  },
};

const ineligibleServer = keyServer({ auto_rotate: { ok: false, reason: "Shared by 2 agents — rotate manually and update every bridge" } });
export const KeyIneligible: Story = {
  parameters: keyStory(ineligibleServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByRole("button", { name: "Rotate key" })).toBeDisabled();
    expect(key.getByText("Shared by 2 agents — rotate manually and update every bridge")).toBeVisible();
    expect(key.getByRole("button", { name: "Rotate manually" })).toBeEnabled();
  },
};

const sentServer = keyServer({ rotation: rotationAt("sent") });
export const KeySent: Story = {
  parameters: keyStory(sentServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByText("Sent the new key to Claude, waiting for it to save it…")).toBeVisible();
    expect(key.queryByRole("button", { name: "Rotate key" })).not.toBeInTheDocument();
    expect(key.getByRole("button", { name: "Cancel rotation" })).toBeEnabled();
  },
};

const sentCancelServer = keyServer({ rotation: rotationAt("sent") });
export const KeySentCancelled: Story = {
  parameters: keyStory(sentCancelServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    await userEvent.click(key.getByRole("button", { name: "Cancel rotation" }));
    // "Sent" may already be saved on the bridge (a lost reply): warn first.
    expect(key.getByText(/The bridge may already have saved the new key/)).toBeVisible();
    expect(key.getByText(/Cancelling could lock it out/)).toBeVisible();
    expect(sentCancelServer.calls).toEqual([]);
    await userEvent.click(key.getByRole("button", { name: "Cancel anyway" }));
    await waitFor(() => expect(sentCancelServer.calls).toEqual(["cancel"]));
    await expect(within(document.body).findByText("Rotation cancelled — the current key still works")).resolves.toBeVisible();
    await expect(key.findByRole("button", { name: "Rotate key" })).resolves.toBeEnabled();
    expect(within(document.body).queryByText("Key rotated — the old key no longer works")).not.toBeInTheDocument();
  },
};

const savedServer = keyServer({ rotation: rotationAt("saved") });
export const KeySaved: Story = {
  parameters: keyStory(savedServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByText("Saved by the bridge — waiting for it to reconnect with the new key…")).toBeVisible();
    await userEvent.click(key.getByRole("button", { name: "Cancel rotation" }));
    expect(key.getByText(/Cancelling could lock it out/)).toBeVisible();
    expect(savedServer.calls).toEqual([]);
    await userEvent.click(key.getByRole("button", { name: "Keep waiting" }));
    expect(key.getByRole("button", { name: "Cancel rotation" })).toBeVisible();
  },
};

const savedConfirmServer = keyServer({ rotation: rotationAt("saved") });
export const KeySavedCancelWarning: Story = {
  parameters: keyStory(savedConfirmServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    await userEvent.click(key.getByRole("button", { name: "Cancel rotation" }));
    expect(key.getByText(/Cancelling could lock it out/)).toBeVisible();
    expect(key.getByRole("button", { name: "Cancel anyway" })).toBeVisible();
    expect(savedConfirmServer.calls).toEqual([]);
  },
};

const stalledServer = keyServer({ rotation: rotationAt("saved", 300) });
export const KeyStalled: Story = {
  parameters: keyStory(stalledServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByText(/If the bridge is stuck, restart it/)).toBeVisible();
    expect(key.getByRole("button", { name: "Rotate manually" })).toBeEnabled();
  },
};

const failedServer = keyServer({ rotation: rotationAt("failed", 20, "token file is read-only") });
export const KeyFailed: Story = {
  parameters: keyStory(failedServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    expect(key.getByText(/token file is read-only/)).toBeVisible();
    expect(key.getByRole("button", { name: "Rotate again" })).toBeEnabled();
  },
};

const manualServer = keyServer({});
export const KeyManualRevealed: Story = {
  parameters: keyStory(manualServer),
  play: async ({ canvasElement }) => {
    const key = await section(canvasElement);
    await userEvent.click(key.getByRole("button", { name: "Rotate manually" }));
    expect(key.getByText(/paste the new key into AGORA_PAIRING_TOKEN/)).toBeVisible();
    await userEvent.click(key.getByRole("button", { name: "Back" }));
    await userEvent.click(key.getByRole("button", { name: "Rotate manually" }));
    await userEvent.click(key.getByRole("button", { name: "Rotate now" }));
    await expect(key.findByText("story-new-key-shown-once")).resolves.toBeVisible();
    expect(manualServer.calls).toEqual(["rotate:manual"]);
    expect(key.getByRole("button", { name: "Copy" })).toBeVisible();
  },
};

export const KeyManualDismissed: Story = {
  parameters: keyStory(manualServer),
  play: async (context) => {
    await KeyManualRevealed.play!(context);
    const key = await section(context.canvasElement);
    await userEvent.click(key.getByRole("button", { name: "Done" }));
    expect(key.queryByText("story-new-key-shown-once")).not.toBeInTheDocument();
    expect(key.getByRole("button", { name: "Rotate key" })).toBeVisible();
  },
};

const memberServer = keyServer({});
export const KeyHiddenForMembers: Story = {
  parameters: keyStory(memberServer, { ...fixtureMe, instance_admin: false }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.findByRole("dialog", { name: "Agent profile" })).resolves.toBeVisible();
    expect(canvas.queryByRole("region", { name: "Access key" })).not.toBeInTheDocument();
  },
};
