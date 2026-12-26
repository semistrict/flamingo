import { useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, RelativeTime, useNow } from "flamingo/react";
import { createFileRoute } from "flamingo/router";
import type { InboxReason } from "@/bindings/board";
import { useBoard, type Acting } from "@/components/board";
import { Avatar, Count, LinkButton, ROW, ThreadLink } from "@/components/parts";
import { Nothing, View } from "@/components/view";
import type { InboxItem } from "@/lib/records";

const WHY: Record<InboxReason, string> = {
  mention: "mentioned you",
  task: "a task for you",
  thread: "a thread you follow",
  channel: "a channel you follow",
  added: "added for you",
};

export const Route = createFileRoute("/inbox")({ component: Inbox });

function Inbox() {
  const { act, board, inbox } = useBoard();
  const now = useNow();
  const [snoozed, setSnoozed] = useState(false);
  const isSnoozed = ({ data }: InboxItem) => data.snoozedUntil !== null && Date.parse(data.snoozedUntil) > now;
  const items = inbox.filter((item) => isSnoozed(item) === snoozed);
  return (
    <View
      label="Inbox"
      title="inbox"
      about="what concerns you, one line a thread"
      actions={
        <>
          <LinkButton aria-pressed={snoozed} onClick={() => setSnoozed(!snoozed)}>
            {snoozed ? "back" : `snoozed (${inbox.filter(isSnoozed).length})`}
          </LinkButton>
          <LinkButton onClick={() => act(() => board.inbox().markAllRead())}>mark all read</LinkButton>
        </>
      }
    >
      {items.length > 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {items.map((item) => (
            <Item key={item.id} item={item} snoozed={snoozed} />
          ))}
        </div>
      ) : (
        <Nothing>{snoozed ? "nothing snoozed" : "nothing here: mentions, tasks for you and threads you follow arrive here"}</Nothing>
      )}
    </View>
  );
}

function Item({ item: { data }, snoozed }: { item: InboxItem; snoozed: boolean }) {
  const { act, board, nameOf } = useBoard();
  const { root, channel, lastBy, at, reasons, preview, unread, snoozedUntil } = data;
  const write = (change: (inbox: ReturnType<Acting["board"]["inbox"]>) => unknown) => () => act(() => change(board.inbox()));
  return (
    <div className={ROW}>
      <Avatar name={lastBy} />
      <ThreadLink className="flex min-w-0 flex-1 flex-col gap-0.5 text-foreground" id={root}>
        <span>
          <strong>{lastBy}</strong>{" "}
          <span className="text-muted-foreground">
            in #{nameOf(channel)} <RelativeTime at={at} /> · {reasons.map((reason) => WHY[reason]).join(", ")}
          </span>
        </span>
        <span className={unread ? "truncate" : "truncate text-muted-foreground"}>{preview}</span>
      </ThreadLink>
      <Count of={unread} />
      {snoozed && <RelativeTime className="text-muted-foreground" at={snoozedUntil} />}
      <DropdownMenu>
        <DropdownMenuTrigger render={<LinkButton aria-label="What to do with it" />}>···</DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {unread ? (
            <DropdownMenuItem onClick={write((mine) => mine.markRead(root))}>Mark read</DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={write((mine) => mine.markUnread(root))}>Mark unread</DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={write((mine) => mine.snooze(root, "3h"))}>Snooze for 3 hours</DropdownMenuItem>
          <DropdownMenuItem onClick={write((mine) => mine.snooze(root, "1d"))}>Snooze for a day</DropdownMenuItem>
          <DropdownMenuItem onClick={write((mine) => mine.remove(root))}>Remove</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
