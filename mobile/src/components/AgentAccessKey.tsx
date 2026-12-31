/* Admin-only "Access key" block on the Agents screen: rotate the pairing key
   an agent dialed in with. Auto pushes a new key to the live bridge; manual
   replaces it now and shows the new key exactly once. Same states and copy
   as the web profile card. The key is never logged and lives only in
   component state until dismissed. */

import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { usePairingMutations, usePairingTokens, type PairingRotation } from "@agora/core";
import { ArmedButton } from "./ArmedButton";
import { Credential } from "./AgentConnections";
import { toast, toastErr } from "./Toast";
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
import { control, radii, space, typography, weight } from "../lib/theme";
import { createThemedStyles, useAppTheme } from "../lib/useTheme";

function useNowSecs(active: boolean): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now() / 1000);
    const timer = setInterval(() => setNow(Date.now() / 1000), 5000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export function AgentAccessKey({ agentId, agentName, pairingId }: {
  agentId: string;
  agentName: string;
  pairingId: string;
}) {
  const { colors } = useAppTheme();
  const styles = useStyles();
  const pairings = usePairingTokens(true);
  const { rotate, cancelRotation } = usePairingMutations();
  const pairing = pairingForSource(pairings.data, pairingId);
  const rotation = pairing?.rotation ?? null;
  const pending = rotationPending(rotation);
  const now = useNowSecs(pending);
  const [revealed, setRevealed] = useState<string | null>(null);

  // A pending rotation that disappears means the bridge reconnected on the
  // new key — unless this block just cancelled it or rotated manually.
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
      else if (wasKey !== undefined && wasKey !== pairing.token) toast(ROTATION_COMMITTED_TEXT);
    }
  }, [pairing, rotation]);

  if (!pairing) return null;

  const busy = rotate.isPending || cancelRotation.isPending;
  const autoOk = canAutoRotate(pairing, agentId);
  const reason = autoRotateReason(pairing, agentId);
  const stalled = rotationStalled(rotation, now);

  const startAuto = () => rotate.mutate({ id: pairing.id, mode: "auto" }, {
    onError: (e) => toastErr("Couldn't rotate key", e),
  });
  const startManual = () => {
    expectClear.current = pending;
    rotate.mutate({ id: pairing.id, mode: "manual" }, {
      onSuccess: (result) => { if ("token" in result) setRevealed(result.token); },
      onError: (e) => { expectClear.current = false; toastErr("Couldn't rotate key", e); },
    });
  };
  const cancel = () => {
    if (!pairing.rotation) return;
    expectClear.current = true;
    cancelRotation.mutate({ id: pairing.id, rotationId: pairing.rotation.id }, {
      onSuccess: () => toast("Rotation cancelled — the current key still works"),
      onError: (e) => { expectClear.current = false; toastErr("Couldn't cancel rotation", e); },
    });
  };

  return (
    <View style={styles.section} accessibilityLabel="Access key">
      <View style={styles.head}>
        <Text style={styles.label}>ACCESS KEY</Text>
        <Text style={styles.meta} numberOfLines={1}>{pairing.name}</Text>
      </View>

      {revealed ? (
        <View style={styles.block}>
          <Text style={styles.body}>
            <Text style={styles.strong}>New key — copy it now.</Text> It won't be shown again. Paste it into
            AGORA_PAIRING_TOKEN in the bridge's .env (or its token file); every bridge sharing this key needs it.
          </Text>
          <Credential label="Access key" value={revealed} />
          <Pressable accessibilityRole="button" accessibilityLabel="Done with new key"
            onPress={() => setRevealed(null)} style={({ pressed }) => [styles.secondary, pressed && styles.pressed]}>
            <Text style={styles.secondaryText}>Done</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.block}>
          {rotation ? (
            <View accessibilityRole="text" style={[styles.status,
              rotation.state === "failed" && styles.statusFailed, stalled && styles.statusStalled]}>
              {pending ? <ActivityIndicator size="small" color={colors.a1} /> : null}
              <View style={styles.statusBody}>
                <Text style={styles.body}>{rotationStatusText(rotation, agentName)}</Text>
                {stalled ? <Text style={styles.stalled}>{ROTATION_STALLED_TEXT}</Text> : null}
              </View>
            </View>
          ) : null}
          <View style={styles.actions}>
            {pending ? (
              // Even "sent" may mean the bridge already holds the new key.
              <ArmedButton label="Cancel rotation" armedLabel="Cancel anyway?" onConfirm={cancel} disabled={busy} />
            ) : (
              <Pressable accessibilityRole="button" accessibilityLabel={rotation?.state === "failed" ? "Rotate again" : "Rotate key"}
                accessibilityState={{ disabled: busy || !autoOk }} accessibilityHint={!autoOk ? reason : undefined}
                disabled={busy || !autoOk} onPress={startAuto}
                style={({ pressed }) => [styles.primary, pressed && styles.pressed, (busy || !autoOk) && styles.disabled]}>
                <Text style={styles.primaryText}>{rotation?.state === "failed" ? "Rotate again" : "Rotate key"}</Text>
              </Pressable>
            )}
            <ArmedButton label="Rotate manually" armedLabel="Replace key now?" onConfirm={startManual} disabled={busy} />
          </View>
          {pending ? <Text style={styles.warning}>{cancelWarningText(rotation)}</Text> : null}
          {!pending && !autoOk && reason ? <Text style={styles.meta}>{reason}</Text> : null}
          <Text style={styles.meta}>Rotate manually: {MANUAL_ROTATE_TEXT}</Text>
        </View>
      )}
    </View>
  );
}

const useStyles = createThemedStyles(({ colors }) => ({
  section: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: space.md, marginTop: space.md, gap: space.sm },
  head: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: space.sm },
  label: { ...typography.eyebrow, color: colors.faint },
  meta: { ...typography.caption, color: colors.dim, flexShrink: 1 },
  body: { ...typography.meta, color: colors.text },
  strong: { fontWeight: weight.bold },
  block: { gap: space.sm },
  status: { flexDirection: "row", gap: space.sm, alignItems: "flex-start", padding: space.md, borderRadius: radii.md,
    borderWidth: 1, borderColor: colors.accentBorder, backgroundColor: colors.accentWash },
  statusFailed: { borderColor: colors.dangerBorder, backgroundColor: colors.dangerSoft },
  statusStalled: { borderColor: colors.warningBorder, backgroundColor: colors.warningSoft },
  statusBody: { flex: 1, gap: space.xs },
  stalled: { ...typography.caption, color: colors.amber, fontWeight: weight.semibold },
  warning: { ...typography.caption, color: colors.amber },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm, alignItems: "center" },
  primary: { minHeight: control.minTouchSize, borderRadius: radii.sm, backgroundColor: colors.accent,
    alignItems: "center", justifyContent: "center", paddingHorizontal: space.lg },
  primaryText: { color: colors.onAccent, fontSize: 13, fontWeight: weight.bold },
  secondary: { minHeight: control.minTouchSize, borderRadius: radii.sm, alignItems: "center", justifyContent: "center",
    paddingHorizontal: space.md, alignSelf: "flex-start" },
  secondaryText: { color: colors.dim, fontSize: 13, fontWeight: weight.bold },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.65 },
}));
