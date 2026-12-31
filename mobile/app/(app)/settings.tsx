import { ThemedInput as TextInput } from "../../src/components/ThemedInput";
/* Account, server session, and app settings. Agent administration has one
   dedicated surface, linked here for instance admins. */

import React, { useState } from "react";
import { Alert, Linking, Pressable, ScrollView, Text, View } from "react-native";
import * as Application from "expo-application";
import { Link, Stack } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WEBSITE_URL, keys, useApi } from "@agora/core";
import type { Me } from "@agora/core";

import { ArmedButton } from "../../src/components/ArmedButton";
import { LinkPreferences } from "../../src/components/LinkPreferences";
import { AppearancePicker } from "../../src/components/AppearancePicker";
import { toast, toastErr } from "../../src/components/Toast";
import { compareVersions, lookupStoreVersion } from "../../src/lib/appVersion";
import { openLink } from "../../src/lib/openLink";
import { hasStoreListing, openWriteReviewUrl } from "../../src/lib/storeReview";
import { typography, weight } from "../../src/lib/theme";
import { createThemedStyles, useAppTheme } from "../../src/lib/useTheme";
import { usePrefs } from "../../src/state/prefs";
import { useSession } from "../../src/state/session";
import { Icon } from "../../src/components/Icon";
import { Bot, SlidersHorizontal, ChevronRight, ShieldCheck, Users } from "lucide-react-native";
import { layout, radii, space } from "../../src/lib/theme";

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  const styles = useStyles();
  return (
    <View style={styles.section}>
      <Text accessibilityRole="header" style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

/* Profile self-service: edit how your name appears on new messages.
   Saving PATCHes /api/me and updates the local session state. */
function DisplayNameRow() {
  const { colors } = useAppTheme();
  const styles = useStyles();
  const api = useApi();
  const queryClient = useQueryClient();
  const username = useSession((s) => s.username);
  const displayName = useSession((s) => s.displayName);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const me = await api.patch<Me>("/api/me", { display_name: text.trim() });
      useSession.setState({ displayName: me.display_name || username });
      await queryClient.invalidateQueries({ queryKey: keys.me });
      setEditing(false);
      toast("Display name updated");
    } catch (e) {
      toastErr("Couldn't update your name", e as Error);
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <Text style={styles.name}>{displayName || username}</Text>
          <Text style={styles.meta}>
            How your name appears on new messages.
          </Text>
        </View>
        <Pressable
          style={styles.linkBtn}
          onPress={() => {
            setText(displayName || username);
            setEditing(true);
          }}
        >
          <Text style={styles.linkBtnText}>Edit</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View style={styles.row}>
      <TextInput
        style={[styles.input, { flex: 1 }]}
        value={text}
        onChangeText={setText}
        placeholder={username}
        placeholderTextColor={colors.faint}
        autoFocus
        maxLength={80}
        returnKeyType="done"
        onSubmitEditing={() => void save()}
      />
      <Pressable style={styles.linkBtn} onPress={() => setEditing(false)}>
        <Text style={styles.linkBtnDim}>Cancel</Text>
      </Pressable>
      <Pressable
        style={styles.linkBtn}
        onPress={() => void save()}
        disabled={saving}
      >
        <Text style={[styles.linkBtnText, saving && { opacity: 0.4 }]}>
          {saving ? "Saving…" : "Save"}
        </Text>
      </Pressable>
    </View>
  );
}

