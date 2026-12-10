import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { appendMessage, keys, type MessagePages } from "@agora/core";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import {
  fixtureAgents,
  fixtureChannelAgents,
  fixtureGroups,
  fixtureMe,
  fixtureMembers,
  fixtureMessages,
  fixtureReplies,
  fixtureThreads,
  fixtureTemplates,
  fixtureUsers,
} from "@agora/core/testing/fixtures";
import { useUiState } from "../state/ui";
import { Sidebar } from "./Sidebar";
import { ChannelPane } from "./ChannelPane";
import { ThreadPane } from "./ThreadPane";
import { MembersPanel } from "./MembersPanel";
import { expectOpaqueSurface } from "../stories/opaqueSurfaces";

const namedRoot = { ...fixtureMessages[0], alias: "Responsive layout review" };
const namedThreads = fixtureThreads.map(thread => thread.root.id === namedRoot.id
  ? { ...thread, root: namedRoot }
  : thread);

type LayoutMode = "channel" | "thread" | "members";

function RealResponsivePanes({ mode }: { mode: LayoutMode }) {
  const mobileView = useUiState((state) => state.mobileView);
  const threadRoot = useUiState((state) => state.threadRoot);
  const threadExpanded = useUiState((state) => state.threadExpanded);
  return (
    <div id="content">
      <div className={`agora-layout view-${mobileView}${threadExpanded ? " thread-expanded" : ""}`}>
        <Sidebar />
        <ChannelPane />
        {threadRoot != null
          ? <ThreadPane />
          : <div className="agora-thread" id="agora-thread" style={{ display: "none" }} />}
        <MembersPanel />
      </div>
      <span hidden data-layout-mode={mode} />
    </div>
  );
}

const routes = {
  "GET /api/me": fixtureMe,
  "GET /api/groups": { groups: fixtureGroups },
  "GET /api/threads?limit=100": { threads: namedThreads },
  "GET /api/unreads": { items: [] },
  "GET /api/agents": { agents: fixtureAgents },
  "GET /api/users": { users: fixtureUsers },
  "GET /api/groups/product/members": { members: fixtureMembers },
  "GET /api/groups/product/templates": { templates: fixtureTemplates },
  "GET /api/channels/general/agents": { agents: fixtureChannelAgents },
  "GET /api/channels/general/activity": { typing: [], progress: [] },
  "GET /api/activity": { channels: {} },
  "GET /api/channels/general/messages?limit=50": { messages: [namedRoot, ...fixtureMessages.slice(1)] },
  "GET /api/channels/general/messages?limit=50&thread_id=42": { messages: fixtureReplies },
  "GET /api/messages/42": namedRoot,
  "GET /api/channels/general/pins": { pins: [] },
  "GET /api/channels/general/stars": { stars: [] },
  "PUT /api/channels/general/read": { ok: true, last_read_id: 43 },
  "PUT /api/threads/42/read": { ok: true, last_read_id: 45 },
  "DELETE /api/channels/general/messages": { ok: true, deleted: 2 },
  "DELETE /api/channels/general/threads/42/replies": { ok: true, deleted: 2 },
};

function setup(mode: LayoutMode, threadExpanded = false): void {
  useUiState.setState({
    sel: { g: "product", c: "general" },
    view: { kind: "channel" },
    mobileView: mode === "thread" ? "thread" : "main",
    threadRoot: mode === "thread" ? 42 : null,
    membersOpen: mode === "members",
    threadExpanded,
  });
}

function element(canvasElement: HTMLElement, selector: string): HTMLElement {
  const found = canvasElement.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`Missing responsive pane: ${selector}`);
  return found;
}

function threadActionLabels(canvasElement: HTMLElement): HTMLElement[] {
  const actions = element(canvasElement, "#agora-thread .ago-thread-tools");
  return [...actions.querySelectorAll<HTMLElement>(".ago-btn-label")];
}

/* The ⋯ menu is a popover in the top layer: it must open fully inside the
   viewport, paint an opaque surface, and offer Files/attachments + Schedules. */
async function expectToolsMenu(menu: HTMLElement, filesLabel: RegExp): Promise<void> {
  await waitFor(() => expect(menu.matches(":popover-open")).toBe(true));
  expectOpaqueSurface(`#${CSS.escape(menu.id)}`);
  const box = menu.getBoundingClientRect();
  const doc = menu.ownerDocument.documentElement;
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(doc.clientWidth);
  expect(box.bottom).toBeLessThanOrEqual(doc.clientHeight + 1);
  const menuCanvas = within(menu);
  await expect(menuCanvas.findByRole("button", { name: filesLabel })).resolves.toBeVisible();
  await expect(menuCanvas.findByRole("button", { name: /Schedules/ })).resolves.toBeVisible();
}

