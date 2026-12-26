import type { ReactNode } from "react";

/** What a part of a page is called, with an icon. */
export function Heading({ children }: { children: ReactNode }) {
  return <h2 className="mt-7 mb-2.5 flex items-center gap-2 text-[15px] font-semibold">{children}</h2>;
}
