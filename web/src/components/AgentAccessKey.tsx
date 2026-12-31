/* Admin-only "Access key" section of the agent profile: rotate the pairing
   key the agent dialed in with. Auto pushes a new key to the live bridge;
   manual replaces it now and reveals the new key exactly once. The key is
   never logged and only lives in component state until dismissed. */

import { useEffect, useRef, useState } from "react";
import { usePairingMutations, usePairingTokens, type PairingRotation } from "@agora/core";
import { toast } from "../lib/toast";
import {
  autoRotateReason,
  canAutoRotate,
  cancelWarningText,
  MANUAL_ROTATE_TEXT,
  pairingForSource,
  ROTATION_COMMITTED_TEXT,
  ROTATION_STALLED_TEXT,
  rotationPending,
  rotationStalled,
  rotationStatusText,
} from "../lib/keyRotation";
import { CommandBlock } from "./CommandBlock";

type Confirm = null | "manual" | "cancel";

/** Wall clock in seconds, ticking only while `active` so a stall shows up
    even when polling returns identical data. */
function useNowSecs(active: boolean): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now() / 1000);
    const timer = window.setInterval(() => setNow(Date.now() / 1000), 5000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function warn(prefix: string, error: unknown) {
  toast(`${prefix}: ${(error as Error).message || error}`, { variant: "warn" });
}

export function AgentAccessKey({ agentId, agentName, pairingId }: {
  agentId: string;
  agentName: string;
  pairingId: string;
}) {
  const pairings = usePairingTokens(true);
  const { rotate, cancelRotation } = usePairingMutations();
  const pairing = pairingForSource(pairings.data, pairingId);
  const rotation = pairing?.rotation ?? null;
  const pending = rotationPending(rotation);
  const now = useNowSecs(pending);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [revealed, setRevealed] = useState<string | null>(null);

  // A pending rotation that disappears means the bridge reconnected on the
  // new key — unless this card just cancelled it or rotated manually.
  // Only a changed current key is a commit: a cancel from another tab or
  // admin also clears the rotation, but leaves the old key working.
  const prev = useRef<PairingRotation | null>(null);
  const prevKey = useRef<string | undefined>(undefined);
  const expectClear = useRef(false);
  useEffect(() => {
    if (!pairing) return;
    const was = prev.current;
    const wasKey = prevKey.current;
    prev.current = rotation;
    prevKey.current = pairing.token;
    if (rotationPending(was) && !rotation) {
      if (expectClear.current) expectClear.current = false;
      else if (wasKey !== undefined && wasKey !== pairing.token) toast(ROTATION_COMMITTED_TEXT, { variant: "ok" });
    }
  }, [pairing, rotation]);

  // Leave a confirm step that no longer applies (e.g. the rotation settled).
  useEffect(() => {
    if (confirm === "cancel" && !pending) setConfirm(null);
  }, [confirm, pending]);

  if (!pairing) return null;

  const busy = rotate.isPending || cancelRotation.isPending;
  const autoOk = canAutoRotate(pairing, agentId);
  const reason = autoRotateReason(pairing, agentId);
  const stalled = rotationStalled(rotation, now);

  const startAuto = () => rotate.mutate({ id: pairing.id, mode: "auto" }, {
    onError: e => warn("Couldn't rotate key", e),
  });
  const startManual = () => {
    expectClear.current = pending;
    rotate.mutate({ id: pairing.id, mode: "manual" }, {
      onSuccess: result => {
        setConfirm(null);
        if ("token" in result) setRevealed(result.token);
      },
      onError: e => { expectClear.current = false; warn("Couldn't rotate key", e); },
    });
  };
  const cancel = () => {
    if (!pairing.rotation) return;
    expectClear.current = true;
    cancelRotation.mutate({ id: pairing.id, rotationId: pairing.rotation.id }, {
      onSuccess: () => { setConfirm(null); toast("Rotation cancelled — the current key still works", { variant: "ok" }); },
      onError: e => { expectClear.current = false; warn("Couldn't cancel rotation", e); },
    });
  };

  return (
    <section className="ago-key-section" aria-label="Access key">
      <div className="ago-key-head">
        <strong>Access key</strong>
        <span>{pairing.name}</span>
      </div>

      {revealed ? (
        <div className="ago-key-reveal" role="status">
          <p><strong>New key — copy it now.</strong> It won't be shown again. Paste it into <code>AGORA_PAIRING_TOKEN</code> in the bridge's <code>.env</code> (or its token file); every bridge sharing this key needs it.</p>
          <CommandBlock text={revealed} label="Key" />
          <div className="ago-key-actions">
            <button className="btn sm" onClick={() => setRevealed(null)}>Done</button>
          </div>
        </div>
      ) : confirm === "manual" ? (
        <div className="ago-key-confirm" role="group" aria-label="Confirm manual rotation">
          <p>{MANUAL_ROTATE_TEXT}</p>
          <div className="ago-key-actions">
            <button className="btn sm danger" disabled={busy} onClick={startManual}>Rotate now</button>
            <button className="btn sm" disabled={busy} onClick={() => setConfirm(null)}>Back</button>
          </div>
        </div>
      ) : confirm === "cancel" ? (
        <div className="ago-key-confirm warn" role="group" aria-label="Confirm cancel rotation">
          <p>{cancelWarningText(rotation)}</p>
          <div className="ago-key-actions">
            <button className="btn sm danger" disabled={busy} onClick={cancel}>Cancel anyway</button>
            <button className="btn sm" disabled={busy} onClick={() => setConfirm("manual")}>Rotate manually</button>
            <button className="btn sm" disabled={busy} onClick={() => setConfirm(null)}>Keep waiting</button>
          </div>
        </div>
      ) : (
        <>
          {rotation && (
            <div className={`ago-key-status ${rotation.state}${stalled ? " stalled" : ""}`} role="status">
              {pending && <span className="ago-key-spinner" aria-hidden="true" />}
              <div>
                <p>{rotationStatusText(rotation, agentName)}</p>
                {stalled && <p className="ago-key-stalled">{ROTATION_STALLED_TEXT}</p>}
              </div>
            </div>
          )}
          <div className="ago-key-actions">
            {pending ? (
              <button className="btn sm" disabled={busy} onClick={() => setConfirm("cancel")}>
                Cancel rotation
              </button>
            ) : (
              <button className="btn sm primary" disabled={busy || !autoOk}
                aria-describedby={!autoOk ? `ago-key-reason-${pairing.id}` : undefined}
                onClick={startAuto}>
                {rotation?.state === "failed" ? "Rotate again" : "Rotate key"}
              </button>
            )}
            <button className="btn sm" disabled={busy} onClick={() => setConfirm("manual")}>Rotate manually</button>
          </div>
          {!pending && !autoOk && reason && (
            <p className="ago-key-help" id={`ago-key-reason-${pairing.id}`}>{reason}</p>
          )}
        </>
      )}
    </section>
  );
}