async function expectNoHorizontalOverflow(canvasElement: HTMLElement): Promise<void> {
  await waitFor(() => {
    const doc = canvasElement.ownerDocument.documentElement;
    expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);
  });
}

const meta = {
  title: "Web/Layouts/Responsive panes",
  component: RealResponsivePanes,
  args: { mode: "channel" },
  parameters: {
    layout: "fullscreen",
    apiRoutes: routes,
    setup: () => setup("channel"),
  },
} satisfies Meta<typeof RealResponsivePanes>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Desktop: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("channel"),
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(element(canvasElement, "#agora-main")).toBeVisible());
    expect(canvasElement.querySelector('[role="alert"]')).not.toBeInTheDocument();
    expect(getComputedStyle(element(canvasElement, "#agora-side")).position).not.toBe("fixed");
    await expectNoHorizontalOverflow(canvasElement);
  },
};

export const DesktopClearChatArmed: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("channel"),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const clear = await canvas.findByRole("button", { name: /^Clear chat$/ });
    await userEvent.click(clear);
    expect(clear).toHaveTextContent("Clear all?");
    expect(clear).toHaveAttribute("title", "Click again to clear all messages");
  },
};

export const PhoneMainPane: Story = {
  globals: { viewport: { value: "phoneUpperBoundary", isRotated: false } },
  parameters: {
    viewport: { defaultViewport: "phoneUpperBoundary" },
    setup: () => setup("channel"),
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(element(canvasElement, "#agora-main")).toBeVisible());
    // The phone media query hides the sidebar; wait out any settling render.
    await waitFor(() => expect(element(canvasElement, "#agora-side")).not.toBeVisible());
    await expectNoHorizontalOverflow(canvasElement);
  },
};

export const PhoneChannelEditor: Story = {
  globals: { viewport: { value: "phoneUpperBoundary", isRotated: false } },
  parameters: {
    viewport: { defaultViewport: "phoneUpperBoundary" },
    setup: () => setup("channel"),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(element(canvasElement, "#agora-main")).toBeVisible());
    await waitFor(() => expect(element(canvasElement, "#agora-side")).not.toBeVisible());
    const actions = canvas.getByRole("button", { name: "Channel actions" });
    expect(actions).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(actions);
    expect(actions).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(await canvas.findByRole("button", { name: "Rename channel" }));
    await expect(canvas.findByLabelText("Channel name")).resolves.toBeVisible();
    await expect(canvas.findByLabelText("Channel description")).resolves.toBeVisible();
    const name = canvasElement.querySelector<HTMLInputElement>("#ago-edit-name");
    const topic = canvasElement.querySelector<HTMLInputElement>("#ago-edit-topic");
    if (!name || !topic) throw new Error("Missing channel edit inputs");
    expect(Number.parseFloat(getComputedStyle(name).fontSize)).toBeGreaterThanOrEqual(16);
    expect(Number.parseFloat(getComputedStyle(topic).fontSize)).toBeGreaterThanOrEqual(16);
    await userEvent.clear(name);
    await expect(canvas.findByRole("button", { name: "Save" })).resolves.toBeDisabled();
    await expectNoHorizontalOverflow(canvasElement);
  },
};

export const TabletThreadOverlay: Story = {
  globals: { viewport: { value: "tabletLowerBoundary", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "tabletLowerBoundary" },
    setup: () => setup("thread"),
  },
  play: async ({ canvasElement }) => {
    const thread = element(canvasElement, "#agora-thread");
    await waitFor(() => expect(thread).toBeVisible());
    await waitFor(() => expect(thread.querySelector(".ago-thread-name")).toHaveTextContent("Responsive layout review"));
    expect(getComputedStyle(thread).position).toBe("fixed");
    expect(element(canvasElement, "#agora-main")).toBeVisible();
    await expectNoHorizontalOverflow(canvasElement);
  },
};

/* Docked to the side, the header actions drop their labels so the thread name
   keeps its room; the titles still name each button. */
