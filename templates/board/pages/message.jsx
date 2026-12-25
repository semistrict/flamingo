import { useState } from "react";
import { Button, RelativeTime, Textarea } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { MessageActions } from "./message-actions.jsx";
import { MessageText } from "./message-text.jsx";
import { Avatar, Icon, LineForm, LinkButton } from "./parts.jsx";
import { count, EMOJI, parseLabels, writeLabels } from "./words.js";

/** One message. In a thread's pane (`inThread`) its channel and replies go without saying. */
export function Message({ record: { id, data }, inThread }) {
  const { nameOf, go, route } = useBoard();
  const [form, setForm] = useState(null);
  const channel = nameOf(data.channel);
  const isRoot = data.root === id;
  const open = () => go({ thread: data.root });
  const replies = isRoot && !inThread && data.replies > 0 && <LinkButton className="link replies" onClick={open}>{count(data.replies, "reply", "replies")}</LinkButton>;

  if (data.deletedAt) {
    return (
      <article className="message" data-message={id}>
        <Avatar name="–" />
        <div className="body muted">
          deleted by {data.author.name} {replies && <>· {replies}</>}
        </div>
      </article>
    );
  }
  return (
    <article className={route.thread === data.root && !inThread ? "message open" : "message"} data-message={id}>
      <Avatar name={data.author.name} />
      <div className="body">
        <header>
          <strong>{data.author.name}</strong>
          {!inThread && (
            <span className="muted">
              {isRoot ? "in" : "replied in"} <LinkButton onClick={() => go({ channel, view: null })}>#{channel}</LinkButton>
            </span>
          )}
          <RelativeTime className="muted" at={data.at} />
          {data.editedAt && <span className="muted" title={`revision ${data.revision}`}>edited</span>}
          {data.schedule && <span className="muted" title="sent on a schedule"><Icon name="clock" /></span>}
        </header>
        {form === "edit" ? <Editor id={id} data={data} onClose={() => setForm(null)} /> : <MessageText>{data.text}</MessageText>}
        <Attachments files={data.attachments} />
        <div className="chips">
          {data.task && <button type="button" className={`chip state-${data.task}`} onClick={open}>{data.task}</button>}
          {Object.entries(data.labels).map(([key, value]) => (
            <button type="button" key={key} className="chip" title="find what has this label" onClick={() => go({ find: `${key}=${value}` })}>
              {key}={value}
            </button>
          ))}
          <Reactions id={id} reactions={data.reactions} />
          {replies}
        </div>
        {form === "label" && <LabelForm id={id} labels={data.labels} onClose={() => setForm(null)} />}
      </div>
      <MessageActions id={id} data={data} onOpen={inThread ? null : open} onForm={setForm} />
    </article>
  );
}

function Reactions({ id, reactions }) {
  const { act, board, me } = useBoard();
  return Object.entries(reactions).map(([emoji, who]) => {
    const mine = who.includes(me.key);
    const toggle = () => act(() => (mine ? board.message(id).unreact(emoji) : board.message(id).react(emoji)));
    return (
      <button type="button" key={emoji} className="chip" aria-pressed={mine} title={`${emoji}: ${who.join(", ")}`} onClick={toggle}>
        {EMOJI[emoji] ?? `:${emoji}:`} {who.length}
      </button>
    );
  });
}

function Editor({ id, data, onClose }) {
  const { act, board } = useBoard();
  const [text, setText] = useState(data.text);
  // The revision you started from: someone else's edit meanwhile is not overwritten.
  const [ifRevision] = useState(data.revision);
  const save = async (event) => {
    event.preventDefault();
    if (await act(() => board.message(id).edit(text, { ifRevision }))) onClose();
  };
  const onKeyDown = (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) save(event);
  };
  return (
    <form className="editor" onSubmit={save}>
      <Textarea autoFocus aria-label="Edit message" value={text} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} />
      <div className="row">
        <Button size="sm" variant="primary">Save</Button>
        <Button size="sm" variant="ghost" type="button" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  );
}

function LabelForm({ id, labels, onClose }) {
  const { act, board } = useBoard();
  const save = (text) => {
    const next = parseLabels(text);
    const removed = Object.fromEntries(Object.keys(labels).filter((key) => !(key in next)).map((key) => [key, null]));
    return act(() => board.message(id).label({ ...removed, ...next }));
  };
  return <LineForm label="Labels" placeholder="status=open area=ui" value={writeLabels(labels)} button="Save" onSave={save} onClose={onClose} />;
}

function Attachments({ files }) {
  if (files.length === 0) return null;
  return (
    <div className="files">
      {files.map((file, i) =>
        file.mimeType?.startsWith("image/") ? (
          <a key={i} href={file.url} target="_blank" rel="noopener">
            <img src={file.url} alt={`Attachment ${i + 1}`} loading="lazy" />
          </a>
        ) : (
          <a key={i} className="chip" href={file.url} target="_blank" rel="noopener" download>
            file {i + 1} · {Math.ceil((file.sizeBytes ?? 0) / 1024)} KB
          </a>
        ),
      )}
    </div>
  );
}
