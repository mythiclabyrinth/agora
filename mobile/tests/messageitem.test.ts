/* The gesture regression these guard: on the iOS new architecture a parent
   Pressable steals the pan from a nested horizontal ScrollView
   (facebook/react-native#56879), so a bubble-wrapping Pressable made wide
   markdown tables unscrollable. MessageItem must keep the table's ScrollView
   free of Pressable ancestors while long-press-to-star stays reachable via
   the text blocks and the backdrop. */

// Ships untranspiled ESM; the icons are irrelevant to what these tests assert.
jest.mock(
  "lucide-react-native",
  () => new Proxy({}, { get: () => () => null }),
);

import React from "react";
import { themes, tint, type AppTheme } from "../src/lib/theme";
import { AppThemeContext } from "../src/lib/useTheme";
import TestRenderer, { act } from "react-test-renderer";
import { ScrollView, StyleSheet, Text } from "react-native";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MessageItem, threadBubbleMinWidth } from "../src/components/MessageItem";
import { useSession } from "../src/state/session";
import { ApiClient, ApiProvider, fmtTs } from "@agora/core";
import type { Message } from "@agora/core";
import type { Session } from "@agora/core";

const session: Session = { baseUrl: "http://test", token: "t" };

const TABLE =
  "intro text\n\n| Date | Item | Amount |\n|---|---|---|\n| 25 Jun | TST*ULA, San Francisco | USD 198.22 |";

function message(text: string): Message {
  return {
    id: 1,
    channel_id: "c1",
    thread_id: null,
    author_type: "user",
    author_id: "alice",
    author_name: "Alice",
    text,
    ts: 1_700_000_000,
    attachments: [],
  };
}

const initialSessionState = useSession.getState();

beforeEach(() => {
  act(() => useSession.setState({ status: "signedIn", session }));
});

afterEach(() => {
  act(() => useSession.setState(initialSessionState, true));
});

function render(
  m: Message,
  onLongPress?: (msg: Message) => void,
  onOpenThread?: (msg: Message) => void,
  theme: AppTheme = themes.dark,
) {
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(
      React.createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        // useSelectOption/useUpdateFormState (rendered by every MessageItem)
        // read the client from @agora/core's ApiProvider.
        React.createElement(
          ApiProvider,
          { client: new ApiClient(session) },
          React.createElement(AppThemeContext.Provider, { value: theme }, React.createElement(MessageItem, {
            session,
            message: m,
            onLongPress,
            onOpenThread,
          })),
        ),
      ),
    );
  });
  return tree;
}

/* A Pressable renders as a host View wired with responder handlers; that's
   what steals the pan from the nested ScrollView, so that's what we assert
   against (the Pressable component itself is a memo/forwardRef wrapper that
   react-test-renderer doesn't expose as an instance). */
function claimsResponder(node: TestRenderer.ReactTestInstance): boolean {
  return typeof node.props?.onStartShouldSetResponder === "function";
}

function isBackdrop(node: TestRenderer.ReactTestInstance): boolean {
  return node.props?.style === StyleSheet.absoluteFill && claimsResponder(node);
}

test("the table's ScrollView has no pressable ancestor", () => {
  const tree = render(message(TABLE), () => {});
  const scroll = tree.root.findAllByType(ScrollView)[0];
  for (let node = scroll.parent; node; node = node.parent) {
    expect(claimsResponder(node)).toBe(false);
  }
});

test("long-press still reaches the handler from the text, and the backdrop exists", () => {
  const onLongPress = jest.fn();
  const m = message(TABLE);
  const tree = render(m, onLongPress);

  // Paragraph text carries the long-press directly…
  const texts = tree.root.findAll(
    (n: TestRenderer.ReactTestInstance) =>
      String(n.type) === "Text" && typeof n.props.onLongPress === "function",
  );
  expect(texts.length).toBeGreaterThan(0);
  texts[0].props.onLongPress();
  expect(onLongPress).toHaveBeenCalledWith(m);

  // …and the bubble keeps a backdrop Pressable for padding/gap presses.
  expect(tree.root.findAll(isBackdrop).length).toBeGreaterThan(0);
});

test("without an onLongPress handler no backdrop Pressable is rendered", () => {
  const tree = render(message(TABLE));
  expect(tree.root.findAll(isBackdrop)).toHaveLength(0);
});

test("tap opens the thread while long-press opens only message options", () => {
  const onOpenThread = jest.fn();
  const onLongPress = jest.fn();
  const m = message("Tap or hold me");
  const tree = render(m, onLongPress, onOpenThread);
  const paragraph = tree.root.find((node) =>
    node.type === Text && node.props.selectable && typeof node.props.onPress === "function"
  );

  act(() => paragraph.props.onPress());
  expect(onOpenThread).toHaveBeenCalledWith(m);
  onOpenThread.mockClear();

  act(() => paragraph.props.onLongPress());
  act(() => paragraph.props.onPress());
  expect(onLongPress).toHaveBeenCalledWith(m);
  expect(onOpenThread).not.toHaveBeenCalled();
});

