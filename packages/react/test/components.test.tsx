import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button, Checkbox, confirm, Dialog, Field, Input, Menu, Popover, Select, Sheet, Switch, Tabs, toast, Tooltip, type SelectOption } from "../src/index.ts";
import { withFinger } from "./support/finger.ts";
import { renderApp } from "./support/render-app.tsx";

describe("Field", () => {
  it("names and describes the control in it", () => {
    render(<Field label="Title" hint="Short"><Input name="title" /></Field>);
    const input = screen.getByRole("textbox", { name: "Title" });
    expect(document.getElementById(input.getAttribute("aria-describedby")!)!.textContent).toBe("Short");
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("marks it as invalid with an error, and keeps an id of its own", () => {
    render(<Field label="Title" hint="Short" error="Missing"><Input id="mine" /></Field>);
    const input = screen.getByLabelText("Title");
    expect(input.id).toBe("mine");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Missing");
    expect(screen.queryByText("Short")).toBeNull();
  });

  it("names a select, a switch and a checkbox", () => {
    render(
      <>
        <Field label="State"><Select value={null} onChange={() => {}} options={[]} /></Field>
        <Field label="Loud"><Switch checked={false} onChange={() => {}} /></Field>
        <Field label="Days"><Checkbox checked onChange={() => {}}>Monday</Checkbox><Checkbox checked={false} onChange={() => {}}>Tuesday</Checkbox></Field>
      </>,
    );
    expect(screen.getByRole("combobox", { name: "State" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Loud" })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Monday" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "Tuesday" }).getAttribute("aria-checked")).toBe("false");
  });
});

describe("Select", () => {
  const OPTIONS: SelectOption<number | null>[] = [{ value: null, label: "Anyone" }, { value: 1, label: "Ada" }, { value: 2, label: "Bob" }];

  it("chooses by keyboard, and gives the value itself", async () => {
    const chosen = vi.fn();
    const App = () => {
      const [value, setValue] = useState<number | null>(null);
      return <Select aria-label="Who" value={value} onChange={(next) => (chosen(next), setValue(next))} options={OPTIONS} />;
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

  it("shows the label of an option for nothing, and the placeholder only without one", () => {
    const options = [{ value: "", label: "No project" }, { value: "p1", label: "Sync" }];
    const show = (value: string | null) => <Select aria-label="Project" value={value} onChange={() => {}} options={options} placeholder="Project" />;
    const { rerender } = render(show(""));
    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toBe("No project");
    expect(trigger.hasAttribute("data-placeholder")).toBe(false);
    rerender(show(null));
    expect(trigger.textContent).toBe("Project");
    expect(trigger.hasAttribute("data-placeholder")).toBe(true);
    rerender(show("p1"));
    expect(trigger.textContent).toBe("Sync");
  });

  it("says what options it needs", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Select value="a" onChange={() => {}} options={undefined as never} />)).toThrow("<Select> needs options");
  });
});

describe("Menu", () => {
  it("does what is chosen, leaves out what does not apply, and gives the focus back", async () => {
    const rename = vi.fn();
    render(<Menu trigger={<Button>More</Button>} items={[{ label: "Rename", onSelect: rename }, false, "separator", { label: "Delete", destructive: true, disabled: true, onSelect: () => {} }]} />);
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "More" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual(["Rename", "Delete"]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("says that it opens from one element", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Menu trigger={"More" as never} items={[]} />)).toThrow('<Menu> opens from one element, such as <Button>Open</Button>, and got "More".');
  });
});

describe("Dialog", () => {
  function Editor({ onSubmit }: { onSubmit(): void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <Button onClick={() => setOpen(true)}>New</Button>
        <Dialog open={open} onClose={() => setOpen(false)} title="New task" description="It is yours." onSubmit={onSubmit} footer={<Button variant="primary">Add</Button>}>
          <Input aria-label="Title" />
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
});

describe("Tabs", () => {
  it("move with the arrow keys, and keep the choice themselves", async () => {
    render(<Tabs aria-label="View" tabs={[{ value: "a", label: "A", content: "first" }, { value: "b", label: "B", content: "second" }]} />);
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
    render(<Popover trigger={<Button>Filter</Button>} aria-label="Filter">{(close) => <Button onClick={close}>Done</Button>}</Popover>);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await screen.findByRole("dialog", { name: "Filter" });
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("describes what it is about on focus", async () => {
    render(<Tooltip content="Cannot be undone"><Button icon={<i />} label="Delete" /></Tooltip>);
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
    render(<><Switch checked={false} onChange={changed}>Loud</Switch><Checkbox checked onChange={changed}>Done</Checkbox></>);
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
    let shown!: { dismiss(): void };
    act(() => void (shown = toast("Saved")));
    expect(screen.getByText("Saved", { selector: ".fl-toast-title" })).toBeTruthy();
    await act(async () => shown.dismiss());
    await waitFor(() => expect(screen.queryByText("Saved", { selector: ".fl-toast-title" })).toBeNull());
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

it("an icon button without a label is reported to its author", () => {
  const report = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<Button icon={<i />} />);
  expect(report.mock.calls[0]![0]).toContain("needs a label");
  render(<Button icon={<i />} label="Delete" />);
  expect(screen.getByRole("button", { name: "Delete" }).title).toBe("Delete");
});

describe("Sheet", () => {
  it("keeps showing what it had while it closes", async () => {
    const App = () => {
      const [task, setTask] = useState<{ title: string } | null>({ title: "Paint" });
      return (
        <Sheet open={task !== null} onClose={() => setTask(null)} title={task?.title} aria-label="Task" footer={<Button onClick={() => setTask(null)}>Finish</Button>}>
          {task ? <p>About {task.title}</p> : null}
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
