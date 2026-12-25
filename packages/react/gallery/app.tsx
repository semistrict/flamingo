/** Every component of `flamingo/react` and the packages beside it, to look at and to use by keyboard. */
import { useState } from "react";
import { Charts } from "./charts.tsx";
import { Data } from "./data.tsx";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Code,
  confirm,
  Diagram,
  Dialog,
  Empty,
  Field,
  Input,
  Kbd,
  Markdown,
  Menu,
  Page,
  Popover,
  RelativeTime,
  Row,
  Select,
  Sheet,
  Skeleton,
  Stack,
  Stat,
  Switch,
  Table,
  Tabs,
  Textarea,
  toast,
  Tooltip,
  useAction,
  useLive,
} from "../src/index.ts";
import { DIAGRAMS, MARKDOWN, SOURCE } from "./samples.ts";
import { Sorting } from "./sorting.tsx";
import { Writing } from "./writing.tsx";

const PEOPLE = [
  { value: null, label: "Anyone" },
  { value: "ada", label: "Ada Lovelace" },
  { value: "bob", label: "Bob, with a name so long that it does not fit beside anything" },
  { value: "eve", label: "Eve (away)", disabled: true },
];

const VARIANTS = ["neutral", "primary", "success", "warning", "info", "destructive"] as const;
const dots = <span aria-hidden="true">•••</span>;

export function App() {
  return (
    <Page>
      <title>flamingo/react</title>
      <Stack gap="lg">
        <Row between>
          <h1 style={{ margin: 0 }}>flamingo/react</h1>
          <a href="/tasks/42">Task 42</a>
        </Row>
        <Numbers />
        <Charts />
        <Data />
        <Writing />
        <Sorting />
        <Buttons />
        <Form />
        <Popups />
        <Tasks />
        <Rich />
      </Stack>
    </Page>
  );
}

function Numbers() {
  return (
    <div className="fl-grid">
      <Stat label="Open tasks" value={128} delta="12 more than last week" />
      <Stat label="Uptime" value="99.98%" delta={<Badge variant="success">Healthy</Badge>} />
      <Card>A plain card.</Card>
    </div>
  );
}

function Buttons() {
  const [on, setOn] = useState(true);
  const slow = useAction(() => new Promise((resolve) => setTimeout(resolve, 600)), { success: "Done" });
  const broken = useAction(async () => {
    throw new Error("The printer is on fire.");
  });
  return (
    <Card title="Buttons and badges" description="Every variant and size" actions={<Button size="sm">Edit</Button>} footer={<Button variant="primary">Save</Button>}>
      <Stack>
        <Row gap="sm">
          <Button>Default</Button>
          <Button variant="primary">Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="destructive">Destructive</Button>
          <Button disabled>Disabled</Button>
        </Row>
        <Row gap="sm">
          <Button size="sm" icon={dots}>
            Small
          </Button>
          <Button size="lg">Large</Button>
          <Button icon={dots} label="More" />
          <Button aria-pressed={on} onClick={() => setOn(!on)}>
            Filter
          </Button>
          <Button onClick={slow.run} disabled={slow.pending}>
            {slow.pending ? "Working…" : "Slow action"}
          </Button>
          <Button onClick={broken.run}>Broken action</Button>
        </Row>
        <Row gap="xs">
          {VARIANTS.map((variant) => (
            <Badge key={variant} variant={variant}>
              {variant}
            </Badge>
          ))}
          <Kbd>⌘</Kbd>
          <Kbd>K</Kbd>
          <RelativeTime at={Date.now() - 180_000} />
        </Row>
      </Stack>
    </Card>
  );
}

function Form() {
  const [title, setTitle] = useState("");
  const [who, setWho] = useState<string | null>(null);
  const [loud, setLoud] = useState(true);
  const [done, setDone] = useState(false);
  return (
    <Card title="Controls">
      <Stack>
        <Field label="Title" hint="A few words">
          <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Paint the fence" />
        </Field>
        <Field label="Slug" error="Another task has this slug.">
          <Input defaultValue="paint" />
        </Field>
        <Field label="Photo">
          <Input type="file" accept="image/*" />
        </Field>
        <Field label="Notes">
          <Textarea placeholder="What there is to know" />
        </Field>
        <Field label="Assignee">
          <Select value={who} onChange={setWho} options={PEOPLE} />
        </Field>
        <Row>
          <Select aria-label="Small" size="sm" value={who} onChange={setWho} options={PEOPLE} />
          <Select aria-label="Unset" value="" onChange={() => {}} options={[{ value: "a", label: "A" }]} placeholder="Choose a letter" />
          <Input size="sm" aria-label="Search" placeholder="Search" style={{ width: 140 }} />
        </Row>
        <Row>
          <Switch checked={loud} onChange={setLoud}>
            Loud
          </Switch>
          <Checkbox checked={done} onChange={setDone}>
            Done
          </Checkbox>
          <Checkbox checked onChange={() => {}} disabled>
            Fixed
          </Checkbox>
        </Row>
        <output data-testid="state">{JSON.stringify({ who, loud, done })}</output>
      </Stack>
    </Card>
  );
}

