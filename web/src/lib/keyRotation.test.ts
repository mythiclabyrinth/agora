import { describe, expect, it } from "vitest";
import type { PairingRotation, PairingToken } from "@agora/core";
import {
  autoRotateReason,
  CANCEL_SAVED_TEXT,
  CANCEL_SENT_TEXT,
  cancelWarningText,
  canAutoRotate,
  pairingIdFromSource,
  rotationPending,
  rotationStalled,
  rotationStatusText,
} from "./keyRotation";

const rotation = (state: PairingRotation["state"], at = 1000, error?: string): PairingRotation =>
  ({ id: "rot", agent_id: "claude", state, started_at: at, updated_at: at, error });
const pairing = (auto: PairingToken["auto_rotate"]): PairingToken =>
  ({ id: "p1", token: "shown", name: "claude", created_at: 1, auto_rotate: auto });

describe("key rotation helpers", () => {
  it("reads the pairing id only from pairing sources", () => {
    expect(pairingIdFromSource("pairing:abc")).toBe("abc");
    expect(pairingIdFromSource("pairing:")).toBeNull();
    expect(pairingIdFromSource("bridge")).toBeNull();
    expect(pairingIdFromSource(undefined)).toBeNull();
  });

  it("offers auto only for the agent the server named", () => {
    expect(canAutoRotate(pairing({ ok: true, agent_id: "claude" }), "claude")).toBe(true);
    expect(canAutoRotate(pairing({ ok: true, agent_id: "codex" }), "claude")).toBe(false);
    expect(autoRotateReason(pairing({ ok: false, reason: "Agent is offline — rotate manually" }), "claude"))
      .toBe("Agent is offline — rotate manually");
    expect(autoRotateReason(pairing(undefined), "claude")).toMatch(/rotate manually/);
  });

  it("flags only pending rotations without progress for over two minutes", () => {
    expect(rotationPending(rotation("sent"))).toBe(true);
    expect(rotationPending(rotation("failed"))).toBe(false);
    expect(rotationStalled(rotation("saved", 1000), 1100)).toBe(false);
    expect(rotationStalled(rotation("saved", 1000), 1121)).toBe(true);
    expect(rotationStalled(rotation("failed", 1000), 5000)).toBe(false);
  });

  it("describes each state in plain words", () => {
    expect(rotationStatusText(rotation("sent"), "Claude")).toBe("Sent the new key to Claude, waiting for it to save it…");
    expect(rotationStatusText(rotation("saved"), "Claude")).toMatch(/^Saved by the bridge/);
    expect(rotationStatusText(rotation("failed", 1, "token file is read-only"), "Claude"))
      .toContain("token file is read-only");
  });
});

describe("cancelWarningText", () => {
  it("warns for every pending state, since a sent key may already be saved", () => {
    expect(cancelWarningText(rotation("saved"))).toBe(CANCEL_SAVED_TEXT);
    expect(cancelWarningText(rotation("sent"))).toBe(CANCEL_SENT_TEXT);
    expect(CANCEL_SENT_TEXT).toMatch(/may already have saved the new key/);
    expect(cancelWarningText(rotation("failed"))).toBeNull();
    expect(cancelWarningText(null)).toBeNull();
  });
});
