import { useState, type FormEvent, type KeyboardEvent } from "react";
import { Button, RelativeTime, Textarea } from "flamingo/react";
import { Link, useParams } from "flamingo/router";
import Clock from "flamingo/icons/clock";
import type { MessageDoc } from "@/bindings/board";
import { useBoard } from "@/components/board";
import { MessageActions } from "@/components/message-actions";
import { MessageText } from "@/components/message-text";
import { Avatar, chip, LineForm, stateChip, ThreadLink } from "@/components/parts";
import { useAddress } from "@/lib/address";
import type { Message as MessageRecord } from "@/lib/records";
import { count, EMOJI, parseLabels, writeLabels } from "@/lib/words";

/** One message. In a thread's pane (`inThread`) its channel and replies go without saying. */
export function Message({ record, inThread }: { record: MessageRecord; inThread: boolean }) {
  const { id, data } = record;
  const { nameOf } = useBoard();
  const [{ thread }, change] = useAddress();
  const { channel: shown } = useParams({ strict: false });
  const [form, setForm] = useState<"label" | "edit" | null>(null);
  const close = () => setForm(null);
  const channel = nameOf(data.channel);
  const isRoot = data.root === id;
  const isOpen = thread === data.root && !inThread;
  const replies = isRoot && !inThread && data.replies > 0 && (
    <ThreadLink className="text-muted-foreground hover:underline" id={data.root}>
      {count(data.replies, "reply", "replies")}
    </ThreadLink>
  );

  return (
    <article className={`group/message relative -mx-3 flex gap-3 px-3 py-1.75 transition-colors focus-within:bg-muted/45 hover:bg-muted/45 ${isOpen ? "bg-muted/45" : ""}`} data-message={id}>
      <Avatar name={data.deletedAt ? "–" : data.author.name} />
      {data.deletedAt ? (
        <div className="text-muted-foreground">
          deleted by {data.author.name} {replies && <>· {replies}</>}
        </div>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <header className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-muted-foreground">
              <strong className="text-foreground">{data.author.name}</strong>
              {!inThread && (
                <span>
                  {isRoot ? "in" : "replied in"}{" "}
                  <Link className="text-foreground hover:underline" to="/channels/$channel" params={{ channel }}>
                    #{channel}
                  </Link>
                </span>
              )}
              <RelativeTime at={data.at} />
              {data.editedAt && <span title={`revision ${data.revision}`}>edited</span>}
              {data.schedule && (
                <span title="sent on a schedule">
                  <Clock />
                </span>
              )}
            </header>
            {form === "edit" ? <Editor id={id} data={data} onClose={close} /> : <MessageText>{data.text}</MessageText>}
            <Attachments files={data.attachments} />
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden">
              {data.task && (
                <ThreadLink className={stateChip(data.task)} id={data.root}>
                  {data.task}
                </ThreadLink>
              )}
              {Object.entries(data.labels).map(([key, value]) => (
                <Link key={key} className={chip()} title="find what has this label" to={shown ? "." : "/"} search={{ find: `${key}=${value}` }}>
                  {key}={value}
                </Link>
              ))}
              <Reactions id={id} reactions={data.reactions} />
              {replies}
            </div>
            {form === "label" && <LabelForm id={id} labels={data.labels} onClose={close} />}
          </div>
          <MessageActions message={record} onOpen={inThread ? undefined : () => change({ thread: data.root })} onForm={setForm} />
        </>
      )}
    </article>
  );
}

function Reactions({ id, reactions }: { id: string; reactions: MessageDoc["reactions"] }) {
  const { act, board, me } = useBoard();
  return Object.entries(reactions).map(([emoji, who]) => {
    const mine = who.includes(me.key);
    const toggle = () => act(() => (mine ? board.message(id).unreact(emoji) : board.message(id).react(emoji)));
    return (
      <button type="button" key={emoji} className={chip()} aria-pressed={mine} title={`${emoji}: ${who.join(", ")}`} onClick={toggle}>
        {EMOJI[emoji] ?? `:${emoji}:`} {who.length}
      </button>
    );
  });
}

function Editor({ id, data, onClose }: { id: string; data: MessageDoc; onClose(): void }) {
  const { act, board } = useBoard();
  const [text, setText] = useState(data.text);
  // The revision you started from: someone else's edit meanwhile is not overwritten.
  const [ifRevision] = useState(data.revision);
  const save = async (event: FormEvent | KeyboardEvent) => {
    event.preventDefault();
    if (await act(() => board.message(id).edit(text, { ifRevision }))) onClose();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) save(event);
  };
  return (
    <form className="mt-1.5" onSubmit={save}>
      <Textarea className="mb-1.5 min-h-18 w-full" autoFocus aria-label="Edit message" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} />
      <div className="flex gap-2">
        <Button size="sm">Save</Button>
        <Button size="sm" variant="ghost" type="button" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function LabelForm({ id, labels, onClose }: { id: string; labels: MessageDoc["labels"]; onClose(): void }) {
  const { act, board } = useBoard();
  const save = (text: string) => {
    const next = parseLabels(text);
    const removed = Object.fromEntries(Object.keys(labels).filter((key) => !(key in next)).map((key) => [key, null]));
    return act(() => board.message(id).label({ ...removed, ...next }));
  };
  return <LineForm label="Labels" placeholder="status=open area=ui" value={writeLabels(labels)} button="Save" onSave={save} onClose={onClose} />;
}

/** A file, with what Flamingo adds to it when it is read. */
interface File {
  $asset: string;
  url?: string;
  mimeType?: string;
  sizeBytes?: number;
}

function Attachments({ files }: { files: File[] }) {
  if (files.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-2">
      {files.map(({ url, mimeType, sizeBytes = 0 }, i) =>
        mimeType?.startsWith("image/") ? (
          <a key={i} href={url} target="_blank" rel="noopener">
            <img className="max-h-45 max-w-65 border border-border" src={url} alt={`Attachment ${i + 1}`} loading="lazy" />
          </a>
        ) : (
          <a key={i} className={chip()} href={url} target="_blank" rel="noopener" download>
            file {i + 1} · {Math.ceil(sizeBytes / 1024)} KB
          </a>
        ),
      )}
    </div>
  );
}