test("a long hold never opens the thread when released", () => {
  jest.useFakeTimers();
  const onOpenThread = jest.fn();
  const onLongPress = jest.fn();
  const m = message("Hold me for options");
  const tree = render(m, onLongPress, onOpenThread);
  const paragraph = tree.root.find((node) =>
    node.type === Text && node.props.selectable && typeof node.props.onPress === "function"
  );

  act(() => paragraph.props.onPressIn());
  act(() => paragraph.props.onLongPress());
  act(() => { jest.advanceTimersByTime(1_600); });
  act(() => paragraph.props.onPress());

  expect(onLongPress).toHaveBeenCalledWith(m);
  expect(onOpenThread).not.toHaveBeenCalled();
  jest.useRealTimers();
});

test("tapping a nested link does not open the thread", () => {
  const onOpenThread = jest.fn();
  const tree = render(message("Visit [Agorbis](https://example.com)"), undefined, onOpenThread);
  const link = tree.root.find((node) => node.type === Text && node.props.style?.textDecorationLine === "underline");
  const stopPropagation = jest.fn();
  act(() => link.props.onPress({ stopPropagation }));
  expect(stopPropagation).toHaveBeenCalled();
  expect(onOpenThread).not.toHaveBeenCalled();
});

test("tapping a reaction does not open the thread", () => {
  const onOpenThread = jest.fn();
  const reacted = message("React independently");
  reacted.reactions = [{ emoji: "👍", users: ["bob"] }];
  const tree = render(reacted, undefined, onOpenThread);
  const reaction = tree.root.find((node) =>
    node.props.accessibilityLabel === "bob reacted with 👍"
  );
  act(() => reaction.props.onPress());
  expect(onOpenThread).not.toHaveBeenCalled();
});

test.each(["Named thread", null])("shows the compact reply time with thread name %s", (alias) => {
  const previousYear = new Date().getFullYear() - 1;
  const m = { ...message("/new ~/project"), alias, reply_count: 2,
    last_reply_ts: new Date(previousYear, 8, 28, 14, 15).getTime() / 1000 };
  const tree = render(m, undefined, () => {});
  const labels = tree.root.findAllByType(Text).map(node => node.props.children).flat().join(" ");
  expect(labels).toContain("Last reply at");
  expect(labels).toContain(String(previousYear));
  expect(labels.includes("Named thread")).toBe(!!alias);
  const replyTime = tree.root.find(node => node.type === Text
    && typeof node.props.accessibilityLabel === "string"
    && node.props.accessibilityLabel.startsWith("Last reply at"));
  expect(replyTime.props.numberOfLines).toBe(2);
  expect(replyTime.props.maxFontSizeMultiplier).toBe(1.2);
  expect(replyTime.props.accessibilityLabel).toContain(String(previousYear));
});

test("named threads get a wider bubble floor than unnamed ones, clamped to the screen", () => {
  const unnamed = threadBubbleMinWidth(393, 1, { named: false, mine: true });
  const named = threadBubbleMinWidth(393, 1, { named: true, mine: true });
  expect(named).toBeGreaterThan(unnamed);
  // A 320pt phone cannot fit the named floor beside an avatar; it clamps
  // to the bubble's 86% maxWidth instead of overflowing.
  expect(threadBubbleMinWidth(320, 1, { named: true, mine: false })).toBe(Math.round(296 * 0.86 - 38));
});

test("only bubbles with a thread footer get a minimum width", () => {
  const minWidths = (m: Message) => render(m, undefined, () => {}).root
    .findAll(node => String(node.type) === "View" && Array.isArray(node.props.style))
    .map(node => StyleSheet.flatten(node.props.style).minWidth)
    .filter((w): w is number => typeof w === "number" && w > 0);
  expect(minWidths(message("no replies"))).toHaveLength(0);
  const plain = minWidths({ ...message("/new"), reply_count: 3, last_reply_ts: 1_700_000_100 });
  const named = minWidths({ ...message("/new"), alias: "Agorbis voice mode", reply_count: 3, last_reply_ts: 1_700_000_100 });
  expect(plain).toHaveLength(1);
  expect(named).toHaveLength(1);
  expect(named[0]).toBeGreaterThan(plain[0]);
});

test("hides reply time when an older server omits it", () => {
  const m = { ...message("/new ~/project"), alias: "Named thread", reply_count: 2 };
  const tree = render(m, undefined, () => {});
  expect(tree.root.findAll(node => node.type === Text
    && typeof node.props.accessibilityLabel === "string"
    && node.props.accessibilityLabel.startsWith("Last reply at"))).toHaveLength(0);
});