export const DesktopThreadDocked: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("thread"),
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(element(canvasElement, "#agora-thread")).toBeVisible());
    const labels = threadActionLabels(canvasElement);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) await waitFor(() => expect(label).not.toBeVisible());
    await expectNoHorizontalOverflow(canvasElement);
    // Docked, the tools sit behind ⋯: an anchored popover with labelled rows.
    const thread = within(element(canvasElement, "#agora-thread"));
    const actions = thread.getByRole("button", { name: "Thread actions" });
    await userEvent.click(actions);
    const menu = element(canvasElement, "#agora-thread .ago-thread-tools");
    await expectToolsMenu(menu, /Thread attachments/);
    for (const label of labels) await waitFor(() => expect(label).toBeVisible());
    expect(thread.getByRole("button", { name: "Close thread" })).toBeVisible();
    menu.querySelector<HTMLButtonElement>("button")?.focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(menu.matches(":popover-open")).toBe(false));
    expect(actions).toHaveFocus();
  },
};

/* A docked thread leaves the channel pane narrow; its tools collapse behind
   ⋯ instead of wrapping under the title. */
export const DesktopChannelBesideThread: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("thread"),
  },
  play: async ({ canvasElement }) => {
    const main = element(canvasElement, "#agora-main");
    await waitFor(() => expect(main.querySelector(".ago-head.is-narrow")).not.toBeNull());
    const head = element(canvasElement, "#agora-main > .ago-head");
    expect(head.scrollWidth).toBeLessThanOrEqual(head.clientWidth + 1);
    const actions = within(main).getByRole("button", { name: "Channel actions" });
    await waitFor(() => expect(actions).toBeVisible());
    await userEvent.click(actions);
    await expectToolsMenu(element(canvasElement, "#agora-main .ago-channel-tools"), /^Channel attachments/);
    await userEvent.click(within(element(canvasElement, "#agora-main .ago-channel-tools")).getByRole("button", { name: /Schedules/ }));
    await waitFor(() => expect(useUiState.getState().schedulesOpen).toBe(true));
    await waitFor(() => expect(element(canvasElement, "#agora-main .ago-channel-tools").matches(":popover-open")).toBe(false));
  },
};

/* A phone channel reaches every tool through ⋯ as a bottom sheet. */
export const PhoneChannelToolsSheet: Story = {
  globals: { viewport: { value: "phone", isRotated: false } },
  parameters: {
    viewport: { defaultViewport: "phone" },
    setup: () => setup("channel"),
  },
  play: async ({ canvasElement }) => {
    const main = element(canvasElement, "#agora-main");
    await waitFor(() => expect(main).toBeVisible());
    await userEvent.click(within(main).getByRole("button", { name: "Channel actions" }));
    const menu = element(canvasElement, "#agora-main .ago-channel-tools");
    await expectToolsMenu(menu, /^Channel attachments/);
    const box = menu.getBoundingClientRect();
    expect(Math.round(box.bottom)).toBe(menu.ownerDocument.documentElement.clientHeight);
    expect(Math.round(box.width)).toBe(menu.ownerDocument.documentElement.clientWidth);
  },
};

export const DesktopThreadExpanded: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("thread", true),
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(element(canvasElement, "#agora-thread")).toBeVisible());
    const labels = threadActionLabels(canvasElement);
    expect(labels.map(l => l.textContent)).toContain("Files");
    for (const label of labels) await waitFor(() => expect(label).toBeVisible());
    await expectNoHorizontalOverflow(canvasElement);
  },
};

export const DesktopClearThreadArmed: Story = {
  globals: { viewport: { value: "desktopBoundary", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "desktopBoundary" },
    setup: () => setup("thread", true),
  },
  play: async ({ canvasElement }) => {
    const thread = within(element(canvasElement, "#agora-thread"));
    const clear = await thread.findByRole("button", { name: /^Clear thread$/ });
    await userEvent.click(clear);
    expect(clear).toHaveTextContent("Clear all?");
    expect(clear).toHaveAttribute("title", "Click again to clear all replies");
  },
};

/* A phone keeps secondary controls behind Thread actions; labels become
   visible when that disclosure opens, and disappear when it closes. */
