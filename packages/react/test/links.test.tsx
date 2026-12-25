import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderApp } from "./support/render-app.tsx";

/** Follows a link in the app, and says where the site went. */
async function click(props: React.ComponentProps<"a">, event: MouseEventInit = {}) {
  const { fake } = await renderApp(() => <a {...props}>go</a>);
  let left = false;
  act(() => {
    left = fireEvent.click(screen.getByText("go"), { button: 0, ...event });
  });
  return { left, to: fake.navigations.map(({ to }) => to) };
}

describe("links in the app", () => {
  it("move within the site without loading the page again", async () => {
    expect(await click({ href: "/tasks/42?tab=log" })).toEqual({ left: false, to: ["/tasks/42?tab=log"] });
  });

  it.each([
    ["to another site", { href: "https://example.com/tasks" }, {}],
    ["to a file", { href: "/report.pdf" }, {}],
    ["to a page of its own", { href: "/about.html?from=home#team" }, {}],
    ["to download", { href: "/export", download: true }, {}],
    ["for a new tab", { href: "/tasks", target: "_blank" }, {}],
    ["with a key held", { href: "/tasks" }, { metaKey: true }],
    ["the app handles itself", { href: "/tasks", onClick: (event: React.MouseEvent) => event.preventDefault() }, {}],
  ])("are left alone: %s", async (_name, props, event) => {
    expect((await click(props, event)).to).toEqual([]);
  });
});
