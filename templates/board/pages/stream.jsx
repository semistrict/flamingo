import { useEffect, useMemo, useState } from "react";
import { useLiveAll } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { ChannelMenu } from "./channel-menu.jsx";
import { Composer } from "./composer.jsx";
import { Messages } from "./messages.jsx";
import { Bar, IconButton, LinkButton, Live } from "./parts.jsx";
import { useFound } from "./use-found.js";

const PAGE = 100;
const inOrder = (records) => [...records].sort((a, b) => (a.data.sort < b.data.sort ? -1 : 1));

/** A channel's messages, those of every channel under a prefix ("www/"), or everyone's latest. */
export function Stream() {
  const { channels, route, go } = useBoard();
  const { channel, find } = route;
  const [pages, setPages] = useState(1);
  const [filtering, setFiltering] = useState(false);
  useEffect(() => setPages(1), [channel]);

  const wanted = channel ? channels.filter(({ data }) => (channel.endsWith("/") ? data.name.startsWith(channel) : data.name === channel)) : [];
  const scopes = channel ? wanted.map(({ id }) => ({ channel: { $eq: id } })) : [undefined];
  const limit = Math.min(1000, pages * PAGE);
  const latest = useLiveAll(scopes.map((where) => ({ collection: "messages", where, orderBy: [{ field: "sort", dir: "desc" }], limit })));
  const records = useMemo(() => inOrder(latest.records), [latest.records]);
  const found = useFound(find, channel, records.at(-1)?.id);

  const shown = find ? (found?.records ?? []) : records;
  const only = channel?.endsWith("/") ? null : wanted[0];
  // A channel nobody has posted in is not there yet, and there is nothing to follow.
  const status = find || scopes.length === 0 ? "live" : latest.status;
  const nothing = find
    ? (found ? (found.error ?? "nothing matches") : "looking…")
    : (latest.error?.message ?? (status === "live" ? "nothing here yet: start a thread below" : status));

  return (
    <section className="pane stream" aria-label={channel ? `#${channel}` : "Activity"}>
      <Bar title={channel ? `#${channel}` : "activity"} about={channel ? only?.data.description : "the latest across every channel"}>
        {only && <ChannelMenu key={only.id} channel={only.data} />}
        <IconButton
          icon="filter"
          label="Filter"
          aria-pressed={filtering || Boolean(find)}
          onClick={() => {
            setFiltering(!filtering && !find);
            if (find) go({ find: null });
          }}
        />
        <Live status={status} />
      </Bar>
      {(filtering || find) && (
        <input
          className="find"
          type="search"
          aria-label="Find messages"
          placeholder="status=open  @ana  words"
          value={find ?? ""}
          onChange={(event) => go({ find: event.target.value || null }, { replace: true })}
        />
      )}
      {shown.length > 0 ? (
        <Messages key={channel} records={shown}>
          {!find && latest.truncated && (
            <LinkButton className="link older" onClick={() => setPages(pages + 1)}>
              show older
            </LinkButton>
          )}
        </Messages>
      ) : (
        <p className="messages empty muted">{nothing}</p>
      )}
      <Composer key={`to ${channel}`} channel={channel?.endsWith("/") ? null : channel} />
    </section>
  );
}