export const PhoneThreadPane: Story = {
  globals: { viewport: { value: "phone", isRotated: false } },
  args: { mode: "thread" },
  parameters: {
    viewport: { defaultViewport: "phone" },
    setup: () => setup("thread"),
  },
  play: async ({ canvasElement }) => {
    await waitFor(() => expect(element(canvasElement, "#agora-thread")).toBeVisible());
    const canvas = within(canvasElement);
    const actions = canvas.getByRole("button", { name: "Thread actions" });
    const labels = threadActionLabels(canvasElement);
    expect(labels.length).toBeGreaterThan(0);
    expect(actions).toHaveAttribute("aria-expanded", "false");
    for (const label of labels) expect(label).not.toBeVisible();
    // Only ⋯ (and back) in the header: no standalone paperclip.
    const head = element(canvasElement, "#agora-thread > .ago-head");
    const direct = [...head.querySelectorAll<HTMLElement>(":scope > button")].filter(b => b.checkVisibility());
    expect(direct.some(b => b.querySelector(".ico-paperclip, [data-icon='paperclip']") || /Files|attachments/i.test(b.title))).toBe(false);
    await userEvent.click(actions);
    expect(actions).toHaveAttribute("aria-expanded", "true");
    await expectToolsMenu(element(canvasElement, "#agora-thread .ago-thread-tools"), /Thread attachments/);
    // A phone thread already fills the screen: no Expand row.
    expect(element(canvasElement, "#agora-thread .ago-thread-expand")).not.toBeVisible();
    for (const label of labels) await waitFor(() => expect(label).toBeVisible());
    await expectNoHorizontalOverflow(canvasElement);
    await userEvent.click(actions);
    for (const label of labels) await waitFor(() => expect(label).not.toBeVisible());
  },
};

export const TabletMembersOverlay: Story = {
  globals: { viewport: { value: "tablet", isRotated: false } },
  args: { mode: "members" },
  parameters: {
    viewport: { defaultViewport: "tablet" },
    setup: () => setup("members"),
  },
  play: async ({ canvasElement }) => {
    const members = element(canvasElement, "#agora-members-pane");
    await waitFor(() => expect(members).toBeVisible());
    expect(getComputedStyle(members).position).toBe("fixed");
    expect(element(canvasElement, "#agora-main")).toBeVisible();
    await expectNoHorizontalOverflow(canvasElement);
  },
};

// Keep the older page pending until after the click, so the test exercises
// the actual prepend/anchor race instead of relying on a network delay.
const historyRows = Array.from({ length: 50 }, (_, i) => ({
  ...fixtureReplies[0], id: 100 + i, seq: 100 + i, text: `Release checklist update ${i + 1}`,
}));
let releaseOlder: (() => void) | undefined;
let channelReadCalls = 0;
let storyClient: QueryClient;
function JumpLayout({ mode }: { mode: LayoutMode }) {
  storyClient = useQueryClient();
  return <RealResponsivePanes mode={mode} />;
}