function Popups() {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState(false);
  const [name, setName] = useState("");
  const [last, setLast] = useState("nothing");
  const close = () => setOpen(false);
  return (
    <Card title="Popups">
      <Stack>
        <Row gap="sm">
          <Menu
            trigger={<Button>Menu</Button>}
            items={[
              { label: "Rename", icon: "✎", shortcut: "R", onSelect: () => setLast("rename") },
              { label: "Move", disabled: true, onSelect: () => {} },
              "separator",
              { label: "Delete", destructive: true, onSelect: () => setLast("delete") },
            ]}
          />
          <Popover trigger={<Button>Popover</Button>} aria-label="Filter">
            {(done) => (
              <Stack gap="sm">
                <Field label="Text">
                  <Input />
                </Field>
                <Button size="sm" onClick={done}>
                  Apply
                </Button>
              </Stack>
            )}
          </Popover>
          <Tooltip content="A few words about it">
            <Button icon={dots} label="With a tooltip" />
          </Tooltip>
          <Button onClick={() => setOpen(true)}>Dialog</Button>
          <Button onClick={() => setDetails(true)}>Sheet</Button>
          <Button onClick={async () => setLast(`confirmed: ${await confirm({ title: "Delete the task?", description: "Its comments go with it. This cannot be undone.", confirmText: "Delete", destructive: true })}`)}>
            Confirm
          </Button>
          <Button onClick={() => VARIANTS.length && toast({ title: "Heads up", description: "The build is slower than it was yesterday.", variant: "warning" })}>Toast</Button>
        </Row>
        <output data-testid="last">{last}</output>
        <Tabs
          aria-label="View"
          tabs={[
            { value: "list", label: "List", content: "The list" },
            { value: "board", label: "Board", content: "The board" },
            { value: "log", label: "Log", content: "The log", disabled: true },
          ]}
        />
      </Stack>
      <Dialog
        open={open}
        onClose={close}
        title="New task"
        description="It starts as open, and yours."
        onSubmit={() => {
          setLast(`submitted ${name}`);
          close();
        }}
        footer={
          <>
            <Button type="button" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary">Add task</Button>
          </>
        }
      >
        <Stack>
          <Field label="Name">
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label="Who">
            <Select value="ada" onChange={() => {}} options={PEOPLE} />
          </Field>
        </Stack>
      </Dialog>
      <Sheet open={details} onClose={() => setDetails(false)} title="Paint the fence" description="Opened two hours ago" footer={<Button variant="primary">Finish</Button>}>
        <Stack>
          {["Buy paint", "Sand the wood", "First coat", "Second coat"].map((step) => (
            <Checkbox key={step} checked={step === "Buy paint"} onChange={() => {}}>
              {step}
            </Checkbox>
          ))}
          <Field label="Comment">
            <Textarea placeholder="Anything to say?" />
          </Field>
        </Stack>
      </Sheet>
    </Card>
  );
}

function Tasks() {
  const tasks = useLive<{ title: string }>("tasks");
  return (
    <Stack>
      <Table>
        <thead>
          <tr>
            <th>Task</th>
            <th>Created by</th>
            <th>Last change</th>
            <th>State</th>
          </tr>
        </thead>
        <tbody>
          {tasks.records.map((task) => (
            <tr key={task.id}>
              <td>{task.data.title}</td>
              <td>Ada Lovelace</td>
              <td>Two hours ago</td>
              <td>
                <Badge variant="info">Open</Badge>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Skeleton height={20} />
      <Empty>
        No comments yet.
        <Button size="sm">Write the first</Button>
      </Empty>
    </Stack>
  );
}

function Rich() {
  return (
    <>
      <Card title="Markdown">
        <Markdown inline={[{ match: /@(\w+)/, render: ([, name]) => <Badge variant="primary">{name}</Badge> }]}>{MARKDOWN}</Markdown>
      </Card>
      <Card title="Code">
        <Stack>
          <Code file="tasks.ts" mark="2,4-5">
            {SOURCE}
          </Code>
          <Code lang="rules">{"match /tasks/{id} {\n  allow read: if request.auth != null; // everyone here\n}"}</Code>
        </Stack>
      </Card>
      {Object.entries(DIAGRAMS).map(([name, source]) => (
        <Card key={name} title={name}>
          <Diagram aria-label={name}>{source}</Diagram>
        </Card>
      ))}
    </>
  );
}
