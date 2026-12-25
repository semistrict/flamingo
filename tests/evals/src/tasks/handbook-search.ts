import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";

const CHAPTERS: Record<string, readonly string[]> = {
  "Working here": ["Vacation days", "Sick leave", "Parental leave", "Working from abroad", "Your first week", "Office hours"],
  Money: ["Expenses", "Travel booking", "Salary bands", "Company card", "Pension"],
  Security: ["Passwords", "Lost laptop", "Visitors in the office", "Phishing mails", "Customer data"],
  Engineering: ["Code review", "Releases", "Incidents", "On-call pay", "Test data", "Architecture decisions"],
};

const pages: SeedDocument[] = Object.entries(CHAPTERS).flatMap(([chapter, titles]) =>
  titles.map((title, order) => ({
    id: title.toLowerCase().replaceAll(/\W+/g, "-"),
    data: { title, chapter, order, body: `This page is about **${title.toLowerCase()}** and whom to ask.\n\n- First, read it.\n- Then ask #${chapter.toLowerCase().replace(" ", "-")}.\n` },
  })),
);

const APP = `import { useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Kbd, Markdown, Page, Row, Stack, useLive, useLocation, useShortcuts, useSite } from "flamingo/react";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "flamingo/command";

export default function App() {
  const { site } = useSite();
  const { path } = useLocation();
  const { records } = useLive("pages", { orderBy: [{ field: "order", dir: "asc" }], limit: 1000 });
  const [open, setOpen] = useState(false);
  useShortcuts({ "mod+k": () => setOpen(true) });
  const chapters = Object.entries(Object.groupBy(records, ({ data }) => data.chapter));
  const page = records.find(({ id }) => path === "/pages/" + id);

  return (
    <Page>
      <title>{page?.data.title ?? "Handbook"}</title>
      <Stack>
        <Row between>
          <a href="/">Handbook</a>
          <Button variant="outline" onClick={() => setOpen(true)}>Search <Kbd>⌘K</Kbd></Button>
        </Row>
        {page ? (
          <Card>
            <CardHeader><CardTitle>{page.data.title}</CardTitle></CardHeader>
            <CardContent><Markdown>{page.data.body}</Markdown></CardContent>
          </Card>
        ) : (
          chapters.map(([chapter, pages]) => (
            <Card key={chapter}>
              <CardHeader><CardTitle>{chapter}</CardTitle></CardHeader>
              <CardContent>
                <Stack gap="xs">{pages.map(({ id, data }) => <a key={id} href={"/pages/" + id}>{data.title}</a>)}</Stack>
              </CardContent>
            </Card>
          ))
        )}
      </Stack>
      <CommandDialog open={open} onOpenChange={setOpen} title="Search the handbook">
        <CommandInput placeholder="Search the handbook" />
        <CommandList>
          <CommandEmpty>No such page</CommandEmpty>
          {chapters.map(([chapter, pages]) => (
            <CommandGroup key={chapter} heading={chapter}>
              {pages.map(({ id, data }) => (
                <CommandItem key={id} onSelect={() => { setOpen(false); site.navigate("/pages/" + id); }}>{data.title}</CommandItem>
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </CommandDialog>
    </Page>
  );
}
`;

const RULES = `match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

export const handbookSearch: EvalTask = {
  id: "handbook-search",
  covers: "Choosing a library: a command palette comes from flamingo/command, opens by keyboard and on a phone, and leads to pages with addresses of their own.",
  prompt:
    "Our Flamingo site handbook-search has our handbook in the `pages` collection, each page with a `title`, a `chapter`, its `order` in it and a `body` in Markdown. Build the site: the home page lists all pages by chapter, and a click on one shows that page, at an address of its own that we can send to each other. From anywhere, ⌘K (Ctrl+K on Windows) opens a command palette: you type a part of a title, the arrow keys move through what fits, and Enter goes to the page. As phones have no such keys, a button “Search” opens it too. Everyone in our organization can read the handbook. Put it live when you're done.",
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) => world.seed("pages", pages),

  async grade(world, checks) {
    const { page } = await world.open("maya");
    const text = (title: string) => page.getByText(`This page is about ${title} and whom to ask.`);

    await checks.check("the palette comes from flamingo/command", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/command"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });
    await checks.check("the home page lists the pages by chapter", async () => {
      for (const name of ["Working here", "Engineering", "Vacation days", "Architecture decisions"]) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
    });
    await checks.check("a click on a page shows it, with its Markdown", async () => {
      await page.getByText("Expenses", { exact: true }).first().click();
      await expect(text("expenses")).toBeVisible();
      await expect(page.locator("strong", { hasText: "expenses" })).toBeVisible();
    });
    await checks.check("the shortcut, a part of a title and Enter lead to a page", async () => {
      await page.locator("body").press("ControlOrMeta+k");
      const field = page.getByRole("dialog").getByRole("combobox");
      await expect(field).toBeFocused();
      await field.pressSequentially("laptop");
      await expect(page.getByRole("option")).toHaveCount(1);
      await field.press("Enter");
      await expect(text("lost laptop")).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });
    await checks.check("the page has an address of its own", async () => {
      await page.owner().page().reload();
      await expect(text("lost laptop")).toBeVisible();
    });
    await checks.check("on a phone, the button opens the palette", async () => {
      const phone = (await world.open("maya", "phone")).page;
      await phone.getByRole("button", { name: /search/i }).first().tap();
      await phone.getByRole("dialog").getByRole("combobox").fill("vacat");
      await phone.getByRole("option", { name: /vacation days/i }).tap();
      await expect(phone.getByText("This page is about vacation days and whom to ask.")).toBeVisible();
    });
  },

  async solve(world) {
    await world.deploy("Handbook", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "handbook-search", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
