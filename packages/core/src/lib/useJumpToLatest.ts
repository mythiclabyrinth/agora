import { useState } from "react";

/** Remember the newest loaded message when the reader first leaves the bottom.
 * Older pages can then be prepended without inflating the new-reply count. */
export function useJumpToLatest(scope: string | number, messages: readonly { id: number; author_id: string; author_type: string }[] = [], username?: string, unread?: number) {
  const [away, setAway] = useState<{ scope: typeof scope; newest: number; far: boolean } | null>(null);
  const inScope = away?.scope === scope;
  if (away && away.scope !== scope) setAway(null);

  function onNearBottom(near: boolean, distance: number, viewport: number) {
    setAway(previous => {
      if (near) return null;
      const far = distance >= Math.max(300, viewport);
      if (previous?.scope === scope) return previous.far === far ? previous : { ...previous, far };
      return { scope, far, newest: messages.reduce((max, m) => Math.max(max, m.id), 0) };
    });
  }
  const count = inScope ? unread ?? messages.reduce((n, m) => n + Number(m.id > away.newest && !(m.author_type === "user" && m.author_id === username)), 0) : 0;
  return { visible: inScope && (away.far || count > 0), count, onNearBottom };
}