export default function SettingsScreen() {
  const { colors } = useAppTheme();
  const styles = useStyles();
  const api = useApi();
  const session = useSession((s) => s.session)!;
  const signOut = useSession((s) => s.signOut);
  const forgetServer = useSession((s) => s.forgetServer);
  const instanceAdmin = useSession((s) => s.instanceAdmin);
  const preferNativeApps = usePrefs((s) => s.preferNativeApps);
  const linkBrowser = usePrefs((s) => s.linkBrowser);
  const setPreferNativeApps = usePrefs((s) => s.setPreferNativeApps);
  const setLinkBrowser = usePrefs((s) => s.setLinkBrowser);
  const me = useQuery({
    queryKey: keys.me,
    queryFn: () => api.get<Me>("/api/me"),
  });
  // Connections & pairing are operator surfaces; members never see them.
  const [deleting, setDeleting] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  const appVersion = Application.nativeApplicationVersion ?? "0.0.0";
  const appBuild = Application.nativeBuildVersion ?? "?";

  // App Store apps can't self-update; the best we can do is compare against
  // the published store version and deep-link to the listing. Pre-publish
  // (no listing yet) reads as "up to date" on purpose.
  const checkForUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const bundleId = Application.applicationId ?? "app.agora.mobile";
      const listing = await lookupStoreVersion(bundleId);
      if (listing && compareVersions(listing.version, appVersion) > 0) {
        Alert.alert(
          "Update available",
          `Version ${listing.version} is available (you have ${appVersion}).`,
          [
            { text: "Later", style: "cancel" },
            ...(listing.url
              ? [
                  {
                    text: "Open App Store",
                    // Preserve the OS-level App Store handoff instead of applying
                    // the user's browser fallback preference to this system link.
                    onPress: () => void Linking.openURL(listing.url),
                  },
                ]
              : []),
          ],
        );
      } else {
        toast("You're on the latest version");
      }
    } catch (e) {
      toastErr("Couldn't check for updates", e as Error);
    } finally {
      setCheckingUpdate(false);
    }
  };

  // App Store guideline 5.1.1(v): account deletion must be reachable in-app.
  // The server wipes everything keyed to this user and revokes all sessions;
  // we then drop the stored credentials, landing back on onboarding.
  const deleteAccount = () => {
    Alert.alert(
      "Delete account?",
      "This permanently deletes your messages, attachments, stars and read " +
        "history from this server, and signs you out on every device. " +
        "This cannot be undone.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            setDeleting(true);
            try {
              await api.delete("/api/me");
              await forgetServer();
            } catch (e) {
              toastErr("Delete failed", e as Error);
            } finally {
              setDeleting(false);
            }
          },
        },
      ],
    );
  };

  return (
    <>
      <Stack.Screen options={{ title: "Settings", headerShown: true }} />
      <ScrollView style={styles.root} contentContainerStyle={styles.content}>
        <View style={styles.profileCard}>
          <View style={styles.profileAvatar}><Text style={styles.profileInitial}>{(me.data?.display_name || me.data?.username || "A").slice(0, 1).toUpperCase()}</Text></View>
          <View style={{ flex: 1, gap: space.xs }}>
            <Text style={styles.profileName}>{me.data?.display_name || me.data?.username || "Your account"}</Text>
            <Text style={styles.meta}>{me.data?.username ? `@${me.data.username}` : "Connected to Agorbis"}</Text>
          </View>
          {instanceAdmin ? <View style={styles.role}><Icon icon={ShieldCheck} size={14} color={colors.a2} /><Text style={styles.roleText}>Admin</Text></View> : null}
        </View>
        {instanceAdmin ? <Link href="/(app)/people" asChild>
          <Pressable style={styles.agentHub} accessibilityRole="button">
            <View style={styles.hubIcon}><Icon icon={Users} size={22} color={colors.accentText} /></View>
            <View style={{ flex: 1 }}><Text style={styles.agentHubTitle}>People & access</Text>
              <Text style={styles.meta}>Manage people, group roles and channel access.</Text></View>
            <Icon icon={ChevronRight} size={18} color={colors.faint} />
          </Pressable>
        </Link> : null}
        {instanceAdmin ? (
          <Link href="/(app)/add-agent" asChild>
            <Pressable style={styles.agentHub} accessibilityRole="button">
              <View style={styles.hubIcon}><Icon icon={Bot} size={22} color={colors.accentText} /></View>
              <View style={{ flex: 1 }}>
                <Text style={styles.agentHubTitle}>Agents & connections</Text>
                <Text style={styles.meta}>
                  Guided setup for coding agents, integrations, and Pantheo.
                </Text>
              </View>
              <Icon icon={ChevronRight} size={18} color={colors.faint} />
            </Pressable>
          </Link>
        ) : null}
        {instanceAdmin ? (
          <Link href="/(app)/instance-ai" asChild>
            <Pressable style={styles.agentHub} accessibilityRole="button">
              <View style={styles.hubIcon}><Icon icon={SlidersHorizontal} size={22} color={colors.accentText} /></View>
              <View style={{ flex: 1 }}>
                <Text style={styles.agentHubTitle}>Instance settings</Text>
                <Text style={styles.meta}>
                  Voice, Ask AI providers, and credentials for this Agorbis.
                </Text>
              </View>
              <Icon icon={ChevronRight} size={18} color={colors.faint} />
            </Pressable>
          </Link>
        ) : null}
        <Section title="Session">
          <DisplayNameRow />
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Text style={styles.name}>{session.baseUrl}</Text>
              <Text style={styles.meta}>
                {me.data
                  ? `signed in as ${me.data.display_name || me.data.username}` +
                    `${me.data.instance_admin ? " (admin)" : ""} · server v${me.data.version}`
                  : me.isError
                    ? "server unreachable"
                    : "…"}
              </Text>
            </View>
            {/* Sign out keeps the server; next launch asks only to sign in. */}
            <ArmedButton label="Sign out" onConfirm={() => void signOut()} />
          </View>
          {/* Switching instances forgets the URL too — full onboarding next time. */}
          <View style={styles.row}>
            <Text style={[styles.meta, { flex: 1 }]}>
              Connect this app to a different Agorbis server.
            </Text>
            <ArmedButton
              label="Switch server"
              onConfirm={() => void forgetServer()}
            />
          </View>
        </Section>

        <Section title="Appearance">
          <AppearancePicker />
        </Section>

        <Section title="Links">
          <LinkPreferences
            preferNativeApps={preferNativeApps}
            browser={linkBrowser}
            onPreferNativeAppsChange={setPreferNativeApps}
            onBrowserChange={setLinkBrowser}
          />
        </Section>

        <Section title="About">
          <View style={styles.row}>
            <View style={{ flex: 1 }}>
              <Text style={styles.name}>
                Agorbis {appVersion} (build {appBuild})
              </Text>
            </View>
            {hasStoreListing() && (
              <Pressable
                style={styles.linkBtn}
                onPress={checkForUpdates}
                disabled={checkingUpdate}
              >
                <Text
                  style={[styles.linkBtnText, checkingUpdate && { opacity: 0.4 }]}
                >
                  {checkingUpdate ? "Checking…" : "Check for updates"}
                </Text>
              </Pressable>
            )}
          </View>
          {/* App Review expects the policy/support pages to be reachable in-app. */}
          <View style={styles.row}>
            <Pressable
              style={styles.linkBtn}
              onPress={() =>
                void openLink(
                  "https://tomjose92.github.io/agora/privacy.html",
                )
              }
            >
              <Text style={styles.linkBtnText}>Privacy policy</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              style={styles.linkBtn}
              onPress={() => void openLink(WEBSITE_URL)}
            >
              <Text style={styles.linkBtnText}>Website</Text>
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              style={styles.linkBtn}
              onPress={() =>
                void openLink("https://tomjose92.github.io/agora/")
              }
            >
              <Text style={styles.linkBtnText}>Support</Text>
            </Pressable>
          </View>
          {/* Direct App Store write-review URL — never requestReview() from a
              tap; Apple's guidelines forbid that and it silently no-ops. */}
          {hasStoreListing() && (
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Text style={styles.name}>Enjoying Agorbis?</Text>
                <Text style={styles.meta}>
                  Ratings help invited teammates find the right app in the store.
                </Text>
              </View>
              <Pressable
                style={styles.linkBtn}
                accessibilityRole="link"
                accessibilityLabel="Rate Agorbis on the App Store"
                onPress={() => void openWriteReviewUrl()}
              >
                <Text style={styles.linkBtnText}>Rate Agorbis</Text>
              </Pressable>
            </View>
          )}
        </Section>
        <Section title="Delete account">
          <View style={styles.dangerCard}>
            <Text style={styles.meta}>Permanently delete your data on this server and sign out everywhere. This cannot be undone.</Text>
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: deleting }}
              style={styles.deleteButton} onPress={deleteAccount} disabled={deleting}>
              <Text style={[styles.deleteText, deleting && { opacity: 0.4 }]}>
                {deleting ? "Deleting…" : "Delete account"}
              </Text>
            </Pressable>
          </View>
        </Section>
      </ScrollView>
    </>
  );
}

