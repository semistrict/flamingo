/** Every component of `flamingo/react` and the packages beside it, to look at and to use by keyboard. */
import { useState, type FormEvent } from "react";
import { Charts } from "./charts.tsx";
import { Data } from "./data.tsx";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Code,
  confirm,
  Diagram,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  Input,
  Kbd,
  KbdGroup,
  Label,
  Markdown,
  Page,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
  RelativeTime,
  Row,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Separator,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Skeleton,
  Stack,
  Stat,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useAction,
  useLive,
} from "../src/index.ts";
import { Flamingo } from "./flamingo.tsx";
import { DIAGRAMS, MARKDOWN, SOURCE } from "./samples.ts";
import { Sorting } from "./sorting.tsx";
import { Writing } from "./writing.tsx";

const PEOPLE = [
  { value: null, label: "Anyone" },
  { value: "ada", label: "Ada Lovelace" },
  { value: "bob", label: "Bob, with a name so long that it does not fit beside anything" },
  { value: "eve", label: "Eve (away)", disabled: true },
];

const BUTTONS = ["default", "outline", "secondary", "ghost", "destructive", "link"] as const;
const BADGES = ["default", "secondary", "outline", "success", "warning", "info", "destructive", "ghost", "link"] as const;
const SIDES = ["top", "right", "bottom", "left"] as const;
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
        <Flamingo />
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
    <Card>
      <CardHeader>
        <CardTitle>Buttons and badges</CardTitle>
        <CardDescription>Every variant and size</CardDescription>
        <CardAction>
          <Button variant="outline" size="sm">Edit</Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <Stack>
          <Row gap="sm">
            {BUTTONS.map((variant) => (
              <Button key={variant} variant={variant}>
                {variant}
              </Button>
            ))}
            <Button variant="outline" disabled>Disabled</Button>
          </Row>
          <Row gap="sm">
            <Button variant="outline" size="xs">Tiny</Button>
            <Button variant="outline" size="sm">
              {dots}
              Small
            </Button>
            <Button variant="outline" size="lg">Large</Button>
            <Button variant="outline" size="icon" aria-label="More">{dots}</Button>
            <Button variant="outline" aria-pressed={on} onClick={() => setOn(!on)}>
              Filter
            </Button>
            <Button variant="outline" onClick={slow.run} disabled={slow.pending}>
              {slow.pending ? "Working…" : "Slow action"}
            </Button>
            <Button variant="outline" onClick={broken.run}>Broken action</Button>
          </Row>
          <Row gap="xs">
            {BADGES.map((variant) => (
              <Badge key={variant} variant={variant}>
                {variant}
              </Badge>
            ))}
            <KbdGroup>
              <Kbd>⌘</Kbd>
              <Kbd>K</Kbd>
            </KbdGroup>
            <RelativeTime at={Date.now() - 180_000} />
          </Row>
        </Stack>
      </CardContent>
      <CardFooter>
        <Button>Save</Button>
      </CardFooter>
    </Card>
  );
}

