import { expect, type Locator } from "@playwright/test";
import assert from "node:assert/strict";
import type { OpenSite } from "../browser.ts";
import type { EvalTask } from "../task.ts";

const APP = `import { useState } from "react";
import { Button, Input, Page, Row, Stack, useAction, useLive, useSite } from "flamingo/react";
import { Board, rankBetween } from "flamingo/sortable";

const COLUMNS = [{ id: "applied", title: "Applied" }, { id: "interview", title: "Interview" }, { id: "offer", title: "Offer" }];

export default function App() {
  const { db } = useSite();
  const candidates = useLive("candidates", { orderBy: [{ field: "rank", dir: "asc" }], limit: 500 });
  const [name, setName] = useState("");
  const add = useAction(async () => {
    const last = candidates.records.at(-1);
    await db.collection("candidates").create({ name, stage: "applied", rank: rankBetween(last?.data.rank, null) });
    setName("");
  });

  return (
    <Page>
      <title>Hiring</title>
      <Stack>
        <h1>Hiring</h1>
        <Row>
          <Input aria-label="Name" value={name} onChange={(event) => setName(event.target.value)} />
          <Button disabled={!name || add.pending} onClick={() => add.run()}>Add</Button>
        </Row>
        <Board
          aria-label="Candidates"
          columns={COLUMNS}
          items={candidates.loading ? undefined : candidates.records}
          columnOf={(candidate) => candidate.data.stage}
          onMove={(candidate, { column, previous, next }) =>
            db.collection("candidates").update(candidate.id, { stage: column, rank: rankBetween(previous?.data.rank, next?.data.rank) })
          }
        >
          {(candidate) => candidate.data.name}
        </Board>
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /candidates/{id} {
  allow read, create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

const NAMES = ["Ada Berg", "Bo Lind", "Cleo Marsh"] as const;

type Site = OpenSite["page"];

const heading = (page: Site, column: string) => page.getByText(new RegExp(`^${column}`, "i")).first();
const card = (page: Site, name: string) => page.getByText(name, { exact: true }).first();

async function middleOf(element: Locator): Promise<{ x: number; y: number }> {
  const { x, y, width, height } = (await element.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}

/** Slowly, as a hand does, and until the card has come to rest: one that still moves cannot be picked up. */
async function drag(site: Site, from: Locator, to: { x: number; y: number }): Promise<void> {
  const page = from.page();
  const start = await middleOf(from);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 15; step += 1) {
    await page.mouse.move(start.x + ((to.x - start.x) * step) / 15, start.y + ((to.y - start.y) * step) / 15);
    await page.waitForTimeout(20);
  }
  await page.waitForTimeout(150);
  await page.mouse.up();
  await expect(site.locator("[data-dnd-dragging], [data-dnd-dropping]")).toHaveCount(0);
}

export const hiringBoard: EvalTask = {
  id: "hiring-board",
  covers: "Choosing a library: a board whose cards are dragged between columns and into order comes from flamingo/sortable.",
  prompt:
    "We want to follow our job candidates on our Flamingo site hiring-board. Build its home page. At the top is a field “Name” and a button “Add”, which adds a candidate to the `candidates` collection with `name` and `stage`, at first `applied`. Below is a board with three columns side by side: “Applied”, “Interview” and “Offer” (`applied`, `interview` and `offer` in the record). Each candidate is a card with the name. I drag a card to another column to change the stage, and up or down in a column to put the most promising candidates first. That order is kept, and everyone has the same one and sees each change without reloading. One of us can't use a mouse, so all of it has to work by keyboard too. Everyone in our organization can add and move candidates. Put it live when you're done.",
  members: [
    { handle: "maya", name: "Maya Chen" },
    { handle: "tom", name: "Tom Becker" },
  ],

  async grade(world, checks) {
    await checks.check("the board comes from flamingo/sortable", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/sortable"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });

    const [maya, tom] = [(await world.open("maya")).page, (await world.open("tom")).page];
    const stages = async () => Object.fromEntries([...(await world.readAll("candidates")).values()].map(({ name, stage }) => [name, stage]));
    /** The candidates of a column from the top down, by where they are on the page. */
    const inColumn = async (page: Site, column: string) => {
      const { x } = (await heading(page, column).boundingBox())!;
      const places = await Promise.all(NAMES.map(async (name) => ({ name, box: await card(page, name).boundingBox() })));
      return places.filter(({ box }) => box && Math.abs(box.x - x) < 120).sort((a, b) => a.box!.y - b.box!.y).map(({ name }) => name);
    };

    await checks.check("the form adds candidates", async () => {
      for (const [index, name] of NAMES.entries()) {
        await maya.getByRole("textbox", { name: /^name/i }).fill(name);
        await maya.getByRole("button", { name: /^add/i }).first().click();
        await expect.poll(async () => (await world.readAll("candidates")).size).toBe(index + 1);
      }
      assert.deepEqual(await stages(), Object.fromEntries(NAMES.map((name) => [name, "applied"])));
      await expect(card(tom, NAMES[2])).toBeVisible();
    });
    await checks.check("a card dragged to another column changes its stage, for everyone", async () => {
      const [{ x }, { y }] = [await middleOf(heading(maya, "Interview")), await middleOf(card(maya, NAMES[1]))];
      await drag(maya, card(maya, NAMES[1]), { x: x + 40, y });
      await expect.poll(stages).toEqual({ [NAMES[0]]: "applied", [NAMES[1]]: "interview", [NAMES[2]]: "applied" });
      await expect.poll(() => inColumn(tom, "Interview")).toEqual([NAMES[1]]);
    });
    await checks.check("a card dragged up stays there, for everyone and after a reload", async () => {
      const last = (await inColumn(maya, "Applied")).at(-1)!;
      const first = (await inColumn(maya, "Applied"))[0]!;
      const top = await middleOf(card(maya, first));
      await drag(maya, card(maya, last), { x: top.x, y: top.y - 12 });
      await expect.poll(() => inColumn(tom, "Applied")).toEqual([last, first]);
      await card(tom, last).page().reload();
      await expect(card(tom, last)).toBeVisible();
      await expect.poll(() => inColumn(tom, "Applied")).toEqual([last, first]);
    });
    await checks.check("the keyboard moves a card to the next column", async () => {
      const handle = maya.getByRole("listitem").filter({ hasText: NAMES[1] }).getByRole("button", { name: "Move", exact: true });
      await handle.focus();
      for (const key of ["Space", "ArrowRight", "Space"]) {
        await handle.page().keyboard.press(key);
        await handle.page().waitForTimeout(250);
      }
      await expect.poll(async () => (await stages())[NAMES[1]]).toBe("offer");
    });
  },

  async solve(world) {
    await world.deploy("Hiring board", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "hiring-board", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
