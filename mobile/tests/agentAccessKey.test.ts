import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { Text } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiClient, ApiError, ApiProvider, keys, type PairingRotation, type PairingToken } from "@agora/core";
import { AgentAccessKey } from "../src/components/AgentAccessKey";
import { toast, toastErr } from "../src/components/Toast";
import { ROTATION_COMMITTED_TEXT } from "../src/lib/keyRotation";

jest.mock("lucide-react-native", () => new Proxy({}, { get: () => function MockIcon() { return null; } }));
jest.mock("expo-router", () => ({ Stack: { Screen: () => null } }));
jest.mock("../src/components/AgentAvatar", () => ({ AgentAvatar: () => null }));
jest.mock("expo-clipboard", () => ({ setStringAsync: jest.fn().mockResolvedValue(undefined) }));
jest.mock("../src/components/Toast", () => ({ toast: jest.fn(), toastErr: jest.fn() }));

const rotationAt = (state: PairingRotation["state"], ageSecs = 5, error?: string): PairingRotation => {
  const at = Date.now() / 1000 - ageSecs;
  return { id: "rot-1", agent_id: "atlas", state, error, started_at: at, updated_at: at };
};

class PairingApi extends ApiClient {
  pairing: PairingToken;
  posts: Array<{ path: string; body: unknown }> = [];
  deletes: string[] = [];
  failPost: Error | null = null;
  others: PairingToken[] = [];
  holdPost: Promise<void> | null = null;

  constructor(initial: Partial<PairingToken> = {}) {
    super({ baseUrl: "https://agora.example", token: "test" });
    this.pairing = { id: "pair-1", token: "current-key", name: "Laptop", created_at: 1,
      rotation: null, auto_rotate: { ok: true, agent_id: "atlas" }, ...initial };
  }
  override async get<T>(path: string): Promise<T> {
    if (path === "/api/pairing") return { tokens: [this.pairing, ...this.others] } as T;
    throw new Error(`Unexpected GET ${path}`);
  }
  override async post<T>(path: string, body?: unknown): Promise<T> {
    this.posts.push({ path, body });
    if (this.holdPost) await this.holdPost;
    if (this.failPost) throw this.failPost;
    if ((body as { mode: string }).mode === "manual") {
      this.pairing = { ...this.pairing, rotation: null };
      return { token: "fresh-manual-key" } as T;
    }
    this.pairing = { ...this.pairing, rotation: rotationAt("sent", 0) };
    return { rotation: this.pairing.rotation } as T;
  }
  override async delete<T>(path: string): Promise<T> {
    this.deletes.push(path);
    this.pairing = { ...this.pairing, rotation: null };
    return { ok: true } as T;
  }
}

let tree: TestRenderer.ReactTestRenderer;
let client: QueryClient;
afterEach(() => { act(() => tree?.unmount()); client?.clear(); });
beforeEach(() => jest.clearAllMocks());

async function render(api: PairingApi, pairingId = "pair-1") {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false, gcTime: Infinity } } });
  await act(async () => {
    tree = TestRenderer.create(React.createElement(QueryClientProvider, { client },
      React.createElement(ApiProvider, { client: api },
        React.createElement(AgentAccessKey, { agentId: "atlas", agentName: "Atlas", pairingId }))));
  });
  await flush();
}
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
function button(label: string) {
  return tree.root.findAll((node) => node.props.accessibilityLabel === label && typeof node.props.onPress === "function")[0];
}
async function press(label: string) {
  await act(async () => { button(label).props.onPress(); });
  await flush();
}
function hasText(pattern: string | RegExp) {
  return tree.root.findAllByType(Text).some((node) => {
    const text = React.Children.toArray(node.props.children).filter((c) => typeof c === "string").join("");
    return typeof pattern === "string" ? text === pattern : pattern.test(text);
  });
}
async function refetch() {
  await act(async () => { await client.invalidateQueries({ queryKey: keys.pairing }); });
  await flush();
}

test("eligible agents rotate automatically and celebrate the commit", async () => {
  const api = new PairingApi();
  await render(api);
  expect(button("Rotate key").props.disabled).toBe(false);
  await press("Rotate key");
  expect(api.posts).toEqual([{ path: "/api/pairing/pair-1/rotate", body: { mode: "auto" } }]);
  expect(hasText("Sent the new key to Atlas, waiting for it to save it…")).toBe(true);
  api.pairing = { ...api.pairing, rotation: null, token: "rotated-key" };
  await refetch();
  expect(toast).toHaveBeenCalledWith(ROTATION_COMMITTED_TEXT);
});

test("a rotation cancelled elsewhere is not announced as a commit", async () => {
  const api = new PairingApi();
  await render(api);
  await press("Rotate key");
  api.pairing = { ...api.pairing, rotation: null };  // same key: cancelled, not committed
  await refetch();
  expect(toast).not.toHaveBeenCalledWith(ROTATION_COMMITTED_TEXT);
});

