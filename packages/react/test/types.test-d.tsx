/** What must compile, and what must not: as the sources by `pnpm typecheck`, and as the published types by `build.test.ts`. */
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Tabs, TabsList, TabsTrigger, toast, useEnv, useLive, usePresence, useSite } from "flamingo/react";

interface Task {
  title: string;
  done: boolean;
}
type State = "open" | "done";
const NAMES: Record<State, string> = { open: "Open", done: "Done" };
const Items = <><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="open">Open</SelectItem></SelectContent></>;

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
  return (
    <>
      <Select value={who} onValueChange={setWho}>{Items}</Select>
      <Select value={state} onValueChange={setState}>{Items}</Select>
      <Select value={state} onValueChange={(value) => toast(NAMES[value])}>{Items}</Select>
      <Select value={size} onValueChange={(value) => setSize(value * 2)}>{Items}</Select>
      <Select defaultValue="open" onValueChange={(value) => value === "done" && setWho(value)}>{Items}</Select>
      <Tabs value={state} onValueChange={setState}><TabsList><TabsTrigger value="open">Open</TabsTrigger></TabsList></Tabs>
      {/* @ts-expect-error the items of a select of numbers are numbers */}
      <Select value={size} onValueChange={setSize} items={[{ value: "ten", label: "Ten" }]}>{Items}</Select>
      {/* @ts-expect-error a state that is not one of them */}
      <Select value={size} onValueChange={(value) => toast(NAMES[value])}>{Items}</Select>
      {title} {String(typing)} {String(TRACKER)} {String(read)}
    </>
  );
}
