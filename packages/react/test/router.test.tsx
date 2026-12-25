import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { createRootRoute, createRoute, createRouter, Link, Outlet, RouterProvider } from "../src/router/index.ts";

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

const renderRouter = (router = makeRouter()) => act(async () => render(<RouterProvider router={router} />));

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

  it("says so where there is no page", async () => {
    window.history.replaceState(null, "", "/nowhere");
    await renderRouter();
    expect(await screen.findByText("There is no page here")).toBeTruthy();
    await follow("Go to the start");
    expect(await screen.findByRole("heading", { name: "Start" })).toBeTruthy();
  });
});
