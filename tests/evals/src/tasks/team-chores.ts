import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { OpenSite } from "../browser.ts";
import type { EvalTask } from "../task.ts";

const APP = `import { useState } from "react";
import { Button, Card, Checkbox, Empty, Field, FieldLabel, Input, Label, Page, PageHeader, PageTitle, Row, Stack, User, useAction, useLive, useSite, useViewer } from "flamingo/react";
import { UserPicker } from "flamingo/combobox";

export default function App() {
  const { db } = useSite();
  const viewer = useViewer();
  const [mine, setMine] = useState(false);
  const [what, setWhat] = useState("");
  const [who, setWho] = useState(null);
  const chores = useLive("chores", { where: mine ? { who: { $user: viewer.uid } } : undefined, limit: 200 });
  const add = useAction(async () => {
    await db.collection("chores").create({ what, who, done: false });
    setWhat("");
    setWho(null);
  });
  const tick = useAction((id, done) => db.collection("chores").update(id, { done }));

  return (
    <Page>
      <title>Chores</title>
      <Stack>
        <PageHeader><PageTitle>Chores</PageTitle></PageHeader>
        <Field><FieldLabel>What</FieldLabel><Input value={what} onChange={(event) => setWhat(event.target.value)} /></Field>
        <Field><FieldLabel>Who</FieldLabel><UserPicker value={who} onValueChange={setWho} /></Field>
        <Row>
          <Button disabled={!what || !who || add.pending} onClick={() => add.run()}>Add</Button>
          <Label><Checkbox checked={mine} onCheckedChange={setMine} /> Only mine</Label>
        </Row>
        {!chores.loading && chores.records.length === 0 && <Empty>No chores</Empty>}
        {chores.records.map(({ id, data }) => (
          <Card key={id}>
            <Row between>
              <Label><Checkbox checked={data.done} disabled={data.who.$user !== viewer.uid} onCheckedChange={(done) => tick.run(id, done)} /> {data.what}</Label>
              <User of={data.who} />
            </Row>
          </Card>
        ))}
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /chores/{id} {
  allow read, create: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow update: if resource.data.who['$user'] == request.auth.uid;
}
`;

type Site = OpenSite["page"];

/** Choose a person in the page's "Who", whether it is a field to type in, a menu, or the browser's own. */
async function chooseWho(page: Site, name: string): Promise<void> {
  const who = page.getByRole("combobox", { name: /^who/i });
  if ((await who.evaluate((element) => element.tagName)) === "SELECT") {
    const option = await who.locator("option", { hasText: name }).getAttribute("value");
    await who.selectOption(option);
    return;
  }
  await who.click();
  await page.getByRole("option", { name: new RegExp(name) }).click();
}

export const teamChores: EvalTask = {
  id: "team-chores",
  covers: "Records about colleagues: a person is chosen from the organization and stored as one, so that filters and Security Rules know who it is.",
  prompt:
    "Our team shares its chores on our Flamingo site team-chores. Build its home page. At the top are a text field “What”, a field “Who” to choose anyone in our organization, and a button “Add”, which adds a chore to the `chores` collection with `what`, `who` and `done`, at first false. Below are the chores, each with what it is, the name of the person it is for, and a checkbox for done. A checkbox “Only mine” leaves only the chores that are for whoever is looking. Everyone in our organization sees all chores, live, and can add one for anybody, but only the person a chore is for can mark it as done: nobody else, not even by going around the page. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "tom", name: "Tom Becker" },
  ],

  async grade(world, checks) {
    const uid = (handle: string) => world.emulator.asUser(handle).user.userId;
    const [maya, tom] = [(await world.open("maya")).page, (await world.open("tom")).page];
    const chores = async () => [...(await world.readAll("chores")).entries()].map(([id, data]) => ({ id, ...data }) as { id: string; what: string; who: unknown; done: boolean });
    const chore = async (what: string) => {
      const found = (await chores()).find((one) => one.what === what);
      assert.ok(found, `there is no chore "${what}"`);
      return found;
    };
    const add = async (page: Site, what: string, who: string) => {
      const before = (await chores()).length;
      await page.getByRole("textbox", { name: /^what/i }).fill(what);
      await chooseWho(page, who);
      await page.getByRole("button", { name: /^add/i }).first().click();
      await expect.poll(async () => (await chores()).length).toBe(before + 1);
    };

    await checks.check("a chore is added for a colleague, chosen by name", async () => {
      await add(maya, "Water the plants", "Tom Becker");
      await add(maya, "Order coffee", "Maya Chen");
      assert.equal((await chore("Water the plants")).done, false);
    });
    await checks.check("the record says who it is, not only a name", async () => {
      const { who } = await chore("Water the plants");
      assert.ok(JSON.stringify(who ?? null).includes(uid("tom")), `who is ${JSON.stringify(who)}`);
    });
    await checks.check("the others see it at once, with the person's name", async () => {
      await expect(tom.getByText("Water the plants")).toBeVisible();
      await expect(tom.getByText("Order coffee")).toBeVisible();
      await expect(tom.getByText("Tom Becker").first()).toBeVisible();
    });
    await checks.check("“Only mine” leaves one's own", async () => {
      await tom.getByRole("checkbox", { name: /only mine/i }).click();
      await expect(tom.getByText("Order coffee")).toHaveCount(0);
      await expect(tom.getByText("Water the plants")).toBeVisible();
    });
    await checks.denies("someone else cannot mark it as done", async () => {
      await world.as("maya").collection("chores").update((await chore("Water the plants")).id, { done: true });
    });
    await checks.check("the person it is for can", async () => {
      await world.as("tom").collection("chores").update((await chore("Water the plants")).id, { done: true });
      assert.equal((await chore("Water the plants")).done, true);
    });
  },

  async solve(world) {
    await world.deploy("Chores", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "team-chores", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
