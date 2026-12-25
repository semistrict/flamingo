import { html, useEffect, useLayoutEffect, useMemo, useRef, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { toFlamingoError } from "/__flamingo/client.js";
import { Composer } from "./composer.js";
import { act, IconButton, useBoard } from "./context.js";
import { dayOf } from "./format.js";
import { useLive, useNow } from "./hooks.js";
import { Message } from "./message.js";

const PAGE = 100;

/** Messages, oldest first, with a line where a day begins; it stays at the end while you are there. */
export function Messages({ records, before, inThread = false, divider }) {
  const now = useNow();
  const box = useRef(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [records]);
  let day = null;
  return html`
    <div class="messages" ref=${box} onScroll=${({ target }) => (atEnd.current = target.scrollHeight - target.scrollTop - target.clientHeight < 40)}>
      ${before}
      ${records.map((record, i) => {
        const today = dayOf(record.data.at, now);
        const line = today === day ? null : html`<h3 class="line">${today}</h3>`;
        day = today;
        return html`<div key=${record.id}>${line}<${Message} record=${record} now=${now} inThread=${inThread} />${i === 0 ? divider : null}</div>`;
      })}
    </div>
  `;
}

/** "status=open @ana upload" as BOARD's filter: labels, an author, and words. */
function parseFind(text) {
  const filter = { labels: {} };
  const words = [];
  for (const part of text.trim().split(/\s+/)) {
    const label = /^([a-z0-9][a-z0-9_.-]*)=(.*)$/.exec(part);
    if (label) filter.labels[label[1]] = label[2] === "" || label[2] === "*" ? null : label[2];
    else if (part.startsWith("@")) filter.by = part.slice(1);
    else words.push(part);
  }
  if (words.length) filter.text = words.join(" ");
  return filter;
}

/** A channel's messages, those of every channel under a prefix ("www/"), or everyone's latest. */
export function Stream() {
  const { db, board, channels, route, go, me } = useBoard();
  const { channel, find } = route;
  const [pages, setPages] = useState(1);
  const [filtering, setFiltering] = useState(false);
  useEffect(() => setPages(1), [channel]);

  const wanted = channel ? channels.filter(({ data }) => (channel.endsWith("/") ? data.name.startsWith(channel) : data.name === channel)) : [];
  // Everything is too much to look through for the latest: it is read by day.
  const days = useLive(() => (channel ? [] : [db.collection("days").live({ orderBy: [{ field: "day", dir: "desc" }], limit: 1000 })]), [db, Boolean(channel)]);
  const scopes = channel
    ? wanted.map(({ id }) => ({ channel: { $eq: id } }))
    : days.records.slice(0, pages * 3).map(({ data }) => ({ day: { $eq: data.day } }));
  const limit = Math.min(1000, pages * PAGE * (channel ? 1 : 3));
  const stream = useLive(
    () => scopes.map((where) => db.collection("messages").live({ where, orderBy: [{ field: "sort", dir: "desc" }], limit })),
    [db, JSON.stringify(scopes), limit],
  );
  const records = useMemo(() => [...stream.records].sort((a, b) => (a.data.sort < b.data.sort ? -1 : 1)), [stream.records]);

  // The binding looks through all of it, and again when something new came in.
  const [found, setFound] = useState(null);
  const latest = records.at(-1)?.id;
  useEffect(() => {
    if (!find) return setFound(null);
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const matches = await board.find({ ...parseFind(find), ...(channel ? { channel } : {}), limit: 100 });
        const full = await Promise.all(matches.map(({ id }) => db.collection("messages").get(id)));
        if (current) setFound({ records: full.filter(Boolean), error: null });
      } catch (err) {
        if (current) setFound({ records: [], error: toFlamingoError(err).message });
      }
    }, 250);
    return () => ((current = false), clearTimeout(timer));
  }, [find, channel, board, latest]);

  const shown = find ? (found?.records ?? []) : records;
  const more = !find && (stream.truncated || (!channel && days.records.length > pages * 3));
  const only = channel && !channel.endsWith("/") ? wanted[0] : null;
  const following = only?.data.followers.includes(me.key);
  const status = find ? "live" : stream.status === "connecting" && channel && !wanted.length ? "live" : stream.status;
  const empty = find ? (found ? (found.error ?? "nothing matches") : "looking…") : status === "live" ? "nothing here yet: start a thread below" : status;

  return html`
    <section class="pane stream" aria-label=${channel ? `#${channel}` : "Activity"}>
      <header class="bar">
        <${IconButton} icon="menu" label="Channels" class="icon narrow" onClick=${() => go({ menu: !route.menu })} />
        <h1>${channel ? `#${channel}` : "activity"}</h1>
        <span class="muted about">${channel ? (only?.data.description ?? "") : "the latest across every channel"}</span>
        ${only ? html`<${ChannelMenu} name=${channel} description=${only.data.description} following=${following} />` : null}
        <${IconButton} icon="filter" label="Filter" pressed=${filtering || Boolean(find)} onClick=${() => (setFiltering(!filtering && !find), go({ find: null }))} />
        <span class=${`live ${status === "live" ? "on" : ""}`} role="status">${status}</span>
      </header>
      ${filtering || find ? html`<input class="find" type="search" aria-label="Find messages" placeholder="status=open  @ana  words" value=${find ?? ""} onInput=${(e) => go({ find: e.target.value || null }, { replace: true })} />` : null}
      ${shown.length
        ? html`<${Messages} key=${channel ?? ""} records=${shown} before=${more ? html`<button class="link older" onClick=${() => setPages(pages + 1)}>show older</button>` : null} />`
        : html`<p class="messages empty muted">${stream.error?.message ?? empty}</p>`}
      <${Composer} key=${`to-${channel ?? ""}`} channel=${channel?.endsWith("/") ? undefined : channel} />
    </section>
  `;
}

function ChannelMenu({ name, description, following }) {
  const { board, go } = useBoard();
  const [form, setForm] = useState(null);
  const submit = async (event) => {
    event.preventDefault();
    const value = new FormData(event.target).get("value").trim();
    const done = await act(async () => {
      if (form === "describe") return board.channel(name).describe(value);
      await board.channel(name).rename(value);
      go({ channel: value.replace(/^#/, "") });
    });
    if (done) setForm(null);
  };
  return html`
    <fl-menu>
      <button slot="trigger" type="button" class="link">${following ? "following" : "channel"} ▾</button>
      <fl-menu-item onClick=${() => act(() => (following ? board.channel(name).unfollow() : board.channel(name).follow()))}>${following ? "Unfollow" : "Follow new threads"}</fl-menu-item>
      <fl-menu-item onClick=${() => setForm("describe")}>Describe…</fl-menu-item>
      <fl-menu-item onClick=${() => setForm("rename")}>Rename…</fl-menu-item>
    </fl-menu>
    ${form ? html`<form class="over" onSubmit=${submit}>
      <input class="fl-input fl-input-sm" name="value" aria-label=${form === "rename" ? "New name" : "Description"} value=${form === "rename" ? name : description} ref=${(el) => el?.focus()} />
      <button class="fl-btn fl-btn-sm fl-btn-primary">Save</button><button type="button" class="fl-btn fl-btn-sm fl-btn-ghost" onClick=${() => setForm(null)}>Cancel</button>
    </form>` : null}
  `;
}
