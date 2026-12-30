import { describe, expect, it } from "vitest";
import { pairingRefetchInterval, pairingRotationInFlight } from "../src/api/queries";
import type { PairingRotationState, PairingToken } from "../src/api/types";

const token = (state?: PairingRotationState): PairingToken => ({
  id: `pair-${state ?? "none"}`,
  token: "shown-key",
  name: "claude",
  created_at: 1,
  rotation: state
    ? { id: "rot", agent_id: "claude", state, started_at: 1, updated_at: 1 }
    : null,
  auto_rotate: { ok: true, agent_id: "claude" },
});

describe("pairing rotation polling", () => {
  it("treats sent and saved as in flight, failed and none as settled", () => {
    expect(pairingRotationInFlight([token("sent")])).toBe(true);
    expect(pairingRotationInFlight([token(), token("saved")])).toBe(true);
    expect(pairingRotationInFlight([token("failed"), token()])).toBe(false);
    expect(pairingRotationInFlight(undefined)).toBe(false);
  });

  it("polls every 2s while a rotation is in flight, else keeps the caller's choice", () => {
    expect(pairingRefetchInterval([token("sent")], false)).toBe(2000);
    expect(pairingRefetchInterval([token("saved")], true)).toBe(2000);
    expect(pairingRefetchInterval([token("failed")], true)).toBe(4000);
    expect(pairingRefetchInterval([token()], false)).toBe(false);
    expect(pairingRefetchInterval(undefined, false)).toBe(false);
  });
});
