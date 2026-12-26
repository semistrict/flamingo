// What every view is made of: a line at the top, and what is below it.
import type { ReactNode } from "react";
import Menu from "flamingo/icons/menu";
import { useBoard } from "@/components/board";
import { IconButton } from "@/components/parts";

interface ViewProps {
  /** What screen readers call it. */
  label: string;
  title: string;
  about?: string;
  /** To the right of the title. */
  actions?: ReactNode;
  children: ReactNode;
}

/** What is beside the sidebar. On a narrow screen, it has the button for the sidebar. */
export function View({ label, title, about, actions, children }: ViewProps) {
  const { panel, setPanel } = useBoard();
  return (
    <section className="relative flex min-h-0 min-w-0 flex-col border-border max-lg:group-data-thread:hidden md:border-l" aria-label={label}>
      <Bar>
        <IconButton className="md:hidden" label="Channels" onClick={() => setPanel(panel === "menu" ? null : "menu")}>
          <Menu />
        </IconButton>
        <h1 className="font-semibold whitespace-nowrap">{title}</h1>
        <About>{about}</About>
        {actions}
      </Bar>
      {children}
    </section>
  );
}

export const Bar = ({ children }: { children: ReactNode }) => <header className="flex h-13 flex-none items-center gap-3 border-b border-border px-5">{children}</header>;

export const About = ({ children }: { children: ReactNode }) => <span className="min-w-0 flex-1 truncate text-muted-foreground">{children}</span>;

/** In place of what a view would show. */
export const Nothing = ({ children }: { children: ReactNode }) => <p className="min-h-0 flex-1 px-5 py-6 text-muted-foreground">{children}</p>;

/** Where a part of a list begins. */
export const Line = ({ children }: { children: ReactNode }) => (
  <h3 className="mt-4 mb-2 flex items-center gap-3 font-normal text-muted-foreground after:flex-1 after:border-t after:border-border">{children}</h3>
);

/** Whether a view follows what happens. */
export function Live({ status }: { status: string }) {
  const dot = status === "live" ? "before:bg-foreground before:border-foreground" : "before:border-current";
  return (
    <span className={`inline-flex items-center gap-1.5 text-muted-foreground before:size-1.75 before:rounded-full before:border ${dot}`} role="status">
      {status}
    </span>
  );
}
