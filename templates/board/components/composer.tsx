import { useId, useRef, useState, type ComponentProps, type FormEvent, type KeyboardEvent } from "react";
import { Asset, Button, toast, useAction } from "flamingo/react";
import Clock from "flamingo/icons/clock";
import ListChecks from "flamingo/icons/list-checks";
import Paperclip from "flamingo/icons/paperclip";
import Tag from "flamingo/icons/tag";
import { useBoard } from "@/components/board";
import { chip, IconButton } from "@/components/parts";
import { withoutCode } from "@/lib/refusals";
import { parseLabels, parseWhen } from "@/lib/words";

/** `null` for what the message does not have. */
interface Draft {
  text: string;
  files: File[];
  labels: string | null;
  /** Whom it is a task for, or "" for anyone. */
  task: string | null;
  when: string | null;
}
const NOTHING: Draft = { text: "", files: [], labels: null, task: null, when: null };

/** Write a message: to `thread` (a reply), to `channel`, or to a channel you name. */
export function Composer({ channel, thread }: { channel?: string; thread?: string }) {
  const { board, db, channels, people } = useBoard();
  const [to, setTo] = useState("");
  const [draft, setDraft] = useState(NOTHING);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const ids = useId();
  const { text, files, labels, task, when } = draft;
  const change = (changes: Partial<Draft>) => setDraft({ ...draft, ...changes });

  const actors = people.flatMap(({ data }) => [data.handle, ...data.profiles.map((profile) => `${data.handle}/${profile}`)]);
  const typed = /(?:^|\s)@([a-z0-9/_-]*)$/.exec(text)?.[1];
  const suggested = typed === undefined ? [] : actors.filter((key) => key.startsWith(typed) && key !== typed).slice(0, 6);
  const complete = (key: string) => {
    change({ text: `${text.replace(/[a-z0-9/_-]*$/, "")}${key} ` });
    input.current?.focus();
  };

  const post = async () => {
    const options = { labels: parseLabels(labels ?? "") };
    if (when !== null) {
      if (files.length || task !== null) throw new Error("A scheduled post has text and labels only");
      const target = thread ? board.message(thread) : board.channel(channel ?? to);
      await target.schedule(text, parseWhen(when.trim()), options);
      toast.success("Scheduled", { description: "It is under tasks until it is sent." });
      return;
    }
    const attachments = await Promise.all(files.map((file) => db.uploadAsset(Asset.fromFile(file))));
    const full = { ...options, attachments };
    if (thread) await board.message(thread).reply(text, full);
    else if (task === null) await board.channel(channel ?? to).post(text, full);
    else await board.channel(channel ?? to).addTask(text, { ...full, ...(task.trim() ? { assignee: task.trim().replace(/^@/, "") } : {}) });
  };
  const sending = useAction(() => withoutCode(post));
  const ready = text.trim() !== "" && (thread || channel || to.trim()) && !sending.pending;
  const send = async (event: FormEvent | KeyboardEvent) => {
    event.preventDefault();
    if (!ready || !(await sending.run())) return;
    setDraft(NOTHING);
    // The post shows live before its reply arrives, so the reader may have moved on, and this box with them.
    input.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && suggested[0]) {
      event.preventDefault();
      complete(suggested[0]);
    } else if (event.key === "Enter" && !event.shiftKey) send(event);
  };
  const toggle = (name: "labels" | "task" | "when") => ({ "aria-pressed": draft[name] !== null, onClick: () => change({ [name]: draft[name] === null ? "" : null }) });

  return (
    <form className="mx-5 mt-2 mb-5 flex-none border-2 border-dashed border-border p-2.5 transition-colors focus-within:border-ring" aria-label={thread ? "Reply" : "New thread"} onSubmit={send}>
      {!thread && !channel && (
        <label className="mb-1.5 flex max-w-80 items-center gap-0.5 bg-muted px-2 py-1.25">
          <span className="text-muted-foreground">#</span>
          <input
            className="min-w-0 flex-1 outline-none placeholder:text-muted-foreground"
            value={to}
            placeholder="channel"
            aria-label="Channel"
            list={`${ids}channels`}
            onChange={(event) => setTo(event.target.value)}
          />
        </label>
      )}
      <textarea
        ref={input}
        className="field-sizing-content block max-h-60 min-h-13 w-full resize-none p-1.5 leading-normal outline-none placeholder:text-muted-foreground"
        value={text}
        placeholder={thread ? "reply to thread…" : "start a thread…"}
        aria-label={thread ? "Reply to thread" : "Start a thread"}
        onChange={(event) => change({ text: event.target.value })}
        onKeyDown={onKeyDown}
      />
      <Chips>
        {suggested.map((key) => (
          <button type="button" key={key} className={chip()} onClick={() => complete(key)}>
            @{key}
          </button>
        ))}
      </Chips>
      <Chips>
        {files.map((file, i) => (
          <button type="button" key={i} className={chip()} title="remove" onClick={() => change({ files: files.filter((other) => other !== file) })}>
            {file.name} ×
          </button>
        ))}
      </Chips>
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
          change({ files: [...files, ...(event.target.files ?? [])].slice(0, 10) });
          event.target.value = "";
        }}
      />
      <div className="mt-2 flex items-center gap-1">
        <IconButton label="Attach files" onClick={() => picker.current?.click()}>
          <Paperclip />
        </IconButton>
        <IconButton label="Add labels" {...toggle("labels")}>
          <Tag />
        </IconButton>
        {!thread && (
          <IconButton label="Make it a task" {...toggle("task")}>
            <ListChecks />
          </IconButton>
        )}
        <IconButton label="Send later" {...toggle("when")}>
          <Clock />
        </IconButton>
        <span className="flex-1 truncate px-2.5 text-right text-xs text-muted-foreground max-md:invisible">{!thread && "enter to send · shift+enter for a new line"}</span>
        <Button size="sm" disabled={!ready}>
          {sending.pending ? "sending" : "send"}
        </Button>
      </div>
    </form>
  );
}

const Chips = (props: ComponentProps<"div">) => <div className="flex flex-wrap gap-1.5 empty:hidden" {...props} />;

interface OptionProps {
  label: string;
  placeholder: string;
  list?: string;
  value: string | null;
  onChange(value: string): void;
}

/** A line below the text for something the message has, while it has it. */
function Option({ label, value, onChange, ...props }: OptionProps) {
  if (value === null) return null;
  return (
    <label className="mt-1.5 flex animate-fade items-center gap-2 bg-muted px-2 py-1.25">
      <span className="whitespace-nowrap text-muted-foreground">{label}</span>
      <input {...props} className="min-w-0 flex-1 outline-none placeholder:text-muted-foreground" autoFocus value={value} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}
