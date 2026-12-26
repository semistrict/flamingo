import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentType } from "react";
import { describe, expect, it, vi } from "vitest";
import * as Flamingo from "../src/index.ts";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  confirm,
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
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetFooter,
  SheetTitle,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../src/index.ts";
import { withFinger } from "./support/finger.ts";
import { renderApp } from "./support/render-app.tsx";

describe("Field", () => {
  const describedBy = (control: HTMLElement) => control.getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)!.textContent);

  it("names and describes the control in it", () => {
    render(<Field><FieldLabel>Title</FieldLabel><Input name="title" /><FieldDescription>Short</FieldDescription></Field>);
    const input = screen.getByRole("textbox", { name: "Title" });
    expect(describedBy(input)).toEqual(["Short"]);
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("marks it as invalid while there is an error, and keeps an id of its own", () => {
    const form = (problem?: string) => <Field><FieldLabel htmlFor="mine">Title</FieldLabel><Input id="mine" /><FieldDescription>Short</FieldDescription><FieldError>{problem}</FieldError></Field>;
    const { rerender } = render(form());
    const input = screen.getByLabelText("Title");
    expect(input.id).toBe("mine");
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(form("Missing"));
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Missing");
    expect(describedBy(input)).toEqual(["Short", "Missing"]);
    rerender(form());
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(describedBy(input)).toEqual(["Short"]);
  });

  it("takes the errors of a schema, each of them once", () => {
    render(<Field><FieldLabel>Title</FieldLabel><Input /><FieldError errors={[{ message: "Too long" }, undefined, { message: "Too long" }, { message: "Taken" }]} /></Field>);
    expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toEqual(["Too long", "Taken"]);
  });

  it("names a select, a switch and a checkbox, and a label ticks its checkbox", async () => {
    const ticked = vi.fn();
    render(
      <>
        <Field><FieldLabel>State</FieldLabel><Select value={null}><SelectTrigger><SelectValue /></SelectTrigger></Select></Field>
        <Field orientation="horizontal"><FieldLabel>Loud</FieldLabel><Switch /></Field>
        <Field orientation="horizontal"><Checkbox onCheckedChange={ticked} /><FieldLabel>Monday</FieldLabel></Field>
      </>,
    );
    expect(screen.getByRole("combobox", { name: "State" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Loud" })).toBeTruthy();
    const monday = screen.getByRole("checkbox", { name: "Monday" });
    await userEvent.setup().click(screen.getByText("Monday"));
    expect(ticked.mock.calls).toEqual([[true]]);
    expect(monday.getAttribute("aria-checked")).toBe("true");
  });
});

describe("Select", () => {
  it("chooses by keyboard, and gives the value itself", async () => {
    const chosen = vi.fn();
    const App = () => {
      const [value, setValue] = useState<number | null>(null);
      return (
        <Select value={value} onValueChange={(next) => (chosen(next), setValue(next))}>
          <SelectTrigger aria-label="Who">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={null}>Anyone</SelectItem>
            <SelectGroup>
              <SelectLabel>People</SelectLabel>
              {["Ada", "Bob"].map((name, index) => <SelectItem key={name} value={index + 1}>{name}</SelectItem>)}
            </SelectGroup>
          </SelectContent>
        </Select>
      );
    };
    render(<App />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("combobox", { name: "Who" });
    expect(trigger.textContent).toBe("Anyone");
    await user.tab();
    expect(document.activeElement).toBe(trigger);
    await user.keyboard("{Enter}");
    await screen.findByRole("option", { name: "Ada" });
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(chosen).toHaveBeenCalledWith(1));
    await waitFor(() => expect(trigger.textContent).toBe("Ada"));
  });

  it("shows an item for nothing if there is one, and the placeholder only without", () => {
    const show = (value: string | null) => (
      <Select value={value}>
        <SelectTrigger aria-label="Project"><SelectValue placeholder="Project" /></SelectTrigger>
        <SelectContent><SelectItem value="">No project</SelectItem><SelectItem value="p1">Sync</SelectItem></SelectContent>
      </Select>
    );
    const { rerender } = render(show(""));
    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toBe("No project");
    expect(trigger.querySelector(".fl-select-placeholder")).toBeNull();
    rerender(show(null));
    expect(trigger.querySelector(".fl-select-placeholder")!.textContent).toBe("Project");
    rerender(show("p1"));
    expect(trigger.textContent).toBe("Sync");
  });

  it("knows labels from items in a component of the page by `items`, and keeps the value itself", () => {
    const Cities = () => <SelectItem value="zrh">Zürich</SelectItem>;
    render(<Select defaultValue="zrh" items={[{ value: "zrh", label: "Zürich" }]}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><Cities /></SelectContent></Select>);
    expect(screen.getByRole("combobox").textContent).toBe("Zürich");
  });
});

describe("DropdownMenu", () => {
  it("does what is chosen, past what is disabled, and gives the focus back", async () => {
    const rename = vi.fn();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="outline" />}>More</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onClick={rename}>Rename</DropdownMenuItem>
          {null}
          <DropdownMenuItem variant="destructive" disabled>Delete</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "More" });
    expect(trigger.className).toContain("fl-btn");
    trigger.focus();
    await user.keyboard("{Enter}");
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Rename", "Delete"]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("stays open for what is on or off", async () => {
    const changed = vi.fn();
    render(<DropdownMenu defaultOpen><DropdownMenuTrigger>View</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuCheckboxItem onCheckedChange={changed}>Finished</DropdownMenuCheckboxItem></DropdownMenuContent></DropdownMenu>);
    await userEvent.setup().click(await screen.findByRole("menuitemcheckbox", { name: "Finished" }));
    expect(changed.mock.calls).toEqual([[true]]);
    expect(screen.getByRole("menu")).toBeTruthy();
  });

  it("says that it opens from one element", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<DropdownMenu><DropdownMenuTrigger asChild>More</DropdownMenuTrigger></DropdownMenu>)).toThrow('<DropdownMenuTrigger asChild> takes one element, such as <Button>Open</Button>, and got "More".');
    expect(() => render(<DropdownMenu><DropdownMenuTrigger render={Button as never} /></DropdownMenu>)).toThrow("got a component: write <Name /> rather than Name.");
  });
});

