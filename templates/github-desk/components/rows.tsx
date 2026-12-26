import type { ReactNode } from "react";
import { Card } from "flamingo/react";

/** A card with one row for each thing. */
export function Rows({ children, none }: { children: ReactNode[]; none: string }) {
  return (
    <Card className="divide-y divide-border p-0">
      {children.length === 0 ? <p className="m-0 px-3.5 py-3 text-xs text-muted-foreground">{none}</p> : children}
    </Card>
  );
}

export function RowOf({ children }: { children: ReactNode }) {
  return <article className="animate-fade px-3.5 py-3 stagger">{children}</article>;
}

/** A title that leads to GitHub. */
export function TitleLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="font-semibold wrap-anywhere text-inherit no-underline transition-colors hover:text-primary">
      {children}
    </a>
  );
}
