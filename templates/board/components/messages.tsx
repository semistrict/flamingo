import { useLayoutEffect, useRef, type ReactNode, type UIEvent } from "react";
import { useNow } from "flamingo/react";
import { Message } from "@/components/message";
import { Line } from "@/components/view";
import type { Message as MessageRecord } from "@/lib/records";
import { count, dayOf } from "@/lib/words";

interface MessagesProps {
  records: MessageRecord[];
  inThread?: boolean;
  /** Above the first. */
  children?: ReactNode;
}

/** Messages, oldest first, with a line where a day begins. It stays at the end while you are there. */
export function Messages({ records, inThread = false, children }: MessagesProps) {
  const now = useNow();
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [records]);
  const onScroll = ({ currentTarget: { scrollHeight, scrollTop, clientHeight } }: UIEvent) => {
    atEnd.current = scrollHeight - scrollTop - clientHeight < 40;
  };

  const days = records.map(({ data }) => dayOf(data.at, now));
  const replies = records.length - 1;
  return (
    // Few messages sit at the end, by the composer.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-3 *:first:mt-auto" ref={box} onScroll={onScroll}>
      {children}
      {records.map((record, i) => (
        <div key={record.id}>
          {days[i] !== days[i - 1] && <Line>{days[i]}</Line>}
          <Message record={record} inThread={inThread} />
          {inThread && i === 0 && replies > 0 && <Line>{count(replies, "reply", "replies")}</Line>}
        </div>
      ))}
    </div>
  );
}