const useStyles = createThemedStyles(({ colors, surfaces }) => ({
  root: { flex: 1, backgroundColor: colors.bg },
  content: { paddingHorizontal: layout.gutter, gap: space.md, paddingBottom: layout.contentBottom },
  section: { gap: space.sm, marginTop: space.md },
  sectionTitle: { ...typography.eyebrow, color: colors.faint, textTransform: "uppercase", marginBottom: space.xs },
  profileCard: { ...surfaces.card, padding: space.lg, flexDirection: "row", alignItems: "center", gap: space.md, marginBottom: space.sm },
  profileAvatar: { width: 52, height: 52, borderRadius: radii.lg, backgroundColor: colors.accentSoft, alignItems: "center", justifyContent: "center" },
  profileInitial: { ...typography.display, color: colors.accentText },
  profileName: { ...typography.title, color: colors.text },
  role: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radii.pill, backgroundColor: colors.mintSoft },
  roleText: { ...typography.caption, color: colors.a2 },
  hubIcon: { width: 40, height: 40, alignItems: "center", justifyContent: "center", borderRadius: radii.md, backgroundColor: colors.accentSoft },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    ...surfaces.card,
    padding: space.lg,
  },
  name: { color: colors.text, fontSize: typography.bodySm.fontSize, fontWeight: weight.bold },
  meta: { color: colors.dim, ...typography.caption },
  input: {
    ...surfaces.field,
    backgroundColor: colors.panelStrong,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: 10,
    color: colors.text,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: typography.bodySm.fontSize,
  },
  linkBtn: { minHeight: 44, justifyContent: "center", paddingVertical: 10, alignItems: "center" },
  linkBtnText: { color: colors.a1, fontSize: typography.bodySm.fontSize, fontWeight: weight.bold },
  linkBtnDim: { color: colors.dim, fontSize: typography.bodySm.fontSize, fontWeight: weight.semibold },
  dangerCard: { padding: space.lg, gap: space.lg, borderWidth: 1, borderColor: colors.dangerBorder, borderRadius: radii.lg, backgroundColor: colors.dangerSoft },
  deleteButton: { minHeight: 44, padding: space.md, alignItems: "center", borderRadius: radii.md, backgroundColor: colors.red },
  deleteText: { color: colors.onAccent, fontSize: typography.bodySm.fontSize, fontWeight: weight.bold },
  agentHub: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 72,
    padding: 15,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
  },
  agentHubTitle: {
    color: colors.text,
    fontSize: typography.body.fontSize,
    fontWeight: weight.bold,
    marginBottom: 3,
  },
  agentHubArrow: { color: colors.a1, fontSize: typography.display.fontSize, lineHeight: 30 },
}));
