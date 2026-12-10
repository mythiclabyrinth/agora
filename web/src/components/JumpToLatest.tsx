import { useEffect, useRef, type RefObject } from "react";
import { Icon } from "../lib/icons";

/** A smooth scroll targets the old height. Finish against the actual height
 * after images or previews have resized the log during the animation. */
export function useScrollToLatest(logRef: RefObject<HTMLDivElement | null>) {
  const scrollingToEnd = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  function scrollToLatest(threshold: number) {
    const log = logRef.current;
    if (!log) return;
    clearTimeout(timer.current);
    scrollingToEnd.current = log.scrollHeight - log.scrollTop - log.clientHeight >= threshold;
    log.scrollTo({
      top: log.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    if (scrollingToEnd.current) scheduleFinish();
  }

  function scheduleFinish() {
    clearTimeout(timer.current);
    if (!scrollingToEnd.current) return;
    // Browsers without scrollend also settle after a quiet scroll interval.
    timer.current = setTimeout(finish, 150);
  }

  function finish() {
    const log = logRef.current;
    if (scrollingToEnd.current && log) log.scrollTop = log.scrollHeight;
    scrollingToEnd.current = false;
  }

  return { scrollingToEnd, scrollToLatest, scheduleFinish, finish };
}

export function JumpToLatest({ label, count, onClick, logRef }: { logRef: React.RefObject<HTMLDivElement | null>; label: string; count: number; onClick: () => void }) {
  const description = count > 0 ? `${label}, ${count} new` : label;
  return <button type="button" className="ago-jump-latest" title={description}
    aria-label={description} onClick={event => {
      if (event.detail === 0) logRef.current?.focus({ preventScroll: true });
      onClick();
    }}>
    <Icon name="arrow-down" />
    {count > 0 && <span>{count}</span>}
  </button>;
}
