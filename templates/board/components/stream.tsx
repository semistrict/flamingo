import { useState } from "react";
import { useLiveAll } from "flamingo/react";
import ListFilter from "flamingo/icons/list-filter";
import type { MessageDoc } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { ChannelMenu } from "@/components/channel-menu";
import { Composer } from "@/components/composer";
import { Messages } from "@/components/messages";
import { IconButton, LinkButton } from "@/components/parts";
import { Live, Nothing, View } from "@/components/view";
import { useAddress } from "@/lib/address";
import { useFound } from "@/lib/use-found";

const PAGE = 100;

/** A channel's messages, those of every channel under a prefix ("www/"), or everyone's latest. */
export function Stream({ channel }: { channel?: string }) {
  const { channels } = useBoard();
  const [{ find }, change] = useAddress();
  const [pages, setPages] = useState(1);
  const [filtering, setFiltering] = useState(false);

  const isPrefix = channel?.endsWith("/") ?? false;
  const wanted = channel === undefined ? [] : channels.filter(({ data }) => (isPrefix ? data.name.startsWith(channel) : data.name === channel));
  const only = isPrefix ? undefined : wanted[0]?.data;
  const scopes = channel === undefined ? [undefined] : wanted.map(({ id }) => ({ channel: { $eq: id } }));
  const limit = Math.min(1000, pages * PAGE);
  const latest = useLiveAll<MessageDoc>(scopes.map((where) => ({ collection: "messages", where, orderBy: [{ field: "sort", dir: "desc" }], limit })));
  const records = [...latest.records].sort((a, b) => (a.data.sort < b.data.sort ? -1 : 1));
  const found = useFound(find, channel, records.at(-1)?.id);

  const shown = find ? (found?.records ?? []) : records;
  // A channel nobody has posted in is not there yet, and there is nothing to follow.
  const status = find || scopes.length === 0 ? "live" : latest.status;
  const nothing = () => {
    if (find) return found ? (found.error ?? "nothing matches") : "looking…";
    return latest.error?.message ?? (status === "live" ? "nothing here yet: start a thread below" : status);
  };

  return (
    <View
      label={channel ? `#${channel}` : "Activity"}
      title={channel ? `#${channel}` : "activity"}
      about={channel ? only?.description : "the latest across every channel"}
      actions={
        <>
          {only && <ChannelMenu channel={only} />}
          <IconButton
            label="Filter"
            aria-pressed={filtering || Boolean(find)}
            onClick={() => {
              setFiltering(!filtering && !find);
              if (find) change({ find: undefined });
            }}
          >
            <ListFilter />
          </IconButton>
          <Live status={status} />
        </>
      }
    >
      {(filtering || find) && <Find find={find} onFind={(words) => change({ find: words || undefined }, { replace: true })} />}
      {shown.length > 0 ? (
        <Messages records={shown}>
          {!find && latest.truncated && (
            <LinkButton className="self-center p-2" onClick={() => setPages(pages + 1)}>
              show older
            </LinkButton>
          )}
        </Messages>
      ) : (
        <Nothing>{nothing()}</Nothing>
      )}
      <Composer channel={isPrefix ? undefined : channel} />
    </View>
  );
}

/** The words to find. The address follows what is typed, and is a moment behind it, so the field keeps the text itself while you type. */
function Find({ find = "", onFind }: { find: string | undefined; onFind(words: string): void }) {
  const [typed, setTyped] = useState<string | null>(null);
  return (
    <input
      className="h-9.5 flex-none animate-fade border-b border-border px-5 outline-none placeholder:text-muted-foreground"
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