test.each([
  ["current-user", "alice"],
  ["other-user", "bob"],
])("renders artifacts in the %s message branch", (_label, username) => {
  act(() => useSession.setState({ username }));
  const m = message("An artifact follows");
  m.meta = {
    artifacts: [
      {
        id: "future",
        type: "timeline",
        version: 99,
        title: "Future artifact",
        data: {},
      },
    ],
  };
  const tree = render(m);
  const text = tree.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .flat()
    .join(" ");
  expect(text).toContain("Future artifact");
  expect(text).toContain("cannot display");
});

test("renders a supported map artifact from message metadata", () => {
  const m = message("A map follows");
  m.meta = {
    artifacts: [
      {
        id: "map",
        type: "map",
        version: 1,
        title: "Test itinerary",
        data: {
          initial_view: { mode: "fit" },
          regions: [
            {
              id: "r",
              label: "Region",
              center: { lat: 1, lng: 2 },
              day_ids: [],
            },
          ],
          days: [],
          places: [],
          routes: [],
        },
      },
    ],
  };
  const tree = render(m);
  const text = tree.root
    .findAllByType(Text)
    .map((node) => node.props.children)
    .flat()
    .join(" ");
  expect(text).toContain("Test itinerary");
  expect(
    tree.root.findAll((node) => node.props.testID === "coordinate-map").length,
  ).toBeGreaterThan(0);
});

test("shows an edited marker when edited_at is present", () => {
  const edited = message("Updated text");
  edited.meta = { edited_at: 1_700_000_100 };
  const tree = render(edited);
  expect(tree.root.findAllByType(Text).some((node) =>
    Array.isArray(node.props.children) && node.props.children.includes("edited · "),
  )).toBe(true);
});

test("a scheduled post an agent wrote names the writer, also for screen readers", () => {
  const scheduled = message("@codex daily check");
  scheduled.meta = { scheduled: true, schedule_id: "s-1", written_by_agent: "claude", written_by_agent_name: "Claude" };
  const tree = render(scheduled);
  const stamp = tree.root.findAllByType(Text).find((node) =>
    Array.isArray(node.props.children) && node.props.children.includes("scheduled · written by Claude · "));
  expect(stamp).toBeTruthy();
  expect(stamp!.props.accessibilityLabel).toContain("Claude wrote the message");
});

test("a scheduled post no agent wrote keeps the plain marker", () => {
  const scheduled = message("Weekly standup");
  scheduled.meta = { scheduled: true, schedule_id: "s-2" };
  const tree = render(scheduled);
  expect(tree.root.findAllByType(Text).some((node) =>
    Array.isArray(node.props.children) && node.props.children.includes("scheduled · "),
  )).toBe(true);
});

test("your own message keeps its reactions and time on one row", () => {
  act(() => useSession.setState({ username: "alice" }));
  const reacted = message("so if the token being used is an admin token…");
  reacted.reactions = [{ emoji: "👍", users: ["bob"] }];
  const tree = render(reacted);
  const row = tree.root.find(node => node.props.testID === "message-react-foot");
  expect(StyleSheet.flatten(row.props.style)).toMatchObject({ flexDirection: "row", alignItems: "flex-end", flexWrap: "wrap" });
  // Both the chip and the time sit inside that row: chips left, time pushed right.
  expect(row.find(node => node.props.accessibilityLabel === "bob reacted with 👍")).toBeTruthy();
  const stamp = fmtTs(reacted.ts);
  const hasStamp = (node: TestRenderer.ReactTestInstance) => node.type === Text && [node.props.children].flat().join("").includes(stamp);
  const time = row.findAll(hasStamp);
  expect(time.length).toBeGreaterThan(0);
  // No reactions: the same row holds just the time.
  const plain = render(message("no reactions"));
  const plainRow = plain.root.find(node => node.props.testID === "message-react-foot");
  expect(plainRow.findAll(node => typeof node.props.accessibilityLabel === "string"
    && node.props.accessibilityLabel.includes("reacted with"))).toHaveLength(0);
  expect(plainRow.findAll(hasStamp).length).toBeGreaterThan(0);
});

it.each(["dark", "light"] as const)("uses the %s amber palette only for my scheduled message", theme => {
  act(() => useSession.setState({ username: "alice" }));
  const palette = themes[theme];
  for (const [author, scheduled, ownScheduled] of [
    ["alice", true, true], ["alice", false, false], ["bob", true, false],
  ] as const) {
    const row = render({ ...message("Daily update"), author_id: author, meta: { scheduled } }, undefined, undefined, palette);
    const styles = row.root.findAll(n => typeof n.type === "string").map(n => StyleSheet.flatten(n.props.style));
    expect(styles.some(s => s?.backgroundColor === tint(palette.colors.amber, 0.12) && s.borderColor === tint(palette.colors.amber, 0.4))).toBe(ownScheduled);
    expect(styles.some(s => s?.color === palette.colors.amber)).toBe(ownScheduled);
    act(() => row.unmount());
  }
});
