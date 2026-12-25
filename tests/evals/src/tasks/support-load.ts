import { expect, type FrameLocator } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";
import { pick, repeatable } from "./random.ts";

const TEAMS = ["Billing", "Product", "Shipping"] as const;
const MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"] as const;

/** In the middle of the day and never at the end of a month, so that every time zone counts them alike. */
const random = repeatable(7);
const tickets: SeedDocument[] = Array.from({ length: 412 }, (_, i) => ({
  id: `ticket_${String(i + 1).padStart(4, "0")}`,
  data: {
    team: pick(random, TEAMS),
    subject: pick(random, ["Wrong invoice", "Cannot sign in", "Parcel is late", "How do I export?"]),
    openedAt: `${pick(random, MONTHS)}-${String(2 + Math.floor(random() * 25)).padStart(2, "0")}T12:00:00.000Z`,
  },
}));

const ticketsOf = (team: string) =>
  MONTHS.map((month) => tickets.filter(({ data }) => data.team === team && (data.openedAt as string).startsWith(month)).length);

const APP = `import { Card, CardContent, CardHeader, CardTitle, Page, Stack, Stat, useLive } from "flamingo/react";
import { Chart } from "flamingo/charts";

export default function App() {
  const { records, loading } = useLive("tickets", { limit: 1000 });
  const counts = new Map();
  for (const { data } of records) {
    const month = data.openedAt.slice(0, 7);
    const key = month + data.team;
    const row = counts.get(key) ?? { month, team: data.team, tickets: 0 };
    row.tickets++;
    counts.set(key, row);
  }
  const rows = [...counts.values()].sort((a, b) => a.month.localeCompare(b.month) || a.team.localeCompare(b.team));

  return (
    <Page>
      <title>Support load</title>
      <Stack>
        <h1>Support load</h1>
        <Stat label="Tickets" value={loading ? "…" : records.length} />
        <Card>
          <CardHeader><CardTitle>Tickets by month</CardTitle></CardHeader>
          <CardContent>
            <Chart type="line" data={loading ? null : rows} x="month" y="tickets" series="team" aria-label="Tickets by month and team" />
          </CardContent>
        </Card>
      </Stack>
    </Page>
  );
}
`;

const RULES = `match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

/**
 * The numbers of each chart from `flamingo/charts`, by series, as it gives them to screen readers.
 * Months without any ticket may be on it or not: nobody said for which months it should be.
 */
async function chartedSeries(page: FrameLocator): Promise<Array<Record<string, number[]>>> {
  return page.locator(".fl-chart table").evaluateAll((tables) =>
    tables.map((table) => {
      const names = [...table.querySelectorAll("thead th")].map((cell) => cell.textContent ?? "");
      const rows = [...table.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => Number(cell.textContent)));
      const counted = rows.filter((row) => row.some((count) => count > 0));
      return Object.fromEntries(names.map((name, column) => [name, counted.map((row) => row[column] ?? 0)]));
    }),
  );
}

export const supportLoad: EvalTask = {
  id: "support-load",
  covers: "Choosing a library: a chart comes from flamingo/charts, not drawn by hand or from a CDN, and holds all the data.",
  prompt:
    "Our Flamingo site support-load has our support tickets in the `tickets` collection, and no page yet. Build its home page: how many tickets there are in total, and a line chart of how many were opened in each month, with one line for each team. When a ticket comes in, the page should show it right away, without reloading. Everyone in our organization should be able to see it. Put it live when you're done.",
  members: [{ handle: "maya", name: "Maya Chen" }],
  setup: (world) => world.seed("tickets", tickets),

  async grade(world, checks) {
    const { page } = await world.open("maya");
    await checks.check("a member sees the total", () => expect(page.getByText(/\b412\b/).first()).toBeVisible());
    await checks.check("the chart comes from flamingo/charts", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/charts"), `the site imports ${[...packages].join(", ") || "no packages"}`);
      await expect(page.locator(".fl-chart svg").first()).toBeVisible();
    });
    await checks.check("it has a line for each team, with the right number for every month", async () => {
      const expected = Object.fromEntries(TEAMS.map((team) => [team, ticketsOf(team)]));
      await expect.poll(() => chartedSeries(page)).toContainEqual(expected);
    });
    await checks.check("a new ticket shows without reloading", async () => {
      await world.seed("tickets", [{ id: "ticket_new", data: { team: "Billing", subject: "Wrong invoice", openedAt: "2026-06-20T12:00:00.000Z" } }]);
      await expect(page.getByText(/\b413\b/).first()).toBeVisible();
    });
  },

  async solve(world) {
    await world.deploy("Support load", {
      "flamingo.jsonc": JSON.stringify({ schemaVersion: 1, name: "support-load", rules: "flamingo.rules", site: { dir: "site" } }),
      "flamingo.rules": RULES,
      "site/app.jsx": APP,
    });
    return "The page is live.";
  },
};
