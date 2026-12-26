import { useEffect } from "react";
import { useLive } from "flamingo/react";
import X from "flamingo/icons/x";
import type { MessageDoc } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { Composer } from "@/components/composer";
import { Messages } from "@/components/messages";
import { IconButton, LinkButton } from "@/components/parts";
import { TaskCard } from "@/components/task-card";
import { About, Bar, Nothing } from "@/components/view";
import { useAddress } from "@/lib/address";

export function Thread({ id }: { id: string }) {
  const { act, board, me, nameOf, inbox } = useBoard();
  const [, change] = useAddress();
  const { records, byId, status, error } = useLive<MessageDoc>("messages", { where: { root: { $eq: id } }, orderBy: [{ field: "sort", dir: "asc" }], limit: 1000 });
  const root = byId.get(id);
  const unread = inbox.some(({ data }) => data.root === id && data.unread > 0);
  // Reading it is what marks it read.
  useEffect(() => {
    if (unread) act(() => board.inbox().markRead(id));
  }, [id, unread, board, act]);

  const following = root?.data.followers.includes(me.key);
  return (
    <aside className="flex min-h-0 min-w-0 animate-fade flex-col border-border md:border-l" aria-label="Thread">
      <Bar>
        <h2 className="font-semibold">thread</h2>
        <About>{root && `in #${nameOf(root.data.channel)}`}</About>
        {root && (
          <LinkButton onClick={() => act(() => (following ? board.message(id).unfollow() : board.message(id).follow()))}>{following ? "unfollow" : "follow"}</LinkButton>
        )}
        <IconButton label="Close thread" onClick={() => change({ thread: undefined })}>
          <X />
        </IconButton>
      </Bar>
      {root?.data.task && <TaskCard id={id} />}
      {root ? <Messages inThread records={[...records]} /> : <Nothing>{error?.message ?? (status === "live" ? "no such thread" : status)}</Nothing>}
      {root && <Composer thread={id} />}
    </aside>
  );
}
