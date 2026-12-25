/** `flamingo/table`, `flamingo/command`, `flamingo/combobox` and `flamingo/calendar`. */
import { useState } from "react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldError,
  FieldLabel,
  Row,
  Stack,
  useShortcuts,
} from "../src/index.ts";
import { Calendar, DatePicker, type DateRange } from "../src/calendar/index.ts";
import { Combobox, ComboboxChip, ComboboxChips, ComboboxChipsInput, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxValue, useComboboxAnchor } from "../src/combobox/index.tsx";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator, CommandShortcut } from "../src/command/index.tsx";
import { DataTable } from "../src/table/index.ts";

const STATES = ["open", "paid", "late"] as const;
const ORDERS = Array.from({ length: 64 }, (_, index) => ({
  id: `order_${index + 1}`,
  customer: ["Ada Lovelace", "Grace Hopper", "Alan Turing", "Someone with a rather long name"][index % 4]!,
  total: Math.round(((index * 7919) % 90_000) + 500) / 100,
  state: STATES[(index * 5) % 3]!,
  due: `2026-${String((index % 12) + 1).padStart(2, "0")}-${String(((index * 3) % 28) + 1).padStart(2, "0")}`,
}));
const CITIES = ["Amsterdam", "Berlin", "Bern", "Copenhagen", "Dublin", "Helsinki", "Lisbon", "Madrid", "Oslo", "Paris", "Prague", "Rome", "Stockholm", "Vienna", "Warsaw"];
const cities = (
  <>
    <ComboboxEmpty>No such city</ComboboxEmpty>
    <ComboboxList>{(city: string) => <ComboboxItem key={city} value={city}>{city}</ComboboxItem>}</ComboboxList>
  </>
);

export function Data() {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>Data table</CardTitle>
        </CardHeader>
        <CardContent>
          <DataTable
            aria-label="Orders"
            data={ORDERS}
            columns={[
              { accessorKey: "customer" },
              { accessorKey: "state", filter: true, cell: ({ getValue }) => <Badge variant={getValue() === "late" ? "destructive" : "secondary"}>{getValue()}</Badge> },
              { accessorKey: "due" },
              { accessorKey: "total", format: { style: "currency", currency: "EUR" } },
            ]}
            defaultSort={{ id: "total", desc: true }}
            search="Search orders"
            pageSize={6}
            actions={(orders, clear) => <Button variant="outline" size="sm" onClick={clear}>Archive {orders.length}</Button>}
            exportAs="orders.csv"
          />
        </CardContent>
      </Card>
      <div className="fl-grid">
        <Pickers />
        <Days />
      </div>
    </>
  );
}

function Pickers() {
  const [open, setOpen] = useState(false);
  const [several, setSeveral] = useState(["Berlin", "Oslo"]);
  const anchor = useComboboxAnchor();
  const close = () => setOpen(false);
  useShortcuts({ "mod+k": () => setOpen(true) });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Found by typing</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Row><Button variant="outline" onClick={() => setOpen(true)}>Command palette</Button></Row>
          <CommandDialog open={open} onOpenChange={setOpen}>
            <CommandInput placeholder="Type a command or search…" />
            <CommandList>
              <CommandEmpty>Nothing found</CommandEmpty>
              <CommandGroup heading="Tasks">
                <CommandItem onSelect={close}>New task<CommandShortcut>C</CommandShortcut></CommandItem>
                <CommandItem onSelect={close} keywords={["remove"]}>Delete task</CommandItem>
                <CommandItem disabled>Archive (nothing to archive)</CommandItem>
              </CommandGroup>
              <CommandSeparator />
              <CommandGroup heading="Go to">
                {CITIES.map((city) => <CommandItem key={city} onSelect={close}>{city}</CommandItem>)}
              </CommandGroup>
            </CommandList>
          </CommandDialog>
          <Field>
            <FieldLabel>City</FieldLabel>
            <Combobox items={CITIES}>
              <ComboboxInput placeholder="Search cities" showClear />
              <ComboboxContent>{cities}</ComboboxContent>
            </Combobox>
          </Field>
          <Field>
            <FieldLabel>Cities</FieldLabel>
            <Combobox items={CITIES} multiple value={several} onValueChange={setSeveral}>
              <ComboboxChips ref={anchor}>
                <ComboboxValue>{(chosen: string[]) => chosen.map((city) => <ComboboxChip key={city}>{city}</ComboboxChip>)}</ComboboxValue>
                <ComboboxChipsInput placeholder="Add" />
              </ComboboxChips>
              <ComboboxContent anchor={anchor}>{cities}</ComboboxContent>
            </Combobox>
            <FieldError>One too many</FieldError>
          </Field>
        </Stack>
      </CardContent>
    </Card>
  );
}

function Days() {
  const [day, setDay] = useState<string | null>("2026-03-05");
  const [range, setRange] = useState<DateRange | undefined>({ from: new Date(2026, 2, 10), to: new Date(2026, 2, 19) });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Days</CardTitle>
      </CardHeader>
      <CardContent>
        <Stack>
          <Field><FieldLabel>Starts</FieldLabel><DatePicker value={day} onChange={setDay} min="2026-03-02" /></Field>
          <Calendar mode="range" selected={range} onSelect={setRange} captionLayout="dropdown" startMonth={new Date(2024, 0)} endMonth={new Date(2028, 11)} />
        </Stack>
      </CardContent>
    </Card>
  );
}
