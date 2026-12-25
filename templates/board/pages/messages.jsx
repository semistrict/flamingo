import { useLayoutEffect, useRef } from "react";
import { useNow } from "flamingo/react";
import { Message } from "./message.jsx";
import { count, dayOf } from "./words.js";

/** Messages, oldest first, with a line where a day begins. It stays at the end while you are there. */
export function Messages({ records, inThread = false, children }) {
  const now = useNow();
  const box = useRef(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [records]);
  const onScroll = ({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
    atEnd.current = scrollHeight - scrollTop - clientHeight < 40;
  };

  const days = records.map(({ data }) => dayOf(data.at, now));
  const replies = records.length - 1;
  return (
    <div className="messages" ref={box} onScroll={onScroll}>
      {children}
      {records.map((record, i) => (
        <div key={record.id}>
          {days[i] !== days[i - 1] && <h3 className="line">{days[i]}</h3>}
          <Message record={record} inThread={inThread} />
          {inThread && i === 0 && replies > 0 && <h3 className="line">{count(replies, "reply", "replies")}</h3>}
        </div>
      ))}
    </div>
  );
}
