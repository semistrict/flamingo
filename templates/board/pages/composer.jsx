import { useId, useRef, useState } from "react";
import { Asset, toast, useAction } from "flamingo/react";
import { useBoard } from "./board.jsx";
import { IconButton } from "./parts.jsx";
import { withoutCode } from "./refusals.js";
import { parseLabels, parseWhen } from "./words.js";

/** `null` for what the message does not have. */
const NOTHING = { text: "", files: [], labels: null, task: null, when: null };

/** Write a message: to `thread` (a reply), to `channel`, or to a channel you name. */
export function Composer({ channel, thread }) {
  const { board, db, channels, people } = useBoard();
  const [to, setTo] = useState("");
  const [draft, setDraft] = useState(NOTHING);
  const input = useRef(null);
  const picker = useRef(null);
  const ids = useId();
  const { text, files, labels, task, when } = draft;
  const change = (changes) => setDraft({ ...draft, ...changes });

  const actors = people.flatMap(({ data }) => [data.handle, ...data.profiles.map((profile) => `${data.handle}/${profile}`)]);
  const typed = /(?:^|\s)@([a-z0-9/_-]*)$/.exec(text)?.[1];
  const suggested = typed === undefined ? [] : actors.filter((key) => key.startsWith(typed) && key !== typed).slice(0, 6);
  const complete = (key) => {
    change({ text: `${text.slice(0, text.length - typed.length)}${key} ` });
    input.current.focus();
  };

  const post = async () => {
    const target = thread ? board.message(thread) : board.channel(channel ?? to);
    const options = { labels: parseLabels(labels ?? "") };
    if (when !== null) {
      if (files.length || task !== null) throw new Error("A scheduled post has text and labels only");
      await target.schedule(text, parseWhen(when.trim()), options);
      toast.success("Scheduled", { description: "It is under tasks until it is sent." });
      return;
    }
    options.attachments = await Promise.all(files.map((file) => db.uploadAsset(Asset.fromFile(file))));
    if (thread) await target.reply(text, options);
    else if (task === null) await target.post(text, options);
    else await target.addTask(text, { ...options, ...(task.trim() ? { assignee: task.trim().replace(/^@/, "") } : {}) });
  };
  const sending = useAction(() => withoutCode(post));
  const ready = text.trim() && (thread || channel || to.trim()) && !sending.pending;
  const send = async (event) => {
    event.preventDefault();
    if (!ready || !(await sending.run())) return;
    setDraft(NOTHING);
    // The post shows live before its reply arrives, so the reader may have moved on, and this box with them.
    input.current?.focus();
  };

  const onKeyDown = (event) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && suggested.length) {
      event.preventDefault();
      complete(suggested[0]);
    } else if (event.key === "Enter" && !event.shiftKey) send(event);
  };
  const toggle = (name) => ({ "aria-pressed": draft[name] !== null, onClick: () => change({ [name]: draft[name] === null ? "" : null }) });

  return (
    <form className="composer" aria-label={thread ? "Reply" : "New thread"} onSubmit={send}>
      {!thread && !channel && (
        <label className="option to">
          <span>#</span>
          <input value={to} placeholder="channel" aria-label="Channel" list={`${ids}channels`} onChange={(event) => setTo(event.target.value)} />
        </label>
      )}
      <textarea
        ref={input}
        rows="2"
        value={text}
        placeholder={thread ? "reply to thread…" : "start a thread…"}
        aria-label={thread ? "Reply to thread" : "Start a thread"}
        onChange={(event) => change({ text: event.target.value })}
        onKeyDown={onKeyDown}
      />
      {suggested.length > 0 && (
        <div className="chips">
          {suggested.map((key) => (
            <button type="button" key={key} className="chip" onClick={() => complete(key)}>@{key}</button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="chips">
          {files.map((file, i) => (
            <button type="button" key={i} className="chip" title="remove" onClick={() => change({ files: files.filter((other) => other !== file) })}>{file.name} ×</button>
          ))}
        </div>
      )}
      <Option label="labels" placeholder="status=open area=ui" value={labels} onChange={(labels) => change({ labels })} />
      <Option label="task for" placeholder="anyone" list={`${ids}actors`} value={task} onChange={(task) => change({ task })} />
      <Option label="send" placeholder="10m, every 1d x5, or 2027-01-04 09:00" value={when} onChange={(when) => change({ when })} />
      <datalist id={`${ids}channels`}>{channels.map(({ id, data }) => <option key={id} value={data.name} />)}</datalist>
      <datalist id={`${ids}actors`}>{actors.map((key) => <option key={key} value={key} />)}</datalist>
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          change({ files: [...files, ...event.target.files].slice(0, 10) });
          event.target.value = "";
        }}
      />
      <div className="tools">
        <IconButton icon="attach" label="Attach files" onClick={() => picker.current.click()} />
        <IconButton icon="label" label="Add labels" {...toggle("labels")} />
        {!thread && <IconButton icon="task" label="Make it a task" {...toggle("task")} />}
        <IconButton icon="clock" label="Send later" {...toggle("when")} />
        <span className="hint muted">enter to send · shift+enter for a new line</span>
        <button className="send" disabled={!ready}>{sending.pending ? "sending" : "send"}</button>
      </div>
    </form>
  );
}

/** A line below the text for something the message has, while it has it. */
function Option({ label, value, onChange, ...props }) {
  if (value === null) return null;
  return (
    <label className="option">
      <span>{label}</span>
      <input {...props} autoFocus value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}