test("ineligible agents keep manual rotation and see the server's reason", async () => {
  const reason = "Agent is offline — rotate manually";
  await render(new PairingApi({ auto_rotate: { ok: false, reason } }));
  expect(button("Rotate key").props.disabled).toBe(true);
  expect(hasText(reason)).toBe(true);
  expect(button("Rotate manually")).toBeDefined();
});

test("auto is refused when the key belongs to another agent", async () => {
  await render(new PairingApi({ auto_rotate: { ok: true, agent_id: "nova" } }));
  expect(button("Rotate key").props.disabled).toBe(true);
});

test("a sent rotation warns that the key may be saved and needs confirmation, then cancels without a commit toast", async () => {
  const api = new PairingApi({ rotation: rotationAt("sent") });
  await render(api);
  expect(hasText(/The bridge may already have saved the new key/)).toBe(true);
  expect(hasText(/Cancelling could lock it out/)).toBe(true);
  await press("Cancel rotation");
  expect(api.deletes).toEqual([]);
  await press("Confirm: Cancel rotation");
  expect(api.deletes).toEqual(["/api/pairing/pair-1/rotate?rotation_id=rot-1"]);
  await refetch();
  expect(toast).toHaveBeenCalledWith("Rotation cancelled — the current key still works");
  expect(toast).not.toHaveBeenCalledWith(ROTATION_COMMITTED_TEXT);
  expect(button("Rotate key")).toBeDefined();
});

test("a saved rotation warns and needs confirmation before cancelling", async () => {
  const api = new PairingApi({ rotation: rotationAt("saved") });
  await render(api);
  expect(hasText(/^Saved by the bridge/)).toBe(true);
  expect(hasText(/Cancelling could lock it out/)).toBe(true);
  await press("Cancel rotation");
  expect(api.deletes).toEqual([]);
  await press("Confirm: Cancel rotation");
  expect(api.deletes).toEqual(["/api/pairing/pair-1/rotate?rotation_id=rot-1"]);
});

test("a rotation stuck for over two minutes suggests a restart", async () => {
  await render(new PairingApi({ rotation: rotationAt("saved", 300) }));
  expect(hasText(/If the bridge is stuck, restart it/)).toBe(true);
});

test("a failed rotation shows the bridge's error and can be retried", async () => {
  await render(new PairingApi({ rotation: rotationAt("failed", 10, "token file is read-only") }));
  expect(hasText(/token file is read-only/)).toBe(true);
  expect(button("Rotate again").props.disabled).toBe(false);
});

test("manual rotation is confirmed, reveals the key once, then forgets it", async () => {
  const api = new PairingApi();
  await render(api);
  await press("Rotate manually");
  expect(api.posts).toEqual([]);
  await press("Confirm: Rotate manually");
  expect(api.posts[0].body).toEqual({ mode: "manual" });
  expect(hasText("fresh-manual-key")).toBe(true);
  expect(button("Copy Access key")).toBeDefined();
  await press("Done with new key");
  expect(hasText("fresh-manual-key")).toBe(false);
});

test("server refusals surface the detail through toastErr", async () => {
  const api = new PairingApi();
  api.failPost = new ApiError(409, "a rotation is already in progress");
  await render(api);
  await press("Rotate key");
  expect(toastErr).toHaveBeenCalledWith("Couldn't rotate key", api.failPost);
});

test("the section stays hidden when the pairing is gone", async () => {
  const api = new PairingApi();
  api.pairing = { ...api.pairing, id: "other" };
  await render(api);
  expect(tree.root.findAll((node) => node.props.accessibilityLabel === "Access key")).toHaveLength(0);
});

test("a legacy name source resolves to the one pairing with that name", async () => {
  await render(new PairingApi(), "Laptop");
  expect(tree.root.findAll((node) => node.props.accessibilityLabel === "Access key")).not.toHaveLength(0);
  expect(button("Rotate key")).toBeDefined();
});

test("a legacy name shared by two pairings resolves to neither", async () => {
  const api = new PairingApi();
  api.others = [{ ...api.pairing, id: "pair-2", token: "other-key" }];
  await render(api, "Laptop");
  expect(tree.root.findAll((node) => node.props.accessibilityLabel === "Access key")).toHaveLength(0);
});

test("manual rotation is inert while another key request is in flight", async () => {
  const api = new PairingApi();
  let release!: () => void;
  api.holdPost = new Promise<void>((resolve) => { release = resolve; });
  await render(api);
  expect(button("Rotate manually").props.disabled).toBe(false);
  await press("Rotate key");
  expect(button("Rotate manually").props.disabled).toBe(true);
  await press("Rotate manually");
  expect(button("Confirm: Rotate manually")).toBeUndefined();
  await act(async () => { release(); });
  await flush();
  expect(api.posts).toHaveLength(1);
});

test("a rotation on hold because the key is shared says so and isn't called stalled", async () => {
  await render(new PairingApi({ rotation: { ...rotationAt("saved", 600), blocked_by: "helper" } }));
  expect(hasText(/^On hold: another agent \(helper\)/)).toBe(true);
  expect(hasText(/If the bridge is stuck/)).toBe(false);
});