function Form() {
  const [title, setTitle] = useState("");
  const [who, setWho] = useState<string | null>(null);
  const [loud, setLoud] = useState(true);
  const [done, setDone] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Controls</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Field>
            <FieldLabel>Title</FieldLabel>
            <Input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Paint the fence" />
            <FieldDescription>A few words</FieldDescription>
          </Field>
          <Field>
            <FieldLabel>Slug</FieldLabel>
            <Input defaultValue="paint" />
            <FieldError>Another task has this slug.</FieldError>
          </Field>
          <Field>
            <FieldLabel>Photo</FieldLabel>
            <Input type="file" accept="image/*" />
          </Field>
          <Field>
            <FieldLabel>Notes</FieldLabel>
            <Textarea placeholder="What there is to know" />
          </Field>
          <Field>
            <FieldLabel>Assignee</FieldLabel>
            <Select value={who} onValueChange={setWho}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PEOPLE.map(({ value, label, disabled }) => (
                  <SelectItem key={value} value={value} disabled={disabled}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Row>
            <Select value={who} onValueChange={setWho}>
              <SelectTrigger size="sm" aria-label="Small">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PEOPLE.map(({ value, label, disabled }) => (
                  <SelectItem key={value} value={value} disabled={disabled}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value="" onValueChange={() => {}}>
              <SelectTrigger aria-label="Unset">
                <SelectValue placeholder="Choose a letter" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectLabel>Vowels</SelectLabel>
                  <SelectItem value="a">A</SelectItem>
                  <SelectItem value="e">E</SelectItem>
                </SelectGroup>
                <SelectSeparator />
                <SelectItem value="b">B</SelectItem>
              </SelectContent>
            </Select>
            <Input size="sm" aria-label="Search" placeholder="Search" style={{ width: 140 }} />
          </Row>
          <Row>
            <Label>
              <Switch checked={loud} onCheckedChange={setLoud} />
              Loud
            </Label>
            <Label>
              <Checkbox checked={done} onCheckedChange={setDone} />
              Done
            </Label>
            <Label>
              <Checkbox checked disabled onCheckedChange={() => {}} />
              Fixed
            </Label>
          </Row>
          <Separator />
          <FieldSet>
            <FieldLegend>Tell me</FieldLegend>
            <FieldDescription>By mail, once a day</FieldDescription>
            <FieldGroup>
              <Field orientation="horizontal">
                <Checkbox defaultChecked />
                <FieldLabel>When a task is mine</FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel>Every change</FieldLabel>
                  <FieldDescription>Also those of tasks that are not mine</FieldDescription>
                </FieldContent>
                <Switch />
              </Field>
            </FieldGroup>
          </FieldSet>
          <output data-testid="state">{JSON.stringify({ who, loud, done })}</output>
        </Stack>
      </CardContent>
    </Card>
  );
}

function Popups() {
  const [last, setLast] = useState("nothing");
  return (
    <Card>
      <CardHeader>
        <CardTitle>Popups</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Row gap="sm">
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" />}>Menu</DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onClick={() => setLast("rename")}>
                  ✎ Rename <DropdownMenuShortcut>R</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem disabled>Move</DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => setLast("delete")}>
                  Delete
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>View</DropdownMenuLabel>
                  <DropdownMenuCheckboxItem defaultChecked>Finished tasks</DropdownMenuCheckboxItem>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>Sort by</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      <DropdownMenuItem>Name</DropdownMenuItem>
                      <DropdownMenuItem>Last change</DropdownMenuItem>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Popover>
              <PopoverTrigger render={<Button variant="outline" />}>Popover</PopoverTrigger>
              <PopoverContent>
                <PopoverHeader>
                  <PopoverTitle>Filter</PopoverTitle>
                  <PopoverDescription>Only tasks with these words</PopoverDescription>
                </PopoverHeader>
                <Field>
                  <FieldLabel>Text</FieldLabel>
                  <Input />
                </Field>
              </PopoverContent>
            </Popover>
            <Tooltip>
              <TooltipTrigger render={<Button variant="outline" size="icon" aria-label="With a tooltip" />}>{dots}</TooltipTrigger>
              <TooltipContent>A few words about it</TooltipContent>
            </Tooltip>
            <NewTask onAdd={(name) => setLast(`submitted ${name}`)} />
            {SIDES.map((side) => (
              <Details key={side} side={side} />
            ))}
            <Button variant="outline" onClick={async () => setLast(`confirmed: ${await confirm({ title: "Delete the task?", description: "Its comments go with it. This cannot be undone.", confirmText: "Delete", destructive: true })}`)}>
              Confirm
            </Button>
            <Button variant="outline" onClick={() => toast.warning("Heads up", { description: "The build is slower than it was yesterday.", action: { label: "Look", onClick: () => setLast("looked") } })}>
              Toast
            </Button>
          </Row>
          <output data-testid="last">{last}</output>
          <Tabs defaultValue="list">
            <TabsList aria-label="View">
              <TabsTrigger value="list">List</TabsTrigger>
              <TabsTrigger value="board">Board</TabsTrigger>
              <TabsTrigger value="log" disabled>
                Log
              </TabsTrigger>
            </TabsList>
            <TabsContent value="list">The list</TabsContent>
            <TabsContent value="board">The board</TabsContent>
          </Tabs>
          <Tabs defaultValue="open">
            <TabsList variant="line" aria-label="State">
              <TabsTrigger value="open">Open</TabsTrigger>
              <TabsTrigger value="done">Done</TabsTrigger>
            </TabsList>
          </Tabs>
        </Stack>
      </CardContent>
    </Card>
  );
}

function NewTask({ onAdd }: { onAdd(name: string): void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onAdd(name);
    setOpen(false);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline" />}>Dialog</DialogTrigger>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New task</DialogTitle>
            <DialogDescription>It starts as open, and yours.</DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel>Name</FieldLabel>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field>
            <FieldLabel>Who</FieldLabel>
            <Select defaultValue="ada">
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PEOPLE.map(({ value, label, disabled }) => (
                  <SelectItem key={value} value={value} disabled={disabled}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
            <Button>Add task</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Details({ side }: { side: (typeof SIDES)[number] }) {
  return (
    <Sheet>
      <SheetTrigger render={<Button variant="outline" />}>{side === "right" ? "Sheet" : `Sheet ${side}`}</SheetTrigger>
      <SheetContent side={side}>
        <SheetHeader>
          <SheetTitle>Paint the fence</SheetTitle>
          <SheetDescription>Opened two hours ago</SheetDescription>
        </SheetHeader>
        {["Buy paint", "Sand the wood", "First coat", "Second coat"].map((step) => (
          <Label key={step}>
            <Checkbox defaultChecked={step === "Buy paint"} />
            {step}
          </Label>
        ))}
        <Field>
          <FieldLabel>Comment</FieldLabel>
          <Textarea placeholder="Anything to say?" />
        </Field>
        <SheetFooter>
          <SheetClose render={<Button />}>Finish</SheetClose>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function Tasks() {
  const tasks = useLive<{ title: string }>("tasks");
  return (
    <Stack>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Task</TableHead>
            <TableHead>Created by</TableHead>
            <TableHead>Last change</TableHead>
            <TableHead>State</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {tasks.records.map((task) => (
            <TableRow key={task.id}>
              <TableCell>{task.data.title}</TableCell>
              <TableCell>Ada Lovelace</TableCell>
              <TableCell>Two hours ago</TableCell>
              <TableCell>
                <Badge variant="info">Open</Badge>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <Skeleton height={20} />
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">✎</EmptyMedia>
          <EmptyTitle>No comments yet</EmptyTitle>
          <EmptyDescription>What people say about the task shows here.</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" size="sm">Write the first</Button>
        </EmptyContent>
      </Empty>
      <Empty data-testid="empty-sentence">
        Nothing matches. Press <Kbd>C</Kbd> or <a href="#new">write the first</a>.
        <Button variant="outline" size="sm">Clear the filters</Button>
      </Empty>
      <Empty data-testid="empty-stack">
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" /></svg>
        Nothing new
        <Button variant="outline" size="sm">Look again</Button>
      </Empty>
    </Stack>
  );
}

function Rich() {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Markdown</CardTitle>
        </CardHeader>
        <CardContent>
          <Markdown inline={[{ match: /@(\w+)/, render: ([, name]) => <Badge>{name}</Badge> }]}>{MARKDOWN}</Markdown>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Code</CardTitle>
        </CardHeader>
        <CardContent>
          <Stack>
            <Code file="tasks.ts" mark="2,4-5">
              {SOURCE}
            </Code>
            <Code lang="rules">{"match /tasks/{id} {\n  allow read: if request.auth != null; // everyone here\n}"}</Code>
          </Stack>
        </CardContent>
      </Card>
      {Object.entries(DIAGRAMS).map(([name, source]) => (
        <Card key={name}>
          <CardHeader>
            <CardTitle>{name}</CardTitle>
          </CardHeader>
          <CardContent>
            <Diagram aria-label={name}>{source}</Diagram>
          </CardContent>
        </Card>
      ))}
    </>
  );
}
