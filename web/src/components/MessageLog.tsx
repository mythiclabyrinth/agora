/* The channel message log (.ago-log#ago-log): stick-to-bottom scrolling,
   the "New" divider landed on when entering a channel with unreads, the
   jump-to-latest bar, and visible+focused+at-bottom mark-read. */

import { JumpToLatest, useScrollToLatest } from "./JumpToLatest";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  useJumpToLatest, flattenMessages, useGroups, useMarkRead, useMessages, type Message,
} from "@agora/core";
import { Icon } from "../lib/icons";
import { type MentionIndex } from "../lib/mentions";
import { flashMessage, useJump } from "../state/jump";
import { MessageItem } from "./MessageItem";
import { SectionRail } from "./SectionRail";

const dayLabel = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });

const AT_BOTTOM_PX = 48;
const NEAR_TOP_PX = 400;
const MAX_JUMP_PAGES = 10;

export function MessageLog({ channelId, isAdmin, mentions, onOpenThread }: {
  channelId: string;
  isAdmin: boolean;
  mentions?: MentionIndex;
  onOpenThread: (rootId: number) => void;
}) {
  const groups = useGroups().data || [];
  const q = useMessages(channelId, null);
  const markRead = useMarkRead(channelId);
  const messages = useMemo(() => flattenMessages(q.data), [q.data]);
  const jumpTarget = useJump(s => s.target);
  const jumpClear = useJump(s => s.clear);
  const jumpBaseRef = useRef(0);
  useEffect(() => {
    jumpBaseRef.current = q.data?.pages.length || 0;
  }, [jumpTarget?.mid]); // eslint-disable-line react-hooks/exhaustive-deps

  const boxRef = useRef<HTMLDivElement>(null);
  const dividerRef = useRef<HTMLDivElement>(null);
  const { scrollingToEnd, scrollToLatest, scheduleFinish, finish } = useScrollToLatest(boxRef);
  const stickRef = useRef(true);           // was the user at the bottom pre-render?
  const landOnDividerRef = useRef(false);
  const readTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const olderButtonRef = useRef<HTMLButtonElement | null>(null);
  const terminalRef = useRef<HTMLSpanElement>(null);
  const focusTerminalRef = useRef(false);
  const setOlderButtonRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node && olderButtonRef.current === document.activeElement) focusTerminalRef.current = true;
    olderButtonRef.current = node;
  }, []);
  // Track the oldest rendered row while an older page is in flight. Its
  // movement measures only content inserted above it, unlike scrollHeight,
  // which also changes for live messages and late-loading media below it.
  const anchorRef = useRef<{ mid: number; top: number; pages: number } | null>(null);

  const channel = groups.flatMap(g => g.channels || []).find(c => c.id === channelId);
  const unread = channel?.unread || 0;
  const jump = useJumpToLatest(channelId, undefined, undefined, unread);

  /* Divider position is captured once per channel entry (like
     _agoDividerChan): after the last-read id at the moment of entry. */
  const dividerAfterRef = useRef<number | null>(null);
  const dividerChanRef = useRef<string | null>(null);
  if (dividerChanRef.current !== channelId) {
    dividerChanRef.current = channelId;
    scrollingToEnd.current = false;
    dividerAfterRef.current = unread > 0 ? (channel?.last_read_id || 0) : null;
    landOnDividerRef.current = dividerAfterRef.current != null;
    stickRef.current = true;
    anchorRef.current = null;  // never restore one channel's offset into another
  }

  const maybeMarkRead = () => {
    const box = boxRef.current;
    if (!box || document.visibilityState !== "visible" || !document.hasFocus()) return;
    if (box.scrollHeight - box.scrollTop - box.clientHeight >= AT_BOTTOM_PX) return;
    if (!unread && !messages.length) return;
    if (readTimer.current) clearTimeout(readTimer.current);
    readTimer.current = setTimeout(() => {
      if (unread > 0) markRead.mutate(null);
    }, 400);
  };

  /* Page one screen further back. The jump effect below drives its own paging
     and scrolls the target into view, so the two must not run at once. */
  const loadOlder = () => {
    const box = boxRef.current;
    if (!box || anchorRef.current || jumpTarget?.container === "log") return;
    if (!q.hasNextPage || q.isFetchingNextPage) return;
    const mid = messages[0]?.id;
    const anchor = mid == null
      ? null
      : box.querySelector<HTMLElement>(`[data-mid="${mid}"]`);
    if (!anchor) return;
    const pages = q.data?.pages.length || 0;
    anchorRef.current = { mid, top: anchor.offsetTop, pages };
    void q.fetchNextPage().then(
      result => {
        // A growing page count is released by the layout effect after it has
        // restored the reader. Empty/deduped results have no render to do it.
        if ((result.data?.pages.length || 0) <= pages) anchorRef.current = null;
      },
      () => { anchorRef.current = null; },
    );
  };

  const interruptJump = () => { scrollingToEnd.current = false; };
  const onScroll = () => {
    const box = boxRef.current;
    if (!box) return;
    const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
    const near = distance < AT_BOTTOM_PX;
    scheduleFinish();
    jump.onNearBottom(near, distance, box.clientHeight);
    if (near && scrollingToEnd.current) {
      scrollingToEnd.current = false;
      box.scrollTop = box.scrollHeight;
    }
    stickRef.current = near || scrollingToEnd.current;
    if (stickRef.current) maybeMarkRead();
    if (!scrollingToEnd.current && box.scrollTop < NEAR_TOP_PX) loadOlder();
  };

  // Older page absorbed, initial land, then follow new messages while stuck to
  // the bottom. Restore by the old first row's movement so unrelated growth
  // elsewhere in the log cannot shift the reader.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const anchor = anchorRef.current;
    if (anchor && (q.data?.pages.length || 0) > anchor.pages) {
      anchorRef.current = null;
      const row = box.querySelector<HTMLElement>(`[data-mid="${anchor.mid}"]`);
      if (row) box.scrollTop += row.offsetTop - anchor.top;
      if (scrollingToEnd.current) scrollToLatest(AT_BOTTOM_PX);
      else if (stickRef.current) box.scrollTop = box.scrollHeight;
    } else if (landOnDividerRef.current && dividerRef.current) {
      landOnDividerRef.current = false;
      stickRef.current = false;
      box.scrollTop = Math.max(0, dividerRef.current.offsetTop - 8);
    } else if (stickRef.current) {
      box.scrollTop = box.scrollHeight;
    }
    if (!stickRef.current) {
      const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
      jump.onNearBottom(distance < AT_BOTTOM_PX, distance, box.clientHeight);
    }
  }, [messages.length, channelId, q.data?.pages.length]);

  useLayoutEffect(() => {
    if (focusTerminalRef.current && terminalRef.current) {
      focusTerminalRef.current = false;
      terminalRef.current.focus();
    }
  });

  useEffect(() => { maybeMarkRead(); });

  /* Jump-to-message (search/stars): flash it when rendered; page older
     history in until it appears (newest-first pages, so "next" = older). */
  useEffect(() => {
    if (!jumpTarget || jumpTarget.container !== "log" || !boxRef.current) return;
    scrollingToEnd.current = false;
    if (flashMessage(boxRef.current, jumpTarget.mid)) {
      stickRef.current = false;
      jumpClear();
    } else if (messages.length && messages[0].id <= jumpTarget.mid) {
      // IDs are globally monotonic. Once the oldest loaded row is below the
      // target, another older page cannot contain an absent target.
      jumpClear();
    } else if ((q.data?.pages.length || 0) - jumpBaseRef.current >= MAX_JUMP_PAGES) {
      jumpClear();
    } else if (q.hasNextPage && !q.isFetchingNextPage) {
      void q.fetchNextPage();
    } else if (!q.hasNextPage) {
      jumpClear(); // scrolled the whole history without finding it
    }
  }, [jumpTarget, messages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onVis = () => { if (document.visibilityState === "visible") maybeMarkRead(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onVis);
    };
  });

  const jumpToLatest = () => {
    const box = boxRef.current;
    if (!box) return;
    if (jumpTarget?.container === "log") jumpClear();
    landOnDividerRef.current = false;
    stickRef.current = true;
    scrollToLatest(AT_BOTTOM_PX);
    maybeMarkRead();
  };

  let dividerPlaced = false;
  const rows: React.ReactNode[] = [];
  let previous: Message | undefined;
  for (const m of messages as Message[]) {
    const day = new Date(m.ts * 1000).toDateString();
    const newDay = !previous || day !== new Date(previous.ts * 1000).toDateString();
    const newUnread = !dividerPlaced && dividerAfterRef.current != null && m.id > dividerAfterRef.current;
    const grouped = !newDay && !newUnread && previous?.author_id === m.author_id
      && previous?.author_type === m.author_type && m.ts - previous.ts < 300;
    if (newDay) rows.push(<div className="ago-day-divider" key={`day-${m.id}`}>
      <span>{dayLabel.format(m.ts * 1000)}</span>
    </div>);
    if (!dividerPlaced && dividerAfterRef.current != null && m.id > dividerAfterRef.current) {
      rows.push(
        <div key="divider" className="ago-new-divider" id="ago-new-divider" ref={dividerRef}>
          <span>New</span>
        </div>,
      );
      dividerPlaced = true;
    }
    rows.push(
      <MessageItem key={m.id} message={m} inThread={false} isAdmin={isAdmin}
        mentions={mentions} onOpenThread={onOpenThread} grouped={grouped} />,
    );
    previous = m;
  }

  return (
    <>
      {unread > 0 && (
        <div className="ago-unread-bar" id="ago-unread-bar">
          <span className="ago-unread-n">{unread} new message{unread === 1 ? "" : "s"}</span>
          <button className="lnk" onClick={jumpToLatest}>Jump to latest <Icon name="arrow-down" /></button>
          <button className="lnk dim" onClick={() => markRead.mutate(null)}>Mark as read</button>
        </div>
      )}
      <div className="ago-log-wrap" onWheelCapture={interruptJump} onPointerDownCapture={interruptJump} onKeyDownCapture={interruptJump}>
        <div className="ago-log" id="ago-log" tabIndex={-1} ref={boxRef} onScroll={onScroll} onScrollEnd={finish}>
          {/* Mounted whenever older history exists, not just mid-fetch: toggling
              it per fetch changes the content height right as the reader scrolls
              up, which reads as a jump. The button is the keyboard-reachable
              path to what scrolling does on its own. */}
          <div className="ago-log-older" id="ago-log-older" aria-live="polite">
            {q.hasNextPage ? (
              <button ref={setOlderButtonRef} className="lnk" onClick={loadOlder} aria-busy={q.isFetchingNextPage}>
                {q.isFetchingNextPage ? "Loading earlier messages…" : "Load earlier messages"}
              </button>
            ) : q.isSuccess ? (
              <span ref={terminalRef} tabIndex={-1}>Beginning of conversation</span>
            ) : null}
          </div>
          {rows.length ? rows : (
            <div className="empty">
              <div className="glyph"><Icon name="message-circle" /></div>
              <div>No messages yet</div>
              <div className="hint">Say something — member agents will answer here. Use the Members button to invite an agent.</div>
            </div>
          )}
        </div>
        {jump.visible && <JumpToLatest logRef={boxRef} label="Jump to newest message" count={jump.count} onClick={jumpToLatest} />}
        <SectionRail boxRef={boxRef} messages={messages as Message[]} />
      </div>
    </>
  );
}