describe("Dialog", () => {
  function Editor({ onSubmit }: { onSubmit(): void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>New</Button>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent>
            <form onSubmit={(event) => (event.preventDefault(), onSubmit())}>
              <DialogHeader><DialogTitle>New task</DialogTitle><DialogDescription>It is yours.</DialogDescription></DialogHeader>
              <Input aria-label="Title" />
              <DialogFooter><DialogClose asChild><Button variant="outline">Cancel</Button></DialogClose><Button>Add</Button></DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  it("starts at its first control, submits with Enter, and closes with Escape", async () => {
    const submit = vi.fn();
    render(<Editor onSubmit={submit} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New" }));
    const dialog = await screen.findByRole("dialog", { name: "New task" });
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent).toBe("It is yours.");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));
    await user.keyboard("Paint{Enter}");
    expect(submit).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New" }));
  });

  it("does not bring up a phone's keyboard", async () => {
    withFinger();
    render(<Editor onSubmit={() => {}} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "New" }));
    const dialog = await screen.findByRole("dialog", { name: "New task" });
    await waitFor(() => expect(document.activeElement).toBe(dialog));
  });

  it("opens from its trigger and closes with its buttons, without sending the form", async () => {
    const [submit, outer] = [vi.fn((event: { preventDefault(): void }) => event.preventDefault()), vi.fn()];
    render(
      <form onSubmit={outer}>
        <Dialog>
          <DialogTrigger render={<Button type="button" />}>New</DialogTrigger>
          <DialogContent>
            <form onSubmit={submit}><DialogTitle>New task</DialogTitle><DialogClose render={<Button variant="outline" />}>Cancel</DialogClose><Button>Add</Button></form>
          </DialogContent>
        </Dialog>
      </form>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(submit).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("button", { name: "Add" }));
    expect(submit).toHaveBeenCalledOnce();
    expect(outer).not.toHaveBeenCalled();
  });

  it("without a title is reported to its author", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Dialog open><DialogContent>Hello</DialogContent></Dialog>);
    await waitFor(() => expect(report.mock.calls.flat().join()).toContain("A <DialogContent> needs a <DialogTitle>"));
    expect(() => render(<DialogContent>Hello</DialogContent>)).toThrow("<DialogContent> belongs in a <Dialog>.");
  });
});

