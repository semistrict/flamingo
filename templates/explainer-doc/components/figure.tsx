import type { ReactNode } from "react";

/** A diagram, with what it shows written below. */
export function Figure({ caption, note, children }: { caption: string; note?: string; children: ReactNode }) {
  return (
    <figure className="mx-0 my-6 animate-reveal rounded-lg border bg-card p-4">
      {children}
      <figcaption className="mt-3 flex flex-wrap justify-between gap-x-3 gap-y-2 border-t pt-2.5 text-xs text-muted-foreground">
        <span>{caption}</span>
        <span>{note}</span>
      </figcaption>
    </figure>
  );
}
