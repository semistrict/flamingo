import { useEffect } from "react";
import { useLive } from "flamingo/react";
import { useAddress } from "./address.js";
import { useBoard } from "./board.jsx";
import { Composer } from "./composer.jsx";
import { Messages } from "./messages.jsx";
import { IconButton, LinkButton } from "./parts.jsx";
import { TaskCard } from "./task-card.jsx";

export function Thread({ id }) {
  const { act, board, me, nameOf, inbox } = useBoard();
  const [, change] = useAddress();
  const { records, byId, status, error } = useLive("messages", { where: { root: { $eq: id } }, orderBy: [{ field: "sort", dir: "asc" }], limit: 1000 });
  const root = byId.get(id);
  const unread = inbox.some(({ data }) => data.root === id && data.unread > 0);
  // Reading it is what marks it read.
  useEffect(() => {
    if (unread) act(() => board.inbox().markRead(id));
  }, [id, unread, board, act]);

  const following = root?.data.followers.includes(me.key);
  return (
    <aside className="pane thread" aria-label="Thread">
      <header className="bar">
        <h2>thread</h2>
        <span className="muted about">{root && `in #${nameOf(root.data.channel)}`}</span>
        {root && (
          <LinkButton onClick={() => act(() => (following ? board.message(id).unfollow() : board.message(id).follow()))}>{following ? "unfollow" : "follow"}</LinkButton>
        )}
        <IconButton icon="close" label="Close thread" onClick={() => change({ thread: undefined })} />
      </header>
      {root?.data.task && <TaskCard id={id} />}
      {root ? <Messages inThread records={records} /> : <p className="messages empty muted">{error?.message ?? (status === "live" ? "no such thread" : status)}</p>}
      {root && <Composer thread={id} />}
    </aside>
  );
}
