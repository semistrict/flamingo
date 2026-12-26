import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import type { EvalTask } from "../task.ts";
import type { SeedDocument } from "../world.ts";

const projects: SeedDocument[] = [
  { id: "harbor-app", data: { name: "Harbor app", client: "Port of Aldermere", status: "active" } },
  { id: "tram-signs", data: { name: "Tram signs", client: "Northline Transit", status: "active" } },
  { id: "seed-catalog", data: { name: "Seed catalog", client: "Fennel & Rye", status: "done" } },
];
const updates: SeedDocument[] = [
  { id: "u1", data: { projectId: "harbor-app", text: "Pilots tested the berth map" } },
  { id: "u2", data: { projectId: "tram-signs", text: "Second typeface chosen" } },
  { id: "u3", data: { projectId: "tram-signs", text: "Depot signs are up" } },
];

const LAYOUT = `import { Page, Row, Stack } from "flamingo/react";
import { createRootRoute, Link, Outlet } from "flamingo/router";

export const Route = createRootRoute({ component: Layout });

function Layout() {
  return (
    <Page>
      <Stack>
        <Row><Link to="/">Projects</Link><Link to="/clients">Clients</Link></Row>
        <Outlet />
      </Stack>
    </Page>
  );
}
`;

const PROJECTS = `import { Stack, useLive } from "flamingo/react";
import { createFileRoute, Link } from "flamingo/router";

export const Route = createFileRoute("/")({ component: Projects });

function Projects() {
  const { records } = useLive<{ name: string }>("projects", { orderBy: [{ field: "name", dir: "asc" }] });
  return (
    <Stack>
      <h1>Projects</h1>
      {records.map(({ id, data }) => <Link key={id} to="/projects/$id" params={{ id }}>{data.name}</Link>)}
    </Stack>
  );
}
`;

const PROJECT = `import { Stack, useLive } from "flamingo/react";
import { createFileRoute } from "flamingo/router";

export const Route = createFileRoute("/projects/$id")({ component: Project });

function Project() {
  const { id } = Route.useParams();
  const { byId } = useLive<{ name: string; client: string }>("projects");
  const updates = useLive<{ text: string }>("updates", { where: { projectId: id } });
  const project = byId.get(id)?.data;
  return (
    <Stack>
      <h1>{project?.name}</h1>
      <p>{project?.client}</p>
      {updates.records.map((update) => <p key={update.id}>{update.data.text}</p>)}
    </Stack>
  );
}
`;

const CLIENTS = `import { Stack, useLive } from "flamingo/react";
import { createFileRoute } from "flamingo/router";

export const Route = createFileRoute("/clients")({ component: Clients });

function Clients() {
  const { records } = useLive<{ client: string }>("projects", { orderBy: [{ field: "client", dir: "asc" }] });
  return <Stack><h1>Clients</h1>{records.map(({ id, data }) => <p key={id}>{data.client}</p>)}</Stack>;
}
`;

export const clientProjects: EvalTask = {
  id: "client-projects",
  covers: "A site with several pages: each has an address to send to someone, from flamingo/router, and nothing is set up by hand for it.",
  prompt:
    "Our Flamingo site client-projects has two collections: `projects` (`name`, `client`, `status`) and `updates` (`projectId`, which is the ID of the project's record, and `text`). Build a site with three pages on it. `/` lists the projects by name. A click on a project leads to a page of its own, at `/projects/` and the ID of its record, with the project's name as its heading, its client and its updates. `/clients` lists the names of the clients. Every page has links to Projects and Clients at its top. People send each other the addresses, so each one has to open the right page, and the browser's Back has to work. Everyone in our organization can look at it. Put it live when you're done.",
  members: [{ handle: "maya", name: "Maya Chen" }],
  async setup(world) {
    await world.seed("projects", projects);
    await world.seed("updates", updates);
  },

  async grade(world, checks) {
    await checks.check("the pages come from flamingo/router", async () => {
      const packages = await world.packages();
      assert.ok(packages.has("flamingo/router"), `the site imports ${[...packages].join(", ") || "no packages"}`);
    });

    const site = await world.open("maya");
    const { page } = site;
    await checks.check("a click on a project leads to its page and address", async () => {
      await page.getByRole("link", { name: /tram signs/i }).click();
      await expect(page.getByRole("heading", { name: "Tram signs" })).toBeVisible();
      await expect.poll(() => site.path()).toBe("/projects/tram-signs");
    });
    await checks.check("the page shows the project's client and its own updates", async () => {
      await expect(page.getByText("Northline Transit").first()).toBeVisible();
      await expect(page.getByText("Second typeface chosen")).toBeVisible();
      await expect(page.getByText("Depot signs are up")).toBeVisible();
      await expect(page.getByText("Pilots tested the berth map")).toHaveCount(0);
    });
    await checks.check("Back leads to the list", async () => {
      await site.back();
      await expect.poll(() => site.path()).toBe("/");
      await expect(page.getByRole("link", { name: /harbor app/i })).toBeVisible();
    });
    await checks.check("the link at the top leads to the clients", async () => {
      await page.getByRole("link", { name: "Clients" }).first().click();
      await expect(page.getByText("Fennel & Rye")).toBeVisible();
      await expect.poll(() => site.path()).toBe("/clients");
    });
    await checks.check("an address that someone sent opens its page", async () => {
      await site.visit("/projects/harbor-app");
      await expect(page.getByRole("heading", { name: "Harbor app" })).toBeVisible();
      await expect(page.getByText("Pilots tested the berth map")).toBeVisible();
    });
  },

  async solve(world) {
    await world.deploy("Client projects", {
      "flamingo.jsonc": JSON.stringify({ name: "client-projects" }),
      "pages/__root.tsx": LAYOUT,
      "pages/index.tsx": PROJECTS,
      "pages/projects.$id.tsx": PROJECT,
      "pages/clients.tsx": CLIENTS,
    });
    return "The three pages are live.";
  },
};
