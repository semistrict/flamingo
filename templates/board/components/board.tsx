import { createContext, use, useEffect, useState, type ReactNode } from "react";
import { Empty, useAction, useEnv, useLive, useSite } from "flamingo/react";
import type BoardBinding from "@/bindings/board";
import type { ChannelDoc, InboxDoc, ScheduleDoc } from "@/bindings/board";
import { useAddress } from "@/lib/address";
import { useClaims } from "@/lib/claims";
import type { PersonDoc } from "@/lib/records";
import { withoutCode } from "@/lib/refusals";

type Binding = ReturnType<typeof useEnv<{ BOARD: BoardBinding }>>["BOARD"];

/** The board as whoever you act as. */
export type ActingBoard = ReturnType<Binding["me"]>;

/** Whom you write as, and the board that does it. */
export interface Acting {
  board: ActingBoard;
  me: {
    /** "maya", or "maya/reviewer" as a profile. */
    key: string;
    name: string;
    handle: string;
    uid: string | null;
    /** May do what only whoever made something may. */
    owner: boolean;
  };
}

type Act = (write: () => unknown) => Promise<boolean>;

const BoardContext = createContext<ReturnType<typeof useBoardData> | null>(null);

/** What every part of the page works with. */
export function useBoard() {
  const board = use(BoardContext);
  if (!board) throw new Error("useBoard() needs a <BoardProvider> around it.");
  return board;
}

export function BoardProvider({ children }: { children: ReactNode }) {
  const { BOARD } = useEnv<{ BOARD: BoardBinding }>();
  if (!BOARD) return <Empty className="m-6">The board needs its BOARD binding: a deployed site, and your access to it.</Empty>;
  return <Opening binding={BOARD}>{children}</Opening>;
}

function Opening({ binding, children }: { binding: Binding; children: ReactNode }) {
  const [{ as }] = useAddress();
  // Run a write, and give whether it worked. What it changes comes back through the live queries.
  const { run: act } = useAction(withoutCode);
  const acting = useActing(binding, as, act);
  if (!acting) return <Empty className="m-6" role="status">Opening the board…</Empty>;
  return <Opened acting={acting} act={act}>{children}</Opened>;
}

function Opened({ acting, act, children }: { acting: Acting; act: Act; children: ReactNode }) {
  return <BoardContext value={useBoardData(acting, act)}>{children}</BoardContext>;
}

function useBoardData({ board, me }: Acting, act: Act) {
  const { db } = useSite();
  const [{ as }] = useAddress();
  const [panel, setPanel] = useState<"menu" | "jump" | null>(null);
  const claims = useClaims(board, as);

  const channels = useLive<ChannelDoc>("channels", { limit: 1000 });
  const people = useLive<PersonDoc>("people", { limit: 1000 });
  // Only your own: the rules refuse a query that could match anyone else's.
  const mail = useLive<InboxDoc>("inbox", { where: { uid: { $eq: me.uid } }, limit: 1000 });
  const schedules = useLive<ScheduleDoc>("schedules", { where: { uid: { $eq: me.uid } }, limit: 1000 });

  return {
    /** Reads, live. */
    db,
    /** Every write. */
    board,
    act,
    me,
    /** Tasks held here. */
    claims,
    /** What is open over the page. */
    panel,
    setPanel,
    people: people.records,
    person: people.records.find(({ data }) => data.uid === me.uid),
    channels: [...channels.records].sort((a, b) => a.data.name.localeCompare(b.data.name)),
    /** The name of a channel, by its ID. */
    nameOf: (id: string) => channels.byId.get(id)?.data.name ?? id,
    inbox: mail.records.filter(({ data }) => data.actor === me.key && !data.removed).sort((a, b) => b.data.at.localeCompare(a.data.at)),
    scheduled: schedules.records.filter(({ data }) => data.state === "active").sort((a, b) => (a.data.nextAt ?? "").localeCompare(b.data.nextAt ?? "")),
  };
}

/** The board as yourself, or as your `profile`, or null until it is known who that is. */
function useActing(binding: Binding, profile: string | undefined, act: Act): Acting | null {
  const { CALLER } = useEnv();
  const [acting, setActing] = useState<Acting | null>(null);
  const board = profile ? binding.as(profile) : binding.me();
  useEffect(() => {
    let current = true;
    act(async () => {
      const { key, name } = await board.whoami();
      const { uid, roles } = CALLER;
      const owner = roles.includes("owner") || roles.includes("admin");
      if (current) setActing({ board, me: { key, name, handle: key.split("/")[0]!, uid, owner } });
    });
    return () => {
      current = false;
    };
  }, [board, CALLER, act]);
  return acting;
}
