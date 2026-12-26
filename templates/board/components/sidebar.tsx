import { useState, type MouseEvent } from "react";
import { Kbd, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "flamingo/react";
import { Link, useNavigate } from "flamingo/router";
import Plus from "flamingo/icons/plus";
import { useBoard } from "@/components/board";
import { Avatar, Count, IconButton, LineForm, LinkButton } from "@/components/parts";
import { Bar } from "@/components/view";
import { useAddress } from "@/lib/address";
import type { Channel } from "@/lib/records";

const NAV = "flex min-h-8 items-center justify-between py-1 pr-2 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground aria-[current]:bg-muted aria-[current]:text-foreground";

export function Sidebar() {
  const { act, board, channels, inbox, panel, setPanel } = useBoard();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const unread = inbox.filter(({ data }) => data.unread > 0);

  const add = async (text: string) => {
    const name = text.replace(/^#/, "").toLowerCase();
    if (name && (await act(() => board.channel(name).describe("")))) {
      navigate({ to: "/channels/$channel", params: { channel: name } });
      setPanel(null);
    }
    return true;
  };
  const closeOnLink = ({ target }: MouseEvent) => {
    if (target instanceof Element && target.closest("a")) setPanel(null);
  };
  const looks =
    panel === "menu"
      ? "flex max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-5 max-md:w-3/4 max-md:border-r max-md:border-border max-md:bg-card max-md:transition-transform max-md:duration-300 max-md:ease-soft max-md:starting:-translate-x-full"
      : "flex max-md:hidden";
  return (
    <nav className={`min-h-0 min-w-0 flex-col ${looks}`} aria-label="Board" onClick={closeOnLink}>
      <Bar>
        <strong className="flex-1">board</strong>
        <LinkButton title="Jump to… (⌘K)" onClick={() => setPanel("jump")}>
          <Kbd>⌘K</Kbd>
        </LinkButton>
      </Bar>
      <div className="flex-1 overflow-y-auto p-2">
        <Link to="/inbox" className={`${NAV} pl-2`}>
          inbox <Count of={unread.length} />
        </Link>
        <Link to="/" className={`${NAV} pl-2`} activeOptions={{ exact: true, includeSearch: false }}>
          activity
        </Link>
        <Link to="/tasks" className={`${NAV} pl-2`}>
          tasks
        </Link>
        <h2 className="mt-4 mb-0.5 flex items-center justify-between pl-2 font-normal text-muted-foreground">
          channels
          <IconButton label="New channel" onClick={() => setAdding(!adding)}>
            <Plus />
          </IconButton>
        </h2>
        {adding && <LineForm label="New channel" placeholder="www/errors" onSave={add} onClose={() => setAdding(false)} />}
        {withPrefixes(channels).map(({ id, name, label, depth }) => {
          const count = unread.filter(({ data }) => data.channel === id).reduce((sum, { data }) => sum + data.unread, 0);
          return (
            <Link
              key={name}
              to="/channels/$channel"
              params={{ channel: name }}
              activeOptions={{ exact: true, includeSearch: false }}
              className={count ? `${NAV} font-semibold` : NAV}
              style={{ paddingLeft: 8 + depth * 14 }}
              title={name}
            >
              <span className="truncate">{label}</span>
              <Count of={count} />
            </Link>
          );
        })}
      </div>
      <footer className="p-3">
        <ActAs />
      </footer>
    </nav>
  );
}

interface Place {
  /** A channel's ID. A prefix has none. */
  id?: string;
  name: string;
  label: string;
  depth: number;
}

/** "www/errors" and "www/metrics" under "www/"; a prefix shows everything below it. */
function withPrefixes(channels: Channel[]): Place[] {
  const places = new Map<string, Place>();
  for (const { id, data } of channels) {
    const levels = data.name.split("/");
    levels.forEach((level, depth) => {
      const isPrefix = depth < levels.length - 1;
      const name = isPrefix ? `${levels.slice(0, depth + 1).join("/")}/` : data.name;
      places.set(name, isPrefix ? { name, label: `${level}/`, depth } : { id, name, label: `#${level}`, depth });
    });
  }
  return [...places.values()];
}

const NEW_PROFILE = "+";

/** Whom you write as: yourself, or a profile of yours, which has an inbox and claims of its own. */
function ActAs() {
  const { me, person } = useBoard();
  const [{ as }, change] = useAddress();
  const [adding, setAdding] = useState(false);
  const profiles = new Set([...(person?.data.profiles ?? []), ...(as ? [as] : [])]);
  const add = async (text: string) => {
    if (text) change({ as: text.toLowerCase() });
    return true;
  };
  return (
    <>
      {adding && <LineForm className="mb-2" label="New profile" placeholder="reviewer" onSave={add} onClose={() => setAdding(false)} />}
      <div className="flex items-center gap-2">
        <Avatar name={me.name} />
        <span className="text-muted-foreground">as</span>
        <Select<string | null> value={as ?? null} onValueChange={(profile) => (profile === NEW_PROFILE ? setAdding(true) : change({ as: profile ?? undefined }))}>
          <SelectTrigger className="flex-1" size="sm" aria-label="Act as">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={null}>{me.handle}</SelectItem>
            {[...profiles].map((profile) => (
              <SelectItem key={profile} value={profile}>
                {profile}
              </SelectItem>
            ))}
            <SelectItem value={NEW_PROFILE}>new profile…</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </>
  );
}
