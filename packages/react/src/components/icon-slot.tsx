import type { ReactNode } from "react";

/** An icon beside words: apart from them even if it is only a character, and not read aloud with them. */
export function IconSlot({ children }: { children: ReactNode }) {
  if (children == null || children === false) return null;
  return <span className="fl-icon" aria-hidden="true">{children}</span>;
}
