import { useEffect, useState } from "react";
import { useLiveAll } from "flamingo/react";
import { useParams } from "flamingo/router";
import { useAddress } from "./address.js";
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
  const { channels } = useBoard();
  const { channel } = useParams({ strict: false });
  const [{ find }, change] = useAddress();
  const [pages, setPages] = useState(1);
  const [filtering, setFiltering] = useState(false);
  useEffect(() => setPages(1), [channel]);

  const wanted = channel ? channels.filter(({ data }) => (channel.endsWith("/") ? data.name.startsWith(channel) : data.name === channel)) : [];
  const scopes = channel ? wanted.map(({ id }) => ({ channel: { $eq: id } })) : [undefined];
  const limit = Math.min(1000, pages * PAGE);
  const latest = useLiveAll(scopes.map((where) => ({ collection: "messages", where, orderBy: [{ field: "sort", dir: "desc" }], limit })));
  const records = inOrder(latest.records);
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
            if (find) change({ find: undefined });
          }}
        />
        <Live status={status} />
      </Bar>
      {(filtering || find) && (
        <Find find={find} onFind={(words) => change({ find: words || undefined }, { replace: true })} />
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

/** The words to find. The address follows what is typed, and is a moment behind it, so the field keeps the text itself while you type. */
function Find({ find = "", onFind }) {
  const [typed, setTyped] = useState(null);
  return (
    <input
      className="find"
      type="search"
      aria-label="Find messages"
      placeholder="status=open  @ana  words"
      value={typed ?? find}
      onChange={(event) => {
        setTyped(event.target.value);
        onFind(event.target.value);
      }}
      onBlur={() => setTyped(null)}
    />
  );
}
