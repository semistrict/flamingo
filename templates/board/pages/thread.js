import { html, useEffect } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { Composer } from "./composer.js";
import { act, IconButton, useBoard } from "./context.js";
import { count } from "./format.js";
import { useLive } from "./hooks.js";
import { Messages } from "./stream.js";
import { TaskCard } from "./tasks.js";

export function Thread({ id }) {
  const { db, board, me, nameOf, go, inbox } = useBoard();
  const { records, status, error } = useLive(
    () => [db.collection("messages").live({ where: { root: { $eq: id } }, orderBy: [{ field: "sort", dir: "asc" }], limit: 1000 })],
    [db, id],
  );
  const root = records.find((record) => record.id === id);
  const unread = inbox.some(({ data }) => data.root === id && data.unread > 0);
  // Reading it is what marks it read.
  useEffect(() => {
    if (unread) act(() => board.inbox().markRead(id));
  }, [id, unread, board]);

  const following = root?.data.followers.includes(me.key);
  const replies = records.length - 1;
  return html`
    <aside class="pane thread" aria-label="Thread">
      <header class="bar">
        <h2>thread</h2>
        <span class="muted about">${root ? `in #${nameOf(root.data.channel)}` : ""}</span>
        ${root ? html`<button class="link" onClick=${() => act(() => (following ? board.message(id).unfollow() : board.message(id).follow()))}>${following ? "unfollow" : "follow"}</button>` : null}
        <${IconButton} icon="close" label="Close thread" onClick=${() => go({ thread: null })} />
      </header>
      ${root?.data.task ? html`<${TaskCard} id=${id} />` : null}
      ${root
        ? html`<${Messages} records=${records} inThread divider=${replies > 0 ? html`<h3 class="line">${count(replies, "reply", "replies")}</h3>` : null} />`
        : html`<p class="messages empty muted">${error?.message ?? (status === "live" ? "no such thread" : status)}</p>`}
      ${root ? html`<${Composer} key=${id} thread=${id} />` : null}
    </aside>
  `;
}