export const ThreadJumpToLatest: Story = {
  args: { mode: "thread" },
  render: args => <JumpLayout {...args} />,
  parameters: {
    setup: () => { releaseOlder = undefined; setup("thread"); },
    apiRoutes: { ...routes,
      "GET /api/channels/general/messages?limit=50&thread_id=42": { messages: historyRows },
      "GET /api/channels/general/messages?limit=50&thread_id=42&before_id=100": () =>
        new Promise(resolve => { releaseOlder = () => resolve({ messages: fixtureReplies }); }),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Release checklist update 50");
    const log = element(canvasElement, "#ago-thread-log");
    const newest = (id: number) => storyClient.setQueryData<MessagePages>(keys.messages("general", 42),
      data => appendMessage(data, { ...historyRows[0], id, seq: id, text: `Live reply ${id}` }));
    log.scrollTop = 0;
    const arrow = await canvas.findByRole("button", { name: "Jump to newest reply" });
    expect(arrow.textContent).toBe("");
    await waitFor(() => expect(releaseOlder).toBeDefined());
    newest(150);
    await canvas.findByRole("button", { name: "Jump to newest reply, 1 new" });
    await userEvent.click(arrow);
    releaseOlder!();
    await waitFor(() => expect(canvas.queryByRole("button", { name: /Jump to newest reply/ })).toBeNull());
    newest(151);
    await canvas.findByText("Live reply 151");
    await waitFor(() => expect(log.scrollHeight - log.scrollTop - log.clientHeight).toBeLessThan(2));
  },
};

export const ChannelJumpToLatest: Story = {
  beforeEach: () => { channelReadCalls = 0; },
  render: args => <JumpLayout {...args} />,
  parameters: {
    apiRoutes: { ...routes,
      "PUT /api/channels/general/read": () => { channelReadCalls++; return { ok: true }; },
      "GET /api/groups": { groups: fixtureGroups.map(g => ({ ...g, channels: g.channels?.map(c => ({ ...c, unread: 0 })) })) },
      "GET /api/channels/general/messages?limit=50": { messages: historyRows.map(m => ({ ...m, thread_id: null })) },
      "GET /api/channels/general/messages?limit=50&before_id=100": { messages: [{ ...namedRoot, text: "Older channel history" }] },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Release checklist update 50");
    const log = element(canvasElement, "#ago-log");
    log.scrollTop = log.scrollHeight - log.clientHeight - 200;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(canvas.queryByRole("button", { name: "Jump to newest message" })).toBeNull();
    log.scrollTop = log.scrollHeight - log.clientHeight - Math.max(300, log.clientHeight) - 20;
    const arrow = await canvas.findByRole("button", { name: "Jump to newest message" });
    expect(arrow.textContent).toBe("");
    log.scrollTop = log.scrollHeight - log.clientHeight - 150;
    await waitFor(() => expect(canvas.queryByRole("button", { name: "Jump to newest message" })).toBeNull());
    storyClient.setQueryData(keys.groups, fixtureGroups);
    const countedArrow = await canvas.findByRole("button", { name: "Jump to newest message, 4 new" });
    // Expand the last message after the click handler measured the log,
    // before the browser takes its first smooth-scroll animation step.
    const last = element(log, '[data-mid="149"]');
    countedArrow.addEventListener("click", () => queueMicrotask(() => {
      last.style.minHeight = "600px";
    }), { once: true });
    countedArrow.focus();
    await userEvent.keyboard("{Enter}");
    expect(log).toHaveFocus();
    await waitFor(() => expect(log.scrollHeight - log.scrollTop - log.clientHeight).toBeLessThan(2));
    expect(canvas.queryByRole("button", { name: /Jump to newest message/ })).toBeNull();
    expect(canvas.queryByText("Older channel history")).toBeNull();
    await waitFor(() => expect(channelReadCalls).toBeGreaterThan(0), { timeout: 3000 });
    const previousReads = channelReadCalls;
    await userEvent.click(canvas.getByRole("button", { name: "Jump to latest" }));
    await waitFor(() => expect(channelReadCalls).toBeGreaterThan(previousReads), { timeout: 3000 });
    log.scrollTop = 0;
    await canvas.findByText("Older channel history");
    expect(log.scrollHeight - log.scrollTop - log.clientHeight).toBeGreaterThan(250);
  },
};


export const InterruptedThreadJump: Story = {
  ...ThreadJumpToLatest,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Release checklist update 50");
    const log = element(canvasElement, "#ago-thread-log");
    log.scrollTop = 0;
    const arrow = await canvas.findByRole("button", { name: "Jump to newest reply" });
    await waitFor(() => expect(releaseOlder).toBeDefined());
    arrow.click();
    log.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    log.scrollTo({ top: 120, behavior: "instant" });
    const row = element(log, '[data-mid="100"]');
    const before = row.getBoundingClientRect().top;
    releaseOlder!();
    await canvas.findByText(fixtureReplies[0].text);
    await waitFor(() => expect(Math.abs(row.getBoundingClientRect().top - before)).toBeLessThan(2));
  },
};

export const NewReplyWhileReading: Story = {
  ...ThreadJumpToLatest,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Release checklist update 50");
    const log = element(canvasElement, "#ago-thread-log");
    log.scrollTop = log.scrollHeight - log.clientHeight - 150;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(canvas.queryByRole("button", { name: /Jump to newest reply/ })).toBeNull();
    storyClient.setQueryData<MessagePages>(keys.messages("general", 42), data =>
      appendMessage(data, { ...historyRows[0], id: 151, seq: 151, text: "A new reply arrived. ".repeat(200) }));
    await canvas.findByRole("button", { name: "Jump to newest reply, 1 new" });
  },
};

export const LiveReplyWithOlderPageAfterJump: Story = {
  ...ThreadJumpToLatest,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("Release checklist update 50");
    const log = element(canvasElement, "#ago-thread-log");
    log.scrollTop = 0;
    const arrow = await canvas.findByRole("button", { name: "Jump to newest reply" });
    await waitFor(() => expect(releaseOlder).toBeDefined());
    await userEvent.click(arrow);
    await waitFor(() => expect(log.scrollHeight - log.scrollTop - log.clientHeight).toBeLessThan(2));
    await waitFor(() => expect(canvas.queryByRole("button", { name: /Jump to newest reply/ })).toBeNull());
    // Deliver both changes in one cache update while the original anchor exists.
    storyClient.setQueryData<MessagePages>(keys.messages("general", 42), data => {
      if (!data) return data;
      return appendMessage({ pages: [...data.pages, fixtureReplies], pageParams: [...data.pageParams, 100] },
        { ...historyRows[0], id: 151, seq: 151, text: "Live reply delivered with history. ".repeat(40) });
    });
    try {
      await canvas.findByText(/^Live reply delivered with history/);
      expect(log.scrollHeight - log.scrollTop - log.clientHeight).toBeLessThan(2);
    } finally {
      releaseOlder!();
    }
  },
};
