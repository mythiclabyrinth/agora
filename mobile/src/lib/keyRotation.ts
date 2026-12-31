/* Pure helpers for the agent "Access key" section. The server decides
   eligibility; these only turn its state into words. Mirrors
   web/src/lib/keyRotation.ts so both clients say the same thing. */

import type { PairingRotation, PairingToken } from "@agora/core";

/** A pending rotation with no progress for this long gets restart guidance. */
export const ROTATION_STALL_SECS = 120;

/** "pairing:<id>" → "<id>" (or a legacy "<name>"; see pairingForSource); anything else (bridge, pantheo, …) → null. */
export function pairingIdFromSource(source: string | null | undefined): string | null {
  if (!source?.startsWith("pairing:")) return null;
  return source.slice("pairing:".length) || null;
}

/** The pairing an agent's source names. Agents that registered before
    sources carried the pairing id were recorded as "pairing:<name>"; such a
    source resolves by name only while exactly one pairing has that name
    (the server's unique_legacy_pairing_name rule). */
export function pairingForSource<T extends Pick<PairingToken, "id" | "name">>(
  pairings: readonly T[] | undefined,
  ref: string,
): T | undefined {
  if (!pairings) return undefined;
  const byId = pairings.find((p) => p.id === ref);
  if (byId) return byId;
  const named = pairings.filter((p) => p.name === ref);
  return named.length === 1 ? named[0] : undefined;
}

export function rotationPending(rotation: PairingRotation | null | undefined): boolean {
  return rotation?.state === "sent" || rotation?.state === "saved";
}

export function rotationStalled(rotation: PairingRotation | null | undefined, nowSecs: number): boolean {
  // On hold is a known state with its own guidance, not a stall.
  if (!rotation || !rotationPending(rotation) || rotation.blocked_by) return false;
  const since = rotation.updated_at || rotation.started_at;
  return nowSecs - since > ROTATION_STALL_SECS;
}

/** Auto rotation is offered only for the agent the server named. */
export function canAutoRotate(pairing: PairingToken, agentId: string): boolean {
  return !!pairing.auto_rotate?.ok && pairing.auto_rotate.agent_id === agentId;
}

export function autoRotateReason(pairing: PairingToken, agentId: string): string {
  if (canAutoRotate(pairing, agentId)) return "";
  if (pairing.auto_rotate?.ok) return "This key belongs to a different agent — rotate manually";
  return pairing.auto_rotate?.reason || "Automatic rotation isn't available — rotate manually";
}

export function rotationStatusText(rotation: PairingRotation, agentName: string): string {
  if (rotation.blocked_by && rotation.state !== "failed") {
    return `On hold: another agent (${rotation.blocked_by}) also uses this key, so finishing would cut it off. Both keys work for now — rotate manually and give every bridge the new key, or cancel.`;
  }
  switch (rotation.state) {
    case "sent": return `Sent the new key to ${agentName}, waiting for it to save it…`;
    case "saved": return "Saved by the bridge — waiting for it to reconnect with the new key…";
    case "failed": {
      // The bridge's own error, or the server's reason (e.g. the key became shared).
      const error = rotation.error?.trim().replace(/[.!?]+$/, "");
      return error
        ? `Rotation stopped: ${error}. The current key still works.`
        : "The bridge couldn't save the new key. The current key still works.";
    }
  }
}

export const ROTATION_STALLED_TEXT =
  "If the bridge is stuck, restart it — it will pick up the saved key. Or cancel / rotate manually.";
export const ROTATION_COMMITTED_TEXT = "Key rotated — the old key no longer works";
export const MANUAL_ROTATE_TEXT =
  "Agorbis replaces the key now. The bridge disconnects and stays offline until you paste the new key into AGORA_PAIRING_TOKEN in its .env (or its token file). Every bridge that shares this key needs the new one.";
export const CANCEL_SAVED_TEXT =
  "The bridge already saved the new key and may no longer have the old one. Cancelling could lock it out — rotating manually is safer.";
export const CANCEL_SENT_TEXT =
  "The bridge may already have saved the new key (its reply can be lost on the way). Cancelling could lock it out — rotating manually is safer.";

/** Cancelling a pending rotation can strand a bridge that already saved the
    new key, and "sent" only means Agorbis hasn't heard back — so both ask. */
export function cancelWarningText(rotation: PairingRotation | null | undefined): string | null {
  if (rotation?.state === "saved") return CANCEL_SAVED_TEXT;
  if (rotation?.state === "sent") return CANCEL_SENT_TEXT;
  return null;
}
