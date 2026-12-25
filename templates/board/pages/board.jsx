import { createContext, use, useEffect, useMemo, useState } from "react";
import { Empty, useAction, useEnv, useLive, useSite } from "flamingo/react";
import { useClaims } from "./claims.js";
import { withoutCode } from "./refusals.js";
import { useRoute } from "./route.js";

const BoardContext = createContext(null);

/**
 * What every part of the page works with:
 * `db` (reads, live), `board` (env.BOARD as whoever you act as: every write), `act(write)`, `me`,
 * `person`, `people`, `channels`, `nameOf(channelId)`, `inbox`, `scheduled`, `claims` (tasks held here),
 * `route`, `go(changes)` and `hrefTo(changes)`, and which `panel` is open ("menu" or "jump").
 */
export const useBoard = () => use(BoardContext);

export function BoardProvider({ children }) {
  const env = useEnv();
  if (!env.BOARD) return <Empty className="notice">The board needs its BOARD binding: a deployed site, and your access to it.</Empty>;
  return <Opened env={env}>{children}</Opened>;
}

function Opened({ env, children }) {
  const { db } = useSite();
  const { route, hrefTo, go } = useRoute();
  const [panel, setPanel] = useState(null);
  const { uid } = env.CALLER;

  // Run a write, and give whether it worked. What it changes comes back through the live queries.
  const { run: act } = useAction((write) => withoutCode(write));
  const acting = useActing(env, route.as, act);
  const claims = useClaims(acting?.board, route.as);

  const channels = useLive("channels", { limit: 1000 });
  const people = useLive("people", { limit: 1000 });
  // Only your own: the rules refuse a query that could match anyone else's.
  const mail = useLive("inbox", { where: { uid: { $eq: uid } }, limit: 1000 });
  const schedules = useLive("schedules", { where: { uid: { $eq: uid } }, limit: 1000 });

  if (!acting) return <Empty className="notice" role="status">Opening the board…</Empty>;
  const { me } = acting;
  const value = {
    ...acting, db, act, claims, route, hrefTo, panel, setPanel,
    go(changes, options) {
      setPanel(null);
      go(changes, options);
    },
    people: people.records,
    person: people.records.find(({ data }) => data.uid === uid),
    channels: [...channels.records].sort((a, b) => a.data.name.localeCompare(b.data.name)),
    nameOf: (id) => channels.byId.get(id)?.data.name ?? id,
    inbox: mail.records.filter(({ data }) => data.actor === me.key && !data.removed).sort((a, b) => b.data.at.localeCompare(a.data.at)),
    scheduled: schedules.records.filter(({ data }) => data.state === "active").sort((a, b) => a.data.nextAt.localeCompare(b.data.nextAt)),
  };
  return <BoardContext value={value}>{children}</BoardContext>;
}

/** The board as yourself, or as your `profile`, and who that is: `{ board, me }`, or null until it is known. */
function useActing(env, profile, act) {
  const [acting, setActing] = useState(null);
  const board = useMemo(() => (profile ? env.BOARD.as(profile) : env.BOARD.me()), [env, profile]);
  useEffect(() => {
    let current = true;
    act(async () => {
      const { key, name } = await board.whoami();
      const { uid, roles } = env.CALLER;
      const owner = roles.includes("owner") || roles.includes("admin");
      if (current) setActing({ board, me: { key, name, handle: key.split("/")[0], uid, owner } });
    });
    return () => {
      current = false;
    };
  }, [board, env, act]);
  return acting;
}
