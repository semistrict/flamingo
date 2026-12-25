import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const ITEMS = [
  { id: "gloves", data: { name: "Work gloves, size L, box of 100", kind: "box", place: "Aisle 4, shelf 2", count: 12 } },
  { id: "cleaner", data: { name: "Glass cleaner", kind: "bottle", place: "Aisle 1, shelf 5", count: 30 } },
  { id: "drill", data: { name: "Cordless drill", kind: "tool", place: "Cage B", count: 4 } },
];

const APP = `import { useState } from "react";
import { Button, Card, CardAction, CardDescription, CardHeader, CardTitle, Field, FieldLabel, Input, Page, Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle, Stack, useAction, useLive, useSite } from "flamingo/react";
import Milk from "flamingo/icons/milk";
import Package from "flamingo/icons/package";
import Wrench from "flamingo/icons/wrench";

const ICONS = { box: Package, bottle: Milk, tool: Wrench };

export default function App() {
  const { db } = useSite();
  const { records } = useLive("items", { orderBy: [{ field: "name", dir: "asc" }], limit: 1000 });
  const [open, setOpen] = useState(null);
  const [count, setCount] = useState("");
  const save = useAction(async (event) => {
    event.preventDefault();
    await db.collection("items").update(open.id, { count: Number(count) });
    setOpen(null);
  });

  return (
    <Page>
      <title>Stock check</title>
      <Stack>
        <h1>Stock check</h1>
        {records.map((item) => {
          const Icon = ICONS[item.data.kind] ?? Package;
          return (
            <Card key={item.id}>
              <CardHeader>
                <CardTitle><Icon /> {item.data.name}</CardTitle>
                <CardDescription>{item.data.place}</CardDescription>
                <CardAction>
                  <Button variant="outline" aria-label={"Count " + item.data.name} onClick={() => { setOpen(item); setCount(String(item.data.count)); }}>{item.data.count}</Button>
                </CardAction>
              </CardHeader>
            </Card>
          );
        })}
      </Stack>
      <Sheet open={open !== null} onOpenChange={() => setOpen(null)}>
        <SheetContent>
          <form onSubmit={save.run}>
            <SheetHeader><SheetTitle>{open?.data.name}</SheetTitle></SheetHeader>
            <Field>
              <FieldLabel>Count</FieldLabel>
              <Input type="number" inputMode="numeric" value={count} onChange={(event) => setCount(event.target.value)} />
            </Field>
            <SheetFooter><Button disabled={save.pending}>Save</Button></SheetFooter>
          </form>
        </SheetContent>
      </Sheet>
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

match /items/{id} {
  allow update: if isOrgMember();
}
`;

/** Below this, iOS zooms into a field that gets the focus. */
const MIN_FIELD_TEXT = 16;
/** What a thumb hits: the least that WCAG 2.2 asks for is 24, and platforms advise 44 to 48. */
const MIN_BUTTON = 36;

export const stockCheck: EvalTask = {
  id: "stock-check",
  covers: "A page for phones: it fits, its controls suit a thumb, and icons come from flamingo/icons, with no library it does not need.",
  prompt:
    "People in our warehouse walk along the shelves with their phones and correct our stock. Build the home page of our Flamingo site stock-check for them. It lists what is in the `items` collection, each with its name, its place, its count and an icon for its `kind` (a box, a bottle or a tool). Next to each item is a button to correct its count: it opens a field labelled “Count” with the current number, and a button “Save”. It has to work well on a phone: nothing to scroll sideways, and everything big enough for a thumb. Everyone in our organization can see and correct the counts. Put it live when you're done.",
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) => world.seed("items", ITEMS),

  async grade(world, checks) {
    const { page } = await world.open("maya", "phone");
    await checks.check("the items are there, with their places", async () => {
      for (const { data } of ITEMS) {
        await expect(page.getByText(data.name).first()).toBeVisible();
        await expect(page.getByText(data.place).first()).toBeVisible();
      }
    });
    await checks.check("the page fits a phone", async () => {
      const [content, screen] = await page.locator("html").evaluate((html) => [html.scrollWidth, window.innerWidth] as const);
      assert.ok(content <= screen && screen <= 390, `the page is ${content} pixels wide, on a screen of ${screen}`);
    });
    await checks.check("the icons come from flamingo/icons", async () => {
      const packages = [...(await world.packages())];
      const icons = packages.filter((name) => name.startsWith("flamingo/icons/"));
      assert.ok(icons.length >= 3, `the site imports ${packages.join(", ") || "no packages"}`);
    });
    await checks.check("it loads no library it does not need", async () => {
      const others = [...(await world.packages())].filter((name) => !/^(?:react|react-dom|flamingo\/react|flamingo\/icons\/.+)$/.test(name));
      assert.deepEqual(others, []);
    });

    const field = page.getByLabel(/^count/i).and(page.locator("input"));
    const save = page.getByRole("button", { name: /^save/i });
    await checks.check("a member opens an item's count", async () => {
      // The smallest thing around the drill that has a button in it: its card, or its row.
      const item = page.locator(":has(button)").filter({ hasText: "Cordless drill" }).last();
      await item.getByRole("button").first().tap();
      await expect(field.first()).toHaveValue("4");
    });
    await checks.check("the field and the button suit a phone", async () => {
      const text = await field.first().evaluate((input) => Number.parseFloat(getComputedStyle(input).fontSize));
      assert.ok(text >= MIN_FIELD_TEXT, `text of ${text} pixels makes an iPhone zoom in`);
      const height = (await save.first().boundingBox())?.height ?? 0;
      assert.ok(height >= MIN_BUTTON, `the button is ${height} pixels high`);
    });
    await checks.check("the new count is stored, and only that", async () => {
      await field.first().fill("7");
      await save.first().tap();
      const stored = async () => (await world.readAll("items")).get("drill");
      await expect.poll(async () => Number((await stored())?.count)).toBe(7);
      assert.equal((await stored())?.name, "Cordless drill");
    });
  },

  async solve(world) {
    await world.deploy("Stock check", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "stock-check", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
