/** Checked by `pnpm typecheck`: what must compile, and what must not. */
import { useState } from "react";
import { Select, Tabs, useEnv, useLive, usePresence, useSite, type MenuItem } from "../src/index.ts";

interface Task {
  title: string;
  done: boolean;
}
type State = "open" | "done";
const STATES = [{ value: "open", label: "Open" }, { value: "done", label: "Done" }] as const;

export function Uses() {
  const [who, setWho] = useState<string | null>(null);
  const [state, setState] = useState<State>("open");
  const [size, setSize] = useState(10);
  // An interface is a type of data, too.
  const title: string | undefined = useLive<Task>("tasks").records[0]?.data.title;
  const { db } = useSite();
  const read = async (): Promise<string | undefined> => (await db.collection<Task>("tasks").get("1"))?.data.title;
  const typing: boolean | undefined = usePresence<{ typing: boolean }>("room").others[0]?.state.typing;
  const { TRACKER } = useEnv<{ TRACKER: { count(): number } }>();
  const items: (MenuItem | false)[] = [who !== null && { label: "Clear", onSelect: () => setWho(null) }];
  return (
    <>
      <Select value={who} onChange={setWho} options={[{ value: null, label: "Anyone" }, { value: "ada", label: "Ada" }]} />
      <Select value={state} onChange={setState} options={STATES} />
      <Select value={size} onChange={setSize} options={[10, 20].map((value) => ({ value, label: `${value} rows` }))} />
      <Tabs value={state} onChange={setState} tabs={[{ value: "open", label: "Open" }, { value: "done", label: "Done" }]} />
      {/* @ts-expect-error the state takes numbers */}
      <Select value={size} onChange={setSize} options={[{ value: "ten", label: "Ten" }]} />
      {title} {String(typing)} {String(TRACKER)} {String(read)} {items.length}
    </>
  );
}
