/* Copy-to-clipboard helpers shared by the connections pane and the agent
   profile's one-time key reveal. */

import { Icon } from "../lib/icons";
import { toast } from "../lib/toast";

export function copyText(text: string, what = "Copied") {
  void (async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      toast(what, { variant: "ok" });
    } catch {
      toast("Couldn't copy — select the text and copy it manually", { variant: "warn" });
    }
  })();
}

export function CommandBlock({ text, label }: { text: string; label: string }) {
  return (
    <div className="conn-command">
      <code>{text}</code>
      <button className="btn sm" onClick={() => copyText(text, `${label} copied`)}>
        <Icon name="file-text" /> Copy
      </button>
    </div>
  );
}
