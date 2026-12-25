import { act, fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Dialog, DialogContent, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Select, SelectTrigger, SelectValue, useShortcuts, type Shortcuts } from "../src/index.ts";
import { renderApp } from "./support/render-app.tsx";

const press = (target: Element, key: string, held: { metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}) => fireEvent.keyDown(target, { key, ...held });

describe("useShortcuts", () => {
  const show = (shortcuts: Shortcuts, children?: React.ReactNode) =>
    renderApp(() => {
      useShortcuts(shortcuts);
      return <>{children}</>;
    });

  it("runs what a key is for, and keeps the browser from its own use of it", async () => {
    const create = vi.fn();
    const search = vi.fn();
    await show({ c: create, "mod+k": search });
    expect(press(document.body, "c")).toBe(false);
    expect(press(document.body, "x")).toBe(true);
    press(document.body, "k");
    expect(create).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
    press(document.body, "k", { metaKey: true });
    press(document.body, "K", { ctrlKey: true });
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("comes before what listens on the document, such as Flamingo's own keys", async () => {
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);
    await show({ "/": () => {} });
    press(document.body, "/");
    expect(onDocument).not.toHaveBeenCalled();
    press(document.body, "e");
    expect(onDocument).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", onDocument);
  });

  it("leaves a key alone that is for nothing now", async () => {
    await show({ Enter: false });
    expect(press(document.body, "Enter")).toBe(true);
  });

  it("stays out of the way while the viewer types, but for Escape and mod", async () => {
    const run = vi.fn();
    await show(
      { c: run, Escape: run, "mod+k": run },
      <>
        <input aria-label="Title" />
        <Select value="a"><SelectTrigger aria-label="Status"><SelectValue /></SelectTrigger></Select>
        <input type="checkbox" aria-label="Done" />
      </>,
    );
    press(screen.getByLabelText("Title"), "c");
    press(screen.getByLabelText("Status"), "c");
    expect(run).not.toHaveBeenCalled();
    press(screen.getByLabelText("Title"), "Escape");
    press(screen.getByLabelText("Title"), "k", { ctrlKey: true });
    press(screen.getByLabelText("Done"), "c");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("sees a field inside a custom element", async () => {
    const run = vi.fn();
    await show({ c: run }, <div data-testid="host" />);
    const input = screen.getByTestId("host").attachShadow({ mode: "open" }).appendChild(document.createElement("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true, composed: true }));
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves Enter to the button that has the focus", async () => {
    const run = vi.fn();
    await show({ Enter: run, j: run }, <button>Save</button>);
    press(screen.getByRole("button"), "Enter");
    expect(run).not.toHaveBeenCalled();
    press(screen.getByRole("button"), "j");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("closes a dialog or a menu before what is behind it", async () => {
    const run = vi.fn();
    await renderApp(() => {
      const [open, setOpen] = useState(true);
      useShortcuts({ Escape: run, j: run });
      return (
        <>
          <Dialog open={open} onOpenChange={setOpen}><DialogContent aria-label="New issue">It is yours.</DialogContent></Dialog>
          <DropdownMenu><DropdownMenuTrigger>More</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Edit</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
        </>
      );
    });
    press(screen.getByRole("dialog"), "j");
    await act(async () => void press(screen.getByRole("dialog"), "Escape"));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => screen.getByRole("button", { name: "More" }).click());
    press(await screen.findByRole("menu"), "Escape");
    expect(run).not.toHaveBeenCalled();
    press(document.body, "Escape");
    expect(run).toHaveBeenCalledTimes(1);
  });
});