describe("Tabs", () => {
  it("move with the arrow keys, and keep the choice themselves", async () => {
    render(
      <Tabs defaultValue="a">
        <TabsList aria-label="View"><TabsTrigger value="a">A</TabsTrigger><TabsTrigger value="b">B</TabsTrigger></TabsList>
        <TabsContent value="a">first</TabsContent>
        <TabsContent value="b">second</TabsContent>
      </Tabs>,
    );
    expect(screen.getByRole("tabpanel").textContent).toBe("first");
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(screen.getByRole("tabpanel").textContent).toBe("second"));
    expect(screen.getByRole("tab", { name: "B" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tablist", { name: "View" })).toBeTruthy();
  });
});

describe("Popover and Tooltip", () => {
  it("closes from the inside", async () => {
    const Filter = () => {
      const [open, setOpen] = useState(false);
      return (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild><Button>Filter</Button></PopoverTrigger>
          <PopoverContent><PopoverTitle>Filter</PopoverTitle><Button onClick={() => setOpen(false)}>Done</Button></PopoverContent>
        </Popover>
      );
    };
    render(<Filter />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await screen.findByRole("dialog", { name: "Filter" });
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("describes what it is about on focus", async () => {
    render(<Tooltip><TooltipTrigger render={<Button size="icon" aria-label="Delete" />}><i /></TooltipTrigger><TooltipContent>Cannot be undone</TooltipContent></Tooltip>);
    await userEvent.setup().tab();
    const tip = await screen.findByRole("tooltip");
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button.getAttribute("aria-describedby")).toBe(tip.id);
    expect(button.title).toBe("");
  });
});

describe("Switch and Checkbox", () => {
  it("give whether they are on now", async () => {
    const changed = vi.fn();
    render(<><Label><Switch checked={false} onCheckedChange={changed} /> Loud</Label><Label><Checkbox checked onCheckedChange={changed} /> Done</Label></>);
    const user = userEvent.setup();
    await user.click(screen.getByText("Loud"));
    expect(changed).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByText("Done"));
    expect(changed).toHaveBeenLastCalledWith(false);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("toast and confirm", () => {
  it("show what happened until dismissed", async () => {
    await renderApp(() => null);
    let id!: string;
    act(() => void (id = toast("Saved")));
    expect(screen.getByText("Saved", { selector: ".fl-toast-title" })).toBeTruthy();
    await act(async () => toast.dismiss(id));
    await waitFor(() => expect(screen.queryByText("Saved", { selector: ".fl-toast-title" })).toBeNull());
  });

  it("a toast says how it went, and has something to do about it", async () => {
    await renderApp(() => null);
    const undo = vi.fn();
    act(() => void toast.error("Not sent", { description: "Try again", action: { label: "Undo", onClick: undo } }));
    const shown = document.querySelector(".fl-toast-error")!;
    expect(shown.querySelector(".fl-toast-description")!.textContent).toBe("Try again");
    await userEvent.setup().click(shown.querySelector(".fl-btn")!);
    expect(undo).toHaveBeenCalledOnce();
    await waitFor(() => expect(document.querySelector(".fl-toast")).toBeNull());
  });

  it("one toast follows something that takes a moment", async () => {
    await renderApp(() => null);
    let finish!: (count: number) => void;
    act(() => void toast.promise(new Promise<number>((resolve) => (finish = resolve)), { loading: "Sending…", success: (count) => `Sent ${count}`, error: "Not sent" }));
    expect(document.querySelector(".fl-toast-loading")!.textContent).toBe("Sending…");
    await act(async () => finish(3));
    expect(document.querySelector(".fl-toast-success")!.textContent).toBe("Sent 3");
    expect(document.querySelectorAll(".fl-toast")).toHaveLength(1);
    act(() => void toast.promise(Promise.reject(new Error("no")), { loading: "Sending…", success: "Sent", error: "Not sent" }));
    await waitFor(() => expect(document.querySelector(".fl-toast-error")!.textContent).toBe("Not sent"));
  });

  it("a toast takes its message first", async () => {
    await renderApp(() => null);
    expect(() => toast({ title: "Saved" } as never)).toThrow("toast() takes the message first");
  });

  it("ask one question after the other, and Escape says no", async () => {
    await renderApp(() => null);
    const user = userEvent.setup();
    let answers!: Promise<boolean>[];
    act(() => void (answers = [confirm("First?"), confirm({ title: "Second?", confirmText: "Delete", destructive: true })]));
    await screen.findByRole("alertdialog", { name: "First?" });
    await waitFor(() => expect(document.activeElement!.textContent).toBe("Continue"));
    await user.keyboard("{Enter}");
    await screen.findByRole("alertdialog", { name: "Second?" });
    await waitFor(() => expect(document.activeElement!.textContent).toBe("Cancel"));
    await user.keyboard("{Escape}");
    expect(await Promise.all(answers)).toEqual([true, false]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("say when they cannot show", () => {
    expect(() => toast("x")).toThrow("toast() works once mount() shows the app");
    expect(() => confirm("x")).toThrow("confirm() works once mount() shows the app");
  });
});

describe("Button", () => {
  it("with only an icon and no label is reported to its author", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<Button size="icon"><i /></Button>);
    expect(report.mock.calls[0]![0]).toContain("needs an aria-label");
    report.mockClear();
    render(<Button size="icon" aria-label="Delete"><i /></Button>);
    render(<Button size="icon"><i /><span className="sr-only">Close</span></Button>);
    expect(report).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delete" }).title).toBe("Delete");
  });

  it("can be a link that looks like one", () => {
    render(<><Button asChild variant="outline"><a href="/tasks">Tasks</a></Button><Button render={<a href="/people" className="mine" />}>People</Button></>);
    expect(screen.getByRole("link", { name: "Tasks" }).className).toBe("fl-btn");
    const people = screen.getByRole("link", { name: "People" });
    expect(people.getAttribute("href")).toBe("/people");
    expect(people.classList).toContain("fl-btn-primary");
    expect(people.classList).toContain("mine");
  });
});

it("what a component of another shape would take is reported to the author, with what to write", () => {
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  type Any = ComponentType<Record<string, unknown>>;
  const old = (element: unknown) => {
    report.mockClear();
    render(element as never);
    return report.mock.calls.map(([message]) => message as string).join("\n");
  };
  const [AnyCard, AnyCheckbox, AnyField, AnySelect, AnyTabs, AnyDialog] = [Card, Checkbox, Field, Select, Tabs, Dialog] as unknown as Record<"0" | "1" | "2" | "3" | "4" | "5", Any> & Any[];
  expect(old(<AnyCard title="Tasks" />)).toContain("CardTitle");
  expect(old(<AnyCheckbox onChange={() => {}} />)).toContain("onCheckedChange");
  expect(old(<AnyField label="Title" />)).toContain("FieldLabel");
  expect(old(<AnySelect options={[]} onChange={() => {}} />)).toMatch(/onValueChange[^]*SelectItem/);
  expect(old(<AnyTabs tabs={[]} />)).toContain("TabsTrigger");
  expect(old(<AnyDialog onClose={() => {}} />)).toContain("onOpenChange");
  expect(old(<Badge>New</Badge>)).toBe("");
});

it("has every part under the name that shadcn's have", () => {
  // Whoever knows these from elsewhere finds them here.
  const parts = {
    Card: "Header Title Description Action Content Footer",
    Dialog: "Trigger Content Header Title Description Footer Close",
    DropdownMenu: "Trigger Content Item CheckboxItem RadioGroup RadioItem Group Label Separator Shortcut Sub SubTrigger SubContent",
    Empty: "Header Media Title Description Content",
    Field: "Label Description Error Content Title Group Set Legend Separator",
    Popover: "Trigger Content Header Title Description",
    Select: "Trigger Value Content Item Group Label Separator",
    Sheet: "Trigger Content Header Title Description Footer Close",
    Table: "Header Body Footer Row Head Cell Caption",
    Tabs: "List Trigger Content",
    Tooltip: "Trigger Content Provider",
  };
  const names = Object.entries(parts).flatMap(([name, those]) => [name, ...those.split(" ").map((part) => name + part)]);
  expect(names.filter((name) => !(name in Flamingo))).toEqual([]);
});

describe("Sheet", () => {
  it("comes from the side it is given", async () => {
    render(<Sheet open><SheetContent side="left"><SheetTitle>Views</SheetTitle></SheetContent></Sheet>);
    expect((await screen.findByRole("dialog", { name: "Views" })).parentElement!.className).toContain("fl-sheet-viewport-left");
  });

  it("keeps showing what it had while it closes", async () => {
    const App = () => {
      const [task, setTask] = useState<{ title: string } | null>({ title: "Paint" });
      return (
        <Sheet open={task !== null} onOpenChange={() => setTask(null)}>
          <SheetContent>
            <SheetTitle>{task?.title}</SheetTitle>
            {task ? <p>About {task.title}</p> : null}
            <SheetFooter><Button onClick={() => setTask(null)}>Finish</Button></SheetFooter>
          </SheetContent>
        </Sheet>
      );
    };
    // Without an end to the closing, as while it is animated.
    const animations = vi.fn(() => [{ finished: new Promise(() => {}), playState: "running", effect: null }]);
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: animations });
    try {
      render(<App />);
      await userEvent.setup().click(await screen.findByRole("button", { name: "Finish" }));
      expect(screen.getByText("About Paint")).toBeTruthy();
    } finally {
      Reflect.deleteProperty(Element.prototype, "getAnimations");
    }
  });
});
