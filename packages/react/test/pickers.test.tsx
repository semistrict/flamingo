import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Field, FieldLabel } from "../src/index.ts";
import { Calendar, DatePicker } from "../src/calendar/index.ts";
import { Combobox, ComboboxChip, ComboboxChips, ComboboxChipsInput, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxValue, useComboboxAnchor } from "../src/combobox/index.tsx";
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "../src/command/index.tsx";
import { withFinger } from "./support/finger.ts";

beforeEach(() => {
  // Not there without a layout.
  Element.prototype.scrollIntoView ??= () => {};
});

describe("Command", () => {
  it("finds an item by its text, its keywords and its group, and does it with Enter", async () => {
    const done = vi.fn();
    const close = vi.fn();
    render(
      <CommandDialog open onOpenChange={close}>
        <CommandInput placeholder="What to do?" />
        <CommandList>
          <CommandEmpty>Nothing like that</CommandEmpty>
          <CommandGroup heading="Tasks">
            <CommandItem onSelect={() => done("new")}>New task<CommandShortcut>c</CommandShortcut></CommandItem>
            <CommandItem keywords={["delete"]} onSelect={() => done("remove")}>Remove</CommandItem>
            <CommandItem disabled onSelect={() => done("undo")}>Undo</CommandItem>
          </CommandGroup>
        </CommandList>
      </CommandDialog>,
    );
    const user = userEvent.setup();
    const input = within(screen.getByRole("dialog", { name: "Command palette" })).getByPlaceholderText("What to do?");
    await user.type(input, "delete{Enter}");
    expect(done.mock.calls).toEqual([["remove"]]);
    await user.clear(input);
    await user.type(input, "undo{Enter}");
    expect(done).toHaveBeenCalledOnce();
    await user.type(input, "xyz");
    expect(screen.getByText("Nothing like that")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(close).toHaveBeenCalledWith(false);
  });

  it("can be part of the page", () => {
    render(<Command label="Go to"><CommandInput /><CommandList><CommandItem>Home</CommandItem></CommandList></Command>);
    expect(screen.getByRole("option", { name: "Home" })).toBeTruthy();
  });
});

describe("Combobox", () => {
  const CITIES = ["Berlin", "Bern", "Lisbon"];
  const options = (
    <>
      <ComboboxEmpty>No such city</ComboboxEmpty>
      <ComboboxList>{(city: string) => <ComboboxItem key={city} value={city}>{city}</ComboboxItem>}</ComboboxList>
    </>
  );

  it("chooses what was typed for, and gives the item itself", async () => {
    const chosen = vi.fn();
    render(
      <Field>
        <FieldLabel>City</FieldLabel>
        <Combobox items={CITIES} onValueChange={chosen}>
          <ComboboxInput />
          <ComboboxContent>{options}</ComboboxContent>
        </Combobox>
      </Field>,
    );
    const user = userEvent.setup();
    const input = screen.getByRole("combobox", { name: "City" }) as HTMLInputElement;
    await user.type(input, "ber");
    expect(screen.getAllByRole("option").map(({ textContent }) => textContent)).toEqual(["Berlin", "Bern"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(chosen.mock.lastCall![0]).toBe("Bern");
    expect(input.value).toBe("Bern");
    await user.clear(input);
    await user.type(input, "zz");
    expect(await screen.findByText("No such city")).toBeTruthy();
  });

  it("holds several as chips, which can be taken back", async () => {
    const App = () => {
      const [cities, setCities] = useState(["Lisbon"]);
      const anchor = useComboboxAnchor();
      return (
        <Combobox items={CITIES} multiple value={cities} onValueChange={setCities}>
          <ComboboxChips ref={anchor}>
            <ComboboxValue>{(chosen: string[]) => chosen.map((city) => <ComboboxChip key={city}>{city}</ComboboxChip>)}</ComboboxValue>
            <ComboboxChipsInput aria-label="Cities" />
          </ComboboxChips>
          <ComboboxContent anchor={anchor}>{options}</ComboboxContent>
          <output>{cities.join("+")}</output>
        </Combobox>
      );
    };
    render(<App />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("combobox", { name: "Cities" }), "berl{Enter}");
    expect(screen.getByText("Lisbon+Berlin")).toBeTruthy();
    await user.click(screen.getAllByRole("button", { name: "Remove", hidden: true })[0]!);
    expect(document.querySelector("output")!.textContent).toBe("Berlin");
  });
});

describe("Calendar", () => {
  it("chooses a range", async () => {
    const chosen = vi.fn();
    render(<Calendar mode="range" defaultMonth={new Date(2026, 2, 1)} selected={{ from: new Date(2026, 2, 3) }} onSelect={chosen} />);
    await userEvent.setup().click(screen.getByRole("button", { name: /March 6th, 2026/ }));
    expect(chosen.mock.calls[0]![0]).toEqual({ from: new Date(2026, 2, 3), to: new Date(2026, 2, 6) });
  });
});

describe("DatePicker", () => {
  const Due = ({ onChange }: { onChange(value: string | null): void }) => {
    const [day, setDay] = useState<string | null>("2026-03-05");
    return (
      <Field>
        <FieldLabel>Due</FieldLabel>
        <DatePicker value={day} min="2026-03-02" name="due" onChange={(next) => (setDay(next), onChange(next))} />
      </Field>
    );
  };

  it("gives the day as text, and takes it back", async () => {
    const changed = vi.fn();
    render(<Due onChange={changed} />);
    const user = userEvent.setup();
    // Read aloud as "Due Mar 5, 2026"; the DOM of the tests leaves out a control that names itself.
    const control = screen.getByRole("button", { name: /^Due/ });
    expect(control.textContent).toBe("Mar 5, 2026");
    await user.click(control);
    expect((screen.getByRole("button", { name: /March 1st, 2026/ }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: /March 20th, 2026/ }));
    expect(document.querySelector<HTMLInputElement>("input[name=due]")!.value).toBe("2026-03-20");
    expect(control.textContent).toBe("Mar 20, 2026");
    await user.click(control);
    await user.click(await screen.findByRole("button", { name: /March 20th, 2026/ }));
    expect(changed.mock.calls).toEqual([["2026-03-20"], [null]]);
  });

  it("is the device's own where there are fingers", () => {
    withFinger();
    render(<Due onChange={() => {}} />);
    const input = screen.getByLabelText("Due") as HTMLInputElement;
    expect([input.type, input.value, input.min]).toEqual(["date", "2026-03-05", "2026-03-02"]);
  });
});
