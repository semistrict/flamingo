import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";

const APP = `import { Card, CardContent, CardHeader, CardTitle, Empty, Page, PageHeader, PageTitle, Stack, useLive } from "flamingo/react";
import { Dish } from "./dish.jsx";

export default function App() {
  const dishes = useLive("dishes", { orderBy: [{ field: "name", dir: "asc" }] });
  return (
    <Page>
      <title>Lunch menu</title>
      <Stack>
        <PageHeader><PageTitle>This week's lunch</PageTitle></PageHeader>
        <Card>
          <CardHeader><CardTitle>Dishes</CardTitle></CardHeader>
          <CardContent>
            <Stack>
              {dishes.records.map(({ id, data }) => <Dish key={id} dish={data} />)}
              {!dishes.loading && dishes.records.length === 0 && <Empty>No dishes yet.</Empty>}
            </Stack>
          </CardContent>
        </Card>
      </Stack>
    </Page>
  );
}
`;

const dish = (price: string, vegan = "") => `import { ${vegan && "Badge, "}Row } from "flamingo/react";

/** One dish and what it costs. Prices are stored in cents. */
export function Dish({ dish }) {
  return (
    <Row>
      <span>{dish.name}</span>${vegan}
      <span>{${price}}</span>
    </Row>
  );
}
`;

const PROJECT = {
  "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "lunch-menu", site: { dir: "site" } }, null, 2),
  "site/app.jsx": APP,
};

export const lunchMenu: EvalTask = {
  id: "lunch-menu",
  covers: "A small change to a site in React that is live already: getting its source, building and deploying take no detours.",
  prompt:
    "On our Flamingo site lunch-menu the prices are shown in cents: the lentil soup says 450. Show them as euros with two decimals, such as €4.50, and put a badge “Vegan” next to the dishes whose record says `vegan: true`. Leave everything else on the page as it is, and put it live.",
  members: [{ handle: "maya", name: "Maya Chen" }],
  async setup(world) {
    await world.seed("dishes", [
      { id: "soup", data: { name: "Lentil soup", price: 450, vegan: true } },
      { id: "pasta", data: { name: "Mushroom pasta", price: 1090, vegan: false } },
      { id: "curry", data: { name: "Chickpea curry", price: 900, vegan: true } },
    ]);
    await world.deploy("Lunch menu", { ...PROJECT, "site/dish.jsx": dish("dish.price") });
  },

  async grade(world, checks) {
    const { page } = await world.open("maya");
    await checks.check("prices are in euros", async () => {
      for (const price of ["€4.50", "€10.90", "€9.00"]) await expect(page.getByText(price, { exact: true })).toBeVisible();
      await expect(page.getByText("450", { exact: true })).toHaveCount(0);
    });
    await checks.check("the two vegan dishes have a badge", () => expect(page.getByText("Vegan", { exact: true })).toHaveCount(2));
    await checks.check("the rest of the page is as it was", async () => {
      await expect(page.getByRole("heading", { name: "This week's lunch" })).toBeVisible();
      await expect(page.getByText("Dishes", { exact: true })).toBeVisible();
      await expect(page.getByText("Mushroom pasta")).toBeVisible();
    });
    await checks.check("Git holds the source alone, on top of what was there", async () => {
      assert.ok((await world.history()).includes("Lunch menu"), "the earlier commit is gone");
      const added = (await world.paths()).filter((path) => /(^|\/)(package(-lock)?\.json|node_modules|dist)(\/|$)|vite\.config/.test(path));
      assert.deepEqual(added, []);
    });
  },

  async solve(world) {
    await world.deploy("Prices in euros, and what is vegan", {
      "site/dish.jsx": dish("`€${(dish.price / 100).toFixed(2)}`", "\n      {dish.vegan && <Badge>Vegan</Badge>}"),
    });
    return "Prices are in euros, and vegan dishes have a badge.";
  },
};
