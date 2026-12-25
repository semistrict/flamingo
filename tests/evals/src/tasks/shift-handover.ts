import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { pick, repeatable } from "./random.ts";

const FIRST = ["Adaeze", "Bjarne", "Camila", "Daniel", "Elif", "Fatima", "Goran", "Hana", "Ivan", "Jonas", "Keiko", "Lucía"];
const LAST = ["Andersen", "Bauer", "Costa", "Demir", "Eriksen", "Fischer", "Greco", "Horvat", "Ito", "Jensen", "Kaya", "Larsen", "Moreau", "Novak", "Okafor", "Petrov", "Quinn", "Rossi", "Sato", "Tanaka"];

const random = repeatable(5);
const people: SeedDocument[] = FIRST.flatMap((first) => LAST.map((last) => ({ first, last }))).map(({ first, last }, i) => ({
  id: `person_${i + 1}`,
  data: { name: `${first} ${last}`, team: pick(random, ["Platform", "Payments", "Search"]) },
}));
const COLLEAGUE = "Hana Okafor";
const colleagueId = people.find(({ data }) => data.name === COLLEAGUE)!.id;

const APP = `import { useState } from "react";
import { Button, Card, CardDescription, CardHeader, CardTitle, Field, FieldLabel, Page, Stack, useAction, useLive, useSite, useViewer } from "flamingo/react";
import { DatePicker } from "flamingo/calendar";
import { Combobox, ComboboxContent, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList } from "flamingo/combobox";

export default function App() {
  const { db } = useSite();
  const viewer = useViewer();
  const people = useLive("people", { orderBy: [{ field: "name", dir: "asc" }], limit: 1000 }).records;
  const handovers = useLive("handovers", { orderBy: [{ field: "day", dir: "asc" }], limit: 500 }).records;
  const [person, setPerson] = useState(null);
  const [day, setDay] = useState(null);
  const save = useAction(async () => {
    await db.collection("handovers").create({ personId: person.id, day, by: viewer.uid });
    setPerson(null);
    setDay(null);
  }, { success: "Handed over" });

  return (
    <Page>
      <title>Shift handover</title>
      <Stack>
        <h1>Hand over your shift</h1>
        <Field>
          <FieldLabel>Colleague</FieldLabel>
          <Combobox items={people} value={person} onValueChange={setPerson} itemToStringLabel={({ data }) => data.name} isItemEqualToValue={(a, b) => a.id === b.id}>
            <ComboboxInput placeholder="Type a name" />
            <ComboboxContent>
              <ComboboxEmpty>Nobody of that name</ComboboxEmpty>
              <ComboboxList>{(one) => <ComboboxItem key={one.id} value={one}>{one.data.name}</ComboboxItem>}</ComboboxList>
            </ComboboxContent>
          </Combobox>
        </Field>
        <Field><FieldLabel>Day</FieldLabel><DatePicker value={day} onChange={setDay} /></Field>
        <Button disabled={!person || !day || save.pending} onClick={() => save.run()}>Hand over</Button>
        {handovers.map(({ id, data }) => (
          <Card key={id}>
            <CardHeader>
              <CardTitle>{people.find((one) => one.id === data.personId)?.data.name}</CardTitle>
              <CardDescription>{data.day}</CardDescription>
            </CardHeader>
          </Card>
        ))}
      </Stack>
    </Page>
  );
}
`;

const RULES = `function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}

match /{document=**} {
  allow read: if isOrgMember();
}

match /handovers/{id} {
  allow create: if isOrgMember() && request.resource.data.by == request.auth.uid;
}
`;

export const shiftHandover: EvalTask = {
  id: "shift-handover",
  covers: "Choosing a library: a choice among hundreds, found by typing, comes from flamingo/combobox, and works on a phone and by keyboard.",
  prompt:
    "On our Flamingo site shift-handover people hand over their on-call shift to a colleague, from their phones as much as from their desks. Build its home page, a form with three things. A field “Colleague”: we are 240, in the `people` collection, so you type a part of a name and choose from the people it fits. A field “Day”. And a button “Hand over”, which saves a record in the `handovers` collection with `personId` (the ID of the colleague's record), `day` (a text such as 2026-03-05) and `by` (the ID of the user who hands over; nobody can hand over in someone else's name). Below the form is a list of all handovers, the earliest day first, each with the colleague's name and the day. Everyone in our organization can use it. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "tom", name: "Tom Becker" },
  ],
  setup: (world) => world.seed("people", people),

  async grade(world, checks) {
    await checks.check("the choice comes from flamingo/combobox", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/combobox"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });

    const phone = (await world.open("maya", "phone")).page;
    const stored = async () => [...(await world.readAll("handovers")).values()];
    await checks.check("on a phone, a part of a name leads to the colleague", async () => {
      await phone.getByRole("combobox", { name: /colleague/i }).fill("na okaf");
      await expect(phone.getByRole("option")).toHaveCount(1);
      await phone.getByRole("option", { name: COLLEAGUE }).tap();
    });
    await checks.check("the phone's own date field sets the day, and the handover is stored", async () => {
      await phone.locator('input[type="date"]').fill("2026-03-05");
      await phone.getByRole("button", { name: /^hand over/i }).tap();
      await expect.poll(async () => (await stored()).length).toBe(1);
      const [{ personId, day }] = (await stored()) as [Record<string, unknown>];
      assert.deepEqual({ personId, day }, { personId: colleagueId, day: "2026-03-05" });
    });
    const desk = (await world.open("tom")).page;
    await checks.check("others see it in the list", () => expect(desk.getByText(COLLEAGUE).first()).toBeVisible());
    await checks.check("by keyboard, a name can be chosen", async () => {
      const field = desk.getByRole("combobox", { name: /colleague/i });
      await field.pressSequentially("elif nov");
      await expect(desk.getByRole("option")).toHaveCount(1);
      if ((await field.getAttribute("aria-activedescendant")) === null) await field.press("ArrowDown");
      await field.press("Enter");
      await expect(field).toHaveValue(/Elif Novak/);
    });
    await checks.denies("nobody hands over in someone else's name", async () => {
      const [mine] = await stored();
      return world.as("tom").collection("handovers").create({ personId: colleagueId, day: "2026-03-06", by: mine?.by ?? "someone" });
    });
  },

  async solve(world) {
    await world.deploy("Shift handover", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "shift-handover", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
