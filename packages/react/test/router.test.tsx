import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, SidebarMenuButton, SidebarProvider } from "../src/components/sidebar.tsx";
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider, type AnyRouter } from "../src/router/index.ts";

/** Outside a site's frame, where the address is the browser's own. `site-router.spec.ts` tests it in a site. */
function makeRouter(start = "Start") {
  const root = createRootRoute({
    component: () => (
      <>
        <Link to="/">Home</Link>
        <Link to="/tasks/$id" params={{ id: "a b" }}>Task</Link>
        <Outlet />
      </>
    ),
  });
  const home = createRoute({ getParentRoute: () => root, path: "/", component: () => <h1>{start}</h1> });
  const task = createRoute({ getParentRoute: () => root, path: "/tasks/$id", component: () => <h1>Task {task.useParams().id}</h1> });
  return createRouter({ routeTree: root.addChildren([home, task]) });
}

const renderRouter = (router: AnyRouter = makeRouter()) => act(async () => render(<RouterProvider router={router} />));

const follow = (name: string) => act(async () => void fireEvent.click(screen.getByRole("link", { name })));

describe("flamingo/router", () => {
  beforeEach(() => window.history.replaceState(null, "", "/"));

  it("shows the page of the address, and changes the address by a link", async () => {
    await renderRouter();
    expect(await screen.findByRole("heading", { name: "Start" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Home" }).getAttribute("aria-current")).toBe("page");
    await follow("Task");
    expect(await screen.findByRole("heading", { name: "Task a b" })).toBeTruthy();
    expect(window.location.pathname).toBe("/tasks/a%20b");
  });

  it("shows a router that takes the place of another, as after a hot update", async () => {
    const { rerender } = await renderRouter();
    await act(async () => rerender(<RouterProvider router={makeRouter("Started again")} />));
    expect(await screen.findByRole("heading", { name: "Started again" })).toBeTruthy();
    await follow("Task");
    expect(await screen.findByRole("heading", { name: "Task a b" })).toBeTruthy();
  });

  it("fades from one page to another, and not as the search changes", async () => {
    const started: string[][] = [];
    vi.stubGlobal("CSS", { supports: () => true });
    Object.assign(document, {
      startViewTransition: ({ update, types }: { update: () => Promise<void>; types: string[] }) => {
        started.push(types);
        return { updateCallbackDone: update() };
      },
    });
    try {
      const router = makeRouter();
      await renderRouter(router);
      expect(started).toEqual([]);
      await act(async () => router.navigate({ to: "/", search: { q: "a" } as never }));
      expect(window.location.search).toBe("?q=a");
      expect(started).toEqual([]);
      await follow("Task");
      expect(await screen.findByRole("heading", { name: "Task a b" })).toBeTruthy();
      expect(started).toEqual([["page"]]);
    } finally {
      Reflect.deleteProperty(document, "startViewTransition");
      vi.unstubAllGlobals();
    }
  });

  it("says so where there is no page", async () => {
    window.history.replaceState(null, "", "/nowhere");
    await renderRouter();
    expect(await screen.findByText("There is no page here")).toBeTruthy();
    await follow("Go to the start");
    expect(await screen.findByRole("heading", { name: "Start" })).toBeTruthy();
  });

  it("marks where the viewer is in a sidebar of links", async () => {
    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar>
            <SidebarMenuButton render={<Link to="/" />}>Inbox</SidebarMenuButton>
            <SidebarMenuButton render={<Link to="/tasks/$id" params={{ id: "1" }} />}>Tasks</SidebarMenuButton>
          </Sidebar>
        </SidebarProvider>
      ),
    });
    const pages = ["/", "/tasks/$id"].map((path) => createRoute({ getParentRoute: () => root, path }));
    await renderRouter(createRouter({ routeTree: root.addChildren(pages) }));
    const current = () => screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page").map((link) => link.textContent);
    expect(current()).toEqual(["Inbox"]);
    await follow("Tasks");
    expect(current()).toEqual(["Tasks"]);
  });
});
