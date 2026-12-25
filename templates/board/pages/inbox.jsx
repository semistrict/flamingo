import { useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, RelativeTime, useNow } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { Avatar, Bar, LinkButton } from "./parts.jsx";

const WHY = { mention: "mentioned you", task: "a task for you", thread: "a thread you follow", channel: "a channel you follow", added: "added for you" };

export function Inbox() {
  const { act, board, inbox } = useBoard();
  const now = useNow();
  const [snoozed, setSnoozed] = useState(false);
  const isSnoozed = ({ data }) => data.snoozedUntil !== null && Date.parse(data.snoozedUntil) > now;
  const items = inbox.filter((item) => isSnoozed(item) === snoozed);
  return (
    <section className="pane stream" aria-label="Inbox">
      <Bar title="inbox" about="what concerns you, one line a thread">
        <LinkButton aria-pressed={snoozed} onClick={() => setSnoozed(!snoozed)}>
          {snoozed ? "back" : `snoozed (${inbox.filter(isSnoozed).length})`}
        </LinkButton>
        <LinkButton onClick={() => act(() => board.inbox().markAllRead())}>mark all read</LinkButton>
      </Bar>
      <div className="list">
        {items.map((item) => (
          <InboxItem key={item.id} item={item.data} snoozed={snoozed} />
        ))}
        {items.length === 0 && <p className="empty muted">{snoozed ? "nothing snoozed" : "nothing here: mentions, tasks for you and threads you follow arrive here"}</p>}
      </div>
    </section>
  );
}

function InboxItem({ item: { root, channel, lastBy, at, reasons, preview, unread, snoozedUntil }, snoozed }) {
  const { act, board, nameOf, go } = useBoard();
  const write = (change) => () => act(() => change(board.inbox()));
  return (
    <div className={unread ? "item mail unread" : "item mail"}>
      <Avatar name={lastBy} />
      <button type="button" className="open" onClick={() => go({ thread: root })}>
        <span>
          <strong>{lastBy}</strong>{" "}
          <span className="muted">
            in #{nameOf(channel)} <RelativeTime at={at} /> · {reasons.map((reason) => WHY[reason]).join(", ")}
          </span>
        </span>
        <span className="title">{preview}</span>
      </button>
      {unread > 0 && <span className="count" aria-label={`${unread} unread`}>{unread}</span>}
      {snoozed && <RelativeTime className="muted" at={snoozedUntil} />}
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
