import { useEffect, useState } from "react";
import { Icon } from "../components/icon.tsx";
import { copyTextToClipboard } from "./clipboard.ts";

const LABELS = { ready: "Copy code", copied: "Copied", failed: "Could not copy" };
const SHOWN_MS = 1600;

export function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<keyof typeof LABELS>("ready");
  useEffect(() => {
    if (state === "ready") return;
    const timer = setTimeout(() => setState("ready"), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <button
      type="button"
      className="fl-code-copy"
      data-state={state}
      aria-label={LABELS[state]}
      title={LABELS[state]}
      onClick={async () => setState((await copyTextToClipboard(text)) ? "copied" : "failed")}
    >
      <Icon name={state === "copied" ? "check" : "copy"} size={14} />
    </button>
  );
}
