import { useState } from "react";

/** Remember the newest loaded message when the reader first leaves the bottom.
 * Older pages can then be prepended without inflating the new-reply count. */
export function useJumpToLatest(scope: string | number, messages: readonly { id: number; author_id: string; author_type: string }[] = [], username?: string) {
  const [away, setAway] = useState<{ scope: typeof scope; newest: number } | null>(null);
  const visible = away !== null && away.scope === scope;
  if (away && !visible) setAway(null);

  function onNearBottom(near: boolean) {
    setAway(previous => {
      if (near) return null;
      if (previous?.scope === scope) return previous;
      return { scope, newest: messages.reduce((max, m) => Math.max(max, m.id), 0) };
    });
  }
  const count = visible ? messages.reduce((n, m) => n + Number(m.id > away.newest && !(m.author_type === "user" && m.author_id === username)), 0) : 0;
  return { visible, count, onNearBottom };
}
