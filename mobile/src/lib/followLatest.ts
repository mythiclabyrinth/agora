/* Keeping the newest message pinned while the viewer follows a live
   conversation. This is the only thing that scrolls a conversation to its
   end on new content: FlashList's own autoscroll-to-bottom is left off (see
   useConversationList).

   An append doesn't move the scroll offset, so on Android a row that then
   measures taller than its estimate (wrapped text, a chart, an image) leaves
   the viewer short of the bottom for a moment and `atBottom` reads false.
   `atBottom` can't tell that transient shift from the reader scrolling away,
   so "following" is tracked separately: it starts when the viewer is at the
   bottom, survives content growing under them, and ends when they (or a
   programmatic scroll) move the offset away from the end. */

import { useCallback, useEffect, useRef } from "react";

import { BOTTOM_SLOP, type ScrollMetrics } from "./readAck";

export function shouldPinToEnd({
  following,
  interacting,
  busy,
}: {
  following: boolean;
  /** A finger (or the fling it started) is moving the list. */
  interacting: boolean;
  /** A message landing or section jump owns the scroll position. */
  busy: boolean;
}): boolean {
  return following && !interacting && !busy;
}

/** Whether the offset moved up from where the viewer last sat at the end by
    more than the bottom slop, beyond what a shrinking scroll range (content
    getting shorter, or the viewport taller) would clamp it by. Appends only
    grow the content, so they never count as moving away. */
export function movedAwayFromEnd(from: ScrollMetrics, to: ScrollMetrics): boolean {
  const range = (m: ScrollMetrics) => m.contentSize.height - m.layoutMeasurement.height;
  const rise = from.contentOffset.y - to.contentOffset.y;
  const clamped = Math.max(0, range(from) - range(to));
  return rise - clamped > BOTTOM_SLOP;
}

/** `atBottom` is the screen's ref, kept current by trackBottom before every
    `onScroll` call here; it doubles as the "near the end" verdict. */
export function useFollowLatest(
  list: { current: { scrollToEnd: (options: { animated: boolean }) => void } | null },
  atBottom: { current: boolean },
  isBusy: () => boolean,
) {
  const following = useRef(false);
  // A finger on the list, and the fling it started: tracked apart because a
  // programmatic scroll interrupting a fling (a landing, a rail tap, the jump
  // pill) can swallow its momentum-end event, which would leave pinning off
  // until the next drag. A finger still down is never overridden.
  const dragging = useRef(false);
  const flinging = useRef(false);
  // Compare consecutive positions during an explicit jump, including one
  // started at the very top of history.
  const lastScroll = useRef<ScrollMetrics | null>(null);
  const jumpingToLatest = useRef(false);
  const atEnd = useRef<ScrollMetrics | null>(null);
  const frame = useRef<number | null>(null);
  const busy = useRef(isBusy);
  busy.current = isBusy;
  useEffect(() => () => {
    if (frame.current != null) cancelAnimationFrame(frame.current);
  }, []);

  const onScroll = useCallback((e: ScrollMetrics) => {
    const baseline = jumpingToLatest.current ? lastScroll.current : atEnd.current;
    lastScroll.current = e;
    if (atBottom.current) {
      jumpingToLatest.current = false;
      following.current = true;
      atEnd.current = {
        contentOffset: { y: e.contentOffset.y },
        layoutMeasurement: { height: e.layoutMeasurement.height },
        contentSize: { height: e.contentSize.height },
      };
      return;
    }
    // A drag or a jump moving away ends following. So does any upward move
    // nothing in the layout explains, with or without a gesture: iOS's
    // status-bar tap scrolls to the top without drag or momentum events.
    if (
      dragging.current || flinging.current || busy.current() ||
      (baseline != null && movedAwayFromEnd(baseline, e))
    ) {
      following.current = false;
      jumpingToLatest.current = false;
    }
  }, [atBottom]);
  const onScrollBeginDrag = useCallback(() => {
    // Catching a fling ends it, whether or not its momentum end arrives.
    flinging.current = false;
    dragging.current = true;
  }, []);
  const onScrollEndDrag = useCallback(() => {
    dragging.current = false;
    following.current = atBottom.current;
  }, [atBottom]);
  const onMomentumScrollBegin = useCallback(() => {
    flinging.current = true;
  }, []);
  const onMomentumScrollEnd = useCallback(() => {
    flinging.current = false;
    following.current = atBottom.current;
  }, [atBottom]);
  /** A programmatic scroll starts or settles: any fling it interrupted is over. */
  const onProgrammaticScroll = useCallback(() => {
    flinging.current = false;
  }, []);
  /** A jump to a message moves the viewer off the latest: stop following
      until the settle re-read (or a scroll) finds them at the bottom again,
      so a list that can't be measured then never yanks them back down. */
  const onJumpAway = useCallback(() => {
    flinging.current = false;
    following.current = false;
    jumpingToLatest.current = false;
  }, []);
  const onContentSizeChange = useCallback(() => {
    // A landing that settles on the newest message marks the viewer at the
    // bottom without any scroll event: that starts following too.
    if (atBottom.current) following.current = true;
    if (!shouldPinToEnd({
      following: following.current,
      interacting: dragging.current || flinging.current,
      busy: busy.current(),
    })) return;
    if (frame.current != null) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      // A landing, rail jump or drag can start in the same frame; it owns the
      // scroll from then on.
      if (!shouldPinToEnd({
        following: following.current,
        interacting: dragging.current || flinging.current,
        busy: busy.current(),
      })) return;
      list.current?.scrollToEnd({ animated: false });
    });
  }, [list, atBottom]);

  return {
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollBegin,
    onMomentumScrollEnd,
    onProgrammaticScroll,
    isJumpingToLatest: () => jumpingToLatest.current,
    onTouchStart: () => {
      if (jumpingToLatest.current) onJumpAway();
    },
    onJumpToLatest: () => {
      jumpingToLatest.current = true;
      following.current = true;
    },
    onJumpAway,
    onContentSizeChange,
  };
}
