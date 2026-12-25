import type { ReactNode } from "react";

/** A file tree that stays in sight beside what it leads to; on narrow screens, without the tree. */
export function GitTreeLayout({ tree, children }: { tree: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-4 lg:grid-cols-[16rem_minmax(0,1fr)]">
      <aside className="sticky top-18 hidden self-start lg:block">{tree}</aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
