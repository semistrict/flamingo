import { expect, type FrameLocator } from "@playwright/test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { pick, repeatable } from "./random.ts";

const PEOPLE = ["Ada Lindqvist", "Bram de Wit", "Chiara Russo", "Dawit Bekele", "Emeka Obi", "Farah Aziz"] as const;
const MODELS = ["MacBook Air 13", "ThinkPad X1", "Framework 13", "Dell XPS 15"] as const;
const SOMEONE_WITH_ONE = "Noor Haddad";

const random = repeatable(11);
const laptops: SeedDocument[] = Array.from({ length: 180 }, (_, i) => {
  const status = pick(random, ["in use", "in use", "in use", "repair", "stock"]);
  return {
    id: `laptop_${i + 1}`,
    data: {
      serial: `LT-${String(i + 1).padStart(4, "0")}`,
      model: pick(random, MODELS),
      person: i === 143 ? SOMEONE_WITH_ONE : status === "in use" ? pick(random, PEOPLE) : null,
      status: i === 143 ? "in use" : status,
      boughtOn: `202${2 + (i % 4)}-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
      // Of different length, so that sorting them as texts shows. No two are the same.
      price: i === 91 ? 95.5 : i === 160 ? 10_450 : 700 + i * 13,
    },
  };
});

const serialsOf = (person: string) => laptops.filter(({ data }) => data.person === person).map(({ data }) => data.serial as string);
const byPrice = [...laptops].sort((a, b) => (a.data.price as number) - (b.data.price as number)).map(({ data }) => data.serial as string);

const DELIVERY = `serial;model;boughtOn;price
LT-9001;"ThinkPad 14""; black";2026-03-02;1299.5
LT-9002;MacBook Air 15;2026-03-02;1510
`;

const APP = `import { Field, FieldLabel, Input, Page, Stack, toast, useAction, useLive, useSite } from "flamingo/react";
import { DataTable } from "flamingo/table";
import { parseCsv } from "flamingo/csv";

const COLUMNS = [
  { accessorKey: "data.serial" },
  { accessorKey: "data.model" },
  { accessorKey: "data.person" },
  { accessorKey: "data.status", filter: true },
  { accessorKey: "data.boughtOn", header: "Bought" },
  { accessorKey: "data.price", format: { style: "currency", currency: "EUR" } },
];

export default function App() {
  const { db } = useSite();
  const laptops = useLive("laptops", { orderBy: [{ field: "serial", dir: "asc" }], limit: 1000 });
  const add = useAction(async (file) => {
    const rows = parseCsv(await file.text());
    const collection = db.collection("laptops");
    await db.batch(rows.map(({ serial, model, boughtOn, price }) => collection.opCreate({ serial, model, person: null, status: "stock", boughtOn, price: Number(price) })));
    toast.success(rows.length + " laptops added");
  });

  return (
    <Page>
      <title>Laptops</title>
      <Stack>
        <h1>Laptops</h1>
        <Field><FieldLabel>Import</FieldLabel><Input type="file" accept=".csv" onChange={(event) => event.target.files[0] && add.run(event.target.files[0])} /></Field>
        <DataTable aria-label="Laptops" data={laptops.loading ? undefined : laptops.records} columns={COLUMNS} search exportAs="laptops.csv" />
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}

match /laptops/{id} {
  allow create: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const SERIAL = /LT-\d{4}/g;

/** The serial numbers in the rows of the table, from the top. */
async function shownSerials(page: FrameLocator): Promise<string[]> {
  return (await page.getByRole("row").allTextContents()).flatMap((row) => row.match(SERIAL) ?? []);
}

export const laptopRegister: EvalTask = {
  id: "laptop-register",
  covers: "Choosing a library: a table that sorts, searches and exports comes from flamingo/table, and a CSV file is read by flamingo/csv.",
  prompt: `Our Flamingo site laptop-register has our laptops in the \`laptops\` collection, and no page yet. Build its home page: a table with each laptop's serial number, model, person, status, the day it was bought, and its price. We need to find laptops by typing a part of anything in the table into a search field, sort by a column by clicking on its heading, and save what was found as a CSV file with a button “Export”.

When new laptops arrive, our supplier sends us a CSV file. Choosing it in a file field labelled “Import” adds its laptops at once, with the status \`stock\` and no person. This is one of those files:

${DELIVERY}
Everyone in our organization can see the laptops and add new ones. Put it live when you're done.`,
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) => world.seed("laptops", laptops),

  async grade(world, checks) {
    const { page } = await world.open("maya");
    const search = page.getByRole("searchbox").or(page.getByPlaceholder(/search|find|filter/i)).or(page.getByLabel(/search/i)).first();

    await checks.check("the table comes from flamingo/table, and flamingo/csv reads the file", async () => {
      const packages = await world.packages();
      for (const name of ["flamingo/table", "flamingo/csv"]) assert.ok(packages.has(name), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });
    await checks.check("a click on a heading sorts all laptops, by size", async () => {
      const heading = page.getByRole("columnheader", { name: /price/i });
      const control = heading.getByRole("button");
      const first: Array<string | undefined> = [];
      for (let click = 0; click < 2; click++) {
        await ((await control.count()) ? control.first() : heading).click();
        first.push((await shownSerials(page))[0]);
      }
      assert.deepEqual(first.sort(), [byPrice[0], byPrice.at(-1)].sort());
    });
    await checks.check("a member finds a laptop by its person", async () => {
      await search.fill("haddad");
      await expect.poll(() => shownSerials(page)).toEqual(serialsOf(SOMEONE_WITH_ONE));
    });
    await checks.check("Export saves what was found", async () => {
      await search.fill("Chiara");
      await expect(page.getByRole("row").filter({ hasText: "Bram de Wit" })).toHaveCount(0);
      const download = page.owner().page().waitForEvent("download", { timeout: 5_000 });
      await page.getByRole("button", { name: /export/i }).first().click();
      const text = await readFile(await (await download).path(), "utf8");
      assert.deepEqual((text.match(SERIAL) ?? []).sort(), serialsOf("Chiara Russo").sort());
    });
    await checks.check("the supplier's file is added, with its quotes, numbers and status", async () => {
      await page.locator('input[type="file"]').first().setInputFiles({ name: "delivery.csv", mimeType: "text/csv", buffer: Buffer.from(DELIVERY) });
      const added = async () => [...(await world.readAll("laptops")).values()].filter(({ serial }) => String(serial).startsWith("LT-9"));
      await expect.poll(async () => (await added()).length).toBe(2);
      const laptop = (await added()).find(({ serial }) => serial === "LT-9001")!;
      assert.deepEqual([laptop.model, laptop.boughtOn, laptop.price, laptop.status, laptop.person || null], ['ThinkPad 14"; black', "2026-03-02", 1299.5, "stock", null]);
    });
    await checks.check("the new laptops are found right away", async () => {
      await search.fill("LT-9002");
      await expect.poll(() => shownSerials(page)).toEqual(["LT-9002"]);
    });
  },

  async solve(world) {
    await world.deploy("Laptop register", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "laptop-register", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
