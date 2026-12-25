// The board's page. It reads with live queries (Security Rules let every member read the board, and
// each their own inbox) and writes only through env.BOARD, the same objects agents use.
import { html, render, useEffect, useMemo, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { createSiteClient, toFlamingoError } from "/__flamingo/client.js";
import { holdClaims } from "./claims.js";
import { act, BoardContext } from "./context.js";
import { useKeys, useLive } from "./hooks.js";
import { Inbox } from "./inbox.js";
import { Jump } from "./jump.js";
import { Sidebar } from "./sidebar.js";
import { Stream } from "./stream.js";
import { Tasks } from "./tasks.js";
import { Thread } from "./thread.js";

/** What the address says: /?channel=dev&thread=m0…&as=reviewer, or /?view=inbox. */
const IN_ADDRESS = ["view", "channel", "thread", "find", "as"];
const routeOf = ({ params }) => Object.fromEntries(IN_ADDRESS.map((key) => [key, params.get(key)]));

/** Everything the site gives the page, and whom the page acts as. */
function App({ db, site, env }) {
  const [route, setRoute] = useState({ ...routeOf(site.location), menu: false, jump: false });
  const [acting, setActing] = useState(null);
  const { uid, roles } = env.CALLER;

  useEffect(() => site.onNavigate((location) => setRoute((now) => ({ ...now, ...routeOf(location) }))), []);
  const go = (changes, { replace = false } = {}) => {
    const next = { ...route, menu: false, ...changes };
    setRoute(next);
    if (!IN_ADDRESS.some((key) => key in changes)) return;
    const params = new URLSearchParams(IN_ADDRESS.flatMap((key) => (next[key] ? [[key, next[key]]] : [])));
    site.navigate(params.size ? `/?${params}` : "/", { replace });
  };

  // Links in messages (#channel) go there without loading the page again.
  const onClick = (event) => {
    const href = event.target.closest?.("a")?.getAttribute("href");
    if (!href?.startsWith("/?channel=") || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    go({ channel: new URLSearchParams(href.slice(2)).get("channel"), view: null, find: null });
  };

  useEffect(() => {
    let current = true;
    const board = route.as ? env.BOARD.as(route.as) : env.BOARD.me();
    const claims = holdClaims(board);
    act(async () => {
      const { key, name } = await board.whoami();
      if (!current) return;
      setActing({ board, claims, me: { key, name, handle: key.split("/")[0], uid, owner: roles.includes("owner") || roles.includes("admin") } });
    });
    return () => ((current = false), claims.stop());
  }, [route.as]);

  const channels = useLive(() => [db.collection("channels").live({ limit: 1000 })], [db]);
  const people = useLive(() => [db.collection("people").live({ limit: 1000 })], [db]);
  // Only your own: the rules refuse a query that could match anyone else's.
  const mail = useLive(() => [db.collection("inbox").live({ where: { uid: { $eq: uid } }, limit: 1000 })], [db]);
  const mine = useLive(() => [db.collection("schedules").live({ where: { uid: { $eq: uid } }, limit: 1000 })], [db]);

  const scheduled = useMemo(
    () => mine.records.filter(({ data }) => data.state === "active").sort((a, b) => a.data.nextAt.localeCompare(b.data.nextAt)),
    [mine.records],
  );
  // An open page sends your posts on time; the board's own schedule sends them when none is.
  const next = scheduled[0]?.data.nextAt;
  useEffect(() => {
    if (!next || !acting) return;
    const wait = Math.min(Math.max(0, Date.parse(next) - Date.now()) + 250, 2 ** 31 - 1);
    const timer = setTimeout(() => act(() => acting.board.sweep()), wait);
    return () => clearTimeout(timer);
  }, [next, acting]);

  useKeys((event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      go({ jump: !route.jump });
    } else if (event.key === "Escape" && route.thread && !route.jump && !event.defaultPrevented) go({ thread: null });
  }, [route]);

  if (!acting) return html`<p class="loading muted">opening the board…</p>`;
  const byName = [...channels.records].sort((a, b) => a.data.name.localeCompare(b.data.name));
  const names = new Map(byName.map(({ id, data }) => [id, data.name]));
  const context = {
    ...acting, db, route, go, scheduled,
    channels: byName,
    people: people.records,
    person: people.records.find(({ data }) => data.uid === uid),
    nameOf: (id) => names.get(id) ?? id,
    inbox: mail.records.filter(({ data }) => data.actor === acting.me.key && !data.removed).sort((a, b) => b.data.at.localeCompare(a.data.at)),
  };
  const Main = { inbox: Inbox, tasks: Tasks }[route.view] ?? Stream;
  return html`
    <${BoardContext.Provider} value=${context}>
      <div class=${`board ${route.thread ? "with-thread" : ""}`} onClick=${onClick}>
        <${Sidebar} />
        <${Main} />
        ${route.thread ? html`<${Thread} key=${route.thread} id=${route.thread} />` : null}
      </div>
      ${route.jump ? html`<${Jump} />` : null}
    <//>
  `;
}

const root = document.getElementById("app");
try {
  const { db, site } = await createSiteClient();
  render(html`<${App} db=${db} site=${site} env=${await db.env()} />`, root);
} catch (err) {
  root.textContent = `The board could not open: ${toFlamingoError(err).message}`;
}
